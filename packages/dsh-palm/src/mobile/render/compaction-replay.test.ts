import { describe, expect, it } from 'vitest'
import { coalesceTurnMessages, collapseDuplicateRows, foldEvents, type RenderMessage, type WireEvent } from './messages.ts'

/**
 * 2026-12-19 真机复现（session-b8a4ff78）：
 * 从历史页加载的行是「一轮一行」的折叠行，seq 跨度 = startSeq..seq。
 * 运行中发生上下文压缩，宿主把旧轮次的 tool/result 以新的高 seq 重放；
 * applyToolResult 找到旧轮次里共享 callId 的那行后把 seq 改成重放 seq，
 * 但不改 startSeq → 该轮的跨度盖住后面所有轮次 → collapseDuplicateRows
 * 以「overlapping-seq」把后面所有助手行当重复删掉，屏幕上只剩用户气泡。
 */
function coalescedTurn(turn: number, from: number, to: number, text: string): RenderMessage {
  return {
    kind: 'assistant', id: `a-${turn}`, turn, step: 1, text, seq: to, time: to,
    startSeq: from, stepSeqs: [from, to], stepTexts: ['', text],
    tools: [{ callId: `call-${turn}`, name: 'bash', state: 'running' }],
    flow: [{ kind: 'tool', callId: `call-${turn}` }, { kind: 'text', text, seq: to }],
  }
}

describe('compaction replay on host-coalesced rows', () => {
  it('迟到 tool/result 不改旧折叠轮的 seq 跨度，后面轮次不被 collapseDuplicateRows 误删', () => {
    const first = coalescedTurn(1, 10, 30, '答案一')
    const second = coalescedTurn(2, 40, 60, '答案二')
    const replay: WireEvent = {
      type: 'tool/result', seq: 100, time: 100,
      data: {
        turn: 1, step: 2,
        message: {
          role: 'tool', source: { kind: 'tool', callId: 'call-1' },
          content: [{ type: 'text', text: 'done' }],
        },
      },
    } as unknown as WireEvent

    const folded = foldEvents([replay], [first, second])
    const updated = folded.find(row => row.id === 'a-1')!
    // 结果照样挂到工具上（状态/output 不能丢），但跨度终点不能被重放 seq 顶到 100。
    expect(updated.tools?.[0]?.state).toBe('ok')
    expect(updated.tools?.[0]?.output).toBe('done')
    expect(updated.startSeq).toBe(10)
    expect(updated.seq).toBe(30)
    // 真实事件链：coalesce → collapse；修复前 a-2 会被 overlapping-seq 删掉。
    expect(collapseDuplicateRows(coalesceTurnMessages(folded)).map(row => row.id)).toContain('a-2')
  })

  it('单步行仍然按 tool/result 推进 seq（不影响正常的实时流）', () => {
    const single: RenderMessage = {
      kind: 'assistant', id: 'single', turn: 3, step: 1, text: '', seq: 70, time: 70,
      tools: [{ callId: 'call-3', name: 'bash', state: 'running' }],
    }
    const replay: WireEvent = {
      type: 'tool/result', seq: 100, time: 100,
      data: { turn: 3, step: 1, message: { source: { callId: 'call-3' }, content: 'ok' } },
    } as unknown as WireEvent
    const [updated] = foldEvents([replay], [single])
    expect(updated?.seq).toBe(100)
    expect(updated?.tools?.[0]?.state).toBe('ok')
  })
})
