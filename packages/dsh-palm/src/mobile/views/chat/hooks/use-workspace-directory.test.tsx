// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useWorkspaceDirectory } from './use-workspace-directory.ts'
import { invalidateWorkspaceRoster } from '../../../data/invalidate-roster.ts'
import { loadPinnedSessions } from '../../../session/pins.ts'

const { call } = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock('../../../platform/rpc.ts', () => ({ callUnary: call }))
vi.mock('../../../data/workspace.ts', () => import('../../../data/impl/workspace.ts'))

afterEach(() => {
  invalidateWorkspaceRoster()
  call.mockReset()
  localStorage.clear()
  vi.useRealTimers()
})
const resultOf = (id: string) => ({
  items: [{ workspaceId: id, path: '/same', resourcePaths: ['/same', '/extra'], sessionIds: [] }],
  pinnedSessionIds: ['shared'], canPinSessions: true,
})

it('旧读取晚到不回滚目录。多帧失效合并一次。DSH 置顶只在主动操作后写宿主', async () => {
  vi.useFakeTimers()
  const first = Promise.withResolvers<unknown>()
  call.mockReturnValueOnce(first.promise).mockResolvedValueOnce(resultOf('new'))
  const toast = vi.fn()
  const view = renderHook(() => useWorkspaceDirectory(toast))
  const old = view.result.current.readDirectory()
  act(() => {
    view.result.current.requestDirectoryRefresh()
    view.result.current.requestDirectoryRefresh()
  })
  await act(async () => { await vi.advanceTimersByTimeAsync(150) })
  expect(view.result.current.workspaces[0]?.workspaceId).toBe('new')
  first.resolve(resultOf('old'))
  await act(async () => { await old })
  expect(view.result.current.workspaces[0]?.workspaceId).toBe('new')
  expect(view.result.current.sharedPins?.has('shared')).toBe(true)
  expect(call).toHaveBeenCalledTimes(2)
  call.mockResolvedValueOnce({ pinnedSessionIds: ['s1', 'shared'] })
  await act(async () => { await view.result.current.toggleSharedPin?.('s1') })
  expect(call).toHaveBeenLastCalledWith('workspace.pinSession', { sessionId: 's1' })
  expect(view.result.current.sharedPins?.has('s1')).toBe(true)
  expect(loadPinnedSessions().has('s1')).toBe(false)
  call.mockResolvedValueOnce({ pinnedSessionIds: ['s1', 'shared'] })
  await act(async () => { await view.result.current.toggleSharedPin?.('s1') })
  expect(view.result.current.sharedPins?.has('s1')).toBe(true)
  expect(toast).toHaveBeenLastCalledWith(expect.stringContaining('未确认'))
  view.unmount()
})

it('旧宿主未声明 pin 能力时保留本机路径', async () => {
  call.mockResolvedValueOnce({ items: [] })
  const view = renderHook(() => useWorkspaceDirectory(vi.fn()))
  await act(async () => { await view.result.current.readDirectory() })
  expect(view.result.current.toggleSharedPin).toBeUndefined()
  view.unmount()
})
