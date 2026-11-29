import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import type { ReproPlan } from './plan.js'

interface ReproEvidence {
  readonly kind: 'pass' | 'mismatch' | 'error'
  readonly detail: string
}

export interface ReproExecution extends ReproEvidence {
  readonly exitCode: number | null
  readonly timedOut: boolean
  readonly durationMs: number
}

// This fixed runner receives the plan as data. Each execution loads a fresh
// copy of the selected module in its own process.
const RUNNER = String.raw`
import { inspect, isDeepStrictEqual } from 'node:util'

function ownMember(object, name) {
  if (!object || !Object.hasOwn(object, name)) throw new Error('Missing member ' + name)
  return object[name]
}

function compare(actual, expected, label) {
  if (isDeepStrictEqual(actual, expected)) return
  const show = (value) => inspect(value, { depth: 2, maxArrayLength: 12, maxStringLength: 160, customInspect: false }).slice(0, 250)
  return { kind: 'mismatch', detail: label + ' expected ' + show(expected) + ', observed ' + show(actual) }
}

async function evaluate({ moduleUrl, plan }) {
  const entry = ownMember(await import(moduleUrl), plan.exportName)
  if (typeof entry !== 'function') throw new Error(plan.exportName + ' must be an exported function')
  if (plan.kind === 'calls') {
    for (const [index, test] of plan.cases.entries()) {
      const mismatch = compare(await entry(...test.args), test.expected, 'Call ' + (index + 1))
      if (mismatch) return mismatch
    }
    return { kind: 'pass', detail: plan.cases.length + ' call assertion(s) passed' }
  }

  const pending = new Map()
  const subject = await entry((key) => {
    const request = pending.get(key)
    if (!request || request.used) throw new Error('Unexpected loader call for ' + String(key))
    request.used = true
    return request.promise
  })
  const invoke = ownMember(subject, plan.method)
  if (typeof invoke !== 'function') throw new Error(plan.method + ' must be a method')

  let assertions = 0
  for (const step of plan.steps) {
    if ('start' in step) {
      const request = {}
      request.promise = new Promise((resolve) => { request.resolve = resolve })
      pending.set(step.start, request)
      request.completion = Promise.resolve(invoke.call(subject, step.start))
      request.completion.catch(() => {})
      continue
    }
    const request = pending.get(step.resolve)
    request.resolve(step.value)
    await request.completion
    if (!request.used) throw new Error('The invocation did not use the loader for ' + JSON.stringify(step.resolve))
    pending.delete(step.resolve)
    if ('expected' in step) {
      assertions++
      const mismatch = compare(ownMember(subject, plan.property), step.expected, 'Assertion ' + assertions + ' after resolving ' + JSON.stringify(step.resolve))
      if (mismatch) return mismatch
    }
  }
  return { kind: 'pass', detail: assertions + ' property assertion(s) passed' }
}

let evidence
try {
  const input = await new Promise((resolve) => process.once('message', resolve))
  evidence = await evaluate(input)
} catch (error) {
  evidence = { kind: 'error', detail: String(error?.message ?? error).slice(0, 500) }
}
const exitCode = evidence.kind === 'pass' ? 0 : evidence.kind === 'mismatch' ? 1 : 2
process.send(evidence, () => process.exit(exitCode))
`

export async function executeReproPlan(options: {
  readonly cwd: string
  readonly entryFile: string
  readonly plan: ReproPlan
  readonly timeoutMs: number
  readonly signal: AbortSignal
}): Promise<ReproExecution> {
  options.signal.throwIfAborted()
  const started = performance.now()
  const child = spawn(process.execPath, [
    '--experimental-permission', '--allow-fs-read=.',
    '--input-type=module', '--eval', RUNNER,
  ], { cwd: options.cwd, env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true })

  return new Promise<ReproExecution>((resolve) => {
    let evidence: ReproEvidence | undefined
    let failure: string | undefined
    let timedOut = false
    const stop = () => { child.kill('SIGKILL') }
    const timer = setTimeout(() => { timedOut = true; stop() }, options.timeoutMs)
    options.signal.addEventListener('abort', stop, { once: true })
    if (options.signal.aborted) stop()
    child.once('error', (error) => { failure = error.message })
    child.on('message', (message) => {
      if (typeof message !== 'object' || message === null || !('kind' in message) || !('detail' in message)) return
      if ((message.kind === 'pass' || message.kind === 'mismatch' || message.kind === 'error') && typeof message.detail === 'string') {
        evidence = { kind: message.kind, detail: message.detail.slice(0, 500) }
      }
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      options.signal.removeEventListener('abort', stop)
      const exitCode = evidence?.kind === 'pass' ? 0 : evidence?.kind === 'mismatch' ? 1 : 2
      const receipt = !timedOut && evidence && code === exitCode && !options.signal.aborted
        ? evidence
        : {
            kind: 'error' as const,
            detail: timedOut ? `Reproduction timed out after ${options.timeoutMs}ms.`
              : failure ?? `Reproduction exited without a valid assertion receipt (${code ?? signal}).`,
          }
      resolve({ ...receipt, exitCode: code, timedOut, durationMs: Math.round(performance.now() - started) })
    })
    child.once('spawn', () => {
      child.send({ moduleUrl: pathToFileURL(options.entryFile).href, plan: options.plan }, (error) => {
        if (error) {
          failure = error.message
          stop()
        }
      })
    })
  })
}
