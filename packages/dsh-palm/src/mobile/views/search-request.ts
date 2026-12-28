/** 优先保留消息坐标。旧宿主只认识 offset，未建索引时仍尝试旧入口。 */
import { searchAll, searchSessions } from '../data/session.ts'
import { loadPersistedList } from '../session/list-persist.ts'
import type { SearchHit, SearchPage } from './SearchView.tsx'

function withSearchMeta(item: SearchHit): SearchHit {
  const workspaceId = item.workspaceId
  const row = workspaceId === undefined || workspaceId === ''
    ? undefined
    : loadPersistedList(workspaceId)?.rows.find(candidate => String(candidate.sessionId) === item.sessionId)
  const title = item.title !== undefined && item.title !== '' ? item.title : row?.title
  return {
    ...item,
    ...(title === undefined || title === '' ? {} : { title }),
    ...(row !== undefined && Number.isFinite(row.updatedAt) ? { updatedAt: row.updatedAt } : {}),
  }
}

export async function searchPageFor(term: string, signal?: AbortSignal, cursor?: string | number): Promise<SearchPage> {
  const paging = typeof cursor === 'number' ? { offset: cursor } : cursor ? { cursor } : {}
  const result = await searchSessions({ query: term, perSession: 2, sessions: 12, ...paging }, signal)
  signal?.throwIfAborted()
  if (result.fallback) {
    const legacy = await searchAll(term, signal)
    return { items: legacy.items.map(withSearchMeta), partial: true }
  }
  const next = result.cursor ?? (result.nextOffset !== undefined && result.nextOffset > (paging.offset ?? 0) ? result.nextOffset : undefined)
  return {
    items: result.items.map(withSearchMeta),
    ...(result.hasMore && next !== undefined && { cursor: next, hasMore: true }),
    ...(result.progress && { progress: result.progress }),
    ...(result.available === false && { available: false }),
    partial: result.partial === true || (result.hasMore && next === undefined),
  }
}
