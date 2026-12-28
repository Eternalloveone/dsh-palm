/**
 * HistoryAdapter 的游标契约。
 *
 * `session.page` 的 `throughSeq` 是**上界**（宿主 `paginate` 用
 * `min(throughSeq + 1, …)` 收尾），且按定义只在 follow 打开帧那一瞬间有效
 * （session-controller types.ts:442）。旧实现把首个打开帧的游标按会话永久缓存，
 * 于是首次读之后的每一次分页都被钉死在那根旧游标上——手机端的轮询兜底、
 * 会话列表预览、冷装窗全部看不到新事件，只有重启 dsh 才恢复。这组测试锁住
 * 取代它的刷新契约（TTL 复用 + `fresh` 强制重取），防止回归。
 */
import { describe, expect, it, vi } from 'vitest'
import { HistoryAdapter, META_CACHE_LIMIT, META_TTL_MS, historyCacheSize, historyCachedCursor } from './api-proxy-history.ts'

/** One follow opening frame (the adapter only consumes `cursor`/`projections`). */
function snapshot(cursor: number, values: Record<string, unknown> = {}) {
  return {
    type: 'snapshot',
    header: {},
    cursor,
    records: [],
    hasMore: false,
    projections: { asOfSeq: cursor, values },
  }
}

/** A fake SessionController: each follow open yields the next cursor; page records the cut. */
function fakeSession(frames: Array<{ cursor: number; values?: Record<string, unknown> }>) {
  const follows: number[] = []
  const cuts: number[] = []
  let opened = 0
  const session = {
    follow: () => {
      const frame = frames[Math.min(opened, frames.length - 1)] ?? { cursor: -1 }
      opened += 1
      follows.push(frame.cursor)
      return (async function* () { yield snapshot(frame.cursor, frame.values ?? {}) })()
    },
    page: async (request: { throughSeq: number }) => {
      cuts.push(request.throughSeq)
      return { records: [], hasMore: false }
    },
  }
  return { session: session as never, follows, cuts }
}

describe('HistoryAdapter cursor refresh', () => {
  it('addresses a child with its durable parent and never shares ordinary openings', async () => {
    const follow = vi.fn(async function* () { yield snapshot(-1) })
    const events = vi.fn(async () => ({ records: [], hasMore: false }))
    const adapter = new HistoryAdapter({ follow, events } as never)
    const { signal } = new AbortController()
    const child = { parentSessionId: 'root', mode: 'continuable' as const }
    const address = { kind: 'subagent', childSessionId: 'c', ...child }
    await adapter.page({ sessionId: 'c', child, maxMessages: 20 }, signal)
    expect(follow).toHaveBeenCalledWith({ address, maxMessages: 20 }, signal)
    expect(historyCacheSize(adapter)).toBe(0)
    await adapter.page({ sessionId: 'c' })
    await adapter.page({ sessionId: 'c', child, beforeSeq: 4, throughSeq: 6 }, signal)
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ address, throughSeq: 6 }), signal)
    await adapter.page({ sessionId: 'c', child }, signal)
    expect(follow).toHaveBeenCalledTimes(3)
  })

  it('also supplies the durable address to legacy page and rejects malformed child requests', async () => {
    const page = vi.fn(async () => ({ records: [], hasMore: false }))
    const follow = vi.fn(async function* () { yield snapshot(-1) })
    const adapter = new HistoryAdapter({ follow, page } as never)
    for (const child of [null, {}, { parentSessionId: 'c', mode: 'one-shot' }, { parentSessionId: 'p', mode: 'external' }]) {
      await expect(adapter.page({ sessionId: 'c', child } as never)).rejects.toThrow(/子会话/)
    }
    expect(follow).not.toHaveBeenCalled()
    const child = { parentSessionId: 'p', mode: 'one-shot' as const }
    await adapter.page({ sessionId: 'c', child })
    expect(page).toHaveBeenCalledWith(expect.objectContaining({
      address: { kind: 'subagent', childSessionId: 'c', ...child },
    }), expect.any(AbortSignal))
  })

  it('uses the follow opening for the tail and session.events for older pages at the same cut', async () => {
    const event = { type: 'turn/start', seq: 7, time: 1, data: {} }
    const follow = vi.fn(async function* () {
      yield { ...snapshot(7), records: [{ type: 'event', event }], hasMore: true }
    })
    const events = vi.fn(async () => ({ records: [], hasMore: false }))
    const session = { follow, events }
    const adapter = new HistoryAdapter(session as never)
    const { signal } = new AbortController()
    const address = { kind: 'session', sessionId: 's-1' }
    const tail = await adapter.page({ sessionId: 's-1', maxMessages: 25 }, signal)
    expect(follow).toHaveBeenCalledWith({ address, maxMessages: 25 }, expect.any(AbortSignal))
    expect(tail).toMatchObject({ source: 'events', throughSeq: 7, events: [{ event }], hasMore: true, projections: { asOfSeq: 7 } })
    expect(events).not.toHaveBeenCalled()
    await adapter.page({ sessionId: 's-1', beforeSeq: 7, maxMessages: 10 }, signal)
    expect(events).toHaveBeenCalledWith({ address, throughSeq: 7, beforeSeq: 7, maxMessages: 10 }, signal)
    expect(follow).toHaveBeenCalledTimes(1)
  })

  it('isolates a cancelled reader from all other users of an opening', async () => {
    const gate = Promise.withResolvers<void>()
    const follow = vi.fn(async function* (_: unknown, signal: AbortSignal) {
      await gate.promise
      signal.throwIfAborted()
      yield snapshot(7)
    })
    const adapter = new HistoryAdapter({ follow, events: vi.fn() } as never)
    const first = new AbortController()
    const abort = expect(adapter.page({ sessionId: 's' }, first.signal)).rejects.toMatchObject({ name: 'AbortError' })
    const second = adapter.page({ sessionId: 's' })
    first.abort()
    gate.resolve()
    await Promise.all([abort, expect(second).resolves.toMatchObject({ throughSeq: 7 })])
    expect(follow).toHaveBeenCalledTimes(1)
  })

  it.each(['clear', 'clearAll'] as const)('%s cannot let a late snapshot evict a newer opening or repopulate its cache', async (mode) => {
    const pending = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    let index = 0
    const follow = vi.fn(async function* () {
      const i = index++
      await pending[i]?.promise
      yield snapshot(i + 1)
    })
    const adapter = new HistoryAdapter({ follow, events: vi.fn() } as never)
    const stale = adapter.page({ sessionId: 's' }).catch(() => undefined)
    if (mode === 'clear') adapter.clear('s')
    else adapter.clearAll()
    const second = adapter.page({ sessionId: 's' })
    pending[0]!.resolve()
    await stale
    expect(historyCachedCursor(adapter, 's')).toBeUndefined()
    const third = adapter.page({ sessionId: 's', fresh: true })
    pending[1]!.resolve()
    await Promise.all([second, third])
    expect(follow).toHaveBeenCalledTimes(2)
    expect(historyCachedCursor(adapter, 's')).toBe(2)
  })

  it('pins an older page to the selected cut across a newer snapshot without rolling projections back', async () => {
    const events = vi.fn(async () => ({ records: [], hasMore: false, cursor: 7 }))
    const adapter = new HistoryAdapter({ async *follow() { yield snapshot(50) }, events } as never)
    await adapter.page({ sessionId: 's' })
    const older = await adapter.page({ sessionId: 's', beforeSeq: 5, throughSeq: 7 })
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ throughSeq: 7, beforeSeq: 5 }), expect.any(AbortSignal))
    expect(older).toMatchObject({ throughSeq: 7, source: 'events' })
    expect(older.projections).toBeUndefined()
    expect(historyCachedCursor(adapter, 's')).toBe(50)
  })

  it.each([
    { ...snapshot(NaN) }, { ...snapshot(3), hasMore: 'maybe' },
    { ...snapshot(3), projections: { asOfSeq: 4, values: [] } },
    { ...snapshot(3), records: [{ type: 'event', event: { type: 'tool/call', seq: 4 } }] },
    { ...snapshot(3), records: [1, 3].map(seq => ({ type: 'event', event: { type: 'turn/start', seq } })) },
  ])('does not cache invalid SDK frames %#', async frame => {
    const adapter = new HistoryAdapter({ async *follow() { yield frame }, events: vi.fn() } as never)
    await expect(adapter.page({ sessionId: 's' })).rejects.toThrow()
    expect(historyCacheSize(adapter)).toBe(0)
  })

  it('does not reuse a smaller snapshot for a larger concurrent read or store event bodies in the TTL cache', async () => {
    const follow = vi.fn(async function* () { yield snapshot(9) })
    const events = vi.fn(async () => ({ records: [], hasMore: false }))
    const adapter = new HistoryAdapter({ follow, events } as never)
    await Promise.all([1, 30].map(maxMessages => adapter.page({ sessionId: 's-1', maxMessages })))
    expect(follow).toHaveBeenCalledTimes(1)
    expect(events).toHaveBeenCalledTimes(1)
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ throughSeq: 9, maxMessages: 30 }), expect.any(AbortSignal))
    await adapter.page({ sessionId: 's-1', maxMessages: 1 })
    expect(events).toHaveBeenCalledTimes(2)
  })

  it('opens one follow for the first read and reuses its cursor inside the TTL', async () => {
    const { session, follows, cuts } = fakeSession([{ cursor: 5 }])
    const adapter = new HistoryAdapter(session)

    await adapter.page({ sessionId: 's-1', maxMessages: 25 })
    await adapter.page({ sessionId: 's-1', maxMessages: 25 })

    expect(follows).toEqual([5])
    expect(cuts).toEqual([5, 5])
  })

  it('re-opens the follow once the TTL expires, so pages end at the current log', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_700_000_000_000)
      const { session, follows, cuts } = fakeSession([{ cursor: 5 }, { cursor: 9 }])
      const adapter = new HistoryAdapter(session)

      await adapter.page({ sessionId: 's-1', maxMessages: 25 })
      vi.setSystemTime(1_700_000_000_000 + META_TTL_MS)
      await adapter.page({ sessionId: 's-1', maxMessages: 25 })

      expect(follows).toEqual([5, 9])
      // The regression: the old implementation kept cutting at 5 forever.
      expect(cuts).toEqual([5, 9])
    } finally {
      vi.useRealTimers()
    }
  })

  it('honours fresh: cold installs and self-heal reads bypass the TTL', async () => {
    const { session, follows, cuts } = fakeSession([{ cursor: 5 }, { cursor: 9 }])
    const adapter = new HistoryAdapter(session)

    await adapter.page({ sessionId: 's-1', maxMessages: 25 })
    await adapter.page({ sessionId: 's-1', maxMessages: 25, fresh: true })

    expect(follows).toEqual([5, 9])
    expect(cuts).toEqual([5, 9])
  })

  it('shares one in-flight follow across concurrent fresh reads', async () => {
    const { session, follows } = fakeSession([{ cursor: 7 }])
    const adapter = new HistoryAdapter(session)

    await Promise.all([
      adapter.page({ sessionId: 's-1', maxMessages: 25, fresh: true }),
      adapter.page({ sessionId: 's-1', maxMessages: 25, fresh: true }),
    ])

    expect(follows).toEqual([7])
  })

  it('serves the projections that came with the refreshed cursor', async () => {
    const { session } = fakeSession([
      { cursor: 5, values: { permissions: { currentValue: 'readonly' } } },
      { cursor: 9, values: { permissions: { currentValue: 'workspace-write' } } },
    ])
    const adapter = new HistoryAdapter(session)

    const first = await adapter.page({ sessionId: 's-1', maxMessages: 25 })
    expect(first.projections).toEqual({ asOfSeq: 5, values: { permissions: { currentValue: 'readonly' } } })

    const second = await adapter.page({ sessionId: 's-1', maxMessages: 25, fresh: true })
    expect(second.projections).toEqual({ asOfSeq: 9, values: { permissions: { currentValue: 'workspace-write' } } })
  })

  it('keeps per-session cursors independent and clears them on request', async () => {
    const { session, follows } = fakeSession([{ cursor: 3 }, { cursor: 8 }])
    const adapter = new HistoryAdapter(session)

    await adapter.page({ sessionId: 's-a', maxMessages: 25 })
    await adapter.page({ sessionId: 's-b', maxMessages: 25 })
    expect(historyCachedCursor(adapter, 's-a')).toBe(3)
    expect(historyCachedCursor(adapter, 's-b')).toBe(8)
    expect(follows).toEqual([3, 8])

    adapter.clear('s-a')
    expect(historyCachedCursor(adapter, 's-a')).toBeUndefined()
    expect(historyCacheSize(adapter)).toBe(1)

    adapter.clearAll()
    expect(historyCacheSize(adapter)).toBe(0)
  })

  it('bounds the cursor cache by evicting the least recently refreshed session', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_700_000_000_000)
      const { session } = fakeSession([{ cursor: 1 }])
      const adapter = new HistoryAdapter(session)

      for (let index = 0; index < META_CACHE_LIMIT + 1; index++) {
        vi.setSystemTime(1_700_000_000_000 + index)
        await adapter.page({ sessionId: `s-${index}`, maxMessages: 1 })
      }

      expect(historyCacheSize(adapter)).toBe(META_CACHE_LIMIT)
      expect(historyCachedCursor(adapter, 's-0')).toBeUndefined()
      expect(historyCachedCursor(adapter, `s-${META_CACHE_LIMIT}`)).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
