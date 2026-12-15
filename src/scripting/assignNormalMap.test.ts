/**
 * MCP `assign_normal_map` over the shared picker slot (lowpoly-modler-bjk).
 *
 * The fake host mirrors the desktop picker: the hook returns the picked
 * PNG's display name and raw bytes (or null on cancel) and the api runs
 * the real Paint `assignNormalMap` through the pinned session handler.
 * No machine path or image bytes ever cross the api results.
 */
import { encode as encodePng } from 'fast-png'
import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { ProjectLifecycle } from '../editor/projectLifecycle'
import type { PartViewState } from '../editor/editability'
import {
  assignNormalMap as assignNormalMapDocument,
  decodeNormalMapPng,
} from '../paint/normalMap'
import {
  createLiveEditorApi,
  type AssignNormalMapResult,
  type LiveEditorApi,
  type PickedNormalMapPng,
} from './liveEditorApi'

const SIZE = 8

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function greyPixels(): Uint8Array {
  const pixels = new Uint8Array(SIZE * SIZE * 4)
  for (let index = 0; index < pixels.length; index += 4) {
    pixels[index] = 180
    pixels[index + 1] = 170
    pixels[index + 2] = 160
    pixels[index + 3] = 255
  }
  return pixels
}

function fixtureDocument(): ProjectDocument {
  const part = createPart({
    id: 'part-box',
    name: 'Box',
    mesh: {
      vertices: [
        { id: 'v0', position: { x: -1, y: -1, z: 0 } },
        { id: 'v1', position: { x: 1, y: -1, z: 0 } },
        { id: 'v2', position: { x: 1, y: 1, z: 0 } },
        { id: 'v3', position: { x: -1, y: 1, z: 0 } },
      ],
      faces: [
        {
          id: 'face-front',
          vertexIds: ['v0', 'v1', 'v2', 'v3'],
          baseColor: [180, 170, 160, 255],
          textureId: 'page',
          slot: 0,
          uvs: [
            { u: 0, v: 0 },
            { u: 1, v: 0 },
            { u: 1, v: 1 },
            { u: 0, v: 1 },
          ],
        },
      ],
    },
  })
  return createProject({
    id: 'assign-normal-fixture',
    name: 'Assign normal fixture',
    parts: [part],
    textures: [
      {
        id: 'page',
        ownerPartId: 'part-box',
        width: SIZE,
        height: SIZE,
        pixels: greyPixels(),
      },
    ],
  })
}

function ridgePng(green = 128): Uint8Array {
  const data = new Uint8Array(SIZE * SIZE * 3)
  for (let index = 0; index < data.length; index += 3) {
    const x = Math.floor(index / 3) % SIZE
    data[index] = x < SIZE / 2 ? 37 : 218
    data[index + 1] = green
    data[index + 2] = 218
  }
  return encodePng({ width: SIZE, height: SIZE, data, channels: 3, depth: 8 })
}

class FakePickerHost {
  calls = 0
  picker: Deferred<PickedNormalMapPng | null> = deferred()

  hook = async (): Promise<PickedNormalMapPng | null> => {
    this.calls += 1
    return this.picker.promise
  }
}

interface Harness {
  session: EditorSession
  lifecycle: ProjectLifecycle
  host: FakePickerHost
  api: LiveEditorApi
  setViewState: (state: PartViewState) => void
}

function setup(withLayer = false): Harness {
  const session = new EditorSession(fixtureDocument())
  if (withLayer) {
    session.apply((doc) => assignNormalMapDocument(doc, 'page', ridgePng(90)))
  }
  const lifecycle = new ProjectLifecycle(session)
  const host = new FakePickerHost()
  let viewState: PartViewState = {
    hiddenPartIds: new Set<string>(),
    lockedPartIds: new Set<string>(),
  }
  const api = createLiveEditorApi({
    session,
    getProjectGeneration: () => lifecycle.generation,
    getPartViewState: () => viewState,
    assignNormalMapFile: host.hook,
  })
  return {
    session,
    lifecycle,
    host,
    api,
    setViewState: (state) => {
      viewState = state
    },
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

function renamed(doc: ProjectDocument): ProjectDocument {
  return {
    ...doc,
    parts: doc.parts.map((part) =>
      part.id === 'part-box' ? { ...part, name: 'Renamed box' } : part,
    ),
  }
}

function layerBytes(session: EditorSession): Uint8Array | undefined {
  return session.committedDocument.textures.find((t) => t.id === 'page')
    ?.normalMap?.sourceBytes
}

async function poll(
  api: LiveEditorApi,
  baseRevision: number,
  requestId = 'normal-map-1',
): Promise<AssignNormalMapResult> {
  return api.assignNormalMap({ baseRevision, requestId })
}

describe('assignNormalMap start guards', () => {
  it('rejects malformed arguments without launching the picker', async () => {
    const { api, host } = setup()
    for (const value of [
      {},
      { baseRevision: 0 },
      { baseRevision: 0, textureId: '' },
      { baseRevision: 0, textureId: 'page', path: '/tmp/normal.png' },
      { baseRevision: 0, textureId: 'page', bytes: [1, 2, 3] },
      { baseRevision: 0, textureId: 'page', strength: 5 },
      { baseRevision: 0, textureId: 'page', strength: Number.NaN },
      { baseRevision: 0, textureId: 'page', directXInput: 'yes' },
      { baseRevision: 0, textureId: 'page', enabled: 1 },
      { baseRevision: 0, requestId: 'normal-map-1', textureId: 'page' },
      { baseRevision: 0, requestId: 9 },
      { baseRevision: -1, textureId: 'page' },
      null,
    ]) {
      const result = await api.assignNormalMap(value)
      expect(result).toEqual({
        ok: false,
        code: 'invalid-arguments',
        message: 'assign_normal_map arguments are invalid.',
      })
    }
    expect(host.calls).toBe(0)
  })

  it('rejects a stale baseRevision without launching the picker', async () => {
    const { api, host } = setup()
    const result = await api.assignNormalMap({
      baseRevision: 42,
      textureId: 'page',
    })
    expect(result).toMatchObject({ ok: false, code: 'stale-revision' })
    expect(host.calls).toBe(0)
  })

  it('reports unsupported-host without a picker hook', async () => {
    const api = createLiveEditorApi({ session: new EditorSession(fixtureDocument()) })
    const result = await api.assignNormalMap({
      baseRevision: 0,
      textureId: 'page',
    })
    expect(result).toMatchObject({ ok: true, outcome: 'unsupported-host' })
  })

  it('fails unknown pages and locked shared pages without launching the picker', async () => {
    const { api, host, setViewState } = setup()
    const unknown = await api.assignNormalMap({
      baseRevision: 0,
      textureId: 'nope',
    })
    expect(unknown).toMatchObject({ ok: true, outcome: 'failed' })
    if (unknown.ok) {
      expect(unknown.error).toContain('unknown paint page')
    }
    expect(host.calls).toBe(0)

    setViewState({
      hiddenPartIds: new Set<string>(),
      lockedPartIds: new Set(['part-box']),
    })
    const locked = await api.assignNormalMap({
      baseRevision: 0,
      textureId: 'page',
    })
    expect(locked).toMatchObject({ ok: true, outcome: 'failed' })
    if (locked.ok) {
      expect(locked.error).toContain('shared with inaccessible')
    }
    expect(host.calls).toBe(0)
  })

  it('reports busy while editing, without launching the picker', async () => {
    const { api, session, host } = setup()
    session.begin()
    try {
      const result = await api.assignNormalMap({
        baseRevision: 0,
        textureId: 'page',
      })
      expect(result).toMatchObject({ ok: true, outcome: 'busy' })
    } finally {
      session.cancel()
    }
    expect(host.calls).toBe(0)
  })
})

describe('assignNormalMap happy paths', () => {
  it('assigns a picked RGB PNG as one undo step with Paint defaults', async () => {
    const { api, session, host } = setup()
    const started = await api.assignNormalMap({
      baseRevision: 0,
      textureId: 'page',
    })
    expect(started).toMatchObject({
      ok: true,
      outcome: 'pending',
      kind: 'normal-map',
      requestId: 'normal-map-1',
      textureId: 'page',
    })
    expect(host.calls).toBe(1)

    const pending = await poll(api, 0)
    expect(pending).toMatchObject({ outcome: 'pending' })

    const bytes = ridgePng()
    host.picker.resolve({ filename: 'ridge.png', bytes })
    await flush()
    const terminal = await poll(api, 0)
    expect(terminal).toMatchObject({
      ok: true,
      outcome: 'assigned',
      kind: 'normal-map',
      textureId: 'page',
      width: SIZE,
      height: SIZE,
      directXInput: false,
      strength: 1,
      enabled: true,
      revision: 1,
    })
    expect(JSON.stringify(terminal)).not.toContain('ridge.png')
    expect(JSON.stringify(terminal)).not.toContain('/tmp')
    const layer = session.committedDocument.textures[0]!.normalMap
    expect(layer?.kind).toBe('png')
    expect(layer?.sourceBytes).toEqual(bytes)
    expect(session.revision).toBe(1)

    // Exactly one undo step removes only the assignment; redo restores it.
    session.undo()
    expect(
      session.committedDocument.textures[0]!.normalMap,
    ).toBeUndefined()
    session.redo()
    expect(session.committedDocument.textures[0]!.normalMap?.sourceBytes).toEqual(
      bytes,
    )
  })

  it('inverts green exactly once only when directXInput is set', async () => {
    const { api, session, host } = setup()
    await api.assignNormalMap({
      baseRevision: 0,
      textureId: 'page',
      directXInput: true,
      strength: 2.5,
      enabled: false,
    })
    host.picker.resolve({ filename: 'dx.PNG', bytes: ridgePng(170) })
    await flush()
    const terminal = await poll(api, 0)
    expect(terminal).toMatchObject({
      outcome: 'assigned',
      directXInput: true,
      strength: 2.5,
      enabled: false,
    })
    const stored = layerBytes(session)!
    const decoded = decodeNormalMapPng(stored, { width: SIZE, height: SIZE })
    expect(decoded.pixels[1]).toBe(255 - 170)
    expect(session.committedDocument.textures[0]!.normalMap?.enabled).toBe(false)
  })

  it('replaces a previous layer and one undo restores it', async () => {
    const { api, session, host } = setup(true)
    const previous = layerBytes(session)
    const started = await api.assignNormalMap({
      baseRevision: session.revision,
      textureId: 'page',
    })
    expect(started).toMatchObject({ outcome: 'pending' })
    const bytes = ridgePng(200)
    host.picker.resolve({ filename: 'new.png', bytes })
    await flush()
    const terminal = await poll(api, session.revision)
    expect(terminal).toMatchObject({ outcome: 'assigned' })
    expect(layerBytes(session)).toEqual(bytes)
    session.undo()
    expect(layerBytes(session)).toEqual(previous)
  })
})

describe('assignNormalMap failures preserve the previous layer', () => {
  it('delivers canceled exactly once, then the slot is free', async () => {
    const { api, session, host } = setup(true)
    const before = session.committedDocument
    const beforeBytes = layerBytes(session)
    const revision = session.revision
    await api.assignNormalMap({ baseRevision: revision, textureId: 'page' })
    host.picker.resolve(null)
    await flush()
    const terminal = await poll(api, revision)
    expect(terminal).toMatchObject({ ok: true, outcome: 'canceled' })
    expect(session.committedDocument).toBe(before)
    expect(layerBytes(session)).toBe(beforeBytes)
    const again = await poll(api, revision)
    expect(again).toMatchObject({ ok: false, code: 'invalid-arguments' })
  })

  it('rejects dimension mismatches, corrupt bytes and non-PNG names', async () => {
    const wrongSize = encodePng({
      width: 4,
      height: SIZE,
      data: new Uint8Array(4 * SIZE * 3).fill(128),
      channels: 3,
      depth: 8,
    })
    const cases: { name: string; pick: PickedNormalMapPng }[] = [
      {
        name: 'dimension mismatch',
        pick: { filename: 'small.png', bytes: wrongSize },
      },
      {
        name: 'corrupt bytes',
        pick: { filename: 'junk.png', bytes: new Uint8Array([1, 2, 3]) },
      },
      {
        name: 'valid PNG under a non-PNG name',
        pick: { filename: 'ridge.jpg', bytes: ridgePng() },
      },
      {
        name: 'empty bytes',
        pick: { filename: 'empty.png', bytes: new Uint8Array(0) },
      },
    ]
    for (const { name, pick } of cases) {
      const { api, session, host } = setup(true)
      const before = session.committedDocument
      const beforeBytes = layerBytes(session)
      const revision = session.revision
      const canUndo = session.canUndo
      await api.assignNormalMap({ baseRevision: revision, textureId: 'page' })
      host.picker.resolve(pick)
      await flush()
      const terminal = await poll(api, revision)
      expect(terminal, name).toMatchObject({ ok: true, outcome: 'failed' })
      expect(session.committedDocument, name).toBe(before)
      expect(layerBytes(session), name).toBe(beforeBytes)
      expect(session.revision, name).toBe(revision)
      expect(session.canUndo, name).toBe(canUndo)
      expect(JSON.stringify(terminal)).not.toContain('/tmp')
      expect(JSON.stringify(terminal)).not.toContain(pick.filename)
    }
  })

  it('reports stale when an edit lands while the picker is open', async () => {
    const { api, session, host } = setup(true)
    const beforeBytes = layerBytes(session)
    const revision = session.revision
    await api.assignNormalMap({ baseRevision: revision, textureId: 'page' })
    session.apply(renamed)
    host.picker.resolve({ filename: 'ridge.png', bytes: ridgePng(10) })
    await flush()
    const terminal = await poll(api, session.revision)
    expect(terminal).toMatchObject({ ok: true, outcome: 'stale' })
    expect(session.committedDocument.parts[0]!.name).toBe('Renamed box')
    expect(layerBytes(session)).toBe(beforeBytes)
  })

  it('reports stale when the project is replaced while picking', async () => {
    const { api, session, lifecycle, host } = setup(true)
    const revision = session.revision
    await api.assignNormalMap({ baseRevision: revision, textureId: 'page' })
    lifecycle.newProject()
    const blank = session.committedDocument
    host.picker.resolve({ filename: 'ridge.png', bytes: ridgePng() })
    await flush()
    const terminal = await poll(api, revision)
    expect(terminal).toMatchObject({ ok: true, outcome: 'stale' })
    expect(session.committedDocument).toBe(blank)
  })

  it('fails when a sharing part locks while the picker is open', async () => {
    const { api, session, host, setViewState } = setup(true)
    const before = session.committedDocument
    const beforeBytes = layerBytes(session)
    const revision = session.revision
    await api.assignNormalMap({ baseRevision: revision, textureId: 'page' })
    setViewState({
      hiddenPartIds: new Set<string>(),
      lockedPartIds: new Set(['part-box']),
    })
    host.picker.resolve({ filename: 'ridge.png', bytes: ridgePng(10) })
    await flush()
    const terminal = await poll(api, revision)
    expect(terminal).toMatchObject({ ok: true, outcome: 'failed' })
    expect(session.committedDocument).toBe(before)
    expect(layerBytes(session)).toBe(beforeBytes)
  })

  it('reports failed when the picker hook throws', async () => {
    const { api, session, host } = setup(true)
    const before = session.committedDocument
    const revision = session.revision
    await api.assignNormalMap({ baseRevision: revision, textureId: 'page' })
    host.picker.reject(new Error('/secret/path/normal.png exploded'))
    await flush()
    const terminal = await poll(api, revision)
    expect(terminal).toMatchObject({ ok: true, outcome: 'failed' })
    if (terminal.ok) {
      expect(terminal.error).toBe('The normal map could not be assigned.')
    }
    expect(JSON.stringify(terminal)).not.toContain('/secret/path')
    expect(session.committedDocument).toBe(before)
  })

  it('reports busy for a second start while a pick is pending', async () => {
    const { api, host } = setup()
    const started = await api.assignNormalMap({
      baseRevision: 0,
      textureId: 'page',
    })
    expect(started).toMatchObject({ outcome: 'pending' })
    const busy = await api.assignNormalMap({
      baseRevision: 0,
      textureId: 'page',
    })
    expect(busy).toMatchObject({
      ok: true,
      outcome: 'busy',
      kind: 'normal-map',
      requestId: 'normal-map-1',
    })
    expect(host.calls).toBe(1)
    host.picker.resolve(null)
    await flush()
  })
})
