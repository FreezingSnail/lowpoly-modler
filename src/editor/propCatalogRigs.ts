/** Native, rest preserving rig definitions for built in prop documents. */
import { createGroup, createIdentityTransform, type ProjectDocument, type Vec3 } from './document'
import { reparentNode } from './rigEdits'
import { findNode } from './groupNodes'

export interface CatalogJointDefinition {
  id: string
  name: string
  pivot: Vec3
  members: readonly string[]
  parent?: string
}

const joint = (id: string, name: string, pivot: [number, number, number], members: string[], parent?: string): CatalogJointDefinition => ({
  id, name, pivot: { x: pivot[0], y: pivot[1], z: pivot[2] }, members, ...(parent ? { parent } : {}),
})

/** Provisional controls; later catalog batches extend this single registry. */
export const catalogJointDefinitions: Readonly<Record<string, readonly CatalogJointDefinition[]>> = {
  'left-support-hand': [joint('little-finger', 'Little finger', [-.1425, .51, 0], ['finger-3', 'knuckle-3', 'tip-3'])],
  wheel: [joint('wheel-hub', 'Wheel', [0, 0, 0], ['tire', 'rim', 'hub'])],
  hinge: [joint('hinge-leaf', 'Left hinge leaf', [-.54, .5, 0], ['leaf-left', 'screw-0-0', 'screw-0-1'])],
  crate: [joint('crate-handle', 'Crate handle', [0, .82, 0], ['handle'])],
}

/**
 * Add authored control groups while preserving every existing world matrix.
 * Validation is performed against a private clone, so a bad definition cannot
 * leave a partially rigged catalog asset.
 */
export function planCatalogRig(document: ProjectDocument, definitions: readonly CatalogJointDefinition[]): ProjectDocument {
  let result = structuredClone(document)
  const root = result.groups.find(group => group.parentGroupId === null && group.id.startsWith('group-prop-'))
  if (!root) throw new Error('Catalog rig requires one prop root group.')
  const used = new Set<string>()
  const ids = new Set([...result.groups.map(node => node.id), ...result.parts.map(node => node.id)])
  const jointIds = new Map<string, string>()
  for (const definition of definitions) {
    if (jointIds.has(definition.id)) throw new Error(`Duplicate catalog joint: ${definition.id}`)
    const groupId = `${root.id}-joint-${definition.id}`
    if (ids.has(groupId)) throw new Error(`Catalog joint id already exists: ${groupId}`)
    const parentId = definition.parent ? jointIds.get(definition.parent) : root.id
    if (!parentId) throw new Error(`Unknown catalog joint parent: ${definition.parent}`)
    const control = createGroup({ id: groupId, name: definition.name, parentGroupId: root.id,
      transform: { ...createIdentityTransform(), position: definition.pivot } })
    result.groups.push(control)
    if (parentId !== root.id) result = reparentNode(result, groupId, parentId)
    jointIds.set(definition.id, groupId)
    for (const memberKey of definition.members) {
      const memberId = result.parts.find(part => part.id === memberKey || part.id.endsWith(`-${memberKey}`))?.id
        ?? result.groups.find(group => group.id === memberKey || group.id.endsWith(`-${memberKey}`))?.id
        ?? memberKey
      if (used.has(memberId)) throw new Error(`Catalog node has duplicate joint ownership: ${memberId}`)
      const member = findNode(result, memberId)
      if (!member || member.id === root.id || member.id === groupId) throw new Error(`Unknown catalog rig member: ${memberKey}`)
      result = reparentNode(result, memberId, groupId)
      used.add(memberId)
    }
  }
  return result
}

export function rigBuiltInProp(id: string, document: ProjectDocument): ProjectDocument {
  const definitions = catalogJointDefinitions[id]
  return definitions ? planCatalogRig(document, definitions) : document
}
