import { describe, expect, it } from 'vitest'
import { createProject, validateProjectDocument } from './document'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { computeWorldVertexBounds } from '../viewport/dropToGround'
import { planPropInsert } from './propInsert'
import { buildProp, buildPropSource, builtInProps } from './propCatalog'
import { inspectPropPalette, PROP_PALETTE_ROLE_KEY } from './propPalette'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import { createPropStarterDocument } from './projectTemplates'
import { catalogMotionDescription } from './propCatalogRigs'

function worldMatrices(document: ReturnType<typeof buildProp>) {
  return [...document.groups, ...document.parts].filter(node => !node.id.includes('-joint-')).map(node =>
    [node.id, createNodeWorldMatrix(node, document).elements.map(value => Number(value.toFixed(8)))])
}

describe('built-in prop catalog pilot', () => {
  it('describes the catalog controls that move before insertion', () => {
    expect(catalogMotionDescription('crate')).toBe('Move Crate handle as a unit')
    expect(catalogMotionDescription('left-support-hand')).toContain('Index finger')
    expect(catalogMotionDescription('left-support-hand')).toContain('and 11 more')
    expect(catalogMotionDescription('unknown')).toBeNull()
  })
  it('publishes forty-two distinct editable props with searchable metadata and SVG thumbnails', () => {
    expect(builtInProps.map(({ id }) => id)).toEqual([
      'stool', 'crate', 'wheel', 'right-grip-hand', 'left-support-hand',
      'open-hand', 'handle', 'cart-chassis', 'axle', 'seat', 'bolt', 'headlamp',
      'radio-case', 'tuning-knob', 'antenna', 'speaker-grille', 'push-button', 'dial',
      'shop-wall', 'window', 'door', 'awning', 'hanging-sign', 'planter',
      'helmet', 'boot', 'backpack', 'torso', 'forearm', 'fist', 'gear',
      'pipe-elbow', 'vent', 'thruster', 'hinge', 'control-lever', 'rock',
      'tree', 'barrel', 'fence-segment', 'detailed-right-grip', 'detailed-left-support',
    ])
    expect(new Set(builtInProps.map(({ name }) => name)).size).toBe(42)
    for (const entry of builtInProps) {
      expect(entry.category).not.toBe('')
      expect(entry.tags.length).toBeGreaterThan(0)
      expect(entry.thumbnail).toMatch(/^data:image\/svg\+xml,/)
      expect(['original','project-template','user-approved']).toContain(entry.source)
      expect(entry.permission).toBe(entry.source)
    }
  })

  it.each(builtInProps)('reopens independent copies of $name on the ground', ({id}) => {
    const source = buildProp(id)
    const first = planPropInsert(createProject(), source, 'prop')
    const second = planPropInsert(first.document, source, 'prop')
    const doc = decodeProjectArchive(encodeProjectArchive(second.document))
    expect(doc.parts).toHaveLength(2 * source.parts.length)
    expect(computeWorldVertexBounds(doc, [first.rootId])!.min.y).toBeCloseTo(0)
    expect(computeWorldVertexBounds(doc, [second.rootId])!.min.y).toBeCloseTo(0)
    expect(doc.groups.some(g => g.id === second.rootId)).toBe(true)
  })

  it('fits the same handle between the curled fingers and palm in both gripping poses', () => {
    const handle = buildProp('handle')
    const bar = computeWorldVertexBounds(handle, ['handle-bar'])!
    for (const id of ['left-support-hand','right-grip-hand']) {
      const hand = buildProp(id)
      const center = hand.groups.find(g => g.extras?.modlerFit === 'grip')!.position
      const palm = computeWorldVertexBounds(hand, [id+'-palm'])!
      const knuckle = computeWorldVertexBounds(hand, [id+'-knuckle-1'])!
      expect(center.z - bar.size.z/2).toBeGreaterThanOrEqual(palm.max.z)
      expect(center.y + bar.size.y/2).toBeLessThanOrEqual(knuckle.min.y)
      expect(hand.parts.filter(p => p.id.includes('-tip-'))).toHaveLength(4)
    }
  })

  it.each(builtInProps.map(({ id }) => id))('builds valid independent %s asset data', (id) => {
    const first = buildProp(id)
    const second = buildProp(id)
    expect(validateProjectDocument(first)).toEqual([])
    expect(first.groups.length).toBeGreaterThan(0)
    expect(first.parts.length).toBeGreaterThan(0)
    expect(second).toEqual(first)
    expect(second).not.toBe(first)
  })

  it.each(builtInProps.map(({ id }) => id))('supplies palette roles for editable %s surfaces', (id) => {
    const prop = buildProp(id)
    const paletteable = inspectPropPalette(prop, prop.parts.map((part) => part.id))
    expect(paletteable.changedFaces).toBeGreaterThan(0)
    for (const part of prop.parts) expect(part.extras?.[PROP_PALETTE_ROLE_KEY]).toBeDefined()
  })

  it('keeps a newly added handle clear of the first hand', () => {
    const hand = planPropInsert(createProject(), buildProp('right-grip-hand'), 'hand')
    const handle = planPropInsert(hand.document, buildProp('handle'), 'handle')
    const a = computeWorldVertexBounds(handle.document, [hand.rootId])!
    const b = computeWorldVertexBounds(handle.document, [handle.rootId])!
    expect(b.min.x > a.max.x || b.max.x < a.min.x).toBe(true)
  })

  it('places fitting sockets on empty child groups for the pilot assemblies', () => {
    for (const id of ['wheel', 'right-grip-hand', 'left-support-hand', 'open-hand', 'handle', 'cart-chassis', 'axle']) {
      const document = buildProp(id)
      const socket = document.groups.find((group) => group.extras?.socket !== undefined)
      expect(socket, `${id} socket`).toBeDefined()
      expect(socket?.parentGroupId).not.toBeNull()
      expect(document.parts.some((part) => part.parentGroupId === socket?.id)).toBe(false)
      expect(socket?.extras?.socket).toMatchObject({ version: 1, name: socket?.name })
    }
  })

  it('ships a balanced six item radio and six item storefront set', () => {
    expect(builtInProps.filter((entry) => entry.category === 'Electronics')).toHaveLength(6)
    expect(builtInProps.filter((entry) => entry.category === 'Storefront')).toHaveLength(6)
    for (const id of ['radio-case','tuning-knob','antenna','speaker-grille','push-button','dial','shop-wall','window','door','awning','hanging-sign','planter']) {
      expect(buildProp(id).parts.length).toBeGreaterThanOrEqual(3)
    }
  })

  it('ships the six character, six mechanical, and four environment additions', () => {
    expect(builtInProps.filter((entry) => entry.category === 'Character')).toHaveLength(6)
    expect(builtInProps.filter((entry) => entry.category === 'Mechanical')).toHaveLength(6)
    expect(builtInProps.filter((entry) => entry.category === 'Environment')).toHaveLength(4)
  })

  it('rejects unknown built-in ids', () => {
    expect(() => buildProp('unknown')).toThrow('Unknown built-in prop: unknown')
  })

  it.each(['left-support-hand', 'wheel', 'hinge', 'crate'])('authors the R1 controls without moving %s rest geometry', id => {
    const source = buildPropSource(id)
    const rigged = buildProp(id)
    expect(worldMatrices(rigged)).toEqual(worldMatrices(source))
    expect(rigged.groups.some(group => group.name === ({'left-support-hand':'Little finger',wheel:'Wheel',hinge:'Left hinge leaf',crate:'Crate handle'} as Record<string,string>)[id])).toBe(true)
  })

  it.each(['right-grip-hand', 'open-hand', 'fist', 'forearm', 'torso', 'helmet', 'boot', 'backpack'])('authors R3 controls on %s without changing its rest pose', id => {
    expect(worldMatrices(buildProp(id))).toEqual(worldMatrices(buildPropSource(id)))
    const output = buildProp(id)
    expect(output.groups.filter(group => group.id.includes('-joint-')).length).toBeGreaterThan(0)
  })

  it.each(['left-support-hand', 'right-grip-hand'])('lets a fingertip follow its knuckle on %s', id => {
    const hand = buildProp(id)
    const tip = hand.parts.find(part => part.id === id+'-tip-3')!
    const joint = hand.groups.find(group => group.id === tip.parentGroupId)!
    expect(joint.name).toBe('Little tip')
    expect(hand.groups.find(group => group.id === joint.parentGroupId)?.name).toBe('Little knuckle')
  })

  it('gives every finger a base and articulated grip knuckle, keeps open fingers solid, and preserves the palm socket', () => {
    const grip = buildProp('right-grip-hand')
    const open = buildProp('open-hand')
    const jointNames = (document: ReturnType<typeof buildProp>) => document.groups.filter(group => group.id.includes('-joint-')).map(group => group.name)
    expect(jointNames(grip)).toEqual(expect.arrayContaining(['Index finger','Middle finger','Ring finger','Little finger','Thumb','Thumb tip']))
    expect(jointNames(open)).toEqual(expect.arrayContaining(['Index finger','Middle finger','Ring finger','Little finger','Thumb','Thumb tip']))
    expect(jointNames(open).some(name => name.includes('knuckle'))).toBe(false)
    expect(grip.groups.find(group => group.extras?.modlerFit === 'grip')?.position).toEqual({x:0,y:.444,z:.14})
    expect(open.parts.find(part => part.id === 'open-hand-finger-0')?.parentGroupId).not.toBe('group-prop-open-hand')
  })

  it.each(['handle','cart-chassis','axle','seat','bolt','headlamp','gear','pipe-elbow','vent','thruster','control-lever'])('authors R4 mechanical controls for %s while preserving rest geometry', id => {
    expect(worldMatrices(buildProp(id))).toEqual(worldMatrices(buildPropSource(id)))
  })

  it('keeps each cart axle hitch attached to its matching axle control', () => {
    const cart = buildProp('cart-chassis')
    const joints = cart.groups.filter(group => group.id.includes('-joint-'))
    const rear = joints.find(group => group.name === 'Rear axle')
    const front = joints.find(group => group.name === 'Front axle')
    expect(rear).toBeDefined()
    expect(front).toBeDefined()
    expect(cart.groups.filter(group => group.extras?.socket !== undefined).map(group => group.parentGroupId)).toEqual([
      rear?.id, rear?.id, front?.id, front?.id,
    ])
  })

  it.each(['radio-case','tuning-knob','antenna','speaker-grille','push-button','dial','shop-wall','window','door','awning','hanging-sign','planter'])('authors R5 radio and storefront controls for %s without changing rest geometry', id => {
    expect(worldMatrices(buildProp(id))).toEqual(worldMatrices(buildPropSource(id)))
  })

  it('keeps telescopic antenna parts nested and the hanging sign arm fixed', () => {
    const antenna = buildProp('antenna')
    const controls = antenna.groups.filter(group => group.id.includes('-joint-'))
    const base = controls.find(group => group.name === 'Antenna base')
    const upper = controls.find(group => group.name === 'Upper mast')
    expect(upper?.parentGroupId).toBe(base?.id)
    const sign = buildProp('hanging-sign')
    const signControl = sign.groups.find(group => group.name === 'Hanging sign')
    expect(sign.parts.find(part => part.id === 'hanging-sign-arm')?.parentGroupId).toBe('group-prop-hanging-sign')
    expect(signControl).toBeDefined()
  })

  it.each(['stool','rock','tree','barrel','fence-segment'])('authors R6 controls for %s without changing its rest geometry', id => {
    expect(worldMatrices(buildProp(id))).toEqual(worldMatrices(buildPropSource(id)))
  })

  it('wraps the catalog stool while preserving the standalone starter template', () => {
    const starter = createPropStarterDocument()
    const catalog = buildProp('stool')
    expect(starter.groups).toHaveLength(1)
    expect(starter.groups[0].id).toBe('group-prop-starter')
    expect(catalog.groups[0].id).toBe('group-prop-stool')
    expect(catalog.groups[1].id).toBe('group-prop-starter')
    expect(catalog.parts.map(part => part.id)).toEqual(starter.parts.map(part => part.id))
    expect(catalog.groups.find(group => group.name === 'Stool')?.name).toBe('Stool')
  })
})
