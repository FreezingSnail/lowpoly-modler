import { describe, expect, it } from 'vitest'
import { MAX_GENERATED_MESH_FACES } from '../generatedMesh'
import type { MeshFaceInput, Triple } from '../generatedMesh'
import {
  OutlineLoftError,
  buildOutlineLoftIndexedMesh,
  countLoftEndsGeometry,
  normalizeLoftCapInput,
  normalizeOutlineLoftSpec,
  resampleClosedOutline,
  resolveOutlineStationPoints,
  validateLoftCapInput,
  validateOutlineStationList,
  type NormalizedOutlineLoftSpec,
  type OutlineLoftInput,
  type RoundedRectangleOutlineStationInput,
} from './loftEnds'

// Asymmetric CCW custom pentagon; point 0 is the authored seam corner.
const CUSTOM = [
  { x: -3, y: -2 },
  { x: 3.5, y: -1.5 },
  { x: 2, y: 1 },
  { x: 0.5, y: 3 },
  { x: -2.5, y: 1.5 },
]

function roundedStation(
  at: number,
  overrides: Partial<RoundedRectangleOutlineStationInput> & Record<string, unknown> = {},
): RoundedRectangleOutlineStationInput {
  return {
    at,
    shape: 'rounded-rectangle',
    width: 8,
    height: 6,
    cornerRadii: [2, 1, 1, 2],
    ...overrides,
  }
}

const DEMO_INPUT: OutlineLoftInput = {
  stations: [
    { at: -10, shape: 'custom', points: CUSTOM },
    roundedStation(0, { width: 7, height: 5, cornerRadii: [1.5, 1.5, 1, 1] }),
    roundedStation(10, { width: 6, height: 4.4, cornerRadii: [2, 0.5, 0.5, 2] }),
  ],
  segments: 16,
  subdivisions: 2,
  capStart: { type: 'point', depth: 3 },
  capEnd: { type: 'round', depth: 4, steps: 3 },
}

function signedVolume(vertices: Triple[], faces: MeshFaceInput[]): number {
  let volume = 0
  for (const face of faces) {
    const pts = face.indices.map((i) => vertices[i])
    for (let i = 1; i + 1 < pts.length; i += 1) {
      const [a, b, c] = [pts[0], pts[i], pts[i + 1]]
      volume +=
        (a[0] * (b[1] * c[2] - b[2] * c[1]) +
          a[1] * (b[2] * c[0] - b[0] * c[2]) +
          a[2] * (b[0] * c[1] - b[1] * c[0])) /
        6
    }
  }
  return volume
}

function faceNormal(vertices: Triple[], face: MeshFaceInput): [number, number, number] {
  const [a, b, c] = face.indices.slice(0, 3).map((i) => vertices[i])
  const u: Triple = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]
  const v: Triple = [c[0] - a[0], c[1] - a[1], c[2] - a[2]]
  return [
    u[1] * v[2] - u[2] * v[1],
    u[2] * v[0] - u[0] * v[2],
    u[0] * v[1] - u[1] * v[0],
  ]
}

function pointSegmentDistance(
  p: { u: number; v: number },
  a: { u: number; v: number },
  b: { u: number; v: number },
): number {
  const vx = b.u - a.u
  const vy = b.v - a.v
  const lengthSq = vx * vx + vy * vy
  const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, ((p.u - a.u) * vx + (p.v - a.v) * vy) / lengthSq))
  return Math.hypot(p.u - (a.u + t * vx), p.v - (a.v + t * vy))
}

describe('custom outline perimeter resampling', () => {
  it('preserves authored point 0 exactly as the seam sample and spaces samples uniformly', () => {
    const square = [
      { x: 0, y: 0 },
      { x: 4, y: 0 },
      { x: 4, y: 4 },
      { x: 0, y: 4 },
    ]
    const points = resampleClosedOutline(square, 8)
    expect(points).toHaveLength(8)
    expect(points[0]).toEqual({ u: 0, v: 0 })
    for (let i = 1; i < 8; i += 1) {
      expect(Math.hypot(points[i].u - points[i - 1].u, points[i].v - points[i - 1].v)).toBeCloseTo(2, 12)
    }
    // Seam ordering: sample 0 is the authored corner, not a rotated start.
    expect(points[2]).toEqual({ u: 4, v: 0 })
  })

  it('resamples different authored counts to the matching segment count, on the boundary', () => {
    const outline = CUSTOM.map((p) => ({ u: p.x, v: p.y }))
    for (const segments of [3, 8, 16, 32]) {
      const points = resampleClosedOutline(CUSTOM, segments)
      expect(points).toHaveLength(segments)
      expect(points[0]).toEqual({ u: CUSTOM[0].x, v: CUSTOM[0].y })
      for (const p of points) {
        let best = Infinity
        for (let i = 0; i < outline.length; i += 1) {
          best = Math.min(best, pointSegmentDistance(p, outline[i], outline[(i + 1) % outline.length]))
        }
        expect(best).toBeCloseTo(0, 9)
      }
    }
  })
})

describe('rounded-rectangle equal samples per corner', () => {
  const specOf = (station: RoundedRectangleOutlineStationInput) =>
    normalizeOutlineLoftSpec({
      stations: [station, roundedStation(1)],
      segments: 16,
    }).stations[0]

  it('emits segments/4 samples per corner block starting at each tangent-in', () => {
    const station = specOf(roundedStation(0, { cornerRadii: [2, 0, 1, 0] }))
    const points = resolveOutlineStationPoints(station, 16)
    expect(points).toHaveLength(16)
    // BL block starts at its tangent-in on the left edge (-4, -3+2).
    expect(points[0]).toEqual({ u: -4, v: -1 })
    // BR is sharp: its corner is block 1's exact first sample, once.
    expect(points[4]).toEqual({ u: 4, v: -3 })
    expect(points.filter((p) => p.u === 4 && p.v === -3)).toHaveLength(1)
    // TR block starts at its tangent-in on the right edge (4, 3-1).
    expect(points[8]).toEqual({ u: 4, v: 2 })
    // TL is sharp.
    expect(points[12]).toEqual({ u: -4, v: 3 })
    expect(points.filter((p) => p.u === -4 && p.v === 3)).toHaveLength(1)
  })

  it('all-sharp radii give the four corners at the block seams', () => {
    const station = specOf(roundedStation(0, { cornerRadii: [0, 0, 0, 0] }))
    const points = resolveOutlineStationPoints(station, 16)
    expect(points[0]).toEqual({ u: -4, v: -3 })
    expect(points[4]).toEqual({ u: 4, v: -3 })
    expect(points[8]).toEqual({ u: 4, v: 3 })
    expect(points[12]).toEqual({ u: -4, v: 3 })
  })

  it('radius-zero edge block of zero length rejects instead of duplicating points', () => {
    // BR radius spans the whole bottom edge and BL is sharp: block BL has length 0.
    expect(() =>
      normalizeOutlineLoftSpec({
        stations: [roundedStation(0, { width: 4, height: 6, cornerRadii: [0, 4, 1, 1] }), roundedStation(1)],
        segments: 16,
      }),
    ).toThrow(OutlineLoftError)
  })
})

describe('outline station validation', () => {
  const issueOf = (stations: unknown, segments?: number) =>
    validateOutlineStationList(stations, segments)

  it('rejects clockwise custom outlines (incompatible winding is never auto-reversed)', () => {
    const clockwise = [...CUSTOM].reverse()
    expect(issueOf([
      { at: 0, shape: 'custom', points: clockwise },
      { at: 1, shape: 'custom', points: CUSTOM },
    ])).toMatchObject({ code: 'clockwise-loft-section', field: 'stations[0].points' })
  })

  it('rejects non-simple, degenerate and short custom outlines', () => {
    // Asymmetric bowtie (nonzero signed area): edges 0 and 2 cross.
    const bowtie = [
      { x: 0, y: 0 },
      { x: 3, y: 3 },
      { x: 3, y: 0 },
      { x: 0, y: 2 },
    ]
    expect(issueOf([
      { at: 0, shape: 'custom', points: bowtie },
      { at: 1, shape: 'custom', points: CUSTOM },
    ])).toMatchObject({ code: 'self-intersecting-loft-section' })
    const duplicate = [CUSTOM[0], CUSTOM[0], ...CUSTOM.slice(1)]
    expect(issueOf([
      { at: 0, shape: 'custom', points: duplicate },
      { at: 1, shape: 'custom', points: CUSTOM },
    ])).toMatchObject({ code: 'degenerate-loft-section' })
    expect(issueOf([
      { at: 0, shape: 'custom', points: CUSTOM.slice(0, 2) },
      { at: 1, shape: 'custom', points: CUSTOM },
    ])).toMatchObject({ code: 'invalid-loft-section' })
    expect(issueOf([
      { at: 0, shape: 'custom', points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }] },
      { at: 1, shape: 'custom', points: CUSTOM },
    ])).toMatchObject({ code: 'degenerate-loft-section' })
  })

  it('rejects cross-shape fields, bad shapes, bad ats and bad counts', () => {
    expect(issueOf([
      { at: 0, shape: 'custom', points: CUSTOM, width: 4 },
      { at: 1, shape: 'custom', points: CUSTOM },
    ])).toMatchObject({ code: 'invalid-outline-station', field: 'stations[0].width' })
    expect(issueOf([
      roundedStation(0, { points: CUSTOM }),
      roundedStation(1),
    ])).toMatchObject({ code: 'invalid-outline-station', field: 'stations[0].points' })
    expect(issueOf([
      { at: 0, shape: 'blob', points: CUSTOM },
      { at: 1, shape: 'custom', points: CUSTOM },
    ])).toMatchObject({ code: 'invalid-outline-station', field: 'stations[0].shape' })
    expect(issueOf([
      { at: 1, shape: 'custom', points: CUSTOM },
      { at: 1, shape: 'custom', points: CUSTOM },
    ])).toMatchObject({ code: 'invalid-outline-station', field: 'stations[1].at' })
    expect(issueOf([{ at: 0, shape: 'custom', points: CUSTOM }])).toMatchObject({
      code: 'invalid-outline-station',
      field: 'stations',
    })
  })

  it('rejects bad rounded dimensions, radii and overlaps; sharp zero radii pass', () => {
    const bad = (overrides: Record<string, unknown>) =>
      issueOf([roundedStation(0, overrides), roundedStation(1)])
    expect(bad({ width: 0 })).toMatchObject({ code: 'invalid-loft-dimension', field: 'stations[0].width' })
    expect(bad({ height: undefined })).toMatchObject({ code: 'invalid-outline-station', field: 'stations[0].height' })
    expect(bad({ cornerRadii: [1, 1, 1] })).toMatchObject({ code: 'invalid-corner-radius', field: 'stations[0].cornerRadii' })
    expect(bad({ cornerRadii: [1, -1, 1, 1] })).toMatchObject({ code: 'invalid-corner-radius', field: 'stations[0].cornerRadii[1]' })
    // Adjacent radii summing beyond the 8-wide bottom edge overlap.
    expect(bad({ cornerRadii: [5, 4, 1, 1] })).toMatchObject({ code: 'invalid-corner-radius', field: 'stations[0].cornerRadii' })
    expect(bad({ cornerRadii: [0, 0, 0, 0] })).toBeNull()
  })

  it('requires segments divisible by 4 only when a rounded station is present', () => {
    const mixed = [
      { at: 0, shape: 'custom', points: CUSTOM },
      roundedStation(1),
    ]
    expect(issueOf(mixed, 14)).toMatchObject({ code: 'invalid-segments', field: 'segments' })
    expect(issueOf(mixed, 16)).toBeNull()
    const allCustom = [
      { at: 0, shape: 'custom', points: CUSTOM },
      { at: 1, shape: 'custom', points: CUSTOM },
    ]
    expect(issueOf(allCustom, 13)).toBeNull()
  })
})

describe('loft cap validation', () => {
  it('accepts flat/open strings and well-formed round/point objects', () => {
    expect(validateLoftCapInput('flat', 'capStart')).toBeNull()
    expect(validateLoftCapInput('open', 'capEnd')).toBeNull()
    expect(validateLoftCapInput({ type: 'round', depth: 2, steps: 8 }, 'capEnd')).toBeNull()
    expect(validateLoftCapInput({ type: 'point', depth: 0.5 }, 'capStart')).toBeNull()
    expect(normalizeLoftCapInput(undefined, 'capStart')).toEqual({ type: 'flat' })
    expect(normalizeLoftCapInput({ type: 'round', depth: 2, steps: 2 }, 'capEnd')).toEqual({
      type: 'round',
      depth: 2,
      steps: 2,
    })
  })

  it('rejects malformed caps with the cap field path', () => {
    expect(validateLoftCapInput('round', 'capStart')).toMatchObject({ code: 'invalid-loft-cap', field: 'capStart' })
    expect(validateLoftCapInput('dome', 'capEnd')).toMatchObject({ code: 'invalid-loft-cap', field: 'capEnd' })
    expect(validateLoftCapInput(5, 'capStart')).toMatchObject({ code: 'invalid-loft-cap', field: 'capStart' })
    expect(validateLoftCapInput({ type: 'point', depth: 0 }, 'capStart')).toMatchObject({ code: 'invalid-loft-cap', field: 'capStart.depth' })
    expect(validateLoftCapInput({ type: 'point', depth: -1 }, 'capEnd')).toMatchObject({ code: 'invalid-loft-cap', field: 'capEnd.depth' })
    expect(validateLoftCapInput({ type: 'point' }, 'capStart')).toMatchObject({ code: 'invalid-loft-cap', field: 'capStart.depth' })
    expect(validateLoftCapInput({ type: 'point', depth: 1, steps: 3 }, 'capStart')).toMatchObject({ code: 'invalid-loft-cap', field: 'capStart.steps' })
    expect(validateLoftCapInput({ type: 'round', depth: 1 }, 'capEnd')).toMatchObject({ code: 'invalid-loft-cap', field: 'capEnd.steps' })
    expect(validateLoftCapInput({ type: 'round', depth: 1, steps: 1 }, 'capEnd')).toMatchObject({ code: 'invalid-loft-cap', field: 'capEnd.steps' })
    expect(validateLoftCapInput({ type: 'round', depth: 1, steps: 9 }, 'capEnd')).toMatchObject({ code: 'invalid-loft-cap', field: 'capEnd.steps' })
    expect(validateLoftCapInput({ type: 'round', depth: 1, steps: 2.5 }, 'capEnd')).toMatchObject({ code: 'invalid-loft-cap', field: 'capEnd.steps' })
    expect(validateLoftCapInput({ type: 'round', depth: 'x', steps: 3 }, 'capEnd')).toMatchObject({ code: 'invalid-loft-cap', field: 'capEnd.depth' })
  })
})

describe('outline loft counts (arithmetic preflight, cap rings recounted)', () => {
  const specWith = (overrides: Partial<OutlineLoftInput>) =>
    normalizeOutlineLoftSpec({ ...DEMO_INPUT, subdivisions: 1, ...overrides })

  it('counts flat/open/point/round caps exactly', () => {
    // 3 authored stations, 1 subdivision/gap: 3 rings x 16 = 48 side vertices,
    // 2 intervals x 16 = 32 side cells.
    expect(countLoftEndsGeometry(specWith({}))).toMatchObject({
      vertices: 48 + 1 + 33,
      faces: 64 + 16 + 80,
      corners: 192 + 48 + 240,
      rings: 3,
    })
    expect(countLoftEndsGeometry(specWith({ capStart: 'flat', capEnd: 'flat' }))).toMatchObject({
      vertices: 48 + 2,
      faces: 64 + 32,
      corners: 192 + 96,
    })
    expect(countLoftEndsGeometry(specWith({ capStart: 'open', capEnd: 'open' }))).toMatchObject({
      vertices: 48,
      faces: 64,
      corners: 192,
    })
    expect(countLoftEndsGeometry(specWith({ capStart: { type: 'point', depth: 1 }, capEnd: { type: 'point', depth: 1 } }))).toMatchObject({
      vertices: 50,
      faces: 64 + 32,
      corners: 192 + 96,
    })
    expect(countLoftEndsGeometry(specWith({ capStart: 'open', capEnd: { type: 'round', depth: 1, steps: 2 } }))).toMatchObject({
      vertices: 48 + 17,
      faces: 64 + 48,
      corners: 192 + (96 + 48),
    })
  })

  it('budget+1: worst-case faces one over the generated-mesh face cap', () => {
    const counts = countLoftEndsGeometry({
      segments: 1,
      totalIntervals: 2048,
      capStart: { type: 'flat' },
      capEnd: { type: 'open' },
    })
    expect(counts.faces).toBe(MAX_GENERATED_MESH_FACES + 1)
  })

  it('builder refuses grids over the generated-mesh caps before sampling', () => {
    const spec = normalizeOutlineLoftSpec({
      stations: [
        { at: 0, shape: 'custom', points: CUSTOM },
        { at: 1, shape: 'custom', points: CUSTOM },
      ],
      segments: 32,
      subdivisions: 256,
      capStart: 'open',
      capEnd: 'open',
    })
    // 257 rings x 32 = 8224 vertices > 8192 cap.
    expect(countLoftEndsGeometry(spec).vertices).toBe(8224)
    expect(() => buildOutlineLoftIndexedMesh(spec)).toThrow(OutlineLoftError)
    expect(() => buildOutlineLoftIndexedMesh(spec)).toThrow(/exceeding/)
  })
})

describe('outline loft build', () => {
  it('demo: asymmetric custom section blends into a rounded body; point start, round end, closed volume', () => {
    const spec: NormalizedOutlineLoftSpec = normalizeOutlineLoftSpec(DEMO_INPUT)
    const counts = countLoftEndsGeometry(spec)
    const { vertices, faces } = buildOutlineLoftIndexedMesh(spec)
    // 5 rings x 16 + start pole + round end (2 rings + pole) = 114 vertices exactly.
    expect(vertices).toHaveLength(114)
    expect(faces.length).toBeLessThanOrEqual(counts.faces)
    const cornerTotal = faces.reduce((sum, f) => sum + f.indices.length, 0)
    expect(cornerTotal).toBeLessThanOrEqual(counts.corners)
    expect(signedVolume(vertices, faces)).toBeGreaterThan(0)
    // Seam: ring 0 sample 0 is the authored custom corner zero, verbatim.
    expect(vertices[0]).toEqual([-3, -2, -10])
    // Single poles, no duplicate pole vertices.
    const startPoles = vertices.filter((v) => v[2] === -13)
    expect(startPoles).toHaveLength(1)
    const endPoles = vertices.filter((v) => v[2] === 14)
    expect(endPoles).toHaveLength(1)
    // Pole fan windings: end pole triangles face +Z, start pole triangles -Z.
    const startPoleIndex = vertices.findIndex((v) => v[2] === -13)
    const endPoleIndex = vertices.findIndex((v) => v[2] === 14)
    const startFan = faces.filter((f) => f.indices.includes(startPoleIndex))
    const endFan = faces.filter((f) => f.indices.includes(endPoleIndex))
    expect(startFan).toHaveLength(16)
    expect(endFan).toHaveLength(16)
    expect(startFan.every((f) => faceNormal(vertices, f)[2] < 0)).toBe(true)
    expect(endFan.every((f) => faceNormal(vertices, f)[2] > 0)).toBe(true)
    // Round end cap intermediate rings sit on the quarter ellipse between ring and pole.
    const capRing = vertices.filter((v) => v[2] > 10 && v[2] < 14)
    expect(capRing).toHaveLength(32)
  })

  it('flat caps are centre-vertex fans (start reversed, end forward); open ends add nothing', () => {
    const base = { ...DEMO_INPUT, capStart: 'flat' as const, capEnd: 'flat' as const }
    const flat = buildOutlineLoftIndexedMesh(normalizeOutlineLoftSpec(base))
    // 5 rings x 16 + one centre vertex per flat end.
    expect(flat.vertices).toHaveLength(5 * 16 + 2)
    expect(flat.vertices.filter((v) => v[2] === -10)).toHaveLength(17)
    expect(flat.vertices.filter((v) => v[2] === 10)).toHaveLength(17)
    const startCentre = 5 * 16
    const endCentre = 5 * 16 + 1
    const startFan = flat.faces.filter((f) => f.indices.includes(startCentre))
    const endFan = flat.faces.filter((f) => f.indices.includes(endCentre))
    expect(startFan).toHaveLength(16)
    expect(endFan).toHaveLength(16)
    expect(startFan.every((f) => faceNormal(flat.vertices, f)[2] < 0)).toBe(true)
    expect(endFan.every((f) => faceNormal(flat.vertices, f)[2] > 0)).toBe(true)
    expect(signedVolume(flat.vertices, flat.faces)).toBeGreaterThan(0)

    const open = buildOutlineLoftIndexedMesh(
      normalizeOutlineLoftSpec({ ...base, capStart: 'open', capEnd: 'open' }),
    )
    expect(open.vertices).toHaveLength(5 * 16)
    expect(open.faces.every((f) => f.indices.length <= 4)).toBe(true)
  })

  it('depths normalize outward along x/y axes too (start pole before at0, end pole after atLast)', () => {
    for (const axis of ['x', 'y'] as const) {
      const spec = normalizeOutlineLoftSpec({ ...DEMO_INPUT, axis })
      const { vertices, faces } = buildOutlineLoftIndexedMesh(spec)
      expect(signedVolume(vertices, faces)).toBeGreaterThan(0)
      const axial = (v: Triple) => (axis === 'x' ? v[0] : v[1])
      expect(vertices.filter((v) => axial(v) === -13)).toHaveLength(1)
      expect(vertices.filter((v) => axial(v) === 14)).toHaveLength(1)
      expect(Math.min(...vertices.map(axial))).toBe(-13)
      expect(Math.max(...vertices.map(axial))).toBe(14)
    }
  })

  it('smooth shading tags sides (and round cap bands), never flat/point caps', () => {
    const spec = normalizeOutlineLoftSpec({ ...DEMO_INPUT, smoothShading: true })
    const { vertices, faces } = buildOutlineLoftIndexedMesh(spec)
    const poleIndices = new Set(
      vertices.flatMap((v, i) => (v[2] === -13 || v[2] === 14 ? [i] : [])),
    )
    const poleFaces = faces.filter((f) => f.indices.some((i) => poleIndices.has(i)))
    expect(poleFaces.length).toBeGreaterThan(0)
    expect(poleFaces.every((f) => f.smoothShading === undefined)).toBe(true)
  })

  it('catmull-rom overshoot below zero sampled dimensions rejects after interpolation', () => {
    // Squares resample segments=4 exactly onto their corners at every size.
    const square = (s: number) => ({
      shape: 'custom' as const,
      points: [
        { x: -s / 2, y: -s / 2 },
        { x: s / 2, y: -s / 2 },
        { x: s / 2, y: s / 2 },
        { x: -s / 2, y: s / 2 },
      ],
    })
    const spec = normalizeOutlineLoftSpec({
      stations: [12, 1, 1, 12, 1].map((s, i) => ({ ...square(s), at: i * 10 })),
      segments: 4,
      interpolation: 'catmull-rom',
      subdivisions: 8,
      capStart: 'open',
      capEnd: 'open',
    })
    expect(() => buildOutlineLoftIndexedMesh(spec)).toThrow(OutlineLoftError)
  })
})
