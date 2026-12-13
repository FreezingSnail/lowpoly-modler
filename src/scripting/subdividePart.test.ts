import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  createPart,
  createProject,
  validateProjectDocument,
  type Face,
  type Rgba,
  type TextureRecord,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { createIdentityTransform } from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createLiveEditorApi } from './liveEditorApi'
import { validateEditBatch } from './editDsl'
import {
  MAX_SUBDIVIDE_SEGMENTS,
  MIN_SUBDIVIDE_SEGMENTS,
  SUBDIVIDE_PART_DECLARATION,
} from './editBatchDeclarations'
import {
  MAX_SUBDIVIDED_CORNERS,
  MAX_SUBDIVIDED_FACES,
  MAX_SUBDIVIDED_VERTICES,
  MAX_SUBDIVIDE_SEGMENTS as PURE_MAX,
  MIN_SUBDIVIDE_SEGMENTS as PURE_MIN,
} from '../editor/procedural/subdividePart'
import { MAX_GENERATED_MESH_CORNERS, MAX_GENERATED_MESH_FACES, MAX_GENERATED_MESH_VERTICES } from '../editor/generatedMesh'
import { exportProjectGlb } from '../export/exportGlb'

type Session = EditorSession

const CORNERS: Array<[number, number]> = [
  [1, 0.5],
  [-1, 0.5],
  [-1, -0.5],
  [1, -0.5],
]

function railTexture(): TextureRecord {
  return {
    id: 'img-tex',
    ownerPartId: 'part-rail',
    width: 64,
    height: 64,
    pixels: new Uint8Array(64 * 64 * 4).fill(255),
    kind: 'imported',
    source: {
      name: 'rail.png',
      uri: null,
      mimeType: 'image/png',
      width: 64,
      height: 64,
      wrap: 'clamp',
    },
  }
}

function solidFace(id: string, vertexIds: string[], extra: Record<string, unknown> = {}): Face {
  return {
    id,
    vertexIds,
    baseColor: [160, 140, 120, 255] as Rgba,
    textureId: null,
    slot: null,
    uvs: null,
    ...extra,
  } as Face
}

/** Capped square rail along z (z=-2..2); wall-0 mapped, wall-1 material-bound. */
function railDocument() {
  const vertices = [-2, 2].flatMap((z, ring) =>
    CORNERS.map(([x, y], corner) => ({
      id: `v${ring}-${corner}`,
      position: { x, y, z },
    })),
  )
  const faces = [
    {
      ...solidFace('wall-0', ['v0-0', 'v0-1', 'v1-1', 'v1-0']),
      textureId: 'img-tex',
      slot: 0,
      uvs: [
        { u: 0, v: 0 },
        { u: 1, v: 0 },
        { u: 1, v: 1 },
        { u: 0, v: 1 },
      ],
    },
    { ...solidFace('wall-1', ['v0-1', 'v0-2', 'v1-2', 'v1-1']), textureId: null, slot: null, uvs: null, materialId: 'mat-red' },
    { ...solidFace('wall-2', ['v0-2', 'v0-3', 'v1-3', 'v1-2']), textureId: null, slot: null, uvs: null },
    { ...solidFace('wall-3', ['v0-3', 'v0-0', 'v1-0', 'v1-3']), textureId: null, slot: null, uvs: null },
    { ...solidFace('cap-start', ['v0-0', 'v0-3', 'v0-2', 'v0-1']), textureId: null, slot: null, uvs: null },
    { ...solidFace('cap-end', ['v1-0', 'v1-1', 'v1-2', 'v1-3']), textureId: null, slot: null, uvs: null },
  ]
  const part = createPart({ id: 'part-rail', name: 'Rail', mesh: { vertices, faces } })
  return createProject({
    id: 'project-m02',
    name: 'M02',
    parts: [part],
    textures: [railTexture()],
    materials: [{ id: 'mat-red', name: 'Red', color: [200, 30, 90, 255] as Rgba }],
  })
}

/** Three-ring rail (walls per segment) — already subdivided, unsupported. */
function segmentedRailDocument() {
  const ringZs = [-2, 0, 2]
  const vertices = ringZs.flatMap((z, ring) =>
    CORNERS.map(([x, y], corner) => ({
      id: `v-${ring}-${corner}`,
      position: { x, y, z },
    })),
  )
  const faces = ringZs.slice(0, -1).flatMap((_, segment) =>
    CORNERS.map((_, corner) => {
      const next = (corner + 1) % CORNERS.length
      return solidFace(`face-seg${segment}-edge${corner}`, [
        `v-${segment}-${corner}`,
        `v-${segment}-${next}`,
        `v-${segment + 1}-${next}`,
        `v-${segment + 1}-${corner}`,
      ], { textureId: null, slot: null, uvs: null })
    }),
  )
  const part = createPart({ id: 'part-seg', name: 'Segmented', mesh: { vertices, faces } })
  return createProject({ id: 'project-m02-seg', name: 'M02 seg', parts: [part] })
}

/** Regular N-gon prism along z for count-cap fixtures. */
function prismDocument(partId: string, sides: number) {
  const vertices: Array<{ id: string; position: { x: number; y: number; z: number } }> = []
  for (const z of [-1, 1]) {
    for (let i = 0; i < sides; i += 1) {
      const angle = (2 * Math.PI * i) / sides
      vertices.push({
        id: `${partId}-r${z < 0 ? 0 : 1}-${i}`,
        position: { x: 5 * Math.cos(angle), y: 5 * Math.sin(angle), z },
      })
    }
  }
  const faces = []
  for (let i = 0; i < sides; i += 1) {
    const next = (i + 1) % sides
    faces.push(solidFace(`${partId}-w${i}`, [`${partId}-r0-${i}`, `${partId}-r0-${next}`, `${partId}-r1-${next}`, `${partId}-r1-${i}`], { textureId: null, slot: null, uvs: null }))
  }
  faces.push(solidFace(`${partId}-cap-a`, Array.from({ length: sides }, (_, i) => `${partId}-r0-${i}`).reverse(), { textureId: null, slot: null, uvs: null }))
  faces.push(solidFace(`${partId}-cap-b`, Array.from({ length: sides }, (_, i) => `${partId}-r1-${i}`), { textureId: null, slot: null, uvs: null }))
  const part = createPart({ id: partId, name: partId, mesh: { vertices, faces } })
  return part
}

function setup(doc = railDocument(), lockedPartIds: string[] = []) {
  const session = new EditorSession(doc)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api, start: doc }
}

const batchOf = (commands: unknown[], over: Record<string, unknown> = {}) => ({
  dslVersion: 1,
  baseRevision: 0,
  commands,
  ...over,
})

const subdivide = (over: Record<string, unknown> = {}) => ({
  type: 'subdivide-part',
  partId: 'part-rail',
  axis: 'z',
  segments: 8,
  ...over,
})

function partOf(session: Session, partId = 'part-rail') {
  return session.document.parts.find((candidate) => candidate.id === partId)!
}

function faceOf(session: Session, faceId: string) {
  return partOf(session).mesh.faces.find((face) => face.id === faceId)!
}

function closedEdges(session: Session): boolean {
  const counts = new Map<string, number>()
  for (const face of partOf(session).mesh.faces) {
    const ids = face.vertexIds
    for (let i = 0; i < ids.length; i += 1) {
      const a = ids[i]
      const b = ids[(i + 1) % ids.length]
      const key = a < b ? `${a}|${b}` : `${b}|${a}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }
  return [...counts.values()].every((c) => c === 2)
}

describe('subdivide-part (M02)', () => {
  it('demo: capped mapped rail at 8 segments gives 36 vertices / 34 faces, shared cuts, one undo', () => {
    const { session, api } = setup()
    const beforePart = partOf(session)
    const beforeVertices = beforePart.mesh.vertices
    const beforeCapStart = beforePart.mesh.faces[4]
    const beforeCapEnd = beforePart.mesh.faces[5]

    const result = api.execute(batchOf([subdivide()]))
    expect(result.ok).toBe(true)

    const afterPart = partOf(session)
    expect(afterPart.mesh.vertices).toHaveLength(36)
    expect(afterPart.mesh.faces).toHaveLength(34)
    // Original vertex objects and end caps retained by reference.
    for (let i = 0; i < 8; i += 1) expect(afterPart.mesh.vertices[i]).toBe(beforeVertices[i])
    expect(afterPart.mesh.faces.find((f) => f.id === 'cap-start')).toBe(beforeCapStart)
    expect(afterPart.mesh.faces.find((f) => f.id === 'cap-end')).toBe(beforeCapEnd)
    // Closed incidence preserved.
    expect(closedEdges(session)).toBe(true)
    expect(validateProjectDocument(session.document)).toEqual([])

    // Neighboring wall strips share inserted vertices at each cut:
    // wall-0 and wall-3 share axial edge v0-0 -> v1-0.
    const wall0Strip = faceOf(session, 'wall-0-sub-3')
    const wall3Strip = faceOf(session, 'wall-3-sub-3')
    const shared = wall0Strip.vertexIds.filter((id) => wall3Strip.vertexIds.includes(id))
    expect(shared).toHaveLength(2)
    const originalIds = new Set(beforeVertices.map((v) => v.id))
    for (const id of shared) {
      expect(originalIds.has(id)).toBe(false)
      expect(afterPart.mesh.vertices.some((v) => v.id === id)).toBe(true)
      expect(afterPart.mesh.faces.filter((f) => f.vertexIds.includes(id))).toHaveLength(4)
    }

    // Mapped wall: first strip keeps the source id, UVs interpolate per
    // face edge (v runs 0 -> 1 along z), slot/texture preserved.
    const firstStrip = faceOf(session, 'wall-0')
    expect(firstStrip.textureId).toBe('img-tex')
    expect(firstStrip.slot).toBe(0)
    expect(firstStrip.uvs).toEqual([
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 1, v: 0.125 },
      { u: 0, v: 0.125 },
    ])
    const lastStrip = faceOf(session, 'wall-0-sub-8')
    expect(lastStrip.uvs).toEqual([
      { u: 0, v: 0.875 },
      { u: 1, v: 0.875 },
      { u: 1, v: 1 },
      { u: 0, v: 1 },
    ])
    // Material-bound neighbor strips keep their binding.
    expect(faceOf(session, 'wall-1').materialId).toBe('mat-red')
    expect(faceOf(session, 'wall-1-sub-8').materialId).toBe('mat-red')

    if (result.ok) {
      expect(result.affected.partIds).toEqual(['part-rail'])
      expect(result.affected.vertexIds).toEqual(
        afterPart.mesh.vertices.slice(8).map((v) => v.id),
      )
      expect(result.affected.vertexIds).toHaveLength(28)
      expect(result.affected.faceIds).toHaveLength(32)
      expect(result.affected.faceIds[0]).toBe('wall-0')
      expect(result.affected.faceIds[31]).toBe('wall-3-sub-8')
    }

    console.log(
      `demo M02: rail 8v/6f -> ${afterPart.mesh.vertices.length}v/${afterPart.mesh.faces.length}f; ` +
      `shared cut vertices at wall-0/wall-3 seam: ${JSON.stringify(shared)}`,
    )

    expect(session.undo()).toBe(true)
    expect(partOf(session).mesh.vertices).toHaveLength(8)
    expect(partOf(session).mesh.faces).toHaveLength(6)
    expect(session.canUndo).toBe(false)
  })

  it('subdivides a primitive box on another axis', () => {
    const box = createPrimitivePart({
      id: 'part-box',
      name: 'Box',
      kind: 'box',
      transform: createIdentityTransform(),
    })
    const doc = createProject({ id: 'project-m02-box', name: 'M02 box', parts: [box] })
    const { session, api } = setup(doc)
    const result = api.execute(batchOf([subdivide({ partId: 'part-box', axis: 'x', segments: 8 })]))
    expect(result.ok).toBe(true)
    expect(partOf(session, 'part-box').mesh.vertices).toHaveLength(36)
    expect(partOf(session, 'part-box').mesh.faces).toHaveLength(34)
  })

  it('rejects invalid segments and axes at validation with stable codes', () => {
    for (const segments of [1, 65, 0, 2.5, Number.NaN, Number.POSITIVE_INFINITY, '8']) {
      const issues = validateEditBatch(batchOf([subdivide({ segments })]))
      expect(
        issues.some((i) => i.code === 'invalid-segments' && i.field === 'segments'),
        String(segments),
      ).toBe(true)
    }
    const missing: Record<string, unknown> = { ...subdivide() }
    delete missing.segments
    expect(
      validateEditBatch(batchOf([missing])).some(
        (i) => i.code === 'missing-field' && i.field === 'segments',
      ),
    ).toBe(true)
    expect(
      validateEditBatch(batchOf([subdivide({ axis: 'w' })])).some(
        (i) => i.code === 'invalid-axis' && i.field === 'axis',
      ),
    ).toBe(true)
    expect(
      validateEditBatch(batchOf([subdivide({ extra: 1 })])).some(
        (i) => i.code === 'unknown-field' && i.field === 'extra',
      ),
    ).toBe(true)
    expect(validateEditBatch(batchOf([subdivide({ segments: 2 })]))).toEqual([])
    expect(validateEditBatch(batchOf([subdivide({ segments: 64 })]))).toEqual([])
  })

  it('locked, unknown and stale targets reject atomically', () => {
    const locked = setup(railDocument(), ['part-rail'])
    expect(locked.api.execute(batchOf([subdivide()])).ok).toBe(false)
    expect(locked.session.document).toBe(locked.start)

    const { session, api, start } = setup()
    const unknown = api.execute(batchOf([subdivide({ partId: 'part-nope' })]))
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) {
      expect(unknown.issues).toContainEqual(expect.objectContaining({ code: 'unknown-part' }))
    }
    const stale = api.execute({ ...batchOf([subdivide()]), baseRevision: 99 })
    expect(stale.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects unsupported meshes (intermediate rings, plane) before publication', () => {
    const segmented = setup(segmentedRailDocument())
    const result = segmented.api.execute(batchOf([subdivide({ partId: 'part-seg', segments: 4 })]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: 'unsupported-geometry', field: 'partId' }),
      )
    }
    expect(segmented.session.document).toBe(segmented.start)

    const plane = createPrimitivePart({
      id: 'part-plane',
      name: 'Plane',
      kind: 'plane',
      transform: createIdentityTransform(),
    })
    const planeDoc = createProject({ id: 'project-m02-plane', name: 'M02 plane', parts: [plane] })
    const planeSetup = setup(planeDoc)
    // Plane primitive is flat along y: zero axial extent rejects. (Along
    // its in-plane z axis the single quad is a legitimate straight wall.)
    expect(
      planeSetup.api.execute(batchOf([subdivide({ partId: 'part-plane', axis: 'y', segments: 4 })])).ok,
    ).toBe(false)
    expect(planeSetup.session.document).toBe(planeDoc)
  })

  it('rolls back the whole batch when a later subdivide rejects', () => {
    const doc = segmentedRailDocument()
    const rail = prismDocument('part-prism', 4)
    const mixed = createProject({ id: 'project-m02-mix', name: 'M02 mix', parts: [...doc.parts, rail] })
    const { session, api } = setup(mixed)
    const result = api.execute(batchOf([
      { type: 'transform-part', partId: 'part-prism', position: { x: 5, y: 0, z: 0 } },
      subdivide({ partId: 'part-seg', segments: 4 }),
    ]))
    expect(result.ok).toBe(false)
    expect(session.document).toBe(mixed)
    expect(session.canUndo).toBe(false)
  })

  it('preflights segment caps: per-mesh replacement cap and batch ledger', () => {
    // 100-gon prism at 64 segments: 6402 replacement faces > 4096 cap.
    const big = prismDocument('part-big', 100)
    const bigDoc = createProject({ id: 'project-m02-big', name: 'M02 big', parts: [big] })
    const bigSetup = setup(bigDoc)
    const overMesh = bigSetup.api.execute(batchOf([
      subdivide({ partId: 'part-big', segments: 64 }),
    ]))
    expect(overMesh.ok).toBe(false)
    if (!overMesh.ok) {
      expect(overMesh.issues).toContainEqual(
        expect.objectContaining({ code: 'expansion-budget-exceeded', field: 'segments' }),
      )
    }
    expect(bigSetup.session.document).toBe(bigDoc)

    // Five 30-gon prisms at 64 segments: each passes alone (1922 faces)
    // but the batch ledger (1890 new faces each) exceeds 8192 on the 5th.
    const parts = [0, 1, 2, 3, 4].map((i) => prismDocument(`part-p${i}`, 30))
    const ledgerDoc = createProject({ id: 'project-m02-ledger', name: 'M02 ledger', parts })
    const ledgerSetup = setup(ledgerDoc)
    const overBatch = ledgerSetup.api.execute(batchOf(
      parts.map((p) => subdivide({ partId: p.id, segments: 64 })),
    ))
    expect(overBatch.ok).toBe(false)
    if (!overBatch.ok) {
      expect(overBatch.issues).toContainEqual(
        expect.objectContaining({ code: 'expansion-budget-exceeded', field: 'segments' }),
      )
    }
    expect(ledgerSetup.session.document).toBe(ledgerDoc)
    expect(ledgerSetup.session.canUndo).toBe(false)
  })

  it('declaration pins segment bounds equal to the pure module and mesh caps', () => {
    expect(MIN_SUBDIVIDE_SEGMENTS).toBe(PURE_MIN)
    expect(MAX_SUBDIVIDE_SEGMENTS).toBe(PURE_MAX)
    expect(SUBDIVIDE_PART_DECLARATION.schemaName).toBe('subdividePart')
    const fields = new Map(SUBDIVIDE_PART_DECLARATION.fields.map((f) => [f.name, f]))
    expect(fields.get('segments')).toMatchObject({ required: true, minimum: 2, maximum: 64 })
    expect(MAX_SUBDIVIDED_VERTICES).toBe(MAX_GENERATED_MESH_VERTICES)
    expect(MAX_SUBDIVIDED_FACES).toBe(MAX_GENERATED_MESH_FACES)
    expect(MAX_SUBDIVIDED_CORNERS).toBe(MAX_GENERATED_MESH_CORNERS)
  })

  it('exports a subdivided solid box to GLB with triangulated positions', async () => {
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
    vi.stubGlobal('FileReader', TestFileReader)
    const box = createPrimitivePart({
      id: 'part-box',
      name: 'Box',
      kind: 'box',
      transform: createIdentityTransform(),
    })
    const doc = createProject({ id: 'project-m02-glb', name: 'M02 glb', parts: [box] })
    const { session, api } = setup(doc)
    expect(api.execute(batchOf([subdivide({ partId: 'part-box', segments: 8 })])).ok).toBe(true)

    const bytes = new Uint8Array(await exportProjectGlb(session.document))
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    expect(view.getUint32(0, true)).toBe(0x46546c67)
    const jsonLen = view.getUint32(12, true)
    const json = JSON.parse(
      new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)).replace(/\0+$/u, ''),
    ) as {
      materials?: Array<Record<string, unknown>>
      meshes?: Array<{ primitives: Array<Record<string, any>> }>
      accessors?: Array<{ count: number; bufferView: number }>
    }
    const prims = (json.meshes ?? []).flatMap((m) => m.primitives)
    const positionCount = prims.reduce((sum, prim) => {
      const accessor = json.accessors![prim.attributes.POSITION as number]
      return sum + accessor.count
    }, 0)
    // 32 wall quads + 2 cap quads triangulate to 68 triangles, 3 verts each.
    expect(positionCount).toBe(204)
    console.log(`demo M02 GLB: primitives=${prims.length} positions=${positionCount}`)
    vi.unstubAllGlobals()
  })
})

// --- Preview (renderScene with previewBatch): trimmed stub renderer. ---
class StubRenderer {
  readonly partIds = new Set<string>()
  outputColorSpace = ''
  signature = 0

  setPixelRatio(): void {}
  setSize(): void {}
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}
  render(scene: THREE.Scene): void {
    scene.updateMatrixWorld(true)
    let signature = 0
    scene.traverse((object) => {
      if (object instanceof THREE.Mesh && typeof object.userData.partId === 'string') {
        this.partIds.add(object.userData.partId)
      }
      if (!(object instanceof THREE.Mesh)) return
      const materials = Array.isArray(object.material) ? object.material : [object.material]
      for (const candidate of materials) {
        const color = (candidate as THREE.ShaderMaterial).uniforms?.uColor?.value as THREE.Color | undefined
        signature = (signature * 31 + Math.round((color?.r ?? 0) * 255)) % 251
      }
    })
    this.signature = signature
  }
  readRenderTargetPixels(
    _target: unknown,
    _x: number,
    _y: number,
    _width: number,
    _height: number,
    out: Uint8Array,
  ): void {
    for (let pixel = 0; pixel < _width * _height; pixel += 1) {
      const offset = pixel * 4
      out[offset] = this.signature
      out[offset + 1] = 40
      out[offset + 2] = 80
      out[offset + 3] = 255
    }
  }
  dispose(): void {}
  forceContextLoss(): void {}
}

describe('subdivide-part preview (M02 audit)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('previews without touching the session, commits with its digest once', async () => {
    const { session, start } = setup()
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
        return {}
      },
    })
    const renderer = new StubRenderer()
    const api = createLiveEditorApi({
      session,
      renderOptions: {
        rendererFactory: () => renderer as unknown as THREE.WebGLRenderer,
      },
    })
    const preview = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      previewBatch: batchOf([subdivide()]),
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(renderer.partIds.has('part-rail')).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    const mismatch = api.execute({
      ...batchOf([subdivide({ segments: 4 })]),
      previewDigest: preview.previewDigest,
    })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(start)

    const committed = api.execute({ ...batchOf([subdivide()]), previewDigest: preview.previewDigest })
    expect(committed.ok).toBe(true)
    expect(partOf(session).mesh.vertices).toHaveLength(36)
  })
})
