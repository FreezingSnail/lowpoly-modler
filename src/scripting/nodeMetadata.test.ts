import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createGroup,
  createProject,
  validateExtrasRecord,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createPrimitivePart } from '../editor/primitives'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { serializeProjectManifest } from '../storage/projectManifest'
import { exportProjectGlb } from '../export/exportGlb'
import {
  validateEditBatch,
  validateInspectionQuery,
  type NodeMetadataInspectionResult,
} from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'

/**
 * B5 (lowpoly-modler-opi.5): set-metadata replaces a node's whole bounded
 * extras record (null clears); node-metadata query reads one node by
 * stable id. Reserved top-level `_`-prefixed keys are rejected.
 */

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
  putImageData(image: TestImageData): void {
    this.image = image
  }
  encode(): Uint8Array {
    if (!this.image) throw new Error('no image')
    return encodePng({ width: this.image.width, height: this.image.height, data: this.image.data, channels: 4, depth: 8 })
  }
}
class TestCanvas {
  width = 1
  height = 1
  private readonly context = new TestCanvasContext()
  getContext(): TestCanvasContext {
    return this.context
  }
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

function fixtureDocument(): ProjectDocument {
  return createProject({
    id: 'p-meta',
    name: 'Meta',
    groups: [
      createGroup({ id: 'g-band', name: 'Band' }),
      createGroup({ id: 'g-inner', name: 'Inner', parentGroupId: 'g-band' }),
    ],
    parts: [
      createPrimitivePart({ id: 'part-a', name: 'Part A', kind: 'box', parentGroupId: 'g-band' }),
      createPrimitivePart({ id: 'part-b', name: 'Part B', kind: 'box', parentGroupId: 'g-inner' }),
      createPrimitivePart({ id: 'part-c', name: 'Part C', kind: 'box' }),
    ],
  })
}

function setup(document: ProjectDocument, lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api }
}

const batch = (baseRevision: number, commands: unknown[]) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

const setMeta = (nodeId: unknown, extras: unknown) => ({ type: 'set-metadata', nodeId, extras })

function metadata(api: LiveEditorApi, nodeId: string): NodeMetadataInspectionResult {
  return api.inspectDetails({ kind: 'node-metadata', nodeId }) as NodeMetadataInspectionResult
}

function parseGlbJson(buffer: ArrayBuffer): Record<string, any> {
  const view = new DataView(buffer)
  const jsonLen = view.getUint32(12, true)
  return JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLen)).replace(/\0+$/u, ''))
}

describe('set-metadata + node-metadata query (B5)', () => {
  it('sets placement array + boolean on part and group; inspect returns clones', () => {
    const { session, api } = setup(fixtureDocument())
    const partExtras = { position: [1, 2, 3], steering: true, label: null, count: 0 }
    const result = api.execute(batch(0, [
      setMeta('part-a', partExtras),
      setMeta('g-band', { trailerPivot: { x: 1 } }),
    ]))
    expect(result.ok).toBe(true)
    expect(session.revision).toBe(1)

    const partMeta = metadata(api, 'part-a')
    expect(partMeta).toEqual({
      kind: 'node-metadata',
      revision: 1,
      nodeId: 'part-a',
      nodeKind: 'part',
      name: 'Part A',
      extras: partExtras,
    })
    const groupMeta = metadata(api, 'g-band')
    expect(groupMeta.nodeKind).toBe('group')
    expect(groupMeta.extras).toEqual({ trailerPivot: { x: 1 } })

    // Clone isolation both ways.
    ;(partMeta.extras!.position as number[]).push(99)
    expect(metadata(api, 'part-a').extras!.position).toEqual([1, 2, 3])
    ;(partExtras.position as number[]).push(100)
    expect(metadata(api, 'part-a').extras!.position).toEqual([1, 2, 3])
  })

  it('identical extras is a no-op (revision/history/identity unchanged)', () => {
    const { session, api } = setup(fixtureDocument())
    expect(api.execute(batch(0, [setMeta('part-a', { steering: true })])).ok).toBe(true)
    const revision = session.revision
    const docBefore = session.document
    const result = api.execute(batch(revision, [
      setMeta('part-a', { steering: true }),
      setMeta('part-b', null),
    ]))
    expect(result.ok).toBe(true)
    expect(session.revision).toBe(revision)
    expect(session.document).toBe(docBefore)
  })

  it('clear deletes the field; inspect reports null; archive omits the key', () => {
    const { session, api } = setup(fixtureDocument())
    expect(api.execute(batch(0, [setMeta('part-a', { steering: true })])).ok).toBe(true)
    expect(api.execute(batch(1, [setMeta('part-a', null)])).ok).toBe(true)
    const part = session.document.parts.find((p) => p.id === 'part-a')!
    expect('extras' in part).toBe(false)
    expect(metadata(api, 'part-a').extras).toBeNull()

    const manifest = serializeProjectManifest(session.document) as unknown as Record<string, any>
    expect(manifest.formatVersion).toBeLessThan(7)
    expect(manifest.parts.find((p: any) => p.id === 'part-a')).not.toHaveProperty('extras')
  })

  it('archive: set emits v7, reopen equal; materials keep v6 floor after clear-all', () => {
    const { session, api } = setup(fixtureDocument())
    expect(api.execute(batch(0, [
      setMeta('part-a', { steering: true }),
      setMeta('g-inner', { nested: { list: [1, false, null] } }),
    ])).ok).toBe(true)
    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    expect(reopened.parts.find((p) => p.id === 'part-a')!.extras).toEqual({ steering: true })
    expect(reopened.groups.find((g) => g.id === 'g-inner')!.extras).toEqual({ nested: { list: [1, false, null] } })
    expect(serializeProjectManifest(session.document).formatVersion).toBe(7)

    expect(api.execute(batch(1, [setMeta('part-a', null), setMeta('g-inner', null)])).ok).toBe(true)
    const cleared = serializeProjectManifest(session.document) as unknown as Record<string, any>
    expect(cleared.formatVersion).toBeLessThan(7)
    expect(cleared.parts[0]).not.toHaveProperty('extras')
    expect(cleared.groups[1]).not.toHaveProperty('extras')
  })

  it('rejects bad extras: unsafe nested, reserved _, depth, size, array root, wrong types', () => {
    const { session, api } = setup(fixtureDocument())
    const bad: unknown[] = [
      setMeta('part-a', JSON.parse('{"outer":{"__proto__":1}}')),
      setMeta('part-a', { _private: 1 }),
      setMeta('part-a', { nested: { _ok: 1, ['__proto__']: 2 } }),
      setMeta('part-a', [1, 2, 3]),
      setMeta('part-a', 'text'),
      setMeta('part-a', 42),
      setMeta('part-a', { data: 'x'.repeat(20 * 1024) }),
    ]
    let depthNine: Record<string, unknown> = { leaf: 1 }
    for (let i = 0; i < 8; i += 1) depthNine = { level: depthNine }
    bad.push(setMeta('part-a', depthNine))
    for (const command of bad) {
      const issues = validateEditBatch(batch(0, [command]))
      expect(issues.length, JSON.stringify(command).slice(0, 80)).toBeGreaterThan(0)
      const result = api.execute(batch(0, [command]))
      expect(result.ok).toBe(false)
      expect(session.revision).toBe(0)
    }
    // Nested underscore keys are fine.
    expect(validateEditBatch(batch(0, [setMeta('part-a', { nested: { _ok: 1 } })]))).toEqual([])
    // Shared B3 validator rejects non-finite directly (JSON wire cannot carry them).
    expect(validateExtrasRecord({ v: Number.NaN }, 'extras').length).toBeGreaterThan(0)
  })

  it('unknown node and stale revision reject without change', () => {
    const { session, api } = setup(fixtureDocument())
    const unknown = api.execute(batch(0, [setMeta('part-missing', { a: 1 })]))
    expect(unknown.ok).toBe(false)
    expect(JSON.stringify(unknown)).toContain('unknown-node')
    const stale = api.execute(batch(99, [setMeta('part-a', { a: 1 })]))
    expect(stale.ok).toBe(false)
    expect(session.revision).toBe(0)
    expect(() => metadata(api, 'part-missing')).toThrow()
  })

  it('locks: locked part, locked group self, locked descendant all reject; unlocked ok', () => {
    const lockedPart = setup(fixtureDocument(), ['part-a'])
    expect(lockedPart.api.execute(batch(0, [setMeta('part-a', { x: 1 })])).ok).toBe(false)
    expect(lockedPart.session.revision).toBe(0)

    const lockedGroup = setup(fixtureDocument(), ['g-band'])
    const groupResult = lockedGroup.api.execute(batch(0, [setMeta('g-band', { x: 1 })]))
    expect(groupResult.ok).toBe(false)
    expect(JSON.stringify(groupResult)).toContain('part-locked')

    const lockedChild = setup(fixtureDocument(), ['part-b'])
    expect(lockedChild.api.execute(batch(0, [setMeta('g-band', { x: 1 })])).ok).toBe(false)
    expect(lockedChild.api.execute(batch(0, [setMeta('g-inner', { x: 1 })])).ok).toBe(false)
    expect(lockedChild.api.execute(batch(0, [setMeta('part-c', { x: 1 })])).ok).toBe(true)
  })

  it('a later failing command rolls back the whole batch (atomic)', () => {
    const { session, api } = setup(fixtureDocument())
    const result = api.execute(batch(0, [
      setMeta('part-a', { steering: true }),
      { type: 'set-metadata', nodeId: 'nope', extras: { x: 1 } },
    ]))
    expect(result.ok).toBe(false)
    expect(session.revision).toBe(0)
    expect(session.document.parts.find((p) => p.id === 'part-a')!.extras).toBeUndefined()
  })

  it('undo/redo restore extras; executeAsync parity', async () => {
    const { session, api } = setup(fixtureDocument())
    expect(api.execute(batch(0, [setMeta('part-a', { steering: true })])).ok).toBe(true)
    expect(session.undo()).toBe(true)
    expect(metadata(api, 'part-a').extras).toBeNull()
    expect(session.redo()).toBe(true)
    expect(metadata(api, 'part-a').extras).toEqual({ steering: true })

    const asyncResult = await api.executeAsync(batch(session.revision, [setMeta('part-b', { ok: 1 })]))
    expect(asyncResult.ok).toBe(true)
    expect(metadata(api, 'part-b').extras).toEqual({ ok: 1 })
  })

  it('query validation is exact-record; reply bounded and leak-free', () => {
    const { api } = setup(fixtureDocument())
    expect(validateInspectionQuery({ kind: 'node-metadata', nodeId: 'part-a' })).toEqual([])
    for (const q of [
      { kind: 'node-metadata' },
      { kind: 'node-metadata', nodeId: 'part-a', cursor: { revision: 0, offset: 1 } },
      { kind: 'node-metadata', nodeId: '  ' },
      { kind: 'node-metadata', nodeId: 3 },
    ]) {
      expect(validateInspectionQuery(q).length).toBeGreaterThan(0)
    }

    const big = { data: 'x'.repeat(15 * 1024) }
    expect(api.execute(batch(0, [
      setMeta('part-a', big),
      setMeta('part-b', { secret: 'unrelated-node-value' }),
    ])).ok).toBe(true)
    const reply = metadata(api, 'part-a')
    const serialized = JSON.stringify(reply)
    expect(new TextEncoder().encode(serialized).length).toBeLessThanOrEqual(17 * 1024)
    expect(serialized).not.toContain('unrelated-node-value')
    expect(serialized).not.toContain('part-b')
  })

  it('journal records the modified node', async () => {
    const { api } = setup(fixtureDocument())
    expect(api.execute(batch(0, [setMeta('part-a', { steering: true })])).ok).toBe(true)
    const changes = api.inspectDetails({
      kind: 'changes',
      sinceRevision: 0,
    }) as unknown as { modifiedPartIds?: string[]; createdPartIds?: string[] }
    expect(JSON.stringify(changes)).toContain('part-a')
  })

  it('demo: steering flag set on animated part exports on body node, not carrier', async () => {
    const part = createPrimitivePart({ id: 'part-demo', name: 'DemoPart', kind: 'box' })
    const document = createProject({
      id: 'p-demo-meta',
      name: 'Demo',
      parts: [part],
      clips: [{
        id: 'clip-demo',
        name: 'Demo clip',
        endFrame: 24,
        loop: false,
        tracks: [{
          nodeId: 'part-demo',
          keys: [
            { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
            { frame: 24, position: { x: 1, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
          ],
        }],
      }],
    })
    const { session, api } = setup(document)
    expect(api.execute(batch(0, [setMeta('part-demo', { steering: true })])).ok).toBe(true)
    expect(metadata(api, 'part-demo').extras).toEqual({ steering: true })

    const json = parseGlbJson(await exportProjectGlb(session.document))
    const withExtras = (json.nodes as any[]).filter((n) => n.extras !== undefined)
    expect(withExtras).toHaveLength(1)
    expect(withExtras[0].name).toContain('body')
    expect(withExtras[0].extras).toEqual({ steering: true })
    const carrier = (json.nodes as any[]).find((n) => n.name === 'DemoPart')
    expect(carrier?.extras).toBeUndefined()
  })
})
