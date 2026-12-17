// @vitest-environment jsdom
import { renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createSearchLocateStore } from '../state/search-locate-store.ts'
import { useLocateScroll } from './use-locate-scroll.ts'

afterEach(() => {
  vi.useRealTimers()
  document.body.replaceChildren()
})

function fixture() {
  vi.useFakeTimers()
  const box = document.createElement('div')
  document.body.append(box)
  box.innerHTML = '<div data-message-id="a" class="chat-msg-text"><mark class="chat-search-mark"></mark><mark class="chat-search-mark"></mark></div>'
  const [first, second] = box.querySelectorAll('mark')
  Object.defineProperties(box, { clientHeight: { value: 400 }, scrollHeight: { value: 1400 } })
  const rect = (top: number, height: number) => new DOMRect(0, top, 320, height)
  const view = vi.spyOn(box, 'getBoundingClientRect').mockReturnValue(rect(50, 400))
  vi.spyOn(first!, 'getBoundingClientRect').mockImplementation(() => rect(70 - box.scrollTop, 20))
  const target = vi.spyOn(second!, 'getBoundingClientRect').mockImplementation(() => rect(600 - box.scrollTop, 20))
  const store = createSearchLocateStore()
  store.focusOccurrenceRef.current = 1
  const scroll = {
    scrollRef: { current: box }, lastTouchAtRef: { current: 0 }, scrollEvent: vi.fn(),
    setScrollTopProgrammatically: vi.fn((el: HTMLDivElement, top: number) => { el.scrollTop = top }),
  }
  const hook = renderHook(() => useLocateScroll({
    store, scroll, focusMsgId: 'a', initialFocusMessageId: 'a', locateTick: 1,
    focusAnchorRef: { current: {} },
  }))
  return { box, view, target, scroll, hook, store }
}

it('一次测量只读一次容器和第二个命中，次帧再校验落点', () => {
  const { box, view, target, hook, store } = fixture()
  expect(box.scrollTop).toBe(542)
  expect(view).toHaveBeenCalledTimes(1)
  expect(target).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(32)
  expect(store.focusScrolledRef.current).toBe(true)
  expect(target).toHaveBeenCalledTimes(2)
  hook.unmount()
})

it('换会话卸载后取消尚未执行的复核和补偿', () => {
  const { hook, box, scroll } = fixture()
  hook.unmount()
  box.scrollTop = 0
  vi.advanceTimersByTime(800)
  expect(scroll.setScrollTopProgrammatically).toHaveBeenCalledTimes(1)
})

it('校准期间读者主动滚动时不再拽回搜索位置', () => {
  const { hook, box, scroll } = fixture()
  vi.advanceTimersByTime(32)
  scroll.lastTouchAtRef.current = Date.now()
  box.scrollTop = 90
  vi.advanceTimersByTime(800)
  expect(box.scrollTop).toBe(90)
  hook.unmount()
})
