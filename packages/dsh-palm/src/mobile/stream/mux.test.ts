/** mux: live-event client, SSE delivery + stall-driven polling fallback. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MuxClient, type EventSourceLike } from './mux.ts'
import { EventFolder, type WireEvent } from '../render/messages.ts'
import { RpcTransportError } from '../platform/rpc.ts'
import { canSkipEntryRead, noteChatSynced } from '../session/chat-sync-ledger.ts'
import type { HistoryPage } from '../api.ts'

/** The running mirror is internal to MuxClient; tests observe it directly. */
function runningOf(client: MuxClient): string[] {
  return (client as unknown as { running: { snapshot(): string[] } }).running.snapshot()
}

/** A recorded fake EventSource (delivery driven by the test). */
interface FakeSource extends EventSourceLike {
  url: string
  closed: boolean
  close: () => void
}

/** Create an EventSource factory that records every opened source. */
function makeSources(): { factory: (url: string) => EventSourceLike; sources: FakeSource[] } {
  const sources: FakeSource[] = []
  const factory = (url: string): EventSourceLike => {
    const source: FakeSource = {
      url,
      onmessage: null,
      onerror: null,
      closed: false,
      close: () => { source.closed = true },
    }
    sources.push(source)
    return source
  }
  return { factory, sources }
}

/** One history page whose events carry sequential ids. */
function pageOf(seqs: readonly number[]): HistoryPage {
  return {
    hasMore: false,
    events: seqs.map(seq => ({
      event: { type: 'user/message', seq, time: seq * 1_000, data: { text: String(seq) } },
    })),
  } as unknown as HistoryPage
}

/** The inclusive integer range [from, to]. */
function buildRange(from: number, to: number): number[] {
  const out: number[] = []
  for (let value = from; value <= to; value += 1) out.push(value)
  return out
}

/** A server-request envelope carrying one mux frame (the SSE wire shape). */
function envelopeWith(payload: unknown): string {
  return JSON.stringify({ type: 'server-request', rpcId: 'r1', method: 'events.mux', payload })
}

/** Options common to every test: tight clocks, injected data source. */
function baseOptions(pollLatest: (sessionId: string) => Promise<HistoryPage>, factory: (url: string) => EventSourceLike) {
  return { sourceFactory: factory, pollLatest, stallThresholdMs: 800, pollIntervalMs: 400 }
}

describe('MuxClient polling fallback', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  it('only retires the resolved request when approval and question overlap', () => {
    const { factory, sources } = makeSources()
    const client = new MuxClient('/', baseOptions(async () => pageOf([]), factory))
    client.start()
    const sessionId = 's1'
    const emit = (type: string, extra: object) => sources[0]?.onmessage?.({ data: envelopeWith({ type, sessionId, ...extra }) })
    emit('approval/requested', { approvalId: 'a' })
    emit('approval/requested', { approvalId: 'b' })
    emit('question/requested', { questions: [] })
    emit('approval/resolved', { approvalId: 'a' })
    emit('question/resolved', { questionRpcId: 'old' })
    expect(client.pendingSnapshot()).toEqual([{ sessionId, kind: 'approval' }, { sessionId, kind: 'question' }])
    emit('approval/resolved', { approvalId: 'b' })
    expect(client.pendingSnapshot()).toEqual([{ sessionId, kind: 'question' }])
    emit('question/resolved', { questionRpcId: 'r1' })
    expect(client.pendingSnapshot()).toEqual([])
    client.stop()
  })

  it.each(['stop', 'pause', 'switch', 'return', 'unobserve'])('ignores both events and projections from an old poll after %s', async action => {
    const { factory } = makeSources()
    const pending = Promise.withResolvers<HistoryPage>()
    const client = new MuxClient('/m/api/events.mux', baseOptions(async () => pending.promise, factory))
    const received = vi.fn()
    client.onFrame(received)
    client.start()
    client.observe('s1')
    await vi.advanceTimersByTimeAsync(1200)
    if (action === 'stop') client.stop()
    else if (action === 'pause') client.pause()
    else if (action === 'unobserve') client.observe(undefined)
    else {
      client.observe('s2')
      if (action === 'return') client.observe('s1')
    }
    pending.resolve({ ...pageOf([3]), projections: { values: { inbox: {} } } } as never)
    await vi.advanceTimersByTimeAsync(0)
    expect(received).not.toHaveBeenCalled()
    client.stop()
  })

  it.each(['ping', 'reconnect'] as const)('drops a stalled poll on %s and does not let it publish an old projection', async mode => {
    const { factory, sources } = makeSources()
    const pending = Promise.withResolvers<HistoryPage>()
    const client = new MuxClient('/', baseOptions(async () => pending.promise, factory))
    const received = vi.fn()
    client.onFrame(received)
    client.start()
    client.observe('s1')
    await vi.advanceTimersByTimeAsync(1200)
    if (mode === 'ping') sources[0]?.onmessage?.({ data: envelopeWith({ type: 'mux/ping' }) })
    else client.reconnect()
    pending.resolve({ ...pageOf([2]), projections: { asOfSeq: 2, values: { inbox: {} } } })
    await vi.advanceTimersByTimeAsync(0)
    expect(received).not.toHaveBeenCalled()
    client.stop()
  })

  it('pins a multi-page refill to its initial SDK cut, with an independent projection revision', async () => {
    const { factory } = makeSources()
    const pollLatest = vi.fn(async (_id: string, before?: number, _cut?: number): Promise<HistoryPage> => {
      if (before) return { ...pageOf([2, 3]), throughSeq: 5, source: 'events' }
      if (pollLatest.mock.calls.length === 1) return { ...pageOf([1]), throughSeq: 1, source: 'events' }
      return { ...pageOf([4, 5]), hasMore: true, source: 'events', throughSeq: 5, projections: { asOfSeq: 9, values: { inbox: {} } } }
    })
    const client = new MuxClient('/', baseOptions(pollLatest, factory))
    const received: unknown[] = []
    client.onFrame(frame => received.push(frame))
    client.start()
    client.observe('s1')
    await vi.advanceTimersByTimeAsync(1600)
    expect(pollLatest).toHaveBeenCalledWith('s1', 4, 5)
    expect(received).toContainEqual(expect.objectContaining({ type: 'session/projection', seq: 9 }))
    client.stop()
  })

  it('ignores replayed boundaries and stale same-key projections while accepting other keys and fractional chunks', () => {
    const { factory, sources } = makeSources()
    const client = new MuxClient('/', baseOptions(async () => pageOf([]), factory))
    const seen: number[] = []
    client.onFrame(frame => {
      if (frame.type === 'session/event') seen.push(frame.event.seq)
      if (frame.type === 'session/projection') seen.push(frame.seq)
    })
    client.start()
    client.observe('s1')
    const send = (payload: unknown) => sources[0]?.onmessage?.({ data: envelopeWith(payload) })
    for (const seq of [8, 8.5, 8.75, 9, 8]) send({
      type: 'session/event', sessionId: 's1', event: { type: seq === 8 ? 'turn/start' : seq === 9 ? 'turn/end' : 'assistant/chunk', seq, time: 1, data: {} },
    })
    for (const [key, seq] of [['goal', 15], ['goal', 11], ['permissions', 12]]) send({
      type: 'session/projection', sessionId: 's1', key, seq, value: {},
    })
    expect(seen).toEqual([8, 8.5, 8.75, 9, 15, 12])
    expect(client.runningSnapshot()).toEqual([])
    client.stop()
  })

  it('rejects a delayed running probe after a live turn/end or a new transport generation', async () => {
    for (const action of ['end', 'pause', 'reconnect', 'stop']) {
      const { factory, sources } = makeSources()
      const answer = Promise.withResolvers<boolean>()
      const client = new MuxClient('/', { ...baseOptions(async () => pageOf([]), factory), verifyRunning: () => answer.promise })
      client.start()
      const sync = client.syncRunningFromProbe(['old'])
      if (action === 'end') sources[0]?.onmessage?.({ data: envelopeWith({ type: 'session/event', sessionId: 'old', event: { type: 'turn/end', seq: 2, data: {} } }) })
      if (action === 'pause') client.pause()
      if (action === 'reconnect') client.reconnect()
      if (action === 'stop') client.stop()
      answer.resolve(true)
      await sync
      expect(client.runningSnapshot(), action).toEqual([])
      client.stop()
    }
  })

  it('does not emit an old projection after the real event stream recovered', async () => {
    const { factory, sources } = makeSources()
    const pending = Promise.withResolvers<HistoryPage>()
    const client = new MuxClient('/m/api/events.mux', baseOptions(async () => pending.promise, factory))
    const received = vi.fn()
    client.onFrame(received)
    client.start()
    client.observe('s1')
    await vi.advanceTimersByTimeAsync(1200)
    sources[0]?.onmessage?.({ data: envelopeWith({ type: 'session/event', sessionId: 's1', event: { type: 'user/message', seq: 4, time: 4, data: {} } }) })
    pending.resolve({ ...pageOf([3]), projections: { values: { inbox: {} } } } as never)
    await vi.advanceTimersByTimeAsync(0)
    expect(received).toHaveBeenCalledTimes(1)
    client.stop()
  })

  it('never overlaps a slow poll when repeatedly poked', async () => {
    const { factory } = makeSources()
    const pending = Promise.withResolvers<HistoryPage>()
    const poll = vi.fn(async () => pending.promise)
    const client = new MuxClient('/m/api/events.mux', baseOptions(poll, factory))
    client.start()
    client.observe('s1')
    await vi.advanceTimersByTimeAsync(1200)
    client.poke()
    await vi.advanceTimersByTimeAsync(800)
    expect(poll).toHaveBeenCalledTimes(1)
    pending.resolve(pageOf([]))
    await vi.advanceTimersByTimeAsync(0)
    client.stop()
  })

  it('invalidates the trusted page across unobserved periods and lost transports', () => {
    const { factory, sources } = makeSources()
    const client = new MuxClient('/m/api/events.mux', baseOptions(async () => pageOf([]), factory))
    client.start()
    client.observe('s1')
    noteChatSynced('s1')
    client.observe('s2')
    expect(canSkipEntryRead('s1')).toBe(false)
    noteChatSynced('s2')
    sources[0]?.onerror?.({})
    expect(canSkipEntryRead('s2')).toBe(false)
    noteChatSynced('s2')
    client.pause()
    expect(canSkipEntryRead('s2')).toBe(false)
    client.stop()
  })

  it('resumes a gap larger than ten pages without ever advancing the consumer past missing rows', async () => {
    const { factory } = makeSources()
    let first = true
    const poll = async (_id: string, before?: number): Promise<HistoryPage> => {
      if (first) { first = false; return pageOf([1]) }
      return pageOf([(before ?? 24) - 1])
    }
    const client = new MuxClient('/m/api/events.mux', baseOptions(poll, factory))
    const seqs: number[] = []
    client.onFrame(frame => {
      if (frame.type === 'session/event') seqs.push(frame.event.seq as number)
    })
    client.start()
    client.observe('s1')
    await vi.advanceTimersByTimeAsync(4800)
    expect(seqs).toEqual(buildRange(1, 23))
    client.stop()
  })

  it('does not poll while the SSE channel is fresh', async () => {
    const { factory } = makeSources()
    const pollLatest = vi.fn(async (_sessionId: string) => pageOf([0]))
    const client = new MuxClient('/m/api/events.mux', baseOptions(pollLatest, factory))
    const frames: unknown[] = []
    client.onFrame(frame => { frames.push(frame) })
    client.start()
    client.observe('s1')
    await vi.advanceTimersByTimeAsync(400) // well under the stall threshold
    expect(pollLatest).not.toHaveBeenCalled()
    expect(frames).toHaveLength(0)
    client.stop()
  })

  it('carries the inbox projection on the polling fallback (the queue follows the chat)', async () => {
    // 手机上的 SSE 被隧道掐断后，对话内容靠这条轮询续命。队列如果另开一条请求，
    // 就多出一个会静默失败的独立通道 —— 卡片停在旧值、点删除也删不掉，
    // 而桌面端一切正常，根源就在这里。
    const { factory } = makeSources()
    const inbox = { 'next-turn': [{ id: 'q1', role: 'user', content: [{ type: 'text', text: '排队中' }] }] }
    const pollLatest = vi.fn(async (_sessionId: string) => ({
      events: [],
      hasMore: false,
      projections: { asOfSeq: 0, values: { inbox } },
    }) as unknown as HistoryPage)
    const client = new MuxClient('/m/api/events.mux', baseOptions(pollLatest, factory))
    const frames: Array<Record<string, unknown>> = []
    client.onFrame(frame => { frames.push(frame as unknown as Record<string, unknown>) })
    client.start()
    client.observe('s1')
    await vi.advanceTimersByTimeAsync(1200)
    const projection = frames.find(frame => frame['type'] === 'session/projection' && frame['key'] === 'inbox')
    expect(projection?.['value']).toEqual(inbox)
    client.stop()
  })

  it('a keep-alive frame refreshes liveness without reaching subscribers', async () => {
    // The host used to send its keep-alive as an SSE comment, which the
    // EventSource spec discards before any page sees it. The client's liveness
    // clock therefore only ever moved on real events, so an idle stream tripped
    // the stall window and fell back to polling — and the next turn/start then
    // waited for a poll instead of arriving on the wire.
    const { factory, sources } = makeSources()
    const pollLatest = vi.fn(async (_sessionId: string) => pageOf([0]))
    const client = new MuxClient('/m/api/events.mux', baseOptions(pollLatest, factory))
    const frames: unknown[] = []
    client.onFrame(frame => { frames.push(frame) })
    client.start()
    client.observe('s1')
    const source = sources[0]

    // Keep a keep-alive arriving well inside the 800 ms stall window, and step
    // past the point where silence alone would have started polling.
    for (let beat = 0; beat < 6; beat += 1) {
      await vi.advanceTimersByTimeAsync(400)
      source?.onmessage?.({ data: envelopeWith({ type: 'mux/ping' }) })
    }

    expect(pollLatest).not.toHaveBeenCalled()
    // A keep-alive carries no state, so nothing is forwarded upstream.
    expect(frames).toHaveLength(0)
    client.stop()
  })

  it('starts polling after silence and emits appended events as session/event frames', async () => {
    const { factory } = makeSources()
    const pages = [pageOf([0]), pageOf([0, 1])]
    const pollLatest = vi.fn(async (_sessionId: string) => pages.shift() ?? pageOf([]))
    const client = new MuxClient('/m/api/events.mux', baseOptions(pollLatest, factory))
    const frames: Array<{ type: string; sessionId: string; event?: { seq: number } }> = []
    client.onFrame(frame => { frames.push(frame as never) })
    client.start()
    client.observe('s1')

    // Nothing live within a poll interval until the stall window passes.
    await vi.advanceTimersByTimeAsync(400)
    expect(pollLatest).not.toHaveBeenCalled()

    // The single tick (400 ms) crosses the 800 ms stall threshold at 1200 ms:
    // the same tick then runs the first poll and emits seq 0.
    await vi.advanceTimersByTimeAsync(800) // 1200ms total -> first stall crossing tick
    expect(pollLatest).toHaveBeenCalledWith('s1')
    expect(frames).toHaveLength(1)
    expect(frames[0]).toMatchObject({ type: 'session/event', sessionId: 's1' })
    expect(frames[0]?.event).toMatchObject({ seq: 0 })

    // The next poll emits only the appended event (seq 1), not seq 0 again.
    await vi.advanceTimersByTimeAsync(400)
    expect(frames).toHaveLength(2)
    expect(frames[1]?.event).toMatchObject({ seq: 1 })
    client.stop()
  })

  it('sorts an out-of-order history page before advancing the watermark', async () => {
    const { factory } = makeSources()
    const pollLatest = vi.fn(async (_sessionId: string) => pageOf([2, 1, 3]))
    const client = new MuxClient('/m/api/events.mux', baseOptions(pollLatest, factory))
    const seqs: number[] = []
    client.onFrame((frame) => {
      if (frame.type === 'session/event' && typeof frame.event.seq === 'number') seqs.push(frame.event.seq)
    })
    client.start()
    client.observe('s1')

    await vi.advanceTimersByTimeAsync(1200)
    expect(seqs).toEqual([1, 2, 3])
    client.stop()
  })

  it('emits a multi-page gap refill strictly ascending across pages', async () => {
    const { factory } = makeSources()
    // First poll plants the watermark at 100; the second poll finds a gap
    // wider than one page, so the chain pulls the tail page (151..200) then
    // the older refill page (101..150). The tail page arrives first — the
    // emitted order must still come out ascending overall, or the fold
    // consumer's per-batch watermark would read the refill as replays and
    // drop the whole 101..150 range forever.
    const pages = [pageOf([100]), pageOf(buildRange(151, 200)), pageOf(buildRange(101, 150))]
    const pollLatest = vi.fn(async (_sessionId: string) => pages.shift() ?? pageOf([]))
    const client = new MuxClient('/m/api/events.mux', baseOptions(pollLatest, factory))
    const seqs: number[] = []
    client.onFrame((frame) => {
      if (frame.type === 'session/event' && typeof frame.event.seq === 'number') seqs.push(frame.event.seq)
    })
    client.start()
    client.observe('s1')

    // First poll: no watermark yet -> tail page only, watermark = 100.
    await vi.advanceTimersByTimeAsync(1200)
    expect(seqs).toEqual([100])

    // Second poll: the two-page gap refill arrives in one strictly
    // ascending run — the refill page before the tail page.
    await vi.advanceTimersByTimeAsync(400)
    expect(seqs).toEqual([100, ...buildRange(101, 200)])
    client.stop()
  })

  it('a gap refill loses no rows to the fold consumer (per-frame fold, ChatView path)', async () => {
    const { factory } = makeSources()
    const pages = [pageOf([100]), pageOf(buildRange(151, 200)), pageOf(buildRange(101, 150))]
    const pollLatest = vi.fn(async (_sessionId: string) => pages.shift() ?? pageOf([]))
    const client = new MuxClient('/m/api/events.mux', baseOptions(pollLatest, factory))
    const folder = new EventFolder()
    client.onFrame((frame) => {
      if (frame.type === 'session/event') {
        // ChatView folds each delivered frame on its own: the fold's
        // watermark is re-snapshotted per call, so any out-of-order emit
        // would permanently discard the rows that arrive late.
        folder.fold([frame.event as unknown as WireEvent])
      }
    })
    client.start()
    client.observe('s1')

    await vi.advanceTimersByTimeAsync(1200) // watermark = 100
    await vi.advanceTimersByTimeAsync(400) // gap refill chain emitted

    const folded = folder.snapshot().map(message => message.seq)
    expect(folded).toEqual(buildRange(100, 200))
    client.stop()
  })

  it('keeps the watermark so a repeated page never re-emits old events', async () => {
    const { factory } = makeSources()
    // Two calls return the same page: the second must emit nothing.
    const pollLatest = vi.fn(async (_sessionId: string) => pageOf([0, 1, 2]))
    const client = new MuxClient('/m/api/events.mux', baseOptions(pollLatest, factory))
    const frames: Array<{ type: string; event?: { seq: number } }> = []
    client.onFrame(frame => { frames.push(frame as never) })
    client.start()
    client.observe('s1')

    await vi.advanceTimersByTimeAsync(1200) // first poll -> 3 events
    expect(frames).toHaveLength(3)

    await vi.advanceTimersByTimeAsync(400) // second poll -> same page, nothing new
    expect(frames).toHaveLength(3)
    client.stop()
  })

  it('stops polling when observe is cleared and keeps it stopped', async () => {
    const { factory } = makeSources()
    const pollLatest = vi.fn(async (_sessionId: string) => pageOf([0]))
    const client = new MuxClient('/m/api/events.mux', baseOptions(pollLatest, factory))
    client.start()
    client.observe('s1')

    await vi.advanceTimersByTimeAsync(1200)
    expect(pollLatest).toHaveBeenCalled()

    client.observe(undefined)
    const callsAfterClear = pollLatest.mock.calls.length
    await vi.advanceTimersByTimeAsync(2000)
    expect(pollLatest.mock.calls.length).toBe(callsAfterClear)
    client.stop()
  })

  it('stops polling on stop(), closing any live source', async () => {
    const { factory, sources } = makeSources()
    const pollLatest = vi.fn(async (_sessionId: string) => pageOf([0]))
    const client = new MuxClient('/m/api/events.mux', baseOptions(pollLatest, factory))
    client.start()
    client.observe('s1')

    await vi.advanceTimersByTimeAsync(1200)
    expect(pollLatest).toHaveBeenCalled()

    client.stop()
    const callsAfterStop = pollLatest.mock.calls.length
    await vi.advanceTimersByTimeAsync(2000)
    expect(pollLatest.mock.calls.length).toBe(callsAfterStop)
    expect(sources[0]?.closed).toBe(true)
  })

  it('returns to SSE when a frame arrives, dropping the fallback poller', async () => {
    const { factory, sources } = makeSources()
    const pollLatest = vi.fn(async (_sessionId: string) => pageOf([0]))
    const client = new MuxClient('/m/api/events.mux', baseOptions(pollLatest, factory))
    const frames: unknown[] = []
    client.onFrame(frame => { frames.push(frame) })
    client.start()
    client.observe('s1')

    // Stall into polling.
    await vi.advanceTimersByTimeAsync(1200)
    expect(pollLatest).toHaveBeenCalledTimes(1)

    // A live mux frame proves SSE delivers again -> fallback stops.
    sources[0]?.onmessage?.({ data: envelopeWith({ type: 'session/subscribed', sessionId: 's1', lastSeq: 4 }) })

    await vi.advanceTimersByTimeAsync(2000)
    expect(pollLatest.mock.calls.length).toBe(1) // polling stopped after the live frame
    const live = frames.filter(frame => (frame as { type?: string })?.type === 'session/subscribed')
    expect(live).toHaveLength(1)
    expect(live[0]).toMatchObject({ type: 'session/subscribed', sessionId: 's1' })
    client.stop()
  })

  it('recovers when a previously-live SSE stream becomes silently stalled', async () => {
    const { factory, sources } = makeSources()
    const pollLatest = vi.fn(async (_sessionId: string) => pageOf([5]))
    const client = new MuxClient('/m/api/events.mux', baseOptions(pollLatest, factory))
    const frames: Array<{ type: string; event?: { seq: number } }> = []
    client.onFrame(frame => { frames.push(frame as never) })
    client.start()
    client.observe('s1')

    sources[0]?.onmessage?.({ data: envelopeWith({ type: 'session/subscribed', sessionId: 's1', lastSeq: 4 }) })
    await vi.advanceTimersByTimeAsync(2400)
    expect(pollLatest).not.toHaveBeenCalled()

    // A once-live stream gets three stall windows; the next scheduler tick
    // crosses that boundary and starts the ordinary-HTTP recovery path.
    await vi.advanceTimersByTimeAsync(400)
    expect(pollLatest).toHaveBeenCalledTimes(1)
    expect(frames.at(-1)?.event).toMatchObject({ seq: 5 })
    client.stop()
  })

  it('backs empty polls off and resets to the base cadence after progress', async () => {
    const { factory } = makeSources()
    const pages = [pageOf([]), pageOf([1]), pageOf([1, 2])]
    const pollLatest = vi.fn(async (_sessionId: string) => pages.shift() ?? pageOf([]))
    const client = new MuxClient('/m/api/events.mux', baseOptions(pollLatest, factory))
    client.start()
    client.observe('s1')

    await vi.advanceTimersByTimeAsync(1200)
    expect(pollLatest).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(400)
    expect(pollLatest).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(400)
    expect(pollLatest).toHaveBeenCalledTimes(2)

    // The productive second poll resets the next delay from 800 ms to 400 ms.
    await vi.advanceTimersByTimeAsync(400)
    expect(pollLatest).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(400)
    expect(pollLatest).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(400)
    expect(pollLatest).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(400)
    expect(pollLatest).toHaveBeenCalledTimes(5)
    client.stop()
  })

  it('drives the whole lifecycle on a single scheduler tick (one interval)', async () => {
    const { factory } = makeSources()
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    try {
      const pages = [pageOf([0]), pageOf([0, 1])]
      const pollLatest = vi.fn(async (_sessionId: string) => pages.shift() ?? pageOf([]))
      const client = new MuxClient('/m/api/events.mux', {
        sourceFactory: factory,
        pollLatest,
        stallThresholdMs: 1500,
        pollIntervalMs: 2000,
      })
      client.start()
      client.observe('s1')

      // Exactly one interval is ever created: the single tick scheduler.
      expect(setIntervalSpy).toHaveBeenCalledTimes(1)

      // The tick fires below the stall threshold without polling.
      await vi.advanceTimersByTimeAsync(1000)
      expect(pollLatest).not.toHaveBeenCalled()

      // The same interval arms the fallback once silence passes the threshold
      // (tick at 2000 crosses 1500) and runs the first poll immediately.
      await vi.advanceTimersByTimeAsync(1100) // 2100ms total
      expect(pollLatest).toHaveBeenCalledTimes(1)
      expect(setIntervalSpy).toHaveBeenCalledTimes(1) // still one timer

      // Subsequent polls ride the same tick at the poll cadence (2000 ms).
      await vi.advanceTimersByTimeAsync(2000)
      expect(pollLatest).toHaveBeenCalledTimes(2)
      client.stop()
    } finally {
      setIntervalSpy.mockRestore()
    }
  })

  it('drops the scheduler tick when nothing is observed (a hidden page schedules nothing)', async () => {
    const { factory } = makeSources()
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    try {
      const client = new MuxClient('/m/api/events.mux', { sourceFactory: factory, pollLatest: vi.fn() })
      client.start()
      client.observe('s1')
      expect(setIntervalSpy).toHaveBeenCalledTimes(1)

      // No observed session and no polling: the 1 s tick would only wake a
      // backgrounded phone to do nothing, so it is torn down.
      client.observe(undefined)
      setIntervalSpy.mockClear()
      await vi.advanceTimersByTimeAsync(3000)
      expect(setIntervalSpy).not.toHaveBeenCalled()

      // Returning to the foreground restarts it (resync is the resume path).
      client.resync()
      expect(setIntervalSpy).toHaveBeenCalledTimes(1)
      client.stop()
    } finally {
      setIntervalSpy.mockRestore()
    }
  })

  it('paces polls on the tick only after the stall phase ends', async () => {
    const { factory } = makeSources()
    const pages = [pageOf([0]), pageOf([0, 1]), pageOf([0, 1, 2]), pageOf([0, 1, 2, 3])]
    const pollLatest = vi.fn(async (_sessionId: string) => pages.shift() ?? pageOf([]))
    const client = new MuxClient('/m/api/events.mux', {
      sourceFactory: factory,
      pollLatest,
      stallThresholdMs: 800,
      pollIntervalMs: 400,
    })
    client.start()
    client.observe('s1')

    // At 1200 ms the stall threshold is crossed on this single 400 ms tick.
    await vi.advanceTimersByTimeAsync(1200)
    expect(pollLatest).toHaveBeenCalledTimes(1)

    // Each subsequent 400 ms tick is a poll, matching the poll cadence.
    await vi.advanceTimersByTimeAsync(400)
    await vi.advanceTimersByTimeAsync(400)
    await vi.advanceTimersByTimeAsync(400)
    expect(pollLatest).toHaveBeenCalledTimes(4)
    client.stop()
  })

  it('observe() already in the stall window starts the single-tick poller immediately', async () => {
    const { factory } = makeSources()
    const pollLatest = vi.fn(async (_sessionId: string) => pageOf([0]))
    const client = new MuxClient('/m/api/events.mux', baseOptions(pollLatest, factory))
    client.start()
    // Advance well past the stall threshold while nothing is observed.
    await vi.advanceTimersByTimeAsync(2000)
    expect(pollLatest).not.toHaveBeenCalled()

    // Observing a session now is already in the stall window: poll right away.
    client.observe('s1')
    expect(pollLatest).toHaveBeenCalledTimes(1)
    client.stop()
  })

  it('a session switch resets the backoff: the new session polls right away', async () => {
    const { factory } = makeSources()
    const pollLatest = vi.fn(async (_sessionId: string) => pageOf([]))
    const client = new MuxClient('/m/api/events.mux', baseOptions(pollLatest, factory))
    client.start()
    client.observe('s1')
    // Empty polls back off: by the second poll the delay has grown past the
    // base cadence (interval doubling), so polls are spaced far apart.
    await vi.advanceTimersByTimeAsync(3000)
    const pollsBeforeSwitch = pollLatest.mock.calls.length
    expect(pollsBeforeSwitch).toBeGreaterThanOrEqual(2)

    // Switching to a different session drops the old session's stall: the
    // next scheduler tick (400 ms) must fire the poller again immediately
    // (fresh pollDelay, nextPollAt=0).
    client.observe('s2')
    await vi.advanceTimersByTimeAsync(450)
    expect(pollLatest.mock.calls.length).toBeGreaterThan(pollsBeforeSwitch)
    expect(pollLatest.mock.calls[pollLatest.mock.calls.length - 1]?.[0]).toBe('s2')
    client.stop()
  })

  it('poke() drops the backoff so the fallback polls immediately', async () => {
    const { factory } = makeSources()
    const pollLatest = vi.fn(async (_sessionId: string) => pageOf([]))
    const client = new MuxClient('/m/api/events.mux', baseOptions(pollLatest, factory))
    client.start()
    client.observe('s1')
    await vi.advanceTimersByTimeAsync(3000)
    const pollsBefore = pollLatest.mock.calls.length
    expect(pollsBefore).toBeGreaterThanOrEqual(2)

    // A user action (prompt sent) pokes: the next scheduler tick fires the
    // poll instead of waiting out the backoff window.
    client.poke()
    await vi.advanceTimersByTimeAsync(450)
    expect(pollLatest.mock.calls.length).toBeGreaterThan(pollsBefore)
    client.stop()
  })

  it('stops polling and notifies onUnpaired when a poll hits a terminal 403 (unpaired)', async () => {
    const { factory, sources } = makeSources()
    const onUnpaired = vi.fn()
    const pollLatest = vi.fn(async (_sessionId: string) => {
      throw new RpcTransportError('HTTP 403')
    })
    const client = new MuxClient('/m/api/events.mux', {
      sourceFactory: factory,
      pollLatest,
      stallThresholdMs: 800,
      pollIntervalMs: 400,
      onUnpaired,
    })
    client.start()
    client.observe('s1')

    // Stall into polling; the first poll throws 403 (device revoked/stopped).
    await vi.advanceTimersByTimeAsync(1200)
    expect(pollLatest).toHaveBeenCalledTimes(1)
    expect(onUnpaired).toHaveBeenCalledTimes(1)

    // The client stopped itself: no further polls, and the source is closed —
    // no zombie polling into a 60 s backoff after revoke/stop.
    const callsAfter = pollLatest.mock.calls.length
    await vi.advanceTimersByTimeAsync(2000)
    expect(pollLatest.mock.calls.length).toBe(callsAfter)
    expect(sources[0]?.closed).toBe(true)
    client.stop()
  })

  it('treats a 401 as terminal too (unpaired), stopping the poller', async () => {
    const { factory, sources } = makeSources()
    const onUnpaired = vi.fn()
    const pollLatest = vi.fn(async (_sessionId: string) => {
      throw new RpcTransportError('HTTP 401')
    })
    const client = new MuxClient('/m/api/events.mux', {
      sourceFactory: factory,
      pollLatest,
      stallThresholdMs: 800,
      pollIntervalMs: 400,
      onUnpaired,
    })
    client.start()
    client.observe('s1')

    await vi.advanceTimersByTimeAsync(1200)
    expect(onUnpaired).toHaveBeenCalledTimes(1)
    const callsAfter = pollLatest.mock.calls.length
    await vi.advanceTimersByTimeAsync(2000)
    expect(pollLatest.mock.calls.length).toBe(callsAfter)
    expect(sources[0]?.closed).toBe(true)
    client.stop()
  })

  it('keeps polling (backoff) on a transient error, not a terminal one', async () => {
    const { factory } = makeSources()
    const onUnpaired = vi.fn()
    const pollLatest = vi.fn(async (_sessionId: string) => {
      throw new RpcTransportError('HTTP 503')
    })
    const client = new MuxClient('/m/api/events.mux', {
      sourceFactory: factory,
      pollLatest,
      stallThresholdMs: 800,
      pollIntervalMs: 400,
      onUnpaired,
    })
    client.start()
    client.observe('s1')

    // A 503 is transient: the poller stays alive (backing off) and the UI is
    // NOT told the device is unpaired.
    await vi.advanceTimersByTimeAsync(1200)
    expect(pollLatest).toHaveBeenCalledTimes(1)
    expect(onUnpaired).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2000)
    expect(pollLatest.mock.calls.length).toBeGreaterThan(1)
    client.stop()
  })
})

describe('MuxClient background-task cache', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  /** A one-line JobView as the session/jobs payload. */
  function jobsPayload(jobs: unknown[]): unknown {
    return { type: 'session/jobs', sessionId: 's1', jobs }
  }

  it('retains a session/jobs frame even when delivered with no listeners mounted', () => {
    const { factory, sources } = makeSources()
    const client = new MuxClient('/m/api/events.mux', baseOptions(async () => pageOf([]), factory))
    client.start()
    // The jobs baseline arrives at app boot — before any chat view subscribes.
    sources[0]?.onmessage?.({
      data: envelopeWith(jobsPayload([{ id: 'pwsh-1', kind: 'pwsh', label: 'sleep 120', status: 'running', startedAt: 5 }])),
    })
    expect(client.cachedJobsFor('s1')?.map(job => job.id)).toEqual(['pwsh-1'])
    expect(client.cachedJobsFor('other')).toBeUndefined()
    client.stop()
  })

  it('retains a session/queue frame and replays it via cachedQueueFor', () => {
    const { factory, sources } = makeSources()
    const client = new MuxClient('/m/api/events.mux', baseOptions(async () => pageOf([]), factory))
    client.start()
    // The queue baseline arrives at boot, before any chat view subscribes.
    sources[0]?.onmessage?.({
      data: envelopeWith({
        type: 'session/queue',
        sessionId: 's1',
        items: [{ id: 'q1', placement: 'queued', message: { id: 'm1', role: 'user', content: [{ type: 'text', text: '排队消息' }], source: { kind: 'user' } } }],
      }),
    })
    expect(client.cachedQueueFor('s1')).toEqual([{ id: 'q1', placement: 'queued', text: '排队消息', editable: true }])
    expect(client.cachedQueueFor('other')).toBeUndefined()
    client.stop()
  })

  it('drops the queue and jobs mirrors on session/subscribed (new mux generation)', () => {
    const { factory, sources } = makeSources()
    const client = new MuxClient('/m/api/events.mux', baseOptions(async () => pageOf([]), factory))
    client.start()
    // Snapshots from the previous generation (a reconnect opened a new stream;
    // the host re-subscribes every session and re-pushes baselines only when
    // non-empty — retained rows would otherwise survive as phantoms).
    sources[0]?.onmessage?.({
      data: envelopeWith({
        type: 'session/queue',
        sessionId: 's1',
        items: [{ id: 'q1', placement: 'queued', message: { id: 'm1', role: 'user', content: [{ type: 'text', text: '排队消息' }], source: { kind: 'user' } } }],
      }),
    })
    sources[0]?.onmessage?.({
      data: envelopeWith(jobsPayload([{ id: 'pwsh-1', kind: 'pwsh', label: 'build', status: 'running', startedAt: 5 }])),
    })
    expect(client.cachedQueueFor('s1')).toHaveLength(1)
    expect(client.cachedJobsFor('s1')?.map(job => job.id)).toEqual(['pwsh-1'])
    // The generation boundary: both mirrors reset, so an omitted (empty)
    // baseline reads as "none" instead of replaying stale work.
    sources[0]?.onmessage?.({
      data: envelopeWith({ type: 'session/subscribed', sessionId: 's1', lastSeq: 40 }),
    })
    expect(client.cachedQueueFor('s1')).toBeUndefined()
    expect(client.cachedJobsFor('s1')).toBeUndefined()
    // A non-empty queue baseline in the SAME generation repopulates it.
    sources[0]?.onmessage?.({
      data: envelopeWith({
        type: 'session/queue',
        sessionId: 's1',
        items: [{ id: 'q2', placement: 'queued', message: { id: 'm2', role: 'user', content: [{ type: 'text', text: '重新排队' }], source: { kind: 'user' } } }],
      }),
    })
    expect(client.cachedQueueFor('s1')).toEqual([{ id: 'q2', placement: 'queued', text: '重新排队', editable: true }])
    client.stop()
  })

  it('lets a freshly mounted view replay the last known tasks via cachedJobsFor', () => {
    const { factory, sources } = makeSources()
    const client = new MuxClient('/m/api/events.mux', baseOptions(async () => pageOf([]), factory))
    client.start()
    sources[0]?.onmessage?.({
      data: envelopeWith(jobsPayload([{ id: 'pwsh-1', kind: 'pwsh', label: 'build', status: 'completed', startedAt: 5, finishedAt: 9 }])),
    })
    // A newer live push supersedes the cached snapshot.
    sources[0]?.onmessage?.({
      data: envelopeWith(jobsPayload([])),
    })
    expect(client.cachedJobsFor('s1')).toEqual([])
    client.stop()
  })

  it('keeps the cache bounded to MAX_CACHED_JOBS_SESSION sessions', () => {
    const { factory, sources } = makeSources()
    const client = new MuxClient('/m/api/events.mux', baseOptions(async () => pageOf([]), factory))
    client.start()
    for (let index = 0; index < 70; index += 1) {
      const payload = { type: 'session/jobs', sessionId: `s${index}`, jobs: [] }
      sources[0]?.onmessage?.({ data: envelopeWith(payload) })
    }
    // The oldest 6 (s0..s5) were evicted once the cap was reached.
    expect(client.cachedJobsFor('s69')).toEqual([])
    expect(client.cachedJobsFor('s60')).toEqual([])
    expect(client.cachedJobsFor('s5')).toBeUndefined()
    expect(client.cachedJobsFor('s0')).toBeUndefined()
    client.stop()
  })

  it('retains every session snapshot for later replay (run overview)', () => {
    const { factory, sources } = makeSources()
    const client = new MuxClient('/m/api/events.mux', baseOptions(async () => pageOf([]), factory))
    client.start()
    sources[0]?.onmessage?.({
      data: envelopeWith({ type: 'session/jobs', sessionId: 's1', jobs: [{ id: 'a', kind: 'subagent', label: '审查', status: 'running', startedAt: 5 }] }),
    })
    sources[0]?.onmessage?.({
      data: envelopeWith({ type: 'session/jobs', sessionId: 's2', jobs: [{ id: 'b', kind: 'bash', label: 'build', status: 'completed', startedAt: 1, finishedAt: 3 }] }),
    })
    expect(client.cachedJobsFor('s1')).toHaveLength(1)
    expect(client.cachedJobsFor('s2')).toHaveLength(1)
    expect(client.liveJobCount()).toBe(1)
    client.stop()
  })

  it('counts only in-flight jobs across sessions for the live badge', () => {
    const { factory, sources } = makeSources()
    const client = new MuxClient('/m/api/events.mux', baseOptions(async () => pageOf([]), factory))
    client.start()
    sources[0]?.onmessage?.({
      data: envelopeWith({ type: 'session/jobs', sessionId: 's1', jobs: [
        { id: 'a', kind: 'subagent', label: '跑测试', status: 'running', startedAt: 5 },
        { id: 'b', kind: 'bash', label: 'build', status: 'stopping', startedAt: 5 },
        { id: 'c', kind: 'bash', label: 'done', status: 'completed', startedAt: 5, finishedAt: 7 },
      ] }),
    })
    sources[0]?.onmessage?.({
      data: envelopeWith({ type: 'session/jobs', sessionId: 's2', jobs: [{ id: 'd', kind: 'pwsh', label: 'x', status: 'failed', startedAt: 5, finishedAt: 6 }] }),
    })
    expect(client.liveJobCount()).toBe(2)
    // A jobs frame with an empty set resets that session's count contribution.
    sources[0]?.onmessage?.({
      data: envelopeWith({ type: 'session/jobs', sessionId: 's1', jobs: [] }),
    })
    expect(client.liveJobCount()).toBe(0)
    client.stop()
  })

  it('tracks running sessions from turn/start and turn/end events', () => {
    const { factory, sources } = makeSources()
    const client = new MuxClient('/m/api/events.mux', baseOptions(async () => pageOf([]), factory))
    client.start()
    // A turn opens: the run-overview seeds its running set from this snapshot
    // even when the overview page mounts much later (its start frame is gone).
    sources[0]?.onmessage?.({
      data: envelopeWith({ type: 'session/event', sessionId: 's1', event: { type: 'turn/start', seq: 10, time: 10, data: { turn: 1 } } }),
    })
    expect(runningOf(client)).toEqual(['s1'])
    // turn/end closes it again.
    sources[0]?.onmessage?.({
      data: envelopeWith({ type: 'session/event', sessionId: 's1', event: { type: 'turn/end', seq: 20, time: 20, data: { turn: 1, reason: { kind: 'completed' } } } }),
    })
    expect(runningOf(client)).toEqual([])
    client.stop()
  })

  it('keeps a running session visible across session/subscribed (generation reset)', () => {
    const { factory, sources } = makeSources()
    const client = new MuxClient('/m/api/events.mux', baseOptions(async () => pageOf([]), factory))
    client.start()
    sources[0]?.onmessage?.({
      data: envelopeWith({ type: 'session/event', sessionId: 's1', event: { type: 'turn/start', seq: 10, time: 10, data: { turn: 1 } } }),
    })
    // A reconnect re-subscribes every session; jobs/queue mirrors reset (their
    // baselines re-push), but the turn is still open — running must survive,
    // or the overview loses a mid-turn session until its next turn boundary.
    sources[0]?.onmessage?.({
      data: envelopeWith({ type: 'session/subscribed', sessionId: 's1', lastSeq: 15 }),
    })
    expect(runningOf(client)).toEqual(['s1'])
    client.stop()
  })
})

describe('MuxClient foreground resync', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  /** A clock the test moves by hand, so background silence never runs timers. */
  function clockedOptions(pollLatest: (sessionId: string) => Promise<HistoryPage>, factory: (url: string) => EventSourceLike) {
    const state = { now: 0 }
    return {
      state,
      options: { ...baseOptions(pollLatest, factory), now: () => state.now },
    }
  }

  it('rebuilds a silent stream and replays the gap when the page returns', async () => {
    const { factory, sources } = makeSources()
    const pollLatest = vi.fn(async (_sessionId: string) => pageOf([]))
    const { state, options } = clockedOptions(pollLatest, factory)
    const client = new MuxClient('/m/api/events.mux', options)
    client.start()
    client.observe('s1')
    expect(sources).toHaveLength(1)

    // Frozen page: no frames arrive and no timer runs, only wall time passes.
    state.now = 5_000
    client.resync()

    // The stale socket is replaced and the history fallback patches the gap
    // immediately instead of waiting out the live-stream grace period.
    expect(sources).toHaveLength(2)
    expect(sources[0]?.closed).toBe(true)
    expect(pollLatest).toHaveBeenCalledWith('s1')
    client.stop()
  })

  it('keeps a stream that was still delivering and only clears the backoff', async () => {
    const { factory, sources } = makeSources()
    const pollLatest = vi.fn(async (_sessionId: string) => pageOf([]))
    const { state, options } = clockedOptions(pollLatest, factory)
    const client = new MuxClient('/m/api/events.mux', options)
    client.start()
    client.observe('s1')
    sources[0]?.onmessage?.({ data: envelopeWith({ type: 'session/subscribed', sessionId: 's1', lastSeq: 3 }) })

    // A short switch away: the last frame is still inside the stall window.
    state.now = 300
    client.resync()

    expect(sources).toHaveLength(1)
    expect(sources[0]?.closed).toBe(false)
    expect(pollLatest).not.toHaveBeenCalled()
    client.stop()
  })
})

/**
 * A hidden page keeps exactly one live stream — the notify channel — and the
 * host already stops pushing once the observation is handed back. The
 * transport must follow the screen out: an idle socket still keeps the radio
 * up, and a 1 s tick wakes a frozen tab for nothing.
 */
describe('MuxClient background pause', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  it('releases the socket and arms nothing while the page is hidden', () => {
    const { factory, sources } = makeSources()
    const pollLatest = vi.fn(async (_sessionId: string) => pageOf([]))
    const client = new MuxClient('/m/api/events.mux', baseOptions(pollLatest, factory))
    client.start()
    client.observe('s1')
    expect(sources).toHaveLength(1)

    client.pause()

    expect(sources[0]?.closed).toBe(true)
    vi.advanceTimersByTime(10_000)
    expect(pollLatest).not.toHaveBeenCalled()

    // A route change while hidden must not re-arm the tick or the polls.
    client.observe('s2')
    vi.advanceTimersByTime(10_000)
    expect(pollLatest).not.toHaveBeenCalled()
    expect(sources).toHaveLength(1)
    client.stop()
  })

  it('rebuilds the socket on the way back, even after a pause too short to look stalled', () => {
    const { factory, sources } = makeSources()
    const pollLatest = vi.fn(async (_sessionId: string) => pageOf([]))
    const client = new MuxClient('/m/api/events.mux', baseOptions(pollLatest, factory))
    client.start()
    client.observe('s1')
    client.pause()

    // Straight back: no wall time passed, so silence alone says nothing — the
    // released transport is what must be rebuilt.
    client.resync()

    expect(sources).toHaveLength(2)
    expect(sources[0]?.closed).toBe(true)
    expect(sources[1]?.closed).toBe(false)
    // Observing again re-arms the patch path for the same session.
    expect(pollLatest).toHaveBeenCalledWith('s1')
    client.stop()
  })

  it('is idempotent, and a stopped client never reopens', () => {
    const { factory, sources } = makeSources()
    const client = new MuxClient('/m/api/events.mux', baseOptions(async () => pageOf([]), factory))
    client.start()
    client.pause()
    client.pause()
    expect(sources).toHaveLength(1)

    client.stop()
    client.resync()
    expect(sources).toHaveLength(1)
    expect(sources[0]?.closed).toBe(true)
  })
})

describe('MuxClient running mirror', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  it('corrects a missed turn/end on the next host probe', async () => {
    // 断线期间漏掉的 turn/end 帧不会重放：镜像必须靠周期探针收敛，
    // 否则绿点会一直挂着「运行中」。
    const { factory, sources } = makeSources()
    const probe = vi.fn(async () => [] as string[])
    const mux = new MuxClient(undefined, {
      ...baseOptions(async () => pageOf([]), factory),
      now: () => 0,
      runningProbe: probe,
      runningResyncMs: 1_000,
    })
    mux.start()
    sources[0]!.onmessage?.({ data: envelopeWith({ type: 'session/event', sessionId: 's-1', event: { type: 'turn/start' } }) })
    expect(runningOf(mux)).toEqual(['s-1'])
    // 探针连说两次「没人在跑」之前不给删（30 秒 TTL 的空快照会闪掉绿点）。
    await vi.advanceTimersByTimeAsync(1_000)
    expect(runningOf(mux)).toEqual(['s-1'])
    expect(probe).toHaveBeenCalled()
    mux.stop()
  })

  it('drops a session the host still lists but turnState calls idle', async () => {
    // 真机：turn/end 漏了，宿主的运行集合要等五分钟静默上限才会掉。这期间花名册页
    // 一直说「运行中 N 个会话」，点进去聊天页当场问 turnState 却是空闲 ——
    // 所以宿主集合里的每条都要和聊天页同一个接口复核。
    const { factory } = makeSources()
    const probe = vi.fn(async () => ['s-1'])
    const verify = vi.fn(async () => false)
    const mux = new MuxClient(undefined, {
      ...baseOptions(async () => pageOf([]), factory),
      now: () => 1_000,
      runningProbe: probe,
      verifyRunning: verify,
      runningResyncMs: 1_000,
    })
    mux.start()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(verify).toHaveBeenCalledWith('s-1')
    expect(runningOf(mux)).toEqual([])
    mux.stop()
  })

  it('trusts a session it just saw turn/start on, without asking again', async () => {
    // 刚看到 turn/start 的会话不必再问一次宿主：那是一次白花的往返。
    const { factory, sources } = makeSources()
    let clock = 1_000
    const probe = vi.fn(async () => ['s-1'])
    const verify = vi.fn(async () => false)
    const mux = new MuxClient(undefined, {
      ...baseOptions(async () => pageOf([]), factory),
      now: () => clock,
      runningProbe: probe,
      verifyRunning: verify,
      runningResyncMs: 1_000,
    })
    mux.start()
    sources[0]!.onmessage?.({ data: envelopeWith({ type: 'session/event', sessionId: 's-1', event: { type: 'turn/start' } }) })
    clock = 2_000
    await vi.advanceTimersByTimeAsync(1_000)
    expect(verify).not.toHaveBeenCalled()
    expect(runningOf(mux)).toEqual(['s-1'])
    mux.stop()
  })

  it('外部探针（抽屉的 4 秒轮询）也要复核：宿主说在跑、turnState 说空闲 → 不进镜像', async () => {
    // 真机 2026-11-15：侧边栏绿点由这份集合决定。宿主集合会为漏掉的 turn/end 继续挂
    // 满五分钟，以前抽屉直接拿它覆盖行状态 —— 手机已经收到 turn/end 写了「完成」，
    // 下一拍轮询又把它点亮回「运行中」。
    const { factory } = makeSources()
    const verify = vi.fn(async () => false)
    const mux = new MuxClient(undefined, {
      ...baseOptions(async () => pageOf([]), factory),
      now: () => 1_000,
      verifyRunning: verify,
    })
    mux.start()
    await mux.syncRunningFromProbe(['s-1'])
    expect(verify).toHaveBeenCalledWith('s-1')
    expect(mux.runningSnapshot()).toEqual([])
    mux.stop()
  })

  it('复核通过的探针结果进镜像；随后 turn/end 立刻把它摘掉', async () => {
    const { factory, sources } = makeSources()
    const mux = new MuxClient(undefined, {
      ...baseOptions(async () => pageOf([]), factory),
      now: () => 1_000,
      verifyRunning: vi.fn(async () => true),
    })
    mux.start()
    await mux.syncRunningFromProbe(['s-1'])
    expect(mux.runningSnapshot()).toEqual(['s-1'])
    sources[0]!.onmessage?.({ data: envelopeWith({ type: 'session/event', sessionId: 's-1', event: { type: 'turn/end' } }) })
    expect(mux.runningSnapshot()).toEqual([])
    mux.stop()
  })

  it('切会话后 reconnect() 用新会话重建地址（宿主按地址过滤）', async () => {
    // 切会话只调 observe() 的话，连接地址还钉着旧会话；新会话的帧只能靠登记表那条
    // 会迟到的 RPC，落地前的那几十~几百毫秒整段丢失（真机：切进正在跑的会话，
    // 界面显示已完成、正文缺一块）。所以切会话必须重连。
    const { factory, sources } = makeSources()
    const mux = new MuxClient(undefined, {
      ...baseOptions(async () => pageOf([]), factory),
      now: () => 0,
    })
    mux.start()
    mux.observe('s-1')
    mux.reconnect()
    expect(sources.at(-1)!.url).toContain('session=s-1')
    mux.observe('s-2')
    mux.reconnect()
    expect(sources.at(-1)!.url).toContain('session=s-2')
    expect(sources[0]!.closed).toBe(true)
    mux.stop()
  })

  it('SSE 连接把当前会话钉进 URL：宿主据此过滤，不再依赖登记表', async () => {
    // 2026-11-15 受控实验：登记缺失时对话帧 0 条、ping 照常，界面完全不动。
    // 把会话写进地址之后，"连接活着但登记没了"这个状态不存在。
    const { factory, sources } = makeSources()
    const mux = new MuxClient(undefined, {
      ...baseOptions(async () => pageOf([]), factory),
      now: () => 0,
    })
    mux.start()
    mux.observe('s-1')
    mux.pause()
    mux.resync()
    expect(sources.at(-1)!.url).toContain('session=s-1')
    mux.stop()
  })

  it('连上即重申 observe：onopen 覆盖 EventSource 自己的重连', async () => {
    // 2026-11-15 受控实验：宿主侧没有"这台设备在看哪个会话"的登记时，`session/event`
    // **一条都不到**（对话完全不出现），而 ping/投影照常来。而宿主重启后是浏览器在
    // 自己重连——不走我们的 connect()，所以只能挂在 onopen 上。
    const { factory, sources } = makeSources()
    const onConnect = vi.fn()
    const mux = new MuxClient(undefined, {
      ...baseOptions(async () => pageOf([]), factory),
      now: () => 0,
      onConnect,
    })
    mux.start()
    sources[0]!.onopen?.()
    expect(onConnect).toHaveBeenCalledTimes(1)
    // 原生重连：同一个 source 再次 open，我们不重建它。
    sources[0]!.onopen?.()
    expect(onConnect).toHaveBeenCalledTimes(2)
    mux.stop()
  })

  it('backs off when the probe keeps failing', async () => {
    const { factory } = makeSources()
    let calls = 0
    const probe = vi.fn(async () => {
      calls += 1
      throw new Error('链断')
    })
    const mux = new MuxClient(undefined, {
      ...baseOptions(async () => pageOf([]), factory),
      now: () => 0,
      runningProbe: probe,
      runningResyncMs: 1_000,
    })
    mux.start()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(calls).toBe(1)
    // 失败后间隔翻倍：再等 1 秒不该重试，等够 2 秒才来第二次。
    await vi.advanceTimersByTimeAsync(1_000)
    expect(calls).toBe(1)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(calls).toBe(2)
    mux.stop()
  })
})

describe('MuxClient poll/SSE race (gap refill)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  it('discards a refill batch collected while SSE delivered again', async () => {
    // The losing sequence, pre-fix: stall → poll starts → tunnel recovers and
    // delivers seq 100 → poll (still awaiting) finally emits 90..99 → the fold
    // watermark is already at 100, so every row is dropped as a replay and the
    // gap is lost for good (desktop looks fine, phone stays stale).
    const { factory, sources } = makeSources()
    let releaseFirstPoll: (() => void) | undefined
    let pollCalls = 0
    const pollLatest = vi.fn(async () => {
      pollCalls += 1
      if (pollCalls === 1) {
        await new Promise<void>(resolve => { releaseFirstPoll = resolve })
        return pageOf([1, 2, 3])
      }
      return pageOf([3, 4])
    })
    const client = new MuxClient('/m/api/events.mux', baseOptions(pollLatest, factory))
    const frames: Array<{ type?: string; event?: { seq?: number } }> = []
    client.onFrame(frame => { frames.push(frame as never) })
    client.start()
    client.observe('s1')

    // Let the stall window pass: the fallback poll starts and hangs.
    await vi.advanceTimersByTimeAsync(1_300)
    expect(pollLatest).toHaveBeenCalledTimes(1)

    // SSE recovers mid-poll with a newer seq.
    sources[0]?.onmessage?.({
      data: envelopeWith({ type: 'session/event', sessionId: 's1', event: { type: 'user/message', seq: 3, time: 3, data: {} } }),
    })

    // The poll resolves afterwards: its rows must not be emitted.
    releaseFirstPoll?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(frames.filter(frame => frame.type === 'session/event').map(frame => frame.event?.seq)).toEqual([3])

    // And the watermark was not advanced past the gap: a later poll still runs
    // (a live stream that delivered once gets three stall windows).
    await vi.advanceTimersByTimeAsync(3_000)
    expect(pollLatest.mock.calls.length).toBeGreaterThan(1)
    client.stop()
  })
})
