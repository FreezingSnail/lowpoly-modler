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
 * All requests are validated before a replacement document is assembled, so
 * an unknown node, a group, a bad axis, an id collision or a malformed mesh
 * throws without mutating the committed snapshot.
 */

import type {
  Face,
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
import type { DocumentEdit } from './session'
import {
  allocateUv,
  isProjectAtlasTexture,
  PaintAllocationError,
  PAINT_SLOT_SIZE,
  paintSlotLocation,
  type PaintRegionAllocation,
} from '../paint/allocateUv'

/** Axis plane used by a mirror; the plane always passes through parent zero. */
export type MirrorAxis = 'x' | 'y' | 'z'

export interface CopyPartOptions {
  /** Explicit new part id. Defaults to a claimed `<source-id>-copy`/`-mirror`. */
  id?: string
  /** Display name. Defaults to the source name plus ` copy` or ` mirror`. */
  name?: string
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
    throw new Error(`Cannot mirror part: axis must be one of x, y, z`)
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
    return pixels === undefined ? texture : { ...texture, pixels }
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

  const initialPivot = mirrorAxis === null
    ? source.pivot
    : reflectVec3(source.pivot, mirrorAxis)
  const initialPosition = mirrorAxis === null
    ? source.position
    : reflectVec3(source.position, mirrorAxis)

  const newPart: PartRecord = {
    id: partId,
    name,
    parentGroupId: source.parentGroupId,
    position: { ...initialPosition },
    rotation: { ...source.rotation },
    scale: { ...source.scale },
    pivot: { ...initialPivot },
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
