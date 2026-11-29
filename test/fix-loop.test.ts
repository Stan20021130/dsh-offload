import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_OFFLOAD_MODEL, resolveOffloadConfig } from '../src/config.js'
import {
  applyProposedEdits,
  buildUnifiedDiffsForFiles,
  localizeFailures,
  runFixLoop,
  synthesizeFastTestCommand,
  type CheckCommandResult,
} from '../src/graphs/fix-loop/index.js'
import type { OffloadLlmClient } from '../src/llm/client.js'

function failure(command: string, rawOutput: string): CheckCommandResult {
  return {
    command, rawOutput, passed: false, exitCode: 1, timedOut: false, signalName: null,
    durationMs: 0, failureScore: 1, summaryLines: [],
  }
}

describe('Sequential transactional offload_fix_loop StateGraph', () => {
  let workDir: string

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'dsh-fix-loop-'))
    await mkdir(join(workDir, 'src/utils'), { recursive: true })
    await mkdir(join(workDir, 'src/helper'), { recursive: true })
  })

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true })
  })

  it('runs fresh checks in verify mode even when an earlier failure is cached', async () => {
    const command = 'node green.mjs'
    await writeFile(join(workDir, 'green.mjs'), 'console.log("Tests  1 passed (1)")\n')
    const initialCachedChecks = new Map<string, CheckCommandResult>([[command, {
      command, passed: false, exitCode: 1, timedOut: false, signalName: null, durationMs: 0,
      failureScore: 1, summaryLines: [], rawOutput: 'Earlier failure',
    }]])

    const run = await runFixLoop({
      input: { cwd: workDir, commands: [command], mode: 'verify', initialCachedChecks },
      config: resolveOffloadConfig(),
    })
    expect(run.state.allPassed).toBe(true)
    expect(run.state.llmCalls).toBe(0)
    expect(run.state.checkResults[0]).toMatchObject({ exitCode: 0, summaryLines: ['Tests  1 passed (1)'] })
    expect(run.trace.find((node) => node.node === 'run_initial_checks')?.meta?.['reusedCachedFailures']).toBe(0)
  })

  it('keeps complete diff hunks and shows the original end of file', async () => {
    const file = 'src/long.ts'
    const resolvedPath = join(workDir, file)
    const longLine = 'x'.repeat(15_000)
    const diff = await buildUnifiedDiffsForFiles(
      workDir,
      [{ file, resolvedPath }],
      new Map([[resolvedPath, 'original']]),
      async () => longLine + '\n',
    )
    expect(diff).toContain('@@ -1,1 +1,1 @@')
    expect(diff).toContain('-original\n\\ No newline at end of file\n')
    expect(diff).toContain('+' + longLine + '\n')
  })

  it('deterministically traces failing test files -> 1-hop helper -> 2-hop core implementation file', async () => {
    await writeFile(
      join(workDir, 'src/utils/cookie.ts'),
      'export function parseCookie(raw: string) {\n  const idx = raw.lastIndexOf("=")\n  return raw.slice(idx + 1)\n}\n',
    )
    await writeFile(
      join(workDir, 'src/helper/session.ts'),
      'import { parseCookie } from "../utils/cookie"\nexport function getToken(h: string) {\n  return parseCookie(h)\n}\n',
    )
    await writeFile(
      join(workDir, 'src/helper/session.test.ts'),
      [
        'import { getToken } from "./session"',
        'test("preserves = in signed token", () => {',
        '  expect(getToken("sid=abc=def=")).toBe("abc=def=")',
        '})',
      ].join('\n'),
    )

    const fakeFailedCheck: CheckCommandResult = {
      command: 'vitest run src/helper/session.test.ts',
      passed: false,
      exitCode: 1,
      timedOut: false,
      signalName: null,
      durationMs: 120,
      failureScore: 1,
      summaryLines: ['Tests 1 failed (1)'],
      rawOutput: [
        ' FAIL  src/helper/session.test.ts > preserves = in signed token',
        'AssertionError: expected "" to be "abc=def="',
        ' ❯ src/helper/session.test.ts:3:37',
      ].join('\n'),
    }

    const loc = await localizeFailures({ cwd: workDir, checkResults: [fakeFailedCheck] })
    const implPaths = loc.implFiles.map((f) => f.file)
    expect(implPaths).toContain('src/helper/session.ts')
    expect(implPaths).toContain('src/utils/cookie.ts')
    expect(loc.testContextFiles.map((f) => f.file)).toContain('src/helper/session.test.ts')
    expect(loc.testContextFiles[0]?.content).toContain('expect(getToken("sid=abc=def="))')
  })

  it('protects test files when allowEditTests=false and preserves original CRLF line endings', async () => {
    await writeFile(join(workDir, 'src/utils/a.ts'), 'export const x = 1\r\nexport const y = 2\r\n')
    await writeFile(join(workDir, 'src/utils/a.test.ts'), 'expect(1).toBe(1)\n')

    const res = await applyProposedEdits({
      cwd: workDir,
      allowEditTests: false,
      edits: [
        {
          file: 'src/utils/a.test.ts',
          old_string: 'expect(1).toBe(1)',
          new_string: 'expect(true).toBe(true)',
        },
        {
          file: 'src/utils/a.ts',
          old_string: 'export const x = 1',
          new_string: 'export const x = 42',
          reason: 'Fix constant value',
        },
      ],
    })

    expect(res.appliedCount).toBe(1)
    expect(res.rejections).toHaveLength(1)
    expect(res.rejections[0]).toContain('refused edit to test file')
    const updated = await readFile(join(workDir, 'src/utils/a.ts'), 'utf8')
    expect(updated).toBe('export const x = 42\r\nexport const y = 2\r\n')
    expect(await readFile(join(workDir, 'src/utils/a.test.ts'), 'utf8')).toBe('expect(1).toBe(1)\n')
  })

  it('runs a sequential self-healing loop: rolls back a bad Round 1 regression patch, succeeds in Round 2, and emits fs/observed + unified diff', async () => {
    await writeFile(
      join(workDir, 'src/utils/math.mjs'),
      [
        'export function add(a, b) {',
        '  return a - b',
        '}',
        'export function mul(a, b) {',
        '  return a + b',
        '}',
      ].join('\n') + '\n',
    )
    await writeFile(
      join(workDir, 'check.mjs'),
      [
        'import { add, mul } from "./src/utils/math.mjs"',
        'let failed = 0',
        'if (add(2, 3) !== 5) { console.error(" FAIL src/utils/math.mjs > add\\nAssertionError: expected " + add(2, 3) + " to be 5\\n ❯ src/utils/math.mjs:2:3"); failed++ }',
        'if (mul(2, 3) !== 6) { console.error(" FAIL src/utils/math.mjs > mul\\nAssertionError: expected " + mul(2, 3) + " to be 6\\n ❯ src/utils/math.mjs:5:3"); failed++ }',
        'if (failed > 0) { console.log("Tests " + failed + " failed (" + (2 - failed) + " passed)"); process.exit(1) }',
        'console.log("Test Files  1 passed (1)")',
        'console.log("Tests  2 passed (2)")',
      ].join('\n') + '\n',
    )

    // Round 1 proposes a bad regression (introduces syntax error / keeps 2 failures -> rolled back!)
    // Round 2 fixes both functions cleanly -> all checks pass!
    const llmComplete = vi
      .fn<OffloadLlmClient['complete']>()
      .mockResolvedValueOnce({
        model: DEFAULT_OFFLOAD_MODEL,
        text: JSON.stringify({
          analysis: 'Trying wrong operator first',
          edits: [
            {
              file: 'src/utils/math.mjs',
              old_string: '  return a - b',
              new_string: '  return a / b',
              reason: 'Bad guess',
            },
          ],
        }),
      })
      .mockResolvedValueOnce({
        model: DEFAULT_OFFLOAD_MODEL,
        text: JSON.stringify({
          analysis: 'Both add and mul used the wrong operators.',
          edits: [
            {
              file: 'src/utils/math.mjs',
              old_string: '  return a - b',
              new_string: '  return a + b',
              reason: 'Use + in add()',
            },
            {
              file: 'src/utils/math.mjs',
              old_string: 'export function mul(a, b) {\n  return a + b\n}',
              new_string: 'export function mul(a, b) {\n  return a * b\n}',
              reason: 'Use * in mul()',
            },
          ],
        }),
      })

    const observeSpy = vi.fn(async (paths: readonly string[]) => new Set(paths))

    const run = await runFixLoop({
      input: {
        cwd: workDir,
        commands: ['node check.mjs'],
        goal: 'Fix math functions',
        maxIterations: 3,
        observeFiles: observeSpy,
      },
      config: resolveOffloadConfig(),
      llmClient: { label: 'mock-flash', complete: llmComplete },
    })

    expect(run.state.allPassed).toBe(true)
    expect(run.state.iteration).toBe(2)
    expect(run.state.llmCalls).toBe(2)
    expect(run.state.attempts[0]?.status).toBe('rolled-back')
    expect(run.state.attempts[1]?.status).toBe('resolved')
    // Second LLM call receives rolled-back history so it doesn't repeat the bad guess
    expect(llmComplete.mock.calls[1]?.[0].prompt).toContain('rolled-back')
    expect(observeSpy).toHaveBeenCalledTimes(1)
    expect(run.state.report).toContain('[Offload Fix Loop] RESOLVED')
    expect(run.state.report).toContain('[observed: synced at latest version]')
    expect(run.state.report).toContain('(exit=0,')
    expect(run.state.report.indexOf('Verification Receipt')).toBeLessThan(run.state.report.indexOf('Root Causes'))
    expect(run.state.report).toContain('Test Files  1 passed (1)')
    expect(run.state.report).toContain('-  return a - b')
    expect(run.state.report).toContain('+  return a * b')
  })

  it('cleanly rolls back all edits when iteration budget exhausts with zero net progress', async () => {
    const orig = 'export const val = 0\n'
    await writeFile(join(workDir, 'src/utils/fail.mjs'), orig)
    await writeFile(
      join(workDir, 'always-fail.mjs'),
      'import { val } from "./src/utils/fail.mjs"\nif (val !== 999) { console.error(" FAIL src/utils/fail.mjs > check\\nAssertionError: expected " + val + " to be 999\\n ❯ src/utils/fail.mjs:1:1"); process.exit(1) }\n',
    )

    const run = await runFixLoop({
      input: {
        cwd: workDir,
        commands: ['node always-fail.mjs'],
        maxIterations: 1,
      },
      config: resolveOffloadConfig(),
      llmClient: {
        label: 'mock-flash',
        complete: vi.fn().mockResolvedValue({
          model: DEFAULT_OFFLOAD_MODEL,
          text: JSON.stringify({
            analysis: 'Wrong guess',
            edits: [{ file: 'src/utils/fail.mjs', old_string: 'val = 0', new_string: 'val = 1' }],
          }),
        }),
      },
    })

    expect(run.state.allPassed).toBe(false)
    expect(await readFile(join(workDir, 'src/utils/fail.mjs'), 'utf8')).toBe(orig)
    expect(run.state.report).toContain('[Offload Fix Loop] PARTIAL / UNRESOLVED')
  })

  it('rolls back an interrupted round and reserves time to return its receipt', async () => {
    const file = 'src/app.mjs'
    const original = 'export const answer = 1\n'
    await writeFile(join(workDir, file), original)
    await writeFile(join(workDir, 'check.mjs'), [
      "import { answer } from './src/app.mjs'",
      "if (answer === 1) { console.error('Tests  3 failed'); process.exit(1) }",
      'setTimeout(() => {}, 30_000)',
    ].join('\n'))
    const run = await runFixLoop({
      input: { cwd: workDir, commands: ['node check.mjs'], targetFiles: [file] },
      config: resolveOffloadConfig({ fixLoop: { timeoutMs: 15_000 } }),
      startedAtMs: performance.now() - 9_000,
      llmClient: {
        label: 'mock-flash',
        async complete() {
          return {
            model: DEFAULT_OFFLOAD_MODEL,
            text: JSON.stringify({ edits: [{ file, old_string: 'answer = 1', new_string: 'answer = 2' }] }),
          }
        },
      },
    })
    expect(run.state.stopReason).toBe('budget')
    expect(run.state.incompleteChecks?.[0]?.timedOut).toBe(true)
    expect(run.state.currentFailureScore).toBe(3)
    expect(run.state.attempts[0]?.status).toBe('rolled-back')
    expect(run.state.report).toContain('TIMEOUT `node check.mjs`')
    expect(run.state.unifiedDiff).toBe('')
    expect(await readFile(join(workDir, file), 'utf8')).toBe(original)
  })

  it.each([1, 2])('reuses a failed observation once and live-verifies all %s configured command(s) after editing', async (occurrences) => {
    await writeFile(join(workDir, 'src/utils/v.mjs'), 'export const ok = false\n')
    await writeFile(
      join(workDir, 'count-runs.mjs'),
      [
        'import { appendFileSync } from "node:fs"',
        'import { ok } from "./src/utils/v.mjs"',
        'appendFileSync("runs.log", "1\\n")',
        'if (!ok) { console.error(" FAIL src/utils/v.mjs > check\\nAssertionError: expected false to be true\\n ❯ src/utils/v.mjs:1:1"); process.exit(1) }',
        'console.log("Tests  1 passed (1)")',
      ].join('\n') + '\n',
    )

    const cached = new Map<string, CheckCommandResult>([
      [
        'node count-runs.mjs',
        {
          command: 'node count-runs.mjs',
          passed: false,
          exitCode: 1,
          timedOut: false,
          signalName: null,
          durationMs: 0,
          failureScore: 1,
          summaryLines: ['Tests  1 failed (1)'],
          rawOutput: ' FAIL src/utils/v.mjs > check\nAssertionError: expected false to be true\n ❯ src/utils/v.mjs:1:1',
        },
      ],
    ])

    const run = await runFixLoop({
      input: {
        cwd: workDir,
        commands: Array<string>(occurrences).fill('node count-runs.mjs'),
        initialCachedChecks: cached,
      },
      config: resolveOffloadConfig(),
      llmClient: {
        label: 'mock-flash',
        complete: vi.fn().mockResolvedValue({
          model: DEFAULT_OFFLOAD_MODEL,
          text: JSON.stringify({
            analysis: 'Flip ok to true',
            edits: [{ file: 'src/utils/v.mjs', old_string: 'ok = false', new_string: 'ok = true' }],
          }),
        }),
      },
    })

    expect(run.state.allPassed).toBe(true)
    expect(run.state.stats?.reusedCachedFailures).toBe(1)
    const runLog = (await readFile(join(workDir, 'runs.log'), 'utf8')).trim().split('\n')
    expect(runLog).toHaveLength(2 * occurrences - 1)
  })

  it('anchors large (>450 line) impl files by failing-test symbols and promotes barrel re-export targets to Tier 1', async () => {
    await mkdir(join(workDir, 'src/barrel'), { recursive: true })
    const filler = Array.from({ length: 520 }, (_, i) => `export const pad_${i} = ${i}`).join('\n')
    await writeFile(
      join(workDir, 'src/barrel/bigImpl.ts'),
      `${filler}\nexport class BigRouter {\n  redirect = <T extends number = 302>(url: string, code?: T) => {\n    return code ?? 301\n  }\n}\nexport function computeChecksum(input: string) {\n  return input.length + 999\n}\n`,
    )
    await writeFile(join(workDir, 'src/barrel/index.ts'), "export { BigRouter, computeChecksum } from './bigImpl'\n")
    await writeFile(
      join(workDir, 'src/barrel/index.test.ts'),
      [
        "import { BigRouter, computeChecksum } from '.'",
        'test("redirect and checksum", () => {',
        '  expect(new BigRouter().redirect("/a")).toBe(302)',
        '  expect(computeChecksum("abc")).toBe(3)',
        '})',
      ].join('\n'),
    )

    const fakeFailedCheck: CheckCommandResult = {
      command: 'vitest run src/barrel/index.test.ts',
      passed: false,
      exitCode: 1,
      timedOut: false,
      signalName: null,
      durationMs: 80,
      failureScore: 1,
      summaryLines: ['Tests 1 failed (1)'],
      rawOutput: [
        ' FAIL  src/barrel/index.test.ts > redirect and checksum',
        'AssertionError: expected 301 to be 302',
        ' ❯ src/barrel/index.test.ts:3:42',
      ].join('\n'),
    }

    const loc = await localizeFailures({ cwd: workDir, checkResults: [fakeFailedCheck] })
    const big = loc.implFiles.find((f) => f.file === 'src/barrel/bigImpl.ts')
    expect(big).toBeDefined()
    expect(big?.isComplete).toBe(false)
    // Must anchor onto generic arrow class field (`redirect = <T...>`), NOT fall back to line 1!
    expect(big?.content).toContain('redirect = <T extends number = 302>')
    expect(big?.content).toContain('return code ?? 301')
    // Thin barrel index.ts must be demoted behind bigImpl.ts so it never steals a Tier-1 slot!
    const barrelIdx = loc.implFiles.findIndex((f) => f.file === 'src/barrel/index.ts')
    const implIdx = loc.implFiles.findIndex((f) => f.file === 'src/barrel/bigImpl.ts')
    expect(implIdx).toBe(0)
    expect(barrelIdx === -1 || barrelIdx > implIdx).toBe(true)
  })

  it('synthesizeFastTestCommand derives safe single-file commands for vitest/jest/pytest and ignores non-test tools', () => {
    expect(
      synthesizeFastTestCommand(
        ['pnpm exec tsc --noEmit', 'pnpm exec vitest run src/a.test.ts src/b.test.ts'],
        'src/a.test.ts',
      ),
    ).toBe('pnpm exec vitest run src/a.test.ts')

    expect(
      synthesizeFastTestCommand(['npx jest --config jest.unit.js a.test.ts b.test.ts'], 'b.test.ts'),
    ).toBe('npx jest --config jest.unit.js b.test.ts')

    expect(
      synthesizeFastTestCommand(['pytest -q tests/test_a.py tests/test_b.py'], 'tests/test_b.py'),
    ).toBe('pytest -q tests/test_b.py')

    expect(synthesizeFastTestCommand(['pnpm exec tsc --noEmit', 'pnpm test'], 'src/a.test.ts')).toBeUndefined()
  })

  it('uses the nearest inherited tsconfig and follows a workspace alias through a barrel', async () => {
    const pkg = 'packages/accounts'
    await mkdir(join(workDir, pkg, 'src/tests'), { recursive: true })
    await mkdir(join(workDir, pkg, 'src/codec'))
    await writeFile(join(workDir, 'tsconfig.json'), '{"compilerOptions":{"paths":{"@/*":["./src/utils/*"]}}}')
    await writeFile(join(workDir, 'src/utils/codec.ts'), 'export const encode = () => "wrong project"')
    await writeFile(join(workDir, pkg, 'tsconfig.json'), '{"extends":"./tsconfig.paths.json"}')
    await writeFile(join(workDir, pkg, 'tsconfig.paths.json'), '{"compilerOptions":{"baseUrl":"./src","paths":{"@/*":["*"]}}}')
    await writeFile(join(workDir, pkg, 'src/codec/index.ts'), 'export { encode } from "./encode.js"\n')
    await writeFile(join(workDir, pkg, 'src/codec/encode.ts'), 'export const encode = () => "from accounts"\n')
    await writeFile(join(workDir, pkg, 'src/tests/codec.test.ts'), 'import { encode } from "@/codec"\nexpect(encode()).toBe("encoded")\n')

    const command = `pnpm -C ${pkg} exec vitest run`
    const file = `${pkg}/src/tests/codec.test.ts`
    const localized = await localizeFailures({ cwd: workDir, checkResults: [
      failure(command, ' FAIL  src/tests/codec.test.ts > encoding\nAssertionError: expected "encoded"\n ❯ src/tests/codec.test.ts:2:1'),
    ] })
    expect(localized.testContextFiles[0]?.file).toBe(file)
    expect(localized.implFiles[0]?.file).toBe(`${pkg}/src/codec/encode.ts`)
    expect(localized.implFiles.map((item) => item.file)).not.toContain('src/utils/codec.ts')
    expect(synthesizeFastTestCommand([command], file, workDir)).toBe(`${command} src/tests/codec.test.ts`)
  })

  it('locates workspace Go package imports, Rust modules, Python src layouts, and qualified Java tests', async () => {
    const sources = {
      'goapp/go.mod': 'module example.org/goapp\n',
      'goapp/internal/billing/money.go': 'package billing\nfunc Total() int { return 0 }\n',
      'goapp/checks/billing_test.go': 'package checks\nimport "example.org/goapp/internal/billing"\n',
      'rustapp/Cargo.toml': '[package]\nname = "rustapp"\nversion = "0.1.0"\n',
      'rustapp/tests/ledger.rs': 'mod shared;\nuse rustapp::ledger::total;\n',
      'rustapp/tests/shared.rs': 'pub fn total() -> u32 { 0 }\n',
      'rustapp/src/ledger.rs': 'pub fn total() -> u32 { 0 }\n',
      'pyapp/pyproject.toml': '[project]\nname = "pyapp"\n',
      'pyapp/src/shop/ledger.py': 'def total(): return 0\n',
      'pyapp/tests/test_ledger.py': 'from shop.ledger import total\nassert total() == 1\n',
      'javaapp/pom.xml': '<project/>\n',
      'javaapp/src/main/java/example/billing/Order.java': 'package example.billing;\nclass Order {}\n',
      'javaapp/src/test/java/example/consumer/InvoiceTest.java': 'import example.billing.Order;\nclass InvoiceTest {}\n',
      'other/src/test/java/other/InvoiceTest.java': 'class InvoiceTest {}\n',
    }
    for (const [file, source] of Object.entries(sources)) {
      const path = join(workDir, file)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, source)
    }
    const cases = [
      {
        command: 'go -C goapp test -race ./...',
        raw: '--- FAIL: TestBilling (0.00s)\n    billing_test.go:2: expected 1 got 0\nFAIL',
        testFile: 'goapp/checks/billing_test.go', impl: 'goapp/internal/billing/money.go',
        fast: 'go -C goapp test -race ./checks',
      },
      {
        command: 'python -m pytest -q pyapp/tests',
        raw: 'FAILED pyapp/tests/test_ledger.py::test_ledger - AssertionError: expected 1',
        testFile: 'pyapp/tests/test_ledger.py', impl: 'pyapp/src/shop/ledger.py',
        fast: 'python -m pytest -q pyapp/tests/test_ledger.py',
      },
      {
        command: 'mvn -q test',
        raw: 'org.opentest4j.AssertionFailedError: expected: <2> but was: <1>\n  at org.junit.jupiter.api.Assertions.fail(Assertions.java:3)\n  at example.consumer.InvoiceTest.total(InvoiceTest.java:2)',
        testFile: 'javaapp/src/test/java/example/consumer/InvoiceTest.java', impl: 'javaapp/src/main/java/example/billing/Order.java',
        fast: 'mvn -q test -f javaapp/pom.xml -Dtest=example.consumer.InvoiceTest',
      },
    ]
    for (const item of cases) {
      const localized = await localizeFailures({ cwd: workDir, checkResults: [failure(item.command, item.raw)] })
      expect(localized.testContextFiles.map((file) => file.file), item.command).toContain(item.testFile)
      expect(localized.implFiles.map((file) => file.file), item.command).toContain(item.impl)
      expect(synthesizeFastTestCommand([item.command], item.testFile, workDir)).toBe(item.fast)
    }
    const rust = await localizeFailures({
      cwd: workDir, checkResults: [failure('cargo test --workspace', 'error[E0308]: mismatched types\n --> rustapp/tests/ledger.rs:1:1\n')],
    })
    expect(rust.testContextFiles.map((item) => item.file)).toContain('rustapp/tests/ledger.rs')
    expect(rust.implFiles.map((item) => item.file)).toContain('rustapp/src/ledger.rs')
    expect(rust.implFiles.map((item) => item.file)).not.toContain('rustapp/tests/shared.rs')
    expect(synthesizeFastTestCommand(['cargo test --workspace --locked'], 'rustapp/tests/ledger.rs', workDir))
      .toBe('cargo test --locked --manifest-path rustapp/Cargo.toml --test ledger')
  })

  it('follows a C++ include and uses an explicit focused command before the full suite', async () => {
    await mkdir(join(workDir, 'native/tests'), { recursive: true })
    await mkdir(join(workDir, 'native/include/project'), { recursive: true })
    await writeFile(join(workDir, 'native/tests/check.cpp'), '#include <project/math.hpp>\nint main() { return answer(); }\n')
    await writeFile(join(workDir, 'native/include/project/math.hpp'), 'inline int answer() { return 42; }\n')
    await writeFile(join(workDir, 'verify.mjs'), [
      'import { appendFileSync, readFileSync } from "node:fs"',
      'appendFileSync("runs.log", process.argv[2] + "\\n")',
      'if (readFileSync("native/include/project/math.hpp","utf8").includes("return 42;")) {',
      '  console.error("tests/check.cpp(2,8): error C2338: expected zero")',
      '  process.exit(1)',
      '}',
    ].join('\n'))
    const complete = vi.fn().mockResolvedValue({ model: 'fixture', text: JSON.stringify({
      analysis: 'Return success.', edits: [
        { file: 'native/include/project/math.hpp', old_string: 'return 42;', new_string: 'return 0;' },
      ],
    }) })
    const { state } = await runFixLoop({
      input: { cwd: workDir, commands: ['node verify.mjs full'], focusedCommands: { './native/tests/check.cpp': 'node verify.mjs focused' } },
      config: resolveOffloadConfig(), llmClient: { label: 'fixture', complete },
    })
    expect(state.allPassed).toBe(true)
    expect(complete.mock.calls[0]?.[0].prompt).toContain('native/include/project/math.hpp')
    expect(await readFile(join(workDir, 'runs.log'), 'utf8')).toBe('full\nfocused\nfull\n')
  })

  it.each([true, false])('validates a structural change on a passing baseline and restores it if checks fail (keep=%s)', async (keep) => {
    await writeFile(join(workDir, 'src/legacy.mjs'), 'export const value = 7\r\n')
    await writeFile(join(workDir, 'src/stale.mjs'), '// To remove\n')
    await writeFile(join(workDir, 'src/index.mjs'), 'export { value } from "./legacy.mjs"\n')
    const test = [
      'import assert from "node:assert/strict"',
      'import { existsSync } from "node:fs"',
      'import { value } from "./index.mjs"',
      'assert.equal(value, 7)',
      '// ADD CASES',
    ].join('\n')
    await writeFile(join(workDir, 'src/index.test.mjs'), test)
    const fileOperations = [
      { op: 'rename', file: 'src/legacy.mjs', to: 'src/modules/constants.mjs' },
      { op: 'create', file: 'src/modules/helpers/check.mjs' },
      { op: 'delete', file: 'src/stale.mjs' },
    ] as const
    const complete = vi.fn().mockResolvedValue({ model: 'fixture', text: JSON.stringify({
      analysis: 'Move the implementation and append a regression to the existing test.',
      fileChanges: [
        fileOperations[0],
        { ...fileOperations[1], content: 'export const isValid = true\n' },
        fileOperations[2],
      ],
      edits: [
        { file: 'src/index.mjs', old_string: '"./legacy.mjs"', new_string: '"./modules/constants.mjs"' },
        { file: 'src/index.test.mjs', old_string: '// ADD CASES', new_string: [
          'import { isValid } from "./modules/helpers/check.mjs"',
          'assert.equal(existsSync(new URL("./legacy.mjs", import.meta.url)), false)',
          'assert.equal(existsSync(new URL("./stale.mjs", import.meta.url)), false)',
          `assert.equal(isValid, ${keep})`,
        ].join('\n') },
      ],
    }) })
    const observeFiles = vi.fn().mockResolvedValue(new Set<string>())
    const { state } = await runFixLoop({
      input: { cwd: workDir, mode: 'change', goal: 'Move constants, add a helper, remove the unused file and cover it.',
        targetFiles: ['src/index.mjs', 'src/index.test.mjs'], fileOperations, allowEditTests: true, maxIterations: 1,
        commands: ['node src/index.test.mjs'], observeFiles,
      },
      config: resolveOffloadConfig(), llmClient: { label: 'fixture', complete },
    })
    expect(complete).toHaveBeenCalledTimes(1)
    expect(complete.mock.calls[0]?.[0]).toMatchObject({ responseMode: 'json' })
    expect(complete.mock.calls[0]?.[0].prompt).toContain('<file path="src/index.test.mjs"')
    expect(state.initialFailureScore).toBe(0)
    expect(state.allPassed).toBe(keep)
    if (keep) {
      expect(state.modifiedFilesMap.size).toBe(6)
      expect(state.unifiedDiff).toContain('--- /dev/null\n+++ b/src/modules/helpers/check.mjs')
      expect(state.unifiedDiff).toContain('--- a/src/stale.mjs\n+++ /dev/null')
      expect(await readFile(join(workDir, 'src/modules/constants.mjs'), 'utf8')).toBe('export const value = 7\r\n')
      expect(await readFile(join(workDir, 'src/index.test.mjs'), 'utf8')).toContain('assert.equal(isValid, true)')
      expect(observeFiles.mock.lastCall?.[1]).toEqual([join(workDir, 'src/legacy.mjs'), join(workDir, 'src/stale.mjs')])
    } else {
      expect(state.attempts[0]?.status).toBe('rolled-back')
      expect(state.report).toContain('Verification of rolled-back changes')
      expect(state.report).toContain('FAIL `node src/index.test.mjs` (exit=1')
      expect(state.modifiedFilesMap.size).toBe(0)
      expect(observeFiles).not.toHaveBeenCalled()
      expect(await readFile(join(workDir, 'src/index.mjs'), 'utf8')).toContain('"./legacy.mjs"')
      expect(await readFile(join(workDir, 'src/index.test.mjs'), 'utf8')).toBe(test)
      expect(await readFile(join(workDir, 'src/legacy.mjs'), 'utf8')).toBe('export const value = 7\r\n')
      expect(await readFile(join(workDir, 'src/stale.mjs'), 'utf8')).toBe('// To remove\n')
      await expect(stat(join(workDir, 'src/modules'))).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })

  it('rejects the entire transaction for a missing, colliding, or protected operation', async () => {
    await writeFile(join(workDir, 'src/a.ts'), 'export const a = 1\n')
    await writeFile(join(workDir, 'src/a.test.ts'), 'export const expected = 1\n')
    const edits = [{ file: 'src/a.ts', old_string: 'a = 1', new_string: 'a = 2' }]
    const fileOperations = [{ op: 'create', file: 'src/a.ts' }] as const
    const missing = await applyProposedEdits({ cwd: workDir, edits, fileOperations, allowEditTests: false })
    expect(missing.rejections[0]).toContain('Required create operation missing')
    const collision = await applyProposedEdits({ cwd: workDir, edits, fileOperations, allowEditTests: false,
      fileChanges: [{ ...fileOperations[0], content: 'collision' }],
    })
    expect(collision.appliedCount).toBe(0)
    const protectedOp = { op: 'delete', file: 'src/a.test.ts' } as const
    const protectedTest = await applyProposedEdits({ cwd: workDir, edits, allowEditTests: false,
      fileOperations: [protectedOp], fileChanges: [protectedOp],
    })
    expect(protectedTest.appliedCount).toBe(0)
    expect(await readFile(join(workDir, 'src/a.ts'), 'utf8')).toBe('export const a = 1\n')
    expect(await readFile(join(workDir, 'src/a.test.ts'), 'utf8')).toBe('export const expected = 1\n')
  })

  it('fits four primary files while preserving anchor lines and expanding the retried file', async () => {
    const files = [1, 2, 3, 4].map((index) => `src/module${index}.ts`)
    const source = Array.from({ length: 200 }, (_, index) => `const line${index + 1} = '${'x'.repeat(65)}'`).join('\n')
    for (const file of files) await writeFile(join(workDir, file), source)
    const checkResults: CheckCommandResult[] = [{
      command: 'tsc --noEmit',
      passed: false,
      exitCode: 2,
      timedOut: false,
      signalName: null,
      durationMs: 100,
      rawOutput: files.map((file, index) => `${file}(101,1): error TS2322: Invalid assignment in module ${index + 1}`).join('\n'),
      failureScore: files.length,
      summaryLines: [],
    }]
    const input = { cwd: workDir, checkResults, targetFiles: files }
    const first = await localizeFailures(input)
    const retry = await localizeFailures({ ...input, expandFiles: files.slice(0, 1) })
    for (const result of [first, retry]) {
      expect(result.implFiles.map((file) => file.file)).toEqual(files)
      expect(result.implFiles.reduce((chars, file) => chars + file.content.length, 0)).toBeLessThanOrEqual(28_000)
      expect(result.implFiles.every((file) => file.content.includes('const line101 ='))).toBe(true)
    }
    expect(first.implFiles[0]?.content.includes('const line70 =')).toBe(false)
    expect(retry.implFiles[0]?.content.includes('const line70 =')).toBe(true)
  })

  it.each([false, true])('keeps focused edits with isolated rollback (final full check times out: %s)', async (fullCheckTimesOut) => {
    await mkdir(join(workDir, 'mock'), { recursive: true })
    await writeFile(join(workDir, 'src/a.ts'), 'export const a = 0\n')
    await writeFile(join(workDir, 'src/a.test.ts'), 'import { a } from "./a"\nif (a !== 1) throw new Error("fail a")\n')
    await writeFile(join(workDir, 'src/b.ts'), 'export const b = 0\n')
    await writeFile(join(workDir, 'src/b.test.ts'), 'import { b } from "./b"\nif (b !== 2) throw new Error("fail b")\n')
    await writeFile(
      join(workDir, 'mock/vitest.mjs'),
      [
        'import { readFileSync } from "node:fs"',
        'const args = process.argv.slice(2).filter((x) => x.endsWith(".test.ts"))',
        'let fails = 0',
        'for (const t of args) {',
        '  if (t.includes("a.test.ts") && !readFileSync("src/a.ts", "utf8").includes("a = 1")) {',
        '    fails++',
        '    console.error(" FAIL  src/a.test.ts > checks a\\nAssertionError: expected 0 to be 1\\n ❯ src/a.test.ts:2:1")',
        '  }',
        '  if (t.includes("b.test.ts") && !readFileSync("src/b.ts", "utf8").includes("b = 2")) {',
        '    fails++',
        '    const actual = readFileSync("src/b.ts", "utf8").match(/b = (\\d+)/)?.[1]',
        '    console.error(" FAIL  src/b.test.ts > checks b\\nAssertionError: expected " + actual + " to be 2\\n ❯ src/b.test.ts:2:1")',
        '  }',
        '}',
        'if (fails > 0) { console.error(`Tests  ${fails} failed (${args.length})`); process.exit(1) }',
        fullCheckTimesOut ? 'if (args.length === 2) await new Promise((resolve) => setTimeout(resolve, 30_000))' : '',
        'console.log(`Test Files  ${args.length} passed (${args.length})`)',
      ].join('\n'),
    )

    const llmComplete = vi
      .fn()
      // 1. Focused on module a
      .mockResolvedValueOnce({
        model: DEFAULT_OFFLOAD_MODEL,
        text: JSON.stringify({
          analysis: 'Fix module a constant',
          edits: [{ file: 'src/a.ts', old_string: 'a = 0', new_string: 'a = 1', reason: 'Set a = 1' }],
        }),
      })
      // 2. Focused on module b -> bad edit, triggers ISOLATED rollback (a.ts MUST stay fixed!)
      .mockResolvedValueOnce({
        model: DEFAULT_OFFLOAD_MODEL,
        text: JSON.stringify({
          analysis: 'Wrong guess for b',
          edits: [{ file: 'src/b.ts', old_string: 'b = 0', new_string: 'b = 999', reason: 'Bad guess' }],
        }),
      })
      // 3. Retry on module b -> good edit
      .mockResolvedValueOnce({
        model: DEFAULT_OFFLOAD_MODEL,
        text: JSON.stringify({
          analysis: 'Fix module b constant',
          edits: [{ file: 'src/b.ts', old_string: 'b = 0', new_string: 'b = 2', reason: 'Set b = 2' }],
        }),
      })

    const config = resolveOffloadConfig()
    const run = await runFixLoop({
      input: {
        cwd: workDir,
        commands: ['node mock/vitest.mjs run src/a.test.ts src/b.test.ts'],
        goal: 'Fix both modules',
      },
      config: fullCheckTimesOut ? { ...config, fixLoop: { ...config.fixLoop, checkTimeoutMs: 900 } } : config,
      llmClient: { label: 'mock-flash', complete: llmComplete },
    })

    expect(run.state.allPassed).toBe(!fullCheckTimesOut)
    expect(run.state.llmCalls).toBe(3)
    expect(run.state.attempts.map((a) => a.status)).toEqual([
      'progressed', 'rolled-back', fullCheckTimesOut ? 'progressed' : 'resolved',
    ])
    if (fullCheckTimesOut) {
      expect(run.state.focusedCheckResults).toHaveLength(2)
      expect(run.state.report).toContain('Full verification pending')
      expect(run.state.report).toContain('2 focused checks passed')
      expect(run.state.report).toContain('TIMEOUT `node mock/vitest.mjs run src/a.test.ts src/b.test.ts`')
    }
    // Call 1 sees ONLY module a, Call 2 & 3 see ONLY module b
    expect(llmComplete.mock.calls[0]?.[0].prompt).toContain('Focused Module Mode: Fix ONLY the single failing module "src/a.test.ts"')
    expect(llmComplete.mock.calls[0]?.[0].prompt).not.toContain('src/b.ts')
    expect(llmComplete.mock.calls[2]?.[0].prompt).toContain('Focused Module Mode: Fix ONLY the single failing module "src/b.test.ts"')
    expect(llmComplete.mock.calls[2]?.[0].prompt).toContain('Earlier rounds kept changes in: src/a.ts')
    expect(llmComplete.mock.calls[2]?.[0].prompt).toContain('AssertionError: expected 999 to be 2')
    expect(llmComplete.mock.calls[2]?.[0].prompt).toContain('Rejected approach: Wrong guess for b')
    expect(await readFile(join(workDir, 'src/a.ts'), 'utf8')).toBe('export const a = 1\n')
    expect(await readFile(join(workDir, 'src/b.ts'), 'utf8')).toBe('export const b = 2\n')
  })

  it('keeps >=4 failing modules in bounded mini-batch mode (avoiding excessive serial LLM RTT overhead)', async () => {
    await mkdir(join(workDir, 'mock'), { recursive: true })
    for (let i = 1; i <= 4; i++) {
      await writeFile(join(workDir, `src/m${i}.ts`), `export const m${i} = 0\n`)
      await writeFile(
        join(workDir, `src/m${i}.test.ts`),
        `import { m${i} } from "./m${i}"\nif (m${i} !== ${i}) throw new Error("fail m${i}")\n`,
      )
    }
    await writeFile(
      join(workDir, 'mock/vitest.mjs'),
      [
        'import { appendFileSync, readFileSync } from "node:fs"',
        'appendFileSync("runs.log", process.argv.slice(2).join(" ") + "\\n")',
        'const args = process.argv.slice(2).filter((x) => x.endsWith(".test.ts"))',
        'let fails = 0',
        'for (let i = 1; i <= 4; i++) {',
        '  if (args.some((a) => a.includes(`m${i}.test.ts`)) && !readFileSync(`src/m${i}.ts`, "utf8").includes(`m${i} = ${i}`)) {',
        '    fails++',
        '    console.error(` FAIL  src/m${i}.test.ts > m${i}\\nAssertionError: expected 0 to be ${i}\\n ❯ src/m${i}.test.ts:2:1`)',
        '  }',
        '}',
        'if (fails > 0) { console.error(`Tests  ${fails} failed (${args.length})`); process.exit(1) }',
        'console.log(`Test Files  ${args.length} passed (${args.length})`)',
      ].join('\n'),
    )

    const llmComplete = vi.fn().mockResolvedValueOnce({
      model: DEFAULT_OFFLOAD_MODEL,
      text: JSON.stringify({
        analysis: 'Fix all 4 modules in one bounded mini-batch',
        edits: [1, 2, 3, 4].map((i) => ({
          file: `src/m${i}.ts`,
          old_string: `m${i} = 0`,
          new_string: `m${i} = ${i}`,
          reason: `Set m${i} = ${i}`,
        })),
      }),
    })

    const run = await runFixLoop({
      input: {
        cwd: workDir,
        commands: ['node mock/vitest.mjs run src/m1.test.ts src/m2.test.ts src/m3.test.ts src/m4.test.ts'],
      },
      config: resolveOffloadConfig(),
      llmClient: { label: 'mock-flash', complete: llmComplete },
    })

    expect(run.state.allPassed).toBe(true)
    expect(run.state.focusedQueue).toHaveLength(0)
    expect(run.state.llmCalls).toBe(1)
    expect(run.state.fullCycles).toBe(1)
    expect(llmComplete.mock.calls[0]?.[0].prompt).not.toContain('Focused Module Mode:')
  })
})
