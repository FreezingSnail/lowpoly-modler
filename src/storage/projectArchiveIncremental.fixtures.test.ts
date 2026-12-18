import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { decode as decodePng } from 'fast-png'
import { unzipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import type { ProjectDocument } from '../editor/document'
import { decodeProjectArchive, encodeProjectArchive } from './projectArchive'
import {
  ProjectArchiveIncrementalEncoder,
} from './projectArchiveIncremental'
import { FakeIncrementalArchiveWorker } from './projectArchiveIncremental.testSupport'
import type { ProjectArchiveEncodeMetrics } from './projectArchiveWorker'

const COLONY_PATH = fileURLToPath(
  new URL(
    '../../docs/planning/2026-12-13-meridian-viewport-performance/research/meridian-colony.lowpoly',
    import.meta.url,
  ),
)
const COLONY_SHA256 =
  '729141761263f77237eadf614e609119c01967786ccc990d90c90fb2b4a0a028'
const GARDEN_PATH = fileURLToPath(
  new URL(
    '../../example/hadal-garden/Hadal-Garden-Optimized.lowpoly',
    import.meta.url,
  ),
)
const GARDEN_SHA256 =
  '6417e164b265f63a87e7a6dc382782596a9d749222b5656adb0569390d4d2ffc'

function decodeBase64(text: string): Uint8Array {
  const binary = atob(text)
  return Uint8Array.from(binary, (character) => character.charCodeAt(0))
}

function fixtureProfile(fixturePath: string, expectedSha: string): {
  bytes: Uint8Array
  document: ProjectDocument
} {
  const bytes = readFileSync(fixturePath)
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(expectedSha)
  return {
    bytes: new Uint8Array(bytes),
    document: decodeProjectArchive(new Uint8Array(bytes)),
  }
}

function round(value: number | undefined): number | null {
  return value === undefined || !Number.isFinite(value)
    ? null
    : Math.round(value * 1000) / 1000
}

function summary(
  label: string,
  metrics: ProjectArchiveEncodeMetrics | undefined,
  worker: FakeIncrementalArchiveWorker,
  requestIndex: number,
): Record<string, unknown> {
  const request = worker.requests[requestIndex]
  return {
    label,
    transfers: worker.transfers[requestIndex]?.length ?? null,
    refsWithColorBytes:
      request?.textures.filter(
        (reference) => reference.color.bytes !== undefined,
      ).length ?? null,
    refsWithNormalBytes:
      request?.textures.filter(
        (reference) => reference.normal?.bytes !== undefined,
      ).length ?? null,
    textureCount: request?.textures.length ?? null,
    transferBytes: metrics?.inputBufferBytes ?? null,
    dispatchCloneMs: round(metrics?.dispatchCloneMs),
    dispatchPostMs: round(metrics?.dispatchPostMs),
    manifestMs: round(metrics?.archiveManifestMs),
    pngMs: round(metrics?.archivePngMs),
    pngEncodes: metrics?.archivePngEncodes ?? null,
    zipMs: round(metrics?.archiveZipMs),
    base64Ms: round(metrics?.archiveBase64Ms),
    workerEncodeMs: round(metrics?.encodeMs),
    returnMs: round(metrics?.returnMs),
    totalMs: round(metrics?.totalMs),
    reusedEntries: metrics?.archiveReusedEntries ?? null,
    retainedBytes: metrics?.archiveRetainedBytes ?? null,
    cacheBudgetBytes: metrics?.archiveCacheBudgetBytes ?? null,
    reseeded: metrics?.archiveReseeded ?? null,
  }
}

async function runFixture(label: string, fixturePath: string, sha: string) {
  const { bytes: fixtureBytes, document } = fixtureProfile(fixturePath, sha)
  const workers: FakeIncrementalArchiveWorker[] = []
  const encoder = new ProjectArchiveIncrementalEncoder({
    workerFactory: () => {
      const worker = new FakeIncrementalArchiveWorker()
      workers.push(worker)
      return worker
    },
    output: 'base64',
  })
  const worker = (): FakeIncrementalArchiveWorker =>
    workers[workers.length - 1]!
  let metrics: ProjectArchiveEncodeMetrics | undefined
  const encode = async (next: ProjectDocument) => {
    metrics = undefined
    const handle = encoder.encode(next, {
      generation: 0,
      lifecycleGeneration: 0,
      onMetrics: (measured) => {
        metrics = measured
      },
    })
    const raw = await handle.promise
    expect(typeof raw).toBe('string')
    return decodeBase64(raw as string)
  }

  const compareEntries = (
    actual: Uint8Array,
    expected: Uint8Array,
    label: string,
  ) => {
    const actualEntries = unzipSync(actual)
    const expectedEntries = unzipSync(expected)
    expect(Object.keys(actualEntries), label).toEqual(
      Object.keys(expectedEntries),
    )
    for (const path of Object.keys(expectedEntries)) {
      const actualBytes = actualEntries[path]!
      const expectedBytes = expectedEntries[path]!
      expect(actualBytes.byteLength, `${label}:${path}:length`).toBe(
        expectedBytes.byteLength,
      )
      expect(
        Buffer.compare(Buffer.from(actualBytes), Buffer.from(expectedBytes)),
        `${label}:${path}:bytes`,
      ).toBe(0)
    }
  }

  const samples: Array<Record<string, unknown>> = []
  const seedBytes = await encode(document)
  const seedCanonical = encodeProjectArchive(document)
  compareEntries(seedBytes, seedCanonical, `${label}:seed`)
  samples.push(summary('seed', metrics, worker(), 0))

  const renamed = {
    ...document,
    name: `${document.name} incremental rename`,
  }
  const warmBytes = await encode(renamed)
  compareEntries(
    warmBytes,
    encodeProjectArchive(renamed),
    `${label}:warm-rename`,
  )
  samples.push(summary('warm-rename', metrics, worker(), 1))

  for (let index = 0; index < 2; index += 1) {
    const renamedAgain = {
      ...renamed,
      name: `${document.name} incremental warm ${index + 2}`,
    }
    const warmAgain = await encode(renamedAgain)
    const manifest = JSON.parse(
      new TextDecoder().decode(unzipSync(warmAgain)['project.json']),
    ) as { project?: { name?: string } }
    expect(manifest.project?.name).toBe(renamedAgain.name)
    samples.push(
      summary(
        `warm-rename-${index + 2}`,
        metrics,
        worker(),
        samples.length,
      ),
    )
  }

  const firstTexture = document.textures[0]!
  const paintedPixels = firstTexture.pixels.slice()
  paintedPixels[0] = (paintedPixels[0]! + 17) & 0xff
  const painted = {
    ...document,
    textures: document.textures.map((texture, index) =>
      index === 0 ? { ...texture, pixels: paintedPixels } : texture,
    ),
  }
  const paintBytes = await encode(painted)
  compareEntries(
    paintBytes,
    encodeProjectArchive(painted),
    `${label}:paint-one-page`,
  )
  const paintManifest = JSON.parse(
    new TextDecoder().decode(unzipSync(paintBytes)['project.json']),
  ) as { textures: Array<{ image: string; width: number; height: number }> }
  const paintedEntry = unzipSync(paintBytes)[
    paintManifest.textures[0]!.image
  ]!
  const paintedDecoded = decodePng(paintedEntry)
  expect(
    Buffer.compare(
      Buffer.from(paintedDecoded.data),
      Buffer.from(paintedPixels),
    ),
    `${label}:painted-pixels`,
  ).toBe(0)
  samples.push(summary('paint-one-page', metrics, worker(), samples.length))

  const annotations = {
    fixtureBytes: fixtureBytes.byteLength,
    parts: document.parts.length,
    textures: document.textures.length,
    sample: samples,
    peakRetainedBytes: Math.max(
      ...samples.map((entry) => Number(entry.retainedBytes ?? 0)),
    ),
  }
  if (process.env.LOWPOLY_INCREMENTAL_PROFILE === '1') {
    console.log(
      `[incremental-profile] ${label} ${JSON.stringify(annotations, null, 2)}`,
    )
  }
  return annotations
}

const fixturesAvailable = existsSync(COLONY_PATH) && existsSync(GARDEN_PATH)

describe('incremental recovery fixture profile (A16)', () => {
  it.skipIf(!fixturesAvailable)(
    'Colony keeps transfer/PNG work warm-cache-free within the documented budget',
    async () => {
      const result = await runFixture('Colony', COLONY_PATH, COLONY_SHA256)
      const samples = result.sample as Array<Record<string, unknown>>
      const seed = samples[0]!
      const warm = samples[1]!
      const paint = samples.find((entry) => entry.label === 'paint-one-page')!
      expect(seed.transferBytes).toBeGreaterThan(0)
      expect(seed.pngEncodes).toBe(result.textures)
      expect(warm.transferBytes).toBe(0)
      expect(warm.pngEncodes).toBe(0)
      expect(warm.transfers).toBe(0)
      expect(warm.reusedEntries).toBeGreaterThan(0)
      expect(paint.pngEncodes).toBe(1)
      expect(paint.transfers).toBe(1)
      expect(Number(paint.transferBytes ?? 0)).toBeGreaterThan(0)
      for (const entry of samples.filter((sample) =>
        String(sample.label).startsWith('warm-rename'),
      )) {
        expect(entry.transferBytes).toBe(0)
        expect(entry.pngEncodes).toBe(0)
        expect(entry.transfers).toBe(0)
      }
      for (const entry of samples) {
        expect(Number(entry.retainedBytes ?? 0)).toBeLessThanOrEqual(
          8 * 1024 * 1024,
        )
        expect(entry.cacheBudgetBytes).toBe(8 * 1024 * 1024)
      }
      expect(result.peakRetainedBytes).toBeLessThanOrEqual(8 * 1024 * 1024)
    },
    30_000,
  )

  it.skipIf(!fixturesAvailable)(
    'Garden keeps transfer/PNG work warm-cache-free within the documented budget',
    async () => {
      const result = await runFixture('Garden', GARDEN_PATH, GARDEN_SHA256)
      const samples = result.sample as Array<Record<string, unknown>>
      const seed = samples[0]!
      const warm = samples[1]!
      const paint = samples.find((entry) => entry.label === 'paint-one-page')!
      expect(seed.transferBytes).toBeGreaterThan(0)
      expect(seed.pngEncodes).toBe(result.textures)
      expect(warm.transferBytes).toBe(0)
      expect(warm.pngEncodes).toBe(0)
      expect(warm.transfers).toBe(0)
      expect(warm.reusedEntries).toBeGreaterThan(0)
      expect(paint.pngEncodes).toBe(1)
      expect(paint.transfers).toBe(1)
      expect(Number(paint.transferBytes ?? 0)).toBeGreaterThan(0)
      for (const entry of samples.filter((sample) =>
        String(sample.label).startsWith('warm-rename'),
      )) {
        expect(entry.transferBytes).toBe(0)
        expect(entry.pngEncodes).toBe(0)
        expect(entry.transfers).toBe(0)
      }
      for (const entry of samples) {
        expect(Number(entry.retainedBytes ?? 0)).toBeLessThanOrEqual(
          8 * 1024 * 1024,
        )
        expect(entry.cacheBudgetBytes).toBe(8 * 1024 * 1024)
      }
      expect(result.peakRetainedBytes).toBeLessThanOrEqual(8 * 1024 * 1024)
    },
    30_000,
  )
})
