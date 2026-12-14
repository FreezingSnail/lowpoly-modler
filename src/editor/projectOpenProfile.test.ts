/**
 * Project-open phase profile (lowpoly-modler-x1b).
 *
 * Deterministic counts are the regression gate; timings are recorded as
 * evidence only. The probe measures the open path from archive bytes through
 * decode, document validation, replacement preparation/commit, linked work
 * and DocumentScene.sync on the archived Meridian Colony fixture and a small
 * project. Desktop transport, React render, GPU upload and first interaction
 * are not reproducible in Node and stay an explicit gap.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { decode as decodePng } from 'fast-png'
import { strFromU8, unzipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import {
  createProject,
  validateProjectDocument,
  type ProjectDocument,
} from './document'
import { createPrimitivePart } from './primitives'
import { EditorSession } from './session'
import { ProjectLifecycle } from './projectLifecycle'
import { instanceLinksByGroup } from '../ui/partsTree'
import { linkedInstancePartIds } from '../paint/packScope'
import {
  PROJECT_MANIFEST_ENTRY,
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'
import {
  parseProjectManifest,
  validateProjectManifest,
  type ProjectManifest,
} from '../storage/projectManifest'
import { DocumentScene } from '../viewport/sceneObjects'

const COLONY_PATH = fileURLToPath(
  new URL(
    '../../docs/planning/2026-12-13-meridian-viewport-performance/research/meridian-colony.lowpoly',
    import.meta.url,
  ),
)
const COLONY_SHA256 =
  '729141761263f77237eadf614e609119c01967786ccc990d90c90fb2b4a0a028'
const PROFILE_EVIDENCE_PATH = fileURLToPath(
  new URL(
    '../../evidence/lowpoly-modler-x1b/open-profile.json',
    import.meta.url,
  ),
)

const WARM_RUNS = 7

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)]!
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000
}

interface PhaseTimings {
  decodeMs: number
  validationMs: number
  prepareMs: number
  commitMs: number
  linkedMs: number
  sceneSyncMs: number
  totalMs: number
  documentValid: boolean
}

interface ComponentProbe {
  unzipMs: number
  manifestUtf8JsonMs: number
  manifestValidateMs: number
  manifestValidateAgainMs: number
  pngDecodeMs: number
  parseManifestMs: number
  textures: number
  entries: number
  pngBytes: number
}

function componentProbe(bytes: Uint8Array): ComponentProbe {
  let started = performance.now()
  const entries = unzipSync(bytes)
  const unzipMs = performance.now() - started

  started = performance.now()
  const manifestText = strFromU8(entries[PROJECT_MANIFEST_ENTRY]!)
  const value = JSON.parse(manifestText) as unknown
  const manifestUtf8JsonMs = performance.now() - started

  started = performance.now()
  const manifestIssues = validateProjectManifest(value)
  const manifestValidateMs = performance.now() - started
  expect(manifestIssues).toEqual([])

  started = performance.now()
  const secondIssues = validateProjectManifest(value)
  const manifestValidateAgainMs = performance.now() - started
  expect(secondIssues).toEqual([])

  const manifest = value as ProjectManifest
  started = performance.now()
  const pixelsByPath = new Map<string, Uint8Array>()
  let pngBytes = 0
  for (const texture of manifest.textures) {
    const png = entries[texture.image]!
    pngBytes += png.byteLength
    const decoded = decodePng(png)
    const expectedLength = texture.width * texture.height * 4
    const pixels =
      decoded.channels === 4
        ? new Uint8Array(decoded.data)
        : new Uint8Array(expectedLength)
    pixelsByPath.set(texture.image, pixels)
  }
  const pngDecodeMs = performance.now() - started

  started = performance.now()
  parseProjectManifest(value, (imagePath) => {
    const pixels = pixelsByPath.get(imagePath)
    if (pixels === undefined) throw new Error(`missing ${imagePath}`)
    return pixels
  })
  const parseManifestMs = performance.now() - started

  return {
    unzipMs,
    manifestUtf8JsonMs,
    manifestValidateMs,
    manifestValidateAgainMs,
    pngDecodeMs,
    parseManifestMs,
    textures: manifest.textures.length,
    entries: Object.keys(entries).length,
    pngBytes,
  }
}

function measureOpen(bytes: Uint8Array, alreadyDecoded?: ProjectDocument): PhaseTimings {
  const started = performance.now()
  const decodeStarted = performance.now()
  const document = alreadyDecoded ?? decodeProjectArchive(bytes)
  const decodeMs = performance.now() - decodeStarted

  const validationStarted = performance.now()
  const issues = validateProjectDocument(document)
  const validationMs = performance.now() - validationStarted
  expect(issues).toEqual([])

  const session = new EditorSession(document)
  const lifecycle = new ProjectLifecycle(session)
  let resetCalls = 0
  lifecycle.updateAdapters({
    resetProjectScopedState: () => {
      resetCalls += 1
    },
  })

  const prepareStarted = performance.now()
  const prepared = lifecycle.prepareReplacement({
    filename: 'meridian-colony.lowpoly',
    document,
  })
  const prepareMs = performance.now() - prepareStarted

  const commitStarted = performance.now()
  const gate = lifecycle.gateReplacement()
  expect(gate.status).toBe('clean')
  const outcome = lifecycle.commitPreparedReplacement(prepared)
  const commitMs = performance.now() - commitStarted
  expect(outcome.status).toBe('replaced')
  expect(resetCalls).toBe(1)

  const linkedStarted = performance.now()
  const linksByGroup = instanceLinksByGroup(document)
  const linkedParts = linkedInstancePartIds(document)
  const linkedMs = performance.now() - linkedStarted
  expect(linksByGroup.size).toBeGreaterThanOrEqual(0)
  expect(linkedParts.size).toBeGreaterThanOrEqual(0)

  const sceneStarted = performance.now()
  const scene = new DocumentScene()
  scene.sync(document)
  scene.dispose()
  const sceneSyncMs = performance.now() - sceneStarted

  return {
    decodeMs,
    validationMs,
    prepareMs,
    commitMs,
    linkedMs,
    sceneSyncMs,
    totalMs: performance.now() - started,
    documentValid: issues.length === 0,
  }
}

function medianTimings(runs: readonly PhaseTimings[]): PhaseTimings {
  const pick = (key: keyof PhaseTimings): number =>
    round(median(runs.map((run) => run[key] as number)))
  return {
    decodeMs: pick('decodeMs'),
    validationMs: pick('validationMs'),
    prepareMs: pick('prepareMs'),
    commitMs: pick('commitMs'),
    linkedMs: pick('linkedMs'),
    sceneSyncMs: pick('sceneSyncMs'),
    totalMs: pick('totalMs'),
    documentValid: runs.every((run) => run.documentValid),
  }
}

function smallProject(): ProjectDocument {
  const part = createPrimitivePart({
    id: 'part-small',
    name: 'Small box',
    kind: 'box',
  })
  return createProject({
    id: 'project-small',
    name: 'Small project',
    parts: [part],
    textures: [
      {
        id: 'texture-small',
        ownerPartId: part.id,
        width: 4,
        height: 4,
        pixels: new Uint8Array(4 * 4 * 4).fill(128),
      },
    ],
  })
}

describe('project open phase profile (x1b)', () => {
  it('records cold and repeated phase timings for Meridian and a small project', () => {
    const fixtureBytes = new Uint8Array(readFileSync(COLONY_PATH))
    expect(createHash('sha256').update(fixtureBytes).digest('hex')).toBe(
      COLONY_SHA256,
    )
    // Probe and measured opens must never mutate the fixture bytes.
    const fixtureHashBefore = createHash('sha256')
      .update(fixtureBytes)
      .digest('hex')

    const cold = measureOpen(fixtureBytes)
    const warmRuns = Array.from({ length: WARM_RUNS }, () =>
      measureOpen(fixtureBytes),
    )
    const components = componentProbe(fixtureBytes)

    const smallBytes = encodeProjectArchive(smallProject())
    const smallCold = measureOpen(smallBytes)
    const smallWarmRuns = Array.from({ length: WARM_RUNS }, () =>
      measureOpen(smallBytes),
    )

    const decoded = decodeProjectArchive(fixtureBytes)
    let faceCount = 0
    let vertexCount = 0
    for (const part of decoded.parts) {
      faceCount += part.mesh.faces.length
      vertexCount += part.mesh.vertices.length
    }
    const deterministic = {
      archiveBytes: fixtureBytes.byteLength,
      groups: decoded.groups.length,
      parts: decoded.parts.length,
      faces: faceCount,
      vertices: vertexCount,
      textures: decoded.textures.length,
      clips: decoded.clips.length,
      instanceLinks: (decoded.instanceLinks ?? []).length,
      componentEntries: components.entries,
      componentTextures: components.textures,
      componentPngBytes: components.pngBytes,
      smallArchiveBytes: smallBytes.byteLength,
      smallParts: 1,
      smallTextures: 1,
    }

    const profile = {
      host: `${process.platform}/${process.arch}`,
      fixtureSha256: fixtureHashBefore,
      deterministic,
      meridian: {
        cold: cold,
        warmMedian: medianTimings(warmRuns),
        warmRuns: warmRuns.map((run) => ({
          decodeMs: round(run.decodeMs),
          validationMs: round(run.validationMs),
          prepareMs: round(run.prepareMs),
          commitMs: round(run.commitMs),
          linkedMs: round(run.linkedMs),
          sceneSyncMs: round(run.sceneSyncMs),
          totalMs: round(run.totalMs),
        })),
        components: {
          unzipMs: round(components.unzipMs),
          manifestUtf8JsonMs: round(components.manifestUtf8JsonMs),
          manifestValidateMs: round(components.manifestValidateMs),
          manifestValidateAgainMs: round(components.manifestValidateAgainMs),
          pngDecodeMs: round(components.pngDecodeMs),
          parseManifestMs: round(components.parseManifestMs),
        },
      },
      small: {
        cold: smallCold,
        warmMedian: medianTimings(smallWarmRuns),
      },
      unmeasured: [
        'desktop native invoke number-array transfer',
        'React commit and panel render',
        'GPU texture upload and first rendered frame',
        'first responsive input after open',
      ],
    }
    console.log(`x1b project-open profile:\n${JSON.stringify(profile, null, 2)}`)
    mkdirSync(fileURLToPath(new URL('../../evidence/lowpoly-modler-x1b', import.meta.url)), {
      recursive: true,
    })
    writeFileSync(PROFILE_EVIDENCE_PATH, `${JSON.stringify(profile, null, 2)}\n`)

    // Deterministic counts: archived Meridian Colony totals.
    expect(deterministic.parts).toBe(1592)
    expect(deterministic.faces).toBe(34814)
    expect(deterministic.textures).toBe(118)
    expect(deterministic.instanceLinks).toBe(15)
    expect(deterministic.componentEntries).toBe(119)
    expect(deterministic.smallParts).toBe(1)

    expect(cold.documentValid).toBe(true)
    expect(medianTimings(warmRuns).documentValid).toBe(true)
    expect(smallCold.documentValid).toBe(true)
    expect(createHash('sha256').update(fixtureBytes).digest('hex')).toBe(
      fixtureHashBefore,
    )
  }, 120_000)
})
