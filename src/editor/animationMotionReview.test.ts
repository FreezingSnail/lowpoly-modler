import { describe, expect, it } from 'vitest'
import { createPart, createProject, createIdentityTransform } from './document'
import { createBoxMesh } from './primitives'
import { sampleMotionReview } from './animationMotionReview'
import type { AnimationClip } from './animationTypes'

describe('sampleMotionReview', () => {
  it('samples a world pivot trail and bounded onion wireframes without document changes', () => {
    const part = createPart({ id: 'part', name: 'Part', mesh: createBoxMesh({ idPrefix: 'part' }), transform: createIdentityTransform() })
    const document = createProject({ parts: [part] })
    const clip: AnimationClip = { id: 'clip', name: 'Clip', endFrame: 4, loop: false, tracks: [{ nodeId: part.id, keys: [
      { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
      { frame: 4, position: { x: 4, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
    ] }] }
    const review = sampleMotionReview(document, clip, part.id, 2, { x: 0, y: 1, z: 0 }, 2, 2)
    expect(review.trail).toHaveLength(5)
    expect(review.trail[2].x).toBeCloseTo(2)
    expect(review.trail[2].y).toBeCloseTo(1)
    expect(review.previous).toHaveLength(2)
    expect(review.next).toHaveLength(2)
    expect(review.previous[0].wireSegments.length).toBeGreaterThan(0)
    expect(review.next[1].frame).toBe(4)
    expect(document.parts[0].position.x).toBe(0)
  })

  it('limits onion counts and clamps to the clip interval', () => {
    const part = createPart({ id: 'part', name: 'Part' })
    const document = createProject({ parts: [part] })
    const clip: AnimationClip = { id: 'clip', name: 'Clip', endFrame: 2, loop: false, tracks: [] }
    expect(() => sampleMotionReview(document, clip, part.id, 0, { x: 0, y: 0, z: 0 }, 13, 1)).toThrow(/0 to 12/)
    const review = sampleMotionReview(document, clip, part.id, 0, { x: 0, y: 0, z: 0 }, 2, 2)
    expect(review.trail).toHaveLength(3)
    expect(review.previous).toHaveLength(0)
    expect(review.next).toHaveLength(2)
  })
})
