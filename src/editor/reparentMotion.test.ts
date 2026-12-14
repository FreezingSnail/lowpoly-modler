/**
 * Opt-in motion-preserving reparent (lowpoly-modler-aff.3).
 *
 * Covers a static frame conversion with keyed descendants and keyed roots,
 * across several clips, plus the rejection reasons for time-varying
 * ancestors, non-uniform/mirroring/sheared frames and non-unit rest
 * rotations. Legacy calls keep their strict behaviour.
 */

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type Transform,
} from './document'
import type { AnimationClip, PoseKey } from './animationTypes'
import { resolveClipTracks, sampleClipPose } from './animationPose'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import { EditorSession } from './session'
import {
  reparentNode,
  reparentNodeEdit,
  type ReparentNodeOptions,
} from './rigEdits'

function qY(degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 360
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}

function transform(overrides: Partial<Transform>): Transform {
  return { ...createIdentityTransform(), ...overrides }
}

function key(
  frame: number,
  position: { x: number; y: number; z: number },
  rotation: Quaternion,
  scale?: { x: number; y: number; z: number },
): PoseKey {
  return {
    frame,
    position,
    rotation,
    ...(scale === undefined ? {} : { scale }),
  }
}

function findNode(
  document: ProjectDocument,
  nodeId: string,
): PartRecord | GroupRecord {
  const node =
    document.parts.find((candidate) => candidate.id === nodeId) ??
    document.groups.find((candidate) => candidate.id === nodeId)
  if (node === undefined) {
    throw new Error(`missing node ${nodeId}`)
  }
  return node
}

/** World matrix of `nodeId` at `frame` in `clip`, using the shared sampler. */
function worldAt(
  document: ProjectDocument,
  clip: AnimationClip,
  frame: number,
  nodeId: string,
): THREE.Matrix4 {
  const poses = sampleClipPose(resolveClipTracks(document, clip), frame)
  return createNodeWorldMatrix(findNode(document, nodeId), document, poses)
}

function expectMatricesClose(
  actual: THREE.Matrix4,
  expected: THREE.Matrix4,
  label: string,
): void {
  for (let index = 0; index < 16; index += 1) {
    const difference = Math.abs(actual.elements[index] - expected.elements[index])
    if (difference > 1e-6 * Math.max(1, Math.abs(expected.elements[index]))) {
      throw new Error(
        `${label}: element ${index} differs by ${difference} (${actual.elements[index]} vs ${expected.elements[index]})`,
      )
    }
  }
}

/** Compare every clip frame and its midpoints for one watched node. */
function expectWorldMotionPreserved(
  before: ProjectDocument,
  after: ProjectDocument,
  nodeId: string,
): void {
  expect(after.clips.map((clip) => clip.id)).toEqual(
    before.clips.map((clip) => clip.id),
  )
  for (const [clipIndex, clip] of before.clips.entries()) {
    const nextClip = after.clips[clipIndex]
    const frames: number[] = []
    for (let frame = 0; frame <= clip.endFrame; frame += 1) {
      frames.push(frame)
      if (frame < clip.endFrame) {
        frames.push(frame + 0.5)
      }
    }
    for (const frame of frames) {
      const label = `${nodeId} clip ${clip.id} frame ${frame}`
      expectMatricesClose(
        worldAt(after, nextClip, frame, nodeId),
        worldAt(before, clip, frame, nodeId),
        label,
      )
    }
  }
}

/** Static old parent (rotated, translated, scaled) and static new parent. */
function staticFrameDocument(): {
  document: ProjectDocument
  oldParent: GroupRecord
  newParent: GroupRecord
} {
  const oldParent = createGroup({
    id: 'group-old',
    name: 'Old',
    transform: transform({
      position: { x: 0.5, y: 0.25, z: -0.25 },
      rotation: qY(30),
      scale: { x: 2, y: 2, z: 2 },
    }),
  })
  const newParent = createGroup({
    id: 'group-new',
    name: 'New',
    transform: transform({
      position: { x: -1.25, y: 0.75, z: 0.5 },
      rotation: qY(-110),
      scale: { x: 0.5, y: 0.5, z: 0.5 },
    }),
  })
  return {
    document: createProject({ groups: [oldParent, newParent] }),
    oldParent,
    newParent,
  }
}

function withNodes(
  document: ProjectDocument,
  groups: GroupRecord[],
  parts: PartRecord[],
  clips: AnimationClip[] = [],
): ProjectDocument {
  return {
    ...document,
    groups: [...document.groups, ...groups],
    parts: [...document.parts, ...parts],
    clips,
  }
}

describe('reparentNode preserveMotion', () => {
  it('moves a keyed assembly root and keeps a spinning child world-identical', () => {
    const { document, newParent } = staticFrameDocument()
    const root = createGroup({
      id: 'group-rotor',
      name: 'Rotor',
      parentGroupId: 'group-old',
      transform: transform({
        position: { x: 0.3, y: 0.4, z: 0.2 },
        rotation: qY(-20),
        scale: { x: 1.5, y: 1.5, z: 1.5 },
        pivot: { x: 0.1, y: 0.2, z: -0.1 },
      }),
    })
    const blade = createPart({
      id: 'part-blade',
      name: 'Blade',
      parentGroupId: root.id,
      transform: transform({
        position: { x: 0.4, y: 0, z: 0 },
        rotation: qY(15),
        pivot: { x: 0.05, y: 0, z: 0 },
      }),
    })
    const clip: AnimationClip = {
      id: 'clip-spin',
      name: 'Spin',
      endFrame: 24,
      loop: true,
      tracks: [
        {
          nodeId: blade.id,
          keys: [
            key(0, { x: 0.4, y: 0, z: 0 }, qY(0)),
            key(6, { x: 0, y: 0, z: 0.4 }, qY(90)),
            key(12, { x: -0.4, y: 0, z: 0 }, qY(180)),
            key(18, { x: 0, y: 0, z: -0.4 }, qY(270)),
            key(24, { x: 0.4, y: 0, z: 0 }, qY(360)),
          ],
        },
      ],
    }
    const start = withNodes(document, [root], [blade], [clip])
    const moved = reparentNode(start, root.id, newParent.id, {
      preserveMotion: true,
    })

    const nextRoot = findNode(moved, root.id)
    expect(nextRoot.parentGroupId).toBe(newParent.id)
    expect(nextRoot.pivot).toEqual(root.pivot)
    // Descendant tracks are reused byte-identically.
    expect(moved.clips[0].tracks[0]).toBe(clip.tracks[0])
    expect(moved.clips[0].id).toBe(clip.id)
    expectWorldMotionPreserved(start, moved, blade.id)
  })

  it('converts a keyed root across its own keys and multiple clips', () => {
    const { document, newParent } = staticFrameDocument()
    const root = createGroup({
      id: 'group-relay',
      name: 'Relay',
      parentGroupId: 'group-old',
      transform: transform({
        position: { x: 0.2, y: -0.3, z: 0.15 },
        rotation: qY(12),
        scale: { x: 1.25, y: 1.25, z: 1.25 },
        pivot: { x: -0.05, y: 0.1, z: 0.2 },
      }),
    })
    const child = createPart({
      id: 'part-pin',
      name: 'Pin',
      parentGroupId: root.id,
      transform: transform({ position: { x: 0.2, y: 0, z: 0 } }),
    })
    const clipA: AnimationClip = {
      id: 'clip-a',
      name: 'A',
      endFrame: 24,
      loop: true,
      tracks: [
        {
          nodeId: root.id,
          keys: [
            key(0, { x: 0.2, y: -0.3, z: 0.15 }, qY(0)),
            // Implicit scale: this key inherits the rest scale.
            key(8, { x: 0.2, y: 0, z: 0.15 }, qY(45)),
            key(
              16,
              { x: 0.2, y: 0.3, z: 0.15 },
              qY(90),
              { x: 2, y: 2, z: 2 },
            ),
            key(24, { x: 0.2, y: -0.3, z: 0.15 }, qY(360)),
          ],
        },
        {
          nodeId: child.id,
          keys: [
            key(0, { x: 0.2, y: 0, z: 0 }, qY(0)),
            key(12, { x: 0.2, y: 0.1, z: 0 }, qY(180)),
            key(24, { x: 0.2, y: 0, z: 0 }, qY(360)),
          ],
        },
      ],
    }
    const clipB: AnimationClip = {
      id: 'clip-b',
      name: 'B',
      endFrame: 16,
      loop: false,
      tracks: [
        {
          nodeId: root.id,
          keys: [
            key(0, { x: 0.2, y: 0.1, z: 0.15 }, qY(-30)),
            key(16, { x: -0.2, y: 0.2, z: 0.15 }, qY(60)),
          ],
        },
      ],
    }
    const start = withNodes(document, [root], [child], [clipA, clipB])
    const moved = reparentNode(start, root.id, newParent.id, {
      preserveMotion: true,
    })

    // Identities never change.
    expect(moved.clips.map((clip) => clip.id)).toEqual(['clip-a', 'clip-b'])
    expect(moved.clips[0].tracks.map((track) => track.nodeId)).toEqual([
      root.id,
      child.id,
    ])
    expect(moved.clips[1].tracks[0].nodeId).toBe(root.id)
    // Descendant track and unrelated clip objects are untouched.
    expect(moved.clips[0].tracks[1]).toBe(clipA.tracks[1])
    // Frames and implicit-scale omissions survive the conversion.
    expect(moved.clips[0].tracks[0].keys.map((pose) => pose.frame)).toEqual([
      0, 8, 16, 24,
    ])
    expect(moved.clips[0].tracks[0].keys[1].scale).toBeUndefined()
    const convertedScale = moved.clips[0].tracks[0].keys[2].scale!
    expect(convertedScale.x).toBeCloseTo(8, 9)
    expect(convertedScale.y).toBeCloseTo(8, 9)
    expect(convertedScale.z).toBeCloseTo(8, 9)
    expect(findNode(moved, root.id).pivot).toEqual(root.pivot)

    expectWorldMotionPreserved(start, moved, root.id)
    expectWorldMotionPreserved(start, moved, child.id)
  })

  it('preserves motion when detaching to the root and attaching from the root', () => {
    const { document, newParent } = staticFrameDocument()
    const root = createGroup({
      id: 'group-rotor',
      name: 'Rotor',
      parentGroupId: 'group-old',
      transform: transform({
        position: { x: 0.25, y: -0.1, z: 0.3 },
        rotation: qY(35),
        pivot: { x: 0.1, y: 0, z: 0 },
      }),
    })
    const clip: AnimationClip = {
      id: 'clip-turn',
      name: 'Turn',
      endFrame: 12,
      loop: true,
      tracks: [
        {
          nodeId: root.id,
          keys: [
            key(0, { x: 0.25, y: -0.1, z: 0.3 }, qY(0)),
            key(12, { x: 0.25, y: -0.1, z: 0.3 }, qY(360)),
          ],
        },
      ],
    }
    const start = withNodes(document, [root], [], [clip])

    const detached = reparentNode(start, root.id, null, {
      preserveMotion: true,
    })
    expect(findNode(detached, root.id).parentGroupId).toBeNull()
    expectWorldMotionPreserved(start, detached, root.id)

    const attached = reparentNode(detached, root.id, newParent.id, {
      preserveMotion: true,
    })
    expect(findNode(attached, root.id).parentGroupId).toBe(newParent.id)
    expectWorldMotionPreserved(start, attached, root.id)
  })

  it('keeps one undo step and preserves the shared rig record', () => {
    const { document, newParent } = staticFrameDocument()
    const root = createGroup({
      id: 'group-arm',
      name: 'Arm',
      parentGroupId: 'group-old',
    })
    const clip: AnimationClip = {
      id: 'clip-wave',
      name: 'Wave',
      endFrame: 12,
      loop: true,
      tracks: [
        {
          nodeId: root.id,
          keys: [
            key(0, { x: 0, y: 0, z: 0 }, qY(0)),
            key(12, { x: 0, y: 0, z: 0 }, qY(360)),
          ],
        },
      ],
    }
    const sharedRig = {
      exportNamespace: 'rig',
      rootGroupId: root.id,
      controls: [
        {
          groupId: root.id,
          bindingName: 'rig_arm',
          parentGroupId: null,
          rest: {
            position: { ...root.position },
            rotation: { ...root.rotation },
            scale: { ...root.scale },
            pivot: { ...root.pivot },
          },
        },
      ],
    }
    const start = {
      ...withNodes(document, [root], [], [clip]),
      sharedRig,
    }
    const session = new EditorSession(start)

    expect(
      session.apply(
        reparentNodeEdit(root.id, newParent.id, { preserveMotion: true }),
      ),
    ).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.document.sharedRig).toBe(sharedRig)
    expectWorldMotionPreserved(start, session.document, root.id)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })
})

describe('reparentNode preserveMotion rejections', () => {
  /**
   * Axis-aligned static frames so the conversion's scale is observable
   * without a rotation mixing the columns (that case is the shear test).
   */
  function axisAlignedKeyedRoot(): {
    document: ProjectDocument
    root: GroupRecord
    newParent: GroupRecord
  } {
    const oldParent = createGroup({
      id: 'group-old',
      name: 'Old',
      transform: transform({ position: { x: 1, y: 0, z: 0 } }),
    })
    const newParent = createGroup({
      id: 'group-new',
      name: 'New',
      transform: transform({ position: { x: -1, y: 2, z: 0 } }),
    })
    const root = createGroup({
      id: 'group-root',
      name: 'Root',
      parentGroupId: oldParent.id,
      transform: transform({ position: { x: 0.2, y: 0.1, z: 0 } }),
    })
    const clip: AnimationClip = {
      id: 'clip-root',
      name: 'Root',
      endFrame: 8,
      loop: false,
      tracks: [
        {
          nodeId: root.id,
          keys: [
            key(0, { x: 0.2, y: 0.1, z: 0 }, qY(0)),
            key(8, { x: 0.2, y: 0.3, z: 0 }, qY(90)),
          ],
        },
      ],
    }
    return {
      document: createProject({
        groups: [oldParent, newParent, root],
        clips: [clip],
      }),
      root,
      newParent,
    }
  }

  it('rejects a time-varying old or new ancestor with the clip name', () => {
    const { document, root, newParent } = axisAlignedKeyedRoot()
    const animated = {
      ...document,
      clips: [
        ...document.clips,
        {
          id: 'clip-parent',
          name: 'Parent',
          endFrame: 8,
          loop: false,
          tracks: [
            {
              nodeId: newParent.id,
              keys: [
                key(0, { x: -1, y: 2, z: 0 }, qY(0)),
                key(8, { x: -1, y: 3, z: 0 }, qY(0)),
              ],
            },
          ],
        },
      ],
    }

    expect(() =>
      reparentNode(animated, root.id, newParent.id, { preserveMotion: true }),
    ).toThrow(/time-varying.*clip-parent/)
    // Legacy strict behaviour is unchanged: the animated ancestor is allowed
    // when the moved subtree itself has no keys.
    const unkeyedRoot = createGroup({
      id: 'group-unkeyed',
      name: 'Unkeyed',
      parentGroupId: 'group-old',
    })
    const unkeyed = {
      ...animated,
      groups: [...animated.groups, unkeyedRoot],
      clips: [animated.clips[animated.clips.length - 1]],
    }
    expect(() => reparentNode(unkeyed, unkeyedRoot.id, newParent.id)).not.toThrow()
  })

  it('rejects non-uniform and mirroring frame conversions', () => {
    const { document, root, newParent } = axisAlignedKeyedRoot()
    const nonUniform: GroupRecord = {
      ...newParent,
      id: 'group-stretch',
      name: 'Stretch',
      scale: { x: 2, y: 1, z: 1 },
    }
    const stretched = {
      ...document,
      groups: [...document.groups, nonUniform],
    }
    expect(() =>
      reparentNode(stretched, root.id, nonUniform.id, { preserveMotion: true }),
    ).toThrow(/non-uniform/)

    const mirrored: GroupRecord = {
      ...newParent,
      id: 'group-mirror',
      name: 'Mirror',
      scale: { x: -1, y: 1, z: 1 },
    }
    const mirroredDocument = {
      ...document,
      groups: [...document.groups, mirrored],
    }
    expect(() =>
      reparentNode(mirroredDocument, root.id, mirrored.id, {
        preserveMotion: true,
      }),
    ).toThrow(/mirroring/)
  })

  it('rejects sheared, singular and non-unit-rest conversions', () => {
    const { document, root, newParent } = axisAlignedKeyedRoot()
    // Differently rotated non-uniform old and new parents shear the
    // conversion matrix, even though each parent is itself representable.
    const rotatedOld = {
      ...document.groups.find((group) => group.id === 'group-old')!,
      rotation: qY(30),
      scale: { x: 2, y: 1, z: 1 },
    }
    const rotatedNew = {
      ...newParent,
      rotation: qY(90),
      scale: { x: 2, y: 1, z: 1 },
    }
    const shearedDocument = {
      ...document,
      groups: document.groups.map((group) => {
        if (group.id === 'group-old') return rotatedOld
        if (group.id === newParent.id) return rotatedNew
        return group
      }),
    }
    expect(() =>
      reparentNode(shearedDocument, root.id, newParent.id, {
        preserveMotion: true,
      }),
    ).toThrow(/shear/i)

    const singular: GroupRecord = {
      ...newParent,
      id: 'group-singular',
      name: 'Singular',
      scale: { x: 0, y: 1, z: 1 },
    }
    const singularDocument = {
      ...document,
      groups: [...document.groups, singular],
    }
    expect(() =>
      reparentNode(singularDocument, root.id, singular.id, {
        preserveMotion: true,
      }),
    ).toThrow(/non-invertible/)

    const nonUnit = {
      ...document,
      groups: document.groups.map((group) =>
        group.id === root.id
          ? { ...group, rotation: { x: 0, y: 0.3, z: 0, w: 0.3 } }
          : group,
      ),
    }
    expect(() =>
      reparentNode(nonUnit, root.id, newParent.id, {
        preserveMotion: true,
      }),
    ).toThrow(/not unit-length/)
  })

  it('keeps legacy strict keyed-subtree rejection and legacy results identical', () => {
    const { document, root, newParent } = axisAlignedKeyedRoot()
    expect(() => reparentNode(document, root.id, newParent.id)).toThrow(
      /animation keys/,
    )
    expect(() =>
      reparentNode(document, root.id, newParent.id, { preserveMotion: false }),
    ).toThrow(/animation keys/)

    const staticDocument = {
      ...document,
      clips: [],
    }
    const legacy = reparentNode(staticDocument, root.id, newParent.id)
    const legacyOptions: ReparentNodeOptions = { preserveMotion: false }
    const explicit = reparentNode(
      staticDocument,
      root.id,
      newParent.id,
      legacyOptions,
    )
    expect(explicit).toEqual(legacy)
  })
})

/** Keeps the helper import honest when a future refactor drops it. */
void reparentNodeEdit
