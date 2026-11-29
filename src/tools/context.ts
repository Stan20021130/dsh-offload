import { isAbsolute, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import { DEFAULT_OFFLOAD_MODEL, type ResolvedOffloadConfig } from '../config.js'
import { captureParentPrefix } from '../dsh/parent-context.js'
import { resolveOffloadLlmClient, type OffloadLlmPurpose } from '../llm/client.js'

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

export function resolveOffloadToolCwd(ctx: Context, exec: Pick<ToolRunContext, 'agent'>, requestedCwd?: string): string {
  const sessionCwd = exec.agent ? ctx.get('workingDirectory')?.get(exec.agent.session) : undefined
  return requestedCwd
    ? (isAbsolute(requestedCwd) || !sessionCwd ? requestedCwd : resolve(sessionCwd, requestedCwd))
    : (sessionCwd ?? process.cwd())
}

export async function resolveOffloadToolContext(
  ctx: Context, config: ResolvedOffloadConfig, exec: ToolRunContext,
  requestedCwd: string | undefined, purpose: OffloadLlmPurpose, inheritParentContext: boolean,
) {
  const cwd = resolveOffloadToolCwd(ctx, exec, requestedCwd)
  const llm = ctx.get('llm')
  const parentPrefix = inheritParentContext ? captureParentPrefix(exec) : undefined
  const routedHeader = exec.agent?.session.requestHeader()?.config
  const provider = config.llm.provider ?? parentPrefix?.provider ?? routedHeader?.provider ?? exec.agent?.options.provider
  const model = await resolveProviderFlashModel(llm, provider, parentPrefix?.parentModel ?? routedHeader?.model)
  const llmClient = resolveOffloadLlmClient(config.llm, {
    llm,
    route: { provider, model, sessionId: exec.agent?.session.id, purpose, ...(parentPrefix ? { parentPrefix } : {}) },
  })
  if (!llmClient) {
    throw new Error(`${purpose.replaceAll('-', '_')} requires an LLM route (DSH \`ctx.llm\` provider or \`llm.endpoint.baseUrl\` in plugin config).`)
  }
  return { cwd, llmClient }
}
