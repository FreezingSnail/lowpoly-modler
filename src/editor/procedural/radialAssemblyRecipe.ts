/**
 * VUB.5: persisted radial-assembly layouts that own repeated district groups
 * and attached spoke endpoints.
 *
 * A recipe records the source group subtree, the radial layout parameters,
 * every stable slot (step, copy root, node correspondence and the pose it
 * last generated) and FNV-1a digests of each owned part's geometry and
 * appearance. Planning compares the proposed layout with the current slot
 * ownership on a detached copy of the document: surviving slots keep their
 * ids, appearance overrides and authored keys; pristine slots follow the new
 * bearing/radius; edited, keyed or link-referenced slots scheduled for
 * removal reject with the affected ids before anything is deleted.
 */

import {
  RADIAL_ASSEMBLY_RECIPE_VERSION,
  cloneProceduralRecipes,
  type PartRecord,
  type ProceduralRecipeRecord,
  type ProjectDocument,
  type Quaternion,
  type RadialAssemblyRecipeParams,
  type RadialAssemblyRecipeRecord,
  type RadialAssemblySlotNode,
  type RadialAssemblySlotRecord,
  type RadialAssemblySpokeParams,
  type TextureRecord,
  type Vec3,
} from '../document'
import {
  collectGroupSubtree,
  duplicateGroup,
  type GroupSubtree,
} from '../copyPart'
import { PaintAllocationError } from '../../paint/allocateUv'
import { deleteNode } from '../partEdits'
import { facePaintBounds } from '../../paint/fillFace'
import { createNodeWorldMatrix, createParentWorldMatrix } from '../../scene/sceneMath'
import { planFitPartBetween } from '../../scene/fitBetween'
import { annularMeshSignature, fnv1a64Hex } from './annularRecipe'
import { planRadialGroupPlacements } from '../../scripting/radialGroupArray'
import { cylinderSeamTheta } from './curvedArmorBinding'

export { RADIAL_ASSEMBLY_RECIPE_VERSION }
/** Kind discriminator stored on radial-assembly records. */
export const RADIAL_ASSEMBLY_RECIPE_KIND = 'radial-assembly'

/** Shared expansion limits passed by the DSL layer. */
export interface RadialAssemblyLimits {
  maxFacesPerCommand: number
  maxPartsPerBatch: number
  maxWorkPerBatch: number
}

/** Partial layout overrides accepted by the update planner. */
export interface RadialAssemblyUpdateInput {
  count?: number
  phaseDegrees?: number
  sweepDegrees?: number
  /** New ring radius measured from the pivot to the source group root. */
  radius?: number
}

export type RadialAssemblyPlanErrorCode =
  | 'unknown-recipe'
  | 'recipe-malformed'
  | 'recipe-stale'
  | 'recipe-conflict'
  | 'invalid-recipe-update'
  | 'recipe-rebuild-failed'
  | 'expansion-budget-exceeded'

export interface RadialAssemblyPlanError {
  ok: false
  code: RadialAssemblyPlanErrorCode
  field: string
  message: string
}

export interface RadialAssemblyAffected {
  groupIds: string[]
  partIds: string[]
  faceIds: string[]
}

export type RadialAssemblyPlanResult =
  | {
      ok: true
      document: ProjectDocument
      changed: boolean
      affected: RadialAssemblyAffected
    }
  | RadialAssemblyPlanError

function planError(
  code: RadialAssemblyPlanErrorCode,
  field: string,
  message: string,
): RadialAssemblyPlanError {
  return { ok: false, code, field, message }
}

function cloneVec3(value: Vec3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function cloneQuaternion(value: Quaternion): Quaternion {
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

function cloneSpokeParams(spoke: RadialAssemblySpokeParams): RadialAssemblySpokeParams {
  return {
    partId: spoke.partId,
    axis: cloneVec3(spoke.axis),
    ringOffset: cloneVec3(spoke.ringOffset),
    hubInset: spoke.hubInset,
    ringInset: spoke.ringInset,
  }
}

/** Deep-copy one persisted parameters record. */
export function cloneRadialAssemblyParams(
  params: RadialAssemblyRecipeParams,
): RadialAssemblyRecipeParams {
  const spoke = params.spoke
  return {
    axis: params.axis,
    pivot: cloneVec3(params.pivot),
    sweepDegrees: params.sweepDegrees,
    count: params.count,
    phaseDegrees: params.phaseDegrees,
    alignRotation: params.alignRotation,
    includeSource: params.includeSource,
    idPrefix: params.idPrefix,
    ...(spoke === undefined ? {} : { spoke: cloneSpokeParams(spoke) }),
  }
}

function isRadialRecipe(
  recipe: ProceduralRecipeRecord,
): recipe is RadialAssemblyRecipeRecord {
  return recipe.kind === RADIAL_ASSEMBLY_RECIPE_KIND
}

/** Find the persisted radial assembly owned by one source group. */
export function findRadialAssemblyRecipe(
  document: ProjectDocument,
  sourceGroupId: string,
): RadialAssemblyRecipeRecord | undefined {
  return (document.recipes ?? []).find(
    (recipe): recipe is RadialAssemblyRecipeRecord =>
      isRadialRecipe(recipe) && recipe.sourceGroupId === sourceGroupId,
  )
}

/**
 * Validate and normalize recipe parameters (defense in depth: documents are
 * validated on load, but planner callers may hand over a constructed value).
 */
function normalizeParams(
  params: RadialAssemblyRecipeParams,
): RadialAssemblyRecipeParams {
  if (
    params.axis !== 'x' &&
    params.axis !== 'y' &&
    params.axis !== 'z'
  ) {
    throw new Error('expected one of "x", "y", "z"')
  }
  const finite = (value: number): number => {
    if (!Number.isFinite(value)) {
      throw new Error('expected a finite number')
    }
    return value
  }
  const pivot = { ...params.pivot }
  finite(pivot.x)
  finite(pivot.y)
  finite(pivot.z)
  const sweepDegrees = finite(params.sweepDegrees)
  if (Math.abs(sweepDegrees) > 360) {
    throw new Error('expected a finite sweep in -360..360')
  }
  if (
    !Number.isSafeInteger(params.count) ||
    params.count < 1 ||
    params.count > 256
  ) {
    throw new Error('expected a safe integer count in 1-256')
  }
  const phaseDegrees = finite(params.phaseDegrees)
  if (
    typeof params.alignRotation !== 'boolean' ||
    typeof params.includeSource !== 'boolean'
  ) {
    throw new Error('expected boolean alignRotation/includeSource flags')
  }
  if (params.idPrefix.length === 0) {
    throw new Error('expected a non-empty idPrefix')
  }
  let spoke: RadialAssemblySpokeParams | undefined
  if (params.spoke !== undefined) {
    const source = params.spoke
    finite(source.axis.x)
    finite(source.axis.y)
    finite(source.axis.z)
    finite(source.ringOffset.x)
    finite(source.ringOffset.y)
    finite(source.ringOffset.z)
    if (
      !Number.isFinite(source.hubInset) ||
      source.hubInset < 0 ||
      !Number.isFinite(source.ringInset) ||
      source.ringInset < 0
    ) {
      throw new Error('expected finite non-negative spoke insets')
    }
    spoke = cloneSpokeParams(source)
  }
  return {
    axis: params.axis,
    pivot,
    sweepDegrees,
    count: params.count,
    phaseDegrees,
    alignRotation: params.alignRotation,
    includeSource: params.includeSource,
    idPrefix: params.idPrefix,
    ...(spoke === undefined ? {} : { spoke }),
  }
}

function sourceSubtreeOf(
  document: ProjectDocument,
  sourceGroupId: string,
): GroupSubtree {
  return collectGroupSubtree(document, sourceGroupId)
}

function nodeIdsOfSubtree(subtree: GroupSubtree): string[] {
  return [...subtree.groups, ...subtree.parts].map((node) => node.id)
}

/** Deterministic owned id for one source node inside one step. */
export function radialSlotNodeId(
  params: RadialAssemblyRecipeParams,
  step: number,
  sourceId: string,
): string {
  return step === 0 && params.includeSource
    ? sourceId
    : `${params.idPrefix}-${step}-${sourceId}`
}

/** Deterministic copy-root id for one step. */
export function radialSlotRootId(
  params: RadialAssemblyRecipeParams,
  step: number,
  sourceGroupId: string,
): string {
  return step === 0 && params.includeSource
    ? sourceGroupId
    : `${params.idPrefix}-${step}-${sourceGroupId}`
}

/** Digest of one part's resolved face appearance (paint atoms included). */
export function radialPartAppearanceDigest(
  part: PartRecord,
  textures: readonly TextureRecord[],
): string {
  const texturesById = new Map(textures.map((texture) => [texture.id, texture] as const))
  return fnv1a64Hex(
    JSON.stringify(
      part.mesh.faces.map((face) => {
        const pixels: number[] = []
        if (face.textureId !== null && face.slot !== null) {
          const texture = texturesById.get(face.textureId)
          if (texture !== undefined) {
            const bounds = facePaintBounds(texture, face)
            if (bounds !== null) {
              for (let row = 0; row < bounds.height; row += 1) {
                const offset = ((bounds.y + row) * texture.width + bounds.x) * 4
                pixels.push(
                  ...texture.pixels.slice(offset, offset + bounds.width * 4),
                )
              }
            }
          }
        }
        return [
          face.id,
          face.textureId,
          face.slot,
          face.uvs,
          face.materialId ?? null,
          face.baseColor,
          pixels,
        ]
      }),
    ),
  )
}

function slotNodeRecords(
  document: ProjectDocument,
  slot: {
    step: number
    sourceIds: readonly string[]
    sourceToOwned: ReadonlyMap<string, string>
  },
): RadialAssemblySlotNode[] {
  const nodes: RadialAssemblySlotNode[] = []
  for (const sourceId of slot.sourceIds) {
    const nodeId = slot.sourceToOwned.get(sourceId)
    if (nodeId === undefined) {
      throw new Error(`slot ${slot.step} has no owned node for source "${sourceId}"`)
    }
    const part = document.parts.find((candidate) => candidate.id === nodeId)
    const group = document.groups.find((candidate) => candidate.id === nodeId)
    const node = part ?? group
    if (node === undefined) {
      throw new Error(`slot ${slot.step} is missing owned node "${nodeId}"`)
    }
    nodes.push({
      sourceId,
      nodeId,
      position: cloneVec3(node.position),
      rotation: cloneQuaternion(node.rotation),
      scale: cloneVec3(node.scale),
      ...(part === undefined
        ? {}
        : {
            mesh: annularMeshSignature(part.mesh),
            appearance: radialPartAppearanceDigest(part, document.textures),
          }),
    })
  }
  return nodes
}

/** FNV digest of the persisted layout (parameters plus slot poses). */
export function radialAssemblySignature(
  params: RadialAssemblyRecipeParams,
  slots: readonly RadialAssemblySlotRecord[],
): string {
  return fnv1a64Hex(
    JSON.stringify({
      params: cloneRadialAssemblyParams(params),
      slots: [...slots]
        .sort((left, right) => left.step - right.step)
        .map((slot) => [
          slot.step,
          slot.copyRootId,
          slot.nodes.map((node) => [
            node.sourceId,
            node.nodeId,
            node.position.x,
            node.position.y,
            node.position.z,
            node.rotation.x,
            node.rotation.y,
            node.rotation.z,
            node.rotation.w,
            node.scale.x,
            node.scale.y,
            node.scale.z,
            node.mesh ?? null,
            node.appearance ?? null,
          ]),
        ]),
    }),
  )
}

/** Build the owned slot records for the given parameters and source tree. */
function buildSlotRecords(
  document: ProjectDocument,
  sourceGroupId: string,
  params: RadialAssemblyRecipeParams,
): { slots: RadialAssemblySlotRecord[] } {
  const source = sourceSubtreeOf(document, sourceGroupId)
  const sourceIds = nodeIdsOfSubtree(source)
  const slots: RadialAssemblySlotRecord[] = []
  for (const step of layoutSteps(params)) {
    const copyRootId = radialSlotRootId(params, step, sourceGroupId)
    const sourceToOwned = new Map<string, string>()
    for (const sourceId of sourceIds) {
      sourceToOwned.set(sourceId, radialSlotNodeId(params, step, sourceId))
    }
    slots.push({
      step,
      copyRootId,
      nodes: slotNodeRecords(document, {
        step,
        sourceIds,
        sourceToOwned,
      }),
    })
  }
  return { slots }
}

/**
 * Build the persisted record for a freshly stamped assembly. Throws when the
 * document no longer matches the deterministic slot ids.
 */
export function createRadialAssemblyRecipeRecord(
  document: ProjectDocument,
  sourceGroupId: string,
  rawParams: RadialAssemblyRecipeParams,
): RadialAssemblyRecipeRecord {
  const params = normalizeParams(rawParams)
  const { slots } = buildSlotRecords(document, sourceGroupId, params)
  return {
    kind: RADIAL_ASSEMBLY_RECIPE_KIND,
    version: RADIAL_ASSEMBLY_RECIPE_VERSION,
    sourceGroupId,
    params,
    ownership: { slots },
    signature: radialAssemblySignature(params, slots),
  }
}

function layoutSteps(params: RadialAssemblyRecipeParams): number[] {
  const steps: number[] = []
  if (params.includeSource) {
    steps.push(0)
  }
  const last = params.includeSource ? params.count - 1 : params.count
  for (let step = 1; step <= last; step += 1) {
    steps.push(step)
  }
  return steps
}

/** Unit direction from `from` to `to`, or null when the points coincide. */
function directionBetween(from: Vec3, to: Vec3): Vec3 | null {
  const x = to.x - from.x
  const y = to.y - from.y
  const z = to.z - from.z
  const length = Math.hypot(x, y, z)
  if (!(length > 1e-12) || !Number.isFinite(length)) {
    return null
  }
  return { x: x / length, y: y / length, z: z / length }
}

function worldPointOf(
  parentWorld: ReturnType<typeof createParentWorldMatrix>,
  point: Vec3,
): Vec3 {
  const vector = {
    x: point.x,
    y: point.y,
    z: point.z,
  }
  const elements = parentWorld.elements
  return {
    x: elements[0] * vector.x + elements[4] * vector.y + elements[8] * vector.z + elements[12],
    y: elements[1] * vector.x + elements[5] * vector.y + elements[9] * vector.z + elements[13],
    z: elements[2] * vector.x + elements[6] * vector.y + elements[10] * vector.z + elements[14],
  }
}

/**
 * Fit every slot's attached spoke between the assembly hub (the pivot) and
 * the slot's district-local ring anchor. Returns a new document with only
 * spoke poses (and their parents) changed, or a rebuild error.
 */
export function resolveRadialAssemblySpokes(
  document: ProjectDocument,
  sourceGroupId: string,
  rawParams: RadialAssemblyRecipeParams,
): { ok: true; document: ProjectDocument; affected: RadialAssemblyAffected } | RadialAssemblyPlanError {
  let params: RadialAssemblyRecipeParams
  try {
    params = normalizeParams(rawParams)
  } catch (error) {
    return planError(
      'recipe-malformed',
      'params',
      error instanceof Error ? error.message : 'invalid radial assembly params',
    )
  }
  const spoke = params.spoke
  if (spoke === undefined) {
    return {
      ok: true,
      document,
      affected: { groupIds: [], partIds: [], faceIds: [] },
    }
  }
  const source = sourceSubtreeOf(document, sourceGroupId)
  if (!source.parts.some((part) => part.id === spoke.partId)) {
    return planError(
      'recipe-stale',
      'params.spoke.partId',
      `spoke part "${spoke.partId}" is not in source group "${sourceGroupId}"`,
    )
  }

  let current = document
  const affected: RadialAssemblyAffected = {
    groupIds: [],
    partIds: [],
    faceIds: [],
  }
  for (const step of layoutSteps(params)) {
    const copyRootId = radialSlotRootId(params, step, sourceGroupId)
    const copyRoot = current.groups.find((group) => group.id === copyRootId)
    if (copyRoot === undefined) {
      return planError(
        'recipe-stale',
        'ownership',
        `slot ${step} copy root "${copyRootId}" is missing`,
      )
    }
    const spokePartId = radialSlotNodeId(params, step, spoke.partId)
    const spokePart = current.parts.find((part) => part.id === spokePartId)
    if (spokePart === undefined) {
      return planError(
        'recipe-stale',
        'ownership',
        `slot ${step} spoke part "${spokePartId}" is missing`,
      )
    }
    const sourceGroup = current.groups.find((group) => group.id === sourceGroupId)
    if (sourceGroup === undefined) {
      return planError('recipe-stale', 'sourceGroupId', `unknown group "${sourceGroupId}"`)
    }
    const frameWorld = createParentWorldMatrix(sourceGroup, current)
    const hub = worldPointOf(frameWorld, params.pivot)
    const copyRootWorld = createNodeWorldMatrix(copyRoot, current)
    const ring = worldPointOf(copyRootWorld, spoke.ringOffset)
    const direction = directionBetween(hub, ring)
    if (direction === null) {
      return planError(
        'recipe-rebuild-failed',
        'params.spoke',
        `slot ${step} hub and ring endpoints coincide`,
      )
    }
    const span = Math.hypot(ring.x - hub.x, ring.y - hub.y, ring.z - hub.z)
    if (!(spoke.hubInset + spoke.ringInset < span)) {
      return planError(
        'recipe-rebuild-failed',
        'params.spoke',
        `slot ${step} spoke insets consume its whole ${span} span`,
      )
    }
    const from = {
      x: hub.x + direction.x * spoke.hubInset,
      y: hub.y + direction.y * spoke.hubInset,
      z: hub.z + direction.z * spoke.hubInset,
    }
    const to = {
      x: ring.x - direction.x * spoke.ringInset,
      y: ring.y - direction.y * spoke.ringInset,
      z: ring.z - direction.z * spoke.ringInset,
    }
    const fit = planFitPartBetween(current, spokePart, spoke.axis, from, to)
    if (!fit.ok) {
      return planError(
        'recipe-rebuild-failed',
        'params.spoke',
        `slot ${step} spoke fit failed: ${fit.message}`,
      )
    }
    if (!fit.changed) {
      continue
    }
    current = {
      ...current,
      parts: current.parts.map((part) =>
        part.id === spokePartId
          ? {
              ...part,
              position: fit.position,
              rotation: fit.rotation,
              scale: fit.scale,
            }
          : part,
      ),
    }
    if (!affected.partIds.includes(spokePartId)) {
      affected.partIds.push(spokePartId)
      const nextPart = current.parts.find((part) => part.id === spokePartId)
      if (nextPart !== undefined) {
        for (const face of nextPart.mesh.faces) {
          affected.faceIds.push(face.id)
        }
      }
    }
  }
  return { ok: true, document: current, affected }
}

/** True when the node has at least one authored key in the working document. */
function nodeHasKeys(document: ProjectDocument, nodeId: string): boolean {
  return document.clips.some((clip) =>
    clip.tracks.some((track) => track.nodeId === nodeId && track.keys.length > 0),
  )
}

function subtreeOwnedIds(slot: RadialAssemblySlotRecord): string[] {
  return slot.nodes.map((node) => node.nodeId)
}

/**
 * Plan a layout update on a detached document.
 *
 * Additions duplicate the source subtree with fresh ids, removals delete
 * pristine slots only, surviving ids/appearance/keys stay untouched and every
 * failure returns before a document is published.
 */
export function planRadialAssemblyUpdate(
  document: ProjectDocument,
  sourceGroupId: string,
  rawOverrides: RadialAssemblyUpdateInput,
  limits: RadialAssemblyLimits,
): RadialAssemblyPlanResult {
  const recipe = findRadialAssemblyRecipe(document, sourceGroupId)
  if (recipe === undefined) {
    return planError(
      'unknown-recipe',
      'sourceGroupId',
      `group "${sourceGroupId}" has no persisted radial assembly recipe`,
    )
  }
  if (recipe.version !== RADIAL_ASSEMBLY_RECIPE_VERSION) {
    return planError(
      'recipe-malformed',
      'sourceGroupId',
      `group "${sourceGroupId}" has an unsupported radial recipe version`,
    )
  }
  const source = document.groups.find((group) => group.id === sourceGroupId)
  if (source === undefined) {
    return planError('recipe-stale', 'sourceGroupId', `unknown group "${sourceGroupId}"`)
  }
  let currentParams: RadialAssemblyRecipeParams
  try {
    currentParams = normalizeParams(recipe.params)
  } catch (error) {
    return planError(
      'recipe-malformed',
      'params',
      error instanceof Error ? error.message : 'invalid stored radial recipe',
    )
  }

  // Merge overrides with the stored layout and validate the result.
  const overrides = rawOverrides
  if (overrides.radius !== undefined) {
    if (!Number.isFinite(overrides.radius) || overrides.radius <= 0) {
      return planError(
        'invalid-recipe-update',
        'radius',
        'expected a finite radius greater than 0',
      )
    }
  }
  if (overrides.phaseDegrees !== undefined && !Number.isFinite(overrides.phaseDegrees)) {
    return planError('invalid-recipe-update', 'phaseDegrees', 'expected a finite phaseDegrees')
  }
  if (
    overrides.sweepDegrees !== undefined &&
    (!Number.isFinite(overrides.sweepDegrees) || Math.abs(overrides.sweepDegrees) > 360)
  ) {
    return planError(
      'invalid-recipe-update',
      'sweepDegrees',
      'expected a finite sweep in -360..360',
    )
  }
  if (
    overrides.count !== undefined &&
    (!Number.isSafeInteger(overrides.count) ||
      overrides.count < 1 ||
      overrides.count > 256)
  ) {
    return planError(
      'invalid-recipe-update',
      'count',
      'expected a safe integer count in 1-256',
    )
  }
  const nextParams: RadialAssemblyRecipeParams = {
    ...currentParams,
    ...(overrides.count === undefined ? {} : { count: overrides.count }),
    ...(overrides.phaseDegrees === undefined
      ? {}
      : { phaseDegrees: overrides.phaseDegrees }),
    ...(overrides.sweepDegrees === undefined
      ? {}
      : { sweepDegrees: overrides.sweepDegrees }),
  }

  // Source subtree stability: the recorded correspondence must still cover
  // exactly the current source nodes.
  const currentSource = sourceSubtreeOf(document, sourceGroupId)
  const currentSourceIds = nodeIdsOfSubtree(currentSource)
  const recordedSourceIds = recipe.ownership.slots[0]?.nodes.map((node) => node.sourceId) ?? []
  if (
    recordedSourceIds.length !== currentSourceIds.length ||
    recordedSourceIds.some((id, index) => id !== currentSourceIds[index])
  ) {
    return planError(
      'recipe-stale',
      'sourceGroupId',
      `source group "${sourceGroupId}" changed after the recipe was generated; bake or rebuild the assembly`,
    )
  }

  // Slot ownership integrity and drift.
  const nodeIdsInDocument = new Set<string>([
    ...document.groups.map((group) => group.id),
    ...document.parts.map((part) => part.id),
  ])
  const ownedIds = new Set<string>()
  const driftedSlots = new Map<number, string[]>()
  for (const slot of recipe.ownership.slots) {
    const slotNodeIds = subtreeOwnedIds(slot)
    for (const nodeId of slotNodeIds) {
      if (ownedIds.has(nodeId)) {
        return planError(
          'recipe-conflict',
          'ownership',
          `ambiguous ownership: node "${nodeId}" is claimed by more than one slot`,
        )
      }
      ownedIds.add(nodeId)
      if (!nodeIdsInDocument.has(nodeId)) {
        return planError(
          'recipe-stale',
          'ownership',
          `recipe owns missing node "${nodeId}"; bake or rebuild the assembly`,
        )
      }
    }
    const actualRoot = document.groups.find((group) => group.id === slot.copyRootId)
    if (actualRoot === undefined) {
      return planError(
        'recipe-stale',
        'ownership',
        `slot ${slot.step} copy root "${slot.copyRootId}" is missing`,
      )
    }
    const actualSubtreeIds = nodeIdsOfSubtree(collectGroupSubtree(document, slot.copyRootId))
    if (
      actualSubtreeIds.length !== slotNodeIds.length ||
      actualSubtreeIds.some((id) => !slotNodeIds.includes(id))
    ) {
      return planError(
        'recipe-conflict',
      'ownership',
        `ambiguous ownership: slot ${slot.step} subtree no longer matches the recipe; bake or rebuild the assembly`,
      )
    }
    const drifted: string[] = []
    for (const node of slot.nodes) {
      const part = document.parts.find((candidate) => candidate.id === node.nodeId)
      const group = document.groups.find((candidate) => candidate.id === node.nodeId)
      const nodeRecord = part ?? group
      if (nodeRecord === undefined) {
        continue
      }
      if (
        !vec3Equal(nodeRecord.position, node.position) ||
        !quaternionEqual(nodeRecord.rotation, node.rotation) ||
        !vec3Equal(nodeRecord.scale, node.scale)
      ) {
        drifted.push(node.nodeId)
      }
    }
    if (drifted.length > 0) {
      driftedSlots.set(slot.step, drifted)
    }
  }

  // Compute the target layout poses.
  let sourcePosition = cloneVec3(source.position)
  if (overrides.radius !== undefined) {
    const direction = directionBetween(currentParams.pivot, source.position)
    if (direction === null) {
      return planError(
        'invalid-recipe-update',
        'radius',
        'radius change requires the source group to sit off the pivot',
      )
    }
    sourcePosition = {
      x: currentParams.pivot.x + direction.x * overrides.radius,
      y: currentParams.pivot.y + direction.y * overrides.radius,
      z: currentParams.pivot.z + direction.z * overrides.radius,
    }
  }
  const placements = planRadialGroupPlacements({
    position: sourcePosition,
    rotation: source.rotation,
    axis: nextParams.axis,
    pivot: nextParams.pivot,
    sweepDegrees: nextParams.sweepDegrees,
    count: nextParams.count,
    phaseDegrees: nextParams.phaseDegrees,
    alignRotation: nextParams.alignRotation,
    includeSource: nextParams.includeSource,
    idPrefix: nextParams.idPrefix,
  })
  const targetPoses = new Map<number, { position: Vec3; rotation: Quaternion }>()
  if (nextParams.includeSource) {
    targetPoses.set(0, {
      position: sourcePosition,
      rotation: cloneQuaternion(source.rotation),
    })
  }
  for (const placement of placements) {
    targetPoses.set(placement.step, {
      position: placement.position,
      rotation: placement.rotation,
    })
  }
  const targetSteps = [...targetPoses.keys()].sort((left, right) => left - right)
  const existingByStep = new Map(recipe.ownership.slots.map((slot) => [slot.step, slot] as const))

  // Reject edited survivors whose pose would be overwritten, before any work.
  for (const step of targetSteps) {
    const existing = existingByStep.get(step)
    if (existing === undefined) {
      continue
    }
    const drifted = driftedSlots.get(step)
    if (drifted === undefined) {
      continue
    }
    const target = targetPoses.get(step)!
    const rootNode = existing.nodes.find((node) => node.nodeId === existing.copyRootId)
    const isSourceSlot = step === 0
    const rootPoseChanged =
      rootNode === undefined ||
      !vec3Equal(rootNode.position, target.position) ||
      !quaternionEqual(rootNode.rotation, target.rotation)
    if (!rootPoseChanged) {
      continue
    }
    if (isSourceSlot && overrides.radius !== undefined) {
      // The radius override deliberately re-places the source root.
      continue
    }
    return planError(
      'recipe-conflict',
      'ownership',
      `slot ${step} was edited after the recipe was generated (${drifted.join(', ')}); restore it or bake the assembly before regenerating`,
    )
  }

  // Protected removals: keys, edits, content drift and links.
  const removedSlots = recipe.ownership.slots.filter(
    (slot) => !targetPoses.has(slot.step),
  )
  const removedIds = new Set<string>()
  for (const slot of removedSlots) {
    for (const nodeId of subtreeOwnedIds(slot)) {
      removedIds.add(nodeId)
    }
  }
  for (const slot of removedSlots) {
    const drifted = driftedSlots.get(slot.step)
    if (drifted !== undefined) {
      return planError(
        'recipe-conflict',
        'ownership',
        `removing slot ${slot.step} would discard edits (${drifted.join(', ')}); restore or bake it before shrinking the assembly`,
      )
    }
    const keyed = subtreeOwnedIds(slot).filter((nodeId) =>
      nodeHasKeys(document, nodeId),
    )
    if (keyed.length > 0) {
      return planError(
        'recipe-conflict',
        'ownership',
        `removing slot ${slot.step} would drop authored keys (${keyed.join(', ')}); delete the keys or bake the assembly first`,
      )
    }
    const changedContent: string[] = []
    for (const node of slot.nodes) {
      const part = document.parts.find((candidate) => candidate.id === node.nodeId)
      if (part === undefined) {
        continue
      }
      if (
        node.mesh !== undefined &&
        node.mesh !== annularMeshSignature(part.mesh)
      ) {
        changedContent.push(part.id)
      } else if (
        node.appearance !== undefined &&
        node.appearance !== radialPartAppearanceDigest(part, document.textures)
      ) {
        changedContent.push(part.id)
      }
    }
    if (changedContent.length > 0) {
      return planError(
        'recipe-conflict',
        'ownership',
        `removing slot ${slot.step} would discard edited geometry or paint (${changedContent.join(', ')}); bake it first`,
      )
    }
  }
  const staleLinks = (document.instanceLinks ?? []).filter((link) => {
    if (removedIds.has(link.copyRootId)) {
      return true
    }
    if (removedIds.has(link.sourceGroupId)) {
      return true
    }
    return (
      Object.values(link.nodeIds).some((id) => removedIds.has(id)) ||
      Object.values(link.faceIds).some((id) => removedIds.has(id))
    )
  })
  if (staleLinks.length > 0) {
    const ids = staleLinks.map((link) => `${link.sourceGroupId} -> ${link.copyRootId}`)
    return planError(
      'recipe-conflict',
      'ownership',
      `removing slots would leave stale instance links (${ids.join(', ')}); delete or bake those links first`,
    )
  }

  // Aggregate additions against the shared expansion budgets.
  const newSteps = targetSteps.filter((step) => !existingByStep.has(step))
  if (newSteps.length > 0) {
    const facesPerCopy = currentSource.parts.reduce(
      (sum, part) => sum + part.mesh.faces.length,
      0,
    )
    const verticesPerCopy = currentSource.parts.reduce(
      (sum, part) => sum + part.mesh.vertices.length,
      0,
    )
    const partsPerCopy = currentSource.parts.length
    const addedParts = partsPerCopy * newSteps.length
    const addedFaces = facesPerCopy * newSteps.length
    const addedVertices = verticesPerCopy * newSteps.length
    const addedWork = addedParts + addedFaces + addedVertices
    const budgetFail = (message: string): RadialAssemblyPlanError =>
      planError('expansion-budget-exceeded', 'count', message)
    if (addedFaces > limits.maxFacesPerCommand) {
      return budgetFail(
        `regeneration would add ${addedFaces} faces, exceeding the per-command cap of ${limits.maxFacesPerCommand}`,
      )
    }
    if (addedParts > limits.maxPartsPerBatch) {
      return budgetFail(
        `regeneration would add ${addedParts} parts, exceeding the cap of ${limits.maxPartsPerBatch}`,
      )
    }
    if (addedWork > limits.maxWorkPerBatch) {
      return budgetFail(
        `regeneration would add ${addedWork} work units (parts+faces+vertices), exceeding the cap of ${limits.maxWorkPerBatch}`,
      )
    }
  }

  const affected: RadialAssemblyAffected = {
    groupIds: [],
    partIds: [],
    faceIds: [],
  }
  const recordAffectedNode = (nodeId: string): void => {
    if (document.groups.some((group) => group.id === nodeId)) {
      if (!affected.groupIds.includes(nodeId)) affected.groupIds.push(nodeId)
    } else if (!affected.partIds.includes(nodeId)) {
      affected.partIds.push(nodeId)
    }
  }

  let current = document
  let actionPerformed = false

  // Radius/root moves first, so new copies inherit the moved source.
  if (overrides.radius !== undefined && !vec3Equal(sourcePosition, source.position)) {
    current = {
      ...current,
      groups: current.groups.map((group) =>
        group.id === sourceGroupId
          ? { ...group, position: cloneVec3(sourcePosition) }
          : group,
      ),
    }
    recordAffectedNode(sourceGroupId)
    actionPerformed = true
  }

  // Additions.
  for (const step of newSteps) {
    const target = targetPoses.get(step)!
    const idBySourceId = new Map<string, string>()
    const nameBySourceId = new Map<string, string>()
    for (const sourceNode of [...currentSource.groups, ...currentSource.parts]) {
      idBySourceId.set(sourceNode.id, radialSlotNodeId(nextParams, step, sourceNode.id))
      nameBySourceId.set(
        sourceNode.id,
        sourceNode.id === sourceGroupId
          ? `${sourceNode.name} ${step}`
          : `${sourceNode.name} copy`,
      )
    }
    let duplicated: ReturnType<typeof duplicateGroup>
    try {
      duplicated = duplicateGroup(current, sourceGroupId, {
        idBySourceId,
        nameBySourceId,
      })
    } catch (error) {
      if (error instanceof PaintAllocationError) {
        return planError(
          'recipe-rebuild-failed',
          'count',
          `could not allocate paint for the added slot ${step}`,
        )
      }
      return planError(
        'recipe-rebuild-failed',
        'count',
        error instanceof Error ? error.message : `failed to copy slot ${step}`,
      )
    }
    const copiedRootId = duplicated.groupIdBySourceId.get(sourceGroupId)!
    current = {
      ...duplicated.document,
      groups: duplicated.document.groups.map((group) =>
        group.id === copiedRootId
          ? {
              ...group,
              position: cloneVec3(target.position),
              rotation: cloneQuaternion(target.rotation),
            }
          : group,
      ),
    }
    for (const nodeId of duplicated.groupIdBySourceId.values()) {
      if (!affected.groupIds.includes(nodeId)) affected.groupIds.push(nodeId)
    }
    for (const nodeId of duplicated.partIdBySourceId.values()) {
      if (!affected.partIds.includes(nodeId)) affected.partIds.push(nodeId)
    }
    for (const faceId of duplicated.faceIdBySourceId.values()) {
      affected.faceIds.push(faceId)
    }
    actionPerformed = true
  }

  // Survivor root poses (pristine slots only; edited survivors keep theirs).
  for (const step of targetSteps) {
    const existing = existingByStep.get(step)
    if (existing === undefined || step === 0) {
      continue
    }
    if (driftedSlots.has(step)) {
      continue
    }
    const target = targetPoses.get(step)!
    const root = current.groups.find((group) => group.id === existing.copyRootId)
    if (root === undefined) {
      return planError(
        'recipe-stale',
        'ownership',
        `slot ${step} copy root "${existing.copyRootId}" is missing`,
      )
    }
    if (
      vec3Equal(root.position, target.position) &&
      quaternionEqual(root.rotation, target.rotation)
    ) {
      continue
    }
    current = {
      ...current,
      groups: current.groups.map((group) =>
        group.id === existing.copyRootId
          ? {
              ...group,
              position: cloneVec3(target.position),
              rotation: cloneQuaternion(target.rotation),
            }
          : group,
      ),
    }
    recordAffectedNode(existing.copyRootId)
    actionPerformed = true
  }

  // Removals last, pruning clips/textures through the shared delete path.
  const removedRoots = removedSlots
    .map((slot) => slot.copyRootId)
    .filter((rootId) => rootId !== sourceGroupId)
  for (const rootId of removedRoots) {
    if (!current.groups.some((group) => group.id === rootId)) {
      continue
    }
    const removedSubtree = collectGroupSubtree(current, rootId)
    current = deleteNode(current, rootId)
    for (const nodeId of nodeIdsOfSubtree(removedSubtree)) {
      recordAffectedNode(nodeId)
    }
    actionPerformed = true
  }

  if (!actionPerformed) {
    return {
      ok: true,
      document,
      changed: false,
      affected,
    }
  }

  // Refit every surviving spoke against the new bearings and radius.
  const spokeResult = resolveRadialAssemblySpokes(current, sourceGroupId, nextParams)
  if (!spokeResult.ok) {
    return spokeResult
  }
  current = spokeResult.document
  for (const partId of spokeResult.affected.partIds) {
    if (!affected.partIds.includes(partId)) affected.partIds.push(partId)
  }
  for (const faceId of spokeResult.affected.faceIds) {
    if (!affected.faceIds.includes(faceId)) affected.faceIds.push(faceId)
  }

  // Rebuild ownership from the resolved document.
  let slots: RadialAssemblySlotRecord[]
  try {
    slots = buildSlotRecords(current, sourceGroupId, nextParams).slots
  } catch (error) {
    return planError(
      'recipe-rebuild-failed',
      'ownership',
      error instanceof Error ? error.message : 'failed to record the regenerated layout',
    )
  }
  // Keep only slots the document actually resolved; a stale extra is a bug.
  if (slots.length !== targetSteps.length) {
    return planError(
      'recipe-rebuild-failed',
      'ownership',
      'resolved slot count does not match the requested layout',
    )
  }
  const nextRecipe: RadialAssemblyRecipeRecord = {
    kind: RADIAL_ASSEMBLY_RECIPE_KIND,
    version: RADIAL_ASSEMBLY_RECIPE_VERSION,
    sourceGroupId,
    params: nextParams,
    ownership: { slots },
    signature: radialAssemblySignature(nextParams, slots),
  }
  current = {
    ...current,
    recipes: [
      ...(current.recipes ?? []).filter(
        (candidate) =>
          !(isRadialRecipe(candidate) && candidate.sourceGroupId === sourceGroupId),
      ),
      nextRecipe,
    ],
  }
  return {
    ok: true,
    document: current,
    changed: true,
    affected,
  }
}

/**
 * Bake one radial assembly: drop the record while keeping every resolved
 * group, part, pose, key and paint exactly in place.
 */
export function planRadialAssemblyBake(
  document: ProjectDocument,
  sourceGroupId: string,
): RadialAssemblyPlanResult {
  const recipe = findRadialAssemblyRecipe(document, sourceGroupId)
  if (recipe === undefined) {
    return planError(
      'unknown-recipe',
      'sourceGroupId',
      `group "${sourceGroupId}" has no persisted radial assembly recipe`,
    )
  }
  return {
    ok: true,
    changed: true,
    document: {
      ...document,
      recipes: cloneProceduralRecipes(
        (document.recipes ?? []).filter(
          (candidate) =>
            !(isRadialRecipe(candidate) && candidate.sourceGroupId === sourceGroupId),
        ),
      ),
    },
    affected: { groupIds: [], partIds: [], faceIds: [] },
  }
}

/* ------------------------------------------------------------------ */
/* G6: pure radial fitting ring (bolt circles / seam fittings).        */
/* ------------------------------------------------------------------ */

/** Most slots one G6 radial fitting ring may plan. */
export const MAX_RADIAL_FITTING_SLOTS = 256

/** Unwrapped angular exclusion window (radians); clearance widens both sides. */
export interface RadialFittingThetaWindow {
  startTheta: number
  endTheta: number
  clearanceTheta?: number
}

export interface RadialFittingRingInput {
  /** Stable id base; slot ids are `${idPrefix}-step-${step}`. */
  idPrefix: string
  /** Total ring slots (including excluded), 1..MAX_RADIAL_FITTING_SLOTS. */
  count: number
  /** Leading-edge angle of slot 0 (unwrapped radians). */
  startTheta: number
  /** Angular width of one fitting (radians, > 0) — seam pitch component. */
  panelAngularWidthRadians: number
  /** Arc-length gap between fittings at `radius` (>= 0). */
  gapArc: number
  /** Effective radius the gap is measured at (> 0). */
  radius: number
  /** Whole-step angular phase added to every slot (degrees, default 0). */
  phaseDegrees?: number
  /** Angular exclusion windows (e.g. hatch sectors); slots inside are marked excluded. */
  excludedThetaWindows?: readonly RadialFittingThetaWindow[]
}

export interface RadialFittingSlot {
  step: number
  /** Stable child id `${idPrefix}-step-${step}`; excluded slots keep their step id reserved. */
  childId: string
  /** Unwrapped centre angle (radians), G4 seam convention. */
  theta: number
  excluded: boolean
}

export interface RadialFittingRingPlan {
  slots: RadialFittingSlot[]
  /** Steps that generate a fitting (not excluded), in ascending order. */
  activeSteps: number[]
}

/**
 * True when `theta` falls inside the unwrapped window widened by its
 * clearance. Comparison is modulo 2π against the window start, so a
 * window straddling ±π (or thetas past ±π) resolves continuously.
 */
export function thetaInRadialWindow(theta: number, window: RadialFittingThetaWindow): boolean {
  const twoPi = Math.PI * 2
  const clearance = window.clearanceTheta ?? 0
  const start = window.startTheta - clearance
  const width = window.endTheta - window.startTheta + clearance * 2
  if (!(width >= 0) || !Number.isFinite(width)) return false
  if (width >= twoPi) return true
  const relative = ((theta - start) % twoPi + twoPi) % twoPi
  return relative <= width
}

/**
 * Plan one deterministic radial fitting ring (G6): slot thetas come from
 * the G4 seam layout (`cylinderSeamTheta`, pitch = panel width +
 * gapArc/radius, unwrapped past ±π), ids are step-stable, and angular
 * exclusion windows mark hatch-clearance slots without renumbering the
 * survivors. Same inputs always reproduce the same plan. Throws plain
 * `Error` with an actionable message on malformed input (module style).
 */
export function planRadialFittingRing(input: RadialFittingRingInput): RadialFittingRingPlan {
  if (typeof input.idPrefix !== 'string' || input.idPrefix.length === 0) {
    throw new Error('radial fitting ring idPrefix must be a non-empty string')
  }
  if (
    !Number.isSafeInteger(input.count) ||
    input.count < 1 ||
    input.count > MAX_RADIAL_FITTING_SLOTS
  ) {
    throw new Error(`radial fitting ring count must be a safe integer in 1..${MAX_RADIAL_FITTING_SLOTS}`)
  }
  if (!Number.isFinite(input.startTheta)) {
    throw new Error('radial fitting ring startTheta must be finite')
  }
  if (!Number.isFinite(input.panelAngularWidthRadians) || !(input.panelAngularWidthRadians > 0)) {
    throw new Error('radial fitting ring panelAngularWidthRadians must be finite and > 0')
  }
  if (!Number.isFinite(input.gapArc) || input.gapArc < 0) {
    throw new Error('radial fitting ring gapArc must be finite and >= 0')
  }
  if (!Number.isFinite(input.radius) || !(input.radius > 0)) {
    throw new Error('radial fitting ring radius must be finite and > 0')
  }
  const phaseDegrees = input.phaseDegrees ?? 0
  if (!Number.isFinite(phaseDegrees)) {
    throw new Error('radial fitting ring phaseDegrees must be finite')
  }
  const windows = input.excludedThetaWindows ?? []
  for (const window of windows) {
    if (!Number.isFinite(window.startTheta) || !Number.isFinite(window.endTheta)) {
      throw new Error('radial fitting exclusion window bounds must be finite')
    }
    if (window.endTheta < window.startTheta) {
      throw new Error('radial fitting exclusion window endTheta must be >= startTheta (inverted window)')
    }
    if (
      window.clearanceTheta !== undefined &&
      (!Number.isFinite(window.clearanceTheta) || window.clearanceTheta < 0)
    ) {
      throw new Error('radial fitting exclusion window clearanceTheta must be finite and >= 0')
    }
  }
  const startTheta = input.startTheta + (phaseDegrees * Math.PI) / 180
  const slots: RadialFittingSlot[] = []
  const activeSteps: number[] = []
  for (let step = 0; step < input.count; step += 1) {
    const theta = cylinderSeamTheta({
      seamIndex: step,
      seamCount: input.count,
      startTheta,
      panelAngularWidthRadians: input.panelAngularWidthRadians,
      gapArc: input.gapArc,
      radius: input.radius,
    })
    const excluded = windows.some((window) => thetaInRadialWindow(theta, window))
    slots.push({ step, childId: `${input.idPrefix}-step-${step}`, theta, excluded })
    if (!excluded) activeSteps.push(step)
  }
  return { slots, activeSteps }
}


