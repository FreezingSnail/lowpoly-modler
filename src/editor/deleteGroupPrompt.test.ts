/**
 * delete-group impact prompt (lowpoly-modler-aff.2): the confirmation copy
 * shares the descendant inventory with the MCP preview, and a cancelled
 * confirmation never reaches the session.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  confirmDeleteGroupImpact,
  formatDeleteGroupImpact,
} from './deleteGroupPrompt'
import type { DeleteGroupInventory } from './partEdits'

const inventory: DeleteGroupInventory = {
  groupIds: ['group-district', 'group-district-annex'],
  partIds: ['part-district-wall', 'part-district-sign'],
  faceCount: 2,
  clipIds: ['clip-district'],
  trackCount: 3,
  keyCount: 4,
  textureIds: ['texture-district-shared'],
}

describe('delete-group impact prompt', () => {
  it('names the parts, nested groups and affected tracks', () => {
    const message = formatDeleteGroupImpact('District', inventory)
    expect(message).toContain('Delete "District"')
    expect(message).toContain('2 parts')
    expect(message).toContain('1 nested group')
    expect(message).toContain('3 animation tracks')
    expect(message).toContain('Cmd/Ctrl+Z to undo')
  })

  it('returns false on cancel without applying anything', () => {
    const confirm = vi.fn(() => false)
    expect(confirmDeleteGroupImpact('District', inventory, confirm)).toBe(false)
    expect(confirm).toHaveBeenCalledWith(formatDeleteGroupImpact('District', inventory))
  })

  it('returns true only when the artist confirms', () => {
    expect(confirmDeleteGroupImpact('District', inventory, () => true)).toBe(true)
  })
})
