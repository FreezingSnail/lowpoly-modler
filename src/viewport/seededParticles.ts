/**
 * Seeded dust, exhaust, emissive haze and soft particles (R10,
 * lowpoly-modler-5pss.3.10).
 *
 * Pure CPU reference + fragment GLSL mirror for local particle
 * emitters, following the R06/R07 pattern: this module owns the math
 * headlessly testable, the viewport consumes the evaluated pool as
 * bounded instanced quads, and absent particles (`resolveSeededParticlePlan`
 * → `plan: null`) leave the legacy/R05/R06/R07 final colour verbatim.
 *
 * Contracts (docs/planning/2026-12-24-cinematics/rendering.md):
 * - **Deterministic absolute-time evaluation.** The pool at timeline
 *   time `t` is computed analytically from `t` alone: births are the
 *   integers `k` with `birthTime(k) = startTime + k / spawnRate`, age
 *   is `t − birthTime(k)`, and every per-particle random draw is a
 *   pure integer hash of `(seed, emitterId, k, drawIndex)` — never a
 *   sequential stream over history. Reverse scrub, direct seek and
 *   sequential playback therefore reproduce the same pool bit-for-bit
 *   at the same sample (tested deep-equal, interleaved). No wall
 *   clock, frame counter or `Math.random` anywhere.
 * - **Parent motion.** An emitter may be parented (`parentId`) inside
 *   a pose provider supplied by the caller: `getEmitterPoseAt(emitter,
 *   atTimeSeconds)` is evaluated at each particle's **birth** time, so
 *   exhaust leaves the emitter where it was when the particle spawned
 *   and then travels in the world. The emitter **origin** is placed by
 *   the pose alone (`posePosition + poseScale · R_pose · position`,
 *   the R02 socket rule `parentMatrix × position`); only the spawn
 *   offset within the emitter volume and the spawn velocity rotate by
 *   the composed parent × local quaternion. An emitter's own rotation
 *   therefore never moves its origin. A present pose uses a uniform
 *   scalar scale only (R01 non-uniform-scale rule: non-uniform parent
 *   scale must not distort particle size/velocity; wiring must bake
 *   or reject it). Pose scale multiplies the origin offset, spawn
 *   offset and spawn velocity; sprite **size is not scaled** (size is
 *   authored in world meters — pinned by test).
 * - **Motion curves.** Constant world acceleration (buoyancy/gravity)
 *   with exponential drag is integrated in closed form
 *   (`v(t) = v0·e^(−d·t) + a/d·(1−e^(−d·t))`, displacement the exact
 *   integral, `d → 0` limit included). A seeded wobble (dust drift)
 *   ramps in with `1 − e^(−age)` so birth positions never pop.
 *   Lifetime/size jitter, size growth and alpha fade-in/out curves
 *   are all functions of the seeded draws and normalized age.
 * - **Bounded populations.** Hard ceiling
 *   {@link MAX_LIVE_SEEDED_PARTICLES} = 1024 live particles (the
 *   rendering.md cost ceiling). Resolution allocates that budget in
 *   authored order against each emitter's analytic maximum live count
 *   (`ceil(rate · maxLifetime) + 1`); excess allocation is **refused
 *   by name** (`SEEDED_PARTICLE_BUDGET_EXCEEDED` diagnostic + report
 *   warning + per-emitter `truncatedAnalyticCount`), never silently
 *   dropped. Evaluation additionally enforces the global cap on any
 *   (e.g. hand-built) plan. Evaluation only scans the birth window
 *   `[t − maxLifetime, t]` per emitter, so cost and allocation are
 *   independent of `t` — no unbounded growth over long timelines.
 * - **Stable particle identity (M04 remap-safe).** `birthIndex` is the
 *   integer `k`; `particleId` is `"${emitterId}:${k}"` and
 *   `particleKey` is a uint32 hash of `(seed, emitterSalt, k)`.
 *   Neither contains time, so a retime that shifts `startTime` (or a
 *   rate-preserving timeline edit) keeps every particle's identity;
 *   only `birthTimeSeconds` moves. The emitter id feeds the salt, so
 *   ids must be remapped by the document owner on duplicate/delete
 *   like every other stable id in the epic.
 * - **Soft intersections / depth fade.** The CPU reference takes a
 *   scene-depth function input: `sceneDepthAtCentre(particle)` returns
 *   the opaque depth (meters from the camera) along the ray through
 *   the particle **centre**, or null for empty depth. The soft factor
 *   `clamp((sceneDepth − particleDistance) / softDistance, 0, 1)` is
 *   monotonic in scene depth, exactly 0 when a surface is at or in
 *   front of the particle plane, and **uniform per particle** (based
 *   on the centre ray, not per-fragment corners) — a sprite straddling
 *   a silhouette edge therefore fades as one particle instead of
 *   leaving a bright halo band along the edge. The wiring spec in
 *   evidence 3.10 carries the same centre/min-footprint rule into the
 *   GPU pass (rendering.md: tiled depth-edge rejection at thin ribs).
 *   A separate near fade removes the pop when the camera enters a
 *   sprite. Empty depth fades nothing (factor 1).
 * - **Ordered coverage (R06 reuse) — single ownership (R10 wiring,
 *   lowpoly-modler-5pss.3.22).** The CPU evaluator is the ONE owner of
 *   ordered quantization: it produces `alphaOrdered` per particle and
 *   the host particle pass consumes that attribute **verbatim**. The
 *   fragment stage must never re-apply `seededParticleOrderedCoverage`
 *   to it (that GLSL helper is a parity reference only); applying both
 *   would double-quantize. `alphaOrdered` quantizes the continuous
 *   alpha with R06's `orderedFogMixedCoverage` at the caller's Bayer
 *   threshold (R06 screen/world cells) using the R06 record's
 *   levels/strength when one is supplied, else the plan's (defaults
 *   4 / 0.9, the retro recipe). Levels are integers in [2, 32] on both
 *   CPU and GLSL paths (hand-built plans are clamped at evaluation).
 * - **Fog-alpha semantics (R10 wiring).** Fog transmittance attenuates
 *   the particle's premultiplied **colour** only
 *   (`seededParticleCompositeOverPremultiplied`); it never changes
 *   `alphaOrdered`. Alpha stays coverage (how much of the pixel the
 *   sprite covers after ordered quantization); fogged distant haze
 *   therefore fades toward the fog colour's premultiplied contribution
 *   of the scene behind it, not by becoming transparent. Host visual
 *   parity of this choice remains gated on 3.11.
 * - **Overload retention (R10 wiring decision).** When a birth window
 *   exceeds an emitter's live allowance (or the global cap), the
 *   **oldest** births are retained: evaluation scans ascending birth
 *   index and accepts the first `liveAllowance` live particles, so the
 *   refused (truncated) particles are always the newest births in the
 *   window. This keeps a just-spawned exhaust jet visible at its birth
 *   position's emitter allowance edge rather than silently replacing
 *   the oldest in-flight particles; the truncation is always reported
 *   (`truncatedCount` + diagnostics), never silent.
 * - **Depth metric + empty sentinel (R10 wiring).** Depth is
 *   **Euclidean camera distance** in meters on both the CPU reference
 *   (`seededParticleCameraDistance`) and the host depth input — never
 *   view-Z. Empty depth is `null` on the CPU and the sentinel
 *   {@link SEEDED_PARTICLE_EMPTY_DEPTH} (-1) in GLSL; any sceneDepth
 *   < 0 reads as empty (fade 1) on both paths; depth 0 is a surface at the camera.
 * - **Camera parallax.** World positions are camera-independent by
 *   construction; only the depth/near fades and the caller's
 *   projection depend on the camera. `seededParticleCameraDistance` /
 *   `seededParticlePositionRelativeToCamera` expose the
 *   camera-relative quantities a projection needs.
 * - **Presets.** `dust`, `exhaust` and `haze` are editable parameter
 *   sets (`SEEDED_PARTICLE_PRESETS`): authored fields override the
 *   preset field-by-field at resolve time, so a preset is a starting
 *   patch, not a lock.
 * - **Export loss (pure data).** `seededParticleExportLossReport`
 *   returns the must-lose record the GLB limitation line consumes
 *   (see evidence 3.10 §wiring for the `lightingLimitations.ts`
 *   insertion). This module never imports `ditheredLighting.ts` or
 *   the document, keeping the dependency acyclic like R06/R07.
 *
 * Persistence is deliberately not claimed here (phase-1 boundary like
 * R06/R07): record shapes are defined in this module, property lanes
 * register through the `propertyLanes.ts` extension point, and the
 * precise document/manifest/viewport wiring is specified in evidence
 * 3.10 for the coordinator (following the 3.17/3.20 pattern).
 */

import {
  PROJECT_PROPERTY_TARGET_ID,
  createPropertyRegistry,
  overlayPropertyValue,
  srgbChannelToLinear,
  type PropertyDescriptor,
  type PropertyRegistry,
  type SampledPropertyOverlay,
} from '../editor/propertyLanes'
import {
  orderedFogMixedCoverage,
  type OrderedFogRgb,
  type ResolvedOrderedFog,
} from './orderedFog'
import { MERGED_LOCAL_FOG_PROPERTY_REGISTRY } from './localFogVolumes'

// ---------------------------------------------------------------------------
// Budget constants (rendering.md cost ceilings)
// ---------------------------------------------------------------------------

/** Hard ceiling: 1024 live particles (proposal for measurement). */
export const MAX_LIVE_SEEDED_PARTICLES = 1024
export const SEEDED_PARTICLE_SPAWN_RATE_MAX = 256
export const SEEDED_PARTICLE_LIFETIME_MAX = 30
export const SEEDED_PARTICLE_DRAG_MAX = 20
export const SEEDED_PARTICLE_SIZE_MAX = 100
export const SEEDED_PARTICLE_SIZE_MIN = 1e-4
export const SEEDED_PARTICLE_EMISSIVE_MAX = 8
export const SEEDED_PARTICLE_SOFT_DISTANCE_MAX = 10
export const SEEDED_PARTICLE_NEAR_FADE_MAX = 100
export const SEEDED_PARTICLE_VELOCITY_COMPONENT_MAX = 1000
export const SEEDED_PARTICLE_ACCELERATION_COMPONENT_MAX = 1000
export const SEEDED_PARTICLE_WOBBLE_AMPLITUDE_MAX = 10
export const SEEDED_PARTICLE_WOBBLE_FREQUENCY_MAX = 20
export const SEEDED_PARTICLE_SHAPE_RADIUS_MAX = 1e6
export const SEEDED_PARTICLE_LEVELS_MIN = 2
export const SEEDED_PARTICLE_LEVELS_MAX = 32
export const SEEDED_PARTICLE_LEVELS_DEFAULT = 4
export const SEEDED_PARTICLE_ORDERED_STRENGTH_DEFAULT = 0.9

/** Diagnostic: analytic allocation (or the live pool) exceeded the cap. */
/** GLSL empty-depth sentinel: sceneDepth < 0 (exactly this) means no opaque surface. */
export const SEEDED_PARTICLE_EMPTY_DEPTH = -1

/**
 * R10 GPU depth-target seam (lowpoly-modler-5pss.3.23): host-owned opaque
 * depth targets are half-resolution (`0.5` of the render size, clamped to
 * ≥1 texel per axis). The library stays renderer-independent; the host
 * owns the `WebGLRenderTarget` / `DepthTexture`, renders the opaque pass
 * into it once per sampled frame (invalidating on every seek, including
 * reverse seeks, and on resize / context loss), and feeds the sampled
 * centre/min-footprint Euclidean camera distance into
 * `sceneDepthAtCentre`. Without a valid target the CPU centre/footprint
 * raycast provider remains the explicit fallback. See evidence 3.23 for
 * the host parity requirements (linearization, transparent exclusion,
 * `NearestFilter`, resize/dispose).
 */
export const SEEDED_PARTICLE_DEPTH_RESOLUTION_SCALE = 0.5

/** Half-resolution target dimensions (integer, ≥1 on both axes). */
export function seededParticleHalfResolution(
  width: number,
  height: number,
  resolutionScale = SEEDED_PARTICLE_DEPTH_RESOLUTION_SCALE,
): { readonly width: number; readonly height: number } {
  const scale =
    Number.isFinite(resolutionScale) && resolutionScale > 0
      ? Math.min(1, resolutionScale)
      : SEEDED_PARTICLE_DEPTH_RESOLUTION_SCALE
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  }
}

export const SEEDED_PARTICLE_BUDGET_EXCEEDED = 'seeded-particle-budget-exceeded'
/** Diagnostic: an emitter's live allowance truncated its birth window. */
export const SEEDED_PARTICLE_EMITTER_TRUNCATED = 'seeded-particle-emitter-truncated'

// ---------------------------------------------------------------------------
// Authored records (persistence shape for the wiring owner; see evidence)
// ---------------------------------------------------------------------------

export interface SeededParticlesVec3 {
  readonly x: number
  readonly y: number
  readonly z: number
}

export interface SeededParticlesQuat {
  readonly x: number
  readonly y: number
  readonly z: number
  readonly w: number
}

export type SeededParticlePresetKind = 'dust' | 'exhaust' | 'haze'
export type SeededParticleShape = 'point' | 'sphere' | 'box'

/**
 * One authored local emitter. All fields except `id` are optional and
 * fall back to the named preset (or the custom defaults) per-field at
 * resolve time. `position`/`rotation` are emitter-local (parent-space
 * when `parentId` is set); `velocity` is emitter-local m/s (local −Z
 * is the forward convention, as for lamps); `acceleration` is world
 * m/s² (buoyancy/gravity); `size` fields are sprite diameters in
 * meters. `seed` is a uint32; `startTimeSeconds` is the timeline time
 * of birth index 0.
 */
export interface SeededParticleEmitterRecord {
  readonly id: string
  readonly preset?: SeededParticlePresetKind
  /** Absent/`true` = active when listed; `false` drops with a report entry. */
  readonly enabled?: boolean
  /** Parent node id for pose evaluation; absent/null = world-fixed emitter. */
  readonly parentId?: string | null
  /** Emitter-local origin offset in meters; default origin. */
  readonly position?: SeededParticlesVec3
  /** Emitter-local orientation quaternion XYZW; absent = identity. */
  readonly rotation?: SeededParticlesQuat
  /** Spawn volume shape; default `'point'`. */
  readonly shape?: SeededParticleShape
  /** Sphere spawn radius in meters, > 0 (shape `'sphere'`); default 0.5. */
  readonly radius?: number
  /** Box spawn half-extents in meters, each > 0 (shape `'box'`); default 0.5³. */
  readonly halfExtents?: SeededParticlesVec3
  /** Births per second, [0, 256]; 0 = emitter cutoff (zero particles). */
  readonly spawnRate?: number
  /** Base particle lifetime in seconds, [0, 30]; 0 = cutoff. */
  readonly lifetimeSeconds?: number
  /** Per-particle lifetime jitter fraction, [0, 0.9]; default 0.35. */
  readonly lifetimeJitter?: number
  /** Base spawn velocity in emitter-local m/s. */
  readonly velocity?: SeededParticlesVec3
  /** Random spawn-velocity jitter magnitude in m/s, [0, 100]; default 0.1. */
  readonly velocityJitter?: number
  /** Exponential drag coefficient in 1/s, [0, 20]; default 0.5. */
  readonly drag?: number
  /** Constant world acceleration in m/s²; default zero. */
  readonly acceleration?: SeededParticlesVec3
  /** Birth/wobble drift amplitude in meters, [0, 10]; default 0. */
  readonly wobbleAmplitude?: number
  /** Wobble frequency in radians/second, [0, 20]; default 1. */
  readonly wobbleFrequency?: number
  /** Sprite diameter at birth in meters, (0, 100]. */
  readonly startSize?: number
  /** Sprite diameter at end of life in meters, (0, 100]. */
  readonly endSize?: number
  /** Per-particle size jitter fraction, [0, 1]; default 0.4. */
  readonly sizeJitter?: number
  /** Peak sprite alpha, [0, 1]. */
  readonly peakAlpha?: number
  /** Alpha fade-in as a fraction of lifetime, [0, 0.9]; default 0.15. */
  readonly alphaFadeIn?: number
  /** Alpha fade-out as a fraction of lifetime, [0, 0.9]; default 0.25. */
  readonly alphaFadeOut?: number
  /** Sprite tint as sRGB bytes [r,g,b] each [0, 255]; default neutral grey. */
  readonly tint?: readonly [number, number, number]
  /** Colour multiplier (emissive haze puffs exceed 1), [0, 8]; default 1. */
  readonly emissiveIntensity?: number
  /** Soft-intersection band in meters, [0, 10]; default 0.25. 0 = hard. */
  readonly softDistance?: number
  /** Camera near-fade distance in meters, [0, 100]; default 0 (off). */
  readonly nearFadeDistance?: number
  /** Deterministic uint32 seed for every draw of this emitter; default 1. */
  readonly seed?: number
  /** Timeline seconds of birth index 0, finite (may be negative); default 0. */
  readonly startTimeSeconds?: number
}

/**
 * Presentation-adjacent particle config (the record the wiring owner
 * persists as `presentation.seededParticles`, following the R06
 * `orderedFog` / R07 `localFogVolumes` pattern). Absent config (or
 * `enabled: false`, or no accepted emitters) resolves to `plan: null`.
 */
export interface SeededParticlesConfig {
  /** Absent/`true` = active when the config is present; `false` = off. */
  readonly enabled?: boolean
  /** Authored emitters in authored order; budget allocated in this order. */
  readonly emitters?: readonly SeededParticleEmitterRecord[]
  /** Live-particle budget, integer [0, 1024]; default 1024. */
  readonly maxLiveParticles?: number
  /** Ordered coverage levels (when no R06 record supplies them), integer [2, 32]; default 4. */
  readonly levels?: number
  /** Continuous↔ordered mix (when no R06 record supplies it), [0, 1]; default 0.9. */
  readonly orderedStrength?: number
}

// ---------------------------------------------------------------------------
// Editable presets (defaults only — authored fields always win)
// ---------------------------------------------------------------------------

type EmitterPresetFields = Omit<SeededParticleEmitterRecord, 'id' | 'preset' | 'parentId' | 'position' | 'rotation' | 'startTimeSeconds'>

const DUST_PRESET: EmitterPresetFields = {
  enabled: true,
  shape: 'sphere',
  radius: 2,
  spawnRate: 24,
  lifetimeSeconds: 6,
  lifetimeJitter: 0.5,
  velocity: { x: 0.02, y: -0.03, z: 0.01 },
  velocityJitter: 0.05,
  drag: 0.05,
  acceleration: { x: 0, y: 0, z: 0 },
  wobbleAmplitude: 0.15,
  wobbleFrequency: 0.7,
  startSize: 0.015,
  endSize: 0.03,
  sizeJitter: 0.6,
  peakAlpha: 0.35,
  alphaFadeIn: 0.2,
  alphaFadeOut: 0.3,
  tint: [196, 188, 168],
  emissiveIntensity: 1,
  softDistance: 0.3,
  nearFadeDistance: 0.4,
  seed: 0x51d11,
}

const EXHAUST_PRESET: EmitterPresetFields = {
  enabled: true,
  shape: 'sphere',
  radius: 0.06,
  spawnRate: 90,
  lifetimeSeconds: 1.2,
  lifetimeJitter: 0.4,
  // Local −Z forward (R01 convention): jets leave along the emitter's facing.
  velocity: { x: 0, y: 0.15, z: -2.5 },
  velocityJitter: 0.5,
  drag: 1.8,
  acceleration: { x: 0, y: 0.35, z: 0 },
  wobbleAmplitude: 0.04,
  wobbleFrequency: 3,
  startSize: 0.08,
  endSize: 0.5,
  sizeJitter: 0.5,
  peakAlpha: 0.5,
  alphaFadeIn: 0.08,
  alphaFadeOut: 0.45,
  tint: [150, 150, 148],
  emissiveIntensity: 1,
  softDistance: 0.2,
  nearFadeDistance: 0.25,
  seed: 0x9e37,
}

const HAZE_PRESET: EmitterPresetFields = {
  enabled: true,
  shape: 'box',
  halfExtents: { x: 1, y: 0.5, z: 1 },
  spawnRate: 12,
  lifetimeSeconds: 4,
  lifetimeJitter: 0.45,
  velocity: { x: 0.05, y: 0.1, z: 0 },
  velocityJitter: 0.08,
  drag: 0.3,
  acceleration: { x: 0, y: 0.06, z: 0 },
  wobbleAmplitude: 0.25,
  wobbleFrequency: 0.5,
  startSize: 0.4,
  endSize: 1.2,
  sizeJitter: 0.5,
  peakAlpha: 0.22,
  alphaFadeIn: 0.25,
  alphaFadeOut: 0.4,
  tint: [255, 190, 120],
  emissiveIntensity: 1.6,
  softDistance: 0.8,
  nearFadeDistance: 1,
  seed: 0x4a2e,
}

/** Editable parameter sets; resolve merges them under authored fields. */
export const SEEDED_PARTICLE_PRESETS: Readonly<Record<SeededParticlePresetKind, EmitterPresetFields>> =
  Object.freeze({
    dust: DUST_PRESET,
    exhaust: EXHAUST_PRESET,
    haze: HAZE_PRESET,
  })

/** Custom (preset-free) emitter defaults. */
export const DEFAULT_SEEDED_PARTICLE_EMITTER: EmitterPresetFields = Object.freeze({
  enabled: true,
  shape: 'point',
  spawnRate: 10,
  lifetimeSeconds: 2,
  lifetimeJitter: 0.35,
  velocity: { x: 0, y: 0, z: 0 },
  velocityJitter: 0.1,
  drag: 0.5,
  acceleration: { x: 0, y: 0, z: 0 },
  wobbleAmplitude: 0,
  wobbleFrequency: 1,
  startSize: 0.05,
  endSize: 0.1,
  sizeJitter: 0.4,
  peakAlpha: 0.5,
  alphaFadeIn: 0.15,
  alphaFadeOut: 0.25,
  tint: [128, 128, 128] as readonly [number, number, number],
  emissiveIntensity: 1,
  softDistance: 0.25,
  nearFadeDistance: 0,
  seed: 1,
})

// ---------------------------------------------------------------------------
// Resolved plan
// ---------------------------------------------------------------------------

export interface SeededParticleDrop {
  readonly id: string
  readonly reason: string
}

export interface SeededParticleResolutionReport {
  readonly requestedCount: number
  readonly acceptedCount: number
  readonly dropped: SeededParticleDrop[]
  readonly warnings: string[]
  readonly diagnostics: string[]
}

/** One sanitized emitter; vectors kept as tuples (meters / m·s⁻¹). */
export interface ResolvedSeededParticleEmitter {
  readonly id: string
  /** Preset the defaults came from, or `'custom'`. */
  readonly preset: SeededParticlePresetKind | 'custom'
  readonly parentId: string | null
  readonly position: readonly [number, number, number]
  readonly quaternion: readonly [number, number, number, number]
  readonly shape: SeededParticleShape
  readonly radius: number
  readonly halfExtents: readonly [number, number, number]
  readonly spawnRate: number
  readonly lifetimeSeconds: number
  readonly lifetimeJitter: number
  /** Longest possible per-particle lifetime (jitter upper bound). */
  readonly maxLifetimeSeconds: number
  readonly velocity: readonly [number, number, number]
  readonly velocityJitter: number
  readonly drag: number
  readonly acceleration: readonly [number, number, number]
  readonly wobbleAmplitude: number
  readonly wobbleFrequency: number
  readonly startSize: number
  readonly endSize: number
  readonly sizeJitter: number
  readonly peakAlpha: number
  readonly alphaFadeIn: number
  readonly alphaFadeOut: number
  /** Tint converted to linear working space, each channel [0, 1]. */
  readonly tintLinear: OrderedFogRgb
  readonly emissiveIntensity: number
  readonly softDistance: number
  readonly nearFadeDistance: number
  readonly seed: number
  readonly salt: number
  readonly startTimeSeconds: number
  /** Analytic upper bound on simultaneously-live particles. */
  readonly analyticMaxLive: number
  /** Live budget allocated to this emitter in authored order. */
  readonly liveAllowance: number
  /** `analyticMaxLive − liveAllowance` (refused allocation), ≥ 0. */
  readonly truncatedAnalyticCount: number
}

export interface ResolvedSeededParticlePlan {
  readonly emitters: readonly ResolvedSeededParticleEmitter[]
  readonly maxLiveParticles: number
  readonly levels: number
  readonly orderedStrength: number
  readonly report: SeededParticleResolutionReport
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

type Vec3Tuple = [number, number, number]
type QuatTuple = [number, number, number, number]

function clampRange(value: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback
}

function positiveClamped(value: number | undefined, min: number, max: number, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.min(max, Math.max(min, value))
    : fallback
}

function clampLevels(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(SEEDED_PARTICLE_LEVELS_MAX, Math.max(SEEDED_PARTICLE_LEVELS_MIN, Math.round(value)))
}

function clampTintByte(value: number, fallback: number): number {
  return Number.isFinite(value) ? Math.min(255, Math.max(0, value)) : fallback
}

function srgbByteToLinear(byte: number): number {
  return srgbChannelToLinear(byte / 255)
}

function vec3FromRecord(value: SeededParticlesVec3 | undefined): Vec3Tuple | null {
  if (value === undefined) return null
  const t: Vec3Tuple = [value.x, value.y, value.z]
  return t.every((c) => Number.isFinite(c)) ? t : null
}

function clampVec3(t: Vec3Tuple, componentMax: number): Vec3Tuple {
  return [
    Math.min(componentMax, Math.max(-componentMax, t[0])),
    Math.min(componentMax, Math.max(-componentMax, t[1])),
    Math.min(componentMax, Math.max(-componentMax, t[2])),
  ]
}

function normalizeQuat(q: QuatTuple, fallback: QuatTuple): QuatTuple {
  const len = Math.hypot(q[0], q[1], q[2], q[3])
  if (!Number.isFinite(len) || len <= 1e-12) return [...fallback] as QuatTuple
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len]
}

/** Rotate a vector by a unit quaternion tuple (defensively re-normalised). */
function rotateByQuatTuple(
  q: readonly [number, number, number, number],
  v: readonly [number, number, number],
): Vec3Tuple {
  const len = Math.hypot(q[0], q[1], q[2], q[3])
  if (!Number.isFinite(len) || len <= 1e-12) return [...v] as Vec3Tuple
  const x = q[0] / len
  const y = q[1] / len
  const z = q[2] / len
  const w = q[3] / len
  const cx = y * v[2] - z * v[1] + w * v[0]
  const cy = z * v[0] - x * v[2] + w * v[1]
  const cz = x * v[1] - y * v[0] + w * v[2]
  return [
    v[0] + 2 * (y * cz - z * cy),
    v[1] + 2 * (z * cx - x * cz),
    v[2] + 2 * (x * cy - y * cx),
  ]
}

/** Quaternion product `a ∘ b` (apply `b` first, then `a`), XYZW. */
function quatMultiply(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): QuatTuple {
  return normalizeQuat(
    [
      a[3]! * b[0]! + a[0]! * b[3]! + a[1]! * b[2]! - a[2]! * b[1]!,
      a[3]! * b[1]! - a[0]! * b[2]! + a[1]! * b[3]! + a[2]! * b[0]!,
      a[3]! * b[2]! + a[0]! * b[1]! - a[1]! * b[0]! + a[2]! * b[3]!,
      a[3]! * b[3]! - a[0]! * b[0]! - a[1]! * b[1]! - a[2]! * b[2]!,
    ],
    [0, 0, 0, 1],
  )
}

function smoothstep01(value: number): number {
  const t = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
  return t * t * (3 - 2 * t)
}

// ---------------------------------------------------------------------------
// Deterministic per-particle randomness (integer hash; no sequential stream)
// ---------------------------------------------------------------------------

/** FNV-1a uint32 salt for one emitter id (stable-id derived). */
export function seededEmitterSalt(emitterId: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < emitterId.length; i++) {
    hash = Math.imul(hash ^ emitterId.charCodeAt(i), 0x01000193)
  }
  return hash >>> 0
}

/**
 * Pure uint32 draw for `(seed, salt, birthIndex, drawIndex)`: a
 * mulberry-family finalizer over an integer mix of the four inputs.
 * Independent of evaluation order and of how many other particles
 * were evaluated before — the property that makes reverse scrub and
 * direct seek bit-identical.
 */
export function seededParticleUint32(
  seed: number,
  salt: number,
  birthIndex: number,
  drawIndex: number,
): number {
  let h =
    (seed >>> 0) ^
    Math.imul(salt >>> 0, 0x9e3779b1) ^
    Math.imul(((birthIndex >>> 0) + 1) >>> 0, 0x85ebca6b) ^
    Math.imul(((drawIndex >>> 0) + 1) >>> 0, 0xc2b2ae35)
  h = (h ^ (h >>> 16)) >>> 0
  h = Math.imul(h, 0x7feb352d)
  h ^= h >>> 15
  h = Math.imul(h, 0x846ca68b)
  h ^= h >>> 16
  return h >>> 0
}

/** Hash draw mapped to [0, 1). */
export function seededParticleUnit(seed: number, salt: number, birthIndex: number, drawIndex: number): number {
  return seededParticleUint32(seed, salt, birthIndex, drawIndex) / 4294967296
}

/** Stable string id of one particle: `"${emitterId}:${birthIndex}"`. */
export function seededParticleId(emitterId: string, birthIndex: number): string {
  return `${emitterId}:${birthIndex}`
}

/**
 * Integer identity key of one particle (uint32 hash of
 * seed + emitter salt + birth index). Time-free by construction, so
 * retimes keep keys; uniqueness within an emitter is carried by
 * `birthIndex` itself (the key is a compact remap-safe handle).
 */
export function seededParticleKey(seed: number, salt: number, birthIndex: number): number {
  return seededParticleUint32(seed, salt, birthIndex, 0xffffffff)
}

/** Unit direction on the sphere from two [0,1) draws (z = 2u−1). */
function unitSphereDirection(u1: number, u2: number): Vec3Tuple {
  const z = 2 * u1 - 1
  const phi = 2 * Math.PI * u2
  const r = Math.sqrt(Math.max(0, 1 - z * z))
  return [r * Math.cos(phi), r * Math.sin(phi), z]
}

// ---------------------------------------------------------------------------
// Resolution: authored config -> bounded plan (named refusal beyond budget)
// ---------------------------------------------------------------------------

export interface ResolveSeededParticlePlanResult {
  readonly plan: ResolvedSeededParticlePlan | null
  readonly report: SeededParticleResolutionReport
}

/** Analytic upper bound on simultaneously-live particles of one emitter. */
export function seededParticleAnalyticMaxLive(
  spawnRate: number,
  maxLifetimeSeconds: number,
): number {
  if (!(spawnRate > 0) || !(maxLifetimeSeconds > 0)) return 0
  return Math.ceil(spawnRate * maxLifetimeSeconds) + 1
}

/**
 * Resolve an authored config into a bounded plan, or `plan: null` when
 * particles are absent/disabled or no emitter is accepted (legacy
 * path). The live budget (`maxLiveParticles`, hard-capped at 1024) is
 * allocated in authored order; an emitter whose analytic maximum does
 * not fit is truncated with a warning and the
 * {@link SEEDED_PARTICLE_BUDGET_EXCEEDED} diagnostic — allocation
 * refusal is always named, never silent. Rate-0 / lifetime-0 emitters
 * are accepted with allowance 0 (cutoff), not dropped. Pure: inputs
 * are never mutated.
 */
export function resolveSeededParticlePlan(
  config: SeededParticlesConfig | null | undefined,
): ResolveSeededParticlePlanResult {
  const warnings: string[] = []
  const diagnostics: string[] = []
  const dropped: SeededParticleDrop[] = []
  const requested = config?.emitters ?? []
  const finish = (plan: ResolvedSeededParticlePlan | null, acceptedCount: number): ResolveSeededParticlePlanResult => {
    const report: SeededParticleResolutionReport = {
      requestedCount: requested.length,
      acceptedCount,
      dropped,
      warnings,
      diagnostics,
    }
    return { plan: plan === null ? null : { ...plan, report }, report }
  }
  if (config === null || config === undefined || config.enabled === false) {
    if (config?.enabled === false) diagnostics.push('seeded-particles-disabled')
    return finish(null, 0)
  }

  const maxLiveParticles =
    config.maxLiveParticles !== undefined && Number.isFinite(config.maxLiveParticles)
      ? Math.min(MAX_LIVE_SEEDED_PARTICLES, Math.max(0, Math.round(config.maxLiveParticles)))
      : MAX_LIVE_SEEDED_PARTICLES

  interface Pending extends Omit<ResolvedSeededParticleEmitter, 'analyticMaxLive' | 'liveAllowance' | 'truncatedAnalyticCount'> {}
  const pending: Pending[] = []
  const seenIds = new Set<string>()
  for (const record of requested) {
    const rawId = (record as { readonly id?: unknown }).id
    const id = typeof rawId === 'string' ? rawId : ''
    const drop = (reason: string): void => {
      dropped.push({ id: id.trim().length > 0 ? id : '(missing)', reason })
    }
    if (id.trim().length === 0) {
      drop('emitter id must be a non-empty string')
      continue
    }
    if (seenIds.has(id)) {
      drop(`duplicate emitter id "${id}"`)
      continue
    }
    seenIds.add(id)
    if (record.enabled === false) {
      drop('emitter disabled')
      continue
    }
    const presetName =
      record.preset !== undefined &&
      (record.preset === 'dust' || record.preset === 'exhaust' || record.preset === 'haze')
        ? record.preset
        : record.preset === undefined
          ? 'custom'
          : null
    if (presetName === null) {
      drop(`unknown preset "${String(record.preset)}"`)
      continue
    }
    const base: EmitterPresetFields =
      presetName === 'custom' ? DEFAULT_SEEDED_PARTICLE_EMITTER : SEEDED_PARTICLE_PRESETS[presetName]
    const shape = record.shape ?? base.shape ?? 'point'
    if (shape !== 'point' && shape !== 'sphere' && shape !== 'box') {
      drop(`unknown spawn shape "${String(shape)}"`)
      continue
    }
    if (record.parentId !== undefined && record.parentId !== null && typeof record.parentId !== 'string') {
      drop('emitter parentId must be a string or null')
      continue
    }
    if (record.parentId === '') {
      drop('emitter parentId must be a non-empty string or null')
      continue
    }
    const positionTuple = vec3FromRecord(record.position) ?? ([0, 0, 0] as Vec3Tuple)
    if (record.position !== undefined && vec3FromRecord(record.position) === null) {
      drop('emitter position must be finite')
      continue
    }
    const velocityTuple = vec3FromRecord(record.velocity) ?? vec3FromRecord(base.velocity) ?? ([0, 0, 0] as Vec3Tuple)
    if (record.velocity !== undefined && vec3FromRecord(record.velocity) === null) {
      drop('emitter velocity must be finite')
      continue
    }
    const accelTuple =
      vec3FromRecord(record.acceleration) ?? vec3FromRecord(base.acceleration) ?? ([0, 0, 0] as Vec3Tuple)
    if (record.acceleration !== undefined && vec3FromRecord(record.acceleration) === null) {
      drop('emitter acceleration must be finite')
      continue
    }
    let halfExtents: Vec3Tuple = [0.5, 0.5, 0.5]
    if (shape === 'box') {
      const half = vec3FromRecord(record.halfExtents) ?? vec3FromRecord(base.halfExtents)
      if (half === null || !(half[0]! > 0) || !(half[1]! > 0) || !(half[2]! > 0)) {
        drop('box halfExtents must be finite and > 0 on every axis')
        continue
      }
      halfExtents = half
    }
    let quaternion: QuatTuple = [0, 0, 0, 1]
    if (record.rotation !== undefined) {
      const q: QuatTuple = [record.rotation.x, record.rotation.y, record.rotation.z, record.rotation.w]
      const len = Math.hypot(...q)
      if (Number.isFinite(len) && len > 1e-12) {
        quaternion = [q[0]! / len, q[1]! / len, q[2]! / len, q[3]! / len]
      } else {
        warnings.push(`emitter "${id}": invalid rotation, identity used`)
      }
    }
    const lifetimeJitter = clampRange(
      record.lifetimeJitter ?? base.lifetimeJitter ?? 0.35,
      0,
      0.9,
      0.35,
    )
    const lifetimeSeconds = clampRange(
      record.lifetimeSeconds ?? base.lifetimeSeconds ?? 2,
      0,
      SEEDED_PARTICLE_LIFETIME_MAX,
      2,
    )
    const tint = record.tint ?? base.tint ?? ([128, 128, 128] as const)
    pending.push({
      id,
      preset: presetName,
      parentId: record.parentId ?? null,
      position: positionTuple,
      quaternion,
      shape,
      radius:
        shape === 'sphere'
          ? positiveClamped(record.radius ?? base.radius, 1e-6, SEEDED_PARTICLE_SHAPE_RADIUS_MAX, 0.5)
          : 0,
      halfExtents,
      spawnRate: clampRange(record.spawnRate ?? base.spawnRate ?? 10, 0, SEEDED_PARTICLE_SPAWN_RATE_MAX, 10),
      lifetimeSeconds,
      lifetimeJitter,
      maxLifetimeSeconds: lifetimeSeconds * (1 + lifetimeJitter),
      velocity: clampVec3(velocityTuple, SEEDED_PARTICLE_VELOCITY_COMPONENT_MAX),
      velocityJitter: clampRange(
        record.velocityJitter ?? base.velocityJitter ?? 0.1,
        0,
        100,
        0.1,
      ),
      drag: clampRange(record.drag ?? base.drag ?? 0.5, 0, SEEDED_PARTICLE_DRAG_MAX, 0.5),
      acceleration: clampVec3(accelTuple, SEEDED_PARTICLE_ACCELERATION_COMPONENT_MAX),
      wobbleAmplitude: clampRange(
        record.wobbleAmplitude ?? base.wobbleAmplitude ?? 0,
        0,
        SEEDED_PARTICLE_WOBBLE_AMPLITUDE_MAX,
        0,
      ),
      wobbleFrequency: clampRange(
        record.wobbleFrequency ?? base.wobbleFrequency ?? 1,
        0,
        SEEDED_PARTICLE_WOBBLE_FREQUENCY_MAX,
        1,
      ),
      startSize: positiveClamped(record.startSize ?? base.startSize, SEEDED_PARTICLE_SIZE_MIN, SEEDED_PARTICLE_SIZE_MAX, 0.05),
      endSize: positiveClamped(record.endSize ?? base.endSize, SEEDED_PARTICLE_SIZE_MIN, SEEDED_PARTICLE_SIZE_MAX, 0.1),
      sizeJitter: clampRange(record.sizeJitter ?? base.sizeJitter ?? 0.4, 0, 1, 0.4),
      peakAlpha: clampRange(record.peakAlpha ?? base.peakAlpha ?? 0.5, 0, 1, 0.5),
      alphaFadeIn: clampRange(record.alphaFadeIn ?? base.alphaFadeIn ?? 0.15, 0, 0.9, 0.15),
      alphaFadeOut: clampRange(record.alphaFadeOut ?? base.alphaFadeOut ?? 0.25, 0, 0.9, 0.25),
      tintLinear: [
        srgbByteToLinear(clampTintByte(tint[0] ?? 128, 128)),
        srgbByteToLinear(clampTintByte(tint[1] ?? 128, 128)),
        srgbByteToLinear(clampTintByte(tint[2] ?? 128, 128)),
      ],
      emissiveIntensity: clampRange(
        record.emissiveIntensity ?? base.emissiveIntensity ?? 1,
        0,
        SEEDED_PARTICLE_EMISSIVE_MAX,
        1,
      ),
      softDistance: clampRange(
        record.softDistance ?? base.softDistance ?? 0.25,
        0,
        SEEDED_PARTICLE_SOFT_DISTANCE_MAX,
        0.25,
      ),
      nearFadeDistance: clampRange(
        record.nearFadeDistance ?? base.nearFadeDistance ?? 0,
        0,
        SEEDED_PARTICLE_NEAR_FADE_MAX,
        0,
      ),
      seed:
        record.seed !== undefined && Number.isFinite(record.seed)
          ? record.seed >>> 0
          : (base.seed ?? 1) >>> 0,
      salt: seededEmitterSalt(id),
      startTimeSeconds: clampRange(
        record.startTimeSeconds ?? 0,
        -1e6,
        1e6,
        0,
      ),
    })
  }

  let remaining = maxLiveParticles
  const emitters: ResolvedSeededParticleEmitter[] = pending.map((p) => {
    const analyticMaxLive = seededParticleAnalyticMaxLive(p.spawnRate, p.maxLifetimeSeconds)
    const liveAllowance = Math.min(remaining, analyticMaxLive)
    remaining -= liveAllowance
    const truncatedAnalyticCount = analyticMaxLive - liveAllowance
    if (truncatedAnalyticCount > 0) {
      warnings.push(
        `emitter "${p.id}": analytic live maximum ${analyticMaxLive} exceeds the remaining particle budget (${liveAllowance} of ${maxLiveParticles} live particles allocated); excess allocation refused`,
      )
      if (!diagnostics.includes(SEEDED_PARTICLE_BUDGET_EXCEEDED)) {
        diagnostics.push(SEEDED_PARTICLE_BUDGET_EXCEEDED)
      }
    }
    return { ...p, analyticMaxLive, liveAllowance, truncatedAnalyticCount }
  })

  if (emitters.length === 0) return finish(null, 0)
  const plan: ResolvedSeededParticlePlan = {
    emitters,
    maxLiveParticles,
    levels: clampLevels(config.levels ?? SEEDED_PARTICLE_LEVELS_DEFAULT, SEEDED_PARTICLE_LEVELS_DEFAULT),
    orderedStrength: clampRange(
      config.orderedStrength ?? SEEDED_PARTICLE_ORDERED_STRENGTH_DEFAULT,
      0,
      1,
      SEEDED_PARTICLE_ORDERED_STRENGTH_DEFAULT,
    ),
    report: undefined as unknown as SeededParticleResolutionReport,
  }
  return finish(plan, emitters.length)
}

/** Bounded inspection summary of a resolved plan (null when inactive). */
export function seededParticlesSummary(
  plan: ResolvedSeededParticlePlan | null,
): Readonly<Record<string, unknown>> | null {
  if (plan === null) return null
  return {
    active: true,
    emitterCount: plan.emitters.length,
    maxLiveParticles: plan.maxLiveParticles,
    hardCap: MAX_LIVE_SEEDED_PARTICLES,
    analyticMaxLiveTotal: plan.emitters.reduce((sum, e) => sum + e.analyticMaxLive, 0),
    levels: plan.levels,
    orderedStrength: plan.orderedStrength,
    emitters: plan.emitters.map((e) => ({
      id: e.id,
      preset: e.preset,
      parentId: e.parentId,
      shape: e.shape,
      spawnRate: e.spawnRate,
      lifetimeSeconds: e.lifetimeSeconds,
      maxLifetimeSeconds: e.maxLifetimeSeconds,
      drag: e.drag,
      analyticMaxLive: e.analyticMaxLive,
      liveAllowance: e.liveAllowance,
      truncatedAnalyticCount: e.truncatedAnalyticCount,
      seed: e.seed,
      startTimeSeconds: e.startTimeSeconds,
    })),
    report: {
      requestedCount: plan.report.requestedCount,
      acceptedCount: plan.report.acceptedCount,
      droppedCount: plan.report.dropped.length,
      warnings: [...plan.report.warnings],
      diagnostics: [...plan.report.diagnostics],
    },
  }
}

/** Deep-copy one authored emitter record (present fields only). */
export function cloneSeededParticleEmitterRecord(
  record: SeededParticleEmitterRecord,
): SeededParticleEmitterRecord {
  return {
    id: record.id,
    ...(record.preset === undefined ? {} : { preset: record.preset }),
    ...(record.enabled === undefined ? {} : { enabled: record.enabled }),
    ...(record.parentId === undefined ? {} : { parentId: record.parentId }),
    ...(record.position === undefined ? {} : { position: { ...record.position } }),
    ...(record.rotation === undefined ? {} : { rotation: { ...record.rotation } }),
    ...(record.shape === undefined ? {} : { shape: record.shape }),
    ...(record.radius === undefined ? {} : { radius: record.radius }),
    ...(record.halfExtents === undefined ? {} : { halfExtents: { ...record.halfExtents } }),
    ...(record.spawnRate === undefined ? {} : { spawnRate: record.spawnRate }),
    ...(record.lifetimeSeconds === undefined ? {} : { lifetimeSeconds: record.lifetimeSeconds }),
    ...(record.lifetimeJitter === undefined ? {} : { lifetimeJitter: record.lifetimeJitter }),
    ...(record.velocity === undefined ? {} : { velocity: { ...record.velocity } }),
    ...(record.velocityJitter === undefined ? {} : { velocityJitter: record.velocityJitter }),
    ...(record.drag === undefined ? {} : { drag: record.drag }),
    ...(record.acceleration === undefined ? {} : { acceleration: { ...record.acceleration } }),
    ...(record.wobbleAmplitude === undefined ? {} : { wobbleAmplitude: record.wobbleAmplitude }),
    ...(record.wobbleFrequency === undefined ? {} : { wobbleFrequency: record.wobbleFrequency }),
    ...(record.startSize === undefined ? {} : { startSize: record.startSize }),
    ...(record.endSize === undefined ? {} : { endSize: record.endSize }),
    ...(record.sizeJitter === undefined ? {} : { sizeJitter: record.sizeJitter }),
    ...(record.peakAlpha === undefined ? {} : { peakAlpha: record.peakAlpha }),
    ...(record.alphaFadeIn === undefined ? {} : { alphaFadeIn: record.alphaFadeIn }),
    ...(record.alphaFadeOut === undefined ? {} : { alphaFadeOut: record.alphaFadeOut }),
    ...(record.tint === undefined ? {} : { tint: [...record.tint] as [number, number, number] }),
    ...(record.emissiveIntensity === undefined ? {} : { emissiveIntensity: record.emissiveIntensity }),
    ...(record.softDistance === undefined ? {} : { softDistance: record.softDistance }),
    ...(record.nearFadeDistance === undefined ? {} : { nearFadeDistance: record.nearFadeDistance }),
    ...(record.seed === undefined ? {} : { seed: record.seed }),
    ...(record.startTimeSeconds === undefined ? {} : { startTimeSeconds: record.startTimeSeconds }),
  }
}

/** Deep-copy a whole config (emitters cloned; caller arrays never aliased). */
export function cloneSeededParticlesConfig(config: SeededParticlesConfig): SeededParticlesConfig {
  return {
    ...(config.enabled === undefined ? {} : { enabled: config.enabled }),
    ...(config.emitters === undefined ? {} : { emitters: config.emitters.map(cloneSeededParticleEmitterRecord) }),
    ...(config.maxLiveParticles === undefined ? {} : { maxLiveParticles: config.maxLiveParticles }),
    ...(config.levels === undefined ? {} : { levels: config.levels }),
    ...(config.orderedStrength === undefined ? {} : { orderedStrength: config.orderedStrength }),
  }
}

// ---------------------------------------------------------------------------
// Analytic curves (pure; mirrors of the fragment shader helpers below)
// ---------------------------------------------------------------------------

/**
 * Alpha envelope over normalized age: smoothstep fade-in over the
 * first `fadeIn` fraction, full plateau, smoothstep fade-out over the
 * last `fadeOut` fraction. Exactly 0 at age 0 when fadeIn > 0, exactly
 * 1 on the plateau, exactly 0 at age 1 when fadeOut > 0.
 */
export function seededParticleAlphaCurve(ageNorm: number, fadeIn: number, alphaFadeOut: number): number {
  const a = Number.isFinite(ageNorm) ? Math.min(1, Math.max(0, ageNorm)) : 0
  const fi = Number.isFinite(fadeIn) ? Math.min(0.9, Math.max(0, fadeIn)) : 0
  const fo = Number.isFinite(alphaFadeOut) ? Math.min(0.9, Math.max(0, alphaFadeOut)) : 0
  const inFactor = fi <= 0 ? 1 : smoothstep01(a / fi)
  const outFactor = fo <= 0 ? 1 : 1 - smoothstep01((a - (1 - fo)) / fo)
  return Math.min(1, Math.max(0, inFactor * outFactor))
}

/** Sprite diameter at normalized age: smoothstep growth start→end, times the per-particle jitter factor (>0). */
export function seededParticleSizeAt(
  startSize: number,
  endSize: number,
  ageNorm: number,
  jitterFactor: number,
): number {
  const start = positiveClamped(startSize, SEEDED_PARTICLE_SIZE_MIN, SEEDED_PARTICLE_SIZE_MAX, 0.05)
  const end = positiveClamped(endSize, SEEDED_PARTICLE_SIZE_MIN, SEEDED_PARTICLE_SIZE_MAX, start)
  const a = Number.isFinite(ageNorm) ? Math.min(1, Math.max(0, ageNorm)) : 0
  const factor = Number.isFinite(jitterFactor) && jitterFactor > 0 ? jitterFactor : 1
  return (start + (end - start) * smoothstep01(a)) * factor
}

/**
 * Closed-form displacement under exponential drag + constant
 * acceleration: `p(age) = v0·k + a·(age − k)/d` with
 * `k = (1 − e^(−d·age))/d`; the `d → 0` limit is `v0·age + ½·a·age²`.
 */
export function seededParticleDisplacement(
  velocity0: readonly [number, number, number],
  acceleration: readonly [number, number, number],
  drag: number,
  ageSeconds: number,
): readonly [number, number, number] {
  const age = Number.isFinite(ageSeconds) && ageSeconds > 0 ? ageSeconds : 0
  if (!(age > 0)) return [0, 0, 0]
  const d = Number.isFinite(drag) && drag > 0 ? drag : 0
  const finite = (v: number): number => (Number.isFinite(v) ? v : 0)
  if (d > 1e-9) {
    const k = -Math.expm1(-d * age) / d
    const accelK = (age - k) / d
    return [
      finite(velocity0[0]) * k + finite(acceleration[0]) * accelK,
      finite(velocity0[1]) * k + finite(acceleration[1]) * accelK,
      finite(velocity0[2]) * k + finite(acceleration[2]) * accelK,
    ]
  }
  return [
    finite(velocity0[0]) * age + 0.5 * finite(acceleration[0]) * age * age,
    finite(velocity0[1]) * age + 0.5 * finite(acceleration[1]) * age * age,
    finite(velocity0[2]) * age + 0.5 * finite(acceleration[2]) * age * age,
  ]
}

/** Instantaneous velocity at `age` under the same drag+acceleration model. */
export function seededParticleVelocityAt(
  velocity0: readonly [number, number, number],
  acceleration: readonly [number, number, number],
  drag: number,
  ageSeconds: number,
): readonly [number, number, number] {
  const age = Number.isFinite(ageSeconds) && ageSeconds > 0 ? ageSeconds : 0
  const d = Number.isFinite(drag) && drag > 0 ? drag : 0
  const finite = (v: number): number => (Number.isFinite(v) ? v : 0)
  if (d > 1e-9) {
    const e = Math.exp(-d * age)
    const aK = (1 - e) / d
    return [
      finite(velocity0[0]) * e + finite(acceleration[0]) * aK,
      finite(velocity0[1]) * e + finite(acceleration[1]) * aK,
      finite(velocity0[2]) * e + finite(acceleration[2]) * aK,
    ]
  }
  return [
    finite(velocity0[0]) + finite(acceleration[0]) * age,
    finite(velocity0[1]) + finite(acceleration[1]) * age,
    finite(velocity0[2]) + finite(acceleration[2]) * age,
  ]
}

/**
 * Soft-intersection (depth) fade for one particle, from the scene
 * depth along the ray through its centre. Monotonic non-decreasing
 * in `sceneDepth`; exactly 0 when the surface is at or in front of
 * the particle plane; 1 once the surface is `softDistance` behind it
 * (or immediately behind it when `softDistance` is 0 / hard). Empty
 * depth (null) fades nothing. Applied **uniformly per particle**, so
 * no halo band can form along a silhouette edge (see module doc).
 */
export function seededParticleSoftFade(input: {
  readonly sceneDepth: number | null
  readonly particleDistance: number
  readonly softDistance: number
}): number {
  // Empty-depth sentinel (R10 wiring): null, non-finite, or < 0 (the
  // GLSL -1 sentinel) mean "no opaque surface along the centre ray".
  // Depth exactly 0 is a real surface at the camera plane (fade 0).
  if (
    input.sceneDepth === null ||
    !Number.isFinite(input.sceneDepth) ||
    input.sceneDepth < 0
  )
    return 1
  if (!Number.isFinite(input.particleDistance)) return 0
  const soft = Number.isFinite(input.softDistance) ? Math.max(0, input.softDistance) : 0
  if (!(soft > 0)) return input.sceneDepth > input.particleDistance ? 1 : 0
  const value = (input.sceneDepth - input.particleDistance) / soft
  return Math.min(1, Math.max(0, value))
}

/**
 * Centre/min-footprint depth reduction (R10 wiring): the host samples
 * opaque depth at the particle centre plus footprint tiles and passes
 * the **minimum** positive depth here (thin ribs occluding part of a
 * sprite must fade the whole particle, never leave a halo band). Null
 * entries are empty tiles; all-empty reduces to null (fade 1).
 */
export function seededParticleMinFootprintDepth(
  depths: readonly (number | null)[],
): number | null {
  let best: number | null = null
  for (const depth of depths) {
    if (depth === null || !Number.isFinite(depth) || depth <= 0) continue
    if (best === null || depth < best) best = depth
  }
  return best
}

/** Camera near fade: smoothstep ramp 0 at the camera → 1 at `nearFadeDistance` (1 when disabled). */
export function seededParticleNearFade(cameraDistance: number, nearFadeDistance: number): number {
  if (!(nearFadeDistance > 0) || !Number.isFinite(nearFadeDistance)) return 1
  if (!Number.isFinite(cameraDistance)) return 0
  return smoothstep01(cameraDistance / nearFadeDistance)
}

/**
 * Ordered-coverage alpha via the shared R06 helper. `levels` and
 * `orderedStrength` come from the R06 record when supplied via the
 * evaluation input, else from the plan.
 */
export function seededParticleOrderedAlpha(
  continuousAlpha: number,
  levels: number,
  threshold: number,
  orderedStrength: number,
): number {
  const a = Number.isFinite(continuousAlpha) ? Math.min(1, Math.max(0, continuousAlpha)) : 0
  return orderedFogMixedCoverage(a, levels, threshold, orderedStrength)
}

/** Euclidean distance from a camera position to a world point (meters). */
export function seededParticleCameraDistance(
  worldPosition: readonly [number, number, number],
  cameraPosition: SeededParticlesVec3,
): number {
  const dx = worldPosition[0] - cameraPosition.x
  const dy = worldPosition[1] - cameraPosition.y
  const dz = worldPosition[2] - cameraPosition.z
  return Math.hypot(dx, dy, dz)
}

/**
 * World point relative to a camera position. The pool's world
 * positions never depend on the camera (parallax lives here and in
 * the caller's projection): moving the camera changes this vector
 * while the evaluated pool stays identical.
 */
export function seededParticlePositionRelativeToCamera(
  worldPosition: readonly [number, number, number],
  cameraPosition: SeededParticlesVec3,
): readonly [number, number, number] {
  return [
    worldPosition[0] - cameraPosition.x,
    worldPosition[1] - cameraPosition.y,
    worldPosition[2] - cameraPosition.z,
  ]
}

// ---------------------------------------------------------------------------
// Pool evaluation (deterministic from absolute timeline time)
// ---------------------------------------------------------------------------

/** World pose of an emitter's parent at one instant (uniform scale only). */
export interface SeededEmitterPose {
  readonly position: SeededParticlesVec3
  /** Parent orientation quaternion XYZW; absent = identity. */
  readonly quaternion?: SeededParticlesQuat
  /** Uniform scale; absent = 1. Non-positive/non-finite reads as 1. */
  readonly scale?: number
}

export interface SeededParticleBaseInfo {
  readonly emitterId: string
  readonly birthIndex: number
  readonly particleId: string
  readonly particleKey: number
  readonly worldPosition: readonly [number, number, number]
  readonly sizeMeters: number
}

export interface EvaluatedSeededParticle {
  readonly particleId: string
  readonly particleKey: number
  readonly emitterId: string
  readonly preset: SeededParticlePresetKind | 'custom'
  /** Integer birth index k (remap-safe; time-free identity). */
  readonly birthIndex: number
  readonly birthTimeSeconds: number
  readonly ageSeconds: number
  readonly lifetimeSeconds: number
  readonly ageNorm: number
  readonly worldPosition: readonly [number, number, number]
  readonly velocity: readonly [number, number, number]
  readonly sizeMeters: number
  /** Alpha before ordered quantization (curve × near × soft fades). */
  readonly alphaContinuous: number
  /** Alpha after R06 ordered coverage (equals continuous without a threshold source). */
  readonly alphaOrdered: number
  readonly depthFade: number
  readonly nearFade: number
  /** Linear sprite colour: tintLinear × emissiveIntensity. */
  readonly colorLinear: readonly [number, number, number]
  readonly emissiveIntensity: number
}

export interface SeededParticlePoolResult {
  readonly timeSeconds: number
  readonly particles: readonly EvaluatedSeededParticle[]
  readonly liveCount: number
  /** Births in the scanned windows that were live but refused by a cap. */
  readonly truncatedCount: number
  readonly budgetExceeded: boolean
  readonly diagnostics: readonly string[]
  /** Live count accepted by the analytic scan before caps (per window). */
  readonly analyticLiveCount: number
}

/**
 * Birth-index window `[first, last]` (inclusive) that can be alive at
 * `timeSeconds`, or null when the emitter cannot have spawned yet.
 * Bounded by `rate · maxLifetime` — independent of absolute time.
 */
export function seededParticleBirthIndexRange(
  emitter: ResolvedSeededParticleEmitter,
  timeSeconds: number,
): { readonly first: number; readonly last: number } | null {
  if (!(emitter.spawnRate > 0) || !(emitter.maxLifetimeSeconds > 0)) return null
  if (!Number.isFinite(timeSeconds)) return null
  const rate = emitter.spawnRate
  const last = Math.floor((timeSeconds - emitter.startTimeSeconds) * rate)
  if (last < 0) return null
  const first = Math.max(0, Math.ceil((timeSeconds - emitter.maxLifetimeSeconds - emitter.startTimeSeconds) * rate))
  return { first, last: Math.max(first, last) }
}

/**
 * Evaluate the live particle pool at absolute timeline time `t`.
 * Pure given pure callbacks: the same plan, pose provider, depth
 * function, threshold source and `t` always produce a deep-equal
 * pool, in authored-emitter then birth-index order, capped at the
 * plan budget and the global 1024 hard cap. Depth/near fades apply
 * only when `cameraPosition` is supplied; ordered quantization only
 * when `orderedThresholdAt` is supplied (levels/strength from
 * `orderedFog` when given, else the plan).
 */
export function evaluateSeededParticlePool(input: {
  readonly plan: ResolvedSeededParticlePlan | null
  readonly timeSeconds: number
  readonly getEmitterPoseAt?: (
    emitter: ResolvedSeededParticleEmitter,
    atTimeSeconds: number,
  ) => SeededEmitterPose | null | undefined
  readonly cameraPosition?: SeededParticlesVec3
  readonly sceneDepthAtCentre?: (particle: SeededParticleBaseInfo) => number | null
  readonly orderedThresholdAt?: (particle: SeededParticleBaseInfo) => number
  readonly orderedFog?: ResolvedOrderedFog | null
}): SeededParticlePoolResult {
  const time = Number.isFinite(input.timeSeconds) ? input.timeSeconds : 0
  const diagnostics: string[] = []
  const addDiagnostic = (code: string): void => {
    if (!diagnostics.includes(code)) diagnostics.push(code)
  }
  const empty: SeededParticlePoolResult = {
    timeSeconds: time,
    particles: [],
    liveCount: 0,
    truncatedCount: 0,
    budgetExceeded: false,
    diagnostics,
    analyticLiveCount: 0,
  }
  const plan = input.plan
  if (plan === null) return empty
  for (const emitter of plan.emitters) {
    if (emitter.truncatedAnalyticCount > 0) addDiagnostic(SEEDED_PARTICLE_BUDGET_EXCEEDED)
  }
  // Hand-built plan clamps (R10 wiring minor): a caller may hand-build a
  // `ResolvedSeededParticlePlan` bypassing `resolveSeededParticlePlan`.
  // Levels clamp to integer [2, 32] and strength to [0, 1] here exactly
  // as at resolve time, so CPU/GLSL ordered levels can never diverge
  // (non-finite reads as the plan defaults 4 / 0.9).
  const levels = clampLevels(
    input.orderedFog ? input.orderedFog.levels : plan.levels,
    SEEDED_PARTICLE_LEVELS_DEFAULT,
  )
  const orderedStrength = clampRange(
    input.orderedFog ? input.orderedFog.orderedStrength : plan.orderedStrength,
    0,
    1,
    SEEDED_PARTICLE_ORDERED_STRENGTH_DEFAULT,
  )
  const hardCap = Math.min(
    MAX_LIVE_SEEDED_PARTICLES,
    Number.isFinite(plan.maxLiveParticles) ? Math.max(0, Math.round(plan.maxLiveParticles)) : MAX_LIVE_SEEDED_PARTICLES,
  )
  const camera = input.cameraPosition
  const particles: EvaluatedSeededParticle[] = []
  let truncatedCount = 0
  let analyticLiveCount = 0

  for (const emitter of plan.emitters) {
    const range = seededParticleBirthIndexRange(emitter, time)
    if (range === null) continue
    const allowance = Number.isFinite(emitter.liveAllowance)
      ? Math.max(0, Math.round(emitter.liveAllowance))
      : 0
    let acceptedForEmitter = 0
    for (let k = range.first; k <= range.last; k++) {
      const birthTime = emitter.startTimeSeconds + k / emitter.spawnRate
      const age = time - birthTime
      if (!(age >= 0)) continue
      const u = (draw: number): number => seededParticleUnit(emitter.seed, emitter.salt, k, draw)
      const lifetime = emitter.lifetimeSeconds * (1 - emitter.lifetimeJitter + 2 * emitter.lifetimeJitter * u(6))
      if (!(lifetime > 0) || age >= lifetime) continue
      analyticLiveCount++
      if (acceptedForEmitter >= allowance || particles.length >= hardCap) {
        truncatedCount++
        addDiagnostic(SEEDED_PARTICLE_BUDGET_EXCEEDED)
        if (acceptedForEmitter >= allowance) {
          addDiagnostic(SEEDED_PARTICLE_EMITTER_TRUNCATED)
        }
        continue
      }

      // Spawn offset (emitter-local) from seeded draws.
      let spawnOffset: Vec3Tuple = [0, 0, 0]
      if (emitter.shape === 'sphere') {
        const dir = unitSphereDirection(u(0), u(1))
        const r = emitter.radius * Math.cbrt(u(2))
        spawnOffset = [dir[0] * r, dir[1] * r, dir[2] * r]
      } else if (emitter.shape === 'box') {
        spawnOffset = [
          (2 * u(0) - 1) * emitter.halfExtents[0],
          (2 * u(1) - 1) * emitter.halfExtents[1],
          (2 * u(2) - 1) * emitter.halfExtents[2],
        ]
      }
      const jitterDir = unitSphereDirection(u(3), u(4))
      const jitterMag = emitter.velocityJitter * u(5)
      const localVelocity: Vec3Tuple = [
        emitter.velocity[0] + jitterDir[0] * jitterMag,
        emitter.velocity[1] + jitterDir[1] * jitterMag,
        emitter.velocity[2] + jitterDir[2] * jitterMag,
      ]

      // Pose at birth (parent motion): composed parent × local orientation.
      const pose = input.getEmitterPoseAt?.(emitter, birthTime)
      // No pose provider: the emitter's local position IS its world
      // position (pose origin), never added twice.
      const posePosition: Vec3Tuple = pose
        ? (vec3FromRecord(pose.position) ?? [0, 0, 0])
        : [0, 0, 0]
      const poseQuat: QuatTuple = pose?.quaternion
        ? normalizeQuat([pose.quaternion.x, pose.quaternion.y, pose.quaternion.z, pose.quaternion.w], [0, 0, 0, 1])
        : ([0, 0, 0, 1] as QuatTuple)
      const poseScale =
        pose?.scale !== undefined && Number.isFinite(pose.scale) && pose.scale > 0 ? pose.scale : 1
      const worldQuat = pose ? quatMultiply(poseQuat, emitter.quaternion) : emitter.quaternion
      // B2 repair: the emitter origin is a parent-space point placed by
      // the pose alone (R02 socket rule); only the in-volume spawn
      // offset rotates by the composed world orientation. Rotating
      // position+offset by worldQuat would swing the origin around by
      // the emitter's own rotation (e.g. position (10,0,0) rotY90 →
      // (0,0,-10) instead of (10,0,0)).
      const rotatedOrigin = rotateByQuatTuple(poseQuat, emitter.position)
      const rotatedSpawn = rotateByQuatTuple(worldQuat, spawnOffset)
      const spawnWorld: Vec3Tuple = [
        posePosition[0] + poseScale * (rotatedOrigin[0] + rotatedSpawn[0]),
        posePosition[1] + poseScale * (rotatedOrigin[1] + rotatedSpawn[1]),
        posePosition[2] + poseScale * (rotatedOrigin[2] + rotatedSpawn[2]),
      ]
      const rotatedVelocity = rotateByQuatTuple(worldQuat, localVelocity)
      const velocity0: Vec3Tuple = [
        rotatedVelocity[0] * poseScale,
        rotatedVelocity[1] * poseScale,
        rotatedVelocity[2] * poseScale,
      ]

      const displacement = seededParticleDisplacement(velocity0, emitter.acceleration, emitter.drag, age)
      const worldPosition: Vec3Tuple = [
        spawnWorld[0] + displacement[0],
        spawnWorld[1] + displacement[1],
        spawnWorld[2] + displacement[2],
      ]
      if (emitter.wobbleAmplitude > 0) {
        const envelope = 1 - Math.exp(-age)
        const freq = emitter.wobbleFrequency
        for (let axis = 0; axis < 3; axis++) {
          const phase = u(8 + axis) * 2 * Math.PI
          worldPosition[axis]! += emitter.wobbleAmplitude * envelope * Math.sin(age * freq + phase)
        }
      }
      const velocity = seededParticleVelocityAt(velocity0, emitter.acceleration, emitter.drag, age)
      const ageNorm = lifetime > 0 ? Math.min(1, Math.max(0, age / lifetime)) : 0
      const sizeFactor = 1 - emitter.sizeJitter / 2 + emitter.sizeJitter * u(7)
      const sizeMeters = seededParticleSizeAt(emitter.startSize, emitter.endSize, ageNorm, sizeFactor)

      const baseInfo: SeededParticleBaseInfo = {
        emitterId: emitter.id,
        birthIndex: k,
        particleId: seededParticleId(emitter.id, k),
        particleKey: seededParticleKey(emitter.seed, emitter.salt, k),
        worldPosition: [...worldPosition] as Vec3Tuple,
        sizeMeters,
      }

      let depthFade = 1
      let nearFade = 1
      let cameraDistance = Number.NaN
      if (camera !== undefined) {
        cameraDistance = seededParticleCameraDistance(worldPosition, camera)
        nearFade = seededParticleNearFade(cameraDistance, emitter.nearFadeDistance)
        if (input.sceneDepthAtCentre !== undefined) {
          const sceneDepth = input.sceneDepthAtCentre(baseInfo)
          depthFade = seededParticleSoftFade({
            sceneDepth,
            particleDistance: cameraDistance,
            softDistance: emitter.softDistance,
          })
        }
      }

      const alphaContinuous = Math.min(
        1,
        Math.max(
          0,
          emitter.peakAlpha *
            seededParticleAlphaCurve(ageNorm, emitter.alphaFadeIn, emitter.alphaFadeOut) *
            depthFade *
            nearFade,
        ),
      )
      let alphaOrdered = alphaContinuous
      if (input.orderedThresholdAt !== undefined) {
        alphaOrdered = seededParticleOrderedAlpha(
          alphaContinuous,
          levels,
          input.orderedThresholdAt(baseInfo),
          orderedStrength,
        )
      }

      particles.push({
        particleId: baseInfo.particleId,
        particleKey: baseInfo.particleKey,
        emitterId: emitter.id,
        preset: emitter.preset,
        birthIndex: k,
        birthTimeSeconds: birthTime,
        ageSeconds: age,
        lifetimeSeconds: lifetime,
        ageNorm,
        worldPosition,
        velocity: [...velocity] as Vec3Tuple,
        sizeMeters,
        alphaContinuous,
        alphaOrdered,
        depthFade,
        nearFade,
        colorLinear: [
          emitter.tintLinear[0] * emitter.emissiveIntensity,
          emitter.tintLinear[1] * emitter.emissiveIntensity,
          emitter.tintLinear[2] * emitter.emissiveIntensity,
        ],
        emissiveIntensity: emitter.emissiveIntensity,
      })
      acceptedForEmitter++
    }
  }

  return {
    timeSeconds: time,
    particles,
    liveCount: particles.length,
    truncatedCount,
    budgetExceeded: truncatedCount > 0 || diagnostics.includes(SEEDED_PARTICLE_BUDGET_EXCEEDED),
    diagnostics,
    analyticLiveCount,
  }
}

/** Bounded summary of one evaluated pool (counts only; no particle rows). */
export function seededParticlePoolSummary(
  pool: SeededParticlePoolResult,
): Readonly<Record<string, unknown>> {
  const perEmitter: Record<string, number> = {}
  for (const particle of pool.particles) {
    perEmitter[particle.emitterId] = (perEmitter[particle.emitterId] ?? 0) + 1
  }
  return {
    timeSeconds: pool.timeSeconds,
    liveCount: pool.liveCount,
    analyticLiveCount: pool.analyticLiveCount,
    truncatedCount: pool.truncatedCount,
    budgetExceeded: pool.budgetExceeded,
    hardCap: MAX_LIVE_SEEDED_PARTICLES,
    perEmitter,
    diagnostics: [...pool.diagnostics],
  }
}

// ---------------------------------------------------------------------------
// Compositing (premultiplied over; fog attenuates particle colour first)
// ---------------------------------------------------------------------------

export interface SeededParticleCompositeResult {
  /** Premultiplied linear RGB after the particle. */
  readonly rgb: readonly [number, number, number]
  readonly alpha: number
}

/**
 * Composite one particle over a premultiplied scene colour:
 * `P' = particleColour·alpha·T + P·(1−alpha)`, `A' = alpha + A·(1−alpha)`
 * where `T` is an optional fog transmittance (R06) attenuating the
 * particle before glow, and `alpha` is the ordered alpha. Endpoints
 * are exact: alpha 0 changes nothing, alpha 1 replaces.
 */
export function seededParticleCompositeOverPremultiplied(input: {
  readonly scenePremultipliedRgb: OrderedFogRgb
  readonly sceneAlpha: number
  readonly particleColorLinear: OrderedFogRgb
  readonly alphaOrdered: number
  readonly fogTransmittance?: number
}): SeededParticleCompositeResult {
  const alpha = Number.isFinite(input.alphaOrdered)
    ? Math.min(1, Math.max(0, input.alphaOrdered))
    : 0
  const sceneAlpha = Number.isFinite(input.sceneAlpha)
    ? Math.min(1, Math.max(0, input.sceneAlpha))
    : 0
  const transmittance =
    input.fogTransmittance !== undefined && Number.isFinite(input.fogTransmittance)
      ? Math.min(1, Math.max(0, input.fogTransmittance))
      : 1
  const finite = (v: number): number => (Number.isFinite(v) ? v : 0)
  const keep = 1 - alpha
  return {
    rgb: [
      finite(input.particleColorLinear[0]) * alpha * transmittance + finite(input.scenePremultipliedRgb[0]) * keep,
      finite(input.particleColorLinear[1]) * alpha * transmittance + finite(input.scenePremultipliedRgb[1]) * keep,
      finite(input.particleColorLinear[2]) * alpha * transmittance + finite(input.scenePremultipliedRgb[2]) * keep,
    ],
    alpha: alpha + sceneAlpha * keep,
  }
}

// ---------------------------------------------------------------------------
// Export loss (pure data; consumed by the lightingLimitations wiring owner)
// ---------------------------------------------------------------------------

/**
 * Must-lose export record for seeded particles, aligned with the D1
 * taxonomy used by `src/export/lightingLimitations.ts`: an authored,
 * not-disabled particle plan is native-only — GLB carries no emitter,
 * pool or curve — so the effect must be reported, never silently
 * dropped. Pure data; the wiring owner formats/inserts the line
 * (evidence 3.10 §wiring). Empty when inactive.
 */
export interface SeededParticleExportLoss {
  readonly effect: 'seeded-particles'
  readonly disposition: 'must-lose'
  readonly reason: 'native-only-seeded-particles'
  readonly emitterIds: readonly string[]
  readonly message: string
}

export function seededParticleExportLossReport(
  plan: ResolvedSeededParticlePlan | null,
): readonly SeededParticleExportLoss[] {
  if (plan === null || plan.emitters.length === 0) return []
  const emitterIds = plan.emitters.map((e) => e.id)
  return [
    {
      effect: 'seeded-particles',
      disposition: 'must-lose',
      reason: 'native-only-seeded-particles',
      emitterIds,
      message: `Seeded particle emitters (${plan.emitters.length}: ${emitterIds.join(', ')}) are native-only and are not exported; recreate the deterministic dust/exhaust/haze particle pools in the runtime renderer.`,
    },
  ]
}

/** One-line-per-loss strings for `asset.extras.lightingLimitations` (wiring owner inserts). */
export function seededParticleExportWarningLines(
  plan: ResolvedSeededParticlePlan | null,
): readonly string[] {
  return seededParticleExportLossReport(plan).map((loss) => loss.message)
}

// ---------------------------------------------------------------------------
// Property lanes (extension point of propertyLanes.ts; do not edit it)
// ---------------------------------------------------------------------------

/** Per-emitter lane names registered by this module (`vfx` target = emitter id). */
export const SEEDED_PARTICLE_EMITTER_LANE_PROPERTIES = [
  'seededParticleEnabled',
  'seededParticleSpawnRate',
  'seededParticleLifetime',
  'seededParticleDrag',
  'seededParticleAlpha',
  'seededParticleSoftDistance',
] as const
export type SeededParticleEmitterLaneProperty =
  (typeof SEEDED_PARTICLE_EMITTER_LANE_PROPERTIES)[number]

/** Project-singleton lane names registered by this module. */
export const SEEDED_PARTICLE_PROJECT_LANE_PROPERTIES = [
  'seededParticlesEnabled',
  'seededParticlesMaxLive',
  'seededParticlesOrderedStrength',
] as const
export type SeededParticleProjectLaneProperty =
  (typeof SEEDED_PARTICLE_PROJECT_LANE_PROPERTIES)[number]

/**
 * R10 descriptors against the M02 registry extension point. Per-emitter
 * lanes address target kind `'vfx'` with the emitter id (the documented
 * VFX extension point; lane resolution needs a `targetExists` callback
 * for `vfx`, as in R07). Names are `seededParticle*`-prefixed so they
 * compose with the R02/R05/R06/R07 registries without collision
 * (tested). `spawnRate`/`lifetime` lanes re-derive births from the
 * merged resolved record at each sample: deterministic per sample
 * (reverse seek reproduces), but a rate/lifetime *change* re-times
 * births exactly like any other lane-driven field — identity keys stay
 * time-free regardless.
 */
export const SEEDED_PARTICLE_PROPERTY_DESCRIPTORS: readonly PropertyDescriptor[] = [
  {
    targetKind: 'vfx',
    property: 'seededParticleEnabled',
    valueKind: 'boolean',
    interpolation: 'stepped',
    unit: 'visibility',
    restSource: 'seeded-particle-emitter-enabled',
    overlayDestination: 'seededParticleEmitterEnabled',
  },
  {
    targetKind: 'vfx',
    property: 'seededParticleSpawnRate',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: '1/seconds',
    min: 0,
    max: SEEDED_PARTICLE_SPAWN_RATE_MAX,
    restSource: 'seeded-particle-emitter-spawn-rate',
    overlayDestination: 'seededParticleEmitterSpawnRate',
  },
  {
    targetKind: 'vfx',
    property: 'seededParticleLifetime',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'seconds',
    min: 0,
    max: SEEDED_PARTICLE_LIFETIME_MAX,
    restSource: 'seeded-particle-emitter-lifetime',
    overlayDestination: 'seededParticleEmitterLifetime',
  },
  {
    targetKind: 'vfx',
    property: 'seededParticleDrag',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: '1/seconds',
    min: 0,
    max: SEEDED_PARTICLE_DRAG_MAX,
    restSource: 'seeded-particle-emitter-drag',
    overlayDestination: 'seededParticleEmitterDrag',
  },
  {
    targetKind: 'vfx',
    property: 'seededParticleAlpha',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'opacity',
    min: 0,
    max: 1,
    restSource: 'seeded-particle-emitter-alpha',
    overlayDestination: 'seededParticleEmitterAlpha',
  },
  {
    targetKind: 'vfx',
    property: 'seededParticleSoftDistance',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'meters',
    min: 0,
    max: SEEDED_PARTICLE_SOFT_DISTANCE_MAX,
    restSource: 'seeded-particle-emitter-soft-distance',
    overlayDestination: 'seededParticleEmitterSoftDistance',
  },
  {
    targetKind: 'project',
    property: 'seededParticlesEnabled',
    valueKind: 'boolean',
    interpolation: 'stepped',
    unit: 'visibility',
    restSource: 'seeded-particles-enabled',
    overlayDestination: 'seededParticlesEnabled',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'seededParticlesMaxLive',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'particles',
    min: 0,
    max: MAX_LIVE_SEEDED_PARTICLES,
    restSource: 'seeded-particles-max-live',
    overlayDestination: 'seededParticlesMaxLive',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'seededParticlesOrderedStrength',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'opacity',
    min: 0,
    max: 1,
    restSource: 'seeded-particles-ordered-strength',
    overlayDestination: 'seededParticlesOrderedStrength',
    singleton: true,
  },
]

/**
 * Compose a registry carrying the seeded-particle descriptors on top
 * of any base registry. Throws on a duplicate property rather than
 * silently shadowing.
 */
export function createSeededParticlePropertyRegistry(base?: PropertyRegistry): PropertyRegistry {
  return base === undefined
    ? createPropertyRegistry(SEEDED_PARTICLE_PROPERTY_DESCRIPTORS)
    : createPropertyRegistry(SEEDED_PARTICLE_PROPERTY_DESCRIPTORS, base)
}

/** Built-in registry plus seeded-particle descriptors. */
export const SEEDED_PARTICLE_PROPERTY_REGISTRY: PropertyRegistry =
  createSeededParticlePropertyRegistry()

/**
 * R10 wiring seam (lowpoly-modler-5pss.3.22): seeded-particle
 * descriptors composed on top of the 3.20 merged registry (built-ins +
 * ordered fog + cinematic + local fog). Acyclic: this module already
 * imports `orderedFog.ts`, and `localFogVolumes.ts` does not import
 * this module. Consumers (clip validation via the
 * `validateAnimationClips` registry parameter, lane sampling in
 * `sceneRender`/`sceneObjects`) resolve seeded `vfx`/`project` lanes
 * through this registry; the light-evaluation descriptors compose on
 * top of it at the live-viewport seam.
 */
export function createMergedSeededParticlePropertyRegistry(): PropertyRegistry {
  return createSeededParticlePropertyRegistry(
    MERGED_LOCAL_FOG_PROPERTY_REGISTRY,
  )
}

/** Built-ins + fog + cinematic + local fog + seeded particles. */
export const MERGED_SEEDED_PARTICLE_PROPERTY_REGISTRY: PropertyRegistry =
  createMergedSeededParticlePropertyRegistry()

/** Emitter ids addressed by `vfx` lanes but absent from the config (ignored at merge). */
export function seededParticleUnknownEmitterIds(
  base: SeededParticlesConfig | null | undefined,
  overlay: SampledPropertyOverlay,
): string[] {
  const known = new Set((base?.emitters ?? []).map((e) => e.id))
  const unknown: string[] = []
  for (const entry of overlay.values) {
    if (entry.targetKind !== 'vfx') continue
    if (!(SEEDED_PARTICLE_EMITTER_LANE_PROPERTIES as readonly string[]).includes(entry.property)) continue
    if (!known.has(entry.targetId) && !unknown.includes(entry.targetId)) unknown.push(entry.targetId)
  }
  return unknown
}

function laneNumber(
  overlay: SampledPropertyOverlay,
  targetKind: 'project' | 'vfx',
  targetId: string,
  property: string,
): number | undefined {
  const value = overlayPropertyValue(overlay, targetKind, targetId, property)
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function laneBoolean(
  overlay: SampledPropertyOverlay,
  targetKind: 'project' | 'vfx',
  targetId: string,
  property: string,
): boolean | undefined {
  const value = overlayPropertyValue(overlay, targetKind, targetId, property)
  return typeof value === 'boolean' ? value : undefined
}

/**
 * Apply a sampled overlay's seeded-particle lanes onto an authored
 * config (pure; base is deep-cloned, never mutated). With no
 * seeded-particle lanes and no base config this returns `null`
 * (legacy). Per-emitter lanes for unknown emitter ids are ignored
 * (see {@link seededParticleUnknownEmitterIds}); `maxLive` rounds
 * here and clamps at resolve time.
 */
export function mergeSeededParticleOverlay(
  base: SeededParticlesConfig | null | undefined,
  overlay: SampledPropertyOverlay,
): SeededParticlesConfig | null {
  const hasProject = SEEDED_PARTICLE_PROJECT_LANE_PROPERTIES.some(
    (property) =>
      overlayPropertyValue(overlay, 'project', PROJECT_PROPERTY_TARGET_ID, property) !== undefined,
  )
  const hasEmitter = overlay.values.some(
    (entry) =>
      entry.targetKind === 'vfx' &&
      (SEEDED_PARTICLE_EMITTER_LANE_PROPERTIES as readonly string[]).includes(entry.property),
  )
  if (!hasProject && !hasEmitter && (base === null || base === undefined)) return null
  const next: { -readonly [K in keyof SeededParticlesConfig]: SeededParticlesConfig[K] } = {
    ...(base === null || base === undefined ? {} : cloneSeededParticlesConfig(base)),
  }
  const emitters: Array<{ -readonly [K in keyof SeededParticleEmitterRecord]: SeededParticleEmitterRecord[K] }> =
    (next.emitters ?? []).map((e) => ({ ...e }))
  for (const emitter of emitters) {
    const enabled = laneBoolean(overlay, 'vfx', emitter.id, 'seededParticleEnabled')
    if (enabled !== undefined) emitter.enabled = enabled
    const spawnRate = laneNumber(overlay, 'vfx', emitter.id, 'seededParticleSpawnRate')
    if (spawnRate !== undefined) emitter.spawnRate = spawnRate
    const lifetime = laneNumber(overlay, 'vfx', emitter.id, 'seededParticleLifetime')
    if (lifetime !== undefined) emitter.lifetimeSeconds = lifetime
    const drag = laneNumber(overlay, 'vfx', emitter.id, 'seededParticleDrag')
    if (drag !== undefined) emitter.drag = drag
    const alpha = laneNumber(overlay, 'vfx', emitter.id, 'seededParticleAlpha')
    if (alpha !== undefined) emitter.peakAlpha = alpha
    const soft = laneNumber(overlay, 'vfx', emitter.id, 'seededParticleSoftDistance')
    if (soft !== undefined) emitter.softDistance = soft
  }
  if (emitters.length > 0 || base?.emitters !== undefined) next.emitters = emitters
  const enabled = laneBoolean(overlay, 'project', PROJECT_PROPERTY_TARGET_ID, 'seededParticlesEnabled')
  if (enabled !== undefined) next.enabled = enabled
  const maxLive = laneNumber(overlay, 'project', PROJECT_PROPERTY_TARGET_ID, 'seededParticlesMaxLive')
  if (maxLive !== undefined) next.maxLiveParticles = Math.round(maxLive)
  const orderedStrength = laneNumber(
    overlay,
    'project',
    PROJECT_PROPERTY_TARGET_ID,
    'seededParticlesOrderedStrength',
  )
  if (orderedStrength !== undefined) next.orderedStrength = orderedStrength
  return next
}

// ---------------------------------------------------------------------------
// GLSL mirror (fragment helpers; pool generation is CPU-side per frame)
// ---------------------------------------------------------------------------

/** Marker kept in the fragment source so checks can identify the program. */
export const SEEDED_PARTICLE_SHADER_MARKER = 'LOWPOLY_SEEDED_PARTICLES_ACTIVE'

/**
 * Fragment mirror of the CPU soft-fade / ordered-coverage / composite
 * math. Pure functions of their arguments (no uniforms), so the
 * viewport branch passes the evaluated particle's depth/alpha in
 * explicitly. The pool itself is generated by the CPU evaluator
 * (bounded instanced quads, ≤1024); per-particle hash generation is
 * deliberately **not** mirrored in GLSL ES 1.0 (integer mulberry has
 * no exact float counterpart) — the vertex stage consumes evaluated
 * attributes. Uniform-checked depth in the fragment stage must use
 * the centre/min-footprint depth the CPU contract specifies (see
 * module doc / evidence 3.10 wiring), not a per-corner sample.
 * Single ownership (R10 wiring): the host particle pass consumes the
 * CPU `alphaOrdered` attribute verbatim and must NOT re-apply
 * `seededParticleOrderedCoverage` in the fragment stage.
 * GPU compilation is unverified in this environment (source tests
 * only, R06/R07 pattern).
 */
export const SEEDED_PARTICLE_GLSL = /* glsl */ `
float seededParticleBayer4(vec2 cell) {
  vec2 wrapped = mod(floor(cell), 4.0);
  int cx = int(wrapped.x);
  int cy = int(wrapped.y);
  float value = 0.0;
  if (cy == 0) {
    value = cx == 0 ? 0.0 : cx == 1 ? 8.0 : cx == 2 ? 2.0 : 10.0;
  } else if (cy == 1) {
    value = cx == 0 ? 12.0 : cx == 1 ? 4.0 : cx == 2 ? 14.0 : 6.0;
  } else if (cy == 2) {
    value = cx == 0 ? 3.0 : cx == 1 ? 11.0 : cx == 2 ? 1.0 : 9.0;
  } else {
    value = cx == 0 ? 15.0 : cx == 1 ? 7.0 : cx == 2 ? 13.0 : 5.0;
  }
  return (value + 0.5) / 16.0;
}
float seededParticleSoftFade(float sceneDepth, float particleDistance, float softDistance) {
  // Empty-depth sentinel: -1 (any depth < 0) means no opaque surface.
  if (sceneDepth < 0.0) {
    return 1.0;
  }
  if (!(softDistance > 0.0)) {
    return sceneDepth > particleDistance ? 1.0 : 0.0;
  }
  return clamp((sceneDepth - particleDistance) / softDistance, 0.0, 1.0);
}
float seededParticleOrderedCoverage(float continuousAlpha, float threshold, float levelsIn, float orderedStrength) {
  // Integer levels (R10 wiring): round to the nearest integer level count.
  float levels = clamp(floor(levelsIn + 0.5), 2.0, 32.0);
  float a = clamp(continuousAlpha, 0.0, 1.0);
  float t = clamp(threshold, 0.0, 1.0);
  float strength = clamp(orderedStrength, 0.0, 1.0);
  float u = min(levels - 1.0, a * (levels - 1.0));
  float lo = floor(u);
  float level = min(levels - 1.0, lo + (u - lo > t ? 1.0 : 0.0));
  float ordered = level / (levels - 1.0);
  return mix(a, ordered, strength);
}
vec4 seededParticleCompositeOver(vec4 scenePremultiplied, vec3 particleColor, float particleAlpha, float fogTransmittance) {
  float a = clamp(particleAlpha, 0.0, 1.0);
  float tr = clamp(fogTransmittance, 0.0, 1.0);
  vec3 premult = particleColor * a * tr + scenePremultiplied.rgb * (1.0 - a);
  return vec4(premult, a + scenePremultiplied.a * (1.0 - a));
}
// ${SEEDED_PARTICLE_SHADER_MARKER} (R10)
`

/**
 * R10 GPU depth-target GLSL parity helpers (3.23): raw depth01 → linear
 * forward meters, matching `linearizeDepthMeters` in `contactAO.ts`
 * (perspective `1/z` affine in depth01; orthographic affine in depth).
 * Empty depth (raw ≥ 1 or non-finite) yields the
 * {@link SEEDED_PARTICLE_EMPTY_DEPTH} sentinel `-1` so
 * `seededParticleSoftFade` fades nothing. NearestFilter texel reads are a
 * host requirement; bilinear interpolation across depth cliffs would
 * reintroduce halo bands at silhouette edges.
 */
export const SEEDED_PARTICLE_DEPTH_GLSL = /* glsl */ `
float seededParticleLinearizeViewDepth(float rawDepth01, float nearMeters, float farMeters, float orthographic) {
  if (!(nearMeters > 0.0) || !(farMeters > nearMeters)) {
    return -1.0;
  }
  float d = clamp(rawDepth01, 0.0, 1.0);
  if (rawDepth01 >= 1.0 || !(rawDepth01 >= 0.0)) {
    return -1.0;
  }
  if (orthographic > 0.5) {
    return nearMeters + d * (farMeters - nearMeters);
  }
  float invZ = (1.0 - d) / nearMeters + d / farMeters;
  return invZ > 0.0 ? 1.0 / invZ : -1.0;
}
`

/**
 * Proposed fragment-side uniform cost when wired (levels/strength/
 * soft-distance scalars pack into the shared scalar pool; the pool
 * itself is geometry, not uniforms). Host must fold this into its
 * uniform-vector validation at wiring time.
 */
export function seededParticlesShaderBudget(): {
  readonly uniformVectors: number
  readonly maxLiveParticles: number
} {
  return { uniformVectors: 2, maxLiveParticles: MAX_LIVE_SEEDED_PARTICLES }
}
