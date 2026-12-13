import { describe, expect, it } from 'vitest'
import type { PartRecord } from '../document'
import { countSweepGeometry, validateSweepPathPoints, validateSweepSectionPoints } from '../primitives'
import {
  MAX_HELIX_SEGMENTS as DECL_MAX_SEGMENTS,
  MAX_HELIX_STEPS as DECL_MAX_STEPS,
  MIN_HELIX_SEGMENTS as DECL_MIN_SEGMENTS,
  MIN_HELIX_STEPS as DECL_MIN_STEPS,
  MIN_HELIX_STEPS_PER_TURN as DECL_PER_TURN,
} from '../../scripting/editBatchDeclarations'
import {
  HELIX_SHAPE,
  MAX_HELIX_SEGMENTS,
  MAX_HELIX_STEPS,
  MIN_HELIX_SEGMENTS,
  MIN_HELIX_STEPS,
  MIN_HELIX_STEPS_PER_TURN,
  buildHelixIndexedMesh,
  countHelixGeometry,
  createHelixPart,
  helixPathPoints,
  helixSectionPoints,
  normalizeHelixSpec,
  type HelixInput,
} from './helix'

const baseInput: HelixInput = {
  radius: 3,
  pitch: 2,
  turns: 2,
  tubeRadius: 0.5,
  steps: 16,
  segments: 6,
}

function spec(over: Partial<HelixInput> = {}) {
  return normalizeHelixSpec({ ...baseInput, ...over })
}

function part(over: Partial<HelixInput> = {}, extra: Record<string, unknown> = {}): PartRecord {
  const result = createHelixPart({
    id: 'coil',
    position: { x: 0, y: 0, z: 0 },
    ...baseInput,
    ...over,
    ...extra,
  } as Parameters<typeof createHelixPart>[0])
  if (!result.ok) throw new Error(`helix build failed: ${JSON.stringify(result.issues)}`)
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

function ringCentroids(p: PartRecord, segments: number) {
  const centroids: Array<{ x: number; y: number; z: number }> = []
  for (let i = 0; i < p.mesh.vertices.length / segments; i += 1) {
    const ring = p.mesh.vertices.slice(i * segments, (i + 1) * segments)
    centroids.push({
      x: ring.reduce((s, v) => s + v.position.x, 0) / segments,
      y: ring.reduce((s, v) => s + v.position.y, 0) / segments,
      z: ring.reduce((s, v) => s + v.position.z, 0) / segments,
    })
  }
  return centroids
}

describe('helix normalization', () => {
  it('accepts boundaries: min/max steps and segments, at least four intervals per turn', () => {
    expect(spec()).toMatchObject({ shape: HELIX_SHAPE, pitch: 2, turns: 2 })
    // Exactly four intervals per turn is the floor.
    expect(spec({ steps: MIN_HELIX_STEPS, turns: 0.75 }).steps).toBe(3)
    expect(spec({ steps: 8, turns: 2 }).turns).toBe(2)
    // Largest legal coil: 63 steps at 15.75 turns.
    expect(spec({ steps: MAX_HELIX_STEPS, turns: 15.75, segments: MAX_HELIX_SEGMENTS }).segments).toBe(32)
    expect(spec({ segments: MIN_HELIX_SEGMENTS }).segments).toBe(3)
    // Signed pitch and fractional turns are legal.
    expect(spec({ pitch: -2, turns: 1.5, steps: 12 }).pitch).toBe(-2)
    expect(MIN_HELIX_STEPS_PER_TURN).toBe(4)
  })

  it('rejects bad radius/pitch/turns/tubeRadius/steps/segments naming the field', () => {
    const bad: Array<[Partial<HelixInput>, string]> = [
      [{ radius: 0 }, 'radius'],
      [{ radius: -3 }, 'radius'],
      [{ radius: Number.NaN }, 'radius'],
      [{ radius: Number.POSITIVE_INFINITY }, 'radius'],
      [{ tubeRadius: 0 }, 'tubeRadius'],
      [{ tubeRadius: -0.5 }, 'tubeRadius'],
      [{ tubeRadius: Number.NaN }, 'tubeRadius'],
      [{ pitch: 0 }, 'pitch'],
      [{ pitch: Number.NaN }, 'pitch'],
      [{ pitch: Number.POSITIVE_INFINITY }, 'pitch'],
      [{ pitch: Number.NEGATIVE_INFINITY }, 'pitch'],
      [{ turns: 0 }, 'turns'],
      [{ turns: -1 }, 'turns'],
      [{ turns: Number.NaN }, 'turns'],
      [{ turns: Number.POSITIVE_INFINITY }, 'turns'],
      [{ steps: MIN_HELIX_STEPS - 1 }, 'steps'],
      [{ steps: MAX_HELIX_STEPS + 1 }, 'steps'],
      [{ steps: 4.5 }, 'steps'],
      [{ steps: Number.NaN }, 'steps'],
      [{ segments: MIN_HELIX_SEGMENTS - 1 }, 'segments'],
      [{ segments: MAX_HELIX_SEGMENTS + 1 }, 'segments'],
      [{ segments: 6.5 }, 'segments'],
      // Fewer than four intervals per turn (3 steps over a full turn).
      [{ steps: 3, turns: 1 }, 'steps'],
      [{ steps: 7, turns: 2 }, 'steps'],
    ]
    for (const [over, field] of bad) {
      expect(() => spec(over), JSON.stringify(over)).toThrow(new RegExp(field))
    }
  })

  it('declaration caps mirror builder caps', () => {
    expect(DECL_MIN_STEPS).toBe(MIN_HELIX_STEPS)
    expect(DECL_MAX_STEPS).toBe(MAX_HELIX_STEPS)
    expect(DECL_MIN_SEGMENTS).toBe(MIN_HELIX_SEGMENTS)
    expect(DECL_MAX_SEGMENTS).toBe(MAX_HELIX_SEGMENTS)
    expect(DECL_PER_TURN).toBe(MIN_HELIX_STEPS_PER_TURN)
  })
})

describe('helix path sampling', () => {
  it('samples steps+1 rings from (radius,0,0) with monotone pitch height', () => {
    const s = spec()
    const path = helixPathPoints(s)
    expect(path).toHaveLength(s.steps + 1)
    expect(path[0]).toEqual({ x: 3, y: 0, z: 0 })
    // Integer turns: the last point closes the circle above the first.
    expect(path[path.length - 1].x).toBeCloseTo(3, 12)
    expect(path[path.length - 1].z).toBeCloseTo(0, 12)
    expect(path[path.length - 1].y).toBeCloseTo(2 * 2, 12)
    for (let i = 1; i < path.length; i += 1) {
      expect(path[i].y).toBeGreaterThan(path[i - 1].y)
      expect(Math.hypot(path[i].x, path[i].z)).toBeCloseTo(3, 12)
    }
    expect(validateSweepPathPoints(path, false)).toBeNull()
  })

  it('separates pitch sign from angular order: negative pitch mirrors y only', () => {
    const up = helixPathPoints(spec({ pitch: 2 }))
    const down = helixPathPoints(spec({ pitch: -2 }))
    for (let i = 0; i < up.length; i += 1) {
      expect(down[i].x).toBeCloseTo(up[i].x, 12)
      expect(down[i].z).toBeCloseTo(up[i].z, 12)
      expect(down[i].y).toBeCloseTo(-up[i].y, 12)
    }
    // Angular order always increases (x -> z) regardless of pitch sign:
    // successive xz radius vectors rotate toward +Z, so the y-component
    // of a x b (a.z*b.x - a.x*b.z) is negative at every step.
    for (const path of [up, down]) {
      for (let i = 1; i < path.length; i += 1) {
        const crossY =
          path[i - 1].z * path[i].x - path[i].z * path[i - 1].x
        expect(crossY).toBeLessThan(0)
      }
      expect(validateSweepPathPoints(path, false)).toBeNull()
    }
  })

  it('fractional turns end mid-circle at exact pitch*turns height', () => {
    const path = helixPathPoints(spec({ turns: 1.5, steps: 12 }))
    const last = path[path.length - 1]
    expect(last.x).toBeCloseTo(-3, 9)
    expect(last.z).toBeCloseTo(0, 9)
    expect(last.y).toBeCloseTo(3, 12)
  })

  it('is deterministic: repeated sampling is identical', () => {
    expect(helixPathPoints(spec())).toEqual(helixPathPoints(spec()))
    expect(helixSectionPoints(spec())).toEqual(helixSectionPoints(spec()))
  })
})

describe('helix circular section', () => {
  it('samples a CCW circle of tubeRadius with segments points', () => {
    const section = helixSectionPoints(spec())
    expect(section).toHaveLength(6)
    expect(section[0]).toEqual({ x: 0.5, y: 0 })
    for (const p of section) {
      expect(Math.hypot(p.x, p.y)).toBeCloseTo(0.5, 12)
    }
    // CCW: positive shoelace area, no duplicated seam point.
    let twice = 0
    for (let i = 0; i < section.length; i += 1) {
      const a = section[i]
      const b = section[(i + 1) % section.length]
      twice += a.x * b.y - b.x * a.y
    }
    expect(twice / 2).toBeGreaterThan(0)
    expect(validateSweepSectionPoints(section)).toBeNull()
  })

  it('counts match the shared sweep counter plus exact corners', () => {
    const s = spec({ steps: 63, turns: 15.75, segments: 32 })
    const counts = countHelixGeometry(s)
    const sweep = countSweepGeometry({
      path: helixPathPoints(s),
      section: helixSectionPoints(s),
      caps: true,
    })
    expect(counts.vertices).toBe(sweep.vertices)
    // Sweep band quads split into triangle pairs; caps stay whole.
    expect(counts.faces).toBe(2 * (sweep.faces - 2) + 2)
    expect(counts.vertices).toBe(64 * 32)
    expect(counts.faces).toBe(2 * 63 * 32 + 2)
    expect(counts.corners).toBe(6 * 63 * 32 + 2 * 32)
    expect(countHelixGeometry(spec())).toEqual({
      vertices: 17 * 6,
      faces: 2 * 16 * 6 + 2,
      corners: 6 * 16 * 6 + 2 * 6,
    })
  })
})

describe('helix part building', () => {
  it('builds steps+1 unwelded rings, split band triangles and two ngon caps; positive volume', () => {
    const s = spec()
    const p = part()
    expect(p.name).toBe('Helix')
    expect(p.mesh.vertices).toHaveLength(countHelixGeometry(s).vertices)
    expect(p.mesh.faces).toHaveLength(countHelixGeometry(s).faces)
    // Repeated-endpoint behaviour: integer turns do NOT weld first/last
    // rings — the last ring sits pitch*turns above the first.
    const centroids = ringCentroids(p, s.segments)
    expect(centroids).toHaveLength(s.steps + 1)
    const path = helixPathPoints(s)
    for (let i = 0; i < centroids.length; i += 1) {
      expect(centroids[i].x).toBeCloseTo(path[i].x, 9)
      expect(centroids[i].y).toBeCloseTo(path[i].y, 9)
      expect(centroids[i].z).toBeCloseTo(path[i].z, 9)
    }
    expect(centroids[0].y).toBeCloseTo(0, 12)
    expect(centroids[centroids.length - 1].y).toBeCloseTo(4, 12)
    // Bands first (triangle pairs from the split warped quads), then
    // exactly two cap faces with `segments` corners.
    const bands = p.mesh.faces.slice(0, 2 * s.steps * s.segments)
    expect(bands.every((f) => f.vertexIds.length === 3)).toBe(true)
    const caps = p.mesh.faces.slice(2 * s.steps * s.segments)
    expect(caps).toHaveLength(2)
    expect(caps.every((f) => f.vertexIds.length === s.segments)).toBe(true)
    // No unreferenced vertices; outward winding gives positive volume.
    const used = new Set(p.mesh.faces.flatMap((f) => f.vertexIds))
    expect(used.size).toBe(p.mesh.vertices.length)
    expect(signedVolume(p)).toBeGreaterThan(0)
  })

  it('negative pitch keeps positive volume and mirrored heights (handedness)', () => {
    const up = part({ pitch: 2 })
    const down = part({ pitch: -2 })
    expect(signedVolume(up)).toBeGreaterThan(0)
    expect(signedVolume(down)).toBeGreaterThan(0)
    // Mirrored pitch keeps (nearly) the same polyhedral volume; the
    // small residue is frame transport + diagonal choice on the
    // warped bands, not a winding flip.
    expect(Math.abs(signedVolume(down) - signedVolume(up))).toBeLessThan(0.5)
    const downCentroids = ringCentroids(down, 6)
    expect(downCentroids[downCentroids.length - 1].y).toBeCloseTo(-4, 12)
  })

  it('deterministic frames: rebuilding yields identical vertex positions', () => {
    const a = part()
    const b = part()
    expect(b.mesh.vertices.map((v) => v.position)).toEqual(
      a.mesh.vertices.map((v) => v.position),
    )
  })

  it('smoothShading tags bands only, caps stay flat', () => {
    const s = spec()
    const p = part({}, { smoothShading: true })
    const bands = p.mesh.faces.slice(0, 2 * s.steps * s.segments)
    const caps = p.mesh.faces.slice(2 * s.steps * s.segments)
    expect(bands.every((f) => f.smoothShading === true)).toBe(true)
    expect(caps.every((f) => f.smoothShading !== true)).toBe(true)
  })

  it('indexed mesh agrees with the part vertex/face counts', () => {
    const s = spec()
    const indexed = buildHelixIndexedMesh(s)
    expect(indexed.vertices).toHaveLength(countHelixGeometry(s).vertices)
    expect(indexed.faces).toHaveLength(countHelixGeometry(s).faces)
    const corners = indexed.faces.reduce((sum, f) => sum + f.indices.length, 0)
    expect(corners).toBe(countHelixGeometry(s).corners)
  })
})
