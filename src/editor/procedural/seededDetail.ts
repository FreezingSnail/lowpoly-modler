/**
 * Seeded industrial detail presets (rei.1).
 *
 * One bounded surface scope (the same explicit faces / selector shape the
 * G08 detail scatter uses) is sampled with a deterministic mulberry32
 * stream. Each accepted anchor becomes a small preset assembly placed
 * flush on the surface: the preset's local +Y is rotated onto the world
 * face normal through the shortest arc, the anchor is converted through
 * the output group's parent transform, and every generated part keeps a
 * flat editable mesh. The planner is pure: it reads the document, returns
 * placements, skipped faces, descriptors and exact expansion counts, and
 * never mutates the project. `materializeSeededDetailParts` turns those
 * descriptors into ordinary parts for the batch planner.
 *
 * Presets compose the existing helpers:
 * - panel plates come from `createPanelPlateMesh` (the panelize-quad
 *   builder), so access covers and vent backplates stay ordinary plates;
 * - conduit runs use the connect-points pose (midpoint, +Y → normalized
 *   direction, transverse size × length scale);
 * - surface sampling, seeded draws, keep-out rejection and clearance
 *   retries mirror distribute-details;
 * - `shortestArcQuaternion` and `createNodeWorldMatrix` are the shared
 *   placement helpers.
 */

import * as THREE from 'three'
import {
  createGroup,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type Rgba,
  type Transform,
  type Vec3,
} from '../document'
import {
  createPanelPlatePart,
  createPrimitivePart,
  type PrimitiveKind,
} from '../primitives'
import { createNodeWorldMatrix, shortestArcQuaternion } from '../../scene/sceneMath'

/** Accepted seeded detail presets. Mirrored in editBatchDeclarations. */
export const DETAIL_PRESET_VALUES = [
  'vent',
  'access-cover',
  'machinery',
  'conduit',
] as const

export type DetailPresetKind = (typeof DETAIL_PRESET_VALUES)[number]

/** Most detail copies one command may plan. */
export const MAX_DETAIL_PRESET_COPIES = 256
/** Most keep-out boxes one command may declare. */
export const MAX_DETAIL_KEEP_OUTS = 32
/** Largest explicit density (placements per square world unit). */
export const MAX_DETAIL_DENSITY = 4096
/** Per-copy and per-command placement attempt caps, shared with G08. */
export const MAX_DETAIL_ATTEMPTS_PER_COPY = 100
export const MAX_DETAIL_ATTEMPTS_PER_COMMAND = 4096

const ZERO_VEC3: Vec3 = { x: 0, y: 0, z: 0 }
const UNIT_SCALE: Vec3 = { x: 1, y: 1, z: 1 }
const IDENTITY_ROTATION: Quaternion = { x: 0, y: 0, z: 0, w: 1 }

/** World-space axis-aligned keep-out box; anchors inside are rejected. */
export interface SeededDetailBox {
  min: Vec3
  max: Vec3
}

/** One resolved surface face (scope resolution happens in the planner). */
export interface SeededDetailFaceRef {
  faceId: string
  partIndex: number
  faceIndex: number
}

/** Why a scope face contributed no anchor candidates, in precedence order. */
export type SeededDetailSkipReason = 'hidden' | 'unsupported' | 'tight'

export interface SeededDetailSkippedFace {
  faceId: string
  reason: SeededDetailSkipReason
}

/** Accepted placement: world anchor and world surface normal. */
export interface SeededDetailPlacement {
  faceId: string
  /** Exact world-space point on the sampled surface triangle. */
  anchor: Vec3
  /** Unit world-space surface normal at the sampled triangle. */
  normal: Vec3
}

/** Geometry recipe for one generated part (parent/group-local transform). */
export type SeededDetailPartGeometry =
  | {
      kind: 'primitive'
      primitive: PrimitiveKind
      segments?: 8 | 16 | 32
      scale: Vec3
    }
  | {
      kind: 'panel-plate'
      corners: Vec3[]
      normal: Vec3
      thickness: number
    }

/** One generated part before materialization. */
export interface SeededDetailPartSpec {
  id: string
  name: string
  /** Output-group-local transform (the group itself is identity). */
  transform: Transform
  baseColor: Rgba
  geometry: SeededDetailPartGeometry
}

export interface SeededDetailPlanInput {
  document: ProjectDocument
  faces: readonly SeededDetailFaceRef[]
  preset: DetailPresetKind
  seed: number
  /** Expected placements per square world unit of eligible surface. */
  density: number
  /** World-space edge/object clearance in addition to the preset footprint. */
  clearance: number
  /** Upper bound on planned copies (1..MAX_DETAIL_PRESET_COPIES). */
  maxCount: number
  /** Uniform preset scale multiplier (> 0). */
  scale: number
  keepOuts: readonly SeededDetailBox[]
  /**
   * G6: uniform expansion (meters, world units) applied to every
   * keep-out box before anchor rejection — hatch-style clearance around
   * excluded regions. Absent/0 keeps the legacy point-in-box behaviour
   * byte-identically; non-finite or negative values clamp to 0 (the DSL
   * layer is responsible for rejecting malformed values).
   */
  keepOutClearance?: number
  hiddenPartIds: ReadonlySet<string>
  /** Parent group the new output group lives under (null = scene root). */
  parentGroupId: string | null
  /** New output group id and display name. */
  groupId: string
  groupName: string
  /** Id base for generated parts. */
  idPrefix: string
  /** Optional override applied to every generated face. */
  baseColor?: Rgba
}

export interface SeededDetailPlanTotals {
  parts: number
  faces: number
  vertices: number
}

export interface SeededDetailPlanSuccess {
  ok: true
  preset: DetailPresetKind
  /** Planned copy count (densities are rounded up, then capped). */
  targetCount: number
  /** World area of eligible (non-hidden, non-tight) faces. */
  eligibleArea: number
  placements: SeededDetailPlacement[]
  skippedFaces: SeededDetailSkippedFace[]
  parts: SeededDetailPartSpec[]
  totals: SeededDetailPlanTotals
  /**
   * G6: placement attempts rejected by a (possibly clearance-expanded)
   * keep-out box. Diagnostic only; absent clearance still counts the
   * legacy box rejections so callers can confirm hatch clearance.
   */
  excludedByKeepOuts: number
}

export interface SeededDetailPlanFailure {
  ok: false
  code: 'no-detail-faces' | 'distribute-placement-failed'
  /** Command field the planner failure should be reported on. */
  field: 'faceIds' | 'selector' | 'density'
  message: string
}

export type SeededDetailPlan = SeededDetailPlanSuccess | SeededDetailPlanFailure

interface PresetDefinition {
  label: string
  /** Approximate surface radius covered by one copy, before `scale`. */
  footprint: number
  baseColor: Rgba
}

const PRESET_DEFINITIONS: Record<DetailPresetKind, PresetDefinition> = {
  vent: { label: 'Vent', footprint: 0.46, baseColor: [150, 158, 168, 255] },
  'access-cover': {
    label: 'Access Cover',
    footprint: 0.4,
    baseColor: [122, 128, 138, 255],
  },
  machinery: {
    label: 'Machinery',
    footprint: 0.58,
    baseColor: [176, 120, 72, 255],
  },
  conduit: { label: 'Conduit', footprint: 0.22, baseColor: [92, 142, 152, 255] },
}

/** Display label of one preset (`Vent`, `Access Cover`, ...). */
export function seededDetailPresetLabel(preset: DetailPresetKind): string {
  return PRESET_DEFINITIONS[preset].label
}

/** Deterministic unsigned-32 mulberry32 stream (never `Math.random`). */
export function createSeededDetailUint32Stream(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return (t ^ (t >>> 14)) >>> 0
  }
}

function toVector3(value: Vec3): THREE.Vector3 {
  return new THREE.Vector3(value.x, value.y, value.z)
}

function fromVector3(value: THREE.Vector3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function cloneQuaternion(value: THREE.Quaternion): Quaternion {
  return { x: value.x, y: value.y, z: value.z, w: value.w }
}

function finiteVec3(value: Vec3): boolean {
  return Number.isFinite(value.x) && Number.isFinite(value.y) && Number.isFinite(value.z)
}

function scaledVec3(value: Vec3, factor: number): Vec3 {
  return { x: value.x * factor, y: value.y * factor, z: value.z * factor }
}

function distancePointToSegment(
  point: THREE.Vector3,
  start: THREE.Vector3,
  end: THREE.Vector3,
): number {
  const segment = end.clone().sub(start)
  const lengthSquared = segment.lengthSq()
  if (!(lengthSquared > 0)) return point.distanceTo(start)
  const t = THREE.MathUtils.clamp(
    point.clone().sub(start).dot(segment) / lengthSquared,
    0,
    1,
  )
  return point.distanceTo(start.clone().addScaledVector(segment, t))
}

/**
 * G6: expand a world-space keep-out box by `clearance` meters on every
 * side (hatch clearance). A non-positive/non-finite clearance returns
 * the box unchanged (cloned). Throws on a malformed box (non-finite
 * corners or min beyond max) so callers never silently lose a mask.
 */
export function expandSeededDetailBox(
  box: SeededDetailBox,
  clearance: number,
): SeededDetailBox {
  for (const corner of [box.min, box.max]) {
    if (!finiteVec3(corner)) {
      throw new Error('seeded-detail keep-out box corners must be finite')
    }
  }
  if (box.min.x > box.max.x || box.min.y > box.max.y || box.min.z > box.max.z) {
    throw new Error('seeded-detail keep-out box min must not exceed max')
  }
  const grow =
    Number.isFinite(clearance) && clearance > 0 ? clearance : 0
  return {
    min: {
      x: box.min.x - grow,
      y: box.min.y - grow,
      z: box.min.z - grow,
    },
    max: {
      x: box.max.x + grow,
      y: box.max.y + grow,
      z: box.max.z + grow,
    },
  }
}

function insideBox(point: THREE.Vector3, box: SeededDetailBox): boolean {
  return (
    point.x >= box.min.x &&
    point.x <= box.max.x &&
    point.y >= box.min.y &&
    point.y <= box.max.y &&
    point.z >= box.min.z &&
    point.z <= box.max.z
  )
}

interface SurfaceTriangle {
  a: THREE.Vector3
  b: THREE.Vector3
  c: THREE.Vector3
  area: number
  normal: THREE.Vector3
  surfaceIndex: number
}

interface SurfaceFace {
  faceId: string
  triangles: SurfaceTriangle[]
  edges: Array<readonly [THREE.Vector3, THREE.Vector3]>
  /** Best boundary distance achieved by any measured interior point. */
  maxInwardDistance: number
}

function faceInwardDistance(
  triangles: readonly SurfaceTriangle[],
  edges: ReadonlyArray<readonly [THREE.Vector3, THREE.Vector3]>,
): number {
  let best = 0
  for (const triangle of triangles) {
    const candidates = [
      triangle.a.clone().add(triangle.b).add(triangle.c).divideScalar(3),
      triangle.a.clone().add(triangle.b).multiplyScalar(0.5),
      triangle.b.clone().add(triangle.c).multiplyScalar(0.5),
      triangle.c.clone().add(triangle.a).multiplyScalar(0.5),
    ]
    for (const candidate of candidates) {
      let nearest = Number.POSITIVE_INFINITY
      for (const [start, end] of edges) {
        nearest = Math.min(nearest, distancePointToSegment(candidate, start, end))
      }
      if (Number.isFinite(nearest)) best = Math.max(best, nearest)
    }
  }
  return best
}

/** Plan one bounded, seeded preset placement. Pure: no document mutation. */
export function planSeededDetail(
  input: SeededDetailPlanInput,
): SeededDetailPlan {
  const preset = PRESET_DEFINITIONS[input.preset]
  const footprint = preset.footprint * input.scale
  const boundaryMargin = input.clearance + footprint
  const anchorSeparation = input.clearance + 2 * footprint
  const skippedFaces: SeededDetailSkippedFace[] = []
  const surfaceFaces: SurfaceFace[] = []

  for (const faceRef of input.faces) {
    const part = input.document.parts[faceRef.partIndex]
    if (part === undefined) {
      skippedFaces.push({ faceId: faceRef.faceId, reason: 'unsupported' })
      continue
    }
    if (input.hiddenPartIds.has(part.id)) {
      skippedFaces.push({ faceId: faceRef.faceId, reason: 'hidden' })
      continue
    }
    const face = part.mesh.faces[faceRef.faceIndex]
    if (face === undefined || face.vertexIds.length < 3) {
      skippedFaces.push({ faceId: faceRef.faceId, reason: 'unsupported' })
      continue
    }
    const positions = new Map(
      part.mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const),
    )
    const localCorners: Vec3[] = []
    let complete = true
    for (const vertexId of face.vertexIds) {
      const position = positions.get(vertexId)
      if (position === undefined || !finiteVec3(position)) {
        complete = false
        break
      }
      localCorners.push(position)
    }
    if (!complete) {
      skippedFaces.push({ faceId: faceRef.faceId, reason: 'unsupported' })
      continue
    }
    const world = createNodeWorldMatrix(part, input.document)
    const corners = localCorners.map((corner) => toVector3(corner).applyMatrix4(world))
    const triangles: SurfaceTriangle[] = []
    for (let corner = 1; corner + 1 < corners.length; corner += 1) {
      const a = corners[0]
      const b = corners[corner]
      const c = corners[corner + 1]
      const cross = new THREE.Vector3().crossVectors(
        b.clone().sub(a),
        c.clone().sub(a),
      )
      const area = cross.length() / 2
      if (!Number.isFinite(area)) {
        triangles.length = 0
        break
      }
      if (area <= 0) continue
      triangles.push({
        a,
        b,
        c,
        area,
        normal: cross.normalize(),
        surfaceIndex: surfaceFaces.length,
      })
    }
    if (triangles.length === 0) {
      skippedFaces.push({ faceId: faceRef.faceId, reason: 'unsupported' })
      continue
    }
    const edges: Array<readonly [THREE.Vector3, THREE.Vector3]> = corners.map(
      (corner, cornerIndex) =>
        [corner, corners[(cornerIndex + 1) % corners.length]] as const,
    )
    const maxInwardDistance = faceInwardDistance(triangles, edges)
    if (boundaryMargin > 0 && maxInwardDistance < boundaryMargin) {
      skippedFaces.push({ faceId: faceRef.faceId, reason: 'tight' })
      continue
    }
    surfaceFaces.push({
      faceId: faceRef.faceId,
      triangles,
      edges,
      maxInwardDistance,
    })
  }

  const eligibleTriangles: SurfaceTriangle[] = []
  for (const face of surfaceFaces) {
    eligibleTriangles.push(...face.triangles)
  }
  const totalArea = eligibleTriangles.reduce(
    (sum, triangle) => sum + triangle.area,
    0,
  )
  if (eligibleTriangles.length === 0 || !(totalArea > 0) || !Number.isFinite(totalArea)) {
    return {
      ok: false,
      code: 'no-detail-faces',
      field: 'faceIds',
      message:
        skippedFaces.length === 0
          ? 'the selected faces have no measurable surface area for detail placement'
          : `no scope face can host a ${preset.label.toLowerCase()} at the requested clearance (skipped: ${skippedFaces
              .map((skipped) => `${skipped.faceId} (${skipped.reason})`)
              .join(', ')})`,
    }
  }

  const targetCount = Math.min(
    input.maxCount,
    Math.max(1, Math.ceil(totalArea * input.density)),
  )
  const cumulative: number[] = []
  {
    let running = 0
    for (const triangle of eligibleTriangles) {
      running += triangle.area
      cumulative.push(running)
    }
  }

  const nextUint32 = createSeededDetailUint32Stream(input.seed)
  const nextUnit = (): number => nextUint32() / 4294967295

  // G6: clearance-expanded keep-outs (identity when clearance absent/0,
  // so legacy plans are byte-identical apart from the new counter).
  const effectiveKeepOuts: SeededDetailBox[] = input.keepOuts.map((box) =>
    expandSeededDetailBox(box, input.keepOutClearance ?? 0),
  )
  let excludedByKeepOuts = 0

  const placements: SeededDetailPlacement[] = []
  const anchorWorlds: THREE.Vector3[] = []
  let totalAttempts = 0
  for (let step = 1; step <= targetCount; step += 1) {
    let placed = false
    for (let attempt = 0; attempt < MAX_DETAIL_ATTEMPTS_PER_COPY; attempt += 1) {
      totalAttempts += 1
      if (totalAttempts > MAX_DETAIL_ATTEMPTS_PER_COMMAND) {
        return {
          ok: false,
          code: 'distribute-placement-failed',
          field: 'density',
          message: `detail-preset exceeded ${MAX_DETAIL_ATTEMPTS_PER_COMMAND} placement attempts before placing copy ${step}; lower the density or clearance`,
        }
      }
      const pick = nextUnit() * totalArea
      let triangleIndex = cumulative.findIndex((boundary) => pick <= boundary)
      if (triangleIndex < 0) triangleIndex = eligibleTriangles.length - 1
      const triangle = eligibleTriangles[triangleIndex]
      const u1 = nextUnit()
      const u2 = nextUnit()
      const root = Math.sqrt(u1)
      const anchor = triangle.a
        .clone()
        .addScaledVector(
          triangle.b.clone().sub(triangle.a),
          root * (1 - u2),
        )
        .addScaledVector(triangle.c.clone().sub(triangle.a), root * u2)
      const face = surfaceFaces[triangle.surfaceIndex]
      if (face === undefined) {
        return {
          ok: false,
          code: 'distribute-placement-failed',
          field: 'density',
          message: 'detail-preset lost track of the sampled surface face',
        }
      }
      if (boundaryMargin > 0) {
        let nearest = Number.POSITIVE_INFINITY
        for (const [start, end] of face.edges) {
          nearest = Math.min(nearest, distancePointToSegment(anchor, start, end))
        }
        if (nearest < boundaryMargin) continue
      }
      if (effectiveKeepOuts.some((box) => insideBox(anchor, box))) {
        excludedByKeepOuts += 1
        continue
      }
      if (
        anchorSeparation > 0 &&
        anchorWorlds.some(
          (accepted) =>
            accepted.distanceToSquared(anchor) < anchorSeparation ** 2,
        )
      ) {
        continue
      }
      placements.push({
        faceId: face.faceId,
        anchor: fromVector3(anchor),
        normal: fromVector3(triangle.normal),
      })
      anchorWorlds.push(anchor)
      placed = true
      break
    }
    if (!placed) {
      return {
        ok: false,
        code: 'distribute-placement-failed',
        field: 'density',
        message: `detail-preset could not place copy ${step} within ${MAX_DETAIL_ATTEMPTS_PER_COPY} attempts (${totalAttempts} attempts used); the clearance, density or keep-outs may be unsatisfiable over the selected faces`,
      }
    }
  }

  const parentRecord = input.parentGroupId === null
    ? undefined
    : input.document.groups.find((group) => group.id === input.parentGroupId)
  const parentWorld = parentRecord === undefined
    ? new THREE.Matrix4()
    : createNodeWorldMatrix(parentRecord, input.document)
  const inverseParent = parentWorld.clone().invert()
  const parentQuaternion = new THREE.Quaternion()
  {
    const ignoredPosition = new THREE.Vector3()
    const ignoredScale = new THREE.Vector3()
    parentWorld.decompose(ignoredPosition, parentQuaternion, ignoredScale)
  }
  const parentScale = (() => {
    const elements = parentWorld.elements
    return (
      (new THREE.Vector3(elements[0], elements[1], elements[2]).length() +
        new THREE.Vector3(elements[4], elements[5], elements[6]).length() +
        new THREE.Vector3(elements[8], elements[9], elements[10]).length()) /
      3
    )
  })()
  const safeParentScale = parentScale > 0 && Number.isFinite(parentScale)
    ? parentScale
    : 1

  const parts: SeededDetailPartSpec[] = []
  const baseColor = input.baseColor ?? preset.baseColor
  const partName = (index: number): string => `${preset.label} ${index}`
  const localFrame = (placement: SeededDetailPlacement) => {
    const normal = toVector3(placement.normal)
    const alignRotation = shortestArcQuaternion(
      { x: 0, y: 1, z: 0 },
      fromVector3(normal),
    )
    const align = new THREE.Quaternion(
      alignRotation.x,
      alignRotation.y,
      alignRotation.z,
      alignRotation.w,
    )
    return {
      align,
      localRotation: cloneQuaternion(
        parentQuaternion.clone().invert().multiply(align).normalize(),
      ),
      anchor: toVector3(placement.anchor),
    }
  }
  const localPosition = (
    anchor: THREE.Vector3,
    align: THREE.Quaternion,
    offset: Vec3,
  ): Vec3 => {
    const world = anchor
      .clone()
      .add(toVector3(offset).applyQuaternion(align))
    return fromVector3(world.applyMatrix4(inverseParent))
  }
  const transformFor = (
    placement: SeededDetailPlacement,
    offset: Vec3,
  ): Transform => {
    const frame = localFrame(placement)
    return {
      position: localPosition(frame.anchor, frame.align, offset),
      rotation: frame.localRotation,
      scale: UNIT_SCALE,
      pivot: ZERO_VEC3,
    }
  }
  if (input.preset === 'vent') {
    placements.forEach((placement, placementIndex) => {
      const index = placementIndex + 1
      const plate = `${input.idPrefix}-${index}`
      parts.push({
        id: plate,
        name: partName(index),
        transform: transformFor(placement, ZERO_VEC3),
        baseColor,
        geometry: {
          kind: 'panel-plate',
          corners: plateCorners(
            0.8 * input.scale / safeParentScale,
            0.6 * input.scale / safeParentScale,
          ),
          normal: { x: 0, y: 1, z: 0 },
          thickness: 0.05 * input.scale / safeParentScale,
        },
      })
      for (let louver = 1; louver <= 3; louver += 1) {
        parts.push({
          id: `${plate}-louver-${louver}`,
          name: `${partName(index)} louver ${louver}`,
          transform: transformFor(placement, {
            x: 0,
            y: (0.05 + 0.015) * input.scale,
            z: (louver - 2) * 0.18 * input.scale,
          }),
          baseColor,
          geometry: {
            kind: 'primitive',
            primitive: 'box',
            scale: scaledVec3(
              { x: 0.62, y: 0.03, z: 0.06 },
              input.scale / safeParentScale,
            ),
          },
        })
      }
    })
  } else if (input.preset === 'access-cover') {
    placements.forEach((placement, placementIndex) => {
      const index = placementIndex + 1
      const plate = `${input.idPrefix}-${index}`
      parts.push({
        id: plate,
        name: partName(index),
        transform: transformFor(placement, ZERO_VEC3),
        baseColor,
        geometry: {
          kind: 'panel-plate',
          corners: plateCorners(
            0.7 * input.scale / safeParentScale,
            0.7 * input.scale / safeParentScale,
          ),
          normal: { x: 0, y: 1, z: 0 },
          thickness: 0.05 * input.scale / safeParentScale,
        },
      })
      parts.push({
        id: `${plate}-handle`,
        name: `${partName(index)} handle`,
        transform: transformFor(placement, {
          x: 0,
          y: (0.05 + 0.04) * input.scale,
          z: 0,
        }),
        baseColor,
        geometry: {
          kind: 'primitive',
          primitive: 'cylinder',
          segments: 8,
          scale: scaledVec3(
            { x: 0.14, y: 0.08, z: 0.14 },
            input.scale / safeParentScale,
          ),
        },
      })
    })
  } else if (input.preset === 'machinery') {
    placements.forEach((placement, placementIndex) => {
      const index = placementIndex + 1
      const housing = `${input.idPrefix}-${index}`
      parts.push({
        id: housing,
        name: partName(index),
        transform: transformFor(placement, {
          x: 0,
          y: 0.3 * input.scale,
          z: 0,
        }),
        baseColor,
        geometry: {
          kind: 'primitive',
          primitive: 'box',
          scale: scaledVec3(
            { x: 0.9, y: 0.6, z: 0.6 },
            input.scale / safeParentScale,
          ),
        },
      })
      parts.push({
        id: `${housing}-drum`,
        name: `${partName(index)} drum`,
        transform: transformFor(placement, {
          x: 0.55 * input.scale,
          y: 0.45 * input.scale,
          z: 0,
        }),
        baseColor,
        geometry: {
          kind: 'primitive',
          primitive: 'cylinder',
          segments: 8,
          scale: scaledVec3(
            { x: 0.36, y: 0.9, z: 0.36 },
            input.scale / safeParentScale,
          ),
        },
      })
    })
  } else {
    placements.forEach((placement, placementIndex) => {
      const index = placementIndex + 1
      parts.push({
        id: `${input.idPrefix}-${index}`,
        name: partName(index),
        transform: transformFor(placement, {
          x: 0,
          y: 0.08 * input.scale,
          z: 0,
        }),
        baseColor,
        geometry: {
          kind: 'primitive',
          primitive: 'box',
          scale: scaledVec3(
            { x: 0.16, y: 0.16, z: 0.16 },
            input.scale / safeParentScale,
          ),
        },
      })
    })
    for (let index = 0; index + 1 < placements.length; index += 1) {
      const from = placements[index]
      const to = placements[index + 1]
      const lift = 0.16 * input.scale
      const fromWorld = toVector3(from.anchor).add(
        toVector3(from.normal).multiplyScalar(lift),
      )
      const toWorld = toVector3(to.anchor).add(
        toVector3(to.normal).multiplyScalar(lift),
      )
      const fromLocal = fromWorld.clone().applyMatrix4(inverseParent)
      const toLocal = toWorld.clone().applyMatrix4(inverseParent)
      const delta = toLocal.clone().sub(fromLocal)
      const length = delta.length()
      const direction = delta.clone().divideScalar(length)
      const rotation = shortestArcQuaternion(
        { x: 0, y: 1, z: 0 },
        fromVector3(direction),
      )
      parts.push({
        id: `${input.idPrefix}-run-${index + 1}`,
        name: `${preset.label} ${index + 1}-${index + 2}`,
        transform: {
          position: fromVector3(fromLocal.clone().add(toLocal).multiplyScalar(0.5)),
          rotation,
          scale: {
            x: 0.08 / safeParentScale,
            y: length,
            z: 0.08 / safeParentScale,
          },
          pivot: ZERO_VEC3,
        },
        baseColor,
        geometry: {
          kind: 'primitive',
          primitive: 'cylinder',
          segments: 8,
          scale: UNIT_SCALE,
        },
      })
    }
  }

  let faceCount = 0
  let vertexCount = 0
  for (const part of parts) {
    const counts = detailGeometryCounts(part.geometry)
    faceCount += counts.faces
    vertexCount += counts.vertices
  }

  return {
    ok: true,
    preset: input.preset,
    targetCount,
    eligibleArea: totalArea,
    placements,
    skippedFaces,
    parts,
    totals: { parts: parts.length, faces: faceCount, vertices: vertexCount },
    excludedByKeepOuts,
  }
}

/** Flat plate corners centred on the local origin in the XZ plane (+Y normal). */
function plateCorners(width: number, depth: number): Vec3[] {
  return [
    { x: -width / 2, y: 0, z: -depth / 2 },
    { x: -width / 2, y: 0, z: depth / 2 },
    { x: width / 2, y: 0, z: depth / 2 },
    { x: width / 2, y: 0, z: -depth / 2 },
  ]
}

function detailGeometryCounts(geometry: SeededDetailPartGeometry): {
  vertices: number
  faces: number
} {
  if (geometry.kind === 'panel-plate') return { vertices: 8, faces: 6 }
  if (geometry.primitive === 'box') return { vertices: 8, faces: 6 }
  const segments = geometry.segments ?? 8
  return { vertices: segments * 2, faces: segments + 2 }
}

/** Build the ordinary editable parts described by a successful plan. */
export function materializeSeededDetailParts(
  plan: SeededDetailPlanSuccess,
  groupId: string,
): PartRecord[] {
  return plan.parts.map((spec) => {
    if (spec.geometry.kind === 'panel-plate') {
      return createPanelPlatePart({
        id: spec.id,
        name: spec.name,
        parentGroupId: groupId,
        transform: spec.transform,
        baseColor: spec.baseColor,
        corners: spec.geometry.corners,
        normal: spec.geometry.normal,
        thickness: spec.geometry.thickness,
      })
    }
    // Primitive geometry carries the planned size in `geometry.scale`; the
    // transform carries placement (and, for conduit runs, its own run scale).
    // Compose both componentwise exactly once so planned dimensions survive.
    const geometryScale = spec.geometry.scale
    const transformScale = spec.transform.scale
    return createPrimitivePart({
      id: spec.id,
      name: spec.name,
      kind: spec.geometry.primitive,
      parentGroupId: groupId,
      transform: {
        ...spec.transform,
        scale: {
          x: transformScale.x * geometryScale.x,
          y: transformScale.y * geometryScale.y,
          z: transformScale.z * geometryScale.z,
        },
      },
      baseColor: spec.baseColor,
      segments: spec.geometry.segments,
    })
  })
}

/** Build the empty output group that owns a plan's parts (one undo unit). */
export function createSeededDetailGroup(
  groupId: string,
  groupName: string,
  parentGroupId: string | null,
): GroupRecord {
  return createGroup({
    id: groupId,
    name: groupName,
    parentGroupId,
    transform: {
      position: ZERO_VEC3,
      rotation: IDENTITY_ROTATION,
      scale: UNIT_SCALE,
      pivot: ZERO_VEC3,
    },
  })
}
