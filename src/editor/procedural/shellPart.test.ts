import { describe, expect, it } from 'vitest'
import {
  ShellPartError,
  countShell,
  planShell,
  validateShellThickness,
  MAX_SHELLED_CORNERS,
  MAX_SHELLED_FACES,
  MAX_SHELLED_VERTICES,
  type ShellFaceLike,
  type ShellSpec,
  type ShellVertexLike,
} from './shellPart'

type V = ShellVertexLike & { position: { x: number; y: number; z: number } }
type F = ShellFaceLike & {
  baseColor: [number, number, number, number]
  materialId?: string | null
}

function vert(id: string, x: number, y: number, z: number): V {
  return { id, position: { x, y, z } }
}

function solid(id: string, vertexIds: string[], extra: Record<string, unknown> = {}): F {
  return {
    id,
    vertexIds,
    baseColor: [112, 128, 144, 255],
    textureId: null,
    slot: null,
    uvs: null,
    ...extra,
  } as F
}

/** Single CCW quad in z=0 (front normal +Z), 2x1 area. */
function quadPlate(): { vertices: V[]; faces: F[] } {
  return {
    vertices: [vert('a', 0, 0, 0), vert('b', 2, 0, 0), vert('c', 2, 1, 0), vert('d', 0, 1, 0)],
    faces: [solid('front', ['a', 'b', 'c', 'd'], { materialId: 'mat-slate' })],
  }
}

/** Same quad wound CW (front normal -Z). */
function quadPlateReversed(): { vertices: V[]; faces: F[] } {
  const plate = quadPlate()
  return { vertices: plate.vertices, faces: [solid('front', ['a', 'd', 'c', 'b'])] }
}

/** Rectangle triangulated as a fan around a centre vertex. */
function triPanel(): { vertices: V[]; faces: F[] } {
  return {
    vertices: [
      vert('a', 0, 0, 0),
      vert('b', 2, 0, 0),
      vert('c', 2, 1, 0),
      vert('d', 0, 1, 0),
      vert('e', 1, 0.5, 0),
    ],
    faces: [
      solid('t0', ['a', 'b', 'e']),
      solid('t1', ['b', 'c', 'e']),
      solid('t2', ['c', 'd', 'e']),
      solid('t3', ['d', 'a', 'e']),
    ],
  }
}

/** Two quads sharing the interior edge b-e; boundary has collinear corners. */
function twoQuads(): { vertices: V[]; faces: F[] } {
  return {
    vertices: [
      vert('a', 0, 0, 0),
      vert('b', 1, 0, 0),
      vert('c', 2, 0, 0),
      vert('d', 2, 1, 0),
      vert('e', 1, 1, 0),
      vert('f', 0, 1, 0),
    ],
    faces: [solid('left', ['a', 'b', 'e', 'f']), solid('right', ['b', 'c', 'd', 'e'])],
  }
}

function concavePlate(): { vertices: V[]; faces: F[] } {
  const pts: Array<[number, number]> = [
    [0, 0],
    [2, 0],
    [2, 1],
    [1, 1],
    [1, 2],
    [0, 2],
  ]
  return {
    vertices: pts.map(([x, y], i) => vert(`v${i}`, x, y, 0)),
    faces: [solid('front', pts.map((_, i) => `v${i}`))],
  }
}

function holePlate(): { vertices: V[]; faces: F[] } {
  const outer: Array<[number, number]> = [
    [0, 0],
    [3, 0],
    [3, 3],
    [0, 3],
  ]
  const inner: Array<[number, number]> = [
    [1, 1],
    [2, 1],
    [2, 2],
    [1, 2],
  ]
  const vertices = [
    ...outer.map(([x, y], i) => vert(`o${i}`, x, y, 0)),
    ...inner.map(([x, y], i) => vert(`i${i}`, x, y, 0)),
  ]
  const faces = [
    solid('bottom', ['o0', 'o1', 'i1', 'i0']),
    solid('right', ['o1', 'o2', 'i2', 'i1']),
    solid('top', ['o2', 'o3', 'i3', 'i2']),
    solid('left', ['o3', 'o0', 'i0', 'i3']),
  ]
  return { vertices, faces }
}

/** Closed unit cube sheet (no boundary at all). */
function closedBox(): { vertices: V[]; faces: F[] } {
  const vertices: V[] = []
  for (const z of [0, 1]) {
    for (const [x, y] of [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ] as Array<[number, number]>) {
      vertices.push(vert(`v${vertices.length}`, x, y, z))
    }
  }
  // v0..v3 at z=0, v4..v7 at z=1 (same xy order).
  const faces = [
    solid('bottom', ['v0', 'v3', 'v2', 'v1']),
    solid('top', ['v4', 'v5', 'v6', 'v7']),
    solid('front', ['v0', 'v1', 'v5', 'v4']),
    solid('right', ['v1', 'v2', 'v6', 'v5']),
    solid('back', ['v2', 'v3', 'v7', 'v6']),
    solid('left', ['v3', 'v0', 'v4', 'v7']),
  ]
  return { vertices, faces }
}

/** nx*ny quad grid in z=0, CCW. */
function gridPanel(nx: number, ny: number): { vertices: V[]; faces: F[] } {
  const vertices: V[] = []
  for (let r = 0; r <= ny; r += 1) {
    for (let c = 0; c <= nx; c += 1) {
      vertices.push(vert(`v-${r}-${c}`, c, r, 0))
    }
  }
  const at = (r: number, c: number) => `v-${r}-${c}`
  const faces: F[] = []
  for (let r = 0; r < ny; r += 1) {
    for (let c = 0; c < nx; c += 1) {
      faces.push(solid(`f-${r}-${c}`, [at(r, c), at(r, c + 1), at(r + 1, c + 1), at(r + 1, c)]))
    }
  }
  return { vertices, faces }
}

function codeOf(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(ShellPartError)
    return (error as ShellPartError).code
  }
  throw new Error('expected ShellPartError')
}

interface Pos {
  x: number
  y: number
  z: number
}

/** Signed volume by fan triangulation of every face (outward mesh => positive). */
function signedVolume(mesh: { vertices: V[]; faces: F[] }): number {
  const byId = new Map(mesh.vertices.map((v) => [v.id, v.position] as const))
  const cross = (p: Pos, q: Pos): Pos => ({
    x: p.y * q.z - p.z * q.y,
    y: p.z * q.x - p.x * q.z,
    z: p.x * q.y - p.y * q.x,
  })
  const dot = (p: Pos, q: Pos) => p.x * q.x + p.y * q.y + p.z * q.z
  let volume = 0
  for (const face of mesh.faces) {
    const loop = face.vertexIds.map((id) => byId.get(id)!)
    for (let i = 1; i + 1 < loop.length; i += 1) {
      volume += dot(loop[0], cross(loop[i], loop[i + 1])) / 6
    }
  }
  return volume
}

function closedAndConsistent(mesh: { faces: F[] }): boolean {
  const undirected = new Map<string, number>()
  const directed = new Map<string, number>()
  for (const face of mesh.faces) {
    const ids = face.vertexIds
    for (let i = 0; i < ids.length; i += 1) {
      const a = ids[i]
      const b = ids[(i + 1) % ids.length]
      const uk = a < b ? `${a}|${b}` : `${b}|${a}`
      undirected.set(uk, (undirected.get(uk) ?? 0) + 1)
      const dk = `${a}->${b}`
      directed.set(dk, (directed.get(dk) ?? 0) + 1)
    }
  }
  return (
    [...undirected.values()].every((c) => c === 2) &&
    [...directed.values()].every((c) => c === 1)
  )
}

const SPEC: ShellSpec = { thickness: 0.5 }

describe('validateShellThickness', () => {
  it('accepts positive finite values and rejects the rest', () => {
    expect(validateShellThickness(0.25)).toBeNull()
    expect(validateShellThickness(1e-9)).toBeNull()
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const found = validateShellThickness(bad)
      expect(found?.code, String(bad)).toBe('invalid-shell-thickness')
      expect(found?.path).toBe('thickness')
    }
  })
})

describe('shellPart quad plate', () => {
  it('preflights counts: duplicated surface plus perimeter bridges', () => {
    const counts = countShell(quadPlate(), SPEC)
    expect(counts).toMatchObject({
      vertices: 8,
      faces: 6,
      corners: 24,
      insertedVertices: 4,
      newFaces: 5,
      innerFaces: 1,
      rimFaces: 4,
      boundaryEdges: 4,
      sourceFaces: 1,
      sourceVertices: 4,
    })
  })

  it('preserves front ids/objects, reverses inner loops, bridges only the boundary', () => {
    const plate = quadPlate()
    const plan = planShell(plate, SPEC)
    // Originals retained by reference, first.
    for (let i = 0; i < 4; i += 1) expect(plan.vertices[i]).toBe(plate.vertices[i])
    expect(plan.faces[0]).toBe(plate.faces[0])
    // One inner vertex per original, offset inward (-Z for a +Z front).
    expect(plan.insertedVertexIds).toEqual(['a-shell', 'b-shell', 'c-shell', 'd-shell'])
    for (const vertex of plan.vertices.slice(4)) {
      expect(vertex.position.z).toBe(-0.5)
    }
    expect(plan.vertices[4].position).toEqual({ x: 0, y: 0, z: -0.5 })
    // Inner faces: reversed loop on inner ids, source appearance copied.
    const inner = plan.faces.find((f) => f.id === 'front-shell')!
    expect(inner.vertexIds).toEqual(['a-shell', 'd-shell', 'c-shell', 'b-shell'])
    expect(inner.baseColor).toEqual([112, 128, 144, 255])
    expect(inner.materialId).toBe('mat-slate')
    // Rim faces in boundary cycle order, solid appearance copied from the
    // owning source face, outward-wound [from, from', to', to].
    const rim = plan.faces.slice(2)
    expect(rim.map((f) => f.id)).toEqual(['a-shell-b', 'b-shell-c', 'c-shell-d', 'd-shell-a'])
    expect(rim[0].vertexIds).toEqual(['a', 'a-shell', 'b-shell', 'b'])
    expect(rim[0].baseColor).toEqual([112, 128, 144, 255])
    expect(rim[0].textureId).toBeNull()
    expect(plan.boundaryVertexIds).toEqual(['a', 'b', 'c', 'd'])
    expect(plan.normal).toEqual({ x: 0, y: 0, z: 1 })
    expect(plan.changedFaceIds).toEqual([
      'front-shell',
      'a-shell-b',
      'b-shell-c',
      'c-shell-d',
      'd-shell-a',
    ])
    // Input untouched.
    expect(plate.faces[0].vertexIds).toEqual(['a', 'b', 'c', 'd'])
    expect(plate.vertices).toHaveLength(4)
  })

  it('closes incidence with positive signed volume = area x thickness', () => {
    const plan = planShell(quadPlate(), SPEC)
    const mesh = { vertices: plan.vertices as V[], faces: plan.faces as F[] }
    expect(closedAndConsistent(mesh)).toBe(true)
    expect(signedVolume(mesh)).toBeCloseTo(2 * 0.5, 9)
  })

  it('offsets inward for a CW-wound sheet too (volume stays positive)', () => {
    const plan = planShell(quadPlateReversed(), SPEC)
    expect(plan.normal).toEqual({ x: 0, y: 0, z: -1 })
    for (const vertex of plan.vertices.slice(4)) {
      expect(vertex.position.z).toBe(0.5)
    }
    const mesh = { vertices: plan.vertices as V[], faces: plan.faces as F[] }
    expect(closedAndConsistent(mesh)).toBe(true)
    expect(signedVolume(mesh)).toBeCloseTo(1, 9)
  })

  it('shells a sheet lying in the XZ plane along its own normal', () => {
    const sheet = {
      vertices: [vert('a', 0, 0, 0), vert('b', 2, 0, 0), vert('c', 2, 0, 1), vert('d', 0, 0, 1)],
      faces: [solid('front', ['a', 'b', 'c', 'd'])],
    }
    const plan = planShell(sheet, SPEC)
    // Loop winds to a -Y front normal, so inward is +Y.
    expect(plan.normal).toEqual({ x: 0, y: -1, z: 0 })
    for (const vertex of plan.vertices.slice(4)) {
      expect(vertex.position.y).toBe(0.5)
    }
    const mesh = { vertices: plan.vertices as V[], faces: plan.faces as F[] }
    expect(closedAndConsistent(mesh)).toBe(true)
    expect(signedVolume(mesh)).toBeCloseTo(1, 9)
  })
})

describe('shellPart triangulated and multi-face panels', () => {
  it('closes a triangulated panel with positive volume', () => {
    const panel = triPanel()
    const plan = planShell(panel, SPEC)
    expect(plan.counts).toMatchObject({ vertices: 10, faces: 12, rimFaces: 4, innerFaces: 4 })
    const mesh = { vertices: plan.vertices as V[], faces: plan.faces as F[] }
    expect(closedAndConsistent(mesh)).toBe(true)
    expect(signedVolume(mesh)).toBeCloseTo(2 * 0.5, 9)
    // Front triangles retained by reference, in order.
    for (let i = 0; i < 4; i += 1) expect(plan.faces[i]).toBe(panel.faces[i])
    // Shared interior edges stay shared on the inside: centre inner vertex
    // is used by all four inner faces (no per-polygon offsetting gaps).
    const centreShell = plan.faces.filter((f) => f.vertexIds.includes('e-shell'))
    expect(centreShell).toHaveLength(4)
  })

  it('shares inner vertices across a shared edge (the offsetting-gaps failure)', () => {
    const plan = planShell(twoQuads(), SPEC)
    // Collinear boundary corners b/e are kept: 6 rim bridges.
    expect(plan.counts).toMatchObject({ vertices: 12, faces: 10, rimFaces: 6, boundaryEdges: 6 })
    expect(plan.boundaryVertexIds).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
    const mesh = { vertices: plan.vertices as V[], faces: plan.faces as F[] }
    expect(closedAndConsistent(mesh)).toBe(true)
    expect(signedVolume(mesh)).toBeCloseTo(2 * 0.5, 9)
    // b-shell is incident to both inner quads plus the two rim bridges at b.
    const incident = plan.faces.filter((f) => f.vertexIds.includes('b-shell'))
    expect(incident.map((f) => f.id)).toEqual([
      'left-shell',
      'right-shell',
      'a-shell-b',
      'b-shell-c',
    ])
  })

  it('claims collision-safe ids against occupied sets', () => {
    const plan = planShell(quadPlate(), SPEC, {
      vertexIds: ['a-shell'],
      faceIds: ['front-shell', 'a-shell-b'],
    })
    expect(plan.insertedVertexIds).toEqual(['a-shell-2', 'b-shell', 'c-shell', 'd-shell'])
    const faceIds = plan.faces.map((f) => f.id)
    expect(faceIds).toContain('front-shell-2')
    expect(faceIds).toContain('a-shell-b-2')
    expect(new Set(faceIds).size).toBe(faceIds.length)
  })

  it('never mutates the input mesh', () => {
    const panel = triPanel()
    const snapshot = JSON.stringify(panel)
    planShell(panel, SPEC)
    expect(JSON.stringify(panel)).toBe(snapshot)
  })
})

describe('shellPart eligibility rejections', () => {
  it('rejects invalid thickness before classifying', () => {
    expect(codeOf(() => planShell(quadPlate(), { thickness: 0 }))).toBe('invalid-shell-thickness')
    expect(codeOf(() => countShell(quadPlate(), { thickness: -2 }))).toBe('invalid-shell-thickness')
    expect(codeOf(() => planShell(quadPlate(), { thickness: Number.NaN }))).toBe(
      'invalid-shell-thickness',
    )
  })

  it('rejects mapped faces', () => {
    const plate = quadPlate()
    const mappedFace: F = {
      ...plate.faces[0],
      textureId: 'tex',
      slot: 0,
      uvs: [
        { u: 0, v: 0 },
        { u: 1, v: 0 },
        { u: 1, v: 1 },
        { u: 0, v: 1 },
      ],
    }
    expect(codeOf(() => planShell({ vertices: plate.vertices, faces: [mappedFace] }, SPEC))).toBe(
      'unsupported-shell',
    )
  })

  it('rejects nonplanar sheets', () => {
    const plate = quadPlate()
    plate.vertices[3] = vert('d', 0, 1, 0.5)
    expect(codeOf(() => planShell(plate, SPEC))).toBe('unsupported-shell')
  })

  it('rejects concave boundaries', () => {
    expect(codeOf(() => planShell(concavePlate(), SPEC))).toBe('unsupported-shell')
  })

  it('rejects sheets with holes (two boundary cycles)', () => {
    expect(codeOf(() => planShell(holePlate(), SPEC))).toBe('unsupported-shell')
  })

  it('rejects duplicate directed edges and inconsistent winding', () => {
    const duplicate = quadPlate()
    duplicate.faces = [duplicate.faces[0], solid('front-again', ['a', 'b', 'c', 'd'])]
    expect(codeOf(() => planShell(duplicate, SPEC))).toBe('unsupported-shell')

    const flipped = triPanel()
    flipped.faces[1] = solid('t1', ['b', 'e', 'c'])
    expect(codeOf(() => planShell(flipped, SPEC))).toBe('unsupported-shell')
  })

  it('rejects edges with more than two incident faces', () => {
    const plate = twoQuads()
    plate.faces.push(solid('extra', ['b', 'e', 'd', 'c']))
    expect(codeOf(() => planShell(plate, SPEC))).toBe('unsupported-shell')
  })

  it('rejects disconnected sheets', () => {
    const one = quadPlate()
    const other = {
      vertices: [vert('w', 5, 0, 0), vert('x', 6, 0, 0), vert('y', 6, 1, 0), vert('z', 5, 1, 0)],
      faces: [solid('other', ['w', 'x', 'y', 'z'])],
    }
    expect(
      codeOf(() =>
        planShell(
          { vertices: [...one.vertices, ...other.vertices], faces: [...one.faces, ...other.faces] },
          SPEC,
        ),
      ),
    ).toBe('unsupported-shell')
  })

  it('rejects closed solids (no boundary to bridge)', () => {
    expect(codeOf(() => planShell(closedBox(), SPEC))).toBe('unsupported-shell')
  })

  it('rejects degenerate faces, unreferenced and unknown vertices', () => {
    const collinear = {
      vertices: [vert('a', 0, 0, 0), vert('b', 1, 0, 0), vert('c', 2, 0, 0)],
      faces: [solid('front', ['a', 'b', 'c'])],
    }
    expect(codeOf(() => planShell(collinear, SPEC))).toBe('unsupported-shell')

    const stray = quadPlate()
    stray.vertices.push(vert('stray', 9, 9, 0))
    expect(codeOf(() => planShell(stray, SPEC))).toBe('unsupported-shell')

    const unknown = quadPlate()
    unknown.faces = [solid('front', ['a', 'b', 'c', 'nope'])]
    expect(codeOf(() => planShell(unknown, SPEC))).toBe('unsupported-shell')
  })

  it('rejects replacement counts over the generated-mesh caps atomically', () => {
    // 64x32 grid: 2145v/2048f -> shell faces 4352 > 4096 cap.
    const grid = gridPanel(64, 32)
    expect(codeOf(() => countShell(grid, SPEC))).toBe('expansion-budget-exceeded')
    expect(codeOf(() => planShell(grid, SPEC))).toBe('expansion-budget-exceeded')
    expect(MAX_SHELLED_VERTICES).toBe(8192)
    expect(MAX_SHELLED_FACES).toBe(4096)
    expect(MAX_SHELLED_CORNERS).toBe(16384)
  })

  it('rejects non-finite inner positions as collapsed output', () => {
    const X = 1e308
    const sheet = {
      vertices: [
        vert('a', X, 0, 0),
        vert('b', X, 0, 1),
        vert('c', X, 1, 1),
        vert('d', X, 1, 0),
      ],
      faces: [solid('front', ['a', 'b', 'c', 'd'])],
    }
    // Front normal is -X, so inward points +X: X + 1e308 overflows.
    expect(codeOf(() => planShell(sheet, { thickness: 1e308 }))).toBe('collapsed-shell')
  })
})
