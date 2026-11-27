import type { FixLoopState, FixLoopStats } from './types.js'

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
  options: { readonly showStats: boolean },
): { readonly report: string; readonly stats: FixLoopStats } {
  const durationMs = Math.round(performance.now() - state.startedAtMs)
  const modified = [...state.modifiedFilesMap.values()]
  const observedSet = new Set(state.observedFiles)
  const totalChecks = state.checkResults.length
  const passedChecks = state.checkResults.filter((r) => r.passed).length

  const lines: string[] = []

  if (state.allPassed && state.iteration === 0) {
    lines.push(`[Offload Fix Loop] ALREADY PASSING — All verification checks passed (${passedChecks}/${totalChecks} checks, 0 edits needed)`)
  } else if (state.allPassed) {
    lines.push(
      `[Offload Fix Loop] RESOLVED — All verification checks passed (${passedChecks}/${totalChecks} checks, ${state.iteration} iteration${state.iteration === 1 ? '' : 's'}, ${(durationMs / 1000).toFixed(1)}s)`,
    )
  } else {
    lines.push(
      `[Offload Fix Loop] PARTIAL / UNRESOLVED — ${passedChecks}/${totalChecks} checks passed after ${state.iteration} iteration(s) (failure score: ${state.initialFailureScore} -> ${state.currentFailureScore})`,
    )
  }

  if (modified.length > 0) {
    lines.push('')
    lines.push('Root Causes & Fixes Applied:')
    for (const [idx, rec] of modified.entries()) {
      const obsTag = observedSet.has(rec.file) || observedSet.has(rec.resolvedPath)
        ? ' [observed: synced at latest version]'
        : ''
      const reasonText = rec.reasons.length > 0 ? rec.reasons.join('; ') : `${rec.editsApplied} targeted edit(s)`
      lines.push(`${idx + 1}. \`${rec.file}\`${obsTag} — ${reasonText}`)
    }
    const analyses = state.attempts
      .filter((a) => (a.status === 'resolved' || a.status === 'progressed') && a.analysis.trim().length > 0)
      .map((a) => a.analysis.trim())
    if (analyses.length > 0 && modified.every((m) => m.reasons.length === 0)) {
      lines.push(`Summary: ${analyses[analyses.length - 1]}`)
    }
    if (state.input.allowEditTests !== true) {
      lines.push(
        `Guardrails: allowEditTests=false — 0 test files modified (only the ${modified.length} implementation file${modified.length === 1 ? '' : 's'} listed above were touched).`,
      )
    }
  } else if (state.attempts.length > 0) {
    lines.push('')
    lines.push('No net file modifications remained (regressing/failed attempts were cleanly rolled back).')
  }

  if (state.unifiedDiff.trim().length > 0) {
    lines.push('')
    lines.push(
      observedSet.size > 0
        ? 'Applied Changes (exact unified diff — all modified files are already observed at their latest version; you do NOT need to call `read` or `git diff` unless making further edits):'
        : 'Applied Changes (exact unified diff):',
    )
    lines.push('```diff')
    lines.push(state.unifiedDiff)
    lines.push('```')
  }

  lines.push('')
  lines.push(
    state.allPassed
      ? 'Verification Receipt (all commands ran sequentially and exited 0 — no need to re-run them):'
      : 'Final Verification Status:',
  )
  for (const r of state.checkResults) {
    const status = r.passed ? 'PASS' : `FAIL (exit=${r.exitCode ?? (r.timedOut ? 'timeout' : 'err')})`
    lines.push(`- ${status} \`${r.command}\` (${(r.durationMs / 1000).toFixed(1)}s)`)
    for (const sl of r.summaryLines) {
      lines.push(`    ${sl}`)
    }
  }

  if (!state.allPassed) {
    if (state.failingAssertions.length > 0) {
      lines.push('')
      lines.push('Remaining Failures:')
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
      `Offload Fix Loop Stats: resolved=${state.allPassed} | iterations=${state.iteration} | llmCalls=${state.llmCalls} | filesModified=${modified.length} | failures ${state.initialFailureScore}->${state.currentFailureScore} | ${durationMs}ms${tokenPart}`,
    )
  }

  const report = lines.join('\n')
  const stats: FixLoopStats = {
    resolved: state.allPassed,
    iterations: state.iteration,
    llmCalls: state.llmCalls,
    modifiedFiles: modified.length,
    initialFailureScore: state.initialFailureScore,
    finalFailureScore: state.currentFailureScore,
    durationMs,
    subagentUsage: state.subagentUsage,
  }
  return { report, stats }
}
