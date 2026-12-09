import { describe, expect, it } from 'vitest'
import {
  simplifyModelControlState,
  type SimplifyModelControlMode,
} from './simplifyModelControl'

const MODES: readonly SimplifyModelControlMode[] = [
  'object',
  'shape',
  'paint',
  'animate',
]

describe('simplifyModelControlState', () => {
  it('exposes the action in every editor mode', () => {
    for (const mode of MODES) {
      expect(
        simplifyModelControlState({
          mode,
          isEditing: false,
          hasEditableParts: true,
        }),
      ).toEqual({ visible: true, disabled: false })
    }
  })

  it('disables during a gesture, with no scope, or while busy', () => {
    for (const mode of MODES) {
      expect(
        simplifyModelControlState({
          mode,
          isEditing: true,
          hasEditableParts: true,
        }).disabled,
      ).toBe(true)
      expect(
        simplifyModelControlState({
          mode,
          isEditing: false,
          hasEditableParts: false,
        }).disabled,
      ).toBe(true)
      expect(
        simplifyModelControlState({
          mode,
          isEditing: false,
          hasEditableParts: true,
          busy: true,
        }).disabled,
      ).toBe(true)
    }
  })
})
