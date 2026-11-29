import { readFile } from 'node:fs/promises'
import type { ResolvedOffloadConfig } from '../../config.js'
import { END, StateGraph, type CompiledGraph } from '../../engine/index.js'
import type { LlmTokenUsage, OffloadLlmClient } from '../../llm/client.js'
import { buildUnifiedDiffsForFiles, runChecksSequentially, verificationImproved } from '../fix-loop/checks.js'
import { localizeFailures } from '../fix-loop/localize.js'
import { applyProposedEdits, generateFixPatch, restoreSnapshots } from '../fix-loop/patch.js'
import type { AppliedFileRecord, FileSnapshot, FixLoopAttempt, FixLoopState, LlmPatchProposal } from '../fix-loop/types.js'
import { createScopedFileResolver } from '../scoped-files.js'
import { countMigrationResiduals, discoverAndBatchMigrationTargets, loadMigrationBatch } from './discover.js'
import { formatMigrateReport, migrationResolved } from './formatter.js'
import { generateMigrationBatchPatch } from './prompts.js'
import type { MigrateBatchAttempt, MigrateState } from './types.js'

export interface MigrateGraphDeps {
  readonly config: ResolvedOffloadConfig
  readonly llmClient: OffloadLlmClient
  readonly recordOriginal?: (resolvedPath: string, original: FileSnapshot) => void
}

function addUsage(base: LlmTokenUsage, delta: LlmTokenUsage | undefined): LlmTokenUsage {
  if (!delta) return base
  return {
    inputTokens: base.inputTokens + delta.inputTokens,
    cacheReadTokens: base.cacheReadTokens + delta.cacheReadTokens,
    outputTokens: base.outputTokens + delta.outputTokens,
    reasoningTokens: base.reasoningTokens + delta.reasoningTokens,
  }
}

function mergeSnapshots(base: ReadonlyMap<string, FileSnapshot>, round: ReadonlyMap<string, FileSnapshot>): ReadonlyMap<string, FileSnapshot> {
  const next = new Map(base)
  for (const [path, original] of round) {
    if (!next.has(path)) next.set(path, original)
  }
  return next
}

function mergeModified(
  base: ReadonlyMap<string, AppliedFileRecord>,
  touched: readonly AppliedFileRecord[],
): Map<string, AppliedFileRecord> {
  const next = new Map(base)
  for (const f of touched) {
    const prev = next.get(f.resolvedPath)
    next.set(f.resolvedPath, {
      file: f.file,
      resolvedPath: f.resolvedPath,
      editsApplied: (prev?.editsApplied ?? 0) + f.editsApplied,
      reasons: prev ? [...new Set([...prev.reasons, ...f.reasons])] : [...f.reasons],
    })
  }
  return next
}

export function createMigrateGraph(deps: MigrateGraphDeps): CompiledGraph<MigrateState> {
  const { migrate } = deps.config
  const finalizeReserveMs = Math.min(10_000, Math.floor(migrate.timeoutMs / 10))
  const verifyReserveMs = Math.min(35_000, Math.floor(migrate.timeoutMs / 3))
  const deadlineAt = (state: Readonly<MigrateState>) => state.startedAtMs + migrate.timeoutMs
  const remainingMs = (state: Readonly<MigrateState>) => deadlineAt(state) - performance.now()
  const llmOptions = (state: Readonly<MigrateState>, signal: AbortSignal) => ({
    timeoutMs: Math.min(migrate.llmTimeoutMs, Math.max(1, Math.floor(remainingMs(state) - verifyReserveMs))),
    signal,
  })
  const verify = (state: Readonly<MigrateState>, signal: AbortSignal) => runChecksSequentially(
    state.input.commands,
    state.input.cwd,
    migrate.checkTimeoutMs,
    signal,
    { deadlineAtMs: deadlineAt(state) - finalizeReserveMs },
  )

  return new StateGraph<MigrateState>()
    .addNode('discover_targets', async (state, ctx) => {
      const discovered = await discoverAndBatchMigrationTargets({
        ...state.input,
        allowEditTests: state.input.allowEditTests ?? false,
        batchMaxFiles: migrate.batchMaxFiles,
        batchMaxChars: migrate.batchMaxChars,
        deferContent: true,
        deadlineAtMs: deadlineAt(state) - verifyReserveMs,
        signal: ctx.signal,
      })

      ctx.record({
        filesScanned: discovered.filesScanned,
        discoveredFiles: discovered.discoveredFiles.length,
        batches: discovered.batches.length,
      })
      return {
        filesScanned: discovered.filesScanned,
        discoveredFiles: discovered.discoveredFiles,
        scopeFiles: discovered.scopeFiles,
        coverageIssues: discovered.issues,
        batches: discovered.batches,
      }
    })
    .addNode('migrate_batch', async (state, ctx) => {
      const planned = state.batches[state.nextBatchIdx]!
      let batch
      try {
        batch = await loadMigrationBatch(state.input.cwd, planned, migrate.batchMaxChars, ctx.signal)
      } catch (error) {
        ctx.signal.throwIfAborted()
        const attempt: MigrateBatchAttempt = { batchIndex: planned.index, status: 'patch-error', analysis: 'The discovered batch could not be loaded.',
          editedFiles: [], note: String(error) }
        return { nextBatchIdx: state.nextBatchIdx + 1, batchAttempts: [...state.batchAttempts, attempt] }
      }
      const next = {
        llmCalls: state.llmCalls + 1,
        nextBatchIdx: state.nextBatchIdx + 1,
      }
      let proposal: LlmPatchProposal
      try {
        proposal = await generateMigrationBatchPatch(state, batch, deps.llmClient, llmOptions(state, ctx.signal))
      } catch (error: unknown) {
        ctx.signal.throwIfAborted()
        const note = error instanceof Error ? error.message : String(error)
        const attempt: MigrateBatchAttempt = {
          batchIndex: batch.index,
          status: 'llm-error',
          analysis: 'Migration batch LLM call failed.',
          editedFiles: [],
          note,
        }
        ctx.record({ batch: batch.index, status: attempt.status, error: note })
        return { ...next, batchAttempts: [...state.batchAttempts, attempt] }
      }

      const subagentUsage = addUsage(state.subagentUsage, proposal.usage)
      if (proposal.edits.length === 0) {
        const attempt: MigrateBatchAttempt = {
          batchIndex: batch.index,
          status: 'skipped',
          analysis: proposal.analysis,
          editedFiles: [],
        }
        ctx.record({ batch: batch.index, status: attempt.status })
        return { ...next, subagentUsage, batchAttempts: [...state.batchAttempts, attempt] }
      }

      const resolveAllowedFile = await createScopedFileResolver(state.input.cwd, batch.files.map((file) => file.file))
      const applied = await applyProposedEdits({
        cwd: state.input.cwd,
        edits: proposal.edits,
        allowEditTests: state.input.allowEditTests ?? false,
        signal: ctx.signal,
        resolveAllowedFile,
        ...(deps.recordOriginal ? { recordOriginal: deps.recordOriginal } : {}),
      })

      const note = applied.rejections.slice(0, 3).join(' / ')
      const attempt: MigrateBatchAttempt = {
        batchIndex: batch.index,
        status: applied.appliedCount > 0 ? 'applied' : 'patch-error',
        analysis: proposal.analysis,
        editedFiles: applied.touchedFiles.map((file) => file.file),
        rejectedEdits: applied.rejections.length,
        ...(note ? { note } : {}),
      }
      ctx.record({ batch: batch.index, status: attempt.status, touchedFiles: attempt.editedFiles })
      return {
        ...next,
        subagentUsage,
        initialSnapshots: mergeSnapshots(state.initialSnapshots, applied.roundSnapshots),
        modifiedFilesMap: mergeModified(state.modifiedFilesMap, applied.touchedFiles),
        batchAttempts: [...state.batchAttempts, attempt],
      }
    })
    .addNode('verify_all', async (state, ctx) => {
      const run = await verify(state, ctx.signal)
      ctx.record({ allPassed: run.allPassed, complete: run.complete, failureScore: run.totalFailureScore })
      return {
        checkResults: run.results,
        verificationComplete: run.complete,
        allPassed: run.allPassed,
        initialFailureScore: run.totalFailureScore,
        currentFailureScore: run.totalFailureScore,
      }
    })
    .addNode('heal_step', async (state, ctx) => {
      const localized = await localizeFailures({
        cwd: state.input.cwd,
        checkResults: state.checkResults,
        targetFiles: [...state.modifiedFilesMap.values()].map((file) => file.file),
        expandFiles: state.expandFiles,
        allowEditTests: state.input.allowEditTests,
        signal: ctx.signal,
      })
      const resolveAllowedFile = await createScopedFileResolver(state.input.cwd, state.scopeFiles)
      const implFiles = []
      for (const file of localized.implFiles) {
        if (await resolveAllowedFile(file.resolvedPath)) implFiles.push(file)
      }
      const next = {
        healIteration: state.healIteration + 1,
        llmCalls: state.llmCalls + 1,
        failingAssertions: localized.failingAssertions,
        healImplFiles: implFiles,
        healTestFiles: localized.testContextFiles,
      }
      // Reuse the fix-loop prompt with the migration rule and the files allowed for healing.
      const projectedState: FixLoopState = {
        input: {
          cwd: state.input.cwd,
          commands: state.input.commands,
          goal: `Complete and verify migration rule without regressing tests: ${state.input.rule}`,
          allowEditTests: state.input.allowEditTests ?? false,
        },
        startedAtMs: state.startedAtMs,
        iteration: next.healIteration,
        maxIterations: state.maxHealIterations,
        fullCycles: state.healIteration,
        llmCalls: state.llmCalls,
        subagentUsage: state.subagentUsage,
        checkResults: state.checkResults,
        allPassed: false,
        currentFailureScore: state.currentFailureScore,
        initialFailureScore: state.initialFailureScore,
        failingAssertions: localized.failingAssertions,
        implFiles,
        testContextFiles: localized.testContextFiles,
        focusedQueue: [],
        initialSnapshots: state.initialSnapshots,
        modifiedFilesMap: state.modifiedFilesMap,
        attempts: state.healAttempts,
        observedFiles: [],
        unifiedDiff: '',
        report: '',
        verificationComplete: state.verificationComplete,
        passedFastChecks: [],
        expandFiles: state.expandFiles,
      }

      const attemptBase = {
        iteration: next.healIteration,
        errorsBefore: state.currentFailureScore,
        errorsAfter: state.currentFailureScore,
        editedFiles: [],
      }
      let proposal: LlmPatchProposal
      try {
        proposal = await generateFixPatch(projectedState, deps.llmClient, llmOptions(state, ctx.signal))
      } catch (error: unknown) {
        ctx.signal.throwIfAborted()
        const attempt: FixLoopAttempt = {
          ...attemptBase,
          status: 'llm-error',
          analysis: 'Heal patch generation failed.',
          note: error instanceof Error ? error.message : String(error),
        }
        return { ...next, healAttempts: [...state.healAttempts, attempt] }
      }

      const subagentUsage = addUsage(state.subagentUsage, proposal.usage)
      const applied = await applyProposedEdits({
        cwd: state.input.cwd,
        edits: proposal.edits,
        allowEditTests: state.input.allowEditTests ?? false,
        signal: ctx.signal,
        resolveAllowedFile,
        ...(deps.recordOriginal ? { recordOriginal: deps.recordOriginal } : {}),
      })
      if (applied.appliedCount === 0) {
        const attempt: FixLoopAttempt = {
          ...attemptBase,
          status: 'patch-error',
          analysis: proposal.analysis,
          note: applied.rejections.slice(0, 3).join(' / ') || '0 applicable heal edits',
        }
        return { ...next, subagentUsage, healAttempts: [...state.healAttempts, attempt] }
      }

      const editedFiles = applied.touchedFiles.map((file) => file.file)
      let keep = false
      try {
        const run = await verify(state, ctx.signal)
        ctx.signal.throwIfAborted()
        const improved = verificationImproved(run, state)
        const regressed = run.results.find((result, index) => state.checkResults[index]?.passed && !result.passed)
        const note = !run.complete
          ? 'Heal verification did not finish.'
          : regressed
            ? `Previously passing check failed: ${regressed.command}`
            : run.results.filter((result) => !result.passed).slice(0, 2)
              .map((result) => result.summaryLines[0] ?? `${result.command} (exit=${result.exitCode})`).join(' / ')
        const attempt: FixLoopAttempt = {
          ...attemptBase,
          status: improved ? (run.allPassed ? 'resolved' : 'progressed') : 'rolled-back',
          analysis: proposal.analysis,
          editedFiles,
          errorsAfter: run.complete ? run.totalFailureScore : state.currentFailureScore,
          ...(!improved && note ? { note } : {}),
        }
        ctx.record({ healIteration: next.healIteration, status: attempt.status, score: attempt.errorsAfter })
        if (!improved) {
          return {
            ...next,
            subagentUsage,
            expandFiles: [...new Set([...state.expandFiles, ...editedFiles])],
            healAttempts: [...state.healAttempts, attempt],
          }
        }

        const accepted = {
          ...next,
          subagentUsage,
          checkResults: run.results,
          verificationComplete: run.complete,
          allPassed: run.allPassed,
          currentFailureScore: run.totalFailureScore,
          failingAssertions: run.allPassed ? [] : localized.failingAssertions,
          expandFiles: [],
          initialSnapshots: mergeSnapshots(state.initialSnapshots, applied.roundSnapshots),
          modifiedFilesMap: mergeModified(state.modifiedFilesMap, applied.touchedFiles),
          healAttempts: [...state.healAttempts, attempt],
        }
        keep = true
        return accepted
      } finally {
        if (!keep) await restoreSnapshots(applied.roundSnapshots)
      }
    })
    .addNode('finalize', async (state, ctx) => {
      const residualState = async () => {
        const residual = await countMigrationResiduals({ ...state.input, signal: ctx.signal, deadlineAtMs: deadlineAt(state) - Math.min(1_000, finalizeReserveMs / 2) })
        ctx.signal.throwIfAborted()
        return {
          coverageIssues: [...new Set([...state.coverageIssues, ...residual.issues])],
          residualMatches: residual.count,
          residualFiles: residual.files,
          residualCheckComplete: Boolean(state.input.pattern) && residual.issues.length === 0,
        }
      }
      const beforeRollback = await residualState()
      const rolledBackAll = state.input.rollbackOnFailure === true && state.initialSnapshots.size > 0
        && !migrationResolved({ ...state, ...beforeRollback })
      if (rolledBackAll) await restoreSnapshots(state.initialSnapshots)

      const currentContents = new Map<string, string>()
      const modifiedFilesMap = new Map<string, AppliedFileRecord>()
      if (!rolledBackAll) {
        for (const [path, file] of state.modifiedFilesMap) {
          const current = await readFile(path, { encoding: 'utf8', signal: ctx.signal })
          if (current === state.initialSnapshots.get(path)) continue
          currentContents.set(path, current)
          modifiedFilesMap.set(path, file)
        }
      }
      const modified = [...modifiedFilesMap.values()]
      const unifiedDiff = await buildUnifiedDiffsForFiles(
        state.input.cwd,
        modified,
        state.initialSnapshots,
        async (path) => currentContents.get(path)!,
        ctx.signal,
      )

      const observedSet = state.input.observeFiles && modified.length > 0
        ? await state.input.observeFiles(modified.map((file) => file.resolvedPath))
        : new Set<string>()
      const observedFiles = modified
        .filter((file) => observedSet.has(file.file) || observedSet.has(file.resolvedPath))
        .map((file) => file.file)

      const residual = rolledBackAll
        ? await residualState()
        : beforeRollback
      const finalized = { ...residual, modifiedFilesMap, rolledBackAll, observedFiles, unifiedDiff }
      const { report, stats } = formatMigrateReport({ ...state, ...finalized }, { showStats: deps.config.showStats })
      ctx.record({ resolved: stats.resolved, modifiedFiles: stats.modifiedFiles, residualMatches: stats.residualMatches, rolledBackAll })
      return { ...finalized, report, stats }
    })
    .setEntryPoint('discover_targets')
    .addConditionalEdge('discover_targets', (state) => {
      if (state.batches.length === 0 || (state.input.rollbackOnFailure && state.coverageIssues.length > 0)) return 'finalize'
      return remainingMs(state) > verifyReserveMs ? 'migrate_batch' : 'verify_all'
    })
    .addConditionalEdge('migrate_batch', (state) => {
      if (state.nextBatchIdx >= state.batches.length || remainingMs(state) <= verifyReserveMs) return 'verify_all'
      const recent = state.batchAttempts.slice(-2)
      return recent.length === 2 && recent.every((attempt) => attempt.status === 'llm-error') ? 'verify_all' : 'migrate_batch'
    })
    .addConditionalEdge('verify_all', (state) => {
      if (!state.verificationComplete || state.allPassed || state.maxHealIterations <= 0) return 'finalize'
      return remainingMs(state) >= verifyReserveMs + 5_000 ? 'heal_step' : 'finalize'
    })
    .addConditionalEdge('heal_step', (state) => {
      if (state.allPassed || state.healIteration >= state.maxHealIterations || remainingMs(state) < verifyReserveMs + 5_000) return 'finalize'
      const recent = state.healAttempts.slice(-2)
      return recent.length === 2 && recent.every((attempt) => attempt.status !== 'progressed') ? 'finalize' : 'heal_step'
    })
    .addEdge('finalize', END)
    .compile()
}
