import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { createProject, type Mesh, type PartRecord, type ProjectDocument, type Vec3 } from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { countSweepGeometry, createSweepMesh } from '../editor/primitives'
import { createLiveEditorApi } from './liveEditorApi'
import { validateEditBatch } from './editDsl'
import sceneToolsSchema from '../../src-tauri/crates/modler-mcp/schema/scene-tools.schema.json'
import applyEditsSchema from '../../src-tauri/crates/modler-mcp/schema/apply-edits.generated.json'

const FIXTURE_PATH: Vec3[] = [
  { x: 0, y: 0, z: -18 }, { x: 0, y: 1, z: -6 }, { x: 1, y: 1, z: 6 }, { x: 1, y: 0, z: 18 },
]
const SECTION = [
  { x: 0.5, y: 0 }, { x: 0.25, y: 0.43 }, { x: -0.25, y: 0.43 },
  { x: -0.5, y: 0 }, { x: -0.25, y: -0.43 }, { x: 0.25, y: -0.43 },
]
const SQUARE_LOOP: Vec3[] = [
  { x: 0, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }, { x: 2, y: 0, z: 2 }, { x: 0, y: 0, z: 2 },
]

function setup(document: ProjectDocument = createProject()) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({ session, getPartViewState: () => createPartViewState({}) })
  return { session, api }
}
const batch = (baseRevision: number, commands: unknown[], extra: object = {}) =>
  ({ dslVersion: 1, baseRevision, ...extra, commands })
function conduit(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'sweep-profile',
    partId: 'conduit',
    position: { x: 0, y: 7, z: 0 },
    path: FIXTURE_PATH.map((p) => ({ ...p })),
    pathInterpolation: 'catmull-rom',
    steps: 24,
    section: SECTION.map((p) => ({ ...p })),
    ...over,
  }
}
function findPart(doc: ProjectDocument, id: string): PartRecord {
  const part = doc.parts.find((c) => c.id === id)
  if (!part) throw new Error(`missing part ${id}`)
  return part
}
function pos(mesh: Mesh, id: string): Vec3 {
  const v = mesh.vertices.find((c) => c.id === id)
  if (!v) throw new Error(`missing vertex ${id}`)
  return v.position
}
function ringCenter(mesh: Mesh, ring: number, count = SECTION.length): Vec3 {
  const pts = Array.from({ length: count }, (_, j) => pos(mesh, `conduit-vertex-ring-${ring}-${j}`))
  return {
    x: pts.reduce((s, p) => s + p.x, 0) / count,
    y: pts.reduce((s, p) => s + p.y, 0) / count,
    z: pts.reduce((s, p) => s + p.z, 0) / count,
  }
}
function sub(a: Vec3, b: Vec3): Vec3 { return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z } }
function cross(a: Vec3, b: Vec3): Vec3 {
  return { x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x }
}
function dot(a: Vec3, b: Vec3): number { return a.x * b.x + a.y * b.y + a.z * b.z }
function unitNormal(mesh: Mesh, faceId: string): Vec3 {
  const face = mesh.faces.find((f) => f.id === faceId)
  if (!face) throw new Error(`missing face ${faceId}`)
  const [a, b, c] = face.vertexIds.map((id) => pos(mesh, id))
  const n = cross(sub(b, a), sub(c, a))
  const l = Math.hypot(n.x, n.y, n.z)
  return { x: n.x / l, y: n.y / l, z: n.z / l }
}
function signedVolume(mesh: Mesh): number {
  let v = 0
  for (const face of mesh.faces) {
    const pts = face.vertexIds.map((id) => pos(mesh, id))
    for (let i = 1; i < pts.length - 1; i += 1) v += dot(pts[0], cross(pts[i], pts[i + 1])) / 6
  }
  return v
}

describe('spline sweep DSL validation (S04)', () => {
  it('accepts paired catmull-rom + steps; legacy forms unchanged', () => {
    expect(validateEditBatch(batch(0, [conduit()]))).toEqual([])
    const legacy = conduit(); delete legacy.pathInterpolation; delete legacy.steps
    expect(validateEditBatch(batch(0, [legacy]))).toEqual([])
    const closedLegacy = conduit({ path: SQUARE_LOOP.map((p) => ({ ...p })), closed: true })
    delete closedLegacy.pathInterpolation; delete closedLegacy.steps
    expect(validateEditBatch(batch(0, [closedLegacy]))).toEqual([])
  })
  it('steps 63 ok, 64 / 0 / fractional reject on steps', () => {
    expect(validateEditBatch(batch(0, [conduit({ steps: 63 })]))).toEqual([])
    expect(validateEditBatch(batch(0, [conduit({ steps: 1 })]))).toEqual([])
    for (const steps of [64, 0, -1, 1.5, '24', Number.NaN]) {
      const issues = validateEditBatch(batch(0, [conduit({ steps })]))
      expect(issues, String(steps)).toContainEqual(expect.objectContaining({
        code: 'invalid-sweep-path-steps', path: 'commands[0].steps', field: 'steps',
      }))
    }
  })
  it('pairing: interpolation without steps and steps without interpolation reject', () => {
    expect(validateEditBatch(batch(0, [conduit({ steps: undefined })]))).toContainEqual(
      expect.objectContaining({ code: 'invalid-sweep-path-steps', path: 'commands[0].steps' }),
    )
    const noInterp = conduit(); delete noInterp.pathInterpolation
    expect(validateEditBatch(batch(0, [noInterp]))).toContainEqual(
      expect.objectContaining({ code: 'invalid-sweep-path-interpolation', path: 'commands[0].pathInterpolation' }),
    )
  })
  it('only catmull-rom is accepted as pathInterpolation', () => {
    for (const value of ['linear', 'bezier', 'smooth', 42, true, null]) {
      expect(validateEditBatch(batch(0, [conduit({ pathInterpolation: value })])), String(value)).toContainEqual(
        expect.objectContaining({ code: 'invalid-sweep-path-interpolation', path: 'commands[0].pathInterpolation' }),
      )
    }
  })
  it('closed plus spline fields rejects (interpolation or steps alone)', () => {
    expect(validateEditBatch(batch(0, [conduit({ closed: true })]))).toContainEqual(
      expect.objectContaining({ code: 'invalid-sweep-path-interpolation', path: 'commands[0].pathInterpolation' }),
    )
    const closedStepsOnly = conduit({ closed: true }); delete closedStepsOnly.pathInterpolation
    expect(validateEditBatch(batch(0, [closedStepsOnly]))).toContainEqual(
      expect.objectContaining({ code: 'invalid-sweep-path-steps', path: 'commands[0].steps' }),
    )
  })
  it('duplicate and reversed authored paths reject with spline fields present', () => {
    const dup = [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 2, y: 1, z: 0 }]
    expect(validateEditBatch(batch(0, [conduit({ path: dup })]))).toContainEqual(
      expect.objectContaining({ code: 'degenerate-sweep-path', path: 'commands[0].path[2]' }),
    )
    const rev = [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }]
    expect(validateEditBatch(batch(0, [conduit({ path: rev })]))).toContainEqual(
      expect.objectContaining({ code: 'reversed-sweep-path', path: 'commands[0].path[1]' }),
    )
  })
  it('generated schema pair publishes optional pathInterpolation/steps (steps 1..63)', () => {
    const generated = applyEditsSchema as unknown as { inputSchema: { $defs: Record<string, unknown> } }
    const catalog = sceneToolsSchema as unknown as {
      tools: Array<{ name: string; inputSchema: { $defs: Record<string, unknown> } }>
    }
    const applyTool = catalog.tools.find((t) => t.name === 'apply_edits')
    if (!applyTool) throw new Error('missing apply_edits tool')
    for (const defs of [generated.inputSchema.$defs, applyTool.inputSchema.$defs]) {
      const sweep = defs.sweepProfile as { properties: Record<string, Record<string, unknown>>; required: string[] }
      expect(sweep.required).toEqual(['type', 'position', 'path', 'section'])
      expect(sweep.properties.pathInterpolation).toMatchObject({ enum: ['catmull-rom'] })
      expect(sweep.properties.steps).toMatchObject({ type: 'integer', minimum: 1, maximum: 63 })
    }
  })
})

describe('spline sweep planner (S04)', () => {
  it('demo: curved conduit 24 steps x 6 section = 150 vertices, endpoints preserved, one undo', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const r = api.execute(batch(0, [conduit()]))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.affected.partIds).toEqual(['conduit'])
    const part = findPart(session.document, 'conduit')
    expect(part.mesh.vertices).toHaveLength(150)
    expect(part.mesh.faces).toHaveLength(146)
    // ring centers at the authored endpoints (exact), curved interior leaves chords
    const first = ringCenter(part.mesh, 0)
    const last = ringCenter(part.mesh, 24)
    expect(first.x).toBeCloseTo(FIXTURE_PATH[0].x, 9)
    expect(first.y).toBeCloseTo(FIXTURE_PATH[0].y, 9)
    expect(first.z).toBeCloseTo(FIXTURE_PATH[0].z, 9)
    expect(last.x).toBeCloseTo(FIXTURE_PATH[3].x, 9)
    expect(last.y).toBeCloseTo(FIXTURE_PATH[3].y, 9)
    expect(last.z).toBeCloseTo(FIXTURE_PATH[3].z, 9)
    expect(signedVolume(part.mesh)).toBeGreaterThan(0)
    console.log(`demo S04 conduit: vertices=${part.mesh.vertices.length} faces=${part.mesh.faces.length} volume=${signedVolume(part.mesh).toFixed(3)}`)
    expect(session.revision).toBe(1)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.redo()).toBe(true)
    expect(session.document.parts).toHaveLength(1)
  })

  it('frame continuity: adjacent band normals never flip across sampled rings', () => {
    const { session, api } = setup()
    expect(api.execute(batch(0, [conduit()])).ok).toBe(true)
    const part = findPart(session.document, 'conduit')
    for (let seg = 0; seg < 23; seg += 1) {
      for (let j = 0; j < SECTION.length; j += 1) {
        const d = dot(
          unitNormal(part.mesh, `conduit-face-band-${seg}-${j}`),
          unitNormal(part.mesh, `conduit-face-band-${seg + 1}-${j}`),
        )
        expect(d, `seg ${seg} edge ${j}`).toBeGreaterThan(0)
      }
    }
  })

  it('straight path agreement: spline on collinear path matches equal polyline sweep volume/rings', () => {
    const straight = [{ x: 0, y: 0, z: 0 }, { x: 3, y: 0, z: 0 }, { x: 9, y: 0, z: 0 }]
    const { session, api } = setup()
    expect(api.execute(batch(0, [conduit({
      partId: 'straight', path: straight, steps: 6,
    })])).ok).toBe(true)
    const part = findPart(session.document, 'straight')
    expect(part.mesh.vertices).toHaveLength(7 * SECTION.length)
    // volume equals section area * length under the same transport as the polyline sweep
    const poly = createSweepMesh({ idPrefix: 'x', path: straight, section: SECTION })
    expect(signedVolume(part.mesh)).toBeCloseTo(signedVolume(poly), 6)
    // first/last rings identical to the 3-point polyline rings
    const ring0 = Array.from({ length: SECTION.length }, (_, j) => pos(part.mesh, `straight-vertex-ring-0-${j}`))
    const poly0 = Array.from({ length: SECTION.length }, (_, j) => pos(poly, `x-vertex-ring-0-${j}`))
    expect(ring0).toEqual(poly0)
    const ringLast = Array.from({ length: SECTION.length }, (_, j) => pos(part.mesh, `straight-vertex-ring-6-${j}`))
    const polyLast = Array.from({ length: SECTION.length }, (_, j) => pos(poly, `x-vertex-ring-2-${j}`))
    expect(ringLast).toEqual(polyLast)
  })

  it('steps 63 planner ok (64 rings); steps 64 rejects untouched', () => {
    const a = setup()
    expect(a.api.execute(batch(0, [conduit({ steps: 63 })])).ok).toBe(true)
    expect(findPart(a.session.document, 'conduit').mesh.vertices).toHaveLength(64 * SECTION.length)
    const start = createProject()
    const b = setup(start)
    const r = b.api.execute(batch(0, [conduit({ steps: 64 })]))
    expect(r.ok).toBe(false)
    expect(b.session.document).toBe(start)
    expect(b.session.revision).toBe(0)
    expect(countSweepGeometry({ path: FIXTURE_PATH, section: SECTION }).vertices).toBe(24)
  })

  it('legacy closed sweep parity: closed square without spline fields unchanged (welded, caps ignored)', () => {
    const rect = [
      { x: -0.5, y: -0.5 }, { x: 0.5, y: -0.5 }, { x: 0.5, y: 0.5 }, { x: -0.5, y: 0.5 },
    ]
    const { session, api } = setup()
    const cmd = {
      type: 'sweep-profile', partId: 'loop', position: { x: 0, y: 0, z: 0 },
      path: SQUARE_LOOP.map((p) => ({ ...p })), section: rect, closed: true,
    }
    expect(api.execute(batch(0, [cmd])).ok).toBe(true)
    const part = findPart(session.document, 'loop')
    expect(part.mesh.vertices).toHaveLength(16)
    expect(part.mesh.faces).toHaveLength(16)
    expect(part.mesh.faces.some((f) => f.id.includes('cap'))).toBe(false)
    expect(part.mesh.vertices.some((v) => v.id.includes('-vertex-ring-4-'))).toBe(false)
    expect(signedVolume(part.mesh)).toBeGreaterThan(0)
    // closed + spline rejects untouched
    const start = createProject()
    const b = setup(start)
    expect(b.api.execute(batch(0, [{ ...cmd, pathInterpolation: 'catmull-rom', steps: 12 }])).ok).toBe(false)
    expect(b.session.document).toBe(start)
  })

  it('unknown parent with spline rejects untouched; later transform targets partId in same batch', () => {
    const start = createProject()
    const a = setup(start)
    expect(a.api.execute(batch(0, [conduit({ parentGroupId: 'nope' })])).ok).toBe(false)
    expect(a.session.document).toBe(start)
    const b = setup()
    const r = b.api.execute(batch(0, [
      conduit(),
      { type: 'transform-part', partId: 'conduit', position: { x: 0, y: 0, z: 0 } },
    ]))
    expect(r.ok).toBe(true)
    expect(findPart(b.session.document, 'conduit').mesh.vertices).toHaveLength(150)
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
    scene.traverse((object) => {
      if (object instanceof THREE.Mesh && typeof object.userData.partId === 'string') {
        this.partIds.add(object.userData.partId)
      }
    })
  }
  readRenderTargetPixels(_t: unknown, _x: number, _y: number, width: number, height: number, out: Uint8Array): void {
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const o = pixel * 4
      out[o] = 10; out[o + 1] = 40; out[o + 2] = 80; out[o + 3] = 255
    }
  }
  dispose(): void {}
  forceContextLoss(): void {}
}

describe('spline sweep preview (S04)', () => {
  afterEach(() => { vi.unstubAllGlobals() })
  it('demo: previews curved conduit via stub renderer, digest commits once, tamper rejects', async () => {
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
        return {}
      },
    })
    const doc = createProject()
    const session = new EditorSession(doc)
    const renderer = new StubRenderer()
    const api = createLiveEditorApi({
      session,
      renderOptions: { rendererFactory: () => renderer as unknown as THREE.WebGLRenderer },
    })
    const preview = await api.renderScene({
      baseRevision: 0, width: 64, height: 64, previewBatch: batch(0, [conduit()]),
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(renderer.partIds.has('conduit')).toBe(true)
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
    console.log(`demo S04 preview: vertices=150 faces=146 digest=${preview.previewDigest} views=front,side,three-quarter (stub renderer)`)
    const tampered = api.execute({ ...batch(0, [conduit({ steps: 12 })]), previewDigest: preview.previewDigest })
    expect(tampered.ok ? [] : tampered.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    const committed = api.execute({ ...batch(0, [conduit()]), previewDigest: preview.previewDigest })
    expect(committed).toMatchObject({ ok: true, revision: 1 })
    expect(findPart(session.document, 'conduit').mesh.vertices).toHaveLength(150)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(doc)
  })
})
