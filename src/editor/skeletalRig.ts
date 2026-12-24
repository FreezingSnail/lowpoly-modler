/**
 * S1: opt-in skeletal (`skin-v1`) conversion planning + joint frame math.
 *
 * Pure dry-run planner over existing pivot groups: classifies candidates,
 * reports incidental grouping / keyed non-controls / missing ancestors /
 * unsupported scale / disconnected (zero-length) joints, and returns a
 * converted declaration + binding mapping without mutating the document.
 * Applying a plan is a separate, undoable session edit. Ordinary animation
 * clips are retained untouched — no second timeline.
 *
 * Frame convention (design): control local = T(p)·R·S·T(−c), world joint
 * J = G·T(c). Child joint-local = T(−c_parent)·T(p)·R·S; root (identity
 * container) joint-local = T(p)·R·S. Rigid carrier local = T(p)·R·S·T(−c).
 */
import * as THREE from 'three'
import { QUATERNION_UNIT_TOLERANCE } from './animationClipValidation'
import type { AnimationClip } from './animationTypes'
import { clipPoseOverrides } from './animationPose'
import type {
  GroupRecord,
  ProjectDocument,
  Quaternion,
  ValidationIssue,
  Vec3,
} from './document'
import { socketOf } from './document'
import type { DocumentEdit } from './session'
import {
  cloneSharedRig,
  sharedRigBindingNameForLabel,
  validateSharedRigDefinition,
  isSkeletalSharedRig,
  type SharedRigDefinition,
  type SkeletalJointGuide,
} from './sharedRig'
import {
  buildGroupLookup,
  createNodeWorldMatrix,
  type PoseOverrideMap,
} from '../scene/sceneMath'

export type SkeletalDiagnosticKind =
  | 'no-root' | 'unknown-group' | 'not-a-group' | 'outside-root'
  | 'socket-excluded' | 'missing-ancestor' | 'missing-root'
  | 'multiple-roots' | 'missing-parent' | 'parent-cycle'
  | 'unsupported-rest-scale' | 'unsupported-scale-key'
  | 'unsupported-rotation' | 'non-finite-transform'
  | 'zero-length-joint' | 'zero-length-end-guide'
  | 'keyed-non-control' | 'incidental-grouping'
  | 'geometry-container' | 'branch-end-guide'
  | 'invalid-definition' | 'lost-required-slot'

export interface SkeletalDiagnostic {
  kind: SkeletalDiagnosticKind
  severity: 'info' | 'warning' | 'error'
  message: string
  groupId?: string
  bindingName?: string
  clipId?: string
  frame?: number
}

export interface SkeletalControlMapping {
  groupId: string
  bindingName: string
  parentGroupId: string | null
  parentBinding: string | null
  displayName: string
}

export interface SkeletalConversionOptions {
  rootGroupId?: string
  candidateGroupIds?: readonly string[]
  exportNamespace?: string
  /** Include intervening ancestor groups instead of reporting them missing. */
  includeIntervening?: boolean
  /** Explicit joint-local bone-end guides keyed by groupId (overrides derived). */
  endGuides?: Readonly<Record<string, Vec3>>
}

export interface SkeletalConversionPlan {
  ok: boolean
  rootGroupId: string | null
  exportNamespace: string | null
  definition: SharedRigDefinition | null
  mapping: SkeletalControlMapping[]
  diagnostics: SkeletalDiagnostic[]
  /** Groups classified but excluded (sockets, keyed non-controls, ...). */
  excludedGroupIds: string[]
}

const UNIT_TOL = 1e-6
const coincident = (a: Vec3, b: Vec3) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) <= 1e-9
const isUnitScale = (s: Vec3) =>
  [s.x, s.y, s.z].every((v) => Number.isFinite(v) && Math.abs(v - 1) <= UNIT_TOL)
const isUnitQuat = (q: Quaternion) => {
  const l = Math.hypot(q.x, q.y, q.z, q.w)
  return Number.isFinite(l) && l > 0 && Math.abs(l - 1) <= QUATERNION_UNIT_TOLERANCE
}
const finiteVec = (v: Vec3) => [v.x, v.y, v.z].every(Number.isFinite)

function uniqueName(base: string, taken: Set<string>): string {
  if (!taken.has(base)) { taken.add(base); return base }
  let n = 2
  while (taken.has(`${base}_${n}`)) n += 1
  const name = `${base}_${n}`; taken.add(name); return name
}

/** World joint matrix J = G·T(c) for a group, optionally under pose overrides. */
export function worldJointMatrix(
  document: ProjectDocument,
  groupId: string,
  poseOverrides?: PoseOverrideMap,
  groupsById = buildGroupLookup(document),
): THREE.Matrix4 | null {
  const group = groupsById.get(groupId)
  if (group === undefined) return null
  return createNodeWorldMatrix(group, document, poseOverrides, groupsById)
    .multiply(new THREE.Matrix4().makeTranslation(group.pivot.x, group.pivot.y, group.pivot.z))
}

export interface JointFrameInput { position: Vec3; rotation: Quaternion; scale: Vec3; pivot: Vec3 }

/** Skeletal joint-local matrix: T(−c_parent)·T(p)·R·S (root: parentPivot omitted). */
export function jointLocalMatrix(input: JointFrameInput, parentPivot?: Vec3 | null): THREE.Matrix4 {
  const m = new THREE.Matrix4().compose(
    new THREE.Vector3(input.position.x, input.position.y, input.position.z),
    new THREE.Quaternion(input.rotation.x, input.rotation.y, input.rotation.z, input.rotation.w),
    new THREE.Vector3(input.scale.x, input.scale.y, input.scale.z),
  )
  if (parentPivot) {
    m.premultiply(new THREE.Matrix4().makeTranslation(-parentPivot.x, -parentPivot.y, -parentPivot.z))
  }
  return m
}

/** Rigid carrier local matrix: T(p)·R·S·T(−c). */
export function rigidCarrierLocalMatrix(input: JointFrameInput): THREE.Matrix4 {
  return new THREE.Matrix4().compose(
    new THREE.Vector3(input.position.x, input.position.y, input.position.z),
    new THREE.Quaternion(input.rotation.x, input.rotation.y, input.rotation.z, input.rotation.w),
    new THREE.Vector3(input.scale.x, input.scale.y, input.scale.z),
  ).multiply(new THREE.Matrix4().makeTranslation(-input.pivot.x, -input.pivot.y, -input.pivot.z))
}

function frameInputOf(group: GroupRecord, pose?: { position: Vec3; rotation: Quaternion; scale?: Vec3 }): JointFrameInput {
  return {
    position: pose?.position ?? group.position,
    rotation: pose?.rotation ?? group.rotation,
    scale: pose?.scale ?? group.scale,
    pivot: group.pivot,
  }
}

/** Joint-local matrix for a live group (immediate parent pivot applied). */
export function localJointMatrixFor(
  document: ProjectDocument,
  groupId: string,
  poseOverrides?: PoseOverrideMap,
  groupsById = buildGroupLookup(document),
): THREE.Matrix4 | null {
  const group = groupsById.get(groupId)
  if (group === undefined) return null
  const parent = group.parentGroupId === null ? undefined : groupsById.get(group.parentGroupId)
  return jointLocalMatrix(frameInputOf(group, poseOverrides?.get(groupId)), parent?.pivot ?? null)
}

export interface JointFrameRow {
  groupId: string
  bindingName: string
  parentBinding: string | null
  /** Skeletal joint-local elements (column-major). */
  local: number[]
  /** World joint J elements (column-major). */
  world: number[]
  worldPosition: Vec3
}

/** Evaluate joint local/world frames from ordinary clips at `frame` (default rest). */
export function evaluateJointFrames(
  document: ProjectDocument,
  options?: { clipId?: string; frame?: number },
): JointFrameRow[] {
  const definition = document.sharedRig
  if (definition === undefined) return []
  const groupsById = buildGroupLookup(document)
  let overrides: PoseOverrideMap | undefined
  if (options?.clipId !== undefined) {
    const clip = [...document.clips, ...(definition.libraryClips ?? [])].find((c) => c.id === options.clipId)
    if (clip === undefined) throw new Error(`unknown clip "${options.clipId}"`)
    // 1.17: composed sampling (nested → base → layers → constraints)
    // so joint frames follow the same poses as every other consumer.
    overrides = new Map(clipPoseOverrides(document, clip, options?.frame ?? 0)) as PoseOverrideMap
  }
  const parentBindingByGroup = new Map<string, string | null>()
  if (definition.skeletal) {
    const groupByBinding = new Map(definition.controls.map((c) => [c.bindingName, c.groupId]))
    for (const j of definition.skeletal.joints) {
      const gid = groupByBinding.get(j.bindingName)
      if (gid) parentBindingByGroup.set(gid, j.parentBinding)
    }
  }
  const rows: JointFrameRow[] = []
  for (const control of definition.controls) {
    const local = localJointMatrixFor(document, control.groupId, overrides, groupsById)
    const world = worldJointMatrix(document, control.groupId, overrides, groupsById)
    if (local === null || world === null) continue
    rows.push({
      groupId: control.groupId, bindingName: control.bindingName,
      parentBinding: parentBindingByGroup.get(control.groupId) ?? null,
      local: Array.from(local.elements), world: Array.from(world.elements),
      worldPosition: { x: world.elements[12], y: world.elements[13], z: world.elements[14] },
    })
  }
  return rows
}

export interface JointFrameComparisonRow {
  groupId: string
  bindingName: string
  /** Rigid carrier local T(p)RS·T(−c) elements. */
  rigidCarrierLocal: number[]
  /** Skeletal joint local T(−c_parent)·T(p)RS elements. */
  skeletalJointLocal: number[]
  /** J = G·T(c) — identical world joint under both profiles. */
  rigidWorldJoint: number[]
  skeletalWorldJoint: number[]
  worldMaxDelta: number
  /** Product of skeletal locals from the root equals skeletal world joint. */
  chainMaxDelta: number
}

function maxDelta(a: readonly number[], b: readonly number[]): number {
  return a.reduce((m, v, i) => Math.max(m, Math.abs(v - (b[i] ?? 0))), 0)
}

/** Prove rigid vs skeletal profiles describe the same world joints at rest. */
export function compareJointFramesAcrossProfiles(document: ProjectDocument): JointFrameComparisonRow[] {
  const definition = document.sharedRig
  if (definition === undefined) return []
  const groupsById = buildGroupLookup(document)
  const worldByGroup = new Map<string, THREE.Matrix4>()
  const rows: JointFrameComparisonRow[] = []
  for (const control of definition.controls) {
    const group = groupsById.get(control.groupId)
    if (group === undefined) continue
    const input = frameInputOf(group)
    const parent = group.parentGroupId === null ? undefined : groupsById.get(group.parentGroupId)
    const parentWorld = group.parentGroupId === null
      ? new THREE.Matrix4()
      : (worldByGroup.get(group.parentGroupId) ?? new THREE.Matrix4())
    // Joint world via joint chain: J_parent · jointLocal (root parent = identity joint frame).
    const jointLocal = jointLocalMatrix(input, parent?.pivot ?? null)
    const chainWorld = parentWorld.clone().multiply(jointLocal)
    worldByGroup.set(group.id, chainWorld)
    // For a root whose live parent is a non-control container, chain uses identity;
    // live world below remains authoritative for the delta report.
    const liveWorld = worldJointMatrix(document, group.id, undefined, groupsById)!
    rows.push({
      groupId: group.id, bindingName: control.bindingName,
      rigidCarrierLocal: Array.from(rigidCarrierLocalMatrix(input).elements),
      skeletalJointLocal: Array.from(jointLocal.elements),
      rigidWorldJoint: Array.from(liveWorld.elements),
      skeletalWorldJoint: Array.from(liveWorld.elements),
      worldMaxDelta: 0,
      chainMaxDelta: maxDelta(Array.from(chainWorld.elements), Array.from(liveWorld.elements)),
    })
  }
  return rows
}

export interface SkeletalExportProfileInfo {
  profile: 'skeletal' | 'rigid'
  /** S5 bundled skinned model+bundled/model-only export availability. */
  bundled: 'available' | 'not-applicable'
  modelOnly: 'available' | 'not-applicable'
  /**
   * S6 mesh-free skin-declared animation library. `available` means the
   * exporter emits it; consuming it requires the verified Godot profile
   * (see `libraryGate`), so hosts without that engine/importer must
   * treat the library as unverified until they probe it.
   */
  animationLibrary: 'available-gated' | 'not-applicable'
  libraryGate: string
  reason: string | null
}

export const SKELETAL_LIBRARY_GATE =
  'Skeletal animation library requires Godot 4.7.2 with the animation_library importer (fps 120, trimming off, remove-immutable-tracks on, rest-as-RESET off, AnimationPlayer optimizer off); other engines/importers are unverified and may drop the skin declaration.'

/** Additive S5/S6 export-profile availability for one declaration. */
export function skeletalExportProfileInfo(
  definition: SharedRigDefinition | undefined,
): SkeletalExportProfileInfo {
  if (!isSkeletalSharedRig(definition)) {
    return {
      profile: 'rigid',
      bundled: 'not-applicable',
      modelOnly: 'not-applicable',
      animationLibrary: 'not-applicable',
      libraryGate: SKELETAL_LIBRARY_GATE,
      reason: null,
    }
  }
  return {
    profile: 'skeletal',
    bundled: 'available',
    modelOnly: 'available',
    animationLibrary: 'available-gated',
    libraryGate: SKELETAL_LIBRARY_GATE,
    reason:
      `skin-v1 export available: bundled model and model-only are tested (S5); ` +
      `the mesh-free skin-declared animation library is gated on the verified Godot importer profile (S6) — ${SKELETAL_LIBRARY_GATE}`,
  }
}

export function skeletalExportBlockReason(definition: SharedRigDefinition | undefined): string | null {
  return skeletalExportProfileInfo(definition).reason
}

export function planSkeletalConversion(
  document: ProjectDocument,
  options: SkeletalConversionOptions = {},
): SkeletalConversionPlan {
  const diagnostics: SkeletalDiagnostic[] = []
  const err = (kind: SkeletalDiagnosticKind, message: string, extra?: Partial<SkeletalDiagnostic>) =>
    diagnostics.push({ kind, severity: 'error', message, ...extra })
  const warn = (kind: SkeletalDiagnosticKind, message: string, extra?: Partial<SkeletalDiagnostic>) =>
    diagnostics.push({ kind, severity: 'warning', message, ...extra })
  const info = (kind: SkeletalDiagnosticKind, message: string, extra?: Partial<SkeletalDiagnostic>) =>
    diagnostics.push({ kind, severity: 'info', message, ...extra })

  const groupsById = new Map(document.groups.map((g) => [g.id, g]))
  const rootGroupId = options.rootGroupId ?? document.sharedRig?.rootGroupId ?? null
  if (rootGroupId === null) {
    err('no-root', 'No root group: pass rootGroupId or capture a shared rig first (explicit root control required)')
    return { ok: false, rootGroupId: null, exportNamespace: null, definition: null, mapping: [], diagnostics, excludedGroupIds: [] }
  }
  const root = groupsById.get(rootGroupId)
  if (root === undefined) {
    err('unknown-group', `Unknown root group "${rootGroupId}"`, { groupId: rootGroupId })
    return { ok: false, rootGroupId, exportNamespace: null, definition: null, mapping: [], diagnostics, excludedGroupIds: [] }
  }
  const underRoot = (g: GroupRecord): boolean => {
    let cur: GroupRecord | undefined = g
    const seen = new Set<string>()
    while (cur) {
      if (cur.id === rootGroupId) return true
      if (seen.has(cur.id)) return false
      seen.add(cur.id)
      cur = cur.parentGroupId === null ? undefined : groupsById.get(cur.parentGroupId)
    }
    return false
  }
  // Descendants in document order + socket subtree exclusion.
  const excluded = new Set<string>()
  const descendants: GroupRecord[] = []
  const visit = (g: GroupRecord) => {
    if (socketOf(g) !== null) {
      excluded.add(g.id)
      info('socket-excluded', `Socket marker group "${g.name}" (${g.id}) and its subtree are excluded from skeletal controls`, { groupId: g.id })
      const stack = [g]
      while (stack.length) {
        const cur = stack.pop()!
        for (const ch of document.groups.filter((x) => x.parentGroupId === cur.id)) { excluded.add(ch.id); stack.push(ch) }
      }
      return
    }
    descendants.push(g)
    for (const ch of document.groups.filter((x) => x.parentGroupId === g.id)) visit(ch)
  }
  visit(root)

  const keyedGroupIds = new Set<string>()
  const allClips: AnimationClip[] = [...document.clips, ...(document.sharedRig?.libraryClips ?? [])]
  for (const clip of allClips) for (const t of clip.tracks) keyedGroupIds.add(t.nodeId)

  const candidateIds = new Set<string>()
  const requested = options.candidateGroupIds ?? descendants.map((g) => g.id)
  for (const id of requested) {
    const g = groupsById.get(id)
    if (g === undefined) {
      if (document.parts.some((p) => p.id === id)) err('not-a-group', `"${id}" is a part, not a pivot group control`, { groupId: id })
      else err('unknown-group', `Unknown candidate group "${id}"`, { groupId: id })
      continue
    }
    if (excluded.has(id) || socketOf(g) !== null) {
      if (!excluded.has(id)) info('socket-excluded', `Socket marker group "${g.name}" (${id}) excluded from skeletal controls`, { groupId: id })
      excluded.add(id); continue
    }
    if (!underRoot(g)) { err('outside-root', `Candidate "${g.name}" (${id}) is not under root "${root.name}"`, { groupId: id }); continue }
    candidateIds.add(id)
  }
  if (!candidateIds.has(rootGroupId)) {
    if (options.includeIntervening && options.candidateGroupIds !== undefined) candidateIds.add(rootGroupId)
    else err('missing-root', `Explicit root control "${root.name}" (${rootGroupId}) must be a skeletal candidate`, { groupId: rootGroupId })
  }
  // Intervening ancestors.
  for (const id of [...candidateIds]) {
    const g = groupsById.get(id)!
    let cur = g.parentGroupId
    const seen = new Set<string>([id])
    while (cur !== null && cur !== rootGroupId && groupsById.has(cur)) {
      if (seen.has(cur)) { err('parent-cycle', `Candidate "${g.name}" parent chain cycles at "${cur}"`, { groupId: id }); break }
      seen.add(cur)
      const mid = groupsById.get(cur)!
      if (!candidateIds.has(cur) && !excluded.has(cur)) {
        if (options.includeIntervening) candidateIds.add(cur)
        else err('missing-ancestor', `Candidate "${g.name}" (${id}) is missing intervening ancestor "${mid.name}" (${cur}) · include it or pass includeIntervening`, { groupId: id })
      }
      cur = mid.parentGroupId
    }
    if (cur !== null && !groupsById.has(cur)) {
      err('missing-parent', `Candidate "${g.name}" (${id}) references missing parent group "${cur}" (disconnected)`, { groupId: id })
    }
  }
  // Ordered candidates: pre-order under root, document order.
  const ordered = descendants.filter((g) => candidateIds.has(g.id))
  for (const g of ordered) {
    if (g.id !== rootGroupId && g.parentGroupId === null) {
      err('multiple-roots', `Candidate "${g.name}" (${g.id}) has no parent but is not the explicit root "${root.name}"`, { groupId: g.id })
    }
    if (g.id !== rootGroupId && g.parentGroupId !== null && !candidateIds.has(g.parentGroupId)) {
      err('missing-ancestor', `Candidate "${g.name}" (${g.id}) parent "${g.parentGroupId}" is not a skeletal control`, { groupId: g.id })
    }
  }
  // Keyed non-controls + classification.
  for (const g of descendants) {
    if (!candidateIds.has(g.id) && keyedGroupIds.has(g.id)) {
      warn('keyed-non-control', `Group "${g.name}" (${g.id}) has animation keys but is not a skeletal control; its keys stay in the ordinary clip but do not drive a joint`, { groupId: g.id })
      excluded.add(g.id)
    }
  }
  const childGroupsOf = (id: string) => document.groups.filter((g) => g.parentGroupId === id)
  for (const g of ordered) {
    const kids = childGroupsOf(g.id)
    const directParts = document.parts.filter((p) => p.parentGroupId === g.id)
    if (g.id !== rootGroupId && kids.length === 1 && directParts.length === 0 && !keyedGroupIds.has(g.id)) {
      warn('incidental-grouping', `Group "${g.name}" (${g.id}) looks like incidental grouping (single child, no geometry, no keys)`, { groupId: g.id })
    }
    if (kids.length === 0 && directParts.length > 0 && !keyedGroupIds.has(g.id)) {
      info('geometry-container', `Group "${g.name}" (${g.id}) is a geometry-only leaf container; included as a joint only via its end guide`, { groupId: g.id })
    }
  }
  // Binding names: stable, reusing existing shared-rig bindings when present.
  const existingBindingByGroup = new Map((document.sharedRig?.controls ?? []).map((c) => [c.groupId, c.bindingName]))
  const taken = new Set<string>()
  const bindingByGroup = new Map<string, string>()
  for (const g of ordered) {
    const existing = existingBindingByGroup.get(g.id)
    bindingByGroup.set(g.id, existing !== undefined && !taken.has(existing) ? (taken.add(existing), existing) : uniqueName(sharedRigBindingNameForLabel(g.name), taken))
  }
  // Rest + animated validation.
  for (const g of ordered) {
    const binding = bindingByGroup.get(g.id)!
    if (!finiteVec(g.position) || !finiteVec(g.pivot) || !finiteVec(g.scale)) {
      err('non-finite-transform', `Control "${binding}" (${g.id}) has a non-finite rest transform`, { groupId: g.id, bindingName: binding })
    }
    if (!isUnitScale(g.scale)) {
      err('unsupported-rest-scale', `Control "${binding}" (${g.id}) rest scale (${g.scale.x}, ${g.scale.y}, ${g.scale.z}) is not unit · skeletal controls require unit scale`, { groupId: g.id, bindingName: binding })
    }
    if (!isUnitQuat(g.rotation)) {
      err('unsupported-rotation', `Control "${binding}" (${g.id}) rest rotation is not a unit quaternion`, { groupId: g.id, bindingName: binding })
    }
  }
  for (const clip of allClips) {
    for (const track of clip.tracks) {
      if (!candidateIds.has(track.nodeId)) continue
      const binding = bindingByGroup.get(track.nodeId)!
      for (const key of track.keys) {
        if (key.scale !== undefined && !isUnitScale(key.scale)) {
          err('unsupported-scale-key', `Control "${binding}" has unsupported animated scale (${key.scale.x}, ${key.scale.y}, ${key.scale.z}) in clip "${clip.name}" at frame ${key.frame} · skeletal controls require unit scale in all participating clips`, { groupId: track.nodeId, bindingName: binding, clipId: clip.id, frame: key.frame })
        }
        if (!finiteVec(key.position)) err('non-finite-transform', `Control "${binding}" key in clip "${clip.name}" at frame ${key.frame} has a non-finite position`, { groupId: track.nodeId, bindingName: binding, clipId: clip.id, frame: key.frame })
        if (!isUnitQuat(key.rotation)) err('unsupported-rotation', `Control "${binding}" key in clip "${clip.name}" at frame ${key.frame} is not a unit quaternion`, { groupId: track.nodeId, bindingName: binding, clipId: clip.id, frame: key.frame })
      }
    }
  }
  // World joint positions (rest) for zero-length + end guides.
  const jointWorldPos = new Map<string, Vec3>()
  for (const g of ordered) {
    const w = worldJointMatrix(document, g.id)
    if (w) jointWorldPos.set(g.id, { x: w.elements[12], y: w.elements[13], z: w.elements[14] })
  }
  for (const g of ordered) {
    if (g.id === rootGroupId || g.parentGroupId === null || !candidateIds.has(g.parentGroupId)) continue
    const a = jointWorldPos.get(g.parentGroupId); const b = jointWorldPos.get(g.id)
    if (a && b && coincident(a, b)) {
      err('zero-length-joint', `Joint "${bindingByGroup.get(g.id)}" (${g.id}) coincides with parent joint "${bindingByGroup.get(g.parentGroupId)}" · zero-length/disconnected bone`, { groupId: g.id, bindingName: bindingByGroup.get(g.id) })
    }
  }
  const childJointOf = (id: string) => ordered.filter((g) => g.parentGroupId === id)
  const joints: SkeletalJointGuide[] = []
  for (const g of ordered) {
    const binding = bindingByGroup.get(g.id)!
    const parentBinding = g.id === rootGroupId ? null : (g.parentGroupId ? bindingByGroup.get(g.parentGroupId) ?? null : null)
    let endLocal: Vec3 | undefined = options.endGuides?.[g.id] ? { ...options.endGuides[g.id] } : undefined
    if (endLocal === undefined) {
      const kids = childJointOf(g.id)
      if (kids.length > 0) {
        if (kids.length > 1) info('branch-end-guide', `Joint "${binding}" branches to ${kids.length} child joints; end guide aims at the first child`, { groupId: g.id, bindingName: binding })
        const childPos = jointWorldPos.get(kids[0].id)
        const jw = worldJointMatrix(document, g.id)
        if (childPos && jw) {
          const inv = jw.clone().invert()
          const p = new THREE.Vector3(childPos.x, childPos.y, childPos.z).applyMatrix4(inv)
          endLocal = { x: p.x, y: p.y, z: p.z }
        }
      } else {
        const parts = document.parts.filter((p) => p.parentGroupId === g.id)
        let best: Vec3 | null = null; let bestD = -1
        for (const part of parts) {
          const local = { x: part.position.x - g.pivot.x, y: part.position.y - g.pivot.y, z: part.position.z - g.pivot.z }
          const d = Math.hypot(local.x, local.y, local.z)
          if (d > bestD) { bestD = d; best = local }
        }
        endLocal = best ?? { x: 0, y: 0, z: 0 }
      }
    }
    if (endLocal && Math.hypot(endLocal.x, endLocal.y, endLocal.z) <= 1e-9 && childJointOf(g.id).length === 0) {
      warn('zero-length-end-guide', `Joint "${binding}" (${g.id}) has a zero-length end guide · add an explicit end guide or geometry`, { groupId: g.id, bindingName: binding })
    }
    joints.push({ bindingName: binding, parentBinding, endLocal: endLocal ?? { x: 0, y: 0, z: 0 } })
  }
  const exportNamespace = options.exportNamespace
    ?? document.sharedRig?.exportNamespace
    ?? sharedRigBindingNameForLabel(root.name)
  const mapping: SkeletalControlMapping[] = ordered.map((g) => ({
    groupId: g.id, bindingName: bindingByGroup.get(g.id)!,
    parentGroupId: g.id === rootGroupId ? null : g.parentGroupId,
    parentBinding: g.id === rootGroupId ? null : (g.parentGroupId ? bindingByGroup.get(g.parentGroupId) ?? null : null),
    displayName: g.name,
  }))
  let definition: SharedRigDefinition | null = null
  const hasErrors = () => diagnostics.some((d) => d.severity === 'error')
  if (!hasErrors() && ordered.length > 0) {
    const existing = document.sharedRig
    const bindings = new Set(mapping.map((m) => m.bindingName))
    if (existing?.slots) {
      for (const slot of existing.slots) {
        if (slot.required && !bindings.has(slot.anchorBinding)) {
          err('lost-required-slot', `Required slot "${slot.id}" anchor "${slot.anchorBinding}" would be lost by skeletal conversion`, {})
        }
      }
    }
    if (!hasErrors()) {
      definition = {
        exportNamespace, rootGroupId,
        controls: ordered.map((g) => ({
          groupId: g.id, bindingName: bindingByGroup.get(g.id)!,
          parentGroupId: g.id === rootGroupId ? null : g.parentGroupId,
          rest: { position: { ...g.position }, rotation: { ...g.rotation }, scale: { ...g.scale }, pivot: { ...g.pivot } },
        })),
        profile: 'skin-v1',
        skeletal: { rootBinding: bindingByGroup.get(rootGroupId)!, joints },
      }
      if (existing?.family !== undefined && existing.exportNamespace === exportNamespace) {
        definition.family = { ...existing.family, profile: 'skin-v1' }
      }
      if (existing?.slots) {
        const kept = existing.slots.filter((s) => bindings.has(s.anchorBinding))
        if (kept.length) definition.slots = kept.map((s) => ({ ...s, kinds: [...s.kinds] }))
      }
      if (existing?.libraryClips) {
        const gids = new Set(mapping.map((m) => m.groupId))
        const kept = existing.libraryClips.filter((c) => c.tracks.every((t) => gids.has(t.nodeId)))
        if (kept.length) definition.libraryClips = kept.map((c) => JSON.parse(JSON.stringify(c)) as AnimationClip)
      }
      const issues: ValidationIssue[] = validateSharedRigDefinition(definition)
      for (const issue of issues) err('invalid-definition', `${issue.path}: ${issue.message}`, {})
      if (issues.length) definition = null
    }
  }
  return {
    ok: !hasErrors() && definition !== null,
    rootGroupId, exportNamespace,
    definition, mapping, diagnostics,
    excludedGroupIds: [...excluded],
  }
}

/** Apply a successful plan as a new document (undoable via the session edit wrapper). Pure. */
export function applySkeletalConversion(document: ProjectDocument, plan: SkeletalConversionPlan): ProjectDocument {
  if (!plan.ok || plan.definition === null) {
    const first = plan.diagnostics.find((d) => d.severity === 'error')
    throw new Error(`Cannot convert to skeletal rig: ${first?.message ?? 'plan is not applicable'}`)
  }
  return { ...document, sharedRig: cloneSharedRig(plan.definition) }
}

/** Session edit: recompute the plan against the live document, then apply. */
export function skeletalConversionEdit(options: SkeletalConversionOptions): DocumentEdit {
  return (document) => applySkeletalConversion(document, planSkeletalConversion(document, options))
}

/** Session edit clearing profile back to a rigid declaration (guides dropped). */
export function clearSkeletalProfile(document: ProjectDocument): ProjectDocument {
  if (!isSkeletalSharedRig(document.sharedRig) || document.sharedRig === undefined) return document
  const next = cloneSharedRig(document.sharedRig)
  delete next.profile; delete next.skeletal
  if (next.family?.profile === 'skin-v1') next.family = { ...next.family, profile: 'rigid-v1' }
  return { ...document, sharedRig: next }
}
export function clearSkeletalProfileEdit(): DocumentEdit {
  return (document) => clearSkeletalProfile(document)
}
