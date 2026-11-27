/**
 * dsh-offload: Zero-dependency LLM-powered micro-graph task offloading plugin for DeepSeek Harness (DSH).
 *
 * Replaces multi-turn exploratory ReAct loops in the main session with deterministic,
 * context-isolated, transactional sequential StateGraphs powered by DeepSeek-V4.1-Flash (`low`).
 *
 * - `offload_fix_loop`: sequential diagnose -> localize -> patch -> re-verify self-healing loop
 *   with automatic rollback on regressions, DSH `fs/observed` synchronization, exact unified diff,
 *   and verified passing command receipts so the main agent seamlessly accepts the result.
 *
 * @module dsh-offload
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import { ConfigSchema, resolveOffloadConfig, type OffloadPluginConfig } from './config.js'
import { RecentFailedCheckCache, registerFailingCheckRouter } from './dsh/failure-router.js'
import { createOffloadFixLoopTool } from './tools/offload-fix-loop.js'

export {
  ConfigSchema,
  DEFAULT_OFFLOAD_MODEL,
  DEFAULT_REASONING_EFFORT,
  resolveOffloadConfig,
} from './config.js'
export type {
  OffloadFixLoopConfig,
  OffloadLlmConfig,
  OffloadPluginConfig,
  OpenAICompatibleLlmConfig,
  ResolvedOffloadConfig,
} from './config.js'
export { observeFilesInSession } from './dsh/fs-observe.js'
export { captureParentPrefix, type DshParentPrefix } from './dsh/parent-context.js'
export * from './engine/index.js'
export * from './graphs/fix-loop/index.js'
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
    registerFailingCheckRouter(ctx, failedCheckCache)

    // Register a static boot-time tool guidance section (same official pattern as dsh-tool-fs / dsh-tool-jobs).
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
      ctx.effect(() =>
        systemPrompt.section!({
          name: 'tool:offload_fix_loop',
          order: 2350,
          interpolate: false,
          text: ({ scope }) =>
            ctx.tools.get('offload_fix_loop', scope as never) === undefined
              ? ''
              : 'Delegate failing build, typecheck, lint, or test commands to offload_fix_loop. Include the exact verification scope the user needs. When its RESOLVED or ALREADY PASSING receipt covers that scope, finish directly using the reported file-by-file fixes and snapshot diff. For follow-up work, use synchronized files directly and address only missing evidence or outstanding checks.',
        }),
      )
    }
  }
}
