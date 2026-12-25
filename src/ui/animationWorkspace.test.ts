import { readFileSync } from 'node:fs'
import { join } from 'node:path'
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

function clip(loop = false, fps?: AnimationClip['fps']): AnimationClip {
  return {
    id: 'clip-open',
    name: 'Open',
    endFrame: 24,
    loop,
    ...(fps === undefined ? {} : { fps }),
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

// F2: structural snapshot identity + subscription behaviour. Fractional
// advances while playing must not replace the structural snapshot or notify
// structural subscribers; paused edits, terminal stops and lifecycle resets
// publish the final current state immediately.
describe('AnimationWorkspaceController structural snapshot (F2)', () => {
  it('keeps structural identity across 48 fractional advances while playing', () => {
    const workspace = controllerFor(documentWithClip(clip(true)))
    workspace.play()
    const structuralBefore = workspace.getStructuralSnapshot()
    let structuralNotifications = 0
    const unsubscribe = workspace.subscribeStructural(() => {
      structuralNotifications += 1
    })
    let fullNotifications = 0
    const unsubscribeFull = workspace.subscribe(() => {
      fullNotifications += 1
    })

    for (let tick = 0; tick < 48; tick += 1) {
      workspace.advance(1 / 48)
    }

    expect(workspace.getStructuralSnapshot()).toBe(structuralBefore)
    expect(structuralNotifications).toBe(0)
    expect(fullNotifications).toBe(48)
    expect(workspace.getSnapshot().advanceCount).toBe(48)
    expect(workspace.getSnapshot().playing).toBe(true)
    unsubscribe()
    unsubscribeFull()
  })

  it('keeps structural identity across a fractional loop wrap', () => {
    const workspace = controllerFor(documentWithClip(clip(true)))
    workspace.setFrame(23)
    workspace.play()
    const structuralBefore = workspace.getStructuralSnapshot()
    workspace.advance(2 / 24)
    expect(workspace.getSnapshot().frame).toBeCloseTo(1)
    expect(workspace.getSnapshot().playing).toBe(true)
    expect(workspace.getStructuralSnapshot()).toBe(structuralBefore)
  })

  it('publishes a new structural snapshot on manual pause with the snapped frame', () => {
    const workspace = controllerFor(documentWithClip(clip(true)))
    workspace.play()
    workspace.advance(3.4 / 24)
    const structuralBefore = workspace.getStructuralSnapshot()
    workspace.pause()
    const structuralAfter = workspace.getStructuralSnapshot()
    expect(structuralAfter).not.toBe(structuralBefore)
    expect(structuralAfter.playing).toBe(false)
    expect(structuralAfter.frame).toBe(3)
    expect(structuralAfter.frame).toBe(workspace.getSnapshot().frame)
  })

  it('publishes the terminal structural state at one-shot clip end', () => {
    const workspace = controllerFor(documentWithClip(clip(false)))
    workspace.play()
    const structuralBefore = workspace.getStructuralSnapshot()
    workspace.advance(30 / 24)
    const snapshot = workspace.getSnapshot()
    expect(snapshot.playing).toBe(false)
    expect(snapshot.frame).toBe(24)
    expect(workspace.getStructuralSnapshot()).not.toBe(structuralBefore)
    expect(workspace.getStructuralSnapshot().playing).toBe(false)
    expect(workspace.getStructuralSnapshot().frame).toBe(24)
  })

  it('publishes structural changes for scrub, auto-key, staging and clip switch while paused', () => {
    const workspace = controllerFor(documentWithClip())
    const seen: string[] = []
    workspace.subscribeStructural(() => {
      const s = workspace.getStructuralSnapshot()
      seen.push(`${s.activeClipId}:${s.frame}:${s.autoKey}:${s.stagedNodeIds.join(',')}`)
    })
    workspace.setFrame(6)
    workspace.setAutoKey(true)
    workspace.stagePose('part-door', {
      position: { x: 9, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
    })
    workspace.clearStaging()
    workspace.setActiveClip(null)
    expect(seen).toEqual([
      'clip-open:6:false:',
      'clip-open:6:true:',
      'clip-open:6:true:part-door',
      'clip-open:6:true:',
      'null:0:true:',
    ])
  })

  it('publishes the final state on document replacement / project reset', () => {
    const workspace = controllerFor(documentWithClip())
    workspace.setAutoKey(true)
    workspace.setFrame(5)
    const before = workspace.getStructuralSnapshot()
    const replacement = documentWithClip()
    workspace.syncDocument(replacement, 2, { projectReplaced: true })
    const after = workspace.getStructuralSnapshot()
    expect(after).not.toBe(before)
    // Project replacement re-arms Auto Key off and re-samples from frame 5
    // clamped into the replacement clip.
    expect(after.autoKey).toBe(false)
    expect(after.frame).toBe(workspace.getSnapshot().frame)
    expect(after.poseOverrides).toBe(workspace.getSnapshot().poseOverrides)
  })

  it('pause-then-set-key frame equals the displayed (snapshotted) frame', () => {
    const workspace = controllerFor(documentWithClip(clip(true)))
    workspace.play()
    workspace.advance(7.6 / 24)
    workspace.pause()
    const displayed = Math.round(workspace.getStructuralSnapshot().frame)
    const pose = workspace.poseForNode('part-door')!
    // The App set-key path reads getSnapshot() fresh; it must agree with
    // what the paused structural display shows.
    expect(Math.round(workspace.getSnapshot().frame)).toBe(displayed)
    expect(displayed).toBe(8)
    expect(pose.position.x).toBeGreaterThan(1)
  })

  it('M01: suspension-sized advance resumes at the absolute looping position and counts dropped presentations', () => {
    // 60 fps authored clip: one nominal tick, then a 5 s hidden-tab gap.
    const workspace = controllerFor(documentWithClip(clip(true, 60)))
    workspace.play()
    workspace.advance(1 / 60)
    const structuralBefore = workspace.getStructuralSnapshot()
    workspace.advance(5)
    const snapshot = workspace.getSnapshot()
    // Absolute: 1 + 300 = 301 source frames, wrapped half-open over 24.
    expect(snapshot.frame).toBeCloseTo(301 % 24, 9)
    expect(snapshot.playing).toBe(true)
    // Structural identity survives the fractional/wrapped advance (F2).
    expect(workspace.getStructuralSnapshot()).toBe(structuralBefore)
    // Cadence is reported separately from the authored 60 fps rate.
    expect(snapshot.authoredFps).toBe(60)
    expect(snapshot.presentedCount).toBe(2)
    expect(snapshot.droppedPresentationCount).toBe(299)
    expect(snapshot.measuredPreviewFps).toBeCloseTo(2 / (5 + 1 / 60), 9)
    expect(snapshot.measuredPreviewFps).not.toBe(60)

    const metadata = workspace.getTimingMetadata()
    expect(metadata?.authoredFps).toBe(60)
    expect(metadata?.requestedOutputFps).toBeNull()
    expect(metadata?.droppedPresentationCount).toBe(299)
    expect(metadata?.presentedCount).toBe(2)
    expect(metadata?.durationSeconds).toBeCloseTo(24 / 60, 12)
  })

  it('GIF-style suspension (no advance calls) leaves structural identity and playback intent intact', () => {
    const workspace = controllerFor(documentWithClip(clip(true)))
    workspace.play()
    workspace.advance(1 / 24)
    const structuralBefore = workspace.getStructuralSnapshot()
    const frameBefore = workspace.getSnapshot().frame
    // App cancels its RAF while the GIF modal is open; the workspace simply
    // receives no advance() calls and keeps `playing` armed.
    expect(workspace.getSnapshot().playing).toBe(true)
    expect(workspace.getStructuralSnapshot()).toBe(structuralBefore)
    expect(workspace.getSnapshot().frame).toBe(frameBefore)
    workspace.advance(1 / 24)
    expect(workspace.getSnapshot().frame).toBeGreaterThan(frameBefore)
    expect(workspace.getStructuralSnapshot()).toBe(structuralBefore)
  })
})

// M01 per-clip clock: authored fps drives advance; legacy clips stay 24.
describe('AnimationWorkspaceController per-clip clock (M01)', () => {
  it('advances a 60 fps clip at 60 source frames per second, legacy at 24', () => {
    const fast = controllerFor(documentWithClip(clip(true, 60)))
    expect(fast.getSnapshot().authoredFps).toBe(60)
    fast.play()
    fast.advance(0.25) // 15 source frames at 60 fps (6 at legacy 24)
    expect(fast.getSnapshot().frame).toBeCloseTo(15)

    const legacy = controllerFor(documentWithClip(clip(true)))
    expect(legacy.getSnapshot().authoredFps).toBe(24)
    legacy.play()
    legacy.advance(0.25)
    expect(legacy.getSnapshot().frame).toBeCloseTo(6)
  })

  it('holds the terminal frame for play-once and wraps a loop at the authored rate', () => {
    const once = controllerFor(documentWithClip(clip(false, 60)))
    once.play()
    once.advance(1) // 60 source frames: past the 24-frame terminal
    expect(once.getSnapshot().frame).toBe(24)
    expect(once.getSnapshot().playing).toBe(false)

    const looping = controllerFor(documentWithClip(clip(true, 60)))
    looping.play()
    looping.advance(1) // 60 % 24 = 12, half-open wrap
    expect(looping.getSnapshot().frame).toBeCloseTo(12)
    expect(looping.getSnapshot().playing).toBe(true)
  })

  it('seeks and clamps at the authored clip end regardless of rate', () => {
    const workspace = controllerFor(documentWithClip(clip(false, 60)))
    workspace.setFrame(999)
    expect(workspace.getSnapshot().frame).toBe(24)
    workspace.setFrame(6.6)
    expect(workspace.getSnapshot().frame).toBe(7)
    expect(workspace.getTimingMetadata()?.authoredFps).toBe(60)
    expect(workspace.getTimingMetadata()?.endFrame).toBe(24)
  })

  it('rejects an invalid stored clip fps on advance without moving the playhead', () => {
    const bad = clip(false, 25 as never)
    const workspace = controllerFor(documentWithClip(bad))
    // Publish path stays non-throwing: authoredFps reports null.
    expect(workspace.getSnapshot().authoredFps).toBeNull()
    workspace.play()
    expect(() => workspace.advance(0.1)).toThrow(/clip fps must be one of 24, 30, 48, 60/)
    expect(workspace.getSnapshot().frame).toBe(0)
    expect(workspace.getSnapshot().advanceCount).toBe(0)
    expect(() => workspace.getTimingMetadata()).toThrow(/clip fps must be one of/)
  })

  it('reports null timing metadata with no active clip', () => {
    const workspace = new AnimationWorkspaceController()
    expect(workspace.getTimingMetadata()).toBeNull()
  })
})

describe('AnimationWorkspaceController layered clips (M06 repair)', () => {
  it('snapshot poses compose ordered layers over base, including layer-only nodes', () => {
    const group = createGroup({ id: 'group-rig', name: 'Rig' })
    const door = createPart({
      id: 'part-door',
      name: 'Door',
      parentGroupId: group.id,
      transform: { ...createIdentityTransform(), position: { x: 1, y: 0, z: 0 } },
    })
    const arm = createPart({
      id: 'part-arm',
      name: 'Arm',
      parentGroupId: group.id,
      transform: { ...createIdentityTransform(), position: { x: 0, y: 1, z: 0 } },
    })
    const layered: AnimationClip = {
      id: 'clip-open',
      name: 'Open',
      endFrame: 24,
      loop: false,
      tracks: [
        {
          nodeId: 'part-door',
          keys: [
            { frame: 0, position: { x: 1, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
            { frame: 24, position: { x: 5, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
          ],
        },
      ],
      layers: [
        {
          id: 'layer-lift',
          name: 'Lift',
          mode: 'additive',
          weight: 1,
          tracks: [
            {
              nodeId: 'part-door',
              keys: [
                { frame: 0, position: { x: 1, y: 2, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
                { frame: 24, position: { x: 1, y: 2, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
              ],
              referencePose: {
                position: { x: 1, y: 0, z: 0 },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
              },
            },
            {
              nodeId: 'part-arm',
              keys: [
                { frame: 0, position: { x: 3, y: 1, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
                { frame: 24, position: { x: 3, y: 1, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
              ],
            },
          ],
        },
      ],
    }
    const document = createProject({ groups: [group], parts: [door, arm], clips: [layered] })
    const workspace = controllerFor(document)

    // setFrame snaps to whole frames (6.5 -> 7): base x = 1 + 4*(7/24);
    // additive lift adds +2y. (Fractional-frame parity is pinned against
    // clipPoseOverrides in animationLayers.test.ts.)
    workspace.setFrame(6.5)
    expect(workspace.getSnapshot().frame).toBe(7)
    const doorPose = workspace.poseForNode('part-door')!
    expect(doorPose.position.x).toBeCloseTo(1 + 4 * (7 / 24), 9)
    expect(doorPose.position.y).toBeCloseTo(2, 9)
    // Layer-only node (no base track) previews at its override pose.
    expect(workspace.poseForNode('part-arm')!.position).toEqual({ x: 3, y: 1, z: 0 })
    expect(workspace.getSnapshot().poseOverrides.get('part-arm')!.position.x).toBe(3)
    // Document untouched by preview sampling.
    expect(document.clips[0].tracks).toHaveLength(1)
  })
})

// 1.12: App's RAF loop passes full absolute elapsed seconds to advance()
// (no 0.25 s clamp). Verify the policy on a hidden-tab gap and that App.tsx
// no longer contains the clamp.
describe('1.12 RAF absolute elapsed policy (hidden-tab resume, no cumulative drift)', () => {
  function tickLoop(
    workspace: AnimationWorkspaceController,
    timestamps: readonly number[],
  ): void {
    let last = timestamps[0]!
    for (const now of timestamps.slice(1)) {
      const elapsed = Math.max((now - last) / 1000, 0)
      last = now
      workspace.advance(elapsed)
    }
  }

  it('resumes at the same absolute frame as an uninterrupted 60 Hz clock', () => {
    // 60 fps authored clip, 24-frame half-open loop (0.4 s per loop).
    const document = documentWithClip(clip(true, 60))
    const totalSeconds = 6.5
    const step = 1 / 60
    const continuous = controllerFor(document)
    continuous.play()
    const continuousTimestamps = Array.from(
      { length: Math.round(totalSeconds * 60) + 1 },
      (_, i) => i * step * 1000,
    )
    tickLoop(continuous, continuousTimestamps)

    // Same wall-clock span, split by a 5 s hidden-tab suspension:
    // 0..0.5 s at 60 Hz, one RAF at 5.5 s, then 5.5..6.5 s at 60 Hz.
    const resumed = controllerFor(document)
    resumed.play()
    const resumedTimestamps: number[] = []
    for (let i = 0; i <= 30; i += 1) resumedTimestamps.push(i * step * 1000)
    resumedTimestamps.push(5500)
    for (let i = 1; i <= 60; i += 1) resumedTimestamps.push(5500 + i * step * 1000)
    expect(resumedTimestamps[resumedTimestamps.length - 1]).toBeCloseTo(6500, 9)
    tickLoop(resumed, resumedTimestamps)

    // Absolute continuous position: 6.5 s * 60 fps = 390 frames; 390 % 24 = 6.
    expect(continuous.getSnapshot().frame).toBeCloseTo(6, 9)
    expect(resumed.getSnapshot().frame).toBeCloseTo(continuous.getSnapshot().frame, 9)
    expect(resumed.getSnapshot().playing).toBe(true)
    // The suspension is accounted for as skipped presentations, not lost time.
    expect(resumed.getSnapshot().presentedCount).toBe(91)
    expect(resumed.getSnapshot().droppedPresentationCount).toBe(299)
    expect(resumed.getTimingMetadata()?.droppedPresentationCount).toBe(299)
  })

  it('App.tsx RAF loop has no elapsed clamp', () => {
    const appSrc = readFileSync(join(process.cwd(), 'src/App.tsx'), 'utf8')
    expect(appSrc).not.toMatch(/Math\.min\(\(now - last\)\s*\/\s*1000,\s*0\.25\)/)
    expect(appSrc).toMatch(/animationWorkspace\.advance\(elapsed\)/)
  })
})
