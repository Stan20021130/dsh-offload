import { relative } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'

interface DshFsTargetLike {
  readonly targetKey: string
  readonly displayPath: string
}

interface DshFsStatLike {
  readonly type: string
  readonly version: unknown
}

interface DshFsServiceLike {
  resolve(
    requestedPath: string,
    options?: { readonly cwd?: string; readonly signal?: AbortSignal },
  ): Promise<DshFsTargetLike>
  stat(target: DshFsTargetLike, signal?: AbortSignal): Promise<DshFsStatLike | undefined>
}

interface DshWorkingDirLike {
  get?(session: unknown): string | undefined
  ensure?(agent: unknown, signal?: AbortSignal): Promise<string | undefined>
}

/**
 * Emit official DSH `fs/observed` events via `ctx.fs` for files whose verbatim
 * source code was directly embedded into an offload tool result.
 *
 * This registers the real CAS `info.version` with `dsh-fs-observation-policy`
 * so the main agent can immediately call `edit` on those files without wasting
 * an extra `read` turn (while preserving full stale-version safety).
 */
export async function observeFilesInSession(
  ctx: Context,
  exec: ToolExecution,
  filePaths: readonly string[],
  fallbackCwd?: string,
  deletedPaths: readonly string[] = [],
): Promise<ReadonlySet<string>> {
  const observed = new Set<string>()
  if (filePaths.length === 0) return observed

  const fsService = (ctx as unknown as { get(name: string): unknown }).get('fs') as DshFsServiceLike | undefined
  if (!fsService || typeof fsService.resolve !== 'function' || typeof fsService.stat !== 'function') {
    return observed
  }

  let cwd = fallbackCwd
  if (!cwd && exec.agent) {
    const wd = (ctx as unknown as { get(name: string): unknown }).get('workingDirectory') as DshWorkingDirLike | undefined
    try {
      cwd = (await wd?.ensure?.(exec.agent, exec.signal)) ?? wd?.get?.(exec.agent.session)
    } catch {
      cwd = wd?.get?.(exec.agent.session)
    }
  }

  const unique = [...new Set(filePaths)]
  const deleted = new Set(deletedPaths)
  await Promise.all(
    unique.map(async (filePath) => {
      try {
        const target = await fsService.resolve(filePath, {
          ...(cwd ? { cwd } : {}),
          signal: exec.signal,
        })
        const info = await fsService.stat(target, exec.signal)
        if (deleted.has(filePath) ? info !== undefined : info?.type !== 'file') return
        ;(ctx as unknown as { emit(event: string, ...args: unknown[]): void }).emit(
          'fs/observed',
          target,
          info ? { kind: 'present', version: info.version } : { kind: 'absent' },
          exec,
        )
        observed.add(filePath)
        if (cwd) {
          observed.add(relative(cwd, filePath).replace(/\\/g, '/'))
        }
        observed.add(target.displayPath.replace(/\\/g, '/'))
      } catch {
        // Best-effort observation; never fail the tool call if fs service rejects a path
      }
    }),
  )

  return observed
}
