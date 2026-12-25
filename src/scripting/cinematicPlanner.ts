/**
 * A3 cinematic operation planner (lowpoly-modler-5pss.4.3).
 *
 * Shared operation registry + deterministic planner + pinned execution
 * contract for bounded cinematic operations. A `plan-cinematic` request
 * carries project generation, revision, sequence id, operation
 * name/version, affected range, explicit targets and typed parameters;
 * defaults are resolved once into a canonical request. The planner emits
 * a bounded diff (beats, dependencies, track inserts/removals,
 * shared consumers, limits, conflicts, out-of-scope proposals) and a
 * short-lived plan handle bound to the canonical inputs, requesting
 * role, target set and revision. No parallel/persisted scene is stored:
 * the plan record holds only the canonical request, the expanded native
 * commands it produced and the diff.
 *
 * Execution (in `liveEditorApi.ts`, the only writer) re-runs this
 * planner against current state under the session's exclusive editing
 * guard, validates every expanded command/target/permission including
 * nested shapes, denies raw edit batches / unrelated globals / file and
 * export operations by construction (callers supply a handle, never
 * commands), preflights the complete pinned native transaction and
 * applies it once as one undo step. Oversized plans return measured
 * costs and explicit split points instead of partial writes; a stale
 * plan is a fresh-inspection signal; uncertain acknowledgements are
 * reconciled against the actual lanes before any replan/retry.
 *
 * Executable in A3+A4+A5: `animate-material-property` v1 (the material
 * wake cue over A1 target sets + M03 property lanes), the A4 movement
 * recipes `create-flight-path` v1 (editable M08 Bézier route + M09
 * path constraint with reverse thrust separated from travel facing),
 * `bind-camera-to-subject` v1 (M10 chase/shoulder rig preview + pullback
 * seam via the shared cameraRigs evaluator) and `retime-sequence` v1
 * (M04 one-mapping ripple delegation with linked cues, cuts and nested
 * time mappings), plus the A5 lighting recipes `attach-spotlight` v1
 * (parented spot validated against the evaluated rig at entry/mid/
 * departure samples, intensity gated to zero before its cue frame),
 * `create-light-flicker` v1 (seeded, seek-stable relay envelope ending
 * in a held final state) and `animate-atmosphere` v1 (explicitly
 * authorized project-singleton ordered-fog density lanes only; sky
 * policy, volume scope and every other presentation global reject by
 * name). The remaining A5 catalog entry stays registered as a proposed
 * operation so hosts can advertise availability honestly and clients
 * fail closed with `operation-unavailable` instead of guessing.
 *
 * This module is pure with respect to the document: planning never
 * mutates it. The store is in-memory and short-lived.
 */

import * as THREE from 'three'
import {
  documentMaterials,
  type NamedCameraRecord,
  type ProjectDocument,
  type Quaternion,
  type Vec3,
} from '../editor/document'
import { clipPoseOverrides } from '../editor/animationPose'
import type { AnimationClip } from '../editor/animationTypes'
import {
  BEZIER_DEGENERATE_LENGTH_METERS,
  MAX_BEZIER_ROUTE_ANCHORS,
  bezierRouteArcLength,
  createBezierPathRecord,
  sampleBezierRouteMotion,
  validateBezierPathRecord,
} from '../editor/bezierRoutes'
import {
  PATH_CONSTRAINT_VERSION,
  preflightPathConstraints,
  validatePathConstraintRecords,
  type PathConstraintRecord,
} from '../editor/pathConstraints'
import {
  CAMERA_RIG_PROFILE_CONTROLS,
  CAMERA_RIG_PROFILE_KINDS,
  CAMERA_RIG_VERSION,
  applyCameraRigBake,
  cameraRigReferencedNodeIds,
  diagnoseCameraRigClearance,
  diagnoseCameraRigOwnership,
  sampleCameraRig,
  sampleCameraRigTransition,
  validateCameraRigRecord,
  type CameraRigPositionDriver,
  type CameraRigRecord,
} from '../editor/cameraRigs'
import { resolveClipFps, secondsToFrame, type Rational } from '../editor/clipClock'
import {
  clipContentDigest,
  enumerateTimeLanes,
  planDocumentTimeRemap,
  type TimeRemapOperation,
  type TimeRemapPlan,
  type TimeRemapScope,
} from '../editor/timeRemap'
import { mapNestedInstanceFrame } from '../editor/nestedClips'
import {
  attachLamp,
  createLamp,
  localPoseFromWorld,
  patchLamp,
  setLightPropertyKey,
} from '../editor/lampAuthoring'
import {
  LIGHT_PROPERTY_REGISTRY,
  evaluateClipLightRig,
} from '../editor/lightEvaluation'
import {
  PROJECT_PROPERTY_TARGET_ID,
  propertyDescriptorFor,
  propertyValueProblem,
  samplePropertyLaneValue,
  type PropertyDescriptor,
} from '../editor/propertyLanes'
import { documentTypedLights } from '../editor/typedLights'
import {
  MERGED_FOG_CINEMATIC_PROPERTY_REGISTRY,
  createOrderedFogPropertyRegistry,
} from '../viewport/orderedFog'
import {
  resolveCinematicBindingTargetSet,
  CinematicBindingsError,
  type CinematicBindingTargetSet,
} from './cinematicBindings'
import {
  MAX_BATCH_COMMANDS,
  validateEditBatch,
  type EditCommand,
  type PropertyCommandValue,
} from './editDsl'

// ---------------------------------------------------------------------------
// Constants / errors
// ---------------------------------------------------------------------------

export const CINEMATIC_PLAN_VERSION = 1
/** Native batch cap the expanded transaction must fit (single undo step). */
export const CINEMATIC_PLAN_MAX_COMMANDS = MAX_BATCH_COMMANDS
/** M03 per-lane key cap (existing + inserted keys). */
export const CINEMATIC_PLAN_MAX_KEYS_PER_LANE = 1024
/** Maximum explicit subject/material/consumer ids accepted on one request. */
export const CINEMATIC_PLAN_MAX_IDS = 256
/** Maximum timed values on one animate-material-property request. */
export const CINEMATIC_PLAN_MAX_VALUES = 1024
/** Short-lived store bound: oldest plans evict first. */
export const CINEMATIC_PLAN_STORE_MAX = 32

const STABLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export type CinematicPlannerErrorCode =
  | 'invalid-arguments'
  | 'stale-revision'
  | 'stale-generation'
  | 'unknown-operation'
  | 'operation-unavailable'
  | 'unknown-clip'
  | 'unknown-node'
  | 'no-matches'
  | 'ambiguous'
  | 'selection-not-matched'
  | 'unresolved-reference'
  | 'invalid-annotation'
  | 'cancelled'

export class CinematicPlannerError extends Error {
  readonly code: CinematicPlannerErrorCode
  /** True when the caller must re-inspect before replanning. */
  readonly freshInspection: boolean

  constructor(code: CinematicPlannerErrorCode, message: string, freshInspection = false) {
    super(message)
    this.name = 'CinematicPlannerError'
    this.code = code
    this.freshInspection = freshInspection || code === 'stale-revision' || code === 'stale-generation'
  }
}

function fail(code: CinematicPlannerErrorCode, message: string): never {
  throw new CinematicPlannerError(code, message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStableId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && STABLE_ID_PATTERN.test(value)
}

function checkIdList(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) fail('invalid-arguments', `${field} must be an array of stable ids`)
  if (value.length < 1 || value.length > CINEMATIC_PLAN_MAX_IDS) {
    fail('invalid-arguments', `${field} must contain 1..${CINEMATIC_PLAN_MAX_IDS} ids`)
  }
  const seen = new Set<string>()
  for (const entry of value) {
    if (!isStableId(entry)) fail('invalid-arguments', `${field} entries must be stable ids`)
    if (seen.has(entry)) fail('invalid-arguments', `${field} entries must be distinct (duplicate "${entry}")`)
    seen.add(entry)
  }
  return [...value]
}

/** Lane ids are composite M04 identifiers such as `pose:part-craft`. */
function checkLaneIdList(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) fail('invalid-arguments', `${field} must be an array of lane id strings`)
  if (value.length > 256) fail('invalid-arguments', `${field} must contain at most 256 lane ids`)
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim().length === 0 || entry.length > 256) {
      fail('invalid-arguments', `${field} entries must be nonblank lane id strings`)
    }
    if (seen.has(entry)) fail('invalid-arguments', `${field} entries must be distinct (duplicate "${entry}")`)
    seen.add(entry)
  }
  return [...value]
}

function distinctInOrder<T>(values: Iterable<T>): T[] {
  const seen = new Set<T>()
  const out: T[] = []
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value)
      out.push(value)
    }
  }
  return out
}

/**
 * Node ids that are one of `rootIds` or a descendant of one (parts and
 * groups). A group subject's material consumers are its descendant
 * parts, so shared-consumer acceptance follows the explicit selection
 * down the hierarchy — never sideways into unrelated parts.
 */
function descendantOrSelfNodeIds(document: ProjectDocument, rootIds: Iterable<string>): Set<string> {
  const roots = new Set(rootIds)
  const out = new Set<string>(roots)
  const childrenOf = new Map<string, string[]>()
  for (const node of [...document.groups, ...document.parts]) {
    const parentId = node.parentGroupId ?? null
    if (parentId === null) continue
    const siblings = childrenOf.get(parentId) ?? []
    siblings.push(node.id)
    childrenOf.set(parentId, siblings)
  }
  const stack = [...roots]
  const visited = new Set<string>()
  while (stack.length > 0) {
    const current = stack.pop()!
    if (visited.has(current)) continue
    visited.add(current)
    for (const child of childrenOf.get(current) ?? []) {
      out.add(child)
      stack.push(child)
    }
  }
  return out
}

/** Light + fog merged lane registry used for evaluated-rig beam checks. */
const SPOTLIGHT_EVALUATION_REGISTRY = createOrderedFogPropertyRegistry(LIGHT_PROPERTY_REGISTRY)

function isFiniteVec3(value: unknown): value is Vec3 {
  return (
    isRecord(value) &&
    typeof value.x === 'number' && Number.isFinite(value.x) &&
    typeof value.y === 'number' && Number.isFinite(value.y) &&
    typeof value.z === 'number' && Number.isFinite(value.z)
  )
}

function parseOptionalVec3(params: Record<string, unknown>, field: string): Vec3 | null {
  const value = params[field]
  if (value === undefined || value === null) return null
  if (!isFiniteVec3(value)) fail('invalid-arguments', `${field} must be a finite {x,y,z} vector or null`)
  return { x: value.x, y: value.y, z: value.z }
}

function isFiniteQuaternion(value: unknown): value is Quaternion {
  return (
    isRecord(value) &&
    typeof value.x === 'number' && Number.isFinite(value.x) &&
    typeof value.y === 'number' && Number.isFinite(value.y) &&
    typeof value.z === 'number' && Number.isFinite(value.z) &&
    typeof value.w === 'number' && Number.isFinite(value.w) &&
    Math.hypot(value.x, value.y, value.z, value.w) > 1e-9
  )
}

function parseOptionalQuaternion(params: Record<string, unknown>, field: string): Quaternion | null {
  const value = params[field]
  if (value === undefined || value === null) return null
  if (!isFiniteQuaternion(value)) {
    fail('invalid-arguments', `${field} must be a finite nonzero {x,y,z,w} quaternion or null`)
  }
  const quat = new THREE.Quaternion(value.x, value.y, value.z, value.w)
  // Canonical params are re-parsed on execute; skip re-normalization when
  // already unit within 1e-9 so the plan digest stays idempotent.
  if (Math.abs(quat.length() - 1) <= 1e-9) {
    return { x: value.x, y: value.y, z: value.z, w: value.w }
  }
  quat.normalize()
  return { x: quat.x, y: quat.y, z: quat.z, w: quat.w }
}

/** World quaternion whose local -Z forward points along `forward` (+Y up basis). */
function worldQuaternionFromForward(forward: Vec3): Quaternion | null {
  const f = new THREE.Vector3(forward.x, forward.y, forward.z)
  if (!(f.length() > 1e-9)) return null
  f.normalize()
  const zAxis = f.clone().negate()
  const xAxis = new THREE.Vector3(0, 1, 0).cross(zAxis)
  if (!(xAxis.length() > 1e-6)) return null
  xAxis.normalize()
  const yAxis = zAxis.clone().cross(xAxis).normalize()
  const quat = new THREE.Quaternion().setFromRotationMatrix(
    new THREE.Matrix4().makeBasis(xAxis, yAxis, zAxis),
  ).normalize()
  return { x: quat.x, y: quat.y, z: quat.z, w: quat.w }
}

/** World -Z forward direction of a normalized world quaternion. */
function forwardFromWorldQuaternion(quat: Quaternion): Vec3 {
  const v = new THREE.Vector3(0, 0, -1).applyQuaternion(
    new THREE.Quaternion(quat.x, quat.y, quat.z, quat.w).normalize(),
  )
  return { x: v.x, y: v.y, z: v.z }
}

function angleDegreesBetween(a: Vec3, b: Vec3): number {
  const na = Math.hypot(a.x, a.y, a.z)
  const nb = Math.hypot(b.x, b.y, b.z)
  if (!(na > 1e-9) || !(nb > 1e-9)) return Number.NaN
  const dot = (a.x * b.x + a.y * b.y + a.z * b.z) / (na * nb)
  return (Math.acos(Math.min(1, Math.max(-1, dot))) * 180) / Math.PI
}

function parseOptionalNumber(
  params: Record<string, unknown>,
  field: string,
  fallback: number,
): number {
  const value = params[field]
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail('invalid-arguments', `${field} must be a finite number`)
  }
  return value
}

function parseOptionalNonnegativeInt(
  params: Record<string, unknown>,
  field: string,
  fallback: number,
): number {
  const value = params[field]
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    fail('invalid-arguments', `${field} must be a nonnegative safe integer`)
  }
  return value as number
}

function parseOnConflict(params: Record<string, unknown>): 'reject' | 'overwrite' {
  const value = (params.onConflict ?? 'reject') as 'reject' | 'overwrite'
  if (value !== 'reject' && value !== 'overwrite') {
    fail('invalid-arguments', 'onConflict must be reject or overwrite')
  }
  return value
}

function rejectUnknownParams(params: Record<string, unknown>, allowed: ReadonlySet<string>, operation: string): void {
  for (const key of Object.keys(params)) {
    if (!allowed.has(key)) fail('invalid-arguments', `${operation} params: unknown field "${key}"`)
  }
}

// ---------------------------------------------------------------------------
// Canonical JSON + digest (deterministic across editor/helper)
// ---------------------------------------------------------------------------

/** Sorted-key JSON serialization; `undefined` members are omitted. */
export function canonicalCinematicJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const text = JSON.stringify(value)
    return text === undefined ? 'null' : text
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalCinematicJson(entry)).join(',')}]`
  }
  const keys = Object.keys(value as Record<string, unknown>).sort()
  const parts: string[] = []
  for (const key of keys) {
    const entry = (value as Record<string, unknown>)[key]
    if (entry === undefined) continue
    parts.push(`${JSON.stringify(key)}:${canonicalCinematicJson(entry)}`)
  }
  return `{${parts.join(',')}}`
}

function fnv1a32(text: string, basis: number): number {
  let hash = basis >>> 0
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

/** Deterministic 16-hex digest over canonical JSON (two FNV-1a passes). */
export function cinematicDigest(value: unknown): string {
  const text = canonicalCinematicJson(value)
  const a = fnv1a32(text, 2166136261).toString(16).padStart(8, '0')
  const b = fnv1a32(text, 4246732793).toString(16).padStart(8, '0')
  return `${a}${b}`
}

function valuesEqual(a: unknown, b: unknown): boolean {
  return canonicalCinematicJson(a) === canonicalCinematicJson(b)
}

// ---------------------------------------------------------------------------
// Operation registry (A4/A5 catalog; one executable recipe in A3)
// ---------------------------------------------------------------------------

export interface CinematicOperationInfo {
  name: string
  version: number
  /** Specialist that owns writes for this operation. */
  ownerRole: string
  /** Roles authorized to execute plans for this operation. */
  authorizedRoles: readonly string[]
  /** Native command types an expansion of this operation may contain. */
  commandTypes: readonly string[]
  available: boolean
  unavailableReason: string | null
  summary: string
}

export interface CinematicOperationDefinition extends CinematicOperationInfo {
  plan: ((ctx: CinematicOperationPlanContext) => CinematicOperationExpansion) | null
}

export interface CinematicOperationPlanContext {
  document: ProjectDocument
  revision: number
  sequenceId: string
  /** A1 explicit target set resolved for this request. */
  targetSet: CinematicBindingTargetSet
  /** Typed parameters (validated record; recipe narrows it). */
  params: Record<string, unknown>
  range: { startFrame: number; endFrame: number }
  lockedPartIds: ReadonlySet<string>
}

export interface CinematicOperationExpansion {
  commands: EditCommand[]
  tracks: CinematicPlanTrackDiff[]
  sharedConsumers: CinematicPlanSharedConsumer[]
  conflicts: CinematicPlanConflict[]
  /** Extra stable ids the diff names as dependencies (lamps, sockets…). */
  dependencies?: string[]
  /** Optional recipe-specific bounded diff views (A4 time/camera/target). */
  beats?: CinematicPlanDiff['beats']
  timeDiff?: CinematicPlanTimeDiff
  cameraDiff?: CinematicPlanCameraDiff
  targetDiff?: CinematicPlanTargetDiff
}

/** Bounded endpoint of one clip clock (from M04 `TimeRemapEndpoint`). */
export interface CinematicPlanTimeEndpoint {
  fps: number | null
  endFrame: number
  durationSeconds: Rational | null
}

/** Bounded time diff of one `retime-sequence` plan (no remap math in the recipe). */
export interface CinematicPlanTimeDiff {
  before: CinematicPlanTimeEndpoint | null
  after: CinematicPlanTimeEndpoint | null
  /** Content digest of the M04 nextClip (ground truth for reconcile). */
  nextClipDigest: string | null
  durationDeltaSeconds: number
  durationDeltaFrames: number
  operation: TimeRemapOperation
  scope: TimeRemapScope
  protectedLaneIds: string[]
  /** Linked cue markers with before/after frames. */
  linkedCues: Array<{ id: string; name: string; beforeFrame: number; afterFrame: number }>
  /** Authored camera cuts with before/after frames. */
  cuts: Array<{ id: string | null; cameraId: string; beforeFrame: number; afterFrame: number }>
  /** Nested instance start + exact source-frame mapping through the M07 core. */
  nestedMappings: Array<{
    instanceId: string
    sourceClipId: string
    beforeStartFrame: number
    afterStartFrame: number
    beforeRate: Rational
    afterRate: Rational
    sampleParentFrame: number | null
    beforeSourceFrame: number | null
    afterSourceFrame: number | null
  }>
  movedLanes: Array<{ laneId: string; ownerKind: string; movedCount: number; unchangedCount: number }>
  untouchedLaneIds: string[]
  warnings: string[]
}

/** Bounded camera preview and pullback seam diff of `bind-camera-to-subject`. */
export interface CinematicPlanCameraDiff {
  cameraId: string
  rigId: string | null
  profile: string
  blendInterval: { startFrame: number; endFrame: number }
  pullbackCameraId: string | null
  poses: Array<{
    frame: number
    eye: Vec3
    target: Vec3
    fovDegrees: number | null
    orthoHeight: number | null
    shift: { x: number; y: number }
  }>
  seam: Array<{
    frame: number
    blend: number
    eye: Vec3
    target: Vec3
    eyeDeltaMeters: number
    angleDegrees: number
    projection: string
  }>
  keyCollisions: Array<{ frame: number; channels: string[] }>
  clearance: Array<{ frame: number; code: string; message: string }>
}

/** Bounded target/path/beam/clearance diff of `create-flight-path`. */
export interface CinematicPlanTargetDiff {
  subjectNodeId: string | null
  routeId: string | null
  constraintId: string | null
  distanceMeters: number | null
  durationFrames: number | null
  facingAxis: string | null
  velocityMode: string
  reverseThrust: { startFrame: number; endFrame: number; distanceMeters: number } | null
  pathSamples: Array<{
    frame: number
    timeSeconds: number
    distanceMeters: number
    speedMetersPerSecond: number
    point: Vec3
    forward: Vec3
    stationary: boolean
  }>
  beamDiagnostics: Array<{ frame: number; lampId: string; code: string; message: string }>
  clearanceDiagnostics: Array<{ frame: number; rigId: string; code: string; message: string }>
}

interface PlannedLaneKey {
  frame: number
  value: PropertyCommandValue
  easing: 'linear' | 'eased'
}

/**
 * Diff one planned property lane against the clip's current lane:
 * inserts/overwrites/unchanged per frame, `key-conflict` under
 * `reject`, per-lane cap overflow, and one `set-property-key` command
 * per planned key (the wake cue's exact M03 arithmetic, shared by the
 * A5 recipes for light/project lanes).
 */
function planPropertyLaneKeys(input: {
  document: ProjectDocument
  sequenceId: string
  clipEndFrame: number
  range: { startFrame: number; endFrame: number }
  targetKind: string
  targetId: string
  property: string
  defaultEasing: 'linear' | 'eased'
  keys: PlannedLaneKey[]
  onConflict: 'reject' | 'overwrite'
  conflicts: CinematicPlanConflict[]
}): { commands: EditCommand[]; track: CinematicPlanTrackDiff } {
  const clip = input.document.clips.find((candidate) => candidate.id === input.sequenceId)!
  const lane = (clip.propertyTracks ?? []).find(
    (candidate) =>
      candidate.targetKind === input.targetKind &&
      candidate.targetId === input.targetId &&
      candidate.property === input.property,
  )
  const existingByFrame = new Map((lane?.keys ?? []).map((key) => [key.frame, key]))
  const inserts: number[] = []
  const overwrites: number[] = []
  const unchanged: number[] = []
  const commands: EditCommand[] = []
  const sorted = [...input.keys].sort((a, b) => a.frame - b.frame)
  for (const entry of sorted) {
    const existing = existingByFrame.get(entry.frame)
    if (existing === undefined) {
      inserts.push(entry.frame)
    } else if (valuesEqual(existing.value, entry.value) && (existing.easing ?? input.defaultEasing) === entry.easing) {
      unchanged.push(entry.frame)
    } else {
      overwrites.push(entry.frame)
      if (input.onConflict === 'reject') {
        input.conflicts.push({
          code: 'key-conflict',
          message: `${input.targetKind} "${input.targetId}" property "${input.property}" already has a different key at frame ${entry.frame}`,
          targetId: input.targetId,
          frame: entry.frame,
        })
      }
    }
    commands.push({
      type: 'set-property-key',
      clipId: input.sequenceId,
      targetKind: input.targetKind,
      targetId: input.targetId,
      property: input.property,
      frame: entry.frame,
      value: entry.value,
      easing: entry.easing,
    } as EditCommand)
  }
  const laneKeyCount = (lane?.keys.length ?? 0) + inserts.length
  if (laneKeyCount > CINEMATIC_PLAN_MAX_KEYS_PER_LANE) {
    input.conflicts.push({
      code: 'cap-overflow',
      message: `${input.targetKind} "${input.targetId}" lane would hold ${laneKeyCount} keys, cap ${CINEMATIC_PLAN_MAX_KEYS_PER_LANE}`,
      targetId: input.targetId,
    })
  }
  return {
    commands,
    track: {
      targetKind: input.targetKind,
      targetId: input.targetId,
      property: input.property,
      inserts,
      overwrites,
      unchanged,
      removals: [],
      existingKeyCount: lane?.keys.length ?? 0,
    },
  }
}

/**
 * Existing lane keys with planned keys applied over them (same-frame
 * planned keys win, mirroring sequential `set-property-key`
 * application). Invariant checks (spotlight gate, flicker hold) must
 * sample this merged lane: planned keys alone can look correct while
 * a surviving existing key breaks the invariant between them.
 */
function mergedLaneKeys(
  existingKeys: readonly { frame: number; value: PropertyCommandValue; easing?: 'linear' | 'eased' }[],
  plannedKeys: readonly PlannedLaneKey[],
): PlannedLaneKey[] {
  const byFrame = new Map<number, PlannedLaneKey>()
  for (const key of existingKeys) {
    byFrame.set(key.frame, {
      frame: key.frame,
      value: key.value,
      easing: key.easing ?? 'linear',
    })
  }
  for (const key of plannedKeys) byFrame.set(key.frame, key)
  return [...byFrame.values()].sort((a, b) => a.frame - b.frame)
}

function existingLaneKeys(
  document: ProjectDocument,
  sequenceId: string,
  targetKind: string,
  targetId: string,
  property: string,
): { frame: number; value: PropertyCommandValue; easing?: 'linear' | 'eased' }[] {
  const clip = document.clips.find((candidate) => candidate.id === sequenceId)
  const lane = (clip?.propertyTracks ?? []).find(
    (candidate) => candidate.targetKind === targetKind && candidate.targetId === targetId && candidate.property === property,
  )
  return (lane?.keys ?? []).map((key) => ({
    frame: key.frame,
    value: key.value as PropertyCommandValue,
    ...(key.easing !== undefined ? { easing: key.easing } : {}),
  }))
}

interface SelectedMaterialsResult {
  selectedMaterials: string[]
  sharedConsumers: CinematicPlanSharedConsumer[]
}

/**
 * Resolve the explicit material subset for a material-lane recipe and
 * report shared-consumer fan-out. Consumers inside the explicit
 * selection (the affected set itself, plus descendants of subjects
 * and targets — a group subject's lamps are its descendant parts)
 * are accepted; owner descendants are not (materials derive from
 * subjects+targets only). Any other consumer is listed in the diff
 * and blocks the plan unless the caller accepts it explicitly with
 * `consumerPartIds` naming it or `allowSharedConsumers: true`. There
 * is no silent fan-out and no implicit material duplication: the
 * duplicate path is caller-side (duplicate the material record and
 * assign it to the intended parts first, as the fixture's per-relay
 * materials do), after which only the new material is addressed.
 */
function selectMaterialsWithSharedCheck(input: {
  document: ProjectDocument
  targetSet: CinematicBindingTargetSet
  explicitMaterialIds: string[] | null
  consumerPartIds: string[]
  allowSharedConsumers: boolean
  channel: string
  lockedPartIds: ReadonlySet<string>
  conflicts: CinematicPlanConflict[]
}): SelectedMaterialsResult {
  const push = (code: string, message: string, extra: Partial<CinematicPlanConflict> = {}): void => {
    input.conflicts.push({ code, message, ...extra })
  }
  const resolvedMaterials = input.targetSet.materialIds
  let selectedMaterials: string[]
  if (input.explicitMaterialIds !== null) {
    const resolved = new Set(resolvedMaterials)
    const denied = input.explicitMaterialIds.filter((id) => !resolved.has(id))
    if (denied.length > 0) {
      push('denied-target', `materialIds outside the resolved binding target set: ${denied.join(', ')}`, { targetIds: denied })
    }
    selectedMaterials = input.explicitMaterialIds.filter((id) => resolved.has(id))
  } else {
    selectedMaterials = [...resolvedMaterials]
  }
  if (selectedMaterials.length === 0 && input.conflicts.length === 0) {
    push('denied-target', 'binding target set resolves no materials to animate')
  }
  const materialsById = new Map(documentMaterials(input.document).map((material) => [material.id, material]))
  const consumerPartsOf = (materialId: string): string[] =>
    input.document.parts
      .filter((part) => part.mesh.faces.some((face) => face.materialId === materialId))
      .map((part) => part.id)
  // Accepted consumers: the affected set itself, descendants of the
  // explicit subjects/targets (bindings derive materials from those
  // only), plus caller-named parts. Owners are deliberately NOT
  // descendant roots: an owner grouping every sibling would silently
  // accept consumers the caller never selected (B3 regression).
  const accepted = new Set<string>([
    ...input.targetSet.affectedNodeIds,
    ...descendantOrSelfNodeIds(input.document, [
      ...input.targetSet.subjectNodeIds,
      ...input.targetSet.targetNodeIds,
    ]),
    ...input.consumerPartIds,
  ])
  const sharedConsumers: CinematicPlanSharedConsumer[] = []
  for (const materialId of selectedMaterials) {
    const consumers = consumerPartsOf(materialId)
    const outside = consumers.filter((partId) => !accepted.has(partId))
    sharedConsumers.push({
      materialId,
      consumerPartIds: consumers,
      outsideSelectionPartIds: outside,
      accepted: outside.length === 0 || input.allowSharedConsumers,
    })
    if (outside.length > 0 && !input.allowSharedConsumers) {
      push(
        'shared-consumer-outside-selection',
        `material "${materialId}" is also consumed by parts outside the explicit selection: ${outside.join(', ')}`,
        { targetId: materialId, targetIds: outside },
      )
    }
    const material = materialsById.get(materialId)
    if (input.channel === 'opacity' && material?.alphaMode === 'OPAQUE') {
      push('invalid-value', `material "${materialId}" declares alphaMode OPAQUE; opacity lanes are ignored on opaque materials`, { targetId: materialId })
    }
    for (const partId of consumers) {
      if (input.lockedPartIds.has(partId)) {
        push('locked-target', `material "${materialId}" consumer part "${partId}" is locked`, { targetId: materialId, targetIds: [partId] })
      }
    }
  }
  for (const partId of input.targetSet.subjectNodeIds) {
    if (input.lockedPartIds.has(partId)) {
      push('locked-target', `subject part "${partId}" is locked`, { targetIds: [partId] })
    }
  }
  return { selectedMaterials, sharedConsumers }
}

const WAKE_CHANNELS = ['emissiveStrength', 'emissive', 'opacity', 'tint'] as const
export type CinematicMaterialChannel = (typeof WAKE_CHANNELS)[number]

export interface CinematicTimedValue {
  frame: number
  value: PropertyCommandValue
  easing?: 'linear' | 'eased'
}

/** Typed parameters of `animate-material-property` (the A3 wake cue). */
export interface AnimateMaterialPropertyParams {
  /** M03 material channel; default resolved once to `emissiveStrength`. */
  channel?: CinematicMaterialChannel
  /** Explicit timed values (1..1024), absolute. */
  values: CinematicTimedValue[]
  /** Base easing for keys that omit it; default `linear`. */
  easing?: 'linear' | 'eased'
  /** Explicit subset of the resolved materials to animate. */
  materialIds?: string[]
  /** Explicit accepted shared-consumer part ids. */
  consumerPartIds?: string[]
  /** Existing differing keys at planned frames: reject (default) or overwrite. */
  onConflict?: 'reject' | 'overwrite'
  /** Accept consumers outside the affected set explicitly. Default false. */
  allowSharedConsumers?: boolean
}

interface WakeExpansionInput {
  channel: CinematicMaterialChannel
  values: CinematicTimedValue[]
  easing: 'linear' | 'eased'
  materialIds: string[] | null
  consumerPartIds: string[]
  onConflict: 'reject' | 'overwrite'
  allowSharedConsumers: boolean
}

function parseWakeParams(params: Record<string, unknown>): WakeExpansionInput {
  const allowed = new Set([
    'channel', 'values', 'easing', 'materialIds', 'consumerPartIds', 'onConflict', 'allowSharedConsumers',
  ])
  for (const key of Object.keys(params)) {
    if (!allowed.has(key)) fail('invalid-arguments', `animate-material-property params: unknown field "${key}"`)
  }
  const channel = (params.channel ?? 'emissiveStrength') as CinematicMaterialChannel
  if (!(WAKE_CHANNELS as readonly string[]).includes(channel)) {
    fail('invalid-arguments', `channel must be one of ${WAKE_CHANNELS.join(', ')}`)
  }
  const easing = (params.easing ?? 'linear') as 'linear' | 'eased'
  if (easing !== 'linear' && easing !== 'eased') fail('invalid-arguments', 'easing must be linear or eased')
  const onConflict = (params.onConflict ?? 'reject') as 'reject' | 'overwrite'
  if (onConflict !== 'reject' && onConflict !== 'overwrite') {
    fail('invalid-arguments', 'onConflict must be reject or overwrite')
  }
  if (!Array.isArray(params.values) || params.values.length < 1 || params.values.length > CINEMATIC_PLAN_MAX_VALUES) {
    fail('invalid-arguments', `values must contain 1..${CINEMATIC_PLAN_MAX_VALUES} timed values`)
  }
  const values: CinematicTimedValue[] = params.values.map((entry, index) => {
    if (!isRecord(entry)) fail('invalid-arguments', `values[${index}] must be an object`)
    for (const key of Object.keys(entry)) {
      if (!['frame', 'value', 'easing'].includes(key)) {
        fail('invalid-arguments', `values[${index}]: unknown field "${key}"`)
      }
    }
    if (!Number.isSafeInteger(entry.frame) || (entry.frame as number) < 0) {
      fail('invalid-arguments', `values[${index}].frame must be a nonnegative safe integer`)
    }
    if (!('value' in entry)) fail('invalid-arguments', `values[${index}].value is required`)
    const valueEasing = entry.easing as 'linear' | 'eased' | undefined
    if (valueEasing !== undefined && valueEasing !== 'linear' && valueEasing !== 'eased') {
      fail('invalid-arguments', `values[${index}].easing must be linear or eased`)
    }
    return {
      frame: entry.frame as number,
      value: entry.value as PropertyCommandValue,
      ...(valueEasing !== undefined ? { easing: valueEasing } : {}),
    }
  })
  return {
    channel,
    values,
    easing,
    materialIds: params.materialIds !== undefined ? checkIdList(params.materialIds, 'materialIds') : null,
    consumerPartIds: params.consumerPartIds !== undefined ? checkIdList(params.consumerPartIds, 'consumerPartIds') : [],
    onConflict,
    allowSharedConsumers: params.allowSharedConsumers === true,
  }
}

// ---------------------------------------------------------------------------
// A5: attach-spotlight
// ---------------------------------------------------------------------------

/** Authoritative aim semantics for `attach-spotlight`. */
export type AttachSpotlightAimMode = 'dynamic' | 'fixed-world'

/** Typed parameters of `attach-spotlight` (canonical form). */
export interface AttachSpotlightParams {
  /** Existing spot lamp id, or the new lamp id when `allowCreate`. */
  lampId: string
  allowCreate: boolean
  /** Explicit socket (parent) node id, inside the A1 target set. */
  socketNodeId: string
  /**
   * `dynamic` tracks `aimTargetNodeId` on every frame (explicit opt-in;
   * also the legacy implicit default when `aimTargetNodeId` is supplied).
   * `fixed-world` authors a fixed world aim direction while the socket
   * travels, reproducing R12's walking hotspot and rib termination.
   */
  aimMode: AttachSpotlightAimMode
  /** Dynamic mode: explicit aim target node id, inside the A1 target set. */
  aimTargetNodeId: string | null
  aimOffset: Vec3 | null
  /** Fixed-world mode: authored world-space unit aim direction (-Z forward). */
  fixedAimDirection: Vec3 | null
  /** Fixed-world mode: authored world-space orientation quaternion. */
  fixedAimRotation: Quaternion | null
  /** Fixed-world mode: derive world aim from socket -> anchor at `fixedAimFrame`. */
  fixedAimAnchorNodeId: string | null
  /** Anchor offset in the anchor's parent space (same semantics as `aimOffset`). */
  fixedAimOffset: Vec3 | null
  /** Reference frame where the fixed world aim is authored (default: last sample). */
  fixedAimFrame: number | null
  /** Minimum transverse socket sweep (m) across samples for a walking hotspot. */
  minSocketTravelMeters: number
  /** Require R12-style fixed-world walking hotspot; dynamic aim blocks with a divergence conflict. */
  expectWalkingHotspot: boolean
  /** Optional R08 shadow atlas flag on the authored lamp. */
  shadowEnabled: boolean | null
  /** Optional R08 shadow strength on the authored lamp. */
  shadowWeight: number | null
  /** Socket-local lamp position; null keeps an existing lamp's pose. */
  localPosition: Vec3 | null
  name: string | null
  color: readonly [number, number, number] | null
  innerAngleDegrees: number
  outerAngleDegrees: number
  rangeMeters: number
  peakIntensity: number
  /** First frame the gate opens; intensity is 0 before it. */
  cueFrame: number
  rampFrames: number
  onConflict: 'reject' | 'overwrite'
  beamToleranceDegrees: number
  /** Evaluated beam-check samples (entry/mid/departure by default). */
  sampleFrames: number[]
}

const SPOTLIGHT_FIELDS = new Set([
  'lampId', 'allowCreate', 'socketNodeId', 'aimMode', 'aimTargetNodeId', 'aimOffset',
  'fixedAimDirection', 'fixedAimRotation', 'fixedAimAnchorNodeId', 'fixedAimOffset',
  'fixedAimFrame', 'minSocketTravelMeters', 'expectWalkingHotspot',
  'shadowEnabled', 'shadowWeight',
  'localPosition', 'position', 'name', 'color',
  'innerAngleDegrees', 'outerAngleDegrees', 'rangeMeters', 'range',
  'peakIntensity', 'intensity', 'cueFrame', 'rampFrames', 'onConflict',
  'beamToleranceDegrees', 'sampleFrames',
])

function parseAttachSpotlightParams(
  params: Record<string, unknown>,
  range: { startFrame: number; endFrame: number },
): AttachSpotlightParams {
  rejectUnknownParams(params, SPOTLIGHT_FIELDS, 'attach-spotlight')
  if (!isStableId(params.lampId)) fail('invalid-arguments', 'lampId must be a stable id')
  if (!isStableId(params.socketNodeId)) fail('invalid-arguments', 'socketNodeId must be a stable id')
  if (params.position !== undefined && params.localPosition !== undefined) {
    fail('invalid-arguments', 'position and localPosition are aliases; supply only one')
  }
  if (params.range !== undefined && params.rangeMeters !== undefined) {
    fail('invalid-arguments', 'range and rangeMeters are aliases; supply only one')
  }
  if (params.intensity !== undefined && params.peakIntensity !== undefined) {
    fail('invalid-arguments', 'intensity and peakIntensity are aliases; supply only one')
  }
  const merged: Record<string, unknown> = { ...params }
  if (merged.localPosition === undefined && merged.position !== undefined) merged.localPosition = merged.position
  if (merged.rangeMeters === undefined && merged.range !== undefined) merged.rangeMeters = merged.range
  if (merged.peakIntensity === undefined && merged.intensity !== undefined) merged.peakIntensity = merged.intensity
  const fixedDirectionInput = parseOptionalVec3(merged, 'fixedAimDirection')
  const fixedRotationInput = parseOptionalQuaternion(merged, 'fixedAimRotation')
  const fixedAnchor = merged.fixedAimAnchorNodeId === undefined || merged.fixedAimAnchorNodeId === null
    ? null
    : (isStableId(merged.fixedAimAnchorNodeId)
      ? merged.fixedAimAnchorNodeId as string
      : fail('invalid-arguments', 'fixedAimAnchorNodeId must be a stable id'))
  const fixedFields = [fixedDirectionInput !== null, fixedRotationInput !== null, fixedAnchor !== null]
  if (fixedFields.filter(Boolean).length > 1) {
    fail('invalid-arguments', 'fixedAimDirection, fixedAimRotation and fixedAimAnchorNodeId are mutually exclusive')
  }
  const hasFixedParams = fixedFields.some(Boolean) ||
    (merged.fixedAimFrame !== undefined && merged.fixedAimFrame !== null) ||
    (merged.fixedAimOffset !== undefined && merged.fixedAimOffset !== null)
  let aimMode: AttachSpotlightAimMode
  if (merged.aimMode !== undefined) {
    if (merged.aimMode !== 'dynamic' && merged.aimMode !== 'fixed-world') {
      fail('invalid-arguments', 'aimMode must be "dynamic" or "fixed-world"')
    }
    aimMode = merged.aimMode
  } else {
    aimMode = hasFixedParams ? 'fixed-world' : 'dynamic'
  }
  if (aimMode === 'fixed-world') {
    if (merged.aimTargetNodeId !== undefined && merged.aimTargetNodeId !== null) {
      fail('invalid-arguments', 'fixed-world aim must not set aimTargetNodeId; use fixedAimDirection, fixedAimRotation or fixedAimAnchorNodeId')
    }
    if (fixedDirectionInput === null && fixedRotationInput === null && fixedAnchor === null) {
      fail('invalid-arguments', 'fixed-world aim requires fixedAimDirection, fixedAimRotation or fixedAimAnchorNodeId')
    }
    if (fixedAnchor === null && (
      (merged.fixedAimFrame !== undefined && merged.fixedAimFrame !== null) ||
      (merged.fixedAimOffset !== undefined && merged.fixedAimOffset !== null)
    )) {
      fail('invalid-arguments', 'fixedAimFrame and fixedAimOffset require fixedAimAnchorNodeId')
    }
  }
  let color: readonly [number, number, number] | null = null
  if (merged.color !== undefined && merged.color !== null) {
    const c = merged.color
    if (
      !Array.isArray(c) || c.length !== 3 ||
      c.some((channel) => !Number.isSafeInteger(channel) || (channel as number) < 0 || (channel as number) > 255)
    ) {
      fail('invalid-arguments', 'color must be an [r,g,b] triple of integers 0-255 (sRGB bytes)')
    }
    color = [c[0] as number, c[1] as number, c[2] as number]
  }
  let sampleFrames: number[]
  if (merged.sampleFrames !== undefined) {
    if (!Array.isArray(merged.sampleFrames) || merged.sampleFrames.length < 1 || merged.sampleFrames.length > 16) {
      fail('invalid-arguments', 'sampleFrames must contain 1..16 integer frames')
    }
    for (const frame of merged.sampleFrames) {
      if (!Number.isSafeInteger(frame) || (frame as number) < 0) {
        fail('invalid-arguments', 'sampleFrames entries must be nonnegative safe integers')
      }
    }
    if (new Set(merged.sampleFrames).size !== merged.sampleFrames.length) {
      fail('invalid-arguments', 'sampleFrames entries must be distinct')
    }
    sampleFrames = [...(merged.sampleFrames as number[])].sort((a, b) => a - b)
  } else {
    const mid = Math.round((range.startFrame + range.endFrame) / 2)
    sampleFrames = [...new Set([range.startFrame, mid, range.endFrame])].sort((a, b) => a - b)
  }
  let fixedAimDirection: Vec3 | null = fixedDirectionInput
  if (fixedAimDirection !== null) {
    const length = Math.hypot(fixedAimDirection.x, fixedAimDirection.y, fixedAimDirection.z)
    if (!(length > 1e-9) || worldQuaternionFromForward(fixedAimDirection) === null) {
      fail('invalid-arguments', 'fixedAimDirection must be finite, nonzero and not parallel to world up')
    }
    fixedAimDirection = Math.abs(length - 1) <= 1e-9
      ? fixedAimDirection
      : {
          x: fixedAimDirection.x / length,
          y: fixedAimDirection.y / length,
          z: fixedAimDirection.z / length,
        }
  }
  const fixedAimFrame = merged.fixedAimFrame === undefined || merged.fixedAimFrame === null
    ? null
    : (Number.isSafeInteger(merged.fixedAimFrame) && (merged.fixedAimFrame as number) >= 0
      ? merged.fixedAimFrame as number
      : fail('invalid-arguments', 'fixedAimFrame must be a nonnegative safe integer'))
  if (fixedAimFrame !== null && aimMode !== 'fixed-world') {
    fail('invalid-arguments', 'fixedAimFrame requires fixed-world aim')
  }
  const cueFrame = parseOptionalNonnegativeInt(merged, 'cueFrame', range.startFrame)
  const aimTargetNodeId = aimMode === 'dynamic'
    ? (isStableId(merged.aimTargetNodeId)
      ? merged.aimTargetNodeId as string
      : fail('invalid-arguments', 'dynamic aim requires aimTargetNodeId to be a stable id'))
    : null
  return {
    lampId: params.lampId as string,
    allowCreate: merged.allowCreate === true,
    socketNodeId: params.socketNodeId as string,
    aimMode,
    aimTargetNodeId,
    aimOffset: aimMode === 'dynamic' ? parseOptionalVec3(merged, 'aimOffset') : null,
    fixedAimDirection,
    fixedAimRotation: fixedRotationInput,
    fixedAimAnchorNodeId: aimMode === 'fixed-world' ? fixedAnchor : null,
    fixedAimOffset: aimMode === 'fixed-world' && fixedAnchor !== null
      ? parseOptionalVec3(merged, 'fixedAimOffset')
      : null,
    fixedAimFrame,
    minSocketTravelMeters: parseOptionalNumber(merged, 'minSocketTravelMeters', 1),
    expectWalkingHotspot: merged.expectWalkingHotspot === true,
    shadowEnabled: merged.shadowEnabled === undefined || merged.shadowEnabled === null
      ? null
      : (typeof merged.shadowEnabled === 'boolean'
        ? merged.shadowEnabled
        : fail('invalid-arguments', 'shadowEnabled must be a boolean or null')),
    shadowWeight: merged.shadowWeight === undefined || merged.shadowWeight === null
      ? null
      : parseOptionalNumber(merged, 'shadowWeight', 1),
    localPosition: parseOptionalVec3(merged, 'localPosition'),
    name: (() => {
      if (merged.name === undefined || merged.name === null) return null
      if (typeof merged.name !== 'string' || merged.name.trim().length === 0) {
        fail('invalid-arguments', 'name must be a nonblank string when supplied')
      }
      return merged.name as string
    })(),
    color,
    innerAngleDegrees: parseOptionalNumber(merged, 'innerAngleDegrees', 12),
    outerAngleDegrees: parseOptionalNumber(merged, 'outerAngleDegrees', 30),
    rangeMeters: parseOptionalNumber(merged, 'rangeMeters', 12),
    peakIntensity: parseOptionalNumber(merged, 'peakIntensity', 3),
    cueFrame,
    rampFrames: parseOptionalNonnegativeInt(merged, 'rampFrames', 0),
    onConflict: parseOnConflict(merged),
    beamToleranceDegrees: parseOptionalNumber(merged, 'beamToleranceDegrees', 1),
    sampleFrames,
  }
}

function planAttachSpotlight(ctx: CinematicOperationPlanContext): CinematicOperationExpansion {
  const input = parseAttachSpotlightParams(ctx.params, ctx.range)
  const conflicts: CinematicPlanConflict[] = []
  const push = (code: string, message: string, extra: Partial<CinematicPlanConflict> = {}): void => {
    conflicts.push({ code, message, ...extra })
  }
  const clip = ctx.document.clips.find((candidate) => candidate.id === ctx.sequenceId)
  if (clip === undefined) fail('unknown-clip', `unknown sequence clip "${ctx.sequenceId}"`)
  const descriptor = propertyDescriptorFor('light', 'intensity', LIGHT_PROPERTY_REGISTRY)
  if (descriptor === undefined) fail('invalid-arguments', 'no light.intensity descriptor')

  // Domain checks (conflicts, never silent clamps).
  if (!(input.innerAngleDegrees >= 0 && input.innerAngleDegrees < 90)) {
    push('invalid-value', `innerAngleDegrees ${input.innerAngleDegrees} is outside [0, 90)`)
  }
  if (!(input.outerAngleDegrees >= 0 && input.outerAngleDegrees < 90)) {
    push('invalid-value', `outerAngleDegrees ${input.outerAngleDegrees} is outside [0, 90)`)
  }
  if (input.innerAngleDegrees > input.outerAngleDegrees) {
    push('invalid-value', `innerAngleDegrees ${input.innerAngleDegrees} exceeds outerAngleDegrees ${input.outerAngleDegrees}`)
  }
  if (!(Number.isFinite(input.rangeMeters) && input.rangeMeters > 0)) {
    push('invalid-value', `rangeMeters must be finite and > 0, received ${input.rangeMeters}`)
  }
  if (!(Number.isFinite(input.peakIntensity) && input.peakIntensity > 0)) {
    push('invalid-value', `peakIntensity must be finite and > 0, received ${input.peakIntensity}`)
  }
  if (!(input.beamToleranceDegrees > 0 && input.beamToleranceDegrees <= 15)) {
    push('invalid-value', `beamToleranceDegrees ${input.beamToleranceDegrees} is outside (0, 15]`)
  }
  if (!(Number.isFinite(input.minSocketTravelMeters) && input.minSocketTravelMeters > 0)) {
    push('invalid-value', `minSocketTravelMeters must be finite and > 0, received ${input.minSocketTravelMeters}`)
  }
  if (input.shadowWeight !== null && !(input.shadowWeight >= 0)) {
    push('invalid-value', `shadowWeight must be >= 0, received ${input.shadowWeight}`)
  }
  const referenceFrame = input.fixedAimFrame ?? input.sampleFrames[input.sampleFrames.length - 1]
  if (input.aimMode === 'fixed-world' && (referenceFrame > clip.endFrame || referenceFrame < 0)) {
    push('range-outside', `fixed aim reference frame ${referenceFrame} is outside clip "${clip.id}" 0..${clip.endFrame}`, { frame: referenceFrame })
  }
  if (input.cueFrame < ctx.range.startFrame || input.cueFrame > ctx.range.endFrame) {
    push('range-outside', `cueFrame ${input.cueFrame} is outside the affected range ${ctx.range.startFrame}..${ctx.range.endFrame}`, { frame: input.cueFrame })
  }
  if (input.cueFrame + input.rampFrames > ctx.range.endFrame) {
    push('range-outside', `cueFrame + rampFrames (${input.cueFrame + input.rampFrames}) exceeds the affected range end ${ctx.range.endFrame}`, { frame: input.cueFrame + input.rampFrames })
  }
  if (input.cueFrame + input.rampFrames > clip.endFrame) {
    push('range-outside', `cueFrame + rampFrames exceeds clip "${clip.id}" endFrame ${clip.endFrame}`, { frame: input.cueFrame + input.rampFrames })
  }
  for (const frame of input.sampleFrames) {
    if (frame < ctx.range.startFrame || frame > ctx.range.endFrame) {
      push('range-outside', `sample frame ${frame} is outside the affected range ${ctx.range.startFrame}..${ctx.range.endFrame}`, { frame })
    }
    if (frame > clip.endFrame) {
      push('range-outside', `sample frame ${frame} exceeds clip "${clip.id}" endFrame ${clip.endFrame}`, { frame })
    }
  }

  // Explicit socket/aim authorization inside the A1-resolved set.
  const allowedNodes = new Set<string>([
    ...ctx.targetSet.subjectNodeIds,
    ...ctx.targetSet.targetNodeIds,
    ...ctx.targetSet.ownerNodeIds,
    ...ctx.targetSet.affectedNodeIds,
  ])
  if (!allowedNodes.has(input.socketNodeId)) {
    push('denied-target', `socketNodeId "${input.socketNodeId}" is outside the resolved binding target set; select the socket explicitly (nodeIds/semanticId) before attaching`, { targetIds: [input.socketNodeId] })
  }
  if (input.aimTargetNodeId !== null) {
    if (!allowedNodes.has(input.aimTargetNodeId)) {
      push('denied-target', `aimTargetNodeId "${input.aimTargetNodeId}" is outside the resolved binding target set; select the aim target explicitly (nodeIds/semanticId) before attaching`, { targetIds: [input.aimTargetNodeId] })
    }
    if (input.socketNodeId === input.aimTargetNodeId) {
      push('cyclic-aim', `aimTargetNodeId "${input.aimTargetNodeId}" is the socket itself; aiming a lamp at its own parent is cyclic`)
    }
  }
  if (input.fixedAimAnchorNodeId !== null) {
    if (!allowedNodes.has(input.fixedAimAnchorNodeId)) {
      push('denied-target', `fixedAimAnchorNodeId "${input.fixedAimAnchorNodeId}" is outside the resolved binding target set; select the anchor explicitly (nodeIds/semanticId) before attaching`, { targetIds: [input.fixedAimAnchorNodeId] })
    }
    if (input.socketNodeId === input.fixedAimAnchorNodeId) {
      push('cyclic-aim', `fixedAimAnchorNodeId "${input.fixedAimAnchorNodeId}" is the socket itself; a fixed world aim cannot be derived from the socket`)
    }
  }
  for (const nodeId of [input.socketNodeId, input.aimTargetNodeId, input.fixedAimAnchorNodeId]) {
    if (nodeId !== null && ctx.lockedPartIds.has(nodeId)) {
      push('locked-target', `node "${nodeId}" is locked`, { targetIds: [nodeId] })
    }
  }
  if (input.aimMode === 'dynamic' && input.expectWalkingHotspot) {
    push(
      'aim-divergence',
      `dynamic aimTargetNodeId "${String(input.aimTargetNodeId)}" pins the hotspot to that node on every frame and cannot reproduce R12's fixed-aim walking hotspot (argmax (18,19)@240 -> (15,16.5)@300, rib termination @360); author aimMode "fixed-world" with fixedAimDirection, fixedAimRotation or fixedAimAnchorNodeId + fixedAimFrame, sampleFrames [240,300,360] and expectWalkingHotspot:true instead`,
      { targetIds: input.aimTargetNodeId !== null ? [input.aimTargetNodeId] : [] },
    )
  }

  // Lamp resolution: existing spot, or explicit creation.
  const existing = documentTypedLights(ctx.document).find((lamp) => lamp.id === input.lampId)
  if (existing === undefined && !input.allowCreate) {
    push('denied-target', `lamp "${input.lampId}" does not exist and allowCreate is false; existing-light attach requires an existing spot lamp`, { targetIds: [input.lampId] })
  }
  if (existing !== undefined && existing.kind !== 'spot') {
    push('unsupported-lamp-kind', `lamp "${input.lampId}" is a ${existing.kind} lamp; attach-spotlight requires a spot lamp (cone angles apply to spot only)`, { targetIds: [input.lampId] })
  }

  // Intensity gate keys: 0 from the range start until the cue, then an
  // optional ramp to the peak, held by lane clamping afterwards.
  const gateKeys: PlannedLaneKey[] = []
  const problem = propertyValueProblem(descriptor, input.peakIntensity)
  if (problem !== null) push('invalid-value', `peakIntensity: ${problem}`)
  if (input.cueFrame > ctx.range.startFrame) {
    // Hold flat zero through cueFrame-1 (the lane interpolates linearly,
    // so the zero must be re-keyed immediately before the cue), then
    // open at the cue (or start the ramp there).
    gateKeys.push({ frame: ctx.range.startFrame, value: 0, easing: 'linear' })
    if (input.cueFrame - 1 > ctx.range.startFrame) {
      gateKeys.push({ frame: input.cueFrame - 1, value: 0, easing: 'linear' })
    }
    gateKeys.push({ frame: input.cueFrame, value: input.rampFrames > 0 ? 0 : input.peakIntensity, easing: 'linear' })
  } else if (input.rampFrames > 0) {
    gateKeys.push({ frame: ctx.range.startFrame, value: 0, easing: 'linear' })
  }
  if (input.rampFrames > 0) {
    gateKeys.push({ frame: input.cueFrame + input.rampFrames, value: input.peakIntensity, easing: 'linear' })
  } else if (input.cueFrame === ctx.range.startFrame) {
    gateKeys.push({ frame: ctx.range.startFrame, value: input.peakIntensity, easing: 'linear' })
  }
  const lanePlan = planPropertyLaneKeys({
    document: ctx.document,
    sequenceId: ctx.sequenceId,
    clipEndFrame: clip.endFrame,
    range: ctx.range,
    targetKind: 'light',
    targetId: input.lampId,
    property: 'intensity',
    defaultEasing: 'linear',
    keys: gateKeys,
    onConflict: input.onConflict,
    conflicts,
  })

  // B1 regression: the gate must hold on the MERGED lane. Planned zero
  // keys at the range start and cue-1 do not clear a surviving
  // existing intermediate key (e.g. frame 5 = 3 with cue 10), which
  // leaves frames 5..8 lit. Sample the merged lane across the whole
  // pre-cue interval — at its boundaries and every key breakpoint
  // inside it (linear/eased interpolation between breakpoints is
  // covered by those samples) — and block on the first nonzero frame.
  if (input.cueFrame > ctx.range.startFrame) {
    const merged = mergedLaneKeys(
      existingLaneKeys(ctx.document, ctx.sequenceId, 'light', input.lampId, 'intensity'),
      gateKeys,
    )
    if (merged.length > 0) {
      const candidates = new Set<number>([ctx.range.startFrame, input.cueFrame - 1])
      for (const key of merged) {
        if (key.frame >= ctx.range.startFrame && key.frame < input.cueFrame) candidates.add(key.frame)
      }
      for (const frame of [...candidates].sort((a, b) => a - b)) {
        let sampled: unknown = undefined
        try {
          sampled = samplePropertyLaneValue(descriptor, merged, frame)
        } catch {
          sampled = undefined
        }
        if (typeof sampled !== 'number' || !Number.isFinite(sampled) || sampled !== 0) {
          push('gate-failed', `merged intensity lane is nonzero at frame ${frame} (value ${String(sampled)}) inside the pre-cue gate [${ctx.range.startFrame}, ${input.cueFrame}); a surviving existing key between the planned zero keys keeps the lamp lit before its cue — remove or overwrite that key first`, { frame, targetIds: [input.lampId] })
          break
        }
      }
    }
  }

  // Probe transform resolution: derive the authored fixed world aim and
  // its socket-local quaternion from the same evaluated rig used to
  // validate the beam. No proxy parts or parallel scene state.
  const buildCandidate = (
    aimTargetNodeId: string | null,
    aimOffset: Vec3 | null,
    rotation: Quaternion | null,
  ): ProjectDocument => {
    let working = ctx.document
    if (existing === undefined) {
      working = createLamp(working, {
        lampId: input.lampId,
        kind: 'spot',
        ...(input.name !== null ? { name: input.name } : {}),
        ...(input.color !== null ? { color: [...input.color] } : {}),
        enabled: true,
        intensity: input.peakIntensity,
        range: input.rangeMeters,
        innerAngleDegrees: input.innerAngleDegrees,
        outerAngleDegrees: input.outerAngleDegrees,
        parentNodeId: input.socketNodeId,
        position: input.localPosition ? { ...input.localPosition } : { x: 0, y: 0, z: 0 },
        ...(rotation !== null ? { rotation: { ...rotation } } : {}),
        ...(input.shadowEnabled !== null ? { shadowEnabled: input.shadowEnabled } : {}),
        ...(input.shadowWeight !== null ? { shadowWeight: input.shadowWeight } : {}),
        ...(aimTargetNodeId !== null ? { aimTargetNodeId } : {}),
        ...(aimOffset !== null ? { aimOffset: { ...aimOffset } } : {}),
      })
    } else if (existing.kind === 'spot') {
      if ((existing.parentNodeId ?? null) !== input.socketNodeId) {
        working = attachLamp(working, input.lampId, input.socketNodeId, { preserveWorld: false })
      }
      working = patchLamp(working, input.lampId, {
        enabled: true,
        intensity: input.peakIntensity,
        range: input.rangeMeters,
        innerAngleDegrees: input.innerAngleDegrees,
        outerAngleDegrees: input.outerAngleDegrees,
        ...(input.color !== null ? { color: [...input.color] as [number, number, number] } : {}),
        ...(input.localPosition !== null ? { position: { ...input.localPosition } } : {}),
        ...(rotation !== null ? { rotation: { ...rotation } } : {}),
        ...(input.shadowEnabled !== null ? { shadowEnabled: input.shadowEnabled } : {}),
        ...(input.shadowWeight !== null ? { shadowWeight: input.shadowWeight } : {}),
        aimTargetNodeId,
        ...(aimOffset !== null ? { aimOffset: { ...aimOffset } } : {}),
      })
    }
    for (const key of gateKeys) {
      working = setLightPropertyKey(working, ctx.sequenceId, input.lampId, 'intensity', key.frame, key.value as never, 'linear')
    }
    return working
  }

  const sampleRigEntry = (document: ProjectDocument, frame: number) => {
    const candidateClip = document.clips.find((entry) => entry.id === ctx.sequenceId)
    if (candidateClip === undefined) return null
    const rig = evaluateClipLightRig(document, candidateClip, frame, { registry: SPOTLIGHT_EVALUATION_REGISTRY })
    return rig.lights.find((lamp) => lamp.id === input.lampId) ?? null
  }

  let fixedLocalRotation: Quaternion | null = null
  let fixedWorldDirection: Vec3 | null = null
  let anchorWorldPoint: Vec3 | null = null
  if (input.aimMode === 'fixed-world') {
    try {
      const probeAimTarget = input.fixedAimAnchorNodeId
      const probe = buildCandidate(
        probeAimTarget,
        probeAimTarget !== null ? input.fixedAimOffset : null,
        { x: 0, y: 0, z: 0, w: 1 },
      )
      const entry = sampleRigEntry(probe, referenceFrame)
      if (entry === null || !entry.worldPoseResolved || entry.worldPosition === null || entry.direction === null) {
        push('beam-unresolved', `frame ${referenceFrame}: fixed aim could not sample the evaluated rig at the socket`, { frame: referenceFrame, targetIds: [input.lampId] })
      } else {
        let worldQuat: Quaternion | null = null
        if (probeAimTarget !== null) {
          if (!entry.aiming || entry.aimPoint === null) {
            push('beam-unresolved', `frame ${referenceFrame}: fixedAimAnchorNodeId "${probeAimTarget}" did not resolve an aim point; a fixed world aim cannot be authored`, { frame: referenceFrame, targetIds: [input.lampId] })
          } else {
            const toAnchor = {
              x: entry.aimPoint.x - entry.worldPosition.x,
              y: entry.aimPoint.y - entry.worldPosition.y,
              z: entry.aimPoint.z - entry.worldPosition.z,
            }
            if (!(Math.hypot(toAnchor.x, toAnchor.y, toAnchor.z) > 1e-6)) {
              push('degenerate-aim', `frame ${referenceFrame}: socket coincides with fixedAimAnchorNodeId "${probeAimTarget}"; fixed world aim is undefined`, { frame: referenceFrame, targetIds: [input.lampId] })
            } else {
              anchorWorldPoint = { ...entry.aimPoint }
              worldQuat = worldQuaternionFromForward(toAnchor)
              if (worldQuat === null) {
                push('invalid-value', `frame ${referenceFrame}: socket-to-anchor direction for "${probeAimTarget}" is parallel to world up`, { frame: referenceFrame, targetIds: [input.lampId] })
              }
            }
          }
        } else if (input.fixedAimRotation !== null) {
          worldQuat = input.fixedAimRotation
        } else if (input.fixedAimDirection !== null) {
          worldQuat = worldQuaternionFromForward(input.fixedAimDirection)
        }
        if (worldQuat !== null) {
          fixedWorldDirection = forwardFromWorldQuaternion(worldQuat)
          const local = localPoseFromWorld(
            ctx.document,
            input.socketNodeId,
            entry.worldPosition,
            worldQuat,
            { poseOverrides: clipPoseOverrides(ctx.document, clip, referenceFrame) },
          )
          // Match createLamp/patchLamp's normalization so reconciliation
          // sees the exact committed quaternion (no 1-ULP drift).
          const normalized = new THREE.Quaternion(
            local.rotation.x, local.rotation.y, local.rotation.z, local.rotation.w,
          ).normalize()
          fixedLocalRotation = {
            x: normalized.x, y: normalized.y, z: normalized.z, w: normalized.w,
          }
        }
      }
    } catch (error) {
      push('invalid-lamp', `fixed world aim could not be authored against the current rig: ${error instanceof Error ? error.message : String(error)}`, { targetIds: [input.lampId] })
    }
  }

  // Lamp commands (existing: reparent without world preservation so the
  // socket-local pose is authoritative, then patch; create: one record).
  // Fixed-world aim authors a free local rotation and clears aimTargetNodeId;
  // dynamic aim authors aimTargetNodeId with the default socket-local rotation.
  const lampCommands: EditCommand[] = []
  const commandAimTarget = input.aimMode === 'dynamic' ? input.aimTargetNodeId : null
  const commandAimOffset = input.aimMode === 'dynamic' ? input.aimOffset : null
  if (existing === undefined && input.allowCreate) {
    lampCommands.push({
      type: 'create-lamp',
      lampId: input.lampId,
      kind: 'spot',
      ...(input.name !== null ? { name: input.name } : {}),
      ...(input.color !== null ? { color: [...input.color] } : {}),
      enabled: true,
      intensity: input.peakIntensity,
      range: input.rangeMeters,
      innerAngleDegrees: input.innerAngleDegrees,
      outerAngleDegrees: input.outerAngleDegrees,
      parentNodeId: input.socketNodeId,
      position: input.localPosition ?? { x: 0, y: 0, z: 0 },
      ...(fixedLocalRotation !== null ? { rotation: { ...fixedLocalRotation } } : {}),
      ...(input.shadowEnabled !== null ? { shadowEnabled: input.shadowEnabled } : {}),
      ...(input.shadowWeight !== null ? { shadowWeight: input.shadowWeight } : {}),
      ...(commandAimTarget !== null ? { aimTargetNodeId: commandAimTarget } : {}),
      ...(commandAimOffset !== null ? { aimOffset: { ...commandAimOffset } } : {}),
    } as EditCommand)
  } else if (existing !== undefined && existing.kind === 'spot') {
    if ((existing.parentNodeId ?? null) !== input.socketNodeId) {
      lampCommands.push({
        type: 'attach-lamp',
        lampId: input.lampId,
        parentNodeId: input.socketNodeId,
        preserveWorld: false,
      } as EditCommand)
    }
    lampCommands.push({
      type: 'patch-lamp',
      lampId: input.lampId,
      enabled: true,
      intensity: input.peakIntensity,
      range: input.rangeMeters,
      innerAngleDegrees: input.innerAngleDegrees,
      outerAngleDegrees: input.outerAngleDegrees,
      ...(input.color !== null ? { color: [...input.color] } : {}),
      ...(input.localPosition !== null ? { position: { ...input.localPosition } } : {}),
      ...(fixedLocalRotation !== null ? { rotation: { ...fixedLocalRotation } } : {}),
      ...(input.shadowEnabled !== null ? { shadowEnabled: input.shadowEnabled } : {}),
      ...(input.shadowWeight !== null ? { shadowWeight: input.shadowWeight } : {}),
      aimTargetNodeId: commandAimTarget,
      ...(commandAimOffset !== null ? { aimOffset: { ...commandAimOffset } } : {}),
    } as EditCommand)
  }
  const commands = [...lampCommands, ...lanePlan.commands]

  // Evaluated-rig beam validation on a simulated candidate document
  // (pure lampAuthoring transforms; the planned document is untouched).
  if ((existing !== undefined || input.allowCreate) && (input.aimMode === 'dynamic' || fixedLocalRotation !== null)) {
    let candidate: ProjectDocument | null = null
    let simulationError: string | null = null
    try {
      candidate = buildCandidate(commandAimTarget, commandAimOffset, fixedLocalRotation)
    } catch (error) {
      simulationError = error instanceof Error ? error.message : String(error)
    }
    if (simulationError !== null) {
      push('invalid-lamp', `spotlight expansion does not simulate against the current document: ${simulationError}`, { targetIds: [input.lampId] })
    } else if (candidate !== null) {
      const socketPositions = new Map<number, Vec3>()
      const checkSample = (frame: number, gate: 'beam' | 'dark' | 'peak'): void => {
        let entry: ReturnType<typeof sampleRigEntry>
        try {
          entry = sampleRigEntry(candidate!, frame)
        } catch (error) {
          push('beam-unresolved', `frame ${frame}: evaluated rig could not be sampled (${error instanceof Error ? error.message : String(error)})`, { frame, targetIds: [input.lampId] })
          return
        }
        if (entry === undefined || entry === null || !entry.worldPoseResolved || entry.worldPosition === null || entry.direction === null) {
          push('beam-unresolved', `frame ${frame}: lamp "${input.lampId}" has no resolved world pose/aim at this sample`, { frame, targetIds: [input.lampId] })
          return
        }
        if (gate !== 'beam') {
          if (gate === 'dark') {
            if (entry.effectiveIntensity !== 0) {
              push('gate-failed', `frame ${frame}: intensity ${entry.effectiveIntensity} is not gated to zero before cue frame ${input.cueFrame}`, { frame, targetIds: [input.lampId] })
            }
          } else if (Math.abs(entry.effectiveIntensity - input.peakIntensity) > 1e-9) {
            push('gate-failed', `frame ${frame}: intensity ${entry.effectiveIntensity} has not reached peak ${input.peakIntensity} after cue+ramp`, { frame, targetIds: [input.lampId] })
          }
          return
        }
        socketPositions.set(frame, { ...entry.worldPosition })
        if (input.aimMode === 'dynamic') {
          if (entry.aimPoint === null) {
            push('beam-unresolved', `frame ${frame}: lamp "${input.lampId}" has no resolved aim point at this sample`, { frame, targetIds: [input.lampId] })
            return
          }
          const toAim = {
            x: entry.aimPoint.x - entry.worldPosition.x,
            y: entry.aimPoint.y - entry.worldPosition.y,
            z: entry.aimPoint.z - entry.worldPosition.z,
          }
          const distance = Math.hypot(toAim.x, toAim.y, toAim.z)
          if (!(distance > 1e-6) || !Number.isFinite(distance)) {
            push('degenerate-aim', `frame ${frame}: socket coincides with the aim point; beam axis is undefined`, { frame, targetIds: [input.lampId] })
            return
          }
          if (!entry.aiming) {
            push('beam-misaligned', `frame ${frame}: lamp is not aiming at "${input.aimTargetNodeId}" (free rotation)`, { frame, targetIds: [input.lampId] })
            return
          }
          if (distance > input.rangeMeters + 1e-6) {
            push('beam-out-of-range', `frame ${frame}: aim target is ${distance.toFixed(3)} m from the socket, beyond rangeMeters ${input.rangeMeters}`, { frame, targetIds: [input.lampId] })
          }
          const angleDegrees = angleDegreesBetween(entry.direction, toAim)
          if (angleDegrees > input.beamToleranceDegrees) {
            push('beam-misaligned', `frame ${frame}: beam axis is ${angleDegrees.toFixed(3)} degrees off the socket-to-target axis (tolerance ${input.beamToleranceDegrees})`, { frame, targetIds: [input.lampId] })
          }
          return
        }
        // Fixed-world aim: authored direction must hold across the scan
        // span; socket travel sweeps the hotspot; the anchor terminates
        // the beam at the authored reference frame (rib termination).
        if (entry.aiming || entry.aimPoint !== null) {
          push('aim-mode-conflict', `frame ${frame}: fixed-world aim requires free rotation (aimTargetNodeId null); lamp resolved dynamic aiming`, { frame, targetIds: [input.lampId] })
        }
        if (fixedWorldDirection !== null) {
          const drift = angleDegreesBetween(entry.direction, fixedWorldDirection)
          if (!(drift <= input.beamToleranceDegrees)) {
            push('beam-misaligned', `frame ${frame}: fixed world aim drifted ${Number.isFinite(drift) ? drift.toFixed(3) : 'NaN'} degrees from the authored direction (tolerance ${input.beamToleranceDegrees}); socket parent rotation cannot hold a free local quaternion fixed in world space`, { frame, targetIds: [input.lampId] })
          }
        }
        if (anchorWorldPoint !== null) {
          const toAnchor = {
            x: anchorWorldPoint.x - entry.worldPosition.x,
            y: anchorWorldPoint.y - entry.worldPosition.y,
            z: anchorWorldPoint.z - entry.worldPosition.z,
          }
          const distance = Math.hypot(toAnchor.x, toAnchor.y, toAnchor.z)
          if (distance > input.rangeMeters + 1e-6) {
            push('beam-out-of-range', `frame ${frame}: fixed-aim anchor is ${distance.toFixed(3)} m from the socket, beyond rangeMeters ${input.rangeMeters}`, { frame, targetIds: [input.lampId] })
          }
          if (frame === referenceFrame) {
            const hitAngle = angleDegreesBetween(entry.direction, toAnchor)
            if (!(hitAngle <= Math.min(input.outerAngleDegrees, input.beamToleranceDegrees))) {
              push('beam-misaligned', `frame ${frame}: fixed world aim misses fixedAimAnchorNodeId "${String(input.fixedAimAnchorNodeId)}" by ${Number.isFinite(hitAngle) ? hitAngle.toFixed(3) : 'NaN'} degrees (tolerance ${input.beamToleranceDegrees}); rib termination is not authored`, { frame, targetIds: [input.lampId] })
            }
          }
        }
      }
      const beamFrames = input.aimMode === 'fixed-world' && input.fixedAimAnchorNodeId !== null
        ? distinctInOrder([...input.sampleFrames, referenceFrame]).sort((a, b) => a - b)
        : input.sampleFrames
      for (const frame of beamFrames) checkSample(frame, 'beam')
      if (input.cueFrame > ctx.range.startFrame) checkSample(input.cueFrame - 1, 'dark')
      checkSample(Math.min(ctx.range.endFrame, input.cueFrame + input.rampFrames), 'peak')
      if (input.aimMode === 'fixed-world' && fixedWorldDirection !== null && socketPositions.size > 1) {
        const positions = [...socketPositions.entries()].sort((a, b) => a[0] - b[0])
        const dir = fixedWorldDirection
        const transverse = (p: Vec3, q: Vec3): number => {
          const d = { x: q.x - p.x, y: q.y - p.y, z: q.z - p.z }
          const along = d.x * dir.x + d.y * dir.y + d.z * dir.z
          return Math.hypot(d.x - along * dir.x, d.y - along * dir.y, d.z - along * dir.z)
        }
        let sweep = 0
        for (let i = 1; i < positions.length; i += 1) {
          sweep = Math.max(sweep, transverse(positions[0]![1], positions[i]![1]))
        }
        if (!(sweep >= input.minSocketTravelMeters)) {
          push('beam-static', `fixed world aim transverse socket sweep is ${sweep.toFixed(3)} m across frames ${positions.map((p) => p[0]).join(',')}, below minSocketTravelMeters ${input.minSocketTravelMeters}; the hotspot would not walk across the scan span`, { targetIds: [input.lampId] })
        }
      }
    }
  }

  return {
    commands,
    tracks: [lanePlan.track],
    sharedConsumers: [],
    conflicts,
    dependencies: distinctInOrder([
      input.lampId,
      input.socketNodeId,
      input.aimTargetNodeId,
      input.fixedAimAnchorNodeId,
    ].filter((id): id is string => id !== null)),
  }
}

// ---------------------------------------------------------------------------
// A5: create-light-flicker
// ---------------------------------------------------------------------------

export type CinematicFlickerChannel = 'emissiveStrength' | 'opacity'

/** Typed parameters of `create-light-flicker` (canonical form). */
export interface CreateLightFlickerParams {
  channel: CinematicFlickerChannel
  materialIds: string[] | null
  consumerPartIds: string[]
  allowSharedConsumers: boolean
  startFrame: number
  staggerFrames: number
  durationFrames: number
  seed: number
  onValue: number
  offValue: number
  finalState: 'on' | 'off'
  easing: 'linear' | 'eased'
  onConflict: 'reject' | 'overwrite'
}

const FLICKER_FIELDS = new Set([
  'channel', 'materialIds', 'consumerPartIds', 'allowSharedConsumers',
  'startFrame', 'staggerFrames', 'durationFrames', 'seed',
  'onValue', 'offValue', 'finalState', 'finalValue', 'easing', 'onConflict',
])

function flickerRng(seed: number, relayIndex: number): () => number {
  let state = (seed ^ Math.imul(relayIndex + 1, 0x9e3779b9)) >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Deterministic per-relay flicker keys: an off key one frame before
 * activation (when any), one key per flicker frame (first frame is the
 * activation flash `onValue`; later frames are seeded on/off), then the
 * final held value. Keys are authored constants, so sampling is a pure
 * function of frame — seek-stable by construction.
 */
export function cinematicFlickerKeys(input: CreateLightFlickerParams, relayIndex: number): PlannedLaneKey[] {
  const start = input.startFrame + relayIndex * input.staggerFrames
  const finalValue = input.finalState === 'on' ? input.onValue : input.offValue
  const rng = flickerRng(input.seed, relayIndex)
  const keys: PlannedLaneKey[] = []
  if (start > 0) keys.push({ frame: start - 1, value: input.offValue, easing: input.easing })
  for (let offset = 0; offset < input.durationFrames; offset += 1) {
    const value = offset === 0 ? input.onValue : rng() < 0.6 ? input.onValue : input.offValue
    keys.push({ frame: start + offset, value, easing: input.easing })
  }
  keys.push({ frame: start + input.durationFrames, value: finalValue, easing: input.easing })
  return keys
}

function parseLightFlickerParams(params: Record<string, unknown>): CreateLightFlickerParams {
  rejectUnknownParams(params, FLICKER_FIELDS, 'create-light-flicker')
  const channel = (params.channel ?? 'emissiveStrength') as CinematicFlickerChannel
  if (channel !== 'emissiveStrength' && channel !== 'opacity') {
    fail('invalid-arguments', 'create-light-flicker channel must be emissiveStrength or opacity (scalar stepped relays; RGB channels reject)')
  }
  const finalState = (params.finalState ?? 'on') as 'on' | 'off'
  if (finalState !== 'on' && finalState !== 'off') fail('invalid-arguments', 'finalState must be on or off')
  const onValue = parseOptionalNumber(params, 'onValue', 1)
  const offValue = parseOptionalNumber(params, 'offValue', 0)
  let finalValue: number | undefined
  if (params.finalValue !== undefined) {
    if (typeof params.finalValue !== 'number' || !Number.isFinite(params.finalValue)) {
      fail('invalid-arguments', 'finalValue must be a finite number')
    }
    finalValue = params.finalValue
  }
  if (finalValue !== undefined && finalValue !== onValue && finalValue !== offValue) {
    fail('invalid-arguments', 'finalValue must equal onValue or offValue (the held final state is one of the envelope states)')
  }
  const resolvedFinalState: 'on' | 'off' =
    finalValue !== undefined
      ? finalValue === onValue ? 'on' : 'off'
      : finalState
  const seed = params.seed === undefined ? 0 : params.seed
  if (!Number.isSafeInteger(seed) || (seed as number) < 0 || (seed as number) > 4294967295) {
    fail('invalid-arguments', 'seed must be an unsigned 32-bit integer')
  }
  const easing = (params.easing ?? 'linear') as 'linear' | 'eased'
  if (easing !== 'linear' && easing !== 'eased') fail('invalid-arguments', 'easing must be linear or eased')
  return {
    channel,
    materialIds: params.materialIds !== undefined ? checkIdList(params.materialIds, 'materialIds') : null,
    consumerPartIds: params.consumerPartIds !== undefined ? checkIdList(params.consumerPartIds, 'consumerPartIds') : [],
    allowSharedConsumers: params.allowSharedConsumers === true,
    startFrame: parseOptionalNonnegativeInt(params, 'startFrame', 0),
    staggerFrames: parseOptionalNonnegativeInt(params, 'staggerFrames', 4),
    durationFrames: (() => {
      const value = parseOptionalNonnegativeInt(params, 'durationFrames', 4)
      if (value < 1) fail('invalid-arguments', 'durationFrames must be >= 1')
      return value
    })(),
    seed: seed as number,
    onValue,
    offValue,
    finalState: resolvedFinalState,
    easing,
    onConflict: parseOnConflict(params),
  }
}

function planCreateLightFlicker(ctx: CinematicOperationPlanContext): CinematicOperationExpansion {
  const input = parseLightFlickerParams(ctx.params)
  const conflicts: CinematicPlanConflict[] = []
  const push = (code: string, message: string, extra: Partial<CinematicPlanConflict> = {}): void => {
    conflicts.push({ code, message, ...extra })
  }
  const clip = ctx.document.clips.find((candidate) => candidate.id === ctx.sequenceId)
  if (clip === undefined) fail('unknown-clip', `unknown sequence clip "${ctx.sequenceId}"`)
  const descriptor = propertyDescriptorFor('material', input.channel)
  if (descriptor === undefined) fail('invalid-arguments', `no M03 descriptor for material.${input.channel}`)

  for (const [label, value] of [['onValue', input.onValue], ['offValue', input.offValue]] as const) {
    const problem = propertyValueProblem(descriptor, value)
    if (problem !== null) push('invalid-value', `${label}: ${problem}`)
  }
  if (ctx.range.endFrame > clip.endFrame) {
    push('range-outside', `affected range end ${ctx.range.endFrame} exceeds clip "${clip.id}" endFrame ${clip.endFrame}`)
  }
  const { selectedMaterials, sharedConsumers } = selectMaterialsWithSharedCheck({
    document: ctx.document,
    targetSet: ctx.targetSet,
    explicitMaterialIds: input.materialIds,
    consumerPartIds: input.consumerPartIds,
    allowSharedConsumers: input.allowSharedConsumers,
    channel: input.channel,
    lockedPartIds: ctx.lockedPartIds,
    conflicts,
  })

  const commands: EditCommand[] = []
  const tracks: CinematicPlanTrackDiff[] = []
  const finalValue = input.finalState === 'on' ? input.onValue : input.offValue
  selectedMaterials.forEach((materialId, relayIndex) => {
    const keys = cinematicFlickerKeys(input, relayIndex)
    for (const key of keys) {
      if (key.frame < ctx.range.startFrame) {
        push('range-outside', `relay ${relayIndex + 1} (material "${materialId}") key frame ${key.frame} precedes the affected range start ${ctx.range.startFrame}; widen the range to include the off key`, { targetId: materialId, frame: key.frame })
      }
      if (key.frame > ctx.range.endFrame) {
        push('range-outside', `relay ${relayIndex + 1} (material "${materialId}") key frame ${key.frame} exceeds the affected range end ${ctx.range.endFrame}`, { targetId: materialId, frame: key.frame })
      }
      if (key.frame > clip.endFrame) {
        push('range-outside', `relay ${relayIndex + 1} (material "${materialId}") key frame ${key.frame} exceeds clip "${clip.id}" endFrame ${clip.endFrame}`, { targetId: materialId, frame: key.frame })
      }
    }
    // B2 regression: verify the hold on the MERGED lane. Checking the
    // planned keys alone always passes (they end at finalValue by
    // construction) while a surviving existing key after the planned
    // final key breaks the hold. Endpoint sampling alone is not
    // enough: a dip-return pair (e.g. existing {500:0, 510:1} after a
    // frame-492 final) samples the final value at both the range end
    // and the clip end while sitting at 0 across 500..509. So sample
    // every merged breakpoint in [finalFrame, clipEnd] plus the
    // endpoints — complete for scalar lanes, since interpolation
    // between two sampled breakpoints can only leave finalValue if
    // one of its endpoints already differs from it.
    const merged = mergedLaneKeys(
      existingLaneKeys(ctx.document, ctx.sequenceId, 'material', materialId, input.channel),
      keys,
    )
    if (merged.length > 0) {
      const finalFrame = keys[keys.length - 1]?.frame ?? ctx.range.startFrame
      const candidates = new Set<number>([finalFrame, ctx.range.endFrame, clip.endFrame])
      for (const key of merged) {
        if (key.frame >= finalFrame && key.frame <= clip.endFrame) candidates.add(key.frame)
      }
      for (const frame of [...candidates].sort((a, b) => a - b)) {
        let sampled: unknown = undefined
        try {
          sampled = samplePropertyLaneValue(descriptor, merged, frame)
        } catch {
          sampled = undefined
        }
        if (sampled !== finalValue) {
          push('final-state-not-held', `relay ${relayIndex + 1} (material "${materialId}") merged lane samples ${String(sampled)} at frame ${frame}, not its held final value ${finalValue}; a surviving existing key after the planned final key breaks the hold`, { targetId: materialId, frame })
          break
        }
      }
    }
    const lanePlan = planPropertyLaneKeys({
      document: ctx.document,
      sequenceId: ctx.sequenceId,
      clipEndFrame: clip.endFrame,
      range: ctx.range,
      targetKind: 'material',
      targetId: materialId,
      property: input.channel,
      defaultEasing: input.easing,
      keys,
      onConflict: input.onConflict,
      conflicts,
    })
    commands.push(...lanePlan.commands)
    tracks.push(lanePlan.track)
  })
  return { commands, tracks, sharedConsumers, conflicts }
}

// ---------------------------------------------------------------------------
// A5: animate-atmosphere
// ---------------------------------------------------------------------------

export const ATMOSPHERE_FOG_PROPERTIES = [
  'fogDensity',
  'fogHeightDensity',
  'fogClearDistance',
  'fogFarDistance',
  'fogEnabled',
] as const
export type CinematicAtmosphereProperty = (typeof ATMOSPHERE_FOG_PROPERTIES)[number]

const ATMOSPHERE_PROFILES: Readonly<Record<string, string>> = {
  'retro-density': 'fogDensity',
  'height-haze': 'fogHeightDensity',
}

const ATMOSPHERE_FIELDS = new Set([
  'scope', 'authorizeProjectSingleton', 'property', 'profile',
  'values', 'easing', 'onConflict',
])

/** Typed parameters of `animate-atmosphere` (canonical form). */
export interface AnimateAtmosphereParams {
  scope: string
  authorizeProjectSingleton: boolean
  property: string
  profile: string | null
  values: CinematicTimedValue[]
  easing: 'linear' | 'eased'
  onConflict: 'reject' | 'overwrite'
}

function parseAtmosphereParams(params: Record<string, unknown>): AnimateAtmosphereParams {
  rejectUnknownParams(params, ATMOSPHERE_FIELDS, 'animate-atmosphere')
  const easing = (params.easing ?? 'linear') as 'linear' | 'eased'
  if (easing !== 'linear' && easing !== 'eased') fail('invalid-arguments', 'easing must be linear or eased')
  if (!Array.isArray(params.values) || params.values.length < 1 || params.values.length > CINEMATIC_PLAN_MAX_VALUES) {
    fail('invalid-arguments', `values must contain 1..${CINEMATIC_PLAN_MAX_VALUES} timed values`)
  }
  const values: CinematicTimedValue[] = params.values.map((entry, index) => {
    if (!isRecord(entry)) fail('invalid-arguments', `values[${index}] must be an object`)
    for (const key of Object.keys(entry)) {
      if (!['frame', 'value', 'easing'].includes(key)) {
        fail('invalid-arguments', `values[${index}]: unknown field "${key}"`)
      }
    }
    if (!Number.isSafeInteger(entry.frame) || (entry.frame as number) < 0) {
      fail('invalid-arguments', `values[${index}].frame must be a nonnegative safe integer`)
    }
    if (!('value' in entry)) fail('invalid-arguments', `values[${index}].value is required`)
    const valueEasing = entry.easing as 'linear' | 'eased' | undefined
    if (valueEasing !== undefined && valueEasing !== 'linear' && valueEasing !== 'eased') {
      fail('invalid-arguments', `values[${index}].easing must be linear or eased`)
    }
    return {
      frame: entry.frame as number,
      value: entry.value as PropertyCommandValue,
      ...(valueEasing !== undefined ? { easing: valueEasing } : {}),
    }
  })
  const profile = params.profile === undefined || params.profile === null ? null : (params.profile as string)
  if (profile !== null && typeof profile !== 'string') {
    fail('invalid-arguments', 'profile must be a string')
  }
  const property = (params.property as string | undefined) ??
    (profile !== null ? ATMOSPHERE_PROFILES[profile] : undefined) ??
    'fogDensity'
  if (typeof property !== 'string' || property.trim().length === 0) {
    fail('invalid-arguments', 'property must be a nonblank string')
  }
  if (params.scope !== undefined && typeof params.scope !== 'string') {
    fail('invalid-arguments', 'scope must be a string')
  }
  return {
    scope: typeof params.scope === 'string' ? params.scope : 'project',
    authorizeProjectSingleton: params.authorizeProjectSingleton === true,
    property,
    profile,
    values,
    easing,
    onConflict: parseOnConflict(params),
  }
}

function planAnimateAtmosphere(ctx: CinematicOperationPlanContext): CinematicOperationExpansion {
  const input = parseAtmosphereParams(ctx.params)
  const conflicts: CinematicPlanConflict[] = []
  const push = (code: string, message: string, extra: Partial<CinematicPlanConflict> = {}): void => {
    conflicts.push({ code, message, ...extra })
  }
  const clip = ctx.document.clips.find((candidate) => candidate.id === ctx.sequenceId)
  if (clip === undefined) fail('unknown-clip', `unknown sequence clip "${ctx.sequenceId}"`)

  // Explicit authorization: this op writes a presentation singleton,
  // so it must be named as such — never an implicit global change.
  if (input.scope !== 'project') {
    if (input.scope === 'volume') {
      push('unsupported-volume-scope', 'scope "volume" is not supported by animate-atmosphere v1: local fog volume records are not part of the document model; use the authorized project-singleton ordered fog (scope "project")')
    } else {
      push('unsupported-scope', `scope "${input.scope}" is not supported; animate-atmosphere writes only the explicitly authorized project-singleton ordered fog`)
    }
  }
  if (!input.authorizeProjectSingleton) {
    push('global-change-not-authorized', 'animate-atmosphere writes the project presentation fog singleton; explicit authorization is required (authorizeProjectSingleton: true) — implicit global changes are forbidden')
  }
  // Profile gate: named profiles only; sky is deferred (3.12).
  if (input.profile !== null) {
    if (input.profile.toLowerCase().includes('sky')) {
      push('unsupported-sky-policy', `profile "${input.profile}" requests the sky background policy, whose consumer is deferred to lowpoly-modler-5pss.3.12 (no host background pass consumes it yet); refusing instead of authoring an unconsumed lane`)
    } else if (!(input.profile in ATMOSPHERE_PROFILES)) {
      push('unsupported-profile', `profile "${input.profile}" is not a supported animate-atmosphere profile (supported: ${Object.keys(ATMOSPHERE_PROFILES).join(', ')})`)
    } else if (ATMOSPHERE_PROFILES[input.profile] !== input.property) {
      push('unsupported-profile', `profile "${input.profile}" drives "${ATMOSPHERE_PROFILES[input.profile]}" but property "${input.property}" was requested; supply only the profile or the matching property`)
    }
  }
  // Property gate: density-family fog lanes only; sky controls and
  // every other presentation global reject by name.
  const isSkyProperty = input.property === 'fogBackgroundPolicy' || input.property === 'fogSkyDistance'
  if (isSkyProperty) {
    push('unsupported-sky-policy', `property "${input.property}" belongs to the sky background policy, whose consumer is deferred to lowpoly-modler-5pss.3.12; refusing to author an unconsumed sky lane`)
  } else if (!(ATMOSPHERE_FOG_PROPERTIES as readonly string[]).includes(input.property)) {
    push('unsupported-fog-control', `property "${input.property}" is not an authorized animate-atmosphere control (supported: ${ATMOSPHERE_FOG_PROPERTIES.join(', ')}); other presentation globals (ambient/directional/exposure/glow/…) are never written by this operation`)
  }
  const authoredFog = ctx.document.presentation?.orderedFog
  if (authoredFog?.backgroundPolicy === 'sky') {
    push('unsupported-sky-policy', 'the authored presentation fog already declares backgroundPolicy "sky", whose consumer is deferred to lowpoly-modler-5pss.3.12; atmosphere cues refuse to build on an unconsumed sky policy')
  }
  if (authoredFog?.enabled === false && input.property !== 'fogEnabled' && (ATMOSPHERE_FOG_PROPERTIES as readonly string[]).includes(input.property)) {
    push('fog-disabled', 'the authored presentation fog record is disabled (enabled: false); a density lane alone would have no effect — enable it with a fogEnabled cue first or author the record enabled')
  }

  const descriptor: PropertyDescriptor | undefined = (ATMOSPHERE_FOG_PROPERTIES as readonly string[]).includes(input.property)
    ? propertyDescriptorFor('project', input.property, MERGED_FOG_CINEMATIC_PROPERTY_REGISTRY)
    : undefined
  const frameCounts = new Map<number, number>()
  for (const entry of input.values) frameCounts.set(entry.frame, (frameCounts.get(entry.frame) ?? 0) + 1)
  for (const [frame, count] of frameCounts) {
    if (count > 1) push('duplicate-write', `values repeat frame ${frame} ${count} times`, { frame })
  }
  const keys: PlannedLaneKey[] = []
  for (const entry of input.values) {
    const easing = entry.easing ?? input.easing
    if (descriptor !== undefined) {
      const problem = propertyValueProblem(descriptor, entry.value)
      if (problem !== null) push('invalid-value', `frame ${entry.frame}: ${problem}`, { frame: entry.frame })
      if (easing === 'eased' && descriptor.interpolation === 'stepped') {
        push('invalid-value', `eased keys are incompatible with stepped property "${input.property}"`, { frame: entry.frame })
      }
    }
    if (entry.frame < ctx.range.startFrame || entry.frame > ctx.range.endFrame) {
      push('range-outside', `frame ${entry.frame} is outside the affected range ${ctx.range.startFrame}..${ctx.range.endFrame}`, { frame: entry.frame })
    }
    if (entry.frame > clip.endFrame) {
      push('range-outside', `frame ${entry.frame} exceeds clip "${clip.id}" endFrame ${clip.endFrame}`, { frame: entry.frame })
    }
    keys.push({ frame: entry.frame, value: entry.value, easing })
  }
  if (ctx.range.endFrame > clip.endFrame) {
    push('range-outside', `affected range end ${ctx.range.endFrame} exceeds clip "${clip.id}" endFrame ${clip.endFrame}`)
  }

  const commands: EditCommand[] = []
  const tracks: CinematicPlanTrackDiff[] = []
  if (descriptor !== undefined) {
    const lanePlan = planPropertyLaneKeys({
      document: ctx.document,
      sequenceId: ctx.sequenceId,
      clipEndFrame: clip.endFrame,
      range: ctx.range,
      targetKind: 'project',
      targetId: PROJECT_PROPERTY_TARGET_ID,
      property: input.property,
      defaultEasing: input.easing,
      keys,
      onConflict: input.onConflict,
      conflicts,
    })
    commands.push(...lanePlan.commands)
    tracks.push(lanePlan.track)
  }
  return {
    commands,
    tracks,
    sharedConsumers: [],
    conflicts,
    dependencies: [PROJECT_PROPERTY_TARGET_ID],
  }
}

function planAnimateMaterialProperty(ctx: CinematicOperationPlanContext): CinematicOperationExpansion {
  const input = parseWakeParams(ctx.params)
  const conflicts: CinematicPlanConflict[] = []
  const push = (code: string, message: string, extra: Partial<CinematicPlanConflict> = {}): void => {
    conflicts.push({ code, message, ...extra })
  }
  const clip = ctx.document.clips.find((candidate) => candidate.id === ctx.sequenceId)
  if (clip === undefined) fail('unknown-clip', `unknown sequence clip "${ctx.sequenceId}"`)
  const descriptor = propertyDescriptorFor('material', input.channel)
  if (descriptor === undefined) fail('invalid-arguments', `no M03 descriptor for material.${input.channel}`)

  // Duplicate frames inside the request are duplicate writes, never merged.
  const frameCounts = new Map<number, number>()
  for (const entry of input.values) frameCounts.set(entry.frame, (frameCounts.get(entry.frame) ?? 0) + 1)
  for (const [frame, count] of frameCounts) {
    if (count > 1) push('duplicate-write', `values repeat frame ${frame} ${count} times`, { frame })
  }
  for (const entry of input.values) {
    const problem = propertyValueProblem(descriptor, entry.value)
    if (problem !== null) {
      push('invalid-value', `frame ${entry.frame}: ${problem}`, { frame: entry.frame })
    }
    if (entry.frame < ctx.range.startFrame || entry.frame > ctx.range.endFrame) {
      push('range-outside', `frame ${entry.frame} is outside the affected range ${ctx.range.startFrame}..${ctx.range.endFrame}`, { frame: entry.frame })
    }
    if (entry.frame > clip.endFrame) {
      push('range-outside', `frame ${entry.frame} exceeds clip "${clip.id}" endFrame ${clip.endFrame}`, { frame: entry.frame })
    }
    if (entry.easing === 'eased' && descriptor.interpolation === 'stepped') {
      push('invalid-value', `eased keys are incompatible with stepped property "${input.channel}"`, { frame: entry.frame })
    }
  }
  if (ctx.range.endFrame > clip.endFrame) {
    push('range-outside', `affected range end ${ctx.range.endFrame} exceeds clip "${clip.id}" endFrame ${clip.endFrame}`)
  }

  // Material selection: explicit subset of the A1-resolved materials only.
  const resolvedMaterials = ctx.targetSet.materialIds
  let selectedMaterials: string[]
  if (input.materialIds !== null) {
    const resolved = new Set(resolvedMaterials)
    const denied = input.materialIds.filter((id) => !resolved.has(id))
    if (denied.length > 0) {
      push('denied-target', `materialIds outside the resolved binding target set: ${denied.join(', ')}`, { targetIds: denied })
    }
    selectedMaterials = input.materialIds.filter((id) => resolved.has(id))
    if (new Set(input.materialIds).size !== input.materialIds.length) {
      push('duplicate-write', 'materialIds contain duplicates', { targetIds: input.materialIds })
    }
  } else {
    selectedMaterials = [...resolvedMaterials]
  }
  if (selectedMaterials.length === 0 && conflicts.length === 0) {
    push('denied-target', 'binding target set resolves no materials to animate')
  }

  const materialsById = new Map(documentMaterials(ctx.document).map((material) => [material.id, material]))
  const consumerPartsOf = (materialId: string): string[] =>
    ctx.document.parts
      .filter((part) => part.mesh.faces.some((face) => face.materialId === materialId))
      .map((part) => part.id)
  // Accepted consumers: the affected set itself plus descendants of
  // the explicit subjects/targets (a group subject's materials live
  // on its descendant parts) plus caller-named consumer parts.
  // Owners are not descendant roots (B3): bindings derive materials
  // from subjects+targets only, so owner siblings stay outside.
  const acceptedConsumers = new Set<string>([
    ...ctx.targetSet.affectedNodeIds,
    ...descendantOrSelfNodeIds(ctx.document, [
      ...ctx.targetSet.subjectNodeIds,
      ...ctx.targetSet.targetNodeIds,
    ]),
    ...input.consumerPartIds,
  ])
  const sharedConsumers: CinematicPlanSharedConsumer[] = []
  for (const materialId of selectedMaterials) {
    const consumers = consumerPartsOf(materialId)
    const outside = consumers.filter((partId) => !acceptedConsumers.has(partId))
    sharedConsumers.push({
      materialId,
      consumerPartIds: consumers,
      outsideSelectionPartIds: outside,
      accepted: outside.length === 0 || input.allowSharedConsumers,
    })
    if (outside.length > 0 && !input.allowSharedConsumers) {
      push(
        'shared-consumer-outside-selection',
        `material "${materialId}" is also consumed by parts outside the explicit selection: ${outside.join(', ')}`,
        { targetId: materialId, targetIds: outside },
      )
    }
    const material = materialsById.get(materialId)
    if (input.channel === 'opacity' && material?.alphaMode === 'OPAQUE') {
      push('invalid-value', `material "${materialId}" declares alphaMode OPAQUE; opacity lanes are ignored on opaque materials`, { targetId: materialId })
    }
    for (const partId of consumers) {
      if (ctx.lockedPartIds.has(partId)) {
        push('locked-target', `material "${materialId}" consumer part "${partId}" is locked`, { targetId: materialId, targetIds: [partId] })
      }
    }
  }
  for (const partId of ctx.targetSet.subjectNodeIds) {
    if (ctx.lockedPartIds.has(partId)) {
      push('locked-target', `subject part "${partId}" is locked`, { targetIds: [partId] })
    }
  }

  // Per-lane inserts/overwrites against current M03 lanes.
  const sortedValues = [...input.values].sort((a, b) => a.frame - b.frame)
  const lanes = (clip.propertyTracks ?? [])
  const commands: EditCommand[] = []
  const tracks: CinematicPlanTrackDiff[] = []
  for (const materialId of selectedMaterials) {
    const lane = lanes.find(
      (candidate) => candidate.targetKind === 'material' && candidate.targetId === materialId && candidate.property === input.channel,
    )
    const existingByFrame = new Map((lane?.keys ?? []).map((key) => [key.frame, key]))
    const inserts: number[] = []
    const overwrites: number[] = []
    const unchanged: number[] = []
    for (const entry of sortedValues) {
      const existing = existingByFrame.get(entry.frame)
      const easing = entry.easing ?? input.easing
      if (existing === undefined) {
        inserts.push(entry.frame)
      } else if (valuesEqual(existing.value, entry.value) && (existing.easing ?? input.easing) === easing) {
        unchanged.push(entry.frame)
      } else {
        overwrites.push(entry.frame)
        if (input.onConflict === 'reject') {
          push('key-conflict', `material "${materialId}" property "${input.channel}" already has a different key at frame ${entry.frame}`, { targetId: materialId, frame: entry.frame })
        }
      }
      commands.push({
        type: 'set-property-key',
        clipId: ctx.sequenceId,
        targetKind: 'material',
        targetId: materialId,
        property: input.channel,
        frame: entry.frame,
        value: entry.value,
        easing,
      } as EditCommand)
    }
    const laneKeyCount = (lane?.keys.length ?? 0) + inserts.length
    if (laneKeyCount > CINEMATIC_PLAN_MAX_KEYS_PER_LANE) {
      push('cap-overflow', `material "${materialId}" lane would hold ${laneKeyCount} keys, cap ${CINEMATIC_PLAN_MAX_KEYS_PER_LANE}`, { targetId: materialId })
    }
    tracks.push({
      targetKind: 'material',
      targetId: materialId,
      property: input.channel,
      inserts,
      overwrites,
      unchanged,
      removals: [],
      existingKeyCount: lane?.keys.length ?? 0,
    })
  }
  return { commands, tracks, sharedConsumers, conflicts }
}

// ---------------------------------------------------------------------------
// A4 shared helpers (bounded samples, frame ranges, vectors)
// ---------------------------------------------------------------------------

const CINEMATIC_A4_MAX_PREVIEW_SAMPLES = 16

function parseFrameRangeValue(value: unknown, field: string): { startFrame: number; endFrame: number } {
  if (!isRecord(value)) fail('invalid-arguments', `${field} must be {startFrame,endFrame}`)
  for (const key of Object.keys(value)) {
    if (key !== 'startFrame' && key !== 'endFrame') {
      fail('invalid-arguments', `${field}: unknown field "${key}"`)
    }
  }
  if (!Number.isSafeInteger(value.startFrame) || (value.startFrame as number) < 0) {
    fail('invalid-arguments', `${field}.startFrame must be a nonnegative safe integer`)
  }
  if (!Number.isSafeInteger(value.endFrame) || (value.endFrame as number) < (value.startFrame as number)) {
    fail('invalid-arguments', `${field}.endFrame must be a safe integer >= startFrame`)
  }
  return { startFrame: value.startFrame as number, endFrame: value.endFrame as number }
}

/** Bounded ordered sample frames inside `[start, end]` (endpoints always included). */
function boundedSampleFrames(start: number, end: number, max = CINEMATIC_A4_MAX_PREVIEW_SAMPLES): number[] {
  if (end < start) return []
  const span = end - start
  const count = Math.min(Math.max(1, span + 1), Math.max(2, max))
  const frames: number[] = []
  for (let index = 0; index < count; index += 1) {
    frames.push(Math.round(start + (span * index) / (count - 1)))
  }
  return distinctInOrder(frames)
}

function vecDistance(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

function vecAngleDegrees(a: Vec3, b: Vec3): number {
  const na = Math.hypot(a.x, a.y, a.z)
  const nb = Math.hypot(b.x, b.y, b.z)
  if (!(na > 1e-9) || !(nb > 1e-9)) return 0
  const dot = (a.x * b.x + a.y * b.y + a.z * b.z) / (na * nb)
  return (Math.acos(Math.min(1, Math.max(-1, dot))) * 180) / Math.PI
}

/**
 * Resolve an explicit node id inside the A1 target set. Cameras and lanes
 * are separate namespaces; subjects are always typed nodes.
 */
function resolveA4Subject(
  subjectNodeId: string,
  ctx: CinematicOperationPlanContext,
  conflicts: CinematicPlanConflict[],
): void {
  const allowed = new Set<string>([
    ...ctx.targetSet.subjectNodeIds,
    ...ctx.targetSet.targetNodeIds,
    ...ctx.targetSet.ownerNodeIds,
    ...ctx.targetSet.affectedNodeIds,
  ])
  const exists =
    ctx.document.parts.some((part) => part.id === subjectNodeId) ||
    ctx.document.groups.some((group) => group.id === subjectNodeId)
  if (!exists) {
    conflicts.push({
      code: 'unknown-node',
      message: `subject node "${subjectNodeId}" does not exist in the document`,
      targetIds: [subjectNodeId],
    })
  } else if (!allowed.has(subjectNodeId)) {
    conflicts.push({
      code: 'denied-target',
      message: `subject node "${subjectNodeId}" is outside the A1-resolved binding target set; select it explicitly (nodeIds/semanticId) before directing it`,
      targetIds: [subjectNodeId],
    })
  }
  if (ctx.lockedPartIds.has(subjectNodeId)) {
    conflicts.push({ code: 'locked-target', message: `subject node "${subjectNodeId}" is locked`, targetIds: [subjectNodeId] })
  }
}

function findNamedCamera(document: ProjectDocument, cameraId: string): NamedCameraRecord | undefined {
  return (document.cameras ?? []).find((camera) => camera.id === cameraId)
}

function vec3From(value: unknown, field: string): Vec3 {
  if (!isFiniteVec3(value)) fail('invalid-arguments', `${field} must be a finite {x,y,z} vector`)
  return { x: value.x, y: value.y, z: value.z }
}

// ---------------------------------------------------------------------------
// A4: create-flight-path
// ---------------------------------------------------------------------------

export const FLIGHT_PATH_VELOCITY_MODES = ['constant', 'ease-in-out', 'reverse-thrust'] as const
export type FlightPathVelocityMode = (typeof FLIGHT_PATH_VELOCITY_MODES)[number]

export const FLIGHT_FACING_AXES = ['+x', '-x', '+y', '-y', '+z', '-z'] as const
export type FlightFacingAxis = (typeof FLIGHT_FACING_AXES)[number]

export const FLIGHT_ATTITUDES = ['path', 'path-banked'] as const
export type FlightAttitude = (typeof FLIGHT_ATTITUDES)[number]

/** Typed parameters of `create-flight-path` (canonical form). */
export interface CreateFlightPathParams {
  subjectNodeId: string
  points: Vec3[]
  /** Derived once from `durationSeconds` at the clip's source rate. */
  durationSeconds: number
  durationFrames: number
  startFrame: number
  endFrame: number
  facingAxis: FlightFacingAxis
  upAxis: FlightFacingAxis
  attitude: FlightAttitude
  bankMaxDegrees: number
  velocityMode: FlightPathVelocityMode
  reverseThrustSeconds: number
  reverseThrustMeters: number | null
  routeSpace: 'world' | 'local'
  parentId: string | null
  routeId: string
  constraintId: string
  onConflict: 'reject' | 'overwrite'
  sampleFrames: number[] | null
  clearanceRadiusMeters: number | null
  beamTargetNodeId: string | null
  beamToleranceDegrees: number
  strictBeam: boolean
}

const FLIGHT_PATH_FIELDS = new Set([
  'subjectNodeId', 'points', 'durationSeconds', 'durationFrames', 'startFrame',
  'facingAxis', 'upAxis', 'attitude', 'bankMaxDegrees', 'velocityMode',
  'reverseThrustSeconds', 'reverseThrustMeters', 'routeSpace', 'parentId',
  'routeId', 'constraintId', 'onConflict', 'sampleFrames',
  'clearanceRadiusMeters', 'beamTargetNodeId', 'beamToleranceDegrees', 'strictBeam',
])

function parseFlightPathParams(params: Record<string, unknown>): CreateFlightPathParams {
  rejectUnknownParams(params, FLIGHT_PATH_FIELDS, 'create-flight-path')
  if (!isStableId(params.subjectNodeId)) fail('invalid-arguments', 'subjectNodeId must be a stable id')
  if (!Array.isArray(params.points) || params.points.length < 2 || params.points.length > MAX_BEZIER_ROUTE_ANCHORS) {
    fail('invalid-arguments', `points must contain 2..${MAX_BEZIER_ROUTE_ANCHORS} ordered finite {x,y,z} vectors`)
  }
  const points = params.points.map((point, index) => vec3From(point, `points[${index}]`))
  if (params.durationSeconds !== undefined && params.durationFrames !== undefined) {
    fail('invalid-arguments', 'durationSeconds and durationFrames are aliases; supply only one')
  }
  let durationSeconds: number
  let durationFrames: number
  if (params.durationFrames !== undefined) {
    if (!Number.isSafeInteger(params.durationFrames) || (params.durationFrames as number) < 1) {
      fail('invalid-arguments', 'durationFrames must be a positive safe integer')
    }
    durationFrames = params.durationFrames as number
    durationSeconds = NaN
  } else {
    durationSeconds = parseOptionalNumber(params, 'durationSeconds', NaN)
    if (!(Number.isFinite(durationSeconds) && durationSeconds > 0)) {
      fail('invalid-arguments', 'durationSeconds must be finite and > 0')
    }
    durationFrames = Math.round(durationSeconds * 24)
  }
  const facingAxis = (params.facingAxis ?? '+z') as FlightFacingAxis
  const upAxis = (params.upAxis ?? '+y') as FlightFacingAxis
  if (!(FLIGHT_FACING_AXES as readonly string[]).includes(facingAxis)) {
    fail('invalid-arguments', `facingAxis must be one of ${FLIGHT_FACING_AXES.join(', ')}`)
  }
  if (!(FLIGHT_FACING_AXES as readonly string[]).includes(upAxis)) {
    fail('invalid-arguments', `upAxis must be one of ${FLIGHT_FACING_AXES.join(', ')}`)
  }
  const attitude = (params.attitude ?? 'path') as FlightAttitude
  if (!(FLIGHT_ATTITUDES as readonly string[]).includes(attitude)) {
    fail('invalid-arguments', `attitude must be one of ${FLIGHT_ATTITUDES.join(', ')}`)
  }
  const velocityMode = (params.velocityMode ?? 'constant') as FlightPathVelocityMode
  if (!(FLIGHT_PATH_VELOCITY_MODES as readonly string[]).includes(velocityMode)) {
    fail('invalid-arguments', `velocityMode must be one of ${FLIGHT_PATH_VELOCITY_MODES.join(', ')}`)
  }
  const routeSpace = (params.routeSpace ?? 'world') as 'world' | 'local'
  if (routeSpace !== 'world' && routeSpace !== 'local') {
    fail('invalid-arguments', 'routeSpace must be world or local')
  }
  if (params.parentId !== undefined && !isStableId(params.parentId)) {
    fail('invalid-arguments', 'parentId must be a stable id')
  }
  const subjectNodeId = params.subjectNodeId as string
  let sampleFrames: number[] | null = null
  if (params.sampleFrames !== undefined) {
    if (!Array.isArray(params.sampleFrames) || params.sampleFrames.length < 1 || params.sampleFrames.length > CINEMATIC_A4_MAX_PREVIEW_SAMPLES) {
      fail('invalid-arguments', `sampleFrames must contain 1..${CINEMATIC_A4_MAX_PREVIEW_SAMPLES} nonnegative safe integers`)
    }
    for (const frame of params.sampleFrames) {
      if (!Number.isSafeInteger(frame) || (frame as number) < 0) {
        fail('invalid-arguments', 'sampleFrames entries must be nonnegative safe integers')
      }
    }
    sampleFrames = distinctInOrder([...(params.sampleFrames as number[])].sort((a, b) => a - b))
  }
  return {
    subjectNodeId,
    points,
    durationSeconds,
    durationFrames,
    startFrame: parseOptionalNonnegativeInt(params, 'startFrame', 0),
    endFrame: 0,
    facingAxis,
    upAxis,
    attitude,
    bankMaxDegrees: parseOptionalNumber(params, 'bankMaxDegrees', 25),
    velocityMode,
    reverseThrustSeconds: parseOptionalNumber(params, 'reverseThrustSeconds', 0),
    reverseThrustMeters: params.reverseThrustMeters === undefined
      ? null
      : parseOptionalNumber(params, 'reverseThrustMeters', 0),
    routeSpace,
    parentId: params.parentId !== undefined ? params.parentId as string : null,
    routeId: isStableId(params.routeId) ? params.routeId as string : `flight-route-${subjectNodeId}`,
    constraintId: isStableId(params.constraintId) ? params.constraintId as string : `flight-constraint-${subjectNodeId}`,
    onConflict: parseOnConflict(params),
    sampleFrames,
    clearanceRadiusMeters: params.clearanceRadiusMeters === undefined || params.clearanceRadiusMeters === null
      ? null
      : parseOptionalNumber(params, 'clearanceRadiusMeters', 0),
    beamTargetNodeId: isStableId(params.beamTargetNodeId) ? params.beamTargetNodeId as string : null,
    beamToleranceDegrees: parseOptionalNumber(params, 'beamToleranceDegrees', 5),
    strictBeam: params.strictBeam === true,
  }
}

function planCreateFlightPath(ctx: CinematicOperationPlanContext): CinematicOperationExpansion {
  const input = parseFlightPathParams(ctx.params)
  const conflicts: CinematicPlanConflict[] = []
  const push = (code: string, message: string, extra: Partial<CinematicPlanConflict> = {}): void => {
    conflicts.push({ code, message, ...extra })
  }
  const clip = ctx.document.clips.find((candidate) => candidate.id === ctx.sequenceId)
  if (clip === undefined) fail('unknown-clip', `unknown sequence clip "${ctx.sequenceId}"`)
  const fps = resolveClipFps(clip)
  if (!Number.isFinite(input.durationSeconds)) input.durationSeconds = input.durationFrames / fps
  else {
    const fromSeconds = secondsToFrame(input.durationSeconds, fps)
    if (!Number.isSafeInteger(fromSeconds) || fromSeconds < 1) {
      push('invalid-value', `durationSeconds ${input.durationSeconds} is not a whole frame count at ${fps} fps`)
    } else {
      input.durationFrames = fromSeconds
    }
  }
  input.endFrame = input.startFrame + input.durationFrames
  resolveA4Subject(input.subjectNodeId, ctx, conflicts)

  if (input.facingAxis === input.upAxis) {
    push('invalid-axis', `facingAxis and upAxis must differ (both "${input.facingAxis}")`)
  }
  if (input.routeSpace === 'local' && input.parentId === null) {
    input.parentId = input.subjectNodeId
  }
  if (input.routeSpace === 'local' && input.parentId !== null) {
    const parentExists =
      ctx.document.parts.some((part) => part.id === input.parentId) ||
      ctx.document.groups.some((group) => group.id === input.parentId)
    if (!parentExists) push('unknown-node', `route parentId "${input.parentId}" does not exist`, { targetIds: [input.parentId] })
  }
  if (input.endFrame > clip.endFrame) {
    push('range-outside', `flight path end frame ${input.endFrame} exceeds clip "${clip.id}" endFrame ${clip.endFrame}`, { frame: input.endFrame })
  }
  if (input.startFrame < ctx.range.startFrame || input.endFrame > ctx.range.endFrame) {
    push('range-outside', `flight path range ${input.startFrame}..${input.endFrame} is outside the affected range ${ctx.range.startFrame}..${ctx.range.endFrame}`)
  }
  if (input.attitude === 'path-banked' && !(input.bankMaxDegrees > 0 && input.bankMaxDegrees <= 90)) {
    push('invalid-value', `bankMaxDegrees ${input.bankMaxDegrees} is outside (0, 90]`)
  }
  if (!(input.beamToleranceDegrees > 0 && input.beamToleranceDegrees <= 15)) {
    push('invalid-value', `beamToleranceDegrees ${input.beamToleranceDegrees} is outside (0, 15]`)
  }
  if (input.clearanceRadiusMeters !== null && !(input.clearanceRadiusMeters > 0)) {
    push('invalid-value', 'clearanceRadiusMeters must be finite and > 0')
  }

  // Degenerate span checks: adjacent coincident points or an entirely
  // zero-length route are refused before any record is written.
  let degenerate = false
  for (let index = 1; index < input.points.length; index += 1) {
    if (vecDistance(input.points[index - 1], input.points[index]) <= BEZIER_DEGENERATE_LENGTH_METERS) {
      push('degenerate-span', `points[${index - 1}] and points[${index}] coincide (span <= ${BEZIER_DEGENERATE_LENGTH_METERS} m)`)
      degenerate = true
    }
  }

  let route: ReturnType<typeof createBezierPathRecord> | null = null
  let arcLength = 0
  let distanceCurve: Array<{ id: string; timeSeconds: number; distanceMeters: number; easing?: 'linear' | 'ease-out' | 'ease-in-out' }> = []
  let reverseThrust: CinematicPlanTargetDiff['reverseThrust'] = null
  if (!degenerate) {
    try {
      route = createBezierPathRecord({
        id: input.routeId,
        name: `Flight ${input.subjectNodeId}`,
        points: input.points,
        closed: false,
        space: input.routeSpace,
        ...(input.parentId !== null ? { parentId: input.parentId } : {}),
      })
      const routeIssues = validateBezierPathRecord(route)
      if (routeIssues.length > 0) {
        push('degenerate-span', `flight route "${input.routeId}" is invalid: ${routeIssues.join('; ')}`)
        route = null
      } else {
        arcLength = bezierRouteArcLength(route)
        if (!(arcLength > BEZIER_DEGENERATE_LENGTH_METERS) || !Number.isFinite(arcLength)) {
          push('degenerate-span', `flight route "${input.routeId}" total length ${arcLength} m is degenerate (<= ${BEZIER_DEGENERATE_LENGTH_METERS} m)`)
          route = null
        }
      }
    } catch (error) {
      push('degenerate-span', `flight route "${input.routeId}" cannot be built: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  if (route !== null) {
    if (input.velocityMode === 'reverse-thrust') {
      const reverseSeconds = input.reverseThrustSeconds > 0
        ? input.reverseThrustSeconds
        : input.durationSeconds * 0.25
      const reverseMeters = input.reverseThrustMeters ?? arcLength * 0.25
      const outboundSeconds = input.durationSeconds - reverseSeconds
      if (!(reverseSeconds > 0 && outboundSeconds > 0)) {
        push('invalid-value', `reverseThrustSeconds ${input.reverseThrustSeconds} must be strictly inside durationSeconds ${input.durationSeconds}`)
      } else if (!(reverseMeters > 0 && reverseMeters <= arcLength)) {
        push('invalid-value', `reverseThrustMeters ${reverseMeters} must be in (0, ${arcLength.toFixed(6)}]`)
      } else {
        // Decreasing distance authors reverse thrust; M09 path-forward
        // attitude keeps the declared engine facing axis through the reversal.
        distanceCurve = [
          { id: 'dist-start', timeSeconds: 0, distanceMeters: 0, easing: 'linear' },
          { id: 'dist-apex', timeSeconds: outboundSeconds, distanceMeters: arcLength, easing: 'linear' },
          { id: 'dist-reverse', timeSeconds: input.durationSeconds, distanceMeters: arcLength - reverseMeters },
        ]
        const fpsOutbound = Math.round((outboundSeconds / input.durationSeconds) * input.durationFrames)
        reverseThrust = {
          startFrame: input.startFrame + fpsOutbound,
          endFrame: input.endFrame,
          distanceMeters: reverseMeters,
        }
      }
    } else {
      distanceCurve = [
        { id: 'dist-start', timeSeconds: 0, distanceMeters: 0, easing: input.velocityMode === 'ease-in-out' ? 'ease-in-out' : 'linear' },
        { id: 'dist-end', timeSeconds: input.durationSeconds, distanceMeters: arcLength },
      ]
    }
    if (distanceCurve.length > 0) {
      route = {
        ...route,
        distanceCurve: distanceCurve.map((key) => ({ ...key })),
      }
    }
  }

  // Constraint topology, duplicate subject and binding cycles: delegate to
  // the M09 validators on the candidate collection (no parallel graph).
  const existingRoutes = ctx.document.bezierRoutes ?? []
  const existingConstraints = ctx.document.pathConstraints ?? []
  const routeExists = existingRoutes.some((entry) => entry.id === input.routeId)
  const constraintExists = existingConstraints.some((entry) => entry.id === input.constraintId)
  if (routeExists && input.onConflict === 'reject') {
    push('key-conflict', `bezier route "${input.routeId}" already exists; supply onConflict "overwrite" to replace it`)
  }
  if (constraintExists && input.onConflict === 'reject') {
    push('key-conflict', `path constraint "${input.constraintId}" already exists; supply onConflict "overwrite" to replace it`)
  }
  const commands: EditCommand[] = []
  if (route !== null) {
    commands.push({
      type: routeExists ? 'modify-bezier-route' : 'create-bezier-route',
      ...(routeExists ? { routeId: input.routeId } : {}),
      route,
    } as EditCommand)
  }
  const constraint: PathConstraintRecord | null = route !== null && distanceCurve.length > 0
    ? {
        version: PATH_CONSTRAINT_VERSION,
        id: input.constraintId,
        name: `Flight constraint ${input.subjectNodeId}`,
        subjectId: input.subjectNodeId,
        clipId: ctx.sequenceId,
        forwardAxis: input.facingAxis,
        upAxis: input.upAxis,
        pathRouteId: input.routeId,
        pathStartFrame: input.startFrame,
        pathEndFrame: input.endFrame,
        attitude: input.attitude,
        ...(input.attitude === 'path-banked' ? { bank: { maxDegrees: input.bankMaxDegrees } } : {}),
      }
    : null
  if (constraint !== null) {
    commands.push({
      type: constraintExists ? 'modify-path-constraint' : 'create-path-constraint',
      ...(constraintExists ? { constraintId: input.constraintId } : {}),
      constraint,
    } as EditCommand)
    const candidateRoutes = routeExists
      ? existingRoutes.map((entry) => entry.id === input.routeId ? route! : entry)
      : [...existingRoutes, route!]
    const candidateConstraints = constraintExists
      ? existingConstraints.map((entry) => entry.id === input.constraintId ? constraint : entry)
      : [...existingConstraints, constraint]
    try {
      preflightPathConstraints(candidateConstraints, ctx.document, candidateRoutes)
      const issues = validatePathConstraintRecords(candidateConstraints, ctx.document, candidateRoutes)
      for (const issue of issues) push('invalid-constraint', issue)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const code = error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'INVALID_RECORD'
      push(
        code === 'CONSTRAINT_CYCLE' || code === 'CONSTRAINT_OBSERVES_DESCENDANT' ? 'binding-cycle'
          : code === 'DUPLICATE_SUBJECT' ? 'duplicate-subject'
            : 'invalid-constraint',
        `[${code}] ${message}`,
      )
    }
  }

  // Bounded path sampling, beam and clearance diagnostics on a pure
  // candidate document (no hidden proxy parts, no document mutation).
  const sampleFrames = input.sampleFrames ?? boundedSampleFrames(input.startFrame, input.endFrame)
  const targetDiff: CinematicPlanTargetDiff = {
    subjectNodeId: input.subjectNodeId,
    routeId: route?.id ?? null,
    constraintId: constraint?.id ?? null,
    distanceMeters: route !== null ? arcLength : null,
    durationFrames: input.durationFrames,
    facingAxis: input.facingAxis,
    velocityMode: input.velocityMode,
    reverseThrust,
    pathSamples: [],
    beamDiagnostics: [],
    clearanceDiagnostics: [],
  }
  let candidate: ProjectDocument | null = null
  if (route !== null && constraint !== null) {
    const candidateRoutes = routeExists
      ? existingRoutes.map((entry) => entry.id === input.routeId ? route! : entry)
      : [...existingRoutes, route!]
    const candidateConstraints = constraintExists
      ? existingConstraints.map((entry) => entry.id === input.constraintId ? constraint : entry)
      : [...existingConstraints, constraint]
    candidate = {
      ...ctx.document,
      bezierRoutes: candidateRoutes,
      pathConstraints: candidateConstraints,
    }
    try {
      const times = sampleFrames.map((frame) =>
        ((frame - input.startFrame) / input.durationFrames) * input.durationSeconds,
      )
      const samples = sampleBezierRouteMotion(route, distanceCurve, times, { orientation: 'path-forward' })
      targetDiff.pathSamples = samples.map((sample, index) => ({
        frame: sampleFrames[index],
        timeSeconds: sample.timeSeconds,
        distanceMeters: sample.distanceMeters,
        speedMetersPerSecond: sample.speedMetersPerSecond,
        point: sample.point,
        forward: sample.forward,
        stationary: sample.stationary,
      }))
    } catch (error) {
      push('invalid-motion', `flight distance curve cannot be sampled: ${error instanceof Error ? error.message : String(error)}`)
    }
    // Beam diagnostics: evaluate any existing spot parented to the subject
    // (or to the declared beam target) at the sampled frames.
    const subjectDescendants = descendantOrSelfNodeIds(ctx.document, [input.subjectNodeId])
    const spots = documentTypedLights(ctx.document).filter(
      (lamp) =>
        lamp.kind === 'spot' &&
        lamp.parentNodeId != null && subjectDescendants.has(lamp.parentNodeId) &&
        (input.beamTargetNodeId === null || (lamp.aimTargetNodeId ?? null) === input.beamTargetNodeId),
    )
    for (const frame of sampleFrames) {
      let rig: ReturnType<typeof evaluateClipLightRig>
      try {
        rig = evaluateClipLightRig(candidate, clip, frame, { registry: SPOTLIGHT_EVALUATION_REGISTRY })
      } catch (error) {
        targetDiff.beamDiagnostics.push({
          frame,
          lampId: spots[0]?.id ?? 'none',
          code: 'beam-unresolved',
          message: `evaluated light rig unavailable at frame ${frame}: ${error instanceof Error ? error.message : String(error)}`,
        })
        continue
      }
      for (const lamp of spots) {
        const entry = rig.lights.find((candidateLight) => candidateLight.id === lamp.id)
        if (entry === undefined || !entry.worldPoseResolved || entry.worldPosition === null || entry.direction === null || entry.aimPoint === null) {
          targetDiff.beamDiagnostics.push({ frame, lampId: lamp.id, code: 'beam-unresolved', message: `spotlight "${lamp.id}" has no resolved world pose/aim at frame ${frame}` })
          continue
        }
        const toAim = {
          x: entry.aimPoint.x - entry.worldPosition.x,
          y: entry.aimPoint.y - entry.worldPosition.y,
          z: entry.aimPoint.z - entry.worldPosition.z,
        }
        const distance = Math.hypot(toAim.x, toAim.y, toAim.z)
        if (!(distance > 1e-6)) {
          targetDiff.beamDiagnostics.push({ frame, lampId: lamp.id, code: 'degenerate-aim', message: `frame ${frame}: socket coincides with aim point` })
          if (input.strictBeam) push('beam-misaligned', `frame ${frame}: spotlight "${lamp.id}" beam axis is undefined`, { frame, targetIds: [lamp.id] })
          continue
        }
        const angle = vecAngleDegrees(entry.direction, toAim)
        const code = angle > input.beamToleranceDegrees ? 'beam-misaligned' : 'beam-aligned'
        const message = angle > input.beamToleranceDegrees
          ? `frame ${frame}: spotlight "${lamp.id}" beam is ${angle.toFixed(3)}° off its aim axis (tolerance ${input.beamToleranceDegrees}°)`
          : `frame ${frame}: spotlight "${lamp.id}" beam within ${angle.toFixed(3)}° of aim (${distance.toFixed(3)} m)`
        targetDiff.beamDiagnostics.push({ frame, lampId: lamp.id, code, message })
        if (code === 'beam-misaligned' && input.strictBeam) {
          push('beam-misaligned', message, { frame, targetIds: [lamp.id] })
        }
      }
    }
    // Clearance diagnostics: reuse the M10 rig evaluator for rigs observing
    // the subject, passing the candidate route/constraint collection.
    const observingRigs = (ctx.document.cameraRigs ?? []).filter((rig) =>
      cameraRigReferencedNodeIds(rig).includes(input.subjectNodeId),
    )
    for (const rig of observingRigs) {
      try {
        const report = diagnoseCameraRigClearance(candidate, rig, clip, {
          routes: candidateRoutes,
          pathConstraints: candidateConstraints,
          frames: sampleFrames,
          ...(input.clearanceRadiusMeters !== null ? { subjectRadiusMeters: input.clearanceRadiusMeters } : {}),
        })
        for (const diagnostic of report.diagnostics) {
          const frame = diagnostic.frame ?? input.startFrame
          targetDiff.clearanceDiagnostics.push({ frame, rigId: rig.id, code: diagnostic.code, message: diagnostic.message })
          if (input.clearanceRadiusMeters !== null) {
            push('clearance-violation', diagnostic.message, { frame, targetIds: [rig.id] })
          }
        }
      } catch (error) {
        targetDiff.clearanceDiagnostics.push({
          frame: input.startFrame,
          rigId: rig.id,
          code: 'clearance-unresolved',
          message: `rig "${rig.id}" clearance could not be evaluated: ${error instanceof Error ? error.message : String(error)}`,
        })
      }
    }
  }
  return {
    commands: conflicts.length === 0 ? commands : [],
    tracks: [],
    sharedConsumers: [],
    conflicts,
    dependencies: distinctInOrder([
      input.subjectNodeId,
      ...(route !== null ? [input.routeId] : []),
      ...(constraint !== null ? [input.constraintId] : []),
    ]),
    targetDiff,
  }
}

// ---------------------------------------------------------------------------
// A4: bind-camera-to-subject
// ---------------------------------------------------------------------------

export const CAMERA_SUBJECT_PROFILES = ['chase', 'shoulder'] as const
export type CameraSubjectProfile = (typeof CAMERA_SUBJECT_PROFILES)[number]
export const CAMERA_SUBJECT_OFFSET_SPACES = ['subject-local'] as const
export type CameraSubjectOffsetSpace = (typeof CAMERA_SUBJECT_OFFSET_SPACES)[number]

export interface CameraSubjectLens {
  kind: 'saved' | 'fixed' | 'ramp'
  fovDegrees?: number
  orthoHeight?: number
  startFovDegrees?: number
  endFovDegrees?: number
  startOrthoHeight?: number
  endOrthoHeight?: number
}

/** Typed parameters of `bind-camera-to-subject` (canonical form). */
export interface BindCameraToSubjectParams {
  cameraId: string
  subjectNodeId: string
  profile: string
  offsetSpace: string
  offset: Vec3 | null
  lens: CameraSubjectLens
  blendInterval: { startFrame: number; endFrame: number }
  pullbackCameraId: string | null
  framingShift: { x: number; y: number } | null
  aimLeadMeters: number
  dampingLambdaPerSecond: number | null
  rigId: string
  onConflict: 'reject' | 'overwrite'
  bake: boolean
  sampleFrames: number[] | null
  subjectRadiusMeters: number | null
}

const BIND_CAMERA_FIELDS = new Set([
  'cameraId', 'subjectNodeId', 'profile', 'offsetSpace', 'offset', 'lens',
  'blendInterval', 'pullbackCameraId', 'framingShift', 'aimLeadMeters',
  'dampingLambdaPerSecond', 'rigId', 'onConflict', 'bake',
  'sampleFrames', 'subjectRadiusMeters',
])

function parseCameraSubjectLens(value: unknown): CameraSubjectLens {
  if (value === undefined || value === null || value === 'saved') return { kind: 'saved' }
  if (typeof value === 'number') return { kind: 'fixed', fovDegrees: value }
  if (!isRecord(value)) fail('invalid-arguments', 'lens must be "saved", a numeric fovDegrees, or a typed lens object')
  const kind = (value.kind ?? 'fixed') as string
  if (kind !== 'fixed' && kind !== 'ramp' && kind !== 'saved') {
    fail('invalid-arguments', 'lens.kind must be saved, fixed or ramp')
  }
  const allowed = new Set(['kind', 'fovDegrees', 'orthoHeight', 'startFovDegrees', 'endFovDegrees', 'startOrthoHeight', 'endOrthoHeight'])
  rejectUnknownParams(value, allowed, 'bind-camera-to-subject lens')
  const out: CameraSubjectLens = { kind: kind as CameraSubjectLens['kind'] }
  for (const field of ['fovDegrees', 'orthoHeight', 'startFovDegrees', 'endFovDegrees', 'startOrthoHeight', 'endOrthoHeight'] as const) {
    if (value[field] !== undefined) out[field] = parseOptionalNumber(value as Record<string, unknown>, field, NaN)
  }
  return out
}

function parseBindCameraParams(
  params: Record<string, unknown>,
  range: { startFrame: number; endFrame: number },
): BindCameraToSubjectParams {
  rejectUnknownParams(params, BIND_CAMERA_FIELDS, 'bind-camera-to-subject')
  if (!isStableId(params.cameraId)) fail('invalid-arguments', 'cameraId must be a stable id')
  if (!isStableId(params.subjectNodeId)) fail('invalid-arguments', 'subjectNodeId must be a stable id')
  const profile = typeof params.profile === 'string' ? params.profile : 'chase'
  const offsetSpace = typeof params.offsetSpace === 'string' ? params.offsetSpace : 'subject-local'
  if (params.framingShift !== undefined && !isRecord(params.framingShift)) {
    fail('invalid-arguments', 'framingShift must be {x,y}')
  }
  let framingShift: { x: number; y: number } | null = null
  if (isRecord(params.framingShift)) {
    for (const key of Object.keys(params.framingShift)) {
      if (key !== 'x' && key !== 'y') fail('invalid-arguments', `framingShift: unknown field "${key}"`)
    }
    framingShift = {
      x: parseOptionalNumber(params.framingShift as Record<string, unknown>, 'x', NaN),
      y: parseOptionalNumber(params.framingShift as Record<string, unknown>, 'y', NaN),
    }
  }
  let sampleFrames: number[] | null = null
  if (params.sampleFrames !== undefined) {
    if (!Array.isArray(params.sampleFrames) || params.sampleFrames.length < 1 || params.sampleFrames.length > CINEMATIC_A4_MAX_PREVIEW_SAMPLES) {
      fail('invalid-arguments', `sampleFrames must contain 1..${CINEMATIC_A4_MAX_PREVIEW_SAMPLES} nonnegative safe integers`)
    }
    for (const frame of params.sampleFrames) {
      if (!Number.isSafeInteger(frame) || (frame as number) < 0) {
        fail('invalid-arguments', 'sampleFrames entries must be nonnegative safe integers')
      }
    }
    sampleFrames = distinctInOrder([...(params.sampleFrames as number[])].sort((a, b) => a - b))
  }
  const blendInterval = params.blendInterval !== undefined
    ? parseFrameRangeValue(params.blendInterval, 'blendInterval')
    : { startFrame: range.startFrame, endFrame: range.endFrame }
  return {
    cameraId: params.cameraId as string,
    subjectNodeId: params.subjectNodeId as string,
    profile,
    offsetSpace,
    offset: params.offset === undefined || params.offset === null ? null : vec3From(params.offset, 'offset'),
    lens: parseCameraSubjectLens(params.lens),
    blendInterval,
    pullbackCameraId: isStableId(params.pullbackCameraId) ? params.pullbackCameraId as string : null,
    framingShift,
    aimLeadMeters: parseOptionalNumber(params, 'aimLeadMeters', 0),
    dampingLambdaPerSecond: params.dampingLambdaPerSecond === undefined || params.dampingLambdaPerSecond === null
      ? null
      : parseOptionalNumber(params, 'dampingLambdaPerSecond', 0),
    rigId: isStableId(params.rigId) ? params.rigId as string : `rig-${params.cameraId as string}-${params.subjectNodeId as string}`,
    onConflict: parseOnConflict(params),
    bake: params.bake === true,
    sampleFrames,
    subjectRadiusMeters: params.subjectRadiusMeters === undefined || params.subjectRadiusMeters === null
      ? null
      : parseOptionalNumber(params, 'subjectRadiusMeters', 0),
  }
}

/**
 * Unsupported profiles/offset spaces fail closed with actionable capability
 * feedback naming the owning specialist and the exact native M10 recipe, so
 * clients never invent unsupported rig drivers.
 */
function unsupportedRigFeedback(profile: string): string {
  const known = (CAMERA_RIG_PROFILE_KINDS as readonly string[]).includes(profile)
  const controls = known
    ? CAMERA_RIG_PROFILE_CONTROLS[profile as keyof typeof CAMERA_RIG_PROFILE_CONTROLS].join(', ')
    : 'see M10 profile controls'
  return `rig profile "${profile}" is not supported by bind-camera-to-subject v1 (supported: ${CAMERA_SUBJECT_PROFILES.join(', ')}); the cinematographer owns other M10 rigs via create-camera-rig (controls: ${controls}) and bake-camera-rig — propose the rig to cinematographer instead of executing it here`
}

function planBindCameraToSubject(ctx: CinematicOperationPlanContext): CinematicOperationExpansion {
  const input = parseBindCameraParams(ctx.params, ctx.range)
  const conflicts: CinematicPlanConflict[] = []
  const push = (code: string, message: string, extra: Partial<CinematicPlanConflict> = {}): void => {
    conflicts.push({ code, message, ...extra })
  }
  const clip = ctx.document.clips.find((candidate) => candidate.id === ctx.sequenceId)
  if (clip === undefined) fail('unknown-clip', `unknown sequence clip "${ctx.sequenceId}"`)
  const camera = findNamedCamera(ctx.document, input.cameraId)
  if (camera === undefined) {
    push('unknown-camera', `camera "${input.cameraId}" does not exist in the document`, { targetIds: [input.cameraId] })
  }
  resolveA4Subject(input.subjectNodeId, ctx, conflicts)
  if (input.pullbackCameraId !== null && findNamedCamera(ctx.document, input.pullbackCameraId) === undefined) {
    push('unknown-camera', `pullbackCameraId "${input.pullbackCameraId}" does not exist`, { targetIds: [input.pullbackCameraId] })
  }
  const cameraDiff: CinematicPlanCameraDiff = {
    cameraId: input.cameraId,
    rigId: input.rigId,
    profile: input.profile,
    blendInterval: input.blendInterval,
    pullbackCameraId: input.pullbackCameraId,
    poses: [],
    seam: [],
    keyCollisions: [],
    clearance: [],
  }

  if (!(CAMERA_SUBJECT_PROFILES as readonly string[]).includes(input.profile)) {
    push('unsupported-rig', unsupportedRigFeedback(input.profile))
  }
  if (!(CAMERA_SUBJECT_OFFSET_SPACES as readonly string[]).includes(input.offsetSpace)) {
    const message = input.offsetSpace === 'world'
      ? `offsetSpace "world" is not supported by chase/shoulder rigs (their position driver is subject-local); the cinematographer can author a world-space binding offset via create-camera-rig with a "binding" position driver and space "world", or supply a subject-local offset here`
      : `offsetSpace "${input.offsetSpace}" is not supported by bind-camera-to-subject v1 (supported: ${CAMERA_SUBJECT_OFFSET_SPACES.join(', ')}); propose rail/guide-frame rigs to cinematographer via create-camera-rig`
    push('unsupported-offset-space', message)
  }
  if (input.blendInterval.endFrame <= input.blendInterval.startFrame) {
    push('invalid-value', `blendInterval must end after its start (${input.blendInterval.startFrame}..${input.blendInterval.endFrame})`)
  }
  if (input.blendInterval.endFrame > clip.endFrame) {
    push('range-outside', `blendInterval end ${input.blendInterval.endFrame} exceeds clip "${clip.id}" endFrame ${clip.endFrame}`, { frame: input.blendInterval.endFrame })
  }
  if (input.aimLeadMeters < 0 || !Number.isFinite(input.aimLeadMeters)) {
    push('invalid-value', 'aimLeadMeters must be finite and >= 0')
  }
  if (input.dampingLambdaPerSecond !== null && !(input.dampingLambdaPerSecond > 0)) {
    push('invalid-value', 'dampingLambdaPerSecond must be finite and > 0')
  }
  if (input.subjectRadiusMeters !== null && !(input.subjectRadiusMeters > 0)) {
    push('invalid-value', 'subjectRadiusMeters must be finite and > 0')
  }
  if (input.bake && camera?.locked === true) {
    push('locked-camera', `camera "${camera.id}" is locked; unlock it before baking rig keys`, { targetIds: [camera.id] })
  }

  // Lens domain checks against the saved camera projection.
  const expectsFov = (camera?.projection ?? 'perspective') === 'perspective'
  const lensFields = Object.entries(input.lens).filter(([key, value]) => key !== 'kind' && value !== undefined)
  for (const [field, value] of lensFields) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || (field.toLowerCase().includes('fov') && value >= 179)) {
      push('invalid-value', `lens.${field} ${String(value)} is outside the camera lens domain`)
    }
    if (expectsFov !== field.toLowerCase().includes('fov')) {
      push('rig-invalid', `lens.${field} does not match the ${expectsFov ? 'perspective' : 'orthographic'} camera "${input.cameraId}"`)
    }
  }

  const isChase = input.profile === 'chase'
  const offset = input.offset ?? (isChase
    ? { x: 0, y: 2.5, z: -8 }
    : { x: 1.2, y: 0.6, z: -4 })
  if (isChase && !(offset.z < 0)) {
    push('invalid-value', `chase offset.z ${offset.z} must be negative (camera behind the subject; distance = -offset.z, height = offset.y)`)
  }
  if (!isChase && Math.abs(offset.x) <= 1e-9) {
    push('invalid-value', 'shoulder offset.x must be nonzero to choose the frame side')
  }
  const shift = input.framingShift ?? (isChase ? null : { x: 0.15, y: 0 })
  if (!isChase && shift === null) {
    push('rig-invalid', 'shoulder rig requires an explicit fixed framingShift (framing shift channel)')
  }

  const existingRigs = ctx.document.cameraRigs ?? []
  const rigExists = existingRigs.some((rig) => rig.id === input.rigId)
  if (rigExists && input.onConflict === 'reject') {
    push('key-conflict', `camera rig "${input.rigId}" already exists; supply onConflict "overwrite" to replace it`)
  }
  const startFrame = input.blendInterval.startFrame
  const endFrame = Math.max(input.blendInterval.endFrame, startFrame + 1)
  const position: CameraRigPositionDriver = { kind: 'subject', subjectId: input.subjectNodeId, offset: { ...offset } }
  const lensDriver = input.lens.kind === 'saved'
    ? { kind: 'saved' as const }
    : input.lens.kind === 'fixed'
      ? {
          kind: 'fixed' as const,
          ...(expectsFov ? { fovDegrees: input.lens.fovDegrees ?? camera?.fovDegrees ?? 50 } : { orthoHeight: input.lens.orthoHeight ?? camera?.orthoHeight ?? 10 }),
        }
      : {
          kind: 'ramp' as const,
          ...(expectsFov
            ? { startFovDegrees: input.lens.startFovDegrees ?? camera?.fovDegrees ?? 50, endFovDegrees: input.lens.endFovDegrees ?? camera?.fovDegrees ?? 50 }
            : { startOrthoHeight: input.lens.startOrthoHeight ?? camera?.orthoHeight ?? 10, endOrthoHeight: input.lens.endOrthoHeight ?? camera?.orthoHeight ?? 10 }),
        }
  const rig: CameraRigRecord = {
    version: CAMERA_RIG_VERSION,
    id: input.rigId,
    name: `${input.profile} ${input.cameraId} -> ${input.subjectNodeId}`,
    cameraId: input.cameraId,
    clipId: ctx.sequenceId,
    profile: input.profile as CameraRigRecord['profile'],
    startFrame,
    endFrame,
    position,
    aim: {
      kind: 'subject',
      subjectId: input.subjectNodeId,
      ...(input.aimLeadMeters > 0 ? { leadMeters: input.aimLeadMeters } : {}),
    },
    lens: lensDriver,
    shift: shift === null ? { kind: 'saved' } : { kind: 'fixed', shift: { ...shift } },
    ...(input.dampingLambdaPerSecond !== null
      ? { secondary: { damping: { lambdaPerSecond: input.dampingLambdaPerSecond } } }
      : {}),
  }

  const structuralIssues = validateCameraRigRecord(rig)
  for (const issue of structuralIssues) push('rig-invalid', `camera rig "${rig.id}": ${issue}`)
  const peers = rigExists ? existingRigs : [...existingRigs, rig]
  const diagnostics = diagnoseCameraRigOwnership(ctx.document, rig, {
    clip,
    routes: ctx.document.bezierRoutes ?? [],
    peers,
  })
  for (const diagnostic of diagnostics) {
    if (diagnostic.severity === 'error') {
      push('rig-invalid', `[${diagnostic.code}] ${diagnostic.message}`)
    } else if (diagnostic.code === 'RIG_CHANNEL_CONFLICT_CAMERA_KEYS') {
      const frames = diagnostic.frames ?? []
      cameraDiff.keyCollisions.push({ frame: frames[0] ?? startFrame, channels: [diagnostic.channel ?? 'position'] })
      if (input.onConflict === 'reject' && input.bake) {
        push('camera-key-collision', diagnostic.message, { frame: frames[0], targetIds: [input.cameraId] })
      }
    }
  }
  const commands: EditCommand[] = []
  if (conflicts.length === 0) {
    commands.push({
      type: rigExists ? 'modify-camera-rig' : 'create-camera-rig',
      ...(rigExists ? { rigId: rig.id } : {}),
      rig,
    } as EditCommand)
    if (input.bake) {
      commands.push({
        type: 'bake-camera-rig',
        rigId: rig.id,
        clipId: ctx.sequenceId,
        confirmReplace: input.onConflict === 'overwrite',
      } as EditCommand)
    }
  }

  // M10 evaluator preview + pullback seam on a pure candidate document.
  if (camera !== undefined && conflicts.length === 0) {
    const candidateRigs = rigExists ? existingRigs.map((entry) => entry.id === rig.id ? rig : entry) : [...existingRigs, rig]
    let candidate: ProjectDocument = { ...ctx.document, cameraRigs: candidateRigs }
    if (input.bake) {
      try {
        candidate = applyCameraRigBake(candidate, rig, clip, { confirmReplace: input.onConflict === 'overwrite' })
      } catch (error) {
        push('rig-bake-failed', `camera rig bake preview failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const sampleFrames = input.sampleFrames ?? boundedSampleFrames(rig.startFrame, rig.endFrame, 8)
    const sampleOptions = {
      routes: ctx.document.bezierRoutes ?? [],
      pathConstraints: ctx.document.pathConstraints ?? [],
      ...(input.subjectRadiusMeters !== null ? { subjectRadiusMeters: input.subjectRadiusMeters } : {}),
    }
    for (const frame of sampleFrames) {
      try {
        const pose = sampleCameraRig(candidate, rig, clip, frame, sampleOptions)
        if (pose !== null) {
          cameraDiff.poses.push({
            frame,
            eye: pose.eye,
            target: pose.target,
            fovDegrees: pose.fovDegrees,
            orthoHeight: pose.orthoHeight,
            shift: pose.shift,
          })
          for (const diagnostic of pose.diagnostics) {
            if (diagnostic.severity === 'warning' || diagnostic.code.startsWith('RIG_CLEARANCE')) {
              cameraDiff.clearance.push({ frame, code: diagnostic.code, message: diagnostic.message })
            }
          }
        }
      } catch (error) {
        push('rig-preview-failed', `M10 evaluator failed at frame ${frame}: ${error instanceof Error ? error.message : String(error)}`, { frame })
      }
    }
    // Pullback seam: blend from the new rig into the authored pullback
    // camera (or the camera's own saved/keyed pose) across blendInterval.
    const seamFrames = boundedSampleFrames(input.blendInterval.startFrame, input.blendInterval.endFrame, 6)
    const transition = {
      outgoingRigId: rig.id,
      outgoingCameraId: input.cameraId,
      incomingCameraId: input.pullbackCameraId ?? input.cameraId,
      startFrame: input.blendInterval.startFrame,
      endFrame: input.blendInterval.endFrame,
    }
    let previous: CinematicPlanCameraDiff['seam'][number] | null = null
    for (const frame of seamFrames) {
      try {
        const pose = sampleCameraRigTransition(candidate, clip, transition, frame, {
          rigs: candidateRigs,
          routes: sampleOptions.routes,
          pathConstraints: sampleOptions.pathConstraints,
        })
        const current: CinematicPlanCameraDiff['seam'][number] = {
          frame,
          blend: pose.blend,
          eye: pose.eye,
          target: pose.target,
          eyeDeltaMeters: 0,
          angleDegrees: 0,
          projection: pose.projection,
        }
        if (previous !== null) {
          current.eyeDeltaMeters = vecDistance(previous.eye, current.eye)
          const prevForward = { x: previous.target.x - previous.eye.x, y: previous.target.y - previous.eye.y, z: previous.target.z - previous.eye.z }
          const nextForward = { x: current.target.x - current.eye.x, y: current.target.y - current.eye.y, z: current.target.z - current.eye.z }
          current.angleDegrees = vecAngleDegrees(prevForward, nextForward)
        }
        cameraDiff.seam.push(current)
        previous = current
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        push('pullback-seam-invalid', `M10 pullback seam cannot be sampled at frame ${frame}: ${message} (projection changes belong at a hard cut)`, { frame })
        break
      }
    }
  }

  return {
    commands: conflicts.length === 0 ? commands : [],
    tracks: [],
    sharedConsumers: [],
    conflicts,
    dependencies: distinctInOrder([
      input.cameraId,
      input.subjectNodeId,
      input.rigId,
      ...(input.pullbackCameraId !== null ? [input.pullbackCameraId] : []),
    ]),
    cameraDiff,
  }
}

// ---------------------------------------------------------------------------
// A4: retime-sequence (delegates all mapping math to M04 timeRemap)
// ---------------------------------------------------------------------------

export const RETIME_RIPPLE_SCOPES = ['all', 'selected'] as const
export type RetimeRippleScope = (typeof RETIME_RIPPLE_SCOPES)[number]

/** Typed parameters of `retime-sequence` (canonical form). */
export interface RetimeSequenceParams {
  beatRange: { startFrame: number; endFrame: number }
  durationDeltaSeconds: number
  durationDeltaFrames: number
  rippleScope: RetimeRippleScope
  includedLanes: string[] | null
  protectedLanes: string[]
  operationKind: 'insert-gap' | 'stretch-interval'
  atFrame: number
}

const RETIME_FIELDS = new Set([
  'beatRange', 'durationDeltaSeconds', 'durationDeltaFrames', 'rippleScope',
  'includedLanes', 'protectedLanes', 'operationKind', 'atFrame',
])

function parseRetimeParams(
  params: Record<string, unknown>,
  range: { startFrame: number; endFrame: number },
): RetimeSequenceParams {
  rejectUnknownParams(params, RETIME_FIELDS, 'retime-sequence')
  if (params.durationDeltaSeconds !== undefined && params.durationDeltaFrames !== undefined) {
    fail('invalid-arguments', 'durationDeltaSeconds and durationDeltaFrames are aliases; supply only one')
  }
  let durationDeltaSeconds: number
  let durationDeltaFrames: number
  if (params.durationDeltaFrames !== undefined) {
    if (!Number.isSafeInteger(params.durationDeltaFrames) || (params.durationDeltaFrames as number) < 1) {
      fail('invalid-arguments', 'durationDeltaFrames must be a positive safe integer')
    }
    durationDeltaFrames = params.durationDeltaFrames as number
    durationDeltaSeconds = NaN
  } else {
    durationDeltaSeconds = parseOptionalNumber(params, 'durationDeltaSeconds', NaN)
    if (!(Number.isFinite(durationDeltaSeconds) && durationDeltaSeconds > 0)) {
      fail('invalid-arguments', 'durationDeltaSeconds must be finite and > 0 (e.g. 4 for a four-second insert)')
    }
    durationDeltaFrames = Math.round(durationDeltaSeconds * 24)
  }
  const rippleScope = (params.rippleScope ?? 'all') as RetimeRippleScope
  if (!(RETIME_RIPPLE_SCOPES as readonly string[]).includes(rippleScope)) {
    fail('invalid-arguments', `rippleScope must be one of ${RETIME_RIPPLE_SCOPES.join(', ')}`)
  }
  const operationKind = (params.operationKind ?? 'insert-gap') as 'insert-gap' | 'stretch-interval'
  if (operationKind !== 'insert-gap' && operationKind !== 'stretch-interval') {
    fail('invalid-arguments', 'operationKind must be insert-gap or stretch-interval')
  }
  const beatRange = params.beatRange !== undefined
    ? parseFrameRangeValue(params.beatRange, 'beatRange')
    : { ...range }
  return {
    beatRange,
    durationDeltaSeconds,
    durationDeltaFrames,
    rippleScope,
    includedLanes: params.includedLanes !== undefined ? checkLaneIdList(params.includedLanes, 'includedLanes') : null,
    protectedLanes: params.protectedLanes !== undefined ? checkLaneIdList(params.protectedLanes, 'protectedLanes') : [],
    operationKind,
    atFrame: parseOptionalNonnegativeInt(params, 'atFrame', beatRange.startFrame),
  }
}

function timeDiffFromPlan(
  input: RetimeSequenceParams,
  remap: TimeRemapPlan,
  clip: AnimationClip,
  nextClip: AnimationClip,
  clipsById: ReadonlyMap<string, AnimationClip>,
  scope: TimeRemapScope,
  protectedLanes: string[],
): CinematicPlanTimeDiff {
  const entriesByLane = new Map(remap.lanes.map((lane) => [lane.laneId, lane]))
  const cues = (clip.markers ?? []).map((marker) => {
    const entry = entriesByLane.get(`marker:${marker.id}`)?.entries[0]
    return {
      id: marker.id,
      name: marker.name,
      beforeFrame: marker.frame,
      afterFrame: entry?.targetFrame ?? marker.frame,
    }
  })
  const cuts = (clip.cameraCuts ?? []).map((cut, index) => {
    const entry = entriesByLane.get('camera-cuts')?.entries[index]
    return {
      id: cut.id ?? null,
      cameraId: cut.cameraId,
      beforeFrame: cut.frame,
      afterFrame: entry?.targetFrame ?? cut.frame,
    }
  })
  const beforeInstances = new Map((clip.instances ?? []).map((instance) => [instance.id, instance]))
  const afterInstances = new Map((nextClip.instances ?? []).map((instance) => [instance.id, instance]))
  const nestedMappings: CinematicPlanTimeDiff['nestedMappings'] = []
  for (const lane of remap.lanes) {
    if (lane.ownerKind !== 'nested-instance') continue
    const instanceId = lane.laneId.replace(/^nested:/, '')
    const before = beforeInstances.get(instanceId)
    const after = afterInstances.get(instanceId)
    if (before === undefined || after === undefined) continue
    const source = clipsById.get(before.sourceClipId)
    const sampleParentFrame = before.startFrame + 1
    let beforeSourceFrame: number | null = null
    let afterSourceFrame: number | null = null
    if (source !== undefined) {
      try {
        beforeSourceFrame = mapNestedInstanceFrame(clip, source, before, sampleParentFrame)?.sourceFrame ?? null
        afterSourceFrame = mapNestedInstanceFrame(nextClip, source, after, after.startFrame + 1)?.sourceFrame ?? null
      } catch {
        beforeSourceFrame = null
        afterSourceFrame = null
      }
    }
    nestedMappings.push({
      instanceId,
      sourceClipId: before.sourceClipId,
      beforeStartFrame: before.startFrame,
      afterStartFrame: after.startFrame,
      beforeRate: before.rate ?? { numerator: 1, denominator: 1 },
      afterRate: after.rate ?? { numerator: 1, denominator: 1 },
      sampleParentFrame,
      beforeSourceFrame,
      afterSourceFrame,
    })
  }
  return {
    before: remap.before,
    after: remap.after,
    nextClipDigest: remap.ok && remap.nextClip !== null ? clipContentDigest(remap.nextClip) : null,
    durationDeltaSeconds: input.durationDeltaSeconds,
    durationDeltaFrames: input.durationDeltaFrames,
    operation: remap.operation,
    scope,
    protectedLaneIds: [...protectedLanes],
    linkedCues: cues,
    cuts,
    nestedMappings,
    movedLanes: remap.lanes
      .filter((lane) => lane.inScope && lane.movedCount > 0)
      .map((lane) => ({ laneId: lane.laneId, ownerKind: lane.ownerKind, movedCount: lane.movedCount, unchangedCount: lane.unchangedCount })),
    untouchedLaneIds: [...remap.untouchedLaneIds],
    warnings: remap.warnings.slice(0, CINEMATIC_A4_MAX_PREVIEW_SAMPLES).map((warning) => `[${warning.code}] ${warning.message}`),
  }
}

function planRetimeSequence(ctx: CinematicOperationPlanContext): CinematicOperationExpansion {
  const input = parseRetimeParams(ctx.params, ctx.range)
  const conflicts: CinematicPlanConflict[] = []
  const push = (code: string, message: string, extra: Partial<CinematicPlanConflict> = {}): void => {
    conflicts.push({ code, message, ...extra })
  }
  const clip = ctx.document.clips.find((candidate) => candidate.id === ctx.sequenceId)
  if (clip === undefined) fail('unknown-clip', `unknown sequence clip "${ctx.sequenceId}"`)
  const fps = resolveClipFps(clip)
  if (!Number.isFinite(input.durationDeltaSeconds)) input.durationDeltaSeconds = input.durationDeltaFrames / fps
  else {
    const exactFrames = secondsToFrame(input.durationDeltaSeconds, fps)
    if (!Number.isSafeInteger(exactFrames) || exactFrames < 1) {
      push('invalid-value', `durationDeltaSeconds ${input.durationDeltaSeconds} is not a whole frame count at ${fps} fps; exact frame deltas avoid silent quantization`)
    } else {
      input.durationDeltaFrames = exactFrames
    }
  }
  if (input.beatRange.startFrame > clip.endFrame || input.beatRange.endFrame > clip.endFrame) {
    push('range-outside', `beatRange ${input.beatRange.startFrame}..${input.beatRange.endFrame} exceeds clip "${clip.id}" endFrame ${clip.endFrame}`)
  }
  if (input.operationKind === 'stretch-interval' && input.beatRange.endFrame <= input.beatRange.startFrame) {
    push('invalid-value', `stretch-interval beatRange [${input.beatRange.startFrame}, ${input.beatRange.endFrame}) must be non-empty`)
  }
  if (input.operationKind === 'insert-gap' && input.atFrame > clip.endFrame) {
    push('range-outside', `atFrame ${input.atFrame} exceeds clip "${clip.id}" endFrame ${clip.endFrame}`, { frame: input.atFrame })
  }

  // Lane scope: every M04 time owner is enumerated through the built-in
  // registry; protected lanes are either excluded from the ripple scope
  // (`selected`) or locked (`all`, which rejects atomically if they would move).
  const enumerated = enumerateTimeLanes(clip)
  const knownLanes = new Set(enumerated.lanes.map((lane) => lane.laneId))
  for (const laneId of input.protectedLanes) {
    if (!knownLanes.has(laneId)) {
      push('unknown-lane', `protected lane "${laneId}" is not a time owner of clip "${clip.id}"`, { targetIds: [laneId] })
    }
  }
  const scope: TimeRemapScope = input.rippleScope === 'all'
    ? { kind: 'all' }
    : {
        kind: 'selected',
        laneIds: input.includedLanes ?? enumerated.lanes
          .map((lane) => lane.laneId)
          .filter((laneId) => !input.protectedLanes.includes(laneId)),
      }
  if (scope.kind === 'selected') {
    for (const laneId of scope.laneIds) {
      if (!knownLanes.has(laneId)) {
        push('unknown-lane', `ripple lane "${laneId}" is not a time owner of clip "${clip.id}"`, { targetIds: [laneId] })
      }
      if (input.protectedLanes.includes(laneId)) {
        push('protected-lane-conflict', `lane "${laneId}" is both included in the ripple scope and protected`, { targetIds: [laneId] })
      }
    }
    if (scope.laneIds.length === 0) {
      push('empty-scope', 'selected ripple scope includes no lanes')
    }
  }

  const operation: TimeRemapOperation = input.operationKind === 'insert-gap'
    ? { kind: 'insert-gap', atFrame: input.atFrame, durationFrames: input.durationDeltaFrames }
    : {
        kind: 'stretch-interval',
        startFrame: input.beatRange.startFrame,
        endFrameExclusive: input.beatRange.endFrame,
        durationFrames: input.beatRange.endFrame - input.beatRange.startFrame + input.durationDeltaFrames,
      }

  // Single delegation point to the M04 planner: no frame mapping math here.
  const remap = planDocumentTimeRemap(ctx.document, ctx.sequenceId, operation, {
    scope,
    lockedLaneIds: input.protectedLanes,
  })
  for (const issue of remap.errors) {
    push(`retime-${issue.code}`, `[${issue.code}] ${issue.message}`, {
      frame: issue.sourceFrame,
      targetIds: issue.laneId !== undefined ? [issue.laneId] : undefined,
    })
  }
  for (const collision of remap.collisions) {
    push('retime-key-collision', `lane "${collision.laneId}" collides at frame ${collision.targetFrame}: distinct source frames ${collision.sourceFrames.join(', ')} map together; refusing atomically`, {
      frame: collision.targetFrame,
      targetIds: [collision.laneId],
    })
  }
  const clipsById = new Map<string, AnimationClip>(
    ctx.document.clips.map((candidate) => [candidate.id, candidate] as const),
  )
  const timeDiff = timeDiffFromPlan(
    input,
    remap,
    clip,
    remap.nextClip ?? clip,
    clipsById,
    scope,
    input.protectedLanes,
  )
  const commands: EditCommand[] = remap.ok && remap.nextClip !== null && conflicts.length === 0
    ? [{
        type: 'remap-clip-time',
        clipId: ctx.sequenceId,
        operation: { ...operation },
        scope: { ...scope, ...(scope.kind === 'selected' ? { laneIds: [...scope.laneIds] } : {}) },
        ...(input.protectedLanes.length > 0 ? { lockedLaneIds: [...input.protectedLanes] } : {}),
      } as EditCommand]
    : []

  return {
    commands,
    tracks: [],
    sharedConsumers: [],
    conflicts,
    beats: timeDiff.linkedCues.map((cue) => ({
      cueId: cue.id,
      startFrame: cue.afterFrame,
      endFrame: cue.afterFrame,
    })),
    dependencies: distinctInOrder([
      ctx.sequenceId,
      ...timeDiff.linkedCues.map((cue) => cue.id),
      ...input.protectedLanes,
    ]),
    timeDiff,
  }
}

/**
 * The A4/A5 catalog registered up front. All A4 recipes and the A3+A5
 * lighting recipes carry executable planners; `generate-surface-details`
 * stays a proposal so clients advertise it honestly and never improvise
 * geometry writes.
 */
export const CINEMATIC_OPERATIONS: readonly CinematicOperationDefinition[] = [
  {
    name: 'animate-material-property',
    version: 1,
    ownerRole: 'sequence-director',
    authorizedRoles: ['sequence-director'],
    commandTypes: ['set-property-key', 'replace-property-keys', 'delete-property-key', 'delete-property-track'],
    available: true,
    unavailableReason: null,
    summary: 'Wake/ramp cue: timed M03 material property keys on explicit A1-resolved consumers.',
    plan: planAnimateMaterialProperty,
  },
  {
    name: 'create-flight-path',
    version: 1,
    ownerRole: 'animation',
    authorizedRoles: ['animation'],
    commandTypes: ['create-bezier-route', 'modify-bezier-route', 'create-path-constraint', 'modify-path-constraint'],
    available: true,
    unavailableReason: null,
    summary: 'Editable M08 Bézier route + M09 constraint with engine facing axis, reverse thrust separated from travel, and beam/clearance diagnostics.',
    plan: planCreateFlightPath,
  },
  {
    name: 'bind-camera-to-subject',
    version: 1,
    ownerRole: 'cinematographer',
    authorizedRoles: ['cinematographer'],
    commandTypes: ['create-camera-rig', 'modify-camera-rig', 'bake-camera-rig'],
    available: true,
    unavailableReason: null,
    summary: 'M10 chase/shoulder rig bound to a subject with offset space, lens and pullback seam preview; authored-key collisions reported, unsupported rigs refused with capability feedback.',
    plan: planBindCameraToSubject,
  },
  {
    name: 'retime-sequence',
    version: 1,
    ownerRole: 'sequence-director',
    authorizedRoles: ['sequence-director'],
    commandTypes: ['remap-clip-time'],
    available: true,
    unavailableReason: null,
    summary: 'Delegated M04 one-mapping ripple retiming with linked cues, cuts and nested time mappings, protected lanes and atomic collision refusal.',
    plan: planRetimeSequence,
  },
  {
    name: 'attach-spotlight',
    version: 1,
    ownerRole: 'sequence-director',
    authorizedRoles: ['sequence-director'],
    commandTypes: ['create-lamp', 'patch-lamp', 'attach-lamp', 'aim-lamp', 'set-property-key'],
    available: true,
    unavailableReason: null,
    summary: 'Parent a real spotlight (existing or explicitly created) to a socket with authored fixed-world aim (R12 walking hotspot) or explicit dynamic aimTargetNodeId, cone/range, beam validated at entry/mid/departure samples and intensity gated to zero before the cue.',
    plan: planAttachSpotlight,
  },
  {
    name: 'create-light-flicker',
    version: 1,
    ownerRole: 'sequence-director',
    authorizedRoles: ['sequence-director'],
    commandTypes: ['set-property-key'],
    available: true,
    unavailableReason: null,
    summary: 'Seeded seek-stable relay flicker envelope with stagger, ending in a held final state across an explicit relay set.',
    plan: planCreateLightFlicker,
  },
  {
    name: 'animate-atmosphere',
    version: 1,
    ownerRole: 'sequence-director',
    authorizedRoles: ['sequence-director'],
    commandTypes: ['set-property-key'],
    available: true,
    unavailableReason: null,
    summary: 'Explicitly authorized project-singleton ordered-fog density cue, independent of global illumination; sky policy and volume scope reject by name.',
    plan: planAnimateAtmosphere,
  },
  {
    name: 'generate-surface-details',
    version: 1,
    ownerRole: 'geometry',
    authorizedRoles: ['geometry', 'surface'],
    commandTypes: [],
    available: false,
    unavailableReason: 'proposal-only; geometry/surface owners author surface work (A5)',
    summary: 'Bounded surface-detail proposal handed to geometry/surface owners.',
    plan: null,
  },
]

export function listCinematicOperations(): CinematicOperationInfo[] {
  return CINEMATIC_OPERATIONS.map(({ plan: _plan, ...info }) => ({ ...info, authorizedRoles: [...info.authorizedRoles], commandTypes: [...info.commandTypes] }))
}

export function getCinematicOperation(name: string, version?: number): CinematicOperationDefinition {
  const definition = CINEMATIC_OPERATIONS.find((candidate) => candidate.name === name && (version === undefined || candidate.version === version))
  if (definition === undefined) {
    fail('unknown-operation', `unknown cinematic operation "${name}"${version !== undefined ? ` v${version}` : ''}`)
  }
  return definition
}

// ---------------------------------------------------------------------------
// Request / plan / diff shapes
// ---------------------------------------------------------------------------

export interface CinematicPlanRequestInput {
  generation: string
  revision: number
  sequenceId: string
  operation: string
  operationVersion?: number
  /** Requesting role; defaults to `sequence-director`. */
  role?: string
  // Explicit A1 binding selector (subjects resolve through A1).
  nodeIds?: string[]
  semanticId?: string
  cueId?: string
  ownerId?: string
  targetId?: string
  /** Annotation `role` filter (distinct from the requesting role). */
  subjectRole?: string
  range?: { startFrame: number; endFrame: number }
  params: Record<string, unknown>
}

/** Canonical request with every default resolved exactly once. */
export interface ResolvedCinematicPlanRequest {
  generation: string
  revision: number
  sequenceId: string
  operation: string
  operationVersion: number
  role: string
  nodeIds: string[] | null
  semanticId: string | null
  cueId: string | null
  ownerId: string | null
  targetId: string | null
  subjectRole: string | null
  range: { startFrame: number; endFrame: number }
  params: Record<string, unknown>
}

export interface CinematicPlanConflict {
  code: string
  message: string
  targetId?: string
  targetIds?: string[]
  frame?: number
}

export interface CinematicPlanTrackDiff {
  targetKind: string
  targetId: string
  property: string
  inserts: number[]
  overwrites: number[]
  unchanged: number[]
  removals: number[]
  existingKeyCount: number
}

export interface CinematicPlanSharedConsumer {
  materialId: string
  consumerPartIds: string[]
  outsideSelectionPartIds: string[]
  accepted: boolean
}

export interface CinematicPlanOutOfScopeProposal {
  operation: string
  ownerRole: string
  requestingRole: string
  authorizedRoles: string[]
}

export interface CinematicPlanSplit {
  index: number
  materialIds: string[]
  /**
   * Frame-axis subset when splits partition timed values instead of
   * materials (single/few materials with >64 values). Absent on
   * material-axis splits, which carry all values for their materials.
   */
  frames?: number[]
  commandCount: number
  /** Independent precondition every split replan must satisfy fresh. */
  preconditions: {
    generation: string
    sequenceId: string
    operation: string
    operationVersion: number
    targetDigest: string
  }
}

export interface CinematicPlanDiff {
  beats: Array<{ cueId: string | null; startFrame: number; endFrame: number }>
  dependencies: string[]
  tracks: CinematicPlanTrackDiff[]
  insertCount: number
  overwriteCount: number
  removalCount: number
  sharedConsumers: CinematicPlanSharedConsumer[]
  outOfScopeProposals: CinematicPlanOutOfScopeProposal[]
  limits: {
    commandCount: number
    maxCommands: number
    keyCount: number
    maxKeysPerLane: number
  }
  conflicts: CinematicPlanConflict[]
  /** A4 recipe-specific bounded diffs (absent on A3/A5 property recipes). */
  timeDiff?: CinematicPlanTimeDiff
  cameraDiff?: CinematicPlanCameraDiff
  targetDiff?: CinematicPlanTargetDiff
}

export type CinematicPlanStatus = 'ready' | 'blocked' | 'oversized'

export interface CinematicPlan {
  kind: 'cinematic-plan'
  /** Short-lived handle bound to digest+generation+revision. */
  handle: string
  digest: string
  status: CinematicPlanStatus
  generation: string
  revision: number
  sequenceId: string
  operation: string
  operationVersion: number
  role: string
  ownerRole: string
  request: ResolvedCinematicPlanRequest
  targetSet: {
    subjectNodeIds: string[]
    targetNodeIds: string[]
    ownerNodeIds: string[]
    materialIds: string[]
    materialConsumerPartIds: string[]
    affectedNodeIds: string[]
  }
  diff: CinematicPlanDiff
  /** Expanded native commands; empty unless status is `ready`. */
  commands: EditCommand[]
  costs: { commandCount: number; keyCount: number; laneCount: number; materialCount: number }
  splits: CinematicPlanSplit[]
}

export interface CinematicPlanOptions {
  lockedPartIds?: Iterable<string>
  signal?: AbortSignal
  isCurrent?: () => boolean
}

function validateRequestShell(input: CinematicPlanRequestInput): void {
  if (!isRecord(input)) fail('invalid-arguments', 'plan request must be an object')
  if (typeof input.generation !== 'string' || input.generation.length === 0) {
    fail('invalid-arguments', 'generation must be a nonempty string (project generation token)')
  }
  if (!Number.isSafeInteger(input.revision) || input.revision < 0) {
    fail('invalid-arguments', 'revision must be a nonnegative safe integer')
  }
  if (!isStableId(input.sequenceId)) fail('invalid-arguments', 'sequenceId must be a stable id')
  if (!isStableId(input.operation)) fail('invalid-arguments', 'operation must be a stable id')
  if (input.operationVersion !== undefined && (!Number.isSafeInteger(input.operationVersion) || input.operationVersion < 1)) {
    fail('invalid-arguments', 'operationVersion must be a positive safe integer')
  }
  if (input.role !== undefined && (typeof input.role !== 'string' || input.role.trim().length === 0 || [...input.role].length > 120)) {
    fail('invalid-arguments', 'role must be nonblank text of at most 120 code points')
  }
  for (const field of ['semanticId', 'cueId', 'ownerId', 'targetId'] as const) {
    if (input[field] !== undefined && !isStableId(input[field])) {
      fail('invalid-arguments', `${field} must be a stable id`)
    }
  }
  if (input.subjectRole !== undefined && (typeof input.subjectRole !== 'string' || input.subjectRole.trim().length === 0 || [...input.subjectRole].length > 120)) {
    fail('invalid-arguments', 'subjectRole must be nonblank text of at most 120 code points')
  }
  if (input.range !== undefined) {
    if (!isRecord(input.range) || !Number.isSafeInteger(input.range.startFrame) || !Number.isSafeInteger(input.range.endFrame)
      || (input.range.startFrame as number) < 0 || (input.range.endFrame as number) < (input.range.startFrame as number)) {
      fail('invalid-arguments', 'range must be {startFrame,endFrame} safe integers with endFrame >= startFrame >= 0')
    }
  }
  if (!isRecord(input.params)) fail('invalid-arguments', 'params must be a typed object record')
}

function bindingErrorToPlanner(error: CinematicBindingsError): CinematicPlannerError {
  const map: Record<string, CinematicPlannerErrorCode> = {
    'invalid-arguments': 'invalid-arguments',
    'invalid-annotation': 'invalid-annotation',
    'stale-revision': 'stale-revision',
    cancelled: 'cancelled',
    'unknown-node': 'unknown-node',
    'unknown-clip': 'unknown-clip',
    'no-matches': 'no-matches',
    ambiguous: 'ambiguous',
    'selection-not-matched': 'selection-not-matched',
    'unresolved-reference': 'unresolved-reference',
  }
  return new CinematicPlannerError(map[error.code] ?? 'invalid-arguments', error.message)
}

/**
 * Resolve defaults once and validate the request shell + typed params
 * shape against the registry recipe. Range defaults derive from the
 * timed values for `animate-material-property`.
 */
export function resolveCinematicPlanRequest(
  document: ProjectDocument,
  input: CinematicPlanRequestInput,
): { request: ResolvedCinematicPlanRequest; definition: CinematicOperationDefinition } {
  validateRequestShell(input)
  const definition = getCinematicOperation(input.operation, input.operationVersion)
  if (!definition.available || definition.plan === null) {
    fail('operation-unavailable', `cinematic operation "${definition.name}" v${definition.version} is not available: ${definition.unavailableReason ?? 'no planner'}`)
  }
  let range = input.range !== undefined
    ? { startFrame: input.range.startFrame, endFrame: input.range.endFrame }
    : null
  const clipForRange = (): { endFrame: number; fps?: unknown } => {
    const clip = document.clips.find((candidate) => candidate.id === input.sequenceId)
    if (clip === undefined) fail('unknown-clip', `unknown sequence clip "${input.sequenceId}"`)
    return clip
  }
  if (definition.name === 'animate-material-property') {
    const wake = parseWakeParams(input.params)
    if (range === null) {
      const frames = wake.values.map((entry) => entry.frame)
      range = { startFrame: Math.min(...frames), endFrame: Math.max(...frames) }
    }
  } else if (definition.name === 'attach-spotlight') {
    // Validate the params shape now (range-dependent defaults below);
    // a missing range spans cue frame (or frame 0) to the clip end.
    const peek = parseAttachSpotlightParams(input.params, range ?? { startFrame: 0, endFrame: 0 })
    void peek
    if (range === null) {
      const cue = Number.isSafeInteger(input.params.cueFrame) ? (input.params.cueFrame as number) : 0
      range = { startFrame: cue, endFrame: clipForRange().endFrame }
    }
  } else if (definition.name === 'create-light-flicker') {
    parseLightFlickerParams(input.params)
    if (range === null) {
      const start = Number.isSafeInteger(input.params.startFrame) ? (input.params.startFrame as number) : 0
      range = { startFrame: start > 0 ? start - 1 : 0, endFrame: clipForRange().endFrame }
    }
  } else if (definition.name === 'animate-atmosphere') {
    const atmosphere = parseAtmosphereParams(input.params)
    if (range === null) {
      const frames = atmosphere.values.map((entry) => entry.frame)
      range = { startFrame: Math.min(...frames), endFrame: Math.max(...frames) }
    }
  } else if (definition.name === 'create-flight-path') {
    const flight = parseFlightPathParams(input.params)
    const fps = resolveClipFps(clipForRange())
    const durationFrames = Number.isFinite(flight.durationSeconds)
      ? secondsToFrame(flight.durationSeconds, fps)
      : flight.durationFrames
    const startFrame = input.params.startFrame !== undefined
      ? flight.startFrame
      : (range !== null ? range.startFrame : 0)
    if (range === null) {
      range = { startFrame, endFrame: startFrame + durationFrames }
    }
  } else if (definition.name === 'bind-camera-to-subject') {
    const bind = parseBindCameraParams(input.params, range ?? { startFrame: 0, endFrame: clipForRange().endFrame })
    if (range === null) {
      range = { startFrame: bind.blendInterval.startFrame, endFrame: bind.blendInterval.endFrame }
    }
  } else if (definition.name === 'retime-sequence') {
    const retime = parseRetimeParams(input.params, range ?? { startFrame: 0, endFrame: clipForRange().endFrame })
    if (range === null) {
      range = { ...retime.beatRange }
    }
  }
  if (range === null) fail('invalid-arguments', 'range is required for this operation')
  // Canonical params: defaults materialized so digest/equality are
  // independent of which spellings the caller omitted.
  let canonicalParams = input.params
  if (definition.name === 'animate-material-property') {
    const wake = parseWakeParams(input.params)
    canonicalParams = {
      channel: wake.channel,
      easing: wake.easing,
      onConflict: wake.onConflict,
      allowSharedConsumers: wake.allowSharedConsumers,
      values: wake.values.map((entry) => ({
        frame: entry.frame,
        value: entry.value,
        easing: entry.easing ?? wake.easing,
      })),
      ...(wake.materialIds !== null ? { materialIds: [...wake.materialIds] } : {}),
      ...(input.params.consumerPartIds !== undefined ? { consumerPartIds: [...wake.consumerPartIds] } : {}),
    }
  } else if (definition.name === 'attach-spotlight') {
    const spot = parseAttachSpotlightParams(input.params, range)
    canonicalParams = { ...spot, localPosition: spot.localPosition, aimOffset: spot.aimOffset, color: spot.color }
  } else if (definition.name === 'create-light-flicker') {
    const flicker = parseLightFlickerParams(input.params)
    canonicalParams = {
      channel: flicker.channel,
      startFrame: flicker.startFrame,
      staggerFrames: flicker.staggerFrames,
      durationFrames: flicker.durationFrames,
      seed: flicker.seed,
      onValue: flicker.onValue,
      offValue: flicker.offValue,
      finalState: flicker.finalState,
      easing: flicker.easing,
      onConflict: flicker.onConflict,
      allowSharedConsumers: flicker.allowSharedConsumers,
      ...(flicker.materialIds !== null ? { materialIds: [...flicker.materialIds] } : {}),
      ...(input.params.consumerPartIds !== undefined ? { consumerPartIds: [...flicker.consumerPartIds] } : {}),
    }
  } else if (definition.name === 'animate-atmosphere') {
    const atmosphere = parseAtmosphereParams(input.params)
    canonicalParams = {
      scope: atmosphere.scope,
      authorizeProjectSingleton: atmosphere.authorizeProjectSingleton,
      property: atmosphere.property,
      profile: atmosphere.profile,
      easing: atmosphere.easing,
      onConflict: atmosphere.onConflict,
      values: atmosphere.values.map((entry) => ({
        frame: entry.frame,
        value: entry.value,
        easing: entry.easing ?? atmosphere.easing,
      })),
    }
  } else if (definition.name === 'create-flight-path') {
    const flight = parseFlightPathParams(input.params)
    const fps = resolveClipFps(clipForRange())
    const durationFrames = Number.isFinite(flight.durationSeconds)
      ? secondsToFrame(flight.durationSeconds, fps)
      : flight.durationFrames
    const startFrame = input.params.startFrame !== undefined
      ? flight.startFrame
      : range.startFrame
    canonicalParams = {
      subjectNodeId: flight.subjectNodeId,
      points: flight.points.map((point) => ({ ...point })),
      durationFrames,
      startFrame,
      facingAxis: flight.facingAxis,
      upAxis: flight.upAxis,
      attitude: flight.attitude,
      bankMaxDegrees: flight.bankMaxDegrees,
      velocityMode: flight.velocityMode,
      reverseThrustSeconds: flight.reverseThrustSeconds,
      ...(flight.reverseThrustMeters !== null ? { reverseThrustMeters: flight.reverseThrustMeters } : {}),
      routeSpace: flight.routeSpace,
      ...(flight.parentId !== null ? { parentId: flight.parentId } : {}),
      routeId: flight.routeId,
      constraintId: flight.constraintId,
      onConflict: flight.onConflict,
      ...(flight.sampleFrames !== null ? { sampleFrames: [...flight.sampleFrames] } : {}),
      ...(flight.clearanceRadiusMeters !== null ? { clearanceRadiusMeters: flight.clearanceRadiusMeters } : {}),
      ...(flight.beamTargetNodeId !== null ? { beamTargetNodeId: flight.beamTargetNodeId } : {}),
      beamToleranceDegrees: flight.beamToleranceDegrees,
      strictBeam: flight.strictBeam,
    }
  } else if (definition.name === 'bind-camera-to-subject') {
    const bind = parseBindCameraParams(input.params, range)
    const isChase = bind.profile === 'chase'
    canonicalParams = {
      cameraId: bind.cameraId,
      subjectNodeId: bind.subjectNodeId,
      profile: bind.profile,
      offsetSpace: bind.offsetSpace,
      offset: { ...(bind.offset ?? (isChase ? { x: 0, y: 2.5, z: -8 } : { x: 1.2, y: 0.6, z: -4 })) },
      lens: { ...bind.lens },
      blendInterval: { ...bind.blendInterval },
      ...(bind.pullbackCameraId !== null ? { pullbackCameraId: bind.pullbackCameraId } : {}),
      ...(bind.framingShift !== null || !isChase
        ? { framingShift: { ...(bind.framingShift ?? { x: 0.15, y: 0 }) } }
        : {}),
      aimLeadMeters: bind.aimLeadMeters,
      ...(bind.dampingLambdaPerSecond !== null ? { dampingLambdaPerSecond: bind.dampingLambdaPerSecond } : {}),
      rigId: bind.rigId,
      onConflict: bind.onConflict,
      bake: bind.bake,
      ...(bind.sampleFrames !== null ? { sampleFrames: [...bind.sampleFrames] } : {}),
      ...(bind.subjectRadiusMeters !== null ? { subjectRadiusMeters: bind.subjectRadiusMeters } : {}),
    }
  } else if (definition.name === 'retime-sequence') {
    const retime = parseRetimeParams(input.params, range)
    const fps = resolveClipFps(clipForRange())
    const durationDeltaFrames = Number.isFinite(retime.durationDeltaSeconds)
      ? secondsToFrame(retime.durationDeltaSeconds, fps)
      : retime.durationDeltaFrames
    canonicalParams = {
      beatRange: { ...retime.beatRange },
      durationDeltaFrames,
      rippleScope: retime.rippleScope,
      ...(retime.includedLanes !== null ? { includedLanes: [...retime.includedLanes] } : {}),
      protectedLanes: [...retime.protectedLanes],
      operationKind: retime.operationKind,
      atFrame: retime.atFrame,
    }
  }
  const request: ResolvedCinematicPlanRequest = {
    generation: input.generation,
    revision: input.revision,
    sequenceId: input.sequenceId,
    operation: definition.name,
    operationVersion: definition.version,
    role: input.role ?? 'sequence-director',
    nodeIds: input.nodeIds !== undefined ? checkIdList(input.nodeIds, 'nodeIds') : null,
    semanticId: input.semanticId ?? null,
    cueId: input.cueId ?? null,
    ownerId: input.ownerId ?? null,
    targetId: input.targetId ?? null,
    subjectRole: input.subjectRole ?? null,
    range,
    params: canonicalParams,
  }
  return { request, definition }
}

/**
 * Deterministic pure planner: same document + generation + revision +
 * request always yields the same digest, diff and expansion (editor/
 * helper parity). Conflicts and cap overflow are reported in the diff
 * with status `blocked`/`oversized` and no executable commands; stale
 * generation/revision, unknown or unavailable operations and binding
 * failures throw {@link CinematicPlannerError} before any plan exists.
 */
export function planCinematicOperation(
  document: ProjectDocument,
  revision: number,
  generation: string,
  input: CinematicPlanRequestInput,
  options: CinematicPlanOptions = {},
): CinematicPlan {
  if (options.signal?.aborted) fail('cancelled', 'cinematic planning cancelled')
  if (options.isCurrent !== undefined && !options.isCurrent()) fail('stale-revision', 'planning is stale (generation moved on)')
  if (!Number.isSafeInteger(revision) || revision < 0) fail('invalid-arguments', 'revision must be a nonnegative safe integer')
  if (typeof generation !== 'string' || generation.length === 0) fail('invalid-arguments', 'generation must be a nonempty string')
  const { request, definition } = resolveCinematicPlanRequest(document, input)
  if (request.generation !== generation) {
    fail('stale-generation', `stale generation: plan targets "${request.generation}", current "${generation}"; inspect freshly before replanning`)
  }
  if (request.revision !== revision) {
    fail('stale-revision', `stale revision: expected ${request.revision}, current ${revision}; inspect freshly before replanning`)
  }
  const clip = document.clips.find((candidate) => candidate.id === request.sequenceId)
  if (clip === undefined) fail('unknown-clip', `unknown sequence clip "${request.sequenceId}"`)

  // `animate-atmosphere` targets the project fog singleton and
  // `retime-sequence` targets the clip clock/lanes; neither needs node
  // subjects. With no binding selector at all they resolve an explicitly
  // empty target set (any selector supplied is still resolved and
  // validated normally).
  const hasBindingSelector =
    request.nodeIds !== null || request.semanticId !== null || request.cueId !== null ||
    request.ownerId !== null || request.targetId !== null || request.subjectRole !== null
  let targetSet: CinematicBindingTargetSet
  if ((request.operation === 'animate-atmosphere' || request.operation === 'retime-sequence') && !hasBindingSelector) {
    if (options.signal?.aborted) fail('cancelled', 'cinematic planning cancelled')
    targetSet = {
      revision,
      subjectNodeIds: [],
      explicitNodeIds: null,
      targetNodeIds: [],
      ownerNodeIds: [],
      cueIds: [],
      unresolvedReferences: [],
      ambiguousNodeIds: [],
      cycles: [],
      materialIds: [],
      materialConsumerPartIds: [],
      affectedNodeIds: [],
    }
  } else try {
    targetSet = resolveCinematicBindingTargetSet(document, revision, {
      ...(request.nodeIds !== null ? { nodeIds: request.nodeIds } : {}),
      ...(request.semanticId !== null ? { semanticId: request.semanticId } : {}),
      ...(request.cueId !== null ? { cueId: request.cueId } : {}),
      ...(request.ownerId !== null ? { ownerId: request.ownerId } : {}),
      ...(request.targetId !== null ? { targetId: request.targetId } : {}),
      ...(request.subjectRole !== null ? { role: request.subjectRole } : {}),
      sequenceId: request.sequenceId,
      requireResolved: true,
      expectedRevision: revision,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.isCurrent !== undefined ? { isCurrent: options.isCurrent } : {}),
    })
  } catch (error) {
    if (error instanceof CinematicBindingsError) throw bindingErrorToPlanner(error)
    throw error
  }

  const expansion = definition.plan!({
    document,
    revision,
    sequenceId: request.sequenceId,
    targetSet,
    params: request.params,
    range: request.range,
    lockedPartIds: new Set(options.lockedPartIds ?? []),
  })

  const conflicts = [...expansion.conflicts]
  // Native schema parity: the full would-be expansion must validate.
  if (expansion.commands.length > 0 && expansion.commands.length <= CINEMATIC_PLAN_MAX_COMMANDS) {
    const issues = validateEditBatch({ dslVersion: 1, baseRevision: revision, commands: expansion.commands })
    for (const issue of issues) {
      conflicts.push({ code: 'invalid-batch', message: issue.message })
    }
  }

  const commandCount = expansion.commands.length
  const keyCount = expansion.tracks.reduce((sum, track) => sum + track.inserts.length + track.overwrites.length + track.unchanged.length, 0)
  const oversized = commandCount > CINEMATIC_PLAN_MAX_COMMANDS
  const targetDigest = cinematicDigest({
    subjectNodeIds: targetSet.subjectNodeIds,
    targetNodeIds: targetSet.targetNodeIds,
    materialIds: targetSet.materialIds,
    affectedNodeIds: targetSet.affectedNodeIds,
  })
  const splits: CinematicPlanSplit[] = []
  if (oversized && request.operation !== 'animate-material-property') {
    // Generic A5 splits: partition tracks greedily by their measured
    // per-track command counts; a single track over the cap splits
    // along its planned frames.
    const preconditions = {
      generation: request.generation,
      sequenceId: request.sequenceId,
      operation: request.operation,
      operationVersion: request.operationVersion,
      targetDigest,
    }
    const perTrack = expansion.tracks.map((track) => ({
      targetId: track.targetId,
      count: track.inserts.length + track.overwrites.length + track.unchanged.length,
      frames: [...track.inserts, ...track.overwrites, ...track.unchanged].sort((a, b) => a - b),
    }))
    let index = 0
    let chunk: string[] = []
    let chunkCount = 0
    const flush = (): void => {
      if (chunk.length === 0) return
      splits.push({ index, materialIds: [...chunk], commandCount: chunkCount, preconditions })
      index += 1
      chunk = []
      chunkCount = 0
    }
    for (const track of perTrack) {
      if (track.count > CINEMATIC_PLAN_MAX_COMMANDS) {
        flush()
        for (let start = 0; start < track.frames.length; start += CINEMATIC_PLAN_MAX_COMMANDS) {
          const frames = track.frames.slice(start, start + CINEMATIC_PLAN_MAX_COMMANDS)
          splits.push({ index, materialIds: [track.targetId], frames, commandCount: frames.length, preconditions })
          index += 1
        }
        continue
      }
      if (chunkCount + track.count > CINEMATIC_PLAN_MAX_COMMANDS) flush()
      chunk.push(track.targetId)
      chunkCount += track.count
    }
    flush()
  } else if (oversized) {
    const valuesPerMaterial = (request.params.values as unknown[]).length
    const selected = expansion.tracks.map((track) => track.targetId)
    const preconditions = {
      generation: request.generation,
      sequenceId: request.sequenceId,
      operation: request.operation,
      operationVersion: request.operationVersion,
      targetDigest,
    }
    if (valuesPerMaterial > CINEMATIC_PLAN_MAX_COMMANDS) {
      // Frame-axis splits: too many timed values per material for the
      // material axis alone. Each split replans with its frame subset
      // across all selected materials (framesPerSplit × materials ≤ cap).
      const frames = (request.params.values as Array<{ frame: number }>).map((entry) => entry.frame)
      const framesPerSplit = Math.max(1, Math.floor(CINEMATIC_PLAN_MAX_COMMANDS / Math.max(1, selected.length)))
      for (let start = 0, index = 0; start < frames.length; start += framesPerSplit, index += 1) {
        const chunk = frames.slice(start, start + framesPerSplit)
        splits.push({
          index,
          materialIds: [...selected],
          frames: chunk,
          commandCount: selected.length * chunk.length,
          preconditions,
        })
      }
    } else {
      const perSplitMaterials = Math.max(1, Math.floor(CINEMATIC_PLAN_MAX_COMMANDS / Math.max(1, valuesPerMaterial)))
      for (let start = 0, index = 0; start < selected.length; start += perSplitMaterials, index += 1) {
        const materialIds = selected.slice(start, start + perSplitMaterials)
        splits.push({
          index,
          materialIds,
          commandCount: materialIds.length * valuesPerMaterial,
          preconditions,
        })
      }
    }
  }

  const status: CinematicPlanStatus = conflicts.length > 0 ? 'blocked' : oversized ? 'oversized' : 'ready'
  const commands = status === 'ready' ? expansion.commands : []
  const digest = cinematicDigest({ request, targetSetDigest: targetDigest, status, commandCount, conflicts: conflicts.map((c) => c.code) })
  const plan: CinematicPlan = {
    kind: 'cinematic-plan',
    handle: `cinematic-plan-${digest}`,
    digest,
    status,
    generation: request.generation,
    revision,
    sequenceId: request.sequenceId,
    operation: request.operation,
    operationVersion: request.operationVersion,
    role: request.role,
    ownerRole: definition.ownerRole,
    request,
    targetSet: {
      subjectNodeIds: targetSet.subjectNodeIds,
      targetNodeIds: targetSet.targetNodeIds,
      ownerNodeIds: targetSet.ownerNodeIds,
      materialIds: targetSet.materialIds,
      materialConsumerPartIds: targetSet.materialConsumerPartIds,
      affectedNodeIds: targetSet.affectedNodeIds,
    },
    diff: {
      beats: expansion.beats ?? (targetSet.cueIds.length > 0 ? targetSet.cueIds : [null]).map((cueId) => ({
        cueId,
        startFrame: request.range.startFrame,
        endFrame: request.range.endFrame,
      })),
      dependencies: distinctInOrder([
        request.sequenceId,
        ...targetSet.ownerNodeIds,
        ...targetSet.materialIds,
        ...targetSet.cueIds,
        ...(expansion.dependencies ?? []),
      ]),
      tracks: expansion.tracks,
      insertCount: expansion.tracks.reduce((sum, track) => sum + track.inserts.length, 0),
      overwriteCount: expansion.tracks.reduce((sum, track) => sum + track.overwrites.length, 0),
      removalCount: expansion.tracks.reduce((sum, track) => sum + track.removals.length, 0),
      sharedConsumers: expansion.sharedConsumers,
      outOfScopeProposals: definition.authorizedRoles.includes(request.role)
        ? []
        : [{
            operation: definition.name,
            ownerRole: definition.ownerRole,
            requestingRole: request.role,
            authorizedRoles: [...definition.authorizedRoles],
          }],
      limits: {
        commandCount,
        maxCommands: CINEMATIC_PLAN_MAX_COMMANDS,
        keyCount,
        maxKeysPerLane: CINEMATIC_PLAN_MAX_KEYS_PER_LANE,
      },
      conflicts,
      ...(expansion.timeDiff !== undefined ? { timeDiff: expansion.timeDiff } : {}),
      ...(expansion.cameraDiff !== undefined ? { cameraDiff: expansion.cameraDiff } : {}),
      ...(expansion.targetDiff !== undefined ? { targetDiff: expansion.targetDiff } : {}),
    },
    commands,
    costs: {
      commandCount,
      keyCount,
      laneCount: expansion.tracks.length,
      materialCount: expansion.tracks.length,
    },
    splits,
  }
  return plan
}

// ---------------------------------------------------------------------------
// Expansion validation (execution-time permission/denial contract)
// ---------------------------------------------------------------------------

export interface CinematicExpansionIssue {
  code: 'denied-command' | 'denied-nested-command' | 'denied-target' | 'denied-property'
  message: string
  path: string
}

/**
 * Validate every expanded command (including nested shapes) against the
 * operation allowlist and the plan's pinned target set. Anything the
 * recipe did not authorize — raw batches, file/export/global shapes,
 * nested commands, foreign targets — is denied here, before any write.
 */
export function validateCinematicCommandExpansion(
  commands: readonly unknown[],
  definition: CinematicOperationDefinition,
  plan: Pick<CinematicPlan, 'sequenceId' | 'targetSet' | 'request'>,
): CinematicExpansionIssue[] {
  const issues: CinematicExpansionIssue[] = []
  const allowedTypes = new Set(definition.commandTypes)
  const flickerMaterials = Array.isArray(plan.request.params.materialIds)
    ? new Set(plan.request.params.materialIds as string[])
    : null
  const allowedMaterials = flickerMaterials ?? new Set(plan.targetSet.materialIds)
  const isLampCommand = (type: string): boolean =>
    type === 'create-lamp' || type === 'patch-lamp' || type === 'attach-lamp' || type === 'aim-lamp'
  const expectedProperty =
    definition.name === 'animate-material-property' || definition.name === 'create-light-flicker'
      ? ((plan.request.params.channel as string | undefined) ?? 'emissiveStrength')
      : definition.name === 'animate-atmosphere'
        ? ((plan.request.params.property as string | undefined) ?? 'fogDensity')
        : definition.name === 'attach-spotlight'
          ? 'intensity'
          : null
  const pinnedLampId = typeof plan.request.params.lampId === 'string' ? plan.request.params.lampId : null
  const pinnedSocket = typeof plan.request.params.socketNodeId === 'string' ? plan.request.params.socketNodeId : null
  const pinnedAim = typeof plan.request.params.aimTargetNodeId === 'string' ? plan.request.params.aimTargetNodeId : null
  const pinnedFixedAim = definition.name === 'attach-spotlight' && plan.request.params.aimMode === 'fixed-world'
  const walk = (value: unknown, path: string): void => {
    if (Array.isArray(value)) {
      value.forEach((entry, index) => walk(entry, `${path}[${index}]`))
      return
    }
    if (!isRecord(value)) return
    if (typeof value.type === 'string') {
      issues.push({
        code: 'denied-nested-command',
        message: `nested command of type "${value.type}" at ${path} is denied; expansions are flat native commands`,
        path,
      })
      return
    }
    for (const [key, entry] of Object.entries(value)) walk(entry, `${path}.${key}`)
  }
  commands.forEach((command, index) => {
    const path = `commands[${index}]`
    if (!isRecord(command)) {
      issues.push({ code: 'denied-command', message: `${path} must be a command object`, path })
      return
    }
    if ('commands' in command || 'chunks' in command) {
      issues.push({ code: 'denied-command', message: `${path} carries a raw nested batch; denied`, path })
      return
    }
    const type = command.type
    if (typeof type !== 'string' || !allowedTypes.has(type)) {
      issues.push({
        code: 'denied-command',
        message: `${path} type "${String(type)}" is not in the ${definition.name} allowlist (${[...allowedTypes].join(', ') || 'none'}); raw batches, globals, file and export commands are denied`,
        path,
      })
      return
    }
    walk(Object.fromEntries(Object.entries(command).filter(([key]) => key !== 'type')), path)
    // A4 record commands carry the pinned ids inside their nested record
    // (routes/constraints/rigs), not as top-level clipId fields.
    if (definition.name === 'create-flight-path') {
      const pinnedRoute = typeof plan.request.params.routeId === 'string' ? plan.request.params.routeId : null
      const pinnedConstraint = typeof plan.request.params.constraintId === 'string' ? plan.request.params.constraintId : null
      const pinnedSubject = typeof plan.request.params.subjectNodeId === 'string' ? plan.request.params.subjectNodeId : null
      if (type === 'create-bezier-route' || type === 'modify-bezier-route') {
        const route = isRecord(command.route) ? command.route : null
        if (route === null || route.id !== pinnedRoute) {
          issues.push({ code: 'denied-target', message: `${path} route id "${String(route?.id)}" is not the plan-pinned route "${String(pinnedRoute)}"`, path })
        }
      } else if (type === 'create-path-constraint' || type === 'modify-path-constraint') {
        const constraint = isRecord(command.constraint) ? command.constraint : null
        if (constraint === null || constraint.id !== pinnedConstraint) {
          issues.push({ code: 'denied-target', message: `${path} constraint id "${String(constraint?.id)}" is not the plan-pinned constraint "${String(pinnedConstraint)}"`, path })
        } else {
          if (constraint.subjectId !== pinnedSubject) {
            issues.push({ code: 'denied-target', message: `${path} constraint subject "${String(constraint.subjectId)}" is not the plan-pinned subject "${String(pinnedSubject)}"`, path })
          }
          if (constraint.clipId !== plan.sequenceId) {
            issues.push({ code: 'denied-target', message: `${path} constraint clip "${String(constraint.clipId)}" is not the plan sequence "${plan.sequenceId}"`, path })
          }
          if (constraint.pathRouteId !== pinnedRoute) {
            issues.push({ code: 'denied-target', message: `${path} constraint route "${String(constraint.pathRouteId)}" is not the plan-pinned route "${String(pinnedRoute)}"`, path })
          }
        }
      }
      return
    }
    if (definition.name === 'bind-camera-to-subject') {
      const pinnedRig = typeof plan.request.params.rigId === 'string' ? plan.request.params.rigId : null
      const pinnedCamera = typeof plan.request.params.cameraId === 'string' ? plan.request.params.cameraId : null
      const pinnedProfile = typeof plan.request.params.profile === 'string' ? plan.request.params.profile : null
      const pinnedSubject = typeof plan.request.params.subjectNodeId === 'string' ? plan.request.params.subjectNodeId : null
      if (type === 'create-camera-rig' || type === 'modify-camera-rig') {
        const rig = isRecord(command.rig) ? command.rig : null
        if (rig === null || rig.id !== pinnedRig) {
          issues.push({ code: 'denied-target', message: `${path} rig id "${String(rig?.id)}" is not the plan-pinned rig "${String(pinnedRig)}"`, path })
          return
        }
        if (rig.cameraId !== pinnedCamera) {
          issues.push({ code: 'denied-target', message: `${path} rig camera "${String(rig.cameraId)}" is not the plan-pinned camera "${String(pinnedCamera)}"`, path })
        }
        if (rig.clipId !== plan.sequenceId) {
          issues.push({ code: 'denied-target', message: `${path} rig clip "${String(rig.clipId)}" is not the plan sequence "${plan.sequenceId}"`, path })
        }
        if (rig.profile !== pinnedProfile) {
          issues.push({ code: 'denied-command', message: `${path} rig profile "${String(rig.profile)}" is not the plan-pinned profile "${String(pinnedProfile)}"`, path })
        }
        const position = isRecord(rig.position) ? rig.position : null
        if (position?.kind === 'subject' && position.subjectId !== pinnedSubject) {
          issues.push({ code: 'denied-target', message: `${path} rig subject "${String(position.subjectId)}" is not the plan-pinned subject "${String(pinnedSubject)}"`, path })
        }
      } else if (type === 'bake-camera-rig') {
        if (command.rigId !== pinnedRig) {
          issues.push({ code: 'denied-target', message: `${path} bake rig "${String(command.rigId)}" is not the plan-pinned rig "${String(pinnedRig)}"`, path })
        }
        if (command.clipId !== plan.sequenceId) {
          issues.push({ code: 'denied-target', message: `${path} bake clip "${String(command.clipId)}" is not the plan sequence "${plan.sequenceId}"`, path })
        }
      }
      return
    }
    if (definition.name === 'retime-sequence' && type === 'remap-clip-time') {
      if (command.clipId !== plan.sequenceId) {
        issues.push({ code: 'denied-target', message: `${path} remap clip "${String(command.clipId)}" is not the plan sequence "${plan.sequenceId}"`, path })
      }
      const operation = isRecord(command.operation) ? command.operation : null
      const expectedKind = plan.request.params.operationKind
      if (operation === null || operation.kind !== expectedKind) {
        issues.push({ code: 'denied-command', message: `${path} remap kind "${String(operation?.kind)}" is not the plan-pinned "${String(expectedKind)}"`, path })
      } else if (operation.kind === 'insert-gap') {
        if (operation.durationFrames !== plan.request.params.durationDeltaFrames || operation.atFrame !== plan.request.params.atFrame) {
          issues.push({ code: 'denied-command', message: `${path} remap gap/duration differs from the plan-pinned delta`, path })
        }
      } else if (operation.kind === 'stretch-interval') {
        const beatRange = plan.request.params.beatRange as Record<string, unknown> | undefined
        const span = beatRange !== undefined ? (beatRange.endFrame as number) - (beatRange.startFrame as number) : 0
        if (
          operation.startFrame !== beatRange?.startFrame ||
          operation.endFrameExclusive !== beatRange?.endFrame ||
          operation.durationFrames !== span + (plan.request.params.durationDeltaFrames as number)
        ) {
          issues.push({ code: 'denied-command', message: `${path} stretch range/duration differs from the plan-pinned beat range`, path })
        }
      }
      const scope = isRecord(command.scope) ? command.scope : null
      if (scope === null || scope.kind !== plan.request.params.rippleScope) {
        issues.push({ code: 'denied-command', message: `${path} ripple scope differs from the plan-pinned scope`, path })
      }
      return
    }
    // Lamp commands carry no clipId: pin them to the planned lamp,
    // socket and aim instead (attach-spotlight only; every other op
    // already denied lamp types via the allowlist above).
    if (isLampCommand(type)) {
      if (pinnedLampId === null || command.lampId !== pinnedLampId) {
        issues.push({ code: 'denied-target', message: `${path} lamp "${String(command.lampId)}" is not the plan-pinned lamp "${String(pinnedLampId)}"`, path })
      }
      if (type === 'create-lamp') {
        if (command.kind !== 'spot') {
          issues.push({ code: 'denied-target', message: `${path} create-lamp kind "${String(command.kind)}" is not the pinned spot kind`, path })
        }
        if (pinnedSocket === null || (command.parentNodeId ?? null) !== pinnedSocket) {
          issues.push({ code: 'denied-target', message: `${path} parentNodeId "${String(command.parentNodeId)}" is not the plan-pinned socket "${String(pinnedSocket)}"`, path })
        }
      }
      if (type === 'attach-lamp' && (pinnedSocket === null || (command.parentNodeId ?? null) !== pinnedSocket)) {
        issues.push({ code: 'denied-target', message: `${path} parentNodeId "${String(command.parentNodeId)}" is not the plan-pinned socket "${String(pinnedSocket)}"`, path })
      }
      if ('aimTargetNodeId' in command && command.aimTargetNodeId !== null && command.aimTargetNodeId !== pinnedAim) {
        issues.push({ code: 'denied-target', message: `${path} aimTargetNodeId "${String(command.aimTargetNodeId)}" is not the plan-pinned aim target "${String(pinnedAim)}"`, path })
      }
      if (pinnedFixedAim && (type === 'create-lamp' || type === 'patch-lamp')) {
        if (!isFiniteQuaternion(command.rotation)) {
          issues.push({ code: 'denied-command', message: `${path} fixed-world aim requires an authored free rotation quaternion`, path })
        }
      }
      return
    }
    if (command.clipId !== plan.sequenceId) {
      issues.push({ code: 'denied-target', message: `${path} targets clip "${String(command.clipId)}", plan pins "${plan.sequenceId}"`, path })
      return
    }
    if (type === 'set-property-key' || type === 'replace-property-keys' || type === 'delete-property-key' || type === 'delete-property-track') {
      if (definition.name === 'animate-atmosphere') {
        if (command.targetKind !== 'project' || command.targetId !== PROJECT_PROPERTY_TARGET_ID) {
          issues.push({ code: 'denied-target', message: `${path} target "${String(command.targetKind)}:${String(command.targetId)}" is not the authorized project fog singleton`, path })
        }
      } else if (definition.name === 'attach-spotlight') {
        if (command.targetKind !== 'light' || command.targetId !== pinnedLampId) {
          issues.push({ code: 'denied-target', message: `${path} target "${String(command.targetKind)}:${String(command.targetId)}" is not the plan-pinned spotlight lamp "${String(pinnedLampId)}"`, path })
        }
      } else if (command.targetKind !== 'material' || typeof command.targetId !== 'string' || !allowedMaterials.has(command.targetId)) {
        issues.push({ code: 'denied-target', message: `${path} target "${String(command.targetId)}" is outside the plan material target set`, path })
      }
      if (expectedProperty !== null && command.property !== expectedProperty) {
        issues.push({ code: 'denied-property', message: `${path} property "${String(command.property)}" differs from pinned channel "${expectedProperty}"`, path })
      }
    }
  })
  return issues
}

// ---------------------------------------------------------------------------
// Store (short-lived, in-memory only; no persisted second scene)
// ---------------------------------------------------------------------------

export type CinematicPlanRecordState = 'planned' | 'executed' | 'cancelled' | 'uncertain' | 'executing'

export interface CinematicPlanRecord {
  handle: string
  digest: string
  generation: string
  revision: number
  role: string
  operation: string
  sequenceId: string
  request: ResolvedCinematicPlanRequest
  plan: CinematicPlan
  state: CinematicPlanRecordState
  resultRevision: number | null
}

export class CinematicPlanStore {
  private readonly records = new Map<string, CinematicPlanRecord>()
  private readonly maxRecords: number

  constructor(maxRecords: number = CINEMATIC_PLAN_STORE_MAX) {
    this.maxRecords = Math.max(1, maxRecords)
  }

  get size(): number {
    return this.records.size
  }

  put(plan: CinematicPlan): CinematicPlanRecord {
    const existing = this.records.get(plan.handle)
    const record: CinematicPlanRecord = existing !== undefined && existing.state === 'executed'
      ? existing
      : {
          handle: plan.handle,
          digest: plan.digest,
          generation: plan.generation,
          revision: plan.revision,
          role: plan.role,
          operation: plan.operation,
          sequenceId: plan.sequenceId,
          request: plan.request,
          plan,
          state: 'planned',
          resultRevision: null,
        }
    this.records.delete(plan.handle)
    this.records.set(plan.handle, record)
    while (this.records.size > this.maxRecords) {
      const oldest = this.records.keys().next().value as string
      this.records.delete(oldest)
    }
    return record
  }

  get(handle: string): CinematicPlanRecord | undefined {
    return this.records.get(handle)
  }

  setState(handle: string, state: CinematicPlanRecordState, resultRevision?: number): CinematicPlanRecord | undefined {
    const record = this.records.get(handle)
    if (record === undefined) return undefined
    record.state = state
    if (resultRevision !== undefined) record.resultRevision = resultRevision
    return record
  }

  clear(): void {
    this.records.clear()
  }

  /** Drop every record pinned to another generation (project replaced). */
  purgeGeneration(generation: string): number {
    let removed = 0
    for (const record of [...this.records.values()]) {
      if (record.generation !== generation) {
        this.records.delete(record.handle)
        removed += 1
      }
    }
    return removed
  }
}

// ---------------------------------------------------------------------------
// Reconciliation of uncertain acknowledgements
// ---------------------------------------------------------------------------

export type CinematicReconcileStatus = 'applied' | 'not-applied' | 'unknown'

export interface CinematicReconcileResult {
  status: CinematicReconcileStatus
  presentCount: number
  missingCount: number
  message: string
}

/**
 * Decide a possibly-lost acknowledgement from ground truth: every
 * planned key present with its planned value means the transaction
 * applied (never re-apply); no planned key present at the planned
 * revision means it did not (safe to replan); anything partial is
 * `unknown` and demands fresh inspection before any retry.
 */
export function reconcileCinematicPlanOutcome(
  document: ProjectDocument,
  plan: Pick<CinematicPlan, 'sequenceId' | 'revision' | 'commands'> & { readonly diff?: CinematicPlanDiff },
  currentRevision: number,
): CinematicReconcileResult {
  if (plan.commands.length === 0) {
    return { status: 'unknown', presentCount: 0, missingCount: 0, message: 'plan carries no executable commands; nothing to reconcile' }
  }
  const clip = document.clips.find((candidate) => candidate.id === plan.sequenceId)
  if (clip === undefined) {
    return { status: 'unknown', presentCount: 0, missingCount: plan.commands.length, message: `sequence clip "${plan.sequenceId}" no longer exists; inspect freshly` }
  }
  let present = 0
  let applicable = 0
  const lampsById = new Map(documentTypedLights(document).map((lamp) => [lamp.id, lamp]))
  for (const command of plan.commands) {
    if (command.type === 'set-property-key') {
      applicable += 1
      const lane = (clip.propertyTracks ?? []).find(
        (candidate) => candidate.targetKind === command.targetKind && candidate.targetId === command.targetId && candidate.property === command.property,
      )
      const key = lane?.keys.find((candidate) => candidate.frame === command.frame)
      if (key !== undefined && valuesEqual(key.value, command.value)) present += 1
      continue
    }
    if (
      command.type === 'create-lamp' || command.type === 'patch-lamp' ||
      command.type === 'attach-lamp' || command.type === 'aim-lamp'
    ) {
      applicable += 1
      const lampId = (command as { lampId?: string }).lampId
      const lamp = lampId !== undefined ? lampsById.get(lampId) : undefined
      if (lamp === undefined) continue
      const matches = (expected: unknown, actual: unknown): boolean => valuesEqual(actual, expected)
      let ok = true
      const record = lamp as unknown as Record<string, unknown>
      const candidate = command as unknown as Record<string, unknown>
      if (command.type === 'create-lamp') {
        ok = lamp.kind === candidate.kind &&
          matches(candidate.parentNodeId ?? null, lamp.parentNodeId ?? null) &&
          (candidate.aimTargetNodeId === undefined || matches(candidate.aimTargetNodeId, record.aimTargetNodeId ?? null))
      }
      if (command.type === 'attach-lamp') {
        ok = matches(candidate.parentNodeId ?? null, lamp.parentNodeId ?? null)
      }
      if (command.type === 'aim-lamp') {
        ok = matches(candidate.aimTargetNodeId ?? null, record.aimTargetNodeId ?? null)
      }
      for (const field of ['intensity', 'range', 'innerAngleDegrees', 'outerAngleDegrees', 'enabled', 'shadowEnabled', 'shadowWeight'] as const) {
        if (candidate[field] !== undefined && !matches(candidate[field], record[field])) ok = false
      }
      if (candidate.aimTargetNodeId !== undefined && command.type === 'patch-lamp' && !matches(candidate.aimTargetNodeId, record.aimTargetNodeId ?? null)) {
        ok = false
      }
      if (candidate.position !== undefined && !matches(candidate.position, record.position)) ok = false
      if (candidate.rotation !== undefined) {
        // Repeated quaternion normalization (authoring + lampAuthoring)
        // can move a component by 1 ULP; compare within a tight epsilon.
        const expected = candidate.rotation
        const actual = record.rotation
        if (!isFiniteQuaternion(expected) || !isFiniteQuaternion(actual) ||
          !(['x', 'y', 'z', 'w'] as const).every((axis) => Math.abs(expected[axis] - actual[axis]) <= 1e-9)) {
          ok = false
        }
      }
      if (candidate.color !== undefined && !matches(candidate.color, record.color)) ok = false
      if (ok) present += 1
      continue
    }
    if (
      command.type === 'create-bezier-route' || command.type === 'modify-bezier-route' ||
      command.type === 'create-path-constraint' || command.type === 'modify-path-constraint' ||
      command.type === 'create-camera-rig' || command.type === 'modify-camera-rig'
    ) {
      applicable += 1
      const isRoute = command.type.endsWith('bezier-route')
      const isConstraint = command.type.endsWith('path-constraint')
      const raw = command as unknown as Record<string, unknown>
      const record = isRecord(raw.route) ? raw.route
        : isRecord(raw.constraint) ? raw.constraint
          : isRecord(raw.rig) ? raw.rig : null
      const stored = isRoute
        ? (document.bezierRoutes ?? []).find((entry) => entry.id === record?.id)
        : isConstraint
          ? (document.pathConstraints ?? []).find((entry) => entry.id === record?.id)
          : (document.cameraRigs ?? []).find((entry) => entry.id === record?.id)
      if (record !== null && stored !== undefined && valuesEqual(stored, record)) present += 1
      continue
    }
    if (command.type === 'bake-camera-rig') {
      applicable += 1
      const rig = (document.cameraRigs ?? []).find((entry) => entry.id === command.rigId)
      if (rig !== undefined) {
        try {
          const baked = applyCameraRigBake({ ...document, cameraRigs: [rig] }, rig, clip, {
            confirmReplace: true,
            routes: document.bezierRoutes ?? [],
            pathConstraints: document.pathConstraints ?? [],
          })
          const bakedClip = baked.clips.find((entry) => entry.id === clip.id)
          if (bakedClip !== undefined && clipContentDigest(bakedClip) === clipContentDigest(clip)) present += 1
        } catch {
          // Unresolvable rig snapshot: outcome remains uncertain.
        }
      }
      continue
    }
    if (command.type === 'remap-clip-time') {
      applicable += 1
      const expectedDigest = plan.diff?.timeDiff?.nextClipDigest ?? null
      const expectedEnd = plan.diff?.timeDiff?.after?.endFrame
      if (
        expectedDigest !== null &&
        expectedEnd !== undefined &&
        clipContentDigest(clip) === expectedDigest &&
        clip.endFrame === expectedEnd
      ) {
        present += 1
      }
    }
  }
  const missing = applicable - present
  if (applicable > 0 && present === applicable) {
    return {
      status: 'applied',
      presentCount: present,
      missingCount: 0,
      message: `all ${present} planned effects are present at revision ${currentRevision}; the transaction applied — do not re-apply`,
    }
  }
  if (present === 0 && currentRevision === plan.revision) {
    return {
      status: 'not-applied',
      presentCount: 0,
      missingCount: missing,
      message: 'no planned keys are present and the revision is unchanged; the transaction did not apply — safe to replan',
    }
  }
  return {
    status: 'unknown',
    presentCount: present,
    missingCount: missing,
    message: `${present}/${applicable} planned effects present at revision ${currentRevision}; outcome is uncertain — inspect freshly before any retry`,
  }
}
