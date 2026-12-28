/** A local recovery copy. The host queue can disappear before its message
 * reaches the transcript, so missing evidence alone must not start a retry. */

/** One message the phone queued on the host. */
export interface QueuedEcho {
  /** Session the message was queued into. */
  sessionId: string
  requestId?: string
  itemId?: string
  afterSeq?: number
  /** The text that was queued. */
  text: string
  /** When it was queued (epoch ms). */
  at: number
  /**
   * When the phone last saw it sitting in the host queue (epoch ms).
   *
   * Absence from the queue alone proves nothing: a queued message leaves the
   * queue exactly when the host claims it as the next turn. Only a copy that
   * has been gone from the queue for a while is suspicious.
   */
  seenAt?: number
}

/** Storage key (localStorage; the list is tiny and only read on inbox refreshes). */
const ECHO_KEY = 'dsh.palm.queuedEcho'
/** Bound on remembered items so a long queue cannot grow without end. */
const MAX_ECHOES = 20

/** Collapse whitespace so "a  b" and "a b" compare equal. */
export function normalizeEchoText(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** Read the remembered items (bad payloads are dropped, never thrown). */
export function readQueuedEchoes(): QueuedEcho[] {
  try {
    const raw = localStorage.getItem(ECHO_KEY)
    if (raw === null || raw === '') return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry): entry is QueuedEcho => {
      if (typeof entry !== 'object' || entry === null) return false
      const value = entry as Record<string, unknown>
      if (typeof value.sessionId !== 'string' || typeof value.text !== 'string' || typeof value.at !== 'number') return false
      if (value.requestId !== undefined && typeof value.requestId !== 'string') return false
      if (value.itemId !== undefined && typeof value.itemId !== 'string') return false
      if (value.afterSeq !== undefined && !Number.isFinite(value.afterSeq)) return false
      return value.seenAt === undefined || typeof value.seenAt === 'number'
    })
  } catch {
    return []
  }
}

function writeQueuedEchoes(echoes: QueuedEcho[]): void {
  try { localStorage.setItem(ECHO_KEY, JSON.stringify(echoes.slice(-MAX_ECHOES))) } catch { /* private mode */ }
}

type Item = { id?: string; requestId?: string }
function matches(entry: QueuedEcho, text: string, item: Item): boolean {
  if (entry.requestId && item.requestId) return entry.requestId === item.requestId
  if (entry.itemId && item.id) return entry.itemId === item.id
  // Text is a key only for an explicit operation on an unlabelled legacy copy.
  return !entry.requestId && !entry.itemId && !item.requestId && !item.id
    && normalizeEchoText(entry.text) === normalizeEchoText(text)
}

/** Legacy entries have text only. A fresh identified submission cannot replace them. */
export function rememberQueuedEcho(echo: QueuedEcho): void {
  const echoes = readQueuedEchoes()
  const previous = echoes.find(entry => entry.sessionId === echo.sessionId
    && !!(entry.requestId || entry.itemId) === !!(echo.requestId || echo.itemId)
    && matches(entry, echo.text, { id: echo.itemId, requestId: echo.requestId }))
  const rest = echoes.filter(entry => entry !== previous)
  rest.push({ ...previous, ...echo, at: previous?.at ?? echo.at })
  writeQueuedEchoes(rest)
}

export function markQueuedEchoSeen(sessionId: string, text: string, at: number, item: Item = {}): void {
  const echoes = readQueuedEchoes()
  const echo = echoes.find(entry => entry.sessionId === sessionId && matches(entry, text, item))
  if (echo === undefined) return
  echo.seenAt = at
  if (item.id) echo.itemId = item.id
  writeQueuedEchoes(echoes)
}

export function forgetQueuedEcho(sessionId: string, text?: string, item: Item = {}): void {
  writeQueuedEchoes(readQueuedEchoes().filter(entry => entry.sessionId !== sessionId
    || (text !== undefined && !matches(entry, text, item))))
}

export function reconcileQueuedEchoes(
  sessionId: string,
  rows: readonly (Item & { kind: string; text: string; seq: number; sourceKind?: string })[],
  queue: readonly (Item & { text: string })[],
  now: number,
): QueuedEcho[] {
  const missing: QueuedEcho[] = []
  for (const echo of readQueuedEchoes()) {
    if (echo.sessionId !== sessionId) continue
    if (!echo.requestId && !echo.itemId) {
      // Same text in a live queue delays an offer. It cannot identify or retire this copy.
      if (queue.some(item => normalizeEchoText(item.text) === normalizeEchoText(echo.text))) {
        markQueuedEchoSeen(sessionId, echo.text, now)
      } else missing.push(echo)
      continue
    }
    const pending = queue.find(item => matches(echo, item.text, item))
    if (pending) { markQueuedEchoSeen(sessionId, pending.text, now, pending); continue }
    const delivered = rows.some(row => row.kind === 'user' && (!row.sourceKind || row.sourceKind === 'user')
      && (echo.afterSeq === undefined || row.seq > echo.afterSeq) && matches(echo, row.text, row))
    if (delivered) forgetQueuedEcho(sessionId, echo.text, { id: echo.itemId, requestId: echo.requestId })
    else missing.push(echo)
  }
  return missing
}

/** Options for {@link lostQueuedEchoes}. */
export interface LostEchoOptions {
  /** Current time (epoch ms) — injected so the rule stays testable. */
  now: number
  /**
   * How long a copy must have been missing from the queue before it counts as
   * lost. Anything shorter races the host's claim and the transcript frame.
   */
  quietMs: number
}

/**
 * Drop every remembered echo.
 *
 * Pairing teardown calls this: the copies exist to catch "queued but never
 * delivered" across a restart, and they belong to the identity that queued
 * them — keeping them after a revoke would offer the next identity a restore of
 * somebody else's text.
 */
export function clearQueuedEchoes(): void {
  try { localStorage.removeItem(ECHO_KEY) } catch { /* private mode: nothing persisted */ }
}

/**
 * Copies the host no longer has and the transcript never received.
 *
 * @param echoes - Remembered queue copies.
 * @param sessionId - Session being viewed.
 * @param queueTexts - Texts still sitting in the host's inbox.
 * @param transcriptTexts - User texts already in the transcript.
 * @param options - Clock + quiet window (see {@link LostEchoOptions}).
 */
export function lostQueuedEchoes(
  echoes: readonly QueuedEcho[],
  sessionId: string,
  queueTexts: readonly string[],
  transcriptTexts: readonly string[],
  options: LostEchoOptions,
): QueuedEcho[] {
  const queue = new Set(queueTexts.map(normalizeEchoText))
  const delivered = new Set(transcriptTexts.map(normalizeEchoText))
  return echoes.filter(entry => {
    if (entry.sessionId !== sessionId) return false
    const key = normalizeEchoText(entry.text)
    if (key === '') return false
    if (queue.has(key) || delivered.has(key)) return false
    const quietSince = entry.seenAt ?? entry.at
    return options.now - quietSince >= options.quietMs
  })
}
