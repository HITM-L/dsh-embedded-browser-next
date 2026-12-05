/**
 * How much of a page inventory one snapshot may return.
 *
 * The number used to be a flat 80, which reads as "this page has almost nothing"
 * on any site with a real navigation bar — and the first 80 entries of a long page
 * are exactly the ones a person is *not* looking at. The policy here is:
 *
 * - **80 as a floor.** A small page never gets worse than it was.
 * - **240 as a cap.** Beyond that the answer costs more context than it saves.
 * - **12 000 characters as the real ceiling.** Entries are prose, not numbers;
 *   the budget is what keeps a dense page from turning one call into a context
 *   dump, and it is what the callers actually feel.
 *
 * A caller can still ask for an exact count (`maxElements`), which is how the
 * numbers stay predictable for a script; and `offset` walks the list, so "there
 * are 200 of these" is a paging instruction rather than a dead end.
 *
 * @module dsh-embedded-browser/snapshot-window
 */

/** Fewest entries a snapshot returns when the caller names no count. */
export const SNAPSHOT_FLOOR = 80

/** Most entries a snapshot returns, whatever the page's size. */
export const SNAPSHOT_CAP = 240

/** Character budget for the whole inventory of one snapshot. */
export const SNAPSHOT_BUDGET_CHARS = 12_000

/**
 * How many entries to take for a page with `total` interactive elements.
 *
 * @param total - how many the page has (visible, actionable).
 * @param requested - explicit `maxElements`; `undefined`/`0` means "decide".
 * @returns a positive integer.
 */
export function snapshotLimit(total, requested, { floor = SNAPSHOT_FLOOR, cap = SNAPSHOT_CAP } = {}) {
  const asked = Number(requested)
  if (Number.isFinite(asked) && asked > 0) return Math.floor(asked)
  const size = Math.max(0, Math.floor(Number(total) || 0))
  return Math.min(cap, Math.max(floor, size))
}

/**
 * Which slice of the order a snapshot returns, and whether anything follows.
 *
 * @param total - entries in the whole list.
 * @param offset - first entry to return (0-based).
 * @param limit - how many to take at most.
 * @returns `{ start, end, count, total, more }`.
 */
export function snapshotWindow(total, offset = 0, limit = SNAPSHOT_FLOOR) {
  const size = Math.max(0, Math.floor(Number(total) || 0))
  const start = Math.min(Math.max(0, Math.floor(Number(offset) || 0)), size)
  const count = Math.max(0, Math.min(Math.floor(Number(limit) || 0), size - start))
  return { start, end: start + count, count, total: size, more: start + count < size }
}

/**
 * What one inventory line is expected to cost in the answer.
 *
 * Deliberately generous: a wrong guess must not be *too low*, or the budget stops
 * protecting anything. The tag, type and punctuation add a fixed overhead.
 *
 * @param label - the element's visible text.
 * @param loc - the stable handle, when there is one.
 * @returns an estimate in characters.
 */
export function estimateEntryChars(label, loc) {
  const text = typeof label === 'string' ? label.length : 0
  const handle = typeof loc === 'string' ? loc.length : 0
  return text + handle + 40
}
