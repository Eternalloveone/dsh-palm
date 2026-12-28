// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readDiagnostics } from '../../../data/diag.ts'
import { reportConnectivity } from '../../../platform/rpc.ts'
import { useChatConnectivity } from './use-chat-connectivity.ts'
import { useChatOutboxFlush } from './use-chat-outbox-flush.ts'
import { listOutbox } from '../../../platform/offline.ts'

vi.mock('../../../data/diag.ts', () => ({ readDiagnostics: vi.fn() }))
vi.mock('../../../platform/offline.ts', () => ({ listOutbox: vi.fn() }))

afterEach(() => { vi.resetAllMocks() })

describe('connectivity and delayed completions', () => {
  it('a late probe result cannot undo fresh connectivity evidence or publish after unmount', async () => {
    const setOffline = vi.fn()
    const first = Promise.withResolvers<never>()
    const second = Promise.withResolvers<never>()
    vi.mocked(readDiagnostics).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const hook = renderHook(() => useChatConnectivity({ offline: false, setOffline }))
    await act(async () => { window.dispatchEvent(new Event('online')) })
    act(() => reportConnectivity(true))
    await act(async () => { first.reject(new Error('stale failure')) })
    expect(setOffline.mock.calls).toEqual([[false]])
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    hook.unmount()
    await act(async () => { second.reject(new Error('after unmount')) })
    expect(setOffline).toHaveBeenCalledTimes(1)
  })

  it('links out to other reviews without exposing their drafts in the current session', async () => {
    const other = vi.fn()
    vi.mocked(listOutbox).mockResolvedValue([{ sessionId: 'other', id: 'q', queuedAt: 1, text: 'private', sending: true }])
    const flush = vi.fn()
    const hook = renderHook(() => useChatOutboxFlush(false, flush, 'here', other))
    await act(async () => {})
    expect(other).toHaveBeenCalledWith(1)
    expect(hook.result.current).toBeUndefined()
    hook.unmount()
  })
  it('an offline transition cancels the pending list-to-flush handoff', async () => {
    const queued = Promise.withResolvers<Awaited<ReturnType<typeof listOutbox>>>()
    vi.mocked(listOutbox).mockReturnValueOnce(queued.promise)
    const flush = vi.fn()
    const hook = renderHook(({ offline }) => useChatOutboxFlush(offline, flush), { initialProps: { offline: false } })
    hook.rerender({ offline: true })
    await act(async () => { queued.resolve([{ sessionId: 's', id: 'q', text: 'draft', queuedAt: 1 }]) })
    expect(flush).not.toHaveBeenCalled()
    hook.unmount()
  })
  it('removes a stale review after a second tab resolves the message without triggering another send', async () => {
    const queued = { sessionId: 's', id: 'q', queuedAt: 1, text: 'local', sending: true }
    vi.mocked(listOutbox).mockResolvedValue([queued])
    const flush = vi.fn()
    const hook = renderHook(({ offline }) => useChatOutboxFlush(offline, flush, 's'), { initialProps: { offline: false } })
    await act(async () => {})
    expect(hook.result.current?.id).toBe('q')
    vi.mocked(listOutbox).mockResolvedValue([])
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(hook.result.current).toBeUndefined()
    expect(flush).toHaveBeenCalledTimes(1)
    hook.unmount()
  })

  it('reconnects to an empty store after a receipt arrives in another tab', async () => {
    vi.mocked(listOutbox).mockResolvedValue([{ sessionId: 's', id: 'q', queuedAt: 1, text: 'local', sending: true }])
    const flush = vi.fn()
    const hook = renderHook(({ offline }) => useChatOutboxFlush(offline, flush, 's'), { initialProps: { offline: false } })
    await act(async () => {})
    expect(hook.result.current?.id).toBe('q')
    hook.rerender({ offline: true })
    vi.mocked(listOutbox).mockResolvedValue([])
    await act(async () => { hook.rerender({ offline: false }) })
    expect(hook.result.current).toBeUndefined()
    expect(flush).toHaveBeenCalledTimes(1)
    hook.unmount()
  })
})
