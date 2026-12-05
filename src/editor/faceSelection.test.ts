import { describe, expect, it } from 'vitest'
import {
  CROSS_PART_SELECTION_REASON,
  applyShapeFacePick,
  type ShapeFaceSelection,
} from './faceSelection'

const EMPTY: ShapeFaceSelection = { partId: null, faceIds: [] }

describe('applyShapeFacePick', () => {
  it('replaces the whole selection on an ordinary click', () => {
    expect(
      applyShapeFacePick(
        { partId: 'part-a', faceIds: ['a1', 'a2'] },
        { partId: 'part-b', faceId: 'b1', additive: false },
      ),
    ).toEqual({
      kind: 'replace',
      selection: { partId: 'part-b', faceIds: ['b1'] },
    })
  })

  it('toggles faces on the selected part with Shift', () => {
    const added = applyShapeFacePick(
      { partId: 'part-a', faceIds: ['a1'] },
      { partId: 'part-a', faceId: 'a2', additive: true },
    )
    expect(added).toEqual({
      kind: 'toggle',
      selection: { partId: 'part-a', faceIds: ['a1', 'a2'] },
    })

    expect(
      applyShapeFacePick(added.selection, {
        partId: 'part-a',
        faceId: 'a1',
        additive: true,
      }),
    ).toEqual({
      kind: 'toggle',
      selection: { partId: 'part-a', faceIds: ['a2'] },
    })
  })

  it('starts a Shift selection when nothing is selected', () => {
    expect(
      applyShapeFacePick(EMPTY, {
        partId: 'part-a',
        faceId: 'a1',
        additive: true,
      }),
    ).toEqual({
      kind: 'toggle',
      selection: { partId: 'part-a', faceIds: ['a1'] },
    })
  })

  it('blocks a cross-part Shift-click instead of joining parts', () => {
    const current: ShapeFaceSelection = { partId: 'part-a', faceIds: ['a1'] }
    expect(
      applyShapeFacePick(current, {
        partId: 'part-b',
        faceId: 'b1',
        additive: true,
      }),
    ).toEqual({
      kind: 'blocked',
      selection: current,
      reason: CROSS_PART_SELECTION_REASON,
    })
  })

  it('clears on a background pick', () => {
    expect(
      applyShapeFacePick(
        { partId: 'part-a', faceIds: ['a1'] },
        { partId: null, faceId: null, additive: true },
      ),
    ).toEqual({
      kind: 'clear',
      selection: { partId: null, faceIds: [] },
    })
  })
})
