import { expect, it } from 'vitest'
import { createCharacterFixture } from '../editor/characterFixture'
import { gifSampleSchedule, type GifDirection } from './gifPlan'
import { planShotClearance, scanShotClearance, type ShotClearanceInput } from './shotClearance'

function fixture(direction: GifDirection = 'forward'): ShotClearanceInput {
  const document = createCharacterFixture()
  const clip = document.clips![0]
  return { document, clip, schedule: gifSampleSchedule(clip, { repeat: true, startFrame: 0, endFrame: 24,
    frameStep: 1, direction }), source: {kind:'camera',cameraId:'front'}, subjectIds:['figure','prop'],
    width:600,height:600 }
}

it.each(['forward','reverse','bounce'] as const)('reports single-frame excursion in %s presentation order', direction => {
  const input = fixture(direction)
  const result = planShotClearance(input)
  expect(result.status).toBe('clipped')
  expect(result.complete).toBe(true)
  expect(result.examined).toBe(input.schedule.samples.length)
  expect(result.worst.right).toMatchObject({nodeId:'prop',sourceFrame:11,
    outputIndex:input.schedule.sourceFrames.indexOf(11)})
  expect(result.worst.right!.marginPx).toBeCloseTo(-30)
  expect(result.firstFailure?.sourceFrame).toBe(11)
  if (direction === 'forward') expect(result.examined).toBe(24)
})

it('distinguishes safe area and crop, ignores scenery and checks only displayed samples', () => {
  const input = fixture()
  const schedule = gifSampleSchedule(input.clip,{repeat:true,startFrame:0,endFrame:24,
    frameStep:2,direction:'forward'})
  expect(planShotClearance({...input,schedule}).status).toBe('clear')
  expect(planShotClearance({...input,schedule,width:320}).status).toBe('clipped')
  expect(planShotClearance({...input,schedule,width:360}).status).toBe('unsafe')
  expect(planShotClearance({...input,schedule,width:360,safeInset:0}).status).toBe('clear')
  expect(planShotClearance({...input,schedule,subjectIds:['backdrop']}).status).toBe('clipped')
})

it('uses camera cuts and perspective clip planes before dividing', () => {
  const input = fixture()
  const clip = { ...input.clip, cameraCuts:[{frame:0,cameraId:'front'},{frame:10,cameraId:'side'}] }
  const source = {kind:'sequence'} as const
  const side = input.document.cameras!.find(c => c.id === 'side')!
  // The oversized set extends behind the side camera. Pin the test lens
  // to the figure's depth before moving its near plane through the hand.
  side.near = .1
  side.far = 30
  expect(planShotClearance({...input,clip,source}).status).toBe('clear')
  side.near = 8
  const report = planShotClearance({...input,clip,source})
  expect(report.firstFailure).toMatchObject({sourceFrame:10, reason:'depth'})
})

it('distinguishes incomplete coverage, cancellation, invalid inputs and budget exhaustion', () => {
  const input = fixture()
  for (const patch of [{subjectIds:[]},{hiddenPartIds:new Set(['prop'])},{vertexBudget:0}]) {
    expect(planShotClearance({...input,...patch})).toMatchObject({status:'incomplete',complete:false})
  }
  expect(() => planShotClearance({...input,safeInset:.5})).toThrow(RangeError)
  expect(() => planShotClearance({...input,subjectIds:['missing']})).toThrow(RangeError)
  const abort = new AbortController()
  const scan = scanShotClearance({...input,signal:abort.signal})
  scan.next()
  abort.abort()
  expect(scan.next().value).toMatchObject({examined:1,complete:false,incompleteReasons:['Cancelled.']})
})

it('samples animated framing shifts through a cut without changing the export inputs', () => {
  const input = fixture()
  const keys = [0, 6, 7, 8].map(frame => ({
    frame, eye:{x:0,y:0,z:10}, rotation:{x:0,y:0,z:0,w:1}, focus:10, orthoHeight:6,
    shift:{x:frame === 7 ? .4 : 0,y:0},
  }))
  const clip = { ...input.clip, cameraCuts:[{frame:0,cameraId:'front'}],
    cameraTracks:[{cameraId:'front',keys}] }
  const before = JSON.stringify({input,clip})
  const report = planShotClearance({...input,clip,source:{kind:'sequence'}})
  expect(report.firstFailure).toMatchObject({sourceFrame:7,nodeId:'torso',reason:'unsafe'})
  expect(report.worst.right!.marginPx).toBeCloseTo(-110)
  expect(JSON.stringify({input,clip})).toBe(before)
})
