// @vitest-environment jsdom
/**
 * 短会话渐进铺开，长会话的上下占位都必须能重新换回真实行。
 *
 * 这里的假滚动条据此建模：`scrollHeight = 已挂载行数 × 真实行高 + 上下占位`，且真实
 * 行高(120)与估值(100)故意不同 —— 估值与实测有差，补偿才测得出来。
 */
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WINDOW_MIN_ROWS, WINDOW_RENDER_ROWS, useRowWindow } from './use-row-window.ts'

/** 估值：一行 100px。 */
const ROW_ESTIMATE = 100
/** 真实行高：120px（估值偏小 20px，正好检验补偿）。 */
const ROW_REAL = 120
const VIEWPORT = 600

interface FakeScroller extends HTMLDivElement {
  __derive: () => { rows: number; spacer: number }
}

/** 假滚动条：几何由"这一帧挂了哪些行 + 上方占位"推出来，和真浏览器同构。 */
function fakeScroller(): FakeScroller {
  const element = document.createElement('div') as FakeScroller
  element.__derive = () => ({ rows: 0, spacer: 0 })
  Object.defineProperty(element, 'clientHeight', { get: () => VIEWPORT })
  Object.defineProperty(element, 'scrollHeight', {
    configurable: true,
    get: () => {
      const { rows, spacer } = element.__derive()
      return rows * ROW_REAL + spacer
    },
  })
  element.scrollTop = 0
  return element
}

interface Props {
  total: number
  scroller: HTMLElement | null
  focusIndex?: number
  sessionKey?: string
  first?: number
}

const renderWindow = (initial: Props) =>
  renderHook(
    (props: Props) => {
      const value = useRowWindow({
        total: props.total,
        focusIndex: props.focusIndex ?? -1,
        sessionKey: props.sessionKey ?? 'session-a',
        estimate: () => ROW_ESTIMATE,
        scroller: props.scroller,
        keyOf: index => `row-${index + (props.first ?? 0)}`,
        // 与线上一致：补偿交给滚动所有者（`scrollHandle.scrollBy`）。
        onGeometryShift: delta => {
          if (props.scroller !== null) props.scroller.scrollTop += delta
        },
      })
      // 渲染期把这一帧的几何交给假滚动条：layout effect 里读到的就是真几何。
      if (props.scroller !== null) {
        ;(props.scroller as FakeScroller).__derive = () => ({
          rows: value.end - value.start,
          spacer: value.topSpacer + value.bottomSpacer,
        })
      }
      return value
    },
    { initialProps: initial },
  )

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('长会话双向窗口', () => {
  it('从历史区直接回底时补上末屏真实高度和下方占位之差', () => {
    const scroller = fakeScroller()
    const { result } = renderWindow({ total: 500, scroller, focusIndex: 120 })
    expect(result.current.bottomSpacer).toBeGreaterThan(0)
    const estimatedBottom = scroller.scrollHeight - VIEWPORT - 500
    const readHeight = Object.getOwnPropertyDescriptor(scroller, 'scrollHeight')!.get!
    let inserting = true
    Object.defineProperty(scroller, 'scrollHeight', { get: () => readHeight.call(scroller) - (inserting ? 500 : 0) })
    scroller.scrollTop = estimatedBottom
    act(() => {
      scroller.dispatchEvent(new Event('scroll'))
      inserting = false
    })
    expect(scroller.scrollTop).toBe(scroller.scrollHeight - VIEWPORT)
  })

  it('滚到顶部后翻页即使没有第二个 scroll 事件也不能停在空白占位', () => {
    const scroller = fakeScroller()
    const { result, rerender } = renderWindow({ total: 116, scroller })
    act(() => { scroller.dispatchEvent(new Event('scroll')) })
    expect(result.current.start).toBe(0)
    rerender({ total: 141, first: -25, scroller })
    expect(result.current.start).toBe(0)
    // Both old and new first rows are mounted for the history owner's anchor restoration.
    expect(result.current.end).toBeGreaterThan(25)
    expect(result.current.topSpacer).toBe(0)
  })

  it('空闲后仍然有界，连续流式追加不会把全部行重新挂进 DOM', () => {
    const scroller = fakeScroller()
    const { result, rerender } = renderWindow({ total: 600, scroller })
    act(() => { vi.advanceTimersByTime(12_000) })
    expect(result.current.end).toBe(600)
    expect(result.current.end - result.current.start).toBeLessThanOrEqual(96)
    for (let total = 601; total <= 730; total++) rerender({ total, scroller })
    expect(result.current.end).toBe(730)
    expect(result.current.end - result.current.start).toBeLessThanOrEqual(96)
    expect(result.current.bottomSpacer).toBe(0)
  })

  it('跳转到早期目标不挂载整篇，随后滚到底部能离开旧焦点', () => {
    const scroller = fakeScroller()
    const { result, rerender } = renderWindow({ total: 600, scroller, focusIndex: 108 })
    expect(result.current.start).toBeLessThanOrEqual(108)
    expect(result.current.end).toBeGreaterThan(108)
    expect(result.current.end - result.current.start).toBeLessThanOrEqual(96)
    expect(result.current.bottomSpacer).toBeGreaterThan(0)
    scroller.scrollTop = scroller.scrollHeight - VIEWPORT
    act(() => { scroller.dispatchEvent(new Event('scroll')) })
    expect(result.current.end).toBe(600)
    expect(result.current.bottomSpacer).toBe(0)
    rerender({ total: 601, scroller, focusIndex: 108 })
    expect(result.current.end).toBe(601)
  })

  it('拖动滚动条跳到上下占位区都能恢复真实行，中段追加和前插保留原行', () => {
    const scroller = fakeScroller()
    const { result, rerender } = renderWindow({ total: 900, scroller })
    const move = (y: number): void => {
      scroller.scrollTop = y
      act(() => { scroller.dispatchEvent(new Event('scroll')) })
    }
    move(0)
    expect(result.current.start).toBe(0)
    expect(result.current.end).toBeLessThanOrEqual(96)
    move(ROW_ESTIMATE * 400)
    const { start, end } = result.current
    expect(start).toBeLessThan(400)
    expect(end).toBeGreaterThan(400)
    rerender({ total: 901, scroller })
    expect(result.current.start).toBe(start)
    rerender({ total: 921, scroller, first: -20 })
    expect(result.current.start).toBe(start + 20)
    move(scroller.scrollHeight - VIEWPORT)
    expect(result.current.bottomSpacer).toBe(0)
    expect(result.current.end).toBe(921)
    rerender({ total: 300, scroller, sessionKey: 'b' })
    expect(result.current.start).toBe(300 - WINDOW_MIN_ROWS)
  })
})

describe('虚拟窗口：短会话从尾部渐进铺开', () => {
  it('短会话整份渲染，不留任何占位', () => {
    const scroller = fakeScroller()
    const { result } = renderWindow({ total: 10, scroller })
    expect(result.current).toEqual({ start: 0, end: 10, topSpacer: 0, bottomSpacer: 0 })
  })

  it('长会话首帧只挂尾部一屏，占位只在上方', () => {
    const { result } = renderWindow({ total: 90, scroller: fakeScroller() })
    expect(result.current.end).toBe(90)
    expect(result.current.bottomSpacer).toBe(0)
    expect(result.current.start).toBe(90 - WINDOW_MIN_ROWS)
    expect(result.current.topSpacer).toBe((90 - WINDOW_MIN_ROWS) * ROW_ESTIMATE)
  })

  it('新增行只往下长：end 跟着 total 走，下方始终零占位', () => {
    const scroller = fakeScroller()
    const { result, rerender } = renderWindow({ total: 60, scroller })
    act(() => rerender({ total: 61, scroller }))
    expect(result.current.end).toBe(61)
    expect(result.current.bottomSpacer).toBe(0)
  })

  it('流式新增行时窗口起点不后退（顶部已挂行不被卸成占位再 120ms 补回）', () => {
    const scroller = fakeScroller()
    const { result, rerender } = renderWindow({ total: 60, scroller })
    const startBefore = result.current.start
    act(() => rerender({ total: 61, scroller }))
    expect(result.current.start).toBe(startBefore)
  })

  it('首屏 0→N 不算尾部追加：仍从尾部一屏开始（不整份挂载）', () => {
    const scroller = fakeScroller()
    const { result, rerender } = renderWindow({ total: 0, scroller })
    act(() => rerender({ total: 90, scroller }))
    expect(result.current.start).toBe(90 - WINDOW_MIN_ROWS)
  })

  it('空闲时一屏一屏补齐，最后整份渲染（占位归零）', () => {
    const scroller = fakeScroller()
    const { result } = renderWindow({ total: 60, scroller })
    const first = result.current.start
    act(() => { vi.advanceTimersByTime(150) })
    expect(result.current.start).toBe(first - WINDOW_RENDER_ROWS)
    act(() => { vi.advanceTimersByTime(1_000) })
    expect(result.current.start).toBe(0)
    expect(result.current.topSpacer).toBe(0)
    expect(result.current.end).toBe(60)
  })

  it('焦点行（搜索定位）在挂载范围外时整份挂上', () => {
    const { result } = renderWindow({ total: 90, scroller: fakeScroller(), focusIndex: 5 })
    expect(result.current.start).toBe(0)
    expect(result.current.topSpacer).toBe(0)
  })
})

describe('虚拟窗口：读者不会被拽走', () => {
  it('往上滑到上沿就当场再挂一屏（不等他滑进虚空）', () => {
    const scroller = fakeScroller()
    const { result } = renderWindow({ total: 90, scroller })
    const before = result.current.start
    scroller.scrollTop = 100
    act(() => { scroller.dispatchEvent(new Event('scroll')) })
    expect(result.current.start).toBe(before - WINDOW_RENDER_ROWS)
  })

  it('挂载更多行时按真实高差补偿：读者眼中的画面不动', () => {
    const scroller = fakeScroller()
    const { result } = renderWindow({ total: 60, scroller })
    // 停在历史中段（离底远 > WINDOW_FOLLOW_PX），此时上方还有 28 行没挂。
    scroller.scrollTop = 1_000
    const heightBefore = scroller.scrollHeight
    act(() => { vi.advanceTimersByTime(150) })
    const heightAfter = scroller.scrollHeight
    expect(heightAfter).toBeGreaterThan(heightBefore)
    expect(result.current.start).toBe(60 - WINDOW_MIN_ROWS - WINDOW_RENDER_ROWS)
    // 上方新插进来的那几行占的真实高度，全部补进 scrollTop。
    expect(scroller.scrollTop).toBe(1_000 + (heightAfter - heightBefore))
  })

  it('贴底时补齐只保持贴底，不把读者推到中间', () => {
    const scroller = fakeScroller()
    renderWindow({ total: 60, scroller })
    scroller.scrollTop = scroller.scrollHeight - VIEWPORT
    act(() => { vi.advanceTimersByTime(150) })
    expect(scroller.scrollTop).toBe(scroller.scrollHeight - VIEWPORT)
  })
})

it('尾部追加和换会话都不能当成向上补齐', () => {
  const scroller = fakeScroller()
  const { rerender } = renderWindow({ total: 60, scroller })
  scroller.scrollTop = 700
  act(() => rerender({ total: 61, scroller }))
  expect(scroller.scrollTop).toBe(700)
  act(() => rerender({ total: 120, sessionKey: 'b', scroller }))
  expect(scroller.scrollTop).toBe(700)
})
