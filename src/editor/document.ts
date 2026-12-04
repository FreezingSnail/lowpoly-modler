/**
 * Plain, renderer-independent description of an editable low-poly project.
 *
 * The module deliberately avoids React, the DOM, and Three.js objects. The
 * editor mutates a `ProjectDocument`; renderers and codecs derive their own
 * data from it. All entity identifiers are stable strings so they survive a
 * save/reopen round trip.
 */

export const DOCUMENT_VERSION = 1

/** Local-space position or scale. One unit is one metre. */
export interface Vec3 {
  x: number
  y: number
  z: number
}

/** Quaternion rotation in local space. */
export interface Quaternion {
  x: number
  y: number
  z: number
  w: number
}

/**
 * A node transform in its parent's space. `position` is the pivot location,
 * so moving the pivot changes the local position rather than the geometry.
 */
export interface Transform {
  position: Vec3
  rotation: Quaternion
  scale: Vec3
  pivot: Vec3
}

/** sRGB colour with alpha, each channel an integer in the 0-255 range. */
export type Rgba = readonly [red: number, green: number, blue: number, alpha: number]

/**
 * Texture coordinate in upper-left image coordinates: `u` grows right and
 * `v` grows down from the image's top edge. Values may leave the 0-1 range
 * when a face tiles a texture.
 */
export interface Uv {
  u: number
  v: number
}

export interface MeshVertex {
  id: string
  position: Vec3
}

interface FaceBase {
  id: string
  /** Ordered corner vertex ids. The first corner is the loop start. */
  vertexIds: string[]
  /** Solid colour shown where no texture is mapped. */
  baseColor: Rgba
}

/** A face drawn with its base colour only. */
export interface SolidFace extends FaceBase {
  textureId: null
  slot: null
  uvs: null
}

/** A face mapped into one texture slot, with one UV pair per corner. */
export interface MappedFace extends FaceBase {
  textureId: string
  /** Integer texture slot used by the eventual renderer/export. */
  slot: number
  /** One pair per corner, parallel to `vertexIds`. */
  uvs: Uv[]
}

export type Face = SolidFace | MappedFace

export interface Mesh {
  vertices: MeshVertex[]
  faces: Face[]
}

export interface NodeRecord {
  id: string
  name: string
  parentGroupId: string | null
  position: Vec3
  rotation: Quaternion
  scale: Vec3
  pivot: Vec3
}

export type GroupRecord = NodeRecord

export interface PartRecord extends NodeRecord {
  mesh: Mesh
}

export interface TextureRecord {
  id: string
  /** Part that owns this texture; faces on other parts may still reference it. */
  ownerPartId: string
  width: number
  height: number
  /**
   * RGBA bytes in row-major order, `width * height * 4` long. Treat the buffer
   * as immutable once committed; commit a replacement buffer for edits.
   */
  readonly pixels: Uint8Array
}

export interface ProjectDocument {
  id: string
  name: string
  version: number
  groups: GroupRecord[]
  parts: PartRecord[]
  textures: TextureRecord[]
}

export interface CreateProjectOptions {
  id?: string
  name?: string
  version?: number
  groups?: GroupRecord[]
  parts?: PartRecord[]
  textures?: TextureRecord[]
}

export interface CreateNodeOptions {
  id: string
  name: string
  parentGroupId?: string | null
  transform?: Transform
}

export function createIdentityTransform(): Transform {
  return {
    position: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    scale: { x: 1, y: 1, z: 1 },
    pivot: { x: 0, y: 0, z: 0 },
  }
}

export function createProject(options: CreateProjectOptions = {}): ProjectDocument {
  return {
    id: options.id ?? 'project',
    name: options.name ?? 'Untitled project',
    version: options.version ?? DOCUMENT_VERSION,
    groups: options.groups ? [...options.groups] : [],
    parts: options.parts ? [...options.parts] : [],
    textures: options.textures ? [...options.textures] : [],
  }
}

/** Create a group with an identity transform unless one is supplied. */
export function createGroup(options: CreateNodeOptions): GroupRecord {
  const transform = options.transform ?? createIdentityTransform()

  return {
    id: options.id,
    name: options.name,
    parentGroupId: options.parentGroupId ?? null,
    position: transform.position,
    rotation: transform.rotation,
    scale: transform.scale,
    pivot: transform.pivot,
  }
}

/** Create a part with an identity transform and empty mesh by default. */
export function createPart(
  options: CreateNodeOptions & { mesh?: Mesh },
): PartRecord {
  return {
    ...createGroup(options),
    mesh: options.mesh ?? { vertices: [], faces: [] },
  }
}

export interface ValidationIssue {
  /** Location inside the document, for example `parts[0].mesh.faces[1].uvs`. */
  path: string
  message: string
}

export class ProjectDocumentValidationError extends Error {
  readonly issues: ValidationIssue[]

  constructor(issues: ValidationIssue[]) {
    const details = issues.map((issue) => `- ${issue.path}: ${issue.message}`)
    super(`Invalid project document:\n${details.join('\n')}`)
    this.name = 'ProjectDocumentValidationError'
    this.issues = issues
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

function pushIssue(
  issues: ValidationIssue[],
  path: string,
  message: string,
): void {
  issues.push({ path, message })
}

function readArray(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): unknown[] {
  if (!Array.isArray(value)) {
    pushIssue(issues, path, 'expected an array')
    return []
  }

  return value
}

function validateId(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): value is string {
  if (!isNonEmptyString(value)) {
    pushIssue(issues, path, 'expected a non-empty string id')
    return false
  }

  return true
}

function validateVec3(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected an { x, y, z } object')
    return
  }

  for (const axis of ['x', 'y', 'z'] as const) {
    if (!isFiniteNumber(value[axis])) {
      pushIssue(issues, `${path}.${axis}`, 'expected a finite number')
    }
  }
}

function validateQuaternion(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected an { x, y, z, w } object')
    return
  }

  for (const axis of ['x', 'y', 'z', 'w'] as const) {
    if (!isFiniteNumber(value[axis])) {
      pushIssue(issues, `${path}.${axis}`, 'expected a finite number')
    }
  }
}

function validateRgba(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!Array.isArray(value) || value.length !== 4) {
    pushIssue(issues, path, 'expected an [r, g, b, a] tuple')
    return
  }

  value.forEach((channel, index) => {
    if (
      !Number.isInteger(channel) ||
      (channel as number) < 0 ||
      (channel as number) > 255
    ) {
      pushIssue(
        issues,
        `${path}[${index}]`,
        'expected an integer in the 0-255 range',
      )
    }
  })
}

function validateNode(
  value: Record<string, unknown>,
  path: string,
  issues: ValidationIssue[],
  nodeIds: Set<string>,
): void {
  if (validateId(value.id, `${path}.id`, issues)) {
    if (nodeIds.has(value.id)) {
      pushIssue(issues, `${path}.id`, `duplicate node id "${value.id}"`)
    }
    nodeIds.add(value.id)
  }

  if (!isNonEmptyString(value.name)) {
    pushIssue(issues, `${path}.name`, 'expected a non-empty name')
  }

  validateVec3(value.position, `${path}.position`, issues)
  validateQuaternion(value.rotation, `${path}.rotation`, issues)
  validateVec3(value.scale, `${path}.scale`, issues)
  validateVec3(value.pivot, `${path}.pivot`, issues)
}

function validateParentGroup(
  value: unknown,
  path: string,
  groupIds: Set<string>,
  issues: ValidationIssue[],
): string | null {
  if (value === null) {
    return null
  }

  if (!isNonEmptyString(value)) {
    pushIssue(issues, path, 'expected a group id or null')
    return null
  }

  if (!groupIds.has(value)) {
    pushIssue(issues, path, `references unknown parent group "${value}"`)
  }

  return value
}

function reportGroupCycles(
  parentById: Map<string, string>,
  parentPathById: Map<string, string>,
  issues: ValidationIssue[],
): void {
  const state = new Map<string, 'visiting' | 'done'>()
  const reported = new Set<string>()

  const visit = (id: string, trail: string[]): void => {
    const current = state.get(id)
    if (current === 'done') {
      return
    }

    if (current === 'visiting') {
      const start = trail.indexOf(id)
      const cycle = [...trail.slice(start), id]
      const key = [...cycle].sort().join('\u0000')
      if (!reported.has(key)) {
        reported.add(key)
        pushIssue(
          issues,
          parentPathById.get(id) ?? 'groups',
          `group hierarchy cycle detected: ${cycle.join(' -> ')}`,
        )
      }
      return
    }

    state.set(id, 'visiting')
    trail.push(id)
    const parentId = parentById.get(id)
    if (parentId !== undefined) {
      visit(parentId, trail)
    }
    trail.pop()
    state.set(id, 'done')
  }

  for (const id of parentById.keys()) {
    visit(id, [])
  }
}

function validateMesh(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  partVertexIds: Set<string>,
  allVertexIds: Set<string>,
  allFaceIds: Set<string>,
  textureRefs: Array<{ textureId: string; path: string }>,
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a mesh object with vertices and faces')
    return
  }

  const vertices = readArray(value.vertices, `${path}.vertices`, issues)
  const faces = readArray(value.faces, `${path}.faces`, issues)

  vertices.forEach((vertex, index) => {
    const vertexPath = `${path}.vertices[${index}]`
    if (!isRecord(vertex)) {
      pushIssue(issues, vertexPath, 'expected a vertex object')
      return
    }

    if (validateId(vertex.id, `${vertexPath}.id`, issues)) {
      if (partVertexIds.has(vertex.id)) {
        pushIssue(
          issues,
          `${vertexPath}.id`,
          `duplicate vertex id "${vertex.id}" in part mesh`,
        )
      }
      if (allVertexIds.has(vertex.id)) {
        pushIssue(
          issues,
          `${vertexPath}.id`,
          `duplicate vertex id "${vertex.id}" across parts`,
        )
      }
      partVertexIds.add(vertex.id)
      allVertexIds.add(vertex.id)
    }

    validateVec3(vertex.position, `${vertexPath}.position`, issues)
  })

  faces.forEach((face, index) => {
    const facePath = `${path}.faces[${index}]`
    if (!isRecord(face)) {
      pushIssue(issues, facePath, 'expected a face object')
      return
    }

    if (validateId(face.id, `${facePath}.id`, issues)) {
      if (allFaceIds.has(face.id)) {
        pushIssue(
          issues,
          `${facePath}.id`,
          `duplicate face id "${face.id}" across parts`,
        )
      }
      allFaceIds.add(face.id)
    }

    const vertexIds = readArray(face.vertexIds, `${facePath}.vertexIds`, issues)
    if (vertexIds.length < 3) {
      pushIssue(
        issues,
        `${facePath}.vertexIds`,
        'expected at least three corner vertex ids',
      )
    }

    vertexIds.forEach((vertexId, corner) => {
      const cornerPath = `${facePath}.vertexIds[${corner}]`
      if (!validateId(vertexId, cornerPath, issues)) {
        return
      }
      if (!partVertexIds.has(vertexId)) {
        pushIssue(
          issues,
          cornerPath,
          `references unknown vertex "${vertexId}" in this part mesh`,
        )
      }
    })

    validateRgba(face.baseColor, `${facePath}.baseColor`, issues)

    if (face.textureId === null) {
      if (face.slot !== null) {
        pushIssue(issues, `${facePath}.slot`, 'expected null for an untextured face')
      }
      if (face.uvs !== null) {
        pushIssue(issues, `${facePath}.uvs`, 'expected null for an untextured face')
      }
      return
    }

    if (!validateId(face.textureId, `${facePath}.textureId`, issues)) {
      pushIssue(
        issues,
        `${facePath}.textureId`,
        'expected a texture id or null',
      )
      return
    }

    textureRefs.push({ textureId: face.textureId, path: `${facePath}.textureId` })

    if (!Number.isSafeInteger(face.slot) || (face.slot as number) < 0) {
      pushIssue(
        issues,
        `${facePath}.slot`,
        'expected a non-negative integer texture slot',
      )
    }

    if (!Array.isArray(face.uvs)) {
      pushIssue(issues, `${facePath}.uvs`, 'expected one UV pair per corner')
      return
    }

    if (face.uvs.length !== vertexIds.length) {
      pushIssue(
        issues,
        `${facePath}.uvs`,
        `expected ${vertexIds.length} UV pairs for ${vertexIds.length} corners, received ${face.uvs.length}`,
      )
    }

    face.uvs.forEach((uv, corner) => {
      validateUv(uv, `${facePath}.uvs[${corner}]`, issues)
    })
  })
}

function validateUv(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a { u, v } UV pair')
    return
  }

  for (const axis of ['u', 'v'] as const) {
    if (!isFiniteNumber(value[axis])) {
      pushIssue(issues, `${path}.${axis}`, 'expected a finite number')
    }
  }
}

/**
 * Validate a candidate document and return every problem found. An empty
 * array means the document is safe to use. Paths in issues point at the
 * offending field so callers can surface actionable messages.
 */
export function validateProjectDocument(value: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = []

  if (!isRecord(value)) {
    pushIssue(issues, '$', 'expected a project document object')
    return issues
  }

  validateId(value.id, 'id', issues)

  if (!isNonEmptyString(value.name)) {
    pushIssue(issues, 'name', 'expected a non-empty project name')
  }

  if (!isPositiveInteger(value.version)) {
    pushIssue(issues, 'version', 'expected a positive integer version')
  }

  const groups = readArray(value.groups, 'groups', issues)
  const parts = readArray(value.parts, 'parts', issues)
  const textures = readArray(value.textures, 'textures', issues)

  const nodeIds = new Set<string>()
  const groupIds = new Set<string>()
  const parentById = new Map<string, string>()
  const parentPathById = new Map<string, string>()

  groups.forEach((group, index) => {
    const path = `groups[${index}]`
    if (!isRecord(group)) {
      pushIssue(issues, path, 'expected a group object')
      return
    }

    validateNode(group, path, issues, nodeIds)

    if (isNonEmptyString(group.id)) {
      groupIds.add(group.id)
    }

    const parentValue = group.parentGroupId
    if (parentValue === null) {
      return
    }

    if (!isNonEmptyString(parentValue)) {
      pushIssue(issues, `${path}.parentGroupId`, 'expected a group id or null')
      return
    }

    if (isNonEmptyString(group.id)) {
      parentById.set(group.id, parentValue)
      parentPathById.set(group.id, `${path}.parentGroupId`)
    }
  })

  for (const [groupId, parentId] of parentById) {
    if (!groupIds.has(parentId)) {
      pushIssue(
        issues,
        parentPathById.get(groupId) ?? 'groups',
        `references unknown parent group "${parentId}"`,
      )
    }
  }

  reportGroupCycles(parentById, parentPathById, issues)

  const partIds = new Set<string>()
  const allVertexIds = new Set<string>()
  const allFaceIds = new Set<string>()
  const faceTextureRefs: Array<{ textureId: string; path: string }> = []
  const textureOwnerRefs: Array<{ ownerPartId: string; path: string }> = []

  parts.forEach((part, index) => {
    const path = `parts[${index}]`
    if (!isRecord(part)) {
      pushIssue(issues, path, 'expected a part object')
      return
    }

    validateNode(part, path, issues, nodeIds)

    if (isNonEmptyString(part.id)) {
      partIds.add(part.id)
    }

    validateParentGroup(part.parentGroupId, `${path}.parentGroupId`, groupIds, issues)

    const partVertexIds = new Set<string>()
    validateMesh(
      part.mesh,
      `${path}.mesh`,
      issues,
      partVertexIds,
      allVertexIds,
      allFaceIds,
      faceTextureRefs,
    )
  })

  const textureIds = new Set<string>()

  textures.forEach((texture, index) => {
    const path = `textures[${index}]`
    if (!isRecord(texture)) {
      pushIssue(issues, path, 'expected a texture object')
      return
    }

    if (validateId(texture.id, `${path}.id`, issues)) {
      if (textureIds.has(texture.id)) {
        pushIssue(issues, `${path}.id`, `duplicate texture id "${texture.id}"`)
      }
      textureIds.add(texture.id)
    }

    if (!validateId(texture.ownerPartId, `${path}.ownerPartId`, issues)) {
      pushIssue(issues, `${path}.ownerPartId`, 'expected an owning part id')
    } else {
      textureOwnerRefs.push({
        ownerPartId: texture.ownerPartId,
        path: `${path}.ownerPartId`,
      })
    }

    if (!isPositiveInteger(texture.width)) {
      pushIssue(issues, `${path}.width`, 'expected a positive integer width')
    }

    if (!isPositiveInteger(texture.height)) {
      pushIssue(issues, `${path}.height`, 'expected a positive integer height')
    }

    if (!(texture.pixels instanceof Uint8Array)) {
      pushIssue(issues, `${path}.pixels`, 'expected RGBA bytes as a Uint8Array')
      return
    }

    if (isPositiveInteger(texture.width) && isPositiveInteger(texture.height)) {
      const expectedLength = texture.width * texture.height * 4
      if (texture.pixels.length !== expectedLength) {
        pushIssue(
          issues,
          `${path}.pixels`,
          `expected ${expectedLength} RGBA bytes for ${texture.width}x${texture.height}, received ${texture.pixels.length}`,
        )
      }
    }
  })

  for (const ref of faceTextureRefs) {
    if (!textureIds.has(ref.textureId)) {
      pushIssue(issues, ref.path, `references unknown texture "${ref.textureId}"`)
    }
  }

  for (const ref of textureOwnerRefs) {
    if (!partIds.has(ref.ownerPartId)) {
      pushIssue(
        issues,
        ref.path,
        `references unknown owner part "${ref.ownerPartId}"`,
      )
    }
  }

  return issues
}

/** Throw a detailed error when a candidate document is invalid. */
export function assertValidProjectDocument(
  value: unknown,
): asserts value is ProjectDocument {
  const issues = validateProjectDocument(value)
  if (issues.length > 0) {
    throw new ProjectDocumentValidationError(issues)
  }
}
