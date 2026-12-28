import { beforeEach, describe, expect, it, vi } from 'vitest'
import { loadTurnReportRows } from './chat-turn-report.ts'
import { turnReportsToRecover } from './card-recovery.ts'

const { history } = vi.hoisted(() => ({ history: vi.fn() }))
vi.mock('../../../data/session.ts', () => ({ history }))
const event = (seq: number, type: string, data: unknown) => ({ event: { seq, type, data, time: seq } })
const head = { hasMore: false, throughSeq: 4, events: [
  event(1, 'turn/start', { turn: 5 }),
  event(2, 'deliverables/presented', { turn: 5, files: [{ path: 'x.md' }] }),
] }
const tail = { hasMore: true, throughSeq: 4, events: [
  event(3, 'assistant/message', { id: 'a', role: 'assistant', content: [{ type: 'text', text: '完成' }] }),
  event(4, 'turn/end', { turn: 5 }),
] }

describe('交付卡补读与正文遵守同一个历史截点', () => {
  beforeEach(() => { history.mockReset() })
  it('下一页沿用第一页的截点和会话取消信号', async () => {
    history.mockResolvedValueOnce(tail).mockResolvedValueOnce(head)
    const controller = new AbortController()
    const rows = await loadTurnReportRows('s', [5], controller.signal)
    expect(history.mock.calls[1]).toEqual(['s', 3, 25, controller.signal, undefined, 4])
    expect(rows[0]?.deliverables?.[0]?.path).toBe('x.md')
  })
  it.each([{ ...head, throughSeq: 8 }, { ...head, stale: true }])('丢弃截点漂移或已过期的页', async page => {
    history.mockResolvedValueOnce(tail).mockResolvedValueOnce(page)
    expect(await loadTurnReportRows('s', [5])).toEqual([])
  })
  it('旧请求晚到且不响应取消时也停止翻页', async () => {
    const controller = new AbortController()
    history.mockImplementationOnce(() => { controller.abort(); return tail }).mockResolvedValueOnce(head)
    expect(await loadTurnReportRows('s', [5], controller.signal)).toEqual([])
    expect(history).toHaveBeenCalledTimes(1)
  })
  it('未收到关闭证据的活跃回合不补卡', () => {
    expect(turnReportsToRecover({
      state: { cooling: new Map(), confirmed: new Set() }, openTurn: 5, now: 0, windowTurns: 2,
      liveClosed: new Set(), rows: [{ kind: 'assistant', turn: 5, pending: true, time: 0, id: 'a', text: '完成', seq: 3 }],
    })).toEqual([])
  })
})
