/**
 * Ordered part-selection rules shared by the Parts list and the Object
 * viewport.
 *
 * The selection is an ordered list of part ids; the last entry is the
 * primary part. Toggling appends a newly selected part (making it the
 * primary) or removes an existing one in place, so removing an earlier
 * member leaves the primary — and every other member's order — untouched.
 * Returns a new list; the input is never mutated.
 */
export function togglePartSelection(
  current: readonly string[],
  partId: string,
): string[] {
  return current.includes(partId)
    ? current.filter((candidate) => candidate !== partId)
    : [...current, partId]
}

export interface SelectionOutlinePartIdsInput {
  /** Every part selected in the Parts panel / Object viewport. */
  selectedPartIds: readonly string[]
  /** Last-selected part, used when no wider selection is active. */
  primaryPartId: string | null
}

/**
 * Resolve which parts get a viewport selection outline.
 *
 * Every selected part is outlined, in selection order. A lone primary part
 * (legacy selection path) still outlines just that part. Duplicate ids are
 * collapsed so one part never receives two helpers.
 */
export function selectionOutlinePartIds(
  input: SelectionOutlinePartIdsInput,
): string[] {
  const ids =
    input.selectedPartIds.length > 0
      ? input.selectedPartIds
      : input.primaryPartId !== null
        ? [input.primaryPartId]
        : []
  return [...new Set(ids)]
}
