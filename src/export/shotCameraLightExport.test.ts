import { describe, expect, it } from 'vitest'
import type { AnimationClip, PropertyLane } from '../editor/animationTypes'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type NamedCameraRecord,
  type ProjectDocument,
  type Quaternion,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { evaluateClipLightRig, LIGHT_PROPERTY_REGISTRY } from '../editor/lightEvaluation'
import { sampleClipProperties, samplePropertyTracks, resolvePropertyTracks } from '../editor/propertyLanes'
import { documentTypedLights, type TypedLightRecord } from '../editor/typedLights'
import {
  canonicalCinematicJson,
  cinematicSourceFingerprint,
  planCinematicDelivery,
} from './cinematicDeliveryManifest'
import { glbAssetExtrasForDocument, summarizeNativeOnlyLightingEffects } from './lightingLimitations'
import { planRuntimeSequenceBake } from './runtimeSequenceBake'
import {
  assertShotCameraLightExportReady,
  expectedLegacyAssetExtras,
  GODOT_CINEMATIC_SHOT_PROFILE,
  PLAIN_IMPORT_SHOT_PROFILE,
  PUNCTUAL_CHANNEL_SHOT_PROFILE,
  PORTABLE_GLB_SHOT_PROFILE,
  SHOT_CAMERA_LIGHT_DESTINATIONS,
  SHOT_CAMERA_LIGHT_EXPORT_SCHEMA_VERSION,
  SHOT_CAMERA_LIGHT_PLANNER_VERSION,
  SHOT_CAMERA_LIGHT_SIDECAR_KIND,
  shotCameraLightPlanFingerprint,
  ShotCameraLightExportBlockedError,
  planShotCameraLightExport,
  toShotCameraLightSidecar,
  toShotCameraLightSidecars,
  validateShotCameraLightExport,
} from './shotCameraLightExport'

type DeepMutable<T> = T extends readonly (infer U)[]
  ? DeepMutable<U>[]
  : T extends object
    ? { -readonly [K in keyof T]: DeepMutable<T[K]> }
    : T

function mutableClone<T>(value: T): DeepMutable<T> {
  return JSON.parse(JSON.stringify(value)) as DeepMutable<T>
}

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }

function v(x: number, y: number, z: number): Vec3 { return { x, y, z } }

function rotY(degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 180 / 2
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}

function part(id: string, name: string, parentGroupId: string | null = null): ProjectDocument['parts'][number] {
  return createPart({
    id,
    name,
    parentGroupId,
    mesh: createBoxMesh({ idPrefix: id }),
    transform: createIdentityTransform(),
  })
}

function camera(id: string, name: string, overrides: Partial<NamedCameraRecord> = {}): NamedCameraRecord {
  return {
    id,
    name,
    position: v(0, 1.5, 8),
    target: v(0, 0.5, 0),
    up: v(0, 1, 0),
    projection: 'perspective',
    fovDegrees: 45,
    ...overrides,
  }
}

function sequenceClip(): AnimationClip {
  return {
    id: 'seq-1',
    name: 'Sequence',
    endFrame: 24,
    fps: 24,
    loop: false,
    tracks: [
      {
        nodeId: 'g-target',
        keys: [
          { frame: 0, position: v(0, 0, 0), rotation: { ...IDENTITY } },
          { frame: 24, position: v(0.6, 0.2, 0), rotation: rotY(20) },
        ],
      },
    ],
    cameraCuts: [
      { frame: 0, cameraId: 'cam-wide' },
      { frame: 12, cameraId: 'cam-close' },
    ],
    cameraTracks: [
      {
        cameraId: 'cam-wide',
        keys: [
          { frame: 0, eye: v(0, 1.5, 8), rotation: { ...IDENTITY }, focus: 8, fovDegrees: 45, hold: 2 },
          { frame: 12, eye: v(0.5, 1.6, 7.5), rotation: rotY(-3), focus: 7.5, fovDegrees: 40 },
        ],
      },
      {
        cameraId: 'cam-close',
        keys: [
          { frame: 12, eye: v(0, 1, 4), rotation: rotY(2), focus: 4, fovDegrees: 32 },
          { frame: 24, eye: v(0.2, 1.1, 3.6), rotation: rotY(4), focus: 3.6, fovDegrees: 28 },
        ],
      },
    ],
    propertyTracks: [
      {
        targetKind: 'material',
        targetId: 'mat-glow',
        property: 'emissiveStrength',
        keys: [
          { frame: 0, value: 1 },
          { frame: 12, value: 4 },
          { frame: 24, value: 1.5 },
        ],
      },
      {
        targetKind: 'material',
        targetId: 'mat-glow',
        property: 'opacity',
        keys: [
          { frame: 0, value: 1 },
          { frame: 12, value: 0.4 },
          { frame: 24, value: 0.9 },
        ],
      },
      {
        targetKind: 'material',
        targetId: 'mat-glow',
        property: 'emissive',
        keys: [
          { frame: 0, value: [0.1, 0.1, 0.1] },
          { frame: 24, value: [0.6, 0.3, 0.05] },
        ],
      },
    ] as PropertyLane[],
    markers: [
      { id: 'm-start', name: 'start', frame: 0 },
      { id: 'm-cut', name: 'cut', frame: 12 },
    ],
  }
}

function fixtureLights(): TypedLightRecord[] {
  return [
    {
      id: 'spot-key',
      kind: 'spot',
      name: 'Key spot',
      parentNodeId: 'g-rig',
      position: v(0.4, 2, 0.3),
      rotation: { ...IDENTITY },
      enabled: true,
      intensity: 3.5,
      color: [255, 210, 150],
      aimTargetNodeId: 'part-target',
      range: 12,
      innerAngleDegrees: 12,
      outerAngleDegrees: 34,
    },
    {
      id: 'point-fill',
      kind: 'point',
      parentNodeId: null,
      position: v(-2, 1.5, 1),
      rotation: { ...IDENTITY },
      enabled: true,
      intensity: 1.2,
      color: [120, 160, 255],
      range: 8,
    },
    {
      id: 'dir-sun',
      kind: 'directional',
      parentNodeId: 'g-rig',
      position: v(0, 4, 0),
      rotation: rotY(-25),
      enabled: true,
      intensity: 0.8,
      color: [255, 250, 235],
    },
    {
      id: 'area-panel',
      kind: 'rectangular',
      parentNodeId: null,
      position: v(1, 2, -1),
      rotation: { ...IDENTITY },
      enabled: true,
      intensity: 2,
      color: [200, 220, 255],
      width: 1.2,
      height: 0.6,
      range: 10,
    },
  ]
}

function fixtureDocument(overrides: Partial<ProjectDocument> = {}): ProjectDocument {
  return createProject({
    id: 'project-d3',
    name: 'D3 fixture',
    groups: [
      createGroup({ id: 'g-rig', name: 'LampRig', transform: { ...createIdentityTransform(), rotation: rotY(25), scale: v(1.2, 1.2, 1.2) } }),
      createGroup({ id: 'g-target', name: 'AimTarget', parentGroupId: 'g-rig', transform: { ...createIdentityTransform(), position: v(0.5, 0.2, -1) } }),
    ],
    parts: [
      part('part-body', 'Body', 'g-rig'),
      part('part-target', 'TargetPlate', 'g-target'),
    ],
    materials: [{ id: 'mat-glow', name: 'Glow', color: [180, 90, 40, 255], emissive: [0.2, 0.1, 0.05], emissiveStrength: 1.5 }],
    cameras: [
      camera('cam-wide', 'Wide'),
      camera('cam-close', 'Close', { position: v(0, 1, 4), target: v(0, 0.5, 0), fovDegrees: 32, shift: { x: 0, y: 0.05 } }),
    ],
    clips: [sequenceClip()],
    lights: fixtureLights(),
    presentation: {
      ditheredLighting: true,
      grain: { cellPx: 2, strength: 0.5, bands: 6 },
      glow: true,
      cinematicTone: { exposure: 1.2, bands: 8 },
      orderedFog: { density: 0.06, levels: 4, orderedStrength: 0.9 },
      localFogVolumes: { enabled: true, volumes: [] },
      seededParticles: { enabled: true, emitters: [] },
      contactAO: { enabled: true },
      pointLights: [{ id: 'legacy-pt', color: [255, 128, 64], position: v(1, 1, 2), intensity: 0.7, range: 6 }],
      directional: { color: [255, 255, 240], intensity: 0.6, direction: v(0, -1, -0.5) },
    },
    ...overrides,
  })
}

function planFor(document = fixtureDocument(), profile = GODOT_CINEMATIC_SHOT_PROFILE) {
  const d1 = planCinematicDelivery({ document, profile: profile.d1, sequence: { clipId: 'seq-1' } })
  const bake = planRuntimeSequenceBake({ document, sequence: { clipId: 'seq-1' }, profile: profile.d1 })
  const plan = planShotCameraLightExport({ document, profile, sequence: { clipId: 'seq-1' }, bake })
  return { document, profile, d1, bake, plan }
}

describe('D3 shot camera, light and material export', () => {
  it('consumes D1/D2 header, IDs and fingerprint and passes parse-back validation', () => {
    const { document, d1, bake, plan } = planFor()
    expect(plan.schemaVersion).toBe(SHOT_CAMERA_LIGHT_EXPORT_SCHEMA_VERSION)
    expect(plan.plannerVersion).toBe(SHOT_CAMERA_LIGHT_PLANNER_VERSION)
    expect(plan.header.source.fingerprint).toBe(cinematicSourceFingerprint(document))
    expect(plan.header.source.fingerprint).toBe(d1.evidence.sourceFingerprint)
    expect(plan.header.d1PlanFingerprint).toBe(d1.evidence.planFingerprint)
    expect(plan.header.d2PlanFingerprint).toBe(bake.evidence.planFingerprint)
    expect(plan.events).toEqual(bake.events)
    expect(plan.cameraSelection.cutIds).toEqual(d1.cuts.map((c) => c.cutId))
    expect(plan.cuts.map((c) => c.cutId)).toEqual(d1.cuts.map((c) => c.cutId))
    expect(plan.header.conventions.timeRoundingRule).toBe(d1.header.conventions.timeRoundingRule)
    expect(plan.header.conventions.export).toEqual(d1.header.conventions.export)
    expect(plan.cameras.length).toBe(2)
    expect(plan.cameras.map((c) => c.cameraRecordId).sort()).toEqual(['cam-close', 'cam-wide'])

    // D2 cameraTracks/lensKeys are consumed directly for pose and lens lanes.
    const bakedCamera = bake.clips[0]!.cameraTracks
    expect(plan.cameras.reduce((n, c) => n + c.keys.length, 0))
      .toBe(bakedCamera.reduce((n, t) => n + t.keys.length, 0))
    expect(plan.lens.keys).toEqual([...bake.clips[0]!.lensKeys].sort((a, b) =>
      a.sourceFrame - b.sourceFrame || a.cutId.localeCompare(b.cutId) || a.cameraId.localeCompare(b.cameraId)))

    const sidecar = toShotCameraLightSidecar(plan)
    expect(sidecar.kind).toBe(SHOT_CAMERA_LIGHT_SIDECAR_KIND)
    expect(sidecar.destination).toBe('cinematic/shot-camera-light.json')
    expect(plan.validation.ok).toBe(true)
    expect(plan.validation.errors).toEqual([])
    expect(Object.values(plan.validation.sections).every(Boolean)).toBe(true)
    expect(plan.validation.measurements.maxAimErrorDegrees).toBeLessThan(0.1)
    expect(plan.validation.measurements.maxFovErrorDegrees).toBeLessThan(0.1)
    expect(plan.validation.measurements.maxEmissiveError).toBeLessThan(1e-4)
    expect(plan.validation.measurements.maxOpacityError).toBeLessThan(1e-4)
    expect(plan.validation.measurements.maxLightAimErrorDegrees).toBeLessThan(0.1)
    expect(validateShotCameraLightExport(JSON.stringify(sidecar), { document, clip: document.clips[0] })).toEqual(plan.validation)

    // Pure plan: repeated/cloned results and fingerprints agree; source unchanged.
    const before = canonicalCinematicJson(document)
    const again = planShotCameraLightExport({ document, profile: GODOT_CINEMATIC_SHOT_PROFILE, sequence: { clipId: 'seq-1' }, bake })
    expect(again).toEqual(plan)
    expect(again.evidence.planFingerprint).toBe(plan.evidence.planFingerprint)
    expect(shotCameraLightPlanFingerprint(plan)).toBe(plan.evidence.planFingerprint)
    expect(canonicalCinematicJson(document)).toBe(before)
    expect(plan.evidence.playbackVerified).toBe(false)
    assertShotCameraLightExportReady(plan)
  })

  it('preserves world aims through parent transforms and samples punctual light cones/range/intensity', () => {
    const { document, plan } = planFor()
    const clip = document.clips[0]!
    const spot = plan.lights.find((l) => l.sourceId === 'spot-key')!
    expect(spot.kind).toBe('spot')
    expect(spot.worldAimPreserved).toBe(true)
    expect(spot.parentNodeId).toBe('g-rig')
    expect(spot.aimTargetNodeId).toBe('part-target')
    expect(spot.keys.length).toBeGreaterThan(2)
    for (const key of spot.keys) {
      expect(key.aimPoint).not.toBeNull()
      expect(key.aiming).toBe(true)
      expect(key.innerConeAngleDegrees).toBe(12)
      expect(key.outerConeAngleDegrees).toBe(34)
      expect(key.range).toBe(12)
      expect(key.outerConeAngleTarget).toBeCloseTo(34 * Math.PI / 180, 5)
      expect(key.rangeTarget).toBe(12)
      // Pointing from the parented socket toward the animated aim target.
      const toAim = {
        x: key.aimPoint!.x - key.position.x,
        y: key.aimPoint!.y - key.position.y,
        z: key.aimPoint!.z - key.position.z,
      }
      const len = Math.hypot(toAim.x, toAim.y, toAim.z)
      expect((key.forward.x * toAim.x + key.forward.y * toAim.y + key.forward.z * toAim.z) / len).toBeCloseTo(1, 5)
    }
    // Compare samples to the native evaluator, not a guessed transform chain.
    const midFrame = spot.keys[Math.floor(spot.keys.length / 2)]!.sourceFrame
    const native = evaluateClipLightRig(document, clip, midFrame, { registry: LIGHT_PROPERTY_REGISTRY })
    const nativeSpot = native.lights.find((l) => l.id === 'spot-key')!
    const emitted = spot.keys.find((k) => k.sourceFrame === midFrame)!
    expect(emitted.position).toEqual(nativeSpot.worldPosition)
    expect(emitted.rotation).toEqual(nativeSpot.worldRotation)
    expect(emitted.intensity).toBeCloseTo(nativeSpot.effectiveIntensity, 6)
    expect(emitted.colorLinear).toEqual([...nativeSpot.colorLinear])

    const directional = plan.lights.find((l) => l.sourceId === 'dir-sun')!
    expect(directional.parentNodeId).toBe('g-rig')
    expect(directional.keys[0]!.range).toBeNull()
    const point = plan.lights.find((l) => l.sourceId === 'point-fill')!
    expect(point.keys[0]!.innerConeAngleDegrees).toBeNull()
    expect(point.keys[0]!.outerConeAngleDegrees).toBeNull()

    // Area emitter is preserved as unsupported data, never emitted as a point.
    const area = plan.unsupportedLights.find((l) => l.sourceId === 'area-panel')!
    expect(area.kind).toBe('rectangular')
    expect(area.downgradedToPoint).toBe(false)
    expect(area.width).toBe(1.2)
    expect(area.height).toBe(0.6)
    expect(area.range).toBe(10)
    expect(plan.lights.some((l) => l.sourceId === 'area-panel')).toBe(false)
  })

  it('samples animated emissive and opacity against the native property reference', () => {
    const { document, plan } = planFor()
    const clip = document.clips[0]!
    const material = plan.materials.find((m) => m.sourceId === 'mat-glow')!
    expect(material.blending).toBe('alpha-blend')
    expect(material.colorSpace).toBe('linear-rgb')
    expect(material.laneProperties).toEqual(['emissive', 'emissiveStrength', 'opacity'])
    expect(material.keys.length).toBeGreaterThan(2)
    const tracks = resolvePropertyTracks(document, clip)
    for (const key of material.keys) {
      const overlay = samplePropertyTracks(tracks, key.sourceFrame)
      expect(overlayPropertyNumber(overlay, 'emissiveStrength')).toBeCloseTo(key.emissiveStrength, 5)
      expect(overlayPropertyNumber(overlay, 'opacity')).toBeCloseTo(key.opacity, 5)
      expect(key.emission[0]).toBeCloseTo(key.emissive[0] * key.emissiveStrength, 5)
      expect(sampleClipProperties(document, clip, key.sourceFrame).frame).toBe(key.sourceFrame)
    }
    // Midpoint ramp is interpolated, not held at a key.
    const mid = material.keys.find((k) => k.sourceFrame === 6)!
    expect(mid.emissiveStrength).toBeCloseTo(2.5, 5)
    expect(mid.opacity).toBeCloseTo(0.7, 5)
    expect(plan.validation.measurements.maxEmissiveError).toBeLessThan(1e-4)
    expect(plan.validation.measurements.maxOpacityError).toBeLessThan(1e-4)
  })

  it('expresses camera selection and lens animation separately per target channel policy', () => {
    const { plan: godot } = planFor(fixtureDocument(), GODOT_CINEMATIC_SHOT_PROFILE)
    expect(godot.cameraSelection.placement).toBe('sidecar')
    expect(godot.lens.placement).toBe('sidecar')
    expect(godot.header.channels.cameraPose).toBe('baked')
    expect(godot.cameraSelection.spans.map((s) => s.cameraId)).toEqual(['cam-wide', 'cam-close'])
    expect(godot.cameraSelection.spans[0]!.spanEndOutputFrameExclusive).toBe(godot.cameraSelection.spans[1]!.outputFrame)
    expect(godot.cameraSelection.note).toContain('separate sidecar lane')
    expect(godot.cameras.every((c) => c.focusKeys.length === c.keys.length)).toBe(true)
    expect(godot.cameras.every((c) => c.focusKeys.every((f) => f.focusMeters > 0))).toBe(true)
    expect(godot.cameras[0]!.lensKeys.every((l) => l.projection === 'perspective' && l.fovDegrees !== null && l.fovDegrees > 0)).toBe(true)

    const { plan: channel } = planFor(fixtureDocument(), PUNCTUAL_CHANNEL_SHOT_PROFILE)
    expect(channel.lens.placement).toBe('channel')
    expect(channel.cameraSelection.placement).toBe('sidecar')
    expect(channel.header.conversions.targetConeAngleUnit).toBe('radians')
    expect(channel.header.conversions.intensityTargetUnit).toContain('candela')
    expect(channel.header.conversions.calibrationStatus).toBe('unverified')
    expect(channel.lights.find((l) => l.sourceId === 'spot-key')!.keys[0]!.outerConeAngleTarget)
      .toBeCloseTo(34 * Math.PI / 180, 5)
    expect(channel.effects.find((e) => e.feature === 'spot-lights')!.status).toBe('exact')
    expect(channel.effects.find((e) => e.feature === 'point-lights')!.status).toBe('exact')
  })

  it('emits explicit sidecar for glow, dither, fog and native-only lighting lines', () => {
    const { document, plan } = planFor(fixtureDocument(), GODOT_CINEMATIC_SHOT_PROFILE)
    const lines = summarizeNativeOnlyLightingEffects(document)
    expect(plan.nativeOnlyLighting.map((l) => l.line)).toEqual(lines)
    expect(plan.validation.nativeOnlyLighting).toMatchObject({ verbatim: true, valid: true })
    for (const line of plan.nativeOnlyLighting) {
      expect(plan.effects.some((e) => e.feature === line.feature)).toBe(true)
      expect(line.sidecarDestination === null || line.sidecarDestination.startsWith('cinematic/')).toBe(true)
    }
    const effects = new Map(plan.effects.map((e) => [e.feature, e]))
    expect(effects.get('glow-post-pass')!.status).toBe('sidecar')
    expect(effects.get('dithered-lighting')!.status).toBe('sidecar')
    expect(effects.get('fog')!.status).toBe('sidecar')
    expect(effects.get('area-lights')!.status).toBe('omitted')
    expect(plan.atmosphere.some((a) => a.feature === 'glow-post-pass' && (a.authored as { glow?: boolean }).glow === true)).toBe(true)
    expect(plan.atmosphere.some((a) => a.feature === 'ordered-fog' && (a.authored as { density?: number }).density === 0.06)).toBe(true)
    expect(plan.lightingSummary.sidecarEffectIds).toContain('glow-post-pass')
    expect(plan.lightingSummary.emittedSpotLights).toContain('spot-key')
    expect(plan.lightingSummary.unsupportedAreaLights).toEqual(['area-panel'])
    expect(plan.lightingSummary.nativeOnlyLineCount).toBe(lines.length)

    const sidecars = toShotCameraLightSidecars(plan)
    expect(sidecars.map((s) => s.destination)).toEqual([
      SHOT_CAMERA_LIGHT_DESTINATIONS.cameraCuts,
      SHOT_CAMERA_LIGHT_DESTINATIONS.lighting,
      SHOT_CAMERA_LIGHT_DESTINATIONS.atmosphere,
    ])
    const lighting = sidecars.find((s) => s.destination === SHOT_CAMERA_LIGHT_DESTINATIONS.lighting)!.payload
    expect((lighting.nativeOnlyLighting as unknown[]).length).toBe(lines.length)
  })

  it('omits glow/fog/dither visibly under portable GLB and rejects when required', () => {
    const { plan } = planFor(fixtureDocument(), PORTABLE_GLB_SHOT_PROFILE)
    expect(plan.ok).toBe(true)
    const effects = new Map(plan.effects.map((e) => [e.feature, e]))
    expect(effects.get('glow-post-pass')!.status).toBe('omitted')
    expect(effects.get('dithered-lighting')!.status).toBe('omitted')
    expect(effects.get('fog')!.status).toBe('omitted')
    expect(effects.get('point-lights')!.status).toBe('omitted')
    expect(effects.get('glow-post-pass')!.sidecarDestination).toBeNull()
    expect(plan.atmosphere).toEqual([])
    expect(plan.lightingSummary.omittedEffectIds).toEqual(expect.arrayContaining(['glow-post-pass', 'dithered-lighting', 'fog']))
    expect(plan.losses.some((l) => l.feature === 'glow-post-pass')).toBe(true)
    expect(plan.losses.some((l) => l.feature === 'point-lights' && l.message.includes('point-fill'))).toBe(true)
    expect(plan.validation.nativeOnlyLighting.valid).toBe(true)
    // Typed and legacy presentation emitters both appear explicitly in unsupportedLights.
    expect(plan.unsupportedLights.map((l) => l.sourceId).sort()).toEqual([
      'area-panel', 'dir-sun', 'legacy-pt', 'point-fill', 'presentation:directional', 'spot-key',
    ])
    expect(plan.unsupportedLights.every((l) => l.downgradedToPoint === false)).toBe(true)

    const blocked = planShotCameraLightExport({
      document: fixtureDocument(),
      profile: PLAIN_IMPORT_SHOT_PROFILE,
      sequence: { clipId: 'seq-1' },
      requiredFeatures: ['glow-post-pass', 'area-lights', 'point-lights', 'directional-light'],
    })
    expect(blocked.ok).toBe(false)
    expect(blocked.readyToWrite).toBe(false)
    expect(blocked.status).toBe('blocked')
    expect(blocked.effects.find((e) => e.feature === 'glow-post-pass')!.status).toBe('error')
    expect(blocked.effects.find((e) => e.feature === 'area-lights')!.status).toBe('error')
    expect(blocked.issues.some((i) => i.code === 'required-light-unsupported' && i.feature === 'point-lights' && i.nodeId === 'point-fill')).toBe(true)
    expect(blocked.issues.some((i) => i.code === 'required-light-unsupported' && i.feature === 'point-lights' && i.nodeId === 'legacy-pt')).toBe(true)
    expect(blocked.issues.some((i) => i.code === 'required-light-unsupported' && i.feature === 'directional-light' && i.nodeId === 'presentation:directional')).toBe(true)
    expect(() => assertShotCameraLightExportReady(blocked)).toThrow(ShotCameraLightExportBlockedError)
  })

  it('rejects required area lights without downgrading to a point fallback', () => {
    const document = fixtureDocument()
    const blocked = planShotCameraLightExport({
      document,
      profile: GODOT_CINEMATIC_SHOT_PROFILE,
      sequence: { clipId: 'seq-1' },
      requiredFeatures: ['area-lights'],
    })
    expect(blocked.ok).toBe(false)
    expect(blocked.effects.find((e) => e.feature === 'area-lights')!.status).toBe('error')
    expect(blocked.unsupportedLights.find((l) => l.sourceId === 'area-panel')).toMatchObject({
      kind: 'rectangular',
      downgradedToPoint: false,
      width: 1.2,
      height: 0.6,
    })
    expect(blocked.lights.some((l) => l.sourceId === 'area-panel')).toBe(false)
    expect(blocked.issues.some((i) => i.code === 'required-light-unsupported' && i.nodeId === 'area-panel')).toBe(true)
  })

  it('keeps orthographic shots sidecar verbatim instead of converting to perspective', () => {
    const doc = fixtureDocument()
    const cameras = (doc.cameras ?? []).map((c) => c.id === 'cam-close'
      ? camera('cam-close', 'Close', { projection: 'orthographic', orthoHeight: 2.5, position: v(0, 1, 4), target: v(0, 0.5, 0) })
      : c)
    const clip: AnimationClip = {
      ...doc.clips[0]!,
      cameraTracks: (doc.clips[0]!.cameraTracks ?? []).map((t) => t.cameraId === 'cam-close'
        ? { ...t, keys: t.keys.map((k) => ({ ...k, fovDegrees: undefined, orthoHeight: 2.5 })) }
        : t),
    }
    const document = { ...doc, cameras, clips: [clip] }
    const plan = planShotCameraLightExport({ document, profile: GODOT_CINEMATIC_SHOT_PROFILE, sequence: { clipId: 'seq-1' } })
    expect(plan.orthographicCameras.length).toBe(1)
    expect(plan.orthographicCameras[0]).toMatchObject({ cameraRecordId: 'cam-close', projection: 'orthographic', notConvertedToPerspective: true })
    expect(plan.cameras.every((c) => c.cameraRecordId !== 'cam-close')).toBe(true)
    expect(plan.effects.find((e) => e.feature === 'orthographic-camera')!.status).toBe('sidecar')
    expect(plan.validation.ok).toBe(true)
  })

  it('parse-back validator rejects bad units, cone angles, camera direction, targets and native-only lines', () => {
    const { document, plan } = planFor()
    const sidecar = toShotCameraLightSidecar(plan)
    const clone = () => mutableClone(sidecar)
    const native = { document, clip: document.clips[0]! }

    const badUnits = clone()
    ;(badUnits.header.conventions.units as Record<string, unknown>).position = 'feet'
    const unitsReport = validateShotCameraLightExport(badUnits, native)
    expect(unitsReport.ok).toBe(false)
    expect(unitsReport.units.positionMetres).toBe(false)
    expect(unitsReport.sections.units).toBe(false)

    const badCone = clone()
    badCone.lights.find((l) => l.sourceId === 'spot-key')!.keys[0]!.outerConeAngleDegrees = 90
    const coneReport = validateShotCameraLightExport(badCone, native)
    expect(coneReport.ok).toBe(false)
    expect(coneReport.sections['cone-angles']).toBe(false)
    expect(coneReport.errors.some((e) => e.includes('[0,90)'))).toBe(true)

    const badDirection = clone()
    const spotKey = badDirection.lights.find((l) => l.sourceId === 'spot-key')!
    spotKey.keys[0]!.forward = { x: 0, y: 0, z: 1 }
    spotKey.keys[0]!.rotation = { x: 1, y: 0, z: 0, w: 0 }
    badDirection.cameras[0]!.keys[0]!.rotation = { x: 1, y: 0, z: 0, w: 0 }
    const dirReport = validateShotCameraLightExport(badDirection, native)
    expect(dirReport.ok).toBe(false)
    expect(dirReport.sections['camera-direction']).toBe(false)
    expect(dirReport.sections['sampled-comparison']).toBe(false)
    expect(dirReport.measurements.maxAimErrorDegrees).toBeGreaterThan(0.1)

    const badPosition = clone()
    badPosition.cameras[0]!.keys[0]!.position.x += 0.5
    const positionReport = validateShotCameraLightExport(badPosition, native)
    expect(positionReport.ok).toBe(false)
    expect(positionReport.sections['camera-direction']).toBe(false)
    expect(positionReport.measurements.maxPositionErrorMeters).toBeGreaterThan(0.1)
    expect(positionReport.errors.some((e) => e.includes('native eye position error'))).toBe(true)

    const badFocus = clone()
    badFocus.cameras[0]!.focusKeys[0]!.focusMeters += 0.5
    const focusReport = validateShotCameraLightExport(badFocus, native)
    expect(focusReport.ok).toBe(false)
    expect(focusReport.sections['camera-direction']).toBe(false)
    expect(focusReport.measurements.maxFocusErrorMeters).toBeGreaterThan(0.1)
    expect(focusReport.errors.some((e) => e.includes('focusMeters'))).toBe(true)

    const badTarget = clone()
    badTarget.cuts[0]!.cameraId = 'cam-missing'
    const targetReport = validateShotCameraLightExport(badTarget, native)
    expect(targetReport.ok).toBe(false)
    expect(targetReport.targetReferences.missingIds).toContain('camera:cam-missing')

    const badSummary = clone()
    badSummary.nativeOnlyLighting[0]!.line = 'reworded native-only line'
    const summaryReport = validateShotCameraLightExport(badSummary, native)
    expect(summaryReport.ok).toBe(false)
    expect(summaryReport.nativeOnlyLighting.verbatim).toBe(false)

    expect(validateShotCameraLightExport('{bad json').ok).toBe(false)
    const noNative = validateShotCameraLightExport(JSON.stringify(sidecar))
    expect(noNative.sections['sampled-comparison']).toBe(false)
    expect(noNative.warnings.some((w) => w.includes('unverified'))).toBe(true)
  })

  it('documents and validates centimetre/radian target conversions with calibration status', () => {
    const document = fixtureDocument()
    const profile = {
      ...GODOT_CINEMATIC_SHOT_PROFILE,
      d1: { ...GODOT_CINEMATIC_SHOT_PROFILE.d1, profileId: 'candidate-cm-radians' },
      lightEncoding: {
        ...GODOT_CINEMATIC_SHOT_PROFILE.lightEncoding,
        distanceUnit: 'centimetres' as const,
        distanceConversion: 'Source metres → target centimetres (×100); candidate convention, host-unverified.',
        intensity: {
          targetUnit: 'candela / lux',
          conversion: 'targetIntensity = sourceLinearIntensity × K; K requires measured calibration.',
          calibrationStatus: 'unverified' as const,
        },
      },
    }
    const plan = planShotCameraLightExport({ document, profile, sequence: { clipId: 'seq-1' } })
    expect(plan.ok).toBe(true)
    expect(plan.header.conversions.targetDistanceUnit).toBe('centimetres')
    expect(plan.header.conversions.targetConeAngleUnit).toBe('radians')
    expect(plan.header.conversions.calibrationStatus).toBe('unverified')
    const spot = plan.lights.find((l) => l.sourceId === 'spot-key')!
    expect(spot.keys.every((k) => k.range === 12 && k.rangeTarget === 1200)).toBe(true)
    expect(spot.keys.every((k) => Math.abs(k.outerConeAngleTarget! - 34 * Math.PI / 180) < 1e-5)).toBe(true)
    expect(plan.validation.sections['cone-angles']).toBe(true)
    expect(plan.validation.sections.units).toBe(true)

    const point = plan.lights.find((l) => l.sourceId === 'point-fill')!
    expect(point.keys.every((k) => k.range === 8 && k.rangeTarget === 800 && k.innerConeAngleDegrees === null)).toBe(true)

    const tamperedSpot = mutableClone(toShotCameraLightSidecar(plan))
    tamperedSpot.lights.find((l) => l.sourceId === 'spot-key')!.keys[0]!.rangeTarget = 12
    const spotReport = validateShotCameraLightExport(tamperedSpot, { document, clip: document.clips[0]!, profile })
    expect(spotReport.ok).toBe(false)
    expect(spotReport.sections['cone-angles']).toBe(false)
    expect(spotReport.errors.some((e) => e.includes('range conversion mismatch'))).toBe(true)

    // Point lights have no cone null-skip: range conversion is still checked.
    const tamperedPoint = mutableClone(toShotCameraLightSidecar(plan))
    tamperedPoint.lights.find((l) => l.sourceId === 'point-fill')!.keys[0]!.rangeTarget = 8
    const pointReport = validateShotCameraLightExport(tamperedPoint, { document, clip: document.clips[0]!, profile })
    expect(pointReport.ok).toBe(false)
    expect(pointReport.sections['cone-angles']).toBe(false)
    expect(pointReport.errors.some((e) => e.includes('point-fill') && e.includes('range conversion mismatch'))).toBe(true)
  })

  it('blocks stale source pins and mismatched D2 bake provenance before emission', () => {
    const document = fixtureDocument()
    const stale = planShotCameraLightExport({
      document,
      profile: GODOT_CINEMATIC_SHOT_PROFILE,
      sequence: { clipId: 'seq-1' },
      sourceFingerprint: 'deadbeef',
    })
    expect(stale.ok).toBe(false)
    expect(stale.issues.some((i) => i.code === 'source-fingerprint-mismatch')).toBe(true)

    const otherDoc = fixtureDocument({ id: 'project-other' })
    const foreignBake = planRuntimeSequenceBake({ document: otherDoc, sequence: { clipId: 'seq-1' }, profile: GODOT_CINEMATIC_SHOT_PROFILE.d1 })
    const mismatched = planShotCameraLightExport({
      document,
      profile: GODOT_CINEMATIC_SHOT_PROFILE,
      sequence: { clipId: 'seq-1' },
      bake: foreignBake,
    })
    expect(mismatched.ok).toBe(false)
    expect(mismatched.issues.some((i) => i.code === 'd2-fingerprint-mismatch')).toBe(true)
    expect(() => assertShotCameraLightExportReady(mismatched)).toThrow(ShotCameraLightExportBlockedError)
  })

  it('keeps legacy GLB extras and source document intact', () => {
    const { document, plan } = planFor()
    expect(plan.legacy.legacyExportsUnchanged).toBe(true)
    expect(plan.evidence.playbackVerified).toBe(false)
    expect(plan.sidecar.evidence.playbackVerified).toBe(false)
    expect(expectedLegacyAssetExtras(document)).toEqual(glbAssetExtrasForDocument(document))
    expect(plan.nativeOnlyLighting.map((l) => l.line)).toEqual(summarizeNativeOnlyLightingEffects(document))
    const sidecarJson = JSON.stringify(toShotCameraLightSidecar(plan))
    expect(JSON.parse(sidecarJson).header.source.fingerprint).toBe(cinematicSourceFingerprint(document))
    expect(documentTypedLights(document).length).toBe(4)
  })
})

function overlayPropertyNumber(overlay: ReturnType<typeof samplePropertyTracks>, property: string): number | undefined {
  const entry = overlay.values.find((v) => v.targetKind === 'material' && v.targetId === 'mat-glow' && v.property === property)
  return typeof entry?.value === 'number' ? entry.value : undefined
}
