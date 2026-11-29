import type { CheckCommandResult, FixLoopState, FixLoopStats } from './types.js'

function appendCheck(lines: string[], command: string, result?: CheckCommandResult): void {
  if (!result || result.pending) {
    lines.push(`- PENDING \`${command}\``)
    return
  }
  const status = result.passed ? 'PASS' : result.timedOut ? 'TIMEOUT' : 'FAIL'
  const exit = result.exitCode ?? result.signalName ?? 'unavailable'
  lines.push(`- ${status} \`${command}\` (${result.observation ?? `exit=${exit}`}, ${(result.durationMs / 1000).toFixed(1)}s)`)
  for (const summary of result.summaryLines) lines.push(`    ${summary}`)
}

/**
 * Format a self-contained, DSH-native handoff report that the main agent can trust
 * and act on immediately as if it had performed the fixes itself:
 * - Lists every modified file with root-cause reason + `[observed: synced with session]`
 * - Includes the exact unified diff (eliminating `git diff` and `read` re-checks)
 * - Includes exact verification command receipts with real exit codes & summary lines
 *   (eliminating redundant test/tsc re-runs)
 */
export function formatFixLoopReport(
  state: Readonly<FixLoopState>,
  options: { readonly showStats: boolean; readonly title?: string },
): { readonly report: string; readonly stats: FixLoopStats } {
  const title = options.title ?? 'Offload Fix Loop'
  const durationMs = Math.round(performance.now() - state.startedAtMs)
  const modified = [...state.modifiedFilesMap.values()]
  const observedSet = new Set(state.observedFiles)
  const totalChecks = state.input.commands.length
  const reusedCachedFailures = state.reusedCachedFailures ?? 0
  const focusedChecks = state.focusedCheckResults ?? []
  const passedChecks = focusedChecks.length ? 0 : state.checkResults.filter((r) => r.passed).length

  const lines: string[] = []

  if (state.input.mode === 'verify') {
    const status = state.allPassed ? 'VERIFIED' : state.stopReason ? 'VERIFICATION INCOMPLETE' : 'VERIFICATION FAILED'
    lines.push(`[${title}] ${status} — ${passedChecks}/${totalChecks} checks passed (${(durationMs / 1000).toFixed(1)}s)`)
  } else if (state.allPassed && state.iteration === 0) {
    lines.push(`[${title}] ALREADY PASSING — All verification checks passed (${passedChecks}/${totalChecks} checks, 0 edits needed)`)
  } else if (state.allPassed) {
    lines.push(
      `[${title}] RESOLVED — All verification checks passed (${passedChecks}/${totalChecks} checks, ${state.iteration} iteration${state.iteration === 1 ? '' : 's'}, ${(durationMs / 1000).toFixed(1)}s)`,
    )
  } else {
    const status = state.input.mode === 'change'
      ? 'No proposed change passed full verification.'
      : focusedChecks.length
        ? `${focusedChecks.length} focused checks passed. Full verification pending.`
        : `${passedChecks}/${totalChecks} requested checks passed after ${state.iteration} iteration(s).`
    lines.push(`[${title}] PARTIAL / UNRESOLVED — ${status}`)
  }
  if (!state.allPassed && state.stopReason === 'budget') lines.push('Stopped at the work deadline to finish the handoff.')
  if (!state.allPassed && state.stopReason === 'incomplete-verification') lines.push('Stopped after verification was interrupted.')
  if (reusedCachedFailures > 0) {
    lines.push(`Initial diagnosis reused ${reusedCachedFailures} failed shell check result(s).`)
  }

  lines.push('')
  lines.push(state.allPassed ? 'Verification Receipt (scope is the commands listed below)'
    : state.input.mode === 'change' ? 'Baseline Verification' : 'Requested Verification')
  for (const [index, command] of state.input.commands.entries()) {
    appendCheck(lines, command, focusedChecks.length ? undefined : state.checkResults[index])
  }
  if (focusedChecks.length) {
    lines.push('', 'Focused verification when each retained patch was applied')
    for (const result of focusedChecks) appendCheck(lines, result.command, result)
  }
  if (state.incompleteChecks?.length) {
    lines.push('', 'Interrupted verification attempt')
    for (const result of state.incompleteChecks) appendCheck(lines, result.command, result)
  }
  if (!state.allPassed && state.rejectedChecks?.length) {
    lines.push('', 'Verification of rolled-back changes')
    for (const result of state.rejectedChecks) appendCheck(lines, result.command, result)
  }

  if (modified.length > 0) {
    lines.push('')
    lines.push('Root Causes & Fixes Applied:')
    const missingReasons = new Set<string>()
    let observedCount = 0
    for (const [idx, rec] of modified.entries()) {
      const observed = observedSet.has(rec.file) || observedSet.has(rec.resolvedPath)
      if (observed) observedCount += 1
      if (rec.reasons.length === 0) missingReasons.add(rec.file)
      const obsTag = observed
        ? rec.deleted ? ' [observed: absent]' : ' [observed: synced at latest version]'
        : ' [observation unavailable]'
      const reasonText = rec.reasons.length > 0 ? rec.reasons.join(' / ') : 'Root cause pending'
      lines.push(`${idx + 1}. \`${rec.file}\`${rec.deleted ? ' [deleted]' : ''}${obsTag} — ${reasonText}`)
    }
    for (const attempt of state.attempts) {
      if ((attempt.status === 'resolved' || attempt.status === 'progressed')
        && attempt.analysis.trim() && attempt.editedFiles.some((file) => missingReasons.has(file))) {
        lines.push(`Round ${attempt.iteration} analysis: ${attempt.analysis.trim()}`)
      }
    }
    lines.push(`DSH file observations: ${observedCount}/${modified.length} synchronized.`)
    if (state.input.allowEditTests !== true) {
      lines.push('Test file edits: 0 (allowEditTests=false).')
    }
  } else if (state.attempts.length > 0) {
    lines.push('')
    lines.push('No net file modifications remained (regressing/failed attempts were cleanly rolled back).')
  }

  if (state.diffError) {
    lines.push('', `Snapshot diff unavailable: ${state.diffError}`)
  } else if (state.unifiedDiff.length > 0) {
    lines.push('')
    lines.push('Applied Changes (complete snapshot unified diff):')
    lines.push('```diff')
    lines.push(state.unifiedDiff)
    lines.push('```')
  }

  if (!state.allPassed) {
    if (state.failingAssertions.length > 0 && focusedChecks.length === 0) {
      lines.push('')
      lines.push('Diagnostics from the last localization:')
      for (const [idx, a] of state.failingAssertions.slice(0, 8).entries()) {
        const loc = a.file ? `${a.file}${a.line ? `:${a.line}` : ''} — ` : ''
        lines.push(`${idx + 1}. ${loc}${a.message.slice(0, 220)}`)
      }
    }
    if (state.attempts.length > 0) {
      lines.push('')
      lines.push('Attempt Trace:')
      for (const att of state.attempts) {
        lines.push(
          `- Iter ${att.iteration} [${att.status}]: score ${att.errorsBefore} -> ${att.errorsAfter}${att.note ? ` (${att.note})` : ''}`,
        )
      }
    }
  }

  if (options.showStats) {
    const u = state.subagentUsage
    const subTotal = u.inputTokens + u.cacheReadTokens + u.outputTokens
    const tokenPart = subTotal > 0
      ? ` | subagentTokens=${subTotal} (in=${u.inputTokens}, cache=${u.cacheReadTokens}, out=${u.outputTokens}, reason=${u.reasoningTokens})`
      : ''
    lines.push('')
    lines.push(
      `${title} Stats: resolved=${state.allPassed} | iterations=${state.iteration} | llmCalls=${state.llmCalls} | filesModified=${modified.length} | failures ${state.initialFailureScore}->${state.currentFailureScore} | ${durationMs}ms${tokenPart}`,
    )
  }

  const report = lines.join('\n')
  const stats: FixLoopStats = {
    resolved: state.allPassed,
    iterations: state.iteration,
    llmCalls: state.llmCalls,
    reusedCachedFailures,
    modifiedFiles: modified.length,
    initialFailureScore: state.initialFailureScore,
    finalFailureScore: state.currentFailureScore,
    durationMs,
    subagentUsage: state.subagentUsage,
  }
  return { report, stats }
}
