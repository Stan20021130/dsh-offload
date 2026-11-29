import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type ts from 'typescript'

export function withinWorkspace(cwd: string, path: string): boolean {
  const rel = relative(cwd, path)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

export function nearestWorkspaceFile(cwd: string, from: string, name: string): string | undefined {
  let dir = dirname(from)
  while (withinWorkspace(cwd, dir)) {
    const path = join(dir, name)
    if (existsSync(path)) return path
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

export function projectTypeScript(cwd: string): typeof ts | undefined {
  for (const from of [join(resolve(cwd), 'package.json'), import.meta.url]) {
    try { return createRequire(from)('typescript') as typeof ts } catch { /* Optional project compiler. */ }
  }
  return undefined
}

export function readTypeScriptConfig(
  compiler: typeof ts, path: string, includeFiles = false,
): ts.ParsedCommandLine {
  const config = compiler.readConfigFile(path, compiler.sys.readFile)
  if (config.error) throw new Error(compiler.flattenDiagnosticMessageText(config.error.messageText, '\n'))
  const parsed = compiler.parseJsonConfigFileContent(
    config.config, includeFiles ? compiler.sys : { ...compiler.sys, readDirectory: () => [] }, dirname(path), undefined, path,
  )
  const error = parsed.errors.find((diagnostic) => diagnostic.code !== 18003)
  if (error) throw new Error(compiler.flattenDiagnosticMessageText(error.messageText, '\n'))
  return parsed
}

/** Resolve workspace sources from the importing file's own tsconfig, including inherited path maps. */
export function createProjectModuleResolver(cwd: string) {
  const configs = new Map<string, {
    compiler: typeof ts; options: ts.CompilerOptions; cache: ts.ModuleResolutionCache
  } | undefined>()
  return (specifier: string, from: string): string | undefined => {
    if (!/\.[cm]?[jt]sx?$/i.test(from)) return undefined
    const path = nearestWorkspaceFile(cwd, from, 'tsconfig.json')
    if (!path) return undefined
    if (!configs.has(path)) {
      const compiler = projectTypeScript(dirname(path))
      try {
        const options = compiler && readTypeScriptConfig(compiler, path).options
        const cache = options && compiler.createModuleResolutionCache(dirname(path),
          (file) => compiler.sys.useCaseSensitiveFileNames ? file : file.toLowerCase(), options)
        configs.set(path, compiler && options && cache ? { compiler, options, cache } : undefined)
      } catch { configs.set(path, undefined) }
    }
    const config = configs.get(path)
    if (!config) return undefined
    const { compiler, options, cache } = config
    const module = compiler.resolveModuleName(specifier, from, options, compiler.sys, cache).resolvedModule
    const file = module && resolve(module.resolvedFileName)
    return file && withinWorkspace(cwd, file) && !/(?:^|[\\/])(?:node_modules|\.git)(?:[\\/]|$)|\.d\.[cm]?ts$/i.test(relative(cwd, file)) ? file : undefined
  }
}
