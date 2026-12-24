/**
 * Independent duplicate and mirror operations for one mesh part.
 *
 * Both operations create a new part in the source part's parent group and
 * leave the source record, mesh, transform and pixels untouched. Every part,
 * vertex, face and texture in the copy receives a fresh, deterministically
 * claimed id. Slot textures owned by the source and every imported image the
 * source faces reference are copied by value, so painting either part later
 * never changes the other. An imported image is copied once per action even
 * when its owner sits outside the copied part, and sharing inside the copy is
 * preserved. Atlas-mapped faces receive fresh project-wide slots; the source
 * slot pixels are copied into each new slot and the copied UVs are translated
 * to the same pixel offset, so paint stays placed as it was on the source.
 *
 * A mirror reflects the source across one axis plane through the parent
 * origin. The reflected parent-space positions are baked back into the copy's
 * local mesh around its reflected pivot, keeping the source rotation and
 * scale. Reflection reverses the orientation of every face, so each ordered
 * corner loop is reversed together with its per-corner UVs. That keeps every
 * corner paired with its original UV while restoring outward winding.
 *
 * A group mirror ({@link mirrorGroup}) extends the same semantics to a whole
 * hierarchy. The mirror plane is the named axis plane through the origin of
 * the source root group's parent space: a point `p` in that parent space maps
 * to `p` with its axis coordinate negated, whatever transforms sit above the
 * parent. Every descendant node (groups and parts alike) is copied with its
 * local transform conjugated by that reflection — position and pivot
 * reflected, scale kept (a diagonal scale commutes with an axis reflection),
 * rotation replaced by `R * rotation * R^-1` — so each mirrored node's world
 * matrix relative to the shared parent is `R * W * R^-1`. A part's mesh
 * vertices reduce to the plain local reflection `R * v` under that transform
 * (see `copyMesh`), face loops reverse as for a single-part mirror, and the
 * mirrored root is parented under the same parent as the source root. The
 * result is exact for nested subgroups and rotated or non-uniformly scaled
 * ancestors inside the mirrored subtree: every descendant origin and vertex
 * lands on the reflection of its source point in the root parent space.
 *
 * All requests are validated before a replacement document is assembled, so
 * an unknown node, a group, a bad axis, an id collision or a malformed mesh
 * throws without mutating the committed snapshot.
 */

import type {
  Face,
  GroupRecord,
  MappedFace,
  Mesh,
  MeshVertex,
  NodeRecord,
  PartRecord,
  ProjectDocument,
  Quaternion,
  Rgba,
  TextureRecord,
  Uv,
  Vec3,
} from './document'
import { authoredFaceFlags, isImportedTexture } from './document'
import { cloneNodeExtrasWithoutGeneratedOwnership } from './generatedComponent'
import {
  CinematicBindingsError,
  remapCinematicBindingExtras,
} from '../scripting/cinematicBindings'

/**
 * Extras for a copied node: generated-ownership markers stripped (as
 * before), then `modlerCinematic` owner/target references remapped through
 * `idMap` when the caller/copy operation knows the source→copy id mapping
 * (A1 phase 1). References absent from the map stay verbatim.
 *
 * Tolerant on invalid annotations: a pre-existing malformed
 * `modlerCinematic` record (or a map the remapper rejects) is copied
 * verbatim instead of failing the whole copy — annotations are inert data
 * at this layer and discovery reports them; only a *valid* annotation is
 * remapped. Validating/copying geometry must not regress because of a
 * planner annotation.
 */
function copiedExtras(
  node: NodeRecord,
  idMap?: Readonly<Record<string, string>>,
): Pick<NodeRecord, 'extras'> | {} {
  const extras = cloneNodeExtrasWithoutGeneratedOwnership(node.extras)
  if (extras === undefined) {
    return {}
  }
  if (idMap === undefined || !('modlerCinematic' in extras)) {
    return { extras }
  }
  try {
    return { extras: remapCinematicBindingExtras(extras, idMap) }
  } catch (error) {
    if (error instanceof CinematicBindingsError) {
      return { extras }
    }
    throw error
  }
}
import type { DocumentEdit } from './session'
import {
  clonePartSkins, duplicateSkinRecordForPart, skinEditBlockReason, skinRecordFor,
} from './partSkin'
import {
  allocateUv,
  isProjectAtlasTexture,
  PaintAllocationError,
  PAINT_SLOT_SIZE,
  paintSlotLocation,
  type PaintRegionAllocation,
} from '../paint/allocateUv'
import {
  copyReliefRect,
  createNeutralReliefField,
  decodeReliefField,
  encodeReliefField,
  reliefMetaOf,
  reliefSignature,
  type ReliefField,
  type ReliefMeta,
} from '../paint/reliefTransform'

/** Axis plane used by a mirror; the plane always passes through parent zero. */
export type MirrorAxis = 'x' | 'y' | 'z'

export interface CopyPartOptions {
  /** Explicit new part id. Defaults to a claimed `<source-id>-copy`/`-mirror`. */
  id?: string
  /** Display name. Defaults to the source name plus ` copy` or ` mirror`. */
  name?: string
  /**
   * A1: stable-id remap applied to `modlerCinematic` owner/target
   * references in the copied extras. The source→copy self-mapping is
   * always applied on top of this map (and wins on conflict), so a
   * self-referencing annotation follows the copy even when `idMap` is
   * omitted. References absent from the map are kept verbatim.
   */
  idMap?: Readonly<Record<string, string>>
}

/** Result shared by duplicate and mirror. */
export interface CopyPartResult {
  /** Document containing the source unchanged and the new part directly after it. */
  document: ProjectDocument
  /** Stable id of the new part, ready for selection. */
  partId: string
  /** Source vertex ids mapped to their fresh ids in the copy. */
  vertexIdBySourceId: ReadonlyMap<string, string>
  /** Source face ids mapped to their fresh ids in the copy. */
  faceIdBySourceId: ReadonlyMap<string, string>
  /** Source-owned texture ids mapped to their independent copies. */
  textureIdBySourceId: ReadonlyMap<string, string>
}

const MIRROR_AXES: readonly MirrorAxis[] = ['x', 'y', 'z']

const SCALE_EPSILON = 1e-12

function requireNonEmpty(value: string, label: string): void {
  if (value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`)
  }
}

function requireFiniteNumber(value: number, label: string): void {
  if (!Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`)
  }
}

function requireAxis(axis: MirrorAxis): void {
  if (!MIRROR_AXES.includes(axis)) {
    throw new Error(`Cannot duplicate/mirror: axis must be one of x, y, z`)
  }
}

function requirePart(document: ProjectDocument, nodeId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === nodeId)
  if (part !== undefined) {
    return part
  }

  if (document.groups.some((group) => group.id === nodeId)) {
    throw new Error(
      `Cannot copy node "${nodeId}": groups are not mesh parts`,
    )
  }

  throw new Error(`Cannot copy unknown node "${nodeId}"`)
}

/**
 * Reject a source mesh whose records cannot be carried over safely. This runs
 * before any output is built, so a malformed part leaves the document alone.
 */
function requireCopyableMesh(
  document: ProjectDocument,
  part: PartRecord,
): void {
  const vertexIds = new Set<string>()
  for (const vertex of part.mesh.vertices) {
    requireNonEmpty(vertex.id, `vertex id on part "${part.id}"`)
    if (vertexIds.has(vertex.id)) {
      throw new Error(
        `Cannot copy part "${part.id}": duplicate vertex id "${vertex.id}"`,
      )
    }
    vertexIds.add(vertex.id)
    for (const axis of ['x', 'y', 'z'] as const) {
      requireFiniteNumber(
        vertex.position[axis],
        `vertex "${vertex.id}" position.${axis}`,
      )
    }
  }

  const textureIds = new Set(document.textures.map((texture) => texture.id))
  const faceIds = new Set<string>()

  for (const face of part.mesh.faces) {
    requireNonEmpty(face.id, `face id on part "${part.id}"`)
    if (faceIds.has(face.id)) {
      throw new Error(
        `Cannot copy part "${part.id}": duplicate face id "${face.id}"`,
      )
    }
    faceIds.add(face.id)

    if (face.vertexIds.length < 3) {
      throw new Error(
        `Cannot copy face "${face.id}" with fewer than three corners`,
      )
    }

    for (const vertexId of face.vertexIds) {
      if (!vertexIds.has(vertexId)) {
        throw new Error(
          `Cannot copy face "${face.id}": unknown corner vertex "${vertexId}"`,
        )
      }
    }

    if (face.textureId !== null && !textureIds.has(face.textureId)) {
      throw new Error(
        `Cannot copy face "${face.id}": unknown texture "${face.textureId}"`,
      )
    }
  }
}

function collectNodeIds(document: ProjectDocument): Set<string> {
  return new Set([
    ...document.parts.map((part) => part.id),
    ...document.groups.map((group) => group.id),
  ])
}

function collectVertexIds(document: ProjectDocument): Set<string> {
  const ids = new Set<string>()
  for (const part of document.parts) {
    for (const vertex of part.mesh.vertices) {
      ids.add(vertex.id)
    }
  }
  return ids
}

function collectFaceIds(document: ProjectDocument): Set<string> {
  const ids = new Set<string>()
  for (const part of document.parts) {
    for (const face of part.mesh.faces) {
      ids.add(face.id)
    }
  }
  return ids
}

function collectTextureIds(document: ProjectDocument): Set<string> {
  return new Set(document.textures.map((texture) => texture.id))
}

/** Return `base` or the first numbered variant not already taken. */
function claimId(base: string, taken: Set<string>): string {
  if (!taken.has(base)) {
    taken.add(base)
    return base
  }

  let suffix = 2
  while (taken.has(`${base}-${suffix}`)) {
    suffix += 1
  }

  const id = `${base}-${suffix}`
  taken.add(id)
  return id
}

function resolvePartId(
  source: PartRecord,
  kind: 'copy' | 'mirror',
  options: CopyPartOptions,
  nodeIds: Set<string>,
): string {
  if (options.id !== undefined) {
    requireNonEmpty(options.id, 'part id')
    if (nodeIds.has(options.id)) {
      throw new Error(
        `Cannot copy part "${source.id}": id "${options.id}" already exists`,
      )
    }
    nodeIds.add(options.id)
    return options.id
  }

  return claimId(`${source.id}-${kind}`, nodeIds)
}

function resolvePartName(
  source: PartRecord,
  kind: 'copy' | 'mirror',
  options: CopyPartOptions,
): string {
  if (options.name !== undefined) {
    requireNonEmpty(options.name, 'part name')
    return options.name
  }

  return `${source.name} ${kind}`
}

function copyRgba(color: Rgba): Rgba {
  return [color[0], color[1], color[2], color[3]]
}

function copyUvs(uvs: readonly Uv[]): Uv[] {
  return uvs.map((uv) => ({ u: uv.u, v: uv.v }))
}

/** Named-material assignment carried by reference into a copy, when set. */
function materialAssignment(face: Face): { materialId?: string } {
  return face.materialId != null ? { materialId: face.materialId } : {}
}

function mappedFaceWith(
  face: MappedFace,
  vertexIds: string[],
  uvs: Uv[],
  textureId: string,
): MappedFace {
  return {
    id: face.id,
    vertexIds,
    baseColor: copyRgba(face.baseColor),
    ...authoredFaceFlags(face),
    ...materialAssignment(face),
    textureId,
    slot: face.slot,
    uvs,
  }
}

function copyFaceForDuplicate(
  face: Face,
  vertexIds: string[],
  textureId: string | null,
): Face {
  if (face.textureId === null) {
    return {
      id: face.id,
      vertexIds,
      baseColor: copyRgba(face.baseColor),
      ...authoredFaceFlags(face),
      ...materialAssignment(face),
      textureId: null,
      slot: null,
      uvs: null,
    }
  }

  return mappedFaceWith(
    face,
    vertexIds,
    copyUvs(face.uvs),
    textureId ?? face.textureId,
  )
}

/** Reverse corners and their UVs together to keep each corner pairing. */
function copyFaceForMirror(
  face: Face,
  vertexIds: string[],
  textureId: string | null,
): Face {
  if (face.textureId === null) {
    return {
      id: face.id,
      vertexIds,
      baseColor: copyRgba(face.baseColor),
      ...authoredFaceFlags(face),
      ...materialAssignment(face),
      textureId: null,
      slot: null,
      uvs: null,
    }
  }

  return mappedFaceWith(
    face,
    vertexIds,
    copyUvs(face.uvs).reverse(),
    textureId ?? face.textureId,
  )
}

function reflectVec3(value: Vec3, axis: MirrorAxis): Vec3 {
  return {
    x: axis === 'x' ? -value.x : value.x,
    y: axis === 'y' ? -value.y : value.y,
    z: axis === 'z' ? -value.z : value.z,
  }
}

/** Rotate a vector by a unit quaternion. */
function rotateVector(value: Vec3, rotation: Quaternion): Vec3 {
  const tx = 2 * (rotation.y * value.z - rotation.z * value.y)
  const ty = 2 * (rotation.z * value.x - rotation.x * value.z)
  const tz = 2 * (rotation.x * value.y - rotation.y * value.x)

  return {
    x: value.x + rotation.w * tx + (rotation.y * tz - rotation.z * ty),
    y: value.y + rotation.w * ty + (rotation.z * tx - rotation.x * tz),
    z: value.z + rotation.w * tz + (rotation.x * ty - rotation.y * tx),
  }
}

function localToParent(node: NodeRecord, value: Vec3): Vec3 {
  const scaled = {
    x: (value.x - node.pivot.x) * node.scale.x,
    y: (value.y - node.pivot.y) * node.scale.y,
    z: (value.z - node.pivot.z) * node.scale.z,
  }
  const rotated = rotateVector(scaled, node.rotation)

  return {
    x: node.position.x + rotated.x,
    y: node.position.y + rotated.y,
    z: node.position.z + rotated.z,
  }
}

function parentToLocal(node: NodeRecord, value: Vec3): Vec3 {
  const inverseRotation: Quaternion = {
    x: -node.rotation.x,
    y: -node.rotation.y,
    z: -node.rotation.z,
    w: node.rotation.w,
  }
  const relative = {
    x: value.x - node.position.x,
    y: value.y - node.position.y,
    z: value.z - node.position.z,
  }
  const rotated = rotateVector(relative, inverseRotation)

  return {
    x: node.pivot.x + rotated.x / node.scale.x,
    y: node.pivot.y + rotated.y / node.scale.y,
    z: node.pivot.z + rotated.z / node.scale.z,
  }
}

function requireMirrorScale(node: NodeRecord): void {
  for (const axis of ['x', 'y', 'z'] as const) {
    requireFiniteNumber(node.scale[axis], `part scale.${axis}`)
    if (Math.abs(node.scale[axis]) < SCALE_EPSILON) {
      throw new Error(
        `Cannot mirror part "${node.id}": scale.${axis} must be non-zero`,
      )
    }
  }

  for (const axis of ['x', 'y', 'z'] as const) {
    requireFiniteNumber(node.position[axis], `part position.${axis}`)
    requireFiniteNumber(node.pivot[axis], `part pivot.${axis}`)
  }

  for (const axis of ['x', 'y', 'z', 'w'] as const) {
    requireFiniteNumber(node.rotation[axis], `part rotation.${axis}`)
  }
}

interface CopiedTextures {
  records: TextureRecord[]
  idBySourceId: Map<string, string>
}

function referencedImportedTextureIds(
  document: ProjectDocument,
  source: PartRecord,
): Set<string> {
  const referenced = new Set<string>()
  const importedIds = new Set(
    document.textures
      .filter((texture) => isImportedTexture(texture))
      .map((texture) => texture.id),
  )

  for (const face of source.mesh.faces) {
    if (face.textureId !== null && importedIds.has(face.textureId)) {
      referenced.add(face.textureId)
    }
  }

  return referenced
}

function copyReferencedTextures(
  document: ProjectDocument,
  source: PartRecord,
  newPartId: string,
  takenIds: Set<string>,
  atlasTextureIds: ReadonlySet<string>,
): CopiedTextures {
  const referencedImported = referencedImportedTextureIds(document, source)
  const toCopy = document.textures.filter((texture) => {
    if (atlasTextureIds.has(texture.id)) {
      return false
    }
    if (isImportedTexture(texture)) {
      return referencedImported.has(texture.id)
    }
    return texture.ownerPartId === source.id
  })

  const records: TextureRecord[] = []
  const idBySourceId = new Map<string, string>()

  toCopy.forEach((texture, index) => {
    const base =
      index === 0
        ? `${newPartId}-texture`
        : `${newPartId}-texture-page-${index + 1}`
    const id = claimId(base, takenIds)
    idBySourceId.set(texture.id, id)
    records.push({
      id,
      ownerPartId: newPartId,
      width: texture.width,
      height: texture.height,
      pixels: texture.pixels.slice(),
      ...(texture.normalMap === undefined
        ? {}
        : {
            normalMap: {
              kind: texture.normalMap.kind,
              enabled: texture.normalMap.enabled,
              strength: texture.normalMap.strength,
              sourceBytes: texture.normalMap.sourceBytes.slice(),
              width: texture.normalMap.width,
              height: texture.normalMap.height,
            },
          }),
      ...(texture.kind === undefined ? {} : { kind: texture.kind }),
      ...(texture.source === undefined
        ? {}
        : {
            source: {
              name: texture.source.name,
              uri: texture.source.uri,
              mimeType: texture.source.mimeType,
              width: texture.source.width,
              height: texture.source.height,
              wrap: texture.source.wrap,
            },
          }),
    })
  })

  return { records, idBySourceId }
}

interface CopyMeshOptions {
  source: PartRecord
  mirrorAxis: MirrorAxis | null
  newPart: PartRecord
  takenVertexIds: Set<string>
  takenFaceIds: Set<string>
  textureIdBySourceId: ReadonlyMap<string, string>
  atlasTextureIds: ReadonlySet<string>
}

interface CopyMeshResult {
  mesh: Mesh
  vertexIdBySourceId: Map<string, string>
  faceIdBySourceId: Map<string, string>
  /** New faces that must receive fresh slots in the shared atlas. */
  atlasFacesToAllocate: AtlasRegionRequest[]
}

/** One atlas-mapped source face and the fresh copy that needs a new region. */
interface AtlasRegionRequest {
  faceId: string
  sourceFace: Face
  /** Source UVs already in the copy's corner order (reversed for mirrors). */
  uvs: Uv[]
}

function copyMesh(options: CopyMeshOptions): CopyMeshResult {
  const {
    source,
    mirrorAxis,
    newPart,
    takenVertexIds,
    takenFaceIds,
    textureIdBySourceId,
    atlasTextureIds,
  } = options

  const vertexIdBySourceId = new Map<string, string>()
  const vertices: MeshVertex[] = source.mesh.vertices.map(
    (vertex, index) => {
      const id = claimId(
        `${newPart.id}-vertex-${index}`,
        takenVertexIds,
      )
      vertexIdBySourceId.set(vertex.id, id)

      if (mirrorAxis === null) {
        return { id, position: { ...vertex.position } }
      }

      const parentPoint = localToParent(source, vertex.position)
      const reflectedParent = reflectVec3(parentPoint, mirrorAxis)
      return { id, position: parentToLocal(newPart, reflectedParent) }
    },
  )

  const faceIdBySourceId = new Map<string, string>()
  const atlasFacesToAllocate: AtlasRegionRequest[] = []
  const faces: Face[] = source.mesh.faces.map((face, index) => {
    const id = claimId(`${newPart.id}-face-${index}`, takenFaceIds)
    faceIdBySourceId.set(face.id, id)

    const mappedVertexIds = face.vertexIds.map((vertexId) => {
      const mapped = vertexIdBySourceId.get(vertexId)
      if (mapped === undefined) {
        throw new Error(
          `Cannot copy face "${face.id}": unknown corner vertex "${vertexId}"`,
        )
      }
      return mapped
    })

    // Shared atlas pages stay project-wide. The duplicate gets fresh regions so
    // painting either part remains independent, and the source mapping is never
    // reused or moved.
    if (
      face.textureId !== null &&
      atlasTextureIds.has(face.textureId)
    ) {
      atlasFacesToAllocate.push({
        faceId: id,
        sourceFace: face,
        uvs:
          mirrorAxis === null
            ? copyUvs(face.uvs)
            : copyUvs(face.uvs).reverse(),
      })
      return {
        id,
        vertexIds:
          mirrorAxis === null
            ? mappedVertexIds
            : mappedVertexIds.reverse(),
        baseColor: copyRgba(face.baseColor),
        ...authoredFaceFlags(face),
        ...materialAssignment(face),
        textureId: null,
        slot: null,
        uvs: null,
      }
    }

    const textureId =
      face.textureId === null
        ? null
        : textureIdBySourceId.get(face.textureId) ?? face.textureId

    return {
      ...(mirrorAxis === null
        ? copyFaceForDuplicate(face, mappedVertexIds, textureId)
        : copyFaceForMirror(face, mappedVertexIds.reverse(), textureId)),
      id,
    }
  })

  return {
    mesh: { vertices, faces },
    vertexIdBySourceId,
    faceIdBySourceId,
    atlasFacesToAllocate,
  }
}

/**
 * Carry every painted source atlas slot into its freshly allocated destination
 * slot and translate the copied UVs by the same pixel offset. The pixel block
 * is copied verbatim, so every texel keeps its face-local position; reversing
 * the mirrored corner loop before this step therefore also carries its paint
 * placement. The returned document is a new snapshot: the source pages and the
 * allocator output are never mutated, which lets a later failure roll back the
 * whole batch.
 */
function transferAtlasRegions(
  nextDocument: ProjectDocument,
  sourceDocument: ProjectDocument,
  partId: string,
  requests: readonly AtlasRegionRequest[],
  allocations: readonly PaintRegionAllocation[],
): ProjectDocument {
  const allocationByFaceId = new Map(
    allocations.map((allocation) => [allocation.faceId, allocation]),
  )
  const sourceTextureById = new Map(
    sourceDocument.textures.map((texture) => [texture.id, texture]),
  )
  const destinationTextureById = new Map(
    nextDocument.textures.map((texture) => [texture.id, texture]),
  )
  const pixelCopies = new Map<string, Uint8Array>()
  const reliefCopies = new Map<string, { field: ReliefField; meta: ReliefMeta }>()
  const reliefSignaturesByTexture = new Map<string, Set<string>>()
  const sourceReliefCache = new Map<string, ReliefField>()
  const regionsByFaceId = new Map<string, { slot: number; uvs: Uv[] }>()
  const rowBytes = PAINT_SLOT_SIZE * 4

  for (const request of requests) {
    const allocation = allocationByFaceId.get(request.faceId)
    if (allocation === undefined) {
      throw new PaintAllocationError(
        `Cannot copy face "${request.faceId}": no atlas region was allocated`,
      )
    }

    const sourceFace = request.sourceFace
    if (
      sourceFace.textureId === null ||
      sourceFace.slot === null ||
      sourceFace.uvs === null
    ) {
      throw new PaintAllocationError(
        `Cannot copy face "${sourceFace.id}": missing atlas mapping`,
      )
    }

    const sourceTexture = sourceTextureById.get(sourceFace.textureId)
    if (sourceTexture === undefined) {
      throw new PaintAllocationError(
        `Cannot copy face "${sourceFace.id}": missing texture "${sourceFace.textureId}"`,
      )
    }

    const destinationTexture = destinationTextureById.get(allocation.textureId)
    if (destinationTexture === undefined) {
      throw new PaintAllocationError(
        `Cannot copy face "${sourceFace.id}": missing destination texture "${allocation.textureId}"`,
      )
    }

    const sourceLocation = paintSlotLocation(
      sourceFace.slot,
      sourceTexture.width,
      sourceTexture.height,
    )
    const destinationX = allocation.x
    const destinationY = allocation.y

    if (
      sourceLocation.x + PAINT_SLOT_SIZE > sourceTexture.width ||
      sourceLocation.y + PAINT_SLOT_SIZE > sourceTexture.height ||
      destinationX + PAINT_SLOT_SIZE > destinationTexture.width ||
      destinationY + PAINT_SLOT_SIZE > destinationTexture.height
    ) {
      throw new PaintAllocationError(
        `Cannot copy face "${sourceFace.id}": atlas slot is outside its page`,
      )
    }

    const destinationPixels =
      pixelCopies.get(destinationTexture.id) ??
      destinationTexture.pixels.slice()

    for (let row = 0; row < PAINT_SLOT_SIZE; row += 1) {
      const sourceOffset =
        ((sourceLocation.y + row) * sourceTexture.width + sourceLocation.x) * 4
      const destinationOffset =
        ((destinationY + row) * destinationTexture.width + destinationX) * 4
      destinationPixels.set(
        sourceTexture.pixels.subarray(
          sourceOffset,
          sourceOffset + rowBytes,
        ),
        destinationOffset,
      )
    }
    pixelCopies.set(destinationTexture.id, destinationPixels)

    // 7t3.5 relief: carry the source slot's relief block 1:1 into the
    // destination slot of the destination page's layer. Mirrors keep
    // per-corner UV pairing, so blocks move verbatim (no texel
    // rotation). A destination page already carrying a different
    // normal-map signature (kind/strength/enabled), or two source
    // pages with different signatures landing on one destination,
    // conflict — refuse here, before any snapshot is published.
    const sourceLayer = sourceTexture.normalMap
    const destinationLayer = destinationTexture.normalMap
    const signatures = reliefSignaturesByTexture.get(destinationTexture.id) ??
      new Set<string>()
    reliefSignaturesByTexture.set(destinationTexture.id, signatures)
    for (const signature of [reliefSignature(destinationLayer), reliefSignature(sourceLayer)] ) {
      if (signature !== null) signatures.add(signature)
    }
    if (signatures.size > 1) {
      throw new PaintAllocationError(
        `Cannot copy face "${sourceFace.id}": conflicting normal map layers for destination atlas page "${destinationTexture.id}" (kind, strength or enabled differ between source page "${sourceTexture.id}" and the destination); the copy was refused and the original is intact.`,
      )
    }
    if (sourceLayer !== undefined) {
      const existing = reliefCopies.get(destinationTexture.id)
      const field = existing?.field ??
        (destinationLayer !== undefined
          ? decodeReliefField(destinationLayer, {
              width: destinationTexture.width,
              height: destinationTexture.height,
            })
          : createNeutralReliefField(
              sourceLayer.kind,
              destinationTexture.width,
              destinationTexture.height,
            ))
      let sourceField = sourceReliefCache.get(sourceTexture.id)
      if (sourceField === undefined) {
        sourceField = decodeReliefField(sourceLayer, {
          width: sourceTexture.width,
          height: sourceTexture.height,
        })
        sourceReliefCache.set(sourceTexture.id, sourceField)
      }
      copyReliefRect(
        sourceField,
        sourceLocation.x,
        sourceLocation.y,
        field,
        destinationX,
        destinationY,
        PAINT_SLOT_SIZE,
        PAINT_SLOT_SIZE,
      )
      reliefCopies.set(destinationTexture.id, {
        field,
        meta: destinationLayer !== undefined
          ? reliefMetaOf(destinationLayer)
          : reliefMetaOf(sourceLayer),
      })
    }

    regionsByFaceId.set(request.faceId, {
      slot: allocation.slot,
      uvs: request.uvs.map((uv) => ({
        u:
          (uv.u * sourceTexture.width - sourceLocation.x + destinationX) /
          destinationTexture.width,
        v:
          (uv.v * sourceTexture.height - sourceLocation.y + destinationY) /
          destinationTexture.height,
      })),
    })
  }

  const parts = nextDocument.parts.map((part) => {
    if (part.id !== partId) {
      return part
    }
    return {
      ...part,
      mesh: {
        ...part.mesh,
        faces: part.mesh.faces.map((face) => {
          const region = regionsByFaceId.get(face.id)
          return region === undefined
            ? face
            : ({
                ...(face as MappedFace),
                slot: region.slot,
                uvs: region.uvs,
              } satisfies MappedFace)
        }),
      },
    }
  })

  const textures = nextDocument.textures.map((texture) => {
    const pixels = pixelCopies.get(texture.id)
    const relief = reliefCopies.get(texture.id)
    if (pixels === undefined && relief === undefined) {
      return texture
    }
    return {
      ...texture,
      ...(pixels === undefined ? {} : { pixels }),
      ...(relief === undefined
        ? {}
        : { normalMap: encodeReliefField(relief.field, relief.meta) }),
    }
  })

  return { ...nextDocument, parts, textures }
}

function copyPartStructure(
  document: ProjectDocument,
  source: PartRecord,
  kind: 'copy' | 'mirror',
  mirrorAxis: MirrorAxis | null,
  options: CopyPartOptions,
): CopyPartResult {
  const nodeIds = collectNodeIds(document)
  const partId = resolvePartId(source, kind, options, nodeIds)
  const name = resolvePartName(source, kind, options)
  const atlasTextureIds = new Set(
    document.textures
      .filter(
        (texture) =>
          !isImportedTexture(texture) && isProjectAtlasTexture(texture),
      )
      .map((texture) => texture.id),
  )

  // 7t3.5: atlas relief is carried slot-by-slot in
  // `transferAtlasRegions` (verbatim 1:1 block copies, mirroring the
  // colour transfer). Conflicting destination signatures throw there
  // before any snapshot is published, so the source stays intact.
  // Owned/imported pages copy their layer by value above; a mirror
  // keeps corner UV pairing, so texels stay verbatim (the derivative
  // tangent basis mirrors with the geometry).

  const initialPivot = mirrorAxis === null
    ? source.pivot
    : reflectVec3(source.pivot, mirrorAxis)
  const initialPosition = mirrorAxis === null
    ? source.position
    : reflectVec3(source.position, mirrorAxis)

  // A1: self-references in the source annotation follow the copy; a
  // caller-supplied idMap additionally remaps other known node ids
  // (e.g. an owner group that is itself being copied elsewhere).
  const cinematicIdMap: Record<string, string> = {
    ...(options.idMap ?? {}),
    [source.id]: partId,
  }
  const newPart: PartRecord = {
    id: partId,
    name,
    parentGroupId: source.parentGroupId,
    position: { ...initialPosition },
    rotation: { ...source.rotation },
    scale: { ...source.scale },
    pivot: { ...initialPivot },
    ...copiedExtras(source, cinematicIdMap),
    mesh: { vertices: [], faces: [] },
  }

  const textures = copyReferencedTextures(
    document,
    source,
    partId,
    collectTextureIds(document),
    atlasTextureIds,
  )

  const copy = copyMesh({
    source,
    mirrorAxis,
    newPart,
    takenVertexIds: collectVertexIds(document),
    takenFaceIds: collectFaceIds(document),
    textureIdBySourceId: textures.idBySourceId,
    atlasTextureIds,
  })
  newPart.mesh = copy.mesh

  const parts = document.parts.flatMap((part) =>
    part.id === source.id ? [part, newPart] : [part],
  )

  let nextDocument: ProjectDocument = {
    ...document,
    parts,
    textures: [...document.textures, ...textures.records],
  }

  if (copy.atlasFacesToAllocate.length > 0) {
    const allocated = allocateUv(
      nextDocument,
      partId,
      copy.atlasFacesToAllocate.map((request) => request.faceId),
    )
    nextDocument = transferAtlasRegions(
      allocated.document,
      document,
      partId,
      copy.atlasFacesToAllocate,
      allocated.allocations,
    )
  }

  // S3 skins: a shape-preserving duplicate rekeys every weight row onto the
  // copy's fresh vertex ids (same world placement, same rest snapshot), so
  // the copy is bound exactly like the source. Mirroring reflects bound
  // geometry and invalidates the rest snapshot, so it is refused instead of
  // silently dropping or misattaching weights.
  const skinRecord = skinRecordFor(document, source.id)
  if (skinRecord !== undefined) {
    if (kind === 'mirror') {
      throw new Error(skinEditBlockReason(document, source.id, 'mirror')!)
    }
    nextDocument = {
      ...nextDocument,
      skins: [
        ...clonePartSkins(nextDocument.skins ?? []),
        duplicateSkinRecordForPart(skinRecord, partId, copy.vertexIdBySourceId),
      ],
    }
  }

  return {
    document: nextDocument,
    partId,
    vertexIdBySourceId: copy.vertexIdBySourceId,
    faceIdBySourceId: copy.faceIdBySourceId,
    textureIdBySourceId: textures.idBySourceId,
  }
}

/**
 * Duplicate one part with fresh ids and independent copies of its owned
 * textures. The copy keeps the source transform, pivot, parent group, corner
 * order and UVs, and is inserted directly after the source in document order.
 */
export function duplicatePart(
  document: ProjectDocument,
  partId: string,
  options: CopyPartOptions = {},
): CopyPartResult {
  const source = requirePart(document, partId)
  requireCopyableMesh(document, source)
  return copyPartStructure(document, source, 'copy', null, options)
}

/**
 * Mirror one part across the named axis plane through its parent origin.
 *
 * The new part shares the source parent group, has the reflected position and
 * pivot, and keeps the source rotation and scale. Reflected parent-space
 * positions are baked into the copy's local mesh, and face loops are reversed
 * together with their UVs so corners keep their pixels and winding stays
 * outward. Owned textures are copied by value so the two parts paint
 * independently.
 */
export function mirrorPart(
  document: ProjectDocument,
  partId: string,
  axis: MirrorAxis,
  options: CopyPartOptions = {},
): CopyPartResult {
  requireAxis(axis)
  const source = requirePart(document, partId)
  requireCopyableMesh(document, source)
  requireMirrorScale(source)
  return copyPartStructure(document, source, 'mirror', axis, options)
}

/** Session-compatible edit for {@link duplicatePart}. */
export function duplicatePartEdit(
  partId: string,
  options: CopyPartOptions = {},
): DocumentEdit {
  return (document) => duplicatePart(document, partId, options).document
}

/** Session-compatible edit for {@link mirrorPart}. */
export function mirrorPartEdit(
  partId: string,
  axis: MirrorAxis,
  options: CopyPartOptions = {},
): DocumentEdit {
  return (document) => mirrorPart(document, partId, axis, options).document
}

/** One group subtree: descendant groups in DFS pre-order, parts in document order. */
export interface GroupSubtree {
  /** The root group first, then every descendant group (DFS pre-order). */
  groups: GroupRecord[]
  /** Every part whose parent group is in the subtree, in document order. */
  parts: PartRecord[]
}

/**
 * Resolve a group and its whole subtree. Throws for an unknown id or a part
 * id, with the same wrong-kind distinction as the single-part copy.
 */
export function collectGroupSubtree(
  document: ProjectDocument,
  groupId: string,
): GroupSubtree {
  const root = document.groups.find((group) => group.id === groupId)
  if (root === undefined) {
    if (document.parts.some((part) => part.id === groupId)) {
      throw new Error(
        `Cannot mirror group "${groupId}": "${groupId}" is a part, not a group`,
      )
    }
    throw new Error(`Cannot mirror unknown group "${groupId}"`)
  }

  const childrenByParent = new Map<string, GroupRecord[]>()
  for (const group of document.groups) {
    if (group.parentGroupId !== null) {
      const bucket = childrenByParent.get(group.parentGroupId) ?? []
      bucket.push(group)
      childrenByParent.set(group.parentGroupId, bucket)
    }
  }
  const groups: GroupSubtree['groups'] = []
  const seen = new Set<string>()
  const visit = (group: GroupRecord): void => {
    if (seen.has(group.id)) {
      return
    }
    seen.add(group.id)
    groups.push(group)
    for (const child of childrenByParent.get(group.id) ?? []) {
      visit(child)
    }
  }
  visit(root)

  const groupIds = new Set(groups.map((group) => group.id))
  const parts = document.parts.filter(
    (part) => part.parentGroupId !== null && groupIds.has(part.parentGroupId),
  )
  return { groups, parts }
}

/**
 * Rotation conjugated by an axis reflection: `R * Rot(q) * R^-1` is the proper
 * rotation whose axis is the reflected axis turned by the negated angle, i.e.
 * quaternion vector part `-R * vec(q)` with `w` unchanged. Sign flips preserve
 * the norm, so a unit rotation stays unit.
 */
function reflectRotation(rotation: Quaternion, axis: MirrorAxis): Quaternion {
  switch (axis) {
    case 'x':
      return { x: rotation.x, y: -rotation.y, z: -rotation.z, w: rotation.w }
    case 'y':
      return { x: -rotation.x, y: rotation.y, z: -rotation.z, w: rotation.w }
    case 'z':
      return { x: -rotation.x, y: -rotation.y, z: rotation.z, w: rotation.w }
  }
}

function requireFiniteNode(node: NodeRecord): void {
  for (const axis of ['x', 'y', 'z'] as const) {
    requireFiniteNumber(node.position[axis], `node "${node.id}" position.${axis}`)
    requireFiniteNumber(node.pivot[axis], `node "${node.id}" pivot.${axis}`)
    requireFiniteNumber(node.scale[axis], `node "${node.id}" scale.${axis}`)
  }
  for (const axis of ['x', 'y', 'z', 'w'] as const) {
    requireFiniteNumber(node.rotation[axis], `node "${node.id}" rotation.${axis}`)
  }
}

/** Options for {@link mirrorGroup}: exact remaps for every source node id. */
export interface MirrorGroupOptions {
  /** New stable id for the root group and every descendant group/part. */
  idBySourceId: ReadonlyMap<string, string>
  /** New display name per source node id. Defaults to `${source name} mirror`. */
  nameBySourceId?: ReadonlyMap<string, string>
}

/** Result of {@link mirrorGroup}. */
export interface MirrorGroupResult {
  /** Document with the mirrored hierarchy added after the source root. */
  document: ProjectDocument
  /** Source group ids (root first) mapped to their mirrored ids. */
  groupIdBySourceId: ReadonlyMap<string, string>
  /** Source part ids mapped to their mirrored ids. */
  partIdBySourceId: ReadonlyMap<string, string>
  /** Source vertex ids mapped to fresh ids, aggregated across copied parts. */
  vertexIdBySourceId: ReadonlyMap<string, string>
  /** Source face ids mapped to fresh ids, aggregated across copied parts. */
  faceIdBySourceId: ReadonlyMap<string, string>
}

/**
 * Mirror a whole group subtree across the named axis plane through the origin
 * of the source root group's parent space, as an editable mirrored hierarchy
 * parented under the same parent as the source root. See the module header
 * for the reflection derivation. Every copied part gets fresh
 * part/vertex/face/texture ids and its own atlas regions (paint-independent,
 * exactly like {@link mirrorPart}); copied parts start without animation
 * tracks (the source tracks are never read here — callers that must reject
 * keyed subtrees or Shared Rig membership do so before calling). All remap
 * ids are validated before any record is built, and the input document is
 * never mutated, so a failure leaves the committed snapshot alone.
 */
function remapGroupSubtree(
  document: ProjectDocument,
  groupId: string,
  axis: MirrorAxis | null,
  options: MirrorGroupOptions,
  nameSuffix: string,
  rootOffset: Vec3 | undefined,
): MirrorGroupResult {
  const label = axis === null ? 'copy' : 'mirror'
  const subtree = collectGroupSubtree(document, groupId)
  const sourceNodes: NodeRecord[] = [...subtree.groups, ...subtree.parts]

  const takenNodeIds = collectNodeIds(document)
  const generatedIds = new Set<string>()
  for (const node of sourceNodes) {
    const newId = options.idBySourceId.get(node.id)
    if (newId === undefined) {
      throw new Error(
        `Cannot ${label} group "${groupId}": missing new id for node "${node.id}"`,
      )
    }
    requireNonEmpty(newId, 'mirrored node id')
    if (takenNodeIds.has(newId)) {
      throw new Error(
        `Cannot ${label} group "${groupId}": id "${newId}" already exists`,
      )
    }
    if (generatedIds.has(newId)) {
      throw new Error(
        `Cannot ${label} group "${groupId}": duplicate generated id "${newId}"`,
      )
    }
    generatedIds.add(newId)
    requireFiniteNode(node)
  }
  for (const part of subtree.parts) {
    requireCopyableMesh(document, part)
    if (axis !== null) {
      requireMirrorScale(part)
    }
  }

  // S3 skins: a shape-preserving group duplicate rekeys each skinned part's
  // rows (below, per part). A mirror reflects bound geometry, and a root
  // offset shifts the copy's world rest placement — both invalidate the
  // meshToRigAtBind snapshot, so both are refused atomically.
  const subtreeSkinned = subtree.parts
    .filter((part) => skinRecordFor(document, part.id) !== undefined)
  if (subtreeSkinned.length > 0) {
    if (axis !== null) {
      throw new Error(skinEditBlockReason(document, subtreeSkinned[0].id, 'mirror')!)
    }
    if (rootOffset !== undefined && (rootOffset.x !== 0 || rootOffset.y !== 0 || rootOffset.z !== 0)) {
      throw new Error(
        `duplicating group "${groupId}" with a root offset would shift the rest placement of bound part "${subtreeSkinned[0].id}"; ` +
        'offset duplicates of skinned parts need an explicit rebind',
      )
    }
  }

  const nameFor = (node: NodeRecord): string => {
    const supplied = options.nameBySourceId?.get(node.id)
    if (supplied !== undefined) {
      requireNonEmpty(supplied, 'mirrored node name')
      return supplied
    }
    return `${node.name} ${nameSuffix}`
  }
  const remappedId = (sourceId: string): string =>
    options.idBySourceId.get(sourceId)!

  // A1: internal references between copied subtree nodes follow the
  // clones; references to nodes outside the subtree are absent from this
  // map and stay verbatim.
  const cinematicIdMap: Record<string, string> = {}
  for (const [sourceId, newId] of options.idBySourceId) {
    cinematicIdMap[sourceId] = newId
  }

  const mirroredGroups = subtree.groups.map((source) => {
    const basePosition =
      axis === null ? { ...source.position } : reflectVec3(source.position, axis)
    const position =
      source.id === groupId && rootOffset !== undefined
        ? {
            x: basePosition.x + rootOffset.x,
            y: basePosition.y + rootOffset.y,
            z: basePosition.z + rootOffset.z,
          }
        : basePosition
    return {
      id: remappedId(source.id),
      name: nameFor(source),
      parentGroupId:
        source.id === groupId
          ? source.parentGroupId
          : remappedId(source.parentGroupId!),
      position,
      rotation:
        axis === null
          ? { ...source.rotation }
          : reflectRotation(source.rotation, axis),
      scale: { ...source.scale },
      pivot:
        axis === null ? { ...source.pivot } : reflectVec3(source.pivot, axis),
      ...copiedExtras(source, cinematicIdMap),
    }
  })

  const atlasTextureIds = new Set(
    document.textures
      .filter(
        (texture) =>
          !isImportedTexture(texture) && isProjectAtlasTexture(texture),
      )
      .map((texture) => texture.id),
  )

  let working: ProjectDocument = {
    ...document,
    groups: document.groups.flatMap((group) =>
      group.id === groupId
        ? [group, ...mirroredGroups]
        : [group],
    ),
  }

  const vertexIdBySourceId = new Map<string, string>()
  const faceIdBySourceId = new Map<string, string>()
  const partIdBySourceId = new Map<string, string>()

  for (const source of subtree.parts) {
    const newPartId = remappedId(source.id)
    partIdBySourceId.set(source.id, newPartId)
    // The conjugated transform makes copyMesh's parent-space reflection
    // reduce to the local reflection R * v: with M' = R * M * R^-1,
    // M'^-1 * (R * M * v) = R * v. Face loops and UVs reverse inside
    // copyMesh exactly as for a single-part mirror.
    const newPart: PartRecord = {
      id: newPartId,
      name: nameFor(source),
      parentGroupId:
        source.parentGroupId === null
          ? null
          : remappedId(source.parentGroupId),
      position:
        axis === null ? { ...source.position } : reflectVec3(source.position, axis),
      rotation:
        axis === null
          ? { ...source.rotation }
          : reflectRotation(source.rotation, axis),
      scale: { ...source.scale },
      pivot:
        axis === null ? { ...source.pivot } : reflectVec3(source.pivot, axis),
      ...copiedExtras(source, cinematicIdMap),
      mesh: { vertices: [], faces: [] },
    }

    const textures = copyReferencedTextures(
      working,
      source,
      newPartId,
      collectTextureIds(working),
      atlasTextureIds,
    )
    const copy = copyMesh({
      source,
      mirrorAxis: axis,
      newPart,
      takenVertexIds: collectVertexIds(working),
      takenFaceIds: collectFaceIds(working),
      textureIdBySourceId: textures.idBySourceId,
      atlasTextureIds,
    })
    newPart.mesh = copy.mesh
    for (const [src, dst] of copy.vertexIdBySourceId) {
      vertexIdBySourceId.set(src, dst)
    }
    for (const [src, dst] of copy.faceIdBySourceId) {
      faceIdBySourceId.set(src, dst)
    }

    working = {
      ...working,
      parts: working.parts.flatMap((part) =>
        part.id === source.id ? [part, newPart] : [part],
      ),
      textures: [...working.textures, ...textures.records],
    }
    const sourceSkin = skinRecordFor(document, source.id)
    if (sourceSkin !== undefined) {
      working = {
        ...working,
        skins: [
          ...clonePartSkins(working.skins ?? []),
          duplicateSkinRecordForPart(sourceSkin, newPartId, copy.vertexIdBySourceId),
        ],
      }
    }

    if (copy.atlasFacesToAllocate.length > 0) {
      const allocated = allocateUv(
        working,
        newPartId,
        copy.atlasFacesToAllocate.map((request) => request.faceId),
      )
      working = transferAtlasRegions(
        allocated.document,
        working,
        newPartId,
        copy.atlasFacesToAllocate,
        allocated.allocations,
      )
    }
  }

  return {
    document: working,
    groupIdBySourceId: new Map(
      subtree.groups.map((group) => [group.id, remappedId(group.id)] as const),
    ),
    partIdBySourceId,
    vertexIdBySourceId,
    faceIdBySourceId,
  }
}

/**
 * Mirror a whole group subtree. Thin wrapper over the shared hierarchy
 * remap ({@link remapGroupSubtree}) with reflection across `axis`.
 */
export function mirrorGroup(
  document: ProjectDocument,
  groupId: string,
  axis: MirrorAxis,
  options: MirrorGroupOptions,
): MirrorGroupResult {
  requireAxis(axis)
  return remapGroupSubtree(document, groupId, axis, options, 'mirror', undefined)
}

/** Options for {@link duplicateGroup}. */
export interface DuplicateGroupOptions extends MirrorGroupOptions {
  /**
   * Parent-space offset added to the copy root's position only; every
   * descendant keeps its source parent-local transform verbatim.
   */
  rootOffset?: Vec3
}

/** Result of {@link duplicateGroup} (same shape as {@link MirrorGroupResult}). */
export type DuplicateGroupResult = MirrorGroupResult

/**
 * Duplicate a whole group subtree as an editable static copy: the same
 * hierarchy remap as {@link mirrorGroup} without reflection. Every copied
 * node keeps its source parent-local position, rotation, scale and pivot
 * verbatim (the copy root additionally takes `options.rootOffset` when
 * supplied), is parented under the remapped parent (the copy root under the
 * source root's parent, so world placement is preserved), and every part
 * gets fresh ids and independent paint exactly like {@link duplicatePart}.
 * Copied parts start without animation tracks; callers that must reject
 * keyed subtrees or Shared Rig membership do so before calling.
 */
export function duplicateGroup(
  document: ProjectDocument,
  groupId: string,
  options: DuplicateGroupOptions,
): DuplicateGroupResult {
  return remapGroupSubtree(
    document,
    groupId,
    null,
    options,
    'copy',
    options.rootOffset,
  )
}

/** Session-compatible edit for {@link duplicateGroup}. */
export function duplicateGroupEdit(
  groupId: string,
  options: DuplicateGroupOptions,
): DocumentEdit {
  return (document) => duplicateGroup(document, groupId, options).document
}

/** Session-compatible edit for {@link mirrorGroup}. */
export function mirrorGroupEdit(
  groupId: string,
  axis: MirrorAxis,
  options: MirrorGroupOptions,
): DocumentEdit {
  return (document) => mirrorGroup(document, groupId, axis, options).document
}

/**
 * X9 trial: guarded duplicate-along-axis and mirrored-counterpart entry
 * points built on {@link duplicatePart}/{@link duplicateGroup} and
 * {@link mirrorPart}/{@link mirrorGroup}. Unlike the raw copy primitives
 * above (which silently start copies without animation tracks), these
 * reject rigged/keyed sources outright, matching the scripting layer's
 * `linear-array`/`mirror-group` policy: mirrored or repeated animation
 * is unsupported and must never be silently dropped.
 */

/**
 * Hard cap on duplicate-along-axis roots: total roots incl. source (max 64).
 * This bounds roots only — a group source expands per copy, so the expanded
 * node count is separately capped by {@link MAX_DUPLICATE_ALONG_AXIS_EXPANDED_NODES}.
 */
export const MAX_DUPLICATE_ALONG_AXIS_TOTAL = 64

/** Cap on expanded new nodes (subtree nodes × copies) for one row/mirror. */
export const MAX_DUPLICATE_ALONG_AXIS_EXPANDED_NODES = 4096

export interface DuplicateAlongAxisOptions {
  axis: MirrorAxis
  /** Signed parent-space spacing per step; negative extends the other way. */
  spacing: number
  /** Total nodes in the row including the source at step 0. Integer 1..64. */
  count: number
  /** Optional id base; defaults per source kind (see implementation). */
  idPrefix?: string
  /** Host lock set (session view state); any locked subtree node rejects. */
  lockedNodeIds?: ReadonlySet<string>
}

export interface DuplicateAlongAxisResult {
  document: ProjectDocument
  /** New root ids for steps 1..count-1, in row order. */
  copiedRootIds: string[]
}

export interface MirrorCounterpartOptions {
  idPrefix?: string
  lockedNodeIds?: ReadonlySet<string>
}

export interface MirrorCounterpartResult {
  document: ProjectDocument
  /** Id of the mirrored part (part source) or root group (group source). */
  nodeId: string
  partIdBySourceId: ReadonlyMap<string, string>
  groupIdBySourceId: ReadonlyMap<string, string>
}

/** Ancestor group ids of a part/group source, nearest first. */
function ancestorGroupIdsOf(
  document: ProjectDocument,
  nodeId: string,
): string[] {
  const part = document.parts.find((candidate) => candidate.id === nodeId)
  const group = document.groups.find((candidate) => candidate.id === nodeId)
  let parentId: string | null =
    part !== undefined ? part.parentGroupId : (group?.parentGroupId ?? null)
  const ancestors: string[] = []
  const seen = new Set<string>()
  while (parentId !== null && !seen.has(parentId)) {
    seen.add(parentId)
    ancestors.push(parentId)
    parentId =
      document.groups.find((candidate) => candidate.id === parentId)
        ?.parentGroupId ?? null
  }
  return ancestors
}

/**
 * Expanded size of a duplicate-along-axis row: subtree size × copies.
 * Pure preview math shared by the editor cap and the UI readout.
 */
export function duplicateAlongAxisExpansion(
  document: ProjectDocument,
  nodeId: string,
  count: number,
): {
  sourceNodes: number
  sourceFaces: number
  newRoots: number
  newNodes: number
  newFaces: number
} {
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(
      `Cannot duplicate along axis: count must be a positive integer, got ${count}`,
    )
  }
  const part = document.parts.find((candidate) => candidate.id === nodeId)
  let sourceNodes: number
  let sourceFaces: number
  if (part !== undefined) {
    sourceNodes = 1
    sourceFaces = part.mesh.faces.length
  } else {
    const subtree = collectGroupSubtree(document, nodeId)
    sourceNodes = subtree.groups.length + subtree.parts.length
    sourceFaces = subtree.parts.reduce(
      (total, candidate) => total + candidate.mesh.faces.length,
      0,
    )
  }
  const copies = count - 1
  return {
    sourceNodes,
    sourceFaces,
    newRoots: copies,
    newNodes: copies * sourceNodes,
    newFaces: copies * sourceFaces,
  }
}

function subtreeNodeIdsOf(
  document: ProjectDocument,
  nodeId: string,
): { nodeIds: Set<string>; partIds: Set<string> } {
  if (document.parts.some((part) => part.id === nodeId)) {
    return { nodeIds: new Set([nodeId]), partIds: new Set([nodeId]) }
  }
  const subtree = collectGroupSubtree(document, nodeId)
  return {
    nodeIds: new Set([
      ...subtree.groups.map((group) => group.id),
      ...subtree.parts.map((part) => part.id),
    ]),
    partIds: new Set(subtree.parts.map((part) => part.id)),
  }
}

/**
 * Reject keyed, Shared Rig member, or (when a lock set is supplied) locked
 * subtrees. Runs before any copy is built, so a refusal never mutates.
 */
function requireCopyableSubtree(
  document: ProjectDocument,
  nodeId: string,
  operation: string,
  lockedNodeIds: ReadonlySet<string> | undefined,
): { nodeIds: Set<string>; partIds: Set<string> } {
  const subtree = subtreeNodeIdsOf(document, nodeId)
  const ancestors = ancestorGroupIdsOf(document, nodeId)
  const ancestorSet = new Set(ancestors)
  if (lockedNodeIds !== undefined) {
    for (const id of ancestors) {
      if (lockedNodeIds.has(id)) {
        throw new Error(
          `Cannot ${operation} "${nodeId}": ancestor group "${id}" is locked`,
        )
      }
    }
    for (const id of subtree.nodeIds) {
      if (lockedNodeIds.has(id)) {
        throw new Error(
          `Cannot ${operation} "${nodeId}": node "${id}" is locked`,
        )
      }
    }
  }
  for (const clip of document.clips ?? []) {
    for (const track of clip.tracks) {
      if (track.keys.length > 0 && subtree.nodeIds.has(track.nodeId)) {
        throw new Error(
          `Cannot ${operation} "${nodeId}": "${track.nodeId}" has authored keys in clip "${clip.id}"; ${operation} does not copy animation (rig copying is unsupported)`,
        )
      }
    }
  }
  const rig = document.sharedRig
  if (rig !== undefined) {
    const scoped = new Set([...subtree.nodeIds, ...ancestorSet])
    if (ancestorSet.has(rig.rootGroupId)) {
      throw new Error(
        `Cannot ${operation} "${nodeId}": ancestor group "${rig.rootGroupId}" is the Shared Rig root of "${rig.exportNamespace}"; ${operation} does not copy Shared Rig membership`,
      )
    }
    if (subtree.nodeIds.has(rig.rootGroupId)) {
      throw new Error(
        `Cannot ${operation} "${nodeId}": "${rig.rootGroupId}" is the Shared Rig root of "${rig.exportNamespace}"; ${operation} does not copy Shared Rig membership`,
      )
    }
    for (const control of rig.controls) {
      if (scoped.has(control.groupId)) {
        const where = ancestorSet.has(control.groupId) ? 'ancestor group' : 'group'
        throw new Error(
          `Cannot ${operation} "${nodeId}": ${where} "${control.groupId}" is a Shared Rig control ("${control.bindingName}") of "${rig.exportNamespace}"; ${operation} does not copy Shared Rig membership`,
        )
      }
    }
  }
  return subtree
}

function offsetPartAlongAxis(
  document: ProjectDocument,
  partId: string,
  axis: MirrorAxis,
  delta: number,
): ProjectDocument {
  return {
    ...document,
    parts: document.parts.map((part) =>
      part.id === partId
        ? { ...part, position: { ...part.position, [axis]: part.position[axis] + delta } }
        : part,
    ),
  }
}

/**
 * Duplicate a part or group along one parent-space axis: step k sits at
 * source + k*spacing along `axis` (negative spacing extends opposite).
 * `count` includes the source, so `count: 1` is a validated no-op.
 * The whole row is one pure document transform, so applying it through
 * the session is exactly one undo step. Copies get independent ids and
 * paint via the underlying copy primitives (owned/imported texture
 * pages copied by value; shared atlas faces get fresh slots on the
 * shared page — slots independent, page still shared).
 */
export function duplicateAlongAxis(
  document: ProjectDocument,
  nodeId: string,
  options: DuplicateAlongAxisOptions,
): DuplicateAlongAxisResult {
  requireAxis(options.axis)
  if (!Number.isInteger(options.count) || options.count < 1 || options.count > MAX_DUPLICATE_ALONG_AXIS_TOTAL) {
    throw new Error(
      `Cannot duplicate along axis: count must be an integer between 1 and ${MAX_DUPLICATE_ALONG_AXIS_TOTAL} (including the source), got ${options.count}`,
    )
  }
  if (!Number.isFinite(options.spacing) || options.spacing === 0) {
    throw new Error(
      `Cannot duplicate along axis: spacing must be a finite non-zero number, got ${options.spacing}`,
    )
  }
  const subtree = requireCopyableSubtree(
    document,
    nodeId,
    'duplicate along axis',
    options.lockedNodeIds,
  )
  if (options.count === 1) {
    return { document, copiedRootIds: [] }
  }

  // Offset copies would carry a stale meshToRigAtBind snapshot (rekeyed
  // rows, wrong rest placement); refuse skinned subtrees atomically.
  for (const partId of subtree.partIds) {
    const skinReason = skinEditBlockReason(document, partId, 'duplicate')
    if (skinReason !== null) {
      throw new Error(
        `Cannot duplicate along axis "${nodeId}": ${skinReason}; ` +
        'offset copies would place bound geometry at a different rest placement than its meshToRigAtBind snapshot — duplicate at the same placement or unbind first',
      )
    }
  }

  // Finite preflight: every stepped root position must be finite before
  // anything is built, so this pure function never returns/throws midway
  // through assembling an invalid document.
  const sourceRoot =
    document.parts.find((candidate) => candidate.id === nodeId) ??
    document.groups.find((candidate) => candidate.id === nodeId)
  const sourceAxisPosition = sourceRoot?.position[options.axis] ?? 0
  for (let step = 1; step < options.count; step += 1) {
    const stepped = sourceAxisPosition + step * options.spacing
    if (!Number.isFinite(stepped)) {
      throw new Error(
        `Cannot duplicate along axis: stepped position for step ${step} is not finite (spacing ${options.spacing} is too large)`,
      )
    }
  }

  const expansion = duplicateAlongAxisExpansion(document, nodeId, options.count)
  if (expansion.newNodes > MAX_DUPLICATE_ALONG_AXIS_EXPANDED_NODES) {
    throw new Error(
      `Cannot duplicate along axis: ${options.count} total roots would create ${expansion.newNodes} new nodes (${expansion.sourceNodes} source nodes × ${expansion.newRoots} copies), exceeding the cap of ${MAX_DUPLICATE_ALONG_AXIS_EXPANDED_NODES} expanded nodes`,
    )
  }

  const taken = collectNodeIds(document)
  let working = document
  const copiedRootIds: string[] = []

  if (subtree.partIds.has(nodeId) && !document.groups.some((g) => g.id === nodeId)) {
    const source = requirePart(document, nodeId)
    for (let step = 1; step < options.count; step += 1) {
      const base = options.idPrefix !== undefined
        ? `${options.idPrefix}-${step}`
        : `${nodeId}-along-${options.axis}-${step}`
      const id = claimId(base, taken)
      const result = duplicatePart(working, nodeId, {
        id,
        name: `${source.name} along ${options.axis} ${step}`,
      })
      working = offsetPartAlongAxis(
        result.document,
        id,
        options.axis,
        step * options.spacing,
      )
      copiedRootIds.push(id)
    }
    return { document: working, copiedRootIds }
  }

  const subtreeGroups = collectGroupSubtree(document, nodeId)
  const sourceNodes = [...subtreeGroups.groups, ...subtreeGroups.parts]
  for (let step = 1; step < options.count; step += 1) {
    const prefix = options.idPrefix !== undefined
      ? `${options.idPrefix}-${step}`
      : `${nodeId}-along-${options.axis}-${step}`
    // Claim the root id first so a collision degrades deterministically
    // instead of failing mid-row; descendant ids derive from it.
    const rootId = claimId(prefix, taken)
    const idBySourceId = new Map<string, string>([[nodeId, rootId]])
    for (const node of sourceNodes) {
      if (node.id !== nodeId) {
        // Every generated descendant id goes through claimId against the
        // taken set, so a pre-existing `<root>-<descendant>` node degrades
        // deterministically to a `-2` suffix instead of throwing mid-row.
        idBySourceId.set(node.id, claimId(`${rootId}-${node.id}`, taken))
      }
    }
    const rootOffset: Vec3 = { x: 0, y: 0, z: 0 }
    rootOffset[options.axis] = step * options.spacing
    const result = duplicateGroup(working, nodeId, { idBySourceId, rootOffset })
    working = result.document
    copiedRootIds.push(rootId)
  }
  return { document: working, copiedRootIds }
}

/** Session-compatible edit for {@link duplicateAlongAxis} (one undo step). */
export function duplicateAlongAxisEdit(
  nodeId: string,
  options: DuplicateAlongAxisOptions,
): DocumentEdit {
  return (document) => duplicateAlongAxis(document, nodeId, options).document
}

/**
 * Create the mirrored counterpart of a part or group across the `axis`
 * plane through the source's parent origin, via the existing
 * {@link mirrorPart}/{@link mirrorGroup} reflection semantics (proper
 * conjugated rotations, reversed face loops — outward winding kept).
 * Names keep the existing convention (`<name> mirror`); left/right
 * wording in source names is preserved verbatim. Rejects keyed /
 * Shared Rig / locked subtrees like {@link duplicateAlongAxis}.
 */
export function mirrorCounterpart(
  document: ProjectDocument,
  nodeId: string,
  axis: MirrorAxis,
  options: MirrorCounterpartOptions = {},
): MirrorCounterpartResult {
  requireAxis(axis)
  const subtree = requireCopyableSubtree(document, nodeId, 'mirror counterpart', options.lockedNodeIds)
  if (subtree.nodeIds.size > MAX_DUPLICATE_ALONG_AXIS_EXPANDED_NODES) {
    throw new Error(
      `Cannot mirror counterpart: mirroring "${nodeId}" would create ${subtree.nodeIds.size} new nodes, exceeding the cap of ${MAX_DUPLICATE_ALONG_AXIS_EXPANDED_NODES} expanded nodes`,
    )
  }
  const taken = collectNodeIds(document)

  if (document.parts.some((part) => part.id === nodeId)) {
    const base = options.idPrefix !== undefined
      ? options.idPrefix
      : `${nodeId}-mirror-${axis}`
    const id = claimId(base, taken)
    const result = mirrorPart(document, nodeId, axis, { id })
    return {
      document: result.document,
      nodeId: id,
      partIdBySourceId: new Map([[nodeId, id]]),
      groupIdBySourceId: new Map(),
    }
  }

  const groupSubtree = collectGroupSubtree(document, nodeId)
  const prefix = claimId(
    options.idPrefix !== undefined
      ? options.idPrefix
      : `${nodeId}-mirror-${axis}`,
    taken,
  )
  const idBySourceId = new Map<string, string>()
  for (const node of [...groupSubtree.groups, ...groupSubtree.parts]) {
    idBySourceId.set(
      node.id,
      node.id === nodeId ? prefix : claimId(`${prefix}-${node.id}`, taken),
    )
  }
  const result = mirrorGroup(document, nodeId, axis, { idBySourceId })
  return {
    document: result.document,
    nodeId: prefix,
    partIdBySourceId: result.partIdBySourceId,
    groupIdBySourceId: result.groupIdBySourceId,
  }
}

/** Session-compatible edit for {@link mirrorCounterpart} (one undo step). */
export function mirrorCounterpartEdit(
  nodeId: string,
  axis: MirrorAxis,
  options: MirrorCounterpartOptions = {},
): DocumentEdit {
  return (document) => mirrorCounterpart(document, nodeId, axis, options).document
}
