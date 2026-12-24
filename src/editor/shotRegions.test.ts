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
import type { AnimationClip, PoseKey } from './animationTypes'
import { insertCameraCut, removeCameraCut, retimeCameraCut } from './animationEdits'
import { EditorSession } from './session'
import { planTimeRemap } from './timeRemap'
import {
  deriveShotRegions,
  ensureShotCutIds,
  planClipRateConversion,
  planShotReorder,
  planShotStretch,
  renameShotRegion,
  setShotGroup,
  shotRegionAtFrame,
  splitShotRegion,
} from './shotRegions'

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }

function poseKey(frame: number): PoseKey {
  return { frame, position: { x: frame, y: 0, z: 0 }, rotation: { ...IDENTITY } }
}

/**
 * Three equal 24-frame shots. `camera-wide` is deliberately reused for the
 * first and third shots under distinct persisted shot ids.
 */
function threeShotClip(overrides: Partial<AnimationClip> = {}): AnimationClip {
  return {
    id: 'clip-shots',
    name: 'Shots',
    endFrame: 72,
    loop: false,
    tracks: [
      { nodeId: 'part-door', keys: [0, 12, 24, 36, 48, 60].map(poseKey) },
    ],
    cameraTracks: [
      {
        cameraId: 'camera-hero',
        keys: [
          {
            frame: 24,
            eye: { x: 0, y: 1, z: 5 },
            rotation: { ...IDENTITY },
            focus: 5,
            fovDegrees: 50,
            hold: 4,
          },
          {
            frame: 36,
            eye: { x: 1, y: 1, z: 5 },
            rotation: { ...IDENTITY },
            focus: 5,
            fovDegrees: 50,
          },
        ],
      },
    ],
    cameraCuts: [
      { frame: 0, cameraId: 'camera-wide', id: 'shot-open', name: 'Open', groupId: 'act-1' },
      { frame: 24, cameraId: 'camera-hero', id: 'shot-push', name: 'Push' },
      { frame: 48, cameraId: 'camera-wide', id: 'shot-return', name: 'Return' },
    ],
    markers: [
      { id: 'm-open', name: 'Open beat', frame: 12 },
      { id: 'm-boundary', name: 'Boundary beat', frame: 24 },
      { id: 'm-return', name: 'Return beat', frame: 60 },
    ],
    textureKeys: [{ frame: 36, textureId: 'tex-a', variantId: 'tex-a2' }],
    propertyTracks: [
      {
        targetKind: 'node',
        targetId: 'part-door',
        property: 'visible',
        keys: [
          { frame: 0, value: true },
          { frame: 30, value: false },
          { frame: 60, value: true },
        ],
      },
    ],
    ...overrides,
  }
}

function poseFrames(clip: AnimationClip): number[] {
  return clip.tracks[0].keys.map((key) => key.frame)
}

describe('deriveShotRegions', () => {
  it('derives half-open ranges; no cuts is one implicit shot without a camera', () => {
    const noCuts = threeShotClip({ cameraCuts: undefined })
    expect(deriveShotRegions(noCuts)).toEqual([
      {
        index: 0,
        shotId: null,
        derivedId: 'shot-0',
        startFrame: 0,
        endFrameExclusive: 72,
        cameraId: null,
        name: null,
        groupId: null,
        implicit: true,
        empty: false,
      },
    ])

    const regions = deriveShotRegions(threeShotClip())
    expect(regions.map((r) => [r.startFrame, r.endFrameExclusive])).toEqual([
      [0, 24],
      [24, 48],
      [48, 72],
    ])
    // Repeated camera, distinct shot identities.
    expect(regions[0].cameraId).toBe('camera-wide')
    expect(regions[2].cameraId).toBe('camera-wide')
    expect(regions[0].shotId).not.toBe(regions[2].shotId)
    expect(regions[0]).toMatchObject({ name: 'Open', groupId: 'act-1', implicit: false })
    expect(regions[1].groupId).toBeNull()
  })

  it('keeps an end-frame cut as a zero-length terminal region', () => {
    const clip = threeShotClip({
      cameraCuts: [
        { frame: 0, cameraId: 'camera-wide', id: 'shot-open' },
        { frame: 72, cameraId: 'camera-hero', id: 'shot-tail' },
      ],
    })
    const regions = deriveShotRegions(clip)
    expect(regions).toHaveLength(2)
    expect(regions[1]).toMatchObject({
      shotId: 'shot-tail',
      startFrame: 72,
      endFrameExclusive: 72,
      empty: true,
    })
    expect(shotRegionAtFrame(regions, 71, 72).shotId).toBe('shot-open')
    // Terminal frame resolves to the last (terminal) region.
    expect(shotRegionAtFrame(regions, 72, 72).shotId).toBe('shot-tail')
  })

  it('resolves frames half-open: a boundary frame belongs to the shot starting there', () => {
    const regions = deriveShotRegions(threeShotClip())
    expect(shotRegionAtFrame(regions, 0, 72).shotId).toBe('shot-open')
    expect(shotRegionAtFrame(regions, 23, 72).shotId).toBe('shot-open')
    expect(shotRegionAtFrame(regions, 24, 72).shotId).toBe('shot-push')
    expect(shotRegionAtFrame(regions, 72, 72).shotId).toBe('shot-return')
  })
})

describe('ensureShotCutIds', () => {
  it('assigns deterministic ids only where missing and never rewrites existing ones', () => {
    const legacy = threeShotClip({
      cameraCuts: [
        { frame: 0, cameraId: 'camera-wide' },
        { frame: 24, cameraId: 'camera-hero', id: 'shot-custom' },
        { frame: 48, cameraId: 'camera-wide' },
      ],
    })
    const ensured = ensureShotCutIds(legacy)
    expect(ensured.cameraCuts?.map((cut) => cut.id)).toEqual([
      'clip-shots-shot-0',
      'shot-custom',
      'clip-shots-shot-2',
    ])
    // Input untouched.
    expect(legacy.cameraCuts?.[0].id).toBeUndefined()
    // Idempotent.
    expect(ensureShotCutIds(ensured).cameraCuts).toEqual(ensured.cameraCuts)
  })

  it('suffixes generated ids on collision and throws on a blank factory id', () => {
    const colliding = threeShotClip({
      cameraCuts: [
        { frame: 0, cameraId: 'camera-wide', id: 'clip-shots-shot-2' },
        { frame: 24, cameraId: 'camera-hero' },
        { frame: 48, cameraId: 'camera-wide' },
      ],
    })
    const ensured = ensureShotCutIds(colliding)
    expect(ensured.cameraCuts?.map((cut) => cut.id)).toEqual([
      'clip-shots-shot-2',
      'clip-shots-shot-1',
      'clip-shots-shot-2-2',
    ])
    expect(() => ensureShotCutIds(colliding, () => ' ')).toThrow(/empty id/)
  })
})

describe('splitShotRegion', () => {
  it('splits a shot mid-range inheriting camera and grouping for the new half', () => {
    const clip = threeShotClip()
    const result = splitShotRegion(clip, {
      atFrame: 36,
      newShotId: 'shot-push-b',
      name: 'Push B',
    })
    expect(result.ok).toBe(true)
    expect(result.nextClip?.cameraCuts).toEqual([
      { frame: 0, cameraId: 'camera-wide', id: 'shot-open', name: 'Open', groupId: 'act-1' },
      { frame: 24, cameraId: 'camera-hero', id: 'shot-push', name: 'Push' },
      { frame: 36, cameraId: 'camera-hero', id: 'shot-push-b', name: 'Push B' },
      { frame: 48, cameraId: 'camera-wide', id: 'shot-return', name: 'Return' },
    ])
    const regions = deriveShotRegions(result.nextClip as AnimationClip)
    expect(regions.map((r) => [r.startFrame, r.endFrameExclusive])).toEqual([
      [0, 24],
      [24, 36],
      [36, 48],
      [48, 72],
    ])
    // Original clip untouched.
    expect(clip.cameraCuts).toHaveLength(3)
  })

  it('creates the frame-0 cut when splitting the implicit no-cuts shot', () => {
    const clip = threeShotClip({ cameraCuts: undefined })
    const result = splitShotRegion(clip, {
      atFrame: 10,
      cameraId: 'camera-wide',
      newShotId: 'shot-second',
      baseShotId: 'shot-first',
    })
    expect(result.ok).toBe(true)
    expect(result.nextClip?.cameraCuts).toEqual([
      { frame: 0, cameraId: 'camera-wide', id: 'shot-first' },
      { frame: 10, cameraId: 'camera-wide', id: 'shot-second' },
    ])
  })

  it('allows a split at the end frame, deriving the empty terminal shot', () => {
    const result = splitShotRegion(threeShotClip(), {
      atFrame: 72,
      newShotId: 'shot-tail',
    })
    expect(result.ok).toBe(true)
    const regions = deriveShotRegions(result.nextClip as AnimationClip)
    expect(regions[regions.length - 1]).toMatchObject({
      shotId: 'shot-tail',
      startFrame: 72,
      endFrameExclusive: 72,
      empty: true,
      cameraId: 'camera-wide',
    })
  })

  it('rejects existing cut frames, duplicate ids and a camera-less implicit split', () => {
    const clip = threeShotClip()
    expect(splitShotRegion(clip, { atFrame: 24, newShotId: 'x' })).toMatchObject({ ok: false })
    expect(
      splitShotRegion(clip, { atFrame: 36, newShotId: 'shot-open' }).errors.join(' '),
    ).toMatch(/already exists/)
    expect(splitShotRegion(clip, { atFrame: 99, newShotId: 'x' }).ok).toBe(false)
    const implicit = threeShotClip({ cameraCuts: undefined })
    const noCamera = splitShotRegion(implicit, { atFrame: 10, newShotId: 'x' })
    expect(noCamera.ok).toBe(false)
    expect(noCamera.errors.join(' ')).toMatch(/needs a cameraId/)
    expect(noCamera.nextClip).toBeNull()
  })
})

describe('renameShotRegion / setShotGroup', () => {
  it('renames, trims, clears, and refuses unknown or implicit shots', () => {
    const clip = threeShotClip()
    const renamed = renameShotRegion(clip, 'shot-push', '  Push-in  ')
    expect(renamed.ok).toBe(true)
    expect(renamed.nextClip?.cameraCuts?.[1].name).toBe('Push-in')

    const cleared = renameShotRegion(clip, 'shot-push', '')
    expect(cleared.ok).toBe(true)
    expect(cleared.nextClip?.cameraCuts?.[1]).not.toHaveProperty('name')

    const grouped = setShotGroup(clip, 'shot-push', 'act-2')
    expect(grouped.nextClip?.cameraCuts?.[1].groupId).toBe('act-2')
    const ungrouped = setShotGroup(grouped.nextClip as AnimationClip, 'shot-push', null)
    expect(ungrouped.nextClip?.cameraCuts?.[1]).not.toHaveProperty('groupId')

    expect(renameShotRegion(clip, 'shot-nope', 'X').ok).toBe(false)
    const implicit = threeShotClip({ cameraCuts: undefined })
    expect(renameShotRegion(implicit, 'shot-0', 'X').errors.join(' ')).toMatch(/no persisted id/)
  })
})

describe('planShotReorder', () => {
  const NEW_ORDER = ['shot-return', 'shot-open', 'shot-push']

  it('translates every lane piecewise, previews boundaries, and keeps cue attachments', () => {
    const clip = threeShotClip()
    const plan = planShotReorder(clip, NEW_ORDER)
    expect(plan.ok).toBe(true)
    expect(plan.errors).toEqual([])
    expect(plan.boundaryChanges).toEqual([
      { shotId: 'shot-return', fromStartFrame: 48, toStartFrame: 0, fromEndFrameExclusive: 72, toEndFrameExclusive: 24 },
      { shotId: 'shot-open', fromStartFrame: 0, toStartFrame: 24, fromEndFrameExclusive: 24, toEndFrameExclusive: 48 },
      { shotId: 'shot-push', fromStartFrame: 24, toStartFrame: 48, fromEndFrameExclusive: 48, toEndFrameExclusive: 72 },
    ])
    const next = plan.nextClip as AnimationClip
    // Pose keys: open +24, push +24, return -48.
    expect(poseFrames(next)).toEqual([0, 12, 24, 36, 48, 60])
    expect(next.tracks[0].keys.map((k) => k.position.x)).toEqual([48, 60, 0, 12, 24, 36])
    // Cuts rebuilt in new order; metadata travels with its shot.
    expect(next.cameraCuts).toEqual([
      { frame: 0, cameraId: 'camera-wide', id: 'shot-return', name: 'Return' },
      { frame: 24, cameraId: 'camera-wide', id: 'shot-open', name: 'Open', groupId: 'act-1' },
      { frame: 48, cameraId: 'camera-hero', id: 'shot-push', name: 'Push' },
    ])
    // Markers keep ids/names; the boundary marker at 24 rode shot-push to 48.
    expect(next.markers).toEqual([
      { id: 'm-open', name: 'Open beat', frame: 36 },
      { id: 'm-boundary', name: 'Boundary beat', frame: 48 },
      { id: 'm-return', name: 'Return beat', frame: 12 },
    ])
    // Camera lane: keys and the same-region hold translate together.
    expect(next.cameraTracks?.[0].keys.map((k) => [k.frame, k.hold])).toEqual([
      [48, 4],
      [60, undefined],
    ])
    // Texture + property cues ride their shots.
    expect(next.textureKeys).toEqual([{ frame: 60, textureId: 'tex-a', variantId: 'tex-a2' }])
    expect(next.propertyTracks?.[0].keys).toEqual([
      { frame: 12, value: true },
      { frame: 24, value: true },
      { frame: 54, value: false },
    ])
    expect(plan.movedKeyCount).toBeGreaterThan(0)
    // Input not mutated.
    expect(poseFrames(clip)).toEqual([0, 12, 24, 36, 48, 60])
  })

  it('inverse reorder restores the original clip exactly', () => {
    const clip = threeShotClip()
    const forward = planShotReorder(clip, NEW_ORDER)
    expect(forward.ok).toBe(true)
    const back = planShotReorder(forward.nextClip as AnimationClip, [
      'shot-open',
      'shot-push',
      'shot-return',
    ])
    expect(back.ok).toBe(true)
    expect(back.nextClip).toEqual(clip)
  })

  it('is an identity plan for a single implicit shot', () => {
    const clip = threeShotClip({ cameraCuts: undefined })
    const plan = planShotReorder(clip, [])
    expect(plan.ok).toBe(true)
    expect(plan.nextClip).toEqual(clip)
    expect(plan.movedKeyCount).toBe(0)
  })

  it('refuses non-permutations, unknown shots and missing persisted ids', () => {
    const clip = threeShotClip()
    expect(planShotReorder(clip, ['shot-open', 'shot-push']).errors.map((e) => e.code)).toContain('not-a-permutation')
    expect(planShotReorder(clip, ['shot-open', 'shot-push', 'shot-nope']).errors.map((e) => e.code)).toContain('unknown-shot')
    const legacy = threeShotClip({
      cameraCuts: [
        { frame: 0, cameraId: 'camera-wide' },
        { frame: 24, cameraId: 'camera-hero' },
      ],
    })
    const missing = planShotReorder(legacy, ['shot-0', 'shot-1'])
    expect(missing.ok).toBe(false)
    expect(missing.errors.map((e) => e.code)).toContain('missing-shot-id')
    expect(missing.nextClip).toBeNull()
  })

  it('refuses when a terminal key would collide with a moved first key', () => {
    const clip = threeShotClip()
    clip.tracks[0].keys.push(poseKey(72))
    const plan = planShotReorder(clip, NEW_ORDER)
    expect(plan.ok).toBe(false)
    expect(plan.collisions).toContainEqual({
      laneId: 'pose:part-door',
      targetFrame: 24,
      sourceFrames: [0, 72],
    })
  })

  it('refuses moving the zero-length terminal shot interior', () => {
    const clip = threeShotClip({
      cameraCuts: [
        { frame: 0, cameraId: 'camera-wide', id: 'shot-open' },
        { frame: 24, cameraId: 'camera-hero', id: 'shot-push' },
        { frame: 72, cameraId: 'camera-wide', id: 'shot-tail' },
      ],
    })
    const plan = planShotReorder(clip, ['shot-open', 'shot-tail', 'shot-push'])
    expect(plan.ok).toBe(false)
    expect(plan.errors.map((e) => e.code)).toContain('empty-shot-reorder')
  })

  it('refuses holds crossing a shot boundary and warns on crossing eased segments', () => {
    const clip = threeShotClip()
    clip.cameraTracks![0].keys[0].hold = 30 // 24+30 crosses into shot-return at 48
    const plan = planShotReorder(clip, NEW_ORDER)
    expect(plan.ok).toBe(false)
    expect(plan.errors.map((e) => e.code)).toContain('hold-crosses-shot-boundary')

    const eased = threeShotClip()
    eased.cameraTracks![0].keys[0].easing = 'eased'
    eased.cameraTracks![0].keys[1].frame = 60 // segment 24->60 crosses the 48 boundary
    const easedPlan = planShotReorder(eased, NEW_ORDER)
    expect(easedPlan.ok).toBe(true)
    expect(easedPlan.warnings.map((w) => w.code)).toContain('crossing-eased-segment')
  })
})

describe('stretch and rate conversion delegate to the M04 planner', () => {
  it('planShotStretch matches planTimeRemap stretch-interval exactly', () => {
    const clip = threeShotClip()
    const stretch = planShotStretch(clip, 'shot-push', 48)
    const direct = planTimeRemap(clip, {
      kind: 'stretch-interval',
      startFrame: 24,
      endFrameExclusive: 48,
      durationFrames: 48,
    })
    expect(stretch.ok).toBe(true)
    expect(stretch.plan?.ok).toBe(direct.ok)
    expect(stretch.plan?.counts).toEqual(direct.counts)
    expect(stretch.plan?.before).toEqual(direct.before)
    expect(stretch.plan?.after).toEqual(direct.after)
    expect(stretch.plan?.nextClip).toEqual(direct.nextClip)
    expect(stretch.plan?.after?.endFrame).toBe(96)
  })

  it('planShotStretch refuses unknown and zero-length shots', () => {
    const clip = threeShotClip({
      cameraCuts: [
        { frame: 0, cameraId: 'camera-wide', id: 'shot-open' },
        { frame: 72, cameraId: 'camera-hero', id: 'shot-tail' },
      ],
    })
    expect(planShotStretch(clip, 'shot-nope', 12).ok).toBe(false)
    const tail = planShotStretch(clip, 'shot-tail', 12)
    expect(tail.ok).toBe(false)
    expect(tail.errors.join(' ')).toMatch(/zero-length/)
    expect(planShotStretch(clip, 'shot-open', 0).ok).toBe(false)
  })

  it('planClipRateConversion preserves exact duration (648@24 -> 1620@60)', () => {
    const clip = threeShotClip({ endFrame: 648, cameraCuts: undefined })
    const conversion = planClipRateConversion(clip, 60)
    expect(conversion.ok).toBe(true)
    expect(conversion.plan?.before?.durationSeconds).toEqual({ numerator: 27, denominator: 1 })
    expect(conversion.plan?.after).toMatchObject({ fps: 60, endFrame: 1620 })
    expect(conversion.plan?.after?.durationSeconds).toEqual({ numerator: 27, denominator: 1 })
    expect(planClipRateConversion(clip, 25 as never).ok).toBe(false)
  })
})

describe('session undo and archive round-trip', () => {
  function shotsDocument(): ProjectDocument {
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
        { id: 'camera-wide', name: 'Wide', position: { x: 0, y: 1, z: 10 }, target: { x: 0, y: 0, z: 0 }, projection: 'perspective', fovDegrees: 50 },
        { id: 'camera-hero', name: 'Hero', position: { x: 0, y: 1, z: 5 }, target: { x: 0, y: 0, z: 0 }, projection: 'perspective', fovDegrees: 50 },
      ],
      // No texture pages in this fixture document, so the texture lane is
      // dropped here (pure reorder tests above still exercise it).
      clips: [threeShotClip({ textureKeys: undefined })],
    })
  }

  function replaceClipEdit(clipId: string, nextClip: AnimationClip) {
    return (document: ProjectDocument): ProjectDocument => ({
      ...document,
      clips: document.clips.map((clip) => (clip.id === clipId ? nextClip : clip)),
    })
  }

  it('split/rename/reorder each apply as one undoable edit', () => {
    const document = shotsDocument()
    const session = new EditorSession(document)
    const clip = document.clips[0]

    const split = splitShotRegion(clip, { atFrame: 36, newShotId: 'shot-push-b', name: 'Push B' })
    expect(split.ok).toBe(true)
    session.apply(replaceClipEdit(clip.id, split.nextClip as AnimationClip))

    const renamed = renameShotRegion(split.nextClip as AnimationClip, 'shot-push-b', 'Push-in B')
    expect(renamed.ok).toBe(true)
    session.apply(replaceClipEdit(clip.id, renamed.nextClip as AnimationClip))

    const reordered = planShotReorder(renamed.nextClip as AnimationClip, [
      'shot-return',
      'shot-open',
      'shot-push',
      'shot-push-b',
    ])
    expect(reordered.ok).toBe(true)
    session.apply(replaceClipEdit(clip.id, reordered.nextClip as AnimationClip))
    expect(session.revision).toBe(3)
    expect(validateProjectDocument(session.document)).toEqual([])

    expect(session.undo()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document.clips[0]).toEqual(document.clips[0])
  })

  it('editor cut edits preserve shot metadata (insert/retime/remove)', () => {
    const document = shotsDocument()
    const inserted = insertCameraCut(document, 'clip-shots', {
      frame: 36,
      cameraId: 'camera-hero',
      id: 'shot-inserted',
      name: 'Inserted',
      groupId: 'act-2',
    })
    expect(inserted.clips[0].cameraCuts?.find((c) => c.frame === 36)).toEqual({
      frame: 36,
      cameraId: 'camera-hero',
      id: 'shot-inserted',
      name: 'Inserted',
      groupId: 'act-2',
    })
    // Pre-existing metadata survives the insert untouched.
    expect(inserted.clips[0].cameraCuts?.[0]).toEqual({
      frame: 0,
      cameraId: 'camera-wide',
      id: 'shot-open',
      name: 'Open',
      groupId: 'act-1',
    })
    const retimed = retimeCameraCut(inserted, 'clip-shots', 36, 40)
    expect(retimed.clips[0].cameraCuts?.find((c) => c.frame === 40)).toEqual({
      frame: 40,
      cameraId: 'camera-hero',
      id: 'shot-inserted',
      name: 'Inserted',
      groupId: 'act-2',
    })
    const removed = removeCameraCut(retimed, 'clip-shots', 40)
    expect(removed.clips[0].cameraCuts).toEqual(document.clips[0].cameraCuts)
    expect(() =>
      insertCameraCut(document, 'clip-shots', {
        frame: 36,
        cameraId: 'camera-hero',
        id: 'shot-open',
      }),
    ).toThrow(/already exists/)
  })

  it('round-trips shot metadata through the archive; legacy cuts stay bare', () => {
    const document = shotsDocument()
    const reopened = decodeProjectArchive(encodeProjectArchive(document))
    expect(reopened.clips[0].cameraCuts).toEqual(document.clips[0].cameraCuts)
    expect(validateProjectDocument(reopened)).toEqual([])

    const legacy = threeShotClip({
      textureKeys: undefined,
      cameraCuts: [
        { frame: 0, cameraId: 'camera-wide' },
        { frame: 72, cameraId: 'camera-hero' },
      ],
    })
    const legacyDoc = { ...document, clips: [legacy] }
    const reopenedLegacy = decodeProjectArchive(encodeProjectArchive(legacyDoc))
    expect(reopenedLegacy.clips[0].cameraCuts).toEqual([
      { frame: 0, cameraId: 'camera-wide' },
      { frame: 72, cameraId: 'camera-hero' },
    ])
    expect(Object.keys(reopenedLegacy.clips[0].cameraCuts![0])).toEqual(['frame', 'cameraId'])
  })
})
