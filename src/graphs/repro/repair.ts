import type { ResolvedOffloadConfig } from '../../config.js'
import type { LlmTokenUsage, OffloadLlmClient } from '../../llm/client.js'
import { runFixLoop, runChecksSequentially, type CheckCommandResult, type FileSnapshot, type FixLoopGraphDeps } from '../fix-loop/index.js'

export const REPRO_TITLE = 'Offload Repro and Fix'
export const EMPTY_USAGE: LlmTokenUsage = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, reasoningTokens: 0 }

export function addReproUsage(a: LlmTokenUsage, b: LlmTokenUsage | undefined): LlmTokenUsage {
  if (!b) return a
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
  }
}

/** Offer the measured baseline once, then retain a patch only after all live checks pass. */
export function repairReproducedCase(options: {
  readonly cwd: string
  readonly goal: string
  readonly targets: readonly string[]
  readonly resolveAllowedFile: NonNullable<FixLoopGraphDeps['verification']>['resolveAllowedFile']
  readonly originals: Map<string, FileSnapshot>
  readonly baseline: CheckCommandResult
  readonly replay: (signal: AbortSignal, deadlineAtMs: number) => Promise<CheckCommandResult>
  readonly replaySummary: string
  readonly verifyRuns: number
  readonly commands: readonly string[]
  readonly env?: NodeJS.ProcessEnv
  readonly observeFiles?: (paths: readonly string[]) => Promise<ReadonlySet<string>>
  readonly config: ResolvedOffloadConfig
  readonly llmClient: OffloadLlmClient
  readonly signal: AbortSignal
  readonly startedAtMs: number
}) {
  const { baseline, commands, config, cwd, verifyRuns } = options
  let initial = true
  return runFixLoop({
    input: { cwd, goal: options.goal, targetFiles: options.targets, commands: [baseline.command, ...commands], observeFiles: options.observeFiles },
    config: { ...config, showStats: false },
    llmClient: options.llmClient,
    signal: options.signal,
    startedAtMs: options.startedAtMs,
    verification: {
      title: REPRO_TITLE,
      resolveAllowedFile: options.resolveAllowedFile,
      recordOriginal(path, original) {
        if (!options.originals.has(path)) options.originals.set(path, original)
      },
      async run(signal, deadlineAtMs) {
        if (initial) {
          initial = false
          return { results: [baseline], complete: commands.length === 0, repairableFailure: true,
            allPassed: false, totalFailureScore: 1, reusedCachedFailures: 0 }
        }

        const started = performance.now()
        let lastResult: CheckCommandResult | undefined
        for (let attempt = 1; attempt <= verifyRuns; attempt++) {
          const result = await options.replay(signal, deadlineAtMs)
          if (!result.passed) {
            const check = { ...result, rawOutput: `Run ${attempt}/${verifyRuns}\n${result.rawOutput}` }
            return { results: [check], complete: false,
              repairableFailure: result.exitCode !== null && !result.timedOut && !result.signalName,
              allPassed: false, totalFailureScore: 1, reusedCachedFailures: 0 }
          }
          lastResult = result
        }

        const check: CheckCommandResult = {
          ...lastResult!, command: baseline.command, exitCode: 0, durationMs: Math.round(performance.now() - started),
          summaryLines: [options.replaySummary],
        }
        const suite = await runChecksSequentially(commands, cwd, config.fixLoop.checkTimeoutMs, signal, { deadlineAtMs, env: options.env })
        return { ...suite, results: [check, ...suite.results], totalFailureScore: suite.allPassed ? 0 : 1 }
      },
    },
  })
}
