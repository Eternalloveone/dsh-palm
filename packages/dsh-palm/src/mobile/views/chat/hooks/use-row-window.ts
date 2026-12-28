/** Bound the live DOM and measure real edges so an estimated spacer can never strand the reader. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createRowMetrics } from '../lib/row-metrics.ts'
import { changedFrom } from '../../../render/row-change.ts'

/** Idle expansion and scroll overscan, in rows. */
export const WINDOW_MAX_ROWS = 96
export const WINDOW_RENDER_ROWS = 18
/** 少于这么多行就不窗口化：短会话本来不贵，也让既有行为保持不变。 */
export const WINDOW_MIN_ROWS = 32

export interface RowWindowInput {
  /** 当前总行数。 */
  total: number
  rows?: readonly unknown[]
  keySource?: object
  estimateSource?: object
  /** 焦点行下标（-1 = 没有焦点）。搜索定位要求它在窗口里。 */
  focusIndex: number
  focusTick?: number
  /** 换会话时重置窗口。 */
  sessionKey: string
  /** 第 index 行的估算高度。必须是**纯函数**：账本里没测到那些行的输入。 */
  estimate: (index: number) => number
  /** 滚动容器（用它监听 scroll 并读 scrollTop）。 */
  scroller: HTMLElement | null
  /**
   * 第 index 行的**身份键**（与 React key 同源）。
   *
   * 给了它，才会把量到的高度按身份记住（换页/补页位移后仍对得上）；
   * 不给就是纯估值窗口（组件单测、其它列表仍按老路径）。
   */
  keyOf?: (index: number) => string | undefined
  /**
   * 视口顶部以上的行测到新高度时，把"该补多少"交回给滚动层（K4 的唯一写点）。
   *
   * 不接这条回调，那些行的实测值就只能记不用 —— 用了会把屏幕上看到的内容顶走。
   */
  onGeometryShift?: (delta: number) => void
  onRowsResized?: () => void
}

export interface RowWindow {
  /** 从第几行开始渲染。 */
  start: number
  /** 渲染到第几行（不含）。 */
  end: number
  /** 上方占位高度。 */
  topSpacer: number
  /** 下方占位高度。 */
  bottomSpacer: number
}

/** 没给 `keyOf` 时的兜底：不启用实测。 */
const NO_KEY = (): undefined => undefined

/** A bounded, contiguous window. A null start follows the live tail. */
interface Range {
  start: number | null
  size: number
}

const initialRange = (): Range => ({ start: null, size: WINDOW_MIN_ROWS })
const clamp = (start: number, total: number, size: number): number =>
  Math.max(0, Math.min(start, total - size))

export function useRowWindow(input: RowWindowInput): RowWindow {
  const { total, focusIndex, sessionKey, estimate, scroller, keyOf = NO_KEY, onGeometryShift, onRowsResized } = input
  const [range, setRange] = useState<Range>(initialRange)
  const [, setGeometryVersion] = useState(0)
  const estimateRef = useRef(estimate)
  estimateRef.current = estimate
  const shiftRef = useRef(onGeometryShift)
  shiftRef.current = onGeometryShift
  const metricsRef = useRef<ReturnType<typeof createRowMetrics> | null>(null)
  if (metricsRef.current === null) metricsRef.current = createRowMetrics(() => estimateRef.current)
  const metrics = metricsRef.current
  const pinned = useRef(true)
  const previous = useRef<{
    session: string; total: number; head?: string | undefined; first?: string | undefined
    rows?: readonly unknown[]; keySource?: object; estimateSource?: object
    start: number; focus?: string | undefined
  } | undefined>(undefined)
  const old = previous.current
  const head = total ? keyOf(0) : undefined
  const focus = focusIndex < 0 ? undefined : `${keyOf(focusIndex) ?? focusIndex}:${input.focusTick ?? 0}`
  let next = range
  if (old && old.session !== sessionKey) {
    metrics.reset()
    pinned.current = true
    next = initialRange()
  } else if (old && old.total && (old.total !== total || old.head !== head)) {
    const added = total - old.total
    if (range.start === null && pinned.current) {
      if (added > 0 && old.head === head) {
        next = { start: null, size: Math.min(WINDOW_MAX_ROWS, range.size + added) }
      }
    } else {
      // Prefer a retained row over a count delta. Pagination can merge boundary rows.
      let first = old.start
      // At the top the scroll offset can stay exactly zero through a prepend.
      // Mount both page heads so a missing scroll event cannot leave a blank spacer.
      const overlap = first === 0 && added > 0 && added <= WINDOW_MAX_ROWS - WINDOW_MIN_ROWS
      if (!overlap && old.first !== undefined && keyOf(first) !== old.first) {
        if (first + added >= 0 && keyOf(first + added) === old.first) first += added
        else {
          for (let i = 0; i < total; i++) {
            if (keyOf(i) === old.first) { first = i; break }
          }
        }
      }
      const size = overlap ? WINDOW_MAX_ROWS : range.size
      next = { start: clamp(first, total, size), size }
    }
  }
  const limit = Math.min(WINDOW_MAX_ROWS, total)
  const from = next.start ?? Math.max(0, total - next.size)
  if (focus !== undefined && (old?.session !== sessionKey || old.focus !== focus)
    && (focusIndex < from || focusIndex >= from + next.size)) {
    next = { start: clamp(focusIndex - Math.floor(limit / 2), total, limit), size: WINDOW_MAX_ROWS }
    pinned.current = false
  }
  if (next !== range) setRange(next)
  const start = clamp(next.start ?? total - next.size, total, next.size)
  const end = Math.min(total, start + next.size)
  const { rows, keySource, estimateSource } = input
  const unchanged = old && rows && old.rows && old.session === sessionKey && old.keySource === keySource
    && old.estimateSource === estimateSource ? changedFrom(old.rows, rows) ?? 0 : undefined
  previous.current = { session: sessionKey, head, total, start, first: total ? keyOf(start) : undefined, focus, rows, keySource, estimateSource }
  metrics.setRows(total, keyOf, unchanged)
  metrics.setAnchor(start)
  const topSpacer = start ? metrics.offset(start) : 0
  const bottomSpacer = end < total ? metrics.totalHeight() - metrics.offset(end) : 0

  // Keep the timer alive during streaming, but stop once the bounded tail is warm.
  const filling = next.start === null && next.size < limit
  useEffect(() => {
    if (!scroller || !filling) return
    const timer = window.setInterval(() => {
      setRange(state => state.start !== null ? state : {
        start: null, size: Math.min(WINDOW_MAX_ROWS, state.size + WINDOW_RENDER_ROWS),
      })
    }, 120)
    return () => window.clearInterval(timer)
  }, [scroller, filling, sessionKey])

  // Hold a real row across a window shift. For a fling entirely into a spacer
  // there is no shared row, so place the new target at its intended viewport offset.
  const anchor = useRef<{ node?: Element; key?: string | undefined; top: number; session: string; y: number; bottom?: boolean } | undefined>(undefined)
  const geometry = useRef<{ scroller: HTMLElement; sessionKey: string; start: number; total: number; height: number } | undefined>(undefined)
  useLayoutEffect(() => {
    const pending = anchor.current
    anchor.current = undefined
    if (!scroller) { geometry.current = undefined; return }
    const prior = geometry.current
    const height = scroller.scrollHeight
    geometry.current = { scroller, sessionKey, start, total, height }
    if (pending?.bottom && pending.session === sessionKey && pinned.current && end === total) {
      const delta = height - scroller.clientHeight - scroller.scrollTop
      if (delta > 0) shiftRef.current?.(delta)
      return
    }
    if (pending && pending.session === sessionKey && Math.abs(scroller.scrollTop - pending.y) < 2) {
      const node = pending.node?.isConnected ? pending.node
        : [...scroller.querySelectorAll('[data-row-key]')].find(el => el.getAttribute('data-row-key') === pending.key)
      if (node) {
        const delta = node.getBoundingClientRect().top - pending.top
        if (Math.abs(delta) >= 0.5) shiftRef.current?.(delta)
        return
      }
    }
    // Progressive tail expansion changes only content above the reader.
    if (prior?.scroller === scroller && prior.sessionKey === sessionKey && prior.total === total
      && end === total && start < prior.start && prior.height && focusIndex < 0) {
      const delta = height - prior.height
      if (delta) shiftRef.current?.(delta)
    }
  }, [scroller, sessionKey, start, end, total, focusIndex])

  useLayoutEffect(() => {
    if (!scroller || !total) return
    const onScroll = (): void => {
      const y = scroller.scrollTop
      const size = scroller.clientHeight
      const height = scroller.scrollHeight
      // A spacer can settle after the observer measured it. Pair the next
      // expansion with the height the reader actually scrolled in.
      const observed = geometry.current
      if (observed?.scroller === scroller && observed.sessionKey === sessionKey) observed.height = height
      const gap = height - size - y
      pinned.current = gap <= 2
      if (total <= WINDOW_MAX_ROWS) {
        if (start && y <= Math.max(size * 1.5, topSpacer + size)) {
          setRange(state => ({ start: null, size: Math.min(WINDOW_MAX_ROWS, state.size + WINDOW_RENDER_ROWS) }))
        }
        return
      }
      if (pinned.current) {
        if (end !== total || next.start !== null) {
          if (end !== total) anchor.current = { bottom: true, session: sessionKey, top: 0, y }
          setRange({ start: null, size: WINDOW_MAX_ROWS })
        }
        return
      }
      if (y <= 1) {
        if (start) setRange({ start: 0, size: WINDOW_MAX_ROWS })
        return
      }
      const view = scroller.getBoundingClientRect()
      const before = start ? scroller.querySelector('[data-window-edge="before"]')?.getBoundingClientRect() : undefined
      const after = end < total ? scroller.querySelector('[data-window-edge="after"]')?.getBoundingClientRect() : undefined
      const above = before ? view.top - before.bottom : y - topSpacer
      const below = after ? after.top - view.bottom : gap - bottomSpacer
      const up = start > 0 && above < size * 1.5
      const down = end < total && below < size * 1.5
      if (!up && !down) return
      let target: number
      if (up && above < -size || down && below < -size) {
        const pos = up ? topSpacer + above : metrics.offset(end) - below - size
        const index = metrics.indexAt(pos)
        target = clamp(index - Math.floor(limit / 2), total, limit)
        anchor.current = { key: keyOf(index), top: view.top + metrics.offset(index) - pos, session: sessionKey, y }
      } else {
        target = clamp(up ? start - WINDOW_RENDER_ROWS : end + WINDOW_RENDER_ROWS - limit, total, limit)
        for (const node of scroller.querySelectorAll('[data-row-key]')) {
          const rect = node.getBoundingClientRect()
          if (rect.bottom <= view.top || rect.top >= view.bottom) continue
          anchor.current = { node, top: rect.top, session: sessionKey, y }
          break
        }
      }
      if (target !== start || end - start < limit) setRange({ start: target, size: WINDOW_MAX_ROWS })
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => scroller.removeEventListener('scroll', onScroll)
  }, [scroller, total, start, end, sessionKey, topSpacer, bottomSpacer, metrics, limit, keyOf, next.start])
  useEffect(() => {
    if (scroller === null || typeof ResizeObserver === 'undefined') return
    let changed = false
    let shift = 0
    const flush = (): void => {
      // 先补位置、再重渲染：反过来的话，中间那一帧用户看到的是"已经跳过去"的画面。
      if (shift !== 0) shiftRef.current?.(shift)
      shift = 0
      if (!changed) return
      changed = false
      setGeometryVersion(version => version + 1)
    }
    const measured = new WeakMap<Element, number>()
    const take = (node: Element, view: DOMRect): void => {
      const key = node.getAttribute('data-row-key')
      if (key === null || key === '') return
      const box = node.getBoundingClientRect()
      // 首次观察只建立基准。屏幕上方已挂载的行只补真实变化，不拿估值当旧高度。
      const previous = measured.get(node)
      measured.set(node, box.height)
      if (previous !== undefined && box.top + previous - shift <= view.top) {
        shift += box.height - previous
      }
      if (box.bottom <= view.top || box.top >= view.bottom) return
      const height = (node as HTMLElement).offsetHeight
      if (height <= 0) return
      const result = metrics.record(key, height)
      if (result.changed) changed = true
      shift += result.shift
    }
    const observer = new ResizeObserver((entries) => {
      const view = scroller.getBoundingClientRect()
      for (const entry of entries) take(entry.target, view)
      if (geometry.current && geometry.current.start > 0) geometry.current.height = scroller.scrollHeight
      flush()
      onRowsResized?.()
    })
    const view = scroller.getBoundingClientRect()
    for (const node of scroller.querySelectorAll('[data-row-key]')) {
      observer.observe(node, { box: 'border-box' })
      take(node, view)
    }
    flush()
    return () => { observer.disconnect() }
  }, [scroller, sessionKey, metrics, start, end, onRowsResized])

  if (total < WINDOW_MIN_ROWS) return { start: 0, end: total, topSpacer: 0, bottomSpacer: 0 }
  return { start, end, topSpacer, bottomSpacer }
}
