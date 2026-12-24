import { describe, expect, it } from 'vitest'
import type {
  AnimationClip,
  AnimationLayer,
  ClipInstance,
  PoseKey,
} from './animationTypes'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
  type Quaternion,
  type Vec3,
} from './document'
import {
  bakeClipNestedClips,
  clipPoseOverrides,
  clipPropertyOverlay,
  restPoseForNode,
  resolveClipTracks,
  sampleClipPose,
  type LocalPose,
} from './animationPose'
import { sampleClipProperties } from './propertyLanes'
import {
  MAX_NESTED_DEPTH,
  MAX_NESTED_MARKER_CUES,
  NestedClipError,
  assertNestedSourceDeletable,
  countNestedMarkerCues,
  bakeFlattenedNestedClip,
  cloneNestedInstances,
  evaluateNestedClip,
  mapNestedInstanceFrame,
  nestedClipsById,
  nestedCuesAtParentFrame,
  nestedDeletionDiagnostics,
  nestedInstanceReferences,
  nestedInstanceSpan,
  nestedInstanceSpans,
  nestedMarkerCues,
  planNestedExpansion,
  readbackNestedInstance,
  remapNestedInstanceSourceIds,
  withBakedNestedClip,
  withNestedInstances,
  type NestedEvaluationContext,
} from './nestedClips'
import {
  cloneAnimationClips,
  validateAnimationClips,
} from './animationClipValidation'
import {
  enumerateTimeLanes,
  planDocumentTimeRemap,
  planTimeRemap,
} from './timeRemap'
import { EditorSession } from './session'
import {
  parseProjectManifest,
  serializeProjectManifest,
  validateProjectManifest,
} from '../storage/projectManifest'

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }

function key(
  frame: number,
  position: Vec3 = { x: 0, y: 0, z: 0 },
  rotation: Quaternion = IDENTITY,
  scale?: Vec3,
): PoseKey {
  return {
    frame,
    position: { ...position },
    rotation: { ...rotation },
    ...(scale === undefined ? {} : { scale: { ...scale } }),
  }
}

function makeDocument(): ProjectDocument {
  const group = createGroup({ id: 'group-root', name: 'Root' })
  const door = createPart({
    id: 'part-door',
    name: 'Door',
    parentGroupId: group.id,
    transform: { ...createIdentityTransform() },
  })
  const arm = createPart({
    id: 'part-arm',
    name: 'Arm',
    parentGroupId: group.id,
    transform: { ...createIdentityTransform(), position: { x: 1, y: 0, z: 0 } },
  })
  const document = createProject({ groups: [group], parts: [door, arm] })
  document.materials = [{ id: 'mat-eye', name: 'Eye', color: [40, 30, 20, 255] }]
  return document
}

/** 60 fps source: part-arm x = sourceFrame / 6 over 60 frames. */
function slideSource(): AnimationClip {
  return {
    id: 'clip-slide',
    name: 'Slide',
    endFrame: 60,
    fps: 60,
    loop: false,
    tracks: [
      {
        nodeId: 'part-arm',
        keys: [key(0, { x: 0, y: 0, z: 0 }), key(60, { x: 10, y: 0, z: 0 })],
      },
    ],
    markers: [
      { id: 'mid', name: 'Mid', frame: 30 },
      { id: 'tick', name: 'Tick', frame: 1 },
    ],
  }
}

/** 24 fps parent of the 60 fps slide at parent frames [12, 36). */
function mainClip(instances?: ClipInstance[]): AnimationClip {
  return {
    id: 'clip-main',
    name: 'Main',
    endFrame: 48,
    fps: 24,
    loop: false,
    tracks: [
      {
        nodeId: 'part-door',
        keys: [key(0), key(48, { x: 4, y: 0, z: 0 })],
      },
    ],
    instances: instances ?? [
      { id: 'inst-slide', sourceClipId: 'clip-slide', startFrame: 12 },
    ],
  }
}

function slideFigures(): { document: ProjectDocument; source: AnimationClip; main: AnimationClip } {
  const document = makeDocument()
  const source = slideSource()
  const main = mainClip()
  document.clips = [source, main]
  return { document, source, main }
}

/** 24 fps source whose x equals its frame; marker-friendly trims. */
function repeatSource(): AnimationClip {
  return {
    id: 'clip-rep-src',
    name: 'RepSrc',
    endFrame: 24,
    loop: false,
    tracks: [
      {
        nodeId: 'part-arm',
        keys: [key(0), key(24, { x: 24, y: 0, z: 0 })],
      },
    ],
    markers: [
      { id: 'in', name: 'In', frame: 4 },
      { id: 'mid8', name: 'Mid8', frame: 8 },
      { id: 'out12', name: 'Out12', frame: 12 },
    ],
  }
}

function repeatParent(): AnimationClip {
  return {
    id: 'clip-rep-main',
    name: 'RepMain',
    endFrame: 48,
    loop: false,
    tracks: [],
    instances: [
      {
        id: 'inst-rep',
        sourceClipId: 'clip-rep-src',
        startFrame: 0,
        trimInFrame: 4,
        trimOutFrame: 12,
        rate: { numerator: 1, denominator: 2 },
        repeatCount: 3,
      },
    ],
  }
}

function makeContext(
  document: ProjectDocument,
  clips: readonly AnimationClip[],
  extra: Partial<NestedEvaluationContext> = {},
): NestedEvaluationContext {
  return {
    document,
    clipsById: nestedClipsById(clips),
    sampleBasePoses: (clip, frame) =>
      sampleClipPose(resolveClipTracks(document, clip), frame),
    sampleBaseProperties: (clip, frame) => sampleClipProperties(document, clip, frame),
    restPoseForNode: (nodeId) => restPoseForNode(document, nodeId),
    ...extra,
  }
}

function issuesFor(clips: AnimationClip[]): ReturnType<typeof validateAnimationClips> {
  return validateAnimationClips(
    clips,
    new Set(['part-door', 'part-arm', 'group-root']),
    'clips',
    [],
    [],
    [{ id: 'mat-eye', name: 'Eye', color: [40, 30, 20, 255] }],
  )
}

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(NestedClipError)
    expect((error as NestedClipError).code).toBe(code)
    return
  }
  throw new Error(`expected NestedClipError ${code}, but nothing was thrown`)
}

function poseAt(
  poses: ReadonlyMap<string, LocalPose>,
  nodeId: string,
): LocalPose {
  const pose = poses.get(nodeId)
  if (pose === undefined) throw new Error(`missing pose for ${nodeId}`)
  return pose
}

describe('absolute rational time mapping (mixed rates, trim, rate, repeat)', () => {
  it('maps parent 24fps through a 60fps source with exact rationals', () => {
    const { source, main } = slideFigures()
    const instance = main.instances![0]
    const span = nestedInstanceSpan(main, source, instance)
    expect(span.startFrame).toBe(12)
    expect(span.onePlayFramesRational).toEqual({ numerator: 24, denominator: 1 })
    expect(span.endFrameExclusiveRational).toEqual({ numerator: 36, denominator: 1 })

    const atStart = mapNestedInstanceFrame(main, source, instance, 12)
    expect(atStart?.sourceFrameRational).toEqual({ numerator: 0, denominator: 1 })
    const at24 = mapNestedInstanceFrame(main, source, instance, 24)
    // 12 parent frames at 24 fps = 0.5 s = 30 frames at 60 fps.
    expect(at24?.sourceFrameRational).toEqual({ numerator: 30, denominator: 1 })
    expect(at24?.isTerminal).toBe(false)
    const at36 = mapNestedInstanceFrame(main, source, instance, 36)
    expect(at36?.sourceFrame).toBe(60)
    expect(at36?.isTerminal).toBe(true)

    expect(mapNestedInstanceFrame(main, source, instance, 11)).toBeNull()
    expect(mapNestedInstanceFrame(main, source, instance, 37)).toBeNull()

    const spans = nestedInstanceSpans(main, nestedClipsById([source, main]))
    expect(spans).toHaveLength(1)
    expect(spans[0].sourceClipId).toBe('clip-slide')
  })

  it('trim + local half rate + repeats are half-open with a terminal frame', () => {
    const source = repeatSource()
    const parent = repeatParent()
    const instance = parent.instances![0]
    const span = nestedInstanceSpan(parent, source, instance)
    expect(span.onePlayFrames).toBe(16)
    expect(span.endFrameExclusive).toBe(48)
    expect(span.repeatBoundaries.map((b) => b.parentFrame)).toEqual([16, 32])
    expect(span.trimInFrame).toBe(4)
    expect(span.trimOutFrame).toBe(12)
    expect(span.rate).toEqual({ numerator: 1, denominator: 2 })

    const expected: [number, number, number][] = [
      // parentFrame, sourceFrame, repeatIndex
      [0, 4, 0],
      [8, 8, 0],
      [16, 4, 1], // internal boundary: next repeat's first frame
      [24, 8, 1],
      [32, 4, 2],
      [40, 8, 2],
    ]
    for (const [parentFrame, sourceFrame, repeatIndex] of expected) {
      const mapping = mapNestedInstanceFrame(parent, source, instance, parentFrame)
      expect(mapping?.sourceFrame).toBe(sourceFrame)
      expect(mapping?.repeatIndex).toBe(repeatIndex)
      expect(mapping?.isTerminal).toBe(false)
    }
    const terminal = mapNestedInstanceFrame(parent, source, instance, 48)
    expect(terminal?.sourceFrame).toBe(12)
    expect(terminal?.isTerminal).toBe(true)
    expect(terminal?.repeatIndex).toBe(2)
    expect(mapNestedInstanceFrame(parent, source, instance, 49)).toBeNull()
  })

  it('invalid trim/rate throw coded nested-invalid-instance', () => {
    const { source, main } = slideFigures()
    expectCode(
      () =>
        mapNestedInstanceFrame(main, source, {
          id: 'bad',
          sourceClipId: 'clip-slide',
          startFrame: 0,
          trimOutFrame: 999,
        }, 0),
      'nested-invalid-instance',
    )
  })
})

describe('evaluator composition (nested first, then base, then layers)', () => {
  it('clipPoseOverrides reaches nested stage automatically via document clips', () => {
    const { document, main } = slideFigures()
    const at24 = clipPoseOverrides(document, main, 24)
    expect(poseAt(at24, 'part-arm').position.x).toBeCloseTo(5, 10)
    expect(poseAt(at24, 'part-door').position.x).toBeCloseTo(2, 10)
    // Terminal hold at the exact instance end, inactive one frame later.
    expect(poseAt(clipPoseOverrides(document, main, 36), 'part-arm').position.x).toBeCloseTo(10, 10)
    expect(clipPoseOverrides(document, main, 37).has('part-arm')).toBe(false)
    expect(clipPoseOverrides(document, main, 11).has('part-arm')).toBe(false)
    // Session escape: nested disabled evaluates legacy base only.
    const disabled = clipPoseOverrides(document, main, 24, { disableNestedClips: true })
    expect(disabled.has('part-arm')).toBe(false)
    expect(poseAt(disabled, 'part-door').position.x).toBeCloseTo(2, 10)
  })

  it('parent base overwrites the nested substrate; layers compose over it', () => {
    const document = makeDocument()
    const sourceConst: AnimationClip = {
      id: 'clip-const',
      name: 'Const',
      endFrame: 24,
      loop: false,
      tracks: [
        {
          nodeId: 'part-arm',
          keys: [
            key(0, { x: 10, y: 0, z: 0 }),
            key(24, { x: 10, y: 0, z: 0 }),
          ],
        },
      ],
    }
    const baseParent: AnimationClip = {
      id: 'clip-base-parent',
      name: 'BaseParent',
      endFrame: 24,
      loop: false,
      tracks: [
        {
          nodeId: 'part-arm',
          keys: [key(0, { x: 1, y: 0, z: 0 }), key(24, { x: 2, y: 0, z: 0 })],
        },
      ],
      instances: [{ id: 'inst-const', sourceClipId: 'clip-const', startFrame: 0 }],
    }
    const blendLayer: AnimationLayer = {
      id: 'layer-blend',
      name: 'Blend',
      mode: 'override',
      weight: 0.5,
      tracks: [
        {
          nodeId: 'part-arm',
          keys: [
            key(0, { x: 20, y: 0, z: 0 }),
            key(24, { x: 20, y: 0, z: 0 }),
          ],
        },
      ],
    }
    const layerParent: AnimationClip = {
      ...baseParent,
      id: 'clip-layer-parent',
      tracks: [],
      layers: [blendLayer],
    }
    document.clips = [sourceConst, baseParent, layerParent]
    expect(poseAt(clipPoseOverrides(document, baseParent, 12), 'part-arm').position.x).toBeCloseTo(1.5, 10)
    // Layer blends nested substrate (10) halfway toward its sample (20).
    expect(poseAt(clipPoseOverrides(document, layerParent, 12), 'part-arm').position.x).toBeCloseTo(15, 10)
    // Disabling layers keeps nested+base exactly.
    expect(
      poseAt(
        clipPoseOverrides(document, layerParent, 12, { disableAnimationLayers: true }),
        'part-arm',
      ).position.x,
    ).toBeCloseTo(10, 10)
  })

  it('recursion resolves nested time at every level (depth 2)', () => {
    const document = makeDocument()
    const leaf: AnimationClip = {
      id: 'clip-leaf',
      name: 'Leaf',
      endFrame: 24,
      loop: false,
      tracks: [
        {
          nodeId: 'part-arm',
          keys: [key(0), key(24, { x: 24, y: 0, z: 0 })],
        },
      ],
    }
    const mid: AnimationClip = {
      id: 'clip-mid',
      name: 'Mid',
      endFrame: 24,
      loop: false,
      tracks: [],
      instances: [{ id: 'inst-leaf', sourceClipId: 'clip-leaf', startFrame: 0 }],
    }
    const root: AnimationClip = {
      id: 'clip-root2',
      name: 'Root2',
      endFrame: 48,
      loop: false,
      tracks: [],
      instances: [{ id: 'inst-mid', sourceClipId: 'clip-mid', startFrame: 10 }],
    }
    document.clips = [leaf, mid, root]
    const poses = clipPoseOverrides(document, root, 22)
    expect(poseAt(poses, 'part-arm').position.x).toBeCloseTo(12, 10)
    const plan = planNestedExpansion(nestedClipsById(document.clips), root)
    expect(plan.ok).toBe(true)
    expect(plan.maxDepthFound).toBe(2)
    expect(plan.expandedInstances.map((e) => e.instancePath.join('/'))).toEqual([
      'inst-mid',
      'inst-mid/inst-leaf',
    ])
  })

  it('nested property lanes evaluate and base overwrites the substrate', () => {
    const document = makeDocument()
    const source: AnimationClip = {
      id: 'clip-glow-src',
      name: 'GlowSrc',
      endFrame: 24,
      loop: false,
      tracks: [],
      propertyTracks: [
        {
          targetKind: 'material',
          targetId: 'mat-eye',
          property: 'emissiveStrength',
          keys: [
            { frame: 0, value: 0 },
            { frame: 24, value: 24 },
          ],
        },
      ],
    }
    const parent: AnimationClip = {
      id: 'clip-glow-main',
      name: 'GlowMain',
      endFrame: 24,
      loop: false,
      tracks: [],
      instances: [{ id: 'inst-glow', sourceClipId: 'clip-glow-src', startFrame: 0 }],
    }
    const parentWithBase: AnimationClip = {
      ...parent,
      id: 'clip-glow-base',
      propertyTracks: [
        {
          targetKind: 'material',
          targetId: 'mat-eye',
          property: 'emissiveStrength',
          keys: [{ frame: 0, value: 5 }],
        },
      ],
    }
    document.clips = [source, parent, parentWithBase]
    const nestedOnly = clipPropertyOverlay(document, parent, 12)
    expect(nestedOnly.values).toEqual([
      expect.objectContaining({ targetId: 'mat-eye', property: 'emissiveStrength', value: 12 }),
    ])
    const withBase = clipPropertyOverlay(document, parentWithBase, 12)
    expect(withBase.values[0].value).toBe(5)
  })

  it('seek = sequential = reverse (pure absolute-frame evaluation)', () => {
    const document = makeDocument()
    const source = repeatSource()
    const parent = repeatParent()
    const context = makeContext(document, [source, parent])
    const snapshot = (frame: number) => {
      const result = evaluateNestedClip(context, parent, frame, { mode: 'both' })
      return {
        poses: [...result.poses.entries()].sort(([a], [b]) => (a < b ? -1 : 1)),
        properties: result.properties,
        applied: result.appliedInstancePaths,
      }
    }
    const frames = [0, 1, 7, 8, 15, 16, 24, 31, 32, 40, 47, 48]
    const sequential = frames.map(snapshot)
    const reversed = [...frames].reverse().map(snapshot).reverse()
    expect(reversed).toEqual(sequential)
    const shuffledOrder = [48, 0, 24, 7, 40, 16, 1, 47, 8, 32, 15, 31]
    for (const frame of shuffledOrder) {
      expect(snapshot(frame)).toEqual(sequential[frames.indexOf(frame)])
    }
    // No mutation of authored records through evaluation.
    const before = JSON.stringify(parent)
    evaluateNestedClip(context, parent, 20)
    expect(JSON.stringify(parent)).toBe(before)
  })

  it('readback reports the effective nested sample incl. source mapping', () => {
    const { document, source, main } = slideFigures()
    const context = makeContext(document, [source, main])
    const active = readbackNestedInstance(context, main, 'inst-slide', 24)
    expect(active.active).toBe(true)
    expect(active.sourceFrame).toBe(30)
    expect(active.sourceFrameRational).toEqual({ numerator: 30, denominator: 1 })
    expect(active.repeatIndex).toBe(0)
    expect(poseAt(active.poses, 'part-arm').position.x).toBeCloseTo(5, 10)
    const inactive = readbackNestedInstance(context, main, 'inst-slide', 40)
    expect(inactive.active).toBe(false)
    expect(inactive.poses.size).toBe(0)
    expect(inactive.sourceFrame).toBeNull()
    expectCode(() => readbackNestedInstance(context, main, 'inst-nope', 24), 'nested-unknown-instance')
  })
})

describe('cues through nesting (exactly-once at half-open boundaries)', () => {
  it('trim-in fires once per repeat, trim-out only at the terminal frame', () => {
    const source = repeatSource()
    const parent = repeatParent()
    const clipsById = nestedClipsById([source, parent])
    const cues = nestedMarkerCues(parent, clipsById)
    const summarize = (markerId: string) =>
      cues
        .filter((cue) => cue.markerId === markerId)
        .map((cue) => [cue.parentFrame, cue.repeatIndex, cue.isTerminal])
    expect(summarize('in')).toEqual([
      [0, 0, false],
      [16, 1, false],
      [32, 2, false],
    ])
    expect(summarize('mid8')).toEqual([
      [8, 0, false],
      [24, 1, false],
      [40, 2, false],
    ])
    expect(summarize('out12')).toEqual([[48, 2, true]])
    // Exactly one cue at the internal boundary frame.
    const at16 = nestedCuesAtParentFrame(parent, clipsById, 16)
    expect(at16).toHaveLength(1)
    expect(at16[0].markerId).toBe('in')
    expect(at16[0].repeatIndex).toBe(1)
    const at48 = nestedCuesAtParentFrame(parent, clipsById, 48)
    expect(at48.map((cue) => cue.markerId)).toEqual(['out12'])
    // Metadata passthrough.
    expect(at16[0].sourceClipId).toBe('clip-rep-src')
    expect(at16[0].instancePath).toEqual(['inst-rep'])
    expect(at16[0].name).toBe('In')
    expect(at16[0].sourceFrame).toBe(4)
  })

  it('counts the repeat-multiplied expansion exactly before generation (1.17 preflight)', () => {
    const source = repeatSource()
    const parent = repeatParent()
    const clipsById = nestedClipsById([source, parent])
    // in x3 + mid8 x3 + out12 terminal x1.
    expect(countNestedMarkerCues(parent, clipsById)).toBe(7)
    expect(nestedMarkerCues(parent, clipsById)).toHaveLength(7)

    // Two levels: a SERIES of cues from the inner repeats meets the
    // outer trim — the trim-out series member fires once terminally.
    const outer: AnimationClip = {
      id: 'clip-rep-outer',
      name: 'Outer',
      endFrame: 96,
      loop: false,
      tracks: [],
      instances: [
        {
          id: 'inst-outer',
          sourceClipId: 'clip-rep-main',
          startFrame: 0,
          trimInFrame: 0,
          trimOutFrame: 48,
          repeatCount: 2,
        },
      ],
    }
    const outerById = nestedClipsById([source, parent, outer])
    expect(countNestedMarkerCues(outer, outerById)).toBe(13)
    expect(nestedMarkerCues(outer, outerById)).toHaveLength(13)
  })

  it('refuses over-budget expansions from the counted preflight, before materialization', () => {
    const leaf: AnimationClip = {
      id: 'clip-cue-leaf',
      name: 'Leaf',
      endFrame: 24,
      loop: false,
      tracks: [],
      markers: Array.from({ length: 10 }, (_, i) => ({
        id: `m${i}`,
        name: `M${i}`,
        frame: i + 1,
      })),
    }
    const mid: AnimationClip = {
      id: 'clip-cue-mid',
      name: 'Mid',
      endFrame: 6144,
      loop: false,
      tracks: [],
      instances: [
        { id: 'inst-mid', sourceClipId: 'clip-cue-leaf', startFrame: 0, repeatCount: 256 },
      ],
    }
    const root: AnimationClip = {
      id: 'clip-cue-root',
      name: 'Root',
      endFrame: 1572864,
      loop: false,
      tracks: [],
      instances: [
        { id: 'inst-root', sourceClipId: 'clip-cue-mid', startFrame: 0, repeatCount: 256 },
      ],
    }
    const clipsById = nestedClipsById([leaf, mid, root])
    expect(countNestedMarkerCues(root, clipsById)).toBe(10 * 256 * 256)
    expect(countNestedMarkerCues(root, clipsById)).toBeGreaterThan(MAX_NESTED_MARKER_CUES)
    expectCode(() => nestedMarkerCues(root, clipsById), 'nested-budget-exceeded')
  })
})

describe('preflight refusals: cycles, unresolved, budgets, conflicts', () => {
  it('direct self-cycle is coded in plan, evaluator and archive validation', () => {
    const document = makeDocument()
    const selfClip: AnimationClip = {
      id: 'clip-self',
      name: 'Self',
      endFrame: 24,
      loop: false,
      tracks: [],
      instances: [{ id: 'inst-self', sourceClipId: 'clip-self', startFrame: 0 }],
    }
    document.clips = [selfClip]
    const plan = planNestedExpansion(nestedClipsById(document.clips), selfClip)
    expect(plan.ok).toBe(false)
    expect(plan.diagnostics[0].code).toBe('nested-cycle')
    expect(plan.diagnostics[0].message).toContain('clip-self -> clip-self')
    expectCode(
      () => evaluateNestedClip(makeContext(document, [selfClip]), selfClip, 0),
      'nested-cycle',
    )
    expect(issuesFor([selfClip]).some((issue) => issue.message.includes('nested clip cycle'))).toBe(true)
  })

  it('recursive cycle A -> B -> A is named with its full path', () => {
    const a: AnimationClip = {
      id: 'clip-a',
      name: 'A',
      endFrame: 24,
      loop: false,
      tracks: [],
      instances: [{ id: 'inst-b', sourceClipId: 'clip-b', startFrame: 0 }],
    }
    const b: AnimationClip = {
      id: 'clip-b',
      name: 'B',
      endFrame: 24,
      loop: false,
      tracks: [],
      instances: [{ id: 'inst-a', sourceClipId: 'clip-a', startFrame: 0 }],
    }
    const plan = planNestedExpansion(nestedClipsById([a, b]), a)
    expect(plan.diagnostics.some((d) => d.code === 'nested-cycle')).toBe(true)
    expect(plan.diagnostics[0].message).toContain('clip-a -> clip-b -> clip-a')
  })

  it('diamond reuse is not a cycle (path-based detection)', () => {
    const leaf: AnimationClip = {
      id: 'clip-leaf',
      name: 'Leaf',
      endFrame: 24,
      loop: false,
      tracks: [{ nodeId: 'part-arm', keys: [key(0), key(24, { x: 24, y: 0, z: 0 })] }],
    }
    const midA: AnimationClip = {
      id: 'clip-mid-a',
      name: 'MidA',
      endFrame: 24,
      loop: false,
      tracks: [],
      instances: [{ id: 'inst-leaf', sourceClipId: 'clip-leaf', startFrame: 0 }],
    }
    const midB: AnimationClip = { ...midA, id: 'clip-mid-b', name: 'MidB' }
    const root: AnimationClip = {
      id: 'clip-diamond-root',
      name: 'DiamondRoot',
      endFrame: 48,
      loop: false,
      tracks: [],
      instances: [
        { id: 'inst-a', sourceClipId: 'clip-mid-a', startFrame: 0 },
        { id: 'inst-b', sourceClipId: 'clip-mid-b', startFrame: 24 },
      ],
    }
    const plan = planNestedExpansion(nestedClipsById([leaf, midA, midB, root]), root)
    expect(plan.ok).toBe(true)
    expect(plan.estimatedExpandedInstances).toBe(4)
  })

  it('unresolved source is coded everywhere (refuse-scrub decision)', () => {
    const document = makeDocument()
    const parent: AnimationClip = {
      id: 'clip-orphan',
      name: 'Orphan',
      endFrame: 24,
      loop: false,
      tracks: [],
      instances: [{ id: 'inst-missing', sourceClipId: 'clip-missing', startFrame: 0 }],
    }
    document.clips = [parent]
    const plan = planNestedExpansion(nestedClipsById([parent]), parent)
    expect(plan.diagnostics[0].code).toBe('nested-unresolved-source')
    expectCode(
      () => evaluateNestedClip(makeContext(document, [parent]), parent, 0),
      'nested-unresolved-source',
    )
    expectCode(
      () => nestedInstanceSpans(parent, nestedClipsById([parent])),
      'nested-unresolved-source',
    )
    expect(
      issuesFor([parent]).some(
        (issue) =>
          issue.path === 'clips[0].instances[0].sourceClipId' &&
          issue.message.includes('unknown source clip'),
      ),
    ).toBe(true)
  })

  it('depth cap refuses long chains pre-expansion', () => {
    const clips: AnimationClip[] = []
    for (let i = 0; i <= MAX_NESTED_DEPTH + 1; i += 1) {
      clips.push({
        id: `clip-chain-${i}`,
        name: `Chain${i}`,
        endFrame: 24,
        loop: false,
        tracks: [{ nodeId: 'part-arm', keys: [key(0)] }],
        ...(i < MAX_NESTED_DEPTH + 1
          ? {
              instances: [
                { id: `inst-next-${i}`, sourceClipId: `clip-chain-${i + 1}`, startFrame: 0 },
              ],
            }
          : {}),
      })
    }
    const plan = planNestedExpansion(nestedClipsById(clips), clips[0])
    expect(plan.ok).toBe(false)
    expect(plan.diagnostics.some((d) => d.code === 'nested-depth-exceeded')).toBe(true)
    expect(
      planNestedExpansion(nestedClipsById(clips), clips[0], {
        budgets: { maxDepth: MAX_NESTED_DEPTH + 2 },
      }).ok,
    ).toBe(true)
  })

  it('instance and channel budgets refuse pre-expansion with counts', () => {
    const source: AnimationClip = {
      id: 'clip-src8',
      name: 'Src8',
      endFrame: 24,
      loop: false,
      tracks: [{ nodeId: 'part-arm', keys: [key(0), key(24, { x: 24, y: 0, z: 0 })] }],
    }
    const root: AnimationClip = {
      id: 'clip-budget-root',
      name: 'BudgetRoot',
      endFrame: 24,
      loop: false,
      tracks: [],
      instances: [
        { id: 'i0', sourceClipId: 'clip-src8', startFrame: 0, trimInFrame: 0, trimOutFrame: 8 },
        { id: 'i1', sourceClipId: 'clip-src8', startFrame: 8, trimInFrame: 8, trimOutFrame: 16 },
        { id: 'i2', sourceClipId: 'clip-src8', startFrame: 16, trimInFrame: 16, trimOutFrame: 24 },
      ],
    }
    const byId = nestedClipsById([source, root])
    const instanceBudget = planNestedExpansion(byId, root, {
      budgets: { maxExpandedInstances: 2 },
    })
    expect(instanceBudget.ok).toBe(false)
    expect(instanceBudget.diagnostics.some((d) => d.code === 'nested-budget-exceeded')).toBe(true)
    const channelBudget = planNestedExpansion(byId, root, {
      budgets: { maxSampledChannels: 1 },
    })
    expect(channelBudget.ok).toBe(false)
    expect(channelBudget.diagnostics.some((d) => d.code === 'nested-budget-exceeded')).toBe(true)
    expect(
      channelBudget.diagnostics.find((d) => d.code === 'nested-budget-exceeded')?.message,
    ).toContain('samples 3 channels')
  })

  it('concurrent nested writers on one channel are named conflicts; sequential is fine', () => {
    const source = repeatSource()
    const overlapping: AnimationClip = {
      id: 'clip-overlap',
      name: 'Overlap',
      endFrame: 24,
      loop: false,
      tracks: [],
      instances: [
        { id: 'inst-a', sourceClipId: 'clip-rep-src', startFrame: 0 },
        { id: 'inst-b', sourceClipId: 'clip-rep-src', startFrame: 0 },
      ],
    }
    const plan = planNestedExpansion(nestedClipsById([source, overlapping]), overlapping)
    expect(plan.ok).toBe(false)
    const conflict = plan.diagnostics.find((d) => d.code === 'nested-channel-conflict')
    expect(conflict?.message).toContain('"inst-a" and "inst-b"')
    expect(conflict?.channel).toBe('pose:part-arm')
    const document = makeDocument()
    document.clips = [source, overlapping]
    expectCode(
      () => evaluateNestedClip(makeContext(document, [source, overlapping]), overlapping, 4),
      'nested-channel-conflict',
    )

    const sequential: AnimationClip = {
      id: 'clip-sequential',
      name: 'Sequential',
      endFrame: 24,
      loop: false,
      tracks: [],
      instances: [
        { id: 'inst-a', sourceClipId: 'clip-rep-src', startFrame: 0, trimInFrame: 0, trimOutFrame: 8 },
        { id: 'inst-b', sourceClipId: 'clip-rep-src', startFrame: 8, trimInFrame: 8, trimOutFrame: 16 },
      ],
    }
    const context = makeContext(document, [source, sequential])
    expect(planNestedExpansion(context.clipsById, sequential).ok).toBe(true)
    expect(poseAt(evaluateNestedClip(context, sequential, 4).poses, 'part-arm').position.x).toBe(4)
    expect(poseAt(evaluateNestedClip(context, sequential, 12).poses, 'part-arm').position.x).toBe(12)
    // Seam frame: incoming instance wins, no conflict.
    expect(poseAt(evaluateNestedClip(context, sequential, 8).poses, 'part-arm').position.x).toBe(8)
  })

  it('stepped ownership is exclusive across nesting vs layers', () => {
    const document = makeDocument()
    const source: AnimationClip = {
      id: 'clip-vis-src',
      name: 'VisSrc',
      endFrame: 24,
      loop: false,
      tracks: [],
      propertyTracks: [
        {
          targetKind: 'node',
          targetId: 'part-arm',
          property: 'visible',
          keys: [
            { frame: 0, value: false },
            { frame: 24, value: false },
          ],
        },
      ],
    }
    const steppedLayer: AnimationLayer = {
      id: 'layer-vis',
      name: 'Vis',
      mode: 'override',
      weight: 1,
      propertyTracks: [
        {
          targetKind: 'node',
          targetId: 'part-arm',
          property: 'visible',
          keys: [{ frame: 0, value: true }],
        },
      ],
    }
    const parent: AnimationClip = {
      id: 'clip-vis-main',
      name: 'VisMain',
      endFrame: 24,
      loop: false,
      tracks: [],
      layers: [steppedLayer],
      instances: [{ id: 'inst-vis', sourceClipId: 'clip-vis-src', startFrame: 0 }],
    }
    const plan = planNestedExpansion(nestedClipsById([source, parent]), parent)
    expect(plan.ok).toBe(false)
    expect(
      plan.diagnostics.some(
        (d) => d.code === 'nested-channel-conflict' && d.message.includes('stepped channel'),
      ),
    ).toBe(true)
    document.clips = [source, parent]
    expectCode(
      () => evaluateNestedClip(makeContext(document, [source, parent]), parent, 0, { mode: 'properties' }),
      'nested-channel-conflict',
    )
    // Without the layer, the nested stepped lane evaluates normally.
    const clean: AnimationClip = { ...parent, id: 'clip-vis-clean', layers: undefined }
    document.clips = [source, clean]
    const overlay = clipPropertyOverlay(document, clean, 12)
    expect(overlay.values).toEqual([
      expect.objectContaining({ targetId: 'part-arm', property: 'visible', value: false }),
    ])
  })
})

describe('clone, delete policy and archive validation', () => {
  it('clone deep-copies instances and remaps sources; legacy omits the field', () => {
    const { main } = slideFigures()
    const cloned = cloneNestedInstances(main.instances!, new Map([['clip-slide', 'clip-slide-2']]))
    expect(cloned[0].sourceClipId).toBe('clip-slide-2')
    cloned[0].startFrame = 99
    expect(main.instances![0].startFrame).toBe(12)
    const remapped = remapNestedInstanceSourceIds(
      main.instances!,
      new Map([['clip-slide', 'clip-slide-3']]),
    )
    expect(remapped[0].sourceClipId).toBe('clip-slide-3')
    expect(main.instances![0].sourceClipId).toBe('clip-slide')

    const clipCloned = cloneAnimationClips([main])[0]
    expect(clipCloned.instances).toEqual(main.instances)
    clipCloned.instances![0].startFrame = 77
    expect(main.instances![0].startFrame).toBe(12)

    const legacy = cloneAnimationClips([{ ...main, instances: undefined }])[0]
    expect('instances' in legacy).toBe(false)
    expect('instances' in withNestedInstances(main, [])).toBe(false)
    expect(withNestedInstances(main, main.instances!).instances).toEqual(main.instances)
  })

  it('delete policy refuses referenced sources and names referrers', () => {
    const { source, main } = slideFigures()
    const clips = [source, main]
    const references = nestedInstanceReferences(clips, 'clip-slide')
    expect(references).toEqual([
      expect.objectContaining({ clipId: 'clip-main', instanceId: 'inst-slide' }),
    ])
    const diagnostics = nestedDeletionDiagnostics(clips, 'clip-slide')
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0].code).toBe('nested-source-in-use')
    expect(diagnostics[0].message).toContain('clip-main')
    expectCode(() => assertNestedSourceDeletable(clips, 'clip-slide'), 'nested-source-in-use')
    expect(nestedDeletionDiagnostics(clips, 'clip-main')).toEqual([])
    expect(() => assertNestedSourceDeletable(clips, 'clip-main')).not.toThrow()
  })

  it('archive validation catches bad trim/rate/repeat/span/duplicate ids', () => {
    const source = slideSource()
    const badTrim: AnimationClip = {
      ...mainClip([{ id: 'i', sourceClipId: 'clip-slide', startFrame: 0, trimOutFrame: 999 }]),
      id: 'clip-bad-trim',
    }
    expect(
      issuesFor([source, badTrim]).some((issue) => issue.message.includes('exceeds source clip')),
    ).toBe(true)
    const badRate: AnimationClip = {
      ...mainClip([
        { id: 'i', sourceClipId: 'clip-slide', startFrame: 0, rate: { numerator: 1, denominator: 0 } },
      ]),
      id: 'clip-bad-rate',
    }
    expect(
      issuesFor([source, badRate]).some((issue) => issue.path.includes('.rate')),
    ).toBe(true)
    const badRepeat: AnimationClip = {
      ...mainClip([{ id: 'i', sourceClipId: 'clip-slide', startFrame: 0, repeatCount: 0 }]),
      id: 'clip-bad-repeat',
    }
    expect(
      issuesFor([source, badRepeat]).some((issue) => issue.path.includes('.repeatCount')),
    ).toBe(true)
    const dup: AnimationClip = {
      ...mainClip([
        { id: 'i', sourceClipId: 'clip-slide', startFrame: 12 },
        { id: 'i', sourceClipId: 'clip-slide', startFrame: 36, trimInFrame: 0, trimOutFrame: 1 },
      ]),
      id: 'clip-dup',
      endFrame: 48,
    }
    // Second instance span [36, 36.4) fits; only duplication should fire.
    const dupIssues = issuesFor([source, dup]).filter((issue) => issue.message.includes('duplicate'))
    expect(dupIssues.length).toBeGreaterThan(0)
    const overSpan: AnimationClip = {
      id: 'clip-overspan',
      name: 'OverSpan',
      endFrame: 24,
      loop: false,
      tracks: [],
      instances: [{ id: 'i', sourceClipId: 'clip-slide', startFrame: 12 }],
    }
    expect(
      issuesFor([source, overSpan]).some((issue) => issue.message.includes('beyond the parent end frame')),
    ).toBe(true)
    // Regression (reviewer repair): a source with omitted fps defaults to
    // 24 — the span check must still run and reject over-span instances.
    const defaultFpsSource: AnimationClip = {
      id: 'clip-default-fps-src',
      name: 'DefaultFpsSrc',
      endFrame: 24,
      loop: false,
      tracks: [{ nodeId: 'part-arm', keys: [key(0), key(24, { x: 24, y: 0, z: 0 })] }],
    }
    const overSpanDefaultFps: AnimationClip = {
      id: 'clip-overspan-default-fps',
      name: 'OverSpanDefaultFps',
      endFrame: 24,
      loop: false,
      tracks: [],
      instances: [{ id: 'i', sourceClipId: 'clip-default-fps-src', startFrame: 12 }],
    }
    expect(
      issuesFor([defaultFpsSource, overSpanDefaultFps]).some(
        (issue) =>
          issue.path === 'clips[1].instances[0]' &&
          issue.message.includes('beyond the parent end frame'),
      ),
    ).toBe(true)
    // Forward reference (source after parent) is valid.
    expect(issuesFor([mainClip(), source])).toEqual([])
  })
})

describe('bake flattened (budget, residuals, one undo)', () => {
  it('baked clip equals nested sampling at integer frames, residuals reported', () => {
    const { document, main } = slideFigures()
    const baked = bakeClipNestedClips(document, main, { id: 'clip-baked', name: 'Baked' })
    expect(baked.clip.instances).toBeUndefined()
    expect(baked.clip.layers).toBeUndefined()
    expect(baked.keyCount).toBe(49 * 2)
    expect(baked.poseChannelIds).toEqual(['part-arm', 'part-door'])
    expect(baked.appliedInstancePaths).toEqual(['inst-slide'])
    // Source marker at 30 (60fps) lands on integer parent frame 24;
    // the frame-1 tick cue at fractional 12.4 is counted, not rounded.
    expect(baked.clip.markers?.some((m) => m.id === 'mid' && m.frame === 24)).toBe(true)
    expect(baked.omittedFractionalCueCount).toBe(1)
    expect(baked.residuals.samplesCompared).toBeGreaterThan(0)

    for (const frame of [0, 12, 24, 36, 37, 48]) {
      const composed = clipPoseOverrides(document, main, frame)
      const flat = clipPoseOverrides(document, baked.clip, frame)
      for (const nodeId of ['part-door', 'part-arm']) {
        const expected = composed.get(nodeId)
        if (expected !== undefined) {
          expect(flat.get(nodeId)?.position.x).toBeCloseTo(expected.position.x, 10)
        } else {
          // Inactive nested span: baked key holds the rest pose, which is
          // exactly what the scene shows without an override.
          const rest = restPoseForNode(document, nodeId)
          expect(flat.get(nodeId)?.position.x).toBeCloseTo(rest!.position.x, 10)
        }
      }
    }

    // One undo step via the pure document transform.
    const session = new EditorSession(document)
    expect(
      session.apply((doc) => withBakedNestedClip(doc, baked.clip)),
    ).toBe(true)
    expect(session.document.clips).toHaveLength(3)
    expect(session.undo()).toBe(true)
    expect(session.document.clips).toHaveLength(2)
    const documentWithBaked = {
      ...document,
      clips: [...document.clips, baked.clip],
    }
    expectCode(
      () => withBakedNestedClip(documentWithBaked, baked.clip),
      'nested-invalid-instance',
    )
  })

  it('repeated baked cues keep unique marker ids', () => {
    const document = makeDocument()
    const source = repeatSource()
    const parent = repeatParent()
    const baked = bakeFlattenedNestedClip(makeContext(document, [source, parent]), parent, {
      id: 'clip-rep-baked',
      name: 'RepBaked',
    })
    const markerIds = (baked.clip.markers ?? []).map((marker) => marker.id)
    expect(new Set(markerIds).size).toBe(markerIds.length)
    const inFrames = (baked.clip.markers ?? [])
      .filter((marker) => marker.name === 'In')
      .map((marker) => marker.frame)
      .sort((a, b) => a - b)
    expect(inFrames).toEqual([0, 16, 32])
    expect(
      (baked.clip.markers ?? []).some((marker) => marker.name === 'Out12' && marker.frame === 48),
    ).toBe(true)
  })

  it('bake refuses over-budget and invalid expansions codedly', () => {
    const { document, main } = slideFigures()
    expectCode(
      () => bakeClipNestedClips(document, main, { id: 'clip-x', name: 'X', maxKeys: 10 }),
      'nested-budget-exceeded',
    )
    const cyclic: AnimationClip = {
      id: 'clip-cyc',
      name: 'Cyc',
      endFrame: 24,
      loop: false,
      tracks: [],
      instances: [{ id: 'i', sourceClipId: 'clip-cyc', startFrame: 0 }],
    }
    const context = makeContext(document, [cyclic])
    expectCode(
      () => bakeFlattenedNestedClip(context, cyclic, { id: 'clip-y', name: 'Y' }),
      'nested-cycle',
    )
  })
})

describe('time remap: instances move with the parent clip', () => {
  it('nested lane is enumerated by the built-in registry', () => {
    const { main } = slideFigures()
    const { lanes } = enumerateTimeLanes(main)
    const lane = lanes.find((entry) => entry.laneId === 'nested:inst-slide')
    expect(lane?.ownerKind).toBe('nested-instance')
    expect(lane?.frames).toEqual([12])
  })

  it('insert-gap before the instance shifts its start (document hint)', () => {
    const { document, main } = slideFigures()
    const plan = planDocumentTimeRemap(document, 'clip-main', {
      kind: 'insert-gap',
      atFrame: 6,
      durationFrames: 10,
    })
    // planDocumentTimeRemap resolves clips from the document argument:
    // slideFigures' main is that clip, by id.
    expect(plan.ok).toBe(true)
    expect(plan.nextClip?.endFrame).toBe(58)
    expect(plan.nextClip?.instances?.[0].startFrame).toBe(22)
    expect(plan.nextClip?.instances?.[0].rate).toBeUndefined()
    void main
  })

  it('single-clip plan without a hint still moves starts (fallback)', () => {
    const { main } = slideFigures()
    const plan = planTimeRemap(main, { kind: 'insert-gap', atFrame: 6, durationFrames: 10 })
    expect(plan.ok).toBe(true)
    expect(plan.nextClip?.instances?.[0].startFrame).toBe(22)
  })

  it('fps conversion scales starts and spans together (rate unchanged)', () => {
    const { document, source } = slideFigures()
    const plan = planDocumentTimeRemap(document, 'clip-main', {
      kind: 'convert-fps',
      targetFps: 60,
    })
    expect(plan.ok).toBe(true)
    const next = plan.nextClip!
    expect(next.fps).toBe(60)
    expect(next.instances?.[0].startFrame).toBe(30)
    expect(next.instances?.[0].rate).toBeUndefined()
    const span = nestedInstanceSpan(next, source, next.instances![0])
    expect(span.startFrame).toBe(30)
    expect(span.endFrameExclusive).toBe(90)
  })

  it('uniform stretch containing the instance rescales its local rate', () => {
    const { document } = slideFigures()
    const plan = planDocumentTimeRemap(document, 'clip-main', {
      kind: 'stretch-interval',
      startFrame: 0,
      endFrameExclusive: 48,
      durationFrames: 96,
    })
    expect(plan.ok).toBe(true)
    expect(plan.nextClip?.instances?.[0].startFrame).toBe(24)
    expect(plan.nextClip?.instances?.[0].rate).toEqual({ numerator: 1, denominator: 2 })
  })

  it('a boundary crossing the instance span refuses codedly instead of half-retiming', () => {
    const { document } = slideFigures()
    const plan = planDocumentTimeRemap(document, 'clip-main', {
      kind: 'stretch-interval',
      startFrame: 0,
      endFrameExclusive: 24,
      durationFrames: 48,
    })
    expect(plan.ok).toBe(false)
    expect(plan.errors.some((error) => error.code === 'remap-apply-failed')).toBe(true)
    expect(plan.nextClip).toBeNull()
  })
})

describe('archive round-trip and the shared v45 gate', () => {
  it('instances serialize at v45, round-trip deep, and reject below v45', () => {
    const { document, main } = slideFigures()
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(45)
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => new Uint8Array(4),
    )
    const parsedMain = parsed.clips.find((clip) => clip.id === 'clip-main')!
    expect(parsedMain.instances).toEqual(main.instances)
    // Deep isolation in both directions.
    parsedMain.instances![0].startFrame = 99
    expect(manifest.clips?.find((clip) => clip.id === 'clip-main')?.instances?.[0].startFrame).toBe(12)
    expect(serializeProjectManifest(document)).toEqual(manifest)

    const lowered = JSON.parse(JSON.stringify(manifest)) as {
      formatVersion: number
      clips: unknown[]
    }
    for (const version of [44, 38]) {
      lowered.formatVersion = version
      const issues = validateProjectManifest(lowered)
      expect(
        issues.some(
          (issue) =>
            issue.path.endsWith('.instances') && issue.message.includes('formatVersion 45'),
        ),
      ).toBe(true)
    }
  })

  it('legacy documents stay below v44 and emit no instances bytes', () => {
    const document = makeDocument()
    document.clips = [
      {
        id: 'clip-legacy',
        name: 'Legacy',
        endFrame: 24,
        loop: false,
        tracks: [{ nodeId: 'part-door', keys: [key(0), key(24, { x: 2, y: 0, z: 0 })] }],
      },
    ]
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBeLessThan(44)
    expect(JSON.stringify(manifest)).not.toContain('"instances"')
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => new Uint8Array(4),
    )
    expect(parsed.clips[0].instances).toBeUndefined()
    expect(serializeProjectManifest(parsed)).toEqual(manifest)
  })

  it('layers-only documents still gate at v44 (writer selects max feature)', () => {
    const document = makeDocument()
    document.clips = [
      {
        id: 'clip-layered',
        name: 'Layered',
        endFrame: 24,
        loop: false,
        tracks: [{ nodeId: 'part-door', keys: [key(0)] }],
        layers: [
          {
            id: 'layer-1',
            name: 'L1',
            mode: 'override',
            weight: 1,
            tracks: [{ nodeId: 'part-door', keys: [key(0)] }],
          },
        ],
      },
    ]
    expect(serializeProjectManifest(document).formatVersion).toBe(44)
  })
})
