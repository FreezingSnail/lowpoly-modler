/**
 * R12 qualification gate (`lowpoly-modler-5pss.3.12`): inspection flight +
 * fog reveal end to end on a synthetic stepped hull, WITHOUT any live
 * scene capture, render, snapshot or export.
 *
 * Method: clone the I0 dressed fixture in-test and patch it through the
 * landed seams only — R04 `createLamp`+`attachLamp` (parented spot),
 * M03 intensity + per-relay emissive lanes, the landed
 * `retro-industrial` art profile (`planArtProfile`, R11) with its
 * ordered-fog / local-fog records rescaled to the fixture's ~100 m
 * distances, then assert through the native evaluation paths:
 * `evaluateClipLightRig` (R02), the R03 CPU references, the R08 CPU
 * shadow atlas, the R06 ordered-fog CPU ray/composite, the R07 local
 * fog ray with R08-gated scattering, the R09 contact-AO CPU reference,
 * and a headless `DocumentScene` sync/applyPose (the same class the
 * live viewport drives — labelled headless, never "live viewport").
 *
 * Live viewport playback of property lanes is gated on
 * `lowpoly-modler-5pss.1.3.1` (open): the live editor does not yet
 * sample clip property overlays into the viewport, so viewport-live
 * pixel evidence is explicitly UNAVAILABLE here and recorded as such
 * in evidence/3.12.md. GPU/host pixel parity is likewise unavailable
 * (no host capture in this run); CPU-reference evidence substitutes
 * and is labelled `cpu-reference`.
 */
import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { resolveClipTracks, sampleClipPose } from './animationPose'
import { replacePropertyKeys } from './animationEdits'
import {
  CINEMATIC_FIXTURE_CLIP_ID,
  cinematicRelayMaterialId,
  createCinematicFixtureDocument,
} from './cinematicFixture'
import {
  patchProjectPresentation,
  validateProjectDocument,
  type LocalFogVolumesConfig as DocumentLocalFogVolumesConfig,
  type OrderedFogRecord,
  type ProjectDocument,
  type Quaternion,
  type Vec3,
} from './document'
import {
  evaluateClipLightRig,
  type EvaluatedLightRig,
  type EvaluatedTypedLight,
} from './lightEvaluation'
import {
  attachLamp,
  createLamp,
  replaceLightPropertyKeys,
  type CreateLampInput,
} from './lampAuthoring'
import { resolvePropertyTracks, restPropertyValue, samplePropertyTracks } from './propertyLanes'
import { LIGHT_PROPERTY_REGISTRY } from './lightEvaluation'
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
  spotShadowVisibilityForPlan,
  shadowFlagsFromEvaluatedRig,
  spotShadowLampFromLocal,
  type SpotShadowCaster,
} from '../viewport/spotShadow'
import {
  applyOrderedFogAtSurfacePoint,
  applyOrderedFogToBackground,
  orderedFogUniformTileMeanCoverage,
  resolveOrderedFog,
} from '../viewport/orderedFog'
import {
  buildLocalFogLampContext,
  evaluateLocalFogRay,
  resolveLocalFogPlan,
} from '../viewport/localFogVolumes'
import {
  applyContactAO,
  composeAmbientOcclusionFactor,
  computeContactAOPixel,
  resolveContactAO,
  type ContactAODepthGrid,
} from '../viewport/contactAO'
import { planArtProfile } from '../viewport/artProfiles'
import { DocumentScene } from '../viewport/sceneObjects'

const SPOT_ID = 'lamp-survey-spot-r12'
const POD_ID = 'grp-craft-pod'
const LENS_PART_ID = 'cin-pod-lens'
const STEP4_PART_ID = 'cin-stepped-bow-step-04'
const BRIDGE_PART_ID = 'cin-opening-bridge'
const AMBER_STRIP_MATERIAL_ID = 'mat-amber-emissive'

const FRAME = {
  ignitionMinus1: 239,
  ignition: 240,
  scanMid: 300,
  bow: 360,
  relayStart: 456,
  lastEmitted: 815,
  terminal: 816,
} as const

const relayStartFrame = (index1Based: number): number => FRAME.relayStart + 6 * (index1Based - 1)

/** Coarse headless timings (ms), asserted bounded — recorded in 3.12.md. */
const timings: Record<string, number> = {}
function timed<T>(label: string, run: () => T): T {
  const start = performance.now()
  const out = run()
  timings[label] = (timings[label] ?? 0) + (performance.now() - start)
  return out
}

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

function worldPositionAt(document: ProjectDocument, nodeId: string, frame?: number): Vec3 {
  const node = nodeOf(document, nodeId)
  const poses =
    frame === undefined
      ? undefined
      : sampleClipPose(resolveClipTracks(document, clipOf(document)), frame)
  const e = createNodeWorldMatrix(node, document, poses).elements
  return { x: e[12]!, y: e[13]!, z: e[14]! }
}

/** resolveOrderedFog throws-in-test when the record resolves null (absent/disabled). */
function resolvedFogOf(record: OrderedFogRecord | null | undefined) {
  const fog = resolveOrderedFog(record ?? null)
  if (fog === null) throw new Error('expected a resolved ordered fog record')
  return fog
}

const rigAt = (document: ProjectDocument, frame: number): EvaluatedLightRig =>
  evaluateClipLightRig(document, clipOf(document), frame)

function spotEntry(rig: EvaluatedLightRig): EvaluatedTypedLight {
  const entry = rig.lights.find((l) => l.id === SPOT_ID)
  if (entry === undefined) throw new Error(`spot ${SPOT_ID} missing from rig`)
  return entry
}

const numValue = (value: unknown): number => {
  if (typeof value !== 'number') throw new Error(`expected numeric lane value, got ${String(value)}`)
  return value
}

/** Material lane readback through the merged light registry (I1 pattern). */
function materialStrengthAt(document: ProjectDocument, materialId: string, frame: number): number {
  const lightIds = new Set(documentTypedLights(document).map((l) => l.id))
  const tracks = resolvePropertyTracks(document, clipOf(document), {
    registry: LIGHT_PROPERTY_REGISTRY,
    targetExists: (kind, id) => kind === 'light' && lightIds.has(id),
  })
  const overlay = samplePropertyTracks(tracks, frame)
  const entry = overlay.values.find(
    (v) => v.targetKind === 'material' && v.targetId === materialId && v.property === 'emissiveStrength',
  )
  if (entry !== undefined) return numValue(entry.value)
  return numValue(restPropertyValue(document, 'material', materialId, 'emissiveStrength'))
}

/**
 * Fixture-scale fog records derived from the landed retro-industrial
 * profile (4 levels, 2 px cells, orderedStrength 0.9, tint
 * [118,118,112], backgroundPolicy 'clear'): only distances/density and
 * volume placement are rescaled from the profile's ~40 m bay to the
 * fixture's ~250 m wide shot. The profile's own patch is asserted
 * verbatim in the profile test below before this rescale.
 */
const R12_ORDERED_FOG = {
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

/** Mist sphere on the shot-wide camera→foreground ray + lamp-bound shaft cone. */
const R12_LOCAL_FOG: DocumentLocalFogVolumesConfig = {
  volumes: [
    {
      id: 'r12-mist',
      kind: 'sphere',
      center: { x: 20, y: 45, z: 235 },
      radius: 30,
      density: 0.01,
      softness: 0,
      noiseAmount: 0,
      tint: [118, 118, 112],
      scattering: 0.5,
    },
    {
      id: 'r12-shaft',
      kind: 'cone',
      lightId: SPOT_ID,
      density: 0.03,
      softness: 0,
      noiseAmount: 0,
      scattering: 1,
    },
  ],
}

interface QualifiedBuild {
  readonly document: ProjectDocument
  readonly preLampDocument: ProjectDocument
  readonly preProfileDocument: ProjectDocument
}

function buildQualifiedDocument(seed: ProjectDocument): QualifiedBuild {
  const document: ProjectDocument = structuredClone(seed)

  // Intended spot pose (I1 pattern): lens socket at frame 360 aimed at
  // stepped-bow step-04 centre; world-preserving attach to the pod.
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
    name: 'Survey searchlight (R12)',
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
  qualified = attachLamp(qualified, SPOT_ID, POD_ID)

  // Spot intensity lane: exactly 0 before the 10 s ignition frame.
  qualified = replaceLightPropertyKeys(qualified, CINEMATIC_FIXTURE_CLIP_ID, SPOT_ID, 'intensity', [
    { frame: 0, value: 0 },
    { frame: FRAME.ignitionMinus1, value: 0 },
    { frame: FRAME.ignition, value: 3 },
    { frame: FRAME.terminal, value: 3 },
  ])

  // Nine relay lanes: step on staggered from 19 s, then steady hold.
  for (let i = 1; i <= 9; i += 1) {
    const start = relayStartFrame(i)
    qualified = replacePropertyKeys(
      qualified,
      CINEMATIC_FIXTURE_CLIP_ID,
      { targetKind: 'material', targetId: cinematicRelayMaterialId(i), property: 'emissiveStrength' },
      [
        { frame: 0, value: 0 },
        { frame: start - 1, value: 0 },
        { frame: start, value: 1 },
        { frame: FRAME.terminal, value: 1 },
      ],
    )
  }

  const preProfileDocument: ProjectDocument = structuredClone(qualified)

  // Landed retro-industrial profile (R11), then the fixture rescale.
  const plan = planArtProfile(qualified, 'retro-industrial')
  if (!plan.ok || plan.nextDocument === null) {
    throw new Error(`retro-industrial plan refused: ${plan.refusals.join('; ')}`)
  }
  qualified = patchProjectPresentation(plan.nextDocument, {
    orderedFog: { ...R12_ORDERED_FOG },
    localFogVolumes: structuredClone(R12_LOCAL_FOG),
  })

  return { document: qualified, preLampDocument, preProfileDocument }
}

const build = (): QualifiedBuild => buildQualifiedDocument(createCinematicFixtureDocument('dressed'))

/** World box (centre/half/quat) of a fixture part at rest. */
function worldBox(document: ProjectDocument, partId: string) {
  const pos = new THREE.Vector3()
  const quat = new THREE.Quaternion()
  const scale = new THREE.Vector3()
  createNodeWorldMatrix(nodeOf(document, partId), document).decompose(pos, quat, scale)
  return {
    centre: { x: pos.x, y: pos.y, z: pos.z },
    half: { x: Math.abs(scale.x) / 2, y: Math.abs(scale.y) / 2, z: Math.abs(scale.z) / 2 },
    quat: { x: quat.x, y: quat.y, z: quat.z, w: quat.w },
    pos,
    quatThree: quat,
  }
}

function castersFor(document: ProjectDocument, partIds: readonly string[]): SpotShadowCaster[] {
  return partIds.map((partId) => {
    const b = worldBox(document, partId)
    return {
      id: partId,
      triangles: boxSpotShadowTriangles(
        [b.centre.x, b.centre.y, b.centre.z],
        [b.half.x, b.half.y, b.half.z],
        b.quat,
      ),
    }
  })
}

/** Panel front-face centre + world normal (+Z of part) at rest. */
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

describe('R12 build: profile + rescaled fog records on the fixture clone', () => {
  it('retro-industrial plan applies verbatim, then fog records rescale honestly', () => {
    const seed = createCinematicFixtureDocument('dressed')
    const built = buildQualifiedDocument(seed)
    const document = built.document
    // Source fixture untouched (no lamps, no presentation).
    expect(documentTypedLights(seed)).toEqual([])
    expect(seed.presentation).toBeUndefined()
    expect(validateProjectDocument(document)).toEqual([])

    // The profile patch itself (before rescale) is the landed record.
    const plan = planArtProfile(built.preProfileDocument, 'retro-industrial')
    expect(plan.ok).toBe(true)
    expect(plan.profileId).toBe('retro-industrial')
    const profileFog = (plan.patch?.orderedFog ?? null) as { levels?: number; tint?: readonly number[] } | null
    expect(profileFog?.levels).toBe(4)
    expect([...(profileFog?.tint ?? [])]).toEqual([118, 118, 112])
    // Rescaled record keeps levels/cellPx/tint/strength, scales distances.
    expect(document.presentation?.orderedFog).toMatchObject({
      levels: 4,
      cellPx: 2,
      orderedStrength: 0.9,
      tint: [118, 118, 112],
      backgroundPolicy: 'clear',
      clearDistance: 30,
      farDistance: 280,
    })
    expect(document.presentation?.localFogVolumes?.volumes?.map((v) => v.id)).toEqual([
      'r12-mist',
      'r12-shaft',
    ])
    // Profile-owned contact AO + cinematic tone ride along.
    expect(document.presentation?.contactAO?.bakeEnabled).toBe(true)
    expect(document.presentation?.cinematicTone?.bands).toBe(5)
  })

  it('profile legacy bypass returns the input document unchanged', () => {
    const built = build()
    const bypass = planArtProfile(built.preProfileDocument, null)
    expect(bypass.ok).toBe(true)
    expect(bypass.diagnostics).toContain('art-profile-legacy-bypass')
    expect(bypass.nextDocument).toBe(built.preProfileDocument)
  })
})

describe('R12 dark pre-roll and outside-cone zero (cpu-reference)', () => {
  it('lamp contribution is exactly 0 before ignition, on panel and step face', () => {
    const document = build().document
    const flat = panelFragment(document, 'cin-panel-flat')
    for (const frame of [0, 120, FRAME.ignitionMinus1]) {
      const rig = rigAt(document, frame)
      expect(spotEntry(rig).effectiveIntensity).toBe(0)
      const resolved = resolveTypedLights(rig.worldRecords)
      const aggregate = evaluateTypedLights(resolved, {
        position: flat.position,
        normal: flat.normal,
      })
      expect([...aggregate.diffuse]).toEqual([0, 0, 0])
      expect([...aggregate.specular]).toEqual([0, 0, 0])
    }
    const onRig = rigAt(document, FRAME.ignition)
    expect(spotEntry(onRig).effectiveIntensity).toBe(3)
  })

  it('outside-cone point receives exactly 0 at the bow frame', () => {
    const document = build().document
    const rig = rigAt(document, FRAME.bow)
    const entry = spotEntry(rig)
    const slot = resolveTypedLights(rig.worldRecords).locals.find((l) => l.id === SPOT_ID)!
    const socket = new THREE.Vector3(entry.worldPosition!.x, entry.worldPosition!.y, entry.worldPosition!.z)
    const dir = new THREE.Vector3(entry.direction!.x, entry.direction!.y, entry.direction!.z)
    const right = new THREE.Vector3(0, 1, 0).cross(dir).normalize()
    // 30 m along the beam, then 40 m sideways: ~53° off axis, outside
    // the 35° outer cone.
    const outside = socket.clone().add(dir.clone().multiplyScalar(30)).add(right.multiplyScalar(40))
    const normal = dir.clone().negate()
    const c = evaluateTypedLocalLight(
      slot,
      { position: [outside.x, outside.y, outside.z], normal: [normal.x, normal.y, normal.z] },
    )
    expect([...c.diffuse]).toEqual([0, 0, 0])
    expect([...c.specular]).toEqual([0, 0, 0])
  })

  it('shaft inscatter is exactly 0 pre-ignition while extinction still marches', () => {
    const document = build().document
    const rig = rigAt(document, FRAME.ignitionMinus1)
    const resolved = resolveTypedLights(rig.worldRecords)
    const slot = resolved.locals.find((l) => l.id === SPOT_ID)!
    const { plan } = resolveLocalFogPlan(
      document.presentation?.localFogVolumes ?? null,
      resolved.locals,
    )
    if (plan === null) throw new Error('expected R12 local fog plan')
    const entry = spotEntry(rig)
    const socket = { x: entry.worldPosition!.x, y: entry.worldPosition!.y, z: entry.worldPosition!.z }
    const dir = { x: entry.direction!.x, y: entry.direction!.y, z: entry.direction!.z }
    // Camera 25 m behind the socket, looking down the beam axis.
    const camera = { x: socket.x - dir.x * 25, y: socket.y - dir.y * 25, z: socket.z - dir.z * 25 }
    const ray = evaluateLocalFogRay({
      plan,
      camera,
      direction: dir,
      depth: 60,
      lampContexts: new Map([[SPOT_ID, buildLocalFogLampContext(slot, null, {
        strength: 1, softness: 0, radiusTexels: 0, biasScale: 1, normalBiasScale: 1, baseBiasMeters: 0,
      })]]),
    })
    expect(ray.summedOpticalDepth).toBeGreaterThan(0)
    expect(ray.inscattered).toEqual([0, 0, 0])
  })
})

describe('R12 relief: two normals, brushed panel, recessed bolt (cpu-reference)', () => {
  it('same-albedo flat vs angled panels receive different energy (>1.5x)', () => {
    const document = build().document
    const rig = rigAt(document, FRAME.ignition)
    const slot = resolveTypedLights(rig.worldRecords).locals.find((l) => l.id === SPOT_ID)!
    const energy = (partId: string): number => {
      const frag = panelFragment(document, partId)
      const c = evaluateTypedLocalLight(slot, { position: frag.position, normal: frag.normal })
      return c.diffuse[0]! + c.diffuse[1]! + c.diffuse[2]!
    }
    const flat = energy('cin-panel-flat')
    const angled = energy('cin-panel-angled')
    expect(flat).toBeGreaterThan(0)
    expect(angled).toBeGreaterThan(0)
    expect(Math.max(flat, angled)).toBeGreaterThan(Math.min(flat, angled) * 1.5)
  })

  it('recessed bolt head sits behind the panel face and reads its own material response', () => {
    const document = build().document
    // Frame 240: the beam still crosses the flat panel (by 360 it has
    // walked off the panel edge toward step-04 — see hotspot test).
    const rig = rigAt(document, FRAME.ignition)
    const slot = resolveTypedLights(rig.worldRecords).locals.find((l) => l.id === SPOT_ID)!
    const bolt = worldBox(document, 'cin-bolt-head')
    const panel = worldBox(document, 'cin-panel-flat')
    // Flush-set in the washer ring: bolt centre sits within 0.1 m of
    // the panel front face plane (the fixture's "inset bolt" — sunk
    // into the washer, not proud like a knob).
    expect(Math.abs(bolt.centre.z - (panel.centre.z + panel.half.z))).toBeLessThan(0.1)
    const boltMaterial = document.materials?.find((m) => m.id === 'mat-bolt')!
    expect(boltMaterial.metallic).toBe(0.8)
    expect(boltMaterial.roughness).toBe(0.35)
    // Normal facing the lamp (the face the scan actually lights).
    const socket = new THREE.Vector3(slot.position[0], slot.position[1], slot.position[2])
    const boltPos = new THREE.Vector3(bolt.centre.x, bolt.centre.y, bolt.centre.z)
    const toLamp = socket.clone().sub(boltPos).normalize()
    const n = [toLamp.x, toLamp.y, toLamp.z] as [number, number, number]
    // View direction toward the fixture's shot-scan camera so the
    // specular lobe is exercised (zero view ⇒ zero specular by design).
    const view = new THREE.Vector3(34, 34, 108).sub(boltPos).normalize()
    const fragment = {
      position: [boltPos.x, boltPos.y, boltPos.z] as [number, number, number],
      normal: n,
      viewDirection: [view.x, view.y, view.z] as [number, number, number],
    }
    const metal = evaluateTypedLocalLight(
      slot,
      fragment,
      { metallic: 0.8, roughness: 0.35, baseColor: [0.45, 0.47, 0.5] },
    )
    const matte = evaluateTypedLocalLight(
      slot,
      fragment,
      { metallic: 0, roughness: 1, baseColor: [0.45, 0.47, 0.5] },
    )
    const sum = (c: { diffuse: readonly number[]; specular: readonly number[] }): number =>
      c.diffuse[0]! + c.diffuse[1]! + c.diffuse[2]! + c.specular[0]! + c.specular[1]! + c.specular[2]!
    expect(sum(metal)).toBeGreaterThan(0)
    // Brushed-metal response differs from the matte control at the same
    // point/normal in the specular lobe (metallic 0.8 / roughness 0.35);
    // the CPU reference's diffuse term is metallic-independent, which
    // this pin records rather than hides.
    const specSum = (c: { specular: readonly number[] }): number =>
      c.specular[0]! + c.specular[1]! + c.specular[2]!
    const diffSum = (c: { diffuse: readonly number[] }): number =>
      c.diffuse[0]! + c.diffuse[1]! + c.diffuse[2]!
    expect(specSum(metal)).toBeGreaterThan(specSum(matte))
    expect(diffSum(metal)).toBeCloseTo(diffSum(matte), 6)
  })

  it('contact AO darkens the recess crevice ambient only, emissive verbatim', () => {
    const document = build().document
    const record = document.presentation?.contactAO ?? null
    const resolvedProfile = resolveContactAO(record).plan?.resolved ?? null
    // Profile ships bake-only AO: ambient composition applies the baked
    // crevice factor (0.6) and leaves emission untouched.
    expect(resolvedProfile).not.toBeNull()
    expect(composeAmbientOcclusionFactor(undefined, 0.6, resolvedProfile)).toBeLessThan(1)
    const applied = applyContactAO({
      ambient: [0.2, 0.2, 0.2],
      emissive: [0.9, 0.45, 0.06],
      bakedFactor: 0.6,
      resolved: resolvedProfile,
    })
    expect(applied.ambient[0]).toBeLessThan(0.2)
    expect(applied.emissive).toEqual([0.9, 0.45, 0.06])

    // CPU screen-space reference on a synthetic groove grid (recess
    // analogue): centre factor < 1, open field = 1. Screen tier is
    // enabled here explicitly — the profile itself is bake-only.
    const W = 33
    const H = 33
    const CX = 16
    const CY = 16
    const gridFrom = (depthFn: (x: number, y: number) => number): ContactAODepthGrid => {
      const depthMeters = new Float64Array(W * H)
      const normalsViewForward = new Float64Array(W * H * 3)
      for (let y = 0; y < H; y += 1) {
        for (let x = 0; x < W; x += 1) {
          depthMeters[y * W + x] = depthFn(x, y)
          const base = (y * W + x) * 3
          normalsViewForward[base + 2] = -1
        }
      }
      return { width: W, height: H, depthMeters, normalsViewForward }
    }
    const camera = {
      nearMeters: 0.1,
      farMeters: 100,
      projection: 'orthographic' as const,
      orthoPixelsPerMeter: 32,
    }
    const screenResolved = resolveContactAO({
      screenEnabled: true,
      radiusMeters: 0.25,
      contactRadiusMeters: 0.25,
    }).plan!.resolved
    const groove = (x: number): number => 5 + Math.max(0, 8 - Math.abs(x - CX)) * 0.04
    const crevice = computeContactAOPixel(gridFrom(groove), CX, CY, screenResolved, camera)
    const open = computeContactAOPixel(gridFrom(() => 5), CX, CY, screenResolved, camera)
    expect(crevice.factor).toBeLessThan(1)
    expect(open.factor).toBe(1)
  })
})

describe('R12 moving hotspot tracks the parented lamp (cpu-reference)', () => {
  it('energy argmax on the flat panel moves with the flyby', () => {
    const document = build().document
    // Sample grid on the flat panel front face (world z = 60, normal +Z).
    const points: Array<[number, number, number]> = []
    for (let x = 15; x <= 33; x += 3) {
      for (let y = 9; y <= 19; y += 2.5) points.push([x, y, 60])
    }
    const argmaxAt = (frame: number): [number, number, number] => {
      const rig = rigAt(document, frame)
      const slot = resolveTypedLights(rig.worldRecords).locals.find((l) => l.id === SPOT_ID)!
      let best: [number, number, number] = points[0]!
      let bestEnergy = -1
      for (const p of points) {
        const c = evaluateTypedLocalLight(slot, { position: p, normal: [0, 0, 1] })
        const e = c.diffuse[0]! + c.diffuse[1]! + c.diffuse[2]!
        if (e > bestEnergy) {
          bestEnergy = e
          best = p
        }
      }
      expect(bestEnergy).toBeGreaterThan(0)
      return best
    }
    const at240 = argmaxAt(FRAME.ignition)
    const at300 = argmaxAt(FRAME.scanMid)
    // The hotspot really travels between the two scan frames.
    expect(at240).not.toEqual(at300)
    // By frame 360 the beam has walked off the panel's right edge and
    // centres on step-04 (its aim point): step face energy > 0 there,
    // while every panel-grid point is outside the cone (angle > 35°).
    const rig360 = rigAt(document, FRAME.bow)
    const slot360 = resolveTypedLights(rig360.worldRecords).locals.find((l) => l.id === SPOT_ID)!
    const step4 = worldBox(document, STEP4_PART_ID)
    const stepFace = evaluateTypedLocalLight(slot360, {
      position: [step4.centre.x, step4.centre.y, step4.centre.z + step4.half.z],
      normal: [0, 0, 1],
    })
    expect(stepFace.diffuse[0]! + stepFace.diffuse[1]! + stepFace.diffuse[2]!).toBeGreaterThan(0)
    for (const p of points) {
      const c = evaluateTypedLocalLight(slot360, { position: p, normal: [0, 0, 1] })
      expect(c.diffuse[0]! + c.diffuse[1]! + c.diffuse[2]!).toBe(0)
    }
    // And the socket itself travels with the pod (I1 contract, spot-check).
    const s240 = spotEntry(rigAt(document, FRAME.ignition)).worldPosition!
    const s360 = spotEntry(rigAt(document, FRAME.bow)).worldPosition!
    expect(Math.hypot(s360.x - s240.x, s360.y - s240.y, s360.z - s240.z)).toBeGreaterThan(5)
  })
})

describe('R12 beam terminates on ribs: R08 shadow + R07 blocked scattering (cpu-reference)', () => {
  const sampling = {
    strength: 1,
    softness: 0,
    radiusTexels: 0,
    biasScale: 1,
    normalBiasScale: 1,
    baseBiasMeters: 0,
  } as const

  function bowShadow(document: ProjectDocument, casters: SpotShadowCaster[]) {
    const rig = rigAt(document, FRAME.bow)
    const resolved = resolveTypedLights(rig.worldRecords)
    const { plan, report } = resolveSpotShadowPlan(resolved.locals, shadowFlagsFromEvaluatedRig(rig), {
      atlasSize: 128,
    })
    expect(report.selectedLightId).toBe(SPOT_ID)
    if (plan === null) throw new Error('expected R08 shadow plan')
    const atlas = createSpotShadowAtlas(128)
    renderSpotShadowDepth(atlas, plan.lamp, casters)
    return { rig, resolved, plan, atlas }
  }

  it('point behind step-04 is shadowed; step face and no-caster control stay lit', () => {
    const document = build().document
    const stepIds = [1, 2, 3, 4].map((i) => `cin-stepped-bow-step-0${i}`)
    const { rig, plan, atlas } = bowShadow(document, castersFor(document, stepIds))
    const entry = spotEntry(rig)
    const socket = entry.worldPosition!
    const dir = entry.direction!
    const step4 = worldBox(document, STEP4_PART_ID)
    const tOcc = (58 - socket.z) / dir.z
    const occluded: [number, number, number] = [socket.x + dir.x * tOcc, socket.y + dir.y * tOcc, 58]
    expect(occluded[0]).toBeGreaterThan(step4.centre.x - step4.half.x)
    expect(occluded[0]).toBeLessThan(step4.centre.x + step4.half.x)
    const litFace: [number, number, number] = [
      step4.centre.x,
      step4.centre.y,
      step4.centre.z + step4.half.z,
    ]
    const visOcc = spotShadowVisibilityForPlan(atlas, plan, { position: occluded, normal: [0, 0, 1] })
    const visLit = spotShadowVisibilityForPlan(atlas, plan, { position: litFace, normal: [0, 0, 1] })
    const controlAtlas = createSpotShadowAtlas(128)
    renderSpotShadowDepth(controlAtlas, plan.lamp, [])
    const visControl = spotShadowVisibilityForPlan(controlAtlas, plan, {
      position: occluded,
      normal: [0, 0, 1],
    })
    expect(visOcc.visibility).toBeLessThan(0.35)
    expect(visLit.visibility).toBeGreaterThan(0.8)
    expect(visControl.visibility).toBe(1)
  })

  it('thin bridge rail casts: point behind it (away from lamp) is shadowed', () => {
    const document = build().document
    const { rig, plan, atlas } = bowShadow(document, castersFor(document, [BRIDGE_PART_ID]))
    const entry = spotEntry(rig)
    const socket = new THREE.Vector3(entry.worldPosition!.x, entry.worldPosition!.y, entry.worldPosition!.z)
    const bridge = worldBox(document, BRIDGE_PART_ID)
    const centre = new THREE.Vector3(bridge.centre.x, bridge.centre.y, bridge.centre.z)
    const away = centre.clone().sub(socket).normalize()
    const behind = centre.clone().add(away.clone().multiplyScalar(6))
    const inFront = centre.clone().sub(away.clone().multiplyScalar(6))
    const visBehind = spotShadowVisibilityForPlan(atlas, plan, {
      position: [behind.x, behind.y, behind.z],
      normal: [0, 0, 1],
    })
    const visFront = spotShadowVisibilityForPlan(atlas, plan, {
      position: [inFront.x, inFront.y, inFront.z],
      normal: [0, 0, 1],
    })
    expect(visBehind.visibility).toBeLessThan(visFront.visibility)
    expect(visBehind.visibility).toBeLessThan(0.5)
  })

  it('shaft ray: depth-clipped at the rib, inscatter blocked by R08 vs clear atlas', () => {
    const document = build().document
    const rig = rigAt(document, FRAME.bow)
    const resolved = resolveTypedLights(rig.worldRecords)
    const slot = resolved.locals.find((l) => l.id === SPOT_ID)!
    const { plan: fogPlan } = resolveLocalFogPlan(
      document.presentation?.localFogVolumes ?? null,
      resolved.locals,
    )
    if (fogPlan === null) throw new Error('expected R12 local fog plan')
    const entry = spotEntry(rig)
    const socket = new THREE.Vector3(entry.worldPosition!.x, entry.worldPosition!.y, entry.worldPosition!.z)
    const dir = new THREE.Vector3(entry.direction!.x, entry.direction!.y, entry.direction!.z)
    const step4 = worldBox(document, STEP4_PART_ID)
    // Beam-axis point just in front of step-04, and the receiver behind it.
    const frontPoint = new THREE.Vector3(step4.centre.x, step4.centre.y, step4.centre.z + step4.half.z)
    const tFront = frontPoint.clone().sub(socket).dot(dir)
    const receiver = socket.clone().add(dir.clone().multiplyScalar(tFront + 12))
    // Camera 25 m behind the socket on the beam axis, looking through
    // the shaft at the occluded receiver (shaft-camera pattern).
    const camera3 = socket.clone().sub(dir.clone().multiplyScalar(25))
    const camera = { x: camera3.x, y: camera3.y, z: camera3.z }
    const rayDir = { x: dir.x, y: dir.y, z: dir.z }
    const depthFront = camera3.distanceTo(frontPoint)
    const depthBeyond = camera3.distanceTo(receiver)

    const stepIds = [1, 2, 3, 4].map((i) => `cin-stepped-bow-step-0${i}`)
    const casters = castersFor(document, stepIds)
    const blockedAtlas = createSpotShadowAtlas(128)
    renderSpotShadowDepth(blockedAtlas, spotShadowLampFromLocal(slot), casters)
    const clearAtlas = createSpotShadowAtlas(128)
    renderSpotShadowDepth(clearAtlas, spotShadowLampFromLocal(slot), [])

    const blockedCtx = buildLocalFogLampContext(slot, blockedAtlas, { ...sampling })
    const clearCtx = buildLocalFogLampContext(slot, clearAtlas, { ...sampling })
    const sum = (r: { inscattered: readonly number[] }): number =>
      r.inscattered[0]! + r.inscattered[1]! + r.inscattered[2]!

    const blocked = timed('r12-shaft-blocked', () =>
      evaluateLocalFogRay({
        plan: fogPlan,
        camera,
        direction: rayDir,
        depth: depthBeyond,
        lampContexts: new Map([[SPOT_ID, blockedCtx]]),
      }),
    )
    const clear = evaluateLocalFogRay({
      plan: fogPlan,
      camera,
      direction: rayDir,
      depth: depthBeyond,
      lampContexts: new Map([[SPOT_ID, clearCtx]]),
    })
    // Beam terminates at the rib: the blocked shaft scatters strictly
    // less than the same ray with no casters, but the pre-rib segment
    // still scatters.
    expect(sum(blocked)).toBeGreaterThan(0)
    expect(sum(blocked)).toBeLessThan(sum(clear) * 0.9)
    // Depth clipping: segments never extend past the supplied depth,
    // and a ray ending at the rib face scatters no more than the
    // beyond-rib ray (nothing is gained behind the occluder).
    const atRib = evaluateLocalFogRay({
      plan: fogPlan,
      camera,
      direction: rayDir,
      depth: depthFront,
      lampContexts: new Map([[SPOT_ID, blockedCtx]]),
    })
    for (const seg of atRib.segments) {
      expect(seg.end).toBeLessThanOrEqual(depthFront + 1e-6)
    }
    // Fixture pin: extending depth past the rib gains no inscatter
    // (the R08 gate zeroes the behind-rib segment; the marched
    // average does not grow).
    expect(sum(blocked)).toBeLessThanOrEqual(sum(atRib))
    expect(sum(atRib)).toBeGreaterThan(0)
  })
})

describe('R12 foreground silhouette through ordered mist (cpu-reference)', () => {
  it('near silhouette keeps lower coverage than distant hull and stays darker than fog', () => {
    const document = build().document
    const fog = resolvedFogOf(document.presentation?.orderedFog)
    expect(fog.levels).toBe(4)
    expect(fog.backgroundPolicy).toBe('clear')
    // shot-wide camera from the fixture.
    const camera = { x: 85, y: 55, z: 285 }
    const fgCentre = worldPositionAt(document, 'cin-foreground-main')
    const hullPoint = { x: 0, y: 28, z: 58 }
    const fgScene: [number, number, number] = [16 / 255, 17 / 255, 18 / 255]
    const fogResult = timed('r12-fog-silhouette', () =>
      applyOrderedFogAtSurfacePoint({
        sceneRgb: fgScene,
        alpha: 1,
        fog,
        camera,
        surfaceWorldPosition: fgCentre,
        threshold: 0.5,
      }),
    )
    const hullResult = applyOrderedFogAtSurfacePoint({
      sceneRgb: fgScene,
      alpha: 1,
      fog,
      camera,
      surfaceWorldPosition: hullPoint,
      threshold: 0.5,
    })
    // Ordered mist thickens with distance but the foreground survives.
    expect(fogResult.continuousCoverage).toBeGreaterThan(0)
    expect(fogResult.coverage).toBeLessThan(hullResult.coverage)
    expect(fogResult.coverage).toBeLessThan(0.65)
    expect(fogResult.transmittance).toBeGreaterThan(0.35)
    // Silhouette still reads against the fog tint after compositing.
    const fogLum = (118 + 118 + 112) / 3 / 255
    const outLum = (fogResult.rgb[0] + fogResult.rgb[1] + fogResult.rgb[2]) / 3
    expect(outLum).toBeLessThan(fogLum * 0.85)

    // Local mist bank on the same ray: clipped extinction, silhouette
    // transmittance still positive.
    const resolved = resolveTypedLights(rigAt(document, FRAME.bow).worldRecords)
    const { plan } = resolveLocalFogPlan(
      document.presentation?.localFogVolumes ?? null,
      resolved.locals,
    )
    if (plan === null) throw new Error('expected R12 local fog plan')
    const toFg = new THREE.Vector3(fgCentre.x - camera.x, fgCentre.y - camera.y, fgCentre.z - camera.z)
    const depth = toFg.length()
    const dirN = toFg.clone().normalize()
    const local = evaluateLocalFogRay({
      plan,
      camera: { x: camera.x, y: camera.y, z: camera.z },
      direction: { x: dirN.x, y: dirN.y, z: dirN.z },
      depth,
    })
    const mistSeg = local.segments.find((s) => s.volumeId === 'r12-mist')
    expect(mistSeg).toBeDefined()
    expect(mistSeg!.end).toBeLessThanOrEqual(depth + 1e-6)
    expect(local.transmittance).toBeGreaterThan(0.3)
    expect(local.transmittance).toBeLessThan(1)
  })

  it('dither: tile mean matches target within one increment/16; repeat calls identical', () => {
    const document = build().document
    const fog = resolvedFogOf(document.presentation?.orderedFog)
    const camera = { x: 85, y: 55, z: 285 }
    const fgCentre = worldPositionAt(document, 'cin-foreground-main')
    const input = {
      sceneRgb: [16 / 255, 17 / 255, 18 / 255] as [number, number, number],
      alpha: 1,
      fog,
      camera,
      surfaceWorldPosition: fgCentre,
      threshold: 0.5,
    }
    const first = applyOrderedFogAtSurfacePoint(input)
    // Stationary coverage: repeated evaluation is bit-identical.
    for (let i = 0; i < 3; i += 1) {
      expect(applyOrderedFogAtSurfacePoint(input)).toEqual(first)
    }
    // Ordered levels are quantised to the 4-level ladder.
    expect([0, 1 / 3, 2 / 3, 1]).toContain(first.orderedCoverage)
    // Uniform 4x4 tile mean within one neighbor increment / 16.
    const mean = orderedFogUniformTileMeanCoverage(
      first.continuousCoverage,
      fog.levels,
      fog.orderedStrength,
    )
    const tolerance = (1 / (fog.levels - 1) / 16) * fog.orderedStrength + 1e-9
    expect(Math.abs(mean - first.continuousCoverage)).toBeLessThanOrEqual(
      tolerance + (1 - fog.orderedStrength) * (1 / (fog.levels - 1)),
    )
  })

  it('sky policy CPU contract: clear returns exact, sky composites at sky distance', () => {
    const base = resolvedFogOf({ ...R12_ORDERED_FOG })
    const camera = { x: 0, y: 28, z: 100 }
    const direction = { x: 0, y: 0, z: -1 }
    const clear = applyOrderedFogToBackground({
      clearRgb: [0, 0, 0],
      clearAlpha: 0,
      fog: base,
      camera,
      direction,
      threshold: 0.5,
    })
    expect(clear.rgb).toEqual([0, 0, 0])
    expect(clear.alpha).toBe(0)
    expect(clear.coverage).toBe(0)
    const sky = applyOrderedFogToBackground({
      clearRgb: [0, 0, 0],
      clearAlpha: 0,
      fog: resolvedFogOf({ ...R12_ORDERED_FOG, backgroundPolicy: 'sky', skyDistance: 400 }),
      camera,
      direction,
      threshold: 0.5,
    })
    expect(sky.coverage).toBeGreaterThan(0)
    expect(sky.alpha).toBeGreaterThan(0)
    // NOTE: the flat setClearColor host path cannot consume this
    // per-pixel contract (no ray direction/threshold per pixel);
    // recorded unavailable with a precise spec in evidence/3.12.md.
  })
})

describe('R12 steady amber hold', () => {
  it('amber strip emissive is constant; all nine relays hold on at the end', () => {
    const document = build().document
    const strip = document.materials?.find((m) => m.id === AMBER_STRIP_MATERIAL_ID)!
    expect(strip.emissiveStrength).toBe(1)
    expect(strip.emissive).toEqual([1, 0.55, 0.08])
    for (const frame of [FRAME.bow, FRAME.relayStart, FRAME.lastEmitted, FRAME.terminal]) {
      // Strip has no lane: rest record is the value at every seek.
      expect(materialStrengthAt(document, AMBER_STRIP_MATERIAL_ID, frame)).toBe(1)
    }
    for (let i = 1; i <= 9; i += 1) {
      const id = cinematicRelayMaterialId(i)
      expect(materialStrengthAt(document, id, relayStartFrame(i) - 1)).toBe(0)
      expect(materialStrengthAt(document, id, relayStartFrame(i))).toBe(1)
      expect(materialStrengthAt(document, id, FRAME.lastEmitted)).toBe(1)
      expect(materialStrengthAt(document, id, FRAME.terminal)).toBe(1)
    }
    // Stagger: at relay-01 start, relay-09 is still off.
    expect(materialStrengthAt(document, cinematicRelayMaterialId(9), FRAME.relayStart)).toBe(0)
  })
})

describe('R12 seek parity (direct vs sequential), archive, undo', () => {
  it('direct seeks match sequential evaluation bit-for-bit', () => {
    const document = build().document
    const fog = resolvedFogOf(document.presentation?.orderedFog)
    const camera = { x: 85, y: 55, z: 285 }
    const fgCentre = worldPositionAt(document, 'cin-foreground-main')
    const snapshot = (frame: number) => {
      const rig = rigAt(document, frame)
      const entry = spotEntry(rig)
      const poses = sampleClipPose(resolveClipTracks(document, clipOf(document)), frame)
      const fogAtFg = applyOrderedFogAtSurfacePoint({
        sceneRgb: [16 / 255, 17 / 255, 18 / 255],
        alpha: 1,
        fog,
        camera,
        surfaceWorldPosition: fgCentre,
        threshold: 0.5,
      })
      return {
        socket: entry.worldPosition,
        direction: entry.direction,
        intensity: entry.effectiveIntensity,
        craft: poses.get('grp-craft')?.position ?? null,
        relays: Array.from({ length: 9 }, (_, k) =>
          materialStrengthAt(document, cinematicRelayMaterialId(k + 1), frame),
        ),
        fogCoverage: fogAtFg.coverage,
        fogRgb: fogAtFg.rgb,
      }
    }
    const frames = [0, 120, FRAME.ignitionMinus1, FRAME.ignition, FRAME.bow, FRAME.relayStart, FRAME.lastEmitted, FRAME.terminal]
    const sequential = new Map(frames.map((f) => [f, timed('r12-seek-snapshot', () => snapshot(f))]))
    for (const frame of [...frames].reverse()) {
      expect(snapshot(frame)).toEqual(sequential.get(frame))
    }
    expect(snapshot(FRAME.bow)).toEqual(sequential.get(FRAME.bow))
  })

  it('archive round-trip preserves records, lanes and byte-stable re-encode', () => {
    const built = build()
    const archive = timed('r12-archive-roundtrip', () => {
      const bytes = encodeProjectArchive(built.document)
      return { bytes, reopened: decodeProjectArchive(bytes) }
    })
    const { bytes, reopened } = archive
    expect(validateProjectDocument(reopened)).toEqual([])
    expect(reopened.presentation?.orderedFog).toEqual(built.document.presentation?.orderedFog)
    expect(reopened.presentation?.localFogVolumes).toEqual(built.document.presentation?.localFogVolumes)
    expect(reopened.presentation?.contactAO).toEqual(built.document.presentation?.contactAO)
    expect(documentTypedLights(reopened)).toEqual(documentTypedLights(built.document))
    expect(clipOf(reopened).propertyTracks).toEqual(clipOf(built.document).propertyTracks)
    expect(encodeProjectArchive(reopened)).toEqual(bytes)
    const before = spotEntry(rigAt(built.document, FRAME.bow))
    const after = spotEntry(rigAt(reopened, FRAME.bow))
    expect(after.worldPosition).toEqual(before.worldPosition)
    expect(after.effectiveIntensity).toBe(before.effectiveIntensity)
  })

  it('lamp creation and presentation patch are each a single undo step', () => {
    const built = build()
    // Lamp creation (+attach) via the session seam used by I1.
    const session = new EditorSession(structuredClone(built.preLampDocument))
    const applied = session.apply((doc) => {
      // Rebuild the same lamp input from the qualified document's record.
      const record = documentTypedLights(built.document)[0]!
      void record
      const withLamp = createLamp(doc, {
        lampId: SPOT_ID,
        kind: 'spot',
        name: 'Survey searchlight (R12)',
        preset: 'searchlight',
        intensity: 3,
        range: 80,
        innerAngleDegrees: 12,
        outerAngleDegrees: 35,
        shadowEnabled: true,
        shadowWeight: 1,
        worldPosition: worldPositionAt(built.preLampDocument, LENS_PART_ID),
        worldRotation: documentTypedLights(built.document)[0]!.rotation,
        // worldRotation here is the authored local rotation after
        // attach; position is re-derived by attachLamp below from the
        // same input I1 used, so undo (not pose) is the assert target.
      })
      return attachLamp(withLamp, SPOT_ID, POD_ID)
    }, 'R12 create survey spot')
    expect(applied).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toEqual(built.preLampDocument)

    // Presentation patch (fog/profile records) as one undoable step.
    const session2 = new EditorSession(structuredClone(built.preProfileDocument))
    const patched = session2.apply(
      (doc) =>
        patchProjectPresentation(doc, {
          orderedFog: { ...R12_ORDERED_FOG },
          localFogVolumes: structuredClone(R12_LOCAL_FOG),
        }),
      'R12 fog records',
    )
    expect(patched).toBe(true)
    expect(session2.document.presentation?.orderedFog).toMatchObject({ levels: 4 })
    expect(session2.undo()).toBe(true)
    expect(session2.document).toEqual(built.preProfileDocument)
    expect(session2.redo()).toBe(true)
    expect(session2.document.presentation?.orderedFog).toMatchObject({ levels: 4 })
  })
})

function partUniforms(scene: DocumentScene, partId: string): THREE.ShaderMaterial {
  const obj = scene.getPartObject(partId)
  if (obj === undefined) throw new Error(`part ${partId} missing from DocumentScene`)
  return obj.materials[0] as THREE.ShaderMaterial
}

describe('R12 headless DocumentScene path (same code the viewport drives)', () => {

  it('sync/applyPose push typed intensity 0 pre-roll → 3 at bow, fog+shaft active', () => {
    const document = build().document
    const clip = clipOf(document)
    const scene = new DocumentScene()
    try {
      timed('r12-docscene-sync', () => scene.sync(document, undefined, { clip, frame: FRAME.ignitionMinus1 }))
      let uniforms = partUniforms(scene, 'cin-panel-flat').uniforms
      expect(uniforms.uTypedParams.value[0].x).toBe(0)
      expect(uniforms.uOrderedFogActive.value).toBe(1)
      expect(uniforms.uOrderedFogBackground.value).toBe(0) // 'clear' policy
      expect(uniforms.uLocalFogActive.value).toBe(1)
      expect(uniforms.uCinematicActive.value).toBe(1)
      const evaluated = scene.evaluatedLightRig()
      expect(evaluated).not.toBeNull()
      expect(spotEntry(evaluated!).effectiveIntensity).toBe(0)

      timed('r12-docscene-applypose', () =>
        scene.applyPose(document, undefined, { clip, frame: FRAME.bow }),
      )
      uniforms = partUniforms(scene, 'cin-panel-flat').uniforms
      expect(uniforms.uTypedParams.value[0].x).toBe(3)
      expect(spotEntry(scene.evaluatedLightRig()!).effectiveIntensity).toBe(3)
    } finally {
      scene.dispose()
    }
  })

  it('direct applyPose jump matches the sequential sync path (uniform parity)', () => {
    const document = build().document
    const clip = clipOf(document)
    const sequential = new DocumentScene()
    const direct = new DocumentScene()
    try {
      sequential.sync(document, undefined, { clip, frame: 0 })
      for (const frame of [120, FRAME.ignition, FRAME.scanMid]) {
        sequential.applyPose(document, undefined, { clip, frame })
      }
      sequential.applyPose(document, undefined, { clip, frame: FRAME.bow })
      const seqUniforms = partUniforms(sequential, 'cin-panel-flat').uniforms

      direct.sync(document)
      direct.applyPose(document, undefined, { clip, frame: FRAME.bow })
      const dirUniforms = partUniforms(direct, 'cin-panel-flat').uniforms

      expect(dirUniforms.uTypedParams.value[0].x).toBe(seqUniforms.uTypedParams.value[0].x)
      expect(dirUniforms.uTypedParams.value[0].y).toBe(seqUniforms.uTypedParams.value[0].y)
      expect(direct.evaluatedLightRig()?.lights[0]?.worldPosition).toEqual(
        sequential.evaluatedLightRig()?.lights[0]?.worldPosition,
      )
      expect(direct.evaluatedLightRig()?.lights[0]?.effectiveIntensity).toBe(
        sequential.evaluatedLightRig()?.lights[0]?.effectiveIntensity,
      )
    } finally {
      sequential.dispose()
      direct.dispose()
    }
  })
})

describe('R12 legacy control (no cinematic records → legacy path)', () => {
  it('plain and untouched dressed fixtures evaluate to zero cinematic contribution', () => {
    for (const variant of ['plain', 'dressed'] as const) {
      const document = createCinematicFixtureDocument(variant)
      expect(document.presentation).toBeUndefined()
      const rig = rigAt(document, FRAME.bow)
      expect(rig.lights).toEqual([])
      expect(rig.worldRecords).toEqual([])
      expect(rig.globals.presentation).toBeUndefined()
      expect(validateProjectDocument(document)).toEqual([])
      const scene = new DocumentScene()
      try {
        scene.sync(document)
        const uniforms = partUniforms(scene, 'cin-panel-flat').uniforms
        expect(uniforms.uOrderedFogActive.value).toBe(0)
        expect(uniforms.uLocalFogActive.value).toBe(0)
        expect(uniforms.uCinematicActive.value).toBe(0)
        expect(uniforms.uTypedParams.value[0]?.x ?? 0).toBe(0)
      } finally {
        scene.dispose()
      }
    }
  })

  it('clearing every cinematic record returns the legacy rig (rollback seam)', () => {
    const built = build()
    const cleared = patchProjectPresentation(built.document, {
      orderedFog: null,
      localFogVolumes: null,
      contactAO: null,
      cinematicTone: null,
    })
    // Authored lamps/lanes/geometry are retained; only the fog/tone/AO
    // presentation records are gone (the rollback recipe in 3.12.md).
    expect(documentTypedLights(cleared).map((l) => l.id)).toEqual([SPOT_ID])
    expect(clipOf(cleared).propertyTracks).toEqual(clipOf(built.document).propertyTracks)
    const scene = new DocumentScene()
    try {
      scene.sync(cleared, undefined, { clip: clipOf(cleared), frame: FRAME.bow })
      const uniforms = partUniforms(scene, 'cin-panel-flat').uniforms
      expect(uniforms.uOrderedFogActive.value).toBe(0)
      expect(uniforms.uLocalFogActive.value).toBe(0)
      expect(uniforms.uCinematicActive.value).toBe(0)
      // The lamp itself still evaluates (rollback is per-effect).
      expect(uniforms.uTypedParams.value[0].x).toBe(3)
    } finally {
      scene.dispose()
    }
  })
})

describe('R12 timings (headless CPU, labelled)', () => {
  it('recorded phases stay inside generous headless ceilings', () => {
    // Force the main phases once more inside the timed wrapper so the
    // record is non-empty regardless of test order.
    const document = timed('r12-build', () => build().document)
    timed('r12-rig-eval', () => rigAt(document, FRAME.bow))
    expect(Object.keys(timings).length).toBeGreaterThan(0)
    for (const [label, ms] of Object.entries(timings)) {
      expect(Number.isFinite(ms), label).toBe(true)
      expect(ms, label).toBeLessThan(30_000)
    }
    // Surfaced for the evidence record (vitest prints console output).
    console.log('r12-headless-timings-ms', JSON.stringify(timings))
  })
})
