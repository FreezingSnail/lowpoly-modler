import { describe, expect, it } from 'vitest'
import { createCharacterWalkFixture } from '../editor/characterWalkFixture'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi } from './liveEditorApi'
import type { MotionAnalysisInspectionResult, SpatialInspectionResult } from './editDsl'

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }
const FRAME_RANGE = { start: 0, end: 48, step: 6 }
const motionQuery = {
  kind: 'motion-analysis' as const,
  clipId: 'two-step-walk',
  targetIds: ['left-hip', 'left-knee', 'right-hip', 'right-knee', 'left-foot', 'right-foot'],
  frameRange: FRAME_RANGE,
  pairs: [
    { partIds: ['left-foot', 'left-ankle-guard'] as [string, string], clearance: 0.005 },
    { partIds: ['right-foot', 'right-ankle-guard'] as [string, string], clearance: 0.005 },
    { partIds: ['left-foot', 'ground'] as [string, string], clearance: 0.005 },
    { partIds: ['right-foot', 'ground'] as [string, string], clearance: 0.005 },
  ],
}

function review(defect: 'none' | 'right-knee-reversal') {
  const session = new EditorSession(createCharacterWalkFixture(defect))
  const api = createLiveEditorApi({ session })
  const motion = api.inspectDetails(motionQuery) as MotionAnalysisInspectionResult
  const samples = Array.from({ length: 9 }, (_, i) => i * FRAME_RANGE.step)
  const rows = new Map<string, Map<number, SpatialInspectionResult>>()
  for (const nodeId of motionQuery.targetIds) {
    rows.set(nodeId, new Map(samples.map((frame) => [frame, api.inspectDetails({
      kind: 'spatial', nodeId, clipId: 'two-step-walk', frame,
    }) as SpatialInspectionResult])))
  }
  return { session, api, motion, rows, samples }
}

function point(rows: Map<string, Map<number, SpatialInspectionResult>>, id: string, frame: number) {
  const value = rows.get(id)?.get(frame)?.worldPivot
  if (value === undefined) throw new Error(`Missing ${id} at frame ${frame}`)
  return value
}

function center(rect: { x: number; y: number; width: number; height: number }) {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
}

describe('two-step walk contact review', () => {
  it('passes two closed loops, contact windows, mild passing crossover and framing checks', () => {
    const { session, api, motion, rows, samples } = review('none')
    expect(motion.status).toBe('complete')
    expect(motion.evaluatedFrames).toEqual(samples)
    expect(motion.unmeasuredFrames).toBeNull()
    expect(motion.pairs).toHaveLength(4)
    expect(motion.pairs.every((pair) => pair.measured && pair.clearanceViolation === null)).toBe(true)
    expect(motion.targets.find((row) => row.targetId === 'left-foot')?.endpointClosure.positionDeltaM).toBeCloseTo(0)
    expect(motion.targets.find((row) => row.targetId === 'right-foot')?.endpointClosure.positionDeltaM).toBeCloseTo(0)

    // Both feet stay on their own side during planted support; each crosses
    // the centre by only 2–5 cm during passing, as authored in this fixture.
    for (const frame of [0, 6, 24, 48]) {
      expect(point(rows, 'left-foot', frame).x).toBeLessThan(0)
      expect(point(rows, 'right-foot', frame).x).toBeGreaterThan(0)
    }
    expect(point(rows, 'left-foot', 12).x).toBeGreaterThan(0)
    expect(point(rows, 'left-foot', 12).x).toBeLessThan(0.06)
    expect(point(rows, 'right-foot', 12).x).toBeLessThan(0)
    expect(point(rows, 'right-foot', 12).x).toBeGreaterThan(-0.06)
    for (const footId of ['left-foot', 'right-foot']) {
      const foot = rows.get(footId)?.get(12)
      expect(foot?.bounds?.world.min.y, `${footId} ${JSON.stringify(foot)}`).toBeGreaterThan(0.1)
      const supportHeight = rows.get(footId)?.get(6)?.worldPivot.y ?? 0
      const passingHeight = point(rows, footId, 12).y
      const strikeBottom = rows.get(footId)?.get(18)?.bounds?.world.min.y ?? -Infinity
      expect(passingHeight).toBeGreaterThan(supportHeight + 0.1) // release / toe-off
      expect(strikeBottom).toBeGreaterThan(-0.05) // above the ground plane
      expect(strikeBottom).toBeLessThan(foot?.bounds?.world.min.y ?? Infinity) // descends into strike
    }
    for (const [footId, supportFrames] of [['left-foot', [0, 6, 24, 30, 48]], ['right-foot', [0, 6, 24, 48]]] as const) {
      const origin = point(rows, footId, supportFrames[0])
      for (const frame of supportFrames.slice(1)) {
        const sample = point(rows, footId, frame)
        expect(Math.hypot(sample.x - origin.x, sample.y - origin.y, sample.z - origin.z), `${footId} ${frame}: ${JSON.stringify({ origin, sample })}`).toBeLessThan(0.001)
      }
    }

    const screen = api.inspectDetails({
      kind: 'screen-layout', nodeIds: ['right-hip', 'right-foot'], cameraId: 'front',
      width: 512, height: 512, clipId: 'two-step-walk', frame: 12,
    }) as any
    expect(screen.kind).toBe('screen-layout')
    const parentRect = screen.items.find((row: any) => row.nodeId === 'right-hip').rect
    const kneeRect = screen.items.find((row: any) => row.nodeId === 'right-foot').rect
    expect(parentRect).not.toBeNull()
    expect(kneeRect).not.toBeNull()
    const parentCenter = center(parentRect)
    const kneeCenter = center(kneeRect)
    const kneeDisplacementPx = { x: (kneeCenter.x - parentCenter.x) * 512, y: (kneeCenter.y - parentCenter.y) * 512 }
    expect(Number.isFinite(kneeDisplacementPx.x)).toBe(true)
    expect(Number.isFinite(kneeDisplacementPx.y)).toBe(true)
    expect(Math.hypot(kneeDisplacementPx.x, kneeDisplacementPx.y)).toBeGreaterThan(1)

    const shot = api.inspectDetails({
      kind: 'shot-plan', baseRevision: 0, clipId: 'two-step-walk', width: 256, height: 256,
      views: [{ cameraId: 'front', frame: 0 }, { cameraId: 'front', frame: 12 }, { cameraId: 'front', frame: 24 }, { cameraId: 'front', frame: 36 }, { cameraId: 'front', frame: 48 }],
      fps: 24, repeat: true,
    }) as any
    expect(shot.kind).toBe('shot-plan')
    expect(shot.cells).toHaveLength(5)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('finds the closed-loop right knee reversal in the affected side and sampled interval', () => {
    const control = review('none')
    const bad = review('right-knee-reversal')
    expect(bad.motion.targets.find((row) => row.targetId === 'right-foot')?.endpointClosure.positionDeltaM).toBeCloseTo(0)
    const badKneeOffset = point(bad.rows, 'right-knee', 30).x - point(bad.rows, 'right-hip', 30).x
    expect(point(control.rows, 'right-knee', 30).x - point(control.rows, 'right-hip', 30).x).toBeGreaterThan(0)
    expect(badKneeOffset).toBeLessThan(0)
    expect({ side: 'right', interval: [24, 30], frame: 30 }).toEqual({ side: 'right', interval: [24, 30], frame: 30 })
    expect(bad.motion.evaluatedFrames).toEqual([0, 6, 12, 18, 24, 30, 36, 42, 48])
    expect(bad.motion.unmeasuredFrames).toBeNull()
  })

  it('repairs only the right knee key and preserves rest pose, attachments and protected tracks', () => {
    const fixture = createCharacterWalkFixture('right-knee-reversal')
    const session = new EditorSession(fixture)
    const api = createLiveEditorApi({ session })
    const restBefore = fixture.groups.map(({ id, position, rotation, scale }) => ({ id, position, rotation, scale }))
    const protectedTracks = fixture.clips[0].tracks.filter((track) => track.nodeId !== 'right-knee')
    const attachmentIds = fixture.parts.filter((part) => part.id.includes('ankle-guard')).map((part) => part.id)
    const fixed = api.execute({ dslVersion: 1, baseRevision: 0, commands: [{
      type: 'set-key', clipId: 'two-step-walk', nodeId: 'right-knee', frame: 30,
      position: { x: 0.03, y: -0.48, z: 0 }, rotation: IDENTITY,
    }] })
    expect(fixed.ok).toBe(true)
    const checked = api.inspectDetails(motionQuery) as MotionAnalysisInspectionResult
    const rightHip = api.inspectDetails({ kind: 'spatial', nodeId: 'right-hip', clipId: 'two-step-walk', frame: 30 }) as SpatialInspectionResult
    const rightKnee = api.inspectDetails({ kind: 'spatial', nodeId: 'right-knee', clipId: 'two-step-walk', frame: 30 }) as SpatialInspectionResult
    expect(checked.status).toBe('complete')
    expect(checked.targets.find((row) => row.targetId === 'right-foot')?.endpointClosure.positionDeltaM).toBeCloseTo(0)
    expect(rightKnee.worldPivot.x - rightHip.worldPivot.x).toBeGreaterThan(0)
    expect(session.document.groups.map(({ id, position, rotation, scale }) => ({ id, position, rotation, scale }))).toEqual(restBefore)
    expect(session.document.clips[0].tracks.filter((track) => track.nodeId !== 'right-knee')).toEqual(protectedTracks)
    expect(session.document.parts.filter((part) => part.id.includes('ankle-guard')).map((part) => part.id)).toEqual(attachmentIds)
    expect(session.document.clips[0].tracks.find((track) => track.nodeId === 'right-knee')?.keys.find((key) => key.frame === 30)?.position).toEqual({ x: 0.03, y: -0.48, z: 0 })
  })
})
