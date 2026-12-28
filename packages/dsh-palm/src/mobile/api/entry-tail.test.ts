// @vitest-environment node
import type { ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as logs from '../../mobile-log-source.ts'
import { mobileSessionState } from './mobile-session-state.ts'

function tail(seq: number) {
  return { rows: [{ id: 'user' + seq, text: String(seq), seq, kind: 'user' as const, time: seq }], maxSeq: seq, hasMore: true }
}

async function request(sessionId: string, options: Record<string, unknown> = {}, fallback?: () => Promise<ReturnType<typeof tail>>) {
  let json = ''
  const res = {
    setHeader: () => res, writeHead: () => res, write: (s: string) => { json += s },
    end: (s?: string) => { if (s) json += s },
  } as unknown as ServerResponse
  await mobileSessionState({
    res, parsed: { payload: { sessionId, ...options } }, rpcId: 'entry',
    deps: fallback ? { chatWindows: { tail: fallback } } : {}, apiProxy: {},
  })
  return JSON.parse(json).result
}

afterEach(() => { vi.restoreAllMocks() })

describe('entry tail cache', () => {
  it('distinguishes a default page from metadata-only reads while coalescing exact reads', async () => {
    const read = vi.spyOn(logs, 'readChatTailPage').mockResolvedValueOnce(tail(1)).mockResolvedValue(tail(2))
    const [small, meta, same] = await Promise.all([
      request('small', { maxRows: 1 }), request('small', { rows: false }), request('small', { maxRows: 1 }),
    ])
    expect(small.value.maxSeq).toBe(1)
    expect(same.value.maxSeq).toBe(1)
    expect(meta.value.rows).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(1)
    expect((await request('small')).value.maxSeq).toBe(2)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('does not let an older completion evict the latest page', async () => {
    const delayed = Promise.withResolvers<ReturnType<typeof tail>>()
    const read = vi.spyOn(logs, 'readChatTailPage').mockReturnValueOnce(delayed.promise).mockResolvedValue(tail(2))
    const first = request('late', { maxRows: 1 })
    expect((await request('late', { maxRows: 40 })).value.maxSeq).toBe(2)
    delayed.resolve(tail(1))
    expect((await first).value.maxSeq).toBe(1)
    expect((await request('late', { rows: false })).value.maxSeq).toBe(2)
    expect((await request('late', { maxRows: 40 })).value.maxSeq).toBe(2)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('falls back to the host when the first frame is not readable yet and never caches the failure', async () => {
    vi.spyOn(logs, 'readChatTailPage').mockRejectedValueOnce(new Error('partial frame')).mockResolvedValue(tail(3))
    const host = vi.fn(async () => tail(2))
    expect((await request('torn', {}, host)).value.maxSeq).toBe(2)
    expect(host).toHaveBeenCalledTimes(1)
    expect((await request('torn', {}, host)).value.maxSeq).toBe(3)
    expect(host).toHaveBeenCalledTimes(1)
  })
})
