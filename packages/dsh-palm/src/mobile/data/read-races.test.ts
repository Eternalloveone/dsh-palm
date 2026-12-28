import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { callUnary, resetRpcIO, setRpcIO } from '../platform/rpc.ts'
import { coalescedRead, invalidateReadCoalescing } from './read-coalescing.ts'
import { invalidateWorkspaceRoster } from './invalidate-roster.ts'
import { listWorkspaces } from './impl/workspace.ts'
import { models } from './impl/settings.ts'
import { archiveSession, createSession, history, listSessions, prompt, updateQueue, resetRecentHistoryForTest, sessionState } from './impl/session.ts'
import { isArchivedSessionId, resetArchivedSessionIdsForTest } from '../session/list-persist.ts'

// Let real RPCs complete in an adversarial order, including a write between two reads.
const requests: Array<{ signal?: AbortSignal | null; reply(value: unknown): void }> = []
beforeEach(() => {
  requests.length = 0
  setRpcIO({
    fetch: async (_, init) => new Promise<Response>((resolve, reject) => {
      const { rpcId } = JSON.parse(String(init.body))
      const { signal } = init
      signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
      requests.push({ signal, reply: value => resolve(Response.json({ type: 'server-response', rpcId, result: { ok: true, value } })) })
    }),
  })
})
afterEach(() => {
  resetRpcIO()
  invalidateReadCoalescing()
  invalidateWorkspaceRoster()
  resetRecentHistoryForTest()
  resetArchivedSessionIdsForTest()
})

it('宿主缺失新会话标识时拒绝进入正文', async () => {
  const start = createSession()
  requests[0]!.reply({ sessionId: '' })
  await expect(start).rejects.toThrow('标识')
})

it('首条发送后的列表不会命中刚才的空列表', async () => {
  const previous = listSessions()
  requests[0]!.reply({ items: [], hasMore: false })
  await previous
  const sent = prompt('s', [], 'first')
  requests[1]!.reply({ accepted: true })
  await sent
  const next = listSessions()
  requests[2]?.reply({ items: [{ sessionId: 's' }], hasMore: false })
  expect((await next).items).toHaveLength(1)
})

it.each([undefined, { accepted: false }, {}])('rejects missing queue mutation acknowledgements %j', async bad => {
  const mutation = updateQueue('s', 'id', { kind: 'remove' })
  requests[0]!.reply(bad)
  await expect(mutation).rejects.toThrow(/受理/)
})

it.each([undefined, { accepted: false }, {}])('没有受理回执不能当作投递成功 %j', async bad => {
  const sent = prompt('s', [], 'bad')
  requests[0]!.reply(bad)
  await expect(sent).rejects.toThrow(/受理/)
})

it('an old session list cannot undo a confirmed archive or repopulate the disk list', async () => {
  const stale = listSessions()
  const removing = archiveSession('gone')
  requests[1]!.reply({ archivedSessionIds: ['gone'] })
  await removing
  requests[0]!.reply({ items: [{ sessionId: 'gone' }, { sessionId: 'kept' }], archivedSessionIds: [], hasMore: false })
  expect((await stale).items).toEqual([{ sessionId: 'kept' }])
  expect(isArchivedSessionId('gone')).toBe(true)
  const restored = listSessions()
  requests[2]!.reply({ items: [{ sessionId: 'gone' }], archivedSessionIds: [], hasMore: false })
  expect((await restored).items).toHaveLength(1)
  expect(isArchivedSessionId('gone')).toBe(false)
})

it('tolerates an older current-only model reply and malformed groups without breaking chat', async () => {
  const current = { provider: 'p', model: 'm' }
  const legacy = models('s')
  requests[0]!.reply({ current })
  expect(await legacy).toMatchObject({ current, groups: [], failures: [] })
  const partial = models('b')
  requests[1]!.reply({ current, groups: [null, {}, { id: 'p', name: 'P', models: [null, { id: 'm', name: 'M', reasoning: {} }] }] })
  expect((await partial).groups).toEqual([{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M' }] }])
})

it('rejects invalid current model data before it reaches the usage chip or picker', async () => {
  const response = models('bad')
  requests[0]!.reply({ current: null })
  await expect(response).rejects.toThrow(/模型/)
})

describe('RPC read lifetimes', () => {
  it('does not send already cancelled RPCs', async () => {
    const read = callUnary('session.history', {}, AbortSignal.abort())
    requests[0]?.reply('stale')
    await expect(read).rejects.toThrow(/取消/)
    expect(requests).toHaveLength(0)
  })

  it('a completed stale read cannot evict the next in-flight read', async () => {
    const stale = coalescedRead('session.list', {})
    invalidateReadCoalescing()
    const fresh = coalescedRead('session.list', {})
    requests[0]!.reply('old')
    await stale
    const shared = coalescedRead('session.list', {})
    requests[1]!.reply('new')
    requests[2]?.reply('duplicate')
    expect(await Promise.all([fresh, shared])).toEqual(['new', 'new'])
    expect(requests).toHaveLength(2)
  })

  it('a workspace change detaches older reads, including late cache writes', async () => {
    const stale = listWorkspaces()
    invalidateWorkspaceRoster()
    const fresh = listWorkspaces()
    requests[1]?.reply({ items: [{ title: 'updated' }] })
    requests[0]!.reply({ items: [{ title: 'old' }] })
    await stale
    await expect(fresh).resolves.toEqual([{ title: 'updated' }])
    await expect(listWorkspaces()).resolves.toEqual([{ title: 'updated' }])
    expect(requests).toHaveLength(2)
  })

  it('shares the complete same-turn entry when the inbox effect runs first', async () => {
    const metadata = sessionState('a', { rows: false })
    const entry = sessionState('a', { maxRows: 16, windowBytes: 524288 })
    await Promise.resolve()
    const snapshot = { sessionId: 'a', turn: { running: true }, queue: [{ id: 'q1' }], queueVersion: 9, maxSeq: 70, rows: [{ id: 'r' }] }
    for (const request of requests) request.reply(snapshot)
    await expect(entry).resolves.toMatchObject(snapshot)
    await expect(metadata).resolves.toMatchObject({ queueVersion: 9, maxSeq: 70, turn: { running: true } })
    expect(await metadata).not.toHaveProperty('rows')
    expect(requests).toHaveLength(1)
  })

  it.each(['write', 'stale', 'wrong-session', 'fresh'] as const)('does not replace a separate inbox read after %s', async mode => {
    const meta = sessionState('a', { rows: false, fresh: mode === 'fresh' })
    const entry = sessionState('a', { maxRows: 16 })
    await Promise.resolve()
    if (mode === 'write') invalidateReadCoalescing()
    requests[mode === 'fresh' ? 1 : 0]!.reply({
      sessionId: mode === 'wrong-session' ? 'b' : 'a', turn: { running: false }, rows: [], queue: [], maxSeq: 7, stale: mode === 'stale',
    })
    await entry
    await Promise.resolve()
    const actual = requests[mode === 'fresh' ? 0 : 1]
    expect(actual).toBeDefined()
    actual!.reply({ sessionId: 'a', maxSeq: 8 })
    await expect(meta).resolves.toMatchObject({ maxSeq: 8 })
    expect(requests).toHaveLength(2)
  })

  it('keeps metadata behind all concurrent entry sizes of the same session', async () => {
    const first = sessionState('a', { maxRows: 10 })
    const second = sessionState('a', { maxRows: 30 })
    const metadata = sessionState('a', { rows: false })
    requests[0]!.reply({})
    await first
    await Promise.resolve()
    const beforeSecond = requests.length
    requests[1]!.reply({})
    await second
    requests[2]!.reply({})
    await metadata
    expect(beforeSecond).toBe(2)
  })

  it('coalesces simultaneous reads but never caches the mutable tail', async () => {
    const current = history('s')
    const shared = history('s')
    requests[0]!.reply({ events: [], hasMore: false })
    await Promise.all([current, shared])
    const next = history('s')
    requests[1]?.reply({ events: [{ seq: 1 }], hasMore: false })
    expect((await next).events).toHaveLength(1)
    expect(requests).toHaveLength(2)
  })

  it.each([0, 1])('cancelling caller %i does not cancel the other history reader', async (index) => {
    const callers = [new AbortController(), new AbortController()]
    const reads = callers.map(caller => history('s', 17, 25, caller.signal))
    const settled = Promise.allSettled(reads)
    callers[index]!.abort()
    requests.forEach(request => request.reply({ events: [], hasMore: false }))
    const results = await settled
    expect(results[index]).toMatchObject({ status: 'rejected', reason: { message: expect.stringMatching(/取消/) } })
    expect(results[1 - index]).toMatchObject({ status: 'fulfilled' })
    expect(requests).toHaveLength(1)
    await history('s', 17)
    await expect(history('s', 17, 25, AbortSignal.abort())).rejects.toThrow(/取消/)
    expect(requests).toHaveLength(1)
  })

  it('aborts a page with no remaining readers and lets an immediate retry start fresh', async () => {
    const controller = new AbortController()
    const first = history('s', 17, 25, controller.signal)
    controller.abort()
    const retry = history('s', 17)
    requests[1]?.reply({ events: [], hasMore: false })
    const results = await Promise.allSettled([first, retry])
    expect(requests[0]?.signal?.aborted).toBe(true)
    expect(results.map(result => result.status)).toEqual(['rejected', 'fulfilled'])
  })
})
