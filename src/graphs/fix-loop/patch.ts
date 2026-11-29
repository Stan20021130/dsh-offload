import { isUtf8 } from 'node:buffer'
import { chmod, lstat, mkdir, open, readFile, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { OffloadLlmClient } from '../../llm/client.js'
import { pathKey, relativeFile, workspaceWritePath } from '../scoped-files.js'
import { isTestFilePath } from './localize.js'
import type { AppliedFileRecord, FileOperation, FileSnapshot, FixLoopState, LlmPatchProposal, ProposedEdit, ProposedFileChange } from './types.js'

const MAX_PROMPT_CHARS = 80_000

const FIX_PATCH_SYSTEM_PROMPT = `You are a surgical code-fixing engineer running inside an automated diagnose-patch-verify state machine.
You are given:
1. Exact failing verification command(s) and assertion/compiler errors across the codebase
2. Focused read-only excerpts of failing tests showing exact expected behavior
3. Verbatim source windows or full text of the implicated implementation files
4. History of any prior patch attempts (never repeat a rolled-back or failed edit)

Your job: fix the diagnosed failures or implement the requested change, then return ONLY ONE valid JSON object with exact literal search-and-replace edits:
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
- When the user prompt lists authorized file operations, include all those operations in the \`fileChanges\` array and follow the specified JSON shape.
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
  if (state.input.mode === 'change') append('Implement the requested change. The initial checks are a baseline and may already pass.')
  if (state.input.fileOperations?.length) {
    append(`Authorized file operations: ${JSON.stringify(state.input.fileOperations)}`)
    append('Return fileChanges for required operations. Use {"op":"create","file":"path","content":"full file"}, {"op":"delete","file":"path"}, or {"op":"rename","file":"from","to":"destination"}. A rename may include full replacement content. Use edits for exact replacements in existing files.')
  }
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

  const rawEdits = parsed.edits === undefined && Array.isArray(parsed.fileChanges) ? [] : parsed.edits
  if (!Array.isArray(rawEdits)) {
    throw new Error('fix-loop JSON missing `edits` or `fileChanges` array')
  }

  const edits: ProposedEdit[] = []
  for (const rec of rawEdits) {
    if (
      rec && typeof rec === 'object' && !Array.isArray(rec) &&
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
    } else if (parsed.fileChanges !== undefined) throw new Error('Invalid text edit in structural patch.')
  }

  const fileChanges: ProposedFileChange[] = []
  if (parsed.fileChanges !== undefined) {
    if (!Array.isArray(parsed.fileChanges)) throw new Error('fileChanges must be an array.')
    for (const item of parsed.fileChanges) {
      if (!item || typeof item !== 'object' || typeof item.file !== 'string' || !item.file.trim()) throw new Error('Each file operation requires its file path.')
      const fields = { file: item.file.trim(), ...(typeof item.reason === 'string' ? { reason: item.reason } : {}) }
      if (item.op === 'create' && typeof item.content === 'string') fileChanges.push({ ...fields, op: 'create', content: item.content })
      else if (item.op === 'delete') fileChanges.push({ ...fields, op: 'delete' })
      else if (item.op === 'rename' && typeof item.to === 'string' && item.to.trim()) {
        fileChanges.push({ ...fields, op: 'rename', to: item.to.trim(), ...(typeof item.content === 'string' ? { content: item.content } : {}) })
      } else throw new Error('Invalid create, delete, or rename operation.')
    }
  }
  return { analysis, edits, modelLabel, ...(fileChanges.length ? { fileChanges } : {}) }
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
      ...(state.input.fileOperations?.length ? { responseMode: 'json' as const } : {}),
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
  readonly touchedFiles: readonly AppliedFileRecord[]
  readonly roundSnapshots: ReadonlyMap<string, FileSnapshot>
  readonly createdDirectories?: readonly string[]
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
interface ApplyEditsOptions {
  readonly cwd: string
  readonly edits: readonly ProposedEdit[]
  readonly allowEditTests: boolean
  readonly signal?: AbortSignal
  readonly resolveAllowedFile?: (resolvedPath: string) => Promise<string | undefined>
  readonly recordOriginal?: (resolvedPath: string, original: FileSnapshot) => void
  readonly fileOperations?: readonly FileOperation[]
  readonly fileChanges?: readonly ProposedFileChange[]
  readonly atomic?: boolean
}

export function applyProposedEdits(options: ApplyEditsOptions): Promise<ApplyEditsOutcome> {
  return options.fileChanges?.length || options.fileOperations?.length
    ? applyStructuralEdits(options, options.fileChanges ?? [])
    : applyTextEdits(options)
}

async function applyTextEdits(options: ApplyEditsOptions): Promise<ApplyEditsOutcome> {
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
    if (!await workspaceWritePath(cwd, absPath)) {
      rejections.push(`refused unsafe workspace path: ${rel}`)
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

  const touchedFiles: AppliedFileRecord[] = []
  const rejected = () => ({ appliedCount: 0, touchedFiles: [], roundSnapshots: new Map<string, FileSnapshot>(), rejections })
  if (options.atomic && rejections.length) return rejected()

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
      if (!await workspaceWritePath(cwd, absPath) || await readSnapshotText(absPath, signal) !== entry.original) {
        rejections.push(`file changed during patch preparation: ${entry.rel}`)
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
  if (options.atomic && rejections.length) {
    await restoreSnapshots(roundSnapshots)
    return rejected()
  }

  return { appliedCount: touchedFiles.reduce((count, file) => count + file.editsApplied, 0), touchedFiles, roundSnapshots, rejections }
}

async function applyStructuralEdits(options: ApplyEditsOptions, changes: readonly ProposedFileChange[]): Promise<ApplyEditsOutcome> {
  const { cwd, signal } = options
  type PlannedChange = { change: ProposedFileChange; path: string; destination?: string; source?: { text: string; mode: number } }
  const plan: PlannedChange[] = []
  const used = new Set<string>()
  const rejected = (message: string): ApplyEditsOutcome => ({ appliedCount: 0, touchedFiles: [], roundSnapshots: new Map(), rejections: [message] })
  const operationKey = (op: FileOperation) => JSON.stringify([op.op, pathKey(resolve(cwd, op.file)), op.op === 'rename' ? pathKey(resolve(cwd, op.to)) : ''])
  const allowed = new Set((options.fileOperations ?? []).map(operationKey))
  const proposed = new Set(changes.map(operationKey))
  const missing = (options.fileOperations ?? []).find((op) => !proposed.has(operationKey(op)))
  if (missing) return rejected(`Required ${missing.op} operation missing: ${missing.file}`)
  async function pathFor(file: string): Promise<string> {
    let path = await workspaceWritePath(cwd, file)
    if (path && options.resolveAllowedFile) path = await options.resolveAllowedFile(path)
    if (!path || (!options.allowEditTests && isTestFilePath(relativeFile(cwd, path)))) throw new Error(`File operation outside the allowed scope: ${file}`)
    if (used.has(pathKey(path))) throw new Error(`Conflicting file operations at ${file}`)
    used.add(pathKey(path))
    return path
  }
  try {
    for (const change of changes) {
      signal?.throwIfAborted()
      if (!allowed.has(operationKey(change))) throw new Error(`Unauthorized ${change.op} operation: ${change.file}`)
      const path = await pathFor(change.file)
      const destination = change.op === 'rename' ? await pathFor(change.to) : undefined
      if (change.op === 'create' || destination) {
        if (await readSnapshotText(destination ?? path, signal) !== null) throw new Error(`Destination already exists: ${relativeFile(cwd, destination ?? path)}`)
      }
      let source
      if (change.op !== 'create') {
        const bytes = await readFile(path, { signal })
        if (!isUtf8(bytes) || bytes.includes(0)) throw new Error(`Expected a UTF-8 source file: ${change.file}`)
        source = { text: bytes.toString('utf8'), mode: (await stat(path)).mode & 0o777 }
      }
      plan.push({ change, path, destination, source })
    }
  } catch (error) {
    signal?.throwIfAborted()
    return rejected(String(error))
  }

  const text = await applyTextEdits({ ...options, atomic: true, recordOriginal: undefined })
  if (text.rejections.length) return text
  const originals = new Map(text.roundSnapshots)
  const modified = new Map<string, AppliedFileRecord>(text.touchedFiles.map((file) => [file.resolvedPath, file]))
  const createdDirectories: string[] = []
  const mark = (path: string, reason: string, mode: number, deleted = false) => modified.set(path, {
    file: relativeFile(cwd, path), resolvedPath: path, editsApplied: (modified.get(path)?.editsApplied ?? 0) + 1,
    reasons: [...(modified.get(path)?.reasons ?? []), reason], mode, ...(deleted ? { deleted: true } : {}),
  })
  try {
    for (const item of plan) {
      signal?.throwIfAborted()
      const { change, path, destination, source } = item
      if (!await workspaceWritePath(cwd, path)) throw new Error(`File path changed: ${change.file}`)
      const current = source ? await readFile(path, { encoding: 'utf8', signal }) : undefined
      if (source && (text.roundSnapshots.get(path) ?? current) !== source.text) throw new Error(`File contents changed: ${change.file}`)

      if (change.op !== 'delete') {
        const target = destination ?? path
        if (!await workspaceWritePath(cwd, target)) throw new Error(`Unsafe destination: ${relativeFile(cwd, target)}`)
        const missing: string[] = []
        for (let dir = dirname(target); relative(cwd, dir) !== ''; dir = dirname(dir)) {
          const exists = await lstat(dir).then(() => true, (error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return false
            throw error
          })
          if (exists) break
          missing.push(dir)
        }
        for (const dir of missing.reverse()) {
          signal?.throwIfAborted()
          try {
            await mkdir(dir)
            createdDirectories.push(dir)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !(await lstat(dir)).isDirectory()) throw error
          }
        }
        if (!await workspaceWritePath(cwd, target)) throw new Error(`Destination changed: ${relativeFile(cwd, target)}`)
        const handle = await open(target, 'wx', source?.mode)
        try {
          originals.set(target, null)
          await handle.writeFile(change.content ?? current!, 'utf8')
        } finally { await handle.close() }
        if (source) await chmod(target, source.mode)
        mark(target, change.reason ?? (destination ? `Renamed from ${change.file}` : 'Created file'), (await stat(target)).mode)
      }

      if (source) {
        if (!await workspaceWritePath(cwd, path) || await readFile(path, 'utf8') !== current) throw new Error(`File changed before removal: ${change.file}`)
        await unlink(path)
        originals.set(path, source)
        mark(path, change.reason ?? (destination ? `Renamed to ${relativeFile(cwd, destination)}` : 'Deleted file'), source.mode, true)
      }
    }
    signal?.throwIfAborted()
    for (const [path, original] of originals) options.recordOriginal?.(path, original)
    return { appliedCount: [...modified.values()].reduce((count, file) => count + file.editsApplied, 0), touchedFiles: [...modified.values()],
      roundSnapshots: originals, createdDirectories, rejections: [] }
  } catch (error) {
    await restoreSnapshots(originals, createdDirectories)
    signal?.throwIfAborted()
    return rejected(String(error))
  }
}

export async function readSnapshotText(path: string, signal?: AbortSignal): Promise<string | null> {
  try { return await readFile(path, { encoding: 'utf8', signal }) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/** Restore files from a snapshot map (transactional rollback). */
export async function restoreSnapshots(snapshots: ReadonlyMap<string, FileSnapshot>, directories: readonly string[] = []): Promise<void> {
  const failures: string[] = []
  for (const [absPath, raw] of snapshots) {
    try {
      if (raw === null) {
        await unlink(absPath).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
      } else if (typeof raw === 'string') {
        await writeFile(absPath, raw, 'utf8')
      } else {
        await writeFile(absPath, raw.text, { encoding: 'utf8', mode: raw.mode })
        await chmod(absPath, raw.mode)
      }
    } catch {
      failures.push(absPath)
    }
  }
  for (const dir of [...directories].sort((a, b) => b.length - a.length)) {
    try { await rmdir(dir) } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) failures.push(dir)
    }
  }
  if (failures.length > 0) throw new Error(`Failed to restore snapshots for: ${failures.join(', ')}`)
}
