import { readFile, stat } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { isTestFilePath } from '../fix-loop/localize.js'
import type { LocalizedSourceFile } from '../fix-loop/types.js'
import { pathKey } from '../scoped-files.js'
import type { LiveCycleResult } from './types.js'

const MAX_IMPL_FILES = 4
const MAX_TOTAL_IMPL_CHARS = 28_000
const MAX_FULL_FILE_LINES = 450
const WINDOW_RADIUS = 25

function normSlash(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '')
}

function resolveInsideWorkspace(filePath: string, cwd: string): string | undefined {
  if (!filePath || filePath.startsWith('node:') || filePath.startsWith('<')) return undefined
  const clean = filePath.replace(/^file:\/\//i, '').replace(/^\/([A-Za-z]:)/, '$1')
  const candidate = isAbsolute(clean) ? resolve(clean) : resolve(cwd, clean)
  const rel = normSlash(relative(cwd, candidate))
  if (rel.startsWith('..') || isAbsolute(rel) || rel.includes('node_modules/')) return undefined
  return candidate
}

async function isRegularFile(absPath: string): Promise<boolean> {
  try {
    return (await stat(absPath)).isFile()
  } catch {
    return false
  }
}

async function resolveRelativeImport(baseDir: string, spec: string, cwd: string): Promise<string | undefined> {
  if (!spec.startsWith('.')) return undefined
  const stripped = spec.replace(/\.(?:js|mjs|cjs|jsx)$/, '')
  const candidates = [
    resolve(baseDir, spec),
    resolve(baseDir, `${stripped}.ts`),
    resolve(baseDir, `${stripped}.tsx`),
    resolve(baseDir, `${stripped}.mjs`),
    resolve(baseDir, `${stripped}.js`),
    resolve(baseDir, stripped, 'index.ts'),
    resolve(baseDir, stripped, 'index.mjs'),
    resolve(baseDir, stripped, 'index.js'),
  ]
  for (const cand of candidates) {
    const safe = resolveInsideWorkspace(cand, cwd)
    if (safe && (await isRegularFile(safe))) return safe
  }
  return undefined
}

/** Extract source file paths + optional line numbers from server command, stack traces, and failing logs. */
function extractCandidatesFromText(text: string): Array<{ file: string; line?: number }> {
  const out: Array<{ file: string; line?: number }> = []
  // Match stack frames & file paths like `src/server.ts:42:10`, `file:///.../app.mjs:18:5`, or `app.py", line 24`
  const patterns = [
    /(?:file:\/\/\/)?([A-Za-z]:[^\s():"']+\.(?:[cm]?[jt]sx?|py|go|rs)|(?:\.{0,2}\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.(?:[cm]?[jt]sx?|py|go|rs)):(\d+)/g,
    /File "([^"]+\.py)", line (\d+)/g,
    /["']([^"'\r\n]+\.(?:[cm]?[jt]sx?|py|go|rs))["']/g,
    /(?:^|\s)((?:[A-Za-z]:)?(?:\.{0,2}[/\\])?[A-Za-z0-9_.-]+(?:[/\\][A-Za-z0-9_.-]+)*\.(?:[cm]?[jt]sx?|py|go|rs))(?=[\s;&|]|$)/g,
  ]
  for (const re of patterns) {
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      const file = m[1]
      if (!file) continue
      const line = m[2] ? Number.parseInt(m[2], 10) : undefined
      out.push(line !== undefined && Number.isFinite(line) ? { file, line } : { file })
    }
  }
  return out
}

function buildVerbatimWindow(lines: readonly string[], anchorLines: readonly number[], maxChars: number): string {
  if (lines.length === 0) return ''
  const sorted = [...new Set(anchorLines.map((l) => Math.max(1, Math.min(lines.length, l))))].sort((a, b) => a - b)
  const windows: Array<{ start: number; end: number }> = [{ start: 1, end: Math.min(lines.length, 30) }]
  for (const ln of sorted) {
    const start = Math.max(1, ln - WINDOW_RADIUS)
    const end = Math.min(lines.length, ln + WINDOW_RADIUS)
    const prev = windows[windows.length - 1]
    if (prev && start <= prev.end + 3) {
      prev.end = Math.max(prev.end, end)
    } else if (windows.length < 5) {
      windows.push({ start, end })
    }
  }
  const parts: string[] = []
  let used = 0
  for (const w of windows) {
    const block = `// --- Lines ${w.start}-${w.end} of ${lines.length} ---\n${lines.slice(w.start - 1, w.end).join('\n')}`
    if (used + block.length > maxChars && parts.length > 0) break
    parts.push(block)
    used += block.length + 2
  }
  return parts.join('\n\n')
}

/**
 * 0-Token deterministic localizer for live-server failures:
 * Ranks explicit `targetFiles`, stack-trace files from server boot/500 logs,
 * entry script parsed from `startCommand`, and 1-hop local imports of the entry script.
 */
export async function localizeLiveServerFiles(options: {
  readonly cwd: string
  readonly startCommand: string
  readonly setupCommands?: readonly string[]
  readonly commands?: readonly string[]
  readonly cycle: LiveCycleResult
  readonly targetFiles?: readonly string[]
  readonly expandFiles?: readonly string[]
  readonly allowEditTests: boolean
  readonly signal?: AbortSignal
}): Promise<readonly LocalizedSourceFile[]> {
  const { cwd, startCommand, setupCommands, commands, cycle, targetFiles, expandFiles, allowEditTests, signal } = options
  const scores = new Map<string, { score: number; lines: Set<number>; reasons: Set<string> }>()
  const checkFiles = new Set<string>()
  for (const command of commands ?? []) {
    for (const hit of extractCandidatesFromText(command)) {
      const abs = resolveInsideWorkspace(hit.file, cwd)
      if (abs) checkFiles.add(pathKey(abs))
    }
  }
  const isCheckFile = (rel: string, abs: string) => isTestFilePath(rel) || checkFiles.has(pathKey(abs))
    || Boolean(commands?.length && /(?:^|\/)(?:smoke\.[^/]+|playwright\.config\.[^/]+)$/i.test(rel))

  const bump = async (rawPath: string, delta: number, reason: string, line?: number): Promise<string | undefined> => {
    const abs = resolveInsideWorkspace(rawPath, cwd)
    if (!abs || !(await isRegularFile(abs))) return undefined
    const rel = normSlash(relative(cwd, abs))
    if (!allowEditTests && isCheckFile(rel, abs)) return undefined
    const rec = scores.get(abs) ?? { score: 0, lines: new Set<number>(), reasons: new Set<string>() }
    rec.score += delta
    rec.reasons.add(reason)
    if (line !== undefined) rec.lines.add(line)
    scores.set(abs, rec)
    return abs
  }

  // 1. Explicit targetFiles
  for (const fp of targetFiles ?? []) {
    await bump(fp, 220, 'explicit targetFile')
  }

  // 2. Files referenced in failing probe server stack traces & boot logs
  const traceText = [
    cycle.bootError ?? '',
    cycle.serverLogsTail,
    ...cycle.probeResults.filter((r) => !r.passed).map((r) => `${r.serverLogDelta}\n${r.responseBodySnippet}`),
  ].join('\n')
  for (const hit of extractCandidatesFromText(traceText)) {
    await bump(hit.file, hit.line ? 200 : 120, hit.line ? `server stack trace L${hit.line}` : 'server log reference', hit.line)
  }
  for (const result of cycle.commandResults) {
    if (result.passed) continue
    for (const hit of extractCandidatesFromText(result.rawOutput.slice(-8_000))) {
      await bump(hit.file, 125, 'project check output', hit.line)
    }
  }
  const failedSetup = new Set(cycle.setupResults?.filter((result) => !result.passed).map((result) => result.command))
  for (const command of setupCommands ?? []) {
    const instantiated = cycle.services?.some(({ port }) => failedSetup.has(command.replace(/\{\{\s*PORT\s*\}\}/g, String(port))))
    for (const hit of extractCandidatesFromText(command)) {
      await bump(hit.file, failedSetup.has(command) || instantiated ? 205 : 75, 'setup command', hit.line)
    }
  }

  // 3. Entry script parsed from `startCommand` + its 1-hop local imports
  const entryAbsPaths: string[] = []
  for (const hit of extractCandidatesFromText(startCommand)) {
    const abs = await bump(hit.file, 160, 'server entry command')
    if (abs) entryAbsPaths.push(abs)
  }
  for (const entryAbs of entryAbsPaths.slice(0, 2)) {
    try {
      const src = await readFile(entryAbs, { encoding: 'utf8', signal })
      const importRe = /(?:from|import|require\()\s*['"]([^'"]+)['"]/g
      let m: RegExpExecArray | null
      while ((m = importRe.exec(src)) !== null) {
        const imported = await resolveRelativeImport(dirname(entryAbs), m[1]!, cwd)
        if (imported) {
          await bump(imported, 110, 'imported by server entry')
        }
      }
    } catch {
      // ignore
    }
  }

  // 4. Boost retried/expanded files
  const expandSet = new Set((expandFiles ?? []).map(normSlash))
  for (const [abs, rec] of scores) {
    const rel = normSlash(relative(cwd, abs))
    if (expandSet.has(rel)) rec.score += 60
  }

  const ranked = [...scores.entries()].sort((a, b) => b[1].score - a[1].score)
  const out: LocalizedSourceFile[] = []
  let budgetLeft = MAX_TOTAL_IMPL_CHARS

  for (const [abs, info] of ranked) {
    if (out.length >= MAX_IMPL_FILES || budgetLeft < 800) break
    let text: string
    try {
      text = (await readFile(abs, { encoding: 'utf8', signal })).replace(/\r\n/g, '\n')
    } catch {
      continue
    }
    if (text.includes('\u0000')) continue
    const rel = normSlash(relative(cwd, abs))
    const lines = text.split('\n')
    const slotLimit = Math.min(budgetLeft, 14_000)
    const isComplete = lines.length <= MAX_FULL_FILE_LINES && text.length <= slotLimit
    const content = isComplete ? text : buildVerbatimWindow(lines, [...info.lines], slotLimit)
    out.push({
      file: rel,
      resolvedPath: abs,
      totalLines: lines.length,
      isComplete,
      isTestFile: isCheckFile(rel, abs),
      content,
      reason: [...info.reasons].slice(0, 2).join(', '),
    })
    budgetLeft -= content.length
  }

  return out
}
