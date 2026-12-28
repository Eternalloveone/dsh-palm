// @vitest-environment jsdom
/**
 * 发送 / 队列 / 插话的行为契约（S8a）。
 *
 * 四条路径就是这块的全部对外语义：
 * ① 普通发送 → prompt(mode=queue)，清空草稿；
 * ② 回合在跑时发送 → 仍是 queue，留底稿 + 提示「已排队」（C1b 起不再画乐观项，等 RPC 应答的权威队列）；
 * ③ 插话（steer） → prompt(mode=steer)，不排队、不留底稿；
 * ④ 离线 → 只进 IndexedDB outbox，一个请求都不发。
 */
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useChatComposer, type ChatComposer, type SendIntent } from './use-chat-composer.ts'
import { useSessionState } from './use-session-scope.ts'

vi.mock('../../../api.ts', () => ({
  prompt: vi.fn(() => Promise.resolve()),
  deliveryAccepted: vi.fn(() => Promise.resolve(false)),
  cancelSession: vi.fn(() => Promise.resolve()),
  inboxOf: vi.fn(() => Promise.resolve({})),
  logTail: vi.fn(() => Promise.resolve({ rows: [] })),
  newRequestId: vi.fn(() => 'req-1'),
}))
vi.mock('../../../stream/session-store.ts', () => ({
  addOptimisticInsert: vi.fn(() => 'local-insert-1'),
  dropOptimisticInsert: vi.fn(),
  // 方案 A：写操作应答里的权威队列（老宿主不带时返回 false）。
  applyQueueAck: vi.fn(() => false),
}))
vi.mock('../../../platform/offline.ts', () => ({
  enqueuePrompt: vi.fn(() => Promise.resolve()),
  flushOutbox: vi.fn(() => Promise.resolve({ sent: 0, failed: 0 })),
  removeFromOutbox: vi.fn(() => Promise.resolve()),
}))
vi.mock('../../../session/queued-echo.ts', () => ({ rememberQueuedEcho: vi.fn() }))
vi.mock('../../../components/toast.tsx', () => ({ toast: vi.fn() }))

import { cancelSession, prompt, deliveryAccepted, inboxOf, logTail, newRequestId } from '../../../api.ts'
import { addOptimisticInsert } from '../../../stream/session-store.ts'
import { enqueuePrompt, flushOutbox } from '../../../platform/offline.ts'
import { rememberQueuedEcho } from '../../../session/queued-echo.ts'
import { toast } from '../../../components/toast.tsx'

const promptMock = vi.mocked(prompt)
const optimisticInsertMock = vi.mocked(addOptimisticInsert)
const enqueueMock = vi.mocked(enqueuePrompt)
const echoMock = vi.mocked(rememberQueuedEcho)
const toastMock = vi.mocked(toast)

let composer: ChatComposer | undefined
let setInputExternal: ((next: string) => void) | undefined

function Harness(props: { offline?: boolean; running?: boolean; initialInput?: string; sessionId?: string; file?: boolean; claimed?: string }) {
  const sessionId = props.sessionId ?? 's-1'
  const [input, setInput] = useSessionState(sessionId, props.initialInput ?? '')
  const [sending, setSending] = useSessionState(sessionId, false)
  const runningRef = useRef(props.running === true)
  runningRef.current = props.running === true
  setInputExternal = setInput
  const handle = useChatComposer({
    sessionId,
    mux: undefined,
    offline: props.offline === true,
    runningRef,
    getInput: () => input,
    setInput,
    attachImages: [],
    setAttachImages: () => {},
    attachFiles: props.file ? [{ localId: 'f', name: 'f', status: 'ready', receiptId: 'r' }] : [],
    setAttachFiles: () => {},
    uploadingFiles: 0,
    quoted: undefined,
    setQuoted: () => {},
    claimedCommand: props.claimed,
    setClaimedCommand: () => {},
    getSending: () => sending,
    setSending,
    commands: undefined,
    shadowEvent: () => {},
    refreshInbox: () => {},
    refreshGoal: () => {},
    runCommand: () => Promise.resolve(),
    removeDraft: () => {},
    setError: () => {},
    mountedRef: { current: true },
    focusComposer: () => {},
    clearEditMessage: () => {},
  })
  composer = handle
  return <div data-testid="draft" data-sending={String(sending)}>{input}</div>
}

beforeEach(() => {
  composer = undefined
  setInputExternal = undefined
  vi.clearAllMocks()
  vi.mocked(flushOutbox).mockResolvedValue({ sent: 0, failed: 0 })
  promptMock.mockResolvedValue(undefined as never)
})
afterEach(() => { cleanup() })

describe('useChatComposer.send', () => {
  it('surfaces the pending count for sessions awaiting delivery verification', async () => {
    render(<Harness />)
    vi.mocked(flushOutbox).mockResolvedValueOnce({ sent: 0, failed: 0, uncertain: 2 })
    await act(async () => composer?.flushQueue())
    expect(vi.mocked(toast)).toHaveBeenCalledWith(expect.stringContaining('2 条离线消息待核实'))
  })

  it.each(['same', 'changed', 'attachment', 'offline'])('回执未知时仅同一份提交复用请求编号 %s', async kind => {
    vi.useFakeTimers()
    let sequence = 0
    vi.mocked(newRequestId).mockImplementation(() => 'req-' + ++sequence)
    const receipt = Promise.withResolvers<boolean>()
    vi.mocked(deliveryAccepted).mockReturnValueOnce(receipt.promise)
    try {
      promptMock.mockRejectedValueOnce(new Error('连接中断'))
      const view = render(<Harness initialInput="继续" />)
      await act(async () => composer?.send())
      await act(async () => vi.advanceTimersByTimeAsync(2000))
      if (kind === 'changed') act(() => setInputExternal?.('下一条'))
      if (kind === 'attachment') view.rerender(<Harness file />)
      if (kind === 'offline') view.rerender(<Harness offline />)
      await act(async () => composer?.send())
      await act(async () => receipt.resolve(true))
      if (kind === 'offline') {
        expect(enqueueMock.mock.calls[0]?.[0].id).toBe('req-1')
        return
      }
      expect(promptMock.mock.calls.map(call => call[2])).toEqual(['req-1', kind === 'same' ? 'req-1' : 'req-2'])
      act(() => setInputExternal?.('继续'))
      await act(async () => vi.advanceTimersByTimeAsync(2000))
      await act(async () => composer?.send())
      expect(promptMock.mock.calls[2]?.[2]).not.toBe('req-1')
    } finally {
      vi.mocked(newRequestId).mockReturnValue('req-1')
      vi.useRealTimers()
    }
  })

  it('查不到投递结果时不抹掉最后一份草稿，迟到的确认也不覆盖下一条输入', async () => {
    vi.useFakeTimers()
    promptMock.mockRejectedValueOnce(new Error('连接中断'))
    vi.mocked(inboxOf).mockRejectedValue(new Error('offline'))
    vi.mocked(logTail).mockRejectedValue(new Error('offline'))
    try {
      const view = render(<Harness initialInput="需要保存的草稿" />)
      await act(async () => composer?.send())
      await act(async () => vi.advanceTimersByTimeAsync(9000))
      expect(view.getByTestId('draft').textContent).toBe('需要保存的草稿')
      act(() => setInputExternal?.('下一条新草稿'))
      vi.mocked(deliveryAccepted).mockResolvedValueOnce(true)
      await act(async () => vi.advanceTimersByTimeAsync(6000))
      expect(view.getByTestId('draft').textContent).toBe('下一条新草稿')
    } finally {
      vi.mocked(inboxOf).mockResolvedValue({} as never)
      vi.mocked(logTail).mockResolvedValue({ rows: [] } as never)
      vi.useRealTimers()
    }
  })

  it('补发同一条离线消息复用原投递编号', async () => {
    const entry = { id: 'offline-123', text: 'hello', sessionId: 's-1', queuedAt: 1 }
    vi.mocked(flushOutbox).mockImplementation(async send => {
      await send(entry)
      return { sent: 1, failed: 0 }
    })
    render(<Harness />)
    await act(async () => composer?.flushQueue())
    await act(async () => composer?.flushQueue())
    expect(promptMock.mock.calls.map(call => call[2])).toEqual([entry.id, entry.id])
  })

  it('收到成功应答时保留发送之后输入的新草稿', async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof prompt>>>()
    promptMock.mockReturnValueOnce(pending.promise)
    const view = render(<Harness initialInput="first" />)
    await act(async () => composer?.send())
    act(() => setInputExternal?.('next'))
    await act(async () => pending.resolve(undefined))
    expect(view.getByTestId('draft').textContent).toBe('next')
  })

  it('首次应答迟到不阻塞新会话，也不修改新会话的发送态', async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof prompt>>>()
    const second = Promise.withResolvers<Awaited<ReturnType<typeof prompt>>>()
    promptMock.mockReturnValueOnce(pending.promise).mockReturnValueOnce(second.promise)
    const view = render(<Harness initialInput="first" />)
    await act(async () => composer?.send())
    view.rerender(<Harness initialInput="second" sessionId="s-2" />)
    await act(async () => composer?.send())
    await act(async () => pending.resolve(undefined))
    expect(promptMock.mock.calls.map(call => call[0])).toEqual(['s-1', 's-2'])
    expect(view.getByTestId('draft').dataset.sending).toBe('true')
    expect(view.getByTestId('draft').textContent).toBe('second')
    await act(async () => second.resolve(undefined))
    expect(view.getByTestId('draft').textContent).toBe('')
  })

  it('同文去重不会让发送按钮永久停在发送中', async () => {
    const view = render(<Harness initialInput="same" />)
    await act(async () => composer?.send())
    act(() => setInputExternal?.('same'))
    await act(async () => composer?.send())
    expect(promptMock).toHaveBeenCalledOnce()
    expect(view.getByTestId('draft').dataset.sending).toBe('false')
    act(() => setInputExternal?.('different'))
    await act(async () => composer?.send())
    expect(promptMock).toHaveBeenCalledTimes(2)
  })

  it('离线连点只保存一条，重试使用持久化的 requestId', async () => {
    render(<Harness initialInput="first" offline />)
    await act(async () => { composer?.send(); composer?.send() })
    const entry = enqueueMock.mock.calls[0]![0]
    expect(enqueueMock).toHaveBeenCalledOnce()
    vi.mocked(flushOutbox).mockImplementationOnce(async send => {
      await send(entry)
      return { sent: 1, failed: 0 }
    })
    await act(async () => composer?.flushQueue())
    expect(promptMock.mock.calls[0]?.[2]).toBe(entry.id)
  })

  it('仅在内存排队时不误报为持久化保存，全批失败时也给出提示', async () => {
    enqueueMock.mockResolvedValueOnce('memory')
    render(<Harness initialInput="draft" offline />)
    await act(async () => composer?.send())
    expect(toastMock).toHaveBeenCalledWith(expect.stringContaining('刷新'))
    vi.mocked(flushOutbox).mockResolvedValueOnce({ sent: 0, failed: 1 })
    await act(async () => composer?.flushQueue())
    expect(toastMock).toHaveBeenCalledWith(expect.stringContaining('待重试'))
  })

  it('离线队列保存失败时保留草稿并提示', async () => {
    enqueueMock.mockRejectedValueOnce(new Error('write failed'))
    const view = render(<Harness initialInput="draft" offline />)
    await act(async () => composer?.send())
    expect(toastMock).toHaveBeenCalledWith(expect.stringContaining('保存失败'))
    expect(view.getByTestId('draft').textContent).toBe('draft')
    expect(view.getByTestId('draft').dataset.sending).toBe('false')
  })

  it.each([{ file: true }, { claimed: 'goal' }])('离线不把带附件的消息或命令参数当作纯文本投递 %o', async props => {
    const view = render(<Harness initialInput="argument" offline {...props} />)
    await act(async () => composer?.send())
    expect(enqueueMock).not.toHaveBeenCalled()
    expect(view.getByTestId('draft').textContent).toBe('argument')
  })

  it('普通发送：prompt(mode=queue) + 清空草稿，不画排队项', async () => {
    const view = render(<Harness initialInput="你好" />)
    act(() => { composer?.send() })
    await waitFor(() => expect(promptMock).toHaveBeenCalledTimes(1))
    const [sessionId, , requestId, mode] = promptMock.mock.calls[0] ?? []
    expect(sessionId).toBe('s-1')
    expect(requestId).toBe('req-1')
    expect(mode).toBe('queue')
    // 没在跑：不该留底稿（C1b 起也不再有乐观项可画）。
    expect(echoMock).not.toHaveBeenCalled()
    await waitFor(() => expect(view.getByTestId('draft').textContent).toBe(''))
  })

  it('回合在跑时发送：仍是 queue + 留底稿 + 提示已排队（不再画乐观项）', async () => {
    render(<Harness initialInput="排队这条" running={true} />)
    act(() => { composer?.send() })
    await waitFor(() => expect(promptMock).toHaveBeenCalledTimes(1))
    expect(promptMock.mock.calls[0]?.[3]).toBe('queue')
    // C1b：乐观项已删 —— 队列由发送应答里的权威队列落地（由 session-store 的测试守）。
    // 宿主重启会无声丢掉队列：本地留一份原文用于对账交还。
    expect(echoMock).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's-1', text: '排队这条' }))
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith('已排队，本轮结束后自动发送'))
  })

  it('取消未确认但排队成功时，分别反馈两个结果', async () => {
    vi.mocked(cancelSession).mockRejectedValueOnce(new Error('offline'))
    render(<Harness initialInput="插入" running />)
    act(() => { composer?.send('interrupt') })
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith('未确认停止，新消息已排队'))
    expect(promptMock).toHaveBeenCalledTimes(1)
    expect(promptMock.mock.calls[0]?.[3]).toBe('queue')
  })

  it('插话：prompt(mode=steer)，不排队、不留底稿，但写插入乐观项', async () => {
    render(<Harness initialInput="插一句" running={true} />)
    act(() => { composer?.send('steer' satisfies SendIntent) })
    await waitFor(() => expect(promptMock).toHaveBeenCalledTimes(1))
    expect(promptMock.mock.calls[0]?.[3]).toBe('steer')
    expect(optimisticInsertMock).toHaveBeenCalledTimes(1)
    expect(echoMock).not.toHaveBeenCalled()
    // 以前这里只弹 toast：宿主投影慢时输入框上方会空好几秒（条子时而有时而没有）。
    expect(optimisticInsertMock).toHaveBeenCalledWith('s-1', '插一句')
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith('已插入当前回合'))
  })

  it('离线：只进 outbox，不发任何请求', async () => {
    render(<Harness initialInput="离线这句" offline={true} />)
    act(() => { composer?.send() })
    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1))
    expect(enqueueMock.mock.calls[0]?.[0]).toMatchObject({ sessionId: 's-1', text: '离线这句' })
    expect(promptMock).not.toHaveBeenCalled()
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith('已离线保存，恢复网络后自动发送'))
  })
})
