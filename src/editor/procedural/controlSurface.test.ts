import { describe, expect, it } from 'vitest'
import {
  MAX_SURFACE_CONTROL_AXIS,
  MAX_SURFACE_SEGMENTS,
  MIN_SURFACE_CONTROL_AXIS,
  MIN_SURFACE_SEGMENTS,
  SURFACE_INTERPOLATION_VALUES,
  ControlSurfaceError,
  buildControlSurfaceIndexedMesh,
  buildSurfaceCellFaces,
  countControlSurfaceGeometry,
  createControlSurfacePart,
  normalizeControlSurfaceSpec,
  type Triple,
} from './controlSurface'

const grid = (rows: number, cols: number, y = (_u: number, _v: number) => 0): Triple[][] =>
  Array.from({ length: rows }, (_, u) =>
    Array.from({ length: cols }, (_, v) => [v, y(u, v), u] as Triple),
  )

const plane3 = grid(3, 3)

describe('controlSurface counts (S01 acceptance: 4x8 intervals)', () => {
  it('open 45, wrapped-V 40, doubly-wrapped 32 vertices', () => {
    const open = normalizeControlSurfaceSpec({ points: plane3, uSegments: 4, vSegments: 8 })
    expect(countControlSurfaceGeometry(open)).toMatchObject({
      vertices: 45,
      cells: 32,
      faces: 64,
      corners: 192,
    })
    const wrapV = normalizeControlSurfaceSpec({
      points: plane3,
      uSegments: 4,
      vSegments: 8,
      wrapV: true,
    })
    expect(countControlSurfaceGeometry(wrapV).vertices).toBe(40)
    const torus = normalizeControlSurfaceSpec({
      points: plane3,
      uSegments: 4,
      vSegments: 8,
      wrapU: true,
      wrapV: true,
    })
    expect(countControlSurfaceGeometry(torus)).toMatchObject({ vertices: 32, cells: 32 })
  })

  it('faces/corners are worst-case splits (2 triangles per cell)', () => {
    const spec = normalizeControlSurfaceSpec({ points: plane3, uSegments: 1, vSegments: 1 })
    expect(countControlSurfaceGeometry(spec)).toMatchObject({ vertices: 4, faces: 2, corners: 6 })
  })

  it('built open sheet matches counted bounds and stays within mesh caps', () => {
    const spec = normalizeControlSurfaceSpec({ points: plane3, uSegments: 4, vSegments: 8 })
    const mesh = buildControlSurfaceIndexedMesh(spec)
    const counts = countControlSurfaceGeometry(spec)
    expect(mesh.vertices).toHaveLength(counts.vertices)
    expect(mesh.faces.length).toBeLessThanOrEqual(counts.faces)
    // Planar controls: every cell is one quad.
    expect(mesh.faces).toHaveLength(32)
    expect(mesh.faces.every((face) => face.indices.length === 4)).toBe(true)
  })
})

describe('controlSurface sampling', () => {
  it('open sheet retains both boundary rows and columns exactly', () => {
    const spec = normalizeControlSurfaceSpec({ points: plane3, uSegments: 2, vSegments: 2 })
    const mesh = buildControlSurfaceIndexedMesh(spec)
    const xs = mesh.vertices.map((p) => p[0])
    const zs = mesh.vertices.map((p) => p[2])
    expect(Math.min(...xs)).toBe(0)
    expect(Math.max(...xs)).toBe(2)
    expect(Math.min(...zs)).toBe(0)
    expect(Math.max(...zs)).toBe(2)
    // 3x3 samples: both u-boundary rows (z=0 and z=2) and both v-boundary columns.
    expect(mesh.vertices.filter((p) => p[2] === 0)).toHaveLength(3)
    expect(mesh.vertices.filter((p) => p[2] === 2)).toHaveLength(3)
    expect(mesh.vertices.filter((p) => p[0] === 0)).toHaveLength(3)
    expect(mesh.vertices.filter((p) => p[0] === 2)).toHaveLength(3)
  })

  it('linear passes through interior controls exactly; catmull-rom endpoints exact', () => {
    const waved = grid(3, 3, (u, v) => (u === 1 && v === 1 ? 2 : 0))
    const linear = buildControlSurfaceIndexedMesh(
      normalizeControlSurfaceSpec({ points: waved, uSegments: 2, vSegments: 2 }),
    )
    expect(linear.vertices[4]).toEqual([1, 2, 1])
    const cr = buildControlSurfaceIndexedMesh(
      normalizeControlSurfaceSpec({
        points: waved,
        uSegments: 4,
        vSegments: 4,
        interpolation: 'catmull-rom',
      }),
    )
    expect(cr.vertices[0]).toEqual([0, 0, 0])
    expect(cr.vertices[cr.vertices.length - 1]).toEqual([2, 0, 2])
    // Center control is hit exactly at the middle sample too.
    expect(cr.vertices[12]).toEqual([1, 2, 1])
    expect(cr.vertices.some((p) => p[1] > 0)).toBe(true)
  })

  it('collinear catmull-rom reproduces the linear samples', () => {
    const straight = grid(2, 3)
    const lin = buildControlSurfaceIndexedMesh(
      normalizeControlSurfaceSpec({ points: straight, uSegments: 3, vSegments: 4 }),
    )
    const cr = buildControlSurfaceIndexedMesh(
      normalizeControlSurfaceSpec({
        points: straight,
        uSegments: 3,
        vSegments: 4,
        interpolation: 'catmull-rom',
      }),
    )
    expect(cr.vertices).toHaveLength(lin.vertices.length)
    for (let i = 0; i < lin.vertices.length; i += 1) {
      for (let k = 0; k < 3; k += 1) expect(cr.vertices[i][k]).toBeCloseTo(lin.vertices[i][k], 9)
    }
  })

  it('nonplanar cells split along the first-to-third diagonal; planar stay quads', () => {
    const warped = grid(2, 2, (u, v) => (u === 1 && v === 1 ? 1 : 0))
    const spec = normalizeControlSurfaceSpec({ points: warped, uSegments: 1, vSegments: 1 })
    const mesh = buildControlSurfaceIndexedMesh(spec)
    expect(mesh.faces).toEqual([{ indices: [0, 1, 3] }, { indices: [0, 3, 2] }])
    const flat = buildControlSurfaceIndexedMesh(
      normalizeControlSurfaceSpec({ points: grid(2, 2), uSegments: 1, vSegments: 1 }),
    )
    expect(flat.faces).toEqual([{ indices: [0, 1, 3, 2] }])
  })

  it('cell joiner (exported for S02): quad when planar, diagonal triangles when warped', () => {
    const corners: [Triple, Triple, Triple, Triple] = [
      [0, 0, 0],
      [1, 0, 0],
      [1, 1, 1],
      [0, 1, 0],
    ]
    expect(buildSurfaceCellFaces([10, 11, 12, 13], corners)).toEqual([
      [10, 11, 12],
      [10, 12, 13],
    ])
    const planar: [Triple, Triple, Triple, Triple] = [
      [0, 0, 0],
      [1, 0, 0],
      [1, 1, 0],
      [0, 1, 0],
    ]
    expect(buildSurfaceCellFaces([10, 11, 12, 13], planar)).toEqual([[10, 11, 12, 13]])
  })
})

describe('wrapped sleeve (S01 first failing example)', () => {
  const sleeveControls: Triple[][] = [
    [
      [1, 0, 0],
      [0, 0, 1],
      [-1, 0, 0],
      [0, 0, -1],
    ],
    [
      [1, 2, 0],
      [0, 2, 1],
      [-1, 2, 0],
      [0, 2, -1],
    ],
  ]

  it('wrapped V joins by index: no duplicated seam ring, seam edge in exactly two faces', () => {
    const spec = normalizeControlSurfaceSpec({
      points: sleeveControls,
      uSegments: 1,
      vSegments: 8,
      wrapV: true,
    })
    const mesh = buildControlSurfaceIndexedMesh(spec)
    expect(mesh.vertices).toHaveLength(16)
    // No two vertices share a position (the seam is welded, not duplicated).
    const keys = mesh.vertices.map((p) => p.join(','))
    expect(new Set(keys).size).toBe(keys.length)
    const edgeFaces = (a: number, b: number) =>
      mesh.faces.filter((face) =>
        face.indices.some(
          (idx, i) =>
            (idx === a && face.indices[(i + 1) % face.indices.length] === b) ||
            (idx === b && face.indices[(i + 1) % face.indices.length] === a),
        ),
      )
    // Seam edge: bottom of column v=0 to top of column v=0 (idx 0 -> 8), the
    // edge the wrap cell (v=7) and the first cell (v=0) share.
    expect(edgeFaces(0, 8)).toHaveLength(2)
    // Every non-boundary edge is shared by exactly two faces; the two open
    // rims (u ends) are boundary edges in one face.
    const counts = new Map<string, number>()
    for (const face of mesh.faces) {
      for (let i = 0; i < face.indices.length; i += 1) {
        const a = face.indices[i]
        const b = face.indices[(i + 1) % face.indices.length]
        const key = a < b ? `${a}-${b}` : `${b}-${a}`
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
    }
    const boundary = [...counts.values()].filter((n) => n === 1)
    expect(boundary).toHaveLength(16) // two rims of 8 edges
    expect([...counts.values()].every((n) => n === 1 || n === 2)).toBe(true)
  })

  it('doubly wrapped torus grid is closed: every edge in exactly two faces', () => {
    const torusControls: Triple[][] = Array.from({ length: 4 }, (_, u) =>
      Array.from({ length: 4 }, (_, v) => {
        const a = (u / 4) * Math.PI * 2
        const b = (v / 4) * Math.PI * 2
        const r = 3 + Math.cos(b)
        return [r * Math.cos(a), Math.sin(b), r * Math.sin(a)] as Triple
      }),
    )
    const spec = normalizeControlSurfaceSpec({
      points: torusControls,
      uSegments: 4,
      vSegments: 8,
      wrapU: true,
      wrapV: true,
    })
    const mesh = buildControlSurfaceIndexedMesh(spec)
    expect(mesh.vertices).toHaveLength(32)
    const counts = new Map<string, number>()
    for (const face of mesh.faces) {
      for (let i = 0; i < face.indices.length; i += 1) {
        const a = face.indices[i]
        const b = face.indices[(i + 1) % face.indices.length]
        const key = a < b ? `${a}-${b}` : `${b}-${a}`
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
    }
    expect([...counts.values()].every((n) => n === 2)).toBe(true)
  })

  it('wrapped catmull-rom stays finite and welds the seam (sample 0 repeats never emitted)', () => {
    const spec = normalizeControlSurfaceSpec({
      points: sleeveControls,
      uSegments: 2,
      vSegments: 8,
      wrapV: true,
      interpolation: 'catmull-rom',
    })
    const mesh = buildControlSurfaceIndexedMesh(spec)
    expect(mesh.vertices).toHaveLength(24)
    for (const p of mesh.vertices) for (const c of p) expect(Number.isFinite(c)).toBe(true)
  })
})

describe('controlSurface rejections', () => {
  it('rejects ragged nets, axis counts outside 2-32, NaNs and bad triples at normalize', () => {
    const bad: Array<[unknown, string]> = [
      [{ points: [[[0, 0, 0], [1, 0, 0]], [[0, 1, 0]]], uSegments: 1, vSegments: 1 }, 'points'],
      [{ points: grid(1, 3), uSegments: 1, vSegments: 1 }, 'points'],
      [{ points: grid(3, MAX_SURFACE_CONTROL_AXIS + 1), uSegments: 1, vSegments: 1 }, 'points'],
      [
        {
          points: [
            [
              [0, 0, 0],
              [Number.NaN, 0, 0],
            ],
            [
              [0, 1, 0],
              [1, 1, 0],
            ],
          ],
          uSegments: 1,
          vSegments: 1,
        },
        'points[0][1][0]',
      ],
      [
        {
          points: [
            [
              [0, 0],
              [1, 0, 0],
            ],
            [
              [0, 1, 0],
              [1, 1, 0],
            ],
          ],
          uSegments: 1,
          vSegments: 1,
        },
        'points[0][0]',
      ],
    ]
    for (const [input, field] of bad) {
      expect(() => normalizeControlSurfaceSpec(input as never), field).toThrow(field)
    }
    void MIN_SURFACE_CONTROL_AXIS
  })

  it('rejects segment counts outside 1-256, wrapped minima, unsupported interpolation', () => {
    expect(() =>
      normalizeControlSurfaceSpec({ points: plane3, uSegments: 0, vSegments: 1 }),
    ).toThrow('uSegments')
    expect(() =>
      normalizeControlSurfaceSpec({
        points: plane3,
        uSegments: 1,
        vSegments: MAX_SURFACE_SEGMENTS + 1,
      }),
    ).toThrow('vSegments')
    expect(() =>
      normalizeControlSurfaceSpec({ points: grid(2, 2), uSegments: 4, vSegments: 4, wrapV: true }),
    ).toThrow('wrapV')
    expect(() =>
      normalizeControlSurfaceSpec({ points: plane3, uSegments: 4, vSegments: 2, wrapV: true }),
    ).toThrow('wrapV')
    expect(() =>
      normalizeControlSurfaceSpec({
        points: plane3,
        uSegments: 1,
        vSegments: 1,
        interpolation: 'smooth' as never,
      }),
    ).toThrow('interpolation')
    expect(SURFACE_INTERPOLATION_VALUES).toEqual(['linear', 'catmull-rom'])
    expect(MIN_SURFACE_SEGMENTS).toBe(1)
  })

  it('rejects collapsed cells (duplicate controls) with a coded error', () => {
    const collapsed: Triple[][] = [
      [
        [0, 0, 0],
        [0, 0, 0],
      ],
      [
        [0, 1, 0],
        [1, 1, 0],
      ],
    ]
    const spec = normalizeControlSurfaceSpec({ points: collapsed, uSegments: 1, vSegments: 1 })
    let caught: unknown
    try {
      buildControlSurfaceIndexedMesh(spec)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ControlSurfaceError)
    expect((caught as ControlSurfaceError).code).toBe('collapsed-surface-cell')
    const part = createControlSurfacePart({
      id: 'collapsed',
      position: { x: 0, y: 0, z: 0 },
      points: collapsed,
      uSegments: 1,
      vSegments: 1,
    })
    expect(part.ok).toBe(false)
    if (!part.ok) expect(part.issues[0].path).toBe('points')
  })

  it('rejects reversed (bow-tie) cells', () => {
    const reversed: Triple[][] = [
      [
        [0, 0, 0],
        [2, 0, 0],
      ],
      [
        [2, 1, 0],
        [0, 1, 0],
      ],
    ]
    const spec = normalizeControlSurfaceSpec({ points: reversed, uSegments: 1, vSegments: 1 })
    let caught: unknown
    try {
      buildControlSurfaceIndexedMesh(spec)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ControlSurfaceError)
    expect((caught as ControlSurfaceError).code).toBe('reversed-surface-cell')
  })

  it('builds a native part through the generated-mesh gate with deterministic ids', () => {
    const built = createControlSurfacePart({
      id: 'sheet',
      position: { x: 1, y: 2, z: 3 },
      points: plane3,
      uSegments: 2,
      vSegments: 2,
      smoothShading: true,
    })
    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect(built.part.id).toBe('sheet')
    expect(built.part.name).toBe('Surface')
    expect(built.part.mesh.vertices[0].id).toBe('sheet-v0')
    expect(built.part.mesh.faces[0].id).toBe('sheet-f0')
    expect(built.part.mesh.faces.every((f) => f.smoothShading === true)).toBe(true)
    expect(built.part.position).toEqual({ x: 1, y: 2, z: 3 })
  })

  it('rejects over-budget grids before sampling (mesh caps on worst-case counts)', () => {
    const spec = normalizeControlSurfaceSpec({
      points: plane3,
      uSegments: 256,
      vSegments: 256,
    })
    expect(() => buildControlSurfaceIndexedMesh(spec)).toThrow(/budget|exceeding/)
  })
})
