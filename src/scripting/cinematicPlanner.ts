/**
 * A3 cinematic operation planner (lowpoly-modler-5pss.4.3).
 *
 * Shared operation registry + deterministic planner + pinned execution
 * contract for bounded cinematic operations. A `plan-cinematic` request
 * carries project generation, revision, sequence id, operation
 * name/version, affected range, explicit targets and typed parameters;
 * defaults are resolved once into a canonical request. The planner emits
 * a bounded diff (beats, dependencies, track inserts/removals,
 * shared consumers, limits, conflicts, out-of-scope proposals) and a
 * short-lived plan handle bound to the canonical inputs, requesting
 * role, target set and revision. No parallel/persisted scene is stored:
 * the plan record holds only the canonical request, the expanded native
 * commands it produced and the diff.
 *
 * Execution (in `liveEditorApi.ts`, the only writer) re-runs this
 * planner against current state under the session's exclusive editing
 * guard, validates every expanded command/target/permission including
 * nested shapes, denies raw edit batches / unrelated globals / file and
 * export operations by construction (callers supply a handle, never
 * commands), preflights the complete pinned native transaction and
 * applies it once as one undo step. Oversized plans return measured
 * costs and explicit split points instead of partial writes; a stale
 * plan is a fresh-inspection signal; uncertain acknowledgements are
 * reconciled against the actual lanes before any replan/retry.
 *
 * Executable in A3+A5: `animate-material-property` v1 (the material
 * wake cue over A1 target sets + M03 property lanes) plus the A5
 * lighting recipes `attach-spotlight` v1 (parented spot validated
 * against the evaluated rig at entry/mid/departure samples, intensity
 * gated to zero before its cue frame), `create-light-flicker` v1
 * (seeded, seek-stable relay envelope ending in a held final state)
 * and `animate-atmosphere` v1 (explicitly authorized project-singleton
 * ordered-fog density lanes only; sky policy, volume scope and every
 * other presentation global reject by name). The remaining A4/A5
 * catalog entries stay registered as proposed operations so hosts can
 * advertise availability honestly and clients fail closed with
 * `operation-unavailable` instead of guessing.
 *
 * This module is pure with respect to the document: planning never
 * mutates it. The store is in-memory and short-lived.
 */

import {
  documentMaterials,
  type ProjectDocument,
  type Vec3,
} from '../editor/document'
import {
  attachLamp,
  createLamp,
  patchLamp,
  setLightPropertyKey,
} from '../editor/lampAuthoring'
import {
  LIGHT_PROPERTY_REGISTRY,
  evaluateClipLightRig,
} from '../editor/lightEvaluation'
import {
  PROJECT_PROPERTY_TARGET_ID,
  propertyDescriptorFor,
  propertyValueProblem,
  samplePropertyLaneValue,
  type PropertyDescriptor,
} from '../editor/propertyLanes'
import { documentTypedLights } from '../editor/typedLights'
import {
  MERGED_FOG_CINEMATIC_PROPERTY_REGISTRY,
  createOrderedFogPropertyRegistry,
} from '../viewport/orderedFog'
import {
  resolveCinematicBindingTargetSet,
  CinematicBindingsError,
  type CinematicBindingTargetSet,
} from './cinematicBindings'
import {
  MAX_BATCH_COMMANDS,
  validateEditBatch,
  type EditCommand,
  type PropertyCommandValue,
} from './editDsl'

// ---------------------------------------------------------------------------
// Constants / errors
// ---------------------------------------------------------------------------

export const CINEMATIC_PLAN_VERSION = 1
/** Native batch cap the expanded transaction must fit (single undo step). */
export const CINEMATIC_PLAN_MAX_COMMANDS = MAX_BATCH_COMMANDS
/** M03 per-lane key cap (existing + inserted keys). */
export const CINEMATIC_PLAN_MAX_KEYS_PER_LANE = 1024
/** Maximum explicit subject/material/consumer ids accepted on one request. */
export const CINEMATIC_PLAN_MAX_IDS = 256
/** Maximum timed values on one animate-material-property request. */
export const CINEMATIC_PLAN_MAX_VALUES = 1024
/** Short-lived store bound: oldest plans evict first. */
export const CINEMATIC_PLAN_STORE_MAX = 32

const STABLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export type CinematicPlannerErrorCode =
  | 'invalid-arguments'
  | 'stale-revision'
  | 'stale-generation'
  | 'unknown-operation'
  | 'operation-unavailable'
  | 'unknown-clip'
  | 'unknown-node'
  | 'no-matches'
  | 'ambiguous'
  | 'selection-not-matched'
  | 'unresolved-reference'
  | 'invalid-annotation'
  | 'cancelled'

export class CinematicPlannerError extends Error {
  readonly code: CinematicPlannerErrorCode
  /** True when the caller must re-inspect before replanning. */
  readonly freshInspection: boolean

  constructor(code: CinematicPlannerErrorCode, message: string, freshInspection = false) {
    super(message)
    this.name = 'CinematicPlannerError'
    this.code = code
    this.freshInspection = freshInspection || code === 'stale-revision' || code === 'stale-generation'
  }
}

function fail(code: CinematicPlannerErrorCode, message: string): never {
  throw new CinematicPlannerError(code, message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStableId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && STABLE_ID_PATTERN.test(value)
}

function checkIdList(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) fail('invalid-arguments', `${field} must be an array of stable ids`)
  if (value.length < 1 || value.length > CINEMATIC_PLAN_MAX_IDS) {
    fail('invalid-arguments', `${field} must contain 1..${CINEMATIC_PLAN_MAX_IDS} ids`)
  }
  const seen = new Set<string>()
  for (const entry of value) {
    if (!isStableId(entry)) fail('invalid-arguments', `${field} entries must be stable ids`)
    if (seen.has(entry)) fail('invalid-arguments', `${field} entries must be distinct (duplicate "${entry}")`)
    seen.add(entry)
  }
  return [...value]
}

function distinctInOrder(values: Iterable<string>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value)
      out.push(value)
    }
  }
  return out
}

/**
 * Node ids that are one of `rootIds` or a descendant of one (parts and
 * groups). A group subject's material consumers are its descendant
 * parts, so shared-consumer acceptance follows the explicit selection
 * down the hierarchy — never sideways into unrelated parts.
 */
function descendantOrSelfNodeIds(document: ProjectDocument, rootIds: Iterable<string>): Set<string> {
  const roots = new Set(rootIds)
  const out = new Set<string>(roots)
  const childrenOf = new Map<string, string[]>()
  for (const node of [...document.groups, ...document.parts]) {
    const parentId = node.parentGroupId ?? null
    if (parentId === null) continue
    const siblings = childrenOf.get(parentId) ?? []
    siblings.push(node.id)
    childrenOf.set(parentId, siblings)
  }
  const stack = [...roots]
  const visited = new Set<string>()
  while (stack.length > 0) {
    const current = stack.pop()!
    if (visited.has(current)) continue
    visited.add(current)
    for (const child of childrenOf.get(current) ?? []) {
      out.add(child)
      stack.push(child)
    }
  }
  return out
}

/** Light + fog merged lane registry used for evaluated-rig beam checks. */
const SPOTLIGHT_EVALUATION_REGISTRY = createOrderedFogPropertyRegistry(LIGHT_PROPERTY_REGISTRY)

function isFiniteVec3(value: unknown): value is Vec3 {
  return (
    isRecord(value) &&
    typeof value.x === 'number' && Number.isFinite(value.x) &&
    typeof value.y === 'number' && Number.isFinite(value.y) &&
    typeof value.z === 'number' && Number.isFinite(value.z)
  )
}

function parseOptionalVec3(params: Record<string, unknown>, field: string): Vec3 | null {
  const value = params[field]
  if (value === undefined || value === null) return null
  if (!isFiniteVec3(value)) fail('invalid-arguments', `${field} must be a finite {x,y,z} vector or null`)
  return { x: value.x, y: value.y, z: value.z }
}

function parseOptionalNumber(
  params: Record<string, unknown>,
  field: string,
  fallback: number,
): number {
  const value = params[field]
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail('invalid-arguments', `${field} must be a finite number`)
  }
  return value
}

function parseOptionalNonnegativeInt(
  params: Record<string, unknown>,
  field: string,
  fallback: number,
): number {
  const value = params[field]
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    fail('invalid-arguments', `${field} must be a nonnegative safe integer`)
  }
  return value as number
}

function parseOnConflict(params: Record<string, unknown>): 'reject' | 'overwrite' {
  const value = (params.onConflict ?? 'reject') as 'reject' | 'overwrite'
  if (value !== 'reject' && value !== 'overwrite') {
    fail('invalid-arguments', 'onConflict must be reject or overwrite')
  }
  return value
}

function rejectUnknownParams(params: Record<string, unknown>, allowed: ReadonlySet<string>, operation: string): void {
  for (const key of Object.keys(params)) {
    if (!allowed.has(key)) fail('invalid-arguments', `${operation} params: unknown field "${key}"`)
  }
}

// ---------------------------------------------------------------------------
// Canonical JSON + digest (deterministic across editor/helper)
// ---------------------------------------------------------------------------

/** Sorted-key JSON serialization; `undefined` members are omitted. */
export function canonicalCinematicJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const text = JSON.stringify(value)
    return text === undefined ? 'null' : text
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalCinematicJson(entry)).join(',')}]`
  }
  const keys = Object.keys(value as Record<string, unknown>).sort()
  const parts: string[] = []
  for (const key of keys) {
    const entry = (value as Record<string, unknown>)[key]
    if (entry === undefined) continue
    parts.push(`${JSON.stringify(key)}:${canonicalCinematicJson(entry)}`)
  }
  return `{${parts.join(',')}}`
}

function fnv1a32(text: string, basis: number): number {
  let hash = basis >>> 0
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

/** Deterministic 16-hex digest over canonical JSON (two FNV-1a passes). */
export function cinematicDigest(value: unknown): string {
  const text = canonicalCinematicJson(value)
  const a = fnv1a32(text, 2166136261).toString(16).padStart(8, '0')
  const b = fnv1a32(text, 4246732793).toString(16).padStart(8, '0')
  return `${a}${b}`
}

function valuesEqual(a: unknown, b: unknown): boolean {
  return canonicalCinematicJson(a) === canonicalCinematicJson(b)
}

// ---------------------------------------------------------------------------
// Operation registry (A4/A5 catalog; one executable recipe in A3)
// ---------------------------------------------------------------------------

export interface CinematicOperationInfo {
  name: string
  version: number
  /** Specialist that owns writes for this operation. */
  ownerRole: string
  /** Roles authorized to execute plans for this operation. */
  authorizedRoles: readonly string[]
  /** Native command types an expansion of this operation may contain. */
  commandTypes: readonly string[]
  available: boolean
  unavailableReason: string | null
  summary: string
}

export interface CinematicOperationDefinition extends CinematicOperationInfo {
  plan: ((ctx: CinematicOperationPlanContext) => CinematicOperationExpansion) | null
}

export interface CinematicOperationPlanContext {
  document: ProjectDocument
  revision: number
  sequenceId: string
  /** A1 explicit target set resolved for this request. */
  targetSet: CinematicBindingTargetSet
  /** Typed parameters (validated record; recipe narrows it). */
  params: Record<string, unknown>
  range: { startFrame: number; endFrame: number }
  lockedPartIds: ReadonlySet<string>
}

export interface CinematicOperationExpansion {
  commands: EditCommand[]
  tracks: CinematicPlanTrackDiff[]
  sharedConsumers: CinematicPlanSharedConsumer[]
  conflicts: CinematicPlanConflict[]
  /** Extra stable ids the diff names as dependencies (lamps, sockets…). */
  dependencies?: string[]
}

interface PlannedLaneKey {
  frame: number
  value: PropertyCommandValue
  easing: 'linear' | 'eased'
}

/**
 * Diff one planned property lane against the clip's current lane:
 * inserts/overwrites/unchanged per frame, `key-conflict` under
 * `reject`, per-lane cap overflow, and one `set-property-key` command
 * per planned key (the wake cue's exact M03 arithmetic, shared by the
 * A5 recipes for light/project lanes).
 */
function planPropertyLaneKeys(input: {
  document: ProjectDocument
  sequenceId: string
  clipEndFrame: number
  range: { startFrame: number; endFrame: number }
  targetKind: string
  targetId: string
  property: string
  defaultEasing: 'linear' | 'eased'
  keys: PlannedLaneKey[]
  onConflict: 'reject' | 'overwrite'
  conflicts: CinematicPlanConflict[]
}): { commands: EditCommand[]; track: CinematicPlanTrackDiff } {
  const clip = input.document.clips.find((candidate) => candidate.id === input.sequenceId)!
  const lane = (clip.propertyTracks ?? []).find(
    (candidate) =>
      candidate.targetKind === input.targetKind &&
      candidate.targetId === input.targetId &&
      candidate.property === input.property,
  )
  const existingByFrame = new Map((lane?.keys ?? []).map((key) => [key.frame, key]))
  const inserts: number[] = []
  const overwrites: number[] = []
  const unchanged: number[] = []
  const commands: EditCommand[] = []
  const sorted = [...input.keys].sort((a, b) => a.frame - b.frame)
  for (const entry of sorted) {
    const existing = existingByFrame.get(entry.frame)
    if (existing === undefined) {
      inserts.push(entry.frame)
    } else if (valuesEqual(existing.value, entry.value) && (existing.easing ?? input.defaultEasing) === entry.easing) {
      unchanged.push(entry.frame)
    } else {
      overwrites.push(entry.frame)
      if (input.onConflict === 'reject') {
        input.conflicts.push({
          code: 'key-conflict',
          message: `${input.targetKind} "${input.targetId}" property "${input.property}" already has a different key at frame ${entry.frame}`,
          targetId: input.targetId,
          frame: entry.frame,
        })
      }
    }
    commands.push({
      type: 'set-property-key',
      clipId: input.sequenceId,
      targetKind: input.targetKind,
      targetId: input.targetId,
      property: input.property,
      frame: entry.frame,
      value: entry.value,
      easing: entry.easing,
    } as EditCommand)
  }
  const laneKeyCount = (lane?.keys.length ?? 0) + inserts.length
  if (laneKeyCount > CINEMATIC_PLAN_MAX_KEYS_PER_LANE) {
    input.conflicts.push({
      code: 'cap-overflow',
      message: `${input.targetKind} "${input.targetId}" lane would hold ${laneKeyCount} keys, cap ${CINEMATIC_PLAN_MAX_KEYS_PER_LANE}`,
      targetId: input.targetId,
    })
  }
  return {
    commands,
    track: {
      targetKind: input.targetKind,
      targetId: input.targetId,
      property: input.property,
      inserts,
      overwrites,
      unchanged,
      removals: [],
      existingKeyCount: lane?.keys.length ?? 0,
    },
  }
}

/**
 * Existing lane keys with planned keys applied over them (same-frame
 * planned keys win, mirroring sequential `set-property-key`
 * application). Invariant checks (spotlight gate, flicker hold) must
 * sample this merged lane: planned keys alone can look correct while
 * a surviving existing key breaks the invariant between them.
 */
function mergedLaneKeys(
  existingKeys: readonly { frame: number; value: PropertyCommandValue; easing?: 'linear' | 'eased' }[],
  plannedKeys: readonly PlannedLaneKey[],
): PlannedLaneKey[] {
  const byFrame = new Map<number, PlannedLaneKey>()
  for (const key of existingKeys) {
    byFrame.set(key.frame, {
      frame: key.frame,
      value: key.value,
      easing: key.easing ?? 'linear',
    })
  }
  for (const key of plannedKeys) byFrame.set(key.frame, key)
  return [...byFrame.values()].sort((a, b) => a.frame - b.frame)
}

function existingLaneKeys(
  document: ProjectDocument,
  sequenceId: string,
  targetKind: string,
  targetId: string,
  property: string,
): { frame: number; value: PropertyCommandValue; easing?: 'linear' | 'eased' }[] {
  const clip = document.clips.find((candidate) => candidate.id === sequenceId)
  const lane = (clip?.propertyTracks ?? []).find(
    (candidate) => candidate.targetKind === targetKind && candidate.targetId === targetId && candidate.property === property,
  )
  return (lane?.keys ?? []).map((key) => ({
    frame: key.frame,
    value: key.value as PropertyCommandValue,
    ...(key.easing !== undefined ? { easing: key.easing } : {}),
  }))
}

interface SelectedMaterialsResult {
  selectedMaterials: string[]
  sharedConsumers: CinematicPlanSharedConsumer[]
}

/**
 * Resolve the explicit material subset for a material-lane recipe and
 * report shared-consumer fan-out. Consumers inside the explicit
 * selection (the affected set itself, plus descendants of subjects
 * and targets — a group subject's lamps are its descendant parts)
 * are accepted; owner descendants are not (materials derive from
 * subjects+targets only). Any other consumer is listed in the diff
 * and blocks the plan unless the caller accepts it explicitly with
 * `consumerPartIds` naming it or `allowSharedConsumers: true`. There
 * is no silent fan-out and no implicit material duplication: the
 * duplicate path is caller-side (duplicate the material record and
 * assign it to the intended parts first, as the fixture's per-relay
 * materials do), after which only the new material is addressed.
 */
function selectMaterialsWithSharedCheck(input: {
  document: ProjectDocument
  targetSet: CinematicBindingTargetSet
  explicitMaterialIds: string[] | null
  consumerPartIds: string[]
  allowSharedConsumers: boolean
  channel: string
  lockedPartIds: ReadonlySet<string>
  conflicts: CinematicPlanConflict[]
}): SelectedMaterialsResult {
  const push = (code: string, message: string, extra: Partial<CinematicPlanConflict> = {}): void => {
    input.conflicts.push({ code, message, ...extra })
  }
  const resolvedMaterials = input.targetSet.materialIds
  let selectedMaterials: string[]
  if (input.explicitMaterialIds !== null) {
    const resolved = new Set(resolvedMaterials)
    const denied = input.explicitMaterialIds.filter((id) => !resolved.has(id))
    if (denied.length > 0) {
      push('denied-target', `materialIds outside the resolved binding target set: ${denied.join(', ')}`, { targetIds: denied })
    }
    selectedMaterials = input.explicitMaterialIds.filter((id) => resolved.has(id))
  } else {
    selectedMaterials = [...resolvedMaterials]
  }
  if (selectedMaterials.length === 0 && input.conflicts.length === 0) {
    push('denied-target', 'binding target set resolves no materials to animate')
  }
  const materialsById = new Map(documentMaterials(input.document).map((material) => [material.id, material]))
  const consumerPartsOf = (materialId: string): string[] =>
    input.document.parts
      .filter((part) => part.mesh.faces.some((face) => face.materialId === materialId))
      .map((part) => part.id)
  // Accepted consumers: the affected set itself, descendants of the
  // explicit subjects/targets (bindings derive materials from those
  // only), plus caller-named parts. Owners are deliberately NOT
  // descendant roots: an owner grouping every sibling would silently
  // accept consumers the caller never selected (B3 regression).
  const accepted = new Set<string>([
    ...input.targetSet.affectedNodeIds,
    ...descendantOrSelfNodeIds(input.document, [
      ...input.targetSet.subjectNodeIds,
      ...input.targetSet.targetNodeIds,
    ]),
    ...input.consumerPartIds,
  ])
  const sharedConsumers: CinematicPlanSharedConsumer[] = []
  for (const materialId of selectedMaterials) {
    const consumers = consumerPartsOf(materialId)
    const outside = consumers.filter((partId) => !accepted.has(partId))
    sharedConsumers.push({
      materialId,
      consumerPartIds: consumers,
      outsideSelectionPartIds: outside,
      accepted: outside.length === 0 || input.allowSharedConsumers,
    })
    if (outside.length > 0 && !input.allowSharedConsumers) {
      push(
        'shared-consumer-outside-selection',
        `material "${materialId}" is also consumed by parts outside the explicit selection: ${outside.join(', ')}`,
        { targetId: materialId, targetIds: outside },
      )
    }
    const material = materialsById.get(materialId)
    if (input.channel === 'opacity' && material?.alphaMode === 'OPAQUE') {
      push('invalid-value', `material "${materialId}" declares alphaMode OPAQUE; opacity lanes are ignored on opaque materials`, { targetId: materialId })
    }
    for (const partId of consumers) {
      if (input.lockedPartIds.has(partId)) {
        push('locked-target', `material "${materialId}" consumer part "${partId}" is locked`, { targetId: materialId, targetIds: [partId] })
      }
    }
  }
  for (const partId of input.targetSet.subjectNodeIds) {
    if (input.lockedPartIds.has(partId)) {
      push('locked-target', `subject part "${partId}" is locked`, { targetIds: [partId] })
    }
  }
  return { selectedMaterials, sharedConsumers }
}

const WAKE_CHANNELS = ['emissiveStrength', 'emissive', 'opacity', 'tint'] as const
export type CinematicMaterialChannel = (typeof WAKE_CHANNELS)[number]

export interface CinematicTimedValue {
  frame: number
  value: PropertyCommandValue
  easing?: 'linear' | 'eased'
}

/** Typed parameters of `animate-material-property` (the A3 wake cue). */
export interface AnimateMaterialPropertyParams {
  /** M03 material channel; default resolved once to `emissiveStrength`. */
  channel?: CinematicMaterialChannel
  /** Explicit timed values (1..1024), absolute. */
  values: CinematicTimedValue[]
  /** Base easing for keys that omit it; default `linear`. */
  easing?: 'linear' | 'eased'
  /** Explicit subset of the resolved materials to animate. */
  materialIds?: string[]
  /** Explicit accepted shared-consumer part ids. */
  consumerPartIds?: string[]
  /** Existing differing keys at planned frames: reject (default) or overwrite. */
  onConflict?: 'reject' | 'overwrite'
  /** Accept consumers outside the affected set explicitly. Default false. */
  allowSharedConsumers?: boolean
}

interface WakeExpansionInput {
  channel: CinematicMaterialChannel
  values: CinematicTimedValue[]
  easing: 'linear' | 'eased'
  materialIds: string[] | null
  consumerPartIds: string[]
  onConflict: 'reject' | 'overwrite'
  allowSharedConsumers: boolean
}

function parseWakeParams(params: Record<string, unknown>): WakeExpansionInput {
  const allowed = new Set([
    'channel', 'values', 'easing', 'materialIds', 'consumerPartIds', 'onConflict', 'allowSharedConsumers',
  ])
  for (const key of Object.keys(params)) {
    if (!allowed.has(key)) fail('invalid-arguments', `animate-material-property params: unknown field "${key}"`)
  }
  const channel = (params.channel ?? 'emissiveStrength') as CinematicMaterialChannel
  if (!(WAKE_CHANNELS as readonly string[]).includes(channel)) {
    fail('invalid-arguments', `channel must be one of ${WAKE_CHANNELS.join(', ')}`)
  }
  const easing = (params.easing ?? 'linear') as 'linear' | 'eased'
  if (easing !== 'linear' && easing !== 'eased') fail('invalid-arguments', 'easing must be linear or eased')
  const onConflict = (params.onConflict ?? 'reject') as 'reject' | 'overwrite'
  if (onConflict !== 'reject' && onConflict !== 'overwrite') {
    fail('invalid-arguments', 'onConflict must be reject or overwrite')
  }
  if (!Array.isArray(params.values) || params.values.length < 1 || params.values.length > CINEMATIC_PLAN_MAX_VALUES) {
    fail('invalid-arguments', `values must contain 1..${CINEMATIC_PLAN_MAX_VALUES} timed values`)
  }
  const values: CinematicTimedValue[] = params.values.map((entry, index) => {
    if (!isRecord(entry)) fail('invalid-arguments', `values[${index}] must be an object`)
    for (const key of Object.keys(entry)) {
      if (!['frame', 'value', 'easing'].includes(key)) {
        fail('invalid-arguments', `values[${index}]: unknown field "${key}"`)
      }
    }
    if (!Number.isSafeInteger(entry.frame) || (entry.frame as number) < 0) {
      fail('invalid-arguments', `values[${index}].frame must be a nonnegative safe integer`)
    }
    if (!('value' in entry)) fail('invalid-arguments', `values[${index}].value is required`)
    const valueEasing = entry.easing as 'linear' | 'eased' | undefined
    if (valueEasing !== undefined && valueEasing !== 'linear' && valueEasing !== 'eased') {
      fail('invalid-arguments', `values[${index}].easing must be linear or eased`)
    }
    return {
      frame: entry.frame as number,
      value: entry.value as PropertyCommandValue,
      ...(valueEasing !== undefined ? { easing: valueEasing } : {}),
    }
  })
  return {
    channel,
    values,
    easing,
    materialIds: params.materialIds !== undefined ? checkIdList(params.materialIds, 'materialIds') : null,
    consumerPartIds: params.consumerPartIds !== undefined ? checkIdList(params.consumerPartIds, 'consumerPartIds') : [],
    onConflict,
    allowSharedConsumers: params.allowSharedConsumers === true,
  }
}

// ---------------------------------------------------------------------------
// A5: attach-spotlight
// ---------------------------------------------------------------------------

/** Typed parameters of `attach-spotlight` (canonical form). */
export interface AttachSpotlightParams {
  /** Existing spot lamp id, or the new lamp id when `allowCreate`. */
  lampId: string
  allowCreate: boolean
  /** Explicit socket (parent) node id, inside the A1 target set. */
  socketNodeId: string
  /** Explicit aim target node id, inside the A1 target set. */
  aimTargetNodeId: string
  aimOffset: Vec3 | null
  /** Socket-local lamp position; null keeps an existing lamp's pose. */
  localPosition: Vec3 | null
  name: string | null
  color: readonly [number, number, number] | null
  innerAngleDegrees: number
  outerAngleDegrees: number
  rangeMeters: number
  peakIntensity: number
  /** First frame the gate opens; intensity is 0 before it. */
  cueFrame: number
  rampFrames: number
  onConflict: 'reject' | 'overwrite'
  beamToleranceDegrees: number
  /** Evaluated beam-check samples (entry/mid/departure by default). */
  sampleFrames: number[]
}

const SPOTLIGHT_FIELDS = new Set([
  'lampId', 'allowCreate', 'socketNodeId', 'aimTargetNodeId', 'aimOffset',
  'localPosition', 'position', 'name', 'color',
  'innerAngleDegrees', 'outerAngleDegrees', 'rangeMeters', 'range',
  'peakIntensity', 'intensity', 'cueFrame', 'rampFrames', 'onConflict',
  'beamToleranceDegrees', 'sampleFrames',
])

function parseAttachSpotlightParams(
  params: Record<string, unknown>,
  range: { startFrame: number; endFrame: number },
): AttachSpotlightParams {
  rejectUnknownParams(params, SPOTLIGHT_FIELDS, 'attach-spotlight')
  if (!isStableId(params.lampId)) fail('invalid-arguments', 'lampId must be a stable id')
  if (!isStableId(params.socketNodeId)) fail('invalid-arguments', 'socketNodeId must be a stable id')
  if (!isStableId(params.aimTargetNodeId)) fail('invalid-arguments', 'aimTargetNodeId must be a stable id')
  if (params.position !== undefined && params.localPosition !== undefined) {
    fail('invalid-arguments', 'position and localPosition are aliases; supply only one')
  }
  if (params.range !== undefined && params.rangeMeters !== undefined) {
    fail('invalid-arguments', 'range and rangeMeters are aliases; supply only one')
  }
  if (params.intensity !== undefined && params.peakIntensity !== undefined) {
    fail('invalid-arguments', 'intensity and peakIntensity are aliases; supply only one')
  }
  const merged: Record<string, unknown> = { ...params }
  if (merged.localPosition === undefined && merged.position !== undefined) merged.localPosition = merged.position
  if (merged.rangeMeters === undefined && merged.range !== undefined) merged.rangeMeters = merged.range
  if (merged.peakIntensity === undefined && merged.intensity !== undefined) merged.peakIntensity = merged.intensity
  let color: readonly [number, number, number] | null = null
  if (merged.color !== undefined && merged.color !== null) {
    const c = merged.color
    if (
      !Array.isArray(c) || c.length !== 3 ||
      c.some((channel) => !Number.isSafeInteger(channel) || (channel as number) < 0 || (channel as number) > 255)
    ) {
      fail('invalid-arguments', 'color must be an [r,g,b] triple of integers 0-255 (sRGB bytes)')
    }
    color = [c[0] as number, c[1] as number, c[2] as number]
  }
  let sampleFrames: number[]
  if (merged.sampleFrames !== undefined) {
    if (!Array.isArray(merged.sampleFrames) || merged.sampleFrames.length < 1 || merged.sampleFrames.length > 16) {
      fail('invalid-arguments', 'sampleFrames must contain 1..16 integer frames')
    }
    for (const frame of merged.sampleFrames) {
      if (!Number.isSafeInteger(frame) || (frame as number) < 0) {
        fail('invalid-arguments', 'sampleFrames entries must be nonnegative safe integers')
      }
    }
    if (new Set(merged.sampleFrames).size !== merged.sampleFrames.length) {
      fail('invalid-arguments', 'sampleFrames entries must be distinct')
    }
    sampleFrames = [...(merged.sampleFrames as number[])].sort((a, b) => a - b)
  } else {
    const mid = Math.round((range.startFrame + range.endFrame) / 2)
    sampleFrames = [...new Set([range.startFrame, mid, range.endFrame])].sort((a, b) => a - b)
  }
  const cueFrame = parseOptionalNonnegativeInt(merged, 'cueFrame', range.startFrame)
  return {
    lampId: params.lampId as string,
    allowCreate: merged.allowCreate === true,
    socketNodeId: params.socketNodeId as string,
    aimTargetNodeId: params.aimTargetNodeId as string,
    aimOffset: parseOptionalVec3(merged, 'aimOffset'),
    localPosition: parseOptionalVec3(merged, 'localPosition'),
    name: (() => {
      if (merged.name === undefined || merged.name === null) return null
      if (typeof merged.name !== 'string' || merged.name.trim().length === 0) {
        fail('invalid-arguments', 'name must be a nonblank string when supplied')
      }
      return merged.name as string
    })(),
    color,
    innerAngleDegrees: parseOptionalNumber(merged, 'innerAngleDegrees', 12),
    outerAngleDegrees: parseOptionalNumber(merged, 'outerAngleDegrees', 30),
    rangeMeters: parseOptionalNumber(merged, 'rangeMeters', 12),
    peakIntensity: parseOptionalNumber(merged, 'peakIntensity', 3),
    cueFrame,
    rampFrames: parseOptionalNonnegativeInt(merged, 'rampFrames', 0),
    onConflict: parseOnConflict(merged),
    beamToleranceDegrees: parseOptionalNumber(merged, 'beamToleranceDegrees', 1),
    sampleFrames,
  }
}

function planAttachSpotlight(ctx: CinematicOperationPlanContext): CinematicOperationExpansion {
  const input = parseAttachSpotlightParams(ctx.params, ctx.range)
  const conflicts: CinematicPlanConflict[] = []
  const push = (code: string, message: string, extra: Partial<CinematicPlanConflict> = {}): void => {
    conflicts.push({ code, message, ...extra })
  }
  const clip = ctx.document.clips.find((candidate) => candidate.id === ctx.sequenceId)
  if (clip === undefined) fail('unknown-clip', `unknown sequence clip "${ctx.sequenceId}"`)
  const descriptor = propertyDescriptorFor('light', 'intensity', LIGHT_PROPERTY_REGISTRY)
  if (descriptor === undefined) fail('invalid-arguments', 'no light.intensity descriptor')

  // Domain checks (conflicts, never silent clamps).
  if (!(input.innerAngleDegrees >= 0 && input.innerAngleDegrees < 90)) {
    push('invalid-value', `innerAngleDegrees ${input.innerAngleDegrees} is outside [0, 90)`)
  }
  if (!(input.outerAngleDegrees >= 0 && input.outerAngleDegrees < 90)) {
    push('invalid-value', `outerAngleDegrees ${input.outerAngleDegrees} is outside [0, 90)`)
  }
  if (input.innerAngleDegrees > input.outerAngleDegrees) {
    push('invalid-value', `innerAngleDegrees ${input.innerAngleDegrees} exceeds outerAngleDegrees ${input.outerAngleDegrees}`)
  }
  if (!(Number.isFinite(input.rangeMeters) && input.rangeMeters > 0)) {
    push('invalid-value', `rangeMeters must be finite and > 0, received ${input.rangeMeters}`)
  }
  if (!(Number.isFinite(input.peakIntensity) && input.peakIntensity > 0)) {
    push('invalid-value', `peakIntensity must be finite and > 0, received ${input.peakIntensity}`)
  }
  if (!(input.beamToleranceDegrees > 0 && input.beamToleranceDegrees <= 15)) {
    push('invalid-value', `beamToleranceDegrees ${input.beamToleranceDegrees} is outside (0, 15]`)
  }
  if (input.cueFrame < ctx.range.startFrame || input.cueFrame > ctx.range.endFrame) {
    push('range-outside', `cueFrame ${input.cueFrame} is outside the affected range ${ctx.range.startFrame}..${ctx.range.endFrame}`, { frame: input.cueFrame })
  }
  if (input.cueFrame + input.rampFrames > ctx.range.endFrame) {
    push('range-outside', `cueFrame + rampFrames (${input.cueFrame + input.rampFrames}) exceeds the affected range end ${ctx.range.endFrame}`, { frame: input.cueFrame + input.rampFrames })
  }
  if (input.cueFrame + input.rampFrames > clip.endFrame) {
    push('range-outside', `cueFrame + rampFrames exceeds clip "${clip.id}" endFrame ${clip.endFrame}`, { frame: input.cueFrame + input.rampFrames })
  }
  for (const frame of input.sampleFrames) {
    if (frame < ctx.range.startFrame || frame > ctx.range.endFrame) {
      push('range-outside', `sample frame ${frame} is outside the affected range ${ctx.range.startFrame}..${ctx.range.endFrame}`, { frame })
    }
    if (frame > clip.endFrame) {
      push('range-outside', `sample frame ${frame} exceeds clip "${clip.id}" endFrame ${clip.endFrame}`, { frame })
    }
  }

  // Explicit socket/aim authorization inside the A1-resolved set.
  const allowedNodes = new Set<string>([
    ...ctx.targetSet.subjectNodeIds,
    ...ctx.targetSet.targetNodeIds,
    ...ctx.targetSet.ownerNodeIds,
    ...ctx.targetSet.affectedNodeIds,
  ])
  if (!allowedNodes.has(input.socketNodeId)) {
    push('denied-target', `socketNodeId "${input.socketNodeId}" is outside the resolved binding target set; select the socket explicitly (nodeIds/semanticId) before attaching`, { targetIds: [input.socketNodeId] })
  }
  if (!allowedNodes.has(input.aimTargetNodeId)) {
    push('denied-target', `aimTargetNodeId "${input.aimTargetNodeId}" is outside the resolved binding target set; select the aim target explicitly (nodeIds/semanticId) before attaching`, { targetIds: [input.aimTargetNodeId] })
  }
  if (input.socketNodeId === input.aimTargetNodeId) {
    push('cyclic-aim', `aimTargetNodeId "${input.aimTargetNodeId}" is the socket itself; aiming a lamp at its own parent is cyclic`)
  }
  for (const nodeId of [input.socketNodeId, input.aimTargetNodeId]) {
    if (ctx.lockedPartIds.has(nodeId)) {
      push('locked-target', `node "${nodeId}" is locked`, { targetIds: [nodeId] })
    }
  }

  // Lamp resolution: existing spot, or explicit creation.
  const existing = documentTypedLights(ctx.document).find((lamp) => lamp.id === input.lampId)
  if (existing === undefined && !input.allowCreate) {
    push('denied-target', `lamp "${input.lampId}" does not exist and allowCreate is false; existing-light attach requires an existing spot lamp`, { targetIds: [input.lampId] })
  }
  if (existing !== undefined && existing.kind !== 'spot') {
    push('unsupported-lamp-kind', `lamp "${input.lampId}" is a ${existing.kind} lamp; attach-spotlight requires a spot lamp (cone angles apply to spot only)`, { targetIds: [input.lampId] })
  }

  // Intensity gate keys: 0 from the range start until the cue, then an
  // optional ramp to the peak, held by lane clamping afterwards.
  const gateKeys: PlannedLaneKey[] = []
  const problem = propertyValueProblem(descriptor, input.peakIntensity)
  if (problem !== null) push('invalid-value', `peakIntensity: ${problem}`)
  if (input.cueFrame > ctx.range.startFrame) {
    // Hold flat zero through cueFrame-1 (the lane interpolates linearly,
    // so the zero must be re-keyed immediately before the cue), then
    // open at the cue (or start the ramp there).
    gateKeys.push({ frame: ctx.range.startFrame, value: 0, easing: 'linear' })
    if (input.cueFrame - 1 > ctx.range.startFrame) {
      gateKeys.push({ frame: input.cueFrame - 1, value: 0, easing: 'linear' })
    }
    gateKeys.push({ frame: input.cueFrame, value: input.rampFrames > 0 ? 0 : input.peakIntensity, easing: 'linear' })
  } else if (input.rampFrames > 0) {
    gateKeys.push({ frame: ctx.range.startFrame, value: 0, easing: 'linear' })
  }
  if (input.rampFrames > 0) {
    gateKeys.push({ frame: input.cueFrame + input.rampFrames, value: input.peakIntensity, easing: 'linear' })
  } else if (input.cueFrame === ctx.range.startFrame) {
    gateKeys.push({ frame: ctx.range.startFrame, value: input.peakIntensity, easing: 'linear' })
  }
  const lanePlan = planPropertyLaneKeys({
    document: ctx.document,
    sequenceId: ctx.sequenceId,
    clipEndFrame: clip.endFrame,
    range: ctx.range,
    targetKind: 'light',
    targetId: input.lampId,
    property: 'intensity',
    defaultEasing: 'linear',
    keys: gateKeys,
    onConflict: input.onConflict,
    conflicts,
  })

  // B1 regression: the gate must hold on the MERGED lane. Planned zero
  // keys at the range start and cue-1 do not clear a surviving
  // existing intermediate key (e.g. frame 5 = 3 with cue 10), which
  // leaves frames 5..8 lit. Sample the merged lane across the whole
  // pre-cue interval — at its boundaries and every key breakpoint
  // inside it (linear/eased interpolation between breakpoints is
  // covered by those samples) — and block on the first nonzero frame.
  if (input.cueFrame > ctx.range.startFrame) {
    const merged = mergedLaneKeys(
      existingLaneKeys(ctx.document, ctx.sequenceId, 'light', input.lampId, 'intensity'),
      gateKeys,
    )
    if (merged.length > 0) {
      const candidates = new Set<number>([ctx.range.startFrame, input.cueFrame - 1])
      for (const key of merged) {
        if (key.frame >= ctx.range.startFrame && key.frame < input.cueFrame) candidates.add(key.frame)
      }
      for (const frame of [...candidates].sort((a, b) => a - b)) {
        let sampled: unknown = undefined
        try {
          sampled = samplePropertyLaneValue(descriptor, merged, frame)
        } catch {
          sampled = undefined
        }
        if (typeof sampled !== 'number' || !Number.isFinite(sampled) || sampled !== 0) {
          push('gate-failed', `merged intensity lane is nonzero at frame ${frame} (value ${String(sampled)}) inside the pre-cue gate [${ctx.range.startFrame}, ${input.cueFrame}); a surviving existing key between the planned zero keys keeps the lamp lit before its cue — remove or overwrite that key first`, { frame, targetIds: [input.lampId] })
          break
        }
      }
    }
  }

  // Lamp commands (existing: reparent without world preservation so the
  // socket-local pose is authoritative, then patch; create: one record).
  const lampCommands: EditCommand[] = []
  if (existing === undefined && input.allowCreate) {
    lampCommands.push({
      type: 'create-lamp',
      lampId: input.lampId,
      kind: 'spot',
      ...(input.name !== null ? { name: input.name } : {}),
      ...(input.color !== null ? { color: [...input.color] } : {}),
      enabled: true,
      intensity: input.peakIntensity,
      range: input.rangeMeters,
      innerAngleDegrees: input.innerAngleDegrees,
      outerAngleDegrees: input.outerAngleDegrees,
      parentNodeId: input.socketNodeId,
      position: input.localPosition ?? { x: 0, y: 0, z: 0 },
      aimTargetNodeId: input.aimTargetNodeId,
      ...(input.aimOffset !== null ? { aimOffset: { ...input.aimOffset } } : {}),
    } as EditCommand)
  } else if (existing !== undefined && existing.kind === 'spot') {
    if ((existing.parentNodeId ?? null) !== input.socketNodeId) {
      lampCommands.push({
        type: 'attach-lamp',
        lampId: input.lampId,
        parentNodeId: input.socketNodeId,
        preserveWorld: false,
      } as EditCommand)
    }
    lampCommands.push({
      type: 'patch-lamp',
      lampId: input.lampId,
      enabled: true,
      intensity: input.peakIntensity,
      range: input.rangeMeters,
      innerAngleDegrees: input.innerAngleDegrees,
      outerAngleDegrees: input.outerAngleDegrees,
      ...(input.color !== null ? { color: [...input.color] } : {}),
      ...(input.localPosition !== null ? { position: { ...input.localPosition } } : {}),
      aimTargetNodeId: input.aimTargetNodeId,
      ...(input.aimOffset !== null ? { aimOffset: { ...input.aimOffset } } : {}),
    } as EditCommand)
  }
  const commands = [...lampCommands, ...lanePlan.commands]

  // Evaluated-rig beam validation on a simulated candidate document
  // (pure lampAuthoring transforms; the planned document is untouched).
  if (existing !== undefined || input.allowCreate) {
    let candidate: ProjectDocument | null = null
    let simulationError: string | null = null
    try {
      let working = ctx.document
      if (existing === undefined) {
        working = createLamp(working, {
          lampId: input.lampId,
          kind: 'spot',
          ...(input.name !== null ? { name: input.name } : {}),
          ...(input.color !== null ? { color: [...input.color] } : {}),
          enabled: true,
          intensity: input.peakIntensity,
          range: input.rangeMeters,
          innerAngleDegrees: input.innerAngleDegrees,
          outerAngleDegrees: input.outerAngleDegrees,
          parentNodeId: input.socketNodeId,
          position: input.localPosition ? { ...input.localPosition } : { x: 0, y: 0, z: 0 },
          aimTargetNodeId: input.aimTargetNodeId,
          ...(input.aimOffset !== null ? { aimOffset: { ...input.aimOffset } } : {}),
        })
      } else if (existing.kind === 'spot') {
        if ((existing.parentNodeId ?? null) !== input.socketNodeId) {
          working = attachLamp(working, input.lampId, input.socketNodeId, { preserveWorld: false })
        }
        working = patchLamp(working, input.lampId, {
          enabled: true,
          intensity: input.peakIntensity,
          range: input.rangeMeters,
          innerAngleDegrees: input.innerAngleDegrees,
          outerAngleDegrees: input.outerAngleDegrees,
          ...(input.color !== null ? { color: [...input.color] as [number, number, number] } : {}),
          ...(input.localPosition !== null ? { position: { ...input.localPosition } } : {}),
          aimTargetNodeId: input.aimTargetNodeId,
          ...(input.aimOffset !== null ? { aimOffset: { ...input.aimOffset } } : {}),
        })
      }
      if (existing === undefined || existing.kind === 'spot') {
        for (const key of gateKeys) {
          working = setLightPropertyKey(working, ctx.sequenceId, input.lampId, 'intensity', key.frame, key.value as never, 'linear')
        }
        candidate = working
      }
    } catch (error) {
      simulationError = error instanceof Error ? error.message : String(error)
    }
    if (simulationError !== null) {
      push('invalid-lamp', `spotlight expansion does not simulate against the current document: ${simulationError}`, { targetIds: [input.lampId] })
    } else if (candidate !== null) {
      const candidateClip = candidate.clips.find((entry) => entry.id === ctx.sequenceId)
      if (candidateClip !== undefined) {
        const checkSample = (frame: number, gate: 'beam' | 'dark' | 'peak'): void => {
          let rig: ReturnType<typeof evaluateClipLightRig>
          try {
            rig = evaluateClipLightRig(candidate!, candidateClip, frame, { registry: SPOTLIGHT_EVALUATION_REGISTRY })
          } catch (error) {
            push('beam-unresolved', `frame ${frame}: evaluated rig could not be sampled (${error instanceof Error ? error.message : String(error)})`, { frame, targetIds: [input.lampId] })
            return
          }
          const entry = rig.lights.find((lamp) => lamp.id === input.lampId)
          if (entry === undefined || !entry.worldPoseResolved || entry.worldPosition === null || entry.direction === null || entry.aimPoint === null) {
            push('beam-unresolved', `frame ${frame}: lamp "${input.lampId}" has no resolved world pose/aim at this sample`, { frame, targetIds: [input.lampId] })
            return
          }
          if (gate === 'dark') {
            if (entry.effectiveIntensity !== 0) {
              push('gate-failed', `frame ${frame}: intensity ${entry.effectiveIntensity} is not gated to zero before cue frame ${input.cueFrame}`, { frame, targetIds: [input.lampId] })
            }
            return
          }
          if (gate === 'peak') {
            if (Math.abs(entry.effectiveIntensity - input.peakIntensity) > 1e-9) {
              push('gate-failed', `frame ${frame}: intensity ${entry.effectiveIntensity} has not reached peak ${input.peakIntensity} after cue+ramp`, { frame, targetIds: [input.lampId] })
            }
            return
          }
          const toAim = {
            x: entry.aimPoint.x - entry.worldPosition.x,
            y: entry.aimPoint.y - entry.worldPosition.y,
            z: entry.aimPoint.z - entry.worldPosition.z,
          }
          const distance = Math.hypot(toAim.x, toAim.y, toAim.z)
          if (!(distance > 1e-6) || !Number.isFinite(distance)) {
            push('degenerate-aim', `frame ${frame}: socket coincides with the aim point; beam axis is undefined`, { frame, targetIds: [input.lampId] })
            return
          }
          if (!entry.aiming) {
            push('beam-misaligned', `frame ${frame}: lamp is not aiming at "${input.aimTargetNodeId}" (free rotation)`, { frame, targetIds: [input.lampId] })
            return
          }
          if (distance > input.rangeMeters + 1e-6) {
            push('beam-out-of-range', `frame ${frame}: aim target is ${distance.toFixed(3)} m from the socket, beyond rangeMeters ${input.rangeMeters}`, { frame, targetIds: [input.lampId] })
          }
          const dot = (entry.direction.x * toAim.x + entry.direction.y * toAim.y + entry.direction.z * toAim.z) / distance
          const angleDegrees = (Math.acos(Math.min(1, Math.max(-1, dot))) * 180) / Math.PI
          if (angleDegrees > input.beamToleranceDegrees) {
            push('beam-misaligned', `frame ${frame}: beam axis is ${angleDegrees.toFixed(3)} degrees off the socket-to-target axis (tolerance ${input.beamToleranceDegrees})`, { frame, targetIds: [input.lampId] })
          }
        }
        for (const frame of input.sampleFrames) checkSample(frame, 'beam')
        if (input.cueFrame > ctx.range.startFrame) checkSample(input.cueFrame - 1, 'dark')
        checkSample(Math.min(ctx.range.endFrame, input.cueFrame + input.rampFrames), 'peak')
      }
    }
  }

  return {
    commands,
    tracks: [lanePlan.track],
    sharedConsumers: [],
    conflicts,
    dependencies: [input.lampId, input.socketNodeId, input.aimTargetNodeId],
  }
}

// ---------------------------------------------------------------------------
// A5: create-light-flicker
// ---------------------------------------------------------------------------

export type CinematicFlickerChannel = 'emissiveStrength' | 'opacity'

/** Typed parameters of `create-light-flicker` (canonical form). */
export interface CreateLightFlickerParams {
  channel: CinematicFlickerChannel
  materialIds: string[] | null
  consumerPartIds: string[]
  allowSharedConsumers: boolean
  startFrame: number
  staggerFrames: number
  durationFrames: number
  seed: number
  onValue: number
  offValue: number
  finalState: 'on' | 'off'
  easing: 'linear' | 'eased'
  onConflict: 'reject' | 'overwrite'
}

const FLICKER_FIELDS = new Set([
  'channel', 'materialIds', 'consumerPartIds', 'allowSharedConsumers',
  'startFrame', 'staggerFrames', 'durationFrames', 'seed',
  'onValue', 'offValue', 'finalState', 'finalValue', 'easing', 'onConflict',
])

function flickerRng(seed: number, relayIndex: number): () => number {
  let state = (seed ^ Math.imul(relayIndex + 1, 0x9e3779b9)) >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Deterministic per-relay flicker keys: an off key one frame before
 * activation (when any), one key per flicker frame (first frame is the
 * activation flash `onValue`; later frames are seeded on/off), then the
 * final held value. Keys are authored constants, so sampling is a pure
 * function of frame — seek-stable by construction.
 */
export function cinematicFlickerKeys(input: CreateLightFlickerParams, relayIndex: number): PlannedLaneKey[] {
  const start = input.startFrame + relayIndex * input.staggerFrames
  const finalValue = input.finalState === 'on' ? input.onValue : input.offValue
  const rng = flickerRng(input.seed, relayIndex)
  const keys: PlannedLaneKey[] = []
  if (start > 0) keys.push({ frame: start - 1, value: input.offValue, easing: input.easing })
  for (let offset = 0; offset < input.durationFrames; offset += 1) {
    const value = offset === 0 ? input.onValue : rng() < 0.6 ? input.onValue : input.offValue
    keys.push({ frame: start + offset, value, easing: input.easing })
  }
  keys.push({ frame: start + input.durationFrames, value: finalValue, easing: input.easing })
  return keys
}

function parseLightFlickerParams(params: Record<string, unknown>): CreateLightFlickerParams {
  rejectUnknownParams(params, FLICKER_FIELDS, 'create-light-flicker')
  const channel = (params.channel ?? 'emissiveStrength') as CinematicFlickerChannel
  if (channel !== 'emissiveStrength' && channel !== 'opacity') {
    fail('invalid-arguments', 'create-light-flicker channel must be emissiveStrength or opacity (scalar stepped relays; RGB channels reject)')
  }
  const finalState = (params.finalState ?? 'on') as 'on' | 'off'
  if (finalState !== 'on' && finalState !== 'off') fail('invalid-arguments', 'finalState must be on or off')
  const onValue = parseOptionalNumber(params, 'onValue', 1)
  const offValue = parseOptionalNumber(params, 'offValue', 0)
  let finalValue: number | undefined
  if (params.finalValue !== undefined) {
    if (typeof params.finalValue !== 'number' || !Number.isFinite(params.finalValue)) {
      fail('invalid-arguments', 'finalValue must be a finite number')
    }
    finalValue = params.finalValue
  }
  if (finalValue !== undefined && finalValue !== onValue && finalValue !== offValue) {
    fail('invalid-arguments', 'finalValue must equal onValue or offValue (the held final state is one of the envelope states)')
  }
  const resolvedFinalState: 'on' | 'off' =
    finalValue !== undefined
      ? finalValue === onValue ? 'on' : 'off'
      : finalState
  const seed = params.seed === undefined ? 0 : params.seed
  if (!Number.isSafeInteger(seed) || (seed as number) < 0 || (seed as number) > 4294967295) {
    fail('invalid-arguments', 'seed must be an unsigned 32-bit integer')
  }
  const easing = (params.easing ?? 'linear') as 'linear' | 'eased'
  if (easing !== 'linear' && easing !== 'eased') fail('invalid-arguments', 'easing must be linear or eased')
  return {
    channel,
    materialIds: params.materialIds !== undefined ? checkIdList(params.materialIds, 'materialIds') : null,
    consumerPartIds: params.consumerPartIds !== undefined ? checkIdList(params.consumerPartIds, 'consumerPartIds') : [],
    allowSharedConsumers: params.allowSharedConsumers === true,
    startFrame: parseOptionalNonnegativeInt(params, 'startFrame', 0),
    staggerFrames: parseOptionalNonnegativeInt(params, 'staggerFrames', 4),
    durationFrames: (() => {
      const value = parseOptionalNonnegativeInt(params, 'durationFrames', 4)
      if (value < 1) fail('invalid-arguments', 'durationFrames must be >= 1')
      return value
    })(),
    seed: seed as number,
    onValue,
    offValue,
    finalState: resolvedFinalState,
    easing,
    onConflict: parseOnConflict(params),
  }
}

function planCreateLightFlicker(ctx: CinematicOperationPlanContext): CinematicOperationExpansion {
  const input = parseLightFlickerParams(ctx.params)
  const conflicts: CinematicPlanConflict[] = []
  const push = (code: string, message: string, extra: Partial<CinematicPlanConflict> = {}): void => {
    conflicts.push({ code, message, ...extra })
  }
  const clip = ctx.document.clips.find((candidate) => candidate.id === ctx.sequenceId)
  if (clip === undefined) fail('unknown-clip', `unknown sequence clip "${ctx.sequenceId}"`)
  const descriptor = propertyDescriptorFor('material', input.channel)
  if (descriptor === undefined) fail('invalid-arguments', `no M03 descriptor for material.${input.channel}`)

  for (const [label, value] of [['onValue', input.onValue], ['offValue', input.offValue]] as const) {
    const problem = propertyValueProblem(descriptor, value)
    if (problem !== null) push('invalid-value', `${label}: ${problem}`)
  }
  if (ctx.range.endFrame > clip.endFrame) {
    push('range-outside', `affected range end ${ctx.range.endFrame} exceeds clip "${clip.id}" endFrame ${clip.endFrame}`)
  }
  const { selectedMaterials, sharedConsumers } = selectMaterialsWithSharedCheck({
    document: ctx.document,
    targetSet: ctx.targetSet,
    explicitMaterialIds: input.materialIds,
    consumerPartIds: input.consumerPartIds,
    allowSharedConsumers: input.allowSharedConsumers,
    channel: input.channel,
    lockedPartIds: ctx.lockedPartIds,
    conflicts,
  })

  const commands: EditCommand[] = []
  const tracks: CinematicPlanTrackDiff[] = []
  const finalValue = input.finalState === 'on' ? input.onValue : input.offValue
  selectedMaterials.forEach((materialId, relayIndex) => {
    const keys = cinematicFlickerKeys(input, relayIndex)
    for (const key of keys) {
      if (key.frame < ctx.range.startFrame) {
        push('range-outside', `relay ${relayIndex + 1} (material "${materialId}") key frame ${key.frame} precedes the affected range start ${ctx.range.startFrame}; widen the range to include the off key`, { targetId: materialId, frame: key.frame })
      }
      if (key.frame > ctx.range.endFrame) {
        push('range-outside', `relay ${relayIndex + 1} (material "${materialId}") key frame ${key.frame} exceeds the affected range end ${ctx.range.endFrame}`, { targetId: materialId, frame: key.frame })
      }
      if (key.frame > clip.endFrame) {
        push('range-outside', `relay ${relayIndex + 1} (material "${materialId}") key frame ${key.frame} exceeds clip "${clip.id}" endFrame ${clip.endFrame}`, { targetId: materialId, frame: key.frame })
      }
    }
    // B2 regression: verify the hold on the MERGED lane. Checking the
    // planned keys alone always passes (they end at finalValue by
    // construction) while a surviving existing key after the planned
    // final key breaks the hold. Endpoint sampling alone is not
    // enough: a dip-return pair (e.g. existing {500:0, 510:1} after a
    // frame-492 final) samples the final value at both the range end
    // and the clip end while sitting at 0 across 500..509. So sample
    // every merged breakpoint in [finalFrame, clipEnd] plus the
    // endpoints — complete for scalar lanes, since interpolation
    // between two sampled breakpoints can only leave finalValue if
    // one of its endpoints already differs from it.
    const merged = mergedLaneKeys(
      existingLaneKeys(ctx.document, ctx.sequenceId, 'material', materialId, input.channel),
      keys,
    )
    if (merged.length > 0) {
      const finalFrame = keys[keys.length - 1]?.frame ?? ctx.range.startFrame
      const candidates = new Set<number>([finalFrame, ctx.range.endFrame, clip.endFrame])
      for (const key of merged) {
        if (key.frame >= finalFrame && key.frame <= clip.endFrame) candidates.add(key.frame)
      }
      for (const frame of [...candidates].sort((a, b) => a - b)) {
        let sampled: unknown = undefined
        try {
          sampled = samplePropertyLaneValue(descriptor, merged, frame)
        } catch {
          sampled = undefined
        }
        if (sampled !== finalValue) {
          push('final-state-not-held', `relay ${relayIndex + 1} (material "${materialId}") merged lane samples ${String(sampled)} at frame ${frame}, not its held final value ${finalValue}; a surviving existing key after the planned final key breaks the hold`, { targetId: materialId, frame })
          break
        }
      }
    }
    const lanePlan = planPropertyLaneKeys({
      document: ctx.document,
      sequenceId: ctx.sequenceId,
      clipEndFrame: clip.endFrame,
      range: ctx.range,
      targetKind: 'material',
      targetId: materialId,
      property: input.channel,
      defaultEasing: input.easing,
      keys,
      onConflict: input.onConflict,
      conflicts,
    })
    commands.push(...lanePlan.commands)
    tracks.push(lanePlan.track)
  })
  return { commands, tracks, sharedConsumers, conflicts }
}

// ---------------------------------------------------------------------------
// A5: animate-atmosphere
// ---------------------------------------------------------------------------

export const ATMOSPHERE_FOG_PROPERTIES = [
  'fogDensity',
  'fogHeightDensity',
  'fogClearDistance',
  'fogFarDistance',
  'fogEnabled',
] as const
export type CinematicAtmosphereProperty = (typeof ATMOSPHERE_FOG_PROPERTIES)[number]

const ATMOSPHERE_PROFILES: Readonly<Record<string, string>> = {
  'retro-density': 'fogDensity',
  'height-haze': 'fogHeightDensity',
}

const ATMOSPHERE_FIELDS = new Set([
  'scope', 'authorizeProjectSingleton', 'property', 'profile',
  'values', 'easing', 'onConflict',
])

/** Typed parameters of `animate-atmosphere` (canonical form). */
export interface AnimateAtmosphereParams {
  scope: string
  authorizeProjectSingleton: boolean
  property: string
  profile: string | null
  values: CinematicTimedValue[]
  easing: 'linear' | 'eased'
  onConflict: 'reject' | 'overwrite'
}

function parseAtmosphereParams(params: Record<string, unknown>): AnimateAtmosphereParams {
  rejectUnknownParams(params, ATMOSPHERE_FIELDS, 'animate-atmosphere')
  const easing = (params.easing ?? 'linear') as 'linear' | 'eased'
  if (easing !== 'linear' && easing !== 'eased') fail('invalid-arguments', 'easing must be linear or eased')
  if (!Array.isArray(params.values) || params.values.length < 1 || params.values.length > CINEMATIC_PLAN_MAX_VALUES) {
    fail('invalid-arguments', `values must contain 1..${CINEMATIC_PLAN_MAX_VALUES} timed values`)
  }
  const values: CinematicTimedValue[] = params.values.map((entry, index) => {
    if (!isRecord(entry)) fail('invalid-arguments', `values[${index}] must be an object`)
    for (const key of Object.keys(entry)) {
      if (!['frame', 'value', 'easing'].includes(key)) {
        fail('invalid-arguments', `values[${index}]: unknown field "${key}"`)
      }
    }
    if (!Number.isSafeInteger(entry.frame) || (entry.frame as number) < 0) {
      fail('invalid-arguments', `values[${index}].frame must be a nonnegative safe integer`)
    }
    if (!('value' in entry)) fail('invalid-arguments', `values[${index}].value is required`)
    const valueEasing = entry.easing as 'linear' | 'eased' | undefined
    if (valueEasing !== undefined && valueEasing !== 'linear' && valueEasing !== 'eased') {
      fail('invalid-arguments', `values[${index}].easing must be linear or eased`)
    }
    return {
      frame: entry.frame as number,
      value: entry.value as PropertyCommandValue,
      ...(valueEasing !== undefined ? { easing: valueEasing } : {}),
    }
  })
  const profile = params.profile === undefined || params.profile === null ? null : (params.profile as string)
  if (profile !== null && typeof profile !== 'string') {
    fail('invalid-arguments', 'profile must be a string')
  }
  const property = (params.property as string | undefined) ??
    (profile !== null ? ATMOSPHERE_PROFILES[profile] : undefined) ??
    'fogDensity'
  if (typeof property !== 'string' || property.trim().length === 0) {
    fail('invalid-arguments', 'property must be a nonblank string')
  }
  if (params.scope !== undefined && typeof params.scope !== 'string') {
    fail('invalid-arguments', 'scope must be a string')
  }
  return {
    scope: typeof params.scope === 'string' ? params.scope : 'project',
    authorizeProjectSingleton: params.authorizeProjectSingleton === true,
    property,
    profile,
    values,
    easing,
    onConflict: parseOnConflict(params),
  }
}

function planAnimateAtmosphere(ctx: CinematicOperationPlanContext): CinematicOperationExpansion {
  const input = parseAtmosphereParams(ctx.params)
  const conflicts: CinematicPlanConflict[] = []
  const push = (code: string, message: string, extra: Partial<CinematicPlanConflict> = {}): void => {
    conflicts.push({ code, message, ...extra })
  }
  const clip = ctx.document.clips.find((candidate) => candidate.id === ctx.sequenceId)
  if (clip === undefined) fail('unknown-clip', `unknown sequence clip "${ctx.sequenceId}"`)

  // Explicit authorization: this op writes a presentation singleton,
  // so it must be named as such — never an implicit global change.
  if (input.scope !== 'project') {
    if (input.scope === 'volume') {
      push('unsupported-volume-scope', 'scope "volume" is not supported by animate-atmosphere v1: local fog volume records are not part of the document model; use the authorized project-singleton ordered fog (scope "project")')
    } else {
      push('unsupported-scope', `scope "${input.scope}" is not supported; animate-atmosphere writes only the explicitly authorized project-singleton ordered fog`)
    }
  }
  if (!input.authorizeProjectSingleton) {
    push('global-change-not-authorized', 'animate-atmosphere writes the project presentation fog singleton; explicit authorization is required (authorizeProjectSingleton: true) — implicit global changes are forbidden')
  }
  // Profile gate: named profiles only; sky is deferred (3.12).
  if (input.profile !== null) {
    if (input.profile.toLowerCase().includes('sky')) {
      push('unsupported-sky-policy', `profile "${input.profile}" requests the sky background policy, whose consumer is deferred to lowpoly-modler-5pss.3.12 (no host background pass consumes it yet); refusing instead of authoring an unconsumed lane`)
    } else if (!(input.profile in ATMOSPHERE_PROFILES)) {
      push('unsupported-profile', `profile "${input.profile}" is not a supported animate-atmosphere profile (supported: ${Object.keys(ATMOSPHERE_PROFILES).join(', ')})`)
    } else if (ATMOSPHERE_PROFILES[input.profile] !== input.property) {
      push('unsupported-profile', `profile "${input.profile}" drives "${ATMOSPHERE_PROFILES[input.profile]}" but property "${input.property}" was requested; supply only the profile or the matching property`)
    }
  }
  // Property gate: density-family fog lanes only; sky controls and
  // every other presentation global reject by name.
  const isSkyProperty = input.property === 'fogBackgroundPolicy' || input.property === 'fogSkyDistance'
  if (isSkyProperty) {
    push('unsupported-sky-policy', `property "${input.property}" belongs to the sky background policy, whose consumer is deferred to lowpoly-modler-5pss.3.12; refusing to author an unconsumed sky lane`)
  } else if (!(ATMOSPHERE_FOG_PROPERTIES as readonly string[]).includes(input.property)) {
    push('unsupported-fog-control', `property "${input.property}" is not an authorized animate-atmosphere control (supported: ${ATMOSPHERE_FOG_PROPERTIES.join(', ')}); other presentation globals (ambient/directional/exposure/glow/…) are never written by this operation`)
  }
  const authoredFog = ctx.document.presentation?.orderedFog
  if (authoredFog?.backgroundPolicy === 'sky') {
    push('unsupported-sky-policy', 'the authored presentation fog already declares backgroundPolicy "sky", whose consumer is deferred to lowpoly-modler-5pss.3.12; atmosphere cues refuse to build on an unconsumed sky policy')
  }
  if (authoredFog?.enabled === false && input.property !== 'fogEnabled' && (ATMOSPHERE_FOG_PROPERTIES as readonly string[]).includes(input.property)) {
    push('fog-disabled', 'the authored presentation fog record is disabled (enabled: false); a density lane alone would have no effect — enable it with a fogEnabled cue first or author the record enabled')
  }

  const descriptor: PropertyDescriptor | undefined = (ATMOSPHERE_FOG_PROPERTIES as readonly string[]).includes(input.property)
    ? propertyDescriptorFor('project', input.property, MERGED_FOG_CINEMATIC_PROPERTY_REGISTRY)
    : undefined
  const frameCounts = new Map<number, number>()
  for (const entry of input.values) frameCounts.set(entry.frame, (frameCounts.get(entry.frame) ?? 0) + 1)
  for (const [frame, count] of frameCounts) {
    if (count > 1) push('duplicate-write', `values repeat frame ${frame} ${count} times`, { frame })
  }
  const keys: PlannedLaneKey[] = []
  for (const entry of input.values) {
    const easing = entry.easing ?? input.easing
    if (descriptor !== undefined) {
      const problem = propertyValueProblem(descriptor, entry.value)
      if (problem !== null) push('invalid-value', `frame ${entry.frame}: ${problem}`, { frame: entry.frame })
      if (easing === 'eased' && descriptor.interpolation === 'stepped') {
        push('invalid-value', `eased keys are incompatible with stepped property "${input.property}"`, { frame: entry.frame })
      }
    }
    if (entry.frame < ctx.range.startFrame || entry.frame > ctx.range.endFrame) {
      push('range-outside', `frame ${entry.frame} is outside the affected range ${ctx.range.startFrame}..${ctx.range.endFrame}`, { frame: entry.frame })
    }
    if (entry.frame > clip.endFrame) {
      push('range-outside', `frame ${entry.frame} exceeds clip "${clip.id}" endFrame ${clip.endFrame}`, { frame: entry.frame })
    }
    keys.push({ frame: entry.frame, value: entry.value, easing })
  }
  if (ctx.range.endFrame > clip.endFrame) {
    push('range-outside', `affected range end ${ctx.range.endFrame} exceeds clip "${clip.id}" endFrame ${clip.endFrame}`)
  }

  const commands: EditCommand[] = []
  const tracks: CinematicPlanTrackDiff[] = []
  if (descriptor !== undefined) {
    const lanePlan = planPropertyLaneKeys({
      document: ctx.document,
      sequenceId: ctx.sequenceId,
      clipEndFrame: clip.endFrame,
      range: ctx.range,
      targetKind: 'project',
      targetId: PROJECT_PROPERTY_TARGET_ID,
      property: input.property,
      defaultEasing: input.easing,
      keys,
      onConflict: input.onConflict,
      conflicts,
    })
    commands.push(...lanePlan.commands)
    tracks.push(lanePlan.track)
  }
  return {
    commands,
    tracks,
    sharedConsumers: [],
    conflicts,
    dependencies: [PROJECT_PROPERTY_TARGET_ID],
  }
}

function planAnimateMaterialProperty(ctx: CinematicOperationPlanContext): CinematicOperationExpansion {
  const input = parseWakeParams(ctx.params)
  const conflicts: CinematicPlanConflict[] = []
  const push = (code: string, message: string, extra: Partial<CinematicPlanConflict> = {}): void => {
    conflicts.push({ code, message, ...extra })
  }
  const clip = ctx.document.clips.find((candidate) => candidate.id === ctx.sequenceId)
  if (clip === undefined) fail('unknown-clip', `unknown sequence clip "${ctx.sequenceId}"`)
  const descriptor = propertyDescriptorFor('material', input.channel)
  if (descriptor === undefined) fail('invalid-arguments', `no M03 descriptor for material.${input.channel}`)

  // Duplicate frames inside the request are duplicate writes, never merged.
  const frameCounts = new Map<number, number>()
  for (const entry of input.values) frameCounts.set(entry.frame, (frameCounts.get(entry.frame) ?? 0) + 1)
  for (const [frame, count] of frameCounts) {
    if (count > 1) push('duplicate-write', `values repeat frame ${frame} ${count} times`, { frame })
  }
  for (const entry of input.values) {
    const problem = propertyValueProblem(descriptor, entry.value)
    if (problem !== null) {
      push('invalid-value', `frame ${entry.frame}: ${problem}`, { frame: entry.frame })
    }
    if (entry.frame < ctx.range.startFrame || entry.frame > ctx.range.endFrame) {
      push('range-outside', `frame ${entry.frame} is outside the affected range ${ctx.range.startFrame}..${ctx.range.endFrame}`, { frame: entry.frame })
    }
    if (entry.frame > clip.endFrame) {
      push('range-outside', `frame ${entry.frame} exceeds clip "${clip.id}" endFrame ${clip.endFrame}`, { frame: entry.frame })
    }
    if (entry.easing === 'eased' && descriptor.interpolation === 'stepped') {
      push('invalid-value', `eased keys are incompatible with stepped property "${input.channel}"`, { frame: entry.frame })
    }
  }
  if (ctx.range.endFrame > clip.endFrame) {
    push('range-outside', `affected range end ${ctx.range.endFrame} exceeds clip "${clip.id}" endFrame ${clip.endFrame}`)
  }

  // Material selection: explicit subset of the A1-resolved materials only.
  const resolvedMaterials = ctx.targetSet.materialIds
  let selectedMaterials: string[]
  if (input.materialIds !== null) {
    const resolved = new Set(resolvedMaterials)
    const denied = input.materialIds.filter((id) => !resolved.has(id))
    if (denied.length > 0) {
      push('denied-target', `materialIds outside the resolved binding target set: ${denied.join(', ')}`, { targetIds: denied })
    }
    selectedMaterials = input.materialIds.filter((id) => resolved.has(id))
    if (new Set(input.materialIds).size !== input.materialIds.length) {
      push('duplicate-write', 'materialIds contain duplicates', { targetIds: input.materialIds })
    }
  } else {
    selectedMaterials = [...resolvedMaterials]
  }
  if (selectedMaterials.length === 0 && conflicts.length === 0) {
    push('denied-target', 'binding target set resolves no materials to animate')
  }

  const materialsById = new Map(documentMaterials(ctx.document).map((material) => [material.id, material]))
  const consumerPartsOf = (materialId: string): string[] =>
    ctx.document.parts
      .filter((part) => part.mesh.faces.some((face) => face.materialId === materialId))
      .map((part) => part.id)
  // Accepted consumers: the affected set itself plus descendants of
  // the explicit subjects/targets (a group subject's materials live
  // on its descendant parts) plus caller-named consumer parts.
  // Owners are not descendant roots (B3): bindings derive materials
  // from subjects+targets only, so owner siblings stay outside.
  const acceptedConsumers = new Set<string>([
    ...ctx.targetSet.affectedNodeIds,
    ...descendantOrSelfNodeIds(ctx.document, [
      ...ctx.targetSet.subjectNodeIds,
      ...ctx.targetSet.targetNodeIds,
    ]),
    ...input.consumerPartIds,
  ])
  const sharedConsumers: CinematicPlanSharedConsumer[] = []
  for (const materialId of selectedMaterials) {
    const consumers = consumerPartsOf(materialId)
    const outside = consumers.filter((partId) => !acceptedConsumers.has(partId))
    sharedConsumers.push({
      materialId,
      consumerPartIds: consumers,
      outsideSelectionPartIds: outside,
      accepted: outside.length === 0 || input.allowSharedConsumers,
    })
    if (outside.length > 0 && !input.allowSharedConsumers) {
      push(
        'shared-consumer-outside-selection',
        `material "${materialId}" is also consumed by parts outside the explicit selection: ${outside.join(', ')}`,
        { targetId: materialId, targetIds: outside },
      )
    }
    const material = materialsById.get(materialId)
    if (input.channel === 'opacity' && material?.alphaMode === 'OPAQUE') {
      push('invalid-value', `material "${materialId}" declares alphaMode OPAQUE; opacity lanes are ignored on opaque materials`, { targetId: materialId })
    }
    for (const partId of consumers) {
      if (ctx.lockedPartIds.has(partId)) {
        push('locked-target', `material "${materialId}" consumer part "${partId}" is locked`, { targetId: materialId, targetIds: [partId] })
      }
    }
  }
  for (const partId of ctx.targetSet.subjectNodeIds) {
    if (ctx.lockedPartIds.has(partId)) {
      push('locked-target', `subject part "${partId}" is locked`, { targetIds: [partId] })
    }
  }

  // Per-lane inserts/overwrites against current M03 lanes.
  const sortedValues = [...input.values].sort((a, b) => a.frame - b.frame)
  const lanes = (clip.propertyTracks ?? [])
  const commands: EditCommand[] = []
  const tracks: CinematicPlanTrackDiff[] = []
  for (const materialId of selectedMaterials) {
    const lane = lanes.find(
      (candidate) => candidate.targetKind === 'material' && candidate.targetId === materialId && candidate.property === input.channel,
    )
    const existingByFrame = new Map((lane?.keys ?? []).map((key) => [key.frame, key]))
    const inserts: number[] = []
    const overwrites: number[] = []
    const unchanged: number[] = []
    for (const entry of sortedValues) {
      const existing = existingByFrame.get(entry.frame)
      const easing = entry.easing ?? input.easing
      if (existing === undefined) {
        inserts.push(entry.frame)
      } else if (valuesEqual(existing.value, entry.value) && (existing.easing ?? input.easing) === easing) {
        unchanged.push(entry.frame)
      } else {
        overwrites.push(entry.frame)
        if (input.onConflict === 'reject') {
          push('key-conflict', `material "${materialId}" property "${input.channel}" already has a different key at frame ${entry.frame}`, { targetId: materialId, frame: entry.frame })
        }
      }
      commands.push({
        type: 'set-property-key',
        clipId: ctx.sequenceId,
        targetKind: 'material',
        targetId: materialId,
        property: input.channel,
        frame: entry.frame,
        value: entry.value,
        easing,
      } as EditCommand)
    }
    const laneKeyCount = (lane?.keys.length ?? 0) + inserts.length
    if (laneKeyCount > CINEMATIC_PLAN_MAX_KEYS_PER_LANE) {
      push('cap-overflow', `material "${materialId}" lane would hold ${laneKeyCount} keys, cap ${CINEMATIC_PLAN_MAX_KEYS_PER_LANE}`, { targetId: materialId })
    }
    tracks.push({
      targetKind: 'material',
      targetId: materialId,
      property: input.channel,
      inserts,
      overwrites,
      unchanged,
      removals: [],
      existingKeyCount: lane?.keys.length ?? 0,
    })
  }
  return { commands, tracks, sharedConsumers, conflicts }
}

/**
 * The A4/A5 catalog registered up front. `animate-material-property`,
 * `attach-spotlight`, `create-light-flicker` and `animate-atmosphere`
 * carry executable planners (A3 + A5); the remaining A4 entries and
 * the surface proposal advertise honestly as unavailable so clients
 * never improvise writes.
 */
export const CINEMATIC_OPERATIONS: readonly CinematicOperationDefinition[] = [
  {
    name: 'animate-material-property',
    version: 1,
    ownerRole: 'sequence-director',
    authorizedRoles: ['sequence-director'],
    commandTypes: ['set-property-key', 'replace-property-keys', 'delete-property-key', 'delete-property-track'],
    available: true,
    unavailableReason: null,
    summary: 'Wake/ramp cue: timed M03 material property keys on explicit A1-resolved consumers.',
    plan: planAnimateMaterialProperty,
  },
  {
    name: 'create-flight-path',
    version: 1,
    ownerRole: 'animation',
    authorizedRoles: ['animation'],
    commandTypes: ['create-clip', 'set-key'],
    available: false,
    unavailableReason: 'recipe-not-landed (A4)',
    summary: 'Editable subject flight path and constraint keys.',
    plan: null,
  },
  {
    name: 'bind-camera-to-subject',
    version: 1,
    ownerRole: 'cinematographer',
    authorizedRoles: ['cinematographer'],
    commandTypes: ['set-key'],
    available: false,
    unavailableReason: 'recipe-not-landed (A4)',
    summary: 'Chase/shoulder camera rig bound to a subject with blend interval.',
    plan: null,
  },
  {
    name: 'retime-sequence',
    version: 1,
    ownerRole: 'sequence-director',
    authorizedRoles: ['sequence-director'],
    commandTypes: ['move-key', 'set-key'],
    available: false,
    unavailableReason: 'recipe-not-landed (A4)',
    summary: 'Ripple retiming of a beat range across linked cues and lanes.',
    plan: null,
  },
  {
    name: 'attach-spotlight',
    version: 1,
    ownerRole: 'sequence-director',
    authorizedRoles: ['sequence-director'],
    commandTypes: ['create-lamp', 'patch-lamp', 'attach-lamp', 'aim-lamp', 'set-property-key'],
    available: true,
    unavailableReason: null,
    summary: 'Parent a real spotlight (existing or explicitly created) to a socket with aim/cone/range, beam validated at entry/mid/departure samples and intensity gated to zero before the cue.',
    plan: planAttachSpotlight,
  },
  {
    name: 'create-light-flicker',
    version: 1,
    ownerRole: 'sequence-director',
    authorizedRoles: ['sequence-director'],
    commandTypes: ['set-property-key'],
    available: true,
    unavailableReason: null,
    summary: 'Seeded seek-stable relay flicker envelope with stagger, ending in a held final state across an explicit relay set.',
    plan: planCreateLightFlicker,
  },
  {
    name: 'animate-atmosphere',
    version: 1,
    ownerRole: 'sequence-director',
    authorizedRoles: ['sequence-director'],
    commandTypes: ['set-property-key'],
    available: true,
    unavailableReason: null,
    summary: 'Explicitly authorized project-singleton ordered-fog density cue, independent of global illumination; sky policy and volume scope reject by name.',
    plan: planAnimateAtmosphere,
  },
  {
    name: 'generate-surface-details',
    version: 1,
    ownerRole: 'geometry',
    authorizedRoles: ['geometry', 'surface'],
    commandTypes: [],
    available: false,
    unavailableReason: 'proposal-only; geometry/surface owners author surface work (A5)',
    summary: 'Bounded surface-detail proposal handed to geometry/surface owners.',
    plan: null,
  },
]

export function listCinematicOperations(): CinematicOperationInfo[] {
  return CINEMATIC_OPERATIONS.map(({ plan: _plan, ...info }) => ({ ...info, authorizedRoles: [...info.authorizedRoles], commandTypes: [...info.commandTypes] }))
}

export function getCinematicOperation(name: string, version?: number): CinematicOperationDefinition {
  const definition = CINEMATIC_OPERATIONS.find((candidate) => candidate.name === name && (version === undefined || candidate.version === version))
  if (definition === undefined) {
    fail('unknown-operation', `unknown cinematic operation "${name}"${version !== undefined ? ` v${version}` : ''}`)
  }
  return definition
}

// ---------------------------------------------------------------------------
// Request / plan / diff shapes
// ---------------------------------------------------------------------------

export interface CinematicPlanRequestInput {
  generation: string
  revision: number
  sequenceId: string
  operation: string
  operationVersion?: number
  /** Requesting role; defaults to `sequence-director`. */
  role?: string
  // Explicit A1 binding selector (subjects resolve through A1).
  nodeIds?: string[]
  semanticId?: string
  cueId?: string
  ownerId?: string
  targetId?: string
  /** Annotation `role` filter (distinct from the requesting role). */
  subjectRole?: string
  range?: { startFrame: number; endFrame: number }
  params: Record<string, unknown>
}

/** Canonical request with every default resolved exactly once. */
export interface ResolvedCinematicPlanRequest {
  generation: string
  revision: number
  sequenceId: string
  operation: string
  operationVersion: number
  role: string
  nodeIds: string[] | null
  semanticId: string | null
  cueId: string | null
  ownerId: string | null
  targetId: string | null
  subjectRole: string | null
  range: { startFrame: number; endFrame: number }
  params: Record<string, unknown>
}

export interface CinematicPlanConflict {
  code: string
  message: string
  targetId?: string
  targetIds?: string[]
  frame?: number
}

export interface CinematicPlanTrackDiff {
  targetKind: string
  targetId: string
  property: string
  inserts: number[]
  overwrites: number[]
  unchanged: number[]
  removals: number[]
  existingKeyCount: number
}

export interface CinematicPlanSharedConsumer {
  materialId: string
  consumerPartIds: string[]
  outsideSelectionPartIds: string[]
  accepted: boolean
}

export interface CinematicPlanOutOfScopeProposal {
  operation: string
  ownerRole: string
  requestingRole: string
  authorizedRoles: string[]
}

export interface CinematicPlanSplit {
  index: number
  materialIds: string[]
  /**
   * Frame-axis subset when splits partition timed values instead of
   * materials (single/few materials with >64 values). Absent on
   * material-axis splits, which carry all values for their materials.
   */
  frames?: number[]
  commandCount: number
  /** Independent precondition every split replan must satisfy fresh. */
  preconditions: {
    generation: string
    sequenceId: string
    operation: string
    operationVersion: number
    targetDigest: string
  }
}

export interface CinematicPlanDiff {
  beats: Array<{ cueId: string | null; startFrame: number; endFrame: number }>
  dependencies: string[]
  tracks: CinematicPlanTrackDiff[]
  insertCount: number
  overwriteCount: number
  removalCount: number
  sharedConsumers: CinematicPlanSharedConsumer[]
  outOfScopeProposals: CinematicPlanOutOfScopeProposal[]
  limits: {
    commandCount: number
    maxCommands: number
    keyCount: number
    maxKeysPerLane: number
  }
  conflicts: CinematicPlanConflict[]
}

export type CinematicPlanStatus = 'ready' | 'blocked' | 'oversized'

export interface CinematicPlan {
  kind: 'cinematic-plan'
  /** Short-lived handle bound to digest+generation+revision. */
  handle: string
  digest: string
  status: CinematicPlanStatus
  generation: string
  revision: number
  sequenceId: string
  operation: string
  operationVersion: number
  role: string
  ownerRole: string
  request: ResolvedCinematicPlanRequest
  targetSet: {
    subjectNodeIds: string[]
    targetNodeIds: string[]
    ownerNodeIds: string[]
    materialIds: string[]
    materialConsumerPartIds: string[]
    affectedNodeIds: string[]
  }
  diff: CinematicPlanDiff
  /** Expanded native commands; empty unless status is `ready`. */
  commands: EditCommand[]
  costs: { commandCount: number; keyCount: number; laneCount: number; materialCount: number }
  splits: CinematicPlanSplit[]
}

export interface CinematicPlanOptions {
  lockedPartIds?: Iterable<string>
  signal?: AbortSignal
  isCurrent?: () => boolean
}

function validateRequestShell(input: CinematicPlanRequestInput): void {
  if (!isRecord(input)) fail('invalid-arguments', 'plan request must be an object')
  if (typeof input.generation !== 'string' || input.generation.length === 0) {
    fail('invalid-arguments', 'generation must be a nonempty string (project generation token)')
  }
  if (!Number.isSafeInteger(input.revision) || input.revision < 0) {
    fail('invalid-arguments', 'revision must be a nonnegative safe integer')
  }
  if (!isStableId(input.sequenceId)) fail('invalid-arguments', 'sequenceId must be a stable id')
  if (!isStableId(input.operation)) fail('invalid-arguments', 'operation must be a stable id')
  if (input.operationVersion !== undefined && (!Number.isSafeInteger(input.operationVersion) || input.operationVersion < 1)) {
    fail('invalid-arguments', 'operationVersion must be a positive safe integer')
  }
  if (input.role !== undefined && (typeof input.role !== 'string' || input.role.trim().length === 0 || [...input.role].length > 120)) {
    fail('invalid-arguments', 'role must be nonblank text of at most 120 code points')
  }
  for (const field of ['semanticId', 'cueId', 'ownerId', 'targetId'] as const) {
    if (input[field] !== undefined && !isStableId(input[field])) {
      fail('invalid-arguments', `${field} must be a stable id`)
    }
  }
  if (input.subjectRole !== undefined && (typeof input.subjectRole !== 'string' || input.subjectRole.trim().length === 0 || [...input.subjectRole].length > 120)) {
    fail('invalid-arguments', 'subjectRole must be nonblank text of at most 120 code points')
  }
  if (input.range !== undefined) {
    if (!isRecord(input.range) || !Number.isSafeInteger(input.range.startFrame) || !Number.isSafeInteger(input.range.endFrame)
      || (input.range.startFrame as number) < 0 || (input.range.endFrame as number) < (input.range.startFrame as number)) {
      fail('invalid-arguments', 'range must be {startFrame,endFrame} safe integers with endFrame >= startFrame >= 0')
    }
  }
  if (!isRecord(input.params)) fail('invalid-arguments', 'params must be a typed object record')
}

function bindingErrorToPlanner(error: CinematicBindingsError): CinematicPlannerError {
  const map: Record<string, CinematicPlannerErrorCode> = {
    'invalid-arguments': 'invalid-arguments',
    'invalid-annotation': 'invalid-annotation',
    'stale-revision': 'stale-revision',
    cancelled: 'cancelled',
    'unknown-node': 'unknown-node',
    'unknown-clip': 'unknown-clip',
    'no-matches': 'no-matches',
    ambiguous: 'ambiguous',
    'selection-not-matched': 'selection-not-matched',
    'unresolved-reference': 'unresolved-reference',
  }
  return new CinematicPlannerError(map[error.code] ?? 'invalid-arguments', error.message)
}

/**
 * Resolve defaults once and validate the request shell + typed params
 * shape against the registry recipe. Range defaults derive from the
 * timed values for `animate-material-property`.
 */
export function resolveCinematicPlanRequest(
  document: ProjectDocument,
  input: CinematicPlanRequestInput,
): { request: ResolvedCinematicPlanRequest; definition: CinematicOperationDefinition } {
  validateRequestShell(input)
  const definition = getCinematicOperation(input.operation, input.operationVersion)
  if (!definition.available || definition.plan === null) {
    fail('operation-unavailable', `cinematic operation "${definition.name}" v${definition.version} is not available: ${definition.unavailableReason ?? 'no planner'}`)
  }
  let range = input.range !== undefined
    ? { startFrame: input.range.startFrame, endFrame: input.range.endFrame }
    : null
  const clipForRange = (): { endFrame: number } => {
    const clip = document.clips.find((candidate) => candidate.id === input.sequenceId)
    if (clip === undefined) fail('unknown-clip', `unknown sequence clip "${input.sequenceId}"`)
    return clip
  }
  if (definition.name === 'animate-material-property') {
    const wake = parseWakeParams(input.params)
    if (range === null) {
      const frames = wake.values.map((entry) => entry.frame)
      range = { startFrame: Math.min(...frames), endFrame: Math.max(...frames) }
    }
  } else if (definition.name === 'attach-spotlight') {
    // Validate the params shape now (range-dependent defaults below);
    // a missing range spans cue frame (or frame 0) to the clip end.
    const peek = parseAttachSpotlightParams(input.params, range ?? { startFrame: 0, endFrame: 0 })
    void peek
    if (range === null) {
      const cue = Number.isSafeInteger(input.params.cueFrame) ? (input.params.cueFrame as number) : 0
      range = { startFrame: cue, endFrame: clipForRange().endFrame }
    }
  } else if (definition.name === 'create-light-flicker') {
    parseLightFlickerParams(input.params)
    if (range === null) {
      const start = Number.isSafeInteger(input.params.startFrame) ? (input.params.startFrame as number) : 0
      range = { startFrame: start > 0 ? start - 1 : 0, endFrame: clipForRange().endFrame }
    }
  } else if (definition.name === 'animate-atmosphere') {
    const atmosphere = parseAtmosphereParams(input.params)
    if (range === null) {
      const frames = atmosphere.values.map((entry) => entry.frame)
      range = { startFrame: Math.min(...frames), endFrame: Math.max(...frames) }
    }
  }
  if (range === null) fail('invalid-arguments', 'range is required for this operation')
  // Canonical params: defaults materialized so digest/equality are
  // independent of which spellings the caller omitted.
  let canonicalParams = input.params
  if (definition.name === 'animate-material-property') {
    const wake = parseWakeParams(input.params)
    canonicalParams = {
      channel: wake.channel,
      easing: wake.easing,
      onConflict: wake.onConflict,
      allowSharedConsumers: wake.allowSharedConsumers,
      values: wake.values.map((entry) => ({
        frame: entry.frame,
        value: entry.value,
        easing: entry.easing ?? wake.easing,
      })),
      ...(wake.materialIds !== null ? { materialIds: [...wake.materialIds] } : {}),
      ...(input.params.consumerPartIds !== undefined ? { consumerPartIds: [...wake.consumerPartIds] } : {}),
    }
  } else if (definition.name === 'attach-spotlight') {
    const spot = parseAttachSpotlightParams(input.params, range)
    canonicalParams = { ...spot, localPosition: spot.localPosition, aimOffset: spot.aimOffset, color: spot.color }
  } else if (definition.name === 'create-light-flicker') {
    const flicker = parseLightFlickerParams(input.params)
    canonicalParams = {
      channel: flicker.channel,
      startFrame: flicker.startFrame,
      staggerFrames: flicker.staggerFrames,
      durationFrames: flicker.durationFrames,
      seed: flicker.seed,
      onValue: flicker.onValue,
      offValue: flicker.offValue,
      finalState: flicker.finalState,
      easing: flicker.easing,
      onConflict: flicker.onConflict,
      allowSharedConsumers: flicker.allowSharedConsumers,
      ...(flicker.materialIds !== null ? { materialIds: [...flicker.materialIds] } : {}),
      ...(input.params.consumerPartIds !== undefined ? { consumerPartIds: [...flicker.consumerPartIds] } : {}),
    }
  } else if (definition.name === 'animate-atmosphere') {
    const atmosphere = parseAtmosphereParams(input.params)
    canonicalParams = {
      scope: atmosphere.scope,
      authorizeProjectSingleton: atmosphere.authorizeProjectSingleton,
      property: atmosphere.property,
      profile: atmosphere.profile,
      easing: atmosphere.easing,
      onConflict: atmosphere.onConflict,
      values: atmosphere.values.map((entry) => ({
        frame: entry.frame,
        value: entry.value,
        easing: entry.easing ?? atmosphere.easing,
      })),
    }
  }
  const request: ResolvedCinematicPlanRequest = {
    generation: input.generation,
    revision: input.revision,
    sequenceId: input.sequenceId,
    operation: definition.name,
    operationVersion: definition.version,
    role: input.role ?? 'sequence-director',
    nodeIds: input.nodeIds !== undefined ? checkIdList(input.nodeIds, 'nodeIds') : null,
    semanticId: input.semanticId ?? null,
    cueId: input.cueId ?? null,
    ownerId: input.ownerId ?? null,
    targetId: input.targetId ?? null,
    subjectRole: input.subjectRole ?? null,
    range,
    params: canonicalParams,
  }
  return { request, definition }
}

/**
 * Deterministic pure planner: same document + generation + revision +
 * request always yields the same digest, diff and expansion (editor/
 * helper parity). Conflicts and cap overflow are reported in the diff
 * with status `blocked`/`oversized` and no executable commands; stale
 * generation/revision, unknown or unavailable operations and binding
 * failures throw {@link CinematicPlannerError} before any plan exists.
 */
export function planCinematicOperation(
  document: ProjectDocument,
  revision: number,
  generation: string,
  input: CinematicPlanRequestInput,
  options: CinematicPlanOptions = {},
): CinematicPlan {
  if (options.signal?.aborted) fail('cancelled', 'cinematic planning cancelled')
  if (options.isCurrent !== undefined && !options.isCurrent()) fail('stale-revision', 'planning is stale (generation moved on)')
  if (!Number.isSafeInteger(revision) || revision < 0) fail('invalid-arguments', 'revision must be a nonnegative safe integer')
  if (typeof generation !== 'string' || generation.length === 0) fail('invalid-arguments', 'generation must be a nonempty string')
  const { request, definition } = resolveCinematicPlanRequest(document, input)
  if (request.generation !== generation) {
    fail('stale-generation', `stale generation: plan targets "${request.generation}", current "${generation}"; inspect freshly before replanning`)
  }
  if (request.revision !== revision) {
    fail('stale-revision', `stale revision: expected ${request.revision}, current ${revision}; inspect freshly before replanning`)
  }
  const clip = document.clips.find((candidate) => candidate.id === request.sequenceId)
  if (clip === undefined) fail('unknown-clip', `unknown sequence clip "${request.sequenceId}"`)

  // `animate-atmosphere` targets the project fog singleton and needs
  // no node subjects: with no binding selector at all it resolves an
  // explicitly empty target set (any selector supplied is still
  // resolved and validated normally).
  const hasBindingSelector =
    request.nodeIds !== null || request.semanticId !== null || request.cueId !== null ||
    request.ownerId !== null || request.targetId !== null || request.subjectRole !== null
  let targetSet: CinematicBindingTargetSet
  if (request.operation === 'animate-atmosphere' && !hasBindingSelector) {
    if (options.signal?.aborted) fail('cancelled', 'cinematic planning cancelled')
    targetSet = {
      revision,
      subjectNodeIds: [],
      explicitNodeIds: null,
      targetNodeIds: [],
      ownerNodeIds: [],
      cueIds: [],
      unresolvedReferences: [],
      ambiguousNodeIds: [],
      cycles: [],
      materialIds: [],
      materialConsumerPartIds: [],
      affectedNodeIds: [],
    }
  } else try {
    targetSet = resolveCinematicBindingTargetSet(document, revision, {
      ...(request.nodeIds !== null ? { nodeIds: request.nodeIds } : {}),
      ...(request.semanticId !== null ? { semanticId: request.semanticId } : {}),
      ...(request.cueId !== null ? { cueId: request.cueId } : {}),
      ...(request.ownerId !== null ? { ownerId: request.ownerId } : {}),
      ...(request.targetId !== null ? { targetId: request.targetId } : {}),
      ...(request.subjectRole !== null ? { role: request.subjectRole } : {}),
      sequenceId: request.sequenceId,
      requireResolved: true,
      expectedRevision: revision,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.isCurrent !== undefined ? { isCurrent: options.isCurrent } : {}),
    })
  } catch (error) {
    if (error instanceof CinematicBindingsError) throw bindingErrorToPlanner(error)
    throw error
  }

  const expansion = definition.plan!({
    document,
    revision,
    sequenceId: request.sequenceId,
    targetSet,
    params: request.params,
    range: request.range,
    lockedPartIds: new Set(options.lockedPartIds ?? []),
  })

  const conflicts = [...expansion.conflicts]
  // Native schema parity: the full would-be expansion must validate.
  if (expansion.commands.length > 0 && expansion.commands.length <= CINEMATIC_PLAN_MAX_COMMANDS) {
    const issues = validateEditBatch({ dslVersion: 1, baseRevision: revision, commands: expansion.commands })
    for (const issue of issues) {
      conflicts.push({ code: 'invalid-batch', message: issue.message })
    }
  }

  const commandCount = expansion.commands.length
  const keyCount = expansion.tracks.reduce((sum, track) => sum + track.inserts.length + track.overwrites.length + track.unchanged.length, 0)
  const oversized = commandCount > CINEMATIC_PLAN_MAX_COMMANDS
  const targetDigest = cinematicDigest({
    subjectNodeIds: targetSet.subjectNodeIds,
    targetNodeIds: targetSet.targetNodeIds,
    materialIds: targetSet.materialIds,
    affectedNodeIds: targetSet.affectedNodeIds,
  })
  const splits: CinematicPlanSplit[] = []
  if (oversized && request.operation !== 'animate-material-property') {
    // Generic A5 splits: partition tracks greedily by their measured
    // per-track command counts; a single track over the cap splits
    // along its planned frames.
    const preconditions = {
      generation: request.generation,
      sequenceId: request.sequenceId,
      operation: request.operation,
      operationVersion: request.operationVersion,
      targetDigest,
    }
    const perTrack = expansion.tracks.map((track) => ({
      targetId: track.targetId,
      count: track.inserts.length + track.overwrites.length + track.unchanged.length,
      frames: [...track.inserts, ...track.overwrites, ...track.unchanged].sort((a, b) => a - b),
    }))
    let index = 0
    let chunk: string[] = []
    let chunkCount = 0
    const flush = (): void => {
      if (chunk.length === 0) return
      splits.push({ index, materialIds: [...chunk], commandCount: chunkCount, preconditions })
      index += 1
      chunk = []
      chunkCount = 0
    }
    for (const track of perTrack) {
      if (track.count > CINEMATIC_PLAN_MAX_COMMANDS) {
        flush()
        for (let start = 0; start < track.frames.length; start += CINEMATIC_PLAN_MAX_COMMANDS) {
          const frames = track.frames.slice(start, start + CINEMATIC_PLAN_MAX_COMMANDS)
          splits.push({ index, materialIds: [track.targetId], frames, commandCount: frames.length, preconditions })
          index += 1
        }
        continue
      }
      if (chunkCount + track.count > CINEMATIC_PLAN_MAX_COMMANDS) flush()
      chunk.push(track.targetId)
      chunkCount += track.count
    }
    flush()
  } else if (oversized) {
    const valuesPerMaterial = (request.params.values as unknown[]).length
    const selected = expansion.tracks.map((track) => track.targetId)
    const preconditions = {
      generation: request.generation,
      sequenceId: request.sequenceId,
      operation: request.operation,
      operationVersion: request.operationVersion,
      targetDigest,
    }
    if (valuesPerMaterial > CINEMATIC_PLAN_MAX_COMMANDS) {
      // Frame-axis splits: too many timed values per material for the
      // material axis alone. Each split replans with its frame subset
      // across all selected materials (framesPerSplit × materials ≤ cap).
      const frames = (request.params.values as Array<{ frame: number }>).map((entry) => entry.frame)
      const framesPerSplit = Math.max(1, Math.floor(CINEMATIC_PLAN_MAX_COMMANDS / Math.max(1, selected.length)))
      for (let start = 0, index = 0; start < frames.length; start += framesPerSplit, index += 1) {
        const chunk = frames.slice(start, start + framesPerSplit)
        splits.push({
          index,
          materialIds: [...selected],
          frames: chunk,
          commandCount: selected.length * chunk.length,
          preconditions,
        })
      }
    } else {
      const perSplitMaterials = Math.max(1, Math.floor(CINEMATIC_PLAN_MAX_COMMANDS / Math.max(1, valuesPerMaterial)))
      for (let start = 0, index = 0; start < selected.length; start += perSplitMaterials, index += 1) {
        const materialIds = selected.slice(start, start + perSplitMaterials)
        splits.push({
          index,
          materialIds,
          commandCount: materialIds.length * valuesPerMaterial,
          preconditions,
        })
      }
    }
  }

  const status: CinematicPlanStatus = conflicts.length > 0 ? 'blocked' : oversized ? 'oversized' : 'ready'
  const commands = status === 'ready' ? expansion.commands : []
  const digest = cinematicDigest({ request, targetSetDigest: targetDigest, status, commandCount, conflicts: conflicts.map((c) => c.code) })
  const plan: CinematicPlan = {
    kind: 'cinematic-plan',
    handle: `cinematic-plan-${digest}`,
    digest,
    status,
    generation: request.generation,
    revision,
    sequenceId: request.sequenceId,
    operation: request.operation,
    operationVersion: request.operationVersion,
    role: request.role,
    ownerRole: definition.ownerRole,
    request,
    targetSet: {
      subjectNodeIds: targetSet.subjectNodeIds,
      targetNodeIds: targetSet.targetNodeIds,
      ownerNodeIds: targetSet.ownerNodeIds,
      materialIds: targetSet.materialIds,
      materialConsumerPartIds: targetSet.materialConsumerPartIds,
      affectedNodeIds: targetSet.affectedNodeIds,
    },
    diff: {
      beats: (targetSet.cueIds.length > 0 ? targetSet.cueIds : [null]).map((cueId) => ({
        cueId,
        startFrame: request.range.startFrame,
        endFrame: request.range.endFrame,
      })),
      dependencies: distinctInOrder([
        request.sequenceId,
        ...targetSet.ownerNodeIds,
        ...targetSet.materialIds,
        ...targetSet.cueIds,
        ...(expansion.dependencies ?? []),
      ]),
      tracks: expansion.tracks,
      insertCount: expansion.tracks.reduce((sum, track) => sum + track.inserts.length, 0),
      overwriteCount: expansion.tracks.reduce((sum, track) => sum + track.overwrites.length, 0),
      removalCount: expansion.tracks.reduce((sum, track) => sum + track.removals.length, 0),
      sharedConsumers: expansion.sharedConsumers,
      outOfScopeProposals: definition.authorizedRoles.includes(request.role)
        ? []
        : [{
            operation: definition.name,
            ownerRole: definition.ownerRole,
            requestingRole: request.role,
            authorizedRoles: [...definition.authorizedRoles],
          }],
      limits: {
        commandCount,
        maxCommands: CINEMATIC_PLAN_MAX_COMMANDS,
        keyCount,
        maxKeysPerLane: CINEMATIC_PLAN_MAX_KEYS_PER_LANE,
      },
      conflicts,
    },
    commands,
    costs: {
      commandCount,
      keyCount,
      laneCount: expansion.tracks.length,
      materialCount: expansion.tracks.length,
    },
    splits,
  }
  return plan
}

// ---------------------------------------------------------------------------
// Expansion validation (execution-time permission/denial contract)
// ---------------------------------------------------------------------------

export interface CinematicExpansionIssue {
  code: 'denied-command' | 'denied-nested-command' | 'denied-target' | 'denied-property'
  message: string
  path: string
}

/**
 * Validate every expanded command (including nested shapes) against the
 * operation allowlist and the plan's pinned target set. Anything the
 * recipe did not authorize — raw batches, file/export/global shapes,
 * nested commands, foreign targets — is denied here, before any write.
 */
export function validateCinematicCommandExpansion(
  commands: readonly unknown[],
  definition: CinematicOperationDefinition,
  plan: Pick<CinematicPlan, 'sequenceId' | 'targetSet' | 'request'>,
): CinematicExpansionIssue[] {
  const issues: CinematicExpansionIssue[] = []
  const allowedTypes = new Set(definition.commandTypes)
  const flickerMaterials = Array.isArray(plan.request.params.materialIds)
    ? new Set(plan.request.params.materialIds as string[])
    : null
  const allowedMaterials = flickerMaterials ?? new Set(plan.targetSet.materialIds)
  const isLampCommand = (type: string): boolean =>
    type === 'create-lamp' || type === 'patch-lamp' || type === 'attach-lamp' || type === 'aim-lamp'
  const expectedProperty =
    definition.name === 'animate-material-property' || definition.name === 'create-light-flicker'
      ? ((plan.request.params.channel as string | undefined) ?? 'emissiveStrength')
      : definition.name === 'animate-atmosphere'
        ? ((plan.request.params.property as string | undefined) ?? 'fogDensity')
        : definition.name === 'attach-spotlight'
          ? 'intensity'
          : null
  const pinnedLampId = typeof plan.request.params.lampId === 'string' ? plan.request.params.lampId : null
  const pinnedSocket = typeof plan.request.params.socketNodeId === 'string' ? plan.request.params.socketNodeId : null
  const pinnedAim = typeof plan.request.params.aimTargetNodeId === 'string' ? plan.request.params.aimTargetNodeId : null
  const walk = (value: unknown, path: string): void => {
    if (Array.isArray(value)) {
      value.forEach((entry, index) => walk(entry, `${path}[${index}]`))
      return
    }
    if (!isRecord(value)) return
    if (typeof value.type === 'string') {
      issues.push({
        code: 'denied-nested-command',
        message: `nested command of type "${value.type}" at ${path} is denied; expansions are flat native commands`,
        path,
      })
      return
    }
    for (const [key, entry] of Object.entries(value)) walk(entry, `${path}.${key}`)
  }
  commands.forEach((command, index) => {
    const path = `commands[${index}]`
    if (!isRecord(command)) {
      issues.push({ code: 'denied-command', message: `${path} must be a command object`, path })
      return
    }
    if ('commands' in command || 'chunks' in command) {
      issues.push({ code: 'denied-command', message: `${path} carries a raw nested batch; denied`, path })
      return
    }
    const type = command.type
    if (typeof type !== 'string' || !allowedTypes.has(type)) {
      issues.push({
        code: 'denied-command',
        message: `${path} type "${String(type)}" is not in the ${definition.name} allowlist (${[...allowedTypes].join(', ') || 'none'}); raw batches, globals, file and export commands are denied`,
        path,
      })
      return
    }
    walk(Object.fromEntries(Object.entries(command).filter(([key]) => key !== 'type')), path)
    // Lamp commands carry no clipId: pin them to the planned lamp,
    // socket and aim instead (attach-spotlight only; every other op
    // already denied lamp types via the allowlist above).
    if (isLampCommand(type)) {
      if (pinnedLampId === null || command.lampId !== pinnedLampId) {
        issues.push({ code: 'denied-target', message: `${path} lamp "${String(command.lampId)}" is not the plan-pinned lamp "${String(pinnedLampId)}"`, path })
      }
      if (type === 'create-lamp') {
        if (command.kind !== 'spot') {
          issues.push({ code: 'denied-target', message: `${path} create-lamp kind "${String(command.kind)}" is not the pinned spot kind`, path })
        }
        if (pinnedSocket === null || (command.parentNodeId ?? null) !== pinnedSocket) {
          issues.push({ code: 'denied-target', message: `${path} parentNodeId "${String(command.parentNodeId)}" is not the plan-pinned socket "${String(pinnedSocket)}"`, path })
        }
      }
      if (type === 'attach-lamp' && (pinnedSocket === null || (command.parentNodeId ?? null) !== pinnedSocket)) {
        issues.push({ code: 'denied-target', message: `${path} parentNodeId "${String(command.parentNodeId)}" is not the plan-pinned socket "${String(pinnedSocket)}"`, path })
      }
      if ('aimTargetNodeId' in command && command.aimTargetNodeId !== null && command.aimTargetNodeId !== pinnedAim) {
        issues.push({ code: 'denied-target', message: `${path} aimTargetNodeId "${String(command.aimTargetNodeId)}" is not the plan-pinned aim target "${String(pinnedAim)}"`, path })
      }
      return
    }
    if (command.clipId !== plan.sequenceId) {
      issues.push({ code: 'denied-target', message: `${path} targets clip "${String(command.clipId)}", plan pins "${plan.sequenceId}"`, path })
      return
    }
    if (type === 'set-property-key' || type === 'replace-property-keys' || type === 'delete-property-key' || type === 'delete-property-track') {
      if (definition.name === 'animate-atmosphere') {
        if (command.targetKind !== 'project' || command.targetId !== PROJECT_PROPERTY_TARGET_ID) {
          issues.push({ code: 'denied-target', message: `${path} target "${String(command.targetKind)}:${String(command.targetId)}" is not the authorized project fog singleton`, path })
        }
      } else if (definition.name === 'attach-spotlight') {
        if (command.targetKind !== 'light' || command.targetId !== pinnedLampId) {
          issues.push({ code: 'denied-target', message: `${path} target "${String(command.targetKind)}:${String(command.targetId)}" is not the plan-pinned spotlight lamp "${String(pinnedLampId)}"`, path })
        }
      } else if (command.targetKind !== 'material' || typeof command.targetId !== 'string' || !allowedMaterials.has(command.targetId)) {
        issues.push({ code: 'denied-target', message: `${path} target "${String(command.targetId)}" is outside the plan material target set`, path })
      }
      if (expectedProperty !== null && command.property !== expectedProperty) {
        issues.push({ code: 'denied-property', message: `${path} property "${String(command.property)}" differs from pinned channel "${expectedProperty}"`, path })
      }
    }
  })
  return issues
}

// ---------------------------------------------------------------------------
// Store (short-lived, in-memory only; no persisted second scene)
// ---------------------------------------------------------------------------

export type CinematicPlanRecordState = 'planned' | 'executed' | 'cancelled' | 'uncertain' | 'executing'

export interface CinematicPlanRecord {
  handle: string
  digest: string
  generation: string
  revision: number
  role: string
  operation: string
  sequenceId: string
  request: ResolvedCinematicPlanRequest
  plan: CinematicPlan
  state: CinematicPlanRecordState
  resultRevision: number | null
}

export class CinematicPlanStore {
  private readonly records = new Map<string, CinematicPlanRecord>()
  private readonly maxRecords: number

  constructor(maxRecords: number = CINEMATIC_PLAN_STORE_MAX) {
    this.maxRecords = Math.max(1, maxRecords)
  }

  get size(): number {
    return this.records.size
  }

  put(plan: CinematicPlan): CinematicPlanRecord {
    const existing = this.records.get(plan.handle)
    const record: CinematicPlanRecord = existing !== undefined && existing.state === 'executed'
      ? existing
      : {
          handle: plan.handle,
          digest: plan.digest,
          generation: plan.generation,
          revision: plan.revision,
          role: plan.role,
          operation: plan.operation,
          sequenceId: plan.sequenceId,
          request: plan.request,
          plan,
          state: 'planned',
          resultRevision: null,
        }
    this.records.delete(plan.handle)
    this.records.set(plan.handle, record)
    while (this.records.size > this.maxRecords) {
      const oldest = this.records.keys().next().value as string
      this.records.delete(oldest)
    }
    return record
  }

  get(handle: string): CinematicPlanRecord | undefined {
    return this.records.get(handle)
  }

  setState(handle: string, state: CinematicPlanRecordState, resultRevision?: number): CinematicPlanRecord | undefined {
    const record = this.records.get(handle)
    if (record === undefined) return undefined
    record.state = state
    if (resultRevision !== undefined) record.resultRevision = resultRevision
    return record
  }

  clear(): void {
    this.records.clear()
  }

  /** Drop every record pinned to another generation (project replaced). */
  purgeGeneration(generation: string): number {
    let removed = 0
    for (const record of [...this.records.values()]) {
      if (record.generation !== generation) {
        this.records.delete(record.handle)
        removed += 1
      }
    }
    return removed
  }
}

// ---------------------------------------------------------------------------
// Reconciliation of uncertain acknowledgements
// ---------------------------------------------------------------------------

export type CinematicReconcileStatus = 'applied' | 'not-applied' | 'unknown'

export interface CinematicReconcileResult {
  status: CinematicReconcileStatus
  presentCount: number
  missingCount: number
  message: string
}

/**
 * Decide a possibly-lost acknowledgement from ground truth: every
 * planned key present with its planned value means the transaction
 * applied (never re-apply); no planned key present at the planned
 * revision means it did not (safe to replan); anything partial is
 * `unknown` and demands fresh inspection before any retry.
 */
export function reconcileCinematicPlanOutcome(
  document: ProjectDocument,
  plan: Pick<CinematicPlan, 'sequenceId' | 'revision' | 'commands'>,
  currentRevision: number,
): CinematicReconcileResult {
  if (plan.commands.length === 0) {
    return { status: 'unknown', presentCount: 0, missingCount: 0, message: 'plan carries no executable commands; nothing to reconcile' }
  }
  const clip = document.clips.find((candidate) => candidate.id === plan.sequenceId)
  if (clip === undefined) {
    return { status: 'unknown', presentCount: 0, missingCount: plan.commands.length, message: `sequence clip "${plan.sequenceId}" no longer exists; inspect freshly` }
  }
  let present = 0
  let applicable = 0
  const lampsById = new Map(documentTypedLights(document).map((lamp) => [lamp.id, lamp]))
  for (const command of plan.commands) {
    if (command.type === 'set-property-key') {
      applicable += 1
      const lane = (clip.propertyTracks ?? []).find(
        (candidate) => candidate.targetKind === command.targetKind && candidate.targetId === command.targetId && candidate.property === command.property,
      )
      const key = lane?.keys.find((candidate) => candidate.frame === command.frame)
      if (key !== undefined && valuesEqual(key.value, command.value)) present += 1
      continue
    }
    if (
      command.type === 'create-lamp' || command.type === 'patch-lamp' ||
      command.type === 'attach-lamp' || command.type === 'aim-lamp'
    ) {
      applicable += 1
      const lampId = (command as { lampId?: string }).lampId
      const lamp = lampId !== undefined ? lampsById.get(lampId) : undefined
      if (lamp === undefined) continue
      const matches = (expected: unknown, actual: unknown): boolean => valuesEqual(actual, expected)
      let ok = true
      const record = lamp as unknown as Record<string, unknown>
      const candidate = command as unknown as Record<string, unknown>
      if (command.type === 'create-lamp') {
        ok = lamp.kind === candidate.kind &&
          matches(candidate.parentNodeId ?? null, lamp.parentNodeId ?? null) &&
          (candidate.aimTargetNodeId === undefined || matches(candidate.aimTargetNodeId, record.aimTargetNodeId ?? null))
      }
      if (command.type === 'attach-lamp') {
        ok = matches(candidate.parentNodeId ?? null, lamp.parentNodeId ?? null)
      }
      if (command.type === 'aim-lamp') {
        ok = matches(candidate.aimTargetNodeId ?? null, record.aimTargetNodeId ?? null)
      }
      for (const field of ['intensity', 'range', 'innerAngleDegrees', 'outerAngleDegrees', 'enabled'] as const) {
        if (candidate[field] !== undefined && !matches(candidate[field], record[field])) ok = false
      }
      if (candidate.aimTargetNodeId !== undefined && command.type === 'patch-lamp' && !matches(candidate.aimTargetNodeId, record.aimTargetNodeId ?? null)) {
        ok = false
      }
      if (candidate.position !== undefined && !matches(candidate.position, record.position)) ok = false
      if (candidate.color !== undefined && !matches(candidate.color, record.color)) ok = false
      if (ok) present += 1
    }
  }
  const missing = applicable - present
  if (applicable > 0 && present === applicable) {
    return {
      status: 'applied',
      presentCount: present,
      missingCount: 0,
      message: `all ${present} planned effects are present at revision ${currentRevision}; the transaction applied — do not re-apply`,
    }
  }
  if (present === 0 && currentRevision === plan.revision) {
    return {
      status: 'not-applied',
      presentCount: 0,
      missingCount: missing,
      message: 'no planned keys are present and the revision is unchanged; the transaction did not apply — safe to replan',
    }
  }
  return {
    status: 'unknown',
    presentCount: present,
    missingCount: missing,
    message: `${present}/${applicable} planned effects present at revision ${currentRevision}; outcome is uncertain — inspect freshly before any retry`,
  }
}
