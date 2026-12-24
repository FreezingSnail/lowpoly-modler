import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
  type Quaternion,
} from '../editor/document'
import { createPartViewState } from '../editor/editability'
import { EditorSession } from '../editor/session'
import { SUPPORTED_CLIP_FPS, type CameraPoseKey, type PoseKey } from '../editor/animationTypes'
import { planDocumentTimeRemap, type TimeRemapIssueCode } from '../editor/timeRemap'
import { validateEditBatch, type EditBatchResult, type TimeRemapDryRunSummary } from './editDsl'
import { TIME_REMAP_FPS_VALUES } from './editBatchDeclarations'
import { createLiveEditorApi, mapTimeRemapIssueCode, type LiveEditorApi } from './liveEditorApi'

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

function baseDocument(clips: ProjectDocument['clips'], locked = false): ProjectDocument {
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
    clips,
  })
}

/** Sparse-key 648-frame clip at 24 fps (fps omitted) for the round trip. */
const ROUND_TRIP_FRAMES = [0, 1, 2, 3, 5, 7, 12, 25, 100, 101, 647, 648]
function roundTripDocument(): ProjectDocument {
  return baseDocument([
    {
      id: 'clip-remap',
      name: 'Remap',
      endFrame: 648,
      loop: true,
      tracks: [{ nodeId: 'part-door', keys: ROUND_TRIP_FRAMES.map(poseKey) }],
    },
  ])
}

/** 240-frame clip carrying pose, camera+holds, cuts, markers and a property lane. */
function richDocument(locked = false, hold: number = 6): ProjectDocument {
  return baseDocument(
    [
      {
        id: 'clip-remap',
        name: 'Remap',
        endFrame: 240,
        loop: false,
        tracks: [{ nodeId: 'part-door', keys: [0, 60, 120, 200, 240].map(poseKey) }],
        cameraTracks: [
          {
            cameraId: 'camera-hero',
            keys: [cameraKey(0, { hold }), cameraKey(120), cameraKey(200, { hold: 3 })],
          },
        ],
        cameraCuts: [
          { frame: 0, cameraId: 'camera-wide' },
          { frame: 120, cameraId: 'camera-hero' },
        ],
        markers: [
          { id: 'm-a', name: 'A', frame: 60 },
          { id: 'm-b', name: 'B', frame: 60 },
          { id: 'm-c', name: 'C', frame: 200 },
        ],
        propertyTracks: [
          {
            targetKind: 'node',
            targetId: 'part-door',
            property: 'visible',
            keys: [
              { frame: 0, value: true },
              { frame: 200, value: false },
            ],
          },
        ],
      },
    ],
    locked,
  )
}

function setup(document: ProjectDocument): { session: EditorSession; api: LiveEditorApi } {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({}),
  })
  return { session, api }
}

const batch = (baseRevision: number, commands: unknown[]) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

const remap = (overrides: Record<string, unknown> = {}) => ({
  type: 'remap-clip-time',
  clipId: 'clip-remap',
  operation: { kind: 'convert-fps', targetFps: 60 },
  ...overrides,
})

function dryRuns(result: EditBatchResult): TimeRemapDryRunSummary[] {
  expect(result.ok).toBe(true)
  return (result as Extract<EditBatchResult, { ok: true }>).timeRemapDryRuns ?? []
}

function poseFrames(session: EditorSession): number[] {
  return session.document.clips[0].tracks[0].keys.map((key) => key.frame)
}

describe('remap-clip-time shape validation (M04 phase 2)', () => {
  it('rejects bad operation kinds, durations, fps, scopes and unknown fields', () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [remap({ operation: { kind: 'warp', targetFps: 60 } }), 'invalid-time-remap'],
      [
        remap({ operation: { kind: 'insert-gap', atFrame: 10, durationFrames: 0 } }),
        'invalid-time-remap',
      ],
      [remap({ operation: { kind: 'convert-fps', targetFps: 25 } }), 'invalid-time-remap'],
      [
        remap({
          operation: {
            kind: 'stretch-interval',
            startFrame: 120,
            endFrameExclusive: 120,
            durationFrames: 10,
          },
        }),
        'invalid-time-remap',
      ],
      [
        remap({ operation: { kind: 'insert-gap', atFrame: -1, durationFrames: 96 } }),
        'invalid-time-remap',
      ],
      [
        remap({
          operation: { kind: 'insert-gap', atFrame: 10, durationFrames: 96, bogus: 1 },
        }),
        'invalid-time-remap',
      ],
      [remap({ scope: { kind: 'selected', laneIds: [] } }), 'invalid-time-remap-scope'],
      [
        remap({ scope: { kind: 'selected', laneIds: ['pose:part-door', 'pose:part-door'] } }),
        'invalid-time-remap-scope',
      ],
      [remap({ scope: { kind: 'all', laneIds: ['pose:part-door'] } }), 'invalid-time-remap-scope'],
      [remap({ dryRun: 'yes' }), 'invalid-time-remap'],
      [remap({ lockedLaneIds: ['pose:part-door', 'pose:part-door'] }), 'invalid-time-remap'],
      [remap({ clipId: '' }), 'invalid-id'],
    ]
    for (const [command, code] of cases) {
      const issues = validateEditBatch(batch(0, [command]) as never)
      expect(issues.length, JSON.stringify(command)).toBeGreaterThan(0)
      expect(
        issues.map((issue) => issue.code),
        JSON.stringify(command),
      ).toContain(code)
    }
    expect(
      validateEditBatch(
        batch(0, [
          remap({
            operation: { kind: 'insert-gap', atFrame: 120, durationFrames: 96 },
            scope: { kind: 'selected', laneIds: ['pose:part-door'] },
            lockedLaneIds: ['camera:camera-hero'],
            dryRun: true,
          }),
        ]) as never,
      ),
    ).toEqual([])
  })

  it('pins the fps value list to the editor supported set', () => {
    expect([...TIME_REMAP_FPS_VALUES]).toEqual([...SUPPORTED_CLIP_FPS])
  })
})

describe('remap-clip-time issue-code mapping (M04 phase 2)', () => {
  it('maps every planner code, including the phase-1 repair codes', () => {
    const specMapped: Partial<Record<TimeRemapIssueCode, string>> = {
      'invalid-operation': 'invalid-time-remap',
      'invalid-options': 'invalid-time-remap',
      'key-collision': 'time-remap-key-collision',
      'locked-dependency': 'time-remap-locked',
      'displaced-frame-zero-cut': 'time-remap-frame-zero-cut',
      'over-budget': 'time-remap-over-budget',
      'unregistered-time-owner': 'time-remap-unregistered-owner',
      'empty-scope': 'invalid-time-remap-scope',
      'unknown-lane': 'invalid-time-remap-scope',
      'fps-conversion-requires-all-lanes': 'invalid-time-remap-scope',
      'out-of-range-after-remap': 'time-remap-out-of-range',
      'unknown-clip': 'unknown-clip',
      'frame-out-of-range': 'frame-out-of-range',
    }
    const verbatim: TimeRemapIssueCode[] = [
      'invalid-clip',
      'invalid-clip-fps',
      'duplicate-lane',
      'negative-time',
      'invalid-frame',
      'duplicate-source-frame',
      'invalid-camera-cuts',
      'range-overflow',
      'invalid-hold-rational',
      'hold-out-of-range',
      'unknown-locked-lane',
      'owner-kind-mismatch',
      'unsorted-lane',
      'remap-apply-failed',
      'rounding-displacement',
      'hold-rounding-displacement',
      'duration-quantization',
      'crossing-eased-segment',
      'identity-conversion',
    ]
    for (const [plannerCode, dslCode] of Object.entries(specMapped)) {
      expect(mapTimeRemapIssueCode(plannerCode as TimeRemapIssueCode)).toBe(dslCode)
    }
    for (const plannerCode of verbatim) {
      expect(mapTimeRemapIssueCode(plannerCode)).toBe(plannerCode)
    }
    // The apply-time digest/clock backstop (in-batch re-plan is binding;
    // this code is the direct-API guard mapped for completeness).
    expect(mapTimeRemapIssueCode('stale-plan')).toBe('stale-plan')
  })
})

describe('remap-clip-time dry run (M04 phase 2)', () => {
  it('returns a bounded summary at parity with the pure planner and mutates nothing', () => {
    const document = roundTripDocument()
    const { session, api } = setup(document)
    const before = JSON.stringify(session.document)
    const result = api.execute(batch(0, [remap({ dryRun: true })]))
    expect(session.revision).toBe(0)
    expect(JSON.stringify(session.document)).toBe(before)
    // No undo entry was created by the dry run.
    expect(session.undo()).toBe(false)

    const summaries = dryRuns(result)
    expect(summaries).toHaveLength(1)
    const summary = summaries[0]
    const plan = planDocumentTimeRemap(document, 'clip-remap', {
      kind: 'convert-fps',
      targetFps: 60,
    })
    expect(plan.ok).toBe(true)
    expect(summary.ok).toBe(true)
    expect(summary.clipId).toBe('clip-remap')
    expect(summary.digest).toBe(plan.digest)
    expect(summary.counts).toEqual(plan.counts)
    expect(summary.before).toEqual(plan.before)
    expect(summary.after).toEqual(plan.after)
    expect(summary.after?.endFrame).toBe(1620)
    expect(summary.errors).toEqual([])
    expect(summary.collisions).toEqual([])
    // Frame 1 @24 lands exactly halfway at 60 fps: the rounding warning rides along.
    expect(summary.warnings.length).toBeGreaterThan(0)
    expect(summary.warnings.some((w) => w.plannerCode === 'rounding-displacement')).toBe(true)
    expect(summary.warnings.some((w) => w.code === 'rounding-displacement')).toBe(true)
    // Lane discovery for scope building, one bounded row per lane.
    expect(summary.lanes).toContainEqual(
      expect.objectContaining({ laneId: 'pose:part-door', ownerKind: 'pose-track', keyCount: 12 }),
    )
    expect(summary.omittedLaneCount).toBe(0)
  })

  it('reports unknown clips, unknown lanes and repair refusals in the summary instead of failing', () => {
    const { session, api } = setup(richDocument())
    const result = api.execute(
      batch(0, [
        remap({ clipId: 'clip-gone', dryRun: true }),
        remap({
          dryRun: true,
          operation: { kind: 'insert-gap', atFrame: 120, durationFrames: 96 },
          scope: { kind: 'selected', laneIds: ['pose:nope'] },
        }),
      ]),
    )
    const [unknownClip, unknownLane] = dryRuns(result)
    expect(unknownClip.ok).toBe(false)
    expect(unknownClip.errors).toContainEqual(
      expect.objectContaining({ code: 'unknown-clip', plannerCode: 'unknown-clip' }),
    )
    expect(unknownClip.before).toBeNull()
    expect(unknownLane.ok).toBe(false)
    expect(unknownLane.errors).toContainEqual(
      expect.objectContaining({
        code: 'invalid-time-remap-scope',
        plannerCode: 'unknown-lane',
        laneId: 'pose:nope',
      }),
    )
    expect(session.revision).toBe(0)
  })

  it('surfaces the fractional-hold repair refusal in the summary without throwing', () => {
    // A finite 100/3 hold is archive-shaped but has no exact rational
    // within denominator 1e12: the planner refuses it codedly
    // (`invalid-hold-rational`, phase-1 repair) instead of throwing.
    const { api } = setup(richDocument(false, 100 / 3))
    const [summary] = dryRuns(
      api.execute(
        batch(0, [
          remap({
            dryRun: true,
            operation: { kind: 'insert-gap', atFrame: 120, durationFrames: 96 },
          }),
        ]),
      ),
    )
    expect(summary.ok).toBe(false)
    expect(summary.errors).toContainEqual(
      expect.objectContaining({
        code: 'invalid-hold-rational',
        plannerCode: 'invalid-hold-rational',
        laneId: 'camera:camera-hero',
      }),
    )
  })
})

describe('remap-clip-time apply (M04 phase 2)', () => {
  it('converts 24→60→24 on sparse keys with one undo step each way', () => {
    const { session, api } = setup(roundTripDocument())
    const up = api.execute(batch(session.revision, [remap()]))
    expect(up.ok).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.document.clips[0].fps).toBe(60)
    expect(session.document.clips[0].endFrame).toBe(1620)
    expect(session.document.clips[0].loop).toBe(true)
    const converted = poseFrames(session)
    expect(converted).toHaveLength(ROUND_TRIP_FRAMES.length)
    expect(converted[0]).toBe(0)
    expect(converted[converted.length - 1]).toBe(1620)

    // One undo restores keys and clock together; redo re-applies exactly.
    expect(session.undo()).toBe(true)
    expect(session.document.clips[0].endFrame).toBe(648)
    expect(session.document.clips[0]).not.toHaveProperty('fps')
    expect(poseFrames(session)).toEqual(ROUND_TRIP_FRAMES)
    expect(session.redo()).toBe(true)
    expect(poseFrames(session)).toEqual(converted)

    const revisionBeforeDown = session.revision
    const down = api.execute(
      batch(session.revision, [
        remap({ operation: { kind: 'convert-fps', targetFps: 24 } }),
      ]),
    )
    expect(down.ok).toBe(true)
    expect(session.revision).toBe(revisionBeforeDown + 1)
    expect(session.document.clips[0].fps).toBe(24)
    expect(session.document.clips[0].endFrame).toBe(648)
    expect(poseFrames(session)).toEqual(ROUND_TRIP_FRAMES)
  })

  it('ripples a 4-second insert across every later cue (96 frames at 24 fps)', () => {
    const { session, api } = setup(richDocument())
    const result = api.execute(
      batch(0, [
        remap({ operation: { kind: 'insert-gap', atFrame: 120, durationFrames: 96 } }),
      ]),
    )
    expect(result.ok).toBe(true)
    expect(session.revision).toBe(1)
    const clip = session.document.clips[0]
    expect(clip.endFrame).toBe(336)
    expect(poseFrames(session)).toEqual([0, 60, 216, 296, 336])
    expect(clip.cameraTracks?.[0].keys.map((key) => key.frame)).toEqual([0, 216, 296])
    // Holds ride the same mapping: key 200 keeps its 3-frame hold at 296.
    expect(clip.cameraTracks?.[0].keys[2].hold).toBe(3)
    expect(clip.cameraCuts?.map((cut) => cut.frame)).toEqual([0, 216])
    expect(clip.markers?.map((marker) => marker.frame)).toEqual([60, 60, 296])
    expect(clip.propertyTracks?.[0].keys.map((key) => key.frame)).toEqual([0, 296])
  })

  it('honours an explicit selected lane scope and leaves other lanes untouched', () => {
    const { session, api } = setup(richDocument())
    const result = api.execute(
      batch(0, [
        remap({
          operation: { kind: 'insert-gap', atFrame: 120, durationFrames: 96 },
          scope: { kind: 'selected', laneIds: ['pose:part-door'] },
        }),
      ]),
    )
    expect(result.ok).toBe(true)
    const clip = session.document.clips[0]
    expect(poseFrames(session)).toEqual([0, 60, 216, 296, 336])
    expect(clip.cameraTracks?.[0].keys.map((key) => key.frame)).toEqual([0, 120, 200])
    expect(clip.cameraCuts?.map((cut) => cut.frame)).toEqual([0, 120])
    expect(clip.markers?.map((marker) => marker.frame)).toEqual([60, 60, 200])
  })

  it('treats an identity conversion as a no-op with no history entry', () => {
    const { session, api } = setup(richDocument())
    const result = api.execute(
      batch(0, [remap({ operation: { kind: 'convert-fps', targetFps: 24 } })]),
    )
    expect(result.ok).toBe(true)
    expect(session.revision).toBe(0)
    expect(session.undo()).toBe(false)
  })
})

describe('remap-clip-time animation layers (M06 repair B2)', () => {
  function layeredDocument() {
    const document = baseDocument([
      {
        id: 'clip-remap',
        name: 'Remap',
        endFrame: 24,
        loop: false,
        tracks: [{ nodeId: 'part-door', keys: [poseKey(0), poseKey(24)] }],
        layers: [
          {
            id: 'layer-lift',
            name: 'Lift',
            mode: 'override',
            weight: 1,
            tracks: [
              {
                nodeId: 'part-door',
                keys: [poseKey(0), poseKey(12), poseKey(24)],
              },
            ],
            propertyTracks: [
              {
                targetKind: 'material',
                targetId: 'mat-eye',
                property: 'emissiveStrength',
                keys: [
                  { frame: 0, value: 1, easing: 'cubic', outHandle: { frame: 4, value: 2 } },
                  { frame: 24, value: 5 },
                ],
              },
            ],
          },
        ],
      },
    ])
    document.materials = [{ id: 'mat-eye', name: 'Eye', color: [40, 30, 20, 255] }]
    return document
  }

  it('convert-fps moves layer keys and handles with every other lane', () => {
    const { session, api } = setup(layeredDocument())
    const result = api.execute(batch(0, [remap({ operation: { kind: 'convert-fps', targetFps: 48 } })]))
    expect(result.ok).toBe(true)
    const clip = session.document.clips[0]
    expect(clip.fps).toBe(48)
    expect(clip.endFrame).toBe(48)
    expect(clip.layers?.[0].tracks?.[0].keys.map((k) => k.frame)).toEqual([0, 24, 48])
    expect(clip.layers?.[0].propertyTracks?.[0].keys.map((k) => k.frame)).toEqual([0, 48])
    expect(clip.layers?.[0].propertyTracks?.[0].keys[0].outHandle?.frame).toBe(8)
  })

  it('stretch remaps layer keys; selected scope can leave layers untouched', () => {
    const { session, api } = setup(layeredDocument())
    const stretched = api.execute(
      batch(0, [
        remap({
          operation: { kind: 'stretch-interval', startFrame: 0, endFrameExclusive: 12, durationFrames: 24 },
        }),
      ]),
    )
    expect(stretched.ok).toBe(true)
    expect(session.document.clips[0].layers?.[0].tracks?.[0].keys.map((k) => k.frame)).toEqual([0, 24, 36])
    expect(session.undo()).toBe(true)

    const untouched = api.execute(
      batch(session.revision, [
        remap({
          operation: { kind: 'stretch-interval', startFrame: 0, endFrameExclusive: 12, durationFrames: 24 },
          scope: { kind: 'selected', laneIds: ['pose:part-door'] },
        }),
      ]),
    )
    expect(untouched.ok).toBe(true)
    expect(session.document.clips[0].layers?.[0].tracks?.[0].keys.map((k) => k.frame)).toEqual([0, 12, 24])
  })
})

describe('remap-clip-time refusals leave the document untouched (M04 phase 2)', () => {
  it('refuses key collisions on downconversion, reporting them in dry runs', () => {
    const document = baseDocument([
      {
        id: 'clip-remap',
        name: 'Remap',
        endFrame: 60,
        loop: false,
        fps: 60,
        tracks: [{ nodeId: 'part-door', keys: [0, 1, 30, 60].map(poseKey) }],
      },
    ])
    const { session, api } = setup(document)
    const before = JSON.stringify(session.document)
    const down = { kind: 'convert-fps', targetFps: 24 } as const

    const [summary] = dryRuns(
      api.execute(batch(0, [remap({ dryRun: true, operation: down })])),
    )
    expect(summary.ok).toBe(false)
    expect(summary.collisions).toContainEqual(
      expect.objectContaining({ laneId: 'pose:part-door', targetFrame: 0, sourceFrames: [0, 1] }),
    )
    expect(summary.errors).toContainEqual(
      expect.objectContaining({
        code: 'time-remap-key-collision',
        plannerCode: 'key-collision',
      }),
    )

    const applied = api.execute(batch(0, [remap({ operation: down })]))
    expect(applied.ok).toBe(false)
    expect(JSON.stringify(applied)).toContain('time-remap-key-collision')
    expect(JSON.stringify(applied)).toContain('key-collision')
    expect(session.revision).toBe(0)
    expect(JSON.stringify(session.document)).toBe(before)
  })

  it('refuses locked camera lanes and explicit locked lanes natively', () => {
    const locked = setup(richDocument(true))
    const before = JSON.stringify(locked.session.document)
    const result = locked.api.execute(batch(0, [remap()]))
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('time-remap-locked')
    expect(JSON.stringify(result)).toContain('locked-dependency')
    expect(locked.session.revision).toBe(0)
    expect(JSON.stringify(locked.session.document)).toBe(before)

    const explicit = setup(richDocument())
    const lockedLane = explicit.api.execute(
      batch(0, [
        remap({
          operation: { kind: 'insert-gap', atFrame: 120, durationFrames: 96 },
          lockedLaneIds: ['pose:part-door'],
        }),
      ]),
    )
    expect(lockedLane.ok).toBe(false)
    expect(JSON.stringify(lockedLane)).toContain('time-remap-locked')

    const unknownLock = explicit.api.execute(
      batch(0, [
        remap({
          operation: { kind: 'insert-gap', atFrame: 120, durationFrames: 96 },
          lockedLaneIds: ['pose:nope'],
        }),
      ]),
    )
    expect(unknownLock.ok).toBe(false)
    expect(JSON.stringify(unknownLock)).toContain('unknown-locked-lane')
    expect(explicit.session.revision).toBe(0)
  })

  it('refuses partial-scope FPS conversion, displaced frame-zero cuts and unknown clips/lanes', () => {
    const { session, api } = setup(richDocument())
    const before = JSON.stringify(session.document)
    const cases: Array<[Record<string, unknown>, string]> = [
      [
        remap({ scope: { kind: 'selected', laneIds: ['pose:part-door'] } }),
        'invalid-time-remap-scope',
      ],
      [
        remap({ operation: { kind: 'insert-gap', atFrame: 0, durationFrames: 96 } }),
        'time-remap-frame-zero-cut',
      ],
      [remap({ clipId: 'clip-gone' }), 'unknown-clip'],
      [
        remap({
          operation: { kind: 'insert-gap', atFrame: 120, durationFrames: 96 },
          scope: { kind: 'selected', laneIds: ['pose:nope'] },
        }),
        'invalid-time-remap-scope',
      ],
    ]
    for (const [command, code] of cases) {
      const result = api.execute(batch(session.revision, [command]))
      expect(result.ok, JSON.stringify(command)).toBe(false)
      expect(JSON.stringify(result)).toContain(code)
      expect(session.revision).toBe(0)
    }
    expect(JSON.stringify(session.document)).toBe(before)
  })

  it('rejects stale revisions before planning (dry run and apply)', () => {
    const { session, api } = setup(roundTripDocument())
    for (const command of [remap(), remap({ dryRun: true })]) {
      const result = api.execute(batch(99, [command]))
      expect(result.ok).toBe(false)
      expect(JSON.stringify(result)).toContain('stale-revision')
    }
    expect(session.revision).toBe(0)
    expect(poseFrames(session)).toEqual(ROUND_TRIP_FRAMES)
  })

  it('carries dry-run summaries and applies through the async and transaction paths', async () => {
    const { session, api } = setup(roundTripDocument())
    const lengthBefore = poseFrames(session).length
    const streamed = await api.executeAsync(batch(0, [remap({ dryRun: true })]))
    expect(streamed.ok).toBe(true)
    expect(session.revision).toBe(0)
    expect(dryRuns(streamed)).toHaveLength(1)

    const applied = await api.executeAsync({
      dslVersion: 1,
      baseRevision: session.revision,
      chunks: [
        { commands: [remap({ dryRun: true })] },
        { commands: [remap()] },
      ],
    })
    expect(applied.ok).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.document.clips[0].endFrame).toBe(1620)
    expect(poseFrames(session)).toHaveLength(lengthBefore)
    // The in-transaction dry run planned against the pre-apply working
    // document; the apply then re-planned and committed as one undo step.
    expect(dryRuns(applied)).toHaveLength(1)
    expect(session.undo()).toBe(true)
    expect(session.document.clips[0].endFrame).toBe(648)
  })

  it('re-plans in-batch: a dry run never authorises a later apply against changed content', () => {
    const { session, api } = setup(roundTripDocument())
    expect(api.execute(batch(0, [remap({ dryRun: true })])).ok).toBe(true)
    // Intervening edit bumps the revision; the same apply must re-plan
    // against the current document (and its stale pin must reject first).
    const renamed = api.execute(
      batch(session.revision, [{ type: 'update-clip', clipId: 'clip-remap', name: 'Renamed' }]),
    )
    expect(renamed.ok).toBe(true)
    const stale = api.execute(batch(0, [remap()]))
    expect(stale.ok).toBe(false)
    expect(session.document.clips[0].endFrame).toBe(648)
    const applied = api.execute(batch(session.revision, [remap()]))
    expect(applied.ok).toBe(true)
    expect(session.document.clips[0].endFrame).toBe(1620)
    expect(session.document.clips[0].name).toBe('Renamed')
  })
})
