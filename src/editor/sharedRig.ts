/**
 * The optional Shared Rig declaration: one snapshot of a top-level pivot
 * group and its nested pivot groups, recorded so model variants can replace
 * mesh attachments while keeping the same stable binding layout.
 *
 * The declaration is project metadata stored next to the animation clips. It
 * is validated independently of the live scene: a structurally valid
 * declaration stays readable (and keeps round-tripping) even when a later
 * edit makes it stale. Compatibility with the live hierarchy is reported
 * separately by {@link evaluateSharedRigCompatibility}, which names the
 * affected control and what changed. Display labels and mesh attachments do
 * not participate in either comparison.
 */

import {
  QUATERNION_UNIT_TOLERANCE,
  validateAnimationClips,
} from './animationClipValidation'
import type {
  GroupRecord,
  ProjectDocument,
  Quaternion,
  ValidationIssue,
  Vec3,
} from './document'
import { socketOf } from './document'
import type { AnimationClip } from './animationTypes'
import type { DocumentEdit } from './session'

export type { AnimationClip }

/** The recorded rest transform of one rig control. */
export interface SharedRigRestPose {
  position: Vec3
  rotation: Quaternion
  scale: Vec3
  pivot: Vec3
}

/** One recorded pivot group in the shared layout. */
export interface SharedRigControl {
  /** Stable group id in the editable hierarchy. */
  groupId: string
  /**
   * Stable exported binding name, generated once at capture from the
   * control's display label. Renaming the group later does not change it.
   */
  bindingName: string
  /**
   * Recorded parent control id, or `null` for the top-level root control.
   */
  parentGroupId: string | null
  /** Local rest transform and pivot captured from the live group. */
  rest: SharedRigRestPose
}

/** Slot kinds declared by detailed design (`SlotKind`). */
export type RigSlotKind = 'rigid' | 'skin'
export const RIG_SLOT_KINDS: readonly RigSlotKind[] = ['rigid', 'skin']

/** Rest mount of a slot, expressed in its anchor joint's axes. */
export interface RigSlotMountInJoint {
  position: Vec3
  rotation: Quaternion
  scale: Vec3
  pivot?: Vec3
}

/** One reusable-rig slot contract anchored to a control binding. */
export interface SharedRigSlot {
  id: string
  anchorBinding: string
  kinds: RigSlotKind[]
  mountInJoint?: RigSlotMountInJoint
  required: boolean
  allowedBindings?: string[]
}

/** Optional family identity stamped on a reusable rig (R4, format v33). */
export interface SharedRigFamilyMetadata {
  namespace: string
  revision: number
  profile: string
  layoutDigest?: string
}

/** Export/authoring profile: legacy rigid carriers or opt-in skeletal joints (S1, format v34). */
export type SharedRigProfile = 'rigid-v1' | 'skin-v1'
export const SHARED_RIG_PROFILES: readonly SharedRigProfile[] = ['rigid-v1', 'skin-v1']

/** One skeletal joint guide: stable binding parentage + bone-tip in joint-local axes. */
export interface SkeletalJointGuide {
  bindingName: string
  /** Parent JOINT binding (stable), or null for the explicit root joint. */
  parentBinding: string | null
  /**
   * Bone end/tip expressed in this joint's local axes relative to the joint
   * origin (J = G·T(c); contents point p has joint-local coordinates p−c).
   * Authoring guide only — never an animation target.
   */
  endLocal: Vec3
}

/** Opt-in skeletal declaration over a subset of the definition's controls (S1). */
export interface SharedRigSkeletalProfile {
  /** Binding name of the single explicit root joint. */
  rootBinding: string
  joints: SkeletalJointGuide[]
}

/** The one Shared Rig declaration a project may carry. */
export interface SharedRigDefinition {
  /** Unique project-local export namespace, for example `car`. */
  exportNamespace: string
  /** Top-level group the declaration was captured from. */
  rootGroupId: string
  /** Controls in captured tree order; the root control comes first. */
  controls: SharedRigControl[]
  /** Optional reusable family metadata; absent keeps legacy bytes. */
  family?: SharedRigFamilyMetadata
  /** Optional slot contracts; absent keeps legacy bytes. */
  slots?: SharedRigSlot[]
  /** Optional library clips (full copies, nodeIds are control groupIds). */
  libraryClips?: AnimationClip[]
  /** Absent = legacy rigid profile (byte-identical). 'skin-v1' requires `skeletal` (format v34). */
  profile?: SharedRigProfile
  /** Skeletal joint guides; present only with profile 'skin-v1'. */
  skeletal?: SharedRigSkeletalProfile
}

export function isSkeletalSharedRig(
  definition: SharedRigDefinition | undefined,
): boolean {
  return definition?.profile === 'skin-v1' && definition.skeletal !== undefined
}

export const SKELETAL_EXPORT_UNIMPLEMENTED_REASON =
  'Skeletal (skin-v1) GLB export is not implemented yet (S5); use the rigid-v1 carrier export or keep the rig in the native project.'

export function cloneSkeletalProfile(
  skeletal: SharedRigSkeletalProfile,
): SharedRigSkeletalProfile {
  return {
    rootBinding: skeletal.rootBinding,
    joints: skeletal.joints.map((j) => ({
      bindingName: j.bindingName,
      parentBinding: j.parentBinding,
      endLocal: cloneVec3(j.endLocal),
    })),
  }
}

/** Rest fields a live control can drift on after capture. */
export type SharedRigRestField = 'position' | 'rotation' | 'scale' | 'pivot'

/** Why one recorded control no longer matches the live hierarchy. */
export type SharedRigDiagnosticKind =
  | 'missing-control'
  | 'changed-parent'
  | 'changed-rest'

export interface SharedRigDiagnostic {
  kind: SharedRigDiagnosticKind
  /** Stable binding name of the affected control. */
  bindingName: string
  /** Recorded group id of the affected control. */
  groupId: string
  /** Rest field that changed; present only for `changed-rest`. */
  field?: SharedRigRestField
  /** Recorded value; a parent group id or a rest vector/quaternion. */
  expected?: string | null | Vec3 | Quaternion
  /** Live value; same shape as `expected`. */
  actual?: string | null | Vec3 | Quaternion
  message: string
}

/** Compatibility of a stored declaration with the live pivot hierarchy. */
export interface SharedRigCompatibility {
  status: 'compatible' | 'changed'
  exportNamespace: string
  rootGroupId: string
  diagnostics: SharedRigDiagnostic[]
}

/**
 * Per-component tolerance for comparing a recorded rest vector with the live
 * one, and the matching unsigned-hemisphere rotation tolerance. This mirrors
 * the pose comparison tolerance used by keyframe authoring, so the same
 * numeric wobble is treated the same way in both places.
 */
export const SHARED_RIG_REST_TOLERANCE = 1e-9

/**
 * Binding names and export namespaces share one grammar: lowercase ASCII
 * letters, digits and underscores, starting with a letter.
 */
export const SHARED_RIG_NAME_PATTERN = /^[a-z][a-z0-9_]*$/

/** Whether `value` is a valid binding name or export namespace. */
export function isValidSharedRigName(value: string): boolean {
  return SHARED_RIG_NAME_PATTERN.test(value)
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

function pushIssue(
  issues: ValidationIssue[],
  path: string,
  message: string,
): void {
  issues.push({ path, message })
}

function cloneVec3(value: Vec3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function cloneQuaternion(value: Quaternion): Quaternion {
  return { x: value.x, y: value.y, z: value.z, w: value.w }
}

function cloneRest(rest: SharedRigRestPose): SharedRigRestPose {
  return {
    position: cloneVec3(rest.position),
    rotation: cloneQuaternion(rest.rotation),
    scale: cloneVec3(rest.scale),
    pivot: cloneVec3(rest.pivot),
  }
}

export function cloneRigSlotMount(mount: RigSlotMountInJoint): RigSlotMountInJoint {
  return {
    position: cloneVec3(mount.position),
    rotation: cloneQuaternion(mount.rotation),
    scale: cloneVec3(mount.scale),
    ...(mount.pivot === undefined ? {} : { pivot: cloneVec3(mount.pivot) }),
  }
}

export function cloneSharedRigSlot(slot: SharedRigSlot): SharedRigSlot {
  return {
    id: slot.id,
    anchorBinding: slot.anchorBinding,
    kinds: [...slot.kinds],
    ...(slot.mountInJoint === undefined ? {} : { mountInJoint: cloneRigSlotMount(slot.mountInJoint) }),
    required: slot.required,
    ...(slot.allowedBindings === undefined ? {} : { allowedBindings: [...slot.allowedBindings] }),
  }
}

export function cloneSharedRigFamily(family: SharedRigFamilyMetadata): SharedRigFamilyMetadata {
  return { ...family }
}

export function cloneLibraryClip(clip: AnimationClip): AnimationClip {
  return JSON.parse(JSON.stringify(clip)) as AnimationClip
}

/** Deep-copy a declaration into plain JSON-safe records. */
export function cloneSharedRig(
  definition: SharedRigDefinition,
): SharedRigDefinition {
  return {
    exportNamespace: definition.exportNamespace,
    rootGroupId: definition.rootGroupId,
    controls: definition.controls.map((control) => ({
      groupId: control.groupId,
      bindingName: control.bindingName,
      parentGroupId: control.parentGroupId,
      rest: cloneRest(control.rest),
    })),
    ...(definition.family === undefined ? {} : { family: cloneSharedRigFamily(definition.family) }),
    ...(definition.slots === undefined ? {} : { slots: definition.slots.map(cloneSharedRigSlot) }),
    ...(definition.libraryClips === undefined ? {} : { libraryClips: definition.libraryClips.map(cloneLibraryClip) }),
    ...(definition.profile === undefined ? {} : { profile: definition.profile }),
    ...(definition.skeletal === undefined ? {} : { skeletal: cloneSkeletalProfile(definition.skeletal) }),
  }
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

function restEqual(left: SharedRigRestPose, right: SharedRigRestPose): boolean {
  return (
    vec3Equal(left.position, right.position) &&
    quaternionEqual(left.rotation, right.rotation) &&
    vec3Equal(left.scale, right.scale) &&
    vec3Equal(left.pivot, right.pivot)
  )
}

/** Exact structural equality of two declarations, recorded values included. */
export function sharedRigDefinitionsEqual(
  left: SharedRigDefinition,
  right: SharedRigDefinition,
): boolean {
  return (
    left.exportNamespace === right.exportNamespace &&
    left.rootGroupId === right.rootGroupId &&
    left.controls.length === right.controls.length &&
    left.controls.every((control, index) => {
      const other = right.controls[index]
      return (
        control.groupId === other.groupId &&
        control.bindingName === other.bindingName &&
        control.parentGroupId === other.parentGroupId &&
        restEqual(control.rest, other.rest)
      )
    }) &&
    JSON.stringify(left.family ?? null) === JSON.stringify(right.family ?? null) &&
    JSON.stringify(left.slots ?? null) === JSON.stringify(right.slots ?? null) &&
    JSON.stringify(left.libraryClips ?? null) === JSON.stringify(right.libraryClips ?? null) &&
    (left.profile ?? null) === (right.profile ?? null) &&
    JSON.stringify(left.skeletal ?? null) === JSON.stringify(right.skeletal ?? null)
  )
}

/**
 * Derive a binding-name candidate from a display label: fold accents to
 * ASCII, lowercase, collapse every run of non-`[a-z0-9]` characters into one
 * underscore, and trim edge underscores. A label with no usable characters
 * becomes `control`; a leading digit is prefixed with `control_` so the
 * result always starts with a letter.
 */
export function sharedRigBindingNameForLabel(label: string): string {
  const folded = label
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')

  if (folded.length === 0) {
    return 'control'
  }
  return /^[a-z]/.test(folded) ? folded : `control_${folded}`
}

/** First unused binding name for `base`, suffixing duplicates with `_2`, … */
function uniqueBindingName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) {
    return base
  }
  let suffix = 2
  while (taken.has(`${base}_${suffix}`)) {
    suffix += 1
  }
  return `${base}_${suffix}`
}

function restPoseOf(group: GroupRecord): SharedRigRestPose {
  return {
    position: cloneVec3(group.position),
    rotation: cloneQuaternion(group.rotation),
    scale: cloneVec3(group.scale),
    pivot: cloneVec3(group.pivot),
  }
}

/** Child groups of `groupId` in document order. */
function childGroups(
  document: ProjectDocument,
  groupId: string,
): GroupRecord[] {
  return document.groups.filter((group) => group.parentGroupId === groupId)
}

/**
 * Capture the top-level group `rootGroupId` and every descendant pivot group
 * as the project's Shared Rig, recording binding names, parent relationships
 * and local rest transforms from the live hierarchy. Mesh parts below the
 * pivots are attachments, not controls, and never enter the declaration.
 *
 * Capturing again with the same namespace over an identical live layout is a
 * no-op. Replacing an existing declaration requires `options.replace` and a
 * distinct namespace, so a revised layout never silently reuses the export
 * paths of the layout it supersedes; otherwise the capture throws and the
 * document is untouched.
 */
export function captureSharedRig(
  document: ProjectDocument,
  rootGroupId: string,
  exportNamespace: string,
  options?: { replace?: boolean },
): ProjectDocument {
  if (!isValidSharedRigName(exportNamespace)) {
    throw new Error(
      `Cannot capture shared rig: invalid export namespace "${exportNamespace}" · expected lowercase ASCII letters, digits and underscores, starting with a letter`,
    )
  }

  const root = document.groups.find((group) => group.id === rootGroupId)
  if (root === undefined) {
    const isPart = document.parts.some((part) => part.id === rootGroupId)
    throw new Error(
      isPart
        ? `Cannot capture shared rig: root "${rootGroupId}" is a part · expected a top-level group`
        : `Cannot capture shared rig: unknown root group "${rootGroupId}"`,
    )
  }
  if (root.parentGroupId !== null) {
    throw new Error(
      `Cannot capture shared rig: root group "${root.name}" is not top-level`,
    )
  }

  const taken = new Set<string>()
  const controls: SharedRigControl[] = []
  const visit = (group: GroupRecord): void => {
    // Socket marker groups (A2) are placement datums, not rig pivots:
    // exclude the socket group and its whole subtree from capture so a
    // later recapture cannot silently turn markers into controls.
    if (socketOf(group) !== null) {
      return
    }
    const bindingName = uniqueBindingName(
      sharedRigBindingNameForLabel(group.name),
      taken,
    )
    taken.add(bindingName)
    controls.push({
      groupId: group.id,
      bindingName,
      parentGroupId: group.parentGroupId,
      rest: restPoseOf(group),
    })
    for (const child of childGroups(document, group.id)) {
      visit(child)
    }
  }
  visit(root)

  const definition: SharedRigDefinition = {
    exportNamespace,
    rootGroupId: root.id,
    controls,
  }

  const existing = document.sharedRig
  if (existing !== undefined) {
    // Recapture preserves slot/library (and, for the same namespace,
    // family) metadata whose anchors survive. A required slot whose
    // anchor binding vanished fails loudly; only optional slots drop.
    // A revised (distinct-namespace) capture is a new family, so family
    // metadata is not carried across namespaces.
    const bindings = new Set(controls.map((c) => c.bindingName))
    const groupIds = new Set(controls.map((c) => c.groupId))
    if (existing.family !== undefined && exportNamespace === existing.exportNamespace) {
      definition.family = cloneSharedRigFamily(existing.family)
    }
    if (existing.slots !== undefined) {
      const droppedRequired = existing.slots.filter(
        (s) => s.required && !bindings.has(s.anchorBinding),
      )
      if (droppedRequired.length > 0) {
        throw new Error(
          `Cannot capture shared rig: required slot(s) ${droppedRequired.map((s) => `"${s.id}" (anchor "${s.anchorBinding}")`).join(', ')} lost their anchor binding · restore the anchored control or remove the slot first`,
        )
      }
      const kept = existing.slots.filter((s) => bindings.has(s.anchorBinding))
      if (kept.length > 0) definition.slots = kept.map(cloneSharedRigSlot)
    }
    if (existing.libraryClips !== undefined) {
      const kept = existing.libraryClips.filter((clip) =>
        clip.tracks.every((t) => groupIds.has(t.nodeId)),
      )
      if (kept.length > 0) definition.libraryClips = kept.map(cloneLibraryClip)
    }
    if (isSkeletalSharedRig(existing)) {
      const sameLayout =
        exportNamespace === existing.exportNamespace &&
        controls.length === existing.controls.length &&
        controls.every((c, i) => {
          const o = existing.controls[i]
          return o !== undefined && c.groupId === o.groupId && c.bindingName === o.bindingName && c.parentGroupId === o.parentGroupId && restEqual(c.rest, o.rest)
        })
      if (sameLayout) {
        // Recapture safety: identical layout keeps skeletal profile + guides.
        definition.profile = 'skin-v1'
        definition.skeletal = cloneSkeletalProfile(existing.skeletal!)
      } else if (exportNamespace === existing.exportNamespace) {
        throw new Error(
          'Cannot capture shared rig: recapture would invalidate the skeletal (skin-v1) profile · layout changed under the same namespace; convert again via the skeletal planner or revise with a distinct namespace',
        )
      }
      // Distinct-namespace revise: fresh rigid definition (profile absent).
    }
  }
  if (existing !== undefined) {
    if (sharedRigDefinitionsEqual(existing, definition)) {
      return document
    }
    if (options?.replace !== true) {
      throw new Error(
        `Cannot capture shared rig: this project already declares "${existing.exportNamespace}" · remove it first or revise it with a distinct namespace`,
      )
    }
    if (exportNamespace === existing.exportNamespace) {
      throw new Error(
        `Cannot capture shared rig: revised layout for "${existing.exportNamespace}" needs a distinct export namespace`,
      )
    }
  }

  return { ...document, sharedRig: definition }
}

/**
 * Remove the Shared Rig declaration, leaving pivot groups, meshes and clips
 * in the editable project. Clearing a project without one is a no-op.
 */
export function clearSharedRig(document: ProjectDocument): ProjectDocument {
  if (document.sharedRig === undefined) {
    return document
  }
  // S3 skins reference live rig bindings by name; clearing the rig would
  // strand every persisted weight row on unregistered joints. Refuse
  // atomically (unbind explicitly first) instead of dangling the records.
  // Checked inline to avoid an import cycle with partSkin.
  if ((document.skins?.length ?? 0) > 0) {
    const names = document.skins!.map((s) => `"${s.partId}" (${s.rows.length} weight rows)`).join(', ')
    throw new Error(
      `clearing the shared rig would leave skin(s) on part(s) ${names} referencing unregistered bindings; unbind explicitly first`,
    )
  }
  const next = { ...document }
  delete next.sharedRig
  return next
}

/** Session-compatible edit for {@link captureSharedRig}. */
export function captureSharedRigEdit(
  rootGroupId: string,
  exportNamespace: string,
  options?: { replace?: boolean },
): DocumentEdit {
  return (document) =>
    captureSharedRig(document, rootGroupId, exportNamespace, options)
}

/** Session-compatible edit for {@link clearSharedRig}. */
export function clearSharedRigEdit(): DocumentEdit {
  return (document) => clearSharedRig(document)
}

function validateVec3Shape(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected an { x, y, z } object')
    return
  }
  for (const axis of ['x', 'y', 'z'] as const) {
    if (!isFiniteNumber(value[axis])) {
      pushIssue(issues, `${path}.${axis}`, 'expected a finite number')
    }
  }
}

function validateQuaternionShape(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected an { x, y, z, w } object')
    return
  }

  let allFinite = true
  for (const axis of ['x', 'y', 'z', 'w'] as const) {
    if (!isFiniteNumber(value[axis])) {
      pushIssue(issues, `${path}.${axis}`, 'expected a finite number')
      allFinite = false
    }
  }
  if (!allFinite) {
    return
  }

  const length = Math.hypot(
    value.x as number,
    value.y as number,
    value.z as number,
    value.w as number,
  )
  if (!Number.isFinite(length) || length === 0) {
    pushIssue(issues, path, 'expected a nonzero normalized quaternion')
    return
  }
  if (Math.abs(length - 1) > QUATERNION_UNIT_TOLERANCE) {
    pushIssue(issues, path, 'expected a normalized quaternion')
  }
}

function validateRestShape(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a rest pose object')
    return
  }
  validateVec3Shape(value.position, `${path}.position`, issues)
  validateQuaternionShape(value.rotation, `${path}.rotation`, issues)
  validateVec3Shape(value.scale, `${path}.scale`, issues)
  validateVec3Shape(value.pivot, `${path}.pivot`, issues)
}

export function validateSharedRigSlots(
  value: unknown,
  bindingNames: ReadonlySet<string>,
  path = 'sharedRig.slots',
): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  if (value === undefined) return issues
  if (!Array.isArray(value)) {
    pushIssue(issues, path, 'expected an array of slot definitions')
    return issues
  }
  const ids = new Set<string>()
  value.forEach((slot, index) => {
    const p = `${path}[${index}]`
    if (!isRecord(slot)) { pushIssue(issues, p, 'expected a slot object'); return }
    if (!isNonEmptyString(slot.id)) pushIssue(issues, `${p}.id`, 'expected a non-empty slot id')
    else if (ids.has(slot.id)) pushIssue(issues, `${p}.id`, `duplicate slot id "${slot.id}"`)
    else ids.add(slot.id)
    if (!isNonEmptyString(slot.anchorBinding) || !bindingNames.has(slot.anchorBinding)) {
      pushIssue(issues, `${p}.anchorBinding`, `anchor binding "${String(slot.anchorBinding)}" is not a rig control`)
    }
    if (!Array.isArray(slot.kinds) || slot.kinds.length === 0) {
      pushIssue(issues, `${p}.kinds`, 'expected a non-empty kinds array')
    } else {
      const seen = new Set<string>()
      for (const k of slot.kinds) {
        if (!(RIG_SLOT_KINDS as readonly string[]).includes(k as string)) pushIssue(issues, `${p}.kinds`, `invalid slot kind "${String(k)}" · expected rigid or skin`)
        else if (seen.has(k as string)) pushIssue(issues, `${p}.kinds`, `duplicate slot kind "${String(k)}"`)
        seen.add(k as string)
      }
    }
    if (slot.mountInJoint !== undefined) {
      const m = slot.mountInJoint
      if (!isRecord(m)) pushIssue(issues, `${p}.mountInJoint`, 'expected a mount object')
      else {
        validateVec3Shape(m.position, `${p}.mountInJoint.position`, issues)
        validateQuaternionShape(m.rotation, `${p}.mountInJoint.rotation`, issues)
        validateVec3Shape(m.scale, `${p}.mountInJoint.scale`, issues)
        if (m.pivot !== undefined) validateVec3Shape(m.pivot, `${p}.mountInJoint.pivot`, issues)
      }
    }
    if (typeof slot.required !== 'boolean') pushIssue(issues, `${p}.required`, 'expected a boolean required flag')
    if (slot.allowedBindings !== undefined) {
      if (!Array.isArray(slot.allowedBindings)) pushIssue(issues, `${p}.allowedBindings`, 'expected an array of binding names')
      else {
        const seen = new Set<string>()
        for (const b of slot.allowedBindings) {
          if (!isNonEmptyString(b)) pushIssue(issues, `${p}.allowedBindings`, 'expected non-empty binding names')
          else if (seen.has(b)) pushIssue(issues, `${p}.allowedBindings`, `duplicate allowed binding "${b}"`)
          else if (!bindingNames.has(b)) pushIssue(issues, `${p}.allowedBindings`, `allowed binding "${b}" is not a rig control`)
          seen.add(b as string)
        }
      }
    }
  })
  return issues
}

export function validateSharedRigFamily(
  value: unknown,
  exportNamespace: unknown,
  path = 'sharedRig.family',
): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  if (value === undefined) return issues
  if (!isRecord(value)) { pushIssue(issues, path, 'expected a family metadata object'); return issues }
  if (!isNonEmptyString(value.namespace) || !SHARED_RIG_NAME_PATTERN.test(value.namespace)) {
    pushIssue(issues, `${path}.namespace`, 'expected a namespace of lowercase ASCII letters, digits and underscores, starting with a letter')
  } else if (isNonEmptyString(exportNamespace) && value.namespace !== exportNamespace) {
    pushIssue(issues, `${path}.namespace`, `family namespace "${value.namespace}" must match exportNamespace "${exportNamespace}"`)
  }
  if (typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 1) {
    pushIssue(issues, `${path}.revision`, 'expected a positive integer revision')
  }
  if (!isNonEmptyString(value.profile)) pushIssue(issues, `${path}.profile`, 'expected a non-empty export profile')
  if (value.layoutDigest !== undefined && (!isNonEmptyString(value.layoutDigest) || !/^[0-9a-f]{64}$/.test(value.layoutDigest))) {
    pushIssue(issues, `${path}.layoutDigest`, 'expected a lowercase-hex SHA-256 digest')
  }
  return issues
}

/**
 * Validate a stored declaration on its own terms, without consulting the
 * live scene: unique group ids and binding names, a connected acyclic tree
 * rooted at `rootGroupId`, and finite rest poses with unit rotations. A
 * structurally valid declaration may still be stale against the live
 * hierarchy; {@link evaluateSharedRigCompatibility} reports that instead.
 */
export function validateSharedRigDefinition(
  value: unknown,
  path = 'sharedRig',
): ValidationIssue[] {
  const issues: ValidationIssue[] = []

  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a shared rig declaration object')
    return issues
  }

  if (
    !isNonEmptyString(value.exportNamespace) ||
    !SHARED_RIG_NAME_PATTERN.test(value.exportNamespace)
  ) {
    pushIssue(
      issues,
      `${path}.exportNamespace`,
      'expected a namespace of lowercase ASCII letters, digits and underscores, starting with a letter',
    )
  }

  const rootGroupId = isNonEmptyString(value.rootGroupId)
    ? value.rootGroupId
    : null
  if (rootGroupId === null) {
    pushIssue(issues, `${path}.rootGroupId`, 'expected a non-empty group id')
  }

  if (!Array.isArray(value.controls)) {
    pushIssue(issues, `${path}.controls`, 'expected an array of controls')
    return issues
  }
  if (value.controls.length === 0) {
    pushIssue(
      issues,
      `${path}.controls`,
      'expected at least the root control',
    )
    return issues
  }

  const groupIds = new Set<string>()
  const bindingNames = new Set<string>()
  const parentByGroupId = new Map<string, string | null>()
  const bindingByGroupId = new Map<string, string>()
  let rootControlCount = 0

  value.controls.forEach((control, index) => {
    const controlPath = `${path}.controls[${index}]`
    if (!isRecord(control)) {
      pushIssue(issues, controlPath, 'expected a control object')
      return
    }

    const groupId = isNonEmptyString(control.groupId)
      ? control.groupId
      : null
    if (groupId === null) {
      pushIssue(issues, `${controlPath}.groupId`, 'expected a non-empty group id')
    } else if (groupIds.has(groupId)) {
      pushIssue(
        issues,
        `${controlPath}.groupId`,
        `duplicate control group id "${groupId}"`,
      )
    } else {
      groupIds.add(groupId)
    }

    const bindingName = isNonEmptyString(control.bindingName)
      ? control.bindingName
      : null
    if (bindingName === null || !SHARED_RIG_NAME_PATTERN.test(bindingName)) {
      pushIssue(
        issues,
        `${controlPath}.bindingName`,
        'expected a binding name of lowercase ASCII letters, digits and underscores, starting with a letter',
      )
    } else if (bindingNames.has(bindingName)) {
      pushIssue(
        issues,
        `${controlPath}.bindingName`,
        `duplicate binding name "${bindingName}"`,
      )
    } else {
      bindingNames.add(bindingName)
    }

    const parentGroupId =
      control.parentGroupId === null
        ? null
        : isNonEmptyString(control.parentGroupId)
          ? control.parentGroupId
          : undefined
    if (parentGroupId === undefined) {
      pushIssue(
        issues,
        `${controlPath}.parentGroupId`,
        'expected a parent control group id or null',
      )
    }

    validateRestShape(control.rest, `${controlPath}.rest`, issues)

    if (groupId !== null && parentGroupId !== undefined) {
      parentByGroupId.set(groupId, parentGroupId)
      if (bindingName !== null) {
        bindingByGroupId.set(groupId, bindingName)
      }
      if (parentGroupId === null) {
        rootControlCount += 1
        if (rootGroupId !== null && groupId !== rootGroupId) {
          pushIssue(
            issues,
            `${controlPath}.parentGroupId`,
            `control "${bindingName ?? groupId}" has no parent but is not the rig root "${rootGroupId}"`,
          )
        }
      }
    }
  })

  if (rootGroupId !== null && !groupIds.has(rootGroupId)) {
    pushIssue(
      issues,
      `${path}.rootGroupId`,
      `root group "${rootGroupId}" is not one of the recorded controls`,
    )
  }
  if (rootControlCount !== 1) {
    pushIssue(
      issues,
      `${path}.controls`,
      `expected exactly one root control, received ${rootControlCount}`,
    )
  }

  for (const [groupId, parentGroupId] of parentByGroupId) {
    if (parentGroupId !== null && !groupIds.has(parentGroupId)) {
      pushIssue(
        issues,
        `${path}.controls`,
        `control "${bindingByGroupId.get(groupId) ?? groupId}" references parent "${parentGroupId}" which is not a recorded control`,
      )
    }
  }

  // Every control must reach the root without cycling.
  for (const groupId of parentByGroupId.keys()) {
    const seen = new Set<string>()
    let current: string | null = groupId
    while (current !== null && parentByGroupId.has(current)) {
      if (seen.has(current)) {
        pushIssue(
          issues,
          `${path}.controls`,
          `control "${bindingByGroupId.get(groupId) ?? groupId}" is part of a parent cycle`,
        )
        break
      }
      seen.add(current)
      current = parentByGroupId.get(current) ?? null
    }
  }

  // Skeletal profile (S1): opt-in, format v34 gated by the archive codec.
  const profile = value.profile
  if (profile !== undefined && !(SHARED_RIG_PROFILES as readonly string[]).includes(profile as string)) {
    pushIssue(issues, `${path}.profile`, `expected a rig profile of ${SHARED_RIG_PROFILES.join(' or ')}, received "${String(profile)}"`)
  }
  const skeletal = value.skeletal
  if (profile === 'skin-v1' && skeletal === undefined) {
    pushIssue(issues, `${path}.skeletal`, 'skeletal profile "skin-v1" requires a skeletal declaration with an explicit root joint')
  }
  if (skeletal !== undefined && profile !== 'skin-v1') {
    pushIssue(issues, `${path}.skeletal`, 'skeletal declaration requires profile "skin-v1"')
  }
  if (skeletal !== undefined) {
    if (!isRecord(skeletal)) {
      pushIssue(issues, `${path}.skeletal`, 'expected a skeletal declaration object')
    } else {
      const controlByBinding = new Map<string, Record<string, unknown>>()
      if (Array.isArray(value.controls)) {
        for (const c of value.controls) {
          if (isRecord(c) && isNonEmptyString(c.bindingName)) controlByBinding.set(c.bindingName, c)
        }
      }
      const rootBinding = isNonEmptyString(skeletal.rootBinding) ? skeletal.rootBinding : null
      if (rootBinding === null || !bindingNames.has(rootBinding)) {
        pushIssue(issues, `${path}.skeletal.rootBinding`, `explicit root joint binding "${String(skeletal.rootBinding)}" is not a rig control`)
      }
      if (!Array.isArray(skeletal.joints) || skeletal.joints.length === 0) {
        pushIssue(issues, `${path}.skeletal.joints`, 'expected at least the root joint guide')
      } else {
        const jointBindings = new Set<string>()
        let roots = 0
        skeletal.joints.forEach((joint, j) => {
          const jp = `${path}.skeletal.joints[${j}]`
          if (!isRecord(joint)) { pushIssue(issues, jp, 'expected a joint guide object'); return }
          const b = isNonEmptyString(joint.bindingName) ? joint.bindingName : null
          if (b === null || !bindingNames.has(b)) pushIssue(issues, `${jp}.bindingName`, `joint binding "${String(joint.bindingName)}" is not a rig control`)
          else if (jointBindings.has(b)) pushIssue(issues, `${jp}.bindingName`, `duplicate joint binding "${b}"`)
          else jointBindings.add(b)
          const pb = joint.parentBinding === null ? null : isNonEmptyString(joint.parentBinding) ? joint.parentBinding : undefined
          if (pb === undefined) pushIssue(issues, `${jp}.parentBinding`, 'expected a parent joint binding or null')
          else if (pb === null) {
            roots += 1
            if (rootBinding !== null && b !== rootBinding) pushIssue(issues, `${jp}.parentBinding`, `only the explicit root joint "${rootBinding}" may have no parent`)
          } else if (!bindingNames.has(pb)) {
            pushIssue(issues, `${jp}.parentBinding`, `parent joint binding "${pb}" is not a rig control`)
          } else if (b !== null) {
            const ctrl = controlByBinding.get(b)
            const parentCtrl = controlByBinding.get(pb)
            if (ctrl && parentCtrl && ctrl.parentGroupId !== parentCtrl.groupId) {
              pushIssue(issues, `${jp}.parentBinding`, `joint "${b}" parent binding "${pb}" does not match its recorded control parent`)
            }
          }
          validateVec3Shape(joint.endLocal, `${jp}.endLocal`, issues)
        })
        if (roots !== 1) pushIssue(issues, `${path}.skeletal.joints`, `expected exactly one root joint, received ${roots}`)
        for (const b of bindingNames) {
          if (!jointBindings.has(b)) pushIssue(issues, `${path}.skeletal.joints`, `rig control "${b}" has no skeletal joint guide`)
        }
      }
      // Unit rest scale is a skeletal invariant (design: finite T, unit quat, unit S).
      if (profile === 'skin-v1' && Array.isArray(value.controls)) {
        value.controls.forEach((c, i) => {
          if (!isRecord(c) || !isRecord(c.rest) || !isRecord(c.rest.scale)) return
          const s = c.rest.scale
          for (const axis of ['x', 'y', 'z'] as const) {
            if (isFiniteNumber(s[axis]) && Math.abs((s[axis] as number) - 1) > QUATERNION_UNIT_TOLERANCE) {
              pushIssue(issues, `${path}.controls[${i}].rest.scale.${axis}`, `skeletal control "${String(c.bindingName)}" rest scale must be unit, received ${String(s[axis])}`)
            }
          }
        })
      }
    }
  }

  issues.push(...validateSharedRigSlots(value.slots, bindingNames, `${path}.slots`))
  issues.push(...validateSharedRigFamily(value.family, value.exportNamespace, `${path}.family`))
  if (value.libraryClips !== undefined) {
    issues.push(
      ...validateAnimationClips(value.libraryClips, groupIds, `${path}.libraryClips`),
    )
  }

  return issues
}

/** Add/replace one slot on a definition; throws on invalid or duplicate id. */
export function upsertSharedRigSlot(
  definition: SharedRigDefinition,
  slot: SharedRigSlot,
): SharedRigDefinition {
  const bindings = new Set(definition.controls.map((c) => c.bindingName))
  const issues = validateSharedRigSlots([slot], bindings)
  if (issues.length > 0) throw new Error(`invalid rig slot: ${issues.map((i) => i.message).join('; ')}`)
  const current = definition.slots ?? []
  const next = current.some((s) => s.id === slot.id)
    ? current.map((s) => (s.id === slot.id ? cloneSharedRigSlot(slot) : cloneSharedRigSlot(s)))
    : [...current.map(cloneSharedRigSlot), cloneSharedRigSlot(slot)]
  return { ...cloneSharedRig(definition), slots: next }
}

export function removeSharedRigSlot(
  definition: SharedRigDefinition,
  slotId: string,
): SharedRigDefinition {
  const current = definition.slots ?? []
  if (!current.some((s) => s.id === slotId)) throw new Error(`unknown rig slot "${slotId}"`)
  const next = current.filter((s) => s.id !== slotId).map(cloneSharedRigSlot)
  const cloned = cloneSharedRig(definition)
  if (next.length === 0) delete cloned.slots
  else cloned.slots = next
  return cloned
}

/** Session edit declaring a slot on the document's Shared Rig. Undoable. */
export function declareRigSlotEdit(slot: SharedRigSlot): DocumentEdit {
  return (document) => {
    if (document.sharedRig === undefined) throw new Error('cannot declare rig slot: project has no shared rig')
    if ((document.sharedRig.slots ?? []).some((s) => s.id === slot.id)) {
      throw new Error(`invalid rig slot: duplicate slot id "${slot.id}"`)
    }
    return { ...document, sharedRig: upsertSharedRigSlot(document.sharedRig, slot) }
  }
}

export function removeRigSlotEdit(slotId: string): DocumentEdit {
  return (document) => {
    if (document.sharedRig === undefined) throw new Error('cannot remove rig slot: project has no shared rig')
    return { ...document, sharedRig: removeSharedRigSlot(document.sharedRig, slotId) }
  }
}

export function setRigFamilyEdit(family: SharedRigFamilyMetadata): DocumentEdit {
  return (document) => {
    if (document.sharedRig === undefined) throw new Error('cannot set rig family: project has no shared rig')
    const issues = validateSharedRigFamily(family, document.sharedRig.exportNamespace)
    if (issues.length > 0) throw new Error(`invalid rig family: ${issues.map((i) => i.message).join('; ')}`)
    return { ...document, sharedRig: { ...cloneSharedRig(document.sharedRig), family: cloneSharedRigFamily(family) } }
  }
}

function vec3Within(
  left: Vec3,
  right: Vec3,
  tolerance: number,
): boolean {
  return (
    Math.abs(left.x - right.x) <= tolerance &&
    Math.abs(left.y - right.y) <= tolerance &&
    Math.abs(left.z - right.z) <= tolerance
  )
}

function normalizeQuaternion(value: Quaternion): Quaternion | null {
  const length = Math.hypot(value.x, value.y, value.z, value.w)
  if (!Number.isFinite(length) || length === 0) {
    return null
  }
  return {
    x: value.x / length,
    y: value.y / length,
    z: value.z / length,
    w: value.w / length,
  }
}

function rotationsMatch(left: Quaternion, right: Quaternion): boolean {
  const a = normalizeQuaternion(left)
  const b = normalizeQuaternion(right)
  if (a === null || b === null) {
    return false
  }
  // q and -q describe the same orientation, so compare unsigned.
  const dot = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w
  return Math.abs(dot) > 1 - SHARED_RIG_REST_TOLERANCE
}

/**
 * Compare the stored declaration with the live pivot hierarchy. Returns
 * `null` when the project declares no Shared Rig. Each diagnostic names its
 * control by binding name and says what changed: a missing group, a changed
 * parent, or a changed rest field (position, rotation, scale or pivot).
 * Display-label renames and mesh attachment changes are not diagnostics.
 */
export function evaluateSharedRigCompatibility(
  document: ProjectDocument,
): SharedRigCompatibility | null {
  const definition = document.sharedRig
  if (definition === undefined) {
    return null
  }

  const diagnostics: SharedRigDiagnostic[] = []
  for (const control of definition.controls) {
    const live = document.groups.find((group) => group.id === control.groupId)
    if (live === undefined) {
      diagnostics.push({
        kind: 'missing-control',
        bindingName: control.bindingName,
        groupId: control.groupId,
        message: `Control "${control.bindingName}" is missing from the project`,
      })
      continue
    }

    if (live.parentGroupId !== control.parentGroupId) {
      diagnostics.push({
        kind: 'changed-parent',
        bindingName: control.bindingName,
        groupId: control.groupId,
        expected: control.parentGroupId,
        actual: live.parentGroupId,
        message: `Control "${control.bindingName}" was reparented`,
      })
    }

    const fields: SharedRigRestField[] = [
      'position',
      'rotation',
      'scale',
      'pivot',
    ]
    for (const field of fields) {
      const expected = control.rest[field]
      const actual = live[field]
      const matches =
        field === 'rotation'
          ? rotationsMatch(
              expected as Quaternion,
              actual as Quaternion,
            )
          : vec3Within(
              expected as Vec3,
              actual as Vec3,
              SHARED_RIG_REST_TOLERANCE,
            )
      if (!matches) {
        const recorded =
          field === 'rotation'
            ? cloneQuaternion(expected as Quaternion)
            : cloneVec3(expected as Vec3)
        const current =
          field === 'rotation'
            ? cloneQuaternion(actual as Quaternion)
            : cloneVec3(actual as Vec3)
        diagnostics.push({
          kind: 'changed-rest',
          bindingName: control.bindingName,
          groupId: control.groupId,
          field,
          expected: recorded,
          actual: current,
          message:
            field === 'pivot'
              ? `Control "${control.bindingName}" rest pivot changed`
              : `Control "${control.bindingName}" rest ${field} changed`,
        })
      }
    }
  }

  return {
    status: diagnostics.length === 0 ? 'compatible' : 'changed',
    exportNamespace: definition.exportNamespace,
    rootGroupId: definition.rootGroupId,
    diagnostics,
  }
}
