import { useCallback, useEffect, useRef } from 'react'
import { barsSignature, createSessionStatus, describeBars, sessionStatusReducer, type StatusEvent } from '../../../stream/session-status.ts'
import { createStepReader, deriveStatusFrame, feedStatusFrame, type StatusFrameInput } from '../../../stream/status-feed.ts'
import { useSessionRef, useSessionState } from './use-session-scope.ts'
import type { StreamState } from '../state/stream-state.ts'

interface Options extends Omit<StatusFrameInput, 'rawRows'> {
  sessionId: string
  stream: StreamState
  getRunningTurn(): number | undefined
}

/** One session-scoped status machine. Renew leases and recompute the stalled state even on quiet turns. */
export function useChatStatus(options: Options) {
  const { sessionId, running, runningTurn, messages, queueItems, goal, goalBusy, todo, jobs, subagents, stream } = options
  const latest = useRef(options)
  latest.current = options
  const state = useSessionRef(sessionId, createSessionStatus)
  const step = useSessionRef(sessionId, createStepReader)
  const signature = useSessionRef(sessionId, '')
  const [bars, setBars] = useSessionState(sessionId, () => describeBars(createSessionStatus(), Date.now()), { snapshotKey: 'bars' })
  const shadowEvent = useCallback((event: StatusEvent) => {
    state.current = sessionStatusReducer(state.current, event)
  }, [state])
  const publish = useCallback((source: Options) => {
    const now = Date.now()
    const frame = deriveStatusFrame({ ...source, rawRows: source.stream.folder?.snapshot() ?? source.messages }, step.current)
    state.current = feedStatusFrame(state.current, frame, now)
    const next = describeBars(state.current, now)
    const key = barsSignature(next)
    if (signature.current === key) return
    signature.current = key
    setBars(next)
  }, [state, step, signature, setBars])
  useEffect(() => {
    publish(latest.current)
  }, [sessionId, running, runningTurn, messages, queueItems, goal, goalBusy, todo, jobs, subagents, stream, publish])
  useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => {
      const current = latest.current
      if (current.sessionId === sessionId && current.running) publish({ ...current, runningTurn: current.getRunningTurn() })
    }, 5000)
    return () => { window.clearInterval(timer) }
  }, [sessionId, running, publish])
  return { bars, shadowEvent }
}
