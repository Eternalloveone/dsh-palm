import { describe, expect, it } from 'vitest'
import { HistoryToolResults } from './history-tool-results.ts'
import type { WireEvent } from './mobile/projections/types.ts'

function result(seq: number, text: string, target?: number): WireEvent {
  return {
    type: 'tool/result', seq, time: seq * 10,
    data: { turn: 1, step: 2, message: { source: { callId: 'call' }, content: text } },
    ...(target === undefined ? {} : { surfaceOp: { op: 'replace', startSeq: target, endSeq: target } }),
  }
}

describe('history tool results', () => {
  it('resolves the latest observed edit at the requested cut even if pages arrive out of order', () => {
    const results = new HistoryToolResults()
    const original = result(3, 'old')
    const second = result(10, 'second', 3)
    const first = result(8, 'first', 3)
    results.project('s', [second], 10)
    results.project('s', [first], 10)
    expect(results.project('s', [original], 7)[0]).toBe(original)
    expect(results.project('s', [original], 9)[0]).toEqual(result(3, 'first'))
    expect(results.project('s', [original], 10)[0]).toEqual(result(3, 'second'))
    expect(original).toEqual(result(3, 'old'))
  })

  it('keeps full page and streaming folds chronological without modifying the SDK events', () => {
    const results = new HistoryToolResults()
    const events = [result(3, 'old'), result(8, 'first', 3)]
    expect(results.project('s', events, 8)).toEqual(events)
    expect(results.project('s', events, 8)).toEqual(events)
    results.remember('s', result(10, 'second', 3))
    expect(results.project('s', [events[0]!], 10)).toEqual([result(3, 'second')])
    expect(results.project('s', events, 10)[1]).toEqual(result(8, 'second', 3))
  })

  it('respects both the entry cap and the size cap, including repeated pages', () => {
    const results = new HistoryToolResults(1024, 2)
    const page = [result(1, 'a'), result(2, 'b'), result(3, 'c')]
    const edit = result(6, 'B', 2)
    results.remember('s', result(4, 'A', 1))
    results.remember('s', edit)
    results.remember('s', edit)
    expect(results.project('s', page, 8)).toEqual([result(1, 'A'), result(2, 'B'), page[2]])
    results.remember('s', result(8, 'C', 3))
    expect(results.project('s', page, 8)).toEqual([page[0], result(2, 'B'), result(3, 'C')])
    results.remember('s', result(9, '大'.repeat(800), 1))
    expect(results.project('s', page, 9)[0]).toBe(page[0])
    results.clear('s')
    expect(results.project('s', page, 9)).toEqual(page)
  })
})
