import type { ResolvedOffloadConfig } from '../../config.js'
import { GraphError, type GraphRunResult } from '../../engine/index.js'
import type { OffloadLlmClient } from '../../llm/client.js'
import { restoreSnapshots } from '../fix-loop/patch.js'
import type { FileSnapshot } from '../fix-loop/types.js'
import { createMigrateGraph } from './graph.js'
import type { MigrateInput, MigrateState } from './types.js'

export { countResidualPatternMatches, discoverAndBatchMigrationTargets } from './discover.js'
export type { DiscoverMigrationResult } from './discover.js'
export { formatMigrateReport } from './formatter.js'
export { createMigrateGraph } from './graph.js'
export type { MigrateGraphDeps } from './graph.js'
export { buildMigrateBatchPrompt, generateMigrationBatchPatch } from './prompts.js'
export type {
  MigrateBatch,
  MigrateBatchAttempt,
  MigrateFileSlice,
  MigrateInput,
  MigrateState,
  MigrateStats,
} from './types.js'

export interface RunMigrateOptions {
  readonly input: MigrateInput
  readonly config: ResolvedOffloadConfig
  readonly llmClient: OffloadLlmClient
  readonly signal?: AbortSignal
  readonly startedAtMs?: number
}

/** Run the strictly sequential, transactional `offload_refactor_migrate` StateGraph end-to-end. */
export async function runRefactorMigrate(options: RunMigrateOptions): Promise<GraphRunResult<MigrateState>> {
  const startedAtMs = options.startedAtMs ?? performance.now()
  const commands = options.input.commands.map((command) => command.trim()).filter(Boolean)
  if (commands.length === 0) throw new Error('Migration requires at least one verification command.')

  const maxHealIterations = Math.max(
    0,
    Math.min(4, Math.floor(options.input.maxHealIterations ?? options.config.migrate.maxHealIterations)),
  )

  // Keep originals available even if the graph aborts before it commits a node's state.
  const rollbackSnapshots = new Map<string, FileSnapshot>()
  const recordOriginal = (path: string, original: FileSnapshot) => {
    if (!rollbackSnapshots.has(path)) rollbackSnapshots.set(path, original)
  }
  const graph = createMigrateGraph({
    config: options.config,
    llmClient: options.llmClient,
    ...(options.input.rollbackOnFailure ? { recordOriginal } : {}),
  })

  const initialState: MigrateState = {
    input: { ...options.input, commands },
    startedAtMs,
    maxHealIterations,
    llmCalls: 0,
    subagentUsage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, reasoningTokens: 0 },
    filesScanned: 0,
    discoveredFiles: [],
    scopeFiles: [],
    coverageIssues: [],
    batches: [],
    nextBatchIdx: 0,
    batchAttempts: [],
    healIteration: 0,
    healAttempts: [],
    checkResults: [],
    verificationComplete: false,
    allPassed: false,
    currentFailureScore: 0,
    initialFailureScore: 0,
    failingAssertions: [],
    healImplFiles: [],
    healTestFiles: [],
    expandFiles: [],
    initialSnapshots: new Map(),
    modifiedFilesMap: new Map(),
    residualMatches: 0,
    residualFiles: [],
    residualCheckComplete: false,
    rolledBackAll: false,
    observedFiles: [],
    unifiedDiff: '',
    report: '',
  }

  const timeoutMs = Math.ceil(startedAtMs + options.config.migrate.timeoutMs - performance.now())
  if (timeoutMs <= 0) throw new GraphError('TIMEOUT', 'Migration deadline elapsed before discovery.')
  try {
    return await graph.run(initialState, {
      maxSteps: Number.MAX_SAFE_INTEGER, // Work is bounded by the deadline and the discovered batch queue.
      timeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
    })
  } catch (error) {
    try {
      await restoreSnapshots(rollbackSnapshots)
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], `Migration failed and rollback was incomplete. ${String(rollbackError)}`)
    }
    throw error
  }
}
