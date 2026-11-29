import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import * as moduleApi from 'node:module'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createProjectModuleResolver, nearestWorkspaceFile, projectTypeScript } from '../typescript-project.js'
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
import * as moduleApi from 'node:module'
import { fileURLToPath } from 'node:url'

function ownMember(object, name) {
  if (!object || !Object.hasOwn(object, name)) throw new Error('Missing member ' + name)
  return object[name]
}

function compare(actual, expected, label) {
  if (isDeepStrictEqual(actual, expected)) return
  const show = (value) => inspect(value, { depth: 2, maxArrayLength: 12, maxStringLength: 160, customInspect: false }).slice(0, 250)
  return { kind: 'mismatch', detail: label + ' expected ' + show(expected) + ', observed ' + show(actual) }
}

function instanceMember(subject, name) {
  if (!subject || !(name in Object(subject))) throw new Error('Missing member ' + name)
  return subject[name]
}

async function runScenario(entry, plan) {
  const subject = plan.initialize === 'construct' ? Reflect.construct(entry, plan.args) : await entry(...plan.args)
  let assertions = 0
  for (const [index, step] of plan.steps.entries()) {
    const label = 'Scenario step ' + (index + 1)
    if ('read' in step) {
      assertions++
      const mismatch = compare(instanceMember(subject, step.read), step.expected, label)
      if (mismatch) return mismatch
      continue
    }
    const fn = instanceMember(subject, step.call)
    if (typeof fn !== 'function') throw new Error(step.call + ' must be a method')
    let actual, thrown, threw = false
    try { actual = await fn.apply(subject, step.args) } catch (error) {
      if (error?.code === 'ERR_ACCESS_DENIED') throw error
      threw = true
      thrown = String(error?.message ?? error)
    }
    if ('throws' in step) {
      assertions++
      if (!threw || !thrown.includes(step.throws)) return { kind: 'mismatch', detail: label + ' expected an error containing ' + JSON.stringify(step.throws) + ', observed ' + (threw ? thrown : 'a return') }
    } else if (threw) {
      return { kind: 'mismatch', detail: label + ' threw unexpectedly: ' + thrown }
    } else if ('expected' in step) {
      assertions++
      const mismatch = compare(actual, step.expected, label)
      if (mismatch) return mismatch
    }
  }
  return { kind: 'pass', detail: assertions + ' scenario assertion(s) passed' }
}

async function evaluate({ moduleUrl, plan, modulePaths, commonjs }) {
  if (modulePaths?.length) {
    const paths = new Map(modulePaths)
    moduleApi.registerHooks({ resolve(specifier, context, next) {
      const path = paths.get(context.parentURL + '\n' + specifier)
      return path ? next(context.conditions.includes('require') ? fileURLToPath(path) : path, context) : next(specifier, context)
    } })
  }
  // Load CommonJS TypeScript through require so nested requires also go through the synchronous hooks.
  const exports = commonjs ? moduleApi.createRequire(moduleUrl)(fileURLToPath(moduleUrl)) : await import(moduleUrl)
  const entry = commonjs && plan.exportName === 'default' ? exports : ownMember(exports, plan.exportName)
  if (typeof entry !== 'function') throw new Error(plan.exportName + ' must be an exported function')
  if (plan.kind === 'scenario') return runScenario(entry, plan)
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

async function typeScriptImports(cwd: string, entryFile: string, signal: AbortSignal, deadline: number) {
  const compiler = projectTypeScript(dirname(entryFile))
  if (!compiler) return []
  const resolveModule = createProjectModuleResolver(cwd)
  const paths = new Map<string, string>()
  const visited = new Set<string>()
  const queue = [entryFile]
  while (queue.length && performance.now() < deadline) {
    signal.throwIfAborted()
    const file = queue.pop()!
    if (visited.has(file)) continue
    visited.add(file)
    const content = await readFile(file, { encoding: 'utf8', signal })
    for (const { fileName } of compiler.preProcessFile(content, true, true).importedFiles) {
      const resolved = resolveModule(fileName, file)
      if (!resolved) continue
      paths.set(`${pathToFileURL(file).href}\n${fileName}`, pathToFileURL(resolved).href)
      if (/\.[cm]?[jt]s$/i.test(resolved)) queue.push(resolved)
    }
  }
  return [...paths]
}

async function isCommonJsTypeScript(cwd: string, file: string, signal: AbortSignal): Promise<boolean> {
  if (/\.cts$/i.test(file)) return true
  if (!/\.ts$/i.test(file)) return false
  const pkg = nearestWorkspaceFile(cwd, file, 'package.json')
  if (!pkg) return false
  try {
    return JSON.parse(await readFile(pkg, { encoding: 'utf8', signal }))?.type === 'commonjs'
  } catch {
    signal.throwIfAborted()
    return false
  }
}

export async function executeReproPlan(options: {
  readonly cwd: string
  readonly entryFile: string
  readonly plan: ReproPlan
  readonly timeoutMs: number
  readonly signal: AbortSignal
}): Promise<ReproExecution> {
  options.signal.throwIfAborted()
  const started = performance.now()
  const typeScript = /\.[cm]?ts$/i.test(options.entryFile)
  if (typeScript && typeof moduleApi.registerHooks !== 'function') {
    return { kind: 'error', detail: 'TypeScript entry files require a Node runtime with synchronous module hooks (Node 22.15 or later).', exitCode: null, timedOut: false, durationMs: 0 }
  }
  const modulePaths = typeScript ? await typeScriptImports(options.cwd, options.entryFile, options.signal, started + options.timeoutMs) : []
  const commonjs = typeScript && await isCommonJsTypeScript(options.cwd, options.entryFile, options.signal)
  const remaining = Math.floor(options.timeoutMs - (performance.now() - started))
  if (remaining < 1) return { kind: 'error', detail: 'Reproduction budget elapsed while resolving imports.', exitCode: null, timedOut: true, durationMs: Math.round(performance.now() - started) }
  const child = spawn(process.execPath, [
    '--experimental-permission', '--allow-fs-read=.',
    ...(typeScript && process.allowedNodeEnvironmentFlags.has('--experimental-transform-types') ? ['--experimental-transform-types'] : []),
    '--input-type=module', '--eval', RUNNER,
  ], { cwd: options.cwd, env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true })

  return new Promise<ReproExecution>((resolve) => {
    let evidence: ReproEvidence | undefined
    let failure: string | undefined
    let timedOut = false
    const stop = () => { child.kill('SIGKILL') }
    const timer = setTimeout(() => { timedOut = true; stop() }, remaining)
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
      child.send({ moduleUrl: pathToFileURL(options.entryFile).href, plan: options.plan, modulePaths, commonjs }, (error) => {
        if (error) {
          failure = error.message
          stop()
        }
      })
    })
  })
}
