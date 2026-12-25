/**
 * Duration-preserving FPS conversion and ripple time remapping (M04, phase 1:
 * the pure planner core).
 *
 * One time mapping per transaction, computed from absolute rational time —
 * never by accumulating per-key rounding. For a source interval `[A, B)`
 * stretched to duration `D` (all in source-clock frames):
 *
 * - times before `A` are unchanged;
 * - times in `[A, B)` map by `A + (t - A) * D / (B - A)`;
 * - times at or after `B` shift by `D - (B - A)`.
 *
 * FPS conversion is the uniform case: exact time in seconds is preserved and
 * expressed at the target rate (`648 @24 -> 1620 @60`, both exactly 27 s).
 * Every mapped instant is rounded to the nearest integer frame at the output
 * rate, ties upward, from its absolute rational value (see `clipClock`'s
 * `roundRatioHalfUp`). Rounding displacement is reported per entry, never
 * hidden: an odd 24 fps frame lands exactly halfway between 60 fps samples.
 * Adjacent 1-frame authored keys ("narrow ramps") additionally disclose an
 * exact-rational upper bound on their fractional interpolation displacement
 * under non-integer stretching, so a 3/2 retime of a 1-frame ignition ramp
 * states its 1/2 curve-error bound before any key is changed.
 *
 * Every clip time owner is enumerated through a remapper registry — pose
 * tracks, camera tracks (including both ends of every `hold`), camera cuts,
 * markers, texture-variant keys, typed property tracks, animation layers
 * (M06: pose and property lanes inside `layers`, including curve handles),
 * nested clip instances (M07: instance starts, plus exact span/rate
 * rescaling when a cross-clip hint is supplied — see
 * {@link NESTED_INSTANCE_TIME_OWNER}),
 * document-level v45 collections (M08 route `distanceCurve.timeSeconds`,
 * M09 `pathConstraints.pathStartFrame/pathEndFrame`, M10
 * `cameraRigs.startFrame/endFrame` plus path-driver frames — see
 * {@link DOCUMENT_TIME_OWNERS}),
 * and the clip clock itself (`fps` + `endFrame`). A lane whose owner kind has no registered
 * remapper in the supplied registry refuses the whole plan by name
 * (`unregistered-time-owner`); later lanes register against the same contract
 * via {@link createTimeOwnerRegistry}. Explicit selected-lane scope is the
 * only way to leave a lane untouched, and FPS conversion refuses a partial
 * scope (the clip clock is global: keeping frame numbers while changing fps
 * would silently retime excluded lanes in seconds).
 *
 * `planTimeRemap` / `planDocumentTimeRemap` are pure dry runs: they list
 * errors, collisions, rounding warnings and before/after endpoints and never
 * mutate the input. `applyTimeRemap` returns a new document whose clip and
 * clip-scoped v45 records are rebuilt together in `nextDocument`, so routing
 * it through `EditorSession.apply` is exactly one undo step (undo restores
 * the original keys, records and clock together). Document owners follow the
 * clip clock under both `all` and clip-authored `selected` scopes; explicit
 * {@link TimeRemapOptions.excludeDocumentOwners} opts out. Distinct keys collapsing onto one lane/frame,
 * locked camera lanes, negative or out-of-range time, a displaced frame-zero
 * cut and over-budget moves all abort with no data loss; distinct marker ids
 * may coincide. Phase 2 (pinned DSL dry-run/apply commands) is queued behind
 * R04 landing; the exact command shapes are specified in
 * `docs/planning/2026-12-24-cinematics/evidence/1.4.md`.
 */

import type {
  AnimationClip,
  ClipFps,
} from './animationTypes'
import type { ProjectDocument } from './document'
import {
  isSupportedClipFps,
  roundRatioHalfUp,
  tryResolveClipFps,
  type Rational,
} from './clipClock'
import { clonePropertyValue } from './propertyLanes'
import type { DocumentEdit } from './session'
import type { BezierDistanceKey } from './bezierRoutes'
import type { CameraRigRecord } from './cameraRigs'

/** Total moved keys one remap transaction may touch (the animate-* budget). */
export const MAX_TIME_REMAP_MOVED_KEYS = 8192

/** Moved keys one lane may contribute (the per-target animate-* budget). */
export const MAX_TIME_REMAP_MOVED_KEYS_PER_LANE = 2048

/** Dry-run warnings are listed up to this bound; the rest are counted. */
export const MAX_TIME_REMAP_WARNINGS = 256

/** Displaced narrow-ramp rows listed in a plan; the rest are counted. */
export const MAX_TIME_REMAP_NARROW_RAMP_ROWS = 256

// ---------------------------------------------------------------------------
// Exact rational arithmetic in source-frame units (BigInt, always reduced).
// Rounding uses clipClock's absolute half-up rule, so repeated application
// cannot drift the way accumulated per-frame rounding would.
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

const bigInt = (value: number): BigRational => ({ n: BigInt(value), d: 1n })

function addRational(left: BigRational, right: BigRational): BigRational {
  return bigRational(left.n * right.d + right.n * left.d, left.d * right.d)
}

function subRational(left: BigRational, right: BigRational): BigRational {
  return bigRational(left.n * right.d - right.n * left.d, left.d * right.d)
}

function mulRational(left: BigRational, right: BigRational): BigRational {
  return bigRational(left.n * right.n, left.d * right.d)
}

function divRational(left: BigRational, right: BigRational): BigRational {
  if (right.n === 0n) throw new Error('rational divisor must not be zero')
  return mulRational(left, { n: right.d, d: right.n })
}

function absRational(value: BigRational): BigRational {
  return value.n < 0n ? { n: -value.n, d: value.d } : value
}

function compareRational(left: BigRational, right: BigRational): number {
  const lhs = left.n * right.d
  const rhs = right.n * left.d
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0
}

/** Exact decimal rational for an authored number (holds are numbers). */
function numberToRational(value: number): BigRational {
  if (!Number.isFinite(value)) {
    throw new Error(`time value must be finite; received ${value}`)
  }
  if (value === 0) return { n: 0n, d: 1n }
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(String(value))
  if (match === null) {
    throw new Error(`time value ${value} is not a plain decimal number`)
  }
  const [, sign, intPart, fracPart = '', expPart] = match
  const digits = `${intPart}${fracPart}`
  const exponent = (expPart === undefined ? 0 : Number(expPart)) - fracPart.length
  let num = BigInt(`${sign}${digits}`)
  let den = 1n
  if (exponent >= 0) {
    num *= 10n ** BigInt(exponent)
  } else {
    den = 10n ** BigInt(-exponent)
  }
  const reduced = bigRational(num, den)
  if (reduced.d > 10n ** 12n) {
    throw new Error(`time value ${value} needs a denominator beyond 1e12`)
  }
  return reduced
}

function rationalToNumber(value: BigRational): number {
  return Number(value.n) / Number(value.d)
}

/**
 * Guarded {@link numberToRational}: null instead of a throw when the authored
 * decimal needs a denominator beyond 1e12 (e.g. `100/3`, `0.1 + 0.2`, or
 * `1e-13`). The planner turns null into a structured `invalid-hold-rational`
 * refusal — it must never throw on archive-valid finite holds.
 */
function tryNumberToRational(value: number): BigRational | null {
  try {
    return numberToRational(value)
  } catch {
    return null
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null'
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`
}

/**
 * Non-cryptographic content digest of a clip (FNV-1a 64 over a key-sorted
 * stable stringify). Recorded in every plan so `applyTimeRemapPlan` can
 * refuse a dry run whose clip content changed at the same clock — a
 * key-value edit must never be silently overwritten by a stale plan.
 * Equal content digests equal regardless of object key order.
 */
export function clipContentDigest(clip: AnimationClip): string {
  const text = stableStringify(clip)
  let hash = 0xcbf29ce4n
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index))
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return hash.toString(16).padStart(16, '0')
}

/** Public rational, or null when it exceeds the safe-integer range. */
function toPublicRational(value: BigRational): Rational | null {
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER)
  if (value.n > maxSafe || value.n < -maxSafe || value.d > maxSafe) return null
  return { numerator: Number(value.n), denominator: Number(value.d) }
}

function roundRational(value: BigRational): bigint {
  return roundRatioHalfUp(value.n, value.d)
}

// ---------------------------------------------------------------------------
// Operations and the piecewise mapping.
// ---------------------------------------------------------------------------

/**
 * One remap operation. Stretch/insert durations are positive integer frames
 * at the clip's source rate (a 4 s extension is 96 frames at 24 fps, 240 at
 * 60); use `clipClock` second/frame helpers at the call site when the intent
 * is expressed in seconds.
 */
export type TimeRemapOperation =
  | {
      readonly kind: 'stretch-interval'
      /** Interval start `A` (source frames, inclusive). */
      readonly startFrame: number
      /** Interval end `B` (source frames, exclusive); `B <= endFrame`. */
      readonly endFrameExclusive: number
      /** New interval duration `D` in source frames; must be positive. */
      readonly durationFrames: number
    }
  | {
      readonly kind: 'insert-gap'
      /** Insertion point in source frames; later times shift by the gap. */
      readonly atFrame: number
      /** Added duration in source frames; must be positive. */
      readonly durationFrames: number
    }
  | {
      /** Duration-preserving conversion of the clip clock itself. */
      readonly kind: 'convert-fps'
      readonly targetFps: ClipFps
    }

type TimeMapping =
  | { readonly type: 'stretch'; readonly a: BigRational; readonly b: BigRational; readonly span: BigRational; readonly duration: BigRational }
  | { readonly type: 'ripple'; readonly at: BigRational; readonly duration: BigRational }
  | { readonly type: 'scale'; readonly ratio: BigRational }

/** Exact mapped output frames for one absolute rational source time. */
function mapExact(mapping: TimeMapping, time: BigRational): BigRational {
  switch (mapping.type) {
    case 'scale':
      return mulRational(time, mapping.ratio)
    case 'ripple':
      return compareRational(time, mapping.at) < 0
        ? time
        : addRational(time, mapping.duration)
    case 'stretch': {
      if (compareRational(time, mapping.a) < 0) return time
      if (compareRational(time, mapping.b) < 0) {
        // A + (t - A) * D / span, as one absolute rational.
        const scaled = mulRational(subRational(time, mapping.a), {
          n: mapping.duration.n * mapping.span.d,
          d: mapping.duration.d * mapping.span.n,
        })
        return addRational(mapping.a, scaled)
      }
      return addRational(time, subRational(mapping.duration, mapping.span))
    }
  }
}

function frameBoundaries(operation: TimeRemapOperation): readonly number[] {
  if (operation.kind === 'stretch-interval') {
    return [operation.startFrame, operation.endFrameExclusive]
  }
  if (operation.kind === 'insert-gap') {
    return [operation.atFrame]
  }
  return []
}

// ---------------------------------------------------------------------------
// Time-owner registry: every lane of a clip registers a remapper.
// ---------------------------------------------------------------------------

/** One authored `hold` duration owned by a lane key at `keyFrame`. */
export interface TimeLaneHoldSpec {
  readonly keyFrame: number
  /** Hold length at the source clock (frames; may be fractional). */
  readonly hold: number
}

/** One eased segment `[lowerFrame, upperFrame]` a non-uniform map can bend. */
export interface TimeLaneEasedSegment {
  readonly lowerFrame: number
  readonly upperFrame: number
}

/**
 * One enumerable time lane of a clip. `frames` are the authored key frames in
 * stored order. `laneId` is stable and scope-addressable:
 * `pose:<nodeId>`, `camera:<cameraId>`, `camera-cuts`, `marker:<markerId>`,
 * `texture:<textureId>`, `property:<kind>:<targetId>:<property>`, and
 * `clip-clock` for the structural `fps`/`endFrame` owner.
 */
export interface TimeLaneSpec {
  readonly laneId: string
  readonly ownerKind: string
  readonly distinctFrames: boolean
  readonly targetId?: string
  readonly frames: readonly number[]
  readonly holds?: readonly TimeLaneHoldSpec[]
  readonly easedSegments?: readonly TimeLaneEasedSegment[]
  /**
   * Exact source-clock frame positions for continuous authored time (M08
   * `distanceCurve.timeSeconds`). When present, document-level planning maps
   * these exact rationals instead of the rounded integer `frames`.
   */
  readonly exactFrames?: readonly Rational[]
  /** Exact source-clock origin frame of a relative continuous lane. */
  readonly exactOriginFrame?: Rational
}

/**
 * Optional cross-clip hint for lane enumeration (M07 nested instances:
 * computing an instance's parent-clock span needs its source clip). Pure
 * data; remappers that do not need it ignore it.
 */
export interface TimeOwnerLaneHint {
  readonly clipsById?: ReadonlyMap<string, AnimationClip>
}

/** Mapping services handed to a remapper while it rebuilds its lane. */
export interface TimeRemapContext {
  readonly sourceFps: ClipFps
  readonly outputFps: ClipFps
  /** Cross-clip hint (M07): all clips by id when the planner has them. */
  readonly clipsById?: ReadonlyMap<string, AnimationClip>
  /** Mapped clip end frame (structural owner already resolved). */
  readonly afterEndFrame: number
  /** FPS to store, or undefined to preserve the clip's stored `fps` field. */
  readonly afterFps: ClipFps | undefined
  /** Exact mapped output frames for an absolute source frame (may be fractional for hold ends). */
  mapFrameExact(frame: number): Rational
  /** Exact mapped output frames for an absolute rational source frame (v45 distance curves). */
  mapFrameExactRational(frame: Rational): Rational
  /** Nearest-integer (ties up) mapped frame for an absolute source frame. */
  mapFrameRounded(frame: number): number
  /** Exact mapped output frames at `keyFrame + offset` (hold endpoints). */
  mapFrameExactAt(keyFrame: number, offset: number): Rational
  /** Nearest-integer mapped frame at `keyFrame + offset` (hold endpoints). */
  mapFrameRoundedAt(keyFrame: number, offset: number): number
}

/**
 * One registered time owner. `lanes(clip)` enumerates every lane the owner
 * contributes to a clip; `applyLane` rebuilds exactly one lane on a fresh
 * clip record from its source->target frame map. Owners added later (shot
 * regions, nested sequences, light rigs) register the same way; a clip whose
 * populated builtin owner has no registered remapper refuses by name.
 */
export interface TimeOwnerRemapper {
  readonly kind: string
  lanes(clip: AnimationClip, hint?: TimeOwnerLaneHint): readonly TimeLaneSpec[]
  applyLane(
    clip: AnimationClip,
    lane: TimeLaneSpec,
    mapped: ReadonlyMap<number, number>,
    ctx: TimeRemapContext,
  ): AnimationClip
  /**
   * Optional document-level lanes (v45 collections scoped to the remapped
   * clip). Enumerated by `enumerateDocumentTimeLanes` and planned by
   * `planDocumentTimeRemap` inside the same single-mapping transaction.
   */
  readonly documentLanes?: (
    document: ProjectDocument,
    clipId: string,
    hint?: TimeOwnerLaneHint,
  ) => readonly TimeLaneSpec[]
  /** Rebuild one document-level lane from its source->target frame map. */
  readonly applyDocumentLane?: (
    document: ProjectDocument,
    lane: TimeLaneSpec,
    mapped: ReadonlyMap<number, number>,
    ctx: TimeRemapContext,
    /** Rounded output frame for each `exactFrames` entry, in order. */
    exactMapped?: readonly number[],
  ) => ProjectDocument
}

function byFrame<T extends { readonly frame: number }>(left: T, right: T): number {
  return left.frame - right.frame
}

// Marker and texture lanes deliberately do not re-sort in applyLane: lanes
// apply one at a time through the same monotonic mapping, so preserving the
// stored order keeps sorted inputs sorted and keeps coincident records
// (distinct marker ids at one frame) in their authored relative order.

const poseTrackRemapper: TimeOwnerRemapper = {
  kind: 'pose-track',
  lanes: (clip) =>
    (clip.tracks ?? []).map((track) => ({
      laneId: `pose:${track.nodeId}`,
      ownerKind: 'pose-track',
      distinctFrames: true,
      targetId: track.nodeId,
      frames: track.keys.map((key) => key.frame),
    })),
  applyLane: (clip, lane, mapped) => ({
    ...clip,
    tracks: clip.tracks.map((track) =>
      track.nodeId !== lane.targetId
        ? track
        : {
            ...track,
            keys: track.keys
              .map((key) => ({
                ...key,
                frame: mapped.get(key.frame) ?? key.frame,
                position: { ...key.position },
                rotation: { ...key.rotation },
                ...(key.scale === undefined ? {} : { scale: { ...key.scale } }),
              }))
              .sort(byFrame),
          },
    ),
  }),
}

const cameraTrackRemapper: TimeOwnerRemapper = {
  kind: 'camera-track',
  lanes: (clip) =>
    (clip.cameraTracks ?? []).map((track) => ({
      laneId: `camera:${track.cameraId}`,
      ownerKind: 'camera-track',
      distinctFrames: true,
      targetId: track.cameraId,
      frames: track.keys.map((key) => key.frame),
      holds: track.keys
        .filter((key) => key.hold !== undefined)
        .map((key) => ({ keyFrame: key.frame, hold: key.hold as number })),
      easedSegments: track.keys.flatMap((key, index) => {
        const next = track.keys[index + 1]
        return key.easing === 'eased' && next !== undefined
          ? [{ lowerFrame: key.frame, upperFrame: next.frame }]
          : []
      }),
    })),
  applyLane: (clip, lane, mapped, ctx) => {
    const { cameraTracks: _ignored, ...rest } = clip
    void _ignored
    return {
      ...rest,
      cameraTracks: (clip.cameraTracks ?? []).map((track) =>
        track.cameraId !== lane.targetId
          ? track
          : {
              ...track,
              keys: track.keys
                .map((key) => {
                  const frame = mapped.get(key.frame) ?? key.frame
                  return {
                    ...key,
                    frame,
                    eye: { ...key.eye },
                    rotation: { ...key.rotation },
                    ...(key.shift === undefined ? {} : { shift: { ...key.shift } }),
                    // Both hold ends map through the same absolute mapping.
                    ...(key.hold === undefined
                      ? {}
                      : { hold: ctx.mapFrameRoundedAt(key.frame, key.hold) - frame }),
                  }
                })
                .sort(byFrame),
            },
      ),
    }
  },
}

const cameraCutsRemapper: TimeOwnerRemapper = {
  kind: 'camera-cuts',
  lanes: (clip) =>
    (clip.cameraCuts ?? []).length === 0
      ? []
      : [
          {
            laneId: 'camera-cuts',
            ownerKind: 'camera-cuts',
            distinctFrames: true,
            frames: (clip.cameraCuts ?? []).map((cut) => cut.frame),
          },
        ],
  applyLane: (clip, lane, mapped) => {
    const { cameraCuts: _ignored, ...rest } = clip
    void _ignored
    void lane
    return {
      ...rest,
      cameraCuts: (clip.cameraCuts ?? [])
        .map((cut) => ({ ...cut, frame: mapped.get(cut.frame) ?? cut.frame }))
        .sort(byFrame),
    }
  },
}

const markerRemapper: TimeOwnerRemapper = {
  kind: 'marker',
  lanes: (clip) =>
    (clip.markers ?? []).map((marker) => ({
      laneId: `marker:${marker.id}`,
      ownerKind: 'marker',
      // Distinct marker ids may coincide; markers never collide.
      distinctFrames: false,
      targetId: marker.id,
      frames: [marker.frame],
    })),
  applyLane: (clip, lane, mapped) => {
    const { markers: _ignored, ...rest } = clip
    void _ignored
    return {
      ...rest,
      markers: (clip.markers ?? []).map((marker) =>
        marker.id !== lane.targetId
          ? marker
          : { ...marker, frame: mapped.get(marker.frame) ?? marker.frame },
      ),
    }
  },
}

const textureVariantRemapper: TimeOwnerRemapper = {
  kind: 'texture-variant',
  lanes: (clip) => {
    const byTexture = new Map<string, number[]>()
    for (const key of clip.textureKeys ?? []) {
      const frames = byTexture.get(key.textureId) ?? []
      frames.push(key.frame)
      byTexture.set(key.textureId, frames)
    }
    return [...byTexture.entries()].map(([textureId, frames]) => ({
      laneId: `texture:${textureId}`,
      ownerKind: 'texture-variant',
      distinctFrames: true,
      targetId: textureId,
      frames,
    }))
  },
  applyLane: (clip, lane, mapped) => {
    const { textureKeys: _ignored, ...rest } = clip
    void _ignored
    return {
      ...rest,
      textureKeys: (clip.textureKeys ?? []).map((key) =>
        key.textureId !== lane.targetId
          ? { ...key }
          : { ...key, frame: mapped.get(key.frame) ?? key.frame },
      ),
    }
  },
}

const propertyTrackRemapper: TimeOwnerRemapper = {
  kind: 'property-track',
  lanes: (clip) =>
    (clip.propertyTracks ?? []).map((lane) => ({
      laneId: `property:${lane.targetKind}:${lane.targetId}:${lane.property}`,
      ownerKind: 'property-track',
      distinctFrames: true,
      // Composite identity; the applier matches on the same construction.
      targetId: `${lane.targetKind}:${lane.targetId}:${lane.property}`,
      frames: lane.keys.map((key) => key.frame),
      easedSegments: lane.keys.flatMap((key, index) => {
        const next = lane.keys[index + 1]
        return key.easing === 'eased' && next !== undefined
          ? [{ lowerFrame: key.frame, upperFrame: next.frame }]
          : []
      }),
    })),
  applyLane: (clip, lane, mapped) => {
    const { propertyTracks: _ignored, ...rest } = clip
    void _ignored
    return {
      ...rest,
      propertyTracks: (clip.propertyTracks ?? []).map((track) =>
        `${track.targetKind}:${track.targetId}:${track.property}` !== lane.targetId
          ? track
          : {
              ...track,
              keys: track.keys
                .map((key) => ({
                  ...key,
                  frame: mapped.get(key.frame) ?? key.frame,
                  value: clonePropertyValue(key.value),
                }))
                .sort(byFrame),
            },
      ),
    }
  },
}

/** Owner kind of the built-in animation-layer remapper (M06). */
export const ANIMATION_LAYER_TIME_OWNER_KIND = 'animation-layer'

function layerLaneTargetId(parts: readonly string[]): string {
  return JSON.stringify(parts)
}

/**
 * Built-in remapper for clip-local animation layers (M06). Enumerates one
 * lane per layer pose track and per layer property track; the applier
 * rewrites key frames through the planner map and curve-handle frames
 * through the same absolute mapping (dropping a handle whose rounded
 * frame would no longer sit strictly between its neighbouring keys).
 * Non-linear layer segments (`eased`/`cubic`/`hold`) declare
 * `easedSegments` so stretch boundaries crossing them surface the
 * planner's `crossing-eased-segment` warning. Registration is built-in
 * (not an extension) so every live planner path — remap-clip-time, UI
 * rate conversion, shot adapters — moves layer keys with all other lanes.
 */
export const ANIMATION_LAYER_TIME_OWNER: TimeOwnerRemapper = {
  kind: ANIMATION_LAYER_TIME_OWNER_KIND,
  lanes: (clip) => {
    const lanes: TimeLaneSpec[] = []
    for (const layer of clip.layers ?? []) {
      for (const track of layer.tracks ?? []) {
        lanes.push({
          laneId: `layer:${layer.id}:pose:${track.nodeId}`,
          ownerKind: ANIMATION_LAYER_TIME_OWNER_KIND,
          distinctFrames: true,
          targetId: layerLaneTargetId([layer.id, track.nodeId]),
          frames: track.keys.map((key) => key.frame),
        })
      }
      for (const track of layer.propertyTracks ?? []) {
        lanes.push({
          laneId: `layer:${layer.id}:property:${track.targetKind}:${track.targetId}:${track.property}`,
          ownerKind: ANIMATION_LAYER_TIME_OWNER_KIND,
          distinctFrames: true,
          targetId: layerLaneTargetId([
            layer.id,
            track.targetKind,
            track.targetId,
            track.property,
          ]),
          frames: track.keys.map((key) => key.frame),
          easedSegments: track.keys.flatMap((key, index) => {
            const next = track.keys[index + 1]
            return next !== undefined &&
              (key.easing === 'eased' || key.easing === 'cubic' || key.easing === 'hold')
              ? [{ lowerFrame: key.frame, upperFrame: next.frame }]
              : []
          }),
        })
      }
    }
    return lanes
  },
  applyLane: (clip, lane, mapped, ctx) => {
    let parts: string[]
    try {
      const parsed: unknown = JSON.parse(lane.targetId ?? '[]')
      parts = Array.isArray(parsed) ? (parsed as string[]) : []
    } catch {
      parts = []
    }
    const layerId = parts[0]
    const layers = (clip.layers ?? []).map((layer) => {
      if (layer.id !== layerId) return layer
      if (parts.length === 2) {
        const nodeId = parts[1]
        return {
          ...layer,
          tracks: (layer.tracks ?? []).map((track) =>
            track.nodeId !== nodeId
              ? track
              : {
                  ...track,
                  keys: track.keys
                    .map((key) => ({
                      ...key,
                      frame: mapped.get(key.frame) ?? key.frame,
                      position: { ...key.position },
                      rotation: { ...key.rotation },
                      ...(key.scale === undefined ? {} : { scale: { ...key.scale } }),
                    }))
                    .sort(byFrame),
                },
          ),
        }
      }
      const [, targetKind, targetId, property] = parts
      return {
        ...layer,
        propertyTracks: (layer.propertyTracks ?? []).map((track) => {
          if (
            track.targetKind !== targetKind ||
            track.targetId !== targetId ||
            track.property !== property
          ) {
            return track
          }
          const remappedKeys = track.keys
            .map((key) => ({
              ...key,
              frame: mapped.get(key.frame) ?? key.frame,
              value: clonePropertyValue(key.value),
            }))
            .sort(byFrame)
          // Handles ride the same absolute mapping; a handle rounded onto
          // a neighbour key is dropped rather than written non-monotone.
          return {
            ...track,
            keys: remappedKeys.map((key, index) => {
              const previous = remappedKeys[index - 1]
              const next = remappedKeys[index + 1]
              const clampHandle = (
                handle: { readonly frame: number; readonly value: number } | undefined,
                low: number,
                high: number,
              ) => {
                if (handle === undefined) return undefined
                const mappedFrame = ctx.mapFrameRounded(handle.frame)
                if (!(mappedFrame > low && mappedFrame < high)) return undefined
                return { frame: mappedFrame, value: handle.value }
              }
              const inHandle =
                previous === undefined
                  ? undefined
                  : clampHandle(key.inHandle, previous.frame, key.frame)
              const outHandle =
                next === undefined
                  ? undefined
                  : clampHandle(key.outHandle, key.frame, next.frame)
              return {
                ...key,
                ...(inHandle === undefined ? {} : { inHandle }),
                ...(outHandle === undefined ? {} : { outHandle }),
              }
            }),
          }
        }),
      }
    })
    return { ...clip, layers }
  },
}

/** Owner kind of the built-in nested-instance remapper (M07). */
export const NESTED_INSTANCE_TIME_OWNER_KIND = 'nested-instance'

function cloneNestedInstanceForRemap(
  instance: NonNullable<AnimationClip['instances']>[number],
): NonNullable<AnimationClip['instances']>[number] {
  return {
    ...instance,
    ...(instance.rate === undefined ? {} : { rate: { ...instance.rate } }),
  }
}

/**
 * Built-in remapper for nested clip instances (M07). One lane per instance
 * keyed on its integer `startFrame` (the only parent-clock integer the
 * instance authors directly; trim/rate/repeat live in source-clock/local
 * terms and never remap as key frames). The applier moves the start through
 * the planner map. When the planner carries a `clipsById` hint (document
 * remaps do; single-clip plans may pass `options.clipsById`), it also
 * recomputes the instance's exact rational parent span and adjusts the
 * local `rate` so the mapped span is preserved under a UNIFORM mapping
 * (fps conversion is uniform and leaves the rate unchanged; a stretch
 * fully containing the instance rescales the rate). A mapping that bends
 * inside the span (stretch boundary or inserted gap crossing it) cannot be
 * represented by one constant local rate, so the applier throws and the
 * planner refuses the whole transaction codedly instead of silently
 * retiming part of the instance. Without a resolvable source the applier
 * falls back to the documented start-only move.
 */
export const NESTED_INSTANCE_TIME_OWNER: TimeOwnerRemapper = {
  kind: NESTED_INSTANCE_TIME_OWNER_KIND,
  lanes: (clip) =>
    (clip.instances ?? []).map((instance) => ({
      laneId: `nested:${instance.id}`,
      ownerKind: NESTED_INSTANCE_TIME_OWNER_KIND,
      distinctFrames: false,
      targetId: instance.id,
      frames: [instance.startFrame],
    })),
  applyLane: (clip, lane, mapped, ctx) => {
    const instanceId = lane.targetId ?? ''
    const instances = (clip.instances ?? []).map((instance) => {
      if (instance.id !== instanceId) return cloneNestedInstanceForRemap(instance)
      const moved = cloneNestedInstanceForRemap(instance)
      moved.startFrame = mapped.get(instance.startFrame) ?? ctx.mapFrameRounded(instance.startFrame)
      const source = ctx.clipsById?.get(instance.sourceClipId)
      const sourceFps = source !== undefined ? tryResolveClipFps(source) : null
      const trimIn = instance.trimInFrame ?? 0
      const trimOut = instance.trimOutFrame ?? source?.endFrame ?? -1
      const repeatCount = instance.repeatCount ?? 1
      const rateOld = instance.rate ?? { numerator: 1, denominator: 1 }
      const timingUsable =
        source !== undefined &&
        sourceFps !== null &&
        Number.isSafeInteger(trimIn) &&
        trimIn >= 0 &&
        Number.isSafeInteger(trimOut) &&
        trimOut > trimIn &&
        trimOut <= source.endFrame &&
        Number.isSafeInteger(repeatCount) &&
        repeatCount >= 1 &&
        Number.isSafeInteger(rateOld.numerator) &&
        rateOld.numerator > 0 &&
        Number.isSafeInteger(rateOld.denominator) &&
        rateOld.denominator > 0
      if (!timingUsable || source === undefined || sourceFps === null) {
        return moved
      }
      const trimLength = trimOut - trimIn
      const oldSpan = bigRational(
        BigInt(trimLength) * BigInt(repeatCount) * BigInt(ctx.sourceFps) * BigInt(rateOld.denominator),
        BigInt(sourceFps) * BigInt(rateOld.numerator),
      )
      const exactBig = (frame: number): BigRational => {
        const rational = ctx.mapFrameExact(frame)
        return bigRational(BigInt(rational.numerator), BigInt(rational.denominator))
      }
      const startExact = exactBig(instance.startFrame)
      const endExact = exactBig(instance.startFrame + rationalToNumber(oldSpan))
      const newSpan = subRational(endExact, startExact)
      if (newSpan.n <= 0n) {
        throw new Error(
          `nested instance "${instance.id}" on clip "${clip.id}" maps to a non-positive span; refusing instead of writing an invalid rate`,
        )
      }
      // Uniformity probes: a single constant local rate can represent the
      // remap only when the mapping is affine across the whole span.
      for (const [probeNumerator, probeDenominator] of [
        [1n, 4n],
        [1n, 2n],
        [3n, 4n],
      ] as const) {
        const probeOffset = bigRational(oldSpan.n * probeNumerator, oldSpan.d * probeDenominator)
        const probeFrame = instance.startFrame + rationalToNumber(probeOffset)
        let probeExact: BigRational
        try {
          probeExact = exactBig(probeFrame)
        } catch {
          throw new Error(
            `nested instance "${instance.id}" on clip "${clip.id}" span cannot be probed exactly under this remap (non-decimal rational probe frame); refusing instead of approximating its rate`,
          )
        }
        const expected = addRational(
          startExact,
          bigRational(newSpan.n * probeNumerator, newSpan.d * probeDenominator),
        )
        if (compareRational(probeExact, expected) !== 0) {
          throw new Error(
            `nested instance "${instance.id}" on clip "${clip.id}" is crossed by a remap boundary inside its span [${instance.startFrame}, ${instance.startFrame + rationalToNumber(oldSpan)}); a piecewise rate change is not representable by one local rate, so the remap is refused instead of silently retiming part of the instance`,
          )
        }
      }
      const rateNew = bigRational(
        BigInt(trimLength) * BigInt(repeatCount) * BigInt(ctx.outputFps) * newSpan.d,
        BigInt(sourceFps) * newSpan.n,
      )
      const publicRate = toPublicRational(rateNew)
      if (publicRate === null) {
        throw new Error(
          `nested instance "${instance.id}" on clip "${clip.id}" remapped rate exceeds the safe integer range; refusing`,
        )
      }
      if (publicRate.numerator === 1 && publicRate.denominator === 1) {
        const { rate: _rate, ...restInstance } = moved
        void _rate
        return restInstance
      }
      return { ...moved, rate: publicRate }
    })
    return { ...clip, instances }
  },
}

const clipClockRemapper: TimeOwnerRemapper = {
  kind: 'clip-clock',
  lanes: (clip) => [
    {
      laneId: 'clip-clock',
      ownerKind: 'clip-clock',
      distinctFrames: false,
      targetId: clip.id,
      frames: [clip.endFrame],
    },
  ],
  applyLane: (clip, _lane, _mapped, ctx) => ({
    ...clip,
    endFrame: ctx.afterEndFrame,
    ...(ctx.afterFps === undefined ? {} : { fps: ctx.afterFps }),
  }),
}

// ---------------------------------------------------------------------------
// Document-level time owners (v45 M08/M09/M10 collections).
//
// These collections live on `ProjectDocument`, not on `AnimationClip`, so
// their lanes are enumerated by `enumerateDocumentTimeLanes` and planned by
// `planDocumentTimeRemap` inside the same single-mapping transaction. Their
// remappers are registered in `BUILT_IN_TIME_OWNERS` alongside clip owners,
// so every live remap path (which passes no custom registry) inherits them.
// ---------------------------------------------------------------------------

function documentScopedToClip(
  record: { readonly clipId?: string },
  clipId: string,
): boolean {
  return record.clipId === undefined || record.clipId === clipId
}

function cloneBezierDistanceKey(key: BezierDistanceKey): BezierDistanceKey {
  return {
    id: key.id,
    timeSeconds: key.timeSeconds,
    distanceMeters: key.distanceMeters,
    ...(key.easing === undefined ? {} : { easing: key.easing }),
  }
}

function cloneCameraRigForRemap(rig: CameraRigRecord): CameraRigRecord {
  return {
    ...rig,
    position:
      rig.position.kind === 'path'
        ? {
            ...rig.position,
            ...(rig.position.offset === undefined
              ? {}
              : { offset: { ...rig.position.offset } }),
          }
        : rig.position,
  }
}

/** Owner kind of the built-in M10 camera-rig time owner. */
export const CAMERA_RIG_TIME_OWNER_KIND = 'camera-rig'

/** Document-level M10 rig owner: `startFrame`/`endFrame` and path-driver frames. */
export const CAMERA_RIG_TIME_OWNER: TimeOwnerRemapper = {
  kind: CAMERA_RIG_TIME_OWNER_KIND,
  lanes: () => [],
  applyLane: (clip) => clip,
  documentLanes: (document, clipId) =>
    (document.cameraRigs ?? [])
      .filter((rig) => documentScopedToClip(rig, clipId))
      .map((rig) => {
        const frames = [rig.startFrame, rig.endFrame]
        if (rig.position.kind === 'path') {
          if (rig.position.startFrame !== undefined) frames.push(rig.position.startFrame)
          if (rig.position.endFrame !== undefined) frames.push(rig.position.endFrame)
        }
        return {
          laneId: `camera-rig:${rig.id}`,
          ownerKind: CAMERA_RIG_TIME_OWNER_KIND,
          distinctFrames: true,
          targetId: rig.id,
          frames: [...new Set(frames)].sort((a, b) => a - b),
        }
      }),
  applyDocumentLane: (document, lane, mapped, ctx) => {
    if (document.cameraRigs === undefined) return document
    const rigId = lane.targetId ?? ''
    return {
      ...document,
      cameraRigs: document.cameraRigs.map((rig) => {
        if (rig.id !== rigId) return cloneCameraRigForRemap(rig)
        const startFrame = mapped.get(rig.startFrame) ?? ctx.mapFrameRounded(rig.startFrame)
        const endFrame = mapped.get(rig.endFrame) ?? ctx.mapFrameRounded(rig.endFrame)
        const position =
          rig.position.kind === 'path'
            ? {
                ...rig.position,
                ...(rig.position.startFrame === undefined
                  ? {}
                  : {
                      startFrame:
                        mapped.get(rig.position.startFrame) ??
                        ctx.mapFrameRounded(rig.position.startFrame),
                    }),
                ...(rig.position.endFrame === undefined
                  ? {}
                  : {
                      endFrame:
                        mapped.get(rig.position.endFrame) ??
                        ctx.mapFrameRounded(rig.position.endFrame),
                    }),
              }
            : rig.position
        return { ...cloneCameraRigForRemap(rig), startFrame, endFrame, position }
      }),
    }
  },
}

/** Owner kind of the built-in M09 path-constraint time owner. */
export const PATH_CONSTRAINT_TIME_OWNER_KIND = 'path-constraint'

/** Document-level M09 constraint owner: `pathStartFrame`/`pathEndFrame`. */
export const PATH_CONSTRAINT_TIME_OWNER: TimeOwnerRemapper = {
  kind: PATH_CONSTRAINT_TIME_OWNER_KIND,
  lanes: () => [],
  applyLane: (clip) => clip,
  documentLanes: (document, clipId) =>
    (document.pathConstraints ?? [])
      .filter((constraint) => documentScopedToClip(constraint, clipId))
      .map((constraint) => {
        const start = constraint.pathStartFrame ?? 0
        const frames =
          constraint.pathEndFrame === undefined
            ? [start]
            : [...new Set([start, constraint.pathEndFrame])].sort((a, b) => a - b)
        return {
          laneId: `path-constraint:${constraint.id}`,
          ownerKind: PATH_CONSTRAINT_TIME_OWNER_KIND,
          distinctFrames: true,
          targetId: constraint.id,
          frames,
        }
      }),
  applyDocumentLane: (document, lane, mapped, ctx) => {
    if (document.pathConstraints === undefined) return document
    const constraintId = lane.targetId ?? ''
    return {
      ...document,
      pathConstraints: document.pathConstraints.map((constraint) => {
        if (constraint.id !== constraintId) return constraint
        return {
          ...constraint,
          ...(constraint.pathStartFrame === undefined
            ? {}
            : {
                pathStartFrame:
                  mapped.get(constraint.pathStartFrame) ??
                  ctx.mapFrameRounded(constraint.pathStartFrame),
              }),
          ...(constraint.pathEndFrame === undefined
            ? {}
            : {
                pathEndFrame:
                  mapped.get(constraint.pathEndFrame) ??
                  ctx.mapFrameRounded(constraint.pathEndFrame),
              }),
        }
      }),
    }
  },
}

/** Owner kind of the built-in M08 Bezier-route time owner. */
export const BEZIER_ROUTE_TIME_OWNER_KIND = 'bezier-route'

/**
 * Exact source-clock frame positions of a route's distance curve relative to
 * one motion origin (`pathStartFrame` / rig path-driver `startFrame`).
 * `timeSeconds` is an authored decimal, so parsing it as an exact decimal
 * rational keeps the absolute frame mapping free of float drift.
 */
function exactDistanceCurveFrames(
  curve: readonly BezierDistanceKey[],
  originFrame: number,
  sourceFps: ClipFps,
): readonly Rational[] {
  const fps = bigInt(sourceFps)
  const origin = bigInt(originFrame)
  return curve.map((key) => {
    const seconds = numberToRational(key.timeSeconds)
    const exact = addRational(origin, mulRational(seconds, fps))
    const publicValue = toPublicRational(exact)
    if (publicValue === null) {
      throw new Error(
        `range-overflow: distance curve key "${key.id}" at ${key.timeSeconds}s exceeds the safe rational frame range`,
      )
    }
    return publicValue
  })
}

/**
 * Document-level M08 route owner: `distanceCurve[].timeSeconds` for routes
 * referenced by clip-scoped constraints or rig path drivers. Times are
 * relative to the referencing motion start (`pathStartFrame` /
 * `position.startFrame` fallback `rig.startFrame`), converted to exact
 * source-clock frames, mapped through the one transaction mapping, and
 * re-expressed as output-clock seconds `(mappedFrame - mappedOrigin) /
 * outputFps`. FPS conversion therefore preserves authored seconds while
 * stretch/ripple retimes them exactly. Multiple distinct motion origins for
 * one route yield duplicate lanes and refuse the remap rather than picking an
 * arbitrary origin.
 */
export const BEZIER_ROUTE_TIME_OWNER: TimeOwnerRemapper = {
  kind: BEZIER_ROUTE_TIME_OWNER_KIND,
  lanes: () => [],
  applyLane: (clip) => clip,
  documentLanes: (document, clipId, hint) => {
    const sourceFps =
      hint?.clipsById?.get(clipId) !== undefined
        ? tryResolveClipFps(hint.clipsById.get(clipId)!)
        : null
    if (sourceFps === null || (document.bezierRoutes ?? []).length === 0) return []
    const originsByRoute = new Map<string, Set<number>>()
    const add = (routeId: string, originFrame: number): void => {
      const origins = originsByRoute.get(routeId) ?? new Set<number>()
      origins.add(originFrame)
      originsByRoute.set(routeId, origins)
    }
    for (const constraint of document.pathConstraints ?? []) {
      if (!documentScopedToClip(constraint, clipId) || constraint.pathRouteId === undefined) {
        continue
      }
      add(constraint.pathRouteId, constraint.pathStartFrame ?? 0)
    }
    for (const rig of document.cameraRigs ?? []) {
      if (!documentScopedToClip(rig, clipId) || rig.position.kind !== 'path') continue
      add(rig.position.routeId, rig.position.startFrame ?? rig.startFrame)
    }
    const lanes: TimeLaneSpec[] = []
    for (const route of document.bezierRoutes ?? []) {
      if (route.distanceCurve === undefined) continue
      const origins = originsByRoute.get(route.id)
      if (origins === undefined) continue
      for (const originFrame of origins) {
        const exactFrames = exactDistanceCurveFrames(route.distanceCurve, originFrame, sourceFps)
        lanes.push({
          laneId: `bezier-route:${route.id}`,
          ownerKind: BEZIER_ROUTE_TIME_OWNER_KIND,
          // Exact-frame collision detection applies instead of integer distinctness.
          distinctFrames: false,
          targetId: JSON.stringify([route.id, originFrame]),
          exactOriginFrame: { numerator: originFrame, denominator: 1 },
          exactFrames,
          frames: exactFrames.map((frame) =>
            Math.round(frame.numerator / frame.denominator),
          ),
        })
      }
    }
    return lanes
  },
  applyDocumentLane: (document, lane, _mapped, ctx, exactMapped) => {
    if (document.bezierRoutes === undefined || exactMapped === undefined) return document
    let parsed: unknown
    try {
      parsed = JSON.parse(lane.targetId ?? '[]')
    } catch {
      parsed = []
    }
    const parts = Array.isArray(parsed) ? parsed : []
    const routeId = typeof parts[0] === 'string' ? parts[0] : ''
    const originFrame = typeof parts[1] === 'number' ? parts[1] : 0
    const mappedOrigin = ctx.mapFrameRounded(originFrame)
    const times = exactMapped.map((frame) => (frame - mappedOrigin) / ctx.outputFps)
    let previous = -1
    for (const time of times) {
      if (!Number.isFinite(time) || time < 0 || !(time > previous)) {
        throw new Error(
          `bezier route "${routeId}" distance curve maps to non-increasing timeSeconds (${time}); refusing instead of writing an invalid curve`,
        )
      }
      previous = time
    }
    return {
      ...document,
      bezierRoutes: document.bezierRoutes.map((route) =>
        route.id !== routeId || route.distanceCurve === undefined
          ? route
          : {
              ...route,
              distanceCurve: route.distanceCurve.map((key, index) => ({
                ...cloneBezierDistanceKey(key),
                timeSeconds: times[index],
              })),
            },
      ),
    }
  },
}

/** All v45 document-level time owners, in enumeration order. */
export const DOCUMENT_TIME_OWNERS: readonly TimeOwnerRemapper[] = [
  CAMERA_RIG_TIME_OWNER,
  PATH_CONSTRAINT_TIME_OWNER,
  BEZIER_ROUTE_TIME_OWNER,
]

/** The built-in time owners, in enumeration order. */
export const BUILT_IN_TIME_OWNERS: readonly TimeOwnerRemapper[] = [
  clipClockRemapper,
  poseTrackRemapper,
  cameraTrackRemapper,
  cameraCutsRemapper,
  markerRemapper,
  textureVariantRemapper,
  propertyTrackRemapper,
  ANIMATION_LAYER_TIME_OWNER,
  NESTED_INSTANCE_TIME_OWNER,
  ...DOCUMENT_TIME_OWNERS,
]

/** The built-in registry used when no extension registry is supplied. */
export const TIME_OWNER_REGISTRY: ReadonlyMap<string, TimeOwnerRemapper> = (() => {
  const registry = new Map<string, TimeOwnerRemapper>()
  for (const remapper of BUILT_IN_TIME_OWNERS) registry.set(remapper.kind, remapper)
  return registry
})()

/**
 * Build a registry from the built-in allowlist plus extension remappers
 * (later lanes such as shot regions or nested sequences). Throws on a
 * duplicate or malformed remapper rather than silently replacing one.
 */
export function createTimeOwnerRegistry(
  extraRemappers: readonly TimeOwnerRemapper[] = [],
  base: ReadonlyMap<string, TimeOwnerRemapper> = TIME_OWNER_REGISTRY,
): ReadonlyMap<string, TimeOwnerRemapper> {
  const registry = new Map(base)
  for (const remapper of extraRemappers) {
    if (
      typeof remapper?.kind !== 'string' ||
      remapper.kind.trim().length === 0 ||
      typeof remapper.lanes !== 'function' ||
      typeof remapper.applyLane !== 'function'
    ) {
      throw new Error('Time owner remapper needs a non-empty kind, lanes() and applyLane()')
    }
    if (registry.has(remapper.kind)) {
      throw new Error(`Duplicate time owner remapper for kind "${remapper.kind}"`)
    }
    registry.set(remapper.kind, remapper)
  }
  return registry
}

/** One populated builtin owner with no remapper in the supplied registry. */
export interface UnregisteredTimeOwner {
  readonly ownerKind: string
  readonly laneIds: readonly string[]
}

/** Lane enumeration plus the unregistered-owner refusal surface. */
export interface EnumeratedTimeLanes {
  readonly lanes: readonly TimeLaneSpec[]
  readonly unregistered: readonly UnregisteredTimeOwner[]
  /**
   * Lane id -> kind of the remapper that enumerated it. The planner applies
   * each lane through exactly that remapper and refuses (rather than
   * falling back to a builtin) when it does not match the lane's owner kind.
   */
  readonly remapperKinds: ReadonlyMap<string, string>
}

/**
 * Enumerate every time lane a clip carries through `registry`. A populated
 * builtin owner kind missing from the registry is reported in
 * `unregistered` (by kind and lane ids) instead of being silently skipped;
 * the planner refuses such clips outright.
 */
export function enumerateTimeLanes(
  clip: AnimationClip,
  registry: ReadonlyMap<string, TimeOwnerRemapper> = TIME_OWNER_REGISTRY,
  hint?: TimeOwnerLaneHint,
): EnumeratedTimeLanes {
  const lanes: TimeLaneSpec[] = []
  const remapperKinds = new Map<string, string>()
  for (const remapper of registry.values()) {
    for (const lane of remapper.lanes(clip, hint)) {
      lanes.push(lane)
      if (!remapperKinds.has(lane.laneId)) remapperKinds.set(lane.laneId, remapper.kind)
    }
  }
  const unregistered: UnregisteredTimeOwner[] = []
  for (const builtin of BUILT_IN_TIME_OWNERS) {
    if (registry.has(builtin.kind)) continue
    const present = builtin.lanes(clip, hint)
    if (present.length > 0) {
      unregistered.push({
        ownerKind: builtin.kind,
        laneIds: present.map((lane) => lane.laneId),
      })
    }
  }
  return { lanes, unregistered, remapperKinds }
}

/**
 * Enumerate document-level v45 collection lanes scoped to `clipId` through
 * `registry`, plus `unregistered` when a populated document owner kind has
 * no registered remapper. Pure read; clips without v45 collections return
 * empty lanes.
 */
export function enumerateDocumentTimeLanes(
  document: ProjectDocument,
  clipId: string,
  registry: ReadonlyMap<string, TimeOwnerRemapper> = TIME_OWNER_REGISTRY,
  hint?: TimeOwnerLaneHint,
): EnumeratedTimeLanes {
  const lanes: TimeLaneSpec[] = []
  const remapperKinds = new Map<string, string>()
  // Document owners need the clip's fps to convert distance-curve seconds to
  // exact frames; default the cross-clip hint from the document's own clips.
  const effectiveHint: TimeOwnerLaneHint = {
    ...(hint?.clipsById === undefined
      ? {
          clipsById: new Map(
            ((document?.clips ?? []) as readonly AnimationClip[]).map(
              (candidate) => [candidate.id, candidate] as const,
            ),
          ),
        }
      : { clipsById: hint.clipsById }),
  }
  if (document !== null && typeof document === 'object') {
    for (const remapper of registry.values()) {
      if (remapper.documentLanes === undefined) continue
      for (const lane of remapper.documentLanes(document, clipId, effectiveHint)) {
        lanes.push(lane)
        if (!remapperKinds.has(lane.laneId)) remapperKinds.set(lane.laneId, remapper.kind)
      }
    }
  }
  const unregistered: UnregisteredTimeOwner[] = []
  for (const builtin of DOCUMENT_TIME_OWNERS) {
    if (registry.has(builtin.kind) || builtin.documentLanes === undefined) continue
    const present = builtin.documentLanes(document, clipId, effectiveHint)
    if (present.length > 0) {
      unregistered.push({
        ownerKind: builtin.kind,
        laneIds: present.map((lane) => lane.laneId),
      })
    }
  }
  return { lanes, unregistered, remapperKinds }
}

/** Stable digest of the v45 collection records scoped to one clip (stale-plan guard). */
export function documentOwnerDigest(
  document: ProjectDocument,
  clipId: string,
): string {
  if (document === null || typeof document !== 'object') return ''
  const scoped = {
    bezierRoutes: (document.bezierRoutes ?? []).filter((route) =>
      (document.pathConstraints ?? []).some(
        (c) => documentScopedToClip(c, clipId) && c.pathRouteId === route.id,
      ) ||
      (document.cameraRigs ?? []).some(
        (r) =>
          documentScopedToClip(r, clipId) &&
          r.position.kind === 'path' &&
          r.position.routeId === route.id,
      ),
    ),
    pathConstraints: (document.pathConstraints ?? []).filter((c) =>
      documentScopedToClip(c, clipId),
    ),
    cameraRigs: (document.cameraRigs ?? []).filter((r) =>
      documentScopedToClip(r, clipId),
    ),
  }
  const text = stableStringify(scoped)
  let hash = 0xcbf29ce4n
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index))
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return hash.toString(16).padStart(16, '0')
}

// ---------------------------------------------------------------------------
// Planner types.
// ---------------------------------------------------------------------------

/** Scope of a remap: every lane, or an explicit selected-lane set. */
export type TimeRemapScope =
  | { readonly kind: 'all' }
  | { readonly kind: 'selected'; readonly laneIds: readonly string[] }

export interface TimeRemapOptions {
  /** Lane scope; defaults to all lanes. `clip-clock` is always structural. */
  readonly scope?: TimeRemapScope
  /** Lane ids that must not move (locked dependencies), e.g. locked cameras. */
  readonly lockedLaneIds?: readonly string[]
  /** Remapper registry; defaults to the built-in allowlist. */
  readonly registry?: ReadonlyMap<string, TimeOwnerRemapper>
  /** Moved-key transaction budget; defaults to {@link MAX_TIME_REMAP_MOVED_KEYS}. */
  readonly maxMovedKeys?: number
  /** Per-lane moved-key budget; defaults to {@link MAX_TIME_REMAP_MOVED_KEYS_PER_LANE}. */
  readonly maxMovedKeysPerLane?: number
  /**
   * All clips by id (M07): lets the nested-instance remapper compute exact
   * instance spans and rescale local rates. `planDocumentTimeRemap`
   * supplies it automatically from the document.
   */
  readonly clipsById?: ReadonlyMap<string, AnimationClip>
  /**
   * Opt out of document-level v45 collection owners for `planDocumentTimeRemap`
   * (clip-only plans have no document anyway). Default false: document owners
   * follow the clip clock under both `all` and clip-authored `selected` scopes.
   */
  readonly excludeDocumentOwners?: boolean
}

export type TimeRemapIssueCode =
  | 'invalid-operation'
  | 'invalid-clip'
  | 'invalid-clip-fps'
  | 'invalid-options'
  | 'unknown-clip'
  | 'unregistered-time-owner'
  | 'duplicate-lane'
  | 'unknown-lane'
  | 'empty-scope'
  | 'fps-conversion-requires-all-lanes'
  | 'negative-time'
  | 'invalid-frame'
  | 'frame-out-of-range'
  | 'out-of-range-after-remap'
  | 'duplicate-source-frame'
  | 'invalid-camera-cuts'
  | 'displaced-frame-zero-cut'
  | 'key-collision'
  | 'locked-dependency'
  | 'over-budget'
  | 'range-overflow'
  | 'invalid-hold-rational'
  | 'hold-out-of-range'
  | 'unknown-locked-lane'
  | 'owner-kind-mismatch'
  | 'unsorted-lane'
  | 'remap-apply-failed'
  | 'rounding-displacement'
  | 'hold-rounding-displacement'
  | 'narrow-ramp-displacement'
  | 'duration-quantization'
  | 'crossing-eased-segment'
  | 'identity-conversion'

export interface TimeRemapIssue {
  readonly code: TimeRemapIssueCode
  readonly message: string
  readonly laneId?: string
  readonly ownerKind?: string
  readonly laneIds?: readonly string[]
  readonly sourceFrame?: number
  readonly targetFrame?: number
  /** Exact mapped frame at the output rate before rounding. */
  readonly exactTargetFrames?: Rational
  /** Exact mapped frame of the second key of a displaced adjacent 1-frame ramp. */
  readonly exactNextTargetFrames?: Rational
  /** Rounded integer span of a displaced adjacent 1-frame ramp. */
  readonly roundedSpanFrames?: number
  /** Exact-rational upper bound on a narrow ramp's fractional curve displacement. */
  readonly maxFractionalDisplacement?: Rational
  /** `targetFrame - exactTargetFrames` (signed, exact-derived). */
  readonly displacementFrames?: number
}

/** One key instant under the mapping, with its exact rounding displacement. */
export interface TimeRemapEntry {
  readonly sourceFrame: number
  readonly targetFrame: number
  /** Exact mapped output frame before nearest-integer rounding; null on overflow. */
  readonly exactTargetFrames: Rational | null
  /** `targetFrame - exactTargetFrames`; 0 when exact. */
  readonly displacementFrames: number
}

/** One remapped camera hold: both endpoints through the same mapping. */
export interface TimeRemapHoldPlan {
  readonly keyFrame: number
  readonly holdBefore: number
  /** Exact mapped hold length at the output rate before rounding. */
  readonly exactHoldAfterFrames: Rational | null
  readonly holdAfter: number
}

export interface TimeRemapLanePlan {
  readonly laneId: string
  readonly ownerKind: string
  readonly inScope: boolean
  readonly distinctFrames: boolean
  readonly entries: readonly TimeRemapEntry[]
  readonly holds: readonly TimeRemapHoldPlan[]
  readonly movedCount: number
  readonly unchangedCount: number
  readonly maxAbsDisplacementFrames: number
  /** Exact worst fractional displacement bound over this lane's 1-frame ramps. */
  readonly maxNarrowRampFractionalDisplacement: Rational
}

/**
 * Exact-rational fractional interpolation displacement for one adjacent
 * 1-frame key pair (`sourceFrame`, `sourceFrame + 1`) on a distinct-frames
 * lane. Under linear interpolation, the source curve is displaced by at most
 * `maxFractionalDisplacement` of the ramp's value delta at any fractional
 * source time inside the pair (endpoint rounding errors `d0`, `d1` divided
 * by the rounded output span `nextTargetFrame - targetFrame`).
 */
export interface TimeRemapNarrowRampDisplacement {
  readonly laneId: string
  readonly ownerKind: string
  readonly sourceFrame: number
  readonly targetFrame: number
  readonly nextTargetFrame: number
  readonly exactTargetFrames: Rational
  readonly exactNextTargetFrames: Rational
  readonly roundedSpanFrames: number
  readonly maxFractionalDisplacement: Rational
}

/** Two or more distinct source frames collapsing onto one lane frame. */
export interface TimeRemapCollision {
  readonly laneId: string
  readonly ownerKind: string
  readonly targetFrame: number
  readonly sourceFrames: readonly number[]
}

export interface TimeRemapEndpoint {
  readonly fps: ClipFps | null
  readonly endFrame: number
  /** Exact duration `endFrame / fps` as a reduced rational of seconds. */
  readonly durationSeconds: Rational | null
  readonly loop: boolean
}

export interface TimeRemapCounts {
  readonly totalLanes: number
  readonly inScopeLanes: number
  readonly untouchedLanes: number
  readonly keysInScope: number
  readonly movedKeys: number
  readonly unchangedKeys: number
  readonly holdsInScope: number
  readonly holdsChanged: number
  readonly narrowRampsInScope: number
  readonly narrowRampsDisplaced: number
  readonly collisions: number
  readonly errors: number
  readonly warnings: number
}

/**
 * A pure dry-run result. `nextClip` is the single-transaction replacement
 * (null whenever `errors` is non-empty); applying the plan replaces exactly
 * this clip, so one session apply is one undo step. `digest` is the source
 * clip's {@link clipContentDigest} at plan time: `applyTimeRemapPlan`
 * refuses (coded `stale-plan`) when the clip content no longer matches,
 * even at an unchanged clock.
 */
export interface TimeRemapPlan {
  readonly ok: boolean
  readonly clipId: string
  /** Content digest of the clip this plan was computed from ('' when unknown). */
  readonly digest: string
  readonly operation: TimeRemapOperation
  readonly errors: readonly TimeRemapIssue[]
  readonly warnings: readonly TimeRemapIssue[]
  /** Warnings beyond {@link MAX_TIME_REMAP_WARNINGS} that were counted, not listed. */
  readonly omittedWarningCount: number
  /** Displaced adjacent 1-frame ramps (≤ {@link MAX_TIME_REMAP_NARROW_RAMP_ROWS}). */
  readonly narrowRampDisplacements: readonly TimeRemapNarrowRampDisplacement[]
  readonly omittedNarrowRampCount: number
  /** Worst exact-rational fractional displacement bound in scope (0/1 when none). */
  readonly maxNarrowRampDisplacement: Rational
  readonly collisions: readonly TimeRemapCollision[]
  readonly lanes: readonly TimeRemapLanePlan[]
  readonly untouchedLaneIds: readonly string[]
  readonly counts: TimeRemapCounts
  readonly before: TimeRemapEndpoint | null
  readonly after: TimeRemapEndpoint | null
  readonly nextClip: AnimationClip | null
  /** Exact mapping context, used by document-level time owners (null on failure). */
  readonly timeContext: TimeRemapContext | null
  /** Full document rebuilt together when document owners are in scope (clip-only plans: null). */
  readonly nextDocument: ProjectDocument | null
  /** Digest of clip-scoped v45 records at plan time ('' when no document was supplied). */
  readonly documentOwnerDigest: string
}

// ---------------------------------------------------------------------------
// The planner.
// ---------------------------------------------------------------------------

function durationRational(endFrame: number, fps: ClipFps | null): Rational | null {
  if (fps === null || !Number.isSafeInteger(endFrame) || endFrame <= 0) return null
  let num = BigInt(endFrame)
  let den = BigInt(fps)
  const divisor = gcdBigInt(num, den)
  num /= divisor
  den /= divisor
  return { numerator: Number(num), denominator: Number(den) }
}

function endpoint(
  fps: ClipFps | null,
  endFrame: number,
  loop: boolean,
): TimeRemapEndpoint {
  return { fps, endFrame, durationSeconds: durationRational(endFrame, fps), loop }
}

function emptyCounts(): TimeRemapCounts {
  return {
    totalLanes: 0,
    inScopeLanes: 0,
    untouchedLanes: 0,
    keysInScope: 0,
    movedKeys: 0,
    unchangedKeys: 0,
    holdsInScope: 0,
    holdsChanged: 0,
    narrowRampsInScope: 0,
    narrowRampsDisplaced: 0,
    collisions: 0,
    errors: 0,
    warnings: 0,
  }
}

function failurePlan(
  clipId: string,
  operation: TimeRemapOperation,
  errors: TimeRemapIssue[],
  before: TimeRemapEndpoint | null,
): TimeRemapPlan {
  return {
    ok: false,
    clipId,
    digest: '',
    operation,
    errors,
    warnings: [],
    omittedWarningCount: 0,
    narrowRampDisplacements: [],
    omittedNarrowRampCount: 0,
    maxNarrowRampDisplacement: { numerator: 0, denominator: 1 },
    collisions: [],
    lanes: [],
    untouchedLaneIds: [],
    counts: { ...emptyCounts(), errors: errors.length },
    before,
    after: null,
    nextClip: null,
    timeContext: null,
    nextDocument: null,
    documentOwnerDigest: '',
  }
}

/**
 * Plan a remap of one clip. Pure: the input clip is never mutated, and every
 * domain problem (invalid operation, unregistered owner, collision, locked
 * dependency, over-budget move, displaced frame-zero cut, negative time) is
 * reported in `errors`/`collisions`/`warnings` instead of thrown, so a dry
 * run can list them all before anything is applied.
 */
export function planTimeRemap(
  clip: AnimationClip,
  operation: TimeRemapOperation,
  options: TimeRemapOptions = {},
): TimeRemapPlan {
  const errors: TimeRemapIssue[] = []
  const warnings: TimeRemapIssue[] = []
  let omittedWarnings = 0
  const pushWarning = (issue: TimeRemapIssue): void => {
    if (warnings.length < MAX_TIME_REMAP_WARNINGS) warnings.push(issue)
    else omittedWarnings += 1
  }

  const clipId = typeof clip?.id === 'string' && clip.id.trim().length > 0 ? clip.id : ''
  const sourceFps = clip !== null && typeof clip === 'object' ? tryResolveClipFps(clip) : null
  const endFrameValid =
    Number.isSafeInteger(clip?.endFrame) && (clip.endFrame as number) > 0
  const before =
    clip !== null && typeof clip === 'object'
      ? endpoint(sourceFps, clip.endFrame, clip.loop === true)
      : null

  const digest =
    clip !== null && typeof clip === 'object' ? clipContentDigest(clip) : ''

  if (clipId.length === 0) {
    errors.push({ code: 'invalid-clip', message: 'clip id must be a non-empty string' })
  }
  if (clip === null || typeof clip !== 'object' || !Array.isArray(clip.tracks)) {
    errors.push({
      code: 'invalid-clip',
      message: `clip "${clipId}" must carry a tracks array (pose enumeration requires it); refusing to plan against a structurally incomplete clip`,
    })
  }
  if (!endFrameValid) {
    errors.push({
      code: 'invalid-clip',
      message: `clip "${clipId}" end frame must be a positive integer; received ${String(clip?.endFrame)}`,
    })
  }
  if (sourceFps === null) {
    errors.push({
      code: 'invalid-clip-fps',
      message: `clip "${clipId}" fps must be one of 24, 30, 48, 60 (or omitted for 24); received ${String(
        (clip as { readonly fps?: unknown } | null)?.fps,
      )}`,
    })
  }

  const registry = options.registry ?? TIME_OWNER_REGISTRY
  const maxMovedKeys = options.maxMovedKeys ?? MAX_TIME_REMAP_MOVED_KEYS
  const maxMovedKeysPerLane =
    options.maxMovedKeysPerLane ?? MAX_TIME_REMAP_MOVED_KEYS_PER_LANE
  if (!Number.isSafeInteger(maxMovedKeys) || maxMovedKeys < 0) {
    errors.push({
      code: 'invalid-options',
      message: `maxMovedKeys must be a non-negative integer; received ${String(options.maxMovedKeys)}`,
    })
  }
  if (!Number.isSafeInteger(maxMovedKeysPerLane) || maxMovedKeysPerLane < 0) {
    errors.push({
      code: 'invalid-options',
      message: `maxMovedKeysPerLane must be a non-negative integer; received ${String(options.maxMovedKeysPerLane)}`,
    })
  }

  // --- Operation validation and mapping construction. ----------------------
  let mapping: TimeMapping | null = null
  let outputFps: ClipFps | null = sourceFps
  let identityConversion = false
  const invalidOperation = (message: string): void => {
    errors.push({ code: 'invalid-operation', message })
  }
  const requireOperationFrame = (value: number, label: string): boolean => {
    if (!Number.isSafeInteger(value)) {
      invalidOperation(`${label} must be a safe integer frame; received ${String(value)}`)
      return false
    }
    if (value < 0) {
      invalidOperation(`${label} must not be negative; received ${value}`)
      return false
    }
    return true
  }
  const requireDuration = (value: number, label: string): boolean => {
    if (!Number.isSafeInteger(value) || value <= 0) {
      invalidOperation(
        `${label} must be a positive integer number of source frames; received ${String(value)}`,
      )
      return false
    }
    return true
  }

  if (operation === null || typeof operation !== 'object') {
    invalidOperation('time remap operation must be an object with a kind')
  } else if (operation.kind === 'stretch-interval') {
    const aOk = requireOperationFrame(operation.startFrame, 'stretch start frame A')
    const bOk = requireOperationFrame(operation.endFrameExclusive, 'stretch end frame B')
    const dOk = requireDuration(operation.durationFrames, 'stretch duration D')
    if (aOk && bOk && operation.endFrameExclusive <= operation.startFrame) {
      invalidOperation(
        `stretch interval [${operation.startFrame}, ${operation.endFrameExclusive}) must be non-empty (A < B)`,
      )
    }
    if (bOk && endFrameValid && operation.endFrameExclusive > clip.endFrame) {
      invalidOperation(
        `stretch end frame B=${operation.endFrameExclusive} exceeds clip "${clipId}" end frame ${clip.endFrame}`,
      )
    }
    if (aOk && bOk && dOk && operation.endFrameExclusive > operation.startFrame) {
      mapping = {
        type: 'stretch',
        a: bigInt(operation.startFrame),
        b: bigInt(operation.endFrameExclusive),
        span: bigInt(operation.endFrameExclusive - operation.startFrame),
        duration: bigInt(operation.durationFrames),
      }
    }
  } else if (operation.kind === 'insert-gap') {
    const atOk = requireOperationFrame(operation.atFrame, 'insert frame')
    const dOk = requireDuration(operation.durationFrames, 'insert duration')
    if (atOk && endFrameValid && operation.atFrame > clip.endFrame) {
      invalidOperation(
        `insert frame ${operation.atFrame} exceeds clip "${clipId}" end frame ${clip.endFrame}`,
      )
    }
    if (atOk && dOk && (!endFrameValid || operation.atFrame <= clip.endFrame)) {
      mapping = {
        type: 'ripple',
        at: bigInt(operation.atFrame),
        duration: bigInt(operation.durationFrames),
      }
    }
  } else if (operation.kind === 'convert-fps') {
    if (!isSupportedClipFps(operation.targetFps)) {
      invalidOperation(
        `target fps must be one of 24, 30, 48, 60; received ${String(operation.targetFps)}`,
      )
    } else if (sourceFps !== null) {
      outputFps = operation.targetFps
      identityConversion = operation.targetFps === sourceFps
      mapping = {
        type: 'scale',
        ratio: bigRational(BigInt(operation.targetFps), BigInt(sourceFps)),
      }
    }
  } else {
    invalidOperation(
      `unknown time remap operation kind ${String((operation as { readonly kind?: unknown }).kind)}`,
    )
  }

  // --- Lane enumeration through the registry (unregistered = refusal). -----
  // Enumeration is contained: a remapper throwing on a malformed clip (e.g.
  // missing tracks) becomes a coded refusal, never a planner throw.
  let specs: TimeLaneSpec[] = []
  let unregistered: UnregisteredTimeOwner[] = []
  let remapperKinds: ReadonlyMap<string, string> = new Map()
  if (clip !== null && typeof clip === 'object') {
    try {
      const enumerated = enumerateTimeLanes(clip, registry, {
        ...(options.clipsById === undefined ? {} : { clipsById: options.clipsById }),
      })
      specs = [...enumerated.lanes]
      unregistered = [...enumerated.unregistered]
      remapperKinds = enumerated.remapperKinds
    } catch (error) {
      errors.push({
        code: 'invalid-clip',
        message: `lane enumeration failed for clip "${clipId}": ${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }
  for (const owner of unregistered) {
    errors.push({
      code: 'unregistered-time-owner',
      ownerKind: owner.ownerKind,
      laneIds: owner.laneIds,
      message: `clip "${clipId}" carries time owner "${owner.ownerKind}" (lanes: ${owner.laneIds.join(', ')}) but no remapper is registered for it in the supplied registry; register one with createTimeOwnerRegistry or supply the full built-in registry`,
    })
  }

  const seenLaneIds = new Set<string>()
  const duplicateLaneIds = new Set<string>()
  for (const spec of specs) {
    if (seenLaneIds.has(spec.laneId)) duplicateLaneIds.add(spec.laneId)
    seenLaneIds.add(spec.laneId)
  }
  for (const laneId of duplicateLaneIds) {
    errors.push({
      code: 'duplicate-lane',
      laneId,
      message: `clip "${clipId}" enumerates time lane "${laneId}" more than once; refusing to remap ambiguous lanes`,
    })
  }

  // A lane applies through the remapper that enumerated it — never a builtin
  // fallback for a mismatched owner kind.
  for (const spec of specs) {
    const enumeratingKind = remapperKinds.get(spec.laneId)
    if (enumeratingKind === undefined || enumeratingKind !== spec.ownerKind) {
      errors.push({
        code: 'owner-kind-mismatch',
        laneId: spec.laneId,
        ownerKind: spec.ownerKind,
        message: `time lane "${spec.laneId}" declares owner kind "${spec.ownerKind}" but was enumerated by remapper "${enumeratingKind ?? 'unknown'}"; refusing to apply it through a different remapper`,
      })
    }
  }

  // --- Scope resolution. ----------------------------------------------------
  const scope = options.scope ?? { kind: 'all' }
  const specByLaneId = new Map(specs.map((spec) => [spec.laneId, spec]))
  const selectedLaneIds = new Set<string>()
  if (scope.kind === 'selected') {
    if (!Array.isArray(scope.laneIds) || scope.laneIds.length === 0) {
      errors.push({
        code: 'empty-scope',
        message:
          'selected-lane scope must name at least one lane explicitly; omit scope to remap all lanes',
      })
    } else {
      for (const laneId of scope.laneIds) {
        selectedLaneIds.add(laneId)
        if (!specByLaneId.has(laneId)) {
          errors.push({
            code: 'unknown-lane',
            laneId,
            message: `time lane "${laneId}" does not exist on clip "${clipId}" (known lanes: ${[...specByLaneId.keys()].join(', ') || 'none'})`,
          })
        }
      }
    }
  }
  const inScopeOf = (spec: TimeLaneSpec): boolean =>
    spec.ownerKind === 'clip-clock' ||
    scope.kind === 'all' ||
    selectedLaneIds.has(spec.laneId)

  if (operation?.kind === 'convert-fps' && scope.kind === 'selected') {
    const excluded = specs
      .filter((spec) => spec.ownerKind !== 'clip-clock' && !selectedLaneIds.has(spec.laneId))
      .map((spec) => spec.laneId)
    if (excluded.length > 0) {
      errors.push({
        code: 'fps-conversion-requires-all-lanes',
        laneIds: excluded,
        message: `FPS conversion changes the clip clock for every lane; selected-lane scope would keep frame numbers on ${excluded.join(', ')} and silently retime them in seconds. Convert with all lanes in scope, or stretch/insert within one rate instead`,
      })
    }
  }

  // --- Structural endpoint under the mapping. -------------------------------
  let afterEndFrame: number | null = null
  let after: TimeRemapEndpoint | null = null
  if (mapping !== null && endFrameValid && sourceFps !== null && outputFps !== null) {
    const exactEnd = mapExact(mapping, bigInt(clip.endFrame))
    const roundedEnd = roundRational(exactEnd)
    if (roundedEnd > BigInt(Number.MAX_SAFE_INTEGER) || roundedEnd < 1n) {
      errors.push({
        code: 'range-overflow',
        message: `mapped end frame for clip "${clipId}" is outside the safe positive range`,
      })
    } else {
      afterEndFrame = Number(roundedEnd)
      after = endpoint(outputFps, afterEndFrame, clip.loop === true)
    }
  }

  const ctx: TimeRemapContext = {
    sourceFps: sourceFps ?? 24,
    outputFps: outputFps ?? sourceFps ?? 24,
    ...(options.clipsById === undefined ? {} : { clipsById: options.clipsById }),
    afterEndFrame: afterEndFrame ?? clip?.endFrame ?? 0,
    afterFps:
      operation?.kind === 'convert-fps' && !identityConversion && outputFps !== null
        ? outputFps
        : undefined,
    mapFrameExactRational: (frame) => {
      if (mapping === null) throw new Error('no time mapping is available')
      const rational = bigRational(BigInt(frame.numerator), BigInt(frame.denominator))
      return toPublicRational(mapExact(mapping, rational)) ?? {
        numerator: 0,
        denominator: 1,
      }
    },
    mapFrameExact: (frame) => {
      if (mapping === null) throw new Error('no time mapping is available')
      const rational = tryNumberToRational(frame)
      if (rational === null) {
        throw new Error(`invalid-hold-rational: time value ${frame} needs a denominator beyond 1e12`)
      }
      return toPublicRational(mapExact(mapping, rational)) ?? {
        numerator: 0,
        denominator: 1,
      }
    },
    mapFrameRounded: (frame) => {
      if (mapping === null) throw new Error('no time mapping is available')
      const rational = tryNumberToRational(frame)
      if (rational === null) {
        throw new Error(`invalid-hold-rational: time value ${frame} needs a denominator beyond 1e12`)
      }
      return Number(roundRational(mapExact(mapping, rational)))
    },
    mapFrameExactAt: (keyFrame, offset) => {
      if (mapping === null) throw new Error('no time mapping is available')
      const rational = tryNumberToRational(offset)
      if (rational === null) {
        throw new Error(`invalid-hold-rational: hold offset ${offset} needs a denominator beyond 1e12`)
      }
      const at = addRational(bigInt(keyFrame), rational)
      return toPublicRational(mapExact(mapping, at)) ?? { numerator: 0, denominator: 1 }
    },
    mapFrameRoundedAt: (keyFrame, offset) => {
      if (mapping === null) throw new Error('no time mapping is available')
      const rational = tryNumberToRational(offset)
      if (rational === null) {
        throw new Error(`invalid-hold-rational: hold offset ${offset} needs a denominator beyond 1e12`)
      }
      const at = addRational(bigInt(keyFrame), rational)
      return Number(roundRational(mapExact(mapping, at)))
    },
  }

  // --- Per-lane validation, mapping, collisions, holds. ---------------------
  const lockedLaneIds = new Set(options.lockedLaneIds ?? [])
  for (const laneId of lockedLaneIds) {
    if (!specByLaneId.has(laneId)) {
      errors.push({
        code: 'unknown-locked-lane',
        laneId,
        message: `locked lane "${laneId}" does not exist on clip "${clipId}" (known lanes: ${[...specByLaneId.keys()].join(', ') || 'none'}); lock ids are refused when unknown instead of being silently ignored`,
      })
    }
  }
  const collisions: TimeRemapCollision[] = []
  const lanePlans: TimeRemapLanePlan[] = []
  const narrowRampDisplacements: TimeRemapNarrowRampDisplacement[] = []
  let omittedNarrowRamps = 0
  let globalMaxNarrowRampBound: BigRational = { n: 0n, d: 1n }
  const laneFrameMaps = new Map<string, ReadonlyMap<number, number>>()
  const untouchedLaneIds: string[] = []
  let keysInScope = 0
  let movedKeys = 0
  let unchangedKeys = 0
  let holdsInScope = 0
  let holdsChanged = 0
  let narrowRampsInScope = 0
  let narrowRampsDisplaced = 0
  const boundaries =
    mapping !== null && operation !== null && typeof operation === 'object'
      ? frameBoundaries(operation)
      : []

  for (const spec of specs) {
    const inScope = inScopeOf(spec)
    const isClock = spec.ownerKind === 'clip-clock'
    if (!inScope) untouchedLaneIds.push(spec.laneId)

    // Input frame validation (one finding per problem kind per lane).
    let badFrame: number | undefined
    let negativeFrame: number | undefined
    let outOfRangeFrame: number | undefined
    for (const frame of spec.frames) {
      if (!Number.isSafeInteger(frame)) badFrame ??= frame
      else if (frame < 0) negativeFrame ??= frame
      else if (endFrameValid && frame > clip.endFrame) outOfRangeFrame ??= frame
    }
    if (badFrame !== undefined) {
      errors.push({
        code: 'invalid-frame',
        laneId: spec.laneId,
        ownerKind: spec.ownerKind,
        sourceFrame: badFrame,
        message: `lane "${spec.laneId}" on clip "${clipId}" carries a non-integer key frame ${String(badFrame)}; refusing to remap invalid authored time`,
      })
    }
    if (negativeFrame !== undefined) {
      errors.push({
        code: 'negative-time',
        laneId: spec.laneId,
        ownerKind: spec.ownerKind,
        sourceFrame: negativeFrame,
        message: `lane "${spec.laneId}" on clip "${clipId}" carries negative time at frame ${negativeFrame}; refusing to remap`,
      })
    }
    if (outOfRangeFrame !== undefined) {
      errors.push({
        code: 'frame-out-of-range',
        laneId: spec.laneId,
        ownerKind: spec.ownerKind,
        sourceFrame: outOfRangeFrame,
        message: `lane "${spec.laneId}" on clip "${clipId}" carries key frame ${outOfRangeFrame} beyond the clip end frame ${clip.endFrame}`,
      })
    }

    // Stored order is authored state: never silently re-sort it away. The
    // remap output is frame-sorted per lane, so an unsorted lane is named.
    let unsorted = false
    for (let index = 1; index < spec.frames.length; index += 1) {
      if (spec.frames[index] < spec.frames[index - 1]) unsorted = true
    }
    if (unsorted) {
      pushWarning({
        code: 'unsorted-lane',
        laneId: spec.laneId,
        ownerKind: spec.ownerKind,
        message: `lane "${spec.laneId}" on clip "${clipId}" is stored out of frame order ([${spec.frames.join(', ')}]); the remapped lane is written sorted by mapped frame`,
      })
    }

    if (spec.distinctFrames) {
      const seenFrames = new Set<number>()
      const dupFrames = new Set<number>()
      for (const frame of spec.frames) {
        if (seenFrames.has(frame)) dupFrames.add(frame)
        seenFrames.add(frame)
      }
      for (const frame of dupFrames) {
        errors.push({
          code: 'duplicate-source-frame',
          laneId: spec.laneId,
          ownerKind: spec.ownerKind,
          sourceFrame: frame,
          message: `lane "${spec.laneId}" on clip "${clipId}" already repeats source frame ${frame}; refusing to remap a lane that is invalid before the edit`,
        })
      }
    }

    if (spec.ownerKind === 'camera-cuts' && spec.frames.length > 0) {
      let cutsValid = spec.frames[0] === 0
      for (let i = 1; i < spec.frames.length; i += 1) {
        if (!(spec.frames[i] > spec.frames[i - 1])) cutsValid = false
      }
      if (!cutsValid) {
        errors.push({
          code: 'invalid-camera-cuts',
          laneId: spec.laneId,
          ownerKind: spec.ownerKind,
          message: `camera cuts on clip "${clipId}" must start at frame 0 and be strictly ascending; received [${spec.frames.join(', ')}]`,
        })
      }
    }

    // Entries: exact absolute mapping, then nearest-integer ties-up.
    const entries: TimeRemapEntry[] = []
    const frameMap = new Map<number, number>()
    let laneMoved = 0
    let laneMaxAbsDisplacement: BigRational = { n: 0n, d: 1n }
    let laneMaxNarrowRampBound: BigRational = { n: 0n, d: 1n }
    const targetsByFrame = new Map<number, number[]>()
    for (const frame of spec.frames) {
      if (!inScope || mapping === null || !Number.isSafeInteger(frame) || frame < 0) {
        const entry: TimeRemapEntry = {
          sourceFrame: frame,
          targetFrame: frame,
          exactTargetFrames: Number.isSafeInteger(frame)
            ? { numerator: frame, denominator: 1 }
            : null,
          displacementFrames: 0,
        }
        entries.push(entry)
        frameMap.set(frame, frame)
        continue
      }
      const exact = mapExact(mapping, bigInt(frame))
      const roundedBig = roundRational(exact)
      const overflow = roundedBig > BigInt(Number.MAX_SAFE_INTEGER)
      if (overflow) {
        errors.push({
          code: 'range-overflow',
          laneId: spec.laneId,
          ownerKind: spec.ownerKind,
          sourceFrame: frame,
          message: `lane "${spec.laneId}" frame ${frame} maps outside the safe integer range on clip "${clipId}"`,
        })
      }
      const targetFrame = Number(roundedBig)
      const displacement = subRational(bigRational(roundedBig, 1n), exact)
      const absDisplacement: BigRational =
        displacement.n < 0n ? { n: -displacement.n, d: displacement.d } : displacement
      if (compareRational(absDisplacement, laneMaxAbsDisplacement) > 0) {
        laneMaxAbsDisplacement = absDisplacement
      }
      const exactPublic = toPublicRational(exact)
      if (exactPublic === null) {
        errors.push({
          code: 'range-overflow',
          laneId: spec.laneId,
          ownerKind: spec.ownerKind,
          sourceFrame: frame,
          message: `lane "${spec.laneId}" frame ${frame} maps outside the safe rational range on clip "${clipId}"`,
        })
      }
      const displacementFrames = rationalToNumber(displacement)
      entries.push({
        sourceFrame: frame,
        targetFrame,
        exactTargetFrames: exactPublic,
        displacementFrames,
      })
      frameMap.set(frame, targetFrame)
      if (targetFrame !== frame) laneMoved += 1
      if (spec.distinctFrames) {
        const group = targetsByFrame.get(targetFrame) ?? []
        group.push(frame)
        targetsByFrame.set(targetFrame, group)
      }
      if (displacement.n !== 0n) {
        pushWarning({
          code: 'rounding-displacement',
          laneId: spec.laneId,
          ownerKind: spec.ownerKind,
          sourceFrame: frame,
          targetFrame,
          ...(exactPublic === null ? {} : { exactTargetFrames: exactPublic }),
          displacementFrames,
          message: `lane "${spec.laneId}" frame ${frame} maps to exact ${exactPublic === null ? '?' : `${exactPublic.numerator}/${exactPublic.denominator}`} at ${String(outputFps)} fps and rounds to ${targetFrame} (displacement ${displacementFrames} frames)`,
        })
      }
    }
    laneFrameMaps.set(spec.laneId, frameMap)

    // Adjacent 1-frame keys ("narrow ramps"): under a non-integer stretch
    // their rounded endpoints displace fractional interpolation values even
    // when each key's rounding warning is already listed. Disclose an exact
    // rational upper bound on that displacement as a fraction of the ramp's
    // value delta: max(|d0|, |d1|) / (rounded target span), where
    // d = rounded - exact at each endpoint. Pure read of `entries`; no writes.
    if (inScope && mapping !== null && spec.distinctFrames) {
      for (let index = 0; index + 1 < entries.length; index += 1) {
        const first = entries[index]
        const second = entries[index + 1]
        if (second.sourceFrame - first.sourceFrame !== 1) continue
        if (first.exactTargetFrames === null || second.exactTargetFrames === null) continue
        const roundedSpan = second.targetFrame - first.targetFrame
        if (roundedSpan <= 0) continue
        narrowRampsInScope += 1
        const exact0 = bigRational(
          BigInt(first.exactTargetFrames.numerator),
          BigInt(first.exactTargetFrames.denominator),
        )
        const exact1 = bigRational(
          BigInt(second.exactTargetFrames.numerator),
          BigInt(second.exactTargetFrames.denominator),
        )
        const d0 = absRational(subRational(bigInt(first.targetFrame), exact0))
        const d1 = absRational(subRational(bigInt(second.targetFrame), exact1))
        const bound = divRational(
          compareRational(d0, d1) >= 0 ? d0 : d1,
          bigInt(roundedSpan),
        )
        if (compareRational(bound, laneMaxNarrowRampBound) > 0) laneMaxNarrowRampBound = bound
        if (compareRational(bound, globalMaxNarrowRampBound) > 0) {
          globalMaxNarrowRampBound = bound
        }
        if (bound.n === 0n) continue
        narrowRampsDisplaced += 1
        const exact0Public = toPublicRational(exact0)
        const exact1Public = toPublicRational(exact1)
        const boundPublic = toPublicRational(bound)
        if (exact0Public === null || exact1Public === null || boundPublic === null) continue
        if (narrowRampDisplacements.length < MAX_TIME_REMAP_NARROW_RAMP_ROWS) {
          narrowRampDisplacements.push({
            laneId: spec.laneId,
            ownerKind: spec.ownerKind,
            sourceFrame: first.sourceFrame,
            targetFrame: first.targetFrame,
            nextTargetFrame: second.targetFrame,
            exactTargetFrames: exact0Public,
            exactNextTargetFrames: exact1Public,
            roundedSpanFrames: roundedSpan,
            maxFractionalDisplacement: boundPublic,
          })
        } else {
          omittedNarrowRamps += 1
        }
        pushWarning({
          code: 'narrow-ramp-displacement',
          laneId: spec.laneId,
          ownerKind: spec.ownerKind,
          sourceFrame: first.sourceFrame,
          targetFrame: first.targetFrame,
          exactTargetFrames: exact0Public,
          exactNextTargetFrames: exact1Public,
          roundedSpanFrames: roundedSpan,
          maxFractionalDisplacement: boundPublic,
          message: `narrow 1-frame ramp ${first.sourceFrame}->${first.sourceFrame + 1} on lane "${spec.laneId}" of clip "${clipId}" maps exactly to ${exact0Public.numerator}/${exact0Public.denominator}->${exact1Public.numerator}/${exact1Public.denominator} and rounds to ${first.targetFrame}->${second.targetFrame}; fractional curve displacement bound ${boundPublic.numerator}/${boundPublic.denominator} of the ramp value delta`,
        })
      }
    }

    for (const [targetFrame, sourceFrames] of targetsByFrame) {
      if (sourceFrames.length < 2) continue
      const sorted = [...sourceFrames].sort((a, b) => a - b)
      collisions.push({
        laneId: spec.laneId,
        ownerKind: spec.ownerKind,
        targetFrame,
        sourceFrames: sorted,
      })
      errors.push({
        code: 'key-collision',
        laneId: spec.laneId,
        ownerKind: spec.ownerKind,
        targetFrame,
        message: `distinct keys at frames ${sorted.join(', ')} on lane "${spec.laneId}" of clip "${clipId}" collapse onto frame ${targetFrame}; refusing instead of silently merging them`,
      })
    }

    if (spec.ownerKind === 'camera-cuts' && inScope && mapping !== null) {
      for (const entry of entries) {
        if (entry.sourceFrame === 0 && entry.targetFrame !== 0) {
          errors.push({
            code: 'displaced-frame-zero-cut',
            laneId: spec.laneId,
            ownerKind: spec.ownerKind,
            sourceFrame: 0,
            targetFrame: entry.targetFrame,
            message: `frame-zero camera cut on clip "${clipId}" would move to frame ${entry.targetFrame}; the sequence must start at frame 0`,
          })
        }
      }
    }

    // Holds: map both endpoints through the same absolute mapping.
    const holdPlans: TimeRemapHoldPlan[] = []
    let laneHoldsChanged = 0
    for (const hold of spec.holds ?? []) {
      if (!Number.isSafeInteger(hold.keyFrame) || hold.keyFrame < 0) {
        errors.push({
          code: 'invalid-frame',
          laneId: spec.laneId,
          ownerKind: spec.ownerKind,
          sourceFrame: hold.keyFrame,
          message: `lane "${spec.laneId}" hold key frame must be a non-negative integer; received ${String(hold.keyFrame)}`,
        })
        continue
      }
      if (!Number.isFinite(hold.hold) || hold.hold < 0) {
        errors.push({
          code: 'invalid-frame',
          laneId: spec.laneId,
          ownerKind: spec.ownerKind,
          sourceFrame: hold.keyFrame,
          message: `lane "${spec.laneId}" hold at frame ${hold.keyFrame} must be finite and non-negative; received ${String(hold.hold)}`,
        })
        continue
      }
      // Archive-valid finite holds can still have no exact decimal rational
      // within denominator 1e12 (100/3, 0.1+0.2, 1e-13): refuse codedly in
      // every scope instead of throwing. Holds are validated before any
      // mapping arithmetic so ctx hold calls below can never fail this way.
      const holdRational = tryNumberToRational(hold.hold)
      if (holdRational === null) {
        errors.push({
          code: 'invalid-hold-rational',
          laneId: spec.laneId,
          ownerKind: spec.ownerKind,
          sourceFrame: hold.keyFrame,
          message: `lane "${spec.laneId}" hold ${hold.hold} at frame ${hold.keyFrame} on clip "${clipId}" has no exact rational within denominator 1e12; refusing instead of approximating authored time`,
        })
        holdPlans.push({
          keyFrame: hold.keyFrame,
          holdBefore: hold.hold,
          exactHoldAfterFrames: null,
          holdAfter: hold.hold,
        })
        continue
      }
      if (endFrameValid && hold.keyFrame + hold.hold > clip.endFrame) {
        errors.push({
          code: 'hold-out-of-range',
          laneId: spec.laneId,
          ownerKind: spec.ownerKind,
          sourceFrame: hold.keyFrame,
          message: `lane "${spec.laneId}" hold at frame ${hold.keyFrame} on clip "${clipId}" ends at ${hold.keyFrame + hold.hold}, beyond the clip end frame ${clip.endFrame}; refusing out-of-range holds (including overflow-scale lengths) instead of clamping them silently`,
        })
        holdPlans.push({
          keyFrame: hold.keyFrame,
          holdBefore: hold.hold,
          exactHoldAfterFrames: null,
          holdAfter: hold.hold,
        })
        continue
      }
      if (!inScope || mapping === null) {
        holdPlans.push({
          keyFrame: hold.keyFrame,
          holdBefore: hold.hold,
          exactHoldAfterFrames: toPublicRational(holdRational),
          holdAfter: hold.hold,
        })
        continue
      }
      const startExact = mapExact(mapping, bigInt(hold.keyFrame))
      const endExact = mapExact(
        mapping,
        addRational(bigInt(hold.keyFrame), holdRational),
      )
      const exactHold = subRational(endExact, startExact)
      const startRounded = roundRational(startExact)
      const endRounded = roundRational(endExact)
      const exactHoldPublic = toPublicRational(exactHold)
      const maxSafe = BigInt(Number.MAX_SAFE_INTEGER)
      if (
        exactHoldPublic === null ||
        startRounded > maxSafe ||
        endRounded > maxSafe ||
        endRounded < 0n
      ) {
        errors.push({
          code: 'range-overflow',
          laneId: spec.laneId,
          ownerKind: spec.ownerKind,
          sourceFrame: hold.keyFrame,
          message: `lane "${spec.laneId}" hold at frame ${hold.keyFrame} on clip "${clipId}" maps outside the safe integer range`,
        })
        holdPlans.push({
          keyFrame: hold.keyFrame,
          holdBefore: hold.hold,
          exactHoldAfterFrames: exactHoldPublic,
          holdAfter: hold.hold,
        })
        continue
      }
      const holdAfter = Number(endRounded) - Number(startRounded)
      holdPlans.push({
        keyFrame: hold.keyFrame,
        holdBefore: hold.hold,
        exactHoldAfterFrames: exactHoldPublic,
        holdAfter,
      })
      holdsInScope += 1
      if (holdAfter !== hold.hold) laneHoldsChanged += 1
      const holdDisplacement = subRational(bigRational(BigInt(holdAfter), 1n), exactHold)
      const absHoldDisplacement: BigRational =
        holdDisplacement.n < 0n
          ? { n: -holdDisplacement.n, d: holdDisplacement.d }
          : holdDisplacement
      if (compareRational(absHoldDisplacement, laneMaxAbsDisplacement) > 0) {
        laneMaxAbsDisplacement = absHoldDisplacement
      }
      if (holdDisplacement.n !== 0n) {
        pushWarning({
          code: 'hold-rounding-displacement',
          laneId: spec.laneId,
          ownerKind: spec.ownerKind,
          sourceFrame: hold.keyFrame,
          targetFrame: frameMap.get(hold.keyFrame) ?? hold.keyFrame,
          displacementFrames: rationalToNumber(holdDisplacement),
          message: `lane "${spec.laneId}" hold at key frame ${hold.keyFrame} maps from ${hold.hold} to exact ${exactHoldPublic === null ? '?' : `${exactHoldPublic.numerator}/${exactHoldPublic.denominator}`} frames and rounds to ${holdAfter}`,
        })
      }
    }
    holdsChanged += laneHoldsChanged

    // Eased segments bent by a boundary survive only as endpoint retiming in
    // this phase; surface every crossing instead of hiding the shape change.
    if (inScope && mapping !== null && mapping.type !== 'scale') {
      for (const segment of spec.easedSegments ?? []) {
        const crosses = boundaries.some(
          (boundary) => segment.lowerFrame < boundary && boundary < segment.upperFrame,
        )
        if (crosses) {
          pushWarning({
            code: 'crossing-eased-segment',
            laneId: spec.laneId,
            ownerKind: spec.ownerKind,
            sourceFrame: segment.lowerFrame,
            targetFrame: frameMap.get(segment.lowerFrame) ?? segment.lowerFrame,
            message: `eased segment on lane "${spec.laneId}" from frame ${segment.lowerFrame} to ${segment.upperFrame} crosses a remap boundary on clip "${clipId}"; endpoints retime but the eased shape inside the stretched span is not subdivided in this phase`,
          })
        }
      }
    }

    if (inScope && !isClock) {
      keysInScope += entries.length
      movedKeys += laneMoved
      unchangedKeys += entries.length - laneMoved
      if (laneMoved > maxMovedKeysPerLane) {
        errors.push({
          code: 'over-budget',
          laneId: spec.laneId,
          ownerKind: spec.ownerKind,
          message: `lane "${spec.laneId}" on clip "${clipId}" would move ${laneMoved} keys, exceeding the per-lane moved-key budget of ${maxMovedKeysPerLane}`,
        })
      }
    }

    if (
      inScope &&
      lockedLaneIds.has(spec.laneId) &&
      (laneMoved > 0 || laneHoldsChanged > 0)
    ) {
      errors.push({
        code: 'locked-dependency',
        laneId: spec.laneId,
        ownerKind: spec.ownerKind,
        message: `lane "${spec.laneId}" on clip "${clipId}" is locked (a locked dependency) and ${operation?.kind === 'convert-fps' ? 'FPS conversion' : 'this remap'} would move ${laneMoved} of its keys; unlock it or exclude the lane from scope`,
      })
    }

    if (!inScope && afterEndFrame !== null) {
      const stranded = spec.frames.filter(
        (frame) => Number.isSafeInteger(frame) && frame > afterEndFrame,
      )
      if (stranded.length > 0) {
        errors.push({
          code: 'out-of-range-after-remap',
          laneId: spec.laneId,
          ownerKind: spec.ownerKind,
          sourceFrame: stranded[0],
          message: `untouched lane "${spec.laneId}" on clip "${clipId}" keeps key frames up to ${stranded[stranded.length - 1]} but the remapped clip ends at ${afterEndFrame}; compressing around an unselected lane would strand its keys beyond the clip end`,
        })
      }
    }

    lanePlans.push({
      laneId: spec.laneId,
      ownerKind: spec.ownerKind,
      inScope,
      distinctFrames: spec.distinctFrames,
      entries,
      holds: holdPlans,
      movedCount: laneMoved,
      unchangedCount: entries.length - laneMoved,
      maxAbsDisplacementFrames: rationalToNumber(laneMaxAbsDisplacement),
      maxNarrowRampFractionalDisplacement: toPublicRational(laneMaxNarrowRampBound) ?? {
        numerator: 0,
        denominator: 1,
      },
    })
  }

  if (movedKeys > maxMovedKeys) {
    errors.push({
      code: 'over-budget',
      message: `remapping clip "${clipId}" would move ${movedKeys} keys in total, exceeding the moved-key budget of ${maxMovedKeys}`,
    })
  }

  if (identityConversion) {
    pushWarning({
      code: 'identity-conversion',
      message: `clip "${clipId}" already runs at ${String(outputFps)} fps; FPS conversion is an identity no-op`,
    })
  }
  if (
    operation?.kind === 'convert-fps' &&
    !identityConversion &&
    before !== null &&
    after !== null &&
    before.durationSeconds !== null &&
    after.durationSeconds !== null &&
    (before.durationSeconds.numerator !== after.durationSeconds.numerator ||
      before.durationSeconds.denominator !== after.durationSeconds.denominator)
  ) {
    pushWarning({
      code: 'duration-quantization',
      message: `clip "${clipId}" duration quantizes from ${before.durationSeconds.numerator}/${before.durationSeconds.denominator}s to ${after.durationSeconds.numerator}/${after.durationSeconds.denominator}s at ${String(outputFps)} fps because the exact end frame is not an integer at the new rate`,
      sourceFrame: before.endFrame,
      targetFrame: after.endFrame,
    })
  }

  // --- Build the single-transaction replacement clip when clean. ------------
  let nextClip: AnimationClip | null = null
  if (errors.length === 0 && mapping !== null && afterEndFrame !== null) {
    try {
      let next = clip
      for (const spec of specs) {
        if (!inScopeOf(spec)) continue
        // Exactly the remapper that enumerated this lane; no builtin fallback.
        const enumeratingKind = remapperKinds.get(spec.laneId)
        const remapper =
          enumeratingKind === undefined ? undefined : registry.get(enumeratingKind)
        if (remapper === undefined) {
          throw new Error(
            `no remapper registered for enumerating kind "${enumeratingKind ?? 'unknown'}" of lane "${spec.laneId}"`,
          )
        }
        next = remapper.applyLane(
          next,
          spec,
          laneFrameMaps.get(spec.laneId) ?? new Map(),
          ctx,
        )
      }
      nextClip = next
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      errors.push({
        code: message.startsWith('invalid-hold-rational')
          ? 'invalid-hold-rational'
          : 'remap-apply-failed',
        message: `remapping clip "${clipId}" failed while rebuilding lanes: ${message}`,
      })
    }
  }

  const counts: TimeRemapCounts = {
    totalLanes: specs.length,
    inScopeLanes: lanePlans.filter((lane) => lane.inScope).length,
    untouchedLanes: untouchedLaneIds.length,
    keysInScope,
    movedKeys,
    unchangedKeys,
    holdsInScope,
    holdsChanged,
    narrowRampsInScope,
    narrowRampsDisplaced,
    collisions: collisions.length,
    errors: errors.length,
    warnings: warnings.length + omittedWarnings,
  }

  return {
    ok: errors.length === 0,
    clipId,
    digest,
    operation,
    errors,
    warnings,
    omittedWarningCount: omittedWarnings,
    narrowRampDisplacements,
    omittedNarrowRampCount: omittedNarrowRamps,
    maxNarrowRampDisplacement: toPublicRational(globalMaxNarrowRampBound) ?? {
      numerator: 0,
      denominator: 1,
    },
    collisions,
    lanes: lanePlans,
    untouchedLaneIds,
    counts,
    before,
    after,
    nextClip,
    timeContext: ctx,
    nextDocument: null,
    documentOwnerDigest: '',
  }
}

// ---------------------------------------------------------------------------
// Document-level lane planning (v45 collections, one transaction).
// ---------------------------------------------------------------------------

interface DocumentLanePlanningResult {
  readonly lanePlan: TimeRemapLanePlan
  readonly frameMap: ReadonlyMap<number, number>
  readonly exactMapped?: readonly number[]
  readonly errors: readonly TimeRemapIssue[]
  readonly pushWarning: (issue: TimeRemapIssue) => void
  readonly collision: TimeRemapCollision | null
}

/**
 * Map one document-level lane through the same exact absolute mapping as clip
 * lanes, reporting collisions, rounding displacement, locks and budgets with
 * the same coded issues. Continuous (`exactFrames`) lanes map exact rational
 * times and check target-frame collapse on the rounded output frames.
 */
function planDocumentLane(
  spec: TimeLaneSpec,
  enumeratingKind: string | undefined,
  clipId: string,
  ctx: TimeRemapContext,
  inScope: boolean,
  pushWarning: (issue: TimeRemapIssue) => void,
): DocumentLanePlanningResult {
  const errors: TimeRemapIssue[] = []
  const entries: TimeRemapEntry[] = []
  const frameMap = new Map<number, number>()
  const exactMapped: number[] = []
  const targetsByFrame = new Map<number, number[]>()
  const exactSourceFrames = spec.exactFrames
  const count =
    exactSourceFrames === undefined ? spec.frames.length : exactSourceFrames.length
  let moved = 0
  let maxDisplacement: BigRational = { n: 0n, d: 1n }
  let collision: TimeRemapCollision | null = null

  if (enumeratingKind !== spec.ownerKind) {
    errors.push({
      code: 'owner-kind-mismatch',
      laneId: spec.laneId,
      ownerKind: spec.ownerKind,
      message: `document time lane "${spec.laneId}" declares owner kind "${spec.ownerKind}" but was enumerated by remapper "${enumeratingKind ?? 'unknown'}"`,
    })
  }

  for (let index = 0; index < count; index += 1) {
    let sourceNumber: number
    let exact: Rational
    let rounded: number
    if (exactSourceFrames !== undefined) {
      const rationalFrame = exactSourceFrames[index]
      sourceNumber = Math.round(
        rationalFrame.numerator / rationalFrame.denominator,
      )
      exact = ctx.mapFrameExactRational(rationalFrame)
      rounded = Number(
        roundRatioHalfUp(BigInt(exact.numerator), BigInt(exact.denominator)),
      )
      exactMapped.push(rounded)
    } else {
      sourceNumber = spec.frames[index]
      if (!Number.isSafeInteger(sourceNumber)) {
        errors.push({
          code: 'invalid-frame',
          laneId: spec.laneId,
          ownerKind: spec.ownerKind,
          sourceFrame: sourceNumber,
          message: `document lane "${spec.laneId}" carries a non-integer key frame ${String(sourceNumber)}; refusing to remap invalid authored time`,
        })
        continue
      }
      if (sourceNumber < 0) {
        errors.push({
          code: 'negative-time',
          laneId: spec.laneId,
          ownerKind: spec.ownerKind,
          sourceFrame: sourceNumber,
          message: `document lane "${spec.laneId}" carries negative time at frame ${sourceNumber}; refusing to remap`,
        })
        continue
      }
      exact = ctx.mapFrameExact(sourceNumber)
      rounded = ctx.mapFrameRounded(sourceNumber)
    }
    const exactBig = bigRational(BigInt(exact.numerator), BigInt(exact.denominator))
    const displacement = subRational(bigInt(rounded), exactBig)
    const absDisplacement: BigRational =
      displacement.n < 0n ? { n: -displacement.n, d: displacement.d } : displacement
    if (compareRational(absDisplacement, maxDisplacement) > 0) {
      maxDisplacement = absDisplacement
    }
    const displacementFrames = rationalToNumber(displacement)
    entries.push({
      sourceFrame: sourceNumber,
      targetFrame: rounded,
      exactTargetFrames: exact,
      displacementFrames,
    })
    frameMap.set(sourceNumber, rounded)
    if (rounded !== sourceNumber) moved += 1
    if (spec.distinctFrames || exactSourceFrames !== undefined) {
      const group = targetsByFrame.get(rounded) ?? []
      group.push(sourceNumber)
      targetsByFrame.set(rounded, group)
    }
    if (inScope && displacement.n !== 0n) {
      pushWarning({
        code: 'rounding-displacement',
        laneId: spec.laneId,
        ownerKind: spec.ownerKind,
        sourceFrame: sourceNumber,
        targetFrame: rounded,
        exactTargetFrames: exact,
        displacementFrames,
        message: `document time lane "${spec.laneId}" frame ${sourceNumber} maps to exact ${exact.numerator}/${exact.denominator} and rounds to ${rounded} (displacement ${displacementFrames} frames) on clip "${clipId}"`,
      })
    }
  }

  if (exactSourceFrames !== undefined && spec.exactOriginFrame === undefined) {
    errors.push({
      code: 'invalid-frame',
      laneId: spec.laneId,
      ownerKind: spec.ownerKind,
      message: `continuous document lane "${spec.laneId}" is missing its exact origin frame; refusing`,
    })
  }

  for (const [targetFrame, sourceFrames] of targetsByFrame) {
    if (sourceFrames.length < 2) continue
    const sorted = [...sourceFrames].sort((a, b) => a - b)
    collision = {
      laneId: spec.laneId,
      ownerKind: spec.ownerKind,
      targetFrame,
      sourceFrames: sorted,
    }
    errors.push({
      code: 'key-collision',
      laneId: spec.laneId,
      ownerKind: spec.ownerKind,
      targetFrame,
      message: `distinct times ${sorted.join(', ')} on document lane "${spec.laneId}" of clip "${clipId}" collapse onto frame ${targetFrame}; refusing instead of silently merging them`,
    })
  }

  return {
    lanePlan: {
      laneId: spec.laneId,
      ownerKind: spec.ownerKind,
      inScope,
      distinctFrames: spec.distinctFrames,
      entries,
      holds: [],
      movedCount: moved,
      unchangedCount: entries.length - moved,
      maxAbsDisplacementFrames: rationalToNumber(maxDisplacement),
      maxNarrowRampFractionalDisplacement: { numerator: 0, denominator: 1 },
    },
    frameMap,
    ...(exactMapped.length > 0 ? { exactMapped } : {}),
    errors,
    pushWarning,
    collision,
  }
}

/**
 * Plan a remap of a clip inside a document (dry run). Locked camera records
 * contribute their `camera:<id>` lanes as locked dependencies; v45 document
 * collections scoped to `clipId` are registered document time owners and
 * remapped in the same single-mapping transaction, so `nextDocument` carries
 * both the replaced clip and the retimed routes/constraints/rigs. An unknown
 * clip id is a structured plan error, not a throw.
 */
export function planDocumentTimeRemap(
  document: ProjectDocument,
  clipId: string,
  operation: TimeRemapOperation,
  options: TimeRemapOptions = {},
): TimeRemapPlan {
  const clip = (document?.clips ?? []).find((candidate) => candidate.id === clipId)
  if (clip === undefined) {
    return failurePlan(
      clipId,
      operation,
      [
        {
          code: 'unknown-clip',
          message: `Cannot find animation clip "${clipId}"`,
        },
      ],
      null,
    )
  }
  const lockedCameraIds = new Set(
    (document.cameras ?? []).filter((camera) => camera.locked === true).map((c) => c.id),
  )
  const registry = options.registry ?? TIME_OWNER_REGISTRY
  const clipsById = new Map<string, AnimationClip>(
    (document?.clips ?? []).map((candidate) => [candidate.id, candidate] as const),
  )
  for (const [id, candidate] of options.clipsById ?? []) clipsById.set(id, candidate)
  const clipLaneIds = new Set(
    enumerateTimeLanes(clip, registry, { clipsById }).lanes.map((lane) => lane.laneId),
  )
  // Document-scoped lock ids are validated by the document-lane planner;
  // passing them to the clip planner would raise a false unknown-locked-lane.
  const clipLockedLaneIds = [
    ...(options.lockedLaneIds ?? []).filter((laneId) => clipLaneIds.has(laneId)),
    ...(clip.cameraTracks ?? [])
      .filter((track) => lockedCameraIds.has(track.cameraId))
      .map((track) => `camera:${track.cameraId}`),
  ]
  // Locked cameras also lock the v45 rigs bound to them.
  const documentLockedLaneIds = [
    ...(options.lockedLaneIds ?? []),
    ...(document.cameraRigs ?? [])
      .filter((rig) => documentScopedToClip(rig, clipId) && lockedCameraIds.has(rig.cameraId))
      .map((rig) => `camera-rig:${rig.id}`),
  ]
  // M07: document remaps always carry the cross-clip hint so nested
  // instance spans/rates remap exactly; caller-supplied entries win.
  const base = planTimeRemap(clip, operation, {
    ...options,
    lockedLaneIds: clipLockedLaneIds,
    clipsById,
  })
  const ownerDigest = documentOwnerDigest(document, clipId)
  if (options.excludeDocumentOwners === true || base.timeContext === null || !base.ok) {
    return {
      ...base,
      documentOwnerDigest: options.excludeDocumentOwners === true ? '' : ownerDigest,
      nextDocument:
        base.ok && base.nextClip !== null
          ? {
              ...document,
              clips: document.clips.map((candidate) =>
                candidate.id === clipId ? base.nextClip! : candidate,
              ),
            }
          : null,
    }
  }

  const ctx = base.timeContext
  const maxMovedKeys = options.maxMovedKeys ?? MAX_TIME_REMAP_MOVED_KEYS
  const maxMovedKeysPerLane =
    options.maxMovedKeysPerLane ?? MAX_TIME_REMAP_MOVED_KEYS_PER_LANE
  let enumerated: EnumeratedTimeLanes
  try {
    enumerated = enumerateDocumentTimeLanes(document, clipId, registry, { clipsById })
  } catch (error) {
    return {
      ...base,
      ok: false,
      errors: [
        ...base.errors,
        {
          code: 'remap-apply-failed',
          message: `document time lane enumeration failed for clip "${clipId}": ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      nextClip: null,
      nextDocument: null,
      documentOwnerDigest: ownerDigest,
    }
  }
  const docErrors: TimeRemapIssue[] = []
  const docWarnings: TimeRemapIssue[] = []
  let omittedDocWarnings = 0
  const pushDocWarning = (issue: TimeRemapIssue): void => {
    if (base.warnings.length + docWarnings.length < MAX_TIME_REMAP_WARNINGS) {
      docWarnings.push(issue)
    } else {
      omittedDocWarnings += 1
    }
  }
  for (const owner of enumerated.unregistered) {
    docErrors.push({
      code: 'unregistered-time-owner',
      ownerKind: owner.ownerKind,
      laneIds: owner.laneIds,
      message: `document carries time owner "${owner.ownerKind}" (lanes: ${owner.laneIds.join(', ')}) but no remapper is registered for it in the supplied registry`,
    })
  }
  const specs = enumerated.lanes
  const seen = new Set<string>()
  for (const spec of specs) {
    if (seen.has(spec.laneId)) {
      docErrors.push({
        code: 'duplicate-lane',
        laneId: spec.laneId,
        message: `document time lane "${spec.laneId}" is enumerated more than once with distinct time origins; refusing to pick an arbitrary origin`,
      })
    }
    seen.add(spec.laneId)
  }
  const scope = options.scope ?? { kind: 'all' }
  const selected = new Set(scope.kind === 'selected' ? scope.laneIds : [])
  const explicitDocSelection =
    scope.kind === 'selected' && specs.some((spec) => selected.has(spec.laneId))
  const locked = new Set(documentLockedLaneIds)
  for (const laneId of locked) {
    if (!seen.has(laneId) && !clipLaneIds.has(laneId)) {
      docErrors.push({
        code: 'unknown-locked-lane',
        laneId,
        message: `locked lane "${laneId}" does not exist on clip "${clipId}" or its document time owners; lock ids are refused when unknown`,
      })
    }
  }

  const docLanePlans: TimeRemapLanePlan[] = []
  const docCollisions: TimeRemapCollision[] = []
  const docUntouched: string[] = []
  const results: Array<{ readonly spec: TimeLaneSpec; readonly result: DocumentLanePlanningResult }> = []
  let docMovedKeys = 0
  let docKeysInScope = 0
  for (const spec of specs) {
    const inScope =
      scope.kind === 'all' ||
      (explicitDocSelection ? selected.has(spec.laneId) : true)
    if (!inScope) docUntouched.push(spec.laneId)
    const result = planDocumentLane(
      spec,
      enumerated.remapperKinds.get(spec.laneId),
      clipId,
      ctx,
      inScope,
      pushDocWarning,
    )
    results.push({ spec, result })
    docLanePlans.push(result.lanePlan)
    if (result.collision !== null) docCollisions.push(result.collision)
    docErrors.push(...result.errors)
    if (inScope) {
      docKeysInScope += result.lanePlan.entries.length
      docMovedKeys += result.lanePlan.movedCount
      if (result.lanePlan.movedCount > maxMovedKeysPerLane) {
        docErrors.push({
          code: 'over-budget',
          laneId: spec.laneId,
          ownerKind: spec.ownerKind,
          message: `document lane "${spec.laneId}" on clip "${clipId}" would move ${result.lanePlan.movedCount} keys, exceeding the per-lane moved-key budget of ${maxMovedKeysPerLane}`,
        })
      }
      if (locked.has(spec.laneId) && result.lanePlan.movedCount > 0) {
        docErrors.push({
          code: 'locked-dependency',
          laneId: spec.laneId,
          ownerKind: spec.ownerKind,
          message: `document lane "${spec.laneId}" on clip "${clipId}" is locked (a locked dependency) and would move ${result.lanePlan.movedCount} of its keys; unlock it or exclude the lane from scope`,
        })
      }
    } else {
      const stranded = spec.frames.filter(
        (frame) => Number.isSafeInteger(frame) && frame > ctx.afterEndFrame,
      )
      if (stranded.length > 0) {
        docErrors.push({
          code: 'out-of-range-after-remap',
          laneId: spec.laneId,
          ownerKind: spec.ownerKind,
          sourceFrame: stranded[0],
          message: `untouched document lane "${spec.laneId}" on clip "${clipId}" keeps frames up to ${stranded[stranded.length - 1]} but the remapped clip ends at ${ctx.afterEndFrame}`,
        })
      }
    }
  }
  if (base.counts.movedKeys + docMovedKeys > maxMovedKeys) {
    docErrors.push({
      code: 'over-budget',
      message: `remapping clip "${clipId}" and its document time owners would move ${base.counts.movedKeys + docMovedKeys} keys in total (${base.counts.movedKeys} clip + ${docMovedKeys} v45), exceeding the moved-key budget of ${maxMovedKeys}`,
    })
  }

  const ok = docErrors.length === 0
  let nextDocument: ProjectDocument | null = null
  if (ok && base.nextClip !== null) {
    try {
      let next: ProjectDocument = {
        ...document,
        clips: document.clips.map((candidate) =>
          candidate.id === clipId ? base.nextClip! : candidate,
        ),
      }
      for (const { spec, result } of results) {
        const inScope = result.lanePlan.inScope
        if (!inScope) continue
        const enumeratingKind = enumerated.remapperKinds.get(spec.laneId)
        const remapper =
          enumeratingKind === undefined ? undefined : registry.get(enumeratingKind)
        if (remapper?.applyDocumentLane === undefined) {
          throw new Error(
            `no document remapper registered for kind "${enumeratingKind ?? 'unknown'}" of lane "${spec.laneId}"`,
          )
        }
        next = remapper.applyDocumentLane(
          next,
          spec,
          result.frameMap,
          ctx,
          result.exactMapped,
        )
      }
      nextDocument = next
    } catch (error) {
      docErrors.push({
        code: 'remap-apply-failed',
        message: `remapping document time owners for clip "${clipId}" failed: ${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }

  const totalMovedKeys = base.counts.movedKeys + docMovedKeys
  return {
    ...base,
    ok: docErrors.length === 0,
    errors: [...base.errors, ...docErrors],
    warnings: [...base.warnings, ...docWarnings],
    omittedWarningCount: base.omittedWarningCount + omittedDocWarnings,
    collisions: [...base.collisions, ...docCollisions],
    lanes: [...base.lanes, ...docLanePlans],
    untouchedLaneIds: [...base.untouchedLaneIds, ...docUntouched],
    counts: {
      ...base.counts,
      totalLanes: base.counts.totalLanes + docLanePlans.length,
      inScopeLanes:
        base.counts.inScopeLanes + docLanePlans.filter((lane) => lane.inScope).length,
      untouchedLanes: base.counts.untouchedLanes + docUntouched.length,
      keysInScope: base.counts.keysInScope + docKeysInScope,
      movedKeys: totalMovedKeys,
      unchangedKeys:
        base.counts.unchangedKeys +
        docLanePlans.reduce((sum, lane) => sum + lane.unchangedCount, 0),
      collisions: base.counts.collisions + docCollisions.length,
      errors: base.counts.errors + docErrors.length,
      warnings: base.counts.warnings + docWarnings.length + omittedDocWarnings,
    },
    nextClip: docErrors.length === 0 ? base.nextClip : null,
    nextDocument,
    documentOwnerDigest: ownerDigest,
  }
}

function requireOkPlan(plan: TimeRemapPlan): AnimationClip {
  if (!plan.ok || plan.nextClip === null) {
    const first = plan.errors[0]
    throw new Error(
      first === undefined
        ? `Time remap refused for clip "${plan.clipId}"`
        : `${first.code}: ${first.message}`,
    )
  }
  return plan.nextClip
}

function planIsIdentity(plan: TimeRemapPlan): boolean {
  return (
    plan.counts.movedKeys === 0 &&
    plan.counts.holdsChanged === 0 &&
    plan.before !== null &&
    plan.after !== null &&
    plan.before.endFrame === plan.after.endFrame &&
    plan.before.fps === plan.after.fps
  )
}

/**
 * Apply a remap directly to one clip record. Pure; throws the plan's first
 * refusal (code prefixed) when the plan is not ok. The input clip is never
 * mutated.
 */
export function applyTimeRemapToClip(
  clip: AnimationClip,
  operation: TimeRemapOperation,
  options: TimeRemapOptions = {},
): AnimationClip {
  return requireOkPlan(planTimeRemap(clip, operation, options))
}

/**
 * Apply a previously computed plan to a document: replaces exactly the
 * planned clip with `plan.nextClip` in a new document. Guarded against a
 * stale dry run on two levels: the clip clock (fps/endFrame) must match the
 * plan's `before` endpoint, and the clip content digest recorded in the
 * plan must still match — a key-value edit at the same clock refuses with a
 * coded `stale-plan` error instead of being silently overwritten.
 * Phase-2 DSL apply must additionally re-plan in-batch against the working
 * document (binding condition); this guard is the direct-API backstop.
 */
export function applyTimeRemapPlan(
  document: ProjectDocument,
  plan: TimeRemapPlan,
): ProjectDocument {
  const nextClip = requireOkPlan(plan)
  const current = (document?.clips ?? []).find((candidate) => candidate.id === plan.clipId)
  if (current === undefined) {
    throw new Error(`Cannot find animation clip "${plan.clipId}"`)
  }
  if (plan.before !== null) {
    const currentFps = tryResolveClipFps(current)
    if (current.endFrame !== plan.before.endFrame || currentFps !== plan.before.fps) {
      throw new Error(
        `stale-plan: Stale time remap plan for clip "${plan.clipId}": clock was ${plan.before.endFrame} @ ${String(plan.before.fps)} fps at dry run, now ${current.endFrame} @ ${String(currentFps)} fps`,
      )
    }
  }
  if (plan.digest !== '') {
    const currentDigest = clipContentDigest(current)
    if (currentDigest !== plan.digest) {
      throw new Error(
        `stale-plan: Stale time remap plan for clip "${plan.clipId}": clip content changed since dry run (digest ${plan.digest} -> ${currentDigest}); re-plan against the current document instead of overwriting intervening edits`,
      )
    }
  }
  if (plan.documentOwnerDigest !== '') {
    const currentOwnerDigest = documentOwnerDigest(document, plan.clipId)
    if (currentOwnerDigest !== plan.documentOwnerDigest) {
      throw new Error(
        `stale-plan: Stale time remap plan for clip "${plan.clipId}": v45 collection records changed since dry run (digest ${plan.documentOwnerDigest} -> ${currentOwnerDigest}); re-plan against the current document instead of overwriting intervening edits`,
      )
    }
  }
  if (plan.nextDocument !== null) return plan.nextDocument
  return {
    ...document,
    clips: document.clips.map((candidate) =>
      candidate.id === plan.clipId ? nextClip : candidate,
    ),
  }
}

/**
 * Plan and apply a remap to a document in one pure step. Returns a new
 * document (or the input document unchanged for an identity remap, so no
 * undo entry is created). Throws the plan's first refusal when not ok.
 */
export function applyTimeRemap(
  document: ProjectDocument,
  clipId: string,
  operation: TimeRemapOperation,
  options: TimeRemapOptions = {},
): ProjectDocument {
  const plan = planDocumentTimeRemap(document, clipId, operation, options)
  requireOkPlan(plan)
  if (planIsIdentity(plan)) return document
  return applyTimeRemapPlan(document, plan)
}

/** Session-compatible edit for {@link applyTimeRemap} (one undo step). */
export function timeRemapEdit(
  clipId: string,
  operation: TimeRemapOperation,
  options: TimeRemapOptions = {},
): DocumentEdit {
  return (document) => applyTimeRemap(document, clipId, operation, options)
}
