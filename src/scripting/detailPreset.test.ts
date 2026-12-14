import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createPart,
  createProject,
  type Face,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import { createLiveEditorApi } from './liveEditorApi'
import {
  planSeededDetail,
  type SeededDetailPlanSuccess,
} from '../editor/procedural/seededDetail'

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }
const ZERO = { x: 0, y: 0, z: 0 }
const UNIT = { x: 1, y: 1, z: 1 }

function wallTexture(): TextureRecord {
  return {
    id: 'texture-wall',
    ownerPartId: 'part-wall',
    width: 2,
    height: 2,
    pixels: new Uint8Array([
      10, 20, 30, 255,
      40, 50, 60, 255,
      70, 80, 90, 255,
      100, 110, 120, 255,
    ]),
  }
}

function wallPart(): PartRecord {
  const wall = createPrimitivePart({
    id: 'part-wall',
    name: 'Wall',
    kind: 'box',
    transform: {
      position: { x: 0, y: 2, z: 0 },
      rotation: IDENTITY,
      scale: { x: 8, y: 4, z: 1 },
      pivot: ZERO,
    },
  })
  const faces = wall.mesh.faces.map((face): Face => {
    if (face.id !== 'part-wall-face-front') return face
    return {
      ...face,
      textureId: 'texture-wall',
      slot: 0,
      uvs: [
        { u: 0, v: 0 },
        { u: 1, v: 0 },
        { u: 1, v: 1 },
        { u: 0, v: 1 },
      ],
    } as MappedFace
  })
  return { ...wall, mesh: { ...wall.mesh, faces } }
}

function windowPart(id: string, x: number): PartRecord {
  return createPrimitivePart({
    id,
    name: id,
    kind: 'box',
    transform: {
      position: { x, y: 2, z: 0.56 },
      rotation: IDENTITY,
      scale: { x: 1, y: 1.4, z: 0.1 },
      pivot: ZERO,
    },
  })
}

function windowKeepOut(x: number) {
  return {
    min: { x: x - 0.7, y: 1.1, z: 0.3 },
    max: { x: x + 0.7, y: 2.9, z: 0.8 },
  }
}

function districtDocument(parentGroupId: string | null = null): ProjectDocument {
  const wall = wallPart()
  const parented: PartRecord = { ...wall, parentGroupId }
  return createProject({
    id: 'project-rei',
    name: 'District',
    parts: [parented, windowPart('window-a', -2), windowPart('window-b', 2)],
    textures: [wallTexture()],
    groups:
      parentGroupId === null
        ? []
        : [createGroup({ id: parentGroupId, name: 'District Mount' })],
  })
}

function setup(
  document: ProjectDocument = districtDocument(),
  options: { lockedPartIds?: string[]; hiddenPartIds?: string[] } = {},
) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () =>
      createPartViewState({
        lockedPartIds: options.lockedPartIds,
        hiddenPartIds: options.hiddenPartIds,
      }),
  })
  return { session, api }
}

function presetCommand(over: Record<string, unknown> = {}) {
  return {
    type: 'detail-preset',
    preset: 'vent',
    groupId: 'detail-group',
    idPrefix: 'detail',
    faceIds: ['part-wall-face-front'],
    seed: 19,
    density: 0.12,
    clearance: 0.1,
    maxCount: 8,
    keepOuts: [windowKeepOut(-2), windowKeepOut(2)],
    ...over,
  }
}

const batch = (baseRevision: number, commands: unknown[]) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

function planFor(
  document: ProjectDocument,
  over: Record<string, unknown> = {},
): SeededDetailPlanSuccess {
  const command = presetCommand(over)
  const plan = planSeededDetail({
    document,
    faces: [{ faceId: 'part-wall-face-front', partIndex: 0, faceIndex: 2 }],
    preset: 'vent',
    seed: command.seed as number,
    density: command.density as number,
    clearance: command.clearance as number,
    maxCount: command.maxCount as number,
    scale: 1,
    keepOuts: (command.keepOuts ?? []) as [],
    hiddenPartIds: new Set<string>(),
    parentGroupId: null,
    groupId: 'detail-group',
    groupName: 'Industrial Details',
    idPrefix: 'detail',
  })
  expect(plan.ok).toBe(true)
  if (!plan.ok) throw new Error(plan.message)
  return plan
}

function partById(document: ProjectDocument, id: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === id)
  if (part === undefined) throw new Error(`missing part ${id}`)
  return part
}

function inside(box: ReturnType<typeof windowKeepOut>, point: { x: number; y: number; z: number }) {
  return (
    point.x >= box.min.x &&
    point.x <= box.max.x &&
    point.y >= box.min.y &&
    point.y <= box.max.y &&
    point.z >= box.min.z &&
    point.z <= box.max.z
  )
}

describe('detail-preset (rei.1)', () => {
  it('builds a detailed district with protected windows, predictable ids and one undo', () => {
    const document = districtDocument()
    const { session, api } = setup(document)
    const wallBefore = JSON.stringify(partById(document, 'part-wall'))
    const pixelsBefore = [...document.textures[0].pixels]
    const plan = planFor(document, {})
    const command = presetCommand({})

    const preflight = api.inspectDetails({
      kind: 'edit-batch-preflight',
      baseRevision: 0,
      commands: [command],
    }) as unknown as {
      ok: boolean
      before: { partCount: number }
      planned: { partCount: number }
      affected: { partCount: number; groupCount: number }
    }
    expect(preflight.ok).toBe(true)
    expect(preflight.planned.partCount - preflight.before.partCount).toBe(plan.parts.length)
    expect(preflight.affected.partCount).toBe(plan.parts.length)
    expect(preflight.affected.groupCount).toBe(1)

    const result = api.execute(batch(0, [command]))
    expect(result.ok).toBe(true)
    const group = session.document.groups.find((candidate) => candidate.id === 'detail-group')
    expect(group).toBeDefined()
    expect(group!.name).toBe('Industrial Details')
    expect(group!.parentGroupId).toBeNull()

    const details = session.document.parts.filter((part) => part.id.startsWith('detail-'))
    expect(details).toHaveLength(plan.parts.length)
    expect(details.every((part) => part.parentGroupId === 'detail-group')).toBe(true)
    expect(details.map((part) => part.id)).toEqual(plan.parts.map((part) => part.id))
    expect(details[0].name).toBe('Vent 1')
    expect(details.map((part) => part.id)).toContain('detail-1-louver-3')

    for (const placement of plan.placements) {
      expect(placement.faceId).toBe('part-wall-face-front')
      expect(placement.anchor.z).toBeCloseTo(0.5, 9)
      for (const keepOut of [windowKeepOut(-2), windowKeepOut(2)]) {
        expect(inside(keepOut, placement.anchor)).toBe(false)
      }
    }
    expect(JSON.stringify(partById(session.document, 'part-wall'))).toBe(wallBefore)
    expect([...session.document.textures[0].pixels]).toEqual(pixelsBefore)

    expect(session.undo()).toBe(true)
    expect(session.document).toEqual(document)
  })

  it('reproduces placement for the same seed and varies with a different seed', () => {
    const first = setup(districtDocument())
    const second = setup(districtDocument())
    const third = setup(districtDocument())
    expect(first.api.execute(batch(0, [presetCommand()])).ok).toBe(true)
    expect(second.api.execute(batch(0, [presetCommand()])).ok).toBe(true)
    expect(third.api.execute(batch(0, [presetCommand({ seed: 20 })])).ok).toBe(true)

    const transforms = (session: EditorSession) =>
      session.document.parts
        .filter((part) => part.id.startsWith('detail-'))
        .map((part) => ({
          id: part.id,
          position: part.position,
          rotation: part.rotation,
        }))
    expect(transforms(first.session)).toEqual(transforms(second.session))
    expect(transforms(third.session)).not.toEqual(transforms(first.session))
  })

  it('keeps preset alignment under a rotated parent', () => {
    const rot = new THREE.Quaternion().setFromAxisAngle(
      new THREE.Vector3(1, 0, 0),
      Math.PI / 2,
    )
    const document = districtDocument('group-district')
    const group = document.groups.find((candidate) => candidate.id === 'group-district')!
    const rotated: ProjectDocument = {
      ...document,
      groups: [
        {
          ...group,
          rotation: { x: rot.x, y: rot.y, z: rot.z, w: rot.w },
        },
      ],
    }
    const { session, api } = setup(rotated)
    const result = api.execute(
      batch(0, [
        presetCommand({
          parentGroupId: 'group-district',
          groupId: 'detail-group',
        }),
      ]),
    )
    expect(result.ok).toBe(true)
    const parent = session.document.groups.find((candidate) => candidate.id === 'group-district')!
    const parentWorld = createNodeWorldMatrix(parent, session.document)
    const parentQuaternion = new THREE.Quaternion()
    {
      const ignoredPosition = new THREE.Vector3()
      const ignoredScale = new THREE.Vector3()
      parentWorld.decompose(ignoredPosition, parentQuaternion, ignoredScale)
    }
    const expectedNormal = new THREE.Vector3(0, 0, 1)
      .applyQuaternion(parentQuaternion)
      .normalize()
    for (const part of session.document.parts.filter((candidate) =>
      candidate.id.startsWith('detail-'),
    )) {
      const world = createNodeWorldMatrix(part, session.document)
      const up = new THREE.Vector3(0, 1, 0)
        .transformDirection(world)
        .normalize()
      expect(up.dot(expectedNormal)).toBeCloseTo(1, 6)
    }
  })

  it('rejects locked scope and locked ancestors', () => {
    const locked = setup(districtDocument(), { lockedPartIds: ['part-wall'] })
    const lockedResult = locked.api.execute(batch(0, [presetCommand()]))
    expect(lockedResult.ok).toBe(false)
    if (!lockedResult.ok) {
      expect(lockedResult.issues).toContainEqual(
        expect.objectContaining({ code: 'part-locked' }),
      )
    }
    expect(locked.session.document).toEqual(districtDocument())

    const ancestor = setup(districtDocument('group-district'), {
      lockedPartIds: ['group-district'],
    })
    const ancestorResult = ancestor.api.execute(batch(0, [presetCommand()]))
    expect(ancestorResult.ok).toBe(false)
    if (!ancestorResult.ok) {
      expect(ancestorResult.issues).toContainEqual(
        expect.objectContaining({ code: 'part-locked', field: 'faceIds' }),
      )
    }
  })

  it('reports tight and unsupported faces while detailing the usable district', () => {
    const narrow = createPart({
      id: 'part-narrow',
      name: 'Narrow',
      mesh: {
        vertices: [
          { id: 'n0', position: { x: -0.05, y: 0, z: 1 } },
          { id: 'n1', position: { x: 0.05, y: 0, z: 1 } },
          { id: 'n2', position: { x: 0.05, y: 2, z: 1 } },
          { id: 'n3', position: { x: -0.05, y: 2, z: 1 } },
        ],
        faces: [
          {
            id: 'narrow-face',
            vertexIds: ['n0', 'n1', 'n2', 'n3'],
            baseColor: [100, 100, 100, 255],
            textureId: null,
            slot: null,
            uvs: null,
          },
        ],
      },
    })
    const base = districtDocument()
    const document: ProjectDocument = { ...base, parts: [...base.parts, narrow] }
    const { session, api } = setup(document)
    const plan = planSeededDetail({
      document,
      faces: [
        { faceId: 'part-wall-face-front', partIndex: 0, faceIndex: 2 },
        { faceId: 'narrow-face', partIndex: 3, faceIndex: 0 },
      ],
      preset: 'vent',
      seed: 19,
      density: 0.12,
      clearance: 0.1,
      maxCount: 8,
      scale: 1,
      keepOuts: [],
      hiddenPartIds: new Set<string>(),
      parentGroupId: null,
      groupId: 'detail-group',
      groupName: 'Industrial Details',
      idPrefix: 'detail',
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.skippedFaces).toEqual([
      { faceId: 'narrow-face', reason: 'tight' },
    ])
    const result = api.execute(
      batch(0, [
        presetCommand({
          faceIds: ['part-wall-face-front', 'narrow-face'],
          keepOuts: [],
        }),
      ]),
    )
    expect(result.ok).toBe(true)
    expect(
      session.document.parts.filter((part) => part.id.startsWith('detail-')).length,
    ).toBe(plan.parts.length)
  })

  it('rejects invalid scope, invalid density and generated id collisions', () => {
    const { session, api } = setup()
    const invalidScope = api.execute(
      batch(0, [presetCommand({ faceIds: ['missing-face'] })]),
    )
    expect(invalidScope.ok).toBe(false)
    if (!invalidScope.ok) {
      expect(invalidScope.issues).toContainEqual(
        expect.objectContaining({ code: 'unknown-face' }),
      )
    }
    const bothTargets = api.execute(
      batch(0, [
        presetCommand({
          selector: { partId: 'part-wall' },
          faceIds: ['part-wall-face-front'],
        }),
      ]),
    )
    expect(bothTargets.ok).toBe(false)
    if (!bothTargets.ok) {
      expect(bothTargets.issues).toContainEqual(
        expect.objectContaining({ code: 'invalid-face-reference' }),
      )
    }
    const badDensity = api.execute(batch(0, [presetCommand({ density: 0 })]))
    expect(badDensity.ok).toBe(false)
    if (!badDensity.ok) {
      expect(badDensity.issues).toContainEqual(
        expect.objectContaining({ code: 'invalid-density' }),
      )
    }
    const badPreset = api.execute(batch(0, [presetCommand({ preset: 'turret' })]))
    expect(badPreset.ok).toBe(false)
    if (!badPreset.ok) {
      expect(badPreset.issues).toContainEqual(
        expect.objectContaining({ code: 'invalid-preset' }),
      )
    }

    const collisionPart = createPrimitivePart({
      id: 'detail-1',
      name: 'Existing',
      kind: 'box',
      transform: {
        position: ZERO,
        rotation: IDENTITY,
        scale: UNIT,
        pivot: ZERO,
      },
    })
    const collisionDocument: ProjectDocument = {
      ...districtDocument(),
      parts: [...districtDocument().parts, collisionPart],
    }
    const collision = setup(collisionDocument)
    const collisionResult = collision.api.execute(batch(0, [presetCommand()]))
    expect(collisionResult.ok).toBe(false)
    if (!collisionResult.ok) {
      expect(collisionResult.issues).toContainEqual(
        expect.objectContaining({ code: 'duplicate-id', field: 'idPrefix' }),
      )
    }
    expect(session.document).toEqual(districtDocument())
  })

  it('preflights the expansion ledger before creating an oversized assembly', () => {
    const { session, api } = setup()
    const result = api.execute(
      batch(0, [
        presetCommand({
          density: 100,
          maxCount: 256,
          scale: 0.01,
          keepOuts: [],
        }),
      ]),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          code: 'expansion-budget-exceeded',
          path: 'commands[0].density',
        }),
      )
    }
    expect(session.document).toEqual(districtDocument())
  })

  it('keeps the assembly removable as one grouped subtree', () => {
    const { session, api } = setup()
    expect(api.execute(batch(0, [presetCommand()])).ok).toBe(true)
    const revision = session.revision
    const deleteResult = api.execute(
      batch(revision, [
        {
          type: 'delete-group',
          groupId: 'detail-group',
          subtree: true,
          previewRevision: revision,
        },
      ]),
    )
    expect(deleteResult.ok).toBe(true)
    expect(
      session.document.parts.some((part) => part.id.startsWith('detail-')),
    ).toBe(false)
    expect(session.document.groups.some((group) => group.id === 'detail-group')).toBe(
      false,
    )
    expect(session.document.parts.some((part) => part.id === 'part-wall')).toBe(true)
  })
})
