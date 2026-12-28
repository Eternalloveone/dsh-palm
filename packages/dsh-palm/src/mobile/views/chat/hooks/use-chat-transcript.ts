import { useLayoutEffect, useMemo, useState } from 'react'
import { isTailUpdate } from '../../../render/row-change.ts'
import type { RenderMessage } from '../../../render/messages.ts'
import { createScopedStore } from '../../../session/chat-snapshot.ts'
import { collectDeliveries, latestDeliveryOf, mergeDeliveries, type DeliveryRecord } from '../../../session/deliveries.ts'
import { projectReading, projectTail, type ReadingProjection } from '../lib/reading-projection.ts'
import { newestTurnAnchor } from '../lib/turn-anchor.ts'
import { newestFoldTurn } from '../state/stream-state.ts'
import { useSessionRef } from './use-session-scope.ts'

interface Transcript {
  messages: readonly RenderMessage[]
  /** Latest structural change. Do not read live text or times from this snapshot. */
  structure: readonly RenderMessage[]
  outline: unknown
  reading: ReadingProjection
  entryIndex: number
  newestLoadedTurn: number | undefined
  turnAnchor: number | undefined
  delivery: DeliveryRecord | undefined
  deliveryFailed: boolean
}

/** Reuse structural facts only across a proven single-step tail. Keep just one full previous view. */
export function useChatTranscript(
  sessionId: string, messages: readonly RenderMessage[], outline: unknown, currentTurn: number,
): Transcript {
  const [ledgers] = useState(() => createScopedStore<DeliveryRecord[]>(8))
  const last = useSessionRef<Transcript | undefined>(sessionId, undefined)
  const { value, records } = useMemo(() => {
    const previous = last.current
    const same = messages === previous?.messages
    const tail = previous && isTailUpdate(previous.messages, messages)
    const structure = previous && (same || tail) ? previous.structure : messages
    const reuse = previous?.structure === structure
    let delivery = previous?.delivery
    let records: DeliveryRecord[] | undefined
    if (!reuse) {
      const prior = ledgers.get(sessionId) ?? []
      records = messages.length ? mergeDeliveries(prior, collectDeliveries(sessionId, messages)) : prior
      delivery = latestDeliveryOf(records, sessionId)
    }
    let reading: ReadingProjection | undefined
    if (previous && previous.outline === outline) {
      if (same) reading = previous.reading
      else if (tail) reading = projectTail(previous.reading, messages, previous.entryIndex)
    }
    const newestLoadedTurn = reuse ? previous.newestLoadedTurn : newestFoldTurn(messages)
    const entryIndex = reading && previous ? previous.entryIndex : undefined
    reading ??= projectReading({ messages, turnOutlineRaw: outline, currentTurn })
    const shownTurn = currentTurn > 0 ? currentTurn : reading.maxTurn
    if (reading.shownTurn !== shownTurn) reading = { ...reading, shownTurn }
    const turnAnchor = same ? previous.turnAnchor : tail
      ? newestTurnAnchor(messages.slice(-1)) ?? reading.lastUserAt : newestTurnAnchor(messages)
    const value: Transcript = {
      messages, structure, outline, reading, delivery, newestLoadedTurn, turnAnchor,
      entryIndex: entryIndex ?? reading.turnEntries.findIndex(entry => entry.turn === newestLoadedTurn),
      deliveryFailed: reuse ? previous.deliveryFailed : delivery !== undefined && messages.some(row =>
        row.kind === 'turn' && row.turn === delivery.turn && row.failed === true),
    }
    return { value, records }
  }, [sessionId, messages, outline, currentTurn, ledgers, last])
  useLayoutEffect(() => {
    if (records) ledgers.set(sessionId, records)
    last.current = value
  }, [ledgers, last, sessionId, records, value])
  return value
}
