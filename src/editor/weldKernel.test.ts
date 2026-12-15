import { beforeAll, describe, expect, it } from 'vitest'
import Module from 'manifold-3d/manifold'
import type { ManifoldToplevel } from 'manifold-3d/manifold'
import { prepareWeldOperands, type WeldOperand } from './weldOperands'
import {
  CAMPER_SADDLE_ID,
  CAMPER_SEAT_BACK_ID,
  createCamperWeldDocument,
} from './weldOperands.fixtures'
import {
  runWeldUnion,
  unionWeldOperands,
  type WeldKernelOperand,
  type WeldUnionRequest,
  type WeldWorkerLike,
} from './weldKernel'

let api: ManifoldToplevel

beforeAll(async () => {
  api = await Module()
})

const EXPECTED_CAMPER_VOLUME_M3 = 0.086544

function prepareCamper() {
  const document = createCamperWeldDocument()
  const prepared = prepareWeldOperands(
    document,
    [CAMPER_SADDLE_ID, CAMPER_SEAT_BACK_ID],
    CAMPER_SADDLE_ID,
  )
  if (!prepared.ok) throw new Error('camper fixture must prepare successfully')
  return prepared
}

/** Deterministic outward-wound box operand spanning min..min+size. */
function boxOperand(
  partId: string,
  min: readonly [number, number, number],
  size: readonly [number, number, number],
): WeldKernelOperand {
  const [x0, y0, z0] = min
  const [x1, y1, z1] = [min[0] + size[0], min[1] + size[1], min[2] + size[2]]
  const positions = new Float64Array([
    x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0,
    x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1,
  ])
  // Outward faces: -z, +z, -y, +y, -x, +x (two triangles each).
  const triangleIndices = new Uint32Array([
    0, 2, 1, 0, 3, 2,
    4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4,
    3, 7, 6, 3, 6, 2,
    0, 4, 7, 0, 7, 3,
    1, 2, 6, 1, 6, 5,
  ])
  return { partId, positions, triangleIndices }
}

function centroidOf(
  positions: ArrayLike<number>,
  triangleIndices: ArrayLike<number>,
  triangle: number,
): [number, number, number] {
  const centroid: [number, number, number] = [0, 0, 0]
  for (let corner = 0; corner < 3; corner += 1) {
    const vertex = triangleIndices[triangle * 3 + corner]
    centroid[0] += positions[vertex * 3] / 3
    centroid[1] += positions[vertex * 3 + 1] / 3
    centroid[2] += positions[vertex * 3 + 2] / 3
  }
  return centroid
}

function edgeIncidenceOk(result: {
  triangleIndices: ArrayLike<number>
}): boolean {
  const counts = new Map<string, number>()
  const triCount = Math.floor(result.triangleIndices.length / 3)
  for (let t = 0; t < triCount; t += 1) {
    for (let corner = 0; corner < 3; corner += 1) {
      const a = result.triangleIndices[t * 3 + corner]
      const b = result.triangleIndices[t * 3 + ((corner + 1) % 3)]
      const key = a < b ? `${a}|${b}` : `${b}|${a}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }
  return [...counts.values()].every((count) => count === 2)
}

describe('weldKernel union (Manifold Mesh64 core)', () => {
  it('unions the camper fixture into one attributable closed exterior', () => {
    const prepared = prepareCamper()
    const result = unionWeldOperands(api, prepared.operands, prepared.tolerance)
    expect(result.ok, result.ok ? '' : result.message).toBe(true)
    if (!result.ok) return

    // Kernel volumes are in destination-local space; the saddle (destination)
    // maps unit space to world with scale 0.72 x 0.14 x 0.52.
    const destinationScaleProduct = 0.72 * 0.14 * 0.52
    const worldVolume = result.signedVolume * destinationScaleProduct
    expect(worldVolume).toBeCloseTo(EXPECTED_CAMPER_VOLUME_M3, 9)
    expect(result.signedVolume).toBeGreaterThan(0)
    expect(result.relativePrecision).toBeLessThanOrEqual(1e-12)
    expect(edgeIncidenceOk(result)).toBe(true)

    // Every fragment attributes to exactly one source triangle.
    const totalSource = prepared.sourceTriangles.length
    expect(totalSource).toBe(24)
    for (const sourceIndex of result.sourceTriangleIndices) {
      expect(sourceIndex).toBeGreaterThanOrEqual(0)
      expect(sourceIndex).toBeLessThan(totalSource)
    }
    const attributedParts = new Set(
      [...result.sourceTriangleIndices].map(
        (index) => prepared.sourceTriangles[index].partId,
      ),
    )
    expect(attributedParts).toEqual(
      new Set([CAMPER_SADDLE_ID, CAMPER_SEAT_BACK_ID]),
    )

    // No surviving fragment centres strictly inside the other solid.
    const saddle: WeldOperand = prepared.operands[0]
    const seat: WeldOperand = prepared.operands[1]
    const strictlyInside = (
      point: readonly [number, number, number],
      operand: WeldOperand,
    ): boolean => {
      const margin = 1e-7
      return (
        point[0] > operand.bounds.min.x + margin &&
        point[0] < operand.bounds.max.x - margin &&
        point[1] > operand.bounds.min.y + margin &&
        point[1] < operand.bounds.max.y - margin &&
        point[2] > operand.bounds.min.z + margin &&
        point[2] < operand.bounds.max.z - margin
      )
    }
    for (let t = 0; t < result.sourceTriangleIndices.length; t += 1) {
      const source = prepared.sourceTriangles[result.sourceTriangleIndices[t]]
      const other = source.partId === saddle.partId ? seat : saddle
      const centroid = centroidOf(
        result.positions,
        result.triangleIndices,
        t,
      )
      expect(strictlyInside(centroid, other)).toBe(false)
    }
  })

  it('keeps source attribution on fragments split by an ordinary cut', () => {
    const prepared = prepareCamper()
    const result = unionWeldOperands(api, prepared.operands, prepared.tolerance)
    expect(result.ok).toBe(true)
    if (!result.ok) return

    // Identify the saddle's top face (+Y in destination space) sources.
    const saddle = prepared.operands[0]
    const topFaceIds = new Set<string>()
    saddle.sourceTriangles.forEach((source, localIndex) => {
      const centroid = centroidOf(
        saddle.positions,
        saddle.triangleIndices,
        localIndex,
      )
      if (Math.abs(centroid[1] - saddle.bounds.max.y) < 1e-9) {
        topFaceIds.add(source.faceId)
      }
    })
    expect(topFaceIds.size).toBeGreaterThan(0)

    const survivingTop = [...result.sourceTriangleIndices].filter((index) =>
      topFaceIds.has(prepared.sourceTriangles[index].faceId),
    )
    // The seat back slices the saddle top: surviving fragments of that one
    // source face still carry its provenance.
    expect(survivingTop.length).toBeGreaterThan(0)
    expect(
      new Set(survivingTop).size,
    ).toBeLessThanOrEqual(topFaceIds.size * 4)
  })

  it('preserves double precision where float32 would collapse the overlap', () => {
    const offset = 10_000_000
    const a = boxOperand('big-a', [offset, 0, 0], [1, 1, 1])
    const b = boxOperand('big-b', [offset + 0.5, 0, 0], [1, 1, 1])
    const result = unionWeldOperands(api, [a, b], 1e-6)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.relativePrecision).toBeLessThanOrEqual(1e-12)
    expect(result.signedVolume).toBeCloseTo(1.5, 6)
  })

  it('removes coincident internal faces and attributes both outer faces', () => {
    const a = boxOperand('left', [0, 0, 0], [1, 1, 1])
    const b = boxOperand('right', [1, 0, 0], [1, 1, 1])
    const result = unionWeldOperands(api, [a, b], 1e-6)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.signedVolume).toBeCloseTo(2, 9)
    expect(edgeIncidenceOk(result)).toBe(true)

    const triCount = result.sourceTriangleIndices.length
    let leftOuter = 0
    let rightOuter = 0
    for (let t = 0; t < triCount; t += 1) {
      const centroid = centroidOf(
        result.positions,
        result.triangleIndices,
        t,
      )
      // The shared plane x=1 must not survive as exterior.
      expect(Math.abs(centroid[0] - 1)).toBeGreaterThan(1e-9)
      const source = result.sourceTriangleIndices[t]
      if (Math.abs(centroid[0]) < 1e-9) {
        expect(source).toBeLessThan(12)
        leftOuter += 1
      }
      if (Math.abs(centroid[0] - 2) < 1e-9) {
        expect(source).toBeGreaterThanOrEqual(12)
        rightOuter += 1
      }
    }
    expect(leftOuter).toBeGreaterThan(0)
    expect(rightOuter).toBeGreaterThan(0)
  })

  it('rejects disjoint solids', () => {
    const a = boxOperand('a', [0, 0, 0], [1, 1, 1])
    const b = boxOperand('b', [3, 0, 0], [1, 1, 1])
    const result = unionWeldOperands(api, [a, b], 1e-6)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('disjoint-operands')
  })

  it('rejects point-only contact', () => {
    const a = boxOperand('a', [0, 0, 0], [1, 1, 1])
    const b = boxOperand('b', [1, 1, 1], [1, 1, 1])
    const result = unionWeldOperands(api, [a, b], 1e-6)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(['contact-only', 'disconnected-result']).toContain(result.kind)
  })

  it('rejects edge-only contact', () => {
    const a = boxOperand('a', [0, 0, 0], [1, 1, 1])
    const b = boxOperand('b', [1, 1, 0], [1, 1, 1])
    const result = unionWeldOperands(api, [a, b], 1e-6)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(['contact-only', 'disconnected-result']).toContain(result.kind)
  })

  it('rejects a single operand without touching the kernel', () => {
    const a = boxOperand('a', [0, 0, 0], [1, 1, 1])
    const result = unionWeldOperands(api, [a], 1e-6)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('invalid-input')
  })

  it('stays usable for a second union after cleaning up the first', () => {
    const prepared = prepareCamper()
    const first = unionWeldOperands(api, prepared.operands, prepared.tolerance)
    expect(first.ok).toBe(true)
    const a = boxOperand('a', [0, 0, 0], [1, 1, 1])
    const b = boxOperand('b', [0.5, 0, 0], [1, 1, 1])
    const second = unionWeldOperands(api, [a, b], 1e-6)
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.signedVolume).toBeCloseTo(1.5, 9)
  })
})

/** Scriptable fake worker: replies with the real core, errors, or stays silent. */
class FakeWorker implements WeldWorkerLike {
  terminated = false
  mode: 'reply' | 'error' | 'silent' = 'reply'
  private listeners = new Map<string, Set<(event: never) => void>>()

  addEventListener(type: 'message' | 'error', listener: (event: never) => void): void {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  }
  removeEventListener(type: 'message' | 'error', listener: (event: never) => void): void {
    this.listeners.get(type)?.delete(listener)
  }
  terminate(): void {
    this.terminated = true
  }
  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      ;(listener as (e: unknown) => void)(event)
    }
  }
  postMessage(message: unknown): void {
    const request = message as WeldUnionRequest
    if (this.mode === 'silent') return
    if (this.mode === 'error') {
      queueMicrotask(() => this.emit('error', { message: 'synthetic worker failure' }))
      return
    }
    queueMicrotask(() => {
      const result = unionWeldOperands(api, request.operands, request.tolerance)
      this.emit('message', { data: { type: 'weld-union-result', result } })
    })
  }
}

describe('runWeldUnion worker client cleanup', () => {
  it('terminates the worker after a successful union', async () => {
    const prepared = prepareCamper()
    const fake = new FakeWorker()
    const handle = runWeldUnion(prepared.operands, {
      workerFactory: () => fake,
      tolerance: prepared.tolerance,
    })
    const result = await handle.promise
    expect(result.ok).toBe(true)
    expect(fake.terminated).toBe(true)
  })

  it('terminates the worker and reports cancellation', async () => {
    const prepared = prepareCamper()
    const fake = new FakeWorker()
    fake.mode = 'silent'
    const handle = runWeldUnion(prepared.operands, {
      workerFactory: () => fake,
      tolerance: prepared.tolerance,
    })
    handle.cancel()
    const result = await handle.promise
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('cancelled')
    expect(fake.terminated).toBe(true)

    // Cancelling twice is a no-op, not an error.
    handle.cancel()
  })

  it('terminates the worker after a worker error', async () => {
    const prepared = prepareCamper()
    const fake = new FakeWorker()
    fake.mode = 'error'
    const result = await runWeldUnion(prepared.operands, {
      workerFactory: () => fake,
      tolerance: prepared.tolerance,
    }).promise
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('worker-error')
    expect(fake.terminated).toBe(true)
  })

  it('reports a worker factory throw (forced WASM/worker init failure) as worker-error without rejecting (su8)', async () => {
    const prepared = prepareCamper()
    const result = await runWeldUnion(prepared.operands, {
      workerFactory: () => {
        throw new Error('Aborted(NetworkError: A network error occurred.)')
      },
      tolerance: prepared.tolerance,
    }).promise
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('worker-error')
    expect(result.message).toContain('Could not start the Weld worker')
    expect(result.message).toContain('NetworkError')
  })

  it('honours an AbortSignal and never spawns a worker for invalid input', async () => {
    const prepared = prepareCamper()
    const fake = new FakeWorker()
    fake.mode = 'silent'
    const controller = new AbortController()
    const handle = runWeldUnion(prepared.operands, {
      workerFactory: () => fake,
      signal: controller.signal,
      tolerance: prepared.tolerance,
    })
    controller.abort()
    const cancelled = await handle.promise
    expect(cancelled.ok).toBe(false)
    if (!cancelled.ok) expect(cancelled.kind).toBe('cancelled')
    expect(fake.terminated).toBe(true)

    let spawned = false
    const invalid = await runWeldUnion([prepared.operands[0]], {
      workerFactory: () => {
        spawned = true
        return new FakeWorker()
      },
    }).promise
    expect(invalid.ok).toBe(false)
    expect(spawned).toBe(false)
  })
})
