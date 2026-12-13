import { describe, expect, it } from 'vitest'
import {
  BridgeLoopsError,
  countBridgeLoops,
  planBridgeLoops,
  validateBridgeLoops,
  type BridgeFaceLike,
  type BridgeSpec,
  type BridgeVertexLike,
} from './bridgeLoops'

type V = BridgeVertexLike
type F = BridgeFaceLike

function vert(id: string, x: number, y: number, z: number): V {
  return { id, position: { x, y, z } }
}

function solid(id: string, vertexIds: string[], baseColor: [number, number, number, number] = [10, 20, 30, 255]): F {
  return { id, vertexIds, baseColor, textureId: null, slot: null, uvs: null }
}

/**
 * Two open square rims in one part: ring A at y=0 walked by face-a
 * [a0,a1,a2,a3]; ring B at y=3 walked by face-b [b0,b3,b2,b1] (reverse
 * geometric order), so loopA forward / loopB [b0,b1,b2,b3] traverse the
 * boundaries in opposite senses and correspond index-wise.
 */
function squareRims(over: { b1?: [number, number, number]; faceA?: F } = {}): { vertices: V[]; faces: F[] } {
  const b1 = over.b1 ?? [2, 3, 0]
  const vertices = [
    vert('a0', 0, 0, 0), vert('a1', 2, 0, 0), vert('a2', 2, 0, 2), vert('a3', 0, 0, 2),
    vert('b0', 0, 3, 0), vert('b1', b1[0], b1[1], b1[2]), vert('b2', 2, 3, 2), vert('b3', 0, 3, 2),
  ]
  const faces = [
    over.faceA ?? solid('face-a', ['a0', 'a1', 'a2', 'a3']),
    solid('face-b', ['b0', 'b3', 'b2', 'b1']),
  ]
  return { vertices, faces }
}

const DEMO: BridgeSpec = {
  loopA: ['a0', 'a1', 'a2', 'a3'],
  loopB: ['b0', 'b1', 'b2', 'b3'],
}

function codeOf(fn: () => unknown): { code: string; path: string } {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(BridgeLoopsError)
    const found = error as BridgeLoopsError
    return { code: found.code, path: found.path }
  }
  throw new Error('expected BridgeLoopsError')
}

function directedCounts(faces: readonly F[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const face of faces) {
    for (let i = 0; i < face.vertexIds.length; i += 1) {
      const key = `${face.vertexIds[i]}->${face.vertexIds[(i + 1) % face.vertexIds.length]}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }
  return counts
}

function undirectedCounts(faces: readonly F[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const face of faces) {
    for (let i = 0; i < face.vertexIds.length; i += 1) {
      const a = face.vertexIds[i]
      const b = face.vertexIds[(i + 1) % face.vertexIds.length]
      const key = a < b ? `${a}|${b}` : `${b}|${a}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }
  return counts
}

describe('bridgeLoops (M08 pure)', () => {
  it('demo: joins two open square rims with four planar side quads, closed tube', () => {
    const mesh = squareRims()
    const plan = planBridgeLoops(mesh, DEMO)

    expect(plan.vertices).toHaveLength(8)
    mesh.vertices.forEach((vertex, i) => expect(plan.vertices[i]).toBe(vertex))
    expect(plan.faces).toHaveLength(6)
    expect(plan.faces[0]).toBe(mesh.faces[0])
    expect(plan.faces[1]).toBe(mesh.faces[1])
    expect(plan.faces.slice(2).map((f) => f.id)).toEqual([
      'a0-bridge-b0', 'a1-bridge-b1', 'a2-bridge-b2', 'a3-bridge-b3',
    ])
    expect(plan.faces.slice(2).map((f) => f.vertexIds)).toEqual([
      ['a0', 'b0', 'b1', 'a1'],
      ['a1', 'b1', 'b2', 'a2'],
      ['a2', 'b2', 'b3', 'a3'],
      ['a3', 'b3', 'b0', 'a0'],
    ])
    for (const face of plan.faces.slice(2)) {
      expect(face.textureId).toBeNull()
      expect(face.slot).toBeNull()
      expect(face.uvs).toBeNull()
      expect(face.baseColor).toEqual([10, 20, 30, 255]) // inherited from face-a
    }
    // Manifold closed tube: every edge in exactly two faces, no directed edge twice.
    expect([...undirectedCounts(plan.faces).values()].every((c) => c === 2)).toBe(true)
    expect([...directedCounts(plan.faces).values()].every((c) => c === 1)).toBe(true)
    expect(plan.counts).toMatchObject({
      vertices: 8, faces: 6, corners: 24, newFaces: 4, strips: 4, insertedVertices: 0,
    })
    expect(plan.changedFaceIds).toEqual(plan.faces.slice(2).map((f) => f.id))
    expect(plan.insertedVertexIds).toEqual([])
    expect(countBridgeLoops(mesh, DEMO)).toEqual(plan.counts)
    // Inputs untouched.
    expect(mesh.faces).toHaveLength(2)
    expect(mesh.vertices).toHaveLength(8)
    console.log(
      `demo M08: 2 rim faces -> ${plan.faces.length} faces, strips=${plan.changedFaceIds.join(',')}`,
    )
  })

  it('accepts the swapped-sign traversal (both loops reversed) with flipped strip winding', () => {
    const mesh = squareRims()
    const plan = planBridgeLoops(mesh, {
      loopA: ['a0', 'a3', 'a2', 'a1'],
      loopB: ['b0', 'b3', 'b2', 'b1'],
    })
    expect(plan.faces.slice(2).map((f) => f.vertexIds)).toEqual([
      ['a0', 'a3', 'b3', 'b0'],
      ['a3', 'a2', 'b2', 'b3'],
      ['a2', 'a1', 'b1', 'b2'],
      ['a1', 'a0', 'b0', 'b1'],
    ])
    expect([...undirectedCounts(plan.faces).values()].every((c) => c === 2)).toBe(true)
    expect([...directedCounts(plan.faces).values()].every((c) => c === 1)).toBe(true)
  })

  it('splits a warped strip along the S01 first-to-third diagonal (corners 0-2)', () => {
    const mesh = squareRims({ b1: [2, 3, 1] })
    const plan = planBridgeLoops(mesh, DEMO)
    expect(plan.faces).toHaveLength(7)
    expect(plan.faces.slice(2).map((f) => f.vertexIds)).toEqual([
      ['a0', 'b0', 'b1'],
      ['a0', 'b1', 'a1'],
      ['a1', 'b1', 'b2', 'a2'],
      ['a2', 'b2', 'b3', 'a3'],
      ['a3', 'b3', 'b0', 'a0'],
    ])
    expect(plan.counts).toMatchObject({ faces: 7, corners: 26, newFaces: 5, strips: 4 })
    expect([...directedCounts(plan.faces).values()].every((c) => c === 1)).toBe(true)
    expect([...undirectedCounts(plan.faces).values()].every((c) => c === 2)).toBe(true)
  })

  it('preserves adjacent mapped paint by reference; bridge faces are solid with override colour', () => {
    const faceA: F = {
      id: 'face-a',
      vertexIds: ['a0', 'a1', 'a2', 'a3'],
      baseColor: [99, 88, 77, 255],
      textureId: 'tex',
      slot: 2,
      uvs: [{ u: 0, v: 0 }, { u: 1, v: 0 }, { u: 1, v: 1 }, { u: 0, v: 1 }],
    }
    const mesh = squareRims({ faceA })
    const plan = planBridgeLoops(mesh, { ...DEMO, baseColor: [1, 2, 3, 255] })
    expect(plan.faces[0]).toBe(faceA)
    expect(plan.faces[0].textureId).toBe('tex')
    expect(plan.faces[0].uvs).toEqual(faceA.uvs)
    for (const face of plan.faces.slice(2)) {
      expect(face.textureId).toBeNull()
      expect(face.slot).toBeNull()
      expect(face.uvs).toBeNull()
      expect(face.baseColor).toEqual([1, 2, 3, 255])
    }
    // Without an override the first loopA edge owner colour is inherited.
    const inherited = planBridgeLoops(mesh, DEMO)
    expect(inherited.faces[2].baseColor).toEqual([99, 88, 77, 255])
  })

  it('rejects wrong direction: both loops supplied in their face-walk direction', () => {
    const mesh = squareRims()
    expect(
      codeOf(() => planBridgeLoops(mesh, { loopA: DEMO.loopA, loopB: ['b0', 'b3', 'b2', 'b1'] })),
    ).toEqual({ code: 'wrong-direction', path: 'loopB' })
  })

  it('rejects repeated vertices, shared vertices, mismatched and out-of-range lengths', () => {
    const mesh = squareRims()
    expect(codeOf(() => planBridgeLoops(mesh, { loopA: ['a0', 'a1', 'a2', 'a1'], loopB: DEMO.loopB })))
      .toEqual({ code: 'invalid-bridge-loops', path: 'loopA' })
    expect(codeOf(() => planBridgeLoops(mesh, { loopA: DEMO.loopA, loopB: ['b0', 'b1', 'b2', 'a0'] })))
      .toEqual({ code: 'invalid-bridge-loops', path: 'loopB' })
    expect(codeOf(() => planBridgeLoops(mesh, { loopA: DEMO.loopA, loopB: ['b0', 'b1', 'b2'] })))
      .toEqual({ code: 'invalid-bridge-loops', path: 'loopB' })
    expect(codeOf(() => planBridgeLoops(mesh, { loopA: ['a0', 'a1'], loopB: ['b0', 'b1'] })))
      .toEqual({ code: 'invalid-bridge-loops', path: 'loopA' })
    const long = Array.from({ length: 33 }, (_, i) => `x${i}`)
    expect(codeOf(() => planBridgeLoops(mesh, { loopA: long, loopB: long })))
      .toEqual({ code: 'invalid-bridge-loops', path: 'loopA' })
    expect(codeOf(() => planBridgeLoops(mesh, { loopA: ['a0', 'a1', 'nope'], loopB: ['b0', 'b1', 'b2'] })))
      .toEqual({ code: 'invalid-bridge-loops', path: 'loopA' })
    // Shape helper agrees, and a valid spec passes it.
    expect(validateBridgeLoops(DEMO)).toBeNull()
    expect(validateBridgeLoops({ loopA: DEMO.loopA, loopB: ['b0'] })?.path).toBe('loopB')
  })

  it('rejects closed loops (edges already incident to two faces) on re-bridge', () => {
    const mesh = squareRims()
    const bridged = planBridgeLoops(mesh, DEMO)
    expect(codeOf(() => planBridgeLoops(bridged, DEMO)))
      .toEqual({ code: 'not-open-boundary', path: 'loopA' })
  })

  it('rejects an occupied stitch edge (a0-b0 already joined)', () => {
    const mesh = squareRims()
    mesh.vertices.push(vert('x0', 5, 3, 0))
    mesh.faces.push(solid('stitch-x', ['a0', 'b0', 'x0']))
    expect(codeOf(() => planBridgeLoops(mesh, DEMO)))
      .toEqual({ code: 'occupied-edge', path: 'loopB' })
  })

  it('rejects nonmanifold input (edge on three faces)', () => {
    const mesh = squareRims()
    mesh.vertices.push(vert('x0', 1, -1, 0), vert('x1', 1, -2, 0))
    mesh.faces.push(solid('extra-0', ['a1', 'a0', 'x0']), solid('extra-1', ['a0', 'a1', 'x1']))
    expect(codeOf(() => planBridgeLoops(mesh, DEMO)).code).toBe('nonmanifold-input')
  })

  it('rejects a collapsed bridge (coincident corresponding corners)', () => {
    const mesh = squareRims()
    mesh.vertices = mesh.vertices.map((v) => (v.id === 'b0' ? vert('b0', 0, 0, 0) : v))
    expect(codeOf(() => planBridgeLoops(mesh, DEMO)))
      .toEqual({ code: 'collapsed-bridge', path: 'loopB' })
  })

  it('rejects a loop that is not a boundary cycle (skips a corner)', () => {
    const mesh = squareRims()
    // a0->a1->a2->a0 is not a cycle of boundary edges (a2->a0 is a diagonal).
    expect(codeOf(() => planBridgeLoops(mesh, { loopA: ['a0', 'a1', 'a2'], loopB: ['b0', 'b1', 'b2'] })))
      .toEqual({ code: 'not-open-boundary', path: 'loopA' })
  })

  it('preflights the corner/face budget before building (4093 filler triangles)', () => {
    const mesh = squareRims()
    for (let i = 0; i < 4093; i += 1) {
      mesh.vertices.push(
        vert(`t${i}-0`, 10 + i * 3, 0, 0),
        vert(`t${i}-1`, 11 + i * 3, 0, 0),
        vert(`t${i}-2`, 10 + i * 3, 1, 0),
      )
      mesh.faces.push(solid(`tri-${i}`, [`t${i}-0`, `t${i}-1`, `t${i}-2`]))
    }
    // 4093 + 2 rim faces + 4 bridge quads = 4099 faces > 4096 cap.
    expect(codeOf(() => countBridgeLoops(mesh, DEMO)))
      .toEqual({ code: 'expansion-budget-exceeded', path: 'loopA' })
    expect(codeOf(() => planBridgeLoops(mesh, DEMO)).code).toBe('expansion-budget-exceeded')
  })
})
