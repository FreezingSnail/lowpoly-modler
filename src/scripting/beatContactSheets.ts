/**
 * A7: revision-pinned paged beat contact sheets (bead
 * lowpoly-modler-5pss.4.7).
 *
 * Pure planner built on the A6 `shotAnalysis` library path. It takes
 * storyboard beats (I0 fixture or caller), samples representative frames per
 * beat from an `analyzeShotRange` report, maps each cell to exact source and
 * output time, camera, clip, cut context and worst-frame reasons, dedupes
 * repeated poses for work while preserving every output timestamp, and pages
 * the cells into ≤9-cell sheets with one consistent gate, layout, cell
 * resolution and output clock across every page.
 *
 * Text manifests are the default. No renderer, PNG, snapshot, export or file
 * is created: `renderCallsIssued` and `filesCreated` are always 0. Native sheet
 * requests are plain plan data; `buildNativeSheetDispatch` gates them behind an
 * explicit `requestImages: true` plus a fresh revision pin, so an authorized
 * host may dispatch them without this planner ever touching pixels.
 *
 * Cancellation (`signal`) and moved revisions (`currentRevision`, `isCurrent`,
 * stale `startCursor`) fail closed with `BeatContactSheetError`, never a
 * partial-looking manifest. A sampled pass makes no claim about unseen frames.
 * Human beat labels live only in the `beatLabels` manifest map, never in cell
 * measurement fields.
 */

import { namedCameras, type ProjectDocument } from '../editor/document'
import { deriveShotRegions } from '../editor/shotRegions'
import {
  analyzeShotRange,
  assertShotAnalysisFresh,
  ShotAnalysisError,
  type ShotAnalysisBeatInput,
  type ShotAnalysisFinding,
  type ShotAnalysisReport,
  type ShotAnalysisSample,
  type ShotAnalysisSpec,
  type ShotAnalysisVerdict,
} from './shotAnalysis'
import {
  resolveSequenceCamera,
  shotSourceKey,
  validateClipCameraCuts,
  type ShotSource,
} from '../export/shotResolution'

/** Native contact-sheet limit: at most nine cells per sheet (desktop MCP). */
export const MAX_BEAT_SHEET_CELLS_PER_PAGE = 9
/** Native composite limit: at most 1024 px per side (desktop MCP). */
export const MAX_BEAT_SHEET_SIDE_PX = 1024
/** Default cell/gate resolution; 3 × 3 cells = 960 × 960 px. */
export const DEFAULT_BEAT_SHEET_CELL_SIZE = 320
/** Maximum representative cells selected per beat. */
export const MAX_BEAT_SHEET_CELLS_PER_BEAT = 4
/** Maximum total cells in one review plan. */
export const MAX_BEAT_SHEET_CELLS = 256
/** Maximum pages returned in one call. */
export const MAX_BEAT_SHEET_PAGES = 64

export type BeatContactSheetErrorCode =
  | 'invalid-input'
  | 'stale-revision'
  | 'cancelled'

export class BeatContactSheetError extends Error {
  readonly code: BeatContactSheetErrorCode
  constructor(code: BeatContactSheetErrorCode, message: string) {
    super(message)
    this.name = 'BeatContactSheetError'
    this.code = code
  }
}

function fail(code: BeatContactSheetErrorCode, message: string): never {
  throw new BeatContactSheetError(code, message)
}

function rethrowAnalysis(error: unknown): never {
  if (error instanceof ShotAnalysisError) fail(error.code, error.message)
  if (error instanceof BeatContactSheetError) throw error
  fail('invalid-input', error instanceof Error ? error.message : 'Invalid shot analysis input.')
}

export interface BeatContactSheetBeatInput extends ShotAnalysisBeatInput {
  /** Human storyboard label; stored only in the manifest's `beatLabels` map. */
  label?: string
  /** Authored key-event source frame inside this beat. */
  keyFrame?: number
}

/** Extends the A6 shot-analysis spec with beat-sheet paging controls. */
export interface BeatContactSheetSpec
  extends Omit<ShotAnalysisSpec, 'beats' | 'maxSamples'> {
  beats?: readonly BeatContactSheetBeatInput[]
  /** Inspected-sample budget forwarded to A6 (1-1024, default 128). */
  maxSamples?: number
  /** Cells per page (1-9, default 9). */
  maxCellsPerPage?: number
  /** Representative cells per beat (1-4, default 1). */
  cellsPerBeat?: number
  /** Total cell budget across the full review (1-256, default 256). */
  maxCells?: number
  /** Fixed columns per page; default ceil(sqrt(maxCellsPerPage)). */
  columns?: number
  /** Explicit image output opt-in. Default false (text manifest only). */
  requestImages?: boolean
}

export interface BeatContactSheetOptions {
  /** Cancellation signal, rechecked before/while building the plan. */
  signal?: AbortSignal
  /** Current revision (value or provider); mismatch rejects stale. */
  currentRevision?: number | (() => number)
  /** Liveness probe rechecked between beats/pages; false rejects stale. */
  isCurrent?: () => boolean
  /** Stale-pinned continuation cursor from a previous call. */
  startCursor?: BeatSheetCursor
  /** Page-count limit for this call (1-64, default all remaining). */
  maxPages?: number
  /** Fires once per planned cell (before paging/dispatch). */
  onCellPlanned?: (info: {
    cellId: string
    sampleId: string
    beatId: string
    deduped: boolean
  }) => void
}

export interface BeatSheetCursor {
  readonly kind: 'beat-contact-sheet-cursor'
  readonly revision: number
  /** Canonical hash of the full review spec (excluding baseRevision). */
  readonly specKey: string
  /** Page-aligned index into the ordered cell list. */
  readonly nextCellIndex: number
  readonly nextPageIndex: number
  readonly totalCells: number
}

export type BeatCellRole =
  | 'first'
  | 'last'
  | 'key-event'
  | 'cut-before'
  | 'cut-after'
  | 'extreme-key'
  | 'worst-frame'
  | 'even'

/**
 * Exact native sheet cell descriptor. Cut/sequence cells require
 * `render_scene.views[].source: {kind:'sequence'}` because a compact
 * `render_preview` cell with one fixed camera cannot represent an authored
 * hard cut.
 */
export type BeatNativeCell =
  | {
      readonly kind: 'sequence'
      readonly source: { readonly kind: 'sequence' }
      readonly clipId: string
      readonly frame: number
      readonly cameraId: string
      readonly animated: boolean
      readonly width: number
      readonly height: number
      readonly reason: string
      readonly renderSceneView: {
        readonly source: { readonly kind: 'sequence' }
        readonly clipId: string
        readonly frame: number
      }
      readonly renderPreviewCell: null
    }
  | {
      readonly kind: 'camera'
      readonly cameraId: string
      readonly clipId: string
      readonly frame: number
      readonly animated: boolean
      readonly width: number
      readonly height: number
      readonly reason: string
      readonly renderSceneView: {
        readonly cameraId: string
        readonly clipId: string
        readonly frame: number
        readonly animated: boolean
      }
      readonly renderPreviewCell: {
        readonly cameraId: string
        readonly frame: number
        readonly clipId: string
        readonly animated: boolean
      }
    }

/** Library-level single-frame parity hook tied to A6 sample IDs. */
export interface BeatCellParity {
  readonly sampleId: string
  readonly evaluatedId: string
  readonly outputIndex: number
  readonly sourceFrame: number
  readonly outputSeconds: number
  readonly outputDurationSeconds: number
  readonly sourceSeconds: number
  readonly gate: { readonly width: number; readonly height: number; readonly aspect: number }
  readonly viewport: { readonly width: number; readonly height: number; readonly aspect: number }
  readonly matchedDimensions: boolean
  readonly verifiedBy: 'shot-analysis-sample-id'
  /** No pixels were rendered; parity is metadata identity, not a visual verdict. */
  readonly rendered: false
}

export interface BeatCellParityComparison {
  readonly ok: boolean
  readonly cellId: string
  readonly sampleId: string
  readonly checks: {
    readonly sampleId: boolean
    readonly evaluatedId: boolean
    readonly sourceFrame: boolean
    readonly outputIndex: boolean
    readonly outputSeconds: boolean
    readonly dimensions: boolean
    readonly cameraId: boolean
    readonly cutFrame: boolean
  }
  readonly mismatches: readonly string[]
}

export interface BeatContactSheetCell {
  /** Stable measurement identifier (never contains a human label). */
  readonly cellId: string
  readonly index: number
  readonly pageIndex: number
  readonly pageCellIndex: number
  readonly column: number
  readonly row: number
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly beatId: string
  readonly selectorRole: BeatCellRole
  readonly sampleId: string
  readonly evaluatedId: string
  /** Work-dedupe owner cell/sample; output identity stays unique per cell. */
  readonly workCellId: string
  readonly dedupedFromCellId: string | null
  readonly dedupedFromSampleId: string | null
  readonly deduped: boolean
  readonly clipId: string
  readonly sourceFrame: number
  readonly sourceSeconds: number
  readonly outputIndex: number
  readonly outputSeconds: number
  readonly outputDurationSeconds: number
  readonly shotId: string
  readonly cameraId: string | null
  readonly cutFrame: number | null
  readonly cutContext: boolean
  readonly tags: readonly string[]
  readonly worstFrameReason: string | null
  readonly nativeCell: BeatNativeCell
  readonly parity: BeatCellParity
}

export interface BeatSheetGeometry {
  readonly columns: number
  readonly rows: number
  readonly slots: number
  readonly width: number
  readonly height: number
  readonly cellWidth: number
  readonly cellHeight: number
}

export interface BeatNativeSheetSettings {
  readonly repeat: boolean
  readonly speed: number
  readonly direction: ShotAnalysisReport['timing']['direction']
  readonly frameStep: number
  readonly fps: number
  readonly startFrame: number
  readonly endFrame: number
}

/**
 * Plan descriptor for a native sheet call, NOT literal `render_scene`
 * arguments: an authorized host flattens `settings` into top-level timing
 * keys (`repeat`, `speed`, `direction`, `frameStep`, `fps`, `startFrame`,
 * `endFrame`), maps `baseRevision`/`width`/`height`/`columns`/`views` to the
 * tool fields, and drops planner-only fields (`kind`, `gate`, `rows`,
 * `sequenceAware`, `authorized`).
 */
export interface BeatNativeSheetRequest {
  readonly kind: 'beat-native-sheet-request'
  readonly baseRevision: number
  readonly clipId: string
  readonly gate: { readonly width: number; readonly height: number; readonly aspect: number }
  readonly width: number
  readonly height: number
  readonly columns: number
  readonly rows: number
  readonly views: readonly BeatNativeCell['renderSceneView'][]
  readonly settings: BeatNativeSheetSettings
  readonly sequenceAware: boolean
  /** True only when the caller explicitly opted into image output. */
  readonly authorized: boolean
}

export interface BeatContactSheetPage {
  readonly pageIndex: number
  readonly cellCount: number
  /** Identical on every page so framing/gate/cell resolution stay pinned. */
  readonly geometry: BeatSheetGeometry
  readonly gate: { readonly width: number; readonly height: number; readonly aspect: number }
  readonly cells: readonly BeatContactSheetCell[]
  readonly nativeSheetRequest: BeatNativeSheetRequest
  readonly sampleIds: readonly string[]
}

export interface BeatContactSheetDispatch {
  readonly requested: boolean
  readonly tool: 'render_scene' | null
  readonly reason: string
  /** This pure planner never calls a renderer and never writes a file. */
  readonly renderCallsIssued: 0
  readonly filesCreated: 0
}

/**
 * Beat-sheet cell counts for one beat. These count representative *cells*,
 * never A6 output samples; A6 sample-level counts live solely under
 * `coverage.shotAnalysis`.
 */
export interface BeatContactSheetBeatCoverage {
  readonly beatId: string
  readonly analysisStatus: ShotAnalysisVerdict
  /** Total representative cell candidates for this beat. */
  scheduled: number
  inspected: number
  omitted: number
  unavailable: number
  selectedSampleIds: readonly string[]
  worstFrameReason: string | null
}

export interface BeatContactSheetReport {
  readonly kind: 'beat-contact-sheets'
  readonly revision: number
  readonly clipId: string
  readonly source: { readonly kind: string; readonly cameraId: string | null; readonly sourceId: string }
  readonly gate: { readonly width: number; readonly height: number; readonly aspect: number }
  readonly geometry: BeatSheetGeometry
  readonly timing: ShotAnalysisReport['timing']
  /** Human labels separated from cell measurement data. */
  readonly beatLabels: Readonly<Record<string, string>>
  readonly analysisVerdict: ShotAnalysisVerdict
  readonly coverage: {
    readonly status: 'complete-sampled' | 'incomplete'
    readonly scheduled: number
    readonly inspected: number
    readonly omitted: number
    readonly unavailable: number
    readonly uniqueWorkCells: number
    readonly dedupedCells: number
    readonly returnedCells: number
    readonly inspectedSampleIds: readonly string[]
    readonly omittedSampleIds: readonly string[]
    readonly unavailableBeatIds: readonly string[]
    readonly incompleteReasons: readonly string[]
    readonly shotAnalysis: {
      readonly status: ShotAnalysisReport['coverage']['status']
      readonly scheduled: number
      readonly inspected: number
      readonly omitted: number
      readonly unavailable: number
      readonly uniqueEvaluations: number
      readonly dedupedOutputs: number
    }
  }
  readonly beats: readonly BeatContactSheetBeatCoverage[]
  readonly worstFrameReasons: readonly {
    readonly beatId: string | null
    readonly sampleId: string
    readonly kind: ShotAnalysisFinding['kind']
    readonly severity: ShotAnalysisFinding['severity']
    readonly detail: string
    readonly suggestedOwner: ShotAnalysisFinding['suggestedOwner']
  }[]
  readonly pages: readonly BeatContactSheetPage[]
  readonly dispatch: BeatContactSheetDispatch
  readonly requestedImages: boolean
  readonly renderCallCount: 0
  readonly filesCreated: 0
  readonly caveats: readonly string[]
  readonly nextPageCursor: BeatSheetCursor | null
}

/** Deterministic canonical key binding a continuation cursor to its spec. */
export function beatContactSheetSpecKey(spec: BeatContactSheetSpec): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical)
    if (value !== null && typeof value === 'object') {
      const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      return Object.fromEntries(entries.map(([k, v]) => [k, canonical(v)]))
    }
    return value
  }
  const { baseRevision: _baseRevision, ...rest } = spec
  void _baseRevision
  return JSON.stringify(canonical(rest))
}

/** Reject a stale cursor/report against the live revision (or expected pin). */
export function assertBeatContactSheetFresh(
  revision: number,
  currentRevision: number | (() => number),
): number {
  const live = typeof currentRevision === 'function' ? currentRevision() : currentRevision
  if (live !== revision) {
    fail(
      'stale-revision',
      `Stale beat contact sheets: pinned revision ${revision}, current revision ${live}. Re-inspect before continuing.`,
    )
  }
  return revision
}

/** Verify one planned cell against its A6 single-frame sample row. */
export function verifyBeatCellParity(
  cell: BeatContactSheetCell,
  sample: ShotAnalysisSample,
): BeatCellParityComparison {
  const checks = {
    sampleId: cell.sampleId === sample.sampleId,
    evaluatedId: cell.evaluatedId === sample.evaluatedId,
    sourceFrame: cell.sourceFrame === sample.sourceFrame,
    outputIndex: cell.outputIndex === sample.outputIndex,
    outputSeconds: cell.outputSeconds === sample.outputSeconds,
    dimensions: cell.width === sample.viewport.width && cell.height === sample.viewport.height,
    cameraId: sample.cameraId !== null && cell.cameraId === sample.cameraId,
    cutFrame: cell.cutFrame === sample.cutFrame,
  }
  const mismatches = Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([key]) => key)
  return { ok: mismatches.length === 0, cellId: cell.cellId, sampleId: sample.sampleId, checks, mismatches }
}

/** Verify every cell on a page against single-frame A6 sample rows. */
export function verifyBeatSheetPageParity(
  page: BeatContactSheetPage,
  samples: readonly ShotAnalysisSample[],
): { pageIndex: number; cellCount: number; matched: number; unmatched: BeatCellParityComparison[] } {
  const byId = new Map(samples.map((sample) => [sample.sampleId, sample]))
  const unmatched: BeatCellParityComparison[] = []
  let matched = 0
  for (const cell of page.cells) {
    const sample = byId.get(cell.sampleId)
    if (sample === undefined) {
      unmatched.push({
        ok: false,
        cellId: cell.cellId,
        sampleId: cell.sampleId,
        checks: {
          sampleId: false, evaluatedId: false, sourceFrame: false,
          outputIndex: false, outputSeconds: false, dimensions: false,
          cameraId: false, cutFrame: false,
        },
        mismatches: ['sample-missing'],
      })
      continue
    }
    const comparison = verifyBeatCellParity(cell, sample)
    if (comparison.ok) matched += 1
    else unmatched.push(comparison)
  }
  return { pageIndex: page.pageIndex, cellCount: page.cells.length, matched, unmatched }
}

interface Candidate {
  readonly beatId: string
  readonly startFrame: number
  readonly endFrameExclusive: number
  readonly role: BeatCellRole
  readonly sample: ShotAnalysisSample
  readonly worstFrameReason: string | null
}

function clampedReason(detail: string): string {
  return detail.length > 240 ? `${detail.slice(0, 237)}...` : detail
}

function reasonForSample(
  sample: ShotAnalysisSample,
  findings: readonly ShotAnalysisFinding[],
): string | null {
  const rank = (severity: ShotAnalysisFinding['severity']): number =>
    severity === 'fail' ? 0 : severity === 'unknown' ? 1 : 2
  const matching = findings
    .filter((f) => f.sampleId === sample.sampleId)
    .sort((a, b) => rank(a.severity) - rank(b.severity))
  if (matching[0] !== undefined) {
    return `${matching[0].kind}: ${clampedReason(matching[0].detail)}`
  }
  // Fall back to the beat's worst actionable finding, labeled as beat context.
  const beatWorst = findings
    .filter((f) => f.beatId === sample.beatId && f.severity !== 'deliberate')
    .sort((a, b) => rank(a.severity) - rank(b.severity))[0]
  if (beatWorst !== undefined) {
    return `beat-worst ${beatWorst.kind}: ${clampedReason(beatWorst.detail)}`
  }
  return null
}

function nearestSample(samples: readonly ShotAnalysisSample[], frame: number): ShotAnalysisSample {
  let best = samples[0]!
  let bestDist = Infinity
  for (const sample of samples) {
    const dist = Math.abs(sample.sourceFrame - frame)
    if (dist < bestDist) { bestDist = dist; best = sample }
  }
  return best
}

function selectBeatCandidates(
  beat: BeatContactSheetBeatInput,
  analysis: ShotAnalysisReport,
  cellsPerBeat: number,
): Candidate[] {
  const beatSamples = analysis.samples
    .filter((sample) => sample.beatId === beat.id)
    .sort((a, b) => a.outputIndex - b.outputIndex)
  if (beatSamples.length === 0) return []
  const chosen = new Map<number, BeatCellRole>()
  const take = (sample: ShotAnalysisSample | undefined, role: BeatCellRole): void => {
    if (sample !== undefined && !chosen.has(sample.outputIndex)) {
      chosen.set(sample.outputIndex, role)
    }
  }

  // Priority: first/last displayed in beat, key event, cut sides,
  // authored-key extrema, worst-frame finding, then even remainder.
  take(beatSamples[0], 'first')
  take(beatSamples[beatSamples.length - 1], 'last')
  if (beat.keyFrame !== undefined) {
    take(nearestSample(beatSamples, beat.keyFrame), 'key-event')
  } else {
    const cue = beatSamples.find((s) => s.tags.includes('cue-boundary'))
    if (cue !== undefined) take(cue, 'key-event')
    else {
      const beatSampleIds = new Set(beatSamples.map((s) => s.sampleId))
      const cutIn = analysis.cutTransitions.find((t) => beatSampleIds.has(t.toSampleId))
      if (cutIn !== undefined) {
        take(beatSamples.find((s) => s.sampleId === cutIn.toSampleId), 'key-event')
      }
    }
  }
  for (const sample of beatSamples) {
    if (sample.tags.includes('cut-before')) take(sample, 'cut-before')
  }
  for (const sample of beatSamples) {
    if (sample.tags.includes('cut-after')) take(sample, 'cut-after')
  }
  for (const sample of beatSamples) {
    if (sample.tags.includes('extreme-key')) take(sample, 'extreme-key')
  }
  const failing = analysis.findings
    .filter((f) => f.beatId === beat.id && f.severity !== 'deliberate')
    .sort((a, b) => (a.severity === 'fail' ? 0 : 1) - (b.severity === 'fail' ? 0 : 1))
  for (const finding of failing) {
    const sample = beatSamples.find((s) => s.sampleId === finding.sampleId)
    if (sample !== undefined) take(sample, 'worst-frame')
    if (chosen.size >= cellsPerBeat) break
  }
  const remaining = beatSamples.filter((sample) => !chosen.has(sample.outputIndex))
  const slots = cellsPerBeat - chosen.size
  if (slots > 0 && remaining.length > 0) {
    const count = Math.min(slots, remaining.length)
    const stride = remaining.length / count
    for (let k = 0; k < count; k += 1) {
      const pos = Math.min(remaining.length - 1, Math.floor((k + 0.5) * stride))
      take(remaining[pos], 'even')
    }
  }

  const byOutput = new Map(beatSamples.map((s) => [s.outputIndex, s]))
  return [...chosen.entries()]
    .sort((a, b) => a[0] - b[0])
    .slice(0, cellsPerBeat)
    .map(([outputIndex, role]) => {
      const sample = byOutput.get(outputIndex)!
      return {
        beatId: beat.id,
        startFrame: beat.startFrame,
        endFrameExclusive: beat.endFrameExclusive,
        role,
        sample,
        worstFrameReason: reasonForSample(sample, analysis.findings),
      }
    })
}

function resolveGeometry(
  maxCellsPerPage: number,
  columns: number | undefined,
  cellWidth: number,
  cellHeight: number,
): BeatSheetGeometry {
  const resolvedColumns = columns ?? Math.ceil(Math.sqrt(maxCellsPerPage))
  if (!Number.isSafeInteger(resolvedColumns) || resolvedColumns < 1
    || resolvedColumns > maxCellsPerPage) {
    fail('invalid-input', `columns must be an integer from 1 to ${maxCellsPerPage}.`)
  }
  const rows = Math.ceil(maxCellsPerPage / resolvedColumns)
  const width = resolvedColumns * cellWidth
  const height = rows * cellHeight
  if (width > MAX_BEAT_SHEET_SIDE_PX || height > MAX_BEAT_SHEET_SIDE_PX) {
    fail(
      'invalid-input',
      `Beat contact sheet layout ${width}x${height} exceeds the ${MAX_BEAT_SHEET_SIDE_PX}px per-side limit; reduce cell size, columns or cells per page.`,
    )
  }
  return {
    columns: resolvedColumns,
    rows,
    slots: maxCellsPerPage,
    width,
    height,
    cellWidth,
    cellHeight,
  }
}

function validateCursor(
  cursor: BeatSheetCursor,
  spec: BeatContactSheetSpec,
  maxCellsPerPage: number,
  totalExpected?: number,
): void {
  if (cursor.kind !== 'beat-contact-sheet-cursor'
    || !Number.isSafeInteger(cursor.revision)
    || typeof cursor.specKey !== 'string'
    || !Number.isSafeInteger(cursor.nextCellIndex)
    || cursor.nextCellIndex < 0
    || cursor.nextCellIndex % maxCellsPerPage !== 0
    || !Number.isSafeInteger(cursor.nextPageIndex)
    || cursor.nextPageIndex !== cursor.nextCellIndex / maxCellsPerPage
    || !Number.isSafeInteger(cursor.totalCells)
    || cursor.totalCells < 0) {
    fail('invalid-input', 'Malformed beat contact sheet cursor.')
  }
  if (cursor.revision !== spec.baseRevision || cursor.specKey !== beatContactSheetSpecKey(spec)) {
    fail(
      'stale-revision',
      'Stale beat contact sheet cursor: revision or canonical spec no longer matches. Re-inspect and replan.',
    )
  }
  if (totalExpected !== undefined
    && (cursor.nextCellIndex > totalExpected || cursor.totalCells !== totalExpected)) {
    fail('stale-revision', 'Stale beat contact sheet cursor: cell index or total no longer matches the current plan.')
  }
}

/**
 * Plan paged beat contact sheets. Text manifest by default; no renderer,
 * pixels, exports or files. Throws `BeatContactSheetError` for invalid input,
 * cancellation and stale pins/cursors.
 */
export function planBeatContactSheets(
  document: ProjectDocument,
  spec: BeatContactSheetSpec,
  options: BeatContactSheetOptions = {},
): BeatContactSheetReport {
  const checkFresh = (): void => {
    if (options.signal?.aborted) fail('cancelled', 'Beat contact sheets cancelled.')
    const current = typeof options.currentRevision === 'function'
      ? options.currentRevision()
      : options.currentRevision
    if (current !== undefined && current !== spec.baseRevision) {
      fail(
        'stale-revision',
        `Beat contact sheets revision ${spec.baseRevision} is stale; current revision is ${current}. Re-inspect before continuing.`,
      )
    }
    if (options.isCurrent !== undefined && !options.isCurrent()) {
      fail('stale-revision', 'Beat contact sheets revision changed during planning; results were discarded.')
    }
  }

  checkFresh()
  if (!Number.isSafeInteger(spec.baseRevision) || spec.baseRevision < 0) {
    fail('invalid-input', 'Beat contact sheets baseRevision must be a non-negative safe integer.')
  }
  const maxCellsPerPage = spec.maxCellsPerPage ?? MAX_BEAT_SHEET_CELLS_PER_PAGE
  if (!Number.isSafeInteger(maxCellsPerPage) || maxCellsPerPage < 1
    || maxCellsPerPage > MAX_BEAT_SHEET_CELLS_PER_PAGE) {
    fail('invalid-input', `maxCellsPerPage must be an integer from 1 to ${MAX_BEAT_SHEET_CELLS_PER_PAGE}.`)
  }
  const cellsPerBeat = spec.cellsPerBeat ?? 1
  if (!Number.isSafeInteger(cellsPerBeat) || cellsPerBeat < 1
    || cellsPerBeat > MAX_BEAT_SHEET_CELLS_PER_BEAT) {
    fail('invalid-input', `cellsPerBeat must be an integer from 1 to ${MAX_BEAT_SHEET_CELLS_PER_BEAT}.`)
  }
  const maxCells = spec.maxCells ?? MAX_BEAT_SHEET_CELLS
  if (!Number.isSafeInteger(maxCells) || maxCells < 1 || maxCells > MAX_BEAT_SHEET_CELLS) {
    fail('invalid-input', `maxCells must be an integer from 1 to ${MAX_BEAT_SHEET_CELLS}.`)
  }
  const maxPages = options.maxPages ?? MAX_BEAT_SHEET_PAGES
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > MAX_BEAT_SHEET_PAGES) {
    fail('invalid-input', `maxPages must be an integer from 1 to ${MAX_BEAT_SHEET_PAGES}.`)
  }
  const width = spec.width ?? DEFAULT_BEAT_SHEET_CELL_SIZE
  const height = spec.height ?? DEFAULT_BEAT_SHEET_CELL_SIZE
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)
    || width < 1 || height < 1
    || width > MAX_BEAT_SHEET_SIDE_PX || height > MAX_BEAT_SHEET_SIDE_PX) {
    fail('invalid-input', 'Beat contact sheet gate dimensions must be integers from 1 to 1024.')
  }
  const geometry = resolveGeometry(maxCellsPerPage, spec.columns, width, height)
  const clip = document.clips.find((candidate) => candidate.id === spec.clipId)
  if (clip === undefined) fail('invalid-input', `unknown clip "${spec.clipId}"`)

  const beats: readonly BeatContactSheetBeatInput[] = spec.beats ?? deriveShotRegions(clip!)
    .map((region) => ({
      id: region.derivedId,
      startFrame: region.startFrame,
      endFrameExclusive: region.endFrameExclusive,
      label: region.name ?? undefined,
    }))
  const seenBeats = new Set<string>()
  for (const beat of beats) {
    if (typeof beat.id !== 'string' || beat.id.trim().length === 0 || seenBeats.has(beat.id)) {
      fail('invalid-input', `Beat contact sheet beat id "${String(beat.id)}" must be distinct and non-blank.`)
    }
    seenBeats.add(beat.id)
    if (!Number.isSafeInteger(beat.startFrame) || !Number.isSafeInteger(beat.endFrameExclusive)
      || beat.startFrame < 0 || beat.endFrameExclusive <= beat.startFrame
      || beat.endFrameExclusive > clip!.endFrame) {
      fail('invalid-input', `Beat contact sheet beat "${beat.id}" range is outside the clip.`)
    }
    if (beat.label !== undefined && (typeof beat.label !== 'string' || beat.label.length > 120)) {
      fail('invalid-input', `Beat contact sheet beat "${beat.id}" label must be a string of at most 120 characters.`)
    }
    if (beat.keyFrame !== undefined
      && (!Number.isSafeInteger(beat.keyFrame)
        || beat.keyFrame < beat.startFrame
        || beat.keyFrame >= beat.endFrameExclusive)) {
      fail('invalid-input', `Beat contact sheet beat "${beat.id}" keyFrame is outside its range.`)
    }
  }
  for (let i = 1; i < beats.length; i += 1) {
    if (beats[i]!.startFrame < beats[i - 1]!.endFrameExclusive) {
      fail('invalid-input', 'Beat contact sheet beats must be ordered and non-overlapping.')
    }
  }
  const beatLabels: Record<string, string> = {}
  for (const beat of beats) {
    if (beat.label !== undefined) beatLabels[beat.id] = beat.label
  }

  let validatedCuts: ReturnType<typeof validateClipCameraCuts>
  try {
    validatedCuts = validateClipCameraCuts(document, clip!)
  } catch (error) {
    fail('invalid-input', error instanceof Error ? error.message : 'Camera cut lane is invalid.')
  }
  const source: ShotSource = spec.source
    ?? (validatedCuts.length > 0 ? { kind: 'sequence' } : { kind: 'fit' })
  if (source.kind === 'camera'
    && !namedCameras(document).some((camera) => camera.id === source.cameraId)) {
    fail('invalid-input', `unknown beat contact sheet camera "${source.cameraId}"`)
  }
  if (source.kind === 'sequence' && validatedCuts.length === 0) {
    fail('invalid-input', `sequence shot source requires camera cuts on clip "${clip!.id}"`)
  }

  // A6 owns sampling, camera/cut resolution, dedupe signatures and coverage.
  const analysisSpec: ShotAnalysisSpec = {
    baseRevision: spec.baseRevision,
    clipId: spec.clipId,
    source,
    subjectIds: spec.subjectIds,
    ...(spec.width === undefined ? {} : { width: spec.width }),
    ...(spec.height === undefined ? {} : { height: spec.height }),
    ...(spec.repeat === undefined ? {} : { repeat: spec.repeat }),
    ...(spec.frameStep === undefined ? {} : { frameStep: spec.frameStep }),
    ...(spec.fps === undefined ? {} : { fps: spec.fps }),
    ...(spec.startFrame === undefined ? {} : { startFrame: spec.startFrame }),
    ...(spec.endFrame === undefined ? {} : { endFrame: spec.endFrame }),
    ...(spec.speed === undefined ? {} : { speed: spec.speed }),
    ...(spec.direction === undefined ? {} : { direction: spec.direction }),
    ...(spec.maxSamples === undefined ? {} : { maxSamples: spec.maxSamples }),
    ...(spec.maxVertexSamples === undefined ? {} : { maxVertexSamples: spec.maxVertexSamples }),
    ...(spec.safeInset === undefined ? {} : { safeInset: spec.safeInset }),
    ...(spec.thresholds === undefined ? {} : { thresholds: spec.thresholds }),
    ...(spec.deliberateExceptions === undefined ? {} : { deliberateExceptions: spec.deliberateExceptions }),
    ...(spec.deliberateCropSubjectIds === undefined ? {} : { deliberateCropSubjectIds: spec.deliberateCropSubjectIds }),
    ...(spec.cuts === undefined ? {} : { cuts: spec.cuts }),
    ...(spec.hiddenPartIds === undefined ? {} : { hiddenPartIds: spec.hiddenPartIds }),
    beats: beats.map(({ id, startFrame, endFrameExclusive }) =>
      ({ id, startFrame, endFrameExclusive })),
  }
  let analysis: ShotAnalysisReport
  try {
    analysis = analyzeShotRange(document, analysisSpec, {
      signal: options.signal,
      currentRevision: options.currentRevision,
      isCurrent: options.isCurrent,
    })
    assertShotAnalysisFresh(analysis, spec.baseRevision)
  } catch (error) {
    rethrowAnalysis(error)
  }
  checkFresh()

  // Beat rows count representative cells only, starting from zero; A6's
  // output-sample counts stay exclusively in coverage.shotAnalysis.
  const beatCoverages: BeatContactSheetBeatCoverage[] = beats.map((beat) => {
    const analysisBeat = analysis.beats.find((entry) => entry.id === beat.id)
    return {
      beatId: beat.id,
      analysisStatus: analysisBeat?.status ?? 'unknown',
      scheduled: 0,
      inspected: 0,
      omitted: 0,
      unavailable: 0,
      selectedSampleIds: [],
      worstFrameReason: null,
    }
  })

  // ---- Candidate selection per beat. ----
  const candidates: Candidate[] = []
  const unavailableBeatIds: string[] = []
  const allCells: BeatContactSheetCell[] = []
  const omittedCandidates: Array<{ beatId: string; sampleId: string | null; reason: string }> = []
  const unavailableCandidates: Array<{ beatId: string; sampleId: string | null; reason: string }> = []
  const workOwners = new Map<string, { cellId: string; sampleId: string }>()
  for (const beat of beats) {
    checkFresh()
    const beatCoverage = beatCoverages.find((entry) => entry.beatId === beat.id)!
    const selected = selectBeatCandidates(beat, analysis, cellsPerBeat)
    if (selected.length === 0) {
      const reason = `unavailable: no inspected samples for beat "${beat.id}" (${analysis.coverage.incompleteReasons[0] ?? 'shot camera unavailable'})`
      unavailableBeatIds.push(beat.id)
      unavailableCandidates.push({ beatId: beat.id, sampleId: null, reason })
      beatCoverage.worstFrameReason = reason
      continue
    }
    candidates.push(...selected)
    beatCoverage.worstFrameReason = selected.find((entry) => entry.worstFrameReason !== null)?.worstFrameReason ?? null
  }
  checkFresh()

  // ---- Build cells (work dedupe by A6 evaluatedId; output times preserved). ----
  const duty = (beatId: string, sample: ShotAnalysisSample | undefined, reason: string): void => {
    unavailableCandidates.push({ beatId, sampleId: sample?.sampleId ?? null, reason })
  }

  for (const candidate of candidates) {
    checkFresh()
    if (allCells.length >= maxCells) {
      omittedCandidates.push({
        beatId: candidate.beatId,
        sampleId: candidate.sample.sampleId,
        reason: 'cell-budget: global maxCells reached',
      })
      continue
    }
    const sample = candidate.sample
    const cutFramesInBeat = validatedCuts.filter(
      (cut) => cut.frame >= candidate.startFrame && cut.frame < candidate.endFrameExclusive,
    )
    const cutContext = sample.tags.includes('cut-before')
      || sample.tags.includes('cut-after')
      || sample.cutFrame !== null
      || cutFramesInBeat.length > 0
      || analysis.cutTransitions.some(
        (transition) => transition.fromSampleId === sample.sampleId
          || transition.toSampleId === sample.sampleId,
      )
    const useSequence = source.kind === 'sequence' || validatedCuts.length > 0 || cutContext
    let cameraId: string | null
    let animated: boolean
    let nativeCell: BeatNativeCell
    if (useSequence) {
      let resolved: ReturnType<typeof resolveSequenceCamera>
      try {
        resolved = resolveSequenceCamera(document, clip!, sample.sourceFrame)
      } catch (error) {
        duty(
          candidate.beatId,
          sample,
          `sequence-camera-unavailable: ${error instanceof Error ? error.message : 'unknown'}`,
        )
        continue
      }
      cameraId = resolved.cameraId
      animated = resolved.animated
      nativeCell = {
        kind: 'sequence',
        source: { kind: 'sequence' },
        clipId: clip!.id,
        frame: sample.sourceFrame,
        cameraId: resolved.cameraId,
        animated: resolved.animated,
        width,
        height,
        reason: cutContext
          ? 'cut-context: sequence-aware native source required (compact cell cannot represent a cut)'
          : 'sequence-lane: authored camera cuts resolved by native sequence source',
        renderSceneView: { source: { kind: 'sequence' }, clipId: clip!.id, frame: sample.sourceFrame },
        renderPreviewCell: null,
      }
    } else {
      cameraId = sample.cameraId ?? (source.kind === 'camera' ? source.cameraId : null)
      if (cameraId === null) {
        duty(candidate.beatId, sample, 'shot-camera-unavailable: no resolved camera for this sample')
        continue
      }
      animated = source.kind === 'camera' && source.animated === true
      nativeCell = {
        kind: 'camera',
        cameraId,
        clipId: clip!.id,
        frame: sample.sourceFrame,
        animated,
        width,
        height,
        reason: 'explicit-saved-camera: fixed camera lane',
        renderSceneView: { cameraId, clipId: clip!.id, frame: sample.sourceFrame, animated },
        renderPreviewCell: { cameraId, frame: sample.sourceFrame, clipId: clip!.id, animated },
      }
    }

    const index = allCells.length
    const cellId = `${candidate.beatId}#${sample.outputIndex}@${sample.sourceFrame}`
    const owner = workOwners.get(sample.evaluatedId)
    const deduped = owner !== undefined
    if (owner === undefined) {
      workOwners.set(sample.evaluatedId, { cellId, sampleId: sample.sampleId })
    }
    const pageIndex = Math.floor(index / maxCellsPerPage)
    const pageCellIndex = index % maxCellsPerPage
    const column = pageCellIndex % geometry.columns
    const row = Math.floor(pageCellIndex / geometry.columns)
    const cell: BeatContactSheetCell = {
      cellId,
      index,
      pageIndex,
      pageCellIndex,
      column,
      row,
      x: column * geometry.cellWidth,
      y: row * geometry.cellHeight,
      width: geometry.cellWidth,
      height: geometry.cellHeight,
      beatId: candidate.beatId,
      selectorRole: candidate.role,
      sampleId: sample.sampleId,
      evaluatedId: sample.evaluatedId,
      workCellId: owner?.cellId ?? cellId,
      dedupedFromCellId: owner?.cellId ?? null,
      dedupedFromSampleId: owner?.sampleId ?? null,
      deduped,
      clipId: clip!.id,
      sourceFrame: sample.sourceFrame,
      sourceSeconds: sample.sourceSeconds,
      outputIndex: sample.outputIndex,
      outputSeconds: sample.outputSeconds,
      outputDurationSeconds: sample.outputDurationSeconds,
      shotId: sample.shotId,
      cameraId,
      cutFrame: sample.cutFrame,
      cutContext,
      tags: [...sample.tags],
      worstFrameReason: candidate.worstFrameReason,
      nativeCell,
      parity: {
        sampleId: sample.sampleId,
        evaluatedId: sample.evaluatedId,
        outputIndex: sample.outputIndex,
        sourceFrame: sample.sourceFrame,
        outputSeconds: sample.outputSeconds,
        outputDurationSeconds: sample.outputDurationSeconds,
        sourceSeconds: sample.sourceSeconds,
        gate: analysis.gate,
        viewport: sample.viewport,
        matchedDimensions: sample.viewport.width === geometry.cellWidth
          && sample.viewport.height === geometry.cellHeight,
        verifiedBy: 'shot-analysis-sample-id',
        rendered: false,
      },
    }
    allCells.push(cell)
    options.onCellPlanned?.({ cellId, sampleId: sample.sampleId, beatId: candidate.beatId, deduped })
  }
  checkFresh()

  for (const entry of unavailableCandidates) {
    const coverage = beatCoverages.find((c) => c.beatId === entry.beatId)
    if (coverage !== undefined) coverage.unavailable += 1
  }
  for (const entry of omittedCandidates) {
    const coverage = beatCoverages.find((c) => c.beatId === entry.beatId)
    if (coverage !== undefined) coverage.omitted += 1
  }
  for (const cell of allCells) {
    const coverage = beatCoverages.find((c) => c.beatId === cell.beatId)
    if (coverage !== undefined) {
      coverage.inspected += 1
      coverage.selectedSampleIds = [...coverage.selectedSampleIds, cell.sampleId]
    }
  }
  // The cell-candidate denominator is exactly inspected + omitted +
  // unavailable, per beat and overall.
  for (const coverage of beatCoverages) {
    coverage.scheduled = coverage.inspected + coverage.omitted + coverage.unavailable
  }

  const scheduled = allCells.length + omittedCandidates.length + unavailableCandidates.length
  const gate = { width, height, aspect: width / height }
  const settings: BeatNativeSheetSettings = {
    repeat: analysis.timing.repeat,
    speed: analysis.timing.speed,
    direction: analysis.timing.direction,
    frameStep: analysis.timing.frameStep,
    fps: analysis.timing.sampledFps,
    startFrame: analysis.timing.startFrame,
    endFrame: analysis.timing.endFrame,
  }
  const requestedImages = spec.requestImages === true
  const dispatch: BeatContactSheetDispatch = requestedImages
    ? {
        requested: true,
        tool: 'render_scene',
        reason: 'Explicit image output requested; host must dispatch the pinned native render_scene sheets.',
        renderCallsIssued: 0,
        filesCreated: 0,
      }
    : {
        requested: false,
        tool: null,
        reason: 'Text manifest only; no native sheet dispatched and no renderer called.',
        renderCallsIssued: 0,
        filesCreated: 0,
      }

  if (options.startCursor !== undefined) {
    validateCursor(options.startCursor, spec, maxCellsPerPage, allCells.length)
  }
  const startCellIndex = options.startCursor?.nextCellIndex ?? 0
  const firstPageIndex = Math.floor(startCellIndex / maxCellsPerPage)
  const lastCellIndex = Math.min(allCells.length, startCellIndex + maxPages * maxCellsPerPage)
  const slicedCells = allCells.slice(startCellIndex, lastCellIndex)

  const pages: BeatContactSheetPage[] = []
  for (let i = 0; i < slicedCells.length; i += maxCellsPerPage) {
    checkFresh()
    const pageCells = slicedCells.slice(i, i + maxCellsPerPage)
    const pageIndex = firstPageIndex + Math.floor(i / maxCellsPerPage)
    const views = pageCells.map((cell) => cell.nativeCell.renderSceneView)
    pages.push({
      pageIndex,
      cellCount: pageCells.length,
      geometry,
      gate,
      cells: pageCells,
      sampleIds: pageCells.map((cell) => cell.sampleId),
      nativeSheetRequest: {
        kind: 'beat-native-sheet-request',
        baseRevision: spec.baseRevision,
        clipId: clip!.id,
        gate,
        width: geometry.cellWidth,
        height: geometry.cellHeight,
        columns: geometry.columns,
        rows: geometry.rows,
        views,
        settings,
        sequenceAware: views.some((view) => 'source' in view),
        authorized: requestedImages,
      },
    })
  }
  checkFresh()

  const nextPageCursor: BeatSheetCursor | null = lastCellIndex < allCells.length
    ? {
        kind: 'beat-contact-sheet-cursor',
        revision: spec.baseRevision,
        specKey: beatContactSheetSpecKey(spec),
        nextCellIndex: lastCellIndex,
        nextPageIndex: Math.floor(lastCellIndex / maxCellsPerPage),
        totalCells: allCells.length,
      }
    : null

  const incompleteReasons: string[] = [...analysis.coverage.incompleteReasons]
  if (unavailableCandidates.length > 0) {
    incompleteReasons.push(`${unavailableCandidates.length} beat cell(s) unavailable: ${unavailableCandidates[0]!.reason}`)
  }
  if (omittedCandidates.length > 0) {
    incompleteReasons.push(`${omittedCandidates.length} beat cell(s) omitted: ${omittedCandidates[0]!.reason}`)
  }
  const caveats = [
    ...analysis.caveats,
    'Contact-sheet cells are representative beats, not a dense frame review; unsampled frames make no claim.',
    'A library-level parity hook matches each cell to its A6 shotAnalysis.sampleId at matched dimensions; visual parity requires an explicitly requested native single-frame render.',
    ...(requestedImages
      ? []
      : ['Text manifest only: no renderer was called, no image sheet was dispatched, and no file was created.']),
  ]

  return {
    kind: 'beat-contact-sheets',
    revision: spec.baseRevision,
    clipId: clip!.id,
    source: {
      kind: source.kind,
      cameraId: source.kind === 'camera' ? source.cameraId : null,
      sourceId: shotSourceKey(source),
    },
    gate,
    geometry,
    timing: analysis.timing,
    beatLabels,
    analysisVerdict: analysis.verdict,
    coverage: {
      status: incompleteReasons.length > 0 || allCells.length === 0 ? 'incomplete' : 'complete-sampled',
      scheduled,
      inspected: allCells.length,
      omitted: omittedCandidates.length,
      unavailable: unavailableCandidates.length,
      uniqueWorkCells: workOwners.size,
      dedupedCells: allCells.length - workOwners.size,
      returnedCells: slicedCells.length,
      inspectedSampleIds: allCells.map((cell) => cell.sampleId),
      omittedSampleIds: omittedCandidates
        .map((entry) => entry.sampleId ?? `${entry.beatId}:unavailable`),
      unavailableBeatIds: [...new Set([...unavailableBeatIds, ...unavailableCandidates.map((e) => e.beatId)])],
      incompleteReasons,
      shotAnalysis: {
        status: analysis.coverage.status,
        scheduled: analysis.coverage.scheduled,
        inspected: analysis.coverage.inspected,
        omitted: analysis.coverage.omitted,
        unavailable: analysis.coverage.unavailable,
        uniqueEvaluations: analysis.coverage.uniqueEvaluations,
        dedupedOutputs: analysis.coverage.dedupedOutputs,
      },
    },
    beats: beatCoverages,
    worstFrameReasons: analysis.findings.map((finding) => ({
      beatId: finding.beatId,
      sampleId: finding.sampleId,
      kind: finding.kind,
      severity: finding.severity,
      detail: finding.detail,
      suggestedOwner: finding.suggestedOwner,
    })),
    pages,
    dispatch,
    requestedImages,
    renderCallCount: 0,
    filesCreated: 0,
    caveats,
    nextPageCursor,
  }
}

/**
 * Gate native sheet dispatch behind explicit image opt-in and a fresh
 * revision pin. Returns exact render arguments without calling a renderer.
 */
export function buildNativeSheetDispatch(
  report: BeatContactSheetReport,
  pageIndex: number,
  currentRevision?: number | (() => number),
): BeatNativeSheetRequest {
  if (!report.requestedImages) {
    fail(
      'invalid-input',
      'Native sheet dispatch requires explicit requestImages: true; the default path produces a text manifest only.',
    )
  }
  if (currentRevision !== undefined) {
    assertBeatContactSheetFresh(report.revision, currentRevision)
  }
  const page = report.pages.find((entry) => entry.pageIndex === pageIndex)
  if (page === undefined) {
    fail('invalid-input', `Beat contact sheet page ${pageIndex} is not in this report.`)
  }
  if (page.nativeSheetRequest.views.length > MAX_BEAT_SHEET_CELLS_PER_PAGE
    || page.nativeSheetRequest.width * page.nativeSheetRequest.columns > MAX_BEAT_SHEET_SIDE_PX
    || page.nativeSheetRequest.height * page.nativeSheetRequest.rows > MAX_BEAT_SHEET_SIDE_PX) {
    fail('invalid-input', 'Native sheet dispatch exceeds the nine-cell or 1024px sheet limit.')
  }
  return page.nativeSheetRequest
}

/** Bounded text manifest; human labels live in their own section, never in cells. */
export function formatBeatContactSheetsManifest(
  report: BeatContactSheetReport,
  options: { includeReasons?: boolean } = {},
): string {
  const lines: string[] = [
    `beat-contact-sheets revision=${report.revision} clip=${report.clipId} source=${report.source.sourceId}`,
    `gate=${report.gate.width}x${report.gate.height} cell=${report.geometry.cellWidth}x${report.geometry.cellHeight} layout=${report.geometry.columns}x${report.geometry.rows} (${report.geometry.width}x${report.geometry.height})`,
    `coverage scheduled=${report.coverage.scheduled} inspected=${report.coverage.inspected} omitted=${report.coverage.omitted} unavailable=${report.coverage.unavailable} uniqueWork=${report.coverage.uniqueWorkCells} deduped=${report.coverage.dedupedCells}`,
    `analysis=${report.analysisVerdict} sheetCoverage=${report.coverage.status} dispatch=${report.dispatch.requested ? 'authorized-native' : 'text-only'} renderCalls=${report.renderCallCount} filesCreated=${report.filesCreated}`,
    'labels:',
  ]
  for (const [beatId, label] of Object.entries(report.beatLabels)) {
    lines.push(`  ${beatId} = ${label}`)
  }
  for (const page of report.pages) {
    lines.push(`page ${page.pageIndex} cells=${page.cellCount}/${page.geometry.slots}`)
    for (const cell of page.cells) {
      lines.push(
        `  slot=${cell.pageCellIndex} beat=${cell.beatId} role=${cell.selectorRole} sample=${cell.sampleId}`
        + ` source=${cell.sourceFrame} output=${cell.outputIndex}@${cell.outputSeconds.toFixed(4)}s`
        + ` cam=${cell.cameraId ?? 'none'} cut=${cell.cutContext ? 'sequence' : 'fixed'}`
        + ` work=${cell.workCellId}${cell.deduped ? ' (deduped)' : ''}`,
      )
      if (options.includeReasons !== false && cell.worstFrameReason !== null) {
        lines.push(`    worst: ${cell.worstFrameReason}`)
      }
    }
  }
  if (report.coverage.omittedSampleIds.length > 0) {
    lines.push(`omitted: ${report.coverage.omittedSampleIds.join(', ')}`)
  }
  if (report.coverage.unavailableBeatIds.length > 0) {
    lines.push(`unavailable beats: ${report.coverage.unavailableBeatIds.join(', ')}`)
  }
  lines.push(`nextPageCursor: ${report.nextPageCursor === null
    ? 'null'
    : `index=${report.nextPageCursor.nextCellIndex} page=${report.nextPageCursor.nextPageIndex} revision=${report.nextPageCursor.revision}`}`)
  return lines.join('\n')
}
