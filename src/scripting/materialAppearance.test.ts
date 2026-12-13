import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import * as THREE from 'three'
import {
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { createSampleDocument } from '../editor/document.fixtures'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createPrimitivePart } from '../editor/primitives'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { exportProjectGlb } from '../export/exportGlb'
import modelingExamples from '../../src-tauri/crates/modler-mcp/fixtures/modeling-examples.json'
import { createPartObject, partRenderKey } from '../viewport/sceneObjects'
import {
  validateEditBatch,
  validateInspectionQuery,
  type MaterialsInspectionResult,
} from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'

/**
 * M5 (lowpoly-modler-cyp.5): create/update-material appearance fields
 * (unlit/emissive/mapTint/alphaMode/alphaCutoff) with patch/reset
 * semantics, unsupported-combo rejects, locked dependents, and the
 * paged `materials` inspection query.
 */

beforeAll(() => {
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('document', { createElement: () => new TestCanvas() })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
})
afterAll(() => {
  vi.unstubAllGlobals()
})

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

const COLOR = [200, 30, 30, 255] as [number, number, number, number]

function setup(document: ProjectDocument, lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api }
}

const batch = (baseRevision: number, commands: unknown[]) => ({ dslVersion: 1, baseRevision, commands })
const createMat = (extra: Record<string, unknown> = {}) => ({
  type: 'create-material',
  materialId: 'mat-a',
  name: 'MatA',
  color: COLOR,
  ...extra,
})
const updateMat = (extra: Record<string, unknown> = {}) => ({
  type: 'update-material',
  materialId: 'mat-a',
  ...extra,
})

function materials(api: LiveEditorApi, cursor?: { revision: number; offset: number }): MaterialsInspectionResult {
  return api.inspectDetails({
    kind: 'materials',
    ...(cursor === undefined ? {} : { cursor }),
  }) as MaterialsInspectionResult
}

function parseGlbJson(buffer: ArrayBuffer): Record<string, any> {
  const view = new DataView(buffer)
  const jsonLen = view.getUint32(12, true)
  return JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLen)).replace(/\0+$/u, ''))
}

describe('material appearance commands (M5)', () => {
  it('create with appearance fields stores them; omitted stay absent', () => {
    const { session, api } = setup(createProject({ id: 'p-ma', name: 'MA' }))
    const result = api.execute(batch(0, [
      createMat({ emissive: [0.25, 0.5, 1], alphaMode: 'MASK', alphaCutoff: 0.25 }),
      { type: 'create-material', materialId: 'mat-b', name: 'MatB', color: COLOR },
    ]))
    expect(result.ok).toBe(true)
    const [a, b] = session.document.materials!
    expect(a).toMatchObject({ emissive: [0.25, 0.5, 1], alphaMode: 'MASK', alphaCutoff: 0.25 })
    expect(a).not.toHaveProperty('unlit')
    expect(b).not.toHaveProperty('emissive')
    expect(b).not.toHaveProperty('alphaMode')
  })

  it('partial patch: only emissive changes, others preserved; identical no-op', () => {
    const { session, api } = setup(createProject({ id: 'p-pp', name: 'PP' }))
    expect(api.execute(batch(0, [
      createMat({ unlit: false, emissive: [0.1, 0.2, 0.3], mapTint: [0.5, 0.5, 0.5], alphaMode: 'MASK', alphaCutoff: 0.25 }),
    ])).ok).toBe(true)
    const rev = session.revision
    expect(api.execute(batch(rev, [updateMat({ emissive: [0.9, 0.8, 0.7] })])).ok).toBe(true)
    const record = session.document.materials![0]
    expect(record.emissive).toEqual([0.9, 0.8, 0.7])
    expect(record.mapTint).toEqual([0.5, 0.5, 0.5])
    expect(record.alphaMode).toBe('MASK')
    expect(record.alphaCutoff).toBe(0.25)
    expect(record.color).toEqual(COLOR)

    const rev2 = session.revision
    const docBefore = session.document
    expect(api.execute(batch(rev2, [updateMat({ emissive: [0.9, 0.8, 0.7] })])).ok).toBe(true)
    expect(session.revision).toBe(rev2)
    expect(session.document).toBe(docBefore)
  })

  it('explicit resets: null clears each field; inspect shows effective defaults', () => {
    const { session, api } = setup(createProject({ id: 'p-reset', name: 'Reset' }))
    expect(api.execute(batch(0, [
      createMat({ unlit: true, mapTint: [0.5, 0.5, 0.5], alphaMode: 'MASK', alphaCutoff: 0.25 }),
    ])).ok).toBe(true)
    expect(api.execute(batch(1, [
      updateMat({ unlit: null, mapTint: null, alphaMode: null, alphaCutoff: null }),
    ])).ok).toBe(true)
    const record = session.document.materials![0]
    expect(record).not.toHaveProperty('unlit')
    expect(record).not.toHaveProperty('mapTint')
    expect(record).not.toHaveProperty('alphaMode')
    expect(record).not.toHaveProperty('alphaCutoff')
    const row = materials(api).items[0]
    expect(row.unlit).toBe(false)
    expect(row.emissive).toBeNull()
    expect(row.mapTint).toBeNull()
    expect(row.alphaMode).toBeNull()
    expect(row.alphaCutoff).toBeNull()
  })

  it('alphaMode reset keeps cutoff? No: cutoff without MASK resulting combo rejects', () => {
    const { session, api } = setup(createProject({ id: 'p-combo2', name: 'Combo2' }))
    expect(api.execute(batch(0, [createMat({ alphaMode: 'MASK', alphaCutoff: 0.25 })])).ok).toBe(true)
    // Clearing mode while cutoff remains stored → unsupported combo.
    const result = api.execute(batch(1, [updateMat({ alphaMode: null })]))
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('invalid-material-appearance')
    expect(session.document.materials![0].alphaMode).toBe('MASK')
  })

  it('unsupported combos reject: unlit+emissive (create & patch), cutoff without MASK', () => {
    const { api } = setup(createProject({ id: 'p-combo', name: 'Combo' }))
    const createBad = batch(0, [createMat({ unlit: true, emissive: [0.5, 0, 0] })])
    expect(validateEditBatch(createBad).some((i) => i.code === 'invalid-material-appearance')).toBe(true)
    expect(api.execute(createBad).ok).toBe(false)

    expect(api.execute(batch(0, [createMat({ emissive: [0.5, 0, 0] })])).ok).toBe(true)
    const patchBad = api.execute(batch(1, [updateMat({ unlit: true })]))
    expect(patchBad.ok).toBe(false)
    expect(JSON.stringify(patchBad)).toContain('invalid-material-appearance')

    const cutoffBad = api.execute(batch(1, [updateMat({ alphaCutoff: 0.3 })]))
    expect(cutoffBad.ok).toBe(false)

    const cutoffBadCreate = batch(0, [
      { type: 'create-material', materialId: 'mat-c', name: 'C', color: COLOR, alphaCutoff: 0.3 },
    ])
    expect(validateEditBatch(cutoffBadCreate).some((i) => i.code === 'invalid-material-appearance')).toBe(true)
  })

  it('bad tuples and values reject at validation', () => {
    const badCommands: unknown[] = [
      updateMat({ emissive: [0.5, 0.5] }),
      updateMat({ emissive: ['0.5', 0, 0] }),
      updateMat({ emissive: [1.5, 0, 0] }),
      updateMat({ mapTint: [-0.1, 0, 0] }),
      updateMat({ alphaMode: 'WEIRD' }),
      updateMat({ alphaCutoff: -1 }),
      updateMat({ alphaCutoff: '0.5' }),
      updateMat({ unlit: 'yes' }),
      createMat({ emissive: [0, 0] }),
    ]
    for (const command of badCommands) {
      expect(validateEditBatch(batch(0, [command])).length, JSON.stringify(command).slice(0, 90)).toBeGreaterThan(0)
    }
    // One valid appearance-only patch satisfies at-least-one.
    expect(validateEditBatch(batch(0, [updateMat({ emissive: [0.5, 0, 0] })]))).toEqual([])
  })

  it('duplicate create id rejects; update unknown rejects', () => {
    const { api } = setup(createProject({ id: 'p-dupm', name: 'DupM' }))
    expect(api.execute(batch(0, [createMat()])).ok).toBe(true)
    const dup = api.execute(batch(1, [createMat()]))
    expect(dup.ok).toBe(false)
    expect(JSON.stringify(dup)).toContain('duplicate-material')
    const unknown = api.execute(batch(1, [updateMat({ materialId: 'mat-missing', name: 'X' })]))
    expect(unknown.ok).toBe(false)
  })

  it('locked dependent rejects whole batch atomically', () => {
    const document = createProject({
      id: 'p-lockmat',
      name: 'LockMat',
      parts: [createPrimitivePart({ id: 'part-x', name: 'PartX', kind: 'box', baseColor: COLOR })],
      materials: [{ id: 'mat-a', name: 'MatA', color: COLOR }],
    })
    document.parts[0].mesh.faces = document.parts[0].mesh.faces.map((f) => ({ ...f, materialId: 'mat-a' }))
    const { session, api } = setup(document, ['part-x'])
    const result = api.execute(batch(0, [
      { type: 'create-material', materialId: 'mat-new', name: 'New', color: COLOR },
      updateMat({ emissive: [0.5, 0, 0] }),
    ]))
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('part-locked')
    expect(session.revision).toBe(0)
    expect(session.document.materials).toHaveLength(1)
  })

  it('shared users: patch unlit → both parts preview basic + export extension', async () => {
    const mkPart = (id: string, name: string) => {
      const base = createPrimitivePart({ id, name, kind: 'box', baseColor: COLOR })
      return {
        ...base,
        mesh: {
          vertices: base.mesh.vertices,
          faces: base.mesh.faces.map((f) => ({ ...f, materialId: 'mat-a' })),
        },
      }
    }
    const document = createProject({
      id: 'p-shared',
      name: 'Shared',
      parts: [mkPart('part-1', 'One'), mkPart('part-2', 'Two')],
      materials: [{ id: 'mat-a', name: 'MatA', color: COLOR }],
    })
    const { session, api } = setup(document)
    expect(api.execute(batch(0, [updateMat({ unlit: true })])).ok).toBe(true)
    for (const part of session.document.parts) {
      const built = createPartObject(part, { document: session.document })
      try {
        const mats = built.object.material as any[]
        expect(mats.every((m) => m.isMeshBasicMaterial)).toBe(true)
      } finally {
        built.dispose()
      }
    }
    const json = parseGlbJson(await exportProjectGlb(session.document, { mode: 'model-only' }))
    expect(json.materials).toHaveLength(1)
    expect(json.materials[0].extensions.KHR_materials_unlit).toEqual({})
    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    expect(reopened.materials![0].unlit).toBe(true)
  })
})

describe('materials inspection query (M5)', () => {
  it('paged sorted by id with effective defaults + usage counts, zero-user included', () => {
    const parts = [createPrimitivePart({ id: 'part-cu', name: 'CU', kind: 'box', baseColor: COLOR })]
    parts[0].mesh.faces = parts[0].mesh.faces.map((f, i) =>
      i === 0 ? { ...f, materialId: 'mat-b' } : f,
    )
    const matList = Array.from({ length: 70 }, (_, i) => ({
      id: `mat-${String(i).padStart(3, '0')}`,
      name: `M${i}`,
      color: COLOR,
      ...(i === 1 ? { alphaMode: 'MASK' as const } : {}),
    }))
    const document = createProject({ id: 'p-page', name: 'Page', parts, materials: matList })
    const { api } = setup(document)
    const first = materials(api)
    expect(first.kind).toBe('materials')
    expect(first.items.length).toBeGreaterThan(0)
    expect(first.items.length).toBeLessThanOrEqual(64)
    expect(first.items[0].id).toBe('mat-000')
    expect(first.nextCursor).not.toBeNull()
    const all = [...first.items]
    let cursor = first.nextCursor
    while (cursor !== null) {
      const page = materials(api, cursor)
      all.push(...page.items)
      cursor = page.nextCursor
    }
    expect(all).toHaveLength(70)
    expect(all.map((r) => r.id)).toEqual([...all.map((r) => r.id)].sort())
    const used = all.find((r) => r.id === 'mat-b')!
    // mat-b does not exist among mat-000..069 by that name scheme; use mat-001 instead:
    const maskRow = all.find((r) => r.id === 'mat-001')!
    expect(maskRow.alphaMode).toBe('MASK')
    expect(maskRow.alphaCutoff).toBe(0.5)
    expect(maskRow.unlit).toBe(false)
    expect(maskRow.emissive).toBeNull()
    expect(all.find((r) => r.id === 'mat-069')!.faceCount).toBe(0)
    void used
  })

  it('counts faces/parts for a used material; stale cursor rejects', () => {
    const part = createPrimitivePart({ id: 'part-u', name: 'U', kind: 'box', baseColor: COLOR })
    part.mesh.faces = part.mesh.faces.map((f, i) => (i < 2 ? { ...f, materialId: 'mat-a' } : f))
    const document = createProject({
      id: 'p-counts',
      name: 'Counts',
      parts: [part],
      materials: [{ id: 'mat-a', name: 'A', color: COLOR, emissive: [0.25, 0.5, 1] }],
    })
    const { api, session } = setup(document)
    const row = materials(api).items[0]
    expect(row).toMatchObject({ id: 'mat-a', faceCount: 2, partCount: 1, emissive: [0.25, 0.5, 1] })
    const page = materials(api)
    session.apply((doc) => ({ ...doc, name: 'Changed' }))
    expect(() => {
      api.inspectDetails({ kind: 'materials', cursor: { revision: 0, offset: 1 } })
    }).toThrow()
    void page
  })

  it('validates exact-record shape', () => {
    expect(validateInspectionQuery({ kind: 'materials' })).toEqual([])
    expect(validateInspectionQuery({ kind: 'materials', cursor: { revision: 0, offset: 64 } })).toEqual([])
    expect(validateInspectionQuery({ kind: 'materials', nodeId: 'x' }).length).toBeGreaterThan(0)
  })
})

describe('preview invalidation (M5)', () => {
  it('renderKey flips per appearance field, not on name-only patch', () => {
    const part = createPrimitivePart({ id: 'part-rk', name: 'RK', kind: 'box', baseColor: COLOR })
    part.mesh.faces = part.mesh.faces.map((f) => ({ ...f, materialId: 'mat-a' }))
    const base = [{ id: 'mat-a', name: 'A', color: COLOR }]
    const key0 = partRenderKey(part, base)
    expect(partRenderKey(part, [{ ...base[0], name: 'Renamed' }])).toBe(key0)
    expect(partRenderKey(part, [{ ...base[0], unlit: true }])).not.toBe(key0)
    expect(partRenderKey(part, [{ ...base[0], emissive: [1, 0, 0] }])).not.toBe(key0)
    expect(partRenderKey(part, [{ ...base[0], alphaMode: 'MASK' as const }])).not.toBe(key0)
  })
})

describe('demo: lamp + cutout sign authored entirely through commands (M5)', () => {
  it('create+assign+inspect+independent patches+export flags', async () => {
    const { session, api } = setup(createProject({ id: 'p-demo-m5', name: 'Demo M5' }))
    const authored = api.execute(batch(0, [
      { type: 'create-material', materialId: 'mat-lamp', name: 'LampGlow', color: [255, 200, 120, 255], emissive: [0.25, 0.5, 1] },
      { type: 'create-material', materialId: 'mat-sign', name: 'SignCut', color: COLOR, alphaMode: 'MASK', alphaCutoff: 0.25 },
      { type: 'add-part', name: 'Lamp', primitive: 'box', position: { x: 0, y: 0, z: 0 }, baseColor: COLOR },
      { type: 'add-part', name: 'Sign', primitive: 'box', position: { x: 3, y: 0, z: 0 }, baseColor: COLOR },
    ]))
    expect(authored.ok).toBe(true)
    const lampPart = session.document.parts.find((p) => p.name === 'Lamp')!
    const signPart = session.document.parts.find((p) => p.name === 'Sign')!
    expect(api.execute(batch(1, [
      { type: 'assign-material', selector: { partId: lampPart.id }, materialId: 'mat-lamp' },
      { type: 'assign-material', selector: { partId: signPart.id }, materialId: 'mat-sign' },
    ])).ok).toBe(true)

    const rows = materials(api).items
    expect(rows.find((r) => r.id === 'mat-lamp')).toMatchObject({
      name: 'LampGlow', emissive: [0.25, 0.5, 1], alphaMode: null, faceCount: 6, partCount: 1,
    })
    expect(rows.find((r) => r.id === 'mat-sign')).toMatchObject({
      alphaMode: 'MASK', alphaCutoff: 0.25, faceCount: 6, partCount: 1,
    })

    // Independent changes: sign cutoff only, lamp emissive only.
    expect(api.execute(batch(2, [
      updateMat({ materialId: 'mat-sign', alphaCutoff: 0.75 }),
      updateMat({ materialId: 'mat-lamp', emissive: [0.1, 0.2, 0.3] }),
    ])).ok).toBe(true)
    const after = materials(api).items
    expect(after.find((r) => r.id === 'mat-sign')!.alphaCutoff).toBe(0.75)
    expect(after.find((r) => r.id === 'mat-lamp')!.emissive).toEqual([0.1, 0.2, 0.3])
    expect(after.find((r) => r.id === 'mat-lamp')!.alphaMode).toBeNull()

    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    const json = parseGlbJson(await exportProjectGlb(reopened, { mode: 'model-only' }))
    const lamp = json.materials.find((m: any) => m.name === 'LampGlow')!
    const sign = json.materials.find((m: any) => m.name === 'SignCut')!
    expect(lamp.emissiveFactor).toEqual([0.1, 0.2, 0.3])
    expect(lamp.extensions?.KHR_materials_unlit).toBeUndefined()
    expect(sign.alphaMode).toBe('MASK')
    expect(sign.alphaCutoff).toBeCloseTo(0.75, 6)
    expect(sign.emissiveFactor).toBeUndefined()
  })
})

describe('metallic and roughness storage (M02)', () => {
  it('create stores metallic/roughness; omitted stays absent with matte inspection defaults', () => {
    const { session, api } = setup(createProject({ id: 'p-m02', name: 'M02' }))
    const result = api.execute(batch(0, [
      createMat({ metallic: 0.8, roughness: 0.2 }),
      { type: 'create-material', materialId: 'mat-b', name: 'MatB', color: COLOR },
    ]))
    expect(result.ok).toBe(true)
    const [a, b] = session.document.materials!
    expect(a).toMatchObject({ metallic: 0.8, roughness: 0.2 })
    expect(b).not.toHaveProperty('metallic')
    expect(b).not.toHaveProperty('roughness')
    const rows = materials(api).items
    expect(rows[0]).toMatchObject({ metallic: 0.8, roughness: 0.2 })
    expect(rows[1]).toMatchObject({ metallic: 0, roughness: 1 })
  })

  it('patch updates and null clears back to matte defaults', () => {
    const { session, api } = setup(createProject({ id: 'p-m02-patch', name: 'M02 patch' }))
    expect(api.execute(batch(0, [createMat({ metallic: 0.8, roughness: 0.2 })])).ok).toBe(true)
    expect(api.execute(batch(1, [updateMat({ metallic: 0.1 })])).ok).toBe(true)
    expect(session.document.materials![0]).toMatchObject({ metallic: 0.1, roughness: 0.2 })
    expect(api.execute(batch(2, [updateMat({ metallic: null, roughness: null })])).ok).toBe(true)
    const record = session.document.materials![0]
    expect(record).not.toHaveProperty('metallic')
    expect(record).not.toHaveProperty('roughness')
    expect(materials(api).items[0]).toMatchObject({ metallic: 0, roughness: 1 })
  })

  it('round-trips through the native archive exactly and leaves legacy records untouched', () => {
    const { session, api } = setup(createProject({ id: 'p-m02-rt', name: 'M02 round-trip' }))
    expect(api.execute(batch(0, [
      createMat({ metallic: 0.8, roughness: 0.2 }),
      { type: 'create-material', materialId: 'mat-b', name: 'MatB', color: COLOR },
    ])).ok).toBe(true)
    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    expect(reopened.materials![0]).toMatchObject({ metallic: 0.8, roughness: 0.2 })
    expect(reopened.materials![1]).not.toHaveProperty('metallic')
    expect(reopened.materials![1]).not.toHaveProperty('roughness')
  })

  it('rejects invalid metallic/roughness values by field, atomically', () => {
    const { session, api } = setup(createProject({ id: 'p-m02-invalid', name: 'M02 invalid' }))
    expect(api.execute(batch(0, [createMat()])).ok).toBe(true)
    const before = session.document
    for (const [field, value] of [
      ['metallic', 1.5],
      ['metallic', -0.1],
      ['metallic', Number.NaN],
      ['roughness', 2],
      ['roughness', 'matte'],
    ] as const) {
      const bad = batch(1, [updateMat({ [field]: value })])
      const issues = validateEditBatch(bad)
      expect(issues.some((i) => i.code === 'invalid-material-appearance' && i.field === field), `${field}=${String(value)}`).toBe(true)
      expect(api.execute(bad).ok).toBe(false)
      expect(session.document).toBe(before)
      expect(session.revision).toBe(1)
    }
    const badCreate = batch(1, [createMat({ materialId: 'mat-c', metallic: 2 })])
    expect(validateEditBatch(badCreate).some((i) => i.field === 'metallic')).toBe(true)
    expect(api.execute(badCreate).ok).toBe(false)
    expect(session.document).toBe(before)
  })

  it('patching physical factors never touches texture pixel data', () => {
    const { session, api } = setup(createSampleDocument())
    const texture = session.document.textures[0]
    expect(texture).toBeDefined()
    const pixelsBefore = texture.pixels
    const bytesBefore = Uint8Array.from(pixelsBefore)
    expect(api.execute(batch(0, [createMat({ metallic: 0.5, roughness: 0.5 })])).ok).toBe(true)
    expect(api.execute(batch(1, [updateMat({ metallic: 0.8, roughness: 0.2 })])).ok).toBe(true)
    expect(session.document.textures[0].pixels).toBe(pixelsBefore)
    expect(session.document.textures[0].pixels).toEqual(bytesBefore)
  })
})

describe('doubleSided storage (M12)', () => {
  it('create stores explicit false/true; omitted stays absent', () => {
    const { session, api } = setup(createProject({ id: 'p-m12', name: 'M12' }))
    const result = api.execute(batch(0, [
      createMat({ materialId: 'mat-false', doubleSided: false }),
      createMat({ materialId: 'mat-true', doubleSided: true }),
      { type: 'create-material', materialId: 'mat-legacy', name: 'Legacy', color: COLOR },
    ]))
    expect(result.ok).toBe(true)
    const [a, b, legacy] = session.document.materials!
    expect(a).toHaveProperty('doubleSided', false)
    expect(b).toHaveProperty('doubleSided', true)
    expect(legacy).not.toHaveProperty('doubleSided')
    const rows = new Map(materials(api).items.map((row) => [row.id, row.doubleSided]))
    expect(rows.get('mat-false')).toBe(false)
    expect(rows.get('mat-true')).toBe(true)
    expect(rows.get('mat-legacy')).toBeNull()
  })

  it('patch toggles false to true and null resets to absent', () => {
    const { session, api } = setup(createProject({ id: 'p-m12-toggle', name: 'M12 toggle' }))
    expect(api.execute(batch(0, [createMat({ doubleSided: false })])).ok).toBe(true)
    expect(session.document.materials![0]).toHaveProperty('doubleSided', false)
    expect(api.execute(batch(1, [updateMat({ doubleSided: true })])).ok).toBe(true)
    expect(session.document.materials![0]).toHaveProperty('doubleSided', true)
    expect(materials(api).items[0].doubleSided).toBe(true)
    expect(api.execute(batch(2, [updateMat({ doubleSided: null })])).ok).toBe(true)
    expect(session.document.materials![0]).not.toHaveProperty('doubleSided')
    expect(materials(api).items[0].doubleSided).toBeNull()
    // Omitted patch preserves stored false.
    expect(api.execute(batch(3, [updateMat({ doubleSided: false })])).ok).toBe(true)
    expect(api.execute(batch(4, [updateMat({ name: 'Renamed' })])).ok).toBe(true)
    expect(session.document.materials![0]).toHaveProperty('doubleSided', false)
  })

  it('each stored value round-trips; legacy bindings remain absent; pixels untouched', () => {
    const { session, api } = setup(createSampleDocument())
    const texture = session.document.textures[0]
    const pixelsBefore = texture.pixels
    expect(api.execute(batch(0, [
      createMat({ materialId: 'mat-true', doubleSided: true }),
      createMat({ materialId: 'mat-false', doubleSided: false }),
      { type: 'create-material', materialId: 'mat-legacy', name: 'Legacy', color: COLOR },
    ])).ok).toBe(true)
    expect(session.document.textures[0].pixels).toBe(pixelsBefore)

    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    const byId = new Map(reopened.materials!.map((m) => [m.id, m]))
    expect(byId.get('mat-true')).toHaveProperty('doubleSided', true)
    expect(byId.get('mat-false')).toHaveProperty('doubleSided', false)
    expect(byId.get('mat-legacy')).not.toHaveProperty('doubleSided')
    // Older archives load: a project without the field reopens absent.
    const legacyOnly = setup(createProject({ id: 'p-m12-legacy', name: 'M12 legacy' }))
    expect(legacyOnly.api.execute(batch(0, [createMat()])).ok).toBe(true)
    const legacyReopened = decodeProjectArchive(
      encodeProjectArchive(legacyOnly.session.document),
    )
    expect(legacyReopened.materials![0]).not.toHaveProperty('doubleSided')

    // Version composition: doubleSided (v15) + presentation (v14) both survive.
    const composed = setup(createProject({
      id: 'p-m12-composed',
      name: 'M12 composed',
      presentation: { ditheredLighting: false },
    }))
    expect(composed.api.execute(batch(0, [
      createMat({ doubleSided: true }),
    ])).ok).toBe(true)
    const composedReopened = decodeProjectArchive(
      encodeProjectArchive(composed.session.document),
    )
    expect(composedReopened.materials![0]).toHaveProperty('doubleSided', true)
    expect(composedReopened.presentation?.ditheredLighting).toBe(false)
  })

  it('rejects non-boolean doubleSided by field, atomically', () => {
    const { session, api } = setup(createProject({ id: 'p-m12-invalid', name: 'M12 invalid' }))
    expect(api.execute(batch(0, [createMat()])).ok).toBe(true)
    const before = session.document
    for (const value of ['yes', 1, {}] as const) {
      const bad = batch(1, [updateMat({ doubleSided: value })])
      const issues = validateEditBatch(bad)
      expect(issues.some(
        (i) => i.code === 'invalid-material-appearance' && i.field === 'doubleSided',
      )).toBe(true)
      expect(api.execute(bad).ok).toBe(false)
      expect(session.document).toBe(before)
      expect(session.revision).toBe(1)
    }
  })
})

describe('material recipes execute and export factors (M01)', () => {
  const registry = modelingExamples as unknown as {
    examples: Array<{ name: string; commands: unknown[] }>
  }
  const recipe = (name: string) => {
    const found = registry.examples.find((example) => example.name === name)
    expect(found, name).toBeDefined()
    return found!
  }
  async function executeRecipe(name: string) {
    const { session, api } = setup(createProject({ id: `p-${name}`, name }))
    const result = api.execute(batch(0, recipe(name).commands))
    expect(result.ok, name).toBe(true)
    const json = parseGlbJson(await exportProjectGlb(session.document, { mode: 'model-only' }))
    return { session, json }
  }

  it('emissive engine recipe: linear emissiveFactor survives execute + GLB export', async () => {
    const { session, json } = await executeRecipe('emissive-engine')
    const record = session.document.materials!.find((m) => m.id === 'example-engine-glow')!
    expect(record.emissive).toEqual([1, 0.45, 0.1])
    const material = json.materials.find((m: any) => m.name === 'Example engine glow')!
    expect(material).toBeDefined()
    expect(material.emissiveFactor).toEqual([1, 0.45, 0.1])
    expect(material.extensions?.KHR_materials_unlit).toBeUndefined()
  })

  it('unlit bolts recipe: KHR_materials_unlit present, no emissiveFactor', async () => {
    const { session, json } = await executeRecipe('unlit-bolts')
    const record = session.document.materials!.find((m) => m.id === 'example-bolt-metal')!
    expect(record.unlit).toBe(true)
    expect(record).not.toHaveProperty('emissive')
    const material = json.materials.find((m: any) => m.name === 'Example bolt metal')!
    expect(material).toBeDefined()
    expect(material.extensions.KHR_materials_unlit).toEqual({})
    expect(material.emissiveFactor).toBeUndefined()
  })

  it('translucent glass recipe: BLEND alphaMode and alpha factor from the sRGB byte', async () => {
    const { session, json } = await executeRecipe('translucent-glass')
    const record = session.document.materials!.find((m) => m.id === 'example-glass')!
    expect(record.alphaMode).toBe('BLEND')
    expect(record.color).toEqual([120, 200, 255, 128])
    const material = json.materials.find((m: any) => m.name === 'Example glass')!
    expect(material).toBeDefined()
    expect(material.alphaMode).toBe('BLEND')
    expect(material.pbrMetallicRoughness.baseColorFactor[3]).toBeCloseTo(128 / 255, 3)
  })

  it('unlit plus nonblack emissive rejects at validation and execute; black is allowed', () => {
    const bad = batch(0, [
      createMat({ unlit: true, emissive: [1, 0, 0] }),
    ])
    const issues = validateEditBatch(bad)
    expect(
      issues.some((i) => i.code === 'invalid-material-appearance' && i.field === 'emissive'),
    ).toBe(true)
    const { session, api } = setup(createProject({ id: 'p-m01-conflict', name: 'M01 conflict' }))
    const before = session.document
    expect(api.execute(bad).ok).toBe(false)
    expect(session.document).toBe(before)

    expect(api.execute(batch(0, [
      createMat({ unlit: true, emissive: [0, 0, 0] }),
    ])).ok).toBe(true)
    const record = session.document.materials![0]
    expect(record.unlit).toBe(true)
    expect(record).not.toHaveProperty('emissive')
  })
})

describe('physical factors in rendering and GLB (M03)', () => {
  it('silver and matte equal colours split bindings, shade differently, and export resolved factors', async () => {
    const { session, api } = setup(createSampleDocument())
    const result = api.execute(batch(0, [
      { type: 'create-material', materialId: 'mat-silver', name: 'Silver', color: COLOR, metallic: 0.9, roughness: 0.25 },
      { type: 'create-material', materialId: 'mat-matte', name: 'Matte', color: COLOR },
      { type: 'add-part', partId: 'part-silver', name: 'SilverPart', primitive: 'box', position: { x: 0, y: 0, z: 0 } },
      { type: 'add-part', partId: 'part-matte', name: 'MattePart', primitive: 'box', position: { x: 3, y: 0, z: 0 } },
      { type: 'assign-material', selector: { partId: 'part-silver' }, materialId: 'mat-silver' },
      { type: 'assign-material', selector: { partId: 'part-matte' }, materialId: 'mat-matte' },
    ]))
    expect(result.ok).toBe(true)

    const silverPart = session.document.parts.find((p) => p.id === 'part-silver')!
    const mattePart = session.document.parts.find((p) => p.id === 'part-matte')!
    const silver = createPartObject(silverPart, { document: session.document })
    const matte = createPartObject(mattePart, { document: session.document })
    const silverMat = silver.materials[0] as THREE.ShaderMaterial
    const matteMat = matte.materials[0] as THREE.ShaderMaterial
    // Equal colours, different roughness/metallic: bindings split (keys
    // differ) and the lit shader uniforms carry the resolved factors.
    expect(silverMat.name).not.toBe(matteMat.name)
    expect(silverMat.uniforms.uMetallic.value).toBe(0.9)
    expect(silverMat.uniforms.uRoughness.value).toBe(0.25)
    expect(matteMat.uniforms.uMetallic.value).toBe(0)
    expect(matteMat.uniforms.uRoughness.value).toBe(1)
    expect(silverMat.fragmentShader).toContain('uMetallic')
    silver.dispose()
    matte.dispose()

    const json = parseGlbJson(await exportProjectGlb(session.document, { mode: 'model-only' }))
    const silverGlb = json.materials.find((m: any) => m.name === 'Silver')!
    const matteGlb = json.materials.find((m: any) => m.name === 'Matte')!
    expect(silverGlb).toBeDefined()
    expect(matteGlb).toBeDefined()
    expect(silverGlb.pbrMetallicRoughness.metallicFactor).toBeCloseTo(0.9, 6)
    expect(silverGlb.pbrMetallicRoughness.roughnessFactor).toBeCloseTo(0.25, 6)
    expect(matteGlb.pbrMetallicRoughness.metallicFactor ?? 0).toBe(0)
    expect(matteGlb.pbrMetallicRoughness.roughnessFactor ?? 1).toBe(1)
  })

  it('unlit precedence: unlit silver exports KHR_materials_unlit without metallic factors', async () => {
    const { session, api } = setup(createSampleDocument())
    expect(api.execute(batch(0, [
      { type: 'create-material', materialId: 'mat-unlit-silver', name: 'UnlitSilver', color: COLOR, metallic: 0.9, roughness: 0.25, unlit: true },
      { type: 'add-part', partId: 'part-unlit', name: 'UnlitPart', primitive: 'box', position: { x: 0, y: 0, z: 0 } },
      { type: 'assign-material', selector: { partId: 'part-unlit' }, materialId: 'mat-unlit-silver' },
    ])).ok).toBe(true)
    const json = parseGlbJson(await exportProjectGlb(session.document, { mode: 'model-only' }))
    const material = json.materials.find((m: any) => m.name === 'UnlitSilver')!
    expect(material.extensions.KHR_materials_unlit).toEqual({})
    expect(material.pbrMetallicRoughness?.metallicFactor ?? 0).toBe(0)
  })
})

describe('emission strength separate from colour (M05)', () => {
  const lampMat = (extra: Record<string, unknown> = {}) => ({
    type: 'create-material',
    materialId: 'mat-lamp',
    name: 'Lamp',
    color: COLOR,
    emissive: [0.25, 0.5, 1],
    ...extra,
  })

  it('create stores strength verbatim; omitted stays absent with implicit 1 on inspect', () => {
    const { session, api } = setup(createProject({ id: 'p-m05', name: 'M05' }))
    expect(api.execute(batch(0, [
      lampMat({ emissiveStrength: 3 }),
      { ...lampMat(), materialId: 'mat-plain', name: 'Plain' },
    ])).ok).toBe(true)
    const [lamp, plain] = session.document.materials!
    expect(lamp).toMatchObject({ emissiveStrength: 3 })
    expect(plain).not.toHaveProperty('emissiveStrength')
    const rows = materials(api).items
    expect(rows.find((r) => r.id === 'mat-lamp')!.emissiveStrength).toBe(3)
    expect(rows.find((r) => r.id === 'mat-plain')!.emissiveStrength).toBe(1)
  })

  it('lamp at strength 3 is brighter than at 1 in the lit preview material; zero suppresses', () => {
    const { session, api } = setup(createProject({ id: 'p-m05-lamp', name: 'M05 lamp' }))
    expect(api.execute(batch(0, [
      lampMat({ emissiveStrength: 3 }),
      { ...lampMat(), materialId: 'mat-lamp1', name: 'Lamp1' },
      { ...lampMat(), materialId: 'mat-lamp0', name: 'Lamp0', emissiveStrength: 0 },
      { type: 'add-part', partId: 'part-l3', primitive: 'box', position: { x: 0, y: 0, z: 0 } },
      { type: 'add-part', partId: 'part-l1', primitive: 'box', position: { x: 3, y: 0, z: 0 } },
      { type: 'add-part', partId: 'part-l0', primitive: 'box', position: { x: 6, y: 0, z: 0 } },
      { type: 'assign-material', selector: { partId: 'part-l3' }, materialId: 'mat-lamp' },
      { type: 'assign-material', selector: { partId: 'part-l1' }, materialId: 'mat-lamp1' },
      { type: 'assign-material', selector: { partId: 'part-l0' }, materialId: 'mat-lamp0' },
    ])).ok).toBe(true)
    const emissiveOf = (partId: string) => {
      const part = session.document.parts.find((p) => p.id === partId)!
      const obj = createPartObject(part, { document: session.document })
      const value = (obj.materials[0] as THREE.ShaderMaterial).uniforms.uEmissive.value as THREE.Color
      const key = obj.materials[0].name
      obj.dispose()
      return { key, rgb: [value.r, value.g, value.b] }
    }
    const l3 = emissiveOf('part-l3')
    const l1 = emissiveOf('part-l1')
    const l0 = emissiveOf('part-l0')
    expect(l3.rgb).toEqual([0.75, 1.5, 3])
    expect(l1.rgb).toEqual([0.25, 0.5, 1])
    expect(l3.rgb[2]).toBeGreaterThan(l1.rgb[2])
    expect(l0.rgb).toEqual([0, 0, 0])
    // Same colour + triple, different strength: bindings split.
    expect(new Set([l3.key, l1.key, l0.key]).size).toBe(3)
  })

  it('patch preserves others, null clears to implicit 1, identical is a no-op', () => {
    const { session, api } = setup(createProject({ id: 'p-m05-patch', name: 'M05 patch' }))
    expect(api.execute(batch(0, [lampMat({ emissiveStrength: 3 })])).ok).toBe(true)
    expect(api.execute(batch(1, [{ type: 'update-material', materialId: 'mat-lamp', emissiveStrength: 0.5 }])).ok).toBe(true)
    expect(session.document.materials![0]).toMatchObject({ emissive: [0.25, 0.5, 1], emissiveStrength: 0.5 })
    const before = session.document
    expect(api.execute(batch(2, [{ type: 'update-material', materialId: 'mat-lamp', emissiveStrength: 0.5 }])).ok).toBe(true)
    expect(session.document).toBe(before)
    expect(api.execute(batch(2, [{ type: 'update-material', materialId: 'mat-lamp', emissiveStrength: null }])).ok).toBe(true)
    expect(session.document.materials![0]).not.toHaveProperty('emissiveStrength')
    expect(materials(api).items[0].emissiveStrength).toBe(1)
  })

  it('rejects out-of-range strength and unlit combinations field-named and atomically', () => {
    const { session, api } = setup(createProject({ id: 'p-m05-bad', name: 'M05 bad' }))
    const before = session.document
    for (const value of [-1, 33, Number.NaN, 'strong']) {
      const bad = batch(0, [lampMat({ emissiveStrength: value })])
      expect(
        validateEditBatch(bad).some(
          (i) => i.code === 'invalid-material-appearance' && i.field === 'emissiveStrength',
        ),
        String(value),
      ).toBe(true)
      expect(api.execute(bad).ok).toBe(false)
      expect(session.document).toBe(before)
    }
    // Unlit + nonzero strength rejects (create and patch directions).
    expect(api.execute(batch(0, [{
      type: 'create-material', materialId: 'mat-unlit', name: 'UnlitLamp',
      color: COLOR, unlit: true, emissiveStrength: 2,
    }])).ok).toBe(false)
    expect(session.document).toBe(before)
    expect(api.execute(batch(0, [lampMat({ emissiveStrength: 2 })])).ok).toBe(true)
    expect(api.execute(batch(1, [
      { type: 'update-material', materialId: 'mat-lamp', unlit: true, emissive: null },
    ])).ok).toBe(false)
    // Zero strength on unlit is allowed (nothing emitted either way).
    expect(api.execute(batch(1, [
      { type: 'update-material', materialId: 'mat-lamp', emissive: null, emissiveStrength: 0 },
    ])).ok).toBe(true)
    expect(api.execute(batch(2, [
      { type: 'update-material', materialId: 'mat-lamp', unlit: true },
    ])).ok).toBe(true)
  })

  it('archive round-trip preserves strength exactly; legacy records stay strength-less', () => {
    const { session, api } = setup(createProject({ id: 'p-m05-rt', name: 'M05 rt' }))
    expect(api.execute(batch(0, [
      lampMat({ emissiveStrength: 3 }),
      { ...lampMat(), materialId: 'mat-plain', name: 'Plain' },
    ])).ok).toBe(true)
    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    expect(reopened.materials![0]).toMatchObject({ emissiveStrength: 3 })
    expect(reopened.materials![1]).not.toHaveProperty('emissiveStrength')
  })
})
