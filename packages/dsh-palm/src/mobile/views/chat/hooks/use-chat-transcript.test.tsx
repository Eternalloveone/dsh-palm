// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { expect, it } from 'vitest'
import type { RenderMessage } from '../../../render/messages.ts'
import { projectReading } from '../lib/reading-projection.ts'
import { newestTurnAnchor } from '../lib/turn-anchor.ts'
import { useChatSession } from './use-chat-session.ts'
import { useChatTranscript } from './use-chat-transcript.ts'

it('大纲、交付和时钟复用未变的历史，换页、换宿主大纲、换会话回到全量结果', () => {
  let reads = 0
  let promptReads = 0
  const history: RenderMessage[] = Array.from({ length: 400 }, (_, i) => ({
    get kind() { if (i === 399) promptReads++; else reads++; return 'user' as const }, id: 'm' + i, time: i + 20, seq: i + 1, text: '问题 ' + i,
  }))
  history.splice(2, 0, { kind: 'turn', id: 'turn-tail:1', turn: 1, time: 22, seq: 2.1, text: '',
    failed: true, deliverables: [{ path: 'a.ts', description: '改动' }] })
  const line = (seq: number): RenderMessage => ({
    kind: 'assistant', turn: 12, step: 0, id: 'a', time: seq * 5, seq, text: '答'.repeat(seq - 400),
    pending: true, firstSeenAt: 500, ...(seq > 408 ? { turnStartAt: 490 } : {}),
  })
  const host = [{ turn: 14, seq: 461, prompt: '新消息', response: '来自宿主' }]
  const view = renderHook(({ sessionId, outline, current }: { sessionId: string; outline: unknown; current: number }) => {
    const model = useChatSession({ sessionId, initialRows: [], getOpenTurn: () => 12 })
    return { ...model, ...useChatTranscript(sessionId, model.rows, outline, current) }
  }, { initialProps: { sessionId: 'A', outline: host as unknown, current: 0 } })
  const commit = (seq: number) => act(() => view.result.current.commitRows([...history, line(seq)]))
  commit(401)
  const first = view.result.current
  expect(first.delivery?.turn).toBe(1)
  expect(first.deliveryFailed).toBe(true)
  for (let seq = 402; seq <= 421; seq++) {
    reads = 0
    promptReads = 0
    commit(seq)
    const output = view.result.current
    expect(reads).toBe(0)
    expect(promptReads).toBeLessThanOrEqual(2)
    expect(output.delivery).toBe(first.delivery)
    expect(output.structure).toBe(first.structure)
    expect(output.reading).toEqual(projectReading({ messages: output.rows, turnOutlineRaw: host, currentTurn: 0 }))
    expect(output.turnAnchor).toBe(newestTurnAnchor(output.rows))
  }
  view.rerender({ sessionId: 'A', outline: [], current: 1 })
  expect(view.result.current.reading).toMatchObject({ maxTurn: 12, shownTurn: 1 })
  history[400] = { ...history[400]!, text: '更正问题' }
  commit(422)
  expect(view.result.current.reading.turnEntries.at(-1)?.prompt).toBe('更正问题')
  view.rerender({ sessionId: 'B', outline: [], current: 0 })
  expect(view.result.current.delivery).toBeUndefined()
  expect(view.result.current.reading.turnEntries).toEqual([])
})
