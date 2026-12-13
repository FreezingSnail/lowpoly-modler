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
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createLiveEditorApi } from './liveEditorApi'
import { validateEditBatch } from './editDsl'
import {
  BRIDGE_LOOPS_DECLARATION,
  MAX_BRIDGE_LOOP,
  MIN_BRIDGE_LOOP,
} from './editBatchDeclarations'
import {
  MAX_BRIDGED_CORNERS,
  MAX_BRIDGED_FACES,
  MAX_BRIDGED_VERTICES,
  MAX_BRIDGE_LOOP as PURE_MAX,
  MIN_BRIDGE_LOOP as PURE_MIN,
} from '../editor/procedural/bridgeLoops'
import { MAX_GENERATED_MESH_CORNERS, MAX_GENERATED_MESH_FACES, MAX_GENERATED_MESH_VERTICES } from '../editor/generatedMesh'

type Session = EditorSession

function tubeTexture(): TextureRecord {
  return {
    id: 'img-tex',
    ownerPartId: 'part-tube',
    width: 64,
    height: 64,
    pixels: new Uint8Array(64 * 64 * 4).fill(255),
    kind: 'imported',
    source: { name: 'tube.png', uri: null, mimeType: 'image/png', width: 64, height: 64, wrap: 'clamp' },
  }
}

function solidFace(id: string, vertexIds: string[]): Face {
  return {
    id,
    vertexIds,
    baseColor: [160, 140, 120, 255] as Rgba,
    textureId: null,
    slot: null,
    uvs: null,
  } as Face
}

/**
 * Two open square rims in one part: face-a (mapped) walks ring A
 * [a0,a1,a2,a3] at y=0; face-b walks ring B reversed [b0,b3,b2,b1]
 * at y=3, so the demo loops traverse in opposite senses.
 */
function tubeDocument(over: { b0?: [number, number, number] } = {}) {
  const b0 = over.b0 ?? [0, 3, 0]
  const vertices = [
    { id: 'a0', position: { x: 0, y: 0, z: 0 } },
    { id: 'a1', position: { x: 2, y: 0, z: 0 } },
    { id: 'a2', position: { x: 2, y: 0, z: 2 } },
    { id: 'a3', position: { x: 0, y: 0, z: 2 } },
    { id: 'b0', position: { x: b0[0], y: b0[1], z: b0[2] } },
    { id: 'b1', position: { x: 2, y: 3, z: 0 } },
    { id: 'b2', position: { x: 2, y: 3, z: 2 } },
    { id: 'b3', position: { x: 0, y: 3, z: 2 } },
  ]
  const faceA: Face = {
    ...solidFace('face-a', ['a0', 'a1', 'a2', 'a3']),
    textureId: 'img-tex',
    slot: 0,
    uvs: [{ u: 0, v: 0 }, { u: 1, v: 0 }, { u: 1, v: 1 }, { u: 0, v: 1 }],
  }
  const faces = [faceA, solidFace('face-b', ['b0', 'b3', 'b2', 'b1'])]
  const part = createPart({ id: 'part-tube', name: 'Tube', mesh: { vertices, faces } })
  return createProject({
    id: 'project-m08',
    name: 'M08',
    parts: [part],
    textures: [tubeTexture()],
  })
}

/** Rim part padded with disjoint filler triangles past the face cap. */
function bigTubeDocument() {
  const base = tubeDocument()
  const part = base.parts[0]
  const vertices = [...part.mesh.vertices]
  const faces = [...part.mesh.faces]
  for (let i = 0; i < 4093; i += 1) {
    vertices.push(
      { id: `t${i}-0`, position: { x: 10 + i * 3, y: 0, z: 0 } },
      { id: `t${i}-1`, position: { x: 11 + i * 3, y: 0, z: 0 } },
      { id: `t${i}-2`, position: { x: 10 + i * 3, y: 1, z: 0 } },
    )
    faces.push(solidFace(`tri-${i}`, [`t${i}-0`, `t${i}-1`, `t${i}-2`]))
  }
  const big = createPart({ id: 'part-tube', name: 'Tube', mesh: { vertices, faces } })
  return createProject({ id: 'project-m08-big', name: 'M08 big', parts: [big], textures: [tubeTexture()] })
}

function setup(doc = tubeDocument(), lockedPartIds: string[] = []) {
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

const bridge = (over: Record<string, unknown> = {}) => ({
  type: 'bridge-loops',
  partId: 'part-tube',
  loopA: ['a0', 'a1', 'a2', 'a3'],
  loopB: ['b0', 'b1', 'b2', 'b3'],
  ...over,
})

function partOf(session: Session, partId = 'part-tube') {
  return session.document.parts.find((candidate) => candidate.id === partId)!
}

function incidentCounts(session: Session): Map<string, number> {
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
  return counts
}

describe('bridge-loops (M08)', () => {
  it('demo: joins two open square rims, preserves mapped rim paint, undo recovers exact loops', () => {
    const { session, api } = setup()
    const beforeFaceA = partOf(session).mesh.faces[0]
    const beforeVertices = partOf(session).mesh.vertices

    const result = api.execute(batchOf([bridge()]))
    expect(result.ok).toBe(true)

    const after = partOf(session)
    expect(after.mesh.faces).toHaveLength(6)
    expect(after.mesh.vertices).toHaveLength(8)
    after.mesh.vertices.forEach((vertex, i) => expect(vertex).toBe(beforeVertices[i]))
    // Adjacent mapped face retained verbatim (paint preserved).
    expect(after.mesh.faces[0]).toBe(beforeFaceA)
    expect(after.mesh.faces[0].textureId).toBe('img-tex')
    // New side faces, in strip order.
    expect(after.mesh.faces.slice(2).map((f) => [f.id, f.vertexIds])).toEqual([
      ['a0-bridge-b0', ['a0', 'b0', 'b1', 'a1']],
      ['a1-bridge-b1', ['a1', 'b1', 'b2', 'a2']],
      ['a2-bridge-b2', ['a2', 'b2', 'b3', 'a3']],
      ['a3-bridge-b3', ['a3', 'b3', 'b0', 'a0']],
    ])
    for (const face of after.mesh.faces.slice(2)) {
      expect(face.textureId).toBeNull()
      expect(face.uvs).toBeNull()
    }
    // Untouched rim edges are now shared by exactly two faces; validate.
    const counts = incidentCounts(session)
    for (const key of ['a0|a1', 'a1|a2', 'a2|a3', 'a0|a3', 'b0|b1', 'b1|b2', 'b2|b3', 'b0|b3', 'a0|b0']) {
      expect(counts.get(key), key).toBe(2)
    }
    expect(validateProjectDocument(session.document)).toEqual([])

    if (result.ok) {
      expect(result.affected.partIds).toEqual(['part-tube'])
      expect(result.affected.faceIds).toEqual([
        'a0-bridge-b0', 'a1-bridge-b1', 'a2-bridge-b2', 'a3-bridge-b3',
      ])
      expect(result.affected.vertexIds ?? []).toEqual([])
    }
    console.log(
      `demo M08: rims 2f -> ${after.mesh.faces.length}f; side faces ${after.mesh.faces.slice(2).map((f) => f.id).join(',')}`,
    )

    expect(session.undo()).toBe(true)
    expect(partOf(session).mesh.faces).toHaveLength(2)
    const open = incidentCounts(session)
    for (const key of ['a0|a1', 'a1|a2', 'a2|a3', 'a0|a3', 'b0|b1', 'b1|b2', 'b2|b3', 'b0|b3']) {
      expect(open.get(key), key).toBe(1)
    }
    expect(session.redo()).toBe(true)
    expect(partOf(session).mesh.faces).toHaveLength(6)
  })

  it('honours an explicit baseColor on the bridge faces', () => {
    const { session, api } = setup()
    expect(api.execute(batchOf([bridge({ baseColor: [7, 8, 9, 255] })])).ok).toBe(true)
    for (const face of partOf(session).mesh.faces.slice(2)) {
      expect(face.baseColor).toEqual([7, 8, 9, 255])
    }
  })

  it('rejects malformed loop shapes at validation with stable codes', () => {
    expect(validateEditBatch(batchOf([bridge()]))).toEqual([])
    const missing: Record<string, unknown> = { ...bridge() }
    delete missing.loopB
    expect(
      validateEditBatch(batchOf([missing])).some((i) => i.code === 'missing-field' && i.field === 'loopB'),
    ).toBe(true)
    expect(
      validateEditBatch(batchOf([bridge({ loopA: ['a0', 'a1'] })])).some(
        (i) => i.code === 'invalid-vertex-ids' && i.field === 'loopA',
      ),
    ).toBe(true)
    const long = Array.from({ length: 33 }, (_, i) => `x${i}`)
    expect(
      validateEditBatch(batchOf([bridge({ loopA: long, loopB: long })])).some(
        (i) => i.code === 'invalid-vertex-ids' && i.field === 'loopA',
      ),
    ).toBe(true)
    expect(
      validateEditBatch(batchOf([bridge({ loopA: ['a0', 'a1', 'a2', 'a1'] })])).some(
        (i) => i.code === 'invalid-vertex-ids' && i.field === 'loopA',
      ),
    ).toBe(true)
    expect(
      validateEditBatch(batchOf([bridge({ loopB: ['b0', 'b1', 'b2'] })])).some(
        (i) => i.code === 'invalid-vertex-ids' && i.field === 'loopB',
      ),
    ).toBe(true)
    expect(
      validateEditBatch(batchOf([bridge({ loopA: ['a0', 'a1', 7, 'a3'] })])).some(
        (i) => i.code === 'invalid-id' && i.field === 'loopA',
      ),
    ).toBe(true)
    expect(
      validateEditBatch(batchOf([bridge({ extra: 1 })])).some((i) => i.code === 'unknown-field'),
    ).toBe(true)
    expect(
      validateEditBatch(batchOf([bridge({ baseColor: [1, 2, 300, 255] })])).some(
        (i) => i.code === 'invalid-color' && i.field === 'baseColor',
      ),
    ).toBe(true)
  })

  it('locked, unknown and stale targets reject atomically', () => {
    const locked = setup(tubeDocument(), ['part-tube'])
    expect(locked.api.execute(batchOf([bridge()])).ok).toBe(false)
    expect(locked.session.document).toBe(locked.start)

    const { session, api, start } = setup()
    const unknown = api.execute(batchOf([bridge({ partId: 'part-nope' })]))
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) {
      expect(unknown.issues).toContainEqual(expect.objectContaining({ code: 'unknown-part' }))
    }
    const stale = api.execute({ ...batchOf([bridge()]), baseRevision: 99 })
    expect(stale.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects wrong direction, unknown vertices and collapsed strips at planning', () => {
    const wrong = setup()
    const wrongResult = wrong.api.execute(batchOf([bridge({ loopB: ['b0', 'b3', 'b2', 'b1'] })]))
    expect(wrongResult.ok).toBe(false)
    if (!wrongResult.ok) {
      expect(wrongResult.issues).toContainEqual(
        expect.objectContaining({ code: 'unsupported-geometry', field: 'loopB' }),
      )
    }
    expect(wrong.session.document).toBe(wrong.start)

    const unknownVertex = setup()
    const unknownResult = unknownVertex.api.execute(
      batchOf([bridge({ loopA: ['a0', 'a1', 'nope', 'a3'] })]),
    )
    expect(unknownResult.ok).toBe(false)
    if (!unknownResult.ok) {
      expect(unknownResult.issues).toContainEqual(
        expect.objectContaining({ code: 'unsupported-geometry', field: 'loopA' }),
      )
    }
    expect(unknownVertex.session.document).toBe(unknownVertex.start)

    const collapsed = setup(tubeDocument({ b0: [0, 0, 0] }))
    const collapsedResult = collapsed.api.execute(batchOf([bridge()]))
    expect(collapsedResult.ok).toBe(false)
    if (!collapsedResult.ok) {
      expect(collapsedResult.issues).toContainEqual(
        expect.objectContaining({ code: 'collapsed-geometry' }),
      )
    }
    expect(collapsed.session.document).toBe(collapsed.start)
  })

  it('rolls back the whole batch when a later bridge rejects (loops closed by the first)', () => {
    const { session, api, start } = setup()
    const result = api.execute(batchOf([bridge(), bridge()]))
    expect(result.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)

    const mixed = api.execute(batchOf([
      { type: 'transform-part', partId: 'part-tube', position: { x: 5, y: 0, z: 0 } },
      bridge({ loopB: ['b0', 'b3', 'b2', 'b1'] }),
    ]))
    expect(mixed.ok).toBe(false)
    expect(session.document).toBe(start)
  })

  it('preflights the mesh corner/face budget on loopA before building', () => {
    const big = setup(bigTubeDocument())
    const result = big.api.execute(batchOf([bridge()]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: 'expansion-budget-exceeded', field: 'loopA' }),
      )
    }
    expect(big.session.document).toBe(big.start)
    expect(big.session.canUndo).toBe(false)
  })

  it('declaration pins loop bounds equal to the pure module and mesh caps', () => {
    expect(MIN_BRIDGE_LOOP).toBe(PURE_MIN)
    expect(MAX_BRIDGE_LOOP).toBe(PURE_MAX)
    expect(BRIDGE_LOOPS_DECLARATION.schemaName).toBe('bridgeLoops')
    const fields = new Map(BRIDGE_LOOPS_DECLARATION.fields.map((f) => [f.name, f]))
    expect(fields.get('loopA')).toMatchObject({ required: true, kind: 'bridgeLoopIdList' })
    expect(fields.get('loopB')).toMatchObject({ required: true, kind: 'bridgeLoopIdList' })
    expect(fields.get('baseColor')).toMatchObject({ required: false, kind: 'color' })
    expect(MAX_BRIDGED_VERTICES).toBe(MAX_GENERATED_MESH_VERTICES)
    expect(MAX_BRIDGED_FACES).toBe(MAX_GENERATED_MESH_FACES)
    expect(MAX_BRIDGED_CORNERS).toBe(MAX_GENERATED_MESH_CORNERS)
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
  clear(): void {}
  setRenderTarget(): void {}
  render(scene: THREE.Scene): void {
    scene.updateMatrixWorld(true)
    scene.traverse((object) => {
      if (object instanceof THREE.Mesh && typeof object.userData.partId === 'string') {
        this.partIds.add(object.userData.partId)
      }
      if (!(object instanceof THREE.Mesh)) return
      const materials = Array.isArray(object.material) ? object.material : [object.material]
      for (const candidate of materials) {
        const color = (candidate as THREE.ShaderMaterial).uniforms?.uColor?.value as THREE.Color | undefined
        signatureSafe(this, color)
      }
    })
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

function signatureSafe(renderer: StubRenderer, color: THREE.Color | undefined): void {
  renderer.signature = (renderer.signature * 31 + Math.round((color?.r ?? 0) * 255)) % 251
}

describe('bridge-loops preview (M08 audit)', () => {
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
      previewBatch: batchOf([bridge()]),
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(renderer.partIds.has('part-tube')).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    const mismatch = api.execute({
      ...batchOf([bridge({ baseColor: [1, 1, 1, 255] })]),
      previewDigest: preview.previewDigest,
    })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(start)

    const committed = api.execute({ ...batchOf([bridge()]), previewDigest: preview.previewDigest })
    expect(committed.ok).toBe(true)
    expect(partOf(session).mesh.faces).toHaveLength(6)
  })
})
