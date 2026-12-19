import { beforeAll, describe, expect, it } from 'vitest'
import Module from 'manifold-3d/manifold'
import type { ManifoldToplevel } from 'manifold-3d/manifold'
import { createPart, createProject, type ProjectDocument } from './document'
import { createBoxMesh } from './primitives'
import { prepareWeldOperands } from './weldOperands'
import { unionWeldOperands } from './weldKernel'
import {
  CAMPER_SADDLE_ID,
  CAMPER_SEAT_BACK_ID,
  createCamperWeldDocument,
} from './weldOperands.fixtures'
import {
  collectWeldSourceTrianglePositions,
  reconstructWeldExteriorFromUnion,
} from './weldExterior'
import { mapWeldExteriorSurfaces } from '../paint/weldSurfaceMapping'
import { bakeWeldSurfaces } from '../paint/weldSurfaceBake'
import {
  buildWeldPostUnionRequest,
  filterWeldReservedIds,
  runWeldPostUnion,
  runWeldPostUnionJob,
  weldPostUnionTransferables,
  type WeldPostUnionBakeOptions,
  type WeldPostUnionRequest,
  type WeldPostUnionWorkerLike,
} from './weldPostUnion'

let api: ManifoldToplevel

beforeAll(async () => {
  api = await Module()
})

const BOTH = [CAMPER_SADDLE_ID, CAMPER_SEAT_BACK_ID] as const

function camperRequest(
  bakeOptions?: WeldPostUnionBakeOptions,
): {
  document: ProjectDocument
  union: ReturnType<typeof unionWeldOperands> & { ok: true }
  request: WeldPostUnionRequest
  requestBytes: number
  sourceTextureCount: number
  sourceTextureBytes: number
} {
  const document = createCamperWeldDocument()
  const prepared = prepareWeldOperands(
    document,
    [...BOTH],
    CAMPER_SADDLE_ID,
  )
  if (!prepared.ok) throw new Error('camper fixture must prepare')
  const union = unionWeldOperands(api, prepared.operands, prepared.tolerance)
  if (!union.ok) throw new Error(union.message)
  const built = buildWeldPostUnionRequest({
    union,
    sourceTriangles: prepared.sourceTriangles,
    operands: prepared.operands,
    reservedIds: filterWeldReservedIds(
      document,
      new Set(BOTH),
      CAMPER_SADDLE_ID,
    ),
    destinationPartId: CAMPER_SADDLE_ID,
    tolerance: prepared.tolerance,
    textures: document.textures,
    ...(bakeOptions === undefined ? {} : { bakeOptions }),
  })
  return {
    document,
    union,
    request: built.request,
    requestBytes: built.requestBytes,
    sourceTextureCount: built.sourceTextureCount,
    sourceTextureBytes: built.sourceTextureBytes,
  }
}

describe('Weld post-union request ownership and parity', () => {
  it('owns minimal copied inputs and never transfers or mutates document pixels', () => {
    const { document, union, request, requestBytes, sourceTextureCount, sourceTextureBytes } =
      camperRequest()
    const originalPixels = document.textures[0].pixels
    const originalBytes = originalPixels.slice()
    const unionPositions = Float64Array.from(union.positions)
    const unionTriangles = Uint32Array.from(union.triangleIndices)
    const unionSources = Uint32Array.from(union.sourceTriangleIndices)

    expect(request.union.positions.buffer).not.toBe(union.positions.buffer)
    expect(request.union.triangleIndices.buffer).not.toBe(
      union.triangleIndices.buffer,
    )
    expect(request.union.sourceTriangleIndices.buffer).not.toBe(
      union.sourceTriangleIndices.buffer,
    )
    expect([...request.union.positions]).toEqual([...unionPositions])
    expect([...request.union.triangleIndices]).toEqual([...unionTriangles])
    expect([...request.union.sourceTriangleIndices]).toEqual([...unionSources])

    // Minimal provenance strips the unused source vertex-id fields.
    expect(request.sourceTriangles.length).toBe(24)
    expect('cornerIndices' in request.sourceTriangles[0]).toBe(false)
    expect('sourceVertexIds' in request.sourceTriangles[0]).toBe(false)
    // Source corner positions exist only for used textured source triangles.
    const nonNullPositions = request.sourceTrianglePositions.filter(
      (entry): entry is Float64Array => entry !== null,
    )
    expect(nonNullPositions.length).toBeGreaterThan(0)
    expect(nonNullPositions.length).toBeLessThan(request.sourceTriangles.length)
    expect(sourceTextureCount).toBe(1)
    expect(sourceTextureBytes).toBe(originalBytes.byteLength)

    const texturePayload = request.textures.find(
      (texture) => texture.pixels !== null,
    )!
    expect(texturePayload.pixels).not.toBeNull()
    expect(texturePayload.pixels!.buffer).not.toBe(originalPixels.buffer)
    expect([...texturePayload.pixels!]).toEqual([...originalBytes])
    // Unreferenced/extra document textures carry metadata only.
    expect(
      request.textures
        .filter((texture) => texture.id !== texturePayload.id)
        .every((texture) => texture.pixels === null),
    ).toBe(true)

    const transferables = weldPostUnionTransferables(request)
    expect(transferables).toContain(request.union.positions.buffer)
    expect(transferables).toContain(texturePayload.pixels!.buffer)
    expect(transferables).not.toContain(originalPixels.buffer)
    expect(transferables.reduce((sum, buffer) => sum + buffer.byteLength, 0)).toBe(
      requestBytes,
    )
    // Original document pixels remain attached to their original bytes.
    expect(originalPixels.byteLength).toBe(originalBytes.byteLength)
    expect([...originalPixels]).toEqual([...originalBytes])
  })

  it('produces the same candidate mesh, UVs, texture bytes and counts as the direct pipeline', () => {
    const { document, union, request } = camperRequest()
    const prepared = prepareWeldOperands(
      document,
      [...BOTH],
      CAMPER_SADDLE_ID,
    )
    if (!prepared.ok) throw new Error('camper fixture must prepare')
    const exterior = reconstructWeldExteriorFromUnion(
      union,
      prepared.sourceTriangles,
      {
        idPrefix: CAMPER_SADDLE_ID,
        reservedIds: filterWeldReservedIds(
          document,
          new Set(BOTH),
          CAMPER_SADDLE_ID,
        ),
        destinationPartId: CAMPER_SADDLE_ID,
        sourceTrianglePositions:
          collectWeldSourceTrianglePositions(prepared.operands),
      },
    )
    if (!exterior.ok) throw new Error(exterior.message)
    const mapped = mapWeldExteriorSurfaces(exterior, {
      destinationPartId: CAMPER_SADDLE_ID,
      tolerance: prepared.tolerance,
    })
    if (!mapped.ok) throw new Error(mapped.message)
    const baked = bakeWeldSurfaces(mapped, document.textures, {
      ownerPartId: CAMPER_SADDLE_ID,
    })
    if (!baked.ok) throw new Error(baked.message)

    const job = runWeldPostUnionJob(request)
    expect(job.ok).toBe(true)
    if (!job.ok) return
    expect(job.mesh).toEqual(baked.mesh)
    expect(job.textureAdditions.map((texture) => texture.id)).toEqual(
      baked.textureAdditions.map((texture) => texture.id),
    )
    expect(job.textureAdditions[0].pixels).toEqual(
      baked.textureAdditions[0].pixels,
    )
    expect(job.solidCount).toBe(mapped.solidCount)
    expect(job.textureCount).toBe(mapped.textureCount)
    expect(job.bakedCount).toBe(baked.bakedCount)
    expect(job.mesh.faces).toHaveLength(10)
    expect(job.counters.exteriorFaces).toBe(exterior.faceCount)
    expect(job.counters.exteriorVertices).toBe(exterior.vertexCount)
    expect(job.counters.bakeIslands).toBe(baked.bakedCount)
    expect(job.counters.textureFaces).toBe(mapped.textureCount)
    expect(job.counters.solidFaces).toBe(mapped.solidCount)
    expect(job.counters.gutterTexels).toBeGreaterThan(0)
    for (const value of Object.values(job.counters)) {
      expect(Number.isInteger(value)).toBe(true)
    }
    for (const key of Object.keys(job.metrics.phases) as Array<
      keyof typeof job.metrics.phases
    >) {
      expect(Number.isFinite(job.metrics.phases[key])).toBe(true)
      expect(job.metrics.phases[key]).toBeGreaterThanOrEqual(0)
    }
    expect(job.metrics.bake).toBeDefined()

    // Repeated execution is deterministic in geometry, bytes and counters.
    const second = runWeldPostUnionJob(request)
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.mesh).toEqual(job.mesh)
    expect([...second.textureAdditions[0].pixels]).toEqual([
      ...job.textureAdditions[0].pixels,
    ])
    expect(second.counters).toEqual(job.counters)
  })

  it('filters reserved ids to the deterministic exterior id prefixes', () => {
    const destination = 'dest'
    const base = createCamperWeldDocument()
    const surviving = createPart({
      id: 'survivor',
      name: 'Survivor',
      mesh: createBoxMesh({ idPrefix: 'survivor' }),
    })
    surviving.mesh.vertices[0] = {
      ...surviving.mesh.vertices[0],
      id: `${destination}-vertex-0`,
    }
    surviving.mesh.faces[0] = {
      ...surviving.mesh.faces[0],
      id: `${destination}-face-0`,
    }
    const document: ProjectDocument = createProject({
      id: 'reserved-filter',
      name: 'Reserved filter',
      parts: [base.parts[0], surviving],
    })
    expect(
      filterWeldReservedIds(
        document,
        new Set([base.parts[0].id]),
        destination,
      ),
    ).toEqual([`${destination}-vertex-0`, `${destination}-face-0`])
  })
})

describe('Weld post-union staged failures and phase cancellation', () => {
  it('keeps exterior, mapping and bake failures in their stages', () => {
    const base = camperRequest()

    const badExterior = runWeldPostUnionJob({
      ...base.request,
      union: {
        ...base.request.union,
        positions: new Float64Array(base.request.union.positions.length),
        triangleIndices: Uint32Array.from(base.request.union.triangleIndices),
      },
    })
    expect(badExterior).toMatchObject({
      ok: false,
      kind: 'failed',
      stage: 'exterior',
    })

    const noUv = runWeldPostUnionJob({
      ...base.request,
      sourceTriangles: base.request.sourceTriangles.map((source) =>
        source.textureId === null ? source : { ...source, uvs: null },
      ),
    })
    expect(noUv).toMatchObject({
      ok: false,
      kind: 'failed',
      stage: 'surface-mapping',
      message: expect.stringMatching(/no usable UV mapping/u),
    })

    const overflowRequest = camperRequest({ maxPixels: 16 }).request
    const overflow = runWeldPostUnionJob(overflowRequest)
    expect(overflow).toMatchObject({
      ok: false,
      kind: 'failed',
      stage: 'bake',
      code: 'overflow',
      message: expect.stringMatching(/Weld bake islands need at least/u),
    })
  })

  it('cancels at exterior, mapping and rasterization checkpoints without partial output', () => {
    const cases = [
      { target: 'exterior', stage: 'exterior', seen: ['exterior'] },
      {
        target: 'surface-mapping',
        stage: 'surface-mapping',
        seen: ['exterior', 'surface-mapping'],
      },
      {
        target: 'rasterization',
        stage: 'bake',
        seen: ['exterior', 'surface-mapping', 'rasterization'],
      },
    ] as const
    for (const entry of cases) {
      const { request } = camperRequest()
      const controller = new AbortController()
      const seen: string[] = []
      const result = runWeldPostUnionJob(request, {
        signal: controller.signal,
        onPhase: (phase) => {
          seen.push(phase)
          if (phase === entry.target) controller.abort()
        },
      })
      expect(result).toMatchObject({
        ok: false,
        kind: 'cancelled',
        stage: entry.stage,
        message: expect.stringMatching(/cancelled/u),
      })
      expect(seen).toEqual([...entry.seen])
      expect(result).not.toHaveProperty('mesh')
      expect(result).not.toHaveProperty('textureAdditions')
    }
  })
})

type MessageListener = (event: { data?: unknown; message?: string }) => void

class FakePostUnionWorker implements WeldPostUnionWorkerLike {
  terminated = 0
  posted: Array<{
    message: WeldPostUnionRequest
    transfer: readonly Transferable[] | undefined
  }> = []
  onPost: (
    message: WeldPostUnionRequest,
    worker: FakePostUnionWorker,
    transfer: readonly Transferable[] | undefined,
  ) => void = () => {}
  private readonly messageListeners = new Set<MessageListener>()
  private readonly errorListeners = new Set<MessageListener>()

  postMessage(message: unknown, transfer?: readonly Transferable[]): void {
    const request = message as WeldPostUnionRequest
    this.posted.push({ message: request, transfer })
    this.onPost(request, this, transfer)
  }

  terminate(): void {
    this.terminated += 1
  }

  addEventListener(
    type: 'message' | 'error',
    listener: MessageListener,
  ): void {
    if (type === 'message') this.messageListeners.add(listener)
    else this.errorListeners.add(listener)
  }

  removeEventListener(
    type: 'message' | 'error',
    listener: MessageListener,
  ): void {
    if (type === 'message') this.messageListeners.delete(listener)
    else this.errorListeners.delete(listener)
  }

  emitMessage(data: unknown): void {
    for (const listener of [...this.messageListeners]) {
      listener({ data })
    }
  }

  emitError(message: string): void {
    for (const listener of [...this.errorListeners]) {
      listener({ message })
    }
  }
}

describe('Weld post-union worker client', () => {
  it('round-trips a job, forwards phase messages and terminates exactly once', async () => {
    const { request } = camperRequest()
    const worker = new FakePostUnionWorker()
    worker.onPost = (message, active, transfer) => {
      expect(transfer).toBeDefined()
      expect(transfer).toContain(message.union.positions.buffer)
      const result = runWeldPostUnionJob(message, {
        onPhase: (phase) => {
          queueMicrotask(() => {
            active.emitMessage({
              type: 'weld-post-union-phase',
              requestId: message.requestId,
              phase,
            })
          })
        },
      })
      queueMicrotask(() => {
        queueMicrotask(() => {
          active.emitMessage({
            type: 'weld-post-union-result',
            requestId: message.requestId,
            result,
          })
        })
      })
    }
    const phases: string[] = []
    const result = await runWeldPostUnion(request, {
      workerFactory: () => worker,
      onPhase: (phase) => phases.push(phase),
    }).promise
    expect(result.ok).toBe(true)
    expect(phases).toEqual(['exterior', 'surface-mapping', 'rasterization'])
    expect(worker.terminated).toBe(1)
    expect(worker.posted).toHaveLength(1)
  })

  it('reports a worker crash, malformed response, dispatch failure and start failure cleanly', async () => {
    const { request } = camperRequest()

    const crashing = new FakePostUnionWorker()
    crashing.onPost = (_message, worker) => {
      queueMicrotask(() => worker.emitError('synthetic runtime crash'))
    }
    const crashed = await runWeldPostUnion(request, {
      workerFactory: () => crashing,
    }).promise
    expect(crashed).toMatchObject({
      ok: false,
      kind: 'worker-error',
      stage: 'surface-worker',
      message: expect.stringContaining('synthetic runtime crash'),
    })
    expect(crashing.terminated).toBe(1)

    const malformed = new FakePostUnionWorker()
    malformed.onPost = (_message, worker) => {
      queueMicrotask(() => {
        worker.emitMessage({
          type: 'weld-post-union-result',
          requestId: request.requestId,
          result: { ok: true, mesh: null },
        })
      })
    }
    const malformedResult = await runWeldPostUnion(request, {
      workerFactory: () => malformed,
    }).promise
    expect(malformedResult).toMatchObject({
      ok: false,
      kind: 'malformed-response',
      stage: 'surface-worker',
    })
    expect(malformed.terminated).toBe(1)

    const dispatching = new FakePostUnionWorker()
    dispatching.onPost = () => {
      throw new Error('synthetic clone failure')
    }
    const dispatchResult = await runWeldPostUnion(request, {
      workerFactory: () => dispatching,
    }).promise
    expect(dispatchResult).toMatchObject({
      ok: false,
      kind: 'dispatch-failed',
      stage: 'surface-worker',
      message: expect.stringContaining('synthetic clone failure'),
    })
    expect(dispatching.terminated).toBe(1)

    const startResult = await runWeldPostUnion(request, {
      workerFactory: () => {
        throw new Error('synthetic spawn failure')
      },
    }).promise
    expect(startResult).toMatchObject({
      ok: false,
      kind: 'worker-error',
      stage: 'surface-worker',
      message: expect.stringContaining('synthetic spawn failure'),
    })
  })

  it('times out a silent worker and terminates it once', async () => {
    const { request } = camperRequest()
    const worker = new FakePostUnionWorker()
    const result = await runWeldPostUnion(request, {
      workerFactory: () => worker,
      timeoutMs: 10,
    }).promise
    expect(result).toMatchObject({
      ok: false,
      kind: 'timeout',
      stage: 'surface-worker',
      message: expect.stringMatching(/timed out/u),
    })
    expect(worker.terminated).toBe(1)
  })

  it('cancels in each phase with the matching stage and ignores late results', async () => {
    const cases = [
      { phase: 'exterior', stage: 'exterior' },
      { phase: 'surface-mapping', stage: 'surface-mapping' },
      { phase: 'rasterization', stage: 'bake' },
    ] as const
    for (const entry of cases) {
      const { request } = camperRequest()
      const worker = new FakePostUnionWorker()
      let resolvePhase!: () => void
      const phaseSeen = new Promise<void>((resolve) => {
        resolvePhase = resolve
      })
      worker.onPost = (message, active) => {
        queueMicrotask(() => {
          active.emitMessage({
            type: 'weld-post-union-phase',
            requestId: message.requestId,
            phase: entry.phase,
          })
        })
      }
      const handle = runWeldPostUnion(request, {
        workerFactory: () => worker,
        onPhase: (phase) => {
          if (phase === entry.phase) resolvePhase()
        },
      })
      await phaseSeen
      handle.cancel()
      handle.cancel()
      const result = await handle.promise
      expect(result).toMatchObject({
        ok: false,
        kind: 'cancelled',
        stage: entry.stage,
      })
      expect(worker.terminated).toBe(1)
      // A late success after cancellation is ignored and cannot re-terminate.
      const late = runWeldPostUnionJob(request)
      worker.emitMessage({
        type: 'weld-post-union-result',
        requestId: request.requestId,
        result: late,
      })
      expect(worker.terminated).toBe(1)
    }
  })

  it('honours an external AbortSignal and does not spawn a worker when already aborted', async () => {
    const { request } = camperRequest()
    const controller = new AbortController()
    const worker = new FakePostUnionWorker()
    worker.onPost = (message, active) => {
      queueMicrotask(() => {
        active.emitMessage({
          type: 'weld-post-union-phase',
          requestId: message.requestId,
          phase: 'surface-mapping',
        })
      })
    }
    let resolvePhase!: () => void
    const phaseSeen = new Promise<void>((resolve) => {
      resolvePhase = resolve
    })
    const handle = runWeldPostUnion(request, {
      workerFactory: () => worker,
      signal: controller.signal,
      onPhase: (phase) => {
        if (phase === 'surface-mapping') resolvePhase()
      },
    })
    await phaseSeen
    controller.abort()
    const result = await handle.promise
    expect(result).toMatchObject({
      ok: false,
      kind: 'cancelled',
      stage: 'surface-mapping',
    })
    expect(worker.terminated).toBe(1)

    let spawned = false
    const already = await runWeldPostUnion(
      { ...request, requestId: request.requestId + 1000 },
      {
        signal: AbortSignal.abort(),
        workerFactory: () => {
          spawned = true
          return new FakePostUnionWorker()
        },
      },
    ).promise
    expect(already).toMatchObject({ ok: false, kind: 'cancelled' })
    expect(spawned).toBe(false)
  })
})
