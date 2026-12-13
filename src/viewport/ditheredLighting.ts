/**
 * PS1-style stepped lighting for viewport model materials.
 *
 * The light has one fixed world-space direction and an ambient floor. Face
 * brightness is quantised into a few bands, and a 4x4 ordered threshold
 * alternates between adjacent bands. For a textured face the threshold cell is
 * one texel of the currently bound image: the same UVs and real width/height
 * as nearest-neighbour sampling, including the lower-left renderer origin and
 * clamped image edges. The pattern therefore sits on the painted surface and
 * moves with the model through orbit, zoom and pan.
 *
 * Solid faces have no image grid, so they use a stable local-space fallback
 * projected onto the face's dominant geometric-normal axis (the separate
 * `geometricNormal` attribute, never the lighting corner normal, so smooth
 * shading cannot wobble the dither plane). The local position is multiplied
 * per-axis by the model matrix column lengths, so the cell size is constant
 * in world units (64 cells per world unit) regardless of node scale: a
 * 40x-scaled ground box gets the same grain as a baked 40-unit mesh, while
 * the pattern stays attached to the surface through moves and rotations.
 * It is independent of the camera and display density.
 *
 * The brightest band is exactly the authored colour. When the toggle is off
 * the shader returns that authored colour directly. Rendered colours stay in
 * linear space until three's colorspace chunk converts them for output, which
 * keeps solid document sRGB records accurate in both modes.
 *
 * Opted-in grain profiles (P02 record, D02) take a separate path: the vertex
 * position and geometric normal are transformed into the committed project
 * rest frame by a per-part rest matrix (no sampled poses), projected onto the
 * dominant rest-normal plane, and thresholded on a fixed 1/64 world-unit
 * lattice shared by solid and painted faces — repainting or repacking UVs
 * cannot move the lattice. Saved bands/strength quantise the diffuse term
 * (`floor(b*x + mix(0.5, T, strength))`), and point diffuse accumulates
 * independently of the sun's quantised factor. Absent grain keeps the legacy
 * path above verbatim; `cellPx` pitch adaptation is D03.
 */

import * as THREE from 'three'
import {
  createVertexSnapState,
  VERTEX_SNAP_GLSL,
  VERTEX_SNAP_SHADER_MARKER,
  type VertexSnapState,
} from './vertexSnap'
import {
  MAX_POINT_LIGHTS,
  type GrainRecord,
  type ProjectPresentation,
} from '../editor/document'

/** Marker kept in the fragment source so browser checks can identify the program. */
export const DITHERED_LIGHTING_SHADER_MARKER =
  'LOWPOLY_DITHERED_LIGHTING_ACTIVE'

/**
 * Fixed world-space key direction; roughly matches the old key light. The
 * uneven x/y/z weights keep a box's three visible faces in different bands
 * instead of bunching the two sides into one flat shade.
 */
export const DITHER_LIGHT_DIRECTION = Object.freeze([6, 10, 8] as const)

/** Lowest shade factor, used for faces pointing away from the key light. */
export const DITHER_AMBIENT_FLOOR = 0.24

/**
 * Number of discrete brightness bands, including the untouched top band.
 * Three bands put the common box normals on separate steps with the fixed
 * light above; four left the front and side faces sharing a shade.
 */
export const DITHER_BAND_COUNT = 3

/** Standard 4x4 Bayer thresholds, in row-major order. */
export const BAYER_4X4: readonly number[] = Object.freeze([
  0, 8, 2, 10,
  12, 4, 14, 6,
  3, 11, 1, 9,
  15, 7, 13, 5,
])

/** Normalised threshold in `[0, 1)` for one cell of the ordered matrix. */
export function bayer4x4Threshold(x: number, y: number): number {
  const column = ((Math.floor(x) % 4) + 4) % 4
  const row = ((Math.floor(y) % 4) + 4) % 4
  return (BAYER_4X4[row * 4 + column] + 0.5) / 16
}

/** One ordered-dither cell in texel or fallback-grid units. */
export interface DitherCell {
  readonly x: number
  readonly y: number
}

function positiveDimension(value: number): number {
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 1
}

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value))
}

function clampedCell(value: number, dimension: number): number {
  return Math.min(dimension - 1, Math.max(0, Math.floor(value * dimension)))
}

/**
 * Threshold cell for a renderer texture coordinate, matching nearest-neighbour
 * sampling. `u`/`v` are Three.js lower-left UVs, so document upper-left `v`
 * reaches this helper after the single flip in `derivePartGeometry`. Values
 * outside the image clamp to the edge texel, matching clamp sampling.
 */
export function textureDitherCell(
  u: number,
  v: number,
  width: number,
  height: number,
): DitherCell {
  const safeWidth = positiveDimension(width)
  const safeHeight = positiveDimension(height)
  return {
    x: clampedCell(clampUnit(u), safeWidth),
    y: clampedCell(clampUnit(v), safeHeight),
  }
}

/** Fallback dither cells per local-space unit for solid faces. */
export const SOLID_DITHER_CELLS_PER_UNIT = 64

export interface SolidDitherPosition {
  readonly x: number
  readonly y: number
  readonly z: number
}

function finiteAxisScale(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 1
}

/**
 * Per-axis scale lengths of a model matrix (column lengths, mirroring the
 * vertex shader). Rotation and translation do not affect them, so a part
 * keeps a constant world-space dither cell size at any node scale.
 */
export function ditherAxisScales(matrix: THREE.Matrix4): SolidDitherPosition {
  const e = matrix.elements
  return {
    x: finiteAxisScale(Math.hypot(e[0], e[1], e[2])),
    y: finiteAxisScale(Math.hypot(e[4], e[5], e[6])),
    z: finiteAxisScale(Math.hypot(e[8], e[9], e[10])),
  }
}

/**
 * Threshold cell for a solid face. `position` is geometry-local and
 * `axisScale` the model-matrix column lengths (see `ditherAxisScales`), so
 * the scaled coordinates are in world units while remaining attached to the
 * surface. The face's dominant geometric-normal axis chooses two stable
 * coordinates, so the pattern stays on the surface as the camera orbits and
 * moves with part transforms. Callers pass the geometric face normal, not a
 * smooth lighting normal.
 */
export function solidDitherCell(
  position: SolidDitherPosition,
  normal: SolidDitherPosition,
  cellsPerUnit = SOLID_DITHER_CELLS_PER_UNIT,
  axisScale: SolidDitherPosition = { x: 1, y: 1, z: 1 },
): DitherCell {
  const absX = Math.abs(normal.x)
  const absY = Math.abs(normal.y)
  const absZ = Math.abs(normal.z)
  const scale = Number.isFinite(cellsPerUnit) ? cellsPerUnit : 0
  const scaled = {
    x: position.x * finiteAxisScale(axisScale.x),
    y: position.y * finiteAxisScale(axisScale.y),
    z: position.z * finiteAxisScale(axisScale.z),
  }

  if (absX >= absY && absX >= absZ) {
    return {
      x: Math.floor(scaled.z * scale),
      y: Math.floor(scaled.y * scale),
    }
  }
  if (absY >= absZ) {
    return {
      x: Math.floor(scaled.x * scale),
      y: Math.floor(scaled.z * scale),
    }
  }
  return {
    x: Math.floor(scaled.x * scale),
    y: Math.floor(scaled.y * scale),
  }
}

/** Choose a shade band for a Lambert term and ordered threshold. */
export function quantizeShadeBand(
  lambert: number,
  threshold: number,
  bandCount = DITHER_BAND_COUNT,
): number {
  const bands = Math.max(2, Math.floor(bandCount))
  const clamped = Math.min(1, Math.max(0, lambert))
  const scaled = clamped * (bands - 1)
  return Math.min(bands - 1, Math.max(0, Math.floor(scaled + threshold)))
}

/** Shade factor for a band; the first uses the ambient floor, the last is 1. */
export function shadeFactorForBand(
  band: number,
  bandCount = DITHER_BAND_COUNT,
  ambientFloor = DITHER_AMBIENT_FLOOR,
): number {
  const bands = Math.max(2, Math.floor(bandCount))
  const index = Math.min(bands - 1, Math.max(0, Math.floor(band)))
  const step = index / (bands - 1)
  return ambientFloor + (1 - ambientFloor) * step
}

/**
 * Fixed rest-frame grain lattice spacing (D02): one lattice cell per 1/64
 * world unit in committed rest space, independent of view, UV density and
 * part size. The saved `cellPx` pitch blending is D03; D02 wires only the
 * saved bands and strength onto this lattice.
 */
export const GRAIN_REST_SPACING = 1 / 64
export const GRAIN_REST_CELLS_PER_UNIT = 64

function grainBandCount(bands: number): number {
  const value = Number.isFinite(bands) ? Math.floor(bands) : DITHER_BAND_COUNT
  return Math.min(16, Math.max(2, value))
}

function grainStrengthValue(strength: number): number {
  return Number.isFinite(strength) ? Math.min(1, Math.max(0, strength)) : 1
}

/**
 * Authored grain profile for a presentation (P02), cloned so rig consumers
 * never alias the document record. Absent profile resolves to `null`
 * (legacy shading path, even when dithered lighting is enabled).
 */
export function resolveGrainProfile(
  presentation: ProjectPresentation | undefined,
): GrainRecord | null {
  const grain = presentation?.grain
  if (grain === undefined) {
    return null
  }
  return { cellPx: grain.cellPx, strength: grain.strength, bands: grain.bands }
}

/**
 * Profile shade band (design D): with `b = bands - 1`, the clamped diffuse
 * term `x` and Bayer threshold `T` quantise to
 * `floor(b*x + mix(0.5, T, strength))`, clamped to `[0, b]`. Strength 0
 * replaces the threshold with the 0.5 midpoint, giving deterministic hard
 * levels; strength 1 is the plain ordered threshold. Endpoints hold for
 * every threshold: `x = 0` is band 0 and `x = 1` is the top band.
 */
export function quantizeGrainBand(
  lambert: number,
  threshold: number,
  bands: number,
  strength: number,
): number {
  const count = grainBandCount(bands)
  const b = count - 1
  const clamped = Math.min(1, Math.max(0, lambert))
  const mixed =
    0.5 + (Math.min(1, Math.max(0, threshold)) - 0.5) * grainStrengthValue(strength)
  return Math.min(b, Math.max(0, Math.floor(b * clamped + mixed)))
}

/** Profile shade factor: ambient floor at band 0, exactly 1 at the top band. */
export function grainShadeFactor(
  lambert: number,
  threshold: number,
  grain: Pick<GrainRecord, 'bands' | 'strength'>,
  ambientFloor = DITHER_AMBIENT_FLOOR,
): number {
  const bands = grainBandCount(grain.bands)
  const band = quantizeGrainBand(lambert, threshold, grain.bands, grain.strength)
  return ambientFloor + (1 - ambientFloor) * (band / (bands - 1))
}

/**
 * Inverse-transpose normal matrix of a rest model matrix (design D), so
 * geometric normals land in project rest space under rotation, negative
 * scale and nonuniform scale alike. Singular or non-finite matrices fall
 * back to the identity (the existing safe plane fallback: plane selection
 * then reads the local geometric normal).
 */
export function restTransformNormalMatrix(
  matrix: THREE.Matrix4,
): THREE.Matrix3 {
  const elements = matrix.elements
  const determinant =
    elements[0] * (elements[5] * elements[10] - elements[6] * elements[9]) -
    elements[4] * (elements[1] * elements[10] - elements[2] * elements[9]) +
    elements[8] * (elements[1] * elements[6] - elements[2] * elements[5])
  if (!Number.isFinite(determinant) || determinant === 0) {
    return new THREE.Matrix3()
  }
  const inverse = new THREE.Matrix4().copy(matrix).invert()
  if (!inverse.elements.every(Number.isFinite)) {
    return new THREE.Matrix3()
  }
  const normal = new THREE.Matrix3().setFromMatrix4(inverse).transpose()
  if (!normal.elements.every(Number.isFinite)) {
    return new THREE.Matrix3()
  }
  return normal
}

/** Vertex position in committed project rest space under a rest matrix. */
export function transformToRestPosition(
  restMatrix: THREE.Matrix4,
  position: SolidDitherPosition,
): SolidDitherPosition {
  const transformed = new THREE.Vector3(
    position.x,
    position.y,
    position.z,
  ).applyMatrix4(restMatrix)
  return { x: transformed.x, y: transformed.y, z: transformed.z }
}

/** Geometric normal in rest space under an inverse-transpose normal matrix. */
export function transformToRestNormal(
  restNormalMatrix: THREE.Matrix3,
  normal: SolidDitherPosition,
): SolidDitherPosition {
  const transformed = new THREE.Vector3(normal.x, normal.y, normal.z).applyMatrix3(
    restNormalMatrix,
  )
  return { x: transformed.x, y: transformed.y, z: transformed.z }
}

/**
 * Rest-frame grain cell: the rest position projected on the plane obtained
 * by dropping the dominant absolute rest-normal axis (ties break X, then Y,
 * then Z; projected pairs are X→ZY, Y→XZ, Z→XY per design D), floored onto
 * the fixed 1/64 lattice from the single project origin. Zero or non-finite
 * normals take the XY-plane fallback. Both solid and painted faces use this
 * cell, so the lattice depends only on rest geometry — never on UVs.
 */
export function restGrainCell(
  restPosition: SolidDitherPosition,
  restNormal: SolidDitherPosition,
  cellsPerUnit = GRAIN_REST_CELLS_PER_UNIT,
): DitherCell {
  const scale =
    Number.isFinite(cellsPerUnit) && cellsPerUnit > 0
      ? cellsPerUnit
      : GRAIN_REST_CELLS_PER_UNIT
  const absX = Math.abs(restNormal.x)
  const absY = Math.abs(restNormal.y)
  const absZ = Math.abs(restNormal.z)
  const valid =
    Number.isFinite(absX) &&
    Number.isFinite(absY) &&
    Number.isFinite(absZ) &&
    absX + absY + absZ > 0
  if (valid && absX >= absY && absX >= absZ) {
    return {
      x: Math.floor(restPosition.z * scale),
      y: Math.floor(restPosition.y * scale),
    }
  }
  if (valid && absY >= absZ) {
    return {
      x: Math.floor(restPosition.x * scale),
      y: Math.floor(restPosition.z * scale),
    }
  }
  return {
    x: Math.floor(restPosition.x * scale),
    y: Math.floor(restPosition.y * scale),
  }
}

/**
 * Rest grain cell of a geometry-local point/normal pair under one part's
 * rest matrix (CPU mirror of the shader's profile branch). The normal
 * matrix is derived from the rest matrix unless supplied.
 */
export function restGrainCellFromLocal(
  restMatrix: THREE.Matrix4,
  localPosition: SolidDitherPosition,
  localNormal: SolidDitherPosition,
  restNormalMatrix?: THREE.Matrix3,
): DitherCell {
  return restGrainCell(
    transformToRestPosition(restMatrix, localPosition),
    transformToRestNormal(
      restNormalMatrix ?? restTransformNormalMatrix(restMatrix),
      localNormal,
    ),
  )
}

/**
 * Per-part rest transform uniforms (D02). One instance per part, shared by
 * that part's lit materials only, so refreshing a committed rest matrix
 * updates exactly that part's materials in place.
 */
export interface RestTransformUniforms {
  readonly uRestMatrix: { value: THREE.Matrix4 }
  readonly uRestNormalMatrix: { value: THREE.Matrix3 }
}

export function createRestTransformUniforms(
  restMatrix?: THREE.Matrix4 | null,
): RestTransformUniforms {
  const uniforms: RestTransformUniforms = {
    uRestMatrix: { value: new THREE.Matrix4() },
    uRestNormalMatrix: { value: new THREE.Matrix3() },
  }
  if (restMatrix !== undefined && restMatrix !== null) {
    setRestTransformUniforms(uniforms, restMatrix)
  }
  return uniforms
}

/** Copy a rest matrix (and its inverse-transpose normals) into the uniforms. */
export function setRestTransformUniforms(
  uniforms: RestTransformUniforms,
  restMatrix: THREE.Matrix4,
): void {
  uniforms.uRestMatrix.value.copy(restMatrix)
  uniforms.uRestNormalMatrix.value.copy(restTransformNormalMatrix(restMatrix))
}

/**
 * Resolved lighting rig (M08): presentation ambient/directional records
 * resolved over legacy defaults, shared by viewport and physical
 * renders. Colours are linear working-space triples; absent records
 * keep the legacy fixed direction, white directional at intensity 1,
 * no ambient term, and the legacy ambient floor.
 */
export interface ResolvedLightingRig {
  ambientColor: [number, number, number]
  ambientIntensity: number
  directionalColor: [number, number, number]
  directionalIntensity: number
  lightDirection: [number, number, number]
  ambientFloor: number
  /** Bounded world-space point lights (M09), colours linear. */
  pointLights: Array<{
    id: string
    color: [number, number, number]
    position: [number, number, number]
    intensity: number
    range: number
  }>
  /**
   * Authored grain profile (P02), or `null` for the legacy path. D02 wires
   * `bands`/`strength` onto the fixed 1/64 rest lattice; `cellPx` pitch
   * blending is D03.
   */
  grain: GrainRecord | null
}

function srgbBytesToLinear(
  color: readonly [number, number, number],
): [number, number, number] {
  const converted = new THREE.Color().setRGB(
    color[0] / 255,
    color[1] / 255,
    color[2] / 255,
    THREE.SRGBColorSpace,
  )
  return [converted.r, converted.g, converted.b]
}

/** Resolve the shared lighting rig from project presentation (M08). */
export function resolveLightingRig(
  presentation: ProjectPresentation | undefined,
): ResolvedLightingRig {
  const legacyDirection = new THREE.Vector3(...DITHER_LIGHT_DIRECTION).normalize()
  const ambient = presentation?.ambient
  const directional = presentation?.directional
  let lightDirection: [number, number, number] = [
    legacyDirection.x, legacyDirection.y, legacyDirection.z,
  ]
  if (directional !== undefined) {
    const direction = new THREE.Vector3(
      directional.direction.x,
      directional.direction.y,
      directional.direction.z,
    )
    if (direction.lengthSq() > 0) {
      direction.normalize()
      lightDirection = [direction.x, direction.y, direction.z]
    }
  }
  return {
    ambientColor: ambient === undefined ? [1, 1, 1] : srgbBytesToLinear(ambient.color),
    ambientIntensity: ambient?.intensity ?? 0,
    directionalColor:
      directional === undefined ? [1, 1, 1] : srgbBytesToLinear(directional.color),
    directionalIntensity: directional?.intensity ?? 1,
    lightDirection,
    ambientFloor: ambient === undefined ? DITHER_AMBIENT_FLOOR : 0,
    pointLights: (presentation?.pointLights ?? [])
      .slice(0, MAX_POINT_LIGHTS)
      .map((light) => ({
        id: light.id,
        color: srgbBytesToLinear(light.color),
        position: [light.position.x, light.position.y, light.position.z] as [number, number, number],
        intensity: light.intensity,
        range: light.range,
      })),
    grain: resolveGrainProfile(presentation),
  }
}

/**
 * CPU mirror of one point-light diffuse term in the fragment shader (L01).
 * The world offset (point position minus surface world position) is
 * normalised in world space, rotated by `mat3(viewMatrix)` (via
 * `transformDirection`, which ignores translation) and dotted with the
 * view-space surface normal — both vectors undergo the same rotation, so
 * the term is invariant under camera orbit at a fixed world point. Range
 * attenuation stays world-space linear falloff, clamped to zero at range.
 * The zero-distance guard falls back to world +Y (then rotated), keeping
 * the term finite when the light sits exactly on the surface. Zero (or
 * non-positive) intensity contributes exactly nothing, matching the
 * shader's `intensity > 0` guard, so directional-only legacy rigs are
 * untouched. Legacy coupling to the directional quantised factor is
 * applied by the shader caller, not here.
 */
export function pointLightDiffuseTerm(
  surfaceWorldPosition: SolidDitherPosition,
  surfaceWorldNormal: SolidDitherPosition,
  lightPosition: SolidDitherPosition,
  lightColor: readonly [number, number, number],
  intensity: number,
  range: number,
  viewMatrix: THREE.Matrix4,
): [number, number, number] {
  if (!(intensity > 0)) return [0, 0, 0]
  const offset = {
    x: lightPosition.x - surfaceWorldPosition.x,
    y: lightPosition.y - surfaceWorldPosition.y,
    z: lightPosition.z - surfaceWorldPosition.z,
  }
  const dist = Math.hypot(offset.x, offset.y, offset.z)
  const attenuation = Math.min(
    1,
    Math.max(0, 1 - dist / Math.max(range, 0.0001)),
  )
  if (attenuation <= 0) return [0, 0, 0]
  const worldDirection =
    dist > 0.000001
      ? { x: offset.x / dist, y: offset.y / dist, z: offset.z / dist }
      : { x: 0, y: 1, z: 0 }
  const viewDirection = new THREE.Vector3(
    worldDirection.x,
    worldDirection.y,
    worldDirection.z,
  ).transformDirection(viewMatrix)
  const viewNormal = new THREE.Vector3(
    surfaceWorldNormal.x,
    surfaceWorldNormal.y,
    surfaceWorldNormal.z,
  ).transformDirection(viewMatrix)
  const ndl = Math.min(1, Math.max(0, viewNormal.dot(viewDirection)))
  const scale = intensity * attenuation * ndl
  return [lightColor[0] * scale, lightColor[1] * scale, lightColor[2] * scale]
}

/** Shared uniforms; every model material points at the same toggle/rig state. */
export interface DitheredLightingState {
  readonly uDitherEnabled: { value: number }
  readonly uLightDirection: { value: THREE.Vector3 }
  readonly uAmbientColor: { value: THREE.Color }
  readonly uAmbientIntensity: { value: number }
  readonly uDirectionalColor: { value: THREE.Color }
  readonly uDirectionalIntensity: { value: number }
  readonly uAmbientFloor: { value: number }
  readonly uPointColors: { value: THREE.Color[] }
  readonly uPointPositions: { value: THREE.Vector3[] }
  readonly uPointParams: { value: THREE.Vector2[] }
  /** D02 shared grain profile uniforms; active = 1 only with an authored profile. */
  readonly uGrainProfileActive: { value: number }
  readonly uGrainBands: { value: number }
  readonly uGrainStrength: { value: number }
  readonly uGrainCellPx: { value: number }
  setEnabled(enabled: boolean): void
  setRig(rig: ResolvedLightingRig): void
  /** Live point-light ids in slot order (M09 reconciliation). */
  pointLightIds(): string[]
}

export function createDitheredLightingState(
  enabled = true,
): DitheredLightingState {
  const legacy = resolveLightingRig(undefined)
  // Fixed bounded point-light slots (M09). Slot ids live here so setRig
  // reconciles by id: survivors keep their slot, new ids take the lowest
  // free slot, removed ids have their slot zeroed (disposed).
  const pointSlotIds: Array<string | null> = Array.from(
    { length: MAX_POINT_LIGHTS },
    () => null,
  )
  const uPointColors = Array.from(
    { length: MAX_POINT_LIGHTS },
    () => new THREE.Color(0, 0, 0),
  )
  const uPointPositions = Array.from(
    { length: MAX_POINT_LIGHTS },
    () => new THREE.Vector3(),
  )
  const uPointParams = Array.from(
    { length: MAX_POINT_LIGHTS },
    () => new THREE.Vector2(),
  )
  const state: DitheredLightingState = {
    uDitherEnabled: { value: enabled ? 1 : 0 },
    uLightDirection: { value: new THREE.Vector3(...legacy.lightDirection) },
    uAmbientColor: { value: new THREE.Color(...legacy.ambientColor) },
    uAmbientIntensity: { value: legacy.ambientIntensity },
    uDirectionalColor: { value: new THREE.Color(...legacy.directionalColor) },
    uDirectionalIntensity: { value: legacy.directionalIntensity },
    uAmbientFloor: { value: legacy.ambientFloor },
    uPointColors: { value: uPointColors },
    uPointPositions: { value: uPointPositions },
    uPointParams: { value: uPointParams },
    uGrainProfileActive: { value: 0 },
    uGrainBands: { value: DITHER_BAND_COUNT },
    uGrainStrength: { value: 1 },
    uGrainCellPx: { value: 2 },
    setEnabled(next: boolean): void {
      this.uDitherEnabled.value = next ? 1 : 0
    },
    setRig(rig: ResolvedLightingRig): void {
      this.uAmbientColor.value.setRGB(...rig.ambientColor)
      this.uAmbientIntensity.value = rig.ambientIntensity
      this.uDirectionalColor.value.setRGB(...rig.directionalColor)
      this.uDirectionalIntensity.value = rig.directionalIntensity
      const direction = new THREE.Vector3(...rig.lightDirection)
      if (direction.lengthSq() > 0) {
        this.uLightDirection.value.copy(direction.normalize())
      }
      this.uAmbientFloor.value = rig.ambientFloor
      // D02: shared grain profile uniforms ride the rig (committed syncs
      // and P03 previews alike); absent grain deactivates the profile path
      // and restores the legacy branch exactly.
      const grain = rig.grain ?? null
      this.uGrainProfileActive.value = grain === null ? 0 : 1
      this.uGrainBands.value =
        grain === null ? DITHER_BAND_COUNT : grainBandCount(grain.bands)
      this.uGrainStrength.value =
        grain === null ? 1 : grainStrengthValue(grain.strength)
      this.uGrainCellPx.value =
        grain !== null && Number.isFinite(grain.cellPx) ? grain.cellPx : 2
      // M09 reconcile by id.
      const incoming = rig.pointLights.slice(0, MAX_POINT_LIGHTS)
      const incomingIds = new Set(incoming.map((light) => light.id))
      for (let slot = 0; slot < MAX_POINT_LIGHTS; slot++) {
        const id = pointSlotIds[slot]
        if (id !== null && !incomingIds.has(id)) {
          pointSlotIds[slot] = null
          uPointColors[slot].setRGB(0, 0, 0)
          uPointPositions[slot].set(0, 0, 0)
          uPointParams[slot].set(0, 0)
        }
      }
      for (const light of incoming) {
        let slot = pointSlotIds.indexOf(light.id)
        if (slot < 0) {
          slot = pointSlotIds.indexOf(null)
          if (slot < 0) break
          pointSlotIds[slot] = light.id
        }
        uPointColors[slot].setRGB(...light.color)
        uPointPositions[slot].set(...light.position)
        uPointParams[slot].set(light.intensity, light.range)
      }
    },
    pointLightIds(): string[] {
      return pointSlotIds.filter((id): id is string => id !== null)
    },
  }
  return state
}

const VERTEX_SHADER = /* glsl */ `
#define ${VERTEX_SNAP_SHADER_MARKER} 1

uniform float uVertexSnapEnabled;
uniform float uVertexSnapAspect;
uniform float uVertexSnapGridLines;
// D02 per-part committed rest transform (isolated per part; no poses).
uniform mat4 uRestMatrix;
uniform mat3 uRestNormalMatrix;

attribute vec3 geometricNormal;

varying vec2 vUv;
varying vec3 vViewNormal;
varying vec3 vViewPosition;
varying vec3 vDitherPosition;
varying vec3 vWorldPosition;
varying vec3 vObjectNormal;
varying vec3 vObjectGeometricNormal;
varying vec3 vRestPosition;
varying vec3 vRestGeometricNormal;

void main() {
  vUv = uv;
  vViewNormal = normalize(normalMatrix * normal);
  vec3 modelAxisScale = vec3(
    length(modelMatrix[0].xyz),
    length(modelMatrix[1].xyz),
    length(modelMatrix[2].xyz)
  );
  vDitherPosition = position * modelAxisScale;
  vWorldPosition = (modelMatrix * vec4(position, 1.0)).xyz;
  vObjectNormal = normal;
  vObjectGeometricNormal = geometricNormal;
  // D02 rest frame: same geometric-normal fallback as the legacy solid
  // path (geometricNormal, else the lighting normal), transformed by the
  // rest inverse-transpose so plane selection reads rest-space orientation.
  vec3 restNormalSource = dot(geometricNormal, geometricNormal) < 1e-6 ? normal : geometricNormal;
  vRestPosition = (uRestMatrix * vec4(position, 1.0)).xyz;
  vRestGeometricNormal = uRestNormalMatrix * restNormalSource;

  vec4 viewPosition = modelViewMatrix * vec4(position, 1.0);
  vViewPosition = viewPosition.xyz;
  vec4 clipPosition = projectionMatrix * viewPosition;
${VERTEX_SNAP_GLSL}
  gl_Position = clipPosition;
}
`

const FRAGMENT_SHADER = /* glsl */ `
#define ${DITHERED_LIGHTING_SHADER_MARKER} 1

uniform vec3 uColor;
uniform vec3 uEmissive;
uniform vec3 uMapTint;
uniform int uAlphaMode;
uniform float uAlphaCutoff;
uniform float uOpacity;
uniform float uDitherEnabled;
uniform vec2 uTextureSize;
uniform float uSolidCellScale;
// D02 shared grain profile (bands/strength wired; cellPx reserved for D03 pitch).
uniform float uGrainProfileActive;
uniform float uGrainBands;
uniform float uGrainStrength;
uniform float uGrainCellPx;
uniform float uGrainCellScale;
uniform vec3 uLightDirection;
uniform float uAmbientFloor;
uniform vec3 uAmbientColor;
uniform float uAmbientIntensity;
uniform vec3 uDirectionalColor;
uniform float uDirectionalIntensity;
uniform float uBandCount;
uniform float uMetallic;
uniform float uRoughness;
// M09 bounded world-space point lights; uPointParams[i] = (intensity, range).
uniform vec3 uPointColors[${MAX_POINT_LIGHTS}];
uniform vec3 uPointPositions[${MAX_POINT_LIGHTS}];
uniform vec2 uPointParams[${MAX_POINT_LIGHTS}];

#ifdef USE_MAP
uniform sampler2D uMap;
#endif

varying vec2 vUv;
varying vec3 vViewNormal;
varying vec3 vViewPosition;
varying vec3 vDitherPosition;
varying vec3 vWorldPosition;
varying vec3 vObjectNormal;
varying vec3 vObjectGeometricNormal;
varying vec3 vRestPosition;
varying vec3 vRestGeometricNormal;

/**
 * 4x4 ordered thresholds, matching BAYER_4X4 in ditheredLighting.ts.
 * Written without dynamic array indexing for broad GLSL ES 1.0 support.
 */
float bayer4(vec2 cell) {
  vec2 wrapped = mod(floor(cell), 4.0);
  int x = int(wrapped.x);
  int y = int(wrapped.y);
  float value = 0.0;

  if (y == 0) {
    value = x == 0 ? 0.0 : x == 1 ? 8.0 : x == 2 ? 2.0 : 10.0;
  } else if (y == 1) {
    value = x == 0 ? 12.0 : x == 1 ? 4.0 : x == 2 ? 14.0 : 6.0;
  } else if (y == 2) {
    value = x == 0 ? 3.0 : x == 1 ? 11.0 : x == 2 ? 1.0 : 9.0;
  } else {
    value = x == 0 ? 15.0 : x == 1 ? 7.0 : x == 2 ? 13.0 : 5.0;
  }

  return (value + 0.5) / 16.0;
}

void main() {
  vec3 viewLightDirection = normalize(mat3(viewMatrix) * uLightDirection);
  vec3 surfaceNormal = normalize(vViewNormal);
  if (!gl_FrontFacing) {
    surfaceNormal = -surfaceNormal;
  }
  float lambert = clamp(dot(surfaceNormal, viewLightDirection), 0.0, 1.0);

  float bands = max(uBandCount, 2.0);
  vec2 ditherCell;

  #ifdef USE_MAP
    vec2 clampedUv = clamp(vUv, 0.0, 1.0);
    ditherCell = min(floor(clampedUv * uTextureSize), uTextureSize - 1.0);
  #else
    vec3 geometricObjectNormal = vObjectGeometricNormal;
    if (dot(geometricObjectNormal, geometricObjectNormal) < 1e-6) {
      geometricObjectNormal = vObjectNormal;
    }
    vec3 objectNormal = abs(normalize(geometricObjectNormal));
    vec2 faceCoord;
    if (objectNormal.x >= objectNormal.y && objectNormal.x >= objectNormal.z) {
      faceCoord = vDitherPosition.zy;
    } else if (objectNormal.y >= objectNormal.z) {
      faceCoord = vDitherPosition.xz;
    } else {
      faceCoord = vDitherPosition.xy;
    }
    ditherCell = floor(faceCoord * uSolidCellScale);
  #endif

  float threshold = bayer4(ditherCell);
  float band = clamp(floor(lambert * (bands - 1.0) + threshold), 0.0, bands - 1.0);
  float litFactor = mix(uAmbientFloor, 1.0, band / (bands - 1.0));

  // D02 grain profile: replace the legacy threshold/bands with the shared
  // rest-frame lattice for BOTH solid and painted faces. The projected rest
  // position drops the dominant absolute rest-normal axis (X then Y then Z
  // on ties), so the lattice depends only on committed rest geometry from
  // the single project origin — UV edits, poses, camera and light edits
  // cannot move it. Legacy (inactive) keeps the computation above verbatim.
  if (uGrainProfileActive > 0.5) {
    vec3 restGeometricNormal = vRestGeometricNormal;
    if (dot(restGeometricNormal, restGeometricNormal) < 1e-6) {
      restGeometricNormal = vec3(0.0, 0.0, 1.0);
    }
    vec3 restNormal = abs(normalize(restGeometricNormal));
    vec2 projectedRest;
    if (restNormal.x >= restNormal.y && restNormal.x >= restNormal.z) {
      projectedRest = vRestPosition.zy;
    } else if (restNormal.y >= restNormal.z) {
      projectedRest = vRestPosition.xz;
    } else {
      projectedRest = vRestPosition.xy;
    }
    float grainBands = max(uGrainBands, 2.0);
    vec2 grainCell = floor(projectedRest * uGrainCellScale);
    float grainThreshold = bayer4(grainCell);
    float grainBand = clamp(
      floor(lambert * (grainBands - 1.0) + mix(0.5, grainThreshold, uGrainStrength)),
      0.0,
      grainBands - 1.0
    );
    litFactor = mix(uAmbientFloor, 1.0, grainBand / (grainBands - 1.0));
  }

  vec4 texel = vec4(1.0);
  #ifdef USE_MAP
    texel = texture2D(uMap, vUv);
    texel.rgb *= uMapTint;
  #endif

  vec4 diffuseColor = vec4(uColor * texel.rgb, uOpacity * texel.a);
  float factor = mix(1.0, litFactor, step(0.5, uDitherEnabled));

  float effAlpha = diffuseColor.a;
  if (uAlphaMode == 1) {
    effAlpha = 1.0;
  } else if (uAlphaMode == 2 && effAlpha < uAlphaCutoff) {
    discard;
  }

  // M03 physical factors: metals give up diffuse energy and reflect the
  // key light specularly (tinted by the base colour), with roughness
  // widening the highlight. At the matte defaults (metallic 0) both
  // terms vanish exactly, keeping legacy shading byte-identical.
  float physicalDiffuseScale = 1.0 - 0.8 * uMetallic;
  vec3 viewDir = normalize(-vViewPosition);
  vec3 halfVec = normalize(viewLightDirection + viewDir);
  float shininess = mix(8.0, 128.0, 1.0 - uRoughness);
  float spec = pow(max(dot(surfaceNormal, halfVec), 0.0), shininess);
  vec3 specColor = mix(vec3(1.0), diffuseColor.rgb, 0.85);
  vec3 physicalSpec = specColor * (spec * uMetallic * 1.2);

  // M08 resolved rig: directional colour/intensity scales the banded
  // term, ambient adds its own term. Legacy defaults (white x1, ambient
  // intensity 0) reproduce the pre-M08 output exactly.
  vec3 litVec = uDirectionalColor * uDirectionalIntensity * factor
    + uAmbientColor * uAmbientIntensity;

  // M09 point lights: linear falloff to zero at range, Lambert term.
  // Zero-intensity slots (the absent/legacy case) contribute exactly 0.
  // L01: surfaceNormal is view-space, so the normalised world offset is
  // rotated by mat3(viewMatrix) before the dot; range/attenuation and the
  // zero-distance guard stay world-space (was a mixed-space dot that
  // changed under orbit).
  vec3 pointLightVec = vec3(0.0);
  for (int i = 0; i < ${MAX_POINT_LIGHTS}; i++) {
    float intensity = uPointParams[i].x;
    if (intensity > 0.0) {
      vec3 toLight = uPointPositions[i] - vWorldPosition;
      float dist = length(toLight);
      float range = max(uPointParams[i].y, 0.0001);
      float attenuation = clamp(1.0 - dist / range, 0.0, 1.0);
      vec3 lightDirWorld = dist > 0.000001 ? toLight / dist : vec3(0.0, 1.0, 0.0);
      vec3 lightDir = normalize(mat3(viewMatrix) * lightDirWorld);
      float ndl = clamp(dot(surfaceNormal, lightDir), 0.0, 1.0);
      pointLightVec += uPointColors[i] * intensity * attenuation * ndl;
    }
  }
  // D02: on opted-in profiles point diffuse accumulates independently of
  // the sun's quantised factor (no per-point Bayer); legacy keeps coupling.
  // D02: on opted-in profiles point diffuse accumulates independently of
  // the sun's quantised factor (no per-point Bayer); legacy keeps coupling.
  float pointCoupling = uGrainProfileActive > 0.5
    ? 1.0
    : mix(1.0, factor, step(0.5, uDitherEnabled));
  litVec += pointLightVec * pointCoupling;
  gl_FragColor = vec4(diffuseColor.rgb * physicalDiffuseScale * litVec + physicalSpec * uDirectionalIntensity + uEmissive, effAlpha);

  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`

export interface DitheredLightingMaterialOptions {
  name: string
  /** Linear-space colour; convert document sRGB bytes before calling. */
  color: THREE.Color
  /** Linear-space emissive added after shading (M2); defaults to black. */
  emissive?: THREE.Color
  /** Linear map tint multiplied into the sampled map once (M3); defaults to identity. */
  mapTint?: THREE.Color
  /** Explicit alpha mode (M4): 0 unspecified (legacy), 1 OPAQUE, 2 MASK, 3 BLEND. */
  alphaMode?: 0 | 1 | 2 | 3
  /** MASK cutoff (M4); used only when alphaMode is 2. */
  alphaCutoff?: number
  /** Depth-write flag (M4 BLEND passes false); defaults to three's true. */
  depthWrite?: boolean
  /** Physical metallic factor (M03) in [0,1]; defaults to matte 0. */
  metallic?: number
  /** Physical roughness factor (M03) in [0,1]; defaults to matte 1. */
  roughness?: number
  opacity: number
  transparent: boolean
  texture: THREE.Texture | null
  lighting: DitheredLightingState
  /** Shared preview state; defaults to a private disabled state. */
  vertexSnap?: VertexSnapState
  /**
   * Per-part D02 rest transform uniforms. Callers building one material per
   * part must pass that part's own instance (isolated per part); omitted
   * binds a private identity rest transform.
   */
  restTransform?: RestTransformUniforms
}

function readTexturePixelSize(texture: THREE.Texture | null): THREE.Vector2 {
  const image = texture?.image as
    | { width?: number; height?: number }
    | null
    | undefined
  const width = positiveDimension(image?.width ?? 1)
  const height = positiveDimension(image?.height ?? 1)
  return new THREE.Vector2(width, height)
}

/** Build the viewport-only model material for one document appearance. */
export function createDitheredLightingMaterial(
  options: DitheredLightingMaterialOptions,
): THREE.ShaderMaterial {
  const vertexSnap = options.vertexSnap ?? createVertexSnapState(false)
  const restTransform = options.restTransform ?? createRestTransformUniforms()
  const uniforms: Record<string, THREE.IUniform> = {
    uColor: { value: options.color },
    uEmissive: { value: options.emissive ?? new THREE.Color(0, 0, 0) },
    uMapTint: { value: options.mapTint ?? new THREE.Color(1, 1, 1) },
    uAlphaMode: { value: options.alphaMode ?? 0 },
    uAlphaCutoff: { value: options.alphaCutoff ?? 0.5 },
    uOpacity: { value: options.opacity },
    uLightDirection: options.lighting.uLightDirection,
    uAmbientFloor: options.lighting.uAmbientFloor,
    uAmbientColor: options.lighting.uAmbientColor,
    uAmbientIntensity: options.lighting.uAmbientIntensity,
    uDirectionalColor: options.lighting.uDirectionalColor,
    uDirectionalIntensity: options.lighting.uDirectionalIntensity,
    uPointColors: options.lighting.uPointColors,
    uPointPositions: options.lighting.uPointPositions,
    uPointParams: options.lighting.uPointParams,
    uBandCount: { value: DITHER_BAND_COUNT },
    uMetallic: {
      value:
        typeof options.metallic === 'number' && Number.isFinite(options.metallic)
          ? Math.min(1, Math.max(0, options.metallic))
          : 0,
    },
    uRoughness: {
      value:
        typeof options.roughness === 'number' && Number.isFinite(options.roughness)
          ? Math.min(1, Math.max(0, options.roughness))
          : 1,
    },
    uDitherEnabled: options.lighting.uDitherEnabled,
    uGrainProfileActive: options.lighting.uGrainProfileActive,
    uGrainBands: options.lighting.uGrainBands,
    uGrainStrength: options.lighting.uGrainStrength,
    uGrainCellPx: options.lighting.uGrainCellPx,
    uGrainCellScale: { value: GRAIN_REST_CELLS_PER_UNIT },
    uRestMatrix: restTransform.uRestMatrix,
    uRestNormalMatrix: restTransform.uRestNormalMatrix,
    uTextureSize: { value: readTexturePixelSize(options.texture) },
    uSolidCellScale: { value: SOLID_DITHER_CELLS_PER_UNIT },
    uVertexSnapEnabled: vertexSnap.uVertexSnapEnabled,
    uVertexSnapAspect: vertexSnap.uVertexSnapAspect,
    uVertexSnapGridLines: vertexSnap.uVertexSnapGridLines,
  }

  const defines: Record<string, string> = {}
  if (options.texture !== null) {
    uniforms.uMap = { value: options.texture }
    defines.USE_MAP = ''
  }

  const material = new THREE.ShaderMaterial({
    name: options.name,
    uniforms,
    vertexShader: VERTEX_SHADER,
    fragmentShader: FRAGMENT_SHADER,
    defines,
    transparent: options.transparent,
    ...(options.depthWrite === undefined ? {} : { depthWrite: options.depthWrite }),
  })

  // Keep the familiar Material fields in sync for callers that inspect them.
  material.opacity = options.opacity

  return material
}

/**
 * Optional glow (M10): capped reduced-resolution bloom over captured
 * RGBA bytes for bright surfaces. Disabled by default (absent/false
 * presentation glow = legacy byte-identical frames); alpha is always
 * preserved and unavailable targets are reported, never recoloured.
 */
export const GLOW_LUMINANCE_THRESHOLD = 0.6
export const GLOW_STRENGTH = 0.75
export const GLOW_DOWNSAMPLE = 4
export const GLOW_MAX_RESOLUTION = 128
export const GLOW_BLUR_RADIUS = 2
export const GLOW_MIN_DIMENSION = 4

export interface GlowPassReport {
  readonly requested: true
  readonly applied: boolean
  readonly reason?: string
}

/** Effective glow toggle: absent/false presentation glow = legacy off. */
export function resolveGlowEnabled(
  presentation: ProjectPresentation | undefined,
): boolean {
  return presentation?.glow === true
}

/**
 * Apply the bounded bloom in place over packed RGBA bytes (any row
 * order; the blur is symmetric). Bright-pass (luminance above the
 * threshold) is box-downsampled by at least GLOW_DOWNSAMPLE (capped at
 * GLOW_MAX_RESOLUTION on the long side), separable-box-blurred, then
 * bilinearly upsampled and added over the base RGB. Alpha bytes are
 * never modified. Targets below GLOW_MIN_DIMENSION report
 * `target-too-small` and stay untouched.
 */
export function applyGlowPass(
  rgba: Uint8Array,
  width: number,
  height: number,
): GlowPassReport {
  if (width < GLOW_MIN_DIMENSION || height < GLOW_MIN_DIMENSION) {
    return { requested: true, applied: false, reason: 'target-too-small' }
  }
  if (rgba.length !== width * height * 4) {
    throw new RangeError(
      `Glow pass buffer length ${rgba.length} does not match ${width}x${height} RGBA.`,
    )
  }
  const factor = Math.max(
    GLOW_DOWNSAMPLE,
    Math.ceil(Math.max(width, height) / GLOW_MAX_RESOLUTION),
  )
  const lowWidth = Math.ceil(width / factor)
  const lowHeight = Math.ceil(height / factor)
  const bright = new Float32Array(lowWidth * lowHeight * 3)
  for (let ly = 0; ly < lowHeight; ly++) {
    for (let lx = 0; lx < lowWidth; lx++) {
      let r = 0
      let g = 0
      let b = 0
      let count = 0
      const y0 = ly * factor
      const x0 = lx * factor
      const y1 = Math.min(height, y0 + factor)
      const x1 = Math.min(width, x0 + factor)
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * width + x) * 4
          const sr = rgba[i] / 255
          const sg = rgba[i + 1] / 255
          const sb = rgba[i + 2] / 255
          const lum = 0.2126 * sr + 0.7152 * sg + 0.0722 * sb
          const excess = Math.min(
            1,
            Math.max(0, (lum - GLOW_LUMINANCE_THRESHOLD) / (1 - GLOW_LUMINANCE_THRESHOLD)),
          )
          r += sr * excess
          g += sg * excess
          b += sb * excess
          count++
        }
      }
      const o = (ly * lowWidth + lx) * 3
      bright[o] = count === 0 ? 0 : r / count
      bright[o + 1] = count === 0 ? 0 : g / count
      bright[o + 2] = count === 0 ? 0 : b / count
    }
  }
  // Separable box blur (horizontal then vertical), edge-clamped.
  const blurred = new Float32Array(bright)
  const tmp = new Float32Array(bright.length)
  const radius = GLOW_BLUR_RADIUS
  for (let y = 0; y < lowHeight; y++) {
    for (let x = 0; x < lowWidth; x++) {
      let r = 0
      let g = 0
      let b = 0
      let n = 0
      for (let k = -radius; k <= radius; k++) {
        const cx = Math.min(lowWidth - 1, Math.max(0, x + k))
        const o = (y * lowWidth + cx) * 3
        r += bright[o]; g += bright[o + 1]; b += bright[o + 2]; n++
      }
      const o = (y * lowWidth + x) * 3
      tmp[o] = r / n; tmp[o + 1] = g / n; tmp[o + 2] = b / n
    }
  }
  for (let y = 0; y < lowHeight; y++) {
    for (let x = 0; x < lowWidth; x++) {
      let r = 0
      let g = 0
      let b = 0
      let n = 0
      for (let k = -radius; k <= radius; k++) {
        const cy = Math.min(lowHeight - 1, Math.max(0, y + k))
        const o = (cy * lowWidth + x) * 3
        r += tmp[o]; g += tmp[o + 1]; b += tmp[o + 2]; n++
      }
      const o = (y * lowWidth + x) * 3
      blurred[o] = r / n; blurred[o + 1] = g / n; blurred[o + 2] = b / n
    }
  }
  // Bilinear upsample + additive composite; alpha untouched.
  const sample = (fx: number, fy: number, channel: number): number => {
    const x0 = Math.min(lowWidth - 1, Math.max(0, Math.floor(fx)))
    const y0 = Math.min(lowHeight - 1, Math.max(0, Math.floor(fy)))
    const x1 = Math.min(lowWidth - 1, x0 + 1)
    const y1 = Math.min(lowHeight - 1, y0 + 1)
    const tx = Math.min(1, Math.max(0, fx - x0))
    const ty = Math.min(1, Math.max(0, fy - y0))
    const c = (xx: number, yy: number) => blurred[(yy * lowWidth + xx) * 3 + channel]
    return (
      c(x0, y0) * (1 - tx) * (1 - ty) +
      c(x1, y0) * tx * (1 - ty) +
      c(x0, y1) * (1 - tx) * ty +
      c(x1, y1) * tx * ty
    )
  }
  for (let y = 0; y < height; y++) {
    const fy = (y + 0.5) / factor - 0.5
    for (let x = 0; x < width; x++) {
      const fx = (x + 0.5) / factor - 0.5
      const i = (y * width + x) * 4
      for (let channel = 0; channel < 3; channel++) {
        const add = sample(fx, fy, channel) * GLOW_STRENGTH * 255
        if (add > 0) {
          rgba[i + channel] = Math.min(255, rgba[i + channel] + Math.round(add))
        }
      }
    }
  }
  return { requested: true, applied: true }
}
