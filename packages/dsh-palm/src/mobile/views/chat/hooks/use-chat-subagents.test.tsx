// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { useChatSubagents } from './use-chat-subagents.ts'

const list = vi.hoisted(() => vi.fn())
vi.mock('../../../api.ts', () => ({ subagentsList: list }))

it('慢响应和偶发错误不能把已刷新的子任务状态还原或清空', async () => {
  const old = Promise.withResolvers<unknown>()
  list.mockReturnValueOnce(old.promise).mockResolvedValueOnce({
    entries: [{ kind: 'child', id: 'current', label: '测试', activity: 'running' }],
  }).mockRejectedValueOnce(new Error('busy')).mockResolvedValueOnce({ entries: [] })
  const setSubagents = vi.fn()
  const args = {
    sessionId: 'parent', running: false, foreground: true, setSubagents,
    startTransition: (fn: () => void) => fn(), refreshSubagentsRef: { current: () => {} },
  }
  const { result, unmount } = renderHook(() => useChatSubagents(args))
  try {
    await act(async () => { result.current.refreshSubagents() })
    expect(setSubagents).toHaveBeenLastCalledWith([expect.objectContaining({ id: 'current' })])
    await act(async () => { old.resolve({ entries: [] }) })
    await act(async () => { result.current.refreshSubagents() })
    expect(setSubagents).toHaveBeenCalledTimes(1)
    await act(async () => { result.current.refreshSubagents() })
    expect(setSubagents).toHaveBeenLastCalledWith([])
  } finally { unmount() }
})
