import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import { createGroup, createProject, type Mesh, type PartRecord, type ProjectDocument, type Vec3 } from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import {
  MAX_SWEEP_BEND_DEGREES,
  MAX_SWEEP_PATH_POINTS,
  MAX_SWEEP_SECTION_POINTS,
  MIN_SWEEP_PATH_POINTS,
  MIN_SWEEP_SECTION_POINTS,
  countSweepGeometry,
  createSweepMesh,
  createSweepPart,
  type SweepSectionPoint,
} from '../editor/primitives'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { exportProjectGlb } from '../export/exportGlb'
import { createLiveEditorApi } from './liveEditorApi'
import { validateEditBatch } from './editDsl'
import {
  MAX_SWEEP_BEND_DEGREES as DECL_MAX_BEND,
  MAX_SWEEP_PATH_POINTS as DECL_MAX_PATH,
  MAX_SWEEP_SECTION_POINTS as DECL_MAX_SECTION,
  MIN_SWEEP_PATH_POINTS as DECL_MIN_PATH,
  MIN_SWEEP_SECTION_POINTS as DECL_MIN_SECTION,
} from './editBatchDeclarations'
import { sampleSplineSweepPath } from '../editor/procedural/splineSweep'

const EPS = 1e-9
// CCW square (positive signed area in (x, y)), side 1.
const RECT: SweepSectionPoint[] = [
  { x: -0.5, y: -0.5 },
  { x: 0.5, y: -0.5 },
  { x: 0.5, y: 0.5 },
  { x: -0.5, y: 0.5 },
]
const STRAIGHT: Vec3[] = [{ x: 0, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }]
const BENT: Vec3[] = [{ x: 0, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }, { x: 2, y: 0, z: 2 }]
const SQUARE_LOOP: Vec3[] = [
  { x: 0, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }, { x: 2, y: 0, z: 2 }, { x: 0, y: 0, z: 2 },
]
const SKEW_LOOP: Vec3[] = [
  { x: 0, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }, { x: 3, y: 1, z: 2 },
  { x: 1, y: 2, z: 3 }, { x: -1, y: 1, z: 1 },
]
// Concave L (CCW), area 3.
const L_SECTION: SweepSectionPoint[] = [
  { x: -1, y: -1 }, { x: 1, y: -1 }, { x: 1, y: 0 },
  { x: 0, y: 0 }, { x: 0, y: 1 }, { x: -1, y: 1 },
]
// Asymmetric swept wing planform (CCW, leading edge forward, trailing
// edge aft); no symmetry, so a flipped frame is visible in the vertices.
const ASYM: SweepSectionPoint[] = [
  { x: 0, y: 0 }, { x: 2, y: 0.3 }, { x: 3, y: 1 },
  { x: 1, y: 1.6 }, { x: -0.5, y: 0.8 },
]
const OBLIQUE: Vec3[] = [{ x: 0, y: 0, z: 0 }, { x: 1, y: 2, z: 0.5 }, { x: 2, y: 2.5, z: 2 }]

function opts(over: Record<string, unknown> = {}) {
  return { idPrefix: 'sw1', path: STRAIGHT, section: RECT, ...over } as Parameters<typeof createSweepMesh>[0]
}
function pos(mesh: Mesh, id: string): Vec3 {
  const v = mesh.vertices.find((c) => c.id === id)
  if (!v) throw new Error(`missing vertex ${id}`)
  return v.position
}
function sub(a: Vec3, b: Vec3): Vec3 { return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z } }
function add(a: Vec3, b: Vec3): Vec3 { return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z } }
function scaleV(a: Vec3, s: number): Vec3 { return { x: a.x * s, y: a.y * s, z: a.z * s } }
function cross(a: Vec3, b: Vec3): Vec3 {
  return { x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x }
}
function dot(a: Vec3, b: Vec3): number { return a.x * b.x + a.y * b.y + a.z * b.z }
function norm(a: Vec3): Vec3 { const l = Math.hypot(a.x, a.y, a.z); return { x: a.x / l, y: a.y / l, z: a.z / l } }
function unitNormal(mesh: Mesh, faceId: string): Vec3 {
  const face = mesh.faces.find((f) => f.id === faceId)
  if (!face) throw new Error(`missing face ${faceId}`)
  const [a, b, c] = face.vertexIds.map((id) => pos(mesh, id))
  return norm(cross(sub(b, a), sub(c, a)))
}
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
function expectVec(actual: Vec3, expected: Vec3, label = ''): void {
  expect(actual.x, label).toBeCloseTo(expected.x, 9)
  expect(actual.y, label).toBeCloseTo(expected.y, 9)
  expect(actual.z, label).toBeCloseTo(expected.z, 9)
}

// Independent re-derivation of the documented frame algorithm (Rodrigues
// rotations instead of the builder's quaternion path):
// point tangents = normalized sum of adjacent segment directions (endpoints
// use their single segment); initial normal from the least-aligned world
// axis (X, Y, Z tie order); binormal = normal x tangent; parallel transport
// by the shortest-arc rotation between successive tangents with
// re-orthonormalization; closed loops distribute the end mismatch linearly.
function rotateAbout(v: Vec3, axisUnit: Vec3, angle: number): Vec3 {
  const c = Math.cos(angle); const s = Math.sin(angle)
  return add(add(scaleV(v, c), scaleV(cross(axisUnit, v), s)), scaleV(axisUnit, dot(axisUnit, v) * (1 - c)))
}
function arcRotate(v: Vec3, fromT: Vec3, toT: Vec3): Vec3 {
  const axis = cross(fromT, toT)
  const len = Math.hypot(axis.x, axis.y, axis.z)
  if (len < 1e-15) return v
  const angle = Math.atan2(len, dot(fromT, toT))
  return rotateAbout(v, scaleV(axis, 1 / len), angle)
}
function expectedRingVerts(path: Vec3[], section: SweepSectionPoint[], closed: boolean, hintNormal?: Vec3): Vec3[][] {
  const n = path.length
  const segCount = closed ? n : n - 1
  const dirs: Vec3[] = []
  for (let i = 0; i < segCount; i += 1) {
    dirs.push(norm(sub(path[(i + 1) % n], path[i])))
  }
  const tangents: Vec3[] = path.map((_, i) => {
    if (closed) return norm(add(dirs[(i - 1 + n) % n], dirs[i]))
    if (i === 0) return dirs[0]
    if (i === n - 1) return dirs[n - 2]
    return norm(add(dirs[i - 1], dirs[i]))
  })
  const axes: Vec3[] = [{ x: 1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: 1 }]
  const t0 = tangents[0]
  let normal: Vec3
  if (hintNormal !== undefined) {
    normal = norm(sub(hintNormal, scaleV(t0, dot(hintNormal, t0))))
  } else {
    let axis = axes[0]
    let best = Number.POSITIVE_INFINITY
    for (const a of axes) {
      const d = Math.abs(dot(a, t0))
      if (d < best) { best = d; axis = a }
    }
    normal = norm(sub(axis, scaleV(t0, dot(axis, t0))))
  }
  const normals: Vec3[] = [normal]
  for (let i = 1; i < n; i += 1) {
    const transported = arcRotate(normals[i - 1], tangents[i - 1], tangents[i])
    normal = norm(sub(transported, scaleV(tangents[i], dot(transported, tangents[i]))))
    normals.push(normal)
  }
  if (closed) {
    const transportedBack = arcRotate(normals[n - 1], tangents[n - 1], tangents[0])
    const backN = norm(sub(transportedBack, scaleV(t0, dot(transportedBack, t0))))
    const b0 = cross(normals[0], t0)
    const theta = Math.atan2(dot(b0, backN), dot(normals[0], backN))
    for (let i = 1; i < n; i += 1) {
      normals[i] = rotateAbout(normals[i], tangents[i], (i / n) * theta)
    }
  }
  return path.map((p, i) => {
    const b = cross(normals[i], tangents[i])
    return section.map((s) => add(p, add(scaleV(normals[i], s.x), scaleV(b, s.y))))
  })
}
function expectMeshMatchesIndependent(mesh: Mesh, path: Vec3[], section: SweepSectionPoint[], closed: boolean, hintNormal?: Vec3): void {
  const rings = expectedRingVerts(path, section, closed, hintNormal)
  rings.forEach((ring, i) => {
    ring.forEach((expected, j) => {
      expectVec(pos(mesh, `sw1-vertex-ring-${i}-${j}`), expected, `ring ${i} pt ${j}`)
    })
  })
}

describe('createSweepMesh geometry', () => {
  it('straight path: exact grid positions, counts, ids, capped volume = area*length, outward normals', () => {
    const mesh = createSweepMesh(opts())
    expect(countSweepGeometry({ path: STRAIGHT, section: RECT })).toEqual({ vertices: 8, faces: 6 })
    expect(mesh.vertices).toHaveLength(8)
    expect(mesh.faces).toHaveLength(6)
    expect(new Set(mesh.vertices.map((v) => v.id)).size).toBe(8)
    expect(new Set(mesh.faces.map((f) => f.id)).size).toBe(8 - 2)
    // T0 = +X; least-aligned axis (Y before Z on tie) => N = +Y, B = N x T = -Z.
    expectVec(pos(mesh, 'sw1-vertex-ring-0-0'), { x: 0, y: -0.5, z: 0.5 })
    expectVec(pos(mesh, 'sw1-vertex-ring-0-1'), { x: 0, y: 0.5, z: 0.5 })
    expectVec(pos(mesh, 'sw1-vertex-ring-0-2'), { x: 0, y: 0.5, z: -0.5 })
    expectVec(pos(mesh, 'sw1-vertex-ring-0-3'), { x: 0, y: -0.5, z: -0.5 })
    expectVec(pos(mesh, 'sw1-vertex-ring-1-2'), { x: 2, y: 0.5, z: -0.5 })
    expectMeshMatchesIndependent(mesh, STRAIGHT, RECT, false)
    expect(signedVolume(mesh)).toBeCloseTo(2, 9) // section area 1 * length 2
    // band faces outward: normal . (centroid - spine point) > 0
    for (let j = 0; j < 4; j += 1) {
      const id = `sw1-face-band-0-${j}`
      const c = faceCentroid(mesh, id)
      expect(dot(faceNormal(mesh, id), { x: 0, y: c.y, z: c.z }), id).toBeGreaterThan(0)
    }
    // caps: start -T, end +T; one ngon each, no centre vertex
    const start = mesh.faces.find((f) => f.id === 'sw1-face-cap-start')!
    const end = mesh.faces.find((f) => f.id === 'sw1-face-cap-end')!
    expect(start.vertexIds).toHaveLength(4)
    expect(end.vertexIds).toHaveLength(4)
    expect(unitNormal(mesh, 'sw1-face-cap-start').x).toBeCloseTo(-1, 9)
    expect(unitNormal(mesh, 'sw1-face-cap-end').x).toBeCloseTo(1, 9)
    expect(mesh.vertices.some((v) => v.id.includes('cap'))).toBe(false)
  })

  it('reversed (CW) section flips facing: volume sign flips, cap normals flip', () => {
    const cw = [...RECT].reverse()
    const mesh = createSweepMesh(opts({ section: cw }))
    expect(signedVolume(mesh)).toBeCloseTo(-2, 9)
    expect(unitNormal(mesh, 'sw1-face-cap-start').x).toBeCloseTo(1, 9)
    expect(unitNormal(mesh, 'sw1-face-cap-end').x).toBeCloseTo(-1, 9)
  })

  it('bent L in XZ plane: single shared bend ring, PT-exact interior frame, band continuity', () => {
    const mesh = createSweepMesh(opts({ path: BENT }))
    expect(countSweepGeometry({ path: BENT, section: RECT })).toEqual({ vertices: 12, faces: 10 })
    expect(mesh.vertices).toHaveLength(12)
    // exactly one ring-1 (4 verts): shared between the two bands
    expect(mesh.vertices.filter((v) => v.id.includes('-vertex-ring-1-'))).toHaveLength(4)
    // t1 = normalize(X+Z); N stays +Y; B1 = (1,-0,+? ) Y x t1 = (X - Z)/sqrt2... pinned:
    const s = Math.SQRT1_2
    expectVec(pos(mesh, 'sw1-vertex-ring-1-0'), { x: 2 - 0.5 * s, y: -0.5, z: 0.5 * s })
    expectVec(pos(mesh, 'sw1-vertex-ring-1-1'), { x: 2 - 0.5 * s, y: 0.5, z: 0.5 * s })
    expectVec(pos(mesh, 'sw1-vertex-ring-1-2'), { x: 2 + 0.5 * s, y: 0.5, z: -0.5 * s })
    expectVec(pos(mesh, 'sw1-vertex-ring-2-0'), { x: 1.5, y: -0.5, z: 2 })
    expectMeshMatchesIndependent(mesh, BENT, RECT, false)
    // Adjacent band normals (same section edge j) are not flipped across
    // the bend. At a single exact 90-degree miter the inner-edge quads
    // hinge slightly past 90 degrees (dot ~ -0.18), so the bound here is
    // no-flip; the 45+45 bend below asserts strict dot > 0 continuity.
    for (let j = 0; j < 4; j += 1) {
      const d = dot(unitNormal(mesh, `sw1-face-band-0-${j}`), unitNormal(mesh, `sw1-face-band-1-${j}`))
      expect(d, `edge ${j}`).toBeGreaterThan(-0.5)
    }
    expect(signedVolume(mesh)).toBeGreaterThan(0)
  })

  it('bend in two 45-degree steps: adjacent band normals strictly continuous (dot > 0)', () => {
    const path: Vec3[] = [
      { x: 0, y: 0, z: 0 },
      { x: 2, y: 0, z: 0 },
      { x: 2.7071067811865475, y: 0, z: 0.7071067811865475 },
      { x: 2, y: 0, z: 2 },
    ]
    const mesh = createSweepMesh(opts({ path }))
    expectMeshMatchesIndependent(mesh, path, RECT, false)
    for (let seg = 0; seg < 2; seg += 1) {
      for (let j = 0; j < 4; j += 1) {
        const d = dot(unitNormal(mesh, `sw1-face-band-${seg}-${j}`), unitNormal(mesh, `sw1-face-band-${seg + 1}-${j}`))
        expect(d, `seg ${seg} edge ${j}`).toBeGreaterThan(0)
      }
    }
  })

  it('tiny kink (near-parallel) passes with continuous frames', () => {
    const path: Vec3[] = [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 2, y: 0.01, z: 0 }]
    const mesh = createSweepMesh(opts({ path }))
    expectMeshMatchesIndependent(mesh, path, RECT, false)
    for (let j = 0; j < 4; j += 1) {
      const d = dot(unitNormal(mesh, `sw1-face-band-0-${j}`), unitNormal(mesh, `sw1-face-band-1-${j}`))
      expect(d, `edge ${j}`).toBeGreaterThan(0.99)
    }
  })

  it('170-degree bend passes (below 175 threshold); 178-degree and exact reversal reject', () => {
    const bendPath = (deg: number): Vec3[] => {
      const r = (deg * Math.PI) / 180
      return [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1 + Math.cos(r), y: Math.sin(r), z: 0 }]
    }
    expect(() => createSweepMesh(opts({ path: bendPath(170) }))).not.toThrow()
    expect(() => createSweepMesh(opts({ path: bendPath(178) }))).toThrow(/revers/)
    const exact: Vec3[] = [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }]
    expect(() => createSweepMesh(opts({ path: exact }))).toThrow(/revers/)
    expect(MAX_SWEEP_BEND_DEGREES).toBe(175)
  })

  it('caps on/off counts; closed ignores caps', () => {
    const uncapped = createSweepMesh(opts({ caps: false }))
    expect(countSweepGeometry({ path: STRAIGHT, section: RECT, caps: false })).toEqual({ vertices: 8, faces: 4 })
    expect(uncapped.faces).toHaveLength(4)
    expect(uncapped.faces.some((f) => f.id.includes('cap'))).toBe(false)
    const closedCapped = createSweepMesh(opts({ path: SQUARE_LOOP, closed: true, caps: true }))
    const closedUncapped = createSweepMesh(opts({ path: SQUARE_LOOP, closed: true, caps: false }))
    expect(closedCapped.faces.map((f) => f.id)).toEqual(closedUncapped.faces.map((f) => f.id))
    expect(closedCapped.faces.some((f) => f.id.includes('cap'))).toBe(false)
  })

  it('closed planar square: mismatch 0, exact frames, welded seam, positive volume', () => {
    const mesh = createSweepMesh(opts({ path: SQUARE_LOOP, closed: true }))
    expect(countSweepGeometry({ path: SQUARE_LOOP, section: RECT, closed: true })).toEqual({ vertices: 16, faces: 16 })
    expect(mesh.vertices).toHaveLength(16)
    expect(mesh.vertices.some((v) => v.id.includes('-vertex-ring-4-'))).toBe(false)
    const s = Math.SQRT1_2
    // t0 = normalize(X - Z); N0 = +Y; B0 = Y x t0 = (-X - Z)/sqrt2
    expectVec(pos(mesh, 'sw1-vertex-ring-0-0'), { x: 0.5 * s, y: -0.5, z: 0.5 * s })
    expectVec(pos(mesh, 'sw1-vertex-ring-0-2'), { x: -0.5 * s, y: 0.5, z: -0.5 * s })
    // all ring normals stay +Y (planar loop, zero closure twist)
    for (let i = 0; i < 4; i += 1) {
      const ring = [0, 1, 2, 3].map((j) => pos(mesh, `sw1-vertex-ring-${i}-${j}`))
      const e1 = sub(ring[1], ring[0])
      expect(Math.abs(e1.y)).toBeCloseTo(1, 9)
      expect(e1.x).toBeCloseTo(0, 9); expect(e1.z).toBeCloseTo(0, 9)
    }
    expectMeshMatchesIndependent(mesh, SQUARE_LOOP, RECT, true)
    expect(signedVolume(mesh)).toBeGreaterThan(0)
    // Seam band (3 -> 0) is not flipped: at exact 90-degree corners the
    // mitered band planes hinge 90 degrees, so adjacent same-edge normals
    // are perpendicular (dot ~ 0), never opposed.
    for (let j = 0; j < 4; j += 1) {
      expect(dot(unitNormal(mesh, `sw1-face-band-3-${j}`), unitNormal(mesh, `sw1-face-band-0-${j}`)), `seam ${j}`).toBeGreaterThanOrEqual(-1e-9)
      expect(dot(unitNormal(mesh, `sw1-face-band-2-${j}`), unitNormal(mesh, `sw1-face-band-3-${j}`)), `pre-seam ${j}`).toBeGreaterThanOrEqual(-1e-9)
    }
  })

  it('closed skew loop: distributed closure correction, welded counts, seam continuity', () => {
    const mesh = createSweepMesh(opts({ path: SKEW_LOOP, closed: true }))
    expect(countSweepGeometry({ path: SKEW_LOOP, section: RECT, closed: true })).toEqual({ vertices: 20, faces: 20 })
    expect(mesh.vertices).toHaveLength(20)
    expectMeshMatchesIndependent(mesh, SKEW_LOOP, RECT, true)
    for (let seg = 0; seg < SKEW_LOOP.length; seg += 1) {
      const next = (seg + 1) % SKEW_LOOP.length
      for (let j = 0; j < 4; j += 1) {
        const d = dot(unitNormal(mesh, `sw1-face-band-${seg}-${j}`), unitNormal(mesh, `sw1-face-band-${next}-${j}`))
        expect(d, `seg ${seg} edge ${j}`).toBeGreaterThan(0)
      }
    }
    // no duplicated positions anywhere (welded; generic sections/paths here)
    const keys = new Set(mesh.vertices.map((v) => `${v.position.x.toFixed(9)},${v.position.y.toFixed(9)},${v.position.z.toFixed(9)}`))
    expect(keys.size).toBe(mesh.vertices.length)
  })

  it('no degenerate faces; smoothShading tags bands only, caps flat; baseColor', () => {
    const mesh = createSweepMesh(opts({ path: BENT, smoothShading: true, baseColor: [10, 20, 30, 255] as const }))
    for (const f of mesh.faces) {
      expect(new Set(f.vertexIds).size, f.id).toBe(f.vertexIds.length)
      expect(Math.hypot(...Object.values(faceNormal(mesh, f.id))), f.id).toBeGreaterThan(0)
      expect(f.baseColor).toEqual([10, 20, 30, 255])
      if (f.id.includes('-face-band-')) expect(f.smoothShading).toBe(true)
      else expect(f.smoothShading).toBeUndefined()
    }
    const flat = createSweepMesh(opts({ path: BENT }))
    for (const f of flat.faces) expect(f.smoothShading).toBeUndefined()
  })

  it('concave L section: capped single-ngon ends, positive volume (fan-signed)', () => {
    const mesh = createSweepMesh(opts({ section: L_SECTION }))
    expect(countSweepGeometry({ path: STRAIGHT, section: L_SECTION })).toEqual({ vertices: 12, faces: 8 })
    expect(mesh.faces.find((f) => f.id === 'sw1-face-cap-start')!.vertexIds).toHaveLength(6)
    expect(signedVolume(mesh)).toBeCloseTo(6, 6) // area 3 * length 2
    expect(unitNormal(mesh, 'sw1-face-cap-start').x).toBeCloseTo(-1, 6)
    expect(unitNormal(mesh, 'sw1-face-cap-end').x).toBeCloseTo(1, 6)
  })

  it('collinear continuing path points and collinear section edge points are legal', () => {
    const path: Vec3[] = [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 3, y: 0, z: 0 }]
    expect(() => createSweepMesh(opts({ path }))).not.toThrow()
    const section: SweepSectionPoint[] = [
      { x: -1, y: -1 }, { x: 0, y: -1 }, { x: 1, y: -1 }, { x: 1, y: 1 }, { x: -1, y: 1 },
    ]
    expect(() => createSweepMesh(opts({ section }))).not.toThrow()
  })

  it('sectionAxis pins the initial frame and transports it along an oblique path', () => {
    const hint = { x: 0, y: 1, z: 0 }
    const mesh = createSweepMesh(opts({ path: OBLIQUE, section: ASYM, sectionAxis: hint }))
    const t0 = norm(sub(OBLIQUE[1], OBLIQUE[0]))
    const n0 = norm(sub(hint, scaleV(t0, dot(hint, t0))))
    expectMeshMatchesIndependent(mesh, OBLIQUE, ASYM, false, n0)
    // Widened-hint equivalence: scaling the hint never changes the frame.
    const scaled = createSweepMesh(opts({ path: OBLIQUE, section: ASYM, sectionAxis: { x: 0, y: 5, z: 0 } }))
    scaled.vertices.forEach((vertex, index) => expectVec(vertex.position, mesh.vertices[index].position, `scaled ${index}`))
    // Outward facing + manifold closed shell.
    expect(signedVolume(mesh)).toBeGreaterThan(0)
    expect(mesh.faces).toHaveLength((OBLIQUE.length - 1) * ASYM.length + 2)
    const uses = new Map<string, number>()
    for (const face of mesh.faces) {
      const ids = face.vertexIds
      for (let i = 0; i < ids.length; i += 1) {
        const key = [ids[i], ids[(i + 1) % ids.length]].sort().join('|')
        uses.set(key, (uses.get(key) ?? 0) + 1)
      }
    }
    for (const [key, count] of uses) expect(count, key).toBe(2)
    const rings = expectedRingVerts(OBLIQUE, ASYM, false, n0)
    mesh.faces.forEach((face, index) => {
      if (index >= (OBLIQUE.length - 1) * ASYM.length) {
        expect(face.smoothShading).toBeUndefined()
        return
      }
      const seg = Math.floor(index / ASYM.length)
      const j = index % ASYM.length
      const next = (j + 1) % ASYM.length
      const corners = [
        rings[seg][j], rings[seg + 1][j], rings[seg + 1][next], rings[seg][next],
      ]
      const expectedNormal = norm(cross(sub(corners[1], corners[0]), sub(corners[2], corners[0])))
      const actual = norm(faceNormal(mesh, face.id))
      // Documented band winding: the quad normal keeps the section-edge
      // outward direction (CCW section, B = N x T).
      expect(dot(actual, expectedNormal)).toBeCloseTo(1, 9)
      expect(face.smoothShading).toBeUndefined()
    })
  })

  it('sectionAxis on a closed path keeps the welded seam and distributed twist', () => {
    const hint = { x: 0, y: 0, z: 1 }
    const mesh = createSweepMesh(opts({
      path: SQUARE_LOOP, section: ASYM, closed: true, sectionAxis: hint,
    }))
    expectMeshMatchesIndependent(mesh, SQUARE_LOOP, ASYM, true, hint)
    expect(countSweepGeometry({ path: SQUARE_LOOP, section: ASYM, closed: true }))
      .toEqual({ vertices: SQUARE_LOOP.length * ASYM.length, faces: SQUARE_LOOP.length * ASYM.length })
    expect(mesh.faces.some((f) => f.id.includes('cap'))).toBe(false)
    expect(signedVolume(mesh)).toBeGreaterThan(0)
    const uses = new Map<string, number>()
    for (const face of mesh.faces) {
      const ids = face.vertexIds
      for (let i = 0; i < ids.length; i += 1) {
        const key = [ids[i], ids[(i + 1) % ids.length]].sort().join('|')
        uses.set(key, (uses.get(key) ?? 0) + 1)
      }
    }
    for (const [key, count] of uses) expect(count, key).toBe(2)
  })

  it('omitted sectionAxis is byte-identical to the legacy frame', () => {
    const legacy = createSweepMesh(opts({ path: OBLIQUE, section: ASYM }))
    const explicit = createSweepMesh(opts({ path: OBLIQUE, section: ASYM, sectionAxis: undefined }))
    expect(JSON.stringify(explicit)).toBe(JSON.stringify(legacy))
  })

  it('builder rejects invalid paths, sections and options', () => {
    const manyPath: Vec3[] = Array.from({ length: MAX_SWEEP_PATH_POINTS + 1 }, (_, i) => ({ x: i, y: 0, z: 0 }))
    const manySection: SweepSectionPoint[] = Array.from({ length: MAX_SWEEP_SECTION_POINTS + 1 }, (_, i) => ({ x: i, y: i * i }))
    const bad: Array<Record<string, unknown>> = [
      { path: [] },
      { path: [{ x: 0, y: 0, z: 0 }] },
      { path: manyPath },
      { path: 'nope' },
      { path: [{ x: 0, y: 0, z: 0 }, { x: Number.NaN, y: 0, z: 0 }] },
      { path: [{ x: 0, y: 0, z: 0 }, { x: 1, y: Number.POSITIVE_INFINITY, z: 0 }] },
      { path: [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0 }] },
      { path: [{ x: 0, y: 0, z: 0, bogus: 1 }, { x: 1, y: 0, z: 0 }] },
      // duplicate consecutive / zero-length
      { path: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }] },
      // closed with only 2 points
      { path: STRAIGHT, closed: true },
      // closed repeating first point at end (wrap zero-length)
      { path: [...SQUARE_LOOP, { x: 0, y: 0, z: 0 }], closed: true },
      // section problems
      { section: [] },
      { section: [{ x: 0, y: 0 }, { x: 1, y: 0 }] },
      { section: manySection },
      { section: 'nope' },
      { section: [{ x: Number.NaN, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }] },
      { section: [{ x: 0, y: 0 }, { x: 1, y: Number.POSITIVE_INFINITY }, { x: 0, y: 1 }] },
      { section: [{ x: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }] },
      { section: [{ x: 0, y: 0, bogus: 1 }, { x: 1, y: 0 }, { x: 0, y: 1 }] },
      // duplicate consecutive section point
      { section: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }] },
      // wrap duplicate: last == first
      { section: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 0 }] },
      // zero area: collinear section
      { section: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }] },
      // bowtie self-intersecting (asymmetric, so signed area is non-zero)
      { section: [{ x: 0, y: 0 }, { x: 3, y: 3 }, { x: 3, y: 0 }, { x: 0, y: 1 }] },
      // non-adjacent touch: vertex repeated non-consecutively (figure pinch)
      { section: [{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: 2, y: 2 }, { x: 0, y: 0 }, { x: 0, y: 2 }] },
      // spike backtrack along adjacent edge
      { section: [{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }] },
      { closed: 'yes' },
      { caps: 1 },
      { smoothShading: 'yes' },
      // sectionAxis hint problems: zero, parallel to the first tangent,
      // non-finite/malformed components
      { sectionAxis: { x: 0, y: 0, z: 0 } },
      { sectionAxis: { x: 1, y: 0, z: 0 } },
      { sectionAxis: { x: Number.NaN, y: 0, z: 1 } },
      { sectionAxis: { x: 0, y: 0 } },
      { sectionAxis: 'nope' },
    ]
    for (const over of bad) {
      expect(() => createSweepMesh(opts(over)), JSON.stringify(over)).toThrow()
    }
    // boundary-legal sizes pass
    expect(() => createSweepMesh(opts({
      path: Array.from({ length: MAX_SWEEP_PATH_POINTS }, (_, i) => ({ x: i, y: 0, z: 0 })),
    }))).not.toThrow()
    expect(MIN_SWEEP_PATH_POINTS).toBe(2)
    expect(MIN_SWEEP_SECTION_POINTS).toBe(3)
    expect(MAX_SWEEP_PATH_POINTS).toBe(64)
    expect(MAX_SWEEP_SECTION_POINTS).toBe(32)
  })

  it('declaration constants mirror builder constants', () => {
    expect(DECL_MAX_PATH).toBe(MAX_SWEEP_PATH_POINTS)
    expect(DECL_MIN_PATH).toBe(MIN_SWEEP_PATH_POINTS)
    expect(DECL_MAX_SECTION).toBe(MAX_SWEEP_SECTION_POINTS)
    expect(DECL_MIN_SECTION).toBe(MIN_SWEEP_SECTION_POINTS)
    expect(DECL_MAX_BEND).toBe(MAX_SWEEP_BEND_DEGREES)
  })

  it('createSweepPart builds part with deterministic ids from part id', () => {
    const part = createSweepPart({ id: 'my-sweep', name: 'Sweep', path: STRAIGHT, section: RECT })
    expect(part.id).toBe('my-sweep')
    expect(part.mesh.vertices[0].id).toBe('my-sweep-vertex-ring-0-0')
    expect(part.mesh.faces.some((f) => f.id === 'my-sweep-face-band-0-0')).toBe(true)
    expect(part.mesh.faces.some((f) => f.id === 'my-sweep-face-cap-start')).toBe(true)
  })
})

// --- DSL / planner -----------------------------------------------------------

function setup(document: ProjectDocument) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({ session, getPartViewState: () => createPartViewState({}) })
  return { session, api }
}
const batch = (baseRevision: number, commands: unknown[], extra: object = {}) => ({ dslVersion: 1, baseRevision, ...extra, commands })

function sweep(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'sweep-profile',
    position: { x: 0, y: 0, z: 0 },
    path: BENT.map((p) => ({ ...p })),
    section: RECT.map((p) => ({ ...p })),
    ...over,
  }
}
function findPart(doc: ProjectDocument, id: string): PartRecord {
  const p = doc.parts.find((c) => c.id === id)
  if (!p) throw new Error(`missing part ${id}`)
  return p
}

describe('sweep-profile DSL validation', () => {
  const wrap = (c: unknown) => batch(0, [c])
  it('accepts minimal and full', () => {
    expect(validateEditBatch(wrap(sweep()))).toEqual([])
    expect(validateEditBatch(wrap(sweep({
      rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 2, z: 1 }, name: 'Trim',
      baseColor: [1, 2, 3, 255], parentGroupId: null, closed: false, caps: true, smoothShading: true,
    })))).toEqual([])
    expect(validateEditBatch(wrap(sweep({ path: SQUARE_LOOP.map((p) => ({ ...p })), closed: true })))) .toEqual([])
    expect(validateEditBatch(wrap(sweep({ path: STRAIGHT.map((p) => ({ ...p })) })))).toEqual([])
    expect(validateEditBatch(wrap(sweep({ sectionAxis: { x: 0, y: 1, z: 0 } })))).toEqual([])
    expect(validateEditBatch(wrap(sweep({
      path: OBLIQUE.map((p) => ({ ...p })),
      sectionAxis: { x: 0, y: 1, z: 0 },
    })))).toEqual([])
    expect(validateEditBatch(wrap(sweep({
      path: STRAIGHT.map((p) => ({ ...p })),
      pathInterpolation: 'catmull-rom',
      steps: 4,
      sectionAxis: { x: 0, y: 1, z: 0 },
    })))).toEqual([])
    expect(validateEditBatch(wrap(sweep({
      path: SQUARE_LOOP.map((p) => ({ ...p })),
      closed: true,
      sectionAxis: { x: 0, y: 0, z: 1 },
    })))).toEqual([])
  })
  it('requires position, path, section', () => {
    for (const field of ['position', 'path', 'section']) {
      const c = sweep(); delete c[field]
      const issues = validateEditBatch(wrap(c))
      expect(issues, field).toContainEqual(expect.objectContaining({ code: 'missing-field', path: `commands[0].${field}` }))
    }
  })
  it('rejects invalid path/section/flags with distinct codes', () => {
    const bend178: Vec3[] = [
      { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 },
      { x: 1 + Math.cos((178 * Math.PI) / 180), y: Math.sin((178 * Math.PI) / 180), z: 0 },
    ]
    const bowtie: SweepSectionPoint[] = [{ x: 0, y: 0 }, { x: 3, y: 3 }, { x: 3, y: 0 }, { x: 0, y: 1 }]
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ closed: 'yes' }, 'invalid-sweep-closure', 'closed'],
      [{ caps: 'yes' }, 'invalid-sweep-caps', 'caps'],
      [{ smoothShading: 'yes' }, 'invalid-smooth-shading', 'smoothShading'],
      [{ bogus: 1 }, 'unknown-field', 'bogus'],
      [{ path: [] }, 'invalid-sweep-path', 'path'],
      [{ path: [{ x: 0, y: 0, z: 0 }] }, 'invalid-sweep-path', 'path'],
      [{ path: Array.from({ length: MAX_SWEEP_PATH_POINTS + 1 }, (_, i) => ({ x: i, y: 0, z: 0 })) }, 'invalid-sweep-path', 'path'],
      [{ path: 'nope' }, 'invalid-sweep-path', 'path'],
      [{ path: [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0 }] }, 'invalid-sweep-path', 'path[1].z'],
      [{ path: [{ x: 0, y: 0, z: 0, bogus: 1 }, { x: 1, y: 0, z: 0 }] }, 'invalid-sweep-path', 'path[0].bogus'],
      [{ path: [{ x: Number.NaN, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }] }, 'invalid-sweep-path', 'path[0].x'],
      [{ path: [{ x: 0, y: 0, z: 0 }, { x: 1, y: Number.POSITIVE_INFINITY, z: 0 }] }, 'invalid-sweep-path', 'path[1].y'],
      [{ path: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }] }, 'degenerate-sweep-path', 'path[1]'],
      [{ path: STRAIGHT.map((p) => ({ ...p })), closed: true }, 'invalid-sweep-path', 'path'],
      [{ path: [...SQUARE_LOOP, { x: 0, y: 0, z: 0 }].map((p) => ({ ...p })), closed: true }, 'degenerate-sweep-path', 'path[0]'],
      [{ path: bend178.map((p) => ({ ...p })) }, 'reversed-sweep-path', 'path[1]'],
      [{ path: [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }] }, 'reversed-sweep-path', 'path[1]'],
      [{ section: [] }, 'invalid-sweep-section', 'section'],
      [{ section: [{ x: 0, y: 0 }, { x: 1, y: 0 }] }, 'invalid-sweep-section', 'section'],
      [{ section: Array.from({ length: MAX_SWEEP_SECTION_POINTS + 1 }, (_, i) => ({ x: i, y: i * i })) }, 'invalid-sweep-section', 'section'],
      [{ section: 'nope' }, 'invalid-sweep-section', 'section'],
      [{ section: [{ x: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }] }, 'invalid-sweep-section', 'section[0].y'],
      [{ section: [{ x: 0, y: 0, bogus: 1 }, { x: 1, y: 0 }, { x: 0, y: 1 }] }, 'invalid-sweep-section', 'section[0].bogus'],
      [{ section: [{ x: Number.NaN, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }] }, 'invalid-sweep-section', 'section[0].x'],
      [{ section: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }] }, 'degenerate-sweep-section', 'section[2]'],
      [{ section: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 0 }] }, 'degenerate-sweep-section', 'section[0]'],
      [{ section: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }] }, 'degenerate-sweep-section', 'section'],
      [{ section: bowtie.map((p) => ({ ...p })) }, 'self-intersecting-sweep-section', 'section'],
      [{ section: [{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: 2, y: 2 }, { x: 0, y: 0 }, { x: 0, y: 2 }] }, 'self-intersecting-sweep-section', 'section'],
      [{ sectionAxis: 'nope' }, 'invalid-section-axis', 'sectionAxis'],
      [{ sectionAxis: { x: 1, y: 0 } }, 'invalid-section-axis', 'sectionAxis.z'],
      [{ sectionAxis: { x: Number.NaN, y: 0, z: 1 } }, 'invalid-section-axis', 'sectionAxis.x'],
      [{ sectionAxis: { x: 0, y: 0, z: 0 } }, 'invalid-section-axis', 'sectionAxis'],
      [{ sectionAxis: { x: 1, y: 0, z: 0 } }, 'invalid-section-axis', 'sectionAxis'],
      [{ sectionAxis: { x: 0, y: 1, z: 0, w: 1 } }, 'unknown-field', 'sectionAxis.w'],
    ]
    for (const [over, code, field] of cases) {
      const issues = validateEditBatch(wrap(sweep(over)))
      expect(issues, JSON.stringify(over)).toContainEqual(
        expect.objectContaining({ code, path: `commands[0].${field}` }),
      )
    }
  })
})

describe('sweep-profile planner', () => {
  it('demo: rectangular section around 90-degree bend, deterministic id, one undo/redo', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const r = api.execute(batch(0, [sweep()]))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.affected.partIds).toEqual(['part-sweep-r0-0'])
    const part = findPart(session.document, 'part-sweep-r0-0')
    expect(part.name).toBe('Sweep')
    expect(countSweepGeometry({ path: BENT, section: RECT })).toEqual({ vertices: 12, faces: 10 })
    expect(part.mesh.vertices).toHaveLength(12)
    expect(part.mesh.faces).toHaveLength(10)
    expect(part.mesh.faces[0].id).toContain('part-sweep-r0-0-face-')
    expect(signedVolume(part.mesh)).toBeGreaterThan(0)
    expect(session.revision).toBe(1)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.redo()).toBe(true)
    expect(session.document.parts).toHaveLength(1)
  })

  it('sectionAxis hint: planner output matches the builder, one undo step', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const r = api.execute(batch(0, [sweep({
      path: OBLIQUE.map((p) => ({ ...p })),
      section: ASYM.map((p) => ({ ...p })),
      sectionAxis: { x: 0, y: 1, z: 0 },
    })]))
    expect(r.ok).toBe(true)
    const part = findPart(session.document, 'part-sweep-r0-0')
    const expected = createSweepMesh({
      idPrefix: 'part-sweep-r0-0',
      path: OBLIQUE,
      section: ASYM,
      sectionAxis: { x: 0, y: 1, z: 0 },
    })
    expect(part.mesh).toEqual(expected)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('checks the hint against the spline-sampled first chord', () => {
    const path: Vec3[] = [
      { x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 1, y: 1, z: 0 },
    ]
    const sampled = sampleSplineSweepPath(path, 1)
    const chord = norm(sub(sampled[1], sampled[0]))
    const parallel = validateEditBatch(batch(0, [sweep({
      path: path.map((p) => ({ ...p })), pathInterpolation: 'catmull-rom', steps: 1,
      sectionAxis: chord,
    })]))
    expect(parallel).toContainEqual(
      expect.objectContaining({ code: 'invalid-section-axis', path: 'commands[0].sectionAxis' }),
    )
    // A hint with a real component in the first section plane is accepted.
    const freeAxis: Vec3 = Math.abs(chord.x) < 0.9 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 1, z: 0 }
    const projected = norm(sub(freeAxis, scaleV(chord, dot(freeAxis, chord))))
    expect(validateEditBatch(batch(0, [sweep({
      path: path.map((p) => ({ ...p })), pathInterpolation: 'catmull-rom', steps: 1,
      sectionAxis: projected,
    })]))).toEqual([])
  })

  it('executeAsync creates sweep', async () => {
    const { session, api } = setup(createProject())
    const r = await api.executeAsync(batch(0, [sweep()]))
    expect(r.ok).toBe(true)
    expect(session.document.parts).toHaveLength(1)
  })

  it('transform, parent, name, baseColor, smooth respected', () => {
    const doc = createProject({ groups: [createGroup({ id: 'g1', name: 'G' })] })
    const { session, api } = setup(doc)
    const s = Math.SQRT1_2
    const r = api.execute(batch(0, [sweep({
      position: { x: 5, y: 6, z: 7 },
      rotation: { x: 0, y: s, z: 0, w: s },
      scale: { x: 2, y: 1, z: 3 },
      name: 'Trim', baseColor: [9, 8, 7, 255], parentGroupId: 'g1', smoothShading: true,
    })]))
    expect(r.ok).toBe(true)
    const part = findPart(session.document, 'part-sweep-r0-0')
    expect(part.parentGroupId).toBe('g1')
    expect(part.name).toBe('Trim')
    expect(part.position).toEqual({ x: 5, y: 6, z: 7 })
    expect(part.scale).toEqual({ x: 2, y: 1, z: 3 })
    expect(part.rotation.y).toBeCloseTo(s, EPS)
    for (const f of part.mesh.faces) {
      expect(f.baseColor).toEqual([9, 8, 7, 255])
      if (f.id.includes('-face-band-')) expect(f.smoothShading).toBe(true)
      else expect(f.smoothShading).toBeUndefined()
    }
    if (r.ok) expect(r.affected.groupIds).toContain('g1')
  })

  it('unknown parent rejects untouched', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const r = api.execute(batch(0, [sweep({ parentGroupId: 'nope' })]))
    expect(r.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
  })

  it('invalid reversal in batch rejects untouched (planner path)', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const r = api.execute(batch(0, [sweep({
      path: [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }],
    })]))
    expect(r.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
  })

  const maxSweep = (): Record<string, unknown> => sweep({
    // 63 bands * 32 section = 2016 faces + 2 caps; 4 fit the 8192 batch
    // face cap (8072), a 5th exceeds it. (One sweep alone cannot reach the
    // 4096 per-command cap: hard caps bound it to 2050 faces.)
    path: Array.from({ length: MAX_SWEEP_PATH_POINTS }, (_, i) => ({ x: i, y: 0, z: 0 })),
    section: Array.from({ length: MAX_SWEEP_SECTION_POINTS }, (_, i) => ({ x: Math.cos((i / MAX_SWEEP_SECTION_POINTS) * Math.PI * 2), y: Math.sin((i / MAX_SWEEP_SECTION_POINTS) * Math.PI * 2) })),
  })

  it('batch budget: five max sweeps exceed batch face cap on path, untouched', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const r = api.execute(batch(0, Array.from({ length: 5 }, () => maxSweep())))
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.issues).toContainEqual(expect.objectContaining({ code: 'expansion-budget-exceeded', commandIndex: 4, path: 'commands[4].path', field: 'path' }))
    }
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('compact counts reconcile (one test)', () => {
    const { session, api } = setup(createProject())
    const r = api.execute(batch(0, [sweep()], { includeCompactResult: true }))
    expect(r.ok).toBe(true)
    if (!r.ok || !r.compact) return
    const counts = countSweepGeometry({ path: BENT, section: RECT })
    expect(counts).toEqual({ vertices: 12, faces: 10 })
    expect(r.compact.added.partCount).toBe(1)
    expect(r.compact.added.faceCount).toBe(counts.faces)
    expect(r.compact.totals.partCount).toBe(1)
    expect(r.compact.totals.faceCount).toBe(counts.faces)
    expect(r.compact.faceDelta).toBe(counts.faces)
    expect(session.document.parts[0].mesh.faces).toHaveLength(counts.faces)
  })

  it('archive round-trip preserves geometry+ids', () => {
    const { session, api } = setup(createProject())
    expect(api.execute(batch(0, [sweep()])).ok).toBe(true)
    const doc = session.document
    const decoded = decodeProjectArchive(encodeProjectArchive(doc))
    expect(decoded).toEqual(doc)
    const part = findPart(decoded, 'part-sweep-r0-0')
    expect(part.mesh.vertices.map((v) => v.id)).toEqual(doc.parts[0].mesh.vertices.map((v) => v.id))
    expect(part.mesh.faces.map((f) => f.id)).toEqual(doc.parts[0].mesh.faces.map((f) => f.id))
    expect(part.mesh.vertices.map((v) => v.position)).toEqual(doc.parts[0].mesh.vertices.map((v) => v.position))
  })
})

// --- paint / export canvas stubs (pattern from latheProfile.test.ts) ----------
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

async function glbData(doc: ProjectDocument): Promise<{ positions: Vec3[]; indexCount: number }> {
  const bytes = new Uint8Array(await exportProjectGlb(doc))
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  const jsonLen = view.getUint32(12, true)
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)).replace(/\0+$/u, ''))
  const binStart = 20 + jsonLen + 8
  // The exporter splits one primitive per face span but they share the
  // POSITION accessor, so read each distinct accessor once and sum the
  // distinct index accessors for the triangle count.
  const positionAccessors = new Set<number>()
  const indexAccessors = new Set<number>()
  let indexCount = 0
  for (const mesh of json.meshes ?? []) {
    for (const prim of mesh.primitives ?? []) {
      positionAccessors.add(prim.attributes.POSITION)
      if (prim.indices !== undefined && !indexAccessors.has(prim.indices)) {
        indexAccessors.add(prim.indices)
        indexCount += json.accessors[prim.indices].count
      }
    }
  }
  const positions: Vec3[] = []
  for (const accessorIndex of positionAccessors) {
    const accessor = json.accessors[accessorIndex]
    const bv = json.bufferViews[accessor.bufferView]
    const base = binStart + (bv.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
    const stride = bv.byteStride ?? 12
    for (let i = 0; i < accessor.count; i += 1) {
      positions.push({
        x: view.getFloat32(base + i * stride, true),
        y: view.getFloat32(base + i * stride + 4, true),
        z: view.getFloat32(base + i * stride + 8, true),
      })
    }
  }
  return { positions, indexCount }
}

describe('sweep-profile paint + export demo', () => {
  it('paint one band face on bent rect: neighbours untouched', () => {
    const { session, api } = setup(createProject())
    expect(api.execute(batch(0, [sweep()])).ok).toBe(true)
    const faceId = 'part-sweep-r0-0-face-band-1-2'
    expect(api.execute(batch(1, [{ type: 'make-face-paintable', faceId }])).ok).toBe(true)
    expect(api.execute(batch(2, [{ type: 'fill-face', faceId, color: [255, 0, 0, 255] }])).ok).toBe(true)
    const part = findPart(session.document, 'part-sweep-r0-0')
    for (const f of part.mesh.faces) {
      if (f.id === faceId) {
        expect(f.textureId).not.toBeNull()
        expect(f.slot).not.toBeNull()
      } else {
        expect(f.textureId, f.id).toBeNull()
      }
    }
  })

  it('GLB export: bent demo ring vertices present in swept region, counts derived', async () => {
    const { session, api } = setup(createProject())
    expect(api.execute(batch(0, [sweep()])).ok).toBe(true)
    const { positions, indexCount } = await glbData(session.document)
    // 2 bands * 4 quads * 2 tris + 2 caps * 2 tris (fan) = 20 tris
    expect(indexCount).toBe(60)
    expect(positions.length).toBe(60)
    const s = Math.SQRT1_2
    const expectedSpecific: Vec3[] = [
      { x: 0, y: -0.5, z: 0.5 },              // ring 0 pt 0
      { x: 2 - 0.5 * s, y: -0.5, z: 0.5 * s }, // bend ring pt 0
      { x: 2 + 0.5 * s, y: 0.5, z: -0.5 * s }, // bend ring pt 2
      { x: 2, y: 0.5, z: 2 - 0.5 },           // ring 2 pt 1: (2, .5, 2)+... see below
    ]
    // ring2: centre (2,0,2), N=+Y, B=+X; pt1 = (.5,-.5) -> (2.5, 0.5, 2)
    expectedSpecific[3] = { x: 2.5, y: 0.5, z: 2 }
    for (const e of expectedSpecific) {
      expect(positions.some((p) => Math.abs(p.x - e.x) < 1e-4 && Math.abs(p.y - e.y) < 1e-4 && Math.abs(p.z - e.z) < 1e-4), JSON.stringify(e)).toBe(true)
    }
    // every exported vertex lies in the swept bounding region of the bend demo
    for (const p of positions) {
      expect(p.x).toBeGreaterThanOrEqual(-0.6); expect(p.x).toBeLessThanOrEqual(2.6)
      expect(p.y).toBeGreaterThanOrEqual(-0.6); expect(p.y).toBeLessThanOrEqual(0.6)
      expect(p.z).toBeGreaterThanOrEqual(-0.6); expect(p.z).toBeLessThanOrEqual(2.6)
    }
  })

  it('GLB export: concave L-section capped sweep exports (ShapeUtils triangulates cap)', async () => {
    const { session, api } = setup(createProject())
    expect(api.execute(batch(0, [sweep({
      path: STRAIGHT.map((p) => ({ ...p })),
      section: L_SECTION.map((p) => ({ ...p })),
    })])).ok).toBe(true)
    const { positions, indexCount } = await glbData(session.document)
    // bands: 6 quads*2 tris; caps: 4 tris each via triangulateShape => 20 tris
    expect(indexCount).toBe(60)
    expect(positions.length).toBe(60)
    expect(positions.some((p) => Math.abs(p.x) < 1e-4 && Math.abs(p.y + 1) < 1e-4 && Math.abs(p.z + 1) < 1e-4)).toBe(true)
  })
})
