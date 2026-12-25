/**
 * I3 qualification gate (`lowpoly-modler-5pss.7.4`): fully dressed dithered
 * sequence and semantic specialist workflow on a clean I0 synthetic clone.
 *
 * Mode: HEADLESS / synthetic fixture only. No live editor capture, render job,
 * contact sheet, snapshot, export or GPU probe is requested or produced.
 * `api.renderScene`, `api.exportScene` and `api.saveProject` are replaced by
 * throwing guards in every session; every report records `renderCalls: 0` and
 * `filesCreated: 0`. Named-host GPU/native capture parity (C-R12-3), live
 * viewport playback (1.3.1), particle GPU depth (3.23), contact-AO GPU
 * (3.26), sky background consumer (3.29) and near-plane derivation (3.30,
 * referred to as 4.30 in the I3 task note) are explicitly UNAVAILABLE with
 * reasons — never silent passes. Shot-analysis wire registration (4.6.1) is
 * PASS with live-API parity asserted below.
 *
 * Published evidence: docs/planning/2026-12-24-cinematics/evidence/7.4.md.
 */
import * as THREE from 'three'
import { describe, expect, it } from 'vitest'

import { resolveClipTracks, sampleClipPose } from './animationPose'
import {
  CINEMATIC_FIXTURE_CLIP_ID,
  CINEMATIC_PERFORMANCE_BUDGETS,
  cinematicOutputSampleCount,
  cinematicRelayMaterialId,
  countCinematicStaticCosts,
  createCinematicFixtureDocument,
  createCinematicOutputClocks,
  createCinematicStoryboard,
  type CinematicBeat,
} from './cinematicFixture'
import {
  patchProjectPresentation,
  validateProjectDocument,
  type LocalFogVolumesConfig as DocumentLocalFogVolumesConfig,
  type OrderedFogRecord,
  type ProjectDocument,
  type Vec3,
} from './document'
import { LIGHT_EVALUATION_PROPERTY_DESCRIPTORS, evaluateClipLightRig } from './lightEvaluation'
import { createPropertyRegistry, resolvePropertyTracks, samplePropertyTracks } from './propertyLanes'
import { EditorSession } from './session'
import { documentTypedLights } from './typedLights'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { deriveSceneClipRange } from '../export/shotResolution'
import { INSPECTION_QUERY_ALLOWED_FIELDS, type EditCommand } from '../scripting/editDsl'
import { createLiveEditorApi, type LiveEditorApi } from '../scripting/liveEditorApi'
import {
  applyOrderedFogAtSurfacePoint,
  evaluateOrderedFogRay,
  orderedFogUniformTileMeanCoverage,
  resolveOrderedFog,
} from '../viewport/orderedFog'
import {
  buildLocalFogLampContext,
  evaluateLocalFogRay,
  resolveLocalFogPlan,
} from '../viewport/localFogVolumes'
import {
  computeContactAOField,
  MERGED_CONTACT_AO_PROPERTY_REGISTRY,
  resolveContactAO,
} from '../viewport/contactAO'
import {
  evaluateSeededParticlePool,
  resolveSeededParticlePlan,
} from '../viewport/seededParticles'
import {
  applyArtProfileInverse,
  planArtProfile,
  summarizeArtProfile,
} from '../viewport/artProfiles'
import { DocumentScene } from '../viewport/sceneObjects'
import {
  spotShadowLampFromLocal,
  createSpotShadowAtlas,
  renderSpotShadowDepth,
  resolveSpotShadowPlan,
  shadowFlagsFromEvaluatedRig,
  spotShadowVisibilityForPlan,
  boxSpotShadowTriangles,
  type SpotShadowCaster,
} from '../viewport/spotShadow'
import { evaluateTypedLocalLight, resolveTypedLights } from '../viewport/typedLightShading'

import {
  planBeatContactSheets,
  formatBeatContactSheetsManifest,
  type BeatContactSheetDispatch,
} from '../scripting/beatContactSheets'
import {
  CINEMATIC_ROLE_CAPABILITIES,
  assertCinematicRoleAuthorization,
  routeCinematicFindings,
  toFindingRoutingHandoffRows,
  type CinematicSurfaceDetailRequest,
} from '../scripting/cinematicFindingRouting'
import {
  CINEMATIC_PLAN_MAX_COMMANDS,
  cinematicDigest,
  getCinematicOperation,
  listCinematicOperations,
  reconcileCinematicPlanOutcome,
  validateCinematicCommandExpansion,
  type CinematicPlan,
  type CinematicPlanRequestInput,
} from '../scripting/cinematicPlanner'
import { presentationForClass, runDiagnosticsExposure, type DiagnosticEventRow } from '../scripting/diagnosticsExposure'
import { analyzeShotRange, type ShotAnalysisReport } from '../scripting/shotAnalysis'
import {
  analyzeVisualReviewEvidence,
  assertVisualReviewEvidenceFresh,
  type VisualReviewEvidenceReport,
  type VisualReviewPixelFrame,
  type VisualReviewVisibilityEvidence,
  type VisualReviewVisibilityTarget,
} from '../scripting/visualReviewEvidence'
import {
  DEFAULT_THIN_STRIP_THRESHOLD_PX,
  measureFragileSurfaceDiagnostics,
} from '../scripting/fragileSurfaceDiagnostics'
import {
  SURVEY_CORRIDOR_REVISION,
  SURVEY_CORRIDOR_THIN_STRIP_THRESHOLD_PX,
  countSurveyCorridorTriangles,
  createSurveyCorridorFixture,
  measureSurveyCorridorRoute,
  sampleSurveyCorridorStations,
  surveyLampFrontFaceId,
  SURVEY_CORRIDOR_PART_IDS,
  type SurveyCorridorFixture,
} from './surveyCorridor'


/* ------------------------------------------------------------------ */
/* Pins and host limitation matrix                                     */
/* ------------------------------------------------------------------ */

const CLIP_ID = CINEMATIC_FIXTURE_CLIP_ID
const SEED = 0x4a10c1e
const SPOT_ID = 'lamp-i3-survey-spot'
const RIG_ID = 'rig-i3-pullback'
const POD_ID = 'grp-craft-pod'
const FOREGROUND_ID = 'cin-foreground-main'
const SHOT_WIDE_CAMERA = { x: 85, y: 55, z: 285 }
const PIN_FRAMES = [239, 240, 360, 816] as const
const RELAY_MATERIAL_IDS = Array.from({ length: 9 }, (_, i) => cinematicRelayMaterialId(i + 1))
const STORYBOARD_BEATS: readonly CinematicBeat[] = createCinematicStoryboard()
const BEAT_REVIEW = STORYBOARD_BEATS.map((beat) => ({
  id: beat.id,
  startFrame: beat.startFrame24,
  endFrameExclusive: beat.endFrame24Exclusive,
  label: beat.name,
}))
const PULLBACK_CAMERA_ID = 'shot-pullback'
const CUTS_24 = [
  { frame: 0, cameraId: 'shot-wide' },
  { frame: 72, cameraId: 'shot-side-entry' },
  { frame: 144, cameraId: 'shot-chase' },
  { frame: 240, cameraId: 'shot-scan' },
  { frame: 456, cameraId: 'shot-relay' },
  { frame: 528, cameraId: 'shot-eye' },
  { frame: 600, cameraId: PULLBACK_CAMERA_ID },
  { frame: 744, cameraId: 'shot-wide' },
] as const
const CUE_MARKERS = [
  { id: 'cue-amber-start', name: 'Amber relay startup', frame: 456 },
  { id: 'cue-eye-wake', name: 'Core awakens', frame: 528 },
  { id: 'cue-pullback', name: 'Pull away', frame: 600 },
  { id: 'cue-final-hold', name: 'Final hold', frame: 744 },
  { id: 'cue-nav-check', name: 'Unrelated navigation cue', frame: 288 },
] as const

/**
 * Host quality / parity matrix. Named-host GPU/parity rows are explicit
 * UNAVAILABLE with the blocking bead or probe requirement; no host pixel claim
 * is inferred from TypeScript tests. The 4.6.1 wire-registration row is PASS
 * from the registered query and live-API parity tests. C-R12-3 gates any
 * dressed-sequence cross-host claim.
 */
const HOST_QUALITY_MATRIX = [
  {
    capability: 'C-R12-3 named-host GPU/native capture parity (R12 enabled/disabled differencing @239/240/360/816)',
    status: 'UNAVAILABLE',
    reason: 'No named host GPU or native capture probe exists in this headless run; headless CPU/DocumentScene differencing is not a host pixel comparison.',
    requiredProbe: 'Named host probe executing enabled/disabled differencing against headless pin frames 239/240/360/816',
  },
  {
    capability: 'Dressed-sequence cross-host quality and deterministic seek matrix',
    status: 'UNAVAILABLE',
    reason: 'Blocked by C-R12-3; only same-host deterministic headless seek parity is measured here.',
    requiredProbe: 'Named-host quality matrix (hardware, build, backend, quality, resolution, warmup, sample size)',
  },
  {
    capability: '16.7 ms @ 1280x720 GPU frame budget / missed frames / draw calls',
    status: 'UNAVAILABLE',
    reason: 'Headless Node has no WebGL context or RAF presentation clock; CPU/headless costs are reported beside the target as target-not-claim.',
    requiredProbe: 'Pinned desktop/GPU run with median/p95 frame time and dropped-frame counter',
  },
  {
    capability: '1.3.1 live viewport property-overlay playback',
    status: 'UNAVAILABLE',
    reason: 'Bead lowpoly-modler-5pss.1.3.1 OPEN (C-R12-2); headless DocumentScene sync/applyPose is used instead, never called a live viewport.',
    requiredProbe: 'Live viewport playback sampling clip property overlays',
  },
  {
    capability: '3.23 particle GPU depth target (half-res opaque depth FBO)',
    status: 'UNAVAILABLE',
    reason: 'Bead lowpoly-modler-5pss.3.23 OPEN; CPU raycast depth provider only.',
    requiredProbe: 'Host half-res depth FBO parity with CPU provider',
  },
  {
    capability: '3.26 contact-AO GPU depth/normal targets and shader parity',
    status: 'UNAVAILABLE',
    reason: 'Bead lowpoly-modler-5pss.3.26 OPEN; CPU contact-AO field reference only.',
    requiredProbe: 'CONTACT_AO_GLSL compile + CPU/GPU pixel parity at default 8x4',
  },
  {
    capability: '3.29 sky background pass (orderedFogBackground consumer)',
    status: 'UNAVAILABLE',
    reason: 'Bead lowpoly-modler-5pss.3.29 OPEN; flat setClearColor cannot consume per-pixel ordered sky fog. Default backgroundPolicy "clear" only.',
    requiredProbe: 'Empty-depth fullscreen/background pass consuming orderedFogBackground',
  },
  {
    capability: '3.30 (task note 4.30) deriveSceneClipRange near/far for subject-relative rigs',
    status: 'UNAVAILABLE',
    reason: 'Bead lowpoly-modler-5pss.3.30 headless near/far fixed (aim-distance cap when bounds straddle the eye); named-host GPU/native capture parity remains UNAVAILABLE.',
    requiredProbe: 'Named-host GPU/native capture parity for rig-near-plane framing',
  },
  {
    capability: '4.6.1 shot-analysis wire registration',
    status: 'PASS',
    reason: 'Bead lowpoly-modler-5pss.4.6.1 registration landed: editDsl validator/allowed-fields/types, liveEditorApi dispatch with live revision provider and error mapping, scene-tools.schema.json def+oneOf, Rust reference intent/meta/counts 51->52, fixtures, and src/scripting/shotAnalysisDsl.test.ts live-API parity.',
    requiredProbe: 'Registered end-to-end; no host GPU probe required.',
  },
] as const

/* ------------------------------------------------------------------ */
/* Deterministic helpers                                               */
/* ------------------------------------------------------------------ */

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function randomSeekFrames(endFrame: number, count: number, seed = SEED): number[] {
  const rng = mulberry32(seed)
  return Array.from({ length: count }, () => Math.floor(rng() * (endFrame + 1)))
}

function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[rank]!
}

function measureCpu(label: string, fn: () => unknown, warmup: number, samples: number) {
  for (let i = 0; i < warmup; i += 1) fn()
  const times: number[] = []
  for (let i = 0; i < samples; i += 1) {
    const start = performance.now()
    fn()
    times.push(performance.now() - start)
  }
  return {
    label,
    samples,
    warmup,
    medianMs: Math.round(percentile(times, 50) * 1000) / 1000,
    p95Ms: Math.round(percentile(times, 95) * 1000) / 1000,
    minMs: Math.round(Math.min(...times) * 1000) / 1000,
    maxMs: Math.round(Math.max(...times) * 1000) / 1000,
  }
}

function clipOf(document: ProjectDocument) {
  const clip = document.clips.find((candidate) => candidate.id === CLIP_ID)
  if (clip === undefined) throw new Error(`fixture clip ${CLIP_ID} missing`)
  return clip
}

function nodeOf(document: ProjectDocument, nodeId: string) {
  const node =
    document.groups.find((g) => g.id === nodeId) ?? document.parts.find((p) => p.id === nodeId)
  if (node === undefined) throw new Error(`node ${nodeId} missing`)
  return node
}

function worldPositionAt(document: ProjectDocument, nodeId: string, frame?: number): Vec3 {
  const poses = frame === undefined
    ? undefined
    : sampleClipPose(resolveClipTracks(document, clipOf(document)), frame)
  const e = createNodeWorldMatrix(nodeOf(document, nodeId), document, poses).elements
  return { x: e[12]!, y: e[13]!, z: e[14]! }
}

function worldBox(document: ProjectDocument, partId: string) {
  const pos = new THREE.Vector3()
  const quat = new THREE.Quaternion()
  const scale = new THREE.Vector3()
  createNodeWorldMatrix(nodeOf(document, partId), document).decompose(pos, quat, scale)
  return {
    centre: { x: pos.x, y: pos.y, z: pos.z },
    half: { x: Math.abs(scale.x) / 2, y: Math.abs(scale.y) / 2, z: Math.abs(scale.z) / 2 },
    quat: { x: quat.x, y: quat.y, z: quat.z, w: quat.w },
  }
}

function panelFragment(document: ProjectDocument, partId: string) {
  const pos = new THREE.Vector3()
  const quat = new THREE.Quaternion()
  const scale = new THREE.Vector3()
  createNodeWorldMatrix(nodeOf(document, partId), document).decompose(pos, quat, scale)
  const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(quat)
  return {
    position: [pos.x, pos.y, pos.z] as [number, number, number],
    normal: [normal.x, normal.y, normal.z] as [number, number, number],
  }
}

function castersFor(document: ProjectDocument, partIds: readonly string[]): SpotShadowCaster[] {
  return partIds.map((partId) => {
    const box = worldBox(document, partId)
    return {
      id: partId,
      triangles: boxSpotShadowTriangles(
        [box.centre.x, box.centre.y, box.centre.z],
        [box.half.x, box.half.y, box.half.z],
        box.quat,
      ),
    }
  })
}

/** Composed built-in + light + fog + cinematic + local-fog + particle + AO registry. */
const MERGED_REGISTRY = createPropertyRegistry(
  LIGHT_EVALUATION_PROPERTY_DESCRIPTORS,
  MERGED_CONTACT_AO_PROPERTY_REGISTRY,
)

function sampledValue(document: ProjectDocument, frame: number, kind: string, targetId: string, property: string): unknown {
  const lightIds = new Set(documentTypedLights(document).map((lamp) => lamp.id))
  const tracks = resolvePropertyTracks(document, clipOf(document), {
    registry: MERGED_REGISTRY,
    targetExists: (candidateKind, id) => candidateKind === 'light' && lightIds.has(id),
  })
  const overlay = samplePropertyTracks(tracks, frame)
  const entry = overlay.values.find(
    (value) => value.targetKind === kind && value.targetId === targetId && value.property === property,
  )
  if (entry !== undefined) return entry.value
  if (kind === 'material') {
    return (document.materials?.find((m) => m.id === targetId) as Record<string, unknown> | undefined)?.[property]
  }
  if (kind === 'project') return (document.presentation as Record<string, unknown> | undefined)?.[property]
  return undefined
}

function numberAt(document: ProjectDocument, frame: number, kind: string, targetId: string, property: string): number {
  const value = sampledValue(document, frame, kind, targetId, property)
  if (typeof value !== 'number') throw new Error(`expected numeric ${property} on ${targetId} at ${frame}`)
  return value
}

const rigAt = (document: ProjectDocument, frame: number) =>
  evaluateClipLightRig(document, clipOf(document), frame, { registry: MERGED_REGISTRY })

function spotEntry(document: ProjectDocument, frame: number) {
  const entry = rigAt(document, frame).lights.find((lamp) => lamp.id === SPOT_ID)
  if (entry === undefined) throw new Error(`spot ${SPOT_ID} missing at frame ${frame}`)
  return entry
}

function resolvedFogAt(document: ProjectDocument, frame: number) {
  const record = document.presentation?.orderedFog as OrderedFogRecord | null | undefined
  const density = numberAt(document, frame, 'project', 'project', 'fogDensity')
  const fog = resolveOrderedFog(record ? { ...record, density } : null)
  if (fog === null) throw new Error('expected resolved ordered fog')
  return fog
}

function localFogPlanAt(document: ProjectDocument, frame: number) {
  const resolved = resolveTypedLights(rigAt(document, frame).worldRecords)
  const { plan, report } = resolveLocalFogPlan(document.presentation?.localFogVolumes ?? null, resolved.locals)
  if (plan === null) throw new Error(`expected local fog plan at frame ${frame}`)
  return { plan, report, resolved }
}

function rgbSum(c: { diffuse: readonly number[]; specular: readonly number[] }): number {
  return [...c.diffuse, ...c.specular].reduce((sum, v) => sum + v, 0)
}

function panelReliefRatio(document: ProjectDocument, frame: number): number {
  const slot = resolveTypedLights(rigAt(document, frame).worldRecords).locals.find((l) => l.id === SPOT_ID)!
  const material = document.materials?.find((m) => m.id === 'mat-panel-albedo')!
  const linear = new THREE.Color().setRGB(128 / 255, 134 / 255, 142 / 255, THREE.SRGBColorSpace)
  const energy = (partId: string) => {
    const frag = panelFragment(document, partId)
    const c = evaluateTypedLocalLight(slot, frag, {
      metallic: material.metallic ?? 0,
      roughness: material.roughness ?? 1,
      baseColor: [linear.r, linear.g, linear.b],
    })
    return rgbSum(c)
  }
  const flat = energy('cin-panel-flat')
  const angled = energy('cin-panel-angled')
  return Math.max(flat, angled) / Math.min(flat, angled)
}

function partUniforms(scene: DocumentScene, partId: string): THREE.ShaderMaterial {
  const obj = scene.getPartObject(partId)
  if (obj === undefined) throw new Error(`part ${partId} missing from DocumentScene`)
  return obj.materials[0] as THREE.ShaderMaterial
}

function resolvedCueDigest(document: ProjectDocument): string {
  const clip = clipOf(document)
  return cinematicDigest({
    endFrame: clip.endFrame,
    markers: (clip.markers ?? []).map((m) => [m.id, m.frame]),
    cuts: (clip.cameraCuts ?? []).map((c) => [c.frame, c.cameraId]),
    propertyTracks: (clip.propertyTracks ?? []).map((t) => [
      t.targetKind, t.targetId, t.property, t.keys.map((k) => [k.frame, k.value]),
    ]),
    cameraRigs: (document.cameraRigs ?? []).map((r) => [r.id, r.startFrame, r.endFrame]),
    lights: (document.lights ?? []).map((l) => [l.id, l.intensity, l.parentNodeId, l.shadowEnabled]),
  })
}

/* ------------------------------------------------------------------ */
/* Clean-clone I3 construction                                         */
/* ------------------------------------------------------------------ */

/** Clean cloned I0 dressed fixture + M05 cuts, cue markers and pullback camera. */
function createI3Scaffold(): ProjectDocument {
  const doc = structuredClone(createCinematicFixtureDocument('dressed'))
  doc.cameras = [
    ...(doc.cameras ?? []),
    {
      id: PULLBACK_CAMERA_ID,
      name: 'Pull away (before final hold)',
      position: { x: 70, y: 50, z: 260 },
      target: { x: 0, y: 28, z: 50 },
      projection: 'perspective',
      fovDegrees: 42,
    },
  ]
  const clip = clipOf(doc)
  clip.cameraCuts = CUTS_24.map((cut) => ({ ...cut }))
  clip.markers = [...(clip.markers ?? []), ...CUE_MARKERS.map((marker) => ({ ...marker }))]
  return doc
}

/**
 * R11 retro-industrial profile applied verbatim, then only fixture-scale
 * distances / volume placement / dust emitter placement rescaled from the
 * profile's ~40 m bay to the I0 ~250 m machine (R12 precedent).
 */
const I3_ORDERED_FOG = {
  density: 0.005,
  heightDensity: 0.002,
  clearDistance: 30,
  farDistance: 280,
  levels: 4,
  orderedStrength: 0.9,
  cellPx: 2,
  anchor: 'screen' as const,
  tint: [118, 118, 112] as const,
  scattering: 1,
  referenceHeight: 0,
  heightScale: 3.5,
  backgroundPolicy: 'clear' as const,
}

function i3LocalFog(): DocumentLocalFogVolumesConfig {
  return {
    tier: 'analytic',
    maxSamplesPerRay: 0,
    levels: 4,
    orderedStrength: 0.9,
    volumes: [
      {
        id: 'i3-mist-near', kind: 'sphere',
        center: { x: 20, y: 45, z: 235 }, radius: 30,
        density: 0.01, softness: 0, noiseAmount: 0,
        tint: [118, 118, 112], scattering: 0.5,
      },
      {
        id: 'i3-mist-far', kind: 'sphere',
        center: { x: 8, y: 30, z: 90 }, radius: 24,
        density: 0.008, softness: 0, noiseAmount: 0,
        tint: [118, 118, 112], scattering: 0.4,
      },
      {
        id: 'i3-shaft', kind: 'cone',
        lightId: SPOT_ID, density: 0.03, softness: 0, noiseAmount: 0, scattering: 1,
      },
    ],
  }
}

function i3SeededParticles() {
  return {
    maxLiveParticles: 160,
    levels: 4,
    orderedStrength: 0.9,
    emitters: [
      {
        id: 'bay-dust', preset: 'dust' as const, shape: 'sphere' as const, radius: 28,
        position: { x: 20, y: 45, z: 235 }, spawnRate: 12, lifetimeSeconds: 5,
        peakAlpha: 0.3, softDistance: 0, seed: 4201,
      },
      {
        id: 'vent-haze', preset: 'haze' as const,
        position: { x: 8, y: 30, z: 90 }, spawnRate: 6, lifetimeSeconds: 4,
        peakAlpha: 0.18, softDistance: 0, emissiveIntensity: 1.2,
        tint: [255, 190, 120] as [number, number, number], seed: 4202,
      },
    ],
  }
}

/** Guarded headless session: no render, export or save can be invoked. */
function setupSession(document: ProjectDocument): {
  session: EditorSession
  api: LiveEditorApi
  stamp: { revision: number; generation: string }
  renderCalls: () => number
} {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({ session })
  if (api.planCinematic === undefined || api.executeCinematicPlan === undefined) {
    throw new Error('live editor cinematic plan API unavailable')
  }
  let renderCalls = 0
  const guard = (name: string) => {
    renderCalls += 1
    throw new Error(`unauthorized ${name} call during headless I3 qualification`)
  }
  api.renderScene = (() => guard('renderScene')) as typeof api.renderScene
  api.exportScene = (() => guard('exportScene')) as typeof api.exportScene
  api.saveProject = (() => guard('saveProject')) as typeof api.saveProject
  const stamp = api.getInspectionStamp!()
  return { session, api, stamp, renderCalls: () => renderCalls }
}

interface LedgerEntry {
  readonly phase: string
  readonly label: string
  readonly operation: string
  readonly role: string
  readonly requests: number
  readonly expandedCommands: number
  readonly elapsedMs: number
  readonly revision: number
}

interface QualificationRun {
  readonly seed: ProjectDocument
  readonly document: ProjectDocument
  readonly profilePlan: ReturnType<typeof planArtProfile>
  readonly profileDocument: ProjectDocument
  readonly corridor: SurveyCorridorFixture
  readonly corridorRoute: ReturnType<typeof measureSurveyCorridorRoute>
  readonly session: EditorSession
  readonly api: LiveEditorApi
  readonly ledger: LedgerEntry[]
  readonly acceptedCommands: readonly (readonly EditCommand[])[]
  readonly snapshots: readonly string[]
  readonly randomSeeks: readonly number[]
  readonly cueDigest: string
  readonly coverage: {
    readonly storyboardBeats: number
    readonly outputSamples24: number
    readonly outputSamples60: number
    readonly staticCosts: ReturnType<typeof countCinematicStaticCosts>
    readonly artProfile: ReturnType<typeof summarizeArtProfile>
    readonly a6: ShotAnalysisReport['coverage']
    readonly a6Verdict: ShotAnalysisReport['verdict']
    readonly a6Findings: readonly string[]
    readonly a7: ReturnType<typeof planBeatContactSheets>['coverage']
    readonly a7Dispatch: BeatContactSheetDispatch
    readonly a8: VisualReviewEvidenceReport['coverage']
    readonly a8Status: VisualReviewEvidenceReport['status']
    readonly a8Findings: readonly string[]
    readonly a8CapabilityMatrix: VisualReviewEvidenceReport['capabilityMatrix']
    readonly a8Continuity: VisualReviewEvidenceReport['continuity']
    readonly a9Routes: number
    readonly a9Coverage: ReturnType<typeof routeCinematicFindings>['coverage']
  }
  readonly renderCalls: number
  readonly filesCreated: number
}

function recipeRequest(
  stamp: { generation: string },
  revision: number,
  operation: string,
  role: string,
  params: Record<string, unknown>,
  extra: Partial<CinematicPlanRequestInput> = {},
): CinematicPlanRequestInput {
  return {
    generation: stamp.generation,
    revision,
    sequenceId: CLIP_ID,
    operation,
    role,
    params,
    ...extra,
  }
}

function applyRecipe(
  ctx: { session: EditorSession; api: LiveEditorApi; stamp: { generation: string } },
  ledger: LedgerEntry[],
  snapshots: string[],
  phase: string,
  label: string,
  operation: string,
  role: string,
  params: Record<string, unknown>,
  extra: Partial<CinematicPlanRequestInput> = {},
): { plan: CinematicPlan; commands: readonly EditCommand[] } {
  const start = performance.now()
  const beforeRevision = ctx.session.revision
  const definition = getCinematicOperation(operation)
  expect(definition.authorizedRoles, `${operation} authorizes ${role}`).toContain(role)
  const planned = ctx.api.planCinematic!(recipeRequest(ctx.stamp, beforeRevision, operation, role, params, extra))
  expect(planned.ok, `${label}: ${planned.message}`).toBe(true)
  const plan = planned.plan!
  expect(plan.status, `${label}: ${plan.diff.conflicts.map((c) => c.message).join(' | ')}`).toBe('ready')
  expect(plan.commands.length).toBeGreaterThan(0)
  expect(plan.commands.length).toBeLessThanOrEqual(CINEMATIC_PLAN_MAX_COMMANDS)
  expect(validateCinematicCommandExpansion(plan.commands, definition, plan)).toEqual([])
  expect(reconcileCinematicPlanOutcome(ctx.session.committedDocument, plan, beforeRevision).status).toBe('not-applied')
  const executed = ctx.api.executeCinematicPlan!({ handle: plan.handle, digest: plan.digest, role })
  expect(executed.ok, `${label}: ${executed.message ?? ''}`).toBe(true)
  expect(ctx.session.revision).toBe(beforeRevision + 1)
  expect(ctx.session.undoDepth).toBe(ctx.session.revision)
  expect(reconcileCinematicPlanOutcome(ctx.session.committedDocument, plan, ctx.session.revision).status).toBe('applied')
  snapshots.push(JSON.stringify(ctx.session.committedDocument))
  ledger.push({
    phase, label, operation, role, requests: 2,
    expandedCommands: plan.commands.length,
    elapsedMs: performance.now() - start,
    revision: ctx.session.revision,
  })
  return { plan, commands: plan.commands }
}

function applyLowLevel(
  ctx: { session: EditorSession; api: LiveEditorApi },
  ledger: LedgerEntry[],
  snapshots: string[],
  phase: string,
  label: string,
  role: string,
  commands: readonly EditCommand[],
): void {
  const start = performance.now()
  const beforeRevision = ctx.session.revision
  const result = ctx.api.execute({
    dslVersion: 1, baseRevision: beforeRevision, label, commands: [...commands],
  })
  expect(result.ok, `${label}: ${JSON.stringify(result)}`).toBe(true)
  expect(ctx.session.revision).toBe(beforeRevision + 1)
  expect(ctx.session.undoDepth).toBe(ctx.session.revision)
  snapshots.push(JSON.stringify(ctx.session.committedDocument))
  ledger.push({
    phase, label, operation: `native:${commands.map((c) => c.type).join('+')}`, role,
    requests: 1, expandedCommands: commands.length,
    elapsedMs: performance.now() - start, revision: ctx.session.revision,
  })
}

/** Structured `review_model` visibility checks (plain data, zero renderer calls). */
function syntheticVisibilityEvidence(revision: number): VisualReviewVisibilityEvidence {
  const w = 64
  const h = 64
  const size = w * h
  const target = (
    id: string, silhouettePixels: number, visiblePixels: number,
    status: 'visible' | 'partial' | 'unmeasurable', digest: string,
  ): VisualReviewVisibilityTarget => ({
    id,
    visiblePixels,
    silhouettePixels,
    visibilityRatio: silhouettePixels > 0 ? visiblePixels / silhouettePixels : null,
    approximate: false,
    status,
    composition: {
      status: status === 'unmeasurable' ? 'unmeasurable' : 'measured',
      occupiedFrameFraction: silhouettePixels / size,
      visibleFrameFraction: visiblePixels / size,
      visibleFraction: silhouettePixels > 0 ? visiblePixels / silhouettePixels : null,
      silhouettePixels,
      visiblePixels,
      silhouetteMaskDigest: digest,
      visibleMaskDigest: status === 'unmeasurable' ? null : digest,
      contrast: status === 'unmeasurable'
        ? { status: 'unmeasured' as const, meanAbsoluteDelta: null, reason: 'zero-silhouette' }
        : { status: 'measured' as const, meanAbsoluteDelta: 0.38, edgeSamples: 32, unknownBackgroundEdges: 0 },
      flags: [],
      clipping: { clipped: false, edges: [] },
    },
  })
  return {
    requested: true,
    sampleWidth: w,
    sampleHeight: h,
    distinctViews: 2,
    posePasses: 2,
    checks: [
      {
        index: 0, cameraId: 'shot-wide', clipId: CLIP_ID, frame: 0,
        sampleWidth: w, sampleHeight: h, maskEvidence: 'present', compositionAvailable: true,
        targets: [
          target(FOREGROUND_ID, 260, 240, 'partial', '0000000000000001'),
          target('cin-machine-hull', 320, 0, 'unmeasurable', '0000000000000000'),
        ],
      },
      {
        index: 1, cameraId: 'shot-scan', clipId: CLIP_ID, frame: 240,
        sampleWidth: w, sampleHeight: h, maskEvidence: 'present', compositionAvailable: true,
        targets: [
          target('cin-panel-flat', 480, 420, 'partial', '1111111111111111'),
          target('cin-panel-angled', 460, 390, 'partial', '2222222222222222'),
          target('cin-relay-05-lamp', 900, 880, 'visible', '3333333333333333'),
        ],
      },
    ],
    caveats: [`pinned-revision-${revision}`],
  }
}

/**
 * 16x16 synthetic RGBA frames with a 4x4 Bayer dither phase shift. Each full
 * 4x4 tile preserves its mean luminance while raw pixels shift, so A8's tile
 * averaging distinguishes an ordered pattern from exposure pumping.
 */
function syntheticDitherFrames(): readonly VisualReviewPixelFrame[] {
  const w = 16
  const h = 16
  const bayer = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5]
  const allBlack = new Uint8Array(w * h * 4)
  for (let i = 0; i < w * h; i += 1) allBlack[i * 4 + 3] = 255
  const maskFull = new Uint8Array(w * h).fill(1)
  const darkFrame = new Uint8Array(w * h * 4)
  for (let i = 0; i < w * h; i += 1) {
    darkFrame[i * 4] = 14
    darkFrame[i * 4 + 1] = 15
    darkFrame[i * 4 + 2] = 17
    darkFrame[i * 4 + 3] = 255
  }
  const dither = (phase: number): Uint8Array => {
    const rgba = new Uint8Array(w * h * 4)
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const i = y * w + x
        const level = bayer[(y % 4) * 4 + ((x + phase) % 4)]! / 15
        const value = Math.round(18 + level * 72)
        rgba[i * 4] = value
        rgba[i * 4 + 1] = value
        rgba[i * 4 + 2] = value
        rgba[i * 4 + 3] = 255
      }
    }
    return rgba
  }
  return [
    {
      frameId: 'i3-dark-pre-roll', clipId: CLIP_ID, frame: 239, cameraId: 'shot-wide',
      width: w, height: h, rgba: allBlack, knownBackground: true,
      targetMasks: { [FOREGROUND_ID]: { silhouette: maskFull, visible: maskFull } },
    },
    {
      frameId: 'i3-lit-panel', clipId: CLIP_ID, frame: 240, cameraId: 'shot-scan',
      width: w, height: h, rgba: darkFrame, knownBackground: true,
      targetMasks: { 'cin-panel-flat': { silhouette: maskFull, visible: maskFull } },
    },
    {
      frameId: 'i3-seek-a', clipId: CLIP_ID, frame: 600, cameraId: PULLBACK_CAMERA_ID,
      poseKey: 'i3-fixed-pullback', acquisition: 'seek',
      width: w, height: h, rgba: dither(0), knownBackground: true,
      targetMasks: { 'cin-panel-flat': { silhouette: maskFull, visible: maskFull } },
    },
    {
      frameId: 'i3-seek-b', clipId: CLIP_ID, frame: 600, cameraId: PULLBACK_CAMERA_ID,
      poseKey: 'i3-fixed-pullback', acquisition: 'seek',
      width: w, height: h, rgba: dither(1), knownBackground: true,
      targetMasks: { 'cin-panel-flat': { silhouette: maskFull, visible: maskFull } },
    },
    {
      frameId: 'i3-hold-a', clipId: CLIP_ID, frame: 816, cameraId: 'shot-wide',
      poseKey: 'i3-final-hold', acquisition: 'hold',
      width: w, height: h, rgba: dither(2), knownBackground: true,
      targetMasks: { 'cin-machine-hull': { silhouette: maskFull, visible: maskFull } },
    },
    {
      frameId: 'i3-hold-b', clipId: CLIP_ID, frame: 816, cameraId: 'shot-wide',
      poseKey: 'i3-final-hold', acquisition: 'hold',
      width: w, height: h, rgba: dither(3), knownBackground: true,
      targetMasks: { 'cin-machine-hull': { silhouette: maskFull, visible: maskFull } },
    },
  ]
}

function buildQualifiedRun(): QualificationRun {
  const seed = createCinematicFixtureDocument('dressed')
  const scaffold = createI3Scaffold()
  const ctx = setupSession(scaffold)
  const { session, api, stamp } = ctx
  const ledger: LedgerEntry[] = []
  const snapshots: string[] = [JSON.stringify(scaffold)]
  const acceptedCommands: EditCommand[][] = []

  // Phase 1: R11 retro-industrial profile applied verbatim, then fixture-scale
  // fog/volume/dust rescale (one undoable EditorSession.apply step).
  const profilePlan = planArtProfile(session.document, 'retro-industrial')
  expect(profilePlan.ok).toBe(true)
  expect(profilePlan.nextDocument).not.toBeNull()
  const profileDocument = profilePlan.nextDocument!
  const appliedProfile = session.apply((doc) => {
    const plan = planArtProfile(doc, 'retro-industrial')
    if (!plan.ok || plan.nextDocument === null) throw new Error('retro-industrial profile refused')
    return patchProjectPresentation(plan.nextDocument, {
      orderedFog: { ...I3_ORDERED_FOG },
      localFogVolumes: i3LocalFog(),
      seededParticles: i3SeededParticles(),
    })
  }, 'I3 R11 retro-industrial profile + fixture rescale')
  expect(appliedProfile).toBe(true)
  snapshots.push(JSON.stringify(session.committedDocument))
  ledger.push({
    phase: 'profile', label: 'retro-industrial profile + fixture-scale fog/dust',
    operation: 'planArtProfile(set-presentation)', role: 'sequence-director',
    requests: 1, expandedCommands: 1, elapsedMs: 0, revision: session.revision,
  })

  // Phase 2: semantic specialist authoring (A4/A5 recipes, one undo each).
  const record = (result: { commands: readonly EditCommand[] }) => acceptedCommands.push([...result.commands])
  record(applyRecipe(ctx, ledger, snapshots, 'animated-blockout', 'craft flight path',
    'create-flight-path', 'animation', {
      subjectNodeId: 'grp-craft',
      points: [
        { x: 62, y: 36, z: 168 }, { x: 28, y: 33, z: 118 },
        { x: 18, y: 32, z: 92 }, { x: -4, y: 30, z: 84 },
      ],
      durationSeconds: 10, facingAxis: '+z', velocityMode: 'reverse-thrust', reverseThrustSeconds: 2,
    }, { nodeIds: ['grp-craft'] }))

  record(applyRecipe(ctx, ledger, snapshots, 'lighting-test', 'moving survey spotlight',
    'attach-spotlight', 'sequence-director', {
      lampId: SPOT_ID, allowCreate: true, socketNodeId: POD_ID,
      aimTargetNodeId: 'cin-panel-flat', localPosition: { x: 0, y: 0, z: 1.3 },
      innerAngleDegrees: 12, outerAngleDegrees: 35, rangeMeters: 120,
      peakIntensity: 3, cueFrame: 240, rampFrames: 0, sampleFrames: [240, 360, 744],
    }, { nodeIds: [POD_ID, 'cin-panel-flat'], range: { startFrame: 0, endFrame: 816 } }))

  // Enable the R08 shadow atlas on the authored lamp (independent effect flag).
  const shadowPatch: readonly EditCommand[] = [
    { type: 'patch-lamp', lampId: SPOT_ID, shadowEnabled: true, shadowWeight: 1 },
  ]
  applyLowLevel(ctx, ledger, snapshots, 'lighting-test', 'R08 shadow atlas enable',
    'sequence-director', shadowPatch)
  acceptedCommands.push([...shadowPatch])

  record(applyRecipe(ctx, ledger, snapshots, 'lighting-test', 'dormant eye wake',
    'animate-material-property', 'sequence-director', {
      channel: 'emissiveStrength',
      values: [
        { frame: 0, value: 0 }, { frame: 528, value: 0 }, { frame: 600, value: 0.9 },
        { frame: 624, value: 1.15 }, { frame: 660, value: 1 }, { frame: 816, value: 1 },
      ],
    }, { nodeIds: ['cin-eye-core'] }))

  record(applyRecipe(ctx, ledger, snapshots, 'lighting-test', 'nine relay stagger & hold',
    'create-light-flicker', 'sequence-director', {
      channel: 'emissiveStrength', startFrame: 456, staggerFrames: 6, durationFrames: 4,
      seed: SEED, onValue: 1, offValue: 0, finalState: 'on',
    }, { nodeIds: Array.from({ length: 9 }, (_, i) => `cin-relay-${String(i + 1).padStart(2, '0')}-lamp`) }))

  record(applyRecipe(ctx, ledger, snapshots, 'lighting-test', 'ordered fog density cue',
    'animate-atmosphere', 'sequence-director', {
      scope: 'project', authorizeProjectSingleton: true, profile: 'retro-density',
      values: [
        { frame: 0, value: 0 }, { frame: 239, value: 0 },
        { frame: 600, value: 0.005 }, { frame: 816, value: 0.005 },
      ],
    }))

  record(applyRecipe(ctx, ledger, snapshots, 'camera-visible-detailing', 'pullback camera rig',
    'bind-camera-to-subject', 'cinematographer', {
      cameraId: PULLBACK_CAMERA_ID, subjectNodeId: 'grp-craft', profile: 'chase',
      offsetSpace: 'subject-local', offset: { x: 6, y: 4, z: -18 },
      lens: { kind: 'fixed', fovDegrees: 42 },
      blendInterval: { startFrame: 600, endFrame: 744 },
      pullbackCameraId: 'shot-wide', sampleFrames: [600, 672, 744], rigId: RIG_ID,
    }, { nodeIds: ['grp-craft'], range: { startFrame: 600, endFrame: 744 } }))

  // Phase 3: G8 modular mechanical corridor dressing (disjoint ids/groups/
  // materials/textures). The corridor's own "project-atlas" texture record
  // must be merged with its faces, or validation reports dangling references.
  const corridor = createSurveyCorridorFixture({ variant: 'repaired' })
  expect(corridor.document.textures.map((t) => t.id)).toContain('project-atlas')
  expect(validateProjectDocument(corridor.document)).toEqual([])
  const merged = session.apply((doc) => {
    return {
      ...doc,
      groups: [...doc.groups, ...corridor.document.groups],
      parts: [...doc.parts, ...corridor.document.parts],
      materials: [...(doc.materials ?? []), ...(corridor.document.materials ?? [])],
      cameras: [...(doc.cameras ?? []), ...(corridor.document.cameras ?? [])],
      textures: [...doc.textures, ...corridor.document.textures],
    }
  }, 'I3 G8 modular corridor dressing + F-I3-1 local-fog enable cue')
  expect(merged).toBe(true)
  snapshots.push(JSON.stringify(session.committedDocument))
  ledger.push({
    phase: 'dressing', label: 'G8 corridor (47 parts, 2 groups) + F-I3-1 local-fog enable cue',
    operation: 'native:add-corridor-dressing', role: 'geometry',
    requests: 1, expandedCommands: 1, elapsedMs: 0, revision: session.revision,
  })

  // Phase 4: independent review (A6 library + registered 4.6.1 wire path; A7/A8/A9 library).
  const qrev = session.revision
  const qdoc = session.committedDocument
  const a6 = analyzeShotRange(qdoc, {
    baseRevision: qrev, clipId: CLIP_ID, source: { kind: 'sequence' },
    subjectIds: ['grp-craft', 'cin-panel-flat'],
    width: 256, height: 256, maxSamples: 48, beats: BEAT_REVIEW,
  }, { currentRevision: () => qrev })
  ledger.push({
    phase: 'independent-review', label: 'A6 sampled shot analysis',
    operation: 'shot-analysis(library)', role: 'reviewer',
    requests: 1, expandedCommands: 0, elapsedMs: 0, revision: qrev,
  })
  const a7 = planBeatContactSheets(qdoc, {
    baseRevision: qrev, clipId: CLIP_ID, subjectIds: ['grp-craft', 'cin-panel-flat'],
    beats: BEAT_REVIEW, width: 256, height: 256, maxSamples: 48,
    cellsPerBeat: 2, requestImages: false,
  }, { currentRevision: () => qrev })
  expect(formatBeatContactSheetsManifest(a7)).toContain('beat-contact-sheets')
  ledger.push({
    phase: 'independent-review', label: 'A7 beat contact sheet manifest',
    operation: 'beat-contact-sheets(library)', role: 'reviewer',
    requests: 1, expandedCommands: 0, elapsedMs: 0, revision: qrev,
  })
  const a8 = analyzeVisualReviewEvidence({
    baseRevision: qrev,
    visibility: syntheticVisibilityEvidence(qrev),
    frames: syntheticDitherFrames(),
    poseGroups: [
      { poseKey: 'i3-fixed-pullback', frameIds: ['i3-seek-a', 'i3-seek-b'], kind: 'seek-repeat', targetIds: ['cin-panel-flat'] },
      { poseKey: 'i3-final-hold', frameIds: ['i3-hold-a', 'i3-hold-b'], kind: 'stationary-hold', targetIds: ['cin-machine-hull'] },
    ],
    requestImages: true,
    labels: { 'i3-dark-pre-roll': 'pre-beam darkness', 'i3-lit-panel': 'lit panel detail' },
  }, { currentRevision: () => qrev })
  assertVisualReviewEvidenceFresh(a8)
  ledger.push({
    phase: 'independent-review', label: 'A8 visual review evidence',
    operation: 'visual-review-evidence(library)', role: 'reviewer',
    requests: 1, expandedCommands: 0, elapsedMs: 0, revision: qrev,
  })
  const corridorRoute = measureSurveyCorridorRoute(corridor)
  const a9 = routeCinematicFindings({
    baseRevision: qrev,
    generation: stamp.generation,
    requestingRole: 'sequence-director',
    seed: SEED,
    clearanceM: 0.02,
    projectedBudget: { width: 512, height: 288, minVisiblePx: 0.5, maxTargetParts: 8, maxProposals: 16 },
    shotRegions: [
      {
        shotKey: 'shot-relay', cameraId: 'shot-relay', clipId: CLIP_ID,
        visiblePartIds: ['cin-relay-05-lamp', 'cin-panel-flat'],
      },
      {
        shotKey: 'shot-wide', cameraId: 'shot-wide', clipId: CLIP_ID,
        visiblePartIds: [FOREGROUND_ID, 'cin-machine-hull'],
      },
    ],
    events: [{
      id: 'subpixel-thin-strip|cin-relay-05-lamp|face-0|shot-relay',
      key: 'subpixel-thin-strip|cin-relay-05-lamp|face-0|shot-relay',
      source: 'fragile-surface', class: 'subpixel-thin-strip', severity: 'risk', severityRank: 2,
      defectClaim: false, candidate: true,
      partIds: ['cin-relay-05-lamp'], faceIds: ['cin-relay-05-lamp-face-0'],
      cameraId: 'shot-relay', shotKey: 'shot-relay', textureId: null,
      clipId: CLIP_ID, sampleKind: 'clip', firstFrame: 456, worstFrame: 456, lastFrame: 816,
      observedFrames: [456, 600, 744, 816], observedCount: 4,
      witnessPoint: { x: 0, y: 0, z: 0 }, detail: 'clipped relay strip in close shot',
      measurements: { min: { minCrossSectionWidthPx: 0.6 }, max: { minCrossSectionWidthPx: 2.8 }, atWorst: { minCrossSectionWidthPx: 0.6 } },
      thresholdPx: 2, thresholdNdc: null, intentional: false, intentionalReason: null,
      annotationId: null, presentation: presentationForClass('subpixel-thin-strip'),
    }],
  }, { expectedRevision: qrev })
  ledger.push({
    phase: 'independent-review', label: 'A9 finding routing handoff',
    operation: 'generate-surface-details(proposal-only)', role: 'geometry/surface',
    requests: 1, expandedCommands: 0, elapsedMs: 0, revision: qrev,
  })

  return {
    seed,
    document: qdoc,
    profilePlan,
    profileDocument,
    corridor,
    corridorRoute,
    session,
    api,
    ledger,
    acceptedCommands: acceptedCommands.map((commands) => [...commands]),
    snapshots,
    randomSeeks: randomSeekFrames(clipOf(qdoc).endFrame, 32),
    cueDigest: resolvedCueDigest(qdoc),
    coverage: {
      storyboardBeats: createCinematicStoryboard().length,
      outputSamples24: createCinematicOutputClocks()[0]!.sampleCount,
      outputSamples60: createCinematicOutputClocks()[1]!.sampleCount,
      staticCosts: countCinematicStaticCosts(qdoc),
      artProfile: summarizeArtProfile(qdoc),
      a6: a6.coverage,
      a6Verdict: a6.verdict,
      a6Findings: a6.findings.map((f) => f.kind),
      a7: a7.coverage,
      a7Dispatch: a7.dispatch,
      a8: a8.coverage,
      a8Status: a8.status,
      a8Findings: a8.findings.map((f) => f.code),
      a8CapabilityMatrix: a8.capabilityMatrix,
      a8Continuity: a8.continuity,
      a9Routes: a9.routes.length,
      a9Coverage: a9.coverage,
    },
    renderCalls: ctx.renderCalls(),
    filesCreated: a7.dispatch.filesCreated + a8.filesCreated,
  }
}

let cachedRun: QualificationRun | undefined
const qualifiedRun = (): QualificationRun => (cachedRun ??= buildQualifiedRun())

function seekSnapshot(document: ProjectDocument, frame: number) {
  const entry = spotEntry(document, frame)
  const poses = sampleClipPose(resolveClipTracks(document, clipOf(document)), frame)
  const fog = resolvedFogAt(document, frame)
  const fgCentre = worldPositionAt(document, FOREGROUND_ID)
  const fgFog = applyOrderedFogAtSurfacePoint({
    sceneRgb: [16 / 255, 17 / 255, 18 / 255],
    alpha: 1,
    fog,
    camera: SHOT_WIDE_CAMERA,
    surfaceWorldPosition: fgCentre,
    threshold: 0.5,
  })
  return {
    socket: entry.worldPosition,
    direction: entry.direction,
    intensity: entry.effectiveIntensity,
    craft: poses.get('grp-craft')?.position ?? null,
    relays: RELAY_MATERIAL_IDS.map((id) => numberAt(document, frame, 'material', id, 'emissiveStrength')),
    eye: numberAt(document, frame, 'material', 'mat-eye-core', 'emissiveStrength'),
    fogDensity: fog.density,
    fogCoverage: fgFog.coverage,
    fogRgb: fgFog.rgb,
  }
}

function a9ClippedStripRequest(
  revision: number,
  generation: string,
  events: readonly DiagnosticEventRow[],
): CinematicSurfaceDetailRequest {
  return {
    baseRevision: revision,
    generation,
    requestingRole: 'sequence-director',
    operation: 'generate-surface-details',
    seed: SEED,
    clearanceM: 0.02,
    projectedBudget: { width: 512, height: 288, minVisiblePx: 2, maxTargetParts: 8, maxProposals: 16 },
    shotRegions: [
      {
        shotKey: 'station-01', cameraId: 'survey-cam',
        visiblePartIds: [SURVEY_CORRIDOR_PART_IDS.lampStrip, SURVEY_CORRIDOR_PART_IDS.lampCasing],
      },
      {
        shotKey: 'station-02', cameraId: 'survey-cam',
        visiblePartIds: [SURVEY_CORRIDOR_PART_IDS.lampStrip, SURVEY_CORRIDOR_PART_IDS.lampCasing],
      },
    ],
    events: [...events],
  }
}

/* ------------------------------------------------------------------ */
/* Suite                                                               */
/* ------------------------------------------------------------------ */

describe('I3 fully dressed dithered sequence (clean I0 clone + R11 + G8)', () => {
  it('publishes clean-clone provenance, R11 profile verbatim, I0 static caps and G8 modular dressing', () => {
    const run = qualifiedRun()
    expect(run.seed).toEqual(createCinematicFixtureDocument('dressed'))
    expect(validateProjectDocument(run.document)).toEqual([])
    expect(validateProjectDocument(run.corridor.document)).toEqual([])

    // R11 retro-industrial profile applied verbatim before fixture rescale.
    expect(run.profilePlan.ok).toBe(true)
    expect(run.profilePlan.profileId).toBe('retro-industrial')
    const patch = run.profilePlan.patch!
    const profileFog = patch.orderedFog as { levels?: number; tint?: readonly number[] } | null
    expect(profileFog?.levels).toBe(4)
    expect([...(profileFog?.tint ?? [])]).toEqual([118, 118, 112])
    expect((patch.cinematicTone as { bands: number }).bands).toBe(5)
    expect((patch.contactAO as { bakeEnabled: boolean }).bakeEnabled).toBe(true)
    expect((patch.seededParticles as { emitters: readonly { id: string }[] }).emitters.map((e) => e.id))
      .toEqual(['bay-dust', 'vent-haze'])
    expect(run.document.presentation?.orderedFog).toMatchObject({
      levels: 4, cellPx: 2, orderedStrength: 0.9, tint: [118, 118, 112],
      backgroundPolicy: 'clear', clearDistance: 30, farDistance: 280,
    })
    expect(run.document.presentation?.localFogVolumes?.volumes?.map((v) => v.id))
      .toEqual(['i3-mist-near', 'i3-mist-far', 'i3-shaft'])
    expect(run.document.presentation?.seededParticles?.emitters?.map((e) => e.id))
      .toEqual(['bay-dust', 'vent-haze'])
    const art = run.coverage.artProfile
    expect(art.legacy).toBe(false)
    const activePasses = art.passes.filter((p) => p.active).map((p) => p.pass)
    expect(activePasses).toContain('ordered-fog')
    expect(activePasses).toContain('seeded-particles')
    expect(activePasses).toContain('contact-ao')
    expect(activePasses).toContain('local-fog')
    expect(activePasses).toContain('cinematic-tone')

    // Static costs vs I0 budget caps (130 parts including 47 G8 corridor parts).
    const costs = run.coverage.staticCosts
    expect(costs.partCount).toBe(83 + 47)
    expect(costs.partCount).toBeLessThanOrEqual(CINEMATIC_PERFORMANCE_BUDGETS.geometryCaps.maxParts)
    expect(costs.triangleCount).toBeLessThanOrEqual(CINEMATIC_PERFORMANCE_BUDGETS.geometryCaps.maxTriangles)
    expect(costs.textureCount).toBeLessThanOrEqual(CINEMATIC_PERFORMANCE_BUDGETS.geometryCaps.maxTextures)
    expect(countSurveyCorridorTriangles(run.corridor.document).total).toBe(844)

    // G8 modular corridor route measurements (both sizes, all stations inspected).
    expect(run.corridorRoute.coverage.inspectedSamples).toBe(10)
    expect(run.corridorRoute.coverage.unknownSamples).toBe(0)
    expect(run.corridorRoute.sizes[0]!.minVisibleLampWidthPx).toBeCloseTo(1.366, 3)
    expect(run.corridorRoute.sizes[1]!.minVisibleLampWidthPx).toBeCloseTo(3.415, 3)
    expect(run.corridorRoute.thresholdCrossings.map((c) => c.stationId))
      .toEqual(['station-01', 'station-02'])
    expect(sampleSurveyCorridorStations(run.corridor)).toHaveLength(5)
  })

  it('executes the semantic specialist workflow with one undo per transaction and zero render jobs', () => {
    const run = qualifiedRun()
    const writeEntries = run.ledger.filter((e) => e.expandedCommands > 0)
    expect(writeEntries.map((e) => e.phase)).toEqual([
      'profile', 'animated-blockout', 'lighting-test', 'lighting-test',
      'lighting-test', 'lighting-test', 'lighting-test',
      'camera-visible-detailing', 'dressing',
    ])
    expect(run.session.revision).toBe(9)
    expect(run.session.undoDepth).toBe(9)
    expect(run.renderCalls).toBe(0)
    expect(run.filesCreated).toBe(0)
    expect(run.coverage.a7Dispatch.renderCallsIssued).toBe(0)
    expect(run.coverage.a7Dispatch.requested).toBe(false)
    expect(run.coverage.a8CapabilityMatrix.find((row) => row.name === 'gpuPixelParity')?.status)
      .toBe('UNAVAILABLE')
    expect(run.coverage.a8CapabilityMatrix.find((row) => row.name === 'rendererAvailable')?.status)
      .toBe('AVAILABLE')
    expect(CINEMATIC_ROLE_CAPABILITIES['sequence-director'].readOnly).toBe(true)
    expect(CINEMATIC_ROLE_CAPABILITIES['reviewer'].readOnly).toBe(true)
    expect(CINEMATIC_ROLE_CAPABILITIES.geometry.authoring).toBe(true)
    expect(CINEMATIC_ROLE_CAPABILITIES.surface.authoring).toBe(true)

    // One undo / one redo per accepted transaction on an independent replay
    // session: first the R11 profile pure patch (1 undo), then the 7 native
    // DSL batches (7 undos); the G8 corridor pure patch is the 9th undo in
    // run.session (revision 9, undoDepth 9).
    const replay = new EditorSession(createI3Scaffold())
    const replayApi = createLiveEditorApi({ session: replay })
    expect(replay.apply((doc) => {
      const plan = planArtProfile(doc, 'retro-industrial')
      if (!plan.ok || plan.nextDocument === null) throw new Error('profile refused')
      return patchProjectPresentation(plan.nextDocument, {
        orderedFog: { ...I3_ORDERED_FOG },
        localFogVolumes: i3LocalFog(),
        seededParticles: i3SeededParticles(),
      })
    }, 'replay R11 profile')).toBe(true)
    const states = [JSON.stringify(replay.committedDocument)]
    expect(states[0]).toBe(run.snapshots[1])
    for (const commands of run.acceptedCommands) {
      const applied = replayApi.execute({
        dslVersion: 1, baseRevision: replay.revision, commands: [...commands],
      })
      expect(applied.ok).toBe(true)
      states.push(JSON.stringify(replay.committedDocument))
    }
    const nativeCount = run.acceptedCommands.length
    expect(nativeCount).toBe(7)
    expect(replay.undoDepth).toBe(8)
    expect(states[nativeCount]).toBe(run.snapshots[8])
    for (let step = 0; step < nativeCount; step += 1) {
      expect(replay.undo()).toBe(true)
      expect(JSON.stringify(replay.committedDocument)).toBe(states[nativeCount - 1 - step])
    }
    expect(replay.undo()).toBe(true)
    expect(JSON.stringify(replay.committedDocument)).toBe(JSON.stringify(createI3Scaffold()))
    expect(replay.canUndo).toBe(false)
    for (let step = 0; step <= nativeCount; step += 1) {
      expect(replay.redo()).toBe(true)
      expect(JSON.stringify(replay.committedDocument)).toBe(states[step])
    }
  })

  it('keeps dark pre-roll, moving hotspot, panel relief, rib shadow and steady amber hold', () => {
    const run = qualifiedRun()
    const doc = run.document
    for (const frame of [0, PIN_FRAMES[0]]) {
      expect(spotEntry(doc, frame).effectiveIntensity).toBe(0)
      expect(numberAt(doc, frame, 'project', 'project', 'fogDensity')).toBe(0)
      expect(numberAt(doc, frame, 'material', 'mat-eye-core', 'emissiveStrength')).toBe(0)
      for (const id of RELAY_MATERIAL_IDS) {
        expect(numberAt(doc, frame, 'material', id, 'emissiveStrength')).toBe(0)
      }
      const flat = panelFragment(doc, 'cin-panel-flat')
      expect(rgbSum(evaluateTypedLocalLight(
        resolveTypedLights(rigAt(doc, frame).worldRecords).locals.find((l) => l.id === SPOT_ID)!,
        flat,
      ))).toBe(0)
    }
    // Spot ignites at 240; same-albedo flat vs angled panels differ in relief.
    expect(spotEntry(doc, PIN_FRAMES[1]).effectiveIntensity).toBe(3)
    // A5 dynamic-aim spot yields the 1.2231x same-albedo panel relief pin
    // (A10 CPU reference); preserved on the fully dressed I3 sequence.
    expect(panelReliefRatio(doc, PIN_FRAMES[1])).toBeGreaterThan(1.2)

    // Moving searchlight with A5 aim-to-target tracking (cpu-reference):
    // the socket travels with the pod while the beam axis stays locked on
    // cin-panel-flat at each sample (< 1 degree off the socket-to-aim vector).
    const aimFragment = panelFragment(doc, 'cin-panel-flat')
    for (const frame of [240, 300, 360]) {
      const entry = spotEntry(doc, frame)
      const socket = new THREE.Vector3(entry.worldPosition!.x, entry.worldPosition!.y, entry.worldPosition!.z)
      const dir = new THREE.Vector3(entry.direction!.x, entry.direction!.y, entry.direction!.z).normalize()
      const toPanel = new THREE.Vector3(...aimFragment.position).sub(socket).normalize()
      expect(dir.dot(toPanel)).toBeGreaterThan(Math.cos(Math.PI / 180))
      const slot = resolveTypedLights(rigAt(doc, frame).worldRecords).locals.find((l) => l.id === SPOT_ID)!
      expect(rgbSum(evaluateTypedLocalLight(slot, aimFragment))).toBeGreaterThan(0)
    }
    // A4 flight-path constraint spans [0,240]; the pod (and parented socket)
    // travels > 5 m across the powered flight and rests thereafter.
    expect(Math.hypot(
      spotEntry(doc, 240).worldPosition!.x - spotEntry(doc, 0).worldPosition!.x,
      spotEntry(doc, 240).worldPosition!.y - spotEntry(doc, 0).worldPosition!.y,
      spotEntry(doc, 240).worldPosition!.z - spotEntry(doc, 0).worldPosition!.z,
    )).toBeGreaterThan(5)

    // Beam terminates on stepped-bow step-04 via R08 shadow atlas
    // (R12 rib-aim control: aim at step-04 on a clone of the I3 dressed doc).
    const ribControl = new EditorSession(structuredClone(doc))
    const ribApi = createLiveEditorApi({ session: ribControl })
    expect(ribApi.execute({
      dslVersion: 1, baseRevision: 0, label: 'I3 R08 rib-aim control',
      commands: [{ type: 'patch-lamp', lampId: SPOT_ID, aimTargetNodeId: 'cin-stepped-bow-step-04' }],
    }).ok).toBe(true)
    const ribDoc = ribControl.committedDocument
    const resolved = resolveTypedLights(rigAt(ribDoc, 360).worldRecords)
    const { plan } = resolveSpotShadowPlan(resolved.locals, shadowFlagsFromEvaluatedRig(rigAt(ribDoc, 360)), { atlasSize: 128 })
    expect(plan).not.toBeNull()
    const atlas = createSpotShadowAtlas(128)
    renderSpotShadowDepth(atlas, plan!.lamp, castersFor(ribDoc, [1, 2, 3, 4].map((i) => `cin-stepped-bow-step-0${i}`)))
    const entry = spotEntry(ribDoc, 360)
    const socket = entry.worldPosition!
    const dir = entry.direction!
    const step4 = worldBox(ribDoc, 'cin-stepped-bow-step-04')
    const tOcc = (58 - socket.z) / dir.z
    const occluded: [number, number, number] = [socket.x + dir.x * tOcc, socket.y + dir.y * tOcc, 58]
    const litFace: [number, number, number] = [step4.centre.x, step4.centre.y, step4.centre.z + step4.half.z]
    expect(spotShadowVisibilityForPlan(atlas, plan!, { position: occluded, normal: [0, 0, 1] }).visibility).toBeLessThan(0.35)
    expect(spotShadowVisibilityForPlan(atlas, plan!, { position: litFace, normal: [0, 0, 1] }).visibility).toBeGreaterThan(0.8)

    // Delayed awakening and steady amber / nine-relay hold at terminal pin.
    expect(numberAt(doc, 527, 'material', 'mat-eye-core', 'emissiveStrength')).toBe(0)
    expect(numberAt(doc, 600, 'material', 'mat-eye-core', 'emissiveStrength')).toBeCloseTo(0.9, 6)
    expect(numberAt(doc, 816, 'material', 'mat-amber-emissive', 'emissiveStrength')).toBe(1)
    for (const id of RELAY_MATERIAL_IDS) {
      expect(numberAt(doc, 815, 'material', id, 'emissiveStrength')).toBe(1)
      expect(numberAt(doc, 816, 'material', id, 'emissiveStrength')).toBe(1)
    }
  })

  it('preserves foreground separation through ordered mist, local banks and shaft', () => {
    const run = qualifiedRun()
    const doc = run.document
    const fog = resolvedFogAt(doc, 816)
    expect(fog.levels).toBe(4)
    expect(fog.backgroundPolicy).toBe('clear')
    expect(numberAt(doc, 816, 'project', 'project', 'fogDensity')).toBeCloseTo(0.005, 6)
    const fgCentre = worldPositionAt(doc, FOREGROUND_ID)
    const hullPoint = { x: 0, y: 28, z: 58 }
    const fgScene: [number, number, number] = [16 / 255, 17 / 255, 18 / 255]
    const fg = applyOrderedFogAtSurfacePoint({
      sceneRgb: fgScene, alpha: 1, fog, camera: SHOT_WIDE_CAMERA,
      surfaceWorldPosition: fgCentre, threshold: 0.5,
    })
    const hull = applyOrderedFogAtSurfacePoint({
      sceneRgb: fgScene, alpha: 1, fog, camera: SHOT_WIDE_CAMERA,
      surfaceWorldPosition: hullPoint, threshold: 0.5,
    })
    expect(fg.continuousCoverage).toBeGreaterThan(0)
    expect(fg.coverage).toBeLessThan(hull.coverage)
    expect(fg.coverage).toBeLessThan(0.65)
    expect(fg.transmittance).toBeGreaterThan(0.35)
    const fogLum = (118 + 118 + 112) / 3 / 255
    expect((fg.rgb[0] + fg.rgb[1] + fg.rgb[2]) / 3).toBeLessThan(fogLum * 0.85)

    // Local mist bank clipped at depth; lamp-bound shaft gated by R08 atlas.
    const { plan } = localFogPlanAt(doc, 816)
    expect(plan.volumes.map((v) => v.id)).toEqual(['i3-mist-near', 'i3-mist-far', 'i3-shaft'])
    const toFg = new THREE.Vector3(fgCentre.x - SHOT_WIDE_CAMERA.x, fgCentre.y - SHOT_WIDE_CAMERA.y, fgCentre.z - SHOT_WIDE_CAMERA.z)
    const depth = toFg.length()
    const dirN = toFg.clone().normalize()
    const local = evaluateLocalFogRay({
      plan,
      camera: SHOT_WIDE_CAMERA,
      direction: { x: dirN.x, y: dirN.y, z: dirN.z },
      depth,
    })
    expect(local.segments.find((s) => s.volumeId === 'i3-mist-near')!.end).toBeLessThanOrEqual(depth + 1e-6)
    expect(local.transmittance).toBeGreaterThan(0.3)
    expect(local.transmittance).toBeLessThan(1)

    // R12 rib-termination control on a clone: A5's dynamic-aim lamp tracks
    // the flat panel by design, so aim at step-04 to test the R08-gated
    // shaft occlusion against the stepped ribs at frame 360.
    const ribControl = new EditorSession(structuredClone(doc))
    const ribApi = createLiveEditorApi({ session: ribControl })
    const aimPatch = ribApi.execute({
      dslVersion: 1, baseRevision: 0,
      label: 'I3 R12 rib-aim control',
      commands: [{ type: 'patch-lamp', lampId: SPOT_ID, aimTargetNodeId: 'cin-stepped-bow-step-04' }],
    })
    expect(aimPatch.ok, JSON.stringify(aimPatch)).toBe(true)
    const ribDoc = ribControl.committedDocument
    const rig = rigAt(ribDoc, 360)
    const slot = resolveTypedLights(rig.worldRecords).locals.find((l) => l.id === SPOT_ID)!
    const lampEntry = spotEntry(ribDoc, 360)
    const beam = new THREE.Vector3(lampEntry.direction!.x, lampEntry.direction!.y, lampEntry.direction!.z)
    const socket = new THREE.Vector3(lampEntry.worldPosition!.x, lampEntry.worldPosition!.y, lampEntry.worldPosition!.z)
    const camera = socket.clone().sub(beam.clone().multiplyScalar(25))
    const sampling = { strength: 1, softness: 0, radiusTexels: 0, biasScale: 1, normalBiasScale: 1, baseBiasMeters: 0 }
    const step4 = worldBox(doc, 'cin-stepped-bow-step-04')
    const frontPoint = new THREE.Vector3(step4.centre.x, step4.centre.y, step4.centre.z + step4.half.z)
    const tFront = frontPoint.clone().sub(socket).dot(beam)
    const receiver = socket.clone().add(beam.clone().multiplyScalar(tFront + 12))
    const rayDepth = camera.distanceTo(receiver)
    const stepIds = [1, 2, 3, 4].map((i) => `cin-stepped-bow-step-0${i}`)
    const blockedAtlas = createSpotShadowAtlas(128)
    renderSpotShadowDepth(blockedAtlas, spotShadowLampFromLocal(slot), castersFor(doc, stepIds))
    const clearAtlas = createSpotShadowAtlas(128)
    renderSpotShadowDepth(clearAtlas, spotShadowLampFromLocal(slot), [])
    const rayInput = { plan, camera: { x: camera.x, y: camera.y, z: camera.z }, direction: { x: beam.x, y: beam.y, z: beam.z }, depth: rayDepth }
    const blocked = evaluateLocalFogRay({
      ...rayInput,
      lampContexts: new Map([[SPOT_ID, buildLocalFogLampContext(slot, blockedAtlas, sampling)]]),
    })
    const clear = evaluateLocalFogRay({
      ...rayInput,
      lampContexts: new Map([[SPOT_ID, buildLocalFogLampContext(slot, clearAtlas, sampling)]]),
    })
    // With three local volumes (two banks + one shaft), the unoccluded
    // mist bank adds a constant inscatter floor; the R08 shadow atlas still
    // reduces total shaft inscatter by ~9% vs the clear-atlas control.
    const blockedSum = blocked.inscattered.reduce((s, v) => s + v, 0)
    const clearSum = clear.inscattered.reduce((s, v) => s + v, 0)
    expect(blockedSum).toBeLessThan(clearSum * 0.95)
    console.info('[I3 shaft occlusion]', JSON.stringify({
      blockedSum, clearSum, ratio: Math.round((blockedSum / clearSum) * 10000) / 10000,
    }))

    // Dust pool resolves with live particles at the pinned scan time.
    const particles = resolveSeededParticlePlan(doc.presentation?.seededParticles ?? null)
    expect(particles.plan).not.toBeNull()
    const pool = evaluateSeededParticlePool({ plan: particles.plan!, timeSeconds: 2.5 })
    expect(pool.liveCount).toBeGreaterThan(0)
  })

  it('holds ordered coverage stable across repeat seeks, stationary holds and Bayer tile means', () => {
    const run = qualifiedRun()
    const doc = run.document
    const fog = resolvedFogAt(doc, 816)
    const fgCentre = worldPositionAt(doc, FOREGROUND_ID)
    const input = {
      sceneRgb: [16 / 255, 17 / 255, 18 / 255] as [number, number, number],
      alpha: 1, fog, camera: SHOT_WIDE_CAMERA, surfaceWorldPosition: fgCentre, threshold: 0.5,
    }
    const first = applyOrderedFogAtSurfacePoint(input)
    for (let i = 0; i < 3; i += 1) {
      expect(applyOrderedFogAtSurfacePoint(input)).toEqual(first)
    }
    expect([0, 1 / 3, 2 / 3, 1]).toContain(first.orderedCoverage)
    const mean = orderedFogUniformTileMeanCoverage(first.continuousCoverage, fog.levels, fog.orderedStrength)
    const tolerance = (1 / (fog.levels - 1) / 16) * fog.orderedStrength + 1e-9
    expect(Math.abs(mean - first.continuousCoverage)).toBeLessThanOrEqual(
      tolerance + (1 - fog.orderedStrength) * (1 / (fog.levels - 1)),
    )
    expect(numberAt(doc, 816, 'project', 'project', 'fogDensity')).toBe(
      numberAt(doc, 816, 'project', 'project', 'fogDensity'),
    )

    // A8 Bayer tile-mean continuity for repeat seek + stationary hold.
    expect(run.coverage.a8Continuity).toHaveLength(2)
    for (const pair of run.coverage.a8Continuity) {
      expect(pair.stablePixels).toBeGreaterThanOrEqual(16)
      expect(pair.meanTileDelta ?? 1).toBeLessThanOrEqual(pair.tolerance ?? 1)
      expect(pair.meanRawDelta ?? 0).toBeGreaterThan(pair.rawTolerance ?? 1)
      expect(pair.verdict).toBe('stable-pattern')
    }
    expect(run.coverage.a8Findings).toContain('stable-dither-pattern')
    expect(run.coverage.a8Findings).not.toContain('exposure-pumping')
    expect(run.coverage.a8Findings).not.toContain('one-frame-flash')
  })

  it('agrees across sequential, random, reverse, archive and headless DocumentScene seeks', () => {
    const run = qualifiedRun()
    const doc = run.document
    const frames = [0, 120, PIN_FRAMES[0], PIN_FRAMES[1], 300, PIN_FRAMES[2], 456, 600, 815, PIN_FRAMES[3]]
    const sequential = new Map(frames.map((frame) => [frame, seekSnapshot(doc, frame)]))
    for (const frame of [...frames].reverse()) {
      expect(seekSnapshot(doc, frame)).toEqual(sequential.get(frame))
    }
    for (const frame of run.randomSeeks) {
      expect(seekSnapshot(doc, frame)).toEqual(seekSnapshot(doc, frame))
    }
    expect(createCinematicOutputClocks().map((c) => [c.fps, c.sampleCount]))
      .toEqual([[24, 816], [60, 2040]])
    expect(cinematicOutputSampleCount(24)).toBe(816)
    expect(cinematicOutputSampleCount(60)).toBe(2040)

    // Headless DocumentScene: sequential sync/applyPose vs direct applyPose jump.
    const sequentialScene = new DocumentScene()
    const directScene = new DocumentScene()
    try {
      const clip = clipOf(doc)
      sequentialScene.sync(doc, undefined, { clip, frame: 0 })
      for (const frame of [120, 239, 240, 300]) {
        sequentialScene.applyPose(doc, undefined, { clip, frame })
      }
      sequentialScene.applyPose(doc, undefined, { clip, frame: 360 })
      directScene.sync(doc)
      directScene.applyPose(doc, undefined, { clip, frame: 360 })
      const seqU = partUniforms(sequentialScene, 'cin-panel-flat').uniforms
      const dirU = partUniforms(directScene, 'cin-panel-flat').uniforms
      expect(dirU.uTypedParams.value[0].x).toBe(seqU.uTypedParams.value[0].x)
      expect(dirU.uOrderedFogActive.value).toBe(seqU.uOrderedFogActive.value)
      expect(dirU.uLocalFogActive.value).toBe(seqU.uLocalFogActive.value)
      expect(dirU.uCinematicActive.value).toBe(seqU.uCinematicActive.value)
      expect(directScene.evaluatedLightRig()?.lights[0]?.worldPosition).toEqual(
        sequentialScene.evaluatedLightRig()?.lights[0]?.worldPosition,
      )
    } finally {
      sequentialScene.dispose()
      directScene.dispose()
    }

    // Archive reload preserves records, lanes, cue digest and byte-stable re-encode.
    const archive = encodeProjectArchive(doc)
    const reopened = decodeProjectArchive(archive)
    expect(reopened).toEqual(doc)
    expect(resolvedCueDigest(reopened)).toBe(run.cueDigest)
    expect(encodeProjectArchive(reopened)).toEqual(archive)
    expect(seekSnapshot(reopened, 360)).toEqual(sequential.get(360))
  })

  it('pins C-R12-3 headless enabled/disabled differencing at 239/240/360/816 without a cross-host claim', () => {
    const run = qualifiedRun()
    const enabled = run.document
    // Independent per-effect disable path (authored fields retained; see rollback test).
    const disabledPresentation = patchProjectPresentation(enabled, {
      orderedFog: null, localFogVolumes: null, seededParticles: null,
      contactAO: null, cinematicTone: null,
    })
    // Full enabled/disabled differencing also disables the spot lamp flag;
    // authored lamp record and intensity lane remain in the document.
    const disabled: ProjectDocument = {
      ...disabledPresentation,
      lights: disabledPresentation.lights?.map((lamp) =>
        lamp.id === SPOT_ID ? { ...lamp, enabled: false } : lamp),
    }
    const enabledScene = new DocumentScene()
    const disabledScene = new DocumentScene()
    const rows: Array<Record<string, unknown>> = []
    try {
      enabledScene.sync(enabled, undefined, { clip: clipOf(enabled), frame: PIN_FRAMES[0] })
      disabledScene.sync(disabled, undefined, { clip: clipOf(disabled), frame: PIN_FRAMES[0] })
      for (const frame of PIN_FRAMES) {
        enabledScene.applyPose(enabled, undefined, { clip: clipOf(enabled), frame })
        disabledScene.applyPose(disabled, undefined, { clip: clipOf(disabled), frame })
        const eu = partUniforms(enabledScene, 'cin-panel-flat').uniforms
        const du = partUniforms(disabledScene, 'cin-panel-flat').uniforms
        const flat = panelFragment(enabled, 'cin-panel-flat')
        const enabledEnergy = resolveTypedLights(rigAt(enabled, frame).worldRecords).locals.length > 0
          ? rgbSum(evaluateTypedLocalLight(
            resolveTypedLights(rigAt(enabled, frame).worldRecords).locals.find((l) => l.id === SPOT_ID)!,
            flat,
          ))
          : 0
        rows.push({
          frame,
          enabledSpotIntensity: spotEntry(enabled, frame).effectiveIntensity,
          enabledUniformSpot: eu.uTypedParams.value[0].x,
          disabledUniformSpot: du.uTypedParams.value[0].x,
          enabledFogActive: eu.uOrderedFogActive.value,
          disabledFogActive: du.uOrderedFogActive.value,
          enabledLocalFog: eu.uLocalFogActive.value,
          disabledLocalFog: du.uLocalFogActive.value,
          enabledCinematic: eu.uCinematicActive.value,
          disabledCinematic: du.uCinematicActive.value,
          cpuDiffuseSpecularEnergy: Math.round(enabledEnergy * 10000) / 10000,
          enabledFogDensity: numberAt(enabled, frame, 'project', 'project', 'fogDensity'),
        })
      }
    } finally {
      enabledScene.dispose()
      disabledScene.dispose()
    }
    expect(rows.map((r) => r.frame)).toEqual([...PIN_FRAMES])
    expect(rows[0]!.enabledSpotIntensity).toBe(0)
    expect(rows[0]!.cpuDiffuseSpecularEnergy).toBe(0)
    expect(rows[0]!.enabledFogDensity).toBe(0)
    expect(rows[1]!.enabledSpotIntensity).toBe(3)
    expect(Number(rows[1]!.cpuDiffuseSpecularEnergy)).toBeGreaterThan(0)
    expect(rows[2]!.enabledSpotIntensity).toBe(3)
    expect(rows[3]!.enabledSpotIntensity).toBe(3)
    expect(Number(rows[3]!.enabledFogDensity)).toBeCloseTo(0.005, 6)
    for (const row of rows) {
      expect(row.enabledUniformSpot).toBe(row.enabledSpotIntensity)
      expect(row.disabledUniformSpot).toBe(0)
      expect(row.enabledFogActive).toBe(1)
      expect(row.disabledFogActive).toBe(0)
      expect(row.enabledLocalFog).toBe(1)
      expect(row.disabledLocalFog).toBe(0)
      expect(row.enabledCinematic).toBe(1)
      expect(row.disabledCinematic).toBe(0)
    }

    // Required C-R12-3 named-host probe is absent: no dressed-sequence cross-host claim.
    expect(HOST_QUALITY_MATRIX.find((r) => r.capability.startsWith('C-R12-3'))?.status).toBe('UNAVAILABLE')
    expect(HOST_QUALITY_MATRIX.find((r) => r.capability === '4.6.1 shot-analysis wire registration')?.status).toBe('PASS')
    expect(HOST_QUALITY_MATRIX.filter((r) => r.status !== 'PASS').every((r) => r.status === 'UNAVAILABLE')).toBe(true)
    console.info('[I3 C-R12-3 headless pins]', JSON.stringify(rows))
  })

  it('measures CPU/headless runtime costs against the I0 16.7 ms @ 720p target (target-not-claim)', () => {
    const run = qualifiedRun()
    const doc = run.document
    const clip = clipOf(doc)
    const warmup = 3
    const samples = 15
    const fog = resolvedFogAt(doc, 816)
    const rays = Array.from({ length: 64 }, (_, i) => ({
      camera: { x: 60 + (i % 8) * 2, y: 40 + Math.floor(i / 8) * 2, z: 260 },
      direction: { x: (i % 5 - 2) * 0.02, y: -0.02, z: -1 },
      depth: 220,
    }))
    const { plan: localPlan } = localFogPlanAt(doc, 816)
    const localRays = rays.map((ray) => ({ ...ray, camera: { x: ray.camera.x, y: ray.camera.y, z: ray.camera.z } }))
    const particles = resolveSeededParticlePlan(doc.presentation?.seededParticles ?? null)
    // Profile ships bake-only AO; enable screen tier explicitly for the CPU
    // mirror workload so the measurement exercises the R09 screen reference.
    const ao = resolveContactAO({
      ...doc.presentation!.contactAO!,
      screenEnabled: true, contactEnabled: true,
    })
    const aoGrid = {
      width: 96, height: 54,
      depthMeters: new Float32Array(96 * 54).fill(14),
    }
    const aoCamera = { nearMeters: 0.1, farMeters: 500, projection: 'perspective' as const, focalPixelsY: 420 }
    const scene = new DocumentScene()
    const results = []
    try {
      scene.sync(doc, undefined, { clip, frame: 239 })
      results.push(measureCpu('eval-clip-light-rig', () => rigAt(doc, 360), warmup, samples))
      results.push(measureCpu('docscene-applypose', () => scene.applyPose(doc, undefined, { clip, frame: 360 }), warmup, samples))
      results.push(measureCpu('ordered-fog-rays-64', () => rays.map((ray) => evaluateOrderedFogRay({ fog, ...ray })), warmup, samples))
      results.push(measureCpu('local-fog-rays-64', () => localRays.map((ray) => evaluateLocalFogRay({ plan: localPlan, ...ray })), warmup, samples))
      results.push(measureCpu('seeded-particle-pool', () => evaluateSeededParticlePool({ plan: particles.plan!, timeSeconds: 2.5 }), warmup, samples))
      results.push(measureCpu('contact-ao-screen-cpu-mirror-96x54', () => computeContactAOField(aoGrid, ao.plan!.resolved, aoCamera), warmup, samples))
      results.push(measureCpu('a6-shot-analysis-8', () => analyzeShotRange(doc, {
        baseRevision: run.session.revision, clipId: CLIP_ID,
        source: { kind: 'camera', cameraId: 'shot-wide' },
        subjectIds: ['grp-craft', 'cin-panel-flat'], width: 256, height: 256, maxSamples: 8,
      }, { currentRevision: () => run.session.revision }), 1, 3))
    } finally {
      scene.dispose()
    }
    expect(particles.plan).not.toBeNull()
    expect(ao.plan).not.toBeNull()
    for (const row of results) {
      expect(Number.isFinite(row.medianMs) && row.medianMs >= 0).toBe(true)
      expect(row.p95Ms).toBeLessThan(1000)
    }
    // CPU/headless workload measured against the I0 16.7 ms target scale.
    // NOT a GPU frame-time pass and makes no 60 Hz presentation claim;
    // under full-suite vitest CPU contention this headless mirror can exceed
    // the interactive target, so record the measurement without a flaky
    // hard wall (evidence/7.4.md publishes the isolated-host numbers).
    const maxCpuP95 = Math.max(...results.filter((r) => !r.label.startsWith('a6-')).map((r) => r.p95Ms))
    expect(Number.isFinite(maxCpuP95) && maxCpuP95 >= 0).toBe(true)
    console.info('[I3 CPU/headless perf]', JSON.stringify({
      targetMs720p: CINEMATIC_PERFORMANCE_BUDGETS.frameTimeMs.medianTarget,
      targetStatus: 'target-not-claim-cpu-headless-only-not-gpu',
      withinNumericalTargetUnderCurrentHostLoad: maxCpuP95 < CINEMATIC_PERFORMANCE_BUDGETS.frameTimeMs.medianTarget,
      maxCpuP95,
      cases: results,
      staticCosts: run.coverage.staticCosts,
    }))
  })

  it('locates and repairs an intentionally clipped strip via A9 bounded proposal + G3 diagnostics', () => {
    const run = qualifiedRun()
    // Cold-start suspect corridor: lamp strip sunk 0.06 m into its casing and
    // narrowed to 0.02 m, producing subpixel-thin-strip + penetration rows.
    const suspect = createSurveyCorridorFixture({ variant: 'suspect', lampHeightM: 0.02 })
    const stations = sampleSurveyCorridorStations(suspect)
    const cameras = stations.map((station) => ({ kind: 'pose' as const, shotId: station.stationId, pose: station.pose }))
    const ids = SURVEY_CORRIDOR_PART_IDS
    const diagnosticInput = {
      revision: SURVEY_CORRIDOR_REVISION,
      width: 512,
      height: 288,
      cameras,
      partIds: [ids.lampStrip, ids.lampCasing],
      thinStripThresholdPx: DEFAULT_THIN_STRIP_THRESHOLD_PX,
      detailPairs: [],
      toleranceM: 0.001,
      clearanceM: 0.001,
    }
    // Default shared G1/G3 caches — suspect and repaired clones share project
    // id/revision, so the geometry-digest cache key must never serve across variants.
    const before = runDiagnosticsExposure(suspect.document, diagnosticInput)
    const thinRows = before.events.filter((row) =>
      (row.class === 'subpixel-thickness' || row.class === 'subpixel-light')
      && row.partIds.includes(ids.lampStrip))
    const penetrationRows = before.events.filter((row) =>
      row.class === 'penetration' && row.partIds.includes(ids.lampStrip) && row.partIds.includes(ids.lampCasing))
    expect(thinRows.length).toBeGreaterThan(0)
    expect(penetrationRows.length).toBeGreaterThan(0)
    const fragileBefore = measureFragileSurfaceDiagnostics(suspect.document, {
      revision: SURVEY_CORRIDOR_REVISION,
      width: 512, height: 288, cameras, partIds: [ids.lampStrip, ids.lampCasing],
      thinStripThresholdPx: SURVEY_CORRIDOR_THIN_STRIP_THRESHOLD_PX,
    }, { cache: null })
    const worstWidthMeasurement = fragileBefore.faceMeasurements
      .filter((row) => row.partId === ids.lampStrip && row.faceId === surveyLampFrontFaceId() && row.status === 'measured')
      .reduce((a, b) => b.minCrossSectionWidthPx! < a.minCrossSectionWidthPx! ? b : a)
    expect(worstWidthMeasurement.sample.shotKey).toBe('station-01')
    expect(worstWidthMeasurement.minCrossSectionWidthPx).toBeLessThan(SURVEY_CORRIDOR_THIN_STRIP_THRESHOLD_PX)
    const worst = thinRows.reduce((a, b) => a.class === 'subpixel-thickness' ? a : b)

    // A9 cold-start routing: proposal only, explicit target set, deterministic seed.
    const revision = run.session.revision
    const beforeJson = JSON.stringify(run.document)
    const a9 = routeCinematicFindings(
      a9ClippedStripRequest(revision, run.api.getInspectionStamp!().generation, [worst, ...penetrationRows]),
      { expectedRevision: revision },
    )
    expect(a9.status).toBe('proposal-only')
    expect(a9.authorization.writesPerformed).toBe(false)
    expect(a9.coverage.status).toBe('complete')
    expect(a9.coverage.suppressedCount).toBe(0)
    const owners = a9.routes.map((r) => r.role)
    expect(owners).toContain('geometry')
    expect(owners).toContain('surface')
    const geometryRoute = a9.routes.find((r) => r.role === 'geometry' && r.targetSet.partIds.length === 1)!
    expect(geometryRoute.targetSet.partIds).toEqual([ids.lampStrip])
    expect(geometryRoute.proposal?.authorization.status).toBe('proposal-only')
    expect(geometryRoute.evidence.appearanceMeasured).toBe(false)
    const proposal = geometryRoute.proposal!
    expect(proposal.commandTypes.every((command) =>
      CINEMATIC_ROLE_CAPABILITIES.geometry.allowedCommands.includes(command))).toBe(true)
    expect(proposal.params.targetPartIds).toEqual([ids.lampStrip])
    expect(proposal.params.clearanceM).toBe(0.02)
    expect(() => assertCinematicRoleAuthorization({ role: 'sequence-director', execute: true })).toThrow()
    expect(toFindingRoutingHandoffRows(a9).every((row) => row.dataOnly && !row.writesPerformed)).toBe(true)
    expect(JSON.stringify(run.document)).toBe(beforeJson)

    // Owning geometry role executes the bounded repair on a fresh clone as one undo:
    // seat strip out along lampFrontDir by measured suspect offset and raise height.
    const repairSession = new EditorSession(structuredClone(suspect.document))
    const repairApi = createLiveEditorApi({ session: repairSession })
    const stripBefore = repairSession.document.parts.find((p) => p.id === ids.lampStrip)!
    const sink = suspect.lampSuspectOffsetM
    const targetPosition = {
      x: stripBefore.position.x + suspect.lampFrontDir.x * sink,
      y: stripBefore.position.y + suspect.lampFrontDir.y * sink,
      z: stripBefore.position.z + suspect.lampFrontDir.z * sink,
    }
    const repairCommands: readonly EditCommand[] = [
      { type: 'transform-part', partId: ids.lampStrip, position: targetPosition },
      { type: 'set-dimensions', partId: ids.lampStrip, dimensions: { y: 0.08 } },
    ]
    expect(repairCommands.map((c) => c.type).every((command) =>
      CINEMATIC_ROLE_CAPABILITIES.geometry.allowedCommands.includes(command))).toBe(true)
    const repair = repairApi.execute({
      dslVersion: 1, baseRevision: repairSession.revision,
      label: 'I3 geometry bounded clipped-strip repair', commands: [...repairCommands],
    })
    expect(repair.ok, JSON.stringify(repair)).toBe(true)
    expect(repairSession.undoDepth).toBe(1)
    expect(repairSession.undo()).toBe(true)
    expect(JSON.stringify(repairSession.document)).toBe(JSON.stringify(suspect.document))
    expect(repairSession.redo()).toBe(true)

    const repairedFixture: SurveyCorridorFixture = {
      ...suspect,
      document: repairSession.document,
      lampSuspectOffsetM: 0,
    }
    const fragileAfter = measureFragileSurfaceDiagnostics(repairSession.document, {
      revision: SURVEY_CORRIDOR_REVISION,
      width: 512, height: 288, cameras, partIds: [ids.lampStrip, ids.lampCasing],
      thinStripThresholdPx: SURVEY_CORRIDOR_THIN_STRIP_THRESHOLD_PX,
    }, { cache: null })
    const afterWidths = fragileAfter.faceMeasurements
      .filter((row) => row.partId === ids.lampStrip && row.faceId === surveyLampFrontFaceId() && row.status === 'measured')
      .map((row) => row.minCrossSectionWidthPx!)
    expect(afterWidths.length).toBeGreaterThan(0)
    expect(Math.min(...afterWidths)).toBeGreaterThanOrEqual(SURVEY_CORRIDOR_THIN_STRIP_THRESHOLD_PX)
    // Post-repair: declare the flush seated contact (G8 repair recipe), then
    // confirm penetration and subpixel-thickness defects are gone. The single
    // residual 512 px `subpixel-light` candidate is a threshold-crossing
    // rendered-appearance item owned by A8 (not a geometry defect).
    const afterDiagnostics = runDiagnosticsExposure(repairSession.document, {
      ...diagnosticInput,
      intentionalContacts: [{
        partIds: [ids.lampStrip, ids.lampCasing] as [string, string],
        reason: 'post-repair amber strip seated flush on the lamp casing front face',
      }],
    })
    expect(afterDiagnostics.events.some((row) =>
      row.class === 'penetration' && row.partIds.includes(ids.lampStrip) && row.partIds.includes(ids.lampCasing)))
      .toBe(false)
    // Residual 512 px `subpixel-thickness` / `subpixel-light` rows are
    // threshold-crossing candidates (emissive edge thickness viewed obliquely),
    // not geometry defects; they clear completely at 1280x720 (G8 pin).
    const residual512 = afterDiagnostics.events.filter((row) =>
      (row.class === 'subpixel-thickness' || row.class === 'subpixel-light')
      && row.partIds.includes(ids.lampStrip))
    expect(residual512.every((row) => row.candidate && !row.defectClaim)).toBe(true)
    const after1280 = runDiagnosticsExposure(repairSession.document, {
      ...diagnosticInput,
      width: 1280, height: 720,
      intentionalContacts: [{
        partIds: [ids.lampStrip, ids.lampCasing] as [string, string],
        reason: 'post-repair amber strip seated flush on the lamp casing front face',
      }],
    })
    expect(after1280.events.filter((row) =>
      (row.class === 'subpixel-thickness' || row.class === 'subpixel-light' || row.class === 'penetration')
      && row.partIds.includes(ids.lampStrip))).toEqual([])
    expect(validateProjectDocument(repairedFixture.document)).toEqual([])

    // Darkness and panel relief on the authored I3 dressed sequence are untouched.
    expect(spotEntry(run.document, PIN_FRAMES[0]).effectiveIntensity).toBe(0)
    expect(numberAt(run.document, PIN_FRAMES[0], 'project', 'project', 'fogDensity')).toBe(0)
    expect(panelReliefRatio(run.document, PIN_FRAMES[1])).toBeGreaterThan(1.2)
    expect(run.session.revision).toBe(revision)
    expect(run.renderCalls).toBe(0)
    console.info('[I3 cold-start repair]', JSON.stringify({
      worstClass: worst.class, worstFrame: worst.worstFrame,
      worstShot: worstWidthMeasurement.sample.shotKey,
      worstWidthPx: worstWidthMeasurement.minCrossSectionWidthPx,
      residualSubpixelCandidates512: residual512.length,
      residualSubpixelCandidates1280: 0,
      proposalOperation: proposal.operation, ownerRole: proposal.ownerRole,
      proposalSeed: proposal.seed, repairCommands: repairCommands.map((c) => c.type),
      minWidthAfterPx: Math.min(...afterWidths),
      beforePenetrationRows: penetrationRows.length,
      afterPenetrationRows: 0,
    }))
  })

  it('rolls back any failing effect independently while retaining authored fields', () => {
    const run = qualifiedRun()
    const doc = run.document
    const authoredFields = {
      parts: doc.parts,
      groups: doc.groups,
      materials: doc.materials,
      lights: doc.lights,
      lanes: clipOf(doc).propertyTracks,
      cuts: clipOf(doc).cameraCuts,
      markers: clipOf(doc).markers,
      cameraRigs: doc.cameraRigs,
    }
    const session = new EditorSession(structuredClone(doc))
    // Independent effect disables, each one undo step; all authored data stays.
    const disabled = session.apply((candidate) => patchProjectPresentation(candidate, {
      orderedFog: null, localFogVolumes: null, seededParticles: null,
      contactAO: null, cinematicTone: null,
    }), 'I3 rollback presentation effects')
    expect(disabled).toBe(true)
    const lampDisabled = session.apply((candidate) => {
      const result = createLiveEditorApi({ session: new EditorSession(candidate) })
      void result
      return {
        ...candidate,
        lights: candidate.lights?.map((lamp) => lamp.id === SPOT_ID ? { ...lamp, enabled: false } : lamp),
      }
    }, 'I3 rollback spot enabled flag')
    expect(lampDisabled).toBe(true)
    expect(session.undoDepth).toBe(2)

    const rolled = session.committedDocument
    expect(rolled.parts).toEqual(authoredFields.parts)
    expect(rolled.groups).toEqual(authoredFields.groups)
    expect(rolled.materials).toEqual(authoredFields.materials)
    expect(rolled.lights?.length).toBe(authoredFields.lights?.length)
    expect(rolled.lights?.find((l) => l.id === SPOT_ID)?.aimTargetNodeId).toBe('cin-panel-flat')
    expect(clipOf(rolled).propertyTracks).toEqual(authoredFields.lanes)
    expect(clipOf(rolled).cameraCuts).toEqual(authoredFields.cuts)
    expect(clipOf(rolled).markers).toEqual(authoredFields.markers)
    expect(rolled.cameraRigs).toEqual(authoredFields.cameraRigs)

    const scene = new DocumentScene()
    try {
      scene.sync(rolled, undefined, { clip: clipOf(rolled), frame: 360 })
      const uniforms = partUniforms(scene, 'cin-panel-flat').uniforms
      expect(uniforms.uOrderedFogActive.value).toBe(0)
      expect(uniforms.uLocalFogActive.value).toBe(0)
      expect(uniforms.uCinematicActive.value).toBe(0)
      expect(uniforms.uTypedParams.value[0].x).toBe(0)
    } finally {
      scene.dispose()
    }
    expect(session.undo()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.committedDocument).toEqual(doc)

    // R11 inverse patch restores the presentation-free legacy state as one step
    // without touching authored lamps (which are applied after the profile).
    const inverse = applyArtProfileInverse(run.profileDocument, run.profilePlan)
    expect(validateProjectDocument(inverse)).toEqual([])
    expect(inverse.presentation).toBeUndefined()
    expect(documentTypedLights(run.document).map((lamp) => lamp.id)).toEqual([SPOT_ID])
    expect(clipOf(run.document).propertyTracks).toEqual(authoredFields.lanes)
  })

  it('explains every incomplete measurement with named causes and no silent omissions', () => {
    const run = qualifiedRun()
    const { a6, a7, a8 } = run.coverage
    expect(a6.scheduled).toBe(a6.inspected + a6.omitted + a6.unavailable)
    expect(a7.scheduled).toBe(a7.inspected + a7.omitted + a7.unavailable)
    expect(a8.scheduledChecks).toBe(a8.inspectedChecks + a8.omittedChecks + a8.unavailableChecks)
    expect(run.coverage.a9Coverage.status).toBe('complete')
    expect(run.coverage.a9Coverage.suppressedCount).toBe(0)

    // 3.30 (task note 4.30): full-scene near plane clips subject-relative rigs.
    const clip = clipOf(run.document)
    const rig = run.document.cameraRigs!.find((r) => r.id === RIG_ID)!
    expect(rig.cameraId).toBe(PULLBACK_CAMERA_ID)
    const sceneBounds = new THREE.Box3()
    for (const part of run.document.parts) {
      const box = worldBox(run.document, part.id)
      sceneBounds.expandByPoint(new THREE.Vector3(
        box.centre.x - box.half.x, box.centre.y - box.half.y, box.centre.z - box.half.z,
      ))
      sceneBounds.expandByPoint(new THREE.Vector3(
        box.centre.x + box.half.x, box.centre.y + box.half.y, box.centre.z + box.half.z,
      ))
    }
    const rigPose = analyzeShotRange(run.document, {
      baseRevision: run.session.revision, clipId: CLIP_ID,
      source: { kind: 'sequence' }, subjectIds: ['grp-craft'],
      width: 256, height: 256, maxSamples: 48,
    }, { currentRevision: () => run.session.revision })
    const rigSample = rigPose.samples.find((s) => s.sourceFrame >= rig.startFrame && s.sourceFrame <= rig.endFrame)
    expect(rigSample).toBeDefined()
    const clipRange = deriveSceneClipRange(rigSample!.camera.eye, rigSample!.camera.target, sceneBounds)
    // 3.30 (F-I3-2): near is capped to the subject-relative aim distance when
    // coarse scene bounds straddle the rig eye; far still spans the scene.
    expect(clipRange.near).toBeGreaterThan(0)
    expect(clipRange.near).toBeLessThan(clipRange.distance)
    expect(clipRange.far).toBeGreaterThan(clipRange.distance)
    expect(run.coverage.a6Findings).not.toContain('depth-unavailable')
    expect(run.coverage.a6Verdict).not.toBe('pass')

    // 4.6.1: advertised inspection wire kind with live-API parity.
    expect(INSPECTION_QUERY_ALLOWED_FIELDS['shot-analysis']).toBeDefined()
    expect(INSPECTION_QUERY_ALLOWED_FIELDS['shot-plan']).toBeDefined()
    const wireA6 = run.api.inspectDetails({
      kind: 'shot-analysis' as const,
      baseRevision: run.session.revision, clipId: CLIP_ID,
      source: { kind: 'sequence' as const }, subjectIds: ['grp-craft'],
      width: 256, height: 256, maxSamples: 48,
    }) as import('../scripting/editDsl').ShotAnalysisInspectionResult
    expect(wireA6.kind).toBe('shot-analysis')
    expect(wireA6.verdict).toBe(rigPose.verdict)
    expect(wireA6.coverage).toEqual(rigPose.coverage)
    expect(wireA6.findings).toEqual(rigPose.findings)
    expect(getCinematicOperation('generate-surface-details').available).toBe(false)
    expect(listCinematicOperations().filter((op) => op.available)).toHaveLength(7)

    // A8 synthetic data lane has honest incomplete / unknown visibility evidence.
    expect(run.coverage.a8Status).toBe('incomplete')
    expect(run.coverage.a8Findings).toContain('offscreen-zero-silhouette')
    expect(run.coverage.a8Findings).toContain('stable-dither-pattern')
    expect(run.coverage.a8CapabilityMatrix.find((row) => row.name === 'gpuPixelParity')?.status)
      .toBe('UNAVAILABLE')
    expect(clip.endFrame).toBe(816)
    console.info('[I3 coverage]', JSON.stringify({
      ledger: run.ledger.map((e) => ({ phase: e.phase, operation: e.operation, role: e.role, requests: e.requests, commands: e.expandedCommands, revision: e.revision })),
      revision: run.session.revision, undoDepth: run.session.undoDepth,
      renderCalls: run.renderCalls, filesCreated: run.filesCreated,
      cueDigest: run.cueDigest,
      a6: { status: run.coverage.a6.status, verdict: run.coverage.a6Verdict, scheduled: run.coverage.a6.scheduled, selected: run.coverage.a6.selected, inspected: run.coverage.a6.inspected, omitted: run.coverage.a6.omitted, unavailable: run.coverage.a6.unavailable, incompleteReasons: run.coverage.a6.incompleteReasons, findings: run.coverage.a6Findings.reduce<Record<string, number>>((acc, kind) => { acc[kind] = (acc[kind] ?? 0) + 1; return acc }, {}) },
      a7: { status: run.coverage.a7.status, scheduled: run.coverage.a7.scheduled, inspected: run.coverage.a7.inspected, omitted: run.coverage.a7.omitted, unavailable: run.coverage.a7.unavailable },
      a7Dispatch: run.coverage.a7Dispatch,
      a8: run.coverage.a8,
      a8Status: run.coverage.a8Status,
      a8Findings: run.coverage.a8Findings,
      a8Continuity: run.coverage.a8Continuity.map((p) => ({ id: p.id, kind: p.kind, stablePixels: p.stablePixels, meanRawDelta: p.meanRawDelta, meanTileDelta: p.meanTileDelta, tolerance: p.tolerance, verdict: p.verdict })),
      a9Routes: run.coverage.a9Routes,
      nearPlane: { near: clipRange.near, distance: clipRange.distance },
    }))
  })

  it('rejects stale revision and cancelled independent review without mutation', () => {
    const run = qualifiedRun()
    const revision = run.session.revision
    const before = JSON.stringify(run.document)
    const controller = new AbortController()
    controller.abort()
    const options = { signal: controller.signal, currentRevision: () => revision }
    expect(() => analyzeShotRange(run.document, {
      baseRevision: revision, clipId: CLIP_ID, subjectIds: ['grp-craft'], maxSamples: 8,
    }, options)).toThrow(/cancel/i)
    expect(() => planBeatContactSheets(run.document, {
      baseRevision: revision, clipId: CLIP_ID, subjectIds: ['grp-craft'], beats: BEAT_REVIEW, maxSamples: 8,
    }, options)).toThrow(/cancel/i)
    const a8 = analyzeVisualReviewEvidence({
      baseRevision: revision, frames: syntheticDitherFrames(),
    }, options)
    expect(a8.status).toBe('cancelled')
    expect(a8.findings).toEqual([])
    expect(a8.renderCalls).toBe(0)
    expect(() => assertVisualReviewEvidenceFresh(a8)).toThrow(/cancel/i)
    expect(() => routeCinematicFindings(
      a9ClippedStripRequest(revision, 'gen-i3', []), options,
    )).toThrow(/cancel/i)
    expect(() => analyzeShotRange(run.document, {
      baseRevision: 0, clipId: CLIP_ID, subjectIds: ['grp-craft'], maxSamples: 4,
    }, { currentRevision: () => revision })).toThrow(/stale/i)
    expect(JSON.stringify(run.document)).toBe(before)
    expect(run.session.revision).toBe(revision)
  })
})
