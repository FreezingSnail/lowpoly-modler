/**
 * M11 integration gate (`lowpoly-modler-5pss.1.11`): validate the whole
 * motion workflow on one deterministic discovery sequence.
 *
 * The authored sequence lives in `cinematicGateM11Fixture.test.ts`, shared
 * with `scripts/benchmark/cinematic-motion.mjs`. This suite applies it via
 * native edit batches and compares pose + cue parity at integer and
 * fractional frames across native evaluation, archive round-trip, UI
 * workspace snapshots, worker/motion-analysis and sampled delivery
 * (shot validation, GIF plan, GLB clip export). No live editor render or
 * binary export is triggered; pixel/host evidence is explicitly UNAVAILABLE
 * (recorded in docs/planning/2026-12-24-cinematics/evidence/1.11.md).
 */
import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import {
  clipPoseOverrides,
  documentClipCameraOptions,
  resolveClipTracks,
  sampleClipPose,
  sampleClipPoseWithConstraints,
} from './animationPose'
import { mapNestedInstanceFrame, nestedClipsById, nestedMarkerCues, withNestedInstances } from './nestedClips'
import {
  createPropertyRegistry,
  overlayPropertyValue,
  resolvePropertyTracks,
  samplePropertyTracks,
} from './propertyLanes'
import { evaluateClipLightRig, LIGHT_EVALUATION_PROPERTY_DESCRIPTORS } from './lightEvaluation'
import { sampleShotCameraRig, blendSampledShotPoses } from './cameraRigs'
import { deriveShotRegions, shotRegionAtFrame } from './shotRegions'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import { EditorSession } from './session'
import { createLiveEditorApi, type LiveEditorApi } from '../scripting/liveEditorApi'
import { MAX_BATCH_COMMANDS, type EditBatchResult } from '../scripting/editDsl'
import { packAutomaticMotionReviewDocument, reviewMotion } from './automaticMotionReview'
import { createSurfaceGeometryNode, createSurfaceLocalTriangleCache } from './surfaceDistance'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { parseProjectManifest, serializeProjectManifest } from '../storage/projectManifest'
import { validateProjectDocument, type ProjectDocument } from './document'
import { AnimationWorkspaceController } from '../ui/animationWorkspace'
import { analyzeShotRange } from '../scripting/shotAnalysis'
import { parseSceneRenderRequest } from '../scripting/sceneRender'
import { planGifExport } from '../export/gifPlan'
import { createAnimatedClips } from '../export/projectAnimationExport'
import {
  outputSourceFrames,
  quantizeBoundariesToCs,
  resolveClipFps,
} from './clipClock'

import {
  M11_ATTITUDE_KEYS,
  M11_BLEND_SPANS,
  M11_CAMERA_APPROACH,
  M11_CAMERA_DISCOVERY,
  M11_CAMERA_REVEAL,
  M11_CLIP_ID,
  M11_CONSTRAINT_ID,
  M11_CRAFT_ID,
  M11_CUE_FRAMES,
  M11_CUTS,
  M11_END_FRAME,
  M11_EYE_MATERIAL_ID,
  M11_EYE_PART_ID,
  M11_FPS,
  M11_LIGHT_ID,
  M11_MARKERS,
  M11_PLATE_ID,
  M11_RELAY_COUNT,
  M11_RETIME_GAP_FRAMES,
  M11_RETIMED_END_FRAME,
  M11_RIG_ID,
  M11_SAMPLE_FRAMES,
  M11_SOURCE_CLIP_ID,
  M11_60FPS_END_FRAME,
  createM11BaseDocument,
  m11AmberFrame,
  m11AttitudeQuaternion,
  m11AuthoringBatches,
  m11RelayMaterialId,
  m11RelayPartId,
  m11SampleFrames,
} from './cinematicGateM11Fixture.test'

const EPS = 1e-7
const M11_REGISTRY = createPropertyRegistry(
  LIGHT_EVALUATION_PROPERTY_DESCRIPTORS.filter((d) => d.targetKind === 'light'),
)

function m11Properties(doc: ProjectDocument, clipId: string, frame: number) {
  const clip = clipOf(doc, clipId)
  const ids = new Set(doc.lights?.map((l) => l.id) ?? [])
  return samplePropertyTracks(
    resolvePropertyTracks(doc, clip, {
      registry: M11_REGISTRY,
      targetExists: (kind, id) => kind === 'light' && ids.has(id),
    }),
    frame,
  )
}

function authoredSession(): { session: EditorSession; api: LiveEditorApi; batchSizes: number[] } {
  const session = new EditorSession(createM11BaseDocument())
  const api = createLiveEditorApi({ session })
  const batchSizes: number[] = []
  for (const batch of m11AuthoringBatches()) {
    const result: EditBatchResult = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      label: batch.label,
      commands: [...batch.commands],
    })
    if (!result.ok) {
      throw new Error(`${batch.label} rejected: ${result.issues.map((i) => `${i.code}@${i.path}: ${i.message}`).join('; ')}`)
    }
    batchSizes.push(batch.commands.length)
  }
  return { session, api, batchSizes }
}

function clipOf(doc: ProjectDocument, clipId = M11_CLIP_ID) {
  const clip = doc.clips.find((c) => c.id === clipId)
  if (!clip) throw new Error(`missing clip ${clipId}`)
  return clip
}

function assertNear(actual: number, expected: number, tol = EPS, label = 'value') {
  expect(Math.abs(actual - expected), `${label}: ${actual} vs ${expected}`).toBeLessThanOrEqual(tol)
}

function vecDist(a: THREE.Vector3 | { x: number; y: number; z: number }, b: THREE.Vector3 | { x: number; y: number; z: number }) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

/** Independent composed minimum ground Y driven by clipPoseOverrides. */
function composedMinimumGroundY(doc: ProjectDocument, partIds: readonly string[], frames: readonly number[]): number {
  const clip = clipOf(doc)
  const groups = new Map(doc.groups.map((group) => [group.id, group]))
  const cache = createSurfaceLocalTriangleCache()
  const parts = partIds.map((id) => doc.parts.find((part) => part.id === id)!).filter(Boolean)
  let minY = Infinity
  for (const frame of frames) {
    const overrides = clipPoseOverrides(doc, clip, frame)
    for (const part of parts) {
      const node = createSurfaceGeometryNode(
        part.mesh,
        createNodeWorldMatrix(part, doc, overrides, groups),
        cache,
      )
      minY = Math.min(minY, node.bounds.min.y)
    }
  }
  return minY
}

/** Canonical pose + cue signature sampled on any consumer path. */
interface M11Signature {
  readonly frame: number
  readonly poses: ReadonlyMap<string, { position: { x: number; y: number; z: number }; rotation: { x: number; y: number; z: number; w: number } }>
  readonly props: ReadonlyMap<string, number | boolean>
  readonly light: {
    enabled: boolean
    intensity: number
    aimPoint: { x: number; y: number; z: number } | null
    direction: { x: number; y: number; z: number } | null
  }
  readonly camera: {
    cameraId: string | null
    eye: { x: number; y: number; z: number }
    fovDegrees: number | null
  }
  readonly cues: readonly string[]
}

function m11Signature(doc: ProjectDocument, clipId: string, frame: number): M11Signature {
  const clip = clipOf(doc, clipId)
  const poses = clipPoseOverrides(doc, clip, frame)
  const pl = new Map<string, { position: { x: number; y: number; z: number }; rotation: { x: number; y: number; z: number; w: number } }>()
  for (const [nodeId, pose] of [...poses.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    pl.set(nodeId, {
      position: { ...pose.position },
      rotation: { ...pose.rotation },
    })
  }
  const overlay = m11Properties(doc, clipId, frame)
  const props = new Map<string, number | boolean>()
  for (const entry of overlay.values) {
    props.set(`${entry.targetKind}:${entry.targetId}:${entry.property}`, entry.value as number | boolean)
  }
  const rig = evaluateClipLightRig(doc, clip, frame)
  const light = rig.lights.find((l) => l.id === M11_LIGHT_ID)
  if (!light) throw new Error(`missing evaluated light ${M11_LIGHT_ID}`)
  const shot = sampleShotCameraRig(doc, clip, frame, documentClipCameraOptions(doc, clip))
  const cues = [
    ...clip.markers?.filter((m) => m.frame <= frame).map((m) => `${m.id}@${m.frame}`) ?? [],
    ...clip.cameraCuts?.filter((c) => c.frame <= frame).map((c) => `${c.cameraId}@${c.frame}`) ?? [],
  ].sort()
  return {
    frame,
    poses: pl,
    props,
    light: {
      enabled: light.effectiveEnabled,
      intensity: light.effectiveIntensity,
      aimPoint: light.aimPoint ? { ...light.aimPoint } : null,
      direction: light.direction ? { ...light.direction } : null,
    },
    camera: {
      cameraId: shot.cameraId,
      eye: { ...shot.pose.eye },
      fovDegrees: shot.pose.fovDegrees ?? null,
    },
    cues,
  }
}

function expectSignatureEqual(
  actual: M11Signature,
  expected: M11Signature,
  label: string,
  expectedCues?: readonly string[],
  roundingTolerantProps: readonly string[] = [],
) {
  expect(actual.cues, `${label} cues`).toEqual(expectedCues ?? expected.cues)
  expect([...actual.poses.keys()], `${label} posed node ids`).toEqual([...expected.poses.keys()])
  for (const [nodeId, pose] of expected.poses) {
    const other = actual.poses.get(nodeId)!
    assertNear(vecDist(pose.position, other.position), 0, 1e-8, `${label} ${nodeId}.position`)
    const dot = Math.abs(
      pose.rotation.x * other.rotation.x +
      pose.rotation.y * other.rotation.y +
      pose.rotation.z * other.rotation.z +
      pose.rotation.w * other.rotation.w,
    )
    expect(dot, `${label} ${nodeId}.rotation`).toBeGreaterThan(1 - 1e-10)
  }
  expect([...actual.props.keys()], `${label} property lanes`).toEqual([...expected.props.keys()])
  for (const [key, value] of expected.props) {
    const other = actual.props.get(key)!
    if (typeof value === 'number') {
      assertNear(other as number, value, roundingTolerantProps.includes(key) ? 0.5 : 1e-8, `${label} ${key}`)
    }
    else expect(other, `${label} ${key}`).toBe(value)
  }
  expect(actual.light.enabled, `${label} light.enabled`).toBe(expected.light.enabled)
  assertNear(actual.light.intensity, expected.light.intensity, 1e-8, `${label} light.intensity`)
  if (expected.light.aimPoint) {
    assertNear(vecDist(actual.light.aimPoint!, expected.light.aimPoint!), 0, 1e-8, `${label} light.aimPoint`)
  }
  if (expected.light.direction) {
    assertNear(vecDist(actual.light.direction!, expected.light.direction), 0, 1e-8, `${label} light.direction`)
  }
  expect(actual.camera.cameraId, `${label} camera id`).toBe(expected.camera.cameraId)
  assertNear(vecDist(actual.camera.eye, expected.camera.eye), 0, 1e-8, `${label} camera eye`)
  if (expected.camera.fovDegrees !== null) {
    assertNear(actual.camera.fovDegrees!, expected.camera.fovDegrees, 1e-8, `${label} camera fov`)
  }
}

describe('M11 deterministic discovery sequence', () => {
  it('authors through bounded native edit batches with one undo per batch', () => {
    const { session, batchSizes } = authoredSession()
    expect(batchSizes.length).toBe(3)
    for (const size of batchSizes) expect(size).toBeLessThanOrEqual(MAX_BATCH_COMMANDS)
    expect(session.undoDepth).toBe(batchSizes.length)

    const doc = session.document
    expect(validateProjectDocument(doc)).toEqual([])
    expect(doc.bezierRoutes?.length).toBe(1)
    expect(doc.pathConstraints?.map((c) => c.id)).toEqual([M11_CONSTRAINT_ID])
    expect(doc.cameraRigs?.map((r) => r.id)).toEqual([M11_RIG_ID])

    // Failed edit atomicity: an over-budget batch rejects before any write.
    const before = session.document
    const rev = session.revision
    const failed = createLiveEditorApi({ session }).execute({
      dslVersion: 1,
      baseRevision: rev,
      commands: Array.from({ length: MAX_BATCH_COMMANDS + 1 }, (_, i) => ({
        type: 'set-property-key' as const,
        clipId: M11_CLIP_ID,
        targetKind: 'material' as const,
        targetId: M11_EYE_MATERIAL_ID,
        property: 'emissiveStrength',
        frame: 1 + i,
        value: 0.1,
      })),
    })
    expect(failed.ok).toBe(false)
    expect(session.document).toBe(before)
    expect(session.revision).toBe(rev)

    // Undo / redo restores whole batches, not partial mutations.
    expect(session.undo()).toBe(true)
    expect(session.document.cameraRigs).toBeUndefined()
    expect(session.redo()).toBe(true)
    expect(session.document.cameraRigs?.map((r) => r.id)).toEqual([M11_RIG_ID])
    expect(session.document).toBe(doc)
  })

  it('preserves independent craft attitude, lamp target, eye ramp and delayed amber holds', () => {
    const { session } = authoredSession()
    const doc = session.document
    const clip = clipOf(doc)
    const plate = doc.parts.find((p) => p.id === M11_PLATE_ID)!
    const plateCenter = new THREE.Vector3(plate.position.x, plate.position.y, plate.position.z)

    for (const frame of M11_SAMPLE_FRAMES) {
      const poses = clipPoseOverrides(doc, clip, frame)
      const craft = poses.get(M11_CRAFT_ID)!
      // Independent attitude equals the authored rotation keys, never the
      // route tangent (which sweeps roughly -X/-Z along the curved plate).
      const authoredKey = M11_ATTITUDE_KEYS.find((entry) => entry.frame === frame)
      if (authoredKey) {
        const q = m11AttitudeQuaternion(authoredKey.yaw, authoredKey.pitch, authoredKey.roll)
        const dot = Math.abs(
          craft.rotation.x * q.x + craft.rotation.y * q.y +
          craft.rotation.z * q.z + craft.rotation.w * q.w,
        )
        expect(dot, `independent craft attitude @${frame}`).toBeGreaterThan(1 - 1e-10)
      }
      // Craft position follows the constrained curved route (starts at -10 x, ends at +9 x).
      expect(craft.position.x).toBeGreaterThan(-11)
      expect(craft.position.x).toBeLessThan(10)

      const rig = evaluateClipLightRig(doc, clip, frame)
      const light = rig.lights.find((l) => l.id === M11_LIGHT_ID)!
      expect(light.aiming).toBe(true)
      assertNear(vecDist(light.aimPoint!, plateCenter), 0, 1e-8, `lamp target @${frame}`)
      const aimDir = plateCenter.clone().sub(new THREE.Vector3(light.worldPosition!.x, light.worldPosition!.y, light.worldPosition!.z)).normalize()
      const dot = aimDir.dot(new THREE.Vector3(light.direction!.x, light.direction!.y, light.direction!.z))
      expect(dot, `lamp target intersection @${frame}`).toBeGreaterThan(0.9999)

      const overlay = m11Properties(doc, M11_CLIP_ID, frame)
      const eye = overlayPropertyValue(overlay, 'material', M11_EYE_MATERIAL_ID, 'emissiveStrength') as number
      expect(eye).toBeGreaterThanOrEqual(0)
      expect(eye).toBeLessThanOrEqual(1.6 + EPS)
      if (frame < M11_CUE_FRAMES.eyeRampStart) assertNear(eye, 0, EPS, `dormant eye @${frame}`)
      if (frame >= 124) assertNear(eye, 0.9, EPS, `settled eye @${frame}`)

      for (let n = 1; n <= M11_RELAY_COUNT; n++) {
        const start = m11AmberFrame(n)
        const relayVisible = overlayPropertyValue(overlay, 'node', m11RelayPartId(n), 'visible') as boolean
        const emissive = overlayPropertyValue(overlay, 'material', m11RelayMaterialId(n), 'emissiveStrength') as number
        if (frame <= start - 1) {
          expect(relayVisible, `relay ${n} dark before ${start}`).toBe(false)
          assertNear(emissive, 0, EPS, `relay ${n} emission before ${start}`)
        }
        if (Number.isInteger(frame) && frame >= start) {
          expect(relayVisible, `relay ${n} held on @${frame}`).toBe(true)
          assertNear(emissive, 1, EPS, `relay ${n} held amber @${frame}`)
        }
      }
    }
    // Eye rises monotonically through the ramp and peaks at the pulse.
    const eyeAt = (f: number) => m11Properties(doc, M11_CLIP_ID, f).values
      .find((v) => v.targetKind === 'material' && v.targetId === M11_EYE_MATERIAL_ID)!.value as number
    expect(eyeAt(60)).toBe(0)
    expect(eyeAt(84)).toBeCloseTo(0.25, 8)
    expect(eyeAt(108)).toBeCloseTo(1.2, 8)
    expect(eyeAt(116)).toBeCloseTo(1.6, 8)
    expect(eyeAt(124)).toBeCloseTo(0.9, 8)
  })

  it('preserves pose and cue parity across archive round-trip and UI workspace snapshots', () => {
    const { session, api } = authoredSession()
    const doc = session.document
    const frames = m11SampleFrames(M11_END_FRAME, 11)
    const expected = new Map(frames.map((frame) => [frame, m11Signature(doc, M11_CLIP_ID, frame)]))

    // Native .lowpoly archive round-trip (format 45 ladder).
    const archive = decodeProjectArchive(encodeProjectArchive(doc))
    expect(validateProjectDocument(archive)).toEqual([])
    expect(archive.bezierRoutes).toEqual(doc.bezierRoutes)
    expect(archive.pathConstraints).toEqual(doc.pathConstraints)
    expect(archive.cameraRigs).toEqual(doc.cameraRigs)
    const manifest = serializeProjectManifest(doc)
    expect(manifest.formatVersion).toBeGreaterThanOrEqual(45)
    const fromManifest = parseProjectManifest(manifest, () => new Uint8Array())
    expect(validateProjectDocument(fromManifest)).toEqual([])

    // UI snapshot sampling: integer frames via setFrame, fractional via advance().
    const workspace = new AnimationWorkspaceController()
    workspace.syncDocument(doc, session.revision)
    workspace.setActive(true)
    workspace.setActiveClip(M11_CLIP_ID)

    const renderCalls = { count: 0 }
    const originalRender = api.renderScene
    api.renderScene = (...args) => {
      renderCalls.count++
      return originalRender(...args)
    }

    for (const frame of frames) {
      const native = expected.get(frame)!
      expectSignatureEqual(m11Signature(archive, M11_CLIP_ID, frame), native, `archive @${frame}`)
      expectSignatureEqual(m11Signature(fromManifest, M11_CLIP_ID, frame), native, `manifest @${frame}`)

      workspace.setFrame(0)
      workspace.play()
      workspace.advance(frame / M11_FPS)
      const snapshot = workspace.getSnapshot()
      assertNear(snapshot.frame, frame, 1e-9, `workspace frame @${frame}`)
      const uiPoses = new Map(snapshot.poseOverrides)
      const expectedPoses = native.poses
      expect([...uiPoses.keys()].sort()).toEqual([...expectedPoses.keys()].sort())
      for (const [nodeId, pose] of expectedPoses) {
        const ui = uiPoses.get(nodeId)!
        assertNear(vecDist(ui.position, pose.position), 0, 1e-8, `ui ${nodeId}.position @${frame}`)
        const dot = Math.abs(
          ui.rotation.x * pose.rotation.x + ui.rotation.y * pose.rotation.y +
          ui.rotation.z * pose.rotation.z + ui.rotation.w * pose.rotation.w,
        )
        expect(dot, `ui ${nodeId}.rotation @${frame}`).toBeGreaterThan(1 - 1e-10)
      }
    }
    expect(renderCalls.count, 'no unrequested render jobs').toBe(0)
  })

  it('exercises the motion-analysis worker path without triggering renderer jobs', async () => {
    const { session, api } = authoredSession()
    const doc = session.document
    const clip = clipOf(doc)
    const { Worker: NodeWorker } = await import('node:worker_threads')
    const workerUrl = new URL('../../scripts/benchmark/runway/worker.mjs', import.meta.url)
    const adapter = class {
      static constructions = 0
      listeners = new Map<string, Set<(event: unknown) => void>>()
      onmessage: ((event: unknown) => void) | null = null
      onerror: ((error: unknown) => void) | null = null
      onmessageerror: ((error: unknown) => void) | null = null
      worker: InstanceType<typeof NodeWorker>
      constructor(url: URL) {
        expect(url.pathname.endsWith('/motionReview.worker.ts')).toBe(true)
        adapter.constructions++
        this.worker = new NodeWorker(new URL('../../scripts/benchmark/runway/worker.mjs', import.meta.url), {
          execArgv: ['--import', 'tsx'],
        })
        this.worker.on('error', (error) => {
          this.dispatch('error', error)
          this.onerror?.(error)
        })
        this.worker.on('message', (data) => {
          this.dispatch('message', { data })
          this.onmessage?.({ data })
        })
        this.worker.on('messageerror', (error) => {
          this.dispatch('messageerror', error)
          this.onmessageerror?.(error)
        })
      }
      dispatch(type: string, event: unknown) {
        for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event)
      }
      addEventListener(type: string, fn: (event: unknown) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set())
        this.listeners.get(type)!.add(fn)
      }
      removeEventListener(type: string, fn: (event: unknown) => void) {
        this.listeners.get(type)?.delete(fn)
      }
      postMessage(message: unknown) { this.worker.postMessage(message) }
      terminate() { this.listeners.clear(); void this.worker.terminate() }
    }
    void workerUrl
    const originalWorker = globalThis.Worker
    let renderCalls = 0
    const originalRender = api.renderScene
    api.renderScene = (...args) => {
      renderCalls++
      return originalRender(...args)
    }
    try {
      globalThis.Worker = adapter as unknown as typeof Worker
      const craftParts = ['craft-m11-hull', M11_EYE_PART_ID]
      const query = {
        kind: 'motion-analysis',
        clipId: M11_CLIP_ID,
        frameRange: { start: 0, end: 48, step: 3 },
        targetIds: [...craftParts, m11RelayPartId(1), m11RelayPartId(2), M11_PLATE_ID],
        autoPairs: true,
      }
      const result = await api.inspectDetailsAsync!(query, { signal: AbortSignal.timeout(20000) }) as import('../scripting/editDsl').MotionAnalysisInspectionResult
      expect(result.kind).toBe('motion-analysis')
      expect(result.status).toBe('complete')
      expect(result.evaluatedFrameCount).toBe(17)
      expect(adapter.constructions).toBe(1)
      expect(api.motionReviewStats?.().freshLeases).toBe(1)

      // F2: worker/main auto-pairs on clip-m11-discovery frames 0..48 step 3
      // must equal composed clipPoseOverrides (v45 constraints + nested + layers),
      // not self-consistency on uncomposed base poses.
      const sampleFrames = Array.from({ length: 17 }, (_, i) => i * 3)
      const spec = {
        clipId: M11_CLIP_ID,
        partIds: query.targetIds,
        ...query.frameRange,
        maxPairs: 64,
      }
      const packed = packAutomaticMotionReviewDocument(doc, spec)
      const reference = reviewMotion(packed, spec, undefined, {
        pathConstraints: doc.pathConstraints,
        routes: doc.bezierRoutes,
      })
      const uncomposed = reviewMotion(packed, spec, undefined, {
        pathConstraints: [],
        disableNestedClips: true,
        disableAnimationLayers: true,
      })
      const motion = result
      expect(motion.automatic?.partial).toBe(false)
      const { pairs, ...automaticRest } = motion.automatic!
      const { pairs: refPairs, ...refRest } = reference
      expect(automaticRest).toEqual(refRest)
      expect(pairs.map(({ preview, sheet, ...p }) => p)).toEqual(
        refPairs.map(({ preview, sheet, ...p }) => p),
      )
      // The M09 route genuinely displaces the constrained craft over 0..48,
      // so the composed and uncomposed base poses are not interchangeable.
      let maxConstraintDisplacement = 0
      for (const frame of sampleFrames) {
        const composedPose = clipPoseOverrides(doc, clip, frame).get(M11_CRAFT_ID)!
        const basePose = sampleClipPose(resolveClipTracks(doc, clip), frame).get(M11_CRAFT_ID)!
        maxConstraintDisplacement = Math.max(maxConstraintDisplacement, vecDist(composedPose.position, basePose.position))
      }
      expect(maxConstraintDisplacement).toBeGreaterThan(0.1)

      // Craft-only auto-pairs expose the composed ground-Y difference (0.7034
      // vs 0.8 uncomposed); the idle pooled worker is reused (1 construction).
      const craftQuery = { ...query, targetIds: craftParts }
      const craftResult = await api.inspectDetailsAsync!(craftQuery, { signal: AbortSignal.timeout(20000) }) as import('../scripting/editDsl').MotionAnalysisInspectionResult
      expect(adapter.constructions).toBe(1)
      expect(api.motionReviewStats?.().freshLeases).toBe(1)
      expect(craftResult.automatic?.partial).toBe(false)
      const craftSpec = { ...spec, partIds: craftParts }
      const craftPacked = packAutomaticMotionReviewDocument(doc, craftSpec)
      const craftReference = reviewMotion(craftPacked, craftSpec, undefined, {
        pathConstraints: doc.pathConstraints,
        routes: doc.bezierRoutes,
      })
      const craftUncomposed = reviewMotion(craftPacked, craftSpec, undefined, {
        pathConstraints: [],
        disableNestedClips: true,
        disableAnimationLayers: true,
      })
      const craftGroundY = composedMinimumGroundY(doc, craftParts, sampleFrames)
      assertNear(craftResult.automatic!.minimumGroundY!, craftGroundY, 1e-9, 'composed craft ground Y')
      expect(craftResult.automatic!.minimumGroundY).not.toBe(craftUncomposed.minimumGroundY)
      expect(craftReference.minimumGroundY).not.toBe(uncomposed.minimumGroundY)
      const { pairs: craftPairs, ...craftRest } = craftResult.automatic!
      const { pairs: craftRefPairs, ...craftRefRest } = craftReference
      expect(craftRest).toEqual(craftRefRest)
      expect(craftPairs.map(({ preview, sheet, ...p }) => p)).toEqual(
        craftRefPairs.map(({ preview, sheet, ...p }) => p),
      )

      // Composed pose sampler equals the constrained evaluator on craft.
      const composed = clipPoseOverrides(doc, clip, 48).get(M11_CRAFT_ID)!
      const constrained = sampleClipPoseWithConstraints(doc, clip, 48).poses.get(M11_CRAFT_ID)!
      assertNear(vecDist(composed.position, constrained.position), 0, 1e-12, 'composed vs constrained pose')
      const plateRow = motion.targets.find((t) => t.targetId === M11_PLATE_ID)!
      assertNear(plateRow.travelM ?? 0, 0, 1e-9, 'static plate travel')
    } finally {
      api.disposeMotionReviewWorker?.()
      expect(api.motionReviewStats?.().idle, 'worker teardown').toBe(0)
      if (originalWorker === undefined) delete (globalThis as { Worker?: unknown }).Worker
      else globalThis.Worker = originalWorker
    }
    expect(renderCalls, 'no unrequested render jobs').toBe(0)
  })

  it('validates cut/blend continuity and delivered sample schedules', () => {
    const { session } = authoredSession()
    const doc = session.document
    const clip = clipOf(doc)
    const regions = deriveShotRegions(clip)
    expect(regions.map((r) => r.cameraId)).toEqual([M11_CAMERA_APPROACH, M11_CAMERA_DISCOVERY, M11_CAMERA_REVEAL])
    expect(regions.map((r) => r.startFrame)).toEqual([...M11_CUTS])
    expect(shotRegionAtFrame(regions, 155.5, clip.endFrame).cameraId).toBe(M11_CAMERA_DISCOVERY)
    expect(shotRegionAtFrame(regions, 156, clip.endFrame).cameraId).toBe(M11_CAMERA_REVEAL)

    // Camera rig drives the discovery shot; projection/lens stay bounded.
    for (const frame of [72, 96, 120, 144]) {
      const shot = sampleShotCameraRig(doc, clip, frame, documentClipCameraOptions(doc, clip))
      expect(shot.cameraId).toBe(M11_CAMERA_DISCOVERY)
      expect(shot.rigId).toBe(M11_RIG_ID)
      expect(shot.pose.fovDegrees).toBeCloseTo(50, 6)
    }
    const revealShot = sampleShotCameraRig(doc, clip, 156, documentClipCameraOptions(doc, clip))
    expect(revealShot.cameraId).toBe(M11_CAMERA_REVEAL)
    expect(revealShot.rigId).toBeNull()

    // Shot blends straddling each hard cut: smooth eye/rotation/up, endpoints exact.
    for (const span of M11_BLEND_SPANS) {
      const out = sampleShotCameraRig(doc, clip, span.start, documentClipCameraOptions(doc, clip)).pose
      const inc = sampleShotCameraRig(doc, clip, span.end, documentClipCameraOptions(doc, clip)).pose
      expect(blendSampledShotPoses(out, inc, 0).eye).toEqual(out.eye)
      expect(blendSampledShotPoses(out, inc, 1).eye).toEqual(inc.eye)
      const spanMeters = vecDist(out.eye, inc.eye)
      let previous = blendSampledShotPoses(out, inc, 0)
      for (let step = 1; step <= 10; step++) {
        const t = step / 10
        const blended = blendSampledShotPoses(out, inc, t)
        const expectedEye = new THREE.Vector3(out.eye.x, out.eye.y, out.eye.z)
          .lerp(new THREE.Vector3(inc.eye.x, inc.eye.y, inc.eye.z), t)
        assertNear(vecDist(blended.eye, expectedEye), 0, 1e-7, `blend eye path @${span.cut}`)
        assertNear(vecDist(blended.eye, previous.eye), 0, spanMeters / 10 + 1e-7, `blend eye step @${span.cut}`)
        const rotDot = Math.abs(
          blended.rotation.x * previous.rotation.x + blended.rotation.y * previous.rotation.y +
          blended.rotation.z * previous.rotation.z + blended.rotation.w * previous.rotation.w,
        )
        expect(rotDot, `blend rotation step @${span.cut}`).toBeGreaterThan(0.97)
        expect(
          blended.up.x * previous.up.x + blended.up.y * previous.up.y + blended.up.z * previous.up.z,
          `blend horizon continuity @${span.cut}`,
        ).toBeGreaterThan(0.95)
        if (blended.fovDegrees !== null && previous.fovDegrees !== null) {
          const lo = Math.min(out.fovDegrees ?? 0, inc.fovDegrees ?? 0)
          const hi = Math.max(out.fovDegrees ?? 180, inc.fovDegrees ?? 180)
          expect(blended.fovDegrees).toBeGreaterThanOrEqual(lo - EPS)
          expect(blended.fovDegrees).toBeLessThanOrEqual(hi + EPS)
        }
        previous = blended
      }
    }

    // Sampled delivery planning (no pixels, no renderer job).
    const renderRequest = parseSceneRenderRequest({
      baseRevision: session.revision,
      clipId: M11_CLIP_ID,
      frame: 96,
      source: { kind: 'sequence' },
      width: 256,
      height: 256,
    })
    expect(renderRequest.baseRevision).toBe(session.revision)
    const shot = analyzeShotRange(doc, {
      baseRevision: session.revision,
      clipId: M11_CLIP_ID,
      source: { kind: 'sequence' },
      subjectIds: [M11_CRAFT_ID, M11_PLATE_ID],
      maxSamples: 64,
    })
    expect(['sampled-pass', 'fail', 'unknown']).toContain(shot.verdict)
    expect(shot.samples.length).toBeGreaterThan(0)
    expect(shot.samples.some((s) => s.cutFrame !== null)).toBe(true)
    for (const sample of shot.samples) {
      const seq = sample.camera
      expect(seq).toBeTruthy()
    }

    const gif = planGifExport(doc, M11_CLIP_ID, { frameStep: 1 })
    expect(gif.authoredFps).toBe(24)
    expect(gif.sampleFrames.length).toBe(M11_END_FRAME + 1) // terminal hold on play-once
    expect(gif.sampleFrames.at(-1)).toBe(M11_END_FRAME)
    expect(gif.quantization.uniformRateGuaranteed).toBe(false)
    expect(gif.totalDelayCs).toBeGreaterThan(800)
    expect(gif.quantization.maxBoundaryErrorSeconds).toBeLessThanOrEqual(0.005 + 1e-9)

    const glb = createAnimatedClips(doc, { clipIds: new Set([M11_CLIP_ID]) })
    expect(glb.length).toBe(1)
    const craftTrack = glb[0].tracks.find((t) => t.nodeId === M11_CRAFT_ID)!
    expect(craftTrack.keys.length).toBeGreaterThan(0)
    for (const key of craftTrack.keys) {
      expect(key.time * 24).toBeLessThanOrEqual(M11_END_FRAME)
      const frame = key.time * 24
      const sampled = sampleClipPoseWithConstraints(doc, clip, frame).poses.get(M11_CRAFT_ID)!
      assertNear(vecDist(key.position, sampled.position), 0, 1e-6, `GLB craft position @${frame}`)
    }
  })

  it('matches random seeks to sequential sampling at integer and fractional frames', () => {
    const { session } = authoredSession()
    const doc = session.document
    const archive = decodeProjectArchive(encodeProjectArchive(doc))
    const frames = m11SampleFrames(M11_END_FRAME, 5)
    const sequential = frames.map((f) => m11Signature(doc, M11_CLIP_ID, f))
    // Deterministic pseudo-random permutation (LCG), no Math.random.
    let seed = 0x5eed1234
    const order = [...frames.keys()]
    for (let i = order.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const j = seed % (i + 1)
      ;[order[i], order[j]] = [order[j], order[i]]
    }
    const workspace = new AnimationWorkspaceController()
    workspace.syncDocument(doc, session.revision)
    workspace.setActive(true)
    workspace.setActiveClip(M11_CLIP_ID)
    for (const index of order) {
      const frame = frames[index]
      expectSignatureEqual(m11Signature(doc, M11_CLIP_ID, frame), sequential[index], `seek cpu @${frame}`)
      expectSignatureEqual(m11Signature(archive, M11_CLIP_ID, frame), sequential[index], `seek archive @${frame}`)
      workspace.setFrame(0)
      workspace.play()
      workspace.advance(frame / M11_FPS)
      const ui = workspace.getSnapshot().poseOverrides
      for (const [nodeId, pose] of sequential[index].poses) {
        assertNear(vecDist(ui.get(nodeId)!.position, pose.position), 0, 1e-8, `seek ui ${nodeId} @${frame}`)
      }
    }
  })

  it('keeps legacy 24 fps fixtures unchanged and emits exact 60 fps output timestamps', () => {
    const legacy = createM11BaseDocument()
    const legacyClip = clipOf(legacy)
    expect(legacyClip.fps).toBeUndefined()
    expect(resolveClipFps(legacyClip)).toBe(24)
    const legacy60 = outputSourceFrames({ endFrame: 24, sourceRate: 24, outputRate: 60 })
    expect(legacy60.length).toBe(60)
    expect(legacy60.slice(0, 11)).toEqual([0, 0.4, 0.8, 1.2, 1.6, 2, 2.4, 2.8, 3.2, 3.6, 4])
    expect(legacy60.at(-1)).toBeCloseTo(23.6, 9)
    const legacyGif = planGifExport(legacy, M11_CLIP_ID)
    expect(legacyGif.authoredFps).toBe(24)
    expect(legacyGif.sampleFrames.length).toBe(M11_END_FRAME + 1)
    expect(new Set(legacyGif.delaysCs)).toEqual(new Set([4, 5]))
    expect(legacyGif.quantization.uniformRateGuaranteed).toBe(false)

    const { session, api } = authoredSession()
    const before = clipOf(session.document)
    const converted = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'remap-clip-time', clipId: M11_CLIP_ID, operation: { kind: 'convert-fps', targetFps: 60 } }],
    })
    expect(converted.ok).toBe(true)
    const clip = clipOf(session.document)
    expect(clip.fps).toBe(60)
    expect(clip.endFrame).toBe(M11_END_FRAME * (60 / M11_FPS)) // 480 @ 60 fps = 8 s
    expect(clip.endFrame / clip.fps!).toBe(before.endFrame / M11_FPS)
    const leg = M11_MARKERS.find((m) => m.id === 'cue-lamp-on')!.frame
    expect(clip.markers?.find((m) => m.id === 'cue-lamp-on')?.frame).toBe(leg * (60 / M11_FPS))
    const out60 = outputSourceFrames({ endFrame: clip.endFrame, sourceRate: 60, outputRate: 60 })
    expect(out60.length).toBe(clip.endFrame)
    expect(out60[0]).toBe(0)
    expect(out60.at(-1)).toBe(clip.endFrame - 1)
    const quant = quantizeBoundariesToCs(out60.map((k) => k / 60))
    expect(quant.boundariesCs.every((cs, i) => i === 0 || cs > quant.boundariesCs[i - 1])).toBe(true)
    expect(quant.report.uniformRateGuaranteed).toBe(false)
    expect(quant.report.maxBoundaryErrorSeconds).toBeLessThanOrEqual(0.005 + 1e-9)
    expect(new Set(quant.delaysCs.filter((d) => d > 0))).toEqual(new Set([1, 2])) // alternating 1/2 cs, never a uniform 60 Hz GIF claim
    const gif = planGifExport(session.document, M11_CLIP_ID, { frameStep: 1 })
    expect(gif.authoredFps).toBe(60)
    expect(gif.fps).toBe(60)
    expect(gif.schedule.clock.sourceTicksPerSecond).toBe(60)
    expect(gif.quantization.maxBoundaryErrorSeconds).toBeLessThanOrEqual(0.005 + 1e-9)
    const glb = createAnimatedClips(session.document, { clipIds: new Set([M11_CLIP_ID]) })
    const glbKeys = glb[0].tracks.find((t) => t.nodeId === M11_CRAFT_ID)!.keys
    expect(glbKeys.length).toBeGreaterThan(2)
    assertNear(glbKeys[1].time * 60, 1, 1e-9, '60 fps GLB key timestamp')
    expect(glbKeys.every((k, i) => i === 0 || k.time > glbKeys[i - 1].time)).toBe(true)
  })

  it('preserves world-space alignment and cue order across a 4 s retime and mixed-rate nesting', () => {
    const { session, api } = authoredSession()
    const baseline = session.document
    const baselineClip = clipOf(baseline)
    const sampleFrames = [0, 12.5, 48, 71.5, 72, 95.5, 96, 108, 116, 144, 155.5, 156, 191.5, 192]
    const before = sampleFrames.map((f) => m11Signature(baseline, M11_CLIP_ID, f))
    // Four-second retime of the whole 8 s sequence (192 -> 288 @ 24 fps)
    // by exact rational stretch: A=0, B=192, D=288 (ratio 3/2). Every key,
    // cut, marker, property cue and interpolated curve maps by 3/2, so
    // world-space alignment and cue order hold at all mapped sample times.
    const A = 0
    const B = M11_END_FRAME
    const D = M11_RETIMED_END_FRAME
    const remapAt = (f: number): number => (f * D) / B
    const cueRemap = (f: number): number => Math.floor(remapAt(f) + 0.5) // ties upward

    // M04 dry run is read-only (same revision, no undo entry).
    const revBefore = session.revision
    const dry = api.execute({
      dslVersion: 1,
      baseRevision: revBefore,
      commands: [{
        type: 'remap-clip-time',
        clipId: M11_CLIP_ID,
        operation: { kind: 'stretch-interval', startFrame: A, endFrameExclusive: B, durationFrames: D },
        dryRun: true,
      }],
    })
    expect(dry.ok).toBe(true)
    expect(session.revision).toBe(revBefore)
    expect(dry.ok && dry.timeRemapDryRuns?.length).toBe(1)
    const dryRun = dry.ok ? dry.timeRemapDryRuns![0] : null
    expect(dryRun?.ok).toBe(true)
    expect(dryRun?.before?.endFrame).toBe(M11_END_FRAME)
    expect(dryRun?.after?.endFrame).toBe(M11_RETIMED_END_FRAME)
    // 1.20: v45 document-level time owners are surfaced by the dry run.
    expect(dryRun?.lanes.map((lane) => [lane.laneId, lane.ownerKind, lane.inScope])).toEqual(
      expect.arrayContaining([
        [`path-constraint:${M11_CONSTRAINT_ID}`, 'path-constraint', true],
        [`camera-rig:${M11_RIG_ID}`, 'camera-rig', true],
      ]),
    )

    const applied = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'remap-clip-time',
        clipId: M11_CLIP_ID,
        operation: { kind: 'stretch-interval', startFrame: A, endFrameExclusive: B, durationFrames: D },
      }],
    })
    expect(applied.ok).toBe(true)
    expect(session.revision).toBe(revBefore + 1) // one undo step across clip + v45 collections
    expect(clipOf(session.document).endFrame).toBe(M11_RETIMED_END_FRAME)
    expect(clipOf(session.document).cameraCuts?.map((c) => c.frame)).toEqual(M11_CUTS.map(cueRemap))
    expect(session.document.pathConstraints?.[0]).toMatchObject({
      id: M11_CONSTRAINT_ID,
      pathStartFrame: cueRemap(0),
      pathEndFrame: M11_RETIMED_END_FRAME,
    })
    expect(session.document.cameraRigs?.[0]).toMatchObject({
      id: M11_RIG_ID,
      startFrame: cueRemap(72),
      endFrame: M11_RETIMED_END_FRAME,
    })
    expect(validateProjectDocument(session.document)).toEqual([])

    const retimed = session.document
    // One undo/redo restores clip + v45 collections atomically.
    expect(session.undo()).toBe(true)
    expect(session.document).toEqual(baseline)
    expect(session.redo()).toBe(true)
    expect(session.document).toEqual(retimed)

    const retimedClip = clipOf(retimed)
    const expectedCues = (upToFrame: number) => [
      ...baselineClip.markers?.filter((m) => m.frame <= upToFrame).map((m) => `${m.id}@${cueRemap(m.frame)}`) ?? [],
      ...baselineClip.cameraCuts?.filter((c) => c.frame <= upToFrame).map((c) => `${c.cameraId}@${cueRemap(c.frame)}`) ?? [],
    ].sort()
    // 1.22 / F3: the dry run discloses an exact rational bound on fractional
    // interpolation displacement of adjacent 1-frame keys (relay ignition
    // ramps) instead of hiding it behind a 0.5 test tolerance.
    type DisclosedRampRow = {
      readonly laneId: string
      readonly sourceFrame: number
      readonly targetFrame: number
      readonly nextTargetFrame: number
      readonly exactTargetFrames: { readonly numerator: number; readonly denominator: number }
      readonly exactNextTargetFrames: { readonly numerator: number; readonly denominator: number }
      readonly roundedSpanFrames: number
      readonly maxFractionalDisplacement: { readonly numerator: number; readonly denominator: number }
    }
    const disclosure = dryRun as (typeof dryRun & {
      readonly maxNarrowRampDisplacement: { readonly numerator: number; readonly denominator: number }
      readonly narrowRampDisplacements: readonly DisclosedRampRow[]
      readonly counts: { readonly narrowRampsInScope: number; readonly narrowRampsDisplaced: number }
    }) | null
    expect(disclosure?.maxNarrowRampDisplacement).toEqual({ numerator: 1, denominator: 2 })
    expect(disclosure?.counts.narrowRampsDisplaced).toBeGreaterThanOrEqual(M11_RELAY_COUNT)
    expect(dryRun?.warnings.some((w) => w.plannerCode === 'narrow-ramp-displacement')).toBe(true)
    for (let n = 0; n < M11_RELAY_COUNT; n++) {
      const laneId = `property:material:${m11RelayMaterialId(n + 1)}:emissiveStrength`
      expect(disclosure?.narrowRampDisplacements).toContainEqual(
        expect.objectContaining({ laneId, maxFractionalDisplacement: { numerator: 1, denominator: 2 } }),
      )
    }

    for (let i = 0; i < sampleFrames.length; i++) {
      const frame = sampleFrames[i]
      const mapped = remapAt(frame)
      const actualSignature = m11Signature(retimed, M11_CLIP_ID, mapped)
      const narrowRamps = Number.isInteger(frame) ? [] : Array.from(
        { length: M11_RELAY_COUNT }, (_, n) => `material:${m11RelayMaterialId(n + 1)}:emissiveStrength`,
      )
      // Predict each quantized ramp value from the dry run's exact rational
      // endpoints, then assert the whole signature at 1e-8 (no loose 0.5).
      const expectedProps = new Map(before[i].props)
      const bounds: Array<{ key: string; bound: number; sourceValue: number }> = []
      for (const key of narrowRamps) {
        const sourceValue = expectedProps.get(key) as number
        const row = disclosure!.narrowRampDisplacements.find(
          (candidate) =>
            `property:${key}` === candidate.laneId &&
            frame >= candidate.sourceFrame &&
            frame <= candidate.sourceFrame + 1,
        )
        if (row === undefined) {
          bounds.push({ key, bound: 0, sourceValue })
          continue
        }
        const exact0 = row.exactTargetFrames.numerator / row.exactTargetFrames.denominator
        const exact1 = row.exactNextTargetFrames.numerator / row.exactNextTargetFrames.denominator
        const exactRate = exact1 - exact0
        const u = Math.min(1, Math.max(0, (exact0 + (frame - row.sourceFrame) * exactRate - row.targetFrame) / row.roundedSpanFrames))
        const v0 = m11Signature(baseline, M11_CLIP_ID, row.sourceFrame).props.get(key) as number
        const v1 = m11Signature(baseline, M11_CLIP_ID, row.sourceFrame + 1).props.get(key) as number
        expectedProps.set(key, v0 + u * (v1 - v0))
        bounds.push({
          key,
          bound: row.maxFractionalDisplacement.numerator / row.maxFractionalDisplacement.denominator,
          sourceValue,
        })
      }
      expectSignatureEqual(
        actualSignature,
        { ...before[i], props: expectedProps },
        `4 s retime @${frame} -> ${mapped}`,
        expectedCues(frame),
        [],
      )
      for (const { key, bound, sourceValue } of bounds) {
        const actual = actualSignature.props.get(key) as number
        expect(Math.abs(actual - sourceValue), `4 s retime disclosed bound @${frame} ${key}`)
          .toBeLessThanOrEqual(bound + 1e-8)
      }
    }
    const cueFrames = (c: typeof baselineClip) => (c.markers ?? []).map((m) => m.frame).sort((a, b) => a - b)
    expect(cueFrames(retimedClip)).toEqual(cueFrames(baselineClip).map(cueRemap))
    expect(cueFrames(retimedClip).every((f, i) => i === 0 || f > cueFrames(retimedClip)[i - 1])).toBe(true)
    // Verify the mid-scan 4 s insert-gap dry run too (ripple: +96 after 96).
    const gapDry = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'remap-clip-time',
        clipId: M11_CLIP_ID,
        operation: { kind: 'insert-gap', atFrame: 96, durationFrames: M11_RETIME_GAP_FRAMES },
        dryRun: true,
      }],
    })
    expect(gapDry.ok && gapDry.timeRemapDryRuns?.[0]?.after?.endFrame).toBe(M11_RETIMED_END_FRAME + M11_RETIME_GAP_FRAMES)

    // Mixed-rate nesting: convert source clip to 60 fps and nest into the
    // 24 fps parent so 2.5 source frames pass per parent frame.
    const convertedSource = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'remap-clip-time', clipId: M11_SOURCE_CLIP_ID, operation: { kind: 'convert-fps', targetFps: 60 } }],
    })
    expect(convertedSource.ok).toBe(true)
    const source = clipOf(session.document, M11_SOURCE_CLIP_ID)
    expect(source.fps).toBe(60)
    expect(source.endFrame).toBe(120)
    const instance = { id: 'inst-m11-pulse', sourceClipId: M11_SOURCE_CLIP_ID, startFrame: 72 }
    expect(session.apply((doc) => ({
      ...doc,
      clips: doc.clips.map((c) => c.id === M11_CLIP_ID ? withNestedInstances(c, [instance]) : c),
    }), 'M11 mixed-rate nested source')).toBe(true)
    const nestedDoc = session.document
    const nestedParent = clipOf(nestedDoc)
    const nestedSource = clipOf(nestedDoc, M11_SOURCE_CLIP_ID)
    const relayId = m11RelayPartId(M11_RELAY_COUNT)
    for (let k = 0; k <= 16; k++) {
      const parentFrame = instance.startFrame + k
      const mapping = mapNestedInstanceFrame(nestedParent, nestedSource, instance, parentFrame)!
      assertNear(mapping.sourceFrame, 2.5 * k, 1e-9, `mixed-rate source frame @${parentFrame}`)
      const nestedPose = clipPoseOverrides(nestedDoc, nestedParent, parentFrame).get(relayId)!
      const sourcePose = sampleClipPose(
        resolveClipTracks(nestedDoc, nestedSource),
        mapping.sourceFrame,
      ).get(relayId)!
      assertNear(vecDist(nestedPose.position, sourcePose.position), 0, 1e-9, `nested world alignment @${parentFrame}`)
      const world = createNodeWorldMatrix(
        nestedDoc.parts.find((p) => p.id === relayId)!,
        nestedDoc,
        clipPoseOverrides(nestedDoc, nestedParent, parentFrame),
      )
      expect(Number.isFinite(world.elements[12])).toBe(true)
    }
    const cues = nestedMarkerCues(nestedParent, nestedClipsById(nestedDoc.clips))
    const sourceCue = cues.find((c) => c.markerId === 'cue-source-pulse')!
    const sourceMarker = nestedSource.markers![0]
    assertNear(
      sourceCue.parentFrame,
      instance.startFrame + (sourceMarker.frame / nestedSource.fps!) * M11_FPS,
      1e-9,
      'mixed-rate cue mapping',
    )
    expect(cues.every((c, i) => i === 0 || c.parentFrame >= cues[i - 1].parentFrame)).toBe(true)
    expect(cues.length).toBe(1) // nestedMarkerCues reports nested-instance cues only

    // Full 60 fps conversion of the retimed 12 s master remains exact.
    const final60 = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'remap-clip-time', clipId: M11_CLIP_ID, operation: { kind: 'convert-fps', targetFps: 60 } }],
    })
    expect(final60.ok).toBe(true)
    expect(clipOf(session.document).endFrame).toBe(M11_60FPS_END_FRAME)
    expect(clipOf(session.document).endFrame / 60).toBe(12)
    const doc60 = session.document
    expect(validateProjectDocument(doc60)).toEqual([])
    expect(doc60.pathConstraints?.[0]).toMatchObject({
      pathStartFrame: 0,
      pathEndFrame: M11_60FPS_END_FRAME,
    })
    expect(doc60.cameraRigs?.[0]).toMatchObject({
      startFrame: cueRemap(72) * 2.5,
      endFrame: M11_60FPS_END_FRAME,
    })
    // Runtime sampled poses, camera rig and light alignment at 60 fps after
    // the 4 s retime (24 fps -> 60 fps conversion of the retimed master).
    const relayLanes = Array.from(
      { length: M11_RELAY_COUNT },
      (_, n) => `material:${m11RelayMaterialId(n + 1)}:emissiveStrength`,
    )
    const cuesUpTo = (c: typeof retimedClip, upTo: number) => [
      ...(c.markers ?? []).filter((m) => m.frame <= upTo).map((m) => `${m.id}@${m.frame}`),
      ...(c.cameraCuts ?? []).filter((x) => x.frame <= upTo).map((x) => `${x.cameraId}@${x.frame}`),
    ].sort()
    const clip60 = clipOf(doc60)
    for (const frame of sampleFrames) {
      const mapped24 = remapAt(frame)
      const mapped60 = mapped24 * 2.5
      expectSignatureEqual(
        m11Signature(doc60, M11_CLIP_ID, mapped60),
        m11Signature(nestedDoc, M11_CLIP_ID, mapped24),
        `60 fps runtime alignment @${frame} -> ${mapped60}`,
        cuesUpTo(clip60, mapped60),
        relayLanes,
      )
    }
  })
})
