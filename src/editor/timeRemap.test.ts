import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  validateProjectDocument,
  type ProjectDocument,
  type Quaternion,
} from './document'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { createBezierPathRecord } from './bezierRoutes'
import { createLiveEditorApi } from '../scripting/liveEditorApi'
import type { AnimationClip, CameraPoseKey, PoseKey } from './animationTypes'
import { planTimeRemap as planFromAnimationEdits } from './animationEdits'
import { EditorSession } from './session'
import {
  applyTimeRemap,
  applyTimeRemapPlan,
  applyTimeRemapToClip,
  BEZIER_ROUTE_TIME_OWNER_KIND,
  BUILT_IN_TIME_OWNERS,
  CAMERA_RIG_TIME_OWNER_KIND,
  clipContentDigest,
  createTimeOwnerRegistry,
  documentOwnerDigest,
  enumerateDocumentTimeLanes,
  enumerateTimeLanes,
  PATH_CONSTRAINT_TIME_OWNER_KIND,
  planDocumentTimeRemap,
  planTimeRemap,
  timeRemapEdit,
  TIME_OWNER_REGISTRY,
  type TimeLaneSpec,
  type TimeOwnerRemapper,
  type TimeRemapOperation,
} from './timeRemap'

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }

function poseKey(frame: number): PoseKey {
  return { frame, position: { x: frame, y: 0, z: 0 }, rotation: { ...IDENTITY } }
}

function cameraKey(frame: number, overrides: Partial<CameraPoseKey> = {}): CameraPoseKey {
  return {
    frame,
    eye: { x: 0, y: 1, z: 5 },
    rotation: { ...IDENTITY },
    focus: 5,
    fovDegrees: 50,
    ...overrides,
  }
}

/** A 648-frame legacy (fps omitted = 24) clip carrying every time owner. */
function richClip(overrides: Partial<AnimationClip> = {}): AnimationClip {
  return {
    id: 'clip-remap',
    name: 'Remap',
    endFrame: 648,
    loop: true,
    tracks: [
      {
        nodeId: 'part-door',
        keys: [0, 1, 12, 100, 200, 648].map(poseKey),
      },
    ],
    cameraTracks: [
      {
        cameraId: 'camera-hero',
        keys: [
          cameraKey(0, { hold: 6, easing: 'eased' }),
          cameraKey(100),
          cameraKey(300, { hold: 3 }),
        ],
      },
    ],
    cameraCuts: [
      { frame: 0, cameraId: 'camera-wide' },
      { frame: 100, cameraId: 'camera-hero' },
      { frame: 600, cameraId: 'camera-wide' },
    ],
    markers: [
      { id: 'm-a', name: 'A', frame: 12 },
      { id: 'm-b', name: 'B', frame: 12 },
      { id: 'm-c', name: 'C', frame: 200 },
    ],
    textureKeys: [
      { frame: 12, textureId: 'tex-a', variantId: null },
      { frame: 200, textureId: 'tex-a', variantId: 'tex-a2' },
    ],
    propertyTracks: [
      {
        targetKind: 'node',
        targetId: 'part-door',
        property: 'visible',
        keys: [
          { frame: 0, value: true },
          { frame: 50, value: false },
        ],
      },
      {
        targetKind: 'material',
        targetId: 'mat-eye',
        property: 'emissiveStrength',
        keys: [
          { frame: 10, value: 0 },
          { frame: 200, value: 2 },
        ],
      },
    ],
    ...overrides,
  }
}

function poseFrames(clip: AnimationClip, nodeId = 'part-door'): number[] {
  return clip.tracks.find((track) => track.nodeId === nodeId)?.keys.map((k) => k.frame) ?? []
}

function remapDocument(locked = false): ProjectDocument {
  const root = createGroup({ id: 'group-root', name: 'Root' })
  const door = createPart({
    id: 'part-door',
    name: 'Door',
    parentGroupId: root.id,
    transform: createIdentityTransform(),
  })
  return createProject({
    groups: [root],
    parts: [door],
    cameras: [
      {
        id: 'camera-wide',
        name: 'Wide',
        position: { x: 0, y: 1, z: 10 },
        target: { x: 0, y: 0, z: 0 },
        projection: 'perspective',
        fovDegrees: 50,
      },
      {
        id: 'camera-hero',
        name: 'Hero',
        position: { x: 0, y: 1, z: 5 },
        target: { x: 0, y: 0, z: 0 },
        projection: 'perspective',
        fovDegrees: 50,
        ...(locked ? { locked: true } : {}),
      },
    ],
    clips: [
      {
        id: 'clip-remap',
        name: 'Remap',
        endFrame: 100,
        loop: false,
        tracks: [{ nodeId: 'part-door', keys: [0, 50, 100].map(poseKey) }],
        cameraTracks: [{ cameraId: 'camera-hero', keys: [cameraKey(0), cameraKey(50)] }],
      },
    ],
  })
}

describe('time owner enumeration and registry (M04)', () => {
  it('enumerates every registered owner lane of a rich clip', () => {
    const { lanes, unregistered } = enumerateTimeLanes(richClip())
    expect(unregistered).toEqual([])
    expect(lanes.map((lane) => lane.laneId)).toEqual([
      'clip-clock',
      'pose:part-door',
      'camera:camera-hero',
      'camera-cuts',
      'marker:m-a',
      'marker:m-b',
      'marker:m-c',
      'texture:tex-a',
      'property:node:part-door:visible',
      'property:material:mat-eye:emissiveStrength',
    ])
    const camera = lanes.find((lane) => lane.laneId === 'camera:camera-hero')!
    expect(camera.holds).toEqual([
      { keyFrame: 0, hold: 6 },
      { keyFrame: 300, hold: 3 },
    ])
    expect(enumerateTimeLanes({ id: 'c', name: 'C', endFrame: 24, loop: false, tracks: [] }).lanes.map((l) => l.laneId)).toEqual([
      'clip-clock',
    ])
  })

  it('refuses a populated owner with no registered remapper, naming the kind', () => {
    const registry = new Map(TIME_OWNER_REGISTRY)
    registry.delete('property-track')
    const clip = richClip()
    const enumerated = enumerateTimeLanes(clip, registry)
    expect(enumerated.unregistered).toEqual([
      {
        ownerKind: 'property-track',
        laneIds: [
          'property:node:part-door:visible',
          'property:material:mat-eye:emissiveStrength',
        ],
      },
    ])
    const plan = planTimeRemap(clip, { kind: 'convert-fps', targetFps: 60 }, { registry })
    expect(plan.ok).toBe(false)
    expect(plan.nextClip).toBeNull()
    expect(plan.errors).toContainEqual(
      expect.objectContaining({ code: 'unregistered-time-owner', ownerKind: 'property-track' }),
    )
    // The same registry is fine once the clip carries no property lanes.
    const bare = richClip({ propertyTracks: undefined })
    expect(planTimeRemap(bare, { kind: 'convert-fps', targetFps: 60 }, { registry }).ok).toBe(true)
  })

  it('registers a later owner against the same contract and rejects duplicates', () => {
    interface NoteClip extends AnimationClip {
      notes?: { id: string; frame: number }[]
    }
    const notesRemapper: TimeOwnerRemapper = {
      kind: 'clip-note',
      lanes: (clip) =>
        ((clip as NoteClip).notes ?? []).map(
          (note): TimeLaneSpec => ({
            laneId: `note:${note.id}`,
            ownerKind: 'clip-note',
            distinctFrames: false,
            targetId: note.id,
            frames: [note.frame],
          }),
        ),
      applyLane: (clip, lane, mapped) => ({
        ...(clip as NoteClip),
        notes: ((clip as NoteClip).notes ?? []).map((note) =>
          note.id !== lane.targetId ? note : { ...note, frame: mapped.get(note.frame) ?? note.frame },
        ),
      }),
    }
    const registry = createTimeOwnerRegistry([notesRemapper])
    expect(() => createTimeOwnerRegistry([notesRemapper], registry)).toThrow(/Duplicate/)
    const clip = {
      ...richClip({ tracks: [], cameraTracks: undefined, cameraCuts: undefined, markers: undefined, textureKeys: undefined, propertyTracks: undefined, endFrame: 100 }),
      notes: [{ id: 'n1', frame: 60 }],
    } as NoteClip
    const next = applyTimeRemapToClip(
      clip,
      { kind: 'insert-gap', atFrame: 30, durationFrames: 10 },
      { registry },
    ) as NoteClip
    expect(next.notes).toEqual([{ id: 'n1', frame: 70 }])
    expect(next.endFrame).toBe(110)
  })

  it('is re-exported from animationEdits as one import site', () => {
    expect(planFromAnimationEdits).toBe(planTimeRemap)
  })
})

describe('duration-preserving FPS conversion (M04)', () => {
  it('converts 648 @24 to 1620 @60 at exactly 27s, moving every owner', () => {
    const clip = richClip()
    const plan = planTimeRemap(clip, { kind: 'convert-fps', targetFps: 60 })
    expect(plan.ok).toBe(true)
    expect(plan.errors).toEqual([])
    expect(plan.before).toEqual({ fps: 24, endFrame: 648, durationSeconds: { numerator: 27, denominator: 1 }, loop: true })
    expect(plan.after).toEqual({ fps: 60, endFrame: 1620, durationSeconds: { numerator: 27, denominator: 1 }, loop: true })
    expect(plan.counts).toMatchObject({
      keysInScope: 21,
      movedKeys: 17,
      unchangedKeys: 4,
      holdsInScope: 2,
      holdsChanged: 2,
      collisions: 0,
    })

    const next = plan.nextClip!
    expect(next.fps).toBe(60)
    expect(next.endFrame).toBe(1620)
    expect(next.loop).toBe(true)
    // Pose frames: 1 lands exactly halfway (2.5) and ties up to 3.
    expect(poseFrames(next)).toEqual([0, 3, 30, 250, 500, 1620])
    // Camera keys and both ends of holds (6 -> 15 exact; 3 -> 7.5 exact, rounds to 8).
    expect(next.cameraTracks?.[0].keys.map((k) => [k.frame, k.hold])).toEqual([
      [0, 15],
      [250, undefined],
      [750, 8],
    ])
    expect(next.cameraCuts?.map((c) => c.frame)).toEqual([0, 250, 1500])
    expect(next.markers?.map((m) => [m.id, m.frame])).toEqual([
      ['m-a', 30],
      ['m-b', 30],
      ['m-c', 500],
    ])
    expect(next.textureKeys?.map((k) => k.frame)).toEqual([30, 500])
    expect(next.propertyTracks?.map((lane) => lane.keys.map((k) => k.frame))).toEqual([
      [0, 125],
      [25, 500],
    ])

    // Fractional rounding is surfaced with exact rationals, never hidden.
    const halfway = plan.warnings.find(
      (w) => w.code === 'rounding-displacement' && w.laneId === 'pose:part-door' && w.sourceFrame === 1,
    )
    expect(halfway).toMatchObject({
      targetFrame: 3,
      exactTargetFrames: { numerator: 5, denominator: 2 },
      displacementFrames: 0.5,
    })
    expect(plan.warnings.some((w) => w.code === 'hold-rounding-displacement' && w.sourceFrame === 300)).toBe(true)
    const lane = plan.lanes.find((l) => l.laneId === 'camera:camera-hero')!
    expect(lane.holds).toContainEqual({
      keyFrame: 300,
      holdBefore: 3,
      exactHoldAfterFrames: { numerator: 15, denominator: 2 },
      holdAfter: 8,
    })
    expect(lane.maxAbsDisplacementFrames).toBe(0.5)
  })

  it('keeps the loop seam: the terminal key maps to the new end, never wraps to zero', () => {
    const next = applyTimeRemapToClip(richClip(), { kind: 'convert-fps', targetFps: 60 })
    const frames = poseFrames(next)
    expect(frames).toHaveLength(6)
    expect(frames[frames.length - 1]).toBe(1620)
    expect(frames.filter((frame) => frame === 0)).toHaveLength(1)
    expect(next.loop).toBe(true)
  })

  it('round-trips sparse 24 -> 60 -> 24 exactly, with rounding warnings surfaced', () => {
    const sparse = [0, 1, 2, 3, 5, 7, 12, 25, 100, 101, 647, 648]
    const clip = richClip({ tracks: [{ nodeId: 'part-door', keys: sparse.map(poseKey) }] })
    const upPlan = planTimeRemap(clip, { kind: 'convert-fps', targetFps: 60 })
    expect(upPlan.ok).toBe(true)
    // The halfway displacements exist and are listed on the way up.
    expect(
      upPlan.warnings.filter((w) => w.code === 'rounding-displacement' && w.laneId === 'pose:part-door').length,
    ).toBeGreaterThan(0)
    const up = applyTimeRemapToClip(clip, { kind: 'convert-fps', targetFps: 60 })
    expect(up.fps).toBe(60)
    expect(poseFrames(up)).toEqual(sparse.map((f) => Math.floor(f * 2.5 + 0.5)))
    const downPlan = planTimeRemap(up, { kind: 'convert-fps', targetFps: 24 })
    expect(downPlan.ok).toBe(true)
    const back = applyTimeRemapToClip(up, { kind: 'convert-fps', targetFps: 24 })
    expect(poseFrames(back)).toEqual(sparse)
    expect(back.endFrame).toBe(648)
    expect(back.fps).toBe(24)
  })

  it('warns when the exact end frame quantizes at the new rate', () => {
    const clip: AnimationClip = {
      id: 'clip-ten',
      name: 'Ten',
      endFrame: 10,
      loop: false,
      tracks: [{ nodeId: 'part-door', keys: [poseKey(10)] }],
    }
    const plan = planTimeRemap(clip, { kind: 'convert-fps', targetFps: 30 })
    expect(plan.ok).toBe(true)
    expect(plan.after).toMatchObject({ fps: 30, endFrame: 13, durationSeconds: { numerator: 13, denominator: 30 } })
    expect(plan.warnings.some((w) => w.code === 'duration-quantization')).toBe(true)
  })

  it('rejects collapsing distinct keys (60 -> 24 downsample) with no merge', () => {
    const clip: AnimationClip = {
      id: 'clip-60',
      name: 'Sixty',
      endFrame: 240,
      fps: 60,
      loop: false,
      tracks: [{ nodeId: 'part-door', keys: [0, 1, 2].map(poseKey) }],
    }
    const before = JSON.stringify(clip)
    const plan = planTimeRemap(clip, { kind: 'convert-fps', targetFps: 24 })
    expect(plan.ok).toBe(false)
    expect(plan.nextClip).toBeNull()
    expect(plan.collisions).toEqual([
      { laneId: 'pose:part-door', ownerKind: 'pose-track', targetFrame: 0, sourceFrames: [0, 1] },
    ])
    expect(() => applyTimeRemapToClip(clip, { kind: 'convert-fps', targetFps: 24 })).toThrow(/key-collision/)
    expect(JSON.stringify(clip)).toBe(before)
  })

  it('treats same-rate conversion as an identity no-op', () => {
    const clip = richClip({ fps: 24 })
    const plan = planTimeRemap(clip, { kind: 'convert-fps', targetFps: 24 })
    expect(plan.ok).toBe(true)
    expect(plan.counts.movedKeys).toBe(0)
    expect(plan.warnings.some((w) => w.code === 'identity-conversion')).toBe(true)
    expect(applyTimeRemapToClip(clip, { kind: 'convert-fps', targetFps: 24 })).toEqual(clip)
    const legacy = richClip()
    const nextLegacy = applyTimeRemapToClip(legacy, { kind: 'convert-fps', targetFps: 24 })
    expect(Object.keys(nextLegacy)).not.toContain('fps')
  })

  it('refuses selected-lane scope for FPS conversion (the clock is global)', () => {
    const plan = planTimeRemap(
      richClip(),
      { kind: 'convert-fps', targetFps: 60 },
      { scope: { kind: 'selected', laneIds: ['pose:part-door'] } },
    )
    expect(plan.ok).toBe(false)
    const refusal = plan.errors.find((e) => e.code === 'fps-conversion-requires-all-lanes')!
    expect(refusal.laneIds).toContain('marker:m-a')
    expect(refusal.laneIds).toContain('camera:camera-hero')
    expect(refusal.laneIds).not.toContain('pose:part-door')
  })
})

describe('interval stretch and ripple insert (M04)', () => {
  function stretchClip(): AnimationClip {
    return {
      id: 'clip-stretch',
      name: 'Stretch',
      endFrame: 240,
      loop: false,
      tracks: [{ nodeId: 'part-door', keys: [0, 48, 100, 120, 200, 240].map(poseKey) }],
      cameraTracks: [
        {
          cameraId: 'camera-hero',
          keys: [cameraKey(40, { hold: 20, easing: 'eased' }), cameraKey(130)],
        },
      ],
      cameraCuts: [
        { frame: 0, cameraId: 'camera-wide' },
        { frame: 120, cameraId: 'camera-hero' },
        { frame: 200, cameraId: 'camera-wide' },
      ],
      markers: [
        { id: 'm-start', name: 'Start', frame: 48 },
        { id: 'm-in', name: 'In', frame: 119 },
        { id: 'm-end', name: 'End', frame: 120 },
        { id: 'm-tail', name: 'Tail', frame: 240 },
      ],
      textureKeys: [{ frame: 100, textureId: 'tex-a', variantId: null }],
      propertyTracks: [
        {
          targetKind: 'material',
          targetId: 'mat-eye',
          property: 'emissiveStrength',
          keys: [
            { frame: 10, value: 0, easing: 'eased' },
            { frame: 200, value: 2 },
          ],
        },
      ],
    }
  }

  it('stretches [48,120) by +4s (96 @24): before unchanged, inside scaled, after shifted', () => {
    const clip = stretchClip()
    const plan = planTimeRemap(clip, {
      kind: 'stretch-interval',
      startFrame: 48,
      endFrameExclusive: 120,
      durationFrames: 72 + 96,
    })
    expect(plan.ok).toBe(true)
    expect(plan.after).toMatchObject({ endFrame: 336 })
    expect(plan.before).toMatchObject({ endFrame: 240 })
    const next = plan.nextClip!
    expect(next.endFrame).toBe(336)
    expect(Object.keys(next)).not.toContain('fps')
    expect(poseFrames(next)).toEqual([0, 48, 169, 216, 296, 336])
    // Hold both ends: key 40 unchanged, endpoint 60 -> 48 + 12*168/72 = 76, hold 20 -> 36.
    expect(next.cameraTracks?.[0].keys.map((k) => [k.frame, k.hold])).toEqual([
      [40, 36],
      [226, undefined],
    ])
    expect(next.cameraCuts?.map((c) => c.frame)).toEqual([0, 216, 296])
    expect(next.markers?.map((m) => m.frame)).toEqual([48, 214, 216, 336])
    expect(next.textureKeys?.map((k) => k.frame)).toEqual([169])
    expect(next.propertyTracks?.[0].keys.map((k) => k.frame)).toEqual([10, 296])
    // Exact rounding displacement for pose 100: 508/3 -> 169.
    const rounding = plan.warnings.find(
      (w) => w.code === 'rounding-displacement' && w.sourceFrame === 100 && w.laneId === 'pose:part-door',
    )
    expect(rounding).toMatchObject({
      targetFrame: 169,
      exactTargetFrames: { numerator: 508, denominator: 3 },
    })
    // Crossing eased segments are named, not hidden.
    expect(plan.warnings.some((w) => w.code === 'crossing-eased-segment' && w.laneId === 'camera:camera-hero')).toBe(true)
    expect(
      plan.warnings.some(
        (w) => w.code === 'crossing-eased-segment' && w.laneId?.startsWith('property:material:mat-eye'),
      ),
    ).toBe(true)
  })

  it('inserts a 4s gap: +96 @24 and +240 @60, moving every later cue', () => {
    const at24: AnimationClip = {
      ...stretchClip(),
      tracks: [{ nodeId: 'part-door', keys: [0, 120, 240].map(poseKey) }],
    }
    const next24 = applyTimeRemapToClip(at24, { kind: 'insert-gap', atFrame: 120, durationFrames: 96 })
    expect(poseFrames(next24)).toEqual([0, 216, 336])
    expect(next24.endFrame).toBe(336)
    expect(next24.markers?.map((m) => m.frame)).toEqual([48, 119, 216, 336])
    expect(next24.cameraCuts?.map((c) => c.frame)).toEqual([0, 216, 296])
    expect(next24.loop).toBe(false)
    // Inserting exactly at the end appends before the terminal frame.
    const atEnd = applyTimeRemapToClip(at24, { kind: 'insert-gap', atFrame: 240, durationFrames: 96 })
    expect(poseFrames(atEnd)).toEqual([0, 120, 336])
    expect(atEnd.endFrame).toBe(336)

    const at60: AnimationClip = { ...at24, fps: 60 }
    const next60 = applyTimeRemapToClip(at60, { kind: 'insert-gap', atFrame: 120, durationFrames: 240 })
    expect(poseFrames(next60)).toEqual([0, 360, 480])
    expect(next60.endFrame).toBe(480)
    expect(next60.fps).toBe(60)
  })

  it('refuses a displaced frame-zero cut but allows the same insert outside cut scope', () => {
    const clip = stretchClip()
    const all = planTimeRemap(clip, { kind: 'insert-gap', atFrame: 0, durationFrames: 24 })
    expect(all.ok).toBe(false)
    expect(all.errors).toContainEqual(
      expect.objectContaining({ code: 'displaced-frame-zero-cut', laneId: 'camera-cuts' }),
    )
    const scoped = planTimeRemap(clip, { kind: 'insert-gap', atFrame: 0, durationFrames: 24 }, {
      scope: { kind: 'selected', laneIds: ['pose:part-door'] },
    })
    expect(scoped.ok).toBe(true)
    expect(scoped.nextClip?.cameraCuts?.[0].frame).toBe(0)
    expect(scoped.untouchedLaneIds).toContain('camera-cuts')
    expect(poseFrames(scoped.nextClip!)).toEqual([24, 72, 124, 144, 224, 264])
  })

  it('honours explicit selected-lane scope and refuses stranding unselected keys', () => {
    const clip = stretchClip()
    const scoped = planTimeRemap(
      clip,
      { kind: 'stretch-interval', startFrame: 0, endFrameExclusive: 120, durationFrames: 216 },
      { scope: { kind: 'selected', laneIds: ['pose:part-door'] } },
    )
    expect(scoped.ok).toBe(true)
    expect(poseFrames(scoped.nextClip!)).toEqual([0, 86, 180, 216, 296, 336])
    expect(scoped.nextClip?.markers?.map((m) => m.frame)).toEqual([48, 119, 120, 240])
    expect(scoped.untouchedLaneIds).toContain('marker:m-tail')
    expect(scoped.nextClip?.endFrame).toBe(336)

    const compress = planTimeRemap(
      clip,
      { kind: 'stretch-interval', startFrame: 0, endFrameExclusive: 120, durationFrames: 24 },
      { scope: { kind: 'selected', laneIds: ['pose:part-door'] } },
    )
    expect(compress.ok).toBe(false)
    expect(compress.errors).toContainEqual(
      expect.objectContaining({ code: 'out-of-range-after-remap', laneId: 'marker:m-tail' }),
    )
  })

  it('lets distinct marker ids coincide while refusing other collapses', () => {
    const clip: AnimationClip = {
      id: 'clip-markers',
      name: 'Markers',
      endFrame: 100,
      loop: false,
      tracks: [],
      markers: [
        { id: 'm-a', name: 'A', frame: 10 },
        { id: 'm-b', name: 'B', frame: 10 },
      ],
    }
    const next = applyTimeRemapToClip(clip, {
      kind: 'stretch-interval',
      startFrame: 0,
      endFrameExclusive: 100,
      durationFrames: 10,
    })
    expect(next.markers).toEqual([
      { id: 'm-a', name: 'A', frame: 1 },
      { id: 'm-b', name: 'B', frame: 1 },
    ])
    expect(next.endFrame).toBe(10)

    const colliding: AnimationClip = {
      ...clip,
      markers: undefined,
      tracks: [{ nodeId: 'part-door', keys: [0, 4, 9].map(poseKey) }],
      endFrame: 240,
    }
    const plan = planTimeRemap(colliding, {
      kind: 'stretch-interval',
      startFrame: 0,
      endFrameExclusive: 240,
      durationFrames: 24,
    })
    expect(plan.ok).toBe(false)
    expect(plan.collisions).toEqual([
      { laneId: 'pose:part-door', ownerKind: 'pose-track', targetFrame: 0, sourceFrames: [0, 4] },
    ])
  })

  it('rejects invalid operations and invalid authored time without side effects', () => {
    const clip = stretchClip()
    const invalid: { operation: TimeRemapOperation; pattern: RegExp }[] = [
      { operation: { kind: 'stretch-interval', startFrame: 120, endFrameExclusive: 120, durationFrames: 10 }, pattern: /non-empty/ },
      { operation: { kind: 'stretch-interval', startFrame: 0, endFrameExclusive: 999, durationFrames: 10 }, pattern: /exceeds clip/ },
      { operation: { kind: 'stretch-interval', startFrame: 0, endFrameExclusive: 10, durationFrames: 0 }, pattern: /positive integer/ },
      { operation: { kind: 'insert-gap', atFrame: -1, durationFrames: 10 }, pattern: /negative/ },
      { operation: { kind: 'insert-gap', atFrame: 999, durationFrames: 10 }, pattern: /exceeds clip/ },
      { operation: { kind: 'convert-fps', targetFps: 25 } as unknown as TimeRemapOperation, pattern: /target fps/ },
    ]
    for (const { operation, pattern } of invalid) {
      const plan = planTimeRemap(clip, operation)
      expect(plan.ok).toBe(false)
      expect(plan.nextClip).toBeNull()
      expect(plan.errors[0].message).toMatch(pattern)
    }

    const negative = stretchClip()
    ;(negative.tracks[0].keys[0] as { frame: number }).frame = -1
    const negativePlan = planTimeRemap(negative, { kind: 'insert-gap', atFrame: 10, durationFrames: 5 })
    expect(negativePlan.errors).toContainEqual(expect.objectContaining({ code: 'negative-time' }))

    const outOfRange = stretchClip()
    outOfRange.tracks[0].keys.push(poseKey(999))
    const outPlan = planTimeRemap(outOfRange, { kind: 'insert-gap', atFrame: 10, durationFrames: 5 })
    expect(outPlan.errors).toContainEqual(expect.objectContaining({ code: 'frame-out-of-range' }))
  })

  it('rejects over-budget moves total and per lane', () => {
    const clip = stretchClip()
    const total = planTimeRemap(
      clip,
      { kind: 'insert-gap', atFrame: 0, durationFrames: 10 },
      { maxMovedKeys: 2 },
    )
    expect(total.ok).toBe(false)
    expect(total.errors.some((e) => e.code === 'over-budget' && e.laneId === undefined)).toBe(true)
    const perLane = planTimeRemap(
      clip,
      { kind: 'insert-gap', atFrame: 0, durationFrames: 10 },
      { maxMovedKeysPerLane: 2 },
    )
    expect(perLane.errors.some((e) => e.code === 'over-budget' && e.laneId === 'pose:part-door')).toBe(true)
  })

  it('validates scope lists explicitly', () => {
    const clip = stretchClip()
    const empty = planTimeRemap(clip, { kind: 'insert-gap', atFrame: 10, durationFrames: 5 }, {
      scope: { kind: 'selected', laneIds: [] },
    })
    expect(empty.errors).toContainEqual(expect.objectContaining({ code: 'empty-scope' }))
    const unknown = planTimeRemap(clip, { kind: 'insert-gap', atFrame: 10, durationFrames: 5 }, {
      scope: { kind: 'selected', laneIds: ['pose:nope'] },
    })
    expect(unknown.errors).toContainEqual(
      expect.objectContaining({ code: 'unknown-lane', laneId: 'pose:nope' }),
    )
  })
})

describe('document application, locks, and one undo (M04)', () => {
  it('rejects remapping a locked camera lane, and allows it when no key moves', () => {
    const locked = remapDocument(true)
    const plan = planDocumentTimeRemap(locked, 'clip-remap', {
      kind: 'insert-gap',
      atFrame: 25,
      durationFrames: 10,
    })
    expect(plan.ok).toBe(false)
    expect(plan.errors).toContainEqual(
      expect.objectContaining({ code: 'locked-dependency', laneId: 'camera:camera-hero' }),
    )
    const before = JSON.stringify(locked)
    expect(() =>
      applyTimeRemap(locked, 'clip-remap', { kind: 'insert-gap', atFrame: 25, durationFrames: 10 }),
    ).toThrow(/locked-dependency/)
    expect(JSON.stringify(locked)).toBe(before)

    // A locked lane whose keys all sit before the insert point does not move.
    const still = planDocumentTimeRemap(locked, 'clip-remap', {
      kind: 'insert-gap',
      atFrame: 75,
      durationFrames: 10,
    })
    // Camera key at 50 stays; pose key at 100 moves. Locked lane untouched.
    expect(still.ok).toBe(true)
    expect(still.nextClip?.cameraTracks?.[0].keys.map((k) => k.frame)).toEqual([0, 50])

    // Clip-level lockedLaneIds names the same dependency without a document.
    const clipLevel = planTimeRemap(remapDocument().clips[0], { kind: 'insert-gap', atFrame: 25, durationFrames: 10 }, {
      lockedLaneIds: ['camera:camera-hero'],
    })
    expect(clipLevel.errors).toContainEqual(expect.objectContaining({ code: 'locked-dependency' }))
  })

  it('applies as one undo step through the session and restores keys and clock', () => {
    const document = remapDocument()
    const originalClip = JSON.stringify(document.clips[0])
    const session = new EditorSession(document)
    expect(
      session.apply(timeRemapEdit('clip-remap', { kind: 'insert-gap', atFrame: 25, durationFrames: 10 })),
    ).toBe(true)
    const clip = session.document.clips[0]
    expect(poseFrames(clip)).toEqual([0, 60, 110])
    expect(clip.endFrame).toBe(110)
    expect(session.undo()).toBe(true)
    expect(JSON.stringify(session.document.clips[0])).toBe(originalClip)
    expect(session.redo()).toBe(true)
    expect(poseFrames(session.document.clips[0])).toEqual([0, 60, 110])
    // The remapped document validates and survives an archive round trip.
    expect(validateProjectDocument(session.document)).toEqual([])
    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    expect(poseFrames(reopened.clips[0])).toEqual([0, 60, 110])
    expect(reopened.clips[0].endFrame).toBe(110)
  })

  it('refuses a stale dry-run plan against a changed clock', () => {
    const document = remapDocument()
    const plan = planDocumentTimeRemap(document, 'clip-remap', {
      kind: 'insert-gap',
      atFrame: 25,
      durationFrames: 10,
    })
    expect(plan.ok).toBe(true)
    const changed = applyTimeRemap(document, 'clip-remap', { kind: 'insert-gap', atFrame: 25, durationFrames: 5 })
    expect(() => applyTimeRemapPlan(changed, plan)).toThrow(/Stale time remap plan/)
    expect(applyTimeRemapPlan(document, plan).clips[0].endFrame).toBe(110)
  })

  it('returns the input document unchanged for an identity remap', () => {
    const document = remapDocument()
    const next = applyTimeRemap(document, 'clip-remap', {
      kind: 'stretch-interval',
      startFrame: 10,
      endFrameExclusive: 60,
      durationFrames: 50,
    })
    expect(next).toBe(document)
  })

  it('reports an unknown clip as a structured plan error', () => {
    const plan = planDocumentTimeRemap(remapDocument(), 'nope', { kind: 'convert-fps', targetFps: 60 })
    expect(plan.ok).toBe(false)
    expect(plan.errors[0]).toMatchObject({ code: 'unknown-clip' })
    expect(plan.before).toBeNull()
    expect(plan.after).toBeNull()
  })

  it('never mutates the input clip while planning or applying', () => {
    const clip = richClip()
    const before = JSON.stringify(clip)
    const plan = planTimeRemap(clip, { kind: 'convert-fps', targetFps: 60 })
    const next = applyTimeRemapToClip(clip, { kind: 'convert-fps', targetFps: 60 })
    expect(JSON.stringify(clip)).toBe(before)
    expect(next).not.toBe(clip)
    expect(next.tracks[0].keys[0]).not.toBe(clip.tracks[0].keys[0])
    expect(next.tracks[0].keys[0].position).not.toBe(clip.tracks[0].keys[0].position)
    expect(plan.nextClip).toEqual(next)
  })
})

// ---------------------------------------------------------------------------
// Repair regressions: reviewer F1 (fractional-hold throws), F2 (stale-plan
// clock-only guard), F3-F5 minors. The planners must never throw on
// archive-valid input; every refusal is a coded plan issue.
// ---------------------------------------------------------------------------

describe('repair: fractional holds never throw (F1/F4)', () => {
  function clipWithHold(hold: number, keyFrame = 0, endFrame = 648): AnimationClip {
    return {
      id: 'clip-hold',
      name: 'Hold',
      endFrame,
      loop: false,
      tracks: [{ nodeId: 'part-door', keys: [poseKey(keyFrame)] }],
      cameraTracks: [
        { cameraId: 'camera-hero', keys: [cameraKey(keyFrame, { hold })] },
      ],
    }
  }

  it.each<[string, number]>([
    ['100/3', 100 / 3],
    ['0.1+0.2', 0.1 + 0.2],
    ['1e-13', 1e-13],
  ])('refuses hold %s with invalid-hold-rational in scope', (_label, hold) => {
    const clip = clipWithHold(hold)
    let plan: ReturnType<typeof planTimeRemap> | undefined
    expect(() => {
      plan = planTimeRemap(clip, { kind: 'convert-fps', targetFps: 60 })
    }).not.toThrow()
    expect(plan!.ok).toBe(false)
    expect(plan!.nextClip).toBeNull()
    expect(plan!.errors).toContainEqual(
      expect.objectContaining({
        code: 'invalid-hold-rational',
        laneId: 'camera:camera-hero',
        sourceFrame: 0,
      }),
    )
    expect(() => applyTimeRemapToClip(clip, { kind: 'convert-fps', targetFps: 60 })).toThrow(
      /invalid-hold-rational/,
    )
  })

  it('refuses the same holds on an out-of-scope lane', () => {
    const clip = clipWithHold(100 / 3)
    let plan: ReturnType<typeof planTimeRemap> | undefined
    expect(() => {
      plan = planTimeRemap(clip, { kind: 'insert-gap', atFrame: 10, durationFrames: 5 }, {
        scope: { kind: 'selected', laneIds: ['pose:part-door'] },
      })
    }).not.toThrow()
    expect(plan!.ok).toBe(false)
    expect(plan!.errors).toContainEqual(
      expect.objectContaining({ code: 'invalid-hold-rational', laneId: 'camera:camera-hero' }),
    )
    const lane = plan!.lanes.find((l) => l.laneId === 'camera:camera-hero')!
    expect(lane.holds).toEqual([
      { keyFrame: 0, holdBefore: 100 / 3, exactHoldAfterFrames: null, holdAfter: 100 / 3 },
    ])
  })

  it('refuses holds ending beyond endFrame and overflow-scale holds, coded', () => {
    const beyond = clipWithHold(100, 600, 648)
    let plan: ReturnType<typeof planTimeRemap> | undefined
    expect(() => {
      plan = planTimeRemap(beyond, { kind: 'convert-fps', targetFps: 60 })
    }).not.toThrow()
    expect(plan!.ok).toBe(false)
    expect(plan!.errors).toContainEqual(
      expect.objectContaining({ code: 'hold-out-of-range', laneId: 'camera:camera-hero', sourceFrame: 600 }),
    )

    const huge = clipWithHold(1e21, 0, 648)
    expect(() => {
      plan = planTimeRemap(huge, { kind: 'convert-fps', targetFps: 60 })
    }).not.toThrow()
    expect(plan!.ok).toBe(false)
    expect(plan!.errors).toContainEqual(
      expect.objectContaining({ code: 'hold-out-of-range', laneId: 'camera:camera-hero' }),
    )
    expect(plan!.nextClip).toBeNull()
  })

  it('still remaps ordinary fractional holds exactly at their endpoints', () => {
    const clip = clipWithHold(2.5, 0, 100)
    const plan = planTimeRemap(clip, { kind: 'convert-fps', targetFps: 60 })
    expect(plan.ok).toBe(true)
    // Endpoints map 0 -> 0 and 2.5 -> 6.25 -> 6, so holdAfter = 6 (exact 25/4).
    const lane = plan.lanes.find((l) => l.laneId === 'camera:camera-hero')!
    expect(lane.holds).toEqual([
      { keyFrame: 0, holdBefore: 2.5, exactHoldAfterFrames: { numerator: 25, denominator: 4 }, holdAfter: 6 },
    ])
    expect(plan.nextClip?.cameraTracks?.[0].keys[0].hold).toBe(6)
  })
})

describe('repair: structural and registry minors (F3/F5)', () => {
  it('returns a coded refusal for a clip without tracks (F3)', () => {
    const trackless = { ...richClip() } as unknown as AnimationClip
    delete (trackless as { tracks?: AnimationClip['tracks'] }).tracks
    let plan: ReturnType<typeof planTimeRemap> | undefined
    expect(() => {
      plan = planTimeRemap(trackless, { kind: 'insert-gap', atFrame: 10, durationFrames: 5 })
    }).not.toThrow()
    expect(plan!.ok).toBe(false)
    expect(plan!.errors).toContainEqual(expect.objectContaining({ code: 'invalid-clip' }))
    expect(enumerateTimeLanes(trackless).lanes.some((l) => l.laneId.startsWith('pose:'))).toBe(false)
  })

  it('refuses unknown locked lane ids instead of ignoring them (F5)', () => {
    const plan = planTimeRemap(richClip(), { kind: 'insert-gap', atFrame: 10, durationFrames: 5 }, {
      lockedLaneIds: ['camera:nope'],
    })
    expect(plan.ok).toBe(false)
    expect(plan.errors).toContainEqual(
      expect.objectContaining({ code: 'unknown-locked-lane', laneId: 'camera:nope' }),
    )
  })

  it('warns on an unsorted lane instead of silently sorting it (F5)', () => {
    const clip: AnimationClip = {
      id: 'clip-unsorted',
      name: 'Unsorted',
      endFrame: 240,
      loop: false,
      tracks: [{ nodeId: 'part-door', keys: [100, 0, 50].map(poseKey) }],
    }
    const plan = planTimeRemap(clip, { kind: 'insert-gap', atFrame: 10, durationFrames: 5 })
    expect(plan.ok).toBe(true)
    expect(plan.warnings).toContainEqual(
      expect.objectContaining({ code: 'unsorted-lane', laneId: 'pose:part-door' }),
    )
    expect(poseFrames(plan.nextClip!)).toEqual([0, 55, 105])
  })

  it('refuses a lane whose owner kind mismatches its enumerating remapper (F5)', () => {
    const mismatched: TimeOwnerRemapper = {
      kind: 'clip-note',
      lanes: () => [
        {
          laneId: 'pose:part-door',
          ownerKind: 'pose-track',
          distinctFrames: true,
          targetId: 'part-door',
          frames: [10],
        },
      ],
      applyLane: (clip) => clip,
    }
    const pruned = new Map(TIME_OWNER_REGISTRY)
    pruned.delete('pose-track')
    const registry = createTimeOwnerRegistry([mismatched], pruned)
    const clip: AnimationClip = {
      id: 'clip-mismatch',
      name: 'Mismatch',
      endFrame: 100,
      loop: false,
      tracks: [{ nodeId: 'part-door', keys: [poseKey(10)] }],
    }
    let plan: ReturnType<typeof planTimeRemap> | undefined
    expect(() => {
      plan = planTimeRemap(clip, { kind: 'insert-gap', atFrame: 5, durationFrames: 5 }, { registry })
    }).not.toThrow()
    expect(plan!.ok).toBe(false)
    expect(plan!.nextClip).toBeNull()
    expect(plan!.errors).toContainEqual(
      expect.objectContaining({ code: 'owner-kind-mismatch', laneId: 'pose:part-door' }),
    )
  })
})

describe('repair: stale-plan content digest (F2)', () => {
  it('records a content digest and refuses a same-clock key-value edit', () => {
    const document = remapDocument()
    const plan = planDocumentTimeRemap(document, 'clip-remap', {
      kind: 'insert-gap',
      atFrame: 25,
      durationFrames: 10,
    })
    expect(plan.ok).toBe(true)
    expect(plan.digest).toBe(clipContentDigest(document.clips[0]))
    expect(plan.digest).toMatch(/^[0-9a-f]{16}$/)

    // Same clock, changed authored pose value at frame 50.
    const edited: ProjectDocument = {
      ...document,
      clips: document.clips.map((clip) =>
        clip.id !== 'clip-remap'
          ? clip
          : {
              ...clip,
              tracks: clip.tracks.map((track) => ({
                ...track,
                keys: track.keys.map((key) =>
                  key.frame === 50
                    ? { ...key, position: { ...key.position, x: 999 } }
                    : key,
                ),
              })),
            },
      ),
    }
    expect(edited.clips[0].endFrame).toBe(100)
    expect(() => applyTimeRemapPlan(edited, plan)).toThrow(/stale-plan.*content changed/)
    // The unedited document still applies the plan.
    expect(applyTimeRemapPlan(document, plan).clips[0].endFrame).toBe(110)
  })

  it('digest is stable under object key reordering', () => {
    const clip = richClip()
    const { id, name, endFrame, loop, tracks, ...rest } = clip
    const reordered = { tracks, loop, endFrame, name, id, ...rest } as AnimationClip
    expect(clipContentDigest(reordered)).toBe(clipContentDigest(clip))
    expect(clipContentDigest({ ...clip, name: 'Other' })).not.toBe(clipContentDigest(clip))
  })
})

describe('narrow-ramp fractional displacement disclosure (1.22 / F3)', () => {
  const relayClip = (): AnimationClip => ({
    id: 'clip-relay',
    name: 'Relay',
    endFrame: 192,
    loop: false,
    tracks: [{ nodeId: 'part-door', keys: [0, 192].map(poseKey) }],
    propertyTracks: [
      {
        targetKind: 'material',
        targetId: 'mat-relay-01',
        property: 'emissiveStrength',
        keys: [
          { frame: 0, value: 0 },
          { frame: 95, value: 0 },
          { frame: 96, value: 1 },
          { frame: 101, value: 0 },
          { frame: 102, value: 1 },
          { frame: 192, value: 1 },
        ],
      },
    ],
  })

  it('discloses the exact rational 1/2 bound on 1-frame ramps under a 3/2 stretch', () => {
    const clip = relayClip()
    const before = JSON.stringify(clip)
    const plan = planTimeRemap(clip, {
      kind: 'stretch-interval',
      startFrame: 0,
      endFrameExclusive: 192,
      durationFrames: 288,
    })
    expect(JSON.stringify(clip)).toBe(before)
    expect(plan.ok).toBe(true)
    expect(plan.counts).toMatchObject({ narrowRampsInScope: 2, narrowRampsDisplaced: 2 })
    expect(plan.maxNarrowRampDisplacement).toEqual({ numerator: 1, denominator: 2 })
    expect(plan.omittedNarrowRampCount).toBe(0)
    expect(plan.narrowRampDisplacements).toContainEqual({
      laneId: 'property:material:mat-relay-01:emissiveStrength',
      ownerKind: 'property-track',
      sourceFrame: 95,
      targetFrame: 143,
      nextTargetFrame: 144,
      exactTargetFrames: { numerator: 285, denominator: 2 },
      exactNextTargetFrames: { numerator: 144, denominator: 1 },
      roundedSpanFrames: 1,
      maxFractionalDisplacement: { numerator: 1, denominator: 2 },
    })
    const warning = plan.warnings.find(
      (w) => w.code === 'narrow-ramp-displacement' && w.sourceFrame === 95,
    )
    expect(warning).toMatchObject({
      code: 'narrow-ramp-displacement',
      laneId: 'property:material:mat-relay-01:emissiveStrength',
      targetFrame: 143,
      exactTargetFrames: { numerator: 285, denominator: 2 },
      exactNextTargetFrames: { numerator: 144, denominator: 1 },
      roundedSpanFrames: 1,
      maxFractionalDisplacement: { numerator: 1, denominator: 2 },
    })
    expect(warning?.message).toContain('1/2')
    // The observed fractional displacement at 95.5 -> 143.25 (0.25 of the
    // ramp delta) is bounded by the disclosed exact 1/2.
    expect(Math.abs((143.25 - 143) / 1 - 0.5)).toBeLessThanOrEqual(
      plan.maxNarrowRampDisplacement.numerator / plan.maxNarrowRampDisplacement.denominator,
    )
    const lane = plan.lanes.find((l) => l.ownerKind === 'property-track')!
    expect(lane.maxNarrowRampFractionalDisplacement).toEqual({ numerator: 1, denominator: 2 })
  })

  it('reports zero displacement when an integer stretch maps 1-frame ramps exactly', () => {
    const plan = planTimeRemap(relayClip(), {
      kind: 'stretch-interval',
      startFrame: 0,
      endFrameExclusive: 192,
      durationFrames: 384,
    })
    expect(plan.ok).toBe(true)
    expect(plan.counts.narrowRampsInScope).toBe(2)
    expect(plan.counts.narrowRampsDisplaced).toBe(0)
    expect(plan.maxNarrowRampDisplacement).toEqual({ numerator: 0, denominator: 1 })
    expect(plan.narrowRampDisplacements).toEqual([])
    expect(plan.warnings.some((w) => w.code === 'narrow-ramp-displacement')).toBe(false)
  })

  it('keeps narrow-ramp rows and warnings bounded while counting every displaced ramp', () => {
    const frames = Array.from({ length: 601 }, (_, index) => index)
    const clip: AnimationClip = {
      id: 'clip-many-ramps',
      name: 'Many ramps',
      endFrame: 600,
      loop: false,
      tracks: [{ nodeId: 'part-door', keys: frames.map(poseKey) }],
    }
    const plan = planTimeRemap(clip, {
      kind: 'stretch-interval',
      startFrame: 0,
      endFrameExclusive: 600,
      durationFrames: 900,
    })
    expect(plan.ok).toBe(true)
    expect(plan.counts.narrowRampsInScope).toBe(600)
    expect(plan.counts.narrowRampsDisplaced).toBeGreaterThan(256)
    expect(plan.narrowRampDisplacements.length).toBeLessThanOrEqual(256)
    expect(plan.omittedNarrowRampCount).toBe(
      plan.counts.narrowRampsDisplaced - plan.narrowRampDisplacements.length,
    )
    expect(plan.warnings.length).toBeLessThanOrEqual(256)
    expect(plan.counts.warnings).toBeGreaterThan(plan.warnings.length)
    expect(plan.maxNarrowRampDisplacement).toEqual({ numerator: 1, denominator: 2 })
  })
})

// ---------------------------------------------------------------------------
// M11 F1 / 1.20: document-level time owners for v45 collections.
// ---------------------------------------------------------------------------

function v45Document(options: {
  readonly distanceCurve?: readonly import('./bezierRoutes').BezierDistanceKey[]
  readonly extraConstraintOrigin?: number
  readonly lockCamera?: boolean
} = {}): ProjectDocument {
  const route = createBezierPathRecord({
    id: 'route-sweep',
    name: 'Sweep',
    space: 'world',
    points: [
      { x: 0, y: 0, z: 0 },
      { x: 4, y: 0, z: 2 },
      { x: 8, y: 0, z: 0 },
    ],
    distanceCurve:
      options.distanceCurve ??
      [
        { id: 'd0', timeSeconds: 0, distanceMeters: 0 },
        { id: 'd1', timeSeconds: 3.5, distanceMeters: 4.5 },
        { id: 'd2', timeSeconds: 7, distanceMeters: 9 },
      ],
  })
  const unrelatedRoute = createBezierPathRecord({
    id: 'route-unrelated',
    name: 'Unrelated',
    space: 'world',
    points: [
      { x: 0, y: 1, z: 0 },
      { x: 2, y: 1, z: 0 },
    ],
    distanceCurve: [
      { id: 'u0', timeSeconds: 0, distanceMeters: 0 },
      { id: 'u1', timeSeconds: 4, distanceMeters: 2 },
    ],
  })
  const doc = createProject({
    id: 'v45-project',
    groups: [createGroup({ id: 'grp-craft', name: 'Craft' })],
    parts: [createPart({ id: 'part-craft', name: 'Craft' })],
    cameras: [
      {
        id: 'cam-hero',
        name: 'Hero',
        position: { x: 0, y: 4, z: 12 },
        target: { x: 0, y: 0, z: 0 },
        ...(options.lockCamera === true ? { locked: true } : {}),
      },
      {
        id: 'cam-chase',
        name: 'Chase',
        position: { x: 0, y: 3, z: -12 },
        target: { x: 0, y: 0, z: 0 },
      },
    ],
    clips: [
      {
        id: 'clip-main',
        name: 'Main',
        endFrame: 192,
        loop: false,
        tracks: [{ nodeId: 'part-craft', keys: [0, 96, 192].map(poseKey) }],
      },
    ],
  })
  return {
    ...doc,
    bezierRoutes: [route, unrelatedRoute],
    pathConstraints: [
      {
        version: 1,
        id: 'constraint-craft',
        subjectId: 'part-craft',
        clipId: 'clip-main',
        pathRouteId: 'route-sweep',
        pathStartFrame: 24,
        pathEndFrame: 192,
        attitude: 'keep',
      },
      ...(options.extraConstraintOrigin === undefined
        ? []
        : [
            {
              version: 1 as const,
              id: 'constraint-other',
              subjectId: 'part-craft',
              clipId: 'clip-main',
              pathRouteId: 'route-sweep',
              pathStartFrame: options.extraConstraintOrigin,
              pathEndFrame: 192,
              attitude: 'keep' as const,
            },
          ]),
    ],
    cameraRigs: [
      {
        version: 1,
        id: 'rig-rail',
        cameraId: 'cam-hero',
        clipId: 'clip-main',
        profile: 'rail',
        startFrame: 72,
        endFrame: 192,
        position: {
          kind: 'path',
          routeId: 'route-sweep',
          startFrame: 24,
          endFrame: 192,
        },
        aim: { kind: 'saved' },
        lens: { kind: 'saved' },
        shift: { kind: 'saved' },
      },
      {
        version: 1,
        id: 'rig-chase',
        cameraId: 'cam-chase',
        clipId: 'clip-main',
        profile: 'chase',
        startFrame: 96,
        endFrame: 192,
        position: {
          kind: 'subject',
          subjectId: 'part-craft',
          offset: { x: 0, y: 2, z: -5 },
        },
        aim: { kind: 'subject', subjectId: 'part-craft' },
        lens: { kind: 'saved' },
        shift: { kind: 'saved' },
      },
    ],
  }
}

describe('document-level time owners (M11 F1 / 1.20)', () => {
  it('registers v45 collection owners in the built-in registry without changing clip lane enumeration', () => {
    const doc = v45Document()
    expect(validateProjectDocument(doc)).toEqual([])
    expect(BUILT_IN_TIME_OWNERS.map((owner) => owner.kind)).toEqual(
      expect.arrayContaining([
        CAMERA_RIG_TIME_OWNER_KIND,
        PATH_CONSTRAINT_TIME_OWNER_KIND,
        BEZIER_ROUTE_TIME_OWNER_KIND,
      ]),
    )
    const clipLanes = enumerateTimeLanes(doc.clips[0])
    expect(clipLanes.lanes.map((lane) => lane.laneId)).toEqual([
      'clip-clock',
      'pose:part-craft',
    ])
    const docLanes = enumerateDocumentTimeLanes(doc, 'clip-main')
    expect(docLanes.unregistered).toEqual([])
    expect(docLanes.lanes.map((lane) => lane.laneId)).toEqual([
      'camera-rig:rig-rail',
      'camera-rig:rig-chase',
      'path-constraint:constraint-craft',
      'bezier-route:route-sweep',
    ])
    expect(docLanes.lanes.map((lane) => lane.ownerKind)).toEqual([
      'camera-rig',
      'camera-rig',
      'path-constraint',
      'bezier-route',
    ])
    expect(documentOwnerDigest(doc, 'clip-main')).not.toBe('')
  })

  it('converts fps on v45 frames while preserving authored route seconds exactly', () => {
    const doc = v45Document()
    const session = new EditorSession(structuredClone(doc))
    const api = createLiveEditorApi({ session })
    const result = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [
        {
          type: 'remap-clip-time',
          clipId: 'clip-main',
          operation: { kind: 'convert-fps', targetFps: 60 },
        },
      ],
    })
    expect(result.ok).toBe(true)
    expect(session.revision).toBe(1)
    const next = session.document
    expect(validateProjectDocument(next)).toEqual([])
    expect(next.pathConstraints![0]).toMatchObject({
      pathStartFrame: 60,
      pathEndFrame: 480,
    })
    expect(next.cameraRigs![0]).toMatchObject({
      startFrame: 180,
      endFrame: 480,
      position: { kind: 'path', routeId: 'route-sweep', startFrame: 60, endFrame: 480 },
    })
    expect(next.cameraRigs![1]).toMatchObject({
      startFrame: 240,
      endFrame: 480,
    })
    expect(next.bezierRoutes![0].distanceCurve?.map((k) => k.timeSeconds)).toEqual([
      0, 3.5, 7,
    ])
    // Unrelated route stays byte-identical.
    expect(next.bezierRoutes![1]).toEqual(doc.bezierRoutes![1])
    // One undo restores clip and v45 collections together.
    expect(session.undo()).toBe(true)
    expect(session.document).toEqual(doc)
  })

  it('retimes v45 frames and distance-curve seconds by exact rational stretch and ripple', () => {
    const doc = v45Document()
    const stretch = applyTimeRemap(doc, 'clip-main', {
      kind: 'stretch-interval',
      startFrame: 0,
      endFrameExclusive: 192,
      durationFrames: 288,
    })
    expect(validateProjectDocument(stretch)).toEqual([])
    expect(stretch.pathConstraints![0]).toMatchObject({
      pathStartFrame: 36,
      pathEndFrame: 288,
    })
    expect(stretch.cameraRigs![0]).toMatchObject({
      startFrame: 108,
      endFrame: 288,
      position: { kind: 'path', routeId: 'route-sweep', startFrame: 36, endFrame: 288 },
    })
    expect(stretch.cameraRigs![1]).toMatchObject({ startFrame: 144, endFrame: 288 })
    expect(stretch.bezierRoutes![0].distanceCurve?.map((k) => k.timeSeconds)).toEqual([
      0, 5.25, 10.5,
    ])

    const ripple = applyTimeRemap(doc, 'clip-main', {
      kind: 'insert-gap',
      atFrame: 96,
      durationFrames: 96,
    })
    expect(validateProjectDocument(ripple)).toEqual([])
    expect(ripple.pathConstraints![0]).toMatchObject({
      pathStartFrame: 24,
      pathEndFrame: 288,
    })
    expect(ripple.cameraRigs![0]).toMatchObject({
      startFrame: 72,
      endFrame: 288,
      position: { kind: 'path', routeId: 'route-sweep', startFrame: 24, endFrame: 288 },
    })
    expect(ripple.cameraRigs![1]).toMatchObject({ startFrame: 192, endFrame: 288 })
    // Exact origin 24, exact frames [24, 108, 192] -> [24, 204, 288] @24 fps.
    expect(ripple.bezierRoutes![0].distanceCurve?.map((k) => k.timeSeconds)).toEqual([
      0, 7.5, 11,
    ])
  })

  it('surfaces document owners and rounding displacement in dry-run summaries', () => {
    const doc = v45Document({
      distanceCurve: [
        { id: 'd0', timeSeconds: 0, distanceMeters: 0 },
        { id: 'd1', timeSeconds: 0.1, distanceMeters: 1 },
        { id: 'd2', timeSeconds: 7, distanceMeters: 9 },
      ],
    })
    const session = new EditorSession(structuredClone(doc))
    const api = createLiveEditorApi({ session })
    const operation = {
      kind: 'stretch-interval' as const,
      startFrame: 0,
      endFrameExclusive: 192,
      durationFrames: 288,
    }
    const dry = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'remap-clip-time', clipId: 'clip-main', operation, dryRun: true }],
    })
    expect(dry.ok).toBe(true)
    expect(session.revision).toBe(0)
    expect(session.document).toEqual(doc)
    const summary = dry.ok ? dry.timeRemapDryRuns![0] : null
    expect(summary?.ok).toBe(true)
    expect(summary?.lanes.map((lane) => lane.laneId)).toEqual(
      expect.arrayContaining([
        'camera-rig:rig-rail',
        'camera-rig:rig-chase',
        'path-constraint:constraint-craft',
        'bezier-route:route-sweep',
      ]),
    )
    expect(summary?.counts.totalLanes).toBe(6)
    expect(summary?.counts.movedKeys).toBeGreaterThan(0)
    expect(summary?.warnings).toContainEqual(
      expect.objectContaining({
        code: 'rounding-displacement',
        laneId: 'bezier-route:route-sweep',
        message: expect.stringContaining('displacement 0.4 frames'),
      }),
    )
  })

  it('refuses doc-lane collisions, locks, protected lanes, budgets and ambiguous origins atomically', () => {
    const doc = v45Document()
    const session = new EditorSession(structuredClone(doc))
    const api = createLiveEditorApi({ session })
    const stretch = {
      kind: 'stretch-interval' as const,
      startFrame: 0,
      endFrameExclusive: 192,
      durationFrames: 288,
    }
    const execute = (extra: Record<string, unknown> = {}) =>
      api.execute({
        dslVersion: 1,
        baseRevision: session.revision,
        commands: [{ type: 'remap-clip-time', clipId: 'clip-main', operation: stretch, ...extra }],
      })

    const locked = execute({ lockedLaneIds: ['camera-rig:rig-chase'] })
    expect(locked.ok).toBe(false)
    expect(locked.ok || locked.issues.map((i) => i.code)).toContain('time-remap-locked')
    expect(session.revision).toBe(0)

    const protectedRig = execute({ lockedLaneIds: ['camera-rig:rig-rail'] })
    expect(protectedRig.ok).toBe(false)
    expect(protectedRig.ok || protectedRig.issues.map((i) => i.code)).toContain('time-remap-locked')

    const collided = execute({
      operation: {
        kind: 'stretch-interval',
        startFrame: 0,
        endFrameExclusive: 192,
        durationFrames: 1,
      },
    })
    expect(collided.ok).toBe(false)
    expect(collided.ok || collided.issues.map((i) => i.code)).toContain('time-remap-key-collision')
    expect(session.document).toEqual(doc)

    const budgetPlan = planDocumentTimeRemap(doc, 'clip-main', stretch, {
      maxMovedKeys: 2,
    })
    expect(budgetPlan.ok).toBe(false)
    expect(budgetPlan.errors).toContainEqual(
      expect.objectContaining({ code: 'over-budget' }),
    )

    const docPlan = planDocumentTimeRemap(doc, 'clip-main', stretch)
    expect(docPlan.ok).toBe(true)
    expect(() =>
      applyTimeRemapPlan(
        {
          ...doc,
          cameraRigs: doc.cameraRigs!.map((rig) =>
            rig.id === 'rig-chase' ? { ...rig, startFrame: 100 } : rig,
          ),
        },
        docPlan,
      ),
    ).toThrow(/stale-plan.*v45 collection records/)

    const optOut = planDocumentTimeRemap(doc, 'clip-main', stretch, {
      excludeDocumentOwners: true,
    })
    expect(optOut.ok).toBe(true)
    const optOutDoc = applyTimeRemapPlan(doc, optOut)
    expect(optOutDoc.cameraRigs).toEqual(doc.cameraRigs)
    expect(optOutDoc.pathConstraints).toEqual(doc.pathConstraints)
    expect(optOutDoc.bezierRoutes).toEqual(doc.bezierRoutes)

    // Locked camera propagates its lock to bound v45 rigs.
    const lockedCameraDoc = v45Document({ lockCamera: true })
    const cameraLockPlan = planDocumentTimeRemap(lockedCameraDoc, 'clip-main', stretch)
    expect(cameraLockPlan.ok).toBe(false)
    expect(cameraLockPlan.errors).toContainEqual(
      expect.objectContaining({ code: 'locked-dependency', laneId: 'camera-rig:rig-rail' }),
    )

    // Two distinct motion origins for one route refuse rather than pick one.
    const ambiguous = v45Document({ extraConstraintOrigin: 48 })
    const ambiguousPlan = planDocumentTimeRemap(ambiguous, 'clip-main', stretch)
    expect(ambiguousPlan.ok).toBe(false)
    expect(ambiguousPlan.errors).toContainEqual(
      expect.objectContaining({ code: 'duplicate-lane', laneId: 'bezier-route:route-sweep' }),
    )
  })
})
