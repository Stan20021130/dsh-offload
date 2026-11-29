import { once } from 'node:events'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { countFailuresInOutput, extractVerificationReceiptLines } from '../fix-loop/checks.js'
import type { CheckCommandResult } from '../fix-loop/types.js'
import { cleanBuildLog } from '../triage/cleaner.js'
import { startManagedCommand } from './process.js'
import type { LiveCycleResult, LiveProbeResult, LiveProbeSpec } from './types.js'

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
    stopped = await app.stop()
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

/** Run the HTTP probes and project commands against one managed server instance. */
export async function runLiveServerProbeCycle(options: {
  readonly cwd: string
  readonly startCommand: string
  readonly probes: readonly LiveProbeSpec[]
  readonly commands?: readonly string[]
  readonly commandTimeoutMs?: number
  readonly port?: number
  readonly readyPath?: string
  readonly readyStatus?: number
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
  options.signal?.throwIfAborted()
  const port = options.port ?? await allocateFreePort()
  if (options.port !== undefined && !await canBind(port)) {
    return {
      port, booted: false, bootDurationMs: 0,
      bootError: `Port ${port} is already in use or unavailable.`,
      probeResults: [], commandResults: [], allPassed: false, failedCount: totalChecks + 1,
      serverLogsTail: '', processesStopped: true, portReleased: false, stoppedCleanly: false,
    }
  }

  const baseUrl = `http://${HOST}:${port}`
  const readyPath = normalizePath(options.readyPath ?? '/')
  const withPort = (command: string) => command.replace(/\{\{\s*PORT\s*\}\}/g, String(port))
  const env = { ...process.env, HOST, PORT: String(port), BASE_URL: baseUrl, CI: 'true', NO_COLOR: '1' }
  const workSignals = options.signal ? [options.signal] : []
  if (options.deadlineAtMs !== undefined) {
    workSignals.push(AbortSignal.timeout(Math.max(1, Math.floor(options.deadlineAtMs - performance.now()))))
  }
  const bootStart = performance.now()
  const service = startManagedCommand(withPort(options.startCommand), options.cwd, env)
  const signal = AbortSignal.any([...workSignals, service.stopped])
  const probeResults: LiveProbeResult[] = []
  const commandResults: CheckCommandResult[] = []
  let booted = false
  let bootError: string | undefined
  let bootDurationMs = 0
  let verificationError: string | undefined
  let commandsStopped = true
  let processesStopped = false
  let portReleased = false

  try {
    const readyDeadline = bootStart + options.readyTimeoutMs
    while (!signal.aborted && performance.now() < readyDeadline) {
      const remaining = Math.max(1, Math.floor(readyDeadline - performance.now()))
      try {
        const { response } = await fetchWithTimeout(`${baseUrl}${readyPath}`, { method: 'GET' }, Math.min(remaining, 1_500), signal, false)
        if (options.readyStatus === undefined || response.status === options.readyStatus) {
          booted = true
          break
        }
      } catch {
        // Wait for the selected service to become ready.
      }
      await delay(Math.min(120, Math.max(1, readyDeadline - performance.now())), undefined, { signal }).catch(() => {})
    }
    bootDurationMs = Math.round(performance.now() - bootStart)
    if (!booted) {
      bootError = service.stopped.aborted
        ? `Service exited before becoming ready: ${String(service.stopped.reason)}`
        : signal.aborted
          ? 'Verification interrupted during service startup.'
          : `Server did not become ready at ${baseUrl}${readyPath} within ${options.readyTimeoutMs}ms`
    }

    if (booted) {
      for (const spec of options.probes) {
        if (signal.aborted) break
        const method = (spec.method ?? 'GET').toUpperCase()
        const path = normalizePath(spec.path)
        const name = spec.name?.trim() || `${method} ${path}`
        const logBefore = service.logLength
        const started = performance.now()
        const headers = { ...spec.headers }
        if (/^(?:\{|\[)/.test(spec.body?.trim() ?? '') && !Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')) {
          headers['content-type'] = 'application/json'
        }

        try {
          const { response, body } = await fetchWithTimeout(
            `${baseUrl}${path}`,
            { method, headers, ...(spec.body !== undefined && method !== 'GET' && method !== 'HEAD' ? { body: spec.body } : {}) },
            spec.timeoutMs ?? options.probeTimeoutMs, signal,
          )
          const durationMs = Math.round(performance.now() - started)
          const responseHeaders = Object.fromEntries(response.headers.entries())
          const failures = evaluateProbe(spec, response.status, responseHeaders, body)
          if (response.status >= 500) await delay(40)
          probeResults.push({
            name, method, path, passed: failures.length === 0, status: response.status, durationMs,
            responseHeaders, responseBodySnippet: body.slice(0, MAX_BODY_SNIPPET), failures,
            serverLogDelta: cleanBuildLog(service.logSince(logBefore)).cleaned.slice(-MAX_DELTA_CHARS),
          })
        } catch (error) {
          const durationMs = Math.round(performance.now() - started)
          if (!signal.aborted) await delay(40)
          probeResults.push({
            name, method, path, passed: false, durationMs, responseHeaders: {}, responseBodySnippet: '',
            failures: [error instanceof Error ? error.message : String(error)],
            serverLogDelta: cleanBuildLog(service.logSince(logBefore)).cleaned.slice(-MAX_DELTA_CHARS),
          })
        }
      }
      for (const command of commands) {
        if (signal.aborted || !commandsStopped) break
        const check = await runLiveCommand(withPort(command), options.cwd, env, commandTimeoutMs, signal)
        commandResults.push(check.result)
        commandsStopped = check.stopped
      }
      if (signal.aborted) {
        verificationError = service.stopped.aborted
          ? `Service exited before verification completed: ${String(service.stopped.reason)}`
          : 'Verification interrupted before all live checks completed.'
      }
    }
  } finally {
    processesStopped = await service.stop() && commandsStopped
    portReleased = await confirmPortReleased(port)
  }

  const failedCount = totalChecks
    - probeResults.filter((result) => result.passed).length
    - commandResults.filter((result) => result.passed).length
    + Number(!booted || verificationError !== undefined)
  const stoppedCleanly = processesStopped && portReleased
  return {
    port, booted, bootDurationMs, bootError, verificationError, probeResults, commandResults,
    failedCount, allPassed: failedCount === 0 && stoppedCleanly,
    serverLogsTail: cleanBuildLog(service.log).cleaned.slice(-6_000),
    processesStopped, portReleased, stoppedCleanly,
  }
}
