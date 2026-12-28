// @vitest-environment node
/**
 * 水位自愈的重读路径（2026-11-16 真机：`localSeq` 卡在 2220，宿主已到 3193 / 3424，
 * 连续两次"重读尾页"水位纹丝不动，磁盘上却只剩一条 lag —— 读失败/读到旧页都是静默的）。
 *
 * 这组用例钉住三件事：
 * 1. 重读**固定绕过**"刚同步过就用本地那份"的直通（否则自愈读自己）；
 * 2. 重读回来水位没越过调用方给的期望值 → 上报 `tail-reload-stall`；
 * 3. 重读**失败**且带期望值 → 上报 `tail-reload-failed`（以前这条完全无声）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamState } from '../views/chat/state/stream-state.ts'

vi.mock('./chat-page.ts', () => ({ loadChatPage: vi.fn() }))

const { loadChatPage } = await import('./chat-page.ts')
const { reloadTailPage } = await import('./reload-tail.ts')
const { EventFolder } = await import('../render/messages.ts')
const loadChatPageMock = vi.mocked(loadChatPage)
beforeEach(() => { loadChatPageMock.mockReset() })

/** 一个已折到 `localSeq` 的流（和 ChatView 里那份同形）。 */
function stateAt(localSeq: number): StreamState {
  return {
    liveBuffer: [],
    liveBufferOverflow: false,
    dropWindow: undefined,
    autoExtended: false,
    openChainPages: 0,
    folder: new EventFolder([], localSeq),
    loadedPage: true,
    tailLoading: false,
    eventBatch: [],
  }
}

/** 一次重读的全部注入点（只断言与水位有关的那几个）。 */
function deps(state: StreamState, reportProbe?: (probe: string, detail: Record<string, unknown>) => void) {
  return {
    sessionId: 's1',
    state,
    controllerRef: { current: undefined as AbortController | undefined },
    epochRef: { current: 0 },
    applyMessages: vi.fn(),
    setHasOlder: vi.fn(),
    setError: vi.fn(),
    refillGap: vi.fn(),
    ...(reportProbe === undefined ? {} : { reportProbe }),
  }
}

/** 把重读带回来的 promise 冲干净（这条路径是 fire-and-forget）。 */
async function settle(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('重读尾页：自愈不许读自己', () => {
  it('does not change the next session when a cancelled response still resolves', async () => {
    const state = stateAt(10)
    const context = deps(state)
    loadChatPageMock.mockResolvedValueOnce({ rows: [], maxSeq: 400, hasMore: true })
    reloadTailPage(context)
    context.controllerRef.current?.abort()
    state.folder = new EventFolder([], 20)
    state.liveBuffer = [{ seq: 22, time: 1, type: 'status', data: {} }]
    await settle()
    expect(context.applyMessages).not.toHaveBeenCalled()
    expect(state.folder.lastSeq).toBe(20)
    expect(state.liveBuffer[0]?.seq).toBe(22)
  })

  it('即使截点更高，过期尾页也不能取代完整窗口。缓冲帧照常接上', async () => {
    const state = stateAt(100)
    const previous = state.folder
    const context = deps(state)
    loadChatPageMock.mockResolvedValueOnce({ rows: [], maxSeq: 203, stale: true, hasMore: false })
    reloadTailPage(context)
    state.liveBuffer.push({ seq: 101, time: 1, type: 'status', data: {} })
    await settle()
    expect(state.folder).toBe(previous)
    expect(state.folder?.lastSeq).toBe(101)
    expect(context.setHasOlder).not.toHaveBeenCalled()
    expect(state.tailLoading).toBe(false)
  })

  it('does not replace a newer fold when a recovery read returns an older cut', async () => {
    const state = stateAt(100)
    const previous = state.folder
    const context = deps(state)
    loadChatPageMock.mockResolvedValueOnce({ rows: [], maxSeq: 90, hasMore: false })
    reloadTailPage(context, { expectSeqAbove: 100 })
    state.liveBuffer.push({ seq: 105, time: 1, type: 'status', data: {} })
    await settle()
    expect(state.folder).toBe(previous)
    expect(state.folder?.lastSeq).toBe(105)
    expect(context.setHasOlder).not.toHaveBeenCalled()
    expect(state.tailLoading).toBe(false)
  })

  it('keeps events and their floor if a failed reload was the first page', async () => {
    loadChatPageMock.mockRejectedValueOnce(new Error('offline'))
    const state = stateAt(0)
    state.folder = undefined
    state.loadedPage = false
    const context = deps(state)
    reloadTailPage(context)
    state.liveBuffer.push({ seq: 12, time: 1, type: 'user/message', data: { id: 'one', content: [] } })
    await settle()
    expect(context.state.folder?.lastSeq).toBe(12)
    expect(context.state.folder?.snapshot()[0]?.id).toBe('one')
  })
  it('固定带 bypassEntryCache，走到宿主那份新的', async () => {
    loadChatPageMock.mockResolvedValue({ rows: [], maxSeq: 500, hasMore: true } as never)
    const state = stateAt(100)
    reloadTailPage(deps(state), { expectSeqAbove: 100 })
    await settle()
    expect(loadChatPageMock).toHaveBeenCalledTimes(1)
    expect(loadChatPageMock.mock.calls[0]?.[6]).toEqual({ bypassEntryCache: true })
    // 水位真的前进了：没有"白读"可报。
    expect(state.folder?.lastSeq).toBe(500)
  })

  it('重读回来还是旧水位 → 报 tail-reload-stall（带上前后两个水位）', async () => {
    loadChatPageMock.mockResolvedValue({ rows: [], maxSeq: 100, hasMore: true } as never)
    const state = stateAt(100)
    const reportProbe = vi.fn()
    reloadTailPage(deps(state, reportProbe), { expectSeqAbove: 100 })
    await settle()
    expect(reportProbe).toHaveBeenCalledWith(
      'tail-reload-stall',
      expect.objectContaining({ sessionId: 's1', expectedAbove: 100, got: 100, previous: 100 }),
    )
  })

  it('普通重载（命令改写历史）不传期望值：水位没变也不报', async () => {
    loadChatPageMock.mockResolvedValue({ rows: [], maxSeq: 100, hasMore: true } as never)
    const state = stateAt(100)
    const reportProbe = vi.fn()
    reloadTailPage(deps(state, reportProbe))
    await settle()
    expect(reportProbe).not.toHaveBeenCalled()
  })

  it('重读失败且带期望值 → 报 tail-reload-failed，并保留旧折叠器', async () => {
    loadChatPageMock.mockRejectedValue(new Error('aborted') as never)
    const state = stateAt(100)
    const reportProbe = vi.fn()
    const applyMessages = vi.fn()
    reloadTailPage({ ...deps(state, reportProbe), applyMessages }, { expectSeqAbove: 100 })
    await settle()
    expect(reportProbe).toHaveBeenCalledWith(
      'tail-reload-failed',
      expect.objectContaining({ sessionId: 's1', expectedAbove: 100, stillAt: 100, reason: 'aborted' }),
    )
    // 失败不能把画面清空：旧水位还在原地。
    expect(state.folder?.lastSeq).toBe(100)
    expect(state.tailLoading).toBe(false)
  })
})
