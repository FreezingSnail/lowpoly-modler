/**
 * Map a committed intersection inspection result into editor feedback.
 *
 * The inspection query owns the geometry and pair ordering semantics. This
 * module only names pairs and formats the read-only feedback shown to the
 * human editor, so agent and human results cannot drift.
 */

import type {
  IntersectionsInspectionResult,
  SceneInspectionIntersection,
} from '../scripting/editDsl'
import type { Vec3 } from './document'

/** Which part set the on-demand check used. */
export type IntersectionCheckScope = 'selection' | 'scene'

/** Minimal named part shape needed to label an intersection pair. */
export interface IntersectionFeedbackPart {
  id: string
  name: string
}

/** One confirmed intersecting pair prepared for the editor UI. */
export interface IntersectionFeedbackPair {
  pairId: string
  partIds: [string, string]
  names: [string, string]
  /** `first × second`, using the committed document names. */
  label: string
  triangleIntersections: number
  /** Least-penetration AABB separation candidate. */
  axis: 'x' | 'y' | 'z'
  depth: number
  /** One world-space point inside a confirmed triangle intersection. */
  point: Vec3 | null
}

/** Read-only editor feedback for one intersections result. */
export interface IntersectionFeedback {
  revision: number
  scope: IntersectionCheckScope
  /** Only confirmed triangle intersections; AABB-only rows are counted. */
  pairs: IntersectionFeedbackPair[]
  aabbOnlyCount: number
  /** Status-line summary; pairs are also listed individually by the panel. */
  status: string
}

function displayName(
  partId: string,
  partsById: ReadonlyMap<string, IntersectionFeedbackPart>,
): string {
  return partsById.get(partId)?.name ?? partId
}

function pairFeedback(
  result: SceneInspectionIntersection,
  partsById: ReadonlyMap<string, IntersectionFeedbackPart>,
): IntersectionFeedbackPair {
  const names: [string, string] = [
    displayName(result.partIds[0], partsById),
    displayName(result.partIds[1], partsById),
  ]
  return {
    pairId: result.pairId,
    partIds: [result.partIds[0], result.partIds[1]],
    names,
    label: `${names[0]} × ${names[1]}`,
    triangleIntersections: result.triangleIntersections,
    axis: result.penetration?.axis ?? 'x',
    depth: result.penetration?.depth ?? 0,
    point: result.point,
  }
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

/** Format the shallowest AABB overlap as an explicit separation suggestion. */
export function formatSeparation(
  pair: Pick<IntersectionFeedbackPair, 'axis' | 'depth'>,
): string {
  return `separate on ${pair.axis.toUpperCase()} by ${pair.depth.toFixed(3)} m`
}

/**
 * Build the feedback state for one inspection result. Confirmed pairs keep the
 * query order; AABB-only overlaps are reported as a count but never
 * highlighted or listed as intersections.
 */
export function buildIntersectionFeedback(
  result: IntersectionsInspectionResult,
  parts: readonly IntersectionFeedbackPart[],
  scope: IntersectionCheckScope,
): IntersectionFeedback {
  const partsById = new Map(parts.map((part) => [part.id, part] as const))
  const confirmed = result.items.filter(
    (item) => item.status === 'intersecting' && item.triangleIntersections > 0,
  )
  const pairs = confirmed.map((item) => pairFeedback(item, partsById))
  const aabbOnlyCount = result.items.filter(
    (item) => item.status === 'aabb-only',
  ).length

  const scopeLabel = scope === 'selection' ? 'selection' : 'scene'
  let status: string
  if (pairs.length === 0) {
    status =
      aabbOnlyCount > 0
        ? `No triangle intersections in ${scopeLabel} · ${plural(
            aabbOnlyCount,
            'AABB-only overlap',
          )} ignored`
        : `No intersecting parts in ${scopeLabel}`
  } else {
    const first = pairs[0]
    status = `${plural(pairs.length, 'intersecting pair')} · ${
      first.label
    } · ${plural(first.triangleIntersections, 'triangle')} · ${formatSeparation(
      first,
    )}`
    if (pairs.length > 1) {
      status += ` · +${pairs.length - 1} more`
    }
    if (aabbOnlyCount > 0) {
      status += ` · ${plural(aabbOnlyCount, 'AABB-only overlap')} ignored`
    }
  }

  return {
    revision: result.revision,
    scope,
    pairs,
    aabbOnlyCount,
    status,
  }
}
