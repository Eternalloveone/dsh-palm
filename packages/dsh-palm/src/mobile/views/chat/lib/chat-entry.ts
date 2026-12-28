import { loadChatPage, type ChatPageResult } from '../../../data/chat-page.ts'
import { historyCursor, mergeTurnReports, missingTurnReports, renderRows, type RenderMessage } from '../../../render/messages.ts'
import { recallTurnReports } from '../../../session/chat-snapshot.ts'

export const OPEN_HISTORY_MAX_PAGES = 4
export const OPEN_HISTORY_TARGET_ROWS = 16

/** Retry a torn log once. A second incomplete cut is only a preview, never a replay floor. */
export async function readChatEntry(
  sessionId: string, focus: number | undefined, signal: AbortSignal,
  onAuthority: (page: ChatPageResult) => void, onIncomplete: (page: ChatPageResult) => void,
): Promise<ChatPageResult> {
  const before = focus === undefined ? undefined : focus + 1
  const receive = (page: ChatPageResult) => { if (!signal.aborted && !page.stale) onAuthority(page) }
  const first = await loadChatPage(sessionId, before, signal, ['models'], receive)
  signal.throwIfAborted()
  if (!first.stale) return first
  onIncomplete(first)
  const retry = await loadChatPage(sessionId, before, signal, ['models'], receive, undefined, { bypassEntryCache: true })
  signal.throwIfAborted()
  if (retry.stale) throw new Error('会话历史正在更新，暂时无法确认最新消息')
  return retry
}

/** No network work before the initial paint. Cards previously recovered for this session may join it. */
export function restoreTurnCards(sessionId: string, rows: RenderMessage[], confirmed: Set<number>): RenderMessage[] {
  const wanted = missingTurnReports(rows).slice(-4)
  if (!wanted.length) return rows
  const cards = recallTurnReports(sessionId, wanted).filter(card => !card.guessed)
  if (!cards.length) return rows
  for (const card of cards) if (card.turn !== undefined) confirmed.add(card.turn)
  return renderRows(mergeTurnReports(rows, cards), false)
}

/** Collect a bounded first screen. Never mutate a folder until its owner checks the result. */
export async function extendChatEntry(
  sessionId: string, tail: readonly RenderMessage[], signal: AbortSignal,
): Promise<{ older: RenderMessage[]; hasMore: boolean }> {
  let older: RenderMessage[] = []
  let hasMore = true
  const loaded = renderRows(tail, false).length
  for (let i = 0; i < OPEN_HISTORY_MAX_PAGES && hasMore && loaded + older.length < OPEN_HISTORY_TARGET_ROWS; i++) {
    const first = older[0] ?? tail[0]
    if (!first || signal.aborted) break
    const before = historyCursor(first)
    try {
      const page = await loadChatPage(sessionId, before, signal)
      if (signal.aborted || page?.stale || !Array.isArray(page?.rows)) break
      const rows = renderRows(page.rows, false)
      if (!rows.length) {
        // A silent empty page can mean a skewed cursor. Leave manual paging available.
        if (older.length) hasMore = page.hasMore
        break
      }
      hasMore = page.hasMore
      // Current hosts certify an exclusive cursor. Legacy pages may be inclusive or
      // use synthetic indices. For those, retain the bounded chain and dedupe on prepend.
      if (page.source && historyCursor(rows[0]!) >= before) break
      older = [...rows, ...older]
    } catch {
      break
    }
  }
  return { older, hasMore }
}
