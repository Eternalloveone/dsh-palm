export interface AgentLookup {
  get(sessionId: string): unknown
}

/** DSH 0.4 resolves the preset and filters user-invocable skills for this session. */
export interface SessionServices {
  controller?: { resolveAgent(id: string): Promise<{ agent: unknown } | { error: unknown }> } | undefined
  catalog?: { list(request: { sessionId: string }, signal: AbortSignal): Promise<{
    skills: readonly { name: string; description: string }[]
  }> } | undefined
}

export interface SessionAgentDeps {
  agents?: AgentLookup | undefined
  sessionServices?: SessionServices
}

/** Mutations must resolve their own session. Read-only roster queries stay cold. */
export async function resolveSessionAgent(deps: SessionAgentDeps, id: string | undefined) {
  if (!id) return
  const live = deps.agents?.get(id)
  const controller = deps.sessionServices?.controller
  if (live != null || !controller?.resolveAgent) return live
  const result = await controller.resolveAgent(id)
  if (!('agent' in result) || result.agent == null) throw new Error('Session unavailable')
  return result.agent
}
