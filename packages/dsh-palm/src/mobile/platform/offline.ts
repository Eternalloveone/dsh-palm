/** Durable offline prompts with a memory fallback. A successful read merges
 * both stores and a committed claim precedes each send. */
import { isArchivedSessionId } from '../session/list-persist.ts'
import { palmStore } from './palm-db.ts'
import { notifyOutboxChanged } from './outbox-watch.ts'

export interface OutboxEntry {
  id: string
  sessionId: string
  text: string
  queuedAt: number
  /** A crash after a send requires positive confirmation before automatic removal. */
  sending?: boolean
  claim?: number
}

function validPrompt(entry: OutboxEntry | undefined): entry is OutboxEntry {
  return !!entry && typeof entry.id === 'string' && !!entry.id && typeof entry.sessionId === 'string'
    && !!entry.sessionId && typeof entry.text === 'string' && !!entry.text && Number.isFinite(entry.queuedAt)
    && (entry.sending === undefined || typeof entry.sending === 'boolean')
    && (entry.claim === undefined || (Number.isSafeInteger(entry.claim) && entry.claim >= 0))
}

const memoryQueue = new Map<string, OutboxEntry>()
let flushing = false
let generation = 0
// Local fallback operations serialize here, durable changes serialize in IndexedDB.
let storage = Promise.resolve()
function serialized<T>(operation: () => Promise<T>): Promise<T> {
  const result = storage.then(operation)
  storage = result.then(() => {}, () => {})
  return result
}

export function enqueuePrompt(entry: OutboxEntry): Promise<void | 'memory'> {
  return serialized(async () => {
    if (!validPrompt(entry) || isArchivedSessionId(entry.sessionId)) throw new Error('invalid or archived prompt')
    try {
      await palmStore('outbox', 'readwrite', store => {
        const get = store.get(entry.id)
        get.onsuccess = () => {
          if (!validPrompt(get.result)) store.put(memoryQueue.get(entry.id) ?? entry)
        }
      })
      memoryQueue.delete(entry.id)
    } catch {
      if (!memoryQueue.has(entry.id)) memoryQueue.set(entry.id, { ...entry })
      return 'memory' as const
    }
  })
}

export function listOutbox(): Promise<OutboxEntry[]> {
  return serialized(async () => {
    // A committed copy takes precedence, especially if another tab has claimed it.
    const byId = new Map(memoryQueue)
    try {
      await palmStore('outbox', memoryQueue.size ? 'readwrite' : 'readonly', store => {
        const get = store.getAll()
        get.onsuccess = () => {
          for (const row of get.result) if (validPrompt(row)) byId.set(row.id, row)
          for (const [id, row] of memoryQueue) if (byId.get(id) === row) store.put(row)
        }
      })
      memoryQueue.clear()
    } catch { /* Keep memory entries until the merge transaction commits. */ }
    return [...byId.values()].sort((a, b) => a.queuedAt - b.queuedAt)
  })
}

export function removeFromOutbox(id: string): Promise<void> {
  return serialized(async () => {
    memoryQueue.delete(id)
    await palmStore('outbox', 'readwrite', store => { store.delete(id) }).catch(() => {})
  }).then(notifyOutboxChanged)
}

export function removeOutboxForSession(sessionId: string): Promise<void> {
  return serialized(async () => {
    for (const [id, entry] of memoryQueue) if (entry.sessionId === sessionId) memoryQueue.delete(id)
    await palmStore('outbox', 'readwrite', store => {
      const get = store.getAll()
      get.onsuccess = () => {
        for (const entry of get.result) if (entry?.sessionId === sessionId) store.delete(entry.id)
      }
    }).catch(() => {})
  }).then(notifyOutboxChanged)
}
export function dropOutbox(): Promise<void> {
  generation += 1
  return serialized(async () => {
    memoryQueue.clear()
    await palmStore('outbox', 'readwrite', store => { store.clear() }).catch(() => {})
  }).then(notifyOutboxChanged)
}

/** A deleted session is no longer a valid retry target. */
export class PermanentOutboxError extends Error {}
/** Only a definite refusal permits another automatic attempt. */
export class RejectedOutboxError extends Error {}

/** Compare-and-swap the observed claim, including across tabs and manual retries. */
function setSending(expected: OutboxEntry, sending: boolean): Promise<OutboxEntry | undefined> {
  const { id } = expected
  const update = (entry: OutboxEntry | undefined) => {
    if (!validPrompt(entry) || entry.claim !== expected.claim || !!entry.sending !== !!expected.sending
      || entry.sessionId !== expected.sessionId || entry.text !== expected.text) return
    return { ...entry, sending, claim: (entry.claim ?? 0) + 1 }
  }
  return serialized(async () => {
    if (memoryQueue.has(id)) {
      const entry = update(memoryQueue.get(id))
      if (entry) memoryQueue.set(id, entry)
      return entry
    }
    return await palmStore<OutboxEntry | undefined>('outbox', 'readwrite', (store, result) => {
      const get = store.get(id)
      get.onsuccess = () => {
        const entry = update(get.result)
        if (!entry) return
        store.put(entry)
        result(entry)
      }
    }).catch(() => undefined)
  })
}
export interface FlushResult { sent: number; failed: number; uncertain?: number }

/** Flush in order per session. A temporary failure, unknown receipt or another
 * tab's claim is a barrier for that session only. */
export async function flushOutbox(
  send: (entry: OutboxEntry) => Promise<unknown>,
  accepted?: (sessionId: string, requestId: string) => Promise<boolean>,
  retry?: OutboxEntry,
): Promise<FlushResult> {
  if (flushing) return { sent: 0, failed: 0 }
  flushing = true
  const activeGeneration = generation
  try {
    const confirm = ({ sessionId, id }: OutboxEntry) => accepted?.(sessionId, id).catch(() => undefined)
    let sent = 0, failed = 0, uncertain = 0
    const paused = new Set<string>()
    for (const candidate of await listOutbox()) {
      if (generation !== activeGeneration) break
      const { sessionId, id } = candidate
      if (isArchivedSessionId(sessionId) || paused.has(sessionId)) continue
      if (candidate.sending) {
        const receipt = await confirm(candidate)
        if (generation !== activeGeneration) break
        if (receipt) {
          await removeFromOutbox(id)
          sent++
          continue
        }
        if (receipt !== false || retry?.id !== id || retry.sessionId !== sessionId || retry.claim !== candidate.claim) {
          paused.add(sessionId)
          uncertain++
          continue
        }
      }
      const entry = await setSending(candidate, true)
      if (!entry || generation !== activeGeneration || isArchivedSessionId(sessionId)) {
        paused.add(sessionId)
        continue
      }
      try {
        await send(entry)
      } catch (error) {
        if (generation !== activeGeneration) break
        if (error instanceof PermanentOutboxError) {
          await removeFromOutbox(id)
          failed++
          continue
        }
        // A missing response is ambiguous. Keep the claim until the host
        // confirms delivery or the user explicitly approves a retry.
        const refused = error instanceof RejectedOutboxError
        if (refused || !await confirm(entry)) {
          if (generation !== activeGeneration) break
          paused.add(sessionId)
          if (refused) { await setSending(entry, false); failed++ }
          else uncertain++
          notifyOutboxChanged()
          continue
        }
      }
      sent++
      if (generation === activeGeneration) await removeFromOutbox(id)
    }
    return uncertain ? { sent, failed, uncertain } : { sent, failed }
  } finally {
    flushing = false
  }
}

/** Test seam: reset the memory fallback between tests. */
export function resetOutboxForTest(): void {
  memoryQueue.clear()
  generation += 1
  flushing = false
}
