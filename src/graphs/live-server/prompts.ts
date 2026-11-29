import type { OffloadLlmClient } from '../../llm/client.js'
import type { LlmPatchProposal, ProposedEdit } from '../fix-loop/types.js'
import type { LiveServerState } from './types.js'

const MAX_PROMPT_CHARS = 48_000

const LIVE_SERVER_SYSTEM_PROMPT = `You are a surgical backend engineer fixing runtime bugs inside an automated live-server verification state machine.
You are given:
1. The goal and server start command
2. Live HTTP probe results, project check command results, and correlated server logs
3. Verbatim source code of the implicated server implementation files (already read and observed for you)
4. Prior attempt notes (if a previous round was rolled back)

Your job: fix the root causes so the server boots and every live check passes on the next restart.
Return ONLY ONE valid JSON object (or native \`edit\` tool calls when in DIRECT EDIT MODE):
{
  "analysis": "1-2 concise sentences identifying the root causes fixed",
  "edits": [
    {
      "file": "relative/path/to/file.ts",
      "old_string": "exact verbatim text copied from the files below (include 1-2 surrounding lines so it matches uniquely)",
      "new_string": "exact fixed replacement preserving original indentation",
      "reason": "short 1-line explanation"
    }
  ]
}

STRICT RULES:
- Fix failing live checks in one response whenever their root causes are visible in the files below.
- NEVER edit test files unless \`Allow editing test files\` is YES.
- Every \`old_string\` MUST match the provided file BYTE-FOR-BYTE and appear uniquely.
- Keep internal reasoning brief and direct.`

export function buildLiveServerPatchPrompt(state: Readonly<LiveServerState>): string {
  const parts: string[] = []
  parts.push(`Iteration: ${state.iteration} of ${state.maxIterations}`)
  parts.push(`Goal: ${state.input.goal}`)
  parts.push(`Start command: \`${state.input.startCommand}\``)
  for (const service of state.input.services ?? []) {
    parts.push(`Dependency ${service.name}: \`${service.startCommand}\` (${service.readiness ?? 'http'} readiness)`)
  }
  parts.push(`Allow editing test files: ${state.input.allowEditTests === true ? 'YES' : 'NO (strictly forbidden)'}`)

  const cycle = state.lastCycle
  if (cycle) {
    parts.push('\n## Live Server Verification Results')
    if (cycle.verificationError) parts.push(cycle.verificationError)
    if (!cycle.booted) {
      parts.push(`SERVER FAILED TO BOOT on port ${cycle.port}: ${cycle.bootError ?? 'unknown boot error'}`)
      if (cycle.serverLogsTail) {
        parts.push('Server startup logs:')
        parts.push('```text')
        parts.push(cycle.serverLogsTail.slice(-3_500))
        parts.push('```')
      }
    } else {
      const passed = cycle.probeResults.filter((r) => r.passed)
      const failed = cycle.probeResults.filter((r) => !r.passed)
      parts.push(`Server booted on port ${cycle.port} (${cycle.bootDurationMs}ms). Probes: ${passed.length}/${cycle.probeResults.length} passed, ${failed.length} failed.`)
      for (const r of failed) {
        parts.push(`\n### FAIL: ${r.name} (${r.method} ${r.path})`)
        parts.push(`- Status: ${r.status ?? 'network/timeout error'}`)
        parts.push(`- Failures: ${r.failures.join('; ')}`)
        if (r.responseBodySnippet) {
          parts.push(`- Response body: ${r.responseBodySnippet.slice(0, 700)}`)
        }
        if (r.serverLogDelta) {
          parts.push(`- Correlated server logs during this request:\n\`\`\`text\n${r.serverLogDelta.slice(0, 1_500)}\n\`\`\``)
        }
      }
      if (passed.length > 0) {
        parts.push(`\nAlready passing probes (DO NOT regress these): ${passed.map((p) => p.name).join(', ')}`)
      }
      const failedCommands = cycle.commandResults.filter((result) => !result.passed)
      const passedCommands = cycle.commandResults.filter((result) => result.passed)
      for (const result of failedCommands.slice(0, 4)) {
        parts.push(`\n### FAIL command: ${result.command} (${result.timedOut ? 'timed out' : `exit=${result.exitCode ?? 'unknown'}`})`)
        if (result.rawOutput) parts.push(`\`\`\`text\n${result.rawOutput.slice(-1_200)}\n\`\`\``)
      }
      if (passedCommands.length) {
        parts.push(`\nAlready passing commands (DO NOT regress these): ${passedCommands.map((result) => result.command).join(', ')}`)
      }
    }
  }

  if (state.attempts.length > 0) {
    parts.push('\n## Prior Attempts')
    for (const att of state.attempts.slice(-3)) {
      const note = att.note ? ` — ${att.note}` : ''
      parts.push(`- Round ${att.iteration} [${att.status}] (${att.errorsBefore} -> ${att.errorsAfter} failures): ${att.analysis}${note}`)
    }
  }

  if (state.modifiedFilesMap.size > 0) {
    parts.push(`\nAlready modified and retained files: ${[...state.modifiedFilesMap.values()].map((f) => f.file).join(', ')}`)
  }

  parts.push('\n## Implicated Implementation Files (VERBATIM SOURCE — copy exact `old_string` from here)')
  for (const f of state.implFiles) {
    parts.push(`<file path="${f.file}" totalLines="${f.totalLines}" complete="${f.isComplete}" reason="${f.reason}">`)
    parts.push(f.content)
    parts.push('</file>')
  }

  return parts.join('\n').slice(0, MAX_PROMPT_CHARS)
}

function parsePatchJson(rawText: string, modelLabel: string): LlmPatchProposal {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start === -1 || end <= start) {
    throw new Error('no JSON object found in live-server LLM response')
  }
  const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>
  const analysis = typeof parsed['analysis'] === 'string' && parsed['analysis'].trim()
    ? parsed['analysis'].trim()
    : 'Applied targeted live-server fixes.'
  if (!Array.isArray(parsed['edits'])) {
    throw new Error('live-server JSON missing `edits` array')
  }
  const edits: ProposedEdit[] = []
  for (const item of parsed['edits']) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    if (
      typeof rec['file'] === 'string' && rec['file'].trim()
      && typeof rec['old_string'] === 'string' && rec['old_string'].length > 0
      && typeof rec['new_string'] === 'string'
    ) {
      edits.push({
        file: rec['file'].trim().replace(/\\/g, '/').replace(/^\.\//, ''),
        old_string: rec['old_string'],
        new_string: rec['new_string'],
        ...(rec['replace_all'] === true ? { replace_all: true } : {}),
        ...(typeof rec['reason'] === 'string' && rec['reason'].trim() ? { reason: rec['reason'].trim() } : {}),
      })
    }
  }
  return { analysis, edits, modelLabel }
}

export async function generateLiveServerPatch(
  state: Readonly<LiveServerState>,
  client: OffloadLlmClient,
  options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
): Promise<LlmPatchProposal> {
  if (options.signal?.aborted) {
    throw new Error('live-server patch generation aborted')
  }
  const controller = new AbortController()
  const onAbort = () => controller.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(
    () => controller.abort(new Error(`live-server LLM timed out after ${options.timeoutMs}ms`)),
    options.timeoutMs,
  )
  if (typeof timer === 'object' && 'unref' in timer) timer.unref()

  try {
    const response = await client.complete({
      system: LIVE_SERVER_SYSTEM_PROMPT,
      prompt: buildLiveServerPatchPrompt(state),
      signal: controller.signal,
    })
    const proposal = parsePatchJson(response.text, client.label)
    return response.usage ? { ...proposal, usage: response.usage } : proposal
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}
