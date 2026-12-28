/** Workspace operations for all mobile entry points. */
import { callUnary } from '../../platform/rpc.ts'
import { WORKSPACE_ROSTER_TTL_MS } from '../limits.ts'
import { rosterCached, rosterInFlight, setRosterCached, setRosterInFlight } from '../workspace-roster.ts'
// 花名册失效的唯一出口在数据层（api.ts 只是转出），域实现直接用它。
import { invalidateWorkspaceRoster } from '../invalidate-roster.ts'
import type { AgentPresetRoster, UploadedAttachment, WorkspaceCreateResult } from '../../mobile-types.ts'
import type { WorkspaceView } from '../../../api-proxy-types'

/** The workspace roster (session ids come back per workspace). */
export async function listWorkspaces(): Promise<WorkspaceView[]> {
  const cached = rosterCached()
  if (cached !== undefined && Date.now() - cached.at < WORKSPACE_ROSTER_TTL_MS) return cached.items
  const inFlight = rosterInFlight()
  if (inFlight !== undefined) return inFlight
  const run: Promise<WorkspaceView[]> = callUnary<{
    items: WorkspaceView[]; pinnedSessionIds?: string[]; canPinSessions?: boolean
  }>('workspace.list', {})
    .then(({ items, pinnedSessionIds, canPinSessions }) => {
      if (rosterInFlight() === run) setRosterCached({ at: Date.now(), items, pinnedSessionIds, canPinSessions })
      return items
    })
    .finally(() => { if (rosterInFlight() === run) setRosterInFlight(undefined) })
  setRosterInFlight(run)
  return run
}

export async function setSharedPin(sessionId: string, pinned: boolean): Promise<string[]> {
  const method = pinned ? 'workspace.pinSession' : 'workspace.unpinSession'
  const value = await callUnary<{ pinnedSessionIds: string[] }>(method, { sessionId })
  const ids = value?.pinnedSessionIds
  if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string') || ids.includes(sessionId) !== pinned) {
    throw new Error('未确认 DSH 置顶状态')
  }
  invalidateWorkspaceRoster()
  return ids
}

/** Create a workspace from an existing host directory (does not mkdir). */
export async function createWorkspace(path: string): Promise<WorkspaceCreateResult> {
  const created = await callUnary<WorkspaceCreateResult>('workspace.create', { path })
  // 刚建好的工作区必须立刻出现在花名册里，不能被 5 秒窗口挡住。
  invalidateWorkspaceRoster()
  return created
}

/** Remove a workspace registration (the directory and session logs stay). */
export async function deleteWorkspace(workspaceId: string): Promise<{ deleted: true }> {
  const deleted = await callUnary<{ deleted: true }>('workspace.delete', { workspaceId })
  // 删掉的行不能再从复用窗口里画回来。
  invalidateWorkspaceRoster()
  return deleted
}

/** Rename a workspace's display title (host validates trim/conflict). */
export async function renameWorkspace(workspaceId: string, title: string): Promise<{ workspace: WorkspaceView }> {
  const renamedWs = await callUnary<{ workspace: WorkspaceView }>('workspace.rename', { workspaceId, title })
  // 改完名字回列表要看到新名字。
  invalidateWorkspaceRoster()
  return renamedWs
}

/** Read the available agent compositions for a new session. */
export async function listAgentPresets(): Promise<AgentPresetRoster> {
  return await callUnary<AgentPresetRoster>('agentPreset.list', {})
}

/**
 * 把一份附件交给宿主暂存。
 *
 * `signal` 是**用户取消**用的（弱网传 20 MB 卡住时，chip 上要能点掉重来）。
 * 超时另有 120 秒的兜底，两者互相独立：取消是主动的，超时是兜底。
 */
export async function uploadAttachment(
  sessionId: string,
  file: { name: string; data: string },
  signal?: AbortSignal,
): Promise<UploadedAttachment> {
  return await callUnary<UploadedAttachment>('mobile.uploadAttachment', { sessionId, ...file }, signal, 120_000)
}
