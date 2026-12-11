import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import { createGroup, createProject, type Mesh, type PartRecord, type ProjectDocument, type Vec3 } from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import {
  MAX_ARC_SEGMENTS,
  MAX_ARC_TUBE_SEGMENTS,
  MIN_ARC_SEGMENTS,
  MIN_ARC_TUBE_SEGMENTS,
  countArcGeometry,
  createArcMesh,
  createArcPart,
} from '../editor/primitives'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { exportProjectGlb } from '../export/exportGlb'
import { createLiveEditorApi } from './liveEditorApi'
import { MAX_EXPANSION_FACES_PER_COMMAND, validateEditBatch } from './editDsl'
import {
  MAX_ARC_SEGMENTS as DECL_MAX_ARC_SEGMENTS,
  MAX_ARC_TUBE_SEGMENTS as DECL_MAX_ARC_TUBE_SEGMENTS,
} from './editBatchDeclarations'

const EPS = 1e-9

function opts(over: Record<string, unknown> = {}) {
  return {
    idPrefix: 'arc1',
    radius: 2,
    tubeRadius: 0.5,
    spanDegrees: 270,
    arcSegments: 4,
    tubeSegments: 4,
    ...over,
  } as Parameters<typeof createArcMesh>[0]
}

function pos(mesh: Mesh, id: string): Vec3 {
  const v = mesh.vertices.find((c) => c.id === id)
  if (!v) throw new Error(`missing vertex ${id}`)
  return v.position
}

function ringCenter(mesh: Mesh, ring: number, tube: number): Vec3 {
  const pts = Array.from({ length: tube }, (_, j) => pos(mesh, `arc1-vertex-ring-${ring}-${j}`))
  return {
    x: pts.reduce((s, p) => s + p.x, 0) / tube,
    y: pts.reduce((s, p) => s + p.y, 0) / tube,
    z: pts.reduce((s, p) => s + p.z, 0) / tube,
  }
}

function sub(a: Vec3, b: Vec3): Vec3 { return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z } }
function cross(a: Vec3, b: Vec3): Vec3 {
  return { x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x }
}
function dot(a: Vec3, b: Vec3): number { return a.x * b.x + a.y * b.y + a.z * b.z }

function faceNormal(mesh: Mesh, faceId: string): Vec3 {
  const face = mesh.faces.find((f) => f.id === faceId)
  if (!face) throw new Error(`missing face ${faceId}`)
  const [a, b, c] = face.vertexIds.map((id) => pos(mesh, id))
  return cross(sub(b, a), sub(c, a))
}

function faceCentroid(mesh: Mesh, faceId: string): Vec3 {
  const face = mesh.faces.find((f) => f.id === faceId)!
  const pts = face.vertexIds.map((id) => pos(mesh, id))
  return {
    x: pts.reduce((s, p) => s + p.x, 0) / pts.length,
    y: pts.reduce((s, p) => s + p.y, 0) / pts.length,
    z: pts.reduce((s, p) => s + p.z, 0) / pts.length,
  }
}

function signedVolume(mesh: Mesh): number {
  let v = 0
  for (const face of mesh.faces) {
    const pts = face.vertexIds.map((id) => pos(mesh, id))
    for (let i = 1; i < pts.length - 1; i += 1) {
      v += dot(pts[0], cross(pts[i], pts[i + 1])) / 6
    }
  }
  return v
}

describe('createArcMesh geometry', () => {
  it('partial 270 capped: counts, formulas, ids, cap centers', () => {
    const mesh = createArcMesh(opts())
    const counts = countArcGeometry({ spanDegrees: 270, arcSegments: 4, tubeSegments: 4, caps: true })
    expect(counts).toEqual({ vertices: 22, faces: 24 })
    expect(mesh.vertices).toHaveLength(22) // 5 rings*4 + 2 cap centres
    expect(mesh.faces).toHaveLength(24) // 16 side quads + 8 cap triangles
    expect(new Set(mesh.vertices.map((v) => v.id)).size).toBe(22)
    expect(new Set(mesh.faces.map((f) => f.id)).size).toBe(24)
    for (const id of mesh.vertices.map((v) => v.id)) expect(id.length).toBeLessThanOrEqual(128)
    expect(pos(mesh, 'arc1-vertex-ring-0-0')).toEqual({ x: 2.5, y: 0, z: 0 }) // phi=0 outward radial
    expect(pos(mesh, 'arc1-vertex-cap-start')).toEqual({ x: 2, y: 0, z: 0 })
    expect(pos(mesh, 'arc1-vertex-cap-end').x).toBeCloseTo(0, EPS)
    expect(pos(mesh, 'arc1-vertex-cap-end').z).toBeCloseTo(-2, EPS)
    const side = mesh.faces.filter((f) => f.id.includes('-face-side-'))
    const capsStart = mesh.faces.filter((f) => f.id.includes('-face-cap-start-'))
    const capsEnd = mesh.faces.filter((f) => f.id.includes('-face-cap-end-'))
    expect(side).toHaveLength(16)
    expect(capsStart).toHaveLength(4)
    expect(capsEnd).toHaveLength(4)
    for (const f of side) expect(f.vertexIds).toHaveLength(4)
    for (const f of [...capsStart, ...capsEnd]) expect(f.vertexIds).toHaveLength(3)
  })

  it('ring centres on radius; angle from +X toward +Z; extremes radius±tube', () => {
    const mesh = createArcMesh(opts())
    // rings at 0,67.5,135,202.5,270 deg
    for (let i = 0; i <= 4; i += 1) {
      const th = (i * 270) / 4 * Math.PI / 180
      const c = ringCenter(mesh, i, 4)
      expect(c.x).toBeCloseTo(2 * Math.cos(th), EPS)
      expect(c.y).toBeCloseTo(0, EPS)
      expect(c.z).toBeCloseTo(2 * Math.sin(th), EPS)
      expect(Math.hypot(c.x, c.z)).toBeCloseTo(2, EPS)
    }
    // outermost / innermost points of ring 0
    expect(Math.hypot(...(() => { const p = pos(mesh, 'arc1-vertex-ring-0-0'); return [p.x, p.z] as const })())).toBeCloseTo(2.5, EPS)
    expect(Math.hypot(...(() => { const p = pos(mesh, 'arc1-vertex-ring-0-2'); return [p.x, p.z] as const })())).toBeCloseTo(1.5, EPS)
    // endpoint at 270: centre (0,0,-2)
    const end = ringCenter(mesh, 4, 4)
    expect(end.x).toBeCloseTo(0, EPS); expect(end.z).toBeCloseTo(-2, EPS)
  })

  it('caps=false: open ends, no cap centres/faces', () => {
    const mesh = createArcMesh(opts({ caps: false }))
    expect(countArcGeometry({ spanDegrees: 270, arcSegments: 4, tubeSegments: 4, caps: false })).toEqual({ vertices: 20, faces: 16 })
    expect(mesh.vertices).toHaveLength(20)
    expect(mesh.faces).toHaveLength(16)
    expect(mesh.vertices.some((v) => v.id.includes('cap'))).toBe(false)
  })

  it('caps default true', () => {
    const mesh = createArcMesh(opts())
    expect(mesh.faces.some((f) => f.id.includes('cap'))).toBe(true)
  })

  it('complete 360: seam welded, no caps, exact counts', () => {
    const mesh = createArcMesh(opts({ spanDegrees: 360, arcSegments: 8, tubeSegments: 4, caps: true }))
    expect(countArcGeometry({ spanDegrees: 360, arcSegments: 8, tubeSegments: 4, caps: true })).toEqual({ vertices: 32, faces: 32 })
    expect(mesh.vertices).toHaveLength(32) // 8 rings, not 9: no duplicated seam ring
    expect(mesh.faces).toHaveLength(32) // 8*4 side quads wrap last->first
    expect(mesh.vertices.some((v) => v.id.includes('cap'))).toBe(false)
    expect(mesh.faces.some((f) => f.id.includes('cap'))).toBe(false)
    const keys = new Set(mesh.vertices.map((v) => `${v.position.x.toFixed(9)},${v.position.y.toFixed(9)},${v.position.z.toFixed(9)}`))
    expect(keys.size).toBe(32)
    // wrap quad connects ring 7 back to ring 0
    const wrap = mesh.faces.find((f) => f.id === 'arc1-face-side-7-0')
    expect(wrap).toBeDefined()
    expect(wrap!.vertexIds.some((id) => id.includes('ring-0-'))).toBe(true)
    expect(signedVolume(mesh)).toBeGreaterThan(0)
  })

  it('complete -360 also welded', () => {
    const mesh = createArcMesh(opts({ spanDegrees: -360, arcSegments: 8, tubeSegments: 4 }))
    expect(mesh.vertices).toHaveLength(32)
    expect(mesh.faces).toHaveLength(32)
    expect(signedVolume(mesh)).toBeGreaterThan(0)
  })

  it('winding: signed volume >0 capped partial + complete; side normals radial-outward; cap normals axial', () => {
    const mesh = createArcMesh(opts())
    expect(signedVolume(mesh)).toBeGreaterThan(0)
    // analytic-ish sanity: torus-segment volume approx span(rad)*pi*r^2, polygonal < that
    const analytic = (270 * Math.PI / 180) * Math.PI * 0.25
    expect(signedVolume(mesh)).toBeLessThan(analytic)
    expect(signedVolume(mesh)).toBeGreaterThan(analytic * 0.3)
    for (const face of mesh.faces.filter((f) => f.id.includes('-face-side-'))) {
      const n = faceNormal(mesh, face.id)
      const c = faceCentroid(mesh, face.id)
      const th = Math.atan2(c.z, c.x)
      const centreline = { x: 2 * Math.cos(th), y: 0, z: 2 * Math.sin(th) }
      expect(dot(n, sub(c, centreline))).toBeGreaterThan(0)
    }
    // start cap normal = -tangent at 0 = (0,0,-1); end cap at 270 tangent = (-sin270,0,cos270)=(1,0,0)
    for (const f of mesh.faces.filter((x) => x.id.includes('-face-cap-start-'))) {
      expect(faceNormal(mesh, f.id).z).toBeLessThan(0)
    }
    for (const f of mesh.faces.filter((x) => x.id.includes('-face-cap-end-'))) {
      expect(faceNormal(mesh, f.id).x).toBeGreaterThan(0)
    }
  })

  it('negative span reverses sweep, keeps outward winding/volume>0', () => {
    const mesh = createArcMesh(opts({ spanDegrees: -90, arcSegments: 2, tubeSegments: 4 }))
    const mid = ringCenter(mesh, 1, 4)
    expect(mid.z).toBeLessThan(0) // -45 deg toward -Z
    expect(mid.x).toBeGreaterThan(0)
    const end = ringCenter(mesh, 2, 4)
    expect(end.x).toBeCloseTo(0, EPS); expect(end.z).toBeCloseTo(-2, EPS)
    expect(signedVolume(mesh)).toBeGreaterThan(0)
    for (const face of mesh.faces.filter((f) => f.id.includes('-face-side-'))) {
      const n = faceNormal(mesh, face.id)
      const c = faceCentroid(mesh, face.id)
      const th = Math.atan2(c.z, c.x)
      const centreline = { x: 2 * Math.cos(th), y: 0, z: 2 * Math.sin(th) }
      expect(dot(n, sub(c, centreline))).toBeGreaterThan(0)
    }
  })

  it('smoothShading: side faces smooth, caps flat; default flat all', () => {
    const smooth = createArcMesh(opts({ smoothShading: true }))
    for (const f of smooth.faces) {
      if (f.id.includes('-face-side-')) expect(f.smoothShading).toBe(true)
      else expect(f.smoothShading).toBeUndefined()
    }
    const flat = createArcMesh(opts())
    for (const f of flat.faces) expect(f.smoothShading).toBeUndefined()
  })

  it('baseColor applied to all faces', () => {
    const mesh = createArcMesh(opts({ baseColor: [10, 20, 30, 255] as const }))
    for (const f of mesh.faces) expect(f.baseColor).toEqual([10, 20, 30, 255])
  })

  it('builder rejects invalid geometry', () => {
    const bad: Array<Record<string, unknown>> = [
      { radius: 0 }, { radius: -1 }, { radius: Number.NaN }, { radius: Number.POSITIVE_INFINITY },
      { tubeRadius: 0 }, { tubeRadius: -0.5 }, { tubeRadius: Number.NaN }, { tubeRadius: 2 }, { tubeRadius: 3 },
      { spanDegrees: 0 }, { spanDegrees: 361 }, { spanDegrees: -361 }, { spanDegrees: Number.NaN },
      { arcSegments: 0 }, { arcSegments: 1.5 }, { arcSegments: MAX_ARC_SEGMENTS + 1 }, { arcSegments: Number.NaN },
      { tubeSegments: 2 }, { tubeSegments: 3.5 }, { tubeSegments: MAX_ARC_TUBE_SEGMENTS + 1 },
      { caps: 'yes' }, { smoothShading: 1 },
    ]
    for (const over of bad) {
      expect(() => createArcMesh(opts(over)), JSON.stringify(over)).toThrow()
    }
    // boundary-valid
    expect(() => createArcMesh(opts({ arcSegments: MIN_ARC_SEGMENTS, tubeSegments: MIN_ARC_TUBE_SEGMENTS }))).not.toThrow()
    expect(() => createArcMesh(opts({ tubeSegments: 3, spanDegrees: -360 }))).not.toThrow()
  })

  it('declaration caps mirror builder caps', () => {
    expect(DECL_MAX_ARC_SEGMENTS).toBe(MAX_ARC_SEGMENTS)
    expect(DECL_MAX_ARC_TUBE_SEGMENTS).toBe(MAX_ARC_TUBE_SEGMENTS)
    expect(MIN_ARC_SEGMENTS).toBe(1)
    expect(MIN_ARC_TUBE_SEGMENTS).toBe(3)
  })

  it('createArcPart builds part with deterministic ids from part id', () => {
    const part = createArcPart({
      id: 'my-arc', name: 'Arc', radius: 2, tubeRadius: 0.5, spanDegrees: 90, arcSegments: 2, tubeSegments: 4,
    })
    expect(part.id).toBe('my-arc')
    expect(part.mesh.vertices[0].id).toBe('my-arc-vertex-ring-0-0')
    expect(part.mesh.faces.some((f) => f.id === 'my-arc-face-side-0-0')).toBe(true)
  })
})

// --- DSL / planner -----------------------------------------------------------

function setup(document: ProjectDocument) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({ session, getPartViewState: () => createPartViewState({}) })
  return { session, api }
}
const batch = (baseRevision: number, commands: unknown[], extra: object = {}) => ({ dslVersion: 1, baseRevision, ...extra, commands })

function arc(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'create-arc',
    position: { x: 0, y: 0, z: 0 },
    radius: 2,
    tubeRadius: 0.5,
    spanDegrees: 270,
    arcSegments: 6,
    tubeSegments: 8,
    ...over,
  }
}

function findPart(doc: ProjectDocument, id: string): PartRecord {
  const p = doc.parts.find((c) => c.id === id)
  if (!p) throw new Error(`missing part ${id}`)
  return p
}

describe('create-arc DSL validation', () => {
  const wrap = (c: unknown) => batch(0, [c])
  it('accepts minimal and full', () => {
    expect(validateEditBatch(wrap(arc()))).toEqual([])
    expect(validateEditBatch(wrap(arc({
      rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 2, z: 1 }, name: 'Bend',
      baseColor: [1, 2, 3, 255], parentGroupId: null, caps: false, smoothShading: true,
    })))).toEqual([])
    expect(validateEditBatch(wrap(arc({ spanDegrees: -360, arcSegments: 1, tubeSegments: 3 })))).toEqual([])
  })
  it('requires position,radius,tubeRadius,spanDegrees,arcSegments,tubeSegments', () => {
    for (const field of ['position', 'radius', 'tubeRadius', 'spanDegrees', 'arcSegments', 'tubeSegments']) {
      const c = arc(); delete c[field]
      const issues = validateEditBatch(wrap(c))
      expect(issues, field).toContainEqual(expect.objectContaining({ code: 'missing-field', path: `commands[0].${field}` }))
    }
  })
  it('rejects invalid radius/tube/span/segments/caps/smooth/unknown', () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ radius: 0 }, 'invalid-arc-radius', 'radius'],
      [{ radius: -1 }, 'invalid-arc-radius', 'radius'],
      [{ radius: Number.NaN }, 'invalid-arc-radius', 'radius'],
      [{ tubeRadius: 0 }, 'invalid-arc-tube-radius', 'tubeRadius'],
      [{ tubeRadius: -1 }, 'invalid-arc-tube-radius', 'tubeRadius'],
      [{ tubeRadius: 2 }, 'invalid-arc-tube-radius', 'tubeRadius'], // == radius
      [{ tubeRadius: 3 }, 'invalid-arc-tube-radius', 'tubeRadius'],
      [{ spanDegrees: 0 }, 'invalid-arc-span', 'spanDegrees'],
      [{ spanDegrees: 361 }, 'invalid-arc-span', 'spanDegrees'],
      [{ spanDegrees: -361 }, 'invalid-arc-span', 'spanDegrees'],
      [{ spanDegrees: Number.POSITIVE_INFINITY }, 'invalid-arc-span', 'spanDegrees'],
      [{ arcSegments: 0 }, 'invalid-segments', 'arcSegments'],
      [{ arcSegments: 2.5 }, 'invalid-segments', 'arcSegments'],
      [{ arcSegments: MAX_ARC_SEGMENTS + 1 }, 'invalid-segments', 'arcSegments'],
      [{ tubeSegments: 2 }, 'invalid-segments', 'tubeSegments'],
      [{ tubeSegments: MAX_ARC_TUBE_SEGMENTS + 1 }, 'invalid-segments', 'tubeSegments'],
      [{ caps: 'yes' }, 'invalid-arc-caps', 'caps'],
      [{ smoothShading: 'yes' }, 'invalid-smooth-shading', 'smoothShading'],
      [{ bogus: 1 }, 'unknown-field', 'bogus'],
    ]
    for (const [over, code, field] of cases) {
      const issues = validateEditBatch(wrap(arc(over)))
      expect(issues, JSON.stringify(over)).toContainEqual(
        expect.objectContaining({ code, path: `commands[0].${field}` }),
      )
    }
  })
})

describe('create-arc planner', () => {
  it('demo: capped 270 arc one command, deterministic part id, one undo/redo', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const r = api.execute(batch(0, [arc()]))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.affected.partIds).toEqual(['part-arc-r0-0'])
    const part = findPart(session.document, 'part-arc-r0-0')
    expect(part.name).toBe('Arc')
    const counts = countArcGeometry({ spanDegrees: 270, arcSegments: 6, tubeSegments: 8, caps: true })
    expect(counts).toEqual({ vertices: 58, faces: 64 })
    expect(part.mesh.vertices).toHaveLength(58)
    expect(part.mesh.faces).toHaveLength(64)
    expect(part.mesh.faces[0].id).toContain('part-arc-r0-0-face-')
    expect(session.revision).toBe(1)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.document.parts).toHaveLength(0)
    expect(session.redo()).toBe(true)
    expect(session.document.parts).toHaveLength(1)
  })

  it('executeAsync creates arc', async () => {
    const { session, api } = setup(createProject())
    const r = await api.executeAsync(batch(0, [arc({ spanDegrees: 90, arcSegments: 2, tubeSegments: 4 })]))
    expect(r.ok).toBe(true)
    expect(session.document.parts).toHaveLength(1)
  })

  it('transform, parent, name, baseColor, smooth respected', () => {
    const doc = createProject({ groups: [createGroup({ id: 'g1', name: 'G' })] })
    const { session, api } = setup(doc)
    const s = Math.SQRT1_2
    const r = api.execute(batch(0, [arc({
      position: { x: 5, y: 6, z: 7 },
      rotation: { x: 0, y: s, z: 0, w: s },
      scale: { x: 2, y: 1, z: 3 },
      name: 'Bend', baseColor: [9, 8, 7, 255], parentGroupId: 'g1', smoothShading: true,
      spanDegrees: 90, arcSegments: 2, tubeSegments: 4,
    })]))
    expect(r.ok).toBe(true)
    const part = findPart(session.document, 'part-arc-r0-0')
    expect(part.parentGroupId).toBe('g1')
    expect(part.name).toBe('Bend')
    expect(part.position).toEqual({ x: 5, y: 6, z: 7 })
    expect(part.scale).toEqual({ x: 2, y: 1, z: 3 })
    expect(part.rotation.y).toBeCloseTo(s, EPS)
    for (const f of part.mesh.faces) {
      expect(f.baseColor).toEqual([9, 8, 7, 255])
      if (f.id.includes('-face-side-')) expect(f.smoothShading).toBe(true)
      else expect(f.smoothShading).toBeUndefined()
    }
    if (r.ok) expect(r.affected.groupIds).toContain('g1')
  })

  it('unknown parent rejects untouched', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const r = api.execute(batch(0, [arc({ parentGroupId: 'nope' })]))
    expect(r.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
  })

  it('per-command face budget: over cap rejects before change, revision untouched', () => {
    // 256*16=4096 side + 32 cap tris = 4128 > 4096
    const start = createProject()
    const { session, api } = setup(start)
    const r = api.execute(batch(0, [arc({ arcSegments: 256, tubeSegments: 16, caps: true })]))
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.issues).toContainEqual(expect.objectContaining({ code: 'expansion-budget-exceeded', path: 'commands[0].arcSegments', field: 'arcSegments' }))
    }
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(MAX_EXPANSION_FACES_PER_COMMAND).toBe(4096)
  })

  it('batch budget: arc siblings summing over batch face cap reject whole batch', () => {
    // each: 64*16=1024 side +32 caps=1056 faces; 8 arcs = 8448 > 8192
    const start = createProject()
    const { session, api } = setup(start)
    const cmds = Array.from({ length: 8 }, () => arc({ arcSegments: 64, tubeSegments: 16, spanDegrees: 90 }))
    const r = api.execute(batch(0, cmds))
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.issues).toContainEqual(expect.objectContaining({ code: 'expansion-budget-exceeded', commandIndex: 7 }))
    }
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('compact counts reconcile (one test)', () => {
    const { session, api } = setup(createProject())
    const r = api.execute(batch(0, [arc({ spanDegrees: 90, arcSegments: 2, tubeSegments: 4 })], { includeCompactResult: true }))
    expect(r.ok).toBe(true)
    if (!r.ok || !r.compact) return
    const counts = countArcGeometry({ spanDegrees: 90, arcSegments: 2, tubeSegments: 4, caps: true })
    expect(r.compact.added.partCount).toBe(1)
    expect(r.compact.added.faceCount).toBe(counts.faces) // 8 side + 8 cap =16
    expect(r.compact.totals.partCount).toBe(1)
    expect(r.compact.totals.faceCount).toBe(counts.faces)
    expect(r.compact.faceDelta).toBe(counts.faces)
    expect(session.document.parts[0].mesh.faces).toHaveLength(counts.faces)
  })

  it('archive round-trip preserves geometry+ids', () => {
    const { session, api } = setup(createProject())
    expect(api.execute(batch(0, [arc()])).ok).toBe(true)
    const doc = session.document
    const decoded = decodeProjectArchive(encodeProjectArchive(doc))
    expect(decoded).toEqual(doc)
    const part = findPart(decoded, 'part-arc-r0-0')
    expect(part.mesh.vertices.map((v) => v.id)).toEqual(doc.parts[0].mesh.vertices.map((v) => v.id))
    expect(part.mesh.faces.map((f) => f.id)).toEqual(doc.parts[0].mesh.faces.map((f) => f.id))
  })
})

// --- paint / export canvas stubs (pattern from scatterParts.test.ts) ----------
class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data)
    this.width = width; this.height = height
  }
}
class TestCanvasContext {
  private image: TestImageData | null = null
  translate(): void {}
  scale(): void {}
  putImageData(image: TestImageData): void { this.image = image }
  encode(): Uint8Array {
    if (!this.image) throw new Error('no image')
    return encodePng({ width: this.image.width, height: this.image.height, data: this.image.data, channels: 4, depth: 8 })
  }
}
class TestCanvas {
  width = 1; height = 1
  private readonly context = new TestCanvasContext()
  getContext(): TestCanvasContext { return this.context }
  toBlob(cb: (b: Blob | null) => void, _t?: string, _q?: number): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length); copy.set(bytes)
    cb(new Blob([copy], { type: 'image/png' }))
  }
}
class TestFileReader {
  result: ArrayBuffer | null = null
  onloadend: (() => void) | null = null
  readAsArrayBuffer(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => { this.result = buffer; this.onloadend?.() })
  }
}
beforeAll(() => {
  vi.stubGlobal('document', { createElement: (tag: string) => {
    if (tag !== 'canvas') throw new Error(`unexpected ${tag}`)
    return new TestCanvas()
  } })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close: () => {} }))
})
afterAll(() => { vi.unstubAllGlobals() })

describe('create-arc paint + export demo', () => {
  it('paint one face after make-face-paintable (solid fill)', () => {
    const { session, api } = setup(createProject())
    expect(api.execute(batch(0, [arc()])).ok).toBe(true)
    const faceId = 'part-arc-r0-0-face-side-0-0'
    expect(api.execute(batch(1, [{ type: 'make-face-paintable', faceId }])).ok).toBe(true)
    expect(api.execute(batch(2, [{ type: 'fill-face', faceId, color: [255, 0, 0, 255] }])).ok).toBe(true)
    const face = findPart(session.document, 'part-arc-r0-0').mesh.faces.find((f) => f.id === faceId)!
    expect(face.textureId).not.toBeNull()
    expect(face.slot).not.toBeNull()
  })

  it('GLB export: arc node present, positions on-radius band', async () => {
    const { session, api } = setup(createProject())
    expect(api.execute(batch(0, [arc({ spanDegrees: 270, arcSegments: 6, tubeSegments: 8 })])).ok).toBe(true)
    const bytes = new Uint8Array(await exportProjectGlb(session.document))
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    expect(view.getUint32(0, true)).toBe(0x46546c67)
    const jsonLen = view.getUint32(12, true)
    const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)).replace(/\0+$/u, ''))
    const node = (json.nodes ?? []).find((n: { name?: string }) => n.name === 'Arc')
    expect(node).toBeDefined()
    const prim = json.meshes[node.mesh].primitives[0]
    const accessor = json.accessors[prim.attributes.POSITION]
    const bv = json.bufferViews[accessor.bufferView]
    // binary chunk starts after JSON chunk (20 + jsonLen), padded to 4; header 8 bytes
    const binStart = 20 + jsonLen + 8
    const base = binStart + (bv.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
    expect(accessor.count).toBeGreaterThan(0)
    for (let i = 0; i < accessor.count; i += 1) {
      const x = view.getFloat32(base + i * 12, true)
      const y = view.getFloat32(base + i * 12 + 4, true)
      const d = Math.hypot(x, view.getFloat32(base + i * 12 + 8, true))
      // cap centres at exactly radius also inside band
      expect(d).toBeGreaterThanOrEqual(2 - 0.5 - 1e-4)
      expect(d).toBeLessThanOrEqual(2 + 0.5 + 1e-4)
      expect(Math.abs(y)).toBeLessThanOrEqual(0.5 + 1e-4)
    }
  })
})
