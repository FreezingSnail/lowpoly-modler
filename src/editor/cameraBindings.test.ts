import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createPart,
  createProject,
  validateProjectDocument,
  type CameraBindingRecord,
  type NamedCameraRecord,
  type ProjectDocument,
  type Quaternion,
  type Vec3,
} from './document'
import {
  remapCameraBindingReferences,
  clearCameraBindingsForDeletedNodes,
} from './cameraBindings'
import {
  bindCameraToNodes,
  bindCameraToNodesEdit,
  detachCameraBinding,
  detachCameraBindingEdit,
  encodeBoundCameraKey,
} from './cameraBindingEdits'
import {
  sampleClipCamera,
  sampleClipPose,
  sampleSavedCamera,
  clipPoseOverrides,
} from './animationPose'
import type { AnimationClip, CameraPoseKey } from './animationTypes'
import { EditorSession } from './session'
import { deleteNode } from './partEdits'
import { reparentNode } from './rigEdits'
import { unzipSync } from 'fflate'
import {
  PROJECT_MANIFEST_ENTRY,
  encodeProjectArchive,
  decodeProjectArchive,
} from '../storage/projectArchive'
import {
  parseProjectManifest,
  serializeProjectManifest,
  validateProjectManifest,
  type ProjectManifest,
} from '../storage/projectManifest'
import { validateEditBatch } from '../scripting/editDsl'
import { createLiveEditorApi } from '../scripting/liveEditorApi'

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }

function quatAxis(axis: 'x' | 'y' | 'z', degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 180 / 2
  const s = Math.sin(half)
  const c = Math.cos(half)
  return {
    x: axis === 'x' ? s : 0,
    y: axis === 'y' ? s : 0,
    z: axis === 'z' ? s : 0,
    w: c,
  }
}

function vec(x: number, y: number, z: number): Vec3 {
  return { x, y, z }
}

function expectVec(actual: Vec3, expected: Vec3, digits = 6): void {
  expect(actual.x).toBeCloseTo(expected.x, digits)
  expect(actual.y).toBeCloseTo(expected.y, digits)
  expect(actual.z).toBeCloseTo(expected.z, digits)
}

function expectQuat(actual: Quaternion, expected: Quaternion, digits = 6): void {
  const dot =
    actual.x * expected.x +
    actual.y * expected.y +
    actual.z * expected.z +
    actual.w * expected.w
  const sign = dot < 0 ? -1 : 1
  expect(actual.x * sign).toBeCloseTo(expected.x, digits)
  expect(actual.y * sign).toBeCloseTo(expected.y, digits)
  expect(actual.z * sign).toBeCloseTo(expected.z, digits)
  expect(actual.w * sign).toBeCloseTo(expected.w, digits)
}

function baseCamera(overrides: Partial<NamedCameraRecord> = {}): NamedCameraRecord {
  return {
    id: 'camera-hero',
    name: 'Hero',
    position: vec(0, 0, 5),
    target: vec(0, 0, 0),
    projection: 'perspective',
    fovDegrees: 55,
    ...overrides,
  }
}

function sceneDocument(
  options: {
    camera?: NamedCameraRecord
    clips?: AnimationClip[]
  } = {},
): ProjectDocument {
  const root = createGroup({ id: 'group-root', name: 'Root' })
  const rider = createPart({
    id: 'part-rider',
    name: 'Rider',
    parentGroupId: 'group-root',
  })
  const dock = createPart({
    id: 'part-dock',
    name: 'Dock',
    parentGroupId: 'group-root',
  })
  return createProject({
    id: 'project-camera-bindings',
    name: 'Camera bindings',
    groups: [root],
    parts: [rider, dock],
    cameras: [options.camera ?? baseCamera()],
    clips: options.clips ?? [],
  })
}

function cameraWithBinding(binding: CameraBindingRecord): NamedCameraRecord {
  return baseCamera({ binding })
}

function cameraKey(
  frame: number,
  eye: Vec3,
  rotation: Quaternion = IDENTITY,
  focus = 5,
  fovDegrees = 55,
): CameraPoseKey {
  return {
    frame,
    eye,
    rotation,
    focus,
    fovDegrees,
  }
}

describe('camera binding resolver (FL8.11)', () => {
  it('aims at a node from a fixed camera and preserves the lens', () => {
    const document = sceneDocument({
      camera: cameraWithBinding({
        aim: { nodeId: 'part-dock', offset: vec(0, 0, 0), space: 'local' },
      }),
    })
    document.parts = document.parts.map((part) =>
      part.id === 'part-dock' ? { ...part, position: vec(1, 0, 0) } : part,
    )
    const record = document.cameras![0]
    const sample = sampleSavedCamera(document, record)
    expect(sample.eye).toEqual(vec(0, 0, 5))
    expect(sample.target).toEqual(vec(1, 0, 0))
    expect(sample.fovDegrees).toBe(55)
    expect(sample.projection).toBe('perspective')
    const forward = new THREE.Vector3(1, 0, -5).normalize()
    const actualForward = new THREE.Vector3(0, 0, -1).applyQuaternion(
      new THREE.Quaternion(
        sample.rotation.x,
        sample.rotation.y,
        sample.rotation.z,
        sample.rotation.w,
      ),
    )
    expect(actualForward.x).toBeCloseTo(forward.x, 8)
    expect(actualForward.y).toBeCloseTo(forward.y, 8)
    expect(actualForward.z).toBeCloseTo(forward.z, 8)
  })

  it('computes nested rotations and nonuniform scale for attachment points without scaling the lens', () => {
    const root = createGroup({
      id: 'group-root',
      name: 'Root',
      transform: {
        position: vec(1, 2, 3),
        rotation: quatAxis('y', 90),
        scale: vec(2, 0.5, 1),
        pivot: vec(0, 0, 0),
      },
    })
    const child = createGroup({
      id: 'group-child',
      name: 'Child',
      parentGroupId: root.id,
      transform: {
        position: vec(-4, 1, 0),
        rotation: quatAxis('x', 90),
        scale: vec(1, 3, 2),
        pivot: vec(0, 0, 0),
      },
    })
    const rider = createPart({
      id: 'part-rider',
      name: 'Rider',
      parentGroupId: child.id,
      transform: {
        position: vec(2, 0, 1),
        rotation: quatAxis('z', 45),
        scale: vec(1, 2, 0.5),
        pivot: vec(0.5, -0.25, 0.2),
      },
    })
    const document = {
      ...createProject({
        groups: [root, child],
        parts: [rider],
        cameras: [
          cameraWithBinding({
            attachment: {
              nodeId: 'part-rider',
              offset: vec(0.5, 1, -0.25),
              space: 'local',
            },
          }),
        ],
      }),
    }
    // Independent TRS composition following document convention.
    const nodeMatrix = (node: typeof root | typeof child | typeof rider) =>
      new THREE.Matrix4()
        .compose(
          new THREE.Vector3(node.position.x, node.position.y, node.position.z),
          new THREE.Quaternion(
            node.rotation.x,
            node.rotation.y,
            node.rotation.z,
            node.rotation.w,
          ),
          new THREE.Vector3(node.scale.x, node.scale.y, node.scale.z),
        )
        .multiply(
          new THREE.Matrix4().makeTranslation(
            -node.pivot.x,
            -node.pivot.y,
            -node.pivot.z,
          ),
        )
    const worldMatrix = nodeMatrix(root)
      .multiply(nodeMatrix(child))
      .multiply(nodeMatrix(rider))
    const expectedEye = new THREE.Vector3(0.5, 1, -0.25).applyMatrix4(worldMatrix)
    const expectedRotation = new THREE.Quaternion()
      .setFromRotationMatrix(
        new THREE.Matrix4().makeRotationFromQuaternion(
          new THREE.Quaternion(
            root.rotation.x,
            root.rotation.y,
            root.rotation.z,
            root.rotation.w,
          ),
        ),
      )
      .multiply(
        new THREE.Quaternion(
          child.rotation.x,
          child.rotation.y,
          child.rotation.z,
          child.rotation.w,
        ),
      )
      .multiply(
        new THREE.Quaternion(
          rider.rotation.x,
          rider.rotation.y,
          rider.rotation.z,
          rider.rotation.w,
        ),
      )
      .normalize()
    const sample = sampleSavedCamera(document, document.cameras![0])
    expectVec(sample.eye, {
      x: expectedEye.x,
      y: expectedEye.y,
      z: expectedEye.z,
    })
    // Non-uniform ancestor scale shears axes; orientation is the nearest
    // orthonormal rotation (unit quaternion, orthonormal basis) and stays
    // near the composed authored rotations without scaling the lens.
    const actualQuat = new THREE.Quaternion(
      sample.rotation.x,
      sample.rotation.y,
      sample.rotation.z,
      sample.rotation.w,
    )
    expect(actualQuat.length()).toBeCloseTo(1, 8)
    const pureDot = Math.abs(
      actualQuat.x * expectedRotation.x +
        actualQuat.y * expectedRotation.y +
        actualQuat.z * expectedRotation.z +
        actualQuat.w * expectedRotation.w,
    )
    expect(pureDot).toBeGreaterThan(0.99)
    const actualBasis = new THREE.Matrix4().makeRotationFromQuaternion(
      actualQuat,
    )
    const columns = [0, 1, 2].map((index) =>
      new THREE.Vector3().setFromMatrixColumn(actualBasis, index),
    )
    for (const column of columns) {
      expect(column.length()).toBeCloseTo(1, 8)
    }
    expect(columns[0].dot(columns[1])).toBeCloseTo(0, 8)
    expect(columns[0].dot(columns[2])).toBeCloseTo(0, 8)
    expect(columns[1].dot(columns[2])).toBeCloseTo(0, 8)
    expect(sample.fovDegrees).toBe(55)
    // Orthographic lens is also untouched by node scale.
    const orthoDocument: ProjectDocument = {
      ...document,
      cameras: [
        cameraWithBinding({
          attachment: {
            nodeId: 'part-rider',
            offset: vec(0.5, 1, -0.25),
            space: 'local',
          },
        }),
      ],
    }
    orthoDocument.cameras![0].projection = 'orthographic'
    orthoDocument.cameras![0].orthoHeight = 4
    delete orthoDocument.cameras![0].fovDegrees
    const ortho = sampleSavedCamera(orthoDocument, orthoDocument.cameras![0])
    expect(ortho.orthoHeight).toBe(4)
    expect(ortho.fovDegrees).toBeNull()
  })

  it('resolves simultaneous ride and aim with authored roll about the view direction', () => {
    const document = sceneDocument({
      camera: cameraWithBinding({
        attachment: { nodeId: 'part-rider', offset: vec(0, 1, 0), space: 'local' },
        aim: { nodeId: 'part-dock', offset: vec(0, 0, 0), space: 'local' },
        rollDegrees: 35,
      }),
    })
    document.parts = document.parts.map((part) => {
      if (part.id === 'part-rider') return { ...part, position: vec(3, 2, 0) }
      if (part.id === 'part-dock') return { ...part, position: vec(-2, 1, 2) }
      return part
    })
    const record = document.cameras![0]
    const sample = sampleSavedCamera(document, record)
    expectVec(sample.eye, vec(3, 3, 0))
    expectVec(sample.target, vec(-2, 1, 2))
    const forward = new THREE.Vector3(-5, -2, 2).normalize()
    const quaternion = new THREE.Quaternion(
      sample.rotation.x,
      sample.rotation.y,
      sample.rotation.z,
      sample.rotation.w,
    )
    const actualForward = new THREE.Vector3(0, 0, -1).applyQuaternion(quaternion)
    expect(actualForward.x).toBeCloseTo(forward.x, 8)
    expect(actualForward.y).toBeCloseTo(forward.y, 8)
    expect(actualForward.z).toBeCloseTo(forward.z, 8)
    expect(
      actualForward.dot(new THREE.Vector3(sample.up.x, sample.up.y, sample.up.z)),
    ).toBeCloseTo(0, 8)
    const level = new THREE.Vector3(0, 1, 0)
      .addScaledVector(forward, -forward.y)
      .normalize()
    const up = new THREE.Vector3(sample.up.x, sample.up.y, sample.up.z)
    expect(up.dot(level)).toBeCloseTo(Math.cos((35 * Math.PI) / 180), 7)
    const right = new THREE.Vector3()
      .crossVectors(forward, level)
      .normalize()
    const expectedUp = level
      .clone()
      .multiplyScalar(Math.cos((35 * Math.PI) / 180))
      .addScaledVector(right, Math.sin((35 * Math.PI) / 180))
    expect(up.x).toBeCloseTo(expectedUp.x, 7)
    expect(up.y).toBeCloseTo(expectedUp.y, 7)
    expect(up.z).toBeCloseTo(expectedUp.z, 7)
  })

  it('uses a deterministic reference-up fallback at poles', () => {
    const make = (dockY: number): ProjectDocument => {
      const document = sceneDocument({
        camera: cameraWithBinding({
          aim: { nodeId: 'part-dock', offset: vec(0, 0, 0), space: 'local' },
        }),
      })
      document.cameras![0].position = vec(0, 0, 0)
      document.cameras![0].target = vec(0, 0, -1)
      document.parts = document.parts.map((part) =>
        part.id === 'part-dock' ? { ...part, position: vec(0, dockY, 0) } : part,
      )
      return document
    }
    for (const y of [5, -5]) {
      const document = make(y)
      const first = sampleSavedCamera(document, document.cameras![0])
      const second = sampleSavedCamera(document, document.cameras![0])
      expect(first.up).toEqual(second.up)
      expect(first.rotation).toEqual(second.rotation)
      expectVec(first.up, vec(0, 0, -1))
    }
    const rolled = make(5)
    rolled.cameras![0].binding = {
      ...rolled.cameras![0].binding!,
      rollDegrees: 90,
    }
    const sample = sampleSavedCamera(rolled, rolled.cameras![0])
    expect(Math.hypot(sample.up.x, sample.up.y, sample.up.z)).toBeCloseTo(1, 8)
    expect(sample.up.y).toBeCloseTo(0, 8)
  })

  it('rejects singular node matrices, missing nodes and zero aim direction clearly', () => {
    const singular = sceneDocument({
      camera: cameraWithBinding({
        attachment: { nodeId: 'part-rider', offset: vec(0, 0, 0), space: 'local' },
      }),
    })
    singular.parts = singular.parts.map((part) =>
      part.id === 'part-rider'
        ? { ...part, scale: vec(0, 1, 1) }
        : part,
    )
    expect(() =>
      sampleSavedCamera(singular, singular.cameras![0]),
    ).toThrow(/singular world transform/)

    const missing = sceneDocument({
      camera: cameraWithBinding({
        attachment: { nodeId: 'part-ghost', offset: vec(0, 0, 0), space: 'local' },
      }),
    })
    expect(() =>
      sampleSavedCamera(missing, missing.cameras![0]),
    ).toThrow(/unknown node "part-ghost"/)

    const zero = sceneDocument({
      camera: cameraWithBinding({
        attachment: { nodeId: 'part-rider', offset: vec(0, 0, 0), space: 'local' },
        aim: { nodeId: 'part-rider', offset: vec(0, 0, 0), space: 'local' },
      }),
    })
    expect(() =>
      sampleSavedCamera(zero, zero.cameras![0]),
    ).toThrow(/aim direction is zero/)
  })

  it('resolves a moving parent after sampleClipPose independently of frame order', () => {
    const cameraRecord = cameraWithBinding({
      attachment: { nodeId: 'part-rider', offset: vec(0, 0, 0), space: 'local' },
    })
    const clip: AnimationClip = {
      id: 'clip-move',
      name: 'Move',
      endFrame: 24,
      loop: false,
      tracks: [
        {
          nodeId: 'group-root',
          keys: [
            {
              frame: 0,
              position: vec(0, 0, 0),
              rotation: quatAxis('y', 0),
            },
            {
              frame: 12,
              position: vec(3, 0, 0),
              rotation: quatAxis('y', 90),
            },
            {
              frame: 24,
              position: vec(6, 0, 0),
              rotation: quatAxis('y', 180),
            },
          ],
        },
      ],
      cameraTracks: [
        {
          cameraId: 'camera-hero',
          keys: [
            cameraKey(0, vec(0, 0, 0)),
            cameraKey(12, vec(0, 0, 0)),
            cameraKey(24, vec(0, 0, 0)),
          ],
        },
      ],
    }
    const document = sceneDocument({ camera: cameraRecord, clips: [clip] })
    document.parts = document.parts.map((part) =>
      part.id === 'part-rider' ? { ...part, position: vec(2, 1, 0) } : part,
    )
    // Rider world eye follows the moving root while keyed eye stays local.
    const frames = [0, 6, 12, 18, 24]
    const forwardOrder = frames.map((frame) =>
      sampleClipCamera(document, clip, 'camera-hero', frame),
    )
    const reverseOrder = [...frames].reverse().map((frame) =>
      sampleClipCamera(document, clip, 'camera-hero', frame),
    ).reverse()
    expect(reverseOrder).toEqual(forwardOrder)
    const sampledPose = sampleClipPose(
      // node pose used by the resolver
      [{ nodeId: 'group-root', keys: clip.tracks[0].keys }],
      12,
    ).get('group-root')!
    expect(sampledPose.position).toEqual(vec(3, 0, 0))
    // root rotated Y90 at frame 12: rider local (2,1,0) -> world (3,1,-2)
    expectVec(forwardOrder[2]!.eye, vec(3, 1, -2))
    expectVec(forwardOrder[0]!.eye, vec(2, 1, 0))
    const overrides = clipPoseOverrides(document, clip, 12)
    expect(overrides.get('group-root')?.position).toEqual(vec(3, 0, 0))
  })

  it('compares frame sampling in arbitrary request order through one snapshot', () => {
    const clip: AnimationClip = {
      id: 'clip-order',
      name: 'Order',
      endFrame: 12,
      loop: false,
      tracks: [
        {
          nodeId: 'part-rider',
          keys: [
            { frame: 0, position: vec(0, 0, 0), rotation: IDENTITY },
            { frame: 12, position: vec(4, 0, 0), rotation: quatAxis('y', 180) },
          ],
        },
      ],
      cameraTracks: [
        {
          cameraId: 'camera-hero',
          keys: [cameraKey(0, vec(0, 0, 5)), cameraKey(12, vec(0, 2, 5))],
        },
      ],
    }
    const document = sceneDocument({
      camera: cameraWithBinding({
        attachment: { nodeId: 'part-rider', offset: vec(0, 1, 0), space: 'local' },
      }),
      clips: [clip],
    })
    const a = sampleClipCamera(document, clip, 'camera-hero', 0)
    const b = sampleClipCamera(document, clip, 'camera-hero', 6)
    const c = sampleClipCamera(document, clip, 'camera-hero', 12)
    const shuffled = [
      sampleClipCamera(document, clip, 'camera-hero', 12),
      sampleClipCamera(document, clip, 'camera-hero', 0),
      sampleClipCamera(document, clip, 'camera-hero', 6),
    ]
    expect(shuffled).toEqual([c, a, b])
  })
})

describe('camera binding edits, conversion and cleanup (FL8.11)', () => {
  function movedNodeDocument(): ProjectDocument {
    const root = createGroup({
      id: 'group-root',
      name: 'Root',
      transform: {
        position: vec(1, 2, 3),
        rotation: quatAxis('y', 90),
        scale: vec(2, 1, 1),
        pivot: vec(0, 0, 0),
      },
    })
    const rider = createPart({
      id: 'part-rider',
      name: 'Rider',
      parentGroupId: root.id,
      transform: {
        position: vec(0, 1, -2),
        rotation: quatAxis('x', 45),
        scale: vec(1, 1, 1),
        pivot: vec(0, 0, 0),
      },
    })
    const dock = createPart({
      id: 'part-dock',
      name: 'Dock',
      parentGroupId: root.id,
      transform: {
        position: vec(-1, 0, 2),
        rotation: IDENTITY,
        scale: vec(1, 1, 1),
        pivot: vec(0, 0, 0),
      },
    })
    return createProject({
      groups: [root],
      parts: [rider, dock],
      cameras: [
        baseCamera({
          position: vec(4, 5, 6),
          target: vec(0, 1, 0),
          up: vec(0.15, 0.95, 0.1),
        }),
      ],
    })
  }

  it('preserves the world pose when binding and detaching at a frame in declared spaces', () => {
    const document = movedNodeDocument()
    const before = sampleSavedCamera(document, document.cameras![0])
    const bound = bindCameraToNodes(document, 'camera-hero', {
      attachment: { nodeId: 'part-rider', space: 'local' },
      aim: { nodeId: 'part-dock', space: 'world' },
      frame: 0,
    })
    expect(validateProjectDocument(bound)).toEqual([])
    const binding = bound.cameras![0].binding!
    expect(binding.attachment?.space).toBe('local')
    expect(binding.aim?.space).toBe('world')
    expect(binding.attachment?.offset).not.toEqual(vec(0, 0, 0))
    const afterBind = sampleSavedCamera(bound, bound.cameras![0])
    expectVec(afterBind.eye, before.eye)
    expectVec(afterBind.target, before.target)
    expectQuat(afterBind.rotation, before.rotation)
    expectVec(afterBind.up, before.up)
    expect(afterBind.fovDegrees).toBe(55)

    // Explicit local offset resolves in node local axes with scale applied.
    const explicit = bindCameraToNodes(document, 'camera-hero', {
      attachment: {
        nodeId: 'part-rider',
        offset: vec(1, 0, 0),
        space: 'local',
      },
      frame: 0,
    })
    expect(explicit.cameras![0].binding?.attachment?.offset).toEqual(vec(1, 0, 0))
    const explicitPose = sampleSavedCamera(explicit, explicit.cameras![0])
    expectVec(explicitPose.eye, vec(-1, 3, 1))

    const detached = detachCameraBinding(bound, 'camera-hero', { frame: 0 })
    expect(detached.cameras![0].binding).toBeUndefined()
    expect(validateProjectDocument(detached)).toEqual([])
    const afterDetach = sampleSavedCamera(detached, detached.cameras![0])
    expectVec(afterDetach.eye, before.eye)
    expectVec(afterDetach.target, before.target)
    expectQuat(afterDetach.rotation, before.rotation)
    expectVec(afterDetach.up, before.up)
  })

  it('converts keys when binding and detaching without jumps and keeps lens untouched', () => {
    const root = createGroup({
      id: 'group-root',
      name: 'Root',
      transform: {
        position: vec(0, 0, 0),
        rotation: quatAxis('y', 90),
        scale: vec(2, 1, 1),
        pivot: vec(0, 0, 0),
      },
    })
    const rider = createPart({
      id: 'part-rider',
      name: 'Rider',
      parentGroupId: root.id,
      transform: {
        position: vec(1, 0, 0),
        rotation: IDENTITY,
        scale: vec(1, 1, 1),
        pivot: vec(0, 0, 0),
      },
    })
    const clip: AnimationClip = {
      id: 'clip-keys',
      name: 'Keys',
      endFrame: 12,
      loop: false,
      tracks: [
        {
          nodeId: 'group-root',
          keys: [
            { frame: 0, position: vec(0, 0, 0), rotation: quatAxis('y', 90) },
            { frame: 12, position: vec(3, 0, 0), rotation: quatAxis('y', 180) },
          ],
        },
      ],
      cameraTracks: [
        {
          cameraId: 'camera-hero',
          keys: [
            cameraKey(0, vec(0, 1, 5), quatAxis('z', 10), 5),
            cameraKey(12, vec(4, 2, 6), quatAxis('x', 20), 6, 70),
          ],
        },
      ],
    }
    const document = createProject({
      groups: [root],
      parts: [rider],
      cameras: [baseCamera()],
      clips: [clip],
    })
    const before0 = sampleClipCamera(document, clip, 'camera-hero', 0)!
    const before12 = sampleClipCamera(document, clip, 'camera-hero', 12)!
    const bound = bindCameraToNodes(document, 'camera-hero', {
      attachment: { nodeId: 'part-rider', space: 'local' },
      clipId: clip.id,
      frame: 0,
    })
    expect(validateProjectDocument(bound)).toEqual([])
    const boundTrack = bound.clips[0].cameraTracks![0]
    // Key storage converted to attachment-local eye/rotation.
    expect(boundTrack.keys[0].eye).not.toEqual(clip.cameraTracks![0].keys[0].eye)
    const afterBind0 = sampleClipCamera(bound, bound.clips[0], 'camera-hero', 0)!
    const afterBind12 = sampleClipCamera(bound, bound.clips[0], 'camera-hero', 12)!
    expectVec(afterBind0.eye, before0.eye)
    expectQuat(afterBind0.rotation, before0.rotation)
    expectVec(afterBind0.target, before0.target)
    expect(afterBind0.fovDegrees).toBe(55)
    expectVec(afterBind12.eye, before12.eye)
    expectQuat(afterBind12.rotation, before12.rotation)
    expectVec(afterBind12.target, before12.target)
    expect(afterBind12.fovDegrees).toBe(70)

    // Detach at a non-key frame: sampling there must not jump.
    const midBefore = sampleClipCamera(bound, bound.clips[0], 'camera-hero', 6)!
    const detached = detachCameraBinding(bound, 'camera-hero', {
      clipId: clip.id,
      frame: 6,
    })
    const midAfter = sampleClipCamera(detached, detached.clips[0], 'camera-hero', 6)!
    expectVec(midAfter.eye, midBefore.eye)
    expectQuat(midAfter.rotation, midBefore.rotation)
    expectVec(midAfter.target, midBefore.target)
    expect(detached.cameras![0].binding).toBeUndefined()
    const detached0 = sampleClipCamera(detached, detached.clips[0], 'camera-hero', 0)!
    const detached12 = sampleClipCamera(detached, detached.clips[0], 'camera-hero', 12)!
    expectVec(detached0.eye, before0.eye)
    expectQuat(detached0.rotation, before0.rotation)
    expectVec(detached12.eye, before12.eye)
    expectQuat(detached12.rotation, before12.rotation)
  })

  it('preserves keyed resolved rotation when adding aim to an attachment binding', () => {
    const root = createGroup({
      id: 'group-root',
      name: 'Root',
      transform: {
        position: vec(1, 0, 0),
        rotation: quatAxis('y', 90),
        scale: vec(2, 1, 1),
        pivot: vec(0, 0, 0),
      },
    })
    const rider = createPart({
      id: 'part-rider',
      name: 'Rider',
      parentGroupId: 'group-root',
      transform: {
        position: vec(1, 0, 0),
        rotation: quatAxis('x', 35),
        scale: vec(1, 1, 1),
        pivot: vec(0, 0, 0),
      },
    })
    const dock = createPart({
      id: 'part-dock',
      name: 'Dock',
      parentGroupId: 'group-root',
      transform: {
        position: vec(-1, 0, 2),
        rotation: quatAxis('y', 40),
        scale: vec(1, 1, 1),
        pivot: vec(0, 0, 0),
      },
    })
    const clip: AnimationClip = {
      id: 'clip-aim-add',
      name: 'Aim add',
      endFrame: 12,
      loop: false,
      tracks: [
        {
          nodeId: 'part-rider',
          keys: [
            { frame: 0, position: vec(1, 0, 0), rotation: quatAxis('x', 35) },
            { frame: 12, position: vec(2, 0, 0), rotation: quatAxis('z', 20) },
          ],
        },
      ],
      cameraTracks: [
        {
          cameraId: 'camera-hero',
          keys: [
            cameraKey(0, vec(0, 1, 5), quatAxis('z', 15), 5),
            cameraKey(12, vec(4, 2, 6), quatAxis('x', 20), 6, 70),
          ],
        },
      ],
    }
    const document = createProject({
      groups: [root],
      parts: [rider, dock],
      cameras: [baseCamera()],
      clips: [clip],
    })
    const before = sampleClipCamera(document, clip, 'camera-hero', 0)!
    const attached = bindCameraToNodes(document, 'camera-hero', {
      attachment: { nodeId: 'part-rider', space: 'local' },
      clipId: clip.id,
      frame: 0,
    })
    const attachedPose = sampleClipCamera(
      attached,
      attached.clips[0],
      'camera-hero',
      0,
    )!
    expectVec(attachedPose.eye, before.eye)
    expectQuat(attachedPose.rotation, before.rotation)
    const withAim = bindCameraToNodes(attached, 'camera-hero', {
      attachment: { nodeId: 'part-rider', space: 'local' },
      aim: { nodeId: 'part-dock', space: 'local' },
      clipId: clip.id,
      frame: 0,
    })
    expect(validateProjectDocument(withAim)).toEqual([])
    // Adding aim to a keyed attachment binding preserves the resolved pose
    // twist instead of duplicating the attachment rotation as roll (-90°).
    expect(withAim.cameras![0].binding?.rollDegrees).toBeUndefined()
    const aimedPose = sampleClipCamera(
      withAim,
      withAim.clips[0],
      'camera-hero',
      0,
    )!
    expectVec(aimedPose.eye, before.eye)
    expectVec(aimedPose.target, before.target)
    expectQuat(aimedPose.rotation, before.rotation)
    expectVec(aimedPose.up, before.up)
  })

  it('keeps keyed aim pose and twist when re-applying the binding without roll', () => {
    const root = createGroup({
      id: 'group-root',
      name: 'Root',
      transform: {
        position: vec(0, 0, 0),
        rotation: quatAxis('y', 90),
        scale: vec(2, 1, 1),
        pivot: vec(0, 0, 0),
      },
    })
    const rider = createPart({
      id: 'part-rider',
      name: 'Rider',
      parentGroupId: 'group-root',
      transform: {
        position: vec(1, 0, 0),
        rotation: quatAxis('x', 35),
        scale: vec(1, 1, 1),
        pivot: vec(0, 0, 0),
      },
    })
    const dock = createPart({
      id: 'part-dock',
      name: 'Dock',
      parentGroupId: 'group-root',
      transform: {
        position: vec(-1, 0, 2),
        rotation: quatAxis('y', 40),
        scale: vec(1, 1, 1),
        pivot: vec(0, 0, 0),
      },
    })
    const clip: AnimationClip = {
      id: 'clip-rebind',
      name: 'Rebind',
      endFrame: 12,
      loop: false,
      tracks: [],
      cameraTracks: [
        {
          cameraId: 'camera-hero',
          keys: [
            cameraKey(0, vec(0, 1, 5), quatAxis('z', 15), 5),
            cameraKey(12, vec(4, 2, 6), quatAxis('x', 20), 6, 70),
          ],
        },
      ],
    }
    const document = createProject({
      groups: [root],
      parts: [rider, dock],
      cameras: [baseCamera()],
      clips: [clip],
    })
    const first = bindCameraToNodes(document, 'camera-hero', {
      attachment: { nodeId: 'part-rider', space: 'local' },
      aim: { nodeId: 'part-dock', space: 'local' },
      rollDegrees: 10,
      clipId: clip.id,
      frame: 0,
    })
    expect(first.cameras![0].binding?.rollDegrees).toBe(10)
    const firstPose = sampleClipCamera(first, first.clips[0], 'camera-hero', 0)!
    const second = bindCameraToNodes(first, 'camera-hero', {
      attachment: { nodeId: 'part-rider', space: 'local' },
      aim: { nodeId: 'part-dock', space: 'local' },
      clipId: clip.id,
      frame: 0,
    })
    // Omitting roll preserves the keyed pose twist (10°, never 20°).
    expect(second.cameras![0].binding?.rollDegrees).toBeUndefined()
    const secondPose = sampleClipCamera(
      second,
      second.clips[0],
      'camera-hero',
      0,
    )!
    expectVec(secondPose.eye, firstPose.eye)
    expectVec(secondPose.target, firstPose.target)
    expectQuat(secondPose.rotation, firstPose.rotation)
    expectVec(secondPose.up, firstPose.up)
  })

  it('applies an explicit keyed aim roll relative to the preserved pose', () => {
    const document = sceneDocument()
    const clip: AnimationClip = {
      id: 'clip-roll',
      name: 'Roll',
      endFrame: 12,
      loop: false,
      tracks: [],
      cameraTracks: [
        {
          cameraId: 'camera-hero',
          keys: [cameraKey(0, vec(0, 1, 5), quatAxis('z', 0), 5)],
        },
      ],
    }
    const withClip: ProjectDocument = { ...document, clips: [clip] }
    const base = bindCameraToNodes(withClip, 'camera-hero', {
      attachment: { nodeId: 'part-rider', space: 'local' },
      aim: { nodeId: 'part-dock', space: 'local' },
      clipId: clip.id,
      frame: 0,
    })
    const rolled = bindCameraToNodes(withClip, 'camera-hero', {
      attachment: { nodeId: 'part-rider', space: 'local' },
      aim: { nodeId: 'part-dock', space: 'local' },
      rollDegrees: 10,
      clipId: clip.id,
      frame: 0,
    })
    expect(rolled.cameras![0].binding?.rollDegrees).toBe(10)
    const basePose = sampleClipCamera(base, base.clips[0], 'camera-hero', 0)!
    const rolledPose = sampleClipCamera(
      rolled,
      rolled.clips[0],
      'camera-hero',
      0,
    )!
    expectVec(rolledPose.eye, basePose.eye)
    expectVec(rolledPose.target, basePose.target)
    const baseRotation = new THREE.Quaternion(
      basePose.rotation.x,
      basePose.rotation.y,
      basePose.rotation.z,
      basePose.rotation.w,
    )
    const forward = new THREE.Vector3(0, 0, -1)
      .applyQuaternion(baseRotation)
      .normalize()
    const expected = new THREE.Quaternion()
      .setFromAxisAngle(forward, THREE.MathUtils.degToRad(10))
      .multiply(baseRotation)
      .normalize()
    expectQuat(rolledPose.rotation, {
      x: expected.x,
      y: expected.y,
      z: expected.z,
      w: expected.w,
    })
  })

  it('keeps keyed explicit aim roll idempotent on reapply and sets changed roll', () => {
    const document = sceneDocument()
    const clip: AnimationClip = {
      id: 'clip-explicit-roll',
      name: 'Explicit roll',
      endFrame: 12,
      loop: false,
      tracks: [],
      cameraTracks: [
        {
          cameraId: 'camera-hero',
          keys: [
            cameraKey(0, vec(0, 1, 5), quatAxis('z', 15), 5),
            cameraKey(12, vec(2, 2, 6), quatAxis('x', 20), 6, 70),
          ],
        },
      ],
    }
    const withClip: ProjectDocument = { ...document, clips: [clip] }
    const options = {
      attachment: { nodeId: 'part-rider', space: 'local' as const },
      aim: { nodeId: 'part-dock', space: 'local' as const },
      clipId: clip.id,
      frame: 0,
    }
    const first = bindCameraToNodes(withClip, 'camera-hero', {
      ...options,
      rollDegrees: 10,
    })
    expect(first.cameras![0].binding?.rollDegrees).toBe(10)
    const firstPose = sampleClipCamera(first, first.clips[0], 'camera-hero', 0)!
    const second = bindCameraToNodes(first, 'camera-hero', {
      ...options,
      rollDegrees: 10,
    })
    expect(second.cameras![0].binding?.rollDegrees).toBe(10)
    const secondPose = sampleClipCamera(
      second,
      second.clips[0],
      'camera-hero',
      0,
    )!
    expectVec(secondPose.eye, firstPose.eye)
    expectVec(secondPose.target, firstPose.target)
    expectQuat(secondPose.rotation, firstPose.rotation)
    expectVec(secondPose.up, firstPose.up)

    // Changing the explicit roll sets the new authored twist (10° → 20°).
    const changed = bindCameraToNodes(second, 'camera-hero', {
      ...options,
      rollDegrees: 20,
    })
    expect(changed.cameras![0].binding?.rollDegrees).toBe(20)
    const changedPose = sampleClipCamera(
      changed,
      changed.clips[0],
      'camera-hero',
      0,
    )!
    const firstRotation = new THREE.Quaternion(
      firstPose.rotation.x,
      firstPose.rotation.y,
      firstPose.rotation.z,
      firstPose.rotation.w,
    )
    const forward = new THREE.Vector3(0, 0, -1)
      .applyQuaternion(firstRotation)
      .normalize()
    const expected = new THREE.Quaternion()
      .setFromAxisAngle(forward, THREE.MathUtils.degToRad(10))
      .multiply(firstRotation)
      .normalize()
    expectQuat(changedPose.rotation, {
      x: expected.x,
      y: expected.y,
      z: expected.z,
      w: expected.w,
    })
  })

  it('keeps ride-only explicit rotationOffset idempotent on reapply and sets changed roll', () => {
    const document = sceneDocument()
    document.parts = document.parts.map((part) =>
      part.id === 'part-rider'
        ? { ...part, position: vec(1, 2, -3), rotation: quatAxis('x', 30) }
        : part,
    )
    const options = {
      attachment: { nodeId: 'part-rider', space: 'local' as const },
      frame: 0,
    }
    const first = bindCameraToNodes(document, 'camera-hero', {
      ...options,
      rollDegrees: 10,
    })
    expect(first.cameras![0].binding?.rollDegrees).toBe(10)
    const firstOffset = first.cameras![0].binding?.rotationOffset
    expect(firstOffset).toBeDefined()
    const firstPose = sampleSavedCamera(first, first.cameras![0])

    const second = bindCameraToNodes(first, 'camera-hero', {
      ...options,
      rollDegrees: 10,
    })
    expect(second.cameras![0].binding?.rollDegrees).toBe(10)
    expectQuat(second.cameras![0].binding!.rotationOffset!, firstOffset!)
    const secondPose = sampleSavedCamera(second, second.cameras![0])
    expectVec(secondPose.eye, firstPose.eye)
    expectVec(secondPose.target, firstPose.target)
    expectQuat(secondPose.rotation, firstPose.rotation)
    expectVec(secondPose.up, firstPose.up)

    const changed = bindCameraToNodes(second, 'camera-hero', {
      ...options,
      rollDegrees: 20,
    })
    expect(changed.cameras![0].binding?.rollDegrees).toBe(20)
    expectQuat(changed.cameras![0].binding!.rotationOffset!, firstOffset!)
    const changedPose = sampleSavedCamera(changed, changed.cameras![0])
    const firstRotation = new THREE.Quaternion(
      firstPose.rotation.x,
      firstPose.rotation.y,
      firstPose.rotation.z,
      firstPose.rotation.w,
    )
    const forward = new THREE.Vector3(0, 0, -1)
      .applyQuaternion(firstRotation)
      .normalize()
    const expected = new THREE.Quaternion()
      .setFromAxisAngle(forward, THREE.MathUtils.degToRad(10))
      .multiply(firstRotation)
      .normalize()
    expectQuat(changedPose.rotation, {
      x: expected.x,
      y: expected.y,
      z: expected.z,
      w: expected.w,
    })
  })

  it('supports key conversion for a bound record through encodeBoundCameraKey', () => {
    const document = sceneDocument({
      camera: cameraWithBinding({
        attachment: { nodeId: 'part-rider', offset: vec(1, 0, 0), space: 'local' },
      }),
    })
    document.parts = document.parts.map((part) =>
      part.id === 'part-rider' ? { ...part, position: vec(2, 3, 4) } : part,
    )
    const resolved = sampleSavedCamera(document, document.cameras![0])
    const worldKey = cameraKey(
      0,
      resolved.eye,
      resolved.rotation,
      resolved.focus,
      55,
    )
    const converted = encodeBoundCameraKey(
      document,
      document.cameras![0],
      worldKey,
      { id: 'clip', name: 'C', endFrame: 12, loop: false, tracks: [] },
    )
    expect(converted.eye).toEqual(vec(1, 0, 0))
    expect(converted.rotation).toEqual(resolved.rotation)
  })

  it('rejects binding edits on locked cameras and supports one-step undo', () => {
    const document = movedNodeDocument()
    const session = new EditorSession(document)
    expect(
      session.apply(
        bindCameraToNodesEdit('camera-hero', {
          attachment: { nodeId: 'part-rider', space: 'local' },
          frame: 0,
        }),
      ),
    ).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.document.cameras![0].binding?.attachment?.nodeId).toBe(
      'part-rider',
    )
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(document)
    expect(session.redo()).toBe(true)
    expect(session.document.cameras![0].binding?.attachment?.nodeId).toBe(
      'part-rider',
    )
    // Detach is its own undo step.
    expect(session.apply(detachCameraBindingEdit('camera-hero', { frame: 0 }))).toBe(
      true,
    )
    expect(session.document.cameras![0].binding).toBeUndefined()
    expect(session.undo()).toBe(true)
    expect(session.document.cameras![0].binding?.attachment?.nodeId).toBe(
      'part-rider',
    )

    const locked = movedNodeDocument()
    locked.cameras![0].locked = true
    expect(() =>
      bindCameraToNodes(locked, 'camera-hero', {
        attachment: { nodeId: 'part-rider', space: 'local' },
      }),
    ).toThrow(/locked camera/)
    expect(() =>
      detachCameraBinding(
        {
          ...locked,
          cameras: [
            {
              ...locked.cameras![0],
              binding: {
                attachment: {
                  nodeId: 'part-rider',
                  offset: vec(0, 0, 0),
                  space: 'local',
                },
              },
            },
          ],
        },
        'camera-hero',
      ),
    ).toThrow(/locked camera/)
  })

  it('clears orphaned bindings on node deletion and remaps references', () => {
    const document = movedNodeDocument()
    document.cameras = [
      baseCamera({
        binding: {
          attachment: { nodeId: 'part-rider', offset: vec(1, 0, 0), space: 'local' },
          aim: { nodeId: 'part-dock', offset: vec(0, 0, 0), space: 'local' },
          rotationOffset: { ...IDENTITY },
          rollDegrees: 15,
        },
      }),
    ]
    expect(validateProjectDocument(document)).toEqual([])
    const withoutRider = deleteNode(document, 'part-rider')
    expect(withoutRider.cameras![0].binding?.attachment).toBeUndefined()
    expect(withoutRider.cameras![0].binding?.aim?.nodeId).toBe('part-dock')
    expect(withoutRider.cameras![0].binding?.rotationOffset).toBeUndefined()
    expect(validateProjectDocument(withoutRider)).toEqual([])
    const withoutBoth = deleteNode(withoutRider, 'part-dock')
    expect(withoutBoth.cameras![0].binding).toBeUndefined()
    expect(validateProjectDocument(withoutBoth)).toEqual([])
    // Deleting a parent group subtree clears descendant references too.
    const groupBound: ProjectDocument = {
      ...document,
      cameras: [
        baseCamera({
          binding: {
            aim: { nodeId: 'part-dock', offset: vec(0, 0, 0), space: 'local' },
          },
        }),
      ],
    }
    const deletedGroup = deleteNode(groupBound, 'group-root')
    expect(deletedGroup.cameras![0].binding).toBeUndefined()
    expect(validateProjectDocument(deletedGroup)).toEqual([])
    // Undo restores the exact binding document.
    const session = new EditorSession(document)
    session.apply((current) => deleteNode(current, 'part-rider'))
    expect(session.document.cameras![0].binding?.attachment).toBeUndefined()
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(document)

    // Remap helper rewrites ids and clears missing mappings.
    const remapped = remapCameraBindingReferences(
      document,
      new Map([
        ['part-rider', 'part-rider-copy'],
        ['part-dock', 'part-dock-copy'],
      ]),
    )
    expect(remapped.cameras![0].binding?.attachment?.nodeId).toBe(
      'part-rider-copy',
    )
    expect(remapped.cameras![0].binding?.aim?.nodeId).toBe('part-dock-copy')
    const cleared = remapCameraBindingReferences(
      remapped,
      new Map([
        ['part-rider-copy', null],
        ['part-dock-copy', null],
      ]),
    )
    expect(cleared.cameras![0].binding).toBeUndefined()
    const clearHelper = clearCameraBindingsForDeletedNodes(
      document,
      new Set(['part-dock']),
    )
    expect(clearHelper.cameras![0].binding?.aim).toBeUndefined()
    expect(clearHelper.cameras![0].binding?.attachment?.nodeId).toBe('part-rider')
  })

  it('keeps a bound camera following a reparented node with preserved motion and clears no orphan', () => {
    const oldParent = createGroup({ id: 'group-old', name: 'Old' })
    const newParent = createGroup({
      id: 'group-new',
      name: 'New',
      transform: {
        position: vec(2, 1, -1),
        rotation: quatAxis('y', 90),
        scale: vec(1, 1, 1),
        pivot: vec(0, 0, 0),
      },
    })
    const rider = createPart({
      id: 'part-rider',
      name: 'Rider',
      parentGroupId: oldParent.id,
      transform: {
        position: vec(1, 0, 0),
        rotation: IDENTITY,
        scale: vec(1, 1, 1),
        pivot: vec(0, 0, 0),
      },
    })
    const clip: AnimationClip = {
      id: 'clip-reparent',
      name: 'Motion',
      endFrame: 12,
      loop: false,
      tracks: [
        {
          nodeId: 'part-rider',
          keys: [
            { frame: 0, position: vec(1, 0, 0), rotation: IDENTITY },
            { frame: 12, position: vec(3, 2, 0), rotation: quatAxis('z', 30) },
          ],
        },
      ],
    }
    const document = createProject({
      groups: [oldParent, newParent],
      parts: [rider],
      cameras: [
        cameraWithBinding({
          attachment: { nodeId: 'part-rider', offset: vec(0, 1, 2), space: 'local' },
        }),
      ],
      clips: [clip],
    })
    const frames = [0, 6, 12]
    const before = frames.map((frame) =>
      sampleSavedCamera(document, document.cameras![0], { clip, frame }),
    )
    const reparented = reparentNode(document, 'part-rider', 'group-new', {
      preserveMotion: true,
    })
    expect(validateProjectDocument(reparented)).toEqual([])
    expect(reparented.cameras![0].binding?.attachment?.nodeId).toBe('part-rider')
    const after = frames.map((frame) =>
      sampleSavedCamera(reparented, reparented.cameras![0], {
        clip: reparented.clips[0],
        frame,
      }),
    )
    for (let index = 0; index < frames.length; index += 1) {
      expectVec(after[index].eye, before[index].eye)
      expectQuat(after[index].rotation, before[index].rotation)
      expectVec(after[index].target, before[index].target)
    }
  })
})

describe('camera binding validation, archive and save-camera (FL8.11)', () => {
  it('round-trips camera bindings at format version 29 with deep clones and gates older readers', () => {
    const document = sceneDocument({
      camera: baseCamera({
        binding: {
          attachment: {
            nodeId: 'part-rider',
            offset: vec(0.5, 1, 0),
            space: 'local',
          },
          aim: { nodeId: 'part-dock', offset: vec(0, 0, 0), space: 'world' },
          rollDegrees: 22.5,
        },
      }),
    })
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(29)
    expect(manifest.cameras![0].binding).toEqual(
      document.cameras![0].binding,
    )
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => new Uint8Array(4),
    )
    expect(parsed.cameras).toEqual(document.cameras)
    expect(parsed.cameras).not.toBe(document.cameras)
    expect(parsed.cameras![0].binding).not.toBe(document.cameras![0].binding)
    expect(parsed.cameras![0].binding?.attachment?.offset).not.toBe(
      document.cameras![0].binding?.attachment?.offset,
    )
    expect(serializeProjectManifest(parsed)).toEqual(manifest)

    const archive = encodeProjectArchive(document)
    const decoded = decodeProjectArchive(archive)
    expect(decoded.cameras).toEqual(document.cameras)
    expect(decoded.cameras![0].binding).not.toBe(document.cameras![0].binding)
    expect(manifestOf(archive).formatVersion).toBe(29)

    const oldManifest = JSON.parse(JSON.stringify(manifest)) as ProjectManifest
    oldManifest.formatVersion = 28 as ProjectManifest['formatVersion']
    expect(
      validateProjectManifest(oldManifest).some(
        (issue) =>
          issue.path === 'cameras[0].binding' &&
          issue.message.includes('formatVersion 29'),
      ),
    ).toBe(true)
    expect(() =>
      parseProjectManifest(oldManifest, () => new Uint8Array(4)),
    ).toThrow()

    // Legacy cameras without bindings keep older format versions.
    const legacy = sceneDocument({ camera: baseCamera() })
    expect(serializeProjectManifest(legacy).formatVersion).toBe(12)
  })

  it('rejects invalid binding shapes and dangling node references in document and manifest', () => {
    const document = sceneDocument({
      camera: cameraWithBinding({
        attachment: {
          nodeId: 'part-missing',
          offset: vec(0, 0, 0),
          space: 'local',
        },
      }),
    })
    const documentIssues = validateProjectDocument(document)
    expect(
      documentIssues.some(
        (issue) =>
          issue.path === 'cameras[0].binding.attachment.nodeId' &&
          issue.message.includes('unknown node'),
      ),
    ).toBe(true)
    const manifest = serializeProjectManifest({
      ...document,
      cameras: [baseCamera()],
    })
    const withBadBinding = JSON.parse(JSON.stringify(manifest))
    withBadBinding.cameras[0].binding = document.cameras![0].binding
    expect(
      validateProjectManifest(withBadBinding).some((issue) =>
        issue.message.includes('unknown node'),
      ),
    ).toBe(true)

    const badShape = sceneDocument({
      camera: cameraWithBinding({
        attachment: {
          nodeId: 'part-rider',
          offset: { x: Number.NaN, y: 0, z: 0 },
          space: 'moon' as 'local',
        },
      }),
    })
    const paths = validateProjectDocument(badShape).map((issue) => issue.path)
    expect(paths).toContain('cameras[0].binding.attachment.offset.x')
    expect(paths).toContain('cameras[0].binding.attachment.space')

    const empty = sceneDocument({
      camera: cameraWithBinding({ rollDegrees: 10 }),
    })
    expect(validateProjectDocument(empty).map((issue) => issue.path)).toContain(
      'cameras[0].binding',
    )
  })

  it('validates and applies save-camera binding fields with undo and unknown-node rejection', () => {
    const document = sceneDocument()
    const valid = validateEditBatch({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'save-camera',
          cameraId: 'camera-hero',
          replace: true,
          name: 'Hero',
          position: vec(0, 0, 5),
          target: vec(0, 0, 0),
          fovDegrees: 55,
          attachmentNodeId: 'part-rider',
          attachmentOffset: vec(0, 1, 0),
          attachmentSpace: 'local',
          aimNodeId: 'part-dock',
          aimOffset: vec(0, 0, 0),
          aimSpace: 'world',
          aimRollDegrees: 12,
        },
      ],
    })
    expect(valid).toEqual([])

    const bad = validateEditBatch({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'save-camera',
          cameraId: 'camera-hero',
          replace: true,
          name: 'Hero',
          position: vec(0, 0, 5),
          target: vec(0, 0, 0),
          fovDegrees: 55,
          attachmentNodeId: 'part-rider',
        },
      ],
    })
    expect(bad.some((issue) => issue.field === 'attachmentOffset')).toBe(
      true,
    )

    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })
    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'save-camera',
          cameraId: 'camera-hero',
          replace: true,
          name: 'Hero',
          position: vec(0, 0, 5),
          target: vec(0, 0, 0),
          fovDegrees: 55,
          attachmentNodeId: 'part-rider',
          attachmentOffset: vec(0, 1, 0),
          attachmentSpace: 'local',
          aimNodeId: 'part-dock',
          aimOffset: vec(0, 0, 0),
          aimSpace: 'world',
          aimRollDegrees: 12,
        },
      ],
    })
    expect(result.ok).toBe(true)
    const saved = session.document.cameras![0].binding!
    expect(saved.attachment).toEqual({
      nodeId: 'part-rider',
      offset: vec(0, 1, 0),
      space: 'local',
    })
    expect(saved.aim).toEqual({
      nodeId: 'part-dock',
      offset: vec(0, 0, 0),
      space: 'world',
    })
    expect(saved.rollDegrees).toBe(12)
    expect(session.undo()).toBe(true)
    expect(session.document.cameras![0].binding).toBeUndefined()

    const unknown = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [
        {
          type: 'save-camera',
          cameraId: 'camera-hero',
          replace: true,
          name: 'Hero',
          position: vec(0, 0, 5),
          target: vec(0, 0, 0),
          fovDegrees: 55,
          aimNodeId: 'part-ghost',
          aimOffset: vec(0, 0, 0),
          aimSpace: 'local',
        },
      ],
    })
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) {
      expect(unknown.issues[0]).toEqual(
        expect.objectContaining({
          code: 'unknown-node',
          path: 'commands[0].aimNodeId',
        }),
      )
    }
    expect(session.document.cameras![0].binding).toBeUndefined()
  })
})

function manifestOf(archive: Uint8Array): ProjectManifest {
  const entries = unzipSync(archive)
  return JSON.parse(
    new TextDecoder().decode(entries[PROJECT_MANIFEST_ENTRY]),
  ) as ProjectManifest
}
