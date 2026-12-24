/**
 * I1 qualification gate (`lowpoly-modler-5pss.7.2`): prove a moving
 * searchlight + material awakening on the dressed I0 fixture without
 * proxy geometry, headlessly.
 *
 * Method: clone the synthetic dressed fixture in-test, parent a real
 * typed spot to the survey pod via lampAuthoring world-preserving
 * create+attach, keep the fixture's transform-keyed craft flyby, and
 * author dormant-eye + nine staggered relay material lanes (M03
 * `setPropertyKey`/`replacePropertyKeys` seams) plus a spot intensity
 * lane (lampAuthoring light-lane seam). Assertions consume native
 * evaluation (`evaluateClipLightRig`), the R03 CPU references
 * (`resolveTypedLights`/`evaluateTypedLocalLight`) and the R08 CPU
 * shadow atlas — no live scene, render, snapshot or export is used.
 *
 * GPU/host pixel parity is explicitly UNAVAILABLE in this headless
 * run (no host capture): where a criterion could only be settled on
 * GPU, the CPU reference evidence is substituted and labelled
 * `cpu-reference` in the evidence record (7.2.md).
 *
 * Relay materials are landed fixture data (7.6, F1 in 7.2.md): the
 * dressed fixture ships one rest-off material per relay
 * (`mat-relay-amber-01..09`, emissiveStrength 0, index-aligned with the
 * relay lamps), so the staggered lanes below address each relay
 * directly on the cloned fixture — no in-test material cloning. The
 * former F2 mixed-clip `readPropertyValue` gap has also landed (1.15):
 * material readback on this light+material clip is asserted directly
 * below instead of pinning the old throw.
 */
import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { resolveClipTracks, sampleClipPose } from './animationPose'
import { replacePropertyKeys, readPropertyValue, applyPropertyOverlay } from './animationEdits'
import {
  CINEMATIC_FIXTURE_CLIP_ID,
  cinematicRelayMaterialId,
  createCinematicFixtureDocument,
} from './cinematicFixture'
import {
  validateProjectDocument,
  type ProjectDocument,
  type Quaternion,
  type Vec3,
} from './document'
import {
  evaluateClipLightRig,
  evaluateLightRig,
  LIGHT_PROPERTY_REGISTRY,
  type EvaluatedLightRig,
  type EvaluatedTypedLight,
} from './lightEvaluation'
import {
  attachLamp,
  createLamp,
  patchLamp,
  replaceLightPropertyKeys,
  type CreateLampInput,
} from './lampAuthoring'
import {
  materialConsumerPartIds,
  resolvePropertyTracks,
  restPropertyValue,
  samplePropertyTracks,
} from './propertyLanes'
import { EditorSession } from './session'
import { documentTypedLights } from './typedLights'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import {
  evaluateTypedLocalLight,
  evaluateTypedLights,
  resolveTypedLights,
} from '../viewport/typedLightShading'
import {
  boxSpotShadowTriangles,
  createSpotShadowAtlas,
  renderSpotShadowDepth,
  resolveSpotShadowPlan,
  sampleSpotShadowVisibility,
  shadowFlagsFromEvaluatedRig,
  spotShadowVisibilityForPlan,
  type SpotShadowCaster,
} from '../viewport/spotShadow'

const SPOT_ID = 'lamp-survey-spot-i1'
const POD_ID = 'grp-craft-pod'
const LENS_PART_ID = 'cin-pod-lens'
const STEP4_PART_ID = 'cin-stepped-bow-step-04'
const EYE_MATERIAL_ID = 'mat-eye-core'
const PANEL_MATERIAL_ID = 'mat-panel-albedo'

/** Storyboard frames at the authored 24 fps rate (integration.md beats). */
const FRAME = {
  ignitionMinus1: 239, // 10 s scan beat starts at 240
  ignition: 240,
  scanMid: 300,
  bow: 360, // 15 s, pod beside the stepped bow
  relayStart: 456, // 19 s relay startup beat
  eyeStart: 528, // 22 s core-awakens beat
  eyeAwake: 600, // 25 s
  eyePulse: 624,
  lastEmitted: 815,
  terminal: 816, // 34 s terminal pose, evaluated independently
} as const

const pad2 = (n: number): string => String(n).padStart(2, '0')
/** Fixture-owned per-relay material ids (7.6); aliased at the lane call sites. */
const relayMaterialId = cinematicRelayMaterialId
const relayLampPartId = (index1Based: number): string => `cin-relay-${pad2(index1Based)}-lamp`
/** Relay i (1-based) startup frame: 456 + 6*(i-1) (19 s beat, 0.25 s stagger). */
const relayStartFrame = (index1Based: number): number => FRAME.relayStart + 6 * (index1Based - 1)

function clipOf(document: ProjectDocument) {
  const clip = document.clips.find((c) => c.id === CINEMATIC_FIXTURE_CLIP_ID)
  if (clip === undefined) throw new Error(`fixture clip ${CINEMATIC_FIXTURE_CLIP_ID} missing`)
  return clip
}

function nodeOf(document: ProjectDocument, nodeId: string) {
  const node =
    document.groups.find((g) => g.id === nodeId) ?? document.parts.find((p) => p.id === nodeId)
  if (node === undefined) throw new Error(`node ${nodeId} missing`)
  return node
}

/** World position of a node's pivot at the rest pose or at `frame`. */
function worldPositionAt(document: ProjectDocument, nodeId: string, frame?: number): Vec3 {
  const node = nodeOf(document, nodeId)
  const poses =
    frame === undefined
      ? undefined
      : sampleClipPose(resolveClipTracks(document, clipOf(document)), frame)
  const e = createNodeWorldMatrix(node, document, poses).elements
  return { x: e[12]!, y: e[13]!, z: e[14]! }
}

function worldMatrixAt(document: ProjectDocument, nodeId: string, frame?: number): THREE.Matrix4 {
  const node = nodeOf(document, nodeId)
  const poses =
    frame === undefined
      ? undefined
      : sampleClipPose(resolveClipTracks(document, clipOf(document)), frame)
  return createNodeWorldMatrix(node, document, poses)
}

/** World quaternion from a node's world matrix (fixture parents are unit-scale). */
function worldQuatAt(document: ProjectDocument, nodeId: string, frame?: number): THREE.Quaternion {
  const pos = new THREE.Vector3()
  const quat = new THREE.Quaternion()
  const scale = new THREE.Vector3()
  worldMatrixAt(document, nodeId, frame).decompose(pos, quat, scale)
  return quat
}

function rigAt(document: ProjectDocument, frame: number): EvaluatedLightRig {
  return evaluateClipLightRig(document, clipOf(document), frame)
}

function spotEntry(rig: EvaluatedLightRig): EvaluatedTypedLight {
  const entry = rig.lights.find((l) => l.id === SPOT_ID)
  if (entry === undefined) throw new Error(`spot ${SPOT_ID} missing from rig`)
  return entry
}

const numValue = (value: unknown): number => {
  if (typeof value !== 'number') throw new Error(`expected numeric lane value, got ${String(value)}`)
  return value
}
const rgbValue = (value: unknown): [number, number, number] => {
  if (!Array.isArray(value) || value.length !== 3) throw new Error('expected rgb lane value')
  return [value[0]!, value[1]!, value[2]!]
}
/**
 * Material-lane readback through the LIGHT registry resolver.
 * (`animationEdits.readPropertyValue` now resolves only the requested
 * lane and accepts a merged registry — F2 fixed in 1.15; qualification
 * overlay sampling below still goes through `resolvePropertyTracks`
 * with `LIGHT_PROPERTY_REGISTRY` (builtins included).)
 */
function sampledMaterialValue(
  document: ProjectDocument,
  materialId: string,
  property: string,
  frame: number,
): unknown {
  const lightIds = new Set(documentTypedLights(document).map((l) => l.id))
  const tracks = resolvePropertyTracks(document, clipOf(document), {
    registry: LIGHT_PROPERTY_REGISTRY,
    targetExists: (kind, id) => kind === 'light' && lightIds.has(id),
  })
  const overlay = samplePropertyTracks(tracks, frame)
  const entry = overlay.values.find(
    (v) => v.targetKind === 'material' && v.targetId === materialId && v.property === property,
  )
  if (entry !== undefined) return entry.value
  return restPropertyValue(document, 'material', materialId, property)
}
const materialStrengthAt = (document: ProjectDocument, materialId: string, frame: number): number =>
  numValue(sampledMaterialValue(document, materialId, 'emissiveStrength', frame))

interface QualifiedBuild {
  readonly document: ProjectDocument
  /** Fixture clone before lamp creation (undo-test baseline). */
  readonly preLampDocument: ProjectDocument
  readonly lampCreateInput: CreateLampInput
  /** Intended world socket (pod lens at rest) preserved by attach. */
  readonly intendedSocket: Vec3
  /** Intended world forward: from frame-360 socket toward step-04 centre. */
  readonly intendedDirection: Vec3
}

/**
 * Adapt the dressed fixture clone for I1 (see header): world-created
 * spot attached world-preserving to the survey pod, spot intensity
 * lane gated to zero before frame 240, dormant-eye emissive lane, and
 * nine staggered relay flicker/hold lanes on the fixture's own
 * per-relay rest-off materials. The input document is cloned and
 * never mutated.
 */
function buildQualifiedDocument(seed: ProjectDocument): QualifiedBuild {
  const document: ProjectDocument = structuredClone(seed)

  // --- Intended spot pose: lens socket, aimed at stepped-bow step 04 ---
  // The socket is sampled at frame 360 (scan beat end) so the free
  // rotation points down the beam that the stepped bow occludes; the
  // craft flyby keeps yaw 180, so the world direction is frame-stable.
  const lensAt360 = worldPositionAt(document, LENS_PART_ID, FRAME.bow)
  const step4AtRest = worldPositionAt(document, STEP4_PART_ID)
  const forward = new THREE.Vector3(
    step4AtRest.x - lensAt360.x,
    step4AtRest.y - lensAt360.y,
    step4AtRest.z - lensAt360.z,
  ).normalize()
  const zAxis = forward.clone().negate()
  const xAxis = new THREE.Vector3(0, 1, 0).cross(zAxis).normalize()
  const yAxis = zAxis.clone().cross(xAxis).normalize()
  const aimQuatThree = new THREE.Quaternion().setFromRotationMatrix(
    new THREE.Matrix4().makeBasis(xAxis, yAxis, zAxis),
  )
  const aimQuat: Quaternion = {
    x: aimQuatThree.x,
    y: aimQuatThree.y,
    z: aimQuatThree.z,
    w: aimQuatThree.w,
  }
  const lensRest = worldPositionAt(document, LENS_PART_ID)

  const preLampDocument: ProjectDocument = structuredClone(document)
  const lampCreateInput: CreateLampInput = {
    lampId: SPOT_ID,
    kind: 'spot',
    name: 'Survey searchlight (I1)',
    preset: 'searchlight',
    intensity: 3,
    range: 80,
    innerAngleDegrees: 12,
    outerAngleDegrees: 35,
    shadowEnabled: true,
    shadowWeight: 1,
    worldPosition: lensRest,
    worldRotation: aimQuat,
  }

  let qualified = createLamp(document, lampCreateInput)
  qualified = attachLamp(qualified, SPOT_ID, POD_ID) // world-preserving

  // --- Spot intensity lane: exactly 0 before the 10 s ignition frame ---
  qualified = replaceLightPropertyKeys(qualified, CINEMATIC_FIXTURE_CLIP_ID, SPOT_ID, 'intensity', [
    { frame: 0, value: 0 },
    { frame: FRAME.ignitionMinus1, value: 0 },
    { frame: FRAME.ignition, value: 3 },
    { frame: FRAME.terminal, value: 3 },
  ])

  // --- Dormant eye lane (mat-eye-core): black -> faint blue -> pulse -> hold ---
  qualified = replacePropertyKeys(
    qualified,
    CINEMATIC_FIXTURE_CLIP_ID,
    { targetKind: 'material', targetId: EYE_MATERIAL_ID, property: 'emissive' },
    [
      { frame: 0, value: [0, 0, 0] },
      { frame: FRAME.eyeStart, value: [0, 0, 0] },
      { frame: FRAME.eyeAwake, value: [0.04, 0.18, 0.55] },
      { frame: FRAME.terminal, value: [0.04, 0.18, 0.55] },
    ],
  )
  qualified = replacePropertyKeys(
    qualified,
    CINEMATIC_FIXTURE_CLIP_ID,
    { targetKind: 'material', targetId: EYE_MATERIAL_ID, property: 'emissiveStrength' },
    [
      { frame: 0, value: 0 },
      { frame: FRAME.eyeStart, value: 0 },
      { frame: 564, value: 0.5 },
      { frame: FRAME.eyeAwake, value: 0.9 },
      { frame: FRAME.eyePulse, value: 1.15 },
      { frame: 660, value: 1 },
      { frame: FRAME.terminal, value: 1 },
    ],
  )

  // --- Nine relay lanes: offset -> flicker -> settle on -> hold (no shutoff) ---
  for (let i = 1; i <= 9; i += 1) {
    const start = relayStartFrame(i)
    qualified = replacePropertyKeys(
      qualified,
      CINEMATIC_FIXTURE_CLIP_ID,
      { targetKind: 'material', targetId: relayMaterialId(i), property: 'emissiveStrength' },
      [
        { frame: 0, value: 0 },
        { frame: start - 1, value: 0 },
        { frame: start, value: 1 },
        { frame: start + 2, value: 0.15 },
        { frame: start + 4, value: 1 },
        { frame: FRAME.terminal, value: 1 },
      ],
    )
  }

  return {
    document: qualified,
    preLampDocument,
    lampCreateInput,
    intendedSocket: lensRest,
    intendedDirection: { x: forward.x, y: forward.y, z: forward.z },
  }
}

/** Stepped-bow world box casters from the fixture parts (R08 input). */
function steppedBowCasters(document: ProjectDocument): {
  casters: SpotShadowCaster[]
  step4: { centre: Vec3; half: Vec3 }
} {
  const casters: SpotShadowCaster[] = []
  let step4: { centre: Vec3; half: Vec3 } | undefined
  for (let i = 1; i <= 4; i += 1) {
    const partId = `cin-stepped-bow-step-${pad2(i)}`
    const pos = new THREE.Vector3()
    const quat = new THREE.Quaternion()
    const scale = new THREE.Vector3()
    createNodeWorldMatrix(nodeOf(document, partId), document).decompose(pos, quat, scale)
    const centre: Vec3 = { x: pos.x, y: pos.y, z: pos.z }
    const half: Vec3 = { x: Math.abs(scale.x) / 2, y: Math.abs(scale.y) / 2, z: Math.abs(scale.z) / 2 }
    casters.push({
      id: partId,
      triangles: boxSpotShadowTriangles(
        [centre.x, centre.y, centre.z],
        [half.x, half.y, half.z],
        { x: quat.x, y: quat.y, z: quat.z, w: quat.w },
      ),
    })
    if (partId === STEP4_PART_ID) step4 = { centre, half }
  }
  if (step4 === undefined) throw new Error('step-04 caster missing')
  return { casters, step4 }
}

/** Panel front-face centre + world normal from the fixture part matrices. */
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

const expectVecClose = (actual: Vec3 | null, expected: Vec3, tol = 1e-4): void => {
  expect(actual).not.toBeNull()
  expect(Math.abs(actual!.x - expected.x)).toBeLessThanOrEqual(tol)
  expect(Math.abs(actual!.y - expected.y)).toBeLessThanOrEqual(tol)
  expect(Math.abs(actual!.z - expected.z)).toBeLessThanOrEqual(tol)
}

describe('I1 build on the dressed fixture clone', () => {
  it('does not mutate the source fixture document', () => {
    const seed = createCinematicFixtureDocument('dressed')
    const build = buildQualifiedDocument(seed)
    // Seed untouched: no lamps, no property tracks, and the landed
    // per-relay rest-off materials intact (nine records, no shared one).
    expect(documentTypedLights(seed)).toEqual([])
    expect(clipOf(seed).propertyTracks).toBeUndefined()
    expect(seed.materials?.find((m) => m.id === 'mat-relay-amber')).toBeUndefined()
    const seedRelayMaterials = seed.materials?.filter((m) => m.id.startsWith('mat-relay-amber-'))
    expect(seedRelayMaterials).toHaveLength(9)
    expect(seedRelayMaterials?.every((m) => m.emissiveStrength === 0)).toBe(true)
    // Qualified clone carries the parented spot and the lanes.
    const lamp = documentTypedLights(build.document).find((l) => l.id === SPOT_ID)
    expect(lamp?.kind).toBe('spot')
    expect(lamp?.parentNodeId).toBe(POD_ID)
    expect(validateProjectDocument(build.document)).toEqual([])
  })

  it('landed dressed fixture relays rest dark on per-relay materials (7.6)', () => {
    // Former F1 defect pin, now the fixed contract: no shared relay
    // material, each lamp rests off extras on its own strength-0 record,
    // and with no lanes authored the sampled strength is 0 pre-startup.
    const seed = createCinematicFixtureDocument('dressed')
    expect(seed.materials?.find((m) => m.id === 'mat-relay-amber')).toBeUndefined()
    for (let i = 1; i <= 9; i += 1) {
      const materialId = relayMaterialId(i)
      const material = seed.materials?.find((m) => m.id === materialId)!
      // Triple retained for strength-lane activation; strength 0 is the off.
      expect(material.emissive).toEqual([0.9, 0.45, 0.06])
      expect(material.emissiveStrength).toBe(0)
      expect(materialStrengthAt(seed, materialId, 0)).toBe(0)
      expect(materialStrengthAt(seed, materialId, FRAME.relayStart - 1)).toBe(0)
      const lamp = seed.parts.find((p) => p.id === relayLampPartId(i))!
      expect(lamp.extras?.modlerCinematic).toMatchObject({ initialState: 'off' })
      expect(lamp.mesh.faces.every((f) => f.materialId === materialId)).toBe(true)
      // Exactly one consumer per per-relay material: stagger lanes are local.
      expect(materialConsumerPartIds(seed, materialId)).toEqual([relayLampPartId(i)])
    }
  })

  it('attach is world-preserving at rest (socket + forward reproduced)', () => {
    const build = buildQualifiedDocument(createCinematicFixtureDocument('dressed'))
    const rig = evaluateLightRig(build.document)
    const entry = spotEntry(rig)
    expect(entry.worldPoseResolved).toBe(true)
    expectVecClose(entry.worldPosition, build.intendedSocket)
    expectVecClose(entry.direction, build.intendedDirection)
    // World record rebased for R03: parent consumed, pose identical.
    expect(rig.worldRecords).toHaveLength(1)
    expect(rig.worldRecords[0]!.parentNodeId).toBeNull()
    expectVecClose(rig.worldRecords[0]!.position, build.intendedSocket)
  })
})

describe('I1 moving searchlight tracks the pod', () => {
  it('worldRecords match expected pod matrices at sampled frames', () => {
    const build = buildQualifiedDocument(createCinematicFixtureDocument('dressed'))
    const document = build.document
    const lamp = documentTypedLights(document).find((l) => l.id === SPOT_ID)!
    const frames = [0, FRAME.ignition, FRAME.scanMid, FRAME.bow, FRAME.relayStart, FRAME.eyeAwake, FRAME.terminal]
    const sockets: Vec3[] = []
    for (const frame of frames) {
      const rig = rigAt(document, frame)
      const entry = spotEntry(rig)
      const record = rig.worldRecords.find((r) => r.id === SPOT_ID)
      if (record === undefined) throw new Error(`no worldRecord at frame ${frame}`)
      // Expected socket: pod world matrix at this frame times authored local offset.
      const podMatrix = worldMatrixAt(document, POD_ID, frame)
      const expectedSocket = new THREE.Vector3(lamp.position.x, lamp.position.y, lamp.position.z)
        .applyMatrix4(podMatrix)
      expectVecClose(entry.worldPosition, { x: expectedSocket.x, y: expectedSocket.y, z: expectedSocket.z })
      expectVecClose(record.position, { x: expectedSocket.x, y: expectedSocket.y, z: expectedSocket.z })
      // Expected forward: pod orientation chain times authored local rotation (-Z).
      const expectedDir = new THREE.Vector3(0, 0, -1)
        .applyQuaternion(
          worldQuatAt(document, POD_ID, frame).multiply(
            new THREE.Quaternion(lamp.rotation.x, lamp.rotation.y, lamp.rotation.z, lamp.rotation.w),
          ),
        )
      expectVecClose(entry.direction, { x: expectedDir.x, y: expectedDir.y, z: expectedDir.z })
      expect(rig.diagnostics.filter((d) => d.lightId === SPOT_ID)).toEqual([])
      sockets.push(entry.worldPosition!)
    }
    // The socket really travels with the flyby (rest -> bow distance is large).
    const travel = Math.hypot(
      sockets[3]!.x - sockets[0]!.x,
      sockets[3]!.y - sockets[0]!.y,
      sockets[3]!.z - sockets[0]!.z,
    )
    expect(travel).toBeGreaterThan(50)
  })

  it('contributes exactly zero before ignition and lights at frame 240', () => {
    const document = buildQualifiedDocument(createCinematicFixtureDocument('dressed')).document
    const flat = panelFragment(document, 'cin-panel-flat')
    for (const frame of [0, 120, FRAME.ignitionMinus1]) {
      const rig = rigAt(document, frame)
      const entry = spotEntry(rig)
      expect(entry.effectiveIntensity).toBe(0)
      expect(entry.record.intensity).toBe(0)
      const resolved = resolveTypedLights(rig.worldRecords)
      const slot = resolved.locals.find((l) => l.id === SPOT_ID)
      // No spill: even if a zero-intensity record slots, its CPU contribution is exact 0.
      const contribution =
        slot === undefined
          ? { diffuse: [0, 0, 0] as const }
          : evaluateTypedLocalLight(slot, { position: flat.position, normal: flat.normal })
      expect([...contribution.diffuse]).toEqual([0, 0, 0])
      const aggregate = evaluateTypedLights(resolved, { position: flat.position, normal: flat.normal })
      expect([...aggregate.diffuse]).toEqual([0, 0, 0])
    }
    const onRig = rigAt(document, FRAME.ignition)
    expect(spotEntry(onRig).effectiveIntensity).toBe(3)
    const onSlot = resolveTypedLights(onRig.worldRecords).locals.find((l) => l.id === SPOT_ID)!
    const onContribution = evaluateTypedLocalLight(onSlot, {
      position: flat.position,
      normal: flat.normal,
    })
    expect(onContribution.diffuse[0]! + onContribution.diffuse[1]! + onContribution.diffuse[2]!).toBeGreaterThan(0)
  })
})

describe('I1 panel relief (CPU reference, R03)', () => {
  it('same-albedo panels with different normals receive different energy', () => {
    const document = buildQualifiedDocument(createCinematicFixtureDocument('dressed')).document
    const material = document.materials?.find((m) => m.id === PANEL_MATERIAL_ID)!
    // Identical albedo/material on both panels (fixture contract).
    for (const partId of ['cin-panel-flat', 'cin-panel-angled']) {
      const part = document.parts.find((p) => p.id === partId)!
      expect(part.mesh.faces.every((f) => f.materialId === PANEL_MATERIAL_ID)).toBe(true)
    }
    const flatFace = document.parts.find((p) => p.id === 'cin-panel-flat')!.mesh.faces[0]!
    const angledFace = document.parts.find((p) => p.id === 'cin-panel-angled')!.mesh.faces[0]!
    expect(angledFace.baseColor).toEqual(flatFace.baseColor)

    const rig = rigAt(document, FRAME.ignition)
    const slot = resolveTypedLights(rig.worldRecords).locals.find((l) => l.id === SPOT_ID)!
    const linear = new THREE.Color().setRGB(128 / 255, 134 / 255, 142 / 255, THREE.SRGBColorSpace)
    const panelMaterial = {
      metallic: material.metallic ?? 0,
      roughness: material.roughness ?? 1,
      baseColor: [linear.r, linear.g, linear.b] as [number, number, number],
    }
    const energy = (partId: string): number => {
      const frag = panelFragment(document, partId)
      const c = evaluateTypedLocalLight(slot, { position: frag.position, normal: frag.normal }, panelMaterial)
      return c.diffuse[0]! + c.diffuse[1]! + c.diffuse[2]!
    }
    const flatEnergy = energy('cin-panel-flat')
    const angledEnergy = energy('cin-panel-angled')
    expect(flatEnergy).toBeGreaterThan(0)
    expect(angledEnergy).toBeGreaterThan(0)
    // CPU-reference evidence (no GPU host): relief reads as an energy ratio.
    expect(Math.max(flatEnergy, angledEnergy)).toBeGreaterThan(Math.min(flatEnergy, angledEnergy) * 1.5)
  })
})

describe('I1 stepped-bow occlusion (CPU reference, R08)', () => {
  it('fascia point behind step-04 is shadowed; step face and no-caster control stay lit', () => {
    const document = buildQualifiedDocument(createCinematicFixtureDocument('dressed')).document
    const rig = rigAt(document, FRAME.bow)
    const entry = spotEntry(rig)
    const resolved = resolveTypedLights(rig.worldRecords)
    const { plan, report } = resolveSpotShadowPlan(resolved.locals, shadowFlagsFromEvaluatedRig(rig), {
      atlasSize: 128,
    })
    expect(report.selectedLightId).toBe(SPOT_ID)
    expect(report.candidateCount).toBe(1)
    expect(report.droppedOverBudget).toEqual([])
    if (plan === null) throw new Error('expected an R08 shadow plan for the survey spot')

    const { casters, step4 } = steppedBowCasters(document)
    const atlas = createSpotShadowAtlas(128)
    const rendered = renderSpotShadowDepth(atlas, plan.lamp, casters)
    expect(rendered.rendered).toBe(true)
    expect(atlas.valid).toBe(true)

    const socket = entry.worldPosition!
    const dir = entry.direction!
    // Receiver on the fascia plane (machine front, world z=58) on the beam axis,
    // geometrically behind step-04 (which the beam axis passes through).
    const tOccluded = (58 - socket.z) / dir.z
    const occluded: [number, number, number] = [
      socket.x + dir.x * tOccluded,
      socket.y + dir.y * tOccluded,
      58,
    ]
    expect(occluded[0]).toBeGreaterThan(step4.centre.x - step4.half.x)
    expect(occluded[0]).toBeLessThan(step4.centre.x + step4.half.x)
    // Lit spatial control: step-04's own front face centre, on-axis, same normal.
    const litStepFace: [number, number, number] = [
      step4.centre.x,
      step4.centre.y,
      step4.centre.z + step4.half.z,
    ]
    const visOccluded = spotShadowVisibilityForPlan(atlas, plan, {
      position: occluded,
      normal: [0, 0, 1],
    })
    const visLit = spotShadowVisibilityForPlan(atlas, plan, {
      position: litStepFace,
      normal: [0, 0, 1],
    })
    // Same-point control: identical receiver, casters removed -> fully lit.
    const controlAtlas = createSpotShadowAtlas(128)
    renderSpotShadowDepth(controlAtlas, plan.lamp, [])
    const visControl = spotShadowVisibilityForPlan(controlAtlas, plan, {
      position: occluded,
      normal: [0, 0, 1],
    })
    expect(visOccluded.diagnostic).toBeUndefined()
    expect(visOccluded.visibility).toBeLessThan(0.35)
    expect(visOccluded.visibility).toBeLessThan(visLit.visibility)
    expect(visLit.visibility).toBeGreaterThan(0.8)
    expect(visControl.visibility).toBe(1)
    // Direct sampler agrees with the plan convenience wrapper.
    expect(
      sampleSpotShadowVisibility(atlas, plan.lamp, { position: occluded, normal: [0, 0, 1] }, plan.sampling)
        .visibility,
    ).toBe(visOccluded.visibility)
  })

  it('wide-cone clone: flat-panel point behind step-04 occludes, panel-mate stays lit', () => {
    const base = buildQualifiedDocument(createCinematicFixtureDocument('dressed')).document
    const document = patchLamp(base, SPOT_ID, { outerAngleDegrees: 55, innerAngleDegrees: 20 })
    const rig = rigAt(document, FRAME.bow)
    const resolved = resolveTypedLights(rig.worldRecords)
    const { plan } = resolveSpotShadowPlan(resolved.locals, shadowFlagsFromEvaluatedRig(rig), {
      atlasSize: 128,
    })
    if (plan === null) throw new Error('expected R08 plan for wide-cone clone')
    const { casters } = steppedBowCasters(document)
    const atlas = createSpotShadowAtlas(128)
    renderSpotShadowDepth(atlas, plan.lamp, casters)
    // Both points lie on cin-panel-flat's front face (world z=60, normal +Z).
    const occludedPanelPoint: [number, number, number] = [16, 14, 60]
    const litPanelPoint: [number, number, number] = [30, 14, 60]
    const visOcc = spotShadowVisibilityForPlan(atlas, plan, {
      position: occludedPanelPoint,
      normal: [0, 0, 1],
    })
    const visLit = spotShadowVisibilityForPlan(atlas, plan, {
      position: litPanelPoint,
      normal: [0, 0, 1],
    })
    expect(visOcc.visibility).toBeLessThan(visLit.visibility)
    expect(visLit.visibility).toBeGreaterThan(0.8)
    expect(visOcc.visibility).toBeLessThan(0.5)
  })
})

describe('I1 material awakening lanes (M03 seams)', () => {
  it('reads material and light lanes back on mixed light+material clips (F2, 1.15)', () => {
    const document = buildQualifiedDocument(createCinematicFixtureDocument('dressed')).document
    const lightIds = new Set(documentTypedLights(document).map((l) => l.id))
    const merged = {
      registry: LIGHT_PROPERTY_REGISTRY,
      targetExists: (kind: string, id: string) => kind === 'light' && lightIds.has(id),
    }
    const eyeSelector = {
      targetKind: 'material' as const,
      targetId: EYE_MATERIAL_ID,
      property: 'emissiveStrength',
    }
    // Default (builtin) readback resolves only the requested material
    // lane, so the spot intensity lane no longer fails it.
    const byDefault = readPropertyValue(
      document,
      CINEMATIC_FIXTURE_CLIP_ID,
      eyeSelector,
      FRAME.eyeAwake,
    )
    expect(byDefault.effectiveValue).toBeCloseTo(0.9, 10)
    expect(byDefault.source).toBe('key')
    // Merged-registry readback returns the same material value...
    const byRegistry = readPropertyValue(
      document,
      CINEMATIC_FIXTURE_CLIP_ID,
      eyeSelector,
      FRAME.eyeAwake,
      merged,
    )
    expect(byRegistry.effectiveValue).toBeCloseTo(0.9, 10)
    expect(byRegistry.source).toBe('key')
    // ...and reads the light lane itself (held at 3 after ignition).
    const spot = readPropertyValue(
      document,
      CINEMATIC_FIXTURE_CLIP_ID,
      { targetKind: 'light', targetId: SPOT_ID, property: 'intensity' },
      FRAME.eyeAwake,
      merged,
    )
    expect(spot.effectiveValue).toBe(3)
    expect(spot.overlayDestination).toBe('lightIntensity')
  })

  it('eye is black before wake with nonblack base preserved, then rises, pulses, holds', () => {
    const document = buildQualifiedDocument(createCinematicFixtureDocument('dressed')).document
    const strength = (frame: number): number => materialStrengthAt(document, EYE_MATERIAL_ID, frame)
    const emissiveAt = (frame: number): [number, number, number] =>
      rgbValue(sampledMaterialValue(document, EYE_MATERIAL_ID, 'emissive', frame))
    // Dormant before the 22 s beat (frames 0 and 527): exact black emission.
    for (const frame of [0, 400, FRAME.eyeStart - 1]) {
      expect(strength(frame)).toBe(0)
      expect(emissiveAt(frame)).toEqual([0, 0, 0])
    }
    // Rise to faint blue by 25 s, restrained pulse at 624, hold (no shutoff).
    expect(strength(FRAME.eyeAwake)).toBeCloseTo(0.9, 10)
    expect(emissiveAt(FRAME.eyeAwake)).toEqual([0.04, 0.18, 0.55])
    expect(strength(FRAME.eyePulse)).toBeGreaterThan(strength(FRAME.eyeAwake))
    expect(strength(FRAME.lastEmitted)).toBe(1)
    expect(strength(FRAME.terminal)).toBe(1)
    expect(emissiveAt(FRAME.terminal)).toEqual([0.04, 0.18, 0.55])
    // Nonblack base preserved through overlay application at awake + dormant frames.
    const eyeRest = document.materials?.find((m) => m.id === EYE_MATERIAL_ID)!
    expect(eyeRest.color).toEqual([5, 7, 12, 255])
    const overlayAt = (frame: number) => {
      const lightIds = new Set(documentTypedLights(document).map((l) => l.id))
      const tracks = resolvePropertyTracks(document, clipOf(document), {
        registry: LIGHT_PROPERTY_REGISTRY,
        targetExists: (kind, id) => kind === 'light' && lightIds.has(id),
      })
      return samplePropertyTracks(tracks, frame)
    }
    const awake = applyPropertyOverlay(document, overlayAt(FRAME.eyeAwake)).document
    const awakeEye = awake.materials?.find((m) => m.id === EYE_MATERIAL_ID)!
    expect(awakeEye.color).toEqual([5, 7, 12, 255])
    expect(awakeEye.emissiveStrength).toBeCloseTo(0.9, 10)
    expect(awakeEye.emissive).toEqual([0.04, 0.18, 0.55])
    const dormant = applyPropertyOverlay(document, overlayAt(FRAME.eyeStart - 1)).document
    const dormantEye = dormant.materials?.find((m) => m.id === EYE_MATERIAL_ID)!
    expect(dormantEye.color).toEqual([5, 7, 12, 255])
    expect(dormantEye.emissiveStrength).toBe(0)
    expect(dormantEye.emissive).toEqual([0, 0, 0])
    // Authoring never mutated the qualified document's rest record.
    expect(document.materials?.find((m) => m.id === EYE_MATERIAL_ID)?.emissive).toBeUndefined()
  })

  it('nine relays flicker staggered, settle on, and hold at the final sample', () => {
    const document = buildQualifiedDocument(createCinematicFixtureDocument('dressed')).document
    for (let i = 1; i <= 9; i += 1) {
      const id = relayMaterialId(i)
      const start = relayStartFrame(i)
      // Off before startup: landed rest strength 0, lane holds 0 until this relay's turn.
      expect(materialStrengthAt(document, id, 0)).toBe(0)
      expect(materialStrengthAt(document, id, FRAME.relayStart - 1)).toBe(0)
      expect(materialStrengthAt(document, id, start - 1)).toBe(0)
      // Flicker: on at start, dim two frames later, settled on four frames later.
      expect(materialStrengthAt(document, id, start)).toBe(1)
      expect(materialStrengthAt(document, id, start + 2)).toBeCloseTo(0.15, 10)
      expect(materialStrengthAt(document, id, start + 4)).toBe(1)
      // On and held through the last emitted sample and the terminal pose.
      expect(materialStrengthAt(document, id, FRAME.lastEmitted)).toBe(1)
      expect(materialStrengthAt(document, id, FRAME.terminal)).toBe(1)
      // Per-relay material: exactly one consumer part (the relay lamp).
      expect(materialConsumerPartIds(document, id)).toEqual([relayLampPartId(i)])
    }
    // Stagger evidence: at relay-01 start, relay-09 is still off; at relay-09
    // start every earlier relay has already fired.
    expect(materialStrengthAt(document, relayMaterialId(1), FRAME.relayStart)).toBe(1)
    expect(materialStrengthAt(document, relayMaterialId(9), FRAME.relayStart)).toBe(0)
    expect(materialStrengthAt(document, relayMaterialId(9), relayStartFrame(9) - 1)).toBe(0)
    expect(materialStrengthAt(document, relayMaterialId(9), relayStartFrame(9))).toBe(1)
    expect(materialStrengthAt(document, relayMaterialId(5), relayStartFrame(9) - 1)).toBe(1)
  })
})

describe('I1 seek parity, archive round-trip and single undo', () => {
  it('abrupt seek matches sequential evaluation (pose + light + lanes)', () => {
    const document = buildQualifiedDocument(createCinematicFixtureDocument('dressed')).document
    const snapshot = (frame: number) => {
      const rig = rigAt(document, frame)
      const entry = spotEntry(rig)
      const poses = sampleClipPose(resolveClipTracks(document, clipOf(document)), frame)
      return {
        frame,
        socket: entry.worldPosition,
        direction: entry.direction,
        intensity: entry.effectiveIntensity,
        slot: entry.localSlotIndex,
        craftPosition: poses.get('grp-craft')?.position ?? null,
        eyeStrength: materialStrengthAt(document, EYE_MATERIAL_ID, frame),
        eyeEmissive: rgbValue(sampledMaterialValue(document, EYE_MATERIAL_ID, 'emissive', frame)),
        relayStrengths: Array.from({ length: 9 }, (_, k) =>
          materialStrengthAt(document, relayMaterialId(k + 1), frame),
        ),
      }
    }
    const frames = [0, 120, FRAME.ignitionMinus1, FRAME.ignition, FRAME.bow, FRAME.relayStart, FRAME.eyeStart - 1, FRAME.eyeAwake, FRAME.eyePulse, FRAME.lastEmitted, FRAME.terminal]
    const sequential = new Map(frames.map((f) => [f, snapshot(f)]))
    const abruptOrder = [...frames].reverse()
    for (const frame of abruptOrder) {
      expect(snapshot(frame)).toEqual(sequential.get(frame))
    }
    // Paused repeat at the same frame is identical too.
    expect(snapshot(FRAME.bow)).toEqual(sequential.get(FRAME.bow))
  })

  it('save/reload archive round-trip preserves lamp, lanes and evaluation', () => {
    const build = buildQualifiedDocument(createCinematicFixtureDocument('dressed'))
    const archive = encodeProjectArchive(build.document)
    const reopened = decodeProjectArchive(archive)
    expect(documentTypedLights(reopened)).toEqual(documentTypedLights(build.document))
    expect(clipOf(reopened).propertyTracks).toEqual(clipOf(build.document).propertyTracks)
    expect(reopened.materials?.find((m) => m.id === EYE_MATERIAL_ID)).toEqual(
      build.document.materials?.find((m) => m.id === EYE_MATERIAL_ID),
    )
    for (let i = 1; i <= 9; i += 1) {
      expect(reopened.materials?.find((m) => m.id === relayMaterialId(i))).toEqual(
        build.document.materials?.find((m) => m.id === relayMaterialId(i)),
      )
    }
    expect(validateProjectDocument(reopened)).toEqual([])
    const before = spotEntry(rigAt(build.document, FRAME.bow))
    const after = spotEntry(rigAt(reopened, FRAME.bow))
    expect(after.worldPosition).toEqual(before.worldPosition)
    expect(after.direction).toEqual(before.direction)
    expect(after.effectiveIntensity).toBe(before.effectiveIntensity)
    expect(materialStrengthAt(reopened, EYE_MATERIAL_ID, FRAME.eyePulse)).toBeCloseTo(1.15, 10)
    // Byte-stable re-encode of the reopened document.
    expect(encodeProjectArchive(reopened)).toEqual(archive)
  })

  it('lamp creation (+attach) is a single undo step through EditorSession', () => {
    const build = buildQualifiedDocument(createCinematicFixtureDocument('dressed'))
    const session = new EditorSession(structuredClone(build.preLampDocument))
    expect(documentTypedLights(session.document)).toEqual([])
    const applied = session.apply((doc) => {
      const created = createLamp(doc, build.lampCreateInput)
      return attachLamp(created, SPOT_ID, POD_ID)
    }, 'I1 create survey spot')
    expect(applied).toBe(true)
    expect(documentTypedLights(session.document).map((l) => l.id)).toEqual([SPOT_ID])
    expect(documentTypedLights(session.document)[0]?.parentNodeId).toBe(POD_ID)
    // One undo removes the whole creation; a second undo has nothing left.
    expect(session.undo()).toBe(true)
    expect(session.document).toEqual(build.preLampDocument)
    expect(documentTypedLights(session.document)).toEqual([])
    expect(session.undo()).toBe(false)
    // Redo restores exactly the created+attached lamp.
    expect(session.redo()).toBe(true)
    expect(documentTypedLights(session.document).map((l) => l.id)).toEqual([SPOT_ID])
  })
})

describe('I1 legacy compatibility', () => {
  it('plain fixture and lamp-less dressed fixture evaluate to zero light contribution', () => {
    for (const variant of ['plain', 'dressed'] as const) {
      const document = createCinematicFixtureDocument(variant)
      const rig = rigAt(document, FRAME.bow)
      expect(rig.lights).toEqual([])
      expect(rig.worldRecords).toEqual([])
      expect(rig.slottedLocals).toEqual([])
      expect(rig.legacyPointCount).toBe(0)
      expect(rig.globals.presentation).toBeUndefined()
      expect(rig.globals.exposure).toBe(1)
      expect(rig.globals.ambientIntensity).toBe(0)
      expect(rig.globals.directionalIntensity).toBe(1)
      expect(rig.globals.ditheredLighting).toBe(true)
      const resolved = resolveTypedLights(rig.worldRecords)
      expect(resolved.locals).toEqual([])
      const flat = panelFragment(document, 'cin-panel-flat')
      const aggregate = evaluateTypedLights(resolved, { position: flat.position, normal: flat.normal })
      expect([...aggregate.diffuse]).toEqual([0, 0, 0])
      expect([...aggregate.specular]).toEqual([0, 0, 0])
      expect(validateProjectDocument(document)).toEqual([])
    }
  })

  it('regenerating the dressed fixture is deterministic and lamp-free', () => {
    const first = createCinematicFixtureDocument('dressed')
    const second = createCinematicFixtureDocument('dressed')
    expect(first).toEqual(second)
    expect(documentTypedLights(first)).toEqual([])
    expect(clipOf(first).propertyTracks).toBeUndefined()
    expect(first.presentation).toBeUndefined()
  })
})
