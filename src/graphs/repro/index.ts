import { open, stat } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import type { ResolvedOffloadConfig } from '../../config.js'
import type { LlmTokenUsage, OffloadLlmClient } from '../../llm/client.js'
import { isTestFilePath } from '../fix-loop/localize.js'
import { restoreSnapshots } from '../fix-loop/patch.js'
import type { CheckCommandResult, FileSnapshot } from '../fix-loop/types.js'
import { createScopedFileResolver, relativeFile } from '../scoped-files.js'
import { runCommandRepro } from './command.js'
import { parseReproPlan, REPRO_PLAN_PROMPT, type ReproPlan } from './plan.js'
import { addReproUsage, EMPTY_USAGE, repairReproducedCase, REPRO_TITLE as TITLE } from './repair.js'
import { executeReproPlan, type ReproExecution } from './runner.js'

export type { ReproPlan, ReproValue } from './plan.js'

interface ReproCommonInput {
  readonly cwd: string
  readonly goal: string
  readonly targetFiles?: readonly string[]
  readonly commands?: readonly string[]
  readonly verifyRuns?: number
  readonly observeFiles?: (paths: readonly string[]) => Promise<ReadonlySet<string>>
}

export interface ReproCommandInput extends ReproCommonInput {
  readonly reproCommand: string
  readonly entryFile?: never
  readonly captureRuns?: number
  readonly seed?: number
  /** Existing JS/TS test file for an append-only regression when direct replay is inconclusive. */
  readonly testFile?: string
  /** Command covering an added test, when the capture command selects a narrower test name. */
  readonly regressionCommand?: string
}

export type ReproInput = ReproCommandInput | (ReproCommonInput & { readonly entryFile: string; readonly reproCommand?: never })

export interface ReproResult {
  readonly report: string
  readonly resolved: boolean
  readonly reproduced: boolean
  readonly baselineRuns: number
  readonly verifiedRuns: number
  readonly llmCalls: number
  readonly subagentUsage: LlmTokenUsage
  readonly modifiedFiles: readonly string[]
}

const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx'])

/** Reproduce a functional assertion, then reuse the existing repair graph. */
export async function runReproAndFix(options: {
  readonly input: ReproInput
  readonly config: ResolvedOffloadConfig
  readonly llmClient: OffloadLlmClient
  readonly signal?: AbortSignal
  readonly startedAtMs?: number
}): Promise<ReproResult> {
  const { input, config, llmClient } = options
  const startedAtMs = options.startedAtMs ?? performance.now()
  const deadline = startedAtMs + config.fixLoop.timeoutMs - Math.min(15_000, Math.floor(config.fixLoop.timeoutMs / 4))
  const signal = options.signal ?? new AbortController().signal
  signal.throwIfAborted()
  const goal = input.goal.trim()
  const verifyRuns = input.verifyRuns ?? 5
  if (!Number.isInteger(verifyRuns) || verifyRuns < 2 || verifyRuns > 10) throw new Error('verifyRuns must be an integer from 2 to 10.')
  if (!goal || (input.reproCommand === undefined) === (input.entryFile === undefined)) {
    throw new Error('Provide exactly one of entryFile or reproCommand and a goal with expected behavior.')
  }
  if (input.reproCommand !== undefined) {
    return runCommandRepro({ input, config, llmClient, signal, startedAtMs, deadline, verifyRuns })
  }
  if (!input.entryFile.trim()) throw new Error('entryFile must be non-empty.')

  const cwd = resolve(input.cwd)
  const entryFile = resolve(cwd, input.entryFile)
  const entryName = relativeFile(cwd, entryFile)
  const targets = [...new Set([entryFile, ...(input.targetFiles ?? []).map((file) => resolve(cwd, file))])]
  const resolveAllowedFile = await createScopedFileResolver(cwd, targets)
  for (const path of targets) {
    if (!SOURCE_EXTENSIONS.has(extname(path).toLowerCase()) || (path === entryFile && /\.tsx$/i.test(path)) || isTestFilePath(relativeFile(cwd, path))
      || !await resolveAllowedFile(path) || !(await stat(path)).isFile()) {
      throw new Error(`Expected a supported local implementation file: ${relativeFile(cwd, path)}`)
    }
  }
  const commands = (input.commands ?? []).map((command) => command.trim()).filter(Boolean)
  let baselineRuns = 0
  let llmCalls = 0
  let subagentUsage = EMPTY_USAGE

  function finish(
    report: string,
    result: Partial<Pick<ReproResult, 'reproduced' | 'resolved' | 'verifiedRuns' | 'modifiedFiles'>> = {},
  ): ReproResult {
    if (config.showStats) {
      const { inputTokens, cacheReadTokens, outputTokens, reasoningTokens } = subagentUsage
      report += `\n\nLLM calls ${llmCalls} | subagent tokens in=${inputTokens}, cache=${cacheReadTokens}, out=${outputTokens}, reason=${reasoningTokens}`
    }
    return { report, resolved: false, reproduced: false, baselineRuns, verifiedRuns: 0, llmCalls, subagentUsage, modifiedFiles: [], ...result }
  }

  const handle = await open(entryFile, 'r')
  let source: string
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(16_000), 0, 16_000, 0)
    source = buffer.toString('utf8', 0, bytesRead)
  } finally {
    await handle.close()
  }
  signal.throwIfAborted()
  const planBudget = Math.min(config.fixLoop.llmTimeoutMs, Math.floor(deadline - performance.now()))
  if (planBudget < 1) return finish(`[${TITLE}] UNRESOLVED — Work budget elapsed before reproduction planning.`)
  const planSignal = AbortSignal.any([signal, AbortSignal.timeout(planBudget)])
  let plan: ReproPlan
  try {
    llmCalls++
    const completion = await llmClient.complete({
      system: REPRO_PLAN_PROMPT,
      prompt: `Goal: ${goal.slice(0, 6_000)}\nEntry file: ${entryName}\nSource excerpt:\n${source}`,
      responseMode: 'json',
      signal: planSignal,
    })
    subagentUsage = completion.usage ?? EMPTY_USAGE
    planSignal.throwIfAborted()
    plan = parseReproPlan(completion.text)
  } catch (error) {
    signal.throwIfAborted()
    return finish(`[${TITLE}] NOT REPRODUCED — ${String(error).slice(0, 500)}`)
  }

  async function runCase(caseSignal: AbortSignal, deadlineAtMs: number): Promise<ReproExecution> {
    caseSignal.throwIfAborted()
    if (!await resolveAllowedFile(entryFile)) {
      return { kind: 'error', detail: 'The selected entry file is no longer available.', exitCode: null, timedOut: false, durationMs: 0 }
    }
    const timeoutMs = Math.min(10_000, config.fixLoop.checkTimeoutMs, Math.floor(deadlineAtMs - performance.now()))
    if (timeoutMs < 1) {
      return { kind: 'error', detail: 'The reproduction budget elapsed.', exitCode: null, timedOut: true, durationMs: 0 }
    }
    const result = await executeReproPlan({ cwd, entryFile, plan, timeoutMs, signal: caseSignal })
    caseSignal.throwIfAborted()
    return result
  }

  let baseline: ReproExecution
  do {
    baselineRuns++
    baseline = await runCase(signal, deadline)
  } while (baseline.kind === 'pass' && baselineRuns < verifyRuns)
  if (baseline.kind !== 'mismatch') {
    const detail = baseline.kind === 'pass' ? `The case passed in ${baselineRuns}/${verifyRuns} baseline runs.` : baseline.detail
    return finish(`[${TITLE}] NOT REPRODUCED — ${detail}`)
  }

  const label = `Reproduction of ${entryName} / ${plan.exportName}`
  const asCheck = (result: ReproExecution): CheckCommandResult => ({
    command: label,
    passed: result.kind === 'pass',
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    signalName: null,
    durationMs: result.durationMs,
    rawOutput: result.kind === 'mismatch' ? `AssertionError: ${result.detail}` : result.detail,
    failureScore: result.kind === 'pass' ? 0 : 1,
    summaryLines: [result.detail],
  })

  const originals = new Map<string, FileSnapshot>()
  const caseJson = JSON.stringify(plan)
  const repairGoal = `${goal.slice(0, 3_000)}\nVerified reproduction case: ${caseJson.slice(0, 2_800)}\nImplement the general behavior described by the goal.`
  let run
  try {
    run = await repairReproducedCase({
      cwd, goal: repairGoal, targets, resolveAllowedFile, originals, baseline: asCheck(baseline),
      replay: async (checkSignal, deadlineAtMs) => asCheck(await runCase(checkSignal, deadlineAtMs)),
      replaySummary: `${verifyRuns}/${verifyRuns} fresh Node processes passed.`,
      verifyRuns, commands, observeFiles: input.observeFiles, config, llmClient, signal, startedAtMs,
    })
  } catch (error) {
    try {
      await restoreSnapshots(originals)
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], `Reproduction repair failed and rollback was incomplete. ${String(rollbackError)}`)
    }
    throw error
  }

  const { state } = run
  llmCalls += state.llmCalls
  subagentUsage = addReproUsage(subagentUsage, state.subagentUsage)
  const newline = state.report.indexOf('\n')
  return finish([
    state.report.slice(0, newline),
    `Before repair (run ${baselineRuns}, exit=${baseline.exitCode}) — ${baseline.detail}`,
    `Reproduction case: ${caseJson}`,
    'Reproduction case delivered over IPC. Generated workspace reproduction files: 0.',
    state.report.slice(newline + 1),
  ].join('\n'), {
    resolved: state.allPassed,
    reproduced: true,
    verifiedRuns: state.allPassed ? verifyRuns : 0,
    modifiedFiles: [...state.modifiedFilesMap.values()].map((file) => file.file),
  })
}
