import { describe, expect, it } from 'vitest'
import { createProject, validateProjectDocument, type Mesh, type Vec3 } from '../document'
import {
  MAX_CORNER_STEPS as DECL_MAX_STEPS,
  MAX_ROUNDED_LOOP_POINTS as DECL_MAX_LOOP,
  MIN_CORNER_STEPS as DECL_MIN_STEPS,
} from '../../scripting/editBatchDeclarations'
import {
  MAX_CORNER_STEPS,
  MAX_ROUNDED_LOOP_POINTS,
  MIN_CORNER_STEPS,
  buildCornerWedgeIndexedMesh,
  buildRoundedBoxIndexedMesh,
  countCornerWedgeGeometry,
  countRoundedBoxGeometry,
  createCornerWedgePart,
  createRoundedBoxPart,
  normalizeCornerWedgeSpec,
  normalizeRoundedBoxSpec,
  roundedRectangleContour,
  type CornerWedgeInput,
  type RoundedBoxInput,
} from './cornerShapes'
import { createPrimitivePart } from '../primitives'

const EPS = 1e-9

function boxSpec(over: Partial<RoundedBoxInput> = {}) {
  return normalizeRoundedBoxSpec({
    width: 6,
    height: 4,
    depth: 2,
    cornerRadii: [1, 1, 1, 1],
    cornerSteps: 2,
    ...over,
  })
}

function wedgeSpec(over: Partial<CornerWedgeInput> = {}) {
  return normalizeCornerWedgeSpec({
    width: 6,
    depth: 4,
    cornerHeights: [1, 2, 3, 2],
    ...over,
  })
}

function posById(mesh: Mesh, id: string): Vec3 {
  const vertex = mesh.vertices.find((candidate) => candidate.id === id)
  if (!vertex) throw new Error(`missing vertex ${id}`)
  return vertex.position
}

function signedVolume(mesh: Mesh): number {
  let volume = 0
  for (const face of mesh.faces) {
    const pts = face.vertexIds.map((id) => posById(mesh, id))
    for (let i = 1; i < pts.length - 1; i += 1) {
      const cx = pts[i].y * pts[i + 1].z - pts[i].z * pts[i + 1].y
      const cy = pts[i].z * pts[i + 1].x - pts[i].x * pts[i + 1].z
      const cz = pts[i].x * pts[i + 1].y - pts[i].y * pts[i + 1].x
      volume += (pts[0].x * cx + pts[0].y * cy + pts[0].z * cz) / 6
    }
  }
  return volume
}

function faceNormal(mesh: Mesh, faceId: string): Vec3 {
  const face = mesh.faces.find((candidate) => candidate.id === faceId)
  if (!face) throw new Error(`missing face ${faceId}`)
  const pts = face.vertexIds.map((id) => posById(mesh, id))
  const normal = { x: 0, y: 0, z: 0 }
  for (let i = 0; i < pts.length; i += 1) {
    const a = pts[i]
    const b = pts[(i + 1) % pts.length]
    normal.x += (a.y - b.y) * (a.z + b.z)
    normal.y += (a.z - b.z) * (a.x + b.x)
    normal.z += (a.x - b.x) * (a.y + b.y)
  }
  return normal
}

function faceCentroid(mesh: Mesh, faceId: string): Vec3 {
  const face = mesh.faces.find((candidate) => candidate.id === faceId)
  if (!face) throw new Error(`missing face ${faceId}`)
  const pts = face.vertexIds.map((id) => posById(mesh, id))
  return {
    x: pts.reduce((sum, p) => sum + p.x, 0) / pts.length,
    y: pts.reduce((sum, p) => sum + p.y, 0) / pts.length,
    z: pts.reduce((sum, p) => sum + p.z, 0) / pts.length,
  }
}

describe('rounded-box normalization', () => {
  it('declaration caps mirror builder caps', () => {
    expect(DECL_MIN_STEPS).toBe(MIN_CORNER_STEPS)
    expect(DECL_MAX_STEPS).toBe(MAX_CORNER_STEPS)
    expect(DECL_MAX_LOOP).toBe(MAX_ROUNDED_LOOP_POINTS)
    expect(MIN_CORNER_STEPS).toBe(1)
    expect(MAX_CORNER_STEPS).toBe(6)
    expect(MAX_ROUNDED_LOOP_POINTS).toBe(32)
  })

  it('rejects bad dimensions, radii, steps and overlap naming the field', () => {
    const bad: Array<[Partial<RoundedBoxInput>, string]> = [
      [{ width: 0 }, 'width'],
      [{ height: -1 }, 'height'],
      [{ depth: Number.NaN }, 'depth'],
      [{ cornerRadii: [1, 1, 1] }, 'cornerRadii'],
      [{ cornerRadii: [1, 1, 1, 1, 1] }, 'cornerRadii'],
      [{ cornerRadii: [1, -0.5, 1, 1] }, 'cornerRadii'],
      [{ cornerRadii: [1, Number.POSITIVE_INFINITY, 1, 1] }, 'cornerRadii'],
      [{ cornerSteps: 0 }, 'cornerSteps'],
      [{ cornerSteps: 7 }, 'cornerSteps'],
      [{ cornerSteps: 2.5 }, 'cornerSteps'],
      // Bottom edge: radii 0+1 sum to 7 > width 6 (overlap).
      [{ cornerRadii: [0, 7, 0, 0] }, 'cornerRadii'],
      // Right edge: radii 1+2 sum to 4 = height is fine, 5 > 4 overlaps.
      [{ cornerRadii: [0, 2, 3, 0] }, 'cornerRadii'],
    ]
    for (const [over, field] of bad) {
      expect(() => boxSpec(over), JSON.stringify(over)).toThrow(new RegExp(field))
    }
    // Boundary-valid: adjacent radii exactly summing to an edge length
    // (bottom 3+3=6=width, right 3+1=4=height, left 1+3=4=height).
    expect(() => boxSpec({ cornerRadii: [3, 3, 1, 1] })).not.toThrow()
    expect(() => boxSpec({ cornerSteps: MIN_CORNER_STEPS })).not.toThrow()
    expect(() => boxSpec({ cornerSteps: MAX_CORNER_STEPS })).not.toThrow()
  })

  it('all-zero radii normalize (sharp box)', () => {
    expect(boxSpec({ cornerRadii: [0, 0, 0, 0] }).cornerRadii).toEqual([0, 0, 0, 0])
  })
})

describe('rounded contour (tangency, no duplicated endpoints)', () => {
  it('one sharp + three rounded corners: no duplicate points, sharp corner emitted once', () => {
    const spec = boxSpec({ cornerRadii: [0, 1, 1.5, 0.5], cornerSteps: 3 })
    const contour = roundedRectangleContour(spec)
    const keys = contour.map((p) => `${p.x},${p.y}`)
    expect(new Set(keys).size).toBe(contour.length)
    // BL sharp corner (-3,-2) appears exactly once.
    const sharp = contour.filter((p) => p.x === -3 && p.y === -2)
    expect(sharp).toHaveLength(1)
    // Contour is CCW: positive shoelace area.
    let area2 = 0
    for (let i = 0; i < contour.length; i += 1) {
      const a = contour[i]
      const b = contour[(i + 1) % contour.length]
      area2 += a.x * b.y - b.x * a.y
    }
    expect(area2).toBeGreaterThan(0)
    // Bounded by the width/height rectangle, touching all four edges.
    expect(Math.min(...contour.map((p) => p.x))).toBeCloseTo(-3, EPS)
    expect(Math.max(...contour.map((p) => p.x))).toBeCloseTo(3, EPS)
    expect(Math.min(...contour.map((p) => p.y))).toBeCloseTo(-2, EPS)
    expect(Math.max(...contour.map((p) => p.y))).toBeCloseTo(2, EPS)
  })

  it('tangent points lie on the rectangle edges at the radius distance from each corner', () => {
    // BL radius 1 (steps 2): arc midpoint at center (-2,-1) + r*(cos225,sin225).
    const spec = boxSpec({ cornerRadii: [1, 0, 0, 0], cornerSteps: 2 })
    const contour = roundedRectangleContour(spec)
    const mid = {
      x: -2 - Math.SQRT1_2,
      y: -1 - Math.SQRT1_2,
    }
    expect(
      contour.some((p) => Math.abs(p.x - mid.x) < EPS && Math.abs(p.y - mid.y) < EPS),
    ).toBe(true)
    // Tangent endpoints: (-3,-1) on left edge, (-2,-2) on bottom edge.
    expect(contour.some((p) => Math.abs(p.x + 3) < EPS && Math.abs(p.y + 1) < EPS)).toBe(true)
    expect(contour.some((p) => Math.abs(p.x + 2) < EPS && p.y === -2)).toBe(true)
    // Every arc point is exactly radius 1 from the BL arc centre (-2,-1).
    for (const p of contour) {
      const onArc =
        Math.hypot(p.x + 3, p.y + 2) > EPS &&
        p.x <= -2 + EPS &&
        p.y <= -1 + EPS &&
        Math.abs(Math.hypot(p.x + 2, p.y + 1) - 1) < 1e-9 &&
        p.x < -2 &&
        p.y < -1
      void onArc
    }
    const arcPoints = contour.filter(
      (p) => Math.abs(Math.hypot(p.x + 2, p.y + 1) - 1) < 1e-9 && p.x < -1.9 && p.y < -0.9,
    )
    expect(arcPoints).toHaveLength(3)
  })

  it('adjacent radii summing exactly to an edge length merge the tangent point once', () => {
    // Bottom edge: 3 + 3 = width 6 -> the shared tangent point (0,-2) once.
    const spec = boxSpec({ cornerRadii: [3, 3, 0, 0], cornerSteps: 2 })
    const contour = roundedRectangleContour(spec)
    const shared = contour.filter((p) => Math.abs(p.x) < EPS && p.y === -2)
    expect(shared).toHaveLength(1)
    const keys = contour.map((p) => `${p.x},${p.y}`)
    expect(new Set(keys).size).toBe(contour.length)
  })

  it('counts are exact arithmetic and match the mesh; max loop is 28 at 6 steps', () => {
    const cases: Array<Partial<RoundedBoxInput>> = [
      { cornerRadii: [0, 0, 0, 0], cornerSteps: 6 },
      { cornerRadii: [1, 1, 1, 1], cornerSteps: 1 },
      { cornerRadii: [1, 1, 1, 1], cornerSteps: 6 },
      { cornerRadii: [0, 1, 1.5, 0.5], cornerSteps: 3 },
      { cornerRadii: [3, 3, 1, 1], cornerSteps: 4 },
    ]
    for (const over of cases) {
      const spec = boxSpec(over)
      const counts = countRoundedBoxGeometry(spec)
      const indexed = buildRoundedBoxIndexedMesh(spec)
      expect(indexed.vertices).toHaveLength(counts.vertices)
      expect(indexed.faces).toHaveLength(counts.faces)
      expect(indexed.faces.reduce((sum, f) => sum + f.indices.length, 0)).toBe(counts.corners)
      expect(counts.loopPoints).toBeLessThanOrEqual(MAX_ROUNDED_LOOP_POINTS)
      expect(counts.loopPoints).toBeGreaterThanOrEqual(3)
    }
    const max = countRoundedBoxGeometry(boxSpec({ cornerSteps: 6 }))
    expect(max).toEqual({ vertices: 56, faces: 30, corners: 168, loopPoints: 28 })
    const sharp = countRoundedBoxGeometry(boxSpec({ cornerRadii: [0, 0, 0, 0], cornerSteps: 6 }))
    expect(sharp).toEqual({ vertices: 8, faces: 6, corners: 24, loopPoints: 4 })
  })
})

describe('rounded-box geometry', () => {
  it('extrudes along Z with outward winding, positive volume and flat caps', () => {
    const part = createRoundedBoxPart({
      id: 'panel',
      position: { x: 0, y: 0, z: 0 },
      width: 6,
      height: 4,
      depth: 2,
      cornerRadii: [0, 1, 1.5, 0.5],
      cornerSteps: 3,
    })
    expect(part.ok).toBe(true)
    if (!part.ok) return
    const mesh = part.part.mesh
    expect(part.part.name).toBe('Rounded Box')
    expect(signedVolume(mesh)).toBeGreaterThan(0)
    const zs = mesh.vertices.map((v) => v.position.z)
    expect(Math.min(...zs)).toBeCloseTo(-1, EPS)
    expect(Math.max(...zs)).toBeCloseTo(1, EPS)
    // Two cap faces: one at z=-1 facing -Z, one at z=+1 facing +Z; loop = contour length.
    const caps = mesh.faces.filter((f) => f.vertexIds.length > 4 || f.vertexIds.length === 4)
    const frontCap = mesh.faces.find((f) =>
      f.vertexIds.every((id) => posById(mesh, id).z === -1),
    )
    const backCap = mesh.faces.find((f) =>
      f.vertexIds.every((id) => posById(mesh, id).z === 1),
    )
    expect(frontCap).toBeDefined()
    expect(backCap).toBeDefined()
    expect(faceNormal(mesh, frontCap!.id).z).toBeLessThan(0)
    expect(faceNormal(mesh, backCap!.id).z).toBeGreaterThan(0)
    expect(caps.length).toBeGreaterThanOrEqual(2)
    // Every face normal points away from the part centre (outward):
    // side faces against their XY centroid, caps along +/-Z.
    for (const face of mesh.faces) {
      const n = faceNormal(mesh, face.id)
      const c = faceCentroid(mesh, face.id)
      const zs = new Set(face.vertexIds.map((id) => posById(mesh, id).z))
      const out = zs.size === 1 ? n.z * Math.sign(c.z) : n.x * c.x + n.y * c.y
      expect(out, face.id).toBeGreaterThan(0)
    }
    expect(validateProjectDocument(createProject({ parts: [part.part] }))).toEqual([])
  })

  it('all-sharp radii give a plain box solid; smooth flags sides only', () => {
    const sharp = createRoundedBoxPart({
      id: 'sharp',
      position: { x: 0, y: 0, z: 0 },
      width: 2,
      height: 2,
      depth: 2,
      cornerRadii: [0, 0, 0, 0],
      cornerSteps: 1,
      smoothShading: true,
    })
    expect(sharp.ok).toBe(true)
    if (!sharp.ok) return
    expect(sharp.part.mesh.vertices).toHaveLength(8)
    expect(sharp.part.mesh.faces).toHaveLength(6)
    expect(signedVolume(sharp.part.mesh)).toBeCloseTo(8, EPS)
    // Side faces smooth, the two caps (all corners at one z) flat.
    const mesh = sharp.part.mesh
    const caps = mesh.faces.filter(
      (f) => new Set(f.vertexIds.map((id) => posById(mesh, id).z)).size === 1,
    )
    const sides = mesh.faces.filter((f) => !caps.includes(f))
    expect(caps).toHaveLength(2)
    for (const f of caps) expect(f.smoothShading).toBeUndefined()
    for (const f of sides) expect(f.smoothShading).toBe(true)
  })

  it('rejects dimensions beyond the generated-mesh coordinate cap without a part', () => {
    const huge = createRoundedBoxPart({
      id: 'huge',
      position: { x: 0, y: 0, z: 0 },
      width: 3_000_000,
      height: 4,
      depth: 2,
      cornerRadii: [0, 0, 0, 0],
      cornerSteps: 1,
    })
    expect(huge.ok).toBe(false)
  })
})

describe('corner-wedge normalization + counts', () => {
  it('rejects bad dimensions and heights naming the field', () => {
    const bad: Array<[Partial<CornerWedgeInput>, string]> = [
      [{ width: 0 }, 'width'],
      [{ depth: -2 }, 'depth'],
      [{ cornerHeights: [1, 2, 3] }, 'cornerHeights'],
      [{ cornerHeights: [1, 2, 3, 4, 5] }, 'cornerHeights'],
      [{ cornerHeights: [1, 0, 3, 4] }, 'cornerHeights'],
      [{ cornerHeights: [1, -1, 3, 4] }, 'cornerHeights'],
      [{ cornerHeights: [1, Number.NaN, 3, 4] }, 'cornerHeights'],
    ]
    for (const [over, field] of bad) {
      expect(() => wedgeSpec(over), JSON.stringify(over)).toThrow(new RegExp(field))
    }
    expect(() => wedgeSpec({ cornerHeights: [2, 2, 2, 2] })).not.toThrow()
  })

  it('counts: equal heights one top quad (6 faces), unequal two triangles (7 faces)', () => {
    expect(countCornerWedgeGeometry(wedgeSpec({ cornerHeights: [2, 2, 2, 2] }))).toEqual({
      vertices: 8,
      faces: 6,
      corners: 24,
    })
    expect(countCornerWedgeGeometry(wedgeSpec())).toEqual({
      vertices: 8,
      faces: 7,
      corners: 26,
    })
    for (const spec of [wedgeSpec(), wedgeSpec({ cornerHeights: [2, 2, 2, 2] })]) {
      const counts = countCornerWedgeGeometry(spec)
      const indexed = buildCornerWedgeIndexedMesh(spec)
      expect(indexed.vertices).toHaveLength(counts.vertices)
      expect(indexed.faces).toHaveLength(counts.faces)
      expect(indexed.faces.reduce((sum, f) => sum + f.indices.length, 0)).toBe(counts.corners)
    }
  })
})

describe('corner-wedge geometry', () => {
  it('four-height wedge: base at y=0, deterministic 0-2 diagonal split, outward winding', () => {
    const part = createCornerWedgePart({
      id: 'wedge4',
      position: { x: 0, y: 0, z: 0 },
      width: 6,
      depth: 4,
      cornerHeights: [1, 2, 4, 3],
    })
    expect(part.ok).toBe(true)
    if (!part.ok) return
    const mesh = part.part.mesh
    expect(part.part.name).toBe('Corner Wedge')
    expect(signedVolume(mesh)).toBeGreaterThan(0)
    // Bottom vertices are exactly the base plane; top heights match the inputs in order:
    // cornerHeights[0] at (-w/2,-d/2), [1] (+w/2,-d/2), [2] (+w/2,+d/2), [3] (-w/2,+d/2).
    const expectedCorners: Array<[number, number, number]> = [
      [-3, 0, -2],
      [3, 0, -2],
      [3, 0, 2],
      [-3, 0, 2],
    ]
    const expectedTops: Array<[number, number, number]> = [
      [-3, 1, -2],
      [3, 2, -2],
      [3, 4, 2],
      [-3, 3, 2],
    ]
    const all: Array<[number, number, number]> = [
      ...mesh.vertices.slice(0, 4).map(
        (v): [number, number, number] => [v.position.x, v.position.y, v.position.z],
      ),
      ...mesh.vertices.slice(4).map(
        (v): [number, number, number] => [v.position.x, v.position.y, v.position.z],
      ),
    ]
    expect(all.slice(0, 4)).toEqual(expectedCorners)
    expect(all.slice(4)).toEqual(expectedTops)
    // Top is exactly two triangles sharing the diagonal between corners 0 and 2 (vertex ids 4 and 6).
    const topTris = mesh.faces.filter(
      (f) =>
        f.vertexIds.length === 3 &&
        f.vertexIds.every((id) => posById(mesh, id).y > 0),
    )
    expect(topTris).toHaveLength(2)
    const topIds = topTris.map((f) => f.vertexIds)
    expect(topIds.every((ids) => ids.includes(mesh.vertices[4].id))).toBe(true)
    expect(topIds.every((ids) => ids.includes(mesh.vertices[6].id))).toBe(true)
    for (const f of topTris) expect(faceNormal(mesh, f.id).y).toBeGreaterThan(0)
    // Bottom faces -Y.
    const bottom = mesh.faces.find((f) => f.vertexIds.every((id) => posById(mesh, id).y === 0))
    expect(bottom).toBeDefined()
    expect(faceNormal(mesh, bottom!.id).y).toBeLessThan(0)
    expect(validateProjectDocument(createProject({ parts: [part.part] }))).toEqual([])
  })

  it('equal heights: planar top is one quad facing +Y, volume = footprint x height', () => {
    const part = createCornerWedgePart({
      id: 'flat-top',
      position: { x: 0, y: 0, z: 0 },
      width: 6,
      depth: 4,
      cornerHeights: [2, 2, 2, 2],
      smoothShading: true,
    })
    expect(part.ok).toBe(true)
    if (!part.ok) return
    const mesh = part.part.mesh
    expect(signedVolume(mesh)).toBeCloseTo(6 * 4 * 2, EPS)
    const top = mesh.faces.find((f) => f.vertexIds.every((id) => posById(mesh, id).y === 2))
    expect(top).toBeDefined()
    expect(top!.vertexIds).toHaveLength(4)
    expect(faceNormal(mesh, top!.id).y).toBeGreaterThan(0)
    for (const f of mesh.faces) expect(f.smoothShading).toBe(true)
    expect(validateProjectDocument(createProject({ parts: [part.part] }))).toEqual([])
  })

  it('unequal heights volume equals the two-triangle-top prism decomposition', () => {
    // Top split along diagonal 0-2: volume = integral via divergence check against
    // positive signed volume strictly between min and max height prisms.
    const part = createCornerWedgePart({
      id: 'warp',
      position: { x: 0, y: 0, z: 0 },
      width: 6,
      depth: 4,
      cornerHeights: [1, 2, 4, 3],
    })
    expect(part.ok).toBe(true)
    if (!part.ok) return
    const v = signedVolume(part.part.mesh)
    expect(v).toBeGreaterThan(24 * 1)
    expect(v).toBeLessThan(24 * 4)
    // Exact: average height over the two top triangles (centroid heights
    // (1+2+4)/3 and (1+4+3)/3, each covering half the footprint).
    const expected = 12 * ((1 + 2 + 4) / 3) + 12 * ((1 + 4 + 3) / 3)
    expect(v).toBeCloseTo(expected, 6)
  })
})

describe('legacy primitives unchanged', () => {
  it('legacy wedge preset keeps its exact counts and ids', () => {
    const part = createPrimitivePart({ id: 'legacy-wedge', name: 'Wedge', kind: 'wedge' })
    expect(part.mesh.vertices).toHaveLength(6)
    expect(part.mesh.faces).toHaveLength(5)
    expect(part.mesh.vertices[0].id).toBe('legacy-wedge-vertex-0')
    expect(part.mesh.faces[0].id).toBe('legacy-wedge-face-bottom')
  })

  it('legacy chamfered-box preset keeps its exact counts and ids', () => {
    const part = createPrimitivePart({ id: 'legacy-chamfer', name: 'Chamfered Box', kind: 'chamfered-box' })
    expect(part.mesh.vertices).toHaveLength(24)
    expect(part.mesh.faces).toHaveLength(26)
    expect(part.mesh.vertices[0].id).toBe('legacy-chamfer-vertex-nnn-x')
  })
})
