import { describe, expect, it } from 'vitest'
import { setKeyEdit } from './animationEdits'
import { animationBranchResetIsCurrent, planAnimationBranchReset } from './animationBranchReset'
import { createGroup, createIdentityTransform, createProject } from './document'
import { AnimationWorkspaceController } from '../ui/animationWorkspace'
import { EditorSession } from './session'

const identity = { x: 0, y: 0, z: 0, w: 1 }
const rotated = { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 }

function resetFixture() {
  const root = createGroup({ id: 'root', name: 'Root', transform: { ...createIdentityTransform(), position: { x: 1, y: 0, z: 0 } } })
  const child = createGroup({ id: 'child', name: 'Child', parentGroupId: root.id, transform: { ...createIdentityTransform(), position: { x: 0, y: 2, z: 0 } } })
  const leaf = createGroup({ id: 'leaf', name: 'Unkeyed leaf', parentGroupId: child.id })
  const sibling = createGroup({ id: 'sibling', name: 'Sibling' })
  return createProject({
    groups: [root, child, leaf, sibling],
    cameras: [{ id: 'camera', name: 'Camera', position: { x: 0, y: 0, z: 5 }, target: { x: 0, y: 0, z: 0 }, projection: 'perspective', fovDegrees: 50 }],
    clips: [{
      id: 'clip', name: 'Move', endFrame: 10, loop: false,
      tracks: [
        { nodeId: 'root', keys: [{ frame: 0, position: { x: 3, y: 0, z: 0 }, rotation: rotated }, { frame: 5, position: { x: 4, y: 0, z: 0 }, rotation: rotated }] },
        { nodeId: 'child', keys: [{ frame: 0, position: { x: 0, y: 4, z: 0 }, rotation: rotated }, { frame: 5, position: { x: 0, y: 5, z: 0 }, rotation: rotated }] },
        { nodeId: 'sibling', keys: [{ frame: 5, position: { x: 8, y: 0, z: 0 }, rotation: rotated }] },
      ],
      cameraTracks: [{ cameraId: 'camera', keys: [{ frame: 5, eye: { x: 0, y: 0, z: 5 }, rotation: identity, focus: 5, fovDegrees: 50 }] }],
    }],
  })
}

describe('animation branch reset', () => {
  it('plans rest locals for a keyed parent and descendants only at the current frame', () => {
    const document = resetFixture()
    const plan = planAnimationBranchReset(document, 'clip', 'root', 5)
    expect(plan.nodeIds).toEqual(['root', 'child'])
    expect(plan.keys.map(({ key }) => key)).toEqual([
      { frame: 5, position: { x: 1, y: 0, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 } },
      { frame: 5, position: { x: 0, y: 2, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 } },
    ])
    const committed = plan.keys.reduce((next, { nodeId, key }) => setKeyEdit(plan.clipId, nodeId, key)(next), document)
    const before = document.clips[0]
    const after = committed.clips[0]
    expect(after.tracks.find(track => track.nodeId === 'root')?.keys[0]).toEqual(before.tracks.find(track => track.nodeId === 'root')?.keys[0])
    expect(after.tracks.find(track => track.nodeId === 'sibling')).toEqual(before.tracks.find(track => track.nodeId === 'sibling'))
    expect(after.cameraTracks).toEqual(before.cameraTracks)
    expect(after.tracks.find(track => track.nodeId === 'root')?.keys[1]).toMatchObject({ frame: 5, position: { x: 1, y: 0, z: 0 }, rotation: identity })
    const session = new EditorSession(document)
    expect(session.apply(current => plan.keys.reduce((next, { nodeId, key }) => setKeyEdit(plan.clipId, nodeId, key)(next), current))).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document.clips[0].tracks.find(track => track.nodeId === 'root')?.keys[1].position).toEqual({ x: 4, y: 0, z: 0 })
  })

  it('stages and discards the reset under either Auto Key setting without writing a key', () => {
    for (const autoKey of [false, true]) {
      const document = resetFixture()
      const workspace = new AnimationWorkspaceController()
      workspace.syncDocument(document, 1)
      workspace.setActive(true)
      workspace.setActiveClip('clip')
      workspace.setFrame(5)
      workspace.setAutoKey(autoKey)
      const plan = planAnimationBranchReset(document, 'clip', 'root', 5)
      workspace.stagePoses(plan.keys.map(({ nodeId, key }) => ({ nodeId, pose: key })))
      expect(workspace.getSnapshot().stagedNodeIds).toEqual(['root', 'child'])
      expect(workspace.getSnapshot().autoKey).toBe(autoKey)
      expect(workspace.poseForNode('root')?.position).toEqual({ x: 1, y: 0, z: 0 })
      workspace.clearStaging()
      expect(workspace.getSnapshot().stagedNodeIds).toEqual([])
      expect(workspace.getSnapshot().autoKey).toBe(autoKey)
      expect(workspace.poseForNode('root')?.position).toEqual({ x: 4, y: 0, z: 0 })
      expect(document.clips[0].tracks.find(track => track.nodeId === 'root')?.keys[1].position).toEqual({ x: 4, y: 0, z: 0 })
    }
  })

  it('rejects a staged reset after revision, target, frame, clip or staged-node drift', () => {
    const plan = planAnimationBranchReset(resetFixture(), 'clip', 'root', 5)
    const current = {
      revision: 4, currentRevision: 4, selectedNodeId: 'root',
      activeClipId: 'clip', frame: 5, stagedNodeIds: ['root', 'child'],
    }
    expect(animationBranchResetIsCurrent(plan, current)).toBe(true)
    expect(animationBranchResetIsCurrent(plan, { ...current, currentRevision: 5 })).toBe(false)
    expect(animationBranchResetIsCurrent(plan, { ...current, selectedNodeId: 'sibling' })).toBe(false)
    expect(animationBranchResetIsCurrent(plan, { ...current, frame: 4 })).toBe(false)
    expect(animationBranchResetIsCurrent(plan, { ...current, activeClipId: 'other' })).toBe(false)
    expect(animationBranchResetIsCurrent(plan, { ...current, stagedNodeIds: ['root'] })).toBe(false)
  })
})
