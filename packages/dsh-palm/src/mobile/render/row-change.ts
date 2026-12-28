/** Each immutable row snapshot has a token. The next snapshot records how much of
 * its immediate predecessor is unchanged. Tokens never retain the previous array. */
type ChangeKind = 'fold' | 'unique' | 'tail' | 'paint'
type Revision = { id: symbol; parent?: symbol; from?: number; kind?: ChangeKind }
const revisions = new WeakMap<readonly unknown[], Revision>()

export function recordRowChange<T>(previous: readonly T[], rows: T[], from: number, kind: ChangeKind = 'fold'): T[] {
  if (rows === previous || !Number.isSafeInteger(from) || from < 0 || from > Math.min(previous.length, rows.length)) return rows
  let parent = revisions.get(previous)
  if (!parent) revisions.set(previous, parent = { id: Symbol() })
  revisions.set(rows, { id: Symbol(), parent: parent.id, from, kind })
  return rows
}

/** A skipped revision, reload, reorder or unrelated session has no prefix guarantee. */
export function changedFrom(previous: readonly unknown[], rows: readonly unknown[]): number | undefined {
  if (rows === previous) return rows.length
  const revision = revisions.get(rows)
  if (revision?.parent && revision.parent === revisions.get(previous)?.id) return revision.from
  return undefined
}

/** Only the chat commit point can attest that IDs in the suffix do not duplicate the prefix. */
export function uniqueChangedFrom(previous: readonly unknown[], rows: readonly unknown[]): number | undefined {
  const kind = revisions.get(rows)?.kind
  return kind === 'tail' || kind === 'unique' ? changedFrom(previous, rows) : undefined
}

/** Single pending assistant step, unchanged user boundary, no tools or overlapping ranges. */
export function isTailUpdate(previous: readonly unknown[], rows: readonly unknown[]): boolean {
  return rows.length === previous.length && revisions.get(rows)?.kind === 'tail'
    && changedFrom(previous, rows) === rows.length - 1
}
