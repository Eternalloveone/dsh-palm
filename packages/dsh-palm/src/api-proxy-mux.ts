/**
 * events.mux 重组适配。
 *
 * 0.1.5-rc.1 里旧 `events.mux`（全会话聚合流）已拆为：
 * - `session.control` 流（队列/任务/投影）
 * - `approval/request` / `user-questions/request` waterfall 事件（应答式）
 *
 * 本模块把这两路重组回旧 `MuxFrame` 形状。旧 `MuxFrame` 不含 `host/*` 帧
 * （那些在 `events.host`），故 `api-session/*` 事件不接入 mux 广播
 * （dsh-palm 的 mux 消费者也不需要它们）。
 *
 * `session/event` 重新接回（2026-09-11 修复「手机端丢消息/不跟桌面同步」）：
 * 0.1.5 拆分 `events.mux` 时，事件帧曾一度"降级为不转发"，理由是由历史读兜底。
 * 但 chat-window 的窗口一旦装好就**不再回读日志**（chat-window.ts 顶部注释），
 * 它唯一的活水就是这里的 `session/event`；断掉之后窗口在进程生命周期内永久冻结，
 * preview-cache / notify 同样收不到实时事件。现在直接挂宿主事件总线
 * （`ctx.on('session/event', …, { global: true })`——与 `session.follow` 内部
 * 完全同一个源，history.ts:145）把它接回广播，实时性与桌面端一致。
 *
 * 设计：一个共享 `MuxBroadcast`，所有 `events.mux` 订阅（后台 watch + SSE 桥）
 * 都从它消费；`session.control` 与 `session/event` 由 setup 时一次性接入，
 * approval/question 由 respond 桥接（api-proxy-adapter）推入。
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionController } from '@deepseek-ai/dsh-api-session-controller'
import type { SessionControlFrame } from '@deepseek-ai/dsh-api-session-controller/types'
import type { RpcRequest, MuxFrame, SessionEvent } from './api-proxy-types.ts'
import { RpcId } from './api-proxy-types.ts'
import type { DependencyDiagnostics } from './api-proxy-diag.ts'
import { NO_PERMISSION_OPTIONS, decorateProjectionValue, type PermissionOptionsSource } from './permission-options.ts'

/** 会话列表的宿主事件名（桌面端客户端消费同一批，见 session-controller client/index.ts:102-110）。 */
const SESSION_LIST_EVENTS = [
  'api-session/added',
  'api-session/removed',
  'api-session/status',
  'api-session/activity',
  'api-session/error',
] as const

/** 把 catch 到的东西变成一行可读原因（自检报告用）。 */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Per-subscription byte cap.
 *
 * The SSE writer already applies backpressure (`await drain` when `write`
 * returns false), but that only stops the CONSUMER: the queue keeps accepting
 * frames, and a phone on a bad tunnel can sit for minutes while the host fills
 * memory at `frames × subscribers`. 512 KiB per subscriber is roughly a large
 * `tool/result` plus a burst; past that the data frames are dropped and the
 * client is told to re-read (a full refetch is the only honest recovery — the
 * dropped frames are gone).
 */
const MAX_QUEUE_BYTES = 512 * 1024

/**
 * Frames that must survive an overflow: they are small, control-shaped, and
 * losing one stalls the UI (a missing approval card, a stale running dot).
 */
const CONTROL_FRAME_TYPES: ReadonlySet<string> = new Set([
  'approval/requested',
  'approval/resolved',
  'question/requested',
  'question/resolved',
  'session/status',
  'session/error',
  'stream/error',
  'mux/ping',
  'session/added',
  'session/removed',
])

/** Rough wire size of one frame (the writer stringifies it anyway). */
function frameBytesOf(frame: MuxFrame): number {
  try {
    return JSON.stringify(frame).length
  } catch {
    return 1024
  }
}

/** A queued frame plus its accounting. */
interface QueuedFrame {
  frame: RpcRequest<MuxFrame>
  bytes: number
}

/** 一个可推入的异步队列（events.mux 的订阅端）。 */
class MuxQueue implements AsyncIterable<RpcRequest<MuxFrame>> {
  private readonly buffer: QueuedFrame[] = []
  private waiter: (() => void) | undefined
  private closed = false
  /** Bytes currently buffered. */
  private bytes = 0
  /** Data frames were dropped since the last drain; the next drain explains it. */
  private dropped = false

  push(frame: RpcRequest<MuxFrame>, bytes: number): void {
    if (this.closed) return
    const control = CONTROL_FRAME_TYPES.has(frame.payload.type)
    if (!control && this.bytes + bytes > MAX_QUEUE_BYTES) {
      // Drop the data frame. Advancing nothing on purpose: the client's refetch
      // is keyed off the synthetic stream/error emitted below.
      this.dropped = true
      return
    }
    this.buffer.push({ frame, bytes })
    this.bytes += bytes
    this.waiter?.()
  }

  end(): void {
    if (this.closed) return
    this.closed = true
    this.waiter?.()
  }

  async *[Symbol.asyncIterator](): AsyncIterator<RpcRequest<MuxFrame>> {
    while (true) {
      if (this.dropped) {
        this.dropped = false
        // One synthetic frame per drop window: the client reloads the open
        // session instead of silently showing a hole in the transcript.
        yield {
          rpcId: RpcId(`mux-slow-${randomUUID()}`),
          payload: {
            type: 'stream/error',
            error: { code: 'slow-consumer', message: '你落后太多，正在重新加载', details: {} },
          },
        }
      }
      while (this.buffer.length > 0) {
        const next = this.buffer.shift() as QueuedFrame
        this.bytes -= next.bytes
        yield next.frame
      }
      if (this.closed) return
      await new Promise<void>(resolve => { this.waiter = resolve })
      this.waiter = undefined
    }
  }
}

/** 共享广播：所有 events.mux 订阅都从它消费。 */
export class MuxBroadcast {
  /** 订阅队列 → 该订阅的帧过滤谓词（undefined = 全收）。 */
  private readonly subscribers = new Map<MuxQueue, ((frame: MuxFrame) => boolean) | undefined>()

  /** 推一帧到所有活跃订阅（自动铸造 rpcId）。 */
  emit(frame: MuxFrame): void {
    this.emitWithRpcId(RpcId(`mux-${randomUUID()}`), frame)
  }

  /** 用指定 rpcId 推一帧（respond 桥接用：手机以该 rpcId 应答）。 */
  emitWithRpcId(rpcId: RpcId, frame: MuxFrame): void {
    const wrapped: RpcRequest<MuxFrame> = { rpcId, payload: frame }
    // Measured once per emit, not per subscriber: the frame is identical.
    const bytes = frameBytesOf(frame)
    for (const [sub, accept] of this.subscribers) {
      if (accept !== undefined && !accept(frame)) continue
      sub.push(wrapped, bytes)
    }
  }

  /**
   * 开一个新订阅（events.mux 的返回）。
   * @param signal - 中止即关闭该订阅。
   * @param accept - 可选的帧过滤：手机 SSE 用它只收本设备观察的会话（其余会话的
   *   持久事件——尤其 `tool/result` 这类大载荷——不必过隧道）。控制/列表/审批帧
   *   由调用方在谓词里放行。
   */
  subscribe(signal: AbortSignal, accept?: (frame: MuxFrame) => boolean): AsyncIterable<RpcRequest<MuxFrame>> {
    const queue = new MuxQueue()
    this.subscribers.set(queue, accept)
    const onAbort = (): void => {
      this.subscribers.delete(queue)
      queue.end()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    return queue
  }
}

/**
 * 把 `session.control` 流与宿主 `session/event` 总线接入广播。返回清理函数。
 * approval/question 由 respond 桥接（api-proxy-adapter）单独接入。
 *
 * `session/event` 必须在这里**一次性**注册（而不是按会话懒注册）：插件 setup
 * 即开始监听，才不存在"会话变有趣"到"订阅开始"之间的空窗——那段空窗里的
 * 事件没有任何补偿路径，会变成永久空洞。
 */
export function setupMuxSources(
  ctx: Context,
  session: SessionController,
  broadcast: MuxBroadcast,
  signal: AbortSignal,
  diagnostics?: DependencyDiagnostics,
  permissionOptions: PermissionOptionsSource = NO_PERMISSION_OPTIONS,
): () => void {
  const local = new AbortController()
  const lifetime = AbortSignal.any([signal, local.signal])
  // Bounded retry covers both a rejected subscription and a graceful end during a host reload.
  const controlTask = (async () => {
    if (typeof session.control !== 'function') return
    let delay = 250
    while (!lifetime.aborted) {
      try {
        let baseline = false
        for await (const frame of session.control(lifetime)) {
          if (lifetime.aborted) return
          if (!baseline && frame.type !== 'baseline') throw new Error('缺少初始投影')
          const frames = controlFrameToMux(frame, permissionOptions)
          if (!baseline) diagnostics?.register('session.control', 'event', true)
          baseline = true
          diagnostics?.note('session.control')
          for (const wire of frames) broadcast.emit(wire)
          if (frame.type === 'projection') delay = 250
        }
      } catch { /* A failed stream cannot take down other mux sources. */ }
      if (lifetime.aborted) return
      diagnostics?.register('session.control', 'event', false, '控制流已断开，等待重连')
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer)
          lifetime.removeEventListener('abort', done)
          resolve()
        }
        const timer = setTimeout(done, delay)
        timer.unref?.()
        lifetime.addEventListener('abort', done, { once: true })
      })
      delay = Math.min(15_000, delay * 2)
    }
  })()

  // 宿主事件总线 → mux `session/event` 帧。事件名与 `(session, event)` 形状
  // 来自 session-controller 自己消费的同一条总线（history.ts:145，`{global:true}`），
  // 但未在 dsh-palm 的 Context 声明里合并，故沿用 approval/question 的宽松转换。
  // 总线不可用时只降级为"没有实时事件"，不影响其余功能。
  let disposeSessionEvent: (() => void) | undefined
  try {
    const on = ctx.on as unknown as (
      name: string,
      listener: (session: { id?: unknown }, event: unknown) => void,
      options?: { global?: boolean },
    ) => () => void
    disposeSessionEvent = on('session/event', (session, event) => {
      diagnostics?.note('session/event')
      const sessionId = session?.id
      if (typeof sessionId !== 'string' || event === null || typeof event !== 'object') return
      const durable = event as SessionEvent
      if (typeof durable.type !== 'string' || !Number.isSafeInteger(durable.seq)) return
      broadcast.emit({ type: 'session/event', sessionId, event: durable })
    }, { global: true })
    diagnostics?.register('session/event', 'event', true)
  } catch (error) {
    // 旧版本/未来版本没有这条总线：保持 control-only 的降级行为。
    diagnostics?.register('session/event', 'event', false, reasonOf(error))
  }

  // 目标激活态（goal/activation-changed）→ mux `goal/activation` 帧。
  //
  // 宿主的 goal 投影只发 durable 快照（`{ current }`，相位 active/paused/...），
  // 而桌面端那条「暂停/继续」看的是**进程内授权**：暂停=撤授权，相位不变。这条
  // 事件由目标服务在授权真的变化时发出，桌面端就是靠它把按钮换成 ▶。手机端没有
  // remote.goals 通道，只能在这里转发；事件缺字段/事件名不存在都静默跳过（老宿主
  // 没有这条事件，只是手机上不会实时跟随，重开会话仍能读到正确状态）。
  let disposeGoalActivation: (() => void) | undefined
  try {
    const onGoalEvent = ctx.on as unknown as (
      name: string,
      listener: (payload: unknown) => void,
      options?: { global?: boolean },
    ) => () => void
    disposeGoalActivation = onGoalEvent('goal/activation-changed', (payload) => {
      if (payload === null || typeof payload !== 'object') return
      const record = payload as { sessionId?: unknown; goal?: unknown }
      const sessionId = record.sessionId
      if (typeof sessionId !== 'string' || sessionId === '') return
      const goal = record.goal
      const activation = goal !== null && typeof goal === 'object'
        ? (goal as { activation?: unknown }).activation
        : undefined
      if (activation !== 'armed' && activation !== 'disarmed') return
      broadcast.emit({
        type: 'goal/activation',
        sessionId: sessionId as never,
        activation,
      } as never)
      diagnostics?.note('goal/activation-changed')
    }, { global: true })
  } catch (error) {
    diagnostics?.register('goal/activation-changed', 'event', false, reasonOf(error))
  }

  // 会话列表的实时状态：宿主 `api-session/*` 五事件 → 同名 mux 帧。桌面端消费的
  // 就是这五条（session-controller client/index.ts:102-110）；手机端的列表此前只能
  // 靠 `sessions.list` 拉取，于是桌面端新建/关闭的会话、running 点、活动时间排序都
  // 要等下一次拉取才更新。与 session/event 同样一次性注册、同样容忍总线缺失
  // （缺失时退回拉取驱动，功能不坏）。
  let disposeSessionList: Array<() => void> = []
  try {
    const on = ctx.on as unknown as (
      name: string,
      listener: (...args: unknown[]) => void,
      options?: { global?: boolean },
    ) => () => void
    const idOf = (value: unknown): string | undefined =>
      typeof value === 'string' && value !== '' ? value : undefined
    disposeSessionList = [
      on('api-session/added', (summary: unknown) => {
        diagnostics?.note('api-session/added')
        if (summary === null || typeof summary !== 'object') return
        broadcast.emit({ type: 'session/added', summary: summary as never })
      }, { global: true }),
      on('api-session/removed', (sessionId: unknown) => {
        diagnostics?.note('api-session/removed')
        const id = idOf(sessionId)
        if (id !== undefined) broadcast.emit({ type: 'session/removed', sessionId: id as never })
      }, { global: true }),
      on('api-session/status', (sessionId: unknown, running: unknown) => {
        diagnostics?.note('api-session/status')
        const id = idOf(sessionId)
        if (id === undefined || typeof running !== 'boolean') return
        broadcast.emit({ type: 'session/status', sessionId: id as never, running })
      }, { global: true }),
      on('api-session/activity', (sessionId: unknown, updatedAt: unknown) => {
        diagnostics?.note('api-session/activity')
        const id = idOf(sessionId)
        if (id === undefined || typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return
        broadcast.emit({ type: 'session/activity', sessionId: id as never, updatedAt })
      }, { global: true }),
      on('api-session/error', (sessionId: unknown, message: unknown) => {
        diagnostics?.note('api-session/error')
        const id = idOf(sessionId)
        if (id === undefined || typeof message !== 'string') return
        broadcast.emit({ type: 'session/error', sessionId: id as never, message })
      }, { global: true }),
    ]
    for (const name of SESSION_LIST_EVENTS) diagnostics?.register(name, 'event', true)
  } catch (error) {
    // 同 session/event：总线不可用时列表退回拉取驱动。
    for (const name of SESSION_LIST_EVENTS) diagnostics?.register(name, 'event', false, reasonOf(error))
  }

  return () => {
    local.abort()
    disposeSessionEvent?.()
    disposeGoalActivation?.()
    for (const dispose of disposeSessionList) dispose()
    void controlTask
  }
}

/** 把一条 SessionControlFrame 展开为若干 MuxFrame。 */
function controlFrameToMux(frame: SessionControlFrame, permissionOptions: PermissionOptionsSource = NO_PERMISSION_OPTIONS): MuxFrame[] {
  if (frame.type === 'baseline') {
    const out: MuxFrame[] = []
    if (!frame.value?.projections || typeof frame.value.projections !== 'object') throw new Error('无效的投影基线')
    for (const [sessionId, projections] of Object.entries(frame.value.projections)) {
      if (!Number.isSafeInteger(projections?.asOfSeq) || !projections.values || typeof projections.values !== 'object') continue
      for (const [key, value] of Object.entries(projections.values)) {
        out.push({ type: 'session/projection', sessionId, key, value: decorateProjectionValue(key, value, permissionOptions()), seq: projections.asOfSeq })
      }
    }
    return out
  }
  if (frame.type === 'projection') {
    if (!Number.isSafeInteger(frame.seq) || typeof frame.sessionId !== 'string') return []
    // 0.2.x：一帧只带一个 `key`/`value`。0.3.0：一帧带 `changes[]`（一次可能发布多个键，
    // 且值字段从 `value` 改名 `val`）。两种都摊成手机侧认的"一帧一键"，下游 fold 不用改。
    const modern = frame as unknown as { changes?: readonly { key: string; val: unknown }[] }
    if (Array.isArray(modern.changes)) {
      return modern.changes.filter(change => typeof change?.key === 'string' && 'val' in change).map(change => ({
        type: 'session/projection' as const,
        sessionId: frame.sessionId as string,
        key: change.key,
        value: decorateProjectionValue(change.key, change.val, permissionOptions()),
        seq: frame.seq,
      }))
    }
    const legacy = frame as unknown as { key: string; value: unknown }
    if (typeof legacy.key !== 'string' || !('value' in legacy)) return []
    return [{ type: 'session/projection', sessionId: frame.sessionId as string, key: legacy.key, value: decorateProjectionValue(legacy.key, legacy.value, permissionOptions()), seq: frame.seq }]
  }
  return []
}
