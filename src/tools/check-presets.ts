import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'

export async function loadCheckPreset(cwd: string, name: string, signal: AbortSignal): Promise<string[]> {
  const path = join(cwd, '.dsh-offload.json')
  let content: string
  try {
    content = await readFile(path, { encoding: 'utf8', signal })
  } catch (error) {
    signal.throwIfAborted()
    const code = (error as NodeJS.ErrnoException).code
    throw new ToolArgsError([`Cannot read project presets from ${path}${code ? ` (${code})` : ''}.`])
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(content.replace(/^\uFEFF/, ''))
  } catch {
    throw new ToolArgsError([`Invalid JSON in ${path}.`])
  }
  const presets = parsed && typeof parsed === 'object' && 'presets' in parsed ? parsed.presets : undefined
  if (!presets || typeof presets !== 'object' || Array.isArray(presets)) {
    throw new ToolArgsError([`Expected a presets object in ${path}.`])
  }
  if (!Object.hasOwn(presets, name)) throw new ToolArgsError([`Unknown check preset ${JSON.stringify(name)} in ${path}.`])
  const commands = (presets as Record<string, unknown>)[name]
  if (!Array.isArray(commands) || !commands.length || !commands.every((command) => typeof command === 'string' && command.trim())) {
    throw new ToolArgsError([`Preset ${JSON.stringify(name)} must contain a non-empty array of command strings.`])
  }
  return commands.map((command) => command.trim())
}
