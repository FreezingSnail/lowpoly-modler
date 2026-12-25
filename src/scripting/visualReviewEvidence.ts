/**
 * A8: pure pixel/mask evidence analyzer for requested visual reviews
 * (bead lowpoly-modler-5pss.4.8).
 *
 * Consumes existing `review_model` visibility-check mask, coverage and
 * composition-contrast evidence in bounded batches (at most 3 distinct
 * views/cameras and 16 targets per view), plus optional synthetic RGBA pixel
 * arrays with explicit target masks for isolated fixtures. No renderer, PNG,
 * snapshot, export or file is created: `renderCalls` and `filesCreated` are
 * always 0, and no advertised query or MCP tool is claimed while 4.6.1
 * registration remains open.
 *
 * What is measured:
 * - Target occupancy (`silhouettePixels / framePixels` or native
 *   `occupiedFrameFraction`), visible fraction, local silhouette-edge
 *   separation (`meanAbsoluteDelta`) and — for synthetic pixels — display
 *   luminance highlight/shadow fractions over visible target pixels only.
 * - Empty black background is reported separately from an underexposed hero:
 *   a zero-silhouette black frame is `empty-background`, never a hero
 *   exposure failure.
 * - Offscreen (`zero-silhouette`), occluded (`zero-visible-positive-silhouette`),
 *   subpixel (1–3 silhouette pixels), alpha-approximated and unknown-background
 *   cases are kept distinct; uncertainty yields `unknown`/`incomplete`, never
 *   a fail verdict and never a pass.
 * - Ordered-fog temporal stability uses fixed-pose repeated seeks and
 *   stationary holds plus adjacent-frame motion-compensated patches, excluding
 *   newly visible pixels and declared intended flashes. Raw per-pixel deltas
 *   are compared with luminance averaged over full ordered-dither tiles so a
 *   Bayer pattern shift is not mistaken for exposure pumping.
 * - Missing masks, missing renderer support, interrupted batches, cancellation
 *   and moved revisions always yield `incomplete`/`cancelled`/`stale-revision`,
 *   never a measured pass.
 *
 * Thresholds are plain documented presentation/display values and are carried
 * on every finding. Deliberate darkness, intended flashes and deliberate crops
 * are recorded with raw measurements intact; they downgrade only measured
 * fail findings, never unknown/incomplete evidence. Art direction (reviewer)
 * decides whether darkness is intentional.
 */

export const MAX_VISUAL_REVIEW_VIEWS = 3
export const MAX_VISUAL_REVIEW_TARGETS_PER_VIEW = 16
export const MAX_VISUAL_REVIEW_FINDINGS = 64
export const MAX_VISUAL_REVIEW_WORST_FRAMES = 8
export const MAX_VISUAL_REVIEW_MASK_ROWS = 64
export const MAX_VISUAL_REVIEW_LISTED_REASONS = 32
export const DEFAULT_VISUAL_REVIEW_DITHER_TILE = 4
/**
 * Secondary guard on the worst individual full dither tile: a tile may exceed
 * `maxPerCellLuminanceDelta` by up to 50% while the mean across tiles stays
 * within tolerance. Recorded on exposure-pumping findings as
 * `measurement.maxTileTolerance` / `measurement.tileGuardFactor`.
 */
export const VISUAL_REVIEW_MAX_TILE_GUARD_FACTOR = 1.5
export const VISUAL_REVIEW_THRESHOLD_SOURCE = 'default-presentation-display-thresholds'

/** Display luminance weights, mirroring the native composition contrast kernel. */
export const VISUAL_REVIEW_LUMA = { r: 0.2126, g: 0.7152, b: 0.0722 } as const

export type VisualReviewEvidenceErrorCode = 'invalid-input' | 'stale-revision' | 'cancelled'

export class VisualReviewEvidenceError extends Error {
  readonly code: VisualReviewEvidenceErrorCode
  constructor(code: VisualReviewEvidenceErrorCode, message: string) {
    super(message)
    this.name = 'VisualReviewEvidenceError'
    this.code = code
  }
}

function fail(code: VisualReviewEvidenceErrorCode, message: string): never {
  throw new VisualReviewEvidenceError(code, message)
}

// ---------------------------------------------------------------------------
// Documented display thresholds
// ---------------------------------------------------------------------------

export interface VisualReviewThresholdsInput {
  /** Display luminance at/above which target pixels count as emissive/specular highlights. */
  highlightLuminance?: number
  /** Display luminance at/below which target pixels count as crushed shadows. */
  shadowLuminance?: number
  /** Max display luminance for an empty black background (no target silhouettes). */
  backgroundBlackLuminance?: number
  /** Minimum measured local silhouette-edge separation (relative luminance delta). */
  minLocalSeparation?: number
  /** Minimum silhouette area fraction before occupancy is treated as negligible. */
  minOccupancyFraction?: number
  /** Silhouettes with fewer than this many pixels are subpixel-uncertain (native: 1–3 px). */
  subpixelSilhouetteMax?: number
  /** Highlight pixel fraction of a visible target that indicates emissive clipping. */
  maxHighlightClipFraction?: number
  /** Shadow pixel fraction of a visible target that indicates an underexposed hero. */
  maxShadowCrushFraction?: number
  /** Full ordered-dither tile mean luminance delta tolerance between repeated poses. */
  maxPerCellLuminanceDelta?: number
  /** Raw per-pixel luminance delta above which tile averaging must be consulted. */
  maxRawPixelDelta?: number
  /** Single-frame mean luminance jump relative to both neighbours indicating a flash. */
  flashLuminanceJump?: number
  /** Minimum stable pixels required for a motion-compensated patch measurement. */
  minStablePatchPixels?: number
}

export interface VisualReviewThresholds {
  readonly highlightLuminance: number
  readonly shadowLuminance: number
  readonly backgroundBlackLuminance: number
  readonly minLocalSeparation: number
  readonly minOccupancyFraction: number
  readonly subpixelSilhouetteMax: number
  readonly maxHighlightClipFraction: number
  readonly maxShadowCrushFraction: number
  readonly maxPerCellLuminanceDelta: number
  readonly maxRawPixelDelta: number
  readonly flashLuminanceJump: number
  readonly minStablePatchPixels: number
  readonly source: string
}

export const DEFAULT_VISUAL_REVIEW_THRESHOLDS: Readonly<VisualReviewThresholds> = {
  highlightLuminance: 0.98,
  shadowLuminance: 0.02,
  backgroundBlackLuminance: 0.02,
  minLocalSeparation: 0.05,
  minOccupancyFraction: 0.0004,
  subpixelSilhouetteMax: 4,
  maxHighlightClipFraction: 0.05,
  maxShadowCrushFraction: 0.9,
  maxPerCellLuminanceDelta: 0.04,
  maxRawPixelDelta: 0.12,
  flashLuminanceJump: 0.15,
  minStablePatchPixels: 16,
  source: VISUAL_REVIEW_THRESHOLD_SOURCE,
}

function resolveThresholds(input?: VisualReviewThresholdsInput): VisualReviewThresholds {
  if (!input) return { ...DEFAULT_VISUAL_REVIEW_THRESHOLDS }
  const merged: VisualReviewThresholds = {
    ...DEFAULT_VISUAL_REVIEW_THRESHOLDS,
    source: 'caller-over-default-presentation-display-thresholds',
  }
  const keys: readonly (keyof VisualReviewThresholdsInput)[] = [
    'highlightLuminance',
    'shadowLuminance',
    'backgroundBlackLuminance',
    'minLocalSeparation',
    'minOccupancyFraction',
    'subpixelSilhouetteMax',
    'maxHighlightClipFraction',
    'maxShadowCrushFraction',
    'maxPerCellLuminanceDelta',
    'maxRawPixelDelta',
    'flashLuminanceJump',
    'minStablePatchPixels',
  ]
  for (const key of keys) {
    const value = input[key]
    if (value === undefined) continue
    if (!Number.isFinite(value) || value < 0) {
      fail('invalid-input', `thresholds.${key} must be a finite non-negative number.`)
    }
    ;(merged as unknown as Record<string, number>)[key] = value
  }
  if (merged.shadowLuminance >= merged.highlightLuminance) {
    fail('invalid-input', 'thresholds.shadowLuminance must be below thresholds.highlightLuminance.')
  }
  if (merged.maxPerCellLuminanceDelta > merged.maxRawPixelDelta) {
    fail(
      'invalid-input',
      'thresholds.maxPerCellLuminanceDelta must not exceed thresholds.maxRawPixelDelta.',
    )
  }
  return merged
}

// ---------------------------------------------------------------------------
// Capability matrix (honest incomplete reporting)
// ---------------------------------------------------------------------------

export interface VisualReviewCapabilities {
  readonly reviewModelVisibilityChecks: boolean
  readonly nativeMasksPresent: boolean
  readonly compositionEvidencePresent: boolean
  readonly rendererAvailable: boolean
  readonly syntheticPixelArraysAvailable: boolean
  /** GPU/host pixel parity is never measured by this data-only analyzer. */
  readonly gpuPixelParity: 'UNAVAILABLE'
}

export type VisualReviewCapabilityStatus = 'AVAILABLE' | 'UNAVAILABLE' | 'INCOMPLETE'

export interface VisualReviewCapabilityRow {
  readonly name: string
  readonly status: VisualReviewCapabilityStatus
  readonly evidence: string
}

function capabilityMatrix(
  capabilities: VisualReviewCapabilities,
  context: { hasVisibility: boolean; hasFrames: boolean; interruptedBatches: number },
): readonly VisualReviewCapabilityRow[] {
  const row = (
    name: string,
    status: VisualReviewCapabilityStatus,
    evidence: string,
  ): VisualReviewCapabilityRow => ({ name, status, evidence })
  return [
    row(
      'review_model.visibilityChecks',
      capabilities.reviewModelVisibilityChecks
        ? context.interruptedBatches > 0
          ? 'INCOMPLETE'
          : 'AVAILABLE'
        : 'UNAVAILABLE',
      context.hasVisibility
        ? 'Caller supplied review_model visibility-check evidence; no query is advertised by A8.'
        : 'No review_model visibility evidence supplied.',
    ),
    row(
      'visiblePixels.masks',
      capabilities.nativeMasksPresent ? 'AVAILABLE' : 'UNAVAILABLE',
      capabilities.nativeMasksPresent
        ? 'Native bits-base64 mask evidence reported present.'
        : 'Missing native mask evidence; no pass verdict may be emitted.',
    ),
    row(
      'visiblePixels.composition',
      capabilities.compositionEvidencePresent ? 'AVAILABLE' : 'UNAVAILABLE',
      capabilities.compositionEvidencePresent
        ? 'Normalized composition/mask digest and silhouette-edge contrast supplied.'
        : 'Composition contrast or mask digest absent.',
    ),
    row(
      'rendererAvailable',
      capabilities.rendererAvailable
        ? context.interruptedBatches > 0
          ? 'INCOMPLETE'
          : 'AVAILABLE'
        : 'UNAVAILABLE',
      capabilities.rendererAvailable
        ? 'Caller declared an available renderer; A8 issues zero render calls.'
        : 'Renderer unavailable; temporal and exposure verdicts stay incomplete.',
    ),
    row(
      'syntheticPixelArrays',
      capabilities.syntheticPixelArraysAvailable ? 'AVAILABLE' : 'UNAVAILABLE',
      context.hasFrames
        ? 'Isolated fixture RGBA arrays with explicit target masks supplied.'
        : 'No synthetic pixel frames supplied.',
    ),
    row(
      'gpuPixelParity',
      'UNAVAILABLE',
      'UNAVAILABLE: no live GPU/host pixel parity render or comparison was requested or performed.',
    ),
  ]
}

// ---------------------------------------------------------------------------
// Input shapes: native review_model visibility evidence + isolated fixtures
// ---------------------------------------------------------------------------

export interface VisualReviewCompositionContrast {
  readonly status?: 'measured' | 'unmeasured'
  readonly meanAbsoluteDelta?: number | null
  readonly edgeSamples?: number
  readonly unknownBackgroundEdges?: number
  readonly reason?: string
}

export interface VisualReviewMaskComposition {
  readonly sampleWidth?: number
  readonly sampleHeight?: number
  readonly status?: string
  readonly occupiedBounds?: {
    readonly minX: number
    readonly minY: number
    readonly maxX: number
    readonly maxY: number
    readonly width: number
    readonly height: number
  } | null
  readonly edgeMargins?: {
    readonly left: number
    readonly right: number
    readonly top: number
    readonly bottom: number
    readonly min: number
  } | null
  readonly visibleFraction?: number | null
  readonly occupiedFrameFraction?: number
  readonly visibleFrameFraction?: number
  readonly silhouettePixels?: number
  readonly visiblePixels?: number
  readonly clipping?: {
    readonly clipped?: boolean
    readonly edges?: readonly string[]
    readonly deliberateCrop?: boolean
  }
  readonly flags?: readonly string[]
  readonly silhouetteMaskDigest?: string | null
  readonly visibleMaskDigest?: string | null
  readonly contrast?: VisualReviewCompositionContrast
}

export interface VisualReviewVisibilityTarget {
  readonly id: string
  readonly visiblePixels: number
  readonly silhouettePixels: number
  readonly visibilityRatio?: number | null
  readonly approximate?: boolean
  readonly status?: 'unmeasurable' | 'occluded' | 'visible' | 'partial'
  readonly reason?: string
  readonly caveats?: readonly string[]
  readonly flags?: readonly string[]
  readonly composition?: VisualReviewMaskComposition | null
  readonly maskEvidence?: 'present' | 'missing'
}

export interface VisualReviewVisibilityCheck {
  readonly index?: number
  readonly cameraId?: string
  readonly view?: string
  readonly clipId?: string
  readonly frame?: number
  readonly animated?: boolean
  readonly deliberateCrop?: boolean
  readonly sampleWidth?: number
  readonly sampleHeight?: number
  readonly maskEvidence?: 'present' | 'missing'
  readonly compositionAvailable?: boolean
  readonly caveats?: readonly string[]
  readonly targets: readonly VisualReviewVisibilityTarget[]
}

export interface VisualReviewVisibilityEvidence {
  readonly requested?: boolean
  readonly sampleWidth?: number
  readonly sampleHeight?: number
  readonly distinctViews?: number
  readonly posePasses?: number
  readonly caveats?: readonly string[]
  readonly checks: readonly VisualReviewVisibilityCheck[]
  readonly frameEvidence?: {
    readonly byWeakestContrast?: readonly Record<string, unknown>[]
    readonly byWeakestMargin?: readonly Record<string, unknown>[]
    readonly categories?: Record<string, unknown>
    readonly limits?: Record<string, unknown>
    readonly paging?: string
  }
}

export type VisualReviewMaskArray = Uint8Array | readonly number[] | readonly boolean[]

export interface VisualReviewTargetPixelMask {
  /** All projected silhouette pixels of the target at the sampled resolution. */
  readonly silhouette?: VisualReviewMaskArray
  /** Visible (unoccluded) target pixels; also constrains silhouette when given. */
  readonly visible?: VisualReviewMaskArray
  /** Alpha/masked non-target foreground pixels hiding target pixels. */
  readonly alphaForegroundMask?: VisualReviewMaskArray
  readonly approximate?: boolean
  /** Precomputed FNV-1a 64-bit mask digest; computed from `visible` when omitted. */
  readonly digest?: string
}

export interface VisualReviewPixelFrame {
  readonly frameId: string
  readonly width: number
  readonly height: number
  /** RGBA bytes (length width * height * 4). */
  readonly rgba: Uint8Array | readonly number[]
  readonly clipId?: string
  readonly frame?: number
  readonly view?: string
  readonly cameraId?: string
  /** Shared identity for fixed-pose repeated seeks and stationary holds. */
  readonly poseKey?: string
  readonly acquisition?: 'seek' | 'hold' | 'sequence'
  /** False marks transparent/unknown background pixels (alpha < 255 also marks them). */
  readonly knownBackground?: boolean
  readonly targetMasks?: Readonly<Record<string, VisualReviewTargetPixelMask>>
  readonly newlyVisibleMask?: VisualReviewMaskArray
  readonly intendedFlashMask?: VisualReviewMaskArray
  /** Full ordered-dither tile side (Bayer 4×4 by default). */
  readonly ditherTile?: number
}

export interface VisualReviewPoseGroup {
  readonly poseKey: string
  readonly frameIds: readonly string[]
  readonly kind?: 'seek-repeat' | 'stationary-hold'
  readonly targetIds?: readonly string[]
  readonly clipId?: string
  readonly view?: string
  readonly rationale?: string
}

export interface VisualReviewMotionPatch {
  readonly fromFrameId: string
  readonly toFrameId: string
  /** Integer pixel translation of `from` into `to`. */
  readonly dx: number
  readonly dy: number
  readonly targetIds?: readonly string[]
  readonly region?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly luminanceTolerance?: number
}

export type VisualReviewExceptionKind =
  | 'intentional-darkness'
  | 'intended-flash'
  | 'deliberate-crop'
  | 'newly-visible'

export interface VisualReviewException {
  readonly kind: VisualReviewExceptionKind
  readonly targetIds?: readonly string[]
  readonly frameIds?: readonly string[]
  readonly clipId?: string
  readonly frameRange?: { readonly start: number; readonly endInclusive: number }
  readonly reason: string
}

export interface VisualReviewEvidenceRequest {
  /** Required revision pin; moved revisions yield an incomplete stale result. */
  readonly baseRevision: number
  /** Structured `review_model` visibility evidence (plain parsed JSON). */
  readonly visibility?: VisualReviewVisibilityEvidence
  /** Isolated synthetic RGBA fixtures; never a live artist-scene render. */
  readonly frames?: readonly VisualReviewPixelFrame[]
  readonly poseGroups?: readonly VisualReviewPoseGroup[]
  readonly motionPatches?: readonly VisualReviewMotionPatch[]
  readonly thresholds?: VisualReviewThresholdsInput
  readonly exceptions?: readonly VisualReviewException[]
  readonly capabilities?: Partial<VisualReviewCapabilities>
  readonly rendererAvailable?: boolean
  /** Upstream interrupted visibility-check batches; never become a pass. */
  readonly interruptedBatches?: readonly string[]
  /** Explicit image-output opt-in; A8 still issues no render calls. */
  readonly requestImages?: boolean
  /** Human labels stored only in the report's `labels` map. */
  readonly labels?: Readonly<Record<string, string>>
}

export interface VisualReviewEvidenceOptions {
  readonly signal?: AbortSignal
  readonly currentRevision?: number | (() => number)
  readonly isCurrent?: () => boolean
  readonly onCheckMeasured?: (info: { checkId: string; targetIds: readonly string[] }) => void
}

// ---------------------------------------------------------------------------
// Report shapes
// ---------------------------------------------------------------------------

export type VisualReviewStatus = 'measured' | 'incomplete' | 'cancelled' | 'stale-revision'
export type VisualReviewOwner = 'surface' | 'reviewer' | 'unassigned'
export type VisualReviewVerdict = 'pass' | 'fail' | 'unknown' | 'intentional' | 'incomplete'
export type VisualReviewTargetClass =
  | 'visible'
  | 'offscreen'
  | 'occluded'
  | 'subpixel'
  | 'alpha-uncertain'
  | 'empty-background'
  | 'underexposed'
  | 'highlight-clipped'
  | 'low-separation'
  | 'incomplete'

export interface VisualReviewThresholdRecord {
  readonly name: string
  readonly value: number
  readonly unit: string
  readonly source: string
}

export interface VisualReviewFinding {
  readonly id: string
  readonly code: string
  readonly kind: 'visibility' | 'exposure' | 'separation' | 'continuity' | 'dither' | 'flash' | 'evidence'
  readonly severity: 'fail' | 'warn' | 'info' | 'unknown'
  readonly verdict: VisualReviewVerdict
  readonly targetIds: readonly string[]
  readonly frameIds: readonly string[]
  readonly worstFrameId: string | null
  readonly view: string | null
  readonly measurement: Record<string, number | string | boolean | null>
  readonly threshold: VisualReviewThresholdRecord | null
  readonly maskDigest: string | null
  readonly deliberateCrop: boolean
  readonly exceptionApplied: boolean
  readonly ownerSuggestion: VisualReviewOwner
  readonly reason: string
  readonly nextInspection: string
}

export interface VisualReviewTargetMeasurement {
  readonly measurementId: string
  readonly frameId: string
  readonly view: string | null
  readonly targetId: string
  readonly source: 'review-model' | 'synthetic-pixels'
  readonly occupancy: number | null
  readonly visibleFraction: number | null
  readonly highlightFraction: number | null
  readonly shadowFraction: number | null
  readonly meanLuminance: number | null
  readonly localSeparation: number | null
  readonly separationStatus: 'measured' | 'unmeasured' | 'missing'
  readonly backgroundStatus: 'empty-black' | 'known' | 'unknown'
  readonly classification: VisualReviewTargetClass
  /** Finding verdict for this target measurement; unknown/incomplete never pass. */
  readonly verdict: VisualReviewVerdict
  readonly maskDigest: string | null
  readonly caveats: readonly string[]
}

export interface VisualReviewContinuityMeasurement {
  readonly id: string
  readonly kind: 'seek-parity' | 'stationary-hold' | 'motion-compensated-patch'
  readonly frameIds: readonly string[]
  readonly view: string | null
  readonly stablePixels: number
  readonly meanRawDelta: number | null
  readonly meanTileDelta: number | null
  readonly maxTileDelta: number | null
  readonly tolerance: number | null
  readonly rawTolerance: number | null
  readonly excludedPixels: {
    readonly newlyVisible: number
    readonly intendedFlash: number
    readonly unstable: number
  }
  readonly verdict: 'pass' | 'stable-pattern' | 'exposure-pumping' | 'incomplete'
  readonly maskDigest: string | null
  readonly reason: string
}

export interface VisualReviewMaskEvidenceRow {
  readonly frameId: string
  readonly view: string | null
  readonly targetId: string
  readonly status: 'present' | 'missing' | 'unknown'
  readonly silhouetteDigest: string | null
  readonly visibleDigest: string | null
  readonly silhouettePixels: number | null
  readonly visiblePixels: number | null
  readonly occupancy: number | null
  readonly visibleFraction: number | null
  readonly localSeparation: number | null
  readonly caveats: readonly string[]
}

export interface VisualReviewWorstFrame {
  readonly frameId: string
  readonly code: string
  readonly metric: string
  readonly value: number
  readonly tolerance: number | null
  readonly maskDigest: string | null
  readonly targetIds: readonly string[]
  readonly view: string | null
  readonly ownerSuggestion: VisualReviewOwner
  readonly reason: string
}

export interface VisualReviewDeliberateCrop {
  readonly frameId: string
  readonly view: string | null
  readonly targetId: string
  readonly source: 'declared-check' | 'native-composition' | 'exception'
  readonly edges: readonly string[]
}

export interface VisualReviewExceptionReceipt {
  readonly kind: VisualReviewExceptionKind
  readonly reason: string
  readonly frameIds: readonly string[]
  readonly targetIds: readonly string[]
  readonly appliedToFindings: number
}

export interface VisualReviewCoverage {
  readonly scheduledChecks: number
  readonly inspectedChecks: number
  readonly omittedChecks: number
  readonly unavailableChecks: number
  readonly interruptedBatches: number
  readonly targetsRequested: number
  readonly targetsMeasured: number
  readonly targetsUnknown: number
  readonly pixelFrames: number
  readonly poseGroups: number
  readonly motionPatches: number
  readonly ditherTile: number
  readonly incompleteReasons: readonly string[]
  readonly omittedIncompleteReasons: number
}

export interface VisualReviewEvidenceReport {
  readonly kind: 'visual-review-evidence'
  readonly baseRevision: number
  readonly status: VisualReviewStatus
  readonly cancelled: boolean
  readonly staleRevision: boolean
  readonly thresholds: VisualReviewThresholds
  readonly capabilities: VisualReviewCapabilities
  readonly capabilityMatrix: readonly VisualReviewCapabilityRow[]
  readonly coverage: VisualReviewCoverage
  readonly masks: {
    readonly evidence: 'present' | 'missing' | 'partial' | 'unavailable'
    readonly rows: readonly VisualReviewMaskEvidenceRow[]
    readonly omittedRows: number
  }
  readonly targetMeasurements: readonly VisualReviewTargetMeasurement[]
  readonly continuity: readonly VisualReviewContinuityMeasurement[]
  readonly findings: readonly VisualReviewFinding[]
  readonly omittedFindings: number
  readonly worstFrames: readonly VisualReviewWorstFrame[]
  readonly omittedWorstFrames: number
  readonly deliberateCrops: readonly VisualReviewDeliberateCrop[]
  readonly exceptionsApplied: readonly VisualReviewExceptionReceipt[]
  readonly labels: Readonly<Record<string, string>>
  readonly renderCalls: 0
  readonly filesCreated: 0
  readonly claimedAdvertisedQuery: null
  readonly paging: string
  readonly flagsNote: string
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function round(value: number, digits = 6): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

export function visualReviewLuminance(r: number, g: number, b: number): number {
  return (VISUAL_REVIEW_LUMA.r * r + VISUAL_REVIEW_LUMA.g * g + VISUAL_REVIEW_LUMA.b * b) / 255
}

/** FNV-1a 64-bit lowercase hex over mask bytes (mirrors native mask digests). */
export function visualReviewMaskDigest(mask: VisualReviewMaskArray): string {
  let hash = 0xcbf29ce484222325n
  const prime = 0x100000001b3n
  const mod = 0xffffffffffffffffn
  for (let i = 0; i < mask.length; i += 1) {
    hash = (hash ^ BigInt(maskAt(mask, i))) & mod
    hash = (hash * prime) & mod
  }
  return hash.toString(16).padStart(16, '0')
}

function maskAt(mask: VisualReviewMaskArray, index: number): number {
  const value = mask[index]
  return value === true || value === 1 ? 1 : 0
}

function maskLength(mask: VisualReviewMaskArray, width: number, height: number, name: string): void {
  if (mask.length !== width * height) {
    fail('invalid-input', `${name} must have exactly width * height (${width * height}) entries.`)
  }
}

function checkViewKey(check: VisualReviewVisibilityCheck): string {
  return check.cameraId ? `camera:${check.cameraId}` : `view:${check.view ?? 'unknown'}`
}

function checkFrameId(check: VisualReviewVisibilityCheck, index: number): string {
  const source = check.cameraId ? `camera:${check.cameraId}` : `view:${check.view ?? 'unknown'}`
  return `${source}|clip:${check.clipId ?? ''}|frame:${check.frame ?? ''}|check:${check.index ?? index}`
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value)
      out.push(value)
    }
  }
  return out
}

function pushReason(reasons: Set<string>, reason: string): void {
  if (reasons.size < MAX_VISUAL_REVIEW_LISTED_REASONS) reasons.add(reason)
}

function thresholdRecord(
  name: string,
  value: number,
  unit: string,
  source: string,
): VisualReviewThresholdRecord {
  return { name, value: round(value), unit, source }
}

export interface VisualReviewVisibilityBatch {
  readonly checks: readonly VisualReviewVisibilityCheck[]
  readonly pageIndex: number
  /** Input check positions split into multiple chunks because of >16 targets. */
  readonly splitCheckIndexes: readonly number[]
}

/** Deterministically split one oversized check into ≤16-distinct-target chunks. */
function splitOversizedCheck(
  check: VisualReviewVisibilityCheck,
): readonly VisualReviewVisibilityCheck[] {
  const seen = new Set<string>()
  const distinct: VisualReviewVisibilityTarget[] = []
  for (const target of check.targets) {
    if (seen.has(target.id)) continue
    seen.add(target.id)
    distinct.push(target)
  }
  if (distinct.length <= MAX_VISUAL_REVIEW_TARGETS_PER_VIEW) return [check]
  const chunks: VisualReviewVisibilityCheck[] = []
  for (let offset = 0; offset < distinct.length; offset += MAX_VISUAL_REVIEW_TARGETS_PER_VIEW) {
    chunks.push({
      ...check,
      targets: distinct.slice(offset, offset + MAX_VISUAL_REVIEW_TARGETS_PER_VIEW),
    })
  }
  return chunks
}

/**
 * Partition visibility checks into bounded review_model batches (≤3 distinct
 * views/cameras and ≤16 distinct targets per view), preserving check order.
 * Oversized single-view target lists are split deterministically into
 * consecutive ≤16-target chunks and the split input positions are reported in
 * `splitCheckIndexes`.
 */
export function partitionVisibilityChecks(
  checks: readonly VisualReviewVisibilityCheck[],
): readonly VisualReviewVisibilityBatch[] {
  if (checks.length === 0) return []
  const batches: { checks: VisualReviewVisibilityCheck[]; splitCheckIndexes: number[] }[] = []
  let current: VisualReviewVisibilityCheck[] = []
  let splitIndexes: number[] = []
  let viewsInCurrent: Set<string> = new Set()
  let targetsInCurrent: Map<string, Set<string>> = new Map()

  const flush = (): void => {
    if (current.length === 0) return
    batches.push({ checks: current, splitCheckIndexes: splitIndexes })
    current = []
    splitIndexes = []
    viewsInCurrent = new Set()
    targetsInCurrent = new Map()
  }

  checks.forEach((check, checkIndex) => {
    const chunks = splitOversizedCheck(check)
    const wasSplit = chunks.length > 1
    const viewKey = checkViewKey(check)
    for (const chunk of chunks) {
      const chunkIds = chunk.targets.map((target) => target.id)
      const candidateViews = new Set(viewsInCurrent)
      if (viewKey !== 'view:unknown') candidateViews.add(viewKey)
      const candidateTargets = new Map(targetsInCurrent)
      const nextTargets = new Set(candidateTargets.get(viewKey) ?? [])
      for (const id of chunkIds) nextTargets.add(id)
      candidateTargets.set(viewKey, nextTargets)

      const tooManyViews = candidateViews.size > MAX_VISUAL_REVIEW_VIEWS
      const tooManyTargets = [...candidateTargets.values()].some(
        (set) => set.size > MAX_VISUAL_REVIEW_TARGETS_PER_VIEW,
      )
      if (tooManyViews || tooManyTargets) {
        flush()
        if (viewKey !== 'view:unknown') viewsInCurrent.add(viewKey)
        targetsInCurrent.set(viewKey, new Set(chunkIds))
      } else {
        viewsInCurrent = candidateViews
        targetsInCurrent = candidateTargets
      }
      if (wasSplit) splitIndexes.push(checkIndex)
      current.push(chunk)
    }
  })
  flush()
  return batches.map((batch, pageIndex) => ({ ...batch, pageIndex }))
}

function validateVisibilityBatch(checks: readonly VisualReviewVisibilityCheck[]): void {
  const views = new Set<string>()
  const targetsByView = new Map<string, Set<string>>()
  for (const check of checks) {
    const viewKey = checkViewKey(check)
    views.add(viewKey)
    const set = targetsByView.get(viewKey) ?? new Set<string>()
    for (const target of check.targets) set.add(target.id)
    targetsByView.set(viewKey, set)
  }
  if (views.size > MAX_VISUAL_REVIEW_VIEWS) {
    fail(
      'invalid-input',
      `A visibility batch may name at most ${MAX_VISUAL_REVIEW_VIEWS} distinct views/cameras (${views.size} supplied). Partition with partitionVisibilityChecks.`,
    )
  }
  for (const [viewKey, set] of targetsByView) {
    if (set.size > MAX_VISUAL_REVIEW_TARGETS_PER_VIEW) {
      fail(
        'invalid-input',
        `Visibility batch view ${viewKey} may name at most ${MAX_VISUAL_REVIEW_TARGETS_PER_VIEW} targets (${set.size} supplied). Partition with partitionVisibilityChecks.`,
      )
    }
  }
}

// ---------------------------------------------------------------------------
// Exception matching
// ---------------------------------------------------------------------------

interface ExceptionContext {
  readonly frameId: string
  readonly frameNumber?: number
  readonly clipId?: string
  readonly targetIds: readonly string[]
}

function exceptionMatches(
  exception: VisualReviewException,
  kind: VisualReviewExceptionKind,
  context: ExceptionContext,
): boolean {
  if (exception.kind !== kind) return false
  if (exception.clipId !== undefined && exception.clipId !== context.clipId) return false
  if (
    exception.frameIds !== undefined &&
    !exception.frameIds.includes(context.frameId) &&
    !exception.frameIds.includes('*')
  ) {
    return false
  }
  if (exception.frameRange !== undefined && context.frameNumber !== undefined) {
    if (
      context.frameNumber < exception.frameRange.start ||
      context.frameNumber > exception.frameRange.endInclusive
    ) {
      return false
    }
  }
  if (
    exception.targetIds !== undefined &&
    exception.targetIds.length > 0 &&
    !context.targetIds.some((id) => exception.targetIds?.includes(id))
  ) {
    return false
  }
  return true
}

function hasException(
  exceptions: readonly VisualReviewException[],
  kind: VisualReviewExceptionKind,
  context: ExceptionContext,
): VisualReviewException | null {
  return exceptions.find((exception) => exceptionMatches(exception, kind, context)) ?? null
}

// ---------------------------------------------------------------------------
// Finding accumulation
// ---------------------------------------------------------------------------

interface Accumulator {
  readonly findings: VisualReviewFinding[]
  readonly worstFrames: VisualReviewWorstFrame[]
  readonly maskRows: VisualReviewMaskEvidenceRow[]
  readonly deliberateCrops: VisualReviewDeliberateCrop[]
  readonly incompleteReasons: Set<string>
  readonly exceptionReceipts: Map<string, MutableExceptionReceipt>
}

interface MutableExceptionReceipt {
  kind: VisualReviewExceptionKind
  reason: string
  frameIds: string[]
  targetIds: string[]
  appliedToFindings: number
}

function createAccumulator(): Accumulator {
  return {
    findings: [],
    worstFrames: [],
    maskRows: [],
    deliberateCrops: [],
    incompleteReasons: new Set<string>(),
    exceptionReceipts: new Map(),
  }
}

function noteException(
  acc: Accumulator,
  exception: VisualReviewException,
  frameIds: readonly string[],
  targetIds: readonly string[],
): void {
  const key = `${exception.kind}|${exception.reason}`
  const existing = acc.exceptionReceipts.get(key)
  if (existing) {
    for (const id of frameIds) if (!existing.frameIds.includes(id)) existing.frameIds.push(id)
    for (const id of targetIds) if (!existing.targetIds.includes(id)) existing.targetIds.push(id)
    return
  }
  acc.exceptionReceipts.set(key, {
    kind: exception.kind,
    reason: exception.reason,
    frameIds: [...frameIds],
    targetIds: [...targetIds],
    appliedToFindings: 0,
  })
}

function addFinding(
  acc: Accumulator,
  finding: Omit<VisualReviewFinding, 'id'>,
  worst?: Omit<VisualReviewWorstFrame, 'frameId'> & { readonly frameId: string | null },
  appliedExceptionKind?: VisualReviewExceptionKind,
): void {
  const id = `vf-${acc.findings.length + 1}`
  acc.findings.push({ id, ...finding })
  if (finding.exceptionApplied && appliedExceptionKind) {
    for (const receipt of acc.exceptionReceipts.values()) {
      if (receipt.kind === appliedExceptionKind) receipt.appliedToFindings += 1
    }
  }
  if (worst && worst.frameId !== null && acc.worstFrames.length < MAX_VISUAL_REVIEW_WORST_FRAMES * 4) {
    acc.worstFrames.push({
      frameId: worst.frameId,
      code: worst.code,
      metric: worst.metric,
      value: round(worst.value),
      tolerance: worst.tolerance === null ? null : round(worst.tolerance),
      maskDigest: worst.maskDigest,
      targetIds: [...worst.targetIds],
      view: worst.view,
      ownerSuggestion: worst.ownerSuggestion,
      reason: worst.reason,
    })
  }
  if (finding.verdict === 'incomplete' || finding.verdict === 'unknown') {
    pushReason(acc.incompleteReasons, finding.reason)
  }
}

function sortedWorstFrames(acc: Accumulator): {
  readonly rows: readonly VisualReviewWorstFrame[]
  readonly omitted: number
} {
  const ranked = [...acc.worstFrames].sort((left, right) => {
    const severity = (finding: VisualReviewWorstFrame): number =>
      finding.ownerSuggestion === 'surface' || finding.metric.includes('delta')
        ? 2
        : finding.metric.includes('fraction')
          ? 1
          : 0
    const diff = severity(right) - severity(left)
    if (diff !== 0) return diff
    const magnitude = (value: number, tolerance: number | null): number =>
      tolerance === null ? value : Math.abs(value - tolerance)
    const delta = magnitude(right.value, right.tolerance) - magnitude(left.value, left.tolerance)
    if (delta !== 0) return delta
    return left.frameId.localeCompare(right.frameId)
  })
  const rows = ranked.slice(0, MAX_VISUAL_REVIEW_WORST_FRAMES)
  return { rows, omitted: ranked.length - rows.length }
}

// ---------------------------------------------------------------------------
// Lane A: review_model visibility-check evidence
// ---------------------------------------------------------------------------

function classifyVisibilityTarget(
  target: VisualReviewVisibilityTarget,
  check: VisualReviewVisibilityCheck,
  frameId: string,
  view: string | null,
  thresholds: VisualReviewThresholds,
  exceptions: readonly VisualReviewException[],
  acc: Accumulator,
): VisualReviewTargetMeasurement {
  const composition = target.composition ?? null
  const flags = uniqueStrings([
    ...(check.caveats ?? []),
    ...(target.caveats ?? []),
    ...(target.flags ?? []),
    ...(composition?.flags ?? []),
  ])
  const maskEvidence =
    check.maskEvidence === 'present' && target.maskEvidence !== 'missing'
      ? 'present'
      : 'missing'
  const silhouetteDigest = composition?.silhouetteMaskDigest ?? null
  const visibleDigest = composition?.visibleMaskDigest ?? null
  const maskDigest = silhouetteDigest ?? visibleDigest
  const samplePixels = (check.sampleWidth ?? composition?.sampleWidth ?? 0) *
    (check.sampleHeight ?? composition?.sampleHeight ?? 0)
  const silhouettePixels = composition?.silhouettePixels ?? target.silhouettePixels
  const visiblePixels = composition?.visiblePixels ?? target.visiblePixels
  const occupancy =
    composition?.occupiedFrameFraction ??
    (samplePixels > 0 ? silhouettePixels / samplePixels : null)
  const visibleFraction =
    composition?.visibleFraction ??
    target.visibilityRatio ??
    (silhouettePixels > 0 ? visiblePixels / silhouettePixels : null)
  const contrast = composition?.contrast
  const localSeparation = contrast?.status === 'measured' ? contrast.meanAbsoluteDelta ?? null : null
  const separationStatus: 'measured' | 'unmeasured' | 'missing' =
    localSeparation !== null
      ? 'measured'
      : composition === null || contrast === undefined
        ? 'missing'
        : 'unmeasured'
  const backgroundStatus: 'empty-black' | 'known' | 'unknown' = flags.includes('unknown-background')
    ? 'unknown'
    : silhouettePixels === 0
      ? 'empty-black'
      : 'known'
  const context: ExceptionContext = {
    frameId,
    frameNumber: check.frame,
    clipId: check.clipId,
    targetIds: [target.id],
  }

  const cropDeclared =
    check.deliberateCrop === true ||
    composition?.clipping?.deliberateCrop === true ||
    flags.includes('deliberate-crop') ||
    hasException(exceptions, 'deliberate-crop', context) !== null
  const clipped = composition?.clipping?.clipped === true || flags.includes('clipped')
  if (clipped) {
    acc.deliberateCrops.push({
      frameId,
      view,
      targetId: target.id,
      source: check.deliberateCrop === true ? 'declared-check' : composition?.clipping?.deliberateCrop === true ? 'native-composition' : 'exception',
      edges: [...(composition?.clipping?.edges ?? [])],
    })
  }

  const baseCaveats = uniqueStrings([
    ...flags,
    ...(maskEvidence === 'missing' ? ['missing-masks'] : []),
    ...(composition === null ? ['missing-composition'] : []),
    ...(maskDigest === null ? ['missing-mask-digest'] : []),
    ...(separationStatus !== 'measured' && silhouettePixels > 0
      ? [`separation-${separationStatus}`]
      : []),
  ])

  const measurementBase: Omit<VisualReviewTargetMeasurement, 'classification' | 'verdict'> = {
    measurementId: `${frameId}|target:${target.id}`,
    frameId,
    view,
    targetId: target.id,
    source: 'review-model',
    occupancy: occupancy === null ? null : round(occupancy),
    visibleFraction: visibleFraction === null ? null : round(visibleFraction),
    highlightFraction: null,
    shadowFraction: null,
    meanLuminance: null,
    localSeparation: localSeparation === null ? null : round(localSeparation),
    separationStatus,
    backgroundStatus,
    maskDigest,
    caveats: baseCaveats,
  }

  const emit = (
    classification: VisualReviewTargetClass,
    verdict: VisualReviewVerdict,
    severity: 'fail' | 'warn' | 'info' | 'unknown',
    code: string,
    kind: VisualReviewFinding['kind'],
    ownerSuggestion: VisualReviewOwner,
    reason: string,
    nextInspection: string,
    threshold: VisualReviewThresholdRecord | null = null,
    exceptionApplied = false,
    extra: Record<string, number | string | boolean | null> = {},
    worstValue?: number,
    worstMetric?: string,
    worstTolerance?: number | null,
    appliedExceptionKind?: VisualReviewExceptionKind,
  ): VisualReviewTargetMeasurement => {
    const worstFrame =
      worstValue === undefined
        ? undefined
        : {
            frameId,
            code,
            metric: worstMetric ?? code,
            value: worstValue,
            tolerance: worstTolerance ?? null,
            maskDigest,
            targetIds: [target.id],
            view,
            ownerSuggestion,
            reason,
          }
    addFinding(
      acc,
      {
        code,
        kind,
        severity,
        verdict,
        targetIds: [target.id],
        frameIds: [frameId],
        worstFrameId: frameId,
        view,
        measurement: {
          visiblePixels,
          silhouettePixels,
          visibleFraction,
          occupancy,
          localSeparation,
          ...extra,
        },
        threshold,
        maskDigest,
        deliberateCrop: cropDeclared,
        exceptionApplied,
        ownerSuggestion,
        reason,
        nextInspection,
      },
      worstFrame,
      appliedExceptionKind,
    )
    return { ...measurementBase, classification, verdict }
  }

  // 1. Offscreen / zero silhouette: unmeasurable in this framing, never occlusion.
  if (silhouettePixels === 0 || target.status === 'unmeasurable' || composition?.occupiedBounds === null && silhouettePixels === 0) {
    return emit(
      'offscreen',
      'unknown',
      'unknown',
      'offscreen-zero-silhouette',
      'visibility',
      'reviewer',
      `Target ${target.id} has zero silhouette in ${frameId}; visibility is unmeasurable in framing, not evidence of occlusion.`,
      'inspect_object for bounds or choose another view/camera',
    )
  }

  // 2. Missing masks / render support: incomplete evidence, never pass.
  if (maskEvidence !== 'present' || maskDigest === null || composition === null) {
    pushReason(acc.incompleteReasons, `missing-masks-or-composition:${frameId}:${target.id}`)
    return emit(
      'incomplete',
      'incomplete',
      'unknown',
      'incomplete-mask-evidence',
      'evidence',
      'reviewer',
      `Target ${target.id} in ${frameId} lacks present bits-base64 mask evidence, a mask digest or composition rows; no pass or defect claim is made.`,
      'repeat review_model visibilityChecks with visiblePixelMasks on a host with render support',
    )
  }

  // 3. Occluded: measured zero visible of positive silhouette.
  if (visiblePixels === 0 || target.status === 'occluded') {
    return emit(
      'occluded',
      'fail',
      'warn',
      'occluded-target',
      'visibility',
      'reviewer',
      `Target ${target.id} is occluded in ${frameId}: 0 visible of ${silhouettePixels} silhouette pixels (${maskDigest}).`,
      'inspect_object for the occluder or adjust camera/framing',
      null,
      false,
      { visibleFraction: 0 },
      silhouettePixels,
      'occluded-silhouette-pixels',
      0,
    )
  }

  // 4. Subpixel and alpha uncertainty: unknown, never fail.
  const subpixel =
    silhouettePixels < thresholds.subpixelSilhouetteMax ||
    flags.includes('subpixel-mask') ||
    flags.includes('subpixel-target')
  if (subpixel) {
    return emit(
      'subpixel',
      'unknown',
      'unknown',
      'subpixel-uncertain',
      'visibility',
      'reviewer',
      `Target ${target.id} has a ${silhouettePixels}-pixel silhouette (< ${thresholds.subpixelSilhouetteMax}) in ${frameId}; luminance/separation cannot be judged reliably.`,
      'sample a closer view or larger gate before judging this thin light',
      thresholdRecord('subpixelSilhouetteMax', thresholds.subpixelSilhouetteMax, 'pixels', thresholds.source),
    )
  }
  if (
    target.approximate === true ||
    flags.includes('transparent') ||
    flags.includes('transparent-foreground') ||
    flags.includes('alpha-approximated')
  ) {
    return emit(
      'alpha-uncertain',
      'unknown',
      'unknown',
      'alpha-uncertain',
      'visibility',
      'reviewer',
      `Target ${target.id} in ${frameId} carries approximate/alpha-masked evidence; visibility is uncertain and never a fail.`,
      'check transparent foreground ordering with inspect_object or a matched single-frame sample',
    )
  }

  // 5. Unknown background or unmeasured contrast: never fail on separation.
  if (backgroundStatus === 'unknown' || separationStatus !== 'measured') {
    const reason =
      backgroundStatus === 'unknown'
        ? `Target ${target.id} in ${frameId} has unknown/transparent background edges; local separation is unmeasured.`
        : `Target ${target.id} in ${frameId} has no measured silhouette-edge separation (${contrast?.reason ?? separationStatus}).`
    pushReason(acc.incompleteReasons, `separation-unmeasured:${frameId}:${target.id}`)
    return emit(
      'incomplete',
      'unknown',
      'unknown',
      'separation-unmeasured',
      'evidence',
      'reviewer',
      reason,
      'render against a known background or increase the target mask before judging darkness',
      null,
      false,
      { unknownBackgroundEdges: contrast?.unknownBackgroundEdges ?? null },
    )
  }

  // 6. Measured local separation below threshold, with deliberate exceptions honored.
  if (localSeparation !== null && localSeparation < thresholds.minLocalSeparation) {
    const darknessException = hasException(exceptions, 'intentional-darkness', context)
    if (darknessException) {
      noteException(acc, darknessException, [frameId], [target.id])
      return emit(
        'low-separation',
        'intentional',
        'info',
        'intentional-darkness',
        'separation',
        'reviewer',
        `Low separation ${round(localSeparation)} for ${target.id} in ${frameId} is declared intentional (${darknessException.reason}); raw measurement preserved.`,
        'confirm art direction at this pose',
        thresholdRecord('minLocalSeparation', thresholds.minLocalSeparation, 'relative-luminance', thresholds.source),
        true,
        { exceptionReason: darknessException.reason },
        localSeparation,
        'localSeparation',
        thresholds.minLocalSeparation,
        'intentional-darkness',
      )
    }
    return emit(
      'low-separation',
      'fail',
      'warn',
      'low-local-separation',
      'separation',
      'reviewer',
      `Target ${target.id} in ${frameId} has local silhouette-edge separation ${round(localSeparation)} below ${thresholds.minLocalSeparation}; art direction decides whether darkness is intentional.`,
      'review the frame with the reviewer and check lighting/background separation',
      thresholdRecord('minLocalSeparation', thresholds.minLocalSeparation, 'relative-luminance', thresholds.source),
      false,
      {},
      localSeparation,
      'localSeparation',
      thresholds.minLocalSeparation,
    )
  }

  // 7. Unintended frame-edge clipping (deliberate crop recorded separately above).
  if (clipped && !cropDeclared) {
    return emit(
      'visible',
      'fail',
      'warn',
      'frame-edge-clip',
      'visibility',
      'reviewer',
      `Target ${target.id} in ${frameId} clips a frame edge without a deliberate-crop declaration (edges: ${(composition?.clipping?.edges ?? []).join(',') || 'unknown'}).`,
      'declare deliberateCrop or adjust framing via cinematographer',
      null,
      false,
      { clipped: true, edges: (composition?.clipping?.edges ?? []).join(',') },
    )
  }

  // 8. Measured visible target with mask digest: pass.
  return emit(
    'visible',
    'pass',
    'info',
    'target-visible',
    'visibility',
    'reviewer',
    `Target ${target.id} in ${frameId} is visible with ${visiblePixels}/${silhouettePixels} pixels, separation ${localSeparation === null ? 'n/a' : round(localSeparation)} and mask digest ${maskDigest}.`,
    'no follow-up required for this sampled pose',
    thresholdRecord('minLocalSeparation', thresholds.minLocalSeparation, 'relative-luminance', thresholds.source),
  )
}

function analyzeVisibility(
  visibility: VisualReviewVisibilityEvidence,
  thresholds: VisualReviewThresholds,
  exceptions: readonly VisualReviewException[],
  acc: Accumulator,
): {
  readonly scheduled: number
  readonly inspected: number
  readonly unavailable: number
  readonly measurements: readonly VisualReviewTargetMeasurement[]
  readonly renderSupportPresent: boolean
} {
  validateVisibilityBatch(visibility.checks)
  const measurements: VisualReviewTargetMeasurement[] = []
  let scheduled = 0
  let inspected = 0
  let unavailable = 0

  visibility.checks.forEach((check, index) => {
    scheduled += check.targets.length
    const frameId = checkFrameId(check, index)
    const view = check.cameraId ? `camera:${check.cameraId}` : check.view ?? null
    if (check.maskEvidence === 'missing' || check.compositionAvailable === false) {
      unavailable += check.targets.length
      pushReason(acc.incompleteReasons, `unavailable-render-support:${frameId}`)
    } else {
      inspected += check.targets.length
    }
    for (const target of check.targets) {
      const measurement = classifyVisibilityTarget(
        target,
        check,
        frameId,
        view,
        thresholds,
        exceptions,
        acc,
      )
      measurements.push(measurement)
      acc.maskRows.push({
        frameId,
        view,
        targetId: target.id,
        status: measurement.maskDigest !== null && check.maskEvidence === 'present' ? 'present' : measurement.classification === 'offscreen' ? 'unknown' : 'missing',
        silhouetteDigest: target.composition?.silhouetteMaskDigest ?? null,
        visibleDigest: target.composition?.visibleMaskDigest ?? null,
        silhouettePixels: measurement.occupancy === null ? target.silhouettePixels : target.composition?.silhouettePixels ?? target.silhouettePixels,
        visiblePixels: target.composition?.visiblePixels ?? target.visiblePixels,
        occupancy: measurement.occupancy,
        visibleFraction: measurement.visibleFraction,
        localSeparation: measurement.localSeparation,
        caveats: measurement.caveats,
      })
    }
  })
  return {
    scheduled,
    inspected,
    unavailable,
    measurements,
    renderSupportPresent: visibility.checks.some((check) => check.maskEvidence === 'present'),
  }
}

// ---------------------------------------------------------------------------
// Lane B: synthetic RGBA pixel arrays with explicit target masks
// ---------------------------------------------------------------------------

interface PreparedFrame {
  readonly frame: VisualReviewPixelFrame
  readonly width: number
  readonly height: number
  readonly luma: Float64Array
  readonly alphaKnown: Uint8Array
  readonly tile: number
  readonly backgroundStatus: 'empty-black' | 'known' | 'unknown'
  readonly backgroundMaxLuma: number | null
  readonly silhouetteUnion: Uint8Array | null
  readonly totalSilhouettePixels: number
}

function prepareFrame(frame: VisualReviewPixelFrame, defaultTile: number): PreparedFrame {
  if (!Number.isSafeInteger(frame.width) || frame.width <= 0 || !Number.isSafeInteger(frame.height) || frame.height <= 0) {
    fail('invalid-input', `Frame ${frame.frameId} requires positive integer width and height.`)
  }
  const pixels = frame.width * frame.height
  if (frame.rgba.length !== pixels * 4) {
    fail('invalid-input', `Frame ${frame.frameId} rgba length must equal width * height * 4.`)
  }
  const tile = frame.ditherTile ?? defaultTile
  if (!Number.isSafeInteger(tile) || tile < 1 || tile > 64) {
    fail('invalid-input', `Frame ${frame.frameId} ditherTile must be an integer in [1, 64].`)
  }
  if (frame.newlyVisibleMask) maskLength(frame.newlyVisibleMask, frame.width, frame.height, `${frame.frameId}.newlyVisibleMask`)
  if (frame.intendedFlashMask) maskLength(frame.intendedFlashMask, frame.width, frame.height, `${frame.frameId}.intendedFlashMask`)

  const luma = new Float64Array(pixels)
  const alphaKnown = new Uint8Array(pixels)
  for (let i = 0; i < pixels; i += 1) {
    const o = i * 4
    luma[i] = visualReviewLuminance(frame.rgba[o], frame.rgba[o + 1], frame.rgba[o + 2])
    alphaKnown[i] = frame.rgba[o + 3] === 255 ? 1 : 0
  }

  const silhouetteUnion = frame.targetMasks ? new Uint8Array(pixels) : null
  let totalSilhouettePixels = 0
  if (frame.targetMasks && silhouetteUnion) {
    for (const masks of Object.values(frame.targetMasks)) {
      if (masks.silhouette) maskLength(masks.silhouette, frame.width, frame.height, `${frame.frameId}.targetMasks.silhouette`)
      if (masks.visible) maskLength(masks.visible, frame.width, frame.height, `${frame.frameId}.targetMasks.visible`)
      if (masks.alphaForegroundMask) maskLength(masks.alphaForegroundMask, frame.width, frame.height, `${frame.frameId}.targetMasks.alphaForegroundMask`)
      const silhouette = masks.silhouette ?? masks.visible
      if (!silhouette) continue
      for (let i = 0; i < pixels; i += 1) {
        if (maskAt(silhouette, i)) {
          silhouetteUnion[i] = 1
          totalSilhouettePixels += 1
        }
      }
    }
  }

  let bgSum = 0
  let bgCount = 0
  let bgMax = 0
  let unknownAlpha = frame.knownBackground === false
  for (let i = 0; i < pixels; i += 1) {
    if (silhouetteUnion && silhouetteUnion[i]) continue
    if (alphaKnown[i] === 0) {
      unknownAlpha = true
      continue
    }
    bgSum += luma[i]
    bgMax = Math.max(bgMax, luma[i])
    bgCount += 1
  }
  const backgroundStatus: 'empty-black' | 'known' | 'unknown' = unknownAlpha ? 'unknown' : 'known'
  return {
    frame,
    width: frame.width,
    height: frame.height,
    luma,
    alphaKnown,
    tile,
    backgroundStatus,
    backgroundMaxLuma: bgCount > 0 ? bgMax : null,
    silhouetteUnion: silhouetteUnion && totalSilhouettePixels > 0 ? silhouetteUnion : null,
    totalSilhouettePixels,
  }
}

function meanSeparation(
  prepared: PreparedFrame,
  silhouette: VisualReviewMaskArray,
  visible: VisualReviewMaskArray,
  alphaForeground?: VisualReviewMaskArray,
): { readonly value: number | null; readonly status: 'measured' | 'unmeasured'; readonly caveats: readonly string[] } {
  const { width, height, luma, alphaKnown } = prepared
  let sum = 0
  let count = 0
  let unknownBackgroundEdges = 0
  const neighbors = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ]
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x
      if (!maskAt(visible, i) || !maskAt(silhouette, i) || (alphaForeground && maskAt(alphaForeground, i))) continue
      for (const [dx, dy] of neighbors) {
        const nx = x + dx
        const ny = y + dy
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue
        const ni = ny * width + nx
        if (maskAt(silhouette, ni)) continue
        if (prepared.frame.knownBackground === false || alphaKnown[ni] === 0) {
          unknownBackgroundEdges += 1
          continue
        }
        sum += Math.abs(luma[i] - luma[ni])
        count += 1
      }
    }
  }
  if (unknownBackgroundEdges > 0) {
    return { value: null, status: 'unmeasured', caveats: ['unknown-background'] }
  }
  if (count === 0) {
    return { value: null, status: 'unmeasured', caveats: ['no-visible-silhouette-edge'] }
  }
  return { value: sum / count, status: 'measured', caveats: [] }
}

function analyzePixelTarget(
  prepared: PreparedFrame,
  targetId: string,
  thresholds: VisualReviewThresholds,
  exceptions: readonly VisualReviewException[],
  acc: Accumulator,
): VisualReviewTargetMeasurement {
  const { frame, width, height, luma } = prepared
  const frameId = frame.frameId
  const view = frame.cameraId ? `camera:${frame.cameraId}` : frame.view ?? null
  const maskRow = frame.targetMasks?.[targetId]
  const silhouette = maskRow?.silhouette ?? maskRow?.visible
  const visible = maskRow?.visible ?? silhouette
  const digest = maskRow?.digest ?? (visible ? visualReviewMaskDigest(visible) : null)
  const context: ExceptionContext = {
    frameId,
    frameNumber: frame.frame,
    clipId: frame.clipId,
    targetIds: [targetId],
  }
  let stats: Omit<VisualReviewTargetMeasurement, 'classification' | 'verdict'> = {
    measurementId: `${frameId}|target:${targetId}`,
    frameId,
    view,
    targetId,
    source: 'synthetic-pixels',
    occupancy: null,
    visibleFraction: null,
    highlightFraction: null,
    shadowFraction: null,
    meanLuminance: null,
    localSeparation: null,
    separationStatus: 'missing',
    backgroundStatus: prepared.backgroundStatus,
    maskDigest: digest,
    caveats: [],
  }
  const emit = (
    classification: VisualReviewTargetClass,
    verdict: VisualReviewVerdict,
    severity: 'fail' | 'warn' | 'info' | 'unknown',
    code: string,
    kind: VisualReviewFinding['kind'],
    ownerSuggestion: VisualReviewOwner,
    reason: string,
    nextInspection: string,
    threshold: VisualReviewThresholdRecord | null = null,
    exceptionApplied = false,
    extra: Record<string, number | string | boolean | null> = {},
    worstValue?: number,
    worstMetric?: string,
    worstTolerance?: number | null,
    appliedExceptionKind?: VisualReviewExceptionKind,
  ): VisualReviewTargetMeasurement => {
    const worstFrame =
      worstValue === undefined
        ? undefined
        : {
            frameId,
            code,
            metric: worstMetric ?? code,
            value: worstValue,
            tolerance: worstTolerance ?? null,
            maskDigest: digest,
            targetIds: [targetId],
            view,
            ownerSuggestion,
            reason,
          }
    addFinding(
      acc,
      {
        code,
        kind,
        severity,
        verdict,
        targetIds: [targetId],
        frameIds: [frameId],
        worstFrameId: frameId,
        view,
        measurement: { ...extra },
        threshold,
        maskDigest: digest,
        deliberateCrop: hasException(exceptions, 'deliberate-crop', context) !== null,
        exceptionApplied,
        ownerSuggestion,
        reason,
        nextInspection,
      },
      worstFrame,
      appliedExceptionKind,
    )
    return { ...stats, classification, verdict }
  }

  // No mask for a requested target is incomplete evidence, never a pass.
  if (!maskRow || !silhouette || !visible || !digest) {
    pushReason(acc.incompleteReasons, `missing-target-mask:${frameId}:${targetId}`)
    return emit(
      'incomplete',
      'incomplete',
      'unknown',
      'missing-target-mask',
      'evidence',
      'reviewer',
      `Target ${targetId} in ${frameId} has no explicit silhouette/visible mask rows; no pass or defect claim is made.`,
      'supply known target masks from an isolated fixture or review_model',
    )
  }

  let silhouettePixels = 0
  let visiblePixels = 0
  let highlightPixels = 0
  let shadowPixels = 0
  let lumaSum = 0
  let alphaForegroundPixels = 0
  for (let i = 0; i < width * height; i += 1) {
    if (!maskAt(silhouette, i)) continue
    silhouettePixels += 1
    if (maskRow.alphaForegroundMask && maskAt(maskRow.alphaForegroundMask, i)) {
      alphaForegroundPixels += 1
    }
    if (!maskAt(visible, i)) continue
    visiblePixels += 1
    const value = luma[i]
    lumaSum += value
    if (value >= thresholds.highlightLuminance) highlightPixels += 1
    if (value <= thresholds.shadowLuminance) shadowPixels += 1
  }
  const occupancy = silhouettePixels / (width * height)
  const visibleFraction = silhouettePixels > 0 ? visiblePixels / silhouettePixels : null
  const highlightFraction = visiblePixels > 0 ? highlightPixels / visiblePixels : null
  const shadowFraction = visiblePixels > 0 ? shadowPixels / visiblePixels : null
  const meanLuminance = visiblePixels > 0 ? lumaSum / visiblePixels : null
  const separation = meanSeparation(prepared, silhouette, visible, maskRow.alphaForegroundMask)
  const caveats = uniqueStrings([
    ...separation.caveats,
    ...(maskRow.approximate ? ['alpha-approximated'] : []),
    ...(alphaForegroundPixels > 0 ? ['transparent-foreground'] : []),
  ])
  stats = {
    ...stats,
    occupancy: round(occupancy),
    visibleFraction: visibleFraction === null ? null : round(visibleFraction),
    highlightFraction: highlightFraction === null ? null : round(highlightFraction),
    shadowFraction: shadowFraction === null ? null : round(shadowFraction),
    meanLuminance: meanLuminance === null ? null : round(meanLuminance),
    localSeparation: separation.value === null ? null : round(separation.value),
    separationStatus: separation.status,
    caveats,
    backgroundStatus:
      silhouettePixels === 0 &&
      prepared.backgroundStatus === 'known' &&
      (prepared.backgroundMaxLuma ?? 0) <= thresholds.backgroundBlackLuminance
        ? 'empty-black'
        : prepared.backgroundStatus,
  }
  const extra = {
    silhouettePixels,
    visiblePixels,
    occupancy: round(occupancy),
    visibleFraction: visibleFraction === null ? null : round(visibleFraction),
    highlightFraction: highlightFraction === null ? null : round(highlightFraction),
    shadowFraction: shadowFraction === null ? null : round(shadowFraction),
    meanLuminance: meanLuminance === null ? null : round(meanLuminance),
    localSeparation: separation.value === null ? null : round(separation.value),
  }

  // 1. Offscreen: zero silhouette.
  if (silhouettePixels === 0) {
    return emit(
      'offscreen',
      'unknown',
      'unknown',
      'offscreen-zero-silhouette',
      'visibility',
      'reviewer',
      `Target ${targetId} has zero silhouette in ${frameId}; unmeasurable in framing, not evidence of occlusion.`,
      'inspect_object for bounds or choose another view/camera',
      null,
      false,
      extra,
    )
  }

  // 2. Subpixel and alpha uncertainty: unknown, never fail.
  if (silhouettePixels < thresholds.subpixelSilhouetteMax) {
    return emit(
      'subpixel',
      'unknown',
      'unknown',
      'subpixel-uncertain',
      'visibility',
      'reviewer',
      `Target ${targetId} in ${frameId} has a ${silhouettePixels}-pixel silhouette (< ${thresholds.subpixelSilhouetteMax}); thin-light luminance is uncertain, never a fail.`,
      'sample a closer view or larger gate',
      thresholdRecord('subpixelSilhouetteMax', thresholds.subpixelSilhouetteMax, 'pixels', thresholds.source),
      false,
      extra,
    )
  }
  if (maskRow.approximate === true || alphaForegroundPixels > 0 || caveats.includes('alpha-approximated')) {
    return emit(
      'alpha-uncertain',
      'unknown',
      'unknown',
      'alpha-uncertain',
      'visibility',
      'reviewer',
      `Target ${targetId} in ${frameId} has alpha/transparent-foreground uncertainty (${alphaForegroundPixels} hidden pixels); no pass or fail claim.`,
      'check transparent sorting or mask certainty before judging exposure',
      null,
      false,
      extra,
    )
  }

  // 3. Occluded: positive silhouette, zero visible.
  if (visiblePixels === 0) {
    return emit(
      'occluded',
      'fail',
      'warn',
      'occluded-target',
      'visibility',
      'reviewer',
      `Target ${targetId} is occluded in ${frameId}: 0 visible of ${silhouettePixels} silhouette pixels (${digest}).`,
      'inspect_object for the occluder or reposition the camera',
      null,
      false,
      extra,
      silhouettePixels,
      'occluded-silhouette-pixels',
      0,
    )
  }

  // 4. Unknown background: never fail on separation.
  if (separation.status !== 'measured') {
    pushReason(acc.incompleteReasons, `separation-unmeasured:${frameId}:${targetId}`)
    return emit(
      'incomplete',
      'unknown',
      'unknown',
      'separation-unmeasured',
      'evidence',
      'reviewer',
      `Target ${targetId} in ${frameId} has ${separation.caveats.join(', ')}; local separation is unmeasured.`,
      'render against a known opaque background before judging separation',
      null,
      false,
      extra,
    )
  }

  // 5. Emissive/highlight clipping after presentation.
  if (highlightFraction !== null && highlightFraction >= thresholds.maxHighlightClipFraction) {
    return emit(
      'highlight-clipped',
      'fail',
      'fail',
      'emissive-highlight-clipping',
      'exposure',
      'surface',
      `Target ${targetId} in ${frameId} has ${round(highlightFraction)} of visible pixels at/above display highlight ${thresholds.highlightLuminance} (>= ${thresholds.maxHighlightClipFraction} limit).`,
      'reduce emissive/specular intensity or presentation exposure for this surface',
      thresholdRecord('highlightLuminance', thresholds.highlightLuminance, 'relative-luminance', thresholds.source),
      false,
      { ...extra, maxHighlightClipFraction: thresholds.maxHighlightClipFraction },
      highlightFraction,
      'highlightFraction',
      thresholds.maxHighlightClipFraction,
    )
  }

  // 6. Underexposed hero vs intentional darkness; empty black background is separate.
  if (
    shadowFraction !== null &&
    shadowFraction >= thresholds.maxShadowCrushFraction &&
    separation.value !== null &&
    separation.value < thresholds.minLocalSeparation
  ) {
    const darknessException = hasException(exceptions, 'intentional-darkness', context)
    if (darknessException) {
      noteException(acc, darknessException, [frameId], [targetId])
      return emit(
        'underexposed',
        'intentional',
        'info',
        'intentional-darkness',
        'exposure',
        'reviewer',
        `Dark hero ${targetId} in ${frameId} is declared intentional (${darknessException.reason}); shadow fraction ${round(shadowFraction)} and separation ${round(separation.value)} preserved.`,
        'confirm art direction at this pose',
        thresholdRecord('minLocalSeparation', thresholds.minLocalSeparation, 'relative-luminance', thresholds.source),
        true,
        { ...extra, exceptionReason: darknessException.reason },
        separation.value,
        'localSeparation',
        thresholds.minLocalSeparation,
        'intentional-darkness',
      )
    }
    return emit(
      'underexposed',
      'fail',
      'fail',
      'underexposed-hero',
      'exposure',
      'surface',
      `Hero ${targetId} in ${frameId} has ${round(shadowFraction)} shadow-crushed visible pixels and separation ${round(separation.value)} below ${thresholds.minLocalSeparation}; distinct from an empty black background.`,
      'raise scoped illumination/presentation floor or declare intentional darkness',
      thresholdRecord('minLocalSeparation', thresholds.minLocalSeparation, 'relative-luminance', thresholds.source),
      false,
      { ...extra, maxShadowCrushFraction: thresholds.maxShadowCrushFraction },
      shadowFraction,
      'shadowFraction',
      thresholds.maxShadowCrushFraction,
    )
  }

  // 7. Measured low separation (not crushed): reviewer art-direction decision.
  if (separation.value !== null && separation.value < thresholds.minLocalSeparation) {
    const darknessException = hasException(exceptions, 'intentional-darkness', context)
    if (darknessException) {
      noteException(acc, darknessException, [frameId], [targetId])
      return emit(
        'low-separation',
        'intentional',
        'info',
        'intentional-darkness',
        'separation',
        'reviewer',
        `Low separation ${round(separation.value)} for ${targetId} in ${frameId} is declared intentional (${darknessException.reason}).`,
        'confirm art direction at this pose',
        thresholdRecord('minLocalSeparation', thresholds.minLocalSeparation, 'relative-luminance', thresholds.source),
        true,
        extra,
        separation.value,
        'localSeparation',
        thresholds.minLocalSeparation,
        'intentional-darkness',
      )
    }
    return emit(
      'low-separation',
      'fail',
      'warn',
      'low-local-separation',
      'separation',
      'reviewer',
      `Target ${targetId} in ${frameId} has local separation ${round(separation.value)} below ${thresholds.minLocalSeparation}; art direction decides whether darkness is intentional.`,
      'review the sampled frame with the reviewer',
      thresholdRecord('minLocalSeparation', thresholds.minLocalSeparation, 'relative-luminance', thresholds.source),
      false,
      extra,
      separation.value,
      'localSeparation',
      thresholds.minLocalSeparation,
    )
  }

  return { ...stats, classification: 'visible', verdict: 'pass' }
}

function analyzePixelFrames(
  frames: readonly VisualReviewPixelFrame[],
  thresholds: VisualReviewThresholds,
  exceptions: readonly VisualReviewException[],
  defaultTile: number,
  acc: Accumulator,
): {
  readonly prepared: readonly PreparedFrame[]
  readonly measurements: readonly VisualReviewTargetMeasurement[]
} {
  const seen = new Set<string>()
  const prepared: PreparedFrame[] = []
  for (const frame of frames) {
    if (seen.has(frame.frameId)) fail('invalid-input', `Duplicate pixel frameId ${frame.frameId}.`)
    seen.add(frame.frameId)
    prepared.push(prepareFrame(frame, defaultTile))
  }
  const measurements: VisualReviewTargetMeasurement[] = []
  for (const item of prepared) {
    const targetIds = Object.keys(item.frame.targetMasks ?? {})
    if (
      targetIds.length === 0 &&
      item.backgroundStatus === 'known' &&
      item.totalSilhouettePixels === 0
    ) {
      // Empty black background: explicitly not an underexposed hero.
      const maxLuma = item.backgroundMaxLuma ?? 0
      if (maxLuma <= thresholds.backgroundBlackLuminance) {
        addFinding(
          acc,
          {
            code: 'empty-black-background',
            kind: 'exposure',
            severity: 'info',
            verdict: 'pass',
            targetIds: [],
            frameIds: [item.frame.frameId],
            worstFrameId: item.frame.frameId,
            view: item.frame.cameraId ? `camera:${item.frame.cameraId}` : item.frame.view ?? null,
            measurement: { backgroundMaxLuma: round(maxLuma), totalSilhouettePixels: 0 },
            threshold: thresholdRecord('backgroundBlackLuminance', thresholds.backgroundBlackLuminance, 'relative-luminance', thresholds.source),
            maskDigest: null,
            deliberateCrop: false,
            exceptionApplied: false,
            ownerSuggestion: 'reviewer',
            reason: `Frame ${item.frame.frameId} is an empty black background with zero silhouette pixels; not an underexposed hero.`,
            nextInspection: 'no exposure repair; confirm intended opening darkness with the reviewer',
          },
          undefined,
        )
      }
    }
    for (const targetId of targetIds) {
      const measurement = analyzePixelTarget(item, targetId, thresholds, exceptions, acc)
      measurements.push(measurement)
      const maskRow = item.frame.targetMasks?.[targetId]
      acc.maskRows.push({
        frameId: item.frame.frameId,
        view: item.frame.cameraId ? `camera:${item.frame.cameraId}` : item.frame.view ?? null,
        targetId,
        status: measurement.maskDigest !== null ? 'present' : 'missing',
        silhouetteDigest: maskRow?.silhouette ? visualReviewMaskDigest(maskRow.silhouette) : null,
        visibleDigest: maskRow?.visible ? visualReviewMaskDigest(maskRow.visible) : null,
        silhouettePixels:
          measurement.occupancy === null
            ? 0
            : Math.round(measurement.occupancy * item.width * item.height),
        visiblePixels:
          measurement.visibleFraction === null || measurement.occupancy === null
            ? 0
            : Math.round(measurement.visibleFraction * measurement.occupancy * item.width * item.height),
        occupancy: measurement.occupancy,
        visibleFraction: measurement.visibleFraction,
        localSeparation: measurement.localSeparation,
        caveats: measurement.caveats,
      })
    }
    if (targetIds.length === 0 && item.backgroundStatus === 'known') {
      const maxLuma = item.backgroundMaxLuma ?? 0
      if (maxLuma > thresholds.backgroundBlackLuminance) {
        // RGBA with a known non-black background but no target masks cannot
        // prove target occupancy or exposure; mirror the visibility lane's
        // `maskEvidence: 'missing'` incomplete rule.
        const frameId = item.frame.frameId
        const view = item.frame.cameraId ? `camera:${item.frame.cameraId}` : item.frame.view ?? null
        addFinding(
          acc,
          {
            code: 'incomplete-mask-evidence',
            kind: 'evidence',
            severity: 'unknown',
            verdict: 'incomplete',
            targetIds: [],
            frameIds: [frameId],
            worstFrameId: frameId,
            view,
            measurement: { backgroundMaxLuma: round(maxLuma), targetMaskCount: 0 },
            threshold: null,
            maskDigest: null,
            deliberateCrop: false,
            exceptionApplied: false,
            ownerSuggestion: 'reviewer',
            reason: `Frame ${frameId} has RGBA pixels with a known non-black background (max display luminance ${round(maxLuma)}) but no targetMasks; occupancy and exposure are incomplete.`,
            nextInspection: 'supply explicit target silhouette/visible masks or review_model visibilityChecks',
          },
          undefined,
        )
        acc.maskRows.push({
          frameId,
          view,
          targetId: '*',
          status: 'missing',
          silhouetteDigest: null,
          visibleDigest: null,
          silhouettePixels: null,
          visiblePixels: null,
          occupancy: null,
          visibleFraction: null,
          localSeparation: null,
          caveats: ['missing-masks'],
        })
      }
    }
    if (item.backgroundStatus === 'unknown') {
      pushReason(acc.incompleteReasons, `unknown-background:${item.frame.frameId}`)
    }
  }
  return { prepared, measurements }
}

// ---------------------------------------------------------------------------
// Temporal continuity: ordered fog, seeks, holds, motion-compensated patches
// ---------------------------------------------------------------------------

interface ContinuityPairInput {
  readonly id: string
  readonly kind: VisualReviewContinuityMeasurement['kind']
  readonly from: PreparedFrame
  readonly to: PreparedFrame
  readonly dx: number
  readonly dy: number
  readonly region?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly targets?: readonly string[]
  readonly tolerance: number
  readonly rawTolerance: number
  readonly view: string | null
}

function stableExcluded(
  frame: PreparedFrame,
  index: number,
  exceptions: readonly VisualReviewException[],
): { newlyVisible: boolean; intendedFlash: boolean; alphaUnknown: boolean } {
  const intentionallyVisible =
    hasException(exceptions, 'newly-visible', {
      frameId: frame.frame.frameId,
      frameNumber: frame.frame.frame,
      clipId: frame.frame.clipId,
      targetIds: [],
    }) !== null
  return {
    newlyVisible: intentionallyVisible || (frame.frame.newlyVisibleMask ? maskAt(frame.frame.newlyVisibleMask, index) === 1 : false),
    intendedFlash: frame.frame.intendedFlashMask ? maskAt(frame.frame.intendedFlashMask, index) === 1 : false,
    alphaUnknown: frame.frame.knownBackground === false || frame.alphaKnown[index] === 0,
  }
}

function measureContinuityPair(
  input: ContinuityPairInput,
  thresholds: VisualReviewThresholds,
  exceptions: readonly VisualReviewException[],
  acc: Accumulator,
): VisualReviewContinuityMeasurement {
  const { from, to, dx, dy } = input
  const region = input.region ?? {
    x: 0,
    y: 0,
    width: Math.min(from.width, to.width - dx),
    height: Math.min(from.height, to.height - dy),
  }
  if (
    !Number.isSafeInteger(region.x) ||
    !Number.isSafeInteger(region.y) ||
    !Number.isSafeInteger(region.width) ||
    !Number.isSafeInteger(region.height) ||
    region.x < 0 ||
    region.y < 0 ||
    region.width <= 0 ||
    region.height <= 0 ||
    region.x + region.width > from.width ||
    region.y + region.height > from.height ||
    region.x + dx < 0 ||
    region.y + dy < 0 ||
    region.x + dx + region.width > to.width ||
    region.y + dy + region.height > to.height
  ) {
    fail(
      'invalid-input',
      `Continuity pair ${input.id} region/translation is out of bounds or non-integer.`,
    )
  }

  const tile = from.tile
  const tileSumsA = new Map<string, { sum: number; count: number }>()
  const tileSumsB = new Map<string, { sum: number; count: number }>()
  let stablePixels = 0
  let rawSum = 0
  let excludedNewlyVisible = 0
  let excludedFlash = 0
  let excludedUnstable = 0
  const targetIds = input.targets ?? []

  for (let y = region.y; y < region.y + region.height; y += 1) {
    for (let x = region.x; x < region.x + region.width; x += 1) {
      const ia = y * from.width + x
      const ib = (y + dy) * to.width + (x + dx)
      const ea = stableExcluded(from, ia, exceptions)
      const eb = stableExcluded(to, ib, exceptions)
      if (ea.newlyVisible || eb.newlyVisible) {
        excludedNewlyVisible += 1
        continue
      }
      if (ea.intendedFlash || eb.intendedFlash) {
        excludedFlash += 1
        continue
      }
      if (ea.alphaUnknown || eb.alphaUnknown) {
        excludedUnstable += 1
        continue
      }
      if (targetIds.length > 0) {
        const inA = targetIds.some((id) => {
          const mask = from.frame.targetMasks?.[id]
          return mask?.visible ? maskAt(mask.visible, ia) === 1 : false
        })
        const inB = targetIds.some((id) => {
          const mask = to.frame.targetMasks?.[id]
          return mask?.visible ? maskAt(mask.visible, ib) === 1 : false
        })
        if (!inA || !inB) {
          excludedUnstable += 1
          continue
        }
      }
      stablePixels += 1
      rawSum += Math.abs(from.luma[ia] - to.luma[ib])
      const keyA = `${Math.floor(x / tile)}:${Math.floor(y / tile)}`
      // Key `to` tiles by the `from` coordinate: (x+dx,y+dy) is the
      // motion-compensated match of (x,y), so both sums belong to one patch tile.
      const keyB = keyA
      const cellA = tileSumsA.get(keyA) ?? { sum: 0, count: 0 }
      cellA.sum += from.luma[ia]
      cellA.count += 1
      tileSumsA.set(keyA, cellA)
      const cellB = tileSumsB.get(keyB) ?? { sum: 0, count: 0 }
      cellB.sum += to.luma[ib]
      cellB.count += 1
      tileSumsB.set(keyB, cellB)
    }
  }

  const meanRawDelta = stablePixels > 0 ? rawSum / stablePixels : null
  let tileSum = 0
  let tileCount = 0
  let maxTileDelta = 0
  // Only full ordered-dither tiles are averaged (half-filled edge tiles excluded).
  for (const [key, cellA] of tileSumsA) {
    const cellB = tileSumsB.get(key)
    if (!cellB) continue
    if (cellA.count !== tile * tile || cellB.count !== tile * tile) continue
    const delta = Math.abs(cellA.sum / cellA.count - cellB.sum / cellB.count)
    tileSum += delta
    tileCount += 1
    maxTileDelta = Math.max(maxTileDelta, delta)
  }
  const meanTileDelta = tileCount > 0 ? tileSum / tileCount : null
  const firstVisible = from.frame.targetMasks
    ? Object.values(from.frame.targetMasks).find((masks) => masks.visible !== undefined)?.visible
    : undefined
  const digest = firstVisible ? visualReviewMaskDigest(firstVisible) : null
  const base: Omit<VisualReviewContinuityMeasurement, 'verdict' | 'reason'> = {
    id: input.id,
    kind: input.kind,
    frameIds: [from.frame.frameId, to.frame.frameId],
    view: input.view,
    stablePixels,
    meanRawDelta: meanRawDelta === null ? null : round(meanRawDelta),
    meanTileDelta: meanTileDelta === null ? null : round(meanTileDelta),
    maxTileDelta: tileCount > 0 ? round(maxTileDelta) : null,
    tolerance: input.tolerance,
    rawTolerance: input.rawTolerance,
    excludedPixels: {
      newlyVisible: excludedNewlyVisible,
      intendedFlash: excludedFlash,
      unstable: excludedUnstable,
    },
    maskDigest: digest,
  }

  const finish = (
    verdict: VisualReviewContinuityMeasurement['verdict'],
    reason: string,
  ): VisualReviewContinuityMeasurement => {
    if (verdict === 'incomplete') pushReason(acc.incompleteReasons, reason)
    return { ...base, verdict, reason }
  }

  if (stablePixels < thresholds.minStablePatchPixels || meanTileDelta === null) {
    return finish(
      'incomplete',
      `Continuity pair ${input.id} has only ${stablePixels} stable pixels and ${tileCount} full dither tiles; evidence incomplete.`,
    )
  }
  const maxTileTolerance = input.tolerance * VISUAL_REVIEW_MAX_TILE_GUARD_FACTOR
  if (meanTileDelta > input.tolerance || maxTileDelta > maxTileTolerance) {
    const reason = `Full ${tile}×${tile} dither-tile luminance moved ${round(meanTileDelta)} (max ${round(maxTileDelta)}, tile guard ${round(maxTileTolerance)} = ${VISUAL_REVIEW_MAX_TILE_GUARD_FACTOR}× ${input.tolerance}) above tolerance ${input.tolerance} between ${from.frame.frameId} and ${to.frame.frameId}; exposure pumping, not a stable ordered pattern.`
    addFinding(
      acc,
      {
        code: 'exposure-pumping',
        kind: 'continuity',
        severity: 'fail',
        verdict: 'fail',
        targetIds,
        frameIds: [from.frame.frameId, to.frame.frameId],
        worstFrameId: to.frame.frameId,
        view: input.view,
        measurement: {
          meanRawDelta: round(meanRawDelta ?? 0),
          meanTileDelta: round(meanTileDelta),
          maxTileDelta: round(maxTileDelta),
          maxTileTolerance: round(maxTileTolerance),
          tileGuardFactor: VISUAL_REVIEW_MAX_TILE_GUARD_FACTOR,
          stablePixels,
          excludedNewlyVisible,
          excludedFlash,
          ditherTile: tile,
        },
        threshold: thresholdRecord('maxPerCellLuminanceDelta', input.tolerance, 'relative-luminance', thresholds.source),
        maskDigest: digest,
        deliberateCrop: false,
        exceptionApplied: false,
        ownerSuggestion: 'surface',
        reason,
        nextInspection: 'check scoped fog/camera exposure cues at the worst frame',
      },
      {
        frameId: to.frame.frameId,
        code: 'exposure-pumping',
        metric: 'meanTileDelta',
        value: meanTileDelta,
        tolerance: input.tolerance,
        maskDigest: digest,
        targetIds,
        view: input.view,
        ownerSuggestion: 'surface',
        reason,
      },
    )
    return finish('exposure-pumping', reason)
  }
  if (meanRawDelta !== null && meanRawDelta > input.rawTolerance) {
    const reason = `Raw pixels shifted ${round(meanRawDelta)} (> ${input.rawTolerance}) while full ${tile}×${tile} dither-tile means stayed within ${input.tolerance} (${round(meanTileDelta)}); ordered texture pattern, not exposure pumping.`
    addFinding(
      acc,
      {
        code: 'stable-dither-pattern',
        kind: 'dither',
        severity: 'info',
        verdict: 'pass',
        targetIds,
        frameIds: [from.frame.frameId, to.frame.frameId],
        worstFrameId: to.frame.frameId,
        view: input.view,
        measurement: {
          meanRawDelta: round(meanRawDelta),
          meanTileDelta: round(meanTileDelta),
          maxTileDelta: round(maxTileDelta),
          stablePixels,
          ditherTile: tile,
        },
        threshold: thresholdRecord('maxRawPixelDelta', input.rawTolerance, 'relative-luminance', thresholds.source),
        maskDigest: digest,
        deliberateCrop: false,
        exceptionApplied: false,
        ownerSuggestion: 'reviewer',
        reason,
        nextInspection: 'no exposure repair; reviewer may confirm ordered-pattern aesthetics',
      },
      undefined,
    )
    return finish('stable-pattern', reason)
  }
  return finish(
    'pass',
    `Stable luminance between ${from.frame.frameId} and ${to.frame.frameId}: tile mean ${round(meanTileDelta)} <= ${input.tolerance}, raw ${round(meanRawDelta ?? 0)} <= ${input.rawTolerance}.`,
  )
}

function analyzeContinuity(
  prepared: readonly PreparedFrame[],
  request: VisualReviewEvidenceRequest,
  thresholds: VisualReviewThresholds,
  exceptions: readonly VisualReviewException[],
  acc: Accumulator,
): readonly VisualReviewContinuityMeasurement[] {
  const byId = new Map(prepared.map((item) => [item.frame.frameId, item]))
  const results: VisualReviewContinuityMeasurement[] = []
  const poseGroups: readonly VisualReviewPoseGroup[] =
    request.poseGroups ??
    (() => {
      const groups = new Map<string, PreparedFrame[]>()
      for (const item of prepared) {
        if (!item.frame.poseKey) continue
        const list = groups.get(item.frame.poseKey) ?? []
        list.push(item)
        groups.set(item.frame.poseKey, list)
      }
      return [...groups.entries()]
        .filter(([, items]) => items.length > 1)
        .map(([poseKey, items]) => ({
          poseKey,
          frameIds: items.map((item) => item.frame.frameId),
          kind: items.some((item) => item.frame.acquisition === 'seek')
            ? ('seek-repeat' as const)
            : ('stationary-hold' as const),
        }))
    })()

  for (const group of poseGroups) {
    const items = group.frameIds.map((id) => byId.get(id))
    if (items.some((item) => !item)) {
      pushReason(acc.incompleteReasons, `unknown-pose-group-frame:${group.poseKey}`)
      continue
    }
    const frames = items as PreparedFrame[]
    if (frames.some((item) => item.frame.poseKey && item.frame.poseKey !== group.poseKey)) {
      pushReason(acc.incompleteReasons, `pose-mismatch:${group.poseKey}`)
      continue
    }
    const kind = group.kind === 'seek-repeat' || frames.some((item) => item.frame.acquisition === 'seek')
      ? 'seek-parity'
      : 'stationary-hold'
    const view = frames[0].frame.cameraId
      ? `camera:${frames[0].frame.cameraId}`
      : frames[0].frame.view ?? null
    for (let i = 1; i < frames.length; i += 1) {
      results.push(
        measureContinuityPair(
          {
            id: `${group.poseKey}|${frames[i - 1].frame.frameId}->${frames[i].frame.frameId}`,
            kind,
            from: frames[i - 1],
            to: frames[i],
            dx: 0,
            dy: 0,
            tolerance: thresholds.maxPerCellLuminanceDelta,
            rawTolerance: thresholds.maxRawPixelDelta,
            targets: group.targetIds,
            view,
          },
          thresholds,
          exceptions,
          acc,
        ),
      )
    }
  }

  for (const [index, patch] of (request.motionPatches ?? []).entries()) {
    const from = byId.get(patch.fromFrameId)
    const to = byId.get(patch.toFrameId)
    if (!from || !to) {
      pushReason(acc.incompleteReasons, `unknown-motion-patch-frame:${patch.fromFrameId}->${patch.toFrameId}`)
      continue
    }
    if (!Number.isSafeInteger(patch.dx) || !Number.isSafeInteger(patch.dy)) {
      fail('invalid-input', `motionPatches[${index}] dx/dy must be integers.`)
    }
    results.push(
      measureContinuityPair(
        {
          id: `patch:${patch.fromFrameId}->${patch.toFrameId}:${patch.dx},${patch.dy}`,
          kind: 'motion-compensated-patch',
          from,
          to,
          dx: patch.dx,
          dy: patch.dy,
          region: patch.region,
          targets: patch.targetIds,
          tolerance: patch.luminanceTolerance ?? thresholds.maxPerCellLuminanceDelta,
          rawTolerance: thresholds.maxRawPixelDelta,
          view: from.frame.cameraId ? `camera:${from.frame.cameraId}` : from.frame.view ?? null,
        },
        thresholds,
        exceptions,
        acc,
      ),
    )
  }

  // One-frame flash detection on ordered frames (adjacent baseline agreement).
  const ordered = [...prepared].sort((left, right) => {
    const df = left.frame.frame ?? 0
    const rf = right.frame.frame ?? 0
    return df !== rf ? df - rf : left.frame.frameId.localeCompare(right.frame.frameId)
  })
  for (let i = 1; i < ordered.length - 1; i += 1) {
    const prev = ordered[i - 1]
    const curr = ordered[i]
    const next = ordered[i + 1]
    const meanFrameLuma = (item: PreparedFrame): number | null => {
      let sum = 0
      let count = 0
      const pixels = item.width * item.height
      for (let p = 0; p < pixels; p += 1) {
        const excluded = stableExcluded(item, p, exceptions)
        // Declared flash pixels are still measured here so the flash is recorded,
        // while continuity pair comparisons exclude them below.
        if (excluded.newlyVisible || excluded.alphaUnknown) continue
        sum += item.luma[p]
        count += 1
      }
      return count > 0 ? sum / count : null
    }
    const lPrev = meanFrameLuma(prev)
    const lCurr = meanFrameLuma(curr)
    const lNext = meanFrameLuma(next)
    if (lPrev === null || lCurr === null || lNext === null) continue
    const neighbourDelta = Math.abs(lPrev - lNext)
    if (neighbourDelta > thresholds.maxPerCellLuminanceDelta) continue
    const baseline = (lPrev + lNext) / 2
    const jump = Math.abs(lCurr - baseline)
    if (jump < thresholds.flashLuminanceJump) continue
    const context: ExceptionContext = {
      frameId: curr.frame.frameId,
      frameNumber: curr.frame.frame,
      clipId: curr.frame.clipId,
      targetIds: Object.keys(curr.frame.targetMasks ?? {}),
    }
    const intended = hasException(exceptions, 'intended-flash', context)
    const code = intended ? 'intended-flash' : 'one-frame-flash'
    const reason = intended
      ? `Single-frame luminance jump ${round(jump)} at ${curr.frame.frameId} is declared an intended flash (${intended.reason}); excluded from continuity comparisons.`
      : `Single-frame luminance jump ${round(jump)} at ${curr.frame.frameId} above ${thresholds.flashLuminanceJump} with agreeing neighbours (${round(neighbourDelta)}); undeclared one-frame flash.`
    if (intended) noteException(acc, intended, [curr.frame.frameId], context.targetIds)
    addFinding(
      acc,
      {
        code,
        kind: 'flash',
        severity: intended ? 'info' : 'fail',
        verdict: intended ? 'intentional' : 'fail',
        targetIds: context.targetIds,
        frameIds: [curr.frame.frameId],
        worstFrameId: curr.frame.frameId,
        view: curr.frame.cameraId ? `camera:${curr.frame.cameraId}` : curr.frame.view ?? null,
        measurement: {
          jump: round(jump),
          baseline: round(baseline),
          neighbourDelta: round(neighbourDelta),
          frameMeanLuma: round(lCurr),
        },
        threshold: thresholdRecord('flashLuminanceJump', thresholds.flashLuminanceJump, 'relative-luminance', thresholds.source),
        maskDigest: null,
        deliberateCrop: false,
        exceptionApplied: intended !== null,
        ownerSuggestion: 'reviewer',
        reason,
        nextInspection: intended
          ? 'confirm intended flash timing with the reviewer'
          : 'art direction decides whether the one-frame flash is intended',
      },
      intended
        ? undefined
        : {
            frameId: curr.frame.frameId,
            code,
            metric: 'flashLuminanceJump',
            value: jump,
            tolerance: thresholds.flashLuminanceJump,
            maskDigest: null,
            targetIds: context.targetIds,
            view: curr.frame.cameraId ? `camera:${curr.frame.cameraId}` : curr.frame.view ?? null,
            ownerSuggestion: 'reviewer',
            reason,
          },
      intended ? 'intended-flash' : undefined,
    )
  }
  return results
}

// ---------------------------------------------------------------------------
// Freshness assertion and main entry point
// ---------------------------------------------------------------------------

/** Fail-closed companion for callers that prefer thrown stale/cancel errors. */
export function assertVisualReviewEvidenceFresh(report: VisualReviewEvidenceReport): void {
  if (report.cancelled) fail('cancelled', 'Visual review evidence was cancelled; no measurements are valid.')
  if (report.staleRevision) {
    fail('stale-revision', `Visual review evidence pinned ${report.baseRevision} is stale; reinspect and retry.`)
  }
}

function resolveCapabilities(
  request: VisualReviewEvidenceRequest,
  hasVisibility: boolean,
  hasFrames: boolean,
  nativeMasksPresent: boolean,
  compositionEvidencePresent: boolean,
): VisualReviewCapabilities {
  const partial = request.capabilities ?? {}
  return {
    reviewModelVisibilityChecks: partial.reviewModelVisibilityChecks ?? hasVisibility,
    nativeMasksPresent: partial.nativeMasksPresent ?? nativeMasksPresent,
    compositionEvidencePresent: partial.compositionEvidencePresent ?? compositionEvidencePresent,
    rendererAvailable: partial.rendererAvailable ?? request.rendererAvailable ?? (hasVisibility || hasFrames),
    syntheticPixelArraysAvailable: partial.syntheticPixelArraysAvailable ?? hasFrames,
    gpuPixelParity: 'UNAVAILABLE',
  }
}

function emptyReport(
  request: VisualReviewEvidenceRequest,
  thresholds: VisualReviewThresholds,
  capabilities: VisualReviewCapabilities,
  status: VisualReviewStatus,
  acc: Accumulator,
  scheduledChecks: number,
  inspectedChecks: number,
  unavailableChecks: number,
  targetsRequested: number,
  defaultTile: number,
): VisualReviewEvidenceReport {
  return {
    kind: 'visual-review-evidence',
    baseRevision: request.baseRevision,
    status,
    cancelled: status === 'cancelled',
    staleRevision: status === 'stale-revision',
    thresholds,
    capabilities,
    capabilityMatrix: capabilityMatrix(capabilities, {
      hasVisibility: request.visibility !== undefined,
      hasFrames: (request.frames?.length ?? 0) > 0,
      interruptedBatches: request.interruptedBatches?.length ?? 0,
    }),
    coverage: {
      scheduledChecks,
      inspectedChecks,
      omittedChecks: Math.max(0, scheduledChecks - inspectedChecks - unavailableChecks),
      unavailableChecks,
      interruptedBatches: request.interruptedBatches?.length ?? 0,
      targetsRequested,
      targetsMeasured: 0,
      targetsUnknown: targetsRequested,
      pixelFrames: request.frames?.length ?? 0,
      poseGroups: request.poseGroups?.length ?? 0,
      motionPatches: request.motionPatches?.length ?? 0,
      ditherTile: defaultTile,
      incompleteReasons: [...acc.incompleteReasons],
      omittedIncompleteReasons: 0,
    },
    masks: { evidence: 'unavailable', rows: [], omittedRows: 0 },
    targetMeasurements: [],
    continuity: [],
    findings: [],
    omittedFindings: 0,
    worstFrames: [],
    omittedWorstFrames: 0,
    deliberateCrops: [],
    exceptionsApplied: [],
    labels: { ...(request.labels ?? {}) },
    renderCalls: 0,
    filesCreated: 0,
    claimedAdvertisedQuery: null,
    paging: 'Samples only the supplied checks and frames at the pinned revision; unsampled frames and views are never inferred.',
    flagsNote: 'Occlusion, offscreen, subpixel, alpha, unknown background, missing masks, deliberate crops and intentional darkness are reported separately; no combined artistic score.',
  }
}

/**
 * Pure revision-pinned A8 analyzer over review_model mask/contrast evidence and
 * optional synthetic RGBA fixtures. Cancellation, stale pins, unavailable
 * renderer support and interrupted batches always produce bounded incomplete
 * reports with no pass claim.
 */
export function analyzeVisualReviewEvidence(
  request: VisualReviewEvidenceRequest,
  options: VisualReviewEvidenceOptions = {},
): VisualReviewEvidenceReport {
  if (!Number.isSafeInteger(request.baseRevision) || request.baseRevision < 0) {
    fail('invalid-input', 'baseRevision must be a non-negative safe integer.')
  }
  const thresholds = resolveThresholds(request.thresholds)
  const defaultTile = DEFAULT_VISUAL_REVIEW_DITHER_TILE
  const acc = createAccumulator()
  const checks = request.visibility?.checks ?? []
  const scheduledChecks = checks.reduce((sum, check) => sum + check.targets.length, 0)
  const capabilities = resolveCapabilities(
    request,
    request.visibility !== undefined,
    (request.frames?.length ?? 0) > 0,
    false,
    false,
  )

  const resolvedCurrent =
    typeof options.currentRevision === 'function'
      ? options.currentRevision()
      : options.currentRevision
  if (resolvedCurrent !== undefined && resolvedCurrent !== request.baseRevision) {
    pushReason(acc.incompleteReasons, `stale-revision:pinned:${request.baseRevision}:current:${resolvedCurrent}`)
    return emptyReport(
      request,
      thresholds,
      capabilities,
      'stale-revision',
      acc,
      scheduledChecks,
      0,
      scheduledChecks,
      scheduledChecks,
      defaultTile,
    )
  }
  if (options.signal?.aborted || options.isCurrent?.() === false) {
    pushReason(
      acc.incompleteReasons,
      options.signal?.aborted ? 'cancelled:abort-signal' : 'cancelled:liveness-check-failed',
    )
    return emptyReport(
      request,
      thresholds,
      capabilities,
      'cancelled',
      acc,
      scheduledChecks,
      0,
      scheduledChecks,
      scheduledChecks,
      defaultTile,
    )
  }

  const interrupted = request.interruptedBatches ?? []
  const exceptions = request.exceptions ?? []
  const measurements: VisualReviewTargetMeasurement[] = []
  const continuity: VisualReviewContinuityMeasurement[] = []
  let inspectedChecks = 0
  let unavailableChecks = 0
  let nativeMasksPresent = false
  let compositionEvidencePresent = false
  const frames = request.frames ?? []

  if (request.visibility) {
    const visibility = analyzeVisibility(request.visibility, thresholds, exceptions, acc)
    inspectedChecks = visibility.inspected
    unavailableChecks = visibility.unavailable
    nativeMasksPresent = visibility.renderSupportPresent && request.visibility.checks.some((check) => check.maskEvidence === 'present')
    compositionEvidencePresent = request.visibility.checks.some((check) =>
      check.targets.some((target) => target.composition?.silhouetteMaskDigest != null || target.composition?.visibleMaskDigest != null),
    )
    measurements.push(...visibility.measurements)
    checks.forEach((check, index) => {
      options.onCheckMeasured?.({
        checkId: checkFrameId(check, index),
        targetIds: check.targets.map((target) => target.id),
      })
    })
  }

  if (options.signal?.aborted || options.isCurrent?.() === false) {
    pushReason(acc.incompleteReasons, 'cancelled:interrupted-during-analysis')
    return emptyReport(
      request,
      thresholds,
      capabilities,
      'cancelled',
      acc,
      scheduledChecks,
      inspectedChecks,
      unavailableChecks + (scheduledChecks - inspectedChecks - unavailableChecks),
      scheduledChecks,
      defaultTile,
    )
  }

  if (frames.length > 0) {
    const pixel = analyzePixelFrames(frames, thresholds, exceptions, defaultTile, acc)
    measurements.push(...pixel.measurements)
    continuity.push(...analyzeContinuity(pixel.prepared, request, thresholds, exceptions, acc))
  }

  // Renderer unavailable or upstream interrupted batches: incomplete, never a pass.
  const finalCapabilities = resolveCapabilities(
    request,
    request.visibility !== undefined,
    frames.length > 0,
    nativeMasksPresent,
    compositionEvidencePresent,
  )
  if (!finalCapabilities.rendererAvailable) {
    pushReason(acc.incompleteReasons, 'renderer-unavailable')
    addFinding(
      acc,
      {
        code: 'renderer-unavailable',
        kind: 'evidence',
        severity: 'unknown',
        verdict: 'incomplete',
        targetIds: [],
        frameIds: [],
        worstFrameId: null,
        view: null,
        measurement: { rendererAvailable: false },
        threshold: null,
        maskDigest: null,
        deliberateCrop: false,
        exceptionApplied: false,
        ownerSuggestion: 'reviewer',
        reason: 'Renderer support is unavailable; exposure, continuity and dither verdicts are incomplete.',
        nextInspection: 'repeat on a host with render_scene visiblePixelMasks support',
      },
      undefined,
    )
  }
  for (const batch of interrupted) {
    pushReason(acc.incompleteReasons, `interrupted-batch:${batch}`)
    addFinding(
      acc,
      {
        code: 'interrupted-batch',
        kind: 'evidence',
        severity: 'unknown',
        verdict: 'incomplete',
        targetIds: [],
        frameIds: [batch],
        worstFrameId: null,
        view: null,
        measurement: { batch },
        threshold: null,
        maskDigest: null,
        deliberateCrop: false,
        exceptionApplied: false,
        ownerSuggestion: 'reviewer',
        reason: `Visibility batch ${batch} was interrupted; sampled rows remain data, but no complete pass claim is made.`,
        nextInspection: 're-run the interrupted batch at a fresh revision pin',
      },
      undefined,
    )
  }
  if (!finalCapabilities.rendererAvailable || interrupted.length > 0) {
    // Downgrade any pass verdicts to incomplete so no combined pass can be claimed.
    for (let i = 0; i < acc.findings.length; i += 1) {
      const finding = acc.findings[i]
      if (finding.verdict === 'pass') {
        acc.findings[i] = {
          ...finding,
          verdict: 'incomplete',
          severity: 'unknown',
          reason: `${finding.reason} Renderer unavailable or interrupted batch: incomplete evidence.`,
        }
      }
    }
  }

  const maskRows = acc.maskRows.slice(0, MAX_VISUAL_REVIEW_MASK_ROWS)
  const maskEvidence: VisualReviewEvidenceReport['masks']['evidence'] =
    !finalCapabilities.rendererAvailable || interrupted.length > 0
      ? 'unavailable'
      : acc.maskRows.length === 0
        ? 'unavailable'
        : acc.maskRows.every((row) => row.status === 'present')
          ? 'present'
          : acc.maskRows.some((row) => row.status === 'present')
            ? 'partial'
            : 'missing'
  const findings = acc.findings.slice(0, MAX_VISUAL_REVIEW_FINDINGS)
  const worst = sortedWorstFrames(acc)
  const incompleteReasons = [...acc.incompleteReasons]
  const status: VisualReviewStatus =
    !finalCapabilities.rendererAvailable || interrupted.length > 0 || incompleteReasons.length > 0
      ? 'incomplete'
      : 'measured'

  return {
    kind: 'visual-review-evidence',
    baseRevision: request.baseRevision,
    status,
    cancelled: false,
    staleRevision: false,
    thresholds,
    capabilities: finalCapabilities,
    capabilityMatrix: capabilityMatrix(finalCapabilities, {
      hasVisibility: request.visibility !== undefined,
      hasFrames: frames.length > 0,
      interruptedBatches: interrupted.length,
    }),
    coverage: {
      scheduledChecks,
      inspectedChecks,
      omittedChecks: Math.max(0, scheduledChecks - inspectedChecks - unavailableChecks),
      unavailableChecks,
      interruptedBatches: interrupted.length,
      targetsRequested:
        scheduledChecks +
        frames.reduce((sum, frame) => sum + Object.keys(frame.targetMasks ?? {}).length, 0),
      targetsMeasured: measurements.filter(
        (row) => row.verdict === 'pass' || row.verdict === 'fail' || row.verdict === 'intentional',
      ).length,
      targetsUnknown: measurements.filter(
        (row) => row.verdict === 'unknown' || row.verdict === 'incomplete',
      ).length,
      pixelFrames: frames.length,
      poseGroups: request.poseGroups?.length ?? 0,
      motionPatches: request.motionPatches?.length ?? 0,
      ditherTile: defaultTile,
      incompleteReasons: incompleteReasons.slice(0, MAX_VISUAL_REVIEW_LISTED_REASONS),
      omittedIncompleteReasons: Math.max(0, incompleteReasons.length - MAX_VISUAL_REVIEW_LISTED_REASONS),
    },
    masks: {
      evidence: maskEvidence,
      rows: maskRows,
      omittedRows: Math.max(0, acc.maskRows.length - maskRows.length),
    },
    targetMeasurements: measurements,
    continuity,
    findings,
    omittedFindings: Math.max(0, acc.findings.length - findings.length),
    worstFrames: worst.rows,
    omittedWorstFrames: worst.omitted,
    deliberateCrops: acc.deliberateCrops,
    exceptionsApplied: [...acc.exceptionReceipts.values()],
    labels: { ...(request.labels ?? {}) },
    renderCalls: 0,
    filesCreated: 0,
    claimedAdvertisedQuery: null,
    paging: 'Samples only the supplied visibility checks and frames at the pinned revision; repeat with the next bounded batch to cover more views or poses. Unsampled frames are never inferred.',
    flagsNote: 'Offscreen, occluded, subpixel, alpha, unknown-background, missing-mask, deliberate-crop and intentional-darkness evidence are reported separately; no universal artistic score.',
  }
}
