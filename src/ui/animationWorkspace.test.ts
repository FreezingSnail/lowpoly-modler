import { describe, expect, it } from 'vitest'
import type { AnimationClip } from '../editor/animationTypes'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { setKeyEdit } from '../editor/animationEdits'
import { EditorSession } from '../editor/session'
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

const POSE_AT = (x: number) => ({
  position: { x, y: 0, z: 0 },
  rotation: { x: 0, y: 0, z: 0, w: 1 },
})

function armedWorkspace(
  document: ProjectDocument = documentWithClip(),
): AnimationWorkspaceController {
  const workspace = controllerFor(document)
  workspace.setAutoKey(true)
  return workspace
}

describe('AnimationWorkspaceController Auto Key', () => {
  it('starts off, resets on entering Animate and on project replacement, and stays armed across clip switches', () => {
    const workspace = controllerFor(documentWithClip())
    expect(workspace.getSnapshot().autoKey).toBe(false)

    workspace.setAutoKey(true)
    expect(workspace.getSnapshot().autoKey).toBe(true)
    workspace.setActive(false)
    workspace.setActive(true)
    expect(workspace.getSnapshot().autoKey).toBe(false)

    workspace.setAutoKey(true)
    const withSecond = documentWithClip()
    withSecond.clips.push({ ...clip(), id: 'clip-other', name: 'Other' })
    workspace.syncDocument(withSecond, 2)
    expect(workspace.getSnapshot().autoKey).toBe(true)
    workspace.setActiveClip('clip-other')
    expect(workspace.getSnapshot().autoKey).toBe(true)

    workspace.syncDocument(documentWithClip(), 3, { projectReplaced: true })
    expect(workspace.getSnapshot().autoKey).toBe(false)
  })

  it('captures gesture context and commits a changed move once on release', () => {
    const workspace = armedWorkspace()
    workspace.setFrame(6)
    const gesture = workspace.beginAutoKeyGesture('part-door')
    expect(gesture).not.toBeNull()
    expect(gesture?.clipId).toBe('clip-open')
    expect(gesture?.frame).toBe(6)
    expect(gesture?.revision).toBe(1)
    expect(gesture?.initialPose.position.x).toBeCloseTo(3)

    workspace.stagePose('part-door', POSE_AT(9))
    const outcome = workspace.endAutoKeyGesture(gesture!.id)
    expect(outcome).toMatchObject({
      status: 'commit',
      clipId: 'clip-open',
      nodeId: 'part-door',
      frame: 6,
    })
    if (outcome.status === 'commit') {
      expect(outcome.pose.position.x).toBe(9)
    }
    expect(workspace.getSnapshot().stagedNodeIds).toEqual([])
    // The gesture is consumed: a duplicate release cannot commit again.
    expect(workspace.endAutoKeyGesture(gesture!.id).status).toBe('stale')
  })

  it('commits rotate-only and resize-only changes and group targets', () => {
    const workspace = armedWorkspace()
    const half = Math.SQRT1_2
    const rotated = workspace.beginAutoKeyGesture('part-door')!
    workspace.stagePose('part-door', {
      position: { x: 1, y: 0, z: 0 },
      rotation: { x: 0, y: half, z: 0, w: half },
    })
    expect(workspace.endAutoKeyGesture(rotated.id).status).toBe('commit')

    const resized = workspace.beginAutoKeyGesture('part-door')!
    workspace.stagePose('part-door', {
      ...POSE_AT(1),
      scale: { x: 2, y: 1, z: 1 },
    })
    const resizeOutcome = workspace.endAutoKeyGesture(resized.id)
    expect(resizeOutcome.status).toBe('commit')
    if (resizeOutcome.status === 'commit') {
      expect(resizeOutcome.pose.scale).toEqual({ x: 2, y: 1, z: 1 })
    }

    const group = workspace.beginAutoKeyGesture('group-rig')!
    workspace.stagePose('group-rig', POSE_AT(4))
    expect(workspace.endAutoKeyGesture(group.id)).toMatchObject({
      status: 'commit',
      nodeId: 'group-rig',
    })
  })

  it('writes nothing for an unchanged release, including a negated quaternion', () => {
    const workspace = armedWorkspace()

    const still = workspace.beginAutoKeyGesture('part-door')!
    workspace.stagePose('part-door', POSE_AT(1))
    expect(workspace.endAutoKeyGesture(still.id).status).toBe('unchanged')
    expect(workspace.getSnapshot().stagedNodeIds).toEqual([])

    const flipped = workspace.beginAutoKeyGesture('part-door')!
    workspace.stagePose('part-door', {
      position: { x: 1, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: -1 },
      scale: { x: 1, y: 1, z: 1 },
    })
    expect(workspace.endAutoKeyGesture(flipped.id).status).toBe('unchanged')

    const untouched = workspace.beginAutoKeyGesture('part-door')!
    expect(workspace.endAutoKeyGesture(untouched.id).status).toBe('unchanged')
  })

  it('leaves staging in place with Auto Key off so Add Keyframe can save it', () => {
    const workspace = controllerFor(documentWithClip())
    const gesture = workspace.beginAutoKeyGesture('part-door')!
    expect(gesture.autoKey).toBe(false)
    workspace.stagePose('part-door', POSE_AT(9))
    expect(workspace.endAutoKeyGesture(gesture.id).status).toBe('off')
    expect(workspace.getSnapshot().stagedNodeIds).toEqual(['part-door'])
    expect(workspace.poseForNode('part-door')?.position.x).toBe(9)
  })

  it('invalidates the gesture when the keying mode toggles mid-drag', () => {
    const workspace = armedWorkspace()
    const gesture = workspace.beginAutoKeyGesture('part-door')!
    workspace.stagePose('part-door', POSE_AT(9))
    workspace.setAutoKey(false)
    expect(workspace.endAutoKeyGesture(gesture.id).status).toBe('stale')
    expect(workspace.getSnapshot().stagedNodeIds).toEqual(['part-door'])

    const off = controllerFor(documentWithClip())
    const offGesture = off.beginAutoKeyGesture('part-door')!
    off.stagePose('part-door', POSE_AT(9))
    off.setAutoKey(true)
    expect(off.endAutoKeyGesture(offGesture.id).status).toBe('stale')
  })

  it('clears the preview on cancel and makes the release stale', () => {
    const workspace = armedWorkspace()
    const gesture = workspace.beginAutoKeyGesture('part-door')!
    workspace.stagePose('part-door', POSE_AT(9))
    expect(workspace.cancelAutoKeyGesture()).toBe(true)
    expect(workspace.getSnapshot().stagedNodeIds).toEqual([])
    expect(workspace.poseForNode('part-door')?.position.x).toBeCloseTo(1)
    expect(workspace.endAutoKeyGesture(gesture.id).status).toBe('stale')
    expect(workspace.cancelAutoKeyGesture()).toBe(false)
  })

  it('supersedes the gesture on frame, clip, revision, playback and mode changes', () => {
    const byFrame = armedWorkspace()
    const frameGesture = byFrame.beginAutoKeyGesture('part-door')!
    byFrame.stagePose('part-door', POSE_AT(9))
    byFrame.setFrame(9)
    expect(byFrame.endAutoKeyGesture(frameGesture.id).status).toBe('stale')

    const withSecond = documentWithClip()
    withSecond.clips.push({ ...clip(), id: 'clip-other', name: 'Other' })
    const byClip = armedWorkspace(withSecond)
    const clipGesture = byClip.beginAutoKeyGesture('part-door')!
    byClip.stagePose('part-door', POSE_AT(9))
    byClip.setActiveClip('clip-other')
    expect(byClip.endAutoKeyGesture(clipGesture.id).status).toBe('stale')

    const byRevision = armedWorkspace()
    const revisionGesture = byRevision.beginAutoKeyGesture('part-door')!
    byRevision.stagePose('part-door', POSE_AT(9))
    byRevision.syncDocument({ ...documentWithClip(), name: 'Revised' }, 2)
    expect(byRevision.endAutoKeyGesture(revisionGesture.id).status).toBe('stale')
    expect(byRevision.getSnapshot().stagedNodeIds).toEqual([])

    const byPlayback = armedWorkspace()
    const playGesture = byPlayback.beginAutoKeyGesture('part-door')!
    byPlayback.stagePose('part-door', POSE_AT(9))
    byPlayback.play()
    expect(byPlayback.endAutoKeyGesture(playGesture.id).status).toBe('stale')

    const byMode = armedWorkspace()
    const modeGesture = byMode.beginAutoKeyGesture('part-door')!
    byMode.stagePose('part-door', POSE_AT(9))
    byMode.setActive(false)
    expect(byMode.endAutoKeyGesture(modeGesture.id).status).toBe('stale')
  })

  it('supersedes the gesture when a preview targets another node', () => {
    const workspace = armedWorkspace()
    const gesture = workspace.beginAutoKeyGesture('part-door')!
    workspace.stagePose('group-rig', POSE_AT(9))
    expect(workspace.endAutoKeyGesture(gesture.id).status).toBe('stale')
    expect(workspace.getSnapshot().stagedNodeIds).toEqual(['group-rig'])
  })

  it('lets a late release from a superseded gesture pass without disturbing the newer gesture', () => {
    const workspace = armedWorkspace()
    const first = workspace.beginAutoKeyGesture('part-door')!
    workspace.stagePose('part-door', POSE_AT(9))
    workspace.cancelAutoKeyGesture()

    const second = workspace.beginAutoKeyGesture('part-door')!
    workspace.stagePose('part-door', POSE_AT(7))
    expect(workspace.endAutoKeyGesture(first.id).status).toBe('stale')
    expect(workspace.poseForNode('part-door')?.position.x).toBe(7)

    const outcome = workspace.endAutoKeyGesture(second.id)
    expect(outcome.status).toBe('commit')
    if (outcome.status === 'commit') {
      expect(outcome.pose.position.x).toBe(7)
    }
  })

  it('captures nothing outside an editable pose', () => {
    const inactive = new AnimationWorkspaceController()
    expect(inactive.beginAutoKeyGesture('part-door')).toBeNull()
    expect(inactive.endAutoKeyGesture(0).status).toBe('no-gesture')

    const workspace = armedWorkspace()
    expect(workspace.beginAutoKeyGesture(null)).toBeNull()
    expect(workspace.beginAutoKeyGesture('part-missing')).toBeNull()
  })
})

describe('Auto Key through a real EditorSession', () => {
  function sessionWorkspace() {
    const document = documentWithClip()
    const session = new EditorSession(document)
    const workspace = new AnimationWorkspaceController()
    workspace.syncDocument(document, session.revision)
    workspace.setActive(true)
    workspace.setActiveClip('clip-open')
    return { session, workspace }
  }

  function applyOutcome(
    session: EditorSession,
    outcome: ReturnType<AnimationWorkspaceController['endAutoKeyGesture']>,
  ): boolean {
    if (outcome.status !== 'commit') {
      return false
    }
    return session.apply(
      setKeyEdit(outcome.clipId, outcome.nodeId, {
        frame: outcome.frame,
        position: { ...outcome.pose.position },
        rotation: { ...outcome.pose.rotation },
        ...(outcome.pose.scale === undefined
          ? {}
          : { scale: { ...outcome.pose.scale } }),
      }),
    )
  }

  it('records exactly one undo step per completed gesture', () => {
    const { session, workspace } = sessionWorkspace()
    workspace.setAutoKey(true)
    const gesture = workspace.beginAutoKeyGesture('part-door')!
    workspace.stagePose('part-door', POSE_AT(9))

    expect(applyOutcome(session, workspace.endAutoKeyGesture(gesture.id))).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.canUndo).toBe(true)
    expect(session.document.clips[0].tracks[0].keys[0].position.x).toBe(9)

    session.undo()
    expect(session.document.clips[0].tracks[0].keys[0].position.x).toBe(1)
  })

  it('commits zero changes for cancelled and unchanged gestures', () => {
    const { session, workspace } = sessionWorkspace()
    workspace.setAutoKey(true)

    const cancelled = workspace.beginAutoKeyGesture('part-door')!
    workspace.stagePose('part-door', POSE_AT(9))
    workspace.cancelAutoKeyGesture()
    expect(
      applyOutcome(session, workspace.endAutoKeyGesture(cancelled.id)),
    ).toBe(false)

    const unchanged = workspace.beginAutoKeyGesture('part-door')!
    workspace.stagePose('part-door', POSE_AT(1))
    expect(
      applyOutcome(session, workspace.endAutoKeyGesture(unchanged.id)),
    ).toBe(false)

    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('keeps staging plus Add Keyframe working with Auto Key off', () => {
    const { session, workspace } = sessionWorkspace()
    const gesture = workspace.beginAutoKeyGesture('part-door')!
    workspace.stagePose('part-door', POSE_AT(9))
    expect(workspace.endAutoKeyGesture(gesture.id).status).toBe('off')

    const pose = workspace.poseForNode('part-door')!
    const frame = Math.round(workspace.getSnapshot().frame)
    const applied = session.apply(
      setKeyEdit('clip-open', 'part-door', {
        frame,
        position: { ...pose.position },
        rotation: { ...pose.rotation },
        ...(pose.scale === undefined ? {} : { scale: { ...pose.scale } }),
      }),
    )
    expect(applied).toBe(true)
    expect(session.document.clips[0].tracks[0].keys[0].position.x).toBe(9)
  })
})
