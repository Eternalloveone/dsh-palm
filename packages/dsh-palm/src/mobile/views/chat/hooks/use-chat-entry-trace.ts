import { useEffect } from 'react'
import { reportPerf } from '../../../data/diag.ts'
import { perfEnabled } from '../../../platform/perf.ts'
import type { RenderMessage } from '../../../render/messages.ts'

export function useChatEntryTrace(sessionId: string, messages: readonly RenderMessage[]): void {
  // DOM measurements force layout. Sample only in explicit diagnostic mode.
  useEffect(() => {
    if (!perfEnabled()) return
    const frames: Array<Record<string, unknown>> = []
    const started = performance.now()
    // ChatView 是动态 import 的 chunk，不在 <script src> 里：改查 resource timing。
    const bundle = (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
      .map(entry => entry.name)
      .find(name => name.includes('ChatView-')) ?? ''
    const timer = window.setInterval(() => {
      const scroll = document.querySelector('.chat-scroll')
      frames.push({
        t: Math.round(performance.now() - started),
        rows: document.querySelectorAll('.chat-scroll > *').length,
        cards: document.querySelectorAll('.chat-turn-tail').length,
        bodies: document.querySelectorAll('.chat-md-body').length,
        skeleton: document.querySelector('[data-skeleton]') !== null,
        typing: document.querySelector('.chat-typing') !== null,
        h: scroll === null ? 0 : scroll.scrollHeight,
        top: scroll === null ? 0 : Math.round(scroll.scrollTop),
        vh: scroll === null ? 0 : scroll.clientHeight,
      })
    }, 150)
    const stop = window.setTimeout(() => {
      window.clearInterval(timer)
      if (frames.length === 0) return
      void reportPerf({
        stamps: [{ at: Date.now(), label: 'entry-trace-v2' }],
        diagnostic: 'entry-trace-v2',
        sessionId: sessionId,
        bundle,
        frames,
      }, 'entry-trace-v2').catch(() => undefined)
    }, 10_000)
    return () => { window.clearInterval(timer); window.clearTimeout(stop) }
  }, [sessionId])
  useEffect(() => {
    if (typeof window === 'undefined' || !new URLSearchParams(window.location.search).has('debug')) return
    const target = window as Window & { __palmRows?: readonly RenderMessage[] }
    target.__palmRows = messages
    return () => { if (target.__palmRows === messages) delete target.__palmRows }
  }, [messages])
}
