import { useLayoutEffect } from 'react'
import type { ChatScrollHandle } from '../../../ui/hooks/use-stick-to-bottom.ts'
import { judgeLanding, needsSettle } from '../lib/locate-landing.ts'
import { escapeAttr, LOCATE_MAX_FIXES, LOCATE_TOLERANCE_PX, LOCATE_TOP_GAP } from '../state/chat-scroll.ts'
import type { SearchLocateStore } from '../state/search-locate-store.ts'

interface LocateOptions {
  store: SearchLocateStore
  scroll: Pick<ChatScrollHandle, 'scrollRef' | 'lastTouchAtRef' | 'scrollEvent' | 'setScrollTopProgrammatically'>
  focusMsgId?: string
  focusAnchorRef: { current: { partId?: string } }
  initialFocusMessageId?: string
  initialFocusPartId?: string
  locateTick: number
}

function foreground(box: HTMLElement, rect: DOMRect): boolean {
  if (!rect.height) return true
  if (rect.bottom <= 0 || rect.top >= window.innerHeight) return false
  // 转场时可能有两个实例，只让最上面那个接管定位。
  const x = Math.min(window.innerWidth - 1, Math.max(0, rect.left + rect.width / 2))
  const y = Math.min(window.innerHeight - 1, Math.max(0, rect.top + rect.height / 2))
  const hit = document.elementFromPoint?.(x, y)
  return !hit || box.contains(hit)
}

function proseMarks(scope: Element | null): HTMLElement[] {
  if (!scope) return []
  return Array.from(scope.querySelectorAll<HTMLElement>('.chat-search-mark'))
    .filter(mark => mark.closest('.chat-msg-text, .chat-md-body, .chat-flow-answer, [data-part-id="answer"]'))
}

/** 命中先按步骤取第 N 处。跨页合并丢了步骤锚点时按整行计数。 */
function resolveAnchor(row: Element, seq: number | undefined, partId: string | undefined, occurrence: number) {
  const part = partId === undefined ? null : row.querySelector(`[data-part-id="${escapeAttr(partId)}"]`)
  const step = seq === undefined ? null : row.querySelector(`[data-step-seq="${seq}"]`)
  let marks = proseMarks(step)
  if (!marks.length) marks = proseMarks(row)
  const mark = marks[Math.min(occurrence, marks.length - 1)]
  let nearest = step
  if (!mark && !step && seq !== undefined) {
    let best = -Infinity
    for (const candidate of row.querySelectorAll('[data-step-seq]')) {
      const value = Number(candidate.getAttribute('data-step-seq'))
      if (value <= seq && value > best) {
        nearest = candidate
        best = value
      }
    }
  }
  return { anchor: mark ?? nearest ?? part ?? row, mark, count: marks.length }
}

/** 窗口提交后同步落点，下一帧校验。所有重试和校准只属于本次定位。 */
export function useLocateScroll(options: LocateOptions): void {
  const { store, scroll, focusMsgId, focusAnchorRef, initialFocusMessageId, initialFocusPartId, locateTick } = options
  const { scrollRef, scrollEvent, setScrollTopProgrammatically, lastTouchAtRef } = scroll
  useLayoutEffect(() => {
    const box = scrollRef.current
    if (!box || focusMsgId === undefined || store.focusScrolledRef.current) return
    const target = store.focusTargetRef.current
    if (target === undefined && initialFocusMessageId === undefined && initialFocusPartId === undefined) return
    const selector = `[data-message-id="${escapeAttr(focusMsgId)}"]`
    const seq = store.focusRowFirstRef.current ? undefined : target
    const partId = focusAnchorRef.current.partId ?? initialFocusPartId
    const occurrence = store.focusOccurrenceRef.current
    const touch = lastTouchAtRef.current
    const expanded = new Set<HTMLElement>()
    let frame = 0
    let timer = 0
    let attempts = 0
    let fixes = 0
    let checks = 0
    const active = () => {
      if (scrollRef.current === box && lastTouchAtRef.current === touch) return true
      store.locatingRef.current = false
      return false
    }
    const finish = () => {
      store.focusScrolledRef.current = true
      store.locatingRef.current = false
    }
    const run = (): void => {
      if (!active()) return
      const row = box.querySelector(selector)
      // 虚拟窗口与 Markdown 可能晚于定位提交，最多等 6 秒。
      if (!row) {
        if (checks || ++attempts > 120) { store.locatingRef.current = false; return }
        timer = window.setTimeout(run, 50)
        return
      }
      const view = box.getBoundingClientRect()
      if (!foreground(box, view)) { store.locatingRef.current = false; return }
      const { anchor, mark, count } = resolveAnchor(row, seq, partId, occurrence)
      if (mark && !mark.classList.contains('chat-search-mark-active')) {
        for (const previous of box.querySelectorAll('.chat-search-mark-active')) previous.classList.remove('chat-search-mark-active')
        mark.classList.add('chat-search-mark-active')
      }
      const rect = anchor.getBoundingClientRect()
      if (!checks && !store.focusRowFirstRef.current && view.height && fixes < LOCATE_MAX_FIXES) {
        let toggle = mark && !rect.height ? mark.closest<HTMLElement>('[aria-expanded="false"]') : null
        if (!toggle && occurrence >= count) {
          toggle = Array.from(row.querySelectorAll<HTMLElement>('[aria-expanded="false"], .chat-msg-toggle'))
            .find(node => !expanded.has(node) && (node.matches('[aria-expanded="false"]') || node.textContent?.includes('展开'))) ?? null
        }
        if (toggle && !expanded.has(toggle)) {
          expanded.add(toggle)
          fixes++
          frame = requestAnimationFrame(run)
          toggle.click()
          return
        }
      }
      const delta = rect.top - view.top - LOCATE_TOP_GAP
      if (checks) {
        // 每次重新找同一个命中，避免 DOM 换行后校准到第一处。
        if (needsSettle(delta, LOCATE_TOP_GAP)) setScrollTopProgrammatically(box, Math.max(0, box.scrollTop + delta))
        if (++checks <= 3) timer = window.setTimeout(run, 220)
        return
      }
      scrollEvent({ type: 'locate-start', at: Date.now(), holdMs: 2_000 })
      if (Math.abs(delta) > 0.5) setScrollTopProgrammatically(box, Math.max(0, box.scrollTop + delta))
      frame = requestAnimationFrame(() => {
        if (!active()) return
        if (!box.contains(anchor)) {
          if (++attempts > 120) finish()
          else timer = window.setTimeout(run, 50)
          return
        }
        const actual = anchor.getBoundingClientRect()
        const verdict = judgeLanding({
          anchorTop: actual.top, anchorHeight: actual.height,
          containerTop: box.getBoundingClientRect().top, containerHeight: box.clientHeight,
          scrollTop: box.scrollTop, scrollHeight: box.scrollHeight,
          topGap: LOCATE_TOP_GAP, tolerancePx: LOCATE_TOLERANCE_PX,
        })
        if (verdict === 'adjust' && fixes++ < LOCATE_MAX_FIXES) {
          frame = requestAnimationFrame(run)
          return
        }
        finish()
        if (verdict !== 'unstable') {
          checks = 1
          timer = window.setTimeout(run, 220)
        }
      })
    }
    run()
    return () => {
      cancelAnimationFrame(frame)
      window.clearTimeout(timer)
    }
  }, [store, focusMsgId, focusAnchorRef, initialFocusMessageId, initialFocusPartId, locateTick,
    scrollRef, scrollEvent, setScrollTopProgrammatically, lastTouchAtRef])
}
