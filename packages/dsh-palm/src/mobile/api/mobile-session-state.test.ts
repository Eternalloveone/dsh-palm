// @vitest-environment node
/**
 * 首屏快照的两个契约（根治第 1 阶段）。
 *
 * 1. `entryReadOptions`：客户端传什么都不能把宿主读爆（0 / 负数 / NaN / 天文数字）。
 * 2. `mobile.sessionState` 带 `maxRows` 之后，**一次请求**就把首屏要的东西都带回来
 *    （行、hasMore、队列、回合、目标、投影）—— 客户端不必再并发 logTail + goal + queue。
 *
 * 第 2 条用隔离的多帧 zstd 日志，避免读取开发机个人数据并保证 CI 也会跑。
 */
import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { zstdCompressSync } from 'node:zlib'
import { resetLogPathCache } from '../../mobile-log-source.ts'
import { join } from 'node:path'
import type { ServerResponse } from 'node:http'
import { entryReadOptions, mobileSessionState } from './mobile-session-state.ts'

describe('entryReadOptions（首屏窗口参数的夹范围）', () => {
  it('没传：两个字段都不出现（宿主用自己的默认值）', () => {
    expect(entryReadOptions(undefined)).toEqual({})
    expect(entryReadOptions({})).toEqual({})
  })

  it('行数夹在 1~400', () => {
    expect(entryReadOptions({ maxRows: 0 }).maxRows).toBe(1)
    expect(entryReadOptions({ maxRows: -5 }).maxRows).toBe(1)
    expect(entryReadOptions({ maxRows: 1e9 }).maxRows).toBe(400)
    expect(entryReadOptions({ maxRows: 120.4 }).maxRows).toBe(120)
  })

  it('窗口夹在 128 KB~1 MB', () => {
    expect(entryReadOptions({ windowBytes: 1 }).windowBytes).toBe(128 * 1024)
    expect(entryReadOptions({ windowBytes: 1e12 }).windowBytes).toBe(1024 * 1024)
    expect(entryReadOptions({ windowBytes: 512 * 1024 }).windowBytes).toBe(512 * 1024)
  })

  it('非法类型（字符串 / NaN / null）当作没传', () => {
    expect(entryReadOptions({ maxRows: '120' }).maxRows).toBeUndefined()
    expect(entryReadOptions({ maxRows: Number.NaN }).maxRows).toBeUndefined()
    expect(entryReadOptions({ maxRows: null }).maxRows).toBeUndefined()
    expect(entryReadOptions({ windowBytes: '1MB' }).windowBytes).toBeUndefined()
  })
})

/** 多个压缩帧，展开后超过 512 KiB。只放可见消息便于逐条核对首屏边界。 */
function longSession(home: string): string {
  const sessionId = 'mobile-session-state-regression'
  const folder = join(home, 'sessions', 'qa-workspace', sessionId)
  mkdirSync(folder, { recursive: true })
  const frames = Array.from({ length: 12 }, (_, frame) => {
    const rows = Array.from({ length: 60 }, (_, i) => {
      const seq = frame * 60 + i + 1
      return JSON.stringify({ type: 'user/message', surfaceOp: 'append', time: 100_000 + seq, seq, data: {
        role: 'user', id: 'row-' + seq, content: [{ type: 'text', text: '记录 ' + seq + ' ' + '正文'.repeat(150) }],
      } })
    })
    return zstdCompressSync(Buffer.from(rows.join('\n') + '\n'))
  })
  writeFileSync(join(folder, 'session.v4.jsonl.zstd'), Buffer.concat(frames))
  return sessionId
}
/** 极简 res：收集 writeJson 写出的响应体。 */
function captureResponse(): { res: ServerResponse; body: () => Record<string, unknown> } {
  const chunks: string[] = []
  const res = {
    statusCode: 200,
    setHeader: () => res,
    writeHead: () => res,
    end: (chunk?: string) => { if (typeof chunk === 'string') chunks.push(chunk) },
    write: (chunk?: string) => { if (typeof chunk === 'string') chunks.push(chunk) },
  } as unknown as ServerResponse
  return {
    res,
    body: () => JSON.parse(chunks.join('')) as Record<string, unknown>,
  }
}

describe('新会话日志尚未写盘', () => {
  it('无本地 agents 时沿用 SDK 状态，区分空队列、未激活和过期样本', async () => {
    for (const mode of ['active', 'inactive', 'late']) {
      const { res, body } = captureResponse()
      const active = mode !== 'inactive'
      const readState = vi.fn(async () => ({
        active, running: active, pendingInput: ['approval'], cursor: mode === 'late' ? 4 : 10,
        queue: active ? [{ id: 'sdk', placement: 'queued', rpcId: 'req1', content: [{ type: 'text', text: '现场' }] }] : null,
      }))
      await mobileSessionState({
        res, rpcId: 'state', parsed: { payload: { sessionId: 'sdk-only' } },
        deps: { chatWindows: { tail: async () => ({ source: 'events', rows: [], maxSeq: 9, hasMore: false }) } },
        apiProxy: { capabilities: () => ({ history: 'events', state: true, resumeQueue: true }), readState },
      })
      expect(body()).toMatchObject({ result: { value: mode === 'active'
        ? { queue: [{ id: 'sdk', requestId: 'req1', text: '现场' }], turn: { running: true }, pendingInput: ['approval'], stateSeq: 10 }
        : { queue: [], queueKnown: false, turn: { running: false } } } })
    }
  })

  it('运行中的队列从 deps.agents 读取，在历史投影之前生效', async () => {
    const { res, body } = captureResponse()
    const tail = async () => ({ rows: [], maxSeq: 0, hasMore: false })
    const agents = { get: () => ({ inbox: { nextTurn: [{ id: 'live', content: [{ type: 'text', text: '现场' }] }] } }) }
    const history = vi.fn()
    await mobileSessionState({
      res, rpcId: 'q', parsed: { payload: { sessionId: 'no-disk' } },
      deps: { chatWindows: { tail }, agents }, apiProxy: { sessions: { history } },
    })
    expect(body()).toMatchObject({ result: { value: { queue: [{ id: 'live', text: '现场' }] } } })
    expect(history).not.toHaveBeenCalled()
  })

  it('从宿主窗口取首屏，保持空会话和不存在的会话可区分', async () => {
    for (const available of [true, false]) {
      const { res, body } = captureResponse()
      const tail = async (id: string, max: number) => {
        if (!available || id !== 'session-not-on-disk' || max !== 30) throw new Error('not found')
        return { rows: [], hasMore: false, maxSeq: 3 }
      }
      await mobileSessionState({
        res, rpcId: 'opening', parsed: { payload: { sessionId: 'session-not-on-disk', maxRows: 30 } },
        deps: { chatWindows: { tail } }, apiProxy: {},
      })
      expect(body()).toMatchObject({ result: available
        ? { ok: true, value: { rows: [], maxSeq: 3, hasMore: false } }
        : { ok: false, error: { code: 'unavailable' } } })
    }
  })
})

describe('首屏一次拿全（隔离的压缩日志）', () => {
  it('SDK 优先沿同一切面读取行、目标和队列；失败时标明降级来源', async ({ onTestFinished }) => {
    const home = mkdtempSync(join(tmpdir(), 'palm-sdk-'))
    vi.stubEnv('DSH_HOME', home)
    resetLogPathCache()
    onTestFinished(() => {
      resetLogPathCache()
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    })
    const sessionId = longSession(home)
    const history = vi.fn()
    const apiProxy = { capabilities: () => ({ history: 'events' }), sessions: { history } }
    const tail = vi.fn(async () => ({
      source: 'events' as const, throughSeq: 725, rows: [], maxSeq: 725, hasMore: false,
      projections: { asOfSeq: 725, values: { inbox: { 'next-turn': [] }, goal: { current: 'sdk' } } },
    }))
    const read = async () => {
      const { res, body } = captureResponse()
      await mobileSessionState({
        res, rpcId: 'sdk', parsed: { payload: { sessionId, maxRows: 30, fresh: true } },
        deps: { chatWindows: { tail } }, apiProxy,
      })
      return body()
    }
    expect(await read()).toMatchObject({ result: { ok: true, value: {
      rows: [], source: 'events', throughSeq: 725, maxSeq: 725, goal: { current: 'sdk' }, queue: [],
    } } })
    expect(history).not.toHaveBeenCalled()
    tail.mockRejectedValueOnce(new Error('unavailable'))
    expect(await read()).toMatchObject({ result: { ok: true, value: {
      source: 'log', maxSeq: 720, throughSeq: 720, stale: true,
    } } })
  })

  it('一次 sessionState 带回行 + hasMore + 队列 + 回合 + 目标', async ({ onTestFinished }) => {
    const home = mkdtempSync(join(tmpdir(), 'palm-entry-'))
    vi.stubEnv('DSH_HOME', home)
    resetLogPathCache()
    onTestFinished(() => {
      resetLogPathCache()
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    })
    const sessionId = longSession(home)
    const { res, body } = captureResponse()
    await mobileSessionState({
      res,
      parsed: { payload: { sessionId, maxRows: 120, windowBytes: 512 * 1024 } },
      rpcId: 'test-entry',
      deps: {},
      apiProxy: {
        sessions: {
          // 目标现读那条路（wantsFresh 才走）：这里让它直接失败，走快照。
          history: async () => ({ result: { ok: false } }),
        },
      },
    } as never)

    const payload = body() as { result?: { ok?: boolean; value?: Record<string, unknown> } }
    const value = payload.result?.value
    expect(payload.result?.ok, JSON.stringify(payload).slice(0, 300)).toBe(true)
    expect(value).toBeDefined()
    if (value === undefined) return

    const rows = value['rows'] as Array<{ seq: number }>
    expect(rows.map(row => row.seq)).toEqual(Array.from({ length: 120 }, (_, index) => index + 601))
    expect(value['maxSeq']).toBe(720)
    expect(value['hasMore']).toBe(true)
    expect(Array.isArray(value['queue'])).toBe(true)
    expect(value['turn']).toBeDefined()
    expect('goal' in value).toBe(true)
    expect(typeof value['asOf']).toBe('number')
  }, 30_000)
})
