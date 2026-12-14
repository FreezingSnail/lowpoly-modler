import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'

import {
  createGroup,
  createProject,
  resolveFaceAppearanceColor,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
  type Transform,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState, type PartViewState } from '../editor/editability'
import { createPrimitivePart } from '../editor/primitives'
import { allocateUv } from '../paint/allocateUv'
import { captureSharedRig } from '../editor/sharedRig'
import {
  InspectionError,
  MAX_PRIMITIVE_SEGMENTS_PREVIEW_PARTS,
  validateEditBatch,
  validateInspectionQuery,
  type GeometryInspectionResult,
  type PrimitiveSegmentsPreviewResult,
} from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'

// Minimal canvas/ImageData/FileReader stubs (mirrors sceneExport.test.ts)
// so GLB export runs under node.
class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data)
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
    if (this.image === null) throw new Error('no image data')
    return encodePng({
      width: this.image.width,
      height: this.image.height,
      data: this.image.data,
      channels: 4,
      depth: 8,
    })
  }
}

class TestCanvas {
  width = 1
  height = 1
  private readonly context = new TestCanvasContext()
  getContext(): TestCanvasContext {
    return this.context
  }
  toBlob(callback: (blob: Blob | null) => void, mimeType = 'image/png'): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    callback(new Blob([copy], { type: mimeType }))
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
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
      return new TestCanvas()
    },
  })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close: () => {} }))
})

afterAll(() => {
  vi.unstubAllGlobals()
})

const IDENTITY_ROTATION = { x: 0, y: 0, z: 0, w: 1 }
const INK: Rgba = [210, 40, 30, 255]

function transformAt(
  position: Transform['position'] = { x: 0, y: 0, z: 0 },
  scale: Transform['scale'] = { x: 1, y: 1, z: 1 },
  pivot: Transform['pivot'] = { x: 0, y: 0, z: 0 },
): Transform {
  return { position, rotation: IDENTITY_ROTATION, scale, pivot }
}

function cyl(
  id: string,
  segments: 8 | 16 | 32,
  over: Partial<Parameters<typeof createPrimitivePart>[0]> = {},
): PartRecord {
  return createPrimitivePart({
    id,
    name: id,
    kind: 'cylinder',
    segments,
    transform: transformAt({ x: 0, y: 0.5, z: 0 }),
    ...over,
  })
}

function editedCyl(id: string): PartRecord {
  const part = cyl(id, 32)
  const vertices = part.mesh.vertices.map((v, i) =>
    i === 0
      ? {
          ...v,
          position: {
            x: v.position.x + 0.1,
            y: v.position.y + 0.07,
            z: v.position.z + 0.03,
          },
        }
      : v,
  )
  return { ...part, mesh: { ...part.mesh, vertices } }
}

function group(id: string, parentGroupId: string | null = null): GroupRecord {
  return createGroup({ id, name: id, parentGroupId })
}

interface Harness {
  api: LiveEditorApi
  session: EditorSession
  view: { hidden: string[]; locked: string[] }
}

function apiFor(document: ProjectDocument): Harness {
  const session = new EditorSession(document)
  const view = { hidden: [] as string[], locked: [] as string[] }
  const api = createLiveEditorApi({
    session,
    getPartViewState: (): PartViewState =>
      createPartViewState({ hiddenPartIds: view.hidden, lockedPartIds: view.locked }),
  })
  return { api, session, view }
}

function preview(
  api: LiveEditorApi,
  query: Record<string, unknown>,
): PrimitiveSegmentsPreviewResult {
  return api.inspectDetails({
    kind: 'primitive-segments-preview',
    segments: 8,
    ...query,
  }) as PrimitiveSegmentsPreviewResult
}

function allRows(
  api: LiveEditorApi,
  query: Record<string, unknown>,
): PrimitiveSegmentsPreviewResult['rows'] {
  const rows: PrimitiveSegmentsPreviewResult['rows'] = []
  let cursor: { revision: number; offset: number } | undefined
  let guard = 0
  do {
    const page = preview(api, { ...query, ...(cursor ? { cursor } : {}) })
    rows.push(...page.rows)
    cursor = page.nextCursor ?? undefined
    guard += 1
    if (guard > 500) throw new Error('paging did not terminate')
  } while (cursor !== undefined)
  return rows
}

function applySegs(
  api: LiveEditorApi,
  baseRevision: number,
  command: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  return api.execute({
    dslVersion: 1,
    baseRevision,
    ...extra,
    commands: [
      { type: 'set-primitive-segments', segments: 8, previewRevision: baseRevision, ...command },
    ],
  })
}

function partOf(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((c) => c.id === partId)
  if (!part) throw new Error(`missing part ${partId}`)
  return part
}

function countsOf(part: PartRecord) {
  return {
    polygons: part.mesh.faces.length,
    triangles: part.mesh.faces.reduce((s, f) => s + Math.max(0, f.vertexIds.length - 2), 0),
    vertices: part.mesh.vertices.length,
  }
}

function expectInspectionError(fn: () => unknown, code: string): void {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(InspectionError)
  expect((caught as InspectionError).code).toBe(code)
}

interface GlbChunks {
  json: Record<string, any>
  bin: Uint8Array
}

function parseGlb(bytes: Uint8Array): GlbChunks {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  let offset = 12
  let json: Record<string, any> | null = null
  let bin: Uint8Array | null = null
  while (offset < bytes.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const start = offset + 8
    const chunk = bytes.subarray(start, start + length)
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(chunk).replace(/\0+$/u, ''))
    else if (type === 0x004e4942) bin = chunk
    offset = start + length
  }
  if (!json || !bin) throw new Error('GLB missing chunks')
  return { json, bin }
}

function glbTriangleTotal(glb: GlbChunks): number {
  let indices = 0
  for (const mesh of glb.json.meshes ?? []) {
    for (const prim of mesh.primitives ?? []) {
      const accessor = glb.json.accessors[prim.indices]
      if (accessor) indices += accessor.count
    }
  }
  return indices / 3
}

function glbAnimationOutputs(glb: GlbChunks): Uint8Array[] {
  const out: Uint8Array[] = []
  for (const anim of glb.json.animations ?? []) {
    for (const sampler of anim.samplers ?? []) {
      const accessor = glb.json.accessors[sampler.output]
      const view0 = glb.json.bufferViews[accessor.bufferView]
      const start = (view0.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
      out.push(glb.bin.subarray(start, start + (view0.byteLength ?? 0)))
    }
  }
  return out
}

const spinClipFor = (nodeId: string): ProjectDocument['clips'] => [
  {
    id: 'clip-spin',
    name: 'Spin',
    endFrame: 96,
    loop: true,
    tracks: [
      {
        nodeId,
        keys: [
          { frame: 0, position: { x: 0, y: 0.5, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
          { frame: 96, position: { x: 0, y: 0.5, z: 0 }, rotation: { x: 0, y: 1, z: 0, w: 0 } },
        ],
      },
    ],
  },
]

describe('primitive-segments preview (read-only)', () => {
  it('exact 32->8 counts per kind, mutates nothing', () => {
    const document = createProject({
      id: 'p-seg',
      name: 'Seg',
      parts: [
        cyl('cyl', 32),
        createPrimitivePart({ id: 'ball', name: 'ball', kind: 'sphere', segments: 16 }),
        createPrimitivePart({ id: 'pipe', name: 'pipe', kind: 'tube', segments: 32 }),
      ],
    })
    const { api, session } = apiFor(document)
    const beforeDoc = session.document
    const revision = session.revision

    const result = preview(api, {})
    expect(result.kind).toBe('primitive-segments-preview')
    expect(result.revision).toBe(revision)
    expect(result.scope).toEqual({ groupId: null, partId: null, includeDescendants: false })
    const [c, s, t] = result.rows
    expect(c).toMatchObject({
      partId: 'cyl',
      status: 'eligible',
      primitiveKind: 'cylinder',
      currentSegments: 32,
      before: { polygons: 34, triangles: 124, vertices: 64 },
      after: { polygons: 10, triangles: 28, vertices: 16 },
      savedTriangles: 96,
    })
    expect(s).toMatchObject({
      partId: 'ball',
      status: 'eligible',
      primitiveKind: 'sphere',
      currentSegments: 16,
      before: { polygons: 128, triangles: 224, vertices: 114 },
      after: { polygons: 32, triangles: 48, vertices: 26 },
      savedTriangles: 176,
    })
    expect(t).toMatchObject({
      partId: 'pipe',
      status: 'eligible',
      primitiveKind: 'tube',
      currentSegments: 32,
      before: { polygons: 128, triangles: 256, vertices: 128 },
      after: { polygons: 32, triangles: 64, vertices: 32 },
      savedTriangles: 192,
    })
    expect(result.totals).toEqual({
      beforeTriangles: 124 + 224 + 256,
      afterTriangles: 28 + 48 + 64,
      savedTriangles: (124 + 224 + 256) - (28 + 48 + 64),
      eligibleCount: 3,
      skippedCount: 0,
      unchangedCount: 0,
    })
    expect(session.document).toBe(beforeDoc)
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(false)
  })

  it('increasing segments reports negative savedTriangles', () => {
    const document = createProject({ id: 'p-up', name: 'Up', parts: [cyl('cyl', 8)] })
    const { api } = apiFor(document)
    const row = preview(api, { segments: 32 }).rows[0]
    expect(row).toMatchObject({
      status: 'eligible',
      before: { polygons: 10, triangles: 28, vertices: 16 },
      after: { polygons: 34, triangles: 124, vertices: 64 },
      savedTriangles: -96,
    })
  })

  it('scope semantics + unknown codes + invalid segments', () => {
    const document = createProject({
      id: 'p-scope',
      name: 'Scope',
      groups: [group('outer'), group('inner', 'outer')],
      parts: [
        { ...cyl('outer-cyl', 32), parentGroupId: 'outer' },
        { ...cyl('inner-cyl', 32), parentGroupId: 'inner' },
      ],
    })
    const { api } = apiFor(document)
    expect(preview(api, { groupId: 'outer' }).rows.map((r) => r.partId)).toEqual(['outer-cyl'])
    expect(
      preview(api, { groupId: 'outer', includeDescendants: true }).rows.map((r) => r.partId),
    ).toEqual(['outer-cyl', 'inner-cyl'])
    expectInspectionError(() => preview(api, { groupId: 'nope' }), 'unknown-group')
    expectInspectionError(() => preview(api, { partId: 'nope' }), 'unknown-part')
    expectInspectionError(() => preview(api, { segments: 12 }), 'invalid-arguments')
    expect(validateInspectionQuery({ kind: 'primitive-segments-preview' }).length).toBeGreaterThan(0)
    expect(
      validateInspectionQuery({ kind: 'primitive-segments-preview', segments: 12 }).length,
    ).toBeGreaterThan(0)
    expect(
      validateInspectionQuery({ kind: 'primitive-segments-preview', groupId: 'g', partId: 'p', segments: 8 }).length,
    ).toBeGreaterThan(0)
    expect(
      validateInspectionQuery({ kind: 'primitive-segments-preview', includeDescendants: true, segments: 8 }).length,
    ).toBeGreaterThan(0)
  })

  it('pages rows, totals full-scope, stale cursor rejects', () => {
    const parts: PartRecord[] = []
    for (let i = 0; i < 130; i += 1) parts.push(cyl(`c${i}`, 8))
    const { api, session } = apiFor(createProject({ id: 'p-page', name: 'Page', parts }))
    const revision = session.revision
    const first = preview(api, { segments: 32 })
    expect(first.rows.length).toBeLessThanOrEqual(64)
    expect(first.nextCursor).not.toBeNull()
    expect(first.totals.eligibleCount).toBe(130)
    const rows = allRows(api, { segments: 32 })
    expect(rows.map((r) => r.partId)).toEqual(parts.map((p) => p.id))
    expectInspectionError(
      () => preview(api, { cursor: { revision: revision + 1, offset: 1 } }),
      'stale-revision',
    )
    expectInspectionError(
      () => preview(api, { cursor: { revision, offset: 130 } }),
      'invalid-arguments',
    )
  })

  it('cap and empty scope', () => {
    expect(MAX_PRIMITIVE_SEGMENTS_PREVIEW_PARTS).toBe(512)
    const parts: PartRecord[] = []
    for (let i = 0; i <= MAX_PRIMITIVE_SEGMENTS_PREVIEW_PARTS; i += 1) parts.push(cyl(`c${i}`, 8))
    const capped = apiFor(createProject({ id: 'p-cap', name: 'Cap', parts }))
    expectInspectionError(() => preview(capped.api, {}), 'primitive-segments-scope-too-large')

    const empty = apiFor(
      createProject({
        id: 'p-empty',
        name: 'Empty',
        groups: [group('empty-group')],
        parts: [cyl('c', 32)],
      }),
    )
    const result = preview(empty.api, { groupId: 'empty-group' })
    expect(result.rows).toEqual([])
    expect(result.totals).toEqual({
      beforeTriangles: 0,
      afterTriangles: 0,
      savedTriangles: 0,
      eligibleCount: 0,
      skippedCount: 0,
      unchangedCount: 0,
    })
    const applied = applySegs(empty.api, empty.session.revision, { groupId: 'empty-group' })
    expect(applied.ok).toBe(true)
    if (applied.ok) expect(applied.affected).toEqual({ partIds: [], faceIds: [] })
  })
})

describe('primitive-segments guards', () => {
  function single(part: PartRecord, materials?: ProjectDocument['materials']) {
    return apiFor(createProject({ id: 'p-guard', name: 'Guard', parts: [part], materials }))
  }

  it('edited mesh skips as edited-mesh; box as unsupported-kind', () => {
    const document = createProject({
      id: 'p-skip',
      name: 'Skip',
      parts: [
        editedCyl('edited'),
        createPrimitivePart({ id: 'box', name: 'box', kind: 'box' }),
      ],
    })
    const { api } = apiFor(document)
    const rows = preview(api, {}).rows
    expect(rows[0]).toMatchObject({ status: 'skipped', skipReason: 'edited-mesh' })
    expect(rows[0].primitiveKind).toBe('cylinder')
    expect(rows[0].currentSegments).toBe(32)
    expect(rows[1]).toMatchObject({ status: 'skipped', skipReason: 'unsupported-kind' })
    expect(rows[1].primitiveKind).toBe('box')
  })

  it('one recolored face skips as painted-mesh; uniform custom color stays eligible', () => {
    const painted = cyl('painted', 32)
    painted.mesh.faces[2] = { ...painted.mesh.faces[2], baseColor: INK }
    const h1 = single(painted)
    expect(preview(h1.api, {}).rows[0]).toMatchObject({
      status: 'skipped',
      skipReason: 'painted-mesh',
    })

    const red = cyl('red', 32, { baseColor: INK })
    const h2 = single(red)
    expect(preview(h2.api, {}).rows[0].status).toBe('eligible')
    const applied = applySegs(h2.api, h2.session.revision, { partId: 'red' })
    expect(applied.ok).toBe(true)
    for (const face of partOf(h2.session.document, 'red').mesh.faces) {
      expect(face.baseColor).toEqual([...INK])
    }
  })

  it('mapped face skips as mapped-paint', () => {
    const start = createProject({ id: 'p-mapped', name: 'Mapped', parts: [cyl('c', 32)] })
    const faceId = start.parts[0].mesh.faces[2].id
    const allocated = allocateUv(start, 'c', [faceId])
    const { api } = apiFor(allocated.document)
    expect(preview(api, {}).rows[0]).toMatchObject({
      status: 'skipped',
      skipReason: 'mapped-paint',
    })
  })

  it('uniform materialId preserved; conflicting skips as nonuniform-material', () => {
    const materials = [
      { id: 'mat-a', name: 'A', color: [200, 30, 90, 255] as Rgba },
      { id: 'mat-b', name: 'B', color: [40, 180, 120, 255] as Rgba },
    ]
    const uniform = cyl('u', 32)
    uniform.mesh.faces = uniform.mesh.faces.map((f) => ({ ...f, materialId: 'mat-a' }))
    const h1 = single(uniform, materials)
    expect(preview(h1.api, {}).rows[0].status).toBe('eligible')
    const applied = applySegs(h1.api, h1.session.revision, { partId: 'u' })
    expect(applied.ok).toBe(true)
    for (const face of partOf(h1.session.document, 'u').mesh.faces) {
      expect(face.materialId).toBe('mat-a')
    }

    const conflict = cyl('x', 32)
    conflict.mesh.faces = conflict.mesh.faces.map((f, i) => ({
      ...f,
      materialId: i === 0 ? 'mat-a' : 'mat-b',
    }))
    const h2 = single(conflict, materials)
    expect(preview(h2.api, {}).rows[0]).toMatchObject({
      status: 'skipped',
      skipReason: 'nonuniform-material',
    })
  })

  it('nonuniform emission and differing face settings skip sphere, tube and cylinder', () => {
    const kinds = ['cylinder', 'sphere', 'tube'] as const
    const variants: Array<{
      name: string
      extras: [Partial<PartRecord['mesh']['faces'][number]>, Partial<PartRecord['mesh']['faces'][number]>]
    }> = [
      {
        name: 'conflicting emission',
        extras: [
          { emissive: [1, 0, 0] },
          { emissive: [0, 1, 0] },
        ],
      },
      {
        name: 'emission absent vs present',
        extras: [{}, { emissive: [0, 1, 0] }],
      },
      {
        name: 'conflicting unlit',
        extras: [{ unlit: true }, {}],
      },
      {
        name: 'conflicting map tint',
        extras: [
          { mapTint: [0.5, 0.5, 0.5] },
          { mapTint: [0.25, 0.5, 0.5] },
        ],
      },
      {
        name: 'conflicting alpha settings',
        extras: [
          { alphaMode: 'MASK', alphaCutoff: 0.2 },
          { alphaMode: 'MASK', alphaCutoff: 0.8 },
        ],
      },
    ]

    for (const kind of kinds) {
      for (const variant of variants) {
        const part = createPrimitivePart({
          id: `${kind}-nonuniform`,
          name: `${kind} nonuniform`,
          kind,
          segments: 16,
        })
        part.mesh.faces = part.mesh.faces.map((face, index) => {
          if (index === 0) return { ...face, ...variant.extras[0] } as typeof face
          if (index === 1) return { ...face, ...variant.extras[1] } as typeof face
          return face
        })
        const h = single(part)
        const beforeDoc = h.session.document
        const row = preview(h.api, {}).rows[0]
        expect(row.status, `${kind} ${variant.name}`).toBe('skipped')
        expect(row.skipReason, `${kind} ${variant.name}`).toBe(
          'nonuniform-appearance',
        )
        expect(row.after, `${kind} ${variant.name}`).toBeUndefined()
        const rejected = applySegs(h.api, h.session.revision, {
          partId: part.id,
        })
        expect(rejected.ok, `${kind} ${variant.name}`).toBe(false)
        if (!rejected.ok) {
          expect(rejected.issues[0].code, `${kind} ${variant.name}`).toBe(
            'primitive-segments-part-skipped',
          )
          expect(rejected.issues[0].message, `${kind} ${variant.name}`).toContain(
            'nonuniform-appearance',
          )
        }
        expect(h.session.document, `${kind} ${variant.name}`).toBe(beforeDoc)
        expect(
          partOf(h.session.document, part.id).mesh,
          `${kind} ${variant.name}`,
        ).toEqual(part.mesh)
      }
    }
  })

  it('uniform emission, unlit, named material and flags survive sphere, tube and cylinder rebuilds', () => {
    const kinds = ['cylinder', 'sphere', 'tube'] as const
    const materials = [
      { id: 'mat-a', name: 'A', color: [200, 30, 90, 255] as Rgba },
    ]
    for (const kind of kinds) {
      const part = createPrimitivePart({
        id: `${kind}-uniform`,
        name: `${kind} uniform`,
        kind,
        segments: 16,
        baseColor: INK,
      })
      part.mesh.faces = part.mesh.faces.map((face) => ({
        ...face,
        materialId: 'mat-a',
        emissive: [0.3, 0.5, 0.7] as [number, number, number],
        unlit: true as const,
        mapTint: [0.5, 0.75, 1] as [number, number, number],
        alphaMode: 'MASK' as const,
        alphaCutoff: 0.25,
      }))
      const h = single(part, materials)
      const originalMesh = part.mesh
      const row = preview(h.api, {}).rows[0]
      expect(row.status, kind).toBe('eligible')
      expect(row.after, kind).toBeDefined()
      const applied = applySegs(h.api, h.session.revision, {
        partId: part.id,
      })
      expect(applied.ok, kind).toBe(true)
      const rebuilt = partOf(h.session.document, part.id)
      expect(countsOf(rebuilt), kind).toEqual(row.after!)
      for (const face of rebuilt.mesh.faces) {
        expect(face.baseColor, kind).toEqual([...INK])
        expect(face.materialId, kind).toBe('mat-a')
        expect(face.emissive, kind).toEqual([0.3, 0.5, 0.7])
        expect(face.unlit, kind).toBe(true)
        expect(face.mapTint, kind).toEqual([0.5, 0.75, 1])
        expect(face.alphaMode, kind).toBe('MASK')
        expect(face.alphaCutoff, kind).toBe(0.25)
        expect(resolveFaceAppearanceColor(h.session.document, face), kind).toEqual([
          ...materials[0].color,
        ])
      }
      expect(h.session.undo(), kind).toBe(true)
      expect(partOf(h.session.document, part.id).mesh, kind).toEqual(
        originalMesh,
      )
    }
  })

  it('locked and hidden skip and strict-reject apply', () => {
    const h1 = single(cyl('c', 32))
    h1.view.locked = ['c']
    expect(preview(h1.api, {}).rows[0]).toMatchObject({ status: 'skipped', skipReason: 'locked' })
    const rejected = applySegs(h1.api, h1.session.revision, { partId: 'c' })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.issues[0].code).toBe('primitive-segments-part-skipped')
      expect(rejected.issues[0].message).toContain('c')
      expect(rejected.issues[0].message).toContain('locked')
    }
    expect(partOf(h1.session.document, 'c').mesh.faces).toHaveLength(34)

    const h2 = single(cyl('c', 32))
    h2.view.hidden = ['c']
    expect(preview(h2.api, {}).rows[0]).toMatchObject({ status: 'skipped', skipReason: 'hidden' })
  })

  it('smooth cylinder rebuild keeps smooth sides and flat caps', () => {
    const smooth = cyl('s', 32, { smoothShading: true })
    const h = single(smooth)
    expect(preview(h.api, {}).rows[0].status).toBe('eligible')
    const applied = applySegs(h.api, h.session.revision, { partId: 's' })
    expect(applied.ok).toBe(true)
    const faces = partOf(h.session.document, 's').mesh.faces
    expect(faces).toHaveLength(10)
    for (const face of faces) {
      if (face.id.includes('-face-side-')) expect(face.smoothShading).toBe(true)
      else expect(face.smoothShading).toBeUndefined()
    }
  })
})

describe('set-primitive-segments apply', () => {
  it('demo: preview whole set, apply eligible subgroup in one edit, predicted==actual incl GLB, motion identical', async () => {
    const cylA = { ...cyl('cyl-a', 32), parentGroupId: 'g-round' }
    const cylB = { ...cyl('cyl-b', 32), parentGroupId: 'g-round' }
    const edited = { ...editedCyl('cyl-edited'), parentGroupId: 'g-all' }
    const box = {
      ...createPrimitivePart({ id: 'box', name: 'box', kind: 'box' }),
      parentGroupId: 'g-all',
    }
    const document = createProject({
      id: 'p-demo',
      name: 'Demo',
      groups: [group('g-all'), group('g-round', 'g-all')],
      parts: [cylA, cylB, edited, box],
      clips: spinClipFor('cyl-b'),
    })
    const { api, session } = apiFor(document)
    const rev0 = session.revision
    const beforeParts = structuredClone(session.document.parts)
    const beforeClips = structuredClone(session.document.clips)

    const glbBeforeResult = await api.exportScene({ baseRevision: rev0 })
    expect(glbBeforeResult.ok).toBe(true)
    if (!glbBeforeResult.ok) throw new Error(glbBeforeResult.message)
    if (!('glb' in glbBeforeResult)) throw new Error('expected an inline GLB export')
    const glbBefore = parseGlb(Buffer.from(glbBeforeResult.glb, 'base64'))
    const animBefore = glbAnimationOutputs(glbBefore).map((b) => [...b])

    // Preview the whole set: eligible cylinders + explicit skips.
    const full = preview(api, { groupId: 'g-all', includeDescendants: true })
    const byId = new Map(full.rows.map((r) => [r.partId, r]))
    expect(byId.get('cyl-a')).toMatchObject({
      status: 'eligible',
      before: { polygons: 34, triangles: 124, vertices: 64 },
      after: { polygons: 10, triangles: 28, vertices: 16 },
      savedTriangles: 96,
    })
    expect(byId.get('cyl-b')?.status).toBe('eligible')
    expect(byId.get('cyl-edited')).toMatchObject({ status: 'skipped', skipReason: 'edited-mesh' })
    expect(byId.get('box')).toMatchObject({ status: 'skipped', skipReason: 'unsupported-kind' })

    // Scoped preview of the subgroup being applied (predicted counts).
    const scoped = preview(api, { groupId: 'g-round' })
    expect(scoped.totals).toMatchObject({
      beforeTriangles: 248,
      afterTriangles: 56,
      savedTriangles: 192,
      eligibleCount: 2,
    })

    const applied = applySegs(
      api,
      rev0,
      { groupId: 'g-round' },
      { includeCompactResult: true },
    )
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    expect(applied.affected.partIds).toEqual(['cyl-a', 'cyl-b'])
    // Compact face delta negative: 34->10 faces per cylinder.
    expect(applied.compact?.faceDelta).toBe(-48)

    // Part ids, names, parents, transforms, pivots preserved verbatim.
    for (const id of ['cyl-a', 'cyl-b']) {
      const before = beforeParts.find((p) => p.id === id)!
      const after = partOf(session.document, id)
      expect(after.name).toBe(before.name)
      expect(after.parentGroupId).toBe(before.parentGroupId)
      expect(after.position).toEqual(before.position)
      expect(after.rotation).toEqual(before.rotation)
      expect(after.scale).toEqual(before.scale)
      expect(after.pivot).toEqual(before.pivot)
      expect(countsOf(after)).toEqual({ polygons: 10, triangles: 28, vertices: 16 })
    }
    // Untouched parts byte-identical.
    expect(partOf(session.document, 'cyl-edited').mesh).toEqual(
      beforeParts.find((p) => p.id === 'cyl-edited')!.mesh,
    )
    expect(partOf(session.document, 'box').mesh).toEqual(
      beforeParts.find((p) => p.id === 'box')!.mesh,
    )
    // Keys intact.
    expect(session.document.clips).toEqual(beforeClips)

    // Geometry query totals == preview after (whole scene non-skipped rows).
    const geometry = api.inspectDetails({ kind: 'geometry' }) as GeometryInspectionResult
    const expectedTotal =
      scoped.totals.afterTriangles +
      byId.get('cyl-edited')!.before.triangles +
      byId.get('box')!.before.triangles
    expect(geometry.totals.triangleCount).toBe(expectedTotal)

    // GLB triangle indices == predicted; animation sampler identical.
    const rev1 = session.revision
    const glbAfterResult = await api.exportScene({ baseRevision: rev1 })
    expect(glbAfterResult.ok).toBe(true)
    if (!glbAfterResult.ok) throw new Error(glbAfterResult.message)
    if (!('glb' in glbAfterResult)) throw new Error('expected an inline GLB export')
    const glbAfter = parseGlb(Buffer.from(glbAfterResult.glb, 'base64'))
    expect(glbTriangleTotal(glbAfter)).toBe(glbTriangleTotal(glbBefore) - 192)
    // The edited cylinder's damaged side quad exports one triangle instead
    // of two (exporter collinear-boundary repair; identical before/after),
    // so the GLB total sits one below the fan-count geometry total while
    // the applied delta matches the preview exactly.
    expect(glbTriangleTotal(glbAfter)).toBe(expectedTotal - 1)
    expect(glbAnimationOutputs(glbAfter).map((b) => [...b])).toEqual(animBefore)

    // One undo step restores deep-equal; redo reapplies.
    expect(session.undo()).toBe(true)
    expect(session.document.parts).toEqual(beforeParts)
    expect(session.redo()).toBe(true)
    expect(countsOf(partOf(session.document, 'cyl-a'))).toEqual({
      polygons: 10,
      triangles: 28,
      vertices: 16,
    })
  })

  it('unchanged target is a no-op; all-unchanged batch does not bump revision', () => {
    const { api, session } = apiFor(
      createProject({ id: 'p-noop', name: 'Noop', parts: [cyl('c', 8)] }),
    )
    const rev = session.revision
    const row = preview(api, {}).rows[0]
    expect(row).toMatchObject({ status: 'unchanged', currentSegments: 8, savedTriangles: 0 })
    expect(row.before).toEqual(row.after)
    const applied = applySegs(api, rev, { partId: 'c' })
    expect(applied.ok).toBe(true)
    if (applied.ok) expect(applied.affected).toEqual({ partIds: [], faceIds: [] })
    expect(session.revision).toBe(rev)
    expect(session.canUndo).toBe(false)
  })

  it('strict apply over a group containing a skip rejects atomically naming first skip', () => {
    const document = createProject({
      id: 'p-strict',
      name: 'Strict',
      groups: [group('g1')],
      parts: [
        { ...cyl('ok', 32), parentGroupId: 'g1' },
        { ...editedCyl('bad'), parentGroupId: 'g1' },
      ],
    })
    const { api, session } = apiFor(document)
    const beforeDoc = session.document
    const applied = applySegs(api, session.revision, { groupId: 'g1' })
    expect(applied.ok).toBe(false)
    if (!applied.ok) {
      expect(applied.issues[0].code).toBe('primitive-segments-part-skipped')
      expect(applied.issues[0].message).toContain('bad')
      expect(applied.issues[0].message).toContain('edited-mesh')
    }
    expect(session.document).toBe(beforeDoc)
  })

  it('stale / future previewRevision codes mirror simplify-parts', () => {
    const { api, session } = apiFor(
      createProject({ id: 'p-stale', name: 'Stale', parts: [cyl('c', 32)] }),
    )
    const oldRevision = session.revision
    const rename = api.execute({
      dslVersion: 1,
      baseRevision: oldRevision,
      commands: [{ type: 'set-part', partId: 'c', name: 'Renamed' }],
    })
    expect(rename.ok).toBe(true)
    const current = session.revision
    const docBefore = session.document

    const stale = api.execute({
      dslVersion: 1,
      baseRevision: current,
      commands: [
        { type: 'set-primitive-segments', partId: 'c', segments: 8, previewRevision: oldRevision },
      ],
    })
    expect(stale.ok).toBe(false)
    if (!stale.ok) {
      expect(stale.issues[0].code).toBe('stale-preview')
      expect(stale.issues[0].field).toBe('previewRevision')
    }
    const future = api.execute({
      dslVersion: 1,
      baseRevision: current,
      commands: [
        { type: 'set-primitive-segments', partId: 'c', segments: 8, previewRevision: current + 1 },
      ],
    })
    expect(future.ok).toBe(false)
    if (!future.ok) expect(future.issues[0].code).toBe('invalid-preview-revision')
    expect(session.document).toBe(docBefore)
  })

  it('validator: missing/invalid segments, missing previewRevision, scope exclusion', () => {
    const missingSegs = validateEditBatch({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'set-primitive-segments', previewRevision: 0 }],
    })
    expect(missingSegs).toEqual([
      expect.objectContaining({ code: 'missing-field', field: 'segments' }),
    ])
    const badSegs = validateEditBatch({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'set-primitive-segments', segments: 12, previewRevision: 0 }],
    })
    expect(badSegs[0].code).toBe('invalid-segments')
    expect(badSegs[0].field).toBe('segments')

    const missingRev = validateEditBatch({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'set-primitive-segments', segments: 8 }],
    })
    expect(missingRev).toEqual([
      expect.objectContaining({ code: 'missing-field', field: 'previewRevision' }),
    ])
    const both = validateEditBatch({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'set-primitive-segments', groupId: 'g', partId: 'p', segments: 8, previewRevision: 0 },
      ],
    })
    expect(both.some((i) => i.code === 'invalid-primitive-segments-scope')).toBe(true)
    const descendants = validateEditBatch({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'set-primitive-segments', includeDescendants: true, segments: 8, previewRevision: 0 },
      ],
    })
    expect(descendants.some((i) => i.code === 'invalid-primitive-segments-scope')).toBe(true)
  })

  it('rollback with failing sibling, executeAsync parity, unknown scopes', async () => {
    const document = createProject({ id: 'p-rb', name: 'RB', parts: [cyl('c', 32)] })
    const { api, session } = apiFor(document)
    const rev = session.revision
    const beforeDoc = session.document
    const rolled = api.execute({
      dslVersion: 1,
      baseRevision: rev,
      commands: [
        { type: 'set-primitive-segments', partId: 'c', segments: 8, previewRevision: rev },
        { type: 'transform-part', partId: 'missing-part', position: { x: 1, y: 0, z: 0 } },
      ],
    })
    expect(rolled.ok).toBe(false)
    expect(session.document).toBe(beforeDoc)
    expect(session.canUndo).toBe(false)

    const badGroup = applySegs(api, rev, { groupId: 'nope' })
    expect(badGroup.ok).toBe(false)
    if (!badGroup.ok) expect(badGroup.issues[0].code).toBe('unknown-group')
    const badPart = applySegs(api, rev, { partId: 'nope' })
    expect(badPart.ok).toBe(false)
    if (!badPart.ok) expect(badPart.issues[0].code).toBe('unknown-part')

    const asyncResult = await api.executeAsync({
      dslVersion: 1,
      baseRevision: rev,
      commands: [
        { type: 'set-primitive-segments', partId: 'c', segments: 8, previewRevision: rev },
      ],
    })
    expect(asyncResult.ok).toBe(true)
    expect(partOf(session.document, 'c').mesh.faces).toHaveLength(10)
    expect(session.undo()).toBe(true)
    expect(partOf(session.document, 'c').mesh.faces).toHaveLength(34)
  })

  it('apply over the 512 cap rejects with primitive-segments-scope-too-large', () => {
    const parts: PartRecord[] = []
    for (let i = 0; i <= MAX_PRIMITIVE_SEGMENTS_PREVIEW_PARTS; i += 1) parts.push(cyl(`c${i}`, 8))
    const { api, session } = apiFor(createProject({ id: 'p-applycap', name: 'AC', parts }))
    const applied = applySegs(api, session.revision, { segments: 32 })
    expect(applied.ok).toBe(false)
    if (!applied.ok) expect(applied.issues[0].code).toBe('primitive-segments-scope-too-large')
  })

  it('shared rig membership survives (definition unchanged, query resolves)', () => {
    const pivotGroup = createGroup({
      id: 'g-pivot',
      name: 'Pivot',
      transform: transformAt({ x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }, { x: 0, y: 0.25, z: 0 }),
    })
    const part = { ...cyl('c', 32), parentGroupId: 'g-pivot' }
    const base = createProject({
      id: 'p-rig',
      name: 'Rig',
      groups: [pivotGroup],
      parts: [part],
    })
    const rigged = captureSharedRig(base, 'g-pivot', 'rig_ns')
    const { api, session } = apiFor(rigged)
    const rigBefore = structuredClone(session.document.sharedRig)
    const applied = applySegs(api, session.revision, { partId: 'c' })
    expect(applied.ok).toBe(true)
    expect(session.document.sharedRig).toEqual(rigBefore)
    const rigView = api.inspectDetails({ kind: 'shared-rig' }) as unknown as {
      rig: unknown
    }
    expect(rigView.rig).not.toBeNull()
  })

  it('journal changes delta reports removed/added faces for the replaced mesh', () => {
    const { api, session } = apiFor(
      createProject({ id: 'p-journal', name: 'J', parts: [cyl('c', 32)] }),
    )
    const rev0 = session.revision
    const gen0 = (
      api.inspectDetails({ kind: 'changes', sinceRevision: rev0 }) as unknown as {
        generation: string
      }
    ).generation
    const applied = applySegs(api, rev0, { partId: 'c' }, { includeCompactResult: true })
    expect(applied.ok).toBe(true)
    if (applied.ok) {
      // Builder ids overlap at segment 8 prefix (side-0..7 exist in both);
      // compact counts only ids absent from the other side.
      expect(applied.compact?.faceDelta).toBe(10 - 34)
    }
    const changes = api.inspectDetails({
      kind: 'changes',
      sinceRevision: rev0,
      generation: gen0,
    }) as unknown as {
      modifiedPartIds: string[]
      removedFaceIds: string[]
      resyncRequired: boolean
    }
    expect(changes.resyncRequired).toBe(false)
    expect(changes.modifiedPartIds).toContain('c')
    // 32->8 drops side-8..side-31 ids (24 faces); overlapping ids persist.
    expect(changes.removedFaceIds).toHaveLength(24)
  })
})
