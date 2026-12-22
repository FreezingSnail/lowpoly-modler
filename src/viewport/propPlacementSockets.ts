import {
  assertValidProjectDocument,
  socketOf,
  type GroupRecord,
  type ProjectDocument,
} from '../editor/document'
import type { PropInsertPlan } from '../editor/propInsert'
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
 * role compatibility, transforms, animation, and solved placement.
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
      const result = planSocketFit(plan.document, {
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
