// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { resumeQueue, updateQueue } from '../../../data/session.ts'
import { applySnapshot, queueView, resetSessionStoreForTest } from '../../../stream/session-store.ts'
import { RpcCallError } from '../../../platform/rpc.ts'
import { readQueuedEchoes, rememberQueuedEcho } from '../../../session/queued-echo.ts'
import { useQueueActions } from './use-queue-actions.ts'

vi.mock('../../../data/session.ts', () => ({ updateQueue: vi.fn(), resumeQueue: vi.fn() }))

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.resetAllMocks()
  resetSessionStoreForTest()
})

function setup() {
  rememberQueuedEcho({ sessionId: 'A', text: 'queued', itemId: '1', at: Date.now() })
  const deps = {
    sessionId: 'A', queueItems: [{ id: '1', text: 'queued' }],
    refreshInbox: vi.fn(), setInput: vi.fn(), toast: vi.fn(), applyTurnVerdict: vi.fn(),
  }
  return { ...deps, ...renderHook(() => useQueueActions(deps)) }
}

it('恢复只唤醒当前队列。超时不改消息或草稿，成功采用回执并刷新', async () => {
  const { result, refreshInbox, setInput } = setup()
  applySnapshot({
    sessionId: 'A', queue: [{ id: '1', text: 'queued', editable: true, placement: 'queued' }],
    queueRevision: 1, queueVersion: 2, asOf: 1, maxSeq: 0, turn: { running: false }, canResumeQueue: true,
  })
  vi.mocked(resumeQueue).mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ queue: [], queueVersion: 3 })
  await result.current.handleQueueResume('old')
  expect(resumeQueue).not.toHaveBeenCalled()
  await result.current.handleQueueResume('1')
  expect(queueView('A')).toHaveLength(1)
  await result.current.handleQueueResume('1')
  expect(queueView('A')).toEqual([])
  expect(refreshInbox).toHaveBeenCalledTimes(2)
  expect(setInput).not.toHaveBeenCalled()
  expect(updateQueue).not.toHaveBeenCalled()
})

it.each([Error('network'), new RpcCallError({ code: 'queue-item-not-found', message: 'claimed' })])(
  'A7 does not restore a message after unconfirmed removal (%s)', async error => {
    const { result, setInput, toast, refreshInbox } = setup()
    vi.mocked(updateQueue).mockRejectedValueOnce(error)
    await result.current.handleQueueWithdraw('1')
    expect(setInput).not.toHaveBeenCalled()
    expect(toast).not.toHaveBeenCalledWith('已放回输入框')
    expect(refreshInbox).toHaveBeenCalledWith({ fresh: true })
    expect(readQueuedEchoes()).toHaveLength(1)
  },
)

it('leaves unrepresentable attachment items on the host instead of discarding their bytes', async () => {
  const deps = {
    sessionId: 'A', queueItems: [{ id: '1', text: 'photo', keepParts: [{ type: 'image', attachmentId: 'held' }] }],
    refreshInbox: vi.fn(), setInput: vi.fn(), toast: vi.fn(), applyTurnVerdict: vi.fn(),
  }
  const { result } = renderHook(() => useQueueActions(deps))
  await result.current.handleQueueWithdraw('1')
  expect(updateQueue).not.toHaveBeenCalled()
  expect(deps.setInput).not.toHaveBeenCalled()
})

it('a late withdrawal after a session switch cannot restore into a different draft or retire the prior backup', async () => {
  const deps = { queueItems: [{ id: '1', text: 'queued' }], refreshInbox: vi.fn(), setInput: vi.fn(),
    toast: vi.fn(), applyTurnVerdict: vi.fn() }
  rememberQueuedEcho({ sessionId: 'A', itemId: '1', text: 'queued', at: Date.now() })
  const { result, rerender } = renderHook((sessionId: string) => useQueueActions({ ...deps, sessionId }), { initialProps: 'A' })
  let finish!: () => void
  vi.mocked(updateQueue).mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(undefined) }))
  const pending = result.current.handleQueueWithdraw('1')
  rerender('B')
  rerender('A')
  finish()
  await pending
  expect(deps.setInput).not.toHaveBeenCalled()
  expect(deps.toast).not.toHaveBeenCalled()
  expect(deps.refreshInbox).not.toHaveBeenCalled()
  expect(readQueuedEchoes()).toMatchObject([{ sessionId: 'A', itemId: '1' }])
})

it('restores a confirmed withdrawal once without overwriting the current draft', async () => {
  const { result, setInput } = setup()
  vi.mocked(updateQueue).mockResolvedValueOnce(undefined)
  await result.current.handleQueueWithdraw('1')
  expect(setInput).toHaveBeenCalledTimes(1)
  expect(setInput.mock.calls[0]![0]('draft')).toBe('draft\nqueued')
  expect(readQueuedEchoes()).toEqual([])
})
