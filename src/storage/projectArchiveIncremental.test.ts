import { encode as encodePng } from 'fast-png'
import { unzipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import type { ProjectDocument, TextureRecord } from '../editor/document'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from './projectArchive'
import {
  ProjectArchiveIncrementalEncoder,
  type ProjectArchiveIncrementalEncodeContext,
} from './projectArchiveIncremental'
import type {
  EncodeProjectArchiveIncrementalRequest,
} from './projectArchiveIncrementalProtocol'
import { IncrementalArchiveWorkerState } from './projectArchiveIncrementalWorker'
import { FakeIncrementalArchiveWorker } from './projectArchiveIncremental.testSupport'
import { createSampleDocument } from '../editor/document.fixtures'
import {
  ProjectArchiveEncodeCancelledError,
  type ProjectArchiveEncodeMetrics,
} from './projectArchiveWorker'
import { serializeProjectManifest } from './projectManifest'

function decodeBase64(text: string): Uint8Array {
  const binary = atob(text)
  return Uint8Array.from(binary, (character) => character.charCodeAt(0))
}

function texturedDocument(): ProjectDocument {
  const base = createSampleDocument()
  const normalSource = encodePng({
    width: 2,
    height: 2,
    data: Uint8Array.of(
      128, 128, 255,
      128, 128, 255,
      128, 128, 255,
      128, 128, 255,
    ),
    channels: 3,
    depth: 8,
  })
  const heightSource = encodePng({
    width: 2,
    height: 2,
    data: Uint8Array.of(16, 32, 48, 64),
    channels: 1,
    depth: 8,
  })
  const textures: TextureRecord[] = [
    {
      ...base.textures[0]!,
      normalMap: {
        kind: 'png',
        enabled: true,
        strength: 1.25,
        sourceBytes: normalSource,
        width: 2,
        height: 2,
      },
    },
    {
      id: 'texture-page-2',
      ownerPartId: 'part-wall',
      width: 2,
      height: 2,
      pixels: Uint8Array.of(
        1, 2, 3, 255,
        4, 5, 6, 255,
        7, 8, 9, 255,
        10, 11, 12, 255,
      ),
      normalMap: {
        kind: 'height',
        enabled: true,
        strength: 2,
        sourceBytes: heightSource,
        width: 2,
        height: 2,
      },
    },
    {
      id: 'texture-page-3',
      ownerPartId: 'part-wall',
      width: 2,
      height: 2,
      pixels: Uint8Array.of(
        20, 21, 22, 255,
        23, 24, 25, 255,
        26, 27, 28, 255,
        29, 30, 31, 255,
      ),
    },
  ]
  return { ...base, textures }
}

function withName(
  document: ProjectDocument,
  name: string,
): ProjectDocument {
  return { ...document, name }
}

function withPixels(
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

function withNormalSource(
  document: ProjectDocument,
  textureId: string,
  sourceBytes: Uint8Array,
  kind?: 'png' | 'height',
): ProjectDocument {
  return {
    ...document,
    textures: document.textures.map((texture) =>
      texture.id === textureId && texture.normalMap !== undefined
        ? {
            ...texture,
            normalMap: {
              ...texture.normalMap,
              ...(kind !== undefined ? { kind } : {}),
              sourceBytes,
            },
          }
        : texture,
    ),
  }
}

function withoutTexture(
  document: ProjectDocument,
  textureId: string,
): ProjectDocument {
  return {
    ...document,
    textures: document.textures.filter((texture) => texture.id !== textureId),
  }
}

function withTexture(
  document: ProjectDocument,
  texture: TextureRecord,
): ProjectDocument {
  return {
    ...document,
    textures: [...document.textures, texture],
  }
}

function expectCanonical(
  document: ProjectDocument,
  bytes: Uint8Array,
): void {
  // fflate's default ZIP entries embed the current time, so compare every
  // entry's exact bytes plus the decoded document/manifest rather than the
  // wrapper's mtime headers.
  const canonical = encodeProjectArchive(document)
  const actualEntries = unzipSync(bytes)
  const expectedEntries = unzipSync(canonical)
  expect(Object.keys(actualEntries)).toEqual(Object.keys(expectedEntries))
  for (const path of Object.keys(expectedEntries)) {
    expect(actualEntries[path], path).toEqual(expectedEntries[path])
  }
  const decoded = decodeProjectArchive(bytes)
  expect(decoded).toEqual(decodeProjectArchive(canonical))
  expect(serializeProjectManifest(decoded)).toEqual(
    serializeProjectManifest(document),
  )
}

function harness(options: {
  cacheBudgetBytes?: number
  output?: 'bytes' | 'base64'
  timeoutMs?: number
  factory?: () => FakeIncrementalArchiveWorker
} = {}) {
  const workers: FakeIncrementalArchiveWorker[] = []
  let calls = 0
  const encoder = new ProjectArchiveIncrementalEncoder({
    workerFactory: () => {
      calls += 1
      const worker =
        options.factory?.() ??
        new FakeIncrementalArchiveWorker({
          ...(options.cacheBudgetBytes !== undefined
            ? { cacheBudgetBytes: options.cacheBudgetBytes }
            : {}),
        })
      workers.push(worker)
      return worker
    },
    output: options.output ?? 'base64',
    ...(options.cacheBudgetBytes !== undefined
      ? { cacheBudgetBytes: options.cacheBudgetBytes }
      : {}),
    ...(options.timeoutMs !== undefined
      ? { timeoutMs: options.timeoutMs }
      : {}),
  })
  return {
    encoder,
    workers,
    factoryCalls: () => calls,
    worker: (): FakeIncrementalArchiveWorker => workers[workers.length - 1]!,
  }
}

async function encodeDocument(
  encoder: ProjectArchiveIncrementalEncoder,
  document: ProjectDocument,
  options: {
    generation?: number
    lifecycleGeneration?: number
  } = {},
): Promise<{
  bytes: Uint8Array
  raw: Uint8Array | string
  metrics: ProjectArchiveEncodeMetrics | undefined
}> {
  let metrics: ProjectArchiveEncodeMetrics | undefined
  const context: ProjectArchiveIncrementalEncodeContext = {
    generation: options.generation ?? 0,
    lifecycleGeneration: options.lifecycleGeneration ?? 0,
    onMetrics: (measured) => {
      metrics = measured
    },
  }
  const handle = encoder.encode(document, context)
  const raw = await handle.promise
  return {
    bytes: typeof raw === 'string' ? decodeBase64(raw) : raw,
    raw,
    metrics,
  }
}

function textureTokens(
  request: EncodeProjectArchiveIncrementalRequest,
): Array<{ color: string; normal?: string }> {
  return request.textures.map((texture) => ({
    color: texture.color.token,
    ...(texture.normal !== undefined ? { normal: texture.normal.token } : {}),
  }))
}

function manualRequest(
  document: ProjectDocument,
  options: {
    generation?: string
    requestId?: number
    tokens?: Array<{ color: string; normal?: string }>
    includeBytes?: boolean
    removals?: string[]
    budget?: number
    output?: 'bytes' | 'base64'
  } = {},
): EncodeProjectArchiveIncrementalRequest {
  const tokens =
    options.tokens ??
    document.textures.map((texture, index) => ({
      color: `t-c-${index}`,
      ...(texture.normalMap !== undefined
        ? { normal: `t-n-${index}` }
        : {}),
    }))
  const includeBytes = options.includeBytes ?? true
  return {
    type: 'encode-project-archive-incremental',
    requestId: options.requestId ?? 1,
    generation: options.generation ?? 'generation-1',
    document,
    textures: document.textures.map((texture, index) => ({
      id: texture.id,
      color: {
        token: tokens[index]!.color,
        ...(includeBytes ? { bytes: texture.pixels.slice() } : {}),
      },
      ...(texture.normalMap !== undefined
        ? {
            normal: {
              token: tokens[index]!.normal!,
              kind: texture.normalMap.kind,
              ...(includeBytes
                ? { bytes: texture.normalMap.sourceBytes.slice() }
                : {}),
            },
          }
        : {}),
    })),
    removals: options.removals ?? [],
    ...(options.budget !== undefined ? { cacheBudgetBytes: options.budget } : {}),
    output: options.output ?? 'base64',
  }
}

describe('incremental archive encoder (A16)', () => {
  it('seeds all entries then sends no unchanged buffers or PNG encodes on a warm rename', async () => {
    const document = texturedDocument()
    const h = harness()
    const seed = await encodeDocument(h.encoder, document)
    expectCanonical(document, seed.bytes)
    expect(h.factoryCalls()).toBe(1)
    expect(h.workers).toHaveLength(1)
    expect(h.worker().terminated).toBe(0)
    expect(h.worker().requests).toHaveLength(1)
    const seedRequest = h.worker().requests[0]!
    expect(h.worker().transfers[0]).toHaveLength(5)
    expect(seedRequest.textures).toHaveLength(3)
    expect(seedRequest.textures[0]!.color.bytes).toBeInstanceOf(Uint8Array)
    expect(seedRequest.textures[0]!.normal?.bytes).toBeInstanceOf(Uint8Array)
    expect(seed.metrics?.archivePngEncodes).toBe(3)
    expect(seed.metrics?.archiveReusedEntries).toBe(0)
    expect(seed.metrics?.archiveRetainedBytes).toBeGreaterThan(0)
    expect(seed.metrics?.archiveCacheBudgetBytes).toBe(
      8 * 1024 * 1024,
    )
    expect(seed.metrics?.archiveReseeded).toBe(false)
    expect(seed.metrics?.archiveManifestMs).toBeGreaterThanOrEqual(0)
    expect(seed.metrics?.archiveZipMs).toBeGreaterThanOrEqual(0)
    expect(seed.metrics?.archiveBase64Ms).toBeGreaterThanOrEqual(0)

    const renamed = withName(document, 'Renamed warm recovery')
    const warm = await encodeDocument(h.encoder, renamed)
    expectCanonical(renamed, warm.bytes)
    expect(h.factoryCalls()).toBe(1)
    expect(h.workers).toHaveLength(1)
    const warmRequest = h.worker().requests[1]!
    expect(h.worker().transfers[1]).toEqual([])
    expect(textureTokens(warmRequest)).toEqual(
      textureTokens(seedRequest),
    )
    for (const reference of warmRequest.textures) {
      expect(reference.color.bytes).toBeUndefined()
      if (reference.normal !== undefined) {
        expect(reference.normal.bytes).toBeUndefined()
      }
    }
    expect(warmRequest.removals).toEqual([])
    // Stripped metadata document sends no unchanged pixel/normal buffers.
    for (const texture of warmRequest.document.textures) {
      expect(texture.pixels.byteLength).toBe(0)
      if (texture.normalMap !== undefined) {
        expect(texture.normalMap.sourceBytes.byteLength).toBe(0)
      }
    }
    expect(warm.metrics?.archivePngEncodes).toBe(0)
    expect(warm.metrics?.archiveReusedEntries).toBe(5)
    expect(warm.metrics?.inputBufferBytes).toBe(0)
    expect(warm.metrics?.archiveReseeded).toBe(false)
  })

  it('invalidates only the affected page on an isolated paint edit', async () => {
    const document = texturedDocument()
    const h = harness()
    await encodeDocument(h.encoder, document)
    const paintedPixels = Uint8Array.of(
      200, 10, 20, 255,
      30, 40, 50, 255,
      60, 70, 80, 255,
      90, 100, 110, 255,
    )
    const painted = withPixels(document, 'texture-page-2', paintedPixels)
    const edited = await encodeDocument(h.encoder, painted)
    expectCanonical(painted, edited.bytes)
    const request = h.worker().requests[1]!
    expect(h.worker().transfers[1]).toHaveLength(1)
    const page2 = request.textures.find(
      (texture) => texture.id === 'texture-page-2',
    )!
    expect(page2.color.bytes).toEqual(paintedPixels)
    expect(page2.normal?.bytes).toBeUndefined()
    for (const reference of request.textures) {
      if (reference.id === 'texture-page-2') continue
      expect(reference.color.bytes).toBeUndefined()
      if (reference.normal !== undefined) {
        expect(reference.normal.bytes).toBeUndefined()
      }
    }
    expect(edited.metrics?.archivePngEncodes).toBe(1)
    expect(edited.metrics?.archiveReusedEntries).toBe(4)
    expect(edited.metrics?.inputBufferBytes).toBe(paintedPixels.byteLength)
  })

  it('invalidates normal and height entries when their bytes or kind change', async () => {
    const document = texturedDocument()
    const h = harness()
    await encodeDocument(h.encoder, document)

    const nextNormal = encodePng({
      width: 2,
      height: 2,
      data: Uint8Array.of(
        255, 0, 0,
        255, 0, 0,
        255, 0, 0,
        255, 0, 0,
      ),
      channels: 3,
      depth: 8,
    })
    const changedNormal = withNormalSource(
      document,
      'texture-sign',
      nextNormal,
    )
    const normalResult = await encodeDocument(h.encoder, changedNormal)
    expectCanonical(changedNormal, normalResult.bytes)
    const normalRequest = h.worker().requests[1]!
    expect(h.worker().transfers[1]).toHaveLength(1)
    const signRef = normalRequest.textures.find(
      (texture) => texture.id === 'texture-sign',
    )!
    expect(signRef.color.bytes).toBeUndefined()
    expect(signRef.normal?.bytes).toEqual(nextNormal)
    expect(normalResult.metrics?.archivePngEncodes).toBe(0)
    expect(normalResult.metrics?.archiveReusedEntries).toBe(4)

    const nextHeight = encodePng({
      width: 2,
      height: 2,
      data: Uint8Array.of(200, 100, 50, 25),
      channels: 1,
      depth: 8,
    })
    const changedHeight = withNormalSource(
      changedNormal,
      'texture-page-2',
      nextHeight,
    )
    const heightResult = await encodeDocument(h.encoder, changedHeight)
    expectCanonical(changedHeight, heightResult.bytes)
    const heightRequest = h.worker().requests[2]!
    expect(h.worker().transfers[2]).toHaveLength(1)
    const page2Ref = heightRequest.textures.find(
      (texture) => texture.id === 'texture-page-2',
    )!
    expect(page2Ref.color.bytes).toBeUndefined()
    expect(page2Ref.normal?.bytes).toEqual(nextHeight)
    expect(heightResult.metrics?.archivePngEncodes).toBe(0)
    expect(heightResult.metrics?.archiveReusedEntries).toBe(4)

    const heightAsKindSource = encodePng({
      width: 2,
      height: 2,
      data: Uint8Array.of(128, 64, 32, 16),
      channels: 1,
      depth: 8,
    })
    const changedKind = withNormalSource(
      changedHeight,
      'texture-sign',
      heightAsKindSource,
      'height',
    )
    const kindResult = await encodeDocument(h.encoder, changedKind)
    expectCanonical(changedKind, kindResult.bytes)
    expect(h.worker().transfers[3]).toHaveLength(1)
    expect(kindResult.metrics?.archivePngEncodes).toBe(0)
  })

  it('sends removal lists and safely re-encodes reinserted or undone pages', async () => {
    const document = texturedDocument()
    const page3 = document.textures.find(
      (texture) => texture.id === 'texture-page-3',
    )!
    const h = harness()
    const seed = await encodeDocument(h.encoder, document)
    const seedTokens = textureTokens(h.worker().requests[0]!)

    const removed = withoutTexture(document, 'texture-page-3')
    const afterRemove = await encodeDocument(h.encoder, removed)
    expectCanonical(removed, afterRemove.bytes)
    const removeRequest = h.worker().requests[1]!
    expect(removeRequest.removals).toEqual([
      seedTokens[2]!.color,
    ])
    expect(h.worker().transfers[1]).toEqual([])
    expect(afterRemove.metrics?.archivePngEncodes).toBe(0)
    expect(afterRemove.metrics?.archiveReusedEntries).toBe(4)
    expect(h.worker().state.retainedTokens).not.toContain(
      seedTokens[2]!.color,
    )

    const reinsertedDoc = withTexture(removed, page3)
    const afterReinsert = await encodeDocument(h.encoder, reinsertedDoc)
    expectCanonical(reinsertedDoc, afterReinsert.bytes)
    expect(h.worker().transfers[2]).toHaveLength(1)
    const reinsertRequest = h.worker().requests[2]!
    const page3Ref = reinsertRequest.textures.find(
      (texture) => texture.id === 'texture-page-3',
    )!
    expect(page3Ref.color.bytes).toEqual(page3.pixels)
    expect(page3Ref.color.token).not.toBe(seedTokens[2]!.color)
    expect(afterReinsert.metrics?.archivePngEncodes).toBe(1)
    expect(seed.bytes).not.toEqual(afterRemove.bytes)

    // Undo of a rename (same immutable texture refs) reuses all entries.
    const renamed = withName(reinsertedDoc, 'Renamed before undo')
    const afterRename = await encodeDocument(h.encoder, renamed)
    expectCanonical(renamed, afterRename.bytes)
    const afterUndoRename = await encodeDocument(h.encoder, reinsertedDoc)
    expectCanonical(reinsertedDoc, afterUndoRename.bytes)
    expect(h.worker().transfers[4]).toEqual([])
    expect(afterUndoRename.metrics?.archivePngEncodes).toBe(0)

    // Undo of an isolated paint edit re-encodes only the affected old page.
    const paintedPixels = Uint8Array.of(
      250, 1, 2, 255,
      3, 4, 5, 255,
      6, 7, 8, 255,
      9, 10, 11, 255,
    )
    const painted = withPixels(
      reinsertedDoc,
      'texture-page-3',
      paintedPixels,
    )
    await encodeDocument(h.encoder, painted)
    const afterUndoPaint = await encodeDocument(h.encoder, reinsertedDoc)
    expectCanonical(reinsertedDoc, afterUndoPaint.bytes)
    const undoRequest = h.worker().requests[6]!
    expect(h.worker().transfers[6]).toHaveLength(1)
    const undonePage = undoRequest.textures.find(
      (texture) => texture.id === 'texture-page-3',
    )!
    expect(undonePage.color.bytes).toEqual(page3.pixels)
    expect(afterUndoPaint.metrics?.archivePngEncodes).toBe(1)
    expect(afterUndoPaint.metrics?.archiveReusedEntries).toBe(4)
  })

  it('prevents cross-project/same-id reuse with generation tokens and reset', async () => {
    const document = texturedDocument()
    const h = harness()
    const first = await encodeDocument(h.encoder, document)
    const firstTokens = textureTokens(h.worker().requests[0]!)
    expectCanonical(document, first.bytes)

    const replacement = {
      ...document,
      id: 'project-replacement',
      name: 'Replacement same texture ids',
    }
    h.encoder.reset()
    expect(h.workers[0]!.terminated).toBe(1)
    const afterReset = await encodeDocument(h.encoder, replacement)
    expectCanonical(replacement, afterReset.bytes)
    expect(h.workers).toHaveLength(2)
    expect(h.workers[0]!.terminated).toBe(1)
    expect(h.worker().transfers[0]).toHaveLength(5)
    expect(afterReset.metrics?.archivePngEncodes).toBe(3)
    expect(textureTokens(h.worker().requests[0]!)).not.toEqual(firstTokens)

    // Generation change without reset drops old tokens and reseeds.
    const nextGeneration = await encodeDocument(
      h.encoder,
      withName(replacement, 'Next project generation'),
      { generation: 4, lifecycleGeneration: 2 },
    )
    expectCanonical(
      withName(replacement, 'Next project generation'),
      nextGeneration.bytes,
    )
    expect(h.worker().transfers[1]).toHaveLength(5)
    expect(nextGeneration.metrics?.archivePngEncodes).toBe(3)
    expect(h.worker().requests[1]!.generation).toBe('2:4')
  })

  it('reseed on cache miss, reset, eviction and worker restart reproduces the full encode', async () => {
    const document = texturedDocument()
    const h = harness()
    await encodeDocument(h.encoder, document)

    // Same worker loses its cache: incremental request misses, client reseeds.
    h.worker().loseCache()
    const cacheMissDoc = withName(document, 'After cache miss')
    const afterMiss = await encodeDocument(h.encoder, cacheMissDoc)
    expectCanonical(cacheMissDoc, afterMiss.bytes)
    expect(h.worker().requests).toHaveLength(3)
    const missRequest = h.worker().requests[1]!
    const reseedRequest = h.worker().requests[2]!
    expect(
      missRequest.textures.every(
        (texture) => texture.color.bytes === undefined,
      ),
    ).toBe(true)
    expect(
      reseedRequest.textures.every(
        (texture) => texture.color.bytes instanceof Uint8Array,
      ),
    ).toBe(true)
    expect(h.worker().transfers[2]).toHaveLength(5)
    expect(afterMiss.metrics?.archiveReseeded).toBe(true)
    expect(afterMiss.metrics?.archivePngEncodes).toBe(3)
    expect(afterMiss.metrics?.archiveReusedEntries).toBe(0)
    expect(afterMiss.metrics?.inputBufferBytes).toBeGreaterThan(0)
    // Reseed's new token set is acknowledged again for the next warm save.
    const warmAgain = await encodeDocument(
      h.encoder,
      withName(cacheMissDoc, 'After reseed warm'),
    )
    expectCanonical(withName(cacheMissDoc, 'After reseed warm'), warmAgain.bytes)
    expect(h.worker().transfers[3]).toEqual([])
    expect(warmAgain.metrics?.archivePngEncodes).toBe(0)

    // Explicit reset terminates the persistent worker and reseeds fresh.
    h.encoder.reset()
    expect(h.worker().terminated).toBe(1)
    expect(h.encoder.hasWorker).toBe(false)
    const afterReset = await encodeDocument(h.encoder, document)
    expectCanonical(document, afterReset.bytes)
    expect(h.workers).toHaveLength(2)
    expect(h.worker().transfers[0]).toHaveLength(5)
    expect(afterReset.metrics?.archivePngEncodes).toBe(3)

    // Eviction by documented byte budget: retained bytes stay <= budget and
    // entries are evicted; the next save safely re-sends changed/all buffers.
    const eviction = harness({ cacheBudgetBytes: 0 })
    const seed = await encodeDocument(eviction.encoder, document)
    expectCanonical(document, seed.bytes)
    expect(seed.metrics?.archiveRetainedBytes).toBe(0)
    expect(seed.metrics?.archiveEvictedEntries).toBe(5)
    const afterEviction = await encodeDocument(
      eviction.encoder,
      withName(document, 'After eviction'),
    )
    expectCanonical(withName(document, 'After eviction'), afterEviction.bytes)
    expect(eviction.worker().transfers[1]).toHaveLength(5)
    expect(afterEviction.metrics?.archivePngEncodes).toBe(3)
    expect(afterEviction.metrics?.archiveRetainedBytes).toBe(0)
    expect(afterEviction.metrics?.archiveCacheBudgetBytes).toBe(0)
  })

  it('keeps LRU eviction within the worker budget and reports misses', () => {
    const document = texturedDocument()
    const state = new IncrementalArchiveWorkerState()
    const seed = state.handle(
      manualRequest(document, {
        requestId: 1,
        budget: 1024 * 1024,
      }),
    )
    expect(seed.response.ok).toBe(true)
    if (!seed.response.ok) throw new Error('expected seed success')
    expect(seed.response.retainedBytes).toBeGreaterThan(0)
    const tokens = textureTokens(manualRequest(document))
    const retainedBefore = new Set(seed.response.retainedTokens)
    expect(retainedBefore.size).toBe(5)

    const budgeted = state.handle(
      manualRequest(document, {
        requestId: 2,
        tokens,
        includeBytes: false,
        budget: 0,
      }),
    )
    expect(budgeted.response.ok).toBe(true)
    if (!budgeted.response.ok) throw new Error('expected budgeted success')
    expect(budgeted.response.retainedBytes).toBeLessThanOrEqual(0)
    expect(budgeted.response.retainedTokens).toEqual([])
    expect(budgeted.response.evictedTokens).toHaveLength(5)

    const miss = state.handle(
      manualRequest(document, {
        requestId: 3,
        tokens,
        includeBytes: false,
        budget: 0,
      }),
    )
    expect(miss.response.ok).toBe(false)
    if (miss.response.ok) throw new Error('expected cache miss')
    expect(miss.response.cacheMiss?.sort()).toEqual(
      tokens.flatMap((token) =>
        token.normal !== undefined
          ? [token.color, token.normal]
          : [token.color],
      ).sort(),
    )
  })

  it('treats a cached token whose archive path changed as a miss, not reuse', () => {
    const document = texturedDocument()
    const state = new IncrementalArchiveWorkerState()
    const seed = state.handle(manualRequest(document, { requestId: 1 }))
    expect(seed.response.ok).toBe(true)
    const tokens = textureTokens(manualRequest(document))
    const renamedPage = {
      ...document,
      textures: document.textures.map((texture) =>
        texture.id === 'texture-page-3'
          ? { ...texture, id: 'texture-page-3-renamed' }
          : texture,
      ),
    }
    const miss = state.handle(
      manualRequest(renamedPage, {
        requestId: 2,
        generation: 'generation-1',
        tokens,
        includeBytes: false,
      }),
    )
    expect(miss.response.ok).toBe(false)
    if (miss.response.ok) throw new Error('expected cache miss')
    expect(miss.response.cacheMiss).toContain(tokens[2]!.color)

    const replaced = state.handle(
      manualRequest(renamedPage, {
        requestId: 3,
        generation: 'generation-1',
        tokens,
        includeBytes: true,
      }),
    )
    expect(replaced.response.ok).toBe(true)
    const reused = state.handle(
      manualRequest(renamedPage, {
        requestId: 4,
        generation: 'generation-1',
        tokens,
        includeBytes: false,
      }),
    )
    expect(reused.response.ok).toBe(true)
    if (!reused.response.ok) throw new Error('expected reuse')
    expect(reused.response.pngEncodes).toBe(0)
  })

  it('ignores stale/out-of-order worker replies and cancellation never resolves', async () => {
    const document = texturedDocument()
    const h = harness({ output: 'bytes' })
    await encodeDocument(h.encoder, document)
    const worker = h.worker()
    worker.mode = 'deferred'

    const docA = withName(document, 'Out of order A')
    const docB = withName(document, 'Out of order B')
    const handleA = h.encoder.encode(docA, {
      generation: 0,
      lifecycleGeneration: 0,
    })
    const handleB = h.encoder.encode(docB, {
      generation: 0,
      lifecycleGeneration: 0,
    })
    expect(worker.pending).toHaveLength(2)
    const requestB = worker.pending[1]!
    const requestA = worker.pending[0]!
    // Reply to the second request first; both must settle with their own bytes.
    expect(worker.release(requestB.requestId)).toBe(true)
    const bytesB = await handleB.promise
    expectCanonical(docB, bytesB as Uint8Array)
    expect(worker.release(requestA.requestId)).toBe(true)
    const bytesA = await handleA.promise
    expectCanonical(docA, bytesA as Uint8Array)

    // A canceled request's late reply is ignored; the next request succeeds.
    const docC = withName(document, 'Canceled request')
    const canceled = h.encoder.encode(docC, {
      generation: 0,
      lifecycleGeneration: 0,
    })
    expect(worker.pending).toHaveLength(1)
    const canceledRequest = worker.pending[0]!
    canceled.cancel()
    const canceledError = await canceled.promise.catch(
      (error: unknown) => error,
    )
    expect(canceledError).toBeInstanceOf(ProjectArchiveEncodeCancelledError)

    const docD = withName(document, 'After canceled request')
    const handleD = h.encoder.encode(docD, {
      generation: 0,
      lifecycleGeneration: 0,
    })
    expect(worker.pending).toHaveLength(2)
    // Emit the canceled request's valid response while D is still pending.
    worker.reply(canceledRequest)
    // Emit an unknown-requestId valid response too; both are ignored.
    worker.emitMalformed({
      type: 'encode-project-archive-incremental-result',
      requestId: 999999,
      ok: true,
    })
    const requestD = worker.pending[1]!
    expect(worker.release(requestD.requestId)).toBe(true)
    const bytesD = await handleD.promise
    expectCanonical(docD, bytesD as Uint8Array)
  })

  it('falls back to A5 canonical/full encode on unsupported worker and worker errors', async () => {
    // Unsupported host (no Worker in Node): A5 canonical fallback contract.
    const unsupported = new ProjectArchiveIncrementalEncoder({
      output: 'bytes',
    })
    const document = texturedDocument()
    const unsupportedResult = await encodeDocument(unsupported, document)
    expectCanonical(document, unsupportedResult.bytes)
    expect(unsupportedResult.metrics?.archiveIncrementalFallback).toBe(true)

    // Persistent worker error: terminate it and use a fresh A5 full encode.
    let calls = 0
    const workers: FakeIncrementalArchiveWorker[] = []
    const encoder = new ProjectArchiveIncrementalEncoder({
      workerFactory: () => {
        calls += 1
        const worker = new FakeIncrementalArchiveWorker()
        if (calls === 1) worker.mode = 'error'
        workers.push(worker)
        return worker
      },
      output: 'base64',
    })
    const fallback = await encodeDocument(encoder, document)
    expectCanonical(document, fallback.bytes)
    expect(calls).toBe(2)
    expect(workers[0]!.terminated).toBe(1)
    expect(workers[1]!.encodeRequests).toHaveLength(1)
    expect(fallback.metrics?.archiveIncrementalFallback).toBe(true)
    // After the fallback, recovery reseeds a fresh persistent worker.
    const next = await encodeDocument(
      encoder,
      withName(document, 'After error fallback'),
    )
    expectCanonical(withName(document, 'After error fallback'), next.bytes)
    expect(calls).toBe(3)
    expect(next.metrics?.archiveIncrementalFallback).toBeUndefined()
  })

  it('rejects malformed incremental requests and canonical validation errors safely', async () => {
    const state = new IncrementalArchiveWorkerState()
    for (const request of [
      null,
      { type: 'other' },
      {
        type: 'encode-project-archive-incremental',
        requestId: 9,
        generation: 'g',
        document: createSampleDocument(),
        textures: [],
        removals: [],
      },
    ]) {
      const { response, transfer } = state.handle(
        request as unknown as EncodeProjectArchiveIncrementalRequest,
      )
      expect(response.ok).toBe(false)
      if (!response.ok) {
        expect(response.error.message).toContain('Malformed')
      }
      expect(transfer).toEqual([])
    }

    const h = harness()
    const invalid = { ...texturedDocument(), name: '' }
    const error = await encodeDocument(h.encoder, invalid).catch(
      (caught: unknown) => caught,
    )
    expect(error).not.toBeInstanceOf(Uint8Array)
    const canonicalError = (() => {
      try {
        encodeProjectArchive(invalid)
        return null
      } catch (caught) {
        return caught as Error
      }
    })()
    expect((error as Error).message).toBe(canonicalError?.message)
    expect((error as Error).name).toBe(
      canonicalError?.name ?? 'ProjectDocumentValidationError',
    )

    // Malformed worker response falls back to A5 full encode.
    let calls = 0
    const workers: FakeIncrementalArchiveWorker[] = []
    const encoder = new ProjectArchiveIncrementalEncoder({
      workerFactory: () => {
        calls += 1
        const worker = new FakeIncrementalArchiveWorker()
        if (calls === 1) worker.mode = 'malformed'
        workers.push(worker)
        return worker
      },
      output: 'base64',
    })
    const recovered = await encodeDocument(encoder, texturedDocument())
    expectCanonical(texturedDocument(), recovered.bytes)
    expect(calls).toBe(2)
    expect(workers[1]!.encodeRequests).toHaveLength(1)
    expect(recovered.metrics?.archiveIncrementalFallback).toBe(true)
  })
})
