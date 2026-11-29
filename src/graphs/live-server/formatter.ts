import type { LiveServerState, LiveServerStats } from './types.js'

function serviceLines(services: NonNullable<LiveServerState['lastCycle']>['services']): string[] {
  return (services ?? []).map((service) => `- ${service.name} on 127.0.0.1:${service.port}: ${service.ready ? 'ready' : service.started ? 'failed readiness' : 'not started'}, process ${service.processStopped ? 'stopped' : 'stop unconfirmed'}, port ${service.portReleased ? 'released (bind verified)' : 'release unconfirmed'}.`)
}

export function liveServerResolved(state: Readonly<LiveServerState>): boolean {
  return !state.rolledBackAll
    && state.allPassed
    && Boolean(state.lastCycle?.booted)
    && Boolean(state.lastCycle?.allPassed)
    && Boolean(state.lastCycle?.stoppedCleanly)
    && !state.cleanupFailure
    && (state.lastCycle?.probeResults.length ?? 0) === state.input.probes.length
    && (state.lastCycle?.commandResults.length ?? 0) === (state.input.commands?.length ?? 0)
}

/** Format receipt-first handoff report for `offload_live_server_verify`. */
export function formatLiveServerReport(
  state: Readonly<LiveServerState>,
  options: { readonly showStats: boolean },
): { readonly report: string; readonly stats: LiveServerStats } {
  const durationMs = Math.round(performance.now() - state.startedAtMs)
  const elapsed = `${(durationMs / 1000).toFixed(1)}s`
  const resolved = liveServerResolved(state)
  const cycle = state.lastCycle
  const probesTotal = state.input.probes.length
  const probesPassed = cycle?.probeResults.filter((r) => r.passed).length ?? 0
  const commands = state.input.commands ?? []
  const commandsTotal = commands.length
  const commandsPassed = cycle?.commandResults.filter((r) => r.passed).length ?? 0
  const checks = [
    ...(probesTotal ? [`${probesPassed}/${probesTotal} live HTTP probes`] : []),
    ...(commandsTotal ? [`${commandsPassed}/${commandsTotal} project checks`] : []),
  ].join(' and ')
  const modified = [...state.modifiedFilesMap.values()]
  const observedSet = new Set(state.observedFiles)
  const observedCount = modified.filter((f) => observedSet.has(f.file) || observedSet.has(f.resolvedPath)).length
  const cleanup = state.cleanupFailure ?? cycle
  const processesStopped = cleanup?.processesStopped ?? false
  const portReleased = cleanup?.portReleased ?? false
  const stoppedCleanly = processesStopped && portReleased
  const lines: string[] = []

  if (state.rolledBackAll) {
    lines.push(`[Offload Live Server Verify] ROLLED BACK — ${checks} passed before all file edits were restored (${elapsed})`)
  } else if (resolved && modified.length === 0) {
    lines.push(`[Offload Live Server Verify] ALREADY PASSING — ${checks} passed in ${elapsed}`)
  } else if (resolved) {
    lines.push(
      `[Offload Live Server Verify] RESOLVED — Fixed ${modified.length} file(s) and passed ${checks} after ${state.iteration} round(s) (${elapsed})`,
    )
  } else {
    lines.push(
      `[Offload Live Server Verify] UNRESOLVED — ${checks} passed after ${state.iteration} round(s) (${elapsed})`,
    )
  }

  if (cycle) {
    lines.push('')
    const mainPortReleased = cycle.services?.find((service) => service.name === 'main')?.portReleased ?? cycle.portReleased
    lines.push(
      `Server \`${state.input.startCommand}\` on 127.0.0.1:${cycle.port} ${cycle.booted ? `booted in ${cycle.bootDurationMs}ms` : `failed to boot (${cycle.bootError ?? 'unknown error'})`}.`,
      `Managed processes ${cycle.processesStopped ? 'stopped' : 'stop unconfirmed'}. Port ${cycle.port} ${mainPortReleased ? 'released (bind verified)' : 'release unconfirmed'}.`
        + (cycle.stoppedCleanly ? ' Lifecycle stopped cleanly.' : ''),
    )
    if ((cycle.services?.length ?? 0) > 1) lines.push('', 'Managed services', ...serviceLines(cycle.services))
    if (cycle.setupResults?.length) {
      lines.push('', 'Setup commands')
      for (const result of cycle.setupResults) {
        const exit = result.timedOut ? 'timed out' : `exit=${result.exitCode ?? 'unknown'}`
        lines.push(`- ${result.passed ? 'PASS' : 'FAIL'} \`${result.command}\` (${exit}, ${result.durationMs}ms)`)
      }
    }
    if (cycle.verificationError) lines.push(cycle.verificationError)
    if (state.cleanupFailure) {
      lines.push(`Rejected retry on port ${state.cleanupFailure.port}. Managed processes ${processesStopped ? 'stopped' : 'stop unconfirmed'}. Port release ${portReleased ? 'verified' : 'unconfirmed'}.`)
      if ((state.cleanupFailure.services?.length ?? 0) > 1) lines.push(...serviceLines(state.cleanupFailure.services))
    }
    if (probesTotal) {
      lines.push('', 'Live HTTP probes')
      for (const [index, spec] of state.input.probes.entries()) {
        const r = cycle.probeResults[index]
        if (!r) {
          lines.push(`- PENDING ${spec.name || `${spec.method ?? 'GET'} ${spec.path}`}`)
          continue
        }
        const detail = r.passed ? `HTTP ${r.status ?? '?'} (${r.durationMs}ms)` : `HTTP ${r.status ?? 'ERR'} — ${r.failures.join(' / ')}`
        lines.push(`- ${r.passed ? 'PASS' : 'FAIL'} ${r.name} (${detail})`)
      }
    }
    if (commandsTotal) {
      lines.push('', 'Project checks')
      for (const [index, command] of commands.entries()) {
        const r = cycle.commandResults[index]
        if (!r) {
          lines.push(`- PENDING \`${command}\``)
          continue
        }
        const exit = r.timedOut ? 'timed out' : r.signalName === 'ABORTED' ? 'interrupted' : `exit=${r.exitCode ?? 'unknown'}`
        lines.push(`- ${r.passed ? 'PASS' : 'FAIL'} \`${r.command}\` (${exit}, ${r.durationMs}ms)`)
        for (const summary of r.summaryLines.slice(0, 3)) lines.push(`  ${summary}`)
        if (!r.passed && r.summaryLines.length === 0 && r.rawOutput) {
          lines.push('  ```text', r.rawOutput.slice(-900), '  ```')
        }
      }
    }
    if (!cycle.booted && cycle.serverLogsTail) {
      lines.push('')
      lines.push('Server Startup Error Logs:')
      lines.push('```text')
      lines.push(cycle.serverLogsTail.slice(-1_200))
      lines.push('```')
    }
  }

  const lastAttempt = state.attempts.at(-1)
  if (!resolved && lastAttempt) {
    lines.push('', `Last repair round ${lastAttempt.iteration} (${lastAttempt.status}) — ${lastAttempt.note ?? lastAttempt.analysis}`)
  }

  if (modified.length > 0) {
    lines.push('', `Fixed Files (${observedCount}/${modified.length} CAS observations confirmed):`)
    for (const [idx, rec] of modified.entries()) {
      const obsTag = observedSet.has(rec.file) || observedSet.has(rec.resolvedPath)
        ? ' [observed: synced at latest version]'
        : ' [CAS observation unconfirmed]'
      const reasonText = rec.reasons.length > 0 ? rec.reasons.join('; ') : `${rec.editsApplied} edit(s)`
      lines.push(`${idx + 1}. \`${rec.file}\`${obsTag} — ${reasonText}`)
    }
    if (state.input.allowEditTests !== true) {
      lines.push('Guardrails: allowEditTests=false — 0 test files modified.')
    }
  }

  if (state.unifiedDiff.trim().length > 0) {
    lines.push(
      '',
      observedCount === modified.length
        ? 'Applied Changes (exact snapshot unified diff — all modified files are already observed at their latest version):'
        : 'Applied Changes (exact snapshot unified diff):',
      '```diff',
      state.unifiedDiff,
      '```',
    )
  }

  const stats: LiveServerStats = {
    resolved,
    iterations: state.iteration,
    llmCalls: state.llmCalls,
    probesTotal,
    probesPassed,
    commandsTotal,
    commandsPassed,
    modifiedFiles: modified.length,
    rolledBackAll: state.rolledBackAll,
    processesStopped,
    portReleased,
    stoppedCleanly,
    durationMs,
    subagentUsage: state.subagentUsage,
  }

  if (options.showStats) {
    const u = state.subagentUsage
    const subTotal = u.inputTokens + u.cacheReadTokens + u.outputTokens
    const tokenPart = subTotal > 0
      ? ` | subagentTokens=${subTotal} (in=${u.inputTokens}, cache=${u.cacheReadTokens}, out=${u.outputTokens}, reason=${u.reasoningTokens})`
      : ''
    lines.push('')
    lines.push(
      `Offload Live Server Stats: resolved=${stats.resolved} | rounds=${stats.iterations} | llmCalls=${stats.llmCalls} | probes=${stats.probesPassed}/${stats.probesTotal} | commands=${stats.commandsPassed}/${stats.commandsTotal} | filesModified=${stats.modifiedFiles} | stoppedCleanly=${stats.stoppedCleanly} | ${durationMs}ms${tokenPart}`,
    )
  }

  return { report: lines.join('\n'), stats }
}
