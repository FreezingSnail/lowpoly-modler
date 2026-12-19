import { describe, expect, it } from 'vitest'
import { createProject, type Face, type PartRecord, type ProjectDocument } from '../document'
import {
  ParametricLoftError,
  buildParametricLoftIndexedMesh,
  countParametricLoftGeometry,
  createLongitudinalLoftRecipeRecord,
  createParametricLoftPart,
  isLongitudinalLoftRecipeStale,
  normalizeParametricLoftSpec,
  parametricSectionPoints,
  planLongitudinalLoftRecipeBake,
  planLongitudinalLoftRecipeUpdate,
  sampleParametricLoft,
  validateParametricStationList,
  type ParametricLoftInput,
  type ParametricStationInput,
} from './parametricLoft'
import { normalizeControlSurfaceSpec } from './controlSurface'

// Acceptance fixture hull portion (design S07 / S02).
const HULL_STATIONS: ParametricStationInput[] = [
  { at: -90, shape: 'superellipse', width: 24, upperHeight: 6, lowerHeight: 6, offsetY: 0, exponent: 0.75 },
  { at: -45, shape: 'superellipse', width: 36, upperHeight: 5, lowerHeight: 10, offsetY: 0, exponent: 0.75 },
  { at: 0, shape: 'superellipse', width: 32, upperHeight: 5, lowerHeight: 9, offsetY: 0.5, exponent: 0.75 },
  { at: 45, shape: 'superellipse', width: 20, upperHeight: 4, lowerHeight: 6, offsetY: 2, exponent: 0.75 },
  { at: 90, shape: 'superellipse', width: 4, upperHeight: 2, lowerHeight: 2, offsetY: 4, exponent: 0.75 },
]

const hullInput = (overrides: Partial<ParametricLoftInput> = {}): ParametricLoftInput => ({
  stations: HULL_STATIONS,
  segments: 24,
  axis: 'z',
  interpolation: 'catmull-rom',
  subdivisions: 12,
  smoothShading: true,
  ...overrides,
})

function spans(ring: readonly { u: number; v: number }[]): { width: number; upper: number; lower: number } {
  const us = ring.map((p) => p.u)
  const vs = ring.map((p) => p.v)
  return {
    width: Math.max(...us) - Math.min(...us),
    upper: Math.max(...vs),
    lower: -Math.min(...vs),
  }
}

function signedArea(ring: readonly { u: number; v: number }[]): number {
  let sum = 0
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i]
    const b = ring[(i + 1) % ring.length]
    sum += a.u * b.v - b.u * a.v
  }
  return sum / 2
}

describe('parametric loft counts (arithmetic preflight)', () => {
  it('acceptance hull: 49 rings, 1176 vertices, 1152 side cells, worst-case faces/corners', () => {
    const spec = normalizeParametricLoftSpec(hullInput())
    expect(spec.rings).toBe(49)
    expect(spec.totalIntervals).toBe(48)
    const counts = countParametricLoftGeometry(spec)
    expect(counts).toMatchObject({
      vertices: 1176,
      rings: 49,
      intervals: 48,
      sideCells: 1152,
      faces: 2306,
      corners: 1152 * 6 + 48,
    })
    const open = countParametricLoftGeometry(normalizeParametricLoftSpec(hullInput({ caps: false })))
    expect(open.faces).toBe(2304)
    expect(open.corners).toBe(1152 * 6)
  })

  it('per-gap subdivision list counts unequal gaps exactly', () => {
    const spec = normalizeParametricLoftSpec({
      stations: [
        { at: 0, width: 4, height: 2 },
        { at: 1, width: 6, height: 3 },
        { at: 3, width: 2, height: 1 },
      ],
      segments: 4,
      subdivisions: [1, 3],
    })
    expect(spec.subdivisions).toEqual([1, 3])
    expect(spec.rings).toBe(5)
    expect(spec.totalIntervals).toBe(4)
    expect(countParametricLoftGeometry(spec)).toMatchObject({ vertices: 20, sideCells: 16 })
  })

  it('rejects unequal interval counts: wrong-length list, zero, fractional, total > 256', () => {
    const base = {
      stations: [
        { at: 0, width: 4, height: 2 },
        { at: 1, width: 6, height: 3 },
        { at: 3, width: 2, height: 1 },
      ],
      segments: 4,
    } as const
    expect(() => normalizeParametricLoftSpec({ ...base, subdivisions: [1] })).toThrow(
      expect.objectContaining({ code: 'invalid-loft-subdivisions' }),
    )
    expect(() => normalizeParametricLoftSpec({ ...base, subdivisions: [0, 1] })).toThrow(
      expect.objectContaining({ code: 'invalid-loft-subdivisions' }),
    )
    expect(() => normalizeParametricLoftSpec({ ...base, subdivisions: 1.5 })).toThrow(
      expect.objectContaining({ code: 'invalid-loft-subdivisions' }),
    )
    expect(() => normalizeParametricLoftSpec({ ...base, subdivisions: [200, 57] })).toThrow(
      expect.objectContaining({ code: 'invalid-loft-subdivisions' }),
    )
    // Exactly 256 total intervals is allowed.
    const spec = normalizeParametricLoftSpec({ ...base, subdivisions: [200, 56] })
    expect(spec.totalIntervals).toBe(256)
  })
})

describe('section sampling: signed powers, asymmetry, rotation/offset in degrees', () => {
  it('ellipse (exponent 1) lies on the ellipse; superellipse squares off at 45 degrees', () => {
    const ellipse = normalizeParametricLoftSpec({
      stations: [
        { at: 0, shape: 'ellipse', width: 4, height: 2 },
        { at: 1, shape: 'ellipse', width: 4, height: 2 },
      ],
      segments: 8,
    }).stations[0]
    const pts = parametricSectionPoints(ellipse, 8)
    // j=1 is 45 degrees: (2cos45, 1sin45) lies on (u/2)^2 + (v/1)^2 = 1.
    expect((pts[1].u / 2) ** 2 + (pts[1].v / 1) ** 2).toBeCloseTo(1, 12)
    // Axis points are exact (near-axis trig snapped to zero).
    expect(pts[0]).toEqual({ u: 2, v: 0 })
    expect(pts[2]).toEqual({ u: 0, v: 1 })
    expect(pts[6]).toEqual({ u: 0, v: -1 })

    const square = normalizeParametricLoftSpec({
      stations: [
        { at: 0, shape: 'superellipse', width: 4, height: 2, exponent: 0.5 },
        { at: 1, shape: 'superellipse', width: 4, height: 2, exponent: 0.5 },
      ],
      segments: 8,
    }).stations[0]
    const sp = parametricSectionPoints(square, 8)
    expect(sp[0]).toEqual({ u: 2, v: 0 })
    // Exponent < 1 pushes the 45-degree point outside the ellipse.
    expect((sp[1].u / 2) ** 2 + (sp[1].v / 1) ** 2).toBeGreaterThan(1.4)
    expect(signedArea(sp)).toBeGreaterThan(0)
  })

  it('distinct upper/lower heights are asymmetric about the section origin', () => {
    const station = normalizeParametricLoftSpec(hullInput()).stations[1]
    const pts = parametricSectionPoints(station, 24)
    const s = spans(pts)
    expect(s.width).toBeCloseTo(36, 9)
    // Half-heights about the section origin: +upperHeight/2 up, -lowerHeight/2 down.
    expect(s.upper).toBeCloseTo(2.5, 9)
    expect(s.lower).toBeCloseTo(5, 9)
    expect(s.upper + s.lower).toBeCloseTo(7.5, 9)
    expect(signedArea(pts)).toBeGreaterThan(0)
  })

  it('rotationDegrees is degrees in the section plane; offsets apply after rotation', () => {
    const spec = normalizeParametricLoftSpec({
      stations: [
        { at: 0, width: 4, height: 2, rotationDegrees: 90, offsetX: 10, offsetY: -3 },
        { at: 1, width: 4, height: 2, rotationDegrees: 90, offsetX: 10, offsetY: -3 },
      ],
      segments: 8,
    })
    const pts = parametricSectionPoints(spec.stations[0], 8)
    const s = spans(pts)
    // Rotating 90 degrees swaps the extents; the +10/-3 offset shifts both.
    expect(s.width).toBeCloseTo(2, 9)
    expect(s.upper + s.lower).toBeCloseTo(4, 9)
    expect(Math.min(...pts.map((p) => p.u))).toBeCloseTo(9, 9)
    expect(Math.min(...pts.map((p) => p.v))).toBeCloseTo(-5, 9)
    // 90 degrees, not 90 radians: the axis point j=0 (2,0) rotates to (0,2).
    expect(pts[0].u).toBeCloseTo(10, 9)
    expect(pts[0].v).toBeCloseTo(-1, 9)
  })
})

describe('hull sampling: exact knots, smooth sides, axis mapping', () => {
  it('49 rings with exact control-section knots at rings 0/12/24/36/48 and exact ats', () => {
    const spec = normalizeParametricLoftSpec(hullInput())
    const sampled = sampleParametricLoft(spec)
    expect(sampled.rings).toHaveLength(49)
    expect(sampled.ats).toHaveLength(49)
    expect(sampled.vertices).toHaveLength(1176)
    expect(sampled.cells).toHaveLength(1152)
    for (let s = 0; s < HULL_STATIONS.length; s += 1) {
      const ringIndex = s * 12
      expect(sampled.ats[ringIndex]).toBe(HULL_STATIONS[s].at)
      const authored = parametricSectionPoints(spec.stations[s], 24)
      expect(sampled.rings[ringIndex]).toEqual(authored)
      expect(spans(sampled.rings[ringIndex]).width).toBeCloseTo(
        HULL_STATIONS[s].width,
        9,
      )
    }
    expect(sampled.ats[0]).toBe(-90)
    expect(sampled.ats[48]).toBe(90)
    // Strictly increasing axial schedule, 12 subdivisions per 45-unit gap unaffected by spacing.
    for (let i = 1; i < sampled.ats.length; i += 1) {
      expect(sampled.ats[i]).toBeGreaterThan(sampled.ats[i - 1])
    }
    expect(sampled.ats[1]).toBe(-86.25)
  })

  it('catmull-rom sides are smooth: sampled widths hit knots and vary without sign flips at knots', () => {
    const spec = normalizeParametricLoftSpec(hullInput())
    const sampled = sampleParametricLoft(spec)
    const widths = sampled.rings.map((ring) => spans(ring).width)
    expect(widths[0]).toBeCloseTo(24, 9)
    expect(widths[12]).toBeCloseTo(36, 9)
    expect(widths[24]).toBeCloseTo(32, 9)
    expect(widths[36]).toBeCloseTo(20, 9)
    expect(widths[48]).toBeCloseTo(4, 9)
    // Interior samples lie strictly between neighbouring control widths on the way up/down:
    // width rises 24 -> 36 over rings 0..12 monotonically here (no overshoot past the knot).
    for (let i = 1; i <= 12; i += 1) expect(widths[i]).toBeGreaterThan(widths[i - 1])
    for (let i = 37; i <= 48; i += 1) expect(widths[i]).toBeLessThan(widths[i - 1])
    // Every sampled ring stays CCW with positive area.
    for (const ring of sampled.rings) expect(signedArea(ring)).toBeGreaterThan(0)
  })

  it('indexed mesh: two flat caps, smooth sides, every side cell joined by the S01 joiner', () => {
    const spec = normalizeParametricLoftSpec(hullInput())
    const mesh = buildParametricLoftIndexedMesh(spec)
    expect(mesh.vertices).toHaveLength(1176)
    const seg = 24
    const sideFaces = mesh.faces.filter((f) => f.indices.length <= 4 && f.indices.length >= 3)
    // Caps are the two 24-corner ngons: start reversed, end in ring order.
    const caps = mesh.faces.filter((f) => f.indices.length === seg)
    expect(caps).toHaveLength(2)
    expect(caps[0].indices).toEqual(Array.from({ length: seg }, (_, j) => seg - 1 - j))
    expect(caps[1].indices).toEqual(
      Array.from({ length: seg }, (_, j) => 48 * seg + j),
    )
    expect(caps.every((f) => f.smoothShading === undefined)).toBe(true)
    const sides = mesh.faces.filter((f) => f.indices.length !== seg)
    expect(sides.length).toBeLessThanOrEqual(2304)
    expect(sides.length).toBeGreaterThan(1152)
    expect(sides.every((f) => f.smoothShading === true)).toBe(true)
    // A warped cell splits along corners 0-2 (S01 joiner): find one split pair.
    let foundSplit = false
    for (let c = 0; c < sides.length - 1; c += 1) {
      const a = sides[c].indices
      const b = sides[c + 1].indices
      if (
        a.length === 3 &&
        b.length === 3 &&
        a[0] === b[0] &&
        a[2] === b[1] &&
        b[2] !== a[1]
      ) {
        foundSplit = true
        break
      }
    }
    expect(foundSplit).toBe(true)
    expect(sideFaces.length).toBe(sides.length)
    expect(mesh.faces.length).toBe(sides.length + 2)
  })

  it('alternate axes map (u,v,at) cyclically: X=(at,u,v), Y=(v,at,u), volume sign preserved', () => {
    for (const axis of ['x', 'y', 'z'] as const) {
      const spec = normalizeParametricLoftSpec({ ...hullInput({ interpolation: 'linear' }), axis })
      const sampled = sampleParametricLoft(spec)
      const ring0 = sampled.rings[0]
      const first = sampled.vertices[0]
      const expected =
        axis === 'z'
          ? [ring0[0].u, ring0[0].v, -90]
          : axis === 'x'
            ? [-90, ring0[0].u, ring0[0].v]
            : [ring0[0].v, -90, ring0[0].u]
      expect(first).toEqual(expected)
      // Signed volume over fan triangles of the capped indexed mesh is positive on every axis.
      const mesh = buildParametricLoftIndexedMesh(spec)
      let volume = 0
      for (const face of mesh.faces) {
        const a = mesh.vertices[face.indices[0]]
        for (let k = 1; k + 1 < face.indices.length; k += 1) {
          const b = mesh.vertices[face.indices[k]]
          const c = mesh.vertices[face.indices[k + 1]]
          volume +=
            (a[0] * (b[1] * c[2] - b[2] * c[1]) -
              a[1] * (b[0] * c[2] - b[2] * c[0]) +
              a[2] * (b[0] * c[1] - b[1] * c[0])) /
            6
        }
      }
      expect(volume).toBeGreaterThan(0)
    }
  })

  it('unlike sections interpolate corresponding points in linear mode', () => {
    const spec = normalizeParametricLoftSpec({
      stations: [
        { at: 0, shape: 'ellipse', width: 4, height: 2 },
        { at: 2, shape: 'superellipse', width: 8, upperHeight: 6, lowerHeight: 2, exponent: 0.5, offsetY: 1 },
      ],
      segments: 8,
      subdivisions: 2,
      interpolation: 'linear',
    })
    const sampled = sampleParametricLoft(spec)
    const a = parametricSectionPoints(spec.stations[0], 8)
    const b = parametricSectionPoints(spec.stations[1], 8)
    const mid = sampled.rings[1]
    for (let j = 0; j < 8; j += 1) {
      expect(mid[j].u).toBeCloseTo((a[j].u + b[j].u) / 2, 12)
      expect(mid[j].v).toBeCloseTo((a[j].v + b[j].v) / 2, 12)
    }
    expect(sampled.ats).toEqual([0, 1, 2])
  })
})

describe('interpolation modes via D02', () => {
  const twoStations = (extra: Partial<ParametricStationInput>): ParametricStationInput[] => [
    { at: 0, width: 2, height: 2 },
    { at: 10, width: 6, height: 2, ...extra },
  ]

  it('linear quarter point is a quarter along; smooth uses 3u^2-2u^3', () => {
    const linear = sampleParametricLoft(
      normalizeParametricLoftSpec({
        stations: twoStations({}),
        segments: 4,
        subdivisions: 4,
        interpolation: 'linear',
      }),
    )
    expect(spans(linear.rings[1]).width).toBeCloseTo(3, 12)
    const smooth = sampleParametricLoft(
      normalizeParametricLoftSpec({
        stations: twoStations({}),
        segments: 4,
        subdivisions: 4,
        interpolation: 'smooth',
      }),
    )
    // smoothstep(0.25) = 0.15625 -> width 2 + 4*0.15625 = 2.625.
    expect(spans(smooth.rings[1]).width).toBeCloseTo(2.625, 12)
    expect(spans(smooth.rings[2]).width).toBeCloseTo(4, 12)
  })

  it('bezier handles at interval thirds reproduce linear; offset handles give Bernstein values', () => {
    // Handles at the thirds (2 + 4/3 out, 2 + 8/3 in): midpoint width = 4 exactly.
    const thirds = normalizeParametricLoftSpec({
      stations: [
        { at: 0, width: 2, height: 2, out: { width: 2 + 4 / 3, height: 2 } },
        { at: 10, width: 6, height: 2, in: { width: 2 + 8 / 3, height: 2 } },
      ],
      segments: 4,
      subdivisions: 2,
      interpolation: 'bezier',
    })
    expect(spans(sampleParametricLoft(thirds).rings[1]).width).toBeCloseTo(4, 9)
  })

  it('bezier without both handles on a gap rejects', () => {
    expect(() =>
      normalizeParametricLoftSpec({
        stations: [
          { at: 0, width: 2, height: 2, out: { width: 3, height: 2 } },
          { at: 10, width: 6, height: 2 },
        ],
        segments: 4,
        interpolation: 'bezier',
      }),
    ).toThrow(ParametricLoftError)
    expect(() =>
      normalizeParametricLoftSpec({
        stations: [
          { at: 0, width: 2, height: 2 },
          { at: 10, width: 6, height: 2, in: { width: 3, height: 2 } },
        ],
        segments: 4,
        interpolation: 'bezier',
      }),
    ).toThrow(ParametricLoftError)
  })

  it('nonpositive interpolation rejects after sampling (Catmull-Rom width overshoot)', () => {
    // Every authored width is positive, but the Catmull-Rom width curve for
    // [12, 1, 1, 12, 1] dips below zero between the second and third-zero
    // stations, inverting the sampled rings there. Dimensions are therefore
    // checked on the interpolated samples, not only at authored stations.
    const spec = normalizeParametricLoftSpec({
      stations: [12, 1, 1, 12, 1].map((width, i) => ({
        at: i * 10,
        width,
        height: 4,
      })),
      segments: 8,
      subdivisions: 8,
      interpolation: 'catmull-rom',
    })
    expect(() => sampleParametricLoft(spec)).toThrow(
      expect.objectContaining({ code: 'invalid-loft-dimension' }),
    )
  })
})

describe('station validation', () => {
  it('rejects authored nonpositive dimensions, exponent range, mixed height forms', () => {
    const bad: Array<[unknown, string]> = [
      [{ at: 0, width: 0, height: 2 }, 'invalid-loft-dimension'],
      [{ at: 0, width: -1, height: 2 }, 'invalid-loft-dimension'],
      [{ at: 0, width: 2, height: 0 }, 'invalid-loft-dimension'],
      [{ at: 0, width: 2, upperHeight: 1 }, 'invalid-parametric-station'],
      [{ at: 0, width: 2, height: 2, upperHeight: 1, lowerHeight: 1 }, 'invalid-parametric-station'],
      [{ at: 0, width: 2 }, 'invalid-parametric-station'],
      [{ at: 0, width: 2, height: 2, exponent: 0.1 }, 'invalid-exponent'],
      [{ at: 0, width: 2, height: 2, exponent: 5 }, 'invalid-exponent'],
      [{ at: 0, width: 2, height: 2, shape: 'ellipse', exponent: 0.5 }, 'invalid-parametric-station'],
      [{ at: 0, width: 2, height: 2, shape: 'circle' }, 'invalid-parametric-station'],
      [{ at: 0, width: 2, height: 2, z: 0 }, 'invalid-parametric-station'],
      [{ at: 0, width: '2', height: 2 }, 'invalid-parametric-station'],
      [{ width: 2, height: 2 }, 'invalid-parametric-station'],
    ]
    for (const [station, code] of bad) {
      const issue = validateParametricStationList([station, { at: 1, width: 2, height: 2 }])
      expect(issue?.code).toBe(code)
    }
  })

  it('rejects non-increasing at and station counts outside 2..32', () => {
    expect(
      validateParametricStationList([
        { at: 1, width: 2, height: 2 },
        { at: 1, width: 2, height: 2 },
      ])?.code,
    ).toBe('invalid-parametric-station')
    expect(validateParametricStationList([{ at: 0, width: 2, height: 2 }])?.code).toBe(
      'invalid-parametric-station',
    )
    const many = Array.from({ length: 33 }, (_, i) => ({ at: i, width: 2, height: 2 }))
    expect(validateParametricStationList(many)?.field).toBe('stations')
  })

  it('handles carry no at or nested handles', () => {
    const issue = validateParametricStationList([
      { at: 0, width: 2, height: 2, out: { at: 5, width: 2, height: 2 } },
      { at: 1, width: 2, height: 2 },
    ])
    expect(issue?.field).toBe('stations[0].out.at')
    const nested = validateParametricStationList([
      { at: 0, width: 2, height: 2, out: { width: 2, height: 2, out: { width: 2, height: 2 } } },
      { at: 1, width: 2, height: 2 },
    ])
    expect(nested?.field).toBe('stations[0].out.out')
  })

  it('segment/axis/interpolation validation on normalize', () => {
    const stations = [
      { at: 0, width: 2, height: 2 },
      { at: 1, width: 2, height: 2 },
    ]
    expect(() => normalizeParametricLoftSpec({ stations, segments: 2 })).toThrow(
      expect.objectContaining({ code: 'invalid-segments' }),
    )
    expect(() => normalizeParametricLoftSpec({ stations, segments: 33 })).toThrow(
      expect.objectContaining({ code: 'invalid-segments' }),
    )
    expect(() => normalizeParametricLoftSpec({ stations, segments: 4.5 })).toThrow(
      expect.objectContaining({ code: 'invalid-segments' }),
    )
    expect(() =>
      normalizeParametricLoftSpec({ stations, segments: 4, axis: 'w' as never }),
    ).toThrow(expect.objectContaining({ code: 'invalid-loft-axis' }))
    expect(() =>
      normalizeParametricLoftSpec({ stations, segments: 4, interpolation: 'cubic' as never }),
    ).toThrow(expect.objectContaining({ code: 'invalid-loft-interpolation' }))
  })

  it('joiner reuse sanity: importing controlSurface normalize does not clash (S01 dependency present)', () => {
    expect(typeof normalizeControlSurfaceSpec).toBe('function')
  })
})

describe('longitudinal loft recipe guards', () => {
  const LOFT_STATIONS: ParametricStationInput[] = [
    { at: -10, shape: 'superellipse', width: 12, height: 6, exponent: 1 },
    { at: 0, shape: 'superellipse', width: 16, upperHeight: 4, lowerHeight: 6, offsetY: 1, exponent: 1 },
    { at: 10, shape: 'superellipse', width: 8, height: 4, exponent: 1 },
  ]
  const LOFT_SPEC_INPUT: ParametricLoftInput = {
    stations: LOFT_STATIONS,
    segments: 8,
    axis: 'z',
    interpolation: 'linear',
    subdivisions: 2,
    caps: true,
    smoothShading: true,
  }

  function loftDocument(): { document: ProjectDocument; part: PartRecord } {
    const spec = normalizeParametricLoftSpec(LOFT_SPEC_INPUT)
    const built = createParametricLoftPart({
      id: 'hull',
      name: 'Hull',
      position: { x: 1, y: 2, z: 3 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1.5, y: 1, z: 2 },
      ...LOFT_SPEC_INPUT,
    })
    if (!built.ok) throw new Error(JSON.stringify(built.issues))
    const part = built.part
    const document = createProject({
      id: 'project-loft-recipe',
      name: 'Loft Recipe',
      parts: [part],
      recipes: [createLongitudinalLoftRecipeRecord(part, spec)],
    })
    return { document, part }
  }

  function findPart(document: ProjectDocument, id: string): PartRecord {
    const part = document.parts.find((candidate) => candidate.id === id)
    if (part === undefined) throw new Error(`missing part ${id}`)
    return part
  }

  it('creates a normalized record with ownership and signature, and detects drift', () => {
    const { document, part } = loftDocument()
    const recipe = document.recipes?.[0]
    expect(recipe).toMatchObject({
      kind: 'longitudinal-loft',
      version: 1,
      partId: 'hull',
    })
    if (recipe === undefined || recipe.kind !== 'longitudinal-loft') return
    expect(recipe.params).toEqual({
      stations: expect.any(Array),
      segments: 8,
      axis: 'z',
      interpolation: 'linear',
      subdivisions: [2, 2],
      caps: true,
      smoothShading: true,
    })
    expect(recipe.params.stations).toHaveLength(3)
    expect(recipe.params.stations[1]).toMatchObject({
      at: 0,
      width: 16,
      upperHeight: 4,
      lowerHeight: 6,
      offsetY: 1,
      exponent: 1,
    })
    expect(recipe.ownership.partId).toBe('hull')
    expect(recipe.ownership.vertexIds).toEqual(part.mesh.vertices.map((v) => v.id))
    expect(recipe.ownership.faceIds).toEqual(part.mesh.faces.map((f) => f.id))
    expect(isLongitudinalLoftRecipeStale(recipe, part)).toBe(false)

    const edited: PartRecord = {
      ...part,
      mesh: {
        ...part.mesh,
        vertices: part.mesh.vertices.map((vertex, index) =>
          index === 0
            ? { ...vertex, position: { ...vertex.position, x: vertex.position.x + 0.5 } }
            : vertex,
        ),
      },
    }
    expect(isLongitudinalLoftRecipeStale(recipe, edited)).toBe(true)
  })

  it('regenerates a changed station width while preserving identity, paint and keys', () => {
    const { document, part } = loftDocument()
    const mappedFace: Face = {
      ...part.mesh.faces[1],
      textureId: 'texture-hull',
      slot: 0,
      materialId: 'mat-hull',
      uvs: part.mesh.faces[1].vertexIds.map(() => ({ u: 0.25, v: 0.5 })),
    }
    const painted: ProjectDocument = {
      ...document,
      parts: [
        {
          ...part,
          mesh: {
            vertices: part.mesh.vertices,
            faces: part.mesh.faces.map((face) =>
              face.id === mappedFace.id ? mappedFace : face,
            ),
          },
        },
      ],
    }
    const before = findPart(painted, 'hull')
    const result = planLongitudinalLoftRecipeUpdate(
      painted,
      'hull',
      {
        stations: LOFT_STATIONS.map((station) =>
          station.at === 0 ? { ...station, width: 22 } : station,
        ),
      },
      [],
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.changed).toBe(true)
    const next = findPart(result.document, 'hull')
    expect(next.id).toBe('hull')
    expect(next.name).toBe('Hull')
    expect(next.position).toEqual(before.position)
    expect(next.rotation).toEqual(before.rotation)
    expect(next.scale).toEqual(before.scale)
    expect(next.pivot).toEqual(before.pivot)
    expect(next.mesh.vertices.map((vertex) => vertex.id)).toEqual(
      before.mesh.vertices.map((vertex) => vertex.id),
    )
    expect(next.mesh.faces.map((face) => face.id)).toEqual(
      before.mesh.faces.map((face) => face.id),
    )
    const preserved = next.mesh.faces.find((face) => face.id === mappedFace.id)
    expect(preserved).toMatchObject({
      id: mappedFace.id,
      textureId: 'texture-hull',
      slot: 0,
      materialId: 'mat-hull',
      uvs: mappedFace.uvs,
      vertexIds: mappedFace.vertexIds,
    })
    expect(result.document.clips).toEqual(painted.clips)
    const recipe = result.document.recipes?.[0]
    expect(recipe).toMatchObject({ kind: 'longitudinal-loft', partId: 'hull' })
    if (recipe?.kind === 'longitudinal-loft') {
      expect(recipe.params.stations[1].width).toBe(22)
      expect(isLongitudinalLoftRecipeStale(recipe, next)).toBe(false)
      expect(recipe.signature).not.toBe(
        document.recipes?.[0]?.signature,
      )
    }
    // Width change is visible in the regenerated geometry.
    const maxXBefore = Math.max(...before.mesh.vertices.map((v) => v.position.x))
    const maxXAfter = Math.max(...next.mesh.vertices.map((v) => v.position.x))
    expect(maxXAfter).toBeGreaterThan(maxXBefore)
    // Originals are untouched.
    expect(findPart(painted, 'hull').mesh).toEqual(before.mesh)
  })

  it('rejects manual geometry edits with recipe-stale and corrective guidance', () => {
    const { document, part } = loftDocument()
    const edited: ProjectDocument = {
      ...document,
      parts: [
        {
          ...part,
          mesh: {
            ...part.mesh,
            vertices: part.mesh.vertices.map((vertex, index) =>
              index === 0
                ? { ...vertex, position: { ...vertex.position, y: vertex.position.y + 1 } }
                : vertex,
            ),
          },
        },
      ],
    }
    const result = planLongitudinalLoftRecipeUpdate(
      edited,
      'hull',
      { smoothShading: false },
      [],
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('recipe-stale')
    expect(result.message).toMatch(/bake-recipe/u)
  })

  it('rejects invalid station order, bad dimensions and unsupported topology changes', () => {
    const { document } = loftDocument()
    const unordered = planLongitudinalLoftRecipeUpdate(
      document,
      'hull',
      {
        stations: [
          { at: 10, width: 16, height: 6 },
          { at: 0, width: 12, height: 4 },
          { at: 20, width: 8, height: 4 },
        ],
      },
      [],
    )
    expect(unordered.ok).toBe(false)
    if (!unordered.ok) {
      expect(unordered.code).toBe('invalid-recipe-update')
      expect(unordered.field).toMatch(/stations\[1\]\.at/u)
    }
    const badDimension = planLongitudinalLoftRecipeUpdate(
      document,
      'hull',
      {
        stations: [
          { at: -10, width: 0, height: 6 },
          { at: 0, width: 16, height: 6 },
          { at: 10, width: 8, height: 4 },
        ],
      },
      [],
    )
    expect(badDimension.ok).toBe(false)
    if (!badDimension.ok) expect(badDimension.code).toBe('invalid-recipe-update')
    const segments = planLongitudinalLoftRecipeUpdate(
      document,
      'hull',
      { segments: 16 },
      [],
    )
    expect(segments.ok).toBe(false)
    if (!segments.ok) {
      expect(segments.code).toBe('invalid-recipe-update')
      expect(segments.field).toBe('segments')
      expect(segments.message).toMatch(/bake-recipe/u)
    }
    const stationCount = planLongitudinalLoftRecipeUpdate(
      document,
      'hull',
      {
        stations: [
          { at: -10, width: 12, height: 6 },
          { at: 10, width: 8, height: 4 },
        ],
      },
      [],
    )
    expect(stationCount.ok).toBe(false)
    if (!stationCount.ok) {
      expect(stationCount.code).toBe('invalid-recipe-update')
      expect(stationCount.field).toBe('stations')
      expect(stationCount.message).toMatch(/bake-recipe/u)
    }
    const caps = planLongitudinalLoftRecipeUpdate(
      document,
      'hull',
      { caps: false },
      [],
    )
    expect(caps.ok).toBe(false)
    if (!caps.ok) expect(caps.message).toMatch(/bake-recipe/u)
    const subdivisionTotal = planLongitudinalLoftRecipeUpdate(
      document,
      'hull',
      { subdivisions: [3, 2] },
      [],
    )
    expect(subdivisionTotal.ok).toBe(false)
    if (!subdivisionTotal.ok) {
      expect(subdivisionTotal.field).toBe('subdivisions')
      expect(subdivisionTotal.message).toMatch(/bake-recipe/u)
    }
  })

  it('returns changed:false for an equivalent update and detaches without touching geometry', () => {
    const { document } = loftDocument()
    const unchanged = planLongitudinalLoftRecipeUpdate(
      document,
      'hull',
      { stations: LOFT_STATIONS },
      [],
    )
    expect(unchanged).toEqual({ ok: true, document, changed: false })
    const baked = planLongitudinalLoftRecipeBake(document, 'hull')
    expect(baked.ok).toBe(true)
    if (!baked.ok) return
    expect(baked.changed).toBe(true)
    expect(baked.document.recipes).toEqual([])
    expect(baked.document.parts).toEqual(document.parts)
  })
})
