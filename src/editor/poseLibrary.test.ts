import { describe, expect, it } from 'vitest'
import { createGroup, createProject, type ProjectDocument } from './document'
import { captureSharedRig } from './sharedRig'
import { applySavedPose, capturePose, mirrorPose, savedPoses } from './poseLibrary'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'

function fixture(): ProjectDocument {
  const root = createGroup({ id: 'root', name: 'Root' })
  const left = createGroup({ id: 'left', name: 'Left Arm', parentGroupId: 'root' })
  const right = createGroup({ id: 'right', name: 'Right Arm', parentGroupId: 'root' })
  const attachment = createGroup({ id: 'attachment', name: 'Tool', parentGroupId: 'root' })
  return captureSharedRig(createProject({ id: 'pose-project', name: 'Pose', groups: [root, left, right, attachment] }), 'root', 'character')
}

describe('reusable pose library', () => {
  it('captures shared controls, mirrors explicit pairs twice, excludes attachments and applies by binding', () => {
    const document = fixture()
    const captured = capturePose(document, 'Reach', new Map([
      ['left', { position: { x: 2, y: 3, z: 4 }, rotation: { x: 0.1, y: 0.2, z: 0.3, w: 0.9 }, scale: { x: 1, y: 2, z: 1 } }],
      ['right', { position: { x: -2, y: 3, z: 4 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } }],
      ['attachment', { position: { x: 5, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } }],
    ]), 'reach')
    const stored = savedPoses(captured)[0]!
    expect(stored.poses.map((entry) => entry.binding)).toEqual(['left_arm', 'right_arm', 'tool'])
    const mapping = { left_arm: 'right_arm', right_arm: 'left_arm' }
    const twice = mirrorPose(mirrorPose(stored, mapping), mapping)
    expect(twice.poses).toEqual(stored.poses.filter((entry) => entry.binding !== 'tool'))
    const applied = applySavedPose(captured, stored)
    expect(applied.groups.find((group) => group.id === 'left')?.position).toEqual({ x: 2, y: 3, z: 4 })
    expect(mirrorPose(stored, mapping).poses.map((entry) => entry.binding)).not.toContain('tool')
  })

  it('rejects asymmetric mappings and incompatible rigs atomically', () => {
    const document = capturePose(fixture(), 'Reach', new Map([
      ['left', { position: { x: 1, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } }],
    ]), 'reach')
    const pose = savedPoses(document)[0]!
    expect(() => mirrorPose(pose, { left_arm: 'right_arm' })).toThrow(/not symmetric/)
    expect(() => applySavedPose({ ...document, sharedRig: { ...document.sharedRig!, exportNamespace: 'other' } }, pose)).toThrow(/incompatible/)
  })

  it('survives a project archive save and reopen', () => {
    const document = capturePose(fixture(), 'Reach', new Map([
      ['left', { position: { x: 1, y: 2, z: 3 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } }],
    ]), 'reach')
    const reopened = decodeProjectArchive(encodeProjectArchive(document))
    expect(savedPoses(reopened)).toEqual(savedPoses(document))
  })
})
