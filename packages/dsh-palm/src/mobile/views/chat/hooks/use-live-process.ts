import { useMemo, useLayoutEffect, useEffect } from 'react'
import { reportError } from '../../../data/diag.ts'
import { perfEnabled } from '../../../platform/perf.ts'
import type { RenderMessage } from '../../../render/messages.ts'
import { clampAnchorToOwnTurn } from '../lib/turn-anchor.ts'
import { useSessionRef } from './use-session-scope.ts'

/** A corrected start may move earlier within one turn, never before its last user message. */
export function useTurnClock(
  sessionId: string, running: boolean, runningTurn: number | undefined,
  start: number | null | undefined, floor: number | undefined,
): number | undefined {
  const memory = useSessionRef<{ turn: number | undefined; at: number } | undefined>(sessionId, undefined)
  const at = clampAnchorToOwnTurn(start, floor)
  const previous = memory.current
  const kept = running && at != null && previous && previous.turn === runningTurn
    ? clampAnchorToOwnTurn(Math.min(at, previous.at), floor) ?? at : at ?? undefined
  useLayoutEffect(() => {
    if (!running) memory.current = undefined
    else if (kept !== undefined) memory.current = { turn: runningTurn, at: kept }
  }, [memory, running, runningTurn, kept])
  return kept
}

function carriesProcess(row: RenderMessage): boolean {
  return !!(row.tools?.length || row.flow?.length || row.reasoning)
}

/** Preserve the current turn's process while a partial page replaces its live rows. */
export function useLiveProcess(
  sessionId: string, liveTurn: number | undefined, messages: readonly RenderMessage[],
  structure: readonly RenderMessage[],
): RenderMessage | undefined {
  const kept = useSessionRef<Pick<RenderMessage, 'turn' | 'tools' | 'flow' | 'reasoning'> | undefined>(sessionId, undefined)
  const reported = useSessionRef<number | undefined>(sessionId, undefined)
  const tail = messages.at(-1)
  const earlier = useMemo(() => liveTurn === undefined ? undefined
    : structure.find((row, index) => index < structure.length - 1 && row.turn === liveTurn && carriesProcess(row)),
  [structure, liveTurn])
  const source = liveTurn !== undefined && tail?.turn === liveTurn && carriesProcess(tail) ? tail : earlier
  useEffect(() => {
    if (!perfEnabled() || liveTurn === undefined || reported.current === liveTurn || !source) return
    const timer = setTimeout(() => {
      if (typeof document === 'undefined' || document.querySelector('.chat-proc')) return
      reported.current = liveTurn
      void reportError({
        kind: 'proc-vanish',
        sessionId,
        at: Date.now(),
        rows: messages.slice(-24).map(row => ({
          id: row.id,
          kind: row.kind,
          turn: row.turn ?? null,
          step: row.step ?? null,
          seq: row.seq,
          startSeq: row.startSeq ?? null,
          pending: row.pending === true,
          textLength: (row.text ?? '').length,
          toolCalls: (row.tools ?? []).map(tool => tool.callId),
        })),
        pairs: [],
      }, 'proc-vanish').catch(() => {})
    }, 400)
    return () => { clearTimeout(timer) }
  }, [sessionId, source, liveTurn, messages, reported])
  useLayoutEffect(() => {
    if (liveTurn === undefined) kept.current = undefined
    else if (source) {
      const { turn, tools, flow, reasoning } = source
      kept.current = { turn, tools, flow, reasoning }
    }
  }, [kept, liveTurn, source])
  return useMemo(() => {
    if (liveTurn === undefined || source) return undefined
    const snapshot = kept.current
    if (snapshot?.turn !== liveTurn) return undefined
    return {
      id: `live-proc:${liveTurn}`, kind: 'assistant', text: '', time: tail?.time ?? 0,
      seq: (tail?.seq ?? 0) + 0.001, pending: true, ...snapshot,
    } as RenderMessage
  }, [liveTurn, source, kept, tail])
}
