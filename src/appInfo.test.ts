import { describe, expect, it } from 'vitest'
import { APP_ID } from './appInfo'

describe('app scaffold', () => {
  it('exposes the stable app identifier', () => {
    expect(APP_ID).toBe('lowpoly-modler')
  })
})
