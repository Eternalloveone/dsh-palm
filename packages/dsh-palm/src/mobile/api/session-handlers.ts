/** Session operations and mobile wire receipts. List and directory lifetimes are separate. */
import type { ApiProxy } from '../../api-proxy-types.ts'
import { bumpQueueRevision, rememberRequestBody, requestIdOfMessage } from '../../host/queue-inbox.ts'
import { rosterTtlCache } from '../../host/session-roster.ts'
import { rememberAccepted, wasAccepted } from '../../host/delivery-ledger.ts'
import { wrap } from './wrap.ts'

/** 会话处理器需要的最小上下文。 */
export interface SessionHandlerContext {
  apiProxy: ApiProxy
  rpcId: string
  request: unknown
  payload?: unknown
  signal?: AbortSignal
  /** 写操作后清花名册缓存（闭包函数，经 ctx 传入以避免反向依赖）。 */
  invalidateRosterCaches: () => void
  /** 写操作后清会话搜索索引。 */
  invalidateSessionSearch: () => void
  /** Read the live inbox after a mutation. Undefined must not be converted into an empty acknowledgement. */
  readQueue?: ((sessionId: string) => { items: readonly unknown[]; version: number } | undefined) | undefined
}

/** 从 payload 里取 sessionId（取不到就返回 undefined）。 */
function sessionIdOf(payload: unknown): string | undefined {
  const id = (payload as { sessionId?: unknown } | undefined)?.sessionId
  return typeof id === 'string' ? id : undefined
}

/** 从 payload 里取投递身份（客户端生成的 `requestId`）。 */
function requestIdOf(payload: unknown): string | undefined {
  const id = (payload as { requestId?: unknown } | undefined)?.requestId
  return typeof id === 'string' && id !== '' ? id : undefined
}

/** 新建会话：花名册与列表都会变，缓存要失效。 */
export async function sessionCreate(ctx: SessionHandlerContext): Promise<unknown> {
  try { return wrap(ctx.rpcId, await ctx.apiProxy.sessions.create(ctx.request as never)) }
  finally { ctx.invalidateRosterCaches() }
}

/**
 * 历史包里手机**永不显示**的 request/header（2026-11-15 实测：一页 561KB / 169 条事件，
 * 两条各 136KB = 48%，真正正文只占 10%）。它带的是每次 LLM 请求的完整请求体
 * （system prompt + 全部工具定义 + 上下文快照），客户端全仓零引用。
 */
function slimHistory<T extends { result?: unknown }>(reply: T): T {
  const result = reply.result as { value?: { events?: unknown } } | undefined
  const events = result?.value?.events
  if (!Array.isArray(events)) return reply
  const kept = events.filter((entry) => (entry as { event?: { type?: unknown } } | null)?.event?.type !== 'request/header')
  if (kept.length === events.length) return reply
  return { ...reply, result: { ...(result ?? {}), value: { ...result?.value, events: kept } } } as T
}

/** 会话历史。 */
export async function sessionHistory(ctx: SessionHandlerContext): Promise<unknown> {
  return wrap(ctx.rpcId, slimHistory(await ctx.apiProxy.sessions.history(ctx.request as never, ctx.signal)))
}

/** 会话内搜索（可被客户端中断）。 */
export async function sessionSearch(ctx: SessionHandlerContext): Promise<unknown> {
  const signal = ctx.signal ?? new AbortController().signal
  return wrap(ctx.rpcId, await ctx.apiProxy.sessions.search(ctx.request as never, signal))
}

type PromptReply = { result: unknown }
const promptFlights = new WeakMap<ApiProxy, Map<string, Promise<PromptReply>>>()

/** 断线重试沿用同一请求号。并发请求共享受理结果，重试回包仍带调用方自己的 rpcId。 */
export async function sessionPrompt(ctx: SessionHandlerContext): Promise<unknown> {
  const sessionId = sessionIdOf(ctx.payload)
  const requestId = requestIdOf(ctx.payload)
  if (!sessionId || !requestId) return wrap(ctx.rpcId, await submitPrompt(ctx, sessionId, requestId))
  if (wasAccepted(sessionId, requestId)) {
    return wrap(ctx.rpcId, attachQueue({ result: { ok: true, value: { accepted: true } } }, sessionId, ctx))
  }
  let pending = promptFlights.get(ctx.apiProxy)
  if (!pending) promptFlights.set(ctx.apiProxy, pending = new Map())
  const key = JSON.stringify([sessionId, requestId])
  const active = pending.get(key)
  if (active) return wrap(ctx.rpcId, await active)
  const task = submitPrompt(ctx, sessionId, requestId)
  pending.set(key, task)
  try { return wrap(ctx.rpcId, await task) }
  finally { pending.delete(key) }
}

async function submitPrompt(ctx: SessionHandlerContext, sessionId?: string, requestId?: string): Promise<PromptReply> {
  const before = sessionId !== undefined && requestId !== undefined ? ctx.readQueue?.(sessionId) : undefined
  const reply = await ctx.apiProxy.sessions.prompt(ctx.request as never)
  // 适配层会将宿主拒绝封装成正常返回的错误帧。拒绝或缺少回执时不能登记送达。
  if (!reply.result.ok || reply.result.value?.accepted !== true) return reply
  if (sessionId !== undefined && requestId !== undefined) rememberAccepted(sessionId, requestId)
  if (sessionId !== undefined) bumpQueueRevision(sessionId)
  // 首次发言会让空白会话进入列表。已有会话继续发送只需刷新搜索。
  const roster = rosterTtlCache()
  if (sessionId && (roster?.proxy !== ctx.apiProxy || !roster.rawItems.some(row => row.sessionId === sessionId && !row.blank))) {
    ctx.invalidateRosterCaches()
  } else ctx.invalidateSessionSearch()
  if (sessionId !== undefined && requestId !== undefined && before !== undefined) {
    const after = ctx.readQueue?.(sessionId)
    if (after !== undefined) {
      const known = new Set(before.items.map(row => (row as { id?: unknown }).id))
      const added = after.items.filter(row => !known.has((row as { id?: unknown }).id))
      // 新行不唯一时无法归属，使用上面的受理账本核实，避免误认另一端的消息。
      const addedRow = added.length === 1 ? added[0] as { id?: string; requestId?: string } : undefined
      if (addedRow?.id && !addedRow.requestId && !requestIdOfMessage(addedRow.id)) {
        rememberRequestBody([[requestId, addedRow.id]])
      }
    }
  }
  return attachQueue(reply, sessionId, ctx)
}

/**
 * 这笔投递宿主受理过没有。
 *
 * 2026-11-12 用户：「已经发送完了，排队消息还会撤回到发送框」→「动」。
 * 客户端核实送达时**先问这里**，问到 `accepted: true` 就不再往下猜队列和正文尾部。
 * 没记过（宿主重启过、或者真的没送到）返回 `accepted: false` —— 那是"不知道"，
 * 调用方按 unknown 处理，不会把正文放回输入框。
 */
export async function sessionDeliveryCheck(ctx: SessionHandlerContext): Promise<unknown> {
  const sessionId = sessionIdOf(ctx.payload)
  const requestId = requestIdOf(ctx.payload)
  const accepted = sessionId !== undefined && requestId !== undefined && wasAccepted(sessionId, requestId)
  return wrap(ctx.rpcId, { result: { ok: true, value: { accepted } } })
}

/** 可选模型清单。 */
export async function sessionModels(ctx: SessionHandlerContext): Promise<unknown> {
  return wrap(ctx.rpcId, await ctx.apiProxy.sessions.models(ctx.request as never))
}

/** 选模型。 */
export async function sessionSelectModel(ctx: SessionHandlerContext): Promise<unknown> {
  return wrap(ctx.rpcId, await ctx.apiProxy.sessions.selectModel(ctx.request as never))
}

/** 重命名：列表标题来自投影，缓存要失效。 */
export async function sessionRename(ctx: SessionHandlerContext): Promise<unknown> {
  try { return wrap(ctx.rpcId, await ctx.apiProxy.sessions.rename(ctx.request as never)) }
  finally { ctx.invalidateRosterCaches() }
}

/** 取消当前回合。 */
export async function sessionCancel(ctx: SessionHandlerContext): Promise<unknown> {
  return wrap(ctx.rpcId, await ctx.apiProxy.sessions.cancel(ctx.request as never))
}

/** Wake the existing inbox only. Recheck ownership of the visible head just before the write. */
export async function sessionResumeQueue(ctx: SessionHandlerContext): Promise<unknown> {
  const fail = (message: string) => wrap(ctx.rpcId, { result: { ok: false, error: { code: 'queue-unavailable', message } } })
  const sessionId = sessionIdOf(ctx.payload)
  const headId = (ctx.payload as { headId?: unknown } | undefined)?.headId
  if (!sessionId || typeof headId !== 'string' || !headId) return fail('需要确认队首消息')
  const sessions = ctx.apiProxy.sessions
  if (!sessions.resumeQueue || ctx.apiProxy.capabilities?.().resumeQueue === false) return fail('当前宿主不支持恢复队列')
  const state = await ctx.apiProxy.readState?.(sessionId)
  if (state?.running || state?.pendingInput?.length) return fail('请先处理当前回合')
  const queue = ctx.readQueue?.(sessionId)?.items ?? state?.queue
  const head = queue?.find(row => (row as { placement?: string })?.placement === 'queued') as { id?: string } | undefined
  if (head?.id !== headId || ctx.signal?.aborted) return fail('队列已变化，请刷新后重试')
  const reply = await sessions.resumeQueue(ctx.request as never)
  if (!reply.result.ok) return wrap(ctx.rpcId, reply)
  if (reply.result.value?.accepted !== true) return fail('没有收到恢复队列的受理回执')
  bumpQueueRevision(sessionId)
  ctx.invalidateRosterCaches()
  return wrap(ctx.rpcId, attachQueue(reply, sessionId, ctx))
}

/** 改队列：编辑/删除/插队都会让队列换代，版本号 +1。 */
export async function sessionUpdateQueue(ctx: SessionHandlerContext): Promise<unknown> {
  const sessionId = sessionIdOf(ctx.payload)
  const reply = await ctx.apiProxy.sessions.updateQueue(ctx.request as never)
  if (!reply.result.ok) return wrap(ctx.rpcId, reply)
  if (sessionId !== undefined) bumpQueueRevision(sessionId)
  return wrap(ctx.rpcId, attachQueue(reply, sessionId, ctx))
}

/**
 * 把**权威队列**挂到写操作的应答里（方案 A 的核心，2026-11-10）。
 *
 * 宿主的 inbox 投影会滞后，手机端过去只能自己猜（乐观项 + TTL + 正文比对）。
 * 写操作是我们经手的，返回前直接读一次活 agent 的内存 inbox，客户端拿到就是定论。
 *
 * 只在"宿主应答带 `result.value` 对象"时附加：老宿主/异常形状原样返回，不做兼容猜测。
 */
function attachQueue(
  reply: { result: unknown },
  sessionId: string | undefined,
  ctx: SessionHandlerContext,
): { result: unknown } {
  if (sessionId === undefined || ctx.readQueue === undefined) return reply
  const fresh = ctx.readQueue(sessionId)
  // 读不到活 agent（没有可冒充权威的来源）：应答保持原样，客户端继续用快照收敛。
  // 绝不能在这里塞 `queue: []` —— 那会把排队条清空并锁住版本栅栏（2026-11-11）。
  if (fresh === undefined) return reply
  const result = reply.result as { value?: unknown } | null | undefined
  const value = result?.value
  if (value === null || typeof value !== 'object') return reply
  return {
    ...reply,
    result: {
      ...result,
      value: { ...(value as Record<string, unknown>), queue: fresh.items, queueVersion: fresh.version },
    },
  }
}
