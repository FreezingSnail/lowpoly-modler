/**
 * Change-journal performance regressions (lowpoly-modler-7s9).
 *
 * Presentation-only commits keep the immutable parts, groups, clips,
 * textures and sharedRig inputs reference-identical. The fast path must then
 * avoid face-map builds, per-record JSON comparisons and texture pixel scans,
 * while producing the same empty delta, revision continuity, byte accounting,
 * eviction, resync and shared-rig reporting as the full diff. Mixed edits still
 * take the full path and report every change.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import {
  patchProjectPresentation,
  type ProjectDocument,
} from '../editor/document'
import { createSampleDocument } from '../editor/document.fixtures'
import { EditorSession } from '../editor/session'
import { captureSharedRigEdit, clearSharedRigEdit } from '../editor/sharedRig'
import { decodeProjectArchive } from '../storage/projectArchive'
import type {
  ChangesInspectionResult,
  EditBatchSuccess,
} from './editDsl'
import {
  createLiveEditorApi,
  readLiveEditorPerformanceCounters,
  resetLiveEditorPerformanceCounters,
  type LiveEditorApi,
} from './liveEditorApi'

const COLONY_PATH = fileURLToPath(
  new URL(
    '../../docs/planning/2026-12-13-meridian-viewport-performance/research/meridian-colony.lowpoly',
    import.meta.url,
  ),
)

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)]!
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000
}

function apiFor(document: ProjectDocument = createSampleDocument()): {
  api: LiveEditorApi
  session: EditorSession
} {
  const session = new EditorSession(document)
  return { api: createLiveEditorApi({ session }), session }
}

function changes(
  api: LiveEditorApi,
  sinceRevision: number,
): ChangesInspectionResult {
  return api.inspectDetails({
    kind: 'changes',
    sinceRevision,
  }) as ChangesInspectionResult
}

function emptyDeltaShape(result: ChangesInspectionResult): unknown {
  const { revision: _revision, generation: _generation, sinceRevision: _since, ...rest } = result
  return rest
}

function executeOk(
  api: LiveEditorApi,
  baseRevision: number,
  commands: unknown[],
): EditBatchSuccess {
  const result = api.execute({ dslVersion: 1, baseRevision, commands })
  if (!result.ok) {
    throw new Error(`expected success, got ${JSON.stringify(result)}`)
  }
  return result
}

function lightingPatch(document: ProjectDocument, intensity: number): ProjectDocument {
  return patchProjectPresentation(document, {
    ambient: { color: [255, 255, 255], intensity },
  })
}

/** Presentation patch whose journal inputs use fresh array wrappers (full path). */
function forcedFullPathLightingPatch(
  document: ProjectDocument,
  intensity: number,
): ProjectDocument {
  const patched = lightingPatch(document, intensity)
  return {
    ...patched,
    parts: [...patched.parts],
    groups: [...patched.groups],
    clips: [...patched.clips],
    textures: [...patched.textures],
  }
}

function withClip(document: ProjectDocument): ProjectDocument {
  return {
    ...document,
    clips: [{ id: 'clip-a', name: 'A', endFrame: 24, loop: false, tracks: [] }],
  }
}

describe('change journal presentation-only fast path (7s9)', () => {
  it('light-only commit, undo and redo do zero scans and report empty deltas', () => {
    const { api, session } = apiFor()
    const startRevision = session.revision
    resetLiveEditorPerformanceCounters()

    expect(
      session.apply((document) => lightingPatch(document, 0.4)),
    ).toBe(true)
    expect(session.revision).toBe(startRevision + 1)
    expect(readLiveEditorPerformanceCounters()).toMatchObject({
      changeEntryFastPaths: 1,
      changeEntryFullPaths: 0,
      changeEntryFaceMapBuilds: 0,
      changeEntryRecordJsonComparisons: 0,
      changeEntryTexturePixelScans: 0,
    })
    const fastDelta = changes(api, startRevision)
    expect(fastDelta.resyncRequired).toBe(false)
    expect(fastDelta.revision).toBe(startRevision + 1)
    expect(fastDelta.sharedRigChanged).toBe(false)
    expect(fastDelta.paintChanges).toEqual([])
    expect(fastDelta.keyChanges).toEqual([])
    expect(Object.values(fastDelta.totals).every((value) => value === 0)).toBe(true)

    resetLiveEditorPerformanceCounters()
    expect(session.undo()).toBe(true)
    expect(session.revision).toBe(startRevision + 2)
    expect(readLiveEditorPerformanceCounters()).toMatchObject({
      changeEntryFastPaths: 1,
      changeEntryFullPaths: 0,
      changeEntryFaceMapBuilds: 0,
      changeEntryRecordJsonComparisons: 0,
      changeEntryTexturePixelScans: 0,
    })
    const undoDelta = changes(api, startRevision + 1)
    expect(undoDelta.resyncRequired).toBe(false)
    expect(emptyDeltaShape(undoDelta)).toEqual(emptyDeltaShape(fastDelta))

    resetLiveEditorPerformanceCounters()
    expect(session.redo()).toBe(true)
    expect(session.revision).toBe(startRevision + 3)
    expect(readLiveEditorPerformanceCounters()).toMatchObject({
      changeEntryFastPaths: 1,
      changeEntryFullPaths: 0,
      changeEntryFaceMapBuilds: 0,
      changeEntryRecordJsonComparisons: 0,
      changeEntryTexturePixelScans: 0,
    })
    const redoDelta = changes(api, startRevision + 2)
    expect(redoDelta.resyncRequired).toBe(false)
    expect(emptyDeltaShape(redoDelta)).toEqual(emptyDeltaShape(fastDelta))

    // Forced full path over the same presentation-only content agrees exactly,
    // including the serialized byte accounting inside the journal.
    const beforeFull = session.revision
    resetLiveEditorPerformanceCounters()
    expect(
      session.apply((document) => forcedFullPathLightingPatch(document, 0.6)),
    ).toBe(true)
    const fullCounters = readLiveEditorPerformanceCounters()
    expect(fullCounters).toMatchObject({
      changeEntryFastPaths: 0,
      changeEntryFullPaths: 1,
      changeEntryFaceMapBuilds: 2,
    })
    expect(fullCounters.changeEntryRecordJsonComparisons).toBeGreaterThan(0)
    expect(fullCounters.changeEntryTexturePixelScans).toBeGreaterThan(0)
    const fullDelta = changes(api, beforeFull)
    expect(fullDelta.resyncRequired).toBe(false)
    expect(emptyDeltaShape(fullDelta)).toEqual(emptyDeltaShape(fastDelta))
  })

  it('mixed edits, pixel-only paint and clip keys still report all changes', () => {
    const { api, session } = apiFor(withClip(createSampleDocument()))
    const textureId = session.document.textures[0].id
    const beforeRevision = session.revision
    resetLiveEditorPerformanceCounters()

    executeOk(api, beforeRevision, [
      {
        type: 'transform-part',
        partId: 'part-wall',
        position: { x: 4, y: 0, z: 0 },
      },
      {
        type: 'fill-face',
        faceId: 'face-wall-front',
        color: [12, 34, 56, 255],
      },
      {
        type: 'set-key',
        clipId: 'clip-a',
        nodeId: 'part-wall',
        frame: 0,
        position: { x: 1, y: 1, z: 1 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
      },
    ])
    const mixedCounters = readLiveEditorPerformanceCounters()
    expect(mixedCounters.changeEntryFastPaths).toBe(0)
    expect(mixedCounters.changeEntryFullPaths).toBe(1)
    expect(mixedCounters.changeEntryFaceMapBuilds).toBe(2)
    expect(mixedCounters.changeEntryRecordJsonComparisons).toBeGreaterThan(0)
    expect(mixedCounters.changeEntryTexturePixelScans).toBeGreaterThan(0)

    const mixed = changes(api, beforeRevision)
    expect(mixed.resyncRequired).toBe(false)
    expect(mixed.modifiedPartIds).toContain('part-wall')
    expect(mixed.modifiedClipIds).toEqual(['clip-a'])
    expect(mixed.modifiedTextureIds).toEqual([textureId])
    expect(mixed.modifiedFaceIds).toContain('face-wall-front')
    expect(mixed.paintChanges).toContainEqual({
      faceId: 'face-wall-front',
      partId: 'part-wall',
    })
    expect(mixed.keyChanges).toEqual([
      { clipId: 'clip-a', nodeId: 'part-wall', frames: [0] },
    ])

    // Pixel-only paint change: only the texture buffer changes at the
    // document level; the full path still reports texture, face and paint.
    const paintRevision = session.revision
    resetLiveEditorPerformanceCounters()
    executeOk(api, paintRevision, [
      {
        type: 'fill-face',
        faceId: 'face-wall-front',
        color: [200, 10, 20, 255],
      },
    ])
    expect(readLiveEditorPerformanceCounters().changeEntryFastPaths).toBe(0)
    expect(
      readLiveEditorPerformanceCounters().changeEntryTexturePixelScans,
    ).toBeGreaterThan(0)
    const paintOnly = changes(api, paintRevision)
    expect(paintOnly.resyncRequired).toBe(false)
    expect(paintOnly.modifiedTextureIds).toEqual([textureId])
    expect(paintOnly.paintChanges).toContainEqual({
      faceId: 'face-wall-front',
      partId: 'part-wall',
    })

    // Clip-key-only change still reports the per-target frames.
    const keyRevision = session.revision
    resetLiveEditorPerformanceCounters()
    executeOk(api, keyRevision, [
      {
        type: 'set-key',
        clipId: 'clip-a',
        nodeId: 'part-wall',
        frame: 12,
        position: { x: 2, y: 2, z: 2 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
      },
    ])
    expect(readLiveEditorPerformanceCounters().changeEntryFastPaths).toBe(0)
    expect(readLiveEditorPerformanceCounters().changeEntryFullPaths).toBe(1)
    const keyOnly = changes(api, keyRevision)
    expect(keyOnly.resyncRequired).toBe(false)
    expect(keyOnly.modifiedClipIds).toEqual(['clip-a'])
    expect(keyOnly.keyChanges).toEqual([
      { clipId: 'clip-a', nodeId: 'part-wall', frames: [12] },
    ])
  })

  it('preserves shared-rig reporting in both fast and full paths', () => {
    const start = createSampleDocument()
    const rigged = captureSharedRigEdit('group-building', 'rig')(start)
    const { api, session } = apiFor(rigged)
    expect(session.document.sharedRig).toBeDefined()
    const beforeLight = session.revision

    resetLiveEditorPerformanceCounters()
    expect(session.apply((document) => lightingPatch(document, 0.35))).toBe(true)
    expect(readLiveEditorPerformanceCounters().changeEntryFastPaths).toBe(1)
    const lightDelta = changes(api, beforeLight)
    expect(lightDelta.resyncRequired).toBe(false)
    expect(lightDelta.sharedRigChanged).toBe(false)

    const beforeClear = session.revision
    resetLiveEditorPerformanceCounters()
    expect(session.apply(clearSharedRigEdit())).toBe(true)
    expect(readLiveEditorPerformanceCounters().changeEntryFastPaths).toBe(0)
    expect(readLiveEditorPerformanceCounters().changeEntryFullPaths).toBe(1)
    const clearDelta = changes(api, beforeClear)
    expect(clearDelta.resyncRequired).toBe(false)
    expect(clearDelta.sharedRigChanged).toBe(true)
  })

  it('resets the journal on replacement without building an entry and reuses revisions safely', () => {
    const { api, session } = apiFor()
    expect(session.apply((document) => lightingPatch(document, 0.5))).toBe(true)
    const oldGeneration = changes(api, 0).generation

    const replacement = {
      ...createSampleDocument(),
      id: 'project-storefront',
      name: 'Replacement with reused ids',
    }
    resetLiveEditorPerformanceCounters()
    session.replaceDocument(replacement)
    expect(readLiveEditorPerformanceCounters()).toMatchObject({
      changeEntryFastPaths: 0,
      changeEntryFullPaths: 0,
      changeEntryFaceMapBuilds: 0,
      changeEntryRecordJsonComparisons: 0,
      changeEntryTexturePixelScans: 0,
    })

    const replaced = api.inspectDetails({
      kind: 'changes',
      sinceRevision: 0,
      generation: oldGeneration,
    }) as ChangesInspectionResult
    expect(replaced.resyncRequired).toBe(true)
    expect(replaced.reason).toBe('project-replaced')
    expect(replaced.generation).not.toBe(oldGeneration)
    expect(replaced.revision).toBe(session.revision)
    // Without the old token the pre-replacement revision is unreachable.
    const untokened = changes(api, 0)
    expect(untokened.resyncRequired).toBe(true)
    expect(untokened.reason).toBe('evicted-history')

    const fresh = changes(api, session.revision)
    expect(fresh.resyncRequired).toBe(false)
    expect(fresh.revision).toBe(session.revision)

    resetLiveEditorPerformanceCounters()
    expect(session.apply((document) => lightingPatch(document, 0.75))).toBe(true)
    expect(readLiveEditorPerformanceCounters().changeEntryFastPaths).toBe(1)
    expect(readLiveEditorPerformanceCounters().changeEntryFullPaths).toBe(0)
    const current = changes(api, session.revision - 1)
    expect(current.resyncRequired).toBe(false)
    expect(Object.values(current.totals).every((value) => value === 0)).toBe(true)
  })

  it('counts fast-path entries toward journal eviction and later resyncs', () => {
    const { api, session } = apiFor()
    for (let index = 0; index < 132; index += 1) {
      expect(
        session.apply((document) => lightingPatch(document, 0.2 + (index % 5) * 0.1)),
      ).toBe(true)
    }
    expect(session.revision).toBe(132)
    const evicted = changes(api, 0)
    expect(evicted.resyncRequired).toBe(true)
    expect(evicted.reason).toBe('evicted-history')
    const recent = changes(api, 131)
    expect(recent.resyncRequired).toBe(false)
    expect(Object.values(recent.totals).every((value) => value === 0)).toBe(true)
    const current = changes(api, 132)
    expect(current.resyncRequired).toBe(false)
  })

  it('records Meridian light-only journal timings and identical empty delta results', () => {
    const fixtureBytes = new Uint8Array(readFileSync(COLONY_PATH))
    const document = decodeProjectArchive(fixtureBytes)
    expect(document.instanceLinks).toHaveLength(15)
    const RUNS = 3
    const WARMUP = 1

    // Fast path: actual presentation-only commits.
    const fastSession = new EditorSession(document)
    const fastApi = createLiveEditorApi({ session: fastSession })
    for (let index = 0; index < WARMUP; index += 1) {
      expect(
        fastSession.apply((current) => lightingPatch(current, 0.1 + index * 0.01)),
      ).toBe(true)
    }
    resetLiveEditorPerformanceCounters()
    const fastTimings: number[] = []
    let fastDelta: ChangesInspectionResult | null = null
    for (let index = 0; index < RUNS; index += 1) {
      const beforeRevision = fastSession.revision
      const started = performance.now()
      expect(
        fastSession.apply((current) =>
          lightingPatch(current, 0.4 + index * 0.01),
        ),
      ).toBe(true)
      fastTimings.push(performance.now() - started)
      fastDelta = changes(fastApi, beforeRevision)
    }
    const fastCounters = readLiveEditorPerformanceCounters()
    expect(fastCounters).toMatchObject({
      changeEntryFastPaths: RUNS,
      changeEntryFullPaths: 0,
      changeEntryFaceMapBuilds: 0,
      changeEntryRecordJsonComparisons: 0,
      changeEntryTexturePixelScans: 0,
    })
    expect(fastDelta).not.toBeNull()
    expect(fastDelta!.resyncRequired).toBe(false)

    // Baseline: forced full diff over the same content (fresh array wrappers).
    const fullSession = new EditorSession(document)
    const fullApi = createLiveEditorApi({ session: fullSession })
    for (let index = 0; index < WARMUP; index += 1) {
      expect(
        fullSession.apply((current) =>
          forcedFullPathLightingPatch(current, 0.1 + index * 0.01),
        ),
      ).toBe(true)
    }
    resetLiveEditorPerformanceCounters()
    const fullTimings: number[] = []
    let fullDelta: ChangesInspectionResult | null = null
    for (let index = 0; index < RUNS; index += 1) {
      const beforeRevision = fullSession.revision
      const started = performance.now()
      expect(
        fullSession.apply((current) =>
          forcedFullPathLightingPatch(current, 0.4 + index * 0.01),
        ),
      ).toBe(true)
      fullTimings.push(performance.now() - started)
      fullDelta = changes(fullApi, beforeRevision)
    }
    const fullCounters = readLiveEditorPerformanceCounters()
    expect(fullCounters).toMatchObject({
      changeEntryFastPaths: 0,
      changeEntryFullPaths: RUNS,
      changeEntryFaceMapBuilds: RUNS * 2,
    })
    expect(fullCounters.changeEntryRecordJsonComparisons).toBeGreaterThan(0)
    expect(fullCounters.changeEntryTexturePixelScans).toBeGreaterThan(0)
    expect(fullDelta).not.toBeNull()
    expect(fullDelta!.resyncRequired).toBe(false)
    expect(emptyDeltaShape(fullDelta!)).toEqual(emptyDeltaShape(fastDelta!))

    const evidence = {
      host: `${process.platform}/${process.arch}`,
      runs: RUNS,
      meridian: {
        parts: document.parts.length,
        faces: document.parts.reduce(
          (total, part) => total + part.mesh.faces.length,
          0,
        ),
        textures: document.textures.length,
        fastPathMedianMs: round(median(fastTimings)),
        fullPathMedianMs: round(median(fullTimings)),
        fastPathRunsMs: fastTimings.map(round),
        fullPathRunsMs: fullTimings.map(round),
        fastCounters,
        fullCounters,
      },
    }
    console.log(`7s9 change-journal probe:\n${JSON.stringify(evidence, null, 2)}`)
    expect(median(fastTimings)).toBeLessThan(median(fullTimings))
  }, 120_000)
})
