import { loadChatCache } from './chat-cache.ts'
import { isUsableCachedPage, loadCachedHistory, mergeCachedPage } from './history-cache.ts'
import { rowIdentity } from '../render/messages.ts'

/** Both stores are optional. Only a validated page may seed the renderer. */
export async function readCachedTail(sessionId: string) {
  // A blocked browser database must not hold the pairing screen or SSE buffer.
  let timer: ReturnType<typeof setTimeout> | undefined
  const page = await Promise.race([
    loadCachedHistory<unknown>(sessionId),
    new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 800) }),
  ]).finally(() => clearTimeout(timer))
  const history = isUsableCachedPage(page) && page.rows.length
    ? { rows: page.rows, maxSeq: page.maxSeq, hasMore: page.hasMore === true } : undefined
  const rows = loadChatCache(sessionId)
  const local: unknown = { rows, maxSeq: 0, hasMore: true }
  if (!rows.length || !isUsableCachedPage(local)) return history
  const tail = { rows: local.rows, maxSeq: Math.max(...local.rows.map(row => row.seq)), hasMore: true }
  if (!history) return tail
  if (history.maxSeq >= tail.maxSeq) return history
  // A tab may close before the debounced archive commit. Join at a known
  // boundary only, otherwise the missing interval would become unreachable.
  const boundary = rowIdentity(history.rows.at(-1)!)
  if (!tail.rows.some(row => rowIdentity(row) === boundary)) return tail
  return mergeCachedPage(history, { ...tail, hasMore: history.hasMore })
}
