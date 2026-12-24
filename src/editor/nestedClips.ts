/**
 * Nested reusable clips with deterministic sequence time mapping (M07).
 *
 * A parent clip may carry `instances`: placements of other clips (by stable
 * id) on its timeline, each with a parent-clock start, a source-clock trim
 * window, a local rational rate multiplier and a whole repeat count.
 *
 * Shared evaluation order (cinematics motion plan): nested time resolves
 * FIRST from the absolute parent frame, then the parent's base tracks, then
 * its animation layers (M06), then constraints. Recursion applies the same
 * order inside every source clip, so a nested sample is always "resolved
 * first" at every level. Evaluation is a pure function of the absolute
 * frame: seek, sequential playback and reverse playback agree exactly,
 * with no accumulated state between calls.
 *
 * Composition semantics (documented substrate model):
 * - Nested instances are evaluated in document order as the substrate.
 *   Two instances active (half-open) over the same parent interval may not
 *   write the same pose node or property lane: that is an unnamed
 *   composition, so it is rejected as a named channel conflict instead of
 *   silently picking a winner. Sequential (non-overlapping) instances may
 *   reuse a channel freely; at an exact seam the incoming instance's first
 *   frame wins over the outgoing instance's terminal frame.
 * - The parent's base tracks then overwrite the substrate channel-by-
 *   channel where the parent keys that channel (absolute poses/values).
 * - The parent's layers compose over the merged result exactly like M06
 *   layers compose over base tracks (override/additive, document order).
 * - Stepped (boolean/enum) property ownership follows the M06 exclusive
 *   rule extended across nesting: a stepped lane written by an active
 *   nested instance may not also be written by the parent base tracks or
 *   by any effective layer. Base+layer stepped composition without any
 *   nested writer keeps its exact M06 meaning.
 *
 * Time mapping is exact rational arithmetic on the absolute parent frame:
 * `sourceElapsed = (parentFrame - start) * sourceFps * rate / parentFps`,
 * split into half-open repeats of the trimmed segment. A sample landing
 * exactly on an internal repeat boundary is the FIRST frame of the next
 * repeat (trim-in), never the last frame of the previous repeat, so a cue
 * at trim-in fires exactly once per repeat and a cue at trim-out fires
 * only once, at the instance's terminal frame. A sample landing exactly
 * on the instance end maps to trim-out (terminal hold, mirroring the
 * clipClock play-once policy); beyond the end the instance is inactive.
 *
 * Preflight (`planNestedExpansion`) refuses, with coded diagnostics:
 * direct/recursive cycles, unresolved sources, depth over
 * {@link MAX_NESTED_DEPTH}, expanded-instance / sampled-channel budgets
 * (counted pre-expansion, traversal stops at the cap instead of exploding
 * combinatorially), invalid trims/rates/repeats/spans, static channel
 * conflicts and invalid layer ownership in any expanded clip. Sampling
 * throws the same diagnostics as a {@link NestedClipError}.
 *
 * Missing-reference lifecycle decision: REFUSE SCRUB. If a source clip is
 * deleted (or never existed), evaluation throws `nested-unresolved-source`
 * rather than silently substituting rest poses, because a wrong-but-plausible
 * pose is worse than a named refusal. The delete policy is refusal too:
 * {@link assertNestedSourceDeletable} rejects deleting a clip that any
 * other clip references as a nested source (use
 * {@link nestedDeletionDiagnostics} to list referrers before deciding to
 * remove instances or bake first). Cloning a clip deep-copies its instance
 * records; {@link cloneNestedInstances} can remap source ids when a whole
 * clip set is cloned with fresh ids.
 *
 * This module never samples base tracks itself: callers inject
 * `sampleBasePoses` / `sampleBaseProperties` (animationPose supplies its
 * resolver), which keeps this module free of import cycles and lets every
 * consumer share one expansion/time-mapping implementation. Camera lanes
 * are NOT nested-composed: a source clip's camera tracks/cuts stay its own
 * (the camera namespace is per-clip shot state, not a pose/property
 * channel); baking preserves the root clip's camera lane only.
 */

import type {
  AnimationClip,
  ClipInstance,
  PropertyTargetKind,
} from './animationTypes'
import type { ProjectDocument } from './document'
import { resolveClipFps, type Rational } from './clipClock'
import type { LocalPose } from './animationPose'
import {
  PROPERTY_LANE_REGISTRY,
  clonePropertyValue,
  propertyDescriptorFor,
  propertyTrackIdentity,
  restPropertyValue,
  samplePropertyLaneValue,
  type PropertyRegistry,
  type SampledPropertyEntry,
  type SampledPropertyOverlay,
} from './propertyLanes'
import {
  animationLayerOwnershipProblems,
  applyAnimationLayersToPoses,
  applyAnimationLayersToProperties,
  effectiveAnimationLayers,
  sampleResolvedPoseKeys,
  type BakeResidualReport,
} from './animationLayers'
import type { PoseKey, PropertyLaneValue, TimelineMarker } from './animationTypes'
import type { Vec3 } from './document'

/** Maximum nested instances one clip may carry (authoring budget). */
export const MAX_NESTED_INSTANCES_PER_CLIP = 64
/** Maximum nesting depth (root clip is depth 0; its sources are depth 1). */
export const MAX_NESTED_DEPTH = 8
/** Maximum expanded instance occurrences in one root expansion. */
export const MAX_NESTED_EXPANDED_INSTANCES = 128
/** Maximum sampled channels (pose nodes + property lanes, occurrence-weighted). */
export const MAX_NESTED_SAMPLED_CHANNELS = 512
/** Maximum repeat count of one instance. */
export const MAX_NESTED_REPEAT_COUNT = 256
/** Maximum mapped marker cues one expansion may produce. */
export const MAX_NESTED_MARKER_CUES = 8192
/** Default key budget for {@link bakeFlattenedNestedClip}. */
export const MAX_BAKED_NESTED_KEYS = 16384

// ---------------------------------------------------------------------------
// Coded diagnostics.
// ---------------------------------------------------------------------------

export type NestedDiagnosticCode =
  | 'nested-cycle'
  | 'nested-unresolved-source'
  | 'nested-depth-exceeded'
  | 'nested-budget-exceeded'
  | 'nested-channel-conflict'
  | 'nested-invalid-instance'
  | 'nested-source-in-use'
  | 'nested-unknown-instance'

export interface NestedDiagnostic {
  readonly code: NestedDiagnosticCode
  readonly message: string
  readonly clipId?: string
  readonly instanceId?: string
  readonly sourceClipId?: string
  /** `pose:<nodeId>` or `property:<identity>` when channel-specific. */
  readonly channel?: string
  /** Clip-id cycle / instance path when relevant. */
  readonly path?: readonly string[]
}

/** Coded refusal thrown by sampling/baking entry points. */
export class NestedClipError extends Error {
  readonly code: NestedDiagnosticCode
  readonly diagnostics: readonly NestedDiagnostic[]

  constructor(code: NestedDiagnosticCode, message: string, diagnostics: readonly NestedDiagnostic[] = []) {
    super(message)
    this.name = 'NestedClipError'
    this.code = code
    this.diagnostics = diagnostics.length > 0 ? diagnostics : [{ code, message }]
  }
}

function diagnostic(
  code: NestedDiagnosticCode,
  message: string,
  extra: Partial<NestedDiagnostic> = {},
): NestedDiagnostic {
  return { code, message, ...extra }
}

function throwFirst(diagnostics: readonly NestedDiagnostic[]): never {
  const first = diagnostics[0]
  throw new NestedClipError(
    first.code,
    diagnostics.length === 1
      ? first.message
      : `${first.message} (${diagnostics.length - 1} more nested diagnostics)`,
    diagnostics,
  )
}

// ---------------------------------------------------------------------------
// Exact rational arithmetic (BigInt, always reduced), mirroring clipClock /
// timeRemap conventions so repeated sampling cannot drift.
// ---------------------------------------------------------------------------

interface BigRational {
  readonly n: bigint
  readonly d: bigint
}

function gcdBigInt(left: bigint, right: bigint): bigint {
  let a = left < 0n ? -left : left
  let b = right < 0n ? -right : right
  while (b !== 0n) {
    const next = a % b
    a = b
    b = next
  }
  return a === 0n ? 1n : a
}

function bigRational(numerator: bigint, denominator: bigint): BigRational {
  if (denominator === 0n) throw new Error('rational denominator must not be zero')
  let num = numerator
  let den = denominator
  if (den < 0n) {
    num = -num
    den = -den
  }
  if (num === 0n) return { n: 0n, d: 1n }
  const divisor = gcdBigInt(num, den)
  return { n: num / divisor, d: den / divisor }
}

const bigIntOf = (value: number): BigRational => ({ n: BigInt(value), d: 1n })

function addRational(left: BigRational, right: BigRational): BigRational {
  return bigRational(left.n * right.d + right.n * left.d, left.d * right.d)
}

function subRational(left: BigRational, right: BigRational): BigRational {
  return bigRational(left.n * right.d - right.n * left.d, left.d * right.d)
}

function mulIntRational(value: BigRational, factor: bigint): BigRational {
  return bigRational(value.n * factor, value.d)
}

function divIntRational(value: BigRational, divisor: bigint): BigRational {
  return bigRational(value.n, value.d * divisor)
}

function compareRational(left: BigRational, right: BigRational): number {
  const lhs = left.n * right.d
  const rhs = right.n * left.d
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0
}

/** Exact decimal rational for a finite sample frame (absolute, never accumulated). */
function numberToRational(value: number): BigRational {
  if (!Number.isFinite(value) || value === 0) {
    if (value === 0) return { n: 0n, d: 1n }
    throw new Error(`nested sample frame must be finite; received ${value}`)
  }
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(String(value))
  if (match === null) {
    throw new NestedClipError(
      'nested-invalid-instance',
      `nested sample frame ${value} has no exact rational representation`,
    )
  }
  const [, sign, intPart, fracPart = '', expPart] = match
  const digits = `${intPart}${fracPart}`
  const exponent = (expPart === undefined ? 0 : Number(expPart)) - fracPart.length
  let num = BigInt(`${sign}${digits}`)
  let den = 1n
  if (exponent >= 0) num *= 10n ** BigInt(exponent)
  else den = 10n ** BigInt(-exponent)
  const reduced = bigRational(num, den)
  if (reduced.d > 10n ** 12n) {
    throw new NestedClipError(
      'nested-invalid-instance',
      `nested sample frame ${value} needs a rational denominator beyond 1e12`,
    )
  }
  return reduced
}

function rationalToNumber(value: BigRational): number {
  return Number(value.n) / Number(value.d)
}

function toPublicRational(value: BigRational): Rational {
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER)
  if (value.n > maxSafe || value.n < -maxSafe || value.d > maxSafe) {
    throw new NestedClipError(
      'nested-invalid-instance',
      'nested frame rational exceeds the safe integer range',
    )
  }
  return { numerator: Number(value.n), denominator: Number(value.d) }
}

function publicToBig(value: Rational): BigRational {
  return bigRational(BigInt(value.numerator), BigInt(value.denominator))
}

function cloneVec3(value: Vec3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function clonePose(pose: LocalPose): LocalPose {
  return {
    position: cloneVec3(pose.position),
    rotation: { ...pose.rotation },
    ...(pose.scale === undefined ? {} : { scale: cloneVec3(pose.scale) }),
  }
}

const byCodeUnit = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0

// ---------------------------------------------------------------------------
// Instance timing resolution + absolute frame mapping.
// ---------------------------------------------------------------------------

interface ResolvedTiming {
  readonly startFrame: number
  readonly trimIn: number
  readonly trimOut: number
  readonly trimLength: number
  readonly rateNumerator: number
  readonly rateDenominator: number
  readonly repeatCount: number
}

function tryResolveTiming(
  instance: ClipInstance,
  sourceClip: AnimationClip,
): { readonly ok: true; readonly timing: ResolvedTiming } | { readonly ok: false; readonly message: string } {
  const fail = (message: string) => ({ ok: false as const, message })
  if (!Number.isSafeInteger(instance.startFrame) || instance.startFrame < 0) {
    return fail(`instance "${instance.id}" startFrame must be a non-negative integer; received ${String(instance.startFrame)}`)
  }
  const trimIn = instance.trimInFrame ?? 0
  const trimOut = instance.trimOutFrame ?? sourceClip.endFrame
  if (!Number.isSafeInteger(trimIn) || trimIn < 0) {
    return fail(`instance "${instance.id}" trimInFrame must be a non-negative integer; received ${String(instance.trimInFrame)}`)
  }
  if (!Number.isSafeInteger(trimOut) || trimOut <= trimIn) {
    return fail(
      `instance "${instance.id}" trim window [${trimIn}, ${String(instance.trimOutFrame ?? trimOut)}) must be non-empty (trimIn < trimOut)`,
    )
  }
  if (trimOut > sourceClip.endFrame) {
    return fail(
      `instance "${instance.id}" trimOutFrame ${trimOut} exceeds source clip "${sourceClip.id}" end frame ${sourceClip.endFrame}`,
    )
  }
  const rate = instance.rate ?? { numerator: 1, denominator: 1 }
  if (
    !Number.isSafeInteger(rate.numerator) ||
    !Number.isSafeInteger(rate.denominator) ||
    rate.numerator <= 0 ||
    rate.denominator <= 0
  ) {
    return fail(
      `instance "${instance.id}" rate must be a positive rational of safe integers; received ${String(rate.numerator)}/${String(rate.denominator)}`,
    )
  }
  const repeatCount = instance.repeatCount ?? 1
  if (!Number.isSafeInteger(repeatCount) || repeatCount < 1 || repeatCount > MAX_NESTED_REPEAT_COUNT) {
    return fail(
      `instance "${instance.id}" repeatCount must be an integer in [1, ${MAX_NESTED_REPEAT_COUNT}]; received ${String(instance.repeatCount)}`,
    )
  }
  return {
    ok: true,
    timing: {
      startFrame: instance.startFrame,
      trimIn,
      trimOut,
      trimLength: trimOut - trimIn,
      rateNumerator: rate.numerator,
      rateDenominator: rate.denominator,
      repeatCount,
    },
  }
}

function fpsPair(
  parentClip: AnimationClip,
  sourceClip: AnimationClip,
  instance: ClipInstance,
): { readonly parentFps: number; readonly sourceFps: number } {
  try {
    return {
      parentFps: resolveClipFps(parentClip),
      sourceFps: resolveClipFps(sourceClip),
    }
  } catch (error) {
    throw new NestedClipError(
      'nested-invalid-instance',
      `instance "${instance.id}" cannot resolve parent/source fps: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function requireTiming(
  instance: ClipInstance,
  sourceClip: AnimationClip,
): ResolvedTiming {
  const resolved = tryResolveTiming(instance, sourceClip)
  if (!resolved.ok) {
    throw new NestedClipError('nested-invalid-instance', resolved.message)
  }
  return resolved.timing
}

/** Parent frames one trimmed play occupies (exact rational). */
function onePlayParentFrames(
  timing: ResolvedTiming,
  parentFps: number,
  sourceFps: number,
): BigRational {
  // L source frames at sourceFps, played at local rate r, occupy
  // L / sourceFps / r seconds = L * parentFps / (sourceFps * r) parent frames.
  return bigRational(
    BigInt(timing.trimLength) * BigInt(parentFps) * BigInt(timing.rateDenominator),
    BigInt(sourceFps) * BigInt(timing.rateNumerator),
  )
}

/** Result of mapping an absolute parent frame through one instance. */
export interface NestedFrameMapping {
  readonly instanceId: string
  readonly sourceClipId: string
  readonly parentFrame: number
  /** Source-clock frame (trim-in aware), fractional when rates differ. */
  readonly sourceFrame: number
  readonly sourceFrameRational: Rational
  readonly repeatIndex: number
  /** True only at the exact terminal frame (source = trim-out). */
  readonly isTerminal: boolean
}

/**
 * Map an absolute parent frame to a source frame through `instance`.
 * Returns null outside the instance span. Half-open repeats: an exact
 * internal boundary is the next repeat's first frame; the exact end is
 * the terminal trim-out frame. Pure: depends only on the absolute frame.
 */
export function mapNestedInstanceFrame(
  parentClip: AnimationClip,
  sourceClip: AnimationClip,
  instance: ClipInstance,
  parentFrame: number,
): NestedFrameMapping | null {
  const timing = requireTiming(instance, sourceClip)
  const { parentFps, sourceFps } = fpsPair(parentClip, sourceClip, instance)
  if (!Number.isFinite(parentFrame)) {
    throw new NestedClipError(
      'nested-invalid-instance',
      `nested sample frame for instance "${instance.id}" must be finite; received ${parentFrame}`,
    )
  }
  const elapsedParent = subRational(numberToRational(parentFrame), bigIntOf(timing.startFrame))
  if (elapsedParent.n < 0n) return null
  // local source elapsed = elapsedParent * sourceFps * rate / parentFps
  const local = divIntRational(
    mulIntRational(mulIntRational(elapsedParent, BigInt(sourceFps)), BigInt(timing.rateNumerator)),
    BigInt(parentFps) * BigInt(timing.rateDenominator),
  )
  const trimLength = BigInt(timing.trimLength)
  const total = trimLength * BigInt(timing.repeatCount)
  const cmpTotal = compareRational(local, bigRational(total, 1n))
  if (cmpTotal > 0) return null
  if (cmpTotal === 0) {
    const source = bigIntOf(timing.trimOut)
    return {
      instanceId: instance.id,
      sourceClipId: sourceClip.id,
      parentFrame,
      sourceFrame: timing.trimOut,
      sourceFrameRational: toPublicRational(source),
      repeatIndex: timing.repeatCount - 1,
      isTerminal: true,
    }
  }
  // Half-open repeat split: q = floor(local / L), remainder in [0, L).
  const repeatIndex = Number(local.n / (local.d * trimLength))
  const remainder = subRational(local, bigRational(BigInt(repeatIndex) * trimLength, 1n))
  const source = addRational(bigIntOf(timing.trimIn), remainder)
  return {
    instanceId: instance.id,
    sourceClipId: sourceClip.id,
    parentFrame,
    sourceFrame: rationalToNumber(source),
    sourceFrameRational: toPublicRational(source),
    repeatIndex,
    isTerminal: false,
  }
}

/** Parent-clock span of one instance (for timeline rows / shot plans). */
export interface NestedInstanceSpan {
  readonly instanceId: string
  readonly sourceClipId: string
  readonly startFrame: number
  readonly startFrameRational: Rational
  /** Exclusive end in parent frames (terminal frame sits exactly here). */
  readonly endFrameExclusive: number
  readonly endFrameExclusiveRational: Rational
  readonly onePlayFrames: number
  readonly onePlayFramesRational: Rational
  /** Internal half-open repeat boundaries (excludes start and terminal). */
  readonly repeatBoundaries: readonly {
    readonly repeatIndex: number
    readonly parentFrame: number
    readonly parentFrameRational: Rational
  }[]
  readonly trimInFrame: number
  readonly trimOutFrame: number
  readonly rate: Rational
  readonly repeatCount: number
}

export function nestedInstanceSpan(
  parentClip: AnimationClip,
  sourceClip: AnimationClip,
  instance: ClipInstance,
): NestedInstanceSpan {
  const timing = requireTiming(instance, sourceClip)
  const { parentFps, sourceFps } = fpsPair(parentClip, sourceClip, instance)
  const onePlay = onePlayParentFrames(timing, parentFps, sourceFps)
  const start = bigIntOf(timing.startFrame)
  const boundaries: NestedInstanceSpan['repeatBoundaries'][number][] = []
  for (let k = 1; k < timing.repeatCount; k += 1) {
    const at = addRational(start, mulIntRational(onePlay, BigInt(k)))
    boundaries.push({
      repeatIndex: k,
      parentFrame: rationalToNumber(at),
      parentFrameRational: toPublicRational(at),
    })
  }
  const end = addRational(start, mulIntRational(onePlay, BigInt(timing.repeatCount)))
  return {
    instanceId: instance.id,
    sourceClipId: sourceClip.id,
    startFrame: timing.startFrame,
    startFrameRational: toPublicRational(start),
    endFrameExclusive: rationalToNumber(end),
    endFrameExclusiveRational: toPublicRational(end),
    onePlayFrames: rationalToNumber(onePlay),
    onePlayFramesRational: toPublicRational(onePlay),
    repeatBoundaries: boundaries,
    trimInFrame: timing.trimIn,
    trimOutFrame: timing.trimOut,
    rate: { numerator: timing.rateNumerator, denominator: timing.rateDenominator },
    repeatCount: timing.repeatCount,
  }
}

/**
 * Direct instance spans of `parentClip` in its own clock (timeline
 * navigation / shot-plan rows). Recursive occurrences are in the expansion
 * plan (`expandedInstances[].span`, in the immediate parent's clock).
 */
export function nestedInstanceSpans(
  parentClip: AnimationClip,
  clipsById: ReadonlyMap<string, AnimationClip>,
): NestedInstanceSpan[] {
  return (parentClip.instances ?? []).map((instance) => {
    const source = clipsById.get(instance.sourceClipId)
    if (source === undefined) {
      throw new NestedClipError(
        'nested-unresolved-source',
        `clip "${parentClip.id}" instance "${instance.id}" references unknown source clip "${instance.sourceClipId}"`,
        [
          diagnostic(
            'nested-unresolved-source',
            `clip "${parentClip.id}" instance "${instance.id}" references unknown source clip "${instance.sourceClipId}"`,
            { clipId: parentClip.id, instanceId: instance.id, sourceClipId: instance.sourceClipId },
          ),
        ],
      )
    }
    return nestedInstanceSpan(parentClip, source, instance)
  })
}

// ---------------------------------------------------------------------------
// Clone / remap records.
// ---------------------------------------------------------------------------

/** Deep-copy one instance record (rate object included; no shared refs). */
export function cloneNestedInstance(
  instance: ClipInstance,
  sourceRemap?: ReadonlyMap<string, string>,
): ClipInstance {
  return {
    id: instance.id,
    sourceClipId: sourceRemap?.get(instance.sourceClipId) ?? instance.sourceClipId,
    startFrame: instance.startFrame,
    ...(instance.trimInFrame === undefined ? {} : { trimInFrame: instance.trimInFrame }),
    ...(instance.trimOutFrame === undefined ? {} : { trimOutFrame: instance.trimOutFrame }),
    ...(instance.rate === undefined
      ? {}
      : { rate: { numerator: instance.rate.numerator, denominator: instance.rate.denominator } }),
    ...(instance.repeatCount === undefined ? {} : { repeatCount: instance.repeatCount }),
    ...(instance.name === undefined ? {} : { name: instance.name }),
  }
}

/**
 * Deep-copy an instance list, remapping source ids through `sourceRemap`
 * when present (clone-a-clip-set policy: instances of a cloned parent
 * follow their sources to the clones; unmapped sources stay shared).
 */
export function cloneNestedInstances(
  instances: readonly ClipInstance[],
  sourceRemap?: ReadonlyMap<string, string>,
): ClipInstance[] {
  return instances.map((instance) => cloneNestedInstance(instance, sourceRemap))
}

/** Retarget instance source ids (pure; input not modified). */
export function remapNestedInstanceSourceIds(
  instances: readonly ClipInstance[],
  sourceRemap: ReadonlyMap<string, string>,
): ClipInstance[] {
  return cloneNestedInstances(instances, sourceRemap)
}

/** A clip with its instance list replaced (omitted when empty); pure. */
export function withNestedInstances(
  clip: AnimationClip,
  instances: readonly ClipInstance[],
): AnimationClip {
  const cloned = cloneNestedInstances(instances)
  if (cloned.length === 0) {
    const { instances: _dropped, ...rest } = clip
    void _dropped
    return rest
  }
  return { ...clip, instances: cloned }
}

/** Build an id -> clip map (later duplicate ids win; validation owns that). */
export function nestedClipsById(
  clips: readonly AnimationClip[],
): ReadonlyMap<string, AnimationClip> {
  return new Map(clips.map((clip) => [clip.id, clip]))
}

// ---------------------------------------------------------------------------
// Expansion plan: cycles, unresolved, depth/budget pre-expansion, conflicts.
// ---------------------------------------------------------------------------

export interface NestedExpansionBudgets {
  readonly maxDepth?: number
  readonly maxExpandedInstances?: number
  readonly maxSampledChannels?: number
}

export interface NestedPlanOptions {
  readonly budgets?: NestedExpansionBudgets
  readonly registry?: PropertyRegistry
  readonly soloLayerIds?: readonly string[]
}

export interface ExpandedNestedInstance {
  readonly instance: ClipInstance
  readonly parentClipId: string
  readonly sourceClipId: string
  /** 1 for direct instances of the root, 2 for their sources, ... */
  readonly depth: number
  readonly instancePath: readonly string[]
  readonly clipPath: readonly string[]
  readonly span: NestedInstanceSpan
  readonly poseChannels: readonly string[]
  readonly propertyChannels: readonly string[]
  readonly steppedPropertyChannels: readonly string[]
}

export interface NestedPropertyChannel {
  readonly targetKind: PropertyTargetKind
  readonly targetId: string
  readonly property: string
}

export interface NestedExpansionPlan {
  readonly rootClipId: string
  readonly ok: boolean
  readonly diagnostics: readonly NestedDiagnostic[]
  readonly expandedInstances: readonly ExpandedNestedInstance[]
  readonly maxDepthFound: number
  readonly estimatedExpandedInstances: number
  readonly estimatedSampledChannels: number
  /** Union of composed pose channels over the whole expansion (sorted). */
  readonly poseChannels: readonly string[]
  readonly propertyChannels: readonly NestedPropertyChannel[]
}

interface OccurrenceChannels {
  readonly pose: Set<string>
  readonly property: Set<string>
  readonly stepped: Set<string>
  /** Occurrence-weighted channel count (own distinct + children, recursive). */
  readonly count: number
}

function isSteppedChannel(
  track: { readonly targetKind: PropertyTargetKind; readonly property: string },
  registry: PropertyRegistry | undefined,
): boolean {
  return propertyDescriptorFor(track.targetKind, track.property, registry)?.interpolation === 'stepped'
}

function ownChannelsOf(
  clip: AnimationClip,
  effectiveLayers: readonly ReturnType<typeof effectiveAnimationLayers>[number][],
  registry: PropertyRegistry | undefined,
): { readonly pose: Set<string>; readonly property: Set<string>; readonly stepped: Set<string>; readonly count: number } {
  const pose = new Set<string>()
  const property = new Set<string>()
  for (const track of clip.tracks ?? []) pose.add(track.nodeId)
  for (const track of clip.propertyTracks ?? []) {
    property.add(propertyTrackIdentity(track))
  }
  for (const layer of effectiveLayers) {
    for (const track of layer.tracks ?? []) pose.add(track.nodeId)
    for (const track of layer.propertyTracks ?? []) property.add(propertyTrackIdentity(track))
  }
  const stepped = new Set<string>()
  const consider = (track: { readonly targetKind: PropertyTargetKind; readonly targetId: string; readonly property: string }) => {
    if (isSteppedChannel(track, registry)) stepped.add(propertyTrackIdentity(track))
  }
  for (const track of clip.propertyTracks ?? []) consider(track)
  for (const layer of effectiveLayers) {
    for (const track of layer.propertyTracks ?? []) consider(track)
  }
  return { pose, property, stepped, count: pose.size + property.size }
}

/**
 * Plan (preflight) the full nested expansion of `rootClip` without sampling
 * anything. Never throws for domain problems: every refusal is a coded
 * diagnostic. Traversal stops expanding past the instance budget cap so a
 * pathological tree is refused pre-expansion instead of materialised.
 */
export function planNestedExpansion(
  clipsById: ReadonlyMap<string, AnimationClip>,
  rootClip: AnimationClip,
  options: NestedPlanOptions = {},
): NestedExpansionPlan {
  const registry = options.registry ?? PROPERTY_LANE_REGISTRY
  const maxDepth = options.budgets?.maxDepth ?? MAX_NESTED_DEPTH
  const maxExpanded = options.budgets?.maxExpandedInstances ?? MAX_NESTED_EXPANDED_INSTANCES
  const maxChannels = options.budgets?.maxSampledChannels ?? MAX_NESTED_SAMPLED_CHANNELS
  const diagnostics: NestedDiagnostic[] = []
  const expanded: ExpandedNestedInstance[] = []
  let expandedCount = 0
  let maxDepthFound = 0
  let budgetReported = false

  const reportBudget = (): void => {
    if (budgetReported) return
    budgetReported = true
    diagnostics.push(
      diagnostic(
        'nested-budget-exceeded',
        `nested expansion of clip "${rootClip.id}" exceeds the expanded-instance budget of ${maxExpanded} (pre-expansion refusal; no samples were taken)`,
        { clipId: rootClip.id },
      ),
    )
  }

  const build = (
    clip: AnimationClip,
    depth: number,
    clipPath: readonly string[],
    instancePath: readonly string[],
    isRoot: boolean,
  ): OccurrenceChannels => {
    const layers = effectiveAnimationLayers(clip, {
      ...(isRoot && options.soloLayerIds !== undefined && options.soloLayerIds.length > 0
        ? { soloLayerIds: options.soloLayerIds }
        : {}),
    })
    const own = ownChannelsOf(clip, layers, registry)
    // Layer-internal ownership (M06 rules) inside every expanded clip.
    for (const problem of animationLayerOwnershipProblems(clip.layers ?? [], registry)) {
      diagnostics.push(
        diagnostic('nested-channel-conflict', `clip "${clip.id}": ${problem}`, { clipId: clip.id }),
      )
    }
    const baseStepped = new Set<string>()
    for (const track of clip.propertyTracks ?? []) {
      if (isSteppedChannel(track, registry)) baseStepped.add(propertyTrackIdentity(track))
    }
    const layerStepped = new Set<string>()
    for (const layer of layers) {
      for (const track of layer.propertyTracks ?? []) {
        if (isSteppedChannel(track, registry)) layerStepped.add(propertyTrackIdentity(track))
      }
    }

    const pose = new Set(own.pose)
    const property = new Set(own.property)
    const stepped = new Set(own.stepped)
    let count = own.count

    const instances = clip.instances ?? []
    if (instances.length > MAX_NESTED_INSTANCES_PER_CLIP) {
      diagnostics.push(
        diagnostic(
          'nested-budget-exceeded',
          `clip "${clip.id}" carries ${instances.length} nested instances, exceeding the per-clip budget of ${MAX_NESTED_INSTANCES_PER_CLIP}`,
          { clipId: clip.id },
        ),
      )
    }

    interface ChildOccurrence {
      readonly instance: ClipInstance
      readonly span: NestedInstanceSpan
      readonly channels: OccurrenceChannels
    }
    const children: ChildOccurrence[] = []
    const seenInstanceIds = new Set<string>()

    for (const instance of instances) {
      const at = { clipId: clip.id, instanceId: instance.id, sourceClipId: instance.sourceClipId }
      if (typeof instance.id !== 'string' || instance.id.trim().length === 0) {
        diagnostics.push(diagnostic('nested-invalid-instance', `clip "${clip.id}" has a nested instance with an empty id`, { clipId: clip.id }))
        continue
      }
      if (seenInstanceIds.has(instance.id)) {
        diagnostics.push(diagnostic('nested-invalid-instance', `clip "${clip.id}" repeats nested instance id "${instance.id}"`, at))
        continue
      }
      seenInstanceIds.add(instance.id)
      if (typeof instance.sourceClipId !== 'string' || instance.sourceClipId.trim().length === 0) {
        diagnostics.push(diagnostic('nested-invalid-instance', `clip "${clip.id}" instance "${instance.id}" has an empty sourceClipId`, at))
        continue
      }
      if (clipPath.includes(instance.sourceClipId)) {
        const cycle = [...clipPath, instance.sourceClipId]
        diagnostics.push(
          diagnostic(
            'nested-cycle',
            `nested clip cycle detected: ${cycle.join(' -> ')} (instance "${instance.id}" on clip "${clip.id}" would re-enter "${instance.sourceClipId}")`,
            { ...at, path: cycle },
          ),
        )
        continue
      }
      const source = clipsById.get(instance.sourceClipId)
      if (source === undefined) {
        diagnostics.push(
          diagnostic(
            'nested-unresolved-source',
            `clip "${clip.id}" instance "${instance.id}" references unknown source clip "${instance.sourceClipId}"`,
            at,
          ),
        )
        continue
      }
      if (depth + 1 > maxDepth) {
        diagnostics.push(
          diagnostic(
            'nested-depth-exceeded',
            `clip "${clip.id}" instance "${instance.id}" would nest to depth ${depth + 1}, exceeding the depth cap of ${maxDepth} (source "${source.id}")`,
            { ...at, path: [...clipPath, source.id] },
          ),
        )
        continue
      }
      const timing = tryResolveTiming(instance, source)
      if (!timing.ok) {
        diagnostics.push(diagnostic('nested-invalid-instance', timing.message, at))
        continue
      }
      let span: NestedInstanceSpan
      try {
        span = nestedInstanceSpan(clip, source, instance)
      } catch (error) {
        diagnostics.push(
          diagnostic(
            'nested-invalid-instance',
            error instanceof Error ? error.message : String(error),
            at,
          ),
        )
        continue
      }
      if (compareRational(publicToBig(span.endFrameExclusiveRational), bigIntOf(clip.endFrame)) > 0) {
        diagnostics.push(
          diagnostic(
            'nested-invalid-instance',
            `clip "${clip.id}" instance "${instance.id}" (${source.id}) ends at parent frame ${span.endFrameExclusive}, beyond the parent end frame ${clip.endFrame}; instances must lie inside their parent clip`,
            at,
          ),
        )
      }
      if (expandedCount >= maxExpanded) {
        reportBudget()
        continue
      }
      expandedCount += 1
      maxDepthFound = Math.max(maxDepthFound, depth + 1)
      // Reserve the pre-order slot before recursing so the plan reads
      // parent instance, then its descendants (timeline-row order).
      const expandedIndex = expanded.length
      expanded.push(null as unknown as ExpandedNestedInstance)
      const childChannels = build(
        source,
        depth + 1,
        [...clipPath, source.id],
        [...instancePath, instance.id],
        false,
      )
      expanded[expandedIndex] = {
        instance,
        parentClipId: clip.id,
        sourceClipId: source.id,
        depth: depth + 1,
        instancePath: [...instancePath, instance.id],
        clipPath: [...clipPath, source.id],
        span,
        poseChannels: [...childChannels.pose].sort(byCodeUnit),
        propertyChannels: [...childChannels.property].sort(byCodeUnit),
        steppedPropertyChannels: [...childChannels.stepped].sort(byCodeUnit),
      }
      children.push({ instance, span, channels: childChannels })
      for (const channel of childChannels.pose) pose.add(channel)
      for (const channel of childChannels.property) property.add(channel)
      for (const channel of childChannels.stepped) stepped.add(channel)
      count += childChannels.count
    }

    // Static concurrent-writer conflicts inside this clip occurrence.
    for (let i = 0; i < children.length; i += 1) {
      const left = children[i]
      // Stepped ownership: a nested stepped writer blocks base/layer owners.
      for (const channel of left.channels.stepped) {
        if (baseStepped.has(channel)) {
          diagnostics.push(
            diagnostic(
              'nested-channel-conflict',
              `clip "${clip.id}" instance "${left.instance.id}" writes stepped channel ${channel} that the base tracks also own; stepped ownership is exclusive across nesting (M06 rule)`,
              { clipId: clip.id, instanceId: left.instance.id, sourceClipId: left.instance.sourceClipId, channel: `property:${channel}` },
            ),
          )
        }
        if (layerStepped.has(channel)) {
          diagnostics.push(
            diagnostic(
              'nested-channel-conflict',
              `clip "${clip.id}" instance "${left.instance.id}" writes stepped channel ${channel} that an animation layer also owns; stepped ownership is exclusive across nesting (M06 rule)`,
              { clipId: clip.id, instanceId: left.instance.id, sourceClipId: left.instance.sourceClipId, channel: `property:${channel}` },
            ),
          )
        }
      }
      for (let j = i + 1; j < children.length; j += 1) {
        const right = children[j]
        const overlaps =
          compareRational(publicToBig(left.span.startFrameRational), publicToBig(right.span.endFrameExclusiveRational)) < 0 &&
          compareRational(publicToBig(right.span.startFrameRational), publicToBig(left.span.endFrameExclusiveRational)) < 0
        if (!overlaps) continue
        for (const channel of left.channels.pose) {
          if (right.channels.pose.has(channel)) {
            diagnostics.push(
              diagnostic(
                'nested-channel-conflict',
                `clip "${clip.id}" instances "${left.instance.id}" and "${right.instance.id}" concurrently write pose channel "${channel}" over overlapping parent frames [${left.span.startFrame}, ${left.span.endFrameExclusive}) / [${right.span.startFrame}, ${right.span.endFrameExclusive}); concurrent nested writers are rejected instead of picking a silent winner`,
                { clipId: clip.id, instanceId: left.instance.id, sourceClipId: left.instance.sourceClipId, channel: `pose:${channel}` },
              ),
            )
          }
        }
        for (const channel of left.channels.property) {
          if (right.channels.property.has(channel)) {
            diagnostics.push(
              diagnostic(
                'nested-channel-conflict',
                `clip "${clip.id}" instances "${left.instance.id}" and "${right.instance.id}" concurrently write property channel ${channel} over overlapping parent frames; concurrent nested writers are rejected instead of picking a silent winner`,
                { clipId: clip.id, instanceId: left.instance.id, sourceClipId: left.instance.sourceClipId, channel: `property:${channel}` },
              ),
            )
          }
        }
      }
    }

    return { pose, property, stepped, count }
  }

  const rootChannels = build(rootClip, 0, [rootClip.id], [], true)

  if (rootChannels.count > maxChannels && !diagnostics.some((d) => d.code === 'nested-budget-exceeded')) {
    diagnostics.push(
      diagnostic(
        'nested-budget-exceeded',
        `nested expansion of clip "${rootClip.id}" samples ${rootChannels.count} channels (occurrence-weighted), exceeding the sampled-channel budget of ${maxChannels} (pre-expansion refusal; no samples were taken)`,
        { clipId: rootClip.id },
      ),
    )
  }

  const propertyChannels: NestedPropertyChannel[] = [...rootChannels.property]
    .map((identity) => {
      const parsed = JSON.parse(identity) as [string, string, string]
      return { targetKind: parsed[0] as PropertyTargetKind, targetId: parsed[1], property: parsed[2] }
    })
    .sort(
      (left, right) =>
        byCodeUnit(left.targetKind, right.targetKind) ||
        byCodeUnit(left.targetId, right.targetId) ||
        byCodeUnit(left.property, right.property),
    )

  return {
    rootClipId: rootClip.id,
    ok: diagnostics.length === 0,
    diagnostics,
    expandedInstances: expanded,
    maxDepthFound,
    estimatedExpandedInstances: expandedCount,
    estimatedSampledChannels: rootChannels.count,
    poseChannels: [...rootChannels.pose].sort(byCodeUnit),
    propertyChannels,
  }
}

// ---------------------------------------------------------------------------
// Delete policy / references.
// ---------------------------------------------------------------------------

export interface NestedInstanceReference {
  readonly clipId: string
  readonly instanceId: string
  readonly sourceClipId: string
  readonly startFrame: number
}

/** Direct references: clips whose instance list names `sourceClipId`. */
export function nestedInstanceReferences(
  clips: readonly AnimationClip[],
  sourceClipId: string,
): NestedInstanceReference[] {
  const references: NestedInstanceReference[] = []
  for (const clip of clips) {
    for (const instance of clip.instances ?? []) {
      if (instance.sourceClipId === sourceClipId) {
        references.push({
          clipId: clip.id,
          instanceId: instance.id,
          sourceClipId,
          startFrame: instance.startFrame,
        })
      }
    }
  }
  return references
}

/**
 * Delete-policy diagnostics: non-empty means deleting `sourceClipId` is
 * refused while those instances exist (remove the instances or bake the
 * parents first). This is the warn/refuse decision future clip-deletion
 * wiring must consult; the evaluator itself refuses scrub when a source
 * is nevertheless missing.
 */
export function nestedDeletionDiagnostics(
  clips: readonly AnimationClip[],
  sourceClipId: string,
): NestedDiagnostic[] {
  const references = nestedInstanceReferences(clips, sourceClipId)
  if (references.length === 0) return []
  const names = references.map((ref) => `clip "${ref.clipId}" instance "${ref.instanceId}"`).join(', ')
  return [
    diagnostic(
      'nested-source-in-use',
      `cannot delete source clip "${sourceClipId}": nested instance(s) ${names} reference it; remove those instances or bake the parent clips first (deleting it would leave unresolved nested references that refuse scrub)`,
      { sourceClipId, clipId: references[0].clipId, instanceId: references[0].instanceId },
    ),
  ]
}

/** Throwing form of {@link nestedDeletionDiagnostics}. */
export function assertNestedSourceDeletable(
  clips: readonly AnimationClip[],
  sourceClipId: string,
): void {
  const diagnostics = nestedDeletionDiagnostics(clips, sourceClipId)
  if (diagnostics.length > 0) throwFirst(diagnostics)
}

// ---------------------------------------------------------------------------
// Evaluator (poses / properties / both), injected base samplers.
// ---------------------------------------------------------------------------

export interface NestedEvaluationContext {
  readonly document: ProjectDocument
  readonly clipsById: ReadonlyMap<string, AnimationClip>
  /** Sample ONLY a clip's own base pose tracks at a clip-local frame. */
  readonly sampleBasePoses: (clip: AnimationClip, frame: number) => ReadonlyMap<string, LocalPose>
  /** Sample ONLY a clip's own base property lanes at a clip-local frame. */
  readonly sampleBaseProperties: (clip: AnimationClip, frame: number) => SampledPropertyOverlay
  readonly registry?: PropertyRegistry
  readonly targetExists?: (targetKind: PropertyTargetKind, targetId: string) => boolean
  /** Rest pose lookup (bake fill for inactive frames). */
  readonly restPoseForNode?: (nodeId: string) => LocalPose | null
  readonly soloLayerIds?: readonly string[]
  readonly disableAnimationLayers?: boolean
  readonly budgets?: NestedExpansionBudgets
}

export interface NestedEvaluationOptions {
  readonly mode?: 'both' | 'poses' | 'properties'
  readonly budgets?: NestedExpansionBudgets
  readonly registry?: PropertyRegistry
  readonly soloLayerIds?: readonly string[]
  readonly disableAnimationLayers?: boolean
}

export interface NestedEvaluationResult {
  readonly poses: ReadonlyMap<string, LocalPose>
  readonly properties: SampledPropertyOverlay
  /** Instance paths (joined with `/`) evaluated active at the frame. */
  readonly appliedInstancePaths: readonly string[]
}

function sortPropertyEntries(entries: readonly SampledPropertyEntry[]): SampledPropertyEntry[] {
  return [...entries].sort(
    (left, right) =>
      byCodeUnit(left.targetKind, right.targetKind) ||
      byCodeUnit(left.targetId, right.targetId) ||
      byCodeUnit(left.property, right.property),
  )
}

/**
 * Evaluate a clip (root: usually the parent) at an absolute frame in its
 * own clock: nested instances first, then base, then layers, recursively.
 * Throws {@link NestedClipError} with the plan diagnostics when the
 * expansion is invalid (cycle/unresolved/budget/conflict). Pure.
 */
export function evaluateNestedClip(
  context: NestedEvaluationContext,
  rootClip: AnimationClip,
  frame: number,
  options: NestedEvaluationOptions = {},
): NestedEvaluationResult {
  const mode = options.mode ?? 'both'
  const includePoses = mode !== 'properties'
  const includeProperties = mode !== 'poses'
  const registry = options.registry ?? context.registry
  const soloLayerIds = options.soloLayerIds ?? context.soloLayerIds
  const disableLayers = options.disableAnimationLayers ?? context.disableAnimationLayers ?? false
  const plan = planNestedExpansion(context.clipsById, rootClip, {
    budgets: options.budgets ?? context.budgets,
    ...(registry === undefined ? {} : { registry }),
    ...(soloLayerIds === undefined ? {} : { soloLayerIds }),
  })
  if (!plan.ok) {
    throw new NestedClipError(
      plan.diagnostics[0].code,
      `invalid nested expansion of clip "${rootClip.id}": ${plan.diagnostics.map((d) => d.message).join('; ')}`,
      plan.diagnostics,
    )
  }

  const applied: string[] = []

  const evaluateClip = (
    clip: AnimationClip,
    localFrame: number,
    depth: number,
    instancePath: readonly string[],
  ): { readonly poses: Map<string, LocalPose>; readonly properties: Map<string, SampledPropertyEntry> } => {
    const mergedPoses = new Map<string, LocalPose>()
    const poseWriter = new Map<string, string>()
    const mergedProperties = new Map<string, SampledPropertyEntry>()
    const propertyWriter = new Map<string, string>()

    interface InstanceResult {
      readonly instance: ClipInstance
      readonly sub: ReturnType<typeof evaluateClip>
    }
    const terminal: InstanceResult[] = []
    const active: InstanceResult[] = []
    for (const instance of clip.instances ?? []) {
      const source = context.clipsById.get(instance.sourceClipId)
      if (source === undefined) continue // plan already proved resolved
      const mapping = mapNestedInstanceFrame(clip, source, instance, localFrame)
      if (mapping === null) continue
      applied.push([...instancePath, instance.id].join('/'))
      const sub = evaluateClip(source, mapping.sourceFrame, depth + 1, [...instancePath, instance.id])
      ;(mapping.isTerminal ? terminal : active).push({ instance, sub })
    }

    // Terminal tier first: at an exact seam an incoming active instance
    // wins over an outgoing instance's terminal frame (documented above).
    // Conflicts are only within a tier — the writer map records
    // `${tier}:${instanceId}` so an active writer may supersede a
    // terminal one at the seam without being named a concurrent writer.
    const mergeTier = (results: readonly InstanceResult[], tier: 'terminal' | 'active'): void => {
      for (const { instance, sub } of results) {
        if (includePoses) {
          for (const [nodeId, pose] of sub.poses) {
            const existing = poseWriter.get(nodeId)
            if (existing !== undefined && existing !== `${tier}:${instance.id}` && existing.startsWith(`${tier}:`)) {
              throw new NestedClipError(
                'nested-channel-conflict',
                `clip "${clip.id}": nested instances "${existing.slice(tier.length + 1)}" and "${instance.id}" concurrently write pose channel "${nodeId}" at frame ${localFrame}`,
              )
            }
            poseWriter.set(nodeId, `${tier}:${instance.id}`)
            mergedPoses.set(nodeId, clonePose(pose))
          }
        }
        if (includeProperties) {
          for (const [identity, entry] of sub.properties) {
            const existing = propertyWriter.get(identity)
            if (existing !== undefined && existing !== `${tier}:${instance.id}` && existing.startsWith(`${tier}:`)) {
              throw new NestedClipError(
                'nested-channel-conflict',
                `clip "${clip.id}": nested instances "${existing.slice(tier.length + 1)}" and "${instance.id}" concurrently write property channel ${identity} at frame ${localFrame}`,
              )
            }
            propertyWriter.set(identity, `${tier}:${instance.id}`)
            mergedProperties.set(identity, { ...entry, value: clonePropertyValue(entry.value) })
          }
        }
      }
    }
    mergeTier(terminal, 'terminal')
    mergeTier(active, 'active')

    // Base overwrites the nested substrate channel-by-channel.
    if (includePoses) {
      for (const [nodeId, pose] of context.sampleBasePoses(clip, localFrame)) {
        mergedPoses.set(nodeId, clonePose(pose))
      }
    }
    if (includeProperties) {
      const base = context.sampleBaseProperties(clip, localFrame)
      for (const entry of base.values) {
        mergedProperties.set(propertyTrackIdentity(entry), {
          ...entry,
          value: clonePropertyValue(entry.value),
        })
      }
    }

    const layerOptions = {
      ...(depth === 0 && soloLayerIds !== undefined && soloLayerIds.length > 0
        ? { soloLayerIds }
        : {}),
      ...(registry === undefined ? {} : { registry }),
      ...(context.targetExists === undefined ? {} : { targetExists: context.targetExists }),
    }

    let poses = mergedPoses
    if (includePoses && !disableLayers && (clip.layers?.length ?? 0) > 0) {
      poses = new Map(
        applyAnimationLayersToPoses(context.document, clip, localFrame, mergedPoses, layerOptions).poses,
      )
    }
    let properties = mergedProperties
    if (includeProperties && !disableLayers && (clip.layers?.length ?? 0) > 0) {
      const layered = applyAnimationLayersToProperties(
        context.document,
        clip,
        localFrame,
        { frame: localFrame, values: sortPropertyEntries([...mergedProperties.values()]) },
        layerOptions,
      )
      properties = new Map(
        layered.overlay.values.map((entry) => [propertyTrackIdentity(entry), entry] as const),
      )
    }
    return { poses, properties }
  }

  const result = evaluateClip(rootClip, frame, 0, [])
  return {
    poses: result.poses,
    properties: {
      frame,
      values: includeProperties ? sortPropertyEntries([...result.properties.values()]) : [],
    },
    appliedInstancePaths: applied,
  }
}

// ---------------------------------------------------------------------------
// Readback: effective sample of one instance at a parent frame.
// ---------------------------------------------------------------------------

export interface NestedInstanceReadback {
  readonly instanceId: string
  readonly sourceClipId: string
  readonly active: boolean
  readonly isTerminal: boolean
  readonly repeatIndex: number | null
  readonly parentFrame: number
  readonly sourceFrame: number | null
  readonly sourceFrameRational: Rational | null
  readonly poses: ReadonlyMap<string, LocalPose>
  readonly properties: SampledPropertyOverlay
}

/**
 * Effective nested sample for one DIRECT instance of `rootClip` at an
 * absolute parent frame, including the source frame mapping. Inactive
 * instances read back empty (never a substituted rest sample).
 */
export function readbackNestedInstance(
  context: NestedEvaluationContext,
  rootClip: AnimationClip,
  instanceId: string,
  parentFrame: number,
): NestedInstanceReadback {
  const instance = (rootClip.instances ?? []).find((candidate) => candidate.id === instanceId)
  if (instance === undefined) {
    throw new NestedClipError(
      'nested-unknown-instance',
      `clip "${rootClip.id}" has no direct nested instance "${instanceId}"`,
    )
  }
  const plan = planNestedExpansion(context.clipsById, rootClip, {
    budgets: context.budgets,
    ...(context.registry === undefined ? {} : { registry: context.registry }),
    ...(context.soloLayerIds === undefined ? {} : { soloLayerIds: context.soloLayerIds }),
  })
  if (!plan.ok) {
    throw new NestedClipError(
      plan.diagnostics[0].code,
      `invalid nested expansion of clip "${rootClip.id}": ${plan.diagnostics.map((d) => d.message).join('; ')}`,
      plan.diagnostics,
    )
  }
  const source = context.clipsById.get(instance.sourceClipId)
  if (source === undefined) {
    throw new NestedClipError(
      'nested-unresolved-source',
      `clip "${rootClip.id}" instance "${instance.id}" references unknown source clip "${instance.sourceClipId}"`,
    )
  }
  const mapping = mapNestedInstanceFrame(rootClip, source, instance, parentFrame)
  if (mapping === null) {
    return {
      instanceId: instance.id,
      sourceClipId: source.id,
      active: false,
      isTerminal: false,
      repeatIndex: null,
      parentFrame,
      sourceFrame: null,
      sourceFrameRational: null,
      poses: new Map(),
      properties: { frame: parentFrame, values: [] },
    }
  }
  const sub = evaluateNestedClip(context, source, mapping.sourceFrame, {
    mode: 'both',
    soloLayerIds: [],
  })
  return {
    instanceId: instance.id,
    sourceClipId: source.id,
    active: !mapping.isTerminal,
    isTerminal: mapping.isTerminal,
    repeatIndex: mapping.repeatIndex,
    parentFrame,
    sourceFrame: mapping.sourceFrame,
    sourceFrameRational: mapping.sourceFrameRational,
    poses: sub.poses,
    properties: sub.properties,
  }
}

// ---------------------------------------------------------------------------
// Event / marker mapping through nesting.
// ---------------------------------------------------------------------------

export interface NestedMarkerCue {
  readonly markerId: string
  readonly name: string
  readonly sourceClipId: string
  readonly instancePath: readonly string[]
  readonly parentFrame: number
  readonly parentFrameRational: Rational
  readonly repeatIndex: number
  readonly isTerminal: boolean
  /** Frame in the clip that authored the marker (its own clock). */
  readonly sourceFrame: number
}

interface InternalCue extends Omit<NestedMarkerCue, 'parentFrame' | 'parentFrameRational'> {
  readonly clipFrame: BigRational
}

function mapCuesThroughInstance(
  cues: readonly InternalCue[],
  parentClip: AnimationClip,
  sourceClip: AnimationClip,
  instance: ClipInstance,
): InternalCue[] {
  const timing = requireTiming(instance, sourceClip)
  const { parentFps, sourceFps } = fpsPair(parentClip, sourceClip, instance)
  const trimIn = bigIntOf(timing.trimIn)
  const trimOut = bigIntOf(timing.trimOut)
  const start = bigIntOf(timing.startFrame)
  const onePlay = onePlayParentFrames(timing, parentFps, sourceFps)
  const out: InternalCue[] = []
  for (const cue of cues) {
    const markerFrame = cue.clipFrame
    if (compareRational(markerFrame, trimIn) < 0 || compareRational(markerFrame, trimOut) > 0) {
      continue // trimmed away
    }
    if (compareRational(markerFrame, trimOut) === 0) {
      // Trim-out is exclusive per repeat: only the terminal instant fires.
      out.push({
        ...cue,
        clipFrame: addRational(start, mulIntRational(onePlay, BigInt(timing.repeatCount))),
        repeatIndex: timing.repeatCount - 1,
        isTerminal: true,
      })
      continue
    }
    const offset = subRational(markerFrame, trimIn)
    for (let k = 0; k < timing.repeatCount; k += 1) {
      const elapsedSource = addRational(offset, bigRational(BigInt(k) * BigInt(timing.trimLength), 1n))
      // parent elapsed = elapsedSource * parentFps / (sourceFps * rate)
      const parentElapsed = divIntRational(
        mulIntRational(elapsedSource, BigInt(parentFps) * BigInt(timing.rateDenominator)),
        BigInt(sourceFps) * BigInt(timing.rateNumerator),
      )
      out.push({
        ...cue,
        clipFrame: addRational(start, parentElapsed),
        repeatIndex: k,
        isTerminal: false,
      })
    }
  }
  return out
}

function markersInClipClock(
  clip: AnimationClip,
  clipsById: ReadonlyMap<string, AnimationClip>,
  instancePath: readonly string[],
): InternalCue[] {
  const own: InternalCue[] = (clip.markers ?? []).map((marker) => ({
    markerId: marker.id,
    name: marker.name,
    sourceClipId: clip.id,
    instancePath: [...instancePath],
    repeatIndex: 0,
    isTerminal: false,
    sourceFrame: marker.frame,
    clipFrame: bigIntOf(marker.frame),
  }))
  const out: InternalCue[] = [...own]
  for (const instance of clip.instances ?? []) {
    const source = clipsById.get(instance.sourceClipId)
    if (source === undefined) continue // plan refused already at entry
    const sub = markersInClipClock(source, clipsById, [...instancePath, instance.id])
    out.push(...mapCuesThroughInstance(sub, clip, source, instance))
  }
  return out
}

/* ------------------------------------------------------------------------
 * Cue-budget preflight (1.17 wiring): count the repeat-multiplied marker
 * expansion arithmetically BEFORE any cue is materialized. Cues in one
 * clip clock are kept as compressed series (start / stride / repeats /
 * multiplicity): mapping a series through an instance repeat stays O(1)
 * per series instead of O(repeats) per cue, so a combinatorial expansion
 * refuses at the budget without ever generating it.
 * ---------------------------------------------------------------------- */

interface CueFrameSeries {
  readonly start: BigRational
  readonly stride: BigRational
  readonly repeats: number
  readonly mult: number
}

/** Internal guard against series-entry explosion in pathological nesting. */
const MAX_CUE_SERIES_ENTRIES = 65536

function seriesOccurrences(series: readonly CueFrameSeries[]): number {
  let total = 0
  for (const entry of series) total += entry.repeats * entry.mult
  return total
}

function firstIndexAtOrAfter(
  series: CueFrameSeries,
  target: BigRational,
): number {
  // Binary search over the (positive-stride) arithmetic series.
  let lo = 0
  let hi = series.repeats
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2)
    const frame = addRational(series.start, mulIntRational(series.stride, BigInt(mid)))
    if (compareRational(frame, target) < 0) lo = mid + 1
    else hi = mid
  }
  return lo
}

function mapCueSeriesThroughInstance(
  seriesList: readonly CueFrameSeries[],
  parentClip: AnimationClip,
  sourceClip: AnimationClip,
  instance: ClipInstance,
): CueFrameSeries[] {
  const timing = requireTiming(instance, sourceClip)
  const { parentFps, sourceFps } = fpsPair(parentClip, sourceClip, instance)
  const trimIn = bigIntOf(timing.trimIn)
  const trimOut = bigIntOf(timing.trimOut)
  const start = bigIntOf(timing.startFrame)
  const onePlay = onePlayParentFrames(timing, parentFps, sourceFps)
  const scaleNum = BigInt(parentFps) * BigInt(timing.rateDenominator)
  const scaleDen = BigInt(sourceFps) * BigInt(timing.rateNumerator)
  const applyScale = (value: BigRational): BigRational =>
    divIntRational(mulIntRational(value, scaleNum), scaleDen)
  const zero = bigIntOf(0)
  const out: CueFrameSeries[] = []
  const push = (entry: CueFrameSeries): void => {
    out.push(entry)
    if (out.length > MAX_CUE_SERIES_ENTRIES) {
      throw new NestedClipError(
        'nested-budget-exceeded',
        `nested marker expansion of clip "${parentClip.id}" exceeds the cue series budget`,
      )
    }
  }
  for (const series of seriesList) {
    const mult = series.mult
    if (compareRational(series.stride, zero) === 0) {
      // Single frame (possibly repeated by an earlier zero-length play).
      const frame = series.start
      const occurrenceMult = mult * series.repeats
      if (compareRational(frame, trimIn) < 0 || compareRational(frame, trimOut) > 0) {
        continue
      }
      if (compareRational(frame, trimOut) === 0) {
        push({
          start: addRational(start, mulIntRational(onePlay, BigInt(timing.repeatCount))),
          stride: zero,
          repeats: 1,
          mult: occurrenceMult,
        })
        continue
      }
      push({
        start: addRational(start, applyScale(subRational(frame, trimIn))),
        stride: onePlay,
        repeats: timing.repeatCount,
        mult: occurrenceMult,
      })
      continue
    }
    // Arithmetic series: in-trim indices are contiguous; the trim-out
    // index (if any) fires once at the terminal frame.
    const lo = firstIndexAtOrAfter(series, trimIn)
    const hi = firstIndexAtOrAfter(series, trimOut)
    let terminalIndex: number | undefined
    if (hi < series.repeats) {
      const frameAtHi = addRational(series.start, mulIntRational(series.stride, BigInt(hi)))
      if (compareRational(frameAtHi, trimOut) === 0) terminalIndex = hi
    }
    const inRangeEnd = terminalIndex ?? hi
    if (inRangeEnd > lo) {
      const firstFrame = addRational(
        series.start,
        mulIntRational(series.stride, BigInt(lo)),
      )
      const baseOffset = subRational(firstFrame, trimIn)
      for (let k = 0; k < timing.repeatCount; k += 1) {
        const elapsed = addRational(
          baseOffset,
          bigRational(BigInt(k) * BigInt(timing.trimLength), 1n),
        )
        push({
          start: addRational(start, applyScale(elapsed)),
          stride: applyScale(series.stride),
          repeats: inRangeEnd - lo,
          mult,
        })
      }
    }
    if (terminalIndex !== undefined) {
      push({
        start: addRational(start, mulIntRational(onePlay, BigInt(timing.repeatCount))),
        stride: zero,
        repeats: 1,
        mult,
      })
    }
  }
  return out
}

function cueSeriesInClipClock(
  clip: AnimationClip,
  clipsById: ReadonlyMap<string, AnimationClip>,
  instancePath: readonly string[],
): CueFrameSeries[] {
  const out: CueFrameSeries[] = (clip.markers ?? []).map((marker) => ({
    start: bigIntOf(marker.frame),
    stride: bigIntOf(0),
    repeats: 1,
    mult: 1,
  }))
  for (const instance of clip.instances ?? []) {
    const source = clipsById.get(instance.sourceClipId)
    if (source === undefined) continue // plan refused already at entry
    const sub = cueSeriesInClipClock(source, clipsById, [...instancePath, instance.id])
    out.push(...mapCueSeriesThroughInstance(sub, clip, source, instance))
    if (out.length > MAX_CUE_SERIES_ENTRIES) {
      throw new NestedClipError(
        'nested-budget-exceeded',
        `nested marker expansion of clip "${clip.id}" exceeds the cue series budget`,
      )
    }
  }
  return out
}

/**
 * Exact count of marker cues (including the root clip's own markers,
 * matching the generation budget) produced through nesting, computed
 * from compressed series WITHOUT materializing the expansion. Throws
 * the same coded plan errors as {@link nestedMarkerCues} for invalid
 * expansions; counts above {@link MAX_NESTED_MARKER_CUES} are exact
 * (callers refuse before generation).
 */
export function countNestedMarkerCues(
  parentClip: AnimationClip,
  clipsById: ReadonlyMap<string, AnimationClip>,
  options: NestedPlanOptions = {},
): number {
  const plan = planNestedExpansion(clipsById, parentClip, options)
  if (!plan.ok) {
    throw new NestedClipError(
      plan.diagnostics[0].code,
      `invalid nested expansion of clip "${parentClip.id}": ${plan.diagnostics.map((d) => d.message).join('; ')}`,
      plan.diagnostics,
    )
  }
  return seriesOccurrences(cueSeriesInClipClock(parentClip, clipsById, []))
}

/**
 * All marker cues produced through nesting, in the root parent clock,
 * sorted by parent frame. Cue metadata (marker id/name, authoring source
 * clip, instance path, repeat index, terminal flag) passes through
 * unchanged; game logic is never executed here. Half-open semantics: a
 * trim-in cue fires once per repeat start; a trim-out cue fires only at
 * the terminal frame.
 */
export function nestedMarkerCues(
  parentClip: AnimationClip,
  clipsById: ReadonlyMap<string, AnimationClip>,
  options: NestedPlanOptions = {},
): NestedMarkerCue[] {
  const plan = planNestedExpansion(clipsById, parentClip, options)
  if (!plan.ok) {
    throw new NestedClipError(
      plan.diagnostics[0].code,
      `invalid nested expansion of clip "${parentClip.id}": ${plan.diagnostics.map((d) => d.message).join('; ')}`,
      plan.diagnostics,
    )
  }
  // 1.17 preflight: count the repeat-multiplied expansion from
  // compressed series first; refusal happens before materialization.
  const counted = countNestedMarkerCues(parentClip, clipsById, options)
  if (counted > MAX_NESTED_MARKER_CUES) {
    throw new NestedClipError(
      'nested-budget-exceeded',
      `nested marker expansion of clip "${parentClip.id}" produces over ${MAX_NESTED_MARKER_CUES} cues`,
    )
  }
  const internal = markersInClipClock(parentClip, clipsById, [])
  const cues: NestedMarkerCue[] = internal
    .filter((cue) => cue.instancePath.length > 0)
    .map((cue) => ({
      markerId: cue.markerId,
      name: cue.name,
      sourceClipId: cue.sourceClipId,
      instancePath: cue.instancePath,
      parentFrame: rationalToNumber(cue.clipFrame),
      parentFrameRational: toPublicRational(cue.clipFrame),
      repeatIndex: cue.repeatIndex,
      isTerminal: cue.isTerminal,
      sourceFrame: cue.sourceFrame,
    }))
  cues.sort(
    (left, right) =>
      compareRational(publicToBig(left.parentFrameRational), publicToBig(right.parentFrameRational)) ||
      byCodeUnit(left.markerId, right.markerId) ||
      byCodeUnit(left.sourceClipId, right.sourceClipId) ||
      byCodeUnit(left.instancePath.join('/'), right.instancePath.join('/')),
  )
  return cues
}

/** Cues firing at exactly `parentFrame` (rational equality, exactly-once). */
export function nestedCuesAtParentFrame(
  parentClip: AnimationClip,
  clipsById: ReadonlyMap<string, AnimationClip>,
  parentFrame: number,
  options: NestedPlanOptions = {},
): NestedMarkerCue[] {
  const target = numberToRational(parentFrame)
  return nestedMarkerCues(parentClip, clipsById, options).filter(
    (cue) => compareRational(publicToBig(cue.parentFrameRational), target) === 0,
  )
}

// ---------------------------------------------------------------------------
// Bake: composed (nested + base + layers) -> flattened clip, with residuals.
// ---------------------------------------------------------------------------

export interface BakeNestedOptions {
  readonly id: string
  readonly name: string
  readonly maxKeys?: number
  readonly registry?: PropertyRegistry
  readonly targetExists?: NestedEvaluationContext['targetExists']
  readonly soloLayerIds?: readonly string[]
  readonly disableAnimationLayers?: boolean
  readonly budgets?: NestedExpansionBudgets
}

export interface BakeNestedResult {
  readonly clip: AnimationClip
  readonly residuals: BakeResidualReport
  readonly keyCount: number
  /** Expanded instance paths (joined with `/`) flattened into the bake. */
  readonly appliedInstancePaths: readonly string[]
  readonly poseChannelIds: readonly string[]
  readonly propertyChannelIds: readonly string[]
  /** Nested cues omitted because their parent frame is not an integer. */
  readonly omittedFractionalCueCount: number
}

function cloneJsonField<T>(value: T | undefined): T | undefined {
  if (value === undefined) return undefined
  return JSON.parse(JSON.stringify(value)) as T
}

/**
 * Bake the composed nested+base+layered output of `rootClip` into one new
 * flattened clip (every frame keyed, no instances/layers). Refuses with a
 * coded budget error before sampling when the estimated key count exceeds
 * the budget. Residuals compare the baked clip against the composed
 * evaluation at fractional frames. Applying `result.clip` through a session
 * is exactly one undo step (see {@link withBakedNestedClip}).
 *
 * Root camera tracks/cuts carry over; root markers carry over and nested
 * marker cues landing on exact integer parent frames ride along with
 * disambiguated ids (fractional cues are counted in
 * `omittedFractionalCueCount` rather than rounded silently).
 */
export function bakeFlattenedNestedClip(
  context: NestedEvaluationContext,
  rootClip: AnimationClip,
  options: BakeNestedOptions,
): BakeNestedResult {
  if (typeof options.id !== 'string' || options.id.trim().length === 0) {
    throw new Error('Baked nested clip needs a non-empty id')
  }
  if (typeof options.name !== 'string' || options.name.trim().length === 0) {
    throw new Error('Baked nested clip needs a non-empty name')
  }
  const registry = options.registry ?? context.registry
  const plan = planNestedExpansion(context.clipsById, rootClip, {
    budgets: options.budgets ?? context.budgets,
    ...(registry === undefined ? {} : { registry }),
    ...(options.soloLayerIds === undefined ? {} : { soloLayerIds: options.soloLayerIds }),
  })
  if (!plan.ok) {
    throw new NestedClipError(
      plan.diagnostics[0].code,
      `refusing to bake clip "${rootClip.id}": ${plan.diagnostics.map((d) => d.message).join('; ')}`,
      plan.diagnostics,
    )
  }
  const poseIds = [...plan.poseChannels]
  const propertyChannels = [...plan.propertyChannels]
  const frameCount = rootClip.endFrame + 1
  const estimatedKeys = frameCount * (poseIds.length + propertyChannels.length)
  const maxKeys = options.maxKeys ?? MAX_BAKED_NESTED_KEYS
  if (!Number.isSafeInteger(maxKeys) || maxKeys < 0) {
    throw new Error(`Bake key budget must be a non-negative integer; received ${maxKeys}`)
  }
  if (estimatedKeys > maxKeys) {
    throw new NestedClipError(
      'nested-budget-exceeded',
      `Refusing to bake clip "${rootClip.id}": composed nested output needs ${estimatedKeys} keys (${poseIds.length} pose lanes + ${propertyChannels.length} property lanes x ${frameCount} frames), exceeding the key budget of ${maxKeys}; no baked clip was produced`,
    )
  }

  const descriptors = new Map<string, ReturnType<typeof propertyDescriptorFor>>()
  for (const channel of propertyChannels) {
    const descriptor = propertyDescriptorFor(channel.targetKind, channel.property, registry)
    if (descriptor === undefined) {
      throw new NestedClipError(
        'nested-invalid-instance',
        `cannot bake unregistered property "${channel.property}" on ${channel.targetKind} target "${channel.targetId}" of clip "${rootClip.id}"`,
      )
    }
    descriptors.set(propertyTrackIdentity(channel), descriptor)
  }

  const evaluateAt = (frame: number): NestedEvaluationResult =>
    evaluateNestedClip(context, rootClip, frame, {
      mode: 'both',
      budgets: options.budgets ?? context.budgets,
      ...(registry === undefined ? {} : { registry }),
      ...(options.soloLayerIds === undefined ? {} : { soloLayerIds: options.soloLayerIds }),
      ...(options.disableAnimationLayers === undefined
        ? {}
        : { disableAnimationLayers: options.disableAnimationLayers }),
    })

  const poseKeysByNode = new Map<string, PoseKey[]>(poseIds.map((id) => [id, []]))
  const propertyKeysByIdentity = new Map<string, { frame: number; value: PropertyLaneValue }[]>(
    propertyChannels.map((channel) => [propertyTrackIdentity(channel), []]),
  )
  const unitScale: Vec3 = { x: 1, y: 1, z: 1 }

  for (let frame = 0; frame <= rootClip.endFrame; frame += 1) {
    const composed = evaluateAt(frame)
    for (const nodeId of poseIds) {
      const pose = composed.poses.get(nodeId)
      const rest = context.restPoseForNode?.(nodeId) ?? null
      const effective = pose ?? rest
      if (effective === null || effective === undefined) {
        throw new Error(
          `Cannot bake clip "${rootClip.id}": no composed or rest pose for node "${nodeId}" at frame ${frame} (supply context.restPoseForNode)`,
        )
      }
      poseKeysByNode.get(nodeId)!.push({
        frame,
        position: cloneVec3(effective.position),
        rotation: { ...effective.rotation },
        scale: cloneVec3(effective.scale ?? rest?.scale ?? unitScale),
      })
    }
    const composedByIdentity = new Map<string, PropertyLaneValue>()
    for (const entry of composed.properties.values) {
      composedByIdentity.set(propertyTrackIdentity(entry), entry.value)
    }
    for (const channel of propertyChannels) {
      const identity = propertyTrackIdentity(channel)
      let value = composedByIdentity.get(identity)
      if (value === undefined) {
        const rest = restPropertyValue(context.document, channel.targetKind, channel.targetId, channel.property, registry)
        if (rest === null || rest === undefined) {
          throw new Error(
            `Cannot bake clip "${rootClip.id}": no composed or rest value for property channel ${identity} at frame ${frame}`,
          )
        }
        value = rest
      }
      propertyKeysByIdentity.get(identity)!.push({ frame, value: clonePropertyValue(value) })
    }
  }

  const bakedTracks = poseIds.map((nodeId) => ({ nodeId, keys: poseKeysByNode.get(nodeId)! }))
  const bakedPropertyTracks = propertyChannels.map((channel) => ({
    targetKind: channel.targetKind,
    targetId: channel.targetId,
    property: channel.property,
    keys: propertyKeysByIdentity.get(propertyTrackIdentity(channel))!,
  }))

  // Markers: root markers carry over; nested cues on exact integer parent
  // frames ride along (ids disambiguated deterministically on collision).
  const cues = nestedMarkerCues(rootClip, context.clipsById, {
    ...(registry === undefined ? {} : { registry }),
  })
  const markers: TimelineMarker[] = (rootClip.markers ?? []).map((marker) => ({ ...marker }))
  const usedMarkerIds = new Set(markers.map((marker) => marker.id))
  let omittedFractionalCueCount = 0
  for (const cue of cues) {
    if (cue.parentFrameRational.denominator !== 1) {
      omittedFractionalCueCount += 1
      continue
    }
    let markerId = cue.markerId
    if (usedMarkerIds.has(markerId)) {
      // Repeated cues (one per repeat) share source/path/marker id, so the
      // disambiguated form needs a deterministic occurrence suffix too.
      const baseId = `${cue.sourceClipId}:${cue.instancePath.join('/')}:${cue.markerId}`
      markerId = baseId
      let suffix = 2
      while (usedMarkerIds.has(markerId)) {
        markerId = `${baseId}#${suffix}`
        suffix += 1
      }
    }
    usedMarkerIds.add(markerId)
    markers.push({ id: markerId, name: cue.name, frame: cue.parentFrameRational.numerator })
  }

  const bakedClip: AnimationClip = {
    id: options.id,
    name: options.name,
    endFrame: rootClip.endFrame,
    ...(rootClip.fps === undefined ? {} : { fps: rootClip.fps }),
    loop: rootClip.loop,
    tracks: bakedTracks,
    ...(rootClip.cameraTracks === undefined
      ? {}
      : { cameraTracks: cloneJsonField(rootClip.cameraTracks)! }),
    ...(rootClip.cameraCuts?.length ? { cameraCuts: cloneJsonField(rootClip.cameraCuts)! } : {}),
    ...(markers.length ? { markers } : {}),
    ...(rootClip.textureKeys?.length
      ? { textureKeys: cloneJsonField(rootClip.textureKeys)! }
      : {}),
    ...(bakedPropertyTracks.length > 0 ? { propertyTracks: bakedPropertyTracks } : {}),
  }

  // Residuals at fractional frames between baked integer keys.
  const residualFrames: number[] = []
  for (let frame = 0; frame < rootClip.endFrame; frame += 1) {
    residualFrames.push(frame + 0.25, frame + 0.5, frame + 0.75)
  }
  const perFrameCost = Math.max(1, poseIds.length + propertyChannels.length)
  const stride = Math.max(1, Math.ceil((residualFrames.length * perFrameCost) / 20000))
  let maxPosition = 0
  let maxRotation = 0
  let maxScale = 0
  let maxProperty = 0
  let propertyMismatches = 0
  let samplesCompared = 0
  const bakedKeysByNode = new Map(bakedTracks.map((track) => [track.nodeId, track.keys]))
  const quatDot = (a: LocalPose['rotation'], b: LocalPose['rotation']): number =>
    Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w)
  for (let index = 0; index < residualFrames.length; index += stride) {
    const frame = residualFrames[index]
    samplesCompared += 1
    const composed = evaluateAt(frame)
    for (const nodeId of poseIds) {
      const expected = composed.poses.get(nodeId) ?? context.restPoseForNode?.(nodeId) ?? null
      if (expected === null) continue
      const baked = sampleResolvedPoseKeys(bakedKeysByNode.get(nodeId)!, frame)
      maxPosition = Math.max(
        maxPosition,
        Math.abs(expected.position.x - baked.position.x),
        Math.abs(expected.position.y - baked.position.y),
        Math.abs(expected.position.z - baked.position.z),
      )
      const cosAngle = Math.min(1, quatDot(expected.rotation, baked.rotation))
      maxRotation = Math.max(maxRotation, 2 * Math.acos(cosAngle))
      const expectedScale = expected.scale ?? unitScale
      const bakedScale = baked.scale ?? unitScale
      maxScale = Math.max(
        maxScale,
        Math.abs(expectedScale.x - bakedScale.x),
        Math.abs(expectedScale.y - bakedScale.y),
        Math.abs(expectedScale.z - bakedScale.z),
      )
    }
    if (propertyChannels.length > 0) {
      const composedByIdentity = new Map<string, PropertyLaneValue>()
      for (const entry of composed.properties.values) {
        composedByIdentity.set(propertyTrackIdentity(entry), entry.value)
      }
      for (const channel of propertyChannels) {
        const identity = propertyTrackIdentity(channel)
        const expected = composedByIdentity.get(identity)
        if (expected === undefined) continue
        const descriptor = descriptors.get(identity)!
        const bakedValue = samplePropertyLaneValue(
          descriptor,
          propertyKeysByIdentity.get(identity)!,
          frame,
        )
        if (descriptor.valueKind === 'scalar') {
          maxProperty = Math.max(maxProperty, Math.abs((expected as number) - (bakedValue as number)))
        } else if (descriptor.valueKind === 'rgb') {
          const expectedRgb = expected as readonly [number, number, number]
          const bakedRgb = bakedValue as readonly [number, number, number]
          for (let ch = 0; ch < 3; ch += 1) {
            const error = Math.abs(expectedRgb[ch] - bakedRgb[ch])
            maxProperty = Math.max(maxProperty, error)
            if (error > 1e-9) propertyMismatches += 1
          }
        } else if (JSON.stringify(expected) !== JSON.stringify(bakedValue)) {
          propertyMismatches += 1
        }
      }
    }
  }

  const keyCount =
    bakedTracks.reduce((sum, track) => sum + track.keys.length, 0) +
    bakedPropertyTracks.reduce((sum, track) => sum + track.keys.length, 0)

  return {
    clip: bakedClip,
    residuals: {
      maxPositionComponentError: maxPosition,
      maxRotationErrorRadians: maxRotation,
      maxScaleComponentError: maxScale,
      maxPropertyError: maxProperty,
      propertyMismatchCount: propertyMismatches,
      samplesCompared,
    },
    keyCount,
    appliedInstancePaths: plan.expandedInstances.map((entry) => entry.instancePath.join('/')),
    poseChannelIds: poseIds,
    propertyChannelIds: propertyChannels.map((channel) => propertyTrackIdentity(channel)),
    omittedFractionalCueCount,
  }
}

/**
 * Pure document transform adding a baked clip (one-undo shape): applying
 * `(doc) => withBakedNestedClip(doc, baked)` through a session is exactly
 * one undo step. Refuses when the baked id already exists.
 */
export function withBakedNestedClip(
  document: ProjectDocument,
  bakedClip: AnimationClip,
): ProjectDocument {
  if ((document.clips ?? []).some((clip) => clip.id === bakedClip.id)) {
    throw new NestedClipError(
      'nested-invalid-instance',
      `cannot add baked clip "${bakedClip.id}": a clip with that id already exists`,
    )
  }
  return { ...document, clips: [...(document.clips ?? []), bakedClip] }
}
