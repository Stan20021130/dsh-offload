/**
 * dsh-offload: Zero-dependency LLM-powered micro-graph task offloading plugin for DeepSeek Harness (DSH).
 *
 * Replaces multi-turn exploratory ReAct loops in the main session with deterministic,
 * context-isolated, transactional sequential StateGraphs powered by DeepSeek-V4.1-Flash (`low`).
 *
 * - `offload_fix_loop`: sequential diagnose -> localize -> patch -> re-verify self-healing loop
 *   with automatic rollback on regressions, DSH `fs/observed` synchronization, exact unified diff,
 *   and verified passing command receipts so the main agent seamlessly accepts the result.
 * - `offload_refactor_migrate`: sequential 0-Token discovery -> bounded <=4-file semantic migration
 *   batches -> verification -> in-graph `fix-loop` healing -> residual pattern count & snapshot diff
 *   with optional all-or-nothing atomic rollback (`rollbackOnFailure`).
 *
 * @module dsh-offload
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import { ConfigSchema, resolveOffloadConfig, type OffloadPluginConfig } from './config.js'
import { RecentFailedCheckCache, registerFailingCheckRouter } from './dsh/failure-router.js'
import { createOffloadFixLoopTool } from './tools/offload-fix-loop.js'
import { createOffloadLiveServerVerifyTool } from './tools/offload-live-server-verify.js'
import { createOffloadRefactorMigrateTool } from './tools/offload-refactor-migrate.js'
import { createOffloadReproAndFixTool } from './tools/offload-repro-and-fix.js'

export {
  ConfigSchema,
  DEFAULT_OFFLOAD_MODEL,
  DEFAULT_REASONING_EFFORT,
  resolveOffloadConfig,
} from './config.js'
export type {
  OffloadFixLoopConfig,
  OffloadLiveServerConfig,
  OffloadLlmConfig,
  OffloadMigrateConfig,
  OffloadPluginConfig,
  OpenAICompatibleLlmConfig,
  ResolvedOffloadConfig,
} from './config.js'
export { observeFilesInSession } from './dsh/fs-observe.js'
export { captureParentPrefix, type DshParentPrefix } from './dsh/parent-context.js'
export * from './engine/index.js'
export * from './graphs/fix-loop/index.js'
export * from './graphs/live-server/index.js'
export * from './graphs/migrate/index.js'
export * from './graphs/repro/index.js'
export { cleanBuildLog } from './graphs/triage/cleaner.js'
export { parseAndClusterErrors } from './graphs/triage/parsers.js'
export {
  createDshLlmClient,
  createOpenAICompatibleClient,
  resolveOffloadLlmClient,
} from './llm/client.js'
export type {
  DshLlmRoute,
  LlmCompletionRequest,
  LlmCompletionResponse,
  LlmTokenUsage,
  OffloadLlmClient,
  OffloadLlmPurpose,
} from './llm/client.js'

/** Cordis plugin identity. */
export const name = 'dsh-offload'

/** Only `tools` is strictly required; `llm`, `fs`, and `workingDirectory` are consumed opportunistically via `ctx.get()`. */
export const inject = ['tools']

/** Runtime configuration schema surfaced by Cordis / DSH. */
export const Config = ConfigSchema

/** Mount the focused LLM-powered offload micro-graph tool(s) onto a DSH Context. */
export function apply(ctx: Context, rawConfig: OffloadPluginConfig = {}): void {
  const config = resolveOffloadConfig(rawConfig)

  if (config.registerTools) {
    const failedCheckCache = new RecentFailedCheckCache()
    ctx.tools.register(createOffloadFixLoopTool(ctx, config, failedCheckCache))
    ctx.tools.register(createOffloadRefactorMigrateTool(ctx, config))
    ctx.tools.register(createOffloadLiveServerVerifyTool(ctx, config))
    ctx.tools.register(createOffloadReproAndFixTool(ctx, config))
    registerFailingCheckRouter(ctx, failedCheckCache)

    // Register static boot-time tool guidance sections (same official pattern as dsh-tool-fs / dsh-tool-jobs).
    // Never mutated mid-session, preserving DeepSeek Prefix KV Cache 100%.
    const systemPrompt = (ctx as unknown as {
      get(name: string): {
        section?(entry: {
          readonly name: string
          readonly order: number
          readonly text: string | ((context: { scope?: unknown }) => string)
          readonly interpolate?: boolean
        }): () => void
      } | undefined
    }).get('systemPrompt')

    if (systemPrompt && typeof systemPrompt.section === 'function') {
      ctx.effect(() => systemPrompt.section!({
        name: 'tool:offload_repro_and_fix',
        order: 2380,
        interpolate: false,
        text: ({ scope }) => ctx.tools.get('offload_repro_and_fix', scope as never) === undefined ? ''
          : 'Use offload_repro_and_fix with reproCommand for an intermittent project test. Pass the existing testFile and a regressionCommand that reports individual test results when a deterministic regression may be needed. For a local JavaScript or TypeScript function, class, or factory defect, supply entryFile, the expected behavior and suspected implementation files. Use offload_fix_loop for consistently failing project checks.',
      }))
      ctx.effect(() =>
        systemPrompt.section!({
          name: 'tool:offload_fix_loop',
          order: 2350,
          interpolate: false,
          text: ({ scope }) =>
            ctx.tools.get('offload_fix_loop', scope as never) === undefined
              ? ''
              : 'Use offload_fix_loop with a verification preset or exact commands. Select mode verify to check and report, repair for failing checks, or change to implement a requested change on a passing baseline. In change mode, supply goal and targetFiles. Pass exact fileOperations when the task authorizes creating, deleting, or renaming files. When asked to add tests, set allowEditTests and prefer the existing test files. Finish from a receipt that covers the requested checks.',
        }),
      )
      ctx.effect(() =>
        systemPrompt.section!({
          name: 'tool:offload_refactor_migrate',
          order: 2360,
          interpolate: false,
          text: ({ scope }) =>
            ctx.tools.get('offload_refactor_migrate', scope as never) === undefined
              ? ''
              : 'Use offload_refactor_migrate for a consistent API migration or contract change across 3+ files. Give the rule, scope, and verification commands. Supply reference with declarationFile and exportName to trace a TypeScript export across packages. Otherwise use files, pattern, or symbols. The tool reads selected files by batch. When its RESOLVED receipt covers the requested verification, use that receipt and snapshot diff to conclude.',
        }),
      )
      ctx.effect(() =>
        systemPrompt.section!({
          name: 'tool:offload_live_server_verify',
          order: 2370,
          interpolate: false,
          text: ({ scope }) =>
            ctx.tools.get('offload_live_server_verify', scope as never) === undefined
              ? ''
              : 'Use offload_live_server_verify for endpoint, smoke, or Playwright checks. Pass ordered services for database, cache, or API dependencies. Run seeds and migrations with setupCommands before the service that needs them. HTTP probes can name a service, and project checks receive BASE_URL. Set maxIterations to 0 for verification only. Report the checks, per-service cleanup, and any fixes from the receipt.',
        }),
      )
    }
  }
}
