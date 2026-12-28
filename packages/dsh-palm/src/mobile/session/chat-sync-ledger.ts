/**
 * Reuse only the exact network cut while this session is continuously observed.
 * Disk is best effort and may still contain an older cut. The host filters SSE
 * by session, so silence after leaving a session says nothing about freshness.
 */
import type { ChatPageResult } from '../data/chat-page-types.ts'
export const SYNC_TRUST_MS = 120_000

interface LedgerEntry {
  syncedAt?: number
  request?: string
  page?: ChatPageResult
}

const entries = new Map<string, LedgerEntry>()
const MAX_ENTRIES = 4

function replaceEntry(sessionId: string, entry: LedgerEntry): void {
  if (!sessionId) return
  entries.delete(sessionId)
  entries.set(sessionId, entry)
  if (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value!)
}

export function noteChatSynced(sessionId: string, at: number = Date.now()): void {
  replaceEntry(sessionId, { syncedAt: at })
}

/** A newer read, a frame, or losing observation revokes even an in-flight cut. */
export function beginChatSync(sessionId: string, request: string) {
  const entry: LedgerEntry = { request }
  replaceEntry(sessionId, entry)
  const canPublish = () => entries.get(sessionId) === entry
  const synced = (page: ChatPageResult): boolean => {
    if (!canPublish() || page.stale || !page.rows.length) return false
    entry.syncedAt = Date.now()
    entry.page = { ...page }
    delete entry.page.serverNow
    return true
  }
  return { synced, canPublish }
}

export function syncedChatPage(sessionId: string, request: string): ChatPageResult | undefined {
  const entry = entries.get(sessionId)
  if (entry?.request !== request || !canSkipEntryRead(sessionId)) return undefined
  return entry.page
}

export function noteChatFrame(sessionId: string): void {
  entries.delete(sessionId)
}
/**
 * 作废这一场的账本条目：下一次进会话**必须**重新问宿主。
 *
 * 供"已经知道本地那份是旧的"的路径使用 —— 水位对账（宿主水位领先本地折叠太多，
 * 说明那段内容永远不会以帧的形式到齐）就是典型。不在这里作废，重读尾页会被
 * {@link canSkipEntryRead} 判成"刚同步过"而直接吃本地缓存：自愈变成读自己，
 * 水位永远停在原地（2026-11-16 真机：`localSeq` 连续两次对账都是 2220，
 * 宿主已走到 3193 / 3424）。
 */
export function bustChatSync(sessionId: string): void {
  if (sessionId === '') return
  entries.delete(sessionId)
}

/**
 * 这一次进会话能不能直接用手上那份、跳过网络重取。
 *
 * @param sessionId - 会话 id
 * @param now - 当前时间（毫秒），注入便于测试
 * @returns true = 刚同步过且之后没有新帧（可以直接用本地行）
 */
export function canSkipEntryRead(sessionId: string, now: number = Date.now()): boolean {
  if (sessionId === '') return false
  const entry = entries.get(sessionId)
  if (entry?.syncedAt === undefined) return false
  const age = now - entry.syncedAt
  return age >= 0 && age <= SYNC_TRUST_MS
}

/** Losing the connection invalidates the no-new-events assumption. */
export function resetChatSyncLedger(): void {
  entries.clear()
}
