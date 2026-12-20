import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import v8 from 'node:v8'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import { type ProjectDocument, type TextureRecord } from '../editor/document'
import { createSampleDocument } from '../editor/document.fixtures'
import { createPartViewState, type PartViewState } from '../editor/editability'
import { EditorSession } from '../editor/session'
import { createAsepriteLinkTarget } from './asepriteLink'
import {
  createAsepriteCoordinator,
  type AsepriteCoordinator,
} from './asepriteCoordinator'

const LARGE_WIDTH = 1024
const LARGE_HEIGHT = 1024
const LARGE_BYTE_LENGTH = LARGE_WIDTH * LARGE_HEIGHT * 4
const PROTOCOL_MAX_PIXEL_BYTES = 4 * 1024 * 1024
const LARGE_TEXTURE_ID = 'texture-sign'

function largeSeedPixels(): Uint8Array {
  const pixels = new Uint8Array(LARGE_BYTE_LENGTH)
  pixels.set([10, 20, 30, 0], 0) // transparent with hidden RGB
  pixels.set([1, 2, 3, 255], 4) // opaque marker
  pixels.set([40, 50, 60, 128], 8) // partial alpha
  pixels.set([70, 80, 90, 0], 12) // transparent with hidden RGB
  pixels.set([255, 255, 0, 255], LARGE_BYTE_LENGTH - 4) // bottom-right marker
  return pixels
}

function createLargeDocument(pixels: Uint8Array): ProjectDocument {
  const base = createSampleDocument()
  const texture: TextureRecord = {
    ...base.textures[0],
    width: LARGE_WIDTH,
    height: LARGE_HEIGHT,
    pixels,
  }
  return { ...base, textures: [texture] }
}

function replacePixels(
  document: ProjectDocument,
  textureId: string,
  pixels: Uint8Array,
): ProjectDocument {
  return {
    ...document,
    textures: document.textures.map((texture) =>
      texture.id === textureId ? { ...texture, pixels } : texture,
    ),
  }
}

function largeFrame(pixels: Uint8Array, seq: number) {
  return {
    seq,
    width: LARGE_WIDTH,
    height: LARGE_HEIGHT,
    pixels,
  }
}

function changedPixels(
  reference: Uint8Array,
  candidate: Uint8Array,
): { pixels: number; bytes: number } {
  let pixels = 0
  let bytes = 0
  for (let index = 0; index < reference.length; index += 4) {
    let pixelChanged = false
    for (let channel = 0; channel < 4; channel += 1) {
      if (reference[index + channel] !== candidate[index + channel]) {
        bytes += 1
        pixelChanged = true
      }
    }
    if (pixelChanged) pixels += 1
  }
  return { pixels, bytes }
}

function setupLarge(document: ProjectDocument = createLargeDocument(largeSeedPixels())) {
  const texture = document.textures[0]
  const session = new EditorSession(document)
  let generation = 3
  let protectedParts = new Set<string>()
  let viewState: PartViewState | null = null
  const target = createAsepriteLinkTarget(document, texture, generation)
  const coordinator: AsepriteCoordinator = createAsepriteCoordinator({
    getDocument: () => session.committedDocument,
    getGeneration: () => generation,
    commit: (next) => session.apply(() => next),
    getProtectedPartIds: () => protectedParts,
    getPartViewState: () => viewState,
    getIsEditing: () => session.isEditing,
  })
  coordinator.link(target)
  return {
    document,
    texture,
    session,
    coordinator,
    target,
    setProtectedParts: (parts: string[]) => {
      protectedParts = new Set(parts)
    },
    setViewState: (next: PartViewState | null) => {
      viewState = next
    },
  }
}

type MemorySnapshot = {
  heapUsed: number
  heapTotal: number
  external: number
  arrayBuffers: number
  rss: number
}

function memorySnapshot(): MemorySnapshot {
  const usage = process.memoryUsage()
  return {
    heapUsed: usage.heapUsed,
    heapTotal: usage.heapTotal,
    external: usage.external,
    arrayBuffers: usage.arrayBuffers,
    rss: usage.rss,
  }
}

function memoryDelta(
  before: MemorySnapshot,
  after: MemorySnapshot,
): MemorySnapshot {
  return {
    heapUsed: after.heapUsed - before.heapUsed,
    heapTotal: after.heapTotal - before.heapTotal,
    external: after.external - before.external,
    arrayBuffers: after.arrayBuffers - before.arrayBuffers,
    rss: after.rss - before.rss,
  }
}

function deterministicGc(): (() => void) | null {
  try {
    v8.setFlagsFromString('--expose_gc')
    const candidate = vm.runInNewContext('gc') as (() => void) | undefined
    return typeof candidate === 'function' ? candidate : null
  } catch {
    return null
  }
}

function applyLargeStep(
  coordinator: AsepriteCoordinator,
  session: EditorSession,
  step: number,
) {
  const pixels = new Uint8Array(session.document.textures[0].pixels)
  const pixel = 200 + step
  pixels[pixel * 4 + 3] = 255
  return coordinator.accept(largeFrame(pixels, step))
}

function runGc(gc: (() => void) | null, passes = 3): void {
  if (gc === null) return
  for (let pass = 0; pass < passes; pass += 1) gc()
}

describe('Aseprite coordinator at the 1024x1024 protocol cap', () => {
  it('applies exact 4 MiB frames with exact changes and preserved bytes', () => {
    const { texture, session, coordinator } = setupLarge()
    expect(texture.width * texture.height * 4).toBe(PROTOCOL_MAX_PIXEL_BYTES)
    expect(texture.pixels.length).toBe(LARGE_BYTE_LENGTH)

    const incoming = new Uint8Array(texture.pixels)
    // Three changed pixels, one changed byte each = exact 3 changed bytes.
    incoming[4] = 9 // opaque marker pixel red 1 -> 9
    incoming[8 + 3] = 200 // partial alpha 128 -> 200
    const paintedIndex = 5 * 4
    incoming.set([0, 0, 0, 255], paintedIndex) // transparent -> opaque

    const result = coordinator.accept(largeFrame(incoming, 1))
    expect(result).toMatchObject({
      status: 'applied',
      seq: 1,
      changedBytes: 3,
      coalesced: false,
    })
    expect(coordinator.lastAcceptedSeq).toBe(1)
    expect(session.canUndo).toBe(true)

    const applied = session.document.textures[0].pixels
    expect(applied.length).toBe(LARGE_BYTE_LENGTH)
    const differences = changedPixels(texture.pixels, applied)
    expect(differences).toEqual({ pixels: 3, bytes: 3 })
    expect([...applied.slice(4, 8)]).toEqual([9, 2, 3, 255])
    expect([...applied.slice(8, 12)]).toEqual([40, 50, 60, 200])
    expect([...applied.slice(paintedIndex, paintedIndex + 4)]).toEqual([
      0, 0, 0, 255,
    ])
    // Untouched transparent pixels preserve their hidden RGB bytes.
    expect([...applied.slice(0, 4)]).toEqual([10, 20, 30, 0])
    expect([...applied.slice(12, 16)]).toEqual([70, 80, 90, 0])
    expect([...applied.slice(-4)]).toEqual([255, 255, 0, 255])

    // An identical composite is reported unchanged without creating history.
    const afterApply = session.document
    expect(
      coordinator.accept(largeFrame(new Uint8Array(applied), 2)),
    ).toEqual({ status: 'unchanged', seq: 2, coalesced: false })
    expect(coordinator.lastAcceptedSeq).toBe(2)
    expect(session.document).toBe(afterApply)

    // Duplicate/stale newer sequence numbers never touch pixels or history.
    const stalePixels = new Uint8Array(applied)
    stalePixels[0] = 99
    expect(coordinator.accept(largeFrame(stalePixels, 2))).toEqual({
      status: 'stale',
      seq: 2,
    })
    expect(coordinator.accept(largeFrame(stalePixels, 1))).toEqual({
      status: 'stale',
      seq: 1,
    })
    expect(session.document).toBe(afterApply)
    expect(session.document.textures[0].pixels).toBe(applied)

    // Undo and redo restore the exact full-size buffers and history.
    expect(session.undo()).toBe(true)
    expect(session.document.textures[0].pixels).toBe(texture.pixels)
    expect(session.canUndo).toBe(false)
    expect(session.canRedo).toBe(true)
    expect(session.redo()).toBe(true)
    expect(session.document.textures[0].pixels).toBe(applied)
  }, 30_000)

  it('defers and coalesces 4 MiB gesture frames into one undo step', () => {
    const { texture, session, coordinator } = setupLarge()
    session.begin()

    const frame1 = new Uint8Array(texture.pixels)
    frame1[20 * 4 + 3] = 255
    const frame2 = new Uint8Array(texture.pixels)
    frame2[21 * 4 + 3] = 255
    const frame3 = new Uint8Array(texture.pixels)
    frame3[22 * 4 + 3] = 255

    expect(coordinator.accept(largeFrame(frame1, 1))).toEqual({
      status: 'deferred',
      seq: 1,
    })
    expect(coordinator.accept(largeFrame(frame2, 2))).toEqual({
      status: 'deferred',
      seq: 2,
    })
    expect(coordinator.accept(largeFrame(frame3, 3))).toEqual({
      status: 'deferred',
      seq: 3,
    })
    // Lower sequences do not displace the newest pending snapshot.
    expect(coordinator.accept(largeFrame(frame1, 2))).toEqual({
      status: 'deferred',
      seq: 2,
    })
    expect(coordinator.hasPending()).toBe(true)
    expect(coordinator.settle()).toBeNull()
    expect(session.isEditing).toBe(true)

    // Gesture ends with no document emission; settle revalidates the newest.
    expect(session.commit()).toBe(false)
    const settled = coordinator.settle()
    expect(settled).toMatchObject({
      status: 'applied',
      seq: 3,
      changedBytes: 1,
      coalesced: true,
    })
    const applied = session.document.textures[0].pixels
    expect(applied[22 * 4 + 3]).toBe(255)
    expect(applied[20 * 4 + 3]).toBe(0)
    expect(applied[21 * 4 + 3]).toBe(0)
    expect(changedPixels(texture.pixels, applied)).toEqual({
      pixels: 1,
      bytes: 1,
    })
    expect(session.canUndo).toBe(true)

    // One undo step for the coalesced group; redo restores the exact buffer.
    expect(session.undo()).toBe(true)
    expect(session.document.textures[0].pixels).toBe(texture.pixels)
    expect(session.canUndo).toBe(false)
    expect(session.redo()).toBe(true)
    expect(session.document.textures[0].pixels).toBe(applied)
    expect(coordinator.observe()).toBeNull()
  }, 30_000)

  it('pauses on protected parts and locked shared-page policy at max cap', () => {
    const first = setupLarge()
    first.setProtectedParts(['part-wall'])
    const protectedPixels = new Uint8Array(first.texture.pixels)
    protectedPixels[4] = 9
    expect(
      first.coordinator.accept(largeFrame(protectedPixels, 1)),
    ).toEqual({ status: 'paused', reason: 'protected-part', seq: 1 })
    expect(first.coordinator.pausedReason).toBe('protected-part')
    expect(first.session.canUndo).toBe(false)
    expect(first.session.document.textures[0].pixels).toBe(first.texture.pixels)

    const second = setupLarge()
    second.setViewState(createPartViewState({ lockedPartIds: ['part-wall'] }))
    const lockedPixels = new Uint8Array(second.texture.pixels)
    lockedPixels[4] = 9
    expect(
      second.coordinator.accept(largeFrame(lockedPixels, 1)),
    ).toEqual({ status: 'paused', reason: 'protected-part', seq: 1 })
    expect(second.session.canUndo).toBe(false)
    expect(second.session.document.textures[0].pixels).toBe(
      second.texture.pixels,
    )
  }, 30_000)

  it('pauses on a local edit and on wrong-size frames without mutating pixels', () => {
    const { texture, session, coordinator } = setupLarge()
    const firstPixels = new Uint8Array(texture.pixels)
    firstPixels[4] = 77
    expect(coordinator.accept(largeFrame(firstPixels, 1))).toMatchObject({
      status: 'applied',
      seq: 1,
      changedBytes: 1,
    })

    const localPixels = new Uint8Array(session.document.textures[0].pixels)
    localPixels[4] = 222
    expect(
      session.apply(() =>
        replacePixels(session.document, LARGE_TEXTURE_ID, localPixels),
      ),
    ).toBe(true)
    const historyAfterLocal = session.canUndo

    const incoming = new Uint8Array(texture.pixels)
    incoming[8] = 88
    expect(coordinator.accept(largeFrame(incoming, 2))).toEqual({
      status: 'paused',
      reason: 'local-edit',
      seq: 2,
    })
    expect(session.document.textures[0].pixels).toBe(localPixels)
    expect(session.canUndo).toBe(historyAfterLocal)

    const wrong = setupLarge()
    const truncated = new Uint8Array(LARGE_BYTE_LENGTH - 4)
    expect(
      wrong.coordinator.accept(largeFrame(truncated, 1)),
    ).toEqual({ status: 'paused', reason: 'wrong-size', seq: 1 })
    expect(wrong.session.canUndo).toBe(false)
    expect(wrong.session.document.textures[0].pixels).toBe(
      wrong.texture.pixels,
    )

    const wrongDimensions = setupLarge()
    expect(
      wrongDimensions.coordinator.accept({
        seq: 1,
        width: LARGE_WIDTH - 1,
        height: LARGE_HEIGHT,
        pixels: new Uint8Array(wrongDimensions.texture.pixels),
      }),
    ).toEqual({ status: 'paused', reason: 'wrong-size', seq: 1 })
    expect(wrongDimensions.session.canUndo).toBe(false)
  }, 30_000)

  it('accounts for retained immutable buffers and measures ArrayBuffer/heap memory', () => {
    const gc = deterministicGc()
    runGc(gc)
    const beforeSetup = memorySnapshot()

    const { texture, session, coordinator } = setupLarge()
    runGc(gc)
    const afterLinkBaseline = memorySnapshot()

    const snapshots: ProjectDocument[] = [session.document]
    for (let step = 1; step <= 4; step += 1) {
      const result = applyLargeStep(coordinator, session, step)
      expect(result).toMatchObject({
        status: 'applied',
        seq: step,
        changedBytes: 1,
      })
      snapshots.push(session.document)
    }

    const unique = new Map<Uint8Array, number>()
    for (const snapshot of snapshots) {
      for (const record of snapshot.textures) {
        unique.set(record.pixels, record.pixels.byteLength)
      }
    }
    const retainedBytes = [...unique.values()].reduce(
      (total, bytes) => total + bytes,
      0,
    )
    const expectedRetainedBytes = 5 * LARGE_BYTE_LENGTH
    expect(unique.size).toBe(5)
    expect(retainedBytes).toBe(expectedRetainedBytes)
    expect(retainedBytes).toBe(20_971_520)
    expect(texture.width * texture.height * 4).toBe(PROTOCOL_MAX_PIXEL_BYTES)

    runGc(gc)
    const afterFourAppliedSteps = memorySnapshot()
    const deltaFromBeforeSetup = memoryDelta(beforeSetup, afterFourAppliedSteps)
    const deltaBaselineToRetained = memoryDelta(
      afterLinkBaseline,
      afterFourAppliedSteps,
    )

    const measurement = {
      ok: true,
      generatedAt: new Date().toISOString(),
      node: process.version,
      platform: process.platform,
      architecture: process.arch,
      texture: {
        width: LARGE_WIDTH,
        height: LARGE_HEIGHT,
        byteLength: LARGE_BYTE_LENGTH,
        protocolMaxPixelBytes: PROTOCOL_MAX_PIXEL_BYTES,
      },
      steps: 4,
      retainedAccounting: {
        uniqueSnapshotBuffers: unique.size,
        retainedBytes,
        expectedRetainedBytes,
        formula: '5 buffers x 4,194,304 B (seed + 4 applied undo steps)',
        coordinatorBaselineCloneBytes: LARGE_BYTE_LENGTH,
        totalAccountingBuffersWithCoordinatorBaseline: 6,
        totalAccountingBytesWithCoordinatorBaseline: 6 * LARGE_BYTE_LENGTH,
      },
      gc: {
        available: gc !== null,
        method:
          "v8.setFlagsFromString('--expose_gc'); vm.runInNewContext('gc')()",
        passesPerSample: 3,
      },
      memory: {
        beforeSetup,
        afterLinkBaseline,
        afterFourAppliedSteps,
        deltaBaselineToRetained,
        deltaBeforeSetupToRetained: deltaFromBeforeSetup,
        expectedAppliedDeltaArrayBuffers: 4 * LARGE_BYTE_LENGTH,
      },
      method:
        "process.memoryUsage() sampled after 3 deterministic GC passes; test retains 5 full-document snapshots (seed + 4 applied steps) plus coordinator's immutable baseline clone.",
      limitations:
        "process.memoryUsage() is process-wide in the Vitest Node worker; heapUsed includes engine and test-runner overhead, arrayBuffers reports ArrayBuffer backing stores, and RSS includes allocator retention. This is a measurement, not a production heap profile.",
    }

    const evidencePath = process.env.LOWPOLY_ASEPRITE_LARGE_HEAP_EVIDENCE
    if (evidencePath !== undefined && evidencePath !== '') {
      const resolved = path.resolve(process.cwd(), evidencePath)
      mkdirSync(path.dirname(resolved), { recursive: true })
      writeFileSync(resolved, `${JSON.stringify(measurement, null, 2)}\n`)
    }

    expect(measurement.retainedAccounting.retainedBytes).toBe(20_971_520)
    expect(measurement.memory.expectedAppliedDeltaArrayBuffers).toBe(
      16_777_216,
    )
    if (gc !== null) {
      // Four new immutable 4 MiB pixel buffers are retained; the coordinator's
      // baseline clone was already present at the baseline sample. Tolerant to
      // adjacent engine/worker allocations in the process-wide counter.
      expect(deltaBaselineToRetained.arrayBuffers).toBeGreaterThan(
        3 * LARGE_BYTE_LENGTH,
      )
      expect(deltaBaselineToRetained.arrayBuffers).toBeLessThan(
        7 * LARGE_BYTE_LENGTH,
      )
      expect(deltaFromBeforeSetup.arrayBuffers).toBeGreaterThan(
        3 * LARGE_BYTE_LENGTH,
      )
    }
  }, 30_000)
})
