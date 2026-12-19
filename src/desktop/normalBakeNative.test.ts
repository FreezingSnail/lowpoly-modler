import { describe, expect, it } from 'vitest'
import {
  bakeNormalsKernel,
  type NormalBakeKernelRequest,
  type NormalBakeWorkerDiagnostics,
} from '../paint/normalBakeKernel'
import {
  NORMAL_BAKE_JOB_VERSION,
  packNormalBakeJobCancel,
  packNormalBakeJobResponse,
  packNormalBakeJobRequest,
  unpackNormalBakeJobResponse,
} from '../paint/normalBakePacked'
import {
  NativeNormalBakeClient,
  type NativeBakeInvoke,
} from './normalBakeNative'

type V3 = [number, number, number]

function packTriangle(
  positions: V3[],
  normals: V3[],
  uvs: Array<[number, number]>,
  ordinal: number,
): number[] {
  const out: number[] = []
  for (const p of positions) out.push(...p)
  for (const n of normals) out.push(...n)
  for (const uv of uvs) out.push(...uv)
  out.push(ordinal)
  return out
}

function ridgeRequest(): NormalBakeKernelRequest {
  const s = Math.SQRT1_2
  const a: V3 = [-1, -1, 0.05]
  const b: V3 = [0, -1, 0.55]
  const c: V3 = [0, 1, 0.55]
  const d: V3 = [-1, 1, 0.05]
  const e: V3 = [1, -1, 0.05]
  const f: V3 = [1, 1, 0.05]
  const tris: Array<{ p: V3[]; n: V3 }> = [
    { p: [a, b, c], n: [-s, 0, s] },
    { p: [a, c, d], n: [-s, 0, s] },
    { p: [b, e, f], n: [s, 0, s] },
    { p: [b, f, c], n: [s, 0, s] },
  ]
  const sourcePositions: number[] = []
  const sourceNormals: number[] = []
  for (const tri of tris) {
    for (const p of tri.p) sourcePositions.push(...p)
    for (let i = 0; i < 3; i += 1) sourceNormals.push(...tri.n)
  }
  const n: V3 = [0, 0, 1]
  const corners: V3[] = [
    [-1, -1, 0],
    [1, -1, 0],
    [1, 1, 0],
    [-1, 1, 0],
  ]
  const uvs: Array<[number, number]> = [
    [0.25, 0.25],
    [0.75, 0.25],
    [0.75, 0.75],
    [0.25, 0.75],
  ]
  const triangles = new Float32Array([
    ...packTriangle([corners[0]!, corners[1]!, corners[2]!], [n, n, n], [uvs[0]!, uvs[1]!, uvs[2]!], 0),
    ...packTriangle([corners[0]!, corners[2]!, corners[3]!], [n, n, n], [uvs[0]!, uvs[2]!, uvs[3]!], 0),
  ])
  return {
    type: 'geometry-normal-bake',
    requestId: 1,
    projectionDistance: 0.6,
    supersample: 2,
    gutter: 0,
    sourcePositions: new Float32Array(sourcePositions),
    sourceNormals: new Float32Array(sourceNormals),
    pages: [{ textureId: 'page', width: 16, height: 16, triangles }],
  }
}

function frameJobId(frame: Uint8Array): number {
  return Number(new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getBigUint64(16, true))
}

function asResponseArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

interface Deferred {
  command: string
  body: Uint8Array
  resolve: (value: unknown) => void
  reject: (cause: unknown) => void
}

function deferredInvoke(): { invoke: NativeBakeInvoke; calls: Deferred[] } {
  const calls: Deferred[] = []
  const invoke: NativeBakeInvoke = (command, body) =>
    new Promise((resolve, reject) => {
      calls.push({ command, body: body.slice(), resolve, reject })
    })
  return { invoke, calls }
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('native job frame codec', () => {
  it('packs a bounded LPBJ request and cancel frame with the same job id', () => {
    const request = ridgeRequest()
    const packed = packNormalBakeJobRequest(17, request)
    const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength)
    expect(String.fromCharCode(...packed.slice(0, 4))).toBe('LPBJ')
    expect(view.getUint32(4, true)).toBe(NORMAL_BAKE_JOB_VERSION)
    expect(view.getUint32(8, true)).toBe(1)
    expect(view.getUint32(12, true)).toBe(0)
    expect(view.getBigUint64(16, true)).toBe(17n)
    expect(Number(view.getBigUint64(24, true))).toBe(packed.byteLength - 32)
    expect(String.fromCharCode(...packed.slice(32, 36))).toBe('LPBN')

    const cancel = packNormalBakeJobCancel(17)
    const cancelView = new DataView(cancel.buffer, cancel.byteOffset, cancel.byteLength)
    expect(String.fromCharCode(...cancel.slice(0, 4))).toBe('LPBJ')
    expect(cancelView.getUint32(8, true)).toBe(2)
    expect(cancelView.getBigUint64(16, true)).toBe(17n)
    expect(cancelView.getBigUint64(24, true)).toBe(0n)
    expect(cancel.byteLength).toBe(32)
    expect(() => packNormalBakeJobRequest(0, request)).toThrow(/positive safe integer/)
  })

  it('validates response version, lengths, status and trailing bytes', () => {
    const result = bakeNormalsKernel(ridgeRequest())
    const frame = packNormalBakeJobResponse(5, {
      status: 'completed',
      result,
      kernelNanos: 7_000_000,
    })
    const decoded = unpackNormalBakeJobResponse(frame)
    expect(decoded.jobId).toBe(5)
    expect(decoded.status).toBe('completed')
    expect(decoded.kernelNanos).toBe(7_000_000)
    expect(decoded.result).toEqual(result)

    const badVersion = frame.slice()
    new DataView(badVersion.buffer).setUint32(4, 99, true)
    expect(() => unpackNormalBakeJobResponse(badVersion)).toThrow(/version 99/)

    const trailing = new Uint8Array(frame.byteLength + 1)
    trailing.set(frame)
    expect(() => unpackNormalBakeJobResponse(trailing)).toThrow(/trailing bytes/)

    const truncated = frame.slice(0, frame.byteLength - 2)
    expect(() => unpackNormalBakeJobResponse(truncated)).toThrow(/truncated/)

    const badStatus = frame.slice()
    new DataView(badStatus.buffer).setUint32(12, 9, true)
    expect(() => unpackNormalBakeJobResponse(badStatus)).toThrow(/invalid status/)

    const cancelled = unpackNormalBakeJobResponse(
      packNormalBakeJobResponse(5, { status: 'cancelled', kernelNanos: 12 }),
    )
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.kernelNanos).toBe(12)
    const rejected = unpackNormalBakeJobResponse(
      packNormalBakeJobResponse(5, { status: 'rejected', message: 'stale result' }),
    )
    expect(rejected.status).toBe('rejected')
    expect(rejected.message).toBe('stale result')
  })
})

describe('NativeNormalBakeClient', () => {
  it('sends one raw job frame and publishes the exact packed result with diagnostics', async () => {
    const request = ridgeRequest()
    const expected = bakeNormalsKernel(request)
    const { invoke, calls } = deferredInvoke()
    let diagnostics: NormalBakeWorkerDiagnostics | null = null
    const client = new NativeNormalBakeClient({ invoke })
    const handle = client.run(request, {
      onDiagnostics: (value) => {
        diagnostics = value
      },
    })
    expect(client.pendingCount()).toBe(1)
    await flush()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.command).toBe('normal_bake_job')
    expect(calls[0]!.body).toBeInstanceOf(Uint8Array)
    const jobId = frameJobId(calls[0]!.body)
    expect(jobId).toBe(1)
    calls[0]!.resolve(
      asResponseArrayBuffer(
        packNormalBakeJobResponse(jobId, {
          status: 'completed',
          result: expected,
          kernelNanos: 3_500_000,
        }),
      ),
    )
    const result = await handle.promise
    expect(result).toEqual(expected)
    expect(client.pendingCount()).toBe(0)
    expect(diagnostics).not.toBeNull()
    expect(diagnostics!.executor).toBe('native')
    expect(diagnostics!.kernelNanos).toBe(3_500_000)
    expect(diagnostics!.packMs).toBeGreaterThanOrEqual(0)
    expect(diagnostics!.ipcMs).toBeGreaterThanOrEqual(0)
    expect(diagnostics!.transportInBytes).toBe(calls[0]!.body.byteLength)
    expect(diagnostics!.transportOutBytes).toBeGreaterThan(0)
  })

  it('times out once, cancels the Rust job, and rejects a late reply', async () => {
    const request = ridgeRequest()
    const { invoke, calls } = deferredInvoke()
    const client = new NativeNormalBakeClient({ invoke })
    const handle = client.run(request, { timeoutMs: 10 })
    await flush()
    expect(calls).toHaveLength(1)
    const jobId = frameJobId(calls[0]!.body)
    const result = await handle.promise
    expect(result).toMatchObject({ ok: false, code: 'timeout' })
    expect(client.pendingCount()).toBe(0)
    await flush()
    const cancelCall = calls.find((call) => call.command === 'normal_bake_cancel')
    expect(cancelCall).toBeDefined()
    expect(frameJobId(cancelCall!.body)).toBe(jobId)

    // Late reply after the timeout has no pending entry and publishes nothing.
    const late = bakeNormalsKernel(request)
    calls[0]!.resolve(
      asResponseArrayBuffer(
        packNormalBakeJobResponse(jobId, { status: 'completed', result: late }),
      ),
    )
    await flush()
    expect(client.pendingCount()).toBe(0)
  })

  it('cancels between rows, sends the cancel frame, and ignores a late success', async () => {
    const request = ridgeRequest()
    const { invoke, calls } = deferredInvoke()
    const client = new NativeNormalBakeClient({ invoke })
    const handle = client.run(request)
    await flush()
    const jobId = frameJobId(calls[0]!.body)
    handle.cancel()
    const result = await handle.promise
    expect(result).toMatchObject({ ok: false, code: 'cancelled' })
    await flush()
    expect(calls.some((call) => call.command === 'normal_bake_cancel')).toBe(true)
    expect(client.pendingCount()).toBe(0)

    const late = bakeNormalsKernel(request)
    calls[0]!.resolve(
      asResponseArrayBuffer(
        packNormalBakeJobResponse(jobId, { status: 'completed', result: late }),
      ),
    )
    await flush()
    expect(client.pendingCount()).toBe(0)
  })

  it('tears down every pending job and refuses new starts', async () => {
    const request = ridgeRequest()
    const { invoke, calls } = deferredInvoke()
    const client = new NativeNormalBakeClient({ invoke })
    const first = client.run(request)
    const second = client.run(request)
    await flush()
    expect(client.pendingCount()).toBe(2)
    client.teardown()
    expect(client.pendingCount()).toBe(0)
    expect(await first.promise).toMatchObject({ ok: false, code: 'cancelled' })
    expect(await second.promise).toMatchObject({ ok: false, code: 'cancelled' })
    await flush()
    expect(calls.filter((call) => call.command === 'normal_bake_cancel')).toHaveLength(2)
    calls[0]!.resolve(
      asResponseArrayBuffer(
        packNormalBakeJobResponse(1, { status: 'completed', result: bakeNormalsKernel(request) }),
      ),
    )
    await flush()
    const after = client.run(request)
    expect(await after.promise).toMatchObject({ ok: false, code: 'cancelled' })
    expect(client.pendingCount()).toBe(0)
    expect(calls.filter((call) => call.command === 'normal_bake_job')).toHaveLength(2)
  })

  it('rejects a result when the project generation changes while baking', async () => {
    const request = ridgeRequest()
    const { invoke, calls } = deferredInvoke()
    const client = new NativeNormalBakeClient({ invoke })
    let generation = 4
    const handle = client.run(request, {
      generation: 4,
      currentGeneration: () => generation,
    })
    await flush()
    const jobId = frameJobId(calls[0]!.body)
    generation = 5
    calls[0]!.resolve(
      asResponseArrayBuffer(
        packNormalBakeJobResponse(jobId, {
          status: 'completed',
          result: bakeNormalsKernel(request),
        }),
      ),
    )
    const result = await handle.promise
    expect(result).toMatchObject({ ok: false, code: 'stale' })
    expect(client.pendingCount()).toBe(0)
    await flush()
    expect(calls.some((call) => call.command === 'normal_bake_cancel')).toBe(true)
  })

  it('rejects mismatched job ids, malformed responses and invocation failures', async () => {
    const request = ridgeRequest()
    const { invoke, calls } = deferredInvoke()
    const client = new NativeNormalBakeClient({ invoke })

    const mismatch = client.run(request)
    await flush()
    const mismatchId = frameJobId(calls[0]!.body)
    calls[0]!.resolve(
      asResponseArrayBuffer(
        packNormalBakeJobResponse(mismatchId + 1, {
          status: 'completed',
          result: bakeNormalsKernel(request),
        }),
      ),
    )
    expect(await mismatch.promise).toMatchObject({ ok: false, code: 'stale' })

    const malformed = client.run(request)
    await flush()
    calls[1]!.resolve('not bytes')
    expect(await malformed.promise).toMatchObject({ ok: false, code: 'worker-error' })

    const rejected = client.run(request)
    await flush()
    const rejectedId = frameJobId(calls[2]!.body)
    calls[2]!.resolve(
      asResponseArrayBuffer(
        packNormalBakeJobResponse(rejectedId, {
          status: 'rejected',
          message: 'Normal bake job result is stale; superseded',
        }),
      ),
    )
    expect(await rejected.promise).toMatchObject({ ok: false, code: 'stale' })

    const invokeFailure = client.run(request)
    await flush()
    calls[3]!.reject('Normal bake job frame version 2 is unsupported')
    expect(await invokeFailure.promise).toMatchObject({ ok: false, code: 'invalid-input' })
    expect(client.pendingCount()).toBe(0)
  })

  it('rejects over-budget requests before packing or invoking', async () => {
    const request = ridgeRequest()
    const { invoke, calls } = deferredInvoke()
    const client = new NativeNormalBakeClient({ invoke })
    const result = await client.run(request, {
      limits: {
        maxSourceTriangles: 300_000,
        maxReceiverTriangles: 200_000,
        maxOutputTexels: 4_194_304,
        maxSamples: 1,
        maxPages: 24,
      },
    }).promise
    expect(result).toMatchObject({ ok: false, code: 'budget-exceeded' })
    expect(calls).toHaveLength(0)
  })
})
