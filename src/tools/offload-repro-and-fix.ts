import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { ResolvedOffloadConfig } from '../config.js'
import { observeFilesInSession } from '../dsh/fs-observe.js'
import { runReproAndFix } from '../graphs/repro/index.js'
import type { OffloadLlmClient } from '../llm/client.js'
import { resolveOffloadToolContext, resolveOffloadToolCwd } from './context.js'

export function createOffloadReproAndFixTool(ctx: Context, config: ResolvedOffloadConfig) {
  return defineTool({
    name: 'offload_repro_and_fix',
    description: 'Capture, replay, and repair an intermittently failing project test command, or reproduce a JavaScript or TypeScript functional defect from a local entry module. Entry plans can exercise functions, constructors, factories, and object state. Reuse an existing case when it can replay the failure; otherwise append a deterministic case to an existing JavaScript or TypeScript test file.',
    parameters: {
      entryFile: { type: 'string', description: 'Local .js, .mjs, .cjs, .ts, .mts or .cts implementation module. TypeScript needs Node 22.15+ with synchronous hooks. Supply entryFile or reproCommand.' },
      reproCommand: { type: 'string', description: 'Existing test command for an intermittent assertion. Supports {{SEED}} and receives DSH_REPRO_SEED in its environment.' },
      captureRuns: { type: 'integer', description: 'Maximum capture attempts with consecutive seeds for reproCommand (1 to 20, default 10).' },
      seed: { type: 'integer', description: 'First non-negative seed for reproCommand (default 1). The captured failing seed is reused for confirmation and verification.' },
      testFile: { type: 'string', description: 'Existing JS/TS test file to append one deterministic case if direct replay fails. Can be inferred from a uniquely identified failing test file.' },
      regressionCommand: { type: 'string', description: 'Existing test suite command covering an appended case. It must report individual test passes, such as Vitest verbose or Playwright list. Defaults to reproCommand.' },
      goal: { type: 'string', required: true, description: 'Expected behavior and any known input, timing, or completion order.' },
      targetFiles: { type: 'array', items: { type: 'string' }, description: 'Relative implementation files that may be repaired. Include suspected files when the test output cannot identify them.' },
      commands: { type: 'array', items: { type: 'string' }, description: 'Optional project verification commands to run after the repeated reproduction passes.' },
      verifyRuns: { type: 'integer', description: 'Consecutive independent passes required after repair, from 2 to 10 (default 5).' },
      cwd: { type: 'string', description: 'Project root, defaulting to the active workspace.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false, properties: {
          report: { type: 'string', required: true },
          reproduced: { type: 'boolean', required: true },
          resolved: { type: 'boolean', required: true },
          baselineRuns: { type: 'integer', required: true },
          verifiedRuns: { type: 'integer', required: true },
          llmCalls: { type: 'integer', required: true },
          modifiedFiles: { type: 'array', required: true, items: { type: 'string' } },
          subagentUsage: { type: 'object', required: true, additionalProperties: false, properties: {
            inputTokens: { type: 'integer', required: true },
            cacheReadTokens: { type: 'integer', required: true },
            outputTokens: { type: 'integer', required: true },
            reasoningTokens: { type: 'integer', required: true },
          } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.report }],
    },
    isConcurrencySafe: () => false,
    timeoutMs: config.fixLoop.timeoutMs,
    async execute(args, exec) {
      const startedAtMs = performance.now()
      const entryFile = args.entryFile?.trim()
      const reproCommand = args.reproCommand?.trim()
      if (!args.goal?.trim() || (entryFile === undefined) === (reproCommand === undefined) || !(entryFile || reproCommand)) {
        throw new ToolArgsError(['Provide exactly one of entryFile or reproCommand and a goal with expected behavior.'])
      }
      const cwd = resolve(resolveOffloadToolCwd(ctx, exec, args.cwd))
      let client: Promise<OffloadLlmClient> | undefined
      const llmClient: OffloadLlmClient = {
        label: 'offload-repro-and-fix',
        async complete(request) {
          client ??= resolveOffloadToolContext(
            ctx, config, exec, cwd, 'offload-repro-and-fix', config.fixLoop.inheritParentContext,
          ).then((context) => context.llmClient)
          const model = await client
          request.signal?.throwIfAborted()
          return model.complete(request)
        },
      }
      const reproduction = reproCommand ? {
        reproCommand, captureRuns: args.captureRuns, seed: args.seed, testFile: args.testFile, regressionCommand: args.regressionCommand,
      } : { entryFile: entryFile! }
      const result = await runReproAndFix({
        input: { ...reproduction, cwd, goal: args.goal, targetFiles: args.targetFiles, commands: args.commands,
          verifyRuns: args.verifyRuns, observeFiles: (paths) => observeFilesInSession(ctx, exec, paths, cwd) },
        config, llmClient, signal: exec.signal, startedAtMs,
      })
      return { ...result, modifiedFiles: [...result.modifiedFiles] }
    },
  })
}
