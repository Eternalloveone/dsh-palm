// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { capturePrependAnchor, restorePrependScrollTop, type ChatScrollHandle, type PrependAnchor } from './use-stick-to-bottom.ts'

function scroller({
  scrollTop = 200,
  scrollHeight = 1_000,
  clientHeight = 500,
  rows = [],
}: {
  scrollTop?: number
  scrollHeight?: number
  clientHeight?: number
  rows?: Array<{ id?: string; seq?: number; top: number; tail?: string; height?: number }>
} = {}): HTMLElement {
  const element = document.createElement('div')
  Object.defineProperties(element, {
    scrollTop: { value: scrollTop, configurable: true },
    scrollHeight: { value: scrollHeight, configurable: true },
    clientHeight: { value: clientHeight, configurable: true },
  })
  for (const row of rows) {
    const child = document.createElement('div')
    if (row.id !== undefined) child.setAttribute('data-message-id', row.id)
    if (row.seq !== undefined) child.setAttribute('data-row-seq', String(row.seq))
    if (row.tail) child.setAttribute('data-assistant-tail', row.tail)
    child.getBoundingClientRect = () => ({ top: row.top, bottom: row.top + (row.height ?? 72) } as DOMRect)
    element.append(child)
  }
  return element
}

describe('prepend scroll anchor', () => {
  it.each([true, false])('keeps the visible suffix after prepending steps changes the first message id (silent=%s)', silent => {
    const old = scroller({ scrollTop: 220, scrollHeight: 22412, rows: [
      { id: 'step-2', seq: 13429, top: -87, tail: '48:13469', height: 786 },
    ] })
    const anchor = capturePrependAnchor({ scrollRef: { current: old }, scrollTopRef: { current: 220 } } as ChatScrollHandle, silent)!
    const current = scroller({ scrollTop: 220, scrollHeight: 24608, rows: [
      { id: 'older', seq: 13155, top: -87 },
      { id: 'step-1', seq: 13412, top: 2109, tail: '48:13469', height: 786 },
    ] })
    expect(restorePrependScrollTop(current, anchor)).toBe(2416)
    const expanded = scroller({ scrollTop: 220, scrollHeight: 24652, rows: [
      { id: 'step-1', seq: 13412, top: 2109, tail: '48:13469', height: 830 },
    ] })
    expect(restorePrependScrollTop(expanded, anchor)).toBe(2460)
  })

  it('never matches another turn, a different step end, a shorter span or an ambiguous suffix', () => {
    const old = scroller({ rows: [{ id: 'b', seq: 30, top: 110, tail: '4:36' }] })
    const anchor = capturePrependAnchor({ scrollRef: { current: old }, scrollTopRef: { current: 200 } } as ChatScrollHandle, false)!
    const row = { id: 'a', seq: 29, top: 200, tail: '4:36' }
    for (const rows of [[{ ...row, tail: '3:36' }], [{ ...row, tail: '4:37' }], [{ ...row, seq: 31 }], [row, { ...row, id: 'c' }]]) {
      expect(restorePrependScrollTop(scroller({ rows }), anchor)).toBeUndefined()
    }
  })

  it.each([true, false])('preserves the same row when virtualization trims the opposite end (silent=%s)', silent => {
    const old = scroller({ scrollTop: 0, scrollHeight: 8000, rows: [{ id: 'a', seq: 82, top: 130 }] })
    const handle = { scrollRef: { current: old }, scrollTopRef: { current: 0 } } as ChatScrollHandle
    const anchor = capturePrependAnchor(handle, silent)!
    const current = scroller({ scrollTop: 0, scrollHeight: 9100, rows: [
      { id: 'older', seq: 57, top: 130 },
      { id: 'a', seq: 82, top: 2630 },
    ] })
    expect(restorePrependScrollTop(current, anchor)).toBe(2500)
  })
  it('restores by content height when no stable row was captured', () => {
    const element = scroller({ scrollTop: 200, scrollHeight: 1_300 })
    const anchor: PrependAnchor = { top: 240, height: 1_000 }
    expect(restorePrependScrollTop(element, anchor)).toBe(540)
  })

  it('uses the captured row screen position instead of windowed content height', () => {
    const element = scroller({ scrollTop: 200, scrollHeight: 20_000, rows: [{ id: 'row-a', seq: 10, top: 180 }] })
    const anchor: PrependAnchor = { top: 200, height: 1_000, rowId: 'row-a', rowTop: 100, rowSeq: 10 }
    expect(restorePrependScrollTop(element, anchor)).toBe(280)
  })

  it('accepts a row reidentified by the same sequence', () => {
    const element = scroller({ scrollTop: 300, rows: [{ id: 'replacement', seq: 40, top: 150 }] })
    const anchor: PrependAnchor = { top: 300, rowId: 'old-id', rowTop: 100, rowSeq: 40 }
    expect(restorePrependScrollTop(element, anchor)).toBe(350)
  })

  it('does not anchor to a nearby row with a different sequence', () => {
    const element = scroller({ scrollTop: 300, rows: [{ id: 'replacement', seq: 41, top: 150 }] })
    const anchor: PrependAnchor = { top: 300, rowId: 'old-id', rowTop: 100, rowSeq: 40 }
    expect(restorePrependScrollTop(element, anchor)).toBeUndefined()
  })

  it('ignores a correction when the matching row moved by more than two viewports', () => {
    const element = scroller({ clientHeight: 500, rows: [{ id: 'row-a', seq: 10, top: 1_200 }] })
    const anchor: PrependAnchor = { top: 200, rowId: 'row-a', rowTop: 100, rowSeq: 10 }
    expect(restorePrependScrollTop(element, anchor)).toBeUndefined()
  })

  it('accepts a multi-screen manual prepend when the page grew by the same amount', () => {
    const element = scroller({ scrollTop: 0, scrollHeight: 5602, rows: [{ id: 'stable', seq: 80, top: 2534 }] })
    const anchor: PrependAnchor = { top: 0, height: 3200, rowId: 'stable', rowTop: 132, rowSeq: 80 }
    expect(restorePrependScrollTop(element, anchor)).toBe(2402)
    expect(restorePrependScrollTop(element, { ...anchor, height: 5500 })).toBeUndefined()
  })
})
