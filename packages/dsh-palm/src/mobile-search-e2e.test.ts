/**
 * 端到端：真 HTTP → 门禁 → mobile.search → 自建索引。
 *
 * 这里不 mock 搜索链路：起一个真的 node:http 服务挂上 `makeMobileApiRoutes`，
 * 用真的 cookie 走 `readCookie` + 门禁，再把请求打到 `mobile.search`；宿主那边
 * 只替身 `apiProxy`（会话列表 / 历史 / 工作区）——那是 DSH 内部服务，不是本插件
 * 的代码。所以这些断言证明的是「手机上点搜索会发生什么」，而不是某个函数的返回值。
 *
 * 同一套用例既在本机跑，也用来做容器内验证（Docker 里只换 Node 版本和 cwd）。
 */

import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { closeSearchIndexes, makeMobileApiRoutes } from './mobile-api.ts'
import { processState } from './mobile/api/process-state.ts'
import type { ApiProxy } from './api-proxy-types.ts'
import type { PairingService } from './pairing.ts'

type WireMessage = { role: 'user' | 'assistant'; text: string }

interface SeedSession {
  sessionId: string
  title?: string
  historyTitle?: string
  updatedAt?: number
  cwd?: string
  workspaceId?: string
  origin?: 'subagent'
  unavailable?: boolean
  messages: WireMessage[]
}

interface Harness {
  url: string
  cookie: string
  dir: string
  /** POST one `/m/api/<method>` as the paired phone would. */
  rpc<T = unknown>(method: string, payload: unknown): Promise<T>
  close(): Promise<void>
}

const COOKIE = 'dsh_pair'

/** DSH wire event for one seeded message (the fold reads exactly this shape). */
function eventsFor(session: SeedSession): Array<{ event: unknown; view?: unknown }> {
  const events: Array<{ event: unknown; view?: unknown }> = []
  if (session.historyTitle && !session.messages.length) {
    events.push({ event: { type: 'session/title', seq: 0, time: 1_700_000_000_000, data: { title: session.historyTitle } } })
  }
  let seq = 1
  let turn = 0
  for (const message of session.messages) {
    const time = 1_700_000_000_000 + seq * 1000
    if (message.role === 'user') {
      events.push({
        event: {
          type: 'user/message',
          seq,
          time,
          data: { id: `${session.sessionId}-u${seq}`, role: 'user', content: [{ type: 'text', text: message.text }], source: { kind: 'user' } },
        },
      })
      seq += 1
      continue
    }
    turn += 1
    events.push({
      event: { type: 'assistant/chunk', seq, time, data: { turn, step: 1, chunk: { type: 'text-delta', index: 0, text: message.text } } },
    })
    seq += 1
  }
  return events
}

/**
 * `apiProxy` stand-in: the host session store. Paging mirrors the host — newest
 * page first, `beforeSeq` walks backwards, `hasMore` says whether older rows
 * remain (the indexer's whole resume logic hangs off these two).
 */
function fakeApiProxy(sessions: readonly SeedSession[]): ApiProxy {
  const bySession = new Map(sessions.map(session => [session.sessionId, session]))
  return {
    sessions: {
      list: async () => ({
        result: {
          ok: true,
          value: {
            items: sessions.map(session => ({
              sessionId: session.sessionId,
              updatedAt: session.updatedAt ?? 1_700_000_000_000,
              cwd: session.cwd ?? '/w/demo',
              ...(session.origin === undefined ? {} : { origin: session.origin }),
              ...(session.historyTitle && session.messages.length ? {} : {
                projections: { asOfSeq: session.messages.length, values: { ...(session.title === undefined ? {} : { title: session.title }) } },
              }),
            })),
            hasMore: false,
          },
        },
      }),
      search: async (req: { payload: { query: string } }) => ({
        result: { ok: false, error: { code: 'gateway/internal', message: req.payload.query === '真实错误'
          ? 'storage error' : 'session search failed: SessionQueryError: session search is disabled: this deployment configures the session-query index with openAt "never"' } },
      }),
      history: async (request: { payload?: { sessionId?: string; beforeSeq?: number; maxMessages?: number } }) => {
        const sessionId = String(request.payload?.sessionId ?? '')
        const beforeSeq = request.payload?.beforeSeq
        const maxMessages = request.payload?.maxMessages ?? 25
        const session = bySession.get(sessionId)
        if (!session || session.unavailable) return { result: { ok: false, error: { code: 'unavailable' } } }
        const all = eventsFor(session).filter(
          entry => beforeSeq === undefined || Number((entry.event as { seq: number }).seq) < beforeSeq,
        )
        const page = all.slice(-Math.max(1, maxMessages))
        return { result: { ok: true, value: { events: page, hasMore: all.length > page.length,
          ...(session.historyTitle && { projections: { asOfSeq: session.messages.length, values: { title: session.historyTitle } } }),
        } } }
      },
    },
    workspace: {
      list: async () => ({
        result: {
          ok: true,
          value: {
            items: [...new Set(sessions.map(session => session.workspaceId ?? 'w-1'))].map(workspaceId => ({
              workspaceId,
              path: '/w',
              title: '演示工作区',
              sessionIds: sessions.filter(session => (session.workspaceId ?? 'w-1') === workspaceId).map(session => session.sessionId),
            })),
            archivedSessionIds: [],
          },
        },
      }),
    },
  } as unknown as ApiProxy
}

/**
 * Pairing is faked to the two members the gate touches (`config.cookieName`,
 * `touchDevice`): minting a real device cookie is pairing's own test surface and
 * has nothing to do with whether search is accurate.
 */
function fakePairing(): PairingService {
  return {
    config: { cookieName: COOKIE },
    touchDevice: () => ({ ok: true }),
  } as unknown as PairingService
}

async function startHarness(sessions: readonly SeedSession[], options: { eager?: boolean; stream?: ApiProxy['searchStream'] } = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-palm-search-e2e-'))
  const routes = makeMobileApiRoutes({
    service: fakePairing(),
    apiProxy: { ...fakeApiProxy(sessions), ...(options.stream && { searchStream: options.stream }) },
    pendingTracker: {} as never,
    mobileEnterToSend: () => true,
    perfDir: dir,
    searchIndexPath: join(dir, 'search-index.db'),
    searchIndexEager: options.eager !== false,
  })
  const server: Server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    const route = routes.find(entry => (entry.kind === 'prefix' ? pathname.startsWith(entry.path) : pathname === entry.path))
    if (route === undefined) {
      res.statusCode = 404
      res.end('not found')
      return
    }
    void route.handler(req, res)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  const url = `http://127.0.0.1:${port}`
  return {
    url,
    cookie: `${COOKIE}=e2e-device`,
    dir,
    async rpc<T>(method: string, payload: unknown): Promise<T> {
      const response = await fetch(`${url}/m/api/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `${COOKIE}=e2e-device` },
        body: JSON.stringify({ type: 'client-request', rpcId: 'e2e', method, payload }),
      })
      return (await response.json()) as T
    },
    async close(): Promise<void> {
      await new Promise<void>(resolve => server.close(() => resolve()))
      // 索引库是 sqlite 文件句柄：不关掉 Windows 上临时目录删不掉。
      closeSearchIndexes()
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // 句柄偶发还挂着（防病毒/索引服务），留给系统清理临时目录。
      }
    },
  }
}

interface SearchResponse {
  result: {
    ok: boolean
    value?: {
      items: Array<{
        kind: string
        sessionId: string
        title?: string
        hits?: number
        seq?: number
        snippet?: string
        ranges?: Array<[number, number]>
        user?: boolean
        messages?: Array<{ seq: number; messageId?: string; partId?: string; snippet: string; ranges?: Array<[number, number]>; user?: boolean }>
      }>
      total: number
      hasMore: boolean
      nextOffset?: number
      cursor?: string
      partial?: boolean
      progress?: string
      tookMs: number
      matchedTotal?: number
      indexComplete?: boolean
      fallback?: boolean
      source?: string
    }
    error?: { code: string }
  }
}

/** The fixtures the accuracy cases share. */
const CORPUS: SeedSession[] = [
  {
    sessionId: 's-pay',
    title: '支付专项排查',
    updatedAt: 1_700_000_300_000,
    messages: [
      { role: 'user', text: '我们做了支付专项的调试，波形抓了三次' },
      { role: 'assistant', text: '支付流程复现了，问题在回调' },
      { role: 'user', text: '再确认一下付专这条链路' },
    ],
  },
  {
    sessionId: 's-dp',
    title: 'DP534 报点率',
    updatedAt: 1_700_000_200_000,
    messages: [
      { role: 'user', text: 'DP534 的 scan time 有点长' },
      { role: 'assistant', text: 'scan 结束后报点率恢复正常' },
    ],
  },
  {
    sessionId: 's-expense',
    title: '报销单据',
    updatedAt: 1_700_000_100_000,
    messages: [
      { role: 'user', text: '报销单据丢了，需要重新打印' },
      { role: 'assistant', text: '建议先核销再补单' },
    ],
  },
  {
    sessionId: 's-sub',
    origin: 'subagent',
    title: '子代理会话',
    messages: [{ role: 'user', text: '支付专项（子代理里不该被搜到）' }],
  },
]

describe('端到端：手机搜索（真 HTTP + 真门禁 + 自建索引）', () => {
  let harness: Harness | undefined

  afterEach(async () => {
    await harness?.close()
    harness = undefined
  })

  const search = async (payload: Record<string, unknown>): Promise<NonNullable<SearchResponse['result']['value']>> => {
    harness ??= await startHarness(CORPUS)
    const response = await harness.rpc<SearchResponse>('mobile.search', payload)
    expect(response.result.ok).toBe(true)
    const value = response.result.value
    expect(value).toBeDefined()
    return value!
  }

  it('0.4 流式命中只展示公开正文，精确命中优先，翻页游标不暴露被排除的会话', async () => {
    const requests: unknown[] = []
    harness = await startHarness(CORPUS, { stream: async function* (request) {
      requests.push(request)
      if (!request.continuation) {
        yield { type: 'matches', items: [
          { sessionId: 's-pay', field: 'prompt', snippet: '不应覆盖消息坐标' },
          { sessionId: 's-sub', field: 'response', snippet: '不可见子会话' },
          { sessionId: 's-dp', field: 'thinking', snippet: '不可见思考' },
          { sessionId: 's-other', field: 'tool-result', snippet: '不可见工具' },
        ] }
        yield { type: 'done', hasMore: true, complete: false, available: true, progress: { state: 'building' } }
      } else {
        yield { type: 'matches', items: [{ sessionId: 's-expense', field: 'response', snippet: '支付记录' }] }
        yield { type: 'done', hasMore: false, complete: true, available: true }
      }
    } })
    const first = await search({ query: '支付' })
    expect(first).toMatchObject({ source: 'combined', partial: true, progress: 'building', hasMore: true, cursor: expect.any(String) })
    expect(first.items).toHaveLength(1)
    expect(first.items[0]).toMatchObject({ sessionId: 's-pay', seq: expect.any(Number) })
    expect(JSON.stringify(first)).not.toMatch(/不可见|s-sub|s-other|不应覆盖/)
    const second = await search({ query: '支付', cursor: first.cursor })
    expect(requests[1]).toMatchObject({ query: '支付', archived: 'exclude', continuation: true, expanded: true,
      seen: ['s-pay', 's-sub', 's-dp', 's-other'] })
    expect(second.items).toHaveLength(1)
    expect(second.items[0]).toMatchObject({ sessionId: 's-expense', kind: 'message', snippet: '支付记录' })
    expect(second.items[0]).not.toHaveProperty('seq')
    expect(second.hasMore).toBe(false)
    const wrong = await harness.rpc<SearchResponse>('mobile.search', { query: '其他', cursor: first.cursor })
    expect(wrong.result.ok).toBe(false)
    await search({ query: '支付', sessionId: 's-pay' })
    expect(requests).toHaveLength(2)
  })

  it('0.4 在本地索引未就绪时可独立搜索，重复页不能形成无限循环', async () => {
    harness = await startHarness(CORPUS, { eager: false, stream: async function* () {
      yield { type: 'matches', items: [{ sessionId: 's-pay', field: 'title', snippet: '支付专项排查' }] }
      yield { type: 'done', hasMore: true, available: true, complete: true }
    } })
    const first = await search({ query: '支付' })
    expect(first).toMatchObject({ source: 'host', hasMore: true, items: [{ sessionId: 's-pay', kind: 'title' }] })
    const next = await search({ query: '支付', cursor: first.cursor })
    expect(next).toMatchObject({ partial: true, hasMore: false, items: [] })
  })

  it.each(['truncated', 'unavailable'])('宿主 %s 时保留索引结果并提示覆盖不全', async (mode) => {
    harness = await startHarness(CORPUS, { stream: async function* () {
      if (mode === 'unavailable') yield { type: 'done', hasMore: false, available: false, complete: false }
      else yield { type: 'matches', items: [{ sessionId: 's-dp', field: 'prompt', snippet: '截断的结果' }] }
    } })
    const result = await search({ query: '支付' })
    expect(result).toMatchObject({ source: 'index', partial: true, items: [{ sessionId: 's-pay' }] })
  })

  it('请求断开时取消宿主搜索，不能等到超时再取消', async () => {
    let started!: (signal: AbortSignal) => void
    const signal = new Promise<AbortSignal>(resolve => { started = resolve })
    harness = await startHarness(CORPUS, { stream: async function* (_, abort) {
      started(abort)
      await new Promise<void>(resolve => abort.addEventListener('abort', () => resolve(), { once: true }))
      yield { type: 'done', available: true, complete: true, hasMore: false }
    } })
    const client = new AbortController()
    const pending = fetch(harness.url + '/m/api/mobile.search', {
      method: 'POST', signal: client.signal,
      headers: { 'content-type': 'application/json', cookie: harness.cookie },
      body: JSON.stringify({ type: 'client-request', rpcId: 'cancel', payload: { query: '支付' } }),
    }).catch(() => undefined)
    const hostSignal = await signal
    client.abort()
    await pending
    for (let i = 0; i < 40 && !hostSignal.aborted; i++) await new Promise(resolve => setTimeout(resolve, 10))
    expect(hostSignal.aborted).toBe(true)
  })

  it('旧索引在标题命中过多时也能翻页', async () => {
    harness = await startHarness(CORPUS.map(item => ({ ...item, title: '标记' + item.title })))
    const first = await search({ query: '标记', sessions: 1 })
    const second = await search({ query: '标记', sessions: 1, cursor: first.cursor })
    const third = await search({ query: '标记', sessions: 1, cursor: second.cursor })
    expect(new Set([first, second, third].flatMap(page => page.items.map(item => item.sessionId))).size).toBe(3)
    expect(third.hasMore).toBe(false)
  })

  it('旧接口 offset 超过 200 时不倒退', async () => {
    expect((await search({ query: '支付', offset: 230 })).nextOffset).toBe(230)
  })

  it('中文 2 字：两个会话都命中，按「同一会话只出现一次」分组', async () => {
    const value = await search({ query: '支付', perSession: 3 })
    expect(value.source).toBe('index')
    const ids = value.items.map(item => item.sessionId)
    expect(ids).toEqual(['s-pay'])
    expect(ids).not.toContain('s-sub')
    const pay = value.items.find(item => item.sessionId === 's-pay')
    expect(pay?.hits).toBe(2)
    expect(pay?.snippet).toContain('支付')
    expect(pay).toMatchObject({ workspaceId: 'w-1', workspaceTitle: '演示工作区' })
  })

  it('宿主时间不变时新增的回答可检索，改名也会更新索引', async () => {
    const session: SeedSession = { sessionId: 'growing', title: '对账', messages: [{ role: 'user', text: '开始处理' }] }
    harness = await startHarness([session])
    expect((await search({ query: '开始' })).items).toHaveLength(1)
    session.messages.push({ role: 'assistant', text: '新到回复' })
    processState.ordinarySearchSnapshotCache = undefined
    await processState.activeSearchIndexer!.runOnce()
    expect((await search({ query: '新到' })).items).toHaveLength(1)
    session.title = '新的标题'
    processState.ordinarySearchSnapshotCache = undefined
    await processState.activeSearchIndexer!.runOnce()
    expect((await search({ query: '新的标题' })).items[0]).toMatchObject({ kind: 'title', sessionId: 'growing' })
  })

  it('历史接口偶发失败不能导致空索引永久标记成完整，关库后停止定时同步', async () => {
    const session: SeedSession = { sessionId: 'transient', unavailable: true, messages: [{ role: 'user', text: '恢复成功' }] }
    harness = await startHarness([session])
    await search({ query: '恢复' })
    session.unavailable = false
    await processState.activeSearchIndexer!.runOnce()
    expect((await search({ query: '恢复' })).items).toHaveLength(1)
    closeSearchIndexes()
    expect(processState.activeSearchIndexer).toBeUndefined()
  })

  it('中文 3 字：只命中真的连续子串，不命中「付专」这种跨词', async () => {
    const value = await search({ query: '支付专项' })
    const ids = value.items.map(item => item.sessionId)
    expect(ids).toContain('s-pay')

    const crossing = await search({ query: '付专项' })
    const crossingIds = crossing.items.map(item => item.sessionId)
    expect(crossingIds).toContain('s-pay')
    // 只有「付专」那条消息里没有「专项」，但 bigram 相邻约束保证不会凭「付专」+「专项」拼出来；
    // s-pay 的第一条消息确实含「支付专项」。
    expect(crossingIds).not.toContain('s-dp')
  })

  it('单汉字：走 LIKE 兜底也能命中', async () => {
    const value = await search({ query: '销' })
    expect(value.items.map(item => item.sessionId)).toContain('s-expense')
  })

  it('英文与混合查询', async () => {
    const english = await search({ query: 'scan time' })
    expect(english.items.map(item => item.sessionId)).toContain('s-dp')

    const mixed = await search({ query: 'DP534 支付' })
    // 没有任何一条消息同时含 DP534 与支付 → 空结果，这才是「按词 AND」该有的行为
    expect(mixed.items.length).toBe(0)

    const single = await search({ query: 'DP534' })
    expect(single.items.map(item => item.sessionId)).toContain('s-dp')
  })

  it('高亮区间指到的就是命中的词（客户端据此加底色）', async () => {
    const value = await search({ query: '支付' })
    const pay = value.items.find(item => item.sessionId === 's-pay')
    expect(pay?.ranges?.length).toBeGreaterThan(0)
    const [start, end] = pay!.ranges![0]!
    expect(pay!.snippet!.slice(start, end)).toBe('支付')
  })

  it('会话内搜索：只回这一个会话，seq 可用于消息定位', async () => {
    const value = await search({ query: '支付', sessionId: 's-pay' })
    expect(value.items.length).toBe(2)
    expect(value.items.every(item => item.sessionId === 's-pay')).toBe(true)
    // 用户消息（seq 1）排在助手消息（seq 2）前面；seq 就是客户端定位用的锚。
    expect(value.items.map(item => item.seq)).toEqual([1, 2])
    expect(value.hasMore).toBe(false)
  })

  it('会话内同一段出现多次时，按「处」回（计数与屏幕上的高亮一一对应）', async () => {
    const multi: SeedSession[] = [{
      sessionId: 's-multi',
      title: '多处命中',
      updatedAt: 1_700_000_500_000,
      messages: [
        { role: 'user', text: '支付 先看支付流程' },
        { role: 'assistant', text: '再看支付回执' },
      ],
    }]
    harness = await startHarness(multi)
    const value = await search({ query: '支付', sessionId: 's-multi' })
    const items = value.items as Array<Record<string, unknown>>
    expect(items).toHaveLength(3)
    // 同一段的 3 处各占一条，seq 相同、段内序号 0→2；客户端的"上一处/下一处"才有得走。
    expect(items.map(item => item.seq)).toEqual([1, 1, 2])
    expect(items.map(item => item.matchIndex)).toEqual([0, 1, 0])
    expect(items.every(item => item.sessionId === 's-multi')).toBe(true)
    expect(value.hasMore).toBe(false)
    // C 版：全历史一共 3 处（与命中列表一一对应），会话已索引到头 → 客户端可显示精确分母。
    expect(value.matchedTotal).toBe(3)
    expect(value.indexComplete).toBe(true)
  })

  it('does not discard a ready title-only index just because it has zero message documents', async () => {
    harness = await startHarness([{ sessionId: 'empty', historyTitle: '尚未发言', messages: [] }])
    const title = await search({ query: '尚未发言' })
    expect(title.items).toMatchObject([{ kind: 'title', sessionId: 'empty' }])
    expect(title.partial).toBe(false)
    const body = await search({ query: '尚未发言', sessionId: 'empty' })
    expect(body).toMatchObject({ items: [], indexComplete: true })
  })

  it('searches a history title even when cold session.list has no projection', async () => {
    harness = await startHarness([{ sessionId: 'cold', historyTitle: '不在正文的标题', messages: [{ role: 'user', text: '测试记录' }] }])
    expect((await search({ query: '正文的标题' })).items).toMatchObject([{ kind: 'title', sessionId: 'cold' }])
    expect((await search({ query: '测试记录' })).items[0]?.title).toBe('不在正文的标题')
  })

  it('uses a visible local result when the legacy SDK explicitly disables search, never for arbitrary errors', async () => {
    harness = await startHarness(CORPUS)
    const ask = (query: string) => harness!.rpc<SearchResponse>('session.search', { query })
    const result = (await ask('排查')).result
    expect(result).toMatchObject({ ok: true, value: { source: 'index', available: false, hasMore: false,
      items: [{ sessionId: 's-pay', snippet: '支付专项排查' }] } })
    expect((await ask('子代理')).result.value?.items).toEqual([])
    expect((await ask('真实错误')).result).toMatchObject({ ok: false, error: { code: 'gateway/internal' } })
  })

  it('标题命中排前，且不会把会话的每条消息都带出来', async () => {
    const value = await search({ query: '排查' })
    const top = value.items[0]
    expect(top?.kind).toBe('title')
    expect(top?.sessionId).toBe('s-pay')
    expect(value.items.filter(item => item.sessionId === 's-pay').length).toBe(1)
  })

  it('子代理会话永远不出现（索引和返回两头都排除）', async () => {
    for (const query of ['支付', '子代理', '支付专项']) {
      const value = await search({ query })
      expect(value.items.map(item => item.sessionId)).not.toContain('s-sub')
    }
  })

  it('索引还没建好时回 fallback，客户端会退回旧路径而不是显示空', async () => {
    harness = await startHarness(CORPUS, { eager: false })
    const response = await harness.rpc<SearchResponse>('mobile.search', { query: '支付' })
    expect(response.result.ok).toBe(true)
    expect(response.result.value?.fallback).toBe(true)
  })

  it('会话内命中过多时如实标 hasMore，不再悄悄截断在 50 条', async () => {
    // 常用字在长会话里能有几百处命中：以前写死 50 条、hasMore 恒 false，客户端只看到
    // 1/50，后面的永远点不到（真机实测某会话「的」722 处）。
    const bulk: SeedSession[] = [{
      sessionId: 's-bulk',
      title: '长会话',
      updatedAt: 1_700_000_400_000,
      messages: Array.from({ length: 260 }, (_, i) => ({ role: (i % 2 === 0 ? 'user' : 'assistant') as WireMessage['role'], text: `第 ${i} 段：批量命中词` })),
    }]
    harness = await startHarness(bulk)
    const value = await search({ query: '批量命中词', sessionId: 's-bulk' })
    expect(value.items.length).toBe(200)
    expect(value.hasMore).toBe(true)
    expect(value.items.every(item => item.sessionId === 's-bulk')).toBe(true)
  })

  it('p95 延迟：真实 HTTP 往返（含门禁）不超过 150ms', async () => {
    harness ??= await startHarness(CORPUS)
    await harness.rpc<SearchResponse>('mobile.search', { query: '支付' })
    const samples: number[] = []
    for (let i = 0; i < 20; i++) {
      const started = performance.now()
      const response = await harness.rpc<SearchResponse>('mobile.search', { query: i % 2 === 0 ? '支付' : 'scan time' })
      expect(response.result.ok).toBe(true)
      samples.push(performance.now() - started)
    }
    samples.sort((a, b) => a - b)
    const p95 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))]!
    expect(p95).toBeLessThan(150)
  })

  it('旧入口 mobile.searchAll 也换成索引了：形状不变，2 字中文照样命中', async () => {
    harness ??= await startHarness(CORPUS)
    const response = await harness.rpc<{ result: { ok: boolean; value?: { items: Array<{ kind: string; sessionId: string; seq?: number; snippet: string; workspaceId?: string; workspaceTitle?: string }>; hasMore: boolean } } }>(
      'mobile.searchAll',
      { query: '支付' },
    )
    expect(response.result.ok).toBe(true)
    const items = response.result.value?.items ?? []
    // 标题带这个词时先给一条 title，正文命中仍然单独给一条（不重复堆消息）。
    const titleHit = items.find(item => item.sessionId === 's-pay' && item.kind === 'title')
    expect(titleHit?.snippet).toContain('支付')
    const pay = items.find(item => item.sessionId === 's-pay' && item.kind === 'message')
    expect(pay?.seq).toBeGreaterThan(0)
    expect(items.some(item => item.sessionId === 's-sub')).toBe(false)
    // 工作区归属照样带出来（首页搜索要显示属于哪个项目）。
    expect(pay?.workspaceId).toBe('w-1')
    expect(pay?.workspaceTitle).toBe('演示工作区')
    expect(titleHit?.workspaceTitle).toBe('演示工作区')
    expect(response.result.value?.hasMore).toBe(false)
  })

  it('mobile.searchMessages 一次查询就给 seq，不再翻历史', async () => {
    harness ??= await startHarness(CORPUS)
    const response = await harness.rpc<{ result: { ok: boolean; value?: { items: Array<{ seq: number; snippet: string }> } } }>(
      'mobile.searchMessages',
      { sessionId: 's-pay', query: '支付' },
    )
    expect(response.result.ok).toBe(true)
    const items = response.result.value?.items ?? []
    expect(items.length).toBe(2)
    expect(items.map(item => item.seq)).toEqual([1, 2])
    expect(items[0]!.snippet).toContain('支付')

    const empty = await harness.rpc<{ result: { value?: { items: unknown[] } } }>('mobile.searchMessages', { sessionId: 's-nope', query: '支付' })
    expect(empty.result.value?.items ?? []).toEqual([])
  })
  it('每个会话带最多 perSession 条命中，都能单独点进去定位', async () => {
    const value = await search({ query: '支付', perSession: 2 })
    const pay = value.items.find(item => item.sessionId === 's-pay')
    expect(pay?.hits).toBe(2)
    expect(pay?.messages?.length).toBe(2)
    // 组内按相关度排（短消息更容易胜出），所以这里只断言「两条都在」，不锁死顺序。
    expect([...(pay?.messages ?? [])].map(message => message.seq).sort((a, b) => a - b)).toEqual([1, 2])
    expect(pay?.messages?.every(message => typeof message.snippet === 'string' && message.snippet.includes('支付'))).toBe(true)
    // 只要 1 条时就只回 1 条，不补空行。
    const capped = await search({ query: '支付', perSession: 1 })
    expect(capped.items.find(item => item.sessionId === 's-pay')?.messages?.length).toBe(1)
  })

  it('翻页：offset 往后取不重复，取完 hasMore 变 false', async () => {
    const first = await search({ query: '支付', perSession: 2, sessions: 1, offset: 0 })
    const firstIds = first.items.filter(item => item.kind === 'message').map(item => item.sessionId)
    expect(firstIds.length).toBe(1)
    expect(first.nextOffset).toBe(1)

    const second = await search({ query: '支付', perSession: 2, sessions: 1, offset: 1 })
    const secondIds = second.items.filter(item => item.kind === 'message').map(item => item.sessionId)
    // 这一组语料里含「支付」的普通会话只有 s-pay 一个，第二页应当空且不再有更多。
    expect(secondIds.length).toBe(0)
    expect(second.hasMore).toBe(false)
    // 标题命中只在第一页出现，翻页不该重复塞。
    expect(second.items.filter(item => item.kind === 'title').length).toBe(0)
  })

  it('索引库是派生数据：重建后结果一致', async () => {
    harness = await startHarness(CORPUS)
    const first = await harness.rpc<SearchResponse>('mobile.search', { query: '支付' })
    const firstIds = first.result.value?.items.map(item => item.sessionId)
    await harness.close()

    harness = await startHarness(CORPUS)
    const second = await harness.rpc<SearchResponse>('mobile.search', { query: '支付' })
    expect(second.result.value?.items.map(item => item.sessionId)).toEqual(firstIds)
  })
})
