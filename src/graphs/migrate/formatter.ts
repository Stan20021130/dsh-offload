import type { MigrateBatchAttempt, MigrateState, MigrateStats } from './types.js'

function batchHasErrors(batch: MigrateBatchAttempt): boolean {
  return batch.status === 'llm-error' || batch.status === 'patch-error' || (batch.rejectedEdits ?? 0) > 0
}

export function migrationResolved(state: Readonly<MigrateState>): boolean {
  const patternVerified = Boolean(state.input.pattern) && state.residualCheckComplete && state.residualMatches === 0
  return !state.rolledBackAll && state.discoveredFiles.length > 0
    && state.coverageIssues.length === 0
    && state.nextBatchIdx === state.batches.length
    && state.batchAttempts.length === state.batches.length
    && (patternVerified || !state.batchAttempts.some(batchHasErrors))
    && state.input.commands.length > 0
    && state.verificationComplete && state.allPassed
    && (!state.input.pattern || patternVerified)
}

/** Report the verification receipt, migration coverage, file versions and snapshot diff. */
export function formatMigrateReport(
  state: Readonly<MigrateState>,
  options: { readonly showStats: boolean },
): { readonly report: string; readonly stats: MigrateStats } {
  const durationMs = Math.round(performance.now() - state.startedAtMs)
  const elapsed = `${(durationMs / 1000).toFixed(1)}s`
  const resolved = migrationResolved(state)
  const modified = [...state.modifiedFilesMap.values()]
  const observedSet = new Set(state.observedFiles)
  const observed = modified.filter((file) => observedSet.has(file.file) || observedSet.has(file.resolvedPath))
  const totalChecks = state.input.commands.length
  const passedChecks = state.checkResults.filter((r) => r.passed).length
  const lines: string[] = []

  if (state.rolledBackAll) {
    lines.push(`[Offload Refactor Migrate] ROLLED BACK — Migration acceptance failed and all file edits were restored (${elapsed})`)
  } else if (resolved) {
    lines.push(
      `[Offload Refactor Migrate] RESOLVED — Migrated ${modified.length} file(s) across ${state.batches.length} batch(es) and verified (${passedChecks}/${totalChecks} checks passed, ${state.healIteration} heal round(s), ${elapsed})`,
    )
  } else if (state.discoveredFiles.length === 0 && state.coverageIssues.length === 0
    && (!state.input.pattern || (state.residualCheckComplete && state.residualMatches === 0))) {
    lines.push(`[Offload Refactor Migrate] NO TARGETS FOUND — 0 files matched the migration criteria (${elapsed})`)
  } else {
    lines.push(
      `[Offload Refactor Migrate] PARTIAL / UNRESOLVED — ${modified.length} file(s) modified, ${passedChecks}/${totalChecks} checks passed (${elapsed})`,
    )
  }

  if (state.checkResults.length > 0 || state.batches.length > 0) {
    lines.push('')
    lines.push(state.rolledBackAll
      ? 'Verification Results Before Rollback'
      : state.verificationComplete && state.allPassed ? 'Verification Receipt (all listed commands exited 0)' : 'Verification Status')
    for (const [index, command] of state.input.commands.entries()) {
      const r = state.checkResults[index]
      if (!r) {
        lines.push(`- PENDING \`${command}\``)
        continue
      }
      const status = r.passed ? 'PASS (exit=0)' : `FAIL (exit=${r.exitCode ?? (r.timedOut ? 'timeout' : 'err')})`
      lines.push(`- ${status} \`${r.command}\` (${(r.durationMs / 1000).toFixed(1)}s)`)
      for (const sl of r.summaryLines) lines.push(`    ${sl}`)
    }
  }

  if (modified.length > 0) {
    lines.push('', `Migrated Files (${observed.length}/${modified.length} CAS observations confirmed)`)
    for (const [idx, rec] of modified.entries()) {
      const obsTag = observed.includes(rec)
        ? ' [observed: synced at latest version]'
        : ' [CAS observation unconfirmed]'
      const reasonText = rec.reasons.length > 0 ? rec.reasons.join(' / ') : `${rec.editsApplied} edit(s)`
      lines.push(`${idx + 1}. \`${rec.file}\`${obsTag} — ${reasonText}`)
    }
    if (state.input.allowEditTests !== true) lines.push('Test file edits were disabled for this run.')
  }

  if (state.input.pattern) {
    lines.push('')
    const label = `Residual Pattern Check (\`${state.input.pattern}\`)`
    if (!state.residualCheckComplete) {
      lines.push(`${label} — Incomplete scan. ${state.residualMatches > 0 ? `At least ${state.residualMatches} match(es) found.` : 'Residual count unknown.'}`)
    } else if (state.residualMatches === 0) {
      lines.push(`${label} — 0 matches remaining in the migration scope.`)
    } else {
      lines.push(`${label} — ${state.residualMatches} match(es) remaining in [${state.residualFiles.slice(0, 6).join(', ')}].`)
    }
  }

  if (state.unifiedDiff.trim().length > 0) {
    lines.push(
      '',
      observed.length === modified.length
        ? 'Applied Changes (exact snapshot unified diff — all modified files are already observed at their latest version)'
        : 'Applied Changes (exact snapshot unified diff)',
      '```diff',
      state.unifiedDiff,
      '```',
    )
  }

  if (!resolved) {
    if (state.nextBatchIdx < state.batches.length || state.coverageIssues.length > 0) {
      lines.push('', `Migration Coverage (${state.nextBatchIdx}/${state.batches.length} batches attempted)`)
      for (const issue of state.coverageIssues.slice(0, 6)) lines.push(`- ${issue}`)
      if (state.coverageIssues.length > 6) lines.push(`- ${state.coverageIssues.length - 6} more issue(s).`)
    }
    const failedBatches = state.batchAttempts.filter(batchHasErrors)
    if (failedBatches.length > 0) {
      lines.push('', 'Batch Warnings')
      for (const b of failedBatches) lines.push(`- Batch ${b.batchIndex} [${b.status}]${b.rejectedEdits ? ` (${b.rejectedEdits} rejected edits)` : ''} — ${b.note ?? b.analysis}`)
    }
    const failedHeals = state.healAttempts.filter((attempt) => attempt.note !== undefined)
    if (failedHeals.length > 0) {
      lines.push('', 'Heal Warnings')
      for (const heal of failedHeals) lines.push(`- Round ${heal.iteration} [${heal.status}] — ${heal.note}`)
    }
    if (state.failingAssertions.length > 0) {
      lines.push('', state.rolledBackAll ? 'Failures Before Rollback' : 'Remaining Failures')
      for (const [idx, a] of state.failingAssertions.slice(0, 8).entries()) {
        const loc = a.file ? `${a.file}${a.line ? `:${a.line}` : ''} — ` : ''
        lines.push(`${idx + 1}. ${loc}${a.message.slice(0, 220)}`)
      }
    }
  }

  const stats: MigrateStats = {
    resolved,
    discoveredFiles: state.discoveredFiles.length,
    batchesPlanned: state.batches.length,
    batchesCompleted: state.batchAttempts.length,
    healIterations: state.healIteration,
    llmCalls: state.llmCalls,
    modifiedFiles: modified.length,
    residualMatches: state.residualMatches,
    residualCheckComplete: state.residualCheckComplete,
    rolledBackAll: state.rolledBackAll,
    durationMs,
    subagentUsage: state.subagentUsage,
  }

  if (options.showStats) {
    const u = state.subagentUsage
    const subTotal = u.inputTokens + u.cacheReadTokens + u.outputTokens
    const tokenPart = subTotal > 0
      ? ` | subagentTokens=${subTotal} (in=${u.inputTokens}, cache=${u.cacheReadTokens}, out=${u.outputTokens}, reason=${u.reasoningTokens})`
      : ''
    const residual = state.input.pattern ? (stats.residualCheckComplete ? stats.residualMatches : 'unknown') : 'not requested'
    lines.push(
      '',
      `Offload Migrate Stats: resolved=${stats.resolved} | batches=${stats.batchesCompleted}/${stats.batchesPlanned} | heal=${stats.healIterations} | llmCalls=${stats.llmCalls} | filesModified=${stats.modifiedFiles} | residual=${residual} | ${durationMs}ms${tokenPart}`,
    )
  }

  return { report: lines.join('\n'), stats }
}
