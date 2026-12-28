import { useSessionRef } from './use-session-scope.ts'

/** 补读状态。 */
export interface CardRecoveryState {
  busy: boolean
  pending: boolean
  cooling: Map<number, number>
  confirmed: Set<number>
}

/** Replace both records synchronously on every session change, including A → B → A. */
export function useCardRecoveryReset(sessionId: string) {
  const cardRecoveryRef = useSessionRef<CardRecoveryState>(sessionId, () => ({
    busy: false, pending: false, cooling: new Map(), confirmed: new Set(),
  }))
  const liveClosedTurnsRef = useSessionRef(sessionId, () => new Set<number>())
  return { cardRecoveryRef, liveClosedTurnsRef }
}
