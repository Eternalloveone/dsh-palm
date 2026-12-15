// @vitest-environment jsdom
/**
 * 抽屉窗口在「没有 IntersectionObserver」的旧 WebView 上的退化路径（2026-12-15 白盒复核）：
 * 以前直接 return → 只能看到前 20 行 + 当前会话；现在用 scroll 兜底，滚到底追加一页。
 */
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { DRAWER_FIRST_PAGE, DRAWER_NEXT_PAGE, useDrawerWindow } from './use-drawer-window.ts'

describe('useDrawerWindow（无 IntersectionObserver 的退化路径）', () => {
  it('滚动时追加一页（节流）', () => {
    expect(typeof IntersectionObserver).toBe('undefined')
    const { result } = renderHook(() => useDrawerWindow(-1))
    const el = document.createElement('div')
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: 600 })
    Object.defineProperty(el, 'scrollHeight', { configurable: true, value: 2000 })
    el.scrollTop = 0
    ;(result.current.listRef as { current: HTMLDivElement | null }).current = el
    act(() => { result.current.sentinelRef(el) })
    act(() => { el.dispatchEvent(new Event('scroll')) })
    expect(result.current.limit).toBe(DRAWER_FIRST_PAGE + DRAWER_NEXT_PAGE)
  })
})
