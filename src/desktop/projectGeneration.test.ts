import { describe, expect, it } from 'vitest'
import {
  advanceProjectGeneration,
  projectIdentityName,
} from './projectGeneration'

describe('desktop project identity', () => {
  it('advances only a successful replacement', () => {
    expect(advanceProjectGeneration(0, null)).toBe(0)
    expect(advanceProjectGeneration(4, { document: { name: 'Next' } })).toBe(5)
  })

  it('keeps the current name after a failed open', () => {
    expect(projectIdentityName('Current', null)).toBe('Current')
    expect(projectIdentityName('Current', { document: { name: 'Next' } })).toBe(
      'Next',
    )
  })
})
