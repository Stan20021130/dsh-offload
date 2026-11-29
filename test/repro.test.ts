import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import * as moduleApi from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveOffloadConfig } from '../src/config.js'
import { runReproAndFix } from '../src/graphs/repro/index.js'

const callPlan = {
  kind: 'calls', exportName: 'total', cases: [{ args: [2, 3], expected: 6 }, { args: [4, 3], expected: 12 }],
}
const broken = '// Existing local edit\r\nexport function total(a,b){return a+b}\r\n'
const patch = {
  analysis: 'Compute the product.',
  edits: [{ file: 'total.mjs', old_string: 'return a+b', new_string: 'return a*b', reason: 'Use count × price.' }],
}

describe('offload_repro_and_fix', () => {
  let cwd: string
  let entry: string
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'dsh-repro-'))
    entry = join(cwd, 'total.mjs')
  })
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  function run(complete: Parameters<typeof runReproAndFix>[0]['llmClient']['complete'], options: {
    readonly commands?: readonly string[]
    readonly signal?: AbortSignal
    readonly observeFiles?: (paths: readonly string[]) => Promise<ReadonlySet<string>>
  } = {}) {
    return runReproAndFix({
      input: { cwd, entryFile: 'total.mjs', goal: 'Return the product of a and b.', verifyRuns: 3, ...options },
      config: resolveOffloadConfig({ fixLoop: { maxIterations: 1 } }),
      llmClient: { label: 'fixture', complete },
      signal: options.signal,
    })
  }

  it.each([
    { source: broken.replace('a+b', 'a*b'), plan: callPlan, message: '3/3 baseline runs', runs: 3 },
    { source: broken, plan: { ...callPlan, exportName: 'missing' }, message: 'Missing member missing', runs: 1 },
    { source: broken, plan: { unsupported: 'The expected result is unspecified.' }, message: 'The expected result is unspecified.', runs: 0 },
  ])('keeps the repair graph idle without a confirmed assertion failure ($message)', async ({ source, plan, message, runs }) => {
    await writeFile(entry, source)
    const complete = vi.fn(async () => ({ model: 'fixture', text: JSON.stringify(plan) }))
    const result = await run(complete)
    expect(result).toMatchObject({ reproduced: false, resolved: false, baselineRuns: runs, verifiedRuns: 0, modifiedFiles: [] })
    expect(result.report).toContain(message)
    expect(complete).toHaveBeenCalledTimes(1)
    expect(await readFile(entry, 'utf8')).toBe(source)
    expect(await readdir(cwd)).toEqual(['total.mjs'])
  })

  it('restores the original file when a requested project check fails after all fresh replays pass', async () => {
    await writeFile(entry, broken)
    const complete = vi.fn()
      .mockResolvedValueOnce({ model: 'fixture', text: JSON.stringify(callPlan) })
      .mockResolvedValueOnce({ model: 'fixture', text: JSON.stringify(patch) })
    const observeFiles = vi.fn()
    const result = await run(complete, { commands: ['node -e "process.exit(23)"'], observeFiles })
    expect(complete).toHaveBeenCalledTimes(2)
    expect(result).toMatchObject({ reproduced: true, resolved: false, baselineRuns: 1, verifiedRuns: 0, modifiedFiles: [] })
    expect(result.report).toContain('rolled-back')
    expect(result.report).toContain('exit=23')
    expect(observeFiles).not.toHaveBeenCalled()
    expect(await readFile(entry, 'utf8')).toBe(broken)
  })

  it('restores the original file on cancellation during a fresh replay', async () => {
    await writeFile(entry, broken)
    const controller = new AbortController()
    const hangingPatch = {
      edits: [{ file: 'total.mjs', old_string: 'return a+b', new_string: 'return new Promise(() => {})' }],
    }
    const complete = vi.fn()
      .mockResolvedValueOnce({ model: 'fixture', text: JSON.stringify(callPlan) })
      .mockResolvedValueOnce({ model: 'fixture', text: JSON.stringify(hangingPatch) })
    const pending = run(complete, { signal: controller.signal })
    const cancelled = expect(pending).rejects.toMatchObject({ code: 'ABORTED' })
    try {
      await vi.waitFor(async () => expect(await readFile(entry, 'utf8')).toContain('new Promise'), { timeout: 4000 })
    } finally {
      controller.abort()
      await cancelled
    }
    expect(await readFile(entry, 'utf8')).toBe(broken)
    expect(await readdir(cwd)).toEqual(['total.mjs'])
  })

  it('blocks workspace writes made by the module while evaluating a reproduction', async () => {
    const source = [
      'import { writeFileSync } from "node:fs"',
      'export function total(a,b){writeFileSync("extra.txt","unexpected");return a+b}',
    ].join('\n')
    await writeFile(entry, source)
    const complete = vi.fn().mockResolvedValue({ model: 'fixture', text: JSON.stringify(callPlan) })
    const result = await run(complete)
    expect(result).toMatchObject({ reproduced: false, resolved: false, baselineRuns: 1 })
    expect(result.report).toContain('restricted')
    expect(complete).toHaveBeenCalledTimes(1)
    expect(await readdir(cwd)).toEqual(['total.mjs'])
  })

  it.skipIf(typeof moduleApi.registerHooks !== 'function')('reproduces and repairs a TypeScript class scenario with a project alias', async () => {
    await mkdir(join(cwd, 'packages/cart/src'), { recursive: true })
    const base = 'packages/cart'
    await writeFile(join(cwd, base, 'package.json'), '{"type":"module"}')
    await writeFile(join(cwd, base, 'tsconfig.json'), '{"compilerOptions":{"module":"NodeNext","baseUrl":"./src","paths":{"@/*":["*"]}}}')
    await writeFile(join(cwd, base, 'src/pricing.ts'), 'export const subtotal = (quantity: number, price: number) => quantity + price\n')
    await writeFile(join(cwd, base, 'src/cart.ts'), [
      'import { subtotal } from "@/pricing"',
      'export default class Cart {',
      '  #total = 0',
      '  constructor(readonly price: number) {}',
      '  get total() { return this.#total }',
      '  async add(quantity: number) {',
      '    if (quantity < 0) throw new Error("Quantity must be non-negative")',
      '    this.#total += subtotal(quantity, this.price)',
      '    return this.total',
      '  }',
      '}',
    ].join('\n'))
    const complete = vi.fn()
      .mockResolvedValueOnce({ model: 'fixture', text: JSON.stringify({
        kind: 'scenario', exportName: 'default', initialize: 'construct', args: [3], steps: [
          { call: 'add', args: [2], expected: 6 },
          { call: 'add', args: [1] },
          { read: 'total', expected: 9 },
          { call: 'add', args: [-1], throws: 'Quantity' },
          { read: 'total', expected: 9 },
        ],
      }) })
      .mockResolvedValueOnce({ model: 'fixture', text: JSON.stringify({
        analysis: 'Compute a subtotal from quantity multiplied by price.',
        edits: [{ file: `${base}/src/pricing.ts`, old_string: 'quantity + price', new_string: 'quantity * price' }],
      }) })
    const result = await runReproAndFix({
      input: { cwd, entryFile: `${base}/src/cart.ts`, targetFiles: [`${base}/src/pricing.ts`],
        goal: 'Cart should multiply quantity by price and reject negative quantities.', verifyRuns: 3,
      },
      config: resolveOffloadConfig(), llmClient: { label: 'fixture', complete },
    })
    expect(result).toMatchObject({ reproduced: true, resolved: true, baselineRuns: 1, verifiedRuns: 3,
      modifiedFiles: [`${base}/src/pricing.ts`],
    })
    expect(result.report).toContain('Scenario step 1 expected 6, observed 5')
    expect(await readdir(join(cwd, base, 'src'))).toEqual(['cart.ts', 'pricing.ts'])
  })

  it.skipIf(typeof moduleApi.registerHooks !== 'function').each(['cts', 'ts'])('resolves tsconfig aliases inside a CommonJS .%s entry', async (ext) => {
    if (ext === 'ts') await writeFile(join(cwd, 'package.json'), '{"type":"commonjs"}')
    const entryFile = `total.${ext}`
    await writeFile(join(cwd, 'tsconfig.json'), '{"compilerOptions":{"module":"NodeNext","baseUrl":".","paths":{"@/pricing":["./pricing.cts"]}}}')
    await writeFile(join(cwd, entryFile), 'const { price } = require("@/pricing"); module.exports = (n: number) => price(n)\n')
    await writeFile(join(cwd, 'pricing.cts'), 'exports.price = (n: number) => n + 1\n')
    const complete = vi.fn()
      .mockResolvedValueOnce({ model: 'fixture', text: JSON.stringify({
        kind: 'calls', exportName: 'default', cases: [{ args: [3], expected: 6 }],
      }) })
      .mockResolvedValueOnce({ model: 'fixture', text: JSON.stringify({
        analysis: 'Double the price.',
        edits: [{ file: 'pricing.cts', old_string: 'n + 1', new_string: 'n * 2' }],
      }) })
    const result = await runReproAndFix({
      input: { cwd, entryFile, targetFiles: ['pricing.cts'], goal: 'Return twice the input.', verifyRuns: 2 },
      config: resolveOffloadConfig(), llmClient: { label: 'fixture', complete },
    })
    expect(result.report).toContain('Call 1 expected 6, observed 4')
    expect(result).toMatchObject({ reproduced: true, resolved: true, verifiedRuns: 2 })
  })

  const testFile = 'total.test.mjs'
  const testCommand = `node --test --test-reporter=tap ${testFile}`
  const existingTest = [
    'import assert from "node:assert/strict"',
    'import test from "node:test"',
    'import { appendFileSync, existsSync, readFileSync } from "node:fs"',
    'import { total } from "./total.mjs"',
    'const seed = Number(process.env.DSH_REPRO_SEED)',
    'const prior = existsSync("runs.log") ? readFileSync("runs.log", "utf8").trim().split(/\\r?\\n/).length : 0',
    'appendFileSync("runs.log", String(seed) + "\\n")',
    'test("existing equal operand case", () => assert.equal(total(2, 2), 4))',
    'test("intermittent product", () => {',
    '  const b = UNLUCKY ? 3 : 2',
    '  assert.equal(total(2, b), 2 * b)',
    '})',
    '',
  ].join('\r\n')
  const added = {
    name: 'multiplies unequal operands',
    append: 'test("multiplies unequal operands", () => assert.equal(total(2, 3), 6))',
  }

  function runCommand(complete: Parameters<typeof runReproAndFix>[0]['llmClient']['complete'], overrides: Partial<import('../src/graphs/repro/index.js').ReproCommandInput> = {}) {
    return runReproAndFix({
      input: { cwd, reproCommand: testCommand, goal: 'Return the product of a and b.', targetFiles: ['total.mjs'],
        captureRuns: 3, seed: 40, verifyRuns: 2, ...overrides },
      config: resolveOffloadConfig({ fixLoop: { maxIterations: 1 } }),
      llmClient: { label: 'fixture', complete },
    })
  }

  it('captures a failing seed and replays the existing case without an extra planning call', async () => {
    const source = existingTest.replace('UNLUCKY', 'seed === 41')
      .replace('const seed = Number(process.env.DSH_REPRO_SEED)', 'const seed = Number(process.env.DSH_REPRO_SEED)\r\nassert.equal(process.argv[2], String(seed))')
    await writeFile(entry, broken)
    await writeFile(join(cwd, testFile), source)
    const complete = vi.fn().mockResolvedValue({ model: 'fixture', text: JSON.stringify(patch) })
    const result = await runCommand(complete, { reproCommand: `node ${testFile} {{SEED}}` })

    expect(result).toMatchObject({ reproduced: true, resolved: true, baselineRuns: 2, verifiedRuns: 2, llmCalls: 1, modifiedFiles: ['total.mjs'] })
    expect(result.report).toContain('DSH_REPRO_SEED=41')
    expect(result.report).toContain(`node ${testFile} 41`)
    expect(result.report).toContain('Original test before repair — 2/2 replays matched')
    expect(result.report).toContain('Live replays after patch attempts — 2/2 passed')
    expect(await readFile(entry, 'utf8')).toBe(broken.replace('a+b', 'a*b'))
    expect(await readFile(join(cwd, testFile), 'utf8')).toBe(source)
    expect((await readFile(join(cwd, 'runs.log'), 'utf8')).trim().split(/\r?\n/)).toEqual(['40', '41', '41', '41', '41', '41'])
  })

  it.each([
    { command: testCommand, label: 'Every capture run passed.', baselineRuns: 3 },
    { command: 'node -e "process.exit(41)"', label: 'without a usable assertion failure', baselineRuns: 1 },
    { command: `node --test --test-name-pattern "unused name" --test-reporter=tap ${testFile}`,
      label: 'without a usable assertion failure', baselineRuns: 1 },
  ])('keeps capture without a real failing assertion out of repair ($label)', async ({ command, label, baselineRuns }) => {
    await writeFile(entry, broken)
    await writeFile(join(cwd, testFile), existingTest.replace('UNLUCKY', 'false'))
    const complete = vi.fn()
    const result = await runCommand(complete, { reproCommand: command })
    expect(result).toMatchObject({ reproduced: false, resolved: false, baselineRuns, llmCalls: 0, modifiedFiles: [] })
    expect(result.report).toContain(label)
    expect(complete).not.toHaveBeenCalled()
    expect(await readFile(entry, 'utf8')).toBe(broken)
  })

  it('infers the existing file, proves a new assertion there and observes both committed edits', async () => {
    const source = existingTest.replace('UNLUCKY', 'prior === 1')
    await writeFile(entry, broken)
    await writeFile(join(cwd, testFile), source)
    const complete = vi.fn()
      .mockResolvedValueOnce({ model: 'fixture', text: JSON.stringify(added) })
      .mockResolvedValueOnce({ model: 'fixture', text: JSON.stringify({ ...patch, edits: [
        ...patch.edits, { file: testFile, old_string: 'total(2, 3), 6', new_string: 'total(2, 3), 5' },
      ] }) })
    const observeFiles = vi.fn(async (paths: readonly string[]) => new Set(paths))
    const result = await runCommand(complete, {
      reproCommand: `node --test --test-name-pattern "intermittent product" --test-reporter=tap ${testFile}`,
      regressionCommand: testCommand, observeFiles,
    })

    expect(result).toMatchObject({ reproduced: true, resolved: true, baselineRuns: 2, verifiedRuns: 2, llmCalls: 2,
      modifiedFiles: ['total.mjs', testFile] })
    expect(result.report).toContain('Original test before repair — 0/1')
    expect(result.report).toContain('Appended test before repair — 2/2')
    expect(result.report).toContain(`Regression appended to existing test file \`${testFile}\``)
    expect(result.report).toContain(`+++ b/${testFile}`)
    expect(observeFiles).toHaveBeenCalledExactlyOnceWith([entry, join(cwd, testFile)])
    expect(await readFile(join(cwd, testFile), 'utf8')).toBe(source + '\r\n\r\n' + added.append + '\r\n')
    expect((await readdir(cwd)).sort()).toEqual(['runs.log', 'total.mjs', testFile])
    expect(complete.mock.calls[0]?.[0].responseMode).toBe('json')
  })

  it.each(['no failing assertion', 'no named pass', 'project check failure'] as const)('restores the existing test and implementation (%s)', async (failure) => {
    const source = existingTest.replace('UNLUCKY', 'prior === 1')
    await writeFile(entry, broken)
    await writeFile(join(cwd, testFile), source)
    const generated = failure === 'no failing assertion'
      ? added.append.replace('total(2, 3), 6', 'total(2, 2), 4')
      : failure === 'no named pass' ? `if (total(2, 3) !== 6) { ${added.append} }` : added.append
    const complete = vi.fn()
      .mockResolvedValueOnce({ model: 'fixture', text: JSON.stringify({ ...added, append: generated }) })
      .mockResolvedValueOnce({ model: 'fixture', text: JSON.stringify(patch) })
    const observeFiles = vi.fn()
    const result = await runCommand(complete, { testFile, commands: ['node -e "process.exit(23)"'], observeFiles })

    expect(result).toMatchObject({ reproduced: failure !== 'no failing assertion', resolved: false, baselineRuns: 2,
      verifiedRuns: 0, llmCalls: failure === 'no failing assertion' ? 1 : 2, modifiedFiles: [] })
    expect(result.report).toContain({ 'no failing assertion': 'did not reproduce its assertion twice',
      'no named pass': 'reporter did not confirm a pass', 'project check failure': 'exit=23' }[failure])
    expect(observeFiles).not.toHaveBeenCalled()
    expect(await readFile(entry, 'utf8')).toBe(broken)
    expect(await readFile(join(cwd, testFile), 'utf8')).toBe(source)
  })
})
