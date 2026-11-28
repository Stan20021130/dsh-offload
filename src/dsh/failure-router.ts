import type { Context } from '@deepseek-ai/cordis'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-tools'
import { countFailuresInOutput, extractVerificationReceiptLines } from '../graphs/fix-loop/checks.js'
import type { CheckCommandResult } from '../graphs/fix-loop/types.js'
import { cleanBuildLog } from '../graphs/triage/cleaner.js'
import { parseAndClusterErrors } from '../graphs/triage/parsers.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-offload-router': {
      readonly kind: 'dsh-offload-router'
      readonly form: 'notice'
      readonly summary: string
    }
  }
}

const SHELL_TOOL_NAMES = new Set(['pwsh', 'bash', 'sh', 'shell', 'exec', 'terminal', 'run_command'])
const MUTATING_TOOL_NAMES = new Set(['edit', 'write', 'offload_fix_loop', 'offload_refactor_migrate', 'patch', 'apply_patch'])
const FRESH_CHECK_TTL_MS = 60_000

const VERIFICATION_CMD_RE =
  /\b(?:vitest|jest|mocha|ava|tap|pytest|unittest|tsc|typecheck|eslint|oxlint|biome|flake8|mypy|ruff|pyright|pylint)\b|\b(?:cargo\s+(?:test|check|build|clippy)|go\s+(?:test|build|vet)|mvn\s+(?:test|compile|verify|package)|(?:gradle|\.?\/?gradlew)\s+(?:test|check|build)|(?:pnpm|npm|yarn|bun)\s+(?:run\s+|exec\s+)?(?:test|build|typecheck|check|lint|tsc|vitest|jest|eslint))\b/i

const EXIT_NONZERO_RE = /\[exit code:\s*([1-9]\d*)\]/i
const FAILURE_MARKER_RE =
  /(?:⎯+\s*Failed Tests\s+\d+|Test Files\s+\d+\s+failed\b|Test Suites:\s*\d+\s+failed\b|Tests:\s*\d+\s+failed\b|error TS\d{4}:|error\[E\d{4}\]:|^=+\s*FAILURES\s*=+|^FAILED\s+\S+\.py\b|^FAILED\s+\((?:failures|errors)=\d+|^---\s+FAIL:\s+\S+|\[ERROR\]\s+COMPILATION ERROR|\bBUILD FAILED\b)/m

/** Strip trailing log-slicing pipes/wrappers (e.g. `2>&1 | Select-Object -Last 150`) to recover a clean check command. */
export function extractCleanVerificationCommand(rawCommand: string): string | undefined {
  const singleLine = rawCommand.replace(/\r?\n/g, ' ').trim()
  if (!singleLine || !VERIFICATION_CMD_RE.test(singleLine)) return undefined

  // Split chained diagnostic tails (`; Write-Host ...`) and output-slicing pipes (`2>&1 | Select-Object ...`, `| tail ...`)
  const firstStmt = singleLine.split(/\s*;\s*/)[0] ?? singleLine
  const withoutPipe = firstStmt
    .replace(/\s*2>&1\s*\|\s*.*$/i, '')
    .replace(/\s*\|\s*(?:Select-Object|Select-String|Out-String|Tee-Object|head|tail|grep|rg|less|more|cat)\b.*$/i, '')
    .replace(/\s*2>&1\s*$/i, '')
    .replace(/\s*>\s*\S+\s*$/i, '')
    .trim()

  if (!withoutPipe || !VERIFICATION_CMD_RE.test(withoutPipe)) return undefined
  return withoutPipe
}

function normalizeCmdKey(cmd: string): string {
  return cmd.trim().replace(/\s+/g, ' ')
}

function extractTextFromBlocks(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
}

function extractShellCommand(args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return undefined
  const rec = args as Record<string, unknown>
  for (const key of ['command', 'cmd', 'script']) {
    if (typeof rec[key] === 'string' && rec[key].trim().length > 0) {
      return rec[key]
    }
  }
  return undefined
}

interface CachedFailedCheckEntry {
  readonly capturedAt: number
  readonly result: CheckCommandResult
}

/**
 * Per-session short-TTL store of freshly observed failing verification checks.
 * Lets `offload_fix_loop` skip redundantly re-running the exact command that JUST failed
 * seconds earlier in `pwsh`/`bash` (saving 5-10s), while automatically invalidating on any
 * file modification (`edit` / `write` / `offload_fix_loop`). Post-patch verification always runs live.
 */
export class RecentFailedCheckCache {
  private readonly bySession = new Map<string, Map<string, CachedFailedCheckEntry>>()

  recordFailure(sessionKey: string, cleanCmd: string, rawOutput: string, exitCode: number | null): void {
    // Only cache when structured errors were genuinely captured (guards against over-truncated pipes)
    const cleaned = cleanBuildLog(rawOutput).cleaned
    const parsed = parseAndClusterErrors(cleaned, 30)
    if (parsed.parsedErrorCount === 0 && !FAILURE_MARKER_RE.test(cleaned)) {
      return
    }

    const failureScore = Math.max(1, countFailuresInOutput(rawOutput, false))
    const entry: CachedFailedCheckEntry = {
      capturedAt: Date.now(),
      result: {
        command: cleanCmd,
        passed: false,
        exitCode: exitCode ?? 1,
        timedOut: false,
        signalName: null,
        durationMs: 0,
        rawOutput,
        failureScore,
        summaryLines: extractVerificationReceiptLines(rawOutput),
      },
    }

    let sessMap = this.bySession.get(sessionKey)
    if (!sessMap) {
      sessMap = new Map()
      this.bySession.set(sessionKey, sessMap)
    }
    sessMap.set(normalizeCmdKey(cleanCmd), entry)
  }

  getFreshMap(sessionKey: string, commands: readonly string[]): ReadonlyMap<string, CheckCommandResult> {
    const sessMap = this.bySession.get(sessionKey)
    if (!sessMap || sessMap.size === 0) return new Map()
    const now = Date.now()
    const matched = new Map<string, CheckCommandResult>()
    for (const cmd of commands) {
      const hit = sessMap.get(normalizeCmdKey(cmd))
      if (hit && now - hit.capturedAt <= FRESH_CHECK_TTL_MS) {
        matched.set(cmd, { ...hit.result, command: cmd })
      }
    }
    return matched
  }

  invalidate(sessionKey: string): void {
    this.bySession.delete(sessionKey)
  }
}

/**
 * Lightweight, zero-compression DSH `tools/post-execute` router:
 * - Never alters shell stdout/stderr and never mutates the system prompt (Prefix KV Cache 100% intact).
 * - Caches freshly observed failing verification outputs (invalidated on any edit/write) so
 *   `offload_fix_loop` does not waste 5-10s re-running commands that just failed.
 * - Attaches one official DSH `additionalContexts` notice immediately after a failing check so the
 *   main agent delegates directly to `offload_fix_loop`.
 */
export function registerFailingCheckRouter(ctx: Context, cache?: RecentFailedCheckCache): void {
  const lastHintBySession = new Map<string, { cmd: string; at: number }>()
  const recentReadsBySession = new Map<string, Map<string, number>>()

  const recordRead = (sessionKey: string, filePath: string): void => {
    const norm = filePath.replace(/\\/g, '/').toLowerCase()
    let map = recentReadsBySession.get(sessionKey)
    if (!map) {
      map = new Map()
      recentReadsBySession.set(sessionKey, map)
    }
    map.set(norm, Date.now())
  }

  const wasSingleFileRecentlyRead = (sessionKey: string, text: string): boolean => {
    const map = recentReadsBySession.get(sessionKey)
    if (!map || map.size === 0) return false
    const parsed = parseAndClusterErrors(cleanBuildLog(text).cleaned, 5)
    const files = new Set<string>()
    for (const c of parsed.clusters) {
      for (const loc of c.locations) {
        if (loc.file) files.add(loc.file.replace(/\\/g, '/').toLowerCase())
      }
    }
    if (files.size !== 1) return false
    const onlyFile = [...files][0]!
    const siblingImpl = onlyFile.replace(/[._-](?:test|spec)(\.[^/]+)$/i, '$1')
    const now = Date.now()
    for (const [readPath, ts] of map) {
      if (now - ts > 30_000) continue
      if (readPath.endsWith(onlyFile) || readPath.endsWith(siblingImpl)) {
        return true
      }
    }
    return false
  }

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    const sessionKey = exec.agent?.session?.id ?? '__default__'

    if (exec.name === 'read' && exec.arguments && typeof exec.arguments === 'object') {
      const fp = (exec.arguments as Record<string, unknown>)['file_path'] ?? (exec.arguments as Record<string, unknown>)['path']
      if (typeof fp === 'string' && fp.trim().length > 0) {
        recordRead(sessionKey, fp.trim())
      }
      return decision
    }

    // Any file-mutating tool immediately invalidates cached check failures for this session
    if (MUTATING_TOOL_NAMES.has(exec.name)) {
      cache?.invalidate(sessionKey)
      if ((exec.name === 'offload_fix_loop' || exec.name === 'offload_refactor_migrate') && decision.kind === 'accept' && !result.isError) {
        const value = decision.value ?? result.value
        if (value && typeof value === 'object' && !Array.isArray(value) && value['resolved'] === true) {
          const notice = createUserMessage({
            source: {
              kind: 'dsh-offload-router',
              form: 'notice',
              summary: 'Offload verification completed',
            },
            content: [{
              type: 'text',
              text: 'The offload receipt is final verification for its listed commands. When they cover the user’s request, give the final answer from the reported fixes, test counts, and snapshot diff. Run a check only for a scope still required by the request.',
            }],
          })
          return {
            ...decision,
            additionalContexts: [...(decision.additionalContexts ?? []), notice],
          }
        }
      }
      return decision
    }

    if (!SHELL_TOOL_NAMES.has(exec.name)) return decision
    if (decision.kind !== 'accept') return decision
    if (!ctx.tools.get('offload_fix_loop', exec.agent)) return decision

    const rawCmd = extractShellCommand(exec.arguments)
    if (!rawCmd) return decision
    const cleanCmd = extractCleanVerificationCommand(rawCmd)
    if (!cleanCmd) return decision

    const text = extractTextFromBlocks(result.content)
    const exitMatch = EXIT_NONZERO_RE.exec(text)
    const hasNonZeroExit = exitMatch !== null
    const hasFailureMarker = FAILURE_MARKER_RE.test(text)
    if (!result.isError && !hasNonZeroExit && !hasFailureMarker) {
      return decision
    }

const SLICING_PIPE_RE = /\|\s*(?:Select-Object|Select-String|head|tail|grep|rg)\b/i

    // Only cache when the shell command was NOT output-sliced (e.g. `| Select-Object -Last 120` can hide earlier failing suites!)
    if (!SLICING_PIPE_RE.test(rawCmd)) {
      cache?.recordFailure(sessionKey, cleanCmd, text, exitMatch?.[1] ? Number(exitMatch[1]) : 1)
    }

    const now = Date.now()
    const prev = lastHintBySession.get(sessionKey)
    if (prev && prev.cmd === cleanCmd && now - prev.at < 20_000) {
      return decision
    }
    lastHintBySession.set(sessionKey, { cmd: cleanCmd, at: now })

    const failureCount = countFailuresInOutput(text, false)
    // Skip offloading when there is only 1 failure and the main agent JUST read that exact file (1-step direct edit is faster!)
    if (failureCount <= 1 && wasSingleFileRecentlyRead(sessionKey, text)) {
      return decision
    }
    const noticeText = [
      `[dsh-offload] Failing verification check detected (\`${cleanCmd}\`, ~${failureCount} failure${failureCount === 1 ? '' : 's'}).`,
      `Do NOT manually read or edit implementation files to chase these failures — delegate this fix loop immediately by calling \`offload_fix_loop\`:`,
      `\`{"commands": [${JSON.stringify(cleanCmd)}], "goal": "Diagnose and fix all root-cause implementation failures without modifying test files"}\``,
      `(Include any other required verification commands such as typecheck/build in \`commands\`.)`,
      'When the receipt covers the required checks, finish directly from the per-file fixes and snapshot diff in the report.',
    ].join('\n')

    const notice: UserMessage = createUserMessage({
      source: {
        kind: 'dsh-offload-router',
        form: 'notice',
        summary: boundContextSummary(`Verification failed (~${failureCount}); offload_fix_loop available`),
      },
      content: [{ type: 'text', text: noticeText }],
    })

    return {
      ...decision,
      additionalContexts: [...(decision.additionalContexts ?? []), notice],
    }
  })
}
