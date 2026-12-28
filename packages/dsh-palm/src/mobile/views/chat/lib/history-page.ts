/** Prepare and fold history pages, including jumps to non-adjacent search hits. */

import type { ChatPageResult } from '../../../data/chat-page.ts'
import {
  mergeTurnReports,
  missingTurnReports,
  renderRows,
  type EventFolder,
  type RenderMessage,
} from '../../../render/messages.ts'
import type { ChatSessionHandle } from '../hooks/use-chat-session.ts'

/** Dependencies for {@link prepareOlderPage}. */
export interface PrepareOlderOptions {
  sessionId: string
  /** Remember the raw host page for locate matching. */
  rememberRawPage(rows: readonly RenderMessage[]): void
  /** Per-session card-recovery bookkeeping (confirmed turns). */
  cardRecovery: { confirmed: Set<number> }
  /** Read report rows for turns whose card is missing from the page. */
  signal?: AbortSignal
  loadCards(sessionId: string, turns: readonly number[], signal?: AbortSignal, throughSeq?: number): Promise<RenderMessage[]>
  /** Remember recovered cards for the next open. */
  rememberCards(sessionId: string, cards: RenderMessage[]): void
}

/**
 * Render one older page and attach report cards that are recoverable now.
 * @param page - host page.
 * @param options - session id, raw-page sink, card bookkeeping.
 * @returns rows ready to adopt.
 */
export async function prepareOlderPage(page: ChatPageResult, options: PrepareOlderOptions): Promise<RenderMessage[]> {
  let older = renderRows(page.rows, false)
  // A settled turn whose `turn/end` arrived on the NEXT page: read its card now
  // so page and card commit together (the card must not appear later).
  const lackingTurns = missingTurnReports(older).slice(-3)
  if (lackingTurns.length > 0) {
    try {
      const recovered = await options.loadCards(options.sessionId, lackingTurns, options.signal, page.throughSeq)
      if (options.signal?.aborted) return []
      const cards = recovered.filter(card => !card.guessed && card.turn !== undefined && lackingTurns.includes(card.turn))
      if (cards.length > 0) {
        options.rememberCards(options.sessionId, cards)
        older = renderRows(mergeTurnReports(older, cards), false)
        for (const card of cards) if (card.turn !== undefined) options.cardRecovery.confirmed.add(card.turn)
      }
    } catch {
      // A failed card read must not block history paging.
    }
  }
  if (!options.signal?.aborted) options.rememberRawPage(page.rows)
  return older
}

/** Dependencies for {@link adoptOlderPage}. */
export interface AdoptOlderOptions {
  /** The page fold, when the session is opened (may still be undefined). */
  folder: EventFolder | undefined
  /** The session's single commit point (used when there is no fold yet). */
  commitRows: ChatSessionHandle['commitRows']
  /** Adopt the fold's new snapshot into the view. */
  applyRows(rows: RenderMessage[]): void
}

/** Preserve earlier searches when inserting a missing page between two loaded ranges. */
export function adoptOlderPage(
  older: readonly RenderMessage[],
  context: { maxRows?: number; first: RenderMessage; beforeSeq?: number },
  options: AdoptOlderOptions,
): void {
  const { folder } = options
  const pageMinSeq = older.reduce((min, row) => Math.min(min, row.startSeq ?? row.seq), Number.POSITIVE_INFINITY)
  const windowMinSeq = context.first.startSeq ?? context.first.seq
  const reseed = folder !== undefined && context.maxRows !== undefined && older.length > 0 && pageMinSeq >= windowMinSeq

  if (older.length && context.beforeSeq !== undefined && context.beforeSeq > windowMinSeq) {
    const merge = (rows: readonly RenderMessage[]) => {
      const incoming = new Set(older.map(row => row.id))
      return [...rows.filter(row => !incoming.has(row.id)), ...older].sort((a, b) => a.seq - b.seq)
    }
    if (!folder) options.commitRows(merge, { allowGuessedTails: false })
    else {
      folder.seed(merge(folder.snapshot()), folder.lastSeq)
      options.applyRows(folder.snapshot())
    }
  } else if (folder === undefined) {
    options.commitRows(previous => [...older, ...previous], { allowGuessedTails: false })
  } else if (reseed) {
    const pageMaxSeq = older.reduce((max, row) => Math.max(max, row.seq), Number.NEGATIVE_INFINITY)
    const keep = folder.snapshot().filter(row => (row.startSeq ?? row.seq) > pageMaxSeq)
    folder.seed([...older, ...keep], folder.lastSeq)
    options.applyRows(folder.snapshot())
  } else {
    folder.prepend(older)
    options.applyRows(folder.snapshot())
  }
}
