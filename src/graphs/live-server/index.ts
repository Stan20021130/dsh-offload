import type { ResolvedOffloadConfig } from '../../config.js'
import type { GraphRunResult } from '../../engine/index.js'
import { restoreSnapshots } from '../fix-loop/patch.js'
import type { FileSnapshot } from '../fix-loop/types.js'
import { createLiveServerGraph, type LiveServerGraphDeps } from './graph.js'
import type { LiveServerState, LiveServerVerifyInput } from './types.js'

export * from './types.js'
export { allocateFreePort, runLiveServerProbeCycle } from './server.js'
export { localizeLiveServerFiles } from './localize.js'
export { buildLiveServerPatchPrompt, generateLiveServerPatch } from './prompts.js'
export { formatLiveServerReport, liveServerResolved } from './formatter.js'
export { createLiveServerGraph } from './graph.js'

export interface RunLiveServerVerifyOptions {
  readonly input: LiveServerVerifyInput
  readonly config: ResolvedOffloadConfig
  readonly llmClient?: LiveServerGraphDeps['llmClient']
  readonly signal?: AbortSignal
  readonly startedAtMs?: number
}

/** Execute the sequential, transactional `offload_live_server_verify` StateGraph end-to-end. */
export async function runLiveServerVerify(
  options: RunLiveServerVerifyOptions,
): Promise<GraphRunResult<LiveServerState>> {
  const startedAtMs = options.startedAtMs ?? performance.now()
  const originals = new Map<string, FileSnapshot>()
  const recordOriginal = (resolvedPath: string, original: FileSnapshot): void => {
    if (!originals.has(resolvedPath)) originals.set(resolvedPath, original)
  }

  const graph = createLiveServerGraph({
    config: options.config,
    llmClient: options.llmClient,
    ...(options.input.rollbackOnFailure ? { recordOriginal } : {}),
  })

  const maxIterations = Math.max(
    0,
    Math.min(6, options.input.maxIterations ?? options.config.liveServer.maxIterations),
  )
  const checkCount = options.input.probes.length + (options.input.commands?.length ?? 0)

  const initialState: LiveServerState = {
    input: options.input,
    startedAtMs,
    maxIterations,
    iteration: 0,
    llmCalls: 0,
    subagentUsage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, reasoningTokens: 0 },
    allPassed: false,
    currentFailureScore: checkCount,
    initialFailureScore: checkCount,
    implFiles: [],
    expandFiles: [],
    initialSnapshots: new Map(),
    modifiedFilesMap: new Map(),
    attempts: [],
    rolledBackAll: false,
    observedFiles: [],
    unifiedDiff: '',
    report: '',
  }

  try {
    return await graph.run(initialState, {
      maxSteps: Math.max(12, maxIterations * 3 + 4),
      timeoutMs: Math.max(1, Math.ceil(startedAtMs + options.config.liveServer.timeoutMs - performance.now())),
      ...(options.signal ? { signal: options.signal } : {}),
    })
  } catch (error) {
    if (options.input.rollbackOnFailure && originals.size > 0) {
      await restoreSnapshots(originals)
    }
    throw error
  }
}
