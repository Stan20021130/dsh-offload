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
          : 'When asked to repair an intermittent project test, use offload_repro_and_fix with reproCommand. For a local JavaScript functional defect, supply entryFile. Give the expected behavior and suspected implementation files. For an intermittent test, pass the existing testFile and a regressionCommand that reports individual test results when a new regression may be needed. Use offload_fix_loop for ordinary consistently failing checks.',
      }))
      ctx.effect(() =>
        systemPrompt.section!({
          name: 'tool:offload_fix_loop',
          order: 2350,
          interpolate: false,
          text: ({ scope }) =>
            ctx.tools.get('offload_fix_loop', scope as never) === undefined
              ? ''
              : 'Use offload_fix_loop for project verification or repair. Supply a named preset from .dsh-offload.json in the project directory or the exact commands. Use mode verify when the request is to check and report. Use mode repair when the task authorizes fixes. Finish directly from a receipt that covers the requested scope.',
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
              : 'Use offload_refactor_migrate IMMEDIATELY on Turn 1 — do NOT pre-grep or pre-read all target files into the main session first — when applying a consistent semantic refactor, API/helper migration, or contract update across 3+ files and verifying with build/typecheck/test commands. It discovers all matching files deterministically (0-Token via pattern/symbols + scopeHints + optional excludeFiles) and reads them inside the sub-graph. Read at most 1 reference/helper file first ONLY if the new API signature is not already specified. Skip it for 1-2 file edits (use edit directly) or when a failing check already lists all errors (use offload_fix_loop directly). Combine multiple vitest test paths into ONE command inside `commands`. When its RESOLVED receipt covers the requested verification scope, answer directly from the reported migrated files, residual match count, and snapshot diff without re-reading or re-running checks.',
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
              : 'Use offload_live_server_verify when the request needs a local HTTP server for endpoint checks, smoke tests, or Playwright. Pass HTTP probes and/or the project’s existing test commands. Commands should use the injected BASE_URL for the managed server. Set maxIterations to 0 for verification only. When the receipt covers the requested checks, report its results, cleanup evidence, and any fixes directly.',
        }),
      )
    }
  }
}
