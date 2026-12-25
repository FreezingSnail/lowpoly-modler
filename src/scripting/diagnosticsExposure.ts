/**
 * G3 (lowpoly-modler-5pss.5.3): expose scoped diagnostics in the viewport
 * and in paged inspection.
 *
 * Consumes the landed G1/G2 kernels read-only
 * (`measurePosedSurfaceEvidence`, `measureFragileSurfaceDiagnostics`) and
 * adds only the exposure layer geometry.md Evidence #4–#5 asks for:
 *
 * - **One bounded event row per stable finding.** Fragile-surface issues
 *   (class|parts|faces|shot) and posed-surface findings (per-sample keys)
 *   collapse into `DiagnosticEventRow`s carrying first/worst/last frames,
 *   the worst sample, min/max/at-worst measurements, a witness point and
 *   the source `detail`. Rows are plain serializable data — ids, bounded
 *   frame lists and bounded detail text — publishable verbatim to the
 *   existing review tools (see `toDiagnosticsInspectionPage` and the
 *   wiring note in the evidence file). No row carries geometry, pixels
 *   or a scene reference.
 * - **Filterable event list.** Pure filter/sort/paginate helpers with a
 *   deterministic order (severity rank, defect claim, key). Paging mirrors
 *   the inspection contract: a `{revision, offset}` cursor pinned to the
 *   revision that produced the rows; a cursor from another revision is a
 *   stale-revision error, never a silent re-page.
 * - **Jump / isolate / rerun.** `jumpToWorstSample` / `jumpToFirstSample`
 *   resolve to an explicit `{clipId, frame, partIds, faceIds, cameraId}`
 *   target; `isolateForEvent` resolves to the render-isolate shape
 *   (`isolateNodeIds` — the existing `render_scene`/`render_preview`
 *   isolation parameter); `buildRerunRequest` narrows the original run
 *   request to the event's parts at its worst frame so "recheck after
 *   repair" is one call with a bumped revision.
 * - **Scoped intent annotations.** An annotation names a scope (issue key,
 *   or parts + optional faces/classes) and a non-empty reason. It is
 *   stamped with a topology fingerprint of its scope — face ids and their
 *   vertex loops for the scoped parts, *not* transforms — and expires the
 *   moment that topology changes (a face added/removed/rewired, a scoped
 *   part deleted). An active annotation only marks matching rows
 *   `intentional` (severity/defect evidence is preserved); expiry is
 *   reported, never silent. Expired annotations are not applied.
 * - **Revision + camera + geometry pinned cache.** `runDiagnosticsExposure`
 *   caches pre-annotation base events under a key containing revision,
 *   document id, a posed-geometry content digest, samples, output size, scope,
 *   thresholds/tolerances, budgets and a fingerprint of the camera inputs.
 *   A revision bump, any camera change (position, shot id, matrices) or a
 *   geometry change (e.g. a repaired clone reusing the suspect id/revision)
 *   is therefore a different key — invalidation is by construction, and
 *   entries also carry their revision/cameraKey for an explicit currency
 *   check. The shared G1 posed cache is guarded by the same digest.
 *   Annotations are applied after the cache lookup (they never change
 *   measurements).
 * - **Cancel + budget.** The run checks the caller's abort signal /
 *   `isCurrent` / expected revision before the first kernel, between the
 *   fragile and posed stages, and between posed frames, and passes them
 *   through to both kernels. `maxEvents` bounds listed rows; excess is
 *   counted (`suppressedEvents`) and named in the coverage reasons —
 *   truncation is never a silent all-clear. Dense scenes stay bounded by
 *   the kernels' own pair/face/issue budgets, whose incomplete reasons
 *   propagate here.
 * - **No capture/delivery leakage.** Overlays are editor-only descriptors
 *   (`editorOnly: true`, `includeInCapture: false`,
 *   `includeInDelivery: false`), never document parts. The explicit flag
 *   path is `stripOverlaysForCapture` / `stripOverlaysForDelivery`, which
 *   always return an empty list for overlays, and
 *   `assertNoOverlayLeakage`, which rejects any overlay whose flags were
 *   tampered with. Building overlays never mutates the document (tested).
 *
 * This module is headless-testable: every export except
 * `runDiagnosticsExposure` is a pure function of plain data.
 */
import type { ProjectDocument, Vec3 } from '../editor/document'
import type { SceneInspectionCursor } from './editDsl'
import {
  FragileSurfaceDiagnosticsError,
  measureFragileSurfaceDiagnostics,
  type FragileSurfaceCameraInput,
  type FragileSurfaceDiagnostics,
  type FragileSurfaceDiagnosticsRequest,
} from './fragileSurfaceDiagnostics'
import {
  PosedSurfaceEvidenceError,
  measurePosedSurfaceEvidence,
  posedGeometryDigest,
  type PosedSurfaceEvidence,
  type PosedSurfaceEvidenceCache,
  type PosedSurfaceEvidenceRequest,
} from './posedSurfaceEvidence'

// ---------------------------------------------------------------------------
// Errors and budgets
// ---------------------------------------------------------------------------

export type DiagnosticsExposureErrorCode = 'invalid-input' | 'cancelled' | 'stale-revision'

export class DiagnosticsExposureError extends Error {
  readonly code: DiagnosticsExposureErrorCode
  constructor(code: DiagnosticsExposureErrorCode, message: string) {
    super(message)
    this.name = 'DiagnosticsExposureError'
    this.code = code
  }
}

function fail(code: DiagnosticsExposureErrorCode, message: string): never {
  throw new DiagnosticsExposureError(code, message)
}

function mapCodedError(error: unknown): never {
  if (error instanceof DiagnosticsExposureError) throw error
  if (error instanceof FragileSurfaceDiagnosticsError || error instanceof PosedSurfaceEvidenceError) {
    fail(error.code, error.message)
  }
  throw error
}

/** Page rows cap, mirroring MAX_INSPECTION_PAGE_ROWS in editDsl. */
export const MAX_DIAGNOSTICS_PAGE_ROWS = 64
export const DEFAULT_DIAGNOSTICS_PAGE_ROWS = 64
/** Default listed-event budget for one exposure run. */
export const DEFAULT_MAX_DIAGNOSTIC_EVENTS = 512
/** Observed-frame ids listed per row; the full count is always carried. */
export const MAX_LISTED_OBSERVED_FRAMES = 32
/** Detail text cap per published row (characters). */
export const MAX_EVENT_DETAIL_CHARS = 240
/** Incomplete reasons listed per result; excess is counted on the result. */
export const MAX_LISTED_COVERAGE_REASONS = 32

// ---------------------------------------------------------------------------
// Event rows
// ---------------------------------------------------------------------------

export type DiagnosticEventSource = 'fragile-surface' | 'posed-surface'

export interface DiagnosticEventPresentation {
  /** Stable swatch colour for the viewport overlay + list row. */
  color: string
  /** Short non-colour-only glyph/code (colour-plus-icon, Evidence #4). */
  icon: string
  label: string
}

export const DIAGNOSTIC_CLASS_PRESENTATION: Readonly<Record<string, DiagnosticEventPresentation>> = {
  'subpixel-thin-strip': { color: '#f5a623', icon: 'THIN', label: 'Subpixel thin strip' },
  'subpixel-light': { color: '#ffd60a', icon: 'LIGHT', label: 'Subpixel light' },
  'edge-on-collapse': { color: '#fb923c', icon: 'EDGE', label: 'Edge-on collapse' },
  'subpixel-thickness': { color: '#f59e0b', icon: 'THICK', label: 'Subpixel thickness' },
  'depth-tie': { color: '#38bdf8', icon: 'TIE', label: 'Depth tie' },
  'transparent-depth-tie': { color: '#7dd3fc', icon: 'TTIE', label: 'Transparent depth tie' },
  'uv-overlap': { color: '#c084fc', icon: 'UV', label: 'UV overlap' },
  'flipped-normal': { color: '#e5484d', icon: 'FLIP', label: 'Flipped normal' },
  penetration: { color: '#e5484d', icon: 'PEN', label: 'Penetration' },
  contact: { color: '#94a3b8', icon: 'CONTACT', label: 'Contact' },
  near: { color: '#94a3b8', icon: 'NEAR', label: 'Near' },
  'intentional-contact': { color: '#4ade80', icon: 'OK', label: 'Intentional contact' },
  floating: { color: '#fb7185', icon: 'FLOAT', label: 'Floating' },
  buried: { color: '#a855f7', icon: 'BURIED', label: 'Buried' },
}

export function presentationForClass(cls: string): DiagnosticEventPresentation {
  return DIAGNOSTIC_CLASS_PRESENTATION[cls] ?? { color: '#94a3b8', icon: 'DIAG', label: cls }
}

/** defect/collision 5, conflict 4, placement 3, risk/near 2, contact 1, intentional 0. */
export function severityRankOf(severity: string, defectClaim: boolean): number {
  if (defectClaim) return 5
  switch (severity) {
    case 'defect':
    case 'collision':
      return 5
    case 'conflict':
      return 4
    case 'placement':
      return 3
    case 'risk':
    case 'near':
      return 2
    case 'contact':
      return 1
    case 'intentional':
      return 0
    default:
      return 2
  }
}

/**
 * One bounded, publishable diagnostic row. Everything a review tool or
 * the viewport panel needs to find, locate and recheck a finding — and
 * nothing scene-shaped: no geometry, no pixels, no document reference.
 */
export interface DiagnosticEventRow {
  /** Stable id: the source finding key. */
  id: string
  key: string
  source: DiagnosticEventSource
  class: string
  severity: string
  severityRank: number
  defectClaim: boolean
  candidate: boolean
  partIds: string[]
  faceIds: string[]
  cameraId: string | null
  shotKey: string | null
  textureId: string | null
  clipId: string | null
  sampleKind: 'rest' | 'clip'
  firstFrame: number | null
  /** Frame of the worst retained observation (the jump-to target). */
  worstFrame: number | null
  lastFrame: number | null
  /** Bounded prefix of observed clip frames; `observedCount` is exact. */
  observedFrames: number[]
  observedCount: number
  witnessPoint: Vec3 | null
  detail: string
  measurements: {
    min: Record<string, number>
    max: Record<string, number>
    atWorst: Record<string, number>
  }
  thresholdPx: number | null
  thresholdNdc: number | null
  /** True when a posed finding was declared intentional or an active annotation matches. */
  intentional: boolean
  intentionalReason: string | null
  annotationId: string | null
  presentation: DiagnosticEventPresentation
}

function finiteRecord(values: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(values)) {
    if (Number.isFinite(v)) out[k] = Math.round(v * 1e9) / 1e9
  }
  return out
}

function boundedDetail(detail: string): string {
  return detail.length <= MAX_EVENT_DETAIL_CHARS ? detail : `${detail.slice(0, MAX_EVENT_DETAIL_CHARS - 1)}…`
}

function cloneVec(point: Vec3 | null): Vec3 | null {
  return point === null ? null : { x: point.x, y: point.y, z: point.z }
}

function eventsFromFragile(result: FragileSurfaceDiagnostics): DiagnosticEventRow[] {
  return result.issues.map((issue) => ({
    id: issue.key,
    key: issue.key,
    source: 'fragile-surface',
    class: issue.class,
    severity: issue.severity,
    severityRank: severityRankOf(issue.severity, issue.defectClaim),
    defectClaim: issue.defectClaim,
    candidate: issue.candidate,
    partIds: [...issue.partIds],
    faceIds: [...issue.faceIds],
    cameraId: issue.cameraId,
    shotKey: issue.shotKey,
    textureId: issue.textureId,
    clipId: issue.sample.clipId,
    sampleKind: issue.sample.kind,
    firstFrame: issue.samples.firstFrame,
    worstFrame: issue.sample.frame,
    lastFrame: issue.samples.lastFrame,
    observedFrames: issue.samples.frames.slice(0, MAX_LISTED_OBSERVED_FRAMES),
    observedCount: issue.samples.observedCount,
    witnessPoint: cloneVec(issue.witnessPoint),
    detail: boundedDetail(issue.detail),
    measurements: {
      min: finiteRecord(issue.measurements.min),
      max: finiteRecord(issue.measurements.max),
      atWorst: finiteRecord(issue.measurements.atWorst),
    },
    thresholdPx: issue.measurements.thresholdPx,
    thresholdNdc: issue.measurements.thresholdNdc,
    intentional: false,
    intentionalReason: null,
    annotationId: null,
    presentation: presentationForClass(issue.class),
  }))
}

function eventsFromPosed(result: PosedSurfaceEvidence): DiagnosticEventRow[] {
  const frame = result.sample.frame
  return result.findings.map((finding) => {
    const gap: Record<string, number> = finding.gapM !== null && Number.isFinite(finding.gapM)
      ? { gapM: finding.gapM }
      : {}
    return {
      id: finding.key,
      key: finding.key,
      source: 'posed-surface' as const,
      class: finding.class,
      severity: finding.severity,
      severityRank: severityRankOf(finding.severity, finding.defectClaim),
      defectClaim: finding.defectClaim,
      candidate: finding.candidate,
      partIds: [...finding.partIds],
      faceIds: [...finding.faceIds],
      cameraId: null,
      shotKey: null,
      textureId: null,
      clipId: result.sample.clipId,
      sampleKind: result.sample.kind,
      firstFrame: frame,
      worstFrame: frame,
      lastFrame: frame,
      observedFrames: frame === null ? [] : [frame],
      observedCount: frame === null ? 1 : 1,
      witnessPoint: cloneVec(finding.witnessPoint),
      detail: boundedDetail(finding.reason ?? finding.class),
      measurements: { min: { ...gap }, max: { ...gap }, atWorst: { ...gap } },
      thresholdPx: null,
      thresholdNdc: null,
      intentional: finding.intentional,
      intentionalReason: finding.reason,
      annotationId: null,
      presentation: presentationForClass(finding.class),
    }
  })
}

export type DiagnosticSortMode = 'severity' | 'worst-frame' | 'first-frame' | 'key'

export function sortDiagnosticEvents(
  events: readonly DiagnosticEventRow[],
  mode: DiagnosticSortMode = 'severity',
): DiagnosticEventRow[] {
  const out = [...events]
  const frameKey = (frame: number | null): number => frame ?? Number.POSITIVE_INFINITY
  out.sort((a, b) => {
    if (mode === 'key') return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
    if (mode === 'worst-frame') {
      const byFrame = frameKey(a.worstFrame) - frameKey(b.worstFrame)
      if (byFrame !== 0) return byFrame
    }
    if (mode === 'first-frame') {
      const byFrame = frameKey(a.firstFrame) - frameKey(b.firstFrame)
      if (byFrame !== 0) return byFrame
    }
    if (a.severityRank !== b.severityRank) return b.severityRank - a.severityRank
    if (a.defectClaim !== b.defectClaim) return a.defectClaim ? -1 : 1
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
  })
  return out
}

export interface DiagnosticEventCounts {
  total: number
  byClass: Record<string, number>
  bySource: Record<string, number>
  intentionalCount: number
  defectCount: number
}

export function countDiagnosticEvents(events: readonly DiagnosticEventRow[]): DiagnosticEventCounts {
  const byClass: Record<string, number> = {}
  const bySource: Record<string, number> = {}
  let intentionalCount = 0
  let defectCount = 0
  for (const event of events) {
    byClass[event.class] = (byClass[event.class] ?? 0) + 1
    bySource[event.source] = (bySource[event.source] ?? 0) + 1
    if (event.intentional) intentionalCount += 1
    if (event.defectClaim) defectCount += 1
  }
  return { total: events.length, byClass, bySource, intentionalCount, defectCount }
}

// ---------------------------------------------------------------------------
// Intent annotations (scoped, expiring on topology change)
// ---------------------------------------------------------------------------

/**
 * A scoped statement that a class of findings is intentional, stamped
 * with the topology fingerprint of its scope. Matching is exact-key when
 * `issueKey` is set, otherwise every listed part (and, when listed, every
 * listed face / the class) must be present on the event. An annotation
 * never changes severity or measurements — it only marks rows
 * intentional so filters/panels can de-emphasize them with the reason
 * still visible.
 */
export interface DiagnosticIntentAnnotation {
  id: string
  reason: string
  /** Exact stable finding key; when set, matching is by key (scope parts still fingerprint-checked). */
  issueKey?: string
  partIds: string[]
  /** Empty = any face of the scoped parts. */
  faceIds: string[]
  /** Empty = any class. */
  classes: string[]
  /** Fingerprint of the scope topology at creation; see `topologyFingerprintForScope`. */
  topologyFingerprint: string
  createdRevision: number
}

export interface ExpiredDiagnosticAnnotation {
  annotation: DiagnosticIntentAnnotation
  reason: 'topology-changed' | 'scope-missing'
}

function hashString(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `h${(hash >>> 0).toString(16).padStart(8, '0')}`
}

/**
 * Fingerprint of scoped topology: sorted part ids, and for each part its
 * face ids with their vertex loops (face-scoped to `faceIds` when given).
 * Deliberately excludes transforms and vertex positions — moving a panel
 * does not expire intent; rewiring or deleting its faces does.
 * Returns null when any scoped part is missing or (face-scoped) any
 * scoped face is missing.
 */
export function topologyFingerprintForScope(
  document: ProjectDocument,
  partIds: readonly string[],
  faceIds?: readonly string[],
): string | null {
  const partById = new Map(document.parts.map((part) => [part.id, part]))
  const wantedFaces = faceIds !== undefined && faceIds.length > 0 ? new Set(faceIds) : null
  const foundFaces = new Set<string>()
  const parts: string[] = []
  for (const partId of [...new Set(partIds)].sort()) {
    const part = partById.get(partId)
    if (part === undefined) return null
    const faces: string[] = []
    for (const face of part.mesh.faces) {
      if (wantedFaces !== null && !wantedFaces.has(face.id)) continue
      foundFaces.add(face.id)
      faces.push(`${face.id}<${face.vertexIds.join(',')}>`)
    }
    faces.sort()
    parts.push(`${partId}[${faces.join(';')}]`)
  }
  if (wantedFaces !== null) {
    for (const faceId of wantedFaces) {
      if (!foundFaces.has(faceId)) return null
    }
  }
  return `topo-${hashString(parts.join('\n'))}`
}

export function createDiagnosticIntentAnnotation(
  document: ProjectDocument,
  input: {
    id: string
    reason: string
    revision: number
    issueKey?: string
    partIds: readonly string[]
    faceIds?: readonly string[]
    classes?: readonly string[]
  },
): DiagnosticIntentAnnotation {
  if (input.id.trim().length === 0) fail('invalid-input', 'annotation id must be non-empty')
  if (input.reason.trim().length === 0) fail('invalid-input', 'annotation reason must be non-empty')
  if (!Number.isSafeInteger(input.revision) || input.revision < 0) {
    fail('invalid-input', 'annotation revision must be a non-negative safe integer')
  }
  // Phase-2a repair: an issueKey-only annotation has an empty scope, so
  // its topology fingerprint is a constant that can never change — it
  // would never expire. A nonempty part scope is always required (the
  // issueKey only narrows matching on top of that scope).
  if (input.partIds.length === 0) {
    fail('invalid-input', 'annotation requires a nonempty partIds scope so its topology fingerprint can expire')
  }
  const fingerprint = topologyFingerprintForScope(document, input.partIds, input.faceIds)
  if (fingerprint === null) {
    fail('invalid-input', 'annotation scope does not resolve against the current document topology')
  }
  return {
    id: input.id,
    reason: input.reason,
    ...(input.issueKey !== undefined ? { issueKey: input.issueKey } : {}),
    partIds: [...new Set(input.partIds)],
    faceIds: [...new Set(input.faceIds ?? [])],
    classes: [...new Set(input.classes ?? [])],
    topologyFingerprint: fingerprint,
    createdRevision: input.revision,
  }
}

function annotationMatchesEvent(annotation: DiagnosticIntentAnnotation, event: DiagnosticEventRow): boolean {
  if (annotation.issueKey !== undefined) return event.key === annotation.issueKey
  if (!annotation.partIds.every((partId) => event.partIds.includes(partId))) return false
  if (annotation.faceIds.length > 0 && !annotation.faceIds.every((faceId) => event.faceIds.includes(faceId))) {
    return false
  }
  if (annotation.classes.length > 0 && !annotation.classes.includes(event.class)) return false
  return true
}

/**
 * Split annotations into active/expired against `document` (when given)
 * and mark matching events intentional. Without a document the
 * fingerprint check is skipped (caller-owned validation — the run wrapper
 * always passes the document). Expired annotations are reported with a
 * reason and never applied.
 */
export function applyDiagnosticIntentAnnotations(
  events: readonly DiagnosticEventRow[],
  annotations: readonly DiagnosticIntentAnnotation[],
  document?: ProjectDocument,
): {
  events: DiagnosticEventRow[]
  activeAnnotations: DiagnosticIntentAnnotation[]
  expiredAnnotations: ExpiredDiagnosticAnnotation[]
} {
  const activeAnnotations: DiagnosticIntentAnnotation[] = []
  const expiredAnnotations: ExpiredDiagnosticAnnotation[] = []
  const live: DiagnosticIntentAnnotation[] = []
  for (const annotation of annotations) {
    if (annotation.partIds.length === 0) {
      // Hand-built/legacy issueKey-only annotations have no fingerprintable
      // scope and could never expire; treat them as expired, never applied.
      expiredAnnotations.push({ annotation, reason: 'scope-missing' })
      continue
    }
    if (document === undefined) {
      live.push(annotation)
      activeAnnotations.push(annotation)
      continue
    }
    const current = topologyFingerprintForScope(document, annotation.partIds, annotation.faceIds)
    if (current === null) {
      expiredAnnotations.push({ annotation, reason: 'scope-missing' })
    } else if (current !== annotation.topologyFingerprint) {
      expiredAnnotations.push({ annotation, reason: 'topology-changed' })
    } else {
      live.push(annotation)
      activeAnnotations.push(annotation)
    }
  }
  const annotated = events.map((event) => {
    const match = live.find((annotation) => annotationMatchesEvent(annotation, event))
    if (match === undefined || event.intentional) return event
    return {
      ...event,
      intentional: true,
      intentionalReason: match.reason,
      annotationId: match.id,
    }
  })
  return { events: annotated, activeAnnotations, expiredAnnotations }
}

// ---------------------------------------------------------------------------
// Build events from kernel results
// ---------------------------------------------------------------------------

export function buildDiagnosticEvents(input: {
  fragile?: FragileSurfaceDiagnostics | null
  posed?: PosedSurfaceEvidence | readonly PosedSurfaceEvidence[] | null
  annotations?: readonly DiagnosticIntentAnnotation[]
  document?: ProjectDocument
}): {
  events: DiagnosticEventRow[]
  counts: DiagnosticEventCounts
  activeAnnotations: DiagnosticIntentAnnotation[]
  expiredAnnotations: ExpiredDiagnosticAnnotation[]
} {
  const base: DiagnosticEventRow[] = []
  if (input.fragile) base.push(...eventsFromFragile(input.fragile))
  const posedList = input.posed === null || input.posed === undefined
    ? []
    : Array.isArray(input.posed) ? [...input.posed] : [input.posed as PosedSurfaceEvidence]
  for (const posed of posedList) base.push(...eventsFromPosed(posed))
  const sorted = sortDiagnosticEvents(base, 'severity')
  const applied = applyDiagnosticIntentAnnotations(sorted, input.annotations ?? [], input.document)
  return {
    events: applied.events,
    counts: countDiagnosticEvents(applied.events),
    activeAnnotations: applied.activeAnnotations,
    expiredAnnotations: applied.expiredAnnotations,
  }
}

export function findDiagnosticEvent(
  events: readonly DiagnosticEventRow[],
  query: { key: string } | { class: string; partIds: readonly string[] },
): DiagnosticEventRow | null {
  if ('key' in query) return events.find((event) => event.key === query.key) ?? null
  return events.find((event) =>
    event.class === query.class
    && query.partIds.every((partId) => event.partIds.includes(partId))) ?? null
}

export interface DiagnosticRecheckResult {
  status: 'still-present' | 'resolved' | 'not-found-before'
  key: string
  /** True when the key survives but the worst measurements moved. */
  measurementsChanged: boolean
  before: DiagnosticEventRow | null
  after: DiagnosticEventRow | null
}

/** Recheck one previously found event against a fresh run's events. */
export function recheckDiagnosticEvent(
  key: string,
  beforeEvents: readonly DiagnosticEventRow[],
  afterEvents: readonly DiagnosticEventRow[],
): DiagnosticRecheckResult {
  const before = findDiagnosticEvent(beforeEvents, { key })
  if (before === null) return { status: 'not-found-before', key, measurementsChanged: false, before: null, after: null }
  const after = findDiagnosticEvent(afterEvents, { key })
  if (after === null) return { status: 'resolved', key, measurementsChanged: false, before, after: null }
  const changed = JSON.stringify(after.measurements.atWorst) !== JSON.stringify(before.measurements.atWorst)
    || after.worstFrame !== before.worstFrame
  return { status: 'still-present', key, measurementsChanged: changed, before, after }
}

// ---------------------------------------------------------------------------
// Filters, selection, jumps, isolate, rerun
// ---------------------------------------------------------------------------

export interface DiagnosticEventFilter {
  /** Empty/omitted = all classes. */
  classes?: readonly string[]
  severities?: readonly string[]
  sources?: readonly DiagnosticEventSource[]
  /** Every listed part must be on the event. */
  partIds?: readonly string[]
  faceIds?: readonly string[]
  defectOnly?: boolean
  candidateOnly?: boolean
  /** Default false: intentional rows stay listed (badged) unless hidden. */
  hideIntentional?: boolean
  shotKey?: string
  cameraId?: string
  /** Case-insensitive substring over key, class, detail, part and face ids. */
  query?: string
}

export function filterDiagnosticEvents(
  events: readonly DiagnosticEventRow[],
  filter: DiagnosticEventFilter,
): DiagnosticEventRow[] {
  const query = filter.query?.trim().toLowerCase()
  return events.filter((event) => {
    if (filter.classes !== undefined && filter.classes.length > 0 && !filter.classes.includes(event.class)) return false
    if (filter.severities !== undefined && filter.severities.length > 0 && !filter.severities.includes(event.severity)) return false
    if (filter.sources !== undefined && filter.sources.length > 0 && !filter.sources.includes(event.source)) return false
    if (filter.partIds !== undefined && !filter.partIds.every((partId) => event.partIds.includes(partId))) return false
    if (filter.faceIds !== undefined && filter.faceIds.length > 0
      && !filter.faceIds.every((faceId) => event.faceIds.includes(faceId))) return false
    if (filter.defectOnly === true && !event.defectClaim) return false
    if (filter.candidateOnly === true && !event.candidate) return false
    if (filter.hideIntentional === true && event.intentional) return false
    if (filter.shotKey !== undefined && event.shotKey !== filter.shotKey) return false
    if (filter.cameraId !== undefined && event.cameraId !== filter.cameraId) return false
    if (query !== undefined && query.length > 0) {
      const haystack = [event.key, event.class, event.detail, ...event.partIds, ...event.faceIds]
        .join('\n').toLowerCase()
      if (!haystack.includes(query)) return false
    }
    return true
  })
}

/** Pure selection toggle (returns a new sorted list). */
export function toggleDiagnosticSelection(selectedKeys: readonly string[], key: string): string[] {
  const next = new Set(selectedKeys)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  return [...next].sort()
}

export interface DiagnosticJumpTarget {
  kind: 'worst' | 'first'
  clipId: string | null
  /** Null for rest samples — the caller must not invent a frame. */
  frame: number | null
  partIds: string[]
  faceIds: string[]
  cameraId: string | null
  shotKey: string | null
  witnessPoint: Vec3 | null
  eventKey: string
}

function jumpTarget(event: DiagnosticEventRow, kind: 'worst' | 'first'): DiagnosticJumpTarget {
  return {
    kind,
    clipId: event.clipId,
    frame: kind === 'worst' ? event.worstFrame : event.firstFrame,
    partIds: [...event.partIds],
    faceIds: [...event.faceIds],
    cameraId: event.cameraId,
    shotKey: event.shotKey,
    witnessPoint: cloneVec(event.witnessPoint),
    eventKey: event.key,
  }
}

/** Jump to the worst retained sample (Evidence #4). */
export function jumpToWorstSample(event: DiagnosticEventRow): DiagnosticJumpTarget {
  return jumpTarget(event, 'worst')
}

/** Jump to the first frame the issue was observed. */
export function jumpToFirstSample(event: DiagnosticEventRow): DiagnosticJumpTarget {
  return jumpTarget(event, 'first')
}

export interface DiagnosticIsolateTarget {
  /** Mirrors the render `isolateNodeIds` parameter (part ids). */
  isolateNodeIds: string[]
  clipId: string | null
  frame: number | null
  eventKey: string
}

export function isolateForEvent(event: DiagnosticEventRow): DiagnosticIsolateTarget {
  return {
    isolateNodeIds: [...event.partIds],
    clipId: event.clipId,
    frame: event.worstFrame,
    eventKey: event.key,
  }
}

// ---------------------------------------------------------------------------
// Overlays (editor-only; explicit capture/delivery exclusion)
// ---------------------------------------------------------------------------

/**
 * A selectable viewport overlay descriptor. Pure data, never a document
 * part: `editorOnly` overlays exist only in the editor view and the
 * explicit capture/delivery paths strip them (see below).
 */
export interface DiagnosticOverlayDescriptor {
  kind: 'diagnostic-overlay'
  editorOnly: true
  includeInCapture: false
  includeInDelivery: false
  eventKey: string
  class: string
  severity: string
  partIds: string[]
  faceIds: string[]
  witnessPoint: Vec3 | null
  clipId: string | null
  /** Worst frame the overlay is posed at. */
  frame: number | null
  color: string
  icon: string
  label: string
  selected: boolean
}

export function buildDiagnosticOverlay(
  event: DiagnosticEventRow,
  selected: boolean,
): DiagnosticOverlayDescriptor {
  return {
    kind: 'diagnostic-overlay',
    editorOnly: true,
    includeInCapture: false,
    includeInDelivery: false,
    eventKey: event.key,
    class: event.class,
    severity: event.severity,
    partIds: [...event.partIds],
    faceIds: [...event.faceIds],
    witnessPoint: cloneVec(event.witnessPoint),
    clipId: event.clipId,
    frame: event.worstFrame,
    color: event.presentation.color,
    icon: event.presentation.icon,
    label: event.presentation.label,
    selected,
  }
}

export function buildDiagnosticOverlays(
  events: readonly DiagnosticEventRow[],
  selectedKeys: readonly string[] = [],
): DiagnosticOverlayDescriptor[] {
  const selected = new Set(selectedKeys)
  return events.map((event) => buildDiagnosticOverlay(event, selected.has(event.key)))
}

/**
 * Capture paths include no overlays, ever. The explicit flag path: any
 * host building a capture/delivery scene from overlays must pass them
 * through here (result is always empty) — overlay data may inform
 * framing/selection in the editor session only.
 */
export function stripOverlaysForCapture(
  overlays: readonly DiagnosticOverlayDescriptor[],
): DiagnosticOverlayDescriptor[] {
  void overlays
  return []
}

export function stripOverlaysForDelivery(
  overlays: readonly DiagnosticOverlayDescriptor[],
): DiagnosticOverlayDescriptor[] {
  void overlays
  return []
}

/** Reject any overlay whose editor-only flags were tampered with. */
export function assertNoOverlayLeakage(overlays: readonly DiagnosticOverlayDescriptor[]): void {
  for (const overlay of overlays) {
    if (
      overlay.editorOnly !== true
      || overlay.includeInCapture !== false
      || overlay.includeInDelivery !== false
    ) {
      fail('invalid-input', `overlay "${overlay.eventKey}" is not marked editor-only; refusing capture/delivery use`)
    }
  }
}

// ---------------------------------------------------------------------------
// Paged publication (existing review tools)
// ---------------------------------------------------------------------------

export interface ScopedDiagnosticsInspectionResult {
  kind: 'scoped-diagnostics'
  revision: number
  rows: DiagnosticEventRow[]
  /** Total events after filtering (before paging). */
  total: number
  counts: DiagnosticEventCounts
  coverage: {
    status: 'complete' | 'incomplete'
    incompleteReasons: string[]
  }
  cameraKey: string | null
  cacheKey: string | null
  nextCursor: SceneInspectionCursor | null
}

/**
 * Publish one bounded read-only page of diagnostic rows. `cursor` is the
 * shared inspection cursor `{revision, offset}`: a revision mismatch is
 * a stale-revision error (the caller re-runs at the current revision);
 * an offset past the end yields an empty page with no next cursor.
 * Page size is clamped to `MAX_DIAGNOSTICS_PAGE_ROWS`.
 */
export function toDiagnosticsInspectionPage(input: {
  revision: number
  events: readonly DiagnosticEventRow[]
  coverageReasons?: readonly string[]
  cameraKey?: string | null
  cacheKey?: string | null
  cursor?: SceneInspectionCursor | null
  pageSize?: number
  filter?: DiagnosticEventFilter
  sort?: DiagnosticSortMode
}): ScopedDiagnosticsInspectionResult {
  if (!Number.isSafeInteger(input.revision) || input.revision < 0) {
    fail('invalid-input', 'page revision must be a non-negative safe integer')
  }
  const pageSizeRaw = input.pageSize ?? DEFAULT_DIAGNOSTICS_PAGE_ROWS
  if (!Number.isFinite(pageSizeRaw) || pageSizeRaw < 1) {
    fail('invalid-input', 'pageSize must be finite and >= 1')
  }
  const pageSize = Math.min(MAX_DIAGNOSTICS_PAGE_ROWS, Math.floor(pageSizeRaw))
  let offset = 0
  if (input.cursor !== undefined && input.cursor !== null) {
    if (input.cursor.revision !== input.revision) {
      fail(
        'stale-revision',
        `diagnostics cursor revision ${input.cursor.revision} does not match page revision ${input.revision}; re-run the inspection`,
      )
    }
    if (!Number.isSafeInteger(input.cursor.offset) || input.cursor.offset < 0) {
      fail('invalid-input', 'cursor offset must be a non-negative safe integer')
    }
    offset = input.cursor.offset
  }
  const filtered = filterDiagnosticEvents(input.events, input.filter ?? {})
  const sorted = sortDiagnosticEvents(filtered, input.sort ?? 'severity')
  const rows = sorted.slice(offset, offset + pageSize)
  const nextOffset = offset + rows.length
  const reasons = [...(input.coverageReasons ?? [])]
  return {
    kind: 'scoped-diagnostics',
    revision: input.revision,
    rows,
    total: sorted.length,
    counts: countDiagnosticEvents(sorted),
    coverage: {
      status: reasons.length > 0 ? 'incomplete' : 'complete',
      incompleteReasons: reasons.slice(0, MAX_LISTED_COVERAGE_REASONS),
    },
    cameraKey: input.cameraKey ?? null,
    cacheKey: input.cacheKey ?? null,
    nextCursor: nextOffset < sorted.length ? { revision: input.revision, offset: nextOffset } : null,
  }
}

// ---------------------------------------------------------------------------
// Cache (revision + camera keyed, bounded LRU, pre-annotation base events)
// ---------------------------------------------------------------------------

export interface DiagnosticsExposureCacheStats {
  hits: number
  misses: number
  entries: number
  evictions: number
}

/** Pre-annotation base result stored under a revision+camera cache key. */
export interface CachedDiagnosticsBase {
  cacheKey: string
  revision: number
  cameraKey: string
  events: DiagnosticEventRow[]
  coverageReasons: string[]
  coverageReasonsSuppressed: number
  suppressedEvents: number
  sources: DiagnosticsExposureResult['sources']
}

export interface DiagnosticsExposureCache {
  readonly stats: DiagnosticsExposureCacheStats
  clear(): void
  get(key: string): CachedDiagnosticsBase | undefined
  put(key: string, value: CachedDiagnosticsBase): void
}

export function createDiagnosticsExposureCache(maxEntries = 16): DiagnosticsExposureCache {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    fail('invalid-input', 'diagnostics cache maxEntries must be a positive safe integer')
  }
  const entries = new Map<string, CachedDiagnosticsBase>()
  const stats: DiagnosticsExposureCacheStats = { hits: 0, misses: 0, entries: 0, evictions: 0 }
  return {
    stats,
    clear(): void {
      entries.clear()
      stats.entries = 0
    },
    get(key: string): CachedDiagnosticsBase | undefined {
      const hit = entries.get(key)
      if (hit === undefined) {
        stats.misses += 1
        return undefined
      }
      entries.delete(key)
      entries.set(key, hit)
      stats.hits += 1
      return structuredClone(hit)
    },
    put(key: string, value: CachedDiagnosticsBase): void {
      if (entries.has(key)) entries.delete(key)
      entries.set(key, structuredClone(value))
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) break
        entries.delete(oldest)
        stats.evictions += 1
      }
      stats.entries = entries.size
    },
  }
}

/** True when a cached base still matches the requested revision + camera. */
export function isCachedDiagnosticsCurrent(
  base: CachedDiagnosticsBase,
  current: { revision: number; cameraKey: string },
): boolean {
  return base.revision === current.revision && base.cameraKey === current.cameraKey
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const keys = Object.keys(value as Record<string, unknown>).sort()
  return `{${keys
    .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`)
    .join(',')}}`
}

/** Fingerprint of the camera inputs; any camera change changes the key. */
export function diagnosticsCameraKey(cameras: readonly FragileSurfaceCameraInput[]): string {
  return `cam-${hashString(stableStringify(cameras)).slice(1)}`
}

// ---------------------------------------------------------------------------
// Run wrapper: both kernels, cancel/budget, cache, annotations
// ---------------------------------------------------------------------------

export interface DiagnosticsExposureRequest {
  revision: number
  clipId?: string | null
  /** Sampled clip frames (deduplicated ascending by the kernels). */
  frames?: readonly number[]
  /** Single sampled frame; `frames` wins when both are given. */
  frame?: number | null
  width: number
  height: number
  /** Shot cameras for the fragile stage; required when `includeFragile`. */
  cameras?: readonly FragileSurfaceCameraInput[]
  camera?: FragileSurfaceCameraInput
  partIds?: readonly string[]
  thinStripThresholdPx?: number
  depthTieThresholdNdc?: number
  toleranceM?: number
  clearanceM?: number
  detailPairs?: PosedSurfaceEvidenceRequest['detailPairs']
  intentionalContacts?: PosedSurfaceEvidenceRequest['intentionalContacts']
  /** Default true when cameras are supplied. */
  includeFragile?: boolean
  /** Default true. */
  includePosed?: boolean
  /** Listed-event budget for this run. Default 512. */
  maxEvents?: number
  /** Fragile-stage issue cap passthrough. */
  maxIssues?: number
  annotations?: readonly DiagnosticIntentAnnotation[]
}

export interface DiagnosticsExposureResult {
  revision: number
  cacheKey: string
  cameraKey: string
  cacheHit: boolean
  events: DiagnosticEventRow[]
  /** Events listed after the maxEvents budget (== events.length). */
  totalEvents: number
  /** Events suppressed by the maxEvents budget (named, never silent). */
  suppressedEvents: number
  counts: DiagnosticEventCounts
  coverage: {
    status: 'complete' | 'incomplete'
    incompleteReasons: string[]
    /** Coverage reasons beyond the listed cap. */
    incompleteReasonsSuppressed: number
  }
  activeAnnotations: DiagnosticIntentAnnotation[]
  expiredAnnotations: ExpiredDiagnosticAnnotation[]
  sources: {
    fragile?: {
      totalIssues: number
      defectIssues: number
      candidateIssues: number
      status: 'complete' | 'incomplete'
    }
    posed?: Array<{ clipId: string | null; frame: number | null; findingCount: number }>
  }
}

export interface DiagnosticsExposureOptions {
  signal?: AbortSignal
  isCurrent?: () => boolean
  expectedRevision?: number
  cache?: DiagnosticsExposureCache | null
  /**
   * G1 posed-snapshot/result cache shared by BOTH stages (phase-2a
   * repair: the posed stage previously passed `cache: null`, disabling
   * the G1 cache the fragile stage already used). Omitted uses the
   * shared default G1 cache for both stages; `null` disables both.
   * Hosts with a session should pass one instance so the fragile stage
   * populates snapshots the posed stage (and repeat runs) reuse.
   */
  posedCache?: PosedSurfaceEvidenceCache | null
}

export function buildDiagnosticsCacheKey(
  documentId: string,
  request: DiagnosticsExposureRequest,
  geometryDigest?: string,
): string {
  const keyMaterial = {
    documentId,
    ...(geometryDigest !== undefined ? { geometryDigest } : {}),
    revision: request.revision,
    clipId: request.clipId ?? null,
    frames: request.frames !== undefined ? [...request.frames] : request.frame ?? null,
    width: request.width,
    height: request.height,
    cameraKey: diagnosticsCameraKey(request.cameras ?? (request.camera !== undefined ? [request.camera] : [])),
    partIds: request.partIds !== undefined ? [...request.partIds].sort() : null,
    thinStripThresholdPx: request.thinStripThresholdPx ?? null,
    depthTieThresholdNdc: request.depthTieThresholdNdc ?? null,
    toleranceM: request.toleranceM ?? null,
    clearanceM: request.clearanceM ?? null,
    detailPairs: request.detailPairs ?? null,
    intentionalContacts: request.intentionalContacts ?? null,
    includeFragile: request.includeFragile ?? null,
    includePosed: request.includePosed ?? null,
    maxEvents: request.maxEvents ?? null,
    maxIssues: request.maxIssues ?? null,
    // Annotations are intentionally excluded: applied post-cache.
  }
  return `diag-${hashString(stableStringify(keyMaterial)).slice(1)}`
}

/**
 * Narrow a run request to recheck one event after a repair. Part scope
 * and sample frames come from the event (worst frame only); cameras and
 * thresholds are carried over unchanged — the caller supplies the new
 * revision, which is what invalidates the cache.
 */
export function buildRerunRequest(
  request: DiagnosticsExposureRequest,
  event?: DiagnosticEventRow | null,
): DiagnosticsExposureRequest {
  if (event === undefined || event === null) return { ...request }
  return {
    ...request,
    partIds: [...event.partIds],
    clipId: event.clipId,
    frames: event.clipId !== null && event.worstFrame !== null ? [event.worstFrame] : request.frames,
    frame: undefined,
  }
}

export function runDiagnosticsExposure(
  document: ProjectDocument,
  request: DiagnosticsExposureRequest,
  options: DiagnosticsExposureOptions = {},
): DiagnosticsExposureResult {
  const checkCurrent = (): void => {
    if (options.signal?.aborted) fail('cancelled', 'Diagnostics exposure cancelled')
    if (options.expectedRevision !== undefined && options.expectedRevision !== request.revision) {
      fail(
        'stale-revision',
        `Stale diagnostics revision: expected ${options.expectedRevision}, got ${request.revision}`,
      )
    }
    if (options.isCurrent !== undefined && !options.isCurrent()) {
      fail('stale-revision', 'Diagnostics exposure is stale (revision moved on)')
    }
  }
  checkCurrent()
  if (!Number.isSafeInteger(request.revision) || request.revision < 0) {
    fail('invalid-input', 'revision must be a non-negative safe integer')
  }
  const cameras = request.cameras !== undefined
    ? [...request.cameras]
    : request.camera !== undefined ? [request.camera] : []
  const includeFragile = request.includeFragile ?? cameras.length > 0
  const includePosed = request.includePosed ?? true
  if (!includeFragile && !includePosed) {
    fail('invalid-input', 'at least one of includeFragile / includePosed must be true')
  }
  if (includeFragile && cameras.length === 0) {
    fail('invalid-input', 'fragile stage requires cameras (or camera)')
  }
  if (includeFragile && (!Number.isSafeInteger(request.width) || request.width < 1
    || !Number.isSafeInteger(request.height) || request.height < 1)) {
    fail('invalid-input', 'width and height must be positive safe integers for the fragile stage')
  }
  const maxEvents = request.maxEvents ?? DEFAULT_MAX_DIAGNOSTIC_EVENTS
  if (!Number.isFinite(maxEvents) || maxEvents < 0) {
    fail('invalid-input', 'maxEvents must be finite and >= 0')
  }
  const maxEventsBudget = Math.floor(maxEvents)
  const clipId = request.clipId ?? null
  const frames = request.frames !== undefined
    ? [...request.frames]
    : request.frame !== undefined && request.frame !== null ? [request.frame] : undefined
  if (clipId !== null && (frames === undefined || frames.length === 0)) {
    fail('invalid-input', 'a clipId requires frame or a non-empty frames list')
  }
  if (clipId === null && frames !== undefined) {
    fail('invalid-input', 'frames without a clipId are ambiguous: rest queries must omit frame(s)')
  }

  const cameraKey = diagnosticsCameraKey(cameras)
  const cacheKey = buildDiagnosticsCacheKey(document.id, request, posedGeometryDigest(document))
  const cache = options.cache === undefined ? null : options.cache
  const annotations = request.annotations ?? []

  const finish = (base: CachedDiagnosticsBase, cacheHit: boolean): DiagnosticsExposureResult => {
    const applied = applyDiagnosticIntentAnnotations(base.events, annotations, document)
    const reasons = base.coverageReasons
    return {
      revision: request.revision,
      cacheKey,
      cameraKey,
      cacheHit,
      events: applied.events,
      totalEvents: applied.events.length,
      suppressedEvents: base.suppressedEvents,
      counts: countDiagnosticEvents(applied.events),
      coverage: {
        status: reasons.length > 0 || base.suppressedEvents > 0 ? 'incomplete' : 'complete',
        incompleteReasons: reasons.slice(0, MAX_LISTED_COVERAGE_REASONS),
        incompleteReasonsSuppressed: Math.max(0, reasons.length - MAX_LISTED_COVERAGE_REASONS)
          + base.coverageReasonsSuppressed,
      },
      activeAnnotations: applied.activeAnnotations,
      expiredAnnotations: applied.expiredAnnotations,
      sources: base.sources,
    }
  }

  if (cache !== null) {
    const hit = cache.get(cacheKey)
    if (hit !== undefined && isCachedDiagnosticsCurrent(hit, { revision: request.revision, cameraKey })) {
      checkCurrent()
      return finish(hit, true)
    }
  }

  const coverageReasons: string[] = []
  const noteReason = (reason: string): void => {
    if (!coverageReasons.includes(reason)) coverageReasons.push(reason)
  }
  const sources: DiagnosticsExposureResult['sources'] = {}
  let fragileResult: FragileSurfaceDiagnostics | null = null
  let posedResults: PosedSurfaceEvidence[] = []

  try {
    if (includeFragile) {
      checkCurrent()
      const fragileRequest: FragileSurfaceDiagnosticsRequest = {
        revision: request.revision,
        clipId,
        ...(frames !== undefined ? { frames } : {}),
        width: request.width,
        height: request.height,
        cameras,
        ...(request.partIds !== undefined ? { partIds: request.partIds } : {}),
        ...(request.thinStripThresholdPx !== undefined
          ? { thinStripThresholdPx: request.thinStripThresholdPx } : {}),
        ...(request.depthTieThresholdNdc !== undefined
          ? { depthTieThresholdNdc: request.depthTieThresholdNdc } : {}),
        ...(request.maxIssues !== undefined ? { maxIssues: request.maxIssues } : {}),
      }
      fragileResult = measureFragileSurfaceDiagnostics(document, fragileRequest, {
        signal: options.signal,
        isCurrent: options.isCurrent,
        expectedRevision: options.expectedRevision,
        cache: options.posedCache,
      })
      sources.fragile = {
        totalIssues: fragileResult.counts.totalIssues,
        defectIssues: fragileResult.counts.defectIssues,
        candidateIssues: fragileResult.counts.candidateIssues,
        status: fragileResult.coverage.status,
      }
      for (const reason of fragileResult.coverage.incompleteReasons) noteReason(`fragile: ${reason}`)
    }

    if (includePosed) {
      const samples: Array<{ clipId: string | null; frame: number | null }> = clipId === null
        ? [{ clipId: null, frame: null }]
        : [...new Set(frames!)].sort((a, b) => a - b).map((frame) => ({ clipId, frame }))
      posedResults = []
      sources.posed = []
      for (const sample of samples) {
        checkCurrent()
        const posed = measurePosedSurfaceEvidence(document, {
          revision: request.revision,
          clipId: sample.clipId,
          frame: sample.frame,
          ...(request.partIds !== undefined ? { partIds: request.partIds } : {}),
          ...(request.detailPairs !== undefined ? { detailPairs: request.detailPairs } : {}),
          ...(request.intentionalContacts !== undefined
            ? { intentionalContacts: request.intentionalContacts } : {}),
          ...(request.toleranceM !== undefined ? { toleranceM: request.toleranceM } : {}),
          ...(request.clearanceM !== undefined ? { clearanceM: request.clearanceM } : {}),
        }, {
          signal: options.signal,
          isCurrent: options.isCurrent,
          expectedRevision: options.expectedRevision,
          // Same session cache as the fragile stage (phase-2a repair):
          // snapshots populated above are reused here per frame.
          cache: options.posedCache,
        })
        posedResults.push(posed)
        sources.posed.push({
          clipId: posed.sample.clipId,
          frame: posed.sample.frame,
          findingCount: posed.findings.length,
        })
        for (const reason of posed.coverage.incompleteReasons) {
          noteReason(`posed@${sample.clipId ?? 'rest'}:${sample.frame ?? 'rest'}: ${reason}`)
        }
      }
    }
  } catch (error) {
    mapCodedError(error)
  }
  checkCurrent()

  const built = buildDiagnosticEvents({ fragile: fragileResult, posed: posedResults })
  let listed = built.events
  let suppressedEvents = 0
  if (listed.length > maxEventsBudget) {
    suppressedEvents = listed.length - maxEventsBudget
    listed = listed.slice(0, maxEventsBudget)
    noteReason(`events truncated at maxEvents=${maxEventsBudget}; ${suppressedEvents} event(s) suppressed`)
  }

  const base: CachedDiagnosticsBase = {
    cacheKey,
    revision: request.revision,
    cameraKey,
    events: listed,
    coverageReasons: [...coverageReasons],
    coverageReasonsSuppressed: 0,
    suppressedEvents,
    sources,
  }
  cache?.put(cacheKey, base)
  return finish(base, false)
}
