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
import { createIdentityTransform } from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createLiveEditorApi } from './liveEditorApi'
import { validateEditBatch } from './editDsl'
import { SHELL_PART_DECLARATION } from './editBatchDeclarations'
import {
  MAX_SHELLED_CORNERS,
  MAX_SHELLED_FACES,
  MAX_SHELLED_VERTICES,
} from '../editor/procedural/shellPart'
import {
  MAX_GENERATED_MESH_CORNERS,
  MAX_GENERATED_MESH_FACES,
  MAX_GENERATED_MESH_VERTICES,
} from '../editor/generatedMesh'
import { exportProjectGlb } from '../export/exportGlb'

type Session = EditorSession

function solidFace(id: string, vertexIds: string[], extra: Record<string, unknown> = {}): Face {
  return {
    id,
    vertexIds,
    baseColor: [112, 128, 144, 255] as Rgba,
    textureId: null,
    slot: null,
    uvs: null,
    ...extra,
  } as Face
}

const SLATE = { id: 'mat-slate', name: 'Slate', color: [112, 128, 144, 255] as Rgba }

/** Flat 2x1 plate in z=0, one solid material-bound quad face. */
function plateDocument() {
  const vertices = [
    { id: 'v0', position: { x: 0, y: 0, z: 0 } },
    { id: 'v1', position: { x: 2, y: 0, z: 0 } },
    { id: 'v2', position: { x: 2, y: 1, z: 0 } },
    { id: 'v3', position: { x: 0, y: 1, z: 0 } },
  ]
  const faces = [solidFace('face-plate', ['v0', 'v1', 'v2', 'v3'], { materialId: 'mat-slate' })]
  const part = createPart({ id: 'part-plate', name: 'Plate', mesh: { vertices, faces } })
  return createProject({
    id: 'project-m06',
    name: 'M06',
    parts: [part],
    materials: [SLATE],
  })
}

/** Rectangle triangulated as a fan around a centre vertex. */
function triPanelDocument() {
  const vertices = [
    { id: 'v0', position: { x: 0, y: 0, z: 0 } },
    { id: 'v1', position: { x: 2, y: 0, z: 0 } },
    { id: 'v2', position: { x: 2, y: 1, z: 0 } },
    { id: 'v3', position: { x: 0, y: 1, z: 0 } },
    { id: 'v4', position: { x: 1, y: 0.5, z: 0 } },
  ]
  const faces = [
    solidFace('t0', ['v0', 'v1', 'v4']),
    solidFace('t1', ['v1', 'v2', 'v4']),
    solidFace('t2', ['v2', 'v3', 'v4']),
    solidFace('t3', ['v3', 'v0', 'v4']),
  ]
  const part = createPart({ id: 'part-panel', name: 'Panel', mesh: { vertices, faces } })
  return createProject({ id: 'project-m06-tri', name: 'M06 tri', parts: [part] })
}

function mappedPlateDocument() {
  const doc = plateDocument()
  const part = doc.parts[0]
  const texture: TextureRecord = {
    id: 'img-tex',
    ownerPartId: 'part-plate',
    width: 64,
    height: 64,
    pixels: new Uint8Array(64 * 64 * 4).fill(255),
    kind: 'imported',
    source: {
      name: 'plate.png',
      uri: null,
      mimeType: 'image/png',
      width: 64,
      height: 64,
      wrap: 'clamp',
    },
  }
  const mapped = {
    ...part.mesh.faces[0],
    textureId: 'img-tex',
    slot: 0,
    uvs: [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 1, v: 1 },
      { u: 0, v: 1 },
    ],
  }
  const nextPart = {
    ...part,
    mesh: { ...part.mesh, faces: [mapped as Face] },
  }
  return createProject({
    id: 'project-m06-mapped',
    name: 'M06 mapped',
    parts: [nextPart],
    textures: [texture],
    materials: [SLATE],
  })
}

function concavePlatePart(partId: string) {
  const pts: Array<[number, number]> = [
    [0, 0],
    [2, 0],
    [2, 1],
    [1, 1],
    [1, 2],
    [0, 2],
  ]
  const vertices = pts.map(([x, y], i) => ({
    id: `${partId}-v${i}`,
    position: { x, y, z: 0 },
  }))
  const faces = [solidFace(`${partId}-face-l`, pts.map((_, i) => `${partId}-v${i}`))]
  return createPart({ id: partId, name: 'L plate', mesh: { vertices, faces } })
}

/** nx*ny quad grid plate part in z=0. */
function gridPlatePart(partId: string, nx: number, ny: number) {
  const vertices: Array<{ id: string; position: { x: number; y: number; z: number } }> = []
  for (let r = 0; r <= ny; r += 1) {
    for (let c = 0; c <= nx; c += 1) {
      vertices.push({ id: `${partId}-v-${r}-${c}`, position: { x: c, y: r, z: 0 } })
    }
  }
  const at = (r: number, c: number) => `${partId}-v-${r}-${c}`
  const faces: Face[] = []
  for (let r = 0; r < ny; r += 1) {
    for (let c = 0; c < nx; c += 1) {
      faces.push(solidFace(`${partId}-f-${r}-${c}`, [at(r, c), at(r, c + 1), at(r + 1, c + 1), at(r + 1, c)]))
    }
  }
  return createPart({ id: partId, name: partId, mesh: { vertices, faces } })
}

function setup(doc = plateDocument(), lockedPartIds: string[] = []) {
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

const shell = (over: Record<string, unknown> = {}) => ({
  type: 'shell-part',
  partId: 'part-plate',
  thickness: 0.25,
  ...over,
})

function partOf(session: Session, partId = 'part-plate') {
  return session.document.parts.find((candidate) => candidate.id === partId)!
}

function faceOf(session: Session, faceId: string, partId = 'part-plate') {
  return partOf(session, partId).mesh.faces.find((face) => face.id === faceId)!
}

function closedEdges(session: Session, partId = 'part-plate'): boolean {
  const counts = new Map<string, number>()
  for (const face of partOf(session, partId).mesh.faces) {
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

function signedVolume(session: Session, partId = 'part-plate'): number {
  const part = partOf(session, partId)
  const byId = new Map(part.mesh.vertices.map((v) => [v.id, v.position] as const))
  let volume = 0
  for (const face of part.mesh.faces) {
    const loop = face.vertexIds.map((id) => byId.get(id)!)
    for (let i = 1; i + 1 < loop.length; i += 1) {
      const p = loop[0]
      const q = loop[i]
      const r = loop[i + 1]
      volume +=
        (p.x * (q.y * r.z - q.z * r.y) +
          p.y * (q.z * r.x - q.x * r.z) +
          p.z * (q.x * r.y - q.y * r.x)) /
        6
    }
  }
  return volume
}

describe('shell-part (M06)', () => {
  it('demo: flat plate given thickness closes its perimeter, one undo', () => {
    const { session, api } = setup()
    const before = partOf(session)
    const beforeFace = before.mesh.faces[0]

    const result = api.execute(batchOf([shell()]))
    expect(result.ok).toBe(true)

    const after = partOf(session)
    expect(after.mesh.vertices).toHaveLength(8)
    expect(after.mesh.faces).toHaveLength(6)
    // Front face retained by reference and originals first.
    expect(after.mesh.faces[0]).toBe(beforeFace)
    for (let i = 0; i < 4; i += 1) expect(after.mesh.vertices[i]).toBe(before.mesh.vertices[i])
    // Inner copy sits inward (-Z), one vertex per original.
    const innerVertices = after.mesh.vertices.slice(4)
    expect(innerVertices.map((v) => v.id)).toEqual(['v0-shell', 'v1-shell', 'v2-shell', 'v3-shell'])
    for (const vertex of innerVertices) expect(vertex.position.z).toBe(-0.25)
    // Inner face reversed, appearance copied; rim bridges only the perimeter.
    const inner = faceOf(session, 'face-plate-shell')
    expect(inner.vertexIds).toEqual(['v0-shell', 'v3-shell', 'v2-shell', 'v1-shell'])
    expect(inner.materialId).toBe('mat-slate')
    const rimIds = after.mesh.faces.slice(2).map((f) => f.id)
    expect(rimIds).toEqual(['v0-shell-v1', 'v1-shell-v2', 'v2-shell-v3', 'v3-shell-v0'])
    expect(faceOf(session, 'v0-shell-v1').vertexIds).toEqual(['v0', 'v0-shell', 'v1-shell', 'v1'])
    // No internal wall: every edge incident to exactly two faces.
    expect(closedEdges(session)).toBe(true)
    expect(signedVolume(session)).toBeCloseTo(2 * 0.25, 9)
    expect(validateProjectDocument(session.document)).toEqual([])

    if (result.ok) {
      expect(result.affected.partIds).toEqual(['part-plate'])
      expect(result.affected.vertexIds).toEqual(['v0-shell', 'v1-shell', 'v2-shell', 'v3-shell'])
      expect(result.affected.faceIds).toEqual(['face-plate-shell', ...rimIds])
    }

    console.log(
      `demo M06: plate 4v/1f -> ${after.mesh.vertices.length}v/${after.mesh.faces.length}f; ` +
        `closed perimeter volume=${signedVolume(session)}`,
    )

    expect(session.undo()).toBe(true)
    expect(partOf(session).mesh.vertices).toHaveLength(4)
    expect(partOf(session).mesh.faces).toHaveLength(1)
    expect(session.canUndo).toBe(false)
  })

  it('shells a triangulated panel with positive signed volume', () => {
    const { session, api } = setup(triPanelDocument())
    const result = api.execute(batchOf([shell({ partId: 'part-panel', thickness: 0.4 })]))
    expect(result.ok).toBe(true)
    const part = partOf(session, 'part-panel')
    expect(part.mesh.vertices).toHaveLength(10)
    expect(part.mesh.faces).toHaveLength(12)
    expect(closedEdges(session, 'part-panel')).toBe(true)
    expect(signedVolume(session, 'part-panel')).toBeCloseTo(2 * 0.4, 9)
    // Centre inner vertex shared by all four inner triangles (no gaps).
    expect(part.mesh.faces.filter((f) => f.vertexIds.includes('v4-shell'))).toHaveLength(4)
  })

  it('shells a plate created earlier in the same batch', () => {
    const doc = createProject({ id: 'project-m06-empty', name: 'M06 empty', parts: [] })
    const { session, api } = setup(doc)
    const result = api.execute(
      batchOf([
        {
          type: 'add-mesh',
          partId: 'part-made',
          name: 'Made',
          position: { x: 0, y: 0, z: 0 },
          vertices: [
            [0, 0, 0],
            [2, 0, 0],
            [2, 1, 0],
            [0, 1, 0],
          ],
          faces: [{ indices: [0, 1, 2, 3], baseColor: [10, 20, 30, 255] }],
        },
        shell({ partId: 'part-made', thickness: 0.5 }),
      ]),
    )
    expect(result.ok).toBe(true)
    const part = partOf(session, 'part-made')
    expect(part.mesh.vertices).toHaveLength(8)
    expect(part.mesh.faces).toHaveLength(6)
    expect(closedEdges(session, 'part-made')).toBe(true)
    expect(signedVolume(session, 'part-made')).toBeCloseTo(1, 9)
  })

  it('rejects invalid thickness at validation with stable codes', () => {
    for (const thickness of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '0.5']) {
      const issues = validateEditBatch(batchOf([shell({ thickness })]))
      expect(
        issues.some((i) => i.code === 'invalid-thickness' && i.field === 'thickness'),
        String(thickness),
      ).toBe(true)
    }
    const missing: Record<string, unknown> = { ...shell() }
    delete missing.thickness
    expect(
      validateEditBatch(batchOf([missing])).some(
        (i) => i.code === 'missing-field' && i.field === 'thickness',
      ),
    ).toBe(true)
    expect(
      validateEditBatch(batchOf([shell({ extra: 1 })])).some(
        (i) => i.code === 'unknown-field' && i.field === 'extra',
      ),
    ).toBe(true)
    expect(validateEditBatch(batchOf([shell({ thickness: 0.001 })]))).toEqual([])
  })

  it('locked, unknown and stale targets reject atomically', () => {
    const locked = setup(plateDocument(), ['part-plate'])
    expect(locked.api.execute(batchOf([shell()])).ok).toBe(false)
    expect(locked.session.document).toBe(locked.start)

    const { session, api, start } = setup()
    const unknown = api.execute(batchOf([shell({ partId: 'part-nope' })]))
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) {
      expect(unknown.issues).toContainEqual(expect.objectContaining({ code: 'unknown-part' }))
    }
    const stale = api.execute({ ...batchOf([shell()]), baseRevision: 99 })
    expect(stale.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects mapped, nonplanar and concave sheets atomically', () => {
    const mapped = setup(mappedPlateDocument())
    const mappedResult = mapped.api.execute(batchOf([shell()]))
    expect(mappedResult.ok).toBe(false)
    if (!mappedResult.ok) {
      expect(mappedResult.issues).toContainEqual(
        expect.objectContaining({ code: 'unsupported-geometry', field: 'partId' }),
      )
    }
    expect(mapped.session.document).toBe(mapped.start)

    const doc = plateDocument()
    const warped = {
      ...doc.parts[0],
      mesh: {
        ...doc.parts[0].mesh,
        vertices: doc.parts[0].mesh.vertices.map((v, i) =>
          i === 3 ? { ...v, position: { ...v.position, z: 0.5 } } : v,
        ),
      },
    }
    const warpedDoc = createProject({
      id: 'project-m06-warped',
      name: 'M06 warped',
      parts: [warped],
      materials: [SLATE],
    })
    const warpedSetup = setup(warpedDoc)
    expect(warpedSetup.api.execute(batchOf([shell()])).ok).toBe(false)
    expect(warpedSetup.session.document).toBe(warpedDoc)

    const concave = concavePlatePart('part-l')
    const concaveDoc = createProject({
      id: 'project-m06-l',
      name: 'M06 L',
      parts: [concave],
    })
    const concaveSetup = setup(concaveDoc)
    const concaveResult = concaveSetup.api.execute(
      batchOf([shell({ partId: 'part-l' })]),
    )
    expect(concaveResult.ok).toBe(false)
    if (!concaveResult.ok) {
      expect(concaveResult.issues).toContainEqual(
        expect.objectContaining({ code: 'unsupported-geometry', field: 'partId' }),
      )
    }
    expect(concaveSetup.session.document).toBe(concaveDoc)
  })

  it('rejects closed solids (a box has no boundary to bridge)', () => {
    const box = createPrimitivePart({
      id: 'part-box',
      name: 'Box',
      kind: 'box',
      transform: createIdentityTransform(),
    })
    const doc = createProject({ id: 'project-m06-box', name: 'M06 box', parts: [box] })
    const { session, api } = setup(doc)
    expect(api.execute(batchOf([shell({ partId: 'part-box' })])).ok).toBe(false)
    expect(session.document).toBe(doc)
  })

  it('rolls back the whole batch when a later shell rejects', () => {
    const plate = plateDocument().parts[0]
    const concave = concavePlatePart('part-l')
    const doc = createProject({
      id: 'project-m06-mix',
      name: 'M06 mix',
      parts: [plate, concave],
      materials: [SLATE],
    })
    const { session, api } = setup(doc)
    const result = api.execute(
      batchOf([
        { type: 'transform-part', partId: 'part-plate', position: { x: 5, y: 0, z: 0 } },
        shell({ partId: 'part-l' }),
      ]),
    )
    expect(result.ok).toBe(false)
    expect(session.document).toBe(doc)
    expect(session.canUndo).toBe(false)
  })

  it('preflights caps: per-mesh replacement cap and batch ledger', () => {
    // 64x32 grid: 2145v/2048f -> shell faces 4352 > 4096 cap.
    const big = gridPlatePart('part-big', 64, 32)
    const bigDoc = createProject({ id: 'project-m06-big', name: 'M06 big', parts: [big] })
    const bigSetup = setup(bigDoc)
    const overMesh = bigSetup.api.execute(
      batchOf([shell({ partId: 'part-big', thickness: 0.1 })]),
    )
    expect(overMesh.ok).toBe(false)
    if (!overMesh.ok) {
      expect(overMesh.issues).toContainEqual(
        expect.objectContaining({ code: 'expansion-budget-exceeded', field: 'thickness' }),
      )
    }
    expect(bigSetup.session.document).toBe(bigDoc)

    // Eight 32x32 plates: each adds 1152 faces; the batch cap 8192 is
    // exceeded on the 8th (7*1152=8064 fits, +1152 does not).
    const parts = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => gridPlatePart(`part-g${i}`, 32, 32))
    const ledgerDoc = createProject({ id: 'project-m06-ledger', name: 'M06 ledger', parts })
    const ledgerSetup = setup(ledgerDoc)
    const overBatch = ledgerSetup.api.execute(
      batchOf(parts.map((p) => shell({ partId: p.id, thickness: 0.1 }))),
    )
    expect(overBatch.ok).toBe(false)
    if (!overBatch.ok) {
      expect(overBatch.issues).toContainEqual(
        expect.objectContaining({ code: 'expansion-budget-exceeded', field: 'thickness' }),
      )
    }
    expect(ledgerSetup.session.document).toBe(ledgerDoc)
    expect(ledgerSetup.session.canUndo).toBe(false)
  })

  it('declaration pins the shellPart schema name and mesh caps', () => {
    expect(SHELL_PART_DECLARATION.schemaName).toBe('shellPart')
    const fields = new Map(SHELL_PART_DECLARATION.fields.map((f) => [f.name, f]))
    expect(fields.get('partId')).toMatchObject({ required: true })
    expect(fields.get('thickness')).toMatchObject({ required: true, kind: 'number' })
    expect(MAX_SHELLED_VERTICES).toBe(MAX_GENERATED_MESH_VERTICES)
    expect(MAX_SHELLED_FACES).toBe(MAX_GENERATED_MESH_FACES)
    expect(MAX_SHELLED_CORNERS).toBe(MAX_GENERATED_MESH_CORNERS)
  })

  it('exports a shelled plate to GLB with triangulated positions', async () => {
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
    const { session, api } = setup()
    expect(api.execute(batchOf([shell()])).ok).toBe(true)

    const bytes = new Uint8Array(await exportProjectGlb(session.document))
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    expect(view.getUint32(0, true)).toBe(0x46546c67)
    const jsonLen = view.getUint32(12, true)
    const json = JSON.parse(
      new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)).replace(/\0+$/u, ''),
    ) as {
      meshes?: Array<{ primitives: Array<Record<string, any>> }>
      accessors?: Array<{ count: number; bufferView: number }>
    }
    const prims = (json.meshes ?? []).flatMap((m) => m.primitives)
    const positionCount = prims.reduce((sum, prim) => {
      const accessor = json.accessors![prim.attributes.POSITION as number]
      return sum + accessor.count
    }, 0)
    // 6 quad faces (front, inner, 4 rim) triangulate to 12 triangles.
    expect(positionCount).toBe(36)
    console.log(`demo M06 GLB: primitives=${prims.length} positions=${positionCount}`)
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

describe('shell-part preview (M06 audit)', () => {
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
      previewBatch: batchOf([shell()]),
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(renderer.partIds.has('part-plate')).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    const mismatch = api.execute({
      ...batchOf([shell({ thickness: 0.5 })]),
      previewDigest: preview.previewDigest,
    })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(start)

    const committed = api.execute({ ...batchOf([shell()]), previewDigest: preview.previewDigest })
    expect(committed.ok).toBe(true)
    expect(partOf(session).mesh.vertices).toHaveLength(8)
    expect(partOf(session).mesh.faces).toHaveLength(6)
  })
})
