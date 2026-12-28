import { expect, it, vi } from 'vitest'
import type { ApiProxy } from '../api-proxy-types.ts'
import { indexHistoryReader } from './search-history.ts'

const row = (type: string, seq: number) => ({ event: {
  type, seq, time: 100 * seq, data: type === 'user/message'
    ? { id: 'user-' + seq, role: 'user', content: [{ type: 'text', text: '中文正文' }] }
    : { turn: 1, reason: { kind: 'completed' } },
} })
function setup(older: object) {
  const history = vi.fn()
    .mockResolvedValueOnce({ result: { ok: true, value: {
      events: [row('turn/end', 5)], source: 'events', throughSeq: 5, hasMore: true,
      projections: { asOfSeq: 5, values: { title: '当前标题' } },
    } } })
    .mockResolvedValueOnce({ result: { ok: true, value: {
      source: 'events', throughSeq: 5, events: [row('user/message', 4)], hasMore: false, ...older,
    } } })
  return { read: indexHistoryReader({ sessions: { history } } as unknown as ApiProxy), history }
}

it('keeps the opening cut while aligning a search document with the chat turn', async () => {
  const { read, history } = setup({})
  const page = await read('s', undefined, 25)
  expect(history.mock.calls[1]?.[0]?.payload).toMatchObject({ beforeSeq: 5, throughSeq: 5 })
  expect(page).toMatchObject({ throughSeq: 5, title: '当前标题', nextBeforeSeq: 4, hasMore: false })
  expect(page.rows[0]?.text).toContain('中文正文')
})

it.each([{ stale: true }, { throughSeq: 6 }, { events: [row('user/message', 3)] }])(
  'does not certify incomplete or crossed cuts in an index pass (%o)', async older => {
    const { read } = setup(older)
    await expect(read('s', undefined, 25)).rejects.toThrow()
  },
)
