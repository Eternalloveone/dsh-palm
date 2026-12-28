// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { sessionState } from '../../../data/session.ts'
import { queueView, rebaselineQueueView, resetSessionStoreForTest } from '../../../stream/session-store.ts'
import { useChatInbox } from './use-chat-inbox.ts'

vi.mock('../../../data/session.ts', () => ({ sessionState: vi.fn(), inboxOf: vi.fn() }))

afterEach(() => {
  cleanup()
  resetSessionStoreForTest()
  vi.resetAllMocks()
})

it.each(['switch', 'baseline', 'newer', 'stale'])('rejects outdated turn, queue, goal and todo after %s', async mode => {
  const reply = Promise.withResolvers<Awaited<ReturnType<typeof sessionState>>>()
  const apply = vi.fn()
  const deps = {
    mountedRef: { current: true }, applyTurnVerdict: apply, markSnapshotAlive: vi.fn(),
    applyGoalRef: { current: apply }, adoptTodoRef: { current: apply }, refreshInboxRef: { current: vi.fn() },
  }
  const page = {
    sessionId: 's', asOf: 25, maxSeq: 10, rows: [], turn: { running: false }, queue: [],
    queueVersion: 1, queueRevision: 1, goal: null, todo: { seq: 1, items: [] },
  }
  vi.mocked(sessionState).mockReturnValueOnce(reply.promise).mockResolvedValue(page as never)
  const { result, rerender } = renderHook(sessionId => useChatInbox({ ...deps, sessionId }), { initialProps: 's' })
  result.current.refreshInbox()
  if (mode === 'switch') rerender('t')
  if (mode === 'baseline') rebaselineQueueView('s')
  if (mode === 'newer') await act(async () => result.current.refreshInbox({ fresh: true }))
  apply.mockClear()
  await act(async () => reply.resolve({
    ...page, stale: mode === 'stale', asOf: 1, turn: { running: true },
    queueVersion: 99, queue: [{ id: 'old', text: '旧', placement: 'queued', editable: true }],
  } as never))
  expect(apply).not.toHaveBeenCalled()
  expect(queueView('s')).toEqual([])
})
