/**
 * Select the first candidate whose authoritative live turn state is idle.
 * Candidate order is supplied by the caller, typically longest session first.
 */
export async function selectIdlePerformanceSession(sessionIds, getState, explicitSessionId) {
  const candidates = explicitSessionId === undefined
    ? sessionIds
    : [explicitSessionId]

  for (const sessionId of candidates) {
    let state
    try {
      state = await getState(sessionId)
    } catch {
      // A failed or unsupported live-state query cannot establish an idle session.
      continue
    }
    const running = (state?.value ?? state)?.running
    if (running === false) return sessionId
  }

  const selection = explicitSessionId === undefined
    ? 'No session with a confirmed idle turn is available for mobile performance measurement.'
    : `Selected mobile performance session ${explicitSessionId} is not confirmed idle.`
  throw new Error(selection)
}
