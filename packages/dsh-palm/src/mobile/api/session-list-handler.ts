/**
 * `session.list` 的实现与花名册刷新（P2：整方法外移）。
 *
 * 这里是手机端最热的一次调用，注释里记着真机埋点的代价：
 * - 枚举一次要 6~23 秒（3395 个会话，宿主侧逐行读投影）；
 * - 旧策略"首屏永远强制新鲜"⇒ 每次进入列表都付一次全量枚举，12 秒看门狗必然误报超时。
 *
 * 现在的策略是 SWR：有快照就毫秒级返回 + 后台刷新；没快照才等一次。
 * 续页一律复用同一快照，保证同一稳定切面，翻页不会漏行/重行。
 *
 * @module dsh-palm/mobile/api/session-list-handler
 */
import type { ApiProxy } from '../../api-proxy-types.ts'
import {
  hydrateSessionRoster,
  markRosterRefreshed,
  persistSessionRoster,
  preferArchivedIds,
  readLiveArchivedIds,
  rosterLastRefreshAt,
  rosterOwnedCache,
  rosterTtlCache,
  setRosterOwnedCache,
  setRosterTtlCache,
} from '../../host/session-roster.ts'
import {
  afterCursor,
  ownedByWorkspaces,
  parseSessionListCursor,
  sessionListCursor,
  toRosterItems,
  trimSessionListRow,
  visibleSessionRows,
} from '../../host/session-list.ts'
import type { RosterItem } from '../../host/session-list.ts'
import { SESSION_LIST_REFRESH_MIN_MS, SESSION_LIST_TTL_MS, SESSION_PAGE_SIZE } from './constants.ts'
import { computeTurnState } from '../../host/running-evidence.ts'
import { processState } from './process-state.ts'

/** session.list 需要的上下文。 */
export interface SessionListContext {
  apiProxy: ApiProxy
  rpcId: string
  request: unknown
  payload?: unknown
}

/** 一次枚举：会话全量 + 工作区归属，写进 TTL 缓存与快照。 */
type Refresh = Promise<{ failure?: unknown; globalOnly?: RosterItem[] }>
function refreshSessionRoster(apiProxy: ApiProxy, request: unknown): Refresh {
  const existing = processState.sessionRosterInFlight
  if (existing?.proxy === apiProxy) return existing.task
  // 工作区响应可能比在它之后提交的归档更晚抵达，比较时用请求发出时刻。
  const startedAt = Date.now()
  markRosterRefreshed(startedAt)
  async function read() {
    const workspaceList = apiProxy.workspace?.list?.(request as never).catch(() => undefined)
    return Promise.all([apiProxy.sessions.list(request as never), workspaceList])
  }
  const run: Refresh = read().then(([full, wsList]) => {
    if (processState.sessionRosterInFlight?.task !== run) return {}
    if (!full.result.ok) return { failure: full.result }
    const wsValue = (wsList?.result.ok === true ? wsList.result.value : undefined) as
      | {
          archivedSessionIds?: string[]
          workspaceRevision?: number
          items?: Array<{ workspaceId: string; path?: string; sessionIds?: string[] }>
        }
      | undefined
    // 顺手留下每行的投影（枚举结果本来就带），尾页读取查表即得，不用为此再枚举一次。
    // 整体替换而不是合并：删掉的会话不该在表里留下投影。
    if (!Array.isArray(full.result.value?.items)) return { failure: rosterUnavailable }
    const items = full.result.value.items as Array<{
      sessionId?: unknown
      projections?: { asOfSeq?: number; values?: Record<string, unknown> }
    }>
    const rawItems = toRosterItems(full.result.value.items as RosterItem[])
    // No membership evidence. Only a global caller may consume this page, without replacing the last good roster.
    if (typeof apiProxy.workspace?.list === 'function' && !Array.isArray(wsValue?.items)) return { globalOnly: rawItems }
    const owned = wsValue === undefined ? undefined : ownedByWorkspaces(wsValue.items ?? [], rawItems)
    const enumeratedAt = Date.now()
    const snapshots = new Map<string, { at: number; block: { asOfSeq?: number; values?: Record<string, unknown> } }>()
    for (const item of items) {
      if (typeof item.sessionId === 'string' && item.projections !== undefined) {
        snapshots.set(item.sessionId, { at: enumeratedAt, block: item.projections })
      }
    }
    processState.sessionProjectionSnapshots = snapshots
    setRosterTtlCache({
      at: Date.now(),
      proxy: apiProxy,
      rawItems,
      archivedIds: preferArchivedIds(wsValue === undefined ? undefined : startedAt, new Set((wsValue?.archivedSessionIds ?? []).map(String))),
      ...(wsValue?.workspaceRevision === undefined ? {} : { workspaceRevision: wsValue.workspaceRevision }),
    })
    setRosterOwnedCache(owned)
    persistSessionRoster()
    return {}
  }).catch(() => ({ failure: rosterUnavailable })).finally(() => {
    if (processState.sessionRosterInFlight?.task === run) processState.sessionRosterInFlight = undefined
  })
  processState.sessionRosterInFlight = { proxy: apiProxy, task: run }
  return run
}

const rosterUnavailable = { ok: false, error: { code: 'roster-unavailable', message: '会话列表暂时无法读取，请稍后重试' } }

/**
 * 快照同源且有可见记录时可先显示旧数据。冷启动的空快照要等第一次枚举，
 * 避免尚未显示过的工作区被一次成功空页清空。排序只在同一快照及过滤条件内复用。
 */
export async function sessionList(ctx: SessionListContext): Promise<unknown> {
  const { apiProxy, payload, rpcId, request } = ctx
  const cursor = (payload as { cursor?: string } | undefined)?.cursor
  const workspaceId = (payload as { workspaceId?: string } | undefined)?.workspaceId
  const now = Date.now()
  hydrateSessionRoster(apiProxy)
  const cached = rosterTtlCache()
  let snapshot = cached
  let globalRows: RosterItem[] | undefined
  const cold = snapshot === undefined || snapshot.proxy !== apiProxy
  const stale = snapshot !== undefined && now - snapshot.at >= SESSION_LIST_TTL_MS
  if (cold || (stale && (snapshot?.at === 0 || now - rosterLastRefreshAt() >= SESSION_LIST_REFRESH_MIN_MS))) {
    const owned = rosterOwnedCache()
    const scope = workspaceId === undefined ? undefined : owned?.get(workspaceId)
    const ready = !cold && cached !== undefined && cached.rawItems.some(item =>
      item.origin !== 'subagent' && item.blank !== true && !cached.archivedIds.has(item.sessionId)
      && (workspaceId === undefined || owned === undefined || scope?.has(item.sessionId)))
    const refresh = refreshSessionRoster(apiProxy, request)
    if (!ready) {
      const { failure, globalOnly } = await refresh
      if (failure !== undefined) return { type: 'server-response', rpcId, result: failure }
      if (globalOnly && workspaceId !== undefined) return { type: 'server-response', rpcId, result: rosterUnavailable }
      globalRows = globalOnly
      snapshot = rosterTtlCache()
    }
  }
  const liveArchived = await readLiveArchivedIds(apiProxy, snapshot?.at)
  const current = globalRows
    ? { proxy: apiProxy, rawItems: globalRows, archivedIds: liveArchived ?? preferArchivedIds(undefined, new Set()) }
    : rosterTtlCache()
  if (current?.proxy !== apiProxy) return { type: 'server-response', rpcId, result: rosterUnavailable }
  const rawItems = current.rawItems
  const archivedIds = current === snapshot && liveArchived !== undefined ? liveArchived : current.archivedIds
  const ownedCache = rosterOwnedCache()
  const ownedIds = workspaceId === undefined ? undefined : ownedCache?.get(workspaceId)
  // 老宿主没有归属表时沿用全量。已知的归属表里查不到当前工作区时返回空页。
  const unknownWorkspace = workspaceId !== undefined && ownedCache !== undefined && ownedIds === undefined
  const sorted = processState.sessionListSortedCache
  let items: RosterItem[]
  if (unknownWorkspace || ownedIds?.size === 0) {
    items = []
  } else if (sorted?.roster === rawItems && sorted.workspaceId === workspaceId
    && sorted.owned === ownedIds && sorted.archived === archivedIds) {
    items = sorted.items
  } else {
    items = visibleSessionRows(rawItems, archivedIds)
    if (ownedIds !== undefined) items = items.filter(item => ownedIds.has(String(item.sessionId)))
    items.sort((a, b) => b.updatedAt - a.updatedAt
      || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0))
    processState.sessionListSortedCache = { roster: rawItems, workspaceId, owned: ownedIds, archived: archivedIds, items }
  }
  const position = cursor === undefined ? undefined : parseSessionListCursor(cursor)
  const from = position === undefined ? 0 : items.findIndex(row => afterCursor(row, position))
  const start = from < 0 ? items.length : from
  const page = items.slice(start, start + SESSION_PAGE_SIZE).map(trimSessionListRow)
  /*
   * 2026-11-11 用户：「任务都结束了，侧边栏那里还显示进行中」。
   *
   * 花名册是**快照**（枚举一次 6~23 秒，TTL 60 秒 + 刷新节流）：行上的 `running` 是
   * 枚举那一刻的值，收工后最多还要滞留一个 TTL。这里对"快照说是运行中"的行做一次
   * 现场核对 —— 只查这几行（通常 0~1 行），不碰其余行，也不改快照本身。判据直接用
   * `computeTurnState`，与会话页状态条同一套证据规则，避免两处各判一遍互相打架。
   */
  const checkedPage = await correctStaleRunning(page, async (sessionId) => {
    const nowCheck = Date.now()
    const hit = processState.sessionListRunningCache.get(sessionId)
    // 2 秒内的结论复用：翻页/轮询不会对同一行反复读尾页；收工最多晚 2 秒显示。
    // 不拿运行镜像直接短路：镜像本身也可能滞后（断流时 turn/end 丢了），
    // 而这条路径存在的意义就是"花名册说在跑、其实已经收工"时以日志为准。
    if (hit !== undefined && nowCheck - hit.at < 2_000) return hit.running
    const state = await computeTurnState(sessionId)
    if (processState.sessionListRunningCache.size > 128) processState.sessionListRunningCache.clear()
    processState.sessionListRunningCache.set(sessionId, { at: nowCheck, running: state.running === true })
    return state.running === true
  })
  const last = checkedPage[checkedPage.length - 1]
  const nextCursor = last !== undefined && start + checkedPage.length < items.length
    ? sessionListCursor(last.updatedAt, last.sessionId)
    : undefined
  return {
    type: 'server-response',
    rpcId,
    result: {
      ok: true,
      value: {
        items: checkedPage,
        hasMore: nextCursor !== undefined,
        // 归档集随页下发：抽屉合并是并集，客户端据此区分"别的设备删了"和"这页没翻到"。
        archivedSessionIds: [...archivedIds],
        ...(nextCursor !== undefined ? { nextCursor } : {}),
      },
    },
  }
}

/**
 * 快照里说"运行中"的行，逐行现场核对一次。
 *
 * 花名册是 60 秒快照，`running` 是枚举那一刻的值；收工后它会滞留一个 TTL，
 * 侧边栏就一直写着「运行中」。这里只查 `running === true` 的行（通常 0~1 行），
 * 核对结果是"没在跑"才改成 false；核对抛错就保留原值 —— 宁可短暂显示运行中，
 * 也不要把真在跑的说成停了。
 *
 * @param rows - 一页会话行（快照）
 * @param verify - 现场核对：返回这一行此刻是否真的在跑
 * @returns 修正后的行（不修改传入数组）
 */
export async function correctStaleRunning<T extends { sessionId: string; running?: boolean }>(
  rows: readonly T[],
  verify: (sessionId: string) => Promise<boolean>,
): Promise<T[]> {
  return Promise.all(rows.map(async row => {
    if (row.running !== true) return row
    try {
      const live = await verify(String(row.sessionId))
      return live ? row : { ...row, running: false }
    } catch {
      return row
    }
  }))
}
