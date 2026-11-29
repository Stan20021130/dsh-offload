import z from '@deepseek-ai/schemastery'

/**
 * Official DeepSeek API & DSH model ID for DeepSeek-V4.1-Flash
 * (DSH catalog entry: `{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash" }`).
 */
export const DEFAULT_OFFLOAD_MODEL = 'deepseek-flash' as const

/** Default reasoning effort for DeepSeek-V4.1-Flash offload graphs. */
export const DEFAULT_REASONING_EFFORT = 'low' as const

/** Optional standalone OpenAI-compatible endpoint (defaults to `deepseek-flash` / DeepSeek-V4.1-Flash). */
export interface OpenAICompatibleLlmConfig {
  /** Base URL such as `https://api.deepseek.com/v1` or a compatible gateway. */
  baseUrl?: string
  /** Optional API key / bearer token for the endpoint. */
  apiKey?: string
  /** Optional model alias override for third-party gateways (defaults to `deepseek-flash`). */
  model?: string
}

/** LLM configuration for offload micro-graphs (unified on DeepSeek-V4.1-Flash). */
export interface OffloadLlmConfig {
  /** Optional DSH provider route override (defaults to active session's provider or registered DeepSeek provider). */
  provider?: string
  /** Reasoning effort id for DeepSeek-V4.1-Flash (default: `'low'`). */
  reasoningEffort?: string
  /** Optional standalone OpenAI-compatible HTTP endpoint (takes precedence over `ctx.llm` when `baseUrl` is set). */
  endpoint?: OpenAICompatibleLlmConfig
}

/** Settings for the sequential cyclic `offload_fix_loop` StateGraph. */
export interface OffloadFixLoopConfig {
  /** Maximum sequential diagnose-patch-verify iterations per call (default: 5). */
  maxIterations?: number
  /** Per-verification-command timeout in ms (default: 120000). */
  checkTimeoutMs?: number
  /** Per-iteration Flash patch-generation timeout in ms (default: 65000). */
  llmTimeoutMs?: number
  /** Overall deadline for an `offload_fix_loop` run in ms (default: 240000). */
  timeoutMs?: number
  /** Inherit parent DSH session prefix (read-only) for full context + Prefix KV Cache hits (default: true). */
  inheritParentContext?: boolean
}

/** Settings for the sequential transactional `offload_refactor_migrate` StateGraph. */
export interface OffloadMigrateConfig {
  /** Maximum target files per sequential migration batch (default: 4). */
  batchMaxFiles?: number
  /** Maximum total source characters per sequential migration batch (default: 26000). */
  batchMaxChars?: number
  /** Maximum in-graph fix-loop healing rounds after migration batches complete (default: 2). */
  maxHealIterations?: number
  /** Per-verification-command timeout in ms (default: 120000). */
  checkTimeoutMs?: number
  /** Per-batch Flash timeout in ms (default: 65000). */
  llmTimeoutMs?: number
  /** Overall deadline for an `offload_refactor_migrate` run in ms (default: 240000). */
  timeoutMs?: number
  /** Inherit parent DSH session prefix (read-only) for full context + Prefix KV Cache hits (default: true). */
  inheritParentContext?: boolean
}

/** Settings for the sequential transactional `offload_live_server_verify` StateGraph. */
export interface OffloadLiveServerConfig {
  /** Maximum diagnose-patch-restart-probe rounds (default: 4, max: 6). */
  maxIterations?: number
  /** Maximum ms to wait for local server startup readiness (default: 15000). */
  readyTimeoutMs?: number
  /** Default per-probe HTTP timeout in ms (default: 10000). */
  probeTimeoutMs?: number
  /** Per-round Flash patch timeout in ms (default: 65000). */
  llmTimeoutMs?: number
  /** Overall deadline for an `offload_live_server_verify` run in ms (default: 240000). */
  timeoutMs?: number
  /** Inherit parent DSH session prefix (read-only) for full context + Prefix KV Cache hits (default: true). */
  inheritParentContext?: boolean
}

/** Top-level Cordis plugin configuration for `dsh-offload`. */
export interface OffloadPluginConfig {
  /** Register offload tools onto DSH `ctx.tools` (default: true). */
  registerTools?: boolean
  /** Append concise execution stats footer to offload reports (default: true). */
  showStats?: boolean
  /** LLM settings (unified on DeepSeek-V4.1-Flash / `deepseek-flash`, `reasoningEffort: low`, no `max_tokens`). */
  llm?: OffloadLlmConfig
  /** Settings for `offload_fix_loop`. */
  fixLoop?: OffloadFixLoopConfig
  /** Settings for `offload_refactor_migrate`. */
  migrate?: OffloadMigrateConfig
  /** Settings for `offload_live_server_verify`. */
  liveServer?: OffloadLiveServerConfig
}

/** Fully resolved runtime configuration with validated defaults. */
export interface ResolvedOffloadConfig {
  readonly registerTools: boolean
  readonly showStats: boolean
  readonly llm: {
    readonly provider?: string
    readonly model: typeof DEFAULT_OFFLOAD_MODEL
    readonly reasoningEffort: string
    readonly endpoint?: {
      readonly baseUrl: string
      readonly apiKey?: string
      readonly model: string
    }
  }
  readonly fixLoop: {
    readonly maxIterations: number
    readonly checkTimeoutMs: number
    readonly llmTimeoutMs: number
    readonly timeoutMs: number
    readonly inheritParentContext: boolean
  }
  readonly migrate: {
    readonly batchMaxFiles: number
    readonly batchMaxChars: number
    readonly maxHealIterations: number
    readonly checkTimeoutMs: number
    readonly llmTimeoutMs: number
    readonly timeoutMs: number
    readonly inheritParentContext: boolean
  }
  readonly liveServer: {
    readonly maxIterations: number
    readonly readyTimeoutMs: number
    readonly probeTimeoutMs: number
    readonly llmTimeoutMs: number
    readonly timeoutMs: number
    readonly inheritParentContext: boolean
  }
}

/** Resolve partial user configuration into validated defaults. */
export function resolveOffloadConfig(input: OffloadPluginConfig = {}): ResolvedOffloadConfig {
  const endpointBase = input.llm?.endpoint?.baseUrl?.trim()
  const endpointModel = input.llm?.endpoint?.model?.trim() || DEFAULT_OFFLOAD_MODEL
  const endpoint = endpointBase
    ? {
        baseUrl: endpointBase.replace(/\/+$/, ''),
        ...(input.llm?.endpoint?.apiKey ? { apiKey: input.llm.endpoint.apiKey } : {}),
        model: endpointModel,
      }
    : undefined

  return {
    registerTools: input.registerTools ?? true,
    showStats: input.showStats ?? true,
    llm: {
      ...(input.llm?.provider ? { provider: input.llm.provider } : {}),
      model: DEFAULT_OFFLOAD_MODEL,
      reasoningEffort: input.llm?.reasoningEffort?.trim() || DEFAULT_REASONING_EFFORT,
      ...(endpoint ? { endpoint } : {}),
    },
    fixLoop: {
      maxIterations: Math.max(1, Math.min(8, input.fixLoop?.maxIterations ?? 5)),
      checkTimeoutMs: Math.max(5000, input.fixLoop?.checkTimeoutMs ?? 120_000),
      llmTimeoutMs: Math.max(5000, input.fixLoop?.llmTimeoutMs ?? 65_000),
      timeoutMs: Math.max(15_000, input.fixLoop?.timeoutMs ?? 240_000),
      inheritParentContext: input.fixLoop?.inheritParentContext ?? true,
    },
    migrate: {
      batchMaxFiles: Math.max(1, Math.min(6, input.migrate?.batchMaxFiles ?? 4)),
      batchMaxChars: Math.max(8_000, Math.min(44_000, input.migrate?.batchMaxChars ?? 34_000)),
      maxHealIterations: Math.max(0, Math.min(4, input.migrate?.maxHealIterations ?? 2)),
      checkTimeoutMs: Math.max(5000, input.migrate?.checkTimeoutMs ?? 120_000),
      llmTimeoutMs: Math.max(5000, input.migrate?.llmTimeoutMs ?? 65_000),
      timeoutMs: Math.max(15_000, input.migrate?.timeoutMs ?? 240_000),
      inheritParentContext: input.migrate?.inheritParentContext ?? true,
    },
    liveServer: {
      maxIterations: Math.max(0, Math.min(6, input.liveServer?.maxIterations ?? 4)),
      readyTimeoutMs: Math.max(1_000, Math.min(60_000, input.liveServer?.readyTimeoutMs ?? 15_000)),
      probeTimeoutMs: Math.max(1_000, Math.min(60_000, input.liveServer?.probeTimeoutMs ?? 10_000)),
      llmTimeoutMs: Math.max(5_000, input.liveServer?.llmTimeoutMs ?? 65_000),
      timeoutMs: Math.max(15_000, input.liveServer?.timeoutMs ?? 240_000),
      inheritParentContext: input.liveServer?.inheritParentContext ?? true,
    },
  }
}

/** Runtime configuration schema exported for Cordis / DSH settings validation. */
export const ConfigSchema: z<OffloadPluginConfig> = z.object({
  registerTools: z.boolean().default(true).description('Register the DSH offload tools.'),
  showStats: z.boolean().default(true).description('Append compact execution telemetry to offload reports.'),
  llm: z.object({
    provider: z.string().description('Optional DSH provider route override for DeepSeek-V4.1-Flash.'),
    reasoningEffort: z.string().default(DEFAULT_REASONING_EFFORT).description('Reasoning effort id for DeepSeek-V4.1-Flash (default: low).'),
    endpoint: z.object({
      baseUrl: z.string().description('Optional OpenAI-compatible base URL serving DeepSeek-V4.1-Flash.'),
      apiKey: z.string().description('Optional bearer token for the endpoint.'),
      model: z.string().description('Optional gateway model alias override (defaults to deepseek-flash).'),
    }).description('Optional standalone OpenAI-compatible endpoint serving DeepSeek-V4.1-Flash.'),
  }).description('LLM settings (unified on DeepSeek-V4.1-Flash / deepseek-flash, no max_tokens cap).'),
  fixLoop: z.object({
    maxIterations: z.number().default(5).description('Maximum sequential diagnose-patch-verify iterations.'),
    checkTimeoutMs: z.number().default(120_000).description('Timeout per verification command (ms).'),
    llmTimeoutMs: z.number().default(65_000).description('Timeout per Flash patch-generation call (ms).'),
    timeoutMs: z.number().default(240_000).description('Overall timeout for one offload_fix_loop run (ms).'),
    inheritParentContext: z.boolean().default(true).description('Inherit read-only parent DSH session prefix for full context and Prefix KV Cache hits.'),
  }).description('Settings for the sequential transactional offload_fix_loop StateGraph.'),
  migrate: z.object({
    batchMaxFiles: z.number().default(4).description('Maximum target files migrated per sequential batch.'),
    batchMaxChars: z.number().default(26_000).description('Maximum source characters per sequential batch.'),
    maxHealIterations: z.number().default(2).description('Maximum in-graph fix-loop healing rounds after migration batches.'),
    checkTimeoutMs: z.number().default(120_000).description('Timeout per verification command (ms).'),
    llmTimeoutMs: z.number().default(65_000).description('Timeout per Flash migration batch call (ms).'),
    timeoutMs: z.number().default(240_000).description('Overall timeout for one offload_refactor_migrate run (ms).'),
    inheritParentContext: z.boolean().default(true).description('Inherit read-only parent DSH session prefix for full context and Prefix KV Cache hits.'),
  }).description('Settings for the sequential transactional offload_refactor_migrate StateGraph.'),
  liveServer: z.object({
    maxIterations: z.number().default(4).description('Maximum sequential patch-restart-probe iterations.'),
    readyTimeoutMs: z.number().default(15_000).description('Maximum time to wait for server startup readiness (ms).'),
    probeTimeoutMs: z.number().default(10_000).description('Default per-probe HTTP timeout (ms).'),
    llmTimeoutMs: z.number().default(65_000).description('Timeout per Flash live-server patch call (ms).'),
    timeoutMs: z.number().default(240_000).description('Overall timeout for one offload_live_server_verify run (ms).'),
    inheritParentContext: z.boolean().default(true).description('Inherit read-only parent DSH session prefix for full context and Prefix KV Cache hits.'),
  }).description('Settings for the sequential transactional offload_live_server_verify StateGraph.'),
})
