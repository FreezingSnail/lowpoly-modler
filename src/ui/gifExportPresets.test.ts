import { describe, expect, it } from 'vitest'
import type { AnimationClip } from '../editor/animationTypes'
import { createProject, type ProjectDocument } from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import {
  GIF_FPS_PRESETS,
  GIF_PALETTE_BUDGETS,
  gifFpsForFrameStep,
  normalizeGifSpeed,
  planGifExport,
} from '../export/gifPlan'
import type { ShotCameraPose } from '../export/shotResolution'
import {
  canSaveGifEncodedPreview,
  gifEncodedPreviewIsCurrent,
  gifSettingsKey,
} from './gifDialogModel'

const PRESET_WIDTH = 540
const PRESET_HEIGHT = 960
import {
  GIF_EXPORT_PRESET_LIBRARY_VERSION,
  GIF_EXPORT_PRESET_SETTINGS_VERSION,
  GIF_EXPORT_PRESET_STORAGE_KEY,
  MAX_GIF_EXPORT_PRESET_NAME_LENGTH,
  browserGifExportPresetStorage,
  createGifPortablePresetSettings,
  deleteGifExportPreset,
  describeGifExportPreset,
  normalizeGifPortablePresetSettings,
  normalizeGifPresetName,
  planGifExportPresetApply,
  readGifExportPresetLibrary,
  saveGifExportPreset,
  serializeGifExportPresetLibrary,
  type GifExportPreset,
  type GifPortablePresetSettings,
  type GifPresetStorage,
} from './gifExportPresets'

const VIEWPORT_POSE: ShotCameraPose = {
  position: { x: 5, y: 3, z: 6 },
  target: { x: 1.25, y: 0.4, z: -0.35 },
  up: { x: 0, y: 1, z: 0 },
  quaternion: { x: 0.1, y: 0.2, z: 0.3, w: 0.9 },
  projection: 'perspective',
  fovDegrees: 45,
  near: 0.01,
  far: 1000,
  aspect: 9 / 16,
}

function memoryStorage(initial: string | null = null): {
  readonly storage: GifPresetStorage
  raw(): string | null
  writes(): number
} {
  let value = initial
  let writeCount = 0
  return {
    storage: {
      getItem: (key) =>
        key === GIF_EXPORT_PRESET_STORAGE_KEY ? value : null,
      setItem: (key, next) => {
        if (key !== GIF_EXPORT_PRESET_STORAGE_KEY) {
          throw new Error(`unexpected key ${key}`)
        }
        writeCount += 1
        value = next
      },
      removeItem: (key) => {
        if (key === GIF_EXPORT_PRESET_STORAGE_KEY) value = null
      },
    },
    raw: () => value,
    writes: () => writeCount,
  }
}

function clip(id: string, endFrame: number, loop = true): AnimationClip {
  return {
    id,
    name: id,
    endFrame,
    loop,
    tracks: [],
  }
}

function projectWith(options: {
  readonly name: string
  readonly clips: AnimationClip[]
  readonly cameras?: ProjectDocument['cameras']
  readonly outputCameraId?: string
}): ProjectDocument {
  return createProject({
    name: options.name,
    parts: [
      createPrimitivePart({
        id: 'part-box',
        name: 'Box',
        kind: 'box',
      }),
    ],
    clips: options.clips,
    ...(options.cameras === undefined ? {} : { cameras: options.cameras }),
    ...(options.outputCameraId === undefined
      ? {}
      : { presentation: { outputCameraId: options.outputCameraId } }),
  })
}

const PORTRAIT_SETTINGS: GifPortablePresetSettings = {
  width: 540,
  height: 960,
  background: { kind: 'transparent' },
  alphaPolicy: 'binary',
  frameStep: 2,
  speed: 0.5,
  direction: 'bounce',
  repeat: true,
  range: { kind: 'clip' },
  paletteBudget: 'low',
  dither: true,
  source: { kind: 'camera' },
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child)
    }
  }
  return value
}

describe('gif export preset preferences adapter', () => {
  it('round-trips named presets through the versioned portable envelope', () => {
    const memory = memoryStorage()
    const saved = saveGifExportPreset(memory.storage, {
      name: 'Portrait Loop',
      settings: PORTRAIT_SETTINGS,
    })
    expect(saved.ok).toBe(true)
    expect(saved.preset?.name).toBe('Portrait Loop')
    expect(saved.preset?.settings).toEqual(PORTRAIT_SETTINGS)
    const parsed = JSON.parse(memory.raw()!)
    expect(parsed).toMatchObject({
      version: GIF_EXPORT_PRESET_LIBRARY_VERSION,
      presets: [
        {
          version: GIF_EXPORT_PRESET_SETTINGS_VERSION,
          name: 'Portrait Loop',
        },
      ],
    })
    expect(GIF_EXPORT_PRESET_LIBRARY_VERSION).toBe(1)
    expect(GIF_EXPORT_PRESET_SETTINGS_VERSION).toBe(1)

    const loaded = readGifExportPresetLibrary(memory.storage)
    expect(loaded.warning).toBeNull()
    expect(loaded.storageAvailable).toBe(true)
    expect(loaded.canPersist).toBe(true)
    expect(loaded.presets).toEqual([{ name: 'Portrait Loop', settings: PORTRAIT_SETTINGS }])
    expect(describeGifExportPreset(loaded.presets[0])).toContain('540 × 960 px')
    expect(describeGifExportPreset(loaded.presets[0])).toContain('loops')
    expect(describeGifExportPreset(loaded.presets[0])).toContain('full clip')
  })

  it('excludes project-local ids, document data, paths and credentials', () => {
    const document = projectWith({
      name: 'Secret Project Name',
      clips: [clip('clip-secret', 24)],
      cameras: [
        {
          id: 'camera-secret',
          name: 'Secret Camera Name',
          position: { x: 0, y: 2, z: 8 },
          target: { x: 0, y: 0, z: 0 },
        },
      ],
    })
    const settings = createGifPortablePresetSettings({
      width: 540,
      height: 960,
      background: { kind: 'solid', color: [12, 34, 56] },
      alphaPolicy: 'composite',
      frameStep: 1,
      speed: 1,
      direction: 'forward',
      repeat: true,
      clip: document.clips[0],
      startFrame: 0,
      endFrame: 24,
      paletteBudget: 'high',
      dither: false,
      sourceValue: 'camera:camera-secret',
      cameras: document.cameras,
    })
    expect(settings.source).toEqual({ kind: 'camera' })
    expect(settings.range).toEqual({ kind: 'clip' })
    const memory = memoryStorage()
    expect(
      saveGifExportPreset(memory.storage, {
        name: 'Portable',
        settings,
      }).ok,
    ).toBe(true)
    const raw = memory.raw()!
    expect(raw).not.toContain('camera-secret')
    expect(raw).not.toContain('Secret Camera Name')
    expect(raw).not.toContain('clip-secret')
    expect(raw).not.toContain('Secret Project Name')
    expect(raw).not.toContain('part-box')
    expect(raw).not.toContain('path')
    expect(raw).not.toContain('credential')
    expect(raw).not.toContain('document')

    // Unknown persisted fields (for example path/document data) are rejected
    // instead of being stored or forwarded.
    const unsafe = {
      ...PORTRAIT_SETTINGS,
      clipId: 'clip-secret',
      path: '/tmp/out.gif',
      document,
    }
    expect(() => normalizeGifPortablePresetSettings(unsafe)).toThrow(
      /unsupported field/,
    )
    expect(
      saveGifExportPreset(memory.storage, {
        name: 'Unsafe',
        settings: unsafe,
      }),
    ).toMatchObject({ ok: false })
    expect(memory.raw()).toBe(raw)
  })

  it('normalizes dimensions, timing, background and quality through shared planner rules', () => {
    const document = projectWith({
      name: 'Normalize',
      clips: [clip('clip-walk', 24)],
    })
    const settings = createGifPortablePresetSettings({
      width: 540,
      height: 960,
      background: { kind: 'solid', color: [1, 2, 3] },
      alphaPolicy: 'composite',
      frameStep: 2,
      fps: 12,
      speed: normalizeGifSpeed(0.25).value,
      direction: 'reverse',
      repeat: false,
      clip: document.clips[0],
      startFrame: 4,
      endFrame: 16,
      paletteBudget: 'low',
      dither: true,
      sourceValue: 'viewport',
    })
    expect(settings).toEqual({
      width: 540,
      height: 960,
      background: { kind: 'solid', color: [1, 2, 3] },
      alphaPolicy: 'composite',
      frameStep: 2,
      speed: 0.25,
      direction: 'reverse',
      repeat: false,
      range: { kind: 'frames', startFrame: 4, endFrame: 16 },
      paletteBudget: 'low',
      dither: true,
      source: { kind: 'viewport' },
    })
    expect(GIF_FPS_PRESETS).toContain(gifFpsForFrameStep(settings.frameStep))
    expect(GIF_PALETTE_BUDGETS.map((entry) => entry.id)).toEqual(['low', 'high'])

    // Invalid raw settings are rejected with readable planner messages.
    expect(() =>
      normalizeGifPortablePresetSettings({ ...PORTRAIT_SETTINGS, width: 0 }),
    ).toThrow(/width/)
    expect(() =>
      normalizeGifPortablePresetSettings({
        ...PORTRAIT_SETTINGS,
        width: 512,
        height: 1025,
      }),
    ).toThrow(/height/)
    expect(
      normalizeGifPortablePresetSettings({
        ...PORTRAIT_SETTINGS,
        width: 1024,
        height: 1024,
      }),
    ).toMatchObject({ width: 1024, height: 1024 })
    expect(() =>
      normalizeGifPortablePresetSettings({ ...PORTRAIT_SETTINGS, frameStep: 5 }),
    ).toThrow(/FPS preset/)
    expect(() =>
      normalizeGifPortablePresetSettings({ ...PORTRAIT_SETTINGS, speed: 3 }),
    ).toThrow(/speed/)
    expect(() =>
      normalizeGifPortablePresetSettings({
        ...PORTRAIT_SETTINGS,
        alphaPolicy: 'composite',
      }),
    ).toThrow(/solid background/)
    expect(() =>
      normalizeGifPortablePresetSettings({
        ...PORTRAIT_SETTINGS,
        background: { kind: 'solid', color: [1, 2, 3] },
      }),
    ).toThrow(/binary/)
    expect(() =>
      normalizeGifPortablePresetSettings({
        ...PORTRAIT_SETTINGS,
        range: { kind: 'frames', startFrame: 4, endFrame: 4 },
      }),
    ).toThrow(/end frame/)
    expect(() =>
      createGifPortablePresetSettings({
        width: 512,
        height: 512,
        background: { kind: 'transparent' },
        alphaPolicy: 'binary',
        frameStep: 2,
        fps: 8,
        speed: 1,
        direction: 'forward',
        repeat: true,
        clip: document.clips[0],
        startFrame: 0,
        endFrame: 24,
        paletteBudget: 'high',
        dither: false,
        sourceValue: 'viewport',
      }),
    ).toThrow(/does not match frame step/)
  })

  it('rejects conflicting names and deletes presets', () => {
    const memory = memoryStorage()
    expect(
      saveGifExportPreset(memory.storage, {
        name: ' Portrait Loop ',
        settings: PORTRAIT_SETTINGS,
      }).ok,
    ).toBe(true)
    const conflict = saveGifExportPreset(memory.storage, {
      name: 'portrait   loop',
      settings: PORTRAIT_SETTINGS,
    })
    expect(conflict.ok).toBe(false)
    expect(conflict.error).toContain('already exists')
    expect(readGifExportPresetLibrary(memory.storage).presets).toHaveLength(1)

    expect(
      saveGifExportPreset(memory.storage, {
        name: 'PORTRAIT LOOP',
        settings: PORTRAIT_SETTINGS,
        replace: true,
      }).ok,
    ).toBe(true)
    expect(readGifExportPresetLibrary(memory.storage).presets).toHaveLength(1)
    expect(
      saveGifExportPreset(memory.storage, {
        name: '   ',
        settings: PORTRAIT_SETTINGS,
      }),
    ).toMatchObject({ ok: false })
    expect(normalizeGifPresetName('  A   B ')).toBe('A B')
    expect(() =>
      normalizeGifPresetName('x'.repeat(MAX_GIF_EXPORT_PRESET_NAME_LENGTH + 1)),
    ).toThrow(/at most/)

    const deleted = deleteGifExportPreset(memory.storage, 'portrait loop')
    expect(deleted.ok).toBe(true)
    expect(deleted.library?.presets).toEqual([])
    expect(readGifExportPresetLibrary(memory.storage).presets).toEqual([])
    expect(deleteGifExportPreset(memory.storage, 'portrait loop')).toMatchObject({
      ok: false,
      error: expect.stringContaining('No saved preset'),
    })
  })

  it('handles unavailable and throwing storage without crashing', () => {
    expect(browserGifExportPresetStorage()).toBeNull()

    const missing = readGifExportPresetLibrary(null)
    expect(missing).toMatchObject({
      presets: [],
      storageAvailable: false,
      canPersist: false,
    })
    expect(missing.warning).toContain('storage is unavailable')
    expect(
      saveGifExportPreset(null, { name: 'P', settings: PORTRAIT_SETTINGS }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('unavailable') })
    expect(deleteGifExportPreset(null, 'P')).toMatchObject({ ok: false })

    const throwingGet: GifPresetStorage = {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => undefined,
      removeItem: () => undefined,
    }
    expect(readGifExportPresetLibrary(throwingGet)).toMatchObject({
      storageAvailable: false,
      canPersist: false,
    })
    expect(
      saveGifExportPreset(throwingGet, {
        name: 'P',
        settings: PORTRAIT_SETTINGS,
      }).ok,
    ).toBe(false)

    const throwingSet: GifPresetStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota')
      },
      removeItem: () => undefined,
    }
    expect(readGifExportPresetLibrary(throwingSet).storageAvailable).toBe(true)
    expect(
      saveGifExportPreset(throwingSet, {
        name: 'P',
        settings: PORTRAIT_SETTINGS,
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('quota') })
  })

  it('ignores malformed entries and never overwrites future versions', () => {
    const malformedJson = readGifExportPresetLibrary(memoryStorage('{oops').storage)
    expect(malformedJson.presets).toEqual([])
    expect(malformedJson.warning).toContain('malformed')
    expect(malformedJson.storageAvailable).toBe(true)

    const malformedEnvelope = readGifExportPresetLibrary(
      memoryStorage(JSON.stringify({ version: 1, presets: 'nope' })).storage,
    )
    expect(malformedEnvelope.presets).toEqual([])
    expect(malformedEnvelope.warning).toContain('malformed')

    const futureLibraryRaw = JSON.stringify({
      version: GIF_EXPORT_PRESET_LIBRARY_VERSION + 1,
      presets: [],
    })
    const futureStore = memoryStorage(futureLibraryRaw)
    const futureLibrary = readGifExportPresetLibrary(futureStore.storage)
    expect(futureLibrary.presets).toEqual([])
    expect(futureLibrary.canPersist).toBe(false)
    expect(futureLibrary.warning).toContain('newer format version')
    expect(
      saveGifExportPreset(futureStore.storage, {
        name: 'P',
        settings: PORTRAIT_SETTINGS,
      }).ok,
    ).toBe(false)
    expect(
      deleteGifExportPreset(futureStore.storage, 'P').ok,
    ).toBe(false)
    expect(futureStore.raw()).toBe(futureLibraryRaw)

    const mixedRaw = JSON.stringify({
      version: 1,
      presets: [
        {
          version: 1,
          name: 'Portrait Loop',
          settings: PORTRAIT_SETTINGS,
        },
        {
          version: 2,
          name: 'Future',
          settings: PORTRAIT_SETTINGS,
        },
        {
          version: 1,
          name: 'Broken',
          settings: { ...PORTRAIT_SETTINGS, speed: 'fast' },
        },
        {
          version: 1,
          name: 'Extra',
          settings: { ...PORTRAIT_SETTINGS, path: '/tmp/x.gif' },
        },
        {
          version: 1,
          name: 'portrait loop',
          settings: PORTRAIT_SETTINGS,
        },
      ],
    })
    const mixedStore = memoryStorage(mixedRaw)
    const mixed = readGifExportPresetLibrary(mixedStore.storage)
    expect(mixed.presets.map((preset) => preset.name)).toEqual(['Portrait Loop'])
    expect(mixed.canPersist).toBe(false)
    expect(mixed.warning).toContain('newer settings version')
    expect(mixed.warning).toContain('unsupported field "path"')
    expect(mixed.warning).toContain('duplicate')
    expect(
      saveGifExportPreset(mixedStore.storage, {
        name: 'New',
        settings: PORTRAIT_SETTINGS,
      }).ok,
    ).toBe(false)
    expect(mixedStore.raw()).toBe(mixedRaw)
  })
})

describe('gif export preset application across projects', () => {
  it('saves a portrait looping preset and reapplies its controls with another project clip/camera', () => {
    const projectA = projectWith({
      name: 'Project A',
      clips: [clip('clip-a-long', 192)],
      cameras: [
        {
          id: 'camera-a',
          name: 'Camera A',
          position: { x: 1, y: 2, z: 6 },
          target: { x: 0, y: 0, z: 0 },
        },
      ],
      outputCameraId: 'camera-a',
    })
    const memory = memoryStorage()
    const captured = createGifPortablePresetSettings({
      width: 540,
      height: 960,
      background: { kind: 'transparent' },
      alphaPolicy: 'binary',
      frameStep: 2,
      speed: 0.5,
      direction: 'bounce',
      repeat: true,
      clip: projectA.clips[0],
      startFrame: 0,
      endFrame: 192,
      paletteBudget: 'low',
      dither: true,
      sourceValue: 'camera:camera-a',
      cameras: projectA.cameras,
    })
    const saved = saveGifExportPreset(memory.storage, {
      name: 'Portrait Loop',
      settings: captured,
    })
    expect(saved.ok).toBe(true)
    const loaded = readGifExportPresetLibrary(memory.storage).presets[0]

    const projectB = projectWith({
      name: 'Project B',
      clips: [clip('clip-b-short', 24, false)],
      cameras: [
        {
          id: 'camera-b',
          name: 'Camera B',
          position: { x: -2, y: 1, z: 9 },
          target: { x: 0, y: 0, z: 0 },
        },
      ],
      outputCameraId: 'camera-b',
    })
    const result = planGifExportPresetApply({
      preset: loaded,
      document: projectB,
      clipId: 'clip-b-short',
      hiddenPartIds: new Set(),
      viewport: VIEWPORT_POSE,
      currentSourceValue: 'viewport',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.form).toMatchObject({
      sourceValue: 'camera:camera-b',
      width: 540,
      height: 960,
      backgroundKind: 'transparent',
      frameStep: 2,
      startFrame: 0,
      endFrame: 24,
      speed: 0.5,
      direction: 'bounce',
      repeat: true,
      paletteBudget: 'low',
      dither: true,
      customMode: false,
    })
    expect(result.explanations.join(' ')).toContain('output camera "Camera B"')
    expect(result.plan.clipId).toBe('clip-b-short')
    expect(result.plan.width).toBe(540)
    expect(result.plan.height).toBe(960)
    expect(result.plan.repeat).toBe(true)
    expect(result.plan.frameStep).toBe(2)
    expect(result.plan.speed).toBe(0.5)
    expect(result.plan.direction).toBe('bounce')
    expect(result.plan.alphaPolicy).toBe('binary')
    expect(result.plan.paletteBudget).toBe('low')
    expect(result.plan.dither).toBe(true)
    expect(result.plan.endFrame).toBe(24)
    expect(result.plan.sampleFrames.length).toBe(result.plan.frameCount)
    expect(JSON.stringify(result)).not.toContain('camera-a')

    const expectedKey = gifSettingsKey({
      clipId: 'clip-b-short',
      width: 540,
      height: 960,
      background: { kind: 'transparent' },
      repeat: true,
      frameStep: 2,
      startFrame: 0,
      endFrame: 24,
      fps: 12,
      speed: 0.5,
      direction: 'bounce',
      source: 'camera:camera-b',
      paletteBudget: 'low',
      dither: true,
      alphaPolicy: 'binary',
    })
    expect(result.settingsKey).toBe(expectedKey)

    // Preview supersession: an encoded preview for the prior form is stale,
    // cannot be saved and cannot publish, while the new key is current.
    const oldPreview = { key: 'clip-b-short|512|transparent|once|1' }
    expect(gifEncodedPreviewIsCurrent(oldPreview, result.settingsKey)).toBe(false)
    expect(
      canSaveGifEncodedPreview({
        preview: oldPreview,
        settingsKey: result.settingsKey,
        running: false,
        saving: false,
      }),
    ).toBe(false)
    expect(
      canSaveGifEncodedPreview({
        preview: { key: result.settingsKey },
        settingsKey: result.settingsKey,
        running: false,
        saving: false,
      }),
    ).toBe(true)
  })

  it('adapts full-clip ranges to shorter clips and rejects out-of-range trims', () => {
    const project = projectWith({
      name: 'Short',
      clips: [clip('clip-short', 12)],
    })
    const full = planGifExportPresetApply({
      preset: { name: 'Full', settings: PORTRAIT_SETTINGS },
      document: project,
      clipId: 'clip-short',
      hiddenPartIds: new Set(),
      viewport: VIEWPORT_POSE,
      currentSourceValue: 'viewport',
    })
    expect(full.ok).toBe(true)
    if (full.ok) {
      expect(full.form.startFrame).toBe(0)
      expect(full.form.endFrame).toBe(12)
      expect(full.plan.endFrame).toBe(12)
    }

    const trimmed = {
      ...PORTRAIT_SETTINGS,
      range: { kind: 'frames', startFrame: 0, endFrame: 48 } as const,
    }
    const failed = planGifExportPresetApply({
      preset: { name: 'Trimmed', settings: trimmed },
      document: project,
      clipId: 'clip-short',
      hiddenPartIds: new Set(),
      viewport: VIEWPORT_POSE,
      currentSourceValue: 'viewport',
    })
    expect(failed.ok).toBe(false)
    if (failed.ok) return
    expect(failed.error).toContain('cannot be applied to clip')
    expect(failed.error).toContain('0 ≤ start < end ≤ 12')
    expect('form' in failed).toBe(false)
  })

  it('explains missing cameras and keeps a valid project-local fallback', () => {
    const project = projectWith({
      name: 'No Cameras',
      clips: [clip('clip-short', 12)],
    })
    const missingSelection = planGifExportPresetApply({
      preset: { name: 'Portrait Loop', settings: PORTRAIT_SETTINGS },
      document: project,
      clipId: 'clip-short',
      hiddenPartIds: new Set(),
      viewport: VIEWPORT_POSE,
      currentSourceValue: 'camera:deleted-camera',
    })
    expect(missingSelection.ok).toBe(true)
    if (!missingSelection.ok) return
    expect(missingSelection.form.sourceValue).toBe('viewport')
    expect(missingSelection.explanations.join(' ')).toContain('no usable saved camera')

    const withCamera = projectWith({
      name: 'Camera No Output',
      clips: [clip('clip-short', 12)],
      cameras: [
        {
          id: 'own-camera',
          name: 'Own Camera',
          position: { x: 0, y: 0, z: 6 },
          target: { x: 0, y: 0, z: 0 },
        },
      ],
    })
    const keepOwn = planGifExportPresetApply({
      preset: { name: 'Portrait Loop', settings: PORTRAIT_SETTINGS },
      document: withCamera,
      clipId: 'clip-short',
      hiddenPartIds: new Set(),
      viewport: VIEWPORT_POSE,
      currentSourceValue: 'camera:own-camera',
    })
    expect(keepOwn.ok).toBe(true)
    if (keepOwn.ok) {
      expect(keepOwn.form.sourceValue).toBe('camera:own-camera')
      expect(keepOwn.explanations.join(' ')).toContain('kept saved camera "Own Camera"')
    }
  })

  it('applies without mutating the document, revision or undo inputs', () => {
    const document = deepFreeze(
      projectWith({
        name: 'Frozen',
        clips: [clip('clip-short', 24)],
      }),
    )
    const before = JSON.stringify(document)
    const snapshotRevision = 7
    const result = planGifExportPresetApply({
      preset: { name: 'Portrait Loop', settings: PORTRAIT_SETTINGS },
      document,
      clipId: 'clip-short',
      hiddenPartIds: new Set(),
      viewport: VIEWPORT_POSE,
      currentSourceValue: 'viewport',
    })
    expect(result.ok).toBe(true)
    expect(JSON.stringify(document)).toBe(before)
    expect(snapshotRevision).toBe(7)
    expect(document.clips).toHaveLength(1)
    expect(document.clips[0].tracks).toEqual([])
  })

  it('serializes only current-version portable fields and matches planner settings', () => {
    const serialized = serializeGifExportPresetLibrary([
      { name: 'Portrait Loop', settings: PORTRAIT_SETTINGS },
    ])
    expect(serialized).not.toContain('undefined')
    const document = projectWith({
      name: 'Parity',
      clips: [clip('clip-short', 24)],
    })
    const preset: GifExportPreset = {
      name: 'Portrait Loop',
      settings: PORTRAIT_SETTINGS,
    }
    const result = planGifExportPresetApply({
      preset,
      document,
      clipId: 'clip-short',
      hiddenPartIds: new Set(),
      viewport: VIEWPORT_POSE,
      currentSourceValue: 'viewport',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const direct = planGifExport(document, 'clip-short', {
      width: PRESET_WIDTH,
      height: PRESET_HEIGHT,
      background: { kind: 'transparent' },
      alphaPolicy: 'binary',
      frameStep: 2,
      fps: 12,
      speed: 0.5,
      direction: 'bounce',
      repeat: true,
      paletteBudget: 'low',
      dither: true,
    })
    expect(result.plan.delaysCs).toEqual(direct.delaysCs)
    expect(result.plan.sampleFrames).toEqual(direct.sampleFrames)
    expect(result.plan.durationSeconds).toBe(direct.durationSeconds)
  })

  it('1.12 portable presets carry a frame step and resolve fps from the target clip authored rate', () => {
    const fast = projectWith({ name: 'fast', clips: [{ ...clip('clip-fast', 60), fps: 60 }] })
    const preset: GifExportPreset = {
      name: 'Every frame',
      settings: { ...PORTRAIT_SETTINGS, frameStep: 1, speed: 1, direction: 'forward', range: { kind: 'clip' } },
    }
    expect(describeGifExportPreset(preset, 60)).toContain('60 fps (step 1)')
    const applied = planGifExportPresetApply({
      preset, document: fast, clipId: 'clip-fast',
      hiddenPartIds: new Set(), viewport: VIEWPORT_POSE, currentSourceValue: 'viewport',
    })
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    expect(applied.plan.authoredFps).toBe(60)
    expect(applied.plan.fps).toBe(60)
    expect(applied.plan.frameCount).toBe(60)
    expect(applied.plan.durationSeconds).toBe(1)
    const captured = createGifPortablePresetSettings({
      width: PRESET_WIDTH, height: PRESET_HEIGHT,
      background: { kind: 'transparent' }, alphaPolicy: 'binary',
      frameStep: 1, fps: 60, speed: 1, direction: 'forward', repeat: true,
      clip: fast.clips[0]!, startFrame: 0, endFrame: 60,
      paletteBudget: 'low', dither: false, sourceValue: 'viewport',
    })
    expect(captured.frameStep).toBe(1)
    expect(captured.range).toEqual({ kind: 'clip' })
  })
})
