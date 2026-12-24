/**
 * Pure evaluation of animated typed lights and global illumination
 * controls (R02, lowpoly-modler-5pss.3.2).
 *
 * This module consumes already-sampled inputs — pose overrides and the
 * shared property-lane overlay (see `propertyLanes.ts`) — and resolves
 * every R01 typed light record (`typedLights.ts`) to a world-space pose
 * at one sample frame. {@link evaluateClipLightRig} is the convenience
 * path: it samples the clip pose first (node tracks) and the property
 * lanes second, then runs the same core, so evaluation order is always
 * pose → properties → lights, exactly as the rendering contract requires
 * ("Sample the shared property tracks for pose, visibility, light color,
 * intensity, range, inner and outer half-angle, shadow weight, density,
 * ambient, directional, exposure, dither strength and glow", rendering.md).
 *
 * Pose rules (rendering.md, "Lamp, pose and scripting boundary"):
 * - The light socket is translated by the **full parent world matrix**
 *   (sampled poses, pivots and scales included): a light parented to a
 *   scaled pod sits at the pod-scaled socket offset.
 * - Orientation comes from the **normalized orientation chain** — the
 *   product of the sampled node quaternions along the parent ancestry
 *   and the light's local quaternion. Parent scale never enters the
 *   rotation, so nonuniform ancestor scale cannot distort the cone
 *   axis, rectangle axes, range, cone angles or emitter dimensions.
 *   Ranges/cones/dimensions in the effective record are the authored
 *   (or lane-sampled) meter/degree values verbatim.
 * - Aim targets resolve through the **parent-of-target** chain:
 *   `aimPoint = parentWorld(target) * (targetLocalPosition + aimOffset)`,
 *   where `aimOffset` lives in the target's parent space. The resulting
 *   world direction replaces the free rotation; the up axis is the
 *   orthogonalized free-rotation up (deterministic pole fallbacks).
 * - A missing parent node, a missing aim node, a cyclic aim
 *   (target === parent) or a singular parent transform never produce a
 *   guessed pose: the light is reported in `diagnostics` and excluded
 *   from slots (aim failures fall back to the free rotation). A
 *   singular or unresolved parent also sets `worldPoseResolved: false`
 *   on the entry and yields **no world record** — the socket position
 *   may still be computed for inspection, but it never reaches
 *   `worldRecords` (the designated R03 slot input), so a collapsed
 *   finite position cannot be slotted downstream. Singular parent
 *   matrices are likewise withheld from `worldMatrixByNodeId`.
 *
 * Lane registration: this module additively registers the `light` and
 * `project` descriptors against the M02 registry extension point
 * ({@link LIGHT_PROPERTY_REGISTRY}); `propertyLanes.ts` and its built-in
 * registry are untouched. Colour lanes use sRGB encoding (triples in
 * [0,1], interpolated in linear light by the shared sampler, converted
 * back to authored sRGB bytes here) so effective records keep the exact
 * R01 `color: [r,g,b] bytes` shape. `enabled` and `visible` are stepped
 * booleans: a lamp stays dark until its stepped key turns it on.
 *
 * Slot accounting follows R01: the eight-slot local budget counts each
 * legacy presentation point once plus each **effectively enabled**
 * local typed light (point/spot/rectangular) at the sampled frame;
 * typed directionals use their own bounded pool. Overflow is reported
 * per light, never silently dropped. Authored values are preserved
 * separately from sampled values (`authored` vs `record` per light).
 *
 * Everything here is pure and data-only: inputs are never mutated,
 * repeated/paused/reverse seeks at the same frame return deeply equal
 * snapshots, and the snapshot (plain arrays/objects) is worker-safe.
 * Consumers: R03 (`viewport/typedLightShading.ts`) resolves the
 * snapshot's world records (`worldRecords`, pose already consumed) into
 * shader slots; the world-matrix/position lookups remain for callers
 * that resolve local records statically. R04 (UI/scripting) and
 * inspection surfaces read the per-light entries and diagnostics. This
 * module never imports viewport code.
 */

import * as THREE from 'three'
import type { AnimationClip } from './animationTypes'
import {
  clipPoseOverrides,
  clipPropertyOverlay,
  normalizeQuaternion,
} from './animationPose'
import { cloneProjectPresentation } from './document'
import type {
  GrainRecord,
  NodeRecord,
  ProjectDocument,
  ProjectPresentation,
  Quaternion,
  Vec3,
} from './document'
import {
  createNodeWorldMatrix,
  createParentWorldMatrix,
  buildGroupLookup,
  leastAlignedCanonicalAxis,
  type PoseOverrideMap,
} from '../scene/sceneMath'
import {
  PROJECT_PROPERTY_TARGET_ID,
  createPropertyRegistry,
  srgbChannelToLinear,
  type PropertyDescriptor,
  type PropertyRegistry,
  type SampledPropertyOverlay,
} from './propertyLanes'
import {
  MAX_LOCAL_LIGHT_SLOTS,
  cloneTypedLight,
  documentTypedLights,
  type TypedLightRecord,
} from './typedLights'

// ---------------------------------------------------------------------------
// Lane registration (additive; M02 extension point)
// ---------------------------------------------------------------------------

/** Property names a `light` lane may address (target id = typed light id). */
export const LIGHT_LANE_PROPERTIES = [
  'enabled',
  'visible',
  'color',
  'intensity',
  'range',
  'innerAngleDegrees',
  'outerAngleDegrees',
  'shadowEnabled',
  'shadowWeight',
  'width',
  'height',
] as const
export type TypedLightLaneProperty = (typeof LIGHT_LANE_PROPERTIES)[number]

/** Property names a `project` (singleton) lane may address for globals. */
export const GLOBAL_LANE_PROPERTIES = [
  'ambientColor',
  'ambientIntensity',
  'directionalColor',
  'directionalIntensity',
  'exposure',
  'glow',
  'ditheredLighting',
  'grainStrength',
] as const
export type GlobalLaneProperty = (typeof GLOBAL_LANE_PROPERTIES)[number]

const MAX_SPOT_ANGLE_DEGREES = 89.999999

/**
 * R02 descriptors: typed-light fields (kind `light`) and global
 * presentation fields (kind `project`, singleton target `project`).
 * Colour lanes are sRGB-encoded [0,1] triples; stepped lanes are the
 * booleans (`enabled`, `visible`, `shadowEnabled`, `glow`,
 * `ditheredLighting`). Rest values are read from the authored records
 * by this evaluator (the `restSource` keys name that ownership); the
 * shared sampler only produces absolute overrides.
 */
export const LIGHT_EVALUATION_PROPERTY_DESCRIPTORS: readonly PropertyDescriptor[] = [
  {
    targetKind: 'light',
    property: 'enabled',
    valueKind: 'boolean',
    interpolation: 'stepped',
    unit: 'visibility',
    restSource: 'light-enabled',
    overlayDestination: 'lightEnabled',
  },
  {
    targetKind: 'light',
    property: 'visible',
    valueKind: 'boolean',
    interpolation: 'stepped',
    unit: 'visibility',
    restSource: 'light-visible',
    overlayDestination: 'lightVisible',
  },
  {
    targetKind: 'light',
    property: 'color',
    valueKind: 'rgb',
    interpolation: 'linear',
    unit: 'srgb-rgb',
    min: 0,
    max: 1,
    rgbEncoding: 'srgb',
    restSource: 'light-color',
    overlayDestination: 'lightColor',
  },
  {
    targetKind: 'light',
    property: 'intensity',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'multiplier',
    min: 0,
    restSource: 'light-intensity',
    overlayDestination: 'lightIntensity',
  },
  {
    targetKind: 'light',
    property: 'range',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'meters',
    min: 0,
    restSource: 'light-range',
    overlayDestination: 'lightRange',
  },
  {
    targetKind: 'light',
    property: 'innerAngleDegrees',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'degrees',
    min: 0,
    max: MAX_SPOT_ANGLE_DEGREES,
    restSource: 'light-inner-angle',
    overlayDestination: 'lightInnerAngle',
  },
  {
    targetKind: 'light',
    property: 'outerAngleDegrees',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'degrees',
    min: 0,
    max: MAX_SPOT_ANGLE_DEGREES,
    restSource: 'light-outer-angle',
    overlayDestination: 'lightOuterAngle',
  },
  {
    targetKind: 'light',
    property: 'shadowEnabled',
    valueKind: 'boolean',
    interpolation: 'stepped',
    unit: 'visibility',
    restSource: 'light-shadow-enabled',
    overlayDestination: 'lightShadowEnabled',
  },
  {
    targetKind: 'light',
    property: 'shadowWeight',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'opacity',
    min: 0,
    max: 1,
    restSource: 'light-shadow-weight',
    overlayDestination: 'lightShadowWeight',
  },
  {
    targetKind: 'light',
    property: 'width',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'meters',
    min: 0,
    restSource: 'light-width',
    overlayDestination: 'lightWidth',
  },
  {
    targetKind: 'light',
    property: 'height',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'meters',
    min: 0,
    restSource: 'light-height',
    overlayDestination: 'lightHeight',
  },
  {
    targetKind: 'project',
    property: 'ambientColor',
    valueKind: 'rgb',
    interpolation: 'linear',
    unit: 'srgb-rgb',
    min: 0,
    max: 1,
    rgbEncoding: 'srgb',
    restSource: 'presentation-ambient-color',
    overlayDestination: 'presentationAmbientColor',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'ambientIntensity',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'multiplier',
    min: 0,
    restSource: 'presentation-ambient-intensity',
    overlayDestination: 'presentationAmbientIntensity',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'directionalColor',
    valueKind: 'rgb',
    interpolation: 'linear',
    unit: 'srgb-rgb',
    min: 0,
    max: 1,
    rgbEncoding: 'srgb',
    restSource: 'presentation-directional-color',
    overlayDestination: 'presentationDirectionalColor',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'directionalIntensity',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'multiplier',
    min: 0,
    restSource: 'presentation-directional-intensity',
    overlayDestination: 'presentationDirectionalIntensity',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'exposure',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'multiplier',
    min: 0,
    restSource: 'presentation-exposure',
    overlayDestination: 'presentationExposure',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'glow',
    valueKind: 'boolean',
    interpolation: 'stepped',
    unit: 'visibility',
    restSource: 'presentation-glow',
    overlayDestination: 'presentationGlow',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'ditheredLighting',
    valueKind: 'boolean',
    interpolation: 'stepped',
    unit: 'visibility',
    restSource: 'presentation-dithered-lighting',
    overlayDestination: 'presentationDitheredLighting',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'grainStrength',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'opacity',
    min: 0,
    max: 1,
    restSource: 'presentation-grain-strength',
    overlayDestination: 'presentationGrainStrength',
    singleton: true,
  },
]

/**
 * Registry with the built-ins plus R02 light/global descriptors.
 * Creating it throws on a duplicate property, so a future built-in
 * collision fails loudly at startup instead of shadowing silently.
 */
export const LIGHT_PROPERTY_REGISTRY: PropertyRegistry = createPropertyRegistry(
  LIGHT_EVALUATION_PROPERTY_DESCRIPTORS,
)

/**
 * Bounded pool for evaluated typed directionals (mirrors R03's shader
 * pool). The `maxDirectionalSlots` option clamps to [0, 16] — the same
 * clamp as R03's resolver option — but the viewport shader arrays are
 * fixed at this default of 4, so values above 4 only have meaning for
 * non-shader consumers until the pool grows; R03 wiring must not
 * silently slice a larger evaluated pool (see evidence 3.2).
 */
export const MAX_EVALUATED_DIRECTIONAL_SLOTS = 4

/** Column/absolute-determinant singularity threshold (cameraBindings parity). */
const SINGULAR_EPSILON = 1e-12
/** Aim direction length at/below which the aim is degenerate. */
const AIM_EPSILON = 1e-9
/** Pole band: |forward.y| above this needs the -Z reference up. */
const POLE_DOT_EPSILON = 1e-6

// ---------------------------------------------------------------------------
// Snapshot types
// ---------------------------------------------------------------------------

export type LightEvaluationDiagnosticCode =
  | 'unresolved-parent'
  | 'unresolved-aim'
  | 'unresolved-target'
  | 'cyclic-aim'
  | 'degenerate-aim'
  | 'singular-parent-transform'
  | 'cyclic-parent-chain'
  | 'invalid-field'
  | 'spot-angle-order'
  | 'local-slot-overflow'
  | 'directional-slot-overflow'

export interface LightEvaluationDiagnostic {
  readonly code: LightEvaluationDiagnosticCode
  /** Typed light id this diagnostic belongs to, when light-scoped. */
  readonly lightId?: string
  /** Node id involved (parent/aim), when node-scoped. */
  readonly nodeId?: string
  /** Lane/field name involved, when field-scoped. */
  readonly property?: string
  readonly message: string
}

/** One typed light resolved at the sample frame. */
export interface EvaluatedTypedLight {
  readonly id: string
  readonly kind: TypedLightRecord['kind']
  readonly name?: string
  /** Authored parent binding (null = world space). */
  readonly parentNodeId: string | null
  /** Authored aim target (null = free rotation). */
  readonly aimTargetNodeId: string | null
  /** Deep clone of the authored record; never the document's object. */
  readonly authored: TypedLightRecord
  /**
   * Effective record: sampled fields applied and sanitized,
   * `enabled` folded to {@link EvaluatedTypedLight.effectiveEnabled}.
   * This is the record R03 slot resolution consumes.
   */
  readonly record: TypedLightRecord
  /** Authored `enabled` flag. */
  readonly authoredEnabled: boolean
  /** Sampled `enabled` lane, or the authored flag when unkeyed. */
  readonly sampledEnabled: boolean
  /**
   * Effective visibility: sampled `visible` lane (default true) folded
   * with parent-chain node visibility (unless inheritance is disabled).
   */
  readonly visible: boolean
  /** Sampled `enabled` && {@link visible}. Gates slots and intensity. */
  readonly effectiveEnabled: boolean
  /** Zero unless {@link effectiveEnabled}; the sampled intensity otherwise. */
  readonly effectiveIntensity: number
  /** Effective record colour converted to linear working space. */
  readonly colorLinear: readonly [number, number, number]
  /**
   * True when the parent chain resolved and the parent world
   * transform is nonsingular (always true for unparented lights).
   * False for unresolved/singular parents: the socket may still be
   * computed below for inspection, but the light holds no slot and
   * {@link worldSpaceLightRecord} returns null, so nothing reaches
   * {@link EvaluatedLightRig.worldRecords}.
   */
  readonly worldPoseResolved: boolean
  /** World socket position (full parent matrix), or null when unresolved. */
  readonly worldPosition: Vec3 | null
  /**
   * World orientation quaternion (orientation chain, aim-adjusted when
   * aiming), or null when the parent is unresolved.
   */
  readonly worldRotation: Quaternion | null
  /** World unit forward (local -Z); null when unresolved. */
  readonly direction: Vec3 | null
  /** World unit right axis (local +X); null when unresolved. */
  readonly right: Vec3 | null
  /** World unit up axis (local +Y); null when unresolved. */
  readonly up: Vec3 | null
  /** Resolved aim point in world space, or null when not aiming. */
  readonly aimPoint: Vec3 | null
  /** True when an aim target produced the world orientation. */
  readonly aiming: boolean
  /** Column-major parent world matrix (identity when unparented). */
  readonly parentWorldMatrix: readonly number[] | null
  /** Column-major parent inverse matrix; null when singular/unresolved. */
  readonly parentInverseMatrix: readonly number[] | null
  /** Local slot in the shared 8-slot budget (legacy points first). */
  readonly localSlotIndex: number | null
  /** Global directional slot, for directional kinds only. */
  readonly directionalSlotIndex: number | null
}

/** Effective global illumination/presentation controls at the frame. */
export interface EvaluatedGlobalIllumination {
  /** Effective ambient colour as sRGB bytes (legacy white when absent). */
  readonly ambientColor: readonly [number, number, number]
  /** Effective ambient intensity (legacy 0 when no record/lane). */
  readonly ambientIntensity: number
  readonly ambientAuthored: boolean
  /** Effective directional colour as sRGB bytes (legacy white). */
  readonly directionalColor: readonly [number, number, number]
  /** Effective directional intensity (legacy 1 when no record/lane). */
  readonly directionalIntensity: number
  /**
   * Authored directional direction (cloned), or null when no record
   * exists. The legacy fixed key direction is viewport-owned
   * (`ditheredLighting.ts`); this module never invents it.
   */
  readonly directionalDirection: Vec3 | null
  readonly directionalAuthored: boolean
  /** Sampled exposure multiplier; rest 1. No document field exists yet. */
  readonly exposure: number
  /** Effective glow flag (lane, else authored, else legacy false). */
  readonly glow: boolean
  /** Effective dithered-lighting flag (lane, else authored, else true). */
  readonly ditheredLighting: boolean
  /** Authored grain record with sampled strength applied, or null. */
  readonly grain: GrainRecord | null
  /** Effective grain strength (lane, else authored grain, else undefined). */
  readonly grainStrength: number | undefined
  /**
   * Effective presentation clone: the authored record deep-copied with
   * sampled lanes applied where a document field exists. With no lanes
   * it is deep-equal to the authored presentation (legacy unchanged).
   * Directional colour/intensity lanes without an authored directional
   * record are carried in the flat fields above only — no direction is
   * fabricated. Exposure has no document field; it lives in `exposure`.
   */
  readonly presentation: ProjectPresentation | undefined
}

/** Resolved light rig snapshot at one sample frame. */
export interface EvaluatedLightRig {
  /** Sample frame, or null for a rest (unsampled) evaluation. */
  readonly frame: number | null
  /** Every typed light, authored order. */
  readonly lights: readonly EvaluatedTypedLight[]
  /** Lights holding a local slot (slot order = authored order). */
  readonly slottedLocals: readonly EvaluatedTypedLight[]
  /** Lights holding a directional slot. */
  readonly slottedDirectionals: readonly EvaluatedTypedLight[]
  /** Effective records in authored order (sampled fields, local pose). */
  readonly records: readonly TypedLightRecord[]
  /**
   * Effective records rebased to world space (parent null, world
   * position/rotation, aim consumed) for every light whose pose
   * resolved (`worldPoseResolved`: parent exists, parent transform
   * nonsingular), in authored order. Singular/unresolved lights are
   * excluded even though a collapsed socket position is computable —
   * the list contains only lights downstream may slot (subject to
   * enabled state and budgets, which R03 re-checks). This is the R03
   * input that preserves the orientation-chain direction: feeding
   * R03 the local records plus a parent-matrix lookup instead
   * re-derives directions through the parent 3×3, which shears under
   * nested nonuniform scale.
   */
  readonly worldRecords: readonly TypedLightRecord[]
  /** Legacy presentation points already occupying local slots. */
  readonly legacyPointCount: number
  /** Legacy + slotted typed locals. */
  readonly localSlotsUsed: number
  readonly localSlotCapacity: number
  readonly directionalSlotsUsed: number
  readonly directionalSlotCapacity: number
  readonly globals: EvaluatedGlobalIllumination
  readonly diagnostics: readonly LightEvaluationDiagnostic[]
  /**
   * Column-major world matrices keyed by node id, for every parent and
   * aim-target node resolved during evaluation (R03 lookup source).
   */
  readonly worldMatrixByNodeId: Readonly<Record<string, readonly number[]>>
  /**
   * World pivot positions keyed by aim-target node id (the point a
   * light aims at before `aimOffset` is added), for R03 lookups.
   */
  readonly worldPositionByNodeId: Readonly<Record<string, Vec3>>
}

export interface EvaluateLightRigOptions {
  /** Sample frame stamp for the snapshot (null when omitted). */
  readonly frame?: number
  /** Already-sampled node poses (after pose sampling). */
  readonly poseOverrides?: PoseOverrideMap
  /** Already-sampled property overlay (after pose sampling). */
  readonly propertyOverlay?: SampledPropertyOverlay
  /**
   * Typed directional pool size; default
   * {@link MAX_EVALUATED_DIRECTIONAL_SLOTS}, clamped to [0, 16] (R03
   * resolver parity). The viewport shader pool is fixed at 4 — see
   * {@link MAX_EVALUATED_DIRECTIONAL_SLOTS}.
   */
  readonly maxDirectionalSlots?: number
  /**
   * Fold parent-chain node `visible` lanes into each light's visibility.
   * Default true (a hidden pod's lamp goes dark with the pod).
   */
  readonly inheritParentVisibility?: boolean
}

export interface EvaluateClipLightRigOptions {
  /** Registry used to resolve the clip's lanes; default R02 registry. */
  readonly registry?: PropertyRegistry
  readonly maxDirectionalSlots?: number
  readonly inheritParentVisibility?: boolean
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function cloneVec3(value: Vec3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function toThree(value: Vec3): THREE.Vector3 {
  return new THREE.Vector3(value.x, value.y, value.z)
}

function toVec3(value: THREE.Vector3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function isSingular(matrix: THREE.Matrix4): boolean {
  const e = matrix.elements
  if (!e.every((value) => Number.isFinite(value))) return true
  const columnLengths = [
    Math.hypot(e[0]!, e[1]!, e[2]!),
    Math.hypot(e[4]!, e[5]!, e[6]!),
    Math.hypot(e[8]!, e[9]!, e[10]!),
  ]
  if (columnLengths.some((length) => !(length > SINGULAR_EPSILON))) return true
  const determinant = matrix.determinant()
  return !Number.isFinite(determinant) || Math.abs(determinant) <= SINGULAR_EPSILON
}

function safeInverse(matrix: THREE.Matrix4): THREE.Matrix4 | null {
  if (isSingular(matrix)) return null
  const inverse = matrix.clone().invert()
  return inverse.elements.every((value) => Number.isFinite(value))
    ? inverse
    : null
}

function srgbBytesToLinear(
  color: readonly [number, number, number],
): [number, number, number] {
  return [
    srgbChannelToLinear(color[0] / 255),
    srgbChannelToLinear(color[1] / 255),
    srgbChannelToLinear(color[2] / 255),
  ]
}

// ---------------------------------------------------------------------------
// Evaluation context
// ---------------------------------------------------------------------------

interface NodeFrameInfo {
  readonly matrix: THREE.Matrix4
  readonly inverse: THREE.Matrix4 | null
  readonly singular: boolean
  /** Parent-of-node world matrix (identity for roots). */
  readonly parentMatrix: THREE.Matrix4
  readonly parentSingular: boolean
}

interface EvaluationContext {
  readonly document: ProjectDocument
  readonly nodesById: ReadonlyMap<string, NodeRecord>
  readonly groupsById: ReadonlyMap<string, NodeRecord>
  readonly poseOverrides: PoseOverrideMap | undefined
  readonly overlayByKey: ReadonlyMap<string, unknown>
  readonly diagnostics: LightEvaluationDiagnostic[]
  readonly inheritParentVisibility: boolean
  readonly frameInfoCache: Map<string, NodeFrameInfo>
  readonly orientationCache: Map<
    string,
    { readonly quaternion: Quaternion; readonly cyclic: boolean }
  >
}

function overlayKey(targetKind: string, targetId: string, property: string): string {
  return JSON.stringify([targetKind, targetId, property])
}

function pushDiagnostic(
  context: EvaluationContext,
  diagnostic: LightEvaluationDiagnostic,
): void {
  context.diagnostics.push(diagnostic)
}

/** Raw sampled value for one lane identity, or undefined when unkeyed. */
function laneValue(
  context: EvaluationContext,
  targetKind: string,
  targetId: string,
  property: string,
): unknown {
  return context.overlayByKey.get(overlayKey(targetKind, targetId, property))
}

function laneBoolean(
  context: EvaluationContext,
  targetKind: string,
  targetId: string,
  property: string,
  lightId?: string,
): boolean | undefined {
  const value = laneValue(context, targetKind, targetId, property)
  if (value === undefined) return undefined
  if (typeof value === 'boolean') return value
  pushDiagnostic(context, {
    code: 'invalid-field',
    lightId,
    property,
    message: `sampled ${targetKind}.${property} for "${targetId}" is not a boolean; authored value kept`,
  })
  return undefined
}

function laneNumber(
  context: EvaluationContext,
  targetKind: string,
  targetId: string,
  property: string,
  lightId?: string,
): number | undefined {
  const value = laneValue(context, targetKind, targetId, property)
  if (value === undefined) return undefined
  if (typeof value === 'number' && Number.isFinite(value)) return value
  pushDiagnostic(context, {
    code: 'invalid-field',
    lightId,
    property,
    message: `sampled ${targetKind}.${property} for "${targetId}" is not a finite number; authored value kept`,
  })
  return undefined
}

/**
 * Sampled sRGB colour lane → authored-style bytes. Lane triples are
 * sRGB-encoded floats in [0,1] (see descriptor); channels clamp
 * defensively for hand-built overlays. Returns undefined when unkeyed
 * or malformed (with a diagnostic for the malformed case).
 */
function laneColorBytes(
  context: EvaluationContext,
  targetKind: string,
  targetId: string,
  property: string,
  lightId?: string,
): [number, number, number] | undefined {
  const value = laneValue(context, targetKind, targetId, property)
  if (value === undefined) return undefined
  if (Array.isArray(value) && value.length === 3) {
    const [channelR, channelG, channelB] = value as readonly unknown[]
    if (
      typeof channelR === 'number' &&
      typeof channelG === 'number' &&
      typeof channelB === 'number' &&
      [channelR, channelG, channelB].every((channel) => Number.isFinite(channel))
    ) {
      const toByte = (channel: number): number =>
        Math.round(Math.min(1, Math.max(0, channel)) * 255)
      return [toByte(channelR), toByte(channelG), toByte(channelB)]
    }
  }
  pushDiagnostic(context, {
    code: 'invalid-field',
    lightId,
    property,
    message: `sampled ${targetKind}.${property} for "${targetId}" is not an [r, g, b] triple; authored value kept`,
  })
  return undefined
}

function frameInfoFor(context: EvaluationContext, nodeId: string): NodeFrameInfo {
  const cached = context.frameInfoCache.get(nodeId)
  if (cached !== undefined) return cached
  const node = context.nodesById.get(nodeId)!
  const matrix = createNodeWorldMatrix(
    node,
    context.document,
    context.poseOverrides,
    context.groupsById,
  )
  const parentMatrix = createParentWorldMatrix(
    node,
    context.document,
    context.poseOverrides,
    context.groupsById,
  )
  const info: NodeFrameInfo = {
    matrix,
    inverse: safeInverse(matrix),
    singular: isSingular(matrix),
    parentMatrix,
    parentSingular: isSingular(parentMatrix),
  }
  context.frameInfoCache.set(nodeId, info)
  return info
}

function effectiveRotation(context: EvaluationContext, node: NodeRecord): Quaternion {
  const sampled = context.poseOverrides?.get(node.id)?.rotation ?? node.rotation
  try {
    return normalizeQuaternion(sampled)
  } catch {
    pushDiagnostic(context, {
      code: 'invalid-field',
      nodeId: node.id,
      property: 'rotation',
      message: `node "${node.id}" has a non-finite or zero rotation; identity used`,
    })
    return { x: 0, y: 0, z: 0, w: 1 }
  }
}

/**
 * Normalized orientation chain for one node: ancestor quaternions
 * (sampled poses) composed root→node, scales excluded entirely. A
 * repeated ancestor stops the walk (sceneMath parity) and reports
 * `cyclic: true`; the composed partial chain stays deterministic.
 */
function orientationForNode(
  context: EvaluationContext,
  nodeId: string,
): { readonly quaternion: Quaternion; readonly cyclic: boolean } {
  const cached = context.orientationCache.get(nodeId)
  if (cached !== undefined) return cached
  const chain: NodeRecord[] = []
  const visited = new Set<string>()
  let cyclic = false
  let current = context.nodesById.get(nodeId)
  while (current !== undefined) {
    if (visited.has(current.id)) {
      cyclic = true
      break
    }
    visited.add(current.id)
    chain.push(current)
    const parentId = current.parentGroupId
    if (parentId === null) break
    current = context.groupsById.get(parentId)
  }
  const accumulator = new THREE.Quaternion()
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const rotation = effectiveRotation(context, chain[index]!)
    accumulator.multiply(
      new THREE.Quaternion(rotation.x, rotation.y, rotation.z, rotation.w),
    )
  }
  const result = {
    quaternion: {
      x: accumulator.x,
      y: accumulator.y,
      z: accumulator.z,
      w: accumulator.w,
    },
    cyclic,
  }
  context.orientationCache.set(nodeId, result)
  return result
}

/** Parent-chain node visibility (sampled `node.visible` lanes). */
function parentChainVisible(context: EvaluationContext, nodeId: string): boolean {
  if (!context.inheritParentVisibility) return true
  const visited = new Set<string>()
  let current = context.nodesById.get(nodeId)
  while (current !== undefined) {
    if (visited.has(current.id)) break
    visited.add(current.id)
    const sampled = laneValue(context, 'node', current.id, 'visible')
    if (sampled === false) return false
    const parentId = current.parentGroupId
    if (parentId === null) break
    current = context.groupsById.get(parentId)
  }
  return true
}

function orthogonalizedUp(
  forward: THREE.Vector3,
  upHint: THREE.Vector3,
): THREE.Vector3 {
  if (Math.abs(forward.y) > 1 - POLE_DOT_EPSILON) {
    upHint = new THREE.Vector3(0, 0, -1)
  }
  const up = upHint.clone().addScaledVector(forward, -upHint.dot(forward))
  if (up.length() > 1e-12) return up.normalize()
  const canonical = leastAlignedCanonicalAxis(toVec3(forward))
  const fallback = toThree(canonical)
    .addScaledVector(forward, -toThree(canonical).dot(forward))
  return fallback.normalize()
}

// ---------------------------------------------------------------------------
// Globals
// ---------------------------------------------------------------------------

function evaluateGlobals(context: EvaluationContext): EvaluatedGlobalIllumination {
  const document = context.document
  const authored = document.presentation
  const presentation: ProjectPresentation | undefined =
    authored === undefined ? undefined : cloneProjectPresentation(authored)
  const ensurePresentation = (): ProjectPresentation => {
    if (presentation === undefined) {
      return {}
    }
    return presentation
  }
  let effectivePresentation = presentation

  const ambientColorLane = laneColorBytes(
    context,
    'project',
    PROJECT_PROPERTY_TARGET_ID,
    'ambientColor',
  )
  const ambientIntensityLane = laneNumber(
    context,
    'project',
    PROJECT_PROPERTY_TARGET_ID,
    'ambientIntensity',
  )
  const directionalColorLane = laneColorBytes(
    context,
    'project',
    PROJECT_PROPERTY_TARGET_ID,
    'directionalColor',
  )
  const directionalIntensityLane = laneNumber(
    context,
    'project',
    PROJECT_PROPERTY_TARGET_ID,
    'directionalIntensity',
  )
  const exposureLane = laneNumber(
    context,
    'project',
    PROJECT_PROPERTY_TARGET_ID,
    'exposure',
  )
  const glowLane = laneBoolean(context, 'project', PROJECT_PROPERTY_TARGET_ID, 'glow')
  const ditheredLane = laneBoolean(
    context,
    'project',
    PROJECT_PROPERTY_TARGET_ID,
    'ditheredLighting',
  )
  const grainStrengthLane = laneNumber(
    context,
    'project',
    PROJECT_PROPERTY_TARGET_ID,
    'grainStrength',
  )

  const sanitizedIntensity = (
    sampled: number | undefined,
    fallback: number,
    property: string,
  ): number => {
    if (sampled === undefined) return fallback
    if (sampled < 0) {
      pushDiagnostic(context, {
        code: 'invalid-field',
        property,
        message: `sampled project.${property} is negative (${sampled}); clamped to 0`,
      })
      return 0
    }
    return sampled
  }

  const byteTriple = (
    color: readonly [number, number, number],
  ): [number, number, number] => [color[0], color[1], color[2]]
  const ambientColor: [number, number, number] =
    ambientColorLane ??
    (authored?.ambient === undefined
      ? [255, 255, 255]
      : byteTriple(authored.ambient.color))
  const ambientIntensity = sanitizedIntensity(
    ambientIntensityLane,
    authored?.ambient?.intensity ?? 0,
    'ambientIntensity',
  )
  const directionalColor: [number, number, number] =
    directionalColorLane ??
    (authored?.directional === undefined
      ? [255, 255, 255]
      : byteTriple(authored.directional.color))
  const directionalIntensity = sanitizedIntensity(
    directionalIntensityLane,
    authored?.directional?.intensity ?? 1,
    'directionalIntensity',
  )

  if (ambientColorLane !== undefined || ambientIntensityLane !== undefined) {
    const next = { ...ensurePresentation() }
    next.ambient = {
      color: [...ambientColor] as [number, number, number],
      intensity: ambientIntensity,
    }
    effectivePresentation = next
  }
  if (
    authored?.directional !== undefined &&
    (directionalColorLane !== undefined || directionalIntensityLane !== undefined)
  ) {
    const next = { ...(effectivePresentation ?? {}) }
    next.directional = {
      color: [...directionalColor] as [number, number, number],
      intensity: directionalIntensity,
      direction: { ...authored.directional.direction },
    }
    effectivePresentation = next
  }

  const glow = glowLane ?? authored?.glow ?? false
  if (glowLane !== undefined) {
    const next = { ...(effectivePresentation ?? {}) }
    next.glow = glowLane
    effectivePresentation = next
  }

  const ditheredLighting = ditheredLane ?? authored?.ditheredLighting ?? true
  if (ditheredLane !== undefined) {
    const next = { ...(effectivePresentation ?? {}) }
    next.ditheredLighting = ditheredLane
    effectivePresentation = next
  }

  let grain: GrainRecord | null = null
  let grainStrength: number | undefined
  if (authored?.grain !== undefined) {
    let strength = authored.grain.strength
    if (grainStrengthLane !== undefined) {
      strength = Math.min(1, Math.max(0, grainStrengthLane))
    }
    grain = { ...authored.grain, strength }
    grainStrength = strength
    if (grainStrengthLane !== undefined && effectivePresentation?.grain !== undefined) {
      effectivePresentation = {
        ...effectivePresentation,
        grain: { ...effectivePresentation.grain, strength },
      }
    }
  } else if (grainStrengthLane !== undefined) {
    grainStrength = Math.min(1, Math.max(0, grainStrengthLane))
  }

  let exposure = 1
  if (exposureLane !== undefined) {
    exposure = sanitizedIntensity(exposureLane, 1, 'exposure')
  }

  return {
    ambientColor,
    ambientIntensity,
    ambientAuthored: authored?.ambient !== undefined,
    directionalColor,
    directionalIntensity,
    directionalDirection:
      authored?.directional === undefined
        ? null
        : cloneVec3(authored.directional.direction),
    directionalAuthored: authored?.directional !== undefined,
    exposure,
    glow,
    ditheredLighting,
    grain,
    grainStrength,
    presentation: effectivePresentation,
  }
}

// ---------------------------------------------------------------------------
// Per-light evaluation
// ---------------------------------------------------------------------------

function evaluateLight(
  context: EvaluationContext,
  light: TypedLightRecord,
  slotState: {
    readonly localSlotsUsed: number
    readonly directionalSlotsUsed: number
    readonly maxDirectionalSlots: number
  },
  worldMatrixByNodeId: Record<string, readonly number[]>,
  worldPositionByNodeId: Record<string, Vec3>,
): { readonly entry: EvaluatedTypedLight; readonly countsLocalSlot: boolean; readonly countsDirectionalSlot: boolean } {
  const authored = cloneTypedLight(light)
  const record = cloneTypedLight(light)

  const sampledEnabledLane = laneBoolean(context, 'light', light.id, 'enabled', light.id)
  const visibleLane = laneBoolean(context, 'light', light.id, 'visible', light.id)
  const sampledEnabled = sampledEnabledLane ?? light.enabled

  // Parent node + visibility chain.
  const parentNodeId = light.parentNodeId ?? null
  const parentNode =
    parentNodeId === null ? undefined : context.nodesById.get(parentNodeId)
  const parentUnresolved = parentNodeId !== null && parentNode === undefined
  if (parentUnresolved) {
    pushDiagnostic(context, {
      code: 'unresolved-parent',
      lightId: light.id,
      nodeId: parentNodeId,
      message: `light "${light.id}" parent node "${parentNodeId}" does not exist`,
    })
  }
  const parentVisible =
    parentNodeId === null || parentUnresolved
      ? true
      : parentChainVisible(context, parentNodeId)
  const visible = (visibleLane ?? true) && parentVisible
  const effectiveEnabled = sampledEnabled && visible

  // Sampled scalar/colour fields (authored preserved in `authored`).
  const intensityLane = laneNumber(context, 'light', light.id, 'intensity', light.id)
  let intensity = light.intensity
  if (intensityLane !== undefined) {
    if (intensityLane < 0) {
      pushDiagnostic(context, {
        code: 'invalid-field',
        lightId: light.id,
        property: 'intensity',
        message: `light "${light.id}" sampled intensity is negative (${intensityLane}); authored value kept`,
      })
    } else {
      intensity = intensityLane
    }
  }
  if (!Number.isFinite(intensity) || intensity < 0) {
    pushDiagnostic(context, {
      code: 'invalid-field',
      lightId: light.id,
      property: 'intensity',
      message: `light "${light.id}" intensity is not finite/nonnegative`,
    })
    intensity = 0
  }
  record.intensity = intensity

  const colorLane = laneColorBytes(context, 'light', light.id, 'color', light.id)
  if (colorLane !== undefined) record.color = colorLane

  const shadowEnabledLane = laneBoolean(
    context,
    'light',
    light.id,
    'shadowEnabled',
    light.id,
  )
  if (shadowEnabledLane !== undefined) record.shadowEnabled = shadowEnabledLane

  const shadowWeightLane = laneNumber(
    context,
    'light',
    light.id,
    'shadowWeight',
    light.id,
  )
  if (shadowWeightLane !== undefined) {
    if (shadowWeightLane < 0 || shadowWeightLane > 1) {
      pushDiagnostic(context, {
        code: 'invalid-field',
        lightId: light.id,
        property: 'shadowWeight',
        message: `light "${light.id}" sampled shadowWeight ${shadowWeightLane} is outside [0, 1]; clamped`,
      })
    }
    record.shadowWeight = Math.min(1, Math.max(0, shadowWeightLane))
  }

  let locallyValid = true
  const positiveField = (
    property: string,
    sampled: number | undefined,
    authoredValue: number,
  ): number => {
    const value = sampled ?? authoredValue
    if (!Number.isFinite(value) || value <= 0) {
      locallyValid = false
      pushDiagnostic(context, {
        code: 'invalid-field',
        lightId: light.id,
        property,
        message: `light "${light.id}" ${property} must be finite and > 0, received ${value}`,
      })
    }
    return value
  }

  if (record.kind === 'point') {
    record.range = positiveField(
      'range',
      laneNumber(context, 'light', light.id, 'range', light.id),
      record.range,
    )
  } else if (record.kind === 'spot') {
    record.range = positiveField(
      'range',
      laneNumber(context, 'light', light.id, 'range', light.id),
      record.range,
    )
    const clampAngle = (property: string, value: number): number => {
      const clamped = Math.min(MAX_SPOT_ANGLE_DEGREES, Math.max(0, value))
      if (clamped !== value) {
        pushDiagnostic(context, {
          code: 'invalid-field',
          lightId: light.id,
          property,
          message: `light "${light.id}" ${property} ${value} is outside [0, 90) degrees; clamped`,
        })
      }
      return clamped
    }
    let inner = clampAngle(
      'innerAngleDegrees',
      laneNumber(context, 'light', light.id, 'innerAngleDegrees', light.id) ??
        record.innerAngleDegrees,
    )
    const outer = clampAngle(
      'outerAngleDegrees',
      laneNumber(context, 'light', light.id, 'outerAngleDegrees', light.id) ??
        record.outerAngleDegrees,
    )
    if (inner > outer) {
      pushDiagnostic(context, {
        code: 'spot-angle-order',
        lightId: light.id,
        message: `light "${light.id}" sampled inner angle ${inner} exceeds outer angle ${outer}; inner clamped to outer`,
      })
      inner = outer
    }
    record.innerAngleDegrees = inner
    record.outerAngleDegrees = outer
  } else if (record.kind === 'rectangular') {
    record.width = positiveField(
      'width',
      laneNumber(context, 'light', light.id, 'width', light.id),
      record.width,
    )
    record.height = positiveField(
      'height',
      laneNumber(context, 'light', light.id, 'height', light.id),
      record.height,
    )
    record.range = positiveField(
      'range',
      laneNumber(context, 'light', light.id, 'range', light.id),
      record.range,
    )
  }
  record.enabled = effectiveEnabled

  // World pose: full parent matrix for the socket position, normalized
  // orientation chain for directions (scale never reaches rotation).
  let worldPosition: Vec3 | null = null
  let parentMatrixElements: readonly number[] | null = null
  let parentInverseElements: readonly number[] | null = null
  let singularParent = false
  let freeWorldRotation: Quaternion | null = null

  let localRotation: Quaternion
  try {
    localRotation = normalizeQuaternion(light.rotation)
  } catch {
    pushDiagnostic(context, {
      code: 'invalid-field',
      lightId: light.id,
      property: 'rotation',
      message: `light "${light.id}" rotation is not a finite nonzero quaternion; identity used`,
    })
    localRotation = { x: 0, y: 0, z: 0, w: 1 }
  }
  const localQuat = new THREE.Quaternion(
    localRotation.x,
    localRotation.y,
    localRotation.z,
    localRotation.w,
  )

  if (!parentUnresolved) {
    if (parentNodeId === null || parentNode === undefined) {
      worldPosition = cloneVec3(light.position)
      parentMatrixElements = [...new THREE.Matrix4().elements]
      parentInverseElements = [...new THREE.Matrix4().elements]
      freeWorldRotation = {
        x: localQuat.x,
        y: localQuat.y,
        z: localQuat.z,
        w: localQuat.w,
      }
    } else {
      const frame = frameInfoFor(context, parentNodeId)
      parentMatrixElements = [...frame.matrix.elements]
      parentInverseElements =
        frame.inverse === null ? null : [...frame.inverse.elements]
      singularParent = frame.singular
      if (singularParent) {
        pushDiagnostic(context, {
          code: 'singular-parent-transform',
          lightId: light.id,
          nodeId: parentNodeId,
          message: `light "${light.id}" parent "${parentNodeId}" world transform is singular (inverse does not exist); light not slotted`,
        })
      }
      if (!singularParent) {
        worldMatrixByNodeId[parentNodeId] = parentMatrixElements
      }
      const socket = toThree(light.position).applyMatrix4(frame.matrix)
      worldPosition = toVec3(socket)

      const chain = orientationForNode(context, parentNodeId)
      if (chain.cyclic) {
        pushDiagnostic(context, {
          code: 'cyclic-parent-chain',
          lightId: light.id,
          nodeId: parentNodeId,
          message: `light "${light.id}" parent "${parentNodeId}" ancestry repeats a group; partial chain used`,
        })
      }
      const parentQuat = new THREE.Quaternion(
        chain.quaternion.x,
        chain.quaternion.y,
        chain.quaternion.z,
        chain.quaternion.w,
      )
      const worldQuat = parentQuat.multiply(localQuat)
      freeWorldRotation = {
        x: worldQuat.x,
        y: worldQuat.y,
        z: worldQuat.z,
        w: worldQuat.w,
      }
    }
  }

  // Aim: parent-of-target chain, free-rotation fallback on any failure.
  const aimTargetNodeId = light.aimTargetNodeId ?? null
  let aimPoint: Vec3 | null = null
  let aiming = false
  let worldRotation = freeWorldRotation
  if (
    aimTargetNodeId !== null &&
    light.kind !== 'point' &&
    worldPosition !== null &&
    freeWorldRotation !== null &&
    !parentUnresolved
  ) {
    if (aimTargetNodeId === parentNodeId) {
      pushDiagnostic(context, {
        code: 'cyclic-aim',
        lightId: light.id,
        nodeId: aimTargetNodeId,
        message: `light "${light.id}" aims at its own parent "${aimTargetNodeId}"; free rotation used`,
      })
    } else {
      const targetNode = context.nodesById.get(aimTargetNodeId)
      if (targetNode === undefined) {
        pushDiagnostic(context, {
          code: 'unresolved-aim',
          lightId: light.id,
          nodeId: aimTargetNodeId,
          message: `light "${light.id}" aim target "${aimTargetNodeId}" does not exist; free rotation used`,
        })
      } else {
        const targetFrame = frameInfoFor(context, aimTargetNodeId)
        if (targetFrame.parentSingular) {
          pushDiagnostic(context, {
            code: 'singular-parent-transform',
            lightId: light.id,
            nodeId: aimTargetNodeId,
            message: `light "${light.id}" aim target "${aimTargetNodeId}" parent transform is singular; free rotation used`,
          })
        } else {
          const targetLocal = context.poseOverrides?.get(aimTargetNodeId)?.position ??
            targetNode.position
          const offset = light.aimOffset ?? { x: 0, y: 0, z: 0 }
          const parentSpacePoint = {
            x: targetLocal.x + offset.x,
            y: targetLocal.y + offset.y,
            z: targetLocal.z + offset.z,
          }
          const resolvedAim = toThree(parentSpacePoint).applyMatrix4(
            targetFrame.parentMatrix,
          )
          aimPoint = toVec3(resolvedAim)
          // R04 repair: singular target matrices stay out of the lookup
          // (only their parent-chain aim point above is well-defined).
          if (!targetFrame.singular) {
            worldMatrixByNodeId[aimTargetNodeId] = [...targetFrame.matrix.elements]
          }
          const pivotWorld = toThree(targetLocal).applyMatrix4(
            targetFrame.parentMatrix,
          )
          worldPositionByNodeId[aimTargetNodeId] = toVec3(pivotWorld)

          const toAim = resolvedAim.clone().sub(toThree(worldPosition))
          const distance = toAim.length()
          if (!(distance > AIM_EPSILON) || !Number.isFinite(distance)) {
            pushDiagnostic(context, {
              code: 'degenerate-aim',
              lightId: light.id,
              nodeId: aimTargetNodeId,
              message: `light "${light.id}" aim point coincides with the socket; free rotation used`,
            })
            aimPoint = toVec3(resolvedAim)
          } else {
            const forward = toAim.normalize()
            const freeUp = new THREE.Vector3(0, 1, 0).applyQuaternion(
              new THREE.Quaternion(
                freeWorldRotation.x,
                freeWorldRotation.y,
                freeWorldRotation.z,
                freeWorldRotation.w,
              ),
            )
            const up = orthogonalizedUp(forward, freeUp)
            const right = new THREE.Vector3().crossVectors(forward, up).normalize()
            const basis = new THREE.Matrix4().makeBasis(
              right,
              up,
              forward.clone().negate(),
            )
            const aimed = new THREE.Quaternion()
              .setFromRotationMatrix(basis)
              .normalize()
            worldRotation = {
              x: aimed.x,
              y: aimed.y,
              z: aimed.z,
              w: aimed.w,
            }
            aiming = true
          }
        }
      }
    }
  }

  // Orthonormal world basis from the resolved orientation.
  let direction: Vec3 | null = null
  let right: Vec3 | null = null
  let up: Vec3 | null = null
  if (worldRotation !== null) {
    const quat = new THREE.Quaternion(
      worldRotation.x,
      worldRotation.y,
      worldRotation.z,
      worldRotation.w,
    ).normalize()
    worldRotation = { x: quat.x, y: quat.y, z: quat.z, w: quat.w }
    direction = toVec3(new THREE.Vector3(0, 0, -1).applyQuaternion(quat))
    right = toVec3(new THREE.Vector3(1, 0, 0).applyQuaternion(quat))
    up = toVec3(new THREE.Vector3(0, 1, 0).applyQuaternion(quat))
  }

  // Slots (R01 budget rule, evaluated): legacy points first.
  const worldPoseResolved = !parentUnresolved && !singularParent
  const resolved = worldPoseResolved && locallyValid
  let localSlotIndex: number | null = null
  let directionalSlotIndex: number | null = null
  let countsLocalSlot = false
  let countsDirectionalSlot = false
  if (effectiveEnabled && resolved) {
    if (light.kind === 'directional') {
      if (slotState.directionalSlotsUsed < slotState.maxDirectionalSlots) {
        directionalSlotIndex = slotState.directionalSlotsUsed
        countsDirectionalSlot = true
      } else {
        pushDiagnostic(context, {
          code: 'directional-slot-overflow',
          lightId: light.id,
          message: `light "${light.id}" exceeds the bounded directional pool (${slotState.maxDirectionalSlots})`,
        })
      }
    } else if (slotState.localSlotsUsed < MAX_LOCAL_LIGHT_SLOTS) {
      localSlotIndex = slotState.localSlotsUsed
      countsLocalSlot = true
    } else {
      pushDiagnostic(context, {
        code: 'local-slot-overflow',
        lightId: light.id,
        message: `light "${light.id}" exceeds the shared local slot budget (${MAX_LOCAL_LIGHT_SLOTS} incl. legacy)`,
      })
    }
  }

  const entry: EvaluatedTypedLight = {
    id: light.id,
    kind: light.kind,
    ...(light.name === undefined ? {} : { name: light.name }),
    parentNodeId,
    aimTargetNodeId,
    authored,
    record,
    authoredEnabled: light.enabled,
    sampledEnabled,
    visible,
    effectiveEnabled,
    effectiveIntensity: effectiveEnabled ? intensity : 0,
    colorLinear: srgbBytesToLinear(record.color),
    worldPoseResolved,
    worldPosition,
    worldRotation,
    direction,
    right,
    up,
    aimPoint,
    aiming,
    parentWorldMatrix: parentMatrixElements,
    parentInverseMatrix: parentInverseElements,
    localSlotIndex,
    directionalSlotIndex,
  }
  return { entry, countsLocalSlot, countsDirectionalSlot }
}

// ---------------------------------------------------------------------------
// Public evaluation
// ---------------------------------------------------------------------------

/**
 * Evaluate every typed light and the global illumination controls at
 * one already-sampled pose/property state. Pass `poseOverrides` from
 * the clip pose sampler and `propertyOverlay` from the shared property
 * sampler (see {@link evaluateClipLightRig} for the combined path), or
 * omit both for a rest evaluation of the authored document. Pure: the
 * document, overlay and pose map are never mutated.
 */
export function evaluateLightRig(
  document: ProjectDocument,
  options: EvaluateLightRigOptions = {},
): EvaluatedLightRig {
  if (options.frame !== undefined && !Number.isFinite(options.frame)) {
    throw new Error('Light evaluation frame must be a finite number')
  }
  const nodesById = new Map<string, NodeRecord>()
  for (const node of [...document.groups, ...document.parts]) {
    if (!nodesById.has(node.id)) nodesById.set(node.id, node)
  }
  const groupsById = buildGroupLookup(document) as Map<string, NodeRecord>

  const overlayByKey = new Map<string, unknown>()
  for (const entry of options.propertyOverlay?.values ?? []) {
    const key = overlayKey(entry.targetKind, entry.targetId, entry.property)
    if (!overlayByKey.has(key)) overlayByKey.set(key, entry.value)
  }

  const context: EvaluationContext = {
    document,
    nodesById,
    groupsById,
    poseOverrides: options.poseOverrides,
    overlayByKey,
    diagnostics: [],
    inheritParentVisibility: options.inheritParentVisibility ?? true,
    frameInfoCache: new Map(),
    orientationCache: new Map(),
  }

  const globals = evaluateGlobals(context)

  const lights = documentTypedLights(document)
  const legacyPointCount = document.presentation?.pointLights?.length ?? 0
  const maxDirectionalSlots = Math.min(
    16,
    Math.max(
      0,
      Math.floor(options.maxDirectionalSlots ?? MAX_EVALUATED_DIRECTIONAL_SLOTS) || 0,
    ),
  )

  const worldMatrixByNodeId: Record<string, readonly number[]> = {}
  const worldPositionByNodeId: Record<string, Vec3> = {}
  const entries: EvaluatedTypedLight[] = []
  let localSlotsUsed = legacyPointCount
  let directionalSlotsUsed = 0
  for (const light of lights) {
    const { entry, countsLocalSlot, countsDirectionalSlot } = evaluateLight(
      context,
      light,
      {
        localSlotsUsed,
        directionalSlotsUsed,
        maxDirectionalSlots,
      },
      worldMatrixByNodeId,
      worldPositionByNodeId,
    )
    if (countsLocalSlot) localSlotsUsed += 1
    if (countsDirectionalSlot) directionalSlotsUsed += 1
    entries.push(entry)
  }

  // Overlay entries addressing targets this evaluator does not own are
  // reported, not silently ignored (other owners consume their kinds).
  const lightIds = new Set(lights.map((light) => light.id))
  for (const entry of options.propertyOverlay?.values ?? []) {
    if (entry.targetKind === 'light' && !lightIds.has(entry.targetId)) {
      pushDiagnostic(context, {
        code: 'unresolved-target',
        property: entry.property,
        message: `property overlay targets unknown light "${entry.targetId}" (${entry.property}); ignored`,
      })
    } else if (
      entry.targetKind === 'project' &&
      entry.targetId !== PROJECT_PROPERTY_TARGET_ID
    ) {
      pushDiagnostic(context, {
        code: 'unresolved-target',
        property: entry.property,
        message: `property overlay targets unknown project target "${entry.targetId}" (${entry.property}); ignored`,
      })
    }
  }

  return {
    frame: options.frame ?? options.propertyOverlay?.frame ?? null,
    lights: entries,
    slottedLocals: entries.filter((entry) => entry.localSlotIndex !== null),
    slottedDirectionals: entries.filter(
      (entry) => entry.directionalSlotIndex !== null,
    ),
    records: entries.map((entry) => entry.record),
    worldRecords: entries.flatMap((entry) => {
      const record = worldSpaceLightRecord(entry)
      return record === null ? [] : [record]
    }),
    legacyPointCount,
    localSlotsUsed,
    localSlotCapacity: MAX_LOCAL_LIGHT_SLOTS,
    directionalSlotsUsed,
    directionalSlotCapacity: maxDirectionalSlots,
    globals,
    diagnostics: context.diagnostics,
    worldMatrixByNodeId,
    worldPositionByNodeId,
  }
}

/**
 * Sample a clip at `frame` — pose tracks first, property lanes second —
 * and evaluate the light rig for that state. Deterministic for
 * repeated, paused and reverse seeks: the result depends only on the
 * document, clip and frame. Throws when the clip's pose or property
 * lanes fail the shared resolvers (unknown nodes/lights, unregistered
 * properties, out-of-domain keys), matching the existing samplers.
 */
export function evaluateClipLightRig(
  document: ProjectDocument,
  clip: AnimationClip,
  frame: number,
  options: EvaluateClipLightRigOptions = {},
): EvaluatedLightRig {
  const registry = options.registry ?? LIGHT_PROPERTY_REGISTRY
  const lightIds = new Set(documentTypedLights(document).map((light) => light.id))
  // 1.17: composed pose + property sampling (nested → base → layers →
  // constraints for poses), so a constraint-driven or nested lamp rig
  // evaluates exactly like workspace/render paths.
  const poses = clipPoseOverrides(document, clip, frame)
  const overlay = clipPropertyOverlay(document, clip, frame, {
    registry,
    targetExists: (targetKind, targetId) =>
      targetKind === 'light' && lightIds.has(targetId),
  })
  return evaluateLightRig(document, {
    frame,
    poseOverrides: poses,
    propertyOverlay: overlay,
    maxDirectionalSlots: options.maxDirectionalSlots,
    inheritParentVisibility: options.inheritParentVisibility,
  })
}

/**
 * Rebase one evaluated light to a world-space record: parent binding
 * and aim are consumed into `position`/`rotation`, so a downstream
 * slot resolver reproduces the exact evaluated pose with no parent
 * matrix. Returns null when the light has no resolved world pose —
 * fail-closed on `worldPoseResolved`, so singular/unresolved parents
 * (whose collapsed socket position may still be finite) never leak
 * into {@link EvaluatedLightRig.worldRecords}.
 */
export function worldSpaceLightRecord(
  entry: EvaluatedTypedLight,
): TypedLightRecord | null {
  if (
    entry.worldPoseResolved !== true ||
    entry.worldPosition === null ||
    entry.worldRotation === null
  ) {
    return null
  }
  const record = cloneTypedLight(entry.record)
  record.parentNodeId = null
  record.position = cloneVec3(entry.worldPosition)
  record.rotation = { ...entry.worldRotation }
  if (record.aimTargetNodeId !== undefined) delete record.aimTargetNodeId
  if (record.aimOffset !== undefined) delete record.aimOffset
  return record
}

/** World-matrix lookup over an evaluated rig (column-major, or null). */
export function lightRigWorldMatrix(
  rig: EvaluatedLightRig,
  nodeId: string,
): readonly number[] | null {
  return rig.worldMatrixByNodeId[nodeId] ?? null
}

/** World pivot-position lookup over an evaluated rig (aim targets). */
export function lightRigWorldPosition(
  rig: EvaluatedLightRig,
  nodeId: string,
): Vec3 | null {
  const position = rig.worldPositionByNodeId[nodeId]
  return position === undefined ? null : cloneVec3(position)
}
