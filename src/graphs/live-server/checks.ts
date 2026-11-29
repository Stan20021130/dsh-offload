import { once } from 'node:events'
import { get, type IncomingMessage } from 'node:http'
import { connect, createServer, type AddressInfo } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import type { CheckCommandResult } from '../fix-loop/types.js'
import { startManagedCommand } from './process.js'

export interface HttpCheck {
  readonly path: string
  readonly expectedStatus?: number
  readonly bodyIncludes?: string
}

export interface LiveServerChecks {
  readonly cwd: string
  readonly startCommand: string
  readonly readyPath?: string
  readonly readyTimeoutMs?: number
  readonly httpChecks?: readonly HttpCheck[]
  readonly cliChecks?: readonly string[]
}

const HOST = '127.0.0.1'

function localUrl(path: string, origin: string): URL {
  const url = new URL(path, origin)
  if (!path.startsWith('/') || path.startsWith('//') || url.origin !== origin || path.includes('\\') || url.hash) {
    throw new Error(`Expected a local server path, received ${JSON.stringify(path)}.`)
  }
  return url
}

// Binding port 0 lets the OS choose an ephemeral port. Rebinding the selected
// port after shutdown gives the caller a positive release receipt.
async function bindAndRelease(port: number): Promise<number> {
  const socket = createServer()
  socket.listen({ host: HOST, port, exclusive: true })
  await once(socket, 'listening')
  const bound = (socket.address() as AddressInfo).port
  await new Promise<void>((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()))
  return bound
}

async function confirmReleased(port: number): Promise<void> {
  const deadline = performance.now() + 3_000
  for (;;) {
    try {
      await bindAndRelease(port)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
      if (performance.now() >= deadline) throw new Error(`Port ${port} remained in use after stopping the managed service.`)
      await delay(50)
    }
  }
}

async function readHttp(url: URL, needle: string | undefined, signal: AbortSignal) {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(url, { agent: false, signal }, resolve).once('error', reject)
  })
  let sample = ''
  let found = !needle
  try {
    if (needle) {
      let overlap = ''
      response.setEncoding('utf8')
      for await (const chunk of response) {
        const piece = String(chunk)
        sample = (sample + piece).slice(0, 240)
        const text = overlap + piece
        if (text.includes(needle)) {
          found = true
          break
        }
        overlap = text.slice(Math.max(0, text.length - needle.length + 1))
      }
    }
    return { status: response.statusCode!, found, sample }
  } finally {
    response.destroy()
  }
}

async function waitForReady(port: number, readyPath: string | undefined, signal: AbortSignal) {
  const origin = `http://${HOST}:${port}`
  let lastError = 'Connection pending'
  for (;;) {
    signal.throwIfAborted()
    try {
      if (readyPath) {
        const result = await readHttp(localUrl(readyPath, origin), undefined, signal)
        if (result.status >= 200 && result.status < 300) return `HTTP ${result.status}`
        lastError = `HTTP ${result.status}`
      } else {
        const socket = connect({ host: HOST, port, signal })
        try {
          await once(socket, 'connect')
          return 'TCP connected'
        } finally {
          socket.destroy()
        }
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    try {
      await delay(70, undefined, { signal })
    } catch {
      throw new Error(`Readiness failed (${lastError}).`, { cause: signal.reason })
    }
  }
}

function pending(command: string): CheckCommandResult {
  return { command, passed: false, pending: true, exitCode: null, signalName: null, timedOut: false,
    rawOutput: '', summaryLines: [], failureScore: 1, durationMs: 0 }
}

export function prepareLiveChecks(input: LiveServerChecks) {
  const startCommand = input.startCommand.trim()
  const http = input.httpChecks ?? []
  const cli = (input.cliChecks ?? []).map((command) => command.trim())
  if (!startCommand || http.length + cli.length === 0 || cli.some((command) => !command)) {
    throw new Error('Provide a foreground start command and at least one HTTP or CLI check.')
  }
  if (input.readyTimeoutMs !== undefined && (!Number.isSafeInteger(input.readyTimeoutMs) || input.readyTimeoutMs < 1 || input.readyTimeoutMs > 2_147_483_647)) {
    throw new Error('readyTimeoutMs must be a positive timeout in milliseconds.')
  }
  if (input.readyPath !== undefined) localUrl(input.readyPath, `http://${HOST}`)
  for (const check of http) {
    localUrl(check.path, `http://${HOST}`)
    const status = check.expectedStatus ?? 200
    if (!Number.isInteger(status) || status < 100 || status > 599) throw new Error('Invalid expected HTTP status.')
  }
  const commands = [
    `Start ${startCommand} and wait for ${input.readyPath ? 'GET ' + input.readyPath : 'TCP readiness'}`,
    ...http.map((check) => `GET ${check.path} → ${check.expectedStatus ?? 200}${check.bodyIncludes ? ' containing ' + JSON.stringify(check.bodyIncludes) : ''}`),
    ...cli,
  ]

  async function run(signal: AbortSignal, deadlineAtMs: number, checkTimeoutMs: number) {
    const results = commands.map(pending)
    const workSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.ceil(deadlineAtMs - performance.now())))])
    workSignal.throwIfAborted()
    const port = await bindAndRelease(0)
    const origin = `http://${HOST}:${port}`
    const env = { ...process.env, HOST, PORT: String(port), BASE_URL: origin }
    const started = performance.now()
    const service = startManagedCommand(startCommand.replaceAll('{port}', String(port)), input.cwd, env)
    const running = AbortSignal.any([workSignal, service.stopped])
    let repairableFailure = false
    try {
      const readyTimer = AbortSignal.timeout(input.readyTimeoutMs ?? 15_000)
      try {
        const observation = await waitForReady(port, input.readyPath, AbortSignal.any([running, readyTimer]))
        results[0] = { ...results[0]!, pending: false, passed: true, failureScore: 0, observation,
          durationMs: Math.ceil(performance.now() - started) }
      } catch (error) {
        const detail = service.stopped.aborted ? String(service.stopped.reason) : String(error)
        results[0] = { ...results[0]!, pending: false, exitCode: service.exitCode,
          timedOut: readyTimer.aborted || workSignal.aborted, observation: detail,
          durationMs: Math.ceil(performance.now() - started), rawOutput: `${service.log}\n${detail}`, summaryLines: [service.log.slice(-450)].filter(Boolean) }
      }

      for (let index = 1; results[0]!.passed && index < commands.length && !running.aborted; index++) {
        const at = performance.now()
        const timer = AbortSignal.timeout(checkTimeoutMs)
        const probeSignal = AbortSignal.any([running, timer])
        const result = results[index]!
        const spec = http[index - 1]
        try {
          if (spec) {
            const response = await readHttp(localUrl(spec.path, origin), spec.bodyIncludes, probeSignal)
            const passed = response.status === (spec.expectedStatus ?? 200) && response.found
            const summary = !passed ? `Received HTTP ${response.status}${response.sample ? ' with ' + response.sample : ''}` : ''
            results[index] = { ...result, pending: false, passed, failureScore: passed ? 0 : 1,
              observation: `HTTP ${response.status}`, durationMs: Math.ceil(performance.now() - at),
              summaryLines: summary ? [summary] : [], rawOutput: passed ? '' : `${service.log}\n${result.command}\n${summary}` }
          } else {
            const client = startManagedCommand(result.command.replaceAll('{port}', String(port)), input.cwd, env)
            try {
              if (!client.stopped.aborted) await once(client.stopped, 'abort', { signal: probeSignal })
            } finally {
              await client.stop()
            }
            const passed = client.exitCode === 0
            results[index] = { ...result, pending: false, passed, failureScore: passed ? 0 : 1, exitCode: client.exitCode,
              durationMs: Math.ceil(performance.now() - at), summaryLines: client.log.split(/\r?\n/).filter(Boolean).slice(-2).map((line) => line.slice(0, 240)),
              outputTruncated: client.truncated, rawOutput: passed ? client.log : `${service.log}\n${client.log}` }
          }
        } catch (error) {
          results[index] = { ...result, pending: false, timedOut: timer.aborted || workSignal.aborted,
            observation: String(error), durationMs: Math.ceil(performance.now() - at),
            rawOutput: `${service.log}\n${result.command}\n${String(error)}`, summaryLines: [] }
        }
      }
      if (results[0]!.passed && service.stopped.aborted) {
        results[0] = { ...results[0]!, passed: false, failureScore: 1, observation: String(service.stopped.reason),
          rawOutput: service.log, summaryLines: ['Service exited after becoming ready.', service.log.slice(-450)].filter(Boolean) }
      }
      repairableFailure = service.stopped.aborted && service.exitCode !== null && !workSignal.aborted
    } finally {
      await service.stop()
      await confirmReleased(port)
    }

    signal.throwIfAborted()
    results[0] = { ...results[0]!, summaryLines: [...results[0]!.summaryLines, `Stopped service. Port ${port} released on ${HOST}.`] }
    const complete = !workSignal.aborted && results.every((result) => !result.pending && !result.timedOut)
    return { port, results, complete, repairableFailure, allPassed: complete && results.every((result) => result.passed),
      totalFailureScore: results.filter((result) => !result.passed).length, reusedCachedFailures: 0 }
  }

  return { commands, run }
}
