import type { LlmTokenUsage } from '../../llm/client.js'
import type {
  AppliedFileRecord,
  CheckCommandResult,
  FailingAssertionItem,
  FileSnapshot,
  FixLoopAttempt,
  LocalizedSourceFile,
} from '../fix-loop/types.js'

export interface MigrateInput {
  /** Base workspace directory. */
  readonly cwd: string
  /** Clear migration specification: old contract/pattern -> new contract/pattern, edge cases, and constraints. */
  readonly rule: string
  /** Verification commands to run sequentially after migration (e.g. `["pnpm exec tsc --noEmit", "pnpm exec vitest run ..."]`). */
  readonly commands: readonly string[]
  /** Explicit targets. With no pattern or symbols, this list is the full write scope. */
  readonly files?: readonly string[]
  /** Optional literal symbols or identifiers to discover affected files across the workspace. */
  readonly symbols?: readonly string[]
  /** Select TypeScript references to one exported symbol by identity, including aliased imports. */
  readonly reference?: { readonly declarationFile: string; readonly exportName: string; readonly tsconfig?: string }
  /** Optional regex pattern (JavaScript syntax, without surrounding slashes) to discover call sites & count residual matches. */
  readonly pattern?: string
  /** Optional relative directories or files defining the scan scope. */
  readonly scopeHints?: readonly string[]
  /** Optional relative paths excluded from discovery, writes, and residual checks. */
  readonly excludeFiles?: readonly string[]
  /** Allow editing test files during migration and self-healing (default: false). */
  readonly allowEditTests?: boolean
  /** Restore all file edits when migration cannot be verified or the run is interrupted (default: false). */
  readonly rollbackOnFailure?: boolean
  /** Maximum in-graph fix-loop healing rounds after migration batches finish (default: 2). */
  readonly maxHealIterations?: number
  /** Optional DSH hook emitting `fs/observed` for every modified file after edits settle. */
  readonly observeFiles?: (resolvedPaths: readonly string[]) => Promise<ReadonlySet<string>>
}

export interface MigrateFileSlice {
  readonly file: string
  readonly resolvedPath: string
  readonly totalLines: number
  readonly isComplete: boolean
  readonly content: string
  readonly matchedLines: readonly number[]
  readonly reason: string
  /** Internal deferred source snapshot for bounded batch loading. */
  readonly fingerprint?: string
}

export interface MigrateBatch {
  readonly index: number
  readonly files: readonly MigrateFileSlice[]
}

export interface MigrateBatchAttempt {
  readonly batchIndex: number
  readonly status: 'applied' | 'skipped' | 'llm-error' | 'patch-error'
  readonly analysis: string
  readonly editedFiles: readonly string[]
  readonly rejectedEdits?: number
  readonly note?: string
}

export interface MigrateStats {
  readonly resolved: boolean
  readonly discoveredFiles: number
  readonly batchesPlanned: number
  readonly batchesCompleted: number
  readonly healIterations: number
  readonly llmCalls: number
  readonly modifiedFiles: number
  /** Count in inspected files. Check residualCheckComplete for whole-scope coverage. */
  readonly residualMatches: number
  readonly residualCheckComplete: boolean
  readonly rolledBackAll: boolean
  readonly durationMs: number
  readonly subagentUsage: LlmTokenUsage
}

export interface MigrateState extends Record<string, unknown> {
  readonly input: MigrateInput
  readonly startedAtMs: number
  readonly maxHealIterations: number
  readonly llmCalls: number
  readonly subagentUsage: LlmTokenUsage
  readonly filesScanned: number
  readonly discoveredFiles: readonly string[]
  readonly scopeFiles: readonly string[]
  readonly coverageIssues: readonly string[]
  readonly batches: readonly MigrateBatch[]
  readonly nextBatchIdx: number
  readonly batchAttempts: readonly MigrateBatchAttempt[]
  readonly healIteration: number
  readonly healAttempts: readonly FixLoopAttempt[]
  readonly checkResults: readonly CheckCommandResult[]
  readonly verificationComplete: boolean
  readonly allPassed: boolean
  readonly currentFailureScore: number
  readonly initialFailureScore: number
  readonly failingAssertions: readonly FailingAssertionItem[]
  readonly healImplFiles: readonly LocalizedSourceFile[]
  readonly healTestFiles: readonly LocalizedSourceFile[]
  readonly expandFiles: readonly string[]
  readonly initialSnapshots: ReadonlyMap<string, FileSnapshot>
  readonly modifiedFilesMap: ReadonlyMap<string, AppliedFileRecord>
  readonly residualMatches: number
  readonly residualFiles: readonly string[]
  readonly residualCheckComplete: boolean
  readonly rolledBackAll: boolean
  readonly observedFiles: readonly string[]
  readonly unifiedDiff: string
  readonly report: string
  readonly stats?: MigrateStats
}
