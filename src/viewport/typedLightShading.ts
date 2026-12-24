/**
 * Typed-light shading reference (R03, lowpoly-modler-5pss.3.3).
 *
 * Pure CPU mirror of the typed-light terms in the dithered viewport
 * shader (`ditheredLighting.ts`), plus the resolver that turns R01
 * typed-light records (`src/editor/typedLights.ts`, read-only here)
 * into bounded shader slots. Per-fragment evaluation runs against the
 * surface world position/normal (and an optional world view
 * direction for specular), so it is testable headless with no GPU.
 *
 * Contracts (docs/planning/2026-12-24-cinematics/rendering.md, R03):
 * - Bounded slots: the eight-slot local budget is shared with legacy
 *   presentation points (MAX_LOCAL_LIGHT_SLOTS); typed directionals
 *   are global and get their own small bounded pool
 *   (MAX_TYPED_DIRECTIONAL_SLOTS). A light beyond budget is reported
 *   in the resolution report, never silently dropped.
 * - Spot cones use a smoothstep across the cosines of the outer and
 *   inner half-angles, with a hard-step branch when the angles are
 *   equal (GLSL `smoothstep` is undefined for equal edges).
 * - Distance falloff is the legacy linear falloff clamped to zero at
 *   range, so a typed point converted from a legacy point
 *   (`convertLegacyPointLightToTyped`) shades identically.
 * - Rectangular emitters use a fixed 2x2 sample pattern over the
 *   emitter face with weights normalised to sum to 1 (intensity is
 *   preserved, not multiplied). Constrained callers may request the
 *   reported single center approximation instead.
 * - Parented lights resolve through a caller-supplied world-matrix
 *   lookup (R02 owns animated pose evaluation; this resolver consumes
 *   whichever static/sampled matrix the caller provides). Directions
 *   and rectangle axes are normalised after the parent 3x3, so
 *   nonuniform parent scale cannot distort cone, range or emitter
 *   dimensions. An unresolved parent drops the light *with a report
 *   entry* rather than guessing world space.
 *
 * This module never mutates its inputs.
 */

import * as THREE from 'three'
import {
  MAX_LOCAL_LIGHT_SLOTS,
  type TypedLightRecord,
} from '../editor/typedLights'

export { MAX_LOCAL_LIGHT_SLOTS }

/** Shader kind codes packed into `uTypedMeta[i].x` (0 = empty slot). */
export const TYPED_LIGHT_SHADER_KIND = {
  off: 0,
  point: 1,
  spot: 2,
  directional: 3,
  rectangular: 4,
} as const
export type TypedLightShaderKind =
  (typeof TYPED_LIGHT_SHADER_KIND)[keyof typeof TYPED_LIGHT_SHADER_KIND]

/** Bounded global pool for typed directional emitters (no local slot). */
export const MAX_TYPED_DIRECTIONAL_SLOTS = 4

/** Fixed rectangular sample pattern: offsets in units of half-extent. */
export const RECTANGULAR_SAMPLE_OFFSETS: ReadonlyArray<
  readonly [number, number]
> = Object.freeze([
  [-0.5, -0.5],
  [0.5, -0.5],
  [-0.5, 0.5],
  [0.5, 0.5],
])

/** Equal weights for {@link RECTANGULAR_SAMPLE_OFFSETS}; they sum to 1. */
export const RECTANGULAR_SAMPLE_WEIGHTS: readonly number[] = Object.freeze(
  RECTANGULAR_SAMPLE_OFFSETS.map(() => 1 / RECTANGULAR_SAMPLE_OFFSETS.length),
)

export type RectangularApproximation = 'samples' | 'center'

/** A resolved local (point/spot/rectangular) typed light, world space. */
export interface ResolvedTypedLocalLight {
  readonly id: string
  readonly kind: 'point' | 'spot' | 'rectangular'
  /** Linear working-space colour. */
  readonly color: [number, number, number]
  /** World emitter centre (point/spot apex or rectangle centre). */
  readonly position: [number, number, number]
  /**
   * World unit forward (local -Z through the world rotation): spot
   * cone axis / rectangle emitting normal. Unused by points.
   */
  readonly direction: [number, number, number]
  /** World unit rectangle right axis (local +X); zero for non-rect. */
  readonly right: [number, number, number]
  /** World unit rectangle up axis (local +Y); zero for non-rect. */
  readonly up: [number, number, number]
  readonly intensity: number
  /** Finite positive cutoff range in meters. */
  readonly range: number
  /** Spot only: inner half-angle in radians within [0, outer]. */
  readonly innerAngleRadians?: number
  /** Spot only: outer half-angle in radians within [0, pi/2). */
  readonly outerAngleRadians?: number
  /** Spot only: cos(innerAngleRadians). */
  readonly cosInner?: number
  /** Spot only: cos(outerAngleRadians). */
  readonly cosOuter?: number
  /** Rectangular only: emitter width in meters. */
  readonly width?: number
  /** Rectangular only: emitter height in meters. */
  readonly height?: number
  /** Rectangular only: which approximation produced this slot. */
  readonly rectApproximation?: RectangularApproximation
  /** Authored parent binding (null = world space). */
  readonly parentNodeId: string | null
  /** True when the world pose came through a parent matrix. */
  readonly parented: boolean
}

/** A resolved global typed directional light, world space. */
export interface ResolvedTypedDirectionalLight {
  readonly id: string
  readonly kind: 'directional'
  /** Linear working-space colour. */
  readonly color: [number, number, number]
  /** World unit travel direction (local -Z through world rotation). */
  readonly direction: [number, number, number]
  readonly intensity: number
  readonly parentNodeId: string | null
  readonly parented: boolean
}

export interface TypedLightDrop {
  readonly id: string
  readonly kind: string
  readonly reason: string
}

/** Explicit accounting for every typed record a resolution consumed. */
export interface TypedLightResolutionReport {
  /** Legacy presentation points already occupying local slots. */
  readonly legacyPointCount: number
  /** Enabled local typed lights written into slots. */
  readonly slottedLocalCount: number
  /** Enabled typed directionals written into slots. */
  readonly slottedDirectionalCount: number
  /** Local lights beyond the shared budget (never silently dropped). */
  readonly droppedLocal: TypedLightDrop[]
  /** Directionals beyond the bounded pool. */
  readonly droppedDirectional: TypedLightDrop[]
  /** Parented lights whose world matrix could not be resolved. */
  readonly unresolvedParent: TypedLightDrop[]
  /** Disabled typed records (stored, no slot). */
  readonly disabledCount: number
  /** Rectangular slots using the 2x2 sampled pattern. */
  readonly rectSampledCount: number
  /** Rectangular slots using the reported center approximation. */
  readonly rectCenterCount: number
  /** Non-fatal sanitiser warnings (bad quaternion, aim fallback...). */
  readonly warnings: string[]
}

/** Column-major world matrix source (a THREE.Matrix4 or its elements). */
export type WorldMatrixSource =
  | ReadonlyArray<number>
  | { readonly elements: ReadonlyArray<number> }
  | null
  | undefined

export type WorldPositionSource =
  | { readonly x: number; readonly y: number; readonly z: number }
  | readonly [number, number, number]
  | null
  | undefined

export interface ResolveTypedLightsOptions {
  /** Legacy point lights already using the shared local budget. */
  legacyPointCount?: number
  /** World matrix (column-major) for a parent node id; null = unresolved. */
  worldMatrixForNodeId?: (nodeId: string) => WorldMatrixSource
  /** World position for an aim target node id; null = unresolved. */
  worldPositionForNodeId?: (nodeId: string) => WorldPositionSource
  /**
   * Rectangular approximation: 'samples' (fixed 2x2, default) or
   * 'center' (single center sample, reported in the report/slots).
   */
  rectApproximation?: RectangularApproximation
  /** Override the directional pool size (clamped to [0, 16]). */
  maxDirectionalSlots?: number
}

export interface ResolveTypedLightsResult {
  readonly locals: ResolvedTypedLocalLight[]
  readonly directionals: ResolvedTypedDirectionalLight[]
  readonly report: TypedLightResolutionReport
}

// ---------------------------------------------------------------------------
// Small vector helpers (tuples, meters / unit vectors)
// ---------------------------------------------------------------------------

type Vec3Tuple = [number, number, number]
type Vec3Like =
  | { readonly x: number; readonly y: number; readonly z: number }
  | readonly [number, number, number]

function toTuple(value: Vec3Like): Vec3Tuple {
  const obj = value as { readonly x?: unknown; readonly y?: unknown; readonly z?: unknown }
  if (typeof obj.x === 'number' && typeof obj.y === 'number' && typeof obj.z === 'number') {
    return [obj.x, obj.y, obj.z]
  }
  const tuple = value as readonly [number, number, number]
  return [tuple[0] ?? 0, tuple[1] ?? 0, tuple[2] ?? 0]
}

function isFiniteVec(v: readonly number[]): boolean {
  return v.every((c) => Number.isFinite(c))
}

function normalizeOr(
  v: readonly [number, number, number],
  fallback: Vec3Tuple,
): Vec3Tuple {
  const len = Math.hypot(v[0], v[1], v[2])
  if (!Number.isFinite(len) || len <= 1e-12) return [...fallback] as Vec3Tuple
  return [v[0] / len, v[1] / len, v[2] / len]
}

function dot3(a: readonly number[], b: readonly number[]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

function srgbBytesToLinear(
  color: readonly [number, number, number],
): Vec3Tuple {
  const converted = new THREE.Color().setRGB(
    color[0] / 255,
    color[1] / 255,
    color[2] / 255,
    THREE.SRGBColorSpace,
  )
  return [converted.r, converted.g, converted.b]
}

/** Rotate a vector by a unit quaternion (defensively normalised). */
function rotateByQuat(
  q: { x: number; y: number; z: number; w: number },
  v: Vec3Tuple,
): Vec3Tuple {
  const len = Math.hypot(q.x, q.y, q.z, q.w)
  if (!Number.isFinite(len) || len <= 1e-12) return [...v] as Vec3Tuple
  const x = q.x / len
  const y = q.y / len
  const z = q.z / len
  const w = q.w / len
  // v' = v + 2 * cross(q.xyz, cross(q.xyz, v) + w * v)
  const cx = y * v[2] - z * v[1] + w * v[0]
  const cy = z * v[0] - x * v[2] + w * v[1]
  const cz = x * v[1] - y * v[0] + w * v[2]
  return [
    v[0] + 2 * (y * cz - z * cy),
    v[1] + 2 * (z * cx - x * cz),
    v[2] + 2 * (x * cy - y * cx),
  ]
}

function matrixElements(
  source: WorldMatrixSource,
): readonly number[] | null {
  if (source === null || source === undefined) return null
  const elements: ReadonlyArray<number> | undefined = Array.isArray(source)
    ? (source as ReadonlyArray<number>)
    : (source as { readonly elements: ReadonlyArray<number> }).elements
  if (!elements || elements.length < 16) return null
  const slice = elements.slice(0, 16)
  return slice.every((c: number) => Number.isFinite(c)) ? slice : null
}

/** Apply a column-major 4x4 to a point; null when malformed. */
function applyMatrixPoint(
  e: readonly number[],
  p: Vec3Tuple,
): Vec3Tuple | null {
  const out: Vec3Tuple = [
    e[0]! * p[0] + e[4]! * p[1] + e[8]! * p[2] + e[12]!,
    e[1]! * p[0] + e[5]! * p[1] + e[9]! * p[2] + e[13]!,
    e[2]! * p[0] + e[6]! * p[1] + e[10]! * p[2] + e[14]!,
  ]
  return isFiniteVec(out) ? out : null
}

/** Apply only the 3x3 of a column-major matrix (no translation/scale keep). */
function applyMatrixDirection(
  e: readonly number[],
  v: Vec3Tuple,
): Vec3Tuple {
  return [
    e[0]! * v[0] + e[4]! * v[1] + e[8]! * v[2],
    e[1]! * v[0] + e[5]! * v[1] + e[9]! * v[2],
    e[2]! * v[0] + e[6]! * v[1] + e[10]! * v[2],
  ]
}

// ---------------------------------------------------------------------------
// Resolver: typed records -> bounded world-space slots
// ---------------------------------------------------------------------------

const LOCAL_FORWARD: Vec3Tuple = [0, 0, -1]
const LOCAL_RIGHT: Vec3Tuple = [1, 0, 0]
const LOCAL_UP: Vec3Tuple = [0, 1, 0]
const WORLD_FALLBACK_FORWARD: Vec3Tuple = [0, 0, -1]

/**
 * Resolve typed light records into bounded world-space slots.
 * Records keep authored order; locals fill the slots left by
 * `legacyPointCount`, and every overflow/unresolved record lands in
 * the report. Invalid numeric fields drop the record with a report
 * entry instead of producing a NaN slot (R01 validation should have
 * caught them upstream; this is defence in depth).
 */
export function resolveTypedLights(
  lights: readonly TypedLightRecord[],
  options: ResolveTypedLightsOptions = {},
): ResolveTypedLightsResult {
  const warnings: string[] = []
  const legacyPointCount = Math.max(
    0,
    Math.min(MAX_LOCAL_LIGHT_SLOTS, Math.floor(options.legacyPointCount ?? 0) || 0),
  )
  const rectMode: RectangularApproximation =
    options.rectApproximation === 'center' ? 'center' : 'samples'
  const maxDirectionals = Math.min(
    16,
    Math.max(0, Math.floor(options.maxDirectionalSlots ?? MAX_TYPED_DIRECTIONAL_SLOTS) || 0),
  )

  const locals: ResolvedTypedLocalLight[] = []
  const directionals: ResolvedTypedDirectionalLight[] = []
  const droppedLocal: TypedLightDrop[] = []
  const droppedDirectional: TypedLightDrop[] = []
  const unresolvedParent: TypedLightDrop[] = []
  let disabledCount = 0
  let rectSampledCount = 0
  let rectCenterCount = 0

  for (const light of lights) {
    if (!light.enabled) {
      disabledCount += 1
      continue
    }

    // World pose: parented lights need a resolvable matrix.
    const parentId = light.parentNodeId ?? null
    let parentElements: readonly number[] | null = null
    if (parentId !== null) {
      parentElements = matrixElements(options.worldMatrixForNodeId?.(parentId))
      if (parentElements === null) {
        unresolvedParent.push({
          id: light.id,
          kind: light.kind,
          reason: `parent matrix unresolved for "${parentId}"`,
        })
        continue
      }
    }

    const qLen = Math.hypot(
      light.rotation.x, light.rotation.y, light.rotation.z, light.rotation.w,
    )
    if (!Number.isFinite(qLen) || qLen <= 1e-12) {
      warnings.push(`light "${light.id}": non-finite rotation, identity used`)
    }
    const localPosition = toTuple(light.position)
    if (!isFiniteVec(localPosition)) {
      droppedLocal.push({ id: light.id, kind: light.kind, reason: 'non-finite position' })
      continue
    }
    const position = parentElements
      ? applyMatrixPoint(parentElements, localPosition)
      : localPosition
    if (position === null) {
      droppedLocal.push({ id: light.id, kind: light.kind, reason: 'non-finite world position' })
      continue
    }

    const worldAxis = (axis: Vec3Tuple, fallback: Vec3Tuple): Vec3Tuple => {
      const rotated = rotateByQuat(light.rotation, axis)
      const throughParent = parentElements
        ? applyMatrixDirection(parentElements, rotated)
        : rotated
      return normalizeOr(throughParent, fallback)
    }
    let direction = worldAxis(LOCAL_FORWARD, WORLD_FALLBACK_FORWARD)
    const right = worldAxis(LOCAL_RIGHT, [1, 0, 0])
    const up = worldAxis(LOCAL_UP, [0, 1, 0])

    // Aim (free rotation fallback): only direction-bearing kinds aim.
    if (
      light.aimTargetNodeId !== undefined &&
      light.aimTargetNodeId !== null &&
      light.kind !== 'point'
    ) {
      const target = options.worldPositionForNodeId?.(light.aimTargetNodeId)
      let aimed: Vec3Tuple | null = null
      if (target !== undefined && target !== null) {
        const targetPos = toTuple(target)
        // aimOffset has no parent-of-target chain here (R02 owns that);
        // it is applied as a world offset and reported.
        const offset = light.aimOffset ? toTuple(light.aimOffset) : ([0, 0, 0] as Vec3Tuple)
        aimed = [
          targetPos[0] + offset[0],
          targetPos[1] + offset[1],
          targetPos[2] + offset[2],
        ]
      }
      if (aimed === null || !isFiniteVec(aimed)) {
        warnings.push(
          `light "${light.id}": aim target "${light.aimTargetNodeId}" unresolved, free rotation used`,
        )
      } else {
        const toAim: Vec3Tuple = [
          aimed[0] - position[0],
          aimed[1] - position[1],
          aimed[2] - position[2],
        ]
        if (Math.hypot(...toAim) <= 1e-12) {
          warnings.push(`light "${light.id}": aim direction is zero, free rotation used`)
        } else {
          direction = normalizeOr(toAim, direction)
          if (light.aimOffset !== undefined) {
            warnings.push(
              `light "${light.id}": aimOffset applied as world offset (parent-chain aim is R02)`,
            )
          }
        }
      }
    }

    const intensity =
      Number.isFinite(light.intensity) && light.intensity > 0 ? light.intensity : 0
    if (!(light.intensity >= 0) || !Number.isFinite(light.intensity)) {
      warnings.push(`light "${light.id}": invalid intensity clamped to 0`)
    }
    const color = srgbBytesToLinear(light.color)
    const parented = parentId !== null

    if (light.kind === 'directional') {
      if (directionals.length >= maxDirectionals) {
        droppedDirectional.push({
          id: light.id,
          kind: light.kind,
          reason: `directional pool full (${maxDirectionals})`,
        })
        continue
      }
      directionals.push({
        id: light.id,
        kind: 'directional',
        color,
        direction,
        intensity,
        parentNodeId: parentId,
        parented,
      })
      continue
    }

    // Local kinds share the legacy budget.
    if (legacyPointCount + locals.length >= MAX_LOCAL_LIGHT_SLOTS) {
      droppedLocal.push({
        id: light.id,
        kind: light.kind,
        reason: `local slot budget exceeded (${MAX_LOCAL_LIGHT_SLOTS} incl. ${legacyPointCount} legacy)`,
      })
      continue
    }
    const range = (light as { range?: number }).range
    if (range === undefined || !Number.isFinite(range) || range <= 0) {
      droppedLocal.push({ id: light.id, kind: light.kind, reason: 'invalid range' })
      continue
    }

    if (light.kind === 'point') {
      locals.push({
        id: light.id, kind: 'point', color, position, direction: [0, 0, -1],
        right: [0, 0, 0], up: [0, 0, 0], intensity, range, parentNodeId: parentId, parented,
      })
    } else if (light.kind === 'spot') {
      const outerDeg = Math.min(
        89.999999,
        Math.max(0, Number.isFinite(light.outerAngleDegrees) ? light.outerAngleDegrees : 0),
      )
      const innerDeg = Math.min(
        outerDeg,
        Math.max(0, Number.isFinite(light.innerAngleDegrees) ? light.innerAngleDegrees : 0),
      )
      const inner = (innerDeg * Math.PI) / 180
      const outer = (outerDeg * Math.PI) / 180
      locals.push({
        id: light.id, kind: 'spot', color, position, direction,
        right: [0, 0, 0], up: [0, 0, 0], intensity, range,
        innerAngleRadians: inner, outerAngleRadians: outer,
        cosInner: Math.cos(inner), cosOuter: Math.cos(outer),
        parentNodeId: parentId, parented,
      })
    } else {
      // rectangular
      if (
        !Number.isFinite(light.width) || light.width <= 0 ||
        !Number.isFinite(light.height) || light.height <= 0
      ) {
        droppedLocal.push({ id: light.id, kind: light.kind, reason: 'invalid emitter size' })
        continue
      }
      if (rectMode === 'center') rectCenterCount += 1
      else rectSampledCount += 1
      locals.push({
        id: light.id, kind: 'rectangular', color, position, direction, right, up,
        intensity, range, width: light.width, height: light.height,
        rectApproximation: rectMode, parentNodeId: parentId, parented,
      })
    }
  }

  return {
    locals,
    directionals,
    report: {
      legacyPointCount,
      slottedLocalCount: locals.length,
      slottedDirectionalCount: directionals.length,
      droppedLocal,
      droppedDirectional,
      unresolvedParent,
      disabledCount,
      rectSampledCount,
      rectCenterCount,
      warnings,
    },
  }
}

// ---------------------------------------------------------------------------
// CPU per-fragment reference evaluation (world space)
// ---------------------------------------------------------------------------

/** GLSL `smoothstep(0,1,x)` mirror. */
export function smoothstepUnit(value: number): number {
  const t = Math.min(1, Math.max(0, value))
  return t * t * (3 - 2 * t)
}

/**
 * Spot cone weight from the cosine of the angle between the light
 * forward axis and the direction to the fragment. Smoothstep across
 * cosines (outer -> inner); equal inner/outer takes the hard-step
 * branch (`cosTheta >= cosInner`), matching the shader. A swapped
 * pair (invalid input) also takes the step branch defensively.
 */
export function spotConeWeight(
  cosTheta: number,
  cosInner: number,
  cosOuter: number,
): number {
  if (!Number.isFinite(cosTheta)) return 0
  if (!(cosInner > cosOuter)) {
    return cosTheta >= cosInner ? 1 : 0
  }
  return smoothstepUnit((cosTheta - cosOuter) / (cosInner - cosOuter))
}

/**
 * Legacy linear range attenuation, exactly as the point-light shader
 * and `pointLightDiffuseTerm`: `clamp(1 - dist / max(range, 1e-4))`.
 */
export function typedLightRangeAttenuation(distance: number, range: number): number {
  if (!Number.isFinite(distance)) return 0
  const safeRange = Number.isFinite(range) ? Math.max(range, 0.0001) : 0.0001
  return Math.min(1, Math.max(0, 1 - distance / safeRange))
}

export interface TypedLightFragment {
  /** World surface position in meters. */
  readonly position: Vec3Like
  /** World surface normal (normalised defensively; zero -> no response). */
  readonly normal: Vec3Like
  /** World direction from surface to camera; omitted/zero -> no specular. */
  readonly viewDirection?: Vec3Like
}

export interface TypedLightMaterial {
  /** Physical metallic factor in [0,1]; defaults to matte 0. */
  readonly metallic?: number
  /** Physical roughness factor in [0,1]; defaults to rough 1. */
  readonly roughness?: number
  /** Linear base colour used to tint specular (defaults white). */
  readonly baseColor?: readonly [number, number, number]
}

export interface TypedLightContribution {
  /** Diffuse irradiance term (colour * intensity * weights), pre-albedo. */
  readonly diffuse: [number, number, number]
  /** Specular term (pre-albedo), tinted like the shader's specColor. */
  readonly specular: [number, number, number]
  /** Range attenuation (weighted mean for sampled rectangles; 1 for directional). */
  readonly attenuation: number
  /** Cone/emitter-facing weight (weighted mean for rectangles; 1 for points). */
  readonly coneWeight: number
  /** Clamped dot(normal, direction-to-light) at the (center) sample. */
  readonly ndl: number
  /** Distance to the emitter center (Infinity for directionals). */
  readonly distance: number
  /** Samples averaged for this contribution (1 except sampled rectangles). */
  readonly sampleCount: number
}

const ZERO_CONTRIBUTION: TypedLightContribution = {
  diffuse: [0, 0, 0],
  specular: [0, 0, 0],
  attenuation: 0,
  coneWeight: 0,
  ndl: 0,
  distance: 0,
  sampleCount: 1,
}

function materialFactors(material: TypedLightMaterial): {
  metallic: number
  shininess: number
  specColor: Vec3Tuple
} {
  const metallic =
    material.metallic !== undefined && Number.isFinite(material.metallic)
      ? Math.min(1, Math.max(0, material.metallic))
      : 0
  const roughness =
    material.roughness !== undefined && Number.isFinite(material.roughness)
      ? Math.min(1, Math.max(0, material.roughness))
      : 1
  const base = material.baseColor ?? [1, 1, 1]
  return {
    metallic,
    shininess: 8 + (128 - 8) * (1 - roughness),
    specColor: [
      1 + (base[0] - 1) * 0.85,
      1 + (base[1] - 1) * 0.85,
      1 + (base[2] - 1) * 0.85,
    ],
  }
}

function specularTerm(
  normal: Vec3Tuple,
  toLight: Vec3Tuple,
  viewDirection: Vec3Tuple,
  factors: ReturnType<typeof materialFactors>,
  color: Vec3Tuple,
  scale: number,
): Vec3Tuple {
  if (factors.metallic <= 0 || scale <= 0) return [0, 0, 0]
  const half: Vec3Tuple = [
    toLight[0] + viewDirection[0],
    toLight[1] + viewDirection[1],
    toLight[2] + viewDirection[2],
  ]
  const halfLen = Math.hypot(...half)
  if (!Number.isFinite(halfLen) || halfLen <= 1e-12) return [0, 0, 0]
  const ndh = Math.max(
    0,
    (normal[0] * half[0] + normal[1] * half[1] + normal[2] * half[2]) / halfLen,
  )
  const spec = Math.pow(ndh, factors.shininess) * factors.metallic * 1.2 * scale
  return [
    factors.specColor[0] * color[0] * spec,
    factors.specColor[1] * color[1] * spec,
    factors.specColor[2] * color[2] * spec,
  ]
}

/**
 * One local-light sample point contribution driver: direction to the
 * sample, legacy attenuation, clamped Lambert. Returns null weights
 * when the fragment cannot respond (zero normal handled by caller).
 */
function sampleWeights(
  fragmentPos: Vec3Tuple,
  normal: Vec3Tuple,
  samplePos: Vec3Tuple,
  range: number,
): { attenuation: number; ndl: number; toLight: Vec3Tuple; distance: number } {
  const toSample: Vec3Tuple = [
    samplePos[0] - fragmentPos[0],
    samplePos[1] - fragmentPos[1],
    samplePos[2] - fragmentPos[2],
  ]
  const dist = Math.hypot(...toSample)
  const attenuation = typedLightRangeAttenuation(dist, range)
  // Legacy zero-distance guard: world +Y, keeping the center finite.
  const toLight: Vec3Tuple =
    dist > 0.000001
      ? [toSample[0] / dist, toSample[1] / dist, toSample[2] / dist]
      : [0, 1, 0]
  const ndl = Math.min(1, Math.max(0, dot3(normal, toLight)))
  return { attenuation, ndl, toLight, distance: dist }
}

/** Evaluate one resolved local typed light at a fragment (world space). */
export function evaluateTypedLocalLight(
  slot: ResolvedTypedLocalLight,
  fragment: TypedLightFragment,
  material: TypedLightMaterial = {},
): TypedLightContribution {
  const position = toTuple(fragment.position)
  const normalRaw = toTuple(fragment.normal)
  if (!isFiniteVec(position)) return { ...ZERO_CONTRIBUTION }
  const normalLen = Math.hypot(...normalRaw)
  if (!Number.isFinite(normalLen) || normalLen <= 1e-12) {
    return { ...ZERO_CONTRIBUTION }
  }
  const normal = normalizeOr(normalRaw, [0, 1, 0])
  const viewRaw = fragment.viewDirection ? toTuple(fragment.viewDirection) : null
  const viewDirection: Vec3Tuple =
    viewRaw && isFiniteVec(viewRaw)
      ? normalizeOr(viewRaw, [0, 0, 0])
      : [0, 0, 0]
  const hasView = Math.hypot(...viewDirection) > 0
  const factors = materialFactors(material)

  if (!(slot.intensity > 0)) {
    return { ...ZERO_CONTRIBUTION, sampleCount: slot.kind === 'rectangular' && slot.rectApproximation === 'samples' ? RECTANGULAR_SAMPLE_OFFSETS.length : 1 }
  }

  if (slot.kind === 'rectangular') {
    const halfWidth = (slot.width ?? 0) / 2
    const halfHeight = (slot.height ?? 0) / 2
    const emitterNormal = normalizeOr(slot.direction, [0, 0, -1])
    const samples: Array<{ offset: readonly [number, number]; weight: number }> =
      slot.rectApproximation === 'center'
        ? [{ offset: [0, 0], weight: 1 }]
        : RECTANGULAR_SAMPLE_OFFSETS.map((offset, i) => ({
            offset,
            weight: RECTANGULAR_SAMPLE_WEIGHTS[i]!,
          }))
    const diffuse: Vec3Tuple = [0, 0, 0]
    const specular: Vec3Tuple = [0, 0, 0]
    let attenuationSum = 0
    let facingSum = 0
    let centerNdl = 0
    let centerDistance = 0
    for (const sample of samples) {
      const samplePos: Vec3Tuple = [
        slot.position[0] + slot.right[0] * sample.offset[0] * halfWidth + slot.up[0] * sample.offset[1] * halfHeight,
        slot.position[1] + slot.right[1] * sample.offset[0] * halfWidth + slot.up[1] * sample.offset[1] * halfHeight,
        slot.position[2] + slot.right[2] * sample.offset[0] * halfWidth + slot.up[2] * sample.offset[1] * halfHeight,
      ]
      const w = sampleWeights(position, normal, samplePos, slot.range)
      // Emitter hemisphere (rear rejection): the face emits along its
      // normal; a fragment behind the emitter plane gets nothing.
      const toFrag: Vec3Tuple = [
        position[0] - samplePos[0],
        position[1] - samplePos[1],
        position[2] - samplePos[2],
      ]
      const toFragLen = Math.hypot(...toFrag)
      const facing =
        toFragLen > 1e-12
          ? Math.max(0, dot3(emitterNormal, [
              toFrag[0] / toFragLen, toFrag[1] / toFragLen, toFrag[2] / toFragLen,
            ]))
          : 1
      const scale =
        slot.intensity * w.attenuation * w.ndl * facing * sample.weight
      for (let c = 0; c < 3; c++) diffuse[c] += slot.color[c]! * scale
      if (hasView && w.ndl > 0) {
        const s = specularTerm(
          normal, w.toLight, viewDirection, factors, slot.color,
          slot.intensity * w.attenuation * facing * sample.weight,
        )
        for (let c = 0; c < 3; c++) specular[c] += s[c]!
      }
      attenuationSum += w.attenuation * sample.weight
      facingSum += facing * sample.weight
      if (sample.offset[0] === 0 && sample.offset[1] === 0) {
        centerNdl = w.ndl
        centerDistance = w.distance
      }
    }
    if (centerDistance === 0 && samples.length > 1) {
      const center = sampleWeights(position, normal, slot.position, slot.range)
      centerNdl = center.ndl
      centerDistance = center.distance
    }
    return {
      diffuse, specular,
      attenuation: attenuationSum,
      coneWeight: facingSum,
      ndl: centerNdl,
      distance: centerDistance,
      sampleCount: samples.length,
    }
  }

  // Point / spot: single apex sample.
  const w = sampleWeights(position, normal, slot.position, slot.range)
  let coneWeight = 1
  if (slot.kind === 'spot') {
    const toFrag: Vec3Tuple = [
      position[0] - slot.position[0],
      position[1] - slot.position[1],
      position[2] - slot.position[2],
    ]
    const dist = Math.hypot(...toFrag)
    // At the apex the direction is undefined; treat it as on-axis so
    // the center response stays finite (legacy +Y guard gives ndl).
    const cosTheta =
      dist > 1e-6
        ? dot3(
            [toFrag[0] / dist, toFrag[1] / dist, toFrag[2] / dist],
            normalizeOr(slot.direction, [0, 0, -1]),
          )
        : 1
    coneWeight = spotConeWeight(
      cosTheta,
      slot.cosInner ?? 1,
      slot.cosOuter ?? 1,
    )
  }
  if (w.ndl <= 0 || w.attenuation <= 0 || coneWeight <= 0) {
    return {
      diffuse: [0, 0, 0], specular: [0, 0, 0],
      attenuation: w.attenuation, coneWeight, ndl: w.ndl,
      distance: w.distance, sampleCount: 1,
    }
  }
  const scale = slot.intensity * w.attenuation * coneWeight * w.ndl
  const specular = hasView
    ? specularTerm(normal, w.toLight, viewDirection, factors, slot.color,
        slot.intensity * w.attenuation * coneWeight)
    : ([0, 0, 0] as Vec3Tuple)
  return {
    diffuse: [
      slot.color[0] * scale,
      slot.color[1] * scale,
      slot.color[2] * scale,
    ],
    specular,
    attenuation: w.attenuation,
    coneWeight,
    ndl: w.ndl,
    distance: w.distance,
    sampleCount: 1,
  }
}

/** Evaluate one resolved typed directional light at a fragment. */
export function evaluateTypedDirectionalLight(
  slot: ResolvedTypedDirectionalLight,
  fragment: TypedLightFragment,
  material: TypedLightMaterial = {},
): TypedLightContribution {
  const normalRaw = toTuple(fragment.normal)
  const normalLen = Math.hypot(...normalRaw)
  const base: TypedLightContribution = {
    diffuse: [0, 0, 0], specular: [0, 0, 0],
    attenuation: 1, coneWeight: 1, ndl: 0,
    distance: Number.POSITIVE_INFINITY, sampleCount: 1,
  }
  if (!Number.isFinite(normalLen) || normalLen <= 1e-12 || !(slot.intensity > 0)) {
    return base
  }
  const normal = normalizeOr(normalRaw, [0, 1, 0])
  const travel = normalizeOr(slot.direction, [0, 0, -1])
  const toLight: Vec3Tuple = [-travel[0], -travel[1], -travel[2]]
  const ndl = Math.min(1, Math.max(0, dot3(normal, toLight)))
  if (ndl <= 0) return base
  const factors = materialFactors(material)
  const viewRaw = fragment.viewDirection ? toTuple(fragment.viewDirection) : null
  const viewDirection: Vec3Tuple =
    viewRaw && isFiniteVec(viewRaw) ? normalizeOr(viewRaw, [0, 0, 0]) : [0, 0, 0]
  const specular =
    Math.hypot(...viewDirection) > 0
      ? specularTerm(normal, toLight, viewDirection, factors, slot.color, slot.intensity)
      : ([0, 0, 0] as Vec3Tuple)
  const scale = slot.intensity * ndl
  return {
    ...base,
    diffuse: [slot.color[0] * scale, slot.color[1] * scale, slot.color[2] * scale],
    specular,
    ndl,
  }
}

export interface TypedLightAggregate {
  /** Summed diffuse irradiance (pre-albedo); emissive is added separately. */
  readonly diffuse: [number, number, number]
  /** Summed specular (pre-albedo; tint already applied). */
  readonly specular: [number, number, number]
  readonly contributions: TypedLightContribution[]
}

/** Sum every resolved typed light at one fragment. */
export function evaluateTypedLights(
  slots: {
    readonly locals?: readonly ResolvedTypedLocalLight[]
    readonly directionals?: readonly ResolvedTypedDirectionalLight[]
  },
  fragment: TypedLightFragment,
  material: TypedLightMaterial = {},
): TypedLightAggregate {
  const diffuse: Vec3Tuple = [0, 0, 0]
  const specular: Vec3Tuple = [0, 0, 0]
  const contributions: TypedLightContribution[] = []
  for (const slot of slots.locals ?? []) {
    const c = evaluateTypedLocalLight(slot, fragment, material)
    contributions.push(c)
    for (let i = 0; i < 3; i++) {
      diffuse[i] += c.diffuse[i]!
      specular[i] += c.specular[i]!
    }
  }
  for (const slot of slots.directionals ?? []) {
    const c = evaluateTypedDirectionalLight(slot, fragment, material)
    contributions.push(c)
    for (let i = 0; i < 3; i++) {
      diffuse[i] += c.diffuse[i]!
      specular[i] += c.specular[i]!
    }
  }
  return { diffuse, specular, contributions }
}

/**
 * Final surface colour for the typed-light terms, mirroring the
 * shader's last line: `albedo * (1 - 0.8*metallic) * diffuse +
 * specular + emissive`. Emission is added after lighting and is
 * therefore independent of every light (including no lights).
 */
export function shadeWithTypedLights(
  surface: {
    readonly albedo: readonly [number, number, number]
    readonly emissive?: readonly [number, number, number]
  },
  slots: Parameters<typeof evaluateTypedLights>[0],
  fragment: TypedLightFragment,
  material: TypedLightMaterial = {},
): [number, number, number] {
  const aggregate = evaluateTypedLights(slots, fragment, material)
  const metallic =
    material.metallic !== undefined && Number.isFinite(material.metallic)
      ? Math.min(1, Math.max(0, material.metallic))
      : 0
  const physicalDiffuseScale = 1 - 0.8 * metallic
  const emissive = surface.emissive ?? [0, 0, 0]
  return [0, 1, 2].map((c) =>
    surface.albedo[c]! * physicalDiffuseScale * aggregate.diffuse[c]! +
    aggregate.specular[c]! +
    emissive[c]!,
  ) as [number, number, number]
}

// ---------------------------------------------------------------------------
// Shader budget / WebGL limit validation
// ---------------------------------------------------------------------------

/**
 * Uniform vectors per typed local slot. Each array element (vec3 or
 * vec4) occupies one uniform vector: color, position, direction,
 * right, up, params, meta = 7 vectors.
 */
export const TYPED_LOCAL_UNIFORM_VECTORS_PER_SLOT = 7
/** Uniform vectors per typed directional slot (color/dir/params). */
export const TYPED_DIRECTIONAL_UNIFORM_VECTORS_PER_SLOT = 3
/** Uniform vectors for the legacy point arrays (color/pos/params). */
export const LEGACY_POINT_UNIFORM_VECTORS_PER_SLOT = 3

export interface TypedLightShaderBudget {
  readonly localSlots: number
  readonly directionalSlots: number
  readonly legacyPointSlots: number
  /** Vectors consumed by typed locals + typed directionals. */
  readonly typedUniformVectors: number
  /** Vectors consumed by typed + legacy point arrays. */
  readonly lightArrayUniformVectors: number
  /** Worst-case rect samples evaluated per fragment (locals all rect). */
  readonly maxRectSamplesPerFragment: number
}

export function typedLightShaderBudget(
  legacyPointSlots = MAX_LOCAL_LIGHT_SLOTS,
): TypedLightShaderBudget {
  const localSlots = MAX_LOCAL_LIGHT_SLOTS
  const directionalSlots = MAX_TYPED_DIRECTIONAL_SLOTS
  const legacy = Math.max(0, Math.min(MAX_LOCAL_LIGHT_SLOTS, Math.floor(legacyPointSlots) || 0))
  return {
    localSlots,
    directionalSlots,
    legacyPointSlots: legacy,
    typedUniformVectors:
      localSlots * TYPED_LOCAL_UNIFORM_VECTORS_PER_SLOT +
      directionalSlots * TYPED_DIRECTIONAL_UNIFORM_VECTORS_PER_SLOT,
    lightArrayUniformVectors:
      localSlots * TYPED_LOCAL_UNIFORM_VECTORS_PER_SLOT +
      directionalSlots * TYPED_DIRECTIONAL_UNIFORM_VECTORS_PER_SLOT +
      legacy * LEGACY_POINT_UNIFORM_VECTORS_PER_SLOT,
    maxRectSamplesPerFragment: localSlots * RECTANGULAR_SAMPLE_OFFSETS.length,
  }
}

export interface ShaderLimitReport {
  readonly fits: boolean
  readonly requiredUniformVectors: number
  readonly limit: number
  readonly headroom: number
  readonly exceededBy: number
  readonly warnings: string[]
}

/**
 * Validate the typed-light uniform budget against a reported
 * `MAX_FRAGMENT_UNIFORM_VECTORS` limit. `otherUniformVectors` is the
 * caller's count for the rest of the fragment shader (scalar/varying
 * uniforms outside the light arrays); the total must fit. WebGL1
 * guarantees at least 224 fragment uniform vectors; the default
 * budget (64 typed vectors) leaves the rest of the shader ample room.
 */
export function validateTypedLightShaderLimits(
  maxFragmentUniformVectors: number,
  otherUniformVectors = 0,
  budget: TypedLightShaderBudget = typedLightShaderBudget(),
): ShaderLimitReport {
  const limit =
    Number.isFinite(maxFragmentUniformVectors) && maxFragmentUniformVectors > 0
      ? Math.floor(maxFragmentUniformVectors)
      : 0
  const other =
    Number.isFinite(otherUniformVectors) && otherUniformVectors > 0
      ? Math.floor(otherUniformVectors)
      : 0
  const required = budget.typedUniformVectors + other
  const warnings: string[] = []
  if (limit <= 0) warnings.push('no positive MAX_FRAGMENT_UNIFORM_VECTORS reported')
  if (budget.maxRectSamplesPerFragment > 0) {
    warnings.push(
      `worst case ${budget.maxRectSamplesPerFragment} rectangle samples/fragment (all locals rectangular, 2x2)`,
    )
  }
  const exceededBy = Math.max(0, required - limit)
  return {
    fits: limit > 0 && exceededBy === 0,
    requiredUniformVectors: required,
    limit,
    headroom: limit - required,
    exceededBy,
    warnings,
  }
}

// ---------------------------------------------------------------------------
// GLSL snippet (inserted into the dithered fragment shader)
// ---------------------------------------------------------------------------

/**
 * GLSL helpers + rect sample function for the typed-light terms.
 * Kept here so shader tests can assert the exact source the viewport
 * material compiles; `ditheredLighting.ts` interpolates this verbatim
 * before `main()` along with the uniform declarations.
 */
export const TYPED_LIGHT_GLSL = /* glsl */ `
float typedSpotCone(float cosTheta, float cosInner, float cosOuter) {
  if (cosInner <= cosOuter) {
    return cosTheta >= cosInner ? 1.0 : 0.0;
  }
  return smoothstep(cosOuter, cosInner, cosTheta);
}
float typedRangeAttenuation(float dist, float range) {
  return clamp(1.0 - dist / max(range, 0.0001), 0.0, 1.0);
}
void typedRectSample(
  vec3 samplePos,
  vec3 emitterNormal,
  vec3 lightColor,
  float intensity,
  float range,
  float weight,
  vec3 surfaceNormalView,
  vec3 viewDir,
  float shininess,
  float metallic,
  vec3 specColor,
  out vec3 diffuseOut,
  out vec3 specOut
) {
  diffuseOut = vec3(0.0);
  specOut = vec3(0.0);
  vec3 toSample = samplePos - vWorldPosition;
  float dist = length(toSample);
  float attenuation = typedRangeAttenuation(dist, range);
  if (attenuation <= 0.0) {
    return;
  }
  vec3 toFragDir = dist > 0.000001 ? (vWorldPosition - samplePos) / dist : emitterNormal;
  float facing = clamp(dot(emitterNormal, toFragDir), 0.0, 1.0);
  if (facing <= 0.0) {
    return;
  }
  vec3 lightDirWorld = dist > 0.000001 ? toSample / dist : vec3(0.0, 1.0, 0.0);
  vec3 lightDir = normalize(mat3(viewMatrix) * lightDirWorld);
  float ndl = clamp(dot(surfaceNormalView, lightDir), 0.0, 1.0);
  if (ndl <= 0.0) {
    return;
  }
  diffuseOut = lightColor * (intensity * attenuation * facing * ndl * weight);
  if (metallic > 0.0) {
    vec3 hv = lightDir + viewDir;
    float hl = length(hv);
    if (hl > 0.000001) {
      float sp = pow(max(dot(surfaceNormalView, hv / hl), 0.0), shininess);
      specOut = specColor * (sp * metallic * 1.2) * lightColor
        * (intensity * attenuation * facing * weight);
    }
  }
}
`

/** Marker comment where the typed loop is inserted inside `main()`. */
export const TYPED_LIGHT_MAIN_MARKER = 'LOWPOLY_TYPED_LIGHTS_ACTIVE'

/**
 * GLSL typed-light accumulation for inside `main()`, after the legacy
 * point loop (needs `surfaceNormal`, `viewDir`, `shininess`,
 * `uMetallic`, `specColor` in scope). Declares `typedLightVec` and
 * `typedSpecVec`; the caller adds them to the lit colour. Empty
 * slots (kind 0) and zero intensities contribute exactly zero.
 */
export const TYPED_LIGHT_MAIN_GLSL = /* glsl */ `
  // ${TYPED_LIGHT_MAIN_MARKER} (R03): bounded typed locals + directionals.
  vec3 typedLightVec = vec3(0.0);
  vec3 typedSpecVec = vec3(0.0);
  for (int i = 0; i < ${MAX_LOCAL_LIGHT_SLOTS}; i++) {
    float kind = uTypedMeta[i].x;
    if (kind > 0.5) {
      float intensity = uTypedParams[i].x;
      if (intensity > 0.0) {
        float range = uTypedParams[i].y;
        vec3 color = uTypedColors[i];
        if (kind < 1.5) {
          vec3 toLight = uTypedPositions[i] - vWorldPosition;
          float dist = length(toLight);
          float attenuation = typedRangeAttenuation(dist, range);
          vec3 lightDirWorld = dist > 0.000001 ? toLight / dist : vec3(0.0, 1.0, 0.0);
          vec3 lightDir = normalize(mat3(viewMatrix) * lightDirWorld);
          float ndl = clamp(dot(surfaceNormal, lightDir), 0.0, 1.0);
          if (ndl > 0.0) {
            typedLightVec += color * (intensity * attenuation * ndl);
            vec3 hv = lightDir + viewDir;
            float hl = length(hv);
            if (hl > 0.000001 && uMetallic > 0.0) {
              float sp = pow(max(dot(surfaceNormal, hv / hl), 0.0), shininess);
              typedSpecVec += specColor * (sp * uMetallic * 1.2) * color
                * (intensity * attenuation);
            }
          }
        } else if (kind < 2.5) {
          vec3 toFrag = vWorldPosition - uTypedPositions[i];
          float dist = length(toFrag);
          float attenuation = typedRangeAttenuation(dist, range);
          vec3 coneDir = normalize(uTypedDirections[i]);
          vec3 fragDir = dist > 0.000001 ? toFrag / dist : coneDir;
          float cone = typedSpotCone(dot(fragDir, coneDir), uTypedParams[i].z, uTypedParams[i].w);
          vec3 lightDirWorld = dist > 0.000001 ? -fragDir : vec3(0.0, 1.0, 0.0);
          vec3 lightDir = normalize(mat3(viewMatrix) * lightDirWorld);
          float ndl = clamp(dot(surfaceNormal, lightDir), 0.0, 1.0);
          if (ndl > 0.0 && cone > 0.0) {
            typedLightVec += color * (intensity * attenuation * cone * ndl);
            vec3 hv = lightDir + viewDir;
            float hl = length(hv);
            if (hl > 0.000001 && uMetallic > 0.0) {
              float sp = pow(max(dot(surfaceNormal, hv / hl), 0.0), shininess);
              typedSpecVec += specColor * (sp * uMetallic * 1.2) * color
                * (intensity * attenuation * cone);
            }
          }
        } else {
          vec3 emitterNormal = normalize(uTypedDirections[i]);
          if (uTypedMeta[i].y > 0.5) {
            for (int j = 0; j < 4; j++) {
              float sx = (j == 1 || j == 2) ? 0.5 : -0.5;
              float sy = j >= 2 ? 0.5 : -0.5;
              vec3 samplePos = uTypedPositions[i]
                + uTypedRights[i] * (sx * uTypedParams[i].z)
                + uTypedUps[i] * (sy * uTypedParams[i].w);
              vec3 dOut;
              vec3 sOut;
              typedRectSample(samplePos, emitterNormal, color, intensity, range, 0.25,
                surfaceNormal, viewDir, shininess, uMetallic, specColor, dOut, sOut);
              typedLightVec += dOut;
              typedSpecVec += sOut;
            }
          } else {
            vec3 dOut;
            vec3 sOut;
            typedRectSample(uTypedPositions[i], emitterNormal, color, intensity, range, 1.0,
              surfaceNormal, viewDir, shininess, uMetallic, specColor, dOut, sOut);
            typedLightVec += dOut;
            typedSpecVec += sOut;
          }
        }
      }
    }
  }
  for (int i = 0; i < ${MAX_TYPED_DIRECTIONAL_SLOTS}; i++) {
    float intensity = uTypedDirParams[i].x;
    if (intensity > 0.0) {
      vec3 lightDir = normalize(-(mat3(viewMatrix) * uTypedDirDirections[i]));
      float ndl = clamp(dot(surfaceNormal, lightDir), 0.0, 1.0);
      if (ndl > 0.0) {
        typedLightVec += uTypedDirColors[i] * (intensity * ndl);
        vec3 hv = lightDir + viewDir;
        float hl = length(hv);
        if (hl > 0.000001 && uMetallic > 0.0) {
          float sp = pow(max(dot(surfaceNormal, hv / hl), 0.0), shininess);
          typedSpecVec += specColor * (sp * uMetallic * 1.2) * uTypedDirColors[i] * intensity;
        }
      }
    }
  }
`
