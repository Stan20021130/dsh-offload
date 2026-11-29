import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'

export function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

export function relativeFile(cwd: string, path: string): string {
  return relative(cwd, path).replace(/\\/g, '/')
}

export async function isPhysicalPath(cwd: string, physicalCwd: string, file: string): Promise<boolean> {
  return relative(resolve(physicalCwd, relative(cwd, file)), await realpath(file)) === ''
}

/** Resolve a selected file to the same path for writes, snapshots and observation. */
export async function createScopedFileResolver(cwd: string, files: readonly string[]) {
  const physicalCwd = await realpath(cwd)
  const allowed = new Map<string, string>()
  for (const file of files) {
    const absolute = resolve(cwd, file)
    const rel = relativeFile(cwd, absolute)
    if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw new Error(`File outside the workspace: ${file}`)
    allowed.set(pathKey(rel), absolute)
  }
  return async (file: string) => {
    const allowedPath = allowed.get(pathKey(relativeFile(cwd, file)))
    if (!allowedPath) return undefined
    try {
      return await isPhysicalPath(cwd, physicalCwd, allowedPath) ? allowedPath : undefined
    } catch {
      return undefined
    }
  }
}
