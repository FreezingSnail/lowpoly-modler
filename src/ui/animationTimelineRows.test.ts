import { describe, expect, it } from 'vitest'
import type { AnimationClip, PoseKey } from '../editor/animationTypes'
import {
  createGroup,
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import {
  buildTimelineRows,
  frameAtPointer,
  keyMoveError,
  planGroupedKeyMove,
  revealTimelineRowForNode,
  rowLockKey,
  rulerTicks,
  snapFrame,
  snapFrameToMarkers,
  visibleTimelineRows,
} from './animationTimelineRows'

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }

function key(frame: number): PoseKey {
  return { frame, position: { x: frame, y: 0, z: 0 }, rotation: { ...IDENTITY } }
}

function robotDocument(): ProjectDocument {
  const body = createGroup({ id: 'group-body', name: 'Body' })
  const thigh = createGroup({
    id: 'group-thigh',
    name: 'Left thigh',
    parentGroupId: body.id,
  })
  const shin = createGroup({
    id: 'group-shin',
    name: 'Left shin',
    parentGroupId: thigh.id,
  })
  const shinMesh = createPart({
    id: 'part-shin-mesh',
    name: 'Shin mesh',
    parentGroupId: shin.id,
  })
  const torsoMesh = createPart({
    id: 'part-torso',
    name: 'Torso mesh',
    parentGroupId: body.id,
  })
  const loose = createPart({ id: 'part-loose', name: 'Loose' })
  return createProject({
    groups: [body, thigh, shin],
    parts: [shinMesh, torsoMesh, loose],
  })
}

function walkClip(document: ProjectDocument): AnimationClip {
  void document
  return {
    id: 'clip-walk',
    name: 'Walk',
    endFrame: 24,
    loop: true,
    tracks: [
      { nodeId: 'group-shin', keys: [key(12)] },
      { nodeId: 'group-body', keys: [key(0), key(12), key(24)] },
      { nodeId: 'group-thigh', keys: [key(0), key(24)] },
    ],
  }
}

describe('buildTimelineRows', () => {
  it('orders keyed targets by scene tree with nesting depth', () => {
    const document = robotDocument()
    const rows = buildTimelineRows(document, walkClip(document), null)

    expect(rows.map((row) => row.nodeId)).toEqual([
      'group-body',
      'group-thigh',
      'group-shin',
    ])
    expect(rows.map((row) => row.depth)).toEqual([0, 1, 2])
    expect(rows.map((row) => row.name)).toEqual([
      'Body',
      'Left thigh',
      'Left shin',
    ])
    expect(rows.map((row) => row.kind)).toEqual(['group', 'group', 'group'])
    expect(rows[0].frames).toEqual([0, 12, 24])
    expect(rows.every((row) => row.keyed)).toBe(true)
  })

  it('inserts the selected editable unkeyed target at its tree position', () => {
    const document = robotDocument()
    const rows = buildTimelineRows(document, walkClip(document), 'part-torso')

    // Torso mesh is a direct part of Body, after the thigh subtree.
    expect(rows.map((row) => row.nodeId)).toEqual([
      'group-body',
      'group-thigh',
      'group-shin',
      'part-torso',
    ])
    const torso = rows[3]
    expect(torso.keyed).toBe(false)
    expect(torso.frames).toEqual([])
    expect(torso.depth).toBe(1)
    expect(torso.kind).toBe('part')
  })

  it('omits unkeyed non-selected targets and a non-editable selection', () => {
    const document = robotDocument()
    const rows = buildTimelineRows(document, walkClip(document), null)
    expect(rows.map((row) => row.nodeId)).not.toContain('part-loose')
    expect(rows.map((row) => row.nodeId)).not.toContain('part-torso')
    expect(rows.map((row) => row.nodeId)).not.toContain('part-shin-mesh')
  })

  it('keeps orphaned keyed tracks visible at the end', () => {
    const document = robotDocument()
    const clip: AnimationClip = {
      ...walkClip(document),
      tracks: [
        ...walkClip(document).tracks,
        { nodeId: 'part-gone', keys: [key(6)] },
      ],
    }
    const rows = buildTimelineRows(document, clip, null)
    const orphan = rows[rows.length - 1]
    expect(orphan.nodeId).toBe('part-gone')
    expect(orphan.kind).toBe('unknown')
    expect(orphan.keyed).toBe(true)
    expect(orphan.frames).toEqual([6])
  })

  it('returns no rows without an active clip', () => {
    expect(buildTimelineRows(robotDocument(), null, 'part-loose')).toEqual([])
  })
})

describe('frame math', () => {
  it('snaps to whole frames inside the clip range', () => {
    expect(snapFrame(2.4, 24)).toBe(2)
    expect(snapFrame(2.6, 24)).toBe(3)
    expect(snapFrame(-5, 24)).toBe(0)
    expect(snapFrame(99, 24)).toBe(24)
    expect(snapFrame(Number.NaN, 24)).toBe(0)
  })

  it('resolves pointer positions to whole frames clamped to the track', () => {
    expect(frameAtPointer(100, 100, 200, 24)).toBe(0)
    expect(frameAtPointer(150, 100, 200, 24)).toBe(6)
    expect(frameAtPointer(200, 100, 200, 24)).toBe(12)
    expect(frameAtPointer(50, 100, 200, 24)).toBe(0)
    expect(frameAtPointer(999, 100, 200, 24)).toBe(24)
    expect(frameAtPointer(150, 100, 0, 24)).toBe(0)
  })

  it('rejects occupied and out-of-range key moves with a clear reason', () => {
    const frames = [0, 12, 24]
    expect(keyMoveError(frames, 12, 24, 24, 'Door')).toContain(
      'Frame 24 already has a key for Door',
    )
    expect(keyMoveError(frames, 12, 25, 24, 'Door')).toContain('outside')
    expect(keyMoveError(frames, 12, 6, 24, 'Door')).toBeNull()
    expect(keyMoveError(frames, 12, 12, 24, 'Door')).toBeNull()
  })

  it('bounds ruler ticks for long clips while keeping six-frame spacing short', () => {
    expect(rulerTicks(24)).toEqual([0, 6, 12, 18, 24])
    const long = rulerTicks(10000)
    expect(long.length).toBeLessThanOrEqual(41)
    expect(long[0]).toBe(0)
    expect(long[long.length - 1]).toBeLessThanOrEqual(10000)
    const step = long[1] - long[0]
    expect(long.every((tick, index) => tick === index * step)).toBe(true)
  })
})

describe('camera lane rows (FL8.10)', () => {
  const cameraKey = (frame: number) => ({
    frame,
    eye: { x: 0, y: 2, z: 10 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    focus: 10,
    fovDegrees: 50,
  })

  function documentWithCameras(): ProjectDocument {
    const base = robotDocument()
    return {
      ...base,
      cameras: [
        {
          id: 'camera-hero',
          name: 'Hero cam',
          position: { x: 0, y: 2, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 50,
        },
        {
          id: 'part-torso',
          name: 'Node-named cam',
          position: { x: 0, y: 0, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 45,
        },
      ],
    }
  }

  it('appends keyed camera rows after node rows in clip order', () => {
    const document = documentWithCameras()
    const clip: AnimationClip = {
      ...walkClip(document),
      cameraTracks: [
        { cameraId: 'camera-hero', keys: [cameraKey(0), cameraKey(24)] },
      ],
    }
    const rows = buildTimelineRows(document, clip, null)
    const cameraRow = rows[rows.length - 1]
    expect(cameraRow).toMatchObject({
      kind: 'camera',
      cameraId: 'camera-hero',
      name: 'Hero cam',
      depth: 0,
      keyed: true,
      frames: [0, 24],
    })
  })

  it('keeps a node and camera with the same id string as independent rows', () => {
    const document = documentWithCameras()
    const clip: AnimationClip = {
      ...walkClip(document),
      cameraTracks: [
        { cameraId: 'part-torso', keys: [cameraKey(12)] },
      ],
    }
    const rows = buildTimelineRows(document, clip, 'part-torso')
    const nodeRow = rows.find(
      (row) => row.kind !== 'camera' && row.nodeId === 'part-torso',
    )
    const cameraRow = rows.find((row) => row.kind === 'camera')
    expect(nodeRow).toBeDefined()
    expect(nodeRow?.kind).toBe('part')
    expect(nodeRow?.frames).toEqual([])
    expect(cameraRow).toMatchObject({
      kind: 'camera',
      cameraId: 'part-torso',
      nodeId: 'part-torso',
      name: 'Node-named cam',
      keyed: true,
      frames: [12],
    })
  })

  it('lists orphaned camera tracks and the selected unkeyed camera', () => {
    const document = documentWithCameras()
    const clip: AnimationClip = {
      ...walkClip(document),
      cameraTracks: [
        { cameraId: 'camera-removed', keys: [cameraKey(6)] },
      ],
    }
    const rows = buildTimelineRows(document, clip, null, 'camera-hero')
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'camera',
          cameraId: 'camera-removed',
          name: 'camera-removed',
          keyed: true,
          frames: [6],
        }),
        expect.objectContaining({
          kind: 'camera',
          cameraId: 'camera-hero',
          name: 'Hero cam',
          keyed: false,
          frames: [],
        }),
      ]),
    )
  })
})


describe('timeline row reveal for shared selection (vxdf.8)', () => {
  it('scrolls only the matching rendered row into view without touching frame', () => {
    const makeRow = (
      nodeId: string,
      bucket: Array<{ block?: 'nearest' } | undefined>,
    ) => ({
      getAttribute(name: string): string | null {
        return name === 'data-animation-row-node-id' ? nodeId : null
      },
      scrollIntoView(options?: { block?: 'nearest' }): void {
        bucket.push(options)
      },
    })
    const bodyBucket: Array<{ block?: 'nearest' } | undefined> = []
    const selectedBucket: Array<{ block?: 'nearest' } | undefined> = []
    const root = {
      querySelectorAll(selector: string) {
        expect(selector).toBe('.timeline-row[data-animation-row-node-id]')
        return [
          makeRow('group-body', bodyBucket),
          makeRow('part-shin', selectedBucket),
        ]
      },
    }
    expect(revealTimelineRowForNode(root, 'part-shin')).toBe(true)
    expect(selectedBucket).toEqual([{ block: 'nearest' }])
    expect(bodyBucket).toEqual([])
    expect(revealTimelineRowForNode(root, 'missing')).toBe(false)
    expect(revealTimelineRowForNode(root, null)).toBe(false)
    expect(revealTimelineRowForNode(null, 'part-shin')).toBe(false)
    expect(selectedBucket).toEqual([{ block: 'nearest' }])
  })
})

describe('property lane rows (M03)', () => {
  it('appends sorted property rows with scalar curve points and stepped diamonds data', () => {
    const document = robotDocument()
    document.materials = [{ id: 'mat-eye', name: 'Eye', color: [40, 30, 20, 255] }]
    const clip: AnimationClip = {
      id: 'clip-wake',
      name: 'Wake',
      endFrame: 24,
      loop: false,
      tracks: [],
      propertyTracks: [
        {
          targetKind: 'node',
          targetId: 'part-torso',
          property: 'visible',
          keys: [{ frame: 0, value: true }, { frame: 12, value: false }],
        },
        {
          targetKind: 'material',
          targetId: 'mat-eye',
          property: 'emissiveStrength',
          keys: [{ frame: 0, value: 0 }, { frame: 24, value: 16 }],
        },
        {
          targetKind: 'material',
          targetId: 'mat-gone',
          property: 'emissive',
          keys: [{ frame: 6, value: [1, 0, 0] }],
        },
      ],
    }
    const rows = buildTimelineRows(document, clip, null)
    const propertyRows = rows.filter((r) => r.kind === 'property')
    expect(propertyRows.map((r) => [r.propertyTargetKind, r.nodeId, r.property])).toEqual([
      ['material', 'mat-eye', 'emissiveStrength'],
      ['material', 'mat-gone', 'emissive'],
      ['node', 'part-torso', 'visible'],
    ])
    const strength = propertyRows[0]
    expect(strength.name).toBe('Eye · emissiveStrength')
    expect(strength.frames).toEqual([0, 24])
    expect(strength.curve).toEqual([
      { frame: 0, value01: 0 },
      { frame: 24, value01: 0.5 },
    ])
    // Stepped/RGB lanes carry diamonds but no polyline.
    expect(propertyRows[1].curve).toEqual([])
    expect(propertyRows[1].name).toBe('mat-gone · emissive')
    expect(propertyRows[2].curve).toEqual([])
    expect(propertyRows[2].name).toBe('Torso mesh · visible')
  })
})

describe('visibleTimelineRows (M05 track folders)', () => {
  it('hides descendants of collapsed groups and keeps depth-0 lanes', () => {
    const document = robotDocument()
    const clip = walkClip(document)
    clip.tracks.push({ nodeId: 'part-torso', keys: [key(6)] })
    const rows = buildTimelineRows(document, clip, null)
    expect(rows.map((r) => r.nodeId)).toEqual([
      'group-body', 'group-thigh', 'group-shin', 'part-torso',
    ])
    expect(visibleTimelineRows(rows, new Set())).toBe(rows)
    expect(
      visibleTimelineRows(rows, new Set(['group-thigh'])).map((r) => r.nodeId),
    ).toEqual(['group-body', 'group-thigh', 'part-torso'])
    expect(
      visibleTimelineRows(rows, new Set(['group-body'])).map((r) => r.nodeId),
    ).toEqual(['group-body'])
  })

  it('derives stable lock keys per row kind', () => {
    const document = robotDocument()
    const rows = buildTimelineRows(document, walkClip(document), null)
    expect(rowLockKey(rows[0])).toBe('node:group-body')
  })
})

describe('snapFrameToMarkers (M05)', () => {
  it('snaps within tolerance, ties to the earlier marker, else unchanged', () => {
    expect(snapFrameToMarkers(13, [12, 24], 3)).toBe(12)
    expect(snapFrameToMarkers(18, [12, 24], 6)).toBe(12)
    expect(snapFrameToMarkers(18, [12, 24], 5)).toBe(18)
    expect(snapFrameToMarkers(12, [12, 24], 0)).toBe(12)
    expect(snapFrameToMarkers(5, [], 3)).toBe(5)
  })
})

describe('planGroupedKeyMove (M05)', () => {
  function moveClip(): AnimationClip {
    return {
      id: 'clip-move',
      name: 'Move',
      endFrame: 48,
      loop: false,
      tracks: [
        { nodeId: 'part-a', keys: [key(0), key(12), key(24)] },
        { nodeId: 'part-b', keys: [key(6), key(18)] },
      ],
      cameraTracks: [
        {
          cameraId: 'camera-wide',
          keys: [
            {
              frame: 12,
              eye: { x: 0, y: 1, z: 5 },
              rotation: { ...IDENTITY },
              focus: 5,
              fovDegrees: 50,
            },
          ],
        },
      ],
    }
  }

  it('moves a multi-lane key set as one clip replacement', () => {
    const clip = moveClip()
    const plan = planGroupedKeyMove(clip, [
      { targetKind: 'node', nodeId: 'part-a', fromFrame: 12, toFrame: 14 },
      { targetKind: 'node', nodeId: 'part-b', fromFrame: 6, toFrame: 8 },
      { targetKind: 'camera', nodeId: 'camera-wide', fromFrame: 12, toFrame: 14 },
    ])
    expect(plan.ok).toBe(true)
    expect(plan.nextClip?.tracks[0].keys.map((k) => k.frame)).toEqual([0, 14, 24])
    expect(plan.nextClip?.tracks[1].keys.map((k) => k.frame)).toEqual([8, 18])
    expect(plan.nextClip?.cameraTracks?.[0].keys.map((k) => k.frame)).toEqual([14])
    // Input untouched.
    expect(clip.tracks[0].keys.map((k) => k.frame)).toEqual([0, 12, 24])
  })

  it('allows destinations vacated by sibling set keys but rejects collisions', () => {
    const clip = moveClip()
    const swapish = planGroupedKeyMove(clip, [
      { targetKind: 'node', nodeId: 'part-a', fromFrame: 12, toFrame: 0 },
      { targetKind: 'node', nodeId: 'part-a', fromFrame: 0, toFrame: 12 },
    ])
    expect(swapish.ok).toBe(true)
    const ontoStationary = planGroupedKeyMove(clip, [
      { targetKind: 'node', nodeId: 'part-a', fromFrame: 12, toFrame: 24 },
    ])
    expect(ontoStationary.ok).toBe(false)
    expect(ontoStationary.errors.join(' ')).toMatch(/stationary/)
    const twoToSame = planGroupedKeyMove(clip, [
      { targetKind: 'node', nodeId: 'part-a', fromFrame: 0, toFrame: 6 },
      { targetKind: 'node', nodeId: 'part-a', fromFrame: 12, toFrame: 6 },
    ])
    expect(twoToSame.ok).toBe(false)
    expect(twoToSame.errors.join(' ')).toMatch(/land on frame 6/)
  })

  it('rejects locked lanes, missing sources and out-of-range destinations', () => {
    const clip = moveClip()
    const locked = planGroupedKeyMove(
      clip,
      [{ targetKind: 'node', nodeId: 'part-a', fromFrame: 12, toFrame: 14 }],
      { lockedRowKeys: ['node:part-a'] },
    )
    expect(locked.ok).toBe(false)
    expect(locked.errors.join(' ')).toMatch(/locked/)
    expect(planGroupedKeyMove(clip, [
      { targetKind: 'node', nodeId: 'part-a', fromFrame: 13, toFrame: 14 },
    ]).ok).toBe(false)
    expect(planGroupedKeyMove(clip, [
      { targetKind: 'node', nodeId: 'part-a', fromFrame: 24, toFrame: 49 },
    ]).ok).toBe(false)
    expect(planGroupedKeyMove(clip, [
      { targetKind: 'node', nodeId: 'part-missing', fromFrame: 0, toFrame: 1 },
    ]).ok).toBe(false)
    // Identity moves drop out instead of failing.
    const identity = planGroupedKeyMove(clip, [
      { targetKind: 'node', nodeId: 'part-a', fromFrame: 12, toFrame: 12 },
    ])
    expect(identity.ok).toBe(true)
    expect(identity.moves).toEqual([])
  })
})

describe('dense-key row sanity (M05 budgets)', () => {
  it('builds bounded row/frame counts for a dense clip and bounded ruler ticks', () => {
    const groups = [createGroup({ id: 'group-dense', name: 'Dense' })]
    const parts = Array.from({ length: 120 }, (_, index) =>
      createPart({
        id: `part-dense-${index}`,
        name: `Dense ${index}`,
        parentGroupId: 'group-dense',
      }),
    )
    const denseClip: AnimationClip = {
      id: 'clip-dense',
      name: 'Dense',
      endFrame: 480,
      loop: true,
      tracks: parts.map((part) => ({
        nodeId: part.id,
        keys: Array.from({ length: 40 }, (_, k) => key(k * 12)),
      })),
    }
    const document = createProject({ groups, parts, clips: [denseClip] })
    const rows = buildTimelineRows(document, denseClip, null)
    expect(rows).toHaveLength(120)
    expect(rows.reduce((sum, row) => sum + row.frames.length, 0)).toBe(4800)
    expect(rulerTicks(480)).toHaveLength(41)
    expect(rulerTicks(100000).length).toBeLessThanOrEqual(41)
  })
})

describe('buildTimelineRows layer identity (M06 repair)', () => {
  it('emits layer property rows with layerId and display-point curves', () => {
    const document = robotDocument()
    document.materials = [{ id: 'mat-eye', name: 'Eye', color: [40, 30, 20, 255] }]
    const clip: AnimationClip = {
      id: 'clip-layered',
      name: 'Layered',
      endFrame: 24,
      loop: false,
      tracks: [],
      propertyTracks: [
        {
          targetKind: 'material',
          targetId: 'mat-eye',
          property: 'emissiveStrength',
          keys: [{ frame: 0, value: 0 }, { frame: 24, value: 16 }],
        },
      ],
      layers: [
        {
          id: 'layer-glow',
          name: 'Glow',
          mode: 'override',
          weight: 1,
          propertyTracks: [
            {
              targetKind: 'material',
              targetId: 'mat-eye',
              property: 'emissiveStrength',
              keys: [
                { frame: 0, value: 0, easing: 'cubic' },
                { frame: 24, value: 32 },
              ],
            },
            {
              targetKind: 'node',
              targetId: 'part-torso',
              property: 'visible',
              keys: [{ frame: 0, value: false }],
            },
          ],
        },
      ],
    }
    const rows = buildTimelineRows(document, clip, null)
    const layerRows = rows.filter((row) => row.layerId !== undefined)
    expect(layerRows.map((row) => [row.layerId, row.property, row.frames])).toEqual([
      ['layer-glow', 'emissiveStrength', [0, 24]],
      ['layer-glow', 'visible', [0]],
    ])
    // Cubic scalar curve consumed via shared display points: endpoints
    // land on the descriptor domain bounds (0 -> 0, 32 -> 1).
    expect(layerRows[0].curve).toEqual([
      { frame: 0, value01: 0 },
      { frame: 24, value01: 1 },
    ])
    // Stepped layer lane carries diamonds only.
    expect(layerRows[1].curve).toEqual([])
    // Base lane row carries no layer identity.
    const baseRow = rows.find((row) => row.kind === 'property' && row.layerId === undefined)
    expect(baseRow?.property).toBe('emissiveStrength')
  })
})
