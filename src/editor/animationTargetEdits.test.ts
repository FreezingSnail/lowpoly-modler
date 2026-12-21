import { describe, expect, it } from 'vitest'
import { createAnimationFixture } from './animationFixtures'
import { bakeTargetKeysEdit, previewTargetBake, targetBakeSetKeyCommands } from './animationTargetEdits'

describe('animation target bake', () => {
  const plan = { clipId: 'jump-thrust', baseRevision: 3, currentRevision: 3, keys: [{ nodeId: 'left-foot', key: { frame: 3, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } } }] }
  it('previews inclusive planted samples and one atomic key edit preserving unrelated data and scale', () => {
    const fixture = createAnimationFixture()
    const preview = previewTargetBake({ ...fixture.project, clips: fixture.clips }, plan)
    expect(preview).toMatchObject({ frameCount: 1, affectedNodeIds: ['left-foot'], replacedKeyCount: 0 })
    expect(targetBakeSetKeyCommands(preview)[0]).toMatchObject({ type: 'set-key', clipId: 'jump-thrust', nodeId: 'left-foot', frame: 3 })
    const edit = bakeTargetKeysEdit(plan)
    const next = edit({ ...fixture.project, clips: fixture.clips })
    const track = next.clips[0].tracks.find((item) => item.nodeId === 'left-foot')!
    expect(track.keys.map((key) => key.frame)).toEqual([0, 3, 6, 14, 24])
    expect(next.clips[0].tracks.find((item) => item.nodeId === 'right-foot')).toEqual(fixture.clips[0].tracks[1])
    expect(next.groups).toEqual(fixture.project.groups)
  })
  it('rejects stale and cancelled proposals before edits', () => {
    const document = { ...createAnimationFixture().project, clips: createAnimationFixture().clips }
    expect(() => previewTargetBake(document, { ...plan, currentRevision: 4 })).toThrow('stale')
    expect(() => bakeTargetKeysEdit({ ...plan, cancelled: true })(document)).toThrow('cancelled')
  })
})
