import { describe, expect, it } from 'vitest'
import type { AnimationClip } from '../editor/animationTypes'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { AnimationWorkspaceController } from './animationWorkspace'

function clip(loop = false): AnimationClip {
  return {
    id: 'clip-open',
    name: 'Open',
    endFrame: 24,
    loop,
    tracks: [
      {
        nodeId: 'part-door',
        keys: [
          {
            frame: 0,
            position: { x: 1, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
          {
            frame: 12,
            position: { x: 5, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
          {
            frame: 24,
            position: { x: 5, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
        ],
      },
    ],
  }
}

function documentWithClip(clipRecord = clip()): ProjectDocument {
  const group = createGroup({ id: 'group-rig', name: 'Rig' })
  const part = createPart({
    id: 'part-door',
    name: 'Door',
    parentGroupId: group.id,
    transform: {
      ...createIdentityTransform(),
      position: { x: 1, y: 0, z: 0 },
    },
  })
  return createProject({
    groups: [group],
    parts: [part],
    clips: [clipRecord],
  })
}

function controllerFor(document: ProjectDocument): AnimationWorkspaceController {
  const workspace = new AnimationWorkspaceController()
  workspace.syncDocument(document, 1)
  workspace.setActive(true)
  workspace.setActiveClip('clip-open')
  return workspace
}

describe('AnimationWorkspaceController', () => {
  it('samples a clip pose and reports staged nodes without editing the document', () => {
    const document = documentWithClip()
    const workspace = controllerFor(document)

    expect(workspace.getSnapshot().frame).toBe(0)
    expect(workspace.poseForNode('part-door')?.position.x).toBeCloseTo(1)

    workspace.setFrame(6)
    expect(workspace.poseForNode('part-door')?.position.x).toBeCloseTo(3)

    workspace.stagePose('part-door', {
      position: { x: 9, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
    })
    expect(workspace.getSnapshot().stagedNodeIds).toEqual(['part-door'])
    expect(
      workspace.getSnapshot().poseOverrides.get('part-door')?.position.x,
    ).toBeCloseTo(9)
    expect(document.clips[0].tracks[0].keys[1].position.x).toBe(5)
  })

  it('retains sampled and staged scale in snapshot poses', () => {
    const scaled = clip()
    scaled.tracks[0].keys = scaled.tracks[0].keys.map((key) => ({
      ...key,
      scale: {
        x: key.frame === 0 ? 1 : 3,
        y: key.frame === 0 ? 1 : 3,
        z: key.frame === 0 ? 1 : 3,
      },
    }))
    const workspace = controllerFor(documentWithClip(scaled))

    workspace.setFrame(6)
    expect(workspace.poseForNode('part-door')?.scale?.x).toBeCloseTo(2)
    expect(
      workspace.getSnapshot().poseOverrides.get('part-door')?.scale?.x,
    ).toBeCloseTo(2)

    workspace.stagePose('part-door', {
      position: { x: 9, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 5, y: 6, z: 7 },
    })
    expect(workspace.getSnapshot().poseOverrides.get('part-door')?.scale).toEqual(
      { x: 5, y: 6, z: 7 },
    )
    expect(workspace.poseForNode('part-door')?.scale).toEqual({
      x: 5,
      y: 6,
      z: 7,
    })

    workspace.clearStaging()
    workspace.stageTransform('part-door', {
      position: { x: 2, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 9, y: 8, z: 7 },
    })
    expect(workspace.poseForNode('part-door')?.scale).toEqual({
      x: 9,
      y: 8,
      z: 7,
    })
  })

  it('discards staging on scrub and clip switch', () => {
    const workspace = controllerFor(documentWithClip())
    const staged = {
      position: { x: 9, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
    }

    workspace.stagePose('part-door', staged)
    workspace.setFrame(3)
    expect(workspace.getSnapshot().stagedNodeIds).toEqual([])
    expect(workspace.poseForNode('part-door')?.position.x).toBeCloseTo(2)

    workspace.stagePose('part-door', staged)
    workspace.setActiveClip('clip-open')
    expect(workspace.getSnapshot().stagedNodeIds).toEqual(['part-door'])

    const withSecond = documentWithClip()
    withSecond.clips.push({ ...clip(), id: 'clip-other', name: 'Other' })
    workspace.syncDocument(withSecond, 2)
    workspace.stagePose('part-door', staged)
    workspace.setActiveClip('clip-other')
    expect(workspace.getSnapshot().stagedNodeIds).toEqual([])
    expect(workspace.getSnapshot().frame).toBe(0)
  })

  it('drops stale staging when a committed revision replaces the baseline', () => {
    const document = documentWithClip()
    const workspace = controllerFor(document)
    workspace.stagePose('part-door', {
      position: { x: 9, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
    })
    expect(workspace.getSnapshot().stagedNodeIds).toEqual(['part-door'])

    const revised: ProjectDocument = {
      ...document,
      name: 'Revised',
    }
    workspace.syncDocument(revised, 2)

    expect(workspace.getSnapshot().stagedNodeIds).toEqual([])
    expect(workspace.poseForNode('part-door')?.position.x).toBeCloseTo(1)
  })

  it('stops a one-shot at the end and wraps a looping clip', () => {
    const oneShot = controllerFor(documentWithClip(clip(false)))
    oneShot.play()
    oneShot.advance(12 / 24)
    expect(oneShot.getSnapshot().frame).toBeCloseTo(12)
    oneShot.advance(40 / 24)
    expect(oneShot.getSnapshot().frame).toBe(24)
    expect(oneShot.getSnapshot().playing).toBe(false)

    const looping = controllerFor(documentWithClip(clip(true)))
    looping.play()
    looping.advance(25 / 24)
    expect(looping.getSnapshot().frame).toBeCloseTo(1)
    expect(looping.getSnapshot().playing).toBe(true)
    expect(looping.poseForNode('part-door')?.position.x).toBeCloseTo(
      1 + 4 / 12,
    )
  })

  it('snaps the playhead to a whole frame on pause and scrub for editing', () => {
    const workspace = controllerFor(documentWithClip())
    workspace.play()
    workspace.advance(0.1) // 2.4 frames at 24 fps, fractional while playing
    expect(workspace.getSnapshot().frame).toBeCloseTo(2.4)
    expect(workspace.getSnapshot().playing).toBe(true)

    workspace.pause()
    expect(workspace.getSnapshot().frame).toBe(2)
    // The paused pose is sampled at the same whole frame a key would use.
    expect(workspace.poseForNode('part-door')?.position.x).toBeCloseTo(
      1 + 4 * (2 / 12),
    )

    workspace.setFrame(6.6)
    expect(workspace.getSnapshot().frame).toBe(7)
  })

  it('returns the rest pose after leaving Animate', () => {
    const workspace = controllerFor(documentWithClip())
    workspace.setFrame(6)
    expect(workspace.poseForNode('part-door')?.position.x).toBeCloseTo(3)

    workspace.setActive(false)
    expect(workspace.getSnapshot().poseOverrides.size).toBe(0)
    expect(workspace.poseForNode('part-door')?.position.x).toBeCloseTo(1)
  })

  it('falls back to the committed rest pose for an unkeyed target', () => {
    const group = createGroup({ id: 'group-rig', name: 'Rig' })
    const keyed = createPart({
      id: 'part-door',
      name: 'Door',
      parentGroupId: group.id,
    })
    const loose = createPart({
      id: 'part-loose',
      name: 'Loose',
      transform: {
        ...createIdentityTransform(),
        position: { x: 4, y: 2, z: 1 },
      },
    })
    const workspace = new AnimationWorkspaceController()
    workspace.syncDocument(
      createProject({
        groups: [group],
        parts: [keyed, loose],
        clips: [clip()],
      }),
      1,
    )
    workspace.setActive(true)
    workspace.setActiveClip('clip-open')

    expect(workspace.poseForNode('part-loose')?.position).toEqual({
      x: 4,
      y: 2,
      z: 1,
    })
  })
})
