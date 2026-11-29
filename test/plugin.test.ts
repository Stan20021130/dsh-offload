import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import type { LlmRuntime, ToolCallId } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolsService } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as dshOffload from '../src/index.js'

function mountMinimalSystemPrompt(ctx: Context): {
  readonly sections: Array<{ name: string; order: number; interpolate?: boolean; disposed: boolean }>
} {
  const sections: Array<{ name: string; order: number; interpolate?: boolean; disposed: boolean }> = []
  ctx.provide('systemPrompt' as never)
  ;(ctx as unknown as { set(k: string, v: unknown): void }).set('systemPrompt', {
    tools: () => () => {},
    section: (entry: { name: string; order: number; interpolate?: boolean }) => {
      const rec = { name: entry.name, order: entry.order, interpolate: entry.interpolate, disposed: false }
      sections.push(rec)
      return () => {
        rec.disposed = true
      }
    },
    context: () => () => {},
  })
  return { sections }
}

async function runTool(
  pipeline: ToolExecutionPipeline,
  name: string,
  args: unknown,
  callId = 'call-1',
) {
  const signal = new AbortController().signal
  const prepared = await pipeline.prepare({
    callId: callId as ToolCallId,
    name,
    arguments: args,
    signal,
  })
  if (prepared.kind !== 'dispatch') {
    return pipeline.complete(prepared.exec, prepared)
  }
  const dispatched = await pipeline.dispatch(prepared.exec)
  return pipeline.complete(prepared.exec, dispatched)
}

describe('dsh-offload v0.3 Cordis + DSH ToolsService integration', () => {
  let ctx: Context
  let workDir: string
  let promptSections: Array<{ name: string; order: number; interpolate?: boolean; disposed: boolean }>

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'dsh-plugin-v3-'))
    ctx = new Context()
    promptSections = mountMinimalSystemPrompt(ctx).sections
    ctx.plugin(ToolsService)
  })

  afterEach(async () => {
    await ctx.fiber.dispose()
    await rm(workDir, { recursive: true, force: true })
  })

  it.each([false, true])('repairs through offload_fix_loop, syncs fs/observed, and disposes cleanly (preset=%s)', async (usePreset) => {
    await writeFile(join(workDir, 'app.mjs'), 'export const answer = 41\n')
    if (usePreset) {
      await writeFile(join(workDir, '.dsh-offload.json'), JSON.stringify({ presets: { check: ['node verify.mjs'] } }))
    }
    await writeFile(
      join(workDir, 'verify.mjs'),
      'import { answer } from "./app.mjs"\nif (answer !== 42) { console.error(" FAIL app.mjs > answer\\nAssertionError: expected " + answer + " to be 42\\n ❯ app.mjs:1:1"); process.exit(1) }\nconsole.log("Tests  1 passed (1)")\n',
    )

    // Mount mock DSH `llm` service verifying unified `deepseek-flash` + `low` + no `maxTokens`
    const capturedLlmOpts: Array<Record<string, unknown>> = []
    ctx.provide('llm' as never)
    ;(ctx as unknown as { set(k: string, v: unknown): void }).set('llm', {
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
      async *stream(opts: Record<string, unknown>) {
        capturedLlmOpts.push(opts)
        const json = JSON.stringify({
          analysis: 'Set answer to 42.',
          edits: [{ file: 'app.mjs', old_string: 'answer = 41', new_string: 'answer = 42', reason: 'Fix expected answer' }],
        })
        yield { type: 'text-delta', index: 0, text: json }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    } as unknown as LlmRuntime)

    // Mount mock DSH `fs` service to verify post-edit `fs/observed` event emission
    const observed: Array<{ targetKey: string; version: string }> = []
    ctx.provide('fs' as never)
    ;(ctx as unknown as { set(k: string, v: unknown): void }).set('fs', {
      resolve: async (p: string) => ({ targetKey: p, displayPath: p }),
      stat: async () => ({ type: 'file', version: 'cas-v2' }),
    })
    ;(ctx as unknown as { on(e: string, cb: (t: { targetKey: string }, obs: { kind: string; version?: string }) => void): void }).on(
      'fs/observed',
      (t, obs) => {
        if (obs.kind === 'present' && typeof obs.version === 'string') {
          observed.push({ targetKey: t.targetKey, version: obs.version })
        }
      },
    )

    const fiber = ctx.plugin(dshOffload, {})
    const pipeline = new ToolExecutionPipeline(ctx)
    const res = await runTool(
      pipeline,
      'offload_fix_loop',
      {
        cwd: workDir,
        ...(usePreset ? { preset: 'check', mode: 'repair' } : { commands: ['node verify.mjs'] }),
        goal: 'Make verify.mjs pass',
      },
      'call-fix-1',
    )
    expect(ctx.tools.get('offload_fix_loop')).toBeDefined()

    expect(res.isError).toBe(false)
    const text = res.content[0]?.type === 'text' ? res.content[0].text : ''
    expect(text).toContain('[Offload Fix Loop] RESOLVED')
    expect(text).toContain('[observed: synced at latest version]')
    expect(text).toContain('Tests  1 passed (1)')
    expect(res.additionalContexts?.[0]?.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('final verification for its listed commands'),
    })
    expect(await readFile(join(workDir, 'app.mjs'), 'utf8')).toBe('export const answer = 42\n')

    // Confirm unified DeepSeek-V4.1-Flash policy: model=deepseek-flash, reasoningEffort=low, NO maxTokens!
    expect(capturedLlmOpts).toHaveLength(1)
    expect(capturedLlmOpts[0]?.['model']).toBe('deepseek-flash')
    expect(capturedLlmOpts[0]?.['reasoningEffort']).toBe('low')
    expect(capturedLlmOpts[0]?.['maxTokens']).toBeUndefined()
    expect(capturedLlmOpts[0]?.['max_tokens']).toBeUndefined()

    // Confirm DSH `fs/observed` emitted for modified file
    expect(observed).toHaveLength(1)
    expect(observed[0]?.version).toBe('cas-v2')

    // Confirm static boot-time systemPrompt sections were registered and dispose cleanly
    expect(promptSections.some((s) => s.name === 'tool:offload_fix_loop' && s.interpolate === false && !s.disposed)).toBe(true)
    expect(promptSections.some((s) => s.name === 'tool:offload_refactor_migrate' && s.interpolate === false && !s.disposed)).toBe(true)
    expect(promptSections.some((s) => s.name === 'tool:offload_live_server_verify' && s.interpolate === false && !s.disposed)).toBe(true)
    expect(ctx.tools.get('offload_refactor_migrate')).toBeDefined()
    expect(ctx.tools.get('offload_live_server_verify')).toBeDefined()
    expect(ctx.tools.get('offload_repro_and_fix')).toBeDefined()
    expect(promptSections.some((s) => s.name === 'tool:offload_repro_and_fix' && s.interpolate === false && !s.disposed)).toBe(true)

    // Clean Cordis disposal removes all tools and static prompt sections
    await fiber.dispose()
    expect(ctx.tools.get('offload_fix_loop')).toBeUndefined()
    expect(ctx.tools.get('offload_refactor_migrate')).toBeUndefined()
    expect(ctx.tools.get('offload_live_server_verify')).toBeUndefined()
    expect(ctx.tools.get('offload_repro_and_fix')).toBeUndefined()
    expect(promptSections.every((s) => s.disposed)).toBe(true)
  })

  it.each([true, false])('runs preset checks without an LLM route (all pass=%s)', async (passing) => {
    const original = 'export const answer = 41\n'
    await writeFile(join(workDir, 'app.mjs'), original)
    await writeFile(join(workDir, '.dsh-offload.json'), JSON.stringify({
      presets: { check: ['node first.mjs', 'node second.mjs'] },
    }))
    await writeFile(join(workDir, 'first.mjs'), passing ? 'process.exit(0)\n' : 'process.exit(9)\n')
    await writeFile(join(workDir, 'second.mjs'), 'console.log("Tests  1 passed (1)")\n')

    ctx.plugin(dshOffload, {})
    const result = await runTool(new ToolExecutionPipeline(ctx), 'offload_fix_loop', {
      cwd: workDir, preset: 'check', maxIterations: 2, ...(passing ? { mode: 'verify' } : {}),
    })
    expect(result.isError).toBe(false)
    expect(result.value).toMatchObject({ resolved: passing, iterations: 0, llmCalls: 0, modifiedFiles: [] })
    const report = result.content[0]?.type === 'text' ? result.content[0].text : ''
    expect(report).toContain(passing ? '[Offload Fix Loop] VERIFIED' : '[Offload Fix Loop] VERIFICATION FAILED')
    expect(report).toContain(passing ? 'PASS `node first.mjs` (exit=0' : 'FAIL `node first.mjs` (exit=9')
    expect(report).toContain('PASS `node second.mjs` (exit=0')
    expect(report.indexOf('node first.mjs')).toBeLessThan(report.indexOf('node second.mjs'))
    expect(await readFile(join(workDir, 'app.mjs'), 'utf8')).toBe(original)
    if (passing) {
      expect(result.additionalContexts?.[0]?.content[0]).toMatchObject({
        type: 'text', text: expect.stringContaining('final verification for its listed commands'),
      })
    } else {
      expect(result.additionalContexts?.[0]).toBeUndefined()
    }
  })

  it.each([
    { args: { preset: 'missing' }, message: 'Unknown check preset' },
    { args: { preset: 'check', commands: ['node verify.mjs'] }, message: 'exactly one' },
  ])('rejects ambiguous or unknown presets ($message)', async ({ args, message }) => {
    await writeFile(join(workDir, '.dsh-offload.json'), JSON.stringify({ presets: { check: ['node verify.mjs'] } }))
    ctx.plugin(dshOffload, {})
    const result = await runTool(new ToolExecutionPipeline(ctx), 'offload_fix_loop', { cwd: workDir, ...args })
    expect(result.isError).toBe(true)
    expect(result.content[0]?.type === 'text' ? result.content[0].text : '').toContain(message)
  })

  it.each(['reuse', 'truncated', 'other cwd', 'other command', 'later success', 'verify'] as const)(
    'runs the full preset with correctly scoped shell evidence (%s)',
    async (scenario) => {
      const observedCwd = scenario === 'other cwd' ? join(workDir, 'nested') : workDir
      await mkdir(observedCwd, { recursive: true })
      for (const cwd of new Set([workDir, observedCwd])) {
        await writeFile(join(cwd, '.dsh-offload.json'), JSON.stringify({
          presets: { check: ['node gate.mjs types', 'pnpm test', 'node gate.mjs build'] },
        }))
        await writeFile(join(cwd, 'package.json'), JSON.stringify({ name: 'preset-fixture', scripts: { test: 'node gate.mjs test' } }))
        await writeFile(join(cwd, 'app.mjs'), 'export const answer = 41\n')
        await writeFile(join(cwd, 'gate.mjs'), `
          import { appendFileSync } from 'node:fs'
          import { answer } from './app.mjs'
          const check = process.argv[2]
          appendFileSync('runs.log', check + '\\n')
          if (check === 'test' && answer !== 42) {
            console.error(' FAIL app.mjs > answer\\nAssertionError: expected ' + answer + ' to be 42\\n ❯ app.mjs:1:1\\nTests  1 failed (1)')
            process.exitCode = 9
          }
        `)
      }

      ctx.tools.register(defineTool({
        name: 'pwsh',
        description: 'Fixture shell with the reported working directory and stream metadata',
        parameters: { command: { type: 'string', required: true }, workdir: { type: 'string' } },
        output: {
          schema: { type: 'object', additionalProperties: false, properties: {
            cwd: { type: 'string', required: true },
            exitCode: { type: 'integer', required: true },
            stderr: { type: 'object', required: true, additionalProperties: false, properties: {
              text: { type: 'string', required: true }, truncated: { type: 'boolean', required: true },
            } },
          } },
          render: (_args, value) => [{ type: 'text', text: value.stderr.text }],
        },
        async execute() {
          const child = spawnSync(process.execPath, ['gate.mjs', 'test'], { cwd: observedCwd, encoding: 'utf8', windowsHide: true })
          if (child.status === null) throw child.error ?? new Error('Fixture shell did not complete')
          return { cwd: observedCwd, exitCode: child.status, stderr: { text: child.stderr, truncated: scenario === 'truncated' } }
        },
      }))

      const repair = vi.fn()
      ctx.provide('llm' as never)
      ;(ctx as unknown as { set(k: string, v: unknown): void }).set('llm', {
        listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
        async *stream() {
          repair()
          yield { type: 'text-delta', index: 0, text: JSON.stringify({
            edits: [{ file: 'app.mjs', old_string: 'answer = 41', new_string: 'answer = 42', reason: 'Return the expected value' }],
          }) }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      } as unknown as LlmRuntime)
      ctx.plugin(dshOffload, {})
      const pipeline = new ToolExecutionPipeline(ctx)
      const command = scenario === 'other command' ? 'pnpm  test' : 'pnpm test'
      const prior = await runTool(pipeline, 'pwsh', { command, workdir: workDir }, 'initial-shell')
      expect(prior.isError).toBe(false)
      expect(prior.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Tests  1 failed (1)') })
      const notice = prior.additionalContexts?.[0]?.content[0]
      expect(notice).toMatchObject({ type: 'text', text: expect.stringContaining(
        scenario === 'other command' ? '"commands":["pnpm  test"]' : '"preset":"check"',
      ) })
      expect(notice).toMatchObject({ type: 'text', text: expect.stringContaining(`"cwd":${JSON.stringify(observedCwd)}`) })

      if (scenario === 'later success') {
        await writeFile(join(workDir, 'app.mjs'), 'export const answer = 42\n')
        const success = await runTool(pipeline, 'pwsh', { command, workdir: workDir }, 'second-shell')
        expect(success.value).toMatchObject({ exitCode: 0 })
      }
      const fix = await runTool(pipeline, 'offload_fix_loop', {
        cwd: workDir, preset: 'check', mode: scenario === 'verify' ? 'verify' : 'repair', targetFiles: ['app.mjs'], maxIterations: 1,
      }, 'preset-repair')
      const shouldRepair = scenario !== 'verify' && scenario !== 'later success'
      expect(fix.isError).toBe(false)
      expect(fix.value).toMatchObject({
        resolved: scenario !== 'verify', reusedCachedFailures: scenario === 'reuse' ? 1 : 0,
        llmCalls: shouldRepair ? 1 : 0, modifiedFiles: shouldRepair ? ['app.mjs'] : [],
      })
      expect(repair).toHaveBeenCalledTimes(shouldRepair ? 1 : 0)
      const report = fix.content[0]?.type === 'text' ? fix.content[0].text : ''
      if (scenario === 'reuse') expect(report).toContain('Initial diagnosis reused 1 failed shell check')
      if (shouldRepair) {
        for (const command of ['node gate.mjs types', 'pnpm test', 'node gate.mjs build']) {
          expect(report).toContain(`PASS \`${command}\` (exit=0`)
        }
      }
      const calls = (await readFile(join(workDir, 'runs.log'), 'utf8')).trim().split(/\r?\n/)
      expect(calls).toEqual([
        ...(scenario === 'other cwd' ? [] : ['test']),
        ...(scenario === 'later success' ? ['test'] : []),
        'types', ...(scenario === 'reuse' ? [] : ['test']), 'build',
        ...(shouldRepair ? ['types', 'test', 'build'] : []),
      ])
      if (scenario === 'other cwd') expect(await readFile(join(observedCwd, 'runs.log'), 'utf8')).toBe('test\n')
    },
  )

  it.each([true, false])('runs migration through ToolsService and gates the completion notice (resolved=%s)', async (resolved) => {
    await writeFile(join(workDir, 'a.mjs'), 'export const a = oldCall(1)\n')
    await writeFile(join(workDir, 'b.mjs'), 'export const b = oldCall(2)\n')
    if (!resolved) await writeFile(join(workDir, 'c.mjs'), 'export const c = oldCall(3)\n')
    await writeFile(
      join(workDir, 'check.mjs'),
      'import { readFileSync } from "node:fs"\nfor (const f of ["a.mjs", "b.mjs"]) { if (readFileSync(f, "utf8").includes("oldCall(")) process.exit(1) }\nconsole.log("Tests  2 passed (2)")\n',
    )

    const capturedLlmOpts: Array<Record<string, unknown>> = []
    ctx.provide('llm' as never)
    ;(ctx as unknown as { set(k: string, v: unknown): void }).set('llm', {
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
      async *stream(opts: Record<string, unknown>) {
        capturedLlmOpts.push(opts)
        const json = JSON.stringify({
          analysis: 'Migrated a.mjs and b.mjs to newCall.',
          edits: [
            { file: 'a.mjs', old_string: 'oldCall(1)', new_string: 'newCall(1)', reason: 'Migrate a' },
            { file: 'b.mjs', old_string: 'oldCall(2)', new_string: 'newCall(2)', reason: 'Migrate b' },
          ],
        })
        yield { type: 'text-delta', index: 0, text: json }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    } as unknown as LlmRuntime)

    const observed: string[] = []
    ctx.provide('fs' as never)
    ;(ctx as unknown as { set(k: string, v: unknown): void }).set('fs', {
      resolve: async (p: string) => ({ targetKey: p, displayPath: p }),
      stat: async () => ({ type: 'file', version: 'cas-m1' }),
    })
    ;(ctx as unknown as { on(e: string, cb: (t: { targetKey: string }, obs: { kind: string }) => void): void }).on(
      'fs/observed',
      (t, obs) => {
        if (obs.kind === 'present') observed.push(t.targetKey)
      },
    )

    ctx.plugin(dshOffload, {})
    const pipeline = new ToolExecutionPipeline(ctx)
    const res = await runTool(
      pipeline,
      'offload_refactor_migrate',
      {
        cwd: workDir,
        rule: 'Replace oldCall(x) with newCall(x)',
        pattern: 'oldCall\\(',
        excludeFiles: ['check.mjs'],
        commands: ['node check.mjs'],
      },
      'call-mig-1',
    )

    expect(res.isError).toBe(false)
    const text = res.content[0]?.type === 'text' ? res.content[0].text : ''
    expect(text).toContain(resolved ? '[Offload Refactor Migrate] RESOLVED' : '[Offload Refactor Migrate] PARTIAL / UNRESOLVED')
    expect(text).toContain(resolved ? '0 matches remaining' : '1 match(es) remaining')
    expect(text).toContain('2/2 CAS observations confirmed')
    expect(text).toContain('all modified files are already observed')
    if (resolved) {
      expect(res.additionalContexts?.[0]?.content[0]).toMatchObject({
        type: 'text',
        text: expect.stringContaining('final verification for its listed commands'),
      })
    } else {
      expect(res.additionalContexts?.[0]).toBeUndefined()
    }
    expect(observed).toHaveLength(2)
    expect(capturedLlmOpts).toHaveLength(1)
    expect(capturedLlmOpts[0]?.['purpose']).toBe('offload-refactor-migrate')
    expect(capturedLlmOpts[0]?.['model']).toBe('deepseek-flash')
    expect(capturedLlmOpts[0]?.['reasoningEffort']).toBe('low')
    expect(capturedLlmOpts[0]?.['maxTokens']).toBeUndefined()
  })

  it('runs structural changes through ToolsService and sends present and absent observations', async () => {
    const oldPath = join(workDir, 'legacy.mjs')
    const newPath = join(workDir, 'replacement.mjs')
    await writeFile(oldPath, 'export const answer = 42\n')
    await writeFile(join(workDir, 'check.mjs'), [
      'import assert from "node:assert/strict"',
      'import { existsSync } from "node:fs"',
      'assert.notEqual(existsSync("legacy.mjs"), existsSync("replacement.mjs"))',
    ].join('\n'))
    const operations = [{ op: 'rename', file: 'legacy.mjs', to: 'replacement.mjs' }]
    ctx.provide('llm' as never)
    ;(ctx as unknown as { set(k: string, v: unknown): void }).set('llm', {
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
      async *stream() {
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ analysis: 'Rename the module.', fileChanges: operations }) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    } as unknown as LlmRuntime)
    ctx.provide('fs' as never)
    ;(ctx as unknown as { set(k: string, v: unknown): void }).set('fs', {
      resolve: async (path: string) => ({ targetKey: path, displayPath: path }),
      stat: async ({ targetKey }: { targetKey: string }) => stat(targetKey).then(
        () => ({ type: 'file', version: 'v1' }),
        (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error },
      ),
    })
    const observed = new Map<string, object>()
    ;(ctx as unknown as { on(event: string, observe: (target: { targetKey: string }, observation: object) => void): void })
      .on('fs/observed', (target, observation) => { observed.set(target.targetKey, observation) })
    ctx.plugin(dshOffload, {})
    const result = await runTool(new ToolExecutionPipeline(ctx), 'offload_fix_loop', {
      cwd: workDir, mode: 'change', commands: ['node check.mjs'], goal: 'Rename the module.', fileOperations: operations,
    })
    expect(result.isError).toBe(false)
    expect(result.value).toMatchObject({ resolved: true, iterations: 1, modifiedFiles: ['replacement.mjs', 'legacy.mjs'] })
    expect(observed.get(oldPath)).toEqual({ kind: 'absent' })
    expect(observed.get(newPath)).toEqual({ kind: 'present', version: 'v1' })
    expect(await readFile(newPath, 'utf8')).toBe('export const answer = 42\n')
  })

  it.each([true, false])('runs a smoke-only live check through ToolsService without a model route (pass=%s)', async (passing) => {
    await writeFile(join(workDir, 'server.mjs'), `
      import { createServer } from 'node:http'
      createServer((_req, res) => res.end(process.env.PORT)).listen(Number(process.env.PORT), process.env.HOST)
    `)
    await writeFile(join(workDir, 'verify.mjs'), `
      import assert from 'node:assert/strict'
      const url = new URL(process.env.BASE_URL)
      assert.equal(url.hostname, '127.0.0.1')
      assert.equal(url.port, process.env.PORT)
      assert.equal(await (await fetch(url)).text(), url.port)
      process.exitCode = ${passing ? 0 : 9}
    `)

    ctx.plugin(dshOffload, {})
    const result = await runTool(new ToolExecutionPipeline(ctx), 'offload_live_server_verify', {
      cwd: workDir, startCommand: 'node server.mjs', commands: ['node verify.mjs'],
      goal: 'Run the existing smoke check on the managed server',
      ...(passing ? {
        services: [{ name: 'api', startCommand: 'node server.mjs', readiness: 'http', readyStatus: 200 }],
      } : { maxIterations: 0 }),
    })
    expect(result.isError).toBe(false)
    expect(result.value).toMatchObject({
      resolved: passing, llmCalls: 0, iterations: 0, probesTotal: 0, commandsPassed: passing ? 1 : 0,
      commandsTotal: 1, processesStopped: true, portReleased: true, stoppedCleanly: true,
      services: (passing ? ['api', 'main'] : ['main']).map((name) => ({
        name, started: true, ready: true, processStopped: true, portReleased: true,
      })),
    })
    const report = result.content[0]?.type === 'text' ? result.content[0].text : ''
    expect(report).toContain(passing ? 'PASS `node verify.mjs` (exit=0' : 'FAIL `node verify.mjs` (exit=9')
    if (passing) {
      expect(result.additionalContexts?.[0]?.content[0]).toMatchObject({
        type: 'text', text: expect.stringContaining('managed shutdown and port release confirmed'),
      })
    } else {
      expect(result.additionalContexts?.[0]).toBeUndefined()
    }
  })

  it('captures command results through ToolsService with no model route when every attempt passes', async () => {
    await writeFile(join(workDir, 'stable.test.mjs'), `
      import assert from 'node:assert/strict'
      import test from 'node:test'
      test('receives the attempt seed', () => assert.ok(['9', '10'].includes(process.env.DSH_REPRO_SEED)))
    `)
    ctx.plugin(dshOffload, {})
    const result = await runTool(new ToolExecutionPipeline(ctx), 'offload_repro_and_fix', {
      cwd: workDir, reproCommand: 'node --test --test-reporter=tap stable.test.mjs', goal: 'The test accepts either capture seed',
      seed: 9, captureRuns: 2,
    }, 'call-command-repro')

    expect(result.isError).toBe(false)
    expect(result.value).toMatchObject({ reproduced: false, resolved: false, baselineRuns: 2, llmCalls: 0, modifiedFiles: [] })
    expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('2/2 command runs passed') })
    expect(result.additionalContexts?.[0]).toBeUndefined()
  })

  it.each([true, false])('replays the same Promise order through ToolsService (repair=%s)', async (repair) => {
    const file = join(workDir, 'search.mjs')
    const original = [
      'export function createSearchView(load) {',
      '  let version = 0',
      '  let visible = []',
      '  return {',
      '    async select(term) {',
      '      const request = ++version',
      '      const rows = await load(term)',
      repair ? '      visible = rows' : '      if (request === version) visible = rows',
      '    },',
      '    get rows() { return visible },',
      '  }',
      '}',
    ].join('\n')
    await writeFile(file, original)
    await writeFile(join(workDir, 'unrelated.mjs'), 'export const untouched = true\n')

    const plan = {
      kind: 'deferred', exportName: 'createSearchView', method: 'select', property: 'rows',
      steps: [
        { start: 'old' }, { start: 'new' },
        { resolve: 'new', value: ['new'], expected: ['new'] },
        { resolve: 'old', value: ['old'], expected: ['new'] },
      ],
    }
    const llmOptions: Record<string, unknown>[] = []
    ctx.provide('llm' as never)
    ;(ctx as unknown as { set(k: string, v: unknown): void }).set('llm', {
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
      async *stream(options: Record<string, unknown>) {
        llmOptions.push(options)
        const response = llmOptions.length === 1 ? plan : { edits: [
          { file: 'search.mjs', old_string: '      visible = rows', new_string: '      if (request === version) visible = rows', reason: 'Ignore older completions.' },
          { file: 'unrelated.mjs', old_string: 'untouched = true', new_string: 'untouched = false' },
        ] }
        yield { type: 'usage', usage: { inputTokens: 100, cacheReadTokens: 200, outputTokens: 30, reasoningTokens: 10 } }
        yield { type: 'text-delta', index: 0, text: JSON.stringify(response) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    } as unknown as LlmRuntime)

    const observed: string[] = []
    ctx.provide('fs' as never)
    ;(ctx as unknown as { set(k: string, v: unknown): void }).set('fs', {
      resolve: async (p: string) => ({ targetKey: p, displayPath: p }),
      stat: async () => ({ type: 'file', version: 'cas-repro' }),
    })
    ;(ctx as unknown as { on(e: string, cb: (t: { targetKey: string }) => void): void })
      .on('fs/observed', (target) => { observed.push(target.targetKey) })

    ctx.plugin(dshOffload, {})
    const result = await runTool(new ToolExecutionPipeline(ctx), 'offload_repro_and_fix', {
      cwd: workDir, entryFile: 'search.mjs',
      goal: 'After selecting "old" then "new", resolve "new" first and "old" last. The visible rows must stay ["new"].',
    }, 'call-repro-1')
    expect(result.isError).toBe(false)
    expect(result.value).toMatchObject({
      reproduced: repair, resolved: repair, baselineRuns: repair ? 1 : 5, verifiedRuns: repair ? 5 : 0,
      modifiedFiles: repair ? ['search.mjs'] : [],
      subagentUsage: { inputTokens: repair ? 200 : 100, outputTokens: repair ? 60 : 30 },
    })
    const report = result.content[0]?.type === 'text' ? result.content[0].text : ''
    if (repair) {
      expect(report).toContain('Assertion 2 after resolving "old"')
      expect(report).toContain('5/5 fresh Node processes passed')
      expect(report).toContain('Generated workspace reproduction files: 0.')
      expect(report).toContain('[observed: synced at latest version]')
      expect(report).toContain('-      visible = rows')
      expect(result.additionalContexts?.[0]?.content[0]).toMatchObject({
        type: 'text', text: expect.stringContaining('generated zero reproduction files'),
      })
    } else {
      expect(report).toContain('NOT REPRODUCED')
      expect(result.additionalContexts?.[0]).toBeUndefined()
    }
    expect(observed).toEqual(repair ? [file] : [])
    expect(await readFile(join(workDir, 'unrelated.mjs'), 'utf8')).toBe('export const untouched = true\n')
    expect(llmOptions).toHaveLength(repair ? 2 : 1)
    for (const options of llmOptions) {
      expect(options).toMatchObject({ purpose: 'offload-repro-and-fix', model: 'deepseek-flash', reasoningEffort: 'low' })
      expect(options['maxTokens']).toBeUndefined()
    }
  })

  it('resolves unified DeepSeek-V4.1-Flash config for both DSH providers and HTTP endpoints', () => {
    const resolved = dshOffload.resolveOffloadConfig()
    expect(resolved.llm.model).toBe('deepseek-flash')
    expect(resolved.llm.reasoningEffort).toBe('low')

    const fakeLlm = {
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
      stream: vi.fn(),
    } as unknown as LlmRuntime
    expect(dshOffload.resolveOffloadLlmClient(resolved.llm, { llm: fakeLlm })?.label).toBe(
      'dsh:deepseek-official/deepseek-flash',
    )

    const httpCfg = dshOffload.resolveOffloadConfig({
      llm: { endpoint: { baseUrl: 'https://api.deepseek.com/v1', apiKey: 'k' } },
    })
    expect(dshOffload.resolveOffloadLlmClient(httpCfg.llm)?.label).toBe('http:deepseek-flash')
  })

  it('attaches an official additionalContexts routing notice after a failing shell verification command without altering raw output', async () => {
    const rawFailure = ' FAIL  src/a.test.ts > math\nAssertionError: expected 1 to be 2\nTests  1 failed (1)\n[exit code: 1]'
    ctx.tools.register(
      defineTool({
        name: 'pwsh',
        description: 'mock shell',
        parameters: { command: { type: 'string', required: true } },
        output: {
          schema: { type: 'string' },
          render: (_a, v) => [{ type: 'text', text: v }],
        },
        async execute(args) {
          return args.command.includes('vitest') ? rawFailure : 'ok'
        },
      }),
    )

    ctx.plugin(dshOffload, {})
    const pipeline = new ToolExecutionPipeline(ctx)

    // Non-verification command -> NO routing notice
    const okRes = await runTool(pipeline, 'pwsh', { command: 'git status' }, 'call-sh-1')
    expect(okRes.additionalContexts).toBeUndefined()

    // Failing verification command -> leaves raw output untouched & attaches official additionalContexts notice
    const failRes = await runTool(
      pipeline,
      'pwsh',
      { command: 'pnpm exec vitest run src/a.test.ts 2>&1 | Select-Object -Last 80' },
      'call-sh-2',
    )
    expect(failRes.content[0]?.type === 'text' ? failRes.content[0].text : '').toBe(rawFailure)
    expect(failRes.additionalContexts).toHaveLength(1)
    const noticeText = failRes.additionalContexts?.[0]?.content[0]
    expect(noticeText?.type === 'text' ? noticeText.text : '').toContain('offload_fix_loop')
    expect(noticeText?.type === 'text' ? noticeText.text : '').toContain('"pnpm exec vitest run src/a.test.ts"')
  })

  it('skips routing notice when Main Agent just read the single failing implementation file (avoids S3 overhead)', async () => {
    const singleFailure = ' FAIL  src/a.test.ts > math\nAssertionError: expected 1 to be 2\nTests  1 failed (1)\n[exit code: 1]'
    const multiFailure = ' FAIL  src/a.test.ts > math\nAssertionError: expected 1 to be 2\nTests  2 failed (2)\n[exit code: 1]'
    ctx.tools.register(
      defineTool({
        name: 'read',
        description: 'mock read',
        parameters: { file_path: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute() {
          return 'export const x = 1'
        },
      }),
    )
    ctx.tools.register(
      defineTool({
        name: 'pwsh',
        description: 'mock shell',
        parameters: { command: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          return args.command.includes('multi') ? multiFailure : singleFailure
        },
      }),
    )

    ctx.plugin(dshOffload, {})
    const pipeline = new ToolExecutionPipeline(ctx)

    // Main Agent reads src/a.ts first
    await runTool(pipeline, 'read', { file_path: 'src/a.ts' }, 'call-read-1')

    // Single failure in src/a.test.ts (sibling of already-read src/a.ts) -> skip notice
    const singleRes = await runTool(pipeline, 'pwsh', { command: 'pnpm exec vitest run src/a.test.ts' }, 'call-sh-s1')
    expect(singleRes.additionalContexts).toBeUndefined()

    // Multi-failure in src/a.test.ts -> still attach notice
    const multiRes = await runTool(pipeline, 'pwsh', { command: 'pnpm exec vitest run src/a.test.ts --multi' }, 'call-sh-s2')
    expect(multiRes.additionalContexts).toHaveLength(1)
  })

  it('inherits read-only parent session prefix (system + tools + messages) for Prefix KV Cache sharing and rescues direct edit tool calls', async () => {
    const capturedOpts: Array<Record<string, unknown>> = []
    const fakeLlm = {
      listProviders: () => [{ id: 'local-gw', name: 'Local GW' }],
      async *stream(opts: Record<string, unknown>) {
        capturedOpts.push(opts)
        if (opts['system'] === 'Reproduction planner') {
          yield { type: 'text-delta', index: 0, text: '{"kind":"calls"}' }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        yield { type: 'usage', usage: { inputTokens: 120, cacheReadTokens: 8000, outputTokens: 90, reasoningTokens: 40 } }
        yield { type: 'text-delta', index: 0, text: '- `src/a.ts`: The comparison excluded zero. Accept zero.' }
        yield {
          type: 'tool-call-delta',
          index: 1,
          id: 'tc-rescue-1',
          name: 'edit',
          argumentsDelta: JSON.stringify({ file_path: 'src/a.ts', old_string: 'x > 0', new_string: 'x >= 0' }),
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      },
    } as unknown as LlmRuntime

    const parentSys = createSystemMessage('Exact parent system prompt')
    const parentUser = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix bug in src/a.ts' }] })
    const parentAssist = createAssistantMessage({
      source: { provider: 'local-gw', model: 'deepseek-v4.1-flash' },
      content: [{ type: 'tool-call', id: 'call-parent-1' as ToolCallId, name: 'offload_fix_loop', arguments: '{}' }],
    })
    const parentTools = [{ name: 'edit', description: 'edit file', inputSchema: { type: 'object' } }]

    const prefix = dshOffload.captureParentPrefix({
      callId: 'call-parent-1' as ToolCallId,
      rootCallId: 'call-parent-1' as ToolCallId,
      name: 'offload_fix_loop',
      arguments: {},
      token: Symbol('tok') as never,
      signal: new AbortController().signal,
      deferContext: () => {},
      concludeTurn: () => {},
      agent: {
        options: { provider: 'local-gw' },
        session: {
          id: 'sess-1',
          requestHeader: () => ({ config: { provider: 'local-gw', model: 'deepseek-v4.1-flash' }, tools: parentTools }),
          deriveMessages: () => [parentSys, parentUser, parentAssist],
        },
      } as never,
    })

    expect(prefix).toBeDefined()
    // 3 parent messages + 1 synthetic tool result closing `call-parent-1`
    expect(prefix?.prefixMessages).toHaveLength(4)
    expect(prefix?.prefixMessages[3]?.role).toBe('tool')

    const client = dshOffload.createDshLlmClient(fakeLlm, {
      provider: 'local-gw',
      model: 'deepseek-v4.1-flash',
      parentPrefix: prefix,
    })
    const plan = await client.complete({ system: 'Reproduction planner', prompt: 'Use the requested input.', responseMode: 'json' })
    expect(plan.text).toBe('{"kind":"calls"}')
    expect(capturedOpts[0]?.['system']).toBe('Reproduction planner')
    expect(capturedOpts[0]?.['tools']).toBeUndefined()
    expect(capturedOpts[0]?.['messages']).toHaveLength(1)
    capturedOpts.length = 0
    const res = await client.complete({ system: 'Patch system', prompt: 'Patch prompt' })

    // Exact KV-cache-preserving prefix: `system` omitted (leading parent system message kept), `tools` preserved!
    expect(capturedOpts).toHaveLength(1)
    expect(capturedOpts[0]?.['system']).toBeUndefined()
    expect(capturedOpts[0]?.['tools']).toEqual(parentTools)
    expect((capturedOpts[0]?.['messages'] as unknown[]).length).toBe(5)
    expect(res.usage?.cacheReadTokens).toBe(8000)

    // Rescued `edit` tool call converted cleanly into valid patch JSON
    const parsed = JSON.parse(res.text) as { edits: Array<{ file: string; old_string: string; new_string: string }> }
    expect(parsed.edits).toHaveLength(1)
    expect(parsed.edits[0]).toMatchObject({
      file: 'src/a.ts',
      old_string: 'x > 0',
      new_string: 'x >= 0',
      reason: 'The comparison excluded zero. Accept zero.',
    })
  })

  it('recovers from reflexive non-edit tool calls (e.g. read) via KV-cache-preserving continuation instead of cold-start fallback', async () => {
    const capturedOpts: Array<Record<string, unknown>> = []
    let turn = 0
    const fakeLlm = {
      listProviders: () => [{ id: 'local-gw', name: 'Local GW' }],
      async *stream(opts: Record<string, unknown>) {
        capturedOpts.push(opts)
        turn += 1
        if (turn === 1) {
          yield { type: 'usage', usage: { inputTokens: 4000, cacheReadTokens: 8000, outputTokens: 80, reasoningTokens: 40 } }
          yield {
            type: 'tool-call-delta',
            index: 0,
            id: 'tc-read-1',
            name: 'read',
            argumentsDelta: JSON.stringify({ file_path: 'src/a.ts' }),
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'usage', usage: { inputTokens: 80, cacheReadTokens: 12000, outputTokens: 110, reasoningTokens: 30 } }
        yield { type: 'text-delta', text: '- `src/a.ts`: Fix boundary check.' }
        yield {
          type: 'tool-call-delta',
          index: 0,
          id: 'tc-edit-2',
          name: 'edit',
          argumentsDelta: JSON.stringify({ file_path: 'src/a.ts', old_string: 'x > 0', new_string: 'x >= 0' }),
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      },
    } as unknown as LlmRuntime

    const parentSys = createSystemMessage('Exact parent system prompt')
    const parentUser = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix bug in src/a.ts' }] })
    const parentTools = [
      { name: 'read', description: 'read file', inputSchema: { type: 'object' } },
      { name: 'edit', description: 'edit file', inputSchema: { type: 'object' } },
    ]
    const client = dshOffload.createDshLlmClient(fakeLlm, {
      provider: 'local-gw',
      model: 'deepseek-v4.1-flash',
      parentPrefix: {
        provider: 'local-gw',
        parentModel: 'deepseek-v4.1-flash',
        tools: parentTools as never,
        prefixMessages: [parentSys, parentUser],
      },
    })

    const res = await client.complete({ system: 'Patch system', prompt: 'Patch prompt' })

    // Must stay on the exact KV-cached prefix (2nd call has system=undefined, same tools, +2 continuation msgs)
    expect(capturedOpts).toHaveLength(2)
    expect(capturedOpts[1]?.['system']).toBeUndefined()
    expect(capturedOpts[1]?.['tools']).toEqual(parentTools)
    expect((capturedOpts[1]?.['messages'] as unknown[]).length).toBe(5)
    expect(res.usage).toEqual({
      inputTokens: 4080,
      cacheReadTokens: 20000,
      outputTokens: 190,
      reasoningTokens: 70,
    })
    const parsed = JSON.parse(res.text) as { edits: Array<{ file: string; old_string: string; new_string: string }> }
    expect(parsed.edits).toHaveLength(1)
    expect(parsed.edits[0]).toMatchObject({ file: 'src/a.ts', old_string: 'x > 0', new_string: 'x >= 0' })
  })
})
