/**
 * Shape-mode Simplify Model.
 *
 * The command removes redundant seams inside each editable part. Two faces are
 * candidates when they are coplanar with the same outward facing and meet along
 * one full shared edge. The edge may use the same vertex ids on both faces or
 * two coincident, oppositely directed copies of the same edge with split ids.
 *
 * A candidate region is merged as one simple outline through the same
 * validation and paint baking as Join Faces. The earliest face in part order
 * keeps its id, split seam endpoints are welded only inside the candidate
 * faces, and the remaining duplicate vertices are pruned. Gaps, point-only
 * contacts, overlaps, non-manifold seams, hard edges, holes, painted detail
 * that cannot be resampled, and locked or hidden parts are left untouched.
 *
 * The whole model is processed as one caller-owned snapshot so the editor can
 * commit it as a single undo step.
 */

import { Vector3 } from 'three'
import { facesAllowAutomaticPaintMerge } from '../paint/facePaintUniformity'
import type {
  Face,
  MappedFace,
  PartRecord,
  ProjectDocument,
  Vec3,
} from './document'
import { isPartEditable, type PartViewState } from './editability'
import { faceNormal } from './faceGeometry'
import { joinFaces } from './joinFaces'
import {
  joinAffineMappedFaces,
  joinSolidFaces,
  sharedAffineUvMap,
  type AffineUvMap,
} from './joinFacesPreservingPaint'

const POSITION_EPSILON = 1e-6
const NORMAL_EPSILON = 1e-6
const COPLANAR_EPSILON = 1e-5

/** Why faces cannot merge without losing authored appearance. */
export type FaceAppearanceConflict =
  | 'nonuniform-material'
  | 'painted-mesh'
  | 'nonuniform-appearance'

function sameOptionalTriple(
  a: readonly [number, number, number] | undefined,
  b: readonly [number, number, number] | undefined,
): boolean {
  if (a === undefined || b === undefined) {
    return a === b
  }
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2]
}

/**
 * Compare authored appearance across faces in precedence order: named
 * material assignment, base colour, then remaining face settings
 * (unlit, emission, map tint, alpha, and optionally shading/sidedness).
 * Returns null when every face agrees and a merge can preserve them all.
 */
export function compareFaceAppearance(
  faces: readonly Face[],
  options: { includeShadingFlags?: boolean } = {},
): FaceAppearanceConflict | null {
  const first = faces[0]
  if (first === undefined) {
    return null
  }
  let materialConflict = false
  let colorConflict = false
  let settingsConflict = false
  for (const face of faces.slice(1)) {
    if ((first.materialId ?? null) !== (face.materialId ?? null)) {
      materialConflict = true
    }
    if (!sameColor(first.baseColor, face.baseColor)) {
      colorConflict = true
    }
    if ((first.unlit === true) !== (face.unlit === true)) {
      settingsConflict = true
    }
    if (!sameOptionalTriple(first.emissive, face.emissive)) {
      settingsConflict = true
    }
    if (!sameOptionalTriple(first.mapTint, face.mapTint)) {
      settingsConflict = true
    }
    if ((first.alphaMode ?? null) !== (face.alphaMode ?? null)) {
      settingsConflict = true
    }
    if ((first.alphaCutoff ?? null) !== (face.alphaCutoff ?? null)) {
      settingsConflict = true
    }
    if (options.includeShadingFlags !== false) {
      if ((first.smoothShading === true) !== (face.smoothShading === true)) {
        settingsConflict = true
      }
      if ((first.twoSided === true) !== (face.twoSided === true)) {
        settingsConflict = true
      }
    }
  }
  if (materialConflict) {
    return 'nonuniform-material'
  }
  if (colorConflict) {
    return 'painted-mesh'
  }
  return settingsConflict ? 'nonuniform-appearance' : null
}

/**
 * Authored appearance fields carried verbatim onto a rebuilt face. Builder
 * output and merge helpers only know geometry/colour, so callers reapply
 * these from the compatible source face.
 */
export function faceAppearanceFields(
  face: Face,
): Pick<
  Face,
  | 'materialId'
  | 'unlit'
  | 'emissive'
  | 'mapTint'
  | 'alphaMode'
  | 'alphaCutoff'
> {
  return {
    ...(face.materialId === undefined ? {} : { materialId: face.materialId }),
    ...(face.unlit === true ? { unlit: true as const } : {}),
    ...(face.emissive === undefined
      ? {}
      : { emissive: [...face.emissive] as [number, number, number] }),
    ...(face.mapTint === undefined
      ? {}
      : { mapTint: [...face.mapTint] as [number, number, number] }),
    ...(face.alphaMode === undefined ? {} : { alphaMode: face.alphaMode }),
    ...(face.alphaCutoff === undefined
      ? {}
      : { alphaCutoff: face.alphaCutoff }),
  }
}

/** Replace a face's authored appearance fields exactly with `source`'s. */
export function copyAuthoredFaceAppearance(
  target: Face,
  source: Face,
): Face {
  const stripped = { ...target } as Face & Record<string, unknown>
  delete stripped.materialId
  delete stripped.unlit
  delete stripped.emissive
  delete stripped.mapTint
  delete stripped.alphaMode
  delete stripped.alphaCutoff
  delete stripped.smoothShading
  delete stripped.twoSided
  return {
    ...stripped,
    ...faceAppearanceFields(source),
    ...(source.smoothShading === true
      ? { smoothShading: true as const }
      : {}),
    ...(source.twoSided === true ? { twoSided: true as const } : {}),
  } as Face
}

interface EdgeUse {
  faceId: string
  fromKey: string
  toKey: string
  fromId: string
  toId: string
}

interface FaceInfo {
  face: Face
  order: number
  normal: Vector3
  corners: Vector3[]
}

interface Adjacency {
  a: string
  b: string
  aFromId: string
  aToId: string
  bFromId: string
  bToId: string
}

interface Component {
  faceIds: string[]
  faces: Face[]
  edges: Adjacency[]
}

interface PartAnalysis {
  components: Component[]
}

type MergeStrategy =
  | { kind: 'solid' }
  | {
      kind: 'affine'
      map: AffineUvMap
      textureId: string
      slot: number
    }
  | { kind: 'legacy' }

function sameColor(a: Face['baseColor'], b: Face['baseColor']): boolean {
  return (
    a[0] === b[0] &&
    a[1] === b[1] &&
    a[2] === b[2] &&
    a[3] === b[3]
  )
}

/**
 * Decide how one adjacency component may merge without losing appearance.
 *
 * Solid faces need exactly equal base colours. Mapped faces need one texture
 * and either a shared affine plane-to-UV map (exact, no resampling) or the
 * legacy uniform-slot case where Join Faces can safely bake paint. Mixed
 * components and mismatched textures stay separate.
 */
function chooseMergeStrategy(
  document: ProjectDocument,
  part: PartRecord,
  component: Component,
): MergeStrategy | null {
  const faces = component.faces
  if (faces.every((face) => face.textureId === null)) {
    const [first] = faces
    if (first === undefined) {
      return null
    }
    return faces.every((face) => sameColor(face.baseColor, first.baseColor))
      ? { kind: 'solid' }
      : null
  }

  const mapped: MappedFace[] = []
  for (const face of faces) {
    if (face.textureId === null) {
      return null
    }
    mapped.push(face)
  }
  const textureId = mapped[0]?.textureId
  if (
    textureId === undefined ||
    mapped.some((face) => face.textureId !== textureId)
  ) {
    return null
  }
  if (!document.textures.some((texture) => texture.id === textureId)) {
    return null
  }

  const map = sharedAffineUvMap(part, mapped)
  if (map !== null) {
    return {
      kind: 'affine',
      map,
      textureId,
      slot: mapped[0].slot,
    }
  }

  // Keep the legacy behaviour for genuinely uniform slot paint; imported
  // images never reach this branch because they are always detailed.
  return facesAllowAutomaticPaintMerge(document, faces)
    ? { kind: 'legacy' }
    : null
}

/** Result of simplifying one part. */
export interface SimplifyPartResult {
  document: ProjectDocument
  changed: boolean
  /** Consumed face id to the surviving face id. */
  faceRemap: Map<string, string>
  /** Surviving ids of faces that absorbed at least one neighbor. */
  mergedFaceIds: string[]
  /** Number of successful merge operations. */
  mergedRegions: number
  /** Faces removed from the part. */
  removedFaces: number
  /** Appearance conflicts that refused an otherwise eligible merge. */
  appearanceConflicts: FaceAppearanceConflict[]
}

/** Result of simplifying every visible, unlocked part. */
export interface SimplifyModelResult {
  document: ProjectDocument
  changed: boolean
  changedParts: string[]
  /** Consumed face id to the surviving face id across all parts. */
  faceRemap: Map<string, string>
  mergedRegions: number
  removedFaces: number
  /** Appearance conflicts that refused an otherwise eligible merge. */
  appearanceConflicts: FaceAppearanceConflict[]
}

function positionKey(position: Vec3): string {
  const x = Math.round(position.x / POSITION_EPSILON)
  const y = Math.round(position.y / POSITION_EPSILON)
  const z = Math.round(position.z / POSITION_EPSILON)
  return `${x},${y},${z}`
}

function edgeKey(from: string, to: string): string {
  return from < to ? `${from}|${to}` : `${to}|${from}`
}

function vertexKeys(part: PartRecord): Map<string, string> {
  return new Map(
    part.mesh.vertices.map((vertex) => [
      vertex.id,
      positionKey(vertex.position),
    ]),
  )
}

function buildFaceInfos(
  part: PartRecord,
): Map<string, FaceInfo> {
  const positions = new Map(
    part.mesh.vertices.map((vertex) => [vertex.id, vertex.position]),
  )
  const infos = new Map<string, FaceInfo>()

  part.mesh.faces.forEach((face, order) => {
    const corners = face.vertexIds.map((id) => {
      const position = positions.get(id)
      if (position === undefined) {
        throw new Error(`Face "${face.id}" references missing vertex "${id}"`)
      }
      return new Vector3(position.x, position.y, position.z)
    })
    const normal = faceNormal(corners.map(({ x, y, z }) => ({ x, y, z })))
    infos.set(face.id, {
      face,
      order,
      normal: normal === null
        ? new Vector3()
        : new Vector3(normal.x, normal.y, normal.z),
      corners,
    })
  })

  return infos
}

function collectEdgeUses(
  part: PartRecord,
  keys: ReadonlyMap<string, string>,
): Map<string, EdgeUse[]> {
  const uses = new Map<string, EdgeUse[]>()

  for (const face of part.mesh.faces) {
    face.vertexIds.forEach((fromId, index) => {
      const toId = face.vertexIds[(index + 1) % face.vertexIds.length]
      const fromKey = keys.get(fromId)
      const toKey = keys.get(toId)
      if (fromKey === undefined || toKey === undefined || fromKey === toKey) {
        return
      }
      const key = edgeKey(fromKey, toKey)
      const list = uses.get(key) ?? []
      list.push({ faceId: face.id, fromKey, toKey, fromId, toId })
      uses.set(key, list)
    })
  }

  return uses
}

function coplanarSameFacing(a: FaceInfo, b: FaceInfo): boolean {
  if (a.normal.lengthSq() === 0 || b.normal.lengthSq() === 0) {
    return false
  }
  if (a.normal.dot(b.normal) < 1 - NORMAL_EPSILON) {
    return false
  }

  const origin = a.corners[0]
  return [...a.corners, ...b.corners].every(
    (corner) =>
      Math.abs(a.normal.dot(corner.clone().sub(origin))) <= COPLANAR_EPSILON,
  )
}

function collectComponents(
  part: PartRecord,
  infos: ReadonlyMap<string, FaceInfo>,
  edges: readonly Adjacency[],
): Component[] {
  const neighbors = new Map<string, Set<string>>()
  for (const edge of edges) {
    const a = neighbors.get(edge.a) ?? new Set<string>()
    a.add(edge.b)
    neighbors.set(edge.a, a)
    const b = neighbors.get(edge.b) ?? new Set<string>()
    b.add(edge.a)
    neighbors.set(edge.b, b)
  }

  const edgesByFace = new Map<string, Adjacency[]>()
  for (const edge of edges) {
    const list = edgesByFace.get(edge.a) ?? []
    list.push(edge)
    edgesByFace.set(edge.a, list)
  }
  const seen = new Set<string>()
  const components: Component[] = []

  for (const face of part.mesh.faces) {
    if (seen.has(face.id) || !neighbors.has(face.id)) {
      continue
    }

    const queue = [face.id]
    const faceIds: string[] = []
    seen.add(face.id)
    for (const id of queue) {
      faceIds.push(id)
      for (const neighbor of neighbors.get(id) ?? []) {
        if (!seen.has(neighbor)) {
          seen.add(neighbor)
          queue.push(neighbor)
        }
      }
    }

    if (faceIds.length < 2) {
      continue
    }

    components.push({
      faceIds,
      faces: faceIds.map((id) => infos.get(id)!.face),
      edges: faceIds.flatMap((id) => edgesByFace.get(id) ?? []),
    })
  }

  return components
}

function analyzePart(part: PartRecord): PartAnalysis {
  const keys = vertexKeys(part)
  const infos = buildFaceInfos(part)
  const edgeUses = collectEdgeUses(part, keys)
  const adjacency: Adjacency[] = []

  for (const uses of edgeUses.values()) {
    // Only a clean two-face seam is a candidate. Three or more uses are an
    // overlap or non-manifold junction and stay separate.
    if (uses.length !== 2) {
      continue
    }

    const [a, b] = uses
    if (a.faceId === b.faceId) {
      continue
    }
    if (a.fromKey !== b.toKey || a.toKey !== b.fromKey) {
      continue
    }

    const infoA = infos.get(a.faceId)!
    const infoB = infos.get(b.faceId)!
    if (!coplanarSameFacing(infoA, infoB)) {
      continue
    }

    adjacency.push({
      a: a.faceId,
      b: b.faceId,
      aFromId: a.fromId,
      aToId: a.toId,
      bFromId: b.fromId,
      bToId: b.toId,
    })
  }

  return { components: collectComponents(part, infos, adjacency) }
}

/**
 * Choose one canonical vertex id per coincident seam position inside one
 * component. The earliest face in part order wins, which keeps the surviving
 * face's existing ids wherever possible.
 */
function buildWeldMap(
  part: PartRecord,
  keys: ReadonlyMap<string, string>,
  component: Component,
): Map<string, string> {
  const order = new Map(
    component.faceIds.map((id, index) => [id, index]),
  )
  const idsAtPosition = new Map<string, Set<string>>()
  const candidatePositions = new Set<string>()

  for (const edge of component.edges) {
    const aFromKey = keys.get(edge.aFromId)
    const aToKey = keys.get(edge.aToId)
    if (aFromKey !== undefined) candidatePositions.add(aFromKey)
    if (aToKey !== undefined) candidatePositions.add(aToKey)
  }

  // Weld every part-level use of a candidate seam endpoint, not only the
  // component faces. Adjacent faces that used the split copy stay connected to
  // the merged region instead of quietly becoming a coincident crack.
  for (const face of part.mesh.faces) {
    for (const id of face.vertexIds) {
      const key = keys.get(id)
      if (key === undefined || !candidatePositions.has(key)) {
        continue
      }
      const ids = idsAtPosition.get(key) ?? new Set<string>()
      ids.add(id)
      idsAtPosition.set(key, ids)
    }
  }

  const firstOrder = new Map<string, number>()
  for (const face of component.faces) {
    const faceOrder = order.get(face.id)!
    for (const id of face.vertexIds) {
      const current = firstOrder.get(id)
      if (current === undefined || faceOrder < current) {
        firstOrder.set(id, faceOrder)
      }
    }
  }

  const weld = new Map<string, string>()
  for (const ids of idsAtPosition.values()) {
    if (ids.size < 2) {
      continue
    }

    const canonical = [...ids].sort((left, right) => {
      const orderDelta =
        (firstOrder.get(left) ?? Number.POSITIVE_INFINITY) -
        (firstOrder.get(right) ?? Number.POSITIVE_INFINITY)
      return orderDelta !== 0 ? orderDelta : left.localeCompare(right)
    })[0]

    for (const id of ids) {
      if (id !== canonical) {
        weld.set(id, canonical)
      }
    }
  }

  return weld
}

function pruneOrphanedVertices(
  document: ProjectDocument,
  partId: string,
): ProjectDocument {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    return document
  }

  const used = new Set(part.mesh.faces.flatMap((face) => face.vertexIds))
  if (used.size === part.mesh.vertices.length) {
    return document
  }

  return {
    ...document,
    parts: document.parts.map((candidate) =>
      candidate.id === partId
        ? {
            ...candidate,
            mesh: {
              ...candidate.mesh,
              vertices: candidate.mesh.vertices.filter(({ id }) => used.has(id)),
            },
          }
        : candidate,
    ),
  }
}

function weldComponent(
  document: ProjectDocument,
  partId: string,
  weld: ReadonlyMap<string, string>,
): ProjectDocument {
  if (weld.size === 0) {
    return document
  }

  return {
    ...document,
    parts: document.parts.map((part): PartRecord => {
      if (part.id !== partId) {
        return part
      }

      return {
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face) => {
            const vertexIds = face.vertexIds.map((id) => weld.get(id) ?? id)
            if (new Set(vertexIds).size !== vertexIds.length) {
              throw new Error(
                `Simplify would collapse face "${face.id}" onto one of its own corners`,
              )
            }
            return vertexIds.every((id, index) => id === face.vertexIds[index])
              ? face
              : { ...face, vertexIds }
          }),
        },
      }
    }),
  }
}

function mergeComponent(
  document: ProjectDocument,
  partId: string,
  component: Component,
  strategy: MergeStrategy,
): ProjectDocument {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`Cannot simplify unknown part "${partId}"`)
  }

  const keys = vertexKeys(part)
  const weld = buildWeldMap(part, keys, component)
  const welded = weldComponent(document, partId, weld)
  let joined: ProjectDocument
  if (strategy.kind === 'solid') {
    joined = joinSolidFaces(welded, partId, component.faceIds)
  } else if (strategy.kind === 'affine') {
    joined = joinAffineMappedFaces(welded, partId, component.faceIds, {
      map: strategy.map,
      textureId: strategy.textureId,
      slot: strategy.slot,
    })
  } else {
    joined = joinFaces(welded, partId, component.faceIds)
  }
  const anchor = component.faces[0]
  if (anchor !== undefined) {
    joined = {
      ...joined,
      parts: joined.parts.map((candidate) =>
        candidate.id === partId
          ? {
              ...candidate,
              mesh: {
                ...candidate.mesh,
                faces: candidate.mesh.faces.map((face) =>
                  face.id === anchor.id
                    ? copyAuthoredFaceAppearance(face, anchor)
                    : face,
                ),
              },
            }
          : candidate,
      ),
    }
  }
  return pruneOrphanedVertices(joined, partId)
}

/**
 * Solid components with shared vertex ids can be planned independently.
 * Join only needs the selected faces and their incident neighbours to detect
 * occupied seams and retain shared boundary vertices. Split positions need
 * the normal whole-part weld because it can rewrite other components.
 */
function solidJoinPlanner(document: ProjectDocument, part: PartRecord) {
  const vertices = new Map(part.mesh.vertices.map((v) => [v.id, v]))
  const positions = new Set<string>()
  const split = new Set<string>()
  for (const vertex of part.mesh.vertices) {
    const key = positionKey(vertex.position)
    if (positions.has(key)) split.add(key)
    positions.add(key)
  }
  const incident = new Map<string, Face[]>()
  const order = new Map<string, number>()
  part.mesh.faces.forEach((face, index) => {
    order.set(face.id, index)
    for (const id of face.vertexIds) {
      const list = incident.get(id) ?? []
      list.push(face)
      incident.set(id, list)
    }
  })
  return (component: Component): Face | null => {
    const ids = new Set(component.faces.flatMap((face) => face.vertexIds))
    const neighbours = new Set<Face>()
    for (const id of ids) {
      if (split.has(positionKey(vertices.get(id)!.position))) return null
      for (const face of incident.get(id)!) neighbours.add(face)
    }
    const faces = [...neighbours].sort((a, b) => order.get(a.id)! - order.get(b.id)!)
    const localIds = new Set(faces.flatMap((face) => face.vertexIds))
    const mesh = { faces, vertices: [...localIds].map((id) => vertices.get(id)!) }
    const local = { ...document, parts: [{ ...part, mesh }] }
    const joined = joinSolidFaces(local, part.id, component.faceIds)
    const anchor = component.faces[0]
    const result = joined.parts[0].mesh.faces.find((face) => face.id === anchor.id)!
    return copyAuthoredFaceAppearance(result, anchor)
  }
}

/**
 * Remove redundant seams within one part. Returns the same document reference
 * when there is nothing safe to merge.
 */
export function simplifyPart(
  document: ProjectDocument,
  partId: string,
): SimplifyPartResult {
  let current = document
  const faceRemap = new Map<string, string>()
  const mergedFaceIds = new Set<string>()
  const skipped = new Set<string>()
  const appearanceConflicts = new Set<FaceAppearanceConflict>()
  let mergedRegions = 0
  let removedFaces = 0

  while (true) {
    const part = current.parts.find((candidate) => candidate.id === partId)
    if (part === undefined) {
      break
    }

    const analysis = analyzePart(part)
    let mergedThisPass = false
    const replacements = new Map<string, Face | null>()
    const planSolid = analysis.components.length > 1
      ? solidJoinPlanner(current, part)
      : null

    for (const component of analysis.components) {
      const signature = component.faceIds.join('\u0000')
      if (skipped.has(signature)) {
        continue
      }

      const strategy = chooseMergeStrategy(current, part, component)
      if (strategy === null) {
        skipped.add(signature)
        continue
      }
      const appearanceConflict = compareFaceAppearance(component.faces)
      if (appearanceConflict !== null) {
        appearanceConflicts.add(appearanceConflict)
        skipped.add(signature)
        continue
      }

      try {
        const planned = strategy.kind === 'solid' && planSolid
          ? planSolid(component)
          : null
        // Flush independent plans before any weld or paint-changing merge.
        if (!planned && replacements.size > 0) break
        if (planned) {
          for (const id of component.faceIds) replacements.set(id, null)
          replacements.set(planned.id, planned)
        } else {
          current = mergeComponent(current, partId, component, strategy)
        }
        const anchor = component.faceIds[0]
        for (const id of component.faceIds) {
          faceRemap.set(id, anchor)
        }
        for (const [consumed, surviving] of faceRemap) {
          if (component.faceIds.includes(surviving)) {
            faceRemap.set(consumed, anchor)
          }
        }
        mergedFaceIds.add(anchor)
        mergedRegions += 1
        removedFaces += component.faceIds.length - 1
        mergedThisPass = true
        if (!planned) break
      } catch {
        // A hole, overlap, ambiguous seam or unsupported outline is left as-is.
        skipped.add(signature)
      }
    }

    if (replacements.size > 0) {
      const faces = part.mesh.faces.flatMap((face) =>
        replacements.has(face.id) ? replacements.get(face.id) ?? [] : face,
      )
      current = pruneOrphanedVertices({
        ...current,
        parts: current.parts.map((entry) => entry === part
          ? { ...part, mesh: { ...part.mesh, faces } }
          : entry),
      }, partId)
    }
    if (!mergedThisPass) {
      break
    }
  }

  return {
    document: current,
    changed: current !== document,
    faceRemap,
    mergedFaceIds: [...mergedFaceIds],
    mergedRegions,
    removedFaces,
    appearanceConflicts: [...appearanceConflicts],
  }
}

/**
 * Follow a face-id selection through a simplify remap, dropping duplicates and
 * preserving the original order.
 */
export function remapFaceSelection(
  faceIds: readonly string[],
  faceRemap: ReadonlyMap<string, string>,
): string[] {
  const next: string[] = []
  for (const id of faceIds) {
    const surviving = faceRemap.get(id) ?? id
    if (!next.includes(surviving)) {
      next.push(surviving)
    }
  }
  return next
}

/**
 * Remove redundant seams across every part that is visible and unlocked.
 * Parts are independent, so part boundaries never merge.
 *
 * Pass `scopePartIds` to restrict the pass to an explicit subset, such as the
 * freshly imported parts for Simplify on Import. Scoped-out parts, including
 * any existing project parts, are never inspected or changed.
 */
export function simplifyModel(
  document: ProjectDocument,
  viewState: PartViewState,
  scopePartIds?: readonly string[],
): SimplifyModelResult {
  const scope =
    scopePartIds === undefined ? null : new Set(scopePartIds)
  let current = document
  const changedParts: string[] = []
  const faceRemap = new Map<string, string>()
  const appearanceConflicts = new Set<FaceAppearanceConflict>()
  let mergedRegions = 0
  let removedFaces = 0

  for (const part of document.parts) {
    if (scope !== null && !scope.has(part.id)) {
      continue
    }
    if (!isPartEditable(part.id, viewState)) {
      continue
    }

    const result = simplifyPart(current, part.id)
    for (const conflict of result.appearanceConflicts) {
      appearanceConflicts.add(conflict)
    }
    if (!result.changed) {
      continue
    }

    current = result.document
    changedParts.push(part.id)
    mergedRegions += result.mergedRegions
    removedFaces += result.removedFaces
    for (const [consumed, surviving] of result.faceRemap) {
      faceRemap.set(consumed, surviving)
    }
  }

  return {
    document: current,
    changed: changedParts.length > 0,
    changedParts,
    faceRemap,
    mergedRegions,
    removedFaces,
    appearanceConflicts: [...appearanceConflicts],
  }
}
