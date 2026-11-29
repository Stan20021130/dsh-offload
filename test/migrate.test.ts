import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_OFFLOAD_MODEL, resolveOffloadConfig } from '../src/config.js'
import type { ProposedEdit } from '../src/graphs/fix-loop/types.js'
import {
  discoverAndBatchMigrationTargets,
  runRefactorMigrate,
} from '../src/graphs/migrate/index.js'

function patchReply(edits: readonly ProposedEdit[]) {
  return { model: DEFAULT_OFFLOAD_MODEL, text: JSON.stringify({ analysis: 'Migrate call sites.', edits }) }
}

describe('Sequential transactional offload_refactor_migrate StateGraph', () => {
  let workDir: string

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'dsh-migrate-'))
    await mkdir(join(workDir, 'src/handlers'), { recursive: true })
  })

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true })
  })

  it('discovers matching files in 0-Token scan, skips test files when allowEditTests=false, and packs into <=4-file batches', async () => {
    for (let i = 1; i <= 6; i++) {
      await writeFile(
        join(workDir, `src/handlers/h${i}.ts`),
        `export function run${i}() {\n  return legacyFetch('/api/${i}')\n}\n`,
      )
    }
    await writeFile(
      join(workDir, 'src/handlers/h1.test.ts'),
      `import { run1 } from './h1'\nlegacyFetch('/test')\n`,
    )
    await writeFile(join(workDir, 'src/handlers/unrelated.ts'), 'export const ok = true\n')
    await writeFile(join(workDir, 'src/handlers/def.ts'), 'export function modernFetch() { return legacyFetch("/inner") }\n')

    const res = await discoverAndBatchMigrationTargets({
      cwd: workDir,
      pattern: 'legacyFetch\\(',
      symbols: ['ok'], // broad symbol must NOT dilute explicit `pattern`
      excludeFiles: ['src/handlers/def.ts'],
      allowEditTests: false,
      batchMaxFiles: 4,
      batchMaxChars: 34_000,
    })

    expect(res.discoveredFiles).toHaveLength(6)
    expect(res.discoveredFiles).not.toContain('src/handlers/def.ts')
    expect(res.discoveredFiles).not.toContain('src/handlers/unrelated.ts')
    expect(res.discoveredFiles.every((f) => !f.endsWith('.test.ts'))).toBe(true)
    expect(res.batches).toHaveLength(2)
    expect(res.batches[0]?.files).toHaveLength(4)
    expect(res.batches[1]?.files).toHaveLength(2)
  })

  it('migrates 6 files in 2 sequential batches, heals a missed edge case in-graph, syncs fs/observed, and reports 0 residual matches', async () => {
    for (let i = 1; i <= 6; i++) {
      await writeFile(
        join(workDir, `src/handlers/h${i}.mjs`),
        `export function h${i}() {\n  return legacyApi(${i})\n}\n`,
      )
    }
    // Check script verifies all 6 files migrated to modernApi({ id: i })
    await writeFile(
      join(workDir, 'verify.mjs'),
      [
        'import { readFileSync } from "node:fs"',
        'let fails = 0',
        'for (let i = 1; i <= 6; i++) {',
        '  const txt = readFileSync(`src/handlers/h${i}.mjs`, "utf8")',
        '  if (!txt.includes(`modernApi({ id: ${i} })`)) {',
        '    fails++',
        '    console.error(` FAIL  src/handlers/h${i}.mjs > modernApi\\nAssertionError: h${i} not migrated\\n ❯ src/handlers/h${i}.mjs:2:1`)',
        '  }',
        '}',
        'if (fails > 0) { console.error(`Tests  ${fails} failed (6)`); process.exit(1) }',
        'console.log("Tests  6 passed (6)")',
      ].join('\n'),
    )

    const llmComplete = vi
      .fn()
      // Batch 1 (h1..h4): migrates all 4 cleanly
      .mockResolvedValueOnce({
        model: DEFAULT_OFFLOAD_MODEL,
        text: JSON.stringify({
          analysis: 'Migrated h1..h4 to modernApi options object.',
          edits: [1, 2, 3, 4].map((i) => ({
            file: `src/handlers/h${i}.mjs`,
            old_string: `return legacyApi(${i})`,
            new_string: `return modernApi({ id: ${i} })`,
            reason: `Migrate h${i} to modernApi`,
          })),
        }),
      })
      // Batch 2 (h5..h6): migrates h5 cleanly, deliberately makes a typo on h6 to exercise in-graph healing!
      .mockResolvedValueOnce({
        model: DEFAULT_OFFLOAD_MODEL,
        text: JSON.stringify({
          analysis: 'Migrated h5 and h6.',
          edits: [
            {
              file: 'src/handlers/h5.mjs',
              old_string: 'return legacyApi(5)',
              new_string: 'return modernApi({ id: 5 })',
              reason: 'Migrate h5',
            },
            {
              file: 'src/handlers/h6.mjs',
              old_string: 'return legacyApi(6)',
              new_string: 'return modernApi({ id: 999 })',
              reason: 'Migrate h6 (wrong id)',
            },
          ],
        }),
      })
      // In-graph Heal Round 1: fixes h6
      .mockResolvedValueOnce({
        model: DEFAULT_OFFLOAD_MODEL,
        text: JSON.stringify({
          analysis: 'Fix h6 id argument from 999 to 6.',
          edits: [
            {
              file: 'src/handlers/h6.mjs',
              old_string: 'return modernApi({ id: 999 })',
              new_string: 'return modernApi({ id: 6 })',
              reason: 'Correct h6 id to 6',
            },
          ],
        }),
      })

    const observeSpy = vi.fn(async (paths: readonly string[]) => new Set(paths.slice(0, -1)))

    const run = await runRefactorMigrate({
      input: {
        cwd: workDir,
        rule: 'Replace legacyApi(n) with modernApi({ id: n }) across all handler files.',
        pattern: 'legacyApi\\(',
        commands: ['node verify.mjs'],
        observeFiles: observeSpy,
      },
      config: resolveOffloadConfig(),
      llmClient: { label: 'mock-flash', complete: llmComplete },
    })

    expect(run.state.allPassed).toBe(true)
    expect(run.state.rolledBackAll).toBe(false)
    expect(run.state.batches).toHaveLength(2)
    expect(run.state.healIteration).toBe(1)
    expect(run.state.llmCalls).toBe(3)
    expect(run.state.residualMatches).toBe(0)
    expect(run.state.residualCheckComplete).toBe(true)
    expect(run.state.modifiedFilesMap.size).toBe(6)
    expect(observeSpy).toHaveBeenCalledTimes(1)
    expect(run.state.report).toContain('[Offload Refactor Migrate] RESOLVED')
    expect(run.state.report).toContain('Tests  6 passed (6)')
    expect(run.state.report).toContain('0 matches remaining')
    expect(run.state.report).toContain('5/6 CAS observations confirmed')
    expect(run.state.report).toContain('[CAS observation unconfirmed]')
    expect(run.state.report).not.toContain('all modified files are already observed')
    expect(await readFile(join(workDir, 'src/handlers/h6.mjs'), 'utf8')).toContain('modernApi({ id: 6 })')
  })

  it('atomically rolls back ALL migrated files when rollbackOnFailure=true and verification fails', async () => {
    const orig1 = 'export const a = oldFn(1)\n'
    const orig2 = 'export const b = oldFn(2)\n'
    await writeFile(join(workDir, 'src/handlers/a.mjs'), orig1)
    await writeFile(join(workDir, 'src/handlers/b.mjs'), orig2)
    await writeFile(join(workDir, 'fail.mjs'), 'console.error("Tests  1 failed (1)"); process.exit(1)\n')

    const run = await runRefactorMigrate({
      input: {
        cwd: workDir,
        rule: 'Replace oldFn(x) with newFn(x)',
        pattern: 'oldFn\\(',
        commands: ['node fail.mjs'],
        rollbackOnFailure: true,
        maxHealIterations: 0,
      },
      config: resolveOffloadConfig(),
      llmClient: {
        label: 'mock-flash',
        complete: vi.fn().mockResolvedValueOnce({
          model: DEFAULT_OFFLOAD_MODEL,
          text: JSON.stringify({
            analysis: 'Migrate a and b',
            edits: [
              { file: 'src/handlers/a.mjs', old_string: 'oldFn(1)', new_string: 'newFn(1)' },
              { file: 'src/handlers/b.mjs', old_string: 'oldFn(2)', new_string: 'newFn(2)' },
            ],
          }),
        }),
      },
    })

    expect(run.state.allPassed).toBe(false)
    expect(run.state.rolledBackAll).toBe(true)
    expect(run.state.modifiedFilesMap.size).toBe(0)
    expect(run.state.report).toContain('[Offload Refactor Migrate] ROLLED BACK')
    // Both files restored byte-for-byte to pre-migration snapshots!
    expect(await readFile(join(workDir, 'src/handlers/a.mjs'), 'utf8')).toBe(orig1)
    expect(await readFile(join(workDir, 'src/handlers/b.mjs'), 'utf8')).toBe(orig2)
  })

  it.each([false, true])('reports a residual despite green checks (rollback=%s)', async (rollbackOnFailure) => {
    const original = 'export const a = oldFn(1)\r\n'
    await writeFile(join(workDir, 'a.mjs'), original)
    await writeFile(join(workDir, 'b.mjs'), 'export const b = oldFn(2)\n')
    const complete = vi.fn().mockResolvedValue(patchReply([
      { file: 'a.mjs', old_string: 'oldFn(1)', new_string: 'newFn(1)' },
    ]))

    const { state } = await runRefactorMigrate({
      input: {
        cwd: workDir, rule: 'Replace oldFn', pattern: 'oldFn\\(',
        commands: ['node -e "process.exit(0)"'], rollbackOnFailure,
      },
      config: resolveOffloadConfig(),
      llmClient: { label: 'mock-flash', complete },
    })

    expect(state.allPassed).toBe(true)
    expect(state.stats?.resolved).toBe(false)
    expect(state.residualCheckComplete).toBe(true)
    expect(state.residualMatches).toBe(rollbackOnFailure ? 2 : 1)
    expect(state.rolledBackAll).toBe(rollbackOnFailure)
    expect(state.report).toContain(rollbackOnFailure ? 'Verification Results Before Rollback' : 'PARTIAL / UNRESOLVED')
    expect(await readFile(join(workDir, 'a.mjs'), 'utf8')).toBe(rollbackOnFailure ? original : original.replace('oldFn', 'newFn'))
  })

  it.each([32, 33])('runs every supported single-file batch with %i targets', async (fileCount) => {
    for (let i = 0; i < fileCount; i++) {
      await writeFile(join(workDir, 'src/handlers', 'h' + i + '.mjs'), 'export const value = oldFn(1)\n')
    }
    const complete = vi.fn(async ({ prompt }: { prompt: string }) => patchReply(
      [...prompt.matchAll(/<file path="([^"]+)"/g)].map((match) => ({
        file: match[1]!, old_string: 'oldFn(1)', new_string: 'newFn(1)',
      })),
    ))

    const { state } = await runRefactorMigrate({
      input: { cwd: workDir, rule: 'Replace oldFn', pattern: 'oldFn\\(', commands: ['node -e "process.exit(0)"'] },
      config: resolveOffloadConfig({ migrate: { batchMaxFiles: 1 } }),
      llmClient: { label: 'mock-flash', complete },
    })

    expect(complete).toHaveBeenCalledTimes(fileCount)
    expect(state.stats?.resolved).toBe(true)
    expect(state.residualMatches).toBe(0)
    expect(state.residualCheckComplete).toBe(true)
    expect(state.batches.every((batch) => batch.files.every((file) => file.content === '' && file.fingerprint))).toBe(true)
  })

  it('finds and migrates a target beyond 2,500 candidates and verifies zero residual matches', async () => {
    for (let offset = 0; offset < 2501; offset += 40) {
      await Promise.all(Array.from({ length: Math.min(40, 2501 - offset) }, (_, i) =>
        writeFile(join(workDir, 'src/handlers', `a${offset + i}.mjs`), 'export const unrelated = 0\n')))
    }
    const target = 'src/handlers/z-target.mjs'
    await writeFile(join(workDir, target), 'export const value = oldFn(1)\n')
    const { state } = await runRefactorMigrate({
      input: { cwd: workDir, rule: 'Replace oldFn', pattern: 'oldFn\\(', commands: ['node --check src/handlers/z-target.mjs'] },
      config: resolveOffloadConfig(),
      llmClient: { label: 'fixture', complete: async () => patchReply([
        { file: target, old_string: 'oldFn(1)', new_string: 'newFn(1)' },
      ]) },
    })
    expect(state.discoveredFiles).toEqual([target])
    expect(state.stats?.resolved).toBe(true)
    expect(state.residualMatches).toBe(0)
    expect(state.residualCheckComplete).toBe(true)
  })

  it('discovers a TypeScript reference through project references and aliases without selecting same-named locals', async () => {
    const files = {
      'tsconfig.json': JSON.stringify({ files: [], references: [{ path: './shared' }, { path: './app' }] }),
      'shared/tsconfig.json': JSON.stringify({ compilerOptions: { composite: true, module: 'ESNext', moduleResolution: 'Bundler' }, include: ['*.ts'] }),
      'shared/billing.ts': 'export const oldApi = (value: number) => value\nexport const newApi = (value: number) => value\n',
      'shared/index.ts': 'export { oldApi, newApi } from "./billing.js"\n',
      'app/tsconfig.json': JSON.stringify({ compilerOptions: { composite: true, module: 'ESNext', moduleResolution: 'Bundler',
        baseUrl: '.', paths: { '@billing': ['../shared/index.ts'] } }, references: [{ path: '../shared' }], include: ['*.ts'] }),
      'app/caller.ts': 'import { oldApi as charge } from "@billing"\nexport const bill = charge(42)\n',
      'app/namespace.ts': 'import * as billing from "@billing"\nexport const bill = billing.oldApi(42)\n',
      'app/local.ts': 'const oldApi = (value: number) => value * 2\nexport const bill = oldApi(42)\n',
      'verify.mjs': [
        'import assert from "node:assert/strict"',
        'import { readFileSync } from "node:fs"',
        'assert.match(readFileSync("app/caller.ts","utf8"), /newApi as charge/)',
        'assert.ok(readFileSync("app/namespace.ts","utf8").includes("billing.newApi(42)"))',
        'assert.ok(readFileSync("app/local.ts","utf8").includes("oldApi(42)"))',
      ].join('\n'),
    }
    await mkdir(join(workDir, 'shared'))
    await mkdir(join(workDir, 'app'))
    for (const [path, source] of Object.entries(files)) await writeFile(join(workDir, path), source)
    const complete = vi.fn(async () => patchReply([
      { file: 'app/caller.ts', old_string: 'oldApi as charge', new_string: 'newApi as charge' },
      { file: 'app/namespace.ts', old_string: 'billing.oldApi', new_string: 'billing.newApi' },
    ]))
    const { state } = await runRefactorMigrate({
      input: { cwd: workDir, rule: 'Replace uses of the exported billing contract.', scopeHints: ['app'],
        reference: { declarationFile: 'shared/billing.ts', exportName: 'oldApi', tsconfig: 'tsconfig.json' },
        commands: ['node verify.mjs'],
      },
      config: resolveOffloadConfig(), llmClient: { label: 'fixture', complete },
    })
    expect(state.discoveredFiles).toEqual(['app/caller.ts', 'app/namespace.ts'])
    expect(state.stats?.resolved).toBe(true)
    expect(state.modifiedFilesMap.size).toBe(2)
    expect(complete).toHaveBeenCalledTimes(1)
    expect(await readFile(join(workDir, 'app/local.ts'), 'utf8')).toBe(files['app/local.ts'])
  })

  it('detects a later batch changed on disk and protects the concurrent edit', async () => {
    await writeFile(join(workDir, 'a.mjs'), 'export const a = oldFn(1)\n')
    await writeFile(join(workDir, 'b.mjs'), 'export const b = oldFn(2)\n')
    const otherEdit = '// External change\nexport const b = oldFn(2)\n'
    const complete = vi.fn(async () => {
      await writeFile(join(workDir, 'b.mjs'), otherEdit)
      return patchReply([{ file: 'a.mjs', old_string: 'oldFn(1)', new_string: 'newFn(1)' }])
    })
    const { state } = await runRefactorMigrate({
      input: { cwd: workDir, rule: 'Replace oldFn', files: ['a.mjs', 'b.mjs'],
        commands: ['node --check a.mjs', 'node --check b.mjs'], rollbackOnFailure: true,
      },
      config: resolveOffloadConfig({ migrate: { batchMaxFiles: 1 } }), llmClient: { label: 'fixture', complete },
    })
    expect(complete).toHaveBeenCalledTimes(1)
    expect(state.stats?.resolved).toBe(false)
    expect(state.report).toContain('Migration source changed after discovery: b.mjs')
    expect(await readFile(join(workDir, 'a.mjs'), 'utf8')).toBe('export const a = oldFn(1)\n')
    expect(await readFile(join(workDir, 'b.mjs'), 'utf8')).toBe(otherEdit)
  })

  it('keeps an invalid scope from falling back to the workspace or claiming zero residual', async () => {
    await writeFile(join(workDir, 'a.mjs'), 'export const a = oldFn(1)\n')
    const complete = vi.fn()
    const { state } = await runRefactorMigrate({
      input: {
        cwd: workDir, rule: 'Replace oldFn', pattern: 'oldFn\\(', scopeHints: ['missing'],
        commands: ['node -e "process.exit(0)"'],
      },
      config: resolveOffloadConfig(),
      llmClient: { label: 'mock-flash', complete },
    })

    expect(complete).not.toHaveBeenCalled()
    expect(state.stats?.resolved).toBe(false)
    expect(state.residualCheckComplete).toBe(false)
    expect(state.report).toContain('Invalid scope hint: missing')
    expect(state.report).toContain('Residual count unknown')
  })

  it('rejects edits to another batch or an excluded file even when the check exits 0', async () => {
    for (const file of ['a.mjs', 'b.mjs', 'excluded.mjs']) await writeFile(join(workDir, file), 'oldFn(1)\n')
    const complete = vi.fn()
      .mockResolvedValueOnce(patchReply(['a.mjs', 'b.mjs', 'excluded.mjs'].map((file) => ({
        file, old_string: 'oldFn(1)', new_string: 'newFn(1)',
      }))))
      .mockResolvedValueOnce(patchReply([{ file: 'b.mjs', old_string: 'oldFn(1)', new_string: 'newFn(2)' }]))

    const { state } = await runRefactorMigrate({
      input: {
        cwd: workDir, rule: 'Replace oldFn', files: ['a.mjs', 'b.mjs'], excludeFiles: ['excluded.mjs'],
        commands: ['node -e "process.exit(0)"'],
      },
      config: resolveOffloadConfig({ migrate: { batchMaxFiles: 1 } }),
      llmClient: { label: 'mock-flash', complete },
    })

    expect(state.allPassed).toBe(true)
    expect(state.stats?.resolved).toBe(false)
    expect(state.batchAttempts[0]?.rejectedEdits).toBe(2)
    expect(state.report).toContain('2 rejected edits')
    expect(await readFile(join(workDir, 'b.mjs'), 'utf8')).toBe('newFn(2)\n')
    expect(await readFile(join(workDir, 'excluded.mjs'), 'utf8')).toBe('oldFn(1)\n')
  })

  it.each(['explicit files', 'scanned scope'])('limits heal edits to the %s and respects exclusions', async (mode) => {
    await writeFile(join(workDir, 'a.mjs'), 'oldFn(1)\n')
    await writeFile(join(workDir, 'helper.mjs'), 'export const configured = false\n')
    await writeFile(join(workDir, 'excluded.mjs'), 'export const configured = false\n')
    await writeFile(join(workDir, 'check.mjs'), [
      'import { readFileSync } from "node:fs"',
      'process.exit(readFileSync("a.mjs", "utf8").includes("newFn(2)") ? 0 : 1)',
    ].join('\n'))
    const complete = vi.fn()
      .mockResolvedValueOnce(patchReply([{ file: 'a.mjs', old_string: 'oldFn(1)', new_string: 'newFn(1)' }]))
      .mockResolvedValueOnce(patchReply([
        { file: 'a.mjs', old_string: 'newFn(1)', new_string: 'newFn(2)' },
        { file: 'helper.mjs', old_string: 'false', new_string: 'true' },
        { file: 'excluded.mjs', old_string: 'false', new_string: 'true' },
      ]))

    const { state } = await runRefactorMigrate({
      input: {
        cwd: workDir, rule: 'Move to newFn(2) and update the helper when in scope',
        ...(mode === 'explicit files' ? { files: ['a.mjs'] } : { pattern: 'oldFn\\(' }),
        excludeFiles: ['excluded.mjs', 'check.mjs'],
        commands: ['node check.mjs'],
      },
      config: resolveOffloadConfig(),
      llmClient: { label: 'mock-flash', complete },
    })

    expect(state.stats?.resolved).toBe(true)
    expect(state.healAttempts[0]?.status).toBe('resolved')
    expect(await readFile(join(workDir, 'a.mjs'), 'utf8')).toBe('newFn(2)\n')
    expect(await readFile(join(workDir, 'helper.mjs'), 'utf8')).toContain(mode === 'explicit files' ? 'false' : 'true')
    expect(await readFile(join(workDir, 'excluded.mjs'), 'utf8')).toContain('false')
  })

  it.each(['ABORTED', 'TIMEOUT'])('restores earlier batches when the graph exits with %s', async (code) => {
    const original = 'oldFn(1)\r\n'
    await writeFile(join(workDir, 'a.mjs'), original)
    await writeFile(join(workDir, 'b.mjs'), original)
    const controller = new AbortController()
    const complete = vi.fn()
      .mockResolvedValueOnce(patchReply([{ file: 'a.mjs', old_string: 'oldFn(1)', new_string: 'newFn(1)' }]))
      .mockImplementationOnce(async () => {
        expect(await readFile(join(workDir, 'a.mjs'), 'utf8')).toBe('newFn(1)\r\n')
        if (code === 'TIMEOUT') await vi.advanceTimersByTimeAsync(240_000)
        else controller.abort('cancel after first batch')
        return patchReply([{ file: 'b.mjs', old_string: 'oldFn(1)', new_string: 'newFn(1)' }])
      })

    if (code === 'TIMEOUT') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await expect(runRefactorMigrate({
        input: {
          cwd: workDir, rule: 'Replace oldFn', files: ['a.mjs', 'b.mjs'],
          commands: ['node -e "process.exit(0)"'], rollbackOnFailure: true,
        },
        config: resolveOffloadConfig({ migrate: { batchMaxFiles: 1 } }),
        llmClient: { label: 'mock-flash', complete },
        signal: controller.signal,
      })).rejects.toMatchObject({ code })
    } finally {
      vi.useRealTimers()
    }
    expect(complete).toHaveBeenCalledTimes(2)
    expect(await readFile(join(workDir, 'a.mjs'), 'utf8')).toBe(original)
    expect(await readFile(join(workDir, 'b.mjs'), 'utf8')).toBe(original)
  })

  it('rolls back a heal that makes a passing check fail despite a lower failure count', async () => {
    await writeFile(join(workDir, 'a.mjs'), 'oldFn(1)\n')
    await writeFile(join(workDir, 'check.mjs'), [
      'import { readFileSync } from "node:fs"',
      'const healed = readFileSync("a.mjs", "utf8").includes("newFn(2)")',
      'const failed = process.argv[2] === "stable" ? Number(healed) : (healed ? 0 : 5)',
      'if (failed) console.error("Tests  " + failed + " failed")',
      'process.exit(failed ? 1 : 0)',
    ].join('\n'))
    const complete = vi.fn()
      .mockResolvedValueOnce(patchReply([{ file: 'a.mjs', old_string: 'oldFn(1)', new_string: 'newFn(1)' }]))
      .mockResolvedValueOnce(patchReply([{ file: 'a.mjs', old_string: 'newFn(1)', new_string: 'newFn(2)' }]))

    const { state } = await runRefactorMigrate({
      input: {
        cwd: workDir, rule: 'Replace oldFn', files: ['a.mjs'],
        commands: ['node check.mjs stable', 'node check.mjs broken'], maxHealIterations: 1,
      },
      config: resolveOffloadConfig(),
      llmClient: { label: 'mock-flash', complete },
    })

    expect(state.healAttempts[0]).toMatchObject({ status: 'rolled-back', errorsBefore: 5, errorsAfter: 1 })
    expect(state.healAttempts[0]?.note).toContain('Previously passing check failed')
    expect(state.checkResults.map((result) => result.passed)).toEqual([true, false])
    expect(await readFile(join(workDir, 'a.mjs'), 'utf8')).toBe('newFn(1)\n')
  })

  it('resolves instead of rolling back when a rejected batch edit is healed and pattern check proves 0 residuals', async () => {
    await writeFile(join(workDir, 'a.mjs'), 'export const a = oldFn(1)\n')
    await writeFile(join(workDir, 'check.mjs'), [
      'import { readFileSync } from "node:fs"',
      'process.exit(readFileSync("a.mjs", "utf8").includes("newFn(1)") ? 0 : 1)',
    ].join('\n'))
    const complete = vi.fn()
      // Batch 1 emits a mismatched edit (rejectedEdits = 1)
      .mockResolvedValueOnce(patchReply([{ file: 'a.mjs', old_string: 'oldFn(999)', new_string: 'newFn(1)' }]))
      // Heal Round 1 fixes a.mjs cleanly
      .mockResolvedValueOnce(patchReply([{ file: 'a.mjs', old_string: 'oldFn(1)', new_string: 'newFn(1)' }]))

    const { state } = await runRefactorMigrate({
      input: {
        cwd: workDir,
        rule: 'Replace oldFn(1) with newFn(1)',
        pattern: 'oldFn\\(',
        excludeFiles: ['check.mjs'],
        commands: ['node check.mjs'],
        rollbackOnFailure: true,
      },
      config: resolveOffloadConfig(),
      llmClient: { label: 'mock-flash', complete },
    })

    expect(state.batchAttempts[0]?.rejectedEdits).toBe(1)
    expect(state.healAttempts[0]?.status).toBe('resolved')
    expect(state.allPassed).toBe(true)
    expect(state.residualMatches).toBe(0)
    expect(state.rolledBackAll).toBe(false)
    expect(state.stats?.resolved).toBe(true)
    expect(await readFile(join(workDir, 'a.mjs'), 'utf8')).toBe('export const a = newFn(1)\n')
  })
})
