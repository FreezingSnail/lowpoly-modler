/**
 * 4m0.14: persisted paired-control-surface assemblies bound to an editable
 * longitudinal-loft hull station.
 *
 * A paired recipe owns a static root group and two mirrored attachment groups
 * (port/starboard), each carrying one resolved control-surface part built with
 * `controlSurface.ts`. The recipe records the normalized station, the mirrored
 * hull-local offset, the hull-local mounting basis, the normalized control
 * surface net, and the pose each owned static group was last resolved to.
 *
 * When the hull loft updates, only the two owned mount transforms are
 * recomputed from the hull's current interpolated section at the normalized
 * station. Descendant parts and their local transforms stay untouched, so
 * sliding/twisting tracks below the mount groups survive. Keyed owned static
 * groups, pose drift, missing children and cyclic/duplicate ownership reject
 * before any mutation.
 */

import * as THREE from 'three'
import {
  PAIRED_CONTROL_SURFACES_RECIPE_VERSION,
  cloneProceduralRecipes,
  type GroupRecord,
  type PairedControlSurfaceMountRecord,
  type PairedControlSurfacesOwnership,
  type PairedControlSurfacesRecipeParams,
  type PairedControlSurfacesRecipeRecord,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type Vec3,
} from '../document'
import { analyzeWorldMatrix, createNodeLocalMatrix } from '../../scene/sceneMath'
import { fnv1a64Hex } from './annularRecipe'
import {
  normalizeParametricLoftSpec,
  parametricSectionPoints,
  type NormalizedParametricLoftSpec,
  type ParametricLoftAxis,
} from './parametricLoft'
import { evaluateVectorProfile, type InterpolationMode, type VectorKnot } from './profileMath'

export type { PairedControlSurfacesRecipeRecord, PairedControlSurfacesRecipeParams } from '../document'

/** Kind discriminator stored on paired-control-surface records. */
export const PAIRED_CONTROL_SURFACES_RECIPE_KIND = 'paired-control-surfaces'

/** Controlled side names persisted on mount ownership records. */
export type PairedControlSurfaceSide = 'port' | 'starboard'

/** Normalized control net persisted beside a paired-surface binding. */
export interface PairedControlSurfaceNetParams {
  points: [number, number, number][][]
  uSegments: number
  vSegments: number
  wrapU: boolean
  wrapV: boolean
  interpolation: 'linear' | 'catmull-rom'
  smoothShading: boolean
  scale: Vec3
  baseColor?: readonly [number, number, number, number]
}

/** Normalized parameters persisted by one paired-control-surface recipe. */
export type PairedControlSurfacesRecipeParamsNormalized =
  PairedControlSurfacesRecipeParams

/** Root static group pose recorded at the last resolution. */
export interface PairedControlSurfaceRootPose {
  position: Vec3
  rotation: Quaternion
  scale: Vec3
}

/** One resolved mount pose in the root group's local space. */
export interface PairedControlSurfaceMountPose {
  side: PairedControlSurfaceSide
  mountGroupId: string
  surfacePartId: string
  position: Vec3
  rotation: Quaternion
  scale: Vec3
}

export type PairedControlSurfacesPlanErrorCode =
  | 'unknown-recipe'
  | 'recipe-malformed'
  | 'recipe-stale'
  | 'recipe-conflict'
  | 'invalid-recipe-update'
  | 'recipe-rebuild-failed'

export interface PairedControlSurfacesPlanError {
  ok: false
  code: PairedControlSurfacesPlanErrorCode
  field: string
  message: string
}

export type PairedControlSurfacesRefreshResult =
  | {
      ok: true
      document: ProjectDocument
      changed: boolean
      affected: { groupIds: string[]; partIds: string[]; faceIds: string[] }
    }
  | PairedControlSurfacesPlanError

export type PairedControlSurfacesBakeResult =
  | { ok: true; document: ProjectDocument; changed: boolean }
  | PairedControlSurfacesPlanError

function planError(
  code: PairedControlSurfacesPlanErrorCode,
  field: string,
  message: string,
): PairedControlSurfacesPlanError {
  return { ok: false, code, field, message }
}

export function cloneVec3(value: Vec3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

export function cloneQuaternion(value: Quaternion): Quaternion {
  return { x: value.x, y: value.y, z: value.z, w: value.w }
}

function vec3Equal(left: Vec3, right: Vec3): boolean {
  return left.x === right.x && left.y === right.y && left.z === right.z
}

function quaternionEqual(left: Quaternion, right: Quaternion): boolean {
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.z === right.z &&
    left.w === right.w
  )
}

export function clonePairedControlSurfaceParams(
  params: PairedControlSurfacesRecipeParamsNormalized,
): PairedControlSurfacesRecipeParamsNormalized {
  return {
    hullPartId: params.hullPartId,
    station: params.station,
    mirrorAxis: params.mirrorAxis,
    offset: cloneVec3(params.offset),
    mountingBasis: cloneQuaternion(params.mountingBasis),
    idPrefix: params.idPrefix,
    surface: {
      points: params.surface.points.map((row) => row.map((point) => [...point] as [number, number, number])),
      uSegments: params.surface.uSegments,
      vSegments: params.surface.vSegments,
      wrapU: params.surface.wrapU,
      wrapV: params.surface.wrapV,
      interpolation: params.surface.interpolation,
      smoothShading: params.surface.smoothShading,
      scale: cloneVec3(params.surface.scale),
      ...(params.surface.baseColor === undefined
        ? {}
        : {
            baseColor: [
              params.surface.baseColor[0],
              params.surface.baseColor[1],
              params.surface.baseColor[2],
              params.surface.baseColor[3],
            ],
          }),
    },
  }
}

export function clonePairedControlSurfaceOwnership(
  ownership: PairedControlSurfacesOwnership,
): PairedControlSurfacesOwnership {
  return {
    root: {
      position: cloneVec3(ownership.root.position),
      rotation: cloneQuaternion(ownership.root.rotation),
      scale: cloneVec3(ownership.root.scale),
    },
    mounts: ownership.mounts.map((mount) => ({
      side: mount.side,
      mountGroupId: mount.mountGroupId,
      surfacePartId: mount.surfacePartId,
      position: cloneVec3(mount.position),
      rotation: cloneQuaternion(mount.rotation),
      scale: cloneVec3(mount.scale),
    })),
  }
}

/** Deterministic FNV-1a 64-bit signature over params and owned poses. */
export function pairedControlSurfacesSignature(
  params: PairedControlSurfacesRecipeParamsNormalized,
  ownership: PairedControlSurfacesOwnership,
): string {
  const sideOrder: Record<PairedControlSurfaceSide, number> = {
    port: 0,
    starboard: 1,
  }
  return fnv1a64Hex(
    JSON.stringify({
      params: clonePairedControlSurfaceParams(params),
      root: [
        ownership.root.position.x,
        ownership.root.position.y,
        ownership.root.position.z,
        ownership.root.rotation.x,
        ownership.root.rotation.y,
        ownership.root.rotation.z,
        ownership.root.rotation.w,
        ownership.root.scale.x,
        ownership.root.scale.y,
        ownership.root.scale.z,
      ],
      mounts: [...ownership.mounts]
        .sort((left, right) => sideOrder[left.side] - sideOrder[right.side])
        .map((mount) => [
          mount.side,
          mount.mountGroupId,
          mount.surfacePartId,
          mount.position.x,
          mount.position.y,
          mount.position.z,
          mount.rotation.x,
          mount.rotation.y,
          mount.rotation.z,
          mount.rotation.w,
          mount.scale.x,
          mount.scale.y,
          mount.scale.z,
        ]),
    }),
  )
}

/** Find the persisted paired-control-surface recipe rooted at a group. */
export function findPairedControlSurfacesRecipe(
  document: ProjectDocument,
  sourceGroupId: string,
): PairedControlSurfacesRecipeRecord | undefined {
  return (document.recipes ?? []).find(
    (recipe): recipe is PairedControlSurfacesRecipeRecord =>
      recipe.kind === PAIRED_CONTROL_SURFACES_RECIPE_KIND &&
      recipe.sourceGroupId === sourceGroupId,
  )
}

/** Every paired recipe bound to one hull part, in document order. */
export function findPairedControlSurfacesRecipesForHull(
  document: ProjectDocument,
  hullPartId: string,
): PairedControlSurfacesRecipeRecord[] {
  return (document.recipes ?? []).filter(
    (recipe): recipe is PairedControlSurfacesRecipeRecord =>
      recipe.kind === PAIRED_CONTROL_SURFACES_RECIPE_KIND &&
      recipe.params.hullPartId === hullPartId,
  )
}

function isAxis(value: string): value is 'x' | 'y' | 'z' {
  return value === 'x' || value === 'y' || value === 'z'
}

/**
 * Reflected rotation across a hull-local axis plane: negate the quaternion
 * components of the two axes not equal to the mirror normal.
 */
export function reflectQuaternionAcrossAxis(
  value: Quaternion,
  axis: 'x' | 'y' | 'z',
): Quaternion {
  return {
    x: axis === 'x' ? value.x : value.x === 0 ? 0 : -value.x,
    y: axis === 'y' ? value.y : value.y === 0 ? 0 : -value.y,
    z: axis === 'z' ? value.z : value.z === 0 ? 0 : -value.z,
    w: value.w,
  }
}

/** Reflect one hull-local triple across the named axis plane. */
export function reflectVec3AcrossAxis(value: Vec3, axis: 'x' | 'y' | 'z'): Vec3 {
  const negate = (component: number) => (component === 0 ? 0 : -component)
  return {
    x: axis === 'x' ? negate(value.x) : value.x,
    y: axis === 'y' ? negate(value.y) : value.y,
    z: axis === 'z' ? negate(value.z) : value.z,
  }
}

/** Map section coordinates (u, v, at) onto hull-local axes. */
function mapSectionPoint(
  axis: ParametricLoftAxis,
  u: number,
  v: number,
  at: number,
): Vec3 {
  if (axis === 'x') return { x: at, y: u, z: v }
  if (axis === 'y') return { x: v, y: at, z: u }
  return { x: u, y: v, z: at }
}

/** Extract section-axis offset components from a hull-local offset triple. */
function sectionOffsetComponents(
  axis: ParametricLoftAxis,
  offset: Vec3,
): { u: number; v: number; axial: number } {
  if (axis === 'x') return { axial: offset.x, u: offset.y, v: offset.z }
  if (axis === 'y') return { v: offset.x, axial: offset.y, u: offset.z }
  return { u: offset.x, v: offset.y, axial: offset.z }
}

/**
 * Evaluate the hull's sampled cross-section loop at normalized station t
 * using the exact loft station interpolation (including Bézier handles).
 */
export function evaluateHullSectionAtStation(
  spec: NormalizedParametricLoftSpec,
  station: number,
): { centerU: number; centerV: number; halfWidth: number; halfHeight: number; at: number } {
  const at0 = spec.stations[0].at
  const atLast = spec.stations[spec.stations.length - 1].at
  const span = atLast - at0
  const t = station
  const at = at0 + t * span
  const knots: VectorKnot[] = spec.stations.map((entry) => {
    const flat = (section: typeof entry): number[] => {
      const points = parametricSectionPoints(section, spec.segments)
      const values: number[] = []
      for (const point of points) values.push(point.u, point.v)
      return values
    }
    return {
      t: (entry.at - at0) / span,
      value: flat(entry),
      ...(entry.in === undefined
        ? {}
        : { in: flat({ ...entry, ...entry.in, at: entry.at }) }),
      ...(entry.out === undefined
        ? {}
        : { out: flat({ ...entry, ...entry.out, at: entry.at }) }),
    }
  })
  const values = evaluateVectorProfile(
    knots,
    spec.interpolation as InterpolationMode,
    t,
  )
  let minU = Infinity
  let maxU = -Infinity
  let minV = Infinity
  let maxV = -Infinity
  for (let j = 0; j < spec.segments; j += 1) {
    const u = values[2 * j]
    const v = values[2 * j + 1]
    minU = Math.min(minU, u)
    maxU = Math.max(maxU, u)
    minV = Math.min(minV, v)
    maxV = Math.max(maxV, v)
  }
  if (!(maxU - minU > 0) || !(maxV - minV > 0)) {
    throw new Error('hull station section collapsed to zero width or height')
  }
  return {
    centerU: (minU + maxU) / 2,
    centerV: (minV + maxV) / 2,
    halfWidth: (maxU - minU) / 2,
    halfHeight: (maxV - minV) / 2,
    at,
  }
}

export interface PairedControlSurfaceMountTargets {
  root: PairedControlSurfaceRootPose
  mounts: Array<{
    side: PairedControlSurfaceSide
    position: Vec3
    rotation: Quaternion
    scale: Vec3
  }>
}

/**
 * Resolve the parent-space mount poses at a normalized hull station. The
 * offset is in hull-local coordinates: cross-section components are fractions
 * of the sampled station half-width/half-height, and the component along the
 * loft axis is an absolute metre offset. The starboard side uses the offset
 * verbatim; port reflects the hull-local offset and mounting basis across the
 * mirror-axis plane.
 */
export function resolvePairedControlSurfaceMountTargets(
  hull: PartRecord,
  hullSpec: NormalizedParametricLoftSpec,
  params: Pick<
    PairedControlSurfacesRecipeParamsNormalized,
    'station' | 'mirrorAxis' | 'offset' | 'mountingBasis'
  >,
  rootGroup?: GroupRecord,
): PairedControlSurfaceMountTargets {
  if (!(params.station >= 0 && params.station <= 1)) {
    throw new Error('station must be in the inclusive 0..1 range')
  }
  if (!isAxis(params.mirrorAxis)) {
    throw new Error('mirrorAxis must be one of x, y, z')
  }
  if (params.mirrorAxis === hullSpec.axis) {
    throw new Error('mirrorAxis must be a cross-section axis, not the hull loft axis')
  }
  const section = evaluateHullSectionAtStation(hullSpec, params.station)
  const components = sectionOffsetComponents(hullSpec.axis, params.offset)
  const center = mapSectionPoint(hullSpec.axis, section.centerU, section.centerV, section.at)
  const delta = mapSectionPoint(
    hullSpec.axis,
    components.u * section.halfWidth,
    components.v * section.halfHeight,
    components.axial,
  )
  const starboardOffset = { x: center.x + delta.x, y: center.y + delta.y, z: center.z + delta.z }
  const portOffset = {
    x: center.x + reflectVec3AcrossAxis(delta, params.mirrorAxis).x,
    y: center.y + reflectVec3AcrossAxis(delta, params.mirrorAxis).y,
    z: center.z + reflectVec3AcrossAxis(delta, params.mirrorAxis).z,
  }
  const hullMatrix = createNodeLocalMatrix(hull)
  const rootMatrix = rootGroup
    ? createNodeLocalMatrix(rootGroup).invert()
    : new THREE.Matrix4()
  const basis = normalizeQuaternion(params.mountingBasis)
  const portBasis = reflectQuaternionAcrossAxis(basis, params.mirrorAxis)

  const resolvePose = (
    side: PairedControlSurfaceSide,
    localPosition: Vec3,
    localRotation: Quaternion,
  ) => {
    const local = new THREE.Matrix4().compose(
      new THREE.Vector3(localPosition.x, localPosition.y, localPosition.z),
      new THREE.Quaternion(localRotation.x, localRotation.y, localRotation.z, localRotation.w),
      new THREE.Vector3(1, 1, 1),
    )
    const target = rootMatrix
      .clone()
      .multiply(hullMatrix)
      .multiply(local)
    const analysis = analyzeWorldMatrix(target)
    if (analysis.trs === null || !(analysis.determinant > 0)) {
      throw new Error(
        `hull transform cannot represent the ${side} mount transform: ${analysis.diagnostic ?? 'degenerate or mirrored parent basis'}`,
      )
    }
    const trs = analysis.trs
    return {
      side,
      position: trs.position,
      rotation: trs.rotation,
      scale: trs.scale,
    }
  }

  const starboard = resolvePose('starboard', starboardOffset, basis)
  const port = resolvePose('port', portOffset, portBasis)
  return {
    root: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
    },
    mounts: [port, starboard],
  }
}

function normalizeQuaternion(value: Quaternion): Quaternion {
  const length = Math.hypot(value.x, value.y, value.z, value.w)
  if (!(length > 0) || !Number.isFinite(length)) {
    throw new Error('expected a finite non-zero quaternion')
  }
  return {
    x: value.x / length,
    y: value.y / length,
    z: value.z / length,
    w: value.w / length,
  }
}

function normalizeParams(
  params: PairedControlSurfacesRecipeParamsNormalized,
): PairedControlSurfacesRecipeParamsNormalized {
  if (!isAxis(params.mirrorAxis)) {
    throw new Error('expected mirrorAxis to be one of x, y, z')
  }
  if (!Number.isFinite(params.station) || params.station < 0 || params.station > 1) {
    throw new Error('expected station to be a finite number in the inclusive 0..1 range')
  }
  for (const axis of ['x', 'y', 'z'] as const) {
    if (!Number.isFinite(params.offset[axis])) {
      throw new Error('expected a finite offset')
    }
  }
  const mountingBasis = normalizeQuaternion(params.mountingBasis)
  if (!Number.isFinite(params.surface.scale.x) || params.surface.scale.x <= 0 ||
      !Number.isFinite(params.surface.scale.y) || params.surface.scale.y <= 0 ||
      !Number.isFinite(params.surface.scale.z) || params.surface.scale.z <= 0) {
    throw new Error('expected a finite positive surface scale')
  }
  return clonePairedControlSurfaceParams({
    ...params,
    mountingBasis,
  })
}

export function pairedControlSurfacesRecipeParamsFromSpec(
  params: PairedControlSurfacesRecipeParamsNormalized,
): PairedControlSurfacesRecipeParamsNormalized {
  return normalizeParams(params)
}

function hullSpecForPart(
  document: ProjectDocument,
  hullPartId: string,
): { spec: NormalizedParametricLoftSpec } | { error: PairedControlSurfacesPlanError } {
  const part = document.parts.find((candidate) => candidate.id === hullPartId)
  if (part === undefined) {
    return {
      error: planError(
        'recipe-stale',
        'hullPartId',
        `hull part "${hullPartId}" is missing`,
      ),
    }
  }
  const recipe = (document.recipes ?? []).find(
    (candidate) => candidate.kind === 'longitudinal-loft' && candidate.partId === hullPartId,
  )
  if (recipe === undefined || recipe.kind !== 'longitudinal-loft') {
    return {
      error: planError(
        'recipe-stale',
        'hullPartId',
        `hull part "${hullPartId}" has no persisted longitudinal-loft recipe to sample`,
      ),
    }
  }
  try {
    const spec = normalizeParametricLoftSpec({
      stations: recipe.params.stations,
      segments: recipe.params.segments,
      axis: recipe.params.axis,
      interpolation: recipe.params.interpolation,
      subdivisions: recipe.params.subdivisions,
      caps: recipe.params.caps,
      smoothShading: recipe.params.smoothShading,
    })
    return { spec }
  } catch (error) {
    return {
      error: planError(
        'recipe-malformed',
        'hullPartId',
        error instanceof Error ? error.message : 'invalid hull loft recipe',
      ),
    }
  }
}

function nodeHasKeys(document: ProjectDocument, nodeId: string): boolean {
  return document.clips.some((clip) =>
    clip.tracks.some((track) => track.nodeId === nodeId && track.keys.length > 0),
  )
}

function collectAncestorGroupIds(
  document: ProjectDocument,
  groupId: string | null,
): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  let current = groupId
  while (current !== null && !seen.has(current)) {
    seen.add(current)
    ids.push(current)
    current = document.groups.find((group) => group.id === current)?.parentGroupId ?? null
  }
  return ids
}

function ownsNode(recipe: PairedControlSurfacesRecipeRecord, nodeId: string): boolean {
  if (recipe.sourceGroupId === nodeId) return true
  return recipe.ownership.mounts.some(
    (mount) => mount.mountGroupId === nodeId || mount.surfacePartId === nodeId,
  )
}

function validateOwnershipForRefresh(
  document: ProjectDocument,
  recipe: PairedControlSurfacesRecipeRecord,
): PairedControlSurfacesPlanError | null {
  if (recipe.version !== PAIRED_CONTROL_SURFACES_RECIPE_VERSION) {
    return planError(
      'recipe-malformed',
      'sourceGroupId',
      `paired control surface recipe "${recipe.sourceGroupId}" has an unsupported version`,
    )
  }
  let params: PairedControlSurfacesRecipeParamsNormalized
  try {
    params = normalizeParams(recipe.params)
  } catch (error) {
    return planError(
      'recipe-malformed',
      'params',
      error instanceof Error ? error.message : 'invalid paired control surface parameters',
    )
  }
  const root = document.groups.find((group) => group.id === recipe.sourceGroupId)
  if (root === undefined) {
    return planError(
      'recipe-stale',
      'sourceGroupId',
      `paired control surface root group "${recipe.sourceGroupId}" is missing`,
    )
  }
  const hull = document.parts.find((part) => part.id === params.hullPartId)
  if (hull === undefined) {
    return planError(
      'recipe-stale',
      'hullPartId',
      `paired control surface hull part "${params.hullPartId}" is missing`,
    )
  }
  if (root.parentGroupId !== hull.parentGroupId) {
    return planError(
      'recipe-conflict',
      'ownership',
      `paired control surface root "${root.id}" must stay a sibling of hull "${hull.id}"`,
    )
  }
  if (
    recipe.sourceGroupId === hull.id ||
    ownsNode(recipe, hull.id) ||
    collectAncestorGroupIds(document, hull.parentGroupId).includes(root.id)
  ) {
    return planError(
      'recipe-conflict',
      'ownership',
      `cyclic ownership: hull "${hull.id}" is inside paired control surface root "${root.id}"`,
    )
  }
  const rootPose = recipe.ownership.root
  if (
    !vec3Equal(root.position, rootPose.position) ||
    !quaternionEqual(root.rotation, rootPose.rotation) ||
    !vec3Equal(root.scale, rootPose.scale)
  ) {
    return planError(
      'recipe-conflict',
      'ownership',
      `paired control surface root "${root.id}" was edited after generation; restore it or bake the recipe before updating the hull`,
    )
  }
  if (nodeHasKeys(document, root.id)) {
    return planError(
      'recipe-conflict',
      'ownership',
      `paired control surface root "${root.id}" has authored keys; remove them or animate below the mount groups`,
    )
  }
  const expectedSides = new Set<string>(['port', 'starboard'])
  if (recipe.ownership.mounts.length !== 2) {
    return planError(
      'recipe-malformed',
      'ownership',
      `paired control surface recipe "${recipe.sourceGroupId}" must own exactly port and starboard mounts`,
    )
  }
  const seenMountIds = new Set<string>()
  const seenPartIds = new Set<string>()
  for (const mount of recipe.ownership.mounts) {
    if (!expectedSides.delete(mount.side)) {
      return planError(
        'recipe-malformed',
        'ownership',
        `paired control surface recipe "${recipe.sourceGroupId}" has invalid or duplicate side "${mount.side}"`,
      )
    }
    if (seenMountIds.has(mount.mountGroupId) || seenPartIds.has(mount.surfacePartId)) {
      return planError(
        'recipe-conflict',
        'ownership',
        `ambiguous ownership: duplicate mount or surface id in recipe "${recipe.sourceGroupId}"`,
      )
    }
    seenMountIds.add(mount.mountGroupId)
    seenPartIds.add(mount.surfacePartId)
    const mountGroup = document.groups.find((group) => group.id === mount.mountGroupId)
    if (mountGroup === undefined) {
      return planError(
        'recipe-stale',
        'ownership',
        `paired control surface mount group "${mount.mountGroupId}" is missing`,
      )
    }
    if (mountGroup.parentGroupId !== root.id) {
      return planError(
        'recipe-conflict',
        'ownership',
        `paired control surface mount group "${mountGroup.id}" must stay under root "${root.id}"`,
      )
    }
    const surface = document.parts.find((part) => part.id === mount.surfacePartId)
    if (surface === undefined) {
      return planError(
        'recipe-stale',
        'ownership',
        `missing child surface part "${mount.surfacePartId}" under mount group "${mountGroup.id}"`,
      )
    }
    const ancestors = collectAncestorGroupIds(document, surface.parentGroupId)
    if (!ancestors.includes(mountGroup.id)) {
      return planError(
        'recipe-conflict',
        'ownership',
        `surface part "${surface.id}" is no longer a child of mount group "${mountGroup.id}"`,
      )
    }
    if (
      !vec3Equal(mountGroup.position, mount.position) ||
      !quaternionEqual(mountGroup.rotation, mount.rotation) ||
      !vec3Equal(mountGroup.scale, mount.scale)
    ) {
      return planError(
        'recipe-conflict',
        'ownership',
        `mount group "${mountGroup.id}" was edited after generation; restore it or bake the recipe before updating the hull`,
      )
    }
    if (nodeHasKeys(document, mountGroup.id)) {
      return planError(
        'recipe-conflict',
        'ownership',
        `mount group "${mountGroup.id}" has authored keys; remove them or animate below the mount groups`,
      )
    }
  }
  if (expectedSides.size !== 0) {
    return planError(
      'recipe-malformed',
      'ownership',
      `paired control surface recipe "${recipe.sourceGroupId}" must own one port and one starboard mount`,
    )
  }
  // Duplicate/cyclic ownership across every persisted recipe.
  for (const other of document.recipes ?? []) {
    if (other === recipe) continue
    if (other.kind === 'paired-control-surfaces') {
      const shared = [recipe.sourceGroupId, ...seenMountIds, ...seenPartIds].filter(
        (nodeId) =>
          other.sourceGroupId === nodeId ||
          other.ownership.mounts.some(
            (mount) => mount.mountGroupId === nodeId || mount.surfacePartId === nodeId,
          ),
      )
      if (shared.length > 0) {
        return planError(
          'recipe-conflict',
          'ownership',
          `cyclic ownership: nodes ${shared.join(', ')} are claimed by multiple paired recipes`,
        )
      }
    } else if (other.kind === 'radial-assembly') {
      const shared = [recipe.sourceGroupId, ...seenMountIds, ...seenPartIds].filter(
        (nodeId) =>
          other.sourceGroupId === nodeId ||
          other.ownership.slots.some((slot) =>
            slot.nodes.some((node) => node.nodeId === nodeId),
          ),
      )
      if (shared.length > 0) {
        return planError(
          'recipe-conflict',
          'ownership',
          `cyclic ownership: nodes ${shared.join(', ')} are claimed by both paired and radial recipes`,
        )
      }
    }
  }
  for (const mount of recipe.ownership.mounts) {
    if (
      mount.mountGroupId === hull.id ||
      mount.surfacePartId === hull.id ||
      mount.mountGroupId === root.id ||
      mount.surfacePartId === root.id ||
      mount.mountGroupId === mount.surfacePartId
    ) {
      return planError(
        'recipe-conflict',
        'ownership',
        `cyclic ownership: paired recipe "${recipe.sourceGroupId}" claims hull or root as a mount/surface`,
      )
    }
  }
  return null
}

/**
 * Recompute only the owned static mount transforms for every paired recipe
 * bound to one hull part. Called by the longitudinal-loft update planner on a
 * detached intermediate document; any rejection leaves that input untouched.
 */
export function planPairedControlSurfacesForHullUpdate(
  document: ProjectDocument,
  hullPartId: string,
): PairedControlSurfacesRefreshResult {
  const recipes = findPairedControlSurfacesRecipesForHull(document, hullPartId)
  if (recipes.length === 0) {
    return {
      ok: true,
      document,
      changed: false,
      affected: { groupIds: [], partIds: [], faceIds: [] },
    }
  }
  const hullSpecResult = hullSpecForPart(document, hullPartId)
  if ('error' in hullSpecResult) {
    return hullSpecResult.error
  }
  const hullSpec = hullSpecResult.spec
  const hull = document.parts.find((part) => part.id === hullPartId)!
  const affected: { groupIds: string[]; partIds: string[]; faceIds: string[] } = {
    groupIds: [],
    partIds: [],
    faceIds: [],
  }
  let changed = false
  let nextRecipes: typeof document.recipes = [...(document.recipes ?? [])]
  let nextGroups: GroupRecord[] = [...document.groups]
  for (const recipe of recipes) {
    const validation = validateOwnershipForRefresh(document, recipe)
    if (validation !== null) {
      return validation
    }
    const recipeRoot = document.groups.find(
      (group) => group.id === recipe.sourceGroupId,
    )!
    let targets: PairedControlSurfaceMountTargets
    try {
      targets = resolvePairedControlSurfaceMountTargets(
        hull,
        hullSpec,
        recipe.params,
        recipeRoot,
      )
    } catch (error) {
      return planError(
        'recipe-rebuild-failed',
        'partId',
        error instanceof Error
          ? error.message
          : 'failed to resolve paired control surface mounts',
      )
    }
    const nextMounts: PairedControlSurfaceMountRecord[] = []
    for (const mount of recipe.ownership.mounts) {
      const target = targets.mounts.find((candidate) => candidate.side === mount.side)
      if (target === undefined) {
        return planError(
          'recipe-malformed',
          'ownership',
          `paired recipe "${recipe.sourceGroupId}" has no target for side "${mount.side}"`,
        )
      }
      const existing = nextGroups.find((group) => group.id === mount.mountGroupId)
      if (existing === undefined) {
        return planError(
          'recipe-stale',
          'ownership',
          `paired control surface mount group "${mount.mountGroupId}" is missing`,
        )
      }
      const moved =
        !vec3Equal(existing.position, target.position) ||
        !quaternionEqual(existing.rotation, target.rotation) ||
        !vec3Equal(existing.scale, target.scale)
      if (moved) {
        nextGroups = nextGroups.map((group) =>
          group.id === mount.mountGroupId
            ? {
                ...group,
                position: cloneVec3(target.position),
                rotation: cloneQuaternion(target.rotation),
                scale: cloneVec3(target.scale),
              }
            : group,
        )
        if (!affected.groupIds.includes(mount.mountGroupId)) {
          affected.groupIds.push(mount.mountGroupId)
        }
        changed = true
      }
      nextMounts.push({
        side: mount.side,
        mountGroupId: mount.mountGroupId,
        surfacePartId: mount.surfacePartId,
        position: cloneVec3(target.position),
        rotation: cloneQuaternion(target.rotation),
        scale: cloneVec3(target.scale),
      })
    }
    const nextOwnership: PairedControlSurfacesOwnership = {
      root: clonePairedControlSurfaceOwnership(recipe.ownership).root,
      mounts: nextMounts,
    }
    const signature = pairedControlSurfacesSignature(recipe.params, nextOwnership)
    const ownershipChanged =
      JSON.stringify(recipe.ownership) !== JSON.stringify(nextOwnership)
    if (ownershipChanged || signature !== recipe.signature) {
      const nextRecipe: PairedControlSurfacesRecipeRecord = {
        kind: PAIRED_CONTROL_SURFACES_RECIPE_KIND,
        version: PAIRED_CONTROL_SURFACES_RECIPE_VERSION,
        sourceGroupId: recipe.sourceGroupId,
        params: clonePairedControlSurfaceParams(recipe.params),
        ownership: nextOwnership,
        signature,
      }
      nextRecipes = nextRecipes.map((candidate) =>
        candidate === recipe ? nextRecipe : candidate,
      )
      changed = true
    }
  }
  if (!changed) {
    return { ok: true, document, changed: false, affected }
  }
  return {
    ok: true,
    document: { ...document, groups: nextGroups, recipes: nextRecipes },
    changed: true,
    affected,
  }
}

/** Detach one paired-control-surface recipe, keeping every resolved node. */
export function planPairedControlSurfacesBake(
  document: ProjectDocument,
  sourceGroupId: string,
): PairedControlSurfacesBakeResult {
  const recipes = document.recipes ?? []
  const exists = recipes.some(
    (candidate) =>
      candidate.kind === PAIRED_CONTROL_SURFACES_RECIPE_KIND &&
      candidate.sourceGroupId === sourceGroupId,
  )
  if (!exists) {
    return planError(
      'unknown-recipe',
      'sourceGroupId',
      `group "${sourceGroupId}" has no persisted paired control surface recipe`,
    )
  }
  return {
    ok: true,
    changed: true,
    document: {
      ...document,
      recipes: cloneProceduralRecipes(
        recipes.filter(
          (candidate) =>
            !(
              candidate.kind === PAIRED_CONTROL_SURFACES_RECIPE_KIND &&
              candidate.sourceGroupId === sourceGroupId
            ),
        ),
      ),
    },
  }
}

/** Mirrored control net for the port part: reflect one axis and flip winding. */
export function mirrorControlSurfacePoints(
  points: readonly (readonly [number, number, number][])[],
  axis: 'x' | 'y' | 'z',
): [number, number, number][][] {
  const index = axis === 'x' ? 0 : axis === 'y' ? 1 : 2
  return points.map((row) =>
    row
      .map((point) => {
        const copy: [number, number, number] = [point[0], point[1], point[2]]
        copy[index] = copy[index] === 0 ? 0 : -copy[index]
        return copy
      })
      .reverse(),
  )
}

/** Type guard for one paired recipe record. */
export function isPairedControlSurfacesRecipe(
  recipe: { kind: string },
): recipe is PairedControlSurfacesRecipeRecord {
  return recipe.kind === PAIRED_CONTROL_SURFACES_RECIPE_KIND
}

/** Normalized params type re-export for dependants. */
export type { PairedControlSurfacesRecipeParamsNormalized as PairedControlSurfacesParams }
