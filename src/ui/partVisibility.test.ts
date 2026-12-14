/**
 * Session-only hide/restore subset helpers (aff.4): unrelated hidden parts,
 * export visibility, revision and undo history never change.
 */
import { describe, expect, it } from 'vitest'
import {
  hidePartSubset,
  restorableSubsetCount,
  restorePartSubset,
} from './partVisibility'

describe('hidePartSubset', () => {
  it('hides only the requested subset and remembers it', () => {
    const current = new Set(['other'])
    const result = hidePartSubset(current, ['a', 'b'])
    expect([...result.hiddenPartIds]).toEqual(['other', 'a', 'b'])
    expect(result.restoreSubset).toEqual(['a', 'b'])
    expect(result.addedPartIds).toEqual(['a', 'b'])
    // Input set is never mutated.
    expect([...current]).toEqual(['other'])
  })

  it('keeps already hidden members out of the remembered subset', () => {
    const result = hidePartSubset(new Set(['a']), ['a', 'b', 'c'])
    expect([...result.hiddenPartIds]).toEqual(['a', 'b', 'c'])
    expect(result.restoreSubset).toEqual(['b', 'c'])
    expect(result.addedPartIds).toEqual(['b', 'c'])
  })

  it('is a no-op for an empty selection', () => {
    const result = hidePartSubset(new Set(['a']), [])
    expect([...result.hiddenPartIds]).toEqual(['a'])
    expect(result.restoreSubset).toEqual([])
  })
})

describe('restorePartSubset', () => {
  it('restores exactly the remembered subset and leaves other hidden parts', () => {
    const result = restorePartSubset(new Set(['other', 'a', 'b']), ['a', 'b'])
    expect([...result.hiddenPartIds]).toEqual(['other'])
    expect(result.restoredPartIds).toEqual(['a', 'b'])
  })

  it('restores only the subset members that are still hidden', () => {
    const result = restorePartSubset(new Set(['a']), ['a', 'b'])
    expect([...result.hiddenPartIds]).toEqual([])
    expect(result.restoredPartIds).toEqual(['a'])
  })

  it('does not touch unrelated hidden parts on an empty subset', () => {
    const result = restorePartSubset(new Set(['a', 'b']), [])
    expect([...result.hiddenPartIds]).toEqual(['a', 'b'])
    expect(result.restoredPartIds).toEqual([])
  })

  it('counts only still-hidden subset members', () => {
    expect(restorableSubsetCount(new Set(['a', 'c']), ['a', 'b', 'c'])).toBe(2)
    expect(restorableSubsetCount(new Set(), ['a'])).toBe(0)
  })
})
