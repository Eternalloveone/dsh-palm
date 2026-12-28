/** Shared by the host roster, search and the mobile router. Membership is
 * authoritative. Paths only recover sessions missing from an older baseline. */
export interface WorkspaceMembership {
  readonly workspaceId?: string | undefined
  readonly sessionIds?: readonly string[] | undefined
  readonly path?: string | undefined
  readonly resourcePaths?: readonly string[] | undefined
}

export function normalizeWorkspacePath(path: string | undefined): string {
  if (typeof path !== 'string') return ''
  if (path.trim() === '/') return '/'
  const normalized = path.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  return /^(?:[a-z]:|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized
}

/** null = conflicting owners. undefined = no evidence. Neither may silently
 * choose the first workspace in a list whose order the user can change. */
export function workspaceOwners(entries: readonly WorkspaceMembership[]) {
  const ids = new Map<string, string | null>()
  const roots = new Map<string, string | null>()
  function put(index: Map<string, string | null>, key: string, id: string): void {
    if (!key) return
    index.set(key, !index.has(key) || index.get(key) === id ? id : null)
  }
  for (const entry of entries) {
    if (!entry.workspaceId) continue
    for (const sid of entry.sessionIds ?? []) put(ids, sid, entry.workspaceId)
    put(roots, normalizeWorkspacePath(entry.path), entry.workspaceId)
    for (const path of entry.resourcePaths ?? []) put(roots, normalizeWorkspacePath(path), entry.workspaceId)
  }
  function byPath(cwd?: string): string | null | undefined {
    let key = normalizeWorkspacePath(cwd)
    const unc = key.startsWith('//')
    const posix = key.startsWith('/') && !unc
    while (key) {
      if (roots.has(key)) return roots.get(key)
      const i = key.lastIndexOf('/')
      if (i <= (unc ? 1 : 0)) break
      key = key.slice(0, i)
    }
    return posix ? roots.get('/') : undefined
  }
  function owner(item: { sessionId: string; cwd?: string | undefined }): string | null | undefined {
    return ids.has(item.sessionId) ? ids.get(item.sessionId) : byPath(item.cwd)
  }
  return { ids, owner, byPath }
}
