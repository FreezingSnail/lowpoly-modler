import { describe, expect, it } from 'vitest'
import {
  DEFAULT_GIF_MAX_OUTSTANDING_FRAMES,
  openGifEncoderSession,
  takeOwnedRgbaBuffer,
  type GifEncoderWorkerLike,
} from './gifEncoderWorker'
import type { GifEncoderWorkerResponse } from './gifEncoder.worker'
import type { GifRgbaFrame } from './gifEncoder'
import { InProcessGifEncoderWorker } from './gifEncoderWorker.testSupport'

class ManualGifEncoderWorker implements GifEncoderWorkerLike {
  private readonly messageListeners: Array<(event: { data?: unknown }) => void> =
    []
  private readonly errorListeners: Array<(event: { message?: string }) => void> =
    []
  readonly posted: Array<{
    readonly type: string
    readonly seq?: number
    readonly transfer: readonly Transferable[]
  }> = []
  terminated = false
  terminateCalls = 0

  postMessage(message: unknown, transfer: readonly Transferable[] = []): void {
    const request = message as { type: string; seq?: number }
    this.posted.push({
      type: request.type,
      ...(request.seq === undefined ? {} : { seq: request.seq }),
      transfer: [...transfer],
    })
  }

  terminate(): void {
    this.terminateCalls += 1
    this.terminated = true
  }

  addEventListener(
    type: 'message' | 'error',
    listener: (event: { data?: unknown; message?: string }) => void,
  ): void {
    if (type === 'message') {
      this.messageListeners.push(listener)
    } else {
      this.errorListeners.push(listener)
    }
  }

  removeEventListener(
    type: 'message' | 'error',
    listener: (event: { data?: unknown; message?: string }) => void,
  ): void {
    const list = type === 'message' ? this.messageListeners : this.errorListeners
    const index = list.indexOf(listener)
    if (index >= 0) {
      list.splice(index, 1)
    }
  }

  emit(response: unknown): void {
    for (const listener of [...this.messageListeners]) {
      listener({ data: response })
    }
  }

  emitResponse(response: GifEncoderWorkerResponse): void {
    this.emit(response)
  }

  emitError(message: string): void {
    for (const listener of [...this.errorListeners]) {
      listener({ message })
    }
  }
}

function frame(
  color: readonly [number, number, number, number],
  delayCs = 5,
  width = 4,
  height = 4,
): GifRgbaFrame {
  const rgba = new Uint8Array(width * height * 4)
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    rgba.set(color, pixel * 4)
  }
  return { rgba, width, height, delayCs }
}

function palette(): GifRgbaFrame[] {
  return [frame([10, 20, 30, 255]), frame([200, 100, 50, 255])]
}

function frames(): GifRgbaFrame[] {
  return [
    frame([10, 20, 30, 255], 4),
    frame([200, 100, 50, 255], 4),
    frame([10, 20, 30, 255], 5),
  ]
}

async function openManual(
  worker: ManualGifEncoderWorker,
  options: {
    signal?: AbortSignal
    executor?: 'main' | 'worker' | 'auto'
    maxOutstandingFrames?: number
    onFrameAcknowledged?: (completed: number, total: number) => void
    totalFrames?: number
  } = {},
): Promise<Awaited<ReturnType<typeof openGifEncoderSession>>> {
  const pending = openGifEncoderSession(
    palette(),
    { transparent: true, signal: options.signal },
    {
      workerFactory: () => worker,
      ...(options.executor === undefined ? {} : { executor: options.executor }),
      ...(options.maxOutstandingFrames === undefined
        ? {}
        : { maxOutstandingFrames: options.maxOutstandingFrames }),
      ...(options.onFrameAcknowledged === undefined
        ? {}
        : { onFrameAcknowledged: options.onFrameAcknowledged }),
      ...(options.totalFrames === undefined
        ? {}
        : { totalFrames: options.totalFrames }),
    },
  )
  worker.emitResponse({
    type: 'gif-encoder-ready',
    requestId: 1,
    headerByteLength: 12,
    paletteBuildMs: 1.5,
  })
  return await pending
}

describe('GIF encoder worker client', () => {
  it('transfers owned full buffers and copies shared views without detaching them', () => {
    const full = new Uint8Array([1, 2, 3, 4])
    const owned = takeOwnedRgbaBuffer(full)
    expect(owned.rgba).toBe(full)
    expect(owned.transfer).toEqual([full.buffer])

    const parent = new Uint8Array([9, 1, 2, 3, 4, 9])
    const view = parent.subarray(1, 5)
    const copied = takeOwnedRgbaBuffer(view)
    expect(copied.rgba).not.toBe(view)
    expect([...copied.rgba]).toEqual([1, 2, 3, 4])
    expect(copied.transfer).toHaveLength(1)
    expect([...parent]).toEqual([9, 1, 2, 3, 4, 9])
  })

  it('matches the main-thread encoder byte-for-byte through the in-process worker', async () => {
    const options = {
      transparent: true,
      repeat: true,
      paletteColors: 32,
      dither: true,
    }
    const mainSession = await openGifEncoderSession(
      palette(),
      options,
      { executor: 'main', totalFrames: 3 },
    )
    const worker = new InProcessGifEncoderWorker({ delayMs: 1 })
    const workerSession = await openGifEncoderSession(
      palette(),
      options,
      {
        executor: 'worker',
        workerFactory: () => worker,
        maxOutstandingFrames: 2,
        totalFrames: 3,
      },
    )
    const mainFrames = frames()
    const workerFrames = frames()
    for (const [index, item] of mainFrames.entries()) {
      await mainSession.waitForCapacity()
      await mainSession.submitFrame(item)
      await workerSession.waitForCapacity()
      await workerSession.submitFrame(workerFrames[index])
    }
    expect(mainSession.executor).toBe('main')
    expect(workerSession.executor).toBe('worker')
    const mainBytes = await mainSession.finish()
    const workerBytes = await workerSession.finish()
    expect(workerBytes).toEqual(mainBytes)
    const metrics = workerSession.metrics()
    expect(metrics.executor).toBe('worker')
    expect(metrics.acknowledgedFrames).toBe(3)
    expect(metrics.submittedFrames).toBe(3)
    expect(metrics.maxOutstandingFrames).toBe(2)
    expect(metrics.maxQueueDepth).toBeLessThanOrEqual(2)
    expect(metrics.frameBytes).toBe(4 * 4 * 4)
    expect(metrics.maxQueueBytes).toBeLessThanOrEqual(2 * 4 * 4 * 4)
    expect(metrics.paletteBuildMs).toBeGreaterThanOrEqual(0)
    expect(worker.terminateCalls).toBe(1)
    mainSession.close()
    workerSession.close()
  })

  it('defaults the outstanding-frame bound and validates ordered acknowledgments', async () => {
    expect(DEFAULT_GIF_MAX_OUTSTANDING_FRAMES).toBe(2)
    const worker = new ManualGifEncoderWorker()
    const session = await openManual(worker)
    expect(session.metrics().maxOutstandingFrames).toBe(2)
    expect(worker.posted.map((entry) => entry.type)).toEqual(['gif-encoder-init'])

    await session.submitFrame(frame([10, 20, 30, 255]))
    expect(session.metrics().submittedFrames).toBe(1)
    // Out-of-order ack (seq 1 instead of 0) fails and terminates the worker.
    worker.emitResponse({
      type: 'gif-encoder-ack',
      seq: 1,
      chunkBytes: 4,
      encodedFrameByteLength: 4,
      encodeMs: 0.5,
    })
    await expect(session.drain()).rejects.toThrow(/out of order or malformed/)
    expect(worker.terminated).toBe(true)
    expect(worker.terminateCalls).toBe(1)
    session.close()
    expect(worker.terminateCalls).toBe(1)
  })

  it('rejects malformed worker responses and worker runtime errors', async () => {
    const malformedWorker = new ManualGifEncoderWorker()
    const malformedSession = await openManual(malformedWorker)
    await malformedSession.submitFrame(frame([1, 2, 3, 255]))
    malformedWorker.emit({ type: 'gif-encoder-ack', seq: 0 })
    await expect(malformedSession.drain()).rejects.toThrow(/malformed/)
    expect(malformedWorker.terminateCalls).toBe(1)

    const errorWorker = new ManualGifEncoderWorker()
    const errorSession = await openManual(errorWorker)
    await errorSession.submitFrame(frame([1, 2, 3, 255]))
    errorWorker.emitError('boom')
    await expect(errorSession.drain()).rejects.toThrow(/worker failed: boom/)
    expect(errorWorker.terminateCalls).toBe(1)
  })

  it('finishes only after all ordered acknowledgments and reports progress in order', async () => {
    const worker = new ManualGifEncoderWorker()
    const progress: number[] = []
    const session = await openManual(worker, {
      maxOutstandingFrames: 2,
      totalFrames: 2,
      onFrameAcknowledged: (completed) => progress.push(completed),
    })
    await session.submitFrame(frame([10, 20, 30, 255]))
    await session.submitFrame(frame([200, 100, 50, 255]))
    const finishPromise = session.finish()
    await Promise.resolve()
    // Finish waits for every ordered ack before dispatching the finish request.
    expect(worker.posted.some((entry) => entry.type === 'gif-encoder-finish')).toBe(
      false,
    )
    worker.emitResponse({
      type: 'gif-encoder-ack',
      seq: 0,
      chunkBytes: 4,
      encodedFrameByteLength: 4,
      encodeMs: 0.5,
    })
    expect(progress).toEqual([1])
    expect(worker.posted.some((entry) => entry.type === 'gif-encoder-finish')).toBe(
      false,
    )
    worker.emitResponse({
      type: 'gif-encoder-ack',
      seq: 1,
      chunkBytes: 4,
      encodedFrameByteLength: 8,
      encodeMs: 0.7,
    })
    expect(progress).toEqual([1, 2])
    await Promise.resolve()
    expect(worker.posted.some((entry) => entry.type === 'gif-encoder-finish')).toBe(
      true,
    )
    const output = new Uint8Array([0x47, 0x49, 0x46, 0x3b])
    worker.emitResponse({
      type: 'gif-encoder-finished',
      requestId: 2,
      bytes: output,
      finishMs: 0.25,
      encodeMs: 1.2,
      encodedFrameByteLength: 8,
    })
    await expect(finishPromise).resolves.toEqual(output)
    const metrics = session.metrics()
    expect(metrics.encodeMs).toBeCloseTo(1.5 + 1.2, 9)
    expect(metrics.finishMs).toBe(0.25)
    expect(metrics.encodedFrameByteLength).toBe(8)
    expect(worker.terminateCalls).toBe(1)
  })

  it('cancels during init and while waiting for capacity, terminating exactly once', async () => {
    const initController = new AbortController()
    const initWorker = new ManualGifEncoderWorker()
    const initPending = openGifEncoderSession(
      palette(),
      { transparent: true, signal: initController.signal },
      {
        executor: 'worker',
        workerFactory: () => initWorker,
      },
    )
    initController.abort()
    await expect(initPending).rejects.toMatchObject({ name: 'AbortError' })
    expect(initWorker.terminated).toBe(true)
    expect(initWorker.terminateCalls).toBe(1)

    const capacityController = new AbortController()
    const worker = new ManualGifEncoderWorker()
    const session = await openManual(worker, {
      signal: capacityController.signal,
      maxOutstandingFrames: 1,
    })
    await session.submitFrame(frame([10, 20, 30, 255]))
    const waiting = session.waitForCapacity()
    capacityController.abort()
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    await expect(session.submitFrame(frame([10, 20, 30, 255]))).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(worker.terminated).toBe(true)
    expect(worker.terminateCalls).toBe(1)
    session.close()
    expect(worker.terminateCalls).toBe(1)

    // Cancel while finish is awaiting the worker's final response.
    const finishController = new AbortController()
    const finishWorker = new ManualGifEncoderWorker()
    const finishSession = await openManual(finishWorker, {
      signal: finishController.signal,
    })
    await finishSession.submitFrame(frame([10, 20, 30, 255]))
    finishWorker.emitResponse({
      type: 'gif-encoder-ack',
      seq: 0,
      chunkBytes: 4,
      encodedFrameByteLength: 4,
      encodeMs: 0.2,
    })
    const finishing = finishSession.finish()
    await Promise.resolve()
    expect(finishWorker.posted.some((entry) => entry.type === 'gif-encoder-finish')).toBe(
      true,
    )
    finishController.abort()
    await expect(finishing).rejects.toMatchObject({ name: 'AbortError' })
    expect(finishWorker.terminated).toBe(true)
    expect(finishWorker.terminateCalls).toBe(1)
    await expect(finishSession.submitFrame(frame([10, 20, 30, 255]))).rejects.toMatchObject({
      name: 'AbortError',
    })
  })

  it('honors explicit worker startup failure and auto main fallback', async () => {
    const failingFactory = () => {
      throw new Error('no worker')
    }
    await expect(
      openGifEncoderSession(
        palette(),
        { transparent: true },
        { executor: 'worker', workerFactory: failingFactory },
      ),
    ).rejects.toThrow(/no worker/)
    const fallback = await openGifEncoderSession(
      palette(),
      { transparent: true },
      { executor: 'auto', workerFactory: failingFactory },
    )
    expect(fallback.executor).toBe('main')
    fallback.close()
  })

  it('closes an active worker once and ignores late replies', async () => {
    const worker = new ManualGifEncoderWorker()
    const session = await openManual(worker)
    await session.submitFrame(frame([10, 20, 30, 255]))
    session.close()
    expect(worker.terminated).toBe(true)
    expect(worker.terminateCalls).toBe(1)
    session.close()
    expect(worker.terminateCalls).toBe(1)
    // Late messages after close have no listener and change nothing.
    worker.emitResponse({
      type: 'gif-encoder-ack',
      seq: 0,
      chunkBytes: 4,
      encodedFrameByteLength: 4,
      encodeMs: 0.1,
    })
    await expect(session.submitFrame(frame([10, 20, 30, 255]))).rejects.toMatchObject(
      { name: 'AbortError' },
    )
  })
})
