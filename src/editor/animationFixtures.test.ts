import { describe, expect, it } from 'vitest'
import { createAnimationFixture } from './animationFixtures'
import { ANIMATION_FPS } from './animationTypes'
import { EditorSession } from './session'
import { createLiveEditorApi } from '../scripting/liveEditorApi'

describe('synthetic animation fixture', () => {
  it('reproduces two deterministic clips and the documented reference interval', () => {
    const first = createAnimationFixture()
    const second = createAnimationFixture()
    expect(ANIMATION_FPS).toBe(24)
    expect(first).toEqual(second)
    expect(first.clips.map((clip) => clip.id)).toEqual(['jump-thrust', 'mechanical-reach'])
    expect(first.clips[0].tracks.find((track) => track.nodeId === 'left-foot')?.keys.slice(0, 2).map((key) => key.frame)).toEqual([0, 6])
    expect(first.clips[0].tracks.find((track) => track.nodeId === 'arm-tip')?.keys[1]).toMatchObject({ frame: 14, position: { x: 0, y: 1, z: 0 } })
    expect(first.reference).toEqual({ plantedFrames: [0, 6], targetFrame: 14, target: { x: 1, y: 1, z: 0 }, shots: ['shot-wide', 'shot-side'] })
  })
  it('includes transformed ancestry, mirrored limbs and two saved shots', () => {
    const { project } = createAnimationFixture()
    expect(project.groups.find((group) => group.id === 'jump-root')?.scale).toEqual({ x: 1.5, y: 1.5, z: 1.5 })
    expect(project.parts.find((part) => part.id === 'right-foot')?.scale.x).toBe(-1)
    expect(project.groups.find((group) => group.id === 'jump-root')?.rotation.y).toBeCloseTo(Math.SQRT1_2)
    expect(project.cameras?.map((camera) => camera.id)).toEqual(['shot-wide', 'shot-side'])
    expect(project.groups.find((group) => group.id === 'arm-elbow')?.position.x).toBe(1)
  })

  it('measures world reference positions and proves the arm overlap at an off-key frame', () => {
    const fixture = createAnimationFixture()
    const api = createLiveEditorApi({ session: new EditorSession({ ...fixture.project, clips: fixture.clips }) })
    const result = api.inspectDetails({
      kind: 'motion-analysis', clipId: 'mechanical-reach', targetIds: ['arm-tip'],
      pairs: [{ partIds: ['arm-tip', 'overlap-marker'] }],
      frameRange: { start: 0, end: 14, step: 1 },
    }) as { evaluatedFrames: number[]; pairs: Array<{ surfaceIntersection: { frame: number } | null }> }
    expect(result.evaluatedFrames).toHaveLength(15)
    const target = api.inspectDetails({ kind: 'spatial', nodeId: 'arm-tip', clipId: 'mechanical-reach', frame: 14 }) as { worldPivot: { x: number; y: number; z: number } }
    expect(target.worldPivot).toMatchObject({ x: 1, y: 1, z: 0 })
    expect(result.pairs[0].surfaceIntersection?.frame).toBe(4)
    expect(fixture.clips[1].tracks[0].keys.map((key) => key.frame)).not.toContain(4)
  })
})
