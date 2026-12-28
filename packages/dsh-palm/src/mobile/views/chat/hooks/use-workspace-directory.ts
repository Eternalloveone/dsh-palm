import { useCallback, useEffect, useRef, useState } from 'react'
import type { WorkspaceView } from '../../../../api-proxy-types.ts'
import { listWorkspaces, setSharedPin } from '../../../data/workspace.ts'
import { invalidateWorkspaceRoster } from '../../../data/invalidate-roster.ts'
import { rosterCached } from '../../../data/workspace-roster.ts'

interface Directory {
  items: readonly WorkspaceView[]
  shared?: ReadonlySet<string>
  writable?: boolean
}

/** Initial load, direct links, mutations and host notifications share one generation. */
export function useWorkspaceDirectory(toast: (message: string) => void) {
  const [directory, setDirectory] = useState<Directory>({ items: [] })
  const current = useRef(directory)
  const epoch = useRef(0)
  const writing = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout>>()
  const setWorkspaces = useCallback((items: readonly WorkspaceView[]) => {
    const cache = rosterCached()
    if (cache && items !== cache.items) return
    const old = current.current.items
    const same = old.length === items.length && old.every((row, i) => {
      const next = items[i]!
      return row.workspaceId === next.workspaceId && row.title === next.title && row.path === next.path &&
        row.updatedAt === next.updatedAt && row.defaultEnvironmentId === next.defaultEnvironmentId &&
        row.sessionIds?.join('\0') === next.sessionIds?.join('\0') && row.resourcePaths?.join('\0') === next.resourcePaths?.join('\0')
    })
    const next: Directory = { items: same ? old : items }
    if (Array.isArray(cache?.pinnedSessionIds)) {
      next.shared = new Set(cache.pinnedSessionIds)
      next.writable = cache.canPinSessions === true
    }
    ++epoch.current
    current.current = next
    setDirectory(next)
  }, [])
  const readDirectory = useCallback(async () => {
    const request = ++epoch.current
    const rows = (await listWorkspaces()) ?? []
    if (request === epoch.current) setWorkspaces(rows)
    return current.current.items
  }, [setWorkspaces])
  const requestDirectoryRefresh = useCallback(() => {
    ++epoch.current
    invalidateWorkspaceRoster()
    if (timer.current !== undefined) return
    timer.current = setTimeout(() => {
      timer.current = undefined
      void readDirectory().catch(() => { /* Keep the last good directory until reconnection. */ })
    }, 60)
  }, [readDirectory])
  useEffect(() => () => {
    ++epoch.current
    clearTimeout(timer.current)
    timer.current = undefined
  }, [])
  const toggleSharedPin = useCallback(async (sessionId: string) => {
    if (writing.current || !current.current.writable) return
    const pinned = !current.current.shared?.has(sessionId)
    const request = epoch.current
    writing.current = true
    try {
      const ids = await setSharedPin(sessionId, pinned)
      if (request !== epoch.current) return
      const next = { ...current.current, shared: new Set(ids) }
      current.current = next
      setDirectory(next)
      toast(pinned ? '已在 DSH 置顶' : '已取消 DSH 置顶')
    } catch {
      if (request === epoch.current) {
        toast('未确认 DSH 置顶状态，正在刷新')
        requestDirectoryRefresh()
      }
    } finally { writing.current = false }
  }, [requestDirectoryRefresh, toast])
  return {
    workspaces: directory.items, setWorkspaces, readDirectory, requestDirectoryRefresh,
    sharedPins: directory.shared, toggleSharedPin: directory.writable ? toggleSharedPin : undefined,
  }
}
