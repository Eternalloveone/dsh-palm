/**
 * Foreground-subagent list for the phone: the chat's run-status sheet and the
 * global run-overview page share these helpers.
 *
 * `subagents.list` returns the parent session's DIRECT children in one flat
 * call — no recursive tree walk. The UI shows them as a flat, running-first
 * list (a phone never needs a deep indented tree), overlaid with real-time
 * running flips from `host/session-status` frames.
 *
 * Unlike background jobs (`session/jobs`), foreground subagents have no job
 * lifecycle — the parent's turn stays open while they run. This list is what
 * explains "why is the parent still processing".
 */

import type { SubagentParent } from '../../api-proxy-types.ts'
import { subagentsList } from '../api.ts'

/** One flat foreground-subagent row. */
export interface SubagentFlatNode {
  id: string
  child?: SubagentParent
  label: string
  activity: 'running' | 'inactive'
  /** 这一轮开始的时间：卡片上显示"已跑 2分10秒"。 */
  turnStartAt?: number
  /** 子会话里最新事件的时间：不在跑的时候显示"6 分钟前"。 */
  lastEventAt?: number
}

/** Foreground-subagent poll cadence. The host stream (`host/session-status`)
 *  does not reach the phone, so `subagents.list` is polled at this rate to
 *  keep the chat's count badge and the run-overview cards fresh. */
export const SUBAGENT_POLL_MS = 8_000

/**
 * Fetch the parent's direct children in one call.
 *
 * A host answer always resolves to an array — possibly empty, which is how the
 * host says "no children". `undefined` means the call itself failed, and the
 * caller must keep that apart from an empty answer: the global run overview
 * hides the background-job rows that describe the same delegation only once
 * child rows are known to cover them, so an unanswered call must hide nothing.
 */
export async function fetchSubagents(parentId: string): Promise<SubagentFlatNode[] | undefined> {
  let catalog
  try {
    catalog = await subagentsList(parentId)
  } catch {
    return undefined
  }
  if (!catalog || catalog.parentAvailable === false || !Array.isArray(catalog.entries)) return undefined
  const nodes: SubagentFlatNode[] = []
  for (const entry of catalog.entries) {
    if (entry?.kind === 'diagnostic') continue
    if (entry?.kind !== 'child' || typeof entry.id !== 'string' || !entry.id
      || (entry.activity !== 'running' && entry.activity !== 'inactive')
      || (entry.mode !== undefined && entry.mode !== 'one-shot' && entry.mode !== 'continuable')
      || (entry.label !== undefined && typeof entry.label !== 'string')) return undefined
    nodes.push({
      id: entry.id,
      ...(entry.mode === undefined ? {} : { child: { parentSessionId: parentId, mode: entry.mode } }),
      label: entry.label ?? entry.id,
      activity: entry.activity,
      ...(entry.turnStartAt !== undefined && Number.isFinite(entry.turnStartAt) ? { turnStartAt: entry.turnStartAt } : {}),
      ...(entry.lastEventAt !== undefined && Number.isFinite(entry.lastEventAt) ? { lastEventAt: entry.lastEventAt } : {}),
    })
  }
  return nodes
}

/** Fetch the parent's direct children in one call (best-effort; empty on failure). */
export async function fetchSubagentsFlat(parentId: string): Promise<SubagentFlatNode[]> {
  return await fetchSubagents(parentId) ?? []
}

/** The running (active) subset — what the global run-overview page shows. */
export function runningSubagents(nodes: readonly SubagentFlatNode[]): SubagentFlatNode[] {
  return nodes.filter(node => node.activity === 'running')
}

/** Count running (active) subagents. */
export function countRunningSubagents(nodes: readonly SubagentFlatNode[]): number {
  let count = 0
  for (const node of nodes) {
    if (node.activity === 'running') count += 1
  }
  return count
}

/**
 * Sort running first (stable: the host's order is kept within each group).
 * A running agent is what the user most wants to see on the phone.
 */
export function sortSubagentsRunningFirst(
  nodes: readonly SubagentFlatNode[],
): SubagentFlatNode[] {
  return [...nodes].sort((a, b) => Number(b.activity === 'running') - Number(a.activity === 'running'))
}

