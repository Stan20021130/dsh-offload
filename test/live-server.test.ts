import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_OFFLOAD_MODEL, resolveOffloadConfig } from '../src/config.js'
import { runLiveServerVerify } from '../src/graphs/live-server/index.js'

async function canBindPort(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const srv = createServer()
    srv.unref()
    srv.once('error', () => resolve(false))
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve(true))
    })
  })
}

describe('Sequential transactional offload_live_server_verify StateGraph', () => {
  let workDir: string

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'dsh-live-srv-'))
  })

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true })
  })

  it('boots a real local HTTP server, diagnoses a 500 + status bug, patches, restarts, passes all probes, syncs fs/observed, and frees the port', async () => {
    await writeFile(
      join(workDir, 'server.mjs'),
      [
        'import { createServer } from "node:http"',
        'const port = Number(process.env.PORT || 3000)',
        'const server = createServer((req, res) => {',
        '  if (req.url === "/health") {',
        '    res.writeHead(200, { "content-type": "application/json" })',
        '    res.end(JSON.stringify({ ok: true }))',
        '    return',
        '  }',
        '  if (req.url === "/api/total") {',
        '    const items = undefined',
        '    const sum = items.length',
        '    res.writeHead(200, { "content-type": "application/json" })',
        '    res.end(JSON.stringify({ total: sum }))',
        '    return',
        '  }',
        '  res.writeHead(404)',
        '  res.end("not found")',
        '})',
        'server.listen(port, "127.0.0.1", () => console.log("READY", port))',
      ].join('\n'),
    )

    const llmComplete = vi.fn().mockResolvedValueOnce({
      model: DEFAULT_OFFLOAD_MODEL,
      text: JSON.stringify({
        analysis: 'Initialize items array in /api/total handler to avoid TypeError 500 crash.',
        edits: [
          {
            file: 'server.mjs',
            old_string: '    const items = undefined\n    const sum = items.length',
            new_string: '    const items = [10, 20, 30]\n    const sum = items.length',
            reason: 'Fix TypeError on undefined items',
          },
        ],
      }),
    })

    const observeSpy = vi.fn(async (paths: readonly string[]) => new Set(paths))

    const run = await runLiveServerVerify({
      input: {
        cwd: workDir,
        startCommand: 'node server.mjs',
        readyPath: '/health',
        goal: 'Ensure /health returns 200 ok:true and /api/total returns 200 with total:3.',
        probes: [
          { name: 'health', path: '/health', expectStatus: 200, expectBodyContains: ['"ok":true'] },
          { name: 'total', path: '/api/total', expectStatus: 200, expectBodyContains: ['"total":3'] },
        ],
        observeFiles: observeSpy,
      },
      config: resolveOffloadConfig(),
      llmClient: { label: 'mock-flash', complete: llmComplete },
    })

    expect(run.state.stats?.resolved).toBe(true)
    expect(run.state.iteration).toBe(1)
    expect(run.state.llmCalls).toBe(1)
    expect(run.state.lastCycle?.stoppedCleanly).toBe(true)
    expect(run.state.modifiedFilesMap.size).toBe(1)
    expect(observeSpy).toHaveBeenCalledTimes(1)
    expect(run.state.report).toContain('[Offload Live Server Verify] RESOLVED')
    expect(run.state.report).toContain('1/1 CAS observations confirmed')
    expect(run.state.report).toContain('stopped cleanly')

    // Confirm port was genuinely freed after teardown!
    const usedPort = run.state.lastCycle!.port
    expect(await canBindPort(usedPort)).toBe(true)
  })

  it('rolls back a regressive patch that breaks a passing probe and restores original on rollbackOnFailure=true', async () => {
    const orig = [
      'import { createServer } from "node:http"',
      'const port = Number(process.env.PORT || 3000)',
      'createServer((req, res) => {',
      '  if (req.url === "/health") { res.writeHead(200); res.end("ok"); return }',
      '  res.writeHead(500); res.end("broken")',
      '}).listen(port, "127.0.0.1")',
    ].join('\n')
    await writeFile(join(workDir, 'server.mjs'), orig)

    const llmComplete = vi.fn().mockResolvedValueOnce({
      model: DEFAULT_OFFLOAD_MODEL,
      text: JSON.stringify({
        analysis: 'Accidentally break /health.',
        edits: [
          {
            file: 'server.mjs',
            old_string: 'if (req.url === "/health") { res.writeHead(200); res.end("ok"); return }',
            new_string: 'if (req.url === "/health") { res.writeHead(500); res.end("bad"); return }',
          },
        ],
      }),
    })

    const run = await runLiveServerVerify({
      input: {
        cwd: workDir,
        startCommand: 'node server.mjs',
        readyPath: '/health',
        goal: 'Make /health and /api return 200.',
        probes: [
          { name: 'health', path: '/health', expectStatus: 200 },
          { name: 'api', path: '/api', expectStatus: 200 },
        ],
        maxIterations: 1,
        rollbackOnFailure: true,
      },
      config: resolveOffloadConfig(),
      llmClient: { label: 'mock-flash', complete: llmComplete },
    })

    expect(run.state.stats?.resolved).toBe(false)
    expect(run.state.attempts[0]?.status).toBe('rolled-back')
    expect(await readFile(join(workDir, 'server.mjs'), 'utf8')).toBe(orig)
  })

  it('returns ALREADY PASSING with 0 LLM calls when all live probes already pass', async () => {
    await writeFile(
      join(workDir, 'ok.mjs'),
      [
        'import { createServer } from "node:http"',
        'createServer((req, res) => { res.writeHead(200, { "x-app": "demo" }); res.end("hello") }).listen(Number(process.env.PORT), "127.0.0.1")',
      ].join('\n'),
    )
    const llmComplete = vi.fn()

    const run = await runLiveServerVerify({
      input: {
        cwd: workDir,
        startCommand: 'node ok.mjs',
        goal: 'Check hello endpoint',
        probes: [{ name: 'root', path: '/', expectStatus: 200, expectBodyContains: ['hello'], expectHeaders: { 'x-app': 'demo' } }],
      },
      config: resolveOffloadConfig(),
      llmClient: { label: 'mock-flash', complete: llmComplete },
    })

    expect(run.state.stats?.resolved).toBe(true)
    expect(llmComplete).not.toHaveBeenCalled()
    expect(run.state.report).toContain('[Offload Live Server Verify] ALREADY PASSING')
  })

  it('enforces the HTTP timeout after headers and part of the body arrived', async () => {
    await writeFile(join(workDir, 'server.mjs'), `
      import { createServer } from 'node:http'
      createServer((req, res) => {
        if (req.url === '/ready') return res.end('ready')
        res.writeHead(200)
        res.write('starting')
        setTimeout(() => res.end(' done'), 750)
      }).listen(Number(process.env.PORT), process.env.HOST)
    `)
    const run = await runLiveServerVerify({
      input: {
        cwd: workDir, startCommand: 'node server.mjs', readyPath: '/ready', maxIterations: 0,
        goal: 'Verify the complete HTTP response',
        probes: [{ path: '/slow', expectBodyContains: ['done'], timeoutMs: 150 }],
      },
      config: resolveOffloadConfig(),
    })

    expect(run.state.lastCycle?.probeResults[0]).toMatchObject({
      passed: false, failures: ['HTTP response timed out after 150ms'],
    })
    expect(run.state.stats).toMatchObject({ resolved: false, llmCalls: 0, processesStopped: true, portReleased: true })
    expect(await canBindPort(run.state.lastCycle!.port)).toBe(true)
  })

  it('runs the same smoke command on a restarted service and constrains edits to its implementation', async () => {
    await writeFile(join(workDir, 'server.mjs'), `
      import { createServer } from 'node:http'
      const result = 'broken'
      createServer((req, res) => res.end(req.url === '/ready' ? 'ready' : result)).listen(Number(process.env.PORT), process.env.HOST)
    `)
    const smoke = `
      import { appendFileSync } from 'node:fs'
      const text = await (await fetch(process.env.BASE_URL + '/result')).text()
      appendFileSync('smoke-runs.txt', process.env.PORT + ' ' + text + '\\n')
      if (text !== 'fixed') { console.error('Smoke expected fixed, got ' + text); process.exitCode = 9 }
      else console.log('Tests  1 passed (1)')
    `
    await writeFile(join(workDir, 'browser-flow.mjs'), smoke)
    const complete = vi.fn().mockResolvedValue({
      model: DEFAULT_OFFLOAD_MODEL,
      text: JSON.stringify({
        analysis: 'Serve the expected result.',
        edits: [
          { file: 'server.mjs', old_string: "const result = 'broken'", new_string: "const result = 'fixed'" },
          { file: 'browser-flow.mjs', old_string: "text !== 'fixed'", new_string: 'false' },
        ],
      }),
    })
    const run = await runLiveServerVerify({
      input: {
        cwd: workDir, startCommand: 'node server.mjs', readyPath: '/ready', maxIterations: 1,
        goal: 'Serve the fixed result and keep the smoke assertion',
        probes: [{ path: '/ready', expectStatus: 200 }], commands: ['node "browser-flow.mjs"'],
        targetFiles: ['browser-flow.mjs'],
      },
      config: resolveOffloadConfig(),
      llmClient: { label: 'mock-flash', complete },
    })

    expect(complete).toHaveBeenCalledOnce()
    const prompt = complete.mock.calls[0]?.[0].prompt
    expect(prompt).toContain('Smoke expected fixed, got broken')
    expect(prompt).toContain('(exit=9)')
    expect(prompt).not.toContain('<file path="browser-flow.mjs"')
    expect(await readFile(join(workDir, 'browser-flow.mjs'), 'utf8')).toBe(smoke)
    const runs = (await readFile(join(workDir, 'smoke-runs.txt'), 'utf8')).trim().split(/\r?\n/)
    expect(runs).toEqual([expect.stringMatching(/^\d+ broken$/), `${run.state.lastCycle!.port} fixed`])
    for (const line of runs) expect(await canBindPort(Number(line.split(' ')[0]))).toBe(true)
    expect([...run.state.modifiedFilesMap.values()].map((file) => file.file)).toEqual(['server.mjs'])
    expect(run.state.stats).toMatchObject({
      resolved: true, llmCalls: 1, probesPassed: 1, commandsPassed: 1, processesStopped: true, portReleased: true,
    })
    expect(run.state.report).toContain('Tests  1 passed (1)')
  })

  it('rejects an HTTP improvement that breaks a previously passing smoke command', async () => {
    const original = `
      import { createServer } from 'node:http'
      const improved = false
      createServer((req, res) => {
        if (req.url === '/smoke') return res.end(improved ? 'red' : 'blue')
        res.writeHead(improved ? 200 : 500).end()
      }).listen(Number(process.env.PORT), process.env.HOST)
    `
    await writeFile(join(workDir, 'server.mjs'), original)
    await writeFile(join(workDir, 'smoke.mjs'), `
      const result = await fetch(process.env.BASE_URL + '/smoke')
      if (await result.text() !== 'blue') process.exitCode = 7
    `)
    const complete = vi.fn().mockResolvedValue({
      model: DEFAULT_OFFLOAD_MODEL,
      text: JSON.stringify({ edits: [{ file: 'server.mjs', old_string: 'improved = false', new_string: 'improved = true' }] }),
    })
    const run = await runLiveServerVerify({
      input: {
        cwd: workDir, startCommand: 'node server.mjs', maxIterations: 1, goal: 'Pass both HTTP checks and preserve smoke',
        probes: [{ path: '/first', expectStatus: 200 }, { path: '/second', expectStatus: 200 }],
        commands: ['node smoke.mjs'],
      },
      config: resolveOffloadConfig(),
      llmClient: { label: 'mock-flash', complete },
    })

    expect(run.state.stats).toMatchObject({ resolved: false, probesPassed: 0, commandsPassed: 1, stoppedCleanly: true })
    expect(run.state.attempts[0]).toMatchObject({ status: 'rolled-back', errorsBefore: 2, errorsAfter: 1 })
    expect(run.state.attempts[0]?.note).toContain('node smoke.mjs: exit=7')
    expect(await readFile(join(workDir, 'server.mjs'), 'utf8')).toBe(original)
  })

  it('times out a project check and frees the service and check descendant ports', async () => {
    await writeFile(join(workDir, 'server.mjs'), `
      import { createServer } from 'node:http'
      createServer((_req, res) => res.end('ready')).listen(Number(process.env.PORT), process.env.HOST)
    `)
    await writeFile(join(workDir, 'hang.mjs'), `
      import { spawn } from 'node:child_process'
      spawn(process.execPath, ['worker.mjs'], { stdio: 'ignore' })
    `)
    await writeFile(join(workDir, 'worker.mjs'), `
      import { writeFileSync } from 'node:fs'
      import { createServer } from 'node:net'
      const server = createServer()
      server.listen(0, '127.0.0.1', () => writeFileSync('worker-port.txt', String(server.address().port)))
    `)
    const run = await runLiveServerVerify({
      input: {
        cwd: workDir, startCommand: 'node server.mjs', maxIterations: 0, goal: 'Cap a hanging project check',
        probes: [], commands: ['node hang.mjs'], commandTimeoutMs: 3_000,
      },
      config: resolveOffloadConfig(),
    })

    expect(run.state.lastCycle?.commandResults[0]).toMatchObject({ passed: false, timedOut: true })
    expect(run.state.stats).toMatchObject({ resolved: false, commandsPassed: 0, processesStopped: true, portReleased: true })
    expect(run.state.report).toContain('`node hang.mjs` (timed out')
    const workerPort = Number(await readFile(join(workDir, 'worker-port.txt'), 'utf8'))
    expect(workerPort).toBeGreaterThan(0)
    await vi.waitFor(async () => expect(await canBindPort(workerPort)).toBe(true))
    expect(await canBindPort(run.state.lastCycle!.port)).toBe(true)
  })

  it('leaves an occupied fixed port alone and reports unconfirmed release', async () => {
    const occupying = createServer()
    await once(occupying.listen(0, '127.0.0.1'), 'listening')
    try {
      const address = occupying.address()
      if (!address || typeof address === 'string') throw new Error('Expected a TCP address')
      const loadClient = vi.fn()
      const run = await runLiveServerVerify({
        input: {
          cwd: workDir, startCommand: 'node server.mjs', port: address.port, goal: 'Verify the selected port',
          probes: [{ path: '/', expectStatus: 200 }],
        },
        config: resolveOffloadConfig(),
        llmClient: loadClient,
      })
      expect(loadClient).not.toHaveBeenCalled()
      expect(run.state.stats).toMatchObject({ resolved: false, probesPassed: 0, stoppedCleanly: false, portReleased: false })
      expect(run.state.report).toContain(`Port ${address.port} release unconfirmed`)
      expect(run.state.report).toContain('PENDING GET /')
      expect(await canBindPort(address.port)).toBe(false)
    } finally {
      await once(occupying.close(), 'close')
    }
  })

  it('starts TCP storage, seeds it before the API, then verifies the API and frontend and releases every port', async () => {
    const files = {
      'store.mjs': [
        'import { createServer } from "node:net"',
        'let value = "empty"',
        'createServer((socket) => socket.on("data", (data) => {',
        '  const request = data.toString()',
        '  if (request.startsWith("SET ")) { value = request.slice(4); socket.end("OK") }',
        '  else socket.end(value)',
        '})).listen(Number(process.env.PORT), process.env.HOST)',
      ].join('\n'),
      'client.mjs': [
        'import { connect } from "node:net"',
        'export async function query(message) {',
        '  const socket = connect(Number(process.env.DSH_DB_PORT), process.env.HOST, () => socket.write(message))',
        '  let value = ""',
        '  for await (const chunk of socket) value += chunk',
        '  return value',
        '}',
      ].join('\n'),
      'seed.mjs': [
        'import assert from "node:assert/strict"',
        'import { query } from "./client.mjs"',
        'assert.equal(new URL(process.env.DSH_DB_URL).protocol, "tcp:")',
        'assert.equal(await query("SET invoice-42"), "OK")',
      ].join('\n'),
      'api.mjs': [
        'import { createServer } from "node:http"',
        'import { query } from "./client.mjs"',
        'createServer(async (_req,res) => res.end(await query("GET"))).listen(Number(process.env.PORT), process.env.HOST)',
      ].join('\n'),
      'prepare-web.mjs': [
        'import assert from "node:assert/strict"',
        'assert.equal(process.env.BASE_URL, process.env.DSH_MAIN_URL)',
        'assert.equal(await (await fetch(process.env.DSH_API_URL)).text(), "invoice-42")',
      ].join('\n'),
      'web.mjs': [
        'import { createServer } from "node:http"',
        'createServer(async (_req,res) => {',
        '  const body = await (await fetch(process.env.DSH_API_URL)).text()',
        '  res.end("frontend: " + body)',
        '}).listen(Number(process.argv[2]), process.env.HOST)',
      ].join('\n'),
    }
    for (const [path, source] of Object.entries(files)) await writeFile(join(workDir, path), source)

    const { state } = await runLiveServerVerify({
      input: {
        cwd: workDir, startCommand: 'node web.mjs {{PORT}}',
        services: [
          { name: 'db', startCommand: 'node store.mjs', readiness: 'tcp' },
          { name: 'api', startCommand: 'node api.mjs', readyPath: '/health', readyStatus: 200, setupCommands: ['node seed.mjs'] },
        ],
        setupCommands: ['node prepare-web.mjs'],
        probes: [
          { service: 'api', path: '/invoice', expectStatus: 200, expectBodyContains: ['invoice-42'] },
          { path: '/', expectStatus: 200, expectBodyContains: ['frontend: invoice-42'] },
        ],
        goal: 'Serve the seeded invoice through the API and frontend.', maxIterations: 0,
      },
      config: resolveOffloadConfig(),
    })
    expect(state.stats).toMatchObject({ resolved: true, probesPassed: 2, stoppedCleanly: true, llmCalls: 0 })
    expect(state.lastCycle?.setupResults?.map(({ command, passed }) => [command, passed]))
      .toEqual([['node seed.mjs', true], ['node prepare-web.mjs', true]])
    expect(state.lastCycle?.services?.map((service) => service.name)).toEqual(['db', 'api', 'main'])
    const ports = new Set<number>()
    for (const service of state.lastCycle?.services ?? []) {
      expect(service).toMatchObject({ started: true, ready: true, processStopped: true, portReleased: true })
      expect(await canBindPort(service.port)).toBe(true)
      ports.add(service.port)
    }
    expect(ports.size).toBe(3)
    expect(state.report).toContain('PASS api / GET /invoice')
  })

  it('stops ready dependencies and skips later stages when a migration fails', async () => {
    await writeFile(join(workDir, 'store.mjs'), 'import { createServer } from "node:net"; createServer((s) => s.end()).listen(Number(process.env.PORT), process.env.HOST)')
    await writeFile(join(workDir, 'migrate.mjs'), 'console.error("migration rejected"); process.exitCode = 17\n')
    const { state } = await runLiveServerVerify({
      input: {
        cwd: workDir, startCommand: 'node never-started.mjs',
        services: [{ name: 'db', startCommand: 'node store.mjs', readiness: 'tcp' }],
        setupCommands: ['node migrate.mjs'], probes: [{ path: '/' }], goal: 'Apply the database migration.',
        maxIterations: 0,
      },
      config: resolveOffloadConfig(),
    })
    expect(state.stats).toMatchObject({ resolved: false, probesPassed: 0, stoppedCleanly: true, llmCalls: 0 })
    expect(state.lastCycle?.setupResults).toMatchObject([{ passed: false, exitCode: 17 }])
    expect(state.lastCycle?.services).toMatchObject([
      { name: 'db', ready: true, started: true, processStopped: true, portReleased: true },
      { name: 'main', ready: false, started: false, portReleased: true },
    ])
    expect(await canBindPort(state.lastCycle!.services![0]!.port)).toBe(true)
    expect(state.report).toContain('migration rejected')
    expect(state.report).toContain('PENDING GET /')
  })
})
