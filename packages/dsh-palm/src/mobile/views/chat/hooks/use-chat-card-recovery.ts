import { useEffect, useRef } from 'react'
import { renderRows, mergeTurnReports, type RenderMessage } from '../../../render/messages.ts'
import { rememberTurnReports } from '../../../session/chat-snapshot.ts'
import { turnReportsToRecover } from '../lib/card-recovery.ts'
import { CARD_SYNC_COOLDOWN_MS } from '../lib/chat-constants.ts'
import { readTurnReports, reportCardDiagnostic, REPORT_RECOVERY_WINDOW_TURNS } from '../lib/chat-turn-report.ts'
import type { ChatSessionHandle } from './use-chat-session.ts'
import type { useCardRecoveryReset } from './use-card-recovery-reset.ts'

type Options = ReturnType<typeof useCardRecoveryReset> & {
  sessionId: string
  messages: readonly RenderMessage[]
  openTurn: number | undefined
  commitRows: ChatSessionHandle['commitRows']
  tick: number
  schedule(): void
}

/** Keep one in-flight read while this session is visible. Coalesce structural changes behind it. */
export function useChatCardRecovery(options: Options): void {
  const { sessionId, messages, openTurn, cardRecoveryRef, liveClosedTurnsRef, tick } = options
  const request = useRef<AbortController>()
  const latest = useRef(options)
  latest.current = options
  useEffect(() => {
    const state = cardRecoveryRef.current
    return () => {
      request.current?.abort()
      state.busy = false
      state.pending = false
    }
  }, [sessionId, cardRecoveryRef])
  useEffect(() => {
    const state = cardRecoveryRef.current
    if (state.busy) { state.pending = true; return }
    const rows = renderRows(messages)
    const wanted = turnReportsToRecover({
      state, rows, openTurn, liveClosed: liveClosedTurnsRef.current, now: Date.now(),
      windowTurns: REPORT_RECOVERY_WINDOW_TURNS,
    })
    if (!wanted.length) return
    const controller = new AbortController()
    request.current = controller
    state.busy = true
    const current = () => !controller.signal.aborted && state === cardRecoveryRef.current
    void readTurnReports(sessionId, wanted, controller.signal).then(result => {
      if (!current()) return
      const recovered = result.rows.filter(row => row.turn !== undefined && row.turn !== latest.current.openTurn
        && !liveClosedTurnsRef.current.has(row.turn))
      if (recovered.length) {
        for (const card of recovered) if (card.turn !== undefined) state.confirmed.add(card.turn)
        rememberTurnReports(sessionId, recovered)
        latest.current.commitRows(previous => mergeTurnReports(previous, recovered))
      } else if (!result.rows.length) reportCardDiagnostic(rows, wanted, result)
    }).catch(() => { /* Retain the body when an optional card read fails. */ }).finally(() => {
      if (!current()) return
      request.current = undefined
      state.busy = false
      const until = Date.now() + CARD_SYNC_COOLDOWN_MS
      for (const turn of wanted) state.cooling.set(turn, until)
      if (state.pending) {
        state.pending = false
        latest.current.schedule()
      }
    })
  }, [messages, sessionId, openTurn, tick, cardRecoveryRef, liveClosedTurnsRef])
}
