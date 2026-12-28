import { rowIdentity, type RenderMessage } from '../render/messages.ts'

/** A rendered row can span many events. An overlapping logical step, a covered
 * start sequence or adjacent event cuts are all sufficient to join two tails. */
export function disconnectedTail(
  earlier: readonly RenderMessage[],
  through: number,
  later: readonly RenderMessage[],
): boolean {
  if (!earlier.length || !later.length || !Number.isFinite(through)) return false
  if (later.some(row => (row.startSeq ?? row.seq) <= through + 1)) return false
  const ids = new Set(earlier.map(row => rowIdentity(row)))
  return !later.some(row => ids.has(rowIdentity(row)))
}
