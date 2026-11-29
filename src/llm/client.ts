declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'offload-fix-loop': true
    'offload-refactor-migrate': true
    'offload-live-server-verify': true
    'offload-repro-and-fix': true
  }
}

import { BlockAssembler, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import type { ContentBlock, GenerateOptions, LlmRuntime, Message, ToolCallBlock, ToolCallId } from '@deepseek-ai/dsh-llm'
import { DEFAULT_OFFLOAD_MODEL, DEFAULT_REASONING_EFFORT, type ResolvedOffloadConfig } from '../config.js'
import type { DshParentPrefix } from '../dsh/parent-context.js'

export type OffloadLlmPurpose = 'offload-fix-loop' | 'offload-refactor-migrate' | 'offload-live-server-verify' | 'offload-repro-and-fix'

export interface LlmCompletionRequest {
  readonly system: string
  readonly prompt: string
  /** Request a standalone structured response without inherited edit tools. */
  readonly responseMode?: 'json'
  readonly signal?: AbortSignal
}

export interface LlmTokenUsage {
  /** Uncached prompt tokens (disjoint from `cacheReadTokens`, matching DSH's `TokenUsage`). */
  readonly inputTokens: number
  readonly cacheReadTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
}

export interface LlmCompletionResponse {
  readonly text: string
  readonly model: string
  readonly usage?: LlmTokenUsage
}

/** Minimal provider-agnostic single-turn completion interface for offload StateGraph nodes. */
export interface OffloadLlmClient {
  readonly label: string
  complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse>
}

export interface DshLlmRoute {
  readonly provider: string
  readonly model?: string
  readonly reasoningEffort?: string
  readonly purpose?: OffloadLlmPurpose
  readonly sessionId?: GenerateOptions['sessionId']
  /** Optional read-only parent session prefix for zero-handoff-loss context & Prefix KV Cache hits. */
  readonly parentPrefix?: DshParentPrefix
}

function addTokenUsage(a: LlmTokenUsage | undefined, b: LlmTokenUsage | undefined): LlmTokenUsage | undefined {
  if (!a) return b
  if (!b) return a
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
  }
}

/**
 * If the model in inherited-prefix mode emits native `edit` tool calls instead of JSON text,
 * convert them deterministically into the exact JSON patch format with zero wasted retries!
 */
function rescueEditToolCallsAsJson(blocks: readonly ContentBlock[], textPrefix: string): string | undefined {
  const editCalls = blocks.filter(
    (b): b is ToolCallBlock => b.type === 'tool-call' && b.name === 'edit',
  )
  if (editCalls.length === 0) return undefined

  const normalizePath = (file: string) => file.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  const reasons = new Map<string, string>()
  for (const line of textPrefix.split('\n')) {
    const entry = /^\s*(?:[-*]|\d+\.)?\s*(?:`([^`]+)`|(\S+?))\s*(?::\s+|—\s+|-\s+)(\S.*)$/.exec(line)
    const file = entry?.[1] ?? entry?.[2]
    if (file && entry?.[3]) reasons.set(normalizePath(file), entry[3].trim())
  }

  const edits: Array<{ file: string; old_string: string; new_string: string; replace_all?: boolean; reason?: string }> = []
  for (const call of editCalls) {
    try {
      const parsed = JSON.parse(call.arguments) as Record<string, unknown>
      const file = typeof parsed['file_path'] === 'string'
        ? parsed['file_path']
        : typeof parsed['file'] === 'string'
          ? parsed['file']
          : ''
      const oldStr = typeof parsed['old_string'] === 'string' ? parsed['old_string'] : ''
      const newStr = typeof parsed['new_string'] === 'string' ? parsed['new_string'] : ''
      if (file && oldStr) {
        const path = normalizePath(file)
        const matchingPaths = [...reasons.keys()].filter((relativePath) => path.endsWith('/' + relativePath))
        const reason = reasons.get(path) ?? (matchingPaths.length === 1 ? reasons.get(matchingPaths[0]!) : undefined)
        edits.push({
          file,
          old_string: oldStr,
          new_string: newStr,
          ...(parsed['replace_all'] === true ? { replace_all: true } : {}),
          ...(reason ? { reason } : {}),
        })
      }
    } catch {
      // Ignore malformed tool-call JSON
    }
  }
  if (edits.length === 0) return undefined
  return JSON.stringify({
    analysis: textPrefix.trim() || 'Applied targeted implementation fixes from parent-inherited context.',
    edits,
  })
}

async function consumeDshStream(
  llm: LlmRuntime,
  options: GenerateOptions<OffloadLlmPurpose>,
): Promise<{ blocks: ContentBlock[]; text: string; usage?: LlmTokenUsage }> {
  const assembler = new BlockAssembler()
  let finished = false
  let usage: LlmTokenUsage | undefined

  for await (const chunk of llm.stream(options)) {
    assembler.push(chunk)
    if (chunk.type === 'usage') {
      const u = chunk.usage
      usage = {
        inputTokens: u.inputTokens ?? 0,
        cacheReadTokens: u.cacheReadTokens ?? 0,
        outputTokens: u.outputTokens ?? 0,
        reasoningTokens: u.reasoningTokens ?? 0,
      }
    }
    if (chunk.type === 'finish') {
      finished = true
      if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
        throw new Error(`dsh llm ${chunk.reason.kind} (${chunk.reason.failure.code}): ${chunk.reason.failure.message}`)
      }
    }
  }
  if (!finished) {
    throw new Error('dsh llm stream ended without terminal finish chunk')
  }

  const blocks = assembler.blocks()
  const text = blocks
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim()

  return { blocks, text, ...(usage ? { usage } : {}) }
}

/**
 * Adapter reusing DSH's native `ctx.llm.stream()` pinned to DeepSeek-V4.1-Flash,
 * with `reasoningEffort: 'low'`, NO `maxTokens` cap, and optional read-only parent
 * session prefix inheritance for full context + Prefix KV Cache sharing.
 */
export function createDshLlmClient(llm: LlmRuntime, route: DshLlmRoute): OffloadLlmClient {
  const model = route.model ?? DEFAULT_OFFLOAD_MODEL
  const reasoningEffort = route.reasoningEffort ?? DEFAULT_REASONING_EFFORT
  const purpose: OffloadLlmPurpose = route.purpose ?? 'offload-fix-loop'
  const toolName = purpose.replaceAll('-', '_')
  const parentPrefix = route.parentPrefix

  return {
    label: `dsh:${route.provider}/${model}${parentPrefix ? '+prefix' : ''}`,
    async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
      const buildStandaloneOptions = (): GenerateOptions<OffloadLlmPurpose> => ({
        provider: route.provider,
        model,
        system: request.system,
        messages: [{ role: 'user', content: [{ type: 'text', text: request.prompt }] }],
        temperature: 0,
        purpose,
        reasoningEffort: ReasoningEffortId(reasoningEffort),
        ...(route.sessionId ? { sessionId: route.sessionId } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      })

      if (request.responseMode !== 'json' && parentPrefix && parentPrefix.prefixMessages.length > 0) {
        const hasNativeEditTool = Boolean(parentPrefix.tools?.some((t) => t.name === 'edit'))

        // When parent already provides the RL-trained native `edit` tool, let the model emit
        // native `edit` tool calls directly (zero conflict with parent system prompt/tools,
        // dramatically lower reasoning/output tokens than hand-escaping giant JSON strings!).
        // Our StateGraph intercepts those `edit` calls and applies them transactionally with
        // test-file protection, snapshots, live verification, and automatic rollback.
        const inheritedUserMsg = createUserMessage({
          source: { kind: 'user' },
          content: [
            {
              type: 'text',
              text: hasNativeEditTool
                ? [
                    `[${toolName} — DIRECT EDIT MODE]`,
                    purpose === 'offload-refactor-migrate'
                      ? 'You inherit the full parent conversation above. The migration rule and all target files for this batch are provided verbatim below.'
                      : purpose === 'offload-live-server-verify'
                        ? 'You inherit the full parent conversation above. Live HTTP probe and project check failures, correlated server logs, and implicated source files are provided below.'
                        : 'You inherit the full parent conversation above. All implicated implementation files and failing assertions are provided verbatim below.',
                    'Instructions:',
                    '1. Call the `edit` tool directly (emit ALL needed `edit` calls in this single response — one per root cause/migration site) using exact verbatim `old_string` copied from the files below.'
                      + (purpose === 'offload-refactor-migrate'
                        ? ' If NO files in this batch require edits, do NOT call any tool — reply ONLY with `{"analysis":"No applicable edits needed in this batch.","edits":[]}`.'
                        : ''),
                    '2. All files below are ALREADY read and observed for you — do NOT call `read` before calling `edit`, and NEVER call `pwsh`, `grep`, `glob`, or `write` (all verification checks run automatically after migration).',
                    '3. NEVER edit test files unless explicitly allowed below.',
                    '4. Before the edit calls, write one bullet per changed file in the format "- `relative/path`: exact change applied". Use the same path as in the edit call.',
                    '5. Keep internal reasoning brief and direct.',
                    '',
                    request.prompt,
                  ].join('\n')
                : [
                    '[offload_fix_loop — INTERNAL PATCH GENERATOR]',
                    'You inherit the full parent conversation above (requirements, prior checks, and context).',
                    'CRITICAL: DO NOT invoke any tools — tool execution is disabled in this patch step. All implicated source files are already provided verbatim below.',
                    '',
                    request.system,
                    '',
                    request.prompt,
                  ].join('\n'),
            },
          ],
        })

        // Match parent's exact leading system message + tools + toolHistory for ~100% Prefix KV Cache hit!
        const inheritedOptions: GenerateOptions<OffloadLlmPurpose> = {
          provider: route.provider,
          model,
          messages: [...parentPrefix.prefixMessages, inheritedUserMsg],
          ...(parentPrefix.tools ? { tools: parentPrefix.tools } : {}),
          ...(parentPrefix.toolHistory ? { toolHistory: parentPrefix.toolHistory } : {}),
          purpose,
          reasoningEffort: ReasoningEffortId(reasoningEffort),
          ...(route.sessionId ? { sessionId: route.sessionId } : {}),
          ...(request.signal ? { signal: request.signal } : {}),
        }

        const first = await consumeDshStream(llm, inheritedOptions)

        // Primary path in native edit mode (and rescue path otherwise): convert intercepted `edit` tool calls to JSON!
        const rescuedEdits = rescueEditToolCallsAsJson(first.blocks, first.text)
        if (rescuedEdits) {
          return { text: rescuedEdits, model: `${route.provider}/${model}`, ...(first.usage ? { usage: first.usage } : {}) }
        }

        // Secondary path: model returned raw JSON text directly
        if (first.text.includes('{') && first.text.includes('}')) {
          return { text: first.text, model: `${route.provider}/${model}`, ...(first.usage ? { usage: first.usage } : {}) }
        }

        // Fast no-op path for migrations: if model emitted 0 tool calls and explicitly stated
        // no edits are needed in this batch, return empty edits immediately with 0 extra LLM calls!
        let totalUsage = first.usage
        const nonEditCalls = first.blocks.filter((b): b is ToolCallBlock => b.type === 'tool-call')
        if (
          purpose === 'offload-refactor-migrate'
          && nonEditCalls.length === 0
          && /\b(?:no (?:applicable )?(?:edits?|changes?|migrations?|occurrences?)|nothing to (?:change|edit|migrate)|already migrated|none of the files)\b/i.test(first.text)
        ) {
          return {
            text: JSON.stringify({ analysis: first.text.slice(0, 240) || 'No applicable edits needed in this batch.', edits: [] }),
            model: `${route.provider}/${model}`,
            ...(totalUsage ? { usage: totalUsage } : {}),
          }
        }

        // KV-cache-preserving continuation: if the model reflexively called `read`/`grep`/`pwsh`
        // instead of `edit` (or wrote plain prose without calling `edit`), continue in-thread so
        // 100% of parentPrefix + file prompt stays in Prefix KV Cache (~80 uncached tokens)!
        if (hasNativeEditTool && nonEditCalls.length > 0) {
          const assistantMsg = createAssistantMessage({
            source: { provider: route.provider, model },
            content: first.blocks,
          })
          const rejectMsgs: Message[] = nonEditCalls.map((call) =>
            createToolResultMessage({
              callId: call.id as ToolCallId,
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `[${toolName}] Tool \`${call.name}\` is disabled in DIRECT EDIT MODE — all required files are ALREADY read and provided verbatim above. Do NOT call \`read\`, \`grep\`, \`glob\`, or \`pwsh\`. Emit ONLY \`edit\` tool call(s) now (preceded by your 1-line-per-file bullet summary).`,
                },
              ],
            }),
          )
          const retry = await consumeDshStream(llm, {
            ...inheritedOptions,
            messages: [...inheritedOptions.messages, assistantMsg, ...rejectMsgs],
          })
          totalUsage = addTokenUsage(totalUsage, retry.usage)

          const retryEdits = rescueEditToolCallsAsJson(retry.blocks, retry.text)
          if (retryEdits) {
            return { text: retryEdits, model: `${route.provider}/${model}`, ...(totalUsage ? { usage: totalUsage } : {}) }
          }
          if (retry.text.includes('{') && retry.text.includes('}')) {
            return { text: retry.text, model: `${route.provider}/${model}`, ...(totalUsage ? { usage: totalUsage } : {}) }
          }
        } else if (hasNativeEditTool && nonEditCalls.length === 0) {
          const assistantMsg = createAssistantMessage({
            source: { provider: route.provider, model },
            content: first.blocks,
          })
          const nudgeMsg = createUserMessage({
            source: { kind: 'user' },
            content: [
              {
                type: 'text',
                text: purpose === 'offload-refactor-migrate'
                  ? '[offload_refactor_migrate] Emit ONLY `edit` tool call(s) now for the files above, or reply with `{"analysis":"No applicable edits needed.","edits":[]}` if no changes are needed.'
                  : `[${toolName}] Emit ONLY \`edit\` tool call(s) now for the files above (no prose-only replies).`,
              },
            ],
          })
          const retry = await consumeDshStream(llm, {
            ...inheritedOptions,
            messages: [...inheritedOptions.messages, assistantMsg, nudgeMsg],
          })
          totalUsage = addTokenUsage(totalUsage, retry.usage)

          const retryEdits = rescueEditToolCallsAsJson(retry.blocks, retry.text)
          if (retryEdits) {
            return { text: retryEdits, model: `${route.provider}/${model}`, ...(totalUsage ? { usage: totalUsage } : {}) }
          }
          if (retry.text.includes('{') && retry.text.includes('}')) {
            return { text: retry.text, model: `${route.provider}/${model}`, ...(totalUsage ? { usage: totalUsage } : {}) }
          }
        }

        // Last-resort fallback: clean standalone JSON call without tools
        const fallback = await consumeDshStream(llm, buildStandaloneOptions())
        const mergedUsage = addTokenUsage(totalUsage, fallback.usage)
        return {
          text: fallback.text,
          model: `${route.provider}/${model}`,
          ...(mergedUsage ? { usage: mergedUsage } : {}),
        }
      }

      const res = await consumeDshStream(llm, buildStandaloneOptions())
      return { text: res.text, model: `${route.provider}/${model}`, ...(res.usage ? { usage: res.usage } : {}) }
    },
  }
}

interface OpenAiRawUsage {
  prompt_tokens?: number
  completion_tokens?: number
  prompt_cache_hit_tokens?: number
  cached_tokens?: number
  completion_thinking_tokens?: number
  prompt_tokens_details?: { cached_tokens?: number }
  completion_tokens_details?: { reasoning_tokens?: number }
}

function normalizeOpenAiUsage(raw: OpenAiRawUsage | undefined): LlmTokenUsage | undefined {
  if (!raw || typeof raw.prompt_tokens !== 'number') return undefined
  const cacheRead =
    raw.prompt_cache_hit_tokens
    ?? raw.prompt_tokens_details?.cached_tokens
    ?? raw.cached_tokens
    ?? 0
  const uncachedInput = Math.max(0, raw.prompt_tokens - cacheRead)
  const output = raw.completion_tokens ?? 0
  const reasoning = raw.completion_tokens_details?.reasoning_tokens ?? raw.completion_thinking_tokens ?? 0
  return {
    inputTokens: uncachedInput,
    cacheReadTokens: cacheRead,
    outputTokens: output,
    reasoningTokens: reasoning,
  }
}

/**
 * Parse an OpenAI-compatible SSE stream (`text/event-stream`) assembling `delta.content`
 * and optional final `usage` while skipping `delta.reasoning_content` / empty keepalive chunks.
 */
async function readSseCompletion(response: Response): Promise<{ text: string; usage?: LlmTokenUsage }> {
  if (!response.body) return { text: '' }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const parts: string[] = []
  let usage: LlmTokenUsage | undefined

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let nlIdx: number
      while ((nlIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nlIdx).trim()
        buffer = buffer.slice(nlIdx + 1)
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (!data || data === '[DONE]') continue
        try {
          const chunk = JSON.parse(data) as {
            choices?: Array<{
              delta?: { content?: string | null }
              message?: { content?: string | null }
            }>
            usage?: OpenAiRawUsage
          }
          const delta = chunk.choices?.[0]?.delta?.content ?? chunk.choices?.[0]?.message?.content
          if (typeof delta === 'string' && delta.length > 0) {
            parts.push(delta)
          }
          const u = normalizeOpenAiUsage(chunk.usage)
          if (u) usage = u
        } catch {
          // Ignore malformed keepalive / partial SSE frames
        }
      }
    }
  } finally {
    reader.releaseLock()
  }

  return { text: parts.join('').trim(), ...(usage ? { usage } : {}) }
}

/**
 * Zero-dependency OpenAI-compatible HTTP client using Node's native `fetch` with SSE streaming
 * (`stream: true`, matching DSH's native streaming path and preventing proxy idle timeouts),
 * defaulting to DeepSeek-V4.1-Flash (`deepseek-flash`) with `reasoning_effort = 'low'`,
 * NO `max_tokens` limit, and 1 automatic retry on transient HTTP 502/503/504 gateway errors.
 */
export function createOpenAICompatibleClient(config: {
  readonly baseUrl: string
  readonly apiKey?: string
  readonly model?: string
  readonly reasoningEffort?: string
}): OffloadLlmClient {
  const model = config.model ?? DEFAULT_OFFLOAD_MODEL
  const reasoningEffort = config.reasoningEffort ?? DEFAULT_REASONING_EFFORT
  const url = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`

  return {
    label: `http:${model}`,
    async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'text/event-stream, application/json',
      }
      if (config.apiKey) {
        headers['authorization'] = `Bearer ${config.apiKey}`
      }

      const baseBody: Record<string, unknown> = {
        model,
        temperature: 0,
        stream: true,
        messages: [
          { role: 'system', content: request.system },
          { role: 'user', content: request.prompt },
        ],
      }

      const sendRequest = async (includeEffort: boolean, includeStreamUsage: boolean): Promise<Response> =>
        fetch(url, {
          method: 'POST',
          headers,
          signal: request.signal,
          body: JSON.stringify({
            ...baseBody,
            ...(includeEffort ? { reasoning_effort: reasoningEffort } : {}),
            ...(includeStreamUsage ? { stream_options: { include_usage: true } } : {}),
          }),
        })

      let response = await sendRequest(true, true)

      // Auto-fallback if a third-party gateway rejects `reasoning_effort` or `stream_options`
      if (response.status === 400) {
        response = await sendRequest(true, false)
      }
      if (response.status === 400) {
        response = await sendRequest(false, false)
      }

      // Single retry on transient 502/503/504 gateway hiccups
      if ((response.status === 502 || response.status === 503 || response.status === 504) && !request.signal?.aborted) {
        await new Promise((r) => setTimeout(r, 800))
        response = await sendRequest(true, true)
      }

      if (!response.ok) {
        const body = await response.text().catch(() => '')
        throw new Error(`HTTP ${response.status} from ${url}: ${body.slice(0, 200)}`)
      }

      const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
      let text = ''
      let usage: LlmTokenUsage | undefined
      if (contentType.includes('text/event-stream')) {
        const parsed = await readSseCompletion(response)
        text = parsed.text
        usage = parsed.usage
      } else {
        const raw = await response.text()
        if (raw.trimStart().startsWith('data:')) {
          const fakeResp = new Response(raw, { headers: { 'content-type': 'text/event-stream' } })
          const parsed = await readSseCompletion(fakeResp)
          text = parsed.text
          usage = parsed.usage
        } else {
          const payload = JSON.parse(raw) as {
            choices?: Array<{ message?: { content?: string | null } }>
            usage?: OpenAiRawUsage
          }
          text = payload.choices?.[0]?.message?.content?.trim() ?? ''
          usage = normalizeOpenAiUsage(payload.usage)
        }
      }

      if (!text) {
        throw new Error(`empty completion returned by ${model}`)
      }
      return { text, model, ...(usage ? { usage } : {}) }
    },
  }
}

function detectRegisteredProvider(llm: LlmRuntime): string | undefined {
  try {
    const providers = llm.listProviders()
    const deepseek = providers.find((p) => p.id.toLowerCase().includes('deepseek'))
    return deepseek?.id ?? providers[0]?.id
  } catch {
    return undefined
  }
}

/**
 * Resolve the offload LLM client, always pinned to DeepSeek-V4.1-Flash (`deepseek-flash`).
 */
export function resolveOffloadLlmClient(
  config: ResolvedOffloadConfig['llm'],
  dsh?: {
    readonly llm?: LlmRuntime
    readonly route?: Partial<Pick<DshLlmRoute, 'provider' | 'model' | 'sessionId' | 'purpose' | 'parentPrefix'>>
  },
): OffloadLlmClient | undefined {
  if (config.endpoint) {
    return createOpenAICompatibleClient({
      ...config.endpoint,
      reasoningEffort: config.reasoningEffort,
    })
  }

  if (dsh?.llm) {
    const provider = config.provider ?? dsh.route?.provider ?? detectRegisteredProvider(dsh.llm)
    if (provider) {
      return createDshLlmClient(dsh.llm, {
        provider,
        model: dsh.route?.model ?? DEFAULT_OFFLOAD_MODEL,
        reasoningEffort: config.reasoningEffort,
        ...(dsh.route?.purpose ? { purpose: dsh.route.purpose } : {}),
        ...(dsh.route?.sessionId ? { sessionId: dsh.route.sessionId } : {}),
        ...(dsh.route?.parentPrefix ? { parentPrefix: dsh.route.parentPrefix } : {}),
      })
    }
  }

  return undefined
}
