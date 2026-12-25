/**
 * A10 qualification gate (`lowpoly-modler-5pss.4.10`): reproducible
 * discovery sequence for the cinematic specialist workflow on a disposable
 * synthetic native fixture.
 *
 * Fixture: the landed I0 dressed fixture (`createCinematicFixtureDocument`)
 * supplies the ~250 m machine hull with ribbed stepped bow and dormant
 * aperture port, the 7 m asymmetric craft vessel, dormant layered eye, and
 * nine relay groups with per-relay rest-off materials. Storyboard beats,
 * output clocks and semantic bindings come from the landed I0/A1 modules.
 *
 * Sequence: storyboard -> animated blockout -> lighting test ->
 * camera-visible detailing -> timing polish -> independent review, executed
 * through the landed A3/A4/A5 planner (`planCinematic` /
 * `executeCinematicPlan`), A1 bindings, A6 `analyzeShotRange`, A7
 * `planBeatContactSheets`, A8 `analyzeVisualReviewEvidence`, and A9
 * `routeCinematicFindings`. Registration bead 4.6.1 remains open: this suite
 * consumes library paths only and claims no advertised query, MCP tool or
 * schema entry.
 *
 * Mode: HEADLESS / synthetic data only. No live scene edits, captures,
 * renders, snapshots, exports or file writes are performed. GPU/host pixel
 * parity is recorded UNAVAILABLE; CPU-reference light contributions and
 * isolated synthetic RGBA arrays are labelled as such and never presented
 * as host measurements.
 */
import { describe, expect, it } from 'vitest'
import * as THREE from 'three'

import {
  CINEMATIC_FIXTURE_CLIP_ID,
  CINEMATIC_OUTPUT_FPS,
  cinematicBeatForOutputSample,
  cinematicOutputSampleCount,
  cinematicRelayGroupId,
  cinematicRelayMaterialId,
  createCinematicFixtureDocument,
  createCinematicOutputClocks,
  createCinematicStoryboard,
  type CinematicBeat,
} from '../editor/cinematicFixture'
import { validateProjectDocument, type ProjectDocument } from '../editor/document'
import { evaluateClipLightRig, LIGHT_PROPERTY_REGISTRY } from '../editor/lightEvaluation'
import { resolvePropertyTracks, samplePropertyTracks } from '../editor/propertyLanes'
import { EditorSession } from '../editor/session'
import { documentTypedLights } from '../editor/typedLights'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { createCinematicPropertyRegistry } from '../viewport/cinematicTone'
import { createOrderedFogPropertyRegistry } from '../viewport/orderedFog'
import { evaluateTypedLocalLight, resolveTypedLights } from '../viewport/typedLightShading'

import {
  discoverCinematicBindings,
  resolveCinematicBindingTargetSet,
} from './cinematicBindings'
import {
  planBeatContactSheets, formatBeatContactSheetsManifest,
  type BeatContactSheetDispatch,
} from './beatContactSheets'
import {
  CINEMATIC_ROLE_CAPABILITIES,
  assertCinematicRoleAuthorization,
  pageCinematicFindingRoutes,
  roleAllowsCommand,
  roleAllowsPath,
  routeCinematicFindings,
  toFindingRoutingHandoffRows,
  type CinematicSurfaceDetailRequest,
} from './cinematicFindingRouting'
import {
  CINEMATIC_PLAN_MAX_COMMANDS,
  cinematicDigest,
  getCinematicOperation,
  listCinematicOperations,
  reconcileCinematicPlanOutcome,
  validateCinematicCommandExpansion,
  type CinematicPlan,
  type CinematicPlanRequestInput,
} from './cinematicPlanner'
import { presentationForClass, type DiagnosticEventRow } from './diagnosticsExposure'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'
import { analyzeShotRange, type ShotAnalysisReport } from './shotAnalysis'
import {
  analyzeVisualReviewEvidence,
  assertVisualReviewEvidenceFresh,
  type VisualReviewEvidenceReport,
  type VisualReviewPixelFrame,
  type VisualReviewVisibilityEvidence,
  type VisualReviewVisibilityTarget,
} from './visualReviewEvidence'
import type { EditCommand } from './editDsl'

const SEED = 0x4a10c1e
const SPOT_ID = 'spot-survey'
const RIG_ID = 'rig-a10-pullback'
const CLIP_ID = CINEMATIC_FIXTURE_CLIP_ID
const RELAY_LAMP_IDS = Array.from({ length: 9 }, (_, i) => `cin-relay-${String(i + 1).padStart(2, '0')}-lamp`)
const RELAY_MATERIAL_IDS = Array.from({ length: 9 }, (_, i) => cinematicRelayMaterialId(i + 1))
/** Canonical 24 fps story beats (pre-retime); +96 frames after the 4 s insert at 360. */
const BEATS: readonly CinematicBeat[] = createCinematicStoryboard()
const STORYBOARD_BEATS = BEATS.map((beat) => ({
  id: beat.id,
  startFrame: beat.startFrame24,
  endFrameExclusive: beat.endFrame24Exclusive,
  label: beat.name,
}))
const CUE_MARKERS = [
  { id: 'cue-amber-start', name: 'Amber relay startup', frame: 456 },
  { id: 'cue-eye-wake', name: 'Core awakens', frame: 528 },
  { id: 'cue-pullback', name: 'Pull away', frame: 600 },
  { id: 'cue-final-hold', name: 'Final hold', frame: 744 },
  { id: 'cue-nav-check', name: 'Unrelated navigation cue', frame: 288 },
] as const
const CUTS_24 = [
  { frame: 0, cameraId: 'shot-wide' },
  { frame: 72, cameraId: 'shot-side-entry' },
  { frame: 144, cameraId: 'shot-chase' },
  { frame: 240, cameraId: 'shot-scan' },
  { frame: 456, cameraId: 'shot-relay' },
  { frame: 528, cameraId: 'shot-eye' },
  { frame: 600, cameraId: 'shot-pullback' },
  { frame: 744, cameraId: 'shot-wide' },
] as const

/** Deterministic mulberry32 PRNG for random seeks and seeded A9 detail requests. */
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

/** Fixed-seed random seek order over the qualified post-retime timeline. */
function randomSeekFrames(endFrame: number, count: number, seed = SEED): number[] {
  const rng = mulberry32(seed)
  return Array.from({ length: count }, () => Math.floor(rng() * (endFrame + 1)))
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

interface QualificationLedger {
  readonly entries: LedgerEntry[]
  readonly renderCalls: number
  readonly filesCreated: number
  readonly environment: {
    readonly platform: string
    readonly runtime: string
    readonly vitest: string
    readonly gpuPixelParity: 'UNAVAILABLE'
    readonly liveSceneCapture: 'UNAVAILABLE'
    readonly desktopIsolatedRun: 'UNAVAILABLE'
  }
}

interface QualificationRun {
  readonly seed: ProjectDocument
  readonly document: ProjectDocument
  readonly session: EditorSession
  readonly api: LiveEditorApi
  readonly ledger: QualificationLedger
  readonly acceptedCommands: readonly (readonly EditCommand[])[]
  readonly snapshots: readonly string[]
  readonly randomSeeks: readonly number[]
  readonly cueDigest: string
  readonly coverage: {
    readonly storyboardBeats: number
    readonly outputSamples24: number
    readonly outputSamples60: number
    readonly a6: ShotAnalysisReport['coverage']
    readonly a7: ReturnType<typeof planBeatContactSheets>['coverage']
    readonly a7Dispatch: BeatContactSheetDispatch
    readonly a8: VisualReviewEvidenceReport['coverage']
    readonly a8Status: VisualReviewEvidenceReport['status']
    readonly a8Findings: readonly string[]
    readonly a8CapabilityMatrix: VisualReviewEvidenceReport['capabilityMatrix']
    readonly a9Routes: number
  }
}

function createScaffold(): ProjectDocument {
  const seed = createCinematicFixtureDocument('dressed')
  const doc = structuredClone(seed)
  doc.cameras = [
    ...(doc.cameras ?? []),
    {
      id: 'shot-pullback', name: 'Pull away (before final hold)',
      position: { x: 70, y: 50, z: 260 }, target: { x: 0, y: 28, z: 50 },
      projection: 'perspective', fovDegrees: 42,
    },
  ]
  const clip = doc.clips.find((candidate) => candidate.id === CLIP_ID)
  if (clip === undefined) throw new Error('I0 fixture clip missing')
  clip.cameraCuts = CUTS_24.map((cut) => ({ ...cut }))
  clip.markers = [...(clip.markers ?? []), ...CUE_MARKERS.map((marker) => ({ ...marker }))]
  return doc
}

/** Guards proving the qualification performs no render, export or save calls. */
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
    throw new Error(`unauthorized ${name} call during headless A10 qualification`)
  }
  api.renderScene = (() => guard('renderScene')) as typeof api.renderScene
  api.exportScene = (() => guard('exportScene')) as typeof api.exportScene
  api.saveProject = (() => guard('saveProject')) as typeof api.saveProject
  const stamp = api.getInspectionStamp!()
  return { session, api, stamp, renderCalls: () => renderCalls }
}

function resolvedCueDigest(document: ProjectDocument): string {
  const clip = document.clips.find((candidate) => candidate.id === CLIP_ID)!
  return cinematicDigest({
    endFrame: clip.endFrame,
    markers: (clip.markers ?? []).map((marker) => [marker.id, marker.frame]),
    cuts: (clip.cameraCuts ?? []).map((cut) => [cut.frame, cut.cameraId]),
    propertyTracks: (clip.propertyTracks ?? []).map((track) => [
      track.targetKind, track.targetId, track.property,
      track.keys.map((key) => [key.frame, key.value]),
    ]),
    cameraRigs: (document.cameraRigs ?? []).map((rig) => [rig.id, rig.startFrame, rig.endFrame]),
    bezierRoutes: (document.bezierRoutes ?? []).map((route) => [route.id, route.distanceCurve]),
    pathConstraints: (document.pathConstraints ?? []).map((constraint) => [
      constraint.id, constraint.pathStartFrame, constraint.pathEndFrame,
    ]),
    lights: (document.lights ?? []).map((lamp) => [lamp.id, lamp.intensity, lamp.parentNodeId]),
  })
}

/** Read a timed property with the merged built-in + light + fog + cinematic registry. */
function sampledValue(document: ProjectDocument, frame: number, kind: string, targetId: string, property: string): unknown {
  const clip = document.clips.find((candidate) => candidate.id === CLIP_ID)!
  const registry = createCinematicPropertyRegistry(createOrderedFogPropertyRegistry(LIGHT_PROPERTY_REGISTRY))
  const lightIds = new Set(documentTypedLights(document).map((lamp) => lamp.id))
  const tracks = resolvePropertyTracks(document, clip, {
    registry,
    targetExists: (candidateKind, id) => candidateKind === 'light' && lightIds.has(id),
  })
  const overlay = samplePropertyTracks(tracks, frame)
  const entry = overlay.values.find(
    (value) => value.targetKind === kind && value.targetId === targetId && value.property === property,
  )
  if (entry !== undefined) return entry.value
  if (kind === 'material') return (document.materials?.find((m) => m.id === targetId) as Record<string, unknown> | undefined)?.[property]
  if (kind === 'project') return (document.presentation as Record<string, unknown> | undefined)?.[property]
  return undefined
}
const numberAt = (document: ProjectDocument, frame: number, kind: string, targetId: string, property: string): number => {
  const value = sampledValue(document, frame, kind, targetId, property)
  if (typeof value !== 'number') throw new Error(`expected numeric ${property} on ${targetId} at ${frame}`)
  return value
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

interface AcceptedRecipe {
  readonly plan: CinematicPlan
  readonly commands: readonly EditCommand[]
  readonly elapsedMs: number
  readonly role: string
}

/** One plan request + one execute request = one undo step; validated before commit. */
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
): AcceptedRecipe {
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
  return { plan, commands: plan.commands, elapsedMs: performance.now() - start, role }
}

/** Low-level native batch; one undo step, no planner handle involved. */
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

/** Synthetic structured `review_model` visibility checks (plain data, no host render). */
function syntheticVisibilityEvidence(revision: number): VisualReviewVisibilityEvidence {
  const w = 64
  const h = 64
  const size = w * h
  const target = (id: string, silhouettePixels: number, visiblePixels: number, status: 'visible' | 'partial' | 'unmeasurable', digest: string): VisualReviewVisibilityTarget => ({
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

/** Isolated synthetic RGBA frames; never live scene pixels. */
function syntheticPixelFrames(): readonly VisualReviewPixelFrame[] {
  const w = 8
  const h = 8
  const allBlack = new Uint8Array(w * h * 4)
  for (let i = 0; i < w * h; i += 1) allBlack[i * 4 + 3] = 255
  const maskEmpty = new Uint8Array(w * h)
  const maskPanel = new Uint8Array(w * h)
  // Tile-aligned 4x4 silhouette so Bayer 4x4 tile means are measurable.
  for (let y = 0; y < 4; y += 1) for (let x = 0; x < 4; x += 1) maskPanel[y * w + x] = 1
  const litPanel = new Uint8Array(w * h * 4)
  for (let i = 0; i < w * h; i += 1) {
    litPanel[i * 4] = maskPanel[i] === 1 ? 150 : 14
    litPanel[i * 4 + 1] = maskPanel[i] === 1 ? 155 : 15
    litPanel[i * 4 + 2] = maskPanel[i] === 1 ? 165 : 18
    litPanel[i * 4 + 3] = 255
  }
  const ditherA = new Uint8Array(w * h * 4)
  const ditherB = new Uint8Array(w * h * 4)
  const bayer = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5]
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x
      const levelA = bayer[(y % 4) * 4 + (x % 4)]! / 15
      const levelB = bayer[(y % 4) * 4 + ((x + 1) % 4)]! / 15
      const valueA = Math.round(18 + levelA * 24)
      const valueB = Math.round(18 + levelB * 24)
      for (const [arr, value] of [[ditherA, valueA], [ditherB, valueB]] as const) {
        arr[i * 4] = value
        arr[i * 4 + 1] = value
        arr[i * 4 + 2] = value
        arr[i * 4 + 3] = 255
      }
    }
  }
  return [
    {
      frameId: 'sample-dark', clipId: CLIP_ID, frame: 0, cameraId: 'shot-wide',
      width: w, height: h, rgba: allBlack, knownBackground: true,
      targetMasks: { 'cin-machine-hull': { silhouette: maskEmpty, visible: maskEmpty } },
    },
    {
      frameId: 'sample-lit-panel', clipId: CLIP_ID, frame: 240, cameraId: 'shot-scan',
      width: w, height: h, rgba: litPanel, knownBackground: true,
      targetMasks: { 'cin-panel-flat': { silhouette: maskPanel, visible: maskPanel } },
    },
    {
      frameId: 'sample-fog-seek-a', clipId: CLIP_ID, frame: 600, cameraId: 'shot-pullback',
      poseKey: 'fixed-pullback', acquisition: 'seek', width: w, height: h,
      rgba: ditherA, knownBackground: true,
      targetMasks: { 'cin-panel-flat': { silhouette: maskPanel, visible: maskPanel } },
    },
    {
      frameId: 'sample-fog-seek-b', clipId: CLIP_ID, frame: 600, cameraId: 'shot-pullback',
      poseKey: 'fixed-pullback', acquisition: 'seek', width: w, height: h,
      rgba: ditherB, knownBackground: true,
      targetMasks: { 'cin-panel-flat': { silhouette: maskPanel, visible: maskPanel } },
    },
  ]
}

/** One clipped relay diagnostic event (negative control routed through A9). */
function clippedRelayEvent(): DiagnosticEventRow {
  const cls = 'subpixel-thin-strip'
  return {
    id: `${cls}|cin-relay-05-lamp|face-0|shot-relay`,
    key: `${cls}|cin-relay-05-lamp|face-0|shot-relay`,
    source: 'fragile-surface', class: cls, severity: 'risk', severityRank: 2,
    defectClaim: false, candidate: true,
    partIds: ['cin-relay-05-lamp'], faceIds: ['cin-relay-05-lamp-face-0'],
    cameraId: 'shot-relay', shotKey: 'shot-relay', textureId: null,
    clipId: CLIP_ID, sampleKind: 'clip', firstFrame: 552, worstFrame: 552, lastFrame: 912,
    observedFrames: [552, 696, 840, 912], observedCount: 4,
    witnessPoint: { x: 0, y: 0, z: 0 }, detail: 'clipped relay strip in close shot',
    measurements: {
      min: { minCrossSectionWidthPx: 0.6 },
      max: { minCrossSectionWidthPx: 2.8 },
      atWorst: { minCrossSectionWidthPx: 0.6 },
    },
    thresholdPx: 2, thresholdNdc: null, intentional: false, intentionalReason: null,
    annotationId: null, presentation: presentationForClass(cls),
  }
}

function a9Request(revision: number, generation: string, events: readonly DiagnosticEventRow[]): CinematicSurfaceDetailRequest {
  return {
    baseRevision: revision,
    generation,
    requestingRole: 'sequence-director',
    operation: 'generate-surface-details',
    seed: SEED,
    clearanceM: 0.02,
    projectedBudget: { width: 512, height: 256, minVisiblePx: 0.5, maxTargetParts: 8, maxProposals: 16 },
    shotRegions: [
      {
        shotKey: 'shot-relay', cameraId: 'shot-relay', clipId: CLIP_ID,
        visiblePartIds: ['cin-relay-05-lamp', 'cin-panel-flat'],
      },
      {
        shotKey: 'shot-wide', cameraId: 'shot-wide', clipId: CLIP_ID,
        visiblePartIds: ['cin-relay-05-lamp', 'cin-machine-hull'],
      },
    ],
    events: [...events],
  }
}

const ENVIRONMENT: QualificationLedger['environment'] = {
  platform: `${process.platform} ${process.arch}`,
  runtime: `node ${process.version}`,
  vitest: 'vitest 4.1.12',
  gpuPixelParity: 'UNAVAILABLE',
  liveSceneCapture: 'UNAVAILABLE',
  desktopIsolatedRun: 'UNAVAILABLE',
}

/**
 * The reproducible discovery sequence. No ambient clock/randomness enters
 * authored state: timing is collected only for the published ledger.
 */
function buildQualifiedRun(): QualificationRun {
  const seed = createCinematicFixtureDocument('dressed')
  const doc = createScaffold()
  const ctx = setupSession(doc)
  const { session, api, stamp } = ctx
  const ledger: LedgerEntry[] = []
  const snapshots: string[] = []
  const acceptedCommands: EditCommand[][] = []
  const record = (recipe: AcceptedRecipe) => { acceptedCommands.push([...recipe.commands]) }

  // Phase 1: storyboard + A1 bindings (read-only).
  const storyboard = createCinematicStoryboard()
  const clocks = createCinematicOutputClocks()
  expect(storyboard).toHaveLength(9)
  expect(clocks.map((clock) => [clock.fps, clock.sampleCount])).toEqual([[24, 816], [60, 2040]])
  for (let index = 0; index < cinematicOutputSampleCount(24); index += 1) {
    // Stable beat lookup across the whole half-open output clock (sampled at boundaries).
    if (index < 3 || index % 137 === 0 || index === 815) {
      expect(cinematicBeatForOutputSample(24, index).id).toMatch(/^beat-\d\d$/)
    }
  }
  expect(CINEMATIC_OUTPUT_FPS).toEqual([24, 60])
  const relayBindings = discoverCinematicBindings(session.document, session.revision, { role: 'relay-group' })
  expect(relayBindings.matchCount).toBe(9)
  expect(relayBindings.totals.invalidAnnotationCount).toBe(0)
  expect(resolveCinematicBindingTargetSet(session.document, session.revision, {
    nodeIds: RELAY_LAMP_IDS,
  }).subjectNodeIds).toEqual(RELAY_LAMP_IDS)

  // Phase 2: animated blockout (A4 flight path recipe, animation role).
  record(applyRecipe(ctx, ledger, snapshots, 'animated-blockout', 'craft flight path', 'create-flight-path', 'animation', {
    subjectNodeId: 'grp-craft',
    points: [
      { x: 62, y: 36, z: 168 }, { x: 28, y: 33, z: 118 },
      { x: 18, y: 32, z: 92 }, { x: -4, y: 30, z: 84 },
    ],
    durationSeconds: 10, facingAxis: '+z', velocityMode: 'reverse-thrust', reverseThrustSeconds: 2,
  }, { nodeIds: ['grp-craft'] }))

  // Phase 3: lighting test (A5 spot + A3 eye wake + A5 nine-relay flicker + A5 fog).
  record(applyRecipe(ctx, ledger, snapshots, 'lighting-test', 'survey spotlight', 'attach-spotlight', 'sequence-director', {
    lampId: SPOT_ID, allowCreate: true, socketNodeId: 'grp-craft-pod',
    aimTargetNodeId: 'cin-panel-flat', localPosition: { x: 0, y: 0, z: 1.3 },
    innerAngleDegrees: 12, outerAngleDegrees: 35, rangeMeters: 120,
    peakIntensity: 3, cueFrame: 240, rampFrames: 0, sampleFrames: [240, 360, 744],
  }, { nodeIds: ['grp-craft-pod', 'cin-panel-flat'], range: { startFrame: 0, endFrame: 816 } }))
  record(applyRecipe(ctx, ledger, snapshots, 'lighting-test', 'dormant eye wake', 'animate-material-property', 'sequence-director', {
    channel: 'emissiveStrength',
    values: [
      { frame: 0, value: 0 }, { frame: 528, value: 0 }, { frame: 600, value: 0.9 },
      { frame: 624, value: 1.15 }, { frame: 660, value: 1 }, { frame: 816, value: 1 },
    ],
  }, { nodeIds: ['cin-eye-core'] }))
  record(applyRecipe(ctx, ledger, snapshots, 'lighting-test', 'nine relay stagger', 'create-light-flicker', 'sequence-director', {
    channel: 'emissiveStrength', startFrame: 456, staggerFrames: 6, durationFrames: 4,
    seed: SEED, onValue: 1, offValue: 0, finalState: 'on',
  }, { nodeIds: RELAY_LAMP_IDS }))
  record(applyRecipe(ctx, ledger, snapshots, 'lighting-test', 'ordered fog density', 'animate-atmosphere', 'sequence-director', {
    scope: 'project', authorizeProjectSingleton: true, profile: 'retro-density',
    values: [
      { frame: 0, value: 0 }, { frame: 456, value: 0 },
      { frame: 600, value: 0.02 }, { frame: 816, value: 0.02 },
    ],
  }))

  // Phase 4: camera-visible detailing (cinematographer rig + A9/A8 data-only review).
  record(applyRecipe(ctx, ledger, snapshots, 'camera-visible-detailing', 'pullback camera rig', 'bind-camera-to-subject', 'cinematographer', {
    cameraId: 'shot-pullback', subjectNodeId: 'grp-craft', profile: 'chase',
    offsetSpace: 'subject-local', offset: { x: 6, y: 4, z: -18 },
    lens: { kind: 'fixed', fovDegrees: 42 },
    blendInterval: { startFrame: 600, endFrame: 744 },
    pullbackCameraId: 'shot-wide', sampleFrames: [600, 672, 744],
    rigId: RIG_ID,
  }, { nodeIds: ['grp-craft'], range: { startFrame: 600, endFrame: 744 } }))

  const preDetailRevision = session.revision
  const a9 = routeCinematicFindings(a9Request(preDetailRevision, stamp.generation, [clippedRelayEvent()]), {
    expectedRevision: preDetailRevision,
  })
  expect(a9.authorization.writesPerformed).toBe(false)
  expect(a9.routes.some((route) => route.role === 'geometry' || route.role === 'surface')).toBe(true)
  expect(toFindingRoutingHandoffRows(a9)).toHaveLength(a9.routes.length)
  ledger.push({
    phase: 'camera-visible-detailing', label: 'clipped relay A9 proposal routing',
    operation: 'generate-surface-details(proposal-only)', role: 'geometry/surface',
    requests: 1, expandedCommands: 0, elapsedMs: 0, revision: preDetailRevision,
  })
  const a8Pre = analyzeVisualReviewEvidence({
    baseRevision: preDetailRevision,
    visibility: syntheticVisibilityEvidence(preDetailRevision),
    frames: syntheticPixelFrames(),
    requestImages: true,
    labels: { 'sample-dark': 'pre-beam darkness', 'sample-lit-panel': 'lit panel detail' },
  }, { currentRevision: () => preDetailRevision })
  expect(a8Pre.renderCalls).toBe(0)
  expect(a8Pre.filesCreated).toBe(0)
  ledger.push({
    phase: 'camera-visible-detailing', label: 'A8 synthetic pixel evidence',
    operation: 'visual-review-evidence', role: 'reviewer',
    requests: 1, expandedCommands: 0, elapsedMs: 0, revision: preDetailRevision,
  })

  // Phase 5: timing polish (A4 +4 s insert + M11 F1 camera-rig compensation).
  record(applyRecipe(ctx, ledger, snapshots, 'timing-polish', '4 s awakening delay', 'retime-sequence', 'sequence-director', {
    durationDeltaSeconds: 4, rippleScope: 'selected', operationKind: 'insert-gap',
    atFrame: 360, protectedLanes: ['marker:cue-nav-check'],
  }, { range: { startFrame: 0, endFrame: 816 } }))
  const rig = session.document.cameraRigs!.find((candidate) => candidate.id === RIG_ID)!
  const compensation: readonly EditCommand[] = [
    { type: 'modify-camera-rig', rigId: RIG_ID, rig: { ...rig, startFrame: 696, endFrame: 840 } },
  ]
  applyLowLevel(ctx, ledger, snapshots, 'timing-polish', 'M11 F1 camera-rig range compensation', 'cinematographer', compensation)
  acceptedCommands.push([...compensation])

  // Phase 6: independent review (A6, A7 text manifest, A8 data-only, A9 handoff).
  const qrev = session.revision
  const qdoc = session.committedDocument
  const a6 = analyzeShotRange(qdoc, {
    baseRevision: qrev, clipId: CLIP_ID, source: { kind: 'sequence' },
    subjectIds: ['grp-craft', 'cin-panel-flat'],
    width: 256, height: 256, maxSamples: 48, beats: STORYBOARD_BEATS,
  }, { currentRevision: () => qrev })
  ledger.push({
    phase: 'independent-review', label: 'A6 sampled shot analysis',
    operation: 'shot-analysis', role: 'reviewer',
    requests: 1, expandedCommands: 0, elapsedMs: 0, revision: qrev,
  })
  const a7 = planBeatContactSheets(qdoc, {
    baseRevision: qrev, clipId: CLIP_ID, subjectIds: ['grp-craft', 'cin-panel-flat'],
    beats: STORYBOARD_BEATS, width: 256, height: 256, maxSamples: 48,
    cellsPerBeat: 2, requestImages: false,
  }, { currentRevision: () => qrev })
  expect(formatBeatContactSheetsManifest(a7)).toContain('beat-contact-sheets')
  ledger.push({
    phase: 'independent-review', label: 'A7 beat contact sheet manifest',
    operation: 'beat-contact-sheets', role: 'reviewer',
    requests: 1, expandedCommands: 0, elapsedMs: 0, revision: qrev,
  })
  const a8 = analyzeVisualReviewEvidence({
    baseRevision: qrev,
    visibility: syntheticVisibilityEvidence(qrev),
    frames: syntheticPixelFrames(),
    poseGroups: [{ poseKey: 'fixed-pullback', frameIds: ['sample-fog-seek-a', 'sample-fog-seek-b'], kind: 'seek-repeat', targetIds: ['cin-panel-flat'] }],
    requestImages: true,
    labels: { 'sample-dark': 'pre-beam darkness', 'sample-lit-panel': 'lit panel detail' },
  }, { currentRevision: () => qrev })
  assertVisualReviewEvidenceFresh(a8)
  ledger.push({
    phase: 'independent-review', label: 'A8 visual review evidence',
    operation: 'visual-review-evidence', role: 'reviewer',
    requests: 1, expandedCommands: 0, elapsedMs: 0, revision: qrev,
  })
  const a9Final = routeCinematicFindings(a9Request(qrev, stamp.generation, [clippedRelayEvent()]), {
    expectedRevision: qrev,
  })
  expect(a9Final.coverage.status).toBe('complete')
  ledger.push({
    phase: 'independent-review', label: 'A9 finding routing handoff',
    operation: 'generate-surface-details(proposal-only)', role: 'geometry/surface',
    requests: 1, expandedCommands: 0, elapsedMs: 0, revision: qrev,
  })

  const randomSeeks = randomSeekFrames(qdoc.clips[0].endFrame, 32)
  return {
    seed, document: qdoc, session, api,
    ledger: {
      entries: ledger,
      renderCalls: ctx.renderCalls(),
      filesCreated: a7.dispatch.filesCreated + a8.filesCreated,
      environment: ENVIRONMENT,
    },
    acceptedCommands,
    snapshots,
    randomSeeks,
    cueDigest: resolvedCueDigest(qdoc),
    coverage: {
      storyboardBeats: storyboard.length,
      outputSamples24: clocks[0]!.sampleCount,
      outputSamples60: clocks[1]!.sampleCount,
      a6: a6.coverage,
      a7: a7.coverage,
      a7Dispatch: a7.dispatch,
      a8: a8.coverage,
      a8Status: a8.status,
      a8Findings: a8.findings.map((finding) => finding.code),
      a8CapabilityMatrix: a8.capabilityMatrix,
      a9Routes: a9Final.routes.length,
    },
  }
}

let cachedRun: QualificationRun | undefined
const qualifiedRun = (): QualificationRun => (cachedRun ??= buildQualifiedRun())

/** CPU reference for panel relief (I1 R03 evidence; never a GPU measurement). */
function panelReliefRatio(document: ProjectDocument, frame: number): number {
  const material = document.materials?.find((m) => m.id === 'mat-panel-albedo')!
  const rig = evaluateClipLightRig(document, document.clips.find((c) => c.id === CLIP_ID)!, frame, {
    registry: createOrderedFogPropertyRegistry(LIGHT_PROPERTY_REGISTRY),
  })
  const slot = resolveTypedLights(rig.worldRecords).locals.find((lamp) => lamp.id === SPOT_ID)!
  const linear = new THREE.Color().setRGB(128 / 255, 134 / 255, 142 / 255, THREE.SRGBColorSpace)
  const panelMaterial = {
    metallic: material.metallic ?? 0,
    roughness: material.roughness ?? 1,
    baseColor: [linear.r, linear.g, linear.b] as [number, number, number],
  }
  const energy = (partId: string): number => {
    const part = document.parts.find((p) => p.id === partId)!
    const pos = new THREE.Vector3()
    const quat = new THREE.Quaternion()
    const scale = new THREE.Vector3()
    createNodeWorldMatrix(part, document).decompose(pos, quat, scale)
    const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(quat)
    const contribution = evaluateTypedLocalLight(slot, {
      position: [pos.x, pos.y, pos.z],
      normal: [normal.x, normal.y, normal.z],
    }, panelMaterial)
    return contribution.diffuse[0]! + contribution.diffuse[1]! + contribution.diffuse[2]!
  }
  const flat = energy('cin-panel-flat')
  const angled = energy('cin-panel-angled')
  return Math.max(flat, angled) / Math.min(flat, angled)
}

describe('A10 reproducible discovery sequence (synthetic I0 fixture)', () => {
  it('publishes storyboard, output clocks and A1 bindings for vessel, ribbed hull, dormant port and nine relay groups', () => {
    const run = qualifiedRun()
    expect(run.coverage.storyboardBeats).toBe(9)
    expect(run.coverage.outputSamples24).toBe(816)
    expect(run.coverage.outputSamples60).toBe(2040)
    // I0 synthetic native features retained verbatim.
    expect(run.seed.parts.find((p) => p.id === 'cin-machine-hull')).toBeDefined()
    expect(run.seed.parts.find((p) => p.id === 'cin-stepped-bow-step-04')).toBeDefined()
    expect(run.seed.groups.find((g) => g.id === 'grp-opening')).toBeDefined()
    expect(run.seed.groups.find((g) => g.id === 'grp-eye')).toBeDefined()
    expect(run.seed.parts.find((p) => p.id === 'cin-craft-hull')).toBeDefined()
    for (let i = 1; i <= 9; i += 1) {
      expect(run.seed.groups.find((g) => g.id === cinematicRelayGroupId(i))).toBeDefined()
      expect(run.seed.materials?.find((m) => m.id === cinematicRelayMaterialId(i))?.emissiveStrength).toBe(0)
    }
    expect(validateProjectDocument(run.document)).toEqual([])
    expect(run.seed).toEqual(createCinematicFixtureDocument('dressed'))
  })

  it('completes all six phases with one undo per accepted transaction and zero unauthorized writes', () => {
    const run = qualifiedRun()
    const phases = new Set(run.ledger.entries.map((entry) => entry.phase))
    expect([...phases]).toEqual([
      'animated-blockout', 'lighting-test', 'camera-visible-detailing', 'timing-polish', 'independent-review',
    ])
    expect(run.ledger.entries.filter((e) => e.expandedCommands > 0)).toHaveLength(8)
    expect(run.session.revision).toBe(8)
    expect(run.session.undoDepth).toBe(8)
    expect(run.ledger.renderCalls).toBe(0)
    expect(run.ledger.filesCreated).toBe(0)
    expect(run.coverage.a7Dispatch.renderCallsIssued).toBe(0)
    expect(run.coverage.a7Dispatch.requested).toBe(false)

    // One undo per accepted transaction restores the exact prior bytes
    // (on a separate replay session so the cached revision stays immutable).
    const replaySession = new EditorSession(createScaffold())
    const replayApi = createLiveEditorApi({ session: replaySession })
    const states: string[] = [JSON.stringify(replaySession.committedDocument)]
    for (const commands of run.acceptedCommands) {
      const applied = replayApi.execute({
        dslVersion: 1, baseRevision: replaySession.revision, commands: [...commands],
      })
      expect(applied.ok).toBe(true)
      states.push(JSON.stringify(replaySession.committedDocument))
    }
    expect(replaySession.undoDepth).toBe(8)
    expect(states[8]).toBe(JSON.stringify(run.document))
    for (let step = 0; step < 8; step += 1) {
      expect(replaySession.undo()).toBe(true)
      expect(JSON.stringify(replaySession.committedDocument)).toBe(states[7 - step])
    }
    expect(replaySession.canUndo).toBe(false)
    expect(replaySession.undo()).toBe(false)
    for (let step = 0; step < 8; step += 1) {
      expect(replaySession.redo()).toBe(true)
      expect(JSON.stringify(replaySession.committedDocument)).toBe(states[step + 1])
    }
  })

  it('matches expected samples for pre-beam darkness, lit panel detail, delayed awakening, relay hold and final framing', () => {
    const run = qualifiedRun()
    const doc = run.document
    // Pre-beam darkness: zero spot, eye, all nine relays and fog before ignition.
    for (const frame of [0, 239]) {
      const rig = evaluateClipLightRig(doc, doc.clips[0], frame, {
        registry: createOrderedFogPropertyRegistry(LIGHT_PROPERTY_REGISTRY),
      })
      expect(rig.lights.find((lamp) => lamp.id === SPOT_ID)?.effectiveIntensity).toBe(0)
      expect(numberAt(doc, frame, 'material', 'mat-eye-core', 'emissiveStrength')).toBe(0)
      expect(numberAt(doc, frame, 'project', 'project', 'fogDensity')).toBe(0)
      for (const materialId of RELAY_MATERIAL_IDS) {
        expect(numberAt(doc, frame, 'material', materialId, 'emissiveStrength')).toBe(0)
      }
    }
    // Lit panel detail (CPU reference): spot ignites at 240, same-albedo panels differ in relief.
    const litRig = evaluateClipLightRig(doc, doc.clips[0], 240, {
      registry: createOrderedFogPropertyRegistry(LIGHT_PROPERTY_REGISTRY),
    })
    expect(litRig.lights.find((lamp) => lamp.id === SPOT_ID)?.effectiveIntensity).toBe(3)
    expect(panelReliefRatio(doc, 240)).toBeGreaterThan(1.15)
    // Delayed awakening (+4 s = +96 frames): eye dark before 624, awake after.
    expect(numberAt(doc, 623, 'material', 'mat-eye-core', 'emissiveStrength')).toBe(0)
    expect(numberAt(doc, 696, 'material', 'mat-eye-core', 'emissiveStrength')).toBeCloseTo(0.9, 6)
    expect(numberAt(doc, 720, 'material', 'mat-eye-core', 'emissiveStrength')).toBeCloseTo(1.15, 6)
    expect(numberAt(doc, 756, 'material', 'mat-eye-core', 'emissiveStrength')).toBeCloseTo(1, 6)
    // Nine-relay stagger and hold at last emitted + terminal frames.
    expect(numberAt(doc, 552, 'material', RELAY_MATERIAL_IDS[0]!, 'emissiveStrength')).toBe(1)
    expect(numberAt(doc, 552, 'material', RELAY_MATERIAL_IDS[8]!, 'emissiveStrength')).toBe(0)
    for (const frame of [911, 912]) {
      for (const materialId of RELAY_MATERIAL_IDS) {
        expect(numberAt(doc, frame, 'material', materialId, 'emissiveStrength')).toBe(1)
      }
    }
    // Final framing: cut at 840 (+96) resolves to shot-wide and A6 measures subjects.
    const clip = doc.clips[0]
    expect(clip.endFrame).toBe(912)
    expect(clip.cameraCuts?.find((cut) => cut.frame === 840)?.cameraId).toBe('shot-wide')
    expect(clip.markers?.find((marker) => marker.id === 'cue-final-hold')?.frame).toBe(840)
    expect(clip.markers?.find((marker) => marker.id === 'cue-nav-check')?.frame).toBe(288)
    const finalFraming = analyzeShotRange(doc, {
      baseRevision: run.session.revision, clipId: CLIP_ID,
      source: { kind: 'camera', cameraId: 'shot-wide' },
      subjectIds: ['grp-craft', 'cin-panel-flat'],
      width: 256, height: 256, maxSamples: 8,
    }, { currentRevision: () => run.session.revision })
    expect(finalFraming.samples.length).toBe(8)
    for (const sample of finalFraming.samples) {
      expect(sample.subjects.every((subject) => subject.status === 'measured')).toBe(true)
    }
    // Deterministic random seeks are seek-stable in any order.
    const seeks = run.randomSeeks
    expect(seeks).toHaveLength(32)
    expect(new Set(seeks).size).toBeGreaterThan(20)
    const forward = seeks.map((frame) => numberAt(doc, frame, 'material', 'mat-eye-core', 'emissiveStrength'))
    const reversed = [...seeks].reverse().map((frame) => numberAt(doc, frame, 'material', 'mat-eye-core', 'emissiveStrength'))
    expect(reversed.reverse()).toEqual(forward)
  })

  it('produces identical resolved cues after archive reload and across two deterministic reruns', () => {
    const run = qualifiedRun()
    const archive = encodeProjectArchive(run.document)
    const reloaded = decodeProjectArchive(archive)
    expect(reloaded).toEqual(run.document)
    expect(resolvedCueDigest(reloaded)).toBe(run.cueDigest)
    expect(encodeProjectArchive(reloaded).byteLength).toBe(archive.byteLength)
    const rerun = buildQualifiedRun()
    expect(rerun.cueDigest).toBe(run.cueDigest)
    expect(resolvedCueDigest(rerun.document)).toBe(run.cueDigest)
    expect(rerun.randomSeeks).toEqual(run.randomSeeks)
    expect(rerun.ledger.entries.map((e) => [e.phase, e.operation, e.requests, e.expandedCommands]))
      .toEqual(run.ledger.entries.map((e) => [e.phase, e.operation, e.requests, e.expandedCommands]))
  })

  it('achieves native low-level call parity with cinematic recipes on command volume and output', () => {
    const run = qualifiedRun()
    const low = createScaffold()
    const ctx = setupSession(low)
    const lowLedger: LedgerEntry[] = []
    const lowSnapshots: string[] = []
    const recipes = run.ledger.entries.filter((entry) => entry.expandedCommands > 0)
    for (let index = 0; index < run.acceptedCommands.length; index += 1) {
      const commands = run.acceptedCommands[index]!
      const meta = recipes[index]!
      applyLowLevel(ctx, lowLedger, lowSnapshots, meta.phase, `low-level parity ${index}`, meta.role, commands)
      expect(lowSnapshots[index]).toBe(run.snapshots[index])
    }
    expect(ctx.session.revision).toBe(run.session.revision)
    expect(ctx.session.undoDepth).toBe(run.session.undoDepth)
    expect(lowLedger.reduce((sum, entry) => sum + entry.expandedCommands, 0))
      .toBe(run.ledger.entries.reduce((sum, entry) => sum + entry.expandedCommands, 0))
    expect(resolvedCueDigest(ctx.session.committedDocument)).toBe(run.cueDigest)
    expect(ctx.session.committedDocument).toEqual(run.document)
    expect(ctx.renderCalls()).toBe(0)

    const recipeRequests = run.ledger.entries.filter((e) => e.expandedCommands > 0).reduce((s, e) => s + e.requests, 0)
    const lowRequests = lowLedger.reduce((s, e) => s + e.requests, 0)
    const recipeMs = run.ledger.entries.reduce((s, e) => s + e.elapsedMs, 0)
    const lowMs = lowLedger.reduce((s, e) => s + e.elapsedMs, 0)
    console.info('[A10 ledger]', JSON.stringify({
      environment: run.ledger.environment,
      recipeRequests, lowRequests,
      expandedCommands: lowLedger.reduce((s, e) => s + e.expandedCommands, 0),
      recipeMs: Math.round(recipeMs * 100) / 100,
      lowMs: Math.round(lowMs * 100) / 100,
      transactions: run.ledger.entries.map((e) => ({ phase: e.phase, op: e.operation, role: e.role, requests: e.requests, commands: e.expandedCommands })),
      coverage: {
        beats: run.coverage.storyboardBeats, samples24: run.coverage.outputSamples24, samples60: run.coverage.outputSamples60,
        a6: { scheduled: run.coverage.a6.scheduled, selected: run.coverage.a6.selected, inspected: run.coverage.a6.inspected, omitted: run.coverage.a6.omitted, unavailable: run.coverage.a6.unavailable, status: run.coverage.a6.status },
        a7: { scheduled: run.coverage.a7.scheduled, inspected: run.coverage.a7.inspected, omitted: run.coverage.a7.omitted, unavailable: run.coverage.a7.unavailable },
        a8: run.coverage.a8,
        a8Status: run.coverage.a8Status,
        a8Findings: run.coverage.a8Findings,
        a8Capabilities: run.coverage.a8CapabilityMatrix.map((row) => `${row.name}=${row.status}`),
        a9Routes: run.coverage.a9Routes,
      },
      renderCalls: run.ledger.renderCalls, filesCreated: run.ledger.filesCreated,
      panelReliefRatioCpu: Math.round(panelReliefRatio(run.document, 240) * 10000) / 10000,
      archiveBytes: encodeProjectArchive(run.document).byteLength,
      cueDigest: run.cueDigest,
    }))
  })

  it('reports sampling coverage identities and never claims unmeasured host pixels', () => {
    const run = qualifiedRun()
    const { a6, a7, a8 } = run.coverage
    expect(a6.scheduled).toBe(a6.inspected + a6.omitted + a6.unavailable)
    expect(a6.inspectedSampleIds).toHaveLength(a6.inspected)
    expect(a7.scheduled).toBe(a7.inspected + a7.omitted + a7.unavailable)
    expect(a7.inspectedSampleIds).toHaveLength(a7.inspected)
    // Honest incomplete coverage when A6 reports unknown projections (no silent pass).
    if (a6.incompleteReasons.length > 0) expect(a6.status).toBe('incomplete')
    expect(run.coverage.a8CapabilityMatrix.find((row) => row.name === 'gpuPixelParity')?.status).toBe('UNAVAILABLE')
    expect(run.coverage.a8CapabilityMatrix.find((row) => row.name === 'rendererAvailable')?.status).toBe('AVAILABLE')
    // Isolated synthetic arrays prove the data-only kernel, never host pixels;
    // zero-silhouette samples keep the overall status honestly incomplete.
    expect(run.coverage.a8Status).toBe('incomplete')
    expect(run.coverage.a8Findings).toContain('target-visible')
    expect(run.coverage.a8Findings).toContain('offscreen-zero-silhouette')
    expect(run.coverage.a8Findings).not.toContain('exposure-pumping')
    expect(run.coverage.a8Findings).not.toContain('one-frame-flash')
    expect(run.coverage.a8.poseGroups).toBe(1)
    expect(a8.pixelFrames).toBe(4)
  })
})

describe('A10 negative controls', () => {
  it('routes a clipped relay to its geometry/surface owners with no sequence-director writes', () => {
    const run = qualifiedRun()
    const revision = run.session.revision
    const before = JSON.stringify(run.session.committedDocument)
    const event = clippedRelayEvent()
    const result = routeCinematicFindings(a9Request(revision, 'gen-a10', [event]), {
      expectedRevision: revision,
    })
    expect(result.status).toBe('proposal-only')
    expect(result.authorization).toEqual({
      status: 'proposal-only', requestingRole: 'sequence-director',
      writesPerformed: false, rawEditBatchIncluded: false,
      fileOrExportOps: false, directorMeshRightsGranted: false,
    })
    expect(result.coverage.status).toBe('complete')
    const owners = result.routes.map((route) => route.role)
    expect(owners).toContain('geometry')
    expect(owners).toContain('surface')
    for (const route of result.routes) {
      expect(route.targetSet.partIds).toEqual(['cin-relay-05-lamp'])
      expect(route.proposal?.authorization.status).toBe('proposal-only')
      expect(route.proposal?.authorization.executionPermittedForRequestingRole).toBe(false)
      expect(route.evidence.appearanceMeasured).toBe(false)
    }
    const paged = pageCinematicFindingRoutes({ result })
    expect(paged.rows).toHaveLength(result.routes.length)
    const handoff = toFindingRoutingHandoffRows(result)
    expect(handoff).toHaveLength(result.routes.length)
    for (const row of handoff) {
      expect(row.writesPerformed).toBe(false)
      expect(row.dataOnly).toBe(true)
      expect(row.targetIds.length).toBeLessThanOrEqual(16)
      expect(row.focusIds.length).toBeLessThanOrEqual(16)
    }
    expect(() => assertCinematicRoleAuthorization({ role: 'sequence-director', execute: true })).toThrow()
    expect(() => assertCinematicRoleAuthorization({ role: 'sequence-director', commands: ['set-metadata'] })).toThrow()
    expect(() => assertCinematicRoleAuthorization({ role: 'unknown' })).toThrow()
    expect(JSON.stringify(run.session.committedDocument)).toBe(before)
    expect(run.session.revision).toBe(revision)
    expect(run.session.undoDepth).toBe(8)
    expect(run.ledger.renderCalls).toBe(0)
  })

  it('fails closed on stale revision across planner execution and read-only review libraries', () => {
    const { session, api, stamp } = setupSession(createScaffold())
    const planned = api.planCinematic!(recipeRequest(stamp, 0, 'animate-atmosphere', 'sequence-director', {
      scope: 'project', authorizeProjectSingleton: true, profile: 'retro-density',
      values: [{ frame: 0, value: 0 }, { frame: 816, value: 0.01 }],
    }))
    expect(planned.ok).toBe(true)
    const handle = planned.plan!.handle
    const dig = planned.plan!.digest
    const intervening = api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [{ type: 'set-property-key', clipId: CLIP_ID, targetKind: 'material',
        targetId: 'mat-eye-core', property: 'emissiveStrength', frame: 12, value: 1 }],
    })
    expect(intervening.ok).toBe(true)
    const before = JSON.stringify(session.committedDocument)
    expect(api.executeCinematicPlan!({ handle, digest: dig }).code).toBe('stale-revision')
    expect(JSON.stringify(session.committedDocument)).toBe(before)
    expect(session.revision).toBe(1)

    expect(() => analyzeShotRange(session.document, {
      baseRevision: 0, clipId: CLIP_ID, subjectIds: ['grp-craft'], maxSamples: 4,
    }, { currentRevision: () => session.revision })).toThrow(/stale/i)
    expect(() => planBeatContactSheets(session.document, {
      baseRevision: 0, clipId: CLIP_ID, subjectIds: ['grp-craft'], beats: STORYBOARD_BEATS, maxSamples: 4,
    }, { currentRevision: () => session.revision })).toThrow(/stale/i)
    const a8Stale = analyzeVisualReviewEvidence({ baseRevision: 0, frames: syntheticPixelFrames() }, {
      currentRevision: () => session.revision,
    })
    expect(a8Stale.status).toBe('stale-revision')
    expect(() => assertVisualReviewEvidenceFresh(a8Stale)).toThrow()
    expect(() => routeCinematicFindings(a9Request(0, stamp.generation, [clippedRelayEvent()]), {
      expectedRevision: session.revision,
    })).toThrow(/stale/i)
    expect(() => routeCinematicFindings(a9Request(0, stamp.generation, [clippedRelayEvent()]), {
      isCurrent: () => false,
    })).toThrow(/stale/i)
    expect(session.revision).toBe(1)
  })

  it('blocks a conflicting retime atomically and rejects competing plans as stale', () => {
    const { session, api, stamp } = setupSession(createScaffold())
    const base = {
      generation: stamp.generation, sequenceId: CLIP_ID, operation: 'retime-sequence',
      role: 'sequence-director', range: { startFrame: 0, endFrame: 816 },
    }
    const first = api.planCinematic!({ ...base, revision: 0, params: {
      durationDeltaSeconds: 4, rippleScope: 'selected', operationKind: 'insert-gap',
      atFrame: 360, protectedLanes: ['marker:cue-nav-check'],
    } })
    const competing = api.planCinematic!({ ...base, revision: 0, params: {
      durationDeltaSeconds: 6, rippleScope: 'selected', operationKind: 'insert-gap',
      atFrame: 360, protectedLanes: ['marker:cue-nav-check'],
    } })
    expect(first.plan?.status).toBe('ready')
    expect(competing.plan?.status).toBe('ready')
    expect(api.executeCinematicPlan!({ handle: first.plan!.handle, digest: first.plan!.digest }).ok).toBe(true)
    const before = JSON.stringify(session.committedDocument)
    expect(api.executeCinematicPlan!({ handle: competing.plan!.handle, digest: competing.plan!.digest }).code).toBe('stale-revision')
    const conflicted = api.planCinematic!({ ...base, revision: session.revision, params: {
      durationDeltaSeconds: 4, rippleScope: 'all', operationKind: 'insert-gap',
      atFrame: 360, protectedLanes: ['marker:cue-final-hold'],
    } })
    expect(conflicted.plan?.status).toBe('blocked')
    expect(conflicted.plan?.commands).toEqual([])
    expect(conflicted.plan?.diff.conflicts.map((c) => c.code)).toContain('retime-locked-dependency')
    expect(JSON.stringify(session.committedDocument)).toBe(before)
    expect(session.revision).toBe(1)
  })

  it('cancels independent review without findings, render calls or mutation', () => {
    const run = qualifiedRun()
    const revision = run.session.revision
    const before = JSON.stringify(run.session.committedDocument)
    const controller = new AbortController()
    controller.abort()
    const signal = controller.signal
    const options = { signal, currentRevision: () => revision }
    expect(() => analyzeShotRange(run.document, {
      baseRevision: revision, clipId: CLIP_ID, subjectIds: ['grp-craft'], maxSamples: 8,
    }, options)).toThrow(/cancel/i)
    expect(() => planBeatContactSheets(run.document, {
      baseRevision: revision, clipId: CLIP_ID, subjectIds: ['grp-craft'], beats: STORYBOARD_BEATS, maxSamples: 8,
    }, options)).toThrow(/cancel/i)
    const a8 = analyzeVisualReviewEvidence({
      baseRevision: revision, visibility: syntheticVisibilityEvidence(revision), frames: syntheticPixelFrames(),
    }, options)
    expect(a8.status).toBe('cancelled')
    expect(a8.findings).toEqual([])
    expect(a8.renderCalls).toBe(0)
    expect(() => assertVisualReviewEvidenceFresh(a8)).toThrow(/cancel/i)
    expect(() => routeCinematicFindings(a9Request(revision, 'gen-a10', [clippedRelayEvent()]), options))
      .toThrow(/cancel/i)
    expect(JSON.stringify(run.session.committedDocument)).toBe(before)
    expect(run.session.revision).toBe(revision)
  })
})

describe('A10 capability discovery and recipe rollback', () => {
  it('rolls back an unavailable geometry recipe through capability discovery while retaining read-only diagnostics and writer roles', () => {
    const run = qualifiedRun()
    const before = JSON.stringify(run.session.committedDocument)
    const catalog = listCinematicOperations()
    expect(catalog).toHaveLength(8)
    expect(catalog.filter((entry) => entry.available)).toHaveLength(7)
    const surfaceDetails = getCinematicOperation('generate-surface-details')
    expect(surfaceDetails.available).toBe(false)
    expect(surfaceDetails.plan).toBeNull()
    expect(surfaceDetails.commandTypes).toEqual([])
    expect(surfaceDetails.ownerRole).toBe('geometry')
    expect(surfaceDetails.authorizedRoles).toEqual(['geometry', 'surface'])

    const ctx = setupSession(structuredClone(run.document))
    const blocked = ctx.api.planCinematic!(recipeRequest(ctx.stamp, ctx.stamp.revision, 'generate-surface-details', 'sequence-director', {}))
    expect(blocked.ok).toBe(false)
    expect(blocked.code).toBe('operation-unavailable')
    expect(ctx.session.revision).toBe(ctx.stamp.revision)

    // Capability-discovered fallback: proposal-only A9 routing + read-only A6/A8 diagnostics.
    const fallback = routeCinematicFindings(a9Request(ctx.stamp.revision, ctx.stamp.generation, [clippedRelayEvent()]), {
      expectedRevision: ctx.stamp.revision,
    })
    expect(fallback.status).toBe('proposal-only')
    expect(fallback.routes.every((route) => route.proposal?.authorization.status === 'proposal-only')).toBe(true)
    const a6 = analyzeShotRange(run.document, {
      baseRevision: ctx.stamp.revision, clipId: CLIP_ID, subjectIds: ['cin-panel-flat'], maxSamples: 8,
    }, { currentRevision: () => ctx.stamp.revision })
    expect(a6.coverage.inspected).toBe(8)
    const a8 = analyzeVisualReviewEvidence({
      baseRevision: ctx.stamp.revision, frames: syntheticPixelFrames(),
    }, { currentRevision: () => ctx.stamp.revision })
    expect(a8.renderCalls).toBe(0)
    expect(a8.capabilityMatrix.find((row) => row.name === 'gpuPixelParity')?.status).toBe('UNAVAILABLE')

    // Existing writer roles stay intact after rollback; sequence-director stays read-only.
    expect(CINEMATIC_ROLE_CAPABILITIES['sequence-director'].readOnly).toBe(true)
    expect(CINEMATIC_ROLE_CAPABILITIES['reviewer'].readOnly).toBe(true)
    expect(CINEMATIC_ROLE_CAPABILITIES['geometry'].authoring).toBe(true)
    expect(CINEMATIC_ROLE_CAPABILITIES['surface'].authoring).toBe(true)
    expect(roleAllowsCommand('geometry', 'add-part')).toBe(true)
    expect(roleAllowsCommand('surface', 'fill-face')).toBe(true)
    expect(roleAllowsPath('geometry', 'inspect')).toBe(true)
    expect(roleAllowsPath('sequence-director', 'export')).toBe(false)
    expect(ctx.session.revision).toBe(ctx.stamp.revision)
    expect(ctx.renderCalls()).toBe(0)
    expect(JSON.stringify(run.session.committedDocument)).toBe(before)
  })
})
