import { readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import type { OffloadLlmClient } from '../../llm/client.js'
import { isTestFilePath } from './localize.js'
import type { FixLoopState, LlmPatchProposal, ProposedEdit } from './types.js'

const MAX_PROMPT_CHARS = 80_000

const FIX_PATCH_SYSTEM_PROMPT = `You are a surgical code-fixing engineer running inside an automated diagnose-patch-verify state machine.
You are given:
1. Exact failing verification command(s) and assertion/compiler errors across the codebase
2. Focused read-only excerpts of failing tests showing exact expected behavior
3. Verbatim source windows or full text of the implicated implementation files
4. History of any prior patch attempts (never repeat a rolled-back or failed edit)

Your job: map each failing assertion directly to its root cause in the provided implementation files and return ONLY ONE valid JSON object with exact literal search-and-replace edits:
{
  "analysis": "1-3 concise sentences explaining every root cause you found",
  "edits": [
    {
      "file": "relative/path/to/impl.ts",
      "old_string": "exact verbatim text copied from the implementation file (include 1-2 surrounding lines so it matches uniquely)",
      "new_string": "exact replacement text preserving original indentation",
      "reason": "short 1-line explanation of this fix"
    }
  ]
}

STRICT RULES:
- Keep internal reasoning brief and surgical: inspect ONLY the lines implicated by the failing assertions, do not over-analyze unrelated passing code.
- Fix root causes ONLY in implementation files; NEVER edit test files unless explicitly allowed.
- Every \`old_string\` MUST match the provided implementation file BYTE-FOR-BYTE (exact indentation, quotes, and newlines) and appear uniquely.
- Fix ALL independent root causes visible in the provided files in ONE batch of edits whenever possible so verification passes in minimum iterations.
- Return ONLY the raw JSON object — no markdown fences, no prose outside the JSON.`

/** Build a clean, O(1) fixed-window prompt containing ONLY current state (never accumulating stale logs!). */
export function buildFixPatchPrompt(state: Readonly<FixLoopState>): string {
  const parts: string[] = []
  let chars = 0
  const append = (part: string): void => {
    const size = part.length + (parts.length > 0 ? 1 : 0)
    if (chars + size > MAX_PROMPT_CHARS) return
    chars += size
    parts.push(part)
  }
  append(`Iteration: ${state.iteration} of ${state.activeModule ? Math.max(state.maxIterations, state.llmCalls + state.focusedQueue.length) : state.maxIterations}`)
  if (state.activeModule) {
    const remaining = Math.max(0, state.focusedQueue.length - 1)
    append(
      `Focused Module Mode: Fix ONLY the single failing module "${state.activeModule.id}" below (${remaining} other module(s) queued next). Keep reasoning brief and surgical.`,
    )
  }
  if (state.input.goal) {
    append(`Goal: ${state.input.goal.slice(0, 6_000)}${state.input.goal.length > 6_000 ? ' [additional goal text omitted]' : ''}`)
  }
  append(`Allow editing test files: ${state.input.allowEditTests === true ? 'YES' : 'NO (strictly forbidden)'}`)
  if (state.modifiedFilesMap.size > 0) {
    const retainedFiles = [...state.modifiedFilesMap.values()].map((file) => file.file).join(', ')
    append(`Earlier rounds kept changes in: ${retainedFiles.slice(0, 600)}. Use the current source and failure evidence below.`)
  }

  if (state.implFiles.length > 0) {
    append('\n## Editable Implementation Files (verbatim source)')
    for (const f of state.implFiles) {
      append([
        `<file path="${f.file}" totalLines="${f.totalLines}" complete="${f.isComplete}" reason="${f.reason}">`,
        f.content,
        '</file>',
      ].join('\n'))
    }
  }

  append('\n## Current Failing Assertions / Compiler Errors')
  for (const [idx, a] of state.failingAssertions.slice(0, 12).entries()) {
    const loc = a.file ? `${a.file}${a.line ? `:${a.line}` : ''}` : ''
    append(
      `${idx + 1}. [${a.category}${a.code ? ` ${a.code}` : ''}]${loc ? ` ${loc}` : ''}${a.testName ? ` <${a.testName}>` : ''}: ${a.message}`,
    )
    if (a.excerpt && a.excerpt !== a.message) {
      append(a.excerpt.slice(0, 550))
    }
  }

  if (state.testContextFiles.length > 0) {
    append('\n## Failing Test Excerpts (read-only, with > on failing lines)')
    for (const tf of state.testContextFiles.slice(0, 4)) {
      append([`<test_file path="${tf.file}" reason="${tf.reason}">`, tf.content, '</test_file>'].join('\n'))
    }
  }

  if (state.attempts.length > 0) {
    append('\n## Prior Attempts')
    for (const att of state.attempts.slice(-2)) {
      append(`- Round ${att.iteration} [${att.status}] ${att.errorsBefore} → ${att.errorsAfter}. ${att.editedFiles.join(', ')} ${att.note?.slice(0, 500) ?? ''}`)
      if (att.status === 'rolled-back' && att.analysis.trim()) {
        append(`  Rejected approach: ${att.analysis.slice(0, 250)}`)
      }
    }
  }
  if (state.checkResults.length > 0) {
    append('\n## Checks')
    for (const r of state.checkResults) {
      append(`- ${r.pending ? 'PENDING' : r.passed ? 'PASS' : 'FAIL'} ${r.command.slice(0, 500)}`)
    }
  }
  return parts.join('\n')
}

function parsePatchJson(rawText: string, modelLabel: string): LlmPatchProposal {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()

  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start === -1 || end <= start) {
    throw new Error('no JSON object found in fix-loop LLM response')
  }

  const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>
  const analysis = typeof parsed['analysis'] === 'string' && parsed['analysis'].trim().length > 0
    ? parsed['analysis'].trim()
    : 'Proposed targeted implementation fix.'

  if (!Array.isArray(parsed['edits'])) {
    throw new Error('fix-loop JSON missing `edits` array')
  }

  const edits: ProposedEdit[] = []
  for (const item of parsed['edits']) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    if (
      typeof rec['file'] === 'string' &&
      rec['file'].trim().length > 0 &&
      typeof rec['old_string'] === 'string' &&
      rec['old_string'].length > 0 &&
      typeof rec['new_string'] === 'string'
    ) {
      edits.push({
        file: rec['file'].trim().replace(/\\/g, '/').replace(/^\.\//, ''),
        old_string: rec['old_string'],
        new_string: rec['new_string'],
        ...(rec['replace_all'] === true ? { replace_all: true } : {}),
        ...(typeof rec['reason'] === 'string' && rec['reason'].trim() ? { reason: rec['reason'].trim() } : {}),
      })
    }
  }

  return { analysis, edits, modelLabel }
}

/** Single focused DeepSeek-V4.1-Flash (low) call proposing exact search-and-replace edits. */
export async function generateFixPatch(
  state: Readonly<FixLoopState>,
  client: OffloadLlmClient,
  options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
): Promise<LlmPatchProposal> {
  const controller = new AbortController()
  const onAbort = (): void => controller.abort(options.signal?.reason)
  if (options.signal?.aborted) {
    throw new Error('fix-loop patch generation aborted')
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(new Error(`fix-loop LLM timed out after ${options.timeoutMs}ms`)), options.timeoutMs)
  if (typeof timer === 'object' && 'unref' in timer) timer.unref()

  try {
    const response = await client.complete({
      system: FIX_PATCH_SYSTEM_PROMPT,
      prompt: buildFixPatchPrompt(state),
      signal: controller.signal,
    })
    controller.signal.throwIfAborted()
    const proposal = parsePatchJson(response.text, client.label)
    return response.usage ? { ...proposal, usage: response.usage } : proposal
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}

export interface ApplyEditsOutcome {
  readonly appliedCount: number
  readonly touchedFiles: readonly {
    readonly file: string
    readonly resolvedPath: string
    readonly editsApplied: number
    readonly reasons: readonly string[]
  }[]
  readonly roundSnapshots: ReadonlyMap<string, string>
  readonly rejections: readonly string[]
}

/**
 * Safely apply exact literal search-and-replace edits with:
 * - workspace path containment
 * - strict test-file protection (when `allowEditTests === false`)
 * - exact uniqueness verification
 * - original CRLF vs LF preservation
 * - per-round rollback snapshots
 */
export async function applyProposedEdits(options: {
  readonly cwd: string
  readonly edits: readonly ProposedEdit[]
  readonly allowEditTests: boolean
  readonly signal?: AbortSignal
  readonly resolveAllowedFile?: (resolvedPath: string) => Promise<string | undefined>
  readonly recordOriginal?: (resolvedPath: string, original: string) => void
}): Promise<ApplyEditsOutcome> {
  const { cwd, edits, allowEditTests, signal } = options
  const roundSnapshots = new Map<string, string>()
  const workingContents = new Map<string, { rel: string; original: string; text: string; hadCrlf: boolean; count: number; reasons: string[] }>()
  const rejections: string[] = []

  for (const edit of edits) {
    if (signal?.aborted) break
    let absPath = isAbsolute(edit.file) ? resolve(edit.file) : resolve(cwd, edit.file)
    if (options.resolveAllowedFile) {
      const allowedPath = await options.resolveAllowedFile(absPath)
      if (!allowedPath) {
        rejections.push('refused edit outside the allowed files: ' + JSON.stringify(edit.file))
        continue
      }
      absPath = allowedPath
    }
    const rel = relative(cwd, absPath).replace(/\\/g, '/')

    if (rel.startsWith('..') || isAbsolute(rel) || /(?:^|\/)(?:node_modules|\.git)\//.test(rel)) {
      rejections.push(`rejected out-of-workspace path "${edit.file}"`)
      continue
    }
    if (!allowEditTests && isTestFilePath(rel)) {
      rejections.push(`refused edit to test file "${rel}" (allowEditTests=false)`)
      continue
    }

    let entry = workingContents.get(absPath)
    if (!entry) {
      let raw: string
      try {
        raw = await readFile(absPath, { encoding: 'utf8', signal })
      } catch {
        rejections.push(`cannot read "${rel}"`)
        continue
      }
      entry = {
        rel,
        original: raw,
        text: raw.replace(/\r\n/g, '\n'),
        hadCrlf: raw.includes('\r\n'),
        count: 0,
        reasons: [],
      }
      workingContents.set(absPath, entry)
    }

    const oldNorm = edit.old_string.replace(/\r\n/g, '\n')
    const newNorm = edit.new_string.replace(/\r\n/g, '\n')
    if (oldNorm === newNorm) {
      rejections.push(`no-op edit skipped in "${rel}"`)
      continue
    }

    const firstIdx = entry.text.indexOf(oldNorm)
    if (firstIdx === -1) {
      rejections.push(`old_string not found in "${rel}": ${JSON.stringify(oldNorm.slice(0, 80))}`)
      continue
    }

    const secondIdx = entry.text.indexOf(oldNorm, firstIdx + oldNorm.length)
    if (secondIdx !== -1 && !edit.replace_all) {
      rejections.push(`ambiguous old_string (multiple matches) in "${rel}": include more surrounding lines`)
      continue
    }

    entry.text = edit.replace_all
      ? entry.text.split(oldNorm).join(newNorm)
      : entry.text.slice(0, firstIdx) + newNorm + entry.text.slice(firstIdx + oldNorm.length)
    entry.count += 1
    if (edit.reason) entry.reasons.push(edit.reason)
  }

  // Write modified files back preserving original line endings
  const touchedFiles: Array<{
    readonly file: string
    readonly resolvedPath: string
    readonly editsApplied: number
    readonly reasons: readonly string[]
  }> = []

  try {
    for (const [absPath, entry] of workingContents) {
      if (entry.count === 0) continue
      const finalRaw = entry.hadCrlf ? entry.text.replace(/\n/g, '\r\n') : entry.text
      if (finalRaw === entry.original) continue
      signal?.throwIfAborted()
      if (options.resolveAllowedFile && await options.resolveAllowedFile(absPath) !== absPath) {
        rejections.push(`refused write outside the allowed files: "${entry.rel}"`)
        continue
      }
      signal?.throwIfAborted()
      options.recordOriginal?.(absPath, entry.original)
      roundSnapshots.set(absPath, entry.original)
      await writeFile(absPath, finalRaw, { encoding: 'utf8', signal })
      touchedFiles.push({
        file: entry.rel,
        resolvedPath: absPath,
        editsApplied: entry.count,
        reasons: entry.reasons,
      })
    }
    signal?.throwIfAborted()
  } catch (error: unknown) {
    await restoreSnapshots(roundSnapshots)
    throw error
  }

  return { appliedCount: touchedFiles.reduce((count, file) => count + file.editsApplied, 0), touchedFiles, roundSnapshots, rejections }
}

/** Restore files from a snapshot map (transactional rollback). */
export async function restoreSnapshots(snapshots: ReadonlyMap<string, string>): Promise<void> {
  const failures: string[] = []
  for (const [absPath, raw] of snapshots) {
    try {
      await writeFile(absPath, raw, 'utf8')
    } catch {
      failures.push(absPath)
    }
  }
  if (failures.length > 0) throw new Error(`Failed to restore snapshots for: ${failures.join(', ')}`)
}
