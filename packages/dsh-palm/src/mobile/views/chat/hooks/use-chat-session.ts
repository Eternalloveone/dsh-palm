/**
 * Chat row-model ownership (the fold).
 *
 * Owns the rendered rows and their single commit point:
 *
 * 1. every content change goes through {@link commitRows} — coalescing,
 *    report-card retention and identity union all happen there;
 * 2. merging is a union (`preferRicherRows`): a page is often poorer than what
 *    is already painted, and a complete row must never be replaced by a
 *    stripped one;
 * 3. report cards are kept across replacements (`keepTurnReports`).
 *
 * @module dsh-palm/mobile/views/chat/use-chat-session
 */

import { useCallback, useRef } from 'react'
import { changedFrom, recordRowChange } from '../../../render/row-change.ts'
import {
  collapseDuplicateRows,
  dedupeById,
  dedupeSameStep,
  keepTurnReports,
  isInvisibleUserRow,
  hideHistoricalProcessCards,
  mergeSameTurnRows,
  preferRicherRows,
  type RenderMessage,
  renderRows,
} from '../../../render/messages.ts'
import { reportDuplicateCards } from '../../../session/duplicate-report.ts'
import { reportError, reportProbe } from '../../../data/diag.ts'
import { useSessionState } from './use-session-scope.ts'
/** Options for the row model. */
export interface ChatSessionOptions {
  sessionId: string
  /** Optional reference mode, e.g. for an equivalence test. */
  incremental?: boolean
  /** First-paint rows (in-memory snapshot). */
  initialRows: RenderMessage[]
  /** The turn currently open (guards guessed report tails). */
  getOpenTurn(): number | undefined
}

/** Row model + the only write entry point. */
export interface ChatSessionHandle {
  /** Rendered rows (what the view paints). */
  rows: RenderMessage[]
  /** Raw setter (rare: clearing a session). */
  setRows: React.Dispatch<React.SetStateAction<RenderMessage[]>>
  /**
   * The single commit point for rendered rows.
   * @param rows - rows for this commit (or a function of the previous rows).
   * @param options.merge - union with the previous rows (default true).
   * @param options.allowGuessedTails - allow guessing report tails from tools.
   */
  commitRows(
    rows: readonly RenderMessage[] | ((previous: readonly RenderMessage[]) => readonly RenderMessage[]),
    options?: { merge?: boolean; allowGuessedTails?: boolean },
  ): void
}

interface LastCommit {
  sessionId: string
  input: readonly RenderMessage[]
  output: RenderMessage[]
  merge: boolean
  allowGuessedTails: boolean
  openTurn: number | undefined
  independent: boolean
}

// Only a single pending step after a real user boundary can be updated in isolation.
// Tool ownership, turn reports and overlapping ranges require the full reconciliation.
function independentTail(input: readonly RenderMessage[], output: RenderMessage[], turn?: number): boolean {
  const tail = input.at(-1)
  const last = output.at(-1)
  const user = input.at(-2)
  if (turn === undefined || tail?.kind !== 'assistant' || !tail.pending || tail.turn !== turn
    || tail.step === undefined || tail.tools?.length || tail.stepSeqs?.length
    || user?.kind !== 'user' || isInvisibleUserRow(user) || user.id !== output.at(-2)?.id
    || output.at(-2)?.kind !== 'user' || last?.kind !== 'assistant' || !last.pending || last.id !== tail.id || last.turn !== turn || last.step !== tail.step
    || last.tools?.length || last.seq !== tail.seq) return false
  const floor = Math.min(tail.startSeq ?? tail.seq, last.startSeq ?? last.seq)
  return [input, output].every(rows => rows.every((row, i) => i === rows.length - 1
    || (row.seq < floor && row.id !== tail.id && (row.turn === undefined || row.turn < turn))))
}

function updateTail(cached: LastCommit, raw: readonly RenderMessage[]): RenderMessage[] | undefined {
  if (!cached.independent || raw.length !== cached.input.length) return undefined
  const item = raw.at(-1)!
  const prior = cached.input.at(-1)!
  if (item.kind !== 'assistant' || !item.pending || item.id !== prior.id || item.turn !== prior.turn
    || item.step !== prior.step || item.startSeq !== prior.startSeq || item.seq <= prior.seq
    || item.tools?.length || item.stepSeqs?.length) return undefined
  const start = changedFrom(cached.input, raw)
  if (start === undefined) {
    // External row arrays have no producer proof. Do not infer continuity from matching endpoints.
    for (let i = 0; i < raw.length - 1; i++) if (raw[i] !== cached.input[i]) return undefined
  } else if (start < raw.length - 1) return undefined
  const before = cached.output.at(-1)!
  const projected = renderRows([item], cached.allowGuessedTails, cached.openTurn)
  if (projected.length !== 1) return undefined
  const next = cached.merge ? preferRicherRows([before], projected) : projected
  if (next.length !== 1) return undefined
  if (before === next[0]) return cached.output
  const out = cached.output.slice()
  out[out.length - 1] = next[0]!
  return recordRowChange(cached.output, out, out.length - 1, 'tail')
}

/**
 * Create the row model for one chat.
 * @param options - session id, first-paint rows, open-turn getter.
 * @returns rows plus the commit point.
 */
export function useChatSession(options: ChatSessionOptions): ChatSessionHandle {
  const { sessionId, initialRows, getOpenTurn } = options
  const incremental = options.incremental ?? INCREMENTAL_ROWS
  // 行属于本会话：换会话即回到该会话的首帧快照（否则 A 的行会被 commitRows 的并集留下来）。
  const [rows, setRows] = useSessionState<RenderMessage[]>(sessionId, initialRows)
  const lastCommit = useRef<LastCommit>()

  const commitRows = useCallback((
    incoming: readonly RenderMessage[] | ((previous: readonly RenderMessage[]) => readonly RenderMessage[]),
    commitOptions: { merge?: boolean; allowGuessedTails?: boolean } = {},
  ): void => {
    const merge = commitOptions.merge !== false
    const allowGuessedTails = commitOptions.allowGuessedTails !== false
    setRows(previous => {
      const raw = typeof incoming === 'function' ? incoming(previous) : incoming
      const openTurn = getOpenTurn()
      const cached = lastCommit.current
      if (incremental && cached?.sessionId === sessionId && cached.output === previous
        && cached.merge === merge && cached.allowGuessedTails === allowGuessedTails && cached.openTurn === openTurn) {
        if (cached.input === raw) return previous
        const output = updateTail(cached, raw)
        if (output) {
          lastCommit.current = { ...cached, input: raw, output }
          return output
        }
      }
      const next = renderRows(merge ? keepTurnReports(previous, raw) : raw, allowGuessedTails, openTurn)
      const merged = dedupeById(merge ? preferRicherRows(previous, next) : next)
      // 最后一道：用与轮号无关的强证据（共享 callId / seq 区间重叠）收敛。
      // 上面的 dedupeSameStep 依赖 turn+step，缺轮号时整条放弃 —— 真机上"快照行 + 流行"
      // 正是这种形态，于是同一轮的过程条会画两遍（2026-11-12 用户再次复现）。
      const collapsed = collapseDuplicateRows(merged)
      const deduped = dedupeSameStep(collapsed)
      // 再一道：同一轮两份并成一份（2026-11-16 冷启动真机两次复现：一张绿点 33 次 + 一张红点 15 次；
      // 两张都绿点、标题都叫「成了」的 33 次 + 17 次）。两份 id、seq 区间、turn+step 全对不上，
      // 上面三道都认不出 —— 这里不看状态、不看 seq，同 turn 直接收一行。
      const settled = mergeSameTurnRows(deduped)
      if (settled.merged.length > 0) {
        // 探针是尽力而为：测试/老宿主没接这条通道时不能把提交打断。
        void reportProbe?.('turn-duplicate', { sessionId, rows: merged.length, turnDuplicates: settled.merged })
      }
      reportDuplicateCards(sessionId, settled.rows, report => {
        void reportError(report, 'duplicate-cards').catch(() => {})
      })
      // 过程条卡只留最近两轮：更早的轮次挂着卡，屏幕上就是一排「过程条」。
      const visible = hideHistoricalProcessCards(settled.rows)
      let from = 0
      while (from < previous.length && from < visible.length && visible[from] === previous[from]) from++
      const output = from === visible.length && from === previous.length ? previous
        : incremental && from > 0 ? recordRowChange(previous, visible, from, 'unique') : visible
      lastCommit.current = { sessionId, input: raw, output, merge, allowGuessedTails, openTurn, independent: incremental && independentTail(raw, output, openTurn) }
      return output
    })
  }, [incremental, sessionId, getOpenTurn, setRows])

  return { rows, setRows, commitRows }
}

const INCREMENTAL_ROWS = typeof location === 'undefined' || new URLSearchParams(location.search).get('fullRows') !== '1'
