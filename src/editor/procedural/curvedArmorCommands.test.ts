import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  validateProjectDocument,
  type Face,
  type PartRecord,
  type ProjectDocument,
} from '../document'
import { EditorSession } from '../session'
import { createPartViewState } from '../editability'
import { createLiveEditorApi } from '../../scripting/liveEditorApi'
import { createCylinderArmorBinding, type ArmorVec3 } from './curvedArmorBinding'

const v = (x: number, y: number, z: number): ArmorVec3 => ({ x, y, z })
const deg = (degrees: number): number => (degrees * Math.PI) / 180

function face(id: string, vertexIds: string[]): Face {
  return {
    id,
    vertexIds,
    baseColor: [180, 180, 180, 255],
    materialId: null,
    textureId: null,
    slot: null,
    uvs: null,
  }
}

function hullMesh(): PartRecord['mesh'] {
  const vertices: Array<{ id: string; position: ArmorVec3 }> = []
  for (let i = 0; i < 8; i += 1) {
    const a = deg(i * 45)
    vertices.push({ id: `vb-${i}`, position: v(Math.cos(a), -1, Math.sin(a)) })
    vertices.push({ id: `vt-${i}`, position: v(Math.cos(a), 1, Math.sin(a)) })
  }
  return {
    vertices,
    faces: Array.from({ length: 8 }, (_, i) =>
      face(`side-${i}`, [`vb-${i}`, `vt-${i}`, `vt-${(i + 1) % 8}`, `vb-${(i + 1) % 8}`]),
    ),
  }
}

function bindingFixture(): ReturnType<typeof createCylinderArmorBinding> {
  const mesh = hullMesh()
  const positionsById = new Map(mesh.vertices.map((vertex) => [vertex.id, vertex.position]))
  const facets = mesh.faces.map((f) => ({
    faceId: f.id,
    vertexIds: f.vertexIds,
    positions: f.vertexIds.map((id) => positionsById.get(id)!),
  }))
  return createCylinderArmorBinding({
    id: 'armor-bind-1',
    childId: 'armor-1',
    supportId: 'hull',
    facets,
    centre: { x: 0, z: 0 },
    theta: deg(60),
    axialNormalized: 0.5,
    clearance: 0.25,
  })
}

function bareDocument(): ProjectDocument {
  const hull = createPart({ id: 'hull', name: 'Hull', mesh: hullMesh() })
  const armor = createPart({
    id: 'armor-1',
    name: 'Armor',
    mesh: {
      vertices: [
        { id: 'av-0', position: v(0, 0, 0) },
        { id: 'av-1', position: v(1, 0, 0) },
        { id: 'av-2', position: v(1, 0, 1) },
        { id: 'av-3', position: v(0, 0, 1) },
      ],
      faces: [face('armor-face', ['av-0', 'av-1', 'av-2', 'av-3'])],
    },
  })
  return createProject({ id: 'g4-commands', name: 'G4 commands', parts: [hull, armor] })
}

function setup(
  document: ProjectDocument = bareDocument(),
  lockedPartIds: readonly string[] = [],
) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds: [...lockedPartIds] }),
  })
  return { session, api }
}

const partOf = (document: ProjectDocument, id: string): PartRecord =>
  document.parts.find((part) => part.id === id)!

describe('G4 curved-armor DSL commands', () => {
  it('bind records ownership and signature without moving the child or adopting a baseline', () => {
    const { session, api } = setup()
    const before = { ...partOf(session.document, 'armor-1').position }
    const binding = bindingFixture()
    const result = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'bind-curved-armor', binding }],
    })
    expect(result.ok).toBe(true)
    expect(validateProjectDocument(session.document)).toEqual([])
    expect(partOf(session.document, 'armor-1').position).toEqual(before)
    const recipe = session.document.recipes?.[0]
    expect(recipe?.kind).toBe('curved-armor')
    if (recipe?.kind !== 'curved-armor') throw new Error('missing curved-armor recipe')
    expect(recipe.version).toBe(1)
    expect(recipe.ownership).toEqual({ supportIds: ['hull'], childIds: ['armor-1'] })
    expect(recipe.signature).toMatch(/^[0-9a-f]{16}$/)
    expect(recipe.params.bindings[0].lastGeneratedPlacement).toBeUndefined()
    expect(session.undo()).toBe(true)
    expect(session.document.recipes ?? []).toEqual([])
    expect(session.redo()).toBe(true)
    expect(session.document.recipes?.length).toBe(1)
  })

  it('bind with overwrite explicitly generates and adopts the initial placement in one undo', () => {
    const { session, api } = setup()
    const binding = bindingFixture()
    const result = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'bind-curved-armor', binding, manualEditPolicy: 'overwrite' }],
    })
    expect(result.ok).toBe(true)
    const recipe = session.document.recipes?.[0]
    if (recipe?.kind !== 'curved-armor') throw new Error('missing curved-armor recipe')
    const baseline = recipe.params.bindings[0].lastGeneratedPlacement
    expect(baseline).toBeDefined()
    expect(partOf(session.document, 'armor-1').position).toEqual(baseline!.position)
    expect(session.undo()).toBe(true)
    expect(session.document.recipes ?? []).toEqual([])
    expect(partOf(session.document, 'armor-1').position).toEqual(v(0, 0, 0))
  })

  it('reflow follows taper with one undo and enforces child locks', () => {
    const { session, api } = setup()
    const binding = bindingFixture()
    expect(api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'bind-curved-armor', binding, manualEditPolicy: 'overwrite' }],
    }).ok).toBe(true)
    const bound = { ...partOf(session.document, 'armor-1').position }
    expect(api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'taper-part', partId: 'hull', axis: 'y', startFactor: 1.6, endFactor: 2.2 }],
    }).ok).toBe(true)
    const reflow = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'reflow-curved-armor', manualEditPolicy: 'overwrite' }],
    })
    expect(reflow.ok).toBe(true)
    expect(partOf(session.document, 'armor-1').position).not.toEqual(bound)
    expect(session.undo()).toBe(true)
    expect(partOf(session.document, 'armor-1').position).toEqual(bound)
    expect(session.redo()).toBe(true)

    const locked = setup(session.document, ['armor-1'])
    const refused = locked.api.execute({
      dslVersion: 1,
      baseRevision: locked.session.revision,
      commands: [{ type: 'reflow-curved-armor', manualEditPolicy: 'overwrite' }],
    })
    expect(refused.ok).toBe(false)
    if (!refused.ok) {
      expect(refused.issues.map((issue) => issue.code)).toContain('part-locked')
    }
    expect(locked.session.revision).toBe(0)
  })

  it('pin transports a basis-relative manual offset on the next reflow', () => {
    const { session, api } = setup()
    expect(api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'bind-curved-armor', binding: bindingFixture(), manualEditPolicy: 'overwrite' }],
    }).ok).toBe(true)
    const pinned = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'pin-curved-armor', bindingId: 'armor-bind-1', offset: { x: 0, y: 0.15, z: 0 }, twistDegrees: 10 }],
    })
    expect(pinned.ok).toBe(true)
    const recipe = session.document.recipes?.[0]
    if (recipe?.kind !== 'curved-armor') throw new Error('missing curved-armor recipe')
    expect(recipe.params.bindings[0].offset).toEqual(v(0, 0.15, 0))
    expect(recipe.params.bindings[0].twistDegrees).toBe(10)
    expect(recipe.params.bindings[0].manualPinAwaitingReflow).toBe(true)
    expect(recipe.params.bindings[0].lastGeneratedPlacement).toBeUndefined()
    expect(api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'reflow-curved-armor' }],
    }).ok).toBe(true)
    const reflowed = session.document.recipes?.[0]
    if (reflowed?.kind !== 'curved-armor') throw new Error('missing curved-armor recipe')
    expect(reflowed.params.bindings[0].lastGeneratedPlacement?.clearance).toBeCloseTo(0.4, 6)
    expect(reflowed.params.bindings[0].manualPinAwaitingReflow).toBeUndefined()
  })

  it('detach keeps the child transform verbatim, prunes the empty recipe and undoes as one step', () => {
    const { session, api } = setup()
    expect(api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'bind-curved-armor', binding: bindingFixture(), manualEditPolicy: 'overwrite' }],
    }).ok).toBe(true)
    const placed = { ...partOf(session.document, 'armor-1').position }
    const detached = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'detach-curved-armor', bindingId: 'armor-bind-1' }],
    })
    expect(detached.ok).toBe(true)
    expect(partOf(session.document, 'armor-1').position).toEqual(placed)
    expect(session.document.recipes ?? []).toEqual([])
    expect(validateProjectDocument(session.document)).toEqual([])
    expect(session.undo()).toBe(true)
    expect(session.document.recipes?.length).toBe(1)
    expect(partOf(session.document, 'armor-1').position).toEqual(placed)
    expect(session.redo()).toBe(true)

    const unknown = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'detach-curved-armor', bindingId: 'armor-bind-1' }],
    })
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) {
      expect(unknown.issues.map((issue) => issue.code)).toContain('unknown-curved-armor-binding')
    }
  })

  it('enforces child locks on bind and detach, and rejects duplicates/over-cap atomically', () => {
    const { session, api } = setup(bareDocument(), ['armor-1'])
    const refused = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'bind-curved-armor', binding: bindingFixture() }],
    })
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.issues.map((issue) => issue.code)).toContain('part-locked')
    expect(session.document.recipes ?? []).toEqual([])

    const unlocked = setup()
    const binding = bindingFixture()
    expect(unlocked.api.execute({
      dslVersion: 1,
      baseRevision: unlocked.session.revision,
      commands: [{ type: 'bind-curved-armor', binding }],
    }).ok).toBe(true)
    const duplicate = unlocked.api.execute({
      dslVersion: 1,
      baseRevision: unlocked.session.revision,
      commands: [{ type: 'bind-curved-armor', binding }],
    })
    expect(duplicate.ok).toBe(false)
    if (!duplicate.ok) {
      expect(duplicate.issues.map((issue) => issue.code)).toContain('duplicate-curved-armor-binding')
    }

    const lockedDetach = setup(unlocked.session.document, ['armor-1'])
    const detachRefused = lockedDetach.api.execute({
      dslVersion: 1,
      baseRevision: lockedDetach.session.revision,
      commands: [{ type: 'detach-curved-armor', bindingId: 'armor-bind-1' }],
    })
    expect(detachRefused.ok).toBe(false)
    if (!detachRefused.ok) {
      expect(detachRefused.issues.map((issue) => issue.code)).toContain('part-locked')
    }
    expect(lockedDetach.session.document.recipes?.length).toBe(1)
  })

  it('shape-validates binding records and policy with exact paths', () => {
    const { session, api } = setup()
    const binding = bindingFixture()
    const invalid = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [
        { type: 'bind-curved-armor', binding: { ...binding, kind: 'bogus' }, manualEditPolicy: 'bad' },
      ],
    })
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) {
      expect(invalid.issues.map((issue) => issue.code).sort()).toEqual([
        'invalid-curved-armor',
        'invalid-curved-armor',
      ])
      expect(invalid.issues.map((issue) => issue.path).sort()).toEqual([
        'commands[0].binding.kind',
        'commands[0].manualEditPolicy',
      ])
    }
    expect(session.document.recipes ?? []).toEqual([])
  })
})
