import { isUtf8 } from 'node:buffer'
import { open, readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { OffloadLlmClient } from '../../llm/client.js'
import { isTestFilePath } from '../fix-loop/localize.js'
import { createScopedFileResolver, relativeFile } from '../scoped-files.js'

const SYSTEM = `Draft one deterministic regression test for the behavior in the goal and the observed assertion.
Use the test framework, imports, and helpers of the existing file. Return {"name":"the new test's exact title","append":"only the source to append at the end of the existing file"}.
Register the new test unconditionally. Use fixed inputs or controlled completion order. The assertion must express the goal and fail on the original behavior.
Avoid sleeps, retries, skip, only, new global hooks, or changes to existing tests. Return {"unsupported":"reason"} if the supplied evidence cannot support such a test.`

export interface AppendedRegression {
  readonly name: string
  readonly file: string
  readonly path: string
  readonly original: string
  readonly suffix: string
  readonly resolveAllowedFile: Awaited<ReturnType<typeof createScopedFileResolver>>
}

export async function draftRegression(options: {
  readonly cwd: string
  readonly file: string
  readonly goal: string
  readonly evidence: string
  readonly implementation: string
  readonly complete: OffloadLlmClient['complete']
  readonly signal: AbortSignal
}): Promise<AppendedRegression> {
  const path = resolve(options.cwd, options.file)
  const file = relativeFile(options.cwd, path)
  const resolveAllowedFile = await createScopedFileResolver(options.cwd, [path])
  if (!isTestFilePath(file) || !/\.[cm]?[jt]sx?$/i.test(file)
    || /(?:^|\/)(?:\.git|node_modules)\//i.test(file) || !await resolveAllowedFile(path) || !(await stat(path)).isFile()) {
    throw new Error(`Expected an existing JavaScript or TypeScript test file: ${file}.`)
  }
  const buffer = await readFile(path, { signal: options.signal })
  if (!isUtf8(buffer) || buffer.includes(0)) throw new Error('The selected test file must be UTF-8 source.')
  const original = buffer.toString('utf8')
  const source = original.length <= 16_000 ? original : `${original.slice(0, 8_000)}\n[Middle omitted]\n${original.slice(-8_000)}`
  const result = await options.complete({
    system: SYSTEM,
    prompt: `Goal: ${options.goal.slice(0, 5_000)}\nObserved failure:\n${options.evidence.slice(0, 6_000)}\n`
      + `Existing test file ${file}:\n${source}\nRelevant implementation excerpts:\n${options.implementation.slice(0, 12_000)}`,
    responseMode: 'json', signal: options.signal,
  })
  options.signal.throwIfAborted()
  const plan = JSON.parse(result.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')) as Record<string, unknown> | null
  if (typeof plan?.unsupported === 'string') throw new Error(plan.unsupported.slice(0, 300))
  const name = typeof plan?.name === 'string' ? plan.name.trim() : ''
  const append = typeof plan?.append === 'string' ? plan.append.trim() : ''
  if (!name || /[\r\n]/.test(name) || name.length > 160 || original.includes(name)
    || !append.includes(name) || append.length > 6_000 || /\b(?:it|test|describe|suite)\s*(?:\.\w+\s*)*\.\s*(?:only|skip|todo|fixme)\b|\b(?:fit|xit|xtest|fdescribe|xdescribe)\s*\(/.test(append)) {
    throw new Error('The regression must append a uniquely named, enabled test case.')
  }
  const newline = original.includes('\r\n') ? '\r\n' : '\n'
  const suffix = newline + newline + append.replace(/\r?\n/g, newline) + newline
  return { name, file, path, original, suffix, resolveAllowedFile }
}

export async function appendRegression(test: AppendedRegression, signal: AbortSignal, recordWrite: () => void): Promise<void> {
  signal.throwIfAborted()
  if (!await test.resolveAllowedFile(test.path)) throw new Error(`The test path changed: ${test.file}.`)
  const handle = await open(test.path, 'r+')
  try {
    if (await handle.readFile('utf8') !== test.original) throw new Error(`The test file changed before the append: ${test.file}.`)
    signal.throwIfAborted()
    recordWrite()
    await handle.writeFile(test.suffix, 'utf8')
  } finally {
    await handle.close()
  }
  signal.throwIfAborted()
}

export async function undoRegression(test: AppendedRegression): Promise<void> {
  if (!await test.resolveAllowedFile(test.path)) throw new Error(`Could not restore the changed test path: ${test.file}.`)
  const handle = await open(test.path, 'r+')
  try {
    const current = await handle.readFile('utf8')
    if (current === test.original) return
    if (current.endsWith(test.suffix)) {
      await handle.truncate(Buffer.byteLength(current.slice(0, -test.suffix.length)))
    } else if (current.startsWith(test.original) && (test.original + test.suffix).startsWith(current)) {
      await handle.truncate(Buffer.byteLength(test.original))
    } else {
      throw new Error(`The test file changed during the run. Could not safely remove the appended test in ${test.file}.`)
    }
  } finally {
    await handle.close()
  }
}
