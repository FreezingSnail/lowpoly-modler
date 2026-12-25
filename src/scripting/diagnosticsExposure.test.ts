import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import {
  createPart,
  createProject,
  type Face,
  type PartRecord,
  type ProjectDocument,
  type Transform,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import {
  measureFragileSurfaceDiagnostics,
  type FragileSurfaceCameraInput,
} from './fragileSurfaceDiagnostics'
import { clearPosedSurfaceEvidenceCache, createPosedSurfaceEvidenceCache } from './posedSurfaceEvidence'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import {
  InspectionError,
  validateInspectionQuery,
  type SceneInspectionQueryResult,
} from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'
import {
  DiagnosticsExposureError,
  applyDiagnosticIntentAnnotations,
  assertNoOverlayLeakage,
  buildDiagnosticOverlays,
  buildRerunRequest,
  countDiagnosticEvents,
  createDiagnosticIntentAnnotation,
  createDiagnosticsExposureCache,
  diagnosticsCameraKey,
  filterDiagnosticEvents,
  findDiagnosticEvent,
  isolateForEvent,
  jumpToFirstSample,
  jumpToWorstSample,
  presentationForClass,
  recheckDiagnosticEvent,
  runDiagnosticsExposure,
  sortDiagnosticEvents,
  stripOverlaysForCapture,
  stripOverlaysForDelivery,
  toDiagnosticsInspectionPage,
  topologyFingerprintForScope,
  type DiagnosticEventRow,
  type DiagnosticsExposureRequest,
} from './diagnosticsExposure'

const REV = 7
const identity = { x: 0, y: 0, z: 0, w: 1 }
const unit = { x: 1, y: 1, z: 1 }

function tr(x: number, y: number, z: number, scale: Vec3 = unit): Transform {
  return { position: { x, y, z }, rotation: identity, scale, pivot: { x: 0, y: 0, z: 0 } }
}

interface QuadSpec {
  faceId: string
  corners: readonly Vec3[]
}

function quadPart(
  id: string,
  quads: readonly QuadSpec[],
  transform: Transform = tr(0, 0, 0),
): PartRecord {
  const vertices: Array<{ id: string; position: Vec3 }> = []
  const seen = new Map<string, string>()
  const faces: Face[] = quads.map((quad) => {
    const vertexIds = quad.corners.map((corner) => {
      const key = `${corner.x},${corner.y},${corner.z}`
      const existing = seen.get(key)
      if (existing !== undefined) return existing
      const vertexId = `${id}-v${vertices.length}`
      seen.set(key, vertexId)
      vertices.push({ id: vertexId, position: { ...corner } })
      return vertexId
    })
    return {
      id: quad.faceId,
      vertexIds,
      baseColor: [210, 210, 210, 255],
      textureId: null,
      slot: null,
      uvs: null,
    } as Face
  })
  return createPart({ id, name: id, transform, mesh: { vertices, faces } })
}

/** Long strip (4m × `heightM`) facing +Z. */
function stripPart(id = 'panel-strip', heightM = 0.04, transform: Transform = tr(0, 0, 0)): PartRecord {
  const half = heightM / 2
  return quadPart(id, [{
    faceId: `${id}-f0`,
    corners: [
      { x: -2, y: -half, z: 0 },
      { x: 2, y: -half, z: 0 },
      { x: 2, y: half, z: 0 },
      { x: -2, y: half, z: 0 },
    ],
  }], transform)
}

function boxPart(id: string, x: number): PartRecord {
  return createPart({
    id,
    name: id,
    transform: tr(x, 0, 0),
    mesh: createBoxMesh({ idPrefix: id }),
  })
}

function project(
  parts: PartRecord[],
  options: { id?: string; clips?: ProjectDocument['clips'] } = {},
): ProjectDocument {
  return createProject({
    id: options.id ?? 'project-diag',
    name: options.id ?? 'Diag',
    parts,
    groups: [],
    textures: [],
    cameras: [],
    clips: options.clips ?? [],
  })
}

function poseCam(distance = 5, shotId?: string): FragileSurfaceCameraInput {
  return {
    kind: 'pose',
    shotId: shotId ?? `cam-${distance}`,
    pose: {
      position: { x: 0, y: 0, z: distance },
      target: { x: 0, y: 0, z: 0 },
      up: { x: 0, y: 1, z: 0 },
      projection: 'perspective',
      fovDegrees: 50,
      near: 0.1,
      far: 100,
    },
  }
}

/** Moving panel: starts far (subpixel at frame 0), dollies close by frame 10. */
function movingPanelDocument(heightM = 0.04): ProjectDocument {
  return project([stripPart('panel-strip', heightM)], {
    id: 'moving-panel',
    clips: [{
      id: 'dolly',
      name: 'Dolly',
      endFrame: 10,
      loop: false,
      tracks: [{
        nodeId: 'panel-strip',
        keys: [
          { frame: 0, position: { x: 0, y: 0, z: -15 }, rotation: identity },
          { frame: 10, position: { x: 0, y: 0, z: 0 }, rotation: identity },
        ],
      }],
    }],
  })
}

function makeEvent(overrides: Partial<DiagnosticEventRow> = {}): DiagnosticEventRow {
  const cls = overrides.class ?? 'subpixel-thin-strip'
  return {
    id: 'subpixel-thin-strip|panel|panel-f0|front',
    key: 'subpixel-thin-strip|panel|panel-f0|front',
    source: 'fragile-surface',
    class: cls,
    severity: 'risk',
    severityRank: 2,
    defectClaim: false,
    candidate: true,
    partIds: ['panel'],
    faceIds: ['panel-f0'],
    cameraId: 'front',
    shotKey: 'front',
    textureId: null,
    clipId: 'dolly',
    sampleKind: 'clip',
    firstFrame: 0,
    worstFrame: 0,
    lastFrame: 4,
    observedFrames: [0, 2, 4],
    observedCount: 3,
    witnessPoint: { x: 0, y: 0, z: 0 },
    detail: 'thin',
    measurements: { min: { widthPx: 1 }, max: { widthPx: 1.9 }, atWorst: { widthPx: 1 } },
    thresholdPx: 2,
    thresholdNdc: null,
    intentional: false,
    intentionalReason: null,
    annotationId: null,
    presentation: presentationForClass(cls),
    ...overrides,
  }
}

describe('event rows, filters, sort', () => {
  it('carries first/worst/last frames and distinct colour+icon per class', () => {
    const event = makeEvent()
    expect(event.firstFrame).toBe(0)
    expect(event.worstFrame).toBe(0)
    expect(event.lastFrame).toBe(4)
    const colors = new Set(
      ['subpixel-thin-strip', 'depth-tie', 'uv-overlap', 'penetration', 'flipped-normal']
        .map((cls) => presentationForClass(cls).color),
    )
    // Penetration/flipped-normal share defect red; icons still differ.
    expect(colors.size).toBe(4)
    const icons = new Set(
      ['subpixel-thin-strip', 'depth-tie', 'uv-overlap', 'penetration', 'flipped-normal']
        .map((cls) => presentationForClass(cls).icon),
    )
    expect(icons.size).toBe(5)
    expect(presentationForClass('uv-overlap').icon).not.toBe(presentationForClass('depth-tie').icon)
  })

  it('filters by class, defect, part, query and intentional visibility', () => {
    const thin = makeEvent()
    const defect = makeEvent({
      id: 'flipped-normal|panel|panel-f0|front',
      key: 'flipped-normal|panel|panel-f0|front',
      class: 'flipped-normal',
      severity: 'defect',
      severityRank: 5,
      defectClaim: true,
      candidate: false,
    })
    const intended = makeEvent({
      id: 'intentional-contact|a|b|rest',
      key: 'intentional-contact|a|b|rest',
      source: 'posed-surface',
      class: 'intentional-contact',
      severity: 'intentional',
      severityRank: 0,
      intentional: true,
      intentionalReason: 'grip',
      partIds: ['a', 'b'],
      faceIds: [],
      detail: 'grip contact',
    })
    const all = [thin, defect, intended]
    expect(filterDiagnosticEvents(all, { classes: ['flipped-normal'] })).toEqual([defect])
    expect(filterDiagnosticEvents(all, { defectOnly: true })).toEqual([defect])
    expect(filterDiagnosticEvents(all, { partIds: ['b'] })).toEqual([intended])
    expect(filterDiagnosticEvents(all, { query: 'PANEL-F0' }).length).toBe(2)
    expect(filterDiagnosticEvents(all, { hideIntentional: true })).toEqual([thin, defect])
    expect(countDiagnosticEvents(all)).toMatchObject({ total: 3, intentionalCount: 1, defectCount: 1 })
  })

  it('sorts by severity rank then key, deterministically', () => {
    const low = makeEvent({ severityRank: 1 })
    const highB = makeEvent({ id: 'b|k', key: 'b|k', severityRank: 5, defectClaim: true })
    const highA = makeEvent({ id: 'a|k', key: 'a|k', severityRank: 5, defectClaim: true })
    const sorted = sortDiagnosticEvents([low, highB, highA])
    expect(sorted.map((e) => e.key)).toEqual(['a|k', 'b|k', low.key])
  })

  it('finds and rechecks an event (still-present / changed / resolved)', () => {
    const before = makeEvent()
    const changed = makeEvent({ measurements: { min: { widthPx: 0.5 }, max: { widthPx: 0.5 }, atWorst: { widthPx: 0.5 } } })
    expect(findDiagnosticEvent([before], { key: before.key })?.key).toBe(before.key)
    expect(recheckDiagnosticEvent(before.key, [before], [before]).status).toBe('still-present')
    const changedResult = recheckDiagnosticEvent(before.key, [before], [changed])
    expect(changedResult.status).toBe('still-present')
    expect(changedResult.measurementsChanged).toBe(true)
    expect(recheckDiagnosticEvent(before.key, [before], []).status).toBe('resolved')
    expect(recheckDiagnosticEvent('nope', [before], []).status).toBe('not-found-before')
  })
})

describe('paged publication', () => {
  it('pages with a revision-pinned cursor and clamps page size to 64', () => {
    const events = Array.from({ length: 70 }, (_, i) =>
      makeEvent({ id: `k${i}`, key: `k${i}`, severityRank: 2 }))
    const page1 = toDiagnosticsInspectionPage({ revision: REV, events, pageSize: 1000 })
    expect(page1.kind).toBe('scoped-diagnostics')
    expect(page1.rows.length).toBe(64)
    expect(page1.total).toBe(70)
    expect(page1.nextCursor).toEqual({ revision: REV, offset: 64 })
    const page2 = toDiagnosticsInspectionPage({
      revision: REV, events, cursor: page1.nextCursor, pageSize: 1000,
    })
    expect(page2.rows.length).toBe(6)
    expect(page2.nextCursor).toBeNull()
    const beyond = toDiagnosticsInspectionPage({
      revision: REV, events, cursor: { revision: REV, offset: 999 },
    })
    expect(beyond.rows).toEqual([])
    expect(beyond.nextCursor).toBeNull()
  })

  it('rejects a cursor from another revision as stale', () => {
    expect(() => toDiagnosticsInspectionPage({
      revision: REV + 1,
      events: [makeEvent()],
      cursor: { revision: REV, offset: 0 },
    })).toThrowError(expect.objectContaining({ code: 'stale-revision' }))
  })
})

describe('intent annotations', () => {
  it('marks matching events intentional without changing severity/defect evidence', () => {
    const document = project([stripPart('panel-strip')])
    const annotation = createDiagnosticIntentAnnotation(document, {
      id: 'ann-1',
      reason: 'hero strip reads at this shot',
      revision: REV,
      partIds: ['panel-strip'],
      classes: ['subpixel-thin-strip'],
    })
    const event = makeEvent({ partIds: ['panel-strip'], faceIds: ['panel-strip-f0'] })
    const { events, activeAnnotations, expiredAnnotations } =
      applyDiagnosticIntentAnnotations([event], [annotation], document)
    expect(expiredAnnotations).toEqual([])
    expect(activeAnnotations).toEqual([annotation])
    expect(events[0]).toMatchObject({
      intentional: true,
      intentionalReason: 'hero strip reads at this shot',
      annotationId: 'ann-1',
      severity: 'risk',
      defectClaim: false,
    })
    // Original row is not mutated.
    expect(event.intentional).toBe(false)
  })

  it('expires on topology change but not on a pure move', () => {
    const base = project([stripPart('panel-strip')])
    const annotation = createDiagnosticIntentAnnotation(base, {
      id: 'ann-move',
      reason: 'intended thin edge',
      revision: REV,
      partIds: ['panel-strip'],
    })
    // Same topology, panel moved: still active.
    const moved = project([stripPart('panel-strip', 0.04, tr(9, 3, -2))], { id: base.id })
    expect(topologyFingerprintForScope(moved, ['panel-strip'])).toBe(annotation.topologyFingerprint)
    expect(applyDiagnosticIntentAnnotations([], [annotation], moved).expiredAnnotations).toEqual([])
    // Extra face on the scoped part: topology changed.
    const rewired = project([
      quadPart('panel-strip', [
        {
          faceId: 'panel-strip-f0',
          corners: [
            { x: -2, y: -0.02, z: 0 }, { x: 2, y: -0.02, z: 0 },
            { x: 2, y: 0.02, z: 0 }, { x: -2, y: 0.02, z: 0 },
          ],
        },
        {
          faceId: 'panel-strip-f1',
          corners: [
            { x: -1, y: 1, z: 0 }, { x: 1, y: 1, z: 0 },
            { x: 1, y: 2, z: 0 }, { x: -1, y: 2, z: 0 },
          ],
        },
      ]),
    ], { id: base.id })
    const expired = applyDiagnosticIntentAnnotations([makeEvent({ partIds: ['panel-strip'] })], [annotation], rewired)
    expect(expired.expiredAnnotations).toEqual([
      expect.objectContaining({ reason: 'topology-changed' }),
    ])
    expect(expired.events[0].intentional).toBe(false)
    // Scoped part deleted: scope-missing.
    const gone = project([boxPart('other', 0)], { id: base.id })
    const missing = applyDiagnosticIntentAnnotations([], [annotation], gone)
    expect(missing.expiredAnnotations[0].reason).toBe('scope-missing')
  })

  it('rejects issueKey-only annotations (phase-2a: no part scope, never expires)', () => {
    const document = project([stripPart('panel-strip')])
    expect(() => createDiagnosticIntentAnnotation(document, {
      id: 'key-only',
      reason: 'intended',
      revision: REV,
      issueKey: 'subpixel-thin-strip|panel-strip|panel-strip-f0|front',
      partIds: [],
    })).toThrowError(expect.objectContaining({ code: 'invalid-input' }))
    // Hand-built legacy issueKey-only annotation: expired, never applied.
    const legacy = {
      id: 'legacy-key-only',
      reason: 'intended',
      issueKey: 'subpixel-thin-strip|panel|panel-f0|front',
      partIds: [],
      faceIds: [],
      classes: [],
      topologyFingerprint: 'topo-deadbeef',
      createdRevision: REV,
    }
    const applied = applyDiagnosticIntentAnnotations([makeEvent()], [legacy], document)
    expect(applied.expiredAnnotations).toEqual([
      expect.objectContaining({ reason: 'scope-missing' }),
    ])
    expect(applied.events[0].intentional).toBe(false)
    // issueKey + nonempty part scope: matches by key and DOES expire.
    const scoped = createDiagnosticIntentAnnotation(document, {
      id: 'key-scoped',
      reason: 'intended',
      revision: REV,
      issueKey: makeEvent().key,
      partIds: ['panel-strip'],
    })
    const rewired = project([
      quadPart('panel-strip', [
        {
          faceId: 'panel-strip-f0',
          corners: [
            { x: -2, y: -0.02, z: 0 }, { x: 2, y: -0.02, z: 0 },
            { x: 2, y: 0.02, z: 0 }, { x: -2, y: 0.02, z: 0 },
          ],
        },
        {
          faceId: 'panel-strip-f1',
          corners: [
            { x: -1, y: 1, z: 0 }, { x: 1, y: 1, z: 0 },
            { x: 1, y: 2, z: 0 }, { x: -1, y: 2, z: 0 },
          ],
        },
      ]),
    ], { id: document.id })
    const after = applyDiagnosticIntentAnnotations(
      [makeEvent({ partIds: ['panel-strip'], faceIds: ['panel-strip-f0'] })],
      [scoped],
      rewired,
    )
    expect(after.expiredAnnotations[0]?.reason).toBe('topology-changed')
    expect(after.events[0].intentional).toBe(false)
  })

  it('rejects empty reasons and unresolvable scopes', () => {
    const document = project([boxPart('a', 0)])
    expect(() => createDiagnosticIntentAnnotation(document, {
      id: 'x', reason: ' ', revision: REV, partIds: ['a'],
    })).toThrowError(expect.objectContaining({ code: 'invalid-input' }))
    expect(() => createDiagnosticIntentAnnotation(document, {
      id: 'x', reason: 'ok', revision: REV, partIds: ['ghost'],
    })).toThrowError(expect.objectContaining({ code: 'invalid-input' }))
  })
})

describe('jumps, isolate, rerun', () => {
  it('resolves worst/first jumps and isolate targets from the event', () => {
    const event = makeEvent({ worstFrame: 4, firstFrame: 0 })
    expect(jumpToWorstSample(event)).toMatchObject({
      kind: 'worst', clipId: 'dolly', frame: 4, partIds: ['panel'], faceIds: ['panel-f0'],
    })
    expect(jumpToFirstSample(event)).toMatchObject({ kind: 'first', frame: 0 })
    expect(isolateForEvent(event)).toEqual({
      isolateNodeIds: ['panel'], clipId: 'dolly', frame: 4, eventKey: event.key,
    })
    const rest = makeEvent({ sampleKind: 'rest', clipId: null, firstFrame: null, worstFrame: null, lastFrame: null })
    expect(jumpToWorstSample(rest).frame).toBeNull()
  })

  it('narrows a rerun request to the event parts at the worst frame, cameras unchanged', () => {
    const request: DiagnosticsExposureRequest = {
      revision: REV, clipId: 'dolly', frames: [0, 5, 10], width: 512, height: 512,
      cameras: [poseCam(5, 'front')],
    }
    const rerun = buildRerunRequest(request, makeEvent({ worstFrame: 5 }))
    expect(rerun.partIds).toEqual(['panel'])
    expect(rerun.frames).toEqual([5])
    expect(rerun.cameras).toEqual(request.cameras)
    expect(diagnosticsCameraKey(rerun.cameras!)).toBe(diagnosticsCameraKey(request.cameras!))
  })
})

describe('moving panel acceptance (headless scenario)', () => {
  it('finds, locates a moving panel strip, then rechecks it resolved after repair', () => {
    const cache = createDiagnosticsExposureCache()
    const beforeDoc = movingPanelDocument()
    const request: DiagnosticsExposureRequest = {
      revision: 1,
      clipId: 'dolly',
      frames: [0, 10],
      width: 512,
      height: 512,
      cameras: [poseCam(5, 'front')],
      includePosed: false,
    }
    const run1 = runDiagnosticsExposure(beforeDoc, request, { cache })
    expect(run1.cacheHit).toBe(false)
    const found = findDiagnosticEvent(run1.events, { class: 'subpixel-thin-strip', partIds: ['panel-strip'] })
    expect(found).not.toBeNull()
    expect(found!.worstFrame).toBe(0)
    expect(found!.firstFrame).toBe(0)
    // Located: jump targets the worst sample with the affected face.
    expect(jumpToWorstSample(found!)).toMatchObject({
      clipId: 'dolly', frame: 0, partIds: ['panel-strip'], faceIds: ['panel-strip-f0'],
    })
    expect(isolateForEvent(found!).isolateNodeIds).toEqual(['panel-strip'])
    // Published page carries the same bounded row.
    const page = toDiagnosticsInspectionPage({
      revision: 1, events: run1.events, cameraKey: run1.cameraKey, cacheKey: run1.cacheKey,
    })
    expect(page.rows.some((row) => row.key === found!.key)).toBe(true)

    // Repair: widen the panel strip (0.04m -> 0.4m) and re-run at a new revision.
    const afterDoc = movingPanelDocument(0.4)
    const rerun = buildRerunRequest(request, found!)
    expect(rerun.frames).toEqual([0])
    const run2 = runDiagnosticsExposure(afterDoc, { ...rerun, revision: 2 }, { cache })
    expect(run2.cacheHit).toBe(false)
    expect(recheckDiagnosticEvent(found!.key, run1.events, run2.events).status).toBe('resolved')
  })

  it('exposes a posed penetration at rest with a null-frame jump', () => {
    const document = project([boxPart('wall', 0), boxPart('mover', 0.5)], { id: 'posed-pen' })
    const result = runDiagnosticsExposure(document, {
      revision: REV, width: 512, height: 512, includeFragile: false,
    })
    const found = findDiagnosticEvent(result.events, { class: 'penetration', partIds: ['wall', 'mover'] })
    expect(found).not.toBeNull()
    expect(found!.source).toBe('posed-surface')
    expect(found!.worstFrame).toBeNull()
    expect(jumpToWorstSample(found!).frame).toBeNull()
    expect(found!.measurements.atWorst.gapM).toBeDefined()
  })
})

describe('cache invalidation (revision + camera)', () => {
  it('hits on identical runs; revision or camera changes miss with new keys', () => {
    const cache = createDiagnosticsExposureCache()
    const document = movingPanelDocument()
    const base: DiagnosticsExposureRequest = {
      revision: 3, clipId: 'dolly', frames: [0], width: 512, height: 512,
      cameras: [poseCam(5, 'front')], includePosed: false,
    }
    const first = runDiagnosticsExposure(document, base, { cache })
    expect(first.cacheHit).toBe(false)
    const second = runDiagnosticsExposure(document, base, { cache })
    expect(second.cacheHit).toBe(true)
    expect(second.cacheKey).toBe(first.cacheKey)
    expect(cache.stats.hits).toBe(1)

    const byRevision = runDiagnosticsExposure(document, { ...base, revision: 4 }, { cache })
    expect(byRevision.cacheHit).toBe(false)
    expect(byRevision.cacheKey).not.toBe(first.cacheKey)

    // Same shot id, different camera pose: cameraKey and cacheKey change.
    const byCamera = runDiagnosticsExposure(
      document,
      { ...base, cameras: [poseCam(20, 'front')] },
      { cache },
    )
    expect(byCamera.cacheHit).toBe(false)
    expect(byCamera.cameraKey).not.toBe(first.cameraKey)
    expect(byCamera.cacheKey).not.toBe(first.cacheKey)
    expect(diagnosticsCameraKey([poseCam(20, 'front')])).not.toBe(diagnosticsCameraKey([poseCam(5, 'front')]))
  })

  it('shares one G1 posed cache across fragile+posed stages and posed frames (phase-2a)', () => {
    const posedCache = createPosedSurfaceEvidenceCache()
    const clip = {
      id: 'cross',
      name: 'Cross',
      endFrame: 10,
      loop: false,
      tracks: [{
        nodeId: 'mover',
        keys: [
          { frame: 0, position: { x: 2, y: 0, z: 0 }, rotation: identity },
          { frame: 10, position: { x: -2, y: 0, z: 0 }, rotation: identity },
        ],
      }],
    }
    const document = project([boxPart('wall', 0), boxPart('mover', 2)], { id: 'posed-cache', clips: [clip] })
    const request: DiagnosticsExposureRequest = {
      revision: REV, clipId: 'cross', frames: [0, 5, 10], width: 512, height: 512,
      cameras: [poseCam(8, 'front')],
    }
    const first = runDiagnosticsExposure(document, request, { cache: null, posedCache })
    expect(first.events.length).toBeGreaterThan(0)
    // Fragile stage populated snapshots; posed stage reused them per frame
    // instead of the old cache:null recompute.
    expect(posedCache.stats.snapshotHits).toBeGreaterThan(0)
    expect(posedCache.stats.snapshotMisses).toBeGreaterThan(0)
    const hitsAfterFirst = posedCache.stats.hits
    const missesAfterFirst = posedCache.stats.misses
    // Repeat multi-frame run (wrapper cache off): posed result/snapshot hits.
    const second = runDiagnosticsExposure(document, request, { cache: null, posedCache })
    expect(second.events.map((e) => e.key)).toEqual(first.events.map((e) => e.key))
    expect(posedCache.stats.hits).toBeGreaterThan(hitsAfterFirst)
    expect(posedCache.stats.misses).toBe(missesAfterFirst)
    // Subset run reuses cached frames too.
    const subset = runDiagnosticsExposure(
      document,
      { ...request, frames: [0, 10] },
      { cache: null, posedCache },
    )
    expect(posedCache.stats.hits).toBeGreaterThan(0)
    expect(subset.events.every((e) => [0, 10].includes(e.worstFrame ?? -1)
      || e.source === 'fragile-surface')).toBe(true)
  })

  it('clearing the cache forces a miss', () => {
    const cache = createDiagnosticsExposureCache()
    const document = project([stripPart('s')], { id: 'cache-clear' })
    const request: DiagnosticsExposureRequest = {
      revision: REV, width: 512, height: 512, cameras: [poseCam(20)], includePosed: false,
    }
    runDiagnosticsExposure(document, request, { cache })
    expect(runDiagnosticsExposure(document, request, { cache }).cacheHit).toBe(true)
    cache.clear()
    expect(runDiagnosticsExposure(document, request, { cache }).cacheHit).toBe(false)
  })

  it('guards default and G3-disabled caches against a repaired clone sharing id/revision (F-I3-4)', () => {
    clearPosedSurfaceEvidenceCache()
    const suspect = movingPanelDocument(0.04)
    const repaired = movingPanelDocument(0.4)
    expect(repaired.id).toBe(suspect.id)
    const request: DiagnosticsExposureRequest = {
      revision: REV, clipId: 'dolly', frames: [0, 10], width: 512, height: 512,
      cameras: [poseCam(5, 'front')],
    }
    const suspectRun = runDiagnosticsExposure(suspect, request)
    expect(suspectRun.cacheHit).toBe(false)
    expect(findDiagnosticEvent(suspectRun.events, {
      class: 'subpixel-thin-strip', partIds: ['panel-strip'],
    })).not.toBeNull()
    // Default shared G1/G3 caches: same id/revision, changed geometry -> miss.
    const repairedRun = runDiagnosticsExposure(repaired, request)
    expect(repairedRun.cacheHit).toBe(false)
    expect(repairedRun.cacheKey).not.toBe(suspectRun.cacheKey)
    expect(findDiagnosticEvent(repairedRun.events, {
      class: 'subpixel-thin-strip', partIds: ['panel-strip'],
    })).toBeNull()
    expect(findDiagnosticEvent(repairedRun.events, {
      class: 'penetration', partIds: ['panel-strip'],
    })).toBeNull()

    // Same trap when caller only disables the G3 cache ({cache:null}).
    const posedCache = createPosedSurfaceEvidenceCache()
    const g3Cache = createDiagnosticsExposureCache()
    const s2 = runDiagnosticsExposure(suspect, request, { cache: g3Cache, posedCache })
    const r2 = runDiagnosticsExposure(repaired, request, { cache: null, posedCache })
    expect(s2.cacheHit).toBe(false)
    expect(r2.cacheHit).toBe(false)
    expect(findDiagnosticEvent(r2.events, {
      class: 'subpixel-thin-strip', partIds: ['panel-strip'],
    })).toBeNull()
    expect(posedCache.stats.snapshotMisses).toBeGreaterThan(0)

    // Fragile measurements sharing the same posed cache must reflect the
    // repaired intrinsic short dimension, never the suspect's stale value.
    const fragileReq = {
      revision: REV, clipId: 'dolly', frames: [0], width: 512, height: 512,
      cameras: [poseCam(5, 'front')], partIds: ['panel-strip'],
    }
    measureFragileSurfaceDiagnostics(suspect, fragileReq, { cache: posedCache })
    const fragileAfter = measureFragileSurfaceDiagnostics(repaired, fragileReq, { cache: posedCache })
    const shortM = fragileAfter.faceMeasurements
      .filter((row) => row.partId === 'panel-strip' && row.status === 'measured')
      .map((row) => row.intrinsicShortM)
      .filter((value): value is number => value !== null)
    expect(shortM.length).toBeGreaterThan(0)
    expect(Math.max(...shortM)).toBeCloseTo(0.4, 6)
    clearPosedSurfaceEvidenceCache()
  })
})

describe('cancel and budgets (dense scenes)', () => {
  it('throws cancelled for a pre-aborted signal and stale for a moved revision', () => {
    const document = project([stripPart('s')], { id: 'cancel-case' })
    const request: DiagnosticsExposureRequest = {
      revision: REV, width: 512, height: 512, cameras: [poseCam(20)], includePosed: false,
    }
    const controller = new AbortController()
    controller.abort()
    expect(() => runDiagnosticsExposure(document, request, { signal: controller.signal, cache: null }))
      .toThrowError(expect.objectContaining({ code: 'cancelled' }))
    expect(() => runDiagnosticsExposure(document, request, { isCurrent: () => false, cache: null }))
      .toThrowError(expect.objectContaining({ code: 'stale-revision' }))
    expect(() => runDiagnosticsExposure(document, request, { expectedRevision: REV + 9, cache: null }))
      .toThrowError(DiagnosticsExposureError)
    // Cancellation is checked even on a cache hit path.
    const cache = createDiagnosticsExposureCache()
    runDiagnosticsExposure(document, request, { cache })
    expect(() => runDiagnosticsExposure(document, request, { cache, signal: controller.signal }))
      .toThrowError(expect.objectContaining({ code: 'cancelled' }))
  })

  it('bounds listed events with maxEvents and names the suppression', () => {
    const parts = Array.from({ length: 13 }, (_, i) =>
      stripPart(`dense-${i}`, 0.04, tr(-9 + i * 1.5, 0, 0)))
    const document = project(parts, { id: 'dense-case' })
    const result = runDiagnosticsExposure(document, {
      revision: REV, width: 512, height: 512, cameras: [poseCam(20, 'wide')],
      includePosed: false, maxEvents: 5,
    }, { cache: null })
    expect(result.events.length).toBe(5)
    expect(result.suppressedEvents).toBeGreaterThan(0)
    expect(result.coverage.status).toBe('incomplete')
    expect(result.coverage.incompleteReasons.some((r) => r.includes('maxEvents=5'))).toBe(true)
    const full = runDiagnosticsExposure(document, {
      revision: REV, width: 512, height: 512, cameras: [poseCam(20, 'wide')], includePosed: false,
    }, { cache: null })
    expect(full.events.length).toBeGreaterThan(5)
    expect(result.events.length + result.suppressedEvents).toBeLessThanOrEqual(full.events.length)
  })

  it('propagates kernel budget incompleteness (fragile maxIssues)', () => {
    const parts = Array.from({ length: 6 }, (_, i) =>
      stripPart(`cap-${i}`, 0.04, tr(-6 + i * 2.5, 0, 0)))
    const document = project(parts, { id: 'cap-case' })
    const result = runDiagnosticsExposure(document, {
      revision: REV, width: 512, height: 512, cameras: [poseCam(20, 'wide')],
      includePosed: false, maxIssues: 2,
    }, { cache: null })
    expect(result.coverage.status).toBe('incomplete')
    expect(result.coverage.incompleteReasons.some((r) => r.startsWith('fragile:'))).toBe(true)
  })
})

describe('no capture/delivery leakage', () => {
  it('marks overlays editor-only and strips them on capture/delivery paths', () => {
    const events = [makeEvent(), makeEvent({
      id: 'penetration|a|b|rest', key: 'penetration|a|b|rest', class: 'penetration', partIds: ['a', 'b'],
    })]
    const overlays = buildDiagnosticOverlays(events, [events[0].key])
    expect(overlays).toHaveLength(2)
    for (const overlay of overlays) {
      expect(overlay.editorOnly).toBe(true)
      expect(overlay.includeInCapture).toBe(false)
      expect(overlay.includeInDelivery).toBe(false)
    }
    expect(overlays[0].selected).toBe(true)
    expect(overlays[1].selected).toBe(false)
    expect(stripOverlaysForCapture(overlays)).toEqual([])
    expect(stripOverlaysForDelivery(overlays)).toEqual([])
    expect(() => assertNoOverlayLeakage(overlays)).not.toThrow()
    const tampered = [{ ...overlays[0], includeInCapture: true }] as unknown as typeof overlays
    expect(() => assertNoOverlayLeakage(tampered))
      .toThrowError(expect.objectContaining({ code: 'invalid-input' }))
  })

  it('building overlays and events never mutates the document', () => {
    const document = movingPanelDocument()
    const before = JSON.stringify(document.parts)
    const result = runDiagnosticsExposure(document, {
      revision: 1, clipId: 'dolly', frames: [0, 10], width: 512, height: 512,
      cameras: [poseCam(5, 'front')], includePosed: false,
    }, { cache: null })
    const overlays = buildDiagnosticOverlays(result.events)
    expect(overlays.length).toBe(result.events.length)
    expect(JSON.stringify(document.parts)).toBe(before)
    // Overlay part ids are references to existing parts, never new parts.
    expect(document.parts.map((p) => p.id)).toEqual(['panel-strip'])
  })
})

type ScopedDiagnosticsPage = Extract<SceneInspectionQueryResult, { kind: 'scoped-diagnostics' }>

function liveApi(document: ProjectDocument) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getSelection: () => ({ partIds: [], groupIds: [], faceIds: [] }),
    getPartViewState: () => createPartViewState({ hiddenPartIds: [], lockedPartIds: [] }),
  })
  return { api, session }
}

describe('scoped-diagnostics registration (phase 2b, live session)', () => {
  it('validator accepts valid forms and rejects the invalid matrix (exact-record)', () => {
    const valid: Array<Record<string, unknown>> = [
      { kind: 'scoped-diagnostics', includeFragile: false },
      { kind: 'scoped-diagnostics', clipId: 'dolly', frames: [0, 10], camera: poseCam(5, 'front') },
      { kind: 'scoped-diagnostics', clipId: 'dolly', frame: 0, cameras: [poseCam(5, 'front'), poseCam(20, 'wide')] },
      { kind: 'scoped-diagnostics', partIds: ['panel-strip'], classes: ['uv-overlap'], defectOnly: true, query: 'panel' },
      { kind: 'scoped-diagnostics', includeFragile: false, cursor: { revision: 3, offset: 64 } },
    ]
    for (const query of valid) {
      expect(validateInspectionQuery(query), JSON.stringify(query)).toEqual([])
    }
    const invalid: Array<Record<string, unknown>> = [
      { kind: 'scoped-diagnostics', limit: 1 },
      { kind: 'scoped-diagnostics', clipId: 'dolly' },
      { kind: 'scoped-diagnostics', clipId: 'dolly', frame: 1, frames: [1] },
      { kind: 'scoped-diagnostics', frames: [1] },
      { kind: 'scoped-diagnostics', frame: -1 },
      { kind: 'scoped-diagnostics', frames: [] },
      { kind: 'scoped-diagnostics', width: 0 },
      { kind: 'scoped-diagnostics', height: 512.5 },
      { kind: 'scoped-diagnostics', camera: poseCam(5), cameras: [poseCam(5)] },
      { kind: 'scoped-diagnostics', cameras: [] },
      { kind: 'scoped-diagnostics', cameras: [{ kind: 'bogus' }] },
      { kind: 'scoped-diagnostics', includeFragile: true },
      { kind: 'scoped-diagnostics', maxEvents: -1 },
      { kind: 'scoped-diagnostics', thinStripThresholdPx: 0 },
      { kind: 'scoped-diagnostics', toleranceM: -0.1 },
      { kind: 'scoped-diagnostics', defectOnly: 'yes' },
      { kind: 'scoped-diagnostics', partIds: 'panel-strip' },
      { kind: 'scoped-diagnostics', includeFragile: false, cursor: { revision: 3, offset: 0 } },
      { kind: 'scoped-diagnostics', includeFragile: false, cursor: { revision: -1, offset: 1 } },
    ]
    for (const query of invalid) {
      expect(validateInspectionQuery(query).length, JSON.stringify(query)).toBeGreaterThan(0)
    }
  })

  it('moving panel is found/located through the published page and resolved after repair', () => {
    const query = {
      kind: 'scoped-diagnostics',
      clipId: 'dolly',
      frames: [0, 10],
      width: 512,
      height: 512,
      camera: poseCam(5, 'front'),
    } as const
    const before = liveApi(movingPanelDocument())
    const page = before.api.inspectDetails(query) as ScopedDiagnosticsPage
    expect(page.kind).toBe('scoped-diagnostics')
    expect(page.revision).toBe(before.session.revision)
    const row = page.rows.find((candidate) => candidate.class === 'subpixel-thin-strip'
      && candidate.partIds.includes('panel-strip'))
    expect(row).toBeDefined()
    // Located: worst/first frame + affected face travel with the row.
    expect(row!.worstFrame).toBe(0)
    expect(row!.firstFrame).toBe(0)
    expect(row!.faceIds).toContain('panel-strip-f0')
    expect(before.session.revision).toBe(0)

    const after = liveApi(movingPanelDocument(0.4))
    const repaired = after.api.inspectDetails(query) as ScopedDiagnosticsPage
    expect(repaired.rows.some((candidate) => candidate.key === row!.key)).toBe(false)
    expect(after.session.canUndo).toBe(false)
  })

  it('identical rerun reuses the cache key; camera-pose and revision changes miss', () => {
    const { api, session } = liveApi(movingPanelDocument())
    const query = {
      kind: 'scoped-diagnostics',
      clipId: 'dolly',
      frames: [0, 10],
      width: 512,
      height: 512,
      camera: poseCam(5, 'front'),
      includePosed: false,
    } as const
    const first = api.inspectDetails(query) as ScopedDiagnosticsPage
    const second = api.inspectDetails(query) as ScopedDiagnosticsPage
    expect(second.cacheKey).toBe(first.cacheKey)
    expect(second.cameraKey).toBe(first.cameraKey)
    expect(second.rows.map((r) => r.key)).toEqual(first.rows.map((r) => r.key))

    // Same shot id, different pose: camera fingerprint changes the key.
    const moved = api.inspectDetails({ ...query, camera: poseCam(20, 'front') }) as ScopedDiagnosticsPage
    expect(moved.cameraKey).not.toBe(first.cameraKey)
    expect(moved.cacheKey).not.toBe(first.cacheKey)

    // Revision bump: new page revision + cache key; old cursor now stale.
    session.apply((current) => ({
      ...current,
      parts: current.parts.map((part) =>
        part.id === 'panel-strip' ? { ...part, name: 'Panel renamed' } : part),
    }))
    expect(session.revision).toBe(1)
    const bumped = api.inspectDetails(query) as ScopedDiagnosticsPage
    expect(bumped.revision).toBe(1)
    expect(bumped.cacheKey).not.toBe(first.cacheKey)
    let staleError: unknown
    try {
      api.inspectDetails({ ...query, cursor: { revision: 0, offset: 1 } })
    } catch (error) {
      staleError = error
    }
    expect(staleError).toBeInstanceOf(InspectionError)
    expect((staleError as InspectionError).code).toBe('stale-revision')
  })

  it('maps cancellation distinctly and pages dense scenes at ≤64 rows', () => {
    const { api } = liveApi(movingPanelDocument())
    const controller = new AbortController()
    controller.abort()
    let cancelled: unknown
    try {
      api.inspectDetails(
        { kind: 'scoped-diagnostics', includeFragile: false },
        { signal: controller.signal },
      )
    } catch (error) {
      cancelled = error
    }
    expect(cancelled).toBeInstanceOf(InspectionError)
    expect((cancelled as InspectionError).code).toBe('cancelled')

    const parts = Array.from({ length: 13 }, (_, i) =>
      stripPart(`dense-${i}`, 0.04, tr(-9 + i * 1.5, 0, 0)))
    const dense = liveApi(project(parts, { id: 'dense-live' }))
    const base = {
      kind: 'scoped-diagnostics',
      cameras: [poseCam(20, 'wide')],
      includePosed: false,
    } as const
    const page1 = dense.api.inspectDetails(base) as ScopedDiagnosticsPage
    expect(page1.rows.length).toBe(Math.min(64, page1.total))
    expect(page1.rows.length).toBeLessThanOrEqual(64)
    if (page1.nextCursor !== null) {
      expect(page1.nextCursor).toEqual({ revision: 0, offset: page1.rows.length })
      const page2 = dense.api.inspectDetails({
        ...base, cursor: page1.nextCursor,
      }) as ScopedDiagnosticsPage
      expect(page2.total).toBe(page1.total)
      const keys = [...page1.rows, ...page2.rows].map((row) => row.key)
      expect(new Set(keys).size).toBe(keys.length)
      expect(page1.rows.length + page2.rows.length).toBeLessThanOrEqual(page1.total)
    } else {
      expect(page1.total).toBe(page1.rows.length)
    }
  })

  it('wires App host + Viewport marker effect + animated named camera (source wiring)', () => {
    const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8')
    const viewportSource = readFileSync(new URL('../viewport/Viewport.tsx', import.meta.url), 'utf8')
    expect(appSource).toContain('data-diagnostics-host')
    expect(appSource).toContain('<DiagnosticsPanel')
    expect(appSource).toContain('diagnosticOverlays={diagnosticOverlays}')
    // Run + select paths both route overlay creation through the choke point.
    expect(appSource).toContain('const buildEditorDiagnosticOverlays =')
    const chokeUses = appSource.split('buildEditorDiagnosticOverlays(').length - 1
    expect(chokeUses).toBeGreaterThanOrEqual(2)
    // Phase-2b recheck: named camera goes animated when a clip is active.
    expect(appSource).toContain('{ animated: true }')
    expect(viewportSource).toContain('data-diagnostic-overlay-count')
    expect(viewportSource).toContain('overlayMatchesAnimationSample')
    expect(viewportSource).toContain('assertNoOverlayLeakage(overlays)')
    expect(viewportSource).toContain('stripOverlaysForCapture(overlays)')
  })
})

describe('request validation', () => {
  it('rejects frame-without-clip, missing cameras and no-stage runs', () => {
    const document = project([boxPart('a', 0)])
    expect(() => runDiagnosticsExposure(document, {
      revision: REV, frames: [0], width: 512, height: 512, includePosed: false,
    })).toThrowError(expect.objectContaining({ code: 'invalid-input' }))
    expect(() => runDiagnosticsExposure(document, {
      revision: REV, width: 512, height: 512, includeFragile: true, includePosed: false,
    })).toThrowError(expect.objectContaining({ code: 'invalid-input' }))
    expect(() => runDiagnosticsExposure(document, {
      revision: REV, width: 512, height: 512, includeFragile: false, includePosed: false,
    })).toThrowError(expect.objectContaining({ code: 'invalid-input' }))
  })
})
