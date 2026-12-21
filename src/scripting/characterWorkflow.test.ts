import { expect, it } from 'vitest'
import { createCharacterFixture } from '../editor/characterFixture'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi } from './liveEditorApi'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { validateInspectionQuery, type AnimationPreviewResult, type ShotPlanInspectionResult } from './editDsl'

const shot = {
  kind: 'shot-plan', baseRevision: 0, clipId: 'hop', width: 256, height: 256,
  views: [{cameraId:'front',frame:0}], fps:24, repeat:true,
  clearance: {subjectIds:['figure']},
}
it('finds a single cropped prop between comparison cells without changing the shot', () => {
  const session = new EditorSession(createCharacterFixture())
  const api = createLiveEditorApi({ session })
  expect(api.inspectDetails(shot)).toMatchObject({
    clearance: {complete:true, status:'clipped', examined:24,
      worst:{ right:{sourceFrame:11,nodeId:'prop'} }},
  })
  expect(session.revision).toBe(0)
  expect(session.canUndo).toBe(false)
  expect(() => api.inspectDetails({ ...shot, baseRevision: 1 })).toThrow(/revision/i)
  expect(api.inspectDetails({ ...shot, clearance:{subjectIds:['torso']} })).toMatchObject({
    clearance: {complete:true,status:'clear'},
  })
})
it('requires a pinned, unambiguous shot and validates the subject specification', () => {
  expect(validateInspectionQuery({ ...shot,views:[{source:{kind:'sequence'},frame:0}] })).toEqual([])
  for (const patch of [{baseRevision:undefined}, {views:[{view:'front'}]}, {clearance:{subjectIds:[]}},
    {clearance:{subjectIds:['figure'],safeInset:0.5}}, {views:[...shot.views,...shot.views]}]) {
    expect(validateInspectionQuery({...shot,...patch})).not.toHaveLength(0)
  }
})

it('plants, gestures, repairs a clipped shot and reopens with the prop track intact', () => {
  const fixture = createCharacterFixture()
  const session = new EditorSession(fixture)
  const api = createLiveEditorApi({ session })
  const at = (x = 0, y = 0, z = 0) => ({ x, y, z })
  const plant = api.inspectDetails({
    kind: 'target-preview', clipId: 'hop', baseRevision: 0, startFrame: 0, endFrame: 6,
    rootId: 'hip', jointId: 'knee', tipId: 'foot', offset: at(), pole: at(3), target: null,
  }) as Extract<AnimationPreviewResult, { kind: 'target-preview' }>
  const gesture = api.inspectDetails({
    kind: 'pose-preview', clipId: 'hop', baseRevision: 0, poseId: 'peace', frame: 12,
  }) as Extract<AnimationPreviewResult, { kind: 'pose-preview' }>
  expect(api.execute({ dslVersion: 1, baseRevision: 0,
    commands: [...plant.commands, ...gesture.commands] }).ok).toBe(true)
  expect(api.inspectDetails({ ...shot, baseRevision: 1 })).toMatchObject({
    clearance: { status: 'clipped', firstFailure: { sourceFrame: 11 } },
  })
  expect(api.execute({ dslVersion: 1, baseRevision: 1, commands: [
    { type: 'save-camera', cameraId: 'front', name: 'Front', replace: true, projection: 'orthographic',
      orthoHeight: 8, position: at(0,0,10), target: at() },
    { type: 'set-presentation', outputCameraId: 'front' },
  ] }).ok).toBe(true)
  const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
  expect(reopened.presentation?.outputCameraId).toBe('front')
  expect(reopened.clips[0].tracks).toEqual(expect.arrayContaining(fixture.clips[0].tracks))
  const loaded = createLiveEditorApi({ session: new EditorSession(reopened) })
  const result = loaded.inspectDetails(shot) as ShotPlanInspectionResult
  expect(result.clearance).toMatchObject({ complete: true, status: 'clear', examined: 24 })
  expect(result.clearance?.worst.right?.marginPx).toBeCloseTo(22.4)
})
