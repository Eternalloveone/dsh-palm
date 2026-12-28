/**
 * 手机端的会话日志直读（C）：绕开宿主"整文件解压"的读取路径，只从日志尾部
 * 取最后几帧事件。
 *
 * 为什么要自己读文件：宿主的 session.page 每次都用 readFile(整个日志) +
 * 全帧解压（52 MB 的会话实测 1.6 s 起步），而手机首屏最多需要最后几屏消息。
 * 日志是 append-only 的 zstd 帧序列，尾部 256 KB 只含几十帧，解它只要十几
 * 毫秒 —— 差了近百倍，这才是"大会话打开慢"的真正来源。
 *
 * 定位方式不靠猜测：$DSH_HOME/sessions/ 下每个项目桶里都有以 sessionId 命名的
 * 目录（sessionId 只含 [A-Za-z0-9._-]，转义后与原名一致），所以逐个桶看目录名
 * 即可，不必复刻宿主的 projectKey(cwd) 规则。结果按 revision 缓存，日志增长时
 * 只在同一条路径上继续走。
 */

import { readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { dshHome } from './dsh-home.ts'
import { readSessionLogTail, type TailReadResult } from './session-log-tail.ts'
import { EventFolder, foldEvents, foldTodoSnapshot, lastOpenTurnStartTime, type WireEvent } from './mobile/render/messages.ts'
import type { ChatPage } from './chat-window.ts'

/** 日志文件名：v0 是 session.jsonl（无后缀），之后是 session.v<N>.jsonl[.zstd]。 */
const LOG_FILE_PATTERN = /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/

/**
 * 尾读计数（性能验收用，不参与业务）。
 *
 * 一次首屏取数过去会重复读同一份日志：主读一次，然后「找 turn/start」「补交付卡」
 * 「摸回合边界」「扩窗」各自再读 —— 参数全是 2048 帧 / 2MB，纯属重复劳动。
 * 这个计数器让「一次切换读了几遍日志」变成可验收的数字，而不是靠毫秒猜。
 */
let tailReadCount = 0
/** 归零（测试与性能探针用）。 */
export function resetTailReadCount(): void { tailReadCount = 0 }
/** 从上次归零起，真正发生过多少次日志尾读。 */
export function currentTailReadCount(): number { return tailReadCount }

/**
 * 一次首屏取数内的「读一次就够」读取器。
 *
 * 为什么要复用：`readChatTailPage` 里除了主读，还会为「找 turn/start」「补交付卡」
 * 「摸回合边界」「扩窗」各读一遍，参数全是 2048 帧 / 2MB —— 同一份日志被定位、读取、
 * 解压、解析七遍。实测这些读累计占掉一次首屏的大半时间。
 *
 * **作用域是「一次调用」而不是「全局带 TTL」**：全局缓存会把上一个请求的结果串给
 * 下一个（日志在写、同一会话内容会变），这种陈旧没有任何收益支撑。
 */
type TailReader = (options: { maxFrames: number; windowBytes: number }) => Promise<SessionLogTailPage | undefined>

/** 为一次取数造一个「更宽的结果可以答更窄请求」的读取器。 */
function makeTailReader(sessionId: string): TailReader {
  /** 已读过的：越宽越能顶替。 */
  let best: { maxFrames: number; windowBytes: number; page: SessionLogTailPage } | undefined
  let stopWidening = false
  return async (options) => {
    if (best !== undefined && (stopWidening || best.page.readFrom === 0
      || (best.maxFrames >= options.maxFrames && best.windowBytes >= options.windowBytes))) {
      return best.page
    }
    let page: SessionLogTailPage | undefined
    try {
      page = await readSessionLogTailPage(sessionId, options)
    } catch (error) {
      if (!best) throw error
      stopWidening = true
      return best.page
    }
    // A page and its replay floor must describe the same file cut, even as a turn streams in.
    if (best && (!page || page.sizeBytes !== best.page.sizeBytes || page.maxSeq !== best.page.maxSeq)) {
      stopWidening = true
      return best.page
    }
    if (page !== undefined
      && (best === undefined || (options.maxFrames >= best.maxFrames && options.windowBytes >= best.windowBytes))) {
      best = { maxFrames: options.maxFrames, windowBytes: options.windowBytes, page }
    }
    return page
  }
}


/** 一次尾部读取的默认帧数上限：约 40~80 行事件，够铺满手机首屏。 */
const DEFAULT_TAIL_FRAMES = 48
/**
 * 补读交付卡时要往回看多少帧。
 *
 * 一轮跑二十几步工具就是二十多个事件，`turn/end`（和它前面的 `deliverables/presented`）
 * 很容易被 48 帧的尾窗切掉 —— 那一轮就没有交付卡，手机要等 client 的 cardRecovery 翻
 * 历史页才补上，于是「卡片闪一下才出现」。这个窗口比边界补读更宽，一次就够。
 */
const REPORT_TAIL_FRAMES = 240

/**
 * 这一份尾页需不需要补读交付卡？
 *
 * 三个条件同时成立才补：最新一轮收工了（`turnOpen === false`）、页里没有它的卡、
 * 且调用方没有可复用的同轮结果。只记录曾经读过，不能证明本次响应里也有那张卡。
 */
export function needsReportInjection(input: {
  newestTurn: number | undefined
  turnOpen: boolean | undefined
  rows: readonly { kind?: string; turn?: number }[]
  cached?: { turn: number; at: number } | undefined
  now: number
  ttlMs?: number
}): boolean {
  const { newestTurn, turnOpen, rows, cached, now } = input
  if (newestTurn === undefined) return false
  // turnOpen === undefined 表示「不知道」：宁可当作还在跑，别去补一张可能过期的卡。
  if (turnOpen !== false) return false
  if (rows.some(row => row.kind === 'turn' && row.turn === newestTurn)) return false
  const ttl = input.ttlMs ?? 60_000
  if (cached !== undefined && cached.turn === newestTurn && now - cached.at < ttl) return false
  return true
}

const BOUNDARY_TAIL_FRAMES = 2048
/** 找"这一轮什么时候开始"时放宽的字节窗口：工具事件很占地方，256KB 常常不够。 */
const TURN_START_WINDOW_BYTES = 2 * 1024 * 1024
/** 尾部窗口默认 256 KB（52 MB 日志实测 16 ms，翻倍到 1 MB 只多花 8 ms）。 */
const DEFAULT_TAIL_WINDOW_BYTES = 256 * 1024

/** 解析出来的一行日志：一个事件对象（header 行会被剔除）。 */
export interface SessionLogLine {
  event: Record<string, unknown> & { seq?: number }
}

export interface SessionLogTailPage {
  /** 事件行，按日志顺序（尾部窗口内的全部行，调用方自己截取）。 */
  lines: SessionLogLine[]
  /** 这批行里的最大 seq（没有事件时为 -1）。 */
  maxSeq: number
  /** 日志文件大小（字节）。 */
  sizeBytes: number
  /** 解开的帧数。 */
  frames: number
  /** 尾部是否有一帧写了一半（并发 append），已被丢弃。 */
  tornTail: boolean
  /** One or more records could not be joined to the intact suffix. */
  gap?: boolean
  /**
   * 这个尾部窗口在日志文件里的起始偏移（字节）。
   *
   * `0` 表示已经读到文件开头 —— 再放宽窗口也不会多出行；大于 0 说明还有更早的内容。
   * 首屏"要 120 行却只折出几行"时，就靠它决定要不要把尾窗放宽重读。
   */
  readFrom: number
}

/** sessionId 直接当目录名用：只接受它本来就允许的字符集，别的一律不认。 */
function logDirName(sessionId: string): string | undefined {
  if (sessionId === '' || !/^[A-Za-z0-9._-]+$/.test(sessionId)) return undefined
  if (sessionId === '.' || sessionId === '..') return undefined
  return sessionId
}

/** 会话日志根目录。 */
function sessionsRoot(): string {
  return join(dshHome(), 'sessions')
}

/**
 * 找到一个会话的日志文件。项目桶名由宿主的 projectKey(cwd) 生成，插件不需要
 * 知道 cwd：会话目录名就是 sessionId，逐桶看一次目录名就够（本机十几个桶）。
 */
async function locateLogFile(sessionId: string): Promise<string | undefined> {
  const dir = logDirName(sessionId)
  if (dir === undefined) return undefined
  const root = sessionsRoot()
  let buckets: string[]
  try {
    buckets = (await readdir(root, { withFileTypes: true }))
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
  } catch {
    return undefined
  }
  for (const bucket of buckets) {
    const sessionDir = join(root, bucket, dir)
    let files: string[]
    try {
      files = (await readdir(sessionDir)).filter(name => LOG_FILE_PATTERN.test(name))
    } catch {
      continue
    }
    if (files.length === 0) continue
    // 同一会话可能有旧代日志（session.jsonl.zstd 与 session.v4.jsonl.zstd）：
    // 取最近写入的那个，旧代只被留档，不该拿来当当前内容。
    let best: { path: string; mtimeMs: number } | undefined
    for (const name of files) {
      const path = join(sessionDir, name)
      try {
        const info = await stat(path)
        if (best === undefined || info.mtimeMs > best.mtimeMs) best = { path, mtimeMs: info.mtimeMs }
      } catch {
        // 目录项刚被清理：跳过，下一次读再定位。
      }
    }
    // Discover the latest generation first. Reading a leftover v4 after migration is unsafe.
    if (best !== undefined) return /^session(?:\.v[0-4])?\.jsonl(?:\.zstd)?$/.test(basename(best.path)) ? best.path : undefined
  }
  return undefined
}

/**
 * 定位结果缓存：sessionId -> { 路径, 定位时刻 }。
 *
 * 为什么不能只按 sessionId 缓存路径：会话日志会**换代**（session.v1 → v2 → …，压缩后
 * 变成 .zstd）。旧代文件不会消失，只是不再写入 —— 只检查「文件还在不在」会一直读旧代，
 * 于是新事件永远看不到，表现就是「桌面在跑、手机停在半小时前」。所以这里记时刻，
 * 到期（{@link LOG_RELOCATE_MS}）就重新扫一遍桶，取最近写入的那一代。
 */
const locatedPaths = new Map<string, { path: string; at: number }>()

/**
 * 定位缓存的条数上限。
 *
 * 没有上限时它是纯增长的：这台宿主会开上千个会话，每条只塞一个路径字符串 + 时间戳，
 * 看起来无伤，但这是**永不回收**的那一类 —— 长跑几天后内存只增不减。到期重扫本来就会
 * 淘汰旧路径，这里只需要在写入时顺手把最久没被问到的挤出去。
 */
const LOCATED_PATHS_LIMIT = 96

/** 写入定位缓存；超过上限就丢最久没有会话问过的那个。 */
function rememberLocatedPath(sessionId: string, path: string, at: number): void {
  locatedPaths.set(sessionId, { path, at })
  if (locatedPaths.size <= LOCATED_PATHS_LIMIT) return
  let oldestId: string | undefined
  let oldestAt = Number.POSITIVE_INFINITY
  for (const [id, entry] of locatedPaths) {
    if (id === sessionId) continue
    if (entry.at < oldestAt) { oldestAt = entry.at; oldestId = id }
  }
  if (oldestId !== undefined) locatedPaths.delete(oldestId)
}

/** 定位结果的有效期：过期后重新扫描（一次目录遍历，几十个名字，比读 256 KB 便宜得多）。 */
const LOG_RELOCATE_MS = 60_000

/** 清掉定位缓存（测试与「会话已归档」等显式失效用）。 */
export function resetLogPathCache(): void {
  locatedPaths.clear()
}

async function resolvedLog(sessionId: string, now: number): Promise<{ path: string; size: number } | undefined> {
  const key = sessionsRoot() + '\0' + sessionId
  const cached = locatedPaths.get(key)
  if (cached && now >= cached.at && now - cached.at < LOG_RELOCATE_MS) {
    try { return { path: cached.path, size: (await stat(cached.path)).size } } catch { locatedPaths.delete(key) }
  }
  const path = await locateLogFile(sessionId)
  if (!path) return undefined
  const info = await stat(path).catch(() => undefined)
  if (!info) return undefined
  rememberLocatedPath(key, path, now)
  return { path, size: info.size }
}

/** The SDK observes and decodes the entire log even for a 1-message request.
 * Use a bounded tail on large, known local formats. An absent file always leaves the SDK eligible. */
export async function preferBoundedLog(sessionId: string): Promise<boolean> {
  return ((await resolvedLog(sessionId, Date.now()))?.size ?? 0) > 2 * 1024 * 1024
}

export async function readSessionLogTailPage(
  sessionId: string,
  options: { maxFrames?: number; windowBytes?: number; now?: number } = {},
): Promise<SessionLogTailPage | undefined> {
  tailReadCount += 1
  const file = await resolvedLog(sessionId, options.now ?? Date.now())
  if (!file) return undefined
  const { path } = file
  const tail: TailReadResult = await readSessionLogTail(path, {
    maxFrames: options.maxFrames ?? DEFAULT_TAIL_FRAMES,
    windowBytes: options.windowBytes ?? DEFAULT_TAIL_WINDOW_BYTES,
  })
  const lines: SessionLogLine[] = []
  let maxSeq = -1
  let gap = false, invalid = false
  for (const raw of tail.text.split('\n')) {
    if (raw === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      invalid = true
      continue
    }
    const event = parsed as Record<string, unknown> | null
    if (event?.type === 'session') continue
    const seq = event?.seq
    if (!event || typeof event.type !== 'string' || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
      invalid = true
      continue
    }
    if (invalid || (maxSeq >= 0 && seq !== maxSeq + 1)) {
      if (lines.length) lines.length = 0
      gap = true
      invalid = false
    }
    maxSeq = seq
    lines.push({ event })
  }
  return { lines, maxSeq, ...(gap || invalid ? { gap: true } : {}), sizeBytes: tail.size, frames: tail.frames, tornTail: tail.tornTail, readFrom: tail.from }
}

/** 一屏折叠结果的默认消息条数（与 mobile.readChat 的默认页大小一致）。 */
const DEFAULT_TAIL_ROWS = 25
/** 一个可见行平均要消耗多少原始事件帧（实测 ~12，见 readChatTailPage 里注释）。 */
const FRAMES_PER_ROW = 12
/** 尾窗最多读多少帧：`maxRows * FRAMES_PER_ROW` 再大也压到这个数（大会话首屏仍有上限）。 */
const TAIL_FRAME_CAP = 8192

/** 事件里带轮号（`assistant/message`、`tool/call`、`turn/start` 等都带）。 */
function turnOfEvent(event: WireEvent | undefined): number | undefined {
  if (event === undefined) return undefined
  const data = event.data
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
    const turn = (data as Record<string, unknown>)['turn']
    if (typeof turn === 'number' && Number.isFinite(turn)) return turn
  }
  const loose = (event as unknown as Record<string, unknown>)['turn']
  return typeof loose === 'number' && Number.isFinite(loose) ? loose : undefined
}

/** 连续尾窗包含开头和结尾时，向前翻页不会为这一轮增加工具或交付卡。 */
function completeTurns(events: readonly WireEvent[]): Set<number> {
  const started = new Set<number>()
  const complete = new Set<number>()
  for (const event of events) {
    if (event.type !== 'turn/start' && event.type !== 'turn/end') continue
    const turn = turnOfEvent(event)
    if (turn === undefined) continue
    if (event.type === 'turn/start') {
      started.add(turn)
      complete.delete(turn)
    } else if (started.delete(turn)) {
      complete.add(turn)
    }
  }
  return complete
}

/** 这段事件里最新的一轮（没有 assistant/tool 事件时是 undefined）。 */
function newestTurnOf(events: readonly WireEvent[]): number | undefined {
  let newest: number | undefined
  for (const event of events) {
    const type = event?.type
    if (type === 'turn/start' || type === 'turn/end') continue
    const turn = turnOfEvent(event)
    if (turn !== undefined && (newest === undefined || turn > newest)) newest = turn
  }
  return newest
}

/**
 * 往回翻日志找某一轮真正的 `turn/start` 时间。
 *
 * 尾页只有 48 帧，一轮跑二十几步就把 turn/start 挤出去了；折叠的收工定格退化成
 * "窗口最早一行"，真机上一轮 8分40秒 的活显示成 3分22秒。往回读最多
 * {@link BOUNDARY_TAIL_FRAMES} 帧，摸到更早一轮的边界就停（再往前不会有它）。
 */
async function turnStartFromLog(sessionId: string, turn: number, readTail: TailReader = makeTailReader(sessionId)): Promise<number | undefined> {
  // 只放宽帧数不够：尾读还有字节窗口（默认 256KB），一条工具事件就有几 KB，
  // 二十几步的一轮加起来就能把 turn/start 顶到窗口之外。这里同时放宽字节窗口。
  const wider = await readTail({ maxFrames: BOUNDARY_TAIL_FRAMES, windowBytes: TURN_START_WINDOW_BYTES })
  if (wider === undefined) return undefined
  const events = wider.lines.map(line => line.event) as unknown as WireEvent[]
  let found: number | undefined
  // 从最新往回扫：先遇到的一定是最近一轮的开头。碰到更早一轮的开头就说明
  // 目标轮次的开头根本不在日志里（被裁剪过），别再往前找。
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'turn/start') continue
    const eventTurn = turnOfEvent(event)
    if (eventTurn === turn) {
      if (typeof event.time === 'number') found = event.time
      break
    }
    if (eventTurn !== undefined && eventTurn < turn) break
  }
  return found
}

/**
 * 直接把尾部日志折叠成宿主同形的 {@link ChatPage}（C 的最终形态）。
 *
 * 为什么在服务端折叠：原始事件一次就 400 KB 上下（工具调用与结果都在里面），
 * 而折叠后的可见行只有它的四成左右；弱网下这段字节差就是一两秒，比解压更值得
 * 省。折叠用的是手机端同一份纯函数（mobile/messages.ts 无任何 import、无 DOM），
 * 所以两端结果一致，客户端拿到就能直接渲染。
 *
 * 读取未覆盖文件开头或渲染行被裁剪时，客户端仍需通过宿主读取更早的事件。
 */
/**
 * 最近一条轮次边界（含 seq，供与服务端帧镜像按"谁更新"合并）。
 *
 * 只解尾部 48 帧时，一轮跑二十几步就会把边界挤出窗口——那时"找不到边界"曾被
 * 当成"收工了"，真机表现就是命令还在跑、过程框已显示完成。所以找不到就往回再读，
 * 最多 {@link BOUNDARY_TAIL_FRAMES} 帧。
 */
export async function readTurnBoundary(
  sessionId: string,
): Promise<{ type: 'turn/start' | 'turn/end'; time?: number; seq?: number; lastEventAt?: number } | undefined> {
  let events = (await readSessionLogTailPage(sessionId, {}))?.lines.map(line => line.event) as unknown as WireEvent[] ?? []
  let boundary = liveBoundaryOf(events)
  if (boundary === undefined) {
    // 帧数放开还不够：尾读还有字节窗口（256KB），一条工具事件几 KB，二十几步就能把
    // 边界顶到窗口之外 —— 那时"读不到边界"会被当成收工。字节窗口一起放宽。
    const wider = await readSessionLogTailPage(sessionId, {
      maxFrames: BOUNDARY_TAIL_FRAMES,
      windowBytes: TURN_START_WINDOW_BYTES,
    })
    events = (wider?.lines ?? []).map(line => line.event) as unknown as WireEvent[]
    boundary = liveBoundaryOf(events)
  }
  if (boundary === undefined) return undefined
  // 最新事件的时间：边界开着不代表还在跑，一轮死掉（宿主重启、进程被杀、断流）
  // 不会补写 turn/end，那条边界会永远开着。日志最新事件停在很久以前，才是
  // "这一轮早就没了"的证据。
  let lastEventAt: number | undefined
  for (const event of events) {
    const time = event?.time
    if (typeof time === 'number' && Number.isFinite(time) && (lastEventAt === undefined || time > lastEventAt)) lastEventAt = time
  }
  return {
    type: boundary.type,
    ...(boundary.time === undefined ? {} : { time: boundary.time }),
    ...(boundary.seq === undefined ? {} : { seq: boundary.seq }),
    ...(lastEventAt === undefined ? {} : { lastEventAt }),
  }
}

/**
 * 最近一条边界，但**"收工之后又有动静"要当作新一轮在跑**。
 *
 * 真机撞到的是这一种：新一轮已经跑了几十步，它的 `turn/start` 早被挤出窗口，
 * 窗口里最后一条边界是上一轮的 `turn/end`。只认那条 boundary 就会答"没在跑"，
 * 于是命令还在跑、过程框写着已完成，而且每十秒核对一次次次都这么说。
 *
 * 判据很朴素：`turn/end` 之后还有事件（seq 更大 / 时间更新），就说明后面又开了一轮。
 * 那一轮的起点不在这个窗口里，所以 `time` 留空 —— 起点由调用方另行补（见
 * {@link turnStartFromLog}），补不到就退回"最后一条助手行"当锚点。
 */
/**
 * 这些事件说明"回合里又动了"；`job/registered`、`job/settled`、`agent/inbox/spliced`
 * 之类的记账事件不算 —— 它们在收工之后也会补写，拿它们判"新一轮在跑"会误判。
 */
const TURN_ACTIVITY_TYPES: ReadonlySet<string> = new Set([
  'turn/start',
  'user/message',
  'assistant/chunk',
  'assistant/message',
  'tool/call',
  'tool/result',
  'step/start',
  'step/end',
  'command/run',
  'command/done',
])

function liveBoundaryOf(events: readonly WireEvent[]): { type: 'turn/start' | 'turn/end'; time?: number; seq?: number } | undefined {
  const last = lastTurnBoundaryOf(events)
  if (last === undefined || last.type !== 'turn/end') return last
  const boundarySeq = last.seq
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event?.seq === undefined || boundarySeq === undefined) continue
    if (event.seq <= boundarySeq) continue
    if (!TURN_ACTIVITY_TYPES.has(String(event.type))) continue
    // 收工之后又有回合活动：新一轮开着，只是它的 turn/start 不在窗口里。
    return { type: 'turn/start', seq: event.seq }
  }
  return last
}

/** 往回找最近的一条轮次边界（turn/start / turn/end）；连边界都没有＝不知道。 */
function lastTurnBoundaryOf(events: readonly WireEvent[]): { type: 'turn/start' | 'turn/end'; time?: number; seq?: number } | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event?.type === 'turn/end') return { type: 'turn/end', ...(event.time === undefined ? {} : { time: event.time }), ...(event.seq === undefined ? {} : { seq: event.seq }) }
    if (event?.type === 'turn/start') return { type: 'turn/start', ...(event.time === undefined ? {} : { time: event.time }), ...(event.seq === undefined ? {} : { seq: event.seq }) }
  }
  return undefined
}

/**
 * 首屏尾窗的放大上限。
 *
 * 客户端按自己实测的进会话耗时在 512 KB / 2 MB 之间选窗口，那是"先快出内容"的取舍；
 * 但**行数目标**是宿主这边的责任：不够就得补，否则手机要在首屏之后再补几页。
 * 上限压在 1 MB：实测 512 KB 就够折 120 行，而 2 MB 窗口在本机 63.8 MB 的会话上直接
 * Allocation error（zstd 解压超大帧）。扩窗是"行数不够"的兜底，不该成为新的风险源。
 */
export const MAX_ENTRY_WINDOW_BYTES = 1024 * 1024

/**
 * 这一屏还差多少行、要不要把尾窗放宽重读。
 *
 * 三条边界都要守住：
 * 1. 行数已经够了 —— 不读；
 * 2. 日志已经从头读起（`atFileStart`）—— 再宽也没有更早的内容，不读；
 * 3. 已经到窗口上限 —— 不读（宁可让客户端补页，也不在一次首屏里解 8 MB）。
 *
 * @param input.rows - 当前窗口折出来的行数
 * @param input.maxRows - 客户端要的行数
 * @param input.windowBytes - 本次用的尾窗字节
 * @param input.atFileStart - 本次窗口是否已经读到文件开头（`tail.from <= 0`）
 * @returns 下一次该用的窗口字节；不需要重读时为 undefined
 */
export function nextEntryWindowBytes(input: {
  rows: number
  maxRows: number
  windowBytes: number
  atFileStart: boolean
}): number | undefined {
  if (input.rows >= input.maxRows) return undefined
  if (input.atFileStart) return undefined
  if (input.windowBytes >= MAX_ENTRY_WINDOW_BYTES) return undefined
  // 翻四倍：512 KB → 2 MB → 4 MB，两步就到顶，不会来回磨。
  return Math.min(MAX_ENTRY_WINDOW_BYTES, input.windowBytes * 4)
}

export async function readChatTailPage(
  sessionId: string,
  maxRows: number = DEFAULT_TAIL_ROWS,
  /** 尾部字节窗口。客户端会按自己实测的进会话耗时在 512 KB / 2 MB 之间选。 */
  windowBytes: number = TURN_START_WINDOW_BYTES,
): Promise<ChatPage | undefined> {
  /** 扩窗后实际用的窗口字节（下一轮从这里继续放大）。 */
  let lastWindow: number | undefined
  // 帧窗口必须跟着「要多少行」走。
  //
  // 以前这里固定读默认帧数（48），再把折出来的行截到 maxRows —— 于是**请求 120 行也
  // 只有 25 帧能折出的 13 行**：进会话的首屏和写进 IndexedDB 的缓存都是这一小份，
  // cache-first 只能画出 13 行（实测：200ms 13 行 / 网络页 114 行）。
  // 一个可见行大约 2~3 个事件，这里按 3 倍取，并留一个下限与上限。
  // 实测比例（2026-10-30，628d 会话）：360 帧 → 29 个可见行，约 **12 帧/行**
  // （一个助手行会把整轮的思考+工具+正文合成一行）。所以按 12 倍取预算；
  // 3 倍那次只折出 29 行，首屏还是不够。
  /*
   * 这一次取数内的所有尾读都走同一个读取器：越宽的结果可以直接答更窄的请求。
   *
   * 2026-11-15：原先主读 480 帧 / 512KB，而「找 turn/start」「补交付卡」「摸回合边界」
   * 「扩窗」各自再读一遍 2048 帧 / 2MB —— 同一份日志被定位、读取、解压、解析**七遍**。
   * 现在主读按客户端给的窗口照旧（它的口径由客户端按首屏耗时挑），补读全部经 `readTail`，
   * 参数相同就直接复用，一次取数的尾读从七遍落到一两遍。
   */
  const readTail = makeTailReader(sessionId)
  const frameBudget = Math.min(
    TAIL_FRAME_CAP,
    Math.max(DEFAULT_TAIL_FRAMES, maxRows * FRAMES_PER_ROW),
  )
  // 帧预算之外还要放开**字节窗口**：默认窗口很小，只够读几十帧，
  // 于是「要 120 行」实际只能折出 29 行，剩下 85 行要靠进会话后再补几页 ——
  // 真机表现就是「进去先短后长」。这里按 2 MB 的尾部窗口读，一次取够。
  const tail = await readTail({
    maxFrames: frameBudget,
    windowBytes,
  })
  if (tail === undefined || ((tail.gap || tail.tornTail) && tail.lines.length === 0)) return undefined
  let activeTail = tail
  let events = tail.lines.map(line => line.event) as unknown as WireEvent[]
  // 窗口里看不到这一轮的 turn/start 时，先把真起点从日志里捞出来交给折叠：
  // turn/end 只带轮号，锚点缺席就只能拿"窗口最早一行"凑，收工用时被算短一截
  // （真机：8分40秒 的一轮，卡片写 3分22秒）。必须在折叠之前种进去 ——
  // 收工定格（applyTurnEnd）是在折叠时算的。
  const newestTurn = newestTurnOf(events)
  const missingStart = newestTurn !== undefined
    && !events.some(event => event?.type === 'turn/start' && turnOfEvent(event) === newestTurn)
  const externalStart = missingStart ? await turnStartFromLog(sessionId, newestTurn, readTail) : undefined
  const folder = new EventFolder()
  // 按轮号种进去：一次折叠里可能先后收工好几轮，单值的"当前轮锚点"会被早收工的那轮吃掉。
  if (externalStart !== undefined) folder.noteTurnStart(newestTurn as number, externalStart)
  let rows = folder.fold(events)
  let todo = foldTodoSnapshot(events)
  /**
   * 首屏一次取够（2026-11-13）：行数不够就放宽尾窗重读。
   *
   * 客户端要 `maxRows` 行，而窗口字节是由它自己按"先快出内容"选的（512 KB）；
   * 长会话里 512 KB 常常只装得下个位数个渲染行，剩下的交给客户端补页 —— 用户看到
   * 的就是「先进来一张交付卡、正文随后长出来」。这里由宿主把行数补齐，
   * 一次请求就够，客户端那条补页链退化成老宿主的兜底。
   */
  for (let round = 0; round < 2; round += 1) {
    const nextWindow = nextEntryWindowBytes({
      rows: rows.length,
      maxRows,
      windowBytes: round === 0 ? windowBytes : (lastWindow ?? windowBytes),
      atFileStart: activeTail.readFrom <= 0,
    })
    if (nextWindow === undefined) break
    const wider = await readTail({ maxFrames: frameBudget, windowBytes: nextWindow })
    lastWindow = nextWindow
    if (!wider || wider.lines.length <= events.length) break
    const widerEvents = wider.lines.map(line => line.event) as unknown as WireEvent[]
    const widerFolder = new EventFolder()
    if (externalStart !== undefined && newestTurn !== undefined) widerFolder.noteTurnStart(newestTurn, externalStart)
    const widerRows = widerFolder.fold(widerEvents)
    // 更宽的那份必须真的多了行才替换：否则是白读一次，还可能把边界/锚点的窗口换掉。
    if (widerRows.length <= rows.length) break
    activeTail = wider
    events = widerEvents
    rows = widerRows
    todo = foldTodoSnapshot(widerEvents)
  }

  // 回合有工具但没有交付卡时，只为不完整的历史回合补读。完整回合也可能没有卡。
  const complete = activeTail.gap || activeTail.tornTail ? new Set<number>() : completeTurns(events)
  const lackingCardTurns = (list: readonly { kind?: string; turn?: number; tools?: readonly unknown[] }[]): number[] => {
    const newest = list.reduce((max, row) => (
      row.turn !== undefined && row.turn > max ? row.turn : max
    ), Number.NEGATIVE_INFINITY)
    const hasCard = new Set<number>()
    const wantsCard = new Set<number>()
    for (const row of list) {
      if (row.turn === undefined) continue
      if (row.kind === 'turn') { hasCard.add(row.turn); continue }
      if (row.turn < newest && (row.tools?.length ?? 0) > 0) wantsCard.add(row.turn)
    }
    return [...wantsCard].filter(turn => !complete.has(turn) && !hasCard.has(turn))
  }
  const missingCards = lackingCardTurns(rows)
  if (missingCards.length > 0) {
    const wide = await readTail({
      maxFrames: BOUNDARY_TAIL_FRAMES,
      windowBytes: TURN_START_WINDOW_BYTES,
    })
    if (wide && wide.lines.length > events.length) {
      const wideEvents = wide.lines.map(line => line.event) as unknown as WireEvent[]
      const wideFolder = new EventFolder()
      const wideNewest = newestTurnOf(wideEvents)
      if (wideNewest !== undefined) {
        const startAnchor = await turnStartFromLog(sessionId, wideNewest, readTail)
        if (startAnchor !== undefined) wideFolder.noteTurnStart(wideNewest, startAnchor)
      }
      const wideRows = wideFolder.fold(wideEvents)
      // 只认原先缺失的卡。不能让宽窗口里额外发现的旧回合抵消本轮恢复。
      if (wideRows.some(row => row.kind === 'turn' && row.turn !== undefined && missingCards.includes(row.turn))) {
        activeTail = wide
        events = wideEvents
        rows = wideRows
        todo = foldTodoSnapshot(wideEvents)
      }
    }
  }
  // 边界常常不在这一小段里：一轮工具跑二十几步就是二十多个事件，48 帧的尾切常常全是
  // 工具事件，turn/start 早在几十帧之外。以前找不到边界就当成"收工了"，于是命令还跑着、
  // 过程框已经写着已完成（真机实测就是这么来的）。找不到就往回再读一段，摸到最近的一条
  // 边界为止；连边界都没有（极短的会话）才说"不知道"。
  let boundary = liveBoundaryOf(events)
  if (boundary === undefined) {
    const wider = await readTail({
      maxFrames: BOUNDARY_TAIL_FRAMES,
      windowBytes: TURN_START_WINDOW_BYTES,
    })
    if (wider !== undefined) boundary = liveBoundaryOf(wider.lines.map(line => line.event) as unknown as WireEvent[])
  }
  // 起点：边界自带时间就用它；边界是"从旧收工事件推出来的新一轮"（没有时间）就
  // 退回日志里补到的真起点；连边界都没有时也一样。
  const turnStartAt = boundary === undefined
    ? externalStart
    : boundary.type === 'turn/start'
      ? (boundary.time ?? externalStart)
      : undefined
  const turnOpen = boundary === undefined
    ? externalStart !== undefined
    : boundary.type === 'turn/start'
  // A live turn emits events constantly, so the newest event time tells the phone
  // whether an "open" boundary is really still running: if the last event is old,
  // the turn finished and only its turn/end frame went missing.
  let lastEventAt: number | undefined
  for (const event of events) {
    const time = event.time
    if (typeof time === 'number' && Number.isFinite(time) && (lastEventAt === undefined || time > lastEventAt)) {
      lastEventAt = time
    }
  }
  // 同一份响应必须自足。旧请求即使刚恢复过卡或计划，也不能代替当前响应里的内容。
  // turn/start 清空计划，因此起点已在窗口里时，无需再向历史找 todo/write。
  const wantsCard = newestTurn !== undefined && !complete.has(newestTurn)
    && needsReportInjection({ newestTurn, turnOpen, rows, now: Date.now() })
  const wantsPlan = missingStart && todo === undefined
  if (newestTurn !== undefined && (wantsCard || wantsPlan)) {
    const wider = await readTail({ maxFrames: REPORT_TAIL_FRAMES, windowBytes: TURN_START_WINDOW_BYTES })
    if (wider && wider.lines.length > events.length) {
      const wideEvents = wider.lines.map(line => line.event) as unknown as WireEvent[]
      if (wantsCard) {
        const wideFolder = new EventFolder()
        if (externalStart !== undefined) wideFolder.noteTurnStart(newestTurn, externalStart)
        const card = wideFolder.fold(wideEvents).filter(row => row.kind === 'turn' && row.turn === newestTurn)
        rows.push(...card)
      }
      if (wantsPlan) todo = foldTodoSnapshot(wideEvents)
    }
  }
  const keep = rows.length > maxRows ? rows.slice(rows.length - maxRows) : rows
  return {
    rows: keep,
    source: 'log',
    throughSeq: activeTail.maxSeq,
    maxSeq: activeTail.maxSeq === -1 ? folder.lastSeq : activeTail.maxSeq,
    ...(activeTail.gap || activeTail.tornTail ? { stale: true } : {}),
    hasMore: !!activeTail.gap || activeTail.readFrom > 0 || rows.length > keep.length,
    ...(todo === undefined ? {} : { todo }),
    ...(turnStartAt === undefined ? {} : { turnStartAt }),
    ...(lastEventAt === undefined ? {} : { lastEventAt }),
    ...(boundary === undefined && externalStart === undefined ? {} : { turnOpen }),
    // 边界随页带回：调用方（mobile.sessionState）不必再读一遍同一个尾页。
    ...(boundary === undefined ? {} : { turnBoundary: boundary }),
  }
}
