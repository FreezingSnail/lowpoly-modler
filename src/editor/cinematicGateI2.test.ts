/**
 * I2 qualification gate (`lowpoly-modler-5pss.7.3`): director cut with linked
 * retiming and review on the synthetic I0 dressed fixture, headlessly.
 *
 * Method: clone `createCinematicFixtureDocument('dressed')` (34 s, 24 fps),
 * author M05 cuts for side entry / chase / scan / pullback / final hold and
 * three M10 camera rigs through the A4 `bind-camera-to-subject` recipe
 * (`cinematographer`), author constant-speed scan keys plus I1-style amber
 * relay / eye cue lanes and a protected unrelated lane through native edit
 * batches, then apply the A4 `retime-sequence` recipe (`sequence-director`)
 * to insert +4 s at 10 s (scan) at both 24 and 60 timebases.
 *
 * The M11 F1 gap (v45 collection records are not M04 time owners) requires an
 * explicit compensating `modify-camera-rig` batch after every retime/rate
 * conversion; this suite measures and publishes those exact commands rather
 * than hiding them. A6 `analyzeShotRange` is consumed both as a library and
 * through the registered `shot-analysis` wire query (4.6.1), with live-API
 * parity asserted below. No live scene, render, snapshot, export or GPU presentation is
 * used; headless CPU measurements and UNAVAILABLE desktop/GPU evidence are
 * recorded in docs/planning/2026-12-24-cinematics/evidence/7.3.md.
 */
import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import {
  clipPoseOverrides,
  documentClipCameraOptions,
  resolveClipTracks,
  sampleClipPose,
} from './animationPose'
import {
  blendSampledShotPoses,
  sampleShotCameraRig,
  validateShotBlendCompatibility,
} from './cameraRigs'
import {
  CINEMATIC_FIXTURE_CLIP_ID,
  cinematicOutputSampleCount,
  cinematicRelayLampId,
  cinematicRelayMaterialId,
  createCinematicFixtureDocument,
} from './cinematicFixture'
import { validateProjectDocument, type ProjectDocument, type Quaternion, type Vec3 } from './document'
import { LIGHT_PROPERTY_REGISTRY } from './lightEvaluation'
import { mapNestedInstanceFrame, nestedClipsById, nestedMarkerCues, withNestedInstances } from './nestedClips'
import { deriveShotRegions, shotRegionAtFrame } from './shotRegions'
import { BUILT_IN_TIME_OWNERS, enumerateTimeLanes } from './timeRemap'
import { EditorSession } from './session'
import { INSPECTION_QUERY_ALLOWED_FIELDS, MAX_BATCH_COMMANDS, type EditBatchResult } from '../scripting/editDsl'
import {
  CinematicPlanTimeDiff,
  reconcileCinematicPlanOutcome,
  type CinematicPlanCameraDiff,
} from '../scripting/cinematicPlanner'
import { createLiveEditorApi, type LiveEditorApi } from '../scripting/liveEditorApi'
import { analyzeShotRange, type ShotAnalysisReport } from '../scripting/shotAnalysis'
import { encodeProjectArchive, decodeProjectArchive } from '../storage/projectArchive'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import { deriveSceneClipRange } from '../export/shotResolution'
import { visiblePosedBounds } from '../export/turntableFraming'
import { overlayPropertyValue, resolvePropertyTracks, samplePropertyTracks } from './propertyLanes'

const CLIP_ID = CINEMATIC_FIXTURE_CLIP_ID
const SOURCE_BEAT_CLIP_ID = 'clip-i2-source-beat'
const CRAFT_ID = 'grp-craft'
const EYE_MATERIAL_ID = 'mat-eye-core'
const NAV_RED_MATERIAL_ID = 'mat-nav-red'
const CAMERA_APPROACH = 'shot-wide'
const CAMERA_SIDE = 'shot-side-entry'
const CAMERA_CHASE = 'shot-chase'
const CAMERA_SCAN = 'shot-scan'
const CAMERA_RELAY = 'shot-relay'
const CAMERA_EYE = 'shot-eye'
const CAMERA_PULLBACK = 'shot-pullback'
const RIG_CHASE = 'rig-i2-chase'
const RIG_SCAN = 'rig-i2-scan'
const RIG_PULLBACK = 'rig-i2-pullback'
const PROTECTED_PROP_LANE = `property:material:${NAV_RED_MATERIAL_ID}:emissiveStrength`
const PROTECTED_MARKER_LANE = 'marker:cue-nav-check'

/** Event times in seconds (identical across 24 and 60 timebases). */
const EVENT_SECONDS = {
  before: { amber: 19, eye: 22, holdStart: 31, end: 34, scanStart: 10, scanEnd: 15 },
  after: { amber: 23, eye: 26, holdStart: 35, end: 38, scanStart: 10, scanEnd: 19 },
} as const

const CUTS_24 = [
  { id: 'cut-approach', frame: 0, cameraId: CAMERA_APPROACH },
  { id: 'cut-side-entry', frame: 72, cameraId: CAMERA_SIDE },
  { id: 'cut-chase', frame: 144, cameraId: CAMERA_CHASE },
  { id: 'cut-scan', frame: 240, cameraId: CAMERA_SCAN },
  { id: 'cut-relay', frame: 456, cameraId: CAMERA_RELAY },
  { id: 'cut-eye', frame: 528, cameraId: CAMERA_EYE },
  { id: 'cut-pullback', frame: 600, cameraId: CAMERA_PULLBACK },
  { id: 'cut-final-hold', frame: 744, cameraId: CAMERA_APPROACH },
] as const

/** Rig active ranges in 24 fps source frames (A4 uses blendInterval end as endFrame). */
const RIG_RANGES_24 = [
  { id: RIG_CHASE, cameraId: CAMERA_CHASE, startFrame: 144, endFrame: 240 },
  { id: RIG_SCAN, cameraId: CAMERA_SCAN, startFrame: 240, endFrame: 456 },
  { id: RIG_PULLBACK, cameraId: CAMERA_PULLBACK, startFrame: 600, endFrame: 744 },
] as const

interface Timebase {
  readonly fps: 24 | 60
  readonly scale: number
  readonly endBefore: number
  readonly endAfter: number
  readonly insertAt: number
  readonly gap: number
  readonly amberBefore: number
  readonly amberAfter: number
  readonly eyeBefore: number
  readonly eyeAfter: number
  readonly holdStartBefore: number
  readonly holdStartAfter: number
}

const TB24: Timebase = {
  fps: 24, scale: 1, endBefore: 816, endAfter: 912, insertAt: 360, gap: 96,
  amberBefore: 456, amberAfter: 552, eyeBefore: 528, eyeAfter: 624,
  holdStartBefore: 744, holdStartAfter: 840,
}
const TB60: Timebase = {
  fps: 60, scale: 2.5, endBefore: 2040, endAfter: 2280, insertAt: 900, gap: 240,
  amberBefore: 1140, amberAfter: 1380, eyeBefore: 1320, eyeAfter: 1560,
  holdStartBefore: 1860, holdStartAfter: 2100,
}
const TIMEBASES = [TB24, TB60] as const
const f24 = (tb: Timebase, frame: number): number => frame * tb.scale

function clipOf(doc: ProjectDocument, clipId = CLIP_ID) {
  const clip = doc.clips.find((c) => c.id === clipId)
  if (!clip) throw new Error(`missing clip ${clipId}`)
  return clip
}

function assertNear(actual: number, expected: number, tol = 1e-7, label = 'value'): void {
  expect(Math.abs(actual - expected), `${label}: ${actual} vs ${expected}`).toBeLessThanOrEqual(tol)
}

function vecDist(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

function quatDot(a: Quaternion, b: Quaternion): number {
  return Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w)
}

function worldMatrix(doc: ProjectDocument, nodeId: string, frame: number, clip = clipOf(doc)): THREE.Matrix4 {
  const node = doc.groups.find((g) => g.id === nodeId) ?? doc.parts.find((p) => p.id === nodeId)
  if (!node) throw new Error(`missing node ${nodeId}`)
  return createNodeWorldMatrix(node, doc, clipPoseOverrides(doc, clip, frame))
}

function worldQuat(doc: ProjectDocument, nodeId: string, frame: number, clip = clipOf(doc)): THREE.Quaternion {
  const pos = new THREE.Vector3()
  const quat = new THREE.Quaternion()
  const scale = new THREE.Vector3()
  worldMatrix(doc, nodeId, frame, clip).decompose(pos, quat, scale)
  return quat
}

function worldPos(doc: ProjectDocument, nodeId: string, frame: number, clip = clipOf(doc)): Vec3 {
  const e = worldMatrix(doc, nodeId, frame, clip).elements
  return { x: e[12]!, y: e[13]!, z: e[14]! }
}

function propertyOverlay(doc: ProjectDocument, frame: number, clip = clipOf(doc)) {
  const lightIds = new Set(doc.lights?.map((l) => l.id) ?? [])
  const tracks = resolvePropertyTracks(doc, clip, {
    registry: LIGHT_PROPERTY_REGISTRY,
    targetExists: (kind, id) => kind === 'light' && lightIds.has(id),
  })
  return samplePropertyTracks(tracks, frame)
}

function propNumber(doc: ProjectDocument, frame: number, kind: 'material' | 'node', targetId: string, property: string): number {
  return overlayPropertyValue(propertyOverlay(doc, frame), kind, targetId, property) as number
}

/** Unmutated I0 dressed clone with M05 cuts, phase markers and a pullback saved camera. */
function createI2Scaffold(): ProjectDocument {
  const seed = createCinematicFixtureDocument('dressed')
  const doc: ProjectDocument = structuredClone(seed)
  doc.cameras = [
    ...(doc.cameras ?? []),
    {
      id: CAMERA_PULLBACK,
      name: 'Pull away (before final hold)',
      position: { x: 70, y: 50, z: 260 },
      target: { x: 0, y: 28, z: 50 },
      projection: 'perspective',
      fovDegrees: 42,
    },
  ]
  const clip = clipOf(doc)
  clip.cameraCuts = CUTS_24.map((c) => ({ ...c }))
  clip.markers = [
    ...(clip.markers ?? []),
    { id: 'cue-amber-start', name: 'Amber relay startup', frame: 456 },
    { id: 'cue-eye-wake', name: 'Core awakens', frame: 528 },
    { id: 'cue-pullback', name: 'Pull away', frame: 600 },
    { id: 'cue-final-hold', name: 'Final hold', frame: 744 },
    { id: 'cue-nav-check', name: 'Unrelated navigation cue', frame: 288 },
  ]
  return doc
}

interface DirectorBuild {
  readonly session: EditorSession
  readonly api: LiveEditorApi
  readonly batchSizes: number[]
  readonly rigDiffs: readonly CinematicPlanCameraDiff[]
  readonly seed: ProjectDocument
}

function executeBatch(session: EditorSession, api: LiveEditorApi, label: string, commands: import('../scripting/editDsl').EditCommand[]): void {
  const result: EditBatchResult = api.execute({
    dslVersion: 1,
    baseRevision: session.revision,
    label,
    commands: [...commands],
  })
  if (!result.ok) {
    throw new Error(`${label} rejected: ${result.issues.map((i) => `${i.code}@${i.path}: ${i.message}`).join('; ')}`)
  }
}

function a4Plan(
  api: LiveEditorApi,
  session: EditorSession,
  operation: string,
  role: string,
  params: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  const stamp = api.getInspectionStamp!()
  const planned = api.planCinematic!({
    generation: stamp.generation,
    revision: session.revision,
    sequenceId: CLIP_ID,
    operation,
    role,
    params,
    ...extra,
  })
  expect(planned.ok, planned.message).toBe(true)
  return planned.plan!
}

/** Author the 24 fps synthetic director cut through bounded native batches + A4 rig recipes. */
function buildDirectorCut24(): DirectorBuild {
  const seed = createCinematicFixtureDocument('dressed')
  const session = new EditorSession(createI2Scaffold())
  const api = createLiveEditorApi({ session })
  const batchSizes: number[] = []

  // Powered scan heading: local +Z aligned with the straight [240,360] travel
  // vector so engines (-Z local, glow discs at aft) face aft during travel.
  const scanVelocity = new THREE.Vector3(-22, -2, -8).normalize()
  const scanHeadingThree = new THREE.Quaternion().setFromUnitVectors(
    new THREE.Vector3(0, 0, 1),
    scanVelocity,
  )
  const scanHeading: Quaternion = {
    x: scanHeadingThree.x, y: scanHeadingThree.y, z: scanHeadingThree.z, w: scanHeadingThree.w,
  }
  const commands: import('../scripting/editDsl').EditCommand[] = [
    // Authored scan attitude keys at both ends of the constant-speed segment.
    { type: 'set-key', clipId: CLIP_ID, nodeId: CRAFT_ID, frame: 240,
      position: { x: 18, y: 32, z: 92 }, rotation: { ...scanHeading } },
    { type: 'set-key', clipId: CLIP_ID, nodeId: CRAFT_ID, frame: 360,
      position: { x: -4, y: 30, z: 84 }, rotation: { ...scanHeading } },
    // Nine staggered amber relay cues at 19 s (frame 456 + 6*(i-1)).
    ...Array.from({ length: 9 }, (_, i) => {
      const start = 456 + 6 * i
      return {
        type: 'replace-property-keys' as const,
        clipId: CLIP_ID,
        targetKind: 'material' as const,
        targetId: cinematicRelayMaterialId(i + 1),
        property: 'emissiveStrength' as const,
        keys: [
          { frame: 0, value: 0, easing: 'linear' as const },
          { frame: start - 1, value: 0, easing: 'linear' as const },
          { frame: start, value: 1, easing: 'linear' as const },
          { frame: start + 2, value: 0.15, easing: 'linear' as const },
          { frame: start + 4, value: 1, easing: 'linear' as const },
          { frame: 816, value: 1 },
        ],
      }
    }),
    // Dormant eye -> faint blue -> restrained pulse -> hold (22 s onset).
    {
      type: 'replace-property-keys', clipId: CLIP_ID,
      targetKind: 'material', targetId: EYE_MATERIAL_ID, property: 'emissive',
      keys: [
        { frame: 0, value: [0, 0, 0], easing: 'linear' },
        { frame: 528, value: [0, 0, 0], easing: 'linear' },
        { frame: 600, value: [0.04, 0.18, 0.55], easing: 'linear' },
        { frame: 816, value: [0.04, 0.18, 0.55] },
      ],
    },
    {
      type: 'replace-property-keys', clipId: CLIP_ID,
      targetKind: 'material', targetId: EYE_MATERIAL_ID, property: 'emissiveStrength',
      keys: [
        { frame: 0, value: 0, easing: 'linear' },
        { frame: 528, value: 0, easing: 'linear' },
        { frame: 564, value: 0.5, easing: 'linear' },
        { frame: 600, value: 0.9, easing: 'linear' },
        { frame: 624, value: 1.15, easing: 'linear' },
        { frame: 660, value: 1, easing: 'linear' },
        { frame: 816, value: 1 },
      ],
    },
    // Unrelated navigation lane protected from the retime ripple.
    {
      type: 'replace-property-keys', clipId: CLIP_ID,
      targetKind: 'material', targetId: NAV_RED_MATERIAL_ID, property: 'emissiveStrength',
      keys: [
        { frame: 0, value: 1, easing: 'linear' },
        { frame: 288, value: 1, easing: 'linear' },
        { frame: 816, value: 1 },
      ],
    },
  ]
  executeBatch(session, api, 'I2 director cues + constant-speed scan key', commands)
  batchSizes.push(commands.length)

  const rigSpecs = [
    {
      cameraId: CAMERA_CHASE, rigId: RIG_CHASE, profile: 'chase',
      offset: { x: 1.2, y: 2.2, z: -8 }, lens: { kind: 'fixed', fovDegrees: 50 },
      blendInterval: { startFrame: 144, endFrame: 240 },
      pullbackCameraId: CAMERA_SCAN, sampleFrames: [144, 192, 239],
      framingShift: undefined,
    },
    {
      cameraId: CAMERA_SCAN, rigId: RIG_SCAN, profile: 'shoulder',
      offset: { x: 1.6, y: 0.8, z: -4 }, lens: { kind: 'fixed', fovDegrees: 42 },
      blendInterval: { startFrame: 240, endFrame: 456 },
      pullbackCameraId: CAMERA_RELAY, sampleFrames: [240, 300, 456],
      framingShift: { x: 0.15, y: 0 },
    },
    {
      cameraId: CAMERA_PULLBACK, rigId: RIG_PULLBACK, profile: 'chase',
      offset: { x: 6, y: 4, z: -18 }, lens: { kind: 'fixed', fovDegrees: 42 },
      blendInterval: { startFrame: 600, endFrame: 744 },
      pullbackCameraId: CAMERA_APPROACH, sampleFrames: [600, 672, 744],
      framingShift: undefined,
    },
  ] as const

  const rigDiffs: CinematicPlanCameraDiff[] = []
  for (const spec of rigSpecs) {
    const plan = a4Plan(api, session, 'bind-camera-to-subject', 'cinematographer', {
      cameraId: spec.cameraId,
      subjectNodeId: CRAFT_ID,
      profile: spec.profile,
      offsetSpace: 'subject-local',
      offset: { ...spec.offset },
      lens: { ...spec.lens },
      ...(spec.framingShift === undefined ? {} : { framingShift: { ...spec.framingShift } }),
      blendInterval: { ...spec.blendInterval },
      pullbackCameraId: spec.pullbackCameraId,
      sampleFrames: [...spec.sampleFrames],
      rigId: spec.rigId,
    }, { nodeIds: [CRAFT_ID], range: { ...spec.blendInterval } })
    expect(plan.status, plan.diff.conflicts.map((c) => c.message).join(' | ')).toBe('ready')
    const executed = api.executeCinematicPlan!({ handle: plan.handle, digest: plan.digest, role: 'cinematographer' })
    expect(executed.ok, executed.message ?? '').toBe(true)
    expect(reconcileCinematicPlanOutcome(session.committedDocument, plan, session.revision).status).toBe('applied')
    batchSizes.push(plan.commands.length)
    if (plan.diff.cameraDiff) rigDiffs.push(plan.diff.cameraDiff)
  }
  return { session, api, batchSizes, rigDiffs, seed }
}

/** Convert the 24 fps director cut to 60 fps and compensate v45 rigs (M11 F1). */
function convertDirectorCutTo60(doc24: ProjectDocument): { session: EditorSession; api: LiveEditorApi } {
  const session = new EditorSession(structuredClone(doc24))
  const api = createLiveEditorApi({ session })
  executeBatch(session, api, 'I2 convert 24->60 timebase', [
    { type: 'remap-clip-time', clipId: CLIP_ID, operation: { kind: 'convert-fps', targetFps: 60 } },
  ])
  // M11 F1: M04 does not remap v45 cameraRigs; scale their active ranges explicitly.
  executeBatch(session, api, 'I2 F1 rig range compensation for 60 fps', RIG_RANGES_24.map((r) => ({
    type: 'modify-camera-rig' as const,
    rigId: r.id,
    rig: {
      ...session.document.cameraRigs!.find((candidate) => candidate.id === r.id)!,
      startFrame: f24(TB60, r.startFrame),
      endFrame: f24(TB60, r.endFrame),
    },
  })))
  return { session, api }
}

interface RetimeOutcome {
  readonly session: EditorSession
  readonly api: LiveEditorApi
  readonly timeDiff: CinematicPlanTimeDiff
  readonly compensation: import('../scripting/editDsl').EditCommand[]
  readonly dryRunRevision: number
}

/**
 * Apply A4 `retime-sequence` (+4 s insert at scan start) as one undo step,
 * then compensate M11 F1 v45 rig ranges as a second, explicitly documented
 * bounded batch.
 */
function applyDirectorRetime(session: EditorSession, api: LiveEditorApi, tb: Timebase): RetimeOutcome {
  const params = {
    durationDeltaSeconds: 4,
    rippleScope: 'selected',
    protectedLanes: [PROTECTED_PROP_LANE, PROTECTED_MARKER_LANE],
    operationKind: 'insert-gap',
    atFrame: tb.insertAt,
  }
  const range = { startFrame: 0, endFrame: tb.endBefore }
  const plan = a4Plan(api, session, 'retime-sequence', 'sequence-director', params, { range })
  // M04 read-only dry run of the exact A4 expansion (no undo, revision pinned).
  const dryRunRevision = session.revision
  const dry = api.execute({
    dslVersion: 1,
    baseRevision: dryRunRevision,
    commands: [{ ...plan.commands[0]!, dryRun: true } as import('../scripting/editDsl').EditCommand],
  })
  expect(dry.ok && dry.timeRemapDryRuns?.[0]?.before?.endFrame).toBe(tb.endBefore)
  expect(dry.ok && dry.timeRemapDryRuns?.[0]?.after?.endFrame).toBe(tb.endAfter)
  expect(session.revision).toBe(dryRunRevision)
  expect(plan.status, plan.diff.conflicts.map((c) => c.message).join(' | ')).toBe('ready')
  expect(plan.diff.timeDiff?.durationDeltaFrames).toBe(tb.gap)
  const timeDiff = plan.diff.timeDiff!
  const executed = api.executeCinematicPlan!({ handle: plan.handle, digest: plan.digest })
  expect(executed.ok, executed.message ?? '').toBe(true)
  expect(session.revision).toBe(dryRunRevision + 1)
  expect(reconcileCinematicPlanOutcome(session.committedDocument, plan, session.revision).status).toBe('applied')

  // M11 F1 follow-up: v45 cameraRigs are not M04 time owners.
  const compensation: import('../scripting/editDsl').EditCommand[] = RIG_RANGES_24.map((r) => {
    const before = session.document.cameraRigs!.find((candidate) => candidate.id === r.id)!
    const newStart = f24(tb, r.startFrame) + (f24(tb, r.startFrame) >= tb.insertAt ? tb.gap : 0)
    const newEnd = f24(tb, r.endFrame) + (f24(tb, r.endFrame) >= tb.insertAt ? tb.gap : 0)
    return {
      type: 'modify-camera-rig' as const,
      rigId: r.id,
      rig: { ...before, startFrame: newStart, endFrame: newEnd },
    }
  })
  executeBatch(session, api, 'I2 F1 rig range compensation after +4 s insert', compensation)
  return { session, api, timeDiff, compensation, dryRunRevision }
}

/** Frame signature used for parity checks across rate, retime and archive. */
interface I2Signature {
  readonly frame: number
  readonly craft: { position: Vec3; rotation: Quaternion } | null
  readonly properties: ReadonlyMap<string, number>
  readonly camera: {
    cameraId: string | null
    rigId: string | null
    eye: Vec3
    fovDegrees: number | null
    shift: { x: number; y: number }
  }
  readonly cues: readonly string[]
}

function signature(doc: ProjectDocument, frame: number, clip = clipOf(doc)): I2Signature {
  const pose = clipPoseOverrides(doc, clip, frame).get(CRAFT_ID) ?? null
  const overlay = propertyOverlay(doc, frame, clip)
  const properties = new Map<string, number>()
  for (const entry of overlay.values) {
    if (typeof entry.value === 'number') {
      properties.set(`${entry.targetKind}:${entry.targetId}:${entry.property}`, entry.value)
    }
  }
  const shot = sampleShotCameraRig(doc, clip, frame, documentClipCameraOptions(doc, clip))
  const cues = [
    ...(clip.markers ?? []).filter((m) => m.frame <= frame).map((m) => `${m.id}@${m.frame}`),
    ...(clip.cameraCuts ?? []).filter((c) => c.frame <= frame).map((c) => `${c.id}@${c.frame}`),
  ].sort()
  return {
    frame,
    craft: pose ? { position: { ...pose.position }, rotation: { ...pose.rotation } } : null,
    properties,
    camera: {
      cameraId: shot.cameraId,
      rigId: shot.rigId,
      eye: { ...shot.pose.eye },
      fovDegrees: shot.pose.fovDegrees ?? null,
      shift: { ...shot.pose.shift },
    },
    cues,
  }
}

function assertSignatureEqual(actual: I2Signature, expected: I2Signature, label: string): void {
  expect(actual.cues, `${label} cues`).toEqual(expected.cues)
  if (expected.craft === null) expect(actual.craft).toBeNull()
  else {
    assertNear(vecDist(actual.craft!.position, expected.craft.position), 0, 1e-8, `${label} craft.position`)
    expect(quatDot(actual.craft!.rotation, expected.craft.rotation), `${label} craft.rotation`).toBeGreaterThan(1 - 1e-10)
  }
  expect([...actual.properties.keys()].sort(), `${label} lane keys`).toEqual([...expected.properties.keys()].sort())
  for (const [key, value] of expected.properties) {
    assertNear(actual.properties.get(key)!, value, 1e-8, `${label} ${key}`)
  }
  expect(actual.camera.cameraId, `${label} cameraId`).toBe(expected.camera.cameraId)
  expect(actual.camera.rigId, `${label} rigId`).toBe(expected.camera.rigId)
  assertNear(vecDist(actual.camera.eye, expected.camera.eye), 0, 1e-8, `${label} camera.eye`)
  if (expected.camera.fovDegrees !== null) {
    assertNear(actual.camera.fovDegrees!, expected.camera.fovDegrees, 1e-8, `${label} camera.fov`)
  }
  assertNear(actual.camera.shift.x, expected.camera.shift.x, 1e-8, `${label} shift.x`)
  assertNear(actual.camera.shift.y, expected.camera.shift.y, 1e-8, `${label} shift.y`)
}

function shotSamples(doc: ProjectDocument, maxSamples: number): ShotAnalysisReport {
  return analyzeShotRange(doc, {
    baseRevision: 1,
    clipId: CLIP_ID,
    source: { kind: 'sequence' },
    subjectIds: [CRAFT_ID],
    width: 256,
    height: 256,
    maxSamples,
    safeInset: 0.05,
  })
}

describe('I2 director cut construction (synthetic I0 fixture clone)', () => {
  it('authors bounded native batches and A4 rigs without mutating the I0 seed', () => {
    const build = buildDirectorCut24()
    expect(build.seed).toEqual(createCinematicFixtureDocument('dressed'))
    expect(validateProjectDocument(build.session.document)).toEqual([])
    for (const size of build.batchSizes) expect(size).toBeLessThanOrEqual(MAX_BATCH_COMMANDS)
    expect(build.rigDiffs).toHaveLength(3)
    for (const diff of build.rigDiffs) {
      expect(diff.poses.length).toBeGreaterThan(0)
      expect(diff.seam.length).toBeGreaterThan(1)
    }
    expect(build.session.document.cameraRigs?.map((r) => r.id)).toEqual([RIG_CHASE, RIG_SCAN, RIG_PULLBACK])
    expect(clipOf(build.session.document).cameraCuts?.map((c) => c.frame)).toEqual(CUTS_24.map((c) => c.frame))
    expect(clipOf(build.session.document).endFrame).toBe(TB24.endBefore)
    console.info(`[I2 authoring] batchSizes=${build.batchSizes.join(',')} undoDepth=${build.session.undoDepth}`)
  })
})

describe('I2 before/after event times and linked retime diagnostics', () => {
  for (const tb of TIMEBASES) {
    it(`publishes exact 34 -> 38 s event times (+${tb.gap} frames) at ${tb.fps} fps`, () => {
      const base24 = buildDirectorCut24()
      const setup = tb.fps === 24
        ? { session: base24.session, api: base24.api }
        : convertDirectorCutTo60(base24.session.document)
      const before = setup.session.document
      expect(clipOf(before).fps ?? 24).toBe(tb.fps)
      expect(clipOf(before).endFrame).toBe(tb.endBefore)
      expect(clipOf(before).endFrame / tb.fps).toBe(EVENT_SECONDS.before.end)
      expect(clipOf(before).markers?.find((m) => m.id === 'cue-amber-start')?.frame).toBe(tb.amberBefore)
      expect(clipOf(before).markers?.find((m) => m.id === 'cue-eye-wake')?.frame).toBe(tb.eyeBefore)
      expect(clipOf(before).markers?.find((m) => m.id === 'cue-final-hold')?.frame).toBe(tb.holdStartBefore)
      expect(cinematicOutputSampleCount(tb.fps, EVENT_SECONDS.before.end)).toBe(tb.endBefore)
      // Cue alignment with authored property lanes before retime.
      expect(propNumber(before, tb.amberBefore - Math.round(f24(tb, 6)), 'material', cinematicRelayMaterialId(1), 'emissiveStrength')).toBe(0)
      expect(propNumber(before, tb.amberBefore, 'material', cinematicRelayMaterialId(1), 'emissiveStrength')).toBe(1)
      expect(propNumber(before, tb.eyeBefore - 1, 'material', EYE_MATERIAL_ID, 'emissiveStrength')).toBe(0)
      expect(propNumber(before, tb.eyeBefore, 'material', EYE_MATERIAL_ID, 'emissiveStrength')).toBe(0)
      expect(propNumber(before, tb.eyeBefore + f24(tb, 72), 'material', EYE_MATERIAL_ID, 'emissiveStrength')).toBeCloseTo(0.9, 8)

      // A4 retime-sequence: dry run pin + one undo step + explicit F1 compensation.
      const outcome = applyDirectorRetime(setup.session, setup.api, tb)
      const after = outcome.session.document
      const td = outcome.timeDiff
      expect(outcome.dryRunRevision).toBe(outcome.session.revision - 2) // retime + F1 compensation
      expect(td.durationDeltaSeconds).toBe(4)
      expect(td.durationDeltaFrames).toBe(tb.gap)
      expect(td.before!.endFrame).toBe(tb.endBefore)
      expect(td.after!.endFrame).toBe(tb.endAfter)
      expect(clipOf(after).endFrame).toBe(tb.endAfter)
      expect(clipOf(after).endFrame / tb.fps).toBe(EVENT_SECONDS.after.end)
      expect(cinematicOutputSampleCount(tb.fps, EVENT_SECONDS.after.end)).toBe(tb.endAfter)
      expect(clipOf(after).markers?.find((m) => m.id === 'cue-amber-start')?.frame).toBe(tb.amberAfter)
      expect(clipOf(after).markers?.find((m) => m.id === 'cue-eye-wake')?.frame).toBe(tb.eyeAfter)
      expect(clipOf(after).markers?.find((m) => m.id === 'cue-final-hold')?.frame).toBe(tb.holdStartAfter)
      expect(clipOf(after).markers?.find((m) => m.id === 'cue-nav-check')?.frame).toBe(f24(tb, 288))
      expect(td.linkedCues.find((c) => c.id === 'cue-amber-start')).toMatchObject({
        beforeFrame: tb.amberBefore, afterFrame: tb.amberAfter,
      })
      expect(td.linkedCues.find((c) => c.id === 'cue-eye-wake')).toMatchObject({
        beforeFrame: tb.eyeBefore, afterFrame: tb.eyeAfter,
      })
      expect(td.linkedCues.find((c) => c.id === 'cue-final-hold')).toMatchObject({
        beforeFrame: tb.holdStartBefore, afterFrame: tb.holdStartAfter,
      })
      expect(td.untouchedLaneIds).toEqual(expect.arrayContaining([PROTECTED_PROP_LANE, PROTECTED_MARKER_LANE]))
      expect(td.warnings).toEqual([])
      expect(validateProjectDocument(after)).toEqual([])

      // Framing of the compensated M11 F1 rig ranges.
      expect(after.cameraRigs?.map((r) => [r.id, r.startFrame, r.endFrame])).toEqual([
        [RIG_CHASE, f24(tb, 144), f24(tb, 240)],
        [RIG_SCAN, f24(tb, 240), f24(tb, 456) + tb.gap],
        [RIG_PULLBACK, f24(tb, 600) + tb.gap, f24(tb, 744) + tb.gap],
      ])
      // Published evidence table (exact frame and second values at this rate).
      console.info(
        `[I2 ${tb.fps}fps] total ${tb.endBefore}->${tb.endAfter} frames ` +
        `(${EVENT_SECONDS.before.end}s->${EVENT_SECONDS.after.end}s, +${tb.gap}); ` +
        `amber ${tb.amberBefore}->${tb.amberAfter} (19s->23s); ` +
        `eye ${tb.eyeBefore}->${tb.eyeAfter} (22s->26s); ` +
        `final hold [${tb.holdStartBefore},${tb.endBefore})->[${tb.holdStartAfter},${tb.endAfter}) ` +
        `(31-34s->35-38s); cuts ${td.cuts.map((c) => `${c.beforeFrame}->${c.afterFrame}`).join(',')}`,
      )
    })
  }
})

describe('I2 linked cue parity and downstream relative beats', () => {
  for (const tb of TIMEBASES) {
    it(`defers amber 4 s and eye 4 s while keeping downstream relative beats intact at ${tb.fps} fps`, () => {
      const base24 = buildDirectorCut24()
      const setup = tb.fps === 24
        ? { session: base24.session, api: base24.api }
        : convertDirectorCutTo60(base24.session.document)
      const before = setup.session.document
      const after = applyDirectorRetime(setup.session, setup.api, tb).session.document
      const shift = tb.gap

      // Nine amber relays: identical stagger (+6 frames @24 = +15 @60), deferred by +4 s.
      for (let i = 1; i <= 9; i += 1) {
        const startBefore = f24(tb, 456 + 6 * (i - 1))
        const startAfter = startBefore + shift
        expect(propNumber(before, startBefore - Math.round(f24(tb, 6)), 'material', cinematicRelayMaterialId(i), 'emissiveStrength')).toBe(0)
        expect(propNumber(before, startBefore, 'material', cinematicRelayMaterialId(i), 'emissiveStrength')).toBe(1)
        expect(propNumber(after, startAfter - Math.round(f24(tb, 6)), 'material', cinematicRelayMaterialId(i), 'emissiveStrength')).toBe(0)
        expect(propNumber(after, startAfter, 'material', cinematicRelayMaterialId(i), 'emissiveStrength')).toBe(1)
        expect(propNumber(after, startAfter + Math.round(f24(tb, 2)), 'material', cinematicRelayMaterialId(i), 'emissiveStrength')).toBeCloseTo(0.15, 6)
        expect(propNumber(after, startAfter + Math.round(f24(tb, 4)), 'material', cinematicRelayMaterialId(i), 'emissiveStrength')).toBe(1)
        expect(propNumber(after, tb.endAfter - 1, 'material', cinematicRelayMaterialId(i), 'emissiveStrength')).toBe(1)
        expect(propNumber(after, tb.endAfter, 'material', cinematicRelayMaterialId(i), 'emissiveStrength')).toBe(1)
        expect(clipOf(after).markers?.find((m) => m.id === 'marker-beat-06')?.frame).toBe(tb.amberAfter)
      }
      // Eye: black -> faint blue -> pulse -> hold, all keyed +gap.
      const eyeAt = (doc: ProjectDocument, frame: number) =>
        propNumber(doc, frame, 'material', EYE_MATERIAL_ID, 'emissiveStrength')
      for (const offset of [0, 36, 72, 96, 132, 288]) {
        const sourceFrame = tb.eyeBefore + f24(tb, offset)
        assertNear(eyeAt(after, sourceFrame + shift), eyeAt(before, sourceFrame), 1e-8, `eye @${sourceFrame}+${shift}`)
      }
      expect(eyeAt(after, tb.eyeAfter - 1)).toBe(0)
      expect(eyeAt(after, tb.eyeAfter + f24(tb, 72))).toBeCloseTo(0.9, 8)
      expect(eyeAt(after, tb.eyeAfter + f24(tb, 96))).toBeCloseTo(1.15, 8)
      expect(eyeAt(after, tb.endAfter - 1)).toBe(1)
      expect(eyeAt(after, tb.endAfter)).toBe(1)
      // Marker ordering preserved (beat + cue aliases may share a beat frame).
      const markerFrames = (clipOf(after).markers ?? []).map((m) => m.frame).sort((a, b) => a - b)
      expect(markerFrames.every((frame, i) => i === 0 || frame >= markerFrames[i - 1])).toBe(true)
      const beatFrames = (clipOf(after).markers ?? [])
        .filter((m) => m.id.startsWith('marker-beat-'))
        .map((m) => m.frame)
        .sort((a, b) => a - b)
      expect(beatFrames.every((frame, i) => i === 0 || frame > beatFrames[i - 1])).toBe(true)
    })
  }
})

describe('I2 constant-speed segment travel and engine facing', () => {
  for (const tb of TIMEBASES) {
    it(`preserves constant scan speed and aft-facing engines across the +4 s insert at ${tb.fps} fps`, () => {
      const base24 = buildDirectorCut24()
      const setup = tb.fps === 24
        ? { session: base24.session, api: base24.api }
        : convertDirectorCutTo60(base24.session.document)
      const before = setup.session.document
      const after = applyDirectorRetime(setup.session, setup.api, tb).session.document

      // Insert-gap at 15 s stretches the single linear scan segment
      // [240,360] @24 (5 s) to [240,456] @24 (9 s): identical travel distance,
      // uniform (slower) constant speed throughout, and downstream cues +4 s.
      const start = f24(tb, 240)
      const endBefore = f24(tb, 360)
      const endAfter = endBefore + tb.gap
      const durationBefore = (endBefore - start) / tb.fps
      const durationAfter = (endAfter - start) / tb.fps
      const steps = 12
      const positionsBefore = Array.from({ length: steps + 1 }, (_, i) =>
        worldPos(before, CRAFT_ID, start + (i * (endBefore - start)) / steps))
      const positionsAfter = Array.from({ length: steps + 1 }, (_, i) =>
        worldPos(after, CRAFT_ID, start + (i * (endAfter - start)) / steps))
      const totalLength = positionsBefore.slice(1).reduce(
        (sum, p, i) => sum + vecDist(positionsBefore[i]!, p), 0,
      )
      const speedBefore = totalLength / durationBefore
      const speedAfter = totalLength / durationAfter
      assertNear(speedAfter * durationAfter, speedBefore * durationBefore, 1e-8, 'equal travel distance')
      expect(durationAfter - durationBefore).toBeCloseTo(4, 9)
      expect(speedBefore).toBeGreaterThan(4)
      expect(speedAfter).toBeGreaterThan(2)
      expect(speedAfter).toBeLessThan(speedBefore)

      // Constant-speed: equal time steps move equal distances on both clocks.
      let maxStepError = 0
      for (let i = 1; i <= steps; i += 1) {
        const dB = vecDist(positionsBefore[i - 1]!, positionsBefore[i]!)
        const dA = vecDist(positionsAfter[i - 1]!, positionsAfter[i]!)
        const expectedB = totalLength / steps
        const expectedA = totalLength / steps
        maxStepError = Math.max(maxStepError, Math.abs(dB - expectedB), Math.abs(dA - expectedA))
        assertNear(dB, expectedB, 1e-6, `constant speed before step ${i}`)
        assertNear(dA, expectedA, 1e-6, `constant speed after step ${i}`)
        assertNear(vecDist(positionsBefore[i]!, positionsAfter[i]!), 0, 1e-8, `scan path @step ${i}`)
      }
      expect(maxStepError).toBeLessThan(1e-6)

      // Powered travel: craft nose (+Z local = travel forward) aligns with velocity;
      // engine glow (-Z local) faces aft (opposite velocity) at every powered sample.
      for (let i = 1; i <= steps; i += 1) {
        const frameAfter = start + (i * (endAfter - start)) / steps
        const frameBefore = start + (i * (endBefore - start)) / steps
        for (const [doc, frame, positions] of [
          [before, frameBefore, positionsBefore],
          [after, frameAfter, positionsAfter],
        ] as const) {
          const a = positions[i - 1]!
          const b = positions[i]!
          const velocity = new THREE.Vector3(b.x - a.x, b.y - a.y, b.z - a.z).normalize()
          const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(worldQuat(doc, CRAFT_ID, frame))
          const engineAft = new THREE.Vector3(0, 0, -1).applyQuaternion(worldQuat(doc, CRAFT_ID, frame))
          expect(forward.dot(velocity), `engine facing forward @${frame}`).toBeGreaterThan(0.9999)
          expect(engineAft.dot(velocity), `engine glow aft @${frame}`).toBeLessThan(-0.9999)
        }
      }
      console.info(
        `[I2 ${tb.fps}fps] scan travel ${start}->${endBefore} (${durationBefore.toFixed(3)} s, ` +
        `${speedBefore.toFixed(4)} m/s) -> ${start}->${endAfter} (${durationAfter.toFixed(3)} s, ` +
        `${speedAfter.toFixed(4)} m/s), ${totalLength.toFixed(4)} m, max step error ${maxStepError.toExponential(3)} m`,
      )
    })
  }
})

describe('I2 cut and blend continuity', () => {
  for (const tb of TIMEBASES) {
    it(`keeps M05 regions, rig ownership and authored-cut blend continuity at ${tb.fps} fps`, () => {
      const base24 = buildDirectorCut24()
      const setup = tb.fps === 24
        ? { session: base24.session, api: base24.api }
        : convertDirectorCutTo60(base24.session.document)
      const before = setup.session.document
      const after = applyDirectorRetime(setup.session, setup.api, tb).session.document

      const regionsBefore = deriveShotRegions(clipOf(before))
      const regionsAfter = deriveShotRegions(clipOf(after))
      expect(regionsAfter.map((r) => r.cameraId)).toEqual(regionsBefore.map((r) => r.cameraId))
      expect(regionsAfter.map((r) => r.startFrame)).toEqual(
        regionsBefore.map((r) => (r.startFrame >= tb.insertAt ? r.startFrame + tb.gap : r.startFrame)),
      )
      expect(shotRegionAtFrame(regionsAfter, tb.insertAt + tb.gap / 2, tb.endAfter).cameraId).toBe(CAMERA_SCAN)
      expect(shotRegionAtFrame(regionsAfter, tb.amberAfter, tb.endAfter).cameraId).toBe(CAMERA_RELAY)

      // Rig ownership at representative beats before and at equivalent craft poses after.
      const checks = [
        { source24: 192, after24: 192, rig: RIG_CHASE, camera: CAMERA_CHASE },
        { source24: 300, after24: 348, rig: RIG_SCAN, camera: CAMERA_SCAN },
        { source24: 672, after24: 768, rig: RIG_PULLBACK, camera: CAMERA_PULLBACK },
        { source24: 780, after24: 876, rig: null, camera: CAMERA_APPROACH },
      ]
      for (const check of checks) {
        const preFrame = f24(tb, check.source24)
        const postFrame = f24(tb, check.after24)
        assertNear(vecDist(worldPos(before, CRAFT_ID, preFrame), worldPos(after, CRAFT_ID, postFrame)), 0, 1e-8, `equivalent craft pose @${preFrame}->${postFrame}`)
        const pre = sampleShotCameraRig(before, clipOf(before), preFrame, documentClipCameraOptions(before, clipOf(before)))
        const post = sampleShotCameraRig(after, clipOf(after), postFrame, documentClipCameraOptions(after, clipOf(after)))
        expect(pre.cameraId, `before camera @${preFrame}`).toBe(check.camera)
        expect(post.cameraId, `after camera @${postFrame}`).toBe(check.camera)
        expect(pre.rigId, `before rig @${preFrame}`).toBe(check.rig)
        expect(post.rigId, `after rig @${postFrame}`).toBe(check.rig)
        assertNear(vecDist(post.pose.eye, pre.pose.eye), 0, 1e-8, `rig framing eye @${preFrame}->${postFrame}`)
        if (pre.pose.fovDegrees !== null) {
          assertNear(post.pose.fovDegrees!, pre.pose.fovDegrees, 1e-8, `rig lens @${preFrame}->${postFrame}`)
        }
      }

      // Blend continuity across every cut (both sides, linear eye, shortest-arc rotation, horizon).
      const spanHalf = f24(tb, 4)
      for (const region of regionsAfter.slice(1)) {
        const cut = region.startFrame
        const a = sampleShotCameraRig(after, clipOf(after), cut - 1, documentClipCameraOptions(after, clipOf(after))).pose
        const b = sampleShotCameraRig(after, clipOf(after), cut, documentClipCameraOptions(after, clipOf(after))).pose
        validateShotBlendCompatibility(a, b)
        expect(blendSampledShotPoses(a, b, 0).eye).toEqual(a.eye)
        expect(blendSampledShotPoses(a, b, 1).eye).toEqual(b.eye)
        let previous = blendSampledShotPoses(a, b, 0)
        for (let step = 1; step <= 5; step += 1) {
          const t = step / 5
          const blended = blendSampledShotPoses(a, b, t)
          const expectedEye = new THREE.Vector3(a.eye.x, a.eye.y, a.eye.z)
            .lerp(new THREE.Vector3(b.eye.x, b.eye.y, b.eye.z), t)
          assertNear(vecDist(blended.eye, expectedEye), 0, 1e-7, `blend eye @cut ${cut}`)
          expect(quatDot(blended.rotation, previous.rotation), `blend rot @cut ${cut}`).toBeGreaterThan(0.97)
          expect(
            blended.up.x * previous.up.x + blended.up.y * previous.up.y + blended.up.z * previous.up.z,
            `blend horizon @cut ${cut}`,
          ).toBeGreaterThan(0.95)
          previous = blended
        }
        expect(cut - spanHalf).toBeGreaterThanOrEqual(0)
        expect(cut - 1).toBeLessThan(cut)
      }
      console.info(
        `[I2 ${tb.fps}fps] regions ${regionsAfter.map((r) => `${r.cameraId}@${r.startFrame}`).join(',')}; ` +
        `blends verified on ${regionsAfter.length - 1} authored cuts`,
      )
    })
  }
})

describe('I2 mixed-rate nested alignment and retime collision refusal', () => {
  it('aligns a 60 fps nested source inside the 24 fps retimed master and rejects a gap crossing it', () => {
    const base = buildDirectorCut24()
    const retimed = applyDirectorRetime(base.session, base.api, TB24).session.document
    // Add a 24 fps source clip with a pose key and cue marker, then convert to 60 fps.
    const withSource = structuredClone(retimed)
    withSource.clips.push({
      id: SOURCE_BEAT_CLIP_ID,
      name: 'I2 nested relay beat (24 fps source)',
      endFrame: 96,
      loop: false,
      tracks: [{
        nodeId: cinematicRelayLampId(1),
        keys: [
          { frame: 0, position: { x: -32, y: 8, z: 128.8 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
          { frame: 48, position: { x: -32, y: 9.2, z: 128.8 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
        ],
      }],
      markers: [{ id: 'cue-source-beat', name: 'Nested relay beat', frame: 24 }],
    })
    let session = new EditorSession(withSource)
    let api = createLiveEditorApi({ session })
    executeBatch(session, api, 'I2 convert nested source to 60 fps', [
      { type: 'remap-clip-time', clipId: SOURCE_BEAT_CLIP_ID, operation: { kind: 'convert-fps', targetFps: 60 } },
    ])
    const sourceClip = clipOf(session.document, SOURCE_BEAT_CLIP_ID)
    expect(sourceClip.fps).toBe(60)
    expect(sourceClip.endFrame).toBe(240)
    expect(sourceClip.markers?.[0]?.frame).toBe(60)

    const instance = { id: 'inst-i2-beat', sourceClipId: SOURCE_BEAT_CLIP_ID, startFrame: 792 }
    expect(session.apply((doc) => ({
      ...doc,
      clips: doc.clips.map((c) => c.id === CLIP_ID ? withNestedInstances(c, [instance]) : c),
    }), 'I2 nest 60 fps source in 24 fps master')).toBe(true)
    const nested = session.document
    const parentClip = clipOf(nested)
    const nestedSource = clipOf(nested, SOURCE_BEAT_CLIP_ID)
    for (let k = 0; k <= 16; k += 4) {
      const parentFrame = instance.startFrame + k
      const mapping = mapNestedInstanceFrame(parentClip, nestedSource, instance, parentFrame)!
      assertNear(mapping.sourceFrame, 2.5 * k, 1e-9, `mixed-rate source frame @${parentFrame}`)
      const nestedPose = clipPoseOverrides(nested, parentClip, parentFrame).get(cinematicRelayLampId(1))!
      const sourcePose = sampleClipPose(resolveClipTracks(nested, nestedSource), mapping.sourceFrame)
        .get(cinematicRelayLampId(1))!
      assertNear(vecDist(nestedPose.position, sourcePose.position), 0, 1e-9, `nested alignment @${parentFrame}`)
    }
    const cues = nestedMarkerCues(parentClip, nestedClipsById(nested.clips))
    expect(cues).toHaveLength(1)
    assertNear(
      cues[0]!.parentFrame,
      instance.startFrame + (sourceClip.markers![0].frame / 60) * 24,
      1e-9,
      'mixed-rate cue mapping',
    )

    // Negative control: a new insert-gap crossing the nested instance is rejected atomically.
    const beforeJson = JSON.stringify(session.document)
    const rev = session.revision
    const crossing = a4Plan(api, session, 'retime-sequence', 'sequence-director', {
      durationDeltaSeconds: 4, rippleScope: 'all', operationKind: 'insert-gap',
      atFrame: instance.startFrame + 24,
    }, { range: { startFrame: 0, endFrame: parentClip.endFrame } })
    expect(crossing.status).toBe('blocked')
    expect(crossing.diff.conflicts.map((c) => c.code)).toContain('retime-remap-apply-failed')
    expect(JSON.stringify(session.document)).toBe(beforeJson)
    expect(session.revision).toBe(rev)
  })
})

describe('I2 shot samples via analyzeShotRange (A6 library path)', () => {
  for (const tb of TIMEBASES) {
    it(`publishes scheduled/inspected/omitted/unknown counts and worst frames at ${tb.fps} fps`, () => {
      const base24 = buildDirectorCut24()
      const setup = tb.fps === 24
        ? { session: base24.session, api: base24.api }
        : convertDirectorCutTo60(base24.session.document)
      const beforeDoc = setup.session.document
      const renderCalls = { count: 0 }
      const originalRender = setup.api.renderScene
      setup.api.renderScene = (...args) => {
        renderCalls.count++
        return originalRender(...args)
      }
      const maxSamples = tb.fps === 24 ? 48 : 64
      const before = shotSamples(beforeDoc, maxSamples)
      const outcome = applyDirectorRetime(setup.session, setup.api, tb)
      const after = shotSamples(outcome.session.document, maxSamples)
      expect(renderCalls.count, 'no unrequested render jobs').toBe(0)

      for (const report of [before, after]) {
        expect(report.coverage.scheduled).toBe(
          report.coverage.inspected + report.coverage.omitted + report.coverage.unavailable,
        )
        expect(report.coverage.inspected).toBeGreaterThan(0)
        expect(report.coverage.omitted).toBeGreaterThan(0)
        expect(report.coverage.scheduled).toBe(report.timing.endFrame + 1) // half-open outputs + independent terminal sample
        expect(['sampled-pass', 'fail', 'unknown']).toContain(report.verdict)
        // 3.30: with subject-relevant near/far all selected samples evaluate;
        // omitted non-anchor outputs are disclosed by coverage.omitted.
        expect(report.coverage.incompleteReasons).toEqual([])
        expect(report.findings.some((f) => f.kind === 'depth-unavailable')).toBe(false)
        expect(report.cutTransitions.length).toBeGreaterThan(0)
        expect(report.beats.length).toBeGreaterThan(0)
        for (const beat of report.beats) {
          expect(beat.scheduled).toBe(beat.inspected + beat.omitted + beat.unavailable)
        }
        // A6 library consumes the same M10 rig evaluator as sampleShotCameraRig.
        const rigSample = report.samples.find((s) =>
          s.cameraId === CAMERA_CHASE || s.cameraId === CAMERA_SCAN || s.cameraId === CAMERA_PULLBACK,
        )
        expect(rigSample).toBeDefined()
        const doc = report === before ? beforeDoc : outcome.session.document
        const clip = clipOf(doc)
        const expected = sampleShotCameraRig(doc, clip, rigSample!.sourceFrame, documentClipCameraOptions(doc, clip))
        assertNear(vecDist(rigSample!.camera.eye, expected.pose.eye), 0, 1e-6, `A6 rig eye @${rigSample!.sourceFrame}`)
      }
      // A6 scheduled duration includes the independent terminal sample.
      expect(after.timing.durationSeconds).toBeCloseTo((tb.endAfter + 1) / tb.fps, 9)
      expect(before.timing.durationSeconds).toBeCloseTo((tb.endBefore + 1) / tb.fps, 9)
      expect(after.cutTransitions.map((t) => t.cutFrame)).toEqual(
        before.cutTransitions.map((t) => (t.cutFrame >= tb.insertAt ? t.cutFrame + tb.gap : t.cutFrame)),
      )
      const row = (r: ShotAnalysisReport) =>
        `${r.verdict} ${r.coverage.scheduled}/${r.coverage.inspected}/${r.coverage.omitted}/${r.coverage.unavailable} ` +
        `cuts=${r.cutTransitions.length} findings=${r.findings.length} worstEdge=${r.beats
          .map((b) => b.worst.edgeClearance?.minPx)
          .filter((v): v is number => v !== undefined)
          .reduce((a, b) => Math.min(a, b), Infinity)
          .toFixed(1)}px`
      const findings = (r: ShotAnalysisReport) => {
        const byKind = new Map<string, number>()
        for (const finding of r.findings) byKind.set(`${finding.kind}:${finding.severity}`, (byKind.get(`${finding.kind}:${finding.severity}`) ?? 0) + 1)
        const worstCrop = r.findings.filter((f) => f.kind === 'edge-crop')
          .sort((a, b) => Math.abs(b.measured ?? 0) - Math.abs(a.measured ?? 0))[0]
        const worstDepth = r.findings.find((f) => f.kind === 'depth-unavailable')
        const worstSpeed = r.beats.map((b) => b.worst.worldSpeed).filter((v): v is NonNullable<typeof v> => v !== null)
          .sort((a, b) => b.mps - a.mps)[0]
        return `${[...byKind.entries()].map(([k, v]) => `${k}=${v}`).join(',')} ` +
          `worstCrop=${worstCrop?.sampleId}@${worstCrop?.sourceFrame}:${worstCrop?.measured}px ` +
          `firstDepth=${worstDepth?.sampleId}@${worstDepth?.sourceFrame} ` +
          `worstWorldSpeed=${worstSpeed?.sampleId}:${worstSpeed?.mps.toFixed(3)}m/s`
      }
      console.info(`[I2 ${tb.fps}fps] shotAnalysis before: ${row(before)} | after: ${row(after)}`)
      console.info(`[I2 ${tb.fps}fps] findings after: ${findings(after)}`)
    })
  }
})

describe('I2 reversibility, archive reload and unchanged unrelated state', () => {
  it('reverses A4 retime with one undo/redo and round-trips through the archive', () => {
    const base = buildDirectorCut24()
    const preRetime = structuredClone(base.session.document)
    const outcome = applyDirectorRetime(base.session, base.api, TB24)
    // Rewind the F1 compensation, then verify the A4 retime itself is one step.
    expect(base.session.undo()).toBe(true)
    const postRetime = structuredClone(base.session.document)
    expect(clipOf(postRetime).endFrame).toBe(TB24.endAfter)
    expect(base.session.undo()).toBe(true) // one undo of the A4 retime
    expect(base.session.document).toEqual(preRetime)
    expect(base.session.redo()).toBe(true) // one redo of the A4 retime
    expect(base.session.document).toEqual(postRetime)
    expect(base.session.redo()).toBe(true)
    expect(base.session.document).toEqual(outcome.session.document)

    // Archive save/reload of the fully retimed + compensated director cut.
    const archive = encodeProjectArchive(base.session.document)
    const reopened = decodeProjectArchive(archive)
    expect(validateProjectDocument(reopened)).toEqual([])
    expect(encodeProjectArchive(reopened)).toEqual(archive)
    expect(clipOf(reopened)).toEqual(clipOf(base.session.document))
    expect(reopened.cameraRigs).toEqual(base.session.document.cameraRigs)
    for (const frame of [0, 72, 240, 336, 456, 552, 624, 840, 911, 912]) {
      assertSignatureEqual(signature(reopened, frame), signature(base.session.document, frame), `archive @${frame}`)
    }
  })

  it('leaves unrelated tracks, properties, geometry and presentation byte-identical', () => {
    const base = buildDirectorCut24()
    const before = base.session.document
    const outcome = applyDirectorRetime(base.session, base.api, TB24)
    const after = outcome.session.document
    const laneOf = (doc: ProjectDocument, laneId: string) =>
      doc.clips[0].propertyTracks?.find((l) => `${l.targetKind}:${l.targetId}:${l.property}` === laneId)
    expect(laneOf(after, PROTECTED_PROP_LANE)).toEqual(laneOf(before, PROTECTED_PROP_LANE))
    for (const frame of [0, 240, 288, 456, 600, 744, 815, 816, 912]) {
      expect(propNumber(after, frame, 'material', NAV_RED_MATERIAL_ID, 'emissiveStrength')).toBe(1)
    }
    expect(clipOf(after).markers?.find((m) => m.id === 'cue-nav-check')?.frame)
      .toBe(clipOf(before).markers?.find((m) => m.id === 'cue-nav-check')?.frame)
    expect(after.parts).toEqual(before.parts)
    expect(after.groups).toEqual(before.groups)
    expect(after.materials).toEqual(before.materials)
    expect(after.cameras).toEqual(before.cameras)
    expect(after.lights).toEqual(before.lights)
    expect(after.presentation).toEqual(before.presentation)
    expect(after.textures).toEqual(before.textures)
    // M11 F1 is explicit: v45 collections are absent from M04's time-owner registry.
    expect(outcome.compensation).toHaveLength(RIG_RANGES_24.length)
  })

  it('rejects locked/protected lane conflicts atomically', () => {
    const base = buildDirectorCut24()
    const rev = base.session.revision
    const before = JSON.stringify(base.session.document)
    const plan = a4Plan(base.api, base.session, 'retime-sequence', 'sequence-director', {
      durationDeltaSeconds: 4, rippleScope: 'all',
      protectedLanes: [PROTECTED_PROP_LANE],
      operationKind: 'insert-gap', atFrame: TB24.insertAt,
    }, { range: { startFrame: 0, endFrame: TB24.endBefore } })
    expect(plan.status).toBe('blocked')
    expect(plan.diff.conflicts.map((c) => c.code)).toContain('retime-locked-dependency')
    expect(plan.commands).toEqual([])
    expect(JSON.stringify(base.session.document)).toBe(before)
    expect(base.session.revision).toBe(rev)
  })
})

describe('I2 diagnostics: framing/rig comparison, registration pins and headless CPU timing', () => {
  it('publishes sampled framing/rig values and documents the F1 gap + A6 registration', () => {
    const t0 = performance.now()
    const base = buildDirectorCut24()
    const tAuthor = performance.now() - t0
    const before = base.session.document
    const t1 = performance.now()
    const outcome = applyDirectorRetime(base.session, base.api, TB24)
    const tRetime = performance.now() - t1
    const after = outcome.session.document

    // M11 F1 pin: v45 document collections are not M04 time owners.
    const ownerKinds = BUILT_IN_TIME_OWNERS.map((o) => o.kind)
    expect(ownerKinds).not.toContain('camera-rig')
    expect(ownerKinds).not.toContain('path-constraint')
    expect(ownerKinds).not.toContain('bezier-route')
    const lanesBefore = enumerateTimeLanes(clipOf(before))
    expect(lanesBefore.lanes.some((l) => l.ownerKind.includes('rig'))).toBe(false)
    expect(outcome.compensation.map((c) => (c as { rigId?: string }).rigId)).toEqual([
      RIG_CHASE, RIG_SCAN, RIG_PULLBACK,
    ])
    // A6 registration 4.6.1: advertised wire query with live-API parity.
    expect(INSPECTION_QUERY_ALLOWED_FIELDS['shot-analysis']).toBeDefined()
    expect(INSPECTION_QUERY_ALLOWED_FIELDS['shot-plan']).toBeDefined()
    const wireQuery = {
      kind: 'shot-analysis' as const,
      baseRevision: outcome.session.revision,
      clipId: CLIP_ID,
      source: { kind: 'sequence' as const },
      subjectIds: [CRAFT_ID],
      width: 256,
      height: 256,
      maxSamples: 32,
    }
    const wire = outcome.api.inspectDetails(wireQuery) as import('../scripting/editDsl').ShotAnalysisInspectionResult
    const direct = analyzeShotRange(after, wireQuery, {
      currentRevision: () => outcome.session.revision,
    })
    expect(wire.kind).toBe('shot-analysis')
    expect(wire.verdict).toBe(direct.verdict)
    expect(wire.coverage).toEqual(direct.coverage)
    expect(wire.findings).toEqual(direct.findings)
    console.info(
      `[I2 retime-diag] movedLanes=${outcome.timeDiff.movedLanes.length} ` +
      `untouched=${outcome.timeDiff.untouchedLaneIds.length} linkedCues=${outcome.timeDiff.linkedCues.length} ` +
      `cuts=${outcome.timeDiff.cuts.length} F1-compensation=${outcome.compensation.length}`,
    )

    // Full-budget shot analysis (all 817 / 913 outputs inspected) for framing rows.
    const fullShot = (doc: ProjectDocument) => analyzeShotRange(doc, {
      baseRevision: 1,
      clipId: CLIP_ID,
      source: { kind: 'sequence' },
      subjectIds: [CRAFT_ID],
      width: 256,
      height: 256,
      maxSamples: 1024,
    })
    const t2 = performance.now()
    const fullBefore = fullShot(before)
    const tShotBefore = performance.now() - t2
    const t3 = performance.now()
    const fullAfter = fullShot(after)
    const tShotAfter = performance.now() - t3
    expect(fullBefore.coverage.omitted).toBe(0)
    expect(fullAfter.coverage.omitted).toBe(0)
    expect(fullBefore.coverage.scheduled).toBe(817)
    expect(fullAfter.coverage.scheduled).toBe(913)
    console.info(
      `[I2 fullShot] before ${fullBefore.verdict} ${fullBefore.coverage.inspected}/${fullBefore.coverage.scheduled} ` +
      `unique=${fullBefore.coverage.uniqueEvaluations} unavailable=${fullBefore.coverage.unavailable} ` +
      `findings=${fullBefore.findings.length} | after ${fullAfter.verdict} ` +
      `${fullAfter.coverage.inspected}/${fullAfter.coverage.scheduled} unique=${fullAfter.coverage.uniqueEvaluations} ` +
      `unavailable=${fullAfter.coverage.unavailable} findings=${fullAfter.findings.length}`,
    )

    const rows = [
      { before24: 96, after24: 96 },      // side entry
      { before24: 192, after24: 192 },    // chase rig
      { before24: 300, after24: 348 },    // scan rig (equivalent craft pose)
      { before24: 456, after24: 552 },    // relay cut / amber start
      { before24: 528, after24: 624 },    // eye cut / eye wake
      { before24: 672, after24: 768 },    // pullback rig
      { before24: 780, after24: 876 },    // final hold
    ]
    for (const row of rows) {
      const sampleOf = (report: ShotAnalysisReport, frame: number) =>
        report.samples.find((s) => s.sourceFrame === frame)!
      const sb = sampleOf(fullBefore, row.before24)
      const sa = sampleOf(fullAfter, row.after24)
      const rigB = sampleShotCameraRig(before, clipOf(before), row.before24, documentClipCameraOptions(before, clipOf(before)))
      const rigA = sampleShotCameraRig(after, clipOf(after), row.after24, documentClipCameraOptions(after, clipOf(after)))
      expect(sb.cameraId, `before camera @${row.before24}`).toBe(rigB.cameraId)
      expect(sa.cameraId, `after camera @${row.after24}`).toBe(rigA.cameraId)
      assertNear(vecDist(sb.camera.eye, rigB.pose.eye), 0, 1e-6, `A6 eye parity before @${row.before24}`)
      assertNear(vecDist(sa.camera.eye, rigA.pose.eye), 0, 1e-6, `A6 eye parity after @${row.after24}`)
      const clearance = (s: typeof sb) => s.subjects.find((x) => x.subjectId === CRAFT_ID)?.edgeClearancePx?.min
      const status = (s: typeof sb) => s.subjects.find((x) => x.subjectId === CRAFT_ID)?.status
      const qDot = Math.abs(
        sb.camera.quaternion.x * rigB.pose.rotation.x + sb.camera.quaternion.y * rigB.pose.rotation.y +
        sb.camera.quaternion.z * rigB.pose.rotation.z + sb.camera.quaternion.w * rigB.pose.rotation.w,
      )
      console.info(
        `[I2 framing] ${row.before24}->${row.after24} ` +
        `${sb.cameraId}/${rigB.rigId ?? 'saved'} eye=(${sb.camera.eye.x.toFixed(1)},${sb.camera.eye.y.toFixed(1)},${sb.camera.eye.z.toFixed(1)}) ` +
        `fov=${sb.camera.fovDegrees?.toFixed(1)} shift=(${sb.camera.shift.x.toFixed(2)},${sb.camera.shift.y.toFixed(2)}) ` +
        `status=${status(sb)} qDot=${qDot.toFixed(4)} clearance=${clearance(sb)?.toFixed(1) ?? 'n/a'}px | ` +
        `${sa.cameraId}/${rigA.rigId ?? 'saved'} eye=(${sa.camera.eye.x.toFixed(1)},${sa.camera.eye.y.toFixed(1)},${sa.camera.eye.z.toFixed(1)}) ` +
        `fov=${sa.camera.fovDegrees?.toFixed(1)} shift=(${sa.camera.shift.x.toFixed(2)},${sa.camera.shift.y.toFixed(2)}) ` +
        `status=${status(sa)} clearance=${clearance(sa)?.toFixed(1) ?? 'n/a'}px`,
      )
      // 3.30: subject-relative rigs measure the craft; relay/eye remain
      // deliberately off-frame (negative clearance) with depth available.
      if (rigB.rigId !== undefined) {
        expect(status(sb), `rig subject measured before @${row.before24}`).toBe('measured')
        expect(status(sa), `rig subject measured after @${row.after24}`).toBe('measured')
      }
      if (sb.cameraId === CAMERA_RELAY || sb.cameraId === CAMERA_EYE) {
        expect(status(sb), `off-frame saved camera @${row.before24}`).toBe('measured')
        expect(clearance(sb), `off-frame saved camera clearance @${row.before24}`).toBeLessThan(0)
        expect(status(sa), `off-frame saved camera @${row.after24}`).toBe('measured')
        expect(clearance(sa), `off-frame saved camera clearance @${row.after24}`).toBeLessThan(0)
      }
    }

    // 3.30 (F2): when coarse scene bounds straddle a subject-relative rig
    // camera, near is capped to the aim distance instead of the closest
    // far-away box corner; far still covers the full scene bounds.
    const sceneBounds = visiblePosedBounds(before)
    if (sceneBounds === null) throw new Error('expected non-empty visible scene bounds')
    for (const frame of [192, 300, 672]) {
      const shot = sampleShotCameraRig(before, clipOf(before), frame, documentClipCameraOptions(before, clipOf(before)))
      const range = deriveSceneClipRange(shot.pose.eye, shot.pose.target, sceneBounds)
      const subjectDist = vecDist(shot.pose.eye, shot.pose.target)
      expect(range.near, `F2 near-plane exceeds subject distance @${frame}`).toBeLessThan(subjectDist)
      expect(range.far, `F2 far-plane below subject distance @${frame}`).toBeGreaterThan(subjectDist)
      console.info(
        `[I2 near-plane] frame ${frame} ${shot.rigId}: near=${range.near.toFixed(3)} far=${range.far.toFixed(3)} ` +
        `aimDistance=${subjectDist.toFixed(3)} clipped=${range.near > subjectDist}`,
      )
    }

    const t4 = performance.now()
    const archive = encodeProjectArchive(after)
    const reopened = decodeProjectArchive(archive)
    const tArchive = performance.now() - t4
    expect(validateProjectDocument(reopened)).toEqual([])

    const t5 = performance.now()
    convertDirectorCutTo60(before)
    const tConvert60 = performance.now() - t5
    console.info(
      `[I2 cpu-ms] author24=${tAuthor.toFixed(2)} retime+F1(${TB24.fps})=${tRetime.toFixed(2)} ` +
      `shotAnalysisFull(${TB24.fps}, before/after)=${tShotBefore.toFixed(2)}/${tShotAfter.toFixed(2)} ` +
      `archiveRoundTrip=${tArchive.toFixed(2)} convert60+F1=${tConvert60.toFixed(2)}`,
    )
  })
})
