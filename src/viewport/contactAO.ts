/**
 * Contact shadows, SSAO-lite and optional vertex-occlusion bake (R09,
 * lowpoly-modler-5pss.3.9, phase 1: library only).
 *
 * Pure CPU reference + GLSL mirror for rendering.md "Surface shading"
 * step 2 (R09 row): compute screen-space horizon occlusion and a
 * directional contact factor from one frame's linearized depth and
 * view-space normals, modulate the ambient term with AO (and a baked
 * crevice factor) under a single-application composition rule, and
 * apply contact visibility to the affected light only. Emissive and
 * specular terms are never touched here.
 *
 * Contracts:
 * - **Pure function of the frame.** Depth/normal grids are inputs
 *   supplied by the host per sampled frame; this module keeps no
 *   cache, time or randomness. Identical grids (e.g. frame A before
 *   and after a reverse seek) return identical fields; moving
 *   geometry is correct by construction because each frame's grids
 *   describe that frame.
 * - **Depth linearization.** Grids store linear forward depth in
 *   meters. {@link linearizeDepthMeters} converts raw depth-buffer
 *   values for perspective (`1/z` affine in depth01) and orthographic
 *   (affine in depth) cameras consistently; the same physical scene
 *   encoded under different near/far planes linearizes to the same
 *   meters and therefore the same factors.
 * - **SSAO-lite horizons.** {@link computeContactAOPixel} walks
 *   `directionCount` screen-space directions out to `radiusMeters`,
 *   tracking the maximum horizon elevation above the center tangent
 *   plane (dot of the center→sample view vector with the center
 *   normal, in view-forward space). Per-direction ambient visibility
 *   is `cos(asin(clamp(horizonSin - bias)))`; the pixel factor is the
 *   mean over directions, strength-blended. An open plane has every
 *   horizon at 0 and returns exactly 1; a crevice pixel surrounded by
 *   samples above its tangent plane returns < 1.
 * - **Silhouette / thin-feature handling.** A horizon ray *breaks*
 *   (stops contributing) at a depth cliff: a sample whose depth jumps
 *   from the previous accepted sample by more than
 *   `edgeToleranceMeters + edgeSlopeAllowance · lateralStepMeters`.
 *   A foreground silhouette therefore cannot darken the background
 *   beyond its edge (no halo), and a one-pixel rail keeps factor 1
 *   (samples along the rail are coplanar; samples off the rail are
 *   behind the tangent plane and/or across a cliff). Any host
 *   half-res upsampling must preserve this rule (nearest or
 *   depth-cliff-rejecting upsample — see evidence 3.9; bilinear AO
 *   across a cliff would reintroduce the halo this break prevents).
 * - **Contact shadows (bent-normal-lite).** {@link contactShadowPixel}
 *   walks a single azimuth — the screen projection of the
 *   surface→light direction — out to `contactRadiusMeters` and
 *   compares the horizon elevation there with the light's elevation
 *   sin. This horizon-vs-light test is the bent-normal-lite
 *   approximation (phase 1 computes no bent-normal vector). A head-on
 *   light (degenerate azimuth) falls back to the maximum horizon
 *   over all directions within the contact radius, with the named
 *   `'contact-ao-light-azimuth-degenerate'` diagnostic.
 * - **No double darkening.** Screen AO and the baked crevice factor
 *   are two estimates of the *same* ambient visibility, so
 *   {@link composeAmbientOcclusionFactor} takes their minimum after
 *   weighting — never their product (`0.6 × 0.6` must stay `0.6`, not
 *   `0.36`). Strengths are applied exactly once: the field functions
 *   apply `aoStrength`/`contactStrength`; bakes store
 *   crevice-strength-applied factors; {@link applyContactAO} then
 *   applies only `ambientStrength` (and per-material weights).
 *   Each source is gated by its own enable flag at composition time
 *   (R09 wiring F1, 3.25): a disabled source contributes factor 1 on
 *   its alias even when the caller still supplies a factor for it —
 *   screen-off/bake-on and bake-off/screen-on tier switches are exact.
 *   Contact visibility multiplies only the affected light's direct
 *   term (per-light `contactFactor`, or the aggregate direct term
 *   when no per-light factors are given); AO never touches direct
 *   terms, and neither touches emissive/specular. When per-light
 *   terms AND an aggregate term are both supplied, the aggregate is
 *   returned verbatim (R09 wiring F2, 3.25): per-light terms own the
 *   contact scaling, so scaling the aggregate too would double-count
 *   the same energy.
 * - **Fallback tiers are named.** {@link resolveContactAO} reports
 *   `'contact-ao-full'`, `'contact-ao-half-res'`,
 *   `'contact-ao-baked-only'` or `'contact-ao-unavailable'` plus
 *   diagnostics (`'contact-ao-depth-unavailable'`,
 *   `'contact-ao-screen-unsupported'`,
 *   `'contact-ao-normals-unavailable'`). With no usable source every
 *   factor is exactly 1 (legacy shading).
 * - **Vertex bake.** {@link bakeVertexOcclusion} computes a
 *   per-vertex occlusion factor from geometry alone (neighbor
 *   horizon within `radiusMeters`, crevice `creviceStrength`),
 *   keyed by a geometry/topology version string. Bake state
 *   transitions ({@link applyVertexOcclusionBake} /
 *   {@link removeVertexOcclusionBake}) are pure data transforms —
 *   undo-shaped, no document mutation. A bake whose version key no
 *   longer matches, or whose geometry is flagged animated/deforming,
 *   is stale: {@link effectiveVertexOcclusionFactor} returns 1 with
 *   a named diagnostic instead of darkening moved geometry
 *   (static-only bake contract). Consume-time validation (R09
 *   wiring F4, 3.25) recomputes
 *   {@link vertexOcclusionVersionKey} from the *current* geometry —
 *   the key always folds in the content hash, so a stored
 *   caller token alone never validates moved geometry — and threads
 *   the per-frame `animatedDeforming` flag (geometry-flag default,
 *   per-frame override wins).
 * - **Lanes.** Project/material property lanes are registered
 *   through the `propertyLanes.ts` extension point exactly like R05
 *   (`createContactAOPropertyRegistry`); merging this registry into
 *   the live scene registry is the wiring owner's step (evidence
 *   3.9 gives the composition point). Persistence
 *   (`presentation.contactAO`, next manifest version) is likewise
 *   specified in evidence 3.9 — this module defines the record
 *   shape only and never edits the document.
 *
 * Coordinate conventions (all CPU grids):
 * - View-forward space: +X right, +Y up, +Z away from the camera, so
 *   a camera-facing surface normal has `z < 0`.
 * - Depth grids are row-major, row 0 at the top of the image; pixel
 *   (0, 0) is top-left. Image-space direction y grows downward.
 * - Empty texels: non-finite or negative depth. Normal texels are
 *   floats (not encoded); absent/zero normals fall back to the
 *   camera-facing normal `(0, 0, -1)` under the
 *   `'contact-ao-normals-unavailable'` diagnostic. A normal with
 *   `z > 0` (backface) is negated deterministically.
 */

import {
  PROJECT_PROPERTY_TARGET_ID,
  createPropertyRegistry,
  overlayPropertyValue,
  type PropertyDescriptor,
  type PropertyRegistry,
  type SampledPropertyOverlay,
} from '../editor/propertyLanes'
import { MERGED_SEEDED_PARTICLE_PROPERTY_REGISTRY } from './seededParticles'

/** RGB triple in linear working space. */
export type ContactAORgb = readonly [number, number, number]

export type ContactAOProjectionKind = 'perspective' | 'orthographic'

/** Marker kept in the fragment source so checks can identify the program. */
export const CONTACT_AO_SHADER_MARKER = 'LOWPOLY_CONTACT_AO_ACTIVE'

// ---------------------------------------------------------------------------
// Diagnostics / tiers (named fallbacks)
// ---------------------------------------------------------------------------

export const CONTACT_AO_DEPTH_UNAVAILABLE = 'contact-ao-depth-unavailable'
export const CONTACT_AO_SCREEN_UNSUPPORTED = 'contact-ao-screen-unsupported'
export const CONTACT_AO_NORMALS_UNAVAILABLE = 'contact-ao-normals-unavailable'
export const CONTACT_AO_SOURCE_UNAVAILABLE = 'contact-ao-source-unavailable'
/** 3.26: GPU screen walk active but no CPU depth/normal readback for contact factors. */
export const CONTACT_AO_CONTACT_READBACK_UNAVAILABLE =
  'contact-ao-contact-readback-unavailable'
export const CONTACT_AO_GRID_INVALID = 'contact-ao-grid-invalid'
export const CONTACT_AO_CENTER_EMPTY = 'contact-ao-center-empty'
export const CONTACT_AO_CAMERA_INVALID = 'contact-ao-camera-invalid'
export const CONTACT_AO_LIGHT_DIRECTION_INVALID = 'contact-ao-light-direction-invalid'
export const CONTACT_AO_LIGHT_AZIMUTH_DEGENERATE = 'contact-ao-light-azimuth-degenerate'
export const BAKE_STALE_GEOMETRY = 'vertex-occlusion-bake-stale-geometry'
export const BAKE_STATIC_ONLY_ANIMATED = 'vertex-occlusion-bake-static-only-animated'
export const BAKE_STATIC_ONLY = 'vertex-occlusion-bake-static-only'

export type ContactAOTier =
  | 'contact-ao-off'
  | 'contact-ao-full'
  | 'contact-ao-half-res'
  | 'contact-ao-baked-only'
  | 'contact-ao-unavailable'

// ---------------------------------------------------------------------------
// Record / resolved plan
// ---------------------------------------------------------------------------

/**
 * Authored contact/AO record (all fields optional; absence of the
 * record itself is the legacy opt-out). Ranges are enforced by
 * {@link resolveContactAO}; lanes register the same domains.
 */
export interface ContactAORecord {
  /** Absent/`true` = active when the record is present; `false` = off. */
  readonly enabled?: boolean
  /** Screen-space AO + contact horizon walks; default true. */
  readonly screenEnabled?: boolean
  /** Directional contact factor (needs screen depth); default true. */
  readonly contactEnabled?: boolean
  /** Consume per-vertex baked occlusion when a bake is present; default false. */
  readonly bakeEnabled?: boolean
  /** SSAO horizon radius in meters, (0, 5]; default 0.5. */
  readonly radiusMeters?: number
  /** Contact-shadow walk radius in meters, (0, 2]; default 0.2. */
  readonly contactRadiusMeters?: number
  /** Screen-AO strength applied by the field functions, [0, 1]; default 1. */
  readonly aoStrength?: number
  /**
   * Weight with which the composed AO factor modulates the ambient
   * term in {@link applyContactAO}, [0, 1]; default 1.
   */
  readonly ambientStrength?: number
  /**
   * Crevice strength applied at bake time (baked factors are stored
   * already strength-applied), [0, 1]; default 1.
   */
  readonly creviceStrength?: number
  /** Contact strength applied by {@link contactShadowPixel}, [0, 1]; default 1. */
  readonly contactStrength?: number
  /** Horizon bias subtracted in sin space, [0, 0.9]; default 0.05. */
  readonly horizonBias?: number
  /** Contact visibility softness in sin units, (0, 1]; default 0.35. */
  readonly contactSoftness?: number
  /** Depth-cliff tolerance in meters, [0, 2]; default 0.05. */
  readonly edgeToleranceMeters?: number
  /** Depth-cliff slope allowance (Δdepth per lateral meter), [0, 20]; default 3. */
  readonly edgeSlopeAllowance?: number
  /** Horizon direction count, integer [4, 16]; default 8. */
  readonly directionCount?: number
  /** Samples per horizon direction, integer [1, 8]; default 4. */
  readonly stepsPerDirection?: number
  /**
   * Host depth/normal target scale relative to the surface buffer,
   * [0.1, 1]; default 0.5 (half-res tier). The CPU field functions
   * operate on whatever grid the host supplies; this field names the
   * tier the host must render at (`'contact-ao-half-res'` below 1).
   */
  readonly resolutionScale?: number
}

/** Sanitized contact/AO record; `resolveContactAO` output. */
export interface ResolvedContactAO {
  readonly screenEnabled: boolean
  readonly contactEnabled: boolean
  readonly bakeEnabled: boolean
  readonly radiusMeters: number
  readonly contactRadiusMeters: number
  readonly aoStrength: number
  readonly ambientStrength: number
  readonly creviceStrength: number
  readonly contactStrength: number
  readonly horizonBias: number
  readonly contactSoftness: number
  readonly edgeToleranceMeters: number
  readonly edgeSlopeAllowance: number
  readonly directionCount: number
  readonly stepsPerDirection: number
  readonly resolutionScale: number
}

/** Defaults applied per-field by {@link resolveContactAO}. */
export const DEFAULT_CONTACT_AO: ResolvedContactAO = Object.freeze({
  screenEnabled: true,
  contactEnabled: true,
  bakeEnabled: false,
  radiusMeters: 0.5,
  contactRadiusMeters: 0.2,
  aoStrength: 1,
  ambientStrength: 1,
  creviceStrength: 1,
  contactStrength: 1,
  horizonBias: 0.05,
  contactSoftness: 0.35,
  edgeToleranceMeters: 0.05,
  edgeSlopeAllowance: 3,
  directionCount: 8,
  stepsPerDirection: 4,
  resolutionScale: 0.5,
})

export const CONTACT_AO_RADIUS_MAX = 5
export const CONTACT_AO_CONTACT_RADIUS_MAX = 2
export const CONTACT_AO_HORIZON_BIAS_MAX = 0.9
export const CONTACT_AO_EDGE_TOLERANCE_MAX = 2
export const CONTACT_AO_EDGE_SLOPE_MAX = 20
export const CONTACT_AO_DIRECTION_MIN = 4
export const CONTACT_AO_DIRECTION_MAX = 16
export const CONTACT_AO_STEPS_MIN = 1
export const CONTACT_AO_STEPS_MAX = 8
export const CONTACT_AO_RESOLUTION_MIN = 0.1

/**
 * Per-material contact/AO overrides. Absent fields inherit the scene
 * record. `enabled: false` makes every factor 1 for this material
 * (ambient untouched, per-light contact ignored); the weights scale
 * the corresponding scene strengths as additional mixture weights.
 */
export interface ContactAOMaterialOverride {
  readonly enabled?: boolean
  /** Multiplier on the ambient weight, [0, 1]. */
  readonly ambientWeight?: number
  /** Multiplier on the contact factor mixture, [0, 1]. */
  readonly contactWeight?: number
  /** Multiplier on the baked-factor mixture, [0, 1]. */
  readonly bakeWeight?: number
}

/** Host capability claims consulted by {@link resolveContactAO}. */
export interface ContactAOCapabilities {
  /** False when the host cannot render depth+normal targets this frame. */
  readonly depthAvailable?: boolean
  /** False when normal targets are unavailable (facing-normal fallback). */
  readonly normalsAvailable?: boolean
  /** False on devices whose tier disables screen-space passes entirely. */
  readonly screenAOAvailable?: boolean
  /** True when a valid vertex bake source exists for the geometry. */
  readonly bakeAvailable?: boolean
}

export interface ContactAOResolutionReport {
  readonly tier: ContactAOTier
  readonly diagnostics: string[]
  readonly warnings: string[]
}

export interface ResolvedContactAOPlan {
  readonly resolved: ResolvedContactAO
  readonly tier: Exclude<ContactAOTier, 'contact-ao-off'>
  readonly diagnostics: string[]
  readonly report: ContactAOResolutionReport
}

function clampRange(value: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

/**
 * Resolve an authored record plus host capabilities into a plan, or
 * `null` when absent/disabled (legacy shading exactly). Capability
 * omissions assume the capable tier (depth available, screen AO
 * supported); hosts on constrained tiers must pass `false` so the
 * named fallback diagnostic is emitted instead of silently sampling.
 */
export function resolveContactAO(
  record: ContactAORecord | null | undefined,
  capabilities: ContactAOCapabilities = {},
): { readonly plan: ResolvedContactAOPlan | null; readonly report: ContactAOResolutionReport } {
  if (record === null || record === undefined || record.enabled === false) {
    return {
      plan: null,
      report: { tier: 'contact-ao-off', diagnostics: [], warnings: [] },
    }
  }
  const d = DEFAULT_CONTACT_AO
  const warnings: string[] = []
  const warnRange = (name: string, value: number | undefined, min: number, max: number): void => {
    if (value !== undefined && Number.isFinite(value) && (value < min || value > max)) {
      warnings.push(`contactAO.${name} ${value} outside [${min}, ${max}]; clamped`)
    }
  }
  warnRange('radiusMeters', record.radiusMeters, 0, CONTACT_AO_RADIUS_MAX)
  warnRange('contactRadiusMeters', record.contactRadiusMeters, 0, CONTACT_AO_CONTACT_RADIUS_MAX)
  warnRange('horizonBias', record.horizonBias, 0, CONTACT_AO_HORIZON_BIAS_MAX)
  warnRange('resolutionScale', record.resolutionScale, CONTACT_AO_RESOLUTION_MIN, 1)
  const resolved: ResolvedContactAO = {
    screenEnabled: record.screenEnabled !== false,
    contactEnabled: record.contactEnabled !== false,
    bakeEnabled: record.bakeEnabled === true,
    radiusMeters:
      record.radiusMeters !== undefined &&
      Number.isFinite(record.radiusMeters) &&
      record.radiusMeters > 0
        ? Math.min(record.radiusMeters, CONTACT_AO_RADIUS_MAX)
        : d.radiusMeters,
    contactRadiusMeters:
      record.contactRadiusMeters !== undefined &&
      Number.isFinite(record.contactRadiusMeters) &&
      record.contactRadiusMeters > 0
        ? Math.min(record.contactRadiusMeters, CONTACT_AO_CONTACT_RADIUS_MAX)
        : d.contactRadiusMeters,
    aoStrength: clampRange(record.aoStrength ?? d.aoStrength, 0, 1, d.aoStrength),
    ambientStrength: clampRange(record.ambientStrength ?? d.ambientStrength, 0, 1, d.ambientStrength),
    creviceStrength: clampRange(record.creviceStrength ?? d.creviceStrength, 0, 1, d.creviceStrength),
    contactStrength: clampRange(record.contactStrength ?? d.contactStrength, 0, 1, d.contactStrength),
    horizonBias: clampRange(record.horizonBias ?? d.horizonBias, 0, CONTACT_AO_HORIZON_BIAS_MAX, d.horizonBias),
    contactSoftness:
      record.contactSoftness !== undefined &&
      Number.isFinite(record.contactSoftness) &&
      record.contactSoftness > 0
        ? Math.min(record.contactSoftness, 1)
        : d.contactSoftness,
    edgeToleranceMeters: clampRange(
      record.edgeToleranceMeters ?? d.edgeToleranceMeters,
      0,
      CONTACT_AO_EDGE_TOLERANCE_MAX,
      d.edgeToleranceMeters,
    ),
    edgeSlopeAllowance: clampRange(
      record.edgeSlopeAllowance ?? d.edgeSlopeAllowance,
      0,
      CONTACT_AO_EDGE_SLOPE_MAX,
      d.edgeSlopeAllowance,
    ),
    directionCount: clampInt(
      record.directionCount ?? d.directionCount,
      CONTACT_AO_DIRECTION_MIN,
      CONTACT_AO_DIRECTION_MAX,
      d.directionCount,
    ),
    stepsPerDirection: clampInt(
      record.stepsPerDirection ?? d.stepsPerDirection,
      CONTACT_AO_STEPS_MIN,
      CONTACT_AO_STEPS_MAX,
      d.stepsPerDirection,
    ),
    resolutionScale: clampRange(
      record.resolutionScale ?? d.resolutionScale,
      CONTACT_AO_RESOLUTION_MIN,
      1,
      d.resolutionScale,
    ),
  }

  // R09 wiring F3 (3.25): an explicit `bakeAvailable: false` wins over
  // both an absent capability and `bakeEnabled: true` — the plan never
  // lands in the baked-only tier on a bake the host cannot supply, and
  // the fall-through is named `contact-ao-source-unavailable`.
  const bakeExplicitlyUnavailable = capabilities.bakeAvailable === false
  const bakeCapable =
    !bakeExplicitlyUnavailable &&
    (capabilities.bakeAvailable === true || resolved.bakeEnabled)
  const screenRequested = resolved.screenEnabled || resolved.contactEnabled
  const diagnostics: string[] = []
  let tier: ResolvedContactAOPlan['tier']
  if (!screenRequested) {
    if (bakeCapable) {
      tier = 'contact-ao-baked-only'
    } else {
      tier = 'contact-ao-unavailable'
      diagnostics.push(CONTACT_AO_SOURCE_UNAVAILABLE)
    }
  } else if (capabilities.screenAOAvailable === false) {
    diagnostics.push(CONTACT_AO_SCREEN_UNSUPPORTED)
    tier = bakeCapable ? 'contact-ao-baked-only' : 'contact-ao-unavailable'
    if (tier === 'contact-ao-unavailable' && bakeExplicitlyUnavailable) {
      diagnostics.push(CONTACT_AO_SOURCE_UNAVAILABLE)
    }
  } else if (capabilities.depthAvailable === false) {
    diagnostics.push(CONTACT_AO_DEPTH_UNAVAILABLE)
    tier = bakeCapable ? 'contact-ao-baked-only' : 'contact-ao-unavailable'
    if (tier === 'contact-ao-unavailable' && bakeExplicitlyUnavailable) {
      diagnostics.push(CONTACT_AO_SOURCE_UNAVAILABLE)
    }
  } else {
    tier = resolved.resolutionScale < 1 ? 'contact-ao-half-res' : 'contact-ao-full'
    if (capabilities.normalsAvailable === false) {
      diagnostics.push(CONTACT_AO_NORMALS_UNAVAILABLE)
    }
  }
  const report: ContactAOResolutionReport = { tier, diagnostics: [...diagnostics], warnings }
  return {
    plan: { resolved, tier, diagnostics: [...diagnostics], report },
    report,
  }
}

/** Bounded inspection summary of a resolved plan (null when legacy/off). */
export function contactAOSummary(
  plan: ResolvedContactAOPlan | null,
): Readonly<Record<string, unknown>> | null {
  if (plan === null) return null
  const r = plan.resolved
  return {
    active: true,
    tier: plan.tier,
    screenEnabled: r.screenEnabled,
    contactEnabled: r.contactEnabled,
    bakeEnabled: r.bakeEnabled,
    radiusMeters: r.radiusMeters,
    contactRadiusMeters: r.contactRadiusMeters,
    aoStrength: r.aoStrength,
    ambientStrength: r.ambientStrength,
    creviceStrength: r.creviceStrength,
    contactStrength: r.contactStrength,
    horizonBias: r.horizonBias,
    contactSoftness: r.contactSoftness,
    edgeToleranceMeters: r.edgeToleranceMeters,
    edgeSlopeAllowance: r.edgeSlopeAllowance,
    directionCount: r.directionCount,
    stepsPerDirection: r.stepsPerDirection,
    resolutionScale: r.resolutionScale,
    diagnostics: [...plan.diagnostics],
    warnings: [...plan.report.warnings],
  }
}

/** Deep-copy one authored record (present fields only). */
export function cloneContactAORecord(record: ContactAORecord): ContactAORecord {
  return {
    ...(record.enabled === undefined ? {} : { enabled: record.enabled }),
    ...(record.screenEnabled === undefined ? {} : { screenEnabled: record.screenEnabled }),
    ...(record.contactEnabled === undefined ? {} : { contactEnabled: record.contactEnabled }),
    ...(record.bakeEnabled === undefined ? {} : { bakeEnabled: record.bakeEnabled }),
    ...(record.radiusMeters === undefined ? {} : { radiusMeters: record.radiusMeters }),
    ...(record.contactRadiusMeters === undefined
      ? {}
      : { contactRadiusMeters: record.contactRadiusMeters }),
    ...(record.aoStrength === undefined ? {} : { aoStrength: record.aoStrength }),
    ...(record.ambientStrength === undefined ? {} : { ambientStrength: record.ambientStrength }),
    ...(record.creviceStrength === undefined ? {} : { creviceStrength: record.creviceStrength }),
    ...(record.contactStrength === undefined ? {} : { contactStrength: record.contactStrength }),
    ...(record.horizonBias === undefined ? {} : { horizonBias: record.horizonBias }),
    ...(record.contactSoftness === undefined ? {} : { contactSoftness: record.contactSoftness }),
    ...(record.edgeToleranceMeters === undefined
      ? {}
      : { edgeToleranceMeters: record.edgeToleranceMeters }),
    ...(record.edgeSlopeAllowance === undefined
      ? {}
      : { edgeSlopeAllowance: record.edgeSlopeAllowance }),
    ...(record.directionCount === undefined ? {} : { directionCount: record.directionCount }),
    ...(record.stepsPerDirection === undefined
      ? {}
      : { stepsPerDirection: record.stepsPerDirection }),
    ...(record.resolutionScale === undefined ? {} : { resolutionScale: record.resolutionScale }),
  }
}

// ---------------------------------------------------------------------------
// Depth linearization + view reconstruction
// ---------------------------------------------------------------------------

export interface ContactAOCameraParams {
  readonly nearMeters: number
  readonly farMeters: number
  readonly projection: ContactAOProjectionKind
  /** Perspective focal length in pixels (square pixels: fx = fy). */
  readonly focalPixelsY?: number
  /** Orthographic pixels per meter (constant at every depth). */
  readonly orthoPixelsPerMeter?: number
  /** Principal point in pixels; defaults to the grid center. */
  readonly principalPointX?: number
  readonly principalPointY?: number
}

/**
 * Linear forward depth (meters) from a raw depth-buffer value in
 * [0, 1] (0 = near plane, 1 = far plane). Perspective: `1/z` is
 * affine in depth01, interpolating between `1/near` and `1/far`.
 * Orthographic: depth is affine in depth01. Raw values clamp to
 * [0, 1]; non-finite raw values return NaN (empty texel).
 */
export function linearizeDepthMeters(
  raw01: number,
  nearMeters: number,
  farMeters: number,
  projection: ContactAOProjectionKind,
): number {
  if (!Number.isFinite(raw01)) return Number.NaN
  if (!Number.isFinite(nearMeters) || !Number.isFinite(farMeters) || !(nearMeters > 0) || !(farMeters > nearMeters)) {
    return Number.NaN
  }
  const d = Math.min(1, Math.max(0, raw01))
  if (projection === 'orthographic') {
    return nearMeters + d * (farMeters - nearMeters)
  }
  const invZ = (1 - d) / nearMeters + d / farMeters
  return invZ > 0 ? 1 / invZ : Number.NaN
}

/** Inverse of {@link linearizeDepthMeters} (meters → raw depth01). */
export function depth01FromMeters(
  meters: number,
  nearMeters: number,
  farMeters: number,
  projection: ContactAOProjectionKind,
): number {
  if (!Number.isFinite(meters)) return Number.NaN
  if (!Number.isFinite(nearMeters) || !Number.isFinite(farMeters) || !(nearMeters > 0) || !(farMeters > nearMeters)) {
    return Number.NaN
  }
  const z = Math.min(farMeters, Math.max(nearMeters, meters))
  if (projection === 'orthographic') {
    return (z - nearMeters) / (farMeters - nearMeters)
  }
  const invNear = 1 / nearMeters
  const invFar = 1 / farMeters
  const invZ = 1 / z
  return (invNear - invZ) / (invNear - invFar)
}

/**
 * One frame's depth (+ optional normals) grid, row-major, row 0 at
 * the top. Depths are linear forward meters; non-finite/negative
 * entries are empty texels. Normals are view-forward floats, three
 * per texel; absent means every normal falls back (diagnosed).
 */
export interface ContactAODepthGrid {
  readonly width: number
  readonly height: number
  readonly depthMeters: ArrayLike<number>
  readonly normalsViewForward?: ArrayLike<number>
}

/** Linearize a raw depth01 buffer into a meters grid (no normals). */
export function linearizeDepthGrid(
  raw01: ArrayLike<number>,
  width: number,
  height: number,
  camera: ContactAOCameraParams,
): ContactAODepthGrid {
  const w = Math.floor(width)
  const h = Math.floor(height)
  const depth = new Float64Array(Math.max(0, w * h))
  for (let i = 0; i < depth.length; i++) {
    depth[i] = linearizeDepthMeters(raw01[i] ?? Number.NaN, camera.nearMeters, camera.farMeters, camera.projection)
  }
  return { width: w, height: h, depthMeters: depth }
}

/**
 * Meters per pixel at a forward depth: perspective `z / focal`,
 * orthographic `1 / pixelsPerMeter`. NaN when the camera lacks the
 * focal data the radius conversion needs.
 */
export function contactAOWorldPerPixelAtDepth(
  depthMeters: number,
  camera: ContactAOCameraParams,
): number {
  if (!Number.isFinite(depthMeters)) return Number.NaN
  if (camera.projection === 'orthographic') {
    const ppm = camera.orthoPixelsPerMeter
    return ppm !== undefined && Number.isFinite(ppm) && ppm > 0 ? 1 / ppm : Number.NaN
  }
  const focal = camera.focalPixelsY
  return focal !== undefined && Number.isFinite(focal) && focal > 0
    ? Math.max(depthMeters, 0) / focal
    : Number.NaN
}

/**
 * View-forward position of a pixel at a linear depth, or null when
 * the camera parameters cannot unproject (missing focal data).
 * Perspective: `x = (px-cx)·z/focal`, `y = -(py-cy)·z/focal`.
 * Orthographic: `x = (px-cx)/ppm`, `y = -(py-cy)/ppm`. `z` is the
 * forward depth itself in both cases.
 */
export function contactAOViewPosition(
  pixelX: number,
  pixelY: number,
  depthMeters: number,
  camera: ContactAOCameraParams,
  width: number,
  height: number,
): [number, number, number] | null {
  if (!Number.isFinite(depthMeters) || depthMeters < 0) return null
  const cx = camera.principalPointX ?? (width - 1) / 2
  const cy = camera.principalPointY ?? (height - 1) / 2
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return null
  if (camera.projection === 'orthographic') {
    const ppm = camera.orthoPixelsPerMeter
    if (ppm === undefined || !Number.isFinite(ppm) || !(ppm > 0)) return null
    return [(pixelX - cx) / ppm, -(pixelY - cy) / ppm, depthMeters]
  }
  const focal = camera.focalPixelsY
  if (focal === undefined || !Number.isFinite(focal) || !(focal > 0)) return null
  return [((pixelX - cx) * depthMeters) / focal, (-(pixelY - cy) * depthMeters) / focal, depthMeters]
}

// ---------------------------------------------------------------------------
// Horizon walks (shared by AO and contact)
// ---------------------------------------------------------------------------

type Vec3 = [number, number, number]

function gridValid(grid: ContactAODepthGrid): boolean {
  return (
    Number.isInteger(grid.width) &&
    Number.isInteger(grid.height) &&
    grid.width > 0 &&
    grid.height > 0 &&
    grid.depthMeters.length >= grid.width * grid.height &&
    (grid.normalsViewForward === undefined ||
      grid.normalsViewForward.length >= grid.width * grid.height * 3)
  )
}

function depthAt(grid: ContactAODepthGrid, x: number, y: number): number | null {
  if (x < 0 || y < 0 || x >= grid.width || y >= grid.height) return null
  const value = grid.depthMeters[y * grid.width + x]!
  return Number.isFinite(value) && value >= 0 ? value : null
}

function normalAt(
  grid: ContactAODepthGrid,
  x: number,
  y: number,
  diagnostics: Set<string>,
): Vec3 {
  const fallback = (): Vec3 => {
    diagnostics.add(CONTACT_AO_NORMALS_UNAVAILABLE)
    return [0, 0, -1]
  }
  const normals = grid.normalsViewForward
  if (normals === undefined) return fallback()
  const base = (y * grid.width + x) * 3
  const nx = normals[base]!
  const ny = normals[base + 1]!
  const nz = normals[base + 2]!
  const len = Math.hypot(nx, ny, nz)
  if (!Number.isFinite(len) || len <= 1e-12) return fallback()
  let vx = nx / len
  let vy = ny / len
  let vz = nz / len
  if (vz > 0) {
    // Backface in view-forward space: negate so the normal faces the camera.
    vx = -vx
    vy = -vy
    vz = -vz
  }
  return [vx, vy, vz]
}

interface HorizonWalkResult {
  /** Maximum sample elevation sin per direction (raw, can be negative). */
  readonly horizonSinByDirection: number[]
  readonly maxHorizonSin: number
}

/**
 * Walk horizon rays from one center pixel. Deterministic: fixed
 * direction/step order, samples at `j/steps` fractions of the pixel
 * radius (deduped per ray), cliff-break edge rule, out-of-bounds or
 * empty texels break the ray. Pure — no state survives the call.
 */
function walkHorizons(
  grid: ContactAODepthGrid,
  centerX: number,
  centerY: number,
  camera: ContactAOCameraParams,
  resolved: ResolvedContactAO,
  radiusMeters: number,
  directionAngles: readonly number[],
): HorizonWalkResult {
  const horizonSinByDirection = directionAngles.map(() => -1)
  const z0 = depthAt(grid, centerX, centerY)
  if (z0 === null) return { horizonSinByDirection, maxHorizonSin: -1 }
  const worldPerPixel = contactAOWorldPerPixelAtDepth(z0, camera)
  if (!Number.isFinite(worldPerPixel) || !(worldPerPixel > 0) || !(radiusMeters > 0)) {
    return { horizonSinByDirection, maxHorizonSin: -1 }
  }
  const centerPos = contactAOViewPosition(centerX, centerY, z0, camera, grid.width, grid.height)
  if (centerPos === null) return { horizonSinByDirection, maxHorizonSin: -1 }
  const diagnostics = new Set<string>()
  const normal = normalAt(grid, centerX, centerY, diagnostics)
  const radiusPixels = radiusMeters / worldPerPixel
  const steps = resolved.stepsPerDirection

  for (let d = 0; d < directionAngles.length; d++) {
    const angle = directionAngles[d]!
    const dirX = Math.cos(angle)
    const dirY = Math.sin(angle) // image space: y grows downward
    let prevDepth = z0
    let prevPixelX = centerX
    let prevPixelY = centerY
    let lastSampleX = -1
    let lastSampleY = -1
    let best = -1
    for (let step = 1; step <= steps; step++) {
      const distPx = (step / steps) * radiusPixels
      const sampleX = Math.round(centerX + dirX * distPx)
      const sampleY = Math.round(centerY + dirY * distPx)
      if (sampleX === lastSampleX && sampleY === lastSampleY) continue
      lastSampleX = sampleX
      lastSampleY = sampleY
      if (sampleX === centerX && sampleY === centerY) continue
      const zq = depthAt(grid, sampleX, sampleY)
      if (zq === null) break
      const lateralStepMeters =
        Math.hypot(sampleX - prevPixelX, sampleY - prevPixelY) * worldPerPixel
      const allowance =
        resolved.edgeToleranceMeters + resolved.edgeSlopeAllowance * lateralStepMeters
      if (Math.abs(zq - prevDepth) > allowance) break // depth cliff: silhouette edge
      const pos = contactAOViewPosition(sampleX, sampleY, zq, camera, grid.width, grid.height)
      if (pos === null) break
      const vx = pos[0] - centerPos[0]
      const vy = pos[1] - centerPos[1]
      const vz = pos[2] - centerPos[2]
      const len = Math.hypot(vx, vy, vz)
      if (len > 1e-12) {
        const sinElev = (vx * normal[0] + vy * normal[1] + vz * normal[2]) / len
        if (sinElev > best) best = sinElev
      }
      prevDepth = zq
      prevPixelX = sampleX
      prevPixelY = sampleY
    }
    horizonSinByDirection[d] = best
  }
  return {
    horizonSinByDirection,
    maxHorizonSin: horizonSinByDirection.reduce((m, v) => Math.max(m, v), -1),
  }
}

function compassAngles(count: number): number[] {
  const angles: number[] = []
  const n = Math.max(1, Math.floor(count))
  for (let i = 0; i < n; i++) angles.push((i * Math.PI * 2) / n)
  return angles
}

// ---------------------------------------------------------------------------
// SSAO-lite pixel / field
// ---------------------------------------------------------------------------

export interface ContactAOPixelResult {
  /** Strength-applied screen-AO factor in [0, 1] (1 = unoccluded). */
  readonly factor: number
  /** Pre-strength mean horizon visibility in [0, 1]. */
  readonly rawFactor: number
  /** Maximum horizon elevation sin over all directions (raw, >= -1). */
  readonly horizonSin: number
  readonly diagnostics: string[]
}

/**
 * Screen-AO factor for one pixel. Empty centers, invalid grids and
 * unprojectable cameras return factor 1 with the named diagnostic.
 * Disabled screen AO (`screenEnabled: false`) returns 1 silently.
 */
export function computeContactAOPixel(
  grid: ContactAODepthGrid,
  x: number,
  y: number,
  resolved: ResolvedContactAO,
  camera: ContactAOCameraParams,
): ContactAOPixelResult {
  const diagnostics = new Set<string>()
  if (!gridValid(grid)) {
    return { factor: 1, rawFactor: 1, horizonSin: 0, diagnostics: [CONTACT_AO_GRID_INVALID] }
  }
  if (depthAt(grid, x, y) === null) {
    return { factor: 1, rawFactor: 1, horizonSin: 0, diagnostics: [CONTACT_AO_CENTER_EMPTY] }
  }
  if (!resolved.screenEnabled) {
    return { factor: 1, rawFactor: 1, horizonSin: 0, diagnostics: [] }
  }
  // Probe the camera before walking so the diagnostic is explicit.
  const probe = contactAOViewPosition(x, y, depthAt(grid, x, y)!, camera, grid.width, grid.height)
  if (probe === null || !Number.isFinite(contactAOWorldPerPixelAtDepth(depthAt(grid, x, y)!, camera))) {
    return { factor: 1, rawFactor: 1, horizonSin: 0, diagnostics: [CONTACT_AO_CAMERA_INVALID] }
  }
  // Surface the normal fallback diagnostic for fields/pixels alike.
  normalAt(grid, x, y, diagnostics)
  const walk = walkHorizons(
    grid,
    x,
    y,
    camera,
    resolved,
    resolved.radiusMeters,
    compassAngles(resolved.directionCount),
  )
  let rawFactor = 0
  for (const horizonSin of walk.horizonSinByDirection) {
    const adjusted = Math.min(1, Math.max(0, horizonSin - resolved.horizonBias))
    rawFactor += Math.sqrt(Math.max(0, 1 - adjusted * adjusted))
  }
  rawFactor /= Math.max(1, walk.horizonSinByDirection.length)
  const factor = 1 - resolved.aoStrength * (1 - rawFactor)
  return {
    factor: Math.min(1, Math.max(0, factor)),
    rawFactor,
    horizonSin: walk.maxHorizonSin,
    diagnostics: [...diagnostics],
  }
}

export interface ContactAOFieldResult {
  readonly width: number
  readonly height: number
  /** Strength-applied factors, row-major like the input grid. */
  readonly factors: Float32Array
  readonly diagnostics: string[]
}

/** Screen-AO factor field over a whole grid (pure; per-pixel rule). */
export function computeContactAOField(
  grid: ContactAODepthGrid,
  resolved: ResolvedContactAO,
  camera: ContactAOCameraParams,
): ContactAOFieldResult {
  const width = Math.max(0, Math.floor(grid.width) || 0)
  const height = Math.max(0, Math.floor(grid.height) || 0)
  const factors = new Float32Array(width * height).fill(1)
  const diagnostics = new Set<string>()
  if (!gridValid(grid)) {
    diagnostics.add(CONTACT_AO_GRID_INVALID)
    return { width, height, factors, diagnostics: [...diagnostics] }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (depthAt(grid, x, y) === null) continue
      const pixel = computeContactAOPixel(grid, x, y, resolved, camera)
      factors[y * width + x] = pixel.factor
      for (const code of pixel.diagnostics) {
        if (code !== CONTACT_AO_CENTER_EMPTY) diagnostics.add(code)
      }
    }
  }
  return { width, height, factors, diagnostics: [...diagnostics] }
}

// ---------------------------------------------------------------------------
// Directional contact shadow (bent-normal-lite horizon vs light)
// ---------------------------------------------------------------------------

export interface ContactShadowPixelResult {
  /** Strength-applied contact visibility in [0, 1] (1 = lit). */
  readonly factor: number
  /** Pre-strength visibility in [0, 1]. */
  readonly rawVisibility: number
  /** Horizon elevation sin along the light azimuth (raw). */
  readonly horizonSin: number
  /** Light elevation sin: dot(normalized light dir, center normal). */
  readonly lightSin: number
  readonly diagnostics: string[]
}

type LightDirTuple = readonly [number, number, number]

/**
 * Contact visibility for one pixel and one light whose
 * surface→light direction is given in view-forward space. The factor
 * applies to that light only (see {@link applyContactAO}); it never
 * modulates ambient or any other light.
 */
export function contactShadowPixel(
  grid: ContactAODepthGrid,
  x: number,
  y: number,
  lightDirectionViewForward: LightDirTuple,
  resolved: ResolvedContactAO,
  camera: ContactAOCameraParams,
): ContactShadowPixelResult {
  const diagnostics = new Set<string>()
  const invalid = (diagnostic: string): ContactShadowPixelResult => ({
    factor: 1,
    rawVisibility: 1,
    horizonSin: 0,
    lightSin: 1,
    diagnostics: [diagnostic],
  })
  if (!gridValid(grid)) return invalid(CONTACT_AO_GRID_INVALID)
  if (depthAt(grid, x, y) === null) return invalid(CONTACT_AO_CENTER_EMPTY)
  const [lx, ly, lz] = lightDirectionViewForward
  const lightLen = Math.hypot(lx, ly, lz)
  if (!Number.isFinite(lightLen) || lightLen <= 1e-12) {
    return invalid(CONTACT_AO_LIGHT_DIRECTION_INVALID)
  }
  const light: Vec3 = [lx / lightLen, ly / lightLen, lz / lightLen]
  const normal = normalAt(grid, x, y, diagnostics)
  // Probe camera (explicit diagnostic instead of a silent 1).
  if (
    contactAOViewPosition(x, y, depthAt(grid, x, y)!, camera, grid.width, grid.height) === null ||
    !Number.isFinite(contactAOWorldPerPixelAtDepth(depthAt(grid, x, y)!, camera))
  ) {
    return invalid(CONTACT_AO_CAMERA_INVALID)
  }
  const lightSin = light[0] * normal[0] + light[1] * normal[1] + light[2] * normal[2]
  // Screen azimuth of the light: view +Y up becomes image -Y.
  const azimuthX = light[0]
  const azimuthY = -light[1]
  const azimuthLen = Math.hypot(azimuthX, azimuthY)
  let horizonSin: number
  if (azimuthLen < 1e-4) {
    diagnostics.add(CONTACT_AO_LIGHT_AZIMUTH_DEGENERATE)
    const walk = walkHorizons(
      grid,
      x,
      y,
      camera,
      resolved,
      resolved.contactRadiusMeters,
      compassAngles(resolved.directionCount),
    )
    horizonSin = walk.maxHorizonSin
  } else {
    const angle = Math.atan2(azimuthY / azimuthLen, azimuthX / azimuthLen)
    const walk = walkHorizons(grid, x, y, camera, resolved, resolved.contactRadiusMeters, [angle])
    horizonSin = walk.maxHorizonSin
  }
  const softness = Math.max(resolved.contactSoftness, 1e-6)
  const rawVisibility = Math.min(1, Math.max(0, 0.5 + (lightSin - horizonSin) / softness))
  const factor = resolved.contactEnabled
    ? 1 - resolved.contactStrength * (1 - rawVisibility)
    : 1
  return {
    factor: Math.min(1, Math.max(0, factor)),
    rawVisibility,
    horizonSin,
    lightSin,
    diagnostics: [...diagnostics],
  }
}

/** Contact factor field for one light direction over a whole grid. */
export function computeContactShadowField(
  grid: ContactAODepthGrid,
  lightDirectionViewForward: LightDirTuple,
  resolved: ResolvedContactAO,
  camera: ContactAOCameraParams,
): ContactAOFieldResult {
  const width = Math.max(0, Math.floor(grid.width) || 0)
  const height = Math.max(0, Math.floor(grid.height) || 0)
  const factors = new Float32Array(width * height).fill(1)
  const diagnostics = new Set<string>()
  if (!gridValid(grid)) {
    diagnostics.add(CONTACT_AO_GRID_INVALID)
    return { width, height, factors, diagnostics: [...diagnostics] }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (depthAt(grid, x, y) === null) continue
      const pixel = contactShadowPixel(grid, x, y, lightDirectionViewForward, resolved, camera)
      factors[y * width + x] = pixel.factor
      for (const code of pixel.diagnostics) diagnostics.add(code)
    }
  }
  return { width, height, factors, diagnostics: [...diagnostics] }
}

// ---------------------------------------------------------------------------
// Composition: ambient (AO, single application) + per-light contact
// ---------------------------------------------------------------------------

function clampFactor(value: number | undefined): number {
  if (value === undefined) return 1
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1
}

function materialAmbientWeight(material: ContactAOMaterialOverride | undefined): number {
  if (material?.ambientWeight === undefined) return 1
  return Number.isFinite(material.ambientWeight)
    ? Math.min(1, Math.max(0, material.ambientWeight))
    : 1
}

function materialBakeWeight(material: ContactAOMaterialOverride | undefined): number {
  if (material?.bakeWeight === undefined) return 1
  return Number.isFinite(material.bakeWeight)
    ? Math.min(1, Math.max(0, material.bakeWeight))
    : 1
}

function materialContactWeight(material: ContactAOMaterialOverride | undefined): number {
  if (material?.contactWeight === undefined) return 1
  return Number.isFinite(material.contactWeight)
    ? Math.min(1, Math.max(0, material.contactWeight))
    : 1
}

/**
 * Composed ambient factor from a strength-applied screen-AO factor
 * and a strength-applied baked factor. Single-application rule: the
 * two are aliases for the same ambient visibility, so the result is
 * the *minimum* of the weighted factors — never their product (no
 * double darkening). `ambientStrength` (× per-material weights) is
 * the only weight applied here.
 *
 * Per-source enable gating (R09 wiring F1, 3.25): each alias is
 * weighted only when its own source is enabled in `resolved`
 * (`screenEnabled` / `bakeEnabled`); a disabled source contributes
 * exactly 1 on its alias even when the caller still supplies a
 * factor for it, so tier switches (screen-off/bake-on,
 * bake-off/screen-on) compose exactly. The GLSL mirror
 * (`contactAOComposeAmbientFactor`) takes the same two enable flags.
 */
export function composeAmbientOcclusionFactor(
  ssaoFactor: number | undefined,
  bakedFactor: number | undefined,
  resolved: ResolvedContactAO | null,
  material?: ContactAOMaterialOverride,
): number {
  if (resolved === null || material?.enabled === false) return 1
  const screenWeight = resolved.screenEnabled
    ? resolved.ambientStrength * materialAmbientWeight(material)
    : 0
  const bakedWeight = resolved.bakeEnabled
    ? resolved.ambientStrength * materialBakeWeight(material)
    : 0
  const screenApplied = 1 - (1 - clampFactor(ssaoFactor)) * screenWeight
  const bakedApplied = 1 - (1 - clampFactor(bakedFactor)) * bakedWeight
  return Math.min(1, Math.max(0, Math.min(screenApplied, bakedApplied)))
}

function finiteTriple(value: ContactAORgb | undefined): [number, number, number] {
  if (value === undefined) return [0, 0, 0]
  return [
    Number.isFinite(value[0]) ? value[0] : 0,
    Number.isFinite(value[1]) ? value[1] : 0,
    Number.isFinite(value[2]) ? value[2] : 0,
  ]
}

export interface ContactAOLightTerm {
  readonly id: string
  /** Linear direct irradiance (pre-albedo) contributed by this light. */
  readonly irradiance: ContactAORgb
  /**
   * This light's strength-applied contact factor. Absent = the
   * top-level `contactFactor` if given, else 1 (unaffected light).
   */
  readonly contactFactor?: number
}

export interface ApplyContactAOInput {
  readonly ambient?: ContactAORgb
  /** Aggregate direct term (used when per-light terms are absent). */
  readonly directIrradiance?: ContactAORgb
  /** Per-light direct terms; contact applies per light. */
  readonly directLights?: readonly ContactAOLightTerm[]
  /** Aggregate contact factor for `directIrradiance` / lights without their own. */
  readonly contactFactor?: number
  readonly emissive?: ContactAORgb
  readonly specular?: ContactAORgb
  /** Strength-applied screen-AO factor for this fragment. */
  readonly ssaoFactor?: number
  /** Strength-applied baked crevice factor for this fragment. */
  readonly bakedFactor?: number
  readonly resolved: ResolvedContactAO | null
  readonly material?: ContactAOMaterialOverride
}

export interface ApplyContactAOResult {
  readonly ambient: [number, number, number]
  readonly directIrradiance: [number, number, number]
  readonly directLights: Array<{ readonly id: string; readonly irradiance: [number, number, number] }>
  /** Emissive verbatim — AO/contact never modulate emission. */
  readonly emissive: [number, number, number]
  /** Specular verbatim — ambient occlusion is a diffuse-ambient term. */
  readonly specular: [number, number, number]
  /** Composed ambient factor actually applied (1 when off/legacy). */
  readonly ambientFactor: number
  readonly diagnostics: string[]
}

/**
 * CPU reference for applying contact/AO in linear space, mirroring
 * the host insertion (evidence 3.9): ambient is modulated by the
 * composed AO factor; each direct light is multiplied only by its
 * own contact factor; emissive and specular pass through verbatim.
 * With `resolved: null` (or a material opt-out) every term is a
 * verbatim copy — the legacy path.
 *
 * Single-representation rule (R09 wiring F2, 3.25): the aggregate
 * `directIrradiance` term is contact-scaled only when per-light
 * terms are absent. When both representations are supplied, the
 * aggregate is returned verbatim — per-light terms own the contact
 * scaling, and scaling the aggregate as well would apply the same
 * contact energy twice.
 */
export function applyContactAO(input: ApplyContactAOInput): ApplyContactAOResult {
  const ambient = finiteTriple(input.ambient)
  const emissive = finiteTriple(input.emissive)
  const specular = finiteTriple(input.specular)
  const resolved = input.resolved
  const materialOff = resolved === null || input.material?.enabled === false
  const ambientFactor = materialOff
    ? 1
    : resolved.screenEnabled || resolved.bakeEnabled
      ? composeAmbientOcclusionFactor(input.ssaoFactor, input.bakedFactor, resolved, input.material)
      : 1
  const ambientOut: [number, number, number] = [
    ambient[0] * ambientFactor,
    ambient[1] * ambientFactor,
    ambient[2] * ambientFactor,
  ]

  const applyContact = (rawFactor: number | undefined): number => {
    if (materialOff || !resolved.contactEnabled) return 1
    const weight = materialContactWeight(input.material)
    return 1 - (1 - clampFactor(rawFactor)) * weight
  }

  const directLights = (input.directLights ?? []).map((light) => {
    const factor = applyContact(light.contactFactor ?? input.contactFactor)
    const irradiance = finiteTriple(light.irradiance)
    return {
      id: light.id,
      irradiance: [
        irradiance[0] * factor,
        irradiance[1] * factor,
        irradiance[2] * factor,
      ] as [number, number, number],
    }
  })

  let directOut = finiteTriple(input.directIrradiance)
  if (input.directLights === undefined) {
    // Aggregate-only representation: contact scales the aggregate.
    // (Both-present case deliberately untouched — F2 rule above.)
    const factor = applyContact(input.contactFactor)
    directOut = [directOut[0] * factor, directOut[1] * factor, directOut[2] * factor]
  }

  return {
    ambient: ambientOut,
    directIrradiance: directOut,
    directLights,
    emissive,
    specular,
    ambientFactor,
    diagnostics: [],
  }
}

// ---------------------------------------------------------------------------
// Vertex occlusion bake (static geometry, version-keyed, undo-shaped)
// ---------------------------------------------------------------------------

export interface VertexOcclusionGeometry {
  readonly geometryId?: string
  /** Vertex positions in meters, three per vertex. */
  readonly positions: ArrayLike<number>
  /** Vertex normals, three per vertex; absent = computed face normals. */
  readonly normals?: ArrayLike<number>
  /** Triangle indices; absent = non-indexed triples. */
  readonly indices?: ArrayLike<number>
  /** Caller bump token; takes precedence over the content hash. */
  readonly versionKey?: string
  readonly geometryVersion?: string
  readonly topologyVersion?: string
  /** True when the geometry deforms under animation (bake is static-only). */
  readonly animated?: boolean
}

export interface VertexOcclusionBakeOptions {
  /** Neighbor search radius in meters, (0, 10]; default 0.35. */
  readonly radiusMeters?: number
  /** Crevice strength baked into the stored factors, [0, 1]; default 1. */
  readonly creviceStrength?: number
  /** Horizon bias in sin units, [0, 0.9]; default 0.05. */
  readonly horizonBias?: number
}

export interface VertexOcclusionBake {
  readonly geometryId: string | null
  readonly versionKey: string
  /** Strength-applied occlusion factor per vertex in [0, 1] (1 = open). */
  readonly factors: Float32Array
  /** Pre-strength occlusion amount per vertex in [0, 1] (0 = open). */
  readonly occlusions: Float32Array
  readonly vertexCount: number
  readonly radiusMeters: number
  readonly creviceStrength: number
  readonly horizonBias: number
  /** True when baked from geometry flagged animated (diagnosed). */
  readonly animatedAtBake: boolean
  readonly diagnostics: string[]
}

export const VERTEX_OCCLUSION_RADIUS_DEFAULT = 0.35
export const VERTEX_OCCLUSION_RADIUS_MAX = 10

/** Deterministic FNV-1a hash over quantized positions + indices. */
export function hashVertexOcclusionGeometry(
  positions: ArrayLike<number>,
  indices?: ArrayLike<number>,
): string {
  let hash = 0x811c9dc5
  const mix = (value: number): void => {
    let n = value | 0
    for (let byte = 0; byte < 4; byte++) {
      hash ^= n & 0xff
      hash = Math.imul(hash, 0x01000193)
      n >>= 8
    }
  }
  mix(positions.length)
  for (let i = 0; i < positions.length; i++) {
    const coord = positions[i]!
    mix(Number.isFinite(coord) ? Math.round(coord * 1e5) : 0x7fffffff)
  }
  if (indices !== undefined) {
    mix(indices.length)
    for (let i = 0; i < indices.length; i++) mix(indices[i]! | 0)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/**
 * Effective version key for a geometry (R09 wiring F4, 3.25): the
 * caller's token (`versionKey`, else geometry/topology versions)
 * folded together with the content hash — never the stored token
 * alone. A caller token that stays constant while positions move
 * therefore still changes the key, so a bake validated against this
 * recomputed key cannot survive a geometry edit by token reuse.
 * Cost: one O(positions + indices) hash per call; hosts validating
 * per frame pay it per part per frame (the consume-time contract).
 */
export function vertexOcclusionVersionKey(geometry: VertexOcclusionGeometry): string {
  const hash = `hash:${hashVertexOcclusionGeometry(geometry.positions, geometry.indices)}`
  if (geometry.versionKey !== undefined && geometry.versionKey.length > 0) {
    return `${geometry.versionKey}|${hash}`
  }
  if (geometry.geometryVersion !== undefined || geometry.topologyVersion !== undefined) {
    return `${geometry.geometryVersion ?? ''}:${geometry.topologyVersion ?? ''}|${hash}`
  }
  return hash
}

function computedVertexNormals(geometry: VertexOcclusionGeometry, vertexCount: number): Float32Array {
  const normals = new Float32Array(vertexCount * 3)
  const positions = geometry.positions
  const read = (index: number): Vec3 => [
    positions[index * 3] ?? 0,
    positions[index * 3 + 1] ?? 0,
    positions[index * 3 + 2] ?? 0,
  ]
  const triangles: Array<[number, number, number]> = []
  const indices = geometry.indices
  if (indices !== undefined) {
    for (let i = 0; i + 2 < indices.length; i += 3) {
      triangles.push([indices[i]!, indices[i + 1]!, indices[i + 2]!])
    }
  } else {
    for (let i = 0; i + 2 < vertexCount; i += 3) triangles.push([i, i + 1, i + 2])
  }
  for (const [ia, ib, ic] of triangles) {
    if (ia >= vertexCount || ib >= vertexCount || ic >= vertexCount) continue
    const a = read(ia)
    const b = read(ib)
    const c = read(ic)
    const ux = b[0] - a[0]
    const uy = b[1] - a[1]
    const uz = b[2] - a[2]
    const vx = c[0] - a[0]
    const vy = c[1] - a[1]
    const vz = c[2] - a[2]
    const nx = uy * vz - uz * vy
    const ny = uz * vx - ux * vz
    const nz = ux * vy - uy * vx
    for (const index of [ia, ib, ic]) {
      normals[index * 3] = (normals[index * 3] ?? 0) + nx
      normals[index * 3 + 1] = (normals[index * 3 + 1] ?? 0) + ny
      normals[index * 3 + 2] = (normals[index * 3 + 2] ?? 0) + nz
    }
  }
  for (let i = 0; i < vertexCount; i++) {
    const len = Math.hypot(normals[i * 3]!, normals[i * 3 + 1]!, normals[i * 3 + 2]!)
    if (len > 1e-12) {
      normals[i * 3] = normals[i * 3]! / len
      normals[i * 3 + 1] = normals[i * 3 + 1]! / len
      normals[i * 3 + 2] = normals[i * 3 + 2]! / len
    } else {
      normals[i * 3 + 1] = 1
    }
  }
  return normals
}

/**
 * Bake per-vertex occlusion from geometry alone: for each vertex,
 * the maximum horizon elevation sin over all other vertices within
 * `radiusMeters` (brute force O(n²) — the phase-1 CPU reference;
 * hosts chunk large meshes). Occlusion maps the biased horizon sin
 * linearly to [0, 1]; the stored factor applies `creviceStrength`
 * exactly once. Pure: inputs are never mutated.
 */
export function bakeVertexOcclusion(
  geometry: VertexOcclusionGeometry,
  options: VertexOcclusionBakeOptions = {},
): VertexOcclusionBake {
  const positions = geometry.positions
  const vertexCount = Math.floor(positions.length / 3)
  const radiusMeters =
    options.radiusMeters !== undefined &&
    Number.isFinite(options.radiusMeters) &&
    options.radiusMeters > 0
      ? Math.min(options.radiusMeters, VERTEX_OCCLUSION_RADIUS_MAX)
      : VERTEX_OCCLUSION_RADIUS_DEFAULT
  const creviceStrength = clampRange(options.creviceStrength ?? 1, 0, 1, 1)
  const horizonBias = clampRange(
    options.horizonBias ?? DEFAULT_CONTACT_AO.horizonBias,
    0,
    CONTACT_AO_HORIZON_BIAS_MAX,
    DEFAULT_CONTACT_AO.horizonBias,
  )
  const normals =
    geometry.normals !== undefined && geometry.normals.length >= vertexCount * 3
      ? geometry.normals
      : computedVertexNormals(geometry, vertexCount)
  const diagnostics: string[] = []
  if (geometry.animated === true) diagnostics.push(BAKE_STATIC_ONLY)
  const animatedAtBake = geometry.animated === true

  const occlusions = new Float32Array(vertexCount)
  const factors = new Float32Array(vertexCount).fill(1)
  const readPos = (index: number): Vec3 => [
    positions[index * 3] ?? 0,
    positions[index * 3 + 1] ?? 0,
    positions[index * 3 + 2] ?? 0,
  ]
  for (let i = 0; i < vertexCount; i++) {
    const p = readPos(i)
    const nl = Math.hypot(normals[i * 3]!, normals[i * 3 + 1]!, normals[i * 3 + 2]!)
    if (!(nl > 1e-12) || !Number.isFinite(nl)) continue
    const n: Vec3 = [normals[i * 3]! / nl, normals[i * 3 + 1]! / nl, normals[i * 3 + 2]! / nl]
    let horizonSin = -1
    for (let j = 0; j < vertexCount; j++) {
      if (j === i) continue
      const q = readPos(j)
      const vx = q[0] - p[0]
      const vy = q[1] - p[1]
      const vz = q[2] - p[2]
      const dist = Math.hypot(vx, vy, vz)
      if (!(dist > 1e-9) || dist > radiusMeters) continue
      const sinElev = (vx * n[0] + vy * n[1] + vz * n[2]) / dist
      if (sinElev > horizonSin) horizonSin = sinElev
    }
    const adjusted = Math.min(1, Math.max(0, horizonSin - horizonBias))
    occlusions[i] = adjusted
    factors[i] = 1 - creviceStrength * adjusted
  }
  return {
    geometryId: geometry.geometryId ?? null,
    versionKey: vertexOcclusionVersionKey(geometry),
    factors,
    occlusions,
    vertexCount,
    radiusMeters,
    creviceStrength,
    horizonBias,
    animatedAtBake,
    diagnostics,
  }
}

export interface VertexOcclusionValidity {
  readonly valid: boolean
  readonly diagnostics: string[]
}

/**
 * Resolve the consume-time expectations for a bake: the current
 * version key (recomputed from current geometry when a geometry is
 * supplied — R09 wiring F4, never the stored bake token alone) and
 * the effective deforming flag (per-frame `animatedDeforming`
 * parameter when supplied, else the current geometry's `animated`
 * flag). A bare string key remains accepted for tests/simple
 * callers; hosts must pass the current geometry.
 */
function consumeExpectations(
  current: string | VertexOcclusionGeometry,
  options: { readonly animatedDeforming?: boolean },
): { readonly versionKey: string; readonly animatedDeforming: boolean } {
  if (typeof current === 'string') {
    return { versionKey: current, animatedDeforming: options.animatedDeforming === true }
  }
  return {
    versionKey: vertexOcclusionVersionKey(current),
    animatedDeforming:
      options.animatedDeforming !== undefined
        ? options.animatedDeforming === true
        : current.animated === true,
  }
}

/**
 * Validate a bake against the geometry's current version (recomputed
 * at consume time from `currentGeometry` when supplied) and deform
 * state. Mismatch (geometry/topology changed) or an animated deform
 * both invalidate: the bake is static-only data.
 */
export function validateVertexOcclusionBake(
  bake: VertexOcclusionBake,
  currentVersionKeyOrGeometry: string | VertexOcclusionGeometry,
  options: { readonly animatedDeforming?: boolean } = {},
): VertexOcclusionValidity {
  const expected = consumeExpectations(currentVersionKeyOrGeometry, options)
  const diagnostics: string[] = []
  if (bake.versionKey !== expected.versionKey) diagnostics.push(BAKE_STALE_GEOMETRY)
  if (expected.animatedDeforming || bake.animatedAtBake) {
    diagnostics.push(BAKE_STATIC_ONLY_ANIMATED)
  }
  return { valid: diagnostics.length === 0, diagnostics }
}

export interface EffectiveBakeFactorResult {
  /** 1 whenever the bake is absent or stale (never darken stale data). */
  readonly factor: number
  readonly diagnostic?: string
}

/**
 * The factor a host may actually consume for one vertex: the baked
 * factor when the bake is valid for the current version and the
 * geometry is not deforming, else exactly 1 with a named diagnostic.
 * Pass the current geometry (not a stored key string) so the
 * version key — content hash included — and the deform flag are
 * recomputed at consume time (R09 wiring F4, 3.25); the per-frame
 * `animatedDeforming` option overrides the geometry flag when the
 * host knows the sampled frame deforms this geometry.
 */
export function effectiveVertexOcclusionFactor(
  bake: VertexOcclusionBake | null,
  vertexIndex: number,
  currentVersionKeyOrGeometry: string | VertexOcclusionGeometry,
  options: { readonly animatedDeforming?: boolean } = {},
): EffectiveBakeFactorResult {
  if (bake === null) return { factor: 1 }
  const validity = validateVertexOcclusionBake(bake, currentVersionKeyOrGeometry, options)
  if (!validity.valid) {
    return { factor: 1, diagnostic: validity.diagnostics[0]! }
  }
  const value = bake.factors[vertexIndex]
  return { factor: value === undefined || !Number.isFinite(value) ? 1 : Math.min(1, Math.max(0, value)) }
}

/**
 * Geometry-first consume alias (R09 wiring F4): recomputes
 * {@link vertexOcclusionVersionKey} from `currentGeometry` at
 * consume time and threads the per-frame `animatedDeforming`
 * parameter (defaulting to the geometry's own `animated` flag).
 * This is the host-facing entry point; the string-key overload of
 * {@link effectiveVertexOcclusionFactor} remains for tests.
 */
export function effectiveVertexOcclusionFactorForGeometry(
  bake: VertexOcclusionBake | null,
  vertexIndex: number,
  currentGeometry: VertexOcclusionGeometry,
  options: { readonly animatedDeforming?: boolean } = {},
): EffectiveBakeFactorResult {
  return effectiveVertexOcclusionFactor(bake, vertexIndex, currentGeometry, options)
}

/** Bake state as pure data; transitions return new states (undo = keep the old ref). */
export interface VertexOcclusionBakeState {
  readonly bake: VertexOcclusionBake | null
}

/** Apply a bake as data (previous state object is untouched — undo-shaped). */
export function applyVertexOcclusionBake(
  _state: VertexOcclusionBakeState,
  bake: VertexOcclusionBake,
): VertexOcclusionBakeState {
  return { bake }
}

/** Remove the bake: every effective factor returns to exactly 1. */
export function removeVertexOcclusionBake(_state: VertexOcclusionBakeState): VertexOcclusionBakeState {
  return { bake: null }
}

/** Barycentric interpolation of per-vertex factors (values clamp to [0,1] first). */
export function interpolateBakedOcclusionFactor(
  vertexFactors: readonly number[],
  weights: readonly number[],
): number {
  let sum = 0
  let weightSum = 0
  const n = Math.min(vertexFactors.length, weights.length)
  for (let i = 0; i < n; i++) {
    const w = weights[i]!
    if (!Number.isFinite(w)) continue
    sum += clampFactor(vertexFactors[i]) * w
    weightSum += w
  }
  if (!(weightSum > 0) || !Number.isFinite(weightSum)) return 1
  return Math.min(1, Math.max(0, sum / weightSum))
}

/** Bounded inspection summary of a bake (null when absent). */
export function vertexOcclusionBakeSummary(
  bake: VertexOcclusionBake | null,
): Readonly<Record<string, unknown>> | null {
  if (bake === null) return null
  let minFactor = 1
  let sum = 0
  for (const factor of bake.factors) {
    if (factor < minFactor) minFactor = factor
    sum += factor
  }
  return {
    active: true,
    geometryId: bake.geometryId,
    versionKey: bake.versionKey,
    vertexCount: bake.vertexCount,
    radiusMeters: bake.radiusMeters,
    creviceStrength: bake.creviceStrength,
    horizonBias: bake.horizonBias,
    animatedAtBake: bake.animatedAtBake,
    minFactor,
    meanFactor: bake.vertexCount > 0 ? sum / bake.vertexCount : 1,
    diagnostics: [...bake.diagnostics],
  }
}

// ---------------------------------------------------------------------------
// Property lanes (extension point of propertyLanes.ts; do not edit it)
// ---------------------------------------------------------------------------

/** Project-singleton lane names registered by this module. */
export const CONTACT_AO_PROJECT_LANE_PROPERTIES = [
  'contactAOEnabled',
  'contactAOScreenEnabled',
  'contactAOContactEnabled',
  'contactAOBakeEnabled',
  'contactAORadiusMeters',
  'contactAOContactRadiusMeters',
  'contactAOAoStrength',
  'contactAOAmbientStrength',
  'contactAOCreviceStrength',
  'contactAOContactStrength',
  'contactAOHorizonBias',
  'contactAOContactSoftness',
  'contactAOEdgeToleranceMeters',
  'contactAOEdgeSlopeAllowance',
  'contactAODirectionCount',
  'contactAOStepsPerDirection',
  'contactAOResolutionScale',
] as const
export type ContactAOProjectLaneProperty =
  (typeof CONTACT_AO_PROJECT_LANE_PROPERTIES)[number]

/** Material lane names registered by this module. */
export const CONTACT_AO_MATERIAL_LANE_PROPERTIES = [
  'contactAOMaterialEnabled',
  'contactAOMaterialAmbientWeight',
  'contactAOMaterialContactWeight',
  'contactAOMaterialBakeWeight',
] as const
export type ContactAOMaterialLaneProperty =
  (typeof CONTACT_AO_MATERIAL_LANE_PROPERTIES)[number]

/**
 * R09 descriptors against the M02 registry extension point. Names
 * are `contactAO*`-prefixed so they compose with the R02/R05/R07/R10
 * lane sets without collision; wiring owners merge registries with
 * {@link createContactAOPropertyRegistry}. Rest values are read from
 * the contact/AO record by the consumer (`restSource` keys name that
 * ownership), never from a document field this module invents.
 */
export const CONTACT_AO_PROPERTY_DESCRIPTORS: readonly PropertyDescriptor[] = [
  {
    targetKind: 'project',
    property: 'contactAOEnabled',
    valueKind: 'boolean',
    interpolation: 'stepped',
    unit: 'visibility',
    restSource: 'contact-ao-enabled',
    overlayDestination: 'contactAOEnabled',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'contactAOScreenEnabled',
    valueKind: 'boolean',
    interpolation: 'stepped',
    unit: 'visibility',
    restSource: 'contact-ao-screen-enabled',
    overlayDestination: 'contactAOScreenEnabled',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'contactAOContactEnabled',
    valueKind: 'boolean',
    interpolation: 'stepped',
    unit: 'visibility',
    restSource: 'contact-ao-contact-enabled',
    overlayDestination: 'contactAOContactEnabled',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'contactAOBakeEnabled',
    valueKind: 'boolean',
    interpolation: 'stepped',
    unit: 'visibility',
    restSource: 'contact-ao-bake-enabled',
    overlayDestination: 'contactAOBakeEnabled',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'contactAORadiusMeters',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'meters',
    min: 0,
    max: CONTACT_AO_RADIUS_MAX,
    restSource: 'contact-ao-radius-meters',
    overlayDestination: 'contactAORadiusMeters',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'contactAOContactRadiusMeters',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'meters',
    min: 0,
    max: CONTACT_AO_CONTACT_RADIUS_MAX,
    restSource: 'contact-ao-contact-radius-meters',
    overlayDestination: 'contactAOContactRadiusMeters',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'contactAOAoStrength',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'multiplier',
    min: 0,
    max: 1,
    restSource: 'contact-ao-ao-strength',
    overlayDestination: 'contactAOAoStrength',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'contactAOAmbientStrength',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'multiplier',
    min: 0,
    max: 1,
    restSource: 'contact-ao-ambient-strength',
    overlayDestination: 'contactAOAmbientStrength',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'contactAOCreviceStrength',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'multiplier',
    min: 0,
    max: 1,
    restSource: 'contact-ao-crevice-strength',
    overlayDestination: 'contactAOCreviceStrength',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'contactAOContactStrength',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'multiplier',
    min: 0,
    max: 1,
    restSource: 'contact-ao-contact-strength',
    overlayDestination: 'contactAOContactStrength',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'contactAOHorizonBias',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'linear',
    min: 0,
    max: CONTACT_AO_HORIZON_BIAS_MAX,
    restSource: 'contact-ao-horizon-bias',
    overlayDestination: 'contactAOHorizonBias',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'contactAOContactSoftness',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'linear',
    min: 0,
    max: 1,
    restSource: 'contact-ao-contact-softness',
    overlayDestination: 'contactAOContactSoftness',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'contactAOEdgeToleranceMeters',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'meters',
    min: 0,
    max: CONTACT_AO_EDGE_TOLERANCE_MAX,
    restSource: 'contact-ao-edge-tolerance-meters',
    overlayDestination: 'contactAOEdgeToleranceMeters',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'contactAOEdgeSlopeAllowance',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'linear',
    min: 0,
    max: CONTACT_AO_EDGE_SLOPE_MAX,
    restSource: 'contact-ao-edge-slope-allowance',
    overlayDestination: 'contactAOEdgeSlopeAllowance',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'contactAODirectionCount',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'directions',
    min: CONTACT_AO_DIRECTION_MIN,
    max: CONTACT_AO_DIRECTION_MAX,
    restSource: 'contact-ao-direction-count',
    overlayDestination: 'contactAODirectionCount',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'contactAOStepsPerDirection',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'samples',
    min: CONTACT_AO_STEPS_MIN,
    max: CONTACT_AO_STEPS_MAX,
    restSource: 'contact-ao-steps-per-direction',
    overlayDestination: 'contactAOStepsPerDirection',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'contactAOResolutionScale',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'multiplier',
    min: CONTACT_AO_RESOLUTION_MIN,
    max: 1,
    restSource: 'contact-ao-resolution-scale',
    overlayDestination: 'contactAOResolutionScale',
    singleton: true,
  },
  {
    targetKind: 'material',
    property: 'contactAOMaterialEnabled',
    valueKind: 'boolean',
    interpolation: 'stepped',
    unit: 'visibility',
    restSource: 'material-contact-ao-enabled',
    overlayDestination: 'materialContactAOEnabled',
    sharedScope: true,
  },
  {
    targetKind: 'material',
    property: 'contactAOMaterialAmbientWeight',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'multiplier',
    min: 0,
    max: 1,
    restSource: 'material-contact-ao-ambient-weight',
    overlayDestination: 'materialContactAOAmbientWeight',
    sharedScope: true,
  },
  {
    targetKind: 'material',
    property: 'contactAOMaterialContactWeight',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'multiplier',
    min: 0,
    max: 1,
    restSource: 'material-contact-ao-contact-weight',
    overlayDestination: 'materialContactAOContactWeight',
    sharedScope: true,
  },
  {
    targetKind: 'material',
    property: 'contactAOMaterialBakeWeight',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'multiplier',
    min: 0,
    max: 1,
    restSource: 'material-contact-ao-bake-weight',
    overlayDestination: 'materialContactAOBakeWeight',
    sharedScope: true,
  },
]

/**
 * Compose a registry carrying the contact/AO descriptors on top of
 * any base registry (built-ins by default; pass the merged seeded
 * registry to merge lane sets). Throws on a duplicate property
 * rather than silently shadowing.
 */
export function createContactAOPropertyRegistry(base?: PropertyRegistry): PropertyRegistry {
  return base === undefined
    ? createPropertyRegistry(CONTACT_AO_PROPERTY_DESCRIPTORS)
    : createPropertyRegistry(CONTACT_AO_PROPERTY_DESCRIPTORS, base)
}

/** Built-in registry plus contact/AO descriptors. */
export const CONTACT_AO_PROPERTY_REGISTRY: PropertyRegistry = createContactAOPropertyRegistry()

/**
 * R09 wiring (3.25): contact/AO descriptors composed on the merged
 * seeded-particle registry (built-ins + cinematic + ordered fog +
 * local fog + seeded particles + contact/AO). This is the registry
 * live-viewport and capture sampling thread (`sceneObjects.ts`
 * composes the R02 light descriptors on top of it, exactly as
 * 3.20/3.22 did for local fog / seeded particles).
 */
export function createMergedContactAOPropertyRegistry(): PropertyRegistry {
  return createContactAOPropertyRegistry(MERGED_SEEDED_PARTICLE_PROPERTY_REGISTRY)
}

/** Built-ins + cinematic + fog + local fog + seeded + contact/AO. */
export const MERGED_CONTACT_AO_PROPERTY_REGISTRY: PropertyRegistry =
  createMergedContactAOPropertyRegistry()

/**
 * GLB must-lose line(s) for an active contact/AO plan (R09 wiring,
 * 3.25): the single loss record `lightingLimitations.ts` consumes,
 * after the seeded-particle line. Null/off plans lose nothing.
 */
export function contactAOExportWarningLines(
  plan: ResolvedContactAOPlan | null,
): readonly string[] {
  if (plan === null) return []
  return [
    'Contact shadows / ambient occlusion / baked vertex occlusion are native-only and are not exported; recreate the horizon AO and contact response in the runtime renderer.',
  ]
}

function laneNumber(
  overlay: SampledPropertyOverlay,
  property: ContactAOProjectLaneProperty,
): number | undefined {
  const value = overlayPropertyValue(overlay, 'project', PROJECT_PROPERTY_TARGET_ID, property)
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function laneBoolean(
  overlay: SampledPropertyOverlay,
  property: ContactAOProjectLaneProperty,
): boolean | undefined {
  const value = overlayPropertyValue(overlay, 'project', PROJECT_PROPERTY_TARGET_ID, property)
  return typeof value === 'boolean' ? value : undefined
}

/**
 * Apply a sampled overlay's project-singleton contact/AO lanes onto
 * an authored record (pure; base is cloned, never mutated). With no
 * lanes and no base record this returns `null` (legacy). A stepped
 * `contactAOEnabled: false` lane disables the record; integer lanes
 * round here and clamp at resolve time.
 */
export function mergeContactAOOverlay(
  base: ContactAORecord | null | undefined,
  overlay: SampledPropertyOverlay,
): ContactAORecord | null {
  const hasLane = CONTACT_AO_PROJECT_LANE_PROPERTIES.some(
    (property) =>
      overlayPropertyValue(overlay, 'project', PROJECT_PROPERTY_TARGET_ID, property) !==
      undefined,
  )
  if (!hasLane && (base === null || base === undefined)) return null
  const next: { -readonly [K in keyof ContactAORecord]: ContactAORecord[K] } = {
    ...(base ?? {}),
  }
  const enabled = laneBoolean(overlay, 'contactAOEnabled')
  if (enabled !== undefined) next.enabled = enabled
  const screenEnabled = laneBoolean(overlay, 'contactAOScreenEnabled')
  if (screenEnabled !== undefined) next.screenEnabled = screenEnabled
  const contactEnabled = laneBoolean(overlay, 'contactAOContactEnabled')
  if (contactEnabled !== undefined) next.contactEnabled = contactEnabled
  const bakeEnabled = laneBoolean(overlay, 'contactAOBakeEnabled')
  if (bakeEnabled !== undefined) next.bakeEnabled = bakeEnabled
  const radiusMeters = laneNumber(overlay, 'contactAORadiusMeters')
  if (radiusMeters !== undefined) next.radiusMeters = radiusMeters
  const contactRadiusMeters = laneNumber(overlay, 'contactAOContactRadiusMeters')
  if (contactRadiusMeters !== undefined) next.contactRadiusMeters = contactRadiusMeters
  const aoStrength = laneNumber(overlay, 'contactAOAoStrength')
  if (aoStrength !== undefined) next.aoStrength = aoStrength
  const ambientStrength = laneNumber(overlay, 'contactAOAmbientStrength')
  if (ambientStrength !== undefined) next.ambientStrength = ambientStrength
  const creviceStrength = laneNumber(overlay, 'contactAOCreviceStrength')
  if (creviceStrength !== undefined) next.creviceStrength = creviceStrength
  const contactStrength = laneNumber(overlay, 'contactAOContactStrength')
  if (contactStrength !== undefined) next.contactStrength = contactStrength
  const horizonBias = laneNumber(overlay, 'contactAOHorizonBias')
  if (horizonBias !== undefined) next.horizonBias = horizonBias
  const contactSoftness = laneNumber(overlay, 'contactAOContactSoftness')
  if (contactSoftness !== undefined) next.contactSoftness = contactSoftness
  const edgeToleranceMeters = laneNumber(overlay, 'contactAOEdgeToleranceMeters')
  if (edgeToleranceMeters !== undefined) next.edgeToleranceMeters = edgeToleranceMeters
  const edgeSlopeAllowance = laneNumber(overlay, 'contactAOEdgeSlopeAllowance')
  if (edgeSlopeAllowance !== undefined) next.edgeSlopeAllowance = edgeSlopeAllowance
  const directionCount = laneNumber(overlay, 'contactAODirectionCount')
  if (directionCount !== undefined) next.directionCount = Math.round(directionCount)
  const stepsPerDirection = laneNumber(overlay, 'contactAOStepsPerDirection')
  if (stepsPerDirection !== undefined) next.stepsPerDirection = Math.round(stepsPerDirection)
  const resolutionScale = laneNumber(overlay, 'contactAOResolutionScale')
  if (resolutionScale !== undefined) next.resolutionScale = resolutionScale
  return next
}

/**
 * Per-material overrides carried by a sampled overlay, keyed by
 * material id (only materials with a sampled lane appear).
 */
export function contactAOMaterialOverridesFromOverlay(
  overlay: SampledPropertyOverlay,
): Record<string, ContactAOMaterialOverride> {
  const overrides: Record<string, { -readonly [K in keyof ContactAOMaterialOverride]: ContactAOMaterialOverride[K] }> = {}
  for (const entry of overlay.values) {
    if (entry.targetKind !== 'material') continue
    if (entry.property === 'contactAOMaterialEnabled' && typeof entry.value === 'boolean') {
      const current = overrides[entry.targetId] ?? {}
      current.enabled = entry.value
      overrides[entry.targetId] = current
    } else if (entry.property === 'contactAOMaterialAmbientWeight' && typeof entry.value === 'number' && Number.isFinite(entry.value)) {
      const current = overrides[entry.targetId] ?? {}
      current.ambientWeight = entry.value
      overrides[entry.targetId] = current
    } else if (entry.property === 'contactAOMaterialContactWeight' && typeof entry.value === 'number' && Number.isFinite(entry.value)) {
      const current = overrides[entry.targetId] ?? {}
      current.contactWeight = entry.value
      overrides[entry.targetId] = current
    } else if (entry.property === 'contactAOMaterialBakeWeight' && typeof entry.value === 'number' && Number.isFinite(entry.value)) {
      const current = overrides[entry.targetId] ?? {}
      current.bakeWeight = entry.value
      overrides[entry.targetId] = current
    }
  }
  return overrides
}

// ---------------------------------------------------------------------------
// Uniform packing + budget (host wiring surface, see evidence 3.9)
// ---------------------------------------------------------------------------

/** Packing A: (radiusMeters, contactRadiusMeters, horizonBias, contactSoftness). */
export function contactAOParamsUniformA(
  resolved: ResolvedContactAO,
): [number, number, number, number] {
  return [
    resolved.radiusMeters,
    resolved.contactRadiusMeters,
    resolved.horizonBias,
    resolved.contactSoftness,
  ]
}

/** Packing B: (aoStrength, ambientStrength, edgeToleranceMeters, edgeSlopeAllowance). */
export function contactAOParamsUniformB(
  resolved: ResolvedContactAO,
): [number, number, number, number] {
  return [
    resolved.aoStrength,
    resolved.ambientStrength,
    resolved.edgeToleranceMeters,
    resolved.edgeSlopeAllowance,
  ]
}

/** Bounded shader cost of the contact/AO uniforms (samplers reported separately). */
export function contactAOShaderBudget(): {
  readonly uniformVectors: number
  readonly samplers: number
  readonly maxDirections: number
  readonly maxSteps: number
} {
  return {
    // paramsA + paramsB + GPU camera A/B + GPU size/texel; scalars pack
    // into the driver's scalar pool, reported by the shader-limit checker.
    // 3.26 adds the half-res GPU depth/normal target uniforms.
    uniformVectors: 6,
    // CPU field texture + half-res linear-depth target + half-res normal target.
    samplers: 3,
    maxDirections: CONTACT_AO_DIRECTION_MAX,
    maxSteps: CONTACT_AO_STEPS_MAX,
  }
}

// ---------------------------------------------------------------------------
// Half-resolution GPU target contract (3.26) — pure helpers + GLSL mirror
// ---------------------------------------------------------------------------

/** Color-clear sentinel for an empty linear-depth texel (`.r` in meters). */
export const CONTACT_AO_EMPTY_DEPTH = -1

/**
 * Ceiling half/target resolution for a host depth/normal target. Every axis
 * is ≥ 1; scale clamps to (0, 1]. Default 0.5 (half-res per rendering.md).
 */
export function contactAOHalfResolution(
  width: number,
  height: number,
  scale = DEFAULT_CONTACT_AO.resolutionScale,
): { readonly width: number; readonly height: number } {
  const s = Number.isFinite(scale) ? Math.min(1, Math.max(0.1, scale)) : DEFAULT_CONTACT_AO.resolutionScale
  return {
    width: Math.max(1, Math.ceil(Math.floor(Math.max(1, width)) * s)),
    height: Math.max(1, Math.ceil(Math.floor(Math.max(1, height)) * s)),
  }
}

/** Encode a normalized view-forward normal into the normal target's `n*0.5+0.5`. */
export function contactAOEncodeNormal(
  nx: number,
  ny: number,
  nz: number,
): [number, number, number] {
  return [nx * 0.5 + 0.5, ny * 0.5 + 0.5, nz * 0.5 + 0.5]
}

/**
 * Decode an encoded normal target texel (`n*0.5+0.5`) to unit view-forward
 * normal, mirroring `contactAOScreenAO`: normalize, fall back to
 * `(0, 0, -1)` on a zero/short vector, and negate backfaces (`z > 0`).
 * `quantizeByte` models an `UnsignedByteType` render target exactly.
 */
export function contactAODecodeNormal(
  er: number,
  eg: number,
  eb: number,
  quantizeByte = true,
): Vec3 {
  const q = (v: number): number =>
    quantizeByte ? Math.round(Math.min(1, Math.max(0, v)) * 255) / 255 : v
  let nx = q(er) * 2 - 1
  let ny = q(eg) * 2 - 1
  let nz = q(eb) * 2 - 1
  const len = Math.hypot(nx, ny, nz)
  if (!Number.isFinite(len) || len <= 1e-12) return [0, 0, -1]
  nx /= len
  ny /= len
  nz /= len
  return nz > 0 ? [-nx, -ny, -nz] : [nx, ny, nz]
}

export interface ContactAOGpuBufferCamera {
  readonly nearMeters: number
  readonly farMeters: number
  readonly projection: ContactAOProjectionKind
  readonly focalPixelsY?: number
  readonly orthoPixelsPerMeter?: number
  readonly principalPointX?: number
  readonly principalPointY?: number
}

/**
 * Decode a host half-res GPU depth/normal buffer pair into a top-left
 * row-major {@link ContactAODepthGrid} for the CPU field path (including
 * readback / synthetic headless parity).
 *
 * `rawDepth01` is raw depth-buffer values in GL bottom-up row-major order,
 * with `1` (or non-finite) meaning an empty texel; linearization uses the
 * same perspective/orthographic formula as `contactAOLinearDepth`.
 * `encodedNormals` carries `n*0.5+0.5` view-forward normals (3 floats per
 * texel, GL bottom-up); absent normals return `undefined` so the library's
 * named `'contact-ao-normals-unavailable'` fallback applies.
 */
export function contactAOGridFromGpuBuffers(
  rawDepth01: ArrayLike<number>,
  encodedNormals: ArrayLike<number> | undefined,
  width: number,
  height: number,
  camera: ContactAOGpuBufferCamera,
): ContactAODepthGrid {
  const w = Math.max(0, Math.floor(width))
  const h = Math.max(0, Math.floor(height))
  const depth = new Float64Array(w * h)
  const normalsSource = encodedNormals
  const normals =
    normalsSource !== undefined && normalsSource.length >= w * h * 3
      ? new Float32Array(w * h * 3)
      : undefined
  for (let y = 0; y < h; y++) {
    const srcRow = h - 1 - y
    for (let x = 0; x < w; x++) {
      const src = srcRow * w + x
      const raw = rawDepth01[src] ?? 1
      depth[y * w + x] =
        Number.isFinite(raw) && raw < 1
          ? linearizeDepthMeters(raw, camera.nearMeters, camera.farMeters, camera.projection)
          : Number.NaN
      if (normals !== undefined && normalsSource !== undefined) {
        const [nx, ny, nz] = contactAODecodeNormal(
          normalsSource[src * 3] ?? 0.5,
          normalsSource[src * 3 + 1] ?? 0.5,
          normalsSource[src * 3 + 2] ?? 0,
        )
        normals[(y * w + x) * 3] = nx
        normals[(y * w + x) * 3 + 1] = ny
        normals[(y * w + x) * 3 + 2] = nz
      }
    }
  }
  return {
    width: w,
    height: h,
    depthMeters: depth,
    ...(normals !== undefined ? { normalsViewForward: normals } : {}),
  }
}

export interface ContactAOGpuFieldInput extends ContactAOGpuBufferCamera {
  readonly rawDepth01: ArrayLike<number>
  /** GL bottom-up `n*0.5+0.5` encoded normals, 3 floats per texel. */
  readonly encodedNormals?: ArrayLike<number>
  readonly width: number
  readonly height: number
  readonly resolved: ResolvedContactAO
}

/**
 * Headless CPU instruction mirror of the GLSL `contactAOScreenAO` walk
 * (default 8 directions × 4 steps, top-left UV, nearest texel reads,
 * `floor(p+0.5)` rounding, cliff-break, `sqrt(1-adjusted²)`,
 * `mix(1, raw, aoStrength)`). Operates on GL bottom-up raw depth01 and
 * encoded normals so tests can pin CPU↔GLSL field parity on synthetic
 * buffers without a WebGL context. Returns **GL bottom-up** factors;
 * flip rows when comparing to top-left CPU `computeContactAOField`.
 */
export function contactAOScreenAOMirror(
  input: ContactAOGpuFieldInput,
): ContactAOFieldResult {
  const w = Math.max(0, Math.floor(input.width))
  const h = Math.max(0, Math.floor(input.height))
  const factors = new Float32Array(w * h).fill(1)
  if (w === 0 || h === 0 || input.rawDepth01.length < w * h) {
    return { width: w, height: h, factors, diagnostics: [CONTACT_AO_GRID_INVALID] }
  }
  const grid = contactAOGridFromGpuBuffers(
    input.rawDepth01,
    input.encodedNormals,
    w,
    h,
    input,
  )
  const camera: ContactAOCameraParams = input
  const resolved = input.resolved
  const angles = compassAngles(8)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const centerDepth = depthAt(grid, x, y)
      if (centerDepth === null) continue
      const normalDiag = new Set<string>()
      const centerNormal = normalAt(grid, x, y, normalDiag)
      const worldPerPixel = contactAOWorldPerPixelAtDepth(centerDepth, camera)
      if (!Number.isFinite(worldPerPixel) || !(worldPerPixel > 0)) continue
      const centerPos = contactAOViewPosition(x, y, centerDepth, camera, w, h)
      if (centerPos === null) continue
      const radiusPixels = resolved.radiusMeters / worldPerPixel
      const centerRounded = [Math.floor(x + 0.5), Math.floor(y + 0.5)]
      let visibilitySum = 0
      for (const angle of angles) {
        const dirX = Math.cos(angle)
        const dirY = Math.sin(angle)
        let prevDepth = centerDepth
        let prevPixelX = x
        let prevPixelY = y
        let lastSampleX = -1
        let lastSampleY = -1
        let horizonSin = -1
        for (let step = 1; step <= 4; step++) {
          const distPx = (step / 4) * radiusPixels
          const sampleX = Math.floor(x + dirX * distPx + 0.5)
          const sampleY = Math.floor(y + dirY * distPx + 0.5)
          if (
            (sampleX === lastSampleX && sampleY === lastSampleY) ||
            (sampleX === centerRounded[0] && sampleY === centerRounded[1])
          ) {
            continue
          }
          lastSampleX = sampleX
          lastSampleY = sampleY
          const sampleUvX = (sampleX + 0.5) / w
          const sampleUvY = (sampleY + 0.5) / h
          if (sampleUvX < 0 || sampleUvX > 1 || sampleUvY < 0 || sampleUvY > 1) break
          const sampleDepth = depthAt(grid, sampleX, sampleY)
          if (sampleDepth === null) break
          const lateralStep =
            Math.hypot(sampleX - prevPixelX, sampleY - prevPixelY) * worldPerPixel
          const allowance =
            resolved.edgeToleranceMeters + resolved.edgeSlopeAllowance * lateralStep
          if (Math.abs(sampleDepth - prevDepth) > allowance) break
          const samplePos = contactAOViewPosition(sampleX, sampleY, sampleDepth, camera, w, h)
          if (samplePos === null) break
          const sinElev = contactAOHorizonSinMirror(centerPos, samplePos, centerNormal)
          if (sinElev > horizonSin) horizonSin = sinElev
          prevDepth = sampleDepth
          prevPixelX = sampleX
          prevPixelY = sampleY
        }
        const adjusted = Math.min(1, Math.max(0, horizonSin - resolved.horizonBias))
        visibilitySum += Math.sqrt(Math.max(0, 1 - adjusted * adjusted))
      }
      const raw = visibilitySum / 8
      // Store back in GL bottom-up row order (matching texture2D reads).
      factors[(h - 1 - y) * w + x] = Math.min(
        1,
        Math.max(0, 1 - resolved.aoStrength * (1 - raw)),
      )
    }
  }
  return {
    width: w,
    height: h,
    factors,
    diagnostics: [],
  }
}

function contactAOHorizonSinMirror(
  centerPos: readonly [number, number, number],
  samplePos: readonly [number, number, number],
  centerNormal: Vec3,
): number {
  const vx = samplePos[0] - centerPos[0]
  const vy = samplePos[1] - centerPos[1]
  const vz = samplePos[2] - centerPos[2]
  const len = Math.hypot(vx, vy, vz)
  if (len <= 1e-12) return -1
  return (vx * centerNormal[0] + vy * centerNormal[1] + vz * centerNormal[2]) / len
}

export interface ContactAOCliffRejectingUpsampleInput {
  /** Half-res strength-applied AO factors, top-left row-major. */
  readonly factors: ArrayLike<number>
  /** Half-res linear meters depth, top-left row-major (empty: NaN/negative). */
  readonly depthMeters: ArrayLike<number>
  readonly width: number
  readonly height: number
  readonly targetWidth: number
  readonly targetHeight: number
  readonly camera: ContactAOCameraParams
  readonly resolved: ResolvedContactAO
}

/**
 * Optional full-res upsample of a half-res AO field with depth-cliff
 * rejection: bilinear weights are applied only to neighbor texels whose
 * depth stays within `edgeToleranceMeters + edgeSlopeAllowance · lateralStep`
 * of the nearest center texel; rejected neighbors substitute the center
 * factor. Plain bilinear upsampling would bleed AO across a silhouette
 * and void the no-halo rule (evidence 3.9 §3, 3.25). The default host path
 * uses `NearestFilter` only (also cliff-safe).
 */
export function contactAOCliffRejectingUpsample(
  input: ContactAOCliffRejectingUpsampleInput,
): Float32Array {
  const w = Math.max(0, Math.floor(input.width))
  const h = Math.max(0, Math.floor(input.height))
  const tw = Math.max(0, Math.floor(input.targetWidth))
  const th = Math.max(0, Math.floor(input.targetHeight))
  const out = new Float32Array(tw * th).fill(1)
  if (w === 0 || h === 0 || tw === 0 || th === 0) return out
  if (input.factors.length < w * h || input.depthMeters.length < w * h) return out
  const clamp = (v: number, max: number): number => Math.min(max - 1, Math.max(0, v))
  for (let fy = 0; fy < th; fy++) {
    for (let fx = 0; fx < tw; fx++) {
      const sx = ((fx + 0.5) * w) / tw - 0.5
      const sy = ((fy + 0.5) * h) / th - 0.5
      const bx = clamp(Math.round(sx), w)
      const by = clamp(Math.round(sy), h)
      const baseIndex = by * w + bx
      const baseFactor = input.factors[baseIndex] ?? 1
      const baseDepth = input.depthMeters[baseIndex]
      if (baseDepth === undefined || !Number.isFinite(baseDepth) || baseDepth < 0) {
        out[fy * tw + fx] = 1
        continue
      }
      const worldPerPixel = contactAOWorldPerPixelAtDepth(baseDepth, input.camera)
      if (!Number.isFinite(worldPerPixel) || !(worldPerPixel > 0)) {
        out[fy * tw + fx] = baseFactor
        continue
      }
      const x0 = clamp(Math.floor(sx), w)
      const y0 = clamp(Math.floor(sy), h)
      const x1 = clamp(x0 + 1, w)
      const y1 = clamp(y0 + 1, h)
      const wx = Math.min(1, Math.max(0, sx - Math.floor(sx)))
      const wy = Math.min(1, Math.max(0, sy - Math.floor(sy)))
      const taps: Array<{ x: number; y: number; weight: number }> = [
        { x: x0, y: y0, weight: (1 - wx) * (1 - wy) },
        { x: x1, y: y0, weight: wx * (1 - wy) },
        { x: x0, y: y1, weight: (1 - wx) * wy },
        { x: x1, y: y1, weight: wx * wy },
      ]
      let sum = 0
      let weightSum = 0
      for (const tap of taps) {
        if (tap.weight <= 0) continue
        const idx = tap.y * w + tap.x
        const d = input.depthMeters[idx]
        const lateralStep = Math.hypot(tap.x - bx, tap.y - by) * worldPerPixel
        const allowance =
          input.resolved.edgeToleranceMeters +
          input.resolved.edgeSlopeAllowance * lateralStep
        if (d === undefined || !Number.isFinite(d) || d < 0 || Math.abs(d - baseDepth) > allowance) {
          continue // depth cliff or empty: substitute the nearest center factor
        }
        sum += (input.factors[idx] ?? 1) * tap.weight
        weightSum += tap.weight
      }
      out[fy * tw + fx] = weightSum > 0 ? Math.min(1, Math.max(0, sum / weightSum)) : baseFactor
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// GLSL mirror (inserted into the dithered fragment shader by the wiring
// owner; CPU/GLSL parity for the default 8-direction × 4-step walks —
// the host compiles the default-count instantiation, see evidence 3.9)
// ---------------------------------------------------------------------------

/**
 * GLSL mirror of the pure helpers and the default-walk horizon loop.
 * Mirrors {@link linearizeDepthMeters}, {@link composeAmbientOcclusionFactor}
 * (ambientStrength-weighted minimum — never a product; per-source
 * enable flags gate each alias, R09 wiring F1) and the
 * contact visibility formula of {@link contactShadowPixel}. The
 * screen loop ({@code contactAOScreenAO}) samples host-owned
 * half-res depth/normal targets with texel-offset taps at fixed
 * 8-direction × 4-step fractions, the same cliff-break edge rule
 * (tolerance + slope allowance · lateral step), and nearest texel
 * reads (no filtering across silhouettes).
 *
 * Host contract (ditheredLighting.ts declares these uniforms):
 * `uContactAOContactFactors[int]` (per typed-local slot, 1 = unaffected),
 * `uContactAODirectionalContact` (scalar), and
 * `uContactAOMaterialEnabled` (per-material 0/1 gate;
 * {@link applyContactAOToTypedGlsl} emits calls to
 * `contactAOSlotFactor(i)` / `contactAODirectionalFactor()` so a
 * material opt-out forces every contact factor to exactly 1).
 */
export const CONTACT_AO_GLSL = /* glsl */ `
float contactAOLinearDepth(float depth01, float nearMeters, float farMeters, float orthographic) {
  float d = clamp(depth01, 0.0, 1.0);
  if (orthographic > 0.5) {
    return nearMeters + d * (farMeters - nearMeters);
  }
  float invZ = mix(1.0 / nearMeters, 1.0 / farMeters, d);
  return invZ > 0.0 ? 1.0 / invZ : farMeters;
}
vec3 contactAOViewPos(vec2 pixel, float depthMeters, vec2 principalPoint, float focalPixelsY, float orthoPixelsPerMeter, float orthographic) {
  vec2 offset = pixel - principalPoint;
  if (orthographic > 0.5) {
    return vec3(offset.x / orthoPixelsPerMeter, -offset.y / orthoPixelsPerMeter, depthMeters);
  }
  float focal = max(focalPixelsY, 1e-6);
  return vec3(offset.x * depthMeters / focal, -offset.y * depthMeters / focal, depthMeters);
}
float contactAOComposeAmbientFactor(float ssaoFactor, float bakedFactor, float screenStrength, float bakedStrength, float screenEnabled, float bakedEnabled) {
  // F1: a disabled source contributes exactly 1.0 on its alias.
  float screenApplied = screenEnabled > 0.5
    ? mix(1.0, clamp(ssaoFactor, 0.0, 1.0), clamp(screenStrength, 0.0, 1.0))
    : 1.0;
  float bakedApplied = bakedEnabled > 0.5
    ? mix(1.0, clamp(bakedFactor, 0.0, 1.0), clamp(bakedStrength, 0.0, 1.0))
    : 1.0;
  return min(screenApplied, bakedApplied);
}
float contactAOSlotFactor(int slot) {
  if (uContactAOActive < 0.5) {
    return 1.0;
  }
  return mix(1.0, clamp(uContactAOContactFactors[slot], 0.0, 1.0), clamp(uContactAOMaterialEnabled, 0.0, 1.0));
}
float contactAODirectionalFactor() {
  if (uContactAOActive < 0.5) {
    return 1.0;
  }
  return mix(1.0, clamp(uContactAODirectionalContact, 0.0, 1.0), clamp(uContactAOMaterialEnabled, 0.0, 1.0));
}
float contactAOContactVisibility(float lightSin, float horizonSin, float softness) {
  float s = max(softness, 1e-6);
  return clamp(0.5 + (lightSin - horizonSin) / s, 0.0, 1.0);
}
float contactAOHorizonSin(vec3 centerPos, vec3 samplePos, vec3 centerNormal) {
  vec3 v = samplePos - centerPos;
  float len = length(v);
  if (len <= 1e-12) {
    return -1.0;
  }
  return dot(v / len, centerNormal);
}
// Screen AO walk (default 8 directions x 4 steps, mirroring the CPU
// compass walk): depthTex holds linear forward meters in .r (host
// linearizes before upload; contactAOLinearDepth is the upload-side
// mirror; -1 = empty), normalTex holds view-forward normals encoded
// *0.5+0.5. uv is TOP-LEFT normalized (host flips the fragment Y UV);
// texture2D reads flip back to GL bottom-up rows. Returns the
// strength-applied factor; empty center returns 1. The headless CPU
// instruction mirror is contactAOScreenAOMirror in contactAO.ts.
float contactAOScreenAO(
  sampler2D depthTex,
  sampler2D normalTex,
  vec2 uv,
  vec2 texelSize,
  vec2 bufferSize,
  vec2 principalPoint,
  float focalPixelsY,
  float orthoPixelsPerMeter,
  float orthographic,
  float radiusMeters,
  float horizonBias,
  float aoStrength,
  float edgeToleranceMeters,
  float edgeSlopeAllowance
) {
  vec2 texUv = vec2(uv.x, 1.0 - uv.y);
  float centerDepth = texture2D(depthTex, texUv).r;
  if (!(centerDepth >= 0.0) || centerDepth != centerDepth) {
    return 1.0;
  }
  vec3 centerNormal = texture2D(normalTex, texUv).rgb * 2.0 - 1.0;
  float nLen = length(centerNormal);
  centerNormal = nLen > 1e-12 ? centerNormal / nLen : vec3(0.0, 0.0, -1.0);
  if (centerNormal.z > 0.0) {
    centerNormal = -centerNormal;
  }
  float worldPerPixel = orthographic > 0.5
    ? 1.0 / max(orthoPixelsPerMeter, 1e-6)
    : centerDepth / max(focalPixelsY, 1e-6);
  if (!(worldPerPixel > 0.0)) {
    return 1.0;
  }
  vec2 centerPixel = uv * bufferSize - 0.5;
  vec3 centerPos = contactAOViewPos(centerPixel, centerDepth, principalPoint, focalPixelsY, orthoPixelsPerMeter, orthographic);
  float radiusPixels = radiusMeters / worldPerPixel;
  float visibilitySum = 0.0;
  for (int dirIndex = 0; dirIndex < 8; dirIndex++) {
    float angle = float(dirIndex) * 6.28318530718 / 8.0;
    vec2 dir = vec2(cos(angle), sin(angle));
    float prevDepth = centerDepth;
    vec2 prevPixel = centerPixel;
    vec2 lastSample = vec2(-1.0, -1.0);
    float horizonSin = -1.0;
    for (int step = 1; step <= 4; step++) {
      float distPx = float(step) / 4.0 * radiusPixels;
      vec2 samplePixel = floor(centerPixel + dir * distPx + 0.5);
      if (samplePixel == lastSample || samplePixel == floor(centerPixel + 0.5)) {
        continue;
      }
      lastSample = samplePixel;
      vec2 sampleUv = (samplePixel + 0.5) / bufferSize;
      if (sampleUv.x < 0.0 || sampleUv.x > 1.0 || sampleUv.y < 0.0 || sampleUv.y > 1.0) {
        break;
      }
      float sampleDepth = texture2D(depthTex, vec2(sampleUv.x, 1.0 - sampleUv.y)).r;
      if (!(sampleDepth >= 0.0) || sampleDepth != sampleDepth) {
        break;
      }
      float lateralStep = length(samplePixel - prevPixel) * worldPerPixel;
      float allowance = edgeToleranceMeters + edgeSlopeAllowance * lateralStep;
      if (abs(sampleDepth - prevDepth) > allowance) {
        break;
      }
      vec3 samplePos = contactAOViewPos(samplePixel, sampleDepth, principalPoint, focalPixelsY, orthoPixelsPerMeter, orthographic);
      horizonSin = max(horizonSin, contactAOHorizonSin(centerPos, samplePos, centerNormal));
      prevDepth = sampleDepth;
      prevPixel = samplePixel;
    }
    float adjusted = clamp(horizonSin - horizonBias, 0.0, 1.0);
    visibilitySum += sqrt(max(0.0, 1.0 - adjusted * adjusted));
  }
  float raw = visibilitySum / 8.0;
  return mix(1.0, raw, clamp(aoStrength, 0.0, 1.0));
}
// ${CONTACT_AO_SHADER_MARKER} (R09)
`

// ---------------------------------------------------------------------------
// Typed-loop contact insertion (R09 wiring, 3.25; mirrors the R08
// anchored-transform pattern of `applySpotShadowToTypedGlsl` in
// spotShadow.ts — typedLightShading.ts itself is never edited here)
// ---------------------------------------------------------------------------

/** Exact typed-point diffuse line in `typedLightShading.ts`. */
export const CONTACT_AO_TYPED_POINT_ANCHOR =
  'typedLightVec += color * (intensity * attenuation * ndl);'
/** Exact typed-spot diffuse line before the R08 shadow transform. */
export const CONTACT_AO_TYPED_SPOT_ANCHOR =
  'typedLightVec += color * (intensity * attenuation * cone * ndl);'
/** Exact typed-spot diffuse line after the R08 shadow transform. */
export const CONTACT_AO_TYPED_SPOT_SHADOWED_ANCHOR =
  'typedLightVec += color * (intensity * attenuation * cone * ndl * spotShadowVis);'
/** Exact typed-rect diffuse accumulations in `typedLightShading.ts` (×2). */
export const CONTACT_AO_TYPED_RECT_ANCHOR = 'typedLightVec += dOut;'
/** Exact typed-directional diffuse line in `typedLightShading.ts`. */
export const CONTACT_AO_TYPED_DIRECTIONAL_ANCHOR =
  'typedLightVec += uTypedDirColors[i] * (intensity * ndl);'

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

/**
 * Wire per-slot contact factors into the R03 typed-light GLSL without
 * editing `typedLightShading.ts`: each slot's **diffuse** accumulation
 * gains a `* contactAOSlotFactor(i)` factor (typed directionals use
 * the scalar `contactAODirectionalFactor()`); specular accumulations
 * are left verbatim (contact/AO never touch specular — F-rule pinned
 * by `applyContactAO`). Accepts the spot diffuse line in either its
 * pre-shadow or post-R08-shadow form, so composing after
 * `applySpotShadowToTypedGlsl` (the host order) anchors cleanly.
 * Returns `applied: false` (input unchanged) unless every anchor
 * matches its expected count — the host tests pin `applied: true` so
 * an upstream edit fails loudly instead of silently losing contact.
 */
export function applyContactAOToTypedGlsl(glsl: string): {
  readonly glsl: string
  readonly applied: boolean
} {
  const pointCount = countOccurrences(glsl, CONTACT_AO_TYPED_POINT_ANCHOR)
  const spotCount = countOccurrences(glsl, CONTACT_AO_TYPED_SPOT_ANCHOR)
  const spotShadowedCount = countOccurrences(
    glsl,
    CONTACT_AO_TYPED_SPOT_SHADOWED_ANCHOR,
  )
  const rectCount = countOccurrences(glsl, CONTACT_AO_TYPED_RECT_ANCHOR)
  const directionalCount = countOccurrences(
    glsl,
    CONTACT_AO_TYPED_DIRECTIONAL_ANCHOR,
  )
  const spotOk =
    (spotCount === 1 && spotShadowedCount === 0) ||
    (spotCount === 0 && spotShadowedCount === 1)
  if (
    pointCount !== 1 ||
    !spotOk ||
    rectCount !== 2 ||
    directionalCount !== 1
  ) {
    return { glsl, applied: false }
  }
  let out = glsl.replace(
    CONTACT_AO_TYPED_POINT_ANCHOR,
    'typedLightVec += color * (intensity * attenuation * ndl * contactAOSlotFactor(i));',
  )
  if (spotShadowedCount === 1) {
    out = out.replace(
      CONTACT_AO_TYPED_SPOT_SHADOWED_ANCHOR,
      'typedLightVec += color * (intensity * attenuation * cone * ndl * spotShadowVis * contactAOSlotFactor(i));',
    )
  } else {
    out = out.replace(
      CONTACT_AO_TYPED_SPOT_ANCHOR,
      'typedLightVec += color * (intensity * attenuation * cone * ndl * contactAOSlotFactor(i));',
    )
  }
  out = out.split(CONTACT_AO_TYPED_RECT_ANCHOR).join(
    'typedLightVec += dOut * contactAOSlotFactor(i);',
  )
  out = out.replace(
    CONTACT_AO_TYPED_DIRECTIONAL_ANCHOR,
    'typedLightVec += uTypedDirColors[i] * (intensity * ndl * contactAODirectionalFactor());',
  )
  return { glsl: out, applied: out !== glsl }
}
