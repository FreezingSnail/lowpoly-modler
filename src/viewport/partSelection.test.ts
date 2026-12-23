import { describe, expect, it } from 'vitest'
import { selectionOutlinePartIds, togglePartSelection } from './partSelection'

describe('togglePartSelection', () => {
  it('toggles the same three parts in selection order', () => {
    const afterFirst = togglePartSelection([], 'body')
    const afterSecond = togglePartSelection(afterFirst, 'wheel')
    const afterThird = togglePartSelection(afterSecond, 'prop')

    expect(afterFirst).toEqual(['body'])
    expect(afterSecond).toEqual(['body', 'wheel'])
    expect(afterThird).toEqual(['body', 'wheel', 'prop'])
  })

  it('removing an earlier member keeps the last-selected primary', () => {
    const selected = ['body', 'wheel', 'prop']

    expect(togglePartSelection(selected, 'body')).toEqual(['wheel', 'prop'])
    expect(togglePartSelection(selected, 'wheel')).toEqual(['body', 'prop'])
    // The primary is the last entry, so it is unchanged by either removal.
    expect(togglePartSelection(selected, 'wheel').at(-1)).toBe('prop')
  })

  it('removing the primary makes the previous member primary', () => {
    expect(togglePartSelection(['body', 'wheel', 'prop'], 'prop')).toEqual([
      'body',
      'wheel',
    ])
  })

  it('toggling the only selected part empties the selection', () => {
    expect(togglePartSelection(['body'], 'body')).toEqual([])
  })

  it('re-selecting a removed member appends it as the new primary', () => {
    const withoutBody = togglePartSelection(['body', 'wheel', 'prop'], 'body')

    expect(togglePartSelection(withoutBody, 'body')).toEqual([
      'wheel',
      'prop',
      'body',
    ])
  })

  it('does not mutate the previous selection', () => {
    const selected = ['body', 'wheel']

    togglePartSelection(selected, 'prop')
    togglePartSelection(selected, 'body')

    expect(selected).toEqual(['body', 'wheel'])
  })
})

describe('selectionOutlinePartIds', () => {
  it('outlines every selected part in order, not only the primary', () => {
    expect(
      selectionOutlinePartIds({
        selectedPartIds: ['body', 'wheel', 'prop'],
        primaryPartId: 'prop',
      }),
    ).toEqual(['body', 'wheel', 'prop'])
  })

  it('reflects removing a non-primary member while the primary stays', () => {
    expect(
      selectionOutlinePartIds({
        selectedPartIds: ['body', 'prop'],
        primaryPartId: 'prop',
      }),
    ).toEqual(['body', 'prop'])
  })

  it('falls back to the primary part for a legacy selection', () => {
    expect(
      selectionOutlinePartIds({
        selectedPartIds: [],
        primaryPartId: 'body',
      }),
    ).toEqual(['body'])
  })

  it('outlines nothing when nothing is selected', () => {
    expect(
      selectionOutlinePartIds({ selectedPartIds: [], primaryPartId: null }),
    ).toEqual([])
  })

  it('stays duplicate-free and primary-last across 100 toggle cycles', () => {
    // F05: selection-only changes are pure list transitions consumed by
    // the viewport selection effect; they must never need a document
    // sync, and the outline ids must stay consistent at every step.
    const ids = ['body', 'wheel', 'prop']
    let selected: readonly string[] = []
    for (let index = 0; index < 100; index += 1) {
      const before = selected
      selected = togglePartSelection(selected, ids[index % ids.length])
      expect(before).not.toBe(selected)
      expect(new Set(selected).size).toBe(selected.length)
      const outlined = selectionOutlinePartIds({
        selectedPartIds: selected,
        primaryPartId: selected.at(-1) ?? null,
      })
      expect(outlined).toEqual(selected)
    }
  })

  it('O1: preserves order and uniqueness at 0/1/100/305 selection sizes', () => {
    // The reconciler matches membership by these ordered ids; steady pose
    // ticks must see a byte-identical list to hit the zero-churn fast path.
    for (const size of [0, 1, 100, 305]) {
      const ids = Array.from({ length: size }, (_, i) => `part-${i}`)
      const outlined = selectionOutlinePartIds({
        selectedPartIds: ids,
        primaryPartId: ids.at(-1) ?? null,
      })
      expect(outlined).toEqual(ids)
      expect(new Set(outlined).size).toBe(size)
    }
    // Primary fallback stays a single-entry outline at any scale.
    expect(
      selectionOutlinePartIds({ selectedPartIds: [], primaryPartId: 'solo' }),
    ).toEqual(['solo'])
  })

  it('collapses duplicate ids so a part never gets two helpers', () => {
    expect(
      selectionOutlinePartIds({
        selectedPartIds: ['body', 'wheel', 'body'],
        primaryPartId: 'body',
      }),
    ).toEqual(['body', 'wheel'])
  })
})
