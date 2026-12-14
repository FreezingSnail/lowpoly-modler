/**
 * Session-only visibility helpers for multi-part selections (aff.4).
 *
 * Hiding and restoring a subset touches only the host `PartViewState` id set:
 * project records, export visibility semantics, revision and undo history are
 * deliberately untouched. The helpers return fresh sets so React state stays
 * immutable and unrelated hidden parts keep their state.
 */

/**
 * Hide `partIds` and remember exactly that subset for a later restore.
 * Selected ids not currently hidden are reported in `addedPartIds`; already
 * hidden ids stay hidden and are not duplicated in the remembered subset.
 */
export function hidePartSubset(
  currentHidden: ReadonlySet<string>,
  partIds: readonly string[],
): {
  hiddenPartIds: Set<string>
  restoreSubset: string[]
  addedPartIds: string[]
} {
  const hiddenPartIds = new Set(currentHidden)
  const restoreSubset: string[] = []
  const addedPartIds: string[] = []
  for (const partId of partIds) {
    if (hiddenPartIds.has(partId)) continue
    hiddenPartIds.add(partId)
    restoreSubset.push(partId)
    addedPartIds.push(partId)
  }
  return { hiddenPartIds, restoreSubset, addedPartIds }
}

/**
 * Restore only the remembered subset that is still hidden, leaving every
 * other hidden part untouched. `restoredPartIds` lists what actually became
 * visible in subset order.
 */
export function restorePartSubset(
  currentHidden: ReadonlySet<string>,
  subset: readonly string[],
): {
  hiddenPartIds: Set<string>
  restoredPartIds: string[]
} {
  const hiddenPartIds = new Set(currentHidden)
  const restoredPartIds: string[] = []
  for (const partId of subset) {
    if (hiddenPartIds.delete(partId)) {
      restoredPartIds.push(partId)
    }
  }
  return { hiddenPartIds, restoredPartIds }
}

/** Whether a remembered subset still has a hidden member to restore. */
export function restorableSubsetCount(
  currentHidden: ReadonlySet<string>,
  subset: readonly string[],
): number {
  return subset.filter((partId) => currentHidden.has(partId)).length
}
