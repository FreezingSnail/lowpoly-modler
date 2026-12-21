import { describe, expect, it } from 'vitest'
import { Vector3 } from 'three'
import { createCharacterFixture } from '../editor/characterFixture'
import { clipPoseOverrides } from '../editor/animationPose'
import { planChainBake } from '../editor/chainBake'
import { targetBakeSetKeyCommands } from '../editor/animationTargetEdits'
import { EditorSession } from '../editor/session'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import { encodeProjectArchive, decodeProjectArchive } from '../storage/projectArchive'
import { validateInspectionQuery, type AnimationPreviewResult } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'

const zero = { x: 0, y: 0, z: 0 }
const plant = {
  kind: 'target-preview' as const, baseRevision: 0, rootId: 'hip', jointId: 'knee', tipId: 'foot',
  clipId: 'hop', startFrame: 0, endFrame: 6, pole: { ...zero, x: 3 }, target: null, offset: zero,
}
const gesture = { kind: 'pose-preview' as const, baseRevision: 0, clipId: 'hop', frame: 10, poseId: 'peace' }
function setup(project = createCharacterFixture()) {
  const session = new EditorSession(project)
  const api = createLiveEditorApi({ session })
  return { session, api }
}

describe('read-only animation inspection', () => {
  it('offers exactly the editor solve and plants every frame in a single undoable batch', () => {
    const { session, api } = setup()
    const before = session.document
    const preview = api.inspectDetails(plant) as Extract<AnimationPreviewResult, { kind: 'target-preview' }>
    expect(preview.commands).toEqual(targetBakeSetKeyCommands(planChainBake(before, 0, plant)))
    expect(preview).toMatchObject({ frameCount: 7, revision: 0, replacedKeyCount: 0 })
    expect(preview.pointError).toBeLessThan(0.001)
    expect(preview.worstPointFrame).toBeLessThanOrEqual(6)
    expect(session.document).toBe(before)
    expect(session.canUndo).toBe(false)
    expect(api.execute({ dslVersion: 1, baseRevision: 0, commands: preview.commands }).ok).toBe(true)
    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    const foot = reopened.parts.find(p => p.id === 'foot')!
    const point = (frame: number) => new Vector3().applyMatrix4(createNodeWorldMatrix(
      foot, reopened, clipPoseOverrides(reopened, reopened.clips[0], frame)))
    for (let i = 1; i <= 6; i++) expect(point(i).distanceTo(point(0))).toBeLessThan(0.001)
    expect(point(7).distanceTo(point(0))).toBeGreaterThan(0.001)
    expect(api.inspectDetails({ ...plant, baseRevision: 1 })).toMatchObject({ replacedKeyCount: 14 })
    expect(() => api.inspectDetails(plant)).toThrow(/revision/)
    session.undo()
    expect(session.document).toEqual(before)
    expect(session.redo()).toBe(true)
  })

  it('lists only stored bindings and keys an explicit gesture without rewriting other tracks', () => {
    const { session, api } = setup()
    const before = session.document
    const poses = api.inspectDetails({ kind: 'saved-poses', baseRevision: 0 }) as Extract<AnimationPreviewResult, { kind: 'saved-poses' }>
    expect(poses.items).toHaveLength(1)
    const [a,b] = poses.items[0].bindings
    const preview = api.inspectDetails(gesture) as Extract<AnimationPreviewResult, { kind: 'pose-preview' }>
    expect(preview.affectedNodeIds.sort()).toEqual(['index','middle'])
    expect(api.inspectDetails({ ...gesture, counterparts: { [a]: b, [b]: a } })).toMatchObject({ frameCount: 1 })
    expect(() => api.inspectDetails({ ...gesture, counterparts: { [a]: b } })).toThrow(/symmetric/)
    expect(() => api.inspectDetails({ ...gesture, counterparts: { bad: 'bad' } })).toThrow(/binding/)
    expect(session.canUndo).toBe(false)
    expect(api.execute({ dslVersion: 1, baseRevision: 0, commands: preview.commands }).ok).toBe(true)
    expect(session.document.clips[0].tracks).toEqual(expect.arrayContaining(before.clips[0].tracks))
    expect(session.document.groups).toEqual(before.groups)
  })

  it('rejects malformed, unreachable and incomplete plans without partial changes', () => {
    const { session, api } = setup()
    for (const request of [
      { ...plant, pole: { ...zero, z: NaN } }, { ...plant, aim: {} }, { ...plant, startFrame: 7 },
      { ...plant, typo: true }, { ...gesture, frame: -1 }, { kind: 'saved-poses' },
    ]) expect(validateInspectionQuery(request).length).toBeGreaterThan(0)
    expect(() => api.inspectDetails({ ...plant, target: { ...zero, y: 100 } })).toThrow(/Frame 0.*unreachable/)
    expect(() => api.inspectDetails({ ...plant, rootId: 'figure' })).toThrow(/root/)
    expect(() => api.inspectDetails({ ...gesture, poseId: 'missing' })).toThrow(/Unknown saved pose/)
    expect(session.canUndo).toBe(false)
  })

  it('reports singular ancestors and ambiguous poles without changing the scene', () => {
    const singular = createCharacterFixture()
    singular.groups.find(g => g.id === 'figure')!.scale.x = 0
    const broken = setup(singular)
    expect(() => broken.api.inspectDetails(plant)).toThrow(/hip.*Frame 0.*Singular/)
    expect(broken.session.canUndo).toBe(false)
    const straight = createCharacterFixture()
    straight.clips[0].tracks = []
    straight.groups.find(g => g.id === 'stand')!.rotation = { ...zero, w: 1 }
    straight.groups.find(g => g.id === 'knee')!.position.x = 0
    straight.parts.find(p => p.id === 'foot')!.position.x = 0
    const { api, session } = setup(straight)
    expect(() => api.inspectDetails({ ...plant, target: zero, pole: zero })).toThrow(/ambiguous-pole/)
    expect(session.canUndo).toBe(false)
  })

  it('rejects a saved gesture when its rig is missing', () => {
    const project = createCharacterFixture()
    delete project.sharedRig
    const { api, session } = setup(project)
    expect(() => api.inspectDetails(gesture)).toThrow(/incompatible/)
    expect(session.canUndo).toBe(false)
  })

  it('rejects a transaction exceeding the four-chunk limit', () => {
    const project = createCharacterFixture()
    project.clips[0].endFrame = 120
    project.clips[0].tracks = []
    const { api, session } = setup(project)
    expect(() => api.inspectDetails({ ...plant, endFrame: 90, offset: { ...zero, x: 0.1 } })).toThrow(/256 key/)
    expect(session.canUndo).toBe(false)
  })
})
