/**
 * Pure loop-seam and boundary-motion report for a resolved shot over a GIF
 * presentation schedule (FL8.14).
 *
 * The report reads the committed document, clip, shot source and schedule
 * without mutating any of them and without adding or removing an output
 * sample. It compares the authored loop start and boundary, the actual last
 * displayed sample and first displayed sample, near-seam motion in output
 * time, projected target motion and lens changes. Deliberate cuts, ping-pong
 * turns and missing coverage (including an unavailable/occluded target) stay
 * distinct classifications rather than automatic repairs. Every tolerance is
 * reported and every finding is advisory: a seam is diagnosed, never fixed.
 */

import * as THREE from 'three'

import type { AnimationClip } from '../editor/animationTypes'
import type {
  PartRecord,
  ProjectDocument,
  Vec3,
} from '../editor/document'
import {
  clipPoseOverrides,
  resolveClipTracks,
} from '../editor/animationPose'
import { faceNormal, triangulateFace } from '../editor/faceGeometry'
import {
  createPartWorldMatrix,
  type PoseOverrideMap,
} from '../scene/sceneMath'
import { visiblePosedBounds } from './turntableFraming'
import type { GifDirection, GifSampleSchedule } from './gifPlan'
import {
  resolveShotSourceCamera,
  shotSourceKey,
  validateClipCameraCuts,
  type ResolvedShotCamera,
  type ShotCameraProjection,
  type ShotQuaternion,
  type ShotSource,
} from './shotResolution'

/** Advisory tolerances used when the caller does not override them. */
export interface ShotSeamTolerances {
  /** Max eye displacement between loop start and authored boundary (meters). */
  readonly positionMeters: number
  /** Max rotation difference between loop start and authored boundary (deg). */
  readonly rotationDegrees: number
  /** Max perspective vertical FOV difference (degrees). */
  readonly lensFovDegrees: number
  /** Max orthographic frustum-height difference (world units). */
  readonly lensOrthoHeight: number
  /** Max normalized framing-shift difference (full frame widths/heights). */
  readonly framingShift: number
  /** Max projected target displacement (output pixels). */
  readonly projectedTargetPixels: number
  /** Max eye-velocity jump across the seam (meters per output second). */
  readonly velocityMetersPerSecond: number
  /** Max angular-velocity jump across the seam (degrees per output second). */
  readonly angularVelocityDegreesPerSecond: number
}

export const DEFAULT_SHOT_SEAM_TOLERANCES: ShotSeamTolerances = {
  positionMeters: 1e-4,
  rotationDegrees: 0.05,
  lensFovDegrees: 0.01,
  lensOrthoHeight: 1e-4,
  framingShift: 1e-4,
  projectedTargetPixels: 1,
  velocityMetersPerSecond: 1e-3,
  angularVelocityDegreesPerSecond: 0.1,
}

/** Optional target tracked in screen space. Defaults to visible subject center. */
export type ShotSeamTarget =
  | { readonly kind: 'subject' }
  | {
      readonly kind: 'point'
      readonly position: Vec3
      /** Test line-of-sight against visible posed geometry. Defaults true. */
      readonly checkOcclusion?: boolean
    }
  | {
      readonly kind: 'part'
      readonly partId: string
      /** Test line-of-sight against visible posed geometry. Defaults true. */
      readonly checkOcclusion?: boolean
    }

export interface ShotSeamReportInput {
  readonly document: ProjectDocument
  readonly clip: AnimationClip
  readonly source: ShotSource
  readonly schedule: GifSampleSchedule
  readonly width: number
  readonly height: number
  readonly hiddenPartIds?: ReadonlySet<string>
  readonly target?: ShotSeamTarget
  readonly tolerances?: Partial<ShotSeamTolerances>
  /**
   * Source frames carrying a deliberate cut (future hard-cut lane). A cut at
   * the loop start/boundary is classified separately from missing coverage.
   */
  readonly cuts?: readonly number[]
}

export type ShotSeamSampleRole =
  | 'last-displayed'
  | 'boundary'
  | 'first-displayed'
  | 'authored-start'
  | 'previous-displayed'
  | 'second-displayed'

export type ShotSeamProjectionState =
  | 'available'
  | 'behind-camera'
  | 'outside-clip'
  | 'hidden-target'
  | 'occluded-target'
  | 'missing-target'
  | 'no-visible-subject'

export interface ShotSeamTargetProjection {
  readonly state: ShotSeamProjectionState
  readonly available: boolean
  /** Normalized frame coordinates: 0 left/top, 1 right/bottom. */
  readonly normalizedX: number | null
  readonly normalizedY: number | null
  readonly pixelX: number | null
  readonly pixelY: number | null
  readonly ndcX: number | null
  readonly ndcY: number | null
  /** View-space depth (negative in front of the camera). */
  readonly viewDepth: number | null
  readonly insideFrame: boolean
  readonly world: Vec3 | null
}

export interface ShotSeamSample {
  readonly role: ShotSeamSampleRole
  readonly sourceFrame: number
  /** Shot source identity (`camera:<id>[:animated]` or `viewport`). */
  readonly sourceId: string
  /** Stable sample provenance: `<sourceId>@frame:<sourceFrame>`. */
  readonly sampleId: string
  readonly frameId: string
  readonly cameraId: string | null
  /** Schedule index when this source frame is displayed, else null. */
  readonly sampleIndex: number | null
  readonly displayed: boolean
  readonly startSeconds: number | null
  readonly durationSeconds: number | null
  readonly projection: ShotCameraProjection
  readonly eye: Vec3
  readonly target: Vec3
  readonly rotation: ShotQuaternion
  readonly fovDegrees: number | null
  readonly orthoHeight: number | null
  readonly shift: { readonly x: number; readonly y: number }
  readonly projectedTarget: ShotSeamTargetProjection
}

export interface ShotSeamLensDelta {
  readonly changed: boolean
  readonly projectionChanged: boolean
  readonly fovDegreesDelta: number | null
  readonly orthoHeightDelta: number | null
  readonly shiftXDelta: number
  readonly shiftYDelta: number
}

export interface ShotSeamTargetDisplacement {
  readonly pixels: number | null
  readonly unavailableReason: ShotSeamProjectionState | null
}

export interface ShotSeamPoseDelta {
  readonly eyeDistance: number
  readonly targetDistance: number
  readonly rotationDegrees: number
  readonly lens: ShotSeamLensDelta
  readonly projectedTarget: ShotSeamTargetDisplacement
}

export interface ShotSeamVelocity {
  readonly fromRole: ShotSeamSampleRole
  readonly toRole: ShotSeamSampleRole
  readonly elapsedSeconds: number
  readonly eyeVelocity: Vec3
  readonly eyeSpeed: number
  readonly angularVelocityDegreesPerSecond: Vec3
  readonly angularSpeedDegreesPerSecond: number
  readonly targetVelocityPixelsPerSecond: {
    readonly x: number
    readonly y: number
    readonly speed: number
  } | null
}

export interface ShotSeamMotion {
  readonly incoming: ShotSeamVelocity | null
  readonly wrap: ShotSeamVelocity | null
  readonly outgoing: ShotSeamVelocity | null
  readonly eyeVelocityJump: number | null
  readonly angularVelocityJump: number | null
  readonly targetVelocityJumpPixelsPerSecond: number | null
}

export interface ShotSeamSamples {
  readonly lastDisplayed: ShotSeamSample | null
  readonly boundary: ShotSeamSample | null
  readonly firstDisplayed: ShotSeamSample | null
  readonly authoredStart: ShotSeamSample | null
  readonly previousDisplayed: ShotSeamSample | null
  readonly secondDisplayed: ShotSeamSample | null
}

export type ShotSeamKind =
  | 'loop'
  | 'one-shot'
  | 'ping-pong-turn'
  | 'deliberate-cut'
  | 'missing-coverage'

export type ShotSeamIssueCode =
  | 'camera-position-jump'
  | 'camera-rotation-jump'
  | 'lens-discontinuity'
  | 'projected-target-shift'
  | 'velocity-jump'
  | 'deliberate-cut'
  | 'ping-pong-turn'
  | 'missing-coverage'

export interface ShotSeamIssue {
  readonly code: ShotSeamIssueCode
  /** Every finding is advisory; no automatic repair or edit is implied. */
  readonly advisory: true
  readonly detail: string
  readonly measured: number | null
  readonly tolerance: number | null
}

export interface ShotSeamReport {
  readonly available: boolean
  readonly reason: string | null
  readonly advisory: true
  readonly seamKind: ShotSeamKind
  readonly sourceId: string
  readonly clipId: string
  readonly repeat: boolean
  readonly direction: GifDirection
  readonly authoredStartFrame: number
  readonly authoredBoundaryFrame: number
  readonly scheduleSampleCount: number
  /** True when the authored boundary frame is part of displayed samples. */
  readonly boundaryDisplayed: boolean
  /** True when a repeat schedule intentionally omits the authored boundary. */
  readonly boundaryOmitted: boolean
  readonly tolerances: ShotSeamTolerances
  readonly samples: ShotSeamSamples
  /** Authored range start vs authored loop boundary. */
  readonly startToBoundary: ShotSeamPoseDelta | null
  /** Actual last displayed sample vs first displayed sample (viewer wrap). */
  readonly displayedSeam: ShotSeamPoseDelta | null
  readonly motion: ShotSeamMotion | null
  readonly issues: readonly ShotSeamIssue[]
}

function resolveTolerances(
  overrides: Partial<ShotSeamTolerances> | undefined,
): ShotSeamTolerances {
  if (overrides === undefined) {
    return DEFAULT_SHOT_SEAM_TOLERANCES
  }
  const keys = Object.keys(DEFAULT_SHOT_SEAM_TOLERANCES) as Array<
    keyof ShotSeamTolerances
  >
  const resolved: Record<string, number> = {}
  for (const key of keys) {
    const value = overrides[key] ?? DEFAULT_SHOT_SEAM_TOLERANCES[key]
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError(
        `Shot seam tolerance "${key}" must be finite and non-negative; received ${String(value)}.`,
      )
    }
    resolved[key] = value
  }
  return resolved as unknown as ShotSeamTolerances
}

function vec3(x: number, y: number, z: number): Vec3 {
  return { x, y, z }
}

function copyVec3(value: Vec3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function distance(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

function quaternionOf(value: ShotQuaternion): THREE.Quaternion {
  const q = new THREE.Quaternion(value.x, value.y, value.z, value.w)
  const length = q.length()
  if (!(length > 1e-12) || !Number.isFinite(length)) {
    return new THREE.Quaternion()
  }
  return q.normalize()
}

function shotQuaternionOf(value: THREE.Quaternion): ShotQuaternion {
  const q = value.clone()
  const length = q.length()
  if (length > 1e-12 && Number.isFinite(length)) {
    q.normalize()
  } else {
    q.copy(new THREE.Quaternion())
  }
  return { x: q.x, y: q.y, z: q.z, w: q.w }
}

function quaternionDeltaDegrees(
  left: ShotQuaternion,
  right: ShotQuaternion,
): number {
  const qLeft = quaternionOf(left)
  const qRight = quaternionOf(right)
  const dot = Math.min(
    1,
    Math.max(0, Math.abs(qLeft.dot(qRight))),
  )
  return THREE.MathUtils.radToDeg(2 * Math.acos(dot))
}

/**
 * World rotation delta from `from` to `to` as an axis-angle degree vector.
 * Sign-equivalent quaternions (`q` and `-q`) produce zero.
 */
function angularDeltaVectorDegrees(
  from: ShotQuaternion,
  to: ShotQuaternion,
): Vec3 {
  const qFrom = quaternionOf(from)
  const qTo = quaternionOf(to)
  const relative = qTo.clone().multiply(qFrom.invert())
  if (relative.w < 0) {
    relative.set(-relative.x, -relative.y, -relative.z, -relative.w)
  }
  relative.normalize()
  const sinHalf = Math.hypot(relative.x, relative.y, relative.z)
  if (sinHalf <= 1e-12) {
    return vec3(0, 0, 0)
  }
  const angle = 2 * Math.atan2(sinHalf, Math.min(1, Math.max(-1, relative.w)))
  const degrees = THREE.MathUtils.radToDeg(angle)
  const scale = degrees / sinHalf
  return vec3(
    relative.x * scale,
    relative.y * scale,
    relative.z * scale,
  )
}

function vectorDistance(a: Vec3, b: Vec3): number {
  return distance(a, b)
}

function cameraFramingShift(camera: ResolvedShotCamera['camera']): {
  x: number
  y: number
} {
  const view = (
    camera as unknown as {
      view?: {
        readonly fullWidth: number
        readonly fullHeight: number
        readonly offsetX: number
        readonly offsetY: number
      } | null
    }
  ).view
  if (
    view === null ||
    view === undefined ||
    !Number.isFinite(view.fullWidth) ||
    view.fullWidth <= 0 ||
    !Number.isFinite(view.fullHeight) ||
    view.fullHeight <= 0
  ) {
    return { x: 0, y: 0 }
  }
  return {
    x: -view.offsetX / view.fullWidth,
    y: view.offsetY / view.fullHeight,
  }
}

function unavailableTarget(
  state: ShotSeamProjectionState,
  world: Vec3 | null,
): ShotSeamTargetProjection {
  return {
    state,
    available: false,
    normalizedX: null,
    normalizedY: null,
    pixelX: null,
    pixelY: null,
    ndcX: null,
    ndcY: null,
    viewDepth: null,
    insideFrame: false,
    world,
  }
}

function projectTarget(
  resolved: ResolvedShotCamera,
  width: number,
  height: number,
  world: Vec3,
): ShotSeamTargetProjection {
  if (
    ![world.x, world.y, world.z].every((component) => Number.isFinite(component))
  ) {
    return unavailableTarget('no-visible-subject', null)
  }
  const view = new THREE.Matrix4().fromArray([...resolved.viewMatrix])
  const projection = new THREE.Matrix4().fromArray([
    ...resolved.projectionMatrix,
  ])
  const viewPoint = new THREE.Vector3(world.x, world.y, world.z).applyMatrix4(
    view,
  )
  if (!(viewPoint.z < -1e-9)) {
    return {
      ...unavailableTarget('behind-camera', copyVec3(world)),
      viewDepth: viewPoint.z,
    }
  }
  const clip = new THREE.Vector4(world.x, world.y, world.z, 1)
    .applyMatrix4(view)
    .applyMatrix4(projection)
  if (!Number.isFinite(clip.w) || clip.w <= 1e-9) {
    return {
      ...unavailableTarget('behind-camera', copyVec3(world)),
      viewDepth: viewPoint.z,
    }
  }
  const ndcX = clip.x / clip.w
  const ndcY = clip.y / clip.w
  const ndcZ = clip.z / clip.w
  if (
    ![ndcX, ndcY, ndcZ].every((component) => Number.isFinite(component)) ||
    ndcZ < -1 ||
    ndcZ > 1
  ) {
    return {
      ...unavailableTarget('outside-clip', copyVec3(world)),
      viewDepth: viewPoint.z,
    }
  }
  const normalizedX = (ndcX + 1) / 2
  const normalizedY = (1 - ndcY) / 2
  return {
    state: 'available',
    available: true,
    normalizedX,
    normalizedY,
    pixelX: normalizedX * width,
    pixelY: normalizedY * height,
    ndcX,
    ndcY,
    viewDepth: viewPoint.z,
    insideFrame:
      ndcX >= -1 && ndcX <= 1 && ndcY >= -1 && ndcY <= 1 && ndcZ >= -1 && ndcZ <= 1,
    world: copyVec3(world),
  }
}

function targetWorldPoint(
  document: ProjectDocument,
  hiddenPartIds: ReadonlySet<string>,
  poses: PoseOverrideMap,
  target: ShotSeamTarget,
  staticSubject: { computed: boolean; value: Vec3 | null },
  hasTracks: boolean,
): {
  readonly world: Vec3 | null
  readonly unavailable: ShotSeamProjectionState | null
  readonly targetPartId: string | null
  readonly occlusionTest: boolean
} {
  if (target.kind === 'subject') {
    if (!hasTracks && staticSubject.computed) {
      return {
        world: staticSubject.value === null ? null : copyVec3(staticSubject.value),
        unavailable:
          staticSubject.value === null ? 'no-visible-subject' : null,
        targetPartId: null,
        occlusionTest: false,
      }
    }
    const bounds = visiblePosedBounds(document, hiddenPartIds, poses)
    if (bounds === null) {
      if (!hasTracks) {
        staticSubject.computed = true
        staticSubject.value = null
      }
      return {
        world: null,
        unavailable: 'no-visible-subject',
        targetPartId: null,
        occlusionTest: false,
      }
    }
    const center = bounds.getCenter(new THREE.Vector3())
    const world = vec3(center.x, center.y, center.z)
    if (!hasTracks) {
      staticSubject.computed = true
      staticSubject.value = copyVec3(world)
    }
    return {
      world,
      unavailable: null,
      targetPartId: null,
      occlusionTest: false,
    }
  }
  if (target.kind === 'point') {
    if (![target.position.x, target.position.y, target.position.z].every(Number.isFinite)) {
      return {
        world: null,
        unavailable: 'no-visible-subject',
        targetPartId: null,
        occlusionTest: false,
      }
    }
    return {
      world: copyVec3(target.position),
      unavailable: null,
      targetPartId: null,
      occlusionTest: target.checkOcclusion !== false,
    }
  }
  const part = document.parts.find((candidate) => candidate.id === target.partId)
  if (part === undefined) {
    return {
      world: null,
      unavailable: 'missing-target',
      targetPartId: null,
      occlusionTest: false,
    }
  }
  if (hiddenPartIds.has(part.id)) {
    return {
      world: null,
      unavailable: 'hidden-target',
      targetPartId: part.id,
      occlusionTest: false,
    }
  }
  const world = partCenterWorld(part, document, poses)
  if (world === null) {
    return {
      world: null,
      unavailable: 'missing-target',
      targetPartId: part.id,
      occlusionTest: false,
    }
  }
  return {
    world,
    unavailable: null,
    targetPartId: part.id,
    occlusionTest: target.checkOcclusion !== false,
  }
}

function partCenterWorld(
  part: PartRecord,
  document: ProjectDocument,
  poses: PoseOverrideMap,
): Vec3 | null {
  const matrix = createPartWorldMatrix(part, document, poses)
  const point = new THREE.Vector3()
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  let count = 0
  for (const vertex of part.mesh.vertices) {
    point
      .set(vertex.position.x, vertex.position.y, vertex.position.z)
      .applyMatrix4(matrix)
    if (![point.x, point.y, point.z].every(Number.isFinite)) {
      continue
    }
    count += 1
    minX = Math.min(minX, point.x)
    minY = Math.min(minY, point.y)
    minZ = Math.min(minZ, point.z)
    maxX = Math.max(maxX, point.x)
    maxY = Math.max(maxY, point.y)
    maxZ = Math.max(maxZ, point.z)
  }
  if (count === 0) {
    return null
  }
  return vec3((minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2)
}

interface WorldTriangle {
  readonly a: THREE.Vector3
  readonly b: THREE.Vector3
  readonly c: THREE.Vector3
}

function segmentIntersectsBox(
  origin: THREE.Vector3,
  direction: THREE.Vector3,
  min: THREE.Vector3,
  max: THREE.Vector3,
): boolean {
  let tMin = 0
  let tMax = 1
  const axes = ['x', 'y', 'z'] as const
  for (const axis of axes) {
    const o = origin[axis]
    const d = direction[axis]
    const lo = min[axis]
    const hi = max[axis]
    if (Math.abs(d) <= 1e-15) {
      if (o < lo || o > hi) {
        return false
      }
      continue
    }
    let near = (lo - o) / d
    let far = (hi - o) / d
    if (near > far) {
      ;[near, far] = [far, near]
    }
    tMin = Math.max(tMin, near)
    tMax = Math.min(tMax, far)
    if (tMin > tMax) {
      return false
    }
  }
  return tMax >= 0 && tMin <= 1
}

function segmentHitsTriangle(
  origin: THREE.Vector3,
  direction: THREE.Vector3,
  triangle: WorldTriangle,
): boolean {
  const edge1 = triangle.b.clone().sub(triangle.a)
  const edge2 = triangle.c.clone().sub(triangle.a)
  const pvec = direction.clone().cross(edge2)
  const det = edge1.dot(pvec)
  if (Math.abs(det) < 1e-12) {
    return false
  }
  const invDet = 1 / det
  const tvec = origin.clone().sub(triangle.a)
  const u = tvec.dot(pvec) * invDet
  if (u < 0 || u > 1) {
    return false
  }
  const qvec = tvec.clone().cross(edge1)
  const v = direction.dot(qvec) * invDet
  if (v < 0 || u + v > 1) {
    return false
  }
  const t = edge2.dot(qvec) * invDet
  return t > 1e-6 && t < 1 - 1e-6
}

function targetOccluded(
  document: ProjectDocument,
  hiddenPartIds: ReadonlySet<string>,
  poses: PoseOverrideMap,
  targetPartId: string | null,
  origin: Vec3,
  target: Vec3,
): boolean {
  const rayOrigin = new THREE.Vector3(origin.x, origin.y, origin.z)
  const rayDirection = new THREE.Vector3(
    target.x - origin.x,
    target.y - origin.y,
    target.z - origin.z,
  )
  if (rayDirection.lengthSq() <= 1e-18) {
    return false
  }

  for (const part of document.parts) {
    if (hiddenPartIds.has(part.id) || part.id === targetPartId) {
      continue
    }
    const matrix = createPartWorldMatrix(part, document, poses)
    const localById = new Map(
      part.mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const),
    )
    const points = new Map(
      part.mesh.vertices.map((vertex) => [
        vertex.id,
        new THREE.Vector3(
          vertex.position.x,
          vertex.position.y,
          vertex.position.z,
        ).applyMatrix4(matrix),
      ]),
    )
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let minZ = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    let maxZ = Number.NEGATIVE_INFINITY
    for (const point of points.values()) {
      minX = Math.min(minX, point.x)
      minY = Math.min(minY, point.y)
      minZ = Math.min(minZ, point.z)
      maxX = Math.max(maxX, point.x)
      maxY = Math.max(maxY, point.y)
      maxZ = Math.max(maxZ, point.z)
    }
    if (!Number.isFinite(minX)) {
      continue
    }
    if (
      !segmentIntersectsBox(
        rayOrigin,
        rayDirection,
        new THREE.Vector3(minX, minY, minZ),
        new THREE.Vector3(maxX, maxY, maxZ),
      )
    ) {
      continue
    }
    for (const face of part.mesh.faces) {
      const corners: Vec3[] = []
      let complete = true
      for (const vertexId of face.vertexIds) {
        const position = localById.get(vertexId)
        if (position === undefined) {
          complete = false
          break
        }
        corners.push(position)
      }
      if (!complete || corners.length < 3) {
        continue
      }
      const normal = faceNormal(corners, 1e-12)
      if (normal === null) {
        continue
      }
      for (const indices of triangulateFace(corners, normal)) {
        const a = points.get(face.vertexIds[indices[0]])
        const b = points.get(face.vertexIds[indices[1]])
        const c = points.get(face.vertexIds[indices[2]])
        if (a === undefined || b === undefined || c === undefined) {
          continue
        }
        if (
          segmentHitsTriangle(rayOrigin, rayDirection, {
            a,
            b,
            c,
          })
        ) {
          return true
        }
      }
    }
  }
  return false
}

function readVec3(value: { x: number; y: number; z: number }): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function lensDelta(
  from: ShotSeamSample,
  to: ShotSeamSample,
  tolerances: ShotSeamTolerances,
): ShotSeamLensDelta {
  const projectionChanged = from.projection !== to.projection
  const fovDegreesDelta =
    from.fovDegrees !== null && to.fovDegrees !== null
      ? Math.abs(from.fovDegrees - to.fovDegrees)
      : null
  const orthoHeightDelta =
    from.orthoHeight !== null && to.orthoHeight !== null
      ? Math.abs(from.orthoHeight - to.orthoHeight)
      : null
  const shiftXDelta = Math.abs(from.shift.x - to.shift.x)
  const shiftYDelta = Math.abs(from.shift.y - to.shift.y)
  const changed =
    projectionChanged ||
    (fovDegreesDelta !== null && fovDegreesDelta > tolerances.lensFovDegrees) ||
    (orthoHeightDelta !== null &&
      orthoHeightDelta > tolerances.lensOrthoHeight) ||
    shiftXDelta > tolerances.framingShift ||
    shiftYDelta > tolerances.framingShift
  return {
    changed,
    projectionChanged,
    fovDegreesDelta,
    orthoHeightDelta,
    shiftXDelta,
    shiftYDelta,
  }
}

function targetDisplacement(
  from: ShotSeamSample,
  to: ShotSeamSample,
): ShotSeamTargetDisplacement {
  if (!from.projectedTarget.available) {
    return {
      pixels: null,
      unavailableReason: from.projectedTarget.state,
    }
  }
  if (!to.projectedTarget.available) {
    return {
      pixels: null,
      unavailableReason: to.projectedTarget.state,
    }
  }
  const dx = from.projectedTarget.pixelX! - to.projectedTarget.pixelX!
  const dy = from.projectedTarget.pixelY! - to.projectedTarget.pixelY!
  return {
    pixels: Math.hypot(dx, dy),
    unavailableReason: null,
  }
}

function poseDelta(
  from: ShotSeamSample,
  to: ShotSeamSample,
  tolerances: ShotSeamTolerances,
): ShotSeamPoseDelta {
  return {
    eyeDistance: distance(from.eye, to.eye),
    targetDistance: distance(from.target, to.target),
    rotationDegrees: quaternionDeltaDegrees(from.rotation, to.rotation),
    lens: lensDelta(from, to, tolerances),
    projectedTarget: targetDisplacement(from, to),
  }
}

function velocityBetween(
  from: ShotSeamSample,
  to: ShotSeamSample,
  elapsedSeconds: number,
): ShotSeamVelocity | null {
  if (!(elapsedSeconds > 0) || !Number.isFinite(elapsedSeconds)) {
    return null
  }
  const eyeVelocity = vec3(
    (to.eye.x - from.eye.x) / elapsedSeconds,
    (to.eye.y - from.eye.y) / elapsedSeconds,
    (to.eye.z - from.eye.z) / elapsedSeconds,
  )
  const angular = angularDeltaVectorDegrees(from.rotation, to.rotation)
  const angularVelocityDegreesPerSecond = vec3(
    angular.x / elapsedSeconds,
    angular.y / elapsedSeconds,
    angular.z / elapsedSeconds,
  )
  let targetVelocityPixelsPerSecond:
    | { readonly x: number; readonly y: number; readonly speed: number }
    | null = null
  if (
    from.projectedTarget.available &&
    to.projectedTarget.available
  ) {
    const x =
      (to.projectedTarget.pixelX! - from.projectedTarget.pixelX!) /
      elapsedSeconds
    const y =
      (to.projectedTarget.pixelY! - from.projectedTarget.pixelY!) /
      elapsedSeconds
    targetVelocityPixelsPerSecond = { x, y, speed: Math.hypot(x, y) }
  }
  return {
    fromRole: from.role,
    toRole: to.role,
    elapsedSeconds,
    eyeVelocity,
    eyeSpeed: Math.hypot(eyeVelocity.x, eyeVelocity.y, eyeVelocity.z),
    angularVelocityDegreesPerSecond,
    angularSpeedDegreesPerSecond: Math.hypot(
      angularVelocityDegreesPerSecond.x,
      angularVelocityDegreesPerSecond.y,
      angularVelocityDegreesPerSecond.z,
    ),
    targetVelocityPixelsPerSecond,
  }
}

function eyeVelocityJump(
  incoming: ShotSeamVelocity | null,
  outgoing: ShotSeamVelocity | null,
  wrap: ShotSeamVelocity | null,
): number | null {
  const deltas: number[] = []
  const addPair = (left: ShotSeamVelocity | null, right: ShotSeamVelocity | null) => {
    if (left === null || right === null) {
      return
    }
    deltas.push(
      vectorDistance(left.eyeVelocity, right.eyeVelocity),
    )
  }
  addPair(incoming, outgoing)
  addPair(wrap, incoming)
  addPair(wrap, outgoing)
  if (deltas.length === 0) {
    return null
  }
  return Math.max(...deltas)
}

function angularVelocityJump(
  incoming: ShotSeamVelocity | null,
  outgoing: ShotSeamVelocity | null,
  wrap: ShotSeamVelocity | null,
): number | null {
  const deltas: number[] = []
  const addPair = (left: ShotSeamVelocity | null, right: ShotSeamVelocity | null) => {
    if (left === null || right === null) {
      return
    }
    deltas.push(
      vectorDistance(
        left.angularVelocityDegreesPerSecond,
        right.angularVelocityDegreesPerSecond,
      ),
    )
  }
  addPair(incoming, outgoing)
  addPair(wrap, incoming)
  addPair(wrap, outgoing)
  if (deltas.length === 0) {
    return null
  }
  return Math.max(...deltas)
}

function targetVelocityJump(
  incoming: ShotSeamVelocity | null,
  outgoing: ShotSeamVelocity | null,
  wrap: ShotSeamVelocity | null,
): number | null {
  const deltas: number[] = []
  const addPair = (left: ShotSeamVelocity | null, right: ShotSeamVelocity | null) => {
    if (
      left === null ||
      right === null ||
      left.targetVelocityPixelsPerSecond === null ||
      right.targetVelocityPixelsPerSecond === null
    ) {
      return
    }
    deltas.push(
      Math.hypot(
        left.targetVelocityPixelsPerSecond.x -
          right.targetVelocityPixelsPerSecond.x,
        left.targetVelocityPixelsPerSecond.y -
          right.targetVelocityPixelsPerSecond.y,
      ),
    )
  }
  addPair(incoming, outgoing)
  addPair(wrap, incoming)
  addPair(wrap, outgoing)
  if (deltas.length === 0) {
    return null
  }
  return Math.max(...deltas)
}

interface FrameEvaluation {
  readonly resolved: ResolvedShotCamera
  readonly rotation: ShotQuaternion
  readonly shift: { readonly x: number; readonly y: number }
  readonly projectedTarget: ShotSeamTargetProjection
}

function emptySamples(): ShotSeamSamples {
  return {
    lastDisplayed: null,
    boundary: null,
    firstDisplayed: null,
    authoredStart: null,
    previousDisplayed: null,
    secondDisplayed: null,
  }
}

function unavailableReport(input: {
  readonly document: ProjectDocument
  readonly clip: AnimationClip
  readonly source: ShotSource
  readonly schedule: GifSampleSchedule
  readonly tolerances: ShotSeamTolerances
  readonly reason: string
  readonly issues?: readonly ShotSeamIssue[]
}): ShotSeamReport {
  const sourceId = shotSourceKey(input.source)
  const sampleFrames = input.schedule.samples.map((sample) => sample.sourceFrame)
  const boundaryDisplayed = sampleFrames.includes(input.schedule.endFrame)
  return {
    available: false,
    reason: input.reason,
    advisory: true,
    seamKind: 'missing-coverage',
    sourceId,
    clipId: input.clip.id,
    repeat: input.schedule.repeat,
    direction: input.schedule.direction,
    authoredStartFrame: input.schedule.startFrame,
    authoredBoundaryFrame: input.schedule.endFrame,
    scheduleSampleCount: input.schedule.samples.length,
    boundaryDisplayed,
    boundaryOmitted: input.schedule.repeat && !boundaryDisplayed,
    tolerances: input.tolerances,
    samples: emptySamples(),
    startToBoundary: null,
    displayedSeam: null,
    motion: null,
    issues:
      input.issues ?? [
        {
          code: 'missing-coverage',
          advisory: true,
          detail: input.reason,
          measured: null,
          tolerance: null,
        },
      ],
  }
}

/**
 * Build one pure seam report over a resolved shot and presentation schedule.
 * Never mutates the document, clip, source or schedule, never adds an output
 * frame and never closes or repairs a seam.
 */
export function planShotSeamReport(input: ShotSeamReportInput): ShotSeamReport {
  const { document, clip, source, schedule } = input
  const tolerances = resolveTolerances(input.tolerances)
  const sourceId = shotSourceKey(source)

  if (!Number.isSafeInteger(schedule.startFrame) || schedule.startFrame < 0) {
    throw new RangeError(
      `Shot seam schedule start must be a non-negative integer; received ${String(schedule.startFrame)}.`,
    )
  }
  if (!Number.isSafeInteger(schedule.endFrame) || schedule.endFrame <= schedule.startFrame) {
    throw new RangeError(
      `Shot seam schedule end must be an integer greater than start; received ${String(schedule.endFrame)}.`,
    )
  }
  if (
    !Number.isFinite(input.width) ||
    input.width <= 0 ||
    !Number.isFinite(input.height) ||
    input.height <= 0
  ) {
    throw new RangeError('Shot seam output dimensions must be finite and positive.')
  }
  if (source.kind === 'fit') {
    return unavailableReport({
      document,
      clip,
      source,
      schedule,
      tolerances,
      reason:
        'Legacy Fit whole animation has no single resolved shot camera; seam report requires an explicit view or saved camera.',
    })
  }

  const hiddenPartIds = input.hiddenPartIds ?? new Set<string>()
  const target: ShotSeamTarget = input.target ?? { kind: 'subject' }
  const tracks = resolveClipTracks(document, clip)
  const hasTracks = tracks.length > 0
  const restBounds =
    source.kind === 'camera'
      ? visiblePosedBounds(document, new Set<string>(), undefined)
      : null
  const frameCache = new Map<number, FrameEvaluation>()
  const staticSubject: { computed: boolean; value: Vec3 | null } = {
    computed: false,
    value: null,
  }

  const evaluateFrame = (frame: number): FrameEvaluation => {
    const cached = frameCache.get(frame)
    if (cached !== undefined) {
      return cached
    }
    const resolved = resolveShotSourceCamera(source, {
      document,
      width: input.width,
      height: input.height,
      ...(source.kind === 'camera' && restBounds !== null
        ? { clipBounds: restBounds }
        : {}),
      clip,
      frame,
    })
    if (resolved === null) {
      throw new Error('Shot seam report requires a resolved shot camera.')
    }
    // R4 (1.17 repair): composed sampling (nested → base → layers →
    // constraints); `tracks` above still validates + counts authored keys.
    const poses = clipPoseOverrides(document, clip, frame)
    const targetWorld = targetWorldPoint(
      document,
      hiddenPartIds,
      poses,
      target,
      staticSubject,
      hasTracks,
    )
    let projectedTarget: ShotSeamTargetProjection
    if (targetWorld.unavailable !== null || targetWorld.world === null) {
      projectedTarget = unavailableTarget(
        targetWorld.unavailable ?? 'no-visible-subject',
        targetWorld.world,
      )
    } else {
      projectedTarget = projectTarget(
        resolved,
        input.width,
        input.height,
        targetWorld.world,
      )
      if (
        projectedTarget.available &&
        targetWorld.occlusionTest &&
        targetOccluded(
          document,
          hiddenPartIds,
          poses,
          targetWorld.targetPartId,
          resolved.position,
          targetWorld.world,
        )
      ) {
        projectedTarget = {
          ...unavailableTarget('occluded-target', targetWorld.world),
          viewDepth: projectedTarget.viewDepth,
        }
      }
    }
    const evaluation: FrameEvaluation = {
      resolved,
      rotation: shotQuaternionOf(resolved.camera.quaternion),
      shift: cameraFramingShift(resolved.camera),
      projectedTarget,
    }
    frameCache.set(frame, evaluation)
    return evaluation
  }

  const sourceFrames = schedule.samples.map((sample) => sample.sourceFrame)
  const makeSample = (
    role: ShotSeamSampleRole,
    frame: number,
    sampleIndexHint?: number,
  ): ShotSeamSample => {
    const evaluation = evaluateFrame(frame)
    const resolved = evaluation.resolved
    const sampleIndex =
      sampleIndexHint !== undefined
        ? sampleIndexHint
        : sourceFrames.indexOf(frame)
    const scheduleSample =
      sampleIndex >= 0 ? schedule.samples[sampleIndex] : undefined
    return {
      role,
      sourceFrame: frame,
      sourceId,
      sampleId: `${sourceId}@frame:${frame}`,
      frameId: `frame:${frame}`,
      cameraId: resolved.kind === 'camera' ? resolved.cameraId ?? null : null,
      sampleIndex: scheduleSample === undefined ? null : sampleIndex,
      displayed: scheduleSample !== undefined,
      startSeconds: scheduleSample?.startSeconds ?? null,
      durationSeconds: scheduleSample?.durationSeconds ?? null,
      projection: resolved.projection,
      eye: readVec3(resolved.position),
      target: readVec3(resolved.target),
      rotation: evaluation.rotation,
      fovDegrees: resolved.fovDegrees,
      orthoHeight: resolved.orthoHeight,
      shift: { x: evaluation.shift.x, y: evaluation.shift.y },
      projectedTarget: evaluation.projectedTarget,
    }
  }

  const samplesCount = schedule.samples.length
  const lastIndex = samplesCount - 1
  const lastDisplayed =
    samplesCount > 0
      ? makeSample('last-displayed', sourceFrames[lastIndex], lastIndex)
      : null
  const firstDisplayed =
    samplesCount > 0
      ? makeSample('first-displayed', sourceFrames[0], 0)
      : null
  const previousDisplayed =
    samplesCount > 1
      ? makeSample(
          'previous-displayed',
          sourceFrames[samplesCount - 2],
          samplesCount - 2,
        )
      : null
  const secondDisplayed =
    samplesCount > 1
      ? makeSample('second-displayed', sourceFrames[1], 1)
      : null
  const boundary = makeSample('boundary', schedule.endFrame)
  const authoredStart = makeSample('authored-start', schedule.startFrame)

  const samples: ShotSeamSamples = {
    lastDisplayed,
    boundary,
    firstDisplayed,
    authoredStart,
    previousDisplayed,
    secondDisplayed,
  }

  const startToBoundary =
    authoredStart !== null && boundary !== null
      ? poseDelta(authoredStart, boundary, tolerances)
      : null
  const displayedSeam =
    lastDisplayed !== null && firstDisplayed !== null
      ? poseDelta(lastDisplayed, firstDisplayed, tolerances)
      : null

  let motion: ShotSeamMotion | null = null
  if (samplesCount > 0) {
    const incoming =
      previousDisplayed !== null &&
      lastDisplayed !== null &&
      lastDisplayed.startSeconds !== null &&
      previousDisplayed.startSeconds !== null
        ? velocityBetween(
            previousDisplayed,
            lastDisplayed,
            lastDisplayed.startSeconds - previousDisplayed.startSeconds,
          )
        : null
    const outgoing =
      secondDisplayed !== null &&
      firstDisplayed !== null &&
      secondDisplayed.startSeconds !== null &&
      firstDisplayed.startSeconds !== null
        ? velocityBetween(
            firstDisplayed,
            secondDisplayed,
            secondDisplayed.startSeconds - firstDisplayed.startSeconds,
          )
        : null
    const wrap =
      schedule.repeat &&
      lastDisplayed !== null &&
      firstDisplayed !== null &&
      lastDisplayed.durationSeconds !== null
        ? velocityBetween(
            lastDisplayed,
            firstDisplayed,
            lastDisplayed.durationSeconds,
          )
        : null
    motion = {
      incoming,
      wrap,
      outgoing,
      eyeVelocityJump: eyeVelocityJump(incoming, outgoing, wrap),
      angularVelocityJump: angularVelocityJump(incoming, outgoing, wrap),
      targetVelocityJumpPixelsPerSecond: targetVelocityJump(
        incoming,
        outgoing,
        wrap,
      ),
    }
  }

  const cuts = new Set(
    (input.cuts ?? []).filter((frame) => Number.isSafeInteger(frame)),
  )
  // Sequence sources use the clip's validated cut lane as deliberate cuts.
  // Explicit camera overrides ignore clip cuts (caller-supplied cuts still
  // remain available for historical seam reports).
  if (source.kind === 'sequence') {
    for (const cut of validateClipCameraCuts(document, clip)) {
      cuts.add(cut.frame)
    }
  }
  const scheduleCuts = [...cuts]
    .filter(
      (frame) => frame >= schedule.startFrame && frame <= schedule.endFrame,
    )
    .sort((left, right) => left - right)
  const boundaryCut =
    cuts.has(schedule.startFrame) || cuts.has(schedule.endFrame)
  const hasDeliberateCut = boundaryCut || scheduleCuts.length > 0
  const displayedBoundary = sourceFrames.includes(schedule.endFrame)
  const boundaryOmitted = schedule.repeat && !displayedBoundary

  const requiredSamples = [
    lastDisplayed,
    boundary,
    firstDisplayed,
    authoredStart,
    previousDisplayed,
    secondDisplayed,
  ].filter((sample): sample is ShotSeamSample => sample !== null)
  const missingTargetStates = requiredSamples.filter(
    (sample) => !sample.projectedTarget.available,
  )
  const missingCore =
    samplesCount === 0 || (schedule.repeat && samplesCount < 2)
  const missingCoverage = missingCore || missingTargetStates.length > 0

  const seamKind: ShotSeamKind = missingCoverage
    ? 'missing-coverage'
    : hasDeliberateCut
      ? 'deliberate-cut'
      : !schedule.repeat
        ? 'one-shot'
        : schedule.direction === 'bounce'
          ? 'ping-pong-turn'
          : 'loop'

  const issues: ShotSeamIssue[] = []

  if (missingCoverage) {
    if (missingCore) {
      issues.push({
        code: 'missing-coverage',
        advisory: true,
        detail:
          samplesCount === 0
            ? 'No scheduled samples are available to measure a seam.'
            : 'At least two scheduled samples are needed to measure loop seam motion.',
        measured: samplesCount,
        tolerance: 2,
      })
    }
    for (const sample of missingTargetStates.slice(0, 1)) {
      const states = [
        ...new Set(missingTargetStates.map((item) => item.projectedTarget.state)),
      ].join(', ')
      const roles = [
        ...new Set(missingTargetStates.map((item) => item.role)),
      ].join(', ')
      issues.push({
        code: 'missing-coverage',
        advisory: true,
        detail: `Projected target unavailable (${states}) at ${roles}; first unavailable is ${sample.role} (${sample.sampleId}).`,
        measured: null,
        tolerance: null,
      })
    }
  } else if (seamKind === 'deliberate-cut') {
    const cutList = scheduleCuts.length > 0
      ? scheduleCuts.join(', ')
      : `${schedule.startFrame}, ${schedule.endFrame}`
    issues.push({
      code: 'deliberate-cut',
      advisory: true,
      detail:
        `Deliberate hard cut${scheduleCuts.length === 1 ? '' : 's'} at frame${scheduleCuts.length === 1 ? '' : 's'} ${cutList} ${scheduleCuts.length === 1 ? 'is' : 'are'} intentional and not treated as missing coverage or camera closure failure.`,
      measured: scheduleCuts.length,
      tolerance: null,
    })
  } else if (seamKind === 'ping-pong-turn' && schedule.repeat) {
    issues.push({
      code: 'ping-pong-turn',
      advisory: true,
      detail:
        'Ping-pong turn deliberately reverses motion; a velocity reversal here is not missing coverage.',
      measured: motion?.eyeVelocityJump ?? null,
      tolerance: tolerances.velocityMetersPerSecond,
    })
  }

  // Loop seam findings stay advisory and only apply to seamless loop intent.
  if (
    schedule.repeat &&
    !hasDeliberateCut &&
    seamKind !== 'one-shot' &&
    seamKind !== 'ping-pong-turn' &&
    startToBoundary !== null &&
    displayedSeam !== null
  ) {
    if (startToBoundary.eyeDistance > tolerances.positionMeters) {
      issues.push({
        code: 'camera-position-jump',
        advisory: true,
        detail: `Authored boundary eye differs from loop start by ${startToBoundary.eyeDistance.toFixed(6)} m.`,
        measured: startToBoundary.eyeDistance,
        tolerance: tolerances.positionMeters,
      })
    }
    if (startToBoundary.rotationDegrees > tolerances.rotationDegrees) {
      issues.push({
        code: 'camera-rotation-jump',
        advisory: true,
        detail: `Authored boundary rotation differs from loop start by ${startToBoundary.rotationDegrees.toFixed(4)}°.`,
        measured: startToBoundary.rotationDegrees,
        tolerance: tolerances.rotationDegrees,
      })
    }
    if (startToBoundary.lens.changed) {
      const lens = startToBoundary.lens
      const detailParts: string[] = []
      if (lens.projectionChanged) {
        detailParts.push('projection type changed')
      }
      if (lens.fovDegreesDelta !== null) {
        detailParts.push(`fov Δ ${lens.fovDegreesDelta.toFixed(4)}°`)
      }
      if (lens.orthoHeightDelta !== null) {
        detailParts.push(`ortho height Δ ${lens.orthoHeightDelta.toFixed(6)}`)
      }
      if (
        lens.shiftXDelta > tolerances.framingShift ||
        lens.shiftYDelta > tolerances.framingShift
      ) {
        detailParts.push(
          `framing shift Δ (${lens.shiftXDelta.toFixed(6)}, ${lens.shiftYDelta.toFixed(6)})`,
        )
      }
      const measured = Math.max(
        lens.fovDegreesDelta ?? 0,
        lens.orthoHeightDelta ?? 0,
        lens.shiftXDelta,
        lens.shiftYDelta,
      )
      issues.push({
        code: 'lens-discontinuity',
        advisory: true,
        detail: `Loop lens changes across the authored boundary: ${detailParts.join('; ')}.`,
        measured,
        tolerance: lens.fovDegreesDelta !== null
          ? tolerances.lensFovDegrees
          : lens.orthoHeightDelta !== null
            ? tolerances.lensOrthoHeight
            : tolerances.framingShift,
      })
    }
    if (startToBoundary.projectedTarget.pixels !== null) {
      const pixels = startToBoundary.projectedTarget.pixels
      if (pixels > tolerances.projectedTargetPixels) {
        issues.push({
          code: 'projected-target-shift',
          advisory: true,
          detail: `Projected target shifts ${pixels.toFixed(3)} px between loop start and authored boundary.`,
          measured: pixels,
          tolerance: tolerances.projectedTargetPixels,
        })
      }
    }
    if (motion !== null) {
      const eyeJump = motion.eyeVelocityJump
      const angularJump = motion.angularVelocityJump
      const eyeExceeded =
        eyeJump !== null && eyeJump > tolerances.velocityMetersPerSecond
      const angularExceeded =
        angularJump !== null &&
        angularJump > tolerances.angularVelocityDegreesPerSecond
      if (eyeExceeded || angularExceeded) {
        const parts: string[] = []
        if (eyeExceeded && eyeJump !== null) {
          parts.push(`eye velocity jump ${eyeJump.toFixed(6)} m/s`)
        }
        if (angularExceeded && angularJump !== null) {
          parts.push(
            `angular velocity jump ${angularJump.toFixed(4)}°/s`,
          )
        }
        issues.push({
          code: 'velocity-jump',
          advisory: true,
          detail: `Near-seam motion changes across the loop boundary: ${parts.join('; ')}.`,
          measured: eyeExceeded ? eyeJump ?? 0 : angularJump ?? 0,
          tolerance: eyeExceeded
            ? tolerances.velocityMetersPerSecond
            : tolerances.angularVelocityDegreesPerSecond,
        })
      }
    }
  }

  return {
    available: true,
    reason: null,
    advisory: true,
    seamKind,
    sourceId,
    clipId: clip.id,
    repeat: schedule.repeat,
    direction: schedule.direction,
    authoredStartFrame: schedule.startFrame,
    authoredBoundaryFrame: schedule.endFrame,
    scheduleSampleCount: samplesCount,
    boundaryDisplayed: displayedBoundary,
    boundaryOmitted,
    tolerances,
    samples,
    startToBoundary,
    displayedSeam,
    motion,
    issues,
  }
}

/** Formatting helper used by preview/evidence: summary label for one finding. */
export function shotSeamIssueLabel(issue: ShotSeamIssue): string {
  return issue.code
}
