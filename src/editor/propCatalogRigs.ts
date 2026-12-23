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
  'left-support-hand': [
    joint('index-base', 'Index finger', [-.1425, .51, .018], ['finger-0']),
    joint('index-knuckle', 'Index knuckle', [-.1425, .558, .018], ['knuckle-0', 'tip-0'], 'index-base'),
    joint('middle-base', 'Middle finger', [-.0475, .51, .018], ['finger-1']),
    joint('middle-knuckle', 'Middle knuckle', [-.0475, .558, .018], ['knuckle-1', 'tip-1'], 'middle-base'),
    joint('ring-base', 'Ring finger', [.0475, .51, .018], ['finger-2']),
    joint('ring-knuckle', 'Ring knuckle', [.0475, .558, .018], ['knuckle-2', 'tip-2'], 'ring-base'),
    joint('little-base', 'Little finger', [.1425, .51, .018], ['finger-3']),
    joint('little-knuckle', 'Little knuckle', [.1425, .558, .018], ['knuckle-3', 'tip-3'], 'little-base'),
    joint('thumb-base', 'Thumb', [-.202, .30, .08], ['thumb']),
    joint('thumb-tip', 'Thumb tip', [-.153, .34, .16], ['thumb-tip'], 'thumb-base'),
  ],
  'right-grip-hand': [
    joint('index-base', 'Index finger', [.1425, .51, .018], ['finger-0']),
    joint('index-knuckle', 'Index knuckle', [.1425, .558, .018], ['knuckle-0', 'tip-0'], 'index-base'),
    joint('middle-base', 'Middle finger', [.0475, .51, .018], ['finger-1']),
    joint('middle-knuckle', 'Middle knuckle', [.0475, .558, .018], ['knuckle-1', 'tip-1'], 'middle-base'),
    joint('ring-base', 'Ring finger', [-.0475, .51, .018], ['finger-2']),
    joint('ring-knuckle', 'Ring knuckle', [-.0475, .558, .018], ['knuckle-2', 'tip-2'], 'ring-base'),
    joint('little-base', 'Little finger', [-.1425, .51, .018], ['finger-3']),
    joint('little-knuckle', 'Little knuckle', [-.1425, .558, .018], ['knuckle-3', 'tip-3'], 'little-base'),
    joint('thumb-base', 'Thumb', [.202, .30, .08], ['thumb']),
    joint('thumb-tip', 'Thumb tip', [.153, .34, .16], ['thumb-tip'], 'thumb-base'),
  ],
  'open-hand': [
    joint('index-base', 'Index finger', [.1425, .45, 0], ['finger-0']),
    joint('middle-base', 'Middle finger', [.0475, .45, 0], ['finger-1']),
    joint('ring-base', 'Ring finger', [-.0475, .45, 0], ['finger-2']),
    joint('little-base', 'Little finger', [-.1425, .45, 0], ['finger-3']),
    joint('thumb-base', 'Thumb', [.202, .30, .08], ['thumb']),
    joint('thumb-tip', 'Thumb tip', [.253, .34, .16], ['thumb-tip'], 'thumb-base'),
  ],
  fist: [
    joint('knuckle-1', 'Knuckle 1', [-.15, .76, .04], ['knuckle-0']),
    joint('knuckle-2', 'Knuckle 2', [0, .76, .04], ['knuckle-1']),
    joint('knuckle-3', 'Knuckle 3', [.15, .76, .04], ['knuckle-2']),
    joint('thumb', 'Thumb', [.28, .5, .04], ['thumb']),
  ],
  forearm: [joint('wrist', 'Wrist', [0, .12, 0], ['wrist'])],
  torso: [
    joint('left-shoulder', 'Left shoulder', [-.52, 1.1, 0], ['shoulder-left']),
    joint('right-shoulder', 'Right shoulder', [.52, 1.1, 0], ['shoulder-right']),
  ],
  helmet: [joint('visor', 'Visor', [0, .75, .38], ['visor'])],
  boot: [joint('ankle', 'Boot upper', [-.16, .16, 0], ['ankle', 'tongue', 'lace-0', 'lace-1', 'lace-2'])],
  backpack: [joint('flap', 'Backpack flap', [0, 1.26, .04], ['lid'])],
  wheel: [joint('wheel-hub', 'Wheel', [0, 0, 0], ['tire', 'rim', 'hub'])],
  handle: [
    joint('left-grip', 'Left end grip', [-.53, .10, 0], ['end-left']),
    joint('right-grip', 'Right end grip', [.53, .10, 0], ['end-right']),
  ],
  'cart-chassis': [
    joint('rear-axle', 'Rear axle', [-.52, .5, 0], ['axle--1', 'socket-0', 'socket-1']),
    joint('front-axle', 'Front axle', [.52, .5, 0], ['axle-1', 'socket-2', 'socket-3']),
  ],
  axle: [joint('axle-shaft', 'Axle', [0, .1, 0], ['shaft', 'cap-left', 'cap-right'])],
  seat: [joint('seat-cushion', 'Seat cushion', [0, .55, 0], ['cushion'])],
  bolt: [joint('bolt-head', 'Bolt head', [0, .55, 0], ['head'])],
  headlamp: [joint('headlamp-aim', 'Headlamp', [0, .34, -.08], ['housing', 'lens'])],
  gear: [joint('gear', 'Gear', [0, .5, 0], ['core', 'bore', ...Array.from({ length: 8 }, (_, i) => `tooth-${i}`)])],
  'pipe-elbow': [joint('pipe', 'Pipe elbow', [0, .52, 0], ['bend', 'inlet', 'outlet'])],
  vent: Array.from({ length: 5 }, (_, i) => joint(`slat-${i}`, `Vent slat ${i + 1}`, [0, .5 + [-.28, -.14, 0, .14, .28][i], .12], [`slat-${i}`])),
  thruster: [
    joint('nozzle', 'Exhaust nozzle', [0, .22, 0], ['nozzle', 'core']),
    joint('fin-left', 'Left stabilizer fin', [-.38, .62, 0], ['fin-0']),
    joint('fin-right', 'Right stabilizer fin', [.38, .62, 0], ['fin-1']),
  ],
  'control-lever': [joint('lever', 'Lever', [0, .24, 0], ['stem', 'grip'])],
  'radio-case': [joint('radio-case', 'Radio case', [0, .55, 0], ['shell', 'face', 'display', 'grille', 'foot-left', 'foot-right'])],
  'tuning-knob': [joint('tuning-dial', 'Tuning dial', [0, .15, 0], ['dial', 'index'])],
  antenna: [
    joint('antenna-base', 'Antenna base', [0, .12, 0], ['mount', 'lower']),
    joint('antenna-upper', 'Upper mast', [0, .55, 0], ['upper', 'tip'], 'antenna-base'),
  ],
  'speaker-grille': [joint('speaker-grille', 'Speaker grille', [0, .5, 0], ['frame', ...Array.from({ length: 25 }, (_, i) => `hole-${Math.floor(i / 5)}-${i % 5}`)])],
  'push-button': [joint('button-cap', 'Button cap', [0, .24, 0], ['cap', 'indicator'])],
  dial: [joint('dial-pointer', 'Dial pointer', [0, .24, 0], ['needle'])],
  'shop-wall': [joint('shop-wall', 'Shop wall', [0, .7, 0], ['wall', 'base', 'cornice', 'left-pier', 'right-pier'])],
  window: [joint('window-frame', 'Window', [0, .53, 0], ['sill', 'top', 'left', 'right', 'glass', 'mullion'])],
  door: [joint('door-leaf', 'Door leaf', [-.45, .65, 0], ['leaf', 'upper-panel', 'lower-panel', 'handle'])],
  awning: [joint('canopy', 'Awning canopy', [0, .72, 0], ['canopy', 'stripe-0', 'stripe-1', 'stripe-2', 'stripe-3', 'valance'])],
  'hanging-sign': [joint('sign-board', 'Hanging sign', [0, .92, -.25], ['board', 'face', 'chain-left', 'chain-right'])],
  planter: [joint('plant', 'Plant', [0, .49, 0], ['stem-0', 'stem-1', 'stem-2', 'leaf-left', 'leaf-right'])],
  stool: [joint('stool', 'Stool', [0, .30, 0], ['group-prop-starter'])],
  rock: [joint('stone', 'Rock', [0, .42, 0], ['main', 'facet-left', 'facet-top'])],
  tree: [joint('crown', 'Tree crown', [0, 1.02, 0], ['lower-crown', 'upper-crown', 'top'])],
  barrel: [joint('lid', 'Barrel lid', [0, 1.1, 0], ['top'])],
  'fence-segment': [joint('fence', 'Fence segment', [-.9, .7, 0], ['rail-top', 'rail-bottom', 'picket-0', 'picket-1', 'picket-2', 'picket-3', 'cap-0', 'cap-1'])],
  hinge: [joint('hinge-leaf', 'Left hinge leaf', [-.54, .5, 0], ['leaf-left', 'screw-0-0', 'screw-0-1'])],
  crate: [joint('crate-handle', 'Crate handle', [0, .82, 0], ['handle'])],
}

/** A compact browser caption describing the authored moving controls. */
export function catalogMotionDescription(id: string): string | null {
  const definitions = catalogJointDefinitions[id]
  if (definitions === undefined || definitions.length === 0) return null
  const names = definitions.map((definition) => definition.name)
  if (names.length === 1) return `Move ${names[0]} as a unit`
  const shown = names.slice(0, 3).join(', ')
  return `Move ${shown}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`
}

/**
 * Add authored control groups while preserving every existing world matrix.
 * Validation is performed against a private clone, so a bad definition cannot
 * leave a partially rigged catalog asset.
 */
export function planCatalogRig(
  document: ProjectDocument,
  definitions: readonly CatalogJointDefinition[],
  rootId?: string,
): ProjectDocument {
  let result = structuredClone(document)
  const root = rootId === undefined
    ? result.groups.find(group => group.parentGroupId === null && group.id.startsWith('group-prop-'))
    : result.groups.find(group => group.id === rootId && group.parentGroupId === null)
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
      const scopedId = rootId === undefined
        ? null
        : rootId.startsWith('group-prop-') && !memberKey.startsWith('part-') && !memberKey.startsWith('group-')
          ? `${rootId.slice('group-prop-'.length)}-${memberKey}`
          : memberKey
      const memberId = result.parts.find(part => part.id === memberKey || part.id === scopedId || (rootId === undefined && part.id.endsWith(`-${memberKey}`)))?.id
        ?? result.groups.find(group => group.id === memberKey || group.id === scopedId || (rootId === undefined && group.id.endsWith(`-${memberKey}`)))?.id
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
  const rootId = id === 'stool' ? 'group-prop-stool' : `group-prop-${id}`
  return definitions ? planCatalogRig(document, definitions, rootId) : document
}
