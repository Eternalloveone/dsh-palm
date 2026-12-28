/**
 * MuxBroadcast 的源接线。
 *
 * 0.1.5 把旧的聚合 `events.mux` 拆成 `session.control` + 应答式 waterfall，
 * 适配期一度把 `session/event` 整个丢掉——于是宿主侧的消费者（chat-window、
 * preview-cache、notify）永远收不到实时事件：窗口装一次就再也没活水，在进程
 * 生命周期内永久冻结（手机端表现为"丢消息/不跟桌面同步"）。
 *
 * 这组测试锁住修复后的接线：宿主总线 `session/event` 在 setup 时**一次性**
 * 注册（覆盖所有会话，不留"订阅开始"空窗），并原样转发成带 sessionId 的 mux 帧。
 */
import { describe, expect, it, vi } from 'vitest'
import { MuxBroadcast, setupMuxSources } from './api-proxy-mux.ts'
import type { MuxFrame } from './api-proxy-types.ts'

/** A fake host Context recording every registered listener and its options. */
function fakeCtx() {
  const listeners = new Map<string, (first: unknown, second: unknown) => void>()
  const options: Array<{ name: string; options: unknown }> = []
  const ctx = {
    on: (name: string, listener: (first: unknown, second: unknown) => void, opts?: unknown) => {
      listeners.set(name, listener)
      options.push({ name, options: opts })
      return () => { listeners.delete(name) }
    },
  }
  return {
    ctx: ctx as never,
    options,
    registered: (name: string) => listeners.has(name),
    emit: (name: string, first?: unknown, second?: unknown) => { listeners.get(name)?.(first, second) },
  }
}

/** A control stream that never yields: these tests drive the event bus only. */
function idleSession() {
  return { control: () => (async function* () { /* stays open until aborted */ })() } as never
}

/** One control baseline frame, for the control-side regression check. */
function baselineSession() {
  const frame = {
    type: 'baseline',
    value: {
      queues: { 's-1': [] },
      jobs: { 's-1': [] },
      projections: { 's-1': { asOfSeq: 4, values: { title: '标题' } } },
    },
  }
  return { control: () => (async function* () { yield frame })() } as never
}

/** Subscribe and collect frames until the returned stop() runs. */
function collector(broadcast: MuxBroadcast, accept?: (frame: MuxFrame) => boolean) {
  const frames: MuxFrame[] = []
  const signal = new AbortController()
  const pump = (async () => {
    for await (const frame of broadcast.subscribe(signal.signal, accept)) frames.push(frame.payload)
  })()
  return {
    frames,
    async settle() { await new Promise(resolve => setTimeout(resolve, 0)) },
    async stop() { signal.abort(); await pump },
  }
}

describe('setupMuxSources', () => {
  it('resubscribes after control loss with an abortable backoff, and rejects malformed frames', async () => {
    vi.useFakeTimers()
    const { ctx } = fakeCtx()
    const broadcast = new MuxBroadcast()
    const sink = collector(broadcast)
    let count = 0
    const session = { async *control() {
      count++
      if (count === 1) throw new Error('offline')
      yield { type: 'baseline', value: { projections: { s: { asOfSeq: 5, values: { title: '恢复' } } } } }
      yield { type: 'projection', sessionId: 's', seq: 6, changes: [{ bad: true }] }
    } }
    const dispose = setupMuxSources(ctx, session as never, broadcast, new AbortController().signal)
    try {
      await vi.advanceTimersByTimeAsync(1)
      expect(count).toBe(1)
      await vi.advanceTimersByTimeAsync(250)
      expect(sink.frames).toEqual([{ type: 'session/projection', sessionId: 's', seq: 5, key: 'title', value: '恢复' }])
      dispose()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(count).toBe(2)
    } finally {
      dispose()
      await sink.stop()
      vi.useRealTimers()
    }
  })

  it('forwards the goal activation edge so a desktop pause reaches the phone live', async () => {
    // 桌面端点「暂停」只是撤授权：durable 相位不变，goal 投影帧不会来。手机上
    // 那条「暂停 → 继续」的换按钮全靠这一帧。
    const { ctx, emit, registered } = fakeCtx()
    const broadcast = new MuxBroadcast()
    const sink = collector(broadcast)
    const dispose = setupMuxSources(ctx, idleSession(), broadcast, new AbortController().signal)

    expect(registered('goal/activation-changed')).toBe(true)
    emit('goal/activation-changed', { sessionId: 's-1', goal: { id: 'g1', revision: 4, activation: 'disarmed' } })
    await sink.settle()
    expect(sink.frames).toEqual([{ type: 'goal/activation', sessionId: 's-1', activation: 'disarmed' }])

    // 形状不对/没有目标/取值未知的载荷一律不上线（老宿主没有这条事件）。
    emit('goal/activation-changed', { sessionId: 's-1' })
    emit('goal/activation-changed', { sessionId: '', goal: { activation: 'armed' } })
    emit('goal/activation-changed', { sessionId: 's-1', goal: { activation: 'unknown' } })
    emit('goal/activation-changed', null)
    await sink.settle()
    expect(sink.frames).toHaveLength(1)

    dispose()
    emit('goal/activation-changed', { sessionId: 's-1', goal: { activation: 'armed' } })
    await sink.settle()
    expect(sink.frames).toHaveLength(1)
    await sink.stop()
  })

  it('forwards host session/event frames to every subscriber, tagged with the session', async () => {
    const { ctx, emit, registered, options } = fakeCtx()
    const broadcast = new MuxBroadcast()
    const sink = collector(broadcast)
    const dispose = setupMuxSources(ctx, idleSession(), broadcast, new AbortController().signal)

    expect(registered('session/event')).toBe(true)
    // Global scope: the bus publishes from the session's own fiber, not this plugin's.
    expect(options[0]).toEqual({ name: 'session/event', options: { global: true } })

    const event = { type: 'assistant/message', seq: 7, time: 1, data: {} }
    emit('session/event', { id: 's-1' }, event)
    await sink.settle()
    expect(sink.frames).toEqual([{ type: 'session/event', sessionId: 's-1', event }])

    // Malformed bus payloads never reach the wire.
    emit('session/event', {}, event)
    emit('session/event', { id: 's-1' }, null)
    await sink.settle()
    expect(sink.frames).toHaveLength(1)

    dispose()
    emit('session/event', { id: 's-1' }, event)
    await sink.settle()
    expect(sink.frames).toHaveLength(1)
    await sink.stop()
  })

  it('baseline 只镜像 projections（0.2.x 已删掉 queue/jobs 两个通道）', async () => {
    const { ctx } = fakeCtx()
    const broadcast = new MuxBroadcast()
    const sink = collector(broadcast)
    setupMuxSources(ctx, baselineSession(), broadcast, new AbortController().signal)

    await sink.settle()
    // 宿主 0.2.x 的 `SessionControlBaseline` 只剩 `{ projections }`：queue/jobs 镜像被删了，
    // 手机端的排队/后台任务改走自己的直读通道（mobile.inbox / mobile.sessionState）。
    // 这条用例锁住这个事实：如果有人手滑把 queue/jobs 又加回来，这里会失败。
    expect(sink.frames).toEqual([
      { type: 'session/projection', sessionId: 's-1', key: 'title', value: '标题', seq: 4 },
    ])
    await sink.stop()
  })

  it('mirrors the host session-list events as mux frames', async () => {
    const { ctx, emit, registered } = fakeCtx()
    const broadcast = new MuxBroadcast()
    const sink = collector(broadcast)
    const dispose = setupMuxSources(ctx, idleSession(), broadcast, new AbortController().signal)

    // The five events the desktop client consumes (session-controller
    // client/index.ts:102-110) — the phone's roster rides the same ones.
    for (const name of ['api-session/added', 'api-session/removed', 'api-session/status', 'api-session/activity', 'api-session/error']) {
      expect(registered(name)).toBe(true)
    }

    const summary = { sessionId: 's-1', updatedAt: 5, running: false, blank: true, cwd: 'D:\\work' }
    emit('api-session/added', summary)
    emit('api-session/status', 's-1', true)
    emit('api-session/activity', 's-1', 9)
    emit('api-session/error', 's-1', 'boom')
    emit('api-session/removed', 's-1')
    await sink.settle()
    expect(sink.frames).toEqual([
      { type: 'session/added', summary },
      { type: 'session/status', sessionId: 's-1', running: true },
      { type: 'session/activity', sessionId: 's-1', updatedAt: 9 },
      { type: 'session/error', sessionId: 's-1', message: 'boom' },
      { type: 'session/removed', sessionId: 's-1' },
    ])

    // Malformed bus payloads never reach the wire.
    emit('api-session/added', null)
    emit('api-session/status', '', true)
    emit('api-session/status', 's-1', 'yes')
    emit('api-session/activity', 's-1', Number.NaN)
    emit('api-session/error', 's-1', 7)
    emit('api-session/removed', undefined)
    await sink.settle()
    expect(sink.frames).toHaveLength(5)

    dispose()
    emit('api-session/status', 's-1', true)
    await sink.settle()
    expect(sink.frames).toHaveLength(5)
    await sink.stop()
  })

  it('delivers only the frames a subscriber filter accepts', async () => {
    const broadcast = new MuxBroadcast()
    const everything = collector(broadcast)
    // 手机 SSE 的过滤形态：会话帧按会话筛，控制帧全放行。
    const filtered = collector(broadcast, frame => frame.type !== 'session/event' || frame.sessionId === 's-1')

    broadcast.emit({ type: 'session/event', sessionId: 's-1', event: { type: 'turn/start', seq: 1 } as never })
    broadcast.emit({ type: 'session/event', sessionId: 's-2', event: { type: 'turn/start', seq: 2 } as never })
    broadcast.emit({ type: 'session/jobs', sessionId: 's-2', jobs: [] })
    await everything.settle()
    await filtered.settle()

    expect(everything.frames).toHaveLength(3)
    expect(filtered.frames.map(frame => frame.type)).toEqual(['session/event', 'session/jobs'])
    await everything.stop()
    await filtered.stop()
  })

  it('degrades to control-only when the host bus is unavailable', () => {
    const ctx = { on: () => { throw new Error('no such event') } } as never
    const broadcast = new MuxBroadcast()
    expect(() => setupMuxSources(ctx, idleSession(), broadcast, new AbortController().signal)).not.toThrow()
  })

  it('caps a slow subscriber: drops data frames, keeps control frames, and explains it once', async () => {
    const broadcast = new MuxBroadcast()
    const slow = collector(broadcast)

    // One huge data frame alone exceeds the 512 KiB per-subscriber cap.
    const huge = 'x'.repeat(600 * 1024)
    broadcast.emit({
      type: 'session/event',
      sessionId: 's-1',
      event: { type: 'tool/result', seq: 5, time: 5, data: { text: huge } } as never,
    })
    // A control frame behind it must survive the overflow.
    broadcast.emit({
      type: 'approval/requested',
      sessionId: 's-1',
      approvalId: 'a-1',
      toolName: 'bash',
    })
    await slow.settle()

    expect(slow.frames.map(frame => frame.type)).toEqual(['stream/error', 'approval/requested'])
    const error = slow.frames[0] as { error?: { code?: string } }
    expect(error.error?.code).toBe('slow-consumer')
    await slow.stop()
  })

  it('keeps normal-sized data frames (the cap must not fire on a healthy stream)', async () => {
    const broadcast = new MuxBroadcast()
    const ok = collector(broadcast)
    broadcast.emit({ type: 'session/event', sessionId: 's-1', event: { type: 'turn/start', seq: 1 } as never })
    broadcast.emit({ type: 'session/event', sessionId: 's-1', event: { type: 'turn/end', seq: 2 } as never })
    await ok.settle()
    expect(ok.frames.map(frame => frame.type)).toEqual(['session/event', 'session/event'])
    await ok.stop()
  })
})
