/** 聊天页读取与折叠。视图只接收 ChatPageResult。 */

import { history as fetchHistory, logTail, readChat, sessionState, turnOutlineOf, type ChatOpenInclude, type ChatPage } from '../api.ts'
import type { ChatPageResult } from './chat-page-types.ts'
import { EventFolder, dedupeById, foldTodoSnapshot, historyCursor, isInvisibleUserRow, lastOpenTurnStartTime, type RenderMessage, type TodoSnapshot } from '../render/messages.ts'
import type { HistoryCut, SubagentParent, SessionProjectionsBlock } from '../../api-proxy-types'
import { saveCachedHistory } from '../session/history-cache.ts'
import { beginChatSync, syncedChatPage } from '../session/chat-sync-ledger.ts'
import { preferredTailWindowBytes } from '../platform/entry-perf.ts'
import { parseModelDirectory } from '../platform/model-choice.ts'
import { getCachedOutline, setCachedOutline } from '../session/outline-cache.ts'

export type { ChatPageResult } from './chat-page-types.ts'

function cutOf({ source, throughSeq, stale }: HistoryCut): HistoryCut {
  return { ...(source ? { source, throughSeq } : {}), ...(stale ? { stale } : {}) }
}

/** Keep the SDK's parent check on every read, including retries. */
export async function loadSubagentPage(sessionId: string, child: SubagentParent, maxMessages: number, signal?: AbortSignal): Promise<ChatPageResult> {
  const page = await fetchHistory({ sessionId, child }, undefined, maxMessages, signal)
  signal?.throwIfAborted()
  return foldHistoryPage(page, true)
}

/** The fallback fold of a raw history page (host lacks/refused readChat). */
function foldHistoryPage(page: Awaited<ReturnType<typeof fetchHistory>>, isTail: boolean): ChatPageResult {
  const events = page.events.map(entry => (
    { ...entry.event, ...(entry.view !== undefined ? { view: entry.view } : {}) }
  ))
  const folder = new EventFolder()
  folder.fold(events)
  // Fold the todo state under the host projection's turn-boundary rules
  // (turn/start clears, turn/end normalizes in_progress leftovers) — the
  // local fallback must match the host window service's seed exactly, so a
  // reopened session never shows an intermediate snapshot the projection
  // already resolved.
  const todo = foldTodoSnapshot(events)
  const turnStartAt = lastOpenTurnStartTime(events)
  return {
    ...cutOf(page),
    rows: folder.snapshot(),
    maxSeq: folder.lastSeq,
    hasMore: page.hasMore,
    ...(todo === undefined ? {} : { todo }),
    ...(isTail && turnStartAt !== undefined ? { turnStartAt } : {}),
    ...(page.projections === undefined ? {} : { projections: page.projections }),
  }
}

/** 宿主权威折叠页 → 界面消费的形状（三条读取路径共用）。 */
function foldChatPage(page: ChatPage, isTail: boolean): ChatPageResult {
  return {
    ...cutOf(page),
    rows: page.rows,
    maxSeq: page.maxSeq,
    hasMore: page.hasMore,
    ...(page.todo === undefined ? {} : { todo: page.todo }),
    ...(page.projections === undefined ? {} : { projections: page.projections }),
    ...(isTail && page.turnStartAt !== undefined ? { turnStartAt: page.turnStartAt } : {}),
    ...(page.extras === undefined ? {} : { extras: { ...page.extras, models: parseModelDirectory(page.extras.models) } }),
    ...(page.serverNow === undefined ? {} : { serverNow: page.serverNow }),
  }
}

/** 单调毫秒：给 RTT 估算用（没有 performance 的环境退回 Date.now）。 */
function monoNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
}

/** 尾部直读之后，多久才去宿主补权威页（避开首屏那段弱网带宽）。 */
const HOST_REFRESH_DELAY_MS = 1_500

/** Open one screen. Older rows are fetched only when needed for context or explicit pagination. */
export const ENTRY_TAIL_ROWS = 16

/** 老宿主可能忽略 maxRows。本次页面内记住支持度，刷新后重新探测。 */
let entrySupport: 'unknown' | 'yes' | 'no' = 'unknown'

/** 只有连续两次请求超过 25 行却恰好收到 25 行才降级，避免短会话触发误判。 */
let pagedStrikes = 0

/** 测试用：忘掉支持度结论。 */
export function resetEntrySupportForTest(): void {
  entrySupport = 'unknown'
  pagedStrikes = 0
}

async function entryOrTail(
  sessionId: string,
  rows: number,
  signal: AbortSignal | undefined,
  windowBytes: number,
  fresh: boolean,
): Promise<ChatPageResult> {
  if (entrySupport === 'no') {
    const tail = await logTail(sessionId, rows, signal, windowBytes)
    return foldChatPage(tail, true)
  }
  try {
    const startedAt = monoNow()
    const entry = await sessionState(sessionId, { maxRows: rows, windowBytes, ...(fresh ? { fresh } : {}) })
    signal?.throwIfAborted()
    const rttMs = monoNow() - startedAt
    const entryRows = entry.rows
    // 老宿主会忽略 maxRows 只回一页（25 行）：那不算"取够"，补一次 logTail 把行数拉回来。
    const confirmedEmpty = entry.source === 'events' && entry.hasMore === false && !entry.stale
    if (Array.isArray(entryRows) && (entryRows.length > 0 || confirmedEmpty)) {
      /*
       * 判「宿主支不支持 maxRows」：只看它是不是**固定回一页 25 行**。判据用「要的不是 25 行
       * 却回 25 行」，别写「要的行数 > 25」—— 首屏行数会随视觉预算调整（2026-11-15 40→16），
       * 写死大小关系会让老宿主检测静默失效，那是全局降级、每次切换都慢。
       */
      const looksPaged = !entry.source && rows !== 25 && entryRows.length === 25 && entry.hasMore !== false
      pagedStrikes = looksPaged ? pagedStrikes + 1 : 0
      if (looksPaged) {
        if (pagedStrikes >= 2) entrySupport = 'no'
        const tail = await logTail(sessionId, rows, signal, windowBytes)
        return foldChatPage(tail, true)
      }
      entrySupport = 'yes'
      return {
        ...cutOf(entry),
        rows: entryRows,
        maxSeq: entry.maxSeq,
        hasMore: entry.hasMore === true,
        ...(entry.todo === undefined ? {} : { todo: entry.todo as TodoSnapshot }),
        ...(entry.projections === undefined
          ? {}
          : { projections: entry.projections as SessionProjectionsBlock }),
        ...(entry.turn?.turnStartAt === undefined ? {} : { turnStartAt: entry.turn.turnStartAt }),
        ...(entry.turn?.lastEventAt === undefined ? {} : { lastEventAt: entry.turn.lastEventAt }),
        ...(entry.serverNow === undefined ? {} : { serverNow: entry.serverNow + rttMs / 2 }),
        goal: entry.goal,
        ...(entry.goalActivation === undefined ? {} : { goalActivation: entry.goalActivation }),
        entrySnapshot: true,
      }
    }
  } catch {
    signal?.throwIfAborted()
  }
  const tail = await logTail(sessionId, rows, signal, windowBytes)
  return foldChatPage(tail, true)
}

/**
 * `session.history` 退回的空页要自愈（2026-11-16 真机，用户第三次报「消息不见了」）。
 *
 * 现场：整台宿主的 `session.history` 恒返回 `rows: 0, hasMore: true`（三个会话都这样），
 * 而同一宿主的 `mobile.readChat` 与 `mobile.logTail` 都正常返回尾部窗口 —— 客户端却只发了
 * history（实测两次、0 行），于是入口页永远为空，屏幕上只剩缓存里那一行，用户消息整段消失。
 *
 * 这条兜底不改数据源优先级：先按原路读 history；只有**它自己交回空页**时才去问宿主折叠好的
 * readChat。history 正常（旧宿主 / 日志可读）时行为完全不变。
 *
 * @param sessionId - 会话。
 * @param beforeSeq - 翻页锚点；undefined = 尾页。
 * @param maxRows - 页大小。
 * @param signal - 取消信号。
 * @param include - readChat 的附加投影。
 * @param isTail - 是否尾页（决定 hasOlder 与缓存写入）。
 * @returns 折叠好的页。
 */
async function historyOrFoldChat(
  sessionId: string,
  beforeSeq: number | undefined,
  maxRows: number | undefined,
  signal: AbortSignal | undefined,
  include: readonly ChatOpenInclude[] | undefined,
  isTail: boolean,
): Promise<ChatPageResult> {
  const raw = await fetchHistory(sessionId, beforeSeq, maxRows ?? ENTRY_TAIL_ROWS, signal)
  signal?.throwIfAborted()
  const empty = (raw.events ?? []).length === 0
  if (!empty) return foldHistoryPage(raw, isTail)
  try {
    return foldChatPage(await readChat(sessionId, beforeSeq, maxRows ?? ENTRY_TAIL_ROWS, signal, include), isTail)
  } catch {
    signal?.throwIfAborted()
    return foldHistoryPage(raw, isTail)
  }
}


/** 首屏补页上限：最多再往前翻两页，就把手上这份交出去（首屏不能被补页拖住）。 */
const ENTRY_USER_ROW_PAGES = 2

/** 「用户自己说的话」＝可见的 user 行；注入行（time-context / dsh-mnemon / …）kind 也是 user 但不画气泡。 */
const isRealUserRow = (row: RenderMessage): boolean => row.kind === 'user' && !isInvisibleUserRow(row)

/**
 * 首屏必须有用户自己的一句话（2026-12-04，用户第三次报「我发的话不见了」）。
 *
 * 宿主尾页是按**字节窗口**切的（512 KB，测速快时才 2 MB），切点不保证落在轮次开头。
 * 切在某一轮中间时，页里只剩助手的回复与工具卡 —— 开启这一轮的那条用户消息**根本
 * 不在数据里**，界面上就是「气泡整体消失」，而且不像滚动/样式问题那样能靠操作唤回。
 *
 * 这里最多往前补两页，直到页里出现一条 user 行；补不到（老宿主、日志坏了、页已到头）
 * 就按原样返回 —— 宁可显示半轮，也不能让首屏卡在补页上。
 */
async function ensureUserRow(
  sessionId: string,
  page: ChatPageResult,
  maxRows: number | undefined,
  signal: AbortSignal | undefined,
  include: readonly ChatOpenInclude[] | undefined,
): Promise<ChatPageResult> {
  signal?.throwIfAborted()
  if (page.stale || page.rows.some(isRealUserRow)) return page
  let current = page
  for (let i = 0; i < ENTRY_USER_ROW_PAGES; i++) {
    const first = current.rows[0]
    if (first === undefined) return current
    let older: ChatPageResult
    try {
      const before = historyCursor(first)
      older = foldChatPage(await readChat(sessionId, before, maxRows, signal, include), false)
      signal?.throwIfAborted()
    } catch {
      signal?.throwIfAborted()
      return current
    }
    if (older.stale || older.rows.length === 0) return current
    const merged = dedupeById([...older.rows, ...current.rows])
    current = { ...current, rows: merged, hasMore: older.hasMore }
    if (merged.some(isRealUserRow)) return current
    if (older.hasMore === false) return current
  }
  return current
}

export async function loadChatPage(
  sessionId: string,
  beforeSeq?: number,
  signal?: AbortSignal,
  include?: readonly ChatOpenInclude[],
  onAuthority?: (page: ChatPageResult) => void,
  // 锚定页的行数：搜索跳到深历史时，默认 25 行（原始事件）折叠后只剩七八行，
  // 目标行常常正好落在窗口外，于是「翻了一页却没到那条命中」。
  maxRows?: number,
  /**
   * 绕过"刚同步过就用本地那份"的直通（{@link canSkipEntryRead}）。
   *
   * 给**已知本地是旧的**路径用：水位对账发现宿主水位领先太多时，本地缓存就是
   * 要修的那个旧值，读它 = 自愈读自己。这条开关让自愈一定走到宿主
   * （2026-11-16 真机：`localSeq` 卡在 2220，连读两次尾页都没动）。
   */
  opts?: { bypassEntryCache?: boolean },
): Promise<ChatPageResult> {
  signal?.throwIfAborted()
  if (beforeSeq === undefined) {
    const request = JSON.stringify([maxRows ?? ENTRY_TAIL_ROWS, include])
    const fresh = opts?.bypassEntryCache === true
    const cached = fresh ? undefined : syncedChatPage(sessionId, request)
    if (cached) return cached
    const { synced, canPublish } = beginChatSync(sessionId, request)
    const persist = (page: ChatPageResult): ChatPageResult => {
      signal?.throwIfAborted()
      if (synced(page)) void saveCachedHistory(sessionId, page)
      return page
    }
    try {
      // 首屏一次取够：以前尾页只给 25 行，进会话后再补 2~4 页「更早」，
      // 每补一页都把列表往上一顶 —— 真机上就是「一进会话闪一下 / 跳到前面某轮」。
      // 宿主这条路本来就能到 200 行，一次取回就没有中途插入这回事了。
      const fast = await entryOrTail(sessionId, maxRows ?? ENTRY_TAIL_ROWS, signal, preferredTailWindowBytes(), fresh)
      // fast 尾读按**字节窗口**切，常常只回来一行，而且它自报的 hasMore 不可信（实测 false）：
      // 于是 auto-extend 不会跑，入口页永远停在某一轮中间 —— 首屏一条用户消息都没有，
      // 用户看到的就是「我发的话不见了」（2026-11-16 真机）。这里按同一条规则补到一条。
      const opening = await ensureUserRow(sessionId, fast, maxRows, signal, include)
      persist(opening)
      // 宿主的权威页只在首屏还缺东西时才补。一次 readChat 在大会话上要
      // 14~15 秒，而宿主解压是单线程的：那段时间手机端所有请求都在排队
      // （实测 session.list 从 5 ms 涨到 500 ms、日志尾读从 20 ms 涨到 1.7 秒），
      // 于是整台手机就"卡住了"，后台补读反而成了卡顿的来源。尾页已经带回
      // 首屏要用的投影，缺了才值得付这笔钱。
      // 轮次大纲不在尾页里（一个 87 KB），而下面的权威页只在"尾页完全没有投影"时才补：
      // 尾页一旦带上了权限/上下文投影，大纲就永远到不了手机 —— 轮次清单里只剩已
      // 加载的两三抡，用户以为导航坏了。这里单独补一次（宿主查花名册快照，不读日志）。
      if (!opening.stale && (opening.rows.length || opening.source !== 'events') && opening.projections?.values?.['turnOutline'] === undefined) {
        // 同一份大纲五分钟内只下载一次：列表↔会话来回切是手机端最频繁的动作，
        // 每次都拉几十 KB 在弱网下就是肉眼可见的一两秒（见 outline-cache）。
        const reportOutline = (turns: unknown): void => {
          const base = opening.projections
          // 没有投影基线时走下面的权威页分支（那条路会连大纲一起带回来）。
          if (base === undefined || !canPublish()) return
          onAuthority?.({
            ...opening,
            projections: { ...base, values: { ...(base.values ?? {}), turnOutline: turns } },
          })
        }
        const cachedOutline = getCachedOutline(sessionId)
        if (cachedOutline !== undefined) {
          reportOutline(cachedOutline)
        } else {
          void turnOutlineOf(sessionId).then(
            (value) => {
              if (!canPublish() || signal?.aborted === true || value?.turns === null || value?.turns === undefined) return
              setCachedOutline(sessionId, value.turns)
              reportOutline(value.turns)
            },
            () => undefined,
          )
        }
      }
      if (opening.source !== 'events' && !opening.stale && opening.projections === undefined) {
        window.setTimeout(() => {
          if (signal?.aborted === true || !canPublish()) return
          void readChat(sessionId, undefined, maxRows, signal, include).then(
            (page) => {
              if (signal?.aborted || !canPublish()) return
              const authority = foldChatPage(page, true)
              if (authority.maxSeq < opening.maxSeq || !synced(authority)) return
              void saveCachedHistory(sessionId, authority)
              // 权威页带着尾页没有的投影（轮次大纲之类）：回流给界面，让它在首屏
              // 之后悄悄补齐，而不是等到下次打开。
              onAuthority?.(authority)
            },
            () => undefined,
          )
        }, HOST_REFRESH_DELAY_MS)
      }
      return opening
    } catch {
      // 旧宿主没有这条通道，或者日志不在预期位置：走原来的路径。
      signal?.throwIfAborted()
      let page: ChatPageResult
      try {
        const startedAt = monoNow()
        const raw = await readChat(sessionId, undefined, maxRows, signal, include)
        page = foldChatPage(raw, true)
        if (raw.serverNow !== undefined) page.serverNow = raw.serverNow + (monoNow() - startedAt) / 2
      } catch {
        signal?.throwIfAborted()
        page = await historyOrFoldChat(sessionId, undefined, maxRows, signal, include, true)
      }
      return persist(await ensureUserRow(sessionId, page, maxRows, signal, include))
    }
  }
  let result: ChatPageResult
  try {
    result = foldChatPage(await readChat(sessionId, beforeSeq, maxRows, signal, include), false)
  } catch {
    signal?.throwIfAborted()
    result = await historyOrFoldChat(sessionId, beforeSeq, maxRows, signal, include, false)
  }
  signal?.throwIfAborted()
  return result
}
