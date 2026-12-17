/**
 * Toolbar presentation-background control helpers.
 *
 * Pure values/plans behind the App Background select and custom colour
 * input. Stored backgrounds still derive Transparent/Black/White/Custom
 * exactly as before; a fresh Custom selection keeps the colour picker
 * open locally (without editing the document) until the chosen RGB
 * colour commits as one ordinary presentation patch.
 */

import type {
  ProjectPresentation,
  ProjectPresentationPatch,
} from '../editor/document'
import { hexToRgb, rgbToHex } from './lightingControls'

export type BackgroundSelectValue = 'transparent' | 'black' | 'white' | 'custom'

export interface BackgroundControlView {
  /** Value shown by the Background select (Custom while pending). */
  selectValue: BackgroundSelectValue
  /** `#rrggbb` value shown by the custom colour input. */
  customHex: string
  /** Whether the custom colour input is visible. */
  showCustomPicker: boolean
}

/** Plan for one Background select change. */
export interface BackgroundSelectPlan {
  /** True while a fresh Custom selection awaits a chosen colour. */
  pendingCustomPicker: boolean
  /** Presentation patch to apply, or null when the change is local/no-op. */
  patch: ProjectPresentationPatch | null
}

/** Stored background → preset/custom select value. */
export function backgroundSelectValue(
  background: ProjectPresentation['background'],
): BackgroundSelectValue {
  if (background === undefined || background === 'transparent') {
    return 'transparent'
  }
  if (
    background[0] === 0 &&
    background[1] === 0 &&
    background[2] === 0
  ) {
    return 'black'
  }
  if (
    background[0] === 255 &&
    background[1] === 255 &&
    background[2] === 255
  ) {
    return 'white'
  }
  return 'custom'
}

/** Stored background → `#rrggbb` input value (transparent defaults black). */
export function backgroundHex(
  background: ProjectPresentation['background'],
): string {
  return background !== undefined && background !== 'transparent'
    ? rgbToHex(background)
    : '#000000'
}

/**
 * Resolve select value, colour input value and picker visibility. A
 * pending fresh Custom selection shows Custom + picker before the first
 * colour edit, while a stored custom background keeps its loaded hex.
 */
export function resolveBackgroundControlView(
  background: ProjectPresentation['background'],
  pendingCustomPicker: boolean,
): BackgroundControlView {
  const stored = backgroundSelectValue(background)
  return {
    selectValue: pendingCustomPicker ? 'custom' : stored,
    customHex: backgroundHex(background),
    showCustomPicker: pendingCustomPicker || stored === 'custom',
  }
}

/**
 * Plan one Background select change. Transparent/Black/White patch
 * immediately; Custom opens the local picker without touching the
 * document until a colour is chosen. Unknown values are a no-op.
 */
export function planBackgroundSelect(value: string): BackgroundSelectPlan {
  if (value === 'custom') {
    return { pendingCustomPicker: true, patch: null }
  }
  if (value === 'transparent') {
    return { pendingCustomPicker: false, patch: { background: 'transparent' } }
  }
  if (value === 'black') {
    return { pendingCustomPicker: false, patch: { background: [0, 0, 0] } }
  }
  if (value === 'white') {
    return {
      pendingCustomPicker: false,
      patch: { background: [255, 255, 255] },
    }
  }
  return { pendingCustomPicker: false, patch: null }
}

/**
 * Plan a custom colour input edit. Malformed hex and a colour equal to
 * the currently stored RGB value return null (no edit/undo step).
 */
export function backgroundColorPatch(
  hex: string,
  currentBackground: ProjectPresentation['background'],
): ProjectPresentationPatch | null {
  const rgb = hexToRgb(hex)
  if (rgb === null) return null
  if (
    currentBackground !== undefined &&
    currentBackground !== 'transparent' &&
    currentBackground[0] === rgb[0] &&
    currentBackground[1] === rgb[1] &&
    currentBackground[2] === rgb[2]
  ) {
    return null
  }
  return { background: [rgb[0], rgb[1], rgb[2]] }
}
