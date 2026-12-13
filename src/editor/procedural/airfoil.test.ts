import { describe, expect, it } from 'vitest'
import type { PartRecord } from '../document'
import {
  countLoftGeometry,
  createLoftMesh,
  type LoftStation,
} from '../primitives'
import {
  MAX_AIRFOIL_SEGMENTS as DECL_MAX_SEGMENTS,
  MIN_AIRFOIL_SEGMENTS as DECL_MIN_SEGMENTS,
} from '../../scripting/editBatchDeclarations'
import {
  AIRFOIL_SHAPE,
  MAX_AIRFOIL_SEGMENTS,
  MIN_AIRFOIL_SEGMENTS,
  airfoilSectionPoints,
  airfoilStations,
  buildAirfoilIndexedMesh,
  countAirfoilGeometry,
  createAirfoilPart,
  normalizeAirfoilSpec,
  type AirfoilInput,
} from './airfoil'

const baseInput: AirfoilInput = {
  chord: 4,
  thickness: 0.5,
  camber: 0.1,
  span: 6,
  tipScale: 0.5,
  segments: 8,
}

function spec(over: Partial<AirfoilInput> = {}) {
  return normalizeAirfoilSpec({ ...baseInput, ...over })
}

function part(over: Partial<AirfoilInput> = {}, extra: Record<string, unknown> = {}): PartRecord {
  const result = createAirfoilPart({
    id: 'wing',
    position: { x: 0, y: 0, z: 0 },
    ...baseInput,
    ...over,
    ...extra,
  } as Parameters<typeof createAirfoilPart>[0])
  if (!result.ok) throw new Error(`airfoil build failed: ${JSON.stringify(result.issues)}`)
  return result.part
}

function ringAt(p: PartRecord, z: number) {
  return p.mesh.vertices
    .filter((v) => v.position.z === z)
    .map((v) => v.position)
}

function signedArea(points: ReadonlyArray<{ x: number; y: number }>): number {
  let twice = 0
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]
    const b = points[(i + 1) % points.length]
    twice += a.x * b.y - b.x * a.y
  }
  return twice / 2
}

function newell(points: ReadonlyArray<{ x: number; y: number; z: number }>): [number, number, number] {
  let x = 0
  let y = 0
  let z = 0
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]
    const b = points[(i + 1) % points.length]
    x += (a.y - b.y) * (a.z + b.z)
    y += (a.z - b.z) * (a.x + b.x)
    z += (a.x - b.x) * (a.y + b.y)
  }
  return [x, y, z]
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

describe('airfoil normalization', () => {
  it('accepts signed camber (positive, zero, negative) and boundary segment counts', () => {
    expect(spec()).toMatchObject({ shape: AIRFOIL_SHAPE, camber: 0.1, tipScale: 0.5 })
    expect(spec({ camber: 0 })).toMatchObject({ camber: 0 })
    expect(spec({ camber: -0.25 })).toMatchObject({ camber: -0.25 })
    expect(spec({ segments: MIN_AIRFOIL_SEGMENTS }).segments).toBe(4)
    expect(spec({ segments: MAX_AIRFOIL_SEGMENTS }).segments).toBe(15)
    expect(spec({ tipScale: 2 }).tipScale).toBe(2)
  })

  it('rejects bad chord/thickness/camber/span/tipScale/segments naming the field', () => {
    const bad: Array<[Partial<AirfoilInput>, string]> = [
      [{ chord: 0 }, 'chord'],
      [{ chord: -4 }, 'chord'],
      [{ chord: Number.NaN }, 'chord'],
      [{ chord: Number.POSITIVE_INFINITY }, 'chord'],
      [{ thickness: 0 }, 'thickness'],
      [{ thickness: -0.5 }, 'thickness'],
      [{ thickness: Number.NaN }, 'thickness'],
      [{ camber: Number.NaN }, 'camber'],
      [{ camber: Number.POSITIVE_INFINITY }, 'camber'],
      [{ camber: Number.NEGATIVE_INFINITY }, 'camber'],
      [{ span: 0 }, 'span'],
      [{ span: -6 }, 'span'],
      [{ span: Number.POSITIVE_INFINITY }, 'span'],
      [{ tipScale: 0 }, 'tipScale'],
      [{ tipScale: -0.5 }, 'tipScale'],
      [{ tipScale: Number.NaN }, 'tipScale'],
      [{ tipScale: Number.POSITIVE_INFINITY }, 'tipScale'],
      [{ segments: MIN_AIRFOIL_SEGMENTS - 1 }, 'segments'],
      [{ segments: MAX_AIRFOIL_SEGMENTS + 1 }, 'segments'],
      [{ segments: 4.5 }, 'segments'],
      [{ segments: Number.NaN }, 'segments'],
    ]
    for (const [over, field] of bad) {
      expect(() => spec(over), JSON.stringify(over)).toThrow(new RegExp(field))
    }
  })

  it('declaration caps mirror builder caps', () => {
    expect(DECL_MIN_SEGMENTS).toBe(MIN_AIRFOIL_SEGMENTS)
    expect(DECL_MAX_SEGMENTS).toBe(MAX_AIRFOIL_SEGMENTS)
    expect(MIN_AIRFOIL_SEGMENTS).toBe(4)
    expect(MAX_AIRFOIL_SEGMENTS).toBe(15)
  })
})

describe('airfoil section sampling', () => {
  it('loop length is 2*segments with exactly one vertex at each end, CCW', () => {
    for (const segments of [MIN_AIRFOIL_SEGMENTS, 5, 8, MAX_AIRFOIL_SEGMENTS]) {
      const s = spec({ segments })
      const points = airfoilSectionPoints(s)
      expect(points, `segments=${segments}`).toHaveLength(2 * segments)
      expect(signedArea(points)).toBeGreaterThan(0)
      const keys = points.map((p) => `${p.x},${p.y}`)
      expect(new Set(keys).size).toBe(points.length)
      expect(points.filter((p) => p.x === 0 && p.y === 0)).toHaveLength(1)
      expect(points.filter((p) => p.x === s.chord && p.y === 0)).toHaveLength(1)
      // No consecutive (incl wrap) duplicates.
      for (let i = 0; i < points.length; i += 1) {
        expect(points[i]).not.toEqual(points[(i + 1) % points.length])
      }
    }
  })

  it('samples x=t*chord, centre 4*camber*t*(1-t), half-thickness 0.5*thickness*sin(pi*t)', () => {
    const s = spec({ segments: 4 })
    const points = airfoilSectionPoints(s)
    // segments=4, t in {0,.25,.5,.75,1}; lower LE->TE then upper TE->LE.
    expect(points[0]).toEqual({ x: 0, y: 0 })
    for (const t of [0.25, 0.5, 0.75]) {
      const centre = 4 * s.camber * t * (1 - t)
      const half = 0.5 * s.thickness * Math.sin(Math.PI * t)
      const lower = points.find((p) => p.x === t * s.chord && p.y < centre)
      const upper = points.find((p) => p.x === t * s.chord && p.y > centre)
      expect(lower, `lower t=${t}`).toBeDefined()
      expect(upper, `upper t=${t}`).toBeDefined()
      expect(lower!.y).toBeCloseTo(centre - half, 12)
      expect(upper!.y).toBeCloseTo(centre + half, 12)
    }
    expect(points.find((p) => p.x === s.chord)).toEqual({ x: s.chord, y: 0 })
  })

  it('thickness at centre equals thickness; centre mean equals camber sign', () => {
    for (const camber of [0.2, 0, -0.3]) {
      const s = spec({ camber, segments: 8 })
      const midX = s.chord / 2
      const atMid = airfoilSectionPoints(s).filter((p) => p.x === midX)
      expect(atMid, `camber=${camber}`).toHaveLength(2)
      const ys = atMid.map((p) => p.y)
      expect(Math.max(...ys) - Math.min(...ys)).toBeCloseTo(s.thickness, 12)
      expect((Math.max(...ys) + Math.min(...ys)) / 2).toBeCloseTo(camber, 12)
    }
  })

  it('stations: centred span, root at -span/2, tip scaled about chord midpoint at +span/2', () => {
    const s = spec()
    const stations: LoftStation[] = airfoilStations(s)
    expect(stations).toHaveLength(2)
    expect(stations[0].z).toBe(-s.span / 2)
    expect(stations[1].z).toBe(s.span / 2)
    expect(stations[0].points).toEqual(airfoilSectionPoints(s))
    const midX = s.chord / 2
    stations[1].points.forEach((tip, i) => {
      const root = stations[0].points[i]
      expect(tip.x).toBeCloseTo(midX + s.tipScale * (root.x - midX), 12)
      expect(tip.y).toBeCloseTo(s.tipScale * root.y, 12)
    })
    const tipXs = stations[1].points.map((p) => p.x)
    expect(Math.max(...tipXs) - Math.min(...tipXs)).toBeCloseTo(s.tipScale * s.chord, 12)
    expect(Math.min(...tipXs)).toBeCloseTo(midX - (s.tipScale * s.chord) / 2, 12)
    expect(Math.max(...tipXs)).toBeCloseTo(midX + (s.tipScale * s.chord) / 2, 12)
    // One leading-edge and one trailing-edge vertex on the tip ring too.
    expect(stations[1].points.filter((p) => p.y === 0)).toHaveLength(2)
  })
})

describe('airfoil geometry + counts', () => {
  it('exact counts at min/default/max match countLoftGeometry and the built mesh', () => {
    const cases: Array<[Partial<AirfoilInput>, number, number, number]> = [
      [{ segments: MIN_AIRFOIL_SEGMENTS }, 16, 10, 48],
      [{}, 32, 18, 96],
      [{ segments: MAX_AIRFOIL_SEGMENTS }, 60, 32, 180],
    ]
    for (const [over, vertices, faces, corners] of cases) {
      const s = spec(over)
      const counts = countAirfoilGeometry(s)
      expect(counts, JSON.stringify(over)).toEqual({
        vertices,
        faces,
        corners,
        loopPoints: 2 * s.segments,
      })
      const loft = countLoftGeometry({ stations: airfoilStations(s), caps: true })
      expect(counts.vertices).toBe(loft.vertices)
      expect(counts.faces).toBe(loft.faces)
      const built = part(over)
      expect(built.mesh.vertices).toHaveLength(vertices)
      expect(built.mesh.faces).toHaveLength(faces)
      expect(built.mesh.faces.reduce((sum, f) => sum + f.vertexIds.length, 0)).toBe(corners)
      // Two corresponding rings, centred span.
      expect(ringAt(built, -s.span / 2)).toHaveLength(2 * s.segments)
      expect(ringAt(built, s.span / 2)).toHaveLength(2 * s.segments)
      // No unreferenced vertices.
      const used = new Set(built.mesh.faces.flatMap((f) => f.vertexIds))
      expect(used.size).toBe(built.mesh.vertices.length)
      for (const v of built.mesh.vertices) expect(used.has(v.id)).toBe(true)
    }
  })

  it('shared capped loft parity: identical positions and face sets as createLoftMesh', () => {
    const s = spec()
    const loftMesh = createLoftMesh({ idPrefix: 'wing', stations: airfoilStations(s), caps: true })
    const indexed = buildAirfoilIndexedMesh(s)
    expect(indexed.vertices).toHaveLength(loftMesh.vertices.length)
    expect(indexed.faces).toHaveLength(loftMesh.faces.length)
    const byPos = (arr: ReadonlyArray<readonly number[]>) =>
      arr.map((v) => v.join(',')).sort()
    expect(byPos(indexed.vertices)).toEqual(
      byPos(loftMesh.vertices.map((v) => [v.position.x, v.position.y, v.position.z])),
    )
    const loftById = new Map(loftMesh.vertices.map((v) => [v.id, v.position]))
    const loftSets = loftMesh.faces
      .map((f) =>
        f.vertexIds
          .map((id) => {
            const p = loftById.get(id)!
            return `${p.x},${p.y},${p.z}`
          })
          .sort()
          .join('|'),
      )
      .sort()
    const indexedSets = indexed.faces
      .map((f) => f.indices.map((i) => indexed.vertices[i].join(',')).sort().join('|'))
      .sort()
    expect(indexedSets).toEqual(loftSets)
  })

  it('outward winding: positive signed volume, -Z start cap, +Z end cap, band normals outward', () => {
    const built = part()
    expect(signedVolume(built)).toBeGreaterThan(0)
    const byId = new Map(built.mesh.vertices.map((v) => [v.id, v.position]))
    const caps = built.mesh.faces.filter(
      (f) => new Set(f.vertexIds.map((id) => byId.get(id)!.z)).size === 1,
    )
    expect(caps).toHaveLength(2)
    for (const cap of caps) {
      const pts = cap.vertexIds.map((id) => byId.get(id)!)
      const [, , nz] = newell(pts)
      const z = pts[0].z
      if (z < 0) expect(nz).toBeLessThan(0)
      else expect(nz).toBeGreaterThan(0)
      // Cap is one ngon over the whole loop, not a fan.
      expect(cap.vertexIds.length).toBe(2 * baseInput.segments)
    }
    const bands = built.mesh.faces.filter((f) => f.vertexIds.length === 4)
    expect(bands).toHaveLength(2 * baseInput.segments)
  })

  it('tapered tip: tip thickness and camber centre scale by tipScale (symmetric vs cambered)', () => {
    for (const camber of [0, 0.2, -0.2]) {
      const built = part({ camber, tipScale: 0.5, segments: 8 })
      const root = ringAt(built, -3)
      const tip = ringAt(built, 3)
      const rootMid = root.filter((p) => p.x === 2)
      const tipMid = tip.filter((p) => p.x === 2)
      expect(rootMid).toHaveLength(2)
      expect(tipMid).toHaveLength(2)
      const rootYs = rootMid.map((p) => p.y)
      const tipYs = tipMid.map((p) => p.y)
      expect(Math.max(...rootYs) - Math.min(...rootYs)).toBeCloseTo(0.5, 12)
      expect(Math.max(...tipYs) - Math.min(...tipYs)).toBeCloseTo(0.25, 12)
      expect((Math.max(...rootYs) + Math.min(...rootYs)) / 2).toBeCloseTo(camber, 12)
      expect((Math.max(...tipYs) + Math.min(...tipYs)) / 2).toBeCloseTo(camber * 0.5, 12)
    }
  })

  it('smoothShading tags bands smooth and caps flat; flat by default', () => {
    const smooth = part({}, { smoothShading: true })
    const byId = new Map(smooth.mesh.vertices.map((v) => [v.id, v.position]))
    for (const face of smooth.mesh.faces) {
      const isCap = new Set(face.vertexIds.map((id) => byId.get(id)!.z)).size === 1
      expect(face.smoothShading === true).toBe(!isCap)
    }
    const flat = part()
    expect(flat.mesh.faces.every((f) => f.smoothShading !== true)).toBe(true)
  })

  it('rejects coordinates past the generated-mesh cap without a part', () => {
    const result = createAirfoilPart({
      id: 'huge',
      position: { x: 0, y: 0, z: 0 },
      ...baseInput,
      chord: 3_000_000,
    })
    expect(result.ok).toBe(false)
  })

  it('deterministic element ids derive from the part id', () => {
    const built = part()
    expect(built.id).toBe('wing')
    expect(built.name).toBe('Airfoil')
    expect(built.mesh.vertices[0].id).toBe('wing-v0')
    expect(built.mesh.faces[0].id).toBe('wing-f0')
  })
})
