import { describe, expect, it } from 'vitest'
import {
  bakeNormalsKernel,
  type NormalBakeHandle,
  type NormalBakeKernelRequest,
  type NormalBakeWorkerDiagnostics,
  type RunNormalBakeOptions,
} from '../paint/normalBakeKernel'
import { packNormalBakeJobResponse } from '../paint/normalBakePacked'
import {
  isNativeNormalBakeUnavailableMessage,
  type NativeBakeInvoke,
} from '../desktop/normalBakeNative'
import { NormalBakeHostRunner } from './normalBakeHostRunner'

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

function cloneRequest(request: NormalBakeKernelRequest): NormalBakeKernelRequest {
  return {
    ...request,
    sourcePositions: request.sourcePositions.slice(),
    sourceNormals: request.sourceNormals.slice(),
    pages: request.pages.map((page) => ({
      ...page,
      triangles: page.triangles.slice(),
    })),
  }
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

function fakeWorker() {
  const calls: RunNormalBakeOptions[] = []
  const runWorker = (
    request: NormalBakeKernelRequest,
    options: RunNormalBakeOptions,
  ): NormalBakeHandle => {
    calls.push(options)
    const result = bakeNormalsKernel(cloneRequest(request))
    options.onDiagnostics?.({
      executor: options.executor === 'wasm' ? 'wasm' : 'typescript',
      totalMs: 0,
    })
    return { promise: Promise.resolve(result), cancel: () => {} }
  }
  return { calls, runWorker }
}

function frameJobId(frame: Uint8Array): number {
  return Number(
    new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getBigUint64(16, true),
  )
}

function completedInvoke(
  request: NormalBakeKernelRequest,
  commands: string[],
): NativeBakeInvoke {
  return async (command, body) => {
    commands.push(command)
    if (command === 'normal_bake_cancel') return new ArrayBuffer(0)
    const result = bakeNormalsKernel(cloneRequest(request))
    const frame = packNormalBakeJobResponse(frameJobId(body), {
      status: 'completed',
      result,
      kernelNanos: 2_000_000,
    })
    return frame.buffer.slice(
      frame.byteOffset,
      frame.byteOffset + frame.byteLength,
    ) as ArrayBuffer
  }
}

describe('normal bake host executor selection (lowpoly-modler-a8h.13)', () => {
  it('selects Wasm on web by default and honors an explicit executor', async () => {
    const worker = fakeWorker()
    const runner = new NormalBakeHostRunner({
      host: () => 'web',
      runWorker: worker.runWorker,
    })
    const request = ridgeRequest()
    const expected = bakeNormalsKernel(cloneRequest(request))
    const result = await runner.run(request).promise
    expect(result).toEqual(expected)
    expect(worker.calls).toHaveLength(1)
    expect(worker.calls[0]!.executor).toBe('wasm')

    const explicit = await runner
      .run(cloneRequest(request), { executor: 'typescript' })
      .promise
    expect(explicit).toEqual(expected)
    expect(worker.calls).toHaveLength(2)
    expect(worker.calls[1]!.executor).toBe('typescript')
  })

  it('selects the native executor on desktop by default with exact parity', async () => {
    const worker = fakeWorker()
    const request = ridgeRequest()
    const expected = bakeNormalsKernel(cloneRequest(request))
    const commands: string[] = []
    const diagnostics: NormalBakeWorkerDiagnostics[] = []
    const runner = new NormalBakeHostRunner({
      host: () => 'desktop',
      runWorker: worker.runWorker,
      nativeInvoke: completedInvoke(request, commands),
    })
    const result = await runner
      .run(request, { onDiagnostics: (value) => diagnostics.push(value) })
      .promise
    expect(result).toEqual(expected)
    expect(worker.calls).toHaveLength(0)
    expect(commands).toEqual(['normal_bake_job'])
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]!.executor).toBe('native')
    expect(diagnostics[0]!.kernelNanos).toBe(2_000_000)
    expect(runner.nativeUnavailableReason()).toBeNull()
  })

  it('falls back once to the TypeScript worker when the native command is unavailable', async () => {
    const worker = fakeWorker()
    const request = ridgeRequest()
    const expected = bakeNormalsKernel(cloneRequest(request))
    let invokeCalls = 0
    const diagnostics: NormalBakeWorkerDiagnostics[] = []
    const runner = new NormalBakeHostRunner({
      host: () => 'desktop',
      runWorker: worker.runWorker,
      nativeInvoke: async () => {
        invokeCalls += 1
        throw new Error('Command normal_bake_job not found')
      },
    })
    const result = await runner
      .run(request, { onDiagnostics: (value) => diagnostics.push(value) })
      .promise
    expect(result).toEqual(expected)
    expect(invokeCalls).toBe(1)
    expect(worker.calls).toHaveLength(1)
    expect(worker.calls[0]!.executor).toBe('typescript')
    expect(runner.nativeUnavailableReason()).toBe('Command normal_bake_job not found')
    expect(diagnostics.at(-1)?.executor).toBe('typescript')
    expect(diagnostics.at(-1)?.fallback).toMatch(
      /Native backend unavailable: Command normal_bake_job not found/,
    )

    // Once unavailable, later jobs skip the native probe entirely.
    const second = await runner.run(cloneRequest(request)).promise
    expect(second).toEqual(expected)
    expect(invokeCalls).toBe(1)
    expect(worker.calls).toHaveLength(2)
    expect(worker.calls[1]!.executor).toBe('typescript')
  })

  it('does not retry timeout, cancellation or invalid input through the fallback', async () => {
    const worker = fakeWorker()
    const pending: NativeBakeInvoke = () => new Promise(() => {})
    const timeoutRunner = new NormalBakeHostRunner({
      host: () => 'desktop',
      runWorker: worker.runWorker,
      nativeInvoke: pending,
    })
    const timedOut = await timeoutRunner.run(ridgeRequest(), { timeoutMs: 10 }).promise
    expect(timedOut.ok).toBe(false)
    if (!timedOut.ok) expect(timedOut.code).toBe('timeout')
    expect(worker.calls).toHaveLength(0)
    expect(timeoutRunner.nativeUnavailableReason()).toBeNull()

    const cancelRunner = new NormalBakeHostRunner({
      host: () => 'desktop',
      runWorker: worker.runWorker,
      nativeInvoke: pending,
    })
    const handle = cancelRunner.run(ridgeRequest())
    await flush()
    handle.cancel()
    const cancelled = await handle.promise
    expect(cancelled.ok).toBe(false)
    if (!cancelled.ok) expect(cancelled.code).toBe('cancelled')
    await flush()
    expect(worker.calls).toHaveLength(0)

    const invalid = ridgeRequest()
    invalid.projectionDistance = 0
    const invalidRunner = new NormalBakeHostRunner({
      host: () => 'desktop',
      runWorker: worker.runWorker,
      nativeInvoke: completedInvoke(ridgeRequest(), []),
    })
    const invalidResult = await invalidRunner.run(invalid).promise
    expect(invalidResult.ok).toBe(false)
    if (!invalidResult.ok) expect(invalidResult.code).toBe('invalid-input')
    expect(worker.calls).toHaveLength(0)
  })

  it('does not fall back for a genuine IPC failure or retry on later jobs', async () => {
    const worker = fakeWorker()
    let invokeCalls = 0
    const runner = new NormalBakeHostRunner({
      host: () => 'desktop',
      runWorker: worker.runWorker,
      nativeInvoke: async () => {
        invokeCalls += 1
        throw new Error('serialization channel closed unexpectedly')
      },
    })
    const first = await runner.run(ridgeRequest()).promise
    expect(first.ok).toBe(false)
    if (!first.ok) expect(first.code).toBe('worker-error')
    expect(worker.calls).toHaveLength(0)
    expect(runner.nativeUnavailableReason()).toBeNull()
    const second = await runner.run(ridgeRequest()).promise
    expect(second.ok).toBe(false)
    expect(invokeCalls).toBe(2)
    expect(worker.calls).toHaveLength(0)
  })

  it('classifies exact native-unavailable rejection texts only', () => {
    expect(isNativeNormalBakeUnavailableMessage('Command normal_bake_job not found')).toBe(true)
    expect(isNativeNormalBakeUnavailableMessage('unknown command normal_bake_job')).toBe(true)
    expect(isNativeNormalBakeUnavailableMessage('empty __TAURI_INTERNALS__ bridge')).toBe(true)
    expect(isNativeNormalBakeUnavailableMessage('serialization channel closed')).toBe(false)
    expect(isNativeNormalBakeUnavailableMessage('Normal bake job frame is malformed')).toBe(false)
  })
})
