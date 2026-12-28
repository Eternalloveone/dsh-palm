// @vitest-environment jsdom
/**
 * 补齐（首帧一屏、之后每 120ms 一屏）在**行数还在变**的时候能不能推进。
 *
 * 现场（2026-12-04 用户报「一进手机端，我那句话的气泡整体不见了」）：
 * 回合跑着的时候每一帧都可能让行数 +1（工具卡、过程条），而补齐是靠
 * `setTimeout(…, 120)` + effect 重建来调度的 —— 一旦行数比 120ms 更频繁地变，
 * 每次渲染都会清掉上一个计时器，补齐就**永远等不到那一拍**，窗口停在"尾部 32 行"，
 * 更早的行（包括开启本回合的那条用户消息）一直不在 DOM 里。
 *
 * 这里用真实钩子 + 假计时器把这个形状钉死：不管行数怎么变，补齐都必须推进。
 */
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useRowWindow } from './use-row-window.ts'

const ROW_ESTIMATE = 100
const ROW_REAL_RATIO = 1.2
const VIEWPORT = 600

function fakeScroller(): HTMLDivElement {
  const element = document.createElement('div')
  const state = { rows: 0, spacer: 0 }
  Object.defineProperty(element, 'clientHeight', { get: () => VIEWPORT })
  Object.defineProperty(element, 'scrollHeight', {
    get: () => Math.round(state.rows * ROW_ESTIMATE * ROW_REAL_RATIO) + state.spacer,
  })
  Object.defineProperty(element, '__state', { value: state })
  return element
}

interface WindowValue {
  start: number
  end: number
  topSpacer: number
}

/** 渲染窗口，并把这一帧的几何交给假滚动条（和线上 `onGeometryShift` 同一条路）。 */
const renderWindow = (getTotal: () => number, scroller: HTMLElement) =>
  renderHook(
    () => {
      const value = useRowWindow({
        total: getTotal(),
        focusIndex: -1,
        sessionKey: 'session-a',
        estimate: () => ROW_ESTIMATE,
        scroller,
        keyOf: index => `row-${index}`,
        onGeometryShift: delta => { scroller.scrollTop += delta },
      })
      const state = (scroller as unknown as { __state: { rows: number; spacer: number } }).__state
      state.rows = value.end - value.start
      state.spacer = value.topSpacer
      return value
    },
    { initialProps: undefined as unknown as never },
  )

describe('useRowWindow 补齐', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  /**
   * 推进时间并让 React 把状态更新刷干净。
   *
   * 必须"一拍一刷"：补齐的回调里 setState，重渲染之后才排下一个计时器 ——
   * 一次 advanceTimersByTime(1200) 只来得及跑第一拍。
   */
  const tick = (ms: number, steps = Math.ceil(ms / 100)): void => {
    for (let i = 0; i < steps; i++) {
      act(() => { vi.advanceTimersByTime(Math.ceil(ms / steps)) })
    }
  }

  it('行数稳定时：每 120ms 补一屏，达到常驻上限后停止', () => {
    const scroller = fakeScroller()
    const total = 200
    const { result } = renderWindow(() => total, scroller)

    // 首帧：只挂尾部一屏
    expect(result.current.start).toBe(total - 32)

    tick(3000, 40)
    expect(result.current.start).toBe(total - 96)
    expect(result.current.end).toBe(total)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([0, 240])('行重新测量后再向上补齐，第一帧仍距底部 %i px', gap => {
    const scroller = document.createElement('div')
    let height = 10_777
    Object.defineProperties(scroller, {
      clientHeight: { value: 692 },
      scrollHeight: { get: () => height },
    })
    const { result } = renderHook(() => useRowWindow({
      scroller, total: 140, sessionKey: 'long', focusIndex: -1,
      estimate: () => 60,
      onGeometryShift: delta => { scroller.scrollTop += delta },
    }))
    const before = result.current.start
    // 占位重算后容器缩短。浏览器已按新高度滚动，下一批要以这次的位置为准。
    height = 10_681
    scroller.scrollTop = height - scroller.clientHeight - gap
    act(() => { scroller.dispatchEvent(new Event('scroll')) })
    height = 11_084
    act(() => { vi.advanceTimersByTime(120) })
    expect(result.current.start).toBeLessThan(before)
    expect(height - scroller.clientHeight - scroller.scrollTop).toBe(gap)
  })

  it('行数每 16ms 变一次（流式）：补齐仍然必须推进', () => {
    const scroller = fakeScroller()
    let total = 200
    const { result, rerender } = renderWindow(() => total, scroller)

    expect(result.current.start).toBe(total - 32)
    const firstStart = result.current.start

    // 模拟流式：40 拍，每拍 16ms 且行数 +1（总计 640ms，横跨 5 个补齐周期）
    for (let i = 0; i < 40; i++) {
      total += 1
      act(() => {
        rerender(undefined as never)
        vi.advanceTimersByTime(16)
      })
    }

    expect(result.current.start).toBeLessThan(firstStart)
    expect(result.current.end - result.current.start).toBe(96)
  })

  it('行数每 200ms 变一次（正常回合）：补齐不落后于新增', () => {
    const scroller = fakeScroller()
    let total = 200
    const { result, rerender } = renderWindow(() => total, scroller)

    for (let i = 0; i < 10; i++) {
      total += 1
      act(() => {
        rerender(undefined as never)
        vi.advanceTimersByTime(200)
      })
    }

    tick(300, 3)
    expect(result.current.start).toBe(total - 96)
    expect(result.current.end).toBe(total)
  })
})
