import type { LlmTokenUsage } from '../../llm/client.js'
import type { AppliedFileRecord, CheckCommandResult, FileSnapshot, FixLoopAttempt, LocalizedSourceFile } from '../fix-loop/types.js'

export interface LiveProbeSpec {
  /** Service to probe. Defaults to the primary service, named main. */
  readonly service?: string
  /** Human-readable probe label (defaults to `METHOD /path`). */
  readonly name?: string
  /** HTTP method (default: `GET`). */
  readonly method?: string
  /** Relative URL path + optional query string (e.g. `/api/users?limit=5`). */
  readonly path: string
  /** Optional request headers. */
  readonly headers?: Readonly<Record<string, string>>
  /** Optional raw request body string (auto-sets `content-type: application/json` if JSON-like and unspecified). */
  readonly body?: string
  /** Expected exact HTTP status code (e.g. `200`, `201`, `401`). */
  readonly expectStatus?: number
  /** Substrings that MUST appear in the response body. */
  readonly expectBodyContains?: readonly string[]
  /** Substrings that MUST NOT appear in the response body. */
  readonly expectBodyNotContains?: readonly string[]
  /** Expected response headers (case-insensitive header name, expected substring match). */
  readonly expectHeaders?: Readonly<Record<string, string>>
  /** Per-probe HTTP timeout in ms (default: 10000). */
  readonly timeoutMs?: number
}

/** An ordered prerequisite, launched before the primary service. */
export interface LiveServiceSpec {
  readonly name: string
  readonly startCommand: string
  readonly port?: number
  readonly readiness?: 'http' | 'tcp'
  readonly readyPath?: string
  readonly readyStatus?: number
  readonly readyTimeoutMs?: number
  /** Commands run with earlier services ready, before this service starts. */
  readonly setupCommands?: readonly string[]
}

export interface LiveServiceResult {
  readonly name: string
  readonly port: number
  readonly started: boolean
  readonly ready: boolean
  readonly processStopped: boolean
  readonly portReleased: boolean
}

export interface LiveServerVerifyInput {
  /** Workspace root directory. */
  readonly cwd: string
  /** Command to launch the local server (supports `{{PORT}}`; `PORT` and `HOST=127.0.0.1` are injected in env). */
  readonly startCommand: string
  /** Dependencies start in order and stay alive until verification ends. */
  readonly services?: readonly LiveServiceSpec[]
  /** Commands run after dependencies are ready, before the primary service starts. */
  readonly setupCommands?: readonly string[]
  /** Sequential HTTP probes to run against the live server. */
  readonly probes: readonly LiveProbeSpec[]
  /** Existing project checks run after the HTTP probes, with BASE_URL and PORT in env. */
  readonly commands?: readonly string[]
  /** Per-command timeout in ms (default: fixLoop.checkTimeoutMs). */
  readonly commandTimeoutMs?: number
  /** Clear goal describing the expected server behavior and constraints. */
  readonly goal: string
  /** Optional fixed TCP port; omitted = auto-allocate an ephemeral free port on 127.0.0.1. */
  readonly port?: number
  /** Relative HTTP path polled until server is listening (default: `/`). */
  readonly readyPath?: string
  /** Optional exact HTTP status required by readiness probe (default: any HTTP response proves listening). */
  readonly readyStatus?: number
  /** Maximum ms to wait for server readiness (default: 15000). */
  readonly readyTimeoutMs?: number
  /** Optional explicit relative file paths to prioritize during localization. */
  readonly targetFiles?: readonly string[]
  /** Allow editing test files (default: false). */
  readonly allowEditTests?: boolean
  /** Atomically roll back ALL edits if verification still fails, aborts, or times out (default: false). */
  readonly rollbackOnFailure?: boolean
  /** Maximum diagnose-patch-restart-probe iterations (default: 4, max: 6). */
  readonly maxIterations?: number
  /** Optional DSH hook emitting `fs/observed` for every modified file after edits settle. */
  readonly observeFiles?: (resolvedPaths: readonly string[]) => Promise<ReadonlySet<string>>
}

export interface LiveProbeResult {
  readonly name: string
  readonly method: string
  readonly path: string
  readonly passed: boolean
  readonly status?: number
  readonly durationMs: number
  readonly responseHeaders: Readonly<Record<string, string>>
  readonly responseBodySnippet: string
  readonly failures: readonly string[]
  /** Server stdout/stderr lines emitted during this specific probe. */
  readonly serverLogDelta: string
}

export interface LiveCycleResult {
  readonly port: number
  readonly booted: boolean
  readonly bootDurationMs: number
  readonly bootError?: string
  readonly verificationError?: string
  readonly probeResults: readonly LiveProbeResult[]
  readonly commandResults: readonly CheckCommandResult[]
  readonly setupResults?: readonly CheckCommandResult[]
  readonly services?: readonly LiveServiceResult[]
  readonly allPassed: boolean
  readonly failedCount: number
  readonly serverLogsTail: string
  readonly processesStopped: boolean
  readonly portReleased: boolean
  readonly stoppedCleanly: boolean
}

export interface LiveServerStats {
  readonly resolved: boolean
  readonly iterations: number
  readonly llmCalls: number
  readonly probesTotal: number
  readonly probesPassed: number
  readonly commandsTotal: number
  readonly commandsPassed: number
  readonly modifiedFiles: number
  readonly rolledBackAll: boolean
  readonly processesStopped: boolean
  readonly portReleased: boolean
  readonly stoppedCleanly: boolean
  readonly durationMs: number
  readonly subagentUsage: LlmTokenUsage
}

export interface LiveServerState extends Record<string, unknown> {
  readonly input: LiveServerVerifyInput
  readonly startedAtMs: number
  readonly maxIterations: number
  readonly iteration: number
  readonly llmCalls: number
  readonly subagentUsage: LlmTokenUsage
  readonly lastCycle?: LiveCycleResult
  readonly cleanupFailure?: Pick<LiveCycleResult, 'port' | 'processesStopped' | 'portReleased' | 'services'>
  readonly allPassed: boolean
  readonly currentFailureScore: number
  readonly initialFailureScore: number
  readonly implFiles: readonly LocalizedSourceFile[]
  readonly expandFiles: readonly string[]
  readonly initialSnapshots: ReadonlyMap<string, FileSnapshot>
  readonly modifiedFilesMap: ReadonlyMap<string, AppliedFileRecord>
  readonly attempts: readonly FixLoopAttempt[]
  readonly rolledBackAll: boolean
  readonly observedFiles: readonly string[]
  readonly unifiedDiff: string
  readonly report: string
  readonly stats?: LiveServerStats
}
