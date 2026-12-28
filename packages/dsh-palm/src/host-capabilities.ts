/** Capability probes are shared by diagnostics and dispatch. No version string inference. */
function firstMethod<const T extends readonly string[]>(target: unknown, ...names: T): T[number] | undefined {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return undefined
  return names.find(name => typeof (target as Record<string, unknown>)[name] === 'function')
}

export const historyMethod = (session: unknown) => firstMethod(session, 'events', 'page')
export const searchMethod = (session: unknown) => firstMethod(session, 'searchStream', 'search')
export const childMethod = (runtime: unknown) => firstMethod(runtime, 'listChildren', 'listDescendants', 'remoteExportList')
export const modelMethod = (session: unknown, models: unknown) => firstMethod(models, 'catalog') ?? firstMethod(session, 'modelCatalog')

export function hostCapabilities(session: unknown, workspace: unknown, models: unknown, subagents: unknown) {
  return {
    history: firstMethod(session, 'follow') ? historyMethod(session) ?? null : null,
    state: Boolean(firstMethod(session, 'state')),
    search: searchMethod(session) ?? null,
    model: modelMethod(session, models) ?? null,
    children: childMethod(subagents) ?? null,
    workspaces: Boolean(firstMethod(workspace, 'follow')),
    resumeQueue: Boolean(firstMethod(session, 'resumeQueue')),
    projections: Boolean(firstMethod(session, 'projections')),
  }
}

export type HostCapabilities = ReturnType<typeof hostCapabilities>

export interface PassiveState {
  cursor: number
  active: boolean
  running: boolean
  queue: Array<{ id: string; rpcId?: string; placement: 'queued' | 'steering' | 'context'; content: unknown[] }> | null
  pendingInput: Array<'approval' | 'question' | 'other'>
}

/** Session.state is optional. A null queue means no live agent, not an empty active queue. */
export async function readPassiveState(session: unknown, sessionId: string, signal: AbortSignal): Promise<PassiveState | undefined> {
  const host = session as { state?: (args: { sessionId: string }, signal: AbortSignal) => Promise<PassiveState> }
  if (typeof host?.state !== 'function') return undefined
  signal.throwIfAborted()
  const state = await host.state({ sessionId }, signal)
  signal.throwIfAborted()
  if (!state || !Number.isSafeInteger(state.cursor) || state.cursor < -1 || typeof state.active !== 'boolean'
    || typeof state.running !== 'boolean' || !Array.isArray(state.pendingInput)
    || !state.pendingInput.every(kind => ['approval', 'question', 'other'].includes(kind))
    || (state.queue !== null && (!Array.isArray(state.queue) || !state.queue.every(item => typeof item?.id === 'string'
      && item.id.length > 0 && Array.isArray(item.content) && ['queued', 'steering', 'context'].includes(item.placement))))) {
    throw new Error('宿主会话状态格式无效')
  }
  return state
}
