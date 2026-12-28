// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { clearLocateIntent, rememberLocateIntent } from '../../../session/locate-intent.ts'
import { WINDOW_MIN_ROWS } from './use-row-window.ts'
import { useSearchMarks, type SearchMarksDeps } from './use-search-marks.ts'

const sessionId = 'search-window'

afterEach(() => {
  cleanup()
  clearLocateIntent(sessionId)
})

function windowedSearch() {
  const scroller = document.createElement('div')
  scroller.innerHTML = '<div data-message-id="m4"><mark class="chat-search-mark">needle</mark></div>'
  const readBox = vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 360, 600))
  const readMark = vi.spyOn(scroller.querySelector('mark')!, 'getBoundingClientRect')
    .mockReturnValue(new DOMRect(0, 125, 60, 24))
  const deps: SearchMarksDeps = {
    scrollerRef: { current: scroller }, scrollToTarget: vi.fn(), rowCoversSeq: () => false,
    messages: Array.from({ length: WINDOW_MIN_ROWS + 1 }, (_, seq) => ({
      kind: 'user' as const, seq, id: 'm' + seq, text: 'needle', time: 0,
    })),
    sessionId, chatHitQuery: 'needle', chatSearchAt: 0, setChatSearchAt: vi.fn(),
    chatMarkTotal: 0, setChatMarkTotal: vi.fn(), chatSearchHits: [],
    chatSearchMatched: undefined, chatSearchComplete: true, pendingPrevPageRef: { current: false },
    locateSeq: vi.fn(),
  }
  renderHook(() => useSearchMarks(deps))
  return { deps, readBox, readMark }
}

it('an explicit search hit in a long session needs no layout reads in the old viewport', () => {
  rememberLocateIntent({ sessionId, query: 'needle', messageId: 'm17' })
  const { deps, readBox, readMark } = windowedSearch()
  expect(deps.setChatSearchAt).toHaveBeenCalledWith(17)
  expect(readBox).not.toHaveBeenCalled()
  expect(readMark).not.toHaveBeenCalled()
})

it('without an explicit destination, finds the first visible hit', () => {
  const { deps, readBox, readMark } = windowedSearch()
  expect(deps.setChatSearchAt).toHaveBeenCalledWith(4)
  expect(readBox).toHaveBeenCalledOnce()
  expect(readMark).toHaveBeenCalledOnce()
})
