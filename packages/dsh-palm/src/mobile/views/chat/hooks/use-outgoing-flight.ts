import { useEffect, useRef } from 'react'
import type { RenderMessage } from '../../../render/messages.ts'
import type { QueueItemView } from '../../../mobile-types.ts'
import { AWAITING_TTL_MS, OUTGOING_TTL_MS, SEND_ECHO_GRACE_MS, flightProgress } from '../lib/outgoing-flight.ts'
import { useSessionState } from './use-session-scope.ts'

export interface OutgoingFlight {
  id: string
  text: string
  at: number
  afterSeq?: number
  acceptedAt?: number
  queued?: boolean
  ghostExpired?: boolean
  awaitingReady?: boolean
}

/** The local echo, delivery receipt and first output have independent clocks.
 * Timers use the original intent time even if the receipt arrives late. */
export function useOutgoingFlight(
  sessionId: string, messages: readonly RenderMessage[], queue: readonly QueueItemView[],
  onMissing: (flight: OutgoingFlight, first: boolean) => void,
) {
  const [flight, setOutgoing] = useSessionState<OutgoingFlight | undefined>(sessionId, undefined)
  const progress = flight && flightProgress(flight, messages)
  const inQueue = flight?.queued && queue.some(item => item.requestId === flight.id)
  const latest = useRef({ onMissing, flight, progress })
  latest.current = { onMissing, flight, progress }

  useEffect(() => {
    if (!flight) return
    const { id, at, acceptedAt } = flight
    const timers: number[] = []
    const schedule = (time: number, work: (current: OutgoingFlight) => void) => {
      timers.push(window.setTimeout(() => {
        const current = latest.current.flight
        if (current?.id === id && current.at === at) work(current)
      }, Math.max(0, time - Date.now())))
    }
    schedule(at + OUTGOING_TTL_MS, current => setOutgoing(previous =>
      previous?.id !== id ? previous : current.queued ? undefined : { ...previous, ghostExpired: true }))
    if (acceptedAt !== undefined && !flight.queued) {
      schedule(acceptedAt + 300, () => setOutgoing(previous =>
        previous?.id !== id ? previous : { ...previous, awaitingReady: true }))
    }
    schedule((acceptedAt ?? at) + AWAITING_TTL_MS, () => setOutgoing(undefined))
    return () => timers.forEach(timer => window.clearTimeout(timer))
  }, [flight?.id, flight?.at, flight?.acceptedAt, setOutgoing])

  useEffect(() => {
    if (!flight || flight.queued) return
    const checks = [1, 3].map(multiplier => window.setTimeout(() => {
      const current = latest.current
      if (current.flight?.id !== flight.id || current.progress?.landed || current.progress?.output) return
      current.onMissing(current.flight, multiplier === 1)
    }, SEND_ECHO_GRACE_MS * multiplier))
    return () => checks.forEach(timer => window.clearTimeout(timer))
  }, [flight?.id, flight?.at, flight?.queued])

  const ghost = !inQueue && !progress?.landed && !progress?.output && !flight?.ghostExpired ? flight : undefined
  const awaiting = !flight?.queued && !progress?.output && (progress?.landed || flight?.awaitingReady)
  return { setOutgoing, ghost, awaiting }
}
