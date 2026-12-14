/**
 * Availability rules for the global Simplify Model control.
 *
 * The control is deliberately mode-independent: Object, Shape, Paint and
 * Animate all expose the same button. Only a busy editor or an empty visible,
 * unlocked scope disables it.
 */

import type {
  SimplifyGeometryProjection,
  SimplifyModelPreview,
  SimplifyPackingProjection,
  SimplifySheetAttempt,
} from '../editor/simplifyModelAction'

export type SimplifyModelControlMode = 'object' | 'shape' | 'paint' | 'animate'

export interface SimplifyModelControlInput {
  mode: SimplifyModelControlMode
  /** A gesture, brush stroke or transform transaction is active. */
  isEditing: boolean
  /** At least one visible, unlocked part exists. */
  hasEditableParts: boolean
  /** Import, export or another whole-document plan is in flight. */
  busy?: boolean
}

export interface SimplifyModelControlState {
  /** The action is exposed in every editor mode. */
  visible: boolean
  disabled: boolean
}

/** Resolve whether the global Simplify Model action can run right now. */
export function simplifyModelControlState(
  input: SimplifyModelControlInput,
): SimplifyModelControlState {
  return {
    visible: true,
    disabled:
      input.isEditing || !input.hasEditableParts || (input.busy ?? false),
  }
}

function formatCount(value: number): string {
  return value.toLocaleString('en-US')
}

/** One-line seam-only projection for the Simplify Model preview panel. */
export function formatSimplifyGeometry(
  geometry: SimplifyGeometryProjection,
): string {
  if (!geometry.changed) {
    return (
      `Geometry: no changes · ${formatCount(geometry.beforeFaces)} faces · ` +
      `${formatCount(geometry.beforeTriangles)} triangles`
    )
  }
  return (
    `Geometry: ${formatCount(geometry.beforeFaces)} → ${formatCount(geometry.afterFaces)} faces · ` +
    `${formatCount(geometry.beforeTriangles)} → ${formatCount(geometry.afterTriangles)} triangles · ` +
    `−${formatCount(geometry.removedFaces)} faces`
  )
}

/** One-line projected sheet dimensions, RGBA bytes and overflow for one size. */
export function formatSimplifySheetAttempt(
  attempt: SimplifySheetAttempt,
): string {
  if (attempt.ok && attempt.width !== null && attempt.height !== null) {
    return (
      `${attempt.solidIslandSize} px: ${attempt.width}×${attempt.height} sheet · ` +
      `${formatCount(attempt.rgbaBytes ?? 0)} RGBA bytes · ` +
      `${formatCount(attempt.solidIslands ?? 0)} solid islands · ` +
      `${formatCount(attempt.sourceRegions ?? 0)} source regions`
    )
  }
  const failure = attempt.failure
  if (failure?.code === 'overflow') {
    return (
      `${attempt.solidIslandSize} px: overflow · needs ` +
      `${failure.required.width}×${failure.required.height} · limits ` +
      `${failure.limits.maxAxis} px axis · ${formatCount(failure.limits.maxPixels)} px total`
    )
  }
  return (
    `${attempt.solidIslandSize} px: ` +
    `${failure?.message ?? 'packing unavailable'}`
  )
}

/** Sheet line for a packing projection, including viable retry sizes. */
export function formatSimplifyPacking(
  packing: SimplifyPackingProjection | null,
): string {
  if (packing === null) {
    return 'Sheet: no faces to pack'
  }
  const primary = formatSimplifySheetAttempt(packing.sheet)
  if (packing.viableRetrySizes.length === 0) {
    return `Sheet: ${primary}`
  }
  const retries = packing.retries
    .filter((attempt) => attempt.ok)
    .map(
      (attempt) =>
        `${attempt.solidIslandSize} px → ${attempt.width}×${attempt.height} ` +
        `(${formatCount(attempt.rgbaBytes ?? 0)} RGBA bytes)`,
    )
    .join(' · ')
  return `Sheet: ${primary} · viable retries: ${retries}`
}

/** True when a rendered preview no longer matches the current session. */
export function simplifyPreviewIsStale(
  preview: SimplifyModelPreview,
  revision: number,
  generation: number,
): boolean {
  return preview.revision !== revision || preview.generation !== generation
}
