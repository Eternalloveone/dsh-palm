import type { ApiProxy } from '../api-proxy-types.ts'
import { defaultChatHistoryFetcher, fetchAlignedHistory, toWireEvent } from '../chat-window.ts'
import { coalesceTurnMessages, foldEvents } from '../mobile/render/messages.ts'
import type { SearchIndexerDeps } from '../search-indexer.ts'
import { documentRows } from './search-text.ts'

/** Reuse the history projection. A cold session.list may have no cached summary at all. */
export function indexHistoryReader(proxy: ApiProxy): SearchIndexerDeps['readRows'] {
  const fetch = defaultChatHistoryFetcher(proxy)
  return async (sessionId, beforeSeq, maxMessages, cut) => {
    const page = await fetchAlignedHistory(fetch, sessionId, beforeSeq, maxMessages, beforeSeq === undefined, cut, 'index')
    const events = page.events.map(toWireEvent)
    const folded = coalesceTurnMessages(foldEvents(events))
    const rows = documentRows(folded).map(row => ({
      messageId: row.messageId ?? `${sessionId}:${row.seq}`,
      seq: row.seq,
      ...(row.partId !== undefined ? { partId: row.partId } : {}),
      text: row.text,
      user: row.user,
      // 结构坐标（图谱寻址）：原样透传，缺了就不写，让库里保持「未知」。
      ...(row.turn === undefined ? {} : { turn: row.turn }),
      ...(row.step === undefined ? {} : { step: row.step }),
    }))
    // Include silent events in both cursors. An entire tool-only page may produce no documents.
    let nextBeforeSeq: number | undefined
    let throughSeq = -1
    for (const { seq } of events) {
      if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('invalid search history sequence')
      throughSeq = Math.max(throughSeq, seq)
      if (nextBeforeSeq === undefined || seq < nextBeforeSeq) nextBeforeSeq = seq
    }
    const title = page.projections?.values?.title
    return {
      rows, hasMore: page.hasMore, throughSeq,
      ...(typeof title === 'string' ? { title } : {}),
      ...(page.throughSeq === undefined ? {} : { cut: page.throughSeq }),
      ...(nextBeforeSeq === undefined ? {} : { nextBeforeSeq }),
    }
  }
}
