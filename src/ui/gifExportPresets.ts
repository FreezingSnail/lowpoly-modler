/**
 * Versioned, portable animation export presets.
 *
 * A preset stores only reusable GIF output choices: dimensions, timing
 * (range strategy, frame step, speed, direction, repeat), background,
 * quality (palette, dithering, alpha policy) and a source strategy. It never
 * stores project-local camera, sequence or clip ids, document data, output
 * paths or credentials. Applying a preset resolves its strategy against the
 * open project, validates the complete candidate form through the same GIF
 * planner used for encoding, and only then returns normalized form values;
 * the caller replaces the dialog form atomically. No project revision, undo
 * history or selection is touched.
 *
 * The preferences adapter is versioned at both the library envelope and each
 * stored preset. Malformed entries are ignored with an explanation, future
 * versions are never overwritten, and unavailable/throwing storage is
 * reported without crashing the dialog.
 */

import { ANIMATION_FPS, type AnimationClip, type ClipFps } from '../editor/animationTypes'
import { tryResolveClipFps } from '../editor/clipClock'
import type { NamedCameraRecord, ProjectDocument } from '../editor/document'
import {
  GIF_FRAME_STEPS,
  GIF_PALETTE_BUDGETS,
  gifFpsForFrameStep,
  gifPaletteColorCount,
  normalizeGifCadence,
  normalizeGifDimensions,
  normalizeGifRange,
  normalizeGifSpeed,
  planGifExport,
  type GifAlphaPolicy,
  type GifBackground,
  type GifDirection,
  type GifExportPlan,
  type GifPaletteBudget,
} from '../export/gifPlan'
import type { ShotCameraPose } from '../export/shotResolution'
import {
  formatGifSpeed,
  gifDirectionLabel,
  gifPresetSelectionValue,
  gifSettingsKey,
  parseGifSourceValue,
  resolveGifSourceSelection,
  rgbTupleToHex,
} from './gifDialogModel'

export const GIF_EXPORT_PRESET_STORAGE_KEY =
  'lowpoly-modler:gif-export-presets:v1'
export const GIF_EXPORT_PRESET_LIBRARY_VERSION = 1
export const GIF_EXPORT_PRESET_SETTINGS_VERSION = 1
export const MAX_GIF_EXPORT_PRESET_NAME_LENGTH = 64
export const MAX_GIF_EXPORT_PRESETS = 32

const LIBRARY_UNAVAILABLE_MESSAGE =
  'Preset storage is unavailable in this environment; export presets cannot be saved.'

/** Minimal synchronous preferences storage contract (localStorage). */
export interface GifPresetStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** Browser localStorage adapter; null when storage is unavailable. */
export function browserGifExportPresetStorage(): GifPresetStorage | null {
  try {
    const storage = globalThis.localStorage
    if (storage === undefined) {
      return null
    }
    return {
      getItem: (key) => storage.getItem(key),
      setItem: (key, value) => storage.setItem(key, value),
      removeItem: (key) => storage.removeItem(key),
    }
  } catch {
    return null
  }
}

/**
 * Portable range strategy. `clip` always resolves to the target clip's full
 * range (so a full-clip preset survives shorter or longer target clips);
 * `frames` keeps an explicit authored trim and is validated against the
 * target clip before replacing the form.
 */
export type GifPresetRange =
  | { readonly kind: 'clip' }
  | {
      readonly kind: 'frames'
      readonly startFrame: number
      readonly endFrame: number
    }

/**
 * Portable source strategy. Camera ids are project-local and never stored:
 * `camera` means the target project's own output camera (or the dialog's
 * valid saved-camera selection), with an explanation when it cannot resolve.
 */
export type GifPresetSourceStrategy =
  | { readonly kind: 'viewport' }
  | { readonly kind: 'fit' }
  | { readonly kind: 'camera' }
  | { readonly kind: 'sequence' }

/** Portable settings stored for one named preset. */
export interface GifPortablePresetSettings {
  readonly width: number
  readonly height: number
  readonly background: GifBackground
  readonly alphaPolicy: GifAlphaPolicy
  readonly frameStep: number
  readonly speed: number
  readonly direction: GifDirection
  readonly repeat: boolean
  readonly range: GifPresetRange
  readonly paletteBudget: GifPaletteBudget
  readonly dither: boolean
  readonly source: GifPresetSourceStrategy
}

export interface GifExportPreset {
  readonly name: string
  readonly settings: GifPortablePresetSettings
}

export interface GifExportPresetLibrary {
  readonly presets: readonly GifExportPreset[]
  readonly storageAvailable: boolean
  /** False when storage is unavailable or holds a newer/unsupported version. */
  readonly canPersist: boolean
  readonly warning: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertExactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new Error(`${label} contains unsupported field "${key}".`)
    }
  }
  for (const key of allowed) {
    if (!(key in value)) {
      throw new Error(`${label} is missing field "${key}".`)
    }
  }
}

/** Canonical whitespace-trimmed preset name with a readable length bound. */
export function normalizeGifPresetName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('Preset name must be a non-empty string.')
  }
  const name = raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
  if (name.length === 0) {
    throw new Error('Preset name must not be blank.')
  }
  if (name.length > MAX_GIF_EXPORT_PRESET_NAME_LENGTH) {
    throw new Error(
      `Preset name must be at most ${MAX_GIF_EXPORT_PRESET_NAME_LENGTH} characters.`,
    )
  }
  return name
}

function presetNameKey(name: string): string {
  return name.toLowerCase()
}

function normalizePresetBackground(raw: unknown): GifBackground {
  if (!isRecord(raw)) {
    throw new Error('GIF preset background must be transparent or a solid color.')
  }
  if (raw.kind === 'transparent') {
    assertExactKeys(raw, ['kind'], 'GIF preset background')
    return { kind: 'transparent' }
  }
  if (raw.kind === 'solid') {
    assertExactKeys(raw, ['kind', 'color'], 'GIF preset background')
    const color = raw.color
    if (
      !Array.isArray(color) ||
      color.length !== 3 ||
      !color.every(
        (channel) =>
          typeof channel === 'number' &&
          Number.isInteger(channel) &&
          channel >= 0 &&
          channel <= 255,
      )
    ) {
      throw new Error(
        'GIF preset solid background must be three integer channels from 0 to 255.',
      )
    }
    return { kind: 'solid', color: [color[0], color[1], color[2]] as const }
  }
  throw new Error('GIF preset background must be transparent or a solid color.')
}

function normalizePresetRange(raw: unknown): GifPresetRange {
  if (!isRecord(raw)) {
    throw new Error('GIF preset range must be a clip or frames strategy.')
  }
  if (raw.kind === 'clip') {
    assertExactKeys(raw, ['kind'], 'GIF preset range')
    return { kind: 'clip' }
  }
  if (raw.kind === 'frames') {
    assertExactKeys(raw, ['kind', 'startFrame', 'endFrame'], 'GIF preset range')
    const { startFrame, endFrame } = raw
    if (
      typeof startFrame !== 'number' ||
      !Number.isSafeInteger(startFrame) ||
      startFrame < 0
    ) {
      throw new Error('GIF preset start frame must be a non-negative integer.')
    }
    if (
      typeof endFrame !== 'number' ||
      !Number.isSafeInteger(endFrame) ||
      endFrame <= startFrame
    ) {
      throw new Error('GIF preset end frame must be an integer after the start frame.')
    }
    return { kind: 'frames', startFrame, endFrame }
  }
  throw new Error('GIF preset range must be a clip or frames strategy.')
}

function normalizePresetSource(raw: unknown): GifPresetSourceStrategy {
  if (!isRecord(raw)) {
    throw new Error(
      'GIF preset source strategy must be viewport, fit, camera or sequence.',
    )
  }
  if (
    raw.kind === 'viewport'
    || raw.kind === 'fit'
    || raw.kind === 'camera'
    || raw.kind === 'sequence'
  ) {
    assertExactKeys(raw, ['kind'], 'GIF preset source strategy')
    return { kind: raw.kind }
  }
  throw new Error(
    'GIF preset source strategy must be viewport, fit, camera or sequence.',
  )
}

const PORTABLE_SETTING_KEYS = [
  'width',
  'height',
  'background',
  'alphaPolicy',
  'frameStep',
  'speed',
  'direction',
  'repeat',
  'range',
  'paletteBudget',
  'dither',
  'source',
] as const

/**
 * Validate and canonicalize one portable settings record. Unknown fields
 * (including any attempt to persist document data, ids, paths or credentials)
 * are rejected rather than forwarded or stored.
 */
export function normalizeGifPortablePresetSettings(
  input: unknown,
): GifPortablePresetSettings {
  if (!isRecord(input)) {
    throw new Error('GIF preset settings must be an object.')
  }
  assertExactKeys(input, PORTABLE_SETTING_KEYS, 'GIF preset settings')

  if (typeof input.width !== 'number' || typeof input.height !== 'number') {
    throw new Error('GIF preset width and height must be explicit numbers.')
  }
  const { width, height } = normalizeGifDimensions({
    width: input.width,
    height: input.height,
  })

  const background = normalizePresetBackground(input.background)
  const alphaPolicy = input.alphaPolicy
  if (alphaPolicy !== 'binary' && alphaPolicy !== 'composite') {
    throw new Error(
      `GIF preset alpha policy must be binary or composite; received ${String(alphaPolicy)}.`,
    )
  }
  if (alphaPolicy === 'binary' && background.kind === 'solid') {
    throw new Error(
      'GIF preset alpha policy "binary" conflicts with a solid background.',
    )
  }
  if (alphaPolicy === 'composite' && background.kind === 'transparent') {
    throw new Error(
      'GIF preset alpha policy "composite" requires a solid background.',
    )
  }

  if (typeof input.frameStep !== 'number') {
    throw new Error('GIF preset frame step must be a number.')
  }
  // 1.12: portable presets store a source-rate-independent frame step,
  // so validation uses the supported frame-step set rather than the
  // legacy 24-derived fps list (identical membership for legacy callers).
  const cadence = normalizeGifCadence({ frameStep: input.frameStep })
  if (!(GIF_FRAME_STEPS as readonly number[]).includes(cadence.frameStep)) {
    throw new Error(
      `GIF preset frame step must map to a supported FPS preset step (${GIF_FRAME_STEPS.join(', ')}); received ${input.frameStep}.`,
    )
  }

  if (typeof input.speed !== 'number') {
    throw new Error('GIF preset speed must be a number.')
  }
  const speed = normalizeGifSpeed(input.speed)

  const direction = input.direction
  if (
    direction !== 'forward' &&
    direction !== 'reverse' &&
    direction !== 'bounce'
  ) {
    throw new Error(
      `GIF preset direction must be forward, reverse or bounce; received ${String(direction)}.`,
    )
  }
  if (typeof input.repeat !== 'boolean') {
    throw new Error('GIF preset repeat flag must be a boolean.')
  }

  const range = normalizePresetRange(input.range)

  if (typeof input.paletteBudget !== 'string') {
    throw new Error('GIF preset palette budget must be low or high.')
  }
  if (
    !GIF_PALETTE_BUDGETS.some(
      (candidate) => candidate.id === input.paletteBudget,
    )
  ) {
    throw new Error(
      `GIF preset palette budget must be one of ${GIF_PALETTE_BUDGETS.map((candidate) => candidate.id).join(', ')}; received ${input.paletteBudget}.`,
    )
  }
  const paletteBudget = input.paletteBudget as GifPaletteBudget
  gifPaletteColorCount(paletteBudget)

  if (typeof input.dither !== 'boolean') {
    throw new Error('GIF preset dither flag must be a boolean.')
  }

  const source = normalizePresetSource(input.source)

  return {
    width,
    height,
    background,
    alphaPolicy,
    frameStep: cadence.frameStep,
    speed: speed.value,
    direction,
    repeat: input.repeat,
    range,
    paletteBudget,
    dither: input.dither,
    source,
  }
}

/** Form-facing input when capturing the current dialog plan as a preset. */
export interface GifPresetSettingsFromFormInput {
  readonly width: number
  readonly height: number
  readonly background: GifBackground
  readonly alphaPolicy: GifAlphaPolicy
  readonly frameStep: number
  readonly fps?: number
  readonly speed: number
  readonly direction: GifDirection
  readonly repeat: boolean
  readonly clip: Pick<AnimationClip, 'name' | 'endFrame'> & { readonly fps?: AnimationClip['fps'] }
  readonly startFrame: number
  readonly endFrame: number
  readonly paletteBudget: GifPaletteBudget
  readonly dither: boolean
  readonly sourceValue: string
  readonly cameras?: readonly NamedCameraRecord[]
}

/**
 * Capture the currently planned dialog controls as portable settings.
 * Full-clip ranges become the portable `clip` strategy; trimmed ranges keep
 * explicit authored frames. A saved-camera selection becomes the portable
 * `camera` strategy without carrying its project-local id.
 */
export function createGifPortablePresetSettings(
  input: GifPresetSettingsFromFormInput,
): GifPortablePresetSettings {
  const clip = input.clip as AnimationClip
  const { startFrame, endFrame } = normalizeGifRange(clip, {
    startFrame: input.startFrame,
    endFrame: input.endFrame,
  })
  const range: GifPresetRange =
    startFrame === 0 && endFrame === input.clip.endFrame
      ? { kind: 'clip' }
      : { kind: 'frames', startFrame, endFrame }

  const sourceChoice = parseGifSourceValue(input.sourceValue)
  if (sourceChoice === null) {
    throw new Error(
      `GIF preset source must be viewport, fit, sequence or a saved camera; received ${String(input.sourceValue)}.`,
    )
  }
  let source: GifPresetSourceStrategy
  if (sourceChoice.kind === 'viewport') {
    source = { kind: 'viewport' }
  } else if (sourceChoice.kind === 'fit') {
    source = { kind: 'fit' }
  } else if (sourceChoice.kind === 'sequence') {
    source = { kind: 'sequence' }
  } else {
    if (
      input.cameras !== undefined &&
      !input.cameras.some((camera) => camera.id === sourceChoice.cameraId)
    ) {
      throw new Error(
        `GIF preset source camera "${sourceChoice.cameraId}" does not exist in this project.`,
      )
    }
    // Camera ids stay project-local; the portable strategy refers to the
    // target project's own camera choice instead of carrying an id.
    source = { kind: 'camera' }
  }

  const background: GifBackground =
    input.background.kind === 'solid'
      ? {
          kind: 'solid',
          color: [
            input.background.color[0],
            input.background.color[1],
            input.background.color[2],
          ] as const,
        }
      : { kind: 'transparent' }

  const cadence = normalizeGifCadence({
    frameStep: input.frameStep,
    ...(input.fps === undefined ? {} : { fps: input.fps }),
    sourceRate: tryResolveClipFps(input.clip) ?? ANIMATION_FPS,
  })
  return normalizeGifPortablePresetSettings({
    width: input.width,
    height: input.height,
    background,
    alphaPolicy: input.alphaPolicy,
    frameStep: cadence.frameStep,
    speed: input.speed,
    direction: input.direction,
    repeat: input.repeat,
    range,
    paletteBudget: input.paletteBudget,
    dither: input.dither,
    source,
  })
}

/** Compact human-readable summary of one portable preset's settings. */
export function describeGifExportPreset(
  preset: GifExportPreset | GifPortablePresetSettings,
  sourceRate: ClipFps = ANIMATION_FPS,
): string {
  const settings = 'settings' in preset ? preset.settings : preset
  const background =
    settings.background.kind === 'transparent'
      ? 'transparent'
      : `solid ${rgbTupleToHex(settings.background.color)}`
  const range =
    settings.range.kind === 'clip'
      ? 'full clip'
      : `frames ${settings.range.startFrame}–${settings.range.endFrame}`
  const source =
    settings.source.kind === 'viewport'
      ? 'current view'
      : settings.source.kind === 'fit'
        ? 'legacy fit'
        : 'project camera'
  return [
    `${settings.width} × ${settings.height} px`,
    `${gifFpsForFrameStep(settings.frameStep, sourceRate)} fps (step ${settings.frameStep})`,
    formatGifSpeed(settings.speed),
    gifDirectionLabel(settings.direction),
    settings.repeat ? 'loops' : 'plays once',
    range,
    `${background} · ${settings.alphaPolicy} alpha`,
    `palette ${settings.paletteBudget}${settings.dither ? ' + dither' : ''}`,
    `source ${source}`,
  ].join(' · ')
}

function emptyLibrary(
  overrides: Partial<GifExportPresetLibrary> = {},
): GifExportPresetLibrary {
  return {
    presets: [],
    storageAvailable: true,
    canPersist: true,
    warning: null,
    ...overrides,
  }
}

function parseStoredPreset(
  raw: unknown,
  index: number,
  warnings: string[],
): { readonly preset: GifExportPreset | null; readonly future: boolean } {
  if (!isRecord(raw)) {
    warnings.push(`Skipped unreadable saved preset #${index + 1}.`)
    return { preset: null, future: false }
  }
  const version = raw.version
  if (
    typeof version === 'number' &&
    Number.isInteger(version) &&
    version > GIF_EXPORT_PRESET_SETTINGS_VERSION
  ) {
    warnings.push(
      `Skipped saved preset #${index + 1} saved by a newer settings version (${version}).`,
    )
    return { preset: null, future: true }
  }
  if (version !== GIF_EXPORT_PRESET_SETTINGS_VERSION) {
    warnings.push(`Skipped unreadable saved preset #${index + 1}.`)
    return { preset: null, future: false }
  }
  try {
    assertExactKeys(raw, ['version', 'name', 'settings'], 'Saved GIF preset')
    const name = normalizeGifPresetName(raw.name)
    const settings = normalizeGifPortablePresetSettings(raw.settings)
    return { preset: { name, settings }, future: false }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'invalid settings.'
    warnings.push(
      `Skipped unreadable saved preset #${index + 1}: ${message}`,
    )
    return { preset: null, future: false }
  }
}

/** Read, validate and normalize the saved preset library. */
export function readGifExportPresetLibrary(
  storage: GifPresetStorage | null,
): GifExportPresetLibrary {
  if (storage === null) {
    return emptyLibrary({
      storageAvailable: false,
      canPersist: false,
      warning: LIBRARY_UNAVAILABLE_MESSAGE,
    })
  }
  let raw: string | null
  try {
    raw = storage.getItem(GIF_EXPORT_PRESET_STORAGE_KEY)
  } catch {
    return emptyLibrary({
      storageAvailable: false,
      canPersist: false,
      warning: LIBRARY_UNAVAILABLE_MESSAGE,
    })
  }
  if (raw === null) {
    return emptyLibrary()
  }
  if (typeof raw !== 'string') {
    return emptyLibrary({
      warning: 'Saved GIF export presets are malformed and were ignored.',
    })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return emptyLibrary({
      warning: 'Saved GIF export presets are malformed and were ignored.',
    })
  }
  if (!isRecord(parsed)) {
    return emptyLibrary({
      warning: 'Saved GIF export presets are malformed and were ignored.',
    })
  }
  const version = parsed.version
  if (
    typeof version === 'number' &&
    Number.isInteger(version) &&
    version > GIF_EXPORT_PRESET_LIBRARY_VERSION
  ) {
    return emptyLibrary({
      canPersist: false,
      warning: `Saved GIF export presets use a newer format version (${version}); this build supports version ${GIF_EXPORT_PRESET_LIBRARY_VERSION} and will not overwrite them.`,
    })
  }
  if (version !== GIF_EXPORT_PRESET_LIBRARY_VERSION) {
    return emptyLibrary({
      canPersist: false,
      warning: `Saved GIF export presets use an unsupported format version (${String(version)}); they were not loaded and will not be overwritten.`,
    })
  }
  if (!Array.isArray(parsed.presets)) {
    return emptyLibrary({
      warning: 'Saved GIF export presets are malformed and were ignored.',
    })
  }

  const warnings: string[] = []
  const presets: GifExportPreset[] = []
  const seen = new Set<string>()
  let future = false
  for (let index = 0; index < parsed.presets.length; index += 1) {
    if (presets.length >= MAX_GIF_EXPORT_PRESETS) {
      warnings.push(
        `Ignored saved presets beyond the limit of ${MAX_GIF_EXPORT_PRESETS}.`,
      )
      break
    }
    const result = parseStoredPreset(parsed.presets[index], index, warnings)
    if (result.future) {
      future = true
    }
    if (result.preset === null) {
      continue
    }
    const key = presetNameKey(result.preset.name)
    if (seen.has(key)) {
      warnings.push(
        `Skipped duplicate saved preset "${result.preset.name}".`,
      )
      continue
    }
    seen.add(key)
    presets.push(result.preset)
  }
  return emptyLibrary({
    presets,
    canPersist: !future,
    warning: warnings.length > 0 ? warnings.join(' ') : null,
  })
}

/** Serialize the library in its versioned portable envelope. */
export function serializeGifExportPresetLibrary(
  presets: readonly GifExportPreset[],
): string {
  if (presets.length > MAX_GIF_EXPORT_PRESETS) {
    throw new Error(
      `At most ${MAX_GIF_EXPORT_PRESETS} export presets can be saved.`,
    )
  }
  const seen = new Set<string>()
  const normalized = presets.map((preset) => {
    const name = normalizeGifPresetName(preset.name)
    const key = presetNameKey(name)
    if (seen.has(key)) {
      throw new Error(`Duplicate GIF export preset name "${name}".`)
    }
    seen.add(key)
    return {
      version: GIF_EXPORT_PRESET_SETTINGS_VERSION,
      name,
      settings: normalizeGifPortablePresetSettings(preset.settings),
    }
  })
  return JSON.stringify({
    version: GIF_EXPORT_PRESET_LIBRARY_VERSION,
    presets: normalized,
  })
}

function writeLibrary(
  storage: GifPresetStorage,
  presets: readonly GifExportPreset[],
): string | null {
  try {
    storage.setItem(
      GIF_EXPORT_PRESET_STORAGE_KEY,
      serializeGifExportPresetLibrary(presets),
    )
    return null
  } catch (error) {
    return error instanceof Error
      ? error.message
      : 'Preset storage could not be written.'
  }
}

export interface GifExportPresetMutationResult {
  readonly ok: boolean
  readonly library?: GifExportPresetLibrary
  readonly preset?: GifExportPreset
  readonly error?: string
}

/** Save one named preset. Conflicting names are rejected unless `replace`. */
export function saveGifExportPreset(
  storage: GifPresetStorage | null,
  input: {
    readonly name: unknown
    readonly settings: unknown
    readonly replace?: boolean
  },
): GifExportPresetMutationResult {
  const current = readGifExportPresetLibrary(storage)
  if (!current.storageAvailable || storage === null) {
    return {
      ok: false,
      error: current.warning ?? LIBRARY_UNAVAILABLE_MESSAGE,
    }
  }
  if (!current.canPersist) {
    return {
      ok: false,
      error:
        current.warning ??
        'Saved GIF export presets cannot be overwritten in this build.',
    }
  }
  let name: string
  let settings: GifPortablePresetSettings
  try {
    name = normalizeGifPresetName(input.name)
    settings = normalizeGifPortablePresetSettings(input.settings)
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error ? error.message : 'Invalid GIF export preset.',
    }
  }
  const key = presetNameKey(name)
  const existingIndex = current.presets.findIndex(
    (preset) => presetNameKey(preset.name) === key,
  )
  if (existingIndex >= 0 && input.replace !== true) {
    return {
      ok: false,
      error: `A preset named "${current.presets[existingIndex].name}" already exists. Delete it or choose another name.`,
    }
  }
  const next = [...current.presets]
  const preset: GifExportPreset = { name, settings }
  if (existingIndex >= 0) {
    next[existingIndex] = preset
  } else {
    if (next.length >= MAX_GIF_EXPORT_PRESETS) {
      return {
        ok: false,
        error: `At most ${MAX_GIF_EXPORT_PRESETS} export presets can be saved. Delete one first.`,
      }
    }
    next.push(preset)
  }
  const writeError = writeLibrary(storage, next)
  if (writeError !== null) {
    return {
      ok: false,
      error: `Preset storage could not be written: ${writeError}`,
    }
  }
  return {
    ok: true,
    preset,
    library: { ...current, presets: next },
  }
}

/** Delete one named preset. Missing names explain and leave storage intact. */
export function deleteGifExportPreset(
  storage: GifPresetStorage | null,
  rawName: unknown,
): GifExportPresetMutationResult {
  const current = readGifExportPresetLibrary(storage)
  if (!current.storageAvailable || storage === null) {
    return {
      ok: false,
      error: current.warning ?? LIBRARY_UNAVAILABLE_MESSAGE,
    }
  }
  if (!current.canPersist) {
    return {
      ok: false,
      error:
        current.warning ??
        'Saved GIF export presets cannot be overwritten in this build.',
    }
  }
  let name: string
  try {
    name = normalizeGifPresetName(rawName)
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error ? error.message : 'Invalid GIF preset name.',
    }
  }
  const key = presetNameKey(name)
  const index = current.presets.findIndex(
    (preset) => presetNameKey(preset.name) === key,
  )
  if (index < 0) {
    return { ok: false, error: `No saved preset named "${name}".` }
  }
  const next = current.presets.filter((_, candidate) => candidate !== index)
  const writeError = writeLibrary(storage, next)
  if (writeError !== null) {
    return {
      ok: false,
      error: `Preset storage could not be written: ${writeError}`,
    }
  }
  return {
    ok: true,
    library: { ...current, presets: next },
  }
}

/** Normalized form state produced by a successful preset application. */
export interface GifPresetAppliedForm {
  readonly sourceValue: string
  readonly width: number
  readonly height: number
  readonly backgroundKind: 'transparent' | 'solid'
  readonly backgroundColor: string
  readonly frameStep: number
  readonly startFrame: number
  readonly endFrame: number
  readonly speed: number
  readonly direction: GifDirection
  readonly repeat: boolean
  readonly paletteBudget: GifPaletteBudget
  readonly dither: boolean
  readonly widthText: string
  readonly heightText: string
  readonly startFrameText: string
  readonly endFrameText: string
  readonly customMode: boolean
}

export interface GifPresetApplyInput {
  readonly preset: GifExportPreset
  readonly document: ProjectDocument
  readonly clipId: string
  readonly hiddenPartIds: ReadonlySet<string>
  readonly viewport: ShotCameraPose | null
  readonly currentSourceValue: string
}

export type GifPresetApplyResult =
  | {
      readonly ok: true
      readonly form: GifPresetAppliedForm
      readonly plan: GifExportPlan
      readonly settingsKey: string
      readonly explanations: readonly string[]
    }
  | {
      readonly ok: false
      readonly error: string
      readonly explanations: readonly string[]
    }

function resolvePresetSourceValue(input: {
  readonly strategy: GifPresetSourceStrategy
  readonly cameras: readonly NamedCameraRecord[]
  readonly viewport: ShotCameraPose | null
  readonly outputCameraId: string | undefined
  readonly currentSourceValue: string
}): { readonly value: string; readonly explanation: string | null } {
  const { cameras, viewport } = input
  const valid = (
    value: string,
  ): ReturnType<typeof resolveGifSourceSelection> =>
    resolveGifSourceSelection(value, { cameras, viewport })
  const current = valid(input.currentSourceValue)

  if (input.strategy.kind === 'fit') {
    return { value: 'fit', explanation: null }
  }
  if (input.strategy.kind === 'sequence') {
    return { value: 'sequence', explanation: null }
  }
  if (input.strategy.kind === 'viewport') {
    if (viewport !== null) {
      return { value: 'viewport', explanation: null }
    }
    if (current.source !== null) {
      return {
        value: input.currentSourceValue,
        explanation: `Preset expects Current view, but this dialog has no frozen viewport camera; kept ${current.label}.`,
      }
    }
    return {
      value: 'fit',
      explanation:
        'Preset expects Current view, but this dialog has no frozen viewport camera; using Fit whole animation (legacy).',
    }
  }

  const outputCamera =
    input.outputCameraId === undefined
      ? undefined
      : cameras.find((camera) => camera.id === input.outputCameraId)
  if (outputCamera !== undefined) {
    const label =
      outputCamera.name.trim().length > 0 ? outputCamera.name : outputCamera.id
    return {
      value: `camera:${outputCamera.id}`,
      explanation: `Using this project's output camera "${label}".`,
    }
  }
  const currentChoice = parseGifSourceValue(input.currentSourceValue)
  if (currentChoice?.kind === 'camera' && current.source !== null) {
    return {
      value: input.currentSourceValue,
      explanation: `This project has no output camera selected; kept saved camera "${current.label}".`,
    }
  }
  if (current.source !== null) {
    return {
      value: input.currentSourceValue,
      explanation: `Preset expects a saved camera, but this project has no output camera selected; kept ${current.label}. Choose one of this project's saved cameras to use that view.`,
    }
  }
  if (viewport !== null) {
    return {
      value: 'viewport',
      explanation:
        'Preset expects a saved camera, but this project has no usable saved camera selection; using Current view. Choose one of this project\'s saved cameras to match.',
    }
  }
  return {
    value: 'fit',
    explanation:
      'Preset expects a saved camera, but this project has no usable saved camera selection or viewport; using Fit whole animation (legacy).',
  }
}

/**
 * Resolve and validate one preset against the open project/clip before any
 * dialog form state is replaced. Uses the same planner as encoding; missing
 * clips/cameras, shorter explicit ranges, all-hidden scenes, invalid sizes or
 * timing fail without producing a replacement form. Unresolved source
 * choices are explained alongside a valid fallback.
 */
export function planGifExportPresetApply(
  input: GifPresetApplyInput,
): GifPresetApplyResult {
  let settings: GifPortablePresetSettings
  try {
    settings = normalizeGifPortablePresetSettings(input.preset.settings)
  } catch (error) {
    return {
      ok: false,
      error: `Preset "${input.preset.name}" is invalid: ${
        error instanceof Error ? error.message : 'invalid settings.'
      }`,
      explanations: [],
    }
  }
  const clip = input.document.clips.find(
    (candidate) => candidate.id === input.clipId,
  )
  if (clip === undefined) {
    return {
      ok: false,
      error: `Preset "${input.preset.name}" cannot be applied: choose a clip in this project first.`,
      explanations: [],
    }
  }

  const cameras = input.document.cameras ?? []
  const outputCameraId = input.document.presentation?.outputCameraId
  const explanations: string[] = []
  const resolvedSource = resolvePresetSourceValue({
    strategy: settings.source,
    cameras,
    viewport: input.viewport,
    outputCameraId,
    currentSourceValue: input.currentSourceValue,
  })
  if (resolvedSource.explanation !== null) {
    explanations.push(resolvedSource.explanation)
  }
  const sourceResolution = resolveGifSourceSelection(resolvedSource.value, {
    cameras,
    viewport: input.viewport,
    clip,
  })
  if (sourceResolution.source === null) {
    return {
      ok: false,
      error: `Preset "${input.preset.name}" cannot be applied: ${
        sourceResolution.error ?? 'its source view is unavailable.'
      }`,
      explanations,
    }
  }

  const startFrame = settings.range.kind === 'clip' ? 0 : settings.range.startFrame
  const endFrame =
    settings.range.kind === 'clip' ? clip.endFrame : settings.range.endFrame
  // 1.12: a portable preset stores a frame step, not an absolute fps; derive
  // the fps offered to the planner from the target clip's authored rate.
  const authoredFps = tryResolveClipFps(clip) ?? ANIMATION_FPS

  let plan: GifExportPlan
  try {
    plan = planGifExport(
      input.document,
      input.clipId,
      {
        width: settings.width,
        height: settings.height,
        background: settings.background,
        alphaPolicy: settings.alphaPolicy,
        frameStep: settings.frameStep,
        fps: gifFpsForFrameStep(settings.frameStep, authoredFps),
        speed: settings.speed,
        direction: settings.direction,
        repeat: settings.repeat,
        startFrame,
        endFrame,
        paletteBudget: settings.paletteBudget,
        dither: settings.dither,
      },
      input.hiddenPartIds,
    )
  } catch (error) {
    return {
      ok: false,
      error: `Preset "${input.preset.name}" cannot be applied to clip "${clip.name}": ${
        error instanceof Error ? error.message : 'invalid GIF settings.'
      }`,
      explanations,
    }
  }

  const backgroundKind = settings.background.kind
  const backgroundColor =
    settings.background.kind === 'solid'
      ? rgbTupleToHex(settings.background.color)
      : '#ffffff'
  const form: GifPresetAppliedForm = {
    sourceValue: resolvedSource.value,
    width: plan.width,
    height: plan.height,
    backgroundKind,
    backgroundColor,
    frameStep: plan.frameStep,
    startFrame: plan.startFrame,
    endFrame: plan.endFrame,
    speed: plan.speed,
    direction: plan.direction,
    repeat: plan.repeat,
    paletteBudget: plan.paletteBudget,
    dither: plan.dither,
    widthText: String(plan.width),
    heightText: String(plan.height),
    startFrameText: String(plan.startFrame),
    endFrameText: String(plan.endFrame),
    customMode:
      gifPresetSelectionValue({
        width: plan.width,
        height: plan.height,
      }) === 'custom',
  }
  const settingsKey = gifSettingsKey({
    clipId: input.clipId,
    width: plan.width,
    height: plan.height,
    background: plan.background,
    repeat: plan.repeat,
    frameStep: plan.frameStep,
    startFrame: plan.startFrame,
    endFrame: plan.endFrame,
    fps: plan.fps,
    speed: plan.speed,
    direction: plan.direction,
    source: sourceResolution.identity,
    paletteBudget: plan.paletteBudget,
    dither: plan.dither,
    alphaPolicy: plan.alphaPolicy,
  })
  return {
    ok: true,
    form,
    plan,
    settingsKey,
    explanations,
  }
}
