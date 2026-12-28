/**
 * Search index maintenance: full backfill once per session, then "newer" syncs.
 *
 * The index only ever learns from the caller (`listSessions` roster + a
 * `readRows` page reader that folds history the same way the chat renders), so
 * this module stays testable and free of host imports.
 *
 * Sync rules per session:
 *   - never indexed, or an earlier full walk was cut short → `full`
 *     (walk newest → oldest, resuming from `oldestSeq` when a pass ran out of pages)
 *   - `updatedAt` moved past the indexed watermark              → `newer`
 *     (walk newest → oldest until the page reaches the watermark)
 *   - `updatedAt` unchanged and complete                        → `skip` (zero history reads)
 *   - gone from the roster                                      → drop its docs
 */

import type { SearchIndex, SearchIndexRow } from './search-index.ts'

/** Session metadata the indexer needs (a subset of the roster row). */
export interface SyncSessionMeta {
  sessionId: string
  updatedAt: number
  /** Latest event seen by the host, including rows that do not produce a document. */
  asOfSeq?: number
  title?: string
  workspaceId?: string
}

/** A page of folded, seq-mapped rows read from one session's history. */
export interface SyncPage {
  rows: readonly SearchIndexRow[]
  hasMore: boolean
  /**
   * Cursor for the NEXT (older) read, derived from every event in the page —
   * not just the rows that made it into the index. A page can fold to zero
   * rows (a stretch of tool/reasoning events) while `hasMore` stays true; without
   * this cursor such a page is a dead end and the session can never finish
   * (measured: 59/317 sessions stuck mid-walk, every pass re-reading the same page).
   */
  nextBeforeSeq?: number
  throughSeq?: number
  /** Host snapshot shared by all pages of this read. */
  cut?: number
  title?: string
}

export type SyncMode = 'full' | 'newer' | 'skip'

export interface SyncPlan {
  mode: SyncMode
  /** Why this decision was made (shows up in the shadow log / diagnostics). */
  reason: string
}

/** Decide whether a session needs indexing, without reading any history. */
export function planSync(
  meta: SyncSessionMeta,
  state: { updatedAt: number; title?: string; complete: boolean; indexedThroughSeq: number; oldestSeq?: number } | undefined,
): SyncPlan {
  if (state === undefined) return { mode: 'full', reason: 'not-indexed' }
  if (!state.complete) return { mode: 'full', reason: 'resume' }
  if (meta.updatedAt > state.updatedAt || (meta.title !== undefined && meta.title !== state.title)
    || (meta.asOfSeq ?? -1) > state.indexedThroughSeq) return { mode: 'newer', reason: 'updated' }
  return { mode: 'skip', reason: 'fresh' }
}

export interface SearchIndexerDeps {
  index: SearchIndex
  /** Ordinary (non-subagent) sessions only — the roster the phone may show. */
  listSessions(): Promise<readonly SyncSessionMeta[] | { sessions: readonly SyncSessionMeta[]; partial: boolean }>
  /** Read one history page, folded and seq-mapped. `beforeSeq` walks backwards. */
  readRows(sessionId: string, beforeSeq: number | undefined, maxMessages: number, cut?: number): Promise<SyncPage>
  now?(): number
  log?(message: string): void
  /** History messages requested per page (the host default elsewhere is 25). */
  pageSize?: number
  /** Cap on pages per session per run (a huge session resumes on the next run). */
  maxPagesPerSession?: number
  /** Pause between pages so the host event loop stays responsive. */
  throttleMs?: number
  /** Sessions walked concurrently. */
  concurrency?: number
}

export interface SyncRunResult {
  sessions: number
  indexed: number
  docs: number
  pages: number
  skipped: number
  dropped: number
  tookMs: number
  errors: number
  /** Sessions whose older history was skipped (tool-only stretch / page cap). */
  truncated: number
}

export interface SearchIndexerStatus {
  running: boolean
  /** The last pass completed without read errors or pagination caps. */
  ready: boolean
  sessionsTotal: number
  sessionsIndexed: number
  docs: number
  bytes: number
  lastRun?: { tookMs: number; sessions: number; docs: number; pages: number; indexed: number; skipped: number }
}

const DEFAULT_PAGE_SIZE = 60
const DEFAULT_MAX_PAGES = 240
const DEFAULT_THROTTLE_MS = 60
const DEFAULT_CONCURRENCY = 4
/** Delay before the very first background walk (let the host finish booting). */
export const DEFAULT_START_DELAY_MS = 15_000
/** Re-check cadence once the first pass finished. */
export const DEFAULT_RESYNC_MS = 5 * 60_000

function sleep(ms: number): Promise<void> {
  return ms <= 0 ? Promise.resolve() : new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Background indexer. `runOnce()` is the unit of work; `start()` wires it to a
 * delayed first pass plus a periodic re-sync, and never throws outward: a failed
 * pass leaves the previous index content in place and simply retries later.
 */
export class SearchIndexer {
  private readonly deps: SearchIndexerDeps
  private readonly pageSize: number
  private readonly maxPages: number
  private readonly throttleMs: number
  private readonly concurrency: number
  private timer: ReturnType<typeof setTimeout> | undefined
  private active?: Promise<SyncRunResult>
  private rerun = false
  private observed = new Map<string, number>()
  private stopped = false
  private lastRun: SyncRunResult | undefined
  private sessionsTotal = 0
  private sessionsIndexed = 0
  private lastAt = 0

  constructor(deps: SearchIndexerDeps) {
    this.deps = deps
    this.pageSize = deps.pageSize ?? DEFAULT_PAGE_SIZE
    this.maxPages = deps.maxPagesPerSession ?? DEFAULT_MAX_PAGES
    this.throttleMs = deps.throttleMs ?? DEFAULT_THROTTLE_MS
    this.concurrency = Math.max(1, deps.concurrency ?? DEFAULT_CONCURRENCY)
  }

  /**
   * 宿主的 updatedAt 可能只反映最后一次提问。用真正读到的日志尾或 turn/end 补齐。
   * 只在本次观察比索引更新时唤醒后台，不为翻阅旧消息反复扫描名册。
   */
  observeTail(sessionId: string, seq: number): boolean {
    if (this.stopped || !Number.isSafeInteger(seq) || seq < 0 || seq <= (this.observed.get(sessionId) ?? -1)) return false
    this.observed.delete(sessionId)
    this.observed.set(sessionId, seq)
    if (this.observed.size > 512) this.observed.delete(this.observed.keys().next().value!)
    return seq > (this.deps.index.sessionState(sessionId)?.indexedThroughSeq ?? -1)
  }

  /** 同步中到来的多次变更合并成一轮后续检查。 */
  kick(): void {
    if (this.stopped) return
    if (this.active) { this.rerun = true; return }
    void this.runOnce().catch(() => undefined)
  }

  /** All triggers share one writer. A mutation during a pass queues one more pass. */
  runOnce(): Promise<SyncRunResult> {
    if (this.active) return this.active
    const active = this.syncRoster().finally(() => {
      this.active = undefined
      if (this.rerun) { this.rerun = false; this.kick() }
    })
    return this.active = active
  }

  private async syncRoster(): Promise<SyncRunResult> {
    const started = this.now()
    const listing = await this.deps.listSessions()
    if (this.stopped) throw new Error('search index stopped')
    const roster = 'sessions' in listing ? listing.sessions : listing
    const partial = 'sessions' in listing && listing.partial
    this.sessionsTotal = roster.length
    const rosterIds = new Set(roster.map(item => item.sessionId))
    let dropped = 0
    for (const sessionId of partial ? [] : this.deps.index.indexedSessionIds()) {
      if (rosterIds.has(sessionId)) continue
      this.deps.index.dropSession(sessionId)
      this.observed.delete(sessionId)
      dropped += 1
    }

    const queue = [...roster]
    const totals: SyncRunResult = { sessions: roster.length, indexed: 0, docs: 0, pages: 0, skipped: 0, dropped, tookMs: 0, errors: 0, truncated: 0 }
    let next = 0
    const worker = async (): Promise<void> => {
      while (!this.stopped && next < queue.length) {
        const position = next
        next += 1
        const meta = queue[position]
        if (meta === undefined) continue
        const state = this.deps.index.sessionState(meta.sessionId)
        const asOfSeq = Math.max(meta.asOfSeq ?? -1, this.observed.get(meta.sessionId) ?? -1)
        const plan = planSync({ ...meta, asOfSeq }, state)
        if (plan.mode === 'skip') {
          totals.skipped += 1
          continue
        }
        try {
          totals.docs += await this.syncSession(meta, state, plan, totals)
          totals.indexed += 1
        } catch (error) {
          totals.errors += 1
          this.log(`sync failed for ${meta.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(this.concurrency, queue.length) }, () => worker()))
    totals.tookMs = this.now() - started
    this.lastRun = totals
    this.lastAt = this.now()
    this.sessionsIndexed = roster.length - totals.skipped
    this.log(`pass: ${totals.indexed}/${totals.sessions} sessions, ${totals.docs} docs, ${totals.pages} pages, ${totals.truncated} truncated, ${totals.tookMs}ms`)
    return totals
  }

  private async syncSession(
    meta: SyncSessionMeta,
    state: { updatedAt: number; title?: string; complete: boolean; indexedThroughSeq: number; oldestSeq: number } | undefined,
    plan: SyncPlan,
    totals: SyncRunResult,
  ): Promise<number> {
    const collected: SearchIndexRow[] = []
    const watermark = state?.indexedThroughSeq ?? -1
    const full = plan.mode === 'full'
    // A resumed full walk continues from the oldest seq already indexed.
    let beforeSeq: number | undefined = full && state !== undefined && state.oldestSeq >= 0 ? state.oldestSeq : undefined
    const resuming = beforeSeq !== undefined
    let title = meta.title ?? state?.title
    let cut: number | undefined
    let complete = false
    let maxSeq = watermark
    // An incremental read can run out of budget before reaching the old tail.
    // Keep the new segment's frontier in that case so the next pass fills the gap.
    let oldestSeq = resuming ? beforeSeq! : -1
    for (let pageNo = 0; pageNo < this.maxPages; pageNo++) {
      if (this.stopped) throw new Error('search index stopped')
      const page = await this.deps.readRows(meta.sessionId, beforeSeq, this.pageSize, cut)
      cut ??= page.cut
      // Missing roster hints are normal. A resumed walk must not overwrite the opening title.
      if (!resuming && pageNo === 0 && meta.title === undefined && page.title !== undefined) title = page.title
      if (this.stopped) throw new Error('search index stopped')
      totals.pages += 1
      if (page.throughSeq !== undefined && Number.isFinite(page.throughSeq)) maxSeq = Math.max(maxSeq, page.throughSeq)
      let next = page.nextBeforeSeq ?? Infinity
      for (const row of page.rows) {
        collected.push(row)
        maxSeq = Math.max(maxSeq, row.seq)
        next = Math.min(next, row.seq)
      }
      if (Number.isFinite(next) && (oldestSeq < 0 || next < oldestSeq)) oldestSeq = next
      if (!page.hasMore || (!full && watermark >= 0 && next <= watermark)) {
        complete = true
        break
      }
      if (!Number.isFinite(next) || (beforeSeq !== undefined && next >= beforeSeq)) {
        throw new Error('history pagination stalled')
      }
      beforeSeq = next
      if (pageNo + 1 < this.maxPages) await sleep(this.throttleMs)
    }
    if (!complete) totals.truncated += 1
    if (complete && state && state.oldestSeq >= 0 && (oldestSeq < 0 || state.oldestSeq < oldestSeq)) oldestSeq = state.oldestSeq
    return this.deps.index.upsertSession(
      {
        sessionId: meta.sessionId,
        ...(title === undefined ? {} : { title }),
        ...(meta.workspaceId !== undefined ? { workspaceId: meta.workspaceId } : {}),
        // A resume read never saw the current tail, so it cannot certify a later update.
        updatedAt: resuming && state ? state.updatedAt : meta.updatedAt,
        complete,
        indexedThroughSeq: maxSeq,
        oldestSeq,
      },
      collected,
      this.now(),
    )
  }

  /** First pass after {@link DEFAULT_START_DELAY_MS}, then every `resyncMs`. */
  start(options: { delayMs?: number; resyncMs?: number } = {}): void {
    if (this.timer !== undefined || this.stopped) return
    const delay = options.delayMs ?? DEFAULT_START_DELAY_MS
    const resync = options.resyncMs ?? DEFAULT_RESYNC_MS
    const tick = async (): Promise<void> => {
      if (this.stopped) return
      try {
        await this.runOnce()
      } catch (error) {
        this.log(`pass threw: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (this.stopped) return
      this.timer = setTimeout(() => { void tick() }, resync)
      this.timer.unref?.()
    }
    this.timer = setTimeout(() => { void tick() }, delay)
    this.timer.unref?.()
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  status(): SearchIndexerStatus {
    const stats = this.deps.index.stats()
    return {
      running: this.active !== undefined,
      ready: this.lastRun !== undefined && this.lastRun.truncated === 0 && this.lastRun.errors === 0,
      sessionsTotal: this.sessionsTotal,
      sessionsIndexed: this.sessionsIndexed,
      docs: stats.docs,
      bytes: stats.bytes,
      ...(this.lastRun === undefined
        ? {}
        : {
            lastRun: {
              tookMs: this.lastRun.tookMs,
              sessions: this.lastRun.sessions,
              docs: this.lastRun.docs,
              pages: this.lastRun.pages,
              indexed: this.lastRun.indexed,
              skipped: this.lastRun.skipped,
            },
          }),
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private log(message: string): void {
    this.deps.log?.(message)
  }
}
