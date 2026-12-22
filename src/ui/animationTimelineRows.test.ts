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
  revealTimelineRowForNode,
  rulerTicks,
  snapFrame,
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
