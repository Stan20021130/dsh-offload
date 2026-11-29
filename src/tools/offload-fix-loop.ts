import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { ResolvedOffloadConfig } from '../config.js'
import type { RecentFailedCheckCache } from '../dsh/failure-router.js'
import { observeFilesInSession } from '../dsh/fs-observe.js'
import { runFixLoop } from '../graphs/fix-loop/index.js'
import type { FileOperation } from '../graphs/fix-loop/types.js'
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
      + 'Choose explicit commands or a project preset. Use verify mode to check and report, and change mode to make requested edits even when the checks pass. '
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
        enum: ['verify', 'repair', 'change'] as const,
        description: 'Verify checks, repair failures, or implement a requested change even on a passing baseline. Presets default to verify and explicit commands default to repair.',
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
      focusedCommands: {
        type: 'object', additionalProperties: true,
        description: 'Optional fast check commands keyed by workspace-relative failing test file. Always followed by the full check suite.',
      },
      fileOperations: {
        type: 'array', description: 'Exact set of required and authorized creations, deletions or renames. A rename needs file (source) and to (destination).',
        items: { type: 'object', additionalProperties: false, properties: {
          op: { type: 'string', enum: ['create', 'delete', 'rename'] as const, required: true },
          file: { type: 'string', required: true },
          to: { type: 'string' },
        } },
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
      if (mode === 'change' && !args.goal?.trim()) throw new ToolArgsError(['Change mode requires a non-empty goal.'])
      const fileOperations: FileOperation[] = (args.fileOperations ?? []).map(({ op, file, to }) => {
        if (!file.trim() || (op === 'rename' ? !to?.trim() : to !== undefined)) {
          throw new ToolArgsError(['Each file operation needs a file. Supply to only for a rename.'])
        }
        return op === 'rename' ? { op, file, to: to! } : { op, file }
      })
      const focusedCommands: Record<string, string> = Object.create(null)
      for (const [file, command] of Object.entries(args.focusedCommands ?? {})) {
        if (typeof command !== 'string' || !command.trim()) throw new ToolArgsError(['focusedCommands values must be non-empty commands.'])
        focusedCommands[file] = command.trim()
      }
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
          ...(fileOperations.length ? { fileOperations } : {}),
          ...(Object.keys(focusedCommands).length ? { focusedCommands } : {}),
          allowEditTests: args.allowEditTests ?? false,
          ...(args.maxIterations !== undefined ? { maxIterations: args.maxIterations } : {}),
          observeFiles: (paths, deleted) => observeFilesInSession(ctx, exec, paths, effectiveCwd, deleted),
          ...(initialCachedChecks && initialCachedChecks.size > 0 ? { initialCachedChecks } : {}),
        },
        config,
        llmClient: mode === 'verify' ? undefined : getRepairClient,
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
