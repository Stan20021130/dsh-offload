import type { ResolvedOffloadConfig } from '../../config.js'
import { END, StateGraph, type CompiledGraph } from '../../engine/index.js'
import type { OffloadLlmClient } from '../../llm/client.js'
import { cleanBuildLog } from '../triage/cleaner.js'
import { parseAndClusterErrors } from '../triage/parsers.js'
import { buildUnifiedDiffsForFiles, runChecksSequentially, verificationImproved } from './checks.js'
import { formatFixLoopReport } from './formatter.js'
import { localizeFailures } from './localize.js'
import { applyProposedEdits, generateFixPatch, readSnapshotText, restoreSnapshots, type ApplyEditsOutcome } from './patch.js'
import type { AppliedFileRecord, CheckCommandResult, FileSnapshot, FixLoopAttempt, FixLoopState } from './types.js'

const MAX_FOCUSED_MODULE_ATTEMPTS = 2
const MAX_FOCUSED_QUEUE_LLM_CALLS = 14
const FOCUSED_LLM_TIMEOUT_MS = 40_000
const FINALIZATION_RESERVE_MS = 15_000
const DEFAULT_CHECK_ESTIMATE_MS = 5_000

type VerificationRun = Awaited<ReturnType<typeof runChecksSequentially>> & { readonly repairableFailure?: boolean }

export interface FixLoopGraphDeps {
  readonly config: ResolvedOffloadConfig
  readonly llmClient?: OffloadLlmClient | (() => Promise<OffloadLlmClient>)
  readonly verification?: {
    readonly title: string
    readonly run: (signal: AbortSignal, deadlineAtMs: number) => Promise<VerificationRun>
    readonly resolveAllowedFile: (path: string) => Promise<string | undefined>
    readonly recordOriginal: (path: string, original: FileSnapshot) => void
  }
}

function keepEdits(state: Readonly<FixLoopState>, applied: ApplyEditsOutcome) {
  const initialSnapshots = new Map(state.initialSnapshots)
  const modifiedFilesMap = new Map<string, AppliedFileRecord>(state.modifiedFilesMap)
  for (const file of applied.touchedFiles) {
    const previous = modifiedFilesMap.get(file.resolvedPath)
    if (!initialSnapshots.has(file.resolvedPath)) {
      initialSnapshots.set(file.resolvedPath, applied.roundSnapshots.get(file.resolvedPath)!)
    }
    modifiedFilesMap.set(file.resolvedPath, {
      ...file,
      editsApplied: (previous?.editsApplied ?? 0) + file.editsApplied,
      reasons: [...new Set([...(previous?.reasons ?? []), ...file.reasons])],
    })
  }
  return { initialSnapshots, modifiedFilesMap }
}

function finishAttempt(
  state: Readonly<FixLoopState>,
  attempt: FixLoopAttempt,
  additional: Partial<FixLoopState> = {},
): Partial<FixLoopState> {
  let focusedQueue = state.focusedQueue
  if (state.activeModule) {
    const attempts = state.activeModule.attempts + 1
    const rest = state.focusedQueue.slice(1)
    focusedQueue = attempt.status === 'progressed' || attempts >= MAX_FOCUSED_MODULE_ATTEMPTS
      ? rest
      : [{ ...state.activeModule, attempts }, ...rest]
  }
  const focusedChecks = additional.focusedCheckResults ?? state.focusedCheckResults
  const closedCycle = !state.activeModule || (focusedQueue.length === 0 && !focusedChecks?.length)
  return {
    proposal: undefined,
    focusedQueue,
    activeModule: undefined,
    fullCycles: state.fullCycles + (closedCycle ? 1 : 0),
    attempts: [...state.attempts, attempt],
    ...additional,
  }
}

/** Run diagnosis, edits, and verification in order, keeping only verified transactions. */
export function createFixLoopGraph(deps: FixLoopGraphDeps): CompiledGraph<FixLoopState> {
  const config = deps.config.fixLoop
  const finalizeReserveMs = Math.min(FINALIZATION_RESERVE_MS, Math.floor(config.timeoutMs / 4))
  const workDeadline = (state: Readonly<FixLoopState>) => state.startedAtMs + config.timeoutMs - finalizeReserveMs
  const workRemaining = (state: Readonly<FixLoopState>) => Math.floor(workDeadline(state) - performance.now())
  const runChecks = (
    state: Readonly<FixLoopState>,
    signal: AbortSignal,
    commands = state.input.commands,
    cachedFailures?: ReadonlyMap<string, CheckCommandResult>,
  ): Promise<VerificationRun> => deps.verification?.run(signal, workDeadline(state)) ?? runChecksSequentially(commands, state.input.cwd, config.checkTimeoutMs, signal, {
    deadlineAtMs: workDeadline(state),
    cachedFailures,
  })
  const incompleteReason = (state: Readonly<FixLoopState>) =>
    workRemaining(state) < 1 ? 'budget' as const : 'incomplete-verification' as const

  const afterAttempt = (state: Readonly<FixLoopState>) => {
    if (state.allPassed || state.stopReason || workRemaining(state) < 1) return 'finalize'
    if (!state.focusedQueue.length && state.focusedCheckResults?.length) return 'verify_focused'
    if (state.llmCalls >= Math.max(state.maxIterations, MAX_FOCUSED_QUEUE_LLM_CALLS)
      || (!state.focusedQueue.length && state.fullCycles >= state.maxIterations)) return 'finalize'

    const last = state.attempts.at(-1)
    const previous = state.attempts.at(-2)
    if (last && last.status === previous?.status
      && (last.status === 'llm-error'
        || (!state.focusedQueue.length && (last.status === 'patch-error' || last.status === 'rolled-back')))) {
      return 'finalize'
    }
    return 'localize'
  }

  return new StateGraph<FixLoopState>()
    .addNode('run_initial_checks', async (state, ctx) => {
      const cachedFailures = state.input.mode === undefined || state.input.mode === 'repair' ? state.input.initialCachedChecks : undefined
      const run = await runChecks(state, ctx.signal, state.input.commands, cachedFailures)
      ctx.record({
        allPassed: run.allPassed && state.input.mode !== 'change',
        failureScore: run.totalFailureScore,
        reusedCachedFailures: run.reusedCachedFailures,
      })
      return {
        checkResults: run.results,
        reusedCachedFailures: run.reusedCachedFailures,
        allPassed: run.allPassed && state.input.mode !== 'change',
        initialFailureScore: run.totalFailureScore,
        currentFailureScore: run.totalFailureScore,
        ...(run.complete || run.repairableFailure ? {} : { stopReason: incompleteReason(state) }),
      }
    })
    .addNode('localize', async (state, ctx) => {
      let focusedQueue = state.focusedQueue
      let localized: Awaited<ReturnType<typeof localizeFailures>> | undefined
      const nextModule = focusedQueue[0]
      const lastAttempt = state.attempts.at(-1)
      const canExpand = (!nextModule || nextModule.attempts > 0)
        && (lastAttempt?.status === 'rolled-back' || lastAttempt?.status === 'patch-error')
      const expandFiles = canExpand
        ? lastAttempt.editedFiles.length ? lastAttempt.editedFiles : state.implFiles.slice(0, 1).map((file) => file.file)
        : undefined
      if (!nextModule || expandFiles?.length) {
        const remainingMs = workRemaining(state)
        if (remainingMs < 1) return { stopReason: 'budget' }
        localized = await localizeFailures({
          cwd: state.input.cwd,
          checkResults: state.checkResults,
          targetFiles: [...(state.input.targetFiles ?? []), ...(state.input.fileOperations ?? []).filter((op) => op.op !== 'create').map((op) => op.file)],
          allowEditTests: state.input.allowEditTests,
          focusedCommands: state.input.focusedCommands,
          expandFiles,
          resolveAllowedFile: deps.verification?.resolveAllowedFile,
          signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(remainingMs)]),
        })
        if (!deps.verification && state.input.mode !== 'change' && !state.input.fileOperations?.length && state.attempts.length === 0) focusedQueue = localized.focusedModules
        if (nextModule) {
          const refreshed = localized.focusedModules.find((module) => module.id === nextModule.id)
          if (refreshed) focusedQueue = [{ ...refreshed, attempts: nextModule.attempts }, ...focusedQueue.slice(1)]
        }
      }

      const active = focusedQueue[0]
      const implFiles = active?.implFiles ?? localized?.implFiles ?? []
      ctx.record({
        mode: active ? 'focused' : 'classic',
        ...(active ? { module: active.id, queueRemaining: focusedQueue.length } : {}),
        implFiles: implFiles.map((file) => file.file),
        implChars: implFiles.reduce((size, file) => size + file.content.length, 0),
      })
      return {
        focusedQueue,
        activeModule: active,
        failingAssertions: active?.failingAssertions ?? localized?.failingAssertions ?? [],
        implFiles,
        testContextFiles: active?.testContextFiles ?? localized?.testContextFiles ?? [],
      }
    })
    .addNode('generate_patch', async (state, ctx) => {
      const active = state.activeModule
      const estimate = (result?: CheckCommandResult) =>
        Math.min(config.checkTimeoutMs, result?.durationMs || DEFAULT_CHECK_ESTIMATE_MS)
      const verifyReserveMs = active
        ? estimate(state.focusedCheckResults?.at(-1))
        : state.checkResults.reduce((sum, result) => sum + estimate(result), 0)
      const capMs = active ? Math.min(FOCUSED_LLM_TIMEOUT_MS, config.llmTimeoutMs) : config.llmTimeoutMs
      let timeoutMs = Math.min(capMs, workRemaining(state) - verifyReserveMs)
      if (timeoutMs < 1) return { stopReason: 'budget', proposal: undefined }

      const iteration = state.iteration + 1
      let llmCalls = state.llmCalls
      try {
        const llmClient = typeof deps.llmClient === 'function' ? await deps.llmClient() : deps.llmClient
        ctx.signal.throwIfAborted()
        if (!llmClient) throw new Error('Repair requires an LLM client.')
        timeoutMs = Math.min(capMs, workRemaining(state) - verifyReserveMs)
        if (timeoutMs < 1) return { stopReason: 'budget', proposal: undefined }
        llmCalls += 1
        const proposal = await generateFixPatch(
          { ...state, iteration },
          llmClient,
          { timeoutMs, signal: ctx.signal },
        )
        const usage = proposal.usage
        const subagentUsage = usage
          ? {
              inputTokens: state.subagentUsage.inputTokens + usage.inputTokens,
              cacheReadTokens: state.subagentUsage.cacheReadTokens + usage.cacheReadTokens,
              outputTokens: state.subagentUsage.outputTokens + usage.outputTokens,
              reasoningTokens: state.subagentUsage.reasoningTokens + usage.reasoningTokens,
            }
          : state.subagentUsage
        ctx.record({ iteration, editsProposed: proposal.edits.length, model: proposal.modelLabel, timeoutMs })
        return { iteration, llmCalls, subagentUsage, proposal }
      } catch (error: unknown) {
        ctx.signal.throwIfAborted()
        const reason = error instanceof Error ? error.message : String(error)
        const score = active?.failureScore ?? state.currentFailureScore
        ctx.record({ iteration, error: reason, timeoutMs })
        return finishAttempt(state, {
          iteration,
          status: 'llm-error',
          analysis: 'Patch generation call failed.',
          editedFiles: [],
          errorsBefore: score,
          errorsAfter: score,
          note: active ? `[${active.id}] ${reason}` : reason,
        }, { iteration, llmCalls })
      }
    })
    .addNode('apply_and_verify', async (state, ctx) => {
      const proposal = state.proposal
      if (!proposal) return {}
      if (workRemaining(state) < 1) return { stopReason: 'budget', proposal: undefined }

      const active = state.activeModule
      const scoreBefore = active?.failureScore ?? state.currentFailureScore
      const applied = await applyProposedEdits({
        cwd: state.input.cwd,
        edits: proposal.edits,
        allowEditTests: state.input.allowEditTests ?? false,
        atomic: state.input.mode === 'change',
        signal: ctx.signal,
        resolveAllowedFile: deps.verification?.resolveAllowedFile,
        recordOriginal: deps.verification?.recordOriginal,
        fileOperations: state.input.fileOperations,
        fileChanges: proposal.fileChanges,
      })
      const editedFiles = applied.touchedFiles.map((file) => file.file)
      const attempt = (
        status: FixLoopAttempt['status'],
        errorsAfter: number,
        note?: string,
      ): FixLoopAttempt => ({
        iteration: state.iteration,
        status,
        analysis: proposal.analysis,
        editedFiles,
        errorsBefore: scoreBefore,
        errorsAfter,
        note: active && note ? `[${active.id}] ${note}` : note,
      })
      if (applied.appliedCount === 0) {
        const note = applied.rejections.slice(0, 3).join(' / ') || 'LLM proposed no applicable edits.'
        ctx.record({ status: 'patch-error', note })
        return finishAttempt(state, attempt('patch-error', scoreBefore, note))
      }

      let keep = false
      try {
        const fastCommand = active?.fastCheckCommand
        const run = await runChecks(state, ctx.signal, fastCommand ? [fastCommand] : state.input.commands)
        ctx.signal.throwIfAborted()
        if (!run.complete) {
          ctx.record({ status: 'verification-incomplete', touchedFiles: editedFiles })
          if (run.repairableFailure) {
            const failed = run.results.find((result) => !result.pending && !result.passed)
            return finishAttempt(state, attempt('rolled-back', scoreBefore, failed?.rawOutput.slice(-500) || 'Service exited during verification.'))
          }
          return finishAttempt(state, attempt('rolled-back', scoreBefore, 'Verification was interrupted.'), {
            stopReason: incompleteReason(state),
            incompleteChecks: run.results,
          })
        }

        // The initial focused score is a count of parsed excerpts, so only a live pass verifies a focused edit.
        const change = state.input.mode === 'change' || Boolean(proposal.fileChanges?.length)
        const verified = fastCommand || change ? run.allPassed : verificationImproved(run, state)
        const status = verified ? (!fastCommand && run.allPassed ? 'resolved' : 'progressed') : 'rolled-back'
        ctx.record({ status, checks: run.results.map((r) => r.durationMs), touchedFiles: editedFiles })
        if (!verified) {
          const note = run.results.filter((r) => !r.passed).slice(0, 2)
            .map((result) => {
              const parsed = parseAndClusterErrors(cleanBuildLog(result.rawOutput).cleaned, 1)
              return parsed.clusters[0]?.message.slice(0, 280) ?? result.summaryLines[0] ?? `exit=${result.exitCode}`
            }).join(' / ')
          return finishAttempt(state, attempt(status, run.totalFailureScore, note), change ? { rejectedChecks: run.results } : {})
        }

        const accepted = finishAttempt(state, attempt(status, run.totalFailureScore), {
          ...keepEdits(state, applied),
          ...(fastCommand
            ? { focusedCheckResults: [...(state.focusedCheckResults ?? []), ...run.results] }
            : { checkResults: run.results, allPassed: run.allPassed, currentFailureScore: run.totalFailureScore }),
        })
        keep = true
        return accepted
      } finally {
        if (!keep) await restoreSnapshots(applied.roundSnapshots, applied.createdDirectories)
      }
    })
    .addNode('verify_focused', async (state, ctx) => {
      const run = await runChecks(state, ctx.signal)
      ctx.signal.throwIfAborted()
      ctx.record({ allPassed: run.allPassed, complete: run.complete, checks: run.results.map((r) => r.durationMs) })
      const fullCycles = state.fullCycles + 1
      if (!run.complete) {
        return { fullCycles, stopReason: incompleteReason(state), incompleteChecks: run.results }
      }
      if (!verificationImproved(run, state)) {
        await restoreSnapshots(state.initialSnapshots)
        return {
          fullCycles,
          focusedCheckResults: [],
          initialSnapshots: new Map(),
          modifiedFilesMap: new Map(),
        }
      }

      const attempts = [...state.attempts]
      const last = attempts.at(-1)
      if (run.allPassed && last?.status === 'progressed') {
        attempts[attempts.length - 1] = { ...last, status: 'resolved' }
      }
      return {
        fullCycles,
        checkResults: run.results,
        allPassed: run.allPassed,
        currentFailureScore: run.totalFailureScore,
        focusedCheckResults: [],
        attempts,
      }
    })
    .addNode('finalize', async (state, ctx) => {
      const stopReason = state.stopReason ?? (!state.allPassed && workRemaining(state) < 1 ? 'budget' : undefined)
      const modifiedList = [...state.modifiedFilesMap.values()]
      let unifiedDiff = ''
      let diffError: string | undefined
      try {
        unifiedDiff = await buildUnifiedDiffsForFiles(
          state.input.cwd,
          modifiedList,
          state.initialSnapshots,
          (absPath) => readSnapshotText(absPath, ctx.signal),
          ctx.signal,
        )
      } catch (error: unknown) {
        ctx.signal.throwIfAborted()
        diffError = error instanceof Error ? error.message : String(error)
      }

      const observedSet = state.input.observeFiles && modifiedList.length > 0
        ? await state.input.observeFiles(
            modifiedList.map((file) => file.resolvedPath),
            modifiedList.filter((file) => file.deleted).map((file) => file.resolvedPath),
          )
        : new Set<string>()
      const observedFiles = modifiedList
        .filter((file) => observedSet.has(file.file) || observedSet.has(file.resolvedPath))
        .map((file) => file.file)

      const handoff = { observedFiles, unifiedDiff, diffError, stopReason }
      const { report, stats } = formatFixLoopReport({ ...state, ...handoff }, { showStats: deps.config.showStats, title: deps.verification?.title })
      ctx.record({ resolved: stats.resolved, modifiedFiles: stats.modifiedFiles, observedFiles: observedFiles.length, stopReason })
      return { ...handoff, report, stats }
    })
    .setEntryPoint('run_initial_checks')
    .addConditionalEdge('run_initial_checks', (state) =>
      state.allPassed || state.stopReason || state.input.mode === 'verify' || state.maxIterations === 0 ? 'finalize' : 'localize')
    .addConditionalEdge('localize', (state) => state.stopReason || workRemaining(state) < 1 ? 'finalize' : 'generate_patch')
    .addConditionalEdge('generate_patch', (state) => state.proposal ? 'apply_and_verify' : afterAttempt(state))
    .addConditionalEdge('apply_and_verify', afterAttempt)
    .addConditionalEdge('verify_focused', afterAttempt)
    .addEdge('finalize', END)
    .compile()
}
