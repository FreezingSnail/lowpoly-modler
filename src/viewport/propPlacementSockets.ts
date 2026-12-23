import {
  assertValidProjectDocument,
  socketOf,
  type GroupRecord,
  type ProjectDocument,
} from '../editor/document'
import type { PropInsertPlan } from '../editor/propInsert'
import { reparentNodeToFollow } from '../editor/rigEdits'
import type { DocumentEdit } from '../editor/session'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import { planSocketFit, type SocketFitPlan } from '../scene/socketFit'

export interface PropSocketAttachment {
  movingSocketId: string
  targetSocketId: string
  movingName: string
  targetName: string
  fit: string
  plan: SocketFitPlan
  distanceM: number
  angleDegrees: number
}

export interface PropSocketAttachmentResult {
  attachments: PropSocketAttachment[]
  unavailable: Array<{ targetSocketId: string; name: string; message: string }>
}

function fitHint(group: GroupRecord): string | null {
  const value = group.extras?.modlerFit
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

function ancestorChain(document: ProjectDocument, id: string): Set<string> {
  const groups = new Map(document.groups.map((group) => [group.id, group]))
  const result = new Set<string>([id])
  let parent = groups.get(id)?.parentGroupId ?? null
  while (parent !== null && !result.has(parent)) {
    result.add(parent)
    parent = groups.get(parent)?.parentGroupId ?? null
  }
  return result
}

function descendantIds(document: ProjectDocument, rootId: string): Set<string> {
  const ids = new Set<string>([rootId])
  const queue = [rootId]
  while (queue.length > 0) {
    const parent = queue.shift()!
    for (const group of document.groups) {
      if (group.parentGroupId === parent && !ids.has(group.id)) {
        ids.add(group.id)
        queue.push(group.id)
      }
    }
    for (const part of document.parts) {
      if (part.parentGroupId === parent) ids.add(part.id)
    }
  }
  return ids
}

/**
 * Find authored, compatible socket fits between an inserted prop and the
 * committed scene. The existing socket planner remains the authority for
 * role compatibility, transforms, and solved placement. The fit is solved
 * at REST (clips stripped for the solve only): both Align (one-time
 * placement) and Attach (reparent under the target socket group) are
 * rest-based operations, so an animated target is offered rather than
 * refused as `animated-target` — posing afterwards is exactly what
 * distinguishes the two outcomes.
 */
export function findPropSocketAttachments(
  plan: PropInsertPlan,
  lockedNodeIds: ReadonlySet<string> = new Set(),
): PropSocketAttachmentResult {
  const insertedGroupIds = new Set(
    plan.document.groups.slice(plan.base.groups.length).map((group) => group.id),
  )
  const movingSockets = plan.document.groups.filter(
    (group) => insertedGroupIds.has(group.id) && socketOf(group) !== null && fitHint(group) !== null,
  )
  const targetSockets = plan.base.groups.filter((group) => socketOf(group) !== null)
  const attachments: PropSocketAttachment[] = []
  const unavailable: PropSocketAttachmentResult['unavailable'] = []

  for (const moving of movingSockets) {
    const movingFit = fitHint(moving)
    if (movingFit === null) continue
    for (const target of targetSockets) {
      const targetName = socketOf(target)?.name ?? target.name
      if (fitHint(target) !== movingFit) {
        unavailable.push({targetSocketId: target.id, name: targetName, message: `Does not match ${movingFit}.`})
        continue
      }
      const ancestors = ancestorChain(plan.base, target.id)
      const targetRootId = [...ancestors].at(-1) ?? target.id
      const targetAssembly = descendantIds(plan.base, targetRootId)
      const locked = [...new Set([...ancestors, ...targetAssembly])]
        .find((id) => lockedNodeIds.has(id))
      if (locked !== undefined) {
        unavailable.push({targetSocketId: target.id, name: targetName, message: 'Target assembly is locked.'})
        continue
      }
      const result = planSocketFit({...plan.document, clips: []}, {
        movingRootId: plan.rootId,
        movingSocketId: moving.id,
        targetSocketId: target.id,
        rollDegrees: 0,
      })
      if (!result.ok) {
        unavailable.push({targetSocketId: target.id, name: targetName, message: result.message})
        continue
      }
      attachments.push({
        movingSocketId: moving.id,
        targetSocketId: target.id,
        movingName: moving.name,
        targetName,
        fit: movingFit,
        plan: result.plan,
        distanceM: result.distanceM,
        angleDegrees: result.angleDegrees,
      })
    }
  }
  return {attachments, unavailable}
}

/** Build the exact preview document described by a compatible fit. */
export function applyPropSocketAttachment(
  plan: PropInsertPlan,
  attachment: PropSocketAttachment,
): PropInsertPlan {
  const root = plan.document.groups.find((group) => group.id === plan.rootId)
  if (root === undefined) throw new Error('Inserted prop root no longer exists.')
  if (!plan.document.groups.some((group) => group.id === attachment.movingSocketId)) {
    throw new Error('Moving socket no longer exists.')
  }
  if (!plan.base.groups.some((group) => group.id === attachment.targetSocketId)) {
    throw new Error('Target socket is no longer available.')
  }
  const document: ProjectDocument = {
    ...plan.document,
    groups: plan.document.groups.map((group) => group.id === plan.rootId
      ? {...group, position: attachment.plan.position, rotation: attachment.plan.rotation, scale: attachment.plan.scale}
      : group),
  }
  assertValidProjectDocument(document)
  return {...plan, document}
}

// --- Align vs Attach (X10 trial, lowpoly-modler-c6e1.10) -------------------

/**
 * Align is the existing one-time socket fit: the moving root is posed once
 * in its current parent and does NOT follow the target afterwards. Attach
 * composes that same solved fit with a rigid reparent under the target
 * socket group (the owning group), in one pure document transformation, so
 * later posing of the target's ancestors carries the prop. Attach solves
 * at the REST pose: authored keys on the target side are the reason to
 * attach, not a conflict, while the moving root's own keys are converted
 * into the new parent frame (see `reparentNodeToFollow`) and descendant
 * keys keep their local meaning untouched.
 */
export interface PropSocketPlacementOptions {
  movingRootId: string
  movingSocketId: string
  targetSocketId: string
  rollDegrees?: number
  offset?: { x: number; y: number; z: number }
  lockedNodeIds?: ReadonlySet<string>
}

export type PropSocketPlacementResult =
  | {
      ok: true
      document: ProjectDocument
      /** Group the moving root is (or would be) parented under. */
      owningGroupId: string
      fit: SocketFitPlan
    }
  | { ok: false; code: string; message: string }

function refuse(code: string, message: string): PropSocketPlacementResult {
  return { ok: false, code, message }
}

/** Apply a solved fit pose to the moving root inside `document`. */
function withFitPose(
  document: ProjectDocument,
  rootId: string,
  fit: SocketFitPlan,
): ProjectDocument {
  const pose = { position: fit.position, rotation: fit.rotation, scale: fit.scale }
  return {
    ...document,
    groups: document.groups.map((group) =>
      group.id === rootId ? { ...group, ...pose } : group),
    parts: document.parts.map((part) =>
      part.id === rootId ? { ...part, ...pose } : part),
  }
}

/**
 * First effectively-locked part inside `rootId`'s subtree. UI lock sets
 * carry PART ids; library/test lock sets may carry group ids, so a part
 * counts as locked when its own id or any ancestor group id is locked.
 */
function firstLockedPartIn(
  document: ProjectDocument,
  rootId: string,
  locked: ReadonlySet<string>,
) {
  const subtree = descendantIds(document, rootId)
  return document.parts.find(
    (part) =>
      subtree.has(part.id) &&
      (locked.has(part.id) ||
        (part.parentGroupId !== null &&
          [...ancestorChain(document, part.parentGroupId)].some((id) =>
            locked.has(id),
          ))),
  )
}

/**
 * Shared preflight for attach: rest-pose fit (clips ignored for the solve
 * only), cycle and lock refusals with reasons. Returns the fitted
 * document (clips intact) or a refusal; never mutates the input.
 *
 * Lock policy (X10 trial, deliberate): attach refuses when (a) any part in
 * the moving subtree is effectively locked, or (b) any part in the target
 * socket group's subtree is effectively locked (the target socket is a
 * group, so "the target part itself locked" is its parts, covered by b).
 * This diverges from the pre-existing insert-flow check (whole top-root
 * assembly) and snap-sockets (moving assembly parts only): attach is
 * stricter on the target side because it reparents into that subtree, and
 * part-precise so the refusal can name the offending part and side.
 * Those other policies are unchanged by this trial.
 */
function planAlignedDocument(
  document: ProjectDocument,
  options: PropSocketPlacementOptions,
): PropSocketPlacementResult {
  const movingExists =
    document.groups.some((group) => group.id === options.movingRootId) ||
    document.parts.some((part) => part.id === options.movingRootId)
  if (!movingExists) {
    return refuse(
      'unknown-moving-root',
      `Moving assembly "${options.movingRootId}" no longer exists.`,
    )
  }
  if (!document.groups.some((group) => group.id === options.targetSocketId)) {
    return refuse(
      'unknown-socket',
      `Target socket "${options.targetSocketId}" no longer exists.`,
    )
  }
  // Attach would parent the moving root under the target socket group, so
  // that group must not sit inside the moving subtree (cycle).
  if (descendantIds(document, options.movingRootId).has(options.targetSocketId)) {
    return refuse(
      'cyclic',
      'Attaching would make the assembly a descendant of itself.',
    )
  }
  const locked = options.lockedNodeIds
  if (locked !== undefined && locked.size > 0) {
    const movingPart = firstLockedPartIn(document, options.movingRootId, locked)
    if (movingPart !== undefined) {
      return refuse(
        'locked',
        `Moving assembly part "${movingPart.name}" is locked.`,
      )
    }
    if (locked.has(options.movingRootId)) {
      const root = document.groups.find((g) => g.id === options.movingRootId) ??
        document.parts.find((p) => p.id === options.movingRootId)
      return refuse(
        'locked',
        `Moving assembly part "${root?.name ?? options.movingRootId}" is locked.`,
      )
    }
    const targetPart = firstLockedPartIn(document, options.targetSocketId, locked)
    if (targetPart !== undefined) {
      return refuse(
        'locked',
        `Target socket part "${targetPart.name}" is locked.`,
      )
    }
    if (locked.has(options.targetSocketId)) {
      const socketGroup = document.groups.find((g) => g.id === options.targetSocketId)
      return refuse(
        'locked',
        `Target socket part "${socketGroup?.name ?? options.targetSocketId}" is locked.`,
      )
    }
  }
  const fit = planSocketFit({ ...document, clips: [] }, {
    movingRootId: options.movingRootId,
    movingSocketId: options.movingSocketId,
    targetSocketId: options.targetSocketId,
    rollDegrees: options.rollDegrees ?? 0,
    offset: options.offset,
  })
  if (!fit.ok) return refuse(fit.code, fit.message)
  return {
    ok: true,
    document: withFitPose(document, options.movingRootId, fit.plan),
    owningGroupId: options.targetSocketId,
    fit: fit.plan,
  }
}

/**
 * Attach: solve the same fit, then rigid-reparent the moving root under
 * the owning (target socket) group so it follows that group's posing.
 * One pure transformation — commit it through one `EditorSession.apply`
 * (see `propSocketAttachEdit`) for exactly one undo step. Refusals carry
 * a reason and leave the input document untouched. Drop semantics: any
 * animation of the prop's OLD parent chain stops applying after attach;
 * only the new owning group's posing (plus the prop's converted own keys)
 * moves it from then on.
 */
export function applyPropSocketAttach(
  document: ProjectDocument,
  options: PropSocketPlacementOptions,
): PropSocketPlacementResult {
  const aligned = planAlignedDocument(document, options)
  if (!aligned.ok) return aligned
  let attached: ProjectDocument
  try {
    attached = reparentNodeToFollow(
      aligned.document,
      options.movingRootId,
      options.targetSocketId,
    )
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Attach reparent failed.'
    const code = /descendant/.test(message)
      ? 'cyclic'
      : /preserving motion|shear|non-invertible|mirroring/.test(message)
        ? 'not-representable'
        : 'attach-failed'
    return refuse(code, message)
  }
  // Rest world must survive the composition exactly; following happens
  // only through later posing of the new parent chain.
  const rootBefore = aligned.document.groups.find((g) => g.id === options.movingRootId) ??
    aligned.document.parts.find((p) => p.id === options.movingRootId)!
  const rootAfter = attached.groups.find((g) => g.id === options.movingRootId) ??
    attached.parts.find((p) => p.id === options.movingRootId)!
  const worldBefore = createNodeWorldMatrix(rootBefore, aligned.document)
  const worldAfter = createNodeWorldMatrix(rootAfter, attached)
  const drift = worldBefore.elements.reduce(
    (worst, value, index) =>
      Math.max(worst, Math.abs(value - worldAfter.elements[index])),
    0,
  )
  if (!(drift <= 1e-6 * Math.max(1, ...worldBefore.elements.map(Math.abs)))) {
    return refuse(
      'not-representable',
      'Attach would move the prop at rest; refusing instead of approximating.',
    )
  }
  assertValidProjectDocument(attached)
  return { ok: true, document: attached, owningGroupId: options.targetSocketId, fit: aligned.fit }
}

export interface PropSocketAttachAvailability {
  available: boolean
  owningGroupId: string | null
  /** Human reason when attach is not offerable; null when available. */
  reason: string | null
}

/** UI gate for Attach: available only when a legal owning group exists. */
export function propSocketAttachAvailability(
  document: ProjectDocument,
  options: PropSocketPlacementOptions,
): PropSocketAttachAvailability {
  const result = applyPropSocketAttach(document, options)
  return result.ok
    ? { available: true, owningGroupId: result.owningGroupId, reason: null }
    : { available: false, owningGroupId: null, reason: result.message }
}

/** One-undo session edit composing align + attach; throws with the reason. */
export function propSocketAttachEdit(
  options: PropSocketPlacementOptions,
): DocumentEdit {
  return (document) => {
    const result = applyPropSocketAttach(document, options)
    if (!result.ok) throw new Error(result.message)
    return result.document
  }
}

/** Attach variant for the transient prop-insert plan (still one commit). */
export function applyPropSocketAttachToPlan(
  plan: PropInsertPlan,
  options: Omit<PropSocketPlacementOptions, 'movingRootId'>,
  lockedNodeIds?: ReadonlySet<string>,
): PropSocketPlacementResult & { plan?: PropInsertPlan } {
  const result = applyPropSocketAttach(plan.document, {
    ...options,
    movingRootId: plan.rootId,
    lockedNodeIds,
  })
  if (!result.ok) return result
  return { ...result, plan: { ...plan, document: result.document } }
}

/**
 * Visible refusal notes for the placement controls (X10 F1): an attach
 * refusal for the selected option, or — when no option is selected — one
 * note per unavailable target socket, so a blocked socket (locked,
 * animated-only blocker now solved, …) is never silently absent.
 */
export function propSocketPlacementNotes(
  result: PropSocketAttachmentResult,
  selectedTargetSocketId: string | null,
  attachRefusal: string | null,
): string[] {
  if (selectedTargetSocketId !== null) {
    return attachRefusal === null
      ? []
      : [`Attach unavailable: ${attachRefusal}`]
  }
  const notes: string[] = []
  for (const item of result.unavailable) {
    const note = `Attach to ${item.name} unavailable: ${item.message}`
    if (!notes.includes(note)) notes.push(note)
  }
  return notes
}
