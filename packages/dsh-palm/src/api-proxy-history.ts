/** session.follow 提供一次有版本的快照，events / 旧 page 沿用同一上界。
 * 共享仅读取中的打开帧，TTL 内只留游标和投影。请求取消和会话失效是两件事。 */

import type { SessionController } from '@deepseek-ai/dsh-api-session-controller'
import type {
  SessionFollowFrame,
  SessionPage,
  SessionPageRequest,
  SessionProjectionBaseline,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type { HistoryEntry, SubagentParent, SessionProjectionsBlock, SessionEvent } from './api-proxy-types.ts'
import { historyMethod } from './host-capabilities.ts'
import { NO_PERMISSION_OPTIONS, withPermissionOptions, type PermissionOptionsSource } from './permission-options.ts'

/** 游标+投影缓存的最长复用时长（毫秒）；超过即重开 follow 取当前游标。 */
export const META_TTL_MS = 1000

/** 缓存条目上限（会话被删除后不会主动 clear，靠 LRU 兜底防无界增长）。 */
export const META_CACHE_LIMIT = 200

/** 每会话 follow 打开帧缓存条目。 */
interface FollowMeta {
  /** Inclusive 日志游标（page 的 throughSeq）。 */
  throughSeq: number
  /** 打开帧的投影基线（history 的 projections 来源）。 */
  projections?: SessionProjectionBaseline
  /** 取到该游标的时刻（TTL 判定）。 */
  at: number
}

// 只有同一批读请求可以共享打开帧。TTL 缓存只保留元数据，不能留住长会话消息。
interface Opening extends FollowMeta {
  tail?: SessionPage
  maxMessages?: number
}

type PageReader = (request: SessionPageRequest, signal: AbortSignal) => Promise<SessionPage>
type HistoryController = SessionController & { events?: PageReader; page?: PageReader }

type HostSessionId = Extract<SessionPageRequest['address'], { kind: 'session' }>['sessionId']
function addressOf({ sessionId, child }: HistoryPageRequest): SessionPageRequest['address'] {
  if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('无效的会话标识')
  if (child === undefined) return { kind: 'session', sessionId: sessionId as HostSessionId }
  if (!child || typeof child.parentSessionId !== 'string' || !child.parentSessionId.trim()
    || child.parentSessionId === sessionId || (child.mode !== 'one-shot' && child.mode !== 'continuable')) {
    throw new Error('无效的子会话地址')
  }
  return { kind: 'subagent', parentSessionId: child.parentSessionId as HostSessionId,
    childSessionId: sessionId as HostSessionId, mode: child.mode }
}

interface Flight {
  controller: AbortController
  promise: Promise<Opening>
  readers: number
}

function validCut(cursor: number): boolean {
  return Number.isSafeInteger(cursor) && cursor >= -1
}

function validatePage(page: SessionPage & { cursor?: number }, cut: number, beforeSeq: number | undefined, contiguous: boolean): void {
  if (!Array.isArray(page.records) || typeof page.hasMore !== 'boolean'
    || (page.cursor !== undefined && page.cursor !== cut)) throw new Error('会话历史页格式或游标不匹配')
  const end = Math.min(cut, beforeSeq === undefined ? cut : beforeSeq - 1)
  let prev: number | undefined
  for (const record of page.records) {
    const event = record?.event
    if (record?.type !== 'event' || typeof event?.type !== 'string'
      || !Number.isSafeInteger(event.seq) || event.seq < 0 || event.seq > end
      || (prev !== undefined && (event.seq <= prev || (contiguous && event.seq !== prev + 1)))) {
      throw new Error('会话历史事件无效或不连续')
    }
    prev = event.seq
  }
  if (contiguous && prev !== undefined && prev !== end) throw new Error('会话历史未覆盖指定游标')
}

/** 一次 history 读的请求（`fresh` 为宿主内部字段，手机端不传）。 */
export interface HistoryPageRequest {
  sessionId: string
  child?: SubagentParent
  beforeSeq?: number
  maxMessages?: number
  /** Only for reading an older page of an already opened window. */
  throughSeq?: number
  /** 绕过 TTL 重新取当前游标：冷装窗与水位自愈用，保证读到的是日志末尾。 */
  fresh?: boolean
}

/** 一次 history 读的返回（旧形状）。 */
export interface HistoryPage {
  source: 'events' | 'page'
  throughSeq: number
  events: HistoryEntry[]
  hasMore: boolean
  projections?: SessionProjectionsBlock
}

/**
 * 手机历史分页适配器。缓存随插件生命周期维护。
 */
export class HistoryAdapter {
  private readonly cache = new Map<string, FollowMeta>()
  private readonly inflight = new Map<string, Flight>()

  constructor(private readonly session: HistoryController, private readonly permissionOptions: PermissionOptionsSource = NO_PERMISSION_OPTIONS) {}

  /**
   * 读一页历史（tail 或 beforeSeq 页）。游标来自 follow 打开帧：TTL 内复用，
   * `fresh` 或 TTL 过期则重开一条 follow 取当前游标（取到即关，不留长流）。
   */
  async page(
    request: HistoryPageRequest,
    signal?: AbortSignal,
  ): Promise<HistoryPage> {
    signal?.throwIfAborted()
    const { throughSeq } = request
    const address = addressOf(request)
    const source = historyMethod(this.session)
    const read = source && this.session[source]
    if (source === undefined || typeof read !== 'function') throw new Error('宿主未提供 session.events 或 session.page')
    if (throughSeq !== undefined && (!validCut(throughSeq) || request.beforeSeq === undefined)) {
      throw new Error('无效的会话历史上界')
    }
    const meta: Opening = throughSeq === undefined ? await this.meta(request, signal) : { throughSeq, at: 0 }
    signal?.throwIfAborted()
    const tail = request.beforeSeq === undefined && meta.maxMessages === request.maxMessages ? meta.tail : undefined
    const page = tail ?? await read.call(this.session,
      {
        address,
        throughSeq: meta.throughSeq,
        ...(request.beforeSeq === undefined ? {} : { beforeSeq: request.beforeSeq }),
        ...(request.maxMessages === undefined ? {} : { maxMessages: request.maxMessages }),
      },
      signal ?? new AbortController().signal,
    )
    signal?.throwIfAborted()
    if (tail === undefined) validatePage(page, meta.throughSeq, request.beforeSeq, source === 'events')
    const events: HistoryEntry[] = page.records.map(record => ({ event: record.event as unknown as SessionEvent, view: undefined }))
    return {
      events, source, throughSeq: meta.throughSeq,
      hasMore: page.hasMore,
      ...(meta.projections === undefined ? {} : { projections: withPermissionOptions(toProjectionsBlock(meta.projections), this.permissionOptions()) }),
    }
  }

  private async meta(request: HistoryPageRequest, signal?: AbortSignal): Promise<Opening> {
    // A failed child lookup must never fall back to a plain session or a different parent's opening.
    if (request.child) return this.open(request, signal ?? new AbortController().signal)
    const { sessionId, fresh } = request
    const cached = this.cache.get(sessionId)
    const age = cached ? Date.now() - cached.at : Infinity
    if (!fresh && cached && age >= 0 && age < META_TTL_MS) return cached
    let flight = this.inflight.get(sessionId)
    if (!flight) {
      const controller = new AbortController()
      const promise = this.open(request, controller.signal).finally(() => {
        if (this.inflight.get(sessionId)?.controller === controller) this.inflight.delete(sessionId)
      })
      flight = { controller, promise, readers: 0 }
      this.inflight.set(sessionId, flight)
    }
    flight.readers++
    let cancel: (() => void) | undefined
    try {
      if (!signal) return await flight.promise
      const cancelled = new Promise<never>((_, reject) => {
        cancel = () => reject(signal.reason)
        signal.addEventListener('abort', cancel, { once: true })
      })
      return await Promise.race([flight.promise, cancelled])
    } finally {
      if (cancel) signal?.removeEventListener('abort', cancel)
      if (--flight.readers === 0 && this.inflight.get(sessionId) === flight) {
        this.inflight.delete(sessionId)
        flight.controller.abort()
      }
    }
  }

  private async open(request: HistoryPageRequest, signal: AbortSignal): Promise<Opening> {
    const { sessionId, maxMessages } = request
    const modern = historyMethod(this.session) === 'events'
    const budget = request.beforeSeq === undefined ? maxMessages : 1
    const frames = this.session.follow({
      address: addressOf(request), ...(modern && budget !== undefined ? { maxMessages: budget } : {}),
    }, signal)
    for await (const frame of frames) {
      signal.throwIfAborted()
      if (frame.type !== 'snapshot') continue
      const { cursor, projections } = frame
      if (!validCut(cursor) || (projections !== undefined && (!validCut(projections.asOfSeq)
        || !projections.values || typeof projections.values !== 'object' || Array.isArray(projections.values)))) {
        throw new Error('会话快照格式无效')
      }
      if (modern) validatePage(frame, cursor, undefined, true)
      const meta: FollowMeta = { throughSeq: cursor, projections, at: Date.now() }
      if (!request.child) {
        this.cache.set(sessionId, meta)
        this.prune()
      }
      return modern && request.beforeSeq === undefined ? { ...meta, maxMessages, tail: frame } : meta
    }
    throw new Error('session.follow 未返回会话快照')
  }

  /** 缓存超过上限时按最久未刷新淘汰。 */
  private prune(): void {
    if (this.cache.size <= META_CACHE_LIMIT) return
    const overflow = this.cache.size - META_CACHE_LIMIT
    const oldest = [...this.cache.entries()].sort((left, right) => left[1].at - right[1].at).slice(0, overflow)
    for (const [id] of oldest) this.cache.delete(id)
  }

  /** 丢弃一个会话的缓存（会话删除/驱逐时）。 */
  clear(sessionId: string): void {
    this.cache.delete(sessionId)
    const pending = this.inflight.get(sessionId)
    this.inflight.delete(sessionId)
    pending?.controller.abort()
  }

  /** 清空全部缓存（插件 dispose）。 */
  clearAll(): void {
    this.cache.clear()
    for (const flight of this.inflight.values()) flight.controller.abort()
    this.inflight.clear()
  }
}

/** 把新 SessionProjectionBaseline 映射回旧 SessionProjectionsBlock。 */
function toProjectionsBlock(baseline: SessionProjectionBaseline): SessionProjectionsBlock {
  return { asOfSeq: baseline.asOfSeq, values: baseline.values as Record<string, unknown> }
}

/** 供测试/诊断：当前缓存的会话数。 */
export function historyCacheSize(adapter: HistoryAdapter): number {
  return adapter['cache'].size
}

/** 供测试/诊断：一个会话缓存的游标（未缓存返回 undefined）。 */
export function historyCachedCursor(adapter: HistoryAdapter, sessionId: string): number | undefined {
  return adapter['cache'].get(sessionId)?.throughSeq
}

/** 类型再导出：调用点（adapter 层）沿用的 follow 帧类型。 */
export type { SessionFollowFrame }
