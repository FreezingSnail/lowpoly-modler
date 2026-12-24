import { describe, expect, it } from 'vitest'
import {
  ALL_LAYERED_SEMANTIC_IDS,
  CINEMATIC_FIXTURE_HOST_VERSIONS,
  CINEMATIC_PERFORMANCE_BUDGETS,
  CINEMATIC_UNSUPPORTED_BEHAVIORS,
  cinematicBeatForOutputSample,
  cinematicOutputSampleCount,
  cinematicOutputSampleId,
  cinematicRelayGroupId,
  cinematicRelayLampId,
  cinematicRelayMaterialId,
  cinematicTerminalSampleId,
  countCinematicStaticCosts,
  createCinematicFixture,
  findCinematicSemanticNodeId,
  type CinematicFixture,
} from './cinematicFixture'
import {
  DEFAULT_TEXTURE_PAGE_SIZE,
  DOCUMENT_VERSION,
  resolveEmissive,
  resolveEmissiveStrength,
  validateProjectDocument,
  type PartRecord,
  type Quaternion,
  type Vec3,
} from './document'
import { ANIMATION_FPS } from './animationTypes'
import { resolveClipTracks, sampleClipPose } from './animationPose'

const part = (fixture: CinematicFixture, id: string): PartRecord => {
  const found = fixture.document.parts.find((candidate) => candidate.id === id)
  if (found === undefined) throw new Error(`missing part ${id}`)
  return found
}
const group = (fixture: CinematicFixture, id: string) => {
  const found = fixture.document.groups.find((candidate) => candidate.id === id)
  if (found === undefined) throw new Error(`missing group ${id}`)
  return found
}
const hasNode = (fixture: CinematicFixture, id: string): boolean =>
  fixture.document.parts.some((p) => p.id === id) ||
  fixture.document.groups.some((g) => g.id === id)

interface V3 { x: number; y: number; z: number }
const length = (v: V3): number => Math.hypot(v.x, v.y, v.z)
const dot = (a: V3, b: V3): number => a.x * b.x + a.y * b.y + a.z * b.z

/** Newell normal of one face in part-local mesh space. */
function faceNormalLocal(candidate: PartRecord, faceId: string): V3 {
  const face = candidate.mesh.faces.find((f) => f.id === faceId)
  if (face === undefined) throw new Error(`missing face ${faceId}`)
  const byId = new Map(candidate.mesh.vertices.map((v) => [v.id, v.position]))
  const points = face.vertexIds.map((id) => {
    const point = byId.get(id)
    if (point === undefined) throw new Error(`missing vertex ${id}`)
    return point
  })
  const normal: V3 = { x: 0, y: 0, z: 0 }
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]
    const b = points[(i + 1) % points.length]
    normal.x += (a.y - b.y) * (a.z + b.z)
    normal.y += (a.z - b.z) * (a.x + b.x)
    normal.z += (a.x - b.x) * (a.y + b.y)
  }
  const len = length(normal)
  return { x: normal.x / len, y: normal.y / len, z: normal.z / len }
}

function rotateBy(v: V3, q: Quaternion): V3 {
  const t = {
    x: 2 * (q.y * v.z - q.z * v.y),
    y: 2 * (q.z * v.x - q.x * v.z),
    z: 2 * (q.x * v.y - q.y * v.x),
  }
  return {
    x: v.x + q.w * t.x + (q.y * t.z - q.z * t.y),
    y: v.y + q.w * t.y + (q.z * t.x - q.x * t.z),
    z: v.z + q.w * t.z + (q.x * t.y - q.y * t.x),
  }
}

const frontNormal = (fixture: CinematicFixture, partId: string, faceId: string): V3 => {
  const candidate = part(fixture, partId)
  return rotateBy(faceNormalLocal(candidate, faceId), candidate.rotation)
}

/** Unrotated local AABB from position/scale (unit primitives). */
function localAabb(candidate: PartRecord) {
  const { position, scale } = candidate
  return {
    min: { x: position.x - scale.x / 2, y: position.y - scale.y / 2, z: position.z - scale.z / 2 },
    max: { x: position.x + scale.x / 2, y: position.y + scale.y / 2, z: position.z + scale.z / 2 },
  }
}
const containsPoint = (
  box: ReturnType<typeof localAabb>,
  point: Vec3,
): boolean =>
  point.x >= box.min.x && point.x <= box.max.x &&
  point.y >= box.min.y && point.y <= box.max.y &&
  point.z >= box.min.z && point.z <= box.max.z

describe('cinematic I0 fixture determinism', () => {
  it('reproduces identical dressed and plain fixtures on repeated calls', () => {
    expect(createCinematicFixture()).toEqual(createCinematicFixture({ variant: 'dressed' }))
    expect(createCinematicFixture({ variant: 'plain' })).toEqual(createCinematicFixture({ variant: 'plain' }))
  })

  it('does not share mutable state between calls', () => {
    const first = createCinematicFixture()
    const second = createCinematicFixture()
    part(first, 'cin-craft-hull').position.x = 999
    const texture = first.document.textures[0]
    if (texture === undefined) throw new Error('dressed decal texture missing')
    texture.pixels[0] = 1
    expect(part(second, 'cin-craft-hull').position.x).toBe(0)
    expect(second.document.textures[0]?.pixels[0]).not.toBe(1)
  })

  it('produces documents that pass native validation in both variants', () => {
    for (const variant of ['dressed', 'plain'] as const) {
      const fixture = createCinematicFixture({ variant })
      expect(validateProjectDocument(fixture.document)).toEqual([])
      expect(fixture.document.presentation).toBeUndefined()
      expect(fixture.clip.cameraTracks).toBeUndefined()
      expect(fixture.clip.cameraCuts).toBeUndefined()
    }
  })
})

describe('cinematic I0 scale anchors', () => {
  it('builds a ~7 m asymmetric craft and a 250 m core machine hull', () => {
    const fixture = createCinematicFixture()
    const noseFront = part(fixture, 'cin-craft-nose').position.z + part(fixture, 'cin-craft-nose').scale.z / 2
    const plain = createCinematicFixture({ variant: 'plain' })
    const engineRearPlain =
      part(plain, 'cin-engine-starboard').position.z - part(plain, 'cin-engine-starboard').scale.y / 2
    expect(noseFront - engineRearPlain).toBeCloseTo(7.1, 6)
    expect(Math.abs(noseFront - engineRearPlain - 7)).toBeLessThan(0.25)
    // Asymmetry: offset spine and starboard-only canopy break the mirror.
    expect(part(fixture, 'cin-craft-spine').position.x).not.toBe(0)
    expect(part(fixture, 'cin-craft-canopy').position.x).toBeGreaterThan(0)

    const hull = part(fixture, 'cin-machine-hull')
    expect(hull.scale).toEqual({ x: 88, y: 52, z: 250 })
    // Total extent with fascia is roughly 250 m (263 m authored).
    const machineGroup = group(fixture, 'grp-machine')
    const sternWorldZ = machineGroup.position.z + hull.position.z - hull.scale.z / 2
    const fasciaFrontWorldZ = machineGroup.position.z + 128
    expect(fasciaFrontWorldZ - sternWorldZ).toBeCloseTo(263, 6)
  })

  it('steps the bow shadow caster monotonically in height and protrusion', () => {
    const fixture = createCinematicFixture()
    const steps = [1, 2, 3, 4].map((n) => part(fixture, `cin-stepped-bow-step-${String(n).padStart(2, '0')}`))
    for (const step of steps) expect(step.parentGroupId).toBe('grp-stepped-bow')
    for (let i = 1; i < steps.length; i += 1) {
      expect(steps[i].scale.y).toBeGreaterThan(steps[i - 1].scale.y)
      expect(steps[i].position.z).toBeGreaterThan(steps[i - 1].position.z)
      expect(steps[i].scale.z).toBeGreaterThan(steps[i - 1].scale.z)
    }
  })
})

describe('cinematic I0 machine features', () => {
  it('gives both scan panels identical albedo/material with different normals', () => {
    const fixture = createCinematicFixture()
    const flat = part(fixture, 'cin-panel-flat')
    const angled = part(fixture, 'cin-panel-angled')
    for (const candidate of [flat, angled]) {
      expect(candidate.mesh.faces.every((f) => f.materialId === 'mat-panel-albedo')).toBe(true)
    }
    expect(flat.mesh.faces.map((f) => f.baseColor)).toEqual(angled.mesh.faces.map((f) => f.baseColor))
    const material = fixture.document.materials?.find((m) => m.id === 'mat-panel-albedo')
    expect(material?.color).toEqual([...flat.mesh.faces[0].baseColor])

    const flatNormal = frontNormal(fixture, 'cin-panel-flat', 'cin-panel-flat-face-front')
    const angledNormal = frontNormal(fixture, 'cin-panel-angled', 'cin-panel-angled-face-front')
    expect(flatNormal.z).toBeCloseTo(1, 6)
    expect(angledNormal.x).toBeCloseTo(Math.sin((-35 * Math.PI) / 180), 6)
    expect(angledNormal.z).toBeCloseTo(Math.cos((-35 * Math.PI) / 180), 6)
    expect(Math.abs(dot(flatNormal, angledNormal))).toBeLessThan(0.9)
    expect(length(angledNormal)).toBeCloseTo(1, 6)
  })

  it('seats an inset bolt inside its washer bore on the flat panel face', () => {
    const fixture = createCinematicFixture()
    const washer = part(fixture, 'cin-bolt-washer')
    const head = part(fixture, 'cin-bolt-head')
    expect(washer.parentGroupId).toBe('grp-bolt-inset')
    expect(head.parentGroupId).toBe('grp-bolt-inset')
    // Tube inner diameter 0.76 unit x washer scale 1.8 vs bolt diameter 0.8.
    expect(0.76 * washer.scale.x).toBeGreaterThan(head.scale.x)
    // Bolt group sits on the flat panel front plane (machine-local z 130).
    expect(group(fixture, 'grp-bolt-inset').position.z).toBe(
      part(fixture, 'cin-panel-flat').position.z + part(fixture, 'cin-panel-flat').scale.z / 2,
    )
  })

  it('keeps a thin amber strip, emissive dressed and plain hardware otherwise', () => {
    const dressed = createCinematicFixture()
    const plain = createCinematicFixture({ variant: 'plain' })
    const strip = part(dressed, 'cin-amber-strip')
    expect(strip.scale.x).toBeGreaterThan(20 * strip.scale.y)
    expect(strip.scale.y).toBeLessThan(1)
    expect(resolveEmissive(dressed.document, strip.mesh.faces[0])).not.toBeNull()
    const plainStrip = part(plain, 'cin-amber-strip')
    expect(plainStrip.id).toBe(strip.id)
    expect(resolveEmissive(plain.document, plainStrip.mesh.faces[0])).toBeNull()
  })

  it('leaves a real opening spanned by the retained bridge over a cavity', () => {
    const fixture = createCinematicFixture()
    const frameIds = ['cin-opening-left', 'cin-opening-right', 'cin-opening-top', 'cin-opening-bottom']
    // A point inside the hole, below the bridge, is inside no frame part.
    const holePoint: Vec3 = { x: 0, y: -5, z: 125 }
    for (const id of frameIds) {
      expect(containsPoint(localAabb(part(fixture, id)), holePoint)).toBe(false)
    }
    const bridge = localAabb(part(fixture, 'cin-opening-bridge'))
    expect(bridge.min.x).toBeLessThanOrEqual(-14)
    expect(bridge.max.x).toBeGreaterThanOrEqual(14)
    expect(containsPoint(bridge, { x: 0, y: 1, z: 125 })).toBe(true)
    // Cavity back sits behind the fascia; lips span the cavity depth.
    expect(part(fixture, 'cin-opening-cavity-back').position.z).toBeLessThan(122)
    expect(part(fixture, 'cin-opening-cavity-left').scale.z).toBeGreaterThan(6)
  })

  it('bends the curved panel so face normals fan, with a dressed-only decal', () => {
    const dressed = createCinematicFixture()
    const panel = part(dressed, 'cin-curved-panel')
    const left = faceNormalLocal(panel, 'cin-curved-panel-face-seg-r0-c0')
    const right = faceNormalLocal(panel, 'cin-curved-panel-face-seg-r0-c3')
    expect(left.x).toBeLessThan(0)
    expect(right.x).toBeGreaterThan(0)
    expect(dot(left, right)).toBeLessThan(0.95)

    const decalFace = panel.mesh.faces.find((f) => f.id === 'cin-curved-panel-face-seg-r0-c2')
    expect(decalFace?.textureId).toBe('cin-decal-texture')
    if (decalFace === null || decalFace?.textureId === null || decalFace === undefined) {
      throw new Error('dressed decal face must be mapped')
    }
    expect(decalFace.uvs).toHaveLength(4)
    const texture = dressed.document.textures.find((t) => t.id === 'cin-decal-texture')
    expect(texture?.ownerPartId).toBe('cin-curved-panel')
    expect(texture?.pixels.byteLength).toBe(16 * 16 * 4)

    const plain = createCinematicFixture({ variant: 'plain' })
    const plainFace = part(plain, 'cin-curved-panel').mesh.faces.find(
      (f) => f.id === 'cin-curved-panel-face-seg-r0-c2',
    )
    expect(plainFace?.textureId).toBeNull()
    expect(plain.document.textures).toEqual([])
    // Same geometry ids in both variants (appearance-only isolation).
    expect(part(plain, 'cin-curved-panel').mesh.faces.map((f) => f.id))
      .toEqual(panel.mesh.faces.map((f) => f.id))
    expect(part(plain, 'cin-curved-panel').mesh.vertices.map((v) => v.id))
      .toEqual(panel.mesh.vertices.map((v) => v.id))
  })

  it('records exactly nine relay groups with dressed rest-off lamps on per-relay materials in stagger order', () => {
    const dressed = createCinematicFixture()
    const plain = createCinematicFixture({ variant: 'plain' })
    const relayMaterialIds = new Set<string>()
    for (let index = 1; index <= 9; index += 1) {
      const relayGroup = group(dressed, cinematicRelayGroupId(index))
      expect(relayGroup.position.x).toBe(-32 + (index - 1) * 8)
      expect(relayGroup.extras?.modlerCinematic).toMatchObject({
        semanticId: `relay-group-${String(index).padStart(2, '0')}`,
        role: 'relay-group',
        initialState: 'off',
      })
      const lamp = part(dressed, cinematicRelayLampId(index))
      expect(lamp.parentGroupId).toBe(cinematicRelayGroupId(index))
      expect(lamp.extras?.modlerCinematic).toMatchObject({ initialState: 'off' })
      // One material per relay (7.6): index-aligned id, sole consumer is
      // this lamp, so staggered strength lanes address relays independently.
      const materialId = cinematicRelayMaterialId(index)
      relayMaterialIds.add(materialId)
      expect(lamp.mesh.faces.every((f) => f.materialId === materialId)).toBe(true)
      expect(
        dressed.document.parts
          .filter((p) => p.mesh.faces.some((f) => f.materialId === materialId))
          .map((p) => p.id),
      ).toEqual([lamp.id])
      // Rest OFF, honestly: the amber triple is retained so an
      // emissiveStrength lane at 1 can light this relay, but the stored
      // strength 0 makes effective emission exactly black at rest —
      // matching the `initialState: 'off'` extras above.
      const material = dressed.document.materials?.find((m) => m.id === materialId)
      expect(material).toMatchObject({
        name: `Relay amber ${String(index).padStart(2, '0')}`,
        color: [230, 145, 30, 255],
        emissive: [0.9, 0.45, 0.06],
        emissiveStrength: 0,
      })
      const strength = resolveEmissiveStrength(material)
      expect(strength).toBe(0)
      expect(material?.emissive?.map((c) => c * strength)).toEqual([0, 0, 0])
      expect(resolveEmissive(dressed.document, lamp.mesh.faces[0])).toEqual([0.9, 0.45, 0.06])
      // Plain subset: core relay groups retained, layered lamps absent.
      expect(hasNode(plain, cinematicRelayLampId(index))).toBe(false)
      expect(hasNode(plain, cinematicRelayGroupId(index))).toBe(true)
    }
    expect(relayMaterialIds.size).toBe(9)
    // The former shared record is gone in both variants.
    for (const fixture of [dressed, plain]) {
      expect(fixture.document.materials?.find((m) => m.id === 'mat-relay-amber')).toBeUndefined()
    }
    // Plain retains the nine per-relay material records as an unused
    // catalog (the same pattern as its nav/engine-glow/eye-core records):
    // rest-off, and consumed by no part because the lamps are layered.
    const plainRelayMaterials = plain.document.materials?.filter((m) =>
      m.id.startsWith('mat-relay-amber-'),
    )
    expect(plainRelayMaterials?.map((m) => m.id)).toEqual(
      Array.from({ length: 9 }, (_, i) => cinematicRelayMaterialId(i + 1)),
    )
    expect(plainRelayMaterials?.every((m) => m.emissiveStrength === 0)).toBe(true)
    expect(
      plain.document.parts.some((p) =>
        p.mesh.faces.some((f) => plainRelayMaterials?.some((m) => m.id === f.materialId)),
      ),
    ).toBe(false)
  })

  it('stacks the dormant eye layers toward +Z with no rest emission', () => {
    const dressed = createCinematicFixture()
    const outer = part(dressed, 'cin-eye-outer')
    const disc = part(dressed, 'cin-eye-disc')
    const circuit = part(dressed, 'cin-eye-circuit')
    const core = part(dressed, 'cin-eye-core')
    expect([outer.position.z, disc.position.z, circuit.position.z, core.position.z])
      .toEqual([...[outer.position.z, disc.position.z, circuit.position.z, core.position.z]].sort((a, b) => a - b))
    for (const layer of [outer, disc, circuit, core]) {
      expect(layer.parentGroupId).toBe('grp-eye')
      // Dormant at rest: no layer resolves to emission in the I0 fixture.
      expect(resolveEmissive(dressed.document, layer.mesh.faces[0])).toBeNull()
    }
    expect(resolveEmissive(dressed.document, core.mesh.faces[0])).toBeNull()
    expect(core.extras?.modlerCinematic).toMatchObject({ semanticId: 'eye-core', initialState: 'dormant-off' })
    const plain = createCinematicFixture({ variant: 'plain' })
    expect(hasNode(plain, 'cin-eye-core')).toBe(false)
    expect(hasNode(plain, 'cin-eye-outer')).toBe(true)
  })
})

describe('cinematic I0 craft features', () => {
  it('marks one control as deliberately overlapping and its pair clean', () => {
    const fixture = createCinematicFixture()
    const hull = localAabb(part(fixture, 'cin-craft-hull'))
    const overlap = localAabb(part(fixture, 'cin-control-overlap'))
    const clean = localAabb(part(fixture, 'cin-control-clean'))
    // X intervals: overlap fin crosses the hull side, clean fin clears it.
    expect(overlap.min.x).toBeLessThan(hull.max.x)
    expect(overlap.max.x).toBeGreaterThan(hull.min.x)
    expect(clean.min.x).toBeGreaterThan(hull.max.x)
    expect(part(fixture, 'cin-control-overlap').extras?.modlerCinematic).toMatchObject({
      role: 'deliberate-overlapping-control',
    })
  })

  it('carries a pod with lens geometry and distinct navigation lights', () => {
    const dressed = createCinematicFixture()
    expect(part(dressed, 'cin-pod-lens').parentGroupId).toBe('grp-craft-pod')
    const navIds = ['cin-nav-port', 'cin-nav-starboard', 'cin-nav-stern']
    const materialIds = new Set<string>()
    const colors = new Set<string>()
    for (const id of navIds) {
      const lamp = part(dressed, id)
      const face = lamp.mesh.faces[0]
      materialIds.add(face.materialId ?? '')
      colors.add(JSON.stringify(face.baseColor))
      expect(resolveEmissive(dressed.document, face)).not.toBeNull()
    }
    expect(materialIds.size).toBe(3)
    expect(colors.size).toBe(3)
    const plain = createCinematicFixture({ variant: 'plain' })
    for (const id of navIds) expect(hasNode(plain, id)).toBe(false)
  })

  it('places two depth-separated dust banks and a removable foreground', () => {
    const dressed = createCinematicFixture()
    const near = group(dressed, 'grp-dust-near')
    const far = group(dressed, 'grp-dust-far')
    expect(near.position.z - far.position.z).toBeGreaterThan(50)
    const nearChips = dressed.document.parts.filter((p) => p.parentGroupId === 'grp-dust-near')
    const farChips = dressed.document.parts.filter((p) => p.parentGroupId === 'grp-dust-far')
    expect(nearChips).toHaveLength(16)
    expect(farChips).toHaveLength(12)
    expect(group(dressed, 'grp-foreground-silhouette').parentGroupId).toBeNull()
    expect(
      dressed.document.parts.filter((p) => p.parentGroupId === 'grp-foreground-silhouette'),
    ).toHaveLength(3)

    const plain = createCinematicFixture({ variant: 'plain' })
    for (const id of ['grp-dust-near', 'grp-dust-far', 'grp-foreground-silhouette']) {
      expect(hasNode(plain, id)).toBe(false)
    }
    expect(plain.document.parts.some((p) => p.parentGroupId === 'grp-dust-near')).toBe(false)
  })
})

describe('cinematic I0 plain variant isolation', () => {
  it('retains core node ids and removes exactly the layered parts', () => {
    const dressed = createCinematicFixture({ variant: 'dressed' })
    const plain = createCinematicFixture({ variant: 'plain' })
    const dressedPartIds = new Set(dressed.document.parts.map((p) => p.id))
    const dressedGroupIds = new Set(dressed.document.groups.map((g) => g.id))
    for (const candidate of plain.document.parts) expect(dressedPartIds.has(candidate.id)).toBe(true)
    for (const candidate of plain.document.groups) expect(dressedGroupIds.has(candidate.id)).toBe(true)
    // foreground 3 + dust 28 + nav 3 + relay lamps 9 + eye core 1 + glow 2
    expect(dressed.document.parts.length - plain.document.parts.length).toBe(46)
    expect([...plain.absentSemanticIds].sort()).toEqual([...ALL_LAYERED_SEMANTIC_IDS].sort())
    expect(dressed.absentSemanticIds).toEqual([])
    // Core registry entries keep identical node ids across variants.
    const dressedCore = dressed.semanticRegistry.filter((e) => e.layer === 'core')
    const plainCore = plain.semanticRegistry.filter((e) => e.layer === 'core')
    expect(plainCore).toEqual(dressedCore)
  })
})

describe('cinematic I0 semantic registry', () => {
  it('resolves every dressed entry to an existing node with unique ids', () => {
    const fixture = createCinematicFixture()
    const semanticIds = fixture.semanticRegistry.map((e) => e.semanticId)
    expect(new Set(semanticIds).size).toBe(semanticIds.length)
    for (const entry of fixture.semanticRegistry) {
      expect(hasNode(fixture, entry.nodeId)).toBe(true)
      if (entry.faceId !== undefined) {
        const owner = part(fixture, entry.nodeId)
        expect(owner.mesh.faces.some((f) => f.id === entry.faceId)).toBe(true)
      }
    }
    for (const semanticId of [
      'machine-hull', 'craft-pod', 'stepped-bow', 'panel-flat', 'panel-angled',
      'bolt-inset', 'amber-strip', 'opening-bridge', 'curved-panel', 'curved-decal',
      'eye-core', 'relay-group-09', 'relay-lamp-01', 'nav-port', 'dust-bank-far',
      'foreground-silhouette', 'control-overlap',
    ]) {
      expect(findCinematicSemanticNodeId(fixture.document, semanticId)).not.toBeNull()
    }
    // Extras-only resolution (bolt-head is tagged but not a registry entry).
    expect(findCinematicSemanticNodeId(fixture.document, 'bolt-head')).toBe('cin-bolt-head')
    const plain = createCinematicFixture({ variant: 'plain' })
    expect(findCinematicSemanticNodeId(plain.document, 'eye-core')).toBeNull()
    expect(findCinematicSemanticNodeId(plain.document, 'dust-bank-near')).toBeNull()
    expect(findCinematicSemanticNodeId(plain.document, 'machine-hull')).toBe('cin-machine-hull')
  })
})

describe('cinematic I0 storyboard and clocks', () => {
  it('tiles 0-34 s with nine contiguous half-open beats at 24 fps', () => {
    const fixture = createCinematicFixture()
    expect(fixture.storyboard).toHaveLength(9)
    expect(fixture.storyboard.map((b) => b.startFrame24))
      .toEqual([0, 72, 144, 240, 360, 456, 528, 600, 744])
    expect(fixture.storyboard.map((b) => b.endFrame24Exclusive))
      .toEqual([72, 144, 240, 360, 456, 528, 600, 744, 816])
    for (let i = 1; i < fixture.storyboard.length; i += 1) {
      expect(fixture.storyboard[i].startSeconds).toEqual(fixture.storyboard[i - 1].endSeconds)
    }
    const cameraIds = new Set((fixture.document.cameras ?? []).map((c) => c.id))
    for (const beat of fixture.storyboard) {
      expect(cameraIds.has(beat.cameraId)).toBe(true)
      for (const subject of beat.subjectSemanticIds) {
        expect(findCinematicSemanticNodeId(fixture.document, subject)).not.toBeNull()
      }
      for (const target of beat.occupancyTargets) {
        expect(target.basis).toBe('planned-target-not-measured')
        expect(target.minFraction).toBeGreaterThanOrEqual(0)
        expect(target.minFraction).toBeLessThanOrEqual(target.maxFraction)
        expect(target.maxFraction).toBeLessThanOrEqual(1)
      }
    }
    expect(fixture.storyboard[3].name).toBe('Scan hull toward port')
    expect(fixture.storyboard[8].endSeconds).toEqual({ numerator: 34, denominator: 1 })
  })

  it('pins 816 samples at 24 fps and 2040 at 60 fps with distinct terminal ids', () => {
    expect(cinematicOutputSampleCount(24)).toBe(816)
    expect(cinematicOutputSampleCount(60)).toBe(2040)
    expect(cinematicOutputSampleId(24, 0)).toBe('cin-sample-00000@24fps')
    expect(cinematicOutputSampleId(24, 815)).toBe('cin-sample-00815@24fps')
    expect(cinematicOutputSampleId(60, 2039)).toBe('cin-sample-02039@60fps')
    expect(cinematicTerminalSampleId(24)).toBe('cin-sample-00816@24fps-terminal')
    expect(cinematicTerminalSampleId(60)).toBe('cin-sample-02040@60fps-terminal')
    expect(() => cinematicOutputSampleId(24, 816)).toThrow(/half-open/)
    expect(() => cinematicOutputSampleId(60, 2040)).toThrow(/half-open/)
    expect(() => cinematicOutputSampleId(24, -1)).toThrow(/half-open/)
    expect(() => cinematicOutputSampleId(24, 1.5)).toThrow(/half-open/)

    const fixture = createCinematicFixture()
    expect(fixture.outputClocks.map((c) => [c.fps, c.sampleCount, c.terminalFrameAtRate]))
      .toEqual([[24, 816, 816], [60, 2040, 2040]])
    expect(fixture.outputClocks[0].lastSampleId).toBe('cin-sample-00815@24fps')
  })

  it('maps samples to beats on both sides of boundaries at both rates', () => {
    expect(cinematicBeatForOutputSample(24, 71).id).toBe('beat-01')
    expect(cinematicBeatForOutputSample(24, 72).id).toBe('beat-02')
    expect(cinematicBeatForOutputSample(60, 179).id).toBe('beat-01')
    expect(cinematicBeatForOutputSample(60, 180).id).toBe('beat-02')
    expect(cinematicBeatForOutputSample(24, 239).id).toBe('beat-03')
    expect(cinematicBeatForOutputSample(24, 240).id).toBe('beat-04')
    expect(cinematicBeatForOutputSample(60, 2039).id).toBe('beat-09')
    expect(() => cinematicBeatForOutputSample(24, 816)).toThrow(/half-open/)
  })
})

describe('cinematic I0 legacy clip', () => {
  it('keys the craft over 816 frames with beat markers and seek parity', () => {
    const fixture = createCinematicFixture()
    expect(fixture.clip.id).toBe('cinematic-i0-flight')
    expect(fixture.clip.endFrame).toBe(816)
    expect(fixture.clip.loop).toBe(false)
    expect(fixture.clip.markers?.map((m) => m.frame))
      .toEqual(fixture.storyboard.map((b) => b.startFrame24))
    const tracks = resolveClipTracks(fixture.document, fixture.clip)
    const at = (frame: number) => sampleClipPose(tracks, frame).get('grp-craft')

    expect(at(0)?.position).toEqual({ x: 62, y: 36, z: 168 })
    // Terminal pose at 34 s is the authored end key, sampled independently
    // of the 816th emitted output sample (index 815 at 24 fps).
    expect(at(816)?.position).toEqual({ x: 14, y: 44, z: 214 })
    expect(at(744)?.position).toEqual({ x: 8, y: 38, z: 152 })
    // Sequential vs random-seek order agree (pure sampler, absolute frame).
    const frames = [816, 0, 360, 72, 528, 816, 1]
    const firstPass = frames.map((frame) => at(frame)?.position)
    const secondPass = [...frames].reverse().map((frame) => at(frame)?.position).reverse()
    expect(secondPass).toEqual(firstPass)
    const mid = at(780)
    expect(mid?.position.x).toBeGreaterThan(8)
    expect(mid?.position.x).toBeLessThan(14)
  })
})

describe('cinematic I0 recorded baselines', () => {
  it('records legacy defaults from the shared constants', () => {
    const fixture = createCinematicFixture()
    expect(fixture.legacyDefaults.animationFps).toBe(ANIMATION_FPS)
    expect(ANIMATION_FPS).toBe(24)
    expect(fixture.legacyDefaults.documentVersion).toBe(DOCUMENT_VERSION)
    expect(fixture.legacyDefaults.texturePageSize).toEqual(DEFAULT_TEXTURE_PAGE_SIZE)
    expect(fixture.legacyDefaults.presentationAbsentMeans).toMatchObject({
      background: 'transparent',
      ditheredLighting: true,
      antialias: true,
      outlines: false,
      glow: false,
    })
  })

  it('records host declarations, budgets, static costs, and unsupported behavior', () => {
    const fixture = createCinematicFixture()
    expect(fixture.hostVersions).toBe(CINEMATIC_FIXTURE_HOST_VERSIONS)
    expect(CINEMATIC_FIXTURE_HOST_VERSIONS.packageVersion).toBe('0.1.0')
    expect(CINEMATIC_FIXTURE_HOST_VERSIONS.animationFps).toBe(24)

    expect(fixture.performanceBudgets).toBe(CINEMATIC_PERFORMANCE_BUDGETS)
    expect(CINEMATIC_PERFORMANCE_BUDGETS.measured).toBeNull()
    expect(CINEMATIC_PERFORMANCE_BUDGETS.status).toBe('budget-only-unverified-in-i0')
    expect(CINEMATIC_PERFORMANCE_BUDGETS.resolution).toEqual({ width: 1280, height: 720 })
    expect(CINEMATIC_PERFORMANCE_BUDGETS.frameTimeMs.medianTarget).toBe(16.7)

    const costs = countCinematicStaticCosts(fixture.document)
    expect(fixture.staticCosts).toEqual(costs)
    expect(costs.partCount).toBeLessThanOrEqual(CINEMATIC_PERFORMANCE_BUDGETS.geometryCaps.maxParts)
    expect(costs.triangleCount).toBeLessThanOrEqual(CINEMATIC_PERFORMANCE_BUDGETS.geometryCaps.maxTriangles)
    expect(costs.textureCount).toBe(1)
    expect(costs.textureBytes).toBe(1024)
    expect(costs.vertexCount).toBeGreaterThan(0)
    // Material catalog: 18 records before 7.6, shared relay record replaced
    // by nine per-relay records -> 26 in both variants (lamps differ, the
    // catalog does not; see the relay test above).
    expect(costs.materialCount).toBe(26)
    const plainCosts = createCinematicFixture({ variant: 'plain' }).staticCosts
    expect(plainCosts.materialCount).toBe(26)
    expect(plainCosts.partCount).toBe(costs.partCount - 46)
    expect(plainCosts.textureCount).toBe(0)

    const unsupportedIds = CINEMATIC_UNSUPPORTED_BEHAVIORS.map((entry) => entry.id)
    for (const id of [
      'unsupported-material-property-tracks',
      'unsupported-parented-spotlight',
      'unsupported-fog-and-volumetrics',
      'unsupported-60fps-authored-clip',
      'unsupported-measured-evidence',
      'unsupported-engine-delivery',
    ]) {
      expect(unsupportedIds).toContain(id)
    }
    for (const entry of CINEMATIC_UNSUPPORTED_BEHAVIORS) {
      expect(entry.blockedBy).toMatch(/^lowpoly-modler-5pss\./)
      expect(entry.behavior.length).toBeGreaterThan(0)
      expect(entry.reason.length).toBeGreaterThan(0)
    }
  })
})
