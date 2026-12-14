import { describe, expect, it } from 'vitest'
import type { PartRecord } from '../document'
import {
  MAX_ANNULAR_SEGMENTS as DECL_MAX_SEGMENTS,
  MAX_ANNULAR_CONTOUR_POINTS as DECL_MAX_CONTOUR_POINTS,
  MIN_ANNULAR_SEGMENTS as DECL_MIN_SEGMENTS,
  MIN_ANNULAR_CONTOUR_POINTS as DECL_MIN_CONTOUR_POINTS,
} from '../../scripting/editBatchDeclarations'
import {
  ANNULAR_SECTOR_SHAPE,
  MAX_ANNULAR_CONTOUR_POINTS,
  MAX_ANNULAR_SEGMENTS,
  MIN_ANNULAR_CONTOUR_POINTS,
  MIN_ANNULAR_SEGMENTS,
  buildAnnularSectorIndexedMesh,
  countAnnularSectorGeometry,
  createAnnularSectorPart,
  normalizeAnnularSectorSpec,
  type AnnularContourPoint,
  type AnnularSectorInput,
} from './annularSector'

const baseInput: AnnularSectorInput = {
  innerRadius: 1,
  outerRadius: 3,
  height: 2,
  spanDegrees: 90,
  segments: 4,
}

function spec(over: Partial<AnnularSectorInput> = {}) {
  return normalizeAnnularSectorSpec({ ...baseInput, ...over })
}

function part(over: Partial<AnnularSectorInput> = {}, extra: Record<string, unknown> = {}): PartRecord {
  const result = createAnnularSectorPart({
    id: 'ring-sector',
    position: { x: 0, y: 0, z: 0 },
    ...baseInput,
    ...over,
    ...extra,
  } as Parameters<typeof createAnnularSectorPart>[0])
  if (!result.ok) throw new Error(`annular sector build failed: ${JSON.stringify(result.issues)}`)
  return result.part
}

function signedVolume(p: PartRecord): number {
  const byId = new Map(p.mesh.vertices.map((v) => [v.id, v.position]))
  let volume = 0
  for (const face of p.mesh.faces) {
    const pts = face.vertexIds.map((id) => byId.get(id)!)
    const a = pts[0]
    for (let i = 1; i + 1 < pts.length; i += 1) {
      const b = pts[i]
      const c = pts[i + 1]
      volume +=
        (a.x * (b.y * c.z - b.z * c.y) -
          a.y * (b.x * c.z - b.z * c.x) +
          a.z * (b.x * c.y - b.y * c.x)) /
        6
    }
  }
  return volume
}

/** Newell normal of a face (un-normalized). */
function faceNormal(p: PartRecord, faceIndex: number) {
  const byId = new Map(p.mesh.vertices.map((v) => [v.id, v.position]))
  const pts = p.mesh.faces[faceIndex].vertexIds.map((id) => byId.get(id)!)
  const n = { x: 0, y: 0, z: 0 }
  for (let i = 0; i < pts.length; i += 1) {
    const a = pts[i]
    const b = pts[(i + 1) % pts.length]
    n.x += (a.y - b.y) * (a.z + b.z)
    n.y += (a.z - b.z) * (a.x + b.x)
    n.z += (a.x - b.x) * (a.y + b.y)
  }
  return n
}

function faceCentroid(p: PartRecord, faceIndex: number) {
  const byId = new Map(p.mesh.vertices.map((v) => [v.id, v.position]))
  const pts = p.mesh.faces[faceIndex].vertexIds.map((id) => byId.get(id)!)
  return {
    x: pts.reduce((s, q) => s + q.x, 0) / pts.length,
    y: pts.reduce((s, q) => s + q.y, 0) / pts.length,
    z: pts.reduce((s, q) => s + q.z, 0) / pts.length,
  }
}

/** Undirected edge -> incidence count over all faces. */
function edgeIncidence(p: PartRecord): Map<string, number> {
  const indexById = new Map(p.mesh.vertices.map((v, i) => [v.id, i]))
  const map = new Map<string, number>()
  for (const face of p.mesh.faces) {
    const idx = face.vertexIds.map((id) => indexById.get(id)!)
    for (let i = 0; i < idx.length; i += 1) {
      const a = idx[i]
      const b = idx[(i + 1) % idx.length]
      const key = a < b ? `${a}-${b}` : `${b}-${a}`
      map.set(key, (map.get(key) ?? 0) + 1)
    }
  }
  return map
}

/** Faces whose corners all sit at one angle (radial end caps). */
function radialCapFaces(p: PartRecord): number[] {
  const byId = new Map(p.mesh.vertices.map((v) => [v.id, v.position]))
  const out: number[] = []
  p.mesh.faces.forEach((face, fi) => {
    const pts = face.vertexIds.map((id) => byId.get(id)!)
    const angles = pts.map((q) => Math.atan2(q.z, q.x))
    const same = angles.every((a) => Math.abs(a - angles[0]) < 1e-9)
    const spansY = pts.some((q) => q.y > 0) && pts.some((q) => q.y < 0)
    if (same && spansY) out.push(fi)
  })
  return out
}

describe('annular sector normalization', () => {
  it('accepts smallest valid counts and boundaries', () => {
    expect(spec()).toMatchObject({ shape: ANNULAR_SECTOR_SHAPE, spanDegrees: 90, segments: 4 })
    // Smallest valid partial: one 90-degree interval.
    expect(spec({ spanDegrees: 90, segments: MIN_ANNULAR_SEGMENTS }).segments).toBe(1)
    // Smallest valid full ring: three 120-degree intervals.
    expect(spec({ spanDegrees: 360, segments: 3 }).segments).toBe(3)
    // Two 175-degree intervals stay strictly below 180.
    expect(spec({ spanDegrees: 350, segments: 2 }).segments).toBe(2)
    expect(spec({ segments: MAX_ANNULAR_SEGMENTS }).segments).toBe(256)
    expect(MIN_ANNULAR_SEGMENTS).toBe(1)
    expect(MAX_ANNULAR_SEGMENTS).toBe(256)
  })

  it('rejects bad radii/height/span/segments naming the field', () => {
    const bad: Array<[Partial<AnnularSectorInput>, string]> = [
      [{ innerRadius: 0 }, 'innerRadius'],
      [{ innerRadius: -1 }, 'innerRadius'],
      [{ innerRadius: Number.NaN }, 'innerRadius'],
      [{ innerRadius: Number.POSITIVE_INFINITY }, 'innerRadius'],
      [{ outerRadius: 0 }, 'outerRadius'],
      [{ outerRadius: -3 }, 'outerRadius'],
      [{ outerRadius: Number.NaN }, 'outerRadius'],
      [{ outerRadius: Number.POSITIVE_INFINITY }, 'outerRadius'],
      // Inverted and equal radii.
      [{ innerRadius: 3, outerRadius: 1 }, 'outerRadius'],
      [{ innerRadius: 2, outerRadius: 2 }, 'outerRadius'],
      [{ height: 0 }, 'height'],
      [{ height: -2 }, 'height'],
      [{ height: Number.NaN }, 'height'],
      [{ height: Number.POSITIVE_INFINITY }, 'height'],
      [{ spanDegrees: 0 }, 'spanDegrees'],
      [{ spanDegrees: -90 }, 'spanDegrees'],
      [{ spanDegrees: 361 }, 'spanDegrees'],
      [{ spanDegrees: Number.NaN }, 'spanDegrees'],
      [{ spanDegrees: Number.POSITIVE_INFINITY }, 'spanDegrees'],
      [{ segments: 0 }, 'segments'],
      [{ segments: 257 }, 'segments'],
      [{ segments: 1.5 }, 'segments'],
      [{ segments: Number.NaN }, 'segments'],
      // Insufficient segments: interval at or past 180 degrees.
      [{ spanDegrees: 360, segments: 2 }, 'segments'],
      [{ spanDegrees: 360, segments: 1 }, 'segments'],
      [{ spanDegrees: 180, segments: 1 }, 'segments'],
      [{ spanDegrees: 270, segments: 1 }, 'segments'],
    ]
    for (const [over, field] of bad) {
      expect(() => spec(over), JSON.stringify(over)).toThrow(new RegExp(field))
    }
  })

  it('declaration caps mirror builder caps', () => {
    expect(DECL_MIN_SEGMENTS).toBe(MIN_ANNULAR_SEGMENTS)
    expect(DECL_MAX_SEGMENTS).toBe(MAX_ANNULAR_SEGMENTS)
    expect(DECL_MIN_CONTOUR_POINTS).toBe(MIN_ANNULAR_CONTOUR_POINTS)
    expect(DECL_MAX_CONTOUR_POINTS).toBe(MAX_ANNULAR_CONTOUR_POINTS)
    expect(MIN_ANNULAR_CONTOUR_POINTS).toBe(3)
    expect(MAX_ANNULAR_CONTOUR_POINTS).toBe(32)
  })
})

/** Stepped habitat-ring cross-section: axis-aligned, six points, CCW. */
const STEPPED_CONTOUR: AnnularContourPoint[] = [
  { radial: 0, axial: 0 },
  { radial: 0.35, axial: 0 },
  { radial: 0.35, axial: 0.5 },
  { radial: 1, axial: 0.5 },
  { radial: 1, axial: 1 },
  { radial: 0, axial: 1 },
]

/** Bevel-heavy arc cross-section: one edge changes both radial and axial. */
const BEVEL_CONTOUR: AnnularContourPoint[] = [
  { radial: 0, axial: 0 },
  { radial: 0.2, axial: 0 },
  { radial: 1, axial: 0.3 },
  { radial: 1, axial: 1 },
  { radial: 0, axial: 1 },
]

const RECTANGLE_CONTOUR: AnnularContourPoint[] = [
  { radial: 0, axial: 0 },
  { radial: 1, axial: 0 },
  { radial: 1, axial: 1 },
  { radial: 0, axial: 1 },
]

function vertexPositionKey(p: PartRecord): string[] {
  return p.mesh.vertices
    .map((v) => `${v.position.x},${v.position.y},${v.position.z}`)
    .sort()
}

function facePositionKeys(p: PartRecord): string[] {
  const byId = new Map(p.mesh.vertices.map((v) => [v.id, v.position]))
  return p.mesh.faces
    .map((face) =>
      face.vertexIds
        .map((id) => {
          const q = byId.get(id)!
          return `${q.x},${q.y},${q.z}`
        })
        .sort()
        .join('|'),
    )
    .sort()
}

describe('annular sector contour normalization', () => {
  it('accepts simple contours, keeps CCW and reverses clockwise input', () => {
    const ccw = spec({ contour: STEPPED_CONTOUR })
    expect(ccw.contour).toHaveLength(6)
    expect(ccw.contour?.[1]).toEqual({ radial: 0.35, axial: 0 })
    const clockwise = [...STEPPED_CONTOUR].reverse()
    const cw = spec({ contour: clockwise })
    // Reversal keeps the authored first point and walks the other way.
    expect(cw.contour?.[0]).toEqual(STEPPED_CONTOUR[STEPPED_CONTOUR.length - 1])
    expect(
      [...(cw.contour ?? [])]
        .map((point) => JSON.stringify(point))
        .sort(),
    ).toEqual(ccw.contour?.map((point) => JSON.stringify(point)).sort())
  })

  it('rejects self-intersection, degenerate bore/area, duplicates and bounds', () => {
    const cases: Array<[AnnularContourPoint[], RegExp]> = [
      // Bow tie.
      [
        [
          { radial: 0, axial: 0 },
          { radial: 1, axial: 1 },
          { radial: 1, axial: 0 },
          { radial: 0, axial: 1 },
        ],
        /self-intersects/,
      ],
      // Every point on one radius: no bore extent.
      [
        [
          { radial: 0.5, axial: 0 },
          { radial: 0.5, axial: 1 },
          { radial: 0.5, axial: 0.5 },
        ],
        /radial extent/,
      ],
      // Nearly collinear, area below the tolerance.
      [
        [
          { radial: 0, axial: 0 },
          { radial: 1, axial: 0 },
          { radial: 1, axial: 1e-13 },
          { radial: 0, axial: 1e-13 },
        ],
        /encloses no area/,
      ],
      // Duplicate consecutive points.
      [
        [
          { radial: 0, axial: 0 },
          { radial: 1, axial: 0 },
          { radial: 1, axial: 0 },
          { radial: 0, axial: 1 },
        ],
        /zero length/,
      ],
      // Out-of-range coordinates.
      [
        [
          { radial: 1.2, axial: 0 },
          { radial: 1, axial: 0 },
          { radial: 1, axial: 1 },
        ],
        /radial/,
      ],
      [
        [
          { radial: 0, axial: -0.1 },
          { radial: 1, axial: 0 },
          { radial: 1, axial: 1 },
        ],
        /axial/,
      ],
      // Too few points.
      [
        [
          { radial: 0, axial: 0 },
          { radial: 1, axial: 1 },
        ],
        /at least 3/,
      ],
    ]
    for (const [contour, message] of cases) {
      expect(() => spec({ contour }), JSON.stringify(contour)).toThrow(message)
    }
    expect(() => spec({ contour: [{ radial: Number.NaN, axial: 0 }] })).toThrow(/contour/)
  })
})

describe('annular sector contour counts', () => {
  it('counts stepped partial/full rings from the contour point count', () => {
    // Six planar contour edges: 6 faces per interval, 24 corners.
    expect(countAnnularSectorGeometry(spec({ contour: STEPPED_CONTOUR, segments: 8 }))).toEqual({
      vertices: 6 * 9,
      faces: 6 * 8 + 2,
      corners: 24 * 8 + 2 * 6,
    })
    expect(countAnnularSectorGeometry(spec({ contour: STEPPED_CONTOUR, segments: 8, spanDegrees: 360 }))).toEqual({
      vertices: 6 * 8,
      faces: 6 * 8,
      corners: 24 * 8,
    })
    // Bevel contour: one split edge contributes 2 faces / 6 corners.
    expect(countAnnularSectorGeometry(spec({ contour: BEVEL_CONTOUR, segments: 6 }))).toEqual({
      vertices: 5 * 7,
      faces: (1 + 2 + 1 + 1 + 1) * 6 + 2,
      corners: (4 + 6 + 4 + 4 + 4) * 6 + 2 * 5,
    })
  })
})

describe('annular sector contour building', () => {
  it('stepped partial ring: exact envelope, watertight, outward, deterministic', () => {
    const p = part({ contour: STEPPED_CONTOUR, spanDegrees: 120, segments: 6 })
    const counts = countAnnularSectorGeometry(
      spec({ contour: STEPPED_CONTOUR, spanDegrees: 120, segments: 6 }),
    )
    expect(p.mesh.vertices).toHaveLength(counts.vertices)
    expect(p.mesh.faces).toHaveLength(counts.faces)
    for (const v of p.mesh.vertices) {
      const radius = Math.hypot(v.position.x, v.position.z)
      expect([1, 1.7, 3].some((r) => Math.abs(radius - r) < 1e-12)).toBe(true)
      expect([-1, 0, 1].some((y) => Math.abs(v.position.y - y) < 1e-12)).toBe(true)
    }
    expect(Math.max(...p.mesh.vertices.map((v) => Math.hypot(v.position.x, v.position.z)))).toBeCloseTo(3, 12)
    expect(Math.max(...p.mesh.vertices.map((v) => v.position.y))).toBeCloseTo(1, 12)
    expect(Math.min(...p.mesh.vertices.map((v) => v.position.y))).toBeCloseTo(-1, 12)
    for (const count of edgeIncidence(p).values()) expect(count).toBe(2)
    expect(signedVolume(p)).toBeGreaterThan(0)
    expect(radialCapFaces(p)).toHaveLength(2)
    for (const faceIndex of radialCapFaces(p)) {
      expect(p.mesh.faces[faceIndex].vertexIds).toHaveLength(STEPPED_CONTOUR.length)
    }
    // Watertight, consistently wound topology plus positive signed volume
    // means every face points outward (shared edges are walked once each
    // way; generatedMesh rejects inconsistent windings).
    const again = part({ contour: STEPPED_CONTOUR, spanDegrees: 120, segments: 6 })
    expect(again.mesh.vertices.map((v) => v.position)).toEqual(
      p.mesh.vertices.map((v) => v.position),
    )
    expect(again.mesh.faces.map((f) => f.vertexIds)).toEqual(
      p.mesh.faces.map((f) => f.vertexIds),
    )
  })

  it('beveled docking arc splits warped bands into outward triangles', () => {
    const p = part({ contour: BEVEL_CONTOUR, spanDegrees: 90, segments: 4 })
    const counts = countAnnularSectorGeometry(
      spec({ contour: BEVEL_CONTOUR, spanDegrees: 90, segments: 4 }),
    )
    expect(p.mesh.faces).toHaveLength(counts.faces)
    for (const count of edgeIncidence(p).values()) expect(count).toBe(2)
    expect(signedVolume(p)).toBeGreaterThan(0)
    const triangleFaces = p.mesh.faces.filter((face) => face.vertexIds.length === 3)
    expect(triangleFaces.length).toBeGreaterThan(0)
  })

  it('full ring contour welds the seam with no caps', () => {
    const p = part({ contour: STEPPED_CONTOUR, spanDegrees: 360, segments: 12 })
    const counts = countAnnularSectorGeometry(
      spec({ contour: STEPPED_CONTOUR, spanDegrees: 360, segments: 12 }),
    )
    expect(p.mesh.vertices).toHaveLength(counts.vertices)
    expect(p.mesh.faces).toHaveLength(counts.faces)
    const positions = new Set(
      p.mesh.vertices.map((v) => `${v.position.x},${v.position.y},${v.position.z}`),
    )
    expect(positions.size).toBe(p.mesh.vertices.length)
    expect(radialCapFaces(p)).toHaveLength(0)
    for (const count of edgeIncidence(p).values()) expect(count).toBe(2)
    expect(signedVolume(p)).toBeGreaterThan(0)
  })

  it('rectangular contour matches the default branch geometry', () => {
    const plain = part()
    const rect = part({ contour: RECTANGLE_CONTOUR })
    const clockwise = part({ contour: [...RECTANGLE_CONTOUR].reverse() })
    expect(countAnnularSectorGeometry(spec({ contour: RECTANGLE_CONTOUR }))).toEqual(
      countAnnularSectorGeometry(spec()),
    )
    expect(vertexPositionKey(rect)).toEqual(vertexPositionKey(plain))
    expect(vertexPositionKey(clockwise)).toEqual(vertexPositionKey(plain))
    expect(facePositionKeys(rect)).toEqual(facePositionKeys(plain))
    expect(facePositionKeys(clockwise)).toEqual(facePositionKeys(plain))
    expect(signedVolume(rect)).toBeCloseTo(signedVolume(plain), 9)
  })

  it('smoothShading tags contour bands only, radial caps flat', () => {
    const p = part({ contour: STEPPED_CONTOUR, spanDegrees: 90, segments: 4 }, { smoothShading: true })
    const bands = p.mesh.faces.slice(0, p.mesh.faces.length - 2)
    const caps = p.mesh.faces.slice(p.mesh.faces.length - 2)
    expect(bands.every((f) => f.smoothShading === true)).toBe(true)
    expect(caps.every((f) => f.smoothShading !== true)).toBe(true)
  })
})

describe('annular sector counts', () => {
  it('counts partial and full topology separately', () => {
    // Partial: segments+1 stations, 2 radial caps.
    expect(countAnnularSectorGeometry(spec({ spanDegrees: 90, segments: 4 }))).toEqual({
      vertices: 4 * 5,
      faces: 4 * 4 + 2,
      corners: 16 * 4 + 8,
    })
    expect(countAnnularSectorGeometry(spec({ spanDegrees: 90, segments: 1 }))).toEqual({
      vertices: 8,
      faces: 6,
      corners: 24,
    })
    // Full: segments stations welded by index, no caps.
    expect(countAnnularSectorGeometry(spec({ spanDegrees: 360, segments: 4 }))).toEqual({
      vertices: 16,
      faces: 16,
      corners: 64,
    })
    expect(countAnnularSectorGeometry(spec({ spanDegrees: 360, segments: 3 }))).toEqual({
      vertices: 12,
      faces: 12,
      corners: 48,
    })
  })
})

describe('annular sector part building', () => {
  it('builds a quarter sector: shared corners, centred height, positive volume', () => {
    const s = spec()
    const p = part()
    expect(p.name).toBe('Annular Sector')
    expect(p.mesh.vertices).toHaveLength(countAnnularSectorGeometry(s).vertices)
    expect(p.mesh.faces).toHaveLength(countAnnularSectorGeometry(s).faces)
    // Shared corners across top/bottom/walls: no duplicate positions.
    const positions = new Set(
      p.mesh.vertices.map((v) => `${v.position.x},${v.position.y},${v.position.z}`),
    )
    expect(positions.size).toBe(p.mesh.vertices.length)
    // Height centred on the origin; every vertex on inner or outer radius.
    for (const v of p.mesh.vertices) {
      expect(Math.abs(v.position.y)).toBeCloseTo(1, 12)
      const r = Math.hypot(v.position.x, v.position.z)
      expect(r === 1 || Math.abs(r - 1) < 1e-12 || Math.abs(r - 3) < 1e-12).toBe(true)
    }
    expect(signedVolume(p)).toBeGreaterThan(0)
    // Watertight: every undirected edge is incident to exactly 2 faces.
    for (const count of edgeIncidence(p).values()) expect(count).toBe(2)
  })

  it('smallest valid partial (1 segment, 90 degrees) builds a positive solid', () => {
    const p = part({ spanDegrees: 90, segments: 1 })
    expect(p.mesh.vertices).toHaveLength(8)
    expect(p.mesh.faces).toHaveLength(6)
    expect(signedVolume(p)).toBeGreaterThan(0)
    for (const count of edgeIncidence(p).values()) expect(count).toBe(2)
  })

  it('partial ring closes both radial ends (cap incidence); full ring has none', () => {
    const quarter = part({ spanDegrees: 90, segments: 4 })
    const caps = radialCapFaces(quarter)
    expect(caps).toHaveLength(2)
    // The two caps are the final faces in builder order.
    expect(caps).toEqual([quarter.mesh.faces.length - 2, quarter.mesh.faces.length - 1])

    const full = part({ spanDegrees: 360, segments: 4 })
    expect(radialCapFaces(full)).toHaveLength(0)
    expect(full.mesh.faces).toHaveLength(16)
  })

  it('full ring welds the seam by index: wrap faces join last station to first', () => {
    const s = spec({ spanDegrees: 360, segments: 4 })
    const p = part({ spanDegrees: 360, segments: 4 })
    expect(p.mesh.vertices).toHaveLength(4 * s.segments)
    // No duplicated seam positions.
    const positions = new Set(
      p.mesh.vertices.map((v) => `${v.position.x},${v.position.y},${v.position.z}`),
    )
    expect(positions.size).toBe(p.mesh.vertices.length)
    const indexById = new Map(p.mesh.vertices.map((v, i) => [v.id, i]))
    const stationOf = (index: number) => Math.floor(index / 4)
    const hasWrapFace = p.mesh.faces.some((face) => {
      const stations = new Set(face.vertexIds.map((id) => stationOf(indexById.get(id)!)))
      return stations.has(0) && stations.has(s.segments - 1)
    })
    expect(hasWrapFace).toBe(true)
    // Shared edges at the seam: every edge (including seam-crossing
    // bands) is incident to exactly two faces, no coincident caps.
    for (const count of edgeIncidence(p).values()) expect(count).toBe(2)
    expect(signedVolume(p)).toBeGreaterThan(0)
  })

  it('orients loops outward: top +Y, bottom -Y, outer out, inner toward axis', () => {
    const p = part({ spanDegrees: 90, segments: 4 })
    // Builder order per interval: top, bottom, outer, inner; caps last.
    const top = faceNormal(p, 0)
    expect(top.y).toBeGreaterThan(0)
    const bottom = faceNormal(p, 1)
    expect(bottom.y).toBeLessThan(0)
    const outer = faceNormal(p, 2)
    const outerC = faceCentroid(p, 2)
    expect(outer.x * outerC.x + outer.z * outerC.z).toBeGreaterThan(0)
    const inner = faceNormal(p, 3)
    const innerC = faceCentroid(p, 3)
    // Inner wall faces the cavity: normal points toward the +Y axis.
    expect(inner.x * innerC.x + inner.z * innerC.z).toBeLessThan(0)
    // Start cap (at angle 0) faces -Z; end cap (at 90 degrees) faces -X.
    const caps = radialCapFaces(p)
    const startN = faceNormal(p, caps[0])
    expect(startN.z).toBeLessThan(0)
    expect(Math.abs(startN.x)).toBeLessThan(1e-9)
    const endN = faceNormal(p, caps[1])
    expect(endN.x).toBeLessThan(0)
    expect(Math.abs(endN.z)).toBeLessThan(1e-9)
  })

  it('smoothShading tags bands (top/bottom/walls) only, radial caps flat', () => {
    const p = part({}, { smoothShading: true })
    const bands = p.mesh.faces.slice(0, 16)
    const caps = p.mesh.faces.slice(16)
    expect(bands.every((f) => f.smoothShading === true)).toBe(true)
    expect(caps).toHaveLength(2)
    expect(caps.every((f) => f.smoothShading !== true)).toBe(true)
  })

  it('is deterministic: rebuilding yields identical vertex positions', () => {
    const a = part()
    const b = part()
    expect(b.mesh.vertices.map((v) => v.position)).toEqual(
      a.mesh.vertices.map((v) => v.position),
    )
    const indexed = buildAnnularSectorIndexedMesh(spec())
    expect(indexed.vertices).toHaveLength(countAnnularSectorGeometry(spec()).vertices)
    expect(indexed.faces).toHaveLength(countAnnularSectorGeometry(spec()).faces)
  })
})
