import { describe, expect, it } from 'vitest'
import type { AnimationClip } from './animationTypes'
import { setKeyEdit } from './animationEdits'
import {
  createGroup,
  createPart,
  createProject,
  type ProjectDocument,
} from './document'
import { EditorSession } from './session'
import { AnimationWorkspaceController } from '../ui/animationWorkspace'

const CLIP_ID = 'clip-flame'
const PART_ID = 'part-tongue'

function squashFixture(): ProjectDocument {
  const group = createGroup({ id: 'group-rig', name: 'Rig' })
  const part = createPart({
    id: PART_ID,
    name: 'Tongue',
    parentGroupId: group.id,
  })
  const clip: AnimationClip = {
    id: CLIP_ID,
    name: 'Flicker',
    endFrame: 24,
    loop: true,
    tracks: [],
  }
  return createProject({ groups: [group], parts: [part], clips: [clip] })
}

function workspaceFor(
  session: EditorSession,
): AnimationWorkspaceController {
  const workspace = new AnimationWorkspaceController()
  workspace.syncDocument(session.document, session.revision)
  workspace.setActive(true)
  workspace.setActiveClip(CLIP_ID)
  return workspace
}

function poseKeyAtFrame(session: EditorSession, frame: number) {
  return session.document.clips
    .find((clip) => clip.id === CLIP_ID)
    ?.tracks.find((track) => track.nodeId === PART_ID)
    ?.keys.find((key) => key.frame === frame)
}

describe('Animate-mode scale authoring', () => {
  it('stages a squash pose and saves it as one undoable scale key', () => {
    const session = new EditorSession(squashFixture())
    const workspace = workspaceFor(session)
    workspace.setFrame(6)

    const rest = workspace.poseForNode(PART_ID)
    expect(rest).not.toBeNull()
    const squash = { x: 0.75, y: 1.25, z: 0.75 }
    workspace.stageTransform(PART_ID, {
      position: { ...rest!.position },
      rotation: { ...rest!.rotation },
      scale: squash,
    })

    const staged = workspace.poseForNode(PART_ID)
    expect(staged?.scale).toEqual(squash)
    expect(session.revision).toBe(0)

    const applied = session.apply(
      setKeyEdit(CLIP_ID, PART_ID, {
        frame: 6,
        position: { ...staged!.position },
        rotation: { ...staged!.rotation },
        scale: { ...staged!.scale! },
      }),
    )

    expect(applied).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.canUndo).toBe(true)
    expect(poseKeyAtFrame(session, 6)?.scale).toEqual(squash)

    // The committed key, not the discarded staging, now drives the pose.
    workspace.syncDocument(session.document, session.revision)
    workspace.setFrame(0)
    expect(workspace.poseForNode(PART_ID)?.scale).toEqual({
      x: 1,
      y: 1,
      z: 1,
    })
    workspace.setFrame(6)
    expect(workspace.poseForNode(PART_ID)?.scale).toEqual(squash)

    expect(session.undo()).toBe(true)
    expect(session.canUndo).toBe(false)
    expect(poseKeyAtFrame(session, 6)).toBeUndefined()
  })

  it('keeps the sampled scale through a scrub between scale keys', () => {
    const session = new EditorSession(squashFixture())
    const workspace = workspaceFor(session)
    const rest = workspace.poseForNode(PART_ID)!

    workspace.setFrame(0)
    session.apply(
      setKeyEdit(CLIP_ID, PART_ID, {
        frame: 0,
        position: { ...rest.position },
        rotation: { ...rest.rotation },
        scale: { x: 1, y: 1, z: 1 },
      }),
    )
    workspace.syncDocument(session.document, session.revision)
    workspace.setFrame(24)
    const end = workspace.poseForNode(PART_ID)!
    session.apply(
      setKeyEdit(CLIP_ID, PART_ID, {
        frame: 24,
        position: { ...end.position },
        rotation: { ...end.rotation },
        scale: { x: 0.5, y: 1.5, z: 0.5 },
      }),
    )
    workspace.syncDocument(session.document, session.revision)

    workspace.setFrame(12)
    expect(workspace.poseForNode(PART_ID)?.scale?.x).toBeCloseTo(0.75)
    expect(workspace.poseForNode(PART_ID)?.scale?.y).toBeCloseTo(1.25)

    workspace.setFrame(0)
    expect(workspace.poseForNode(PART_ID)?.scale).toEqual({
      x: 1,
      y: 1,
      z: 1,
    })
    workspace.setFrame(24)
    expect(workspace.poseForNode(PART_ID)?.scale).toEqual({
      x: 0.5,
      y: 1.5,
      z: 0.5,
    })
  })
})
