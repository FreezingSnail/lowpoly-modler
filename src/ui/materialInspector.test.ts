import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState, type PartViewState } from '../editor/editability'
import { createPrimitivePart } from '../editor/primitives'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { exportProjectGlb } from '../export/exportGlb'
import { createLiveEditorApi } from '../scripting/liveEditorApi'
import {
  applyMaterialDraft,
  buildMaterialPatch,
  draftErrors,
  draftFromRecord,
  resolveMaterialInspector,
} from './materialInspectorModel'
import MaterialInspector from './MaterialInspector'

/**
 * M6 (lowpoly-modler-cyp.6): compact material inspector model + panel.
 * GUI commits go through the shared pure patch op also used by the MCP
 * planner (cyp.5), so GUI and scripted results agree exactly.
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
  drawImage(): void {}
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

function fixtureDocument(): ProjectDocument {
  const lamp = createPrimitivePart({ id: 'part-lamp', name: 'Lamp', kind: 'box', baseColor: COLOR })
  const sign = createPrimitivePart({ id: 'part-sign', name: 'Sign', kind: 'box', baseColor: COLOR })
  const bound = (part: typeof lamp, materialId: string) => ({
    ...part,
    mesh: {
      vertices: part.mesh.vertices,
      faces: part.mesh.faces.map((f) => ({ ...f, materialId })),
    },
  })
  return createProject({
    id: 'p-inspector',
    name: 'Inspector fixture',
    parts: [bound(lamp, 'mat-lamp'), bound(sign, 'mat-sign')],
    materials: [
      { id: 'mat-lamp', name: 'LampGlow', color: [255, 200, 120, 255], emissive: [0.25, 0.5, 1] },
      { id: 'mat-sign', name: 'SignCut', color: COLOR, alphaMode: 'MASK', alphaCutoff: 0.25 },
    ],
    textures: [{
      id: 'texture-sign',
      ownerPartId: 'part-sign',
      width: 1,
      height: 1,
      pixels: new Uint8Array([255, 255, 255, 255]),
      kind: 'imported',
      source: { name: 's.png', uri: 's.png', mimeType: 'image/png', width: 1, height: 1, wrap: 'clamp' },
    }],
  })
}

function viewState(locked: string[] = []): PartViewState {
  return createPartViewState({ lockedPartIds: locked })
}

function faceIdsOf(document: ProjectDocument, partId: string): string[] {
  return document.parts.find((p) => p.id === partId)!.mesh.faces.map((f) => f.id)
}

describe('material inspector model (M6)', () => {
  it('missing: no selection and unassigned-only states', () => {
    const document = fixtureDocument()
    expect(resolveMaterialInspector(document, [], viewState())).toEqual({
      kind: 'missing',
      reason: 'no-selection',
    })
    const unassigned = createProject({
      id: 'p-none',
      name: 'None',
      parts: [createPrimitivePart({ id: 'part-x', name: 'X', kind: 'box', baseColor: COLOR })],
    })
    const state = resolveMaterialInspector(unassigned, faceIdsOf(unassigned, 'part-x'), viewState())
    expect(state.kind).toBe('missing')
    if (state.kind === 'missing') expect(state.reason).toBe('unassigned')
  })

  it('mixed: two bindings and assigned+unassigned', () => {
    const document = fixtureDocument()
    const both = [...faceIdsOf(document, 'part-lamp'), ...faceIdsOf(document, 'part-sign')]
    const state = resolveMaterialInspector(document, both, viewState())
    expect(state.kind).toBe('mixed')
    if (state.kind !== 'mixed') return
    expect(state.bindings.map((b) => b.materialId).sort()).toEqual(['mat-lamp', 'mat-sign'])

    const someLamp = faceIdsOf(document, 'part-lamp').slice(0, 2)
    // Add one unassigned face from a third part.
    const doc2 = fixtureDocument()
    doc2.parts.push(createPrimitivePart({ id: 'part-free', name: 'Free', kind: 'box', baseColor: COLOR }))
    const mixed2 = resolveMaterialInspector(doc2, [...someLamp, ...faceIdsOf(doc2, 'part-free').slice(0, 1)], viewState())
    expect(mixed2.kind).toBe('mixed')
  })

  it('bound solid users: counts, enablement (mapTint disabled, emissive on)', () => {
    const document = fixtureDocument()
    const state = resolveMaterialInspector(document, faceIdsOf(document, 'part-lamp'), viewState())
    expect(state.kind).toBe('bound')
    if (state.kind !== 'bound') return
    expect(state.materialId).toBe('mat-lamp')
    expect(state.faceCount).toBe(6)
    expect(state.partCount).toBe(1)
    expect(state.userPartNames).toContain('Lamp')
    expect(state.hasTexturedUsers).toBe(false)
    expect(state.enablement.mapTint).toBe(false)
    expect(state.enablement.emissive).toBe(true)
    expect(state.enablement.alphaCutoff).toBe(false)
    expect(state.enablement.all).toBe(true)
  })

  it('bound textured users: mapTint enabled; unlit disables emissive', () => {
    const doc2 = fixtureDocument()
    const sign = doc2.parts.find((p) => p.id === 'part-sign')!
    sign.mesh.faces = sign.mesh.faces.map((f) => ({
      ...f,
      textureId: 'texture-sign',
      slot: 0,
      uvs: [
        { u: 0, v: 0 },
        { u: 1, v: 0 },
        { u: 1, v: 1 },
        { u: 0, v: 1 },
      ],
    }))
    const state = resolveMaterialInspector(doc2, faceIdsOf(doc2, 'part-sign'), viewState())
    expect(state.kind).toBe('bound')
    if (state.kind !== 'bound') return
    expect(state.hasTexturedUsers).toBe(true)
    expect(state.enablement.mapTint).toBe(true)
    expect(state.enablement.alphaCutoff).toBe(true)

    const unlitDoc = fixtureDocument()
    unlitDoc.materials = unlitDoc.materials!.map((m) =>
      m.id === 'mat-lamp' ? { ...m, unlit: true, emissive: undefined } : m,
    )
    const unlitState = resolveMaterialInspector(unlitDoc, faceIdsOf(unlitDoc, 'part-lamp'), viewState())
    expect(unlitState.kind).toBe('bound')
    if (unlitState.kind !== 'bound') return
    expect(unlitState.enablement.emissive).toBe(false)
  })

  it('locked user disables all with reason', () => {
    const document = fixtureDocument()
    const state = resolveMaterialInspector(document, faceIdsOf(document, 'part-lamp'), viewState(['part-lamp']))
    expect(state.kind).toBe('bound')
    if (state.kind !== 'bound') return
    expect(state.enablement.all).toBe(false)
    expect(state.enablement.reasons.join(' ')).toContain('locked')
  })

  it('draft round-trip: record → draft → patch (changes only, null resets)', () => {
    const record = {
      id: 'mat-lamp',
      name: 'LampGlow',
      color: [255, 200, 120, 255] as [number, number, number, number],
      emissive: [0.25, 0.5, 1] as [number, number, number],
      alphaMode: 'MASK' as const,
      alphaCutoff: 0.25,
    }
    const draft = draftFromRecord(record)
    expect(buildMaterialPatch(record, draft)).toEqual({})
    const changed = { ...draft, emissive: ['0.9', '0.8', '0.7'] as [string, string, string], alphaMode: '' as const }
    expect(buildMaterialPatch(record, changed)).toEqual({
      emissive: [0.9, 0.8, 0.7],
      alphaMode: null,
      alphaCutoff: null,
    })
    const edited = { ...draft, name: 'Renamed', unlit: true, emissive: ['', '', ''] as [string, string, string] }
    expect(buildMaterialPatch(record, edited)).toEqual({
      name: 'Renamed',
      unlit: true,
      emissive: null,
    })
  })

  it('draft errors: corrupt triplet, blank name, negative cutoff → Apply disabled inputs', () => {
    const record = {
      id: 'mat-lamp',
      name: 'LampGlow',
      color: COLOR,
      emissive: [0.25, 0.5, 1] as [number, number, number],
    }
    const base = draftFromRecord(record)
    expect(draftErrors({ ...base, emissive: ['1.5', '0', '0'] }).length).toBeGreaterThan(0)
    expect(draftErrors({ ...base, name: '  ' }).length).toBeGreaterThan(0)
    expect(draftErrors({ ...base, alphaMode: 'MASK', alphaCutoff: '-1' }).length).toBeGreaterThan(0)
    expect(draftErrors(base)).toEqual([])
  })
})

describe('GUI/MCP equivalence (M6)', () => {
  const patches: Array<[string, Record<string, unknown>]> = [
    ['name+color', { name: 'NewName', color: [1, 2, 3, 255] }],
    ['unlit on', { unlit: true, emissive: null }],
    ['emissive patch', { emissive: [0.9, 0.8, 0.7] }],
    ['mapTint patch', { mapTint: [0.5, 0.25, 0.125] }],
    ['MASK+cutoff', { alphaMode: 'MASK', alphaCutoff: 0.75 }],
    ['resets', { emissive: null, alphaMode: null, alphaCutoff: null }],
  ]

  for (const [label, patch] of patches) {
    it(`shared op == MCP update-material (${label})`, () => {
      const guiDoc = fixtureDocument()
      const gui = applyMaterialDraft(guiDoc, 'mat-sign', {
        ...draftFromRecord(guiDoc.materials!.find((m) => m.id === 'mat-sign')!),
        name: (patch.name as string) ?? draftFromRecord(guiDoc.materials!.find((m) => m.id === 'mat-sign')!).name,
        ...(patch.color !== undefined ? { colorHex: '#010203' } : {}),
        ...(patch.unlit !== undefined ? { unlit: patch.unlit as boolean } : {}),
        ...(patch.emissive !== undefined
          ? { emissive: patch.emissive === null ? ['', '', ''] as [string, string, string] : (patch.emissive as number[]).map(String) as [string, string, string] }
          : {}),
        ...(patch.mapTint !== undefined
          ? { mapTint: (patch.mapTint as number[]).map(String) as [string, string, string] }
          : {}),
        ...(patch.alphaMode !== undefined
          ? { alphaMode: (patch.alphaMode === null ? '' : patch.alphaMode) as never }
          : {}),
        ...(patch.alphaCutoff !== undefined
          ? { alphaCutoff: patch.alphaCutoff === null ? '' : String(patch.alphaCutoff) }
          : {}),
      }, new Set())
      expect(gui.ok).toBe(true)
      if (!gui.ok) return

      const session = new EditorSession(fixtureDocument())
      const api = createLiveEditorApi({ session })
      const mcp = api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [{ type: 'update-material', materialId: 'mat-sign', ...patch }],
      })
      expect(mcp.ok).toBe(true)
      expect(gui.document).toEqual(session.document)
    })
  }

  it('undo/redo through session with shared op', () => {
    const document = fixtureDocument()
    const session = new EditorSession(document)
    const applied = applyMaterialDraft(
      session.document,
      'mat-lamp',
      { ...draftFromRecord(document.materials![0]), emissive: ['0.9', '0.8', '0.7'] },
      new Set(),
    )
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    session.apply(() => applied.document)
    expect(session.document.materials![0].emissive).toEqual([0.9, 0.8, 0.7])
    expect(session.undo()).toBe(true)
    expect(session.document.materials![0].emissive).toEqual([0.25, 0.5, 1])
    expect(session.redo()).toBe(true)
    expect(session.document.materials![0].emissive).toEqual([0.9, 0.8, 0.7])
  })

  it('locked user: shared op rejects (planner parity)', () => {
    const document = fixtureDocument()
    const result = applyMaterialDraft(
      document,
      'mat-lamp',
      { ...draftFromRecord(document.materials![0]), name: 'Nope' },
      new Set(['part-lamp']),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('part-locked')
  })

  it('textures untouched by material edits (deep-equal)', () => {
    const document = fixtureDocument()
    const before = document.textures.map((t) => [...t.pixels])
    const applied = applyMaterialDraft(
      document,
      'mat-sign',
      { ...draftFromRecord(document.materials!.find((m) => m.id === 'mat-sign')!), alphaCutoff: '0.75' },
      new Set(),
    )
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    expect(applied.document.textures.map((t) => [...t.pixels])).toEqual(before)
  })
})

describe('MaterialInspector SSR (M6)', () => {
  it('bound panel renders controls with values', () => {
    const document = fixtureDocument()
    const markup = renderToStaticMarkup(
      createElement(MaterialInspector, {
        document,
        faceIds: faceIdsOf(document, 'part-lamp'),
        viewState: viewState(),
        onCommit: vi.fn(() => true),
      }),
    )
    expect(markup).toContain('data-material-inspector=""')
    expect(markup).toContain('LampGlow')
    expect(markup).toContain('data-material-apply=""')
    expect(markup).not.toMatch(/data-material-apply[^>]*disabled/)
  })

  it('mixed renders disabled with reason; locked renders disabled apply', () => {
    const document = fixtureDocument()
    const mixed = renderToStaticMarkup(
      createElement(MaterialInspector, {
        document,
        faceIds: [...faceIdsOf(document, 'part-lamp'), ...faceIdsOf(document, 'part-sign')],
        viewState: viewState(),
        onCommit: vi.fn(() => true),
      }),
    )
    expect(mixed).toContain('mixed')
    expect(mixed).toMatch(/disabled/)

    const locked = renderToStaticMarkup(
      createElement(MaterialInspector, {
        document,
        faceIds: faceIdsOf(document, 'part-lamp'),
        viewState: viewState(['part-lamp']),
        onCommit: vi.fn(() => true),
      }),
    )
    expect(locked).toMatch(/data-material-apply[^>]*disabled/)
    expect(locked).toContain('locked')
  })
})

describe('demo: lamp + sign via inspector model, reopen, export (M6)', () => {
  it('emissive up on lamp, cutoff down on sign — GLB flags match, others unchanged', async () => {
    const document = fixtureDocument()
    const lampApplied = applyMaterialDraft(
      document,
      'mat-lamp',
      { ...draftFromRecord(document.materials![0]), emissive: ['0.9', '0.8', '0.7'] },
      new Set(),
    )
    expect(lampApplied.ok).toBe(true)
    if (!lampApplied.ok) return
    const signApplied = applyMaterialDraft(
      lampApplied.document,
      'mat-sign',
      {
        ...draftFromRecord(lampApplied.document.materials!.find((m) => m.id === 'mat-sign')!),
        alphaCutoff: '0.75',
      },
      new Set(),
    )
    expect(signApplied.ok).toBe(true)
    if (!signApplied.ok) return

    const reopened = decodeProjectArchive(encodeProjectArchive(signApplied.document))
    const json = (await exportProjectGlb(reopened, { mode: 'model-only' })) as ArrayBuffer
    const view = new DataView(json)
    const jsonLen = view.getUint32(12, true)
    const gltf = JSON.parse(new TextDecoder().decode(new Uint8Array(json, 20, jsonLen)).replace(/\0+$/u, ''))
    const lamp = gltf.materials.find((m: any) => m.name === 'LampGlow')!
    const sign = gltf.materials.find((m: any) => m.name === 'SignCut')!
    expect(lamp.emissiveFactor).toEqual([0.9, 0.8, 0.7])
    expect(lamp.alphaMode).toBeUndefined()
    expect(sign.alphaMode).toBe('MASK')
    expect(sign.alphaCutoff).toBeCloseTo(0.75, 6)
    expect(sign.emissiveFactor).toBeUndefined()
  })
})

describe('material inspector physical controls (M07)', () => {
  it('draft defaults show effective values; unchanged draft builds an empty patch', () => {
    const document = fixtureDocument()
    const record = document.materials![0]
    const draft = draftFromRecord(record)
    expect(draft.metallic).toBe('0')
    expect(draft.roughness).toBe('1')
    expect(draft.emissiveStrength).toBe('1')
    expect(draft.doubleSided).toBe('')
    expect(draft.opacity).toBe('255')
    expect(buildMaterialPatch(record, draft)).toEqual({})
  })

  it('builds changes-only patches for factors, strength, sidedness and opacity', () => {
    const record = fixtureDocument().materials![0]
    const draft = {
      ...draftFromRecord(record),
      metallic: '0.9',
      roughness: '0.25',
      emissiveStrength: '3',
      doubleSided: 'true' as const,
      opacity: '128',
    }
    const patch = buildMaterialPatch(record, draft)
    expect(patch.metallic).toBe(0.9)
    expect(patch.roughness).toBe(0.25)
    expect(patch.emissiveStrength).toBe(3)
    expect(patch.doubleSided).toBe(true)
    expect(patch.color).toEqual([...record.color.slice(0, 3), 128])

    const cleared = buildMaterialPatch(
      { ...record, metallic: 0.5, roughness: 0.5, emissiveStrength: 2, doubleSided: true },
      {
        ...draftFromRecord({ ...record, metallic: 0.5, roughness: 0.5, emissiveStrength: 2, doubleSided: true }),
        metallic: '',
        roughness: '',
        emissiveStrength: '',
        doubleSided: '',
      },
    )
    expect(cleared.metallic).toBeNull()
    expect(cleared.roughness).toBeNull()
    expect(cleared.emissiveStrength).toBeNull()
    expect(cleared.doubleSided).toBeNull()
  })

  it('draft errors surface range and unlit conflict feedback', () => {
    const record = fixtureDocument().materials![0]
    const base = draftFromRecord(record)
    expect(draftErrors({ ...base, metallic: '1.5' }).join(' ')).toContain('metallic')
    expect(draftErrors({ ...base, emissiveStrength: '33' }).join(' ')).toContain('emissiveStrength')
    expect(draftErrors({ ...base, opacity: '300' }).join(' ')).toContain('opacity')
    expect(draftErrors({ ...base, unlit: true }).join(' ')).toContain('unlit')
    expect(
      draftErrors({ ...base, unlit: true, emissive: ['', '', ''], emissiveStrength: '2' }).join(' '),
    ).toContain('unlit')
    expect(
      draftErrors({ ...base, unlit: true, emissive: ['', '', ''], emissiveStrength: '0' }),
    ).toEqual([])
  })

  it('demo: two-sided matte panel + bright lamp via drafts, one-property undo, reopen matches', () => {
    const document = fixtureDocument()
    const session = new EditorSession(document)
    const lampRecord = document.materials!.find((m) => m.id === 'mat-lamp')!
    const signRecord = document.materials!.find((m) => m.id === 'mat-sign')!

    const panelApplied = applyMaterialDraft(
      document,
      'mat-sign',
      { ...draftFromRecord(signRecord), doubleSided: 'true', metallic: '0', roughness: '1' },
      new Set(),
    )
    expect(panelApplied.ok).toBe(true)
    if (!panelApplied.ok) return
    session.apply(() => panelApplied.document)

    const lampApplied = applyMaterialDraft(
      session.document,
      'mat-lamp',
      { ...draftFromRecord(lampRecord), emissiveStrength: '3' },
      new Set(),
    )
    expect(lampApplied.ok).toBe(true)
    if (!lampApplied.ok) return
    session.apply(() => lampApplied.document)
    expect(
      session.document.materials!.find((m) => m.id === 'mat-lamp')!.emissiveStrength,
    ).toBe(3)
    expect(
      session.document.materials!.find((m) => m.id === 'mat-sign')!.doubleSided,
    ).toBe(true)

    // One-property undo removes only the last change.
    expect(session.undo()).toBe(true)
    expect(
      session.document.materials!.find((m) => m.id === 'mat-lamp'),
    ).not.toHaveProperty('emissiveStrength')
    expect(
      session.document.materials!.find((m) => m.id === 'mat-sign')!.doubleSided,
    ).toBe(true)

    // Controls match after reopening (archive round-trip).
    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    const reopenedSign = reopened.materials!.find((m) => m.id === 'mat-sign')!
    const reopenedDraft = draftFromRecord(reopenedSign)
    expect(reopenedDraft.doubleSided).toBe('true')
    expect(reopenedDraft.metallic).toBe('0')
    expect(reopenedDraft.roughness).toBe('1')
  })

  it('panel markup carries the new controls', () => {
    const document = fixtureDocument()
    const html = renderToStaticMarkup(
      createElement(MaterialInspector, {
        document,
        faceIds: faceIdsOf(document, 'part-lamp'),
        viewState: viewState(),
        onCommit: () => true,
      }),
    )
    for (const marker of [
      'data-material-metallic',
      'data-material-roughness',
      'data-material-emissive-strength',
      'data-material-double-sided',
      'data-material-opacity',
    ]) {
      expect(html).toContain(marker)
    }
  })
})
