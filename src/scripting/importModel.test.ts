/**
 * MCP `import_model` over the shared picker slot (lowpoly-modler-aa8.5).
 *
 * The fake host mirrors the desktop App: the picker hook returns picked
 * file bytes (or null on cancel), and the api runs the real
 * `importModelFiles` + `appendImportedModel` + one `session.apply`.
 * Destination hooks (clear/restore) are recorded to prove imports never
 * touch the save destination.
 */
import { describe, expect, it } from 'vitest'
import { createPart, type ProjectDocument } from '../editor/document'
import { createSampleDocument } from '../editor/document.fixtures'
import { EditorSession } from '../editor/session'
import { ProjectLifecycle } from '../editor/projectLifecycle'
import {
  createLiveEditorApi,
  type ImportModelResult,
  type LiveEditorApi,
  type OpenCommitOutcome,
  type OpenProjectPick,
  type PickedModelFiles,
} from './liveEditorApi'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function renamed(document: ProjectDocument, partId: string, name: string): ProjectDocument {
  return {
    ...document,
    parts: document.parts.map((part) =>
      part.id === partId ? { ...part, name } : part,
    ),
  }
}

class FakePickerHost {
  openPickCalls = 0
  importPickCalls = 0
  restoreCalls = 0
  clearCalls = 0
  openPicker: Deferred<OpenProjectPick | null> = deferred()
  importPicker: Deferred<PickedModelFiles | null> = deferred()

  constructor(
    readonly session: EditorSession,
    readonly lifecycle: ProjectLifecycle,
  ) {}

  openProjectFile = async (): Promise<OpenProjectPick | null> => {
    this.openPickCalls += 1
    return this.openPicker.promise
  }

  importModelFile = async (): Promise<PickedModelFiles | null> => {
    this.importPickCalls += 1
    return this.importPicker.promise
  }

  commitOpenedProject = (document: ProjectDocument): OpenCommitOutcome => {
    try {
      const prepared = this.lifecycle.prepareReplacement({ filename: '', document })
      const gate = this.lifecycle.gateReplacement()
      if (gate.status === 'confirmation-required') {
        this.lifecycle.cancelDirtyConfirmation(gate.confirmation)
        return { outcome: 'confirmation-required' }
      }
      this.lifecycle.commitPreparedReplacement(prepared)
      return { outcome: 'opened' }
    } catch {
      return { outcome: 'failed' }
    }
  }

  restoreProjectDestination = (): void => {
    this.restoreCalls += 1
  }

  isSavePending = (): boolean => this.lifecycle.isSavePending
}

interface Harness {
  session: EditorSession
  lifecycle: ProjectLifecycle
  host: FakePickerHost
  api: LiveEditorApi
}

function accessoryDocument(): ProjectDocument {
  const accessory = createPart({
    id: 'part-accessory',
    name: 'Accessory panel',
    mesh: {
      vertices: [
        { id: 'acc-v0', position: { x: 0, y: 0, z: 0 } },
        { id: 'acc-v1', position: { x: 1, y: 0, z: 0 } },
        { id: 'acc-v2', position: { x: 0, y: 1, z: 0 } },
      ],
      faces: [
        {
          id: 'acc-f0',
          vertexIds: ['acc-v0', 'acc-v1', 'acc-v2'],
          baseColor: [200, 40, 40, 255],
          textureId: null,
          slot: null,
          uvs: null,
        },
      ],
    },
  })
  return {
    ...createSampleDocument(),
    id: 'project-accessory',
    name: 'Accessory project',
    parts: [accessory],
    groups: [],
    textures: [],
    clips: [],
    materials: [],
  }
}

function setup(start: ProjectDocument = accessoryDocument()): Harness {
  const session = new EditorSession(start)
  const lifecycle = new ProjectLifecycle(session)
  const host = new FakePickerHost(session, lifecycle)
  const api = createLiveEditorApi({
    session,
    getProjectGeneration: () => lifecycle.generation,
    getSaveBaseline: () => ({
      savedRevision: lifecycle.savedRevision,
      dirty: lifecycle.isDirty,
    }),
    openProjectFile: host.openProjectFile,
    importModelFile: host.importModelFile,
    commitOpenedProject: host.commitOpenedProject,
    restoreProjectDestination: host.restoreProjectDestination,
    isSavePending: host.isSavePending,
  })
  return { session, lifecycle, host, api }
}

async function flush(): Promise<void> {
  // The settle path runs the real async glTF loader; drain microtasks and
  // macrotasks until it has had every chance to finish.
  for (let i = 0; i < 60; i += 1) {
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

// --- Synthetic vehicle glTF (in-memory, data-uri buffer) -------------------

function triangleBytes(): Uint8Array {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])
  const indices = new Uint16Array([0, 1, 2])
  const bytes = new Uint8Array(
    positions.byteLength + indices.byteLength,
  )
  bytes.set(new Uint8Array(positions.buffer), 0)
  bytes.set(new Uint8Array(indices.buffer), positions.byteLength)
  return bytes
}

function dataUri(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return `data:application/octet-stream;base64,${btoa(binary)}`
}

const AXLE_SOURCE_NAMES = [
  'Axle front left',
  'Axle front right',
  'Axle rear left',
  'Axle rear right',
]

// The importer sanitizes node names (spaces become underscores).
const AXLE_NAMES = AXLE_SOURCE_NAMES.map((name) => name.replaceAll(' ', '_'))

function vehicleGltfJson(bufferUri: string): Record<string, unknown> {
  return {
    asset: { version: '2.0', generator: 'aa8.5 test' },
    scene: 0,
    scenes: [{ name: 'Scene', nodes: [0] }],
    nodes: [
      { name: 'Vehicle', children: [1, 2, 3, 4] },
      { name: AXLE_SOURCE_NAMES[0], mesh: 0 },
      { name: AXLE_SOURCE_NAMES[1], mesh: 1 },
      { name: AXLE_SOURCE_NAMES[2], mesh: 2 },
      { name: AXLE_SOURCE_NAMES[3], mesh: 3 },
    ],
    meshes: [0, 1, 2, 3].map((i) => ({
      name: `Axle mesh ${i}`,
      primitives: [
        {
          attributes: { POSITION: 0 },
          indices: 1,
          material: 0,
        },
      ],
    })),
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: 'VEC3',
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
      { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
    ],
    buffers: [{ byteLength: 42, uri: bufferUri }],
    materials: [
      {
        name: 'Vehicle paint',
        pbrMetallicRoughness: { baseColorFactor: [0.2, 0.4, 0.8, 1] },
      },
    ],
  }
}

function pickedFile(name: string, bytes: Uint8Array): { name: string; bytes: Uint8Array } {
  return { name, bytes }
}

function vehiclePick(extraCompanions = 0): PickedModelFiles {
  const json = vehicleGltfJson(dataUri(triangleBytes()))
  const files = [
    pickedFile('vehicle.gltf', new TextEncoder().encode(JSON.stringify(json))),
  ]
  for (let i = 0; i < extraCompanions; i += 1) {
    files.push(pickedFile(`unused-${i}.bin`, new Uint8Array([i])))
  }
  return { files }
}

function missingCompanionPick(): PickedModelFiles {
  const json = vehicleGltfJson('companions/missing-buffer.bin')
  return {
    files: [
      pickedFile('vehicle.gltf', new TextEncoder().encode(JSON.stringify(json))),
    ],
  }
}

describe('importModel start guards', () => {
  it('rejects malformed arguments without launching the picker', async () => {
    const { api, host } = setup()
    for (const value of [
      {},
      { requestId: 'import-1' },
      { baseRevision: 0, path: '/tmp/vehicle.glb' },
      { baseRevision: 0, requestId: 9 },
      { baseRevision: -1 },
      null,
    ]) {
      const result = await api.importModel(value)
      expect(result).toEqual({
        ok: false,
        code: 'invalid-arguments',
        message: 'import_model arguments are invalid.',
      })
    }
    expect(host.importPickCalls).toBe(0)
  })

  it('rejects a stale baseRevision without launching the picker', async () => {
    const { api, host } = setup()
    const result = await api.importModel({ baseRevision: 42 })
    expect(result).toMatchObject({ ok: false, code: 'stale-revision' })
    expect(host.importPickCalls).toBe(0)
  })

  it('reports busy while editing or saving, unsupported-host without hook', async () => {
    const { api, session, lifecycle, host } = setup()
    session.begin()
    try {
      expect(await api.importModel({ baseRevision: 0 })).toMatchObject({
        ok: true,
        outcome: 'busy',
        kind: 'import',
      })
    } finally {
      session.cancel()
    }
    expect(host.importPickCalls).toBe(0)

    let release!: (name: string | null) => void
    const gate = new Promise<string | null>((resolve) => {
      release = resolve
    })
    const saving = lifecycle.saveProject(() => gate)
    try {
      expect(await api.importModel({ baseRevision: 0 })).toMatchObject({
        outcome: 'busy',
      })
    } finally {
      release('Saved.lowpoly')
      await saving
    }

    const bare = createLiveEditorApi({ session: new EditorSession(accessoryDocument()) })
    expect(await bare.importModel({ baseRevision: 0 })).toMatchObject({
      ok: true,
      outcome: 'unsupported-host',
    })
  })

  it('allows a dirty document at start (append preserves work', async () => {
    const { api, session, host } = setup()
    session.apply(() =>
      renamed(session.committedDocument, 'part-accessory', 'Edited accessory'),
    )
    const started = await api.importModel({ baseRevision: session.revision })
    expect(started).toMatchObject({ ok: true, outcome: 'pending', kind: 'import' })
    expect(host.importPickCalls).toBe(1)
    host.importPicker.resolve(null)
    await flush()
    await api.importModel({ baseRevision: 0, requestId: 'import-1' })
  })
})

describe('shared picker slot across open and import', () => {
  it('blocks import start while an open request is pending, and vice versa', async () => {
    const { api, host } = setup()
    const opened = await api.openProject({ baseRevision: 0 })
    expect(opened).toMatchObject({ outcome: 'pending', kind: 'open', requestId: 'open-1' })

    const blockedImport = await api.importModel({ baseRevision: 0 })
    expect(blockedImport).toMatchObject({
      ok: true,
      outcome: 'busy',
      requestId: 'open-1',
      kind: 'open',
    })
    expect(host.importPickCalls).toBe(0)

    host.openPicker.resolve(null)
    await flush()
    // Poll via the import tool delivers the open request's outcome.
    const delivered = await api.importModel({ baseRevision: 0, requestId: 'open-1' })
    expect(delivered).toMatchObject({ outcome: 'canceled', kind: 'open' })

    const started = await api.importModel({ baseRevision: 0 })
    expect(started).toMatchObject({ outcome: 'pending', kind: 'import' })
    const importRequestId = (started as { requestId: string }).requestId
    const blockedOpen = await api.openProject({ baseRevision: 0 })
    expect(blockedOpen).toMatchObject({
      outcome: 'busy',
      requestId: importRequestId,
      kind: 'import',
    })
    expect(host.openPickCalls).toBe(1)
    host.importPicker.resolve(null)
    await flush()
  })

  it('delivers cancel exactly once, then the slot is free', async () => {
    const { api, session, host } = setup()
    const before = session.committedDocument
    const started = await api.importModel({ baseRevision: 0 })
    expect(started).toMatchObject({ outcome: 'pending', requestId: 'import-1' })
    host.importPicker.resolve(null)
    await flush()
    const terminal = await api.importModel({ baseRevision: 0, requestId: 'import-1' })
    expect(terminal).toMatchObject({ ok: true, outcome: 'canceled', kind: 'import' })
    expect(session.committedDocument).toBe(before)
    const again = await api.importModel({ baseRevision: 0, requestId: 'import-1' })
    expect(again).toMatchObject({ ok: false, code: 'invalid-arguments' })
    expect(host.restoreCalls).toBe(0)
    expect(host.clearCalls).toBe(0)
  })
})

describe('importModel settle races and failures', () => {
  it('reports missing companion by basename only, doc untouched', async () => {
    const { api, session, host } = setup()
    const before = session.committedDocument
    await api.importModel({ baseRevision: 0 })
    host.importPicker.resolve(missingCompanionPick())
    await flush()
    await flush()
    const terminal = (await api.importModel({
      baseRevision: 0,
      requestId: 'import-1',
    })) as Extract<ImportModelResult, { ok: true }>
    expect(terminal.outcome).toBe('failed')
    expect(terminal.missingResources).toEqual(['missing-buffer.bin'])
    expect(terminal.error).toBe('The model could not be imported.')
    const serialized = JSON.stringify(terminal)
    expect(serialized).not.toContain('companions/')
    expect(serialized).not.toContain('/tmp')
    expect(session.committedDocument).toBe(before)
    expect(session.revision).toBe(0)
    expect(host.restoreCalls).toBe(0)
  })

  it('reports corrupt bytes as sanitized failed, doc untouched', async () => {
    const { api, session, host } = setup()
    const before = session.committedDocument
    await api.importModel({ baseRevision: 0 })
    host.importPicker.resolve({
      files: [pickedFile('vehicle.glb', new Uint8Array([1, 2, 3, 4]))],
    })
    await flush()
    await flush()
    const terminal = await api.importModel({ baseRevision: 0, requestId: 'import-1' })
    expect(terminal).toMatchObject({ ok: true, outcome: 'failed' })
    expect(JSON.stringify(terminal)).not.toContain('/')
    expect(session.committedDocument).toBe(before)
  })

  it('returns stale when the project was replaced while picking', async () => {
    const { api, session, lifecycle, host } = setup()
    await api.importModel({ baseRevision: 0 })
    lifecycle.newProject()
    const blank = session.committedDocument
    host.importPicker.resolve(vehiclePick())
    await flush()
    await flush()
    const terminal = await api.importModel({ baseRevision: 0, requestId: 'import-1' })
    expect(terminal).toMatchObject({ ok: true, outcome: 'stale' })
    expect(session.committedDocument).toBe(blank)
    expect(host.restoreCalls).toBe(0)
  })

  it('appends onto the latest document when an edit races the picker', async () => {
    const { api, session, host } = setup()
    await api.importModel({ baseRevision: 0 })
    session.apply(() =>
      renamed(session.committedDocument, 'part-accessory', 'Edited accessory'),
    )
    const editedRevision = session.revision
    host.importPicker.resolve(vehiclePick())
    await flush()
    await flush()
    await flush()
    const terminal = (await api.importModel({
      baseRevision: 999,
      requestId: 'import-1',
    })) as Extract<ImportModelResult, { ok: true }>
    expect(terminal.outcome).toBe('imported')
    // Exactly one revision advance from the pre-append (edited) revision.
    expect(session.revision).toBe(editedRevision + 1)
    expect(terminal.revision).toBe(editedRevision + 1)
    const names = session.committedDocument.parts.map((p) => p.name)
    expect(names).toContain('Edited accessory')
    for (const axle of AXLE_NAMES) expect(names).toContain(axle)
  })
})

describe('demo: vehicle import beside accessory, undo removes only the append', () => {
  it('imports axles + named material, counts exact, undo/redo single step', async () => {
    const { api, session, lifecycle, host } = setup()
    const accessoryRevision = session.revision

    const started = await api.importModel({ baseRevision: accessoryRevision })
    expect(started).toMatchObject({ ok: true, outcome: 'pending', kind: 'import' })
    host.importPicker.resolve(vehiclePick())
    await flush()
    await flush()
    await flush()
    const terminal = (await api.importModel({
      baseRevision: 0,
      requestId: 'import-1',
    })) as Extract<ImportModelResult, { ok: true }>
    expect(terminal.outcome).toBe('imported')
    expect(terminal.rootId).toBeTruthy()
    expect(terminal.counts).toBeDefined()
    const counts = terminal.counts!
    const doc = session.committedDocument
    expect(counts.parts).toBe(4)
    expect(counts.groups).toBeGreaterThan(0)
    expect(counts.faces).toBe(4)
    expect(counts.textures).toBe(0)
    expect(counts.materials).toBe(1)
    // Counts agree with the appended fragment actually in the document.
    expect(doc.parts).toHaveLength(1 + counts.parts)
    expect(doc.materials?.map((m) => m.name)).toContain('Vehicle paint')
    const axleNames = doc.parts.map((p) => p.name).filter((n) => n.startsWith('Axle'))
    expect(axleNames).toEqual(expect.arrayContaining(AXLE_NAMES))
    expect(session.revision).toBe(accessoryRevision + 1)
    // Destination untouched: import neither clears nor restores, and the
    // saved baseline did not move (doc is dirty now by revision mismatch).
    expect(host.clearCalls).toBe(0)
    expect(host.restoreCalls).toBe(0)
    expect(lifecycle.savedRevision).toBe(0)
    expect(lifecycle.isDirty).toBe(true)

    // One undo removes only the append; redo restores it.
    session.undo()
    expect(session.committedDocument.parts.map((p) => p.id)).toEqual(['part-accessory'])
    expect(session.committedDocument.materials).toEqual([])
    session.redo()
    expect(session.committedDocument.parts).toHaveLength(5)
  })

  it('allows duplicate part names and keeps import id sets disjoint', async () => {
    const { api, session, host } = setup()
    const importOnce = async (requestId: string) => {
      host.importPicker = deferred()
      const started = await api.importModel({ baseRevision: session.revision })
      expect(started).toMatchObject({ outcome: 'pending', requestId })
      host.importPicker.resolve(vehiclePick())
      await flush()
      await flush()
      await flush()
      const terminal = await api.importModel({ baseRevision: 0, requestId })
      expect(terminal).toMatchObject({ outcome: 'imported' })
    }
    await importOnce('import-1')
    const firstIds = session.committedDocument.parts.map((p) => p.id)
    await importOnce('import-2')
    const secondIds = session.committedDocument.parts.map((p) => p.id)
    const appended = secondIds.filter((id) => !firstIds.includes(id))
    expect(appended).toHaveLength(4)
    expect(new Set(secondIds).size).toBe(secondIds.length)
    // Duplicate display names coexist (the second import reuses axle names).
    const names = session.committedDocument.parts.map((p) => p.name)
    for (const axle of AXLE_NAMES) {
      expect(names.filter((n) => n === axle)).toHaveLength(2)
    }
  })

  it('bounds warnings: entries capped, chars capped, total exact', async () => {
    const { api, host } = setup()
    await api.importModel({ baseRevision: 0 })
    host.importPicker.resolve(vehiclePick(12))
    await flush()
    await flush()
    await flush()
    const terminal = (await api.importModel({
      baseRevision: 0,
      requestId: 'import-1',
    })) as Extract<ImportModelResult, { ok: true }>
    expect(terminal.outcome).toBe('imported')
    expect(terminal.totalWarnings).toBeGreaterThan(8)
    expect(terminal.warnings).toHaveLength(8)
    for (const warning of terminal.warnings!) {
      expect(warning.length).toBeLessThanOrEqual(200)
      expect(warning).not.toContain('/')
    }
    expect(JSON.stringify(terminal)).not.toContain('/tmp')
  })
})
