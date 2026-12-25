/**
 * D2 (`lowpoly-modler-5pss.6.2`): pure, read-only runtime bake planner for
 * named sequences, constraints, rigs, camera poses and retimed animation events.
 *
 * The planner consumes a pinned {@link ProjectDocument} and a D1
 * {@link CinematicTargetProfile} and emits a deterministic, JSON-portable
 * sidecar plan (`cinematic/runtime-bake.json`) plus measured parity evidence.
 * It never writes files, never invokes a GLB serializer and never mutates the
 * editor document, animate workspace, playhead, selection or undo history.
 * Existing `exportGlb` model / bundled / animation-library paths (rigid and
 * skin-v1 skeletal, including mesh-free skin-declared libraries) are preserved
 * verbatim; this module only plans additional runtime data.
 *
 * Shared evaluation order (1.17 wiring, document collections v45):
 * nested instances → base tracks → animation layers → path constraints, then
 * camera shot/rig resolution (`sampleShotCameraRig`). Every sample calls the
 * same native evaluators with document defaults (`documentClipConstraintOptions`
 * / `documentClipCameraOptions`) and no revision-fenced checkpoint state, so a
 * bake is a pure function of (document, request) — no clock, randomness, host
 * or retained damped replay cache.
 *
 * Error-bounded adaptive TRS baking:
 * forced frames (start, end, cut ± one output tick, cut/marker/texture/property
 * discontinuities, nested instance seams, authored keys, terminal hold) seed a
 * shared source-frame schedule. Each bracket is checked at its midpoint and
 * quarter points against the native evaluation using local TRS interpolation
 * (lerp position/scale, shortest-arc slerp) and world-space probe points for
 * parented rigid nodes and skinned vertices. Smooth spans are subdivided until
 * position/angle/scale budgets are met, a hard key limit is reached, or a
 * maximum subdivision depth is hit. Quaternions are sign-continuous per track.
 *
 * Marker events are serialized as ordered half-open sidecar events carrying
 * both source ticks and retimed output ticks, cut/camera ownership and a single
 * explicit terminal hold; {@link replayRuntimeBakeEvents} verifies deterministic
 * exactly-once boundary ownership across forward, repeat and reverse replay.
 */

import type { AnimationClip, TimelineMarker } from '../editor/animationTypes'
import { ANIMATION_FPS } from '../editor/animationTypes'
import {
  resolveClipFps,
  sourceFrameForOutputIndex,
  wrapLoopFrame,
} from '../editor/clipClock'
import {
  composedPosesAt,
  documentClipCameraOptions,
  documentClipConstraintOptions,
  normalizeQuaternion,
  restPoseForNode,
  sampleClipPoseWithConstraints,
  type LocalPose,
  type SampledConstrainedClipPose,
} from '../editor/animationPose'
import { sampleShotCameraRig, type SampledShotRigPose } from '../editor/cameraRigs'
import {
  PathConstraintError,
  orderPathConstraints,
  pathConstraintsForClip,
  preflightPathConstraints,
} from '../editor/pathConstraints'
import { nativeSkinRecords, skinBindFromRecord } from '../editor/partSkin'
import { isSkeletalSharedRig } from '../editor/sharedRig'
import {
  evaluateSkinPointWithMatrices,
  jointWorldMatrices,
  skinMatricesFromJointWorlds,
  skinPaletteFor,
} from '../editor/skinDeformation'
import { canonicalSkeletalJointOrder } from '../export/skeletalExport'
import {
  createParentWorldMatrix,
  createNodeWorldMatrix,
  buildGroupLookup,
} from '../scene/sceneMath'
import * as THREE from 'three'
import type { ProjectDocument, Quaternion, Vec3 } from '../editor/document'
import {
  canonicalCinematicJson,
  CINEMATIC_DELIVERY_PLANNER_VERSION,
  CINEMATIC_EXPORT_CONVENTIONS,
  CINEMATIC_SOURCE_CONVENTIONS,
  CINEMATIC_TIME_ROUNDING_RULE,
  cinematicSourceFingerprint,
  PORTABLE_GLB_PROFILE,
  type CinematicFeatureId,
  type CinematicFeatureResult,
  type CinematicFrameRate,
  type CinematicResolvedEvent,
  type CinematicTargetProfile,
  type CinematicTimePoint,
} from './cinematicDeliveryManifest'
import { sha256HexSync } from './familyDelivery'
import { createRuntimeNameAllocator } from './runtimeNames'
import {
  allocateDocumentClipRuntimeNames,
  evaluateSharedRigClipEligibilities,
  sharedRigControlPath,
} from './sharedRigExport'
import { validateClipCameraCuts } from './shotResolution'

export const RUNTIME_SEQUENCE_BAKE_SCHEMA_VERSION = 1
export const RUNTIME_SEQUENCE_BAKE_PLANNER_VERSION = 'runtime-sequence-bake@1'
export const RUNTIME_BAKE_SIDECAR_KIND = 'runtime-sequence-bake-sidecar'
export const RUNTIME_BAKE_SIDECAR_DESTINATION = 'cinematic/runtime-bake.json'

/** Start with 0.1° angular budget from the delivery probe protocol (delivery.md). */
export interface RuntimeBakeErrorBounds {
  /** Metres: world-space probe / local position error budget. */
  readonly position?: number
  /** Degrees: shortest-arc quaternion error budget. */
  readonly angleDegrees?: number
  /** Absolute local scale-component error budget (dimensionless). */
  readonly scale?: number
  /** Hard cap on emitted keys per node/camera track. */
  readonly maxKeysPerTrack?: number
  /** Guard on recursive smooth-span subdivision depth. */
  readonly maxSubdivisionDepth?: number
}

export interface ResolvedRuntimeBakeErrorBounds {
  readonly position: number
  readonly angleDegrees: number
  readonly scale: number
  readonly maxKeysPerTrack: number
  readonly maxSubdivisionDepth: number
}

export const DEFAULT_RUNTIME_BAKE_ERROR_BOUNDS: ResolvedRuntimeBakeErrorBounds = {
  position: 1e-4,
  angleDegrees: 0.1,
  scale: 1e-4,
  maxKeysPerTrack: 4096,
  maxSubdivisionDepth: 12,
}

export type RuntimeBakePlaybackMode = 'forward' | 'reverse' | 'repeat' | 'terminal-hold'

export interface RuntimeSequenceBakeRequest {
  /** Pinned source document. Never mutated. */
  readonly document: ProjectDocument
  /** Named sequence (clip id wins, else unique name). Omit for library-only bake. */
  readonly sequence?: { readonly clipId?: string; readonly clipName?: string }
  /** Additional named TRS clips to bake (stored clip ids, e.g. animation library). */
  readonly libraryClipIds?: readonly string[]
  /** D1 profile; supplies default output rate, capability table and header. */
  readonly profile?: CinematicTargetProfile
  /** Retimed output frame rate (default from profile, else 24/1). */
  readonly outputFrameRate?: CinematicFrameRate
  readonly errorBounds?: RuntimeBakeErrorBounds
  /** Playback verification modes (default forward, reverse, repeat, terminal-hold). */
  readonly modes?: readonly RuntimeBakePlaybackMode[]
  /** Repeat count for `repeat` verification (default 2). */
  readonly repeatCount?: number
  /** Terminal hold length in output frames (default 1). */
  readonly terminalHoldFrames?: number
  /** Required features whose unsupported status must block the bake (D1 parity). */
  readonly requiredFeatures?: readonly CinematicFeatureId[]
  /** Pin: mismatch with the computed source fingerprint blocks. */
  readonly sourceFingerprint?: string
  readonly adapterVersion?: string
  readonly exporterVersion?: string
}

export type RuntimeBakeKeyReason =
  | 'start'
  | 'end'
  | 'cut'
  | 'discontinuity'
  | 'marker'
  | 'instance-boundary'
  | 'authored-key'
  | 'adaptive'
  | 'terminal-hold'

export interface RuntimeBakeTrsKey {
  /** Source tick on the clip's authored rate (fractional when retimed). */
  readonly sourceFrame: number
  /** Output tick at the plan's output frame rate (nearest integer, D1 rule). */
  readonly outputFrame: number
  readonly sourceSeconds: number
  readonly outputSeconds: number
  readonly position: Vec3
  /** Normalised XYZW quaternion, sign-continuous with the preceding key. */
  readonly rotation: Quaternion
  readonly scale: Vec3
  readonly reason: RuntimeBakeKeyReason
}

export interface RuntimeBakeTrsTrack {
  readonly sourceId: string
  readonly runtimeName: string
  readonly exportPath: string
  readonly keys: readonly RuntimeBakeTrsKey[]
  readonly quaternionSignCorrections: number
  readonly maxPositionError: number
  readonly maxAngleDegrees: number
  readonly maxScaleError: number
  readonly budgetMet: boolean
}

export interface RuntimeBakeClip {
  readonly clipId: string
  readonly name: string
  readonly runtimeName: string
  readonly loop: boolean
  readonly sourceFrameRate: number
  readonly outputFrameRate: CinematicFrameRate
  readonly sourceEndFrame: number
  readonly duration: CinematicTimePoint
  /** Shared adaptive schedule; node tracks and camera lanes key on these frames. */
  readonly sampleFrames: readonly number[]
  readonly forcedFrames: readonly number[]
  readonly tracks: readonly RuntimeBakeTrsTrack[]
  /** World-space camera TRS lanes per cut span (D3 owns GLB camera emission). */
  readonly cameraTracks: readonly RuntimeBakeTrsTrack[]
  readonly lensKeys: readonly RuntimeBakeLensKey[]
  readonly measurement: RuntimeBakeClipMeasurement
}

export interface RuntimeBakeLensKey {
  readonly sourceFrame: number
  readonly outputFrame: number
  readonly cameraId: string
  readonly cutId: string
  readonly projection: 'perspective' | 'orthographic'
  readonly fovDegrees: number | null
  readonly orthoHeight: number | null
  readonly shift: { readonly x: number; readonly y: number }
}

export interface RuntimeBakeClipMeasurement {
  readonly sampleCount: number
  readonly forcedSampleCount: number
  readonly keyCountPerTrack: number
  readonly maxPositionErrorMeters: number
  readonly maxAngleDegrees: number
  readonly maxScaleError: number
  readonly maxAimErrorDegrees: number
  readonly worstNodeId: string | null
  readonly worstChannel: 'position' | 'angle' | 'scale' | 'aim' | null
  readonly budgetMet: boolean
  readonly keyLimitMet: boolean
}

export interface RuntimeBakeSidecarEvent extends CinematicResolvedEvent {
  /** Retimed output ticks: half-open ownership span [outputFrame, spanEndOutputFrameExclusive). */
  readonly outputFrame: number
  readonly outputSeconds: number
  readonly spanEndOutputFrameExclusive: number
  /** Span in source ticks (inherited from D1 `CinematicResolvedEvent`). */
  readonly spanEndSourceFrameExclusive: number
  /** Cut/camera owning this event's source tick. */
  readonly cutId: string
  readonly cameraId: string
  readonly cutFrame: number
  readonly cutStartOutputFrame: number
  readonly cutEndOutputFrameExclusive: number
  /** Deterministic order among events sharing an output boundary (0-based). */
  readonly boundaryOrder: number
  readonly boundarySize: number
  /** Exactly one terminal event at `endFrame` owns the single terminal hold. */
  readonly terminalHoldOwner: boolean
}

export interface RuntimeBakeCutSpan {
  readonly cutId: string
  readonly clipId: string
  readonly cameraId: string
  readonly rigId: string | null
  readonly shotId: string | null
  readonly sourceFrame: number
  readonly spanEndSourceFrameExclusive: number
  readonly time: CinematicTimePoint
  readonly outputFrame: number
  readonly spanEndOutputFrameExclusive: number
  readonly terminalHold: boolean
  readonly ownedEventIds: readonly string[]
}

export interface RuntimeBakePlaybackVerification {
  readonly clipId: string
  readonly outputFrameRate: CinematicFrameRate
  readonly mode: RuntimeBakePlaybackMode
  readonly repeatCount: number
  readonly terminalHoldFrames: number
  readonly sampledFrames: number
  readonly sourceFrames: readonly number[]
  readonly maxPositionErrorMeters: number
  readonly maxAngleDegrees: number
  readonly maxScaleError: number
  readonly maxAimErrorDegrees: number
  readonly pass: boolean
}

export interface RuntimeBakeParityReport {
  readonly applicable: boolean
  readonly reason?: string
  readonly sampleFrames: readonly number[]
  readonly probeCount: number
  readonly maxPositionErrorMeters: number
  readonly maxAngleDegrees: number
  readonly maxScaleError: number
  readonly pass: boolean
}

export interface RuntimeBakeFeatureSupport {
  readonly feature: string
  readonly status: CinematicFeatureResult
  readonly required: boolean
  readonly sourceIds: readonly string[]
  readonly reason: string
  readonly reconstruction: string
}

export interface RuntimeBakeIssue {
  readonly code: string
  readonly severity: 'error' | 'warning'
  readonly message: string
  readonly clipId?: string
  readonly nodeId?: string
  readonly constraintId?: string
  readonly cameraId?: string
  readonly eventId?: string
}

export interface RuntimeBakeNodeBinding {
  readonly sourceId: string
  readonly sourceKind: 'part' | 'group'
  readonly name: string
  readonly runtimeName: string
  readonly parentSourceId: string | null
  readonly exportPath: string
}

export interface RuntimeBakePlan {
  readonly schemaVersion: typeof RUNTIME_SEQUENCE_BAKE_SCHEMA_VERSION
  readonly kind: 'runtime-sequence-bake-plan'
  readonly plannerVersion: string
  readonly status: 'ready' | 'ready-with-losses' | 'blocked'
  readonly ok: boolean
  readonly readyToWrite: boolean
  readonly header: {
    readonly adapterVersion: string
    readonly exporterVersion: string
    readonly profileId: string
    readonly profileVersion: number
    readonly profileEvidenceStatus: CinematicTargetProfile['evidenceStatus']
    readonly source: {
      readonly documentId: string
      readonly documentName: string
      readonly documentVersion: number
      readonly fingerprint: string
      readonly pinnedFingerprint: string | null
      readonly fingerprintMatches: boolean | null
    }
    readonly conventions: {
      readonly source: typeof CINEMATIC_SOURCE_CONVENTIONS
      readonly export: typeof CINEMATIC_EXPORT_CONVENTIONS
      readonly timeRoundingRule: string
      readonly sourceFrameRate: CinematicFrameRate
      readonly outputFrameRate: CinematicFrameRate
      readonly eventOwnership: string
    }
    readonly errorBounds: ResolvedRuntimeBakeErrorBounds
    readonly terminalHoldFrames: number
  }
  readonly sequence: {
    readonly clipId: string
    readonly clipName: string
    readonly runtimeName: string
    readonly endFrame: number
    readonly loop: boolean
    readonly duration: CinematicTimePoint
  } | null
  readonly assets: {
    readonly nodes: readonly RuntimeBakeNodeBinding[]
    readonly cameras: readonly { readonly sourceId: string; readonly name: string; readonly projection: 'perspective' | 'orthographic' }[]
    readonly skinPartIds: readonly string[]
    readonly sharedRig: { readonly exportNamespace: string; readonly profile: string; readonly rootGroupId: string } | null
    readonly libraryEligibility: readonly { readonly clipId: string; readonly eligible: boolean; readonly reason: string | null }[]
  }
  readonly clips: readonly RuntimeBakeClip[]
  /** Ordered half-open retimed marker sidecar events for the resolved sequence. */
  readonly events: readonly RuntimeBakeSidecarEvent[]
  /** Ordered half-open cut spans with camera/rig provenance and event ownership. */
  readonly cuts: readonly RuntimeBakeCutSpan[]
  readonly features: readonly RuntimeBakeFeatureSupport[]
  readonly playback: readonly RuntimeBakePlaybackVerification[]
  readonly parity: {
    readonly parentedRigid: RuntimeBakeParityReport
    readonly skinned: RuntimeBakeParityReport
  }
  readonly sidecarDestination: string
  readonly issues: readonly RuntimeBakeIssue[]
  readonly evidence: {
    readonly planner: string
    readonly sourceFingerprint: string
    readonly planFingerprint: string
    readonly playbackVerified: false
    readonly notes: readonly string[]
  }
  readonly legacy: {
    readonly legacyExportsUnchanged: true
    readonly paths: readonly string[]
    readonly note: string
  }
}

/** Portable sidecar JSON data written to `cinematic/runtime-bake.json` by an integration. */
export interface RuntimeBakeSidecarData {
  readonly schemaVersion: typeof RUNTIME_SEQUENCE_BAKE_SCHEMA_VERSION
  readonly kind: typeof RUNTIME_BAKE_SIDECAR_KIND
  readonly destination: string
  readonly header: RuntimeBakePlan['header']
  readonly sequence: RuntimeBakePlan['sequence']
  readonly clips: RuntimeBakePlan['clips']
  readonly events: RuntimeBakePlan['events']
  readonly cuts: RuntimeBakePlan['cuts']
  readonly features: RuntimeBakePlan['features']
  readonly parity: RuntimeBakePlan['parity']
  readonly evidence: {
    readonly sourceFingerprint: string
    readonly planFingerprint: string
    readonly playbackVerified: false
  }
}

export class RuntimeBakeBlockedError extends Error {
  readonly issues: readonly RuntimeBakeIssue[]
  constructor(plan: RuntimeBakePlan) {
    const first = plan.issues.find((i) => i.severity === 'error')?.message
    super(`Runtime sequence bake blocked before writes: ${first ?? 'plan errors'}`)
    this.name = 'RuntimeBakeBlockedError'
    this.issues = plan.issues
  }
}

/** Gate before any downstream write: throws when the bake plan is blocked. */
export function assertRuntimeBakeReady(plan: RuntimeBakePlan): void {
  if (!plan.ok) throw new RuntimeBakeBlockedError(plan)
}

/** Extract the portable sidecar payload (plain JSON, no writer side effects). */
export function toRuntimeBakeSidecar(plan: RuntimeBakePlan): RuntimeBakeSidecarData {
  return {
    schemaVersion: plan.schemaVersion,
    kind: RUNTIME_BAKE_SIDECAR_KIND,
    destination: plan.sidecarDestination,
    header: plan.header,
    sequence: plan.sequence,
    clips: plan.clips,
    events: plan.events,
    cuts: plan.cuts,
    features: plan.features,
    parity: plan.parity,
    evidence: {
      sourceFingerprint: plan.evidence.sourceFingerprint,
      planFingerprint: plan.evidence.planFingerprint,
      playbackVerified: false,
    },
  }
}

// ---------------------------------------------------------------------------
// Deterministic math helpers
// ---------------------------------------------------------------------------

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const IDENTITY_QUAT: Quaternion = { x: 0, y: 0, z: 0, w: 1 }
const UNIT_SCALE: Vec3 = { x: 1, y: 1, z: 1 }
const PROBE_EPSILON = 1e-9
/** Sub-tick epsilon bracketing intended step discontinuities (≈40µs at 24 fps). */
const STEP_EPSILON = 1e-6
const MAX_TRACK_NODES = 512
const MAX_PROBE_VERTICES_PER_PART = 4
const MAX_SKINNED_PROBE_VERTICES = 24

function round6(n: number): number {
  const v = Math.round(n * 1e6) / 1e6
  return Object.is(v, -0) ? 0 : v
}

function cloneVec3(v: Vec3): Vec3 {
  return { x: v.x, y: v.y, z: v.z }
}

function vecDistance(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

function quatDot(a: Quaternion, b: Quaternion): number {
  return a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w
}

/** Shortest-arc angular difference in degrees (sign-agnostic). */
function quatAngleDegrees(a: Quaternion, b: Quaternion): number {
  const cosine = Math.min(1, Math.abs(quatDot(normalizeQuaternion(a), normalizeQuaternion(b))))
  return (2 * Math.acos(cosine) * 180) / Math.PI
}

/** Sign-continuous quaternion toward `next` relative to `previous`. */
function continuousQuaternion(previous: Quaternion, next: Quaternion): Quaternion {
  const normalized = normalizeQuaternion(next)
  return quatDot(previous, normalized) < 0
    ? normalizeQuaternion({ x: -normalized.x, y: -normalized.y, z: -normalized.z, w: -normalized.w })
    : normalized
}

function slerpShortest(a: Quaternion, b: Quaternion, t: number): Quaternion {
  const target = quatDot(a, b) < 0 ? { x: -b.x, y: -b.y, z: -b.z, w: -b.w } : b
  const cos = Math.min(1, Math.max(-1, quatDot(a, target)))
  if (cos > 0.9995) {
    return normalizeQuaternion({
      x: a.x + (target.x - a.x) * t,
      y: a.y + (target.y - a.y) * t,
      z: a.z + (target.z - a.z) * t,
      w: a.w + (target.w - a.w) * t,
    })
  }
  const theta = Math.acos(cos)
  const sin = Math.sin(theta)
  const wa = Math.sin((1 - t) * theta) / sin
  const wb = Math.sin(t * theta) / sin
  return normalizeQuaternion({
    x: a.x * wa + target.x * wb,
    y: a.y * wa + target.y * wb,
    z: a.z * wa + target.z * wb,
    w: a.w * wa + target.w * wb,
  })
}

function lerpVec(a: Vec3, b: Vec3, t: number): Vec3 {
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    z: a.z + (b.z - a.z) * t,
  }
}

function interpolatePose(a: LocalPose, b: LocalPose, t: number): LocalPose {
  return {
    position: lerpVec(a.position, b.position, t),
    rotation: slerpShortest(a.rotation, b.rotation, t),
    scale: lerpVec(a.scale ?? UNIT_SCALE, b.scale ?? UNIT_SCALE, t),
  }
}

function frameKey(frame: number): string {
  return round6(frame).toFixed(6)
}

/** D1 time rounding rule generalised to the clip's authored source rate. */
function timeForSourceFrame(
  sourceFrame: number,
  sourceRate: number,
  out: CinematicFrameRate,
): CinematicTimePoint & { outputSeconds: number } {
  const outputFrame = Math.round((sourceFrame * out.numerator) / (sourceRate * out.denominator))
  return {
    sourceFrame: round6(sourceFrame),
    sourceSeconds: round6(sourceFrame / sourceRate),
    outputFrame,
    outputSeconds: round6((outputFrame * out.denominator) / out.numerator),
  }
}

function distanceOfMatrices(a: THREE.Matrix4, b: THREE.Matrix4, local: Vec3): number {
  const p = new THREE.Vector3(local.x, local.y, local.z)
  return p.clone().applyMatrix4(a).distanceTo(p.clone().applyMatrix4(b))
}

/**
 * Detect a world linear part that cannot be expressed as TRS (degenerate or
 * sheared columns). Used to diagnose unresolved parent shear by node id.
 */
function parentWorldShear(parentWorld: THREE.Matrix4): string | null {
  const e = parentWorld.elements
  const cols = [
    new THREE.Vector3(e[0]!, e[1]!, e[2]!),
    new THREE.Vector3(e[4]!, e[5]!, e[6]!),
    new THREE.Vector3(e[8]!, e[9]!, e[10]!),
  ]
  const lengths = cols.map((c) => c.length())
  if (lengths.some((l) => !(l > 1e-9) || !Number.isFinite(l))) {
    return 'degenerate parent world matrix'
  }
  const unit = cols.map((c, i) => c.clone().divideScalar(lengths[i]!))
  for (let i = 0; i < 3; i += 1) {
    for (let j = i + 1; j < 3; j += 1) {
      const d = Math.abs(unit[i]!.dot(unit[j]!))
      if (d > 1e-5) return `sheared parent world matrix (column dot ${d.toExponential(2)})`
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Frame evaluation (shared native evaluators, cached per bake)
// ---------------------------------------------------------------------------

interface FrameEvaluation {
  readonly frame: number
  readonly poses: ReadonlyMap<string, LocalPose>
  readonly diagnostics: readonly { readonly code: string; readonly message: string; readonly subjectId: string }[]
  readonly shot: SampledShotRigPose | null
  readonly shotError: string | null
}

interface BakeContext {
  readonly document: ProjectDocument
  readonly clip: AnimationClip
  readonly sourceRate: number
  readonly outRate: CinematicFrameRate
  readonly bounds: ResolvedRuntimeBakeErrorBounds
  readonly groupsById: ReadonlyMap<string, ReturnType<typeof buildGroupLookup> extends ReadonlyMap<string, infer G> ? G : never>
  readonly cameraOptions: ReturnType<typeof documentClipCameraOptions>
  readonly constraintOptions: ReturnType<typeof documentClipConstraintOptions>
  readonly cache: Map<string, FrameEvaluation>
  readonly probeNodes: readonly string[]
  readonly skinRecords: readonly ReturnType<typeof nativeSkinRecords>[number][]
  readonly restPoses: ReadonlyMap<string, LocalPose>
}

function restPoseOf(document: ProjectDocument, nodeId: string, cache: Map<string, LocalPose>): LocalPose {
  const hit = cache.get(nodeId)
  if (hit !== undefined) return hit
  const pose = restPoseForNode(document, nodeId) ?? {
    position: { x: 0, y: 0, z: 0 },
    rotation: { ...IDENTITY_QUAT },
    scale: { ...UNIT_SCALE },
  }
  cache.set(nodeId, {
    position: cloneVec3(pose.position),
    rotation: normalizeQuaternion(pose.rotation),
    scale: cloneVec3(pose.scale ?? UNIT_SCALE),
  })
  return cache.get(nodeId)!
}

/** Convert a coded path-constraint failure into a node-attributed bake issue. */
function constraintBakeIssue(error: unknown, clipId: string): BakeIssueError {
  if (error instanceof PathConstraintError) {
    const code = error.code === 'PARENT_SHEAR' || error.code === 'PARENT_DEGENERATE'
      ? 'parent-shear'
      : error.code === 'CONSTRAINT_CYCLE'
        ? 'constraint-cycle'
        : 'constraint-unresolved'
    return new BakeIssueError(
      code,
      'error',
      `Unresolved path constraint while sampling clip "${clipId}": ${error.message}`,
      { nodeId: error.subjectId, constraintId: error.constraintId },
    )
  }
  return new BakeIssueError(
    'constraint-unresolved',
    'error',
    `Unresolved constraint while sampling clip "${clipId}": ${error instanceof Error ? error.message : String(error)}`,
  )
}

function evaluateFrame(context: BakeContext, frame: number): FrameEvaluation {
  const key = frameKey(frame)
  const cached = context.cache.get(key)
  if (cached !== undefined) return cached
  let constrained: SampledConstrainedClipPose
  try {
    constrained = sampleClipPoseWithConstraints(
      context.document,
      context.clip,
      frame,
      context.constraintOptions,
    )
  } catch (e) {
    throw constraintBakeIssue(e, context.clip.id)
  }
  let shot: SampledShotRigPose | null = null
  let shotError: string | null = null
  if ((context.clip.cameraCuts?.length ?? 0) > 0) {
    try {
      shot = sampleShotCameraRig(
        context.document,
        context.clip,
        frame,
        context.cameraOptions,
      )
    } catch (e) {
      shotError = e instanceof Error ? e.message : String(e)
    }
  }
  const evaluation: FrameEvaluation = {
    frame,
    poses: constrained.poses,
    diagnostics: constrained.diagnostics,
    shot,
    shotError,
  }
  context.cache.set(key, evaluation)
  return evaluation
}

function evaluationAt(
  context: BakeContext,
  evaluations: ReadonlyMap<string, FrameEvaluation>,
  frame: number,
): FrameEvaluation {
  const hit = evaluations.get(frameKey(frame))
  return hit ?? evaluateFrame(context, frame)
}

/** Local baked pose map at any source frame from the shared schedule. */
function bakedPosesAt(
  context: BakeContext,
  schedule: readonly number[],
  evaluations: ReadonlyMap<string, FrameEvaluation>,
  nodeIds: readonly string[],
  frame: number,
): Map<string, LocalPose> {
  const clamped = Math.min(Math.max(frame, schedule[0]!), schedule[schedule.length - 1]!)
  let low = 0
  let high = schedule.length - 1
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2)
    if (schedule[mid]! <= clamped) low = mid
    else high = mid
  }
  const a = evaluationAt(context, evaluations, schedule[low]!)
  const b = evaluationAt(context, evaluations, schedule[high]!)
  const span = schedule[high]! - schedule[low]!
  const t = span === 0 ? 0 : (clamped - schedule[low]!) / span
  const out = new Map<string, LocalPose>()
  for (const nodeId of nodeIds) {
    const pa = a.poses.get(nodeId) ?? restPoseOf(context.document, nodeId, context.restPoses as Map<string, LocalPose>)
    const pb = b.poses.get(nodeId) ?? restPoseOf(context.document, nodeId, context.restPoses as Map<string, LocalPose>)
    out.set(nodeId, interpolatePose(pa, pb, t))
  }
  return out
}

/** Interpolated world camera pose from two shot samples. */
function interpolatedCameraPose(
  a: SampledShotRigPose['pose'],
  b: SampledShotRigPose['pose'],
  t: number,
): { eye: Vec3; rotation: Quaternion; target: Vec3 } {
  const eye = lerpVec(a.eye, b.eye, t)
  const rotation = slerpShortest(a.rotation, b.rotation, t)
  const target = lerpVec(a.target, b.target, t)
  return { eye, rotation, target }
}

function aimDirectionDegrees(
  eye: Vec3,
  target: Vec3,
  otherEye: Vec3,
  otherTarget: Vec3,
): number {
  const a = new THREE.Vector3(target.x - eye.x, target.y - eye.y, target.z - eye.z)
  const b = new THREE.Vector3(otherTarget.x - otherEye.x, otherTarget.y - otherEye.y, otherTarget.z - otherEye.z)
  if (a.lengthSq() < 1e-18 || b.lengthSq() < 1e-18) return 0
  a.normalize()
  b.normalize()
  return (Math.acos(Math.min(1, Math.max(-1, a.dot(b)))) * 180) / Math.PI
}

interface FrameError {
  readonly position: number
  readonly angleDegrees: number
  readonly scale: number
  readonly aimDegrees: number
  readonly worstNodeId: string | null
  readonly worstChannel: 'position' | 'angle' | 'scale' | 'aim' | null
}

function measureFrameError(
  context: BakeContext,
  schedule: readonly number[],
  evaluations: ReadonlyMap<string, FrameEvaluation>,
  nodeIds: readonly string[],
  frame: number,
): FrameError {
  const native = evaluateFrame(context, frame)
  const baked = bakedPosesAt(context, schedule, evaluations, nodeIds, frame)
  let position = 0
  let angleDegrees = 0
  let scale = 0
  let aimDegrees = 0
  let worstNodeId: string | null = null
  let worstChannel: FrameError['worstChannel'] = null
  let worstRatio = 0
  const consider = (value: number, budget: number, channel: Exclude<FrameError['worstChannel'], null>, nodeId: string) => {
    const ratio = value / budget
    if (ratio > worstRatio) {
      worstRatio = ratio
      worstNodeId = nodeId
      worstChannel = channel
    }
  }

  for (const nodeId of nodeIds) {
    const n = native.poses.get(nodeId) ?? restPoseOf(context.document, nodeId, context.restPoses as Map<string, LocalPose>)
    const b = baked.get(nodeId)!
    const posErr = vecDistance(n.position, b.position)
    const angErr = quatAngleDegrees(n.rotation, b.rotation)
    const bs = b.scale ?? UNIT_SCALE
    const ns = n.scale ?? UNIT_SCALE
    const scaleErr = Math.max(
      Math.abs(ns.x - bs.x),
      Math.abs(ns.y - bs.y),
      Math.abs(ns.z - bs.z),
    )
    position = Math.max(position, posErr)
    angleDegrees = Math.max(angleDegrees, angErr)
    scale = Math.max(scale, scaleErr)
    consider(posErr, context.bounds.position, 'position', nodeId)
    consider(angErr, context.bounds.angleDegrees, 'angle', nodeId)
    consider(scaleErr, context.bounds.scale, 'scale', nodeId)
  }

  // Parented rigid world-space probe: amplifies parent rotation/scale error.
  let probeCount = 0
  for (const nodeId of context.probeNodes) {
    const node = context.document.parts.find((p) => p.id === nodeId)
    if (node === undefined) continue
    const nativeWorld = createNodeWorldMatrix(node, context.document, native.poses, context.groupsById)
    const bakedWorld = createNodeWorldMatrix(node, context.document, baked, context.groupsById)
    for (const vertex of node.mesh.vertices.slice(0, MAX_PROBE_VERTICES_PER_PART)) {
      const err = distanceOfMatrices(nativeWorld, bakedWorld, vertex.position)
      position = Math.max(position, err)
      consider(err, context.bounds.position, 'position', nodeId)
      probeCount += 1
    }
  }

  // Native skin-v1 vertex deformation parity (S2/S5 analytic evaluator).
  let skinVerticesMeasured = 0
  for (const record of context.skinRecords) {
    if (skinVerticesMeasured >= MAX_SKINNED_PROBE_VERTICES) break
    const bindResult = skinBindFromRecord(context.document, record)
    if (!bindResult.ok) continue
    const bind = bindResult.bind
    const nativeMatrices = skinMatricesFromJointWorlds(bind, jointWorldMatrices(bind, context.document, native.poses))
    const bakedMatrices = skinMatricesFromJointWorlds(bind, jointWorldMatrices(bind, context.document, baked))
    const part = context.document.parts.find((p) => p.id === record.partId)
    for (const [vertexId, row] of bind.rowsByVertexId) {
      if (skinVerticesMeasured >= MAX_SKINNED_PROBE_VERTICES) break
      const vertex = part?.mesh.vertices.find((v) => v.id === vertexId)
      if (vertex === undefined) continue
      const nativePoint = evaluateSkinPointWithMatrices(row, vertex.position, nativeMatrices)
      const bakedPoint = evaluateSkinPointWithMatrices(row, vertex.position, bakedMatrices)
      const err = vecDistance(nativePoint, bakedPoint)
      position = Math.max(position, err)
      consider(err, context.bounds.position, 'position', record.partId)
      skinVerticesMeasured += 1
      probeCount += 1
    }
  }

  // Resolved shot camera pose + aim parity across cut spans.
  if (native.shot !== null && schedule.length >= 2) {
    const scheduleFrames = schedule
    const lookup = (at: number): FrameEvaluation | undefined => {
      const hit = evaluations.get(frameKey(at))
      if (hit !== undefined) return hit
      const found = scheduleFrames.findIndex((f) => f > at)
      const low = Math.max(0, Math.min(scheduleFrames.length - 2, found < 0 ? scheduleFrames.length - 2 : found - 1))
      const a = scheduleFrames[low]!
      const b = scheduleFrames[low + 1]!
      const t = b === a ? 0 : (at - a) / (b - a)
      const ea = evaluationAt(context, evaluations, a)
      const eb = evaluationAt(context, evaluations, b)
      if (ea.shot === null || eb.shot === null) return undefined
      const interp = interpolatedCameraPose(ea.shot.pose, eb.shot.pose, t)
      return {
        frame: at,
        poses: new Map(),
        diagnostics: [],
        shotError: null,
        shot: {
          ...ea.shot,
          pose: {
            ...ea.shot.pose,
            eye: interp.eye,
            rotation: interp.rotation,
            target: interp.target,
          },
        },
      }
    }
    const clampedFrame = Math.min(Math.max(frame, schedule[0]!), schedule[schedule.length - 1]!)
    const bakedShot = lookup(clampedFrame)
    if (bakedShot?.shot !== null && bakedShot?.shot !== undefined) {
      const eyeErr = vecDistance(native.shot.pose.eye, bakedShot.shot.pose.eye)
      const rotErr = quatAngleDegrees(native.shot.pose.rotation, bakedShot.shot.pose.rotation)
      const aimErr = aimDirectionDegrees(
        native.shot.pose.eye,
        native.shot.pose.target,
        bakedShot.shot.pose.eye,
        bakedShot.shot.pose.target,
      )
      position = Math.max(position, eyeErr)
      angleDegrees = Math.max(angleDegrees, rotErr)
      aimDegrees = Math.max(aimDegrees, aimErr)
      consider(eyeErr, context.bounds.position, 'position', native.shot.cameraId ?? 'camera')
      consider(rotErr, context.bounds.angleDegrees, 'angle', native.shot.cameraId ?? 'camera')
      consider(aimErr, context.bounds.angleDegrees, 'aim', native.shot.cameraId ?? 'camera')
    }
  }

  return {
    position: round6(position),
    angleDegrees: round6(angleDegrees),
    scale: round6(scale),
    aimDegrees: round6(aimDegrees),
    worstNodeId,
    worstChannel,
  }
}

// ---------------------------------------------------------------------------
// Forced discontinuity frames and adaptive schedule
// ---------------------------------------------------------------------------

function collectForcedFrames(
  context: BakeContext,
  forcedReasons: Map<string, RuntimeBakeKeyReason>,
): string[] {
  const { clip, document, outRate, sourceRate } = context
  const tickStep = sourceRate / (outRate.numerator / outRate.denominator)
  const add = (frame: number, reason: RuntimeBakeKeyReason) => {
    if (!Number.isFinite(frame)) return
    const clamped = round6(Math.min(Math.max(frame, 0), clip.endFrame))
    const key = frameKey(clamped)
    const existing = forcedReasons.get(key)
    if (existing === undefined || reason !== 'adaptive') forcedReasons.set(key, reason)
  }
  add(0, 'start')
  add(clip.endFrame, 'end')
  // Output-aligned grid (covering 24 and 60 fps) so every retimed output tick
  // is itself a baked key; smooth brackets between ticks are then adaptively
  // subdivided against the error budgets.
  const gridStep = round6(sourceRate / Math.max(60, outRate.numerator / outRate.denominator))
  for (let k = 0; ; k += 1) {
    const f = round6(k * gridStep)
    if (f > clip.endFrame) break
    add(f, 'adaptive')
  }

  const markDiscontinuity = (frame: number, reason: RuntimeBakeKeyReason) => {
    add(frame, reason)
    add(frame - STEP_EPSILON, reason)
    add(frame - tickStep, reason)
    add(frame - tickStep / 2, reason)
    add(frame + tickStep / 2, reason)
  }

  for (const cut of clip.cameraCuts ?? []) markDiscontinuity(cut.frame, 'cut')
  for (const marker of clip.markers ?? []) markDiscontinuity(marker.frame, 'marker')
  for (const key of clip.textureKeys ?? []) markDiscontinuity(key.frame, 'discontinuity')
  for (const track of clip.tracks) {
    for (const key of track.keys) add(key.frame, 'authored-key')
  }
  for (const layer of clip.layers ?? []) {
    for (const track of layer.tracks ?? []) {
      for (const key of track.keys) add(key.frame, 'authored-key')
    }
    for (const lane of layer.propertyTracks ?? []) {
      for (const key of lane.keys) {
        if (key.easing === 'hold') markDiscontinuity(key.frame, 'discontinuity')
        else add(key.frame, 'discontinuity')
      }
    }
  }
  for (const lane of clip.propertyTracks ?? []) {
    for (const key of lane.keys) {
      if (typeof key.value === 'string' || typeof key.value === 'boolean') {
        markDiscontinuity(key.frame, 'discontinuity')
      } else {
        add(key.frame, 'authored-key')
      }
    }
  }
  for (const track of clip.cameraTracks ?? []) {
    for (const key of track.keys) {
      add(key.frame, 'authored-key')
      if (key.hold !== undefined && key.hold > 0) {
        markDiscontinuity(key.frame + key.hold, 'discontinuity')
      }
    }
  }
  for (const instance of clip.instances ?? []) {
    const source = document.clips.find((c) => c.id === instance.sourceClipId)
    const trimIn = instance.trimInFrame ?? 0
    const trimOut = instance.trimOutFrame ?? source?.endFrame ?? clip.endFrame
    const span = Math.max(0, trimOut - trimIn)
    const repeats = instance.repeatCount ?? 1
    add(instance.startFrame, 'instance-boundary')
    markDiscontinuity(instance.startFrame, 'instance-boundary')
    if (span > 0) {
      for (let r = 0; r <= repeats; r += 1) {
        markDiscontinuity(instance.startFrame + r * span, 'instance-boundary')
      }
    }
  }
  for (const constraint of pathConstraintsForClip(document.pathConstraints ?? [], clip.id)) {
    if (constraint.pathStartFrame !== undefined) markDiscontinuity(constraint.pathStartFrame, 'discontinuity')
    if (constraint.pathEndFrame !== undefined) markDiscontinuity(constraint.pathEndFrame, 'discontinuity')
  }
  return [...forcedReasons.keys()].sort((a, b) => Number(a) - Number(b))
}

interface AdaptiveScheduleResult {
  readonly schedule: number[]
  readonly evaluations: Map<string, FrameEvaluation>
  readonly measurement: RuntimeBakeClipMeasurement
  readonly stepEnds: ReadonlySet<number>
}

function buildAdaptiveSchedule(context: BakeContext, forcedReasons: Map<string, RuntimeBakeKeyReason>): AdaptiveScheduleResult {
  const forcedFrames = collectForcedFrames(context, forcedReasons)
  const stepReasons = new Set<RuntimeBakeKeyReason>(['cut', 'discontinuity', 'instance-boundary'])
  const stepEnds = new Set(
    [...forcedReasons.entries()]
      .filter(([, reason]) => stepReasons.has(reason))
      .map(([frame]) => Number(frame)),
  )
  const isStepBracket = (a: number, b: number): boolean =>
    stepEnds.has(round6(b)) && a >= b - STEP_EPSILON * 2
  if (forcedFrames.length > context.bounds.maxKeysPerTrack) {
    throw new BakeIssueError(
      'key-budget-exceeded',
      'error',
      `Forced discontinuity frames (${forcedFrames.length}) exceed maxKeysPerTrack (${context.bounds.maxKeysPerTrack})`,
      { nodeId: context.probeNodes[0] },
    )
  }
  const schedule = new Set<number>(forcedFrames.map(Number))
  const evaluations = context.cache
  let maxPositionErrorMeters = 0
  let maxAngleDegrees = 0
  let maxScaleError = 0
  let maxAimErrorDegrees = 0
  let worstNodeId: string | null = null
  let worstChannel: RuntimeBakeClipMeasurement['worstChannel'] = null
  let worstRatio = 0
  let budgetMet = true

  const record = (err: FrameError) => {
    maxPositionErrorMeters = Math.max(maxPositionErrorMeters, err.position)
    maxAngleDegrees = Math.max(maxAngleDegrees, err.angleDegrees)
    maxScaleError = Math.max(maxScaleError, err.scale)
    maxAimErrorDegrees = Math.max(maxAimErrorDegrees, err.aimDegrees)
    const ratios: [number, Exclude<FrameError['worstChannel'], null>][] = [
      [err.position / context.bounds.position, 'position'],
      [err.angleDegrees / context.bounds.angleDegrees, 'angle'],
      [err.scale / context.bounds.scale, 'scale'],
      [err.aimDegrees / context.bounds.angleDegrees, 'aim'],
    ]
    for (const [ratio, channel] of ratios) {
      if (ratio > worstRatio) {
        worstRatio = ratio
        worstNodeId = err.worstNodeId
        worstChannel = channel
      }
    }
  }

  const sortedSchedule = () => [...schedule].sort((a, b) => a - b)
  const nodeIds = context.probeNodes

  const refine = (a: number, b: number, depth: number): void => {
    // Intentional step between pre-discontinuity and post-discontinuity keys:
    // emit both boundary keys without trying to interpolate across the jump.
    if (isStepBracket(a, b)) {
      evaluationAt(context, evaluations, a)
      evaluationAt(context, evaluations, b)
      return
    }
    const current = sortedSchedule()
    // 6-decimal grid keeps every sampled frame an exact short decimal rational
    // for the nested-clip evaluator (≤ 1e12 denominator).
    const mid = round6((a + b) / 2)
    if (!(mid > a && mid < b)) {
      // No representable frame remains between two adjacent grid points.
      evaluationAt(context, evaluations, a)
      evaluationAt(context, evaluations, b)
      return
    }
    const probes = depth === 0
      ? [round6(a + (b - a) * 0.25), mid, round6(a + (b - a) * 0.75)]
      : [mid]
    let worst: FrameError | null = null
    for (const probe of probes) {
      const err = measureFrameError(context, current, evaluations, nodeIds, probe)
      if (worst === null || Math.max(
        err.position / context.bounds.position,
        err.angleDegrees / context.bounds.angleDegrees,
        err.scale / context.bounds.scale,
        err.aimDegrees / context.bounds.angleDegrees,
      ) > Math.max(
        worst.position / context.bounds.position,
        worst.angleDegrees / context.bounds.angleDegrees,
        worst.scale / context.bounds.scale,
        worst.aimDegrees / context.bounds.angleDegrees,
      )) worst = err
    }
    if (worst === null) return
    const withinBudget =
      worst.position <= context.bounds.position
      && worst.angleDegrees <= context.bounds.angleDegrees
      && worst.scale <= context.bounds.scale
      && worst.aimDegrees <= context.bounds.angleDegrees
    if (withinBudget) {
      record(worst)
      return
    }
    if (depth >= context.bounds.maxSubdivisionDepth || schedule.size >= context.bounds.maxKeysPerTrack) {
      budgetMet = false
      record(worst)
      throw new BakeIssueError(
        'bake-error-budget-unmet',
        'error',
        `Cannot meet TRS error budget on node "${worst.worstNodeId ?? 'unknown'}" (channel ${worst.worstChannel ?? 'unknown'}; `
          + `position ${worst.position} m, angle ${worst.angleDegrees}°, scale ${worst.scale}, aim ${worst.aimDegrees}°) `
          + `within maxKeysPerTrack ${context.bounds.maxKeysPerTrack} and depth ${context.bounds.maxSubdivisionDepth}`,
        { nodeId: worst.worstNodeId ?? undefined },
      )
    }
    schedule.add(mid)
    refine(a, mid, depth + 1)
    refine(mid, b, depth + 1)
  }

  const initial = sortedSchedule()
  for (let i = 0; i + 1 < initial.length; i += 1) {
    refine(initial[i]!, initial[i + 1]!, 0)
    // Schedule grew: neighbouring brackets use the final schedule for interpolation.
  }
  // Final measurement of every emitted bracket midpoint against the final schedule.
  const finalSchedule = sortedSchedule()
  for (let i = 0; i + 1 < finalSchedule.length; i += 1) {
    if (isStepBracket(finalSchedule[i]!, finalSchedule[i + 1]!)) continue
    const mid = round6((finalSchedule[i]! + finalSchedule[i + 1]!) / 2)
    record(measureFrameError(context, finalSchedule, evaluations, nodeIds, mid))
  }
  for (const frame of finalSchedule) {
    evaluations.set(frameKey(frame), evaluateFrame(context, frame))
  }
  return {
    schedule: finalSchedule,
    evaluations,
    stepEnds,
    measurement: {
      sampleCount: finalSchedule.length,
      forcedSampleCount: forcedFrames.length,
      keyCountPerTrack: finalSchedule.length,
      maxPositionErrorMeters: round6(maxPositionErrorMeters),
      maxAngleDegrees: round6(maxAngleDegrees),
      maxScaleError: round6(maxScaleError),
      maxAimErrorDegrees: round6(maxAimErrorDegrees),
      worstNodeId,
      worstChannel,
      budgetMet,
      keyLimitMet: finalSchedule.length <= context.bounds.maxKeysPerTrack,
    },
  }
}

class BakeIssueError extends Error {
  readonly code: string
  readonly severity: 'error' | 'warning'
  readonly nodeId?: string
  readonly constraintId?: string
  constructor(
    code: string,
    severity: 'error' | 'warning',
    message: string,
    extra: { nodeId?: string; constraintId?: string } = {},
  ) {
    super(message)
    this.name = 'BakeIssueError'
    this.code = code
    this.severity = severity
    if (extra.nodeId !== undefined) this.nodeId = extra.nodeId
    if (extra.constraintId !== undefined) this.constraintId = extra.constraintId
  }
}

// ---------------------------------------------------------------------------
// Structural preflight (cycles / shear / mixed profiles / skins)
// ---------------------------------------------------------------------------

function diagnoseGroupCycles(document: ProjectDocument, issues: RuntimeBakeIssue[]): void {
  const groupsById = new Map(document.groups.map((g) => [g.id, g] as const))
  for (const group of document.groups) {
    const seen = new Set<string>([group.id])
    let cursor = group.parentGroupId
    while (cursor !== null) {
      if (seen.has(cursor)) {
        issues.push({
          code: 'group-parent-cycle',
          severity: 'error',
          message: `Group parent cycle involving node "${group.id}" (revisits "${cursor}"); named TRS bake cannot resolve world transforms`,
          nodeId: group.id,
        })
        break
      }
      seen.add(cursor)
      cursor = groupsById.get(cursor)?.parentGroupId ?? null
    }
  }
}

function diagnoseConstraints(document: ProjectDocument, clip: AnimationClip, issues: RuntimeBakeIssue[]): void {
  const constraints = pathConstraintsForClip(document.pathConstraints ?? [], clip.id)
  if (constraints.length === 0) return
  const routes = document.bezierRoutes ?? []
  const routesById = new Map(routes.map((r) => [r.id, r] as const))
  try {
    preflightPathConstraints(constraints, document, routes)
    orderPathConstraints(constraints, document, routesById)
  } catch (e) {
    if (e instanceof PathConstraintError) {
      const cycleSubjects = e.code === 'CONSTRAINT_CYCLE'
        ? [...e.message.matchAll(/"([^"]+)"/g)].map((m) => m[1]!).filter((s) => document.groups.some((g) => g.id === s) || document.parts.some((p) => p.id === s))
        : []
      const nodeId = e.subjectId ?? cycleSubjects[0] ?? constraints[0]?.subjectId
      issues.push({
        code: e.code === 'CONSTRAINT_CYCLE' ? 'constraint-cycle' : 'constraint-unresolved',
        severity: 'error',
        message: `Unresolved path constraint in clip "${clip.id}": ${e.message}`,
        clipId: clip.id,
        nodeId,
        constraintId: e.constraintId,
      })
      return
    }
    issues.push({
      code: 'constraint-unresolved',
      severity: 'error',
      message: `Unresolved path constraint in clip "${clip.id}": ${e instanceof Error ? e.message : String(e)}`,
      clipId: clip.id,
    })
  }
  const groupsById = buildGroupLookup(document)
  let poses: ReadonlyMap<string, LocalPose>
  try {
    poses = sampleClipPoseWithConstraints(document, clip, 0, documentClipConstraintOptions(document, clip)).poses
  } catch (e) {
    if (e instanceof PathConstraintError) {
      issues.push({
        code: e.code === 'PARENT_SHEAR' ? 'parent-shear' : e.code === 'CONSTRAINT_CYCLE' ? 'constraint-cycle' : 'constraint-unresolved',
        severity: 'error',
        message: `Unresolved path constraint in clip "${clip.id}": ${e.message}`,
        clipId: clip.id,
        nodeId: e.subjectId ?? constraints[0]?.subjectId,
        constraintId: e.constraintId,
      })
    } else {
      issues.push({
        code: 'constraint-unresolved',
        severity: 'error',
        message: `Unresolved path constraint in clip "${clip.id}": ${e instanceof Error ? e.message : String(e)}`,
        clipId: clip.id,
      })
    }
    return
  }
  for (const record of constraints) {
    const node = document.groups.find((g) => g.id === record.subjectId)
      ?? document.parts.find((p) => p.id === record.subjectId)
    if (node === undefined) continue
    const parentWorld = createParentWorldMatrix(node, document, poses, groupsById)
    const shear = parentWorldShear(parentWorld)
    if (shear !== null) {
      issues.push({
        code: 'parent-shear',
        severity: 'error',
        message: `Node "${record.subjectId}" (constraint "${record.id}") has an unrepresentable ${shear}; `
          + 'refusing to invent a sheared local TRS pose',
        clipId: clip.id,
        nodeId: record.subjectId,
        constraintId: record.id,
      })
    }
  }
}

function diagnoseSkeletal(document: ProjectDocument, issues: RuntimeBakeIssue[]): void {
  const palette = skinPaletteFor(document)
  if (palette !== null && palette.length > 0) {
    try {
      canonicalSkeletalJointOrder(palette)
    } catch (e) {
      issues.push({
        code: 'joint-parent-cycle',
        severity: 'error',
        message: `Skeletal joint hierarchy error: ${e instanceof Error ? e.message : String(e)}`,
        nodeId: palette[0]?.groupId,
      })
    }
  }
  for (const record of nativeSkinRecords(document)) {
    const result = skinBindFromRecord(document, record)
    if (!result.ok) {
      issues.push({
        code: 'invalid-skin',
        severity: 'error',
        message: `Part "${record.partId}" skin invalid for runtime bake: ${result.errors.map((e) => e.message).join('; ')}`,
        nodeId: record.partId,
      })
    }
  }
}

// ---------------------------------------------------------------------------
// Event + cut serialization (ordered half-open sidecar events)
// ---------------------------------------------------------------------------

function serializeTimeline(
  document: ProjectDocument,
  clip: AnimationClip,
  sourceRate: number,
  outRate: CinematicFrameRate,
  terminalHoldFrames: number,
  issues: RuntimeBakeIssue[],
): { events: RuntimeBakeSidecarEvent[]; cuts: RuntimeBakeCutSpan[] } {
  let cutsValidated: ReturnType<typeof validateClipCameraCuts> = []
  try {
    cutsValidated = validateClipCameraCuts(document, clip)
  } catch (e) {
    issues.push({
      code: 'invalid-camera-cuts',
      severity: 'error',
      message: `Invalid camera cuts in clip "${clip.id}": ${e instanceof Error ? e.message : String(e)}`,
      clipId: clip.id,
    })
  }
  const shotOptions = documentClipCameraOptions(document, clip)
  const cutSamples = cutsValidated.map((cut) => {
    let rigId: string | null = null
    let shotId: string | null = cut.id ?? null
    try {
      const shot = sampleShotCameraRig(document, clip, cut.frame, shotOptions)
      rigId = shot.rigId
      shotId = shot.shotId ?? shotId
    } catch {
      // Cut camera validity is already reported via validateClipCameraCuts.
    }
    const time = timeForSourceFrame(cut.frame, sourceRate, outRate)
    return { cut, rigId, shotId, time }
  })

  const cuts: RuntimeBakeCutSpan[] = cutSamples.map((entry, i) => {
    const nextFrame = i + 1 < cutSamples.length ? cutSamples[i + 1]!.cut.frame : clip.endFrame
    const nextTime = i + 1 < cutSamples.length ? cutSamples[i + 1]!.time : timeForSourceFrame(clip.endFrame, sourceRate, outRate)
    return {
      cutId: `${clip.id}:cut:${entry.cut.frame}`,
      clipId: clip.id,
      cameraId: entry.cut.cameraId,
      rigId: entry.rigId,
      shotId: entry.shotId,
      sourceFrame: entry.cut.frame,
      spanEndSourceFrameExclusive: nextFrame,
      time: entry.time,
      outputFrame: entry.time.outputFrame,
      spanEndOutputFrameExclusive: nextTime.outputFrame,
      terminalHold: false,
      ownedEventIds: [],
    }
  })
  if (cuts.length > 0) {
    const last = cuts[cuts.length - 1]!
    cuts[cuts.length - 1] = {
      ...last,
      terminalHold: true,
      spanEndSourceFrameExclusive: clip.endFrame,
      spanEndOutputFrameExclusive: timeForSourceFrame(clip.endFrame, sourceRate, outRate).outputFrame,
    }
  }

  const durationOutput = timeForSourceFrame(clip.endFrame, sourceRate, outRate).outputFrame
  const markers: TimelineMarker[] = [...(clip.markers ?? [])]
    .sort((a, b) => a.frame - b.frame || byString(a.id, b.id))
  const markerIds = new Set<string>()
  for (const marker of markers) {
    if (markerIds.has(marker.id)) {
      issues.push({
        code: 'duplicate-marker-id',
        severity: 'error',
        message: `Clip "${clip.id}" repeats marker id "${marker.id}"; event ids would collide`,
        clipId: clip.id,
        eventId: `${clip.id}:${marker.id}`,
      })
    }
    markerIds.add(marker.id)
  }

  // D1 time + source ownership spans (identical for 24 fps source clips).
  const d1Events: CinematicResolvedEvent[] = markers.map((marker, i) => ({
    eventId: `${clip.id}:${marker.id}`,
    sourceId: marker.id,
    clipId: clip.id,
    name: marker.name,
    time: timeForSourceFrame(marker.frame, sourceRate, outRate),
    spanEndFrameExclusive: i + 1 < markers.length ? markers[i + 1]!.frame : clip.endFrame,
    terminalHold: marker.frame === clip.endFrame,
  }))

  const sourceFrameById = new Map(d1Events.map((e) => [e.eventId, e.time.sourceFrame] as const))
  const byBoundary = new Map<number, string[]>()
  for (const event of d1Events) {
    const frame = event.time.outputFrame
    byBoundary.set(frame, [...(byBoundary.get(frame) ?? []), event.eventId])
  }
  for (const ids of byBoundary.values()) {
    ids.sort((a, b) => (sourceFrameById.get(a) ?? 0) - (sourceFrameById.get(b) ?? 0) || byString(a, b))
  }
  const boundaries = [...byBoundary.keys()].sort((a, b) => a - b)
  const terminalEvents = d1Events
    .filter((e) => e.terminalHold)
    .sort((a, b) => byString(a.eventId, b.eventId))
  const terminalOwnerId = terminalEvents[0]?.eventId ?? null

  // Half-open output ownership: each event owns [outputFrame, nextDistinctOutputFrame),
  // or [end, end + terminalHoldFrames) for the single terminal hold boundary.
  const nextBoundaryFor = (frame: number): number => {
    const next = boundaries.find((b) => b > frame)
    return next ?? (frame >= durationOutput ? durationOutput + terminalHoldFrames : durationOutput)
  }

  const events: RuntimeBakeSidecarEvent[] = d1Events.map((event, index) => {
    const cutIndex = cuts.reduce((best, c, i) => c.sourceFrame <= markers[index]!.frame ? i : best, 0)
    const cut = cuts[cutIndex]
    const boundary = event.time.outputFrame
    const boundaryIds = byBoundary.get(boundary)!
    const spanEnd = event.terminalHold
      ? durationOutput + terminalHoldFrames
      : nextBoundaryFor(boundary)
    return {
      ...event,
      time: event.time,
      outputFrame: boundary,
      outputSeconds: event.time.outputSeconds,
      spanEndSourceFrameExclusive: event.spanEndFrameExclusive,
      spanEndOutputFrameExclusive: spanEnd,
      cutId: cut?.cutId ?? '',
      cameraId: cut?.cameraId ?? '',
      cutFrame: cut?.sourceFrame ?? 0,
      cutStartOutputFrame: cut?.outputFrame ?? 0,
      cutEndOutputFrameExclusive: cut?.spanEndOutputFrameExclusive ?? durationOutput,
      boundaryOrder: boundaryIds.indexOf(event.eventId),
      boundarySize: boundaryIds.length,
      terminalHoldOwner: event.eventId === terminalOwnerId,
    }
  })

  for (const event of events) {
    const cut = cuts.find((c) => c.cutId === event.cutId)
    if (cut !== undefined) {
      cuts[cuts.indexOf(cut)] = { ...cut, ownedEventIds: [...cut.ownedEventIds, event.eventId].sort(byString) }
    }
  }
  // Deterministic order: output tick, then source tick, then stable eventId.
  events.sort((a, b) => a.outputFrame - b.outputFrame || a.time.sourceFrame - b.time.sourceFrame || byString(a.eventId, b.eventId))
  return { events, cuts }
}

export interface RuntimeBakeEventDispatch {
  readonly iteration: number
  readonly outputTick: number
  readonly eventId: string
  readonly sourceId: string
  readonly name: string
  readonly sourceFrame: number
  readonly cutId: string
  readonly cameraId: string
  readonly terminalHold: boolean
}

export interface RuntimeBakeEventReplay {
  readonly ok: boolean
  readonly dispatches: readonly RuntimeBakeEventDispatch[]
  readonly countsByEventId: Readonly<Record<string, number>>
  readonly duplicates: readonly string[]
  readonly missed: readonly string[]
  /** Half-open event spans partition the loop domain without gaps or overlap. */
  readonly spanPartitionOk: boolean
  /** Every event's boundary belongs to its declared cut span (or terminal hold). */
  readonly cutOwnershipOk: boolean
}

/**
 * Pure sidecar-event replay verifier. For each iteration, ordinary events fire
 * exactly once at their half-open `[outputFrame, spanEnd)` boundary inside
 * `[iteration*duration, (iteration+1)*duration)` and terminal-hold events fire
 * once at the final terminal tick of a play-once replay (never at loop seams).
 */
export function replayRuntimeBakeEvents(
  plan: Pick<RuntimeBakePlan, 'events' | 'sequence'>,
  options: {
    readonly repeat?: number
    readonly reverse?: boolean
    readonly includeTerminalHold?: boolean
  } = {},
): RuntimeBakeEventReplay {
  const repeat = Math.max(1, Math.floor(options.repeat ?? 1))
  const reverse = options.reverse === true
  const includeTerminalHold = options.includeTerminalHold ?? true
  const duration = plan.sequence?.duration.outputFrame ?? 0
  const terminalOutput = plan.sequence?.duration.outputFrame ?? 0
  const allEvents = plan.events
  const ordinary = allEvents.filter((e) => !e.terminalHold)
  const terminal = allEvents.filter((e) => e.terminalHold)
  const dispatches: RuntimeBakeEventDispatch[] = []
  const countsByEventId: Record<string, number> = {}
  const expected: Record<string, number> = {}
  for (const event of ordinary) expected[event.eventId] = repeat
  if (includeTerminalHold && terminal.length > 0) {
    for (const event of terminal) expected[event.eventId] = 1
  }

  const push = (iteration: number, outputTick: number, eventId: string, terminalHold: boolean) => {
    const event = allEvents.find((e) => e.eventId === eventId)!
    dispatches.push({
      iteration,
      outputTick,
      eventId,
      sourceId: event.sourceId,
      name: event.name,
      sourceFrame: event.time.sourceFrame,
      cutId: event.cutId,
      cameraId: event.cameraId,
      terminalHold,
    })
    countsByEventId[eventId] = (countsByEventId[eventId] ?? 0) + 1
  }

  for (let iteration = 0; iteration < repeat; iteration += 1) {
    const base = iteration * duration
    const ticks: number[] = []
    for (let t = 0; t < duration; t += 1) ticks.push(reverse ? duration - 1 - t : t)
    for (const tick of ticks) {
      const absolute = base + tick
      const atBoundary = ordinary
        .filter((e) => e.outputFrame === tick)
        .sort((a, b) => a.boundaryOrder - b.boundaryOrder || byString(a.eventId, b.eventId))
      for (const event of atBoundary) push(iteration, absolute, event.eventId, false)
    }
    if (includeTerminalHold && iteration === repeat - 1) {
      const terminalAtEnd = terminal
        .filter((e) => e.outputFrame === terminalOutput)
        .sort((a, b) => a.boundaryOrder - b.boundaryOrder || byString(a.eventId, b.eventId))
      for (const event of terminalAtEnd) push(iteration, base + terminalOutput, event.eventId, true)
    }
  }
  dispatches.sort((a, b) => a.iteration - b.iteration || a.outputTick - b.outputTick || byString(a.eventId, b.eventId))
  const duplicates = Object.entries(countsByEventId)
    .filter(([id, count]) => count > (expected[id] ?? 0))
    .map(([id]) => id)
    .sort(byString)
  const missed = Object.entries(expected)
    .filter(([id, count]) => (countsByEventId[id] ?? 0) < count)
    .map(([id]) => id)
    .sort(byString)
  let spanPartitionOk = true
  let cursor = 0
  let firstBoundary = true
  const boundaries = [...new Set(ordinary.map((e) => e.outputFrame))].sort((a, b) => a - b)
  for (const boundary of boundaries) {
    const group = ordinary.filter((e) => e.outputFrame === boundary)
    const spanEnd = group[0]?.spanEndOutputFrameExclusive ?? boundary
    // The leading [0, firstBoundary) span is an implicit initial span with no
    // marker owner (a clip need not author a frame-0 marker). Later boundaries
    // must continue the preceding half-open span exactly.
    if (
      (!firstBoundary && boundary !== cursor)
      || spanEnd <= boundary
      || group.some((e) => e.spanEndOutputFrameExclusive !== spanEnd)
    ) {
      spanPartitionOk = false
    }
    cursor = spanEnd
    firstBoundary = false
  }
  if (boundaries.length > 0 && cursor !== duration) spanPartitionOk = false
  const cutOwnershipOk = allEvents.every((e) => e.terminalHold
    ? e.outputFrame === terminalOutput
    : e.cutStartOutputFrame <= e.outputFrame && e.outputFrame < e.cutEndOutputFrameExclusive)
  return {
    ok: duplicates.length === 0 && missed.length === 0 && spanPartitionOk && cutOwnershipOk,
    dispatches,
    countsByEventId,
    duplicates,
    missed,
    spanPartitionOk,
    cutOwnershipOk,
  }
}

// ---------------------------------------------------------------------------
// Baked clip assembly
// ---------------------------------------------------------------------------

function validateClipCameraCutsSafe(
  document: ProjectDocument,
  clip: AnimationClip,
): ReturnType<typeof validateClipCameraCuts> {
  try { return validateClipCameraCuts(document, clip) } catch { return [] }
}

function assembleClip(
  context: BakeContext,
  runtimeName: string,
  forcedReasons: Map<string, RuntimeBakeKeyReason>,
  issues: RuntimeBakeIssue[],
  cuts: readonly RuntimeBakeCutSpan[],
): RuntimeBakeClip {
  const { document, clip, sourceRate, outRate } = context
  const cutIds = cuts.length > 0
    ? cuts.map((entry) => entry.cutId)
    : validateClipCameraCutsSafe(document, clip).map((entry) => `${clip.id}:cut:${entry.frame}`)
  const adaptive = buildAdaptiveSchedule(context, forcedReasons)
  const schedule = adaptive.schedule
  const nodeIds = context.probeNodes
  const nameAllocator = createRuntimeNameAllocator('Node')
  const registered = new Map<string, string>()
  for (const group of document.groups) registered.set(group.id, nameAllocator(group.name))
  for (const part of document.parts) registered.set(part.id, nameAllocator(part.name))
  const rigPathByGroup = new Map<string, string>()
  if (document.sharedRig !== undefined) {
    for (const control of document.sharedRig.controls) {
      try { rigPathByGroup.set(control.groupId, sharedRigControlPath(document.sharedRig, control.groupId)) } catch { /* diagnosed via eligibility */ }
    }
  }
  const groupsById = new Map(document.groups.map((g) => [g.id, g] as const))
  const exportPathFor = (nodeId: string): string => {
    const rig = rigPathByGroup.get(nodeId)
    if (rig !== undefined) return rig
    const chain: string[] = []
    let cursor: string | null = nodeId
    const seen = new Set<string>()
    while (cursor !== null && !seen.has(cursor)) {
      seen.add(cursor)
      chain.unshift(registered.get(cursor) ?? cursor)
      cursor = groupsById.get(cursor)?.parentGroupId ?? null
    }
    return chain.join('/')
  }

  const tracks: RuntimeBakeTrsTrack[] = []
  for (const nodeId of nodeIds) {
    let previous: Quaternion | null = null
    let corrections = 0
    let maxPositionError = 0
    let maxAngleDegrees = 0
    let maxScaleError = 0
    let budgetMet = true
    const keys: RuntimeBakeTrsKey[] = schedule.map((frame, index) => {
      const evaluation = adaptive.evaluations.get(frameKey(frame))!
      const pose = evaluation.poses.get(nodeId)
        ?? restPoseOf(document, nodeId, context.restPoses as Map<string, LocalPose>)
      const rotation = previous === null
        ? normalizeQuaternion(pose.rotation)
        : continuousQuaternion(previous, pose.rotation)
      if (previous !== null && quatDot(previous, rotation) < 0) corrections += 1
      previous = rotation
      const time = timeForSourceFrame(frame, sourceRate, outRate)
      const reason: RuntimeBakeKeyReason = frame === clip.endFrame
        ? 'terminal-hold'
        : forcedReasons.get(frameKey(frame))
          ?? (index === 0 ? 'start' : 'adaptive')
      return {
        sourceFrame: time.sourceFrame,
        outputFrame: time.outputFrame,
        sourceSeconds: time.sourceSeconds,
        outputSeconds: time.outputSeconds,
        position: cloneVec3(pose.position),
        rotation,
        scale: cloneVec3(pose.scale ?? UNIT_SCALE),
        reason,
      }
    })
    // Error budget for this node is measured at schedule midpoints.
    for (let i = 0; i + 1 < schedule.length; i += 1) {
      if (adaptive.stepEnds.has(round6(schedule[i + 1]!)) && schedule[i]! >= schedule[i + 1]! - STEP_EPSILON * 2) continue
      const mid = round6((schedule[i]! + schedule[i + 1]!) / 2)
      const native = evaluateFrame(context, mid)
      const n = native.poses.get(nodeId) ?? restPoseOf(document, nodeId, context.restPoses as Map<string, LocalPose>)
      const b = interpolatePose(keys[i]!, keys[i + 1]!, 0.5)
      const bs = b.scale ?? UNIT_SCALE
      const ns = n.scale ?? UNIT_SCALE
      maxPositionError = Math.max(maxPositionError, vecDistance(n.position, b.position))
      maxAngleDegrees = Math.max(maxAngleDegrees, quatAngleDegrees(n.rotation, b.rotation))
      maxScaleError = Math.max(maxScaleError, Math.max(
        Math.abs(ns.x - bs.x),
        Math.abs(ns.y - bs.y),
        Math.abs(ns.z - bs.z),
      ))
    }
    budgetMet =
      maxPositionError <= context.bounds.position
      && maxAngleDegrees <= context.bounds.angleDegrees
      && maxScaleError <= context.bounds.scale
    if (!budgetMet) {
      issues.push({
        code: 'bake-error-budget-unmet',
        severity: 'error',
        message: `Node "${nodeId}" exceeds TRS error budget in clip "${clip.id}" (position ${round6(maxPositionError)} m, angle ${round6(maxAngleDegrees)}°, scale ${round6(maxScaleError)})`,
        clipId: clip.id,
        nodeId,
      })
    }
    tracks.push({
      sourceId: nodeId,
      runtimeName: registered.get(nodeId) ?? nodeId,
      exportPath: exportPathFor(nodeId),
      keys,
      quaternionSignCorrections: corrections,
      maxPositionError: round6(maxPositionError),
      maxAngleDegrees: round6(maxAngleDegrees),
      maxScaleError: round6(maxScaleError),
      budgetMet,
    })
  }

  // Camera world TRS lanes per shot span + lens sidecar keys.
  const cameraTracks: RuntimeBakeTrsTrack[] = []
  const lensKeys: RuntimeBakeLensKey[] = []
  let shotError: string | null = null
  for (const frame of schedule) {
    const evaluation = adaptive.evaluations.get(frameKey(frame))!
    shotError = evaluation.shotError ?? shotError
  }
  if (shotError !== null) {
    issues.push({
      code: 'camera-resolution-failed',
      severity: 'error',
      message: `Cannot resolve shot camera in clip "${clip.id}": ${shotError}`,
      clipId: clip.id,
    })
  }
  const scheduleShots = schedule
    .map((frame) => ({ frame, shot: adaptive.evaluations.get(frameKey(frame))!.shot }))
    .filter((entry): entry is { frame: number; shot: SampledShotRigPose } => entry.shot !== null)
  const shotGroups = new Map<string, typeof scheduleShots>()
  for (const entry of scheduleShots) {
    const key = `${entry.shot.cameraId ?? ''}@${entry.shot.derivedShotId}`
    shotGroups.set(key, [...(shotGroups.get(key) ?? []), entry])
  }
  for (const [groupKey, entries] of [...shotGroups.entries()].sort(([a], [b]) => byString(a, b))) {
    const sample = entries[0]!.shot
    let previous: Quaternion | null = null
    let corrections = 0
    const keys: RuntimeBakeTrsKey[] = entries.map(({ frame, shot }) => {
      const time = timeForSourceFrame(frame, sourceRate, outRate)
      const rotation = previous === null
        ? normalizeQuaternion(shot.pose.rotation)
        : continuousQuaternion(previous, shot.pose.rotation)
      if (previous !== null && quatDot(previous, rotation) < 0) corrections += 1
      previous = rotation
      return {
        sourceFrame: time.sourceFrame,
        outputFrame: time.outputFrame,
        sourceSeconds: time.sourceSeconds,
        outputSeconds: time.outputSeconds,
        position: cloneVec3(shot.pose.eye),
        rotation,
        scale: { ...UNIT_SCALE },
        reason: forcedReasons.get(frameKey(frame)) ?? 'adaptive',
      }
    })
    cameraTracks.push({
      sourceId: sample.cameraId ?? groupKey,
      runtimeName: `${runtimeName}:${sample.cameraId ?? 'camera'}:${groupKey.split('@')[1] ?? 'shot'}`,
      exportPath: `cameras/${sample.cameraId ?? 'camera'}`,
      keys,
      quaternionSignCorrections: corrections,
      maxPositionError: adaptive.measurement.maxPositionErrorMeters,
      maxAngleDegrees: adaptive.measurement.maxAngleDegrees,
      maxScaleError: 0,
      budgetMet: adaptive.measurement.budgetMet,
    })
    for (const { frame, shot } of entries) {
      const time = timeForSourceFrame(frame, sourceRate, outRate)
      // M10 shot region index is the owning cut's positional index in the cut
      // lane; never derive a cut id from the sample frame (dangling IDs).
      const owningCutId = cutIds[shot.index]
      if (owningCutId === undefined) {
        issues.push({
          code: 'lens-cut-unresolved',
          severity: 'error',
          message: `Cannot resolve owning cut for lens sample at frame ${frame} in clip "${clip.id}" (shot index ${shot.index})`,
          clipId: clip.id,
          cameraId: shot.cameraId ?? undefined,
        })
      }
      lensKeys.push({
        sourceFrame: time.sourceFrame,
        outputFrame: time.outputFrame,
        cameraId: shot.cameraId ?? '',
        cutId: owningCutId ?? '',
        projection: shot.pose.projection,
        fovDegrees: shot.pose.fovDegrees ?? null,
        orthoHeight: shot.pose.orthoHeight ?? null,
        shift: { x: shot.pose.shift.x, y: shot.pose.shift.y },
      })
    }
  }

  return {
    clipId: clip.id,
    name: clip.name,
    runtimeName,
    loop: clip.loop,
    sourceFrameRate: sourceRate,
    outputFrameRate: outRate,
    sourceEndFrame: clip.endFrame,
    duration: timeForSourceFrame(clip.endFrame, sourceRate, outRate),
    sampleFrames: schedule,
    forcedFrames: [...forcedReasons.keys()].map(Number).sort((a, b) => a - b),
    tracks,
    cameraTracks,
    lensKeys,
    measurement: adaptive.measurement,
  }
}

// ---------------------------------------------------------------------------
// Playback + parity verification
// ---------------------------------------------------------------------------

function verifyPlayback(
  contexts: readonly { readonly clip: AnimationClip; readonly context: BakeContext; readonly baked: RuntimeBakeClip }[],
  modes: readonly RuntimeBakePlaybackMode[],
  repeatCount: number,
  terminalHoldFrames: number,
): RuntimeBakePlaybackVerification[] {
  const results: RuntimeBakePlaybackVerification[] = []
  for (const { clip, context, baked } of contexts) {
    const schedule = baked.sampleFrames
    const nodeIds = context.probeNodes
    const duration = clip.endFrame
    const outRate = context.outRate
    const outputRateNumber = outRate.numerator / outRate.denominator
    for (const mode of modes) {
      const ticks = Math.max(1, Math.round((duration / context.sourceRate) * outputRateNumber))
      const repeats = mode === 'repeat' ? repeatCount : 1
      const sourceFrames: number[] = []
      for (let iteration = 0; iteration < repeats; iteration += 1) {
        for (let tick = 0; tick < ticks; tick += 1) {
          const localTick = mode === 'reverse' ? ticks - 1 - tick : tick
          const sourceFrame = round6(sourceFrameForOutputIndex(localTick, context.sourceRate, outputRateNumber))
          sourceFrames.push(round6(iteration * duration + sourceFrame))
        }
        if ((mode === 'terminal-hold' || mode === 'forward') && iteration === repeats - 1) {
          for (let h = 1; h <= terminalHoldFrames; h += 1) {
            sourceFrames.push(round6(iteration * duration + duration + (h * context.sourceRate) / outputRateNumber))
          }
        }
      }
      let maxPositionErrorMeters = 0
      let maxAngleDegrees = 0
      let maxScaleError = 0
      let maxAimErrorDegrees = 0
      for (const absolute of sourceFrames) {
        const iteration = Math.min(repeats - 1, Math.floor((absolute + PROBE_EPSILON) / Math.max(1, duration)))
        const relative = absolute - iteration * duration
        const isHold = relative >= duration - PROBE_EPSILON
        const localFrame = isHold ? duration : wrapLoopFrame(relative, duration)
        const bakedSample = measureBakedAgainstNativeAt(context, schedule, context.cache, nodeIds, localFrame)
        maxPositionErrorMeters = Math.max(maxPositionErrorMeters, bakedSample.position)
        maxAngleDegrees = Math.max(maxAngleDegrees, bakedSample.angleDegrees)
        maxScaleError = Math.max(maxScaleError, bakedSample.scale)
        maxAimErrorDegrees = Math.max(maxAimErrorDegrees, bakedSample.aimDegrees)
      }
      const pass =
        maxPositionErrorMeters <= context.bounds.position
        && maxAngleDegrees <= context.bounds.angleDegrees
        && maxScaleError <= context.bounds.scale
        && maxAimErrorDegrees <= context.bounds.angleDegrees
      results.push({
        clipId: clip.id,
        outputFrameRate: outRate,
        mode,
        repeatCount: repeats,
        terminalHoldFrames: mode === 'terminal-hold' || mode === 'forward' ? terminalHoldFrames : 0,
        sampledFrames: sourceFrames.length,
        sourceFrames: sourceFrames.map((f) => round6(f)),
        maxPositionErrorMeters: round6(maxPositionErrorMeters),
        maxAngleDegrees: round6(maxAngleDegrees),
        maxScaleError: round6(maxScaleError),
        maxAimErrorDegrees: round6(maxAimErrorDegrees),
        pass,
      })
    }
  }
  return results
}

/** Re-measure baked interpolation against native at an arbitrary playback frame. */
function measureBakedAgainstNativeAt(
  context: BakeContext,
  schedule: readonly number[],
  evaluations: ReadonlyMap<string, FrameEvaluation>,
  nodeIds: readonly string[],
  frame: number,
): FrameError {
  return measureFrameError(context, schedule, evaluations, nodeIds, frame)
}

function measureParity(
  context: BakeContext,
  schedule: readonly number[],
  evaluations: ReadonlyMap<string, FrameEvaluation>,
  nodeIds: readonly string[],
): RuntimeBakeParityReport {
  const rate = context.outRate.numerator / context.outRate.denominator
  const total = Math.round((context.clip.endFrame / context.sourceRate) * rate)
  const step = Math.max(1, Math.floor(total / 48))
  const frames: number[] = []
  for (let tick = 0; tick <= total; tick += step) {
    frames.push(round6(Math.min(context.clip.endFrame, sourceFrameForOutputIndex(tick, context.sourceRate, rate))))
  }
  if (frames[frames.length - 1] !== context.clip.endFrame) frames.push(context.clip.endFrame)
  let maxPositionErrorMeters = 0
  let maxAngleDegrees = 0
  let maxScaleError = 0
  let probeCount = 0
  for (const frame of frames) {
    const err = measureFrameError(context, schedule, evaluations, nodeIds, frame)
    maxPositionErrorMeters = Math.max(maxPositionErrorMeters, err.position)
    maxAngleDegrees = Math.max(maxAngleDegrees, err.angleDegrees)
    maxScaleError = Math.max(maxScaleError, err.scale)
    probeCount += context.probeNodes.length
  }
  return {
    applicable: true,
    sampleFrames: frames.map((f) => round6(f)),
    probeCount,
    maxPositionErrorMeters: round6(maxPositionErrorMeters),
    maxAngleDegrees: round6(maxAngleDegrees),
    maxScaleError: round6(maxScaleError),
    pass:
      maxPositionErrorMeters <= context.bounds.position
      && maxAngleDegrees <= context.bounds.angleDegrees
      && maxScaleError <= context.bounds.scale,
  }
}

// ---------------------------------------------------------------------------
// Feature support statuses
// ---------------------------------------------------------------------------

function buildFeatureSupport(
  document: ProjectDocument,
  profile: CinematicTargetProfile,
  request: RuntimeSequenceBakeRequest,
  sequenceClip: AnimationClip | null,
  bakedClips: readonly RuntimeBakeClip[],
  events: readonly RuntimeBakeSidecarEvent[],
  cuts: readonly RuntimeBakeCutSpan[],
  issues: readonly RuntimeBakeIssue[],
): RuntimeBakeFeatureSupport[] {
  const required = new Set<string>([
    ...(request.requiredFeatures ?? []),
    ...(request.libraryClipIds !== undefined && request.libraryClipIds.length > 0 ? ['animation-library'] : []),
  ])
  const built: RuntimeBakeFeatureSupport[] = []
  const add = (
    feature: string,
    status: CinematicFeatureResult,
    sourceIds: readonly string[],
    reason: string,
    reconstruction: string,
  ) => {
    const isRequired = required.has(feature)
    const effectiveStatus: CinematicFeatureResult = isRequired && (status === 'omitted' || status === 'error') ? 'error' : status
    built.push({
      feature,
      status: effectiveStatus,
      required: isRequired,
      sourceIds: [...sourceIds].sort(byString),
      reason: effectiveStatus === 'error' && status !== 'error'
        ? `required feature "${feature}" cannot be delivered by profile "${profile.profileId}"; bake blocked before writes`
        : reason,
      reconstruction,
    })
  }
  const errorCodes = new Set(issues.filter((i) => i.severity === 'error').map((i) => i.code))

  add('model-geometry', 'exact', document.parts.map((p) => p.id),
    'Legacy GLB model path preserved verbatim.', 'Use existing exportGlb model-only / model-with-animations bytes.')
  add('named-materials-and-textures', 'exact', [
    ...(document.materials ?? []).map((m) => m.id),
    ...(document.textures ?? []).map((t) => t.id),
  ], 'Legacy GLB material/texture channels preserved verbatim.', 'Use existing exportGlb material and texture mappings.')

  const animatedClips = bakedClips.filter((c) => c.tracks.length > 0)
  if (animatedClips.length > 0) {
    add('rigid-trs-animation', 'baked', animatedClips.map((c) => c.clipId),
      'Error-bounded named TRS clips sampled through the shared composed evaluator; legacy GLB bytes unchanged.',
      'Runtime evaluates baked position/rotation/scale keys at the retimed rate.')
  }
  const skinPartIds = [...new Set((document.skins ?? []).map((s) => s.partId))]
  if (skinPartIds.length > 0) {
    add('skeletal-animation', errorCodes.has('invalid-skin') || errorCodes.has('joint-parent-cycle') ? 'error' : 'baked',
      [...skinPartIds, ...(document.sharedRig !== undefined ? [document.sharedRig.rootGroupId] : [])],
      isSkeletalSharedRig(document.sharedRig)
        ? 'skin-v1 joint TRS baked with native inverse binds and skinned vertex parity measured; legacy skeletal GLB path untouched.'
        : 'Native skins present without a skin-v1 shared rig; skeletal bake refused.',
      'Runtime applies baked joint TRS with preserved skin-v1 inverse binds.')
  }
  if (animatedClips.length > 0) {
    add('constraints-and-rigs', errorCodes.has('constraint-cycle') || errorCodes.has('parent-shear') || errorCodes.has('constraint-unresolved') ? 'error' : 'baked',
      [
        ...(document.pathConstraints ?? []).map((c) => c.subjectId),
        ...(document.cameraRigs ?? []).map((r) => r.cameraId),
      ],
      'Constraints and camera rigs sampled through document v45 collections in native evaluation order; shear/cycles rejected by node.',
      'No runtime constraint solver required: resolved transforms are in the baked TRS tracks.')
  }
  if (sequenceClip !== null) {
    add('camera-cuts', cuts.length > 0 ? 'sidecar' : 'omitted', cuts.map((c) => c.cutId),
      cuts.length > 0 ? 'Ordered half-open cut spans with camera/rig ownership.' : 'No camera cuts authored on the resolved sequence.',
      'D3/adapter binds the cut spans to engine camera selection.')
    add('camera-pose-animation', animatedClips.some((c) => c.cameraTracks.length > 0) ? 'baked' : 'omitted',
      animatedClips.flatMap((c) => c.cameraTracks.map((t) => t.sourceId)),
      'Resolved shot/camera world TRS baked per cut span from the shared rig sampler.',
      'D3 emits camera nodes; runtime evaluates the baked camera TRS lane.')
    add('camera-lens-animation', 'sidecar',
      animatedClips.flatMap((c) => c.lensKeys.map((k) => k.cameraId)),
      'FOV/orthoHeight/shift recorded beside the camera pose lane.',
      'D3 profile adapter converts lens units where the target lacks a channel.')
    add('timeline-markers', events.length > 0 ? 'sidecar' : 'omitted', events.map((e) => e.eventId),
      events.length > 0 ? 'Ordered half-open retimed events with source ticks, cut ownership and one terminal hold.' : 'No markers authored on the resolved sequence.',
      'Runtime dispatches cue handlers from the sidecar events exactly once per boundary.')
  }
  if ((document.clips ?? []).some((c) => (c.textureKeys ?? []).length > 0)) {
    add('texture-variant-keys', 'sidecar', document.clips.filter((c) => (c.textureKeys ?? []).length > 0).map((c) => c.id),
      'Discrete texture switches are retimed as sidecar keys, never silently dropped.',
      'Adapter switches material/texture variants at the recorded output frames.')
  }
  if (request.libraryClipIds !== undefined && request.libraryClipIds.length > 0) {
    add('animation-library', 'exact', request.libraryClipIds,
      'Legacy animation-library GLB eligibility and paths are preserved; baked runtime clips are additional data.',
      'Use existing exportGlb animation-library bytes with unchanged clip runtime names.')
  }

  // D1 profile capabilities for features D2 does not emit (lighting, fog, effects).
  const d2Owned = new Set([
    'model-geometry', 'named-materials-and-textures', 'rigid-trs-animation',
    'skeletal-animation', 'animation-library', 'camera-cuts',
    'camera-pose-animation', 'camera-lens-animation', 'timeline-markers',
    'texture-variant-keys',
  ])
  const d1Present = new Set(
    built
      .map((f) => f.feature)
      .filter((f): f is CinematicFeatureId => d2Owned.has(f as CinematicFeatureId)),
  )
  for (const [feature, support] of Object.entries(profile.capabilities) as [CinematicFeatureId, string][]) {
    if (d2Owned.has(feature) || d1Present.has(feature)) continue
    const present = feature === 'orthographic-camera'
      ? (document.cameras ?? []).some((c) => c.projection === 'orthographic' || c.orthoHeight !== undefined)
      : feature === 'camera-binding'
        ? (document.cameras ?? []).some((c) => c.binding !== undefined)
        : feature === 'dithered-lighting'
          ? document.presentation?.ditheredLighting === true
          : feature === 'grain-profile'
            ? document.presentation?.grain !== undefined
            : feature === 'glow-post-pass'
              ? document.presentation?.glow === true
              : feature === 'ambient-light'
                ? document.presentation?.ambient !== undefined
                : feature === 'directional-light'
                  ? document.presentation?.directional !== undefined
                  : feature === 'directional-camera-space'
                    ? document.presentation?.directionSpace === 'camera'
                    : feature === 'point-lights'
                      ? (document.presentation?.pointLights ?? []).length > 0
                      : (document as unknown as { lights?: readonly { id: string; enabled?: boolean }[] }).lights?.some((l) => l.enabled !== false) === true
    if (!present) continue
    const status: CinematicFeatureResult = support === 'unsupported' ? 'omitted' : support as CinematicFeatureResult
    add(feature, status, [],
      `Not emitted by D2 runtime bake; profile "${profile.profileId}" capability is ${support}${status === 'omitted' ? ' (visible loss)' : ''}.`,
      'D3 / profile-specific adapter reconstruction (see D1 manifest reconstruction notes).')
  }
  return built.sort((a, b) => byString(a.feature, b.feature))
}

// ---------------------------------------------------------------------------
// Main planner
// ---------------------------------------------------------------------------

export function planRuntimeSequenceBake(request: RuntimeSequenceBakeRequest): RuntimeBakePlan {
  if (request === null || typeof request !== 'object' || request.document === undefined) {
    throw new TypeError('planRuntimeSequenceBake requires { document }')
  }
  const { document } = request
  const profile = request.profile ?? PORTABLE_GLB_PROFILE
  const issues: RuntimeBakeIssue[] = []
  const outRate = request.outputFrameRate ?? profile.outputFrameRate ?? { numerator: ANIMATION_FPS, denominator: 1 }
  if (!Number.isSafeInteger(outRate.numerator) || outRate.numerator <= 0
    || !Number.isSafeInteger(outRate.denominator) || outRate.denominator <= 0) {
    issues.push({ code: 'invalid-frame-rate', severity: 'error', message: 'output frame rate must be positive integers' })
  }
  const safeOutRate: CinematicFrameRate = issues.length === 0 ? outRate : { numerator: ANIMATION_FPS, denominator: 1 }
  const bounds: ResolvedRuntimeBakeErrorBounds = {
    position: request.errorBounds?.position ?? DEFAULT_RUNTIME_BAKE_ERROR_BOUNDS.position,
    angleDegrees: request.errorBounds?.angleDegrees ?? DEFAULT_RUNTIME_BAKE_ERROR_BOUNDS.angleDegrees,
    scale: request.errorBounds?.scale ?? DEFAULT_RUNTIME_BAKE_ERROR_BOUNDS.scale,
    maxKeysPerTrack: request.errorBounds?.maxKeysPerTrack ?? DEFAULT_RUNTIME_BAKE_ERROR_BOUNDS.maxKeysPerTrack,
    maxSubdivisionDepth: request.errorBounds?.maxSubdivisionDepth ?? DEFAULT_RUNTIME_BAKE_ERROR_BOUNDS.maxSubdivisionDepth,
  }
  for (const [key, value] of Object.entries(bounds)) {
    if (!Number.isFinite(value) || value <= 0) {
      issues.push({ code: 'invalid-error-bounds', severity: 'error', message: `error bound "${key}" must be finite and positive, got ${value}` })
    }
  }
  const repeatCount = Math.max(1, Math.floor(request.repeatCount ?? 2))
  const terminalHoldFrames = Math.max(1, Math.floor(request.terminalHoldFrames ?? 1))
  const modes = request.modes ?? ['forward', 'reverse', 'repeat', 'terminal-hold']

  const fingerprint = cinematicSourceFingerprint(document)
  const pinned = request.sourceFingerprint ?? null
  const fingerprintMatches = pinned === null ? null : pinned === fingerprint
  if (fingerprintMatches === false) {
    issues.push({
      code: 'source-fingerprint-mismatch',
      severity: 'error',
      message: `pinned source fingerprint ${pinned} does not match current source ${fingerprint}; re-plan against the pinned source`,
    })
  }

  diagnoseGroupCycles(document, issues)
  diagnoseSkeletal(document, issues)
  const skinPartIds = [...new Set((document.skins ?? []).map((s) => s.partId))].sort(byString)
  const skeletalDoc = skinPartIds.length > 0 || isSkeletalSharedRig(document.sharedRig)

  // D1 stable-id + runtime-name conventions.
  const nodeIds = new Set<string>()
  for (const node of [...document.groups, ...document.parts]) {
    if (nodeIds.has(node.id)) {
      issues.push({ code: 'duplicate-node-id', severity: 'error', message: `duplicate node id "${node.id}"`, nodeId: node.id })
    }
    nodeIds.add(node.id)
  }
  const allocateNodeName = createRuntimeNameAllocator('Node')
  const runtimeByName = new Map<string, string>()
  for (const group of document.groups) runtimeByName.set(group.id, allocateNodeName(group.name))
  for (const part of document.parts) runtimeByName.set(part.id, allocateNodeName(part.name))
  const clipRuntimeNames = allocateDocumentClipRuntimeNames(document)
  let eligibilities: ReturnType<typeof evaluateSharedRigClipEligibilities> = []
  try {
    eligibilities = evaluateSharedRigClipEligibilities(document)
  } catch (e) {
    issues.push({ code: 'clip-eligibility-failed', severity: 'error', message: e instanceof Error ? e.message : String(e) })
  }
  const eligibilityByClip = new Map(eligibilities.map((e) => [e.clipId, e] as const))
  for (const clipId of request.libraryClipIds ?? []) {
    const elig = eligibilityByClip.get(clipId)
    if (elig !== undefined && !elig.eligible) {
      issues.push({
        code: 'ineligible-library-clip',
        severity: 'error',
        message: `library clip "${clipId}" is ineligible (${elig.reason ?? 'ineligible'}${elig.nodeId !== undefined ? `, node "${elig.nodeId}"` : ''})`,
        clipId,
        nodeId: elig.nodeId,
      })
    }
  }

  // Resolve named sequence (D1 id-wins, else unique name).
  let sequenceClip: AnimationClip | null = null
  if (request.sequence !== undefined) {
    if (request.sequence.clipId !== undefined) {
      sequenceClip = document.clips.find((c) => c.id === request.sequence?.clipId) ?? null
      if (sequenceClip === null) {
        issues.push({ code: 'unknown-sequence', severity: 'error', message: `unknown sequence clip "${request.sequence.clipId}"` })
      }
    } else if (request.sequence.clipName !== undefined) {
      const matches = document.clips.filter((c) => c.name === request.sequence?.clipName)
      if (matches.length === 0) issues.push({ code: 'unknown-sequence', severity: 'error', message: `no clip named "${request.sequence.clipName}"` })
      else if (matches.length > 1) issues.push({ code: 'ambiguous-sequence', severity: 'error', message: `clip name "${request.sequence.clipName}" is ambiguous` })
      else sequenceClip = matches[0]
    } else {
      issues.push({ code: 'empty-sequence-selector', severity: 'error', message: 'sequence selector supplied without clipId or clipName' })
    }
  }

  const clipIds = [...new Set([
    ...(sequenceClip !== null ? [sequenceClip.id] : []),
    ...(request.libraryClipIds ?? []),
  ])].sort(byString)
  const groupsById = buildGroupLookup(document)
  const restPoses = new Map<string, LocalPose>()
  let events: RuntimeBakeSidecarEvent[] = []
  let cuts: RuntimeBakeCutSpan[] = []
  const bakedClips: RuntimeBakeClip[] = []
  let playback: RuntimeBakePlaybackVerification[] = []
  const bakedContexts: { clip: AnimationClip; context: BakeContext; baked: RuntimeBakeClip }[] = []

  for (const clipId of clipIds) {
    const clip = document.clips.find((c) => c.id === clipId)
    if (clip === undefined) {
      issues.push({ code: 'unknown-clip', severity: 'error', message: `unknown clip "${clipId}"`, clipId })
      continue
    }
    diagnoseConstraints(document, clip, issues)
    let sourceRate: number
    try {
      sourceRate = resolveClipFps(clip)
    } catch (e) {
      issues.push({ code: 'invalid-clip-fps', severity: 'error', message: e instanceof Error ? e.message : String(e), clipId })
      continue
    }
    const constraintOptions = documentClipConstraintOptions(document, clip)
    const cameraOptions = documentClipCameraOptions(document, clip)
    const cache = new Map<string, FrameEvaluation>()
    // Collect animated nodes from authored tracks, layers, nested evaluation and constraints.
    const nodeSet = new Set<string>()
    for (const track of clip.tracks) nodeSet.add(track.nodeId)
    for (const layer of clip.layers ?? []) {
      for (const track of layer.tracks ?? []) nodeSet.add(track.nodeId)
    }
    for (const constraint of constraintOptions.pathConstraints ?? []) nodeSet.add(constraint.subjectId)
    try {
      for (const frame of [0, clip.endFrame, clip.endFrame / 2]) {
        const poses = composedPosesAt(document, clip, frame, constraintOptions)
        for (const nodeId of poses.keys()) nodeSet.add(nodeId)
      }
    } catch (e) {
      issues.push({
        code: 'nested-clip-unresolved',
        severity: 'error',
        message: `Nested/instances in clip "${clip.id}" could not be composed: ${e instanceof Error ? e.message : String(e)}`,
        clipId: clip.id,
      })
    }
    const probeNodes = [...nodeSet]
      .filter((id) => nodeIds.has(id))
      .sort(byString)
      .slice(0, MAX_TRACK_NODES)
    const context: BakeContext = {
      document,
      clip,
      sourceRate,
      outRate: safeOutRate,
      bounds,
      groupsById,
      cameraOptions,
      constraintOptions,
      cache,
      probeNodes,
      skinRecords: nativeSkinRecords(document),
      restPoses,
    }
    const forcedReasons = new Map<string, RuntimeBakeKeyReason>()
    collectForcedFrames(context, forcedReasons)
    const runtimeName = clipRuntimeNames.get(clip.id) ?? clip.name
    if (clip.id === sequenceClip?.id) {
      const timeline = serializeTimeline(document, clip, sourceRate, safeOutRate, terminalHoldFrames, issues)
      events = timeline.events
      cuts = timeline.cuts
    }
    try {
      const baked = assembleClip(context, runtimeName, forcedReasons, issues, cuts)
      bakedClips.push(baked)
      bakedContexts.push({ clip, context, baked })
    } catch (e) {
      if (e instanceof BakeIssueError) {
        issues.push({
          code: e.code,
          severity: e.severity,
          message: e.message,
          clipId: clip.id,
          ...(e.nodeId !== undefined ? { nodeId: e.nodeId } : {}),
          ...(e.constraintId !== undefined ? { constraintId: e.constraintId } : {}),
        })
      } else {
        issues.push({
          code: 'bake-evaluation-failed',
          severity: 'error',
          message: `Cannot bake clip "${clip.id}": ${e instanceof Error ? e.message : String(e)}`,
          clipId: clip.id,
        })
      }
    }
  }

  if (bakedContexts.length > 0) {
    playback = verifyPlayback(bakedContexts, modes, repeatCount, terminalHoldFrames)
  }
  const primary = bakedContexts.find((entry) => entry.clip.id === sequenceClip?.id)
  const parentedRigid: RuntimeBakeParityReport = primary === undefined
    ? { applicable: false, reason: 'no resolved sequence clip', sampleFrames: [], probeCount: 0, maxPositionErrorMeters: 0, maxAngleDegrees: 0, maxScaleError: 0, pass: false }
    : measureParity(primary.context, primary.baked.sampleFrames, primary.context.cache, primary.context.probeNodes)
  const skinned: RuntimeBakeParityReport = primary === undefined || primary.context.skinRecords.length === 0
    ? { applicable: false, reason: primary === undefined ? 'no resolved sequence clip' : 'document declares no native skins', sampleFrames: [], probeCount: 0, maxPositionErrorMeters: 0, maxAngleDegrees: 0, maxScaleError: 0, pass: true }
    : measureParity(primary.context, primary.baked.sampleFrames, primary.context.cache, primary.context.probeNodes)

  if (!parentedRigid.pass && primary !== undefined) {
    issues.push({
      code: 'parented-rigid-parity-error',
      severity: 'error',
      message: `Parented rigid sample error exceeds budget (position ${parentedRigid.maxPositionErrorMeters} m, angle ${parentedRigid.maxAngleDegrees}°, scale ${parentedRigid.maxScaleError})`,
      clipId: primary.clip.id,
    })
  }
  if (skinned.applicable && !skinned.pass && primary !== undefined) {
    issues.push({
      code: 'skinned-parity-error',
      severity: 'error',
      message: `Skinned sample error exceeds budget (position ${skinned.maxPositionErrorMeters} m, angle ${skinned.maxAngleDegrees}°, scale ${skinned.maxScaleError})`,
      clipId: primary.clip.id,
    })
  }
  for (const check of playback) {
    if (!check.pass) {
      issues.push({
        code: 'playback-verification-failed',
        severity: 'error',
        message: `Playback mode "${check.mode}" at ${check.outputFrameRate.numerator}/${check.outputFrameRate.denominator} fps exceeded the TRS error budget`,
        clipId: check.clipId,
      })
    }
  }
  if (sequenceClip !== null && events.length > 0) {
    const replay = replayRuntimeBakeEvents({
      events,
      sequence: {
        clipId: sequenceClip.id,
        clipName: sequenceClip.name,
        runtimeName: clipRuntimeNames.get(sequenceClip.id) ?? sequenceClip.name,
        endFrame: sequenceClip.endFrame,
        loop: sequenceClip.loop,
        duration: timeForSourceFrame(sequenceClip.endFrame, resolveClipFps(sequenceClip), safeOutRate),
      },
    })
    if (!replay.ok) {
      issues.push({
        code: 'event-ownership-error',
        severity: 'error',
        message: `Sidecar event boundary ownership failed (duplicates: ${replay.duplicates.join(', ')}; missed: ${replay.missed.join(', ')})`,
        clipId: sequenceClip.id,
      })
    }
  }

  const features = buildFeatureSupport(document, profile, request, sequenceClip, bakedClips, events, cuts, issues)
  // D1 parity: shared-rig controls use the carrier path; otherwise parent runtime-name chain.
  const rigPathByGroup = new Map<string, string>()
  if (document.sharedRig !== undefined) {
    for (const control of document.sharedRig.controls) {
      try { rigPathByGroup.set(control.groupId, sharedRigControlPath(document.sharedRig, control.groupId)) } catch { /* reported via eligibility */ }
    }
  }
  const parentByNode = new Map<string, string | null>()
  for (const g of document.groups) parentByNode.set(g.id, g.parentGroupId)
  for (const p of document.parts) parentByNode.set(p.id, p.parentGroupId)
  const exportPathFor = (nodeId: string): string => {
    const rig = rigPathByGroup.get(nodeId)
    if (rig !== undefined) return rig
    const chain: string[] = []
    let cursor: string | null = nodeId
    const seen = new Set<string>()
    while (cursor !== null && !seen.has(cursor)) {
      seen.add(cursor)
      chain.unshift(runtimeByName.get(cursor) ?? cursor)
      cursor = parentByNode.get(cursor) ?? null
    }
    return chain.join('/')
  }
  const nodes: RuntimeBakeNodeBinding[] = [
    ...document.groups.map((g) => ({
      sourceId: g.id,
      sourceKind: 'group' as const,
      name: g.name,
      runtimeName: runtimeByName.get(g.id) ?? g.name,
      parentSourceId: g.parentGroupId,
      exportPath: exportPathFor(g.id),
    })),
    ...document.parts.map((p) => ({
      sourceId: p.id,
      sourceKind: 'part' as const,
      name: p.name,
      runtimeName: runtimeByName.get(p.id) ?? p.name,
      parentSourceId: p.parentGroupId,
      exportPath: exportPathFor(p.id),
    })),
  ].sort((a, b) => byString(a.sourceId, b.sourceId))

  const severityRank = (i: RuntimeBakeIssue) => (i.severity === 'error' ? 0 : 1)
  issues.sort((a, b) => severityRank(a) - severityRank(b) || byString(a.code, b.code) || byString(a.message, b.message))
  const blocked = issues.some((i) => i.severity === 'error')
    || features.some((f) => f.status === 'error')
    || playback.some((p) => !p.pass)
  const notes = [
    'Read-only runtime bake plan: no files written, no editor document or artist scene mutation.',
    'Legacy exportGlb model, bundled, skeletal and animation-library paths are preserved unchanged.',
    'Samples use the shared 1.17 composed evaluator (nested → base → layers → constraints) and the M10 shot rig sampler.',
    'A sidecar is data until a tested adapter consumes it; host playback remains unverified by TypeScript tests.',
  ]
  const plan: RuntimeBakePlan = {
    schemaVersion: RUNTIME_SEQUENCE_BAKE_SCHEMA_VERSION,
    kind: 'runtime-sequence-bake-plan',
    plannerVersion: RUNTIME_SEQUENCE_BAKE_PLANNER_VERSION,
    status: blocked ? 'blocked' : 'ready',
    ok: !blocked,
    readyToWrite: !blocked,
    header: {
      adapterVersion: request.adapterVersion ?? profile.adapterVersion ?? 'unspecified',
      exporterVersion: request.exporterVersion ?? `${CINEMATIC_DELIVERY_PLANNER_VERSION} + ${RUNTIME_SEQUENCE_BAKE_PLANNER_VERSION}`,
      profileId: profile.profileId,
      profileVersion: profile.profileVersion,
      profileEvidenceStatus: profile.evidenceStatus,
      source: {
        documentId: document.id,
        documentName: document.name,
        documentVersion: document.version,
        fingerprint,
        pinnedFingerprint: pinned,
        fingerprintMatches,
      },
      conventions: {
        source: CINEMATIC_SOURCE_CONVENTIONS,
        export: CINEMATIC_EXPORT_CONVENTIONS,
        timeRoundingRule: CINEMATIC_TIME_ROUNDING_RULE,
        sourceFrameRate: { numerator: ANIMATION_FPS, denominator: 1 },
        outputFrameRate: safeOutRate,
        eventOwnership: 'Ordered half-open [outputFrame, spanEndOutputFrameExclusive) spans with source ticks and cut ownership; one explicit terminal hold at clip end.',
      },
      errorBounds: bounds,
      terminalHoldFrames,
    },
    sequence: sequenceClip === null ? null : {
      clipId: sequenceClip.id,
      clipName: sequenceClip.name,
      runtimeName: clipRuntimeNames.get(sequenceClip.id) ?? sequenceClip.name,
      endFrame: sequenceClip.endFrame,
      loop: sequenceClip.loop,
      duration: timeForSourceFrame(sequenceClip.endFrame, resolveClipFps(sequenceClip), safeOutRate),
    },
    assets: {
      nodes,
      cameras: (document.cameras ?? []).map((c) => ({
        sourceId: c.id,
        name: c.name,
        projection: c.projection === 'orthographic' || c.orthoHeight !== undefined ? 'orthographic' as const : 'perspective' as const,
      })),
      skinPartIds,
      sharedRig: document.sharedRig === undefined ? null : {
        exportNamespace: document.sharedRig.exportNamespace,
        profile: document.sharedRig.profile ?? 'rigid-v1',
        rootGroupId: document.sharedRig.rootGroupId,
      },
      libraryEligibility: eligibilities.map((e) => ({
        clipId: e.clipId,
        eligible: e.eligible,
        reason: e.reason ?? null,
      })),
    },
    clips: bakedClips,
    events,
    cuts,
    features,
    playback,
    parity: { parentedRigid, skinned },
    sidecarDestination: RUNTIME_BAKE_SIDECAR_DESTINATION,
    issues,
    evidence: {
      planner: RUNTIME_SEQUENCE_BAKE_PLANNER_VERSION,
      sourceFingerprint: fingerprint,
      planFingerprint: '',
      playbackVerified: false,
      notes,
    },
    legacy: {
      legacyExportsUnchanged: true,
      paths: [
        'models/model.glb (rigid, or skin-v1 skeletal when declared)',
        'animations/library.glb (rigid carrier or mesh-free skin-declared library)',
        RUNTIME_BAKE_SIDECAR_DESTINATION,
        'cinematic-manifest.json',
      ],
      note: skeletalDoc
        ? 'Skin-v1 inverse binds and library eligibility are inventoried; no legacy GLB bytes are modified.'
        : 'Legacy rigid model/library paths are preserved; opt-in sidecar adds baked TRS clips and ordered events.',
    },
  }
  const planFingerprint = sha256HexSync(new TextEncoder().encode(
    canonicalCinematicJson({ ...plan, evidence: { ...plan.evidence, planFingerprint: '' } }),
  ))
  return { ...plan, evidence: { ...plan.evidence, planFingerprint } }
}
