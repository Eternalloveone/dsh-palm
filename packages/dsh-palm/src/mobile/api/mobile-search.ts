/** 会话内按 Palm 的消息坐标定位。全局合并可见的 0.4 排名与本地精确命中。 */
import type { ApiProxy } from '../../api-proxy-types.ts'
import type { SearchIndex, SearchIndexHit } from '../../search-index.ts'
import { hostExcerpt, readPosition, searchHostPage, storePosition, visibleField, type SearchPosition } from '../../host/session-search.ts'
import type { ServerResponse } from 'node:http'
import { writeJson } from '../../http.ts'
import { CHAT_SEARCH_HITS } from './constants.ts'
import { ordinarySearchSnapshot } from './search-snapshot.ts'

export interface SearchContext {
  res: ServerResponse
  parsed: { payload?: unknown }
  rpcId: string
  apiProxy: unknown
  ensureSearchIndex: () => Promise<unknown>
  /** 索引没覆盖全时催后台补扫一轮（搜索"D 版"：完整后分母去 `+`）。 */
  kickSearchIndex?: () => void
}

/** 把一条命中展开成手机端的行字段（最佳一条与逐条命中共用）。 */
function hitFields(hit: SearchIndexHit): Record<string, unknown> {
  return {
    seq: hit.seq,
    messageId: hit.messageId,
    ...(hit.partId === undefined ? {} : { partId: hit.partId }),
    ...(hit.turn === undefined ? {} : { turn: hit.turn }),
    ...(hit.step === undefined ? {} : { step: hit.step }),
    snippet: hit.snippet,
    ...(hit.paragraph === undefined ? {} : { paragraph: hit.paragraph }),
    ...(hit.matchIndex === undefined ? {} : { matchIndex: hit.matchIndex }),
    ranges: hit.ranges,
    user: hit.user,
  }
}

/** DSH 0.3 reports a deliberately disabled query index as a gateway error.
 * Never turn cancellation, permission failures or other storage errors into empty hits. */
export function searchDisabled(response: unknown): boolean {
  const result = (response as { result?: {
    ok?: boolean; value?: { available?: boolean }; error?: { code?: string; message?: string }
  } } | undefined)?.result
  if (result?.ok === true) return result.value?.available === false
  return result?.error?.code === 'gateway/internal'
    && /(?:^|: )session search is disabled:/i.test(result.error.message ?? '')
}

/** 搜索：会话内命中位置、跨会话分组，或旧接口所需的简短摘要。 */
export async function mobileSearch(ctx: SearchContext, legacySummary = false): Promise<void> {
  const { res, parsed, rpcId } = ctx
  const apiProxy = ctx.apiProxy as ApiProxy
  const body = (legacySummary ? { query: (parsed.payload as { query?: unknown })?.query, offset: 0 } : parsed.payload) as
    | { query?: unknown; sessionId?: unknown; sessions?: unknown; perSession?: unknown; offset?: unknown; cursor?: unknown }
    | undefined
  const query = typeof body?.query === 'string' ? body.query.trim() : ''
  if (!query || query.length > 4096) {
    writeJson(res, 200, {
      type: 'server-response',
      rpcId,
      result: { ok: false, error: { code: 'bad-request', message: '请输入 1 到 4096 字的搜索词' } },
    })
    return
  }
  const abort = new AbortController()
  const close = () => abort.abort()
  res.once('close', close)
  try {
    const started = performance.now()
    const reply = (value: Record<string, unknown>) => {
      const tookMs = Math.round((performance.now() - started) * 10) / 10
      if (!abort.signal.aborted) writeJson(res, 200, { type: 'server-response', rpcId, result: { ok: true, value: { ...value, tookMs } } })
    }
    const fallback = () => reply({ items: [], total: 0, hasMore: false, fallback: true, partial: true,
      ...(legacySummary && { available: false }) })
    const sessionId = typeof body?.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : undefined
    const clamp = (value: unknown, min: number, max: number, fallbackValue: number): number => {
      const parsedValue = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallbackValue
      return Math.min(Math.max(parsedValue, min), max)
    }
    const perSession = clamp(body?.perSession, 1, 5, 2)
    const sessionCap = clamp(body?.sessions, 1, 40, 12)
    const offset = clamp(body?.offset, 0, Number.MAX_SAFE_INTEGER, 0)
    const stream = sessionId || body?.offset !== undefined ? undefined : apiProxy.searchStream
    const position: SearchPosition | undefined = body?.cursor === undefined
      ? { offset, ...(offset === 0 && { titleOffset: 0 }), ...(stream && { seen: [] }) }
      : readPosition(apiProxy, query, body.cursor)
    if (!position) {
      writeJson(res, 200, { type: 'server-response', rpcId, result: { ok: false, error: { code: 'bad-request', message: '搜索已过期，请重新搜索' } } })
      return
    }
    const host = stream && position.seen ? searchHostPage(stream, query, position.seen, abort.signal) : undefined
    const db = await ctx.ensureSearchIndex().catch(() => undefined) as SearchIndex | undefined
    const index = db?.hasSessions() ? db : undefined
    if (sessionId !== undefined) {
      if (!index) return fallback()
      const { hits, hasMore } = index.querySessionOccurrences(query, sessionId, CHAT_SEARCH_HITS)
      const { total: matchedTotal, complete: indexComplete } = index.countSessionOccurrences(query, sessionId)
      if (!indexComplete) ctx.kickSearchIndex?.()
      const items = hits.map(hit => ({ kind: 'message', sessionId: hit.sessionId, ...hitFields(hit) }))
      return reply({ items, total: items.length, hasMore, matchedTotal, indexComplete, source: 'index' })
    }

    if (!index && !host) return fallback()
    const [snapshot, page] = await Promise.all([ordinarySearchSnapshot(apiProxy), host])
    if (abort.signal.aborted) return
    if (!index && !page) return fallback()
    const next: SearchPosition = {}
    const items = new Map<string, Record<string, unknown>>()
    const add = (id: string, fields: Record<string, unknown>) => {
      const meta = snapshot.byId.get(id)
      if (!meta) return
      const workspaceId = snapshot.workspace.get(id)
      const workspaceTitle = workspaceId ? snapshot.workspaceTitle.get(workspaceId) : undefined
      const title = meta.title ?? index?.sessionState(id)?.title
      items.set(id, { sessionId: id, workspaceId, workspaceTitle, title, ...fields })
    }
    let partial = snapshot.rosterPartial || (!!position.seen && page?.coverage.complete !== true)
    let progress: string | undefined
    if (page) {
      const seen = new Set(position.seen)
      for (const hit of page.hits) {
        if (seen.has(hit.sessionId)) continue
        seen.add(hit.sessionId)
        if (!visibleField(hit.field)) continue
        add(hit.sessionId, {
          kind: hit.field === 'title' ? 'title' : 'message',
          ...(typeof hit.title === 'string' && { title: hit.title }),
          ...hostExcerpt(hit),
        })
      }
      if (page.coverage.hasMore) {
        if (seen.size > (position.seen?.length ?? 0) && seen.size <= 4096) next.seen = [...seen]
        else partial = true
      }
      if (!page.coverage.complete) progress = page.coverage.progress?.state
    }
    let total = 0
    let nextOffset: number | undefined
    const local = index && (position.offset !== undefined || position.titleOffset !== undefined)
    if (index && local) {
      if (!index.covers(snapshot.sessions)) {
        partial = true
        ctx.kickSearchIndex?.()
      }
      if (position.titleOffset !== undefined) {
        const titles = index.titleHits(query, sessionCap + 1, position.titleOffset)
        for (const hit of titles.slice(0, sessionCap)) {
          if (!items.has(hit.sessionId)) add(hit.sessionId, { kind: 'title', title: hit.title, hits: 0 })
        }
        if (titles.length > sessionCap) next.titleOffset = position.titleOffset + sessionCap
      }
      if (position.offset !== undefined) {
        const groups = index.queryGroupsDetailed(query, { limits: perSession, sessions: sessionCap, offset: position.offset })
        total = groups.totalGroups
        partial ||= groups.truncated === true
        nextOffset = position.offset + groups.groups.length
        if (groups.hasMore && nextOffset > position.offset) next.offset = nextOffset
        for (const group of groups.groups) {
          add(group.sessionId, { kind: 'message', hits: group.hits, ...hitFields(group.best), messages: group.messages.map(hitFields) })
        }
      }
    }
    if (legacySummary) {
      const summaries = [...items.values()].map(item => ({ sessionId: item.sessionId, snippet: item.snippet ?? item.title ?? '' }))
      return reply({ items: summaries, hasMore: next.titleOffset !== undefined || next.offset !== undefined,
        source: 'index', available: false, partial })
    }
    const cursor = storePosition(apiProxy, query, next)
    const source = page ? local ? 'combined' : 'host' : 'index'
    reply({ items: [...items.values()], total: Math.max(total, items.size), hasMore: !!cursor,
      nextOffset, cursor, source, partial, progress, ...(position.seen && { available: !!page }) })
  } catch (error) {
    console.error('mobile.search failed', error)
    writeJson(res, 200, {
      type: 'server-response',
      rpcId,
      result: { ok: false, error: { code: 'internal', message: '搜索失败，请稍后重试' } },
    })
  } finally {
    res.off('close', close)
    abort.abort()
  }
}
