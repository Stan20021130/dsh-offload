import { realpathSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import type ts from 'typescript'
import { pathKey } from '../scoped-files.js'
import { nearestWorkspaceFile, projectTypeScript, readTypeScriptConfig, withinWorkspace } from '../typescript-project.js'
import type { MigrateInput } from './types.js'

export function findSymbolReferences(options: {
  readonly cwd: string
  readonly reference: NonNullable<MigrateInput['reference']>
  readonly files: readonly string[]
  readonly checkBudget: () => void
}): ReadonlyMap<string, readonly number[]> {
  const { cwd, reference, files, checkBudget } = options
  const declaration = resolve(cwd, reference.declarationFile)
  const physicalCwd = realpathSync(cwd)
  const validatePath = (file: string) => {
    if (!withinWorkspace(cwd, file) || relative(resolve(physicalCwd, relative(cwd, file)), realpathSync(file)) !== '') {
      throw new Error(`Semantic reference path is outside the workspace: ${file}`)
    }
  }
  validatePath(declaration)

  const sourceFiles = files.filter((file) => /\.[cm]?[jt]sx?$/i.test(file))
  const eligible = new Set(sourceFiles.map(pathKey))
  const projects = new Set<string | undefined>()
  const unconfigured: string[] = []
  const queue: string[] = []
  if (reference.tsconfig) queue.push(resolve(cwd, reference.tsconfig))
  else {
    for (const file of [...sourceFiles, declaration]) {
      checkBudget()
      const project = nearestWorkspaceFile(cwd, file, 'tsconfig.json')
      if (!projects.has(project)) {
        projects.add(project)
        if (project) queue.push(project)
      }
      if (!project) unconfigured.push(file)
    }
  }

  const matches = new Map<string, Set<number>>()
  let resolvedExport = false
  const scan = (compiler: typeof ts, config?: ts.ParsedCommandLine) => {
    const compilerOptions: ts.CompilerOptions = { ...config?.options, noEmit: true, skipLibCheck: true }
    if (/\.[cm]?jsx?$/i.test(declaration) || !config) compilerOptions.allowJs = true
    const host = Object.assign(compiler.createCompilerHost(compilerOptions), {
      useSourceOfProjectReferenceRedirect: () => true,
    })
    const getSourceFile = host.getSourceFile.bind(host)
    host.getSourceFile = (...args) => { checkBudget(); return getSourceFile(...args) }
    const program = compiler.createProgram({
      rootNames: [...new Set([declaration, ...(config?.fileNames ?? unconfigured)])],
      options: compilerOptions, host, projectReferences: config?.projectReferences,
    })
    const checker = program.getTypeChecker()
    const definition = program.getSourceFile(declaration)
    const module = definition && checker.getSymbolAtLocation(definition)
    const exportSymbol = module && checker.getExportsOfModule(module).find((symbol) => symbol.getName() === reference.exportName)
    if (!exportSymbol) return
    const dereference = (symbol: ts.Symbol) => symbol.flags & compiler.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
    const wanted = dereference(exportSymbol)
    if (!wanted.declarations?.length) return
    resolvedExport = true
    const declarations = new Set([...wanted.declarations, ...(exportSymbol.declarations ?? [])])
    for (const source of program.getSourceFiles()) {
      checkBudget()
      const path = pathKey(resolve(source.fileName))
      if (!eligible.has(path)) continue
      const lines = matches.get(path) ?? new Set<number>()
      let visitedNodes = 0
      const walk = (node: ts.Node) => {
        if (++visitedNodes % 512 === 0) checkBudget()
        if ((compiler.isIdentifier(node) || (compiler.isStringLiteral(node) && compiler.isElementAccessExpression(node.parent)))
          && !declarations.has(node.parent as ts.Declaration)) {
          const symbol = checker.getSymbolAtLocation(node)
          if (symbol && dereference(symbol) === wanted) lines.add(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)
        }
        compiler.forEachChild(node, walk)
      }
      walk(source)
      if (lines.size) matches.set(path, lines)
    }
  }
  const visitedProjects = new Set<string>()
  for (let index = 0; index < queue.length; index++) {
    checkBudget()
    const path = queue[index]!
    const key = pathKey(path)
    if (visitedProjects.has(key)) continue
    visitedProjects.add(key)
    validatePath(path)
    const compiler = projectTypeScript(dirname(path))
    if (!compiler) throw new Error('Install the workspace TypeScript compiler to use semantic references.')
    const config = readTypeScriptConfig(compiler, path, true)
    for (const project of config.projectReferences ?? []) queue.push(compiler.resolveProjectReferencePath(project))
    if (config.fileNames.some((file) => eligible.has(pathKey(resolve(file)))) || !config.projectReferences?.length) {
      scan(compiler, config)
    }
  }
  if (!queue.length || unconfigured.length) {
    const compiler = projectTypeScript(dirname(declaration))
    if (!compiler) throw new Error('Install the workspace TypeScript compiler to use semantic references.')
    scan(compiler)
  }
  if (!resolvedExport) throw new Error(`Could not resolve export ${reference.exportName} in ${reference.declarationFile}.`)
  return new Map([...matches].map(([file, lines]) => [file, [...lines].sort((a, b) => a - b)]))
}
