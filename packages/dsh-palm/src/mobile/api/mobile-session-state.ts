/**
 * `mobile.sessionState` 的实现（P2：整方法 + 两个投影读取函数一并外移）。
 *
 * 一份原子快照：行 + 队列 + 回合 + 队列版本都在同一个切面上。
 *
 * 手机端以前要三次调用（logTail / inbox / turnState）才能拼出一屏，三次落在不同
 * 时刻，于是"队列说还有一条、回合说已经开始了"这类矛盾随时可见。这里一次给全，
 * 客户端按 seq / revision 单调合并（见 mobile/session-store.ts）。
 *
 * @module dsh-palm/mobile/api/mobile-session-state
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { RpcId, type ApiProxy } from '../../api-proxy-types.ts'
import { READ_CHAT_DEFAULT_ROWS, type ChatWindowService } from '../../chat-window.ts'
import { goalActivationOf, goalSnapshotOf, preferLiveGoal } from '../../host/commands-goals.ts'
import { liveInboxOf, queueItemsOf, queueRevisionOf, queueTokenOf, queueVersionForRead, queueVersionOf } from '../../host/queue-inbox.ts'
import { computeTurnState } from '../../host/running-evidence.ts'
import { liveProjections } from '../../host/live-projections.ts'
import { writeJson } from '../../http.ts'
import { preferBoundedLog, readChatTailPage } from '../../mobile-log-source.ts'
import { dshHome } from '../../dsh-home.ts'
import { readInboxProjection } from './inbox-fresh.ts'
import { processState } from './process-state.ts'

/** 读目标投影：活的优先，其次枚举快照；`wantsFresh` 时再向宿主现读一次。 */
export async function readGoalProjection(
  proxy: { sessions: { history: (request: never) => Promise<unknown> } },
  deps: Parameters<typeof goalSnapshotOf>[0],
  sessionId: string,
  wantsFresh: boolean,
  fromPage?: unknown,
): Promise<{ goal: unknown; activation?: 'armed' | 'disarmed' }> {
  const live = goalSnapshotOf(deps, sessionId)
  const cached = processState.sessionProjectionSnapshots.get(sessionId)?.block.values?.['goal']
  let goal: unknown = preferLiveGoal(live, fromPage === undefined ? cached : fromPage)
  if (wantsFresh && live === undefined && fromPage === undefined) {
    try {
      const page = await proxy.sessions.history({
        rpcId: RpcId('dsh-palm-mobile-goal'),
        payload: { sessionId, maxMessages: 1, fresh: true },
      } as never) as { result: { ok: boolean; value?: unknown } }
      if (page.result.ok) {
        const values = (page.result.value as { projections?: { values?: Record<string, unknown> } }).projections?.values
        if (values?.['goal'] !== undefined) goal = values['goal']
      }
    } catch {
      // 读不到就用快照：目标条显示旧相位，比整条消失好。
    }
  }
  const activation = goalActivationOf(deps, sessionId)
  return { goal: goal === undefined ? null : goal, ...(activation === undefined ? {} : { activation }) }
}

/** 处理器上下文。 */
/** 首屏最多要多少行（与 logTail 的 READ_CHAT_MAX_ROWS 同量级，防离谱入参）。 */
const ENTRY_MAX_ROWS = 400
/**
 * 首屏尾窗上限：1 MB。
 *
 * 实测（2026-11-13，本机 63.8 MB 的会话）：2 MB 窗口读一次尾部就 Allocation error，
 * 而 512 KB 就能稳稳折出 120 行（532 ms）。扩窗只是"行数不够"的兜底，收到 1 MB
 * 几乎不影响首屏，却把"客户端传个大数把宿主读爆"这条路堵死。
 */
const ENTRY_MAX_WINDOW_BYTES = 1024 * 1024
/** 首屏要带的投影键：权限选择器与上下文压力计都靠这一份基线。 */
const ENTRY_PROJECTION_KEYS = ['permissions', 'contextPressure'] as const

/**
 * 首屏投影：页里带了就用页里的；否则先问宿主投影服务（contextPressure 不进摘要），
 * 再退那宿主会话枚举留下的快照。都没有就不带，客户端保留已有基线。
 * @param sessionId - 会话 id
 * @param fromPage - 尾页自带的投影（可选）
 * @returns 可直接塞进响应的投影块；都没有时为 undefined
 */
function entryProjections(
  sessionId: string,
  fromPage: { asOfSeq?: number; values?: Record<string, unknown> } | undefined,
): { asOfSeq?: number; values?: Record<string, unknown> } | undefined {
  const block = fromPage ?? liveProjections(sessionId, ENTRY_PROJECTION_KEYS)
    ?? processState.sessionProjectionSnapshots.get(sessionId)?.block
  if (block === undefined) return undefined
  const values: Record<string, unknown> = {}
  for (const key of ENTRY_PROJECTION_KEYS) {
    if (block.values?.[key] !== undefined) values[key] = block.values[key]
  }
  if (Object.keys(values).length === 0) return undefined
  return {
    ...(block.asOfSeq === undefined ? {} : { asOfSeq: block.asOfSeq }),
    values,
  }
}

/**
 * 解析首屏窗口参数并夹进安全区间。
 *
 * 客户端（尤其老版本/被改过的 PWA）可能传 0、负数、NaN、或者一个把内存读爆的大数；
 * 这里统一夹：行数 1~400，窗口 128 KB~4 MB。
 *
 * @param body - RPC payload（字段都可能缺或类型不对）
 * @returns 夹好的参数；没传的字段不出现（宿主用默认值）
 */
export function entryReadOptions(
  body: { maxRows?: unknown; windowBytes?: unknown } | undefined,
): { maxRows?: number; windowBytes?: number } {
  const rawRows = body?.maxRows
  const maxRows = typeof rawRows === 'number' && Number.isFinite(rawRows)
    ? Math.min(Math.max(1, Math.round(rawRows)), ENTRY_MAX_ROWS)
    : undefined
  const rawWindow = body?.windowBytes
  const windowBytes = typeof rawWindow === 'number' && Number.isFinite(rawWindow)
    ? Math.min(Math.max(128 * 1024, Math.round(rawWindow)), ENTRY_MAX_WINDOW_BYTES)
    : undefined
  return {
    ...(maxRows === undefined ? {} : { maxRows }),
    ...(windowBytes === undefined ? {} : { windowBytes }),
  }
}

/** Cache bounded disk tails only. SDK windows own their own cut and live updates. */
const ENTRY_TAIL_TTL_MS = 800
interface EntryTailCacheEntry {
  at: number
  page: Awaited<ReturnType<typeof readChatTailPage>>
  maxRows?: number
  windowBytes?: number
}
const entryTailCache = new Map<string, EntryTailCacheEntry>()

const entryTailInFlight = new Map<string, {
  maxRows: number | undefined
  windowBytes: number | undefined
  promise: Promise<Awaited<ReturnType<typeof readChatTailPage>>>
}>()

/** 读尾页，命中 800ms 缓存就不重复读文件。 */
async function readEntryTail(
  sessionId: string,
  maxRows: number | undefined,
  windowBytes: number | undefined,
  metadataOnly: boolean,
  fresh: boolean,
): Promise<Awaited<ReturnType<typeof readChatTailPage>>> {
  const now = Date.now()
  const key = dshHome() + '\0' + sessionId
  // 元数据请求可共享任意窗口。指定行数或字节时要严格匹配，避免小窗口截短首屏。
  const matches = (entry: Pick<EntryTailCacheEntry, 'maxRows' | 'windowBytes'>) =>
    metadataOnly || (entry.maxRows === maxRows && entry.windowBytes === windowBytes)
  const pending = fresh ? undefined : entryTailInFlight.get(key)
  if (pending !== undefined && matches(pending)) return pending.promise
  const hit = fresh ? undefined : entryTailCache.get(key)
  if (hit !== undefined && now >= hit.at && now - hit.at < ENTRY_TAIL_TTL_MS && matches(hit)) return hit.page
  const promise = readChatTailPage(sessionId, maxRows, windowBytes)
  entryTailInFlight.set(key, { maxRows, windowBytes, promise })
  try {
    const page = await promise
    if (page === undefined || page.stale || entryTailInFlight.get(key)?.promise !== promise) return page
    entryTailCache.delete(key)
    if (entryTailCache.size >= 8) entryTailCache.delete(entryTailCache.keys().next().value!)
    entryTailCache.set(key, { at: now, page, maxRows, windowBytes })
    return page
  } finally {
    // 只清掉「还是自己那一份」的登记：后面的请求可能已经覆盖成更新的一次。
    const current = entryTailInFlight.get(key)
    if (current !== undefined && current.promise === promise) entryTailInFlight.delete(key)
  }
}

export interface SessionStateContext {
  res: ServerResponse
  /** 用来判 Accept-Encoding：首屏这份快照带整页行，几百 KB 不走 gzip 是白等。 */
  req?: IncomingMessage
  parsed: { payload?: unknown }
  rpcId: string
  deps: Parameters<typeof goalSnapshotOf>[0] & { chatWindows?: Pick<ChatWindowService, 'tail'> }
  apiProxy: unknown
}

/** 一屏所需的全部状态：行 + 队列 + 回合 + 目标 + 版本号，同一个切面。 */
export async function mobileSessionState(ctx: SessionStateContext): Promise<void> {
  const { res, parsed, rpcId, deps } = ctx
  const proxy = ctx.apiProxy as {
    capabilities?: ApiProxy['capabilities']
    readState?: ApiProxy['readState']
    sessions: { history: (request: never) => Promise<unknown> }
  }
  const body = parsed.payload as {
    sessionId?: unknown
    fresh?: unknown
    rows?: unknown
    /** 首屏要多少行（不传就是默认的尾页大小）。 */
    maxRows?: unknown
    /** 尾部字节窗口：客户端按自己实测的进会话耗时在 512 KB / 2 MB 之间选。 */
    windowBytes?: unknown
  } | undefined
  const sessionId = typeof body?.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : ''
  if (sessionId === '') {
    writeJson(res, 200, {
      type: 'server-response',
      rpcId,
      result: { ok: false, error: { code: 'bad-request', message: '缺少会话 id' } },
    })
    return
  }
  const wantsFreshQueue = body?.fresh === true
  // 回不回行（C2）：整页行是这份快照里最贵的一段（一次 129 KB），回合对账只读 `turn`。
  const wantsRows = body?.rows !== false
  // 先读尾页：行、队列投影和轮次边界都在这一份里。旧实现让 `computeTurnState`
  // 再读一遍同一个尾页（真机一次 sessionState 两次日志读），这里把边界直接传下去。
  // 夹在与 mobile.logTail 同一区间里：客户端传离谱的值不该把宿主内存读爆。
  const { maxRows, windowBytes } = entryReadOptions(body)
  // The SDK owns the cut. A bounded disk read remains the fast path for large known logs and old hosts.
  const capabilities = proxy.capabilities?.()
  const bounded = capabilities?.history === 'events' && await preferBoundedLog(sessionId)
  const sdkFirst = !!deps.chatWindows && capabilities?.history === 'events' && !bounded
  const host = () => deps.chatWindows?.tail(sessionId, maxRows ?? READ_CHAT_DEFAULT_ROWS, wantsFreshQueue).catch(() => undefined)
  const disk = () => readEntryTail(sessionId, maxRows, windowBytes, !wantsRows, wantsFreshQueue).catch(() => undefined)
  const primary = await (sdkFirst ? host() : disk())
  const page = primary ?? await (sdkFirst ? disk() : host())
  const stale = page?.stale === true || (sdkFirst && !primary)
  if (page === undefined) {
    writeJson(res, 200, {
      type: 'server-response',
      rpcId,
      result: { ok: false, error: { code: 'unavailable', message: '会话状态不可读' } },
    })
    return
  }
  const cut = page.throughSeq ?? Math.floor(page.maxSeq)
  if (!stale && processState.activeSearchIndexer?.observeTail(sessionId, cut)) processState.activeSearchIndexer.kick()
  const boundary = page.turnBoundary === undefined
    ? undefined
    : {
        ...page.turnBoundary,
        ...(page.lastEventAt === undefined ? {} : { lastEventAt: page.lastEventAt }),
      }
  type TurnView = { running: boolean; turnStartAt?: number; lastEventAt?: number; asOf: number; seq?: number }
  const values = !stale ? page.projections?.values : undefined
  const live = liveInboxOf(deps.agents, sessionId)
  // state() can decode the whole log for an inactive session. Do not pay that cost twice.
  const sample = capabilities?.state && (live || (!bounded && !deps.agents))
    ? await proxy.readState?.(sessionId).catch(() => undefined) : undefined
  const state = sample && sample.cursor >= cut ? sample : undefined
  const passiveQueue = state?.queue ? { 'next-turn': state.queue } : undefined
  const [inbox, turn, goalView] = await Promise.all([
    (async () => live ?? passiveQueue ?? (state || bounded ? undefined : values?.['inbox']
      ?? await readInboxProjection(proxy, sessionId, wantsFreshQueue).catch(() => undefined)))(),
    (async (): Promise<TurnView> => {
      try {
        return await computeTurnState(sessionId, boundary ?? (page.source === 'events' ? null : undefined))
      } catch {
        return { running: false, asOf: Date.now() }
      }
    })(),
    // 目标与待办也在这张切面上：客户端不用再单独轮询 mobile.goal，
    // 目标条与回合状态也就不会出现「一个说进行中、一个说已结束」。
    readGoalProjection(proxy, deps, sessionId, wantsFreshQueue && !bounded, values?.['goal'])
      .catch((): { goal: unknown; activation?: 'armed' | 'disarmed' } => ({ goal: null })),
  ])
  // A write or a turn/start can overtake the other reads. Give the final live read its actual version.
  const liveQueue = liveInboxOf(deps.agents, sessionId)
  const queueItems = queueItemsOf(liveQueue ?? inbox)
  const running = state && (turn.seq ?? -1) <= state.cursor ? state.running : turn.running === true
  // 传 req：这份快照是首屏最大的一笔（实测 120 行 ≈ 560 KB 原文），
  // 以前只有走代理通道的方法才压缩，这条本地通道一直裸发 —— 手机上一次进会话
  // 就要多等 ~1 秒。gzip 后 ~50 KB 以内。
  const projections = entryProjections(sessionId, page.projections)
  writeJson(res, 200, {
    type: 'server-response',
    rpcId,
    result: {
      ok: true,
      value: {
        sessionId,
        serverNow: Date.now(),
        ...(wantsRows ? { rows: page.rows } : {}),
        maxSeq: page.maxSeq,
        ...(page.source ? { source: page.source, throughSeq: page.throughSeq } : {}),
        ...(stale ? { stale: true } : {}),
        ...(state ? { stateSeq: state.cursor, pendingInput: state.pendingInput } : {}),
        ...(capabilities?.resumeQueue ? { canResumeQueue: true } : {}),
        ...(liveQueue === undefined && inbox === undefined ? { queueKnown: false } : {}),
        hasMore: page.hasMore,
        ...(projections === undefined ? {} : { projections }),
        queue: queueItems,
        queueRevision: queueRevisionOf(sessionId),
        queueToken: queueTokenOf(queueItems),
        queueVersion: (liveQueue || passiveQueue) ? queueVersionForRead(sessionId, queueItems) : queueVersionOf(sessionId),
        ...(page.todo === undefined ? {} : { todo: page.todo }),
        goal: goalView.goal,
        ...(goalView.activation === undefined ? {} : { goalActivation: goalView.activation }),
        turn: {
          running,
          ...(!running || turn.turnStartAt === undefined ? {} : { turnStartAt: turn.turnStartAt }),
          ...(turn.lastEventAt === undefined ? {} : { lastEventAt: turn.lastEventAt }),
        },
        asOf: turn.asOf ?? Date.now(),
      },
    },
  }, {}, ctx.req)
}
