import { isAbsolute, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import { DEFAULT_OFFLOAD_MODEL, type ResolvedOffloadConfig } from '../config.js'
import type { RecentFailedCheckCache } from '../dsh/failure-router.js'
import { observeFilesInSession } from '../dsh/fs-observe.js'
import { captureParentPrefix } from '../dsh/parent-context.js'
import { runFixLoop } from '../graphs/fix-loop/index.js'
import { resolveOffloadLlmClient } from '../llm/client.js'

/** Resolve the provider's Flash model ID (preferring exact parent Flash model for 100% Prefix KV Cache hit). */
async function resolveProviderFlashModel(
  llm: LlmRuntime | undefined,
  provider: string | undefined,
  parentModel: string | undefined,
): Promise<string> {
  if (parentModel && /flash/i.test(parentModel)) return parentModel
  if (llm && provider && typeof llm.listModels === 'function') {
    try {
      const models = await llm.listModels(provider)
      const exact = models.find((m) => m.id === DEFAULT_OFFLOAD_MODEL)
      if (exact) return exact.id
      const flash = models.find((m) => /flash/i.test(m.id))
      if (flash) return flash.id
    } catch {
      // Fall back to default model id
    }
  }
  return DEFAULT_OFFLOAD_MODEL
}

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
      'Use this tool — instead of manually inspecting and editing files one by one — whenever build, typecheck, lint, or test commands are failing or reported as failing. '
      + 'Call it directly with the verification commands: it runs a sequential, context-isolated diagnose -> localize -> patch -> re-verify StateGraph with automatic rollback on bad edits. '
      + 'Returns the complete per-file root-cause summary, exact unified diff of every changed line, synced DSH file observation state (ready for direct follow-up edits), and real passing verification receipt (exit code 0 + test counts) so you can report every root cause and fix directly without re-reading files, running git diff, or re-running checks once resolved.',
    parameters: {
      commands: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description:
          'Verification commands to run sequentially until all pass (e.g. ["pnpm exec tsc --noEmit", "pnpm exec vitest run src/utils/cookie.test.ts"]).',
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
        description: 'Maximum diagnose-patch-verify iterations (default: 5, max: 8).',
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
      const commands = (args.commands ?? []).map((c) => c.trim()).filter((c) => c.length > 0)
      if (commands.length === 0) {
        throw new ToolArgsError(['`commands` must include at least one non-empty verification command'])
      }

      const sessionCwd = exec.agent ? ctx.get('workingDirectory')?.get(exec.agent.session) : undefined
      const effectiveCwd = args.cwd
        ? (isAbsolute(args.cwd) || !sessionCwd ? args.cwd : resolve(sessionCwd, args.cwd))
        : (sessionCwd ?? process.cwd())

      const dshLlm = ctx.get('llm')
      const parentPrefix = config.fixLoop.inheritParentContext ? captureParentPrefix(exec) : undefined
      const routedHeader = exec.agent?.session.requestHeader()?.config
      const effectiveProvider = config.llm.provider ?? parentPrefix?.provider ?? routedHeader?.provider ?? exec.agent?.options.provider
      const effectiveFlashModel = await resolveProviderFlashModel(
        dshLlm,
        effectiveProvider,
        parentPrefix?.parentModel ?? routedHeader?.model,
      )

      const llmClient = resolveOffloadLlmClient(config.llm, {
        llm: dshLlm,
        route: {
          provider: effectiveProvider,
          model: effectiveFlashModel,
          sessionId: exec.agent?.session.id,
          purpose: 'offload-fix-loop',
          ...(parentPrefix ? { parentPrefix } : {}),
        },
      })

      if (!llmClient) {
        throw new Error(
          'offload_fix_loop requires an LLM route (DSH `ctx.llm` provider or `llm.endpoint.baseUrl` in plugin config).',
        )
      }

      const sessionKey = exec.agent?.session?.id ?? '__default__'
      const initialCachedChecks = failedCheckCache?.getFreshMap(sessionKey, commands)

      const run = await runFixLoop({
        input: {
          cwd: effectiveCwd,
          commands,
          ...(args.goal ? { goal: args.goal } : {}),
          ...(args.targetFiles && args.targetFiles.length > 0 ? { targetFiles: args.targetFiles } : {}),
          allowEditTests: args.allowEditTests ?? false,
          ...(args.maxIterations !== undefined ? { maxIterations: args.maxIterations } : {}),
          observeFiles: (paths) => observeFilesInSession(ctx, exec, paths, effectiveCwd),
          ...(initialCachedChecks && initialCachedChecks.size > 0 ? { initialCachedChecks } : {}),
        },
        config,
        llmClient,
        signal: exec.signal,
      })

      const stats = run.state.stats
      return {
        report: run.state.report,
        resolved: run.state.allPassed,
        iterations: stats?.iterations ?? run.state.iteration,
        llmCalls: stats?.llmCalls ?? run.state.llmCalls,
        modifiedFiles: [...run.state.modifiedFilesMap.values()].map((m) => m.file),
        initialFailureScore: stats?.initialFailureScore ?? run.state.initialFailureScore,
        finalFailureScore: stats?.finalFailureScore ?? run.state.currentFailureScore,
      }
    },
  })
}
