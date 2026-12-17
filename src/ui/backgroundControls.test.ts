import { describe, expect, it } from 'vitest'
import {
  createProject,
  patchProjectPresentation,
  type ProjectPresentationPatch,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import {
  backgroundHex,
  backgroundColorPatch,
  backgroundSelectValue,
  planBackgroundSelect,
  resolveBackgroundControlView,
} from './backgroundControls'

function applyPatch(
  session: EditorSession,
  patch: ProjectPresentationPatch | null,
): boolean {
  if (patch === null) return false
  return session.apply((current) => patchProjectPresentation(current, patch))
}

describe('toolbar background controls', () => {
  it('discovers Custom from a fresh default, picks a colour, and undoes one edit', () => {
    const session = new EditorSession(createProject())
    const fresh = session.document
    expect(resolveBackgroundControlView(fresh.presentation?.background, false))
      .toEqual({
        selectValue: 'transparent',
        customHex: '#000000',
        showCustomPicker: false,
      })

    // Selecting Custom opens the picker locally without an edit/undo step.
    const selectCustom = planBackgroundSelect('custom')
    expect(selectCustom).toEqual({ pendingCustomPicker: true, patch: null })
    expect(applyPatch(session, selectCustom.patch)).toBe(false)
    expect(session.document).toBe(fresh)
    expect(session.canUndo).toBe(false)
    expect(
      resolveBackgroundControlView(
        session.document.presentation?.background,
        selectCustom.pendingCustomPicker,
      ),
    ).toEqual({
      selectValue: 'custom',
      customHex: '#000000',
      showCustomPicker: true,
    })

    // Choosing an RGB colour stores it as exactly one undoable edit.
    const colorPatch = backgroundColorPatch(
      '#203040',
      session.document.presentation?.background,
    )
    expect(colorPatch).toEqual({ background: [32, 48, 64] })
    expect(applyPatch(session, colorPatch)).toBe(true)
    expect(session.canUndo).toBe(true)
    expect(session.document.presentation?.background).toEqual([32, 48, 64])
    expect(
      resolveBackgroundControlView(session.document.presentation?.background, false),
    ).toEqual({
      selectValue: 'custom',
      customHex: '#203040',
      showCustomPicker: true,
    })

    // One undo restores the fresh default and closes the custom picker.
    expect(session.undo()).toBe(true)
    expect(session.document.presentation?.background).toBeUndefined()
    expect(session.canUndo).toBe(false)
    expect(
      resolveBackgroundControlView(session.document.presentation?.background, false)
        .selectValue,
    ).toBe('transparent')
  })

  it('keeps loaded/stored custom backgrounds working and select presets direct', () => {
    const session = new EditorSession(
      createProject({ presentation: { background: [32, 48, 64] } }),
    )
    expect(
      resolveBackgroundControlView(session.document.presentation?.background, false),
    ).toEqual({
      selectValue: 'custom',
      customHex: '#203040',
      showCustomPicker: true,
    })

    expect(backgroundSelectValue([0, 0, 0])).toBe('black')
    expect(backgroundSelectValue([255, 255, 255])).toBe('white')
    expect(backgroundSelectValue('transparent')).toBe('transparent')
    expect(backgroundHex(undefined)).toBe('#000000')

    const black = planBackgroundSelect('black')
    expect(black).toEqual({
      pendingCustomPicker: false,
      patch: { background: [0, 0, 0] },
    })
    expect(applyPatch(session, black.patch)).toBe(true)
    expect(session.document.presentation?.background).toEqual([0, 0, 0])
    expect(session.canUndo).toBe(true)
  })

  it('ignores malformed and unchanged custom colours', () => {
    expect(backgroundColorPatch('', [32, 48, 64])).toBeNull()
    expect(backgroundColorPatch('#20304', [32, 48, 64])).toBeNull()
    expect(backgroundColorPatch('#zzzzzz', [32, 48, 64])).toBeNull()
    expect(backgroundColorPatch('203040', [32, 48, 64])).toBeNull()
    expect(backgroundColorPatch('#203040', [32, 48, 64])).toBeNull()
    // Same RGB as a stored custom value is a no-op patch.
    expect(backgroundColorPatch('#203040', [32, 48, 64])).toBeNull()
    // A different colour (or from transparent) still produces a patch.
    expect(backgroundColorPatch('#203041', [32, 48, 64])).toEqual({
      background: [32, 48, 65],
    })
    expect(backgroundColorPatch('#203040', 'transparent')).toEqual({
      background: [32, 48, 64],
    })

    const session = new EditorSession(
      createProject({ presentation: { background: [32, 48, 64] } }),
    )
    const revision = session.revision
    expect(
      applyPatch(session, backgroundColorPatch('#203040', session.document.presentation?.background)),
    ).toBe(false)
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(false)

    // Unknown select values leave the picker state and document untouched.
    expect(planBackgroundSelect('bogus')).toEqual({
      pendingCustomPicker: false,
      patch: null,
    })
  })
})
