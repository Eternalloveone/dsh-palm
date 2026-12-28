// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useChatSession } from './use-chat-session.ts'
import { EventFolder, type RenderMessage, type WireEvent } from '../../../render/messages.ts'
import { isTailUpdate } from '../../../render/row-change.ts'

function row(id: string, seq = 1, overrides: Partial<RenderMessage> = {}): RenderMessage {
  return { id, role: 'assistant', text: id, seq, ...overrides } as RenderMessage
}

describe('useChatSession', () => {
  it('独立助手行逐帧增长时复用已完成历史，旧行引用变化时仍重新投影', () => {
    let reads = 0
    const history: RenderMessage[] = Array.from({ length: 400 }, (_, i) => ({
      get kind() { reads += 1; return 'user' as const }, id: 'u' + i, text: '之前的消息', seq: i + 1, time: 1,
    }))
    const { result } = renderHook(() => useChatSession({ sessionId: 's', initialRows: [], getOpenTurn: () => 12 }))
    const line = (seq: number): RenderMessage => ({
      kind: 'assistant', turn: 12, step: 0, id: 'a', time: seq, seq, text: '答'.repeat(seq - 400), pending: true,
    })
    act(() => result.current.commitRows([...history, line(401)]))
    const first = result.current.rows[0]
    reads = 0
    for (let seq = 402; seq < 422; seq++) act(() => result.current.commitRows([...history, line(seq)]))
    expect(reads).toBe(0)
    expect(result.current.rows[0]).toBe(first)
    expect(result.current.rows.at(-1)?.text).toBe('答'.repeat(21))
    const changed = history.slice()
    changed[80] = { ...changed[80]!, text: '之前的消息已更新' }
    act(() => result.current.commitRows([...changed, line(422)]))
    expect(result.current.rows[80]?.text).toBe('之前的消息已更新')
  })

  it('真实流经 EventFolder 和提交点后仍保留增量证据，补页和工具切换会使它失效', () => {
    const history: RenderMessage[] = Array.from({ length: 400 }, (_, i) => ({
      kind: 'user', id: 'u' + i, text: '历史', time: i, seq: i + 2,
    }))
    const folder = new EventFolder(history, 401)
    const model = renderHook(() => useChatSession({ sessionId: 's', initialRows: [], getOpenTurn: () => 12 }))
    const full = renderHook(() => useChatSession({ sessionId: 's', initialRows: [], getOpenTurn: () => 12, incremental: false }))
    let seq = 401
    const apply = (type: string, data: unknown) => {
      const before = model.result.current.rows
      const rows = folder.fold([{ type, data, seq: ++seq, time: seq } as WireEvent])
      act(() => {
        model.result.current.commitRows(rows)
        full.result.current.commitRows(rows)
      })
      expect(model.result.current.rows).toEqual(full.result.current.rows)
      return isTailUpdate(before, model.result.current.rows)
    }
    const chunk = () => apply('assistant/chunk', { turn: 12, step: 0, chunk: { index: 0, type: 'text-delta', text: '文' } })
    apply('turn/start', { turn: 12 })
    expect(chunk()).toBe(false)
    for (let i = 0; i < 20; i++) expect(chunk()).toBe(true)
    folder.prepend([{ kind: 'user', seq: 1, time: 1, text: '更早', id: 'older' }])
    expect(chunk()).toBe(false)
    expect(model.result.current.rows[0]?.id).toBe('older')
    expect(chunk()).toBe(true)
    expect(apply('tool/call', { turn: 12, step: 0, callId: 'c', name: 'read', arguments: '{}' })).toBe(false)
    expect(chunk()).toBe(false)
  })

  it.each([true, false])('真实事件流与强制全量提交逐帧一致，包括工具、第二步与收工，merge=%s', merge => {
    const options = { sessionId: 's', initialRows: [], getOpenTurn: () => 5 }
    const optimized = renderHook(() => useChatSession(options))
    const rebuilt = renderHook(() => useChatSession({ ...options, incremental: false }))
    const folder = new EventFolder()
    let seq = 0
    const feed = (type: string, data: unknown) => {
      const rows = folder.fold([{ type, data, seq: ++seq, time: seq } as WireEvent])
      act(() => {
        optimized.result.current.commitRows(rows, { merge })
        rebuilt.result.current.commitRows(rows.map(row => ({ ...row })), { merge })
      })
      expect(optimized.result.current.rows).toEqual(rebuilt.result.current.rows)
    }
    for (let turn = 1; turn <= 5; turn++) {
      feed('user/message', { id: 'u' + turn, role: 'user', content: [{ type: 'text', text: '测试' }] })
      feed('turn/start', { turn })
      for (let i = 0; i < 12; i++) {
        feed('assistant/chunk', { turn, step: 0, chunk: { index: 0, type: i < 3 ? 'reasoning-delta' : 'text-delta', text: String(i) } })
      }
      feed('tool/call', { turn, step: 0, callId: 'c' + turn, name: 'read', arguments: '{}' })
      feed('tool/result', { turn, step: 0, callId: 'c' + turn, output: 'done' })
      feed('assistant/chunk', { turn, step: 1, chunk: { index: 0, type: 'text-delta', text: '第二步' } })
      feed('assistant/message', { turn, step: 1, message: { id: 'a' + turn, role: 'assistant', content: [{ type: 'text', text: '结论' }] } })
      feed('turn/end', { turn })
    }
  })

  it('drops late row commits from a previous visit, including A → B → A', () => {
    const { result, rerender } = renderHook((sessionId: string) => useChatSession({
      sessionId, initialRows: [row(sessionId)], getOpenTurn: () => undefined,
    }), { initialProps: 'a' })
    const late = result.current.commitRows
    rerender('b')
    act(() => late([row('stale', 2)], { merge: false }))
    expect(result.current.rows.map(r => r.id)).toEqual(['b'])
    rerender('a')
    act(() => late([row('stale', 2)]))
    expect(result.current.rows.map(r => r.id)).toEqual(['a'])
    act(() => result.current.commitRows([row('fresh', 2)], { merge: false }))
    expect(result.current.rows.map(r => r.id)).toEqual(['fresh'])
  })

  it('starts from the given rows and commits a functional update', () => {
    const { result } = renderHook(() => useChatSession({
      sessionId: 's-1',
      initialRows: [row('a', 1)],
      getOpenTurn: () => undefined,
    }))
    expect(result.current.rows.map(entry => entry.id)).toEqual(['a'])

    act(() => {
      result.current.commitRows(previous => [...previous, row('b', 2)])
    })
    expect(result.current.rows.map(entry => entry.id)).toEqual(['a', 'b'])
  })

  it('重复提交同一帧复用行数组', () => {
    const initialRows: RenderMessage[] = [{ kind: 'user', id: 'u', seq: 1, time: 1, text: 'a' }]
    const { result } = renderHook(() => useChatSession({ sessionId: 'a', initialRows, getOpenTurn: () => undefined }))
    act(() => result.current.commitRows(initialRows.slice()))
    expect(result.current.rows).toBe(initialRows)
  })

  it('相同的流快照不重复遍历历史，回合变化仍重新投影', () => {
    let reads = 0
    let openTurn: number | undefined = 1
    const snapshot: RenderMessage[] = Array.from({ length: 100 }, (_, index) => ({
      get kind() { reads += 1; return 'user' as const }, id: `u${index}`, time: index, text: 'hello', seq: index + 1,
    }))
    const { result } = renderHook(() => useChatSession({ sessionId: 'a', initialRows: [], getOpenTurn: () => openTurn }))
    act(() => result.current.commitRows(snapshot))
    expect(reads).toBeGreaterThan(100)
    reads = 0
    act(() => result.current.commitRows(snapshot))
    expect(reads).toBe(0)
    openTurn = 2
    act(() => result.current.commitRows(snapshot))
    expect(reads).toBeGreaterThan(100)
  })

  it('dedupes by id on a union commit', () => {
    const { result } = renderHook(() => useChatSession({
      sessionId: 's-1',
      initialRows: [row('a', 1)],
      getOpenTurn: () => undefined,
    }))
    act(() => {
      result.current.commitRows([row('a', 1), row('b', 2)])
    })
    expect(result.current.rows.map(entry => entry.id)).toEqual(['a', 'b'])
  })

  it('replaces the list when merge is false', () => {
    const { result } = renderHook(() => useChatSession({
      sessionId: 's-1',
      initialRows: [row('a', 1), row('b', 2)],
      getOpenTurn: () => undefined,
    }))
    act(() => {
      result.current.commitRows([row('c', 3)], { merge: false })
    })
    expect(result.current.rows.map(entry => entry.id)).toEqual(['c'])
  })

  it('passes the open turn to the fold (rows without a turn stay attributed)', () => {
    const { result } = renderHook(() => useChatSession({
      sessionId: 's-1',
      initialRows: [],
      getOpenTurn: () => 7,
    }))
    act(() => {
      result.current.commitRows([row('stream', 1)])
    })
    expect(result.current.rows).toHaveLength(1)
  })
})
