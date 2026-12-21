/**
 * insert_component (lowpoly-modler-aa8.6 / W6): insert a saved static
 * archive as a remapped fragment under a fresh wrapper group, on the
 * shared picker slot (kind 'component').
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createGroup,
  createIdentityTransform,
  createProject,
  validateProjectDocument,
  type MappedFace,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPrimitivePart } from '../editor/primitives'
import { captureSharedRig } from '../editor/sharedRig'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'
import {
  createLiveEditorApi,
  type LiveEditorApi,
} from './liveEditorApi'

class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data as ArrayLike<number>)
    this.width = width
    this.height = height
  }
}
class TestCanvasContext {
  private image: TestImageData | null = null
  translate(): void {}
  scale(): void {}
  fillRect(): void {}
  putImageData(image: TestImageData): void { this.image = image }
  encode(): Uint8Array {
    if (!this.image) throw new Error('no image')
    return encodePng({ width: this.image.width, height: this.image.height, data: this.image.data, channels: 4, depth: 8 })
  }
}
class TestCanvas {
  width = 1
  height = 1
  private readonly context = new TestCanvasContext()
  getContext(): TestCanvasContext { return this.context }
  toBlob(cb: (b: Blob | null) => void, _t?: string, _q?: number): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    cb(new Blob([copy], { type: 'image/png' }))
  }
}
class TestFileReader {
  result: ArrayBuffer | null = null
  onloadend: (() => void) | null = null
  readAsArrayBuffer(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => {
      this.result = buffer
      this.onloadend?.()
    })
  }
}
beforeAll(() => {
  vi.stubGlobal('document', { createElement: () => new TestCanvas() })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
  vi.stubGlobal('self', globalThis)
})
afterAll(() => {
  vi.unstubAllGlobals()
})

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

function solidPixels(count: number, seed: number): Uint8Array {
  const pixels = new Uint8Array(count * 4)
  for (let i = 0; i < count; i += 1) {
    pixels[i * 4] = seed
    pixels[i * 4 + 1] = seed + 1
    pixels[i * 4 + 2] = seed + 2
    pixels[i * 4 + 3] = 255
  }
  return pixels
}

const ATLAS_UVS = [
  { u: 0.05, v: 0.05 }, { u: 0.2, v: 0.05 }, { u: 0.2, v: 0.2 }, { u: 0.05, v: 0.2 },
]
const SHEET_UVS = [
  { u: 0, v: 0 }, { u: 1, v: 0 }, { u: 1, v: 1 }, { u: 0, v: 1 },
]

/** Painted wheel archive source: slot face + sheet face + named material. */
function wheelDocument(options: {
  withProfile?: boolean
  withClips?: boolean
  withRig?: boolean
  lockedLayout?: boolean
} = {}): ProjectDocument {
  const tire = createPrimitivePart({
    id: 'part-tire', name: 'Tire', kind: 'box', baseColor: [30, 30, 30, 255],
    parentGroupId: 'g-wheel',
    transform: { ...createIdentityTransform(), position: { x: 0, y: 0.4, z: 0 } },
  })
  const faces = tire.mesh.faces.map((face, i) => {
    if (i === 0) {
      const mapped: MappedFace = {
        ...face, textureId: 'tex-atlas', slot: 0, uvs: ATLAS_UVS, materialId: 'mat-rubber',
      }
      return mapped
    }
    if (i === 1) {
      const mapped: MappedFace = {
        ...face, textureId: 'tex-sheet', slot: 0, uvs: SHEET_UVS, materialId: 'mat-rubber',
      }
      return mapped
    }
    return { ...face, materialId: 'mat-hub' }
  })
  const hub = createPrimitivePart({
    id: 'part-hubcap', name: 'Hubcap', kind: 'box', baseColor: [180, 180, 180, 255],
    parentGroupId: 'g-hub',
    transform: { ...createIdentityTransform(), position: { x: 0, y: 0.1, z: 0 } },
  })
  const hubFaces = hub.mesh.faces.map((face, i) =>
    i === 0
      ? ({ ...face, textureId: 'tex-atlas', slot: 1, uvs: ATLAS_UVS, materialId: 'mat-rubber' } as MappedFace)
      : { ...face, materialId: 'mat-hub' },
  )
  const atlasPixels = solidPixels(8 * 16, 10)
  const sheetPixels = solidPixels(4 * 4, 90)
  const atlas: TextureRecord = {
    id: 'tex-atlas', ownerPartId: 'part-tire', width: 8, height: 16, pixels: atlasPixels,
    ...(options.lockedLayout
      ? { layout: { regions: [{ name: 'sidewall', x: 0, y: 0, width: 4, height: 4 }], locked: true } }
      : {}),
  } as TextureRecord
  const sheet: TextureRecord = {
    id: 'tex-sheet', ownerPartId: 'part-tire', width: 4, height: 4, pixels: sheetPixels,
    kind: 'imported',
    source: {
      name: 'sheet.png', uri: 'sheet.png', wrap: 'clamp',
      width: 4, height: 4, mimeType: 'image/png',
    },
  }
  let doc = createProject({
    id: 'project-wheel',
    name: 'Wheel',
    groups: [
      createGroup({
        id: 'g-wheel', name: 'WheelRoot', parentGroupId: null,
        extras: options.withProfile
          ? {
              assetProfile: {
                version: 1, assetId: 'component.wheel', family: 'wheel',
                units: 'meters', up: '+Y', forward: '+X', right: '+Z',
                origin: { position: [0, 0, 0], label: 'hub-center' },
              },
            }
          : undefined,
      }),
      createGroup({ id: 'g-hub', name: 'Hub', parentGroupId: 'g-wheel' }),
    ],
    parts: [
      { ...tire, mesh: { ...tire.mesh, faces } },
      { ...hub, mesh: { ...hub.mesh, faces: hubFaces } },
    ],
    textures: [atlas, sheet],
    materials: [
      { id: 'mat-rubber', name: 'Rubber', color: [30, 30, 30, 255] },
      { id: 'mat-hub', name: 'HubMetal', color: [180, 180, 180, 255] },
    ],
    ...(options.withClips
      ? {
          clips: [{
            id: 'clip-spin', name: 'Spin', endFrame: 10, loop: false,
            tracks: [{
              nodeId: 'part-tire',
              keys: [{
                frame: 0,
                position: { x: 0, y: 0.4, z: 0 },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
                scale: { x: 1, y: 1, z: 1 },
              }],
            }],
          }],
        }
      : {}),
  })
  if (options.withRig) {
    doc = captureSharedRig(doc, 'g-wheel', 'wheel')
  }
  return doc
}

function camperDocument(withProfile = false): ProjectDocument {
  const accessory = createPrimitivePart({
    id: 'part-accessory', name: 'Accessory', kind: 'box', baseColor: [200, 40, 40, 255],
    parentGroupId: 'g-camper',
    transform: { ...createIdentityTransform(), position: { x: 0, y: 0.5, z: 0 } },
  })
  return createProject({
    id: 'project-camper',
    name: 'Camper',
    groups: [
      createGroup({
        id: 'g-camper', name: 'Camper', parentGroupId: null,
        extras: withProfile
          ? {
              assetProfile: {
                version: 1, assetId: 'component.wheel', family: 'vehicle',
                units: 'meters', up: '+Y', forward: '+X', right: '+Z',
                origin: { position: [0, 0, 0], label: 'ground-center' },
              },
            }
          : undefined,
      }),
    ],
    parts: [accessory],
  })
}

class FakeHost {
  pickCalls = 0
  restoreCalls = 0
  clearCalls = 0
  picker: Deferred<Uint8Array | null> = deferred()
  constructor(
    readonly session: EditorSession,
  ) {}
  insertComponentFile = async (): Promise<Uint8Array | null> => {
    this.pickCalls += 1
    return this.picker.promise
  }
  restoreProjectDestination = (): void => { this.restoreCalls += 1 }
}

interface Harness {
  session: EditorSession
  api: LiveEditorApi
  host: FakeHost
}

function setup(document: ProjectDocument = camperDocument()) {
  const session = new EditorSession(document)
  const host = new FakeHost(session)
  const api = createLiveEditorApi({
    session,
    getSaveBaseline: () => ({ savedRevision: 0, dirty: session.revision !== 0 }),
    insertComponentFile: host.insertComponentFile,
    restoreProjectDestination: host.restoreProjectDestination,
  })
  return { session, api, host }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) {
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 0))
  }
}

const batch = (baseRevision: number, commands: unknown[]) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

async function insertWheel(h: Harness, opts: Parameters<typeof wheelDocument>[0] = {}, placement: Record<string, unknown> = {}) {
  const started = await h.api.insertComponent({ baseRevision: h.session.revision, ...placement })
  expect(started).toMatchObject({ ok: true, outcome: 'pending', kind: 'component' })
  const requestId = (started as { requestId: string }).requestId
  h.host.picker.resolve(encodeProjectArchive(wheelDocument(opts)))
  await flush()
  const terminal = await h.api.insertComponent({ baseRevision: 999, requestId })
  h.host.picker = deferred()
  return terminal
}

describe('insert_component happy paths', () => {
  it('inserts twice with fully disjoint remapped ids and valid references', async () => {
    const h = setup()
    const t1 = await insertWheel(h)
    expect(t1).toMatchObject({ ok: true, outcome: 'inserted', kind: 'component' })
    if (t1.ok) {
      const source = wheelDocument()
      expect(t1.counts).toEqual({
        groups: source.groups.length + 1,
        parts: source.parts.length,
        faces: source.parts.reduce((n, p) => n + p.mesh.faces.length, 0),
        textures: source.textures.length,
        materials: (source.materials ?? []).length,
      })
      expect(t1.rootId).toBeTruthy()
    }
    const t2 = await insertWheel(h)
    expect(t2).toMatchObject({ outcome: 'inserted' })

    const doc = h.session.committedDocument
    expect(validateProjectDocument(doc)).toEqual([])
    const groupIds = doc.groups.map((g) => g.id)
    const partIds = doc.parts.map((p) => p.id)
    expect(new Set(groupIds).size).toBe(groupIds.length)
    expect(new Set(partIds).size).toBe(partIds.length)
    // Two wheel instances: 2 tires + 2 hubcaps + accessory.
    expect(doc.parts.filter((p) => p.name === 'Tire')).toHaveLength(2)
    expect(doc.textures.filter((t) => t.ownerPartId === doc.parts.find((p) => p.name === 'Tire')!.id)).toHaveLength(2)

    const allVertexIds = doc.parts.flatMap((p) => p.mesh.vertices.map((v) => v.id))
    expect(new Set(allVertexIds).size).toBe(allVertexIds.length)
    const allFaceIds = doc.parts.flatMap((p) => p.mesh.faces.map((f) => f.id))
    expect(new Set(allFaceIds).size).toBe(allFaceIds.length)
    const textureIds = doc.textures.map((t) => t.id)
    expect(new Set(textureIds).size).toBe(textureIds.length)
    expect(textureIds).toHaveLength(4)
    const materialIds = (doc.materials ?? []).map((m) => m.id)
    expect(materialIds).toHaveLength(4)
    expect(new Set(materialIds).size).toBe(4)

    // Intra-instance sharing preserved; across instances distinct.
    const tires = doc.parts.filter((p) => p.name === 'Tire')
    const texOf = (p: typeof tires[number]) =>
      new Set(p.mesh.faces.flatMap((f) => (f.textureId ? [f.textureId] : [])))
    expect(texOf(tires[0]).size).toBe(2)
    expect(texOf(tires[1]).size).toBe(2)
    for (const id of texOf(tires[0])) expect(texOf(tires[1]).has(id)).toBe(false)
    const matOf = (p: typeof tires[number]) =>
      new Set(p.mesh.faces.flatMap((f) => {
        const m = (f as { materialId?: string | null }).materialId
        return m ? [m] : []
      }))
    expect(matOf(tires[0]).size).toBe(2)
    for (const id of matOf(tires[0])) expect(matOf(tires[1]).has(id)).toBe(false)
  })

  it('paint independence: fill-face on instance A leaves B pixels unchanged', async () => {
    const h = setup()
    await insertWheel(h)
    await insertWheel(h)
    const doc = h.session.committedDocument
    const tires = doc.parts.filter((p) => p.name === 'Tire')
    const faceA = tires[0].mesh.faces.find((f) => f.textureId !== null)!
    const texAId = faceA.textureId!
    const texBId = tires[1].mesh.faces.find((f) => f.textureId !== null)!.textureId!
    const beforeB = new Uint8Array(doc.textures.find((t) => t.id === texBId)!.pixels)
    const beforeA = new Uint8Array(doc.textures.find((t) => t.id === texAId)!.pixels)

    const filled = h.api.execute(batch(h.session.revision, [{
      type: 'fill-face', faceId: faceA.id, color: [9, 99, 199, 255],
    }]))
    expect(filled.ok).toBe(true)
    const after = h.session.committedDocument
    expect(after.textures.find((t) => t.id === texBId)!.pixels).toEqual(beforeB)
    expect(after.textures.find((t) => t.id === texAId)!.pixels).not.toEqual(beforeA)

    // Archive reopen preserves both instances independently.
    const reopened = decodeProjectArchive(encodeProjectArchive(after))
    expect(reopened.textures.find((t) => t.id === texBId)!.pixels).toEqual(beforeB)
    expect(reopened.textures.find((t) => t.id === texAId)!.pixels).not.toEqual(beforeA)
  })

  it('move-vertices on instance A leaves instance B geometry deep-equal', async () => {
    const h = setup()
    await insertWheel(h)
    await insertWheel(h)
    const tiresB = h.session.committedDocument.parts.filter((p) => p.name === 'Tire')
    const bBefore = structuredClone(tiresB[1].mesh)
    const aVertex = tiresB[0].mesh.vertices[0].id
    const moved = h.api.execute(batch(h.session.revision, [{
      type: 'move-vertices',
      partId: tiresB[0].id,
      vertexIds: [aVertex],
      delta: { x: 0.5, y: 0, z: 0 },
    }]))
    expect(moved.ok).toBe(true)
    const tiresAfter = h.session.committedDocument.parts.filter((p) => p.name === 'Tire')
    expect(tiresAfter[1].mesh).toEqual(bBefore)
  })

  it('undo removes only the second insert; redo restores it', async () => {
    const h = setup()
    await insertWheel(h)
    await insertWheel(h)
    expect(h.session.committedDocument.parts.filter((p) => p.name === 'Tire')).toHaveLength(2)
    expect(h.session.undo()).toBe(true)
    expect(h.session.committedDocument.parts.filter((p) => p.name === 'Tire')).toHaveLength(1)
    expect(h.session.committedDocument.parts.some((p) => p.name === 'Accessory')).toBe(true)
    expect(h.session.redo()).toBe(true)
    expect(h.session.committedDocument.parts.filter((p) => p.name === 'Tire')).toHaveLength(2)
  })

  it('edit race: edit lands while picking, insert appends +1 from edited revision', async () => {
    const h = setup()
    const started = await h.api.insertComponent({ baseRevision: 0 })
    expect(started).toMatchObject({ outcome: 'pending' })
    const requestId = (started as { requestId: string }).requestId
    expect(h.api.execute(batch(0, [{
      type: 'transform-part', partId: 'part-accessory',
      position: { x: 5, y: 0.5, z: 0 },
    }])).ok).toBe(true)
    const editedRevision = h.session.revision
    h.host.picker.resolve(encodeProjectArchive(wheelDocument()))
    await flush()
    const terminal = await h.api.insertComponent({ baseRevision: 0, requestId })
    expect(terminal).toMatchObject({ outcome: 'inserted' })
    expect(h.session.revision).toBe(editedRevision + 1)
    const accessory = h.session.committedDocument.parts.find((p) => p.id === 'part-accessory')!
    expect(accessory.position).toEqual({ x: 5, y: 0.5, z: 0 })
    expect(h.session.committedDocument.parts.some((p) => p.name === 'Tire')).toBe(true)
  })
})

describe('insert_component rejections and collisions', () => {
  it('cancel leaves doc untouched; destination hooks never called', async () => {
    const h = setup()
    const before = structuredClone(h.session.committedDocument)
    const started = await h.api.insertComponent({ baseRevision: 0 })
    const requestId = (started as { requestId: string }).requestId
    h.host.picker.resolve(null)
    await flush()
    const terminal = await h.api.insertComponent({ baseRevision: 0, requestId })
    expect(terminal).toMatchObject({ outcome: 'canceled', kind: 'component' })
    expect(h.session.committedDocument).toEqual(before)
    expect(h.host.restoreCalls).toBe(0)
    expect(h.host.clearCalls).toBe(0)
  })

  it('corrupt bytes fail sanitized with doc untouched', async () => {
    const h = setup()
    const before = structuredClone(h.session.committedDocument)
    const started = await h.api.insertComponent({ baseRevision: 0 })
    const requestId = (started as { requestId: string }).requestId
    h.host.picker.resolve(new Uint8Array([1, 2, 3, 4, 5]))
    await flush()
    const terminal = await h.api.insertComponent({ baseRevision: 0, requestId })
    expect(terminal).toMatchObject({ ok: true, outcome: 'failed' })
    if (terminal.ok) {
      expect(terminal.error).toBe('The component could not be inserted.')
      expect(JSON.stringify(terminal)).not.toContain('/')
    }
    expect(h.session.committedDocument).toEqual(before)
    expect(h.session.revision).toBe(0)
  })

  it('has-clips, has-shared-rig, locked-layout fragments reject with reasons', async () => {
    for (const [opts, reason] of [
      [{ withClips: true }, 'has-clips'],
      [{ withRig: true }, 'has-shared-rig'],
      [{ lockedLayout: true }, 'locked-layout'],
    ] as const) {
      const h = setup()
      const before = structuredClone(h.session.committedDocument)
      const terminal = await insertWheel(h, opts)
      expect(terminal).toMatchObject({ ok: true, outcome: 'failed', reason })
      expect(h.session.committedDocument).toEqual(before)
      expect(h.session.revision).toBe(0)
    }
  })

  it('assetProfile strips under wrapper with warning; target profile intact on collision', async () => {
    const h = setup(camperDocument(true))
    const terminal = await insertWheel(h, { withProfile: true })
    expect(terminal).toMatchObject({ outcome: 'inserted' })
    if (terminal.ok) {
      expect(terminal.warnings).toEqual([
        expect.objectContaining({
          kind: 'asset-profile-stripped',
          message: expect.stringContaining('component.wheel'),
        }),
      ])
      expect(terminal.totalWarnings).toBe(1)
    }
    const doc = h.session.committedDocument
    expect(validateProjectDocument(doc)).toEqual([])
    // Target profile intact; exactly one profile in the whole document.
    const profiles = doc.groups.flatMap((g) =>
      g.extras?.assetProfile ? [g.extras.assetProfile] : [],
    )
    expect(profiles).toHaveLength(1)
    expect(profiles[0]).toMatchObject({ assetId: 'component.wheel', family: 'vehicle' })
    // Inserted roots carry no profile anywhere.
    const inserted = doc.groups.filter((g) => g.id !== 'g-camper')
    expect(inserted.every((g) => g.extras?.assetProfile === undefined)).toBe(true)
  })

  it('start guards: malformed, stale, busy editing, unsupported-host', async () => {
    const h = setup()
    for (const value of [
      {},
      { baseRevision: 0, path: '/tmp/wheel.lowpoly' },
      { baseRevision: 0, requestId: 7 },
      { baseRevision: -1 },
      null,
    ]) {
      expect(await h.api.insertComponent(value)).toMatchObject({
        ok: false, code: 'invalid-arguments',
      })
    }
    expect(await h.api.insertComponent({ baseRevision: 42 })).toMatchObject({
      ok: false, code: 'stale-revision',
    })
    expect(h.host.pickCalls).toBe(0)

    const bare = createLiveEditorApi({ session: new EditorSession(camperDocument()) })
    expect(await bare.insertComponent({ baseRevision: 0 })).toMatchObject({
      ok: true, outcome: 'unsupported-host', kind: 'component',
    })
  })
})

it('inserts independent animated assemblies at a named pivot and rejects missing pivots atomically', async () => {
  const h = setup()
  const options = { withClips: true, withRig: true }
  const place = { animated: true, parentGroupId: 'g-camper' }
  await insertWheel(h, options, place)
  await insertWheel(h, options, place)
  const project = decodeProjectArchive(encodeProjectArchive(h.session.document))
  expect(project.clips).toHaveLength(2)
  const [a, b] = project.clips
  expect(a.id).not.toBe(b.id)
  expect(a.tracks[0].nodeId).not.toBe(b.tracks[0].nodeId)
  const wrappers = project.groups.filter((group) => group.extras?.componentRig)
  expect(wrappers).toHaveLength(2)
  expect(wrappers.every((group) => group.parentGroupId === 'g-camper')).toBe(true)
  expect(wrappers[0].extras?.componentRig).not.toEqual(wrappers[1].extras?.componentRig)
  const revision = h.session.revision
  expect(await insertWheel(h, options, { ...place, parentGroupId: 'missing' })).toMatchObject({ outcome: 'failed' })
  expect(h.session.revision).toBe(revision)
  h.session.undo()
  expect(h.session.document.clips).toHaveLength(1)
})
