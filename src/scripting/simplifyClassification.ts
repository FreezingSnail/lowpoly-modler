import { faceMaterialId, type ProjectDocument, type PartRecord, type Face } from '../editor/document'
import { getMeshAdjacency } from '../editor/meshAdjacency'
import { isPartHidden, isPartLocked, type PartViewState } from '../editor/editability'
import { simplifyModel } from '../editor/simplifyModel'
import type { SimplifyPreviewRow, SimplifySkipReason } from './editDsl'

export interface GeometryPartCounts {
  polygonCount: number
  triangleCount: number
  vertexCount: number
  uniqueEdgeCount: number
}

/**
 * Per-part geometry counts from the local mesh only. Triangles use the
 * fan-equivalent `max(0, vertexCount - 2)` per face, matching the GLB
 * exporter's triangulation of simple polygons; unique edges reuse the
 * shared mesh adjacency (per-part undirected vertex-id dedupe only).
 */
export function geometryPartCounts(part: PartRecord): GeometryPartCounts {
  let triangleCount = 0
  for (const face of part.mesh.faces) {
    triangleCount += Math.max(0, face.vertexIds.length - 2)
  }
  return {
    polygonCount: part.mesh.faces.length,
    triangleCount,
    vertexCount: part.mesh.vertices.length,
    uniqueEdgeCount: getMeshAdjacency(part.mesh).edges.length,
  }
}

/** Per-part mesh aggregates in preview-row shape (same counting as geometry). */
export function simplifyPartCounts(part: PartRecord): SimplifyPreviewRow['before'] {
  const counts = geometryPartCounts(part)
  return {
    polygons: counts.polygonCount,
    triangles: counts.triangleCount,
    vertices: counts.vertexCount,
    uniqueEdges: counts.uniqueEdgeCount,
  }
}

/** Classification of one scoped part, shared by preview and `simplify-parts`. */
interface SimplifyClassification {
  row: SimplifyPreviewRow
  /** Material-restored simplified part copy; present only when `simplifiable`. */
  simplifiedPart: PartRecord | null
  /**
   * Texture records of the document the part was simplified against; the
   * legacy paint-baking merge can allocate/copy into new texture records, so
   * an apply must adopt these or the survivor's texture reference dangles.
   * Present only when `simplifiable`.
   */
  simplifiedTextures: ProjectDocument['textures'] | null
}

export function skippedClassification(
  part: PartRecord,
  before: SimplifyPreviewRow['before'],
  skipReason: SimplifySkipReason,
): SimplifyClassification {
  return {
    row: {
      partId: part.id,
      name: part.name,
      status: 'skipped',
      skipReason,
      before,
      savedTriangles: 0,
    },
    simplifiedPart: null,
    simplifiedTextures: null,
  }
}

/**
 * Classify one part by running the editor `simplifyModel` seam merge on a
 * copy of the part (parts are independent in `simplifyModel`, so a
 * single-part scope is exact). Hidden/locked parts skip by host view state,
 * mirroring `isPartEditable` (hidden reported first, as in
 * `editableBlockReason`). A part whose mesh `simplifyModel` cannot even
 * analyse (it throws, e.g. a face referencing a missing vertex) skips as
 * `unsupported`. Material guard: the join helpers behind a merge rebuild
 * the surviving face from its anchor and drop `materialId`, so when every
 * face a merged region consumes agrees on one material assignment it is
 * restored onto the survivor, and when they disagree the part skips as
 * `nonuniform-material` instead of silently dropping an assignment.
 * Component-level refusals inside `simplifyModel` (nonmanifold seams,
 * split shells with no clean seam, differing solid colours, detailed or
 * mixed paint) never reach this layer: they surface as `unchanged`, or as
 * `simplifiable` when a different clean seam still merges.
 */
export function classifySimplifyPart(
  document: ProjectDocument,
  part: PartRecord,
  viewState: PartViewState,
): SimplifyClassification {
  const before = simplifyPartCounts(part)
  if (isPartHidden(part.id, viewState)) {
    return skippedClassification(part, before, 'hidden')
  }
  if (isPartLocked(part.id, viewState)) {
    return skippedClassification(part, before, 'locked')
  }

  const clonedPart = structuredClone(part)
  const cloneDocument: ProjectDocument = { ...document, parts: [clonedPart] }
  let result: ReturnType<typeof simplifyModel>
  try {
    result = simplifyModel(cloneDocument, viewState, [part.id])
  } catch {
    return skippedClassification(part, before, 'unsupported')
  }

  const appearanceConflict =
    result.appearanceConflicts.find(
      (conflict) => conflict === 'nonuniform-material',
    ) ??
    result.appearanceConflicts.find(
      (conflict) => conflict === 'nonuniform-appearance',
    )
  if (appearanceConflict !== undefined) {
    return skippedClassification(part, before, appearanceConflict)
  }

  if (!result.changed) {
    return {
      row: {
        partId: part.id,
        name: part.name,
        status: 'unchanged',
        before,
        after: before,
        savedTriangles: 0,
      },
      simplifiedPart: null,
      simplifiedTextures: null,
    }
  }

  const simplifiedRaw = result.document.parts.find((candidate) => candidate.id === part.id)
  if (simplifiedRaw === undefined) {
    return skippedClassification(part, before, 'unsupported')
  }

  // Consumed-face groups per survivor, from the merge remap.
  const groupsBySurvivor = new Map<string, Face[]>()
  for (const originalFace of part.mesh.faces) {
    const survivorId = result.faceRemap.get(originalFace.id) ?? originalFace.id
    const group = groupsBySurvivor.get(survivorId) ?? []
    group.push(originalFace)
    groupsBySurvivor.set(survivorId, group)
  }

  let restoredFaces: Face[] | null = null
  for (const survivor of simplifiedRaw.mesh.faces) {
    const group = groupsBySurvivor.get(survivor.id)
    if (group === undefined || group.length < 2) {
      continue
    }
    const materialIds = new Set(group.map((face) => faceMaterialId(face)))
    if (materialIds.size > 1) {
      return skippedClassification(part, before, 'nonuniform-material')
    }
    const [agreed] = materialIds
    if (agreed !== null && agreed !== undefined && survivor.materialId !== agreed) {
      restoredFaces ??= [...simplifiedRaw.mesh.faces]
      const at = restoredFaces.findIndex((face) => face.id === survivor.id)
      restoredFaces[at] = { ...survivor, materialId: agreed }
    }
  }

  const simplifiedPart: PartRecord = restoredFaces === null
    ? simplifiedRaw
    : { ...simplifiedRaw, mesh: { ...simplifiedRaw.mesh, faces: restoredFaces } }
  const after = simplifyPartCounts(simplifiedPart)
  return {
    row: {
      partId: part.id,
      name: part.name,
      status: 'simplifiable',
      before,
      after,
      savedTriangles: before.triangles - after.triangles,
    },
    simplifiedPart,
    simplifiedTextures: result.document.textures,
  }
}

