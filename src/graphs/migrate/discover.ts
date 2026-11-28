import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'
import { isTestFilePath } from '../fix-loop/localize.js'
import type { MigrateBatch, MigrateFileSlice, MigrateInput } from './types.js'

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'lib', 'out', 'target',
  '.next', '.nuxt', '.turbo', '.cache', '.pnpm', 'coverage', '.venv', 'venv', '__pycache__',
])

const SOURCE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.go', '.rs', '.java', '.kt', '.cs', '.cpp', '.cc', '.c', '.h', '.hpp',
  '.rb', '.php', '.swift', '.vue', '.svelte',
])

const MAX_SCAN_FILES = 2_500
const MAX_FILE_BYTES = 350_000
const MAX_FULL_FILE_LINES = 450
const MAX_FULL_FILE_CHARS = 16_000
const WINDOW_RADIUS = 22
export const MAX_TARGET_FILES = 32

type ScopeOptions = Pick<MigrateInput, 'cwd' | 'files' | 'symbols' | 'pattern' | 'scopeHints' | 'excludeFiles' | 'allowEditTests'> & {
  readonly signal?: AbortSignal
}

interface SourceFile {
  readonly rel: string
  readonly abs: string
  readonly explicit: boolean
}

function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

function relativeFile(cwd: string, path: string): string {
  return relative(cwd, path).replace(/\\/g, '/')
}

function resolveInsideWorkspace(filePath: string, cwd: string): string | undefined {
  if (!filePath || filePath.startsWith('node:') || filePath.startsWith('<')) return undefined
  const candidate = resolve(cwd, filePath)
  const rel = relativeFile(cwd, candidate)
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return undefined
  if (rel.split('/').some((part) => SKIP_DIRS.has(pathKey(part)))) return undefined
  return candidate
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function compileMatcher(pattern?: string, symbols?: readonly string[]): RegExp | undefined {
  if (pattern?.trim()) {
    try {
      return new RegExp(pattern.trim(), 'gm')
    } catch {
      return new RegExp(escapeRegex(pattern.trim()), 'gm')
    }
  }
  const clean = (symbols ?? []).map((s) => s.trim()).filter((s) => s.length >= 2)
  return clean.length ? new RegExp(clean.map(escapeRegex).join('|'), 'g') : undefined
}

function findMatchLines(text: string, matcher?: RegExp): number[] {
  if (!matcher) return []
  const lines: number[] = []
  let line = 1
  let endOfLine = text.indexOf('\n')
  for (const match of text.matchAll(matcher)) {
    while (endOfLine !== -1 && endOfLine < match.index) {
      line += 1
      endOfLine = text.indexOf('\n', endOfLine + 1)
    }
    if (lines.at(-1) !== line) lines.push(line)
  }
  return lines
}

function isThinBarrel(sourceText: string): boolean {
  const nonEmpty = sourceText
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('//') && !l.startsWith('/*') && !l.startsWith('*'))
  return nonEmpty.length > 0 && nonEmpty.length <= 16 && nonEmpty.every((l) => /^export\b/.test(l))
}

/** Build verbatim windows for edit matching, including the import block when it fits. */
function buildVerbatimWindows(lines: readonly string[], matchedLines: readonly number[], maxChars: number) {
  const windows = [{ start: 1, end: Math.min(lines.length, 25) }]
  for (const line of matchedLines) {
    const start = Math.max(1, line - WINDOW_RADIUS)
    const end = Math.min(lines.length, line + WINDOW_RADIUS)
    const prev = windows[windows.length - 1]!
    if (start <= prev.end + 3) {
      prev.end = Math.max(prev.end, end)
    } else if (windows.length < 6) {
      windows.push({ start, end })
    }
  }

  const parts: string[] = []
  let used = 0
  for (const window of windows) {
    const header = `// --- Lines ${window.start}-${window.end} of ${lines.length} ---`
    const body = lines.slice(window.start - 1, window.end).join('\n')
    const block = `${header}\n${body}`
    const size = block.length + (parts.length > 0 ? 2 : 0)
    if (used + size > maxChars) break
    parts.push(block)
    used += size
  }
  const shown = windows.slice(0, parts.length)
  return {
    content: parts.join('\n\n'),
    includesMatches: matchedLines.every((line) => shown.some((window) => line >= window.start && line <= window.end)),
  }
}

async function isPhysicalPath(cwd: string, physicalCwd: string, file: string): Promise<boolean> {
  return relative(resolve(physicalCwd, relative(cwd, file)), await realpath(file)) === ''
}

/** Resolve a selected file to the same path for writes, snapshots and observation. */
export async function createMigrationFileResolver(cwd: string, files: readonly string[]) {
  const physicalCwd = await realpath(cwd)
  const allowed = new Map(files.map((file) => [pathKey(file), resolve(cwd, file)]))
  return async (file: string) => {
    const allowedPath = allowed.get(pathKey(relativeFile(cwd, file)))
    if (!allowedPath) return undefined
    try {
      return await isPhysicalPath(cwd, physicalCwd, allowedPath) ? allowedPath : undefined
    } catch {
      return undefined
    }
  }
}

async function selectSources(options: ScopeOptions, scan: boolean): Promise<{
  readonly files: readonly SourceFile[]
  readonly issues: string[]
}> {
  const { cwd, allowEditTests, signal } = options
  const physicalCwd = await realpath(cwd)
  const excluded = (options.excludeFiles ?? []).flatMap((file) => {
    const path = resolveInsideWorkspace(file.trim(), cwd)
    return path === undefined ? [] : [pathKey(relativeFile(cwd, path))]
  })
  const isExcluded = (rel: string) => {
    const key = pathKey(rel)
    return excluded.some((path) => path === '' || key === path || key.startsWith(`${path}/`))
  }
  const files = new Map<string, SourceFile>()
  const issues: string[] = []
  const roots: string[] = []
  const add = (abs: string, explicit: boolean): boolean => {
    const rel = relativeFile(cwd, abs)
    const key = pathKey(rel)
    if (files.has(key) || isExcluded(rel) || (!allowEditTests && isTestFilePath(rel))) return true
    if (files.size >= MAX_SCAN_FILES) return false
    files.set(key, { rel, abs, explicit })
    return true
  }

  const includePath = async (path: string, explicit: boolean): Promise<boolean> => {
    const abs = resolveInsideWorkspace(path, cwd)
    if (abs !== undefined && isExcluded(relativeFile(cwd, abs))) return true
    try {
      if (abs === undefined || !await isPhysicalPath(cwd, physicalCwd, abs)) throw new Error('invalid path')
      const info = await stat(abs)
      if (info.isFile()) return add(abs, explicit)
      if (!explicit && info.isDirectory()) {
        roots.push(abs)
        return true
      }
    } catch {
      // Keep the caller's boundary and record the unreadable path.
    }
    issues.push(`Invalid ${explicit ? 'target file' : 'scope hint'}: ${path}`)
    return true
  }

  for (const path of options.files ?? []) {
    if (signal?.aborted) break
    if (!await includePath(path, true)) {
      issues.push(`Scan limit of ${MAX_SCAN_FILES} files reached.`)
      return { files: [...files.values()], issues }
    }
  }
  if (scan && !signal?.aborted) {
    if (options.scopeHints?.length) {
      for (const hint of options.scopeHints) {
        if (signal?.aborted) break
        if (!await includePath(hint, false)) {
          issues.push(`Scan limit of ${MAX_SCAN_FILES} files reached.`)
          return { files: [...files.values()], issues }
        }
      }
    } else {
      roots.push(resolve(cwd))
    }
  }

  const visited = new Set<string>()
  for (let i = 0; i < roots.length; i += 1) {
    if (signal?.aborted) break
    const dir = roots[i]!
    const key = pathKey(dir)
    if (visited.has(key) || isExcluded(relativeFile(cwd, dir))) continue
    visited.add(key)
    try {
      const entries = await readdir(dir, { withFileTypes: true })
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue
        const full = join(dir, entry.name)
        if (entry.isDirectory() && !SKIP_DIRS.has(pathKey(entry.name))) {
          roots.push(full)
        } else if (entry.isFile() && SOURCE_EXTENSIONS.has(extname(entry.name).toLowerCase()) && !add(full, false)) {
          issues.push(`Scan limit of ${MAX_SCAN_FILES} files reached.`)
          return { files: [...files.values()], issues }
        }
      }
    } catch {
      issues.push(`Could not read directory: ${relativeFile(cwd, dir) || '.'}`)
    }
  }
  if (signal?.aborted) issues.push('File scan interrupted.')
  return { files: [...files.values()], issues }
}

async function readSource(file: SourceFile, issues: string[], signal?: AbortSignal): Promise<string | undefined> {
  try {
    const info = await stat(file.abs)
    if (!info.isFile() || info.size > MAX_FILE_BYTES) {
      issues.push(`Cannot inspect file within the ${MAX_FILE_BYTES}-byte limit: ${file.rel}`)
      return undefined
    }
    const text = (await readFile(file.abs, { encoding: 'utf8', signal })).replace(/\r\n/g, '\n')
    if (!text.includes('\u0000')) return text
    issues.push(`Cannot inspect binary file: ${file.rel}`)
  } catch {
    issues.push(`Could not read file: ${file.rel}`)
  }
  return undefined
}

export interface DiscoverMigrationResult {
  readonly filesScanned: number
  readonly discoveredFiles: readonly string[]
  readonly scopeFiles: readonly string[]
  readonly issues: readonly string[]
  readonly batches: readonly MigrateBatch[]
}

/** Discover scoped call sites and group the selected source into sequential batches. */
export async function discoverAndBatchMigrationTargets(options: ScopeOptions & {
  readonly allowEditTests: boolean
  readonly batchMaxFiles: number
  readonly batchMaxChars: number
}): Promise<DiscoverMigrationResult> {
  const { batchMaxFiles, batchMaxChars, signal } = options
  const matcher = compileMatcher(options.pattern, options.symbols)
  const { files, issues } = await selectSources(options, matcher !== undefined || !options.files?.length)
  const slices: MigrateFileSlice[] = []
  const scopeFiles: string[] = []
  const fileCharLimit = Math.min(MAX_FULL_FILE_CHARS, batchMaxChars)

  for (const file of files) {
    if (signal?.aborted) {
      issues.push('Target discovery interrupted.')
      break
    }
    const text = await readSource(file, issues, signal)
    if (text === undefined) continue
    scopeFiles.push(file.rel)
    if (!text) continue
    const matchedLines = findMatchLines(text, matcher)
    if (!file.explicit && (matcher ? matchedLines.length === 0 : isThinBarrel(text))) continue
    if (slices.length >= MAX_TARGET_FILES) {
      issues.push(`Migration target limit of ${MAX_TARGET_FILES} files reached.`)
      break
    }

    const lines = text.split('\n')
    const isComplete = lines.length <= MAX_FULL_FILE_LINES && text.length <= fileCharLimit
    const { content, includesMatches } = isComplete
      ? { content: text, includesMatches: true }
      : buildVerbatimWindows(lines, matchedLines, fileCharLimit)
    if (!content) {
      issues.push(`Source does not fit in the batch character budget: ${file.rel}`)
      continue
    }
    if (!isComplete && !options.pattern?.trim() && (!matchedLines.length || !includesMatches)) {
      issues.push(`Source context is incomplete without a residual pattern: ${file.rel}`)
    }
    slices.push({
      file: file.rel,
      resolvedPath: file.abs,
      totalLines: lines.length,
      isComplete,
      content,
      matchedLines: matchedLines.slice(0, 20),
      reason: file.explicit ? 'explicit target file' : `matched migration criteria (${matchedLines.length} lines)`,
    })
  }

  const batches: MigrateBatch[] = []
  let current: MigrateFileSlice[] = []
  let currentChars = 0
  for (const slice of slices) {
    if (current.length > 0 && (current.length >= batchMaxFiles || currentChars + slice.content.length > batchMaxChars)) {
      batches.push({ index: batches.length + 1, files: current })
      current = []
      currentChars = 0
    }
    current.push(slice)
    currentChars += slice.content.length
  }
  if (current.length) batches.push({ index: batches.length + 1, files: current })

  return {
    filesScanned: scopeFiles.length,
    discoveredFiles: slices.map((file) => file.file),
    scopeFiles,
    issues,
    batches,
  }
}

/** Count residual matches using the same file scope and regex semantics as discovery. */
async function countScopedMatches(options: ScopeOptions, scan: boolean): Promise<{
  readonly count: number
  readonly files: readonly string[]
  readonly issues: readonly string[]
}> {
  if (!options.pattern?.trim()) return { count: 0, files: [], issues: [] }
  const matcher = compileMatcher(options.pattern)!
  const { files, issues } = await selectSources(options, scan)
  let count = 0
  const hitFiles: string[] = []
  for (const file of files) {
    if (options.signal?.aborted) {
      issues.push('Residual scan interrupted.')
      break
    }
    const text = await readSource(file, issues, options.signal)
    if (text === undefined) continue
    const matches = text.match(matcher)?.length ?? 0
    if (matches > 0) {
      count += matches
      hitFiles.push(file.rel)
    }
  }
  return { count, files: hitFiles, issues }
}

/** Verify the full migration scope, including files that were not initial matches. */
export async function countMigrationResiduals(options: ScopeOptions): ReturnType<typeof countScopedMatches> {
  return countScopedMatches(options, true)
}

/** Count occurrences in an explicit list of files. */
export async function countResidualPatternMatches(options: {
  readonly cwd: string
  readonly files: readonly string[]
  readonly pattern?: string
  readonly signal?: AbortSignal
}): ReturnType<typeof countScopedMatches> {
  return countScopedMatches({ ...options, allowEditTests: true }, false)
}
