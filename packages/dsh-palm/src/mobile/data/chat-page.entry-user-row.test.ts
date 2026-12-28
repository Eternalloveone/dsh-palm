// @vitest-environment node
/**
 * 首屏必须有用户自己的一句话（2026-12-04 真机第三次报「我发的话不见了」）。
 *
 * 宿主尾页按字节窗口切，切点不保证落在轮次开头：页里只剩助手回复与工具卡，
 * 开启这一轮的那条用户消息根本不在数据里。这里守三条：
 *
 * 1. 页里没有 user 行 → 往前补一页，补到一条就停（不补第二页）；
 * 2. 补页失败 / 补到页头也没有 → 按原样交出去，不拖住首屏、不抛错；
 * 3. 页里本来就有 user 行 → **一次补页都不发**（正常会话零额外开销）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../api.ts', () => ({
  sessionState: vi.fn(),
  logTail: vi.fn(),
  readChat: vi.fn(),
  history: vi.fn(),
  turnOutlineOf: vi.fn(async () => ({ turns: null })),
}))
vi.mock('../session/history-cache.ts', () => ({
  saveCachedHistory: vi.fn(async () => undefined),
  loadCachedHistory: vi.fn(async () => undefined),
}))
vi.mock('../session/outline-cache.ts', () => ({ getCachedOutline: () => undefined, setCachedOutline: vi.fn() }))

const { history, readChat, sessionState, logTail } = await import('../api.ts')
const { loadChatPage, resetEntrySupportForTest } = await import('./chat-page.ts')
const { resetChatSyncLedger } = await import('../session/chat-sync-ledger.ts')

const stateMock = vi.mocked(sessionState)
const chatMock = vi.mocked(readChat)
const historyMock = vi.mocked(history)
const tailMock = vi.mocked(logTail)

interface Row {
  id: string
  kind: 'user' | 'assistant'
  seq: number
  sourceKind?: string
}

/** 一行一份的假行：seq 单调，够 foldChatPage 直接透传。 */
const row = (id: string, kind: Row['kind'], seq: number): Row => ({ id, kind, seq })

/** 原子快照（entry 通道）：行原样给界面。 */
const entry = (rows: Row[]) => ({
  sessionId: 's-1',
  rows,
  maxSeq: rows.at(-1)?.seq ?? 0,
  hasMore: true,
  queue: [],
  queueRevision: 0,
  turn: { running: false },
  goal: null,
  asOf: 1,
  projections: { values: { turnOutline: { turns: [] } } },
})

beforeEach(() => {
  vi.clearAllMocks()
  resetEntrySupportForTest()
  resetChatSyncLedger()
  tailMock.mockResolvedValue({ rows: [], maxSeq: 0, hasMore: false } as never)
  historyMock.mockResolvedValue({ events: [], hasMore: false } as never)
})

describe('首屏补到一条用户消息', () => {
  it('尾页只有助手行时，往前补一页，补到用户行就停', async () => {
    stateMock.mockResolvedValue(entry([
      row('a-10', 'assistant', 10),
      row('a-11', 'assistant', 11),
    ]) as never)
    chatMock.mockResolvedValue({
      rows: [row('u-9', 'user', 9), row('a-9', 'assistant', 9)],
      maxSeq: 9,
      hasMore: true,
    } as never)

    const page = await loadChatPage('s-1')

    expect(chatMock).toHaveBeenCalledTimes(1)
    // 锚点必须是页首那一行的 seq（不能是 undefined、也不能用末行）
    expect(vi.mocked(readChat).mock.calls[0]![1]).toBe(10)
    expect(page.rows.map(item => item.id)).toEqual(['u-9', 'a-9', 'a-10', 'a-11'])
  })

  it('页里本来就有用户行：一次补页都不发', async () => {
    stateMock.mockResolvedValue(entry([
      row('u-1', 'user', 1),
      row('a-1', 'assistant', 1),
    ]) as never)

    const page = await loadChatPage('s-1')

    expect(chatMock).not.toHaveBeenCalled()
    expect(page.rows).toHaveLength(2)
  })

  it('页里只有注入的 user 行（time-context 等）不算有用户气泡：照样往前补页', async () => {
    stateMock.mockResolvedValue(entry([
      { ...row('u-junk', 'user', 10), sourceKind: 'time-context' },
      { ...row('u-junk2', 'user', 11), sourceKind: 'runtime-context' },
      row('a-10', 'assistant', 11),
    ]) as never)
    chatMock.mockResolvedValue({
      rows: [row('u-9', 'user', 9), row('a-9', 'assistant', 9)],
      maxSeq: 9,
      hasMore: true,
    } as never)

    const page = await loadChatPage('s-1')

    expect(chatMock).toHaveBeenCalledTimes(1)
    expect(page.rows.map(item => item.id)).toContain('u-9')
  })

  it('补一页还是只有助手行、且页已到头：交出手上这份，不再追', async () => {
    stateMock.mockResolvedValue(entry([row('a-10', 'assistant', 10)]) as never)
    chatMock.mockResolvedValue({ rows: [row('a-9', 'assistant', 9)], maxSeq: 9, hasMore: false } as never)

    const page = await loadChatPage('s-1')

    expect(chatMock).toHaveBeenCalledTimes(1)
    expect(page.rows.map(item => item.id)).toEqual(['a-9', 'a-10'])
    expect(page.hasMore).toBe(false)
  })

  it('补页报错：不抛错，按尾页原样交出', async () => {
    stateMock.mockResolvedValue(entry([row('a-10', 'assistant', 10)]) as never)
    chatMock.mockRejectedValue(new Error('log unreadable'))

    const page = await loadChatPage('s-1')

    expect(page.rows.map(item => item.id)).toEqual(['a-10'])
  })

  it('最多补两页：两页都是助手行就停手', async () => {
    stateMock.mockResolvedValue(entry([row('a-30', 'assistant', 30)]) as never)
    chatMock
      .mockResolvedValueOnce({ rows: [row('a-29', 'assistant', 29)], maxSeq: 29, hasMore: true } as never)
      .mockResolvedValueOnce({ rows: [row('a-28', 'assistant', 28)], maxSeq: 28, hasMore: true } as never)

    const page = await loadChatPage('s-1')

    expect(chatMock).toHaveBeenCalledTimes(2)
    expect(page.rows.map(item => item.id)).toEqual(['a-28', 'a-29', 'a-30'])
  })
})
