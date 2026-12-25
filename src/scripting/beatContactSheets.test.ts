import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

import type { AnimationClip, CameraPoseKey, PoseKey } from '../editor/animationTypes'
import {
  createPart,
  createProject,
  type NamedCameraRecord,
  type ProjectDocument,
  type Transform,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createBoxMesh } from '../editor/primitives'
import { analyzeShotRange, type ShotAnalysisReport } from './shotAnalysis'
import {
  assertBeatContactSheetFresh,
  beatContactSheetSpecKey,
  buildNativeSheetDispatch,
  formatBeatContactSheetsManifest,
  planBeatContactSheets,
  verifyBeatCellParity,
  verifyBeatSheetPageParity,
  BeatContactSheetError,
  type BeatContactSheetBeatInput,
  type BeatContactSheetSpec,
} from './beatContactSheets'

const identity = { x: 0, y: 0, z: 0, w: 1 }
const at = (x: number, y = 0, z = 0) => ({ x, y, z })
const transform = (position: { x: number; y: number; z: number }): Transform =>
  ({ position, rotation: identity, scale: at(1, 1, 1), pivot: at(0) })
const key = (frame: number, position: { x: number; y: number; z: number }): PoseKey =>
  ({ frame, position, rotation: identity, scale: at(1, 1, 1) })
const cameraKey = (frame: number, eyeX: number): CameraPoseKey =>
  ({ frame, eye: at(eyeX, 0, 10), rotation: identity, focus: 10, orthoHeight: 8 })

const WIDE: NamedCameraRecord = {
  id: 'wide',
  name: 'Wide',
  projection: 'orthographic',
  orthoHeight: 10,
  position: at(0, 0, 10),
  target: at(0),
}
const CHASE: NamedCameraRecord = {
  id: 'chase',
  name: 'Chase',
  projection: 'orthographic',
  orthoHeight: 8,
  position: at(0, 0, 10),
  target: at(0),
}
const CLOSE: NamedCameraRecord = {
  id: 'close',
  name: 'Close',
  projection: 'orthographic',
  orthoHeight: 6,
  position: at(0, 0, 10),
  target: at(0),
}

const STORYBOARD_LABELS = [
  'darkness', 'entry', 'chase', 'break',
  'scan', 'activation', 'reveal', 'hold',
  'pullback', 'relay', 'wide', 'final-hold',
] as const

/** I0-style twelve-beat storyboard with authored cuts, cues and a static hold. */
function storyboardDocument(): ProjectDocument {
  const clip: AnimationClip = {
    id: 'storyboard',
    name: 'Twelve-beat storyboard',
    endFrame: 96,
    loop: false,
    cameraCuts: [
      { frame: 0, cameraId: 'wide' },
      { frame: 32, cameraId: 'chase' },
      { frame: 64, cameraId: 'close' },
    ],
    markers: [
      { id: 'm-entry', frame: 8, name: 'entry' },
      { id: 'm-scan', frame: 40, name: 'scan' },
      { id: 'm-relay', frame: 72, name: 'relay' },
    ],
    tracks: [{
      nodeId: 'hero',
      keys: [
        key(0, at(-2)), key(32, at(-1)), key(44, at(0.5)),
        key(64, at(0)), key(80, at(1)), key(96, at(1)),
      ],
    }],
    cameraTracks: [{
      cameraId: 'chase',
      keys: [cameraKey(32, 0), cameraKey(64, 2)],
    }],
  }
  return createProject({
    id: 'p-beat-sheets',
    name: 'Beat sheets fixture',
    parts: [
      createPart({
        id: 'hero',
        name: 'Hero',
        parentGroupId: null,
        transform: transform(at(-2)),
        mesh: createBoxMesh({ idPrefix: 'hero' }),
      }),
    ],
    cameras: [WIDE, CHASE, CLOSE],
    clips: [clip],
  })
}

function storyboardBeats(): BeatContactSheetBeatInput[] {
  return Array.from({ length: 12 }, (_, index) => ({
    id: `beat-${String(index + 1).padStart(2, '0')}`,
    startFrame: index * 8,
    endFrameExclusive: (index + 1) * 8,
    label: STORYBOARD_LABELS[index],
    ...(index === 9 ? { keyFrame: index * 8 + 4 } : {}),
  }))
}

function baseSpec(overrides: Partial<BeatContactSheetSpec> = {}): BeatContactSheetSpec {
  return {
    baseRevision: 0,
    clipId: 'storyboard',
    subjectIds: ['hero'],
    beats: storyboardBeats(),
    maxSamples: 128,
    width: 320,
    height: 320,
    ...overrides,
  }
}

function assertCoverageIdentity(report: ReturnType<typeof planBeatContactSheets>): void {
  expect(report.coverage.scheduled).toBe(
    report.coverage.inspected + report.coverage.omitted + report.coverage.unavailable,
  )
  expect(report.coverage.inspectedSampleIds).toHaveLength(report.coverage.inspected)
  // Beat rows count cells only and must sum to the report-level cell totals.
  for (const field of ['scheduled', 'inspected', 'omitted', 'unavailable'] as const) {
    expect(report.beats.reduce((sum, beat) => sum + beat[field], 0),
      `sum(beats[].${field})`).toBe(report.coverage[field])
  }
  for (const beat of report.beats) {
    expect(beat.scheduled).toBe(beat.inspected + beat.omitted + beat.unavailable)
    expect(beat.inspected).toBe(beat.selectedSampleIds.length)
    expect(beat.inspected).toBeLessThanOrEqual(beat.scheduled)
    expect(beat.omitted).toBeLessThanOrEqual(beat.scheduled)
    expect(beat.unavailable).toBeLessThanOrEqual(beat.scheduled)
  }
  expect(report.renderCallCount).toBe(0)
  expect(report.filesCreated).toBe(0)
}

function sourceAnalysis(document: ProjectDocument, spec: BeatContactSheetSpec): ShotAnalysisReport {
  return analyzeShotRange(document, {
    baseRevision: spec.baseRevision,
    clipId: spec.clipId,
    subjectIds: spec.subjectIds,
    beats: spec.beats?.map(({ id, startFrame, endFrameExclusive }) =>
      ({ id, startFrame, endFrameExclusive })),
    width: spec.width,
    height: spec.height,
    maxSamples: spec.maxSamples,
    ...(spec.source === undefined ? {} : { source: spec.source }),
  })
}

describe('beat contact sheets: twelve-beat review paged 9 + 3', () => {
  it('pages twelve representative cells into 9 and 3 with stable source mapping and consistent framing', () => {
    const document = storyboardDocument()
    const before = JSON.stringify(document)
    const spec = baseSpec()
    const report = planBeatContactSheets(document, spec)
    const analysis = sourceAnalysis(document, spec)
    const sampleById = new Map(analysis.samples.map((sample) => [sample.sampleId, sample]))

    assertCoverageIdentity(report)
    expect(report.kind).toBe('beat-contact-sheets')
    expect(report.analysisVerdict).toBe('sampled-pass')
    expect(report.coverage.status).toBe('complete-sampled')
    expect(report.coverage.scheduled).toBe(12)
    expect(report.coverage.inspected).toBe(12)
    expect(report.coverage.omitted).toBe(0)
    expect(report.coverage.unavailable).toBe(0)
    expect(report.nextPageCursor).toBeNull()

    expect(report.pages).toHaveLength(2)
    expect(report.pages[0]!.cells).toHaveLength(9)
    expect(report.pages[1]!.cells).toHaveLength(3)
    expect(report.pages[0]!.pageIndex).toBe(0)
    expect(report.pages[1]!.pageIndex).toBe(1)

    // Same gate, cell resolution and sheet geometry on every page.
    expect(report.pages[0]!.geometry).toEqual(report.pages[1]!.geometry)
    expect(report.pages[0]!.geometry).toEqual({
      columns: 3, rows: 3, slots: 9,
      width: 960, height: 960, cellWidth: 320, cellHeight: 320,
    })
    expect(report.pages[0]!.gate).toEqual(report.pages[1]!.gate)
    expect(report.pages[0]!.gate).toEqual({ width: 320, height: 320, aspect: 1 })
    expect(report.pages[0]!.nativeSheetRequest.settings)
      .toEqual(report.pages[1]!.nativeSheetRequest.settings)
    for (const page of report.pages) {
      expect(page.geometry.width).toBeLessThanOrEqual(1024)
      expect(page.geometry.height).toBeLessThanOrEqual(1024)
      expect(page.cellCount).toBeLessThanOrEqual(9)
      for (const cell of page.cells) {
        expect(cell.width).toBe(320)
        expect(cell.height).toBe(320)
        expect(cell.x).toBe(cell.column * 320)
        expect(cell.y).toBe(cell.row * 320)
      }
    }

    // Every cell maps to one exact A6 sample with matching time, frame and dimensions.
    const allCells = report.pages.flatMap((page) => page.cells)
    expect(new Set(allCells.map((cell) => cell.beatId)).size).toBe(12)
    for (const cell of allCells) {
      const sample = sampleById.get(cell.sampleId)
      expect(sample, cell.sampleId).toBeDefined()
      expect(cell.sourceFrame).toBe(sample!.sourceFrame)
      expect(cell.outputIndex).toBe(sample!.outputIndex)
      expect(cell.outputSeconds).toBe(sample!.outputSeconds)
      expect(cell.sourceSeconds).toBeCloseTo(cell.sourceFrame / 24, 9)
      expect(cell.cameraId).toBe(sample!.cameraId ?? cell.cameraId)
      expect(cell.parity.matchedDimensions).toBe(true)
      expect(cell.parity.sampleId).toBe(cell.sampleId)
      expect(cell.parity.rendered).toBe(false)
      expect(verifyBeatCellParity(cell, sample!).ok).toBe(true)
    }
    const analysisById = new Map(analysis.samples.map((s) => [s.sampleId, s]))
    for (const page of report.pages) {
      const parity = verifyBeatSheetPageParity(page, [...analysisById.values()])
      expect(parity.cellCount).toBe(page.cells.length)
      expect(parity.matched).toBe(page.cells.length)
      expect(parity.unmatched).toEqual([])
    }
    // Beat-cell counts never inherit A6 output-sample counts.
    expect(report.beats.map((beat) => beat.scheduled)).toEqual(Array(12).fill(1))
    expect(report.beats.map((beat) => beat.inspected)).toEqual(Array(12).fill(1))
    expect(report.beats.map((beat) => beat.omitted)).toEqual(Array(12).fill(0))
    expect(report.beats.map((beat) => beat.unavailable)).toEqual(Array(12).fill(0))
    expect(report.coverage.shotAnalysis.inspected).toBe(analysis.coverage.inspected)

    // Human labels stay in the manifest map, never in measurement rows.
    expect(Object.keys(report.beatLabels)).toHaveLength(12)
    expect(report.beatLabels['beat-01']).toBe('darkness')
    expect(report.beatLabels['beat-12']).toBe('final-hold')
    expect(JSON.stringify(report.pages)).not.toContain('darkness')
    expect(JSON.stringify(report.pages)).not.toContain('final-hold')
    const manifest = formatBeatContactSheetsManifest(report)
    expect(manifest).toContain('beat-01 = darkness')
    expect(manifest).toContain('page 0 cells=9/9')
    expect(manifest).toContain('page 1 cells=3/9')
    expect(manifest).toContain('renderCalls=0 filesCreated=0')
    expect(JSON.stringify(document)).toBe(before)
  })

  it('dedupes repeated poses for work while keeping distinct output timestamps and beat labels', () => {
    const document = storyboardDocument()
    const report = planBeatContactSheets(document, baseSpec())
    const cells = report.pages.flatMap((page) => page.cells)
    // Frames 80..96 are a static hold across beats 11 and 12.
    const holdCells = cells.filter((cell) => cell.sourceFrame >= 80)
    expect(holdCells.length).toBeGreaterThanOrEqual(2)
    expect(new Set(holdCells.map((cell) => cell.evaluatedId)).size).toBe(1)
    expect(report.coverage.uniqueWorkCells).toBeLessThan(report.coverage.inspected)
    expect(report.coverage.dedupedCells).toBeGreaterThanOrEqual(1)
    const first = holdCells[0]!
    const second = holdCells[1]!
    expect(first.workCellId).toBe(first.cellId)
    expect(second.workCellId).toBe(first.cellId)
    expect(second.dedupedFromCellId).toBe(first.cellId)
    expect(second.dedupedFromSampleId).toBe(first.sampleId)
    expect(first.sampleId).not.toBe(second.sampleId)
    expect(first.outputSeconds).not.toBe(second.outputSeconds)
    expect(report.beatLabels[first.beatId]).not.toBe(report.beatLabels[second.beatId])
  })

  it('uses sequence-aware native rendering at authored cuts where a compact cell cannot represent a cut', () => {
    const document = storyboardDocument()
    const report = planBeatContactSheets(document, baseSpec({ cellsPerBeat: 2 }))
    const cells = report.pages.flatMap((page) => page.cells)
    const cutCells = cells.filter((cell) => cell.cutContext)
    expect(cutCells.length).toBeGreaterThan(0)
    for (const cell of cutCells) {
      expect(cell.nativeCell.kind).toBe('sequence')
      expect(cell.nativeCell.renderPreviewCell).toBeNull()
      expect(cell.nativeCell.renderSceneView).toEqual({
        source: { kind: 'sequence' },
        clipId: 'storyboard',
        frame: cell.sourceFrame,
      })
      expect(report.pages.every((page) => page.nativeSheetRequest.sequenceAware)).toBe(true)
    }
    // Frames 31 and 32 straddle the wide -> chase cut; 63/64 straddle chase -> close.
    const beforeCut = cells.find((cell) => cell.sourceFrame === 31)
    const afterCut = cells.find((cell) => cell.sourceFrame === 32)
    expect(beforeCut?.tags).toContain('cut-before')
    expect(afterCut?.tags).toContain('cut-after')
    expect(afterCut?.nativeCell.kind).toBe('sequence')
  })

  it('uses fixed camera cells with compact render_preview descriptors on a cut-free camera source', () => {
    const document = createProject({
      id: 'p-beat-camera',
      name: 'Cut-free camera source',
      parts: [createPart({
        id: 'hero', name: 'Hero', parentGroupId: null,
        transform: transform(at(0)), mesh: createBoxMesh({ idPrefix: 'hero' }),
      })],
      cameras: [WIDE],
      clips: [{
        id: 'storyboard', name: 'Plain', endFrame: 16, loop: false,
        tracks: [{ nodeId: 'hero', keys: [key(0, at(0)), key(16, at(1))] }],
      }],
    })
    const report = planBeatContactSheets(document, baseSpec({
      beats: [
        { id: 'b1', startFrame: 0, endFrameExclusive: 8, label: 'opening' },
        { id: 'b2', startFrame: 8, endFrameExclusive: 16, label: 'closing' },
      ],
      source: { kind: 'camera', cameraId: 'wide' },
    }))
    assertCoverageIdentity(report)
    expect(report.pages).toHaveLength(1)
    const cells = report.pages[0]!.cells
    expect(cells).toHaveLength(2)
    for (const cell of cells) {
      expect(cell.nativeCell.kind).toBe('camera')
      expect(cell.cutContext).toBe(false)
      expect(cell.nativeCell.renderPreviewCell).toEqual({
        cameraId: 'wide', frame: cell.sourceFrame, clipId: 'storyboard', animated: false,
      })
    }
    expect(report.pages[0]!.nativeSheetRequest.sequenceAware).toBe(false)
  })
})

describe('beat contact sheets: representative roles and worst-frame reasons', () => {
  it('selects first/last, key event and cut/extrema roles when cellsPerBeat allows', () => {
    const document = storyboardDocument()
    const report = planBeatContactSheets(document, baseSpec({
      cellsPerBeat: 4,
      maxCells: 48,
    }))
    const cells = report.pages.flatMap((p) => p.cells)
    const roles = cells.map((cell) => cell.selectorRole)
    expect(roles).toContain('first')
    expect(roles).toContain('last')
    expect(roles).toContain('key-event')
    expect(roles).toContain('extreme-key')
    expect(roles).toContain('even')
    expect(cells.some((cell) => cell.tags.includes('cut-before'))).toBe(true)
    expect(cells.some((cell) => cell.tags.includes('cut-after'))).toBe(true)
    const beat5 = cells.filter((cell) => cell.beatId === 'beat-06')
    expect(beat5.map((cell) => cell.selectorRole)).toContain('extreme-key')
    const beat9 = cells.filter((cell) => cell.beatId === 'beat-10')
    expect(beat9.map((cell) => cell.selectorRole)).toContain('key-event')
  })

  it('carries worst-frame reasons from A6 findings without hiding them in labels', () => {
    const document = createProject({
      id: 'p-beat-worst',
      name: 'Jump beat',
      parts: [createPart({
        id: 'hero', name: 'Hero', parentGroupId: null,
        transform: transform(at(0)), mesh: createBoxMesh({ idPrefix: 'hero' }),
      })],
      cameras: [WIDE],
      clips: [{
        id: 'storyboard', name: 'Jump', endFrame: 24, loop: false,
        tracks: [{ nodeId: 'hero', keys: [key(0, at(0)), key(9, at(0)), key(10, at(3)), key(24, at(3))] }],
      }],
    })
    const spec = baseSpec({
      beats: [
        { id: 'b1', startFrame: 0, endFrameExclusive: 12, label: 'steady' },
        { id: 'b2', startFrame: 12, endFrameExclusive: 24, label: 'after-jump' },
      ],
      source: { kind: 'camera', cameraId: 'wide' },
      thresholds: { maxProjectedJumpPxPerStep: 50 },
    })
    const report = planBeatContactSheets(document, spec)
    assertCoverageIdentity(report)
    expect(report.analysisVerdict).toBe('fail')
    expect(report.worstFrameReasons.length).toBeGreaterThan(0)
    expect(report.worstFrameReasons.some((r) => r.kind === 'unmarked-jump')).toBe(true)
    const cellWithReason = report.pages[0]!.cells
      .find((cell) => cell.worstFrameReason?.includes('unmarked-jump'))
    expect(cellWithReason?.worstFrameReason).toContain('unmarked-jump')
    expect(formatBeatContactSheetsManifest(report)).toContain('unmarked-jump')
  })
})

describe('beat contact sheets: paging, revision pin, cancellation and dispatch gate', () => {
  it('pages through a revision-pinned cursor and fails closed on stale cursors', () => {
    const document = storyboardDocument()
    const spec = baseSpec()
    const first = planBeatContactSheets(document, spec, { maxPages: 1 })
    assertCoverageIdentity(first)
    expect(first.pages).toHaveLength(1)
    expect(first.pages[0]!.cells).toHaveLength(9)
    expect(first.coverage.inspected).toBe(12)
    expect(first.coverage.returnedCells).toBe(9)
    expect(first.nextPageCursor).toMatchObject({
      kind: 'beat-contact-sheet-cursor',
      revision: 0,
      nextCellIndex: 9,
      nextPageIndex: 1,
      totalCells: 12,
      specKey: beatContactSheetSpecKey(spec),
    })

    const second = planBeatContactSheets(document, spec, { startCursor: first.nextPageCursor! })
    assertCoverageIdentity(second)
    expect(second.pages).toHaveLength(1)
    expect(second.pages[0]!.pageIndex).toBe(1)
    expect(second.pages[0]!.cells).toHaveLength(3)
    expect(second.coverage.returnedCells).toBe(3)
    expect(second.coverage.inspected).toBe(12)
    expect(second.nextPageCursor).toBeNull()
    expect(second.pages[0]!.cells.map((c) => c.sampleId))
      .toEqual(first.pages[0]!.cells.concat(second.pages[0]!.cells).slice(9).map((c) => c.sampleId))

    const staleRevision = { ...first.nextPageCursor!, revision: 7 }
    expect(() => planBeatContactSheets(document, spec, { startCursor: staleRevision }))
      .toThrowError(expect.objectContaining({ code: 'stale-revision' }))
    expect(() => planBeatContactSheets(document, baseSpec({ cellsPerBeat: 2 }), {
      startCursor: first.nextPageCursor!,
    })).toThrowError(expect.objectContaining({ code: 'stale-revision' }))
    expect(() => assertBeatContactSheetFresh(0, () => 1))
      .toThrowError(expect.objectContaining({ code: 'stale-revision' }))
    expect(assertBeatContactSheetFresh(0, 0)).toBe(0)
  })

  it('rejects stale revision pins and mid-run revision changes before planning cells', () => {
    const document = storyboardDocument()
    const onCellPlanned = vi.fn()
    expect(() => planBeatContactSheets(document, baseSpec(), {
      currentRevision: 7,
      onCellPlanned,
    })).toThrowError(expect.objectContaining({ code: 'stale-revision' }))
    expect(onCellPlanned).not.toHaveBeenCalled()
    expect(() => planBeatContactSheets(document, baseSpec(), { isCurrent: () => false }))
      .toThrowError(expect.objectContaining({ code: 'stale-revision' }))
  })

  it('honors pre-aborted and mid-run cancellation', () => {
    const document = storyboardDocument()
    const preAborted = new AbortController()
    preAborted.abort()
    const onCellPlanned = vi.fn()
    expect(() => planBeatContactSheets(document, baseSpec(), {
      signal: preAborted.signal,
      onCellPlanned,
    })).toThrowError(expect.objectContaining({ code: 'cancelled' }))
    expect(onCellPlanned).not.toHaveBeenCalled()

    const controller = new AbortController()
    let calls = 0
    expect(() => planBeatContactSheets(document, baseSpec(), {
      signal: controller.signal,
      onCellPlanned: () => { calls += 1; controller.abort() },
    })).toThrowError(expect.objectContaining({ code: 'cancelled' }))
    expect(calls).toBe(1)
  })

  it('produces text manifests by default and gates native dispatch behind explicit image opt-in', () => {
    const document = storyboardDocument()
    const textOnly = planBeatContactSheets(document, baseSpec())
    expect(textOnly.requestedImages).toBe(false)
    expect(textOnly.dispatch).toMatchObject({
      requested: false, tool: null, renderCallsIssued: 0, filesCreated: 0,
    })
    expect(textOnly.pages[0]!.nativeSheetRequest.authorized).toBe(false)
    expect(() => buildNativeSheetDispatch(textOnly, 0))
      .toThrowError(expect.objectContaining({ code: 'invalid-input' }))

    const images = planBeatContactSheets(document, baseSpec({ requestImages: true }))
    expect(images.requestedImages).toBe(true)
    expect(images.dispatch).toMatchObject({
      requested: true, tool: 'render_scene', renderCallsIssued: 0, filesCreated: 0,
    })
    expect(images.renderCallCount).toBe(0)
    expect(images.filesCreated).toBe(0)
    const request = buildNativeSheetDispatch(images, 0, 0)
    expect(request.authorized).toBe(true)
    expect(request.views).toHaveLength(9)
    expect(request.baseRevision).toBe(0)
    expect(() => buildNativeSheetDispatch(images, 0, 3))
      .toThrowError(expect.objectContaining({ code: 'stale-revision' }))
    expect(() => buildNativeSheetDispatch(images, 9))
      .toThrowError(expect.objectContaining({ code: 'invalid-input' }))
  })

  it('keeps session state untouched and imports no renderer or file writer', () => {
    const document = storyboardDocument()
    const session = new EditorSession(document)
    const beforeJson = JSON.stringify(document)
    const snapshot = {
      revision: session.revision,
      canUndo: session.canUndo,
      canRedo: session.canRedo,
      committed: session.committedDocument,
    }
    const report = planBeatContactSheets(session.committedDocument, baseSpec({
      baseRevision: session.revision,
      requestImages: true,
    }), { currentRevision: session.revision })
    expect(report.revision).toBe(snapshot.revision)
    expect(session.revision).toBe(snapshot.revision)
    expect(session.canUndo).toBe(snapshot.canUndo)
    expect(session.canRedo).toBe(snapshot.canRedo)
    expect(session.committedDocument).toBe(snapshot.committed)
    expect(JSON.stringify(document)).toBe(beforeJson)

    const source = readFileSync(new URL('./beatContactSheets.ts', import.meta.url), 'utf8')
    for (const forbidden of [
      'turntableRenderer', 'renderScenePng', 'WebGLRenderer', 'encodePng',
      'render_preview(', 'render_scene(', 'writeFile', 'export_scene',
    ]) {
      expect(source, forbidden).not.toContain(forbidden)
    }
  })
})

describe('beat contact sheets: parity controls', () => {
  it('fails parity closed when the single-frame sample or cell has no resolved cameraId', () => {
    const document = storyboardDocument()
    const spec = baseSpec()
    const report = planBeatContactSheets(document, spec)
    const analysis = sourceAnalysis(document, spec)
    const cell = report.pages[0]!.cells[0]!
    const sample = analysis.samples.find((entry) => entry.sampleId === cell.sampleId)!
    expect(sample.cameraId).not.toBeNull()
    expect(verifyBeatCellParity(cell, sample).ok).toBe(true)

    const nullCameraSample = { ...sample, cameraId: null }
    const againstNullSample = verifyBeatCellParity(cell, nullCameraSample)
    expect(againstNullSample.ok).toBe(false)
    expect(againstNullSample.checks.cameraId).toBe(false)
    expect(againstNullSample.mismatches).toContain('cameraId')

    const nullCameraCell = { ...cell, cameraId: null }
    const againstNullCell = verifyBeatCellParity(nullCameraCell, sample)
    expect(againstNullCell.ok).toBe(false)
    expect(againstNullCell.checks.cameraId).toBe(false)
    expect(verifyBeatSheetPageParity(
      { ...report.pages[0]!, cells: [nullCameraCell] },
      [nullCameraSample],
    ).unmatched).toHaveLength(1)
  })
})

describe('beat contact sheets: explicit partial coverage and validation', () => {
  it('reports partial coverage and omitted cells explicitly under a cell budget', () => {
    const document = storyboardDocument()
    const report = planBeatContactSheets(document, baseSpec({ maxCells: 5 }))
    assertCoverageIdentity(report)
    expect(report.coverage.status).toBe('incomplete')
    expect(report.coverage.inspected).toBe(5)
    expect(report.coverage.omitted).toBe(7)
    expect(report.coverage.omittedSampleIds).toHaveLength(7)
    expect(report.coverage.incompleteReasons.some((r) => r.includes('cell(s) omitted'))).toBe(true)
    expect(report.pages).toHaveLength(1)
    expect(report.pages[0]!.cells).toHaveLength(5)
  })

  it('reports unavailable beats explicitly with a fit source (never a pass)', () => {
    const document = storyboardDocument()
    const report = planBeatContactSheets(document, baseSpec({ source: { kind: 'fit' } }))
    assertCoverageIdentity(report)
    expect(report.coverage.status).toBe('incomplete')
    expect(report.coverage.inspected).toBe(0)
    expect(report.coverage.unavailable).toBe(12)
    expect(report.coverage.unavailableBeatIds).toHaveLength(12)
    expect(report.pages).toEqual([])
    expect(report.coverage.shotAnalysis.inspected).toBe(0)
  })

  it('rejects invalid limits, layouts and beat definitions', () => {
    const document = storyboardDocument()
    const invalid: Array<Partial<BeatContactSheetSpec>> = [
      { baseRevision: -1 },
      { clipId: 'missing' },
      { maxCellsPerPage: 10 },
      { maxCellsPerPage: 0 },
      { maxCells: 0 },
      { cellsPerBeat: 5 },
      { width: 512 }, // 3 * 512 > 1024
      { columns: 4 }, // 4 * 320 > 1024
      { maxSamples: 1025 },
      { source: { kind: 'camera', cameraId: 'missing' } },
      { beats: [
        { id: 'dup', startFrame: 0, endFrameExclusive: 8 },
        { id: 'dup', startFrame: 8, endFrameExclusive: 16 },
      ] },
      { beats: [{ id: 'bad', startFrame: 12, endFrameExclusive: 8 }] },
      { beats: [{ id: 'key', startFrame: 0, endFrameExclusive: 8, keyFrame: 99 }] },
      { beats: [{ id: 'label', startFrame: 0, endFrameExclusive: 8, label: 'x'.repeat(121) }] },
    ]
    for (const patch of invalid) {
      let caught: unknown
      try {
        planBeatContactSheets(document, baseSpec(patch))
      } catch (error) { caught = error }
      expect(caught, JSON.stringify(patch)).toBeInstanceOf(BeatContactSheetError)
      expect((caught as BeatContactSheetError).code, JSON.stringify(patch)).toBe('invalid-input')
    }
  })
})
