import { describe, expect, it } from 'vitest'
import { SearchIndex, type SearchIndexRow } from './search-index.ts'
import { SearchIndexer, planSync, type SyncPage, type SyncSessionMeta } from './search-indexer.ts'

describe('planSync：什么时候要读历史', () => {
  const meta: SyncSessionMeta = { sessionId: 's1', updatedAt: 500 }

  it('没建过索引 → full', () => {
    expect(planSync(meta, undefined)).toEqual({ mode: 'full', reason: 'not-indexed' })
  })

  it('建过一次但没走完 → full（继续从 oldestSeq 往回走）', () => {
    expect(planSync(meta, { updatedAt: 500, complete: false, indexedThroughSeq: 10, oldestSeq: 4 }))
      .toEqual({ mode: 'full', reason: 'resume' })
  })

  it('会话有新内容 → newer（只补比水位更新的）', () => {
    expect(planSync({ sessionId: 's1', updatedAt: 900 }, { updatedAt: 500, complete: true, indexedThroughSeq: 10 }))
      .toEqual({ mode: 'newer', reason: 'updated' })
  })

  it('没有任何变化 → skip（零历史读取）', () => {
    expect(planSync(meta, { updatedAt: 500, complete: true, indexedThroughSeq: 10 }))
      .toEqual({ mode: 'skip', reason: 'fresh' })
  })
})

interface FakeSession {
  updatedAt: number
  title?: string
  rows: SearchIndexRow[]
}

/** A tiny in-memory history source with newest-first paging, like the host's. */
function makeSource(sessions: Record<string, FakeSession>, options: { pageSize?: number } = {}) {
  const calls: Array<{ sessionId: string; beforeSeq: number | undefined }> = []
  const readRows = async (sessionId: string, beforeSeq: number | undefined, maxMessages: number): Promise<SyncPage> => {
    calls.push({ sessionId, beforeSeq })
    const all = [...(sessions[sessionId]?.rows ?? [])].sort((a, b) => a.seq - b.seq)
    const older = beforeSeq === undefined ? all : all.filter(row => row.seq < beforeSeq)
    const size = options.pageSize ?? maxMessages
    const page = older.slice(-size)
    return { rows: page, hasMore: older.length > page.length }
  }
  const listSessions = async (): Promise<SyncSessionMeta[]> =>
    Object.entries(sessions).map(([sessionId, session]) => ({
      sessionId,
      updatedAt: session.updatedAt,
      ...(session.title !== undefined ? { title: session.title } : {}),
    }))
  return { readRows, listSessions, calls }
}

function rowsFor(count: number, prefix: string): SearchIndexRow[] {
  return Array.from({ length: count }, (_, i) => ({
    messageId: `${prefix}-m${i + 1}`,
    seq: i + 1,
    text: `${prefix} 第 ${i + 1} 条：支付专项记录`,
    user: i % 2 === 0,
  }))
}

const openIndex = async (): Promise<SearchIndex> => {
  const index = await SearchIndex.inMemory()
  if (index === undefined) throw new Error('node:sqlite 不可用')
  return index
}

const describeIndex = (await SearchIndex.inMemory()) === undefined ? describe.skip : describe

describeIndex('SearchIndexer：回填 / 增量 / 续跑 / 清理', () => {
  it('提问时间没变，宿主序号推进仍会补后续回复，并记住无正文事件', async () => {
    const index = await openIndex()
    let seq = 3
    let calls = 0
    const indexer = new SearchIndexer({
      index,
      listSessions: async () => [{ sessionId: 's', updatedAt: 500, asOfSeq: seq }],
      readRows: async () => { calls++; return { rows: rowsFor(seq - 1, 'a'), throughSeq: seq, hasMore: false } },
    })
    await indexer.runOnce()
    seq = 7
    await indexer.runOnce()
    expect(index.sessionState('s')).toMatchObject({ complete: true, indexedThroughSeq: 7, docs: 6 })
    expect((await indexer.runOnce()).skipped).toBe(1)
    expect(calls).toBe(2)
  })

  it('列表快照落后于聊天页时以实读序号补齐，且不反复扫描', async () => {
    const index = await openIndex()
    const sessions = { s: { updatedAt: 1, rows: rowsFor(2, 'a') } }
    const source = makeSource(sessions)
    const indexer = new SearchIndexer({ index, ...source })
    await indexer.runOnce()
    sessions.s.rows = rowsFor(6, 'a')
    indexer.observeTail('s', 6)
    await indexer.runOnce()
    expect(index.query('支付')).toHaveLength(6)
    expect((await indexer.runOnce()).skipped).toBe(1)
  })

  it('keeps the opening title through an interrupted walk without re-reading a cold roster', async () => {
    const index = await openIndex()
    let calls = 0
    const indexer = new SearchIndexer({
      index, maxPagesPerSession: 1, listSessions: async () => [{ sessionId: 's', updatedAt: 5 }],
      readRows: async (_id, beforeSeq) => {
        calls++
        return beforeSeq === undefined
          ? { rows: [], title: '新标题', nextBeforeSeq: 6, throughSeq: 9, hasMore: true }
          : { rows: [], title: '较早标题', nextBeforeSeq: 1, throughSeq: 5, hasMore: false }
      },
    })
    await indexer.runOnce()
    await indexer.runOnce()
    expect(index.titleHits('新标题')).toHaveLength(1)
    expect((await indexer.runOnce()).skipped).toBe(1)
    expect(calls).toBe(2)
    index.close()
  })

  it('同一更新时间的会话改名也要更新标题索引', async () => {
    const index = await openIndex()
    const sessions = { s: { title: '原名', updatedAt: 5, rows: rowsFor(1, 'a') } }
    const indexer = new SearchIndexer({ index, ...makeSource(sessions) })
    await indexer.runOnce()
    sessions.s.title = '新的标题'
    await indexer.runOnce()
    expect(index.titleHits('新的标题', 10)).toHaveLength(1)
    expect(index.titleHits('原名', 10)).toHaveLength(0)
  })

  it('连续触发同步时复用在途读取，局部列表不清理缺席会话', async () => {
    const index = await openIndex()
    const sessions = { a: { updatedAt: 1, rows: rowsFor(1, 'a') }, b: { updatedAt: 2, rows: rowsFor(2, 'b') } }
    const source = makeSource(sessions)
    let partial = false
    const indexer = new SearchIndexer({ ...source, index, listSessions: async () => {
      const rows = await source.listSessions()
      return partial ? { sessions: rows.slice(0, 1), partial } : rows
    } })
    await Promise.all([indexer.runOnce(), indexer.runOnce()])
    expect(source.calls).toHaveLength(2)
    partial = true
    expect((await indexer.runOnce()).dropped).toBe(0)
    expect(index.stats().sessions).toBe(2)
  })

  it('增量超出单轮页数上限会保留续读位置，不把中段缺失标成完成', async () => {
    const index = await openIndex()
    const sessions = { s: { updatedAt: 1, rows: rowsFor(2, 'a') } }
    const indexer = new SearchIndexer({ index, ...makeSource(sessions, { pageSize: 3 }), maxPagesPerSession: 1, throttleMs: 0 })
    await indexer.runOnce()
    sessions.s = { updatedAt: 2, rows: rowsFor(11, 'a') }
    expect((await indexer.runOnce()).truncated).toBe(1)
    expect(index.sessionState('s')).toMatchObject({ complete: false, oldestSeq: 9 })
    for (let i = 0; i < 4; i++) await indexer.runOnce()
    expect(index.sessionState('s')).toMatchObject({ complete: true, indexedThroughSeq: 11, docs: 11 })
  })

  it('续读旧历史时新消息到达，旧游标不能吞掉本次新增的尾部', async () => {
    const index = await openIndex()
    const sessions = { s: { updatedAt: 1, rows: rowsFor(5, 'a') } }
    const indexer = new SearchIndexer({ index, ...makeSource(sessions, { pageSize: 3 }), maxPagesPerSession: 1, throttleMs: 0 })
    await indexer.runOnce()
    sessions.s = { updatedAt: 2, rows: rowsFor(6, 'a') }
    await indexer.runOnce()
    await indexer.runOnce()
    expect(index.sessionState('s')).toMatchObject({ complete: true, indexedThroughSeq: 6, docs: 6 })
  })

  it('首次全量回填，第二次零读取（skip）', async () => {
    const index = await openIndex()
    const source = makeSource({ s1: { updatedAt: 500, title: '支付专项排查', rows: rowsFor(5, 's1') } })
    const indexer = new SearchIndexer({ index, ...source, throttleMs: 0, log: () => {} })

    const first = await indexer.runOnce()
    expect(first.indexed).toBe(1)
    expect(first.docs).toBe(5)
    expect(index.query('支付').length).toBe(5)
    expect(index.sessionState('s1')).toMatchObject({ complete: true, indexedThroughSeq: 5, oldestSeq: 1, docs: 5 })

    const callsAfterFirst = source.calls.length
    const second = await indexer.runOnce()
    expect(second.indexed).toBe(0)
    expect(second.skipped).toBe(1)
    expect(source.calls.length).toBe(callsAfterFirst)
    expect(indexer.status().ready).toBe(true)
    index.close()
  })

  it('会话追加新消息后只补新的，不重扫全量', async () => {
    const index = await openIndex()
    const sessions: Record<string, FakeSession> = { s1: { updatedAt: 500, rows: rowsFor(4, 's1') } }
    const source = makeSource(sessions)
    const indexer = new SearchIndexer({ index, ...source, throttleMs: 0, log: () => {} })
    await indexer.runOnce()

    sessions['s1'] = { updatedAt: 900, rows: [...rowsFor(4, 's1'), { messageId: 's1-new', seq: 5, text: '新增：支付专项回归', user: true }] }
    const callsBefore = source.calls.length
    const run = await indexer.runOnce()
    expect(run.indexed).toBe(1)
    // 一页就够：最新的那页已经越过了水位 4
    expect(source.calls.length - callsBefore).toBe(1)
    expect(source.calls[source.calls.length - 1]).toEqual({ sessionId: 's1', beforeSeq: undefined })
    expect(index.query('支付').length).toBe(5)
    expect(index.sessionState('s1')).toMatchObject({ complete: true, indexedThroughSeq: 5 })
    index.close()
  })

  it('一次跑不完的长会话会记住游标，下次接着往回走', async () => {
    const index = await openIndex()
    const source = makeSource({ s1: { updatedAt: 500, rows: rowsFor(9, 's1') } })
    const indexer = new SearchIndexer({ index, ...source, throttleMs: 0, maxPagesPerSession: 1, pageSize: 3, log: () => {} })

    const first = await indexer.runOnce()
    expect(first.indexed).toBe(1)
    expect(index.sessionState('s1')).toMatchObject({ complete: false, indexedThroughSeq: 9, oldestSeq: 7 })
    expect(index.query('支付').length).toBe(3)

    const second = await indexer.runOnce()
    expect(second.indexed).toBe(1)
    // 第二趟从 oldestSeq=7 继续，而不是又从头读最新页
    expect(source.calls[1]).toEqual({ sessionId: 's1', beforeSeq: 7 })
    expect(index.query('支付').length).toBe(6)
    index.close()
  })

  it('会话从花名册消失后，索引里的旧文档被清掉', async () => {
    const index = await openIndex()
    const sessions: Record<string, FakeSession> = {
      s1: { updatedAt: 500, rows: rowsFor(2, 's1') },
      s2: { updatedAt: 500, rows: rowsFor(2, 's2') },
    }
    const source = makeSource(sessions)
    const indexer = new SearchIndexer({ index, ...source, throttleMs: 0, log: () => {} })
    await indexer.runOnce()
    expect(index.stats().sessions).toBe(2)

    delete sessions['s2']
    const run = await indexer.runOnce()
    expect(run.dropped).toBe(1)
    expect(index.stats()).toMatchObject({ sessions: 1, docs: 2 })
    expect(index.sessionState('s2')).toBeUndefined()
    index.close()
  })

  it('单个会话读失败不影响其他会话（errors 计数，不抛出）', async () => {
    const index = await openIndex()
    const source = makeSource({ s1: { updatedAt: 500, rows: rowsFor(2, 's1') }, bad: { updatedAt: 500, rows: rowsFor(2, 'bad') } })
    const readRows = async (sessionId: string, beforeSeq: number | undefined, maxMessages: number): Promise<SyncPage> => {
      if (sessionId === 'bad') throw new Error('history unavailable')
      return await source.readRows(sessionId, beforeSeq, maxMessages)
    }
    const indexer = new SearchIndexer({ index, listSessions: source.listSessions, readRows, throttleMs: 0, log: () => {} })
    const run = await indexer.runOnce()
    expect(run.errors).toBe(1)
    expect(run.indexed).toBe(1)
    expect(index.query('支付').length).toBe(2)
    index.close()
  })
})
  it('整页都是不进索引的事件时，按页游标继续往更早走（不卡在同一页）', async () => {
    // 真机上 59/317 个会话永远建不完：它们的历史里有一整页工具/推理事件，
    // 折叠后 0 条文档，旧逻辑直接 break —— 于是每趟都停在同一页，永远补不到更早的内容。
    const index = await openIndex()
    const calls: Array<number | undefined> = []
    const readRows = async (_sessionId: string, beforeSeq: number | undefined): Promise<SyncPage> => {
      calls.push(beforeSeq)
      if (beforeSeq === undefined) {
        return {
          rows: [
            { messageId: 'm10', seq: 10, text: '支付专项结论', user: true },
            { messageId: 'm9', seq: 9, text: '支付专项补充', user: false },
          ],
          hasMore: true,
          nextBeforeSeq: 9,
        }
      }
      if (beforeSeq === 9) return { rows: [], hasMore: true, nextBeforeSeq: 4 }
      return { rows: [{ messageId: 'm1', seq: 1, text: '支付专项最早的记录', user: true }], hasMore: false, nextBeforeSeq: 1 }
    }
    const indexer = new SearchIndexer({
      index,
      listSessions: async () => [{ sessionId: 's1', updatedAt: 500 }],
      readRows,
      throttleMs: 0,
      log: () => {},
    })
    const run = await indexer.runOnce()
    expect(calls).toEqual([undefined, 9, 4])
    expect(run.docs).toBe(3)
    expect(index.sessionState('s1')).toMatchObject({ complete: true })
    expect(index.query('支付').length).toBe(3)
    index.close()
  })
  it('中间整页空事件不会让索引收手：继续往前推，直到真正到头', async () => {
    // 实测：一场会话中间可以连着几十页只有工具/推理事件。以前连续 8 页就置 complete，
    // 水位跳到末尾，中间的正文永远不会再进索引（1838 个事件只入了 11 条文档）。
    const index = await openIndex()
    const calls: Array<number | undefined> = []
    const readRows = async (_sessionId: string, beforeSeq: number | undefined): Promise<SyncPage> => {
      calls.push(beforeSeq)
      if (beforeSeq === undefined) return { rows: [{ messageId: 'm10', seq: 10, text: '支付专项结论', user: true }], hasMore: true, nextBeforeSeq: 10 }
      if (beforeSeq > 1) return { rows: [], hasMore: true, nextBeforeSeq: beforeSeq - 1 }
      return { rows: [{ messageId: 'm1', seq: 1, text: '更早的支付记录', user: true }], hasMore: false }
    }
    const indexer = new SearchIndexer({
      index,
      listSessions: async () => [{ sessionId: 's1', updatedAt: 500 }],
      readRows,
      throttleMs: 0,
      log: () => {},
    })
    const run = await indexer.runOnce()
    // 空页一路推进到 1，最后一页带正文且 hasMore=false 才算到头。
    expect(calls).toEqual([undefined, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1])
    expect(run.docs).toBe(2)
    expect(run.truncated).toBe(0)
    expect(index.sessionState('s1')).toMatchObject({ complete: true, oldestSeq: 1 })
    // 两段正文都进了索引：这才是"覆盖完整"。
    expect(index.query('支付').length).toBe(2)
    index.close()
  })
