/**
 * App-side read-only skin-preview target resolution (S2 wiring).
 * Pure: never mutates the document. Persistent `document.skins` rows
 * win; otherwise a transient two-joint blend is derived for display.
 */
import type { ProjectDocument } from '../editor/document'
import { skinRecordFor } from '../editor/partSkin'
import {
  makeTwoJointBlendRows,
  skinPaletteFor,
  type SkinFrameCacheContext,
  type SkinVertexWeightRowInput,
} from '../editor/skinDeformation'
import type { PoseOverrideMap } from '../scene/sceneMath'

export interface SkinPreviewCacheContextInput {
  /** Active clip id, when the preview is clip-driven. */
  readonly clipId?: string | null
  /** Explicit pose overrides, when the preview is override-driven. */
  readonly poseOverrides?: PoseOverrideMap
  /** Host project generation; distinguishes a replaced project in the shared cache. */
  readonly projectGeneration?: number | string
}

/**
 * Cache context for evaluating this document's skin preview through a
 * shared `SkinFrameBufferCache`: pins the document id plus the caller's
 * clip / explicit-pose / generation identity so switching clips,
 * override poses, or projects at the same frame+revision can never
 * reuse stale buffers (see `skinFrameCacheKey`).
 */
export function skinPreviewCacheContext(
  document: ProjectDocument,
  input: SkinPreviewCacheContextInput = {},
): SkinFrameCacheContext {
  return {
    clipId: input.clipId ?? null,
    poseOverrides: input.poseOverrides,
    documentId: document.id,
    projectGeneration: input.projectGeneration,
  }
}

export interface SkinPreviewTarget {
  readonly partId: string | null
  readonly rows: readonly SkinVertexWeightRowInput[] | null
  readonly source: 'persistent' | 'transient' | 'none'
  readonly reason: string | null
}

const NONE = (reason: string): SkinPreviewTarget => ({
  partId: null, rows: null, source: 'none', reason,
})

function partIsDescendantOf(document: ProjectDocument, part: ProjectDocument['parts'][number], ancestorGroupId: string): boolean {
  const byId = new Map(document.groups.map((g) => [g.id, g]))
  let cur = part.parentGroupId
  const seen = new Set<string>()
  while (cur !== null && !seen.has(cur)) {
    if (cur === ancestorGroupId) return true
    seen.add(cur)
    cur = byId.get(cur)?.parentGroupId ?? null
  }
  return false
}

export function resolveSkinPreviewTarget(
  document: ProjectDocument,
  selectedNodeId: string | null,
): SkinPreviewTarget {
  const hasMesh = (p: ProjectDocument['parts'][number]) =>
    p.mesh.vertices.length > 0 && p.mesh.faces.length > 0
  let part = selectedNodeId !== null
    ? document.parts.find((p) => p.id === selectedNodeId && hasMesh(p))
    : undefined
  if (part === undefined && selectedNodeId !== null) {
    part = document.parts.find((p) => hasMesh(p) && partIsDescendantOf(document, p, selectedNodeId))
  }
  part ??= document.parts.find(hasMesh)
  if (part === undefined) {
    return NONE('Skin preview unavailable: no part with mesh geometry is selected or in the project.')
  }
  const record = skinRecordFor(document, part.id)
  if (record !== undefined && record.rows.length > 0) {
    return {
      partId: part.id,
      rows: record.rows.map((r) => ({
        vertexId: r.vertexId,
        influences: r.influences.map((i) => ({ bindingName: i.joint, weight: i.weight })),
      })),
      source: 'persistent',
      reason: null,
    }
  }
  const palette = skinPaletteFor(document)
  if (palette === null || palette.length < 2) {
    return NONE('Skin preview unavailable: select a skinned part, or a part in a rig with at least two joints.')
  }
  const child = palette.find((j) => j.parentBinding !== null)
  const [bindingA, bindingB] = child !== undefined && child.parentBinding !== null
    ? [child.parentBinding, child.bindingName]
    : [palette[0]!.bindingName, palette[1]!.bindingName]
  return {
    partId: part.id,
    rows: makeTwoJointBlendRows(part, { bindingA, bindingB, weightA: 0.5 }),
    source: 'transient',
    reason: null,
  }
}
