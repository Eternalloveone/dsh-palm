import { randomUUID } from 'node:crypto'

interface HostHit {
  sessionId: string
  snippet: string
  title?: string
  field?: string
  highlights?: readonly { start: number; end: number }[]
}
interface Coverage {
  type: 'done'
  hasMore: boolean
  available: boolean
  complete: boolean
  progress?: { state: string }
}
type Frame = { type: 'matches'; items: readonly HostHit[] } | Coverage
type Request = { query: string; archived?: 'exclude'; seen?: readonly string[]; continuation?: boolean; expanded?: boolean }
export type HostSearchStream = (request: Request, signal: AbortSignal) => AsyncIterable<Frame>

export function streamOf(controller: unknown): HostSearchStream | undefined {
  const host = controller as { searchStream?: HostSearchStream }
  return typeof host.searchStream === 'function' ? host.searchStream.bind(host) : undefined
}

export async function collectSearch(stream: HostSearchStream, request: Request, signal: AbortSignal) {
  signal.throwIfAborted()
  const hits: HostHit[] = []
  for await (const frame of stream(request, signal)) {
    signal.throwIfAborted()
    if (frame.type === 'done') return { hits, coverage: frame }
    if (frame.type !== 'matches' || !Array.isArray(frame.items) || hits.length + frame.items.length > 2048) break
    for (const hit of frame.items) {
      if (typeof hit?.sessionId !== 'string' || !hit.sessionId || typeof hit.snippet !== 'string') throw new Error('无效的宿主命中')
      hits.push(hit)
    }
  }
  throw new Error('session.searchStream 未返回 done 帧')
}

export function visibleField(field?: string): boolean {
  return field === 'title' || field === 'prompt' || field === 'response'
}

export function hostExcerpt(hit: HostHit) {
  const snippet = hit.snippet.slice(0, 4096)
  const ranges: [number, number][] = []
  for (const { start, end } of hit.highlights ?? []) {
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= (ranges.at(-1)?.[1] ?? 0)
      && end > start && end <= snippet.length) ranges.push([start, end])
  }
  return { snippet, ranges, field: hit.field }
}

/** 手机断开时取消；旧 provider 忽略取消时，超时也不能挡住本地搜索。 */
export async function searchHostPage(stream: HostSearchStream, query: string, seen: readonly string[], outer: AbortSignal) {
  const controller = new AbortController()
  const signal = AbortSignal.any([outer, controller.signal])
  const timeout = setTimeout(() => controller.abort(), 1800)
  try {
    const request: Request = { query, archived: 'exclude', ...(seen.length ? { continuation: true, expanded: true, seen } : {}) }
    const page = await Promise.race([
      collectSearch(stream, request, signal),
      new Promise<undefined>(resolve => signal.addEventListener('abort', () => resolve(undefined), { once: true })),
    ])
    return page?.coverage.available === true ? page : undefined
  } catch {
    return undefined
  } finally {
    clearTimeout(timeout)
    controller.abort()
  }
}

/** 隐藏会话的 id 只能留在宿主。游标与本次插件实例及原查询绑定，短期内允许重试。 */
export interface SearchPosition { offset?: number; titleOffset?: number; seen?: readonly string[] }
const cursors = new WeakMap<object, Map<string, { query: string; expires: number; position: SearchPosition }>>()

export function readPosition(proxy: object, query: string, cursor: unknown): SearchPosition | undefined {
  const entry = typeof cursor === 'string' ? cursors.get(proxy)?.get(cursor) : undefined
  return entry && entry.expires > Date.now() && entry.query === query ? entry.position : undefined
}

export function storePosition(proxy: object, query: string, position: SearchPosition): string | undefined {
  if (!Object.keys(position).length) return undefined
  const entries = cursors.get(proxy) ?? new Map()
  for (const [key, value] of entries) if (value.expires <= Date.now()) entries.delete(key)
  if (entries.size >= 64) entries.delete(entries.keys().next().value)
  const key = randomUUID()
  entries.set(key, { query, expires: Date.now() + 5 * 60_000, position })
  cursors.set(proxy, entries)
  return key
}
