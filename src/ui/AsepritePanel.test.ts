import { describe, expect, it } from 'vitest'
import { asepriteStatusLabel, asepriteTargetHint } from './AsepritePanel'

describe('Aseprite panel model', () => {
  it('names every link state', () => {
    expect(asepriteStatusLabel({ state: 'idle' })).toBe('Not linked')
    expect(asepriteStatusLabel({ state: 'pairing' })).toBe(
      'Waiting for external app',
    )
    expect(asepriteStatusLabel({ state: 'connected' })).toContain('Connected')
    expect(
      asepriteStatusLabel({ state: 'connected', clientName: 'Aseprite' }),
    ).toBe('Aseprite connected · opening texture')
    expect(
      asepriteStatusLabel({ state: 'paused', reason: 'local-edit' }),
    ).toBe('Paused · local-edit')
    expect(asepriteStatusLabel({ state: 'linked', lastSeq: 7 })).toContain(
      'update 7',
    )
    expect(asepriteStatusLabel({ state: 'paused' })).toContain('Paused')
    expect(
      asepriteStatusLabel({ state: 'disconnected', reason: 'closed' }),
    ).toContain('closed')
  })

  it('shows dimensions and the shared-atlas warning only when relevant', () => {
    expect(asepriteTargetHint(null, null, 0)).toBeNull()
    expect(
      asepriteTargetHint('project-atlas', { width: 256, height: 265 }, 1),
    ).toBe('project-atlas · 256 × 265')
    expect(
      asepriteTargetHint('project-atlas', { width: 256, height: 265 }, 3),
    ).toBe('project-atlas · 256 × 265 · shared atlas (3 parts)')
  })
})
