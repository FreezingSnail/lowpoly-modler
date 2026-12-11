import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createPart,
  createProject,
  validateProjectDocument,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
} from './document'
import { EditorSession } from './session'
import {
  captureSharedRig,
  captureSharedRigEdit,
  clearSharedRig,
  clearSharedRigEdit,
  evaluateSharedRigCompatibility,
  isValidSharedRigName,
  sharedRigBindingNameForLabel,
  sharedRigDefinitionsEqual,
  validateSharedRigDefinition,
  type SharedRigDefinition,
} from './sharedRig'

const SQRT1_2 = 0.7071067811865476

function trianglePart(options: {
  id: string
  name: string
  parentGroupId?: string | null
}): PartRecord {
  return createPart({
    ...options,
    mesh: {
      vertices: [
        { id: `${options.id}-v0`, position: { x: 0, y: 0, z: 0 } },
        { id: `${options.id}-v1`, position: { x: 1, y: 0, z: 0 } },
        { id: `${options.id}-v2`, position: { x: 0, y: 1, z: 0 } },
      ],
      faces: [
        {
          id: `${options.id}-f0`,
          vertexIds: [
            `${options.id}-v0`,
            `${options.id}-v1`,
            `${options.id}-v2`,
          ],
          baseColor: [200, 180, 160, 255],
          textureId: null,
          slot: null,
          uvs: null,
        },
      ],
    },
  })
}

function carDocument(): ProjectDocument {
  const car = createGroup({ id: 'group-car', name: 'Car' })
  car.position = { x: 1, y: 2, z: 3 }
  car.rotation = { x: 0, y: SQRT1_2, z: 0, w: SQRT1_2 }
  car.scale = { x: 2, y: 1, z: 1 }
  car.pivot = { x: 0.5, y: -0.25, z: 0.75 }

  const wheel = createGroup({
    id: 'group-wheel-fl',
    name: 'Front Left Wheel',
    parentGroupId: 'group-car',
  })
  wheel.position = { x: 0.8, y: -0.4, z: 0.9 }
  wheel.pivot = { x: 0, y: 0.1, z: 0 }

  const hub = createGroup({
    id: 'group-hub',
    name: 'Wheel Hub',
    parentGroupId: 'group-wheel-fl',
  })
  hub.position = { x: 0, y: 0, z: 0.05 }

  const door = createGroup({
    id: 'group-door',
    name: 'Driver Door',
    parentGroupId: 'group-car',
  })
  door.position = { x: -0.2, y: 0.3, z: 1.1 }
  door.rotation = { x: 0, y: 0, z: SQRT1_2, w: SQRT1_2 }

  const spare = createGroup({ id: 'group-spare', name: 'Spare Parts' })

  return createProject({
    id: 'project-car',
    name: 'Car',
    groups: [car, wheel, hub, door, spare],
    parts: [
      trianglePart({ id: 'part-wheel', name: 'Wheel Mesh', parentGroupId: 'group-wheel-fl' }),
      trianglePart({ id: 'part-door', name: 'Door Mesh', parentGroupId: 'group-door' }),
      trianglePart({ id: 'part-loose', name: 'Loose Panel' }),
    ],
  })
}

function capturedCar(): ProjectDocument {
  return captureSharedRig(carDocument(), 'group-car', 'car')
}

function cloneGroup(group: GroupRecord, patch: Partial<GroupRecord>): GroupRecord {
  return {
    ...group,
    position: { ...group.position },
    rotation: { ...group.rotation },
    scale: { ...group.scale },
    pivot: { ...group.pivot },
    ...patch,
  }
}

describe('binding names and namespaces', () => {
  it('slugifies display labels to stable binding names', () => {
    expect(sharedRigBindingNameForLabel('Front Left Wheel')).toBe('front_left_wheel')
    expect(sharedRigBindingNameForLabel('  Driver--Door!! ')).toBe('driver_door')
    expect(sharedRigBindingNameForLabel('Déjà Vu')).toBe('deja_vu')
    expect(sharedRigBindingNameForLabel('9 Lives')).toBe('control_9_lives')
    expect(sharedRigBindingNameForLabel('!!!')).toBe('control')
    expect(sharedRigBindingNameForLabel('already_good_1')).toBe('already_good_1')
  })

  it('resolves duplicate binding names at capture', () => {
    const root = createGroup({ id: 'root', name: 'Car' })
    const children = ['Wheel', 'wheel!', '9 Lives', '!!!', 'Engine Deck'].map(
      (name, index) =>
        createGroup({ id: `child-${index}`, name, parentGroupId: 'root' }),
    )
    const document = createProject({ groups: [root, ...children] })

    const captured = captureSharedRig(document, 'root', 'car')
    expect(captured.sharedRig?.controls.map((c) => c.bindingName)).toEqual([
      'car',
      'wheel',
      'wheel_2',
      'control_9_lives',
      'control',
      'engine_deck',
    ])
  })

  it('accepts only lowercase names starting with a letter', () => {
    expect(isValidSharedRigName('car')).toBe(true)
    expect(isValidSharedRigName('car_2')).toBe(true)
    expect(isValidSharedRigName('Car')).toBe(false)
    expect(isValidSharedRigName('2car')).toBe(false)
    expect(isValidSharedRigName('car-rig')).toBe(false)
    expect(isValidSharedRigName('')).toBe(false)
  })
})

describe('captureSharedRig', () => {
  it('records the root and nested pivot groups with parents and rest poses', () => {
    const captured = capturedCar()

    expect(validateProjectDocument(captured)).toEqual([])
    expect(captured.sharedRig?.exportNamespace).toBe('car')
    expect(captured.sharedRig?.rootGroupId).toBe('group-car')
    // Parts and the unrelated top-level group are attachments, not controls.
    expect(captured.sharedRig?.controls.map((c) => c.groupId)).toEqual([
      'group-car',
      'group-wheel-fl',
      'group-hub',
      'group-door',
    ])
    expect(captured.sharedRig?.controls.map((c) => c.parentGroupId)).toEqual([
      null,
      'group-car',
      'group-wheel-fl',
      'group-car',
    ])
    expect(captured.sharedRig?.controls.map((c) => c.bindingName)).toEqual([
      'car',
      'front_left_wheel',
      'wheel_hub',
      'driver_door',
    ])
    expect(captured.sharedRig?.controls[0].rest).toEqual({
      position: { x: 1, y: 2, z: 3 },
      rotation: { x: 0, y: SQRT1_2, z: 0, w: SQRT1_2 },
      scale: { x: 2, y: 1, z: 1 },
      pivot: { x: 0.5, y: -0.25, z: 0.75 },
    })
    expect(captured.sharedRig?.controls[1].rest.pivot).toEqual({ x: 0, y: 0.1, z: 0 })
  })

  it('copies rest values instead of referencing the live groups', () => {
    const document = carDocument()
    const captured = captureSharedRig(document, 'group-car', 'car')
    document.groups[0].position.x = 99

    expect(captured.sharedRig?.controls[0].rest.position.x).toBe(1)
  })

  it('rejects unknown, part, nested and badly named roots', () => {
    const document = carDocument()
    expect(() => captureSharedRig(document, 'group-nope', 'car')).toThrow(/unknown root group/)
    expect(() => captureSharedRig(document, 'part-wheel', 'car')).toThrow(/is a part/)
    expect(() => captureSharedRig(document, 'group-door', 'car')).toThrow(/not top-level/)
    expect(() => captureSharedRig(document, 'group-car', 'Car')).toThrow(/invalid export namespace/)
    expect(() => captureSharedRig(document, 'group-car', '2car')).toThrow(/invalid export namespace/)
  })

  it('is a no-op when recapturing an identical layout', () => {
    const captured = capturedCar()
    expect(captureSharedRig(captured, 'group-car', 'car')).toBe(captured)
  })

  it('requires replace with a distinct namespace to revise a declaration', () => {
    const captured = capturedCar()
    expect(() => captureSharedRig(captured, 'group-car', 'car_v2')).toThrow(/already declares/)
    // An identical recapture stays a no-op even with replace set.
    expect(captureSharedRig(captured, 'group-car', 'car', { replace: true })).toBe(captured)
    const moved: ProjectDocument = {
      ...captured,
      groups: captured.groups.map((group) =>
        group.id === 'group-door'
          ? cloneGroup(group, { position: { x: 5, y: 0.3, z: 1.1 } })
          : group,
      ),
    }
    expect(() =>
      captureSharedRig(moved, 'group-car', 'car', { replace: true }),
    ).toThrow(/distinct export namespace/)

    const revised = captureSharedRig(captured, 'group-car', 'car_v2', {
      replace: true,
    })
    expect(revised.sharedRig?.exportNamespace).toBe('car_v2')
  })

  it('captures a revised layout under a new namespace after the live rig moves', () => {
    const stale = capturedCar()
    const moved: ProjectDocument = {
      ...stale,
      groups: stale.groups.map((group) =>
        group.id === 'group-door'
          ? cloneGroup(group, { position: { x: 5, y: 0.3, z: 1.1 } })
          : group,
      ),
    }
    expect(evaluateSharedRigCompatibility(moved)?.status).toBe('changed')

    const revised = captureSharedRig(moved, 'group-car', 'car_v2', {
      replace: true,
    })
    expect(evaluateSharedRigCompatibility(revised)?.status).toBe('compatible')
    expect(revised.sharedRig?.controls[3].rest.position).toEqual({ x: 5, y: 0.3, z: 1.1 })
  })
})

describe('clearSharedRig and session undo', () => {
  it('removes only the declaration and is a no-op when absent', () => {
    const document = carDocument()
    expect(clearSharedRig(document)).toBe(document)

    const cleared = clearSharedRig(capturedCar())
    expect('sharedRig' in cleared).toBe(false)
    expect(cleared.groups.map((g) => g.id)).toEqual([
      'group-car',
      'group-wheel-fl',
      'group-hub',
      'group-door',
      'group-spare',
    ])
    expect(validateProjectDocument(cleared)).toEqual([])
  })

  it('undoes capture and removal as single session steps', () => {
    const session = new EditorSession(carDocument())

    expect(session.apply(captureSharedRigEdit('group-car', 'car'))).toBe(true)
    const declared = session.document.sharedRig
    expect(declared).toBeDefined()
    // Recapturing the same layout records no further history.
    expect(session.apply(captureSharedRigEdit('group-car', 'car'))).toBe(false)

    expect(session.undo()).toBe(true)
    expect(session.document.sharedRig).toBeUndefined()
    expect(session.redo()).toBe(true)
    expect(session.document.sharedRig).toEqual(declared)

    expect(session.apply(clearSharedRigEdit())).toBe(true)
    expect(session.document.sharedRig).toBeUndefined()
    expect(session.undo()).toBe(true)
    expect(sharedRigDefinitionsEqual(session.document.sharedRig!, declared!)).toBe(true)
  })
})

describe('evaluateSharedRigCompatibility', () => {
  it('reports a freshly captured rig as compatible and no rig as null', () => {
    expect(evaluateSharedRigCompatibility(carDocument())).toBeNull()
    expect(evaluateSharedRigCompatibility(capturedCar())).toEqual({
      status: 'compatible',
      exportNamespace: 'car',
      rootGroupId: 'group-car',
      diagnostics: [],
    })
  })

  it('stays compatible when mesh attachments are replaced and labels change', () => {
    const captured = capturedCar()
    const variant: ProjectDocument = {
      ...captured,
      id: 'project-car-variant',
      groups: [
        ...captured.groups.map((group) =>
          cloneGroup(group, { name: `${group.name} (variant)` }),
        ),
        // A new attachment group below the root is not a control ancestor.
        createGroup({ id: 'group-spoiler', name: 'Spoiler', parentGroupId: 'group-car' }),
      ],
      parts: [
        trianglePart({ id: 'part-wheel-v2', name: 'Fancy Wheel', parentGroupId: 'group-wheel-fl' }),
        trianglePart({ id: 'part-spoiler', name: 'Spoiler Wing', parentGroupId: 'group-spoiler' }),
      ],
    }

    expect(validateProjectDocument(variant)).toEqual([])
    expect(evaluateSharedRigCompatibility(variant)?.status).toBe('compatible')
    expect(variant.sharedRig?.controls.map((c) => c.bindingName)).toEqual([
      'car',
      'front_left_wheel',
      'wheel_hub',
      'driver_door',
    ])
  })

  it('reports missing controls by binding name', () => {
    const captured = capturedCar()
    const withoutWheel: ProjectDocument = {
      ...captured,
      groups: captured.groups.filter(
        (group) => group.id !== 'group-wheel-fl' && group.id !== 'group-hub',
      ),
      parts: captured.parts.filter((part) => part.parentGroupId !== 'group-wheel-fl'),
    }

    // The stale declaration itself stays structurally valid.
    expect(validateProjectDocument(withoutWheel)).toEqual([])
    const compatibility = evaluateSharedRigCompatibility(withoutWheel)
    expect(compatibility?.status).toBe('changed')
    expect(compatibility?.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'missing-control',
          bindingName: 'front_left_wheel',
          groupId: 'group-wheel-fl',
        }),
        expect.objectContaining({
          kind: 'missing-control',
          bindingName: 'wheel_hub',
          groupId: 'group-hub',
        }),
      ]),
    )
  })

  it('reports a reparented control with recorded and live parents', () => {
    const captured = capturedCar()
    const reparented: ProjectDocument = {
      ...captured,
      groups: captured.groups.map((group) =>
        group.id === 'group-door'
          ? cloneGroup(group, { parentGroupId: null })
          : group,
      ),
    }

    const compatibility = evaluateSharedRigCompatibility(reparented)
    expect(compatibility?.diagnostics).toContainEqual(
      expect.objectContaining({
        kind: 'changed-parent',
        bindingName: 'driver_door',
        expected: 'group-car',
        actual: null,
      }),
    )
  })

  it.each([
    ['position', { x: 9, y: 0.3, z: 1.1 }],
    ['scale', { x: 3, y: 1, z: 1 }],
    ['pivot', { x: -0.2, y: 0.9, z: 1.1 }],
  ] as const)('reports a changed rest %s', (field, value) => {
    const captured = capturedCar()
    const changed: ProjectDocument = {
      ...captured,
      groups: captured.groups.map((group) =>
        group.id === 'group-door' ? cloneGroup(group, { [field]: value }) : group,
      ),
    }

    const compatibility = evaluateSharedRigCompatibility(changed)
    expect(compatibility?.status).toBe('changed')
    expect(compatibility?.diagnostics).toContainEqual(
      expect.objectContaining({
        kind: 'changed-rest',
        bindingName: 'driver_door',
        field,
        actual: value,
      }),
    )
  })

  it('reports a changed rest rotation but accepts an equivalent negated quaternion', () => {
    const captured = capturedCar()
    const rotated: ProjectDocument = {
      ...captured,
      groups: captured.groups.map((group) =>
        group.id === 'group-door'
          ? cloneGroup(group, { rotation: { x: 0, y: 0, z: 0, w: 1 } })
          : group,
      ),
    }
    expect(evaluateSharedRigCompatibility(rotated)?.diagnostics).toContainEqual(
      expect.objectContaining({
        kind: 'changed-rest',
        bindingName: 'driver_door',
        field: 'rotation',
      }),
    )

    const negated: ProjectDocument = {
      ...captured,
      groups: captured.groups.map((group) =>
        group.id === 'group-car'
          ? cloneGroup(group, {
              rotation: {
                x: -group.rotation.x,
                y: -group.rotation.y,
                z: -group.rotation.z,
                w: -group.rotation.w,
              },
            })
          : group,
      ),
    }
    expect(evaluateSharedRigCompatibility(negated)?.status).toBe('compatible')
  })
})

describe('validateSharedRigDefinition', () => {
  function validDefinition(): SharedRigDefinition {
    return structuredClone(capturedCar().sharedRig!)
  }

  it('accepts a captured declaration without consulting the live scene', () => {
    expect(validateSharedRigDefinition(validDefinition())).toEqual([])
    expect(validateSharedRigDefinition(null)).not.toEqual([])
    expect(validateSharedRigDefinition({})).not.toEqual([])
  })

  it('reports structural problems at control-specific paths', () => {
    const duplicateBinding = validDefinition()
    duplicateBinding.controls[1].bindingName = 'driver_door'
    expect(validateSharedRigDefinition(duplicateBinding)).toContainEqual(
      expect.objectContaining({ path: 'sharedRig.controls[3].bindingName' }),
    )

    const badBinding = validDefinition()
    badBinding.controls[0].bindingName = 'Car'
    expect(validateSharedRigDefinition(badBinding)).toContainEqual(
      expect.objectContaining({ path: 'sharedRig.controls[0].bindingName' }),
    )

    const duplicateGroup = validDefinition()
    duplicateGroup.controls[1].groupId = 'group-car'
    expect(
      validateSharedRigDefinition(duplicateGroup).some(
        (issue) => issue.path === 'sharedRig.controls[1].groupId',
      ),
    ).toBe(true)

    const badNamespace = validDefinition()
    badNamespace.exportNamespace = 'Car Rig'
    expect(validateSharedRigDefinition(badNamespace)).toContainEqual(
      expect.objectContaining({ path: 'sharedRig.exportNamespace' }),
    )

    const badRotation = validDefinition()
    badRotation.controls[0].rest.rotation = { x: 0, y: 0, z: 0, w: 2 }
    expect(validateSharedRigDefinition(badRotation)).toContainEqual(
      expect.objectContaining({ path: 'sharedRig.controls[0].rest.rotation' }),
    )
  })

  it('reports orphan parents, extra roots, unknown roots and cycles', () => {
    const orphan = validDefinition()
    orphan.controls[1].parentGroupId = 'group-ghost'
    const orphanIssues = validateSharedRigDefinition(orphan)
    expect(orphanIssues.some((i) => i.message.includes('not a recorded control'))).toBe(true)

    const extraRoot = validDefinition()
    extraRoot.controls[3].parentGroupId = null
    expect(validateSharedRigDefinition(extraRoot)).toContainEqual(
      expect.objectContaining({ path: 'sharedRig.controls[3].parentGroupId' }),
    )

    const unknownRoot = validDefinition()
    unknownRoot.rootGroupId = 'group-ghost'
    expect(validateSharedRigDefinition(unknownRoot)).toContainEqual(
      expect.objectContaining({ path: 'sharedRig.rootGroupId' }),
    )

    const cyclic = validDefinition()
    cyclic.controls[1].parentGroupId = 'group-door'
    cyclic.controls[3].parentGroupId = 'group-wheel-fl'
    expect(
      validateSharedRigDefinition(cyclic).some((i) => i.message.includes('cycle')),
    ).toBe(true)

    const empty = validDefinition()
    empty.controls = []
    expect(validateSharedRigDefinition(empty)).toContainEqual(
      expect.objectContaining({ path: 'sharedRig.controls' }),
    )
  })
})
