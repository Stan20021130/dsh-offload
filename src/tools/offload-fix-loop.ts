import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { ResolvedOffloadConfig } from '../config.js'
import type { RecentFailedCheckCache } from '../dsh/failure-router.js'
import { observeFilesInSession } from '../dsh/fs-observe.js'
import { runFixLoop } from '../graphs/fix-loop/index.js'
import type { OffloadLlmClient } from '../llm/client.js'
import { loadCheckPreset } from './check-presets.js'
import { resolveOffloadToolContext, resolveOffloadToolCwd } from './context.js'

/**
 * Primary DSH tool offloading the entire diagnose -> localize -> patch -> re-verify
 * engineering loop into a sequential, transactional, isolated StateGraph.
 */
export function createOffloadFixLoopTool(
  ctx: Context,
  config: ResolvedOffloadConfig,
  failedCheckCache?: RecentFailedCheckCache,
) {
  return defineTool({
    name: 'offload_fix_loop',
    description:
      'Run project checks or repair failures in a sequential loop with rollback. '
      + 'Choose explicit commands or a project preset. Use verify mode for requests to run checks and report results. '
      + 'Finish directly from a passing receipt that covers the requested scope.',
    parameters: {
      commands: {
        type: 'array',
        items: { type: 'string' },
        description: 'Exact verification commands to run in order. Supply commands or preset.',
      },
      preset: {
        type: 'string',
        description: 'Name of a check preset in .dsh-offload.json at the project root, such as "check".',
      },
      mode: {
        type: 'string',
        enum: ['verify', 'repair'] as const,
        description: '"verify" runs checks and reports results. "repair" also repairs failures. Presets default to verify and explicit commands default to repair.',
      },
      goal: {
        type: 'string',
        description: 'Concise description of what must be fixed and any constraints (e.g. "Fix all implementation regressions without modifying test files").',
      },
      targetFiles: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional relative paths of suspected implementation files (automatically inferred from failing stacks & imports if omitted).',
      },
      allowEditTests: {
        type: 'boolean',
        description: 'Allow editing test files (default: false — strictly modifies implementation files only).',
      },
      maxIterations: {
        type: 'integer',
        description: 'Maximum iterations in repair mode (default: 5, max: 8).',
      },
      cwd: {
        type: 'string',
        description: 'Optional project root directory (defaults to the active session workspace).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          report: { type: 'string', required: true },
          resolved: { type: 'boolean', required: true },
          iterations: { type: 'integer', required: true },
          llmCalls: { type: 'integer', required: true },
          reusedCachedFailures: { type: 'integer', required: true },
          modifiedFiles: {
            type: 'array',
            required: true,
            items: { type: 'string' },
          },
          initialFailureScore: { type: 'integer', required: true },
          finalFailureScore: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.report }],
    },
    isConcurrencySafe: () => false,
    timeoutMs: config.fixLoop.timeoutMs,
    async execute(args, exec) {
      const startedAtMs = performance.now()
      const preset = args.preset?.trim()
      if ((args.preset === undefined) === (args.commands === undefined)) {
        throw new ToolArgsError(['Supply exactly one of `commands` or `preset`.'])
      }
      if (preset === '') throw new ToolArgsError(['`preset` must be a non-empty name.'])

      const effectiveCwd = resolve(resolveOffloadToolCwd(ctx, exec, args.cwd))
      const mode = args.mode ?? (preset === undefined ? 'repair' : 'verify')
      const commands = preset === undefined
        ? (args.commands ?? []).map((command) => command.trim()).filter(Boolean)
        : await loadCheckPreset(effectiveCwd, preset, exec.signal)
      if (commands.length === 0) {
        throw new ToolArgsError(['`commands` must include at least one non-empty verification command'])
      }

      let repairClient: Promise<OffloadLlmClient> | undefined
      const getRepairClient = () => {
        repairClient ??= resolveOffloadToolContext(
          ctx, config, exec, effectiveCwd, 'offload-fix-loop', config.fixLoop.inheritParentContext,
        ).then((context) => context.llmClient)
        return repairClient
      }

      const sessionKey = exec.agent?.session?.id ?? '__default__'
      const initialCachedChecks = mode === 'repair'
        ? failedCheckCache?.getFreshMap(sessionKey, effectiveCwd, commands)
        : undefined

      const run = await runFixLoop({
        input: {
          cwd: effectiveCwd,
          commands,
          mode,
          ...(args.goal ? { goal: args.goal } : {}),
          ...(args.targetFiles && args.targetFiles.length > 0 ? { targetFiles: args.targetFiles } : {}),
          allowEditTests: args.allowEditTests ?? false,
          ...(args.maxIterations !== undefined ? { maxIterations: args.maxIterations } : {}),
          observeFiles: (paths) => observeFilesInSession(ctx, exec, paths, effectiveCwd),
          ...(initialCachedChecks && initialCachedChecks.size > 0 ? { initialCachedChecks } : {}),
        },
        config,
        llmClient: mode === 'repair' ? getRepairClient : undefined,
        signal: exec.signal,
        startedAtMs,
      })

      const stats = run.state.stats
      return {
        report: run.state.report,
        resolved: run.state.allPassed,
        iterations: stats?.iterations ?? run.state.iteration,
        llmCalls: stats?.llmCalls ?? run.state.llmCalls,
        reusedCachedFailures: stats?.reusedCachedFailures ?? 0,
        modifiedFiles: [...run.state.modifiedFilesMap.values()].map((m) => m.file),
        initialFailureScore: stats?.initialFailureScore ?? run.state.initialFailureScore,
        finalFailureScore: stats?.finalFailureScore ?? run.state.currentFailureScore,
      }
    },
  })
}
