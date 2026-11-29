import { once } from 'node:events'
import { connect, createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { countFailuresInOutput, extractVerificationReceiptLines } from '../fix-loop/checks.js'
import type { CheckCommandResult } from '../fix-loop/types.js'
import { cleanBuildLog } from '../triage/cleaner.js'
import { startManagedCommand } from './process.js'
import type { LiveCycleResult, LiveProbeResult, LiveProbeSpec, LiveServerVerifyInput, LiveServiceSpec } from './types.js'

const HOST = '127.0.0.1'
const MAX_BODY_SNIPPET = 1_600
const MAX_DELTA_CHARS = 2_400

function bindAndRelease(port: number): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.once('error', reject)
    server.listen({ host: HOST, port, exclusive: true }, () => {
      const address = server.address()
      server.close((error) => {
        if (error) reject(error)
        else if (!address || typeof address === 'string') reject(new Error('Could not determine the selected port.'))
        else resolve(address.port)
      })
    })
  })
}

/** Ask the OS to select a free loopback port. */
export function allocateFreePort(): Promise<number> {
  return bindAndRelease(0)
}

async function canBind(port: number): Promise<boolean> {
  try {
    await bindAndRelease(port)
    return true
  } catch {
    return false
  }
}

async function confirmPortReleased(port: number): Promise<boolean> {
  const end = performance.now() + 2_000
  do {
    if (await canBind(port)) return true
    await delay(50)
  } while (performance.now() < end)
  return false
}

function normalizePath(path: string): string {
  const trimmed = path.trim()
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number, parentSignal: AbortSignal, readBody = true) {
  parentSignal.throwIfAborted()
  const controller = new AbortController()
  const onAbort = () => controller.abort(parentSignal.reason)
  parentSignal.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(new Error(`HTTP response timed out after ${timeoutMs}ms`)), timeoutMs)
  try {
    const response = await fetch(url, { ...init, signal: controller.signal, redirect: 'manual' })
    if (!readBody) void response.body?.cancel().catch(() => {})
    const body = readBody ? await response.text() : ''
    return { response, body }
  } catch (error) {
    controller.signal.throwIfAborted()
    throw error
  } finally {
    clearTimeout(timer)
    parentSignal.removeEventListener('abort', onAbort)
  }
}

function evaluateProbe(
  spec: LiveProbeSpec,
  status: number,
  headers: Record<string, string>,
  body: string,
): string[] {
  const failures: string[] = []
  if (spec.expectStatus !== undefined && status !== spec.expectStatus) {
    failures.push(`expected status ${spec.expectStatus}, got ${status}`)
  } else if (spec.expectStatus === undefined && status >= 500) {
    failures.push(`unexpected 5xx server error status ${status}`)
  }

  for (const needle of spec.expectBodyContains ?? []) {
    if (!body.includes(needle)) {
      failures.push(`response body missing expected substring ${JSON.stringify(needle)}`)
    }
  }
  for (const forbidden of spec.expectBodyNotContains ?? []) {
    if (body.includes(forbidden)) {
      failures.push(`response body unexpectedly contained ${JSON.stringify(forbidden)}`)
    }
  }
  if (spec.expectHeaders) {
    for (const [rawKey, expectedVal] of Object.entries(spec.expectHeaders)) {
      const actual = headers[rawKey.toLowerCase()]
      if (actual === undefined) {
        failures.push(`missing expected header "${rawKey}" (expected "${expectedVal}")`)
      } else if (!actual.toLowerCase().includes(expectedVal.toLowerCase())) {
        failures.push(`header "${rawKey}" expected to include ${JSON.stringify(expectedVal)}, got ${JSON.stringify(actual)}`)
      }
    }
  }
  return failures
}

async function runLiveCommand(
  command: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, signal: AbortSignal,
): Promise<{ result: CheckCommandResult; stopped: boolean }> {
  const started = performance.now()
  const timeout = AbortSignal.timeout(timeoutMs)
  const waitSignal = AbortSignal.any([signal, timeout])
  const app = startManagedCommand(command, cwd, env)
  let timedOut = false
  let interrupted = false
  let stopped = false
  try {
    if (!app.stopped.aborted) await once(app.stopped, 'abort', { signal: waitSignal })
  } catch {
    timedOut = timeout.aborted
    interrupted = signal.aborted
  } finally {
    stopped = await app.stop().catch(() => false)
  }
  const passed = app.exitCode === 0 && !timedOut && !interrupted && stopped
  const rawOutput = app.log
  return {
    stopped,
    result: {
      command, passed, exitCode: app.exitCode, timedOut,
      signalName: interrupted ? 'ABORTED' : null,
      durationMs: Math.round(performance.now() - started),
      rawOutput, outputTruncated: app.truncated,
      summaryLines: extractVerificationReceiptLines(rawOutput),
      failureScore: countFailuresInOutput(rawOutput, passed),
    },
  }
}

interface ServiceRuntime {
  readonly spec: LiveServiceSpec
  readonly port: number
  app?: ReturnType<typeof startManagedCommand>
  ready: boolean
  processStopped: boolean
  portReleased: boolean
}

function tcpReady(port: number, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: HOST, port, signal })
    const finish = (ready: boolean) => { socket.destroy(); resolve(ready) }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

async function waitForService(service: ServiceRuntime, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
  const deadline = performance.now() + timeoutMs
  while (!signal.aborted && performance.now() < deadline) {
    const remaining = Math.max(1, Math.min(1_500, Math.floor(deadline - performance.now())))
    const { port, spec } = service
    if (spec.readiness === 'tcp') {
      if (await tcpReady(port, remaining, signal)) return true
    } else {
      try {
        const { response } = await fetchWithTimeout(`http://${HOST}:${port}${normalizePath(spec.readyPath ?? '/')}`, { method: 'GET' }, remaining, signal, false)
        if (spec.readyStatus === undefined || response.status === spec.readyStatus) return true
      } catch { /* Try again until the readiness deadline. */ }
    }
    await delay(Math.min(120, Math.max(1, deadline - performance.now())), undefined, { signal }).catch(() => {})
  }
  return false
}

type LiveTopology = Pick<LiveServerVerifyInput, 'startCommand' | 'services' | 'setupCommands' | 'probes'
  | 'port' | 'readyPath' | 'readyStatus' | 'readyTimeoutMs'>

export function planLiveServices(options: LiveTopology): readonly LiveServiceSpec[] {
  const stages: LiveServiceSpec[] = [...(options.services ?? []), {
    name: 'main', startCommand: options.startCommand, port: options.port, readiness: 'http',
    readyPath: options.readyPath, readyStatus: options.readyStatus, readyTimeoutMs: options.readyTimeoutMs,
    setupCommands: options.setupCommands,
  }]
  const byName = new Map<string, LiveServiceSpec>()
  const ports = new Set<number>()
  for (const stage of stages) {
    const name = stage.name.toLowerCase()
    if (!/^[a-z][a-z0-9_]*$/i.test(stage.name) || byName.has(name)) throw new Error(`Invalid or duplicate service name: ${stage.name}`)
    if (!stage.startCommand.trim() || stage.setupCommands?.some((command) => !command.trim())) throw new Error(`Empty command for service ${stage.name}.`)
    if (stage.readiness !== undefined && stage.readiness !== 'http' && stage.readiness !== 'tcp') {
      throw new Error(`Invalid readiness type for service ${stage.name}.`)
    }
    if (stage.port !== undefined) {
      if (!Number.isInteger(stage.port) || stage.port < 1 || stage.port > 65535 || ports.has(stage.port)) {
        throw new Error(`Invalid or duplicate fixed port for service ${stage.name}.`)
      }
      ports.add(stage.port)
    }
    if (stage.readyTimeoutMs !== undefined && (!Number.isInteger(stage.readyTimeoutMs) || stage.readyTimeoutMs < 1)) {
      throw new Error(`Invalid readiness timeout for service ${stage.name}.`)
    }
    byName.set(name, stage)
  }
  for (const probe of options.probes) {
    const name = probe.service ?? 'main'
    if (!byName.has(name.toLowerCase())) throw new Error(`Unknown probe service: ${name}`)
  }
  return stages
}

/** Start dependencies and the primary service, verify, then release them in reverse order. */
export async function runLiveServerProbeCycle(options: LiveTopology & {
  readonly cwd: string
  readonly commands?: readonly string[]
  readonly commandTimeoutMs?: number
  readonly readyTimeoutMs: number
  readonly probeTimeoutMs: number
  readonly deadlineAtMs?: number
  readonly signal?: AbortSignal
}): Promise<LiveCycleResult> {
  const commands = options.commands ?? []
  const totalChecks = options.probes.length + commands.length
  const commandTimeoutMs = options.commandTimeoutMs ?? 120_000
  if (!totalChecks) throw new Error('Provide at least one HTTP probe or project check command.')
  if (!Number.isInteger(commandTimeoutMs) || commandTimeoutMs < 1 || commandTimeoutMs > 2_147_483_647) {
    throw new Error('commandTimeoutMs must be an integer from 1 to 2147483647.')
  }
  const stages = planLiveServices(options)
  const ports = new Set(stages.flatMap(({ port }) => port === undefined ? [] : [port]))

  const workSignals = options.signal ? [options.signal] : []
  if (options.deadlineAtMs !== undefined) {
    workSignals.push(AbortSignal.timeout(Math.max(1, Math.floor(options.deadlineAtMs - performance.now()))))
  }
  const lifecycle = new AbortController()
  const signal = AbortSignal.any([...workSignals, lifecycle.signal])
  signal.throwIfAborted()
  const services: ServiceRuntime[] = []
  for (const spec of stages) {
    signal.throwIfAborted()
    let port = spec.port
    if (port === undefined) {
      do { port = await allocateFreePort() } while (ports.has(port) && !signal.aborted)
      ports.add(port)
    }
    services.push({ spec, port, ready: false, processStopped: true, portReleased: false })
  }
  const primary = services.at(-1)!
  const byName = new Map(services.map((service) => [service.spec.name.toLowerCase(), service]))
  const sharedEnv: NodeJS.ProcessEnv = { ...process.env, HOST, CI: 'true', NO_COLOR: '1' }
  for (const { spec, port } of services) {
    const prefix = `DSH_${spec.name.toUpperCase()}`
    sharedEnv[`${prefix}_PORT`] = String(port)
    sharedEnv[`${prefix}_URL`] = `${spec.readiness === 'tcp' ? 'tcp' : 'http'}://${HOST}:${port}`
  }
  const serviceEnv = ({ port, spec }: ServiceRuntime) => ({
    ...sharedEnv, PORT: String(port), BASE_URL: `${spec.readiness === 'tcp' ? 'tcp' : 'http'}://${HOST}:${port}`,
  })
  const withPort = (command: string, port: number) => command.replace(/\{\{\s*PORT\s*\}\}/g, String(port))
  const probeResults: LiveProbeResult[] = []
  const commandResults: CheckCommandResult[] = []
  const setupResults: CheckCommandResult[] = []
  const bootStart = performance.now()
  let booted = false
  let bootError: string | undefined
  let bootDurationMs = 0
  let verificationError: string | undefined
  let commandsStopped = true
  let stopping = false

  try {
    for (const service of services) {
      if (service.spec.port !== undefined && !await canBind(service.port)) {
        throw new Error(`Port ${service.port} is already in use or unavailable for ${service.spec.name}.`)
      }
    }
    for (const service of services) {
      const env = serviceEnv(service)
      for (const command of service.spec.setupCommands ?? []) {
        signal.throwIfAborted()
        const check = await runLiveCommand(withPort(command, service.port), options.cwd, env, commandTimeoutMs, signal)
        setupResults.push(check.result)
        commandsStopped = commandsStopped && check.stopped
        if (!check.result.passed) throw new Error(`Setup before ${service.spec.name} failed: ${command} (${check.result.timedOut ? 'timed out' : `exit=${check.result.exitCode ?? 'unknown'}`}).`)
      }
      signal.throwIfAborted()
      const app = startManagedCommand(withPort(service.spec.startCommand, service.port), options.cwd, env)
      service.app = app
      const onExit = () => {
        if (!stopping) lifecycle.abort(new Error(`Service ${service.spec.name} exited: ${String(app.stopped.reason)}`))
      }
      if (app.stopped.aborted) onExit()
      else app.stopped.addEventListener('abort', onExit, { once: true })
      const timeout = service.spec.readyTimeoutMs ?? options.readyTimeoutMs
      service.ready = await waitForService(service, timeout, signal)
      signal.throwIfAborted()
      if (!service.ready) throw new Error(`Service ${service.spec.name} did not become ready on port ${service.port} within ${timeout}ms.`)
    }
    booted = true
    bootDurationMs = Math.round(performance.now() - bootStart)
    for (const spec of options.probes) {
      signal.throwIfAborted()
      const service = byName.get((spec.service ?? 'main').toLowerCase())!
      const method = (spec.method ?? 'GET').toUpperCase()
      const path = normalizePath(spec.path)
      const name = spec.name?.trim() || (spec.service ? `${service.spec.name} / ${method} ${path}` : `${method} ${path}`)
      const offsets = services.map((item) => item.app!.logLength)
      const logsSince = () => cleanBuildLog(services.flatMap((item, index) => {
        const log = item.app!.logSince(offsets[index]!)
        return log ? [services.length > 1 ? `[${item.spec.name}] ${log}` : log] : []
      }).join('\n')).cleaned.slice(-MAX_DELTA_CHARS)
      const started = performance.now()
      const headers = { ...spec.headers }
      if (/^(?:\{|\[)/.test(spec.body?.trim() ?? '') && !Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')) {
        headers['content-type'] = 'application/json'
      }
      try {
        const { response, body } = await fetchWithTimeout(
          `http://${HOST}:${service.port}${path}`,
          { method, headers, ...(spec.body !== undefined && method !== 'GET' && method !== 'HEAD' ? { body: spec.body } : {}) },
          spec.timeoutMs ?? options.probeTimeoutMs, signal,
        )
        const durationMs = Math.round(performance.now() - started)
        const responseHeaders = Object.fromEntries(response.headers.entries())
        const failures = evaluateProbe(spec, response.status, responseHeaders, body)
        if (response.status >= 500) await delay(40)
        probeResults.push({
          name, method, path, passed: failures.length === 0, status: response.status, durationMs,
          responseHeaders, responseBodySnippet: body.slice(0, MAX_BODY_SNIPPET), failures, serverLogDelta: logsSince(),
        })
      } catch (error) {
        const durationMs = Math.round(performance.now() - started)
        if (!signal.aborted) await delay(40)
        probeResults.push({ name, method, path, passed: false, durationMs, responseHeaders: {}, responseBodySnippet: '',
          failures: [error instanceof Error ? error.message : String(error)], serverLogDelta: logsSince() })
      }
    }
    for (const command of commands) {
      signal.throwIfAborted()
      const check = await runLiveCommand(withPort(command, primary.port), options.cwd, serviceEnv(primary), commandTimeoutMs, signal)
      commandResults.push(check.result)
      commandsStopped = commandsStopped && check.stopped
      if (!check.stopped) break
    }
    signal.throwIfAborted()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (booted) verificationError = message
    else {
      bootError = message
      bootDurationMs = Math.round(performance.now() - bootStart)
    }
  } finally {
    stopping = true
    for (const service of [...services].reverse()) {
      if (service.app) service.processStopped = await service.app.stop().catch(() => false)
    }
    await Promise.all(services.map(async (service) => {
      service.portReleased = await confirmPortReleased(service.port)
    }))
  }

  const failedCount = totalChecks - probeResults.filter((result) => result.passed).length
    - commandResults.filter((result) => result.passed).length + Number(!booted || verificationError !== undefined)
  const processesStopped = commandsStopped && services.every((service) => service.processStopped)
  const portReleased = services.every((service) => service.portReleased)
  const stoppedCleanly = processesStopped && portReleased
  const logs = [
    ...services.flatMap((service) => service.app?.log ? [services.length > 1 ? `[${service.spec.name}]\n${service.app.log.slice(-2_000)}` : service.app.log] : []),
    ...setupResults.filter((result) => !result.passed).map((result) => `[setup ${result.command}]\n${result.rawOutput.slice(-2_000)}`),
  ]
  return {
    port: primary.port, booted, bootDurationMs, bootError, verificationError, probeResults, commandResults, setupResults,
    failedCount, allPassed: failedCount === 0 && stoppedCleanly,
    serverLogsTail: cleanBuildLog(logs.join('\n')).cleaned.slice(-6_000),
    processesStopped, portReleased, stoppedCleanly,
    services: services.map(({ spec, port, app, ready, processStopped, portReleased }) => ({
      name: spec.name, port, started: Boolean(app), ready, processStopped, portReleased,
    })),
  }
}
