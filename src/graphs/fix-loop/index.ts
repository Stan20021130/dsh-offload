import type { ResolvedOffloadConfig } from '../../config.js'
import type { GraphRunResult } from '../../engine/index.js'
import { createFixLoopGraph, type FixLoopGraphDeps } from './graph.js'
import type { FixLoopInput, FixLoopState } from './types.js'

export { buildUnifiedDiffsForFiles, countFailuresInOutput, extractVerificationReceiptLines, runChecksSequentially } from './checks.js'
export { formatFixLoopReport } from './formatter.js'
export { createFixLoopGraph } from './graph.js'
export type { FixLoopGraphDeps } from './graph.js'
export { isTestFilePath, localizeFailures, synthesizeFastTestCommand } from './localize.js'
export type { LocalizationResult } from './localize.js'
export { applyProposedEdits, buildFixPatchPrompt, generateFixPatch, restoreSnapshots } from './patch.js'
export type { ApplyEditsOutcome } from './patch.js'
export type {
  AppliedFileRecord,
  CheckCommandResult,
  FailingAssertionItem,
  FileOperation,
  FileSnapshot,
  FixLoopAttempt,
  FixLoopInput,
  FixLoopState,
  FixLoopStats,
  FocusedModuleTask,
  LlmPatchProposal,
  LocalizedSourceFile,
  ProposedEdit,
  ProposedFileChange,
} from './types.js'

export interface RunFixLoopOptions {
  readonly input: FixLoopInput
  readonly config: ResolvedOffloadConfig
  readonly llmClient?: FixLoopGraphDeps['llmClient']
  readonly signal?: AbortSignal
  readonly startedAtMs?: number
  readonly verification?: FixLoopGraphDeps['verification']
}

/** Run the sequential, cyclic, transactional `offload_fix_loop` StateGraph end-to-end. */
export async function runFixLoop(options: RunFixLoopOptions): Promise<GraphRunResult<FixLoopState>> {
  if (options.input.mode === 'change' && (!options.input.goal?.trim() || !options.input.commands.some((cmd) => cmd.trim()))) {
    throw new Error('Change mode requires a goal and verification commands.')
  }
  const startedAtMs = options.startedAtMs ?? performance.now()
  const maxIterations = options.input.mode === 'verify' ? 0 : Math.max(
    options.verification ? 0 : 1,
    Math.min(8, options.input.maxIterations ?? options.config.fixLoop.maxIterations),
  )

  const graph = createFixLoopGraph({
    config: options.config,
    llmClient: options.llmClient,
    verification: options.verification,
  })

  const initialState: FixLoopState = {
    input: options.input,
    startedAtMs,
    iteration: 0,
    maxIterations,
    fullCycles: 0,
    llmCalls: 0,
    subagentUsage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, reasoningTokens: 0 },
    checkResults: [],
    allPassed: false,
    currentFailureScore: 0,
    initialFailureScore: 0,
    failingAssertions: [],
    implFiles: [],
    testContextFiles: [],
    focusedQueue: [],
    initialSnapshots: new Map(),
    modifiedFilesMap: new Map(),
    attempts: [],
    observedFiles: [],
    unifiedDiff: '',
    report: '',
  }

  return graph.run(initialState, {
    maxSteps: Math.max(maxIterations * 4 + 4, 64),
    timeoutMs: Math.max(1, Math.ceil(startedAtMs + options.config.fixLoop.timeoutMs - performance.now())),
    ...(options.signal ? { signal: options.signal } : {}),
  })
}
