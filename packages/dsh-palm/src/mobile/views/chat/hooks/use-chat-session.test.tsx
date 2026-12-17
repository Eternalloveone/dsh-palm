// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useChatSession } from './use-chat-session.ts'
import type { RenderMessage } from '../../../render/messages.ts'

function row(id: string, seq = 1, overrides: Partial<RenderMessage> = {}): RenderMessage {
  return { id, role: 'assistant', text: id, seq, ...overrides } as RenderMessage
}

describe('useChatSession', () => {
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
