import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isPhysicalPath, pathKey } from '../scoped-files.js'
import { cleanBuildLog } from '../triage/cleaner.js'
import { parseAndClusterErrors } from '../triage/parsers.js'
import { createProjectModuleResolver, nearestWorkspaceFile, withinWorkspace } from '../typescript-project.js'
import type { CheckCommandResult, FailingAssertionItem, FocusedModuleTask, LocalizedSourceFile } from './types.js'

const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?|spec|specs|e2e|fixtures?|mocks?)\/|[._-](?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+\.py$|(?:Tests?|IT)\.java$/i
const SKIP_PATH_RE = /(?:^|\/)(?:node_modules|\.git|\.venv|venv|dist|build|target|\.pnpm)\//i
const C_FAMILY_RE = /\.(?:c|cc|cpp|cxx|c\+\+|h|hh|hpp|hxx|h\+\+)$/i

const MAX_FULL_IMPL_LINES = 450
const MAX_FULL_IMPL_CHARS = 18_000
const MAX_IMPL_FILES = 4
const MAX_TOTAL_IMPL_CHARS = 28_000
const MAX_TEST_CONTEXT_FILES = 12
const MAX_TEST_EXCERPT_CHARS = 4_200
const TEST_SNIPPET_RADIUS = 10
const IMPL_SNIPPET_RADIUS = 22

function normSlash(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '')
}

export function isTestFilePath(filePath: string): boolean {
  return TEST_FILE_RE.test(normSlash(filePath))
}

function resolveInsideCwd(file: string, cwd: string): string | undefined {
  if (!file || file.startsWith('node:') || file.startsWith('<')) return undefined
  const candidate = isAbsolute(file) ? resolve(file) : resolve(cwd, file)
  const rel = normSlash(relative(cwd, candidate))
  if (!withinWorkspace(cwd, candidate)) return undefined
  if (SKIP_PATH_RE.test(rel)) return undefined
  return candidate
}

function commandDirectory(cwd: string, command: string): string {
  const option = /(?:^|\s)(?:-C|--dir|--prefix)\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/.exec(command)
  return option ? resolve(cwd, option[1] ?? option[2] ?? option[3]!) : cwd
}

function diagnosticPaths(cwd: string, workspaceFile: (file: string) => Promise<boolean>, signal?: AbortSignal) {
  let files: string[] | undefined
  return async (rawPath: string, command: string): Promise<string | undefined> => {
    let path = rawPath
    try { if (path.startsWith('file:')) path = fileURLToPath(path) } catch { return undefined }
    const direct = resolveInsideCwd(path, cwd)
    const subdir = !isAbsolute(path) ? resolveInsideCwd(resolve(commandDirectory(cwd, command), path), cwd) : undefined
    for (const candidate of new Set([subdir, direct])) {
      if (candidate && await workspaceFile(candidate)) return candidate
    }
    if (!direct || isAbsolute(path) || signal?.aborted) return undefined
    if (!files) {
      files = []
      const dirs = [cwd]
      while (dirs.length && !signal?.aborted) {
        const dir = dirs.pop()!
        const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
        for (const entry of entries) {
          const full = join(dir, entry.name)
          if (entry.name.startsWith('.') || !resolveInsideCwd(full, cwd) || SKIP_PATH_RE.test(`${normSlash(relative(cwd, full))}/`)) continue
          if (entry.isDirectory()) dirs.push(full)
          else if (entry.isFile()) files.push(full)
        }
      }
    }
    const suffix = '/' + pathKey(normSlash(path))
    const matches: string[] = []
    for (const file of files) {
      if (!pathKey(normSlash(file)).endsWith(suffix)) continue
      matches.push(file)
      if (matches.length > 1) return undefined
    }
    return matches[0]
  }
}

async function isRegularFile(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile()
  } catch {
    return false
  }
}

async function resolveRelativeModulePath(fromAbsFile: string, specifier: string, cwd: string): Promise<string | undefined> {
  // Support Python workspace-root imports encoded with `@pyroot:` prefix
  if (specifier.startsWith('@pyroot:')) {
    const modPath = specifier.slice('@pyroot:'.length)
    const project = nearestWorkspaceFile(cwd, fromAbsFile, 'pyproject.toml')
    const root = project ? dirname(project) : cwd
    for (const base of [root, join(root, 'src'), cwd]) {
      const pyBase = resolve(base, modPath)
      for (const cand of [`${pyBase}.py`, join(pyBase, '__init__.py')]) {
      const safe = resolveInsideCwd(cand, cwd)
      if (safe && (await isRegularFile(safe))) return safe
      }
    }
    return undefined
  }
  if (!specifier.startsWith('.')) return undefined
  const baseDir = dirname(fromAbsFile)
  const rawBase = resolve(baseDir, specifier)
  const stripped = rawBase.replace(/\.[cm]?[jt]sx?$/, '')

  const candidates = [
    rawBase,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mts`,
    `${stripped}.js`,
    `${stripped}.mjs`,
    `${stripped}.py`,
    join(stripped, 'index.ts'),
    join(stripped, 'index.tsx'),
    join(stripped, 'index.js'),
    join(stripped, '__init__.py'),
  ]

  for (const cand of candidates) {
    const safe = resolveInsideCwd(cand, cwd)
    if (!safe) continue
    if (await isRegularFile(safe)) return safe
  }
  return undefined
}

/** Extract import paths that can be resolved against the workspace. */
function extractImportSpecifiers(sourceText: string, filePath: string): string[] {
  const specs = new Set<string>()
  const ext = extname(filePath).toLowerCase()

  if (C_FAMILY_RE.test(ext)) {
    for (const match of sourceText.matchAll(/^\s*#\s*include\s+(?:"([^"\r\n]+)"|<([^>\r\n]+)>)/gm)) {
      if (match[1] || (match[2] && C_FAMILY_RE.test(match[2]))) specs.add(`./${match[1] ?? match[2]}`)
    }
    return [...specs]
  }
  if (ext === '.java') {
    for (const match of sourceText.matchAll(/^\s*import\s+(?:(static)\s+)?([\w.$]+(?:\.\*)?);/gm)) {
      const type = match[1] ? match[2]!.replace(/\.[^.]+$/, '') : match[2]!
      if (!type.endsWith('.*')) specs.add(type.replace(/\./g, '/') + '.java')
    }
    return [...specs]
  }
  if (ext === '.rs') {
    for (const match of sourceText.matchAll(/\bmod\s+(\w+)\s*;/g)) specs.add(`./${match[1]}`)
    for (const match of sourceText.matchAll(/\buse\s+(\w+)::((?:\w+::)*)/g)) {
      specs.add(`${match[1]}/${match[2]!.slice(0, -2).replaceAll('::', '/')}`)
    }
    return [...specs]
  }
  if (ext === '.go') {
    for (const match of sourceText.matchAll(/^\s*import\s+(?:\(([^)]*)\)|([^\r\n]+))/gm)) {
      for (const path of (match[1] ?? match[2]!).matchAll(/"([^"\r\n]+)"/g)) specs.add(path[1]!)
    }
    return [...specs]
  }

  if (ext === '.py') {
    for (const m of sourceText.matchAll(/^\s*from\s+(\.+[\w.]*)\s+import\b/gm)) {
      const dotsAndMod = m[1]
      if (!dotsAndMod) continue
      const dots = dotsAndMod.match(/^\.+/)?.[0].length ?? 1
      const rest = dotsAndMod.slice(dots).replace(/\./g, '/')
      const prefix = dots <= 1 ? './' : '../'.repeat(dots - 1)
      specs.add(`${prefix}${rest}`)
    }
    for (const m of sourceText.matchAll(/^\s*(?:from\s+([a-zA-Z_][\w.]*)\s+import|import\s+([a-zA-Z_][\w.]*))/gm)) {
      const mod = m[1] ?? m[2]
      if (!mod) continue
      specs.add(`@pyroot:${mod.replace(/\./g, '/')}`)
    }
    return [...specs]
  }

  for (const m of sourceText.matchAll(/(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"\r\n]+)['"]/g)) {
    if (m[1]) specs.add(m[1])
  }
  for (const m of sourceText.matchAll(/(?:require|import)\(\s*['"]([^'"\r\n]+)['"]\s*\)/g)) {
    if (m[1]) specs.add(m[1])
  }
  return [...specs]
}

/** Guess sibling implementation file for a test file (e.g. `src/utils/cookie.test.ts` -> `src/utils/cookie.ts`). */
async function findSiblingImplFile(testAbsPath: string, cwd: string): Promise<string | undefined> {
  const withoutTest = testAbsPath.replace(/[._-](?:test|spec)(\.[^\\/]+)$/i, '$1')
    .replace(/([\\/])test_([^\\/]+\.py)$/i, '$1$2')
    .replace(/([\\/])src([\\/])test([\\/])java([\\/].+?)(?:Tests?|IT)\.java$/, '$1src$2main$3java$4.java')
  if (withoutTest !== testAbsPath) {
    const safe = resolveInsideCwd(withoutTest, cwd)
    if (safe && (await isRegularFile(safe))) return safe
  }
  return undefined
}

const SYMBOL_STOPWORDS = new Set([
  'async', 'await', 'const', 'let', 'var', 'function', 'return', 'true', 'false', 'null', 'undefined',
  'expect', 'describe', 'test', 'it', 'beforeEach', 'afterEach', 'beforeAll', 'afterAll',
  'toBe', 'toEqual', 'toStrictEqual', 'toContain', 'toThrow', 'toMatch', 'toHaveLength', 'toBeDefined',
  'toBeUndefined', 'toBeNull', 'toBeTruthy', 'toBeFalsy', 'rejects', 'resolves', 'not',
  'new', 'this', 'from', 'import', 'export', 'type', 'interface', 'class', 'extends', 'implements',
  'string', 'number', 'boolean', 'object', 'void', 'any', 'unknown', 'Promise', 'Error', 'AssertionError',
  'Request', 'Response', 'Headers', 'URL', 'Array', 'Object', 'JSON', 'Math', 'Date', 'RegExp', 'Map', 'Set',
  'res', 'req', 'app', 'ctx', 'headers', 'body', 'text', 'json', 'status', 'request', 'get', 'post', 'put', 'delete',
  'should', 'with', 'when', 'that', 'have', 'been', 'will', 'expected', 'received', 'failed', 'main', 'src',
])

/** Extract high-signal code identifiers from failing test excerpts & assertion messages for large-file anchoring. */
function extractFailureAnchorSymbols(
  assertions: readonly FailingAssertionItem[],
  testFiles: readonly LocalizedSourceFile[],
): string[] {
  const counts = new Map<string, number>()
  const addFromText = (txt: string, weight: number): void => {
    for (const m of txt.matchAll(/\b([a-zA-Z_$][a-zA-Z0-9_$]{2,40})\b/g)) {
      const sym = m[1]
      if (!sym || SYMBOL_STOPWORDS.has(sym) || /^[A-Z0-9_]+$/.test(sym)) continue
      counts.set(sym, (counts.get(sym) ?? 0) + weight)
    }
  }

  for (const a of assertions) {
    if (a.testName) addFromText(a.testName, 2)
    addFromText(a.message, 2)
  }
  for (const tf of testFiles) {
    // Prioritize lines marked with `>` (exact failing assertion lines) and nearby call expressions
    for (const line of tf.content.split('\n')) {
      const isMarked = line.startsWith('>')
      for (const m of line.matchAll(/(?:\.|\b)([a-zA-Z_$][a-zA-Z0-9_$]{2,40})\s*\(/g)) {
        const sym = m[1]
        if (!sym || SYMBOL_STOPWORDS.has(sym)) continue
        counts.set(sym, (counts.get(sym) ?? 0) + (isMarked ? 5 : 2))
      }
    }
  }

  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, 24)
    .map(([sym]) => sym)
}

/** Find line numbers in a large implementation file defining or implementing any candidate failure symbols. */
function findSymbolAnchorLines(fileLines: readonly string[], symbols: readonly string[]): number[] {
  if (symbols.length === 0) return []
  const declHits: Array<{ line: number; score: number }> = []
  const usageHits: Array<{ line: number; score: number }> = []

  for (let i = 0; i < fileLines.length; i++) {
    const line = fileLines[i] ?? ''
    if (!line.trim() || /^\s*(?:\/\/|\*|import\s)/.test(line)) continue
    for (let sIdx = 0; sIdx < symbols.length; sIdx++) {
      const sym = symbols[sIdx]!
      if (!line.includes(sym)) continue
      const escaped = sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      // Match JS/TS/Python declarations including TS generic class arrow fields (`redirect = <T ...>(`)
      const isDecl = new RegExp(
        `(?:^|\\s)(?:export\\s+)?(?:async\\s+)?(?:function\\s+|def\\s+|class\\s+|const\\s+|let\\s+|get\\s+|set\\s+|public\\s+|private\\s+|protected\\s+|readonly\\s+)?${escaped}\\s*(?:=\\s*(?:async\\s*)?(?:<[^>]*>\\s*)?\\(|[:(<])`,
      ).test(line)
      if (isDecl) {
        declHits.push({ line: i + 1, score: 100 - sIdx })
        break
      }
      if (usageHits.length < 12 && new RegExp(`\\b${escaped}\\b`).test(line)) {
        usageHits.push({ line: i + 1, score: 50 - sIdx })
      }
    }
  }

  const chosen = declHits.length > 0 ? declHits : usageHits
  return chosen
    .sort((a, b) => b.score - a.score || a.line - b.line)
    .slice(0, 6)
    .map((h) => h.line)
}

/** Check whether a tiny file is a barrel re-export (`export { foo } from './foo'`). */
function isThinBarrelFile(sourceText: string): boolean {
  const nonEmpty = sourceText
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('//') && !l.startsWith('/*') && !l.startsWith('*'))
  return nonEmpty.length > 0 && nonEmpty.length <= 20 && nonEmpty.every((l) => /^export\b/.test(l))
}

function buildWindowedExcerpt(
  lines: readonly string[],
  targetLines: readonly number[],
  radius: number,
  maxWindows = 4,
  options?: { readonly numberLines?: boolean; readonly includeHeaderLines?: number },
): string {
  if (lines.length === 0) return ''
  const targetSet = new Set(targetLines.map((l) => Math.max(1, Math.min(lines.length, l))))
  const sorted = [...targetSet].sort((a, b) => a - b)
  const seeds = sorted.length > 0 ? sorted : [1]

  const windows: Array<{ start: number; end: number }> = []
  const headerMax = options?.includeHeaderLines ?? 0
  if (headerMax > 0 && lines.length > 0) {
    windows.push({ start: 1, end: Math.min(lines.length, headerMax) })
  }

  for (const ln of seeds) {
    const start = Math.max(1, ln - radius)
    const end = Math.min(lines.length, ln + radius)
    const prev = windows[windows.length - 1]
    if (prev && start <= prev.end + 3) {
      prev.end = Math.max(prev.end, end)
    } else if (windows.length < maxWindows + (headerMax > 0 ? 1 : 0)) {
      windows.push({ start, end })
    }
  }

  const numberLines = options?.numberLines === true
  return windows
    .map((w) => {
      const header = `// --- Lines ${w.start}-${w.end} of ${lines.length} ---`
      const slice = lines.slice(w.start - 1, w.end)
      const body = numberLines
        ? slice
            .map((text, idx) => {
              const ln = w.start + idx
              const marker = targetSet.has(ln) ? '>' : ' '
              return `${marker} ${String(ln).padStart(4)} | ${text}`
            })
            .join('\n')
        : slice.join('\n')
      return `${header}\n${body}`
    })
    .join('\n\n')
}

function fitWindowedExcerpt(
  lines: readonly string[],
  targetLines: readonly number[],
  radius: number,
  maxWindows: number,
  maxChars: number,
  options?: { readonly numberLines?: boolean; readonly includeHeaderLines?: number },
): string {
  const full = buildWindowedExcerpt(lines, targetLines, radius, maxWindows, options)
  if (full.length <= maxChars) return full

  // Keep the failure anchors before spending space on surrounding lines or setup.
  const lineNumbers = { numberLines: options?.numberLines }
  for (let span = radius; span > 0; span = Math.floor(span / 2)) {
    const excerpt = buildWindowedExcerpt(lines, targetLines, span, maxWindows, lineNumbers)
    if (excerpt.length <= maxChars) return excerpt
  }

  const excerpts: string[] = []
  let remaining = maxChars
  for (const line of new Set(targetLines.length ? targetLines : [1])) {
    const excerpt = buildWindowedExcerpt(lines, [line], 0, 1, lineNumbers)
    if (excerpt.length > remaining) continue
    excerpts.push(excerpt)
    remaining -= excerpt.length + 2
    if (excerpts.length >= maxWindows) break
  }
  return excerpts.join('\n\n')
}

export interface LocalizationResult {
  readonly failingAssertions: readonly FailingAssertionItem[]
  readonly implFiles: readonly LocalizedSourceFile[]
  readonly testContextFiles: readonly LocalizedSourceFile[]
  readonly focusedModules: readonly FocusedModuleTask[]
}

/**
 * Derive a narrower check for a supported runner, preserving its scope and known options.
 * Returns `undefined` when no per-file test runner command can be safely derived.
 */
export function synthesizeFastTestCommand(commands: readonly string[], testFile: string, cwd?: string): string | undefined {
  for (const cmd of commands) {
    if (!cmd || /[;&|]/.test(cmd)) continue
    const tokens: string[] = cmd.trim().match(/(?:"[^"]*"|'[^']*'|[^\s'"])+/g) ?? []
    // Copy only common, well-understood flags. Otherwise use the original check suite.
    const file = normSlash(testFile)
    const base = cwd && commandDirectory(cwd, cmd)
    const scopedFile = normSlash(base ? relative(base, resolve(cwd!, file)) : file)
    if (!/^[\w@./ -]+$/.test(scopedFile) || scopedFile.startsWith('../') || isAbsolute(scopedFile)) continue
    const quote = (value: string) => value.includes(' ') ? JSON.stringify(value) : value
    const go = /^(go(?:\s+-C\s+(?:"[^"]+"|'[^']+'|[\w./-]+))?)\s+test((?:\s+(?:-(?:race|v|short|cover)|-(?:count|timeout|tags|shuffle)=[\w.,+-]+))*)(?:\s+([./\w-]+))?$/.exec(cmd.trim())
    if (go && /_test\.go$/.test(file)) {
      if (!base && go[1] !== 'go') continue
      const pkg = normSlash(dirname(scopedFile))
      const originalScope = (go[3] ?? '.').replace(/^\.\//, '').replace(/\/$/, '')
      if (originalScope === '...' || originalScope === pkg || (originalScope.endsWith('/...')
        && (pkg === originalScope.slice(0, -4) || pkg.startsWith(originalScope.slice(0, -3))))) {
        return `${go[1]} test${go[2]} ${pkg === '.' || !pkg ? '.' : quote(`./${pkg}`)}`
      }
    }
    const rust = /(?:^|\/)tests\/([\w-]+)\.rs$/.exec(file)
    if (rust && /^cargo\s+test(?:\s+--(?:workspace|all-features|no-default-features|locked|offline|release))*$/.test(cmd.trim())) {
      const flags = tokens.slice(2).filter((flag) => flag !== '--workspace')
      const manifest = cwd && nearestWorkspaceFile(cwd, resolve(cwd, file), 'Cargo.toml')
      if (tokens.includes('--workspace') && !manifest) continue
      const path = manifest ? normSlash(relative(cwd!, manifest)) : undefined
      if (path && !/^[\w@./ -]+$/.test(path)) continue
      return ['cargo test', ...flags, ...(path ? ['--manifest-path', quote(path)] : []), '--test', rust[1]].join(' ')
    }
    const java = /(?:^|\/)src\/test\/java\/(.+)\.java$/.exec(file)
    if (java && /^[\w/]+$/.test(java[1]!) && /^(?:\.\.?[/\\])?mvn(?:w(?:\.cmd)?)?(?:\s+-(?:q|B|o))*\s+test$/.test(cmd.trim())) {
      const pom = cwd && nearestWorkspaceFile(cwd, resolve(cwd, file), 'pom.xml')
      const path = pom ? normSlash(relative(cwd!, pom)) : undefined
      if (path && !/^[\w@./ -]+$/.test(path)) continue
      return [...tokens, ...(path ? ['-f', quote(path)] : []), `-Dtest=${java[1]!.replaceAll('/', '.')}`].join(' ')
    }
    let runner: string | undefined
    const runnerIdx = tokens.findIndex((t) => {
      const base = t.replace(/^.*[\\/]/, '').replace(/\.(?:mjs|cjs|js|cmd|exe)$/i, '').toLowerCase()
      if (base === 'vitest' || base === 'jest' || base === 'pytest') {
        runner = base
        return true
      }
      return false
    })
    if (runnerIdx === -1 || !runner) continue

    let prefixEnd = runnerIdx + 1
    if (runner === 'vitest' && tokens[prefixEnd]?.toLowerCase() === 'run') {
      prefixEnd += 1
    }

    const head = tokens.slice(0, prefixEnd)
    const keptFlags: string[] = []
    for (let i = prefixEnd; i < tokens.length; i++) {
      const tok = tokens[i]!
      if (!tok.startsWith('-')) continue
      keptFlags.push(tok)
      if (!tok.includes('=') && i + 1 < tokens.length) {
        const next = tokens[i + 1]!
        if (!next.startsWith('-') && !isTestFilePath(next) && !/\btests?\b|[._-](?:test|spec)\./i.test(next)) {
          keptFlags.push(next)
          i += 1
        }
      }
    }

    return [...head, ...keptFlags, quote(scopedFile)].join(' ')
  }
  return undefined
}

/**
 * Deterministic Failure-to-Implementation Localizer (0 LLM calls, sequential):
 * 1. Parses ALL failing check outputs across every module (preserving multi-suite breadth).
 * 2. Extracts focused failing test snippets around exact assertion lines.
 * 3. Follows sibling conventions + 1-hop & 2-hop relative imports from failing tests to
 *    load full verbatim implementation files ready for exact search-and-replace edits.
 */
export async function localizeFailures(options: {
  readonly cwd: string
  readonly checkResults: readonly CheckCommandResult[]
  readonly targetFiles?: readonly string[]
  readonly expandFiles?: readonly string[]
  readonly allowEditTests?: boolean
  readonly focusedCommands?: Readonly<Record<string, string>>
  readonly resolveAllowedFile?: (path: string) => Promise<string | undefined>
  readonly signal?: AbortSignal
}): Promise<LocalizationResult> {
  const { cwd, checkResults, targetFiles, signal } = options
  const resolveProject = createProjectModuleResolver(cwd)
  const physicalCwd = await realpath(cwd)
  const workspaceFile = async (file: string) => await isPhysicalPath(cwd, physicalCwd, file).catch(() => false) && await isRegularFile(file)
  const resolveDiagnostic = diagnosticPaths(cwd, workspaceFile, signal)
  const goModules = new Map<string, string | undefined>()
  const rustPackages = new Map<string, string | undefined>()
  const goSources = async (directory: string) => {
    if (!resolveInsideCwd(directory, cwd) || !await isPhysicalPath(cwd, physicalCwd, directory).catch(() => false)) return []
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
    return entries.filter((entry) => entry.isFile() && entry.name.endsWith('.go') && !entry.name.endsWith('_test.go'))
      .sort((a, b) => a.name.localeCompare(b.name)).map((entry) => join(directory, entry.name))
  }
  const resolveImports = async (from: string, specifier: string): Promise<readonly string[]> => {
    const ext = extname(from).toLowerCase()
    if (ext === '.go') {
      const manifest = nearestWorkspaceFile(cwd, from, 'go.mod')
      if (!manifest || !await workspaceFile(manifest)) return []
      if (!goModules.has(manifest)) {
        const source = await readFile(manifest, { encoding: 'utf8', signal }).catch(() => '')
        goModules.set(manifest, /^module\s+([\w./-]+)/m.exec(source)?.[1])
      }
      const name = goModules.get(manifest)
      return name && (specifier === name || specifier.startsWith(`${name}/`))
        ? goSources(resolve(dirname(manifest), specifier.slice(name.length).replace(/^\//, ''))) : []
    }
    let found = resolveProject(specifier, from) ?? await resolveRelativeModulePath(from, specifier, cwd)
    if (ext === '.java') {
      const project = /^(.*)(?:^|\/)src\/(?:main|test)\/java\//i.exec(normSlash(relative(cwd, from)))
      const source = `src/main/java/${specifier}`
      const local = resolve(cwd, project?.[1] ?? '', source)
      found = await workspaceFile(local) ? local : await resolveDiagnostic(source, '')
    } else if (ext === '.rs') {
      const manifest = nearestWorkspaceFile(cwd, from, 'Cargo.toml')
      let base = dirname(from)
      let modulePath = specifier
      if (!specifier.startsWith('./')) {
        if (!manifest || !await workspaceFile(manifest)) return []
        const [crate, ...segments] = specifier.split('/')
        if (!rustPackages.has(manifest)) {
          const source = await readFile(manifest, { encoding: 'utf8', signal }).catch(() => '')
          const pkg = source.split(/^\[/m).find((part) => part.startsWith('package]'))
          rustPackages.set(manifest, /^name\s*=\s*["']([\w-]+)/m.exec(pkg ?? '')?.[1]?.replaceAll('-', '_'))
        }
        if (crate !== 'crate' && crate !== rustPackages.get(manifest)) return []
        const sourceRoot = join(dirname(manifest), 'src')
        base = crate === 'crate' && !withinWorkspace(sourceRoot, from) ? dirname(from) : sourceRoot
        modulePath = segments.join('/')
      }
      const candidates = modulePath ? [`${resolve(base, modulePath)}.rs`, resolve(base, modulePath, 'mod.rs')] : [join(base, 'lib.rs')]
      for (const path of candidates) {
        if (resolveInsideCwd(path, cwd) && await workspaceFile(path)) { found = path; break }
      }
    } else if (C_FAMILY_RE.test(ext)) {
      found ??= await resolveDiagnostic(specifier, '')
    }
    return found && await workspaceFile(found) ? [found] : []
  }
  const expanded = new Set((options.expandFiles ?? []).map((file) => resolveInsideCwd(file, cwd)))
  const failingChecks = checkResults.filter((r) => !r.passed && !r.pending)

  // Step 1: Parse errors across all failing checks, preserving per-file breadth so no failing module is dropped!
  const allAssertions: FailingAssertionItem[] = []
  const fileErrorLines = new Map<string, number[]>()
  const perFileAssertionCount = new Map<string, number>()

  for (const check of failingChecks) {
    const cleaned = cleanBuildLog(check.rawOutput).cleaned
    const parsed = parseAndClusterErrors(cleaned, 30)

    if (parsed.clusters.length > 0) {
      for (const c of parsed.clusters) {
        const primaryLoc = c.locations[0]
        const primary = primaryLoc?.file ? await resolveDiagnostic(primaryLoc.file, check.command) : undefined
        const fileKey = primary ? normSlash(relative(cwd, primary)) : primaryLoc?.file ? normSlash(primaryLoc.file) : '__unknown__'
        const countForFile = perFileAssertionCount.get(fileKey) ?? 0
        // Cap at 5 distinct clusters per file so one noisy file doesn't crowd out other failing modules
        if (countForFile >= 5) continue
        perFileAssertionCount.set(fileKey, countForFile + 1)

        allAssertions.push({
          ...(primaryLoc?.file ? { file: fileKey } : {}),
          ...(primaryLoc?.line !== undefined ? { line: primaryLoc.line } : {}),
          toolchain: c.toolchain,
          category: c.category,
          ...(c.code ? { code: c.code } : {}),
          ...(c.testNames[0] ? { testName: c.testNames[0] } : {}),
          message: c.message,
          excerpt: c.excerpt.slice(0, 700),
        })

        for (const loc of c.locations) {
          const abs = await resolveDiagnostic(loc.file, check.command)
          if (!abs) continue
          const arr = fileErrorLines.get(abs) ?? []
          if (loc.line !== undefined) arr.push(loc.line)
          fileErrorLines.set(abs, arr)
        }
      }
    } else if (parsed.fallbackTail.trim().length > 0) {
      allAssertions.push({
        toolchain: 'generic',
        category: 'unknown',
        message: `Command failed (exit=${check.exitCode ?? 'err'}): ${check.command}`,
        excerpt: parsed.fallbackTail.slice(-1400),
      })
    }
  }

  // Step 2: Classify referenced files into tiered impl candidates vs failing test files.
  // Tier 1 = primary targets (direct compiler/runtime errors, explicit targetFiles, sibling impl of EVERY failing test)
  // Tier 2 = stack-frame impl files & 1-hop relative dependencies of Tier 1 impls
  // Tier 3 = secondary imports from failing tests (types/helpers — never allowed to crowd out Tier 1 modules!)
  const implCandidates = new Map<
    string,
    { tier: 1 | 2 | 3; score: number; reason: string; lines: number[]; sourceTests: Set<string> }
  >()
  const testFileLines = new Map<string, number[]>()

  const addImpl = (
    absPath: string,
    tier: 1 | 2 | 3,
    score: number,
    reason: string,
    lines: readonly number[] = [],
    sourceTestAbs?: string,
  ): void => {
    if (!options.allowEditTests && isTestFilePath(relative(cwd, absPath))) return
    const existing = implCandidates.get(absPath)
    if (existing) {
      if (tier < existing.tier) {
        existing.tier = tier
        existing.reason = reason
      }
      existing.score += score
      for (const l of lines) existing.lines.push(l)
      if (sourceTestAbs) existing.sourceTests.add(sourceTestAbs)
    } else {
      const sourceTests = new Set<string>()
      if (sourceTestAbs) sourceTests.add(sourceTestAbs)
      implCandidates.set(absPath, { tier, score, reason, lines: [...lines], sourceTests })
    }
  }

  // Explicit targetFiles passed by caller are always Tier 1
  for (const tf of targetFiles ?? []) {
    const abs = resolveInsideCwd(tf, cwd)
    if (abs && await workspaceFile(abs)) {
      addImpl(abs, 1, 200, 'caller target file')
    }
  }

  // Track which non-test files were direct primary error locations (e.g. tsc errors) vs secondary stack frames
  const primaryErrorFiles = new Set<string>()
  for (const a of allAssertions) {
    if (a.file) {
      const abs = resolveInsideCwd(a.file, cwd)
      if (abs && !isTestFilePath(relative(cwd, abs))) {
        primaryErrorFiles.add(abs)
      }
    }
  }

  for (const [absPath, lines] of fileErrorLines) {
    const rel = normSlash(relative(cwd, absPath))
    if (isTestFilePath(rel)) {
      testFileLines.set(absPath, lines)
      if (options.allowEditTests) addImpl(absPath, 1, 210, 'editable failing test', lines, absPath)
    } else if (primaryErrorFiles.has(absPath)) {
      addImpl(absPath, 1, 220, 'direct compiler/runtime error location', lines)
    } else {
      addImpl(absPath, 2, 120, 'implicated stack frame', lines)
    }
  }

  // Step 3: Read failing test files -> extract focused assertion windows + trace sibling & relative imports!
  const testContextFiles: LocalizedSourceFile[] = []
  const tier1ImplPaths: string[] = []

  for (const [testAbs, lines] of testFileLines) {
    if (signal?.aborted) break
    const rel = normSlash(relative(cwd, testAbs))
    let text: string
    try {
      text = (await readFile(testAbs, { encoding: 'utf8', signal })).replace(/\r\n/g, '\n')
    } catch {
      continue
    }

    const splitLines = text.split('\n')
    if (testContextFiles.length < MAX_TEST_CONTEXT_FILES) {
      // Number every read-only test line with exact `> lineNo |` error markers so the model NEVER
      // miscounts lines! Include compact top setup only when the test defines HTTP/app routes outside the error window.
      const firstLine = Math.min(...(lines.length > 0 ? lines : [1]))
      const hasTopRoutes = /(?:app\.(?:get|post|use|all)\(|createServer)/i.test(
        splitLines.slice(0, 85).join('\n'),
      )
      const content = fitWindowedExcerpt(splitLines, lines, TEST_SNIPPET_RADIUS, 2, MAX_TEST_EXCERPT_CHARS, {
        numberLines: true,
        includeHeaderLines: hasTopRoutes && firstLine > 60 ? 75 : 0,
      })
      testContextFiles.push({
        file: rel,
        resolvedPath: testAbs,
        isTestFile: true,
        totalLines: splitLines.length,
        isComplete: false,
        content,
        reason: `failing test assertions (${lines.length > 0 ? `L${[...new Set(lines)].slice(0, 4).join(',L')}` : 'suite failure'})`,
      })
    }

    // 3a. Sibling implementation file (highest confidence Tier 1: `foo.test.ts` -> `foo.ts`)
    const sibling = await findSiblingImplFile(testAbs, cwd)
    if (sibling && await workspaceFile(sibling)) {
      addImpl(sibling, 1, 200, `sibling implementation of failing test ${rel}`, [], testAbs)
      tier1ImplPaths.push(sibling)
    }

    if (testAbs.endsWith('_test.go')) {
      for (const path of await goSources(dirname(testAbs))) {
        addImpl(path, 2, 130, `Go package source for ${rel}`, [], testAbs)
      }
    }

    // 3b. Direct relative imports in failing test file
    const specs = extractImportSpecifiers(text, testAbs)
    let promotedSameDir = Boolean(sibling)
    for (const spec of specs) for (const resolved of await resolveImports(testAbs, spec)) {
      const impRel = normSlash(relative(cwd, resolved))
      if (isTestFilePath(impRel)) continue
      const isSameDir = dirname(resolved) === dirname(testAbs)
      const isGenericFramework = /(?:^|\/)(?:hono|context|types)\.[cm]?[jt]s$/i.test(impRel) && !isSameDir

      // If a failing test has no sibling impl file, promote its first same-dir impl import to Tier 1
      if (!promotedSameDir && (isSameDir || (!spec.startsWith('.') && !isGenericFramework))) {
        addImpl(resolved, 1, 170, `primary implementation imported by ${rel}`, [], testAbs)
        tier1ImplPaths.push(resolved)
        promotedSameDir = true
      } else {
        const weight = isSameDir ? 45 : isGenericFramework ? 10 : 30
        addImpl(resolved, 3, weight, `imported by failing test ${rel}`, [], testAbs)
      }
    }
  }

  // Step 4: Follow 1-hop local imports from Tier-1 impl files (e.g. `src/helper/cookie/index.ts` -> `src/utils/cookie.ts`)
  // Thin barrel files (e.g. `src/middleware/jwk/index.ts` -> `./jwk.ts`) promote their re-exported target to Tier 1!
  const uniqueTier1 = [...new Set(tier1ImplPaths)].slice(0, 12)
  for (const implAbs of uniqueTier1) {
    if (signal?.aborted) break
    let text: string
    try {
      text = (await readFile(implAbs, { encoding: 'utf8', signal })).replace(/\r\n/g, '\n')
    } catch {
      continue
    }
    const implRel = normSlash(relative(cwd, implAbs))
    const thinBarrel = isThinBarrelFile(text)
    const barrelMeta = implCandidates.get(implAbs)
    const specs = extractImportSpecifiers(text, implAbs)
    let promotedBarrelTarget = false
    for (const spec of specs) for (const resolved of await resolveImports(implAbs, spec)) {
      const targetRel = normSlash(relative(cwd, resolved))
      if (isTestFilePath(targetRel)) continue
      if (/(?:^|\/)(?:hono|context|types)\.[cm]?[jt]s$/i.test(targetRel) && !thinBarrel) continue
      if (thinBarrel) {
        addImpl(resolved, 1, 205, `re-exported by barrel ${implRel}`)
        promotedBarrelTarget = true
        const targetMeta = implCandidates.get(resolved)
        if (targetMeta && barrelMeta) {
          for (const st of barrelMeta.sourceTests) targetMeta.sourceTests.add(st)
        }
      } else {
        addImpl(resolved, 2, 60, `imported by ${implRel}`)
      }
    }
    // Demote thin barrel re-export files once their real implementation target is promoted to Tier 1,
    // so a 28-byte `export * from './jwk'` never steals a MAX_IMPL_FILES slot from the real impl!
    if (thinBarrel && promotedBarrelTarget && barrelMeta) {
      barrelMeta.tier = 3
      barrelMeta.score = 10
    }
  }

  // Step 5: Shared helper to load a localized implementation file verbatim or with per-test symbol anchoring
  if (options.resolveAllowedFile) {
    for (const path of implCandidates.keys()) {
      if (!await options.resolveAllowedFile(path)) implCandidates.delete(path)
    }
  }
  const globalAnchorSymbols = extractFailureAnchorSymbols(allAssertions, testContextFiles)
  const testFileByAbs = new Map(testContextFiles.map((tf) => [tf.resolvedPath, tf]))
  const rankedImpls = [...implCandidates.entries()].sort(
    (a, b) => a[1].tier - b[1].tier || b[1].score - a[1].score || a[0].localeCompare(b[0]),
  )
  const tier1Count = rankedImpls.filter(([, m]) => m.tier === 1).length
  const loadedImplCache = new Map<string, LocalizedSourceFile | null>()

  const loadImplFile = async (
    absPath: string,
    meta: { tier: 1 | 2 | 3; reason: string; lines: number[]; sourceTests: Set<string> },
    budget: number,
    overrideTests?: readonly LocalizedSourceFile[],
  ): Promise<LocalizedSourceFile | undefined> => {
    const cacheKey = JSON.stringify([absPath, budget, overrideTests?.map((t) => t.file)])
    if (loadedImplCache.has(cacheKey)) {
      return loadedImplCache.get(cacheKey) ?? undefined
    }
    const rel = normSlash(relative(cwd, absPath))
    try {
      const text = (await readFile(absPath, { encoding: 'utf8', signal })).replace(/\r\n/g, '\n')
      if (text.includes('\u0000')) {
        loadedImplCache.set(cacheKey, null)
        return undefined
      }
      const lines = text.split('\n')

      // Tier 1: full verbatim when reasonably sized; Tier 2 stack-frame-only large helpers: tight window around frame.
      // For large (>450 line / >18KB) files without explicit stack line numbers, anchor deterministically using
      // symbols from THAT file's own failing test(s) first (preventing noisy unrelated test suites from crowding it out!).
      const preferWindowedStack = meta.tier >= 2 && meta.lines.length > 0 && lines.length > 100
      const isComplete = !preferWindowedStack && lines.length <= MAX_FULL_IMPL_LINES
        && text.length <= Math.min(budget, MAX_FULL_IMPL_CHARS)
      let windowSeeds: number[] = []
      if (!isComplete) {
        if (meta.lines.length > 0) {
          windowSeeds = meta.lines
        } else {
          const ownTests = overrideTests
            ? [...overrideTests]
            : [...meta.sourceTests]
                .map((tAbs) => testFileByAbs.get(tAbs))
                .filter((tf): tf is LocalizedSourceFile => tf !== undefined)
          const ownTestRelSet = new Set(ownTests.map((tf) => tf.file))
          const ownAssertions = allAssertions.filter((a) => a.file && ownTestRelSet.has(a.file))
          const perFileSymbols = ownTests.length > 0
            ? extractFailureAnchorSymbols(ownAssertions, ownTests)
            : globalAnchorSymbols
          windowSeeds = findSymbolAnchorLines(lines, perFileSymbols.length > 0 ? perFileSymbols : globalAnchorSymbols)
        }
      }
      const retry = expanded.has(absPath)
      const content = isComplete
        ? text
        : fitWindowedExcerpt(lines, windowSeeds, retry ? 34 : IMPL_SNIPPET_RADIUS, retry ? 5 : 4, budget)
      if (content.length === 0) return undefined

      const loaded: LocalizedSourceFile = {
        file: rel,
        resolvedPath: absPath,
        isTestFile: isTestFilePath(rel),
        totalLines: lines.length,
        isComplete,
        content,
        reason: meta.reason,
      }
      loadedImplCache.set(cacheKey, loaded)
      return loaded
    } catch {
      loadedImplCache.set(cacheKey, null)
      return undefined
    }
  }

  const implFiles: LocalizedSourceFile[] = []
  let totalImplChars = 0

  for (const [index, [absPath, meta]] of rankedImpls.entries()) {
    if (signal?.aborted) break
    if (implFiles.length >= MAX_IMPL_FILES) break
    // Skip low-signal Tier-3 helper/type imports whenever multiple primary modules already need attention
    if (meta.tier === 3 && tier1Count >= 2) continue

    const remaining = MAX_TOTAL_IMPL_CHARS - totalImplChars
    if (remaining <= 0) break
    const slots = meta.tier === 1 ? Math.min(MAX_IMPL_FILES - implFiles.length, tier1Count - index) : 1
    const loaded = await loadImplFile(absPath, meta, Math.floor(remaining / slots))
    if (!loaded) continue
    totalImplChars += loaded.content.length
    implFiles.push(loaded)
  }

  // Step 6: Build per-module FocusedModuleTask buckets ONLY when 2..3 failing test files exist
  // AND fast single-file test commands can be safely synthesized.
  // For >=4 modules, bounded mini-batches (MAX_IMPL_FILES=4) avoid the 6-10 serial RTT latency floor.
  const focusedModules: FocusedModuleTask[] = []
  const explicitCommands = new Map(Object.entries(options.focusedCommands ?? {})
    .map(([file, command]) => [pathKey(normSlash(file)), command.trim()]))
  if ((testContextFiles.length >= 2 && testContextFiles.length <= 3) || options.focusedCommands) {
    const failingCommands = failingChecks.map((c) => c.command)
    const sortedTests = [...testContextFiles].sort((a, b) => a.file.localeCompare(b.file))

    for (const tf of sortedTests) {
      if (signal?.aborted) break
      const fastCheckCommand = explicitCommands.get(pathKey(tf.file))
        || (testContextFiles.length >= 2 && testContextFiles.length <= 3 ? synthesizeFastTestCommand(failingCommands, tf.file, cwd) : undefined)
      if (!fastCheckCommand) continue

      const modImpls: LocalizedSourceFile[] = []
      const hasModTier1 = rankedImpls.some(([, m]) => m.tier === 1 && m.sourceTests.has(tf.resolvedPath))
      const candidates = rankedImpls.filter(([, meta]) =>
        meta.sourceTests.has(tf.resolvedPath) && (!hasModTier1 || meta.tier < 3),
      )
      let remaining = MAX_TOTAL_IMPL_CHARS
      for (const [index, [absPath, meta]] of candidates.entries()) {
        const slots = Math.min(2 - modImpls.length, candidates.length - index)
        const loaded = await loadImplFile(absPath, meta, Math.floor(remaining / slots), [tf])
        if (loaded) {
          modImpls.push(loaded)
          remaining -= loaded.content.length
          if (modImpls.length === 2) break
        }
      }
      if (modImpls.length === 0) continue

      const implPathSet = new Set(modImpls.map((f) => f.file))
      const matchedAssertions = allAssertions.filter(
        (a) => a.file === tf.file || (a.file !== undefined && implPathSet.has(a.file)),
      )
      const modAssertions: FailingAssertionItem[] = matchedAssertions.length > 0
        ? matchedAssertions
        : [
            {
              toolchain: 'generic',
              category: 'assertion',
              file: tf.file,
              message: `Failing test module ${tf.file} (${tf.reason})`,
              excerpt: '',
            },
          ]

      focusedModules.push({
        id: tf.file,
        testFile: tf.file,
        fastCheckCommand,
        failingAssertions: modAssertions,
        implFiles: modImpls,
        testContextFiles: [tf],
        failureScore: Math.max(1, modAssertions.length),
        attempts: 0,
      })
    }
  }

  const relevantFiles = new Set<string>()
  const relatedTests = new Set<string>()
  for (const file of implFiles) {
    relevantFiles.add(file.resolvedPath)
    for (const test of implCandidates.get(file.resolvedPath)?.sourceTests ?? []) {
      relatedTests.add(test)
      relevantFiles.add(test)
    }
  }
  const evidencePriority = (file?: string) => file && relevantFiles.has(resolve(cwd, file)) ? 1 : 0
  return {
    failingAssertions: allAssertions.sort((a, b) => evidencePriority(b.file) - evidencePriority(a.file)).slice(0, 20),
    implFiles,
    testContextFiles: testContextFiles.sort((a, b) =>
      Number(relatedTests.has(b.resolvedPath)) - Number(relatedTests.has(a.resolvedPath)),
    ),
    focusedModules: (explicitCommands.size > 0 || (focusedModules.length >= 2 && focusedModules.length <= 3))
      && new Set(focusedModules.map((module) => module.fastCheckCommand)).size === focusedModules.length ? focusedModules : [],
  }
}
