/**
 * D1 (`lowpoly-modler-5pss.6.1`): versioned cinematic delivery manifest and
 * capability preflight.
 *
 * Opt-in, read-only planning over a pinned {@link ProjectDocument}: resolve a
 * named sequence (an {@link AnimationClip} by id, or by unique name), a target
 * profile and required features into a deterministic manifest *without
 * writing anything*. The plan previews losses (omitted / error features,
 * ineligible library clips, unqualified LOD) before any export, and a plan
 * with an error result blocks the write step — {@link assertCinematicDeliveryReady}
 * is the gate callers run before touching disk.
 *
 * This module invents no export bytes. It inventories the existing seams and
 * records, per feature, whether a target profile would deliver it `exact`
 * (legacy GLB bytes), `baked` (sampled into runtime TRS, D2/D3), `sidecar`
 * (manifest-adjacent data until a tested adapter consumes it), `omitted`
 * (visible loss, optional feature) or `error` (required feature unavailable;
 * fails before writes). Native-only lighting wording is reused verbatim from
 * `summarizeNativeOnlyLightingEffects` (`lightingLimitations.ts`), never
 * re-derived, so the manifest and `asset.extras.lightingLimitations` cannot
 * disagree. Legacy exports are untouched: planning never mutates the
 * document and adds no bytes to any existing GLB path.
 *
 * Parity: the planner is a pure function of (document, request) — no clock,
 * randomness, host or I/O — with every list in a documented deterministic
 * order. Editor and MCP hosts calling this same planner on the same pinned
 * document get deep-equal plans and equal {@link cinematicPlanFingerprint}
 * values (see the stored fingerprint on `evidence`). Host playback is never
 * claimed here: built-in engine profiles are `unverified` until the D5–D7
 * probes supply evidence.
 */

import { ANIMATION_FPS, cameraProjectionFor, type AnimationClip } from '../editor/animationTypes'
import { socketOf, type ProjectDocument } from '../editor/document'
import { isSkeletalSharedRig } from '../editor/sharedRig'
import { summarizeNativeOnlyLightingEffects } from './lightingLimitations'
import { createRuntimeNameAllocator } from './runtimeNames'
import {
  allocateDocumentClipRuntimeNames,
  evaluateSharedRigClipEligibilities,
  sharedRigControlPath,
  type SharedRigClipEligibility,
} from './sharedRigExport'
import { validateClipCameraCuts } from './shotResolution'
import { sha256HexSync } from './familyDelivery'

export const CINEMATIC_DELIVERY_SCHEMA_VERSION = 1
export const CINEMATIC_DELIVERY_PLANNER_VERSION = 'cinematic-delivery-manifest@1'

/** Source (editor) space: metres, +Y up, +Z front, right-handed. */
export const CINEMATIC_SOURCE_CONVENTIONS = {
  units: 'metres',
  axes: '+Y up, +Z front, right-handed (editor document space)',
  timeBase: `integer source ticks (frames) at ${ANIMATION_FPS} fps; frame 0 is clip-local t=0`,
} as const

/** Export (glTF) space: metres, +Y up, no root scale (see exportGlb.ts). */
export const CINEMATIC_EXPORT_CONVENTIONS = {
  units: 'metres',
  axes: '+Y up, +Z toward viewer (glTF asset space); one document unit is one metre, no root scale',
  quaternions: 'XYZW, normalised, sign-continuous within a track',
} as const

/** Rounding rule recorded in every manifest header. */
export const CINEMATIC_TIME_ROUNDING_RULE =
  'sourceSeconds = round6(sourceFrame / 24); outputFrame = round(sourceFrame * outputNumerator / (24 * outputDenominator)) (nearest, ties away from zero for non-negative frames); outputSeconds = round6(outputFrame * outputDenominator / outputNumerator). Marker/cut ownership is half-open [frame, nextFrame); a marker at endFrame is a single explicit terminal hold.'

export type CinematicFeatureResult = 'exact' | 'baked' | 'sidecar' | 'omitted' | 'error'
export type CinematicSupport = 'exact' | 'baked' | 'sidecar' | 'unsupported'
/** Whether the current exporter can already emit the feature, or D2/D3 must build it. */
export type CinematicEmissionStatus = 'available' | 'planned'

export type CinematicFeatureId =
  | 'model-geometry'
  | 'named-materials-and-textures'
  | 'rigid-trs-animation'
  | 'skeletal-animation'
  | 'animation-library'
  | 'rigid-consolidation'
  | 'lod-variant'
  | 'camera-cuts'
  | 'camera-pose-animation'
  | 'camera-lens-animation'
  | 'orthographic-camera'
  | 'camera-binding'
  | 'timeline-markers'
  | 'texture-variant-keys'
  | 'dithered-lighting'
  | 'grain-profile'
  | 'glow-post-pass'
  | 'ambient-light'
  | 'directional-light'
  | 'directional-camera-space'
  | 'point-lights'
  | 'spot-lights'
  | 'area-lights'
  | 'fog'

export interface CinematicFrameRate {
  numerator: number
  denominator: number
}

export interface CinematicTargetProfile {
  profileId: string
  profileVersion: number
  adapterVersion?: string
  /**
   * Evidence for runtime playback under this profile. `plan-only` = file
   * structure only; `unverified` = proposed reconstruction not yet probed in
   * a host (D5–D7); `tested` requires `evidenceRef`.
   */
  evidenceStatus: 'plan-only' | 'unverified' | 'tested'
  evidenceRef?: string
  capabilities: Partial<Record<CinematicFeatureId, CinematicSupport>>
  outputFrameRate?: CinematicFrameRate
}

/** Legacy GLB shapes only (model / bundled / library, rigid + skeletal). */
export const PORTABLE_GLB_PROFILE: CinematicTargetProfile = {
  profileId: 'portable-glb',
  profileVersion: 1,
  adapterVersion: 'none (legacy GLB exporter)',
  evidenceStatus: 'plan-only',
  capabilities: {
    'model-geometry': 'exact',
    'named-materials-and-textures': 'exact',
    'rigid-trs-animation': 'exact',
    'skeletal-animation': 'exact',
    'animation-library': 'exact',
    'rigid-consolidation': 'exact',
    'lod-variant': 'unsupported',
    'camera-pose-animation': 'baked',
    'camera-cuts': 'sidecar',
    'camera-lens-animation': 'sidecar',
    'orthographic-camera': 'sidecar',
    'camera-binding': 'sidecar',
    'timeline-markers': 'sidecar',
    'texture-variant-keys': 'unsupported',
    'dithered-lighting': 'unsupported',
    'grain-profile': 'unsupported',
    'glow-post-pass': 'unsupported',
    'ambient-light': 'unsupported',
    'directional-light': 'unsupported',
    'directional-camera-space': 'unsupported',
    'point-lights': 'unsupported',
    'spot-lights': 'unsupported',
    'area-lights': 'unsupported',
    fog: 'unsupported',
  },
}

/** Model-only plain import: geometry/materials survive, animation does not. */
export const PLAIN_IMPORT_PROFILE: CinematicTargetProfile = {
  profileId: 'plain-import-glb',
  profileVersion: 1,
  adapterVersion: 'none (plain GLB import)',
  evidenceStatus: 'plan-only',
  capabilities: {
    'model-geometry': 'exact',
    'named-materials-and-textures': 'exact',
  },
}

/**
 * Proposed Godot cinematic reconstruction (D3/D5). Sidecars are data until a
 * tested adapter consumes them; area emitters are never silently reduced to
 * a point light. Playback remains `unverified` until D5 probes Godot.
 */
export const PROPOSED_GODOT_CINEMATIC_PROFILE: CinematicTargetProfile = {
  profileId: 'proposed-godot-cinematic',
  profileVersion: 1,
  adapterVersion: 'proposed (D5 pending)',
  evidenceStatus: 'unverified',
  capabilities: {
    'model-geometry': 'exact',
    'named-materials-and-textures': 'exact',
    'rigid-trs-animation': 'exact',
    'skeletal-animation': 'exact',
    'animation-library': 'exact',
    'rigid-consolidation': 'exact',
    'lod-variant': 'unsupported',
    'camera-pose-animation': 'baked',
    'camera-cuts': 'sidecar',
    'camera-lens-animation': 'sidecar',
    'orthographic-camera': 'sidecar',
    'camera-binding': 'sidecar',
    'timeline-markers': 'sidecar',
    'texture-variant-keys': 'unsupported',
    'dithered-lighting': 'sidecar',
    'grain-profile': 'sidecar',
    'glow-post-pass': 'sidecar',
    'ambient-light': 'sidecar',
    'directional-light': 'sidecar',
    'directional-camera-space': 'sidecar',
    'point-lights': 'sidecar',
    'spot-lights': 'sidecar',
    'area-lights': 'unsupported',
    fog: 'sidecar',
  },
}

export interface CinematicDeclaredEffect {
  /** Stable source id for the declared effect (e.g. the future fog/light record id). */
  id: string
  feature: CinematicFeatureId
  label?: string
  detail?: string
  /** A declared effect the caller requires delivered; unsupported ⇒ error. */
  required?: boolean
}

export interface CinematicDeliveryRequest {
  /** Pinned source document. Never mutated; planning performs no writes. */
  document: ProjectDocument
  profile: CinematicTargetProfile
  /** Named sequence: clip id wins; otherwise a unique clip name. Omit for a whole-document (library) plan. */
  sequence?: { clipId?: string; clipName?: string }
  /** Features that must not be omitted when present in the source. */
  requiredFeatures?: readonly CinematicFeatureId[]
  /** Animation-library selection (stored clip ids); validated strictly, nothing silently dropped. */
  libraryClipIds?: readonly string[]
  /** Explicit model serializer profile; validated against the document when supplied. */
  modelProfile?: 'rigid' | 'skeletal'
  /** Opt-in O1 rigid consolidation request (refused for skeletal, as in exportGlb). */
  consolidateRigid?: boolean
  /** Opt-in O2 LOD request; unqualified LOD is reported excluded (D4 owns qualification). */
  includeLod?: boolean
  /** Effects not yet representable in ProjectDocument (fog banks, dynamic spot/area lights, R06/R07 + D3). */
  declaredEffects?: readonly CinematicDeclaredEffect[]
  /** Pin: when supplied and different from the computed source fingerprint, the plan is blocked. */
  sourceFingerprint?: string
  adapterVersion?: string
  exporterVersion?: string
  outputFrameRate?: CinematicFrameRate
}

export interface CinematicTimePoint {
  sourceFrame: number
  sourceSeconds: number
  outputFrame: number
  outputSeconds: number
}

export interface CinematicResolvedEvent {
  /** Stable event id: `${clipId}:${markerId}`. */
  eventId: string
  sourceId: string
  clipId: string
  name: string
  time: CinematicTimePoint
  /** Half-open ownership span [sourceFrame, spanEndFrameExclusive). */
  spanEndFrameExclusive: number
  terminalHold: boolean
}

export interface CinematicResolvedCut {
  /** Stable cut id: `${clipId}:cut:${frame}`. */
  cutId: string
  clipId: string
  cameraId: string
  time: CinematicTimePoint
}

export interface CinematicNodeBinding {
  sourceId: string
  sourceKind: 'part' | 'group'
  name: string
  runtimeName: string
  parentSourceId: string | null
  /** Root-relative export path (shared-rig carrier path for controls, else runtime-name chain). */
  exportPath: string
}

export interface CinematicClipPlan {
  /** Stable source clip id. */
  clipId: string
  name: string
  runtimeName: string | null
  endFrame: number
  loop: boolean
  duration: CinematicTimePoint
  trackNodeIds: string[]
  cameraTrackCameraIds: string[]
  markerEventIds: string[]
  library: SharedRigClipEligibility
  /** Bundled = in model-with-animations; library = selected + eligible. Empty clips are omitted. */
  disposition: 'bundled' | 'bundled+library' | 'library' | 'omitted-empty'
  selectedForLibrary: boolean
}

export interface CinematicFeatureResultEntry {
  feature: CinematicFeatureId
  required: boolean
  result: CinematicFeatureResult
  profileSupport: CinematicSupport
  emission: CinematicEmissionStatus
  sourceIds: string[]
  reason: string
  reconstruction: string
  /** Verbatim `lightingLimitations` line for native-only lighting features. */
  lightingLimitation?: string
}

export interface CinematicPlanIssue {
  code: string
  severity: 'error' | 'warning'
  message: string
  feature?: CinematicFeatureId
  clipId?: string
  nodeId?: string
  eventId?: string
}

export interface CinematicPlanLoss {
  kind: 'feature-omitted' | 'feature-error' | 'clip-omitted' | 'ineligible-library-clip' | 'lod-excluded' | 'consolidation-excluded'
  feature?: CinematicFeatureId
  clipId?: string
  message: string
}

export interface CinematicPlannedArtifact {
  artifactId: string
  kind: 'model-with-animations' | 'model-only' | 'animation-library' | 'sidecar' | 'manifest'
  destination: string
  profile: 'rigid' | 'skeletal' | null
  clipIds: string[]
  featureIds: CinematicFeatureId[]
}

export interface CinematicDeliveryPlan {
  schemaVersion: typeof CINEMATIC_DELIVERY_SCHEMA_VERSION
  kind: 'cinematic-delivery-plan'
  plannerVersion: string
  status: 'ready' | 'ready-with-losses' | 'blocked'
  ok: boolean
  /** False exactly when `ok` is false: callers must not write a blocked package. */
  readyToWrite: boolean
  header: {
    adapterVersion: string
    exporterVersion: string
    profileId: string
    profileVersion: number
    profileEvidenceStatus: CinematicTargetProfile['evidenceStatus']
    source: {
      documentId: string
      documentName: string
      documentVersion: number
      fingerprint: string
      pinnedFingerprint: string | null
      fingerprintMatches: boolean | null
    }
    conventions: {
      source: typeof CINEMATIC_SOURCE_CONVENTIONS
      export: typeof CINEMATIC_EXPORT_CONVENTIONS
      timeRoundingRule: string
      sourceFrameRate: CinematicFrameRate
      outputFrameRate: CinematicFrameRate
    }
  }
  sequence: {
    clipId: string
    clipName: string
    runtimeName: string | null
    endFrame: number
    loop: boolean
    duration: CinematicTimePoint
  } | null
  assets: {
    nodes: CinematicNodeBinding[]
    materials: { sourceId: string; name: string }[]
    cameras: { sourceId: string; name: string; projection: 'perspective' | 'orthographic' }[]
    prefabRoots: string[]
    socketGroupIds: string[]
    skinPartIds: string[]
    sharedRig: { exportNamespace: string; profile: string; rootGroupId: string } | null
    counts: {
      groups: number
      parts: number
      materials: number
      textures: number
      cameras: number
      clips: number
      /** Face-triangulated estimate (sum of max(0, vertexIds-2) per face); not a decoded-GLB count. */
      estimatedTriangles: number
    }
  }
  clips: CinematicClipPlan[]
  /** Sequence timeline events (markers of the resolved sequence clip; empty without a sequence). */
  events: CinematicResolvedEvent[]
  cuts: CinematicResolvedCut[]
  features: CinematicFeatureResultEntry[]
  artifacts: CinematicPlannedArtifact[]
  losses: CinematicPlanLoss[]
  issues: CinematicPlanIssue[]
  evidence: {
    planner: string
    /** Fingerprint of the pinned source (see {@link cinematicSourceFingerprint}). */
    sourceFingerprint: string
    /** SHA-256 of the canonical plan JSON excluding this field; editor/MCP parity witness. */
    planFingerprint: string
    playbackVerified: false
    notes: string[]
  }
  legacy: {
    legacyExportsUnchanged: true
    note: string
  }
}

export class CinematicDeliveryBlockedError extends Error {
  readonly issues: readonly CinematicPlanIssue[]
  readonly errorFeatures: readonly CinematicFeatureId[]
  constructor(plan: CinematicDeliveryPlan) {
    const errorFeatures = plan.features.filter((f) => f.result === 'error').map((f) => f.feature)
    const first = plan.issues.find((i) => i.severity === 'error')?.message
    super(
      `Cinematic delivery blocked before writes (${plan.header.profileId}): ` +
        `${errorFeatures.length > 0 ? `error feature(s) ${errorFeatures.join(', ')}` : 'plan errors'}${first !== undefined ? ` — ${first}` : ''}`,
    )
    this.name = 'CinematicDeliveryBlockedError'
    this.issues = plan.issues
    this.errorFeatures = errorFeatures
  }
}

/** Gate to run before any write: a blocked plan throws and nothing is written. */
export function assertCinematicDeliveryReady(plan: CinematicDeliveryPlan): void {
  if (!plan.ok) throw new CinematicDeliveryBlockedError(plan)
}

// ---------------------------------------------------------------------------
// Deterministic helpers (shared editor/MCP parity surface)
// ---------------------------------------------------------------------------

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
function isSafeId(id: string): boolean {
  return SAFE_ID.test(id) && !id.includes('..') && !id.startsWith('.')
}

function round6(n: number): number {
  const v = Math.round(n * 1e6) / 1e6
  return Object.is(v, -0) ? 0 : v
}

/** Canonical JSON: sorted object keys, `-0` normalised, Uint8Array summarised by digest. */
export function canonicalCinematicJson(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(Object.is(value, -0) ? 0 : value) : 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (value instanceof Uint8Array) {
    let h = 2166136261
    for (const b of value) h = Math.imul(h ^ b, 16777619) >>> 0
    return JSON.stringify({ u8Length: value.byteLength, u8Fnv1a: h.toString(16) })
  }
  if (Array.isArray(value)) return `[${value.map(canonicalCinematicJson).join(',')}]`
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const parts = Object.keys(record)
      .sort()
      .filter((k) => record[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalCinematicJson(record[k])}`)
    return `{${parts.join(',')}}`
  }
  return 'null'
}

function bytesDigest(bytes: Uint8Array): string {
  let h = 2166136261
  for (const b of bytes) h = Math.imul(h ^ b, 16777619) >>> 0
  return h.toString(16)
}

/**
 * Fingerprint of the pinned source document: SHA-256 over canonical JSON of
 * every delivery-relevant record, with texture pixels replaced by a length +
 * byte digest (pixel bytes never enter the manifest). Same module on editor
 * and MCP hosts ⇒ same fingerprint for the same document.
 */
export function cinematicSourceFingerprint(document: ProjectDocument): string {
  const snapshot = {
    id: document.id,
    name: document.name,
    version: document.version,
    groups: document.groups,
    parts: document.parts,
    materials: document.materials ?? [],
    cameras: document.cameras ?? [],
    clips: document.clips,
    sharedRig: document.sharedRig ?? null,
    skins: document.skins ?? [],
    presentation: document.presentation ?? null,
    // Typed cinematic lights (R01 `document.lights`) when the host format carries them.
    lights: (document as unknown as { lights?: unknown }).lights ?? null,
    textures: (document.textures ?? []).map((t) => ({
      id: t.id,
      ownerPartId: t.ownerPartId,
      width: t.width,
      height: t.height,
      kind: t.kind,
      sourceName: t.source?.name ?? null,
      pixelsDigest: bytesDigest(t.pixels),
      pixelsLength: t.pixels.byteLength,
    })),
  }
  return sha256HexSync(new TextEncoder().encode(canonicalCinematicJson(snapshot)))
}

/** Recompute a plan fingerprint (canonical plan minus `evidence.planFingerprint`). */
export function cinematicPlanFingerprint(plan: CinematicDeliveryPlan): string {
  const clone = structuredClone(plan) as CinematicDeliveryPlan
  clone.evidence.planFingerprint = ''
  return sha256HexSync(new TextEncoder().encode(canonicalCinematicJson(clone)))
}

function timeAt(sourceFrame: number, out: CinematicFrameRate): CinematicTimePoint {
  const outputFrame = Math.round((sourceFrame * out.numerator) / (ANIMATION_FPS * out.denominator))
  return {
    sourceFrame,
    sourceSeconds: round6(sourceFrame / ANIMATION_FPS),
    outputFrame,
    outputSeconds: round6((outputFrame * out.denominator) / out.numerator),
  }
}

// ---------------------------------------------------------------------------
// Current-exporter inventory (what exists today vs what D2/D3 must build)
// ---------------------------------------------------------------------------

const CURRENT_EMISSION: Record<CinematicFeatureId, CinematicEmissionStatus> = {
  'model-geometry': 'available',
  'named-materials-and-textures': 'available',
  'rigid-trs-animation': 'available',
  'skeletal-animation': 'available',
  'animation-library': 'available',
  'rigid-consolidation': 'available',
  'lod-variant': 'planned',
  'camera-cuts': 'planned',
  'camera-pose-animation': 'planned',
  'camera-lens-animation': 'planned',
  'orthographic-camera': 'planned',
  'camera-binding': 'planned',
  'timeline-markers': 'planned',
  'texture-variant-keys': 'planned',
  'dithered-lighting': 'planned',
  'grain-profile': 'planned',
  'glow-post-pass': 'planned',
  'ambient-light': 'planned',
  'directional-light': 'planned',
  'directional-camera-space': 'planned',
  'point-lights': 'planned',
  'spot-lights': 'planned',
  'area-lights': 'planned',
  fog: 'planned',
}

const RECONSTRUCTION: Record<CinematicFeatureId, string> = {
  'model-geometry': 'Legacy GLB model export (exportGlb); no reconstruction needed.',
  'named-materials-and-textures': 'Legacy GLB material/texture export; retain standard channels and named mappings.',
  'rigid-trs-animation': 'Legacy GLB animation channels (bundled) or animation-library tracks.',
  'skeletal-animation': 'Legacy skeletal GLB profile (skin-v1) or mesh-free skeletal library.',
  'animation-library': 'Legacy animation-library GLB; clips whose targets are registered controls only.',
  'rigid-consolidation': 'O1 opt-in projection on a clone (rigidConsolidation); destination ids survive, merged siblings keep provenance in the consolidation report.',
  'lod-variant': 'D4 must qualify LOD (lodVariant planner) and record savings; unqualified LOD is excluded, never guessed.',
  'camera-cuts': 'D2/D3 sidecar: ordered half-open cut spans naming the saved camera per span; engine sequencer binding is adapter work (D5–D7).',
  'camera-pose-animation': 'D3: bake animated camera TRS per cut span; keep lens changes separate from pose where the target lacks a channel.',
  'camera-lens-animation': 'D3: record FOV/orthoHeight per key beside the pose lane; convert cone half-angles explicitly per profile.',
  'orthographic-camera': 'D3 sidecar: record orthoHeight + near/far; do not silently convert to perspective.',
  'camera-binding': 'D3: resolve attachment/aim world poses through parent transforms before baking; record the binding ids.',
  'timeline-markers': 'D2 sidecar events: ordered (sourceFrame, eventId) list with half-open ownership and one terminal hold; runtime handlers stay in the game.',
  'texture-variant-keys': 'No GLB equivalent today; D2/D3 must bake discrete variant switches or sidecar them — never drop silently.',
  'dithered-lighting': 'Shader reconstruction sidecar: ordered coverage parameters + reference samples for the runtime renderer.',
  'grain-profile': 'Shader reconstruction sidecar: cellPx/strength/bands profile for the runtime renderer.',
  'glow-post-pass': 'Runtime post pass (bloom) recreated by the target renderer; attenuate emission before extraction per profile.',
  'ambient-light': 'Recreate in runtime scene lighting from the recorded colour/intensity.',
  'directional-light': 'Recreate in runtime scene lighting; record direction, colour and intensity, converting units per profile.',
  'directional-camera-space': 'Recreate camera-relative direction semantics in the runtime; a world-space bake must be measured, not assumed.',
  'point-lights': 'Runtime punctual lights (e.g. KHR_lights_punctual / engine lights) from recorded position/colour/intensity/range; renderer-relative intensity needs measured calibration.',
  'spot-lights': 'Runtime spot lights from recorded cone/range/intensity; a spot must keep its cone, never become a bare point.',
  'area-lights': 'No silent point fallback: a native area emitter requires a tested rectangle/area-light adapter or the plan errors/omits visibly.',
  fog: 'D3/R06 sidecar: ordered fog parameters (density model, tint, coverage levels/cell, phase offset) for shader reconstruction; a plain import must report it missing even if meshes validate.',
}

/** Sidecar destination kind per feature (grouped lighting/camera sidecars). */
const SIDECAR_KIND: Partial<Record<CinematicFeatureId, string>> = {
  'timeline-markers': 'events',
  'camera-cuts': 'camera-cuts',
  'camera-pose-animation': 'camera-cuts',
  'camera-lens-animation': 'camera-cuts',
  'orthographic-camera': 'camera-cuts',
  'camera-binding': 'camera-cuts',
  'dithered-lighting': 'lighting',
  'grain-profile': 'lighting',
  'glow-post-pass': 'lighting',
  'ambient-light': 'lighting',
  'directional-light': 'lighting',
  'directional-camera-space': 'lighting',
  'point-lights': 'lighting',
  'spot-lights': 'lighting',
  fog: 'atmosphere',
}

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

// ---------------------------------------------------------------------------
// Planner
// ---------------------------------------------------------------------------

export function planCinematicDelivery(request: CinematicDeliveryRequest): CinematicDeliveryPlan {
  if (request === null || typeof request !== 'object' || request.document === undefined || request.profile === undefined) {
    throw new TypeError('planCinematicDelivery requires { document, profile }')
  }
  const { document, profile } = request
  const issues: CinematicPlanIssue[] = []
  const losses: CinematicPlanLoss[] = []
  const issue = (code: string, severity: 'error' | 'warning', message: string, extra: Partial<CinematicPlanIssue> = {}) => {
    issues.push({ code, severity, message, ...extra })
  }

  // Profile / rate validation (programmer-facing errors block the plan).
  if (!isSafeId(profile.profileId)) issue('unsafe-profile-id', 'error', `unsafe profileId "${profile.profileId}"`)
  if (profile.evidenceStatus === 'tested' && (profile.evidenceRef === undefined || profile.evidenceRef === '')) {
    issue('untested-profile-claim', 'error', `profile "${profile.profileId}" claims tested evidence without an evidenceRef`)
  }
  const outRate = request.outputFrameRate ?? profile.outputFrameRate ?? { numerator: ANIMATION_FPS, denominator: 1 }
  const rateValid =
    Number.isSafeInteger(outRate.numerator) && outRate.numerator > 0 &&
    Number.isSafeInteger(outRate.denominator) && outRate.denominator > 0
  if (!rateValid) issue('invalid-frame-rate', 'error', `output frame rate must be positive integers, got ${outRate.numerator}/${outRate.denominator}`)
  const safeRate: CinematicFrameRate = rateValid ? outRate : { numerator: ANIMATION_FPS, denominator: 1 }

  // Pinned source.
  const fingerprint = cinematicSourceFingerprint(document)
  const pinned = request.sourceFingerprint ?? null
  const fingerprintMatches = pinned === null ? null : pinned === fingerprint
  if (fingerprintMatches === false) {
    issue('source-fingerprint-mismatch', 'error', `pinned source fingerprint ${pinned} does not match current source ${fingerprint}; re-plan against the pinned source`)
  }

  // Stable-id preconditions.
  const nodeIds = new Set<string>()
  for (const node of [...document.groups, ...document.parts]) {
    if (nodeIds.has(node.id)) issue('duplicate-node-id', 'error', `duplicate node id "${node.id}" in source; stable source-to-export map is ambiguous`, { nodeId: node.id })
    nodeIds.add(node.id)
  }
  const clipIdsAll = new Set<string>()
  for (const clip of document.clips) {
    if (clipIdsAll.has(clip.id)) issue('duplicate-clip-id', 'error', `duplicate clip id "${clip.id}" in source`, { clipId: clip.id })
    clipIdsAll.add(clip.id)
    const markerIds = new Set<string>()
    for (const marker of clip.markers ?? []) {
      if (markerIds.has(marker.id)) {
        issue('duplicate-marker-id', 'error', `clip "${clip.id}" repeats marker id "${marker.id}"; event ids would collide`, { clipId: clip.id, eventId: `${clip.id}:${marker.id}` })
      }
      markerIds.add(marker.id)
    }
    if (clip.cameraCuts !== undefined && clip.cameraCuts.length > 0) {
      try {
        validateClipCameraCuts(document, clip)
      } catch (e) {
        issue('invalid-camera-cuts', 'error', e instanceof Error ? e.message : `invalid camera cuts in clip "${clip.id}"`, { clipId: clip.id })
      }
    }
  }

  // Node runtime names + export paths (document order allocation, reused allocator).
  const allocateNodeName = createRuntimeNameAllocator('Node')
  const runtimeById = new Map<string, string>()
  for (const group of document.groups) runtimeById.set(group.id, allocateNodeName(group.name))
  for (const part of document.parts) runtimeById.set(part.id, allocateNodeName(part.name))
  const groupsById = new Map(document.groups.map((g) => [g.id, g] as const))
  const rigPathByGroup = new Map<string, string>()
  if (document.sharedRig !== undefined) {
    for (const control of document.sharedRig.controls) {
      try { rigPathByGroup.set(control.groupId, sharedRigControlPath(document.sharedRig, control.groupId)) } catch { /* reported via eligibility below */ }
    }
  }
  const exportPathFor = (nodeId: string): string => {
    const rig = rigPathByGroup.get(nodeId)
    if (rig !== undefined) return rig
    const chain: string[] = []
    let current: string | null = nodeId
    const seen = new Set<string>()
    while (current !== null && !seen.has(current)) {
      seen.add(current)
      chain.unshift(runtimeById.get(current) ?? current)
      current = groupsById.get(current)?.parentGroupId ?? null
    }
    return chain.join('/')
  }
  const nodes: CinematicNodeBinding[] = [
    ...document.groups.map((g) => ({ sourceId: g.id, sourceKind: 'group' as const, name: g.name, runtimeName: runtimeById.get(g.id) ?? g.name, parentSourceId: g.parentGroupId, exportPath: exportPathFor(g.id) })),
    ...document.parts.map((p) => ({ sourceId: p.id, sourceKind: 'part' as const, name: p.name, runtimeName: runtimeById.get(p.id) ?? p.name, parentSourceId: p.parentGroupId, exportPath: exportPathFor(p.id) })),
  ].sort((a, b) => byString(a.sourceId, b.sourceId))

  // Sequence resolution (id wins, else unique name).
  let sequenceClip: AnimationClip | null = null
  if (request.sequence !== undefined) {
    if (request.sequence.clipId !== undefined) {
      sequenceClip = document.clips.find((c) => c.id === request.sequence?.clipId) ?? null
      if (sequenceClip === null) issue('unknown-sequence', 'error', `unknown sequence clip "${request.sequence.clipId}"`)
    } else if (request.sequence.clipName !== undefined) {
      const matches = document.clips.filter((c) => c.name === request.sequence?.clipName)
      if (matches.length === 0) issue('unknown-sequence', 'error', `no clip named "${request.sequence.clipName}"`)
      else if (matches.length > 1) issue('ambiguous-sequence', 'error', `clip name "${request.sequence.clipName}" matches ${matches.length} clips (${matches.map((c) => c.id).join(', ')}); resolve by clipId`)
      else sequenceClip = matches[0]
    } else {
      issue('empty-sequence-selector', 'error', 'sequence selector supplied without clipId or clipName')
    }
  }

  // Clip eligibility (library) + runtime names, reused from sharedRigExport.
  const clipRuntimeNames = allocateDocumentClipRuntimeNames(document)
  let eligibilities: SharedRigClipEligibility[]
  try {
    eligibilities = evaluateSharedRigClipEligibilities(document)
  } catch (e) {
    eligibilities = document.clips.map((c) => ({ clipId: c.id, clipName: c.name, runtimeName: null, eligible: false, reason: 'shared-rig-changed' as const }))
    issue('clip-eligibility-failed', 'error', e instanceof Error ? e.message : 'clip eligibility evaluation failed')
  }
  const eligibilityByClip = new Map(eligibilities.map((e) => [e.clipId, e] as const))

  const librarySelection = request.libraryClipIds ?? []
  const libraryRequested = librarySelection.length > 0
  const seenLibrary = new Set<string>()
  for (const clipId of librarySelection) {
    if (seenLibrary.has(clipId)) issue('duplicate-library-clip', 'error', `animation library selection repeats clip "${clipId}"`, { clipId })
    seenLibrary.add(clipId)
    const clip = document.clips.find((c) => c.id === clipId)
    if (clip === undefined) {
      issue('unknown-library-clip', 'error', `unknown clip "${clipId}" in animation library selection`, { clipId })
      continue
    }
    const elig = eligibilityByClip.get(clipId)
    if (elig !== undefined && !elig.eligible) {
      // Strict parity with validateAnimationLibraryClipSelection: a selected
      // ineligible clip is never silently omitted from the library.
      issue('ineligible-library-clip', 'error',
        `clip "${clip.name}" ("${clipId}") cannot enter the animation library (${elig.reason ?? 'ineligible'}${elig.nodeId !== undefined ? `, node "${elig.nodeId}"` : ''})`,
        { clipId, ...(elig.nodeId !== undefined ? { nodeId: elig.nodeId } : {}) })
      losses.push({ kind: 'ineligible-library-clip', clipId, message: `clip "${clipId}" selected for the library is ineligible (${elig.reason ?? 'ineligible'})` })
    }
  }

  const eventsForClip = (clip: AnimationClip): CinematicResolvedEvent[] => {
    const markers = [...(clip.markers ?? [])].sort((a, b) => a.frame - b.frame || byString(a.id, b.id))
    return markers.map((marker, i) => ({
      eventId: `${clip.id}:${marker.id}`,
      sourceId: marker.id,
      clipId: clip.id,
      name: marker.name,
      time: timeAt(marker.frame, safeRate),
      spanEndFrameExclusive: i + 1 < markers.length ? markers[i + 1].frame : clip.endFrame,
      terminalHold: marker.frame === clip.endFrame,
    }))
  }

  const clips: CinematicClipPlan[] = document.clips.map((clip) => {
    const empty = clip.tracks.length === 0 || clip.tracks.some((t) => t.keys.length === 0)
    const elig = eligibilityByClip.get(clip.id) ?? { clipId: clip.id, clipName: clip.name, runtimeName: null, eligible: false }
    const selected = seenLibrary.has(clip.id)
    const disposition: CinematicClipPlan['disposition'] = empty
      ? 'omitted-empty'
      : selected && elig.eligible ? 'bundled+library' : 'bundled'
    if (empty) losses.push({ kind: 'clip-omitted', clipId: clip.id, message: `clip "${clip.id}" is empty and omitted from bundled/library delivery` })
    return {
      clipId: clip.id,
      name: clip.name,
      runtimeName: clipRuntimeNames.get(clip.id) ?? null,
      endFrame: clip.endFrame,
      loop: clip.loop,
      duration: timeAt(clip.endFrame, safeRate),
      trackNodeIds: clip.tracks.map((t) => t.nodeId),
      cameraTrackCameraIds: (clip.cameraTracks ?? []).map((t) => t.cameraId),
      markerEventIds: eventsForClip(clip).map((e) => e.eventId),
      library: elig,
      disposition,
      selectedForLibrary: selected,
    }
  })

  const sequenceEvents = sequenceClip === null ? [] : eventsForClip(sequenceClip)
  const sequenceCuts: CinematicResolvedCut[] = sequenceClip === null ? [] :
    [...(sequenceClip.cameraCuts ?? [])].sort((a, b) => a.frame - b.frame).map((cut) => ({
      cutId: `${sequenceClip.id}:cut:${cut.frame}`,
      clipId: sequenceClip.id,
      cameraId: cut.cameraId,
      time: timeAt(cut.frame, safeRate),
    }))

  // ---- Feature presence (source inventory) ----
  const present = new Map<CinematicFeatureId, Set<string>>()
  const addFeature = (feature: CinematicFeatureId, ids: Iterable<string>) => {
    const set = present.get(feature) ?? new Set<string>()
    for (const id of ids) set.add(id)
    present.set(feature, set)
  }
  const skinPartIds = [...new Set((document.skins ?? []).map((s) => s.partId))].sort(byString)
  const skeletalDoc = skinPartIds.length > 0 || isSkeletalSharedRig(document.sharedRig)
  const modelProfile = request.modelProfile ?? (skeletalDoc ? 'skeletal' : 'rigid')
  if (request.modelProfile !== undefined && request.modelProfile === 'skeletal' && !skeletalDoc) {
    issue('mixed-export-profile', 'error', 'skeletal model profile requested but the document declares no skin-v1 rig or skins; mixed profiles are refused (exportGlb parity)')
  }
  if (request.modelProfile === 'rigid' && skeletalDoc) {
    issue('mixed-export-profile', 'error', 'rigid model profile requested for a skeletal (skin-v1) document; export the skeletal profile or convert the rig')
  }

  if (document.parts.length > 0) addFeature('model-geometry', document.parts.map((p) => p.id))
  if ((document.materials ?? []).length > 0 || (document.textures ?? []).length > 0) {
    addFeature('named-materials-and-textures', [
      ...(document.materials ?? []).map((m) => m.id),
      ...(document.textures ?? []).map((t) => t.id),
    ])
  }
  const nonemptyClips = document.clips.filter((c) => c.tracks.length > 0)
  if (nonemptyClips.length > 0) addFeature('rigid-trs-animation', nonemptyClips.map((c) => c.id))
  if (skeletalDoc) addFeature('skeletal-animation', [...skinPartIds, ...(document.sharedRig !== undefined ? [document.sharedRig.rootGroupId] : [])])
  if (libraryRequested) addFeature('animation-library', librarySelection)
  if (request.consolidateRigid === true) {
    addFeature('rigid-consolidation', document.parts.map((p) => p.id))
    if (modelProfile === 'skeletal' || skeletalDoc) {
      issue('consolidation-skeletal', 'error', 'rigid consolidation requested for a skeletal export; refused (would drop skins, exportGlb parity)', { feature: 'rigid-consolidation' })
    }
  }
  if (request.includeLod === true) {
    addFeature('lod-variant', document.parts.map((p) => p.id))
    losses.push({ kind: 'lod-excluded', feature: 'lod-variant', message: 'LOD requested but not qualified in this plan; excluded (D4 owns qualification, familyDelivery parity)' })
  }

  const cutClipIds = document.clips.filter((c) => (c.cameraCuts ?? []).length > 0).map((c) => c.id)
  if (cutClipIds.length > 0) addFeature('camera-cuts', cutClipIds)
  const cameraTrackClips = document.clips.filter((c) => (c.cameraTracks ?? []).length > 0)
  if (cameraTrackClips.length > 0) addFeature('camera-pose-animation', cameraTrackClips.flatMap((c) => (c.cameraTracks ?? []).map((t) => t.cameraId)))
  const lensClips = document.clips.filter((c) => (c.cameraTracks ?? []).some((t) => t.keys.some((k) => k.fovDegrees !== undefined || k.orthoHeight !== undefined)))
  if (lensClips.length > 0) addFeature('camera-lens-animation', lensClips.map((c) => c.id))
  const orthoCameras = (document.cameras ?? []).filter((c) => cameraProjectionFor(c) === 'orthographic').map((c) => c.id)
  if (orthoCameras.length > 0) addFeature('orthographic-camera', orthoCameras)
  const boundCameras = (document.cameras ?? []).filter((c) => c.binding !== undefined).map((c) => c.id)
  if (boundCameras.length > 0) addFeature('camera-binding', boundCameras)
  const markerClips = document.clips.filter((c) => (c.markers ?? []).length > 0)
  if (markerClips.length > 0) addFeature('timeline-markers', markerClips.flatMap((c) => (c.markers ?? []).map((m) => `${c.id}:${m.id}`)))
  const textureKeyClips = document.clips.filter((c) => (c.textureKeys ?? []).length > 0)
  if (textureKeyClips.length > 0) addFeature('texture-variant-keys', textureKeyClips.map((c) => c.id))

  // Native-only lighting: presence mirrors lightingLimitations exactly; wording reused verbatim.
  const limitationLines = summarizeNativeOnlyLightingEffects(document)
  const limitationFor = (needle: string): string | undefined =>
    limitationLines.find((line) => line.toLowerCase().includes(needle.toLowerCase()))
  const presentation = document.presentation
  if (presentation?.ditheredLighting === true) addFeature('dithered-lighting', ['presentation:ditheredLighting'])
  if (presentation?.grain !== undefined) addFeature('grain-profile', ['presentation:grain'])
  if (presentation?.glow === true) addFeature('glow-post-pass', ['presentation:glow'])
  if (presentation?.ambient !== undefined) addFeature('ambient-light', ['presentation:ambient'])
  if (presentation?.directional !== undefined) addFeature('directional-light', ['presentation:directional'])
  if (presentation?.directionSpace === 'camera') addFeature('directional-camera-space', ['presentation:directionSpace'])
  if ((presentation?.pointLights ?? []).length > 0) addFeature('point-lights', (presentation?.pointLights ?? []).map((l) => l.id))
  // Typed cinematic lights (R01): read defensively so this planner compiles
  // and runs against documents with or without the `lights` field. Disabled
  // emitters are inventoried nowhere (they cast no light); enabled
  // point/spot/rectangular/directional records map onto the feature taxonomy,
  // with rectangular emitters kept distinct from point lights.
  const typedLights = (document as unknown as { lights?: readonly { id: string; kind: string; enabled?: boolean }[] }).lights ?? []
  for (const light of typedLights) {
    if (light.enabled === false) continue
    if (light.kind === 'point') addFeature('point-lights', [light.id])
    else if (light.kind === 'spot') addFeature('spot-lights', [light.id])
    else if (light.kind === 'rectangular') addFeature('area-lights', [light.id])
    else if (light.kind === 'directional') addFeature('directional-light', [light.id])
  }
  // Future-proof extension points (R06/R07/D3 records not yet in ProjectDocument):
  // a presentation.fog record, when a later format adds one, is inventoried here.
  const futureFog = (presentation as unknown as { fog?: unknown } | undefined)?.fog
  if (futureFog !== undefined && futureFog !== null && futureFog !== false) addFeature('fog', ['presentation:fog'])

  const implicitRequired = new Set<CinematicFeatureId>()
  if (libraryRequested) implicitRequired.add('animation-library')
  for (const effect of request.declaredEffects ?? []) {
    addFeature(effect.feature, [effect.id])
    if (effect.required === true) implicitRequired.add(effect.feature)
  }

  const requiredSet = new Set<CinematicFeatureId>([...(request.requiredFeatures ?? []), ...implicitRequired])
  for (const feature of requiredSet) {
    if (!present.has(feature)) {
      issue('required-feature-absent', 'warning', `required feature "${feature}" is not present in the source; nothing to lose`, { feature })
    }
  }

  const lightingLimitationFor = (feature: CinematicFeatureId): string | undefined => {
    switch (feature) {
      case 'dithered-lighting': return limitationFor('dithered')
      case 'grain-profile': return limitationFor('grain')
      case 'glow-post-pass': return limitationFor('glow')
      case 'ambient-light': return limitationFor('ambient')
      case 'directional-light': return limitationFor('directional light is')
      case 'directional-camera-space': return limitationFor('camera-relative')
      case 'point-lights': return limitationFor('point light')
      default: return undefined
    }
  }

  const features: CinematicFeatureResultEntry[] = [...present.entries()]
    .sort(([a], [b]) => byString(a, b))
    .map(([feature, ids]) => {
      const support = profile.capabilities[feature] ?? 'unsupported'
      const required = requiredSet.has(feature)
      const result: CinematicFeatureResult = support === 'unsupported' ? (required ? 'error' : 'omitted') : support
      const limitation = lightingLimitationFor(feature)
      const reason =
        result === 'error'
          ? `required feature "${feature}" is unsupported by profile "${profile.profileId}"; delivery blocked before writes`
          : result === 'omitted'
            ? `feature "${feature}" is unsupported by profile "${profile.profileId}" and was not required; omitted (visible loss)${limitation !== undefined ? ` — ${limitation}` : ''}`
            : support === 'sidecar'
              ? `profile "${profile.profileId}" delivers "${feature}" as sidecar data (emission ${CURRENT_EMISSION[feature]}; a sidecar is data until a tested adapter consumes it)`
              : `profile "${profile.profileId}" delivers "${feature}" as ${support} (emission ${CURRENT_EMISSION[feature]})`
      if (result === 'omitted') losses.push({ kind: 'feature-omitted', feature, message: reason })
      if (result === 'error') {
        losses.push({ kind: 'feature-error', feature, message: reason })
        issue('required-feature-unsupported', 'error', reason, { feature })
      }
      return {
        feature,
        required,
        result,
        profileSupport: support,
        emission: CURRENT_EMISSION[feature],
        sourceIds: [...ids].sort(byString),
        reason,
        reconstruction: RECONSTRUCTION[feature],
        ...(limitation !== undefined ? { lightingLimitation: limitation } : {}),
      }
    })

  // Planned artifacts (destinations follow familyDelivery conventions).
  const artifacts: CinematicPlannedArtifact[] = []
  const modelKind = nonemptyClips.length > 0 ? 'model-with-animations' : 'model-only'
  artifacts.push({
    artifactId: 'model',
    kind: modelKind,
    destination: 'models/model.glb',
    profile: modelProfile,
    clipIds: nonemptyClips.map((c) => c.id).sort(byString),
    featureIds: ['model-geometry', 'named-materials-and-textures', ...(nonemptyClips.length > 0 ? (['rigid-trs-animation'] as CinematicFeatureId[]) : [])],
  })
  if (libraryRequested) {
    artifacts.push({
      artifactId: 'library',
      kind: 'animation-library',
      destination: 'animations/library.glb',
      profile: modelProfile,
      clipIds: [...new Set(librarySelection)].sort(byString),
      featureIds: ['animation-library'],
    })
  }
  const sidecarFeatures = new Map<string, CinematicFeatureId[]>()
  for (const f of features) {
    if (f.result !== 'sidecar') continue
    const kind = SIDECAR_KIND[f.feature]
    if (kind === undefined) continue
    sidecarFeatures.set(kind, [...(sidecarFeatures.get(kind) ?? []), f.feature])
  }
  for (const kind of [...sidecarFeatures.keys()].sort(byString)) {
    const featureIds = [...sidecarFeatures.get(kind)!].sort(byString) as CinematicFeatureId[]
    artifacts.push({
      artifactId: `sidecar-${kind}`,
      kind: 'sidecar',
      destination: `cinematic/${kind}.json`,
      profile: null,
      clipIds: sequenceClip === null ? [] : [sequenceClip.id],
      featureIds,
    })
  }
  artifacts.push({
    artifactId: 'manifest',
    kind: 'manifest',
    destination: 'cinematic-manifest.json',
    profile: null,
    clipIds: [],
    featureIds: [],
  })
  artifacts.sort((a, b) => byString(a.destination, b.destination))

  losses.sort((a, b) => byString(a.kind, b.kind) || byString(a.feature ?? '', b.feature ?? '') || byString(a.clipId ?? '', b.clipId ?? '') || byString(a.message, b.message))
  const severityRank = (i: CinematicPlanIssue) => (i.severity === 'error' ? 0 : 1)
  issues.sort((a, b) => severityRank(a) - severityRank(b) || byString(a.code, b.code) || byString(a.message, b.message))

  const blocked = issues.some((i) => i.severity === 'error') || features.some((f) => f.result === 'error')
  const estimatedTriangles = document.parts.reduce(
    (sum, part) => sum + part.mesh.faces.reduce((n, f) => n + Math.max(0, f.vertexIds.length - 2), 0),
    0,
  )

  const plan: CinematicDeliveryPlan = {
    schemaVersion: CINEMATIC_DELIVERY_SCHEMA_VERSION,
    kind: 'cinematic-delivery-plan',
    plannerVersion: CINEMATIC_DELIVERY_PLANNER_VERSION,
    status: blocked ? 'blocked' : losses.length > 0 ? 'ready-with-losses' : 'ready',
    ok: !blocked,
    readyToWrite: !blocked,
    header: {
      adapterVersion: request.adapterVersion ?? profile.adapterVersion ?? 'unspecified',
      exporterVersion: request.exporterVersion ?? 'legacy-exportGlb (see evidence)',
      profileId: profile.profileId,
      profileVersion: profile.profileVersion,
      profileEvidenceStatus: profile.evidenceStatus,
      source: {
        documentId: document.id,
        documentName: document.name,
        documentVersion: document.version,
        fingerprint,
        pinnedFingerprint: pinned,
        fingerprintMatches,
      },
      conventions: {
        source: CINEMATIC_SOURCE_CONVENTIONS,
        export: CINEMATIC_EXPORT_CONVENTIONS,
        timeRoundingRule: CINEMATIC_TIME_ROUNDING_RULE,
        sourceFrameRate: { numerator: ANIMATION_FPS, denominator: 1 },
        outputFrameRate: safeRate,
      },
    },
    sequence: sequenceClip === null ? null : {
      clipId: sequenceClip.id,
      clipName: sequenceClip.name,
      runtimeName: clipRuntimeNames.get(sequenceClip.id) ?? null,
      endFrame: sequenceClip.endFrame,
      loop: sequenceClip.loop,
      duration: timeAt(sequenceClip.endFrame, safeRate),
    },
    assets: {
      nodes,
      materials: (document.materials ?? []).map((m) => ({ sourceId: m.id, name: m.name })),
      cameras: (document.cameras ?? []).map((c) => ({ sourceId: c.id, name: c.name, projection: cameraProjectionFor(c) })),
      prefabRoots: document.groups.filter((g) => g.parentGroupId === null).map((g) => g.id).sort(byString),
      socketGroupIds: document.groups.filter((g) => socketOf(g) !== null).map((g) => g.id).sort(byString),
      skinPartIds,
      sharedRig: document.sharedRig === undefined ? null : {
        exportNamespace: document.sharedRig.exportNamespace,
        profile: document.sharedRig.profile ?? 'rigid-v1',
        rootGroupId: document.sharedRig.rootGroupId,
      },
      counts: {
        groups: document.groups.length,
        parts: document.parts.length,
        materials: (document.materials ?? []).length,
        textures: (document.textures ?? []).length,
        cameras: (document.cameras ?? []).length,
        clips: document.clips.length,
        estimatedTriangles,
      },
    },
    clips,
    events: sequenceEvents,
    cuts: sequenceCuts,
    features,
    artifacts,
    losses,
    issues,
    evidence: {
      planner: CINEMATIC_DELIVERY_PLANNER_VERSION,
      sourceFingerprint: fingerprint,
      planFingerprint: '',
      playbackVerified: false,
      notes: [
        'Planning is read-only: no writes, no bytes produced, source document never mutated.',
        'A sidecar is data until a tested adapter consumes it; engine reconstruction is distinguished from file portability in each feature entry.',
        'Host availability cannot be inferred from this plan; playback evidence belongs to the D5–D7 probes.',
        'Legacy GLB exports (exportGlb modes/profiles) are unchanged by opting into this plan.',
      ],
    },
    legacy: {
      legacyExportsUnchanged: true,
      note: 'Opt-in manifest only; existing model/model-with-animations/animation-library bytes and lightingLimitations extras are untouched.',
    },
  }
  plan.evidence.planFingerprint = cinematicPlanFingerprint(plan)
  return plan
}
