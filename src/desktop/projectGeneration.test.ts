import { describe, expect, it } from 'vitest'
import {
  advanceProjectGeneration,
  isOperationCurrent,
  isProjectGenerationCurrent,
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

  it('rejects an async outcome from a replaced project', () => {
    expect(isProjectGenerationCurrent(2, 2)).toBe(true)
    expect(isProjectGenerationCurrent(3, 2)).toBe(false)
  })

  it('rejects a dialog operation from a reopened dialog on the same project', () => {
    const operation = { generation: 4, operationId: 1 }
    expect(isOperationCurrent(4, 1, operation)).toBe(true)
    // Same project generation, but the dialog was closed and reopened.
    expect(isOperationCurrent(4, 2, operation)).toBe(false)
    // The project was replaced.
    expect(isOperationCurrent(5, 1, operation)).toBe(false)
  })
})
