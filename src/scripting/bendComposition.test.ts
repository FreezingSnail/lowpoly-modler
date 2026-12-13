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
import { bendPointAlongArc } from '../scene/sceneMath'
import modelingExamples from '../../src-tauri/crates/modler-mcp/fixtures/modeling-examples.json'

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

/** Capped square rail along z (z=-2..2, x=+-1, y=+-halfHeight); wall-0 mapped. */
function railDocument(halfHeight = 0.5) {
  const ring = (y: number) => [
    [1, y],
    [-1, y],
    [-1, -y],
    [1, -y],
  ] as Array<[number, number]>
  const vertices = [-2, 2].flatMap((z, r) =>
    ring(halfHeight).map(([x, y], corner) => ({ id: `v${r}-${corner}`, position: { x, y, z } })),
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
    { ...solidFace('wall-1', ['v0-1', 'v0-2', 'v1-2', 'v1-1']), materialId: 'mat-red' },
    solidFace('wall-2', ['v0-2', 'v0-3', 'v1-3', 'v1-2']),
    solidFace('wall-3', ['v0-3', 'v0-0', 'v1-0', 'v1-3']),
    solidFace('cap-start', ['v0-0', 'v0-3', 'v0-2', 'v0-1']),
    solidFace('cap-end', ['v1-0', 'v1-1', 'v1-2', 'v1-3']),
  ]
  const part = createPart({ id: 'part-rail', name: 'Rail', mesh: { vertices, faces } })
  return createProject({
    id: 'project-s06',
    name: 'S06',
    parts: [part],
    textures: [railTexture()],
    materials: [{ id: 'mat-red', name: 'Red', color: [200, 30, 90, 255] as Rgba }],
  })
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

const bend = (over: Record<string, unknown> = {}) => ({
  type: 'bend-part',
  partId: 'part-rail',
  axis: 'z',
  transverseAxis: 'y',
  angleDegrees: 30,
  ...over,
})

function partOf(session: EditorSession, partId = 'part-rail') {
  return session.document.parts.find((candidate) => candidate.id === partId)!
}

function vertexOf(session: EditorSession, id: string, partId = 'part-rail') {
  return partOf(session, partId).mesh.vertices.find((v) => v.id === id)!
}

/** Ring k (0..8) vertex ids on the mapped rail: ends are originals, cuts are sub-k. */
function ringIds(k: number): string[] {
  if (k === 0) return [0, 1, 2, 3].map((c) => `v0-${c}`)
  if (k === 8) return [0, 1, 2, 3].map((c) => `v1-${c}`)
  return [0, 1, 2, 3].map((c) => `v0-${c}-sub-${k}`)
}

/** Analytic bent ring-centre for the rail: axial z, transverse y, centre x=0. */
function analyticCentre(s: number, angleDegrees: number) {
  const theta = (angleDegrees * Math.PI) / 180
  const extent = 4
  const radius = extent / Math.abs(theta)
  const phi = (theta * s) / extent
  return { x: 0, y: -radius + radius * Math.cos(phi), z: radius * Math.sin(phi), radius }
}

function ringCentre(session: EditorSession, k: number) {
  const pts = ringIds(k).map((id) => vertexOf(session, id).position)
  return {
    x: pts.reduce((a, p) => a + p.x, 0) / pts.length,
    y: pts.reduce((a, p) => a + p.y, 0) / pts.length,
    z: pts.reduce((a, p) => a + p.z, 0) / pts.length,
  }
}

function recipeExample() {
  const registry = modelingExamples as unknown as {
    examples: Array<{ name: string; title: string; description: string; commands: Array<Record<string, unknown>> }>
  }
  return registry.examples.find((entry) => entry.name === 'subdivide-bend-rail')
}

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

function stubCanvas(): void {
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
      return {}
    },
  })
}

describe('subdivide+bend composition (S06)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('demo: named add-part -> subdivide-part -> bend-part recipe builds a segmented curved box in one batch, one undo', () => {
    const example = recipeExample()
    expect(example).toBeDefined()
    const commands = example!.commands
    expect(commands.map((c) => c.type)).toEqual(['add-part', 'subdivide-part', 'bend-part'])
    const add = commands[0] as Record<string, unknown>
    const sub = commands[1] as Record<string, unknown>
    const bnd = commands[2] as Record<string, unknown>
    expect(add.partId).toBe('example-rail')
    expect(sub).toMatchObject({ partId: 'example-rail', axis: 'x', segments: 8 })
    expect(bnd).toMatchObject({ partId: 'example-rail', axis: 'x', transverseAxis: 'y', angleDegrees: 60 })

    const doc = createProject({ id: 'project-s06-recipe', name: 'S06 recipe', parts: [] })
    const { session, api } = setup(doc)
    const result = api.execute(batchOf(commands))
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.affected.partIds).toEqual(['example-rail'])

    const part = partOf(session, 'example-rail')
    expect(part.mesh.vertices).toHaveLength(36)
    expect(part.mesh.faces).toHaveLength(34)
    expect(validateProjectDocument(session.document)).toEqual([])

    // Every analytic ring corner exists: unit box, axial x in [-.5,.5],
    // transverse y dv=+-.5, third axis z=+-.5, angle 60deg, R=1/|theta|.
    const theta = Math.PI / 3
    const radius = 1 / theta
    const vertices = part.mesh.vertices
    for (let k = 0; k <= 8; k += 1) {
      const s = -0.5 + k / 8
      const phi = (theta * s) / 1
      for (const dv of [-0.5, 0.5]) {
        for (const z of [-0.5, 0.5]) {
          const expected = {
            x: (radius + dv) * Math.sin(phi),
            y: -radius + (radius + dv) * Math.cos(phi),
            z,
          }
          const hit = vertices.some(
            (v) =>
              Math.abs(v.position.x - expected.x) < 1e-9 &&
              Math.abs(v.position.y - expected.y) < 1e-9 &&
              Math.abs(v.position.z - expected.z) < 1e-9,
          )
          expect(hit, `ring ${k} dv ${dv} z ${z}`).toBe(true)
        }
      }
    }
    console.log(
      `demo S06 recipe: example-rail ${part.mesh.vertices.length}v/${part.mesh.faces.length}f, ` +
      `9 analytic rings on R=${radius.toFixed(6)}`,
    )

    // Whole construction (add+subdivide+bend) undoes in ONE action.
    expect(session.undo()).toBe(true)
    expect(session.document.parts).toHaveLength(0)
    expect(session.canUndo).toBe(false)
    expect(session.redo()).toBe(true)
    expect(partOf(session, 'example-rail').mesh.vertices).toHaveLength(36)
  })

  it('bent ring centres match analytic arc values at every subdivided station', () => {
    const { session, api } = setup()
    const result = api.execute(batchOf([subdivide(), bend()]))
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.affected.partIds).toEqual(['part-rail'])

    for (let k = 0; k <= 8; k += 1) {
      const s = -2 + k * 0.5
      const expected = analyticCentre(s, 30)
      const centre = ringCentre(session, k)
      expect(centre.x, `ring ${k} x`).toBeCloseTo(expected.x, 9)
      expect(centre.y, `ring ${k} y`).toBeCloseTo(expected.y, 9)
      expect(centre.z, `ring ${k} z`).toBeCloseTo(expected.z, 9)
      // Centreline lies on the bend circle: centre (z=0, y=-R) in axial/transverse.
      const dist = Math.hypot(centre.z - 0, centre.y + expected.radius)
      expect(dist, `ring ${k} radius`).toBeCloseTo(expected.radius, 9)
    }

    // Visible curvature: the middle ring sags off the end-to-end chord by
    // R*(1-cos(theta/2)) ~ 0.26 -- the unsubdivided box has no such station.
    const mid = ringCentre(session, 4)
    const startC = analyticCentre(-2, 30)
    const endC = analyticCentre(2, 30)
    const chordMidY = (startC.y + endC.y) / 2
    expect(Math.abs(mid.y - chordMidY)).toBeGreaterThan(0.2)
    expect(Math.abs(mid.y - chordMidY)).toBeCloseTo(
      expectedRadius(30) * (1 - Math.cos(Math.PI / 12)),
      9,
    )

    const plain = setup()
    expect(plain.api.execute(batchOf([bend()])).ok).toBe(true)
    expect(partOf(plain.session).mesh.vertices).toHaveLength(8)
    // No vertex sits on the analytic middle ring of the segmented arc.
    const analyticMid = analyticCentre(0, 30)
    const nearMid = partOf(plain.session).mesh.vertices.filter(
      (v) => Math.abs(v.position.z - analyticMid.z) < 1e-9 && Math.abs(v.position.y) < 0.75 && Math.abs(v.position.x) < 1.5,
    )
    // The plain bent box only carries its two end rings (z near +-bent ends).
    expect(partOf(plain.session).mesh.vertices.every((v) => Math.abs(v.position.z) > 1)).toBe(true)
    expect(nearMid).toHaveLength(0)
  })

  it('signed curvature: pure arc mirrors axially with sign; planner applies positive and rejects the inverting negative', () => {
    // Pure shared arc math (current centre convention, unchanged by S06):
    // signed angle flips the axial component, transverse arch is even.
    const specFor = (angleDegrees: number) => ({
      axis: 'z' as const,
      transverseAxis: 'y' as const,
      axialMin: -2,
      axialMax: 2,
      transverseCenter: 0,
      radius: 4 / Math.abs((angleDegrees * Math.PI) / 180),
      angleRadians: (angleDegrees * Math.PI) / 180,
    })
    const end = { x: 1, y: 0.5, z: 2 }
    const posPoint = bendPointAlongArc(end, specFor(30))
    const negPoint = bendPointAlongArc(end, specFor(-30))
    const expectedPos = analyticCentre(2, 30)
    expect(posPoint.z).toBeCloseTo((expectedRadius(30) + 0.5) * Math.sin(Math.PI / 12), 9)
    expect(negPoint.z).toBeCloseTo(-posPoint.z, 9)
    expect(negPoint.y).toBeCloseTo(posPoint.y, 9)
    expect(posPoint.y).toBeCloseTo(-expectedRadius(30) + (expectedRadius(30) + 0.5) * Math.cos(Math.PI / 12), 9)
    expect(posPoint.x).toBe(1)
    expect(negPoint.x).toBe(1)

    // Planner path: positive applies at the analytic centres...
    const pos = setup()
    expect(pos.api.execute(batchOf([subdivide(), bend({ angleDegrees: 30 })])).ok).toBe(true)
    expect(ringCentre(pos.session, 8).z).toBeCloseTo(expectedPos.z, 9)
    expect(ringCentre(pos.session, 8).y).toBeCloseTo(expectedPos.y, 9)
    expect(ringCentre(pos.session, 4).y).toBeCloseTo(0, 9)

    // ...while the current signed arc map is a reflection for negative
    // angles (axial Jacobian flips), so the existing Newell guard rejects
    // it as collapsed-geometry and the batch is atomic. S06 keeps the
    // current bend behaviour unchanged; this pins that guard outcome.
    const neg = setup()
    const negResult = neg.api.execute(batchOf([subdivide(), bend({ angleDegrees: -30 })]))
    expect(negResult.ok).toBe(false)
    if (!negResult.ok) {
      expect(negResult.issues).toContainEqual(
        expect.objectContaining({ code: 'collapsed-geometry', field: 'angleDegrees' }),
      )
    }
    expect(neg.session.document).toBe(neg.start)
    expect(neg.session.canUndo).toBe(false)
  })

  it('zero-angle legacy behaviour: bend 0 after subdivide keeps subdivided positions; bend 0 alone is a no-op', () => {
    const subdivided = setup()
    expect(subdivided.api.execute(batchOf([subdivide()])).ok).toBe(true)
    const subPositions = partOf(subdivided.session).mesh.vertices.map((v) => ({ id: v.id, position: { ...v.position } }))
    const subUvs = partOf(subdivided.session).mesh.faces.map((f) => f.uvs)

    const zeroBend = setup()
    const result = zeroBend.api.execute(batchOf([subdivide(), bend({ angleDegrees: 0 })]))
    expect(result.ok).toBe(true)
    expect(partOf(zeroBend.session).mesh.vertices.map((v) => ({ id: v.id, position: v.position }))).toEqual(subPositions)
    expect(partOf(zeroBend.session).mesh.faces.map((f) => f.uvs)).toEqual(subUvs)

    const alone = setup()
    const start = alone.session.document
    const noop = alone.api.execute(batchOf([bend({ angleDegrees: 0 })]))
    expect(noop.ok).toBe(true)
    if (noop.ok) expect(noop.revision).toBe(0)
    expect(alone.session.document).toBe(start)
    expect(alone.session.canUndo).toBe(false)
  })

  it('zero-span bend is a no-op; invalid radius and bad angle reject atomically', () => {
    // Zero axial span along x: every vertex shares x=1.
    const flatVertices = [
      { id: 'a', position: { x: 1, y: -0.5, z: -0.5 } },
      { id: 'b', position: { x: 1, y: 0.5, z: -0.5 } },
      { id: 'c', position: { x: 1, y: 0.5, z: 0.5 } },
      { id: 'd', position: { x: 1, y: -0.5, z: 0.5 } },
    ]
    const flatPart = createPart({
      id: 'part-flat',
      name: 'Flat',
      mesh: { vertices: flatVertices, faces: [solidFace('f0', ['a', 'b', 'c', 'd'])] },
    })
    const flatDoc = createProject({ id: 'project-s06-flat', name: 'S06 flat', parts: [flatPart] })
    const flat = setup(flatDoc)
    const flatStart = flat.session.document
    const flatResult = flat.api.execute(batchOf([
      { type: 'bend-part', partId: 'part-flat', axis: 'x', transverseAxis: 'y', angleDegrees: 45 },
    ]))
    expect(flatResult.ok).toBe(true)
    if (flatResult.ok) expect(flatResult.revision).toBe(0)
    expect(flat.session.document).toBe(flatStart)

    // Invalid radius: transverse half-extent 3 exceeds R = 4/pi at 180deg.
    const fat = setup(railDocument(3))
    const fatStart = fat.session.document
    const folded = fat.api.execute(batchOf([bend({ angleDegrees: 180 })]))
    expect(folded.ok).toBe(false)
    if (!folded.ok) {
      expect(folded.issues).toContainEqual(
        expect.objectContaining({ code: 'collapsed-geometry', field: 'angleDegrees' }),
      )
    }
    expect(fat.session.document).toBe(fatStart)
    expect(fat.session.canUndo).toBe(false)

    // Angle past the current |angle| <= 180 limit (unchanged bend contract).
    expect(
      validateEditBatch(batchOf([bend({ angleDegrees: 181 })])).some(
        (i) => i.code === 'invalid-bend-angle' && i.field === 'angleDegrees',
      ),
    ).toBe(true)
  })

  it('UV retention and named targeting: bend preserves subdivided UVs/ids/materials; unknown and locked targets reject', () => {
    const subdivided = setup()
    expect(subdivided.api.execute(batchOf([subdivide()])).ok).toBe(true)
    const subFaces = partOf(subdivided.session).mesh.faces.map((f) => ({
      id: f.id,
      vertexIds: [...f.vertexIds],
      textureId: f.textureId,
      slot: f.slot,
      materialId: f.materialId,
      uvs: f.uvs,
    }))
    const subVertexIds = partOf(subdivided.session).mesh.vertices.map((v) => v.id)

    const bent = setup()
    const result = bent.api.execute(batchOf([subdivide(), bend()]))
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.affected.partIds).toEqual(['part-rail'])
    expect(partOf(bent.session).mesh.faces.map((f) => ({
      id: f.id,
      vertexIds: [...f.vertexIds],
      textureId: f.textureId,
      slot: f.slot,
      materialId: f.materialId,
      uvs: f.uvs,
    }))).toEqual(subFaces)
    expect(partOf(bent.session).mesh.vertices.map((v) => v.id)).toEqual(subVertexIds)
    // Mapped wall keeps its interpolated strip UVs after the bend.
    const firstStrip = partOf(bent.session).mesh.faces.find((f) => f.id === 'wall-0')!
    expect(firstStrip.textureId).toBe('img-tex')
    expect(firstStrip.slot).toBe(0)
    expect(firstStrip.uvs).toEqual([
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 1, v: 0.125 },
      { u: 0, v: 0.125 },
    ])
    expect(partOf(bent.session).mesh.faces.find((f) => f.id === 'wall-1-sub-8')!.materialId).toBe('mat-red')
    expect(validateProjectDocument(bent.session.document)).toEqual([])

    // Named targeting: bending a part that does not exist rejects by partId.
    const named = setup()
    const start = named.session.document
    const unknown = named.api.execute(batchOf([subdivide(), bend({ partId: 'part-nope' })]))
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) {
      expect(unknown.issues).toContainEqual(expect.objectContaining({ code: 'unknown-part' }))
    }
    expect(named.session.document).toBe(start)
    expect(named.session.canUndo).toBe(false)

    const locked = setup(railDocument(), ['part-rail'])
    expect(locked.api.execute(batchOf([subdivide(), bend()])).ok).toBe(false)
    expect(locked.session.document).toBe(locked.start)
  })

  it('preview: segmented curved rail previews with digest parity, no state change, and a rejected late command', async () => {
    stubCanvas()
    const { session, start } = setup()
    const renderer = new StubRenderer()
    const api = createLiveEditorApi({
      session,
      renderOptions: { rendererFactory: () => renderer as unknown as THREE.WebGLRenderer },
    })
    const batch = batchOf([subdivide(), bend()])
    const preview = await api.renderScene({ baseRevision: 0, width: 64, height: 64, previewBatch: batch })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(renderer.partIds.has('part-rail')).toBe(true)
    // No preview state changes: document, revision and history untouched.
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    // Tampered batch with the preview digest rejects and commits nothing.
    const mismatch = api.execute({
      ...batchOf([subdivide(), bend({ angleDegrees: 45 })]),
      previewDigest: preview.previewDigest,
    })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(start)

    const committed = api.execute({ ...batch, previewDigest: preview.previewDigest })
    expect(committed.ok).toBe(true)
    expect(partOf(session).mesh.vertices).toHaveLength(36)

    // Digest parity with a direct apply on a fresh session.
    const direct = setup()
    expect(direct.api.execute(batchOf([subdivide(), bend()])).ok).toBe(true)
    expect(partOf(session).mesh.vertices.map((v) => ({ id: v.id, position: v.position }))).toEqual(
      partOf(direct.session).mesh.vertices.map((v) => ({ id: v.id, position: v.position })),
    )
    expect(partOf(session).mesh.faces.map((f) => f.id)).toEqual(
      partOf(direct.session).mesh.faces.map((f) => f.id),
    )

    // Rejected late preview command: a destructive command after valid
    // subdivide+bend rejects by index and leaks nothing into the session.
    const late = setup()
    const lateApi = createLiveEditorApi({
      session: late.session,
      renderOptions: { rendererFactory: () => new StubRenderer() as unknown as THREE.WebGLRenderer },
    })
    const rejectedLate = await lateApi.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      previewBatch: batchOf([subdivide(), bend(), { type: 'delete-part', partId: 'part-rail' }]),
    })
    expect(rejectedLate).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!rejectedLate.ok) expect(rejectedLate.message).toContain('commands[2].type')
    expect(late.session.document).toBe(late.start)
    expect(late.session.revision).toBe(0)
    expect(late.session.canUndo).toBe(false)

    // Preview of an invalid-radius bend reports the planner path, no leak.
    const fat = setup(railDocument(3))
    const fatApi = createLiveEditorApi({
      session: fat.session,
      renderOptions: { rendererFactory: () => new StubRenderer() as unknown as THREE.WebGLRenderer },
    })
    const fatPreview = await fatApi.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      previewBatch: batchOf([bend({ angleDegrees: 180 })]),
    })
    expect(fatPreview.ok).toBe(false)
    if (!fatPreview.ok) expect(fatPreview.message).toContain('commands[0].angleDegrees')
    expect(fat.session.document).toBe(fat.start)
    expect(fat.session.canUndo).toBe(false)
  })

  it('demo: preview the named recipe on an empty project, apply with its digest, undo the whole construction once', async () => {
    stubCanvas()
    const example = recipeExample()
    expect(example).toBeDefined()
    const doc = createProject({ id: 'project-s06-demo', name: 'S06 demo', parts: [] })
    const session = new EditorSession(doc)
    const renderer = new StubRenderer()
    const api = createLiveEditorApi({
      session,
      renderOptions: { rendererFactory: () => renderer as unknown as THREE.WebGLRenderer },
    })
    const batch = batchOf(example!.commands)
    const preview = await api.renderScene({ baseRevision: 0, width: 64, height: 64, previewBatch: batch })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(renderer.partIds.has('example-rail')).toBe(true)
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)

    const committed = api.execute({ ...batch, previewDigest: preview.previewDigest })
    expect(committed.ok).toBe(true)
    expect(partOf(session, 'example-rail').mesh.vertices).toHaveLength(36)
    console.log(
      `demo S06 preview->apply: segmented curved rail ${partOf(session, 'example-rail').mesh.vertices.length}v/` +
      `${partOf(session, 'example-rail').mesh.faces.length}f; one undo removes add+subdivide+bend`,
    )
    expect(session.undo()).toBe(true)
    expect(session.document.parts).toHaveLength(0)
    expect(session.canUndo).toBe(false)
  })
})

function expectedRadius(angleDegrees: number): number {
  return 4 / Math.abs((angleDegrees * Math.PI) / 180)
}
