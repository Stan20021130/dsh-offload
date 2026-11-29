import { spawn, type ChildProcess } from 'node:child_process'
import { cleanBuildLog } from '../triage/cleaner.js'
import { parseAndClusterErrors } from '../triage/parsers.js'
import type { CheckCommandResult, FileSnapshot } from './types.js'

const MAX_CAPTURE_BYTES = 1024 * 1024
const POWERSHELL_SYNTAX_RE = /(?:\$env:|\$LASTEXITCODE|\b(?:Remove-Item|Get-ChildItem|Select-Object|Out-String|Write-Output|Set-Location|Get-Content|ForEach-Object|Where-Object)\b)/i
const EXPLICIT_FAILURE_RE = /(?:⎯+\s*Failed Tests\s+\d+|Test Files\s+\d+\s+failed\b|Test Suites:\s*\d+\s+failed\b|Tests:\s*\d+\s+failed\b|error TS\d{4}:|error\[E\d{4}\]:|^=+\s*FAILURES\s*=+|^FAILED\s+\S+\.py\b|^FAILED\s+\((?:failures|errors)=\d+|^---\s+FAIL:\s+\S+|\[ERROR\]\s+COMPILATION ERROR|\bBUILD FAILED\b)/m

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      killer.on('error', () => child.kill())
      killer.on('exit', (code) => {
        if (code !== 0) child.kill()
      })
      killer.unref()
    } else {
      process.kill(-pid, 'SIGKILL')
    }
  } catch {
    // Already exited
  }
}

/** Extract concise verification summary lines (e.g. Test Files / Tests / Duration / 0 errors) for the receipt. */
export function extractVerificationReceiptLines(rawOutput: string): string[] {
  const cleaned = cleanBuildLog(rawOutput).cleaned
  const lines = cleaned
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)

  // Scan the last 120 lines so trailing coverage tables (e.g. Vitest v8 coverage) never hide Test Files / Tests totals
  const tail = lines.slice(-120)
  const out: string[] = []
  const seen = new Set<string>()
  for (const line of tail) {
    if (
      /^(?:Test Files|Tests|Test Suites|Snapshots|Duration|Time:|Ran \d+ tests?|ok\s+\S+|test result:\s*ok|Found 0 errors|Done in|Built in|\d+\s+passed)/i.test(
        line,
      )
    ) {
      const clipped = line.slice(0, 140)
      if (!seen.has(clipped)) {
        seen.add(clipped)
        out.push(clipped)
      }
      if (out.length >= 5) break
    }
  }
  return out
}

/** Compute an objective numeric failure count for monotonic progress & rollback decisions. */
export function countFailuresInOutput(rawOutput: string, passed: boolean): number {
  if (passed) return 0
  const cleaned = cleanBuildLog(rawOutput).cleaned

  // 1. Vitest / Jest summary line: `Tests  14 failed | 246 passed (260)`
  const vitestTests = /Tests\s+(\d+)\s+failed\b/i.exec(cleaned)
  if (vitestTests?.[1]) return Number(vitestTests[1])

  // 2. Pytest summary line (`5 failed, 20 passed`) or Python unittest (`FAILED (failures=2, errors=1)`)
  const pytestFailed = /(\d+)\s+failed\b/i.exec(cleaned)
  if (pytestFailed?.[1]) return Number(pytestFailed[1])

  const unittestMatch = /FAILED\s*\(([^)]+)\)/.exec(cleaned)
  if (unittestMatch?.[1]) {
    let sum = 0
    for (const m of unittestMatch[1].matchAll(/(?:failures|errors)=(\d+)/gi)) {
      sum += Number(m[1] ?? 0)
    }
    if (sum > 0) return sum
  }

  // 3. TypeScript / Rust / ESLint / generic parsed error count
  const parsed = parseAndClusterErrors(cleaned, 30)
  if (parsed.parsedErrorCount > 0) return parsed.parsedErrorCount

  return 1
}

function runSingleCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<CheckCommandResult> {
  const startedAt = performance.now()

  return new Promise<CheckCommandResult>((resolvePromise) => {
    if (signal?.aborted) {
      resolvePromise({
        command,
        passed: false,
        exitCode: null,
        timedOut: false,
        signalName: 'ABORTED',
        durationMs: 0,
        rawOutput: 'Aborted before start.',
        failureScore: 1,
        summaryLines: [],
      })
      return
    }

    const usePowerShellOnWin = process.platform === 'win32' && POWERSHELL_SYNTAX_RE.test(command)
    const spawnEnv = {
      ...process.env,
      CI: process.env['CI'] ?? 'true',
      ...env,
    }

    const child = usePowerShellOnWin
      ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
          cwd,
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: spawnEnv,
        })
      : spawn(command, {
          cwd,
          shell: true,
          detached: process.platform !== 'win32',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: spawnEnv,
        })

    const chunks: Buffer[] = []
    let capturedBytes = 0
    let outputTruncated = false
    let timedOut = false
    let settled = false

    const append = (data: Buffer): void => {
      const rem = MAX_CAPTURE_BYTES - capturedBytes
      if (data.byteLength > rem) outputTruncated = true
      if (rem === 0) return
      if (data.byteLength <= rem) {
        chunks.push(data)
        capturedBytes += data.byteLength
      } else {
        chunks.push(data.subarray(0, rem))
        capturedBytes += rem
      }
    }

    child.stdout?.on('data', append)
    child.stderr?.on('data', append)

    const onAbort = (): void => killProcessTree(child)
    signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child)
    }, timeoutMs)
    if (typeof timer === 'object' && 'unref' in timer) timer.unref()

    const finish = (exitCode: number | null, sig: NodeJS.Signals | null, err?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)

      let rawOutput = Buffer.concat(chunks).toString('utf8')
      if (err) {
        rawOutput = `${rawOutput}${rawOutput ? '\n' : ''}Spawn error: ${err.message}`
      }
      const swallowed = exitCode === 0 && EXPLICIT_FAILURE_RE.test(rawOutput)
      const passed = exitCode === 0 && !timedOut && !signal?.aborted && sig === null && !err && !swallowed

      resolvePromise({
        command,
        passed,
        exitCode,
        timedOut,
        signalName: signal?.aborted ? 'ABORTED' : sig,
        durationMs: Math.round(performance.now() - startedAt),
        rawOutput,
        ...(outputTruncated ? { outputTruncated } : {}),
        failureScore: countFailuresInOutput(rawOutput, passed),
        summaryLines: extractVerificationReceiptLines(rawOutput),
      })
    }

    child.on('error', (err) => finish(null, null, err))
    child.on('close', (code, sig) => finish(code, sig))
  })
}

/**
 * Strictly sequential check runner (ZERO concurrency).
 * Executes every verification command in order and returns full results + aggregate failure score.
 */
export async function runChecksSequentially(
  commands: readonly string[],
  cwd: string,
  checkTimeoutMs: number,
  signal?: AbortSignal,
  options: {
    readonly deadlineAtMs?: number
    readonly cachedFailures?: ReadonlyMap<string, CheckCommandResult>
    readonly env?: NodeJS.ProcessEnv
  } = {},
): Promise<{
  readonly results: readonly CheckCommandResult[]
  readonly complete: boolean
  readonly allPassed: boolean
  readonly totalFailureScore: number
  readonly reusedCachedFailures: number
}> {
  const results: CheckCommandResult[] = []
  const cachedFailures = options.cachedFailures && new Map(options.cachedFailures)
  let reusedCachedFailures = 0
  for (const cmd of commands) {
    const remainingMs = (options.deadlineAtMs ?? Infinity) - performance.now()
    if (signal?.aborted || remainingMs < 1) break
    const hit = cachedFailures?.get(cmd)
    if (hit && !hit.passed) {
      results.push(hit)
      cachedFailures?.delete(cmd)
      reusedCachedFailures += 1
    } else {
      results.push(await runSingleCommand(cmd, cwd, Math.min(checkTimeoutMs, Math.floor(remainingMs)), signal, options.env))
    }
  }

  const complete = !signal?.aborted && results.length === commands.length
    && results.every((r) => !r.timedOut && r.signalName === null && r.exitCode !== null)
  const allPassed = complete && results.every((r) => r.passed)
  const totalFailureScore = results.reduce((sum, r) => sum + (r.passed ? 0 : Math.max(1, r.failureScore)), 0)
  return { results, complete, allPassed, totalFailureScore, reusedCachedFailures }
}

export function verificationImproved(
  run: Awaited<ReturnType<typeof runChecksSequentially>>,
  previous: {
    readonly checkResults: readonly CheckCommandResult[]
    readonly currentFailureScore: number
  },
): boolean {
  if (run.allPassed) return true
  return run.complete && run.results.length === previous.checkResults.length
    && run.totalFailureScore < previous.currentFailureScore
    && run.results.every((result, index) => {
      const before = previous.checkResults[index]
      return before?.command === result.command
        && (result.passed || (!before.passed && !before.outputTruncated && !result.outputTruncated))
    })
}

interface DiffOp {
  readonly kind: 'equal' | 'del' | 'add'
  readonly line: string
  readonly oldLineNo: number
  readonly newLineNo: number
}

/** Compute exact line-level LCS edit script between `before` and `after` (trimming common prefix/suffix first for speed). */
function computeLineDiffOps(oldLines: readonly string[], newLines: readonly string[]): DiffOp[] {
  let prefix = 0
  const minLen = Math.min(oldLines.length, newLines.length)
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++
  }

  let suffix = 0
  while (
    suffix < minLen - prefix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++
  }

  const ops: DiffOp[] = []
  for (let i = 0; i < prefix; i++) {
    ops.push({ kind: 'equal', line: oldLines[i] ?? '', oldLineNo: i + 1, newLineNo: i + 1 })
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix)
  const midNew = newLines.slice(prefix, newLines.length - suffix)
  const m = midOld.length
  const n = midNew.length

  if (m * n <= 250_000) {
    // Classic LCS DP on the changed middle slice (fast & zero external dependencies)
    const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1))
    for (let i = m - 1; i >= 0; i--) {
      const row = dp[i]!
      const nextRow = dp[i + 1]!
      for (let j = n - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) {
          row[j] = (nextRow[j + 1] ?? 0) + 1
        } else {
          row[j] = Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0)
        }
      }
    }

    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        ops.push({ kind: 'equal', line: midOld[i] ?? '', oldLineNo: prefix + i + 1, newLineNo: prefix + j + 1 })
        i++
        j++
      } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
        ops.push({ kind: 'del', line: midOld[i] ?? '', oldLineNo: prefix + i + 1, newLineNo: prefix + j + 1 })
        i++
      } else {
        ops.push({ kind: 'add', line: midNew[j] ?? '', oldLineNo: prefix + i + 1, newLineNo: prefix + j + 1 })
        j++
      }
    }
    while (i < m) {
      ops.push({ kind: 'del', line: midOld[i] ?? '', oldLineNo: prefix + i + 1, newLineNo: prefix + j + 1 })
      i++
    }
    while (j < n) {
      ops.push({ kind: 'add', line: midNew[j] ?? '', oldLineNo: prefix + i + 1, newLineNo: prefix + j + 1 })
      j++
    }
  } else {
    // Huge-file guard: emit middle replacement block directly
    for (let i = 0; i < m; i++) {
      ops.push({ kind: 'del', line: midOld[i] ?? '', oldLineNo: prefix + i + 1, newLineNo: prefix + 1 })
    }
    for (let j = 0; j < n; j++) {
      ops.push({ kind: 'add', line: midNew[j] ?? '', oldLineNo: prefix + m + 1, newLineNo: prefix + j + 1 })
    }
  }

  for (let s = 0; s < suffix; s++) {
    const oi = oldLines.length - suffix + s
    const ni = newLines.length - suffix + s
    ops.push({ kind: 'equal', line: oldLines[oi] ?? '', oldLineNo: oi + 1, newLineNo: ni + 1 })
  }
  return ops
}

/** Format a clean standard unified diff with 2 lines of surrounding context from exact pre/post snapshots. */
function buildUnifiedSnapshotDiff(relFile: string, before: string | null, after: string | null, mode = 0, context = 2): string {
  const oldLines = before?.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const newLines = after?.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const ops = computeLineDiffOps(oldLines, newLines)

  const changedIndices: number[] = []
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]?.kind !== 'equal') changedIndices.push(i)
  }
  const quotePath = (path: string) => /[\s"\\]/.test(path) ? JSON.stringify(path) : path
  const left = quotePath(`a/${relFile}`)
  const right = quotePath(`b/${relFile}`)
  const gitMode = mode & 0o100 && process.platform !== 'win32' ? '100755' : '100644'
  const out = before === null || after === null
    ? [`diff --git ${left} ${right}`, `${before === null ? 'new' : 'deleted'} file mode ${gitMode}`]
    : []
  if (changedIndices.length === 0) return out.join('\n')

  const hunks: Array<{ start: number; end: number }> = []
  for (const idx of changedIndices) {
    const s = Math.max(0, idx - context)
    const e = Math.min(ops.length - 1, idx + context)
    const prev = hunks[hunks.length - 1]
    if (prev && s <= prev.end + 1) {
      prev.end = Math.max(prev.end, e)
    } else {
      hunks.push({ start: s, end: e })
    }
  }

  out.push(`--- ${before === null ? '/dev/null' : left}`, `+++ ${after === null ? '/dev/null' : right}`)
  for (const h of hunks) {
    const slice = ops.slice(h.start, h.end + 1)
    const first = slice[0]
    if (!first) continue
    let oldCount = 0
    let newCount = 0
    for (const op of slice) {
      if (op.kind !== 'add') oldCount++
      if (op.kind !== 'del') newCount++
    }
    const oldStart = oldCount === 0 ? first.oldLineNo - 1 : first.oldLineNo
    const newStart = newCount === 0 ? first.newLineNo - 1 : first.newLineNo
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (const op of slice) {
      const prefix = op.kind === 'del' ? '-' : op.kind === 'add' ? '+' : ' '
      const terminated = op.line.endsWith('\n')
      out.push(prefix + (terminated ? op.line.slice(0, -1) : op.line))
      if (!terminated) out.push('\\ No newline at end of file')
    }
  }
  return out.join('\n')
}

/**
 * Generate exact unified diffs comparing each file's pre-tool snapshot (`initialSnapshots`)
 * against its post-fix disk content. Always reflects ONLY what `offload_fix_loop` changed —
 * immune to pre-existing uncommitted work in dirty git trees and works without git.
 */
export async function buildUnifiedDiffsForFiles(
  _cwd: string,
  modifiedFiles: readonly { readonly file: string; readonly resolvedPath: string; readonly mode?: number }[],
  initialSnapshots: ReadonlyMap<string, FileSnapshot>,
  readCurrent: (absPath: string) => Promise<string | null>,
  signal?: AbortSignal,
): Promise<string> {
  if (modifiedFiles.length === 0) return ''

  const blocks: string[] = []
  for (const item of modifiedFiles) {
    signal?.throwIfAborted()
    const snapshot = initialSnapshots.get(item.resolvedPath)
    if (snapshot === undefined) throw new Error(`Missing the original snapshot of ${item.file}`)
    const before = snapshot !== null && typeof snapshot === 'object' ? snapshot.text : snapshot
    const after = await readCurrent(item.resolvedPath)
    if (before !== after) {
      const diff = buildUnifiedSnapshotDiff(item.file, before, after, item.mode)
      if (diff) blocks.push(diff)
    }
  }
  return blocks.length > 0 ? `${blocks.join('\n')}\n` : ''
}
