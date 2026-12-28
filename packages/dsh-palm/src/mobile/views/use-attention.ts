import { useEffect, useState } from 'react'
import type { MuxFrame } from '../../api-proxy-types'
import type { HostBridge } from '../kernels/host-bridge.ts'
import { reviewSessionIds } from './chat/hooks/use-chat-outbox-flush.ts'
import { outboxChannel } from '../platform/outbox-watch.ts'
import { isArchivedSessionId } from '../session/list-persist.ts'

/** Navigation needs the actionable kinds, never the message body or approval payload. */
export function useAttention(visible: boolean, bridge: HostBridge<MuxFrame> | undefined, mux: { pendingSnapshot(): { sessionId: string; kind: 'approval' | 'question' }[] } | undefined) {
  const [labels, setLabels] = useState(new Map<string, string>())
  useEffect(() => {
    if (!visible) return
    let revision = 0
    let review: string[] = []
    const update = () => {
      const next = new Map<string, string>()
      const add = (id: string, label: string) => {
        if (!isArchivedSessionId(id)) next.set(id, next.has(id) ? next.get(id) + ' · ' + label : label)
      }
      for (const item of mux?.pendingSnapshot?.() ?? []) add(item.sessionId, item.kind === 'question' ? '待回答' : '待审批')
      for (const id of review) add(id, '待核实')
      setLabels(next)
    }
    const refresh = () => {
      const request = ++revision
      void reviewSessionIds().then(rows => {
        if (request !== revision) return
        review = [...rows]
        update()
      })
    }
    const unsubscribe = bridge?.onFrame(frame => {
      if (frame.type.startsWith('approval/') || frame.type.startsWith('question/')) update()
    })
    const channel = outboxChannel()
    if (channel) channel.onmessage = refresh
    window.addEventListener('focus', refresh)
    update()
    refresh()
    return () => {
      ++revision
      unsubscribe?.()
      channel?.close()
      window.removeEventListener('focus', refresh)
    }
  }, [visible, bridge, mux])
  return labels
}
