import { isRecord } from './mobile/projections/json.ts'
import { replacedToolSeq, type WireEvent } from './mobile/render/messages.ts'

interface Replacement {
  sessionId: string
  identity: string
  target: number
  seq: number
  bytes: number
  data: unknown
}

function toolIdentity(data: unknown): string | undefined {
  if (!isRecord(data)) return undefined
  const { turn, step, message } = data
  if (!Number.isSafeInteger(turn) || !Number.isSafeInteger(step)
    || !isRecord(message) || !isRecord(message['source'])) return undefined
  const call = message['source']['callId']
  return typeof call === 'string' && call ? `${turn}:${step}:${call}` : undefined
}

/** A page read backwards can reach the original result long after the page
 * with its replacement. Keep only observed edits, bounded across all sessions.
 * History and search cursors always refer to the unmodified event stream. */
export class HistoryToolResults {
  private readonly edits = new Map<string, Replacement>()
  private bytes = 0

  constructor(private readonly maxBytes = 4 * 1024 * 1024, private readonly maxEntries = 1024) {}

  clear(sessionId?: string): void {
    for (const [key, edit] of this.edits) {
      if (sessionId === undefined || edit.sessionId === sessionId) this.remove(key, edit)
    }
  }

  private remove(key: string, edit: Replacement): void {
    this.bytes -= edit.bytes
    this.edits.delete(key)
  }

  remember(sessionId: string, event: WireEvent): void {
    const target = replacedToolSeq(event)
    if (target === undefined || !Number.isSafeInteger(event.seq)) return
    const identity = toolIdentity(event.data)
    if (!identity) return
    const key = sessionId + ':' + event.seq
    if (this.edits.has(key)) return
    const bytes = Buffer.byteLength(JSON.stringify(event.data))
    if (bytes > this.maxBytes) return
    this.edits.set(key, { sessionId, identity, target, seq: event.seq, bytes, data: event.data })
    this.bytes += bytes
    for (const [id, edit] of this.edits) {
      if (this.bytes <= this.maxBytes && this.edits.size <= this.maxEntries) break
      this.remove(id, edit)
    }
  }

  project(sessionId: string, events: WireEvent[], throughSeq: number): WireEvent[] {
    const last = events.at(-1)?.seq
    if (last === undefined || !Number.isSafeInteger(throughSeq) || last > throughSeq) return events
    // Edits inside this page are handled by the normal chronological fold.
    const active = new Map<number, Replacement>()
    for (const edit of this.edits.values()) {
      if (edit.sessionId !== sessionId || edit.seq <= last || edit.seq > throughSeq) continue
      if (edit.seq > (active.get(edit.target)?.seq ?? -1)) active.set(edit.target, edit)
    }
    const projected = active.size === 0 ? events : events.map(event => {
      if (event.type !== 'tool/result') return event
      const edit = active.get(replacedToolSeq(event) ?? event.seq)
      if (!edit || toolIdentity(event.data) !== edit.identity) return event
      return { ...event, data: edit.data }
    })
    for (const event of events) if (event.surfaceOp) this.remember(sessionId, event)
    return projected
  }
}
