import { afterEach, describe, expect, it, vi } from 'vitest'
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

function worldDimensions(part: PartRecord, document: ProjectDocument) {
  const min = { x: Infinity, y: Infinity, z: Infinity }
  const max = { x: -Infinity, y: -Infinity, z: -Infinity }
  for (const vertex of part.mesh.vertices) {
    min.x = Math.min(min.x, vertex.position.x)
    min.y = Math.min(min.y, vertex.position.y)
    min.z = Math.min(min.z, vertex.position.z)
    max.x = Math.max(max.x, vertex.position.x)
    max.y = Math.max(max.y, vertex.position.y)
    max.z = Math.max(max.z, vertex.position.z)
  }
  const e = createNodeWorldMatrix(part, document).elements
  return {
    x: (max.x - min.x) * Math.hypot(e[0], e[1], e[2]),
    y: (max.y - min.y) * Math.hypot(e[4], e[5], e[6]),
    z: (max.z - min.z) * Math.hypot(e[8], e[9], e[10]),
  }
}

function expectDimensions(
  actual: { x: number; y: number; z: number },
  expected: { x: number; y: number; z: number },
): void {
  expect(actual.x).toBeCloseTo(expected.x, 5)
  expect(actual.y).toBeCloseTo(expected.y, 5)
  expect(actual.z).toBeCloseTo(expected.z, 5)
}

function expectVentAndCover(
  document: ProjectDocument,
  options: { ventPrefix: string; coverPrefix: string },
): void {
  const slat = document.parts.find((part) => part.id === `${options.ventPrefix}-1-louver-1`)!
  expectDimensions(worldDimensions(slat, document), {
    x: 0.341,
    y: 0.0165,
    z: 0.033,
  })
  const ventPlate = document.parts.find((part) => part.id === `${options.ventPrefix}-1`)!
  expectDimensions(worldDimensions(ventPlate, document), {
    x: 0.44,
    y: 0.0275,
    z: 0.33,
  })
  const handle = document.parts.find((part) => part.id === `${options.coverPrefix}-1-handle`)!
  expectDimensions(worldDimensions(handle, document), {
    x: 0.063,
    y: 0.036,
    z: 0.063,
  })
  const coverPlate = document.parts.find((part) => part.id === `${options.coverPrefix}-1`)!
  expectDimensions(worldDimensions(coverPlate, document), {
    x: 0.315,
    y: 0.0225,
    z: 0.315,
  })
}

function scaledPresetCommands(): unknown[] {
  return [
    presetCommand({
      preset: 'vent',
      groupId: 'vent-group',
      idPrefix: 'vent',
      seed: 901,
      density: 0.22,
      clearance: 0.12,
      maxCount: 1,
      scale: 0.55,
      keepOuts: [],
    }),
    presetCommand({
      preset: 'access-cover',
      groupId: 'cover-group',
      idPrefix: 'cover',
      seed: 901,
      density: 0.22,
      clearance: 0.12,
      maxCount: 1,
      scale: 0.45,
      keepOuts: [],
    }),
  ]
}

/** Minimal WebGL seam that records each rendered part's world-axis sizes. */
class DimensionRenderer {
  readonly dimensions = new Map<string, { x: number; y: number; z: number }>()
  outputColorSpace = ''

  setPixelRatio(): void {}
  setSize(): void {}
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}

  render(scene: THREE.Scene): void {
    scene.updateMatrixWorld(true)
    this.dimensions.clear()
    scene.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return
      const partId = object.userData.partId
      if (typeof partId !== 'string') return
      const geometry = object.geometry as THREE.BufferGeometry
      const position = geometry.getAttribute('position')
      if (position === undefined) return
      let minX = Infinity
      let minY = Infinity
      let minZ = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      let maxZ = -Infinity
      for (let index = 0; index < position.count; index += 1) {
        const x = position.getX(index)
        const y = position.getY(index)
        const z = position.getZ(index)
        minX = Math.min(minX, x)
        minY = Math.min(minY, y)
        minZ = Math.min(minZ, z)
        maxX = Math.max(maxX, x)
        maxY = Math.max(maxY, y)
        maxZ = Math.max(maxZ, z)
      }
      const e = object.matrix.elements
      this.dimensions.set(partId, {
        x: (maxX - minX) * Math.hypot(e[0], e[1], e[2]),
        y: (maxY - minY) * Math.hypot(e[4], e[5], e[6]),
        z: (maxZ - minZ) * Math.hypot(e[8], e[9], e[10]),
      })
    })
  }

  readRenderTargetPixels(
    _target: unknown,
    _x: number,
    _y: number,
    width: number,
    height: number,
    out: Uint8Array,
  ): void {
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const offset = pixel * 4
      out[offset] = 40
      out[offset + 1] = 80
      out[offset + 2] = 120
      out[offset + 3] = 255
    }
  }

  dispose(): void {}
  forceContextLoss(): void {}
}

function previewSetup(document: ProjectDocument = districtDocument()) {
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
    },
  })
  const session = new EditorSession(document)
  const renderer = new DimensionRenderer()
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({}),
    renderOptions: {
      rendererFactory: () => renderer as unknown as THREE.WebGLRenderer,
    },
  })
  return { session, api, renderer }
}

describe('detail-preset (rei.1)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('previews scaled vent and access-cover features at their planned dimensions', async () => {
    const start = districtDocument()
    const { session, api, renderer } = previewSetup(start)

    const ventPreview = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      previewBatch: batch(0, [scaledPresetCommands()[0]]),
    })
    expect(ventPreview.ok).toBe(true)
    const ventSlat = renderer.dimensions.get('vent-1-louver-1')!
    expectDimensions(ventSlat, { x: 0.341, y: 0.0165, z: 0.033 })
    const ventPlate = renderer.dimensions.get('vent-1')!
    expectDimensions(ventPlate, { x: 0.44, y: 0.0275, z: 0.33 })

    const coverPreview = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      previewBatch: batch(0, [scaledPresetCommands()[1]]),
    })
    expect(coverPreview.ok).toBe(true)
    const handle = renderer.dimensions.get('cover-1-handle')!
    expectDimensions(handle, { x: 0.063, y: 0.036, z: 0.063 })
    const coverPlate = renderer.dimensions.get('cover-1')!
    expectDimensions(coverPlate, { x: 0.315, y: 0.0225, z: 0.315 })

    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
  })

  it('commits scaled vent and access-cover features at planned dimensions with undo and redo', () => {
    const start = districtDocument()
    const { session, api } = setup(start)
    const result = api.execute(batch(0, scaledPresetCommands()))
    expect(result).toMatchObject({ ok: true, revision: 1 })
    if (!result.ok) return
    expectVentAndCover(session.document, { ventPrefix: 'vent', coverPrefix: 'cover' })

    expect(session.undo()).toBe(true)
    expect(session.document).toEqual(start)
    expect(session.canRedo).toBe(true)
    expect(session.redo()).toBe(true)
    expectVentAndCover(session.document, { ventPrefix: 'vent', coverPrefix: 'cover' })
  })

  it('preserves planned sizes for every preset under a rotated and scaled parent', () => {
    const rotation = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(0.3, 0.65, -0.15, 'XYZ'),
    )
    const mount = createGroup({
      id: 'group-mount',
      name: 'Mount',
      transform: {
        position: { x: 1.25, y: 0.5, z: -1.75 },
        rotation: { x: rotation.x, y: rotation.y, z: rotation.z, w: rotation.w },
        scale: { x: 0.8, y: 0.8, z: 0.8 },
        pivot: ZERO,
      },
    })
    const start = { ...districtDocument(), groups: [mount] }
    const { session, api } = setup(start)
    const scale = 0.55
    const commands = [
      presetCommand({
        preset: 'vent',
        groupId: 'vent-group',
        idPrefix: 'vent',
        parentGroupId: 'group-mount',
        seed: 901,
        density: 0.05,
        clearance: 0.05,
        maxCount: 2,
        scale,
        keepOuts: [],
      }),
      presetCommand({
        preset: 'access-cover',
        groupId: 'cover-group',
        idPrefix: 'cover',
        parentGroupId: 'group-mount',
        seed: 901,
        density: 0.05,
        clearance: 0.05,
        maxCount: 2,
        scale,
        keepOuts: [],
      }),
      presetCommand({
        preset: 'machinery',
        groupId: 'machine-group',
        idPrefix: 'machine',
        parentGroupId: 'group-mount',
        seed: 901,
        density: 0.05,
        clearance: 0.05,
        maxCount: 2,
        scale,
        keepOuts: [],
      }),
      presetCommand({
        preset: 'conduit',
        groupId: 'conduit-group',
        idPrefix: 'conduit',
        parentGroupId: 'group-mount',
        seed: 901,
        density: 0.05,
        clearance: 0.05,
        maxCount: 2,
        scale,
        keepOuts: [],
      }),
    ]
    const result = api.execute(batch(0, commands))
    expect(result).toMatchObject({ ok: true, revision: 1 })
    if (!result.ok) return
    const document = session.document

    const louver = document.parts.find((part) => part.id === 'vent-1-louver-1')!
    expectDimensions(worldDimensions(louver, document), {
      x: 0.62 * scale,
      y: 0.03 * scale,
      z: 0.06 * scale,
    })
    const ventPlate = document.parts.find((part) => part.id === 'vent-1')!
    expectDimensions(worldDimensions(ventPlate, document), {
      x: 0.8 * scale,
      y: 0.05 * scale,
      z: 0.6 * scale,
    })
    const handle = document.parts.find((part) => part.id === 'cover-1-handle')!
    expectDimensions(worldDimensions(handle, document), {
      x: 0.14 * scale,
      y: 0.08 * scale,
      z: 0.14 * scale,
    })
    const coverPlate = document.parts.find((part) => part.id === 'cover-1')!
    expectDimensions(worldDimensions(coverPlate, document), {
      x: 0.7 * scale,
      y: 0.05 * scale,
      z: 0.7 * scale,
    })
    const housing = document.parts.find((part) => part.id === 'machine-1')!
    expectDimensions(worldDimensions(housing, document), {
      x: 0.9 * scale,
      y: 0.6 * scale,
      z: 0.6 * scale,
    })
    const drum = document.parts.find((part) => part.id === 'machine-1-drum')!
    expectDimensions(worldDimensions(drum, document), {
      x: 0.36 * scale,
      y: 0.9 * scale,
      z: 0.36 * scale,
    })
    const junction = document.parts.find((part) => part.id === 'conduit-1')!
    expectDimensions(worldDimensions(junction, document), {
      x: 0.16 * scale,
      y: 0.16 * scale,
      z: 0.16 * scale,
    })
    const runs = document.parts.filter((part) => part.id.includes('conduit-run-'))
    expect(runs.length).toBeGreaterThan(0)
    const placements = [
      'conduit-1',
      'conduit-2',
    ].map((partId) => {
      const part = document.parts.find((candidate) => candidate.id === partId)!
      const world = createNodeWorldMatrix(part, document)
      const position = new THREE.Vector3(0, 0, 0).applyMatrix4(world)
      return position
    })
    const run = runs[0]
    const runWorld = createNodeWorldMatrix(run, document)
    const runScaleY = new THREE.Vector3(runWorld.elements[4], runWorld.elements[5], runWorld.elements[6]).length()
    expect(runScaleY).toBeCloseTo(placements[0].distanceTo(placements[1]), 5)
    const runDims = worldDimensions(run, document)
    expect(runDims.x).toBeCloseTo(0.08, 5)
    expect(runDims.y).toBeCloseTo(placements[0].distanceTo(placements[1]), 5)
    expect(runDims.z).toBeCloseTo(0.08, 5)
  })

  it('leaves pre-existing authored geometry unchanged', () => {
    const legacy = createPrimitivePart({
      id: 'legacy-louver',
      name: 'Legacy Louver',
      kind: 'box',
      transform: {
        position: { x: 1, y: 1, z: 1 },
        rotation: IDENTITY,
        scale: UNIT,
        pivot: ZERO,
      },
    })
    const start = {
      ...districtDocument(),
      parts: [...districtDocument().parts, legacy],
    }
    const legacyBefore = JSON.stringify(partById(start, 'legacy-louver'))
    const { session, api } = setup(start)
    const result = api.execute(batch(0, scaledPresetCommands()))
    expect(result.ok).toBe(true)
    expect(JSON.stringify(partById(session.document, 'legacy-louver'))).toBe(legacyBefore)
    expect(JSON.stringify(legacy)).toBe(legacyBefore)
  })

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
