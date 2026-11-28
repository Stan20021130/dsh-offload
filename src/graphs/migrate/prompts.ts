import type { OffloadLlmClient } from '../../llm/client.js'
import type { LlmPatchProposal, ProposedEdit } from '../fix-loop/types.js'
import type { MigrateBatch, MigrateState } from './types.js'

const MAX_MIGRATE_PROMPT_CHARS = 52_000

const MIGRATE_BATCH_SYSTEM_PROMPT = `You are a surgical refactoring engineer executing ONE bounded batch inside an automated multi-file migration state machine.
You are given:
1. The exact migration rule (old contract/pattern -> new contract/pattern and edge-case constraints)
2. Full verbatim source code (or exact verbatim windows) of ONLY this batch's 1-4 target files
3. Optional list of files already migrated in earlier batches (do NOT re-edit those)

Your job: apply the migration rule faithfully and idiomatically to EVERY applicable site in the files below, preserving surrounding behavior, types, imports, and formatting.
Return ONLY ONE valid JSON object (or native \`edit\` tool calls when in DIRECT EDIT MODE):
{
  "analysis": "1-2 concise sentences summarizing the migrations applied in this batch",
  "edits": [
    {
      "file": "relative/path/to/file.ts",
      "old_string": "exact verbatim text copied from the file below (include 1-2 surrounding lines so it matches uniquely)",
      "new_string": "exact migrated replacement preserving original indentation",
      "reason": "short 1-line explanation of this migration edit"
    }
  ]
}

STRICT RULES:
- Edit ONLY files provided in this batch that actually require migration; if a file is a false-positive match and needs no change, simply omit edits for it.
- NEVER edit test files unless \`Allow editing test files\` is YES.
- Every \`old_string\` MUST match the provided file BYTE-FOR-BYTE and appear uniquely.
- Update imports cleanly if the migration introduces or removes a helper/symbol.
- Keep internal reasoning brief and direct: jump straight to each matched site and emit all edits for this batch in ONE response.`

export function buildMigrateBatchPrompt(state: Readonly<MigrateState>, batch: MigrateBatch): string {
  const parts: string[] = []
  parts.push(`Migration Batch: ${batch.index} of ${state.batches.length}`)
  parts.push(`Rule: ${state.input.rule}`)
  parts.push(`Allow editing test files: ${state.input.allowEditTests === true ? 'YES' : 'NO (strictly forbidden)'}`)
  if (state.input.pattern) {
    parts.push(`Discovery pattern: \`${state.input.pattern}\``)
  }
  if (state.input.symbols && state.input.symbols.length > 0) {
    parts.push(`Target symbols: ${state.input.symbols.join(', ')}`)
  }
  if (state.modifiedFilesMap.size > 0) {
    const done = [...state.modifiedFilesMap.values()].map((f) => f.file).join(', ')
    parts.push(`Earlier batches already migrated: ${done.slice(0, 800)} (do NOT edit these again).`)
  }

  parts.push('\n## Target Files in This Batch (VERBATIM SOURCE — copy exact `old_string` from here)')
  for (const f of batch.files) {
    const hitHint = f.matchedLines.length > 0 ? ` matchedLines="L${f.matchedLines.slice(0, 10).join(',L')}"` : ''
    parts.push(`<file path="${f.file}" totalLines="${f.totalLines}" complete="${f.isComplete}"${hitHint} reason="${f.reason}">`)
    parts.push(f.content)
    parts.push('</file>')
  }

  return parts.join('\n').slice(0, MAX_MIGRATE_PROMPT_CHARS)
}

function parseMigrationPatchJson(rawText: string, modelLabel: string): LlmPatchProposal {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()

  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start === -1 || end <= start) {
    throw new Error('no JSON object found in migrate LLM response')
  }

  const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>
  const analysis = typeof parsed['analysis'] === 'string' && parsed['analysis'].trim().length > 0
    ? parsed['analysis'].trim()
    : 'Applied migration batch edits.'

  if (!Array.isArray(parsed['edits'])) {
    throw new Error('migrate JSON missing `edits` array')
  }

  const edits: ProposedEdit[] = []
  for (const item of parsed['edits']) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    if (
      typeof rec['file'] === 'string'
      && rec['file'].trim().length > 0
      && typeof rec['old_string'] === 'string'
      && rec['old_string'].length > 0
      && typeof rec['new_string'] === 'string'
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

/** Single focused Flash(low) call migrating one bounded 1-4 file batch via Native DIRECT EDIT MODE + KV Cache. */
export async function generateMigrationBatchPatch(
  state: Readonly<MigrateState>,
  batch: MigrateBatch,
  client: OffloadLlmClient,
  options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
): Promise<LlmPatchProposal> {
  if (options.signal?.aborted) {
    throw new Error('migrate batch patch generation aborted')
  }
  const controller = new AbortController()
  const onAbort = (): void => controller.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(
    () => controller.abort(new Error(`migrate LLM timed out after ${options.timeoutMs}ms`)),
    options.timeoutMs,
  )
  if (typeof timer === 'object' && 'unref' in timer) timer.unref()

  try {
    const response = await client.complete({
      system: MIGRATE_BATCH_SYSTEM_PROMPT,
      prompt: buildMigrateBatchPrompt(state, batch),
      signal: controller.signal,
    })
    controller.signal.throwIfAborted()
    const proposal = parseMigrationPatchJson(response.text, client.label)
    return response.usage ? { ...proposal, usage: response.usage } : proposal
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}
