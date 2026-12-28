// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react'
import { it, expect, vi } from 'vitest'
import { useCardRecoveryReset } from './use-card-recovery-reset.ts'
import { useChatCardRecovery } from './use-chat-card-recovery.ts'
import type { RenderMessage } from '../../../render/messages.ts'

const { read, remember } = vi.hoisted(() => ({ read: vi.fn(), remember: vi.fn() }))
vi.mock('../lib/chat-turn-report.ts', () => ({ readTurnReports: read, REPORT_RECOVERY_WINDOW_TURNS: 2, reportCardDiagnostic: vi.fn() }))
vi.mock('../../../session/chat-snapshot.ts', async load => ({
  ...await load<typeof import('../../../session/chat-snapshot.ts')>(), rememberTurnReports: remember,
}))

it('A → B → A 的旧补读即使忽略取消也不能写入新会话或内存快照', async () => {
  let release!: (result: unknown) => void
  read.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    .mockResolvedValue({ rows: [], pages: 1, whole: false })
  const commitRows = vi.fn()
  const schedule = vi.fn()
  const messages: RenderMessage[] = [{ kind: 'assistant', id: 'a', seq: 1, time: 1, text: '完成', turn: 5 }]
  const view = renderHook((sessionId: string) => {
    const refs = useCardRecoveryReset(sessionId)
    useChatCardRecovery({ sessionId, messages, commitRows, ...refs, openTurn: undefined, tick: 0, schedule })
    return refs.cardRecoveryRef.current
  }, { initialProps: 'A' })
  const first = view.result.current
  const signal = read.mock.calls[0]![2] as AbortSignal
  view.rerender('B')
  view.rerender('A')
  expect(signal.aborted).toBe(true)
  expect(view.result.current).not.toBe(first)
  await act(async () => release({ rows: [{ kind: 'turn', turn: 5 }], pages: 1, whole: true }))
  await waitFor(() => expect(view.result.current.busy).toBe(false))
  expect(commitRows).not.toHaveBeenCalled()
  expect(remember).not.toHaveBeenCalled()
  expect(view.result.current.confirmed.size).toBe(0)
  expect(schedule).not.toHaveBeenCalled()
})
