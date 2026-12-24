import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  validateProjectDocument,
  type NamedCameraRecord,
  type Quaternion,
  type Vec3,
} from './document'
import type { AnimationClip } from './animationTypes'
import {
  createBezierPathRecordFromAnchors,
  type BezierPathRecord,
} from './bezierRoutes'
import {
  clipPoseOverrides,
  clearRetainedDampedCheckpoints,
  documentClipCameraOptions,
  retainedDampedCheckpointsFor,
  sampleClipPoseWithConstraints,
} from './animationPose'
import {
  sampleCameraRig,
  sampleClipCameraWithRigs,
  type CameraRigRecord,
} from './cameraRigs'
import {
  parseProjectManifest,
  serializeProjectManifest,
  validateProjectManifest,
} from '../storage/projectManifest'
import { AnimationWorkspaceController } from '../ui/animationWorkspace'
import { createAnimatedClips } from '../export/projectAnimationExport'
import { evaluateClipLightRig } from './lightEvaluation'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import {
  pruneDocumentCinematicRecordsForDeletedNodes,
  remapDocumentCinematicNodeIds,
} from './document'
import {
  resolveSequenceCamera,
  resolveShotSourceCamera,
} from '../export/shotResolution'
import { deleteClip, deleteClipEdit } from './animationEdits'
import { deleteNode, deleteNodeEdit } from './partEdits'
import { EditorSession } from './session'
import { remapComponentDocument } from './componentInsert'
import {
  captureTriangleAnchor,
  pathConstraintTopologyDigest,
} from './pathConstraints'

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }

function v(x: number, y: number, z: number): Vec3 {
  return { x, y, z }
}

function key(frame: number, x = 0) {
  return { frame, position: v(x, 0, 0), rotation: { ...IDENTITY } }
}

function straightRoute(id = 'route-x'): BezierPathRecord {
  return createBezierPathRecordFromAnchors({
    id,
    name: 'Straight X',
    anchors: [
      { id: 'a0', position: v(0, 0, 0), handleIn: v(-10 / 3, 0, 0), handleOut: v(10 / 3, 0, 0) },
      { id: 'a1', position: v(10, 0, 0), handleIn: v(20 / 3, 0, 0), handleOut: v(40 / 3, 0, 0) },
    ],
  })
}

const HERO: NamedCameraRecord = {
  id: 'cam-hero',
  name: 'Hero',
  position: v(0, 2, 10),
  target: v(0, 0, 0),
  projection: 'perspective',
  fovDegrees: 50,
}

function chaseRigRecord(): CameraRigRecord {
  return {
    version: 1,
    id: 'rig-chase',
    cameraId: 'cam-hero',
    clipId: 'clip-main',
    profile: 'chase',
    startFrame: 0,
    endFrame: 120,
    position: { kind: 'subject', subjectId: 'pod', offset: v(0, 1.5, -6) },
    aim: { kind: 'subject', subjectId: 'pod' },
    lens: { kind: 'saved' },
    shift: { kind: 'saved' },
  }
}

/**
 * One document exercising all three v45 collections at once: a nested
 * source clip (lamp), a path-constrained pod on the main clip, a chase
 * rig, and a point light parented to the constrained pod.
 */
function wiringDocument() {
  const source: AnimationClip = {
    id: 'clip-source',
    name: 'Source',
    endFrame: 48,
    loop: false,
    tracks: [{ nodeId: 'lamp', keys: [key(0, 0), key(48, 10)] }],
  }
  const main: AnimationClip = {
    id: 'clip-main',
    name: 'Main',
    endFrame: 120,
    loop: false,
    tracks: [{ nodeId: 'pod', keys: [key(0, 0), key(120, 0)] }],
    instances: [
      { id: 'inst-src', sourceClipId: 'clip-source', startFrame: 24, repeatCount: 2 },
    ],
  }
  const document = createProject({
    groups: [
      createGroup({ id: 'pod', name: 'Pod' }),
      createGroup({ id: 'lamp', name: 'Lamp' }),
    ],
    parts: [],
    cameras: [{ ...HERO }],
    clips: [source, main],
    bezierRoutes: [straightRoute()],
    pathConstraints: [
      {
        version: 1,
        id: 'pod-path',
        subjectId: 'pod',
        clipId: 'clip-main',
        pathRouteId: 'route-x',
        pathEndFrame: 120,
        attitude: 'keep',
      },
    ],
    cameraRigs: [chaseRigRecord()],
    lights: [
      {
        id: 'lamp-pod',
        kind: 'point',
        parentNodeId: 'pod',
        position: v(0, 0, 0),
        rotation: { ...IDENTITY },
        enabled: true,
        intensity: 2,
        color: [255, 180, 90],
        range: 5,
      },
    ],
  })
  return { document, source, main }
}

const PARITY_FRAMES = [0, 24, 48, 72, 120]

function quatDot(a: Quaternion, b: Quaternion): number {
  return Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w)
}

describe('1.17 persistence: routes + constraints + rigs at format 45', () => {
  it('round-trips through the manifest at v45 with deep isolation', () => {
    const { document } = wiringDocument()
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(45)
    expect(manifest.bezierRoutes).toHaveLength(1)
    expect(manifest.pathConstraints).toHaveLength(1)
    expect(manifest.cameraRigs).toHaveLength(1)
    const json = JSON.parse(JSON.stringify(manifest)) as typeof manifest
    const parsed = parseProjectManifest(json, () => {
      throw new Error('no textures in this fixture')
    })
    expect(parsed.bezierRoutes).toEqual(document.bezierRoutes)
    expect(parsed.pathConstraints).toEqual(document.pathConstraints)
    expect(parsed.cameraRigs).toEqual(document.cameraRigs)
    // Deep isolation: mutating the parsed copy never reaches the source.
    const parsedRoute = parsed.bezierRoutes![0] as unknown as {
      anchors: { position: Vec3 }[]
    }
    parsedRoute.anchors[0].position.x = 999
    expect(document.bezierRoutes![0].anchors[0].position.x).toBe(0)
    // Re-serializing the parsed document stays at 45.
    expect(serializeProjectManifest(parsed).formatVersion).toBe(45)
  })

  it('omits all v45 bytes for documents without the collections (legacy minimum kept)', () => {
    const document = createProject({
      groups: [createGroup({ id: 'pod', name: 'Pod' })],
      parts: [],
    })
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBeLessThan(45)
    expect(manifest).not.toHaveProperty('bezierRoutes')
    expect(manifest).not.toHaveProperty('pathConstraints')
    expect(manifest).not.toHaveProperty('cameraRigs')
  })

  it('rejects each collection below 45 at its exact path (downgrade-exact ladder)', () => {
    const { document } = wiringDocument()
    const manifest = serializeProjectManifest(document)
    const downgraded = JSON.parse(JSON.stringify(manifest)) as typeof manifest
    downgraded.formatVersion = 44
    const issues = validateProjectManifest(downgraded)
    const paths = issues.map((issue) => issue.path)
    expect(paths).toContain('bezierRoutes')
    expect(paths).toContain('pathConstraints')
    expect(paths).toContain('cameraRigs')
    expect(paths).toContain('clips[1].instances')
  })

  it('codes dangling route references at exact paths (manifest and document)', () => {
    const { document } = wiringDocument()
    const manifest = JSON.parse(
      JSON.stringify(serializeProjectManifest(document)),
    ) as ReturnType<typeof serializeProjectManifest>
    const tampered = JSON.parse(JSON.stringify(manifest)) as typeof manifest
    ;(tampered.cameraRigs![0] as unknown as Record<string, unknown>).profile = 'rail'
    ;(tampered.cameraRigs![0] as unknown as Record<string, unknown>).position = {
      kind: 'path',
      routeId: 'missing-route',
    }
    ;(tampered.pathConstraints![0] as unknown as Record<string, unknown>).pathRouteId =
      'missing-route'
    const issues = validateProjectManifest(tampered)
    const paths = issues.map((issue) => issue.path)
    expect(paths).toContain('cameraRigs[0].position.routeId')
    expect(paths).toContain('pathConstraints[0].pathRouteId')

    const tamperedDocument = {
      ...document,
      cameraRigs: [
        {
          ...chaseRigRecord(),
          id: 'rig-dangling',
          profile: 'rail' as const,
          position: { kind: 'path', routeId: 'missing-route' } as CameraRigRecord['position'],
          aim: { kind: 'saved' } as CameraRigRecord['aim'],
        },
      ],
    }
    const documentIssues = validateProjectDocument(tamperedDocument)
    expect(documentIssues.some((issue) => issue.path === 'cameraRigs[0]')).toBe(true)
  })

  it('prunes deleted-node references with route cascade, and remaps node ids', () => {
    const localRoute = createBezierPathRecordFromAnchors({
      id: 'route-local',
      name: 'Local',
      space: 'local',
      parentId: 'pod',
      anchors: [
        { id: 'a0', position: v(0, 0, 0), handleIn: v(-1, 0, 0), handleOut: v(1, 0, 0) },
        { id: 'a1', position: v(3, 0, 0), handleIn: v(2, 0, 0), handleOut: v(4, 0, 0) },
      ],
    })
    const document = createProject({
      groups: [
        createGroup({ id: 'pod', name: 'Pod' }),
        createGroup({ id: 'lamp', name: 'Lamp' }),
      ],
      parts: [],
      bezierRoutes: [localRoute],
      pathConstraints: [
        {
          version: 1,
          id: 'lamp-path',
          subjectId: 'lamp',
          pathRouteId: 'route-local',
          attitude: 'keep',
        },
      ],
      cameraRigs: [chaseRigRecord()],
    })
    // Deleting the route parent cascades: route drops, then the
    // constraint that referenced it drops; the chase rig subjects the
    // deleted pod, so it drops too (all fields omitted when empty).
    const pruned = pruneDocumentCinematicRecordsForDeletedNodes(document, new Set(['pod']))
    expect(pruned.bezierRoutes).toBeUndefined()
    expect(pruned.pathConstraints).toBeUndefined()
    expect(pruned.cameraRigs).toBeUndefined()
    // Deleting the constraint subject drops the constraint; the rig
    // (subjecting pod) and the route (parented to pod) stay.
    const prunedSubject = pruneDocumentCinematicRecordsForDeletedNodes(
      document,
      new Set(['lamp']),
    )
    expect(prunedSubject.pathConstraints).toBeUndefined()
    expect(prunedSubject.cameraRigs).toHaveLength(1)
    expect(prunedSubject.bezierRoutes).toHaveLength(1)

    const remapped = remapDocumentCinematicNodeIds(
      document,
      new Map([
        ['pod', 'pod-moved'],
        ['lamp', 'lamp-moved'],
      ]),
    )
    expect(remapped.bezierRoutes![0].parentId).toBe('pod-moved')
    expect(remapped.pathConstraints![0].subjectId).toBe('lamp-moved')
    expect(remapped.cameraRigs![0].position).toMatchObject({ subjectId: 'pod-moved' })
    // Input untouched.
    expect(document.bezierRoutes![0].parentId).toBe('pod')
    expect(document.pathConstraints![0].subjectId).toBe('lamp')
  })

  it('createProject deep-clones the collections', () => {
    const route = straightRoute()
    const document = createProject({ bezierRoutes: [route] })
    ;(route.anchors[0].position as Vec3).x = 123
    expect(document.bezierRoutes![0].anchors[0].position.x).not.toBe(123)
  })
})

describe('1.17 consumer parity: workspace / GLB / rigs / lights equal the evaluator', () => {
  it('workspace sampled poses equal sampleClipPoseWithConstraints at start/mid/boundary/terminal', () => {
    const { document, main } = wiringDocument()
    const workspace = new AnimationWorkspaceController()
    workspace.syncDocument(document, 7)
    workspace.setActive(true)
    workspace.setActiveClip('clip-main')
    for (const frame of PARITY_FRAMES) {
      workspace.setFrame(frame)
      const live = workspace.getSnapshot().poseOverrides
      const evaluator = sampleClipPoseWithConstraints(document, main, frame).poses
      expect([...live.keys()].sort()).toEqual([...evaluator.keys()].sort())
      for (const [nodeId, pose] of evaluator) {
        const livePose = live.get(nodeId)!
        expect(livePose.position.x).toBeCloseTo(pose.position.x, 9)
        expect(livePose.position.y).toBeCloseTo(pose.position.y, 9)
        expect(livePose.position.z).toBeCloseTo(pose.position.z, 9)
        expect(quatDot(livePose.rotation, pose.rotation)).toBeGreaterThan(1 - 1e-12)
      }
    }
    // Spot-check the composed values themselves: pod rides the route
    // (x = frame/120*10); lamp repeats at the frame-72 seam (x back to 0).
    expect(sampleClipPoseWithConstraints(document, main, 48).poses.get('pod')?.position.x).toBeCloseTo(4, 6)
    expect(sampleClipPoseWithConstraints(document, main, 72).poses.get('lamp')?.position.x).toBeCloseTo(0, 6)
    expect(sampleClipPoseWithConstraints(document, main, 120).poses.get('lamp')?.position.x).toBeCloseTo(10, 6)
  })

  it('clipPoseOverrides (GIF/sceneObjects/sceneRender seam) equals the evaluator', () => {
    const { document, main } = wiringDocument()
    for (const frame of PARITY_FRAMES) {
      const viaOverrides = clipPoseOverrides(document, main, frame)
      const evaluator = sampleClipPoseWithConstraints(document, main, frame).poses
      for (const [nodeId, pose] of evaluator) {
        expect(viaOverrides.get(nodeId)?.position.x).toBeCloseTo(pose.position.x, 9)
      }
      // Lamp is instance-only on the main clip: present inside the span.
      if (frame >= 24) expect(viaOverrides.get('lamp')).toBeDefined()
      else expect(viaOverrides.get('lamp')).toBeUndefined()
    }
  })

  it('GLB export includes nested+constrained motion equal to the evaluator', () => {
    const { document, main } = wiringDocument()
    const clips = createAnimatedClips(document)
    const mainExport = clips.find((clip) => clip.tracks.some((track) => track.nodeId === 'pod'))
    expect(mainExport).toBeDefined()
    const podTrack = mainExport!.tracks.find((track) => track.nodeId === 'pod')!
    const lampTrack = mainExport!.tracks.find((track) => track.nodeId === 'lamp')!
    expect(lampTrack).toBeDefined()
    for (const frame of PARITY_FRAMES) {
      const evaluator = sampleClipPoseWithConstraints(document, main, frame).poses
      const podKey = podTrack.keys[frame]
      const lampKey = lampTrack.keys[frame]
      expect(podKey.time).toBeCloseTo(frame / 24, 9)
      expect(podKey.position.x).toBeCloseTo(evaluator.get('pod')!.position.x, 6)
      // Before the instance span the export holds the rest pose (x=0);
      // inside it, keys equal the evaluator exactly.
      expect(lampKey.position.x).toBeCloseTo(evaluator.get('lamp')?.position.x ?? 0, 6)
      expect(quatDot(podKey.rotation, evaluator.get('pod')!.rotation)).toBeGreaterThan(1 - 1e-9)
    }
    // Instances-only source clip exports too.
    expect(clips.some((clip) => clip.tracks.some((track) => track.nodeId === 'lamp'))).toBe(true)
  })

  it('rigged camera through document options equals the direct rig evaluator', () => {
    const { document, main } = wiringDocument()
    const rig = document.cameraRigs![0]
    for (const frame of [0, 48, 120]) {
      const viaOptions = sampleClipCameraWithRigs(
        document,
        main,
        'cam-hero',
        frame,
        documentClipCameraOptions(document, main),
      )!
      const direct = sampleCameraRig(document, rig, main, frame, {
        routes: document.bezierRoutes,
        pathConstraints: document.pathConstraints,
      })!
      expect(viaOptions.eye.x).toBeCloseTo(direct.eye.x, 9)
      expect(viaOptions.target.x).toBeCloseTo(direct.target.x, 9)
      // Chase aims at the constrained pod origin.
      expect(viaOptions.target.x).toBeCloseTo((frame / 120) * 10, 6)
    }
  })

  it('light rig follows the constrained parent exactly', () => {
    const { document, main } = wiringDocument()
    const rig = evaluateClipLightRig(document, main, 48)
    const record = rig.worldRecords.find((entry) => entry.id === 'lamp-pod')!
    expect(record).toBeDefined()
    const evaluator = sampleClipPoseWithConstraints(document, main, 48).poses
    const podNode = document.groups.find((group) => group.id === 'pod')!
    const podWorld = createNodeWorldMatrix(podNode, document, evaluator)
    expect(record.position.x).toBeCloseTo(podWorld.elements[12], 9)
    expect(record.position.y).toBeCloseTo(podWorld.elements[13], 9)
    expect(record.position.z).toBeCloseTo(podWorld.elements[14], 9)
    expect(record.position.x).toBeCloseTo(4, 6)
  })

  it('damped checkpoints retain keyed by (revision, clipId, constraintId)', () => {
    clearRetainedDampedCheckpoints()
    const document = createProject({
      groups: [createGroup({ id: 'pod', name: 'Pod', transform: { ...createIdentityTransform() } })],
      parts: [],
      clips: [
        {
          id: 'clip-main',
          name: 'Main',
          endFrame: 96,
          loop: false,
          tracks: [{ nodeId: 'pod', keys: [key(0), key(96)] }],
        },
      ],
      bezierRoutes: [straightRoute()],
      pathConstraints: [
        {
          version: 1,
          id: 'pod-damped',
          subjectId: 'pod',
          clipId: 'clip-main',
          pathRouteId: 'route-x',
          pathEndFrame: 120,
          attitude: 'look-at',
          lookAt: { kind: 'world', point: v(10, 8, 0) },
          damping: { lambdaPerSecond: 2.5 },
        },
      ],
    })
    const clip = document.clips[0]
    const sampled = sampleClipPoseWithConstraints(document, clip, 24, { revision: 'rev-1' })
    expect(sampled.checkpoints).toHaveLength(1)
    const retained = retainedDampedCheckpointsFor('rev-1', 'clip-main')
    expect(retained).toHaveLength(1)
    expect(retained[0].constraintId).toBe('pod-damped')
    expect(retainedDampedCheckpointsFor('rev-2', 'clip-main')).toEqual([])
    expect(retainedDampedCheckpointsFor('rev-1', 'clip-other')).toEqual([])
    clearRetainedDampedCheckpoints()
    expect(retainedDampedCheckpointsFor('rev-1', 'clip-main')).toEqual([])
  })
})

describe('1.17 repair R2: rigged sequence resolution equals the rig evaluator', () => {
  function sequenceDocument() {
    const { document, main } = wiringDocument()
    const clip: AnimationClip = {
      ...main,
      cameraCuts: [{ frame: 0, cameraId: 'cam-hero' }],
    }
    return {
      document: {
        ...document,
        clips: document.clips.map((candidate) => (candidate.id === 'clip-main' ? clip : candidate)),
      },
      clip,
      rig: document.cameraRigs![0],
    }
  }

  it('resolveSequenceCamera and the GIF/sceneRender shot-source seam equal sampleCameraRig', () => {
    const { document, clip, rig } = sequenceDocument()
    for (const frame of [0, 48, 120]) {
      const direct = sampleCameraRig(document, rig, clip, frame, {
        routes: document.bezierRoutes,
        pathConstraints: document.pathConstraints,
      })!
      const sequence = resolveSequenceCamera(
        document,
        clip,
        frame,
        documentClipCameraOptions(document, clip),
      )
      expect(sequence.rigId).toBe('rig-chase')
      expect(sequence.animated).toBe(true)
      expect(sequence.pose.position.x).toBeCloseTo(direct.eye.x, 9)
      expect(sequence.pose.position.y).toBeCloseTo(direct.eye.y, 9)
      expect(sequence.pose.position.z).toBeCloseTo(direct.eye.z, 9)
      expect(sequence.pose.target.x).toBeCloseTo(direct.target.x, 9)

      const shot = resolveShotSourceCamera(
        { kind: 'sequence' },
        {
          document,
          clip,
          frame,
          width: 64,
          height: 64,
          cameraRigOptions: documentClipCameraOptions(document, clip),
        },
      )!
      expect(shot.position.x).toBeCloseTo(direct.eye.x, 9)
      expect(shot.position.y).toBeCloseTo(direct.eye.y, 9)
      expect(shot.position.z).toBeCloseTo(direct.eye.z, 9)
      expect(shot.target.x).toBeCloseTo(direct.target.x, 9)
    }
  })

  it('omitted options still derive rigs from the document collections', () => {
    const { document, clip, rig } = sequenceDocument()
    const direct = sampleCameraRig(document, rig, clip, 48, {
      routes: document.bezierRoutes,
      pathConstraints: document.pathConstraints,
    })!
    const sequence = resolveSequenceCamera(document, clip, 48)
    expect(sequence.rigId).toBe('rig-chase')
    expect(sequence.pose.position.x).toBeCloseTo(direct.eye.x, 9)
  })
})

describe('1.17 repair R3: delete lifecycle pruning with undo', () => {
  it('deleteClip prunes clip-scoped constraints and rigs; result validates; undo restores', () => {
    const { document } = wiringDocument()
    const session = new EditorSession(document)
    expect(session.apply(deleteClipEdit('clip-main'))).toBe(true)
    expect(session.document.clips.map((clip) => clip.id)).toEqual(['clip-source'])
    expect(session.document.pathConstraints).toBeUndefined()
    expect(session.document.cameraRigs).toBeUndefined()
    expect(validateProjectDocument(session.document)).toEqual([])
    expect(session.undo()).toBe(true)
    expect(session.document.pathConstraints).toHaveLength(1)
    expect(session.document.cameraRigs).toHaveLength(1)
    // The pure helper agrees.
    const pruned = deleteClip(document, 'clip-main')
    expect(validateProjectDocument(pruned)).toEqual([])
  })

  function hullPart(id = 'hull') {
    return createPart({
      id,
      name: 'Hull',
      parentGroupId: null,
      transform: { ...createIdentityTransform() },
      mesh: {
        vertices: [
          { id: 'hv-a', position: v(0, 0, 0) },
          { id: 'hv-b', position: v(2, 0, 0) },
          { id: 'hv-c', position: v(2, 2, 0) },
          { id: 'hv-d', position: v(0, 2, 0) },
        ],
        faces: [
          {
            id: 'hull-face',
            vertexIds: ['hv-a', 'hv-b', 'hv-c', 'hv-d'],
            baseColor: [180, 180, 180, 255],
            materialId: null,
            textureId: null,
            slot: null,
            uvs: null,
          },
        ],
      },
    })
  }

  it('deleteNode prunes anchor constraints on the deleted part; undo restores', () => {
    const hull = hullPart()
    const anchor = captureTriangleAnchor(hull, {
      faceId: 'hull-face',
      triangleIndex: 0,
      barycentric: [1 / 3, 1 / 3, 1 / 3],
    })
    const document = createProject({
      groups: [createGroup({ id: 'pod', name: 'Pod' })],
      parts: [hull],
      cameras: [{ ...HERO }],
      clips: [
        {
          id: 'clip-main',
          name: 'Main',
          endFrame: 48,
          loop: false,
          tracks: [{ nodeId: 'pod', keys: [key(0), key(48)] }],
        },
      ],
      pathConstraints: [
        {
          version: 1,
          id: 'pod-socket',
          subjectId: 'pod',
          anchor,
          attitude: 'keep',
        },
      ],
      cameraRigs: [
        {
          version: 1,
          id: 'rig-chase',
          cameraId: 'cam-hero',
          clipId: 'clip-main',
          profile: 'chase',
          startFrame: 0,
          endFrame: 48,
          position: { kind: 'subject', subjectId: 'pod', offset: v(0, 1.5, -6) },
          aim: { kind: 'subject', subjectId: 'pod' },
          lens: { kind: 'saved' },
          shift: { kind: 'saved' },
        },
      ],
    })
    expect(validateProjectDocument(document)).toEqual([])
    const session = new EditorSession(document)
    expect(session.apply(deleteNodeEdit('hull'))).toBe(true)
    expect(session.document.parts).toHaveLength(0)
    expect(session.document.pathConstraints).toBeUndefined()
    // Rig subjects the surviving pod, so it stays.
    expect(session.document.cameraRigs).toHaveLength(1)
    expect(validateProjectDocument(session.document)).toEqual([])
    expect(session.undo()).toBe(true)
    expect(session.document.pathConstraints).toHaveLength(1)
    // Pure helper agrees.
    const pruned = deleteNode(document, 'hull')
    expect(pruned.pathConstraints).toBeUndefined()
  })

  it('component insert remaps routes and anchored constraints onto the fragment', () => {
    const hull = hullPart()
    const anchor = captureTriangleAnchor(hull, {
      faceId: 'hull-face',
      triangleIndex: 0,
      barycentric: [1 / 3, 1 / 3, 1 / 3],
    })
    const localRoute = createBezierPathRecordFromAnchors({
      id: 'route-local',
      name: 'Local',
      space: 'local',
      parentId: 'pod',
      anchors: [
        { id: 'a0', position: v(0, 0, 0), handleIn: v(-1, 0, 0), handleOut: v(1, 0, 0) },
        { id: 'a1', position: v(3, 0, 0), handleIn: v(2, 0, 0), handleOut: v(4, 0, 0) },
      ],
    })
    const source = createProject({
      groups: [createGroup({ id: 'pod', name: 'Pod' })],
      parts: [hull],
      clips: [
        {
          id: 'clip-main',
          name: 'Main',
          endFrame: 48,
          loop: false,
          tracks: [{ nodeId: 'pod', keys: [key(0), key(48)] }],
        },
      ],
      bezierRoutes: [localRoute],
      pathConstraints: [
        {
          version: 1,
          id: 'pod-socket',
          subjectId: 'pod',
          clipId: 'clip-main',
          anchor,
          attitude: 'keep',
        },
      ],
    })
    const target = createProject({ groups: [], parts: [] })
    const remapped = remapComponentDocument(target, source, 'comp')
    expect(remapped.bezierRoutes?.[0].id).toBe('comp-route-local')
    expect(remapped.bezierRoutes?.[0].parentId).toBe('comp-pod')
    const constraint = remapped.pathConstraints?.[0]
    expect(constraint?.subjectId).toBe('comp-pod')
    expect(constraint?.clipId).toBe('comp-clip-main')
    expect(constraint?.id).toBe('comp-pod-socket')
    const remappedAnchor = constraint?.anchor
    expect(remappedAnchor?.partId).toBe('comp-hull')
    expect(remappedAnchor?.faceId).not.toBe('hull-face')
    expect(remappedAnchor?.topologyDigest).toBe(
      pathConstraintTopologyDigest(
        remappedAnchor!.partId,
        remappedAnchor!.faceId,
        remappedAnchor!.vertexIds,
      ),
    )
    const merged: typeof target = {
      ...target,
      groups: remapped.groups,
      parts: remapped.parts,
      textures: remapped.textures,
      materials: remapped.materials,
      clips: remapped.clips,
      bezierRoutes: remapped.bezierRoutes,
      pathConstraints: remapped.pathConstraints,
    }
    expect(validateProjectDocument(merged)).toEqual([])
    // Rigs refuse (camera precedent).
    expect(() =>
      remapComponentDocument(
        target,
        { ...source, cameraRigs: [chaseRigRecord()] },
        'comp',
      ),
    ).toThrow(/Component camera rigs are unsupported/)
  })
})
