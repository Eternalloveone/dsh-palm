// @vitest-environment jsdom
/** offline outbox: queue → flush → failure keeps the remainder queued. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  dropOutbox, enqueuePrompt, flushOutbox, listOutbox, removeFromOutbox, removeOutboxForSession,
  PermanentOutboxError, RejectedOutboxError, resetOutboxForTest,
  type OutboxEntry,
} from './offline.ts'

function entry(id: string, text = 'hello'): OutboxEntry {
  return { id, sessionId: 's-1', text, queuedAt: Number(id) }
}

beforeEach(() => {
  resetOutboxForTest()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('offline outbox', () => {
  it('keeps a missing receipt claimed across reconnects and never posts a second prompt to query it', async () => {
    await enqueuePrompt(entry('1'))
    await enqueuePrompt(entry('2'))
    await enqueuePrompt({ ...entry('3'), sessionId: 'other' })
    const requests: string[] = []
    const send = async (item: OutboxEntry) => {
      requests.push(item.id)
      if (item.id === '1') throw new Error('reply lost')
    }
    const noReceipt = vi.fn(async () => false)
    expect(await flushOutbox(send, noReceipt)).toEqual({ sent: 1, failed: 0, uncertain: 1 })
    expect(await listOutbox()).toMatchObject([{ id: '1', sending: true }, { id: '2' }])
    await flushOutbox(send, noReceipt)
    await flushOutbox(send, async () => { throw new Error('host offline') })
    expect(requests).toEqual(['1', '3'])
    expect(noReceipt).toHaveBeenCalledWith('s-1', '1')
    await flushOutbox(send, async (sid, id) => sid === 's-1' && id === '1')
    expect(requests).toEqual(['1', '3', '2'])
    expect(await listOutbox()).toEqual([])
  })

  it('reconciles a positive host receipt immediately after a response is lost', async () => {
    await enqueuePrompt(entry('1'))
    const send = vi.fn().mockRejectedValue(new Error('HTTP 504'))
    expect(await flushOutbox(send, async () => true)).toEqual({ sent: 1, failed: 0 })
    expect(send).toHaveBeenCalledTimes(1)
    expect(await listOutbox()).toEqual([])
  })

  it('A3 stops at the first temporary failure per session, then resumes in original order', async () => {
    await enqueuePrompt(entry('1'))
    await enqueuePrompt(entry('2'))
    await enqueuePrompt({ ...entry('3'), sessionId: 's-2' })
    const calls: string[] = []
    await flushOutbox(async item => {
      calls.push(item.id)
      if (item.id === '1') throw new RejectedOutboxError('HTTP 403')
    })
    expect(calls).toEqual(['1', '3'])
    await flushOutbox(async item => calls.push(item.id))
    expect(calls).toEqual(['1', '3', '1', '2'])
  })

  it('does not lose a claim when the same submission is persisted again', async () => {
    await enqueuePrompt({ ...entry('5'), sending: true })
    await enqueuePrompt(entry('5'))
    const send = vi.fn()
    await flushOutbox(send)
    expect(send).not.toHaveBeenCalled()
    expect(await listOutbox()).toMatchObject([{ id: '5', sending: true }])
  })

  it('requires an explicit retry for an unknown claim and rechecks before sending with the original id', async () => {
    const item = { ...entry('1'), sending: true }
    const send = vi.fn()
    await enqueuePrompt(item)
    await flushOutbox(send, async () => false, item)
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ id: '1' }))
    await enqueuePrompt(item)
    await flushOutbox(send, async () => true, item)
    expect(send).toHaveBeenCalledTimes(1)
    expect(await listOutbox()).toEqual([])
  })

  it('A4 reports unknown claims and pauses only their session until an exact receipt arrives', async () => {
    await enqueuePrompt({ ...entry('1'), sending: true })
    await enqueuePrompt(entry('2'))
    await enqueuePrompt({ ...entry('3'), sessionId: 's-2' })
    const calls: string[] = []
    const send = async (item: OutboxEntry) => calls.push(item.id)
    expect(await flushOutbox(send, async () => false)).toMatchObject({ sent: 1, uncertain: 1 })
    expect(calls).toEqual(['3'])
    await flushOutbox(send, async (_session, id) => id === '1')
    expect(calls).toEqual(['3', '2'])
    expect(await listOutbox()).toEqual([])
  })

  it('写入仅在内存生效时让调用方明确知道持久化没有成功', async () => {
    vi.stubGlobal('indexedDB', undefined)
    try {
      expect(await enqueuePrompt(entry('1'))).toBe('memory')
      expect((await listOutbox()).map(item => item.id)).toEqual(['1'])
    } finally { vi.unstubAllGlobals() }
  })

  it('中断时未拿到回执的消息仅凭同一请求号的正向确认清理，不自动重发', async () => {
    for (const id of ['1', '2', '3']) await enqueuePrompt({ ...entry(id), sending: true })
    const send = vi.fn()
    const check = vi.fn(async (sessionId: string, id: string) => {
      if (id === '2') throw new Error('offline')
      return sessionId === 's-1' && id === '1'
    })
    expect(await flushOutbox(send, check)).toMatchObject({ sent: 1, failed: 0 })
    expect(send).not.toHaveBeenCalled()
    expect((await listOutbox()).map(item => item.id)).toEqual(['2', '3'])
  })

  it('queues entries in order and lists them oldest first', async () => {
    await enqueuePrompt(entry('2'))
    await enqueuePrompt(entry('1'))
    const queued = await listOutbox()
    expect(queued.map(e => e.id)).toEqual(['1', '2'])
  })

  it('flushes in order and removes delivered entries', async () => {
    await enqueuePrompt(entry('1', 'a'))
    await enqueuePrompt(entry('2', 'b'))
    const sent: string[] = []
    const result = await flushOutbox(async (e) => { sent.push(e.text) })
    expect(result).toEqual({ sent: 2, failed: 0 })
    expect(sent).toEqual(['a', 'b'])
    expect(await listOutbox()).toEqual([])
  })

  it('skips a failing session and keeps delivering the rest', async () => {
    await enqueuePrompt(entry('1', 'a'))
    await enqueuePrompt(entry('2', 'b'))
    await enqueuePrompt({ ...entry('3', 'c'), sessionId: 'other' })
    const sent: string[] = []
    const result = await flushOutbox(async (e) => {
      if (e.text === 'b') throw new RejectedOutboxError('HTTP 409')
      sent.push(e.text)
    })
    // 'a' and 'c' went out; the failing 'b' stays queued for the next flush
    // instead of blocking the whole outbox.
    expect(result).toEqual({ sent: 2, failed: 1 })
    expect(sent).toEqual(['a', 'c'])
    expect((await listOutbox()).map(e => e.id)).toEqual(['2'])
  })

  it('removes a single entry', async () => {
    await enqueuePrompt(entry('1'))
    await enqueuePrompt(entry('2'))
    await removeFromOutbox('1')
    expect((await listOutbox()).map(e => e.id)).toEqual(['2'])
  })

  it.each(['remove', 'teardown'])('does not deliver a stale snapshot after %s during a flush', async (action) => {
    await enqueuePrompt(entry('1'))
    await enqueuePrompt(entry('2'))
    const sent: string[] = []
    const result = await flushOutbox(async e => {
      sent.push(e.id)
      if (action === 'remove') await removeFromOutbox('2')
      else await dropOutbox()
    })
    expect(sent).toEqual(['1'])
    expect(result).toEqual({ sent: 1, failed: 0 })
    expect(await listOutbox()).toEqual([])
  })

  it('counts a committed send but never removes a new pairing entry with the same id', async () => {
    await enqueuePrompt(entry('1', 'old device'))
    await enqueuePrompt(entry('2', 'never sent'))
    const send = vi.fn(async () => {
      await dropOutbox()
      await enqueuePrompt(entry('1', 'new device'))
    })
    const result = await flushOutbox(send)
    expect(send).toHaveBeenCalledTimes(1)
    expect(await listOutbox()).toEqual([entry('1', 'new device')])
    expect(result).toEqual({ sent: 1, failed: 0 })
  })

  it('does not auto-resend a sending entry (crash mid-delivery leaves it pending confirmation)', async () => {
    // Simulate a crash after the send succeeded but before the removal: the
    // entry is left with sending: true. The host has no idempotency key, so
    // re-sending could duplicate the prompt — the flush must skip it.
    await enqueuePrompt({ ...entry('1', 'a'), sending: true, sessionId: 'other' })
    await enqueuePrompt(entry('2', 'b'))
    const sent: string[] = []
    const result = await flushOutbox(async (e) => { sent.push(e.text) })
    // The unrelated session can still drain. Count unresolved claims explicitly.
    expect(result).toEqual({ sent: 1, failed: 0, uncertain: 1 })
    expect(sent).toEqual(['b'])
    // The sending entry stays queued (pending confirmation), not removed.
    const remaining = await listOutbox()
    expect(remaining.map(e => e.id)).toEqual(['1'])
    expect(remaining[0]?.sending).toBe(true)
  })

  it('clears the sending flag only on conclusive rejection for a later retry', async () => {
    await enqueuePrompt(entry('1', 'a'))
    const result = await flushOutbox(async () => { throw new RejectedOutboxError('HTTP 400') })
    expect(result).toEqual({ sent: 0, failed: 1 })
    const remaining = await listOutbox()
    expect(remaining.map(e => e.id)).toEqual(['1'])
    expect(remaining[0]?.sending).not.toBe(true)
  })

  it('removes every queued entry for a deleted session', async () => {
    await enqueuePrompt({ ...entry('1', 'a'), sessionId: 's-1' })
    await enqueuePrompt({ ...entry('2', 'b'), sessionId: 's-1' })
    await enqueuePrompt({ ...entry('3', 'c'), sessionId: 's-2' })
    await removeOutboxForSession('s-1')
    expect((await listOutbox()).map(e => e.id)).toEqual(['3'])
  })

  it('drops an entry whose send throws PermanentOutboxError (session gone)', async () => {
    await enqueuePrompt(entry('1', 'a'))
    await enqueuePrompt(entry('2', 'b'))
    const result = await flushOutbox(async (e) => {
      if (e.text === 'a') throw new PermanentOutboxError()
    })
    // 'a' is dropped outright (never retried); 'b' is delivered normally.
    expect(result).toEqual({ sent: 1, failed: 1 })
    expect(await listOutbox()).toEqual([])
  })
})
