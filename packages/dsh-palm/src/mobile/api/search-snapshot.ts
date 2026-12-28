/**
 * 搜索用的普通会话快照（P2：从 mobile-api.ts 前置搬出）。
 *
 * 一次 `sessions.list` + 一次 `workspace.list`，折叠成「会话 → 工作区 / 工作区标题」
 * 两张表，供 `mobile.search` 给每条命中补上归属。三层缓存策略：
 * - TTL 内直接返回；
 * - 过期但未过陈旧线：**立刻**返回旧值并在后台刷新（失败就吞掉，否则后台
 *   Promise 变成 unhandledRejection 会把宿主进程带走）；
 * - 完全过期：等新值。
 *
 * @module dsh-palm/mobile/api/search-snapshot
 */
import { workspaceOwners } from '../../workspace-ownership.ts'
import { RpcId } from '../../api-proxy-types.ts'
import type { ApiProxy } from '../../api-proxy-types.ts'
import { SESSION_LIST_TTL_MS, SESSION_SNAPSHOT_STALE_MS } from './constants.ts'
import { processState } from './process-state.ts'
import type { OrdinarySearchSession, OrdinarySearchSnapshot } from './process-state.ts'

/** 会话/工作区列表里本域用到的最小面。 */
type SnapshotProxy = {
  sessions: { list: (request: never) => Promise<unknown> }
  workspace?: { list: (request: never) => Promise<unknown> }
}

/** 取快照（带缓存与后台刷新）。 */
export async function ordinarySearchSnapshot(apiProxy: unknown): Promise<OrdinarySearchSnapshot> {
  const proxy = apiProxy as ApiProxy
  const revision = proxy.workspace?.revision?.()
  const previous = processState.ordinarySearchSnapshotCache
  const cached = previous?.revision === revision ? previous : undefined
  const fresh = cached !== undefined && cached.proxy === apiProxy && Date.now() - cached.at < SESSION_LIST_TTL_MS
  if (fresh) return cached.value
  const stale = cached !== undefined && cached.proxy === apiProxy && Date.now() - cached.at < SESSION_SNAPSHOT_STALE_MS
  let active = processState.ordinarySearchSnapshotRefresh
  if (active?.proxy !== proxy || active.revision !== revision) {
    const task = loadOrdinarySearchSnapshot(proxy).then(value => {
      if (processState.ordinarySearchSnapshotRefresh?.task === task) {
        processState.ordinarySearchSnapshotCache = { at: Date.now(), proxy, revision, value }
      }
      return value
    }).finally(() => {
      if (processState.ordinarySearchSnapshotRefresh?.task === task) processState.ordinarySearchSnapshotRefresh = undefined
    })
    active = processState.ordinarySearchSnapshotRefresh = { proxy, revision, task }
  }
  if (!stale) return active.task
  void active.task.catch(() => undefined)
  return cached.value
}

/** 现读一次名册与工作区，折叠成快照。 */
async function loadOrdinarySearchSnapshot(apiProxy: ApiProxy): Promise<OrdinarySearchSnapshot> {
  const proxy = apiProxy as unknown as SnapshotProxy
  const [sessionResponse, workspaceResponse] = await Promise.all([
    proxy.sessions.list({ rpcId: RpcId('dsh-palm-search-roster'), payload: {} } as never),
    proxy.workspace?.list === undefined ? undefined : proxy.workspace.list({ rpcId: RpcId('dsh-palm-search-workspaces'), payload: {} } as never).catch(() => undefined),
  ])
  const sessionResult = (sessionResponse as { result?: { ok?: boolean; value?: { items?: Array<{ sessionId: string; updatedAt?: number; cwd?: string; origin?: string; projections?: { asOfSeq?: number; values?: Record<string, unknown> } }>; hasMore?: boolean } } }).result
  if (sessionResult?.ok !== true || !Array.isArray(sessionResult.value?.items)) throw new Error('search session classification unavailable')
  const workspaceResult = (workspaceResponse as { result?: { ok?: boolean; value?: { items?: Array<{ workspaceId: string; path?: string; title?: string; sessionIds?: string[] }>; archivedSessionIds?: string[] } } } | undefined)?.result
  const archived = new Set(workspaceResult?.ok === true ? (workspaceResult.value?.archivedSessionIds ?? []).map(String) : [])
  const workspace = new Map<string, string>()
  const workspaceTitle = new Map<string, string>()
  const entries = workspaceResult?.ok === true ? workspaceResult.value?.items ?? [] : []
  const { owner } = workspaceOwners(entries)
  for (const item of entries) {
    if (item.title) workspaceTitle.set(item.workspaceId, item.title)
  }
  const sessions: OrdinarySearchSession[] = []
  for (const item of sessionResult.value.items) {
    if (typeof item?.sessionId !== 'string' || !item.sessionId) throw new Error('invalid search roster entry')
    const sessionId = String(item.sessionId)
    // 花名册里没有的（子代理 / 已归档 / 已删除）一律不进快照，和列表口径一致。
    if (item.origin === 'subagent' || archived.has(sessionId)) continue
    const projectedTitle = item.projections?.values?.title
    const asOfSeq = item.projections?.asOfSeq
    sessions.push({
      sessionId,
      updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
      ...(asOfSeq !== undefined && Number.isSafeInteger(asOfSeq) ? { asOfSeq } : {}),
      ...(typeof projectedTitle === 'string' && projectedTitle !== '' ? { title: projectedTitle } : {}),
    })
    const workspaceId = owner(item)
    if (workspaceId) workspace.set(sessionId, workspaceId)
  }
  const value: OrdinarySearchSnapshot = {
    sessions,
    byId: new Map(sessions.map(item => [item.sessionId, item])),
    workspace,
    workspaceTitle,
    rosterPartial: sessionResult.value?.hasMore === true,
  }
  return value
}
