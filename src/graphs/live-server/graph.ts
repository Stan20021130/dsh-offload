import { readFile } from 'node:fs/promises'
import type { ResolvedOffloadConfig } from '../../config.js'
import { END, StateGraph, type CompiledGraph } from '../../engine/index.js'
import type { LlmTokenUsage, OffloadLlmClient } from '../../llm/client.js'
import { buildUnifiedDiffsForFiles } from '../fix-loop/checks.js'
import { applyProposedEdits, restoreSnapshots } from '../fix-loop/patch.js'
import type { AppliedFileRecord, FileSnapshot, FixLoopAttempt } from '../fix-loop/types.js'
import { createScopedFileResolver } from '../scoped-files.js'
import { formatLiveServerReport, liveServerResolved } from './formatter.js'
import { localizeLiveServerFiles } from './localize.js'
import { generateLiveServerPatch } from './prompts.js'
import { runLiveServerProbeCycle } from './server.js'
import type { LiveCycleResult, LiveServerState } from './types.js'

export interface LiveServerGraphDeps {
  readonly config: ResolvedOffloadConfig
  readonly llmClient?: OffloadLlmClient | (() => Promise<OffloadLlmClient>)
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
  for (const [p, raw] of round) {
    if (!next.has(p)) next.set(p, raw)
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

function cycleImproved(nextCycle: LiveCycleResult, prevCycle: LiveCycleResult | undefined): boolean {
  if (!nextCycle.stoppedCleanly || nextCycle.verificationError) return false
  if (nextCycle.allPassed) return true
  if (!prevCycle) return nextCycle.booted
  if (prevCycle.booted && !nextCycle.booted) return false
  if (prevCycle.probeResults.some((result, idx) => result.passed && !nextCycle.probeResults[idx]?.passed)) return false
  if (prevCycle.commandResults.some((result, idx) => result.passed && !nextCycle.commandResults[idx]?.passed)) return false
  return nextCycle.failedCount < prevCycle.failedCount
}

/**
 * Strictly sequential, transactional Live Server Verification & Self-Healing StateGraph:
 *   1. `initial_probe`  Boot the server, run the requested live checks, and verify teardown.
 *   2. `patch_and_reprobe` Localize from server stack traces & entry imports -> Flash(low) DIRECT EDIT ->
 *                          restart server -> re-probe -> lock if improved / roll back round if regressed.
 *   3. `finalize`       Optional atomic rollback, pure-TS LCS snapshot diff, DSH `fs/observed` sync, receipt.
 */
export function createLiveServerGraph(deps: LiveServerGraphDeps): CompiledGraph<LiveServerState> {
  const cfg = deps.config.liveServer
  const reserveMs = Math.min(25_000, Math.floor(cfg.timeoutMs / 4))
  const deadlineAt = (state: Readonly<LiveServerState>) => state.startedAtMs + cfg.timeoutMs
  const remainingMs = (state: Readonly<LiveServerState>) => deadlineAt(state) - performance.now()

  const runCycle = (state: Readonly<LiveServerState>, signal: AbortSignal) =>
    runLiveServerProbeCycle({
      cwd: state.input.cwd,
      startCommand: state.input.startCommand,
      services: state.input.services,
      setupCommands: state.input.setupCommands,
      probes: state.input.probes,
      commands: state.input.commands,
      commandTimeoutMs: state.input.commandTimeoutMs ?? deps.config.fixLoop.checkTimeoutMs,
      ...(state.input.port !== undefined ? { port: state.input.port } : {}),
      ...(state.input.readyPath !== undefined ? { readyPath: state.input.readyPath } : {}),
      ...(state.input.readyStatus !== undefined ? { readyStatus: state.input.readyStatus } : {}),
      readyTimeoutMs: Math.min(60_000, Math.max(1_000, state.input.readyTimeoutMs ?? cfg.readyTimeoutMs)),
      probeTimeoutMs: cfg.probeTimeoutMs,
      deadlineAtMs: deadlineAt(state) - reserveMs,
      signal,
    })

  return new StateGraph<LiveServerState>()
    .addNode('initial_probe', async (state, ctx) => {
      const cycle = await runCycle(state, ctx.signal)
      ctx.record({
        booted: cycle.booted,
        allPassed: cycle.allPassed,
        failedCount: cycle.failedCount,
        port: cycle.port,
        stoppedCleanly: cycle.stoppedCleanly,
      })
      return {
        lastCycle: cycle,
        allPassed: cycle.allPassed,
        initialFailureScore: cycle.failedCount,
        currentFailureScore: cycle.failedCount,
      }
    })
    .addNode('patch_and_reprobe', async (state, ctx) => {
      const nextIter = state.iteration + 1
      const cycle = state.lastCycle!
      const services = state.input.services ?? []
      const implFiles = await localizeLiveServerFiles({
        cwd: state.input.cwd,
        startCommand: [state.input.startCommand, ...services.map((service) => service.startCommand)].join('\n'),
        setupCommands: [...services.flatMap((service) => service.setupCommands ?? []), ...(state.input.setupCommands ?? [])],
        commands: state.input.commands,
        cycle,
        ...(state.input.targetFiles ? { targetFiles: state.input.targetFiles } : {}),
        expandFiles: state.expandFiles,
        allowEditTests: state.input.allowEditTests ?? false,
        signal: ctx.signal,
      })

      const nextBase = {
        iteration: nextIter,
        llmCalls: state.llmCalls,
        implFiles,
      }
      const attemptBase = {
        iteration: nextIter,
        errorsBefore: state.currentFailureScore,
        errorsAfter: state.currentFailureScore,
        editedFiles: [] as string[],
      }

      if (implFiles.length === 0) {
        const att: FixLoopAttempt = {
          ...attemptBase,
          status: 'patch-error',
          analysis: 'Could not localize any editable server source files from command or stack traces.',
          note: 'Provide `targetFiles` if the entry script is hidden behind a wrapper.',
        }
        return { ...nextBase, attempts: [...state.attempts, att] }
      }

      let proposal
      try {
        const client = typeof deps.llmClient === 'function' ? await deps.llmClient() : deps.llmClient
        const timeoutMs = Math.min(cfg.llmTimeoutMs, Math.floor(remainingMs(state) - reserveMs))
        if (!client) throw new Error('No repair model is configured.')
        if (timeoutMs < 1) throw new Error('Live verification budget elapsed before patch generation.')
        nextBase.llmCalls++
        proposal = await generateLiveServerPatch({ ...state, ...nextBase }, client, {
          timeoutMs,
          signal: ctx.signal,
        })
      } catch (err: unknown) {
        ctx.signal.throwIfAborted()
        const att: FixLoopAttempt = {
          ...attemptBase,
          status: 'llm-error',
          analysis: 'Live-server patch generation failed.',
          note: err instanceof Error ? err.message : String(err),
        }
        return { ...nextBase, attempts: [...state.attempts, att] }
      }

      const subagentUsage = addUsage(state.subagentUsage, proposal.usage)
      const resolveAllowedFile = state.input.commands?.length
        ? await createScopedFileResolver(state.input.cwd, implFiles.map((file) => file.resolvedPath))
        : undefined
      const applied = await applyProposedEdits({
        cwd: state.input.cwd,
        edits: proposal.edits,
        allowEditTests: state.input.allowEditTests ?? false,
        signal: ctx.signal,
        ...(resolveAllowedFile ? { resolveAllowedFile } : {}),
        ...(deps.recordOriginal ? { recordOriginal: deps.recordOriginal } : {}),
      })

      if (applied.appliedCount === 0) {
        const att: FixLoopAttempt = {
          ...attemptBase,
          status: 'patch-error',
          analysis: proposal.analysis,
          note: applied.rejections.slice(0, 3).join(' / ') || '0 edits matched verbatim',
        }
        return { ...nextBase, subagentUsage, attempts: [...state.attempts, att] }
      }

      const editedFiles = applied.touchedFiles.map((f) => f.file)
      let keep = false
      try {
        const reCycle = await runCycle(state, ctx.signal)
        ctx.signal.throwIfAborted()
        const improved = cycleImproved(reCycle, cycle)
        const failSummary = reCycle.bootError ?? reCycle.verificationError ?? [
          ...reCycle.probeResults.filter((r) => !r.passed).map((r) => `${r.name}: ${r.failures[0] ?? 'failed'}`),
          ...reCycle.commandResults.filter((r) => !r.passed).map((r) => `${r.command}: ${r.timedOut ? 'timed out' : `exit=${r.exitCode ?? 'unknown'}`}`),
        ].slice(0, 2).join(' / ')

        const att: FixLoopAttempt = {
          ...attemptBase,
          status: improved ? (reCycle.allPassed ? 'resolved' : 'progressed') : 'rolled-back',
          analysis: proposal.analysis,
          editedFiles,
          errorsAfter: reCycle.failedCount,
          ...(!improved && failSummary ? { note: failSummary } : {}),
        }
        ctx.record({ iteration: nextIter, status: att.status, failedCount: reCycle.failedCount, stoppedCleanly: reCycle.stoppedCleanly })

        if (!improved) {
          return {
            ...nextBase,
            subagentUsage,
            ...(!reCycle.stoppedCleanly ? { cleanupFailure: {
              port: reCycle.port, processesStopped: reCycle.processesStopped, portReleased: reCycle.portReleased,
              services: reCycle.services,
            } } : {}),
            expandFiles: [...new Set([...state.expandFiles, ...editedFiles])],
            attempts: [...state.attempts, att],
          }
        }

        keep = true
        return {
          ...nextBase,
          subagentUsage,
          lastCycle: reCycle,
          allPassed: reCycle.allPassed,
          currentFailureScore: reCycle.failedCount,
          expandFiles: [],
          initialSnapshots: mergeSnapshots(state.initialSnapshots, applied.roundSnapshots),
          modifiedFilesMap: mergeModified(state.modifiedFilesMap, applied.touchedFiles),
          attempts: [...state.attempts, att],
        }
      } finally {
        if (!keep) await restoreSnapshots(applied.roundSnapshots)
      }
    })
    .addNode('finalize', async (state, ctx) => {
      const rolledBackAll = state.input.rollbackOnFailure === true
        && state.initialSnapshots.size > 0
        && !liveServerResolved(state)
      if (rolledBackAll) {
        await restoreSnapshots(state.initialSnapshots)
      }

      const currentContents = new Map<string, string>()
      const modifiedFilesMap = new Map<string, AppliedFileRecord>()
      if (!rolledBackAll) {
        for (const [absPath, rec] of state.modifiedFilesMap) {
          const current = await readFile(absPath, { encoding: 'utf8', signal: ctx.signal })
          if (current === state.initialSnapshots.get(absPath)) continue
          currentContents.set(absPath, current)
          modifiedFilesMap.set(absPath, rec)
        }
      }

      const modified = [...modifiedFilesMap.values()]
      const unifiedDiff = await buildUnifiedDiffsForFiles(
        state.input.cwd,
        modified,
        state.initialSnapshots,
        async (absPath) => currentContents.get(absPath)!,
        ctx.signal,
      )

      const observedSet = state.input.observeFiles && modified.length > 0
        ? await state.input.observeFiles(modified.map((f) => f.resolvedPath))
        : new Set<string>()
      const observedFiles = modified
        .filter((f) => observedSet.has(f.file) || observedSet.has(f.resolvedPath))
        .map((f) => f.file)

      const finalized = { modifiedFilesMap, rolledBackAll, observedFiles, unifiedDiff }
      const { report, stats } = formatLiveServerReport({ ...state, ...finalized }, { showStats: deps.config.showStats })
      ctx.record({ resolved: stats.resolved, modifiedFiles: stats.modifiedFiles, rolledBackAll })
      return { ...finalized, report, stats }
    })
    .setEntryPoint('initial_probe')
    .addConditionalEdge('initial_probe', (state) => {
      if (state.allPassed || !state.lastCycle?.stoppedCleanly || state.maxIterations <= 0 || remainingMs(state) <= reserveMs) return 'finalize'
      return 'patch_and_reprobe'
    })
    .addConditionalEdge('patch_and_reprobe', (state) => {
      if (state.allPassed || state.cleanupFailure || state.iteration >= state.maxIterations || remainingMs(state) <= reserveMs) return 'finalize'
      const recent = state.attempts.slice(-2)
      if (recent.length === 2 && recent.every((a) => a.status !== 'progressed')) return 'finalize'
      return 'patch_and_reprobe'
    })
    .addEdge('finalize', END)
    .compile()
}
