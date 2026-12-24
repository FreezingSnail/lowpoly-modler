/**
 * Lamp authoring transitions + sampled inspection (R04,
 * lowpoly-modler-5pss.3.4).
 *
 * Pure document transforms for typed cinematic lamps (R01 records in
 * `typedLights.ts`) consumed identically by the LightingPanel UI path
 * (`src/ui/lightingControls.ts` builders + callbacks) and the native
 * scripting path (`create-lamp` / `patch-lamp` / `attach-lamp` /
 * `aim-lamp` / `convert-legacy-light` / `delete-lamp` DSL commands in
 * `liveEditorApi.ts`), so an edit made through either path produces the
 * same record and one undo step upstream (the caller applies the
 * returned document through the session).
 *
 * - Creation defaults per kind; explicit local pose or world-preserving
 *   placement (sampled parent inverse for position, normalized
 *   orientation chain for rotation — singular parents reject before
 *   any mutation).
 * - Named patches (`searchlight` / `lantern` / `flood` / `panel`)
 *   merge preset fields under explicit patch fields; kind-inapplicable
 *   fields (angles on a point, range on a directional, …) reject.
 * - Legacy point → typed conversion frees the legacy slot in the same
 *   returned document (R01 `convertLegacyPointLightToTyped` for points;
 *   the spot variant mirrors its candidate-presentation accounting).
 * - Deletion removes the record and every `light` property lane that
 *   targeted it in the same step. Node deletion prunes parented lamps
 *   and clears dangling aims upstream (`pruneTypedLightsForDeletedNodes`
 *   in `partEdits.ts`); this module verifies that contract in tests.
 * - Light property keying reuses the M02/M03 lane shape and the R02
 *   `LIGHT_PROPERTY_REGISTRY` descriptors, but writes tracks directly:
 *   `animationEdits.ts` only registers node/material descriptors, so
 *   laminar dispatch lives here instead of widening that module.
 * - {@link buildLampInspection} is the bounded sampled readback behind
 *   the `lamps` inspection query: world direction/position, effective
 *   cone numbers, parent/aim, slot indices, per-light fallback
 *   diagnostics, shadow state and the ordered-fog density summary.
 *
 * Nothing here mutates its input document.
 */

import * as THREE from 'three'
import type {
  AnimationClip,
  PropertyLane,
  PropertyLaneKey,
  PropertyLaneValue,
} from './animationTypes'
import type {
  NodeRecord,
  ProjectDocument,
  ProjectPresentation,
  Quaternion,
  Vec3,
} from './document'
import {
  buildGroupLookup,
  createNodeWorldMatrix,
  type PoseOverrideMap,
} from '../scene/sceneMath'
import {
  evaluateClipLightRig,
  evaluateLightRig,
  LIGHT_PROPERTY_REGISTRY,
  type EvaluatedTypedLight,
} from './lightEvaluation'
import {
  propertyDescriptorFor,
  propertyValueProblem,
  type PropertyDescriptor,
} from './propertyLanes'
import {
  assertValidTypedLights,
  cloneTypedLight,
  cloneTypedLights,
  convertLegacyPointLightToTyped,
  documentTypedLights,
  nextTypedLightId,
  setTypedLights,
  withTypedLightAdded,
  withTypedLightRemoved,
  type PointTypedLight,
  type SpotTypedLight,
  type TypedLightKind,
  type TypedLightRecord,
} from './typedLights'

export type { TypedLightKind }

const IDENTITY_QUATERNION: Quaternion = { x: 0, y: 0, z: 0, w: 1 }
const SINGULAR_EPSILON = 1e-12
/** Bounded diagnostics retained in one inspection response. */
export const MAX_LAMP_INSPECTION_DIAGNOSTICS = 64

/** Authored lamp colour: sRGB byte triple or `#rrggbb` hex string. */
export type LampColorInput =
  | readonly [number, number, number]
  | string

/** Fields a named patch or an explicit patch may set on one lamp. */
export interface LampPatchInput {
  name?: string
  enabled?: boolean
  intensity?: number
  color?: LampColorInput
  range?: number
  innerAngleDegrees?: number
  outerAngleDegrees?: number
  width?: number
  height?: number
  shadowEnabled?: boolean
  shadowWeight?: number
  /** Aim target node id, or null to return to free rotation. */
  aimTargetNodeId?: string | null
  /** Aim offset (target-parent space); null clears the offset. */
  aimOffset?: Vec3 | null
  position?: Vec3
  rotation?: Quaternion
}

/** Creation input: a patch plus identity/kind/parent placement. */
export interface CreateLampInput extends LampPatchInput {
  /** Explicit stable lamp id; omitted allocates the next `${kind}-N`. */
  lampId?: string
  kind: TypedLightKind
  /** Named preset merged under explicit fields (kind-filtered). */
  preset?: LampPatchPresetId
  /** Parent part/group id, or null (default) for world space. */
  parentNodeId?: string | null
  /**
   * When true, `worldPosition`/`worldRotation` are the intended world
   * pose and the local pose is derived through the sampled parent
   * inverse (position) and orientation chain (rotation). Singular
   * parent transforms reject. Defaults to false (local pose verbatim).
   */
  preserveWorld?: boolean
  worldPosition?: Vec3
  worldRotation?: Quaternion
}

export interface LampAuthoringOptions {
  /** Sampled node poses for world-preserving attach math. */
  poseOverrides?: PoseOverrideMap
}

/** Named patch presets applied under explicit patch fields. */
export const LAMP_PATCH_PRESET_IDS = [
  'searchlight',
  'lantern',
  'flood',
  'panel',
] as const
export type LampPatchPresetId = (typeof LAMP_PATCH_PRESET_IDS)[number]

export const LAMP_PATCH_PRESETS: Readonly<
  Record<LampPatchPresetId, LampPatchInput>
> = {
  searchlight: {
    color: [255, 214, 160],
    intensity: 3,
    range: 12,
    innerAngleDegrees: 12,
    outerAngleDegrees: 30,
    shadowEnabled: false,
  },
  lantern: {
    color: [255, 180, 90],
    intensity: 2,
    range: 6,
    shadowEnabled: false,
  },
  flood: {
    color: [220, 232, 255],
    intensity: 2.5,
    range: 14,
    innerAngleDegrees: 25,
    outerAngleDegrees: 55,
    shadowEnabled: false,
  },
  panel: {
    color: [235, 240, 255],
    intensity: 1.5,
    width: 2,
    height: 1,
    range: 8,
    shadowEnabled: false,
  },
}

/** Clone one preset's patch fields (no shared arrays with the table). */
export function lampPatchFromPreset(
  preset: LampPatchPresetId,
): LampPatchInput {
  const source = LAMP_PATCH_PRESETS[preset]
  if (source === undefined) {
    throw new Error(
      `unknown lamp patch preset "${preset}" (expected ${LAMP_PATCH_PRESET_IDS.join(', ')})`,
    )
  }
  return {
    ...source,
    ...(source.color === undefined
      ? {}
      : { color: [...(source.color as readonly [number, number, number])] as [number, number, number] }),
  }
}

/** Normalize a lamp colour input to sRGB bytes, or throw. */
export function normalizeLampColor(
  input: LampColorInput,
): [number, number, number] {
  if (typeof input === 'string') {
    if (!/^#[0-9a-fA-F]{6}$/.test(input)) {
      throw new Error(
        `lamp color string must be "#rrggbb", received "${input}"`,
      )
    }
    return [
      parseInt(input.slice(1, 3), 16),
      parseInt(input.slice(3, 5), 16),
      parseInt(input.slice(5, 7), 16),
    ]
  }
  if (
    !Array.isArray(input) ||
    input.length !== 3 ||
    input.some(
      (channel) =>
        typeof channel !== 'number' ||
        !Number.isSafeInteger(channel) ||
        channel < 0 ||
        channel > 255,
    )
  ) {
    throw new Error('lamp color must be [r, g, b] integers 0-255 or "#rrggbb"')
  }
  return [input[0], input[1], input[2]]
}

function isFiniteVec3(value: Vec3): boolean {
  return (
    Number.isFinite(value.x) &&
    Number.isFinite(value.y) &&
    Number.isFinite(value.z)
  )
}

function normalizeQuaternionInput(value: Quaternion): Quaternion {
  const quat = new THREE.Quaternion(value.x, value.y, value.z, value.w)
  if (!quat.toArray().every(Number.isFinite) || quat.length() <= 1e-12) {
    throw new Error('lamp rotation must be a finite nonzero quaternion')
  }
  quat.normalize()
  return { x: quat.x, y: quat.y, z: quat.z, w: quat.w }
}

function findNode(
  document: ProjectDocument,
  nodeId: string,
): NodeRecord | undefined {
  return (
    (document.groups as readonly NodeRecord[]).find(
      (group) => group.id === nodeId,
    ) ??
    (document.parts as readonly NodeRecord[]).find(
      (part) => part.id === nodeId,
    )
  )
}

function isSingularMatrix(matrix: THREE.Matrix4): boolean {
  const e = matrix.elements
  if (!e.every((value) => Number.isFinite(value))) return true
  const columns = [
    Math.hypot(e[0]!, e[1]!, e[2]!),
    Math.hypot(e[4]!, e[5]!, e[6]!),
    Math.hypot(e[8]!, e[9]!, e[10]!),
  ]
  if (columns.some((length) => !(length > SINGULAR_EPSILON))) return true
  const determinant = matrix.determinant()
  return !Number.isFinite(determinant) || Math.abs(determinant) <= SINGULAR_EPSILON
}

/**
 * Normalized orientation chain for one node (sampled poses included,
 * scales excluded) — mirrors `lightEvaluation.ts` so a world-preserving
 * attach reproduces the evaluated world rotation exactly.
 */
function orientationChainFor(
  document: ProjectDocument,
  nodeId: string,
  poseOverrides: PoseOverrideMap | undefined,
): Quaternion {
  const groupsById = buildGroupLookup(document)
  const chain: Array<{ id: string; rotation: Quaternion }> = []
  const visited = new Set<string>()
  let currentId: string | null = nodeId
  while (currentId !== null) {
    if (visited.has(currentId)) break
    visited.add(currentId)
    const node = findNode(document, currentId)
    if (node === undefined) break
    const sampled = poseOverrides?.get(node.id)?.rotation ?? node.rotation
    chain.push({ id: node.id, rotation: sampled })
    const parentId =
      groupsById.get(node.id)?.parentGroupId ?? node.parentGroupId ?? null
    currentId = parentId
  }
  const accumulator = new THREE.Quaternion()
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const rotation = chain[index]!.rotation
    accumulator.multiply(
      new THREE.Quaternion(rotation.x, rotation.y, rotation.z, rotation.w).normalize(),
    )
  }
  return { x: accumulator.x, y: accumulator.y, z: accumulator.z, w: accumulator.w }
}

/**
 * Derive a parent-local pose from an intended world pose. Position goes
 * through the full sampled parent inverse; rotation through the
 * normalized orientation chain inverse. Singular parents reject.
 */
export function localPoseFromWorld(
  document: ProjectDocument,
  parentNodeId: string,
  worldPosition: Vec3,
  worldRotation: Quaternion,
  options: LampAuthoringOptions = {},
): { position: Vec3; rotation: Quaternion } {
  const parent = findNode(document, parentNodeId)
  if (parent === undefined) {
    throw new Error(`unknown parent node "${parentNodeId}"`)
  }
  const groupsById = buildGroupLookup(document)
  const matrix = createNodeWorldMatrix(
    parent,
    document,
    options.poseOverrides,
    groupsById,
  )
  if (isSingularMatrix(matrix)) {
    throw new Error(
      `parent node "${parentNodeId}" has a singular world transform; world-preserving lamp attach is not representable`,
    )
  }
  const inverse = matrix.clone().invert()
  if (!inverse.elements.every((value) => Number.isFinite(value))) {
    throw new Error(
      `parent node "${parentNodeId}" world inverse is not finite; lamp attach rejected`,
    )
  }
  const local = new THREE.Vector3(
    worldPosition.x,
    worldPosition.y,
    worldPosition.z,
  ).applyMatrix4(inverse)
  if (!Number.isFinite(local.x + local.y + local.z)) {
    throw new Error(
      `lamp world position does not resolve inside parent "${parentNodeId}"`,
    )
  }
  const parentChain = orientationChainFor(
    document,
    parentNodeId,
    options.poseOverrides,
  )
  const parentQuat = new THREE.Quaternion(
    parentChain.x,
    parentChain.y,
    parentChain.z,
    parentChain.w,
  ).normalize()
  const worldQuat = new THREE.Quaternion(
    worldRotation.x,
    worldRotation.y,
    worldRotation.z,
    worldRotation.w,
  )
  if (worldQuat.length() <= 1e-12 || !worldQuat.toArray().every(Number.isFinite)) {
    throw new Error('lamp world rotation must be a finite nonzero quaternion')
  }
  worldQuat.normalize()
  const localQuat = parentQuat.invert().multiply(worldQuat).normalize()
  return {
    position: { x: local.x, y: local.y, z: local.z },
    rotation: { x: localQuat.x, y: localQuat.y, z: localQuat.z, w: localQuat.w },
  }
}

function requireLamp(
  document: ProjectDocument,
  lampId: string,
): TypedLightRecord {
  const lamp = documentTypedLights(document).find((entry) => entry.id === lampId)
  if (lamp === undefined) {
    throw new Error(`unknown lamp "${lampId}"`)
  }
  return lamp
}

function assertPatchAppliesToKind(
  lampId: string,
  kind: TypedLightKind,
  patch: LampPatchInput,
): void {
  const reject = (field: string, applies: string): never => {
    throw new Error(
      `lamp "${lampId}" (${kind}) does not accept "${field}"; ${applies}`,
    )
  }
  if (kind === 'directional' && patch.range !== undefined) {
    reject('range', 'directional lamps have no range')
  }
  if (kind !== 'spot') {
    if (patch.innerAngleDegrees !== undefined) {
      reject('innerAngleDegrees', 'cone angles apply to spot lamps only')
    }
    if (patch.outerAngleDegrees !== undefined) {
      reject('outerAngleDegrees', 'cone angles apply to spot lamps only')
    }
  }
  if (kind !== 'rectangular') {
    if (patch.width !== undefined) reject('width', 'emitter size applies to rectangular lamps only')
    if (patch.height !== undefined) reject('height', 'emitter size applies to rectangular lamps only')
  }
  if (patch.aimTargetNodeId !== undefined && patch.aimTargetNodeId === null && patch.aimOffset !== undefined && patch.aimOffset !== null) {
    throw new Error(
      `lamp "${lampId}" patch clears the aim target but also sets aimOffset; aimOffset requires an aim target`,
    )
  }
  if (patch.aimOffset !== undefined && patch.aimOffset !== null && !isFiniteVec3(patch.aimOffset)) {
    throw new Error(`lamp "${lampId}" aimOffset must be finite`)
  }
  if (patch.position !== undefined && !isFiniteVec3(patch.position)) {
    throw new Error(`lamp "${lampId}" position must be finite`)
  }
}

/**
 * Append a typed lamp built from `input` (kind defaults fill omitted
 * patch fields; explicit fields win). Returns a new validated
 * document; slot overflow, duplicate ids, dangling parent/aim
 * references and singular world-preserving parents reject before any
 * mutation is observable.
 */
export function createLamp(
  document: ProjectDocument,
  input: CreateLampInput,
  options: LampAuthoringOptions = {},
): ProjectDocument {
  const lights = documentTypedLights(document)
  const lampId = input.lampId ?? nextTypedLightId(lights, input.kind)
  const parentNodeId = input.parentNodeId ?? null
  // R04 repair (finding 5): explicit kind-inapplicable fields reject
  // instead of being silently dropped by the per-kind record build.
  // Preset fields remain kind-filtered below.
  assertPatchAppliesToKind(lampId, input.kind, input)
  const presetPatch: LampPatchInput =
    input.preset === undefined ? {} : { ...lampPatchFromPreset(input.preset) }
  if (input.kind === 'directional') delete presetPatch.range
  if (input.kind !== 'spot') {
    delete presetPatch.innerAngleDegrees
    delete presetPatch.outerAngleDegrees
  }
  if (input.kind !== 'rectangular') {
    delete presetPatch.width
    delete presetPatch.height
  }
  const pick = <K extends keyof LampPatchInput>(
    field: K,
  ): LampPatchInput[K] =>
    input[field] !== undefined ? input[field] : presetPatch[field]

  let position: Vec3 = input.position ? { ...input.position } : { x: 0, y: 0, z: 0 }
  let rotation: Quaternion = input.rotation
    ? normalizeQuaternionInput(input.rotation)
    : { ...IDENTITY_QUATERNION }
  const preserveWorld =
    input.preserveWorld ??
    (input.worldPosition !== undefined || input.worldRotation !== undefined)
  if (preserveWorld) {
    const worldPosition = input.worldPosition ?? input.position ?? { x: 0, y: 0, z: 0 }
    const worldRotation = input.worldRotation ?? input.rotation ?? { ...IDENTITY_QUATERNION }
    if (parentNodeId === null) {
      position = { ...worldPosition }
      rotation = normalizeQuaternionInput(worldRotation)
    } else {
      const local = localPoseFromWorld(
        document,
        parentNodeId,
        worldPosition,
        worldRotation,
        options,
      )
      position = local.position
      rotation = local.rotation
    }
  }
  if (!isFiniteVec3(position)) {
    throw new Error(`lamp "${lampId}" position must be finite`)
  }

  const base = {
    id: lampId,
    name: pick('name'),
    parentNodeId,
    position,
    rotation,
    enabled: pick('enabled') ?? true,
    intensity: pick('intensity') ?? (input.kind === 'spot' ? 3 : input.kind === 'directional' ? 1 : 2),
    color: normalizeLampColor(pick('color') ?? [255, 214, 160]) as [number, number, number],
    ...(input.aimTargetNodeId === undefined
      ? {}
      : { aimTargetNodeId: input.aimTargetNodeId }),
    ...(input.aimOffset === undefined || input.aimOffset === null
      ? {}
      : {
          aimOffset: isFiniteVec3(input.aimOffset)
            ? { ...input.aimOffset }
            : (() => {
                throw new Error(`lamp "${lampId}" aimOffset must be finite`)
              })(),
        }),
    ...(pick('shadowEnabled') === undefined ? {} : { shadowEnabled: pick('shadowEnabled') }),
    ...(pick('shadowWeight') === undefined ? {} : { shadowWeight: pick('shadowWeight') }),
  }
  if (base.name !== undefined && (typeof base.name !== 'string' || base.name.trim().length === 0)) {
    throw new Error(`lamp "${lampId}" name must be nonblank when supplied`)
  }

  let record: TypedLightRecord
  switch (input.kind) {
    case 'point':
      record = {
        ...base,
        kind: 'point',
        range: pick('range') ?? 6,
      } as PointTypedLight
      break
    case 'spot':
      record = {
        ...base,
        kind: 'spot',
        range: pick('range') ?? 12,
        innerAngleDegrees: pick('innerAngleDegrees') ?? 12,
        outerAngleDegrees: pick('outerAngleDegrees') ?? 30,
      } as SpotTypedLight
      break
    case 'directional':
      record = { ...base, kind: 'directional' } as TypedLightRecord
      break
    case 'rectangular':
      record = {
        ...base,
        kind: 'rectangular',
        width: pick('width') ?? 2,
        height: pick('height') ?? 1,
        range: pick('range') ?? 8,
      } as TypedLightRecord
      break
  }
  // Drop an absent name key so equality/clone stay exact.
  if (record.name === undefined) delete record.name
  return withTypedLightAdded(document, record)
}

/**
 * Patch one lamp by id. `options.preset` merges under explicit patch
 * fields; kind-inapplicable fields reject. Clearing the aim target
 * also drops `aimOffset`. The candidate list validates as a whole
 * (slot budget, references, angle order) before it is adopted.
 */
export function patchLamp(
  document: ProjectDocument,
  lampId: string,
  patch: LampPatchInput,
  options: { preset?: LampPatchPresetId } = {},
): ProjectDocument {
  const existing = requireLamp(document, lampId)
  // Preset fields inapplicable to this kind are filtered out (a
  // `searchlight` preset still sets colour/intensity/range on a point
  // lantern); explicit patch fields inapplicable to the kind reject.
  const presetPatch: LampPatchInput =
    options.preset === undefined ? {} : lampPatchFromPreset(options.preset)
  if (existing.kind === 'directional') delete presetPatch.range
  if (existing.kind !== 'spot') {
    delete presetPatch.innerAngleDegrees
    delete presetPatch.outerAngleDegrees
  }
  if (existing.kind !== 'rectangular') {
    delete presetPatch.width
    delete presetPatch.height
  }
  const mergedPatch: LampPatchInput = { ...presetPatch, ...patch }
  assertPatchAppliesToKind(lampId, existing.kind, mergedPatch)

  const next = cloneTypedLight(existing)
  if (mergedPatch.name !== undefined) {
    if (typeof mergedPatch.name !== 'string' || mergedPatch.name.trim().length === 0) {
      throw new Error(`lamp "${lampId}" name must be nonblank when supplied`)
    }
    next.name = mergedPatch.name
  }
  if (mergedPatch.enabled !== undefined) next.enabled = mergedPatch.enabled
  if (mergedPatch.intensity !== undefined) next.intensity = mergedPatch.intensity
  if (mergedPatch.color !== undefined) next.color = normalizeLampColor(mergedPatch.color)
  if (mergedPatch.position !== undefined) next.position = { ...mergedPatch.position }
  if (mergedPatch.rotation !== undefined) {
    next.rotation = normalizeQuaternionInput(mergedPatch.rotation)
  }
  if (mergedPatch.shadowEnabled !== undefined) next.shadowEnabled = mergedPatch.shadowEnabled
  if (mergedPatch.shadowWeight !== undefined) next.shadowWeight = mergedPatch.shadowWeight
  if (mergedPatch.aimTargetNodeId !== undefined) {
    if (mergedPatch.aimTargetNodeId === null) {
      delete next.aimTargetNodeId
      delete next.aimOffset
    } else {
      next.aimTargetNodeId = mergedPatch.aimTargetNodeId
    }
  }
  if (mergedPatch.aimOffset !== undefined) {
    if (mergedPatch.aimOffset === null) {
      delete next.aimOffset
    } else {
      next.aimOffset = { ...mergedPatch.aimOffset }
    }
  }
  if (next.kind === 'point' || next.kind === 'spot' || next.kind === 'rectangular') {
    if (mergedPatch.range !== undefined) next.range = mergedPatch.range
  }
  if (next.kind === 'spot') {
    if (mergedPatch.innerAngleDegrees !== undefined) {
      next.innerAngleDegrees = mergedPatch.innerAngleDegrees
    }
    if (mergedPatch.outerAngleDegrees !== undefined) {
      next.outerAngleDegrees = mergedPatch.outerAngleDegrees
    }
  }
  if (next.kind === 'rectangular') {
    if (mergedPatch.width !== undefined) next.width = mergedPatch.width
    if (mergedPatch.height !== undefined) next.height = mergedPatch.height
  }

  const candidate = cloneTypedLights(documentTypedLights(document)).map((lamp) =>
    lamp.id === lampId ? next : lamp,
  )
  return setTypedLights(document, candidate)
}

/** Aim (or un-aim) one lamp at a node; see {@link patchLamp}. */
export function aimLamp(
  document: ProjectDocument,
  lampId: string,
  aimTargetNodeId: string | null,
  aimOffset?: Vec3 | null,
): ProjectDocument {
  return patchLamp(document, lampId, {
    aimTargetNodeId,
    ...(aimOffset === undefined ? {} : { aimOffset }),
  })
}

/**
 * Reparent one lamp. With `preserveWorld` (default) the evaluated
 * world pose at the current sample is preserved through the new
 * parent's sampled inverse (singular/unresolved definitions reject);
 * otherwise the authored local pose is kept verbatim under the new
 * parent. Aiming at the new parent rejects as cyclic (R01 validation).
 */
export function attachLamp(
  document: ProjectDocument,
  lampId: string,
  parentNodeId: string | null,
  options: LampAuthoringOptions & { preserveWorld?: boolean } = {},
): ProjectDocument {
  const existing = requireLamp(document, lampId)
  if (parentNodeId !== null && findNode(document, parentNodeId) === undefined) {
    throw new Error(`unknown parent node "${parentNodeId}"`)
  }
  if (parentNodeId === existing.parentNodeId) return document
  if (options.preserveWorld === false) {
    // Keep the authored local pose verbatim under the new parent.
    return setTypedLights(document, [
      ...cloneTypedLights(documentTypedLights(document)).map((lamp) =>
        lamp.id === lampId
          ? { ...cloneTypedLight(lamp), parentNodeId }
          : lamp,
      ),
    ])
  }
  const rig = evaluateLightRig(document, {
    poseOverrides: options.poseOverrides,
  })
  const entry = rig.lights.find((candidate) => candidate.id === lampId)
  if (
    entry === undefined ||
    !entry.worldPoseResolved ||
    entry.worldPosition === null ||
    entry.worldRotation === null
  ) {
    throw new Error(
      `lamp "${lampId}" has no resolved world pose to preserve (parent unresolved or singular)`,
    )
  }
  let local: { position: Vec3; rotation: Quaternion }
  if (parentNodeId === null) {
    local = {
      position: { ...entry.worldPosition },
      rotation: { ...entry.worldRotation },
    }
  } else {
    local = localPoseFromWorld(
      document,
      parentNodeId,
      entry.worldPosition,
      entry.worldRotation,
      options,
    )
  }
  const candidate = cloneTypedLights(documentTypedLights(document)).map((lamp) =>
    lamp.id === lampId
      ? {
          ...cloneTypedLight(lamp),
          parentNodeId,
          position: local.position,
          rotation: local.rotation,
        }
      : lamp,
  )
  return setTypedLights(document, candidate)
}

/** Strip every `light` lane targeting `lampId` from all clips. */
export function stripLightPropertyLanes(
  document: ProjectDocument,
  lampId: string,
): ProjectDocument {
  let changed = false
  const clips = document.clips.map((clip) => {
    const lanes = clip.propertyTracks ?? []
    const kept = lanes.filter(
      (lane) => !(lane.targetKind === 'light' && lane.targetId === lampId),
    )
    if (kept.length === lanes.length) return clip
    changed = true
    const { propertyTracks: _ignored, ...rest } = clip
    void _ignored
    return kept.length === 0 ? rest : { ...rest, propertyTracks: kept }
  })
  return changed ? { ...document, clips } : document
}

/**
 * Delete one lamp and every property lane targeting it, atomically:
 * one returned document, one upstream undo step.
 */
export function removeLamp(
  document: ProjectDocument,
  lampId: string,
): ProjectDocument {
  requireLamp(document, lampId)
  return stripLightPropertyLanes(
    withTypedLightRemoved(document, lampId),
    lampId,
  )
}

/** Options for {@link convertLegacyLamp}. */
export interface ConvertLegacyLampOptions extends LampPatchInput {
  /** Typed lamp id; omitted allocates the next `${kind}-N` free id. */
  lampId?: string
  /** Target kind (`point` default, or `spot` for a searchlight). */
  kind?: 'point' | 'spot'
  /** Parent node for the converted lamp (default null = world). */
  parentNodeId?: string | null
  /** Name the converted lamp (default: the legacy light id). */
  preset?: LampPatchPresetId
  /**
   * Preserve the legacy world position under an explicit parent
   * (default false: `position` defaults to the legacy world values
   * interpreted in the parent's local space).
   */
  preserveWorld?: boolean
  worldPosition?: Vec3
  worldRotation?: Quaternion
}

/**
 * Convert one legacy presentation point light into a typed lamp in
 * the same transaction that frees its slot (budget-neutral, one undo
 * step). Colour/intensity/range carry over exactly; spot conversions
 * take cone angles from the patch (searchlight defaults otherwise).
 */
export function convertLegacyLamp(
  document: ProjectDocument,
  legacyId: string,
  options: ConvertLegacyLampOptions = {},
  authoringOptions: LampAuthoringOptions = {},
): ProjectDocument {
  const legacy = (document.presentation?.pointLights ?? []).find(
    (point) => point.id === legacyId,
  )
  if (legacy === undefined) {
    throw new Error(`unknown legacy point light "${legacyId}"`)
  }
  const kind = options.kind ?? 'point'
  const lampId =
    options.lampId ?? nextTypedLightId(documentTypedLights(document), kind)
  const parentNodeId = options.parentNodeId ?? null
  // R04 repair (finding 5): explicit kind-inapplicable fields reject
  // (angles on a point conversion, emitter size on point/spot) rather
  // than being silently dropped; preset fields stay kind-filtered.
  assertPatchAppliesToKind(lampId, kind, options)

  let position: Vec3 = options.position ? { ...options.position } : { ...legacy.position }
  let rotation: Quaternion = options.rotation
    ? normalizeQuaternionInput(options.rotation)
    : { ...IDENTITY_QUATERNION }
  if (options.preserveWorld === true && parentNodeId !== null) {
    const local = localPoseFromWorld(
      document,
      parentNodeId,
      options.worldPosition ?? legacy.position,
      options.worldRotation ?? rotation,
      authoringOptions,
    )
    position = local.position
    rotation = local.rotation
  } else if (options.preserveWorld === true && parentNodeId === null) {
    if (options.worldPosition !== undefined) position = { ...options.worldPosition }
    if (options.worldRotation !== undefined) {
      rotation = normalizeQuaternionInput(options.worldRotation)
    }
  }

  const presetPatch =
    options.preset === undefined ? {} : lampPatchFromPreset(options.preset)
  const enabled = options.enabled ?? presetPatch.enabled ?? true
  const shadowEnabled = options.shadowEnabled ?? presetPatch.shadowEnabled
  const shadowWeight = options.shadowWeight ?? presetPatch.shadowWeight

  if (kind === 'point') {
    const converted = convertLegacyPointLightToTyped(document, legacyId, lampId, {
      parentNodeId,
      position,
      rotation,
      name: options.name ?? legacyId,
      enabled,
      ...(options.aimTargetNodeId === undefined
        ? {}
        : { aimTargetNodeId: options.aimTargetNodeId }),
      ...(options.aimOffset === undefined || options.aimOffset === null
        ? {}
        : { aimOffset: { ...options.aimOffset } }),
      ...(shadowEnabled === undefined ? {} : { shadowEnabled }),
      ...(shadowWeight === undefined ? {} : { shadowWeight }),
    })
    // Explicit overrides win over the carried legacy values; the
    // preset only supplied shadow defaults above for conversions.
    const explicitPatch: LampPatchInput = {
      ...(options.intensity === undefined ? {} : { intensity: options.intensity }),
      ...(options.color === undefined ? {} : { color: options.color }),
      ...(options.range === undefined ? {} : { range: options.range }),
    }
    return Object.keys(explicitPatch).length === 0
      ? converted
      : patchLamp(converted, lampId, explicitPatch)
  }

  // Spot conversion mirrors the point helper's freed-slot accounting.
  const remaining = (document.presentation?.pointLights ?? [])
    .filter((point) => point.id !== legacyId)
    .map((point) => ({
      id: point.id,
      color: [...point.color] as [number, number, number],
      position: { ...point.position },
      intensity: point.intensity,
      range: point.range,
    }))
  const converted: SpotTypedLight = {
    id: lampId,
    kind: 'spot',
    name: options.name ?? legacyId,
    parentNodeId,
    position,
    rotation,
    enabled,
    intensity: options.intensity ?? legacy.intensity,
    color: options.color === undefined ? ([...legacy.color] as [number, number, number]) : normalizeLampColor(options.color),
    ...(options.aimTargetNodeId === undefined || options.aimTargetNodeId === null
      ? {}
      : { aimTargetNodeId: options.aimTargetNodeId }),
    ...(options.aimOffset === undefined || options.aimOffset === null
      ? {}
      : { aimOffset: { ...options.aimOffset } }),
    ...(shadowEnabled === undefined ? {} : { shadowEnabled }),
    ...(shadowWeight === undefined ? {} : { shadowWeight }),
    range: options.range ?? legacy.range,
    innerAngleDegrees:
      options.innerAngleDegrees ?? presetPatch.innerAngleDegrees ?? 12,
    outerAngleDegrees:
      options.outerAngleDegrees ?? presetPatch.outerAngleDegrees ?? 30,
  }
  const candidateLights = [
    ...cloneTypedLights(documentTypedLights(document)),
    converted,
  ]
  let candidatePresentation: ProjectPresentation | undefined
  if (document.presentation !== undefined) {
    const next: ProjectPresentation = { ...document.presentation }
    if (remaining.length === 0) {
      delete next.pointLights
    } else {
      next.pointLights = remaining
    }
    candidatePresentation = Object.values(next).some(
      (field) => field !== undefined,
    )
      ? next
      : undefined
  }
  const candidateDocument: ProjectDocument = {
    ...document,
    lights: candidateLights,
  }
  if (candidatePresentation === undefined) {
    delete candidateDocument.presentation
  } else {
    candidateDocument.presentation = candidatePresentation
  }
  assertValidTypedLights(candidateLights, candidateDocument)
  return { ...candidateDocument, lights: cloneTypedLights(candidateLights) }
}

// ---------------------------------------------------------------------------
// Light property lanes (M03-compatible writes against the R02 registry)
// ---------------------------------------------------------------------------

/** Property names a `light` lane may address (R02 descriptors). */
export function lightPropertyAppliesToKind(
  property: string,
  kind: TypedLightKind,
): boolean {
  switch (property) {
    case 'enabled':
    case 'visible':
    case 'color':
    case 'intensity':
    case 'shadowEnabled':
    case 'shadowWeight':
      return true
    case 'range':
      return kind !== 'directional'
    case 'innerAngleDegrees':
    case 'outerAngleDegrees':
      return kind === 'spot'
    case 'width':
    case 'height':
      return kind === 'rectangular'
    default:
      return false
  }
}

function requireLightPropertyDescriptor(
  document: ProjectDocument,
  lampId: string,
  property: string,
): { lamp: TypedLightRecord; descriptor: PropertyDescriptor } {
  const lamp = requireLamp(document, lampId)
  const descriptor = propertyDescriptorFor('light', property, LIGHT_PROPERTY_REGISTRY)
  if (descriptor === undefined) {
    throw new Error(
      `unregistered property "${property}" for light target "${lampId}"`,
    )
  }
  if (!lightPropertyAppliesToKind(property, lamp.kind)) {
    throw new Error(
      `property "${property}" does not apply to ${lamp.kind} lamp "${lampId}"`,
    )
  }
  return { lamp, descriptor }
}

function requireClip(document: ProjectDocument, clipId: string): AnimationClip {
  const clip = document.clips.find((candidate) => candidate.id === clipId)
  if (clip === undefined) {
    throw new Error(`unknown clip "${clipId}"`)
  }
  return clip
}

function validateLightKeyValue(
  descriptor: PropertyDescriptor,
  value: unknown,
  easing: string | undefined,
  lampId: string,
  property: string,
): PropertyLaneValue {
  const problem = propertyValueProblem(descriptor, value)
  if (problem !== null) {
    throw new Error(
      `invalid value for light "${lampId}" property "${property}": ${problem}`,
    )
  }
  if (easing !== undefined) {
    if (easing !== 'linear' && easing !== 'eased') {
      throw new Error(`easing for light "${lampId}" property "${property}" must be 'linear' or 'eased'`)
    }
    if (descriptor.interpolation === 'stepped') {
      throw new Error(
        `easing is incompatible with stepped property "${property}" on light "${lampId}"`,
      )
    }
  }
  return value as PropertyLaneValue
}

function withLightLane(
  document: ProjectDocument,
  clipId: string,
  lane: PropertyLane,
): ProjectDocument {
  const clips = document.clips.map((clip) => {
    if (clip.id !== clipId) return clip
    const lanes = (clip.propertyTracks ?? []).filter(
      (entry) =>
        !(
          entry.targetKind === 'light' &&
          entry.targetId === lane.targetId &&
          entry.property === lane.property
        ),
    )
    const sorted = [...lanes, lane].sort(
      (a, b) =>
        (a.targetKind < b.targetKind ? -1 : a.targetKind > b.targetKind ? 1 : 0) ||
        (a.targetId < b.targetId ? -1 : a.targetId > b.targetId ? 1 : 0) ||
        (a.property < b.property ? -1 : a.property > b.property ? 1 : 0),
    )
    const { propertyTracks: _ignored, ...rest } = clip
    void _ignored
    return sorted.length === 0 ? rest : { ...rest, propertyTracks: sorted }
  })
  return { ...document, clips }
}

function laneKeysEqual(
  a: readonly PropertyLaneKey[],
  b: readonly PropertyLaneKey[],
): boolean {
  return (
    a.length === b.length &&
    a.every((key, index) => {
      const other = b[index]!
      const equal = Array.isArray(key.value)
        ? Array.isArray(other.value) &&
          key.value[0] === other.value[0] &&
          key.value[1] === other.value[1] &&
          key.value[2] === other.value[2]
        : key.value === other.value
      return (
        key.frame === other.frame &&
        (key.easing ?? undefined) === (other.easing ?? undefined) &&
        equal
      )
    })
  )
}

/** Upsert one light property key (M03 `set-property-key`, light target). */
export function setLightPropertyKey(
  document: ProjectDocument,
  clipId: string,
  lampId: string,
  property: string,
  frame: number,
  value: PropertyLaneValue,
  easing?: 'linear' | 'eased',
): ProjectDocument {
  const { descriptor } = requireLightPropertyDescriptor(document, lampId, property)
  const clip = requireClip(document, clipId)
  if (!Number.isSafeInteger(frame) || frame < 0 || frame > clip.endFrame) {
    throw new Error(
      `frame ${frame} is outside clip "${clipId}" ending at ${clip.endFrame}`,
    )
  }
  const storedValue = validateLightKeyValue(descriptor, value, easing, lampId, property)
  const existing = (clip.propertyTracks ?? []).find(
    (lane) =>
      lane.targetKind === 'light' &&
      lane.targetId === lampId &&
      lane.property === property,
  )
  const key: PropertyLaneKey = {
    frame,
    value: (Array.isArray(storedValue) ? [...storedValue] : storedValue) as PropertyLaneValue,
    ...(easing === undefined ? {} : { easing }),
  }
  const keys = [
    ...(existing?.keys.filter((candidate) => candidate.frame !== frame) ?? []),
    key,
  ].sort((a, b) => a.frame - b.frame)
  if (
    existing !== undefined &&
    laneKeysEqual(existing.keys, keys)
  ) {
    return document
  }
  return withLightLane(document, clipId, {
    targetKind: 'light',
    targetId: lampId,
    property,
    keys,
  })
}

/** Replace every key of one light property lane (M03, light target). */
export function replaceLightPropertyKeys(
  document: ProjectDocument,
  clipId: string,
  lampId: string,
  property: string,
  keys: readonly PropertyLaneKey[],
): ProjectDocument {
  const { descriptor } = requireLightPropertyDescriptor(document, lampId, property)
  const clip = requireClip(document, clipId)
  if (keys.length === 0 || keys.length > 1024) {
    throw new Error(
      `keys must hold 1-1024 entries for light "${lampId}" property "${property}"`,
    )
  }
  const seen = new Set<number>()
  const stored = keys.map((key) => {
    if (!Number.isSafeInteger(key.frame) || key.frame < 0 || key.frame > clip.endFrame) {
      throw new Error(
        `frame ${key.frame} is outside clip "${clipId}" ending at ${clip.endFrame}`,
      )
    }
    if (seen.has(key.frame)) {
      throw new Error(`duplicate property key frame ${key.frame}`)
    }
    seen.add(key.frame)
    const value = validateLightKeyValue(
      descriptor,
      key.value,
      key.easing,
      lampId,
      property,
    )
    return {
      frame: key.frame,
      value: (Array.isArray(value) ? [...value] : value) as PropertyLaneValue,
      ...(key.easing === undefined ? {} : { easing: key.easing }),
    } satisfies PropertyLaneKey
  }).sort((a, b) => a.frame - b.frame)
  const existing = (clip.propertyTracks ?? []).find(
    (lane) =>
      lane.targetKind === 'light' &&
      lane.targetId === lampId &&
      lane.property === property,
  )
  if (existing !== undefined && laneKeysEqual(existing.keys, stored)) {
    return document
  }
  return withLightLane(document, clipId, {
    targetKind: 'light',
    targetId: lampId,
    property,
    keys: stored,
  })
}

/** Delete one light property key; deleting the final key removes the lane. */
export function deleteLightPropertyKey(
  document: ProjectDocument,
  clipId: string,
  lampId: string,
  property: string,
  frame: number,
): ProjectDocument {
  requireLightPropertyDescriptor(document, lampId, property)
  const clip = requireClip(document, clipId)
  const existing = (clip.propertyTracks ?? []).find(
    (lane) =>
      lane.targetKind === 'light' &&
      lane.targetId === lampId &&
      lane.property === property,
  )
  if (existing === undefined) {
    throw new Error(
      `no light property lane "${property}" for lamp "${lampId}" in clip "${clipId}"`,
    )
  }
  const keys = existing.keys.filter((key) => key.frame !== frame)
  if (keys.length === existing.keys.length) {
    throw new Error(
      `no property key at frame ${frame} for light "${lampId}" property "${property}"`,
    )
  }
  if (keys.length === 0) {
    return stripLightPropertyLane(document, clipId, lampId, property)
  }
  return withLightLane(document, clipId, {
    targetKind: 'light',
    targetId: lampId,
    property,
    keys: keys.map((key) => ({
      ...key,
      value: (Array.isArray(key.value) ? [...key.value] : key.value) as PropertyLaneValue,
    })),
  })
}

/** Remove a whole light property lane from one clip. */
export function stripLightPropertyLane(
  document: ProjectDocument,
  clipId: string,
  lampId: string,
  property: string,
): ProjectDocument {
  const clip = requireClip(document, clipId)
  const lanes = clip.propertyTracks ?? []
  const kept = lanes.filter(
    (lane) =>
      !(
        lane.targetKind === 'light' &&
        lane.targetId === lampId &&
        lane.property === property
      ),
  )
  if (kept.length === lanes.length) {
    throw new Error(
      `no light property lane "${property}" for lamp "${lampId}" in clip "${clipId}"`,
    )
  }
  const clips = document.clips.map((candidate) => {
    if (candidate.id !== clipId) return candidate
    const { propertyTracks: _ignored, ...rest } = candidate
    void _ignored
    return kept.length === 0 ? rest : { ...rest, propertyTracks: kept }
  })
  return { ...document, clips }
}

/** Delete a whole light property lane (M03 `delete-property-track`). */
export function deleteLightPropertyTrack(
  document: ProjectDocument,
  clipId: string,
  lampId: string,
  property: string,
): ProjectDocument {
  requireLightPropertyDescriptor(document, lampId, property)
  return stripLightPropertyLane(document, clipId, lampId, property)
}

/** Authored rest value of one light property (null when inapplicable). */
export function lightPropertyRestValue(
  document: ProjectDocument,
  lampId: string,
  property: string,
): PropertyLaneValue | null {
  const lamp = documentTypedLights(document).find((entry) => entry.id === lampId)
  if (lamp === undefined) return null
  switch (property) {
    case 'enabled':
      return lamp.enabled
    case 'visible':
      return true
    case 'color':
      return [lamp.color[0] / 255, lamp.color[1] / 255, lamp.color[2] / 255]
    case 'intensity':
      return lamp.intensity
    case 'range':
      return lamp.kind === 'directional' ? null : lamp.range
    case 'innerAngleDegrees':
      return lamp.kind === 'spot' ? lamp.innerAngleDegrees : null
    case 'outerAngleDegrees':
      return lamp.kind === 'spot' ? lamp.outerAngleDegrees : null
    case 'shadowEnabled':
      return lamp.shadowEnabled ?? false
    case 'shadowWeight':
      return lamp.shadowWeight ?? null
    case 'width':
      return lamp.kind === 'rectangular' ? lamp.width : null
    case 'height':
      return lamp.kind === 'rectangular' ? lamp.height : null
    default:
      return null
  }
}

// ---------------------------------------------------------------------------
// Sampled inspection (bounded `lamps` query readback)
// ---------------------------------------------------------------------------

/** Cone numbers for one spot at its evaluated/authored range. */
export interface LampConePreview {
  readonly apex: Vec3
  readonly direction: Vec3
  readonly range: number
  readonly innerAngleDegrees: number
  readonly outerAngleDegrees: number
  /** Outer-cone radius at `range`: `tan(outer) * range`. */
  readonly radiusAtRange: number
  readonly innerRadiusAtRange: number
}

/** Cone preview from an evaluated entry (world apex/direction). */
export function lampConePreview(
  entry: EvaluatedTypedLight,
): LampConePreview | null {
  if (entry.record.kind !== 'spot' || entry.worldPosition === null || entry.direction === null) {
    return null
  }
  const outer = (entry.record.outerAngleDegrees * Math.PI) / 180
  const inner = (entry.record.innerAngleDegrees * Math.PI) / 180
  return {
    apex: { ...entry.worldPosition },
    direction: { ...entry.direction },
    range: entry.record.range,
    innerAngleDegrees: entry.record.innerAngleDegrees,
    outerAngleDegrees: entry.record.outerAngleDegrees,
    radiusAtRange: Math.tan(outer) * entry.record.range,
    innerRadiusAtRange: Math.tan(inner) * entry.record.range,
  }
}

/** One bounded sampled lamp row (world pose, cone, slots, fallback). */
export interface LampInspectionRow {
  readonly id: string
  readonly kind: TypedLightKind
  readonly name: string | null
  readonly parentNodeId: string | null
  readonly aimTargetNodeId: string | null
  readonly aiming: boolean
  readonly worldPoseResolved: boolean
  readonly worldPosition: Vec3 | null
  readonly direction: Vec3 | null
  readonly right: Vec3 | null
  readonly up: Vec3 | null
  readonly aimPoint: Vec3 | null
  readonly localSlotIndex: number | null
  readonly directionalSlotIndex: number | null
  readonly authoredEnabled: boolean
  readonly sampledEnabled: boolean
  readonly effectiveEnabled: boolean
  readonly visible: boolean
  readonly intensity: number
  readonly authoredIntensity: number
  readonly color: readonly [number, number, number]
  readonly range: number | null
  readonly innerAngleDegrees: number | null
  readonly outerAngleDegrees: number | null
  readonly width: number | null
  readonly height: number | null
  readonly shadowEnabled: boolean
  readonly shadowWeight: number | null
  /** Evaluation diagnostic codes touching this lamp (fallback reasons). */
  readonly fallbackCodes: readonly string[]
  readonly conePreview: LampConePreview | null
}

export interface LampInspection {
  readonly frame: number | null
  readonly clipId: string | null
  readonly rows: readonly LampInspectionRow[]
  /** Typed lamps before `lampId` filtering. */
  readonly totalCount: number
  readonly legacyPointCount: number
  readonly localSlotsUsed: number
  readonly localSlotCapacity: number
  readonly directionalSlotsUsed: number
  readonly diagnostics: readonly {
    readonly code: string
    readonly lightId?: string
    readonly nodeId?: string
    readonly property?: string
    readonly message: string
  }[]
  readonly diagnosticsTruncated: boolean
  /** Ordered-fog density summary (null when no fog record), for the
   *  volumetric-density readback slot in the rendering contract. */
  readonly orderedFogDensity: number | null
}

export interface LampInspectionOptions {
  clipId?: string
  /** Sample frame; requires `clipId` (defaults to 0 with a clip). */
  frame?: number
  /** Restrict rows to one lamp id. */
  lampId?: string
  poseOverrides?: PoseOverrideMap
}

/**
 * Bounded sampled lamp readback: clip-sampled (pose → property lanes →
 * lights) when `clipId` is given, rest evaluation otherwise. Rows are
 * in authored order; diagnostics are capped at
 * {@link MAX_LAMP_INSPECTION_DIAGNOSTICS} with an explicit truncation flag.
 */
export function buildLampInspection(
  document: ProjectDocument,
  options: LampInspectionOptions = {},
): LampInspection {
  if (options.frame !== undefined && options.clipId === undefined) {
    throw new Error('lamp inspection frame requires a clipId')
  }
  if (options.lampId !== undefined) {
    requireLamp(document, options.lampId)
  }
  let frame: number | null = null
  let clipId: string | null = null
  let rig
  if (options.clipId !== undefined) {
    const clip = requireClip(document, options.clipId)
    frame = options.frame ?? 0
    clipId = clip.id
    rig = evaluateClipLightRig(document, clip, frame)
  } else {
    rig = evaluateLightRig(document, {
      poseOverrides: options.poseOverrides,
    })
  }
  const diagnosticsByLight = new Map<string, string[]>()
  for (const diagnostic of rig.diagnostics) {
    if (diagnostic.lightId !== undefined) {
      const codes = diagnosticsByLight.get(diagnostic.lightId) ?? []
      codes.push(diagnostic.code)
      diagnosticsByLight.set(diagnostic.lightId, codes)
    }
  }
  const rows: LampInspectionRow[] = rig.lights
    .filter((entry) => options.lampId === undefined || entry.id === options.lampId)
    .map((entry) => {
      const record = entry.record
      return {
        id: entry.id,
        kind: entry.kind,
        name: entry.name ?? null,
        parentNodeId: entry.parentNodeId,
        aimTargetNodeId: entry.aimTargetNodeId,
        aiming: entry.aiming,
        worldPoseResolved: entry.worldPoseResolved,
        worldPosition: entry.worldPosition === null ? null : { ...entry.worldPosition },
        direction: entry.direction === null ? null : { ...entry.direction },
        right: entry.right === null ? null : { ...entry.right },
        up: entry.up === null ? null : { ...entry.up },
        aimPoint: entry.aimPoint === null ? null : { ...entry.aimPoint },
        localSlotIndex: entry.localSlotIndex,
        directionalSlotIndex: entry.directionalSlotIndex,
        authoredEnabled: entry.authoredEnabled,
        sampledEnabled: entry.sampledEnabled,
        effectiveEnabled: entry.effectiveEnabled,
        visible: entry.visible,
        intensity: entry.effectiveIntensity,
        authoredIntensity: entry.authored.intensity,
        color: [...record.color] as [number, number, number],
        range: record.kind === 'directional' ? null : record.range,
        innerAngleDegrees:
          record.kind === 'spot' ? record.innerAngleDegrees : null,
        outerAngleDegrees:
          record.kind === 'spot' ? record.outerAngleDegrees : null,
        width: record.kind === 'rectangular' ? record.width : null,
        height: record.kind === 'rectangular' ? record.height : null,
        shadowEnabled: record.shadowEnabled ?? false,
        shadowWeight: record.shadowWeight ?? null,
        fallbackCodes: [...(diagnosticsByLight.get(entry.id) ?? [])],
        conePreview: lampConePreview(entry),
      }
    })
  const diagnostics = rig.diagnostics.slice(0, MAX_LAMP_INSPECTION_DIAGNOSTICS)
  return {
    frame,
    clipId,
    rows,
    totalCount: rig.lights.length,
    legacyPointCount: rig.legacyPointCount,
    localSlotsUsed: rig.localSlotsUsed,
    localSlotCapacity: rig.localSlotCapacity,
    directionalSlotsUsed: rig.directionalSlotsUsed,
    diagnostics: diagnostics.map((diagnostic) => ({
      code: diagnostic.code,
      ...(diagnostic.lightId === undefined ? {} : { lightId: diagnostic.lightId }),
      ...(diagnostic.nodeId === undefined ? {} : { nodeId: diagnostic.nodeId }),
      ...(diagnostic.property === undefined
        ? {}
        : { property: diagnostic.property }),
      message: diagnostic.message,
    })),
    diagnosticsTruncated: rig.diagnostics.length > diagnostics.length,
    orderedFogDensity: document.presentation?.orderedFog?.density ?? null,
  }
}

/* ------------------------------------------------------------------ */
/* Panel host handlers (R04 repair): the App-side adapter committing  */
/* LightingPanel callbacks through the transitions above via the      */
/* session. The host performs the preset split here (panel patch      */
/* `preset` → `patchLamp` options), pins an optional expected         */
/* revision (stale pins reject before any apply, mirroring DSL        */
/* batches), and keys light lanes at the host-reported sample frame.  */
/* ------------------------------------------------------------------ */

/** Structural session surface the panel handlers need. */
export interface LampPanelSession {
  apply(
    edit: (document: ProjectDocument) => ProjectDocument,
    label?: string,
  ): boolean
  readonly document: ProjectDocument
  readonly revision: number
}

export interface LampPanelHandlerOptions {
  /**
   * Revision pin checked before every commit; a mismatch throws a
   * stale-revision error and applies nothing. Omit for unpinned edits
   * (the session always applies to its current document).
   */
  expectedRevision?: number
  /** Active clip sample for light-lane keying; null disables keying. */
  getSampleFrame?: () => { clipId: string; frame: number } | null | undefined
  /** Receives the error message before the handler rethrows it. */
  onError?: (message: string) => void
  /**
   * React-event hosts pass true: failures surface via `onError` (status
   * text) instead of throwing out of the click handler. Default false
   * keeps errors loud for tests and direct callers.
   */
  swallowErrors?: boolean
}

/** Patch shape emitted by the panel (preset split happens host-side). */
export interface LampPanelPatch extends LampPatchInput {
  preset?: string
}

/** Callbacks matching `LightingPanelProps` lamp handlers. */
export interface LampPanelHandlers {
  onCreateTypedLamp: (input: CreateLampInput) => void
  onPatchTypedLamp: (lampId: string, patch: LampPanelPatch) => void
  onAttachTypedLamp: (lampId: string, parentNodeId: string | null) => void
  onAimTypedLamp: (lampId: string, targetNodeId: string | null) => void
  onRemoveTypedLamp: (lampId: string) => void
  onConvertLegacyTypedLamp: (legacyId: string, kind: 'point' | 'spot') => void
  onKeyTypedLamp: (
    lampId: string,
    property: string,
    value: PropertyLaneValue,
  ) => void
}

/**
 * Build the panel lamp callbacks bound to `session`. Every callback is
 * one `session.apply` (one undo step); failures (validation, stale pin,
 * no sample for keying) report through `options.onError` and rethrow so
 * the host's action wrapper can surface them — nothing is swallowed.
 */
export function createLampPanelHandlers(
  session: LampPanelSession,
  options: LampPanelHandlerOptions = {},
): LampPanelHandlers {
  const commit = (
    label: string,
    edit: (document: ProjectDocument) => ProjectDocument,
  ): void => {
    try {
      if (
        options.expectedRevision !== undefined &&
        session.revision !== options.expectedRevision
      ) {
        throw new Error(
          `stale revision: lamp edit pinned at ${options.expectedRevision}, current revision is ${session.revision}`,
        )
      }
      session.apply(edit, label)
    } catch (error) {
      options.onError?.(
        error instanceof Error ? error.message : 'Lamp edit failed',
      )
      if (options.swallowErrors !== true) throw error
    }
  }
  return {
    onCreateTypedLamp: (input) =>
      commit('Add lamp', (document) => createLamp(document, input)),
    onPatchTypedLamp: (lampId, patch) => {
      const { preset, ...rest } = patch
      commit('Edit lamp', (document) =>
        patchLamp(document, lampId, rest, {
          preset: preset as LampPatchPresetId | undefined,
        }),
      )
    },
    onAttachTypedLamp: (lampId, parentNodeId) =>
      commit('Attach lamp', (document) =>
        attachLamp(document, lampId, parentNodeId),
      ),
    onAimTypedLamp: (lampId, targetNodeId) =>
      commit('Aim lamp', (document) => aimLamp(document, lampId, targetNodeId)),
    onRemoveTypedLamp: (lampId) =>
      commit('Remove lamp', (document) => removeLamp(document, lampId)),
    onConvertLegacyTypedLamp: (legacyId, kind) =>
      commit('Convert light', (document) =>
        convertLegacyLamp(document, legacyId, { kind }),
      ),
    onKeyTypedLamp: (lampId, property, value) => {
      const sample = options.getSampleFrame?.() ?? null
      if (sample === null) {
        const message =
          'Cannot key lamp: no active clip sample (open Animate mode with a clip selected)'
        options.onError?.(message)
        if (options.swallowErrors !== true) throw new Error(message)
        return
      }
      commit('Key lamp', (document) =>
        setLightPropertyKey(
          document,
          sample.clipId,
          lampId,
          property,
          sample.frame,
          value,
        ),
      )
    },
  }
}
