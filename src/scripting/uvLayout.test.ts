import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  sheetLayoutDigest,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import {
  MAX_UV_OVERLAP_PAIR_CHECKS,
  analyzeUvLayout,
} from '../paint/uvLayoutAnalysis'
import { validateInspectionQuery } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'
import SheetUvPanel from '../ui/SheetUvPanel'

const TEX_W = 1024
const TEX_H = 512

function sheetTexture(id = 'sheet-main', layout?: TextureRecord['layout']): TextureRecord {
  return {
    id,
    ownerPartId: 'part-panel',
    width: TEX_W,
    height: TEX_H,
    pixels: new Uint8Array(TEX_W * TEX_H * 4).fill(200),
    kind: 'imported',
    source: {
      name: 'Main Sheet',
      uri: null,
      mimeType: 'image/png',
      width: TEX_W,
      height: TEX_H,
      wrap: 'clamp',
    },
    ...(layout !== undefined ? { layout } : {}),
  }
}

type Pt = { x: number; y: number; z: number }

function quadPart(
  id: string,
  quads: Array<{ faceId: string; corners: Pt[]; uvs: Array<{ u: number; v: number }> }>,
  parentGroupId: string | null = null,
  transform = createIdentityTransform(),
) {
  const vertices: Array<{ id: string; position: Pt }> = []
  const seen = new Map<string, string>()
  const faces = quads.map((quad) => {
    const vertexIds = quad.corners.map((corner) => {
      const key = `${corner.x},${corner.y},${corner.z}`
      const existing = seen.get(key)
      if (existing !== undefined) return existing
      const vertexId = `${id}-v${vertices.length}`
      seen.set(key, vertexId)
      vertices.push({ id: vertexId, position: corner })
      return vertexId
    })
    return {
      id: quad.faceId,
      vertexIds,
      baseColor: [120, 130, 140, 255] as const,
      textureId: 'sheet-main',
      slot: 0,
      uvs: quad.uvs,
    }
  })
  return createPart({
    id,
    name: id,
    parentGroupId,
    transform,
    mesh: { vertices, faces: faces as never },
  })
}

const rectUvs = (x0: number, y0: number, x1: number, y1: number) => [
  { u: x0, v: y0 },
  { u: x1, v: y0 },
  { u: x1, v: y1 },
  { u: x0, v: y1 },
]

function setup(document: ProjectDocument) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({ session })
  return { session, api }
}

describe('analyzeUvLayout', () => {
  it('shared-edge neighbours are not overlaps; deliberate overlap area is exact', () => {
    const panel = quadPart('part-panel', [
      {
        faceId: 'face-a',
        corners: [
          { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 0 }, { x: 0, y: 1, z: 0 },
        ],
        uvs: rectUvs(0.1, 0.1, 0.5, 0.5),
      },
      {
        faceId: 'face-b',
        corners: [
          { x: 1, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }, { x: 2, y: 1, z: 0 }, { x: 1, y: 1, z: 0 },
        ],
        // Shares the u=0.5 edge with face-a only.
        uvs: rectUvs(0.5, 0.1, 0.9, 0.5),
      },
      {
        faceId: 'face-c',
        corners: [
          { x: 3, y: 0, z: 0 }, { x: 4, y: 0, z: 0 }, { x: 4, y: 1, z: 0 }, { x: 3, y: 1, z: 0 },
        ],
        // Overlaps face-a by u[0.3,0.5] x v[0.1,0.5] = 0.2*0.4 UV².
        uvs: rectUvs(0.3, 0.1, 0.7, 0.5),
      },
    ])
    const doc = createProject({ parts: [panel], textures: [sheetTexture()] })
    const analysis = analyzeUvLayout(doc, 'sheet-main')
    expect(analysis).not.toBeNull()
    if (analysis === null) return
    expect(analysis.totals.faceCount).toBe(3)
    expect(analysis.totals.pairsChecked).toBe(3)
    expect(analysis.totals.truncated).toBe(false)
    // face-c overlaps both face-a (u .3–.5) and face-b (u .5–.7).
    expect(analysis.totals.overlapPairCount).toBe(2)
    expect(analysis.overlaps).toHaveLength(2)
    const pair = analysis.overlaps[0]
    expect([pair.faceA.faceId, pair.faceB.faceId]).toEqual(['face-a', 'face-c'])
    // areaPx = 0.2*0.4 * 1024*512 (UV units → texels²)
    expect(pair.areaPx).toBeCloseTo(0.08 * TEX_W * TEX_H, 6)
    // Rows in document order with flags.
    expect(analysis.faces.map((f) => f.faceId)).toEqual(['face-a', 'face-b', 'face-c'])
  })

  it('mirrored faces with identical UV rects are an overlap pair', () => {
    const uvs = rectUvs(0.2, 0.2, 0.6, 0.6)
    const panel = quadPart('part-panel', [
      {
        faceId: 'face-fwd',
        corners: [
          { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 0 }, { x: 0, y: 1, z: 0 },
        ],
        uvs,
      },
      {
        faceId: 'face-rev',
        corners: [
          { x: 2, y: 0, z: 0 }, { x: 2, y: 1, z: 0 }, { x: 3, y: 1, z: 0 }, { x: 3, y: 0, z: 0 },
        ],
        uvs: [...uvs].reverse(),
      },
    ])
    const doc = createProject({ parts: [panel], textures: [sheetTexture()] })
    const analysis = analyzeUvLayout(doc, 'sheet-main')!
    expect(analysis.totals.overlapPairCount).toBe(1)
    expect(analysis.overlaps[0].areaPx).toBeCloseTo(0.16 * TEX_W * TEX_H, 6)
  })

  it('texel density: nonuniform ancestor scale halves density exactly', () => {
    const scaledGroupTransform = {
      ...createIdentityTransform(),
      scale: { x: 2, y: 1, z: 1 },
    }
    const group = createGroup({
      id: 'group-scale',
      name: 'Scaled',
      transform: scaledGroupTransform,
    })
    const corners: Pt[] = [
      { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 0 }, { x: 0, y: 1, z: 0 },
    ]
    const plain = quadPart('part-panel', [
      { faceId: 'face-a', corners, uvs: rectUvs(0, 0, 0.5, 0.5) },
    ])
    const nested = quadPart(
      'part-nested',
      [{ faceId: 'face-n', corners, uvs: rectUvs(0, 0, 0.5, 0.5) }],
      'group-scale',
    )
    const doc = createProject({
      groups: [group],
      parts: [plain, nested],
      textures: [sheetTexture()],
    })
    const analysis = analyzeUvLayout(doc, 'sheet-main')!
    const plainRow = analysis.faces.find((f) => f.faceId === 'face-a')!
    const nestedRow = analysis.faces.find((f) => f.faceId === 'face-n')!
    // UV area 0.25 * 1024*512 px²; world area plain 1, nested 2 (x2 parent).
    expect(plainRow.texelsPerWorldUnit).toBeCloseTo(
      Math.sqrt(0.25 * TEX_W * TEX_H),
      9,
    )
    expect(nestedRow.texelsPerWorldUnit).toBeCloseTo(
      plainRow.texelsPerWorldUnit! / Math.SQRT2,
      9,
    )
    expect(plainRow.degenerate).toBe(false)
    expect(plainRow.outOfRange).toBe(false)
  })

  it('zero-area variants: UV-degenerate and world-degenerate faces flagged, density null only for world-zero', () => {
    const panel = quadPart('part-panel', [
      {
        faceId: 'face-uv-line',
        corners: [
          { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 0 }, { x: 0, y: 1, z: 0 },
        ],
        uvs: [
          { u: 0.1, v: 0.5 }, { u: 0.4, v: 0.5 }, { u: 0.4, v: 0.5 }, { u: 0.1, v: 0.5 },
        ],
      },
      {
        faceId: 'face-world-line',
        corners: [
          { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }, { x: 3, y: 0, z: 0 },
        ],
        uvs: rectUvs(0.1, 0.1, 0.4, 0.4),
      },
    ])
    const doc = createProject({ parts: [panel], textures: [sheetTexture()] })
    const analysis = analyzeUvLayout(doc, 'sheet-main')!
    const uvLine = analysis.faces.find((f) => f.faceId === 'face-uv-line')!
    const worldLine = analysis.faces.find((f) => f.faceId === 'face-world-line')!
    expect(uvLine.degenerate).toBe(true)
    expect(uvLine.texelsPerWorldUnit).toBe(0)
    expect(worldLine.degenerate).toBe(true)
    expect(worldLine.texelsPerWorldUnit).toBeNull()
    expect(analysis.totals.degenerateCount).toBe(2)
    // Degenerate UV loops excluded from pair candidates.
    expect(analysis.totals.pairsChecked).toBe(0)
    expect(analysis.totals.overlapPairCount).toBe(0)
  })

  it('out-of-range corners flag the row (clamp-imported case stays readable)', () => {
    const panel = quadPart('part-panel', [
      {
        faceId: 'face-oob',
        corners: [
          { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 0 }, { x: 0, y: 1, z: 0 },
        ],
        uvs: rectUvs(-0.1, 0.1, 1.2, 0.5),
      },
    ])
    const doc = createProject({ parts: [panel], textures: [sheetTexture()] })
    const { session, api } = setup(doc)
    const digestBefore = sheetLayoutDigest(doc, 'sheet-main')
    const analysis = analyzeUvLayout(doc, 'sheet-main')!
    expect(analysis.faces[0].outOfRange).toBe(true)
    expect(analysis.totals.outOfRangeCount).toBe(1)
    // Analysis is read-only (digest over dims/faces/UVs unchanged).
    expect(sheetLayoutDigest(doc, 'sheet-main')).toBe(digestBefore)
    // Query path also read-only (revision unchanged).
    const result = api.inspectDetails({ kind: 'uv-layout', textureId: 'sheet-main' })
    expect(result.kind).toBe('uv-layout')
    expect(session.revision).toBe(0)
    expect(sheetLayoutDigest(session.document, 'sheet-main')).toBe(digestBefore)
  })

  it('exhausted pair budget truncates deterministically in document order', () => {
    const quads = Array.from({ length: 650 }, (_, i) => ({
      faceId: `face-${i}`,
      corners: [
        { x: i * 2, y: 0, z: 0 },
        { x: i * 2 + 1, y: 0, z: 0 },
        { x: i * 2 + 1, y: 1, z: 0 },
        { x: i * 2, y: 1, z: 0 },
      ] as Pt[],
      // Tiny disjoint UV islands in a grid; no overlaps.
      uvs: (() => {
        const col = i % 32
        const row = Math.floor(i / 32)
        const u0 = 0.01 + col * 0.03
        const v0 = 0.01 + row * 0.04
        return rectUvs(u0, v0, u0 + 0.02, v0 + 0.03)
      })(),
    }))
    const panel = quadPart('part-panel', quads)
    const doc = createProject({ parts: [panel], textures: [sheetTexture()] })
    const analysis = analyzeUvLayout(doc, 'sheet-main')!
    expect(analysis.totals.faceCount).toBe(650)
    expect(analysis.totals.truncated).toBe(true)
    expect(analysis.totals.pairsChecked).toBe(MAX_UV_OVERLAP_PAIR_CHECKS)
    expect(analysis.totals.overlapPairCount).toBe(0)
    expect(analysis.overlaps).toEqual([])
    // Deterministic: second run identical totals.
    const again = analyzeUvLayout(doc, 'sheet-main')!
    expect(again.totals).toEqual(analysis.totals)
  })

  it('proxy guard: unrelated parts\' faces are never read', () => {
    const panel = quadPart('part-panel', [
      {
        faceId: 'face-a',
        corners: [
          { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 0 }, { x: 0, y: 1, z: 0 },
        ],
        uvs: rectUvs(0.1, 0.1, 0.4, 0.4),
      },
    ])
    const other = quadPart('part-other', [
      {
        faceId: 'face-other',
        corners: [
          { x: 5, y: 5, z: 0 }, { x: 6, y: 5, z: 0 }, { x: 6, y: 6, z: 0 }, { x: 5, y: 6, z: 0 },
        ],
        uvs: rectUvs(0.1, 0.1, 0.4, 0.4),
      },
    ])
    // Poison the unrelated part's face UVs with a throwing getter; make
    // the face solid (not referencing the sheet) so analysis must skip it.
    const poisonedOther = {
      ...other,
      mesh: {
        ...other.mesh,
        faces: other.mesh.faces.map((face) => {
          const copy: Record<string, unknown> = {
            ...face,
            textureId: null,
            slot: null,
          }
          Object.defineProperty(copy, 'uvs', {
            enumerable: true,
            get() {
              throw new Error('unrelated face uvs read')
            },
          })
          return copy
        }),
      },
    }
    const doc = createProject({
      parts: [panel, poisonedOther as never],
      textures: [sheetTexture()],
    })
    expect(() => analyzeUvLayout(doc, 'sheet-main')).not.toThrow()
    const analysis = analyzeUvLayout(doc, 'sheet-main')!
    expect(analysis.faces.map((f) => f.faceId)).toEqual(['face-a'])
  })

  it('unknown texture analyzes to null; empty texture has zero totals with digest', () => {
    const doc = createProject({ parts: [quadPart('part-panel', [])], textures: [sheetTexture()] })
    expect(analyzeUvLayout(doc, 'sheet-nope')).toBeNull()
    const analysis = analyzeUvLayout(doc, 'sheet-main')!
    expect(analysis.totals).toEqual({
      faceCount: 0,
      outOfRangeCount: 0,
      degenerateCount: 0,
      overlapPairCount: 0,
      pairsChecked: 0,
      truncated: false,
    })
    expect(analysis.digest).toBe(sheetLayoutDigest(doc, 'sheet-main'))
    expect(analysis.layout).toBeNull()
  })
})

describe('uv-layout inspection query', () => {
  it('pages face rows with revision-pinned cursor; stale and OOB offsets reject', () => {
    const quads = Array.from({ length: 70 }, (_, i) => ({
      faceId: `face-${i}`,
      corners: [
        { x: i, y: 0, z: 0 }, { x: i + 0.5, y: 0, z: 0 }, { x: i + 0.5, y: 1, z: 0 }, { x: i, y: 1, z: 0 },
      ] as Pt[],
      uvs: rectUvs(0.01 + (i % 10) * 0.09, 0.01 + Math.floor(i / 10) * 0.12, 0.05 + (i % 10) * 0.09, 0.09 + Math.floor(i / 10) * 0.12),
    }))
    const doc = createProject({
      parts: [quadPart('part-panel', quads)],
      textures: [sheetTexture()],
    })
    const { session, api } = setup(doc)

    const page1 = api.inspectDetails({ kind: 'uv-layout', textureId: 'sheet-main' })
    expect(page1.kind).toBe('uv-layout')
    if (page1.kind !== 'uv-layout') return
    expect(page1.faces).toHaveLength(64)
    expect(page1.totals.faceCount).toBe(70)
    expect(page1.nextCursor).toEqual({ revision: 0, offset: 64 })

    const page2 = api.inspectDetails({
      kind: 'uv-layout',
      textureId: 'sheet-main',
      cursor: page1.nextCursor!,
    })
    if (page2.kind !== 'uv-layout') throw new Error('expected uv-layout')
    expect(page2.faces).toHaveLength(6)
    expect(page2.nextCursor).toBeNull()
    expect(page2.faces[0].faceId).toBe('face-64')

    // Stale cursor (revision moved) and out-of-range offset reject.
    session.apply((current) => current)
    expect(() =>
      api.inspectDetails({
        kind: 'uv-layout',
        textureId: 'sheet-main',
        cursor: { revision: 99, offset: 0 },
      }),
    ).toThrow()
    expect(() =>
      api.inspectDetails({
        kind: 'uv-layout',
        textureId: 'sheet-main',
        cursor: { revision: 0, offset: 70 },
      }),
    ).toThrow()
    expect(() =>
      api.inspectDetails({ kind: 'uv-layout', textureId: 'sheet-nope' }),
    ).toThrow()
  })

  it('result contains no pixel data', () => {
    const doc = createProject({
      parts: [
        quadPart('part-panel', [
          {
            faceId: 'face-a',
            corners: [
              { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 0 }, { x: 0, y: 1, z: 0 },
            ],
            uvs: rectUvs(0.1, 0.1, 0.4, 0.4),
          },
        ]),
      ],
      textures: [sheetTexture()],
    })
    const { api } = setup(doc)
    const result = api.inspectDetails({ kind: 'uv-layout', textureId: 'sheet-main' })
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('pixels')
    expect(serialized.length).toBeLessThan(4000)
  })

  it('validator accepts the query and rejects extra fields', () => {
    expect(
      validateInspectionQuery({ kind: 'uv-layout', textureId: 'sheet-main' }),
    ).toEqual([])
    const issues = validateInspectionQuery({
      kind: 'uv-layout',
      textureId: 'sheet-main',
      extra: true,
    })
    expect(issues.length).toBeGreaterThan(0)
    expect(issues[0].code).toBe('invalid-arguments')
  })
})

describe('demo: shared paint highlights agree between query and GUI model', () => {
  it('two panels with identical UV rects highlight the same ids', () => {
    const panel = quadPart('part-panel', [
      {
        faceId: 'face-a',
        corners: [
          { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 0 }, { x: 0, y: 1, z: 0 },
        ],
        uvs: rectUvs(0.2, 0.2, 0.6, 0.6),
      },
      {
        faceId: 'face-b',
        corners: [
          { x: 2, y: 0, z: 0 }, { x: 3, y: 0, z: 0 }, { x: 3, y: 1, z: 0 }, { x: 2, y: 1, z: 0 },
        ],
        uvs: rectUvs(0.2, 0.2, 0.6, 0.6),
      },
    ])
    const doc = createProject({ parts: [panel], textures: [sheetTexture()] })
    const { api } = setup(doc)

    const viaQuery = api.inspectDetails({ kind: 'uv-layout', textureId: 'sheet-main' })
    if (viaQuery.kind !== 'uv-layout') throw new Error('expected uv-layout')
    const queryIds = viaQuery.overlaps
      .flatMap((pair) => [pair.faceA.faceId, pair.faceB.faceId])
      .sort()

    const analysis = analyzeUvLayout(doc, 'sheet-main')!
    const guiIds = [
      ...new Set(
        analysis.overlaps.flatMap((pair) => [pair.faceA.faceId, pair.faceB.faceId]),
      ),
    ].sort()
    expect(queryIds).toEqual(['face-a', 'face-b'])
    expect(guiIds).toEqual(queryIds)
    expect(analysis.totals.overlapPairCount).toBe(1)
  })

  it('panel SSR shows warning counts and lock controls', () => {
    const layout = {
      regions: [{ name: 'front', x: 0, y: 0, width: 100, height: 80 }],
      locked: false,
    }
    const panel = quadPart('part-panel', [
      {
        faceId: 'face-a',
        corners: [
          { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 0 }, { x: 0, y: 1, z: 0 },
        ],
        uvs: rectUvs(-0.1, 0.1, 0.4, 0.4),
      },
    ])
    const doc = createProject({
      parts: [panel],
      textures: [sheetTexture('sheet-main', layout)],
    })
    const markup = renderToStaticMarkup(
      createElement(SheetUvPanel, {
        document: doc,
        partId: 'part-panel',
        partIds: ['part-panel'],
        faceIds: ['part-panel-face-a'],
        viewState: createPartViewState({ lockedPartIds: [], hiddenPartIds: [] }),
        onCommit: vi.fn(() => true),
        onWarningsChange: vi.fn(),
      }),
    )
    expect(markup).toContain('data-sheet-warnings=""')
    expect(markup).toContain('data-sheet-lock-toggle=""')
    expect(markup).toContain('face-a')
  })
})
