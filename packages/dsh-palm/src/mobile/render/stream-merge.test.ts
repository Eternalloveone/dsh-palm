import { describe, expect, it } from 'vitest'
import { collapseDuplicateRows, preferRicherRows, type RenderMessage } from './messages.ts'
import { findDuplicateCards } from '../session/duplicate-report.ts'

const row = (seq: number): RenderMessage => ({
  kind: 'assistant', id: String(seq), text: 'answer', time: seq, seq, turn: seq, step: 1,
})

describe('长会话增量合并', () => {
  for (const [name, run] of [
    ['页合并', (rows: RenderMessage[]) => preferRicherRows(rows, rows.slice())],
    ['重复卡收敛', collapseDuplicateRows],
    ['重复卡诊断', findDuplicateCards],
  ] as const) {
    it(name + ' 在互不重叠的历史里只线性读行', () => {
      let reads = 0
      const rows = Array.from({ length: 200 }, (_, i) => ({
        ...row(i), get turn() { reads++; return i }, get seq() { reads++; return i },
      }))
      const result = run(rows)
      expect(result.length).toBe(name === '重复卡诊断' ? 0 : rows.length)
      expect(reads).toBeLessThan(rows.length * 60)
    })
  }

  it('同一 seq 更新工具输出，包含同页的两个版本', () => {
    const tool = { callId: 'a', name: 'bash', state: 'ok' as const }
    const old = { ...row(1), tools: [tool] }
    const fresh = { ...old, tools: [{ ...tool, output: 'ok' }] }
    expect(preferRicherRows([old], [fresh])[0]?.tools?.[0]?.output).toBe('ok')
    expect(preferRicherRows([old], [old, fresh])[0]?.tools?.[0]?.output).toBe('ok')
  })

  it('区间乱序、相交和跨轮工具重叠都按原来的行顺序裁决', () => {
    const tools = [{ callId: 'shared', name: 'bash' }]
    const a = { ...row(18), startSeq: 12 }
    const b = { ...row(12), tools }
    const c = { ...row(27), tools, text: 'longer answer' }
    expect(collapseDuplicateRows([a, row(1), b, c])).toEqual([row(1), c])
    expect(findDuplicateCards([a, row(1), b, c]).map(p => p.reason)).toEqual(['overlapping-seq', 'shared-tool'])
  })
})
