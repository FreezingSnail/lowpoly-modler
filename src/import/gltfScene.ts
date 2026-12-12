/**
 * Convert a loaded glTF scene into editable document nodes and appearance
 * descriptors.
 *
 * This module is the boundary between `GLTFLoader` objects and the plain
 * project document. It never mutates the editor session: a failed conversion
 * returns errors, and a successful one returns fresh groups, parts, and
 * per-face appearance inputs for the material importer.
 *
 * Node transforms are copied in place, keeping nested placement, signed scale,
 * metre units, and the glTF/Three.js right-handed axes. Each glTF mesh instance
 * becomes an independent part with a fresh id set. A mesh with several
 * material primitives becomes one part whose faces retain the primitive
 * boundary, source material index, and per-corner upper-left UVs.
 *
 * Indexed topology is retained exactly. Non-indexed triangle soup is welded
 * only across an edge shared by exactly two triangles inside one primitive;
 * ambiguous or boundary edges stay separate. Degenerate triangles are dropped
 * and reported, so conversion never produces a face with repeated corners.
 */

import type {
  AnimationClip,
  Group,
  Material,
  Mesh,
  Object3D,
  Texture,
} from 'three'
import {
  cloneJsonRecord,
  createGroup,
  createPart,
  validateExtrasRecord,
  type GroupRecord,
  type JsonRecord,
  type PartRecord,
  type Quaternion,
  type Rgba,
  type Uv,
  type Vec3,
} from '../editor/document'
import type {
  GltfImportIssue,
  GltfImportWarning,
  GltfImportWarningCode,
  GltfSceneAssociation,
  GltfSourceImageMetadata,
  GltfSourceMaterialMetadata,
  GltfSourceMetadata,
} from './gltfImport'

/** Neutral solid colour until the material importer assigns source colours. */
const IMPORTED_BASE_COLOR: Rgba = [200, 200, 200, 255]

/** Squared cross-product length below which a triangle counts as degenerate. */
const DEGENERATE_CROSS_SQUARED = 1e-24

export interface GltfSceneSource {
  scene: Group
  scenes?: readonly Group[]
  animations?: readonly AnimationClip[]
  metadata: GltfSourceMetadata
  warnings?: readonly GltfImportWarning[]
  associations?: ReadonlyMap<object, GltfSceneAssociation>
}

export interface GltfFaceAppearance {
  faceId: string
  partId: string
  /** Index into `metadata.materials`, or null when the primitive has none. */
  sourceMaterialIndex: number | null
  sourceMaterial: GltfSourceMaterialMetadata | null
  sourceImage: GltfSourceImageMetadata | null
  /** Primitive order inside the source mesh, starting at zero. */
  sourcePrimitiveIndex: number
  /** Loaded material, for a later material importer. */
  material: Material | null
  /** Base-colour texture, when the loaded material has one. */
  texture: Texture | null
  /** One upper-left image-space UV per triangle corner, or null. */
  uvs: readonly [Uv, Uv, Uv] | null
}

export interface GltfSceneConversionStats {
  /** Source transform nodes and mesh nodes converted, excluding the root. */
  nodeCount: number
  groupCount: number
  partCount: number
  vertexCount: number
  faceCount: number
  discardedDegenerateTriangles: number
  ambiguousNonIndexedEdges: number
}

export interface ConvertedGltfScene {
  /** Fresh group that contains every imported node. */
  rootGroupId: string
  groups: readonly GroupRecord[]
  parts: readonly PartRecord[]
  /** Validated glTF `asset.extras` source contract, when present (B3). */
  assetExtras?: JsonRecord
  appearances: readonly GltfFaceAppearance[]
  warnings: readonly GltfImportWarning[]
  stats: GltfSceneConversionStats
}

export interface GltfSceneConversionOptions {
  /**
   * Prefix for every generated id. Use a fresh value for each import so mesh
   * instances and nodes cannot collide with the open project or one another.
   */
  idPrefix: string
  /** Override the import root display name. */
  rootName?: string
}

export interface GltfSceneConversionSuccess {
  ok: true
  scene: ConvertedGltfScene
}

export interface GltfSceneConversionFailure {
  ok: false
  errors: GltfImportIssue[]
}

export type GltfSceneConversionResult =
  | GltfSceneConversionSuccess
  | GltfSceneConversionFailure

interface TriangleTemplate {
  vertices: [number, number, number]
  uvs: [Uv, Uv, Uv] | null
}

interface PrimitiveTemplate {
  positions: Vec3[]
  triangles: TriangleTemplate[]
  discardedDegenerates: number
  ambiguousEdges: number
}

interface ConversionContext {
  metadata: GltfSourceMetadata
  associations: ReadonlyMap<object, GltfSceneAssociation>
  errors: GltfImportIssue[]
  warnings: GltfImportWarning[]
  groups: GroupRecord[]
  parts: PartRecord[]
  appearances: GltfFaceAppearance[]
  stats: GltfSceneConversionStats
  nextNode: number
  nextPart: number
  idPrefix: string
}

interface EdgeOccurrence {
  cornerA: number
  cornerB: number
  positionA: number
  positionB: number
}

/** Shared reading surface for BufferAttribute and InterleavedBufferAttribute. */
interface ReadableAttribute {
  readonly name: string
  readonly count: number
  getX(index: number): number
  getY(index: number): number
  getZ(index: number): number
}

class InvalidGeometryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidGeometryError'
  }
}

const isMeshObject = (object: Object3D): object is Mesh =>
  (object as Mesh).isMesh === true

const isGroupObject = (object: Object3D): object is Group =>
  (object as Group).isGroup === true

const isSkinnedMesh = (object: Object3D): boolean =>
  (object as { isSkinnedMesh?: boolean }).isSkinnedMesh === true

const isInstancedMesh = (object: Object3D): boolean =>
  (object as { isInstancedMesh?: boolean }).isInstancedMesh === true

const isLineObject = (object: Object3D): boolean =>
  (object as { isLine?: boolean }).isLine === true ||
  (object as { isLineSegments?: boolean }).isLineSegments === true

const isPointsObject = (object: Object3D): boolean =>
  (object as { isPoints?: boolean }).isPoints === true

const isSpriteObject = (object: Object3D): boolean =>
  (object as { isSprite?: boolean }).isSprite === true

const isCameraObject = (object: Object3D): boolean =>
  (object as { isCamera?: boolean }).isCamera === true

const isLightObject = (object: Object3D): boolean =>
  (object as { isLight?: boolean }).isLight === true

function toVec3(value: { x: number; y: number; z: number }): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function toQuaternion(value: {
  x: number
  y: number
  z: number
  w: number
}): Quaternion {
  return { x: value.x, y: value.y, z: value.z, w: value.w }
}

function transformOf(object: Object3D) {
  return {
    position: toVec3(object.position),
    rotation: toQuaternion(object.quaternion),
    scale: toVec3(object.scale),
    pivot: { x: 0, y: 0, z: 0 },
  }
}

function displayName(name: string, fallback: string): string {
  const trimmed = name.trim()
  return trimmed.length > 0 ? trimmed : fallback
}

function fileStem(fileName: string): string {
  const trimmed = fileName.trim()
  if (trimmed.length === 0) {
    return 'Imported model'
  }
  return trimmed.replace(/\.[^./\\]+$/, '') || 'Imported model'
}

function issue(
  code: GltfImportIssue['code'],
  message: string,
  path?: string,
): GltfImportIssue {
  return path === undefined ? { code, message } : { code, message, path }
}

function addWarning(
  context: ConversionContext,
  code: GltfImportWarningCode,
  message: string,
  path?: string,
): void {
  const duplicate = context.warnings.some(
    (warning) =>
      warning.code === code &&
      warning.message === message &&
      warning.path === path,
  )
  if (!duplicate) {
    context.warnings.push(
      path === undefined ? { code, message } : { code, message, path },
    )
  }
}

function addWarningOnce(
  context: ConversionContext,
  code: GltfImportWarningCode,
  message: string,
  path?: string,
): void {
  if (context.warnings.some((warning) => warning.code === code)) {
    return
  }
  addWarning(context, code, message, path)
}

function nodePath(
  context: ConversionContext,
  object: Object3D,
): string | undefined {
  const association = context.associations.get(object)
  return association?.nodes === undefined
    ? undefined
    : `nodes[${association.nodes}]`
}

function isPrimitiveChild(
  child: Object3D,
  associations: ReadonlyMap<object, GltfSceneAssociation>,
): child is Mesh {
  if (!isMeshObject(child)) {
    return false
  }
  const association = associations.get(child)
  if (association === undefined) {
    return true
  }
  return (
    association.meshes !== undefined && association.nodes === undefined
  )
}

function isMeshContainer(
  object: Object3D,
  associations: ReadonlyMap<object, GltfSceneAssociation>,
): object is Group {
  if (!isGroupObject(object)) {
    return false
  }
  return associations.get(object)?.meshes !== undefined
}

function meshPrimitivesOf(
  object: Object3D,
  associations: ReadonlyMap<object, GltfSceneAssociation>,
): Mesh[] | null {
  if (isMeshObject(object)) {
    return [object]
  }
  if (!isMeshContainer(object, associations)) {
    return null
  }
  const primitives = object.children.filter((child) =>
    isPrimitiveChild(child, associations),
  )
  return primitives.length > 0 ? primitives : null
}

function attributeValue(
  attribute: ReadableAttribute,
  index: number,
  component: 0 | 1 | 2,
): number {
  if (!Number.isInteger(index) || index < 0 || index >= attribute.count) {
    throw new InvalidGeometryError(
      `Vertex attribute "${attribute.name || 'unnamed'}" has no entry ${index}.`,
    )
  }
  return component === 0
    ? attribute.getX(index)
    : component === 1
      ? attribute.getY(index)
      : attribute.getZ(index)
}

function readPosition(
  attribute: ReadableAttribute,
  index: number,
): Vec3 {
  const position = {
    x: attributeValue(attribute, index, 0),
    y: attributeValue(attribute, index, 1),
    z: attributeValue(attribute, index, 2),
  }
  if (
    !Number.isFinite(position.x) ||
    !Number.isFinite(position.y) ||
    !Number.isFinite(position.z)
  ) {
    throw new InvalidGeometryError(
      `Vertex ${index} has a non-finite position.`,
    )
  }
  return position
}

function readUv(
  attribute: ReadableAttribute,
  index: number,
): Uv {
  const uv = {
    u: attributeValue(attribute, index, 0),
    v: attributeValue(attribute, index, 1),
  }
  if (!Number.isFinite(uv.u) || !Number.isFinite(uv.v)) {
    throw new InvalidGeometryError(`Vertex ${index} has a non-finite UV.`)
  }
  return uv
}

function crossLengthSquared(a: Vec3, b: Vec3, c: Vec3): number {
  const abx = b.x - a.x
  const aby = b.y - a.y
  const abz = b.z - a.z
  const acx = c.x - a.x
  const acy = c.y - a.y
  const acz = c.z - a.z
  const x = aby * acz - abz * acy
  const y = abz * acx - abx * acz
  const z = abx * acy - aby * acx
  return x * x + y * y + z * z
}

function isDegenerate(
  positions: readonly [Vec3, Vec3, Vec3],
  indices?: readonly [number, number, number],
): boolean {
  if (
    indices !== undefined &&
    (indices[0] === indices[1] ||
      indices[1] === indices[2] ||
      indices[0] === indices[2])
  ) {
    return true
  }
  return (
    crossLengthSquared(positions[0], positions[1], positions[2]) <=
    DEGENERATE_CROSS_SQUARED
  )
}

function convertIndexedPrimitive(
  positionAttribute: ReadableAttribute,
  uvAttribute: ReadableAttribute | null,
  indexAttribute: ReadableAttribute,
): PrimitiveTemplate {
  if (indexAttribute.count % 3 !== 0) {
    throw new InvalidGeometryError(
      `Indexed triangle primitive has ${indexAttribute.count} corners, which is not divisible by three.`,
    )
  }

  const positions: Vec3[] = []
  const localBySource = new Map<number, number>()
  const triangles: TriangleTemplate[] = []
  let discardedDegenerates = 0

  const positionCache = new Map<number, Vec3>()

  const positionFor = (sourceIndex: number): Vec3 => {
    const cached = positionCache.get(sourceIndex)
    if (cached !== undefined) {
      return cached
    }
    const position = readPosition(positionAttribute, sourceIndex)
    positionCache.set(sourceIndex, position)
    return position
  }

  const localIndexFor = (sourceIndex: number, position: Vec3): number => {
    const existing = localBySource.get(sourceIndex)
    if (existing !== undefined) {
      return existing
    }
    const local = positions.length
    positions.push(position)
    localBySource.set(sourceIndex, local)
    return local
  }

  for (let corner = 0; corner < indexAttribute.count; corner += 3) {
    const indices: [number, number, number] = [
      indexAttribute.getX(corner),
      indexAttribute.getX(corner + 1),
      indexAttribute.getX(corner + 2),
    ]
    for (const value of indices) {
      if (!Number.isInteger(value) || value < 0) {
        throw new InvalidGeometryError(
          `Triangle index ${value} is not a non-negative integer.`,
        )
      }
    }

    const points: [Vec3, Vec3, Vec3] = [
      positionFor(indices[0]),
      positionFor(indices[1]),
      positionFor(indices[2]),
    ]
    if (isDegenerate(points, indices)) {
      discardedDegenerates += 1
      continue
    }

    const local: [number, number, number] = [
      localIndexFor(indices[0], points[0]),
      localIndexFor(indices[1], points[1]),
      localIndexFor(indices[2], points[2]),
    ]
    const uvs: [Uv, Uv, Uv] | null =
      uvAttribute === null
        ? null
        : [
            readUv(uvAttribute, indices[0]),
            readUv(uvAttribute, indices[1]),
            readUv(uvAttribute, indices[2]),
          ]
    triangles.push({ vertices: local, uvs })
  }

  // Read the complete position attribute so an unused non-finite entry cannot
  // slip through just because no triangle references it.
  for (let index = 0; index < positionAttribute.count; index += 1) {
    positionFor(index)
  }

  return {
    positions,
    triangles,
    discardedDegenerates,
    ambiguousEdges: 0,
  }
}

class UnionFind {
  private readonly parent: number[]

  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, index) => index)
  }

  find(value: number): number {
    let root = value
    while (this.parent[root] !== root) {
      root = this.parent[root]
    }
    let current = value
    while (this.parent[current] !== current) {
      const next = this.parent[current]
      this.parent[current] = root
      current = next
    }
    return root
  }

  union(a: number, b: number): void {
    const rootA = this.find(a)
    const rootB = this.find(b)
    if (rootA !== rootB) {
      this.parent[rootB] = rootA
    }
  }
}

function positionKey(position: Vec3): string {
  return `${position.x},${position.y},${position.z}`
}

function convertNonIndexedPrimitive(
  positionAttribute: ReadableAttribute,
  uvAttribute: ReadableAttribute | null,
): PrimitiveTemplate {
  const cornerCount = positionAttribute.count
  if (cornerCount % 3 !== 0) {
    throw new InvalidGeometryError(
      `Non-indexed triangle primitive has ${cornerCount} corners, which is not divisible by three.`,
    )
  }

  const uniquePositions: Vec3[] = []
  const uniqueByKey = new Map<string, number>()
  const cornerPositions: Vec3[] = []
  const cornerPositionIds: number[] = []
  const cornerUvs: Uv[] = []
  const cornerUvPresent: boolean[] = []

  for (let corner = 0; corner < cornerCount; corner += 1) {
    const position = readPosition(positionAttribute, corner)
    cornerPositions.push(position)
    const key = positionKey(position)
    let positionId = uniqueByKey.get(key)
    if (positionId === undefined) {
      positionId = uniquePositions.length
      uniquePositions.push(position)
      uniqueByKey.set(key, positionId)
    }
    cornerPositionIds.push(positionId)

    if (uvAttribute !== null) {
      cornerUvs.push(readUv(uvAttribute, corner))
      cornerUvPresent.push(true)
    } else {
      cornerUvs.push({ u: 0, v: 0 })
      cornerUvPresent.push(false)
    }
  }

  const triangles: TriangleTemplate[] = []
  const triangleCorners: Array<[number, number, number]> = []
  const triangleUvs: Array<[Uv, Uv, Uv] | null> = []
  const edgeOccurrences = new Map<number, EdgeOccurrence[]>()
  let discardedDegenerates = 0

  const recordEdge = (cornerA: number, cornerB: number): void => {
    const positionA = cornerPositionIds[cornerA]
    const positionB = cornerPositionIds[cornerB]
    if (positionA === positionB) {
      return
    }
    const min = Math.min(positionA, positionB)
    const max = Math.max(positionA, positionB)
    const key = min * 1_000_003 + max
    const occurrence: EdgeOccurrence = {
      cornerA,
      cornerB,
      positionA,
      positionB,
    }
    const existing = edgeOccurrences.get(key)
    if (existing === undefined) {
      edgeOccurrences.set(key, [occurrence])
    } else {
      existing.push(occurrence)
    }
  }

  for (let corner = 0; corner < cornerCount; corner += 3) {
    const a = corner
    const b = corner + 1
    const c = corner + 2
    const points: [Vec3, Vec3, Vec3] = [
      cornerPositions[a],
      cornerPositions[b],
      cornerPositions[c],
    ]
    if (isDegenerate(points)) {
      discardedDegenerates += 1
      continue
    }

    triangles.push({
      vertices: [0, 0, 0],
      uvs: null,
    })
    triangleCorners.push([a, b, c])
    triangleUvs.push(
      cornerUvPresent[a] && cornerUvPresent[b] && cornerUvPresent[c]
        ? [cornerUvs[a], cornerUvs[b], cornerUvs[c]]
        : null,
    )
    recordEdge(a, b)
    recordEdge(b, c)
    recordEdge(c, a)
  }

  const unionFind = new UnionFind(cornerCount)
  let ambiguousEdges = 0
  for (const occurrences of edgeOccurrences.values()) {
    if (occurrences.length === 2) {
      const [first, second] = occurrences
      if (first.positionA === second.positionA) {
        unionFind.union(first.cornerA, second.cornerA)
        unionFind.union(first.cornerB, second.cornerB)
      } else {
        unionFind.union(first.cornerA, second.cornerB)
        unionFind.union(first.cornerB, second.cornerA)
      }
    } else if (occurrences.length > 2) {
      ambiguousEdges += 1
    }
  }

  const localByRoot = new Map<number, number>()
  const positions: Vec3[] = []
  triangleCorners.forEach((corners, triangleIndex) => {
    const local: [number, number, number] = [0, 0, 0]
    corners.forEach((corner, index) => {
      const root = unionFind.find(corner)
      let localIndex = localByRoot.get(root)
      if (localIndex === undefined) {
        localIndex = positions.length
        positions.push(uniquePositions[cornerPositionIds[corner]])
        localByRoot.set(root, localIndex)
      }
      local[index as 0 | 1 | 2] = localIndex
    })
    triangles[triangleIndex].vertices = local
    triangles[triangleIndex].uvs = triangleUvs[triangleIndex]
  })

  return {
    positions,
    triangles,
    discardedDegenerates,
    ambiguousEdges,
  }
}

function convertPrimitiveGeometry(
  context: ConversionContext,
  mesh: Mesh,
  primitiveIndex: number,
  path: string | undefined,
): PrimitiveTemplate | null {
  const geometry = mesh.geometry
  if (geometry === undefined || geometry === null) {
    context.errors.push(
      issue(
        'unsupported-geometry',
        'A mesh primitive has no geometry.',
        path,
      ),
    )
    return null
  }

  if (
    Object.values(geometry.morphAttributes).some(
      (attributes) => attributes.length > 0,
    )
  ) {
    context.errors.push(
      issue(
        'unsupported-geometry',
        'Mesh primitives with morph targets are not supported.',
        path,
      ),
    )
    return null
  }

  const positionAttribute = geometry.getAttribute('position')
  if (positionAttribute === undefined) {
    context.errors.push(
      issue(
        'unsupported-geometry',
        'A mesh primitive is missing its POSITION attribute.',
        path,
      ),
    )
    return null
  }
  if (positionAttribute.itemSize !== 3) {
    context.errors.push(
      issue(
        'unsupported-geometry',
        'A mesh primitive POSITION attribute does not have three components.',
        path,
      ),
    )
    return null
  }

  const uvAttribute = geometry.getAttribute('uv') ?? null
  if (uvAttribute !== null && uvAttribute.itemSize < 2) {
    context.errors.push(
      issue(
        'unsupported-geometry',
        `Primitive ${primitiveIndex} has a UV attribute without two components.`,
        path,
      ),
    )
    return null
  }

  const indexAttribute = geometry.getIndex()
  try {
    return indexAttribute === null
      ? convertNonIndexedPrimitive(positionAttribute, uvAttribute)
      : convertIndexedPrimitive(
          positionAttribute,
          uvAttribute,
          indexAttribute,
        )
  } catch (error) {
    if (error instanceof InvalidGeometryError) {
      context.errors.push(
        issue('unsupported-geometry', error.message, path),
      )
      return null
    }
    throw error
  }
}

function materialForPrimitive(mesh: Mesh): Material | null {
  const material = mesh.material
  if (Array.isArray(material)) {
    return material[0] ?? null
  }
  return material ?? null
}

function materialIndexOf(
  context: ConversionContext,
  material: Material | null,
): number | null {
  if (material === null) {
    return null
  }
  const association = context.associations.get(material)
  if (association?.materials !== undefined) {
    return context.metadata.materials.some(
      (entry) => entry.index === association.materials,
    )
      ? association.materials
      : null
  }
  const name = material.name
  if (name.length === 0) {
    return null
  }
  const matches = context.metadata.materials.filter(
    (entry) => entry.name === name,
  )
  return matches.length === 1 ? matches[0].index : null
}

function sourceImageFor(
  context: ConversionContext,
  material: GltfSourceMaterialMetadata | null,
): GltfSourceImageMetadata | null {
  const index = material?.baseColorImageIndex ?? null
  if (index === null) {
    return null
  }
  return context.metadata.images.find((image) => image.index === index) ?? null
}

function textureFor(material: Material | null): Texture | null {
  const texture = (material as { map?: Texture | null } | null)?.map
  return texture ?? null
}

function extrasIssueCode(message: string): GltfImportIssue['code'] {
  return message.includes('depth') || message.includes('bytes')
    ? 'limit-exceeded'
    : 'invalid-resource'
}

/**
 * Validated extras for the semantic node behind `object` (B3), looked up
 * by source node index. Invalid extras become conversion errors (the
 * import is rejected atomically). Returns a deep clone when valid.
 */
function extrasForObject(
  context: ConversionContext,
  object: Object3D,
): JsonRecord | undefined {
  const sourceIndex = context.associations.get(object)?.nodes
  if (sourceIndex === undefined) {
    return undefined
  }
  const raw = context.metadata.nodeExtras?.get(sourceIndex)
  if (raw === undefined) {
    return undefined
  }
  const issues = validateExtrasRecord(raw, `nodes[${sourceIndex}].extras`)
  for (const issue of issues) {
    context.errors.push({
      code: extrasIssueCode(issue.message),
      message: `Invalid extras at ${issue.path}: ${issue.message}`,
      path: issue.path,
    })
  }
  return issues.length === 0 ? cloneJsonRecord(raw as JsonRecord) : undefined
}

function createPartRecord(
  context: ConversionContext,
  options: {
    id: string
    name: string
    parentGroupId: string
    transform: ReturnType<typeof transformOf>
    primitives: readonly Mesh[]
    path?: string
    extras?: JsonRecord
  },
): PartRecord {
  const part = createPart({
    id: options.id,
    name: options.name,
    parentGroupId: options.parentGroupId,
    transform: options.transform,
    ...(options.extras === undefined ? {} : { extras: options.extras }),
    mesh: { vertices: [], faces: [] },
  })
  context.parts.push(part)

  let discardedDegenerates = 0
  let ambiguousEdges = 0

  options.primitives.forEach((primitive, primitiveIndex) => {
    const association = context.associations.get(primitive)
    const sourcePrimitiveIndex =
      association?.primitives ?? primitiveIndex
    const template = convertPrimitiveGeometry(
      context,
      primitive,
      primitiveIndex,
      options.path,
    )
    if (template === null) {
      return
    }
    discardedDegenerates += template.discardedDegenerates
    ambiguousEdges += template.ambiguousEdges

    const material = materialForPrimitive(primitive)
    const sourceMaterialIndex = materialIndexOf(context, material)
    const sourceMaterial =
      sourceMaterialIndex === null
        ? null
        : context.metadata.materials.find(
            (entry) => entry.index === sourceMaterialIndex,
          ) ?? null
    const sourceImage = sourceImageFor(context, sourceMaterial)
    const texture = textureFor(material)

    const vertexOffset = part.mesh.vertices.length
    template.positions.forEach((position, index) => {
      part.mesh.vertices.push({
        id: `${part.id}-vertex-${vertexOffset + index}`,
        position,
      })
    })

    for (const triangle of template.triangles) {
      const faceId = `${part.id}-face-${part.mesh.faces.length}`
      const vertexIds = triangle.vertices.map(
        (index) => part.mesh.vertices[vertexOffset + index].id,
      )
      part.mesh.faces.push({
        id: faceId,
        vertexIds,
        baseColor: IMPORTED_BASE_COLOR,
        textureId: null,
        slot: null,
        uvs: null,
      })
      context.appearances.push({
        faceId,
        partId: part.id,
        sourceMaterialIndex,
        sourceMaterial,
        sourceImage,
        sourcePrimitiveIndex,
        material,
        texture,
        uvs: triangle.uvs,
      })
    }
  })

  context.stats.vertexCount += part.mesh.vertices.length
  context.stats.faceCount += part.mesh.faces.length

  if (discardedDegenerates > 0) {
    context.stats.discardedDegenerateTriangles += discardedDegenerates
    addWarning(
      context,
      'degenerate-triangles-discarded',
      `Discarded ${discardedDegenerates} degenerate triangle${
        discardedDegenerates === 1 ? '' : 's'
      } from "${part.name}".`,
      options.path,
    )
  }
  if (ambiguousEdges > 0) {
    context.stats.ambiguousNonIndexedEdges += ambiguousEdges
    addWarning(
      context,
      'ambiguous-adjacency',
      `Left ${ambiguousEdges} ambiguous shared edge${
        ambiguousEdges === 1 ? '' : 's'
      } unwelded in non-indexed geometry for "${part.name}".`,
      options.path,
    )
  }

  return part
}

function convertNode(
  context: ConversionContext,
  object: Object3D,
  parentGroupId: string,
): void {
  context.stats.nodeCount += 1
  const path = nodePath(context, object)
  const fallbackName = `Node ${context.stats.nodeCount}`

  if (
    isSkinnedMesh(object) ||
    isInstancedMesh(object) ||
    isLineObject(object) ||
    isPointsObject(object) ||
    isSpriteObject(object)
  ) {
    const feature = isSkinnedMesh(object)
      ? 'a skinned mesh'
      : isInstancedMesh(object)
        ? 'an instanced mesh'
        : isLineObject(object)
          ? 'line geometry'
          : isPointsObject(object)
            ? 'point geometry'
            : 'a sprite'
    context.errors.push(
      issue(
        'unsupported-geometry',
        `Node "${displayName(object.name, fallbackName)}" uses ${feature}, which cannot be converted to editable triangle faces.`,
        path,
      ),
    )
    return
  }

  const primitives = meshPrimitivesOf(object, context.associations)
  if (primitives !== null) {
    const primitiveSet = new Set<Object3D>(primitives)
    const childNodes = object.children.filter(
      (child) => !primitiveSet.has(child),
    )
    const partId = `${context.idPrefix}-part-${++context.nextPart}`
    const name = displayName(
      object.name,
      displayName(primitives[0]?.name ?? '', fallbackName),
    )

    if (childNodes.length === 0) {
      createPartRecord(context, {
        id: partId,
        name,
        parentGroupId,
        transform: transformOf(object),
        primitives,
        path,
        extras: extrasForObject(context, object),
      })
      return
    }

    // A glTF node can own a mesh and child transform nodes. The document node
    // is either a part or a group, so keep the node transform on a group and
    // put the mesh part at identity below it.
    const groupId = `${context.idPrefix}-group-${++context.nextNode}`
    const group = createGroup({
      id: groupId,
      name,
      parentGroupId,
      transform: transformOf(object),
      extras: extrasForObject(context, object),
    })
    context.groups.push(group)
    context.stats.groupCount += 1

    createPartRecord(context, {
      id: partId,
      name,
      parentGroupId: groupId,
      transform: {
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
      primitives,
      path,
    })

    for (const child of childNodes) {
      convertNode(context, child, groupId)
    }
    return
  }

  if (
    (isCameraObject(object) || isLightObject(object)) &&
    object.children.length === 0
  ) {
    // Cameras and lights are already reported as ignored by the intake
    // scanner. Dropping a leaf keeps them out of the editable parts list.
    return
  }

  const groupId = `${context.idPrefix}-group-${++context.nextNode}`
  const group = createGroup({
    id: groupId,
    name: displayName(object.name, fallbackName),
    parentGroupId,
    transform: transformOf(object),
    extras: extrasForObject(context, object),
  })
  context.groups.push(group)
  context.stats.groupCount += 1

  for (const child of object.children) {
    convertNode(context, child, groupId)
  }
}

/**
 * Convert the loaded default scene into fresh document nodes and per-face
 * appearance inputs. The returned root group is the only top-level node.
 */
export function convertGltfScene(
  source: GltfSceneSource,
  options: GltfSceneConversionOptions,
): GltfSceneConversionResult {
  const prefix = options.idPrefix.trim()
  if (prefix.length === 0) {
    return {
      ok: false,
      errors: [issue('invalid-file-name', 'An import id prefix is required.')],
    }
  }

  const context: ConversionContext = {
    metadata: source.metadata,
    associations: source.associations ?? new Map(),
    errors: [],
    warnings: source.warnings === undefined ? [] : [...source.warnings],
    groups: [],
    parts: [],
    appearances: [],
    stats: {
      nodeCount: 0,
      groupCount: 0,
      partCount: 0,
      vertexCount: 0,
      faceCount: 0,
      discardedDegenerateTriangles: 0,
      ambiguousNonIndexedEdges: 0,
    },
    nextNode: 0,
    nextPart: 0,
    idPrefix: prefix,
  }

  // B3: validate the asset contract before any node conversion mutates
  // candidate state; invalid extras reject the whole import.
  let assetExtras: JsonRecord | undefined
  if (source.metadata.assetExtras !== undefined) {
    const issues = validateExtrasRecord(source.metadata.assetExtras, 'asset.extras')
    for (const validationIssue of issues) {
      context.errors.push({
        code: extrasIssueCode(validationIssue.message),
        message: `Invalid extras at ${validationIssue.path}: ${validationIssue.message}`,
        path: validationIssue.path,
      })
    }
    if (issues.length === 0) {
      assetExtras = cloneJsonRecord(source.metadata.assetExtras as JsonRecord)
    }
  }

  if ((source.animations?.length ?? 0) > 0) {
    const count = source.animations?.length ?? 0
    addWarningOnce(
      context,
      'animations-omitted',
      `${count} animation clip${count === 1 ? '' : 's'} will be omitted; the rest pose is imported.`,
      'animations',
    )
  }
  if ((source.scenes?.length ?? 0) > 1) {
    const count = (source.scenes?.length ?? 1) - 1
    addWarningOnce(
      context,
      'additional-scenes',
      `${count} additional scene${count === 1 ? '' : 's'} will not be imported.`,
      'scenes',
    )
  }

  const rootName =
    options.rootName?.trim() ||
    displayName(source.scene.name, fileStem(source.metadata.fileName))
  const root = createGroup({
    id: `${prefix}-root`,
    name: rootName,
    parentGroupId: null,
    transform: transformOf(source.scene),
  })
  context.groups.push(root)

  for (const child of source.scene.children) {
    convertNode(context, child, root.id)
  }

  context.stats.groupCount = context.groups.length - 1
  context.stats.partCount = context.parts.length

  if (context.errors.length > 0) {
    return { ok: false, errors: context.errors }
  }

  return {
    ok: true,
    scene: {
      rootGroupId: root.id,
      groups: context.groups,
      parts: context.parts,
      ...(assetExtras === undefined ? {} : { assetExtras }),
      appearances: context.appearances,
      warnings: context.warnings,
      stats: context.stats,
    },
  }
}
