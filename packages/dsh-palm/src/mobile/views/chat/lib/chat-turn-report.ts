/** Read report cards from a bounded, consistent cut of the session history. */
import { reportPerf } from '../../../data/diag.ts'
import { history } from '../../../data/session.ts'
import { foldEvents, type RenderMessage, type WireEvent } from '../../../render/messages.ts'

export async function loadTurnReportRows(
  sessionId: string, wanted: readonly number[], signal?: AbortSignal, throughSeq?: number,
): Promise<RenderMessage[]> {
  return (await readTurnReports(sessionId, wanted, signal, throughSeq)).rows
}

export async function readTurnReports(
  sessionId: string, wanted: readonly number[], signal?: AbortSignal, throughSeq?: number,
): Promise<{ rows: RenderMessage[]; pages: number; whole: boolean }> {
  let pages = 0
  const incomplete = () => ({ rows: [], pages, whole: false })
  if (!wanted.length || signal?.aborted) return incomplete()
  const remaining = new Set(wanted)
  const chunks: WireEvent[][] = []
  let cursor: number | undefined
  let source: string | undefined
  for (; pages < REPORT_FALLBACK_MAX_PAGES;) {
    const raw = await history(sessionId, cursor, REPORT_FALLBACK_PAGE_MESSAGES, signal, undefined, throughSeq)
    pages++
    if (signal?.aborted || raw.stale || (source && raw.source !== source)
      || (throughSeq !== undefined && raw.throughSeq !== throughSeq)) return incomplete()
    source = raw.source
    throughSeq = raw.throughSeq
    const events = raw.events.map(entry => entry.view === undefined
      ? entry.event : { ...entry.event, view: entry.view }) as WireEvent[]
    const first = events[0]?.seq
    if (first === undefined) break
    if (cursor !== undefined && first >= cursor) return incomplete()
    chunks.push(events)
    for (const event of events) {
      if (event.type !== 'turn/start') continue
      const turn = (event.data as { turn?: unknown } | undefined)?.turn
      if (typeof turn === 'number') remaining.delete(turn)
    }
    if (!remaining.size || !raw.hasMore) break
    cursor = first
  }
  const rows = foldEvents(chunks.reverse().flat()).filter(row =>
    row.kind === 'turn' && !row.guessed && row.turn !== undefined && wanted.includes(row.turn))
  return { rows, pages, whole: !remaining.size }
}

/**
 * Report what a page actually looked like when its report card could not be
 * produced. The host writes this next to its perf captures and names the file
 * itself (see `reportPerf`), so this is write-only and path-free — and it is the
 * only way to see the phone's real payload without a device console.
 */
export function reportCardDiagnostic(
  rows: readonly RenderMessage[],
  missing: readonly number[],
  attempt: { pages: number; whole: boolean; source?: 'network' | 'cache' },
): void {
  const brief = rows.slice(-40).map(row => ({
    id: row.id,
    kind: row.kind,
    turn: row.turn ?? null,
    seq: row.seq,
    text: (row.text ?? '').length,
    tools: (row.tools ?? []).map(tool => ({
      name: tool.name,
      state: tool.state,
      args: (tool.arguments ?? '').length,
      view: tool.view !== undefined,
    })),
    deliverables: row.deliverables?.length ?? 0,
    produced: row.produced?.length ?? 0,
  }))
  try {
    void reportPerf({
      stamps: [{ at: Date.now(), label: 'carddiag' }],
      diagnostic: 'turn-report-missing',
      at: Date.now(),
      source: attempt.source ?? 'network',
      rowCount: rows.length,
      rows: brief,
      missing: [...missing],
      pages: attempt.pages,
      wholeTurn: attempt.whole,
    }, 'carddiag').catch(() => { /* 诊断本身失败不影响聊天 */ })
  } catch {
    // 老宿主没有这个入口时也只是少一条诊断：聊天照常。
  }
}

/**
 * 卡片缺席时回读日志的粒度与上限：每页消息数（与宿主 history 的默认页同量级）
 * 与最多翻几页。翻到那一轮的 turn/start 就停，所以多数会话只要一两页。
 */
export const REPORT_FALLBACK_PAGE_MESSAGES = 25

/**
 * 最多翻几页（2026-11-14：6 → 3）。
 *
 * 每页 25 条在真机上约 90 KB（gzip），6 页就是 540 KB、6 个串行来回。补不到就按
 * 「确实没有」处理（那条诊断照旧上报），而翻到的概率集中在最近一两页 ——
 * 剩下的预算不值得用"切一次会话多等半秒"来换。
 */
export const REPORT_FALLBACK_MAX_PAGES = 3

/** 交付卡补读只覆盖最近几轮：再往前的历史轮次不该在翻页时「长出来」。 */
export const REPORT_RECOVERY_WINDOW_TURNS = 2
