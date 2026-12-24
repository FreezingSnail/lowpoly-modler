/**
 * A6: revision-pinned framing/motion analysis across shot boundaries,
 * without rendering (bead lowpoly-modler-5pss.4.6).
 *
 * `analyzeShotRange` is the proposed `validate-shot` core: it resolves
 * source and output time, viewport, authored cuts, camera and lens, then
 * samples the first/last displayed frames, both sides of cuts, cue
 * (marker) boundaries, authored-key extrema and an evenly spaced
 * remainder under an explicit sample/vertex budget. Repeated poses
 * (bounce repeats, holds) are evaluated once and reused, while every
 * output timestamp is preserved in its own sample row.
 *
 * Measurements are text facts only: projected vertex bounds and signed
 * edge clearances in pixels, world speeds/accelerations in m/s and
 * m/s^2, shortest-arc quaternion angular rates in deg/s, camera travel
 * in metres and projected subject drift in pixels. Derivatives are
 * split at authored cuts and use actual elapsed *display* time from
 * the GIF-plan schedule (speed, frame step, direction and holds
 * included), never raw source-frame deltas. Bounds cannot establish
 * occlusion. A sampled pass makes no claim about unseen frames.
 *
 * The analysis is read-only by construction: it consumes the document,
 * the native shot resolver (`shotResolution`), the native pose sampler
 * (`animationPose`) and the GIF schedule planner (`gifPlan`), and
 * allocates no renderer, pixels, selection, playhead or undo state.
 * Cancellation throws `cancelled`; a moved revision throws
 * `stale-revision` instead of returning stale results.
 */

import * as THREE from 'three'

import { clipPoseOverrides, resolveClipTracks } from '../editor/animationPose'
import type { AnimationClip } from '../editor/animationTypes'
import { resolveClipFps } from '../editor/clipClock'
import type { ProjectDocument, Vec3 } from '../editor/document'
import { namedCameras } from '../editor/document'
import { collectGroupPartIds, findNode } from '../editor/groupNodes'
import {
  deriveShotRegions,
  shotRegionAtFrame,
  type ShotRegion,
} from '../editor/shotRegions'
import {
  gifSampleSchedule,
  type GifDirection,
  type GifSampleSchedule,
} from '../export/gifPlan'
import {
  resolveShotSourceCamera,
  shotSourceKey,
  validateClipCameraCuts,
  type ShotSource,
} from '../export/shotResolution'
import { visiblePosedBounds } from '../export/turntableFraming'
import { createPartWorldMatrix } from '../scene/sceneMath'

/** Hard cap on inspected samples per analysis (validation bound). */
export const MAX_SHOT_ANALYSIS_SAMPLES = 1024
/** Default inspected-sample budget when the caller omits `maxSamples`. */
export const DEFAULT_SHOT_ANALYSIS_MAX_SAMPLES = 128
/** Default projected-vertex budget across unique evaluations. */
export const DEFAULT_SHOT_ANALYSIS_MAX_VERTEX_SAMPLES = 4_000_000
/** Cap on literal omitted sample ids returned (the count stays exact). */
export const MAX_SHOT_ANALYSIS_LISTED_IDS = 256
/** Default safe-inset fraction (matches the shot-clearance default). */
export const DEFAULT_SHOT_ANALYSIS_SAFE_INSET = 0.05

export type ShotAnalysisErrorCode = 'invalid-input' | 'stale-revision' | 'cancelled'

export class ShotAnalysisError extends Error {
  readonly code: ShotAnalysisErrorCode
  constructor(code: ShotAnalysisErrorCode, message: string) {
    super(message)
    this.name = 'ShotAnalysisError'
    this.code = code
  }
}

export type ShotAnalysisQuaternion = { x: number; y: number; z: number; w: number }

export interface ShotAnalysisThresholdsInput {
  /** World-space subject speed ceiling in meters per second. */
  maxWorldSpeedMps?: number
  /** World-space subject acceleration ceiling in meters per second squared. */
  maxAccelerationMps2?: number
  /** Shortest-arc angular-rate ceiling in degrees per second. */
  maxAngularRateDegPerSec?: number
  /** Camera eye speed ceiling in meters per second. */
  maxCameraSpeedMps?: number
  /** Projected subject-centre drift ceiling in pixels per output second. */
  maxProjectedDriftPxPerSec?: number
  /**
   * Projected centre jump between adjacent displayed outputs, in pixels.
   * Default: one quarter of the smaller gate side per displayed step
   * (source `default-quarter-min-gate-per-step`).
   */
  maxProjectedJumpPxPerStep?: number
  /** Camera eye jump between adjacent displayed outputs, in meters. */
  maxCameraJumpMPerStep?: number
}

export interface ShotAnalysisThreshold {
  value: number | null
  unit: string
  source: string
}

/**
 * A caller-declared deliberate exception; all supplied fields must match.
 * Exceptions only downgrade `fail`-severity findings: an `unknown`
 * finding (unavailable/unmeasured evidence) can never be excepted into
 * a pass.
 */
export interface ShotAnalysisDeliberateException {
  kind?: string
  subjectId?: string
  /** Derived or persisted shot id (beat id). */
  shotId?: string
  sourceFrame?: number
  outputIndex?: number
  reason: string
}

export interface ShotAnalysisBeatInput {
  id: string
  startFrame: number
  endFrameExclusive: number
  name?: string
}

export interface ShotAnalysisSpec {
  /** Required revision pin; stale pins reject before any evaluation. */
  baseRevision: number
  clipId: string
  /**
   * Shot source resolved through the shared resolver. Omitted defaults to
   * a `sequence` source when the clip has camera cuts, otherwise `fit`
   * (which reports every selected sample unavailable — never a pass).
   */
  source?: ShotSource
  /** 1-16 distinct stored part/group subjects. */
  subjectIds: string[]
  /** Analysis gate in pixels (1-1024 per side, default 512). */
  width?: number
  height?: number
  repeat?: boolean
  frameStep?: number
  fps?: number
  startFrame?: number
  endFrame?: number
  speed?: number
  direction?: GifDirection
  /** Inspected-sample budget (1-1024, default 128). */
  maxSamples?: number
  /** Projected-vertex budget across unique evaluations. */
  maxVertexSamples?: number
  /** Safe-inset fraction of the gate in [0, 0.5); default 0.05. */
  safeInset?: number
  thresholds?: ShotAnalysisThresholdsInput
  deliberateExceptions?: readonly ShotAnalysisDeliberateException[]
  /** Subjects whose edge cropping is declared intentional. */
  deliberateCropSubjectIds?: readonly string[]
  /** Caller beats; omitted derives beats from authored shot regions. */
  beats?: readonly ShotAnalysisBeatInput[]
  /** Extra authored cut frames (derivative splitting + cut neighbors). */
  cuts?: readonly number[]
  hiddenPartIds?: readonly string[]
}

export interface ShotAnalysisOptions {
  signal?: AbortSignal
  /** Current revision (value or provider); mismatch rejects stale. */
  currentRevision?: number | (() => number)
  /** Liveness probe rechecked between samples; false rejects stale. */
  isCurrent?: () => boolean
  /** Fires once per attempted selected sample (deduped flag included). */
  onSampleEvaluated?: (info: {
    sampleId: string
    evaluatedId: string | null
    sourceFrame: number
    outputIndex: number
    deduped: boolean
  }) => void
}

export type ShotAnalysisVerdict = 'sampled-pass' | 'fail' | 'unknown'
export type ShotAnalysisFindingSeverity = 'fail' | 'unknown' | 'deliberate'
export type ShotAnalysisOwner =
  | 'cinematographer'
  | 'animation'
  | 'sequence-director'
  | 'reviewer'

export interface ShotAnalysisNextInspection {
  sampleIds: string[]
  outputIndexRange: [number, number] | null
  maxSamples: number
  instruction: string
}

export interface ShotAnalysisFinding {
  id: string
  kind:
    | 'edge-crop'
    | 'edge-clearance'
    | 'depth-unavailable'
    | 'unmarked-jump'
    | 'lens-discontinuity'
    | 'world-speed'
    | 'camera-speed'
    | 'acceleration'
    | 'angular-rate'
    | 'projected-drift'
    | 'intentional-cut'
  severity: ShotAnalysisFindingSeverity
  sampleId: string
  relatedSampleId: string | null
  subjectId: string | null
  beatId: string | null
  sourceFrame: number
  outputIndex: number
  measured: number | null
  unit: string | null
  threshold: ShotAnalysisThreshold | null
  deliberate: { reason: string } | null
  suggestedOwner: ShotAnalysisOwner
  detail: string
  nextInspection: ShotAnalysisNextInspection
}

export interface ShotAnalysisSubjectSample {
  subjectId: string
  partIds: string[]
  status: 'measured' | 'partial-depth' | 'behind-camera' | 'outside-clip' | 'no-geometry' | 'hidden'
  /** True only when every subject vertex projected inside the clip range. */
  measured: boolean
  worldCenter: Vec3 | null
  /** Single-part subjects only; null for groups (no single rotation). */
  worldQuaternion: ShotAnalysisQuaternion | null
  projectedCenterPx: { x: number; y: number } | null
  projectedBoundsPx: {
    minX: number
    minY: number
    maxX: number
    maxY: number
    widthPx: number
    heightPx: number
  } | null
  /** Signed pixels to each gate edge; negative means outside the frame. */
  edgeClearancePx: {
    left: number
    right: number
    top: number
    bottom: number
    min: number
    minEdge: 'left' | 'right' | 'top' | 'bottom'
  } | null
  vertexCount: number
  validVertexCount: number
  invalidVertexCount: number
  behindVertexCount: number
  deliberateCrop: boolean
}

export interface ShotAnalysisCamera {
  cameraId: string | null
  projection: string
  fovDegrees: number | null
  orthoHeight: number | null
  eye: Vec3
  target: Vec3
  up: Vec3
  quaternion: ShotAnalysisQuaternion
  shift: { x: number; y: number }
}

export interface ShotAnalysisSample {
  sampleId: string
  evaluatedId: string
  /** Earlier sample this output reused, or null when freshly evaluated. */
  dedupedFromSampleId: string | null
  outputIndex: number
  sourceFrame: number
  /** Output presentation start in seconds (schedule clock, speed scaled). */
  outputSeconds: number
  outputDurationSeconds: number
  /** Authored source time: sourceFrame / authoredFps. */
  sourceSeconds: number
  shotId: string
  shotIndex: number
  beatId: string | null
  cameraId: string | null
  cutFrame: number | null
  tags: string[]
  viewport: { width: number; height: number; aspect: number }
  camera: ShotAnalysisCamera
  subjects: ShotAnalysisSubjectSample[]
}

export interface ShotAnalysisSubjectDerivative {
  subjectId: string
  worldSpeedMps: number | null
  /** Unit travel direction; null on a pause (zero displacement). */
  travelDirection: Vec3 | null
  travelDirectionReason: string | null
  angularRateDegPerSec: number | null
  projectedDriftPx: number | null
  projectedDriftPxPerSec: number | null
}

export interface ShotAnalysisDerivative {
  fromSampleId: string
  toSampleId: string
  fromOutputIndex: number
  toOutputIndex: number
  fromSourceFrame: number
  toSourceFrame: number
  shotId: string
  elapsedOutputSeconds: number
  sourceFrameDelta: number
  adjacentOutput: boolean
  omittedBetween: number
  cameraSpeedMps: number | null
  cameraTravelDirection: Vec3 | null
  cameraTravelDirectionReason: string | null
  cameraAngularRateDegPerSec: number | null
  lensChanged: boolean
  subjects: ShotAnalysisSubjectDerivative[]
}

export interface ShotAnalysisAcceleration {
  atSampleId: string
  subjectId: string | null
  kind: 'subject' | 'camera'
  accelerationMps2: number
  fromSampleId: string
  toSampleId: string
}

export interface ShotAnalysisCutTransition {
  kind: 'intentional-cut'
  fromSampleId: string
  toSampleId: string
  fromSourceFrame: number
  toSourceFrame: number
  cutFrame: number
  cameraFrom: string | null
  cameraTo: string | null
  projectedDriftPx: number | null
  lensChanged: boolean
}

export interface ShotAnalysisBeatSummary {
  id: string
  shotId: string | null
  cameraId: string | null
  name: string | null
  startFrame: number
  endFrameExclusive: number
  status: ShotAnalysisVerdict
  scheduled: number
  inspected: number
  omitted: number
  unavailable: number
  worst: {
    edgeClearance: { sampleId: string; subjectId: string; minPx: number } | null
    worldSpeed: { sampleId: string; subjectId: string; mps: number } | null
    acceleration: { sampleId: string; subjectId: string | null; mps2: number } | null
    angularRate: { sampleId: string; subjectId: string | null; degPerSec: number } | null
    projectedDrift: { sampleId: string; subjectId: string; pxPerSec: number } | null
    jumpPx: { sampleId: string; subjectId: string; px: number } | null
  }
  cameraTravel: { pathLengthM: number; netDisplacementM: number } | null
  findingIds: string[]
  nextInspection: ShotAnalysisNextInspection
}

export interface ShotAnalysisReport {
  kind: 'shot-analysis'
  revision: number
  clipId: string
  gate: { width: number; height: number; aspect: number }
  source: { kind: string; cameraId: string | null; sourceId: string }
  timing: {
    authoredFps: number
    startFrame: number
    endFrame: number
    repeat: boolean
    direction: GifDirection
    speed: number
    frameStep: number
    sampledFps: number
    effectiveFps: number
    durationSeconds: number
    sourceTicksPerSecond: number
    ticksPerSecond: number
  }
  verdict: ShotAnalysisVerdict
  verdictBasis: string[]
  coverage: {
    status: 'complete-sampled' | 'incomplete'
    scheduled: number
    selected: number
    inspected: number
    omitted: number
    unavailable: number
    uniqueEvaluations: number
    dedupedOutputs: number
    mandatorySelected: number
    mandatoryOmitted: number
    vertexSamples: number
    vertexBudget: number
    inspectedSampleIds: string[]
    omittedSampleIds: string[]
    omittedSampleIdsTruncated: boolean
    unavailableSampleIds: string[]
    unavailableReasons: Array<{ sampleId: string; reason: string }>
    incompleteReasons: string[]
  }
  thresholds: Record<string, ShotAnalysisThreshold>
  units: Record<string, string>
  caveats: string[]
  samples: ShotAnalysisSample[]
  derivatives: ShotAnalysisDerivative[]
  accelerations: ShotAnalysisAcceleration[]
  cutTransitions: ShotAnalysisCutTransition[]
  findings: ShotAnalysisFinding[]
  beats: ShotAnalysisBeatSummary[]
  nextInspection: ShotAnalysisNextInspection
}

function fail(code: ShotAnalysisErrorCode, message: string): never {
  throw new ShotAnalysisError(code, message)
}

function isVec3(value: Vec3): boolean {
  return Number.isFinite(value.x) && Number.isFinite(value.y) && Number.isFinite(value.z)
}

function vecDelta(a: Vec3, b: Vec3): Vec3 {
  return { x: b.x - a.x, y: b.y - a.y, z: b.z - a.z }
}

function vecLength(a: Vec3): number {
  return Math.hypot(a.x, a.y, a.z)
}

/** Shortest-arc angle between two quaternions, in degrees (q ≡ -q). */
function shortestArcDegrees(a: ShotAnalysisQuaternion, b: ShotAnalysisQuaternion): number {
  const qa = new THREE.Quaternion(a.x, a.y, a.z, a.w)
  const qb = new THREE.Quaternion(b.x, b.y, b.z, b.w)
  if (!(qa.length() > 1e-12) || !(qb.length() > 1e-12)) return 0
  qa.normalize()
  qb.normalize()
  const dot = Math.min(1, Math.max(0, Math.abs(qa.dot(qb))))
  return THREE.MathUtils.radToDeg(2 * Math.acos(dot))
}

interface ResolvedSubject {
  subjectId: string
  partIds: string[]
  isPart: boolean
}

interface BeatDef {
  id: string
  shotId: string | null
  cameraId: string | null
  name: string | null
  startFrame: number
  endFrameExclusive: number
}

/**
 * Analyze framing and motion for one scheduled shot range without
 * rendering. Throws `ShotAnalysisError` for invalid input, cancellation
 * and stale revisions; measurement incompleteness is reported in the
 * result (unknown verdict), never thrown and never a pass.
 */
export function analyzeShotRange(
  document: ProjectDocument,
  spec: ShotAnalysisSpec,
  options: ShotAnalysisOptions = {},
): ShotAnalysisReport {
  const checkFresh = (): void => {
    if (options.signal?.aborted) fail('cancelled', 'Shot analysis cancelled.')
    const current = typeof options.currentRevision === 'function'
      ? options.currentRevision()
      : options.currentRevision
    if (current !== undefined && current !== spec.baseRevision) {
      fail(
        'stale-revision',
        `Shot analysis revision ${spec.baseRevision} is stale; current revision is ${current}. Re-inspect before re-running.`,
      )
    }
    if (options.isCurrent !== undefined && !options.isCurrent()) {
      fail('stale-revision', 'Shot analysis revision changed during sampling; results were discarded.')
    }
  }

  // ---- Validate the pin and inputs before any evaluation. ----
  if (!Number.isSafeInteger(spec.baseRevision) || spec.baseRevision < 0) {
    fail('invalid-input', 'Shot analysis baseRevision must be a non-negative safe integer.')
  }
  checkFresh()
  const clip: AnimationClip | undefined = document.clips.find((c) => c.id === spec.clipId)
  if (clip === undefined) fail('invalid-input', `unknown clip "${spec.clipId}"`)
  const foundClip = clip!

  const width = spec.width ?? 512
  const height = spec.height ?? 512
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)
    || width < 1 || height < 1 || width > 1024 || height > 1024) {
    fail('invalid-input', 'Shot analysis gate dimensions must be integers from 1 to 1024.')
  }
  const safeInset = spec.safeInset ?? DEFAULT_SHOT_ANALYSIS_SAFE_INSET
  if (!Number.isFinite(safeInset) || safeInset < 0 || safeInset >= 0.5) {
    fail('invalid-input', 'Shot analysis safeInset must be finite and in [0, 0.5).')
  }
  const maxSamples = spec.maxSamples ?? DEFAULT_SHOT_ANALYSIS_MAX_SAMPLES
  if (!Number.isSafeInteger(maxSamples) || maxSamples < 1 || maxSamples > MAX_SHOT_ANALYSIS_SAMPLES) {
    fail('invalid-input', `Shot analysis maxSamples must be an integer from 1 to ${MAX_SHOT_ANALYSIS_SAMPLES}.`)
  }
  const maxVertexSamples = spec.maxVertexSamples ?? DEFAULT_SHOT_ANALYSIS_MAX_VERTEX_SAMPLES
  if (!Number.isSafeInteger(maxVertexSamples) || maxVertexSamples < 0) {
    fail('invalid-input', 'Shot analysis maxVertexSamples must be a non-negative safe integer.')
  }
  if (!Array.isArray(spec.subjectIds) || spec.subjectIds.length < 1 || spec.subjectIds.length > 16) {
    fail('invalid-input', 'Shot analysis subjectIds must name 1 to 16 subjects.')
  }
  if (new Set(spec.subjectIds).size !== spec.subjectIds.length
    || spec.subjectIds.some((id) => typeof id !== 'string' || id.trim().length === 0)) {
    fail('invalid-input', 'Shot analysis subjectIds must be distinct non-blank ids.')
  }
  const partById = new Map(document.parts.map((p) => [p.id, p]))
  const subjects: ResolvedSubject[] = spec.subjectIds.map((subjectId) => {
    const node = findNode(document, subjectId)
    if (node === undefined) fail('invalid-input', `unknown shot-analysis subject "${subjectId}"`)
    const found = node!
    if ('mesh' in found) return { subjectId, partIds: [subjectId], isPart: true }
    return { subjectId, partIds: collectGroupPartIds(document, subjectId), isPart: false }
  })
  const subjectPartIdSet = new Set<string>()
  for (const subject of subjects) for (const pid of subject.partIds) subjectPartIdSet.add(pid)
  const unionParts = document.parts.filter((p) => subjectPartIdSet.has(p.id))
  const deliberateCropSubjects = new Set(spec.deliberateCropSubjectIds ?? [])
  for (const id of deliberateCropSubjects) {
    if (!spec.subjectIds.includes(id)) {
      fail('invalid-input', `deliberateCropSubjectIds "${id}" is not a declared subject.`)
    }
  }
  const thresholdsIn = spec.thresholds ?? {}
  for (const [key, value] of Object.entries(thresholdsIn)) {
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
      fail('invalid-input', `Shot analysis threshold "${key}" must be finite and non-negative.`)
    }
  }
  for (const exception of spec.deliberateExceptions ?? []) {
    if (typeof exception.reason !== 'string' || exception.reason.trim().length === 0) {
      fail('invalid-input', 'Shot analysis deliberate exceptions require a non-blank reason.')
    }
  }
  const hiddenPartIds = new Set(spec.hiddenPartIds ?? [])
  // Hidden subject parts never reach the projector (or its budget).
  const visibleUnionParts = unionParts.filter((p) => !hiddenPartIds.has(p.id))

  // Authored cuts validate through the shared resolver (sequence source
  // and derivative splitting consume the same validated lane).
  let validatedCuts: Array<{ frame: number; cameraId: string }> = []
  try {
    validatedCuts = validateClipCameraCuts(document, foundClip)
  } catch (error) {
    fail('invalid-input', error instanceof Error ? error.message : 'Camera cut lane is invalid.')
  }
  const extraCuts = [...(spec.cuts ?? [])]
  for (const frame of extraCuts) {
    if (!Number.isSafeInteger(frame) || frame < 0 || frame > foundClip.endFrame) {
      fail('invalid-input', `Shot analysis cut frame ${String(frame)} is outside the clip.`)
    }
  }

  const source: ShotSource = spec.source
    ?? (validatedCuts.length > 0 ? { kind: 'sequence' } : { kind: 'fit' })
  if (source.kind === 'camera'
    && namedCameras(document).every((c) => c.id !== source.cameraId)) {
    fail('invalid-input', `unknown shot-analysis camera "${source.cameraId}"`)
  }
  if (source.kind === 'sequence' && validatedCuts.length === 0) {
    fail('invalid-input', `sequence shot source requires camera cuts on clip "${foundClip.id}"`)
  }
  const sourceId = shotSourceKey(source)

  // Tracks validate once through the native sampler (unknown nodes etc.
  // reject before any sample work, exactly like the export planners).
  try {
    resolveClipTracks(document, foundClip)
  } catch (error) {
    fail('invalid-input', error instanceof Error ? error.message : 'Animation clip is invalid.')
  }

  let schedule: GifSampleSchedule
  try {
    schedule = gifSampleSchedule(foundClip, {
      ...(spec.repeat === undefined ? {} : { repeat: spec.repeat }),
      ...(spec.frameStep === undefined ? {} : { frameStep: spec.frameStep }),
      ...(spec.fps === undefined ? {} : { fps: spec.fps }),
      ...(spec.startFrame === undefined ? {} : { startFrame: spec.startFrame }),
      ...(spec.endFrame === undefined ? {} : { endFrame: spec.endFrame }),
      ...(spec.speed === undefined ? {} : { speed: spec.speed }),
      ...(spec.direction === undefined ? {} : { direction: spec.direction }),
    })
  } catch (error) {
    fail('invalid-input', error instanceof Error ? error.message : 'Shot schedule is invalid.')
  }
  const gifSchedule = schedule!
  const authoredFps = resolveClipFps(foundClip)
  const scheduledCount = gifSchedule.samples.length

  const regions: ShotRegion[] = deriveShotRegions(foundClip)
  const regionAt = (frame: number): ShotRegion =>
    shotRegionAtFrame(regions, frame, foundClip.endFrame)
  const callerCutFrames = [...new Set(extraCuts)].sort((a, b) => a - b)
  const segmentKeyAt = (frame: number): string => {
    const region = regionAt(frame)
    let callerSegment = 0
    for (const cut of callerCutFrames) if (frame >= cut) callerSegment += 1
    return `${region.index}:${callerSegment}`
  }
  const cutFrameAt = (frame: number): number | null => {
    const region = regionAt(frame)
    return region.implicit ? null : region.startFrame
  }

  // ---- Beats (caller ranges or authored shot regions). ----
  let beatDefs: BeatDef[]
  if (spec.beats !== undefined) {
    const seen = new Set<string>()
    beatDefs = spec.beats.map((beat) => {
      if (typeof beat.id !== 'string' || beat.id.trim().length === 0 || seen.has(beat.id)) {
        fail('invalid-input', `Shot analysis beat id "${String(beat.id)}" must be distinct and non-blank.`)
      }
      seen.add(beat.id)
      if (!Number.isSafeInteger(beat.startFrame) || !Number.isSafeInteger(beat.endFrameExclusive)
        || beat.startFrame < 0 || beat.endFrameExclusive <= beat.startFrame
        || beat.endFrameExclusive > foundClip.endFrame) {
        fail('invalid-input', `Shot analysis beat "${beat.id}" range is outside the clip.`)
      }
      return {
        id: beat.id,
        shotId: null,
        cameraId: null,
        name: beat.name ?? null,
        startFrame: beat.startFrame,
        endFrameExclusive: beat.endFrameExclusive,
      }
    })
    for (let i = 1; i < beatDefs.length; i += 1) {
      if (beatDefs[i]!.startFrame < beatDefs[i - 1]!.endFrameExclusive) {
        fail('invalid-input', 'Shot analysis beats must be ordered and non-overlapping.')
      }
    }
  } else {
    beatDefs = regions.map((region) => ({
      id: region.derivedId,
      shotId: region.derivedId,
      cameraId: region.cameraId,
      name: region.name,
      startFrame: region.startFrame,
      endFrameExclusive: region.endFrameExclusive,
    }))
  }
  const beatAt = (frame: number): BeatDef | null => {
    for (const beat of beatDefs) {
      const terminal = frame >= foundClip.endFrame
        && beat.endFrameExclusive === foundClip.endFrame
        && beat === beatDefs[beatDefs.length - 1]
      if ((frame >= beat.startFrame && frame < beat.endFrameExclusive) || terminal) return beat
      // Zero-length terminal region (cut at endFrame) owns the terminal frame.
      if (frame >= foundClip.endFrame && beat.startFrame === foundClip.endFrame) return beat
    }
    return null
  }

  // ---- Sample selection: anchors first, evenly spaced remainder last. ----
  const tagsByIndex = new Map<number, Set<string>>()
  const tag = (index: number, value: string): void => {
    if (index < 0 || index >= scheduledCount) return
    let set = tagsByIndex.get(index)
    if (set === undefined) { set = new Set<string>(); tagsByIndex.set(index, set) }
    set.add(value)
  }
  const nearestOutput = (sourceFrame: number): number => {
    let best = 0
    let bestDist = Infinity
    for (let i = 0; i < scheduledCount; i += 1) {
      const dist = Math.abs(gifSchedule.samples[i]!.sourceFrame - sourceFrame)
      if (dist < bestDist) { bestDist = dist; best = i }
    }
    return best
  }
  tag(0, 'first-displayed')
  tag(scheduledCount - 1, 'last-displayed')
  const transitionPairs: Array<[number, number]> = []
  for (let i = 1; i < scheduledCount; i += 1) {
    const prevFrame = gifSchedule.samples[i - 1]!.sourceFrame
    const frame = gifSchedule.samples[i]!.sourceFrame
    if (segmentKeyAt(prevFrame) !== segmentKeyAt(frame)) {
      tag(i - 1, 'cut-before')
      tag(i, 'cut-after')
      transitionPairs.push([i - 1, i])
    }
  }
  for (const marker of foundClip.markers ?? []) {
    if (marker.frame < gifSchedule.startFrame || marker.frame > gifSchedule.endFrame) continue
    const index = nearestOutput(marker.frame)
    tag(index, 'cue-boundary')
    tag(index - 1, 'cue-neighbor')
    tag(index + 1, 'cue-neighbor')
  }
  const extremeFrames = new Set<number>()
  for (const track of foundClip.tracks ?? []) for (const key of track.keys) extremeFrames.add(key.frame)
  for (const track of foundClip.cameraTracks ?? []) for (const key of track.keys) extremeFrames.add(key.frame)
  for (const frame of [...extremeFrames].sort((a, b) => a - b)) {
    if (frame < gifSchedule.startFrame || frame > gifSchedule.endFrame) continue
    const index = nearestOutput(frame)
    tag(index, 'extreme-key')
    tag(index - 1, 'extreme-neighbor')
    tag(index + 1, 'extreme-neighbor')
  }
  // First/last displayed output inside each beat.
  const beatFirstLast = new Map<string, { first: number; last: number }>()
  for (let i = 0; i < scheduledCount; i += 1) {
    const beat = beatAt(gifSchedule.samples[i]!.sourceFrame)
    if (beat === null) continue
    const entry = beatFirstLast.get(beat.id)
    if (entry === undefined) beatFirstLast.set(beat.id, { first: i, last: i })
    else entry.last = i
  }
  for (const entry of beatFirstLast.values()) {
    tag(entry.first, 'beat-boundary')
    tag(entry.last, 'beat-boundary')
  }

  const mandatoryOrdered: number[] = []
  const pushMandatory = (index: number): void => {
    if (index >= 0 && index < scheduledCount && !mandatoryOrdered.includes(index)) {
      mandatoryOrdered.push(index)
    }
  }
  pushMandatory(0)
  pushMandatory(scheduledCount - 1)
  for (const [before, after] of transitionPairs) { pushMandatory(before); pushMandatory(after) }
  for (const marker of foundClip.markers ?? []) {
    if (marker.frame < gifSchedule.startFrame || marker.frame > gifSchedule.endFrame) continue
    pushMandatory(nearestOutput(marker.frame))
  }
  for (const frame of [...extremeFrames].sort((a, b) => a - b)) {
    if (frame < gifSchedule.startFrame || frame > gifSchedule.endFrame) continue
    pushMandatory(nearestOutput(frame))
  }
  for (const entry of beatFirstLast.values()) { pushMandatory(entry.first); pushMandatory(entry.last) }
  for (const index of [...tagsByIndex.keys()].sort((a, b) => a - b)) pushMandatory(index)

  const mandatorySet = new Set(mandatoryOrdered)
  const selectedSet = new Set<number>(mandatoryOrdered.slice(0, maxSamples))
  if (selectedSet.size < maxSamples) {
    const candidates: number[] = []
    for (let i = 0; i < scheduledCount; i += 1) if (!selectedSet.has(i)) candidates.push(i)
    const slots = Math.min(maxSamples - selectedSet.size, candidates.length)
    if (slots > 0) {
      const stride = candidates.length / slots
      for (let k = 0; k < slots; k += 1) {
        let pos = Math.min(candidates.length - 1, Math.floor((k + 0.5) * stride))
        while (selectedSet.has(candidates[pos]!)) pos = (pos + 1) % candidates.length
        const index = candidates[pos]!
        selectedSet.add(index)
        tag(index, 'even')
      }
    }
  }
  const selectedOrdered = [...selectedSet].sort((a, b) => a - b)

  // ---- Camera resolution context (shared clip bounds, like clearance). ----
  const clipBounds = source.kind === 'camera' || source.kind === 'sequence'
    ? visiblePosedBounds(document)
    : null

  interface PartProjection {
    boundsPx: { minX: number; minY: number; maxX: number; maxY: number } | null
    worldMin: Vec3 | null
    worldMax: Vec3 | null
    vertexCount: number
    validVertexCount: number
    invalidVertexCount: number
    behindVertexCount: number
    worldQuaternion: ShotAnalysisQuaternion | null
  }
  interface EvalCore {
    evaluatedId: string
    camera: ShotAnalysisCamera
    subjects: ShotAnalysisSubjectSample[]
  }

  const frameCache = new Map<number, EvalCore>()
  const signatureCache = new Map<string, EvalCore>()
  let vertexSamples = 0
  let uniqueEvaluations = 0
  const vertexBudgetReasons: string[] = []

  const cameraShiftOf = (camera: { view?: { fullWidth: number; fullHeight: number; offsetX: number; offsetY: number } | null }): { x: number; y: number } => {
    const view = camera.view
    if (view === null || view === undefined || !Number.isFinite(view.fullWidth) || view.fullWidth <= 0
      || !Number.isFinite(view.fullHeight) || view.fullHeight <= 0) {
      return { x: 0, y: 0 }
    }
    return { x: -view.offsetX / view.fullWidth, y: view.offsetY / view.fullHeight }
  }

  const evaluateCore = (sourceFrame: number): EvalCore => {
    const frameCached = frameCache.get(sourceFrame)
    if (frameCached !== undefined) return frameCached
    checkFresh()
    const resolved = resolveShotSourceCamera(source, {
      document,
      clip: foundClip,
      frame: sourceFrame,
      width,
      height,
      ...(clipBounds !== null && !clipBounds.isEmpty() ? { clipBounds } : {}),
    })
    if (resolved === null) {
      throw new Error(source.kind === 'fit'
        ? 'Select an explicit shot camera; fit has no resolved shot camera.'
        : 'Shot camera unavailable at this frame.')
    }
    // R4 (1.17 repair): composed sampling (nested → base → layers →
    // constraints) so diagnostics measure the rendered poses.
    const pose = clipPoseOverrides(document, foundClip, sourceFrame)
    const viewMatrix = new THREE.Matrix4().fromArray([...resolved.viewMatrix])
    const projectionMatrix = new THREE.Matrix4().fromArray([...resolved.projectionMatrix])

    // Cheap signature first (full resolved camera + subject world
    // matrices): repeated poses reuse the projected results without
    // touching their vertices. The signature MUST cover everything the
    // projection depends on — including the framing shift and the
    // exact view/projection matrices (a shift-only animated camera has
    // identical eye/target/quaternion, so omitting shift/projection
    // would collide distinct framings and hide lens discontinuities).
    const matrices = new Map<string, THREE.Matrix4>()
    for (const part of visibleUnionParts) {
      matrices.set(part.id, createPartWorldMatrix(part, document, pose))
    }
    const round9 = (n: number): number => Math.round(n * 1e9)
    const shift = cameraShiftOf(resolved.camera)
    const signatureParts: string[] = [
      String(resolved.cameraId ?? ''),
      String(round9(resolved.position.x)), String(round9(resolved.position.y)), String(round9(resolved.position.z)),
      String(round9(resolved.target.x)), String(round9(resolved.target.y)), String(round9(resolved.target.z)),
      String(resolved.projection), String(resolved.fovDegrees), String(resolved.orthoHeight),
      String(round9(resolved.near)), String(round9(resolved.far)),
      String(round9(shift.x)), String(round9(shift.y)),
      String(round9(resolved.camera.quaternion.x)), String(round9(resolved.camera.quaternion.y)),
      String(round9(resolved.camera.quaternion.z)), String(round9(resolved.camera.quaternion.w)),
      ...resolved.viewMatrix.map((value) => String(round9(value))),
      ...resolved.projectionMatrix.map((value) => String(round9(value))),
    ]
    for (const part of visibleUnionParts) {
      for (const value of matrices.get(part.id)!.elements) signatureParts.push(String(round9(value)))
    }
    const signature = signatureParts.join(',')
    const signatureHit = signatureCache.get(signature)
    if (signatureHit !== undefined) {
      frameCache.set(sourceFrame, signatureHit)
      return signatureHit
    }

    const neededVertices = visibleUnionParts.reduce((sum, part) => sum + part.mesh.vertices.length, 0)
    if (vertexSamples + neededVertices > maxVertexSamples) {
      vertexBudgetReasons.push(
        `vertex-budget: ${neededVertices} more vertex projections would exceed ${maxVertexSamples}.`,
      )
      throw new Error('vertex-budget-exhausted')
    }

    const projectPart = (partId: string): PartProjection => {
      const part = partById.get(partId)!
      const matrix = matrices.get(partId)!
      const decomposePos = new THREE.Vector3()
      const decomposeQuat = new THREE.Quaternion()
      const decomposeScale = new THREE.Vector3()
      matrix.decompose(decomposePos, decomposeQuat, decomposeScale)
      let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity
      let wMin: Vec3 | null = null
      let wMax: Vec3 | null = null
      let valid = 0; let invalid = 0; let behind = 0
      const worldPoint = new THREE.Vector3()
      const viewPoint = new THREE.Vector3()
      for (const vertex of part.mesh.vertices) {
        vertexSamples += 1
        worldPoint.set(vertex.position.x, vertex.position.y, vertex.position.z).applyMatrix4(matrix)
        if (!isVec3({ x: worldPoint.x, y: worldPoint.y, z: worldPoint.z })) { invalid += 1; continue }
        if (wMin === null || wMax === null) {
          wMin = { x: worldPoint.x, y: worldPoint.y, z: worldPoint.z }
          wMax = { ...wMin }
        } else {
          wMin.x = Math.min(wMin.x, worldPoint.x); wMin.y = Math.min(wMin.y, worldPoint.y); wMin.z = Math.min(wMin.z, worldPoint.z)
          wMax.x = Math.max(wMax.x, worldPoint.x); wMax.y = Math.max(wMax.y, worldPoint.y); wMax.z = Math.max(wMax.z, worldPoint.z)
        }
        viewPoint.copy(worldPoint).applyMatrix4(viewMatrix)
        const clip = new THREE.Vector4(worldPoint.x, worldPoint.y, worldPoint.z, 1)
          .applyMatrix4(viewMatrix).applyMatrix4(projectionMatrix)
        const isBehind = viewPoint.z >= 0
        if (isBehind) behind += 1
        if (isBehind || !Number.isFinite(clip.w) || clip.w <= 1e-9
          || !Number.isFinite(clip.x + clip.y + clip.z + clip.w)
          || Math.abs(clip.z) > clip.w) {
          invalid += 1
          continue
        }
        valid += 1
        const px = ((clip.x / clip.w) + 1) * (width / 2)
        const py = (1 - (clip.y / clip.w)) * (height / 2)
        minX = Math.min(minX, px); maxX = Math.max(maxX, px)
        minY = Math.min(minY, py); maxY = Math.max(maxY, py)
      }
      return {
        boundsPx: valid > 0 ? { minX, minY, maxX, maxY } : null,
        worldMin: wMin,
        worldMax: wMax,
        vertexCount: part.mesh.vertices.length,
        validVertexCount: valid,
        invalidVertexCount: invalid,
        behindVertexCount: behind,
        worldQuaternion: { x: decomposeQuat.x, y: decomposeQuat.y, z: decomposeQuat.z, w: decomposeQuat.w },
      }
    }

    const partProjections = new Map<string, PartProjection>()
    for (const part of visibleUnionParts) partProjections.set(part.id, projectPart(part.id))

    const projectPointPx = (point: Vec3): { x: number; y: number } | null => {
      const view = new THREE.Vector3(point.x, point.y, point.z).applyMatrix4(viewMatrix)
      if (!(view.z < -1e-9)) return null
      const clip = new THREE.Vector4(point.x, point.y, point.z, 1)
        .applyMatrix4(viewMatrix).applyMatrix4(projectionMatrix)
      if (!Number.isFinite(clip.w) || clip.w <= 1e-9) return null
      const ndcZ = clip.z / clip.w
      if (!Number.isFinite(ndcZ) || ndcZ < -1 || ndcZ > 1) return null
      return {
        x: (((clip.x / clip.w) + 1) / 2) * width,
        y: ((1 - (clip.y / clip.w)) / 2) * height,
      }
    }

    const subjectSamples: ShotAnalysisSubjectSample[] = subjects.map((subject) => {
      const visiblePartIds = subject.partIds.filter((pid) => !hiddenPartIds.has(pid))
      let vertexCount = 0; let valid = 0; let invalid = 0; let behind = 0
      let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity
      let wMin: Vec3 | null = null
      let wMax: Vec3 | null = null
      for (const pid of visiblePartIds) {
        const projection = partProjections.get(pid)
        if (projection === undefined) continue
        vertexCount += projection.vertexCount
        valid += projection.validVertexCount
        invalid += projection.invalidVertexCount
        behind += projection.behindVertexCount
        if (projection.boundsPx !== null) {
          minX = Math.min(minX, projection.boundsPx.minX); maxX = Math.max(maxX, projection.boundsPx.maxX)
          minY = Math.min(minY, projection.boundsPx.minY); maxY = Math.max(maxY, projection.boundsPx.maxY)
        }
        if (projection.worldMin !== null && projection.worldMax !== null) {
          if (wMin === null || wMax === null) {
            wMin = { ...projection.worldMin }; wMax = { ...projection.worldMax }
          } else {
            wMin.x = Math.min(wMin.x, projection.worldMin.x); wMin.y = Math.min(wMin.y, projection.worldMin.y); wMin.z = Math.min(wMin.z, projection.worldMin.z)
            wMax.x = Math.max(wMax.x, projection.worldMax.x); wMax.y = Math.max(wMax.y, projection.worldMax.y); wMax.z = Math.max(wMax.z, projection.worldMax.z)
          }
        }
      }
      const allHidden = subject.partIds.length > 0 && visiblePartIds.length === 0
      const worldCenter: Vec3 | null = wMin !== null && wMax !== null
        ? { x: (wMin.x + wMax.x) / 2, y: (wMin.y + wMax.y) / 2, z: (wMin.z + wMax.z) / 2 }
        : null
      const boundsPx = valid > 0
        ? { minX, minY, maxX, maxY, widthPx: maxX - minX, heightPx: maxY - minY }
        : null
      let status: ShotAnalysisSubjectSample['status']
      if (allHidden) status = 'hidden'
      else if (vertexCount === 0) status = 'no-geometry'
      else if (valid === 0) status = behind > 0 ? 'behind-camera' : 'outside-clip'
      else if (invalid > 0) status = 'partial-depth'
      else status = 'measured'
      const measured = status === 'measured'
      return {
        subjectId: subject.subjectId,
        partIds: [...subject.partIds],
        status,
        measured,
        worldCenter,
        worldQuaternion: subject.isPart && visiblePartIds.length === 1
          ? partProjections.get(visiblePartIds[0]!)?.worldQuaternion ?? null
          : null,
        projectedCenterPx: worldCenter === null ? null : projectPointPx(worldCenter),
        projectedBoundsPx: boundsPx,
        edgeClearancePx: boundsPx === null ? null : {
          left: boundsPx.minX,
          right: width - boundsPx.maxX,
          top: boundsPx.minY,
          bottom: height - boundsPx.maxY,
          min: Math.min(boundsPx.minX, width - boundsPx.maxX, boundsPx.minY, height - boundsPx.maxY),
          minEdge: ([
            ['left', boundsPx.minX],
            ['right', width - boundsPx.maxX],
            ['top', boundsPx.minY],
            ['bottom', height - boundsPx.maxY],
          ] as Array<['left' | 'right' | 'top' | 'bottom', number]>)
            .sort((a, b) => a[1] - b[1])[0]![0],
        },
        vertexCount,
        validVertexCount: valid,
        invalidVertexCount: invalid,
        behindVertexCount: behind,
        deliberateCrop: deliberateCropSubjects.has(subject.subjectId),
      }
    })

    uniqueEvaluations += 1
    const core: EvalCore = {
      evaluatedId: `${sourceId}@frame:${sourceFrame}`,
      camera: {
        cameraId: resolved.cameraId ?? null,
        projection: resolved.projection,
        fovDegrees: resolved.fovDegrees,
        orthoHeight: resolved.orthoHeight,
        eye: { ...resolved.position },
        target: { ...resolved.target },
        up: { ...resolved.up },
        quaternion: {
          x: resolved.camera.quaternion.x,
          y: resolved.camera.quaternion.y,
          z: resolved.camera.quaternion.z,
          w: resolved.camera.quaternion.w,
        },
        shift: cameraShiftOf(resolved.camera),
      },
      subjects: subjectSamples,
    }
    signatureCache.set(signature, core)
    frameCache.set(sourceFrame, core)
    return core
  }

  // ---- Evaluate selected outputs in presentation order. ----
  const samples: ShotAnalysisSample[] = []
  const sampleByOutput = new Map<number, ShotAnalysisSample>()
  const unavailableReasons: Array<{ sampleId: string; reason: string }> = []
  const unavailableOutputs = new Set<number>()
  const budgetDroppedOutputs = new Set<number>()
  let budgetExhausted = false

  for (const outputIndex of selectedOrdered) {
    checkFresh()
    if (budgetExhausted) {
      budgetDroppedOutputs.add(outputIndex)
      continue
    }
    const scheduleSample = gifSchedule.samples[outputIndex]!
    const sourceFrame = scheduleSample.sourceFrame
    const sampleId = `${sourceId}@output:${outputIndex}/frame:${sourceFrame}`
    const frameCachedBefore = frameCache.has(sourceFrame)
    let core: EvalCore
    try {
      const signatureBefore = uniqueEvaluations
      core = evaluateCore(sourceFrame)
      void signatureBefore
    } catch (error) {
      if (error instanceof ShotAnalysisError) throw error
      if (vertexBudgetReasons.length > 0) {
        budgetExhausted = true
        budgetDroppedOutputs.add(outputIndex)
        continue
      }
      const reason = error instanceof Error ? error.message : 'Shot camera unavailable at this frame.'
      unavailableOutputs.add(outputIndex)
      unavailableReasons.push({ sampleId, reason })
      options.onSampleEvaluated?.({ sampleId, evaluatedId: null, sourceFrame, outputIndex, deduped: false })
      continue
    }
    const deduped = frameCachedBefore || core.evaluatedId !== `${sourceId}@frame:${sourceFrame}`
    const region = regionAt(sourceFrame)
    const beat = beatAt(sourceFrame)
    const sample: ShotAnalysisSample = {
      sampleId,
      evaluatedId: core.evaluatedId,
      dedupedFromSampleId: deduped
        ? samples.find((s) => s.evaluatedId === core.evaluatedId)?.sampleId ?? null
        : null,
      outputIndex,
      sourceFrame,
      outputSeconds: scheduleSample.startSeconds,
      outputDurationSeconds: scheduleSample.durationSeconds,
      sourceSeconds: sourceFrame / authoredFps,
      shotId: region.derivedId,
      shotIndex: region.index,
      beatId: beat?.id ?? null,
      cameraId: core.camera.cameraId
        ?? (source.kind === 'sequence' ? region.cameraId : null),
      cutFrame: cutFrameAt(sourceFrame),
      tags: [...(tagsByIndex.get(outputIndex) ?? [])].sort(),
      viewport: { width, height, aspect: width / height },
      camera: core.camera,
      subjects: core.subjects,
    }
    if (sample.dedupedFromSampleId === sampleId) sample.dedupedFromSampleId = null
    samples.push(sample)
    sampleByOutput.set(outputIndex, sample)
    options.onSampleEvaluated?.({
      sampleId,
      evaluatedId: core.evaluatedId,
      sourceFrame,
      outputIndex,
      deduped: sample.dedupedFromSampleId !== null,
    })
  }
  checkFresh()

  const inspectedOutputs = new Set(samples.map((s) => s.outputIndex))
  const omittedOutputs: number[] = []
  for (let i = 0; i < scheduledCount; i += 1) {
    if (!inspectedOutputs.has(i) && !unavailableOutputs.has(i)) omittedOutputs.push(i)
  }
  const mandatoryOmittedOutputs = [...mandatorySet].filter(
    (index) => !inspectedOutputs.has(index),
  )

  // ---- Thresholds with explicit sources. ----
  const thresholdEntry = (
    _key: keyof ShotAnalysisThresholdsInput,
    value: number | undefined,
    unit: string,
  ): ShotAnalysisThreshold => value !== undefined
    ? { value, unit, source: 'caller' }
    : { value: null, unit, source: 'not-supplied' }
  const jumpPxDefault = 0.25 * Math.min(width, height)
  const thresholds: Record<string, ShotAnalysisThreshold> = {
    safeInset: {
      value: safeInset,
      unit: 'fraction-of-gate',
      source: spec.safeInset === undefined
        ? 'default-safe-inset-0.05-from-shotClearance'
        : 'caller',
    },
    maxWorldSpeedMps: thresholdEntry('maxWorldSpeedMps', thresholdsIn.maxWorldSpeedMps, 'meters-per-second'),
    maxAccelerationMps2: thresholdEntry('maxAccelerationMps2', thresholdsIn.maxAccelerationMps2, 'meters-per-second-squared'),
    maxAngularRateDegPerSec: thresholdEntry('maxAngularRateDegPerSec', thresholdsIn.maxAngularRateDegPerSec, 'degrees-per-second'),
    maxCameraSpeedMps: thresholdEntry('maxCameraSpeedMps', thresholdsIn.maxCameraSpeedMps, 'meters-per-second'),
    maxProjectedDriftPxPerSec: thresholdEntry('maxProjectedDriftPxPerSec', thresholdsIn.maxProjectedDriftPxPerSec, 'pixels-per-second'),
    maxProjectedJumpPxPerStep: thresholdsIn.maxProjectedJumpPxPerStep === undefined
      ? { value: jumpPxDefault, unit: 'pixels-per-displayed-step', source: 'default-quarter-min-gate-per-step' }
      : { value: thresholdsIn.maxProjectedJumpPxPerStep, unit: 'pixels-per-displayed-step', source: 'caller' },
    maxCameraJumpMPerStep: thresholdEntry('maxCameraJumpMPerStep', thresholdsIn.maxCameraJumpMPerStep, 'meters-per-displayed-step'),
  }

  // ---- Derivatives, accelerations, cut transitions. ----
  const derivatives: ShotAnalysisDerivative[] = []
  const accelerations: ShotAnalysisAcceleration[] = []
  const cutTransitions: ShotAnalysisCutTransition[] = []
  const directionOf = (delta: Vec3): { direction: Vec3 | null; reason: string | null } => {
    const length = vecLength(delta)
    if (!(length > 1e-9)) {
      return { direction: null, reason: 'pause-zero-displacement' }
    }
    return {
      direction: { x: delta.x / length, y: delta.y / length, z: delta.z / length },
      reason: null,
    }
  }
  const lensChangedBetween = (a: ShotAnalysisCamera, b: ShotAnalysisCamera): boolean =>
    a.projection !== b.projection
    || ((a.fovDegrees ?? 0) !== (b.fovDegrees ?? 0))
    || ((a.orthoHeight ?? 0) !== (b.orthoHeight ?? 0))
    || Math.abs(a.shift.x - b.shift.x) > 1e-9
    || Math.abs(a.shift.y - b.shift.y) > 1e-9

  for (let i = 1; i < samples.length; i += 1) {
    const prev = samples[i - 1]!
    const cur = samples[i]!
    const elapsed = cur.outputSeconds - prev.outputSeconds
    const omittedBetween = cur.outputIndex - prev.outputIndex - 1
    if (segmentKeyAt(prev.sourceFrame) !== segmentKeyAt(cur.sourceFrame)) {
      let driftPx: number | null = null
      const subjectMatches = subjects.map((subject) => ({
        subjectId: subject.subjectId,
        from: prev.subjects.find((s) => s.subjectId === subject.subjectId)?.projectedCenterPx ?? null,
        to: cur.subjects.find((s) => s.subjectId === subject.subjectId)?.projectedCenterPx ?? null,
      }))
      const firstDrift = subjectMatches.find((m) => m.from !== null && m.to !== null)
      if (firstDrift !== undefined) {
        driftPx = Math.hypot(firstDrift.to!.x - firstDrift.from!.x, firstDrift.to!.y - firstDrift.from!.y)
      }
      const regionChanged = regionAt(prev.sourceFrame).index !== regionAt(cur.sourceFrame).index
      const callerCut = [...callerCutFrames]
        .filter((frame) => segmentKeyAt(frame) !== segmentKeyAt(prev.sourceFrame)
          && segmentKeyAt(frame) === segmentKeyAt(cur.sourceFrame))
        .pop()
      cutTransitions.push({
        kind: 'intentional-cut',
        fromSampleId: prev.sampleId,
        toSampleId: cur.sampleId,
        fromSourceFrame: prev.sourceFrame,
        toSourceFrame: cur.sourceFrame,
        cutFrame: regionChanged
          ? cur.cutFrame ?? cur.sourceFrame
          : callerCut ?? cur.cutFrame ?? cur.sourceFrame,
        cameraFrom: prev.cameraId,
        cameraTo: cur.cameraId,
        projectedDriftPx: driftPx,
        lensChanged: lensChangedBetween(prev.camera, cur.camera),
      })
      continue
    }
    if (!(elapsed > 0) || !Number.isFinite(elapsed)) continue
    const cameraDelta = vecDelta(prev.camera.eye, cur.camera.eye)
    const cameraDirection = directionOf(cameraDelta)
    const subjectDerivatives: ShotAnalysisSubjectDerivative[] = subjects.map((subject) => {
      const from = prev.subjects.find((s) => s.subjectId === subject.subjectId)
      const to = cur.subjects.find((s) => s.subjectId === subject.subjectId)
      let worldSpeedMps: number | null = null
      let direction: Vec3 | null = null
      let directionReason: string | null = null
      if (from?.worldCenter != null && to?.worldCenter != null) {
        const delta = vecDelta(from.worldCenter, to.worldCenter)
        worldSpeedMps = vecLength(delta) / elapsed
        const resolved = directionOf(delta)
        direction = resolved.direction
        directionReason = resolved.reason
      }
      const driftPx = from?.projectedCenterPx != null && to?.projectedCenterPx != null
        ? Math.hypot(
            to.projectedCenterPx.x - from.projectedCenterPx.x,
            to.projectedCenterPx.y - from.projectedCenterPx.y,
          )
        : null
      return {
        subjectId: subject.subjectId,
        worldSpeedMps,
        travelDirection: direction,
        travelDirectionReason: directionReason,
        angularRateDegPerSec: from?.worldQuaternion != null && to?.worldQuaternion != null
          ? shortestArcDegrees(from.worldQuaternion, to.worldQuaternion) / elapsed
          : null,
        projectedDriftPx: driftPx,
        projectedDriftPxPerSec: driftPx === null ? null : driftPx / elapsed,
      }
    })
    derivatives.push({
      fromSampleId: prev.sampleId,
      toSampleId: cur.sampleId,
      fromOutputIndex: prev.outputIndex,
      toOutputIndex: cur.outputIndex,
      fromSourceFrame: prev.sourceFrame,
      toSourceFrame: cur.sourceFrame,
      shotId: cur.shotId,
      elapsedOutputSeconds: elapsed,
      sourceFrameDelta: cur.sourceFrame - prev.sourceFrame,
      adjacentOutput: omittedBetween === 0,
      omittedBetween: Math.max(0, omittedBetween),
      cameraSpeedMps: vecLength(cameraDelta) / elapsed,
      cameraTravelDirection: cameraDirection.direction,
      cameraTravelDirectionReason: cameraDirection.reason,
      cameraAngularRateDegPerSec: shortestArcDegrees(prev.camera.quaternion, cur.camera.quaternion) / elapsed,
      lensChanged: lensChangedBetween(prev.camera, cur.camera),
      subjects: subjectDerivatives,
    })
  }
  for (let i = 1; i < samples.length - 1; i += 1) {
    const prev = samples[i - 1]!
    const mid = samples[i]!
    const next = samples[i + 1]!
    if (segmentKeyAt(prev.sourceFrame) !== segmentKeyAt(mid.sourceFrame)
      || segmentKeyAt(mid.sourceFrame) !== segmentKeyAt(next.sourceFrame)) {
      continue
    }
    const dt1 = mid.outputSeconds - prev.outputSeconds
    const dt2 = next.outputSeconds - mid.outputSeconds
    if (!(dt1 > 0) || !(dt2 > 0)) continue
    const midElapsed = (dt1 + dt2) / 2
    const accelerationOf = (a: Vec3, b: Vec3, c: Vec3): number => {
      const v1 = vecDelta(a, b)
      const v2 = vecDelta(b, c)
      const ax = (v2.x / dt2 - v1.x / dt1) / midElapsed
      const ay = (v2.y / dt2 - v1.y / dt1) / midElapsed
      const az = (v2.z / dt2 - v1.z / dt1) / midElapsed
      return Math.hypot(ax, ay, az)
    }
    accelerations.push({
      atSampleId: mid.sampleId,
      subjectId: null,
      kind: 'camera',
      accelerationMps2: accelerationOf(prev.camera.eye, mid.camera.eye, next.camera.eye),
      fromSampleId: prev.sampleId,
      toSampleId: next.sampleId,
    })
    for (const subject of subjects) {
      const a = prev.subjects.find((s) => s.subjectId === subject.subjectId)?.worldCenter
      const b = mid.subjects.find((s) => s.subjectId === subject.subjectId)?.worldCenter
      const c = next.subjects.find((s) => s.subjectId === subject.subjectId)?.worldCenter
      if (a == null || b == null || c == null) continue
      accelerations.push({
        atSampleId: mid.sampleId,
        subjectId: subject.subjectId,
        kind: 'subject',
        accelerationMps2: accelerationOf(a, b, c),
        fromSampleId: prev.sampleId,
        toSampleId: next.sampleId,
      })
    }
  }

  // ---- Findings. ----
  const findings: ShotAnalysisFinding[] = []
  let findingCounter = 0
  const nextInspectionFor = (
    sample: ShotAnalysisSample,
    related?: ShotAnalysisSample,
  ): ShotAnalysisNextInspection => {
    const from = Math.min(sample.outputIndex, related?.outputIndex ?? sample.outputIndex)
    const to = Math.max(sample.outputIndex, related?.outputIndex ?? sample.outputIndex)
    const range: [number, number] = [
      Math.max(0, from - 2),
      Math.min(scheduledCount - 1, to + 2),
    ]
    const max = Math.min(33, range[1] - range[0] + 1)
    return {
      sampleIds: [sample.sampleId, ...(related !== undefined && related.sampleId !== sample.sampleId ? [related.sampleId] : [])],
      outputIndexRange: range,
      maxSamples: max,
      instruction: `Re-inspect outputs ${range[0]}..${range[1]} at frameStep 1 (max ${max} samples) at revision ${spec.baseRevision}, gate ${width}x${height}, source ${sourceId}.`,
    }
  }
  const matchingException = (input: {
    kind: string
    subjectId: string | null
    shotId: string | null
    sourceFrame: number
    outputIndex: number
  }): string | null => {
    for (const exception of spec.deliberateExceptions ?? []) {
      if (exception.kind !== undefined && exception.kind !== input.kind) continue
      if (exception.subjectId !== undefined && exception.subjectId !== input.subjectId) continue
      if (exception.shotId !== undefined && exception.shotId !== input.shotId) continue
      if (exception.sourceFrame !== undefined && exception.sourceFrame !== input.sourceFrame) continue
      if (exception.outputIndex !== undefined && exception.outputIndex !== input.outputIndex) continue
      return exception.reason
    }
    return null
  }
  const addFinding = (input: {
    kind: ShotAnalysisFinding['kind']
    severity: ShotAnalysisFindingSeverity
    sample: ShotAnalysisSample
    related?: ShotAnalysisSample
    subjectId: string | null
    measured: number | null
    unit: string | null
    threshold: ShotAnalysisThreshold | null
    owner: ShotAnalysisOwner
    detail: string
  }): void => {
    findingCounter += 1
    const exceptionReason = matchingException({
      kind: input.kind,
      subjectId: input.subjectId,
      shotId: input.sample.shotId,
      sourceFrame: input.sample.sourceFrame,
      outputIndex: input.sample.outputIndex,
    })
    const deliberateCropReason = input.subjectId !== null && deliberateCropSubjects.has(input.subjectId)
      && (input.kind === 'edge-crop' || input.kind === 'edge-clearance')
      ? 'deliberate-crop-subject'
      : null
    // Deliberate exceptions downgrade only fail-severity findings.
    // An unknown finding is missing evidence, not a deliberate choice:
    // excepting it would turn unknown into a pass.
    const deliberateReason = input.severity === 'fail'
      ? (exceptionReason ?? deliberateCropReason)
      : null
    findings.push({
      id: `finding-${findingCounter}`,
      kind: input.kind,
      severity: deliberateReason !== null ? 'deliberate' : input.severity,
      sampleId: input.sample.sampleId,
      relatedSampleId: input.related?.sampleId ?? null,
      subjectId: input.subjectId,
      beatId: input.sample.beatId,
      sourceFrame: input.sample.sourceFrame,
      outputIndex: input.sample.outputIndex,
      measured: input.measured,
      unit: input.unit,
      threshold: input.threshold,
      deliberate: deliberateReason === null ? null : { reason: deliberateReason },
      suggestedOwner: input.owner,
      detail: input.detail,
      nextInspection: nextInspectionFor(input.sample, input.related),
    })
  }

  for (const sample of samples) {
    for (const subjectSample of sample.subjects) {
      if (!subjectSample.measured) {
        addFinding({
          kind: 'depth-unavailable',
          severity: 'unknown',
          sample,
          subjectId: subjectSample.subjectId,
          measured: null,
          unit: null,
          threshold: null,
          owner: 'reviewer',
          detail: `Subject "${subjectSample.subjectId}" projection status is ${subjectSample.status} (${subjectSample.validVertexCount}/${subjectSample.vertexCount} vertices inside the clip range); bounds cannot establish occlusion, so this sample is unknown, not a pass.`,
        })
        continue
      }
      const clearance = subjectSample.edgeClearancePx!
      const thresholdPx = safeInset
        * (clearance.minEdge === 'left' || clearance.minEdge === 'right' ? width : height)
      const threshold: ShotAnalysisThreshold = {
        value: thresholdPx,
        unit: 'pixels',
        source: thresholds.safeInset.source,
      }
      if (clearance.min < 0) {
        addFinding({
          kind: 'edge-crop',
          severity: 'fail',
          sample,
          subjectId: subjectSample.subjectId,
          measured: clearance.min,
          unit: 'pixels',
          threshold,
          owner: 'cinematographer',
          detail: `Subject "${subjectSample.subjectId}" crops the ${clearance.minEdge} edge by ${Math.abs(clearance.min).toFixed(3)} px (signed clearance ${clearance.min.toFixed(3)} px).`,
        })
      } else if (clearance.min < thresholdPx) {
        addFinding({
          kind: 'edge-clearance',
          severity: 'fail',
          sample,
          subjectId: subjectSample.subjectId,
          measured: clearance.min,
          unit: 'pixels',
          threshold,
          owner: 'cinematographer',
          detail: `Subject "${subjectSample.subjectId}" is ${clearance.min.toFixed(3)} px from the ${clearance.minEdge} edge, inside the safe inset of ${thresholdPx.toFixed(3)} px.`,
        })
      }
    }
  }

  for (const cut of cutTransitions) {
    const toSample = sampleByOutput.get(
      samples.find((s) => s.sampleId === cut.toSampleId)?.outputIndex ?? -1,
    ) ?? samples.find((s) => s.sampleId === cut.toSampleId)
    if (toSample === undefined) continue
    const fromSample = samples.find((s) => s.sampleId === cut.fromSampleId)
    addFinding({
      kind: 'intentional-cut',
      severity: 'deliberate',
      sample: toSample,
      related: fromSample,
      subjectId: null,
      measured: cut.projectedDriftPx,
      unit: 'pixels',
      threshold: null,
      owner: 'sequence-director',
      detail: `Authored cut at source frame ${cut.cutFrame} (${cut.cameraFrom ?? 'none'} -> ${cut.cameraTo ?? 'none'}); derivatives are split here and the transition is intentional, not an unmarked jump.`,
    })
    // The matchingException pass above may have left severity deliberate
    // with no recorded reason; intentional cuts carry their own reason.
    const finding = findings[findings.length - 1]!
    if (finding.deliberate === null) finding.deliberate = { reason: 'authored-camera-cut' }
  }

  const exceeds = (measured: number | null, threshold: ShotAnalysisThreshold): boolean =>
    measured !== null && threshold.value !== null && measured > threshold.value

  for (const derivative of derivatives) {
    const toSample = sampleByOutput.get(derivative.toOutputIndex)!
    const fromSample = sampleByOutput.get(derivative.fromOutputIndex)!
    for (const subjectDerivative of derivative.subjects) {
      if (exceeds(subjectDerivative.worldSpeedMps, thresholds.maxWorldSpeedMps)) {
        addFinding({
          kind: 'world-speed',
          severity: 'fail',
          sample: toSample,
          related: fromSample,
          subjectId: subjectDerivative.subjectId,
          measured: subjectDerivative.worldSpeedMps,
          unit: 'meters-per-second',
          threshold: thresholds.maxWorldSpeedMps,
          owner: 'animation',
          detail: `Subject "${subjectDerivative.subjectId}" moves at ${subjectDerivative.worldSpeedMps!.toFixed(6)} m/s over ${derivative.elapsedOutputSeconds.toFixed(6)} output seconds.`,
        })
      }
      if (exceeds(subjectDerivative.angularRateDegPerSec, thresholds.maxAngularRateDegPerSec)) {
        addFinding({
          kind: 'angular-rate',
          severity: 'fail',
          sample: toSample,
          related: fromSample,
          subjectId: subjectDerivative.subjectId,
          measured: subjectDerivative.angularRateDegPerSec,
          unit: 'degrees-per-second',
          threshold: thresholds.maxAngularRateDegPerSec,
          owner: 'animation',
          detail: `Subject "${subjectDerivative.subjectId}" rotates at ${subjectDerivative.angularRateDegPerSec!.toFixed(4)} deg/s (shortest arc).`,
        })
      }
      if (exceeds(subjectDerivative.projectedDriftPxPerSec, thresholds.maxProjectedDriftPxPerSec)) {
        addFinding({
          kind: 'projected-drift',
          severity: 'fail',
          sample: toSample,
          related: fromSample,
          subjectId: subjectDerivative.subjectId,
          measured: subjectDerivative.projectedDriftPxPerSec,
          unit: 'pixels-per-second',
          threshold: thresholds.maxProjectedDriftPxPerSec,
          owner: 'cinematographer',
          detail: `Subject "${subjectDerivative.subjectId}" drifts ${subjectDerivative.projectedDriftPxPerSec!.toFixed(3)} px/s in projection.`,
        })
      }
      if (derivative.adjacentOutput
        && exceeds(subjectDerivative.projectedDriftPx, thresholds.maxProjectedJumpPxPerStep)) {
        addFinding({
          kind: 'unmarked-jump',
          severity: 'fail',
          sample: toSample,
          related: fromSample,
          subjectId: subjectDerivative.subjectId,
          measured: subjectDerivative.projectedDriftPx,
          unit: 'pixels-per-displayed-step',
          threshold: thresholds.maxProjectedJumpPxPerStep,
          owner: 'animation',
          detail: `Subject "${subjectDerivative.subjectId}" jumps ${subjectDerivative.projectedDriftPx!.toFixed(3)} px between adjacent displayed outputs with no authored cut.`,
        })
      }
    }
    if (exceeds(derivative.cameraSpeedMps, thresholds.maxCameraSpeedMps)) {
      addFinding({
        kind: 'camera-speed',
        severity: 'fail',
        sample: toSample,
        related: fromSample,
        subjectId: null,
        measured: derivative.cameraSpeedMps,
        unit: 'meters-per-second',
        threshold: thresholds.maxCameraSpeedMps,
        owner: 'cinematographer',
        detail: `Camera eye moves at ${derivative.cameraSpeedMps!.toFixed(6)} m/s over ${derivative.elapsedOutputSeconds.toFixed(6)} output seconds.`,
      })
    }
    if (exceeds(derivative.cameraAngularRateDegPerSec, thresholds.maxAngularRateDegPerSec)) {
      addFinding({
        kind: 'angular-rate',
        severity: 'fail',
        sample: toSample,
        related: fromSample,
        subjectId: null,
        measured: derivative.cameraAngularRateDegPerSec,
        unit: 'degrees-per-second',
        threshold: thresholds.maxAngularRateDegPerSec,
        owner: 'cinematographer',
        detail: `Camera rotates at ${derivative.cameraAngularRateDegPerSec!.toFixed(4)} deg/s (shortest arc).`,
      })
    }
    if (derivative.adjacentOutput && derivative.lensChanged) {
      addFinding({
        kind: 'lens-discontinuity',
        severity: 'fail',
        sample: toSample,
        related: fromSample,
        subjectId: null,
        measured: null,
        unit: null,
        threshold: null,
        owner: 'cinematographer',
        detail: 'Camera projection or lens changes between adjacent displayed outputs within one shot and no authored cut intervenes.',
      })
    }
    if (derivative.adjacentOutput) {
      const cameraJumpPxEquivalent = derivative.cameraSpeedMps === null
        ? null
        : derivative.cameraSpeedMps * derivative.elapsedOutputSeconds
      if (exceeds(cameraJumpPxEquivalent, thresholds.maxCameraJumpMPerStep)) {
        addFinding({
          kind: 'unmarked-jump',
          severity: 'fail',
          sample: toSample,
          related: fromSample,
          subjectId: null,
          measured: cameraJumpPxEquivalent,
          unit: 'meters-per-displayed-step',
          threshold: thresholds.maxCameraJumpMPerStep,
          owner: 'cinematographer',
          detail: `Camera eye jumps ${cameraJumpPxEquivalent!.toFixed(6)} m between adjacent displayed outputs with no authored cut.`,
        })
      }
    }
  }

  for (const acceleration of accelerations) {
    if (!exceeds(acceleration.accelerationMps2, thresholds.maxAccelerationMps2)) continue
    const atSample = samples.find((s) => s.sampleId === acceleration.atSampleId)
    if (atSample === undefined) continue
    addFinding({
      kind: 'acceleration',
      severity: 'fail',
      sample: atSample,
      related: samples.find((s) => s.sampleId === acceleration.fromSampleId),
      subjectId: acceleration.subjectId,
      measured: acceleration.accelerationMps2,
      unit: 'meters-per-second-squared',
      threshold: thresholds.maxAccelerationMps2,
      owner: acceleration.kind === 'camera' ? 'cinematographer' : 'animation',
      detail: `${acceleration.kind === 'camera' ? 'Camera eye' : `Subject "${acceleration.subjectId}"`} accelerates at ${acceleration.accelerationMps2.toFixed(6)} m/s^2 (finite difference over sampled intervals).`,
    })
  }

  // ---- Beats: worst frames, travel, scoped verdicts. ----
  const beats: ShotAnalysisBeatSummary[] = beatDefs.map((beat) => {
    const inBeat = (frame: number): boolean => beatAt(frame)?.id === beat.id
    let scheduled = 0
    for (const scheduleSample of gifSchedule.samples) {
      if (inBeat(scheduleSample.sourceFrame)) scheduled += 1
    }
    const beatSamples = samples.filter((s) => inBeat(s.sourceFrame))
    const beatUnavailable = [...unavailableOutputs].filter(
      (index) => inBeat(gifSchedule.samples[index]!.sourceFrame),
    )
    const beatOmittedOutputs = omittedOutputs.filter(
      (index) => inBeat(gifSchedule.samples[index]!.sourceFrame),
    )
    const beatFindings = findings.filter((f) => f.beatId === beat.id)
    let worstEdge: ShotAnalysisBeatSummary['worst']['edgeClearance'] = null
    for (const sample of beatSamples) {
      for (const subjectSample of sample.subjects) {
        if (subjectSample.edgeClearancePx === null || !subjectSample.measured) continue
        if (worstEdge === null || subjectSample.edgeClearancePx.min < worstEdge.minPx) {
          worstEdge = {
            sampleId: sample.sampleId,
            subjectId: subjectSample.subjectId,
            minPx: subjectSample.edgeClearancePx.min,
          }
        }
      }
    }
    const beatDerivatives = derivatives.filter((d) => {
      const to = sampleByOutput.get(d.toOutputIndex)
      return to !== undefined && inBeat(to.sourceFrame)
    })
    let worstSpeed: ShotAnalysisBeatSummary['worst']['worldSpeed'] = null
    let worstAngular: ShotAnalysisBeatSummary['worst']['angularRate'] = null
    let worstDrift: ShotAnalysisBeatSummary['worst']['projectedDrift'] = null
    let worstJump: ShotAnalysisBeatSummary['worst']['jumpPx'] = null
    for (const derivative of beatDerivatives) {
      const to = sampleByOutput.get(derivative.toOutputIndex)!
      for (const subjectDerivative of derivative.subjects) {
        if (subjectDerivative.worldSpeedMps !== null
          && (worstSpeed === null || subjectDerivative.worldSpeedMps > worstSpeed.mps)) {
          worstSpeed = { sampleId: to.sampleId, subjectId: subjectDerivative.subjectId, mps: subjectDerivative.worldSpeedMps }
        }
        if (subjectDerivative.angularRateDegPerSec !== null
          && (worstAngular === null || subjectDerivative.angularRateDegPerSec > worstAngular.degPerSec)) {
          worstAngular = { sampleId: to.sampleId, subjectId: subjectDerivative.subjectId, degPerSec: subjectDerivative.angularRateDegPerSec }
        }
        if (subjectDerivative.projectedDriftPxPerSec !== null
          && (worstDrift === null || subjectDerivative.projectedDriftPxPerSec > worstDrift.pxPerSec)) {
          worstDrift = { sampleId: to.sampleId, subjectId: subjectDerivative.subjectId, pxPerSec: subjectDerivative.projectedDriftPxPerSec }
        }
        if (derivative.adjacentOutput && subjectDerivative.projectedDriftPx !== null
          && (worstJump === null || subjectDerivative.projectedDriftPx > worstJump.px)) {
          worstJump = { sampleId: to.sampleId, subjectId: subjectDerivative.subjectId, px: subjectDerivative.projectedDriftPx }
        }
      }
      if (derivative.cameraAngularRateDegPerSec !== null
        && (worstAngular === null || derivative.cameraAngularRateDegPerSec > worstAngular.degPerSec)) {
        worstAngular = { sampleId: to.sampleId, subjectId: null, degPerSec: derivative.cameraAngularRateDegPerSec }
      }
    }
    let worstAcceleration: ShotAnalysisBeatSummary['worst']['acceleration'] = null
    for (const acceleration of accelerations) {
      const at = samples.find((s) => s.sampleId === acceleration.atSampleId)
      if (at === undefined || !inBeat(at.sourceFrame)) continue
      if (worstAcceleration === null || acceleration.accelerationMps2 > worstAcceleration.mps2) {
        worstAcceleration = {
          sampleId: at.sampleId,
          subjectId: acceleration.subjectId,
          mps2: acceleration.accelerationMps2,
        }
      }
    }
    let pathLengthM = 0
    for (const derivative of beatDerivatives) {
      if (derivative.cameraSpeedMps !== null) {
        pathLengthM += derivative.cameraSpeedMps * derivative.elapsedOutputSeconds
      }
    }
    const cameraTravel = beatSamples.length > 1
      ? {
          pathLengthM,
          netDisplacementM: vecLength(vecDelta(
            beatSamples[0]!.camera.eye,
            beatSamples[beatSamples.length - 1]!.camera.eye,
          )),
        }
      : null
    const beatMandatoryOmitted = mandatoryOmittedOutputs.filter(
      (index) => inBeat(gifSchedule.samples[index]!.sourceFrame),
    ).length
    const hasFail = beatFindings.some((f) => f.severity === 'fail')
    const hasUnknown = beatFindings.some((f) => f.severity === 'unknown')
      || beatUnavailable.length > 0
      || beatMandatoryOmitted > 0
      // A beat with no scheduled outputs has no evidence at all: it is
      // unknown, never a sampled pass.
      || scheduled === 0
      || beatSamples.length === 0
    const status: ShotAnalysisVerdict = hasFail ? 'fail' : hasUnknown ? 'unknown' : 'sampled-pass'
    const worstSampleId = worstEdge?.sampleId ?? worstSpeed?.sampleId ?? null
    const worstSample = worstSampleId === null
      ? undefined
      : samples.find((s) => s.sampleId === worstSampleId)
    return {
      id: beat.id,
      shotId: beat.shotId,
      cameraId: beat.cameraId,
      name: beat.name,
      startFrame: beat.startFrame,
      endFrameExclusive: beat.endFrameExclusive,
      status,
      scheduled,
      inspected: beatSamples.length,
      omitted: beatOmittedOutputs.length,
      unavailable: beatUnavailable.length,
      worst: {
        edgeClearance: worstEdge,
        worldSpeed: worstSpeed,
        acceleration: worstAcceleration,
        angularRate: worstAngular,
        projectedDrift: worstDrift,
        jumpPx: worstJump,
      },
      cameraTravel,
      findingIds: beatFindings.map((f) => f.id),
      nextInspection: worstSample === undefined
        ? {
            sampleIds: [],
            outputIndexRange: null,
            maxSamples: 0,
            instruction: `No worst frame in beat "${beat.id}"; re-inspect its anchors at revision ${spec.baseRevision} if coverage was incomplete.`,
          }
        : nextInspectionFor(worstSample),
    }
  })

  // ---- Coverage, verdict, caveats. ----
  const incompleteReasons: string[] = []
  if (unavailableOutputs.size > 0) {
    incompleteReasons.push(`${unavailableOutputs.size} selected sample(s) unavailable: ${unavailableReasons[0]?.reason ?? 'unknown'}`)
  }
  if (mandatoryOmittedOutputs.length > 0) {
    incompleteReasons.push(`${mandatoryOmittedOutputs.length} mandatory anchor sample(s) omitted (budget, unavailable, or cap) — coverage is incomplete.`)
  }
  if (budgetExhausted) incompleteReasons.push(...vertexBudgetReasons)
  const unknownFindings = findings.filter((f) => f.severity === 'unknown')
  if (unknownFindings.length > 0) {
    incompleteReasons.push(`${unknownFindings.length} unknown finding(s) (for example ${unknownFindings[0]!.detail})`)
  }
  const incomplete = incompleteReasons.length > 0 || samples.length === 0
  const failFindings = findings.filter((f) => f.severity === 'fail')
  const verdict: ShotAnalysisVerdict = failFindings.length > 0
    ? 'fail'
    : incomplete
      ? 'unknown'
      : 'sampled-pass'
  const verdictBasis: string[] = []
  if (verdict === 'sampled-pass') {
    verdictBasis.push(
      `All ${samples.length} inspected samples passed the evaluated criteria (safe inset and every supplied threshold); ${omittedOutputs.length} of ${scheduledCount} scheduled outputs were not sampled and make no claim.`,
    )
  } else if (verdict === 'fail') {
    verdictBasis.push(`${failFindings.length} failing finding(s); first: ${failFindings[0]!.detail}`)
    if (incomplete) verdictBasis.push(`Coverage is also incomplete: ${incompleteReasons.join(' ')}`)
  } else {
    verdictBasis.push(`Coverage is incomplete, so no pass is claimed: ${incompleteReasons.join(' ') || 'no samples inspected.'}`)
  }
  const noThresholdMetrics = Object.entries(thresholds)
    .filter(([key, entry]) => entry.source === 'not-supplied' && key !== 'safeInset')
    .map(([key]) => key)
  const caveats: string[] = [
    'Projected bounds are vertex bounds through the resolved camera; bounds cannot establish occlusion or visibility behind other geometry.',
    'Derivatives are finite differences over inspected intervals using actual elapsed display time; intervals spanning omitted outputs are averages, not instantaneous values, and no jump is claimed across them.',
    `Repeated poses were evaluated once (${uniqueEvaluations} unique evaluation(s) for ${samples.length} inspected output(s)); every output timestamp is preserved.`,
  ]
  if (verdict === 'sampled-pass') {
    caveats.push('A sampled pass makes no claim about unseen frames between inspected samples.')
  }
  if (derivatives.some((d) => d.subjects.some((s) => s.travelDirectionReason === 'pause-zero-displacement')
    || d.cameraTravelDirectionReason === 'pause-zero-displacement')) {
    caveats.push('Zero-displacement intervals (pauses) have undefined travel direction, reported as null with speed 0.')
  }
  if (noThresholdMetrics.length > 0) {
    caveats.push(`No threshold was supplied for ${noThresholdMetrics.join(', ')}; those metrics are measured and reported without a pass/fail claim.`)
  }

  const firstActionable = failFindings[0] ?? unknownFindings[0]
  const firstActionableSample = firstActionable === undefined
    ? undefined
    : samples.find((s) => s.sampleId === firstActionable.sampleId)
  const listedOmitted = omittedOutputs.slice(0, MAX_SHOT_ANALYSIS_LISTED_IDS)

  return {
    kind: 'shot-analysis',
    revision: spec.baseRevision,
    clipId: foundClip.id,
    gate: { width, height, aspect: width / height },
    source: {
      kind: source.kind,
      cameraId: source.kind === 'camera' ? source.cameraId : null,
      sourceId,
    },
    timing: {
      authoredFps,
      startFrame: gifSchedule.startFrame,
      endFrame: gifSchedule.endFrame,
      repeat: gifSchedule.repeat,
      direction: gifSchedule.direction,
      speed: gifSchedule.clock.speed,
      frameStep: gifSchedule.frameStep,
      sampledFps: gifSchedule.sampledFps,
      effectiveFps: gifSchedule.effectiveFps,
      durationSeconds: gifSchedule.clock.durationSeconds,
      sourceTicksPerSecond: gifSchedule.clock.sourceTicksPerSecond,
      ticksPerSecond: gifSchedule.clock.ticksPerSecond,
    },
    verdict,
    verdictBasis,
    coverage: {
      status: incomplete ? 'incomplete' : 'complete-sampled',
      scheduled: scheduledCount,
      selected: selectedOrdered.length,
      inspected: samples.length,
      omitted: omittedOutputs.length,
      unavailable: unavailableOutputs.size,
      uniqueEvaluations,
      dedupedOutputs: Math.max(0, samples.length - uniqueEvaluations),
      mandatorySelected: mandatorySet.size,
      mandatoryOmitted: mandatoryOmittedOutputs.length,
      vertexSamples,
      vertexBudget: maxVertexSamples,
      inspectedSampleIds: samples.map((s) => s.sampleId),
      omittedSampleIds: listedOmitted.map(
        (index) => `${sourceId}@output:${index}/frame:${gifSchedule.samples[index]!.sourceFrame}`,
      ),
      omittedSampleIdsTruncated: omittedOutputs.length > listedOmitted.length,
      unavailableSampleIds: unavailableReasons.map((entry) => entry.sampleId),
      unavailableReasons: unavailableReasons.slice(0, 32),
      incompleteReasons: [...new Set(incompleteReasons)],
    },
    thresholds,
    units: {
      edgeClearance: 'pixels (signed; negative is outside the gate)',
      projectedBounds: 'pixels',
      projectedDrift: 'pixels and pixels-per-output-second',
      worldSpeed: 'meters-per-second',
      acceleration: 'meters-per-second-squared',
      angularRate: 'degrees-per-second (shortest arc)',
      cameraTravel: 'meters',
      outputTime: 'output-seconds (schedule clock)',
      sourceTime: 'seconds at authored fps',
    },
    caveats,
    samples,
    derivatives,
    accelerations,
    cutTransitions,
    findings,
    beats,
    nextInspection: firstActionableSample === undefined
      ? {
          sampleIds: [],
          outputIndexRange: null,
          maxSamples: 0,
          instruction: verdict === 'sampled-pass'
            ? 'No follow-up inspection required for the sampled criteria; widen maxSamples for denser coverage.'
            : `Re-inspect at revision ${spec.baseRevision} with an explicit shot camera and a larger sample budget.`,
        }
      : nextInspectionFor(
          firstActionableSample,
          firstActionable.relatedSampleId === null
            ? undefined
            : samples.find((s) => s.sampleId === firstActionable.relatedSampleId),
        ),
  }
}

/** Proposed `validate-shot` alias for {@link analyzeShotRange}. */
export const validateShot = analyzeShotRange

/** Reject a result whose revision no longer matches the expected pin. */
export function assertShotAnalysisFresh(
  result: ShotAnalysisReport,
  expectedRevision: number,
): ShotAnalysisReport {
  if (result.revision !== expectedRevision) {
    throw new ShotAnalysisError(
      'stale-revision',
      `Stale shot analysis: expected revision ${expectedRevision}, got ${result.revision}`,
    )
  }
  return result
}
