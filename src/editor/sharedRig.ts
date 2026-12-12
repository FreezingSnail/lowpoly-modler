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

import { QUATERNION_UNIT_TOLERANCE } from './animationClipValidation'
import type {
  GroupRecord,
  ProjectDocument,
  Quaternion,
  ValidationIssue,
  Vec3,
} from './document'
import { socketOf } from './document'
import type { DocumentEdit } from './session'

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

/** The one Shared Rig declaration a project may carry. */
export interface SharedRigDefinition {
  /** Unique project-local export namespace, for example `car`. */
  exportNamespace: string
  /** Top-level group the declaration was captured from. */
  rootGroupId: string
  /** Controls in captured tree order; the root control comes first. */
  controls: SharedRigControl[]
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
    })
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

  return issues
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
