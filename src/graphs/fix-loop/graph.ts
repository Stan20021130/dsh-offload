import { readFile } from 'node:fs/promises'
import type { ResolvedOffloadConfig } from '../../config.js'
import { END, StateGraph, type CompiledGraph } from '../../engine/index.js'
import type { OffloadLlmClient } from '../../llm/client.js'
import { buildUnifiedDiffsForFiles, runChecksSequentially } from './checks.js'
import { formatFixLoopReport } from './formatter.js'
import { localizeFailures } from './localize.js'
import { applyProposedEdits, generateFixPatch, restoreSnapshots } from './patch.js'
import type { AppliedFileRecord, CheckCommandResult, FixLoopAttempt, FixLoopState, FocusedModuleTask } from './types.js'

const MAX_FOCUSED_MODULE_ATTEMPTS = 2
const MAX_FOCUSED_QUEUE_LLM_CALLS = 14
const FOCUSED_LLM_TIMEOUT_MS = 40_000

export interface FixLoopGraphDeps {
  readonly config: ResolvedOffloadConfig
  readonly llmClient: OffloadLlmClient
}

/**
 * Strictly sequential, cyclic, transactional Diagnose-Patch-Verify StateGraph (ZERO concurrency):
 *   1. `run_initial_checks`  Run verification commands sequentially; short-circuit if already green.
 *   2. `localize`            Parse failures; for multi-module suites, queue 1 module at a time (`focusedQueue`).
 *   3. `generate_patch`      Single focused Flash(low) call on an O(1) clean window -> exact JSON edits.
 *   4. `apply_and_verify`    Snapshot -> apply unique edits -> fast targeted check (or full checks) -> keep or isolated rollback!
 *   5. Conditional loop      Advance module queue / retry -> run 1 final full-suite check -> `finalize`.
 *   6. `finalize`            Sync DSH `fs/observed`, compute exact unified diff, emit verification receipt.
 */
export function createFixLoopGraph(deps: FixLoopGraphDeps): CompiledGraph<FixLoopState> {
  return new StateGraph<FixLoopState>()
    .addNode('run_initial_checks', async (state, ctx) => {
      const cached = state.input.initialCachedChecks
      const results: CheckCommandResult[] = []
      let reusedCount = 0

      // Reuse freshly observed failing checks from the parent session (0ms); run any uncached command live!
      for (const cmd of state.input.commands) {
        const hit = cached?.get(cmd)
        if (hit && !hit.passed) {
          results.push(hit)
          reusedCount += 1
        } else {
          const single = await runChecksSequentially([cmd], state.input.cwd, deps.config.fixLoop.checkTimeoutMs, ctx.signal)
          if (single.results[0]) results.push(single.results[0])
        }
      }

      const allPassed = results.length === state.input.commands.length && results.every((r) => r.passed)
      const totalFailureScore = results.reduce((sum, r) => sum + (r.passed ? 0 : Math.max(1, r.failureScore)), 0)

      ctx.record({
        allPassed,
        failureScore: totalFailureScore,
        reusedCachedFailures: reusedCount,
      })
      return {
        checkResults: results,
        allPassed,
        initialFailureScore: totalFailureScore,
        currentFailureScore: totalFailureScore,
      }
    })
    .addNode('localize', async (state, ctx) => {
      // Focused Sequential Mode: pull the next queued module without re-parsing the whole repo
      if (state.focusedQueue.length > 0) {
        const head = state.focusedQueue[0]!
        ctx.record({
          mode: 'focused',
          module: head.id,
          queueRemaining: state.focusedQueue.length,
          implFiles: head.implFiles.map((f) => f.file),
        })
        return {
          activeModule: head,
          failingAssertions: head.failingAssertions,
          implFiles: head.implFiles,
          testContextFiles: head.testContextFiles,
        }
      }

      const localized = await localizeFailures({
        cwd: state.input.cwd,
        checkResults: state.checkResults,
        targetFiles: state.input.targetFiles,
        signal: ctx.signal,
      })

      if (state.attempts.length === 0 && localized.focusedModules.length >= 2) {
        const head = localized.focusedModules[0]!
        ctx.record({
          mode: 'focused-init',
          queuedModules: localized.focusedModules.map((m) => m.id),
          module: head.id,
        })
        return {
          focusedQueue: localized.focusedModules,
          activeModule: head,
          failingAssertions: head.failingAssertions,
          implFiles: head.implFiles,
          testContextFiles: head.testContextFiles,
        }
      }

      ctx.record({
        mode: 'classic',
        assertions: localized.failingAssertions.length,
        implFiles: localized.implFiles.map((f) => f.file),
        testFiles: localized.testContextFiles.map((f) => f.file),
      })
      return {
        focusedQueue: [],
        activeModule: undefined,
        failingAssertions: localized.failingAssertions,
        implFiles: localized.implFiles,
        testContextFiles: localized.testContextFiles,
      }
    })
    .addNode('generate_patch', async (state, ctx) => {
      const nextIteration = state.iteration + 1
      const nextLlmCalls = state.llmCalls + 1

      const remainingMs = deps.config.fixLoop.timeoutMs - (performance.now() - state.startedAtMs)
      const capMs = state.activeModule
        ? Math.min(FOCUSED_LLM_TIMEOUT_MS, deps.config.fixLoop.llmTimeoutMs)
        : deps.config.fixLoop.llmTimeoutMs
      const effectiveLlmTimeoutMs = Math.min(
        capMs,
        Math.max(10_000, Math.round(remainingMs - 15_000)),
      )

      try {
        const proposal = await generateFixPatch(
          { ...state, iteration: nextIteration },
          deps.llmClient,
          {
            timeoutMs: effectiveLlmTimeoutMs,
            signal: ctx.signal,
          },
        )
        const u = proposal.usage
        const nextUsage = u
          ? {
              inputTokens: state.subagentUsage.inputTokens + u.inputTokens,
              cacheReadTokens: state.subagentUsage.cacheReadTokens + u.cacheReadTokens,
              outputTokens: state.subagentUsage.outputTokens + u.outputTokens,
              reasoningTokens: state.subagentUsage.reasoningTokens + u.reasoningTokens,
            }
          : state.subagentUsage
        ctx.record({
          iteration: nextIteration,
          editsProposed: proposal.edits.length,
          model: proposal.modelLabel,
          ...(state.activeModule ? { module: state.activeModule.id } : {}),
        })
        return {
          iteration: nextIteration,
          llmCalls: nextLlmCalls,
          subagentUsage: nextUsage,
          proposal,
        }
      } catch (error: unknown) {
        const reason = error instanceof Error ? error.message : String(error)
        const attempt: FixLoopAttempt = {
          iteration: nextIteration,
          status: 'llm-error',
          analysis: 'Patch generation call failed.',
          editedFiles: [],
          errorsBefore: state.activeModule?.failureScore ?? state.currentFailureScore,
          errorsAfter: state.activeModule?.failureScore ?? state.currentFailureScore,
          note: state.activeModule ? `[${state.activeModule.id}] ${reason}` : reason,
        }
        ctx.record({ iteration: nextIteration, error: reason })

        let nextQueue = state.focusedQueue
        let nextActive = state.activeModule
        const nextFullCycles = state.focusedQueue.length === 0 ? state.fullCycles + 1 : state.fullCycles
        if (state.activeModule && state.focusedQueue.length > 0) {
          const nextAttempts = state.activeModule.attempts + 1
          if (nextAttempts >= MAX_FOCUSED_MODULE_ATTEMPTS) {
            nextQueue = state.focusedQueue.slice(1)
            nextActive = undefined
          } else {
            const updated: FocusedModuleTask = { ...state.activeModule, attempts: nextAttempts }
            nextQueue = [updated, ...state.focusedQueue.slice(1)]
            nextActive = updated
          }
        }

        return {
          iteration: nextIteration,
          llmCalls: nextLlmCalls,
          fullCycles: nextFullCycles,
          proposal: undefined,
          focusedQueue: nextQueue,
          activeModule: nextActive,
          attempts: [...state.attempts, attempt],
        }
      }
    })
    .addNode('apply_and_verify', async (state, ctx) => {
      const proposal = state.proposal
      if (!proposal) {
        return {}
      }

      const applied = await applyProposedEdits({
        cwd: state.input.cwd,
        edits: proposal.edits,
        allowEditTests: state.input.allowEditTests ?? false,
        signal: ctx.signal,
      })

      // Record first-touch initial snapshots across the whole run (for clean rollback if zero net progress)
      const nextInitialSnapshots = new Map(state.initialSnapshots)
      for (const [absPath, raw] of applied.roundSnapshots) {
        if (!nextInitialSnapshots.has(absPath)) {
          nextInitialSnapshots.set(absPath, raw)
        }
      }

      const mergeModifiedFiles = (
        base: ReadonlyMap<string, AppliedFileRecord>,
        touched: typeof applied.touchedFiles,
      ): Map<string, AppliedFileRecord> => {
        const nextModified = new Map(base)
        for (const f of touched) {
          const prev = nextModified.get(f.resolvedPath)
          const mergedReasons = prev
            ? [...new Set([...prev.reasons, ...f.reasons])]
            : [...f.reasons]
          nextModified.set(f.resolvedPath, {
            file: f.file,
            resolvedPath: f.resolvedPath,
            editsApplied: (prev?.editsApplied ?? 0) + f.editsApplied,
            reasons: mergedReasons,
          })
        }
        return nextModified
      }

      // === Branch A: Focused Sequential Module Mode (2..3 modules) ===
      const active = state.activeModule
      if (active?.fastCheckCommand) {
        const runFullSweepEndIfEmpty = async (
          nextQueue: readonly FocusedModuleTask[],
          nextModified: ReadonlyMap<string, AppliedFileRecord>,
          baseAttempt: FixLoopAttempt,
        ) => {
          if (nextQueue.length === 0 && nextModified.size > 0) {
            const fullRun = await runChecksSequentially(
              state.input.commands,
              state.input.cwd,
              deps.config.fixLoop.checkTimeoutMs,
              ctx.signal,
            )
            const finalStatus = fullRun.allPassed ? 'resolved' : baseAttempt.status
            const finalAttempt: FixLoopAttempt = { ...baseAttempt, status: finalStatus }
            return {
              proposal: undefined,
              focusedQueue: [] as const,
              activeModule: undefined,
              fullCycles: state.fullCycles + 1,
              checkResults: fullRun.results,
              allPassed: fullRun.allPassed,
              currentFailureScore: fullRun.totalFailureScore,
              initialSnapshots: nextInitialSnapshots,
              modifiedFilesMap: nextModified,
              attempts: [...state.attempts, finalAttempt],
            }
          }
          return {
            proposal: undefined,
            focusedQueue: nextQueue,
            activeModule: undefined,
            ...(nextQueue.length === 0 ? { fullCycles: state.fullCycles + 1 } : {}),
            initialSnapshots: nextInitialSnapshots,
            modifiedFilesMap: nextModified,
            attempts: [...state.attempts, baseAttempt],
          }
        }

        if (applied.appliedCount === 0) {
          const note = applied.rejections.length > 0
            ? applied.rejections.slice(0, 3).join('; ')
            : 'LLM proposed 0 applicable edits'
          const attempt: FixLoopAttempt = {
            iteration: state.iteration,
            status: 'patch-error',
            analysis: proposal.analysis,
            editedFiles: [],
            errorsBefore: active.failureScore,
            errorsAfter: active.failureScore,
            note: `[${active.id}] ${note}`,
          }
          const nextAttemptsCount = active.attempts + 1
          if (nextAttemptsCount >= MAX_FOCUSED_MODULE_ATTEMPTS) {
            const nextQueue = state.focusedQueue.slice(1)
            ctx.record({ mode: 'focused', module: active.id, status: 'patch-error-skipped', note })
            return runFullSweepEndIfEmpty(nextQueue, state.modifiedFilesMap, attempt)
          }
          const updated: FocusedModuleTask = { ...active, attempts: nextAttemptsCount }
          ctx.record({ mode: 'focused', module: active.id, status: 'patch-error-retry', note })
          return {
            proposal: undefined,
            focusedQueue: [updated, ...state.focusedQueue.slice(1)],
            activeModule: updated,
            initialSnapshots: nextInitialSnapshots,
            attempts: [...state.attempts, attempt],
          }
        }

        const touchedNames = applied.touchedFiles.map((f) => f.file)

        // Verify ONLY this single module's test file first! (2..3 module fast-verify path)
        const fastRun = await runChecksSequentially(
          [active.fastCheckCommand],
          state.input.cwd,
          deps.config.fixLoop.checkTimeoutMs,
          ctx.signal,
        )

        if (fastRun.allPassed) {
          const nextModified = mergeModifiedFiles(state.modifiedFilesMap, applied.touchedFiles)
          const nextQueue = state.focusedQueue.slice(1)
          const attempt: FixLoopAttempt = {
            iteration: state.iteration,
            status: 'progressed',
            analysis: proposal.analysis,
            editedFiles: touchedNames,
            errorsBefore: active.failureScore,
            errorsAfter: 0,
            note: `module=${active.id} passed fast check (${nextQueue.length} left)`,
          }
          ctx.record({
            mode: 'focused',
            module: active.id,
            status: 'module-passed',
            queueRemaining: nextQueue.length,
            touchedFiles: touchedNames,
          })
          return runFullSweepEndIfEmpty(nextQueue, nextModified, attempt)
        }

        const fastScore = fastRun.totalFailureScore
        const nextAttemptsCount = active.attempts + 1
        if (fastScore < active.failureScore && nextAttemptsCount < MAX_FOCUSED_MODULE_ATTEMPTS) {
          // Strict partial progress on this module -> keep edits & refresh only this module's failing context
          const nextModified = mergeModifiedFiles(state.modifiedFilesMap, applied.touchedFiles)
          const refreshed = await localizeFailures({
            cwd: state.input.cwd,
            checkResults: fastRun.results,
            targetFiles: touchedNames,
            signal: ctx.signal,
          })
          const updated: FocusedModuleTask = {
            ...active,
            failingAssertions: refreshed.failingAssertions.length > 0 ? refreshed.failingAssertions : active.failingAssertions,
            implFiles: refreshed.implFiles.length > 0 ? refreshed.implFiles : active.implFiles,
            testContextFiles: refreshed.testContextFiles.length > 0 ? refreshed.testContextFiles : active.testContextFiles,
            failureScore: fastScore,
            attempts: nextAttemptsCount,
          }
          const attempt: FixLoopAttempt = {
            iteration: state.iteration,
            status: 'progressed',
            analysis: proposal.analysis,
            editedFiles: touchedNames,
            errorsBefore: active.failureScore,
            errorsAfter: fastScore,
            note: `module=${active.id} partial progress (${active.failureScore} -> ${fastScore})`,
          }
          ctx.record({ mode: 'focused', module: active.id, status: 'module-progressed', errorsBefore: active.failureScore, errorsAfter: fastScore })
          return {
            proposal: undefined,
            focusedQueue: [updated, ...state.focusedQueue.slice(1)],
            activeModule: updated,
            initialSnapshots: nextInitialSnapshots,
            modifiedFilesMap: nextModified,
            attempts: [...state.attempts, attempt],
          }
        }

        // Isolated rollback of ONLY this module's edits (prior locked-in modules remain untouched!)
        await restoreSnapshots(applied.roundSnapshots)
        const fastPreview = fastRun.results[0]?.summaryLines[0] ?? `exit=${fastRun.results[0]?.exitCode ?? 'err'}`
        const attempt: FixLoopAttempt = {
          iteration: state.iteration,
          status: 'rolled-back',
          analysis: proposal.analysis,
          editedFiles: touchedNames,
          errorsBefore: active.failureScore,
          errorsAfter: fastScore,
          note: `Rolled back edits to [${touchedNames.join(', ')}] on module=${active.id} (${active.failureScore} -> ${fastScore}: ${fastPreview}).`,
        }
        ctx.record({ mode: 'focused', module: active.id, status: 'rolled-back', errorsBefore: active.failureScore, errorsAfter: fastScore })

        if (nextAttemptsCount < MAX_FOCUSED_MODULE_ATTEMPTS) {
          const updated: FocusedModuleTask = { ...active, attempts: nextAttemptsCount }
          return {
            proposal: undefined,
            focusedQueue: [updated, ...state.focusedQueue.slice(1)],
            activeModule: updated,
            initialSnapshots: nextInitialSnapshots,
            attempts: [...state.attempts, attempt],
          }
        }

        const nextQueue = state.focusedQueue.slice(1)
        return runFullSweepEndIfEmpty(nextQueue, state.modifiedFilesMap, attempt)
      }

      // === Branch B: Classic Whole-Suite Sequential Mode ===
      if (applied.appliedCount === 0) {
        const note = applied.rejections.length > 0
          ? applied.rejections.slice(0, 3).join('; ')
          : 'LLM proposed 0 applicable edits'
        const attempt: FixLoopAttempt = {
          iteration: state.iteration,
          status: 'patch-error',
          analysis: proposal.analysis,
          editedFiles: [],
          errorsBefore: state.currentFailureScore,
          errorsAfter: state.currentFailureScore,
          note,
        }
        ctx.record({ appliedCount: 0, note })
        return {
          proposal: undefined,
          fullCycles: state.fullCycles + 1,
          initialSnapshots: nextInitialSnapshots,
          attempts: [...state.attempts, attempt],
        }
      }

      // Sequentially re-run all verification checks
      const verifyRun = await runChecksSequentially(
        state.input.commands,
        state.input.cwd,
        deps.config.fixLoop.checkTimeoutMs,
        ctx.signal,
      )

      const prevScore = state.currentFailureScore
      const newScore = verifyRun.totalFailureScore
      const touchedNames = applied.touchedFiles.map((f) => f.file)

      // Strictly keep edits only when ALL passed OR failure count strictly dropped!
      if (verifyRun.allPassed || newScore < prevScore) {
        const nextModified = mergeModifiedFiles(state.modifiedFilesMap, applied.touchedFiles)

        const attempt: FixLoopAttempt = {
          iteration: state.iteration,
          status: verifyRun.allPassed ? 'resolved' : 'progressed',
          analysis: proposal.analysis,
          editedFiles: touchedNames,
          errorsBefore: prevScore,
          errorsAfter: newScore,
          ...(applied.rejections.length > 0 ? { note: `skipped edits: ${applied.rejections.slice(0, 2).join('; ')}` } : {}),
        }
        ctx.record({
          status: attempt.status,
          errorsBefore: prevScore,
          errorsAfter: newScore,
          touchedFiles: touchedNames,
        })
        return {
          proposal: undefined,
          fullCycles: state.fullCycles + 1,
          checkResults: verifyRun.results,
          allPassed: verifyRun.allPassed,
          currentFailureScore: newScore,
          initialSnapshots: nextInitialSnapshots,
          modifiedFilesMap: nextModified,
          attempts: [...state.attempts, attempt],
        }
      }

      // Regression or zero progress -> transactional rollback of this round's edits!
      await restoreSnapshots(applied.roundSnapshots)
      const regressionPreview = verifyRun.results
        .filter((r) => !r.passed)
        .map((r) => r.summaryLines[0] ?? `exit=${r.exitCode}`)
        .join(' | ')

      const attempt: FixLoopAttempt = {
        iteration: state.iteration,
        status: 'rolled-back',
        analysis: proposal.analysis,
        editedFiles: touchedNames,
        errorsBefore: prevScore,
        errorsAfter: newScore,
        note: `Rolled back edits to [${touchedNames.join(', ')}] because failures did not decrease (${prevScore} -> ${newScore}${regressionPreview ? `: ${regressionPreview}` : ''}).`,
      }
      ctx.record({ status: 'rolled-back', errorsBefore: prevScore, errorsAfter: newScore })
      return {
        proposal: undefined,
        fullCycles: state.fullCycles + 1,
        initialSnapshots: nextInitialSnapshots,
        attempts: [...state.attempts, attempt],
      }
    })
    .addNode('finalize', async (state, ctx) => {
      let modifiedMap = state.modifiedFilesMap
      // If unresolved AND no net progress at all, ensure workspace is completely spotless
      if (!state.allPassed && state.currentFailureScore >= state.initialFailureScore && state.initialSnapshots.size > 0) {
        await restoreSnapshots(state.initialSnapshots)
        modifiedMap = new Map()
      }

      const modifiedList = [...modifiedMap.values()]
      let unifiedDiff = ''
      let diffError: string | undefined
      try {
        unifiedDiff = await buildUnifiedDiffsForFiles(
          state.input.cwd,
          modifiedList,
          state.initialSnapshots,
          (absPath) => readFile(absPath, { encoding: 'utf8', signal: ctx.signal }),
          ctx.signal,
        )
      } catch (error: unknown) {
        ctx.signal.throwIfAborted()
        diffError = error instanceof Error ? error.message : String(error)
      }

      // Emit official DSH `fs/observed` with post-edit CAS version for every modified file!
      const observedSet = state.input.observeFiles && modifiedList.length > 0
        ? await state.input.observeFiles(modifiedList.map((m) => m.resolvedPath))
        : new Set<string>()
      const observedFiles = modifiedList
        .filter((m) => observedSet.has(m.file) || observedSet.has(m.resolvedPath))
        .map((m) => m.file)

      const finalState: FixLoopState = {
        ...state,
        modifiedFilesMap: modifiedMap,
        observedFiles,
        unifiedDiff,
        diffError,
      }
      const { report, stats } = formatFixLoopReport(finalState, {
        showStats: deps.config.showStats,
      })
      ctx.record({
        resolved: stats.resolved,
        iterations: stats.iterations,
        modifiedFiles: stats.modifiedFiles,
        observedFiles: observedFiles.length,
      })
      return {
        modifiedFilesMap: modifiedMap,
        observedFiles,
        unifiedDiff,
        diffError,
        report,
        stats,
      }
    })
    .setEntryPoint('run_initial_checks')
    .addConditionalEdge('run_initial_checks', (state) => (state.allPassed ? 'finalize' : 'localize'))
    .addEdge('localize', 'generate_patch')
    .addConditionalEdge('generate_patch', (state) => {
      if (state.proposal) return 'apply_and_verify'
      const remainingMs = deps.config.fixLoop.timeoutMs - (performance.now() - state.startedAtMs)
      if (remainingMs < 35_000) return 'finalize'
      const maxCalls = Math.max(state.maxIterations, MAX_FOCUSED_QUEUE_LLM_CALLS)
      const cycleExhausted = state.focusedQueue.length === 0 && state.fullCycles >= state.maxIterations
      // Stop early after 2 consecutive LLM errors or budget exhaustion
      const recent = state.attempts.slice(-2)
      const consecutiveLlmErrors = recent.length >= 2 && recent.every((a) => a.status === 'llm-error')
      if (consecutiveLlmErrors || state.llmCalls >= maxCalls || cycleExhausted) {
        return 'finalize'
      }
      return 'localize'
    })
    .addConditionalEdge('apply_and_verify', (state) => {
      if (state.allPassed) {
        return 'finalize'
      }
      const maxCalls = Math.max(state.maxIterations, MAX_FOCUSED_QUEUE_LLM_CALLS)
      const cycleExhausted = state.focusedQueue.length === 0 && state.fullCycles >= state.maxIterations
      if (state.llmCalls >= maxCalls || cycleExhausted) {
        return 'finalize'
      }
      // Reserve >= 35s before starting another LLM round so we ALWAYS exit cleanly via `finalize`
      // (preserving partial fixes, unified diff, and `fs/observed`) instead of hitting outer tool timeout!
      const remainingMs = deps.config.fixLoop.timeoutMs - (performance.now() - state.startedAtMs)
      if (remainingMs < 35_000) {
        return 'finalize'
      }
      // Stop early after 2 consecutive unapplicable patch errors or 2 consecutive rollbacks with zero progress
      // (in focused queue mode, stuck modules are popped automatically unless the whole queue stalled twice)
      if (state.focusedQueue.length === 0) {
        const recent = state.attempts.slice(-2)
        const stuckPatching = recent.length >= 2 && recent.every((a) => a.status === 'patch-error')
        const stuckRollingBack = recent.length >= 2 && recent.every((a) => a.status === 'rolled-back')
        if (stuckPatching || stuckRollingBack) {
          return 'finalize'
        }
      }
      return 'localize'
    })
    .addEdge('finalize', END)
    .compile()
}
