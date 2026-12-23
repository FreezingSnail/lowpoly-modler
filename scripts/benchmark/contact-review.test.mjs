import { describe, expect, it } from 'vitest'
import { contactReviewFixtures } from './contact-review-fixtures'
import { packAutomaticMotionReviewDocument, reviewMotion } from '../../src/editor/automaticMotionReview'

describe('contact review benchmark fixtures', () => {
  it('keeps packed and full results byte-for-byte equivalent for control and both dense workloads', () => {
    for (const fixture of contactReviewFixtures) {
      const expected = reviewMotion(fixture.document, fixture.spec)
      const packed = packAutomaticMotionReviewDocument(fixture.document, fixture.spec)
      expect(reviewMotion(packed, fixture.spec), fixture.name).toEqual(expected)
      expect(reviewMotion(packed, fixture.spec), fixture.name).toEqual(expected)
      expect(packed.textures).toEqual([])
    }
  })

  it('detects pair-order drift and a truncated work budget', () => {
    const shells = contactReviewFixtures[1]
    const complete = reviewMotion(shells.document, shells.spec)
    expect(complete.pairs.length).toBeGreaterThan(1)
    expect(() => expect({ ...complete, pairs: [...complete.pairs].reverse() }).toEqual(complete)).toThrow()

    const control = contactReviewFixtures[0]
    const zeroBudget = reviewMotion(control.document, { ...control.spec, triangleBudget: 0 })
    expect(zeroBudget.partial).toBe(true)
    // The deep-equality oracle used by the benchmarks must reject a
    // zero-budget (truncated) result as it would a native candidate's.
    const completeControl = reviewMotion(control.document, control.spec)
    expect(zeroBudget).not.toEqual(completeControl)
    expect(() => expect(zeroBudget).toEqual(completeControl)).toThrow()
  })

  it('records non-intersecting near-coplanar contacts under tolerance', () => {
    const panels = contactReviewFixtures[2]
    const result = reviewMotion(panels.document, panels.spec)
    expect(result.partial).toBe(false)
    expect(result.pairs).toHaveLength(1)
    expect(result.pairs[0].confirmedFrames).toEqual([])
    expect(result.pairs[0].contactFrames.length).toBeGreaterThan(0)
  })
})
