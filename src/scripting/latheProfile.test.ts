import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import { createGroup, createProject, type Mesh, type PartRecord, type ProjectDocument, type Vec3 } from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import {
  MAX_LATHE_PROFILE_POINTS,
  MAX_LATHE_SEGMENTS,
  MIN_LATHE_SEGMENTS,
  countLatheGeometry,
  createLatheMesh,
  createLathePart,
  type LatheProfilePoint,
} from '../editor/primitives'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { exportProjectGlb } from '../export/exportGlb'
import { createLiveEditorApi } from './liveEditorApi'
import { MAX_EXPANSION_FACES_PER_COMMAND, validateEditBatch } from './editDsl'
import {
  MAX_LATHE_PROFILE_POINTS as DECL_MAX_POINTS,
  MAX_LATHE_SEGMENTS as DECL_MAX_SEGMENTS,
  MIN_LATHE_SEGMENTS as DECL_MIN_SEGMENTS,
} from './editBatchDeclarations'

const EPS = 1e-9
const HOUSING: LatheProfilePoint[] = [
  { radius: 0, height: -1 },
  { radius: 2, height: -1 },
  { radius: 2, height: 0 },
  { radius: 1, height: 0 },
  { radius: 1, height: 1 },
  { radius: 0, height: 1 },
]
const CUP: LatheProfilePoint[] = [
  { radius: 0, height: 0 },
  { radius: 2, height: 0 },
  { radius: 2, height: 2 },
  { radius: 1.8, height: 2 },
  { radius: 1.8, height: 0.5 },
  { radius: 0, height: 0.5 },
]

function opts(over: Record<string, unknown> = {}) {
  return {
    idPrefix: 'lathe1',
    profile: HOUSING,
    segments: 8,
    ...over,
  } as Parameters<typeof createLatheMesh>[0]
}
function pos(mesh: Mesh, id: string): Vec3 {
  const v = mesh.vertices.find((c) => c.id === id)
  if (!v) throw new Error(`missing vertex ${id}`)
  return v.position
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
    for (let i = 1; i < pts.length - 1; i += 1) v += dot(pts[0], cross(pts[i], pts[i + 1])) / 6
  }
  return v
}
function radialDot(mesh: Mesh, faceId: string): number {
  const c = faceCentroid(mesh, faceId)
  return dot(faceNormal(mesh, faceId), { x: c.x, y: 0, z: c.z })
}

describe('createLatheMesh geometry', () => {
  it('stepped housing: exact counts, poles, band tris/quads, ids', () => {
    const mesh = createLatheMesh(opts())
    // 4 non-pole rings*8 + 2 poles = 34; bands: tri,quad,quad,quad,tri = 5*8=40
    expect(countLatheGeometry({ profile: HOUSING, segments: 8 })).toEqual({ vertices: 34, faces: 40 })
    expect(mesh.vertices).toHaveLength(34)
    expect(mesh.faces).toHaveLength(40)
    expect(new Set(mesh.vertices.map((v) => v.id)).size).toBe(34)
    expect(new Set(mesh.faces.map((f) => f.id)).size).toBe(40)
    expect(pos(mesh, 'lathe1-vertex-pole-start')).toEqual({ x: 0, y: -1, z: 0 })
    expect(pos(mesh, 'lathe1-vertex-pole-end')).toEqual({ x: 0, y: 1, z: 0 })
    expect(pos(mesh, 'lathe1-vertex-ring-1-0')).toEqual({ x: 2, y: -1, z: 0 })
    expect(pos(mesh, 'lathe1-vertex-ring-3-0')).toEqual({ x: 1, y: 0, z: 0 })
    // ring angle 0 = +X toward +Z: j=2 of 8 is at +Z
    const p2 = pos(mesh, 'lathe1-vertex-ring-1-2')
    expect(p2.x).toBeCloseTo(0, EPS); expect(p2.z).toBeCloseTo(2, EPS); expect(p2.y).toBeCloseTo(-1, EPS)
    for (let band = 0; band < 5; band += 1) {
      const faces = mesh.faces.filter((f) => f.id.includes(`-face-band-${band}-`))
      expect(faces).toHaveLength(8)
      const expectTris = band === 0 || band === 4
      for (const f of faces) expect(f.vertexIds).toHaveLength(expectTris ? 3 : 4)
    }
    // no cap vertices/faces: both ends already poles
    expect(mesh.vertices.some((v) => v.id.includes('cap'))).toBe(false)
    expect(mesh.faces.some((f) => f.id.includes('cap'))).toBe(false)
  })

  it('closed=true on pole-ended profile is identical topology (caps ignored at poles)', () => {
    const a = createLatheMesh(opts())
    const b = createLatheMesh(opts({ closed: true }))
    expect(b.vertices.map((v) => v.id)).toEqual(a.vertices.map((v) => v.id))
    expect(b.faces.map((f) => f.id)).toEqual(a.faces.map((f) => f.id))
  })

  it('no degenerate faces: unique vertex ids per face, positive area', () => {
    for (const profile of [HOUSING, CUP]) {
      const mesh = createLatheMesh(opts({ profile }))
      for (const f of mesh.faces) {
        expect(new Set(f.vertexIds).size, f.id).toBe(f.vertexIds.length)
        const n = faceNormal(mesh, f.id)
        expect(Math.hypot(n.x, n.y, n.z), f.id).toBeGreaterThan(0)
      }
    }
  })

  it('seam welded: exactly `segments` vertices per ring, no duplicate positions', () => {
    const mesh = createLatheMesh(opts())
    for (const ring of [1, 2, 3, 4]) {
      expect(mesh.vertices.filter((v) => v.id.includes(`-vertex-ring-${ring}-`))).toHaveLength(8)
    }
    expect(mesh.vertices.some((v) => v.id.includes('-vertex-ring-1-8'))).toBe(false)
    const keys = new Set(mesh.vertices.map((v) => `${v.position.x.toFixed(9)},${v.position.y.toFixed(9)},${v.position.z.toFixed(9)}`))
    expect(keys.size).toBe(mesh.vertices.length)
  })

  it('open cylinder: closed=false leaves annular holes; closed=true fan-caps both ends', () => {
    const profile: LatheProfilePoint[] = [{ radius: 1, height: -1 }, { radius: 1, height: 1 }]
    const open = createLatheMesh(opts({ profile, segments: 4 }))
    expect(countLatheGeometry({ profile, segments: 4, closed: false })).toEqual({ vertices: 8, faces: 4 })
    expect(open.vertices).toHaveLength(8)
    expect(open.faces).toHaveLength(4)
    expect(open.faces.every((f) => f.vertexIds.length === 4)).toBe(true)

    const capped = createLatheMesh(opts({ profile, segments: 4, closed: true }))
    expect(countLatheGeometry({ profile, segments: 4, closed: true })).toEqual({ vertices: 10, faces: 12 })
    expect(capped.vertices).toHaveLength(10)
    expect(capped.faces).toHaveLength(12)
    expect(pos(capped, 'lathe1-vertex-cap-start')).toEqual({ x: 0, y: -1, z: 0 })
    expect(pos(capped, 'lathe1-vertex-cap-end')).toEqual({ x: 0, y: 1, z: 0 })
    for (const f of capped.faces.filter((x) => x.id.includes('-face-cap-start-'))) {
      expect(faceNormal(capped, f.id).y).toBeLessThan(0)
    }
    for (const f of capped.faces.filter((x) => x.id.includes('-face-cap-end-'))) {
      expect(faceNormal(capped, f.id).y).toBeGreaterThan(0)
    }
    expect(signedVolume(capped)).toBeGreaterThan(0)
    expect(signedVolume(open)).toBeGreaterThan(0) // side-only divergence sum still positive here, documented not used as closure proof
  })

  it('one pole only: start pole fan, open far end unless closed', () => {
    const profile: LatheProfilePoint[] = [{ radius: 0, height: -1 }, { radius: 1, height: 1 }]
    const open = createLatheMesh(opts({ profile, segments: 4 }))
    expect(countLatheGeometry({ profile, segments: 4 })).toEqual({ vertices: 5, faces: 4 })
    expect(open.faces.every((f) => f.vertexIds.length === 3)).toBe(true)
    const capped = createLatheMesh(opts({ profile, segments: 4, closed: true }))
    // +1 cap centre, +4 cap triangles only at the open (end) side
    expect(countLatheGeometry({ profile, segments: 4, closed: true })).toEqual({ vertices: 6, faces: 8 })
    expect(capped.faces.filter((f) => f.id.includes('cap-start'))).toHaveLength(0)
    expect(capped.faces.filter((f) => f.id.includes('cap-end'))).toHaveLength(4)
    expect(capped.vertices.some((v) => v.id.includes('cap-start'))).toBe(false)
  })

  it('hollow cup: outer/rim/inner normals + counts', () => {
    const mesh = createLatheMesh(opts({ profile: CUP }))
    expect(countLatheGeometry({ profile: CUP, segments: 8 })).toEqual({ vertices: 34, faces: 40 })
    // band0 bottom pole fan faces down
    for (const f of mesh.faces.filter((x) => x.id.includes('-face-band-0-'))) expect(faceNormal(mesh, f.id).y).toBeLessThan(0)
    // band1 upward outer wall: outward radial
    for (const f of mesh.faces.filter((x) => x.id.includes('-face-band-1-'))) expect(radialDot(mesh, f.id)).toBeGreaterThan(0)
    // band2 top rim traversed inward: faces up (+Y)
    for (const f of mesh.faces.filter((x) => x.id.includes('-face-band-2-'))) expect(faceNormal(mesh, f.id).y).toBeGreaterThan(0)
    // band3 downward inner wall: normals toward axis/cavity (negative radial dot)
    for (const f of mesh.faces.filter((x) => x.id.includes('-face-band-3-'))) expect(radialDot(mesh, f.id)).toBeLessThan(0)
    // band4 inner floor to pole: faces up into cavity
    for (const f of mesh.faces.filter((x) => x.id.includes('-face-band-4-'))) expect(faceNormal(mesh, f.id).y).toBeGreaterThan(0)
    expect(signedVolume(mesh)).toBeGreaterThan(0)
  })

  it('winding: housing signed volume >0 with per-segment normal directions; reversed profile flips facing', () => {
    const mesh = createLatheMesh(opts())
    expect(signedVolume(mesh)).toBeGreaterThan(0)
    // band0 bottom fan down
    for (const f of mesh.faces.filter((x) => x.id.includes('-face-band-0-'))) expect(faceNormal(mesh, f.id).y).toBeLessThan(0)
    // band1 up outer wall outward
    for (const f of mesh.faces.filter((x) => x.id.includes('-face-band-1-'))) expect(radialDot(mesh, f.id)).toBeGreaterThan(0)
    // band2 inward shoulder at h=0 faces up
    for (const f of mesh.faces.filter((x) => x.id.includes('-face-band-2-'))) expect(faceNormal(mesh, f.id).y).toBeGreaterThan(0)
    // band3 up outer wall outward
    for (const f of mesh.faces.filter((x) => x.id.includes('-face-band-3-'))) expect(radialDot(mesh, f.id)).toBeGreaterThan(0)
    // band4 top pole fan up
    for (const f of mesh.faces.filter((x) => x.id.includes('-face-band-4-'))) expect(faceNormal(mesh, f.id).y).toBeGreaterThan(0)
    // reversing profile order reverses facing (documented; no normalization)
    const reversed = createLatheMesh(opts({ profile: [...HOUSING].reverse() }))
    expect(signedVolume(reversed)).toBeLessThan(0)
  })

  it('smoothShading: band faces smooth incl pole fans, closure caps flat; default flat', () => {
    const profile: LatheProfilePoint[] = [{ radius: 1, height: -1 }, { radius: 1, height: 1 }]
    const smooth = createLatheMesh(opts({ profile, segments: 4, closed: true, smoothShading: true }))
    for (const f of smooth.faces) {
      if (f.id.includes('-face-band-')) expect(f.smoothShading).toBe(true)
      else expect(f.smoothShading).toBeUndefined()
    }
    const poleSmooth = createLatheMesh(opts({ smoothShading: true }))
    for (const f of poleSmooth.faces) expect(f.smoothShading).toBe(true)
    const flat = createLatheMesh(opts())
    for (const f of flat.faces) expect(f.smoothShading).toBeUndefined()
  })

  it('baseColor applied to all faces', () => {
    const mesh = createLatheMesh(opts({ baseColor: [10, 20, 30, 255] as const }))
    for (const f of mesh.faces) expect(f.baseColor).toEqual([10, 20, 30, 255])
  })

  it('collinear continuing adjacent segments and height-equal shoulders are legal', () => {
    expect(() => createLatheMesh(opts({
      profile: [{ radius: 1, height: -1 }, { radius: 1, height: 0 }, { radius: 1, height: 1 }],
      segments: 4,
    }))).not.toThrow()
    expect(() => createLatheMesh(opts())).not.toThrow() // housing has h-equal shoulders
  })

  it('builder rejects invalid profiles/segments/options', () => {
    const bad: Array<Record<string, unknown>> = [
      { profile: [] },
      { profile: [{ radius: 1, height: 0 }] },
      { profile: Array.from({ length: MAX_LATHE_PROFILE_POINTS + 1 }, (_, i) => ({ radius: 1, height: i })) },
      { profile: [{ radius: -1, height: 0 }, { radius: 1, height: 1 }] },
      { profile: [{ radius: Number.NaN, height: 0 }, { radius: 1, height: 1 }] },
      { profile: [{ radius: 1, height: Number.POSITIVE_INFINITY }, { radius: 1, height: 1 }] },
      // interior pole
      { profile: [{ radius: 1, height: -1 }, { radius: 0, height: 0 }, { radius: 1, height: 1 }] },
      // duplicate consecutive
      { profile: [{ radius: 1, height: -1 }, { radius: 1, height: -1 }, { radius: 1, height: 1 }] },
      // both-pole only segment
      { profile: [{ radius: 0, height: -1 }, { radius: 0, height: 1 }] },
      // bowtie proper crossing
      { profile: [{ radius: 1, height: -1 }, { radius: 2, height: 1 }, { radius: 1, height: 1 }, { radius: 2, height: -1 }] },
      // adjacent backtrack overlap
      { profile: [{ radius: 1, height: -1 }, { radius: 1, height: 1 }, { radius: 1, height: 0 }] },
      // loop pinch: non-adjacent endpoint touch (revisits first point)
      { profile: [{ radius: 1, height: -1 }, { radius: 2, height: -1 }, { radius: 2, height: 1 }, { radius: 1, height: 1 }, { radius: 1, height: -1 }] },
      // collinear overlapping non-adjacent segments on h=0
      { profile: [{ radius: 1, height: 0 }, { radius: 3, height: 0 }, { radius: 3, height: 1 }, { radius: 2, height: 0 }, { radius: 4, height: 0 }] },
      { segments: 2 }, { segments: 3.5 }, { segments: MAX_LATHE_SEGMENTS + 1 }, { segments: Number.NaN },
      { closed: 'yes' }, { smoothShading: 1 },
      { profile: 'nope' },
      { profile: [{ radius: 1 }, { radius: 1, height: 1 }] },
    ]
    for (const over of bad) {
      expect(() => createLatheMesh(opts(over)), JSON.stringify(over)).toThrow()
    }
    expect(() => createLatheMesh(opts({ segments: MIN_LATHE_SEGMENTS }))).not.toThrow()
    expect(() => createLatheMesh(opts({ segments: MAX_LATHE_SEGMENTS }))).not.toThrow()
  })

  it('declaration constants mirror builder constants', () => {
    expect(DECL_MAX_SEGMENTS).toBe(MAX_LATHE_SEGMENTS)
    expect(DECL_MIN_SEGMENTS).toBe(MIN_LATHE_SEGMENTS)
    expect(DECL_MAX_POINTS).toBe(MAX_LATHE_PROFILE_POINTS)
    expect(MIN_LATHE_SEGMENTS).toBe(3)
    expect(MAX_LATHE_SEGMENTS).toBe(256)
    expect(MAX_LATHE_PROFILE_POINTS).toBe(64)
  })

  it('createLathePart builds part with deterministic ids from part id', () => {
    const part = createLathePart({ id: 'my-lathe', name: 'Lathe', profile: HOUSING, segments: 4 })
    expect(part.id).toBe('my-lathe')
    expect(part.mesh.vertices[0].id).toBe('my-lathe-vertex-pole-start')
    expect(part.mesh.faces.some((f) => f.id === 'my-lathe-face-band-0-0')).toBe(true)
  })
})

// --- DSL / planner -----------------------------------------------------------

function setup(document: ProjectDocument) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({ session, getPartViewState: () => createPartViewState({}) })
  return { session, api }
}
const batch = (baseRevision: number, commands: unknown[], extra: object = {}) => ({ dslVersion: 1, baseRevision, ...extra, commands })

function lathe(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'lathe-profile',
    position: { x: 0, y: 0, z: 0 },
    profile: HOUSING.map((p) => ({ ...p })),
    segments: 8,
    ...over,
  }
}
function findPart(doc: ProjectDocument, id: string): PartRecord {
  const p = doc.parts.find((c) => c.id === id)
  if (!p) throw new Error(`missing part ${id}`)
  return p
}

describe('lathe-profile DSL validation', () => {
  const wrap = (c: unknown) => batch(0, [c])
  it('accepts minimal and full', () => {
    expect(validateEditBatch(wrap(lathe()))).toEqual([])
    expect(validateEditBatch(wrap(lathe({
      rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 2, z: 1 }, name: 'Housing',
      baseColor: [1, 2, 3, 255], parentGroupId: null, closed: true, smoothShading: true,
    })))).toEqual([])
    expect(validateEditBatch(wrap(lathe({ segments: 3 })))).toEqual([])
    // collinear continuing legal
    expect(validateEditBatch(wrap(lathe({
      profile: [{ radius: 1, height: -1 }, { radius: 1, height: 0 }, { radius: 1, height: 1 }],
    })))).toEqual([])
  })
  it('requires position, profile, segments', () => {
    for (const field of ['position', 'profile', 'segments']) {
      const c = lathe(); delete c[field]
      const issues = validateEditBatch(wrap(c))
      expect(issues, field).toContainEqual(expect.objectContaining({ code: 'missing-field', path: `commands[0].${field}` }))
    }
  })
  it('rejects invalid profile/segments/closed/smooth/unknown with distinct codes', () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ segments: 2 }, 'invalid-segments', 'segments'],
      [{ segments: 2.5 }, 'invalid-segments', 'segments'],
      [{ segments: MAX_LATHE_SEGMENTS + 1 }, 'invalid-segments', 'segments'],
      [{ closed: 'yes' }, 'invalid-lathe-closure', 'closed'],
      [{ smoothShading: 'yes' }, 'invalid-smooth-shading', 'smoothShading'],
      [{ bogus: 1 }, 'unknown-field', 'bogus'],
      [{ profile: [] }, 'invalid-lathe-profile', 'profile'],
      [{ profile: [{ radius: 1, height: 0 }] }, 'invalid-lathe-profile', 'profile'],
      [{ profile: Array.from({ length: MAX_LATHE_PROFILE_POINTS + 1 }, (_, i) => ({ radius: 1, height: i })) }, 'invalid-lathe-profile', 'profile'],
      [{ profile: 'nope' }, 'invalid-lathe-profile', 'profile'],
      [{ profile: [{ radius: 1 }, { radius: 1, height: 1 }] }, 'invalid-lathe-height', 'profile[0].height'],
      [{ profile: [{ radius: 1, height: 0, bogus: 1 }, { radius: 1, height: 1 }] }, 'invalid-lathe-profile', 'profile[0].bogus'],
      [{ profile: [{ radius: -1, height: 0 }, { radius: 1, height: 1 }] }, 'invalid-lathe-radius', 'profile[0].radius'],
      [{ profile: [{ radius: Number.NaN, height: 0 }, { radius: 1, height: 1 }] }, 'invalid-lathe-radius', 'profile[0].radius'],
      [{ profile: [{ radius: 1, height: Number.POSITIVE_INFINITY }, { radius: 1, height: 1 }] }, 'invalid-lathe-height', 'profile[0].height'],
      [{ profile: [{ radius: 1, height: -1 }, { radius: 0, height: 0 }, { radius: 1, height: 1 }] }, 'invalid-lathe-pole', 'profile[1].radius'],
      [{ profile: [{ radius: 1, height: -1 }, { radius: 1, height: -1 }, { radius: 1, height: 1 }] }, 'degenerate-lathe-segment', 'profile[1]'],
      [{ profile: [{ radius: 0, height: -1 }, { radius: 0, height: 1 }] }, 'degenerate-lathe-segment', 'profile'],
      [{ profile: [{ radius: 1, height: -1 }, { radius: 2, height: 1 }, { radius: 1, height: 1 }, { radius: 2, height: -1 }] }, 'self-intersecting-lathe-profile', 'profile'],
      [{ profile: [{ radius: 1, height: -1 }, { radius: 1, height: 1 }, { radius: 1, height: 0 }] }, 'self-intersecting-lathe-profile', 'profile'],
      [{ profile: [{ radius: 1, height: -1 }, { radius: 2, height: -1 }, { radius: 2, height: 1 }, { radius: 1, height: 1 }, { radius: 1, height: -1 }] }, 'self-intersecting-lathe-profile', 'profile'],
      [{ profile: [{ radius: 1, height: 0 }, { radius: 3, height: 0 }, { radius: 3, height: 1 }, { radius: 2, height: 0 }, { radius: 4, height: 0 }] }, 'self-intersecting-lathe-profile', 'profile'],
    ]
    for (const [over, code, field] of cases) {
      const issues = validateEditBatch(wrap(lathe(over)))
      expect(issues, JSON.stringify(over)).toContainEqual(
        expect.objectContaining({ code, path: `commands[0].${field}` }),
      )
    }
  })
})

describe('lathe-profile planner', () => {
  it('demo: stepped housing one command, deterministic part id, one undo/redo', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const r = api.execute(batch(0, [lathe()]))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.affected.partIds).toEqual(['part-lathe-r0-0'])
    const part = findPart(session.document, 'part-lathe-r0-0')
    expect(part.name).toBe('Lathe')
    const counts = countLatheGeometry({ profile: HOUSING, segments: 8 })
    expect(counts).toEqual({ vertices: 34, faces: 40 })
    expect(part.mesh.vertices).toHaveLength(34)
    expect(part.mesh.faces).toHaveLength(40)
    expect(part.mesh.faces[0].id).toContain('part-lathe-r0-0-face-')
    expect(session.revision).toBe(1)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.redo()).toBe(true)
    expect(session.document.parts).toHaveLength(1)
  })

  it('executeAsync creates lathe', async () => {
    const { session, api } = setup(createProject())
    const r = await api.executeAsync(batch(0, [lathe({ segments: 4 })]))
    expect(r.ok).toBe(true)
    expect(session.document.parts).toHaveLength(1)
  })

  it('transform, parent, name, baseColor, smooth respected', () => {
    const doc = createProject({ groups: [createGroup({ id: 'g1', name: 'G' })] })
    const { session, api } = setup(doc)
    const s = Math.SQRT1_2
    const r = api.execute(batch(0, [lathe({
      position: { x: 5, y: 6, z: 7 },
      rotation: { x: 0, y: s, z: 0, w: s },
      scale: { x: 2, y: 1, z: 3 },
      name: 'Housing', baseColor: [9, 8, 7, 255], parentGroupId: 'g1', smoothShading: true,
      segments: 4,
    })]))
    expect(r.ok).toBe(true)
    const part = findPart(session.document, 'part-lathe-r0-0')
    expect(part.parentGroupId).toBe('g1')
    expect(part.name).toBe('Housing')
    expect(part.position).toEqual({ x: 5, y: 6, z: 7 })
    expect(part.scale).toEqual({ x: 2, y: 1, z: 3 })
    expect(part.rotation.y).toBeCloseTo(s, EPS)
    for (const f of part.mesh.faces) {
      expect(f.baseColor).toEqual([9, 8, 7, 255])
      expect(f.smoothShading).toBe(true) // all bands, no caps (pole ends)
    }
    if (r.ok) expect(r.affected.groupIds).toContain('g1')
  })

  it('unknown parent rejects untouched', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const r = api.execute(batch(0, [lathe({ parentGroupId: 'nope' })]))
    expect(r.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
  })

  const tallProfile = (bands: number): LatheProfilePoint[] =>
    Array.from({ length: bands + 1 }, (_, i) => ({ radius: 1, height: i }))

  it('per-command face budget: over cap rejects on segments, revision untouched', () => {
    // 17 bands * 256 = 4352 > 4096
    const start = createProject()
    const { session, api } = setup(start)
    const r = api.execute(batch(0, [lathe({ profile: tallProfile(17), segments: 256 })]))
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.issues).toContainEqual(expect.objectContaining({ code: 'expansion-budget-exceeded', path: 'commands[0].segments', field: 'segments' }))
    }
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(MAX_EXPANSION_FACES_PER_COMMAND).toBe(4096)
  })

  it('batch budget: siblings summing over batch face cap reject whole batch untouched', () => {
    // each 16 bands*256=4096 faces (at per-command cap); third pushes batch to 12288 > 8192
    const start = createProject()
    const { session, api } = setup(start)
    const cmds = Array.from({ length: 3 }, () => lathe({ profile: tallProfile(16), segments: 256 }))
    const r = api.execute(batch(0, cmds))
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.issues).toContainEqual(expect.objectContaining({ code: 'expansion-budget-exceeded', commandIndex: 2, path: 'commands[2].segments' }))
    }
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('compact counts reconcile (one test)', () => {
    const { session, api } = setup(createProject())
    const r = api.execute(batch(0, [lathe({ segments: 4 })], { includeCompactResult: true }))
    expect(r.ok).toBe(true)
    if (!r.ok || !r.compact) return
    const counts = countLatheGeometry({ profile: HOUSING, segments: 4 })
    expect(counts).toEqual({ vertices: 18, faces: 20 })
    expect(r.compact.added.partCount).toBe(1)
    expect(r.compact.added.faceCount).toBe(counts.faces)
    expect(r.compact.totals.partCount).toBe(1)
    expect(r.compact.totals.faceCount).toBe(counts.faces)
    expect(r.compact.faceDelta).toBe(counts.faces)
    expect(session.document.parts[0].mesh.faces).toHaveLength(counts.faces)
  })

  it('archive round-trip preserves geometry+ids', () => {
    const { session, api } = setup(createProject())
    expect(api.execute(batch(0, [lathe()])).ok).toBe(true)
    const doc = session.document
    const decoded = decodeProjectArchive(encodeProjectArchive(doc))
    expect(decoded).toEqual(doc)
    const part = findPart(decoded, 'part-lathe-r0-0')
    expect(part.mesh.vertices.map((v) => v.id)).toEqual(doc.parts[0].mesh.vertices.map((v) => v.id))
    expect(part.mesh.faces.map((f) => f.id)).toEqual(doc.parts[0].mesh.faces.map((f) => f.id))
    expect(part.mesh.vertices.map((v) => v.position)).toEqual(doc.parts[0].mesh.vertices.map((v) => v.position))
  })
})

// --- paint / export canvas stubs (pattern from createArc.test.ts) ----------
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

describe('lathe-profile paint + export demo', () => {
  it('paint one band: all band-1 faces filled in one batch, neighbours unchanged', () => {
    const { session, api } = setup(createProject())
    expect(api.execute(batch(0, [lathe()])).ok).toBe(true)
    const bandIds = Array.from({ length: 8 }, (_, j) => `part-lathe-r0-0-face-band-1-${j}`)
    expect(api.execute(batch(1, bandIds.map((faceId) => ({ type: 'make-face-paintable', faceId })))).ok).toBe(true)
    const r = api.execute(batch(2, bandIds.map((faceId) => ({ type: 'fill-face', faceId, color: [255, 0, 0, 255] }))))
    expect(r.ok).toBe(true)
    const part = findPart(session.document, 'part-lathe-r0-0')
    for (const id of bandIds) {
      const face = part.mesh.faces.find((f) => f.id === id)!
      expect(face.textureId).not.toBeNull()
      expect(face.slot).not.toBeNull()
    }
    for (const f of part.mesh.faces.filter((x) => !bandIds.includes(x.id))) {
      expect(f.textureId).toBeNull()
    }
  })

  it('GLB export: housing node, radii/heights on profile, triangle count = derived count', async () => {
    const { session, api } = setup(createProject())
    expect(api.execute(batch(0, [lathe({ segments: 8 })])).ok).toBe(true)
    const bytes = new Uint8Array(await exportProjectGlb(session.document))
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    expect(view.getUint32(0, true)).toBe(0x46546c67)
    const jsonLen = view.getUint32(12, true)
    const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)).replace(/\0+$/u, ''))
    const node = (json.nodes ?? []).find((n: { name?: string }) => n.name === 'Lathe')
    expect(node).toBeDefined()
    const prim = json.meshes[node.mesh].primitives[0]
    const accessor = json.accessors[prim.attributes.POSITION]
    const bv = json.bufferViews[accessor.bufferView]
    const binStart = 20 + jsonLen + 8
    const base = binStart + (bv.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
    // Derived triangles: band0 8 tris + bands1-3 24 quads*2 + band4 8 tris = 64 tris,
    // exporter is non-indexed => 192 POSITION vertices.
    const expectedTriangles = 8 + 24 * 2 + 8
    expect(accessor.count).toBe(expectedTriangles * 3)
    // Exporter splits one primitive per face span; total index count is
    // still the derived triangle count times three corners.
    const totalIndices = json.meshes[node.mesh].primitives.reduce(
      (sum: number, p: { indices?: number }) => sum + (p.indices === undefined ? 0 : json.accessors[p.indices].count),
      0,
    )
    expect(totalIndices).toBe(expectedTriangles * 3)
    const radii = [0, 1, 2]
    const heights = [-1, 0, 1]
    for (let i = 0; i < accessor.count; i += 1) {
      const x = view.getFloat32(base + i * 12, true)
      const y = view.getFloat32(base + i * 12 + 4, true)
      const z = view.getFloat32(base + i * 12 + 8, true)
      const d = Math.hypot(x, z)
      expect(radii.some((r) => Math.abs(d - r) < 1e-4), `radius ${d}`).toBe(true)
      expect(heights.some((h) => Math.abs(y - h) < 1e-4), `height ${y}`).toBe(true)
    }
  })
})
