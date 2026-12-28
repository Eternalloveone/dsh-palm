/** Drain durable offline prompts once per reconnect. Show unconfirmed claims
 * only in the owning session. Explicit retries recheck the original request. */
import { useEffect, useRef, useState } from 'react'
import { listOutbox, removeFromOutbox, type OutboxEntry } from '../../../platform/offline.ts'
import { outboxChannel } from '../../../platform/outbox-watch.ts'
import { useSessionState } from './use-session-scope.ts'

export function useChatOutboxFlush(
  offline: boolean, flushQueue: (retry?: OutboxEntry) => void | Promise<void>, sessionId = '',
  otherReviews?: (count: number) => void,
) {
  const [pending, setPending] = useSessionState<OutboxEntry | undefined>(sessionId, undefined)
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const refresh = async () => {
    const entries = await listOutbox()
    const first = entries.find(item => item.sessionId === sessionId)
    otherReviews?.(new Set(entries.filter(item => item.sending && item.sessionId !== sessionId).map(item => item.sessionId)).size)
    setPending(first?.sending ? first : undefined)
  }
  useEffect(() => {
    if (offline) return
    let active = true
    const channel = outboxChannel()
    const resync = () => { if (active) void refresh() }
    if (channel) channel.onmessage = resync
    window.addEventListener('focus', resync)
    void listOutbox().then(async entries => {
      if (!active) return
      if (!entries.length) { setPending(undefined); otherReviews?.(0); return }
      await flushQueue()
      if (active) await refresh()
    })
    return () => {
      active = false
      channel?.close()
      window.removeEventListener('focus', resync)
    }
  }, [offline, flushQueue, sessionId])
  async function resolve(action: 'check' | 'retry' | 'discard') {
    if (!pending || offline || lock.current) return
    lock.current = true
    setBusy(true)
    try {
      if (action === 'discard') await removeFromOutbox(pending.id)
      await flushQueue(action === 'retry' ? pending : undefined)
      await refresh()
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  return !offline && pending ? { text: pending.text, id: pending.id, busy, resolve } : undefined
}

/** Only share session identities with navigation. */
export async function reviewSessionIds() {
  return new Set((await listOutbox()).filter(entry => entry.sending).map(entry => entry.sessionId))
}
