import { createToolResultMessage } from '@deepseek-ai/dsh-llm/message'
import type { GenerateOptions, Message, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

/**
 * Read-only snapshot of the parent agent's exact LLM prefix captured right before
 * `offload_fix_loop` runs. Reusing the exact leading system message, canonical `tools`
 * schema list, `toolHistory`, and derived conversation messages gives the sub-agent:
 * 1. Full user/session context (zero handoff information loss)
 * 2. ~100% DeepSeek Prefix KV Cache hit (~0.02 CNY/M tokens)
 * 3. Zero mutation or pollution of the parent session log
 */
export interface DshParentPrefix {
  readonly provider: string
  readonly parentModel?: string
  readonly sessionId?: GenerateOptions['sessionId']
  readonly tools?: GenerateOptions['tools']
  readonly toolHistory?: GenerateOptions['toolHistory']
  readonly prefixMessages: readonly Message[]
}

interface SessionLike {
  readonly id?: GenerateOptions['sessionId']
  requestHeader?(): {
    readonly config?: { readonly provider?: string; readonly model?: string }
    readonly tools?: GenerateOptions['tools']
  } | undefined
  deriveMessages?(): readonly Message[]
  toolHistory?(): GenerateOptions['toolHistory']
}

/**
 * Capture a protocol-valid, cache-preserving prefix from the calling DSH agent's live session.
 * Satisfies any in-flight `tool-call` blocks in the tail assistant message with lightweight
 * synthetic tool results so the appended user patch prompt can stream immediately.
 */
export function captureParentPrefix(exec: ToolRunContext): DshParentPrefix | undefined {
  const session = exec.agent?.session as SessionLike | undefined
  if (!session || typeof session.deriveMessages !== 'function') return undefined

  const header = session.requestHeader?.()
  const provider = header?.config?.provider ?? exec.agent?.options.provider
  if (!provider) return undefined

  const derived = session.deriveMessages()
  if (!Array.isArray(derived) || derived.length === 0) return undefined

  // Find any unanswered tool-call blocks in the latest assistant message (typically including `exec.callId`)
  const answeredIds = new Set<string>()
  let lastAssistantIdx = -1
  for (let i = derived.length - 1; i >= 0; i--) {
    const msg = derived[i]
    if (!msg) continue
    if (msg.role === 'tool') {
      answeredIds.add(String(msg.toolCallId))
    } else if (msg.role === 'assistant') {
      lastAssistantIdx = i
      break
    } else {
      break
    }
  }

  const syntheticToolResults: Message[] = []
  if (lastAssistantIdx >= 0) {
    const lastAssistant = derived[lastAssistantIdx]
    if (lastAssistant && lastAssistant.role === 'assistant') {
      for (const blk of lastAssistant.content) {
        if (blk.type === 'tool-call' && !answeredIds.has(String(blk.id))) {
          const isSelf = String(blk.id) === String(exec.callId)
          syntheticToolResults.push(
            createToolResultMessage({
              callId: blk.id as ToolCallId,
              isError: false,
              content: [
                {
                  type: 'text',
                  text: isSelf
                    ? '[offload_fix_loop] Active inside isolated diagnose-patch-verify state machine.'
                    : '[offload_fix_loop] Deferred sibling tool call.',
                },
              ],
            }),
          )
        }
      }
    }
  }

  const toolHistory = session.toolHistory?.()

  return {
    provider,
    ...(header?.config?.model ? { parentModel: header.config.model } : {}),
    ...(session.id ? { sessionId: session.id } : {}),
    ...(header?.tools ? { tools: header.tools } : {}),
    ...(toolHistory ? { toolHistory } : {}),
    prefixMessages: [...derived, ...syntheticToolResults],
  }
}
