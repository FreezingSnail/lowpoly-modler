/**
 * Editable cubic-Bezier routes with arc-length traversal (M08).
 *
 * A route record persists cubic Bezier handles ("geometry") separately from
 * its distance-over-time curve ("timing"): editing the curve can ease a
 * traveller into a stop or reverse it along the same geometry without ever
 * touching an anchor. The geometry record is a plain JSON-safe value meant
 * to live in a clip-adjacent/document-adjacent extension owned by the
 * coordinator (see `BezierRouteCollection`); this module performs no
 * document writes itself, and legacy documents without the extension stay
 * byte-identical. Validation, clone and serialization are pure helpers so
 * the archive layer can adopt the record later without changing its shape.
 *
 * Traversal is by arc length, not by curve parameter: each cubic segment is
 * adaptively subdivided (de Casteljau, bounded recursion and sample budget)
 * into a leaf table, distance is inverted by bracketed lookup plus bisection
 * refinement against the exact cubic, and frames are parallel-transported
 * along the route with closed-loop twist distributed around the loop.
 * Travel can stop (repeated distance) or reverse (decreasing distance);
 * orientation follows the path direction by default, so a reversal never
 * flips the traveller, and the last defined frame is retained across
 * stationary intervals. Entirely degenerate (zero-length) routes are
 * rejected. Frame/second conversion goes through `clipClock.ts` (authored
 * clip rate, omission = legacy 24); nothing here hard-codes a rate.
 *
 * Baking samples the evaluated motion onto integer frames with adaptive
 * subdivision to a position tolerance / rotation-step budget and refuses
 * (throws, no partial result) when the key budget would be exceeded. The
 * camera bake mirrors the FL8.13 flythrough conventions (forward = tangent,
 * focus along forward, lens fields carried from the saved camera) so the
 * flythrough planner can reuse it; see the additive adapter in
 * `cameraFlythroughs.ts`.
 */

import type { CameraKeyEasing, CameraPoseKey, PoseKey } from './animationTypes'
import {
  frameToSeconds,
  resolveClipFps,
  DEFAULT_CLIP_FPS,
  type ClipFps,
} from './clipClock'
import {
  MAX_CAMERA_PRESET_KEYS,
  cameraQuatAngleDegrees,
} from './cameraMotionPresets'
import type { Quaternion, Vec3 } from './document'

export { type ClipFps }

/* ------------------------------------------------------------------------
 * Persisted record types (additive; legacy documents omit them entirely)
 * ---------------------------------------------------------------------- */

/** Current persisted Bezier route record version. */
export const BEZIER_ROUTE_VERSION = 1

/** Coordinate space the handles are authored in. */
export type BezierRouteSpace = 'world' | 'local'

/**
 * One authored anchor with cubic handles. Handles are absolute points in
 * the route's space: the segment from this anchor to the next uses this
 * anchor's `handleOut` and the next anchor's `handleIn`.
 */
export interface BezierAnchor {
  readonly id: string
  readonly position: Vec3
  readonly handleIn: Vec3
  readonly handleOut: Vec3
}

/** Outgoing easing applied within one distance-curve interval. */
export type BezierDistanceEasing =
  | 'linear'
  | 'ease-in'
  | 'ease-out'
  | 'ease-in-out'
  | 'hold'

/**
 * One key of the distance-over-time curve, deliberately independent of the
 * route geometry. `timeSeconds` is relative to the motion start and
 * `distanceMeters` is arc length along the route in the route's (possibly
 * parent-transformed) space. Repeated distances author stops; decreasing
 * distances author reversals.
 */
export interface BezierDistanceKey {
  readonly id: string
  readonly timeSeconds: number
  readonly distanceMeters: number
  readonly easing?: BezierDistanceEasing
}

/** Persisted reusable Bezier route: geometry plus optional timing curve. */
export interface BezierPathRecord {
  readonly version: typeof BEZIER_ROUTE_VERSION
  readonly id: string
  readonly name: string
  readonly closed: boolean
  readonly space: BezierRouteSpace
  /** Required when `space` is `'local'`; names the parent node id. */
  readonly parentId?: string
  readonly anchors: readonly BezierAnchor[]
  /** Distance-over-time curve; omitted means linear over the bake range. */
  readonly distanceCurve?: readonly BezierDistanceKey[]
}

/**
 * Clip-adjacent/document-adjacent container for route records. The
 * coordinator owns wiring this into `ProjectDocument` (additive field,
 * omitted on legacy write); helpers below operate on it immutably so an
 * edit and its undo are just collection replacement.
 */
export interface BezierRouteCollection {
  readonly routes?: readonly BezierPathRecord[]
}

/** Bounded authored anchor count for one route. */
export const MAX_BEZIER_ROUTE_ANCHORS = 64

/** Bounded leaf samples in one adaptive arc-length table. */
export const MAX_BEZIER_ARC_SAMPLES = 8192

/** Default flatness tolerance (meters) for adaptive arc subdivision. */
export const DEFAULT_BEZIER_ARC_FLATNESS_METERS = 1e-3

/** Default recursion bound for adaptive arc subdivision. */
export const DEFAULT_BEZIER_ARC_MAX_DEPTH = 14

/** Default key budget for a camera bake (shared with motion presets). */
export const DEFAULT_BEZIER_CAMERA_BAKE_MAX_KEYS = MAX_CAMERA_PRESET_KEYS

/** Hard cap for a node pose bake. */
export const MAX_BEZIER_POSE_BAKE_KEYS = 4096

/** Routes at or below this total length (meters) are degenerate. */
export const BEZIER_DEGENERATE_LENGTH_METERS = 1e-9

const DISTANCE_EASINGS: readonly BezierDistanceEasing[] = [
  'linear',
  'ease-in',
  'ease-out',
  'ease-in-out',
  'hold',
]

/* ------------------------------------------------------------------------
 * Small vector / quaternion math (mirrors cameraFlythroughs conventions)
 * ---------------------------------------------------------------------- */

function isFiniteVec3(value: Vec3): boolean {
  return (
    Number.isFinite(value.x) && Number.isFinite(value.y) && Number.isFinite(value.z)
  )
}

function finiteVec3(value: Vec3, label: string): Vec3 {
  if (value === null || typeof value !== 'object' || !isFiniteVec3(value)) {
    throw new Error(`${label} must have finite x, y, z components`)
  }
  return { x: value.x, y: value.y, z: value.z }
}

function cloneVec3(value: Vec3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function sub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}

function add(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z }
}

function scaleVec(a: Vec3, factor: number): Vec3 {
  return { x: a.x * factor, y: a.y * factor, z: a.z * factor }
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }
}

function vecLength(a: Vec3): number {
  return Math.hypot(a.x, a.y, a.z)
}

function vecDistance(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

function normalizeVec(a: Vec3, label: string): Vec3 {
  const len = vecLength(a)
  if (!(len > 1e-12) || !Number.isFinite(len)) {
    throw new Error(`${label} must be a nonzero finite vector`)
  }
  return { x: a.x / len, y: a.y / len, z: a.z / len }
}

function normalizeQuaternion(rotation: Quaternion): Quaternion {
  const len = Math.hypot(rotation.x, rotation.y, rotation.z, rotation.w)
  if (!(len > 1e-12) || !Number.isFinite(len)) {
    throw new Error('Rotation quaternion must be finite and nonzero')
  }
  return {
    x: rotation.x / len,
    y: rotation.y / len,
    z: rotation.z / len,
    w: rotation.w / len,
  }
}

/** Rotate `vector` around the unit `axis` by `angleRadians` (Rodrigues). */
function rotateAroundAxis(vector: Vec3, axis: Vec3, angleRadians: number): Vec3 {
  const cos = Math.cos(angleRadians)
  const sin = Math.sin(angleRadians)
  const along = scaleVec(axis, dot(axis, vector) * (1 - cos))
  const rotated = add(
    add(scaleVec(vector, cos), scaleVec(cross(axis, vector), sin)),
    along,
  )
  return rotated
}

function quatFromBasisXyz(
  xAxis: Vec3,
  yAxis: Vec3,
  zAxis: Vec3,
): Quaternion {
  const m11 = xAxis.x
  const m12 = yAxis.x
  const m13 = zAxis.x
  const m21 = xAxis.y
  const m22 = yAxis.y
  const m23 = zAxis.y
  const m31 = xAxis.z
  const m32 = yAxis.z
  const m33 = zAxis.z
  const trace = m11 + m22 + m33
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1)
    return normalizeQuaternion({
      x: (m32 - m23) * s,
      y: (m13 - m31) * s,
      z: (m21 - m12) * s,
      w: 0.25 / s,
    })
  }
  if (m11 > m22 && m11 > m33) {
    const s = 2 * Math.sqrt(1 + m11 - m22 - m33)
    return normalizeQuaternion({
      x: 0.25 * s,
      y: (m12 + m21) / s,
      z: (m13 + m31) / s,
      w: (m32 - m23) / s,
    })
  }
  if (m22 > m33) {
    const s = 2 * Math.sqrt(1 + m22 - m11 - m33)
    return normalizeQuaternion({
      x: (m12 + m21) / s,
      y: 0.25 * s,
      z: (m23 + m32) / s,
      w: (m13 - m31) / s,
    })
  }
  const s = 2 * Math.sqrt(1 + m33 - m11 - m22)
  return normalizeQuaternion({
    x: (m13 + m31) / s,
    y: (m23 + m32) / s,
    z: 0.25 * s,
    w: (m21 - m12) / s,
  })
}

/**
 * Camera quaternion for a forward/up pair, matching the flythrough planner:
 * camera looks along local -Z, right = forward × up.
 */
function cameraQuatFromForwardUp(forward: Vec3, up: Vec3): Quaternion {
  const fwd = normalizeVec(forward, 'forward axis')
  const projected = sub(up, scaleVec(fwd, dot(up, fwd)))
  const upAxis = normalizeVec(projected, 'up axis')
  const zAxis = scaleVec(fwd, -1)
  const right = normalizeVec(cross(fwd, upAxis), 'right axis')
  const yAxis = normalizeVec(cross(zAxis, right), 'up axis')
  return quatFromBasisXyz(right, yAxis, zAxis)
}

/**
 * Node quaternion for a forward/up pair in node space (+Y up, +Z front):
 * local +Z is the forward, local +Y the up.
 */
function nodeQuatFromForwardUp(forward: Vec3, up: Vec3): Quaternion {
  const fwd = normalizeVec(forward, 'forward axis')
  const projected = sub(up, scaleVec(fwd, dot(up, fwd)))
  const yAxis = normalizeVec(projected, 'up axis')
  const zAxis = fwd
  const xAxis = normalizeVec(cross(yAxis, zAxis), 'right axis')
  return quatFromBasisXyz(xAxis, yAxis, zAxis)
}

function slerpQuaternion(a: Quaternion, b: Quaternion, t: number): Quaternion {
  let dotProduct = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w
  const sign = dotProduct < 0 ? -1 : 1
  const bx = b.x * sign
  const by = b.y * sign
  const bz = b.z * sign
  const bw = b.w * sign
  dotProduct = Math.abs(dotProduct)
  if (dotProduct > 0.9995) {
    return normalizeQuaternion({
      x: a.x + (bx - a.x) * t,
      y: a.y + (by - a.y) * t,
      z: a.z + (bz - a.z) * t,
      w: a.w + (bw - a.w) * t,
    })
  }
  const theta = Math.acos(Math.min(1, Math.max(-1, dotProduct)))
  const sinTheta = Math.sin(theta)
  const wa = Math.sin((1 - t) * theta) / sinTheta
  const wb = Math.sin(t * theta) / sinTheta
  return normalizeQuaternion({
    x: a.x * wa + bx * wb,
    y: a.y * wa + by * wb,
    z: a.z * wa + bz * wb,
    w: a.w * wa + bw * wb,
  })
}

/* ------------------------------------------------------------------------
 * Record validation, creation, clone and serialization (pure helpers)
 * ---------------------------------------------------------------------- */

interface CubicSegmentVectors {
  readonly p0: Vec3
  readonly c1: Vec3
  readonly c2: Vec3
  readonly p3: Vec3
}

function segmentsFromAnchors(
  anchors: readonly BezierAnchor[],
  closed: boolean,
): CubicSegmentVectors[] {
  const count = anchors.length
  const segmentCount = closed ? count : count - 1
  const segments: CubicSegmentVectors[] = []
  for (let index = 0; index < segmentCount; index += 1) {
    const a = anchors[index]
    const b = anchors[(index + 1) % count]
    segments.push({
      p0: a.position,
      c1: a.handleOut,
      c2: b.handleIn,
      p3: b.position,
    })
  }
  return segments
}

function evaluateCubic(segment: CubicSegmentVectors, t: number): Vec3 {
  const u = 1 - t
  const w0 = u * u * u
  const w1 = 3 * u * u * t
  const w2 = 3 * u * t * t
  const w3 = t * t * t
  return {
    x: segment.p0.x * w0 + segment.c1.x * w1 + segment.c2.x * w2 + segment.p3.x * w3,
    y: segment.p0.y * w0 + segment.c1.y * w1 + segment.c2.y * w2 + segment.p3.y * w3,
    z: segment.p0.z * w0 + segment.c1.z * w1 + segment.c2.z * w2 + segment.p3.z * w3,
  }
}

/** Approximate length by dense polyline sampling (validation degenerate check). */
function approximateSegmentLength(
  segment: CubicSegmentVectors,
  steps = 16,
): number {
  let total = 0
  let previous = evaluateCubic(segment, 0)
  for (let k = 1; k <= steps; k += 1) {
    const current = evaluateCubic(segment, k / steps)
    total += vecDistance(previous, current)
    previous = current
  }
  return total
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function vecIssue(value: unknown, label: string, issues: string[]): Vec3 | null {
  if (!isRecordObject(value)) {
    issues.push(`${label} must be an {x,y,z} object`)
    return null
  }
  const { x, y, z } = value
  if (
    typeof x !== 'number'
    || typeof y !== 'number'
    || typeof z !== 'number'
    || !Number.isFinite(x)
    || !Number.isFinite(y)
    || !Number.isFinite(z)
  ) {
    issues.push(`${label} must have finite x, y, z components`)
    return null
  }
  return { x, y, z }
}

/** Structural validation issues for a candidate distance curve (never throws). */
export function validateBezierDistanceCurve(
  input: unknown,
  label = 'Bezier distance curve',
): string[] {
  const issues: string[] = []
  if (!Array.isArray(input)) {
    return [`${label} must be an array of distance keys`]
  }
  if (input.length < 2) {
    issues.push(`${label} needs at least 2 keys; received ${input.length}`)
  }
  const ids = new Set<string>()
  let previousTime: number | null = null
  input.forEach((entry, index) => {
    const keyLabel = `${label} key ${index}`
    if (!isRecordObject(entry)) {
      issues.push(`${keyLabel} must be an object`)
      return
    }
    if (typeof entry.id !== 'string' || entry.id.trim().length === 0) {
      issues.push(`${keyLabel} id must be a nonblank string`)
    } else if (ids.has(entry.id)) {
      issues.push(`${keyLabel} repeats id "${entry.id}"`)
    } else {
      ids.add(entry.id)
    }
    if (
      typeof entry.timeSeconds !== 'number'
      || !Number.isFinite(entry.timeSeconds)
      || entry.timeSeconds < 0
    ) {
      issues.push(`${keyLabel} timeSeconds must be finite and non-negative`)
    } else {
      if (previousTime !== null && !(entry.timeSeconds > previousTime)) {
        issues.push(
          `${keyLabel} timeSeconds ${entry.timeSeconds} must strictly increase after ${previousTime}`,
        )
      }
      previousTime = entry.timeSeconds
    }
    if (
      typeof entry.distanceMeters !== 'number'
      || !Number.isFinite(entry.distanceMeters)
    ) {
      issues.push(`${keyLabel} distanceMeters must be finite`)
    }
    if (
      entry.easing !== undefined
      && !(DISTANCE_EASINGS as readonly string[]).includes(entry.easing as string)
    ) {
      issues.push(
        `${keyLabel} easing must be one of ${DISTANCE_EASINGS.join(', ')}`,
      )
    }
  })
  return issues
}

/** Validate and deep-copy a distance curve; throws with every issue listed. */
export function createBezierDistanceCurve(
  keys: readonly BezierDistanceKey[],
): readonly BezierDistanceKey[] {
  const issues = validateBezierDistanceCurve(keys)
  if (issues.length > 0) {
    throw new Error(`Invalid Bezier distance curve: ${issues.join('; ')}`)
  }
  return keys.map((key) => ({
    id: key.id,
    timeSeconds: key.timeSeconds,
    distanceMeters: key.distanceMeters,
    ...(key.easing === undefined ? {} : { easing: key.easing }),
  }))
}

/** Linear timing over a duration: constant speed from 0 to the full length. */
export function linearBezierDistanceCurve(
  totalLengthMeters: number,
  durationSeconds: number,
): readonly BezierDistanceKey[] {
  if (!(totalLengthMeters > 0) || !Number.isFinite(totalLengthMeters)) {
    throw new Error('Linear distance curve needs a positive total length')
  }
  if (!(durationSeconds > 0) || !Number.isFinite(durationSeconds)) {
    throw new Error('Linear distance curve needs a positive duration')
  }
  return [
    { id: 'dist-start', timeSeconds: 0, distanceMeters: 0 },
    {
      id: 'dist-end',
      timeSeconds: durationSeconds,
      distanceMeters: totalLengthMeters,
    },
  ]
}

/** Non-issues validation for a candidate route record (never throws). */
export function validateBezierPathRecord(input: unknown): string[] {
  const issues: string[] = []
  if (!isRecordObject(input)) {
    return ['Bezier route record must be an object']
  }
  if (input.version !== BEZIER_ROUTE_VERSION) {
    issues.push(
      `Bezier route version must be ${BEZIER_ROUTE_VERSION}; received ${String(input.version)}`,
    )
  }
  if (typeof input.id !== 'string' || input.id.trim().length === 0) {
    issues.push('Bezier route id must be a nonblank string')
  }
  if (typeof input.name !== 'string' || input.name.trim().length === 0) {
    issues.push('Bezier route name must be a nonblank string')
  }
  if (typeof input.closed !== 'boolean') {
    issues.push('Bezier route closed must be a boolean')
  }
  if (input.space !== 'world' && input.space !== 'local') {
    issues.push("Bezier route space must be 'world' or 'local'")
  }
  if (
    input.space === 'local'
    && (typeof input.parentId !== 'string' || input.parentId.trim().length === 0)
  ) {
    issues.push(
      "Bezier route with space 'local' requires a parentId naming the parent node",
    )
  }
  if (input.parentId !== undefined) {
    if (typeof input.parentId !== 'string' || input.parentId.trim().length === 0) {
      issues.push('Bezier route parentId must be a nonblank string when present')
    } else if (input.space === 'world') {
      issues.push("Bezier route parentId requires space 'local'")
    }
  }
  const anchorsInput = input.anchors
  const anchors: BezierAnchor[] = []
  if (!Array.isArray(anchorsInput)) {
    issues.push('Bezier route anchors must be an array')
  } else {
    if (anchorsInput.length > MAX_BEZIER_ROUTE_ANCHORS) {
      issues.push(
        `Bezier route accepts at most ${MAX_BEZIER_ROUTE_ANCHORS} anchors; received ${anchorsInput.length}`,
      )
    }
    const minimum = input.closed === true ? 3 : 2
    if (anchorsInput.length < minimum) {
      issues.push(
        `Bezier route needs at least ${minimum} anchors for a ${input.closed === true ? 'closed' : 'open'} path; received ${anchorsInput.length}`,
      )
    }
    const ids = new Set<string>()
    anchorsInput.forEach((entry, index) => {
      const label = `Bezier anchor ${index}`
      if (!isRecordObject(entry)) {
        issues.push(`${label} must be an object`)
        return
      }
      if (typeof entry.id !== 'string' || entry.id.trim().length === 0) {
        issues.push(`${label} id must be a nonblank string`)
        return
      }
      if (ids.has(entry.id)) {
        issues.push(`${label} repeats id "${entry.id}"`)
      }
      ids.add(entry.id)
      const position = vecIssue(entry.position, `${label} position`, issues)
      const handleIn = vecIssue(entry.handleIn, `${label} handleIn`, issues)
      const handleOut = vecIssue(entry.handleOut, `${label} handleOut`, issues)
      if (position !== null && handleIn !== null && handleOut !== null) {
        anchors.push({ id: entry.id, position, handleIn, handleOut })
      }
    })
  }
  if (input.closed === true && anchors.length >= 2) {
    if (
      vecDistance(
        anchors[0].position,
        anchors[anchors.length - 1].position,
      ) <= BEZIER_DEGENERATE_LENGTH_METERS
    ) {
      issues.push(
        'Closed Bezier route must not repeat the first anchor at the end; remove the duplicate anchor',
      )
    }
  }
  if (input.distanceCurve !== undefined) {
    issues.push(...validateBezierDistanceCurve(input.distanceCurve))
  }
  if (anchors.length >= 2 && typeof input.closed === 'boolean') {
    const total = segmentsFromAnchors(anchors, input.closed).reduce(
      (sum, segment) => sum + approximateSegmentLength(segment),
      0,
    )
    if (!(total > BEZIER_DEGENERATE_LENGTH_METERS) || !Number.isFinite(total)) {
      if (issues.length === 0) {
        issues.push(
          'Bezier route is degenerate: total length is zero (all anchors and handles coincide)',
        )
      }
    } else if (Array.isArray(input.distanceCurve)) {
      // Cross-check curve distances against the route length (dense
      // polyline estimate; 2% relative slack absorbs chord underestimation).
      const slack = Math.max(1e-6, total * 0.02)
      input.distanceCurve.forEach((entry, index) => {
        if (!isRecordObject(entry) || typeof entry.distanceMeters !== 'number') {
          return
        }
        const label =
          typeof entry.id === 'string' && entry.id.trim().length > 0
            ? `Bezier distance key "${entry.id}"`
            : `Bezier distance key ${index}`
        if (entry.distanceMeters < -slack) {
          issues.push(
            `${label} distance ${entry.distanceMeters} m is negative (route length is ~${total.toFixed(6)} m)`,
          )
        } else if (entry.distanceMeters > total + slack) {
          issues.push(
            `${label} distance ${entry.distanceMeters} m exceeds route length ~${total.toFixed(6)} m`,
          )
        }
      })
    }
  }
  return issues
}

/** Validate an unknown value into a deep-copied route record; throws on issues. */
export function normalizeBezierPathRecord(input: unknown): BezierPathRecord {
  const issues = validateBezierPathRecord(input)
  if (issues.length > 0) {
    throw new Error(`Invalid Bezier route record: ${issues.join('; ')}`)
  }
  const record = input as BezierPathRecord
  return cloneBezierPathRecordRecord(record)
}

function cloneBezierPathRecordRecord(record: BezierPathRecord): BezierPathRecord {
  return {
    version: BEZIER_ROUTE_VERSION,
    id: record.id,
    name: record.name,
    closed: record.closed,
    space: record.space,
    ...(record.parentId === undefined ? {} : { parentId: record.parentId }),
    anchors: record.anchors.map((anchor) => ({
      id: anchor.id,
      position: cloneVec3(anchor.position),
      handleIn: cloneVec3(anchor.handleIn),
      handleOut: cloneVec3(anchor.handleOut),
    })),
    ...(record.distanceCurve === undefined
      ? {}
      : {
          distanceCurve: record.distanceCurve.map((key) => ({
            id: key.id,
            timeSeconds: key.timeSeconds,
            distanceMeters: key.distanceMeters,
            ...(key.easing === undefined ? {} : { easing: key.easing }),
          })),
        }),
  }
}

/** Deep clone (optionally under a new stable id); the input is never mutated. */
export function cloneBezierPathRecord(
  record: BezierPathRecord,
  newId?: string,
  newName?: string,
): BezierPathRecord {
  const cloned = cloneBezierPathRecordRecord(record)
  if (newId !== undefined && newId.trim().length === 0) {
    throw new Error('Cloned Bezier route id must be nonblank when supplied')
  }
  if (newName !== undefined && newName.trim().length === 0) {
    throw new Error('Cloned Bezier route name must be nonblank when supplied')
  }
  return {
    ...cloned,
    ...(newId === undefined ? {} : { id: newId }),
    ...(newName === undefined ? {} : { name: newName }),
  }
}

/**
 * JSON-safe plain-object shape for persistence. Absent optional fields are
 * omitted entirely, so a legacy-shaped record serializes byte-identically
 * to one without the extension.
 */
export function serializeBezierPathRecord(
  record: BezierPathRecord,
): BezierPathRecord {
  return normalizeBezierPathRecord(record)
}

/** Inverse of {@link serializeBezierPathRecord}; validates deterministically. */
export function deserializeBezierPathRecord(input: unknown): BezierPathRecord {
  return normalizeBezierPathRecord(input)
}

/**
 * Remap a local-space route's `parentId` through a node remap (1.17
 * wiring seam; world routes carry no node reference). The input is
 * never mutated.
 */
export function remapBezierRouteNodeIds(
  record: BezierPathRecord,
  remap: ReadonlyMap<string, string>,
): BezierPathRecord {
  const cloned = cloneBezierPathRecord(record)
  if (cloned.parentId === undefined) return cloned
  return { ...cloned, parentId: remap.get(cloned.parentId) ?? cloned.parentId }
}

export interface CreateBezierPathRecordOptions {
  readonly id: string
  readonly name: string
  /** Authored points in route space; handles are derived (Catmull-Rom). */
  readonly points: readonly Vec3[]
  readonly closed?: boolean
  readonly space?: BezierRouteSpace
  readonly parentId?: string
  /** Handle reach multiplier over the Catmull-Rom default (default 1). */
  readonly tension?: number
  readonly distanceCurve?: readonly BezierDistanceKey[]
}

/**
 * Create a route record from plain points, deriving cubic handles with the
 * uniform Catmull-Rom -> Bezier conversion (the same shape the flythrough
 * spline approximates). Anchor ids are deterministic (`<id>-a<i>`).
 */
export function createBezierPathRecord(
  options: CreateBezierPathRecordOptions,
): BezierPathRecord {
  const closed = options.closed === true
  const tension = options.tension ?? 1
  if (!Number.isFinite(tension) || tension < 0) {
    throw new Error('Bezier route tension must be finite and non-negative')
  }
  const points = options.points.map((point, index) =>
    finiteVec3(point, `Bezier route point ${index}`),
  )
  const n = points.length
  const anchors: BezierAnchor[] = points.map((point, index) => {
    let previous: Vec3
    let next: Vec3
    if (n < 2) {
      // Degenerate input: let record validation produce the count error.
      previous = point
      next = point
    } else if (closed) {
      previous = points[(index - 1 + n) % n]
      next = points[(index + 1) % n]
    } else {
      previous =
        index === 0
          ? sub(scaleVec(point, 2), points[1])
          : points[index - 1]
      next =
        index + 1 >= n
          ? sub(scaleVec(point, 2), points[n - 2])
          : points[index + 1]
    }
    const reach = tension / 6
    const delta = scaleVec(sub(next, previous), reach)
    return {
      id: `${options.id}-a${index}`,
      position: cloneVec3(point),
      handleIn: sub(point, delta),
      handleOut: add(point, delta),
    }
  })
  return normalizeBezierPathRecord({
    version: BEZIER_ROUTE_VERSION,
    id: options.id,
    name: options.name,
    closed,
    space: options.space ?? 'world',
    ...(options.parentId === undefined ? {} : { parentId: options.parentId }),
    anchors,
    ...(options.distanceCurve === undefined
      ? {}
      : { distanceCurve: options.distanceCurve }),
  })
}

export interface CreateBezierPathRecordFromAnchorsOptions {
  readonly id: string
  readonly name: string
  readonly anchors: readonly BezierAnchor[]
  readonly closed?: boolean
  readonly space?: BezierRouteSpace
  readonly parentId?: string
  readonly distanceCurve?: readonly BezierDistanceKey[]
}

/** Create a route record from explicit anchors/handles (validated, cloned). */
export function createBezierPathRecordFromAnchors(
  options: CreateBezierPathRecordFromAnchorsOptions,
): BezierPathRecord {
  return normalizeBezierPathRecord({
    version: BEZIER_ROUTE_VERSION,
    id: options.id,
    name: options.name,
    closed: options.closed === true,
    space: options.space ?? 'world',
    ...(options.parentId === undefined ? {} : { parentId: options.parentId }),
    anchors: options.anchors,
    ...(options.distanceCurve === undefined
      ? {}
      : { distanceCurve: options.distanceCurve }),
  })
}

/* ------------------------------------------------------------------------
 * Immutable collection helpers (add / replace / remove are one undo step
 * each at the document layer: restoring the previous collection object
 * undoes the edit, because nothing is ever mutated in place)
 * ---------------------------------------------------------------------- */

function collectionRoutes(
  collection: BezierRouteCollection,
): readonly BezierPathRecord[] {
  return collection.routes ?? []
}

/** Insert a validated clone; rejects duplicate route ids. */
export function addBezierRouteToCollection(
  collection: BezierRouteCollection,
  record: BezierPathRecord,
): BezierRouteCollection {
  const normalized = normalizeBezierPathRecord(record)
  if (collectionRoutes(collection).some((route) => route.id === normalized.id)) {
    throw new Error(`Bezier route "${normalized.id}" already exists in the collection`)
  }
  return { routes: [...collectionRoutes(collection), normalized] }
}

/** Replace the record with the same id; rejects unknown ids. */
export function replaceBezierRouteInCollection(
  collection: BezierRouteCollection,
  record: BezierPathRecord,
): BezierRouteCollection {
  const normalized = normalizeBezierPathRecord(record)
  const routes = collectionRoutes(collection)
  const index = routes.findIndex((route) => route.id === normalized.id)
  if (index < 0) {
    throw new Error(`Bezier route "${normalized.id}" is not in the collection`)
  }
  const next = [...routes]
  next[index] = normalized
  return { routes: next }
}

/**
 * Remove a route by id. Removing the last route omits the `routes` key
 * entirely (`{}`), preserving the legacy document shape.
 */
export function removeBezierRouteFromCollection(
  collection: BezierRouteCollection,
  routeId: string,
): BezierRouteCollection {
  const routes = collectionRoutes(collection)
  if (!routes.some((route) => route.id === routeId)) {
    throw new Error(`Bezier route "${routeId}" is not in the collection`)
  }
  const next = routes.filter((route) => route.id !== routeId)
  return next.length === 0 ? {} : { routes: next }
}

/** Look up a route in a collection (undefined when absent). */
export function getBezierRoute(
  collection: BezierRouteCollection,
  routeId: string,
): BezierPathRecord | undefined {
  return collectionRoutes(collection).find((route) => route.id === routeId)
}

/* ------------------------------------------------------------------------
 * Space conversion: remap every anchor/handle through a point transform.
 * A non-uniform parent scale changes world length, so samplers must be
 * rebuilt in the converted space (see the arc-length sampler options).
 * ---------------------------------------------------------------------- */

export type BezierPointTransform = (point: Vec3) => Vec3

/**
 * Map all anchors and handles through `transform`; returns a new record.
 * A distance curve, when present, is remapped through (segment, u)
 * provenance: each key's old arc distance is located on the source route,
 * then re-measured along the transformed route, so stops, reversals and
 * the full-length end key land at the corresponding new distances. A
 * transform that collapses the route to zero length refuses with the
 * sampler's degenerate-length error instead of corrupting the curve.
 */
export function mapBezierPathRecord(
  record: BezierPathRecord,
  transform: BezierPointTransform,
  space?: BezierRouteSpace,
): BezierPathRecord {
  const mapPoint = (point: Vec3, label: string): Vec3 =>
    finiteVec3(transform(cloneVec3(point)), label)
  const cloned = cloneBezierPathRecordRecord(record)
  const withoutCurve: Record<string, unknown> = {
    version: cloned.version,
    id: cloned.id,
    name: cloned.name,
    closed: cloned.closed,
    space: space ?? cloned.space,
    ...(cloned.parentId === undefined ? {} : { parentId: cloned.parentId }),
    anchors: record.anchors.map((anchor, index) => ({
      id: anchor.id,
      position: mapPoint(anchor.position, `Bezier anchor ${index} position`),
      handleIn: mapPoint(anchor.handleIn, `Bezier anchor ${index} handleIn`),
      handleOut: mapPoint(anchor.handleOut, `Bezier anchor ${index} handleOut`),
    })),
  }
  const mapped = normalizeBezierPathRecord(withoutCurve)
  if (record.distanceCurve === undefined) {
    return mapped
  }
  const sourceSampler = new BezierArcLengthSampler(record)
  const targetSampler = new BezierArcLengthSampler(mapped)
  const sourceTotal = sourceSampler.totalLength
  const targetTotal = targetSampler.totalLength
  const remappedCurve = record.distanceCurve.map((key) => {
    let distanceMeters: number
    if (key.distanceMeters >= sourceTotal - 1e-9) {
      // Full-length key (loop end or route end) maps to the new full length.
      distanceMeters = targetTotal
    } else if (key.distanceMeters <= 0) {
      distanceMeters = 0
    } else {
      const provenance = sourceSampler.sampleAtDistance(key.distanceMeters)
      distanceMeters = targetSampler.distanceAtSegmentParameter(
        provenance.segmentIndex,
        provenance.u,
      )
    }
    return {
      id: key.id,
      timeSeconds: key.timeSeconds,
      distanceMeters,
      ...(key.easing === undefined ? {} : { easing: key.easing }),
    }
  })
  return normalizeBezierPathRecord({ ...mapped, distanceCurve: remappedCurve })
}

export interface BezierAffineTransform {
  readonly scale?: Vec3
  readonly rotation?: Quaternion
  readonly translation?: Vec3
}

/**
 * Apply scale (possibly non-uniform), then rotation, then translation to
 * every authored point — the parent-conversion a space change performs.
 * The converted record keeps its space unless `space` overrides it, and a
 * distance curve is remapped with its geometry (see `mapBezierPathRecord`).
 */
export function applyAffineTransformToBezierRoute(
  record: BezierPathRecord,
  transform: BezierAffineTransform,
  space?: BezierRouteSpace,
): BezierPathRecord {
  const scaleFactor = transform.scale ?? { x: 1, y: 1, z: 1 }
  if (!isFiniteVec3(scaleFactor)) {
    throw new Error('Bezier affine scale must have finite x, y, z components')
  }
  const translation = transform.translation ?? { x: 0, y: 0, z: 0 }
  if (!isFiniteVec3(translation)) {
    throw new Error('Bezier affine translation must have finite x, y, z components')
  }
  let rotationPart = (point: Vec3): Vec3 => point
  if (transform.rotation !== undefined) {
    const q = normalizeQuaternion(transform.rotation)
    // v' = v + 2w(u×v) + 2u×(u×v), with unit u = (q.x, q.y, q.z).
    rotationPart = (point: Vec3): Vec3 => {
      const u = { x: q.x, y: q.y, z: q.z }
      const inner = cross(u, point)
      const outer = cross(u, inner)
      return {
        x: point.x + 2 * (q.w * inner.x + outer.x),
        y: point.y + 2 * (q.w * inner.y + outer.y),
        z: point.z + 2 * (q.w * inner.z + outer.z),
      }
    }
  }
  return mapBezierPathRecord(
    record,
    (point) => {
      const scaled = {
        x: point.x * scaleFactor.x,
        y: point.y * scaleFactor.y,
        z: point.z * scaleFactor.z,
      }
      const rotated = rotationPart(scaled)
      return add(rotated, translation)
    },
    space,
  )
}

/* ------------------------------------------------------------------------
 * Cubic evaluation helpers and the adaptive arc-length sampler
 * ---------------------------------------------------------------------- */

function evaluateCubicDerivative(segment: CubicSegmentVectors, t: number): Vec3 {
  const u = 1 - t
  const a = 3 * u * u
  const b = 6 * u * t
  const c = 3 * t * t
  return {
    x: a * (segment.c1.x - segment.p0.x) + b * (segment.c2.x - segment.c1.x) + c * (segment.p3.x - segment.c2.x),
    y: a * (segment.c1.y - segment.p0.y) + b * (segment.c2.y - segment.c1.y) + c * (segment.p3.y - segment.c2.y),
    z: a * (segment.c1.z - segment.p0.z) + b * (segment.c2.z - segment.c1.z) + c * (segment.p3.z - segment.c2.z),
  }
}

/** Arc length of a cubic over [t0, t1] by Simpson integration of |B'(t)|. */
function cubicArcLengthBetween(
  segment: CubicSegmentVectors,
  t0: number,
  t1: number,
): number {
  if (!(t1 > t0)) {
    return 0
  }
  const steps = 8
  const h = (t1 - t0) / steps
  let sum = 0
  for (let k = 0; k <= steps; k += 1) {
    const t = t0 + k * h
    const speed = vecLength(evaluateCubicDerivative(segment, t))
    const weight = k === 0 || k === steps ? 1 : k % 2 === 1 ? 4 : 2
    sum += weight * speed
  }
  return (sum * h) / 3
}

function splitCubicAtHalf(segment: CubicSegmentVectors): [
  CubicSegmentVectors,
  CubicSegmentVectors,
] {
  const mid = (a: Vec3, b: Vec3): Vec3 => ({
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2,
    z: (a.z + b.z) / 2,
  })
  const q0 = mid(segment.p0, segment.c1)
  const q1 = mid(segment.c1, segment.c2)
  const q2 = mid(segment.c2, segment.p3)
  const r0 = mid(q0, q1)
  const r1 = mid(q1, q2)
  const s = mid(r0, r1)
  return [
    { p0: segment.p0, c1: q0, c2: r0, p3: s },
    { p0: s, c1: r1, c2: q2, p3: segment.p3 },
  ]
}

function pointToChordLineDistance(point: Vec3, a: Vec3, b: Vec3): number {
  const ab = sub(b, a)
  const len = vecLength(ab)
  if (!(len > 1e-12)) {
    return vecDistance(point, a)
  }
  return vecLength(cross(sub(point, a), ab)) / len
}

interface ArcLeaf {
  readonly segmentIndex: number
  readonly t0: number
  readonly t1: number
  readonly startPoint: Vec3
  readonly endPoint: Vec3
  readonly startLength: number
  readonly length: number
}

export interface BezierArcLengthSamplerOptions {
  /** Flatness acceptance tolerance in meters (default 1e-3). */
  readonly toleranceMeters?: number
  /** Recursion bound for adaptive subdivision (default 14). */
  readonly maxDepth?: number
  /** Leaf sample budget; exceeding it refuses (default 8192). */
  readonly maxSamples?: number
  /**
   * Parent/world conversion applied to control points before measuring:
   * lengths and samples are then in the converted space. Rebuild the
   * sampler whenever the transform changes (e.g. non-uniform parent scale).
   */
  readonly transformPoint?: BezierPointTransform
}

/** One arc-length sample: position, path tangent and provenance. */
export interface BezierArcSample {
  readonly point: Vec3
  /** Unit path tangent in increasing-distance direction. */
  readonly tangent: Vec3
  /** False when the cubic derivative and neighbouring chords were undefined. */
  readonly tangentDefined: boolean
  readonly distance: number
  readonly fraction: number
  readonly segmentIndex: number
  readonly u: number
  readonly leafIndex: number
}

/**
 * Bounded adaptive arc-length table for one route. Subdivision is by
 * de Casteljau bisection until the control polygon is flat within
 * `toleranceMeters` (or the recursion bound), and inverse lookup brackets
 * the leaf by cumulative length then refines the parameter by bisection
 * against the exact cubic integral. Construction is deterministic:
 * identical records and options always produce identical tables.
 */
export class BezierArcLengthSampler {
  readonly record: BezierPathRecord
  readonly closed: boolean
  readonly totalLength: number
  readonly segmentCount: number
  readonly leafCount: number
  private readonly segments: readonly CubicSegmentVectors[]
  private readonly leaves: readonly ArcLeaf[]

  constructor(record: BezierPathRecord, options: BezierArcLengthSamplerOptions = {}) {
    const normalized = normalizeBezierPathRecord(record)
    const tolerance = options.toleranceMeters ?? DEFAULT_BEZIER_ARC_FLATNESS_METERS
    const maxDepth = options.maxDepth ?? DEFAULT_BEZIER_ARC_MAX_DEPTH
    const maxSamples = options.maxSamples ?? MAX_BEZIER_ARC_SAMPLES
    if (!Number.isFinite(tolerance) || tolerance <= 0) {
      throw new Error('Bezier arc-length toleranceMeters must be finite and positive')
    }
    if (!Number.isSafeInteger(maxDepth) || maxDepth < 0 || maxDepth > 24) {
      throw new Error('Bezier arc-length maxDepth must be an integer in 0..24')
    }
    if (!Number.isSafeInteger(maxSamples) || maxSamples < 1 || maxSamples > 65536) {
      throw new Error('Bezier arc-length maxSamples must be an integer in 1..65536')
    }
    const transform = options.transformPoint
    const xform = (point: Vec3, label: string): Vec3 =>
      transform === undefined
        ? cloneVec3(point)
        : finiteVec3(transform(cloneVec3(point)), label)
    const segments = segmentsFromAnchors(normalized.anchors, normalized.closed).map(
      (segment, index) => ({
        p0: xform(segment.p0, `Bezier segment ${index} start`),
        c1: xform(segment.c1, `Bezier segment ${index} control 1`),
        c2: xform(segment.c2, `Bezier segment ${index} control 2`),
        p3: xform(segment.p3, `Bezier segment ${index} end`),
      }),
    )
    const leaves: ArcLeaf[] = []
    let total = 0
    const budgetError = (): Error =>
      new Error(
        `Bezier arc-length sampler exceeded its sample budget (${maxSamples} leaves at tolerance ${tolerance} m, depth cap ${maxDepth}); aborted during subdivision — increase maxSamples or the flatness tolerance`,
      )
    if (segments.length > maxSamples) {
      throw budgetError()
    }
    segments.forEach((segment, segmentIndex) => {
      const stack: { cubic: CubicSegmentVectors; t0: number; t1: number; depth: number }[] = [
        { cubic: segment, t0: 0, t1: 1, depth: 0 },
      ]
      // Leaves are accounted DURING subdivision (completed + pending), so a
      // tiny budget against a deep recursion refuses after ~budget splits
      // instead of materializing up to 2^maxDepth nodes first.
      const ordered: { cubic: CubicSegmentVectors; t0: number; t1: number; depth: number }[] = []
      const accounted = (): number =>
        leaves.length + ordered.length + stack.length
      while (stack.length > 0) {
        const node = stack.pop() as (typeof stack)[number]
        const flatness = Math.max(
          pointToChordLineDistance(node.cubic.c1, node.cubic.p0, node.cubic.p3),
          pointToChordLineDistance(node.cubic.c2, node.cubic.p0, node.cubic.p3),
        )
        if (flatness <= tolerance || node.depth >= maxDepth) {
          ordered.push(node)
          continue
        }
        const [left, right] = splitCubicAtHalf(node.cubic)
        const midT = (node.t0 + node.t1) / 2
        stack.push({ cubic: right, t0: midT, t1: node.t1, depth: node.depth + 1 })
        stack.push({ cubic: left, t0: node.t0, t1: midT, depth: node.depth + 1 })
        if (accounted() > maxSamples) {
          throw budgetError()
        }
      }
      ordered.sort((a, b) => a.t0 - b.t0)
      for (const node of ordered) {
        const length = cubicArcLengthBetween(node.cubic, 0, 1)
        leaves.push({
          segmentIndex,
          t0: node.t0,
          t1: node.t1,
          startPoint: cloneVec3(node.cubic.p0),
          endPoint: cloneVec3(node.cubic.p3),
          startLength: total,
          length,
        })
        total += length
      }
    })
    if (!(total > BEZIER_DEGENERATE_LENGTH_METERS) || !Number.isFinite(total)) {
      throw new Error(
        'Bezier route is degenerate: total arc length is zero after space conversion',
      )
    }
    this.record = normalized
    this.closed = normalized.closed
    this.totalLength = total
    this.segmentCount = segments.length
    this.leafCount = leaves.length
    this.segments = segments
    this.leaves = leaves
  }

  private leafChordTangent(leafIndex: number): Vec3 | null {
    const leaf = this.leaves[leafIndex]
    const chord = sub(leaf.endPoint, leaf.startPoint)
    if (!(vecLength(chord) > 1e-12)) {
      return null
    }
    return normalizeVec(chord, 'Bezier leaf chord')
  }

  private fallbackTangent(leafIndex: number): Vec3 | null {
    for (let offset = 0; offset < this.leaves.length; offset += 1) {
      const forward = leafIndex + offset
      if (forward < this.leaves.length) {
        const tangent = this.leafChordTangent(forward)
        if (tangent !== null) {
          return tangent
        }
      }
      const backward = leafIndex - offset
      if (backward >= 0 && backward !== forward) {
        const tangent = this.leafChordTangent(backward)
        if (tangent !== null) {
          return tangent
        }
      }
    }
    return null
  }

  /** Sample by absolute arc length (meters, clamped to [0, totalLength]). */
  sampleAtDistance(distanceMeters: number): BezierArcSample {
    if (!Number.isFinite(distanceMeters)) {
      throw new Error('Bezier arc-length sample distance must be finite')
    }
    const total = this.totalLength
    let target = Math.min(Math.max(distanceMeters, 0), total)
    if (this.closed && target >= total) {
      target = 0
    }
    // Bracketed lookup: binary search over cumulative leaf lengths.
    let low = 0
    let high = this.leaves.length - 1
    while (low < high) {
      const mid = Math.floor((low + high) / 2)
      const end = this.leaves[mid].startLength + this.leaves[mid].length
      if (target <= end) {
        high = mid
      } else {
        low = mid + 1
      }
    }
    const leafIndex = low
    const leaf = this.leaves[leafIndex]
    const segment = this.segments[leaf.segmentIndex]
    const localTarget = target - leaf.startLength
    let u = leaf.t0
    if (leaf.length > 1e-12 && localTarget > 0) {
      if (localTarget >= leaf.length) {
        u = leaf.t1
      } else {
        // Bisection refinement against the exact cubic integral.
        let lo = leaf.t0
        let hi = leaf.t1
        for (let iteration = 0; iteration < 48; iteration += 1) {
          if (hi - lo <= 1e-13) {
            break
          }
          const mid = (lo + hi) / 2
          const partial = cubicArcLengthBetween(segment, leaf.t0, mid)
          if (partial < localTarget) {
            lo = mid
          } else {
            hi = mid
          }
        }
        u = (lo + hi) / 2
      }
    }
    const point = evaluateCubic(segment, u)
    const derivative = evaluateCubicDerivative(segment, u)
    const derivativeLength = vecLength(derivative)
    let tangent: Vec3
    let tangentDefined = true
    if (derivativeLength > 1e-10 && Number.isFinite(derivativeLength)) {
      tangent = scaleVec(derivative, 1 / derivativeLength)
    } else {
      tangentDefined = false
      const fallback = this.fallbackTangent(leafIndex)
      if (fallback === null) {
        throw new Error('Bezier route has no defined tangent at the requested distance')
      }
      tangent = fallback
    }
    return {
      point,
      tangent,
      tangentDefined,
      distance: target,
      fraction: total > 0 ? target / total : 0,
      segmentIndex: leaf.segmentIndex,
      u,
      leafIndex,
    }
  }

  /** Sample by normalized progress in [0, 1] (1 wraps to the start when closed). */
  sampleAtFraction(fraction: number): BezierArcSample {
    if (!Number.isFinite(fraction)) {
      throw new Error('Bezier arc-length sample fraction must be finite')
    }
    const clamped = Math.min(Math.max(fraction, 0), 1)
    return this.sampleAtDistance(clamped * this.totalLength)
  }

  /** Point only, by absolute arc length. */
  pointAtDistance(distanceMeters: number): Vec3 {
    return this.sampleAtDistance(distanceMeters).point
  }

  /**
   * Arc length from the route start to `(segmentIndex, u)` in this
   * sampler's space. Used to remap distance-curve keys across a space
   * conversion through their (segment, u) provenance.
   */
  distanceAtSegmentParameter(segmentIndex: number, u: number): number {
    if (
      !Number.isSafeInteger(segmentIndex)
      || segmentIndex < 0
      || segmentIndex >= this.segments.length
    ) {
      throw new Error(
        `Bezier segment index ${segmentIndex} is outside 0..${this.segments.length - 1}`,
      )
    }
    if (!Number.isFinite(u) || u < 0 || u > 1) {
      throw new Error('Bezier segment parameter u must be finite in [0, 1]')
    }
    let total = 0
    for (let index = 0; index < segmentIndex; index += 1) {
      total += cubicArcLengthBetween(this.segments[index], 0, 1)
    }
    total += cubicArcLengthBetween(this.segments[segmentIndex], 0, u)
    return total
  }
}

/** Total arc length of a route (optionally in a converted space). */
export function bezierRouteArcLength(
  record: BezierPathRecord,
  options: BezierArcLengthSamplerOptions = {},
): number {
  return new BezierArcLengthSampler(record, options).totalLength
}

/** One-off arc-length sample (builds a sampler; prefer the class to reuse). */
export function sampleBezierRouteAtDistance(
  record: BezierPathRecord,
  distanceMeters: number,
  options: BezierArcLengthSamplerOptions = {},
): BezierArcSample {
  return new BezierArcLengthSampler(record, options).sampleAtDistance(distanceMeters)
}

/* ------------------------------------------------------------------------
 * Parallel-transport frames
 * ---------------------------------------------------------------------- */

export interface ParallelTransportFrame {
  /** Unit path tangent. */
  readonly tangent: Vec3
  /** Unit normal carried by parallel transport (the up candidate). */
  readonly normal: Vec3
  /** Unit binormal, tangent × normal. */
  readonly binormal: Vec3
}

export interface ParallelTransportOptions {
  readonly closed?: boolean
  /** Preferred initial up hint (default +Y, deterministic fallbacks). */
  readonly initialUp?: Vec3
  /** Arc length at each tangent; used to distribute closed-loop twist. */
  readonly distances?: readonly number[]
  /** Total loop length for twist distribution (default: last distance). */
  readonly totalLength?: number
}

function initialNormalForTangent(tangent: Vec3, hint: Vec3 | undefined): Vec3 {
  const candidates: Vec3[] = []
  if (hint !== undefined) {
    candidates.push(normalizeVec(hint, 'initial up hint'))
  }
  candidates.push(
    { x: 0, y: 1, z: 0 },
    { x: 0, y: 0, z: 1 },
    { x: 1, y: 0, z: 0 },
    { x: 0, y: 0, z: -1 },
    { x: 0, y: -1, z: 0 },
    { x: -1, y: 0, z: 0 },
  )
  for (const candidate of candidates) {
    const projected = sub(candidate, scaleVec(tangent, dot(candidate, tangent)))
    if (vecLength(projected) > 1e-9) {
      return normalizeVec(projected, 'initial normal')
    }
  }
  throw new Error('Cannot build an initial frame normal for the requested tangent')
}

/** Minimal rotation carrying the previous frame's normal to the next tangent. */
function transportNormal(
  previousTangent: Vec3,
  nextTangent: Vec3,
  previousNormal: Vec3,
): Vec3 {
  const axis = cross(previousTangent, nextTangent)
  const sinAngle = vecLength(axis)
  const cosAngle = Math.min(1, Math.max(-1, dot(previousTangent, nextTangent)))
  let transported = previousNormal
  if (sinAngle > 1e-12) {
    const unitAxis = scaleVec(axis, 1 / sinAngle)
    transported = rotateAroundAxis(
      previousNormal,
      unitAxis,
      Math.atan2(sinAngle, cosAngle),
    )
  }
  const projected = sub(
    transported,
    scaleVec(nextTangent, dot(transported, nextTangent)),
  )
  if (!(vecLength(projected) > 1e-12)) {
    return initialNormalForTangent(nextTangent, previousNormal)
  }
  return normalizeVec(projected, 'transported normal')
}

/**
 * Sanitize a tangent sequence in increasing order: undefined entries retain
 * the last defined tangent, and a leading run takes the first defined one.
 * Zero-length entries are treated as undefined.
 */
export function retainLastDefinedTangents(
  tangents: readonly (Vec3 | null | undefined)[],
): Vec3[] {
  const defined: (Vec3 | null)[] = tangents.map((tangent) => {
    if (tangent === null || tangent === undefined || !isFiniteVec3(tangent)) {
      return null
    }
    const len = vecLength(tangent)
    return len > 1e-12 ? normalizeVec(tangent, 'tangent') : null
  })
  let firstDefined: Vec3 | null = null
  for (const tangent of defined) {
    if (tangent !== null) {
      firstDefined = tangent
      break
    }
  }
  if (firstDefined === null) {
    throw new Error('Parallel-transport frames need at least one defined tangent')
  }
  const result: Vec3[] = []
  let last: Vec3 = firstDefined
  for (const tangent of defined) {
    if (tangent !== null) {
      last = tangent
    }
    result.push({ ...last })
  }
  return result
}

export interface ParallelTransportResult {
  readonly frames: readonly ParallelTransportFrame[]
  /** Residual loop twist in degrees before distribution (0 when open). */
  readonly closedLoopTwistDegrees: number
}

/**
 * Parallel-transport an initial frame along a tangent sequence. For closed
 * loops the residual twist (transported end normal vs initial normal) is
 * distributed linearly with arc length/Action position so the seam frame
 * matches the start frame exactly in orientation. Tangents may contain
 * null/zero entries (stationary samples); they retain the last defined
 * tangent before transport.
 */
export function computeParallelTransportFrames(
  tangents: readonly (Vec3 | null | undefined)[],
  options: ParallelTransportOptions = {},
): ParallelTransportResult {
  if (tangents.length === 0) {
    throw new Error('Parallel-transport frames need at least one tangent')
  }
  const sanitized = retainLastDefinedTangents(tangents)
  const closed = options.closed === true
  const normals: Vec3[] = []
  let normal = initialNormalForTangent(sanitized[0], options.initialUp)
  normals.push(normal)
  for (let index = 1; index < sanitized.length; index += 1) {
    normal = transportNormal(sanitized[index - 1], sanitized[index], normal)
    normals.push(normal)
  }
  let twistDegrees = 0
  if (closed) {
    const lastTangent = sanitized[sanitized.length - 1]
    const firstTangent = sanitized[0]
    const endsAtStart =
      vecLength(sub(lastTangent, firstTangent)) <= 1e-9
    const endNormal = endsAtStart
      ? normals[normals.length - 1]
      : transportNormal(lastTangent, firstTangent, normals[normals.length - 1])
    const signedTwist = Math.atan2(
      dot(cross(endNormal, normals[0]), firstTangent),
      dot(endNormal, normals[0]),
    )
    twistDegrees = (signedTwist * 180) / Math.PI
    if (Math.abs(signedTwist) > 1e-12) {
      const distances = options.distances
      const totalLength =
        options.totalLength
        ?? (distances !== undefined && distances.length > 0
          ? distances[distances.length - 1]
          : 0)
      for (let index = 0; index < sanitized.length; index += 1) {
        let fraction: number
        if (distances !== undefined && totalLength > 0) {
          fraction = Math.min(Math.max(distances[index] / totalLength, 0), 1)
        } else if (sanitized.length > 1) {
          fraction = index / (sanitized.length - 1)
        } else {
          fraction = 0
        }
        // Distribute the residual twist linearly with position along the
        // loop; a seam-duplicate final sample lands exactly on the start.
        normals[index] = rotateAroundAxis(
          normals[index],
          sanitized[index],
          signedTwist * fraction,
        )
        const projected = sub(
          normals[index],
          scaleVec(sanitized[index], dot(normals[index], sanitized[index])),
        )
        if (vecLength(projected) > 1e-12) {
          normals[index] = normalizeVec(projected, 'twist-corrected normal')
        }
      }
    }
  }
  const frames = sanitized.map((tangent, index) => ({
    tangent: { ...tangent },
    normal: { ...normals[index] },
    binormal: normalizeVec(cross(tangent, normals[index]), 'binormal'),
  }))
  return { frames, closedLoopTwistDegrees: twistDegrees }
}

/* ------------------------------------------------------------------------
 * Route evaluator: sampler + distance-ordered parallel-transport frames
 * ---------------------------------------------------------------------- */

export interface BezierRouteEvaluatorOptions extends BezierArcLengthSamplerOptions {
  readonly initialUp?: Vec3
}

/** Arc-length sample enriched with parallel-transport frame axes. */
export interface BezierFrameSample extends BezierArcSample {
  readonly normal: Vec3
  readonly binormal: Vec3
}

/**
 * Seek-deterministic evaluator: frames are transported once along increasing
 * distance (with closed-loop twist distributed by distance), so sampling
 * any distance in any order yields the same frame. This is the evaluator
 * the motion sampler and both bakes share.
 */
export class BezierRouteEvaluator {
  readonly record: BezierPathRecord
  readonly sampler: BezierArcLengthSampler
  readonly totalLength: number
  readonly closed: boolean
  readonly closedLoopTwistDegrees: number
  private readonly leafFrames: readonly ParallelTransportFrame[]

  constructor(record: BezierPathRecord, options: BezierRouteEvaluatorOptions = {}) {
    this.sampler = new BezierArcLengthSampler(record, options)
    this.record = this.sampler.record
    this.totalLength = this.sampler.totalLength
    this.closed = this.sampler.closed
    // Transport over a dense deterministic grid in increasing distance,
    // including both endpoints; per-sample transport refines the frame
    // from the containing grid cell to the exact sample tangent.
    const leafTangents: Vec3[] = []
    const leafDistances: number[] = []
    const gridCount = Math.max(8, Math.min(512, this.sampler.leafCount))
    for (let index = 0; index <= gridCount; index += 1) {
      const distance = (index / gridCount) * this.totalLength
      const sample = this.sampler.sampleAtDistance(distance)
      leafTangents.push(sample.tangent)
      // Intended grid distance (a closed seam sample wraps to 0).
      leafDistances.push(distance)
    }
    const transported = computeParallelTransportFrames(leafTangents, {
      closed: this.closed,
      initialUp: options.initialUp,
      distances: leafDistances,
      totalLength: this.totalLength,
    })
    this.closedLoopTwistDegrees = transported.closedLoopTwistDegrees
    this.leafFrames = transported.frames
  }

  /** Frame sample at absolute arc length (closed length wraps to the seam). */
  sampleAtDistance(distanceMeters: number): BezierFrameSample {
    const sample = this.sampler.sampleAtDistance(distanceMeters)
    const frames = this.leafFrames
    const gridCount = frames.length - 1
    const position = sample.fraction * gridCount
    const lower = Math.min(Math.floor(position), gridCount)
    const lowerFrame = frames[lower]
    let normal = transportNormal(lowerFrame.tangent, sample.tangent, lowerFrame.normal)
    const tangent = sample.tangent
    const projected = sub(normal, scaleVec(tangent, dot(normal, tangent)))
    if (vecLength(projected) > 1e-12) {
      normal = normalizeVec(projected, 'evaluator normal')
    } else {
      normal = initialNormalForTangent(tangent, undefined)
    }
    return {
      ...sample,
      tangent: { ...tangent },
      normal,
      binormal: normalizeVec(cross(tangent, normal), 'evaluator binormal'),
    }
  }
}

/** Create a seek-deterministic route evaluator. */
export function createBezierRouteEvaluator(
  record: BezierPathRecord,
  options: BezierRouteEvaluatorOptions = {},
): BezierRouteEvaluator {
  return new BezierRouteEvaluator(record, options)
}

/* ------------------------------------------------------------------------
 * Distance-over-time curve evaluation (ease / stops / reversal)
 * ---------------------------------------------------------------------- */

function easingValue(easing: BezierDistanceEasing, u: number): number {
  switch (easing) {
    case 'linear':
      return u
    case 'ease-in':
      return u * u * u
    case 'ease-out':
      return 1 - Math.pow(1 - u, 3)
    case 'ease-in-out':
      return u * u * (3 - 2 * u)
    case 'hold':
      return 0
  }
}

function easingDerivative(easing: BezierDistanceEasing, u: number): number {
  switch (easing) {
    case 'linear':
      return 1
    case 'ease-in':
      return 3 * u * u
    case 'ease-out':
      return 3 * (1 - u) * (1 - u)
    case 'ease-in-out':
      return 6 * u * (1 - u)
    case 'hold':
      return 0
  }
}

function easingSecondDerivative(easing: BezierDistanceEasing, u: number): number {
  switch (easing) {
    case 'linear':
      return 0
    case 'ease-in':
      return 6 * u
    case 'ease-out':
      return -6 * (1 - u)
    case 'ease-in-out':
      return 6 - 12 * u
    case 'hold':
      return 0
  }
}

export interface BezierDistanceEvaluation {
  readonly distanceMeters: number
  /** Signed speed along the path in m/s (negative while reversing). */
  readonly speedMetersPerSecond: number
  readonly accelerationMetersPerSecondSquared: number
  readonly intervalIndex: number
  readonly easing: BezierDistanceEasing
  readonly stationary: boolean
}

/**
 * Evaluate the distance curve at a relative time. Distances clamp to the
 * first/last key outside the keyed interval; speed and acceleration are
 * analytic within the selected interval (the outgoing interval at an
 * interior key boundary, the incoming one at the final key). A `hold`
 * interval (and any interval with equal endpoint distances) is a stop:
 * speed and acceleration are zero throughout.
 */
export function evaluateBezierDistanceCurve(
  curve: readonly BezierDistanceKey[],
  timeSeconds: number,
): BezierDistanceEvaluation {
  const issues = validateBezierDistanceCurve(curve)
  if (issues.length > 0) {
    throw new Error(`Invalid Bezier distance curve: ${issues.join('; ')}`)
  }
  if (!Number.isFinite(timeSeconds)) {
    throw new Error('Bezier distance curve time must be finite')
  }
  const first = curve[0]
  const last = curve[curve.length - 1]
  if (timeSeconds <= first.timeSeconds) {
    return {
      distanceMeters: first.distanceMeters,
      speedMetersPerSecond: 0,
      accelerationMetersPerSecondSquared: 0,
      intervalIndex: 0,
      easing: first.easing ?? 'linear',
      stationary: true,
    }
  }
  if (timeSeconds >= last.timeSeconds) {
    return {
      distanceMeters: last.distanceMeters,
      speedMetersPerSecond: 0,
      accelerationMetersPerSecondSquared: 0,
      intervalIndex: curve.length - 2,
      easing: curve[curve.length - 2].easing ?? 'linear',
      stationary: true,
    }
  }
  let index = 0
  while (index < curve.length - 2 && timeSeconds >= curve[index + 1].timeSeconds) {
    index += 1
  }
  const a = curve[index]
  const b = curve[index + 1]
  const easing = a.easing ?? 'linear'
  const spanTime = b.timeSeconds - a.timeSeconds
  const spanDistance = b.distanceMeters - a.distanceMeters
  const u = Math.min(Math.max((timeSeconds - a.timeSeconds) / spanTime, 0), 1)
  const distanceMeters = a.distanceMeters + spanDistance * easingValue(easing, u)
  const speedMetersPerSecond =
    (spanDistance * easingDerivative(easing, u)) / spanTime
  const acceleration =
    (spanDistance * easingSecondDerivative(easing, u)) / (spanTime * spanTime)
  return {
    distanceMeters,
    speedMetersPerSecond,
    accelerationMetersPerSecondSquared: acceleration,
    intervalIndex: index,
    easing,
    stationary: spanDistance === 0 || easing === 'hold',
  }
}

/* ------------------------------------------------------------------------
 * Motion sampling: route + curve -> positioned, framed, timed samples
 * ---------------------------------------------------------------------- */

export type BezierOrientationMode = 'path-forward' | 'travel-forward'

export interface BezierMotionSampleOptions extends BezierRouteEvaluatorOptions {
  /**
   * `path-forward` (default): orientation follows the path direction, so
   * stops and reversals never flip the traveller. `travel-forward` faces
   * the direction of travel and flips 180° when the sign of speed changes.
   */
  readonly orientation?: BezierOrientationMode
}

export interface BezierMotionSample {
  readonly timeSeconds: number
  readonly distanceMeters: number
  readonly fraction: number
  readonly speedMetersPerSecond: number
  readonly accelerationMetersPerSecondSquared: number
  readonly stationary: boolean
  /** True when the frame was inherited (stop or undefined tangent). */
  readonly tangentRetained: boolean
  readonly point: Vec3
  /** Path tangent (increasing-distance direction), retention applied. */
  readonly pathTangent: Vec3
  /** Orientation forward after the orientation mode is applied. */
  readonly forward: Vec3
  readonly up: Vec3
  readonly binormal: Vec3
  /** Camera-convention quaternion (forward = local -Z). */
  readonly rotation: Quaternion
  /** Node-convention quaternion (forward = local +Z). */
  readonly nodeRotation: Quaternion
  readonly segmentIndex: number
  readonly u: number
}

function applyOrientation(
  frame: ParallelTransportFrame,
  speed: number,
  mode: BezierOrientationMode,
): ParallelTransportFrame {
  if (mode === 'path-forward' || speed >= 0) {
    return frame
  }
  // 180° flip about the normal: forward and binormal negate, up is kept.
  return {
    tangent: scaleVec(frame.tangent, -1),
    normal: frame.normal,
    binormal: scaleVec(frame.binormal, -1),
  }
}

function validateCurveAgainstLength(
  curve: readonly BezierDistanceKey[],
  totalLength: number,
): void {
  const slack = 1e-9
  for (const key of curve) {
    if (key.distanceMeters < -slack || key.distanceMeters > totalLength + slack) {
      throw new Error(
        `Bezier distance key "${key.id}" distance ${key.distanceMeters} m is outside the route length 0..${totalLength} m`,
      )
    }
  }
}

/** Single seek-deterministic motion sample (no cross-sample retention). */
function motionSampleFromEvaluator(
  evaluator: BezierRouteEvaluator,
  curve: readonly BezierDistanceKey[],
  timeSeconds: number,
  orientation: BezierOrientationMode,
): BezierMotionSample {
  const evaluation = evaluateBezierDistanceCurve(curve, timeSeconds)
  const clampedDistance = Math.min(
    Math.max(evaluation.distanceMeters, 0),
    evaluator.totalLength,
  )
  const frame = evaluator.sampleAtDistance(clampedDistance)
  const oriented = applyOrientation(
    { tangent: frame.tangent, normal: frame.normal, binormal: frame.binormal },
    evaluation.speedMetersPerSecond,
    orientation,
  )
  return {
    timeSeconds,
    distanceMeters: frame.distance,
    fraction: frame.fraction,
    speedMetersPerSecond: evaluation.speedMetersPerSecond,
    accelerationMetersPerSecondSquared:
      evaluation.accelerationMetersPerSecondSquared,
    stationary: evaluation.stationary || evaluation.speedMetersPerSecond === 0,
    tangentRetained: !frame.tangentDefined,
    point: frame.point,
    pathTangent: frame.tangent,
    forward: oriented.tangent,
    up: oriented.normal,
    binormal: oriented.binormal,
    rotation: cameraQuatFromForwardUp(oriented.tangent, oriented.normal),
    nodeRotation: nodeQuatFromForwardUp(oriented.tangent, oriented.normal),
    segmentIndex: frame.segmentIndex,
    u: frame.u,
  }
}

/**
 * Sample route motion at relative times. Preprocessing runs in increasing
 * time order: across stationary intervals (and any sample whose cubic
 * tangent is undefined) the traveller retains the last defined frame
 * exactly, so stops are bit-stable and seek order never matters for the
 * underlying route frames. Results are returned in the caller's order.
 */
export function sampleBezierRouteMotion(
  record: BezierPathRecord,
  curve: readonly BezierDistanceKey[],
  timesSeconds: readonly number[],
  options: BezierMotionSampleOptions = {},
): BezierMotionSample[] {
  const evaluator = createBezierRouteEvaluator(record, options)
  const validatedCurve = createBezierDistanceCurve(curve)
  validateCurveAgainstLength(validatedCurve, evaluator.totalLength)
  const orientation = options.orientation ?? 'path-forward'
  if (orientation !== 'path-forward' && orientation !== 'travel-forward') {
    throw new Error("Bezier orientation must be 'path-forward' or 'travel-forward'")
  }
  interface Raw {
    readonly timeSeconds: number
    readonly evaluation: BezierDistanceEvaluation
    readonly frame: BezierFrameSample
  }
  const raws: Raw[] = timesSeconds.map((timeSeconds) => {
    if (!Number.isFinite(timeSeconds) || timeSeconds < 0) {
      throw new Error('Bezier motion sample times must be finite and non-negative')
    }
    const evaluation = evaluateBezierDistanceCurve(validatedCurve, timeSeconds)
    const clampedDistance = Math.min(
      Math.max(evaluation.distanceMeters, 0),
      evaluator.totalLength,
    )
    return {
      timeSeconds,
      evaluation,
      frame: evaluator.sampleAtDistance(clampedDistance),
    }
  })
  // Retention preprocessing in increasing time order.
  const order = raws
    .map((raw, index) => ({ raw, index }))
    .sort((a, b) => a.raw.timeSeconds - b.raw.timeSeconds || a.index - b.index)
  const retainedFrames = new Array<ParallelTransportFrame>(raws.length)
  const retainedFlags = new Array<boolean>(raws.length).fill(false)
  let lastDefined: ParallelTransportFrame | null = null
  let previousDistance: number | null = null
  for (const { raw, index } of order) {
    const rawFrame: ParallelTransportFrame = {
      tangent: raw.frame.tangent,
      normal: raw.frame.normal,
      binormal: raw.frame.binormal,
    }
    // A genuine stop repeats the previous sample's distance; a clamped
    // terminal sample (also zero-speed) moved to reach its distance and
    // keeps its own endpoint frame.
    const atSameDistanceAsPrevious =
      previousDistance !== null
      && Math.abs(raw.evaluation.distanceMeters - previousDistance) <= 1e-12
    if (atSameDistanceAsPrevious && lastDefined !== null) {
      retainedFrames[index] = lastDefined
      retainedFlags[index] = true
    } else if (!raw.frame.tangentDefined && lastDefined !== null) {
      retainedFrames[index] = lastDefined
      retainedFlags[index] = true
    } else {
      retainedFrames[index] = rawFrame
      if (raw.frame.tangentDefined) {
        lastDefined = rawFrame
      }
    }
    previousDistance = raw.evaluation.distanceMeters
  }
  // Leading stationary/undefined samples keep their sampler fallback frame
  // (the first defined chord ahead); every later stationary sample retains
  // the last defined frame exactly, per the time-ordered pass above.
  const results: BezierMotionSample[] = raws.map((raw, index) => {
    const retained = retainedFlags[index]
    const baseFrame = retainedFrames[index]
    const speed = raw.evaluation.speedMetersPerSecond
    const oriented = applyOrientation(baseFrame, speed, orientation)
    return {
      timeSeconds: raw.timeSeconds,
      distanceMeters: raw.frame.distance,
      fraction: raw.frame.fraction,
      speedMetersPerSecond: speed,
      accelerationMetersPerSecondSquared:
        raw.evaluation.accelerationMetersPerSecondSquared,
      stationary: raw.evaluation.stationary || speed === 0,
      tangentRetained: retained,
      point: raw.frame.point,
      pathTangent: { ...baseFrame.tangent },
      forward: { ...oriented.tangent },
      up: { ...oriented.normal },
      binormal: { ...oriented.binormal },
      rotation: cameraQuatFromForwardUp(oriented.tangent, oriented.normal),
      nodeRotation: nodeQuatFromForwardUp(oriented.tangent, oriented.normal),
      segmentIndex: raw.frame.segmentIndex,
      u: raw.frame.u,
    }
  })
  return results
}

/* ------------------------------------------------------------------------
 * Equal-distance ticks and equal-time timing report
 * ---------------------------------------------------------------------- */

export interface BezierRouteTick {
  readonly index: number
  readonly intervals: number
  readonly distanceMeters: number
  readonly fraction: number
  readonly point: Vec3
  readonly tangent: Vec3
  readonly normal: Vec3
  readonly binormal: Vec3
  readonly rotation: Quaternion
  readonly nodeRotation: Quaternion
}

/**
 * Equal-distance ticks along the route: `intervals + 1` samples at arc
 * length `k·L/intervals`. On a closed route the final tick coincides with
 * the first in position and (twist-distributed) orientation.
 */
export function bezierRouteEqualDistanceTicks(
  record: BezierPathRecord,
  intervals: number,
  options: BezierRouteEvaluatorOptions = {},
): BezierRouteTick[] {
  if (!Number.isSafeInteger(intervals) || intervals < 1 || intervals > 4096) {
    throw new Error('Bezier equal-distance tick intervals must be an integer in 1..4096')
  }
  const evaluator = createBezierRouteEvaluator(record, options)
  const ticks: BezierRouteTick[] = []
  for (let index = 0; index <= intervals; index += 1) {
    const distance = (index / intervals) * evaluator.totalLength
    const sample = evaluator.sampleAtDistance(distance)
    ticks.push({
      index,
      intervals,
      distanceMeters: sample.distance,
      fraction: sample.fraction,
      point: sample.point,
      tangent: sample.tangent,
      normal: sample.normal,
      binormal: sample.binormal,
      rotation: cameraQuatFromForwardUp(sample.tangent, sample.normal),
      nodeRotation: nodeQuatFromForwardUp(sample.tangent, sample.normal),
    })
  }
  return ticks
}

/**
 * Equal-time timing report: motion samples (with speed and acceleration)
 * at `sampleCount + 1` evenly spaced times over the curve's keyed span.
 */
export function bezierRouteTimingReport(
  record: BezierPathRecord,
  curve: readonly BezierDistanceKey[],
  sampleCount: number,
  options: BezierMotionSampleOptions = {},
): BezierMotionSample[] {
  if (!Number.isSafeInteger(sampleCount) || sampleCount < 1 || sampleCount > 4096) {
    throw new Error('Bezier timing report sample count must be an integer in 1..4096')
  }
  const validated = createBezierDistanceCurve(curve)
  const start = validated[0].timeSeconds
  const end = validated[validated.length - 1].timeSeconds
  const times: number[] = []
  for (let index = 0; index <= sampleCount; index += 1) {
    times.push(start + ((end - start) * index) / sampleCount)
  }
  return sampleBezierRouteMotion(record, validated, times, options)
}

/* ------------------------------------------------------------------------
 * Path-to-keys bake (adaptive, tolerance-bounded, budget-refusing)
 * ---------------------------------------------------------------------- */

export interface BezierBakeLens {
  readonly fovDegrees?: number
  readonly orthoHeight?: number
  readonly shift?: { readonly x: number; readonly y: number }
}

export interface BezierCameraBakeOptions {
  readonly route: BezierPathRecord
  readonly distanceCurve?: readonly BezierDistanceKey[]
  readonly startFrame: number
  readonly endFrame: number
  /** Authored clip rate; defaults to the legacy rate via clipClock. */
  readonly fps?: number
  readonly lens?: BezierBakeLens
  /** Focus distance along forward for tangent mode. */
  readonly focusDistance?: number
  /** Fixed world aim point; when set, focus is the eye-to-aim distance. */
  readonly target?: Vec3
  readonly easing?: CameraKeyEasing
  /** Max positional deviation of the chord from the true curve (meters). */
  readonly toleranceMeters?: number
  /** Max frame gap between baked keys (default 24). */
  readonly maxFrameStep?: number
  /** Max adjacent key rotation in degrees (default 45). */
  readonly maxRotationStepDegrees?: number
  /**
   * Key budget; exceeding it refuses the bake. Defaults to 64
   * ({@link DEFAULT_BEZIER_CAMERA_BAKE_MAX_KEYS}); the flythrough adapter
   * additionally caps camera bakes at 64 keys.
   */
  readonly maxKeys?: number
  readonly orientation?: BezierOrientationMode
  readonly initialUp?: Vec3
  readonly transformPoint?: BezierPointTransform
}

export interface BezierBakeResult {
  readonly arcLength: number
  readonly durationFrames: number
  readonly durationSeconds: number
  readonly fps: number
  /**
   * Largest accepted-segment midpoint deviation *estimate* (meters): the
   * chord-vs-curve deviation measured at checkpoints of segments the bake
   * accepted. One-frame segments cannot be subdivided further and
   * contribute no estimate, so this is not a guaranteed error bound.
   */
  readonly maxDeviationMeters: number
  readonly maxRotationStepDegrees: number
  readonly evaluatedFrames: number
}

export interface BezierCameraBakePlan extends BezierBakeResult {
  readonly keys: readonly CameraPoseKey[]
}

interface BakePose {
  readonly frame: number
  readonly point: Vec3
  readonly rotation: Quaternion
  readonly focus: number
}

interface BakeCoreResult {
  readonly poses: readonly BakePose[]
  readonly stats: BezierBakeResult
}

function validateBakeTiming(
  startFrame: number,
  endFrame: number,
  fpsInput: number | undefined,
  toleranceMeters: number | undefined,
  maxFrameStep: number | undefined,
  maxRotationStepDegrees: number | undefined,
  maxKeys: number | undefined,
  maxKeysCap: number,
): {
  fps: number
  toleranceMeters: number
  maxFrameStep: number
  maxRotationStepDegrees: number
  maxKeys: number
  durationFrames: number
  durationSeconds: number
} {
  if (!Number.isSafeInteger(startFrame) || startFrame < 0) {
    throw new Error('Bezier bake startFrame must be a non-negative integer')
  }
  if (!Number.isSafeInteger(endFrame) || endFrame < 0) {
    throw new Error('Bezier bake endFrame must be a non-negative integer')
  }
  if (endFrame <= startFrame) {
    throw new Error(
      `Bezier bake range ${startFrame}–${endFrame} needs at least one frame step`,
    )
  }
  const fps = fpsInput ?? DEFAULT_CLIP_FPS
  // frameToSeconds asserts a positive integer rate; call it for validation.
  frameToSeconds(0, fps)
  const tolerance = toleranceMeters ?? 0.01
  if (!Number.isFinite(tolerance) || tolerance <= 0) {
    throw new Error('Bezier bake toleranceMeters must be finite and positive')
  }
  const frameStep = maxFrameStep ?? 24
  if (!Number.isFinite(frameStep) || frameStep < 1) {
    throw new Error('Bezier bake maxFrameStep must be finite and >= 1')
  }
  const rotationStep = maxRotationStepDegrees ?? 45
  if (!Number.isFinite(rotationStep) || rotationStep <= 0 || rotationStep > 180) {
    throw new Error(
      'Bezier bake maxRotationStepDegrees must be finite with 0 < step <= 180',
    )
  }
  const keyBudget = maxKeys ?? DEFAULT_BEZIER_CAMERA_BAKE_MAX_KEYS
  if (!Number.isSafeInteger(keyBudget) || keyBudget < 2 || keyBudget > maxKeysCap) {
    throw new Error(
      `Bezier bake maxKeys must be an integer in 2..${maxKeysCap}; received ${maxKeys}`,
    )
  }
  const durationFrames = endFrame - startFrame
  const minimumKeys = Math.ceil(durationFrames / frameStep) + 1
  if (minimumKeys > keyBudget) {
    throw new Error(
      `Bezier bake would generate at least ${minimumKeys} keys at maxFrameStep ${frameStep} (budget ${keyBudget}); increase maxFrameStep or maxKeys`,
    )
  }
  return {
    fps,
    toleranceMeters: tolerance,
    maxFrameStep: frameStep,
    maxRotationStepDegrees: rotationStep,
    maxKeys: keyBudget,
    durationFrames,
    durationSeconds: frameToSeconds(durationFrames, fps),
  }
}

function bakeCore(
  timing: ReturnType<typeof validateBakeTiming>,
  startFrame: number,
  endFrame: number,
  poseAtFrame: (frame: number) => BakePose,
  arcLength: number,
): BakeCoreResult {
  const cache = new Map<number, BakePose>()
  const pose = (frame: number): BakePose => {
    const cached = cache.get(frame)
    if (cached !== undefined) {
      return cached
    }
    const computed = poseAtFrame(frame)
    cache.set(frame, computed)
    return computed
  }
  const acceptedFrames = new Set<number>([startFrame, endFrame])
  let maxDeviation = 0
  let maxRotation = 0
  const budgetError = (): Error =>
    new Error(
      `Bezier bake exceeded its key budget (${timing.maxKeys} keys at tolerance ${timing.toleranceMeters} m, max rotation step ${timing.maxRotationStepDegrees}°); increase toleranceMeters or maxKeys, or shorten the range — no keys were written`,
    )
  const visit = (a: number, b: number): void => {
    const poseA = pose(a)
    const poseB = pose(b)
    if (b - a <= 1) {
      return
    }
    const mid = Math.floor((a + b) / 2)
    const poseM = pose(mid)
    const lerpPoint = {
      x: (poseA.point.x + poseB.point.x) / 2,
      y: (poseA.point.y + poseB.point.y) / 2,
      z: (poseA.point.z + poseB.point.z) / 2,
    }
    const deviation = vecDistance(poseM.point, lerpPoint)
    const slerped = slerpQuaternion(poseA.rotation, poseB.rotation, 0.5)
    const rotationDeviation = cameraQuatAngleDegrees(poseM.rotation, slerped)
    const segmentRotation = cameraQuatAngleDegrees(poseA.rotation, poseB.rotation)
    const forced = b - a > timing.maxFrameStep
    const acceptable =
      !forced
      && deviation <= timing.toleranceMeters
      && rotationDeviation <= timing.maxRotationStepDegrees + 1e-9
      && segmentRotation <= timing.maxRotationStepDegrees + 1e-9
    if (acceptable) {
      maxDeviation = Math.max(maxDeviation, deviation)
      maxRotation = Math.max(maxRotation, segmentRotation)
      // The midpoint was only a checkpoint: it never becomes a key here.
      return
    }
    if (acceptedFrames.size + 1 > timing.maxKeys) {
      throw budgetError()
    }
    acceptedFrames.add(mid)
    visit(a, mid)
    visit(mid, b)
  }
  visit(startFrame, endFrame)
  const frames = [...acceptedFrames].sort((x, y) => x - y)
  if (frames.length > timing.maxKeys) {
    throw budgetError()
  }
  const poses = frames.map((frame) => pose(frame))
  let finalMaxRotation = 0
  for (let index = 1; index < poses.length; index += 1) {
    finalMaxRotation = Math.max(
      finalMaxRotation,
      cameraQuatAngleDegrees(poses[index - 1].rotation, poses[index].rotation),
    )
  }
  maxRotation = Math.max(maxRotation, finalMaxRotation)
  return {
    poses,
    stats: {
      arcLength,
      durationFrames: timing.durationFrames,
      durationSeconds: timing.durationSeconds,
      fps: timing.fps,
      maxDeviationMeters: maxDeviation,
      maxRotationStepDegrees: maxRotation,
      evaluatedFrames: cache.size,
    },
  }
}

function resolveBakeCurve(
  route: BezierPathRecord,
  curveInput: readonly BezierDistanceKey[] | undefined,
  evaluator: BezierRouteEvaluator,
  durationSeconds: number,
): readonly BezierDistanceKey[] {
  const curve =
    curveInput ?? route.distanceCurve ?? linearBezierDistanceCurve(
      evaluator.totalLength,
      durationSeconds,
    )
  const validated = createBezierDistanceCurve(curve)
  validateCurveAgainstLength(validated, evaluator.totalLength)
  return validated
}

/** Stateless up for fixed-target bakes (deterministic hint fallbacks). */
function targetUp(forward: Vec3, hint: Vec3 | undefined): Vec3 {
  const candidates: Vec3[] = []
  if (hint !== undefined) {
    candidates.push(normalizeVec(hint, 'aim up hint'))
  }
  candidates.push(
    { x: 0, y: 1, z: 0 },
    { x: 0, y: 0, z: -1 },
    { x: 1, y: 0, z: 0 },
  )
  for (const candidate of candidates) {
    const projected = sub(candidate, scaleVec(forward, dot(candidate, forward)))
    if (vecLength(projected) > 1e-9) {
      return normalizeVec(projected, 'aim up')
    }
  }
  throw new Error('Cannot stabilize aim up for the requested direction')
}

/**
 * Bake a route to ordinary editable camera keys over an inclusive frame
 * range. Sampling is seek-deterministic (route evaluator frames), frames
 * are taken from the authored clip rate via `clipClock`, and subdivision
 * stops when the chord deviation is within `toleranceMeters` and rotation
 * steps are within budget — otherwise the bake refuses rather than
 * returning a partial key set.
 */
export function bakeBezierRouteToCameraKeys(
  options: BezierCameraBakeOptions,
): BezierCameraBakePlan {
  const timing = validateBakeTiming(
    options.startFrame,
    options.endFrame,
    options.fps,
    options.toleranceMeters,
    options.maxFrameStep,
    options.maxRotationStepDegrees,
    options.maxKeys,
    MAX_BEZIER_POSE_BAKE_KEYS,
  )
  const evaluator = createBezierRouteEvaluator(options.route, {
    initialUp: options.initialUp,
    transformPoint: options.transformPoint,
  })
  const curve = resolveBakeCurve(
    options.route,
    options.distanceCurve,
    evaluator,
    timing.durationSeconds,
  )
  const target =
    options.target === undefined
      ? undefined
      : finiteVec3(options.target, 'Bezier bake target')
  let focusDistance = options.focusDistance
  if (target === undefined) {
    if (focusDistance === undefined) {
      throw new Error(
        'Bezier camera bake needs focusDistance (or a fixed target) for tangent mode',
      )
    }
    if (!Number.isFinite(focusDistance) || focusDistance <= 0) {
      throw new Error('Bezier camera bake focusDistance must be finite and positive')
    }
  }
  const easing = options.easing ?? 'linear'
  if (easing !== 'linear' && easing !== 'eased') {
    throw new Error("Bezier camera bake easing must be 'linear' or 'eased'")
  }
  const lens = options.lens ?? {}
  const poseAtFrame = (frame: number): BakePose => {
    const timeSeconds = frameToSeconds(frame - options.startFrame, timing.fps)
    const motion = motionSampleFromEvaluator(
      evaluator,
      curve,
      timeSeconds,
      options.orientation ?? 'path-forward',
    )
    let rotation: Quaternion
    let focus: number
    if (target !== undefined) {
      const offset = sub(target, motion.point)
      const aimDistance = vecLength(offset)
      if (!(aimDistance > 1e-6) || !Number.isFinite(aimDistance)) {
        throw new Error(
          `Bezier camera bake aim direction is zero at frame ${frame}: eye and target coincide`,
        )
      }
      const forward = normalizeVec(offset, 'Bezier bake aim direction')
      rotation = cameraQuatFromForwardUp(
        forward,
        targetUp(forward, options.initialUp),
      )
      focus = aimDistance
    } else {
      rotation = motion.rotation
      focus = focusDistance as number
    }
    return { frame, point: motion.point, rotation, focus }
  }
  const { poses, stats } = bakeCore(
    timing,
    options.startFrame,
    options.endFrame,
    poseAtFrame,
    evaluator.totalLength,
  )
  const keys: CameraPoseKey[] = poses.map((pose) => ({
    frame: pose.frame,
    eye: { ...pose.point },
    rotation: normalizeQuaternion(pose.rotation),
    focus: pose.focus,
    ...(lens.fovDegrees === undefined ? {} : { fovDegrees: lens.fovDegrees }),
    ...(lens.orthoHeight === undefined ? {} : { orthoHeight: lens.orthoHeight }),
    ...(lens.shift === undefined ? {} : { shift: { ...lens.shift } }),
    ...(easing === 'linear' ? {} : { easing }),
  }))
  return { keys, ...stats }
}

export interface BezierPoseBakeOptions {
  readonly route: BezierPathRecord
  readonly distanceCurve?: readonly BezierDistanceKey[]
  readonly startFrame: number
  readonly endFrame: number
  readonly fps?: number
  /** Max positional deviation of the chord from the true curve (meters). */
  readonly toleranceMeters?: number
  readonly maxFrameStep?: number
  readonly maxRotationStepDegrees?: number
  readonly maxKeys?: number
  readonly orientation?: BezierOrientationMode
  readonly initialUp?: Vec3
  readonly transformPoint?: BezierPointTransform
}

export interface BezierPoseBakePlan extends BezierBakeResult {
  readonly keys: readonly PoseKey[]
}

/**
 * Bake a route to ordinary editable node pose keys (parent-space position
 * plus node-convention rotation). Same adaptive tolerance and budget
 * refusal as the camera bake.
 */
export function bakeBezierRouteToPoseKeys(
  options: BezierPoseBakeOptions,
): BezierPoseBakePlan {
  const timing = validateBakeTiming(
    options.startFrame,
    options.endFrame,
    options.fps,
    options.toleranceMeters,
    options.maxFrameStep,
    options.maxRotationStepDegrees,
    options.maxKeys,
    MAX_BEZIER_POSE_BAKE_KEYS,
  )
  const evaluator = createBezierRouteEvaluator(options.route, {
    initialUp: options.initialUp,
    transformPoint: options.transformPoint,
  })
  const curve = resolveBakeCurve(
    options.route,
    options.distanceCurve,
    evaluator,
    timing.durationSeconds,
  )
  const poseAtFrame = (frame: number): BakePose => {
    const timeSeconds = frameToSeconds(frame - options.startFrame, timing.fps)
    const motion = motionSampleFromEvaluator(
      evaluator,
      curve,
      timeSeconds,
      options.orientation ?? 'path-forward',
    )
    return {
      frame,
      point: motion.point,
      rotation: motion.nodeRotation,
      focus: 0,
    }
  }
  const { poses, stats } = bakeCore(
    timing,
    options.startFrame,
    options.endFrame,
    poseAtFrame,
    evaluator.totalLength,
  )
  const keys: PoseKey[] = poses.map((pose) => ({
    frame: pose.frame,
    position: { ...pose.point },
    rotation: normalizeQuaternion(pose.rotation),
  }))
  return { keys, ...stats }
}

/* ------------------------------------------------------------------------
 * Deterministic readback summary
 * ---------------------------------------------------------------------- */

export interface BezierRouteSummary {
  readonly id: string
  readonly name: string
  readonly version: number
  readonly closed: boolean
  readonly space: BezierRouteSpace
  readonly parentId?: string
  readonly anchorCount: number
  readonly segmentCount: number
  readonly arcLengthMeters: number
  readonly arcSampleCount: number
  readonly hasDistanceCurve: boolean
  readonly distanceKeyCount: number
  /** Last distance-key time (curve span end), or null without a curve. */
  readonly durationSeconds: number | null
}

/** Bounded deterministic summary of a route record (readback-safe). */
export function bezierRouteSummary(
  record: BezierPathRecord,
  options: BezierArcLengthSamplerOptions = {},
): BezierRouteSummary {
  const normalized = normalizeBezierPathRecord(record)
  const sampler = new BezierArcLengthSampler(normalized, options)
  const curve = normalized.distanceCurve
  return {
    id: normalized.id,
    name: normalized.name,
    version: BEZIER_ROUTE_VERSION,
    closed: normalized.closed,
    space: normalized.space,
    ...(normalized.parentId === undefined
      ? {}
      : { parentId: normalized.parentId }),
    anchorCount: normalized.anchors.length,
    segmentCount: sampler.segmentCount,
    arcLengthMeters: sampler.totalLength,
    arcSampleCount: sampler.leafCount,
    hasDistanceCurve: curve !== undefined,
    distanceKeyCount: curve?.length ?? 0,
    durationSeconds:
      curve === undefined ? null : curve[curve.length - 1].timeSeconds,
  }
}

/** Authored rate for a clip-like value, via the shared clip clock. */
export function bezierBakeFpsForClip(clip: {
  readonly fps?: unknown
}): ClipFps {
  return resolveClipFps(clip)
}
