import { describe, expect, it } from 'vitest'
import type { PartRecord } from '../document'
import {
  countLatheGeometry,
  createLatheMesh,
  validateLatheProfilePoints,
  type LatheProfilePoint,
} from '../primitives'
import {
  MAX_AXIAL_SEGMENTS,
  MAX_AXIAL_STEPS,
  MIN_AXIAL_SEGMENTS,
  MIN_AXIAL_STEPS,
  axialShapeProfile,
  countAxialShapeGeometry,
  createCapsulePart,
  createDomePart,
  createFrustumPart,
  createOgivePart,
  normalizeCapsuleSpec,
  normalizeDomeSpec,
  normalizeFrustumSpec,
  normalizeOgiveSpec,
  type NormalizedAxialShapeSpec,
} from './axialShapes'

const capsuleInput = { bottomRadius: 1, topRadius: 2, height: 8, segments: 6, steps: 4 }
const domeInput = { radius: 3, height: 2, segments: 6, steps: 4 }
const ogiveInput = { radius: 2, height: 5, segments: 6, steps: 4 }
const frustumInput = { bottomRadius: 1, topRadius: 2.5, height: 3, segments: 5 }

function verticesOf(part: PartRecord) {
  return part.mesh.vertices.map((v) => v.position)
}

function facesOf(part: PartRecord) {
  const byId = new Map(part.mesh.vertices.map((v) => [v.id, v.position]))
  return part.mesh.faces.map((face) => ({
    face,
    points: face.vertexIds.map((id) => {
      const p = byId.get(id)
      if (!p) throw new Error(`missing vertex ${id}`)
      return p
    }),
  }))
}

function newell(points: { x: number; y: number; z: number }[]): [number, number, number] {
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

function signedVolume(part: PartRecord): number {
  const byIdMap = new Map(part.mesh.vertices.map((v) => [v.id, v.position]))
  let volume = 0
  for (const face of part.mesh.faces) {
    const pts = face.vertexIds.map((id) => byIdMap.get(id)!)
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

describe('axial normalization', () => {
  it('rejects nonpositive residual capsule body and checks radii independently', () => {
    expect(() => normalizeCapsuleSpec({ ...capsuleInput, height: 3 })).toThrow(/height/)
    expect(() => normalizeCapsuleSpec({ ...capsuleInput, height: 2.5 })).toThrow(/height/)
    expect(normalizeCapsuleSpec({ ...capsuleInput, height: 3.5 })).toMatchObject({ height: 3.5 })
    expect(() => normalizeCapsuleSpec({ ...capsuleInput, bottomRadius: 0 })).toThrow(/bottomRadius/)
    expect(() => normalizeCapsuleSpec({ ...capsuleInput, topRadius: -1 })).toThrow(/topRadius/)
    expect(() => normalizeCapsuleSpec({ ...capsuleInput, topRadius: Number.NaN })).toThrow(/topRadius/)
  })

  it('rejects bad radius, height, segments and steps per variant', () => {
    expect(() => normalizeDomeSpec({ ...domeInput, radius: 0 })).toThrow(/radius/)
    expect(() => normalizeOgiveSpec({ ...ogiveInput, height: Infinity })).toThrow(/height/)
    expect(() => normalizeFrustumSpec({ ...frustumInput, bottomRadius: -0.5 })).toThrow(/bottomRadius/)
    expect(() => normalizeFrustumSpec({ ...frustumInput, topRadius: 0 })).toThrow(/topRadius/)
    expect(() => normalizeDomeSpec({ ...domeInput, segments: MIN_AXIAL_SEGMENTS - 1 })).toThrow(/segments/)
    expect(() => normalizeDomeSpec({ ...domeInput, segments: MAX_AXIAL_SEGMENTS + 1 })).toThrow(/segments/)
    expect(() => normalizeOgiveSpec({ ...ogiveInput, steps: MIN_AXIAL_STEPS - 1 })).toThrow(/steps/)
    expect(() => normalizeCapsuleSpec({ ...capsuleInput, steps: MAX_AXIAL_STEPS + 1 })).toThrow(/steps/)
    expect(() => normalizeCapsuleSpec({ ...capsuleInput, steps: 2.5 })).toThrow(/steps/)
  })
})

describe('axial profiles', () => {
  it('capsule: two poles, exact height, deduplicated tangency samples, no consecutive duplicates', () => {
    const spec = normalizeCapsuleSpec(capsuleInput)
    const profile = axialShapeProfile(spec)
    expect(profile[0]).toEqual({ radius: 0, height: -4 })
    expect(profile[profile.length - 1]).toEqual({ radius: 0, height: 4 })
    expect(profile[profile.length - 1].height - profile[0].height).toBe(8)
    expect(profile.filter((p) => p.radius === 0)).toHaveLength(2)
    // Bottom tangency (bottomRadius at bottom centre) and top tangency exactly once.
    expect(profile.filter((p) => p.radius === 1 && p.height === -3)).toHaveLength(1)
    expect(profile.filter((p) => p.radius === 2 && p.height === 2)).toHaveLength(1)
    for (let i = 1; i < profile.length; i += 1) {
      expect(profile[i]).not.toEqual(profile[i - 1])
      expect(profile[i].height).toBeGreaterThan(profile[i - 1].height)
    }
    expect(validateLatheProfilePoints(profile)).toBeNull()
    expect(MAX_AXIAL_STEPS).toBeGreaterThan(0)
  })

  it('dome: one pole, no zero-area closing ring, half-ellipse samples', () => {
    const profile = axialShapeProfile(normalizeDomeSpec(domeInput))
    expect(profile).toHaveLength(domeInput.steps + 1)
    expect(profile.filter((p) => p.radius === 0)).toHaveLength(1)
    expect(profile[0]).toEqual({ radius: 3, height: -1 })
    expect(profile[profile.length - 1]).toEqual({ radius: 0, height: 1 })
    // Ellipse: (r/R)^2 + ((y+R? ) ...) semi-axes radius x height: ((y+1)/2)^2 + (r/3)^2 = 1 scaled.
    for (const p of profile) {
      const t = (p.height + 1) / 2
      expect((p.radius / 3) ** 2 + t ** 2).toBeCloseTo(1, 10)
    }
    expect(validateLatheProfilePoints(profile)).toBeNull()
  })

  it('ogive: r(t)=radius*(1-t^2), one pole, flat base ring', () => {
    const profile = axialShapeProfile(normalizeOgiveSpec(ogiveInput))
    expect(profile).toHaveLength(ogiveInput.steps + 1)
    expect(profile[0]).toEqual({ radius: 2, height: -2.5 })
    expect(profile[profile.length - 1]).toEqual({ radius: 0, height: 2.5 })
    const mid = profile[2]
    expect(mid.radius).toBeCloseTo(2 * (1 - 0.25), 12)
    expect(mid.height).toBeCloseTo(0, 12)
    expect(validateLatheProfilePoints(profile)).toBeNull()
  })

  it('frustum: straight two-point profile with exact endpoints', () => {
    const profile = axialShapeProfile(normalizeFrustumSpec(frustumInput))
    expect(profile).toEqual([
      { radius: 1, height: -1.5 },
      { radius: 2.5, height: 1.5 },
    ])
    expect(validateLatheProfilePoints(profile)).toBeNull()
  })
})

describe('axial counts via lathe core', () => {
  const specs: NormalizedAxialShapeSpec[] = [
    normalizeCapsuleSpec(capsuleInput),
    normalizeDomeSpec(domeInput),
    normalizeOgiveSpec(ogiveInput),
    normalizeFrustumSpec(frustumInput),
  ]

  it('countAxialShapeGeometry equals countLatheGeometry plus exact corners', () => {
    for (const spec of specs) {
      const profile: LatheProfilePoint[] = axialShapeProfile(spec)
      const lathe = countLatheGeometry({ profile, segments: spec.segments, closed: true })
      const counts = countAxialShapeGeometry(spec)
      expect(counts.vertices).toBe(lathe.vertices)
      expect(counts.faces).toBe(lathe.faces)
      let corners = 0
      for (let i = 0; i < profile.length - 1; i += 1) {
        corners += spec.segments * (profile[i].radius === 0 || profile[i + 1].radius === 0 ? 3 : 4)
      }
      if (profile[0].radius > 0) corners += spec.segments * 3
      if (profile[profile.length - 1].radius > 0) corners += spec.segments * 3
      expect(counts.corners).toBe(corners)
      const mesh = createLatheMesh({ idPrefix: 'probe', profile, segments: spec.segments, closed: true })
      expect(mesh.vertices).toHaveLength(lathe.vertices)
      expect(mesh.faces).toHaveLength(lathe.faces)
    }
  })
})

describe('axial parts', () => {
  it('builds outward-wound solids with exact height and no zero-area faces', () => {
    const cases: Array<[PartRecord, number]> = []
    const cap = createCapsulePart({ id: 'cap', position: { x: 0, y: 0, z: 0 }, ...capsuleInput, smoothShading: true })
    const dome = createDomePart({ id: 'dome', position: { x: 0, y: 0, z: 0 }, ...domeInput, smoothShading: true })
    const ogi = createOgivePart({ id: 'ogi', position: { x: 0, y: 0, z: 0 }, ...ogiveInput, smoothShading: true })
    const fru = createFrustumPart({ id: 'fru', position: { x: 0, y: 0, z: 0 }, ...frustumInput, smoothShading: true })
    for (const built of [cap, dome, ogi, fru]) {
      expect(built.ok).toBe(true)
      if (!built.ok) throw new Error('build failed')
      cases.push([built.part, 8])
    }
    expect(cases[0][0]).toBeDefined()
    const heights = [8, 2, 5, 3]
    const builtParts = [cap, dome, ogi, fru]
    builtParts.forEach((built, index) => {
      if (!built.ok) throw new Error('build failed')
      const part = built.part
      const ys = verticesOf(part).map((p) => p.y)
      expect(Math.max(...ys) - Math.min(...ys)).toBe(heights[index])
      expect(signedVolume(part)).toBeGreaterThan(0)
      for (const { points } of facesOf(part)) {
        const n = newell(points)
        expect(Math.hypot(...n)).toBeGreaterThan(0)
      }
    })
  })

  it('capsule has exactly one vertex at each extreme; dome/ogive one at top only', () => {
    const cap = createCapsulePart({ id: 'cap2', position: { x: 0, y: 0, z: 0 }, ...capsuleInput })
    const dome = createDomePart({ id: 'dome2', position: { x: 0, y: 0, z: 0 }, ...domeInput })
    const ogi = createOgivePart({ id: 'ogi2', position: { x: 0, y: 0, z: 0 }, ...ogiveInput })
    if (!cap.ok || !dome.ok || !ogi.ok) throw new Error('build failed')
    const extremes = (part: PartRecord) => {
      const ys = verticesOf(part).map((p) => p.y)
      const min = Math.min(...ys)
      const max = Math.max(...ys)
      return {
        atMin: verticesOf(part).filter((p) => p.y === min).length,
        atMax: verticesOf(part).filter((p) => p.y === max).length,
      }
    }
    expect(extremes(cap.part)).toEqual({ atMin: 1, atMax: 1 })
    expect(extremes(dome.part).atMax).toBe(1)
    expect(extremes(dome.part).atMin).toBeGreaterThan(1)
    expect(extremes(ogi.part).atMax).toBe(1)
    expect(extremes(ogi.part).atMin).toBeGreaterThan(1)
  })

  it('distinct flat cap normals: frustum caps face -Y/+Y and stay flat when smooth', () => {
    const fru = createFrustumPart({ id: 'fru2', position: { x: 0, y: 0, z: 0 }, ...frustumInput, smoothShading: true })
    const dome = createDomePart({ id: 'dome3', position: { x: 0, y: 0, z: 0 }, ...domeInput, smoothShading: true })
    if (!fru.ok || !dome.ok) throw new Error('build failed')
    const capNormals = (part: PartRecord, y: number) =>
      facesOf(part)
        .filter(({ points }) => points.every((p) => p.y === y || (p.x === 0 && p.z === 0 && p.y === y)))
        .filter(({ points }) => points.every((p) => Math.abs(p.y - y) < 1e-12))
        .map(({ face, points }) => ({ smooth: face.smoothShading === true, normal: newell(points) }))
    const bottom = capNormals(fru.part, -1.5)
    const top = capNormals(fru.part, 1.5)
    expect(bottom.length).toBe(frustumInput.segments)
    expect(top.length).toBe(frustumInput.segments)
    for (const c of bottom) {
      expect(c.normal[1]).toBeLessThan(0)
      expect(c.smooth).toBe(false)
    }
    for (const c of top) {
      expect(c.normal[1]).toBeGreaterThan(0)
      expect(c.smooth).toBe(false)
    }
    const domeBottom = capNormals(dome.part, -1)
    expect(domeBottom.length).toBe(domeInput.segments)
    for (const c of domeBottom) {
      expect(c.normal[1]).toBeLessThan(0)
      expect(c.smooth).toBe(false)
    }
    // Smooth bands carry the flag.
    expect(dome.part.mesh.faces.some((f) => f.smoothShading === true)).toBe(true)
  })
})
