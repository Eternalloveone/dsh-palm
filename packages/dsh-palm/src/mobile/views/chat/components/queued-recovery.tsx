import { useEffect, useState } from 'react'
import { Button } from '../../../ui/primitives.tsx'
import { queueAuthoritative } from '../../../stream/session-store.ts'
import { forgetQueuedEcho, reconcileQueuedEchoes, type QueuedEcho } from '../../../session/queued-echo.ts'
import type { RenderMessage } from '../../../render/messages.ts'
import type { QueueItemView } from '../../../mobile-types.ts'
import { LOST_ECHO_QUIET_MS } from '../lib/chat-constants.ts'

/** Missing evidence on an idle, authoritative queue only warrants an offer.
 * Never overwrite the draft or start another turn without the user's choice. */
export function QueuedRecovery({ sessionId, items, rows, running, setInput }: {
  sessionId: string
  items: readonly QueueItemView[]
  rows: readonly RenderMessage[]
  running: boolean
  setInput: (update: (previous: string) => string) => void
}) {
  const [offer, setOffer] = useState<QueuedEcho>()
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const now = Date.now()
    const missing = reconcileQueuedEchoes(sessionId, rows, items, now)
    if (running || !queueAuthoritative(sessionId) || !missing.length) { setOffer(undefined); return }
    const first = missing[0]!
    const remaining = (first.seenAt ?? first.at) + LOST_ECHO_QUIET_MS - now
    if (remaining <= 0) { setOffer(first); return }
    setOffer(undefined)
    const timer = setTimeout(() => setRevision(n => n + 1), Math.min(remaining, LOST_ECHO_QUIET_MS))
    return () => clearTimeout(timer)
  }, [sessionId, items, rows, running, revision])
  if (!offer || running || offer.sessionId !== sessionId) return null
  const resolve = (restore: boolean) => {
    if (!queueAuthoritative(sessionId)) return
    const missing = reconcileQueuedEchoes(sessionId, rows, items, Date.now())
    if (missing.some(entry => entry.at === offer.at && entry.text === offer.text
      && entry.requestId === offer.requestId && entry.itemId === offer.itemId)) {
      forgetQueuedEcho(sessionId, offer.text, { id: offer.itemId, requestId: offer.requestId })
      if (restore) setInput(previous => previous.trim() ? previous + '\n' + offer.text : offer.text)
    }
    setRevision(n => n + 1)
  }
  return (
    <div className="chat-offline-banner" data-state="review" role="group" aria-label="核实排队消息">
      <details><summary>排队消息去向待核实，请先检查聊天记录</summary><p>{offer.text}</p></details>
      <Button onClick={() => resolve(true)}>恢复到输入框</Button>
      <Button onClick={() => resolve(false)}>忽略</Button>
    </div>
  )
}
