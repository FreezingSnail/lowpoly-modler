import { describe, expect, it } from 'vitest'
import type { AnimationClip } from '../editor/animationTypes'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type NamedCameraRecord,
  type ProjectDocument,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { captureSharedRig } from '../editor/sharedRig'
import { summarizeNativeOnlyLightingEffects } from './lightingLimitations'
import {
  assertCinematicDeliveryReady,
  canonicalCinematicJson,
  cinematicPlanFingerprint,
  cinematicSourceFingerprint,
  CinematicDeliveryBlockedError,
  planCinematicDelivery,
  PLAIN_IMPORT_PROFILE,
  PORTABLE_GLB_PROFILE,
  PROPOSED_GODOT_CINEMATIC_PROFILE,
  type CinematicDeliveryPlan,
} from './cinematicDeliveryManifest'

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }

function boxPart(id: string, name: string, parentGroupId: string | null = null): ProjectDocument['parts'][number] {
  return createPart({ id, name, parentGroupId, mesh: createBoxMesh({ idPrefix: id }), transform: createIdentityTransform() })
}

function camera(id: string, name: string, overrides: Partial<NamedCameraRecord> = {}): NamedCameraRecord {
  return {
    id,
    name,
    position: { x: 0, y: 1, z: 8 },
    target: { x: 0, y: 0.5, z: 0 },
    up: { x: 0, y: 1, z: 0 },
    projection: 'perspective',
    fovDegrees: 45,
    ...overrides,
  }
}

function trackClip(overrides: Partial<AnimationClip> = {}): AnimationClip {
  return {
    id: 'clip-main',
    name: 'Main',
    endFrame: 48,
    loop: false,
    tracks: [
      {
        nodeId: 'part-body',
        keys: [
          { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { ...IDENTITY } },
          { frame: 48, position: { x: 2, y: 0, z: 0 }, rotation: { ...IDENTITY } },
        ],
      },
    ],
    ...overrides,
  }
}

function baseDocument(overrides: Partial<ProjectDocument> = {}): ProjectDocument {
  return createProject({
    id: 'project-cine',
    name: 'Cine fixture',
    parts: [boxPart('part-body', 'Body')],
    materials: [{ id: 'mat-body', name: 'BodyPaint', color: [200, 120, 60, 255] }],
    clips: [trackClip()],
    ...overrides,
  })
}

function feature(plan: CinematicDeliveryPlan, id: string) {
  return plan.features.find((f) => f.feature === id)
}

describe('cinematic delivery manifest (D1)', () => {
  it('legacy document plans exact with no losses and never mutates the source', () => {
    const document = baseDocument()
    const before = canonicalCinematicJson(document)
    const plan = planCinematicDelivery({ document, profile: PORTABLE_GLB_PROFILE })
    expect(plan.schemaVersion).toBe(1)
    expect(plan.kind).toBe('cinematic-delivery-plan')
    expect(plan.ok).toBe(true)
    expect(plan.readyToWrite).toBe(true)
    expect(plan.status).toBe('ready')
    expect(plan.legacy.legacyExportsUnchanged).toBe(true)
    expect(feature(plan, 'model-geometry')).toMatchObject({ result: 'exact', emission: 'available', sourceIds: ['part-body'] })
    expect(feature(plan, 'named-materials-and-textures')).toMatchObject({ result: 'exact', sourceIds: ['mat-body'] })
    expect(feature(plan, 'rigid-trs-animation')).toMatchObject({ result: 'exact', sourceIds: ['clip-main'] })
    expect(feature(plan, 'dithered-lighting')).toBeUndefined()
    expect(plan.losses).toEqual([])
    expect(plan.header.conventions.sourceFrameRate).toEqual({ numerator: 24, denominator: 1 })
    expect(plan.header.conventions.source.axes).toContain('+Y up')
    expect(plan.header.conventions.export.axes).toContain('glTF')
    expect(plan.header.conventions.timeRoundingRule).toContain('half-open')
    expect(plan.evidence.playbackVerified).toBe(false)
    expect(canonicalCinematicJson(document)).toBe(before)
    // Stable source-to-export node map, sorted by source id.
    expect(plan.assets.nodes).toEqual([
      expect.objectContaining({ sourceId: 'part-body', sourceKind: 'part', runtimeName: 'Body', exportPath: 'Body' }),
    ])
    expect(plan.artifacts.map((a) => a.destination)).toContain('models/model.glb')
    expect(plan.artifacts.map((a) => a.destination)).toContain('cinematic-manifest.json')
  })

  it('repeated plans agree exactly (editor/MCP parity witness) incl. cloned and JSON-round-tripped inputs', () => {
    const document = baseDocument({
      presentation: { ditheredLighting: true, pointLights: [{ id: 'burst', color: [255, 180, 90], position: { x: 2, y: 1, z: 0 }, intensity: 3, range: 6 }] },
    })
    const request = { document, profile: PROPOSED_GODOT_CINEMATIC_PROFILE }
    const first = planCinematicDelivery(request)
    const second = planCinematicDelivery(request)
    expect(second).toEqual(first)
    expect(cinematicPlanFingerprint(second)).toBe(first.evidence.planFingerprint)
    expect(first.evidence.planFingerprint).toMatch(/^[0-9a-f]{64}$/)

    const cloned = planCinematicDelivery({ document: structuredClone(document), profile: PROPOSED_GODOT_CINEMATIC_PROFILE })
    expect(cloned).toEqual(first)

    // Simulate the MCP/host path: request data arrives as plain JSON.
    const wire = JSON.parse(JSON.stringify({ profile: PROPOSED_GODOT_CINEMATIC_PROFILE })) as typeof request
    const viaWire = planCinematicDelivery({ document, profile: wire.profile })
    expect(viaWire).toEqual(first)

    // Plan itself is plain JSON data.
    expect(JSON.parse(JSON.stringify(first))).toEqual(JSON.parse(JSON.stringify(second)))
  })

  it('pinned source fingerprint matches, and a stale pin blocks before writes', () => {
    const document = baseDocument()
    const pin = cinematicSourceFingerprint(document)
    const ok = planCinematicDelivery({ document, profile: PORTABLE_GLB_PROFILE, sourceFingerprint: pin })
    expect(ok.header.source.fingerprintMatches).toBe(true)
    expect(ok.ok).toBe(true)

    const stale = planCinematicDelivery({ document, profile: PORTABLE_GLB_PROFILE, sourceFingerprint: '0'.repeat(64) })
    expect(stale.ok).toBe(false)
    expect(stale.readyToWrite).toBe(false)
    expect(stale.status).toBe('blocked')
    expect(stale.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'source-fingerprint-mismatch', severity: 'error' }),
    ]))
    expect(() => assertCinematicDeliveryReady(stale)).toThrow(CinematicDeliveryBlockedError)
  })

  it('resolves a named sequence by unique name with stable event/cut ids, source ticks and retimed output', () => {
    const clip = trackClip({
      id: 'clip-sequence',
      name: 'Sequence',
      endFrame: 192,
      loop: true,
      cameraCuts: [
        { frame: 0, cameraId: 'camera-wide' },
        { frame: 48, cameraId: 'camera-escort' },
      ],
      markers: [
        { id: 'm-hit', name: 'hit', frame: 48 },
        { id: 'm-end', name: 'end hold', frame: 192 },
      ],
    })
    const document = baseDocument({
      cameras: [camera('camera-wide', 'Wide'), camera('camera-escort', 'Escort')],
      clips: [clip],
    })
    const plan = planCinematicDelivery({
      document,
      profile: { ...PORTABLE_GLB_PROFILE, outputFrameRate: { numerator: 60, denominator: 1 } },
      sequence: { clipName: 'Sequence' },
    })
    expect(plan.ok).toBe(true)
    expect(plan.sequence).toMatchObject({ clipId: 'clip-sequence', clipName: 'Sequence', endFrame: 192, loop: true })
    expect(plan.sequence?.duration).toEqual({ sourceFrame: 192, sourceSeconds: 8, outputFrame: 480, outputSeconds: 8 })
    expect(plan.events).toEqual([
      expect.objectContaining({
        eventId: 'clip-sequence:m-hit',
        sourceId: 'm-hit',
        spanEndFrameExclusive: 192,
        terminalHold: false,
        time: { sourceFrame: 48, sourceSeconds: 2, outputFrame: 120, outputSeconds: 2 },
      }),
      expect.objectContaining({
        eventId: 'clip-sequence:m-end',
        terminalHold: true,
        spanEndFrameExclusive: 192,
      }),
    ])
    expect(plan.cuts).toEqual([
      expect.objectContaining({ cutId: 'clip-sequence:cut:0', cameraId: 'camera-wide' }),
      expect.objectContaining({ cutId: 'clip-sequence:cut:48', cameraId: 'camera-escort', time: expect.objectContaining({ outputFrame: 120 }) }),
    ])
    expect(feature(plan, 'timeline-markers')).toMatchObject({ result: 'sidecar', emission: 'planned' })
    expect(feature(plan, 'camera-cuts')).toMatchObject({ result: 'sidecar' })
    expect(plan.artifacts.map((a) => a.destination)).toEqual(expect.arrayContaining([
      'cinematic/events.json',
      'cinematic/camera-cuts.json',
    ]))
  })

  it('ambiguous sequence names and unknown sequence ids block the plan (no throw)', () => {
    const document = baseDocument({
      clips: [trackClip({ id: 'clip-a', name: 'Dup' }), trackClip({ id: 'clip-b', name: 'Dup' })],
    })
    const ambiguous = planCinematicDelivery({ document, profile: PORTABLE_GLB_PROFILE, sequence: { clipName: 'Dup' } })
    expect(ambiguous.ok).toBe(false)
    expect(ambiguous.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'ambiguous-sequence', severity: 'error' }),
    ]))
    const unknown = planCinematicDelivery({ document, profile: PORTABLE_GLB_PROFILE, sequence: { clipId: 'clip-nope' } })
    expect(unknown.ok).toBe(false)
    expect(unknown.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'unknown-sequence' }),
    ]))
  })

  it('invalid camera cuts are reported as blocked issues, not thrown past the planner', () => {
    const document = baseDocument({
      cameras: [camera('camera-wide', 'Wide')],
      clips: [trackClip({ cameraCuts: [{ frame: 4, cameraId: 'camera-wide' }] })],
    })
    const plan = planCinematicDelivery({ document, profile: PORTABLE_GLB_PROFILE, sequence: { clipId: 'clip-main' } })
    expect(plan.ok).toBe(false)
    expect(plan.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'invalid-camera-cuts', severity: 'error', clipId: 'clip-main' }),
    ]))
  })

  function rigDocument(): ProjectDocument {
    const root = createGroup({ id: 'g-root', name: 'Rig', transform: createIdentityTransform() })
    const arm = createGroup({ id: 'g-arm', name: 'Arm', parentGroupId: 'g-root', transform: createIdentityTransform() })
    const key = (frame: number) => ({ frame, position: { x: 0, y: 0, z: 0 }, rotation: { ...IDENTITY } })
    const built = createProject({
      id: 'project-rig',
      name: 'Rig fixture',
      groups: [root, arm],
      parts: [
        boxPart('part-armmesh', 'Arm Mesh', 'g-arm'),
        boxPart('part-loose', 'Loose Panel', 'g-root'),
      ],
      clips: [
        {
          id: 'clip-drive', name: 'Drive', endFrame: 24, loop: false,
          tracks: [{ nodeId: 'g-arm', keys: [key(0), key(24)] }],
        },
        {
          id: 'clip-loose', name: 'Loose', endFrame: 24, loop: false,
          tracks: [{ nodeId: 'part-loose', keys: [key(0), key(24)] }],
        },
        { id: 'clip-empty', name: 'Empty', endFrame: 24, loop: false, tracks: [] },
      ],
    })
    return captureSharedRig(built, 'g-root', 'rig')
  }

  it('mixed clip library: eligible clips enter the library, selected ineligible clips fail loudly', () => {
    const document = rigDocument()

    const eligible = planCinematicDelivery({
      document,
      profile: PORTABLE_GLB_PROFILE,
      libraryClipIds: ['clip-drive'],
    })
    expect(eligible.ok).toBe(true)
    expect(feature(eligible, 'animation-library')).toMatchObject({ result: 'exact', required: true, sourceIds: ['clip-drive'] })
    expect(eligible.artifacts).toEqual(expect.arrayContaining([
      expect.objectContaining({ artifactId: 'library', kind: 'animation-library', destination: 'animations/library.glb', clipIds: ['clip-drive'] }),
    ]))
    const byId = new Map(eligible.clips.map((c) => [c.clipId, c]))
    expect(byId.get('clip-drive')).toMatchObject({ disposition: 'bundled+library', selectedForLibrary: true })
    expect(byId.get('clip-drive')?.library.eligible).toBe(true)
    expect(byId.get('clip-loose')).toMatchObject({ disposition: 'bundled', selectedForLibrary: false })
    expect(byId.get('clip-loose')?.library).toMatchObject({ eligible: false, reason: 'unregistered-target', nodeId: 'part-loose' })
    expect(byId.get('clip-empty')).toMatchObject({ disposition: 'omitted-empty', runtimeName: null })
    expect(eligible.losses).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'clip-omitted', clipId: 'clip-empty' }),
    ]))
    // Shared-rig controls resolve through the stable carrier paths.
    expect(eligible.assets.nodes.find((n) => n.sourceId === 'g-arm')?.exportPath).toBe('rig_Rig/rig_Pivot/rig_Contents/arm_Pivot')

    const mixed = planCinematicDelivery({
      document,
      profile: PORTABLE_GLB_PROFILE,
      libraryClipIds: ['clip-drive', 'clip-loose'],
    })
    expect(mixed.ok).toBe(false)
    expect(mixed.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'ineligible-library-clip', severity: 'error', clipId: 'clip-loose', nodeId: 'part-loose' }),
    ]))
    expect(mixed.losses).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'ineligible-library-clip', clipId: 'clip-loose' }),
    ]))
    expect(() => assertCinematicDeliveryReady(mixed)).toThrow(/clip-loose|ineligible/i)
  })

  it('animation library without a shared rig is refused per clip (sharedRigExport parity)', () => {
    const plan = planCinematicDelivery({
      document: baseDocument(),
      profile: PORTABLE_GLB_PROFILE,
      libraryClipIds: ['clip-main'],
    })
    expect(plan.ok).toBe(false)
    expect(plan.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'ineligible-library-clip', clipId: 'clip-main' }),
    ]))
    expect(plan.clips[0].library).toMatchObject({ eligible: false, reason: 'shared-rig-required' })
  })

  it('unsupported dither: optional omission is previewed with the verbatim lighting limitation; required dither blocks before writes', () => {
    const document = baseDocument({
      presentation: {
        ditheredLighting: true,
        grain: { cellPx: 2, strength: 0.65, bands: 4 },
        glow: true,
      },
    })
    const limitations = summarizeNativeOnlyLightingEffects(document)

    const optional = planCinematicDelivery({ document, profile: PLAIN_IMPORT_PROFILE })
    expect(optional.ok).toBe(true)
    expect(optional.status).toBe('ready-with-losses')
    expect(feature(optional, 'dithered-lighting')).toMatchObject({ result: 'omitted', required: false })
    expect(feature(optional, 'dithered-lighting')?.lightingLimitation).toBe(limitations[0])
    expect(feature(optional, 'dithered-lighting')?.lightingLimitation).toContain('Dithered lighting')
    expect(feature(optional, 'grain-profile')?.result).toBe('omitted')
    expect(feature(optional, 'grain-profile')?.lightingLimitation).toBe(limitations[1])
    expect(feature(optional, 'glow-post-pass')?.result).toBe('omitted')
    expect(optional.losses.map((l) => l.feature)).toEqual(expect.arrayContaining(['dithered-lighting', 'grain-profile', 'glow-post-pass']))

    const required = planCinematicDelivery({ document, profile: PLAIN_IMPORT_PROFILE, requiredFeatures: ['dithered-lighting'] })
    expect(required.ok).toBe(false)
    expect(required.readyToWrite).toBe(false)
    expect(feature(required, 'dithered-lighting')).toMatchObject({ result: 'error', required: true })
    let written = false
    expect(() => {
      assertCinematicDeliveryReady(required)
      written = true
    }).toThrow(CinematicDeliveryBlockedError)
    expect(written).toBe(false)

    // The proposed cinematic profile carries dither/grain/glow as sidecar data instead.
    const sidecar = planCinematicDelivery({ document, profile: PROPOSED_GODOT_CINEMATIC_PROFILE })
    expect(feature(sidecar, 'dithered-lighting')?.result).toBe('sidecar')
    expect(feature(sidecar, 'grain-profile')?.result).toBe('sidecar')
    expect(sidecar.artifacts.map((a) => a.destination)).toContain('cinematic/lighting.json')
    expect(sidecar.header.profileEvidenceStatus).toBe('unverified')
  })

  it('dynamic lights and fog: point/spot/fog sidecar under the proposed profile; area lights never silently become points', () => {
    const document = baseDocument({
      presentation: {
        ambient: { color: [255, 180, 90], intensity: 0.4 },
        pointLights: [{ id: 'burst', color: [255, 180, 90], position: { x: 2, y: 1, z: 0 }, intensity: 3, range: 6 }],
      },
    })
    const declared = [
      { id: 'spot-main', feature: 'spot-lights' as const, required: true },
      { id: 'fog-bank', feature: 'fog' as const },
      { id: 'area-soft', feature: 'area-lights' as const },
    ]
    const plan = planCinematicDelivery({ document, profile: PROPOSED_GODOT_CINEMATIC_PROFILE, declaredEffects: declared })
    expect(plan.ok).toBe(true)
    expect(feature(plan, 'point-lights')).toMatchObject({ result: 'sidecar', sourceIds: ['burst'] })
    expect(feature(plan, 'point-lights')?.lightingLimitation).toContain('burst')
    expect(feature(plan, 'spot-lights')).toMatchObject({ result: 'sidecar', required: true, sourceIds: ['spot-main'] })
    expect(feature(plan, 'fog')).toMatchObject({ result: 'sidecar', sourceIds: ['fog-bank'], emission: 'planned' })
    expect(feature(plan, 'ambient-light')?.result).toBe('sidecar')
    expect(feature(plan, 'area-lights')).toMatchObject({ result: 'omitted', required: false })
    expect(plan.losses).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'feature-omitted', feature: 'area-lights' }),
    ]))
    expect(plan.artifacts.map((a) => a.destination)).toEqual(expect.arrayContaining([
      'cinematic/lighting.json',
      'cinematic/atmosphere.json',
    ]))

    const areaRequired = planCinematicDelivery({
      document,
      profile: PROPOSED_GODOT_CINEMATIC_PROFILE,
      declaredEffects: [...declared, { id: 'area-soft', feature: 'area-lights' as const, required: true }],
    })
    expect(areaRequired.ok).toBe(false)
    expect(feature(areaRequired, 'area-lights')).toMatchObject({ result: 'error', required: true })

    const fogRequiredPlain = planCinematicDelivery({ document, profile: PLAIN_IMPORT_PROFILE, declaredEffects: declared })
    expect(fogRequiredPlain.ok).toBe(false)
    expect(feature(fogRequiredPlain, 'fog')).toMatchObject({ result: 'omitted' })
    expect(feature(fogRequiredPlain, 'spot-lights')).toMatchObject({ result: 'error', required: true })
  })

  it('typed document lights (R01 records) inventory as point/spot/area features', () => {
    const spot = { id: 'spot-typed', kind: 'spot', enabled: true }
    const area = { id: 'rect-typed', kind: 'rectangular', enabled: true }
    const off = { id: 'point-off', kind: 'point', enabled: false }
    const document = { ...baseDocument(), lights: [spot, area, off] } as unknown as ProjectDocument
    const plan = planCinematicDelivery({ document, profile: PROPOSED_GODOT_CINEMATIC_PROFILE })
    expect(feature(plan, 'spot-lights')).toMatchObject({ result: 'sidecar', sourceIds: ['spot-typed'] })
    expect(feature(plan, 'area-lights')).toMatchObject({ result: 'omitted', sourceIds: ['rect-typed'] })
    expect(feature(plan, 'point-lights')).toBeUndefined()
  })

  it('rigid consolidation: exact on rigid portable plans, hard error when combined with a skeletal profile', () => {
    const rigid = planCinematicDelivery({ document: baseDocument(), profile: PORTABLE_GLB_PROFILE, consolidateRigid: true })
    expect(feature(rigid, 'rigid-consolidation')).toMatchObject({ result: 'exact', emission: 'available' })

    const skeletalConsolidated = planCinematicDelivery({
      document: baseDocument(),
      profile: PORTABLE_GLB_PROFILE,
      modelProfile: 'skeletal',
      consolidateRigid: true,
    })
    expect(skeletalConsolidated.ok).toBe(false)
    expect(skeletalConsolidated.issues.map((i) => i.code)).toEqual(expect.arrayContaining([
      'consolidation-skeletal',
      'mixed-export-profile',
    ]))
  })

  it('requested LOD is visibly excluded until qualified (D4), and blocks only when required', () => {
    const optional = planCinematicDelivery({ document: baseDocument(), profile: PORTABLE_GLB_PROFILE, includeLod: true })
    expect(optional.ok).toBe(true)
    expect(feature(optional, 'lod-variant')?.result).toBe('omitted')
    expect(optional.losses).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'lod-excluded', feature: 'lod-variant' }),
    ]))
    const required = planCinematicDelivery({
      document: baseDocument(),
      profile: PORTABLE_GLB_PROFILE,
      includeLod: true,
      requiredFeatures: ['lod-variant'],
    })
    expect(required.ok).toBe(false)
    expect(feature(required, 'lod-variant')?.result).toBe('error')
  })

  it('required-but-absent features warn without blocking; tested profiles need evidence', () => {
    const plan = planCinematicDelivery({
      document: baseDocument(),
      profile: PORTABLE_GLB_PROFILE,
      requiredFeatures: ['fog'],
    })
    expect(plan.ok).toBe(true)
    expect(feature(plan, 'fog')).toBeUndefined()
    expect(plan.issues).toEqual([
      expect.objectContaining({ code: 'required-feature-absent', severity: 'warning', feature: 'fog' }),
    ])

    const claimed = planCinematicDelivery({
      document: baseDocument(),
      profile: { ...PORTABLE_GLB_PROFILE, evidenceStatus: 'tested' },
    })
    expect(claimed.ok).toBe(false)
    expect(claimed.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'untested-profile-claim' }),
    ]))
  })

  it('duplicate node/clip/marker ids in the source block the stable map', () => {
    const document = baseDocument({
      parts: [boxPart('part-body', 'Body'), boxPart('part-body', 'Body Again')],
      clips: [
        trackClip({
          id: 'clip-dup',
          markers: [
            { id: 'm1', name: 'a', frame: 0 },
            { id: 'm1', name: 'b', frame: 10 },
          ],
        }),
        trackClip({ id: 'clip-dup', name: 'Other' }),
      ],
    })
    const plan = planCinematicDelivery({ document, profile: PORTABLE_GLB_PROFILE })
    expect(plan.ok).toBe(false)
    expect(plan.issues.map((i) => i.code)).toEqual(expect.arrayContaining([
      'duplicate-node-id',
      'duplicate-clip-id',
      'duplicate-marker-id',
    ]))
  })
})
