import { describe, expect, it } from 'vitest'
import {
  createProject,
  patchProjectPresentation,
  validateProjectDocument,
  type GrainRecord,
  type PointLightRecord,
  type ProjectPresentationPatch,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import {
  grainShadeFactor,
  resolveGrainProfile,
} from '../viewport/ditheredLighting'
import { serializeProjectManifest } from '../storage/projectManifest'
import { LightGestureController } from './lightGesture'
import {
  FALLBACK_POINT_LIGHT_PLACEMENT,
  LIGHTING_PANEL_SECTION_IDS,
  addPointLightPatch,
  ambientLightPatch,
  canAddPointLight,
  directionalLightPatch,
  hexToRgb,
  isLightingPanelEscapeKey,
  nextLightingPanelDisclosure,
  nextPointLightId,
  pointLightPatch,
  pointLightPlacementFromContext,
  removePointLightPatch,
  resolveLightingControlValues,
  rgbToHex,
  toggleGlowPatch,
  updatePointLightPatch,
  updatePointLightPositionPatch,
  withoutPointLightDrafts,
  BALANCED_GRAIN,
  SHADING_LOOK_PRESET_IDS,
  effectiveGrain,
  grainBandsPatch,
  grainCellPxPatch,
  grainStrengthFromPercent,
  grainStrengthPercentPatch,
  grainStrengthToPercent,
  isValidGrainBands,
  isValidGrainCellPx,
  isValidGrainStrengthPercent,
  legacyShadingPatch,
  resolveShadingLook,
  shadingLookPatch,
  type LightingControlValues,
  type ShadingLookPresetId,
} from './lightingControls'

describe('lighting control values (M11)', () => {
  it('resolves legacy defaults when presentation lighting is untouched', () => {
    const values = resolveLightingControlValues(undefined)
    expect(values.directional).toEqual({
      color: [255, 255, 255], intensity: 1,
      direction: { x: 6, y: 10, z: 8 }, customized: false,
    })
    expect(values.ambient).toEqual({
      color: [255, 255, 255], intensity: 0, customized: false,
    })
    expect(values.pointLights).toEqual([])
    expect(values.glow).toBe(false)
    expect(resolveLightingControlValues({}).directional.customized).toBe(false)
  })

  it('resolves authored values incl. point lights and glow', () => {
    const values = resolveLightingControlValues({
      glow: true,
      ambient: { color: [255, 180, 90], intensity: 0.4 },
      directional: {
        color: [200, 210, 255], intensity: 2.5,
        direction: { x: -1, y: 2, z: 3 },
      },
      pointLights: [
        { id: 'burst', color: [255, 180, 90], position: { x: 2, y: 1, z: 0 }, intensity: 3, range: 6 },
      ],
    })
    expect(values.directional.customized).toBe(true)
    expect(values.directional.intensity).toBe(2.5)
    expect(values.directional.direction).toEqual({ x: -1, y: 2, z: 3 })
    expect(values.ambient.customized).toBe(true)
    expect(values.pointLights).toHaveLength(1)
    expect(values.glow).toBe(true)
  })

  it('patch builders produce set-presentation patches; null clears', () => {
    expect(directionalLightPatch({
      color: [255, 180, 90], intensity: 3,
      direction: { x: 1, y: 0, z: 0 },
    })).toEqual({
      directional: {
        color: [255, 180, 90], intensity: 3,
        direction: { x: 1, y: 0, z: 0 },
      },
    })
    expect(ambientLightPatch({ color: [10, 20, 30], intensity: 0.5 })).toEqual({
      ambient: { color: [10, 20, 30], intensity: 0.5 },
    })
    expect(toggleGlowPatch()).toEqual({ glow: true })
    expect(toggleGlowPatch(true)).toEqual({ glow: null })
    const lights = [{
      id: 'burst', color: [255, 180, 90] as [number, number, number],
      position: { x: 2, y: 1, z: 0 }, intensity: 3, range: 6,
    }]
    expect(pointLightPatch(lights)).toEqual({ pointLights: lights })
    expect(pointLightPatch([])).toEqual({ pointLights: [] })
    expect(nextPointLightId(lights)).toBe('point-1')
    expect(nextPointLightId([{ ...lights[0], id: 'point-1' }])).toBe('point-2')
    expect(nextPointLightId([])).toBe('point-1')
  })

  it('panel disclosure: toggle/open/close and Escape returns focus (P01)', () => {
    const closed = { open: false, returnFocus: false }
    expect(nextLightingPanelDisclosure(closed, 'toggle')).toEqual({
      open: true, returnFocus: false,
    })
    expect(nextLightingPanelDisclosure({ open: true, returnFocus: false }, 'toggle')).toEqual(closed)
    expect(nextLightingPanelDisclosure(closed, 'open')).toEqual({
      open: true, returnFocus: false,
    })
    expect(nextLightingPanelDisclosure({ open: true, returnFocus: false }, 'open')).toEqual({
      open: true, returnFocus: false,
    })
    expect(nextLightingPanelDisclosure({ open: true, returnFocus: false }, 'close')).toEqual(closed)
    // Escape: closes + requests focus return to the toggle; no-op when closed.
    expect(nextLightingPanelDisclosure({ open: true, returnFocus: false }, 'escape')).toEqual({
      open: false, returnFocus: true,
    })
    expect(nextLightingPanelDisclosure(closed, 'escape')).toEqual(closed)
    expect(isLightingPanelEscapeKey('Escape')).toBe(true)
    expect(isLightingPanelEscapeKey('Enter')).toBe(false)
    expect(isLightingPanelEscapeKey('Tab')).toBe(false)
    expect(LIGHTING_PANEL_SECTION_IDS).toEqual(['shading', 'sun', 'ambient', 'points'])
  })

  it('point add/update/remove preserve other points and the 8-light cap (P01)', () => {
    const eight: LightingControlValues['pointLights'] = Array.from(
      { length: 8 },
      (_, i) => ({
        id: `point-${i + 1}`,
        color: [255, 180, 90] as [number, number, number],
        position: { x: i, y: 0, z: 0 },
        intensity: 2,
        range: 6,
      }),
    )
    const full: LightingControlValues = {
      directional: resolveLightingControlValues(undefined).directional,
      ambient: resolveLightingControlValues(undefined).ambient,
      pointLights: eight,
      glow: false,
    }
    expect(canAddPointLight(full)).toBe(false)
    // At cap, add is a no-op patch over the same list.
    expect(addPointLightPatch(full)).toEqual(pointLightPatch(eight))

    const one: LightingControlValues = { ...full, pointLights: eight.slice(0, 1) }
    expect(canAddPointLight(one)).toBe(true)
    const added = addPointLightPatch(one).pointLights!
    expect(added).toHaveLength(2)
    expect(added[1]).toEqual({
      id: 'point-2', color: [255, 180, 90],
      position: { x: 2, y: 2, z: 2 }, intensity: 2, range: 6,
    })

    // Recolor one point (demo path): only that entry changes.
    const recolored = updatePointLightPatch(
      eight, 'point-3', { color: [10, 20, 30] },
    ).pointLights!
    expect(recolored[2].color).toEqual([10, 20, 30])
    expect(recolored[2].id).toBe('point-3')
    expect(recolored[0]).toEqual(eight[0])
    expect(recolored[7]).toEqual(eight[7])
    expect(recolored).toHaveLength(8)

    const removed = removePointLightPatch(eight, 'point-3').pointLights!
    expect(removed.map((l) => l.id)).toEqual([
      'point-1', 'point-2', 'point-4', 'point-5',
      'point-6', 'point-7', 'point-8',
    ])
    expect(canAddPointLight({ ...full, pointLights: removed })).toBe(true)
  })

  it('placement: view target + camera-rotated offset, range 2r (L02)', () => {
    // Identity camera at a distant focus: offset (0.35,0.5,0.5) × 10.
    expect(
      pointLightPlacementFromContext({
        target: { x: 100, y: -50, z: 200 },
        boundsRadius: 10,
      }),
    ).toEqual({ position: { x: 103.5, y: -45, z: 205 }, range: 20 })
    // Camera yawed +90° about Y: (0.35,0.5,0.5)×2 = (0.7,1,1) → (1,1,-0.7).
    const yaw90 = Math.SQRT1_2
    const rotated = pointLightPlacementFromContext({
      target: { x: 0, y: 0, z: 0 },
      cameraQuaternion: { x: 0, y: yaw90, z: 0, w: yaw90 },
      boundsRadius: 2,
    })
    expect(rotated.range).toBe(4)
    expect(rotated.position.x).toBeCloseTo(1, 12)
    expect(rotated.position.y).toBeCloseTo(1, 12)
    expect(rotated.position.z).toBeCloseTo(-0.7, 12)
    // Non-unit quaternions normalize.
    expect(
      pointLightPlacementFromContext({
        target: { x: 0, y: 0, z: 0 },
        cameraQuaternion: { x: 0, y: 0, z: 0, w: 5 },
        boundsRadius: 2,
      }),
    ).toEqual({ position: { x: 0.7, y: 1, z: 1 }, range: 4 })
  })

  it('placement: deterministic (2,2,2)/6 fallback for absent/invalid context', () => {
    const fallback = FALLBACK_POINT_LIGHT_PLACEMENT
    expect(pointLightPlacementFromContext()).toEqual(fallback)
    expect(pointLightPlacementFromContext(null)).toEqual(fallback)
    for (const boundsRadius of [null, undefined, 0, -3, NaN, Infinity]) {
      expect(
        pointLightPlacementFromContext({
          target: { x: 9, y: 9, z: 9 },
          boundsRadius,
        }),
      ).toEqual(fallback)
    }
    expect(
      pointLightPlacementFromContext({
        target: { x: NaN, y: 0, z: 0 },
        boundsRadius: 3,
      }),
    ).toEqual(fallback)
    expect(
      pointLightPlacementFromContext({
        target: { x: 0, y: Infinity, z: 0 },
        boundsRadius: 3,
      }),
    ).toEqual(fallback)
    for (const cameraQuaternion of [
      { x: 0, y: 0, z: 0, w: 0 },
      { x: NaN, y: 0, z: 0, w: 1 },
      { x: Infinity, y: 0, z: 0, w: 1 },
    ]) {
      expect(
        pointLightPlacementFromContext({
          target: { x: 0, y: 0, z: 0 },
          cameraQuaternion,
          boundsRadius: 3,
        }),
      ).toEqual(fallback)
    }
    // Fallback results are fresh copies, never the shared constant.
    const placed = pointLightPlacementFromContext()
    placed.position.x = 999
    expect(FALLBACK_POINT_LIGHT_PLACEMENT.position.x).toBe(2)
  })

  it('two adds near a distant focus get distinct ids; editing B never changes A (L02)', () => {
    const context = {
      target: { x: 100, y: -50, z: 200 },
      boundsRadius: 10,
    }
    const empty: LightingControlValues = {
      ...resolveLightingControlValues(undefined),
      pointLights: [],
    }
    const first = addPointLightPatch(empty, context).pointLights!
    expect(first).toHaveLength(1)
    expect(first[0].position).toEqual({ x: 103.5, y: -45, z: 205 })
    expect(first[0].range).toBe(20)

    const second = addPointLightPatch(
      { ...empty, pointLights: first },
      context,
    ).pointLights!
    expect(second.map((l) => l.id)).toEqual(['point-1', 'point-2'])
    expect(second[1].position).toEqual(first[0].position)

    // Move B along Z only, then change B's range: A stays byte-identical.
    const moved = updatePointLightPositionPatch(
      second, 'point-2', 'z', 260,
    ).pointLights!
    expect(moved[1].position).toEqual({ x: 103.5, y: -45, z: 260 })
    expect(moved[0]).toEqual(second[0])
    const ranged = updatePointLightPatch(
      moved, 'point-2', { range: 12 },
    ).pointLights!
    expect(ranged[1].range).toBe(12)
    expect(ranged[0]).toEqual(second[0])
  })

  it('removal + id reuse: the new light is independent of its sibling (L02)', () => {
    const a: PointLightRecord = {
      id: 'point-1', color: [255, 180, 90],
      position: { x: 1, y: 2, z: 3 }, intensity: 2, range: 6,
    }
    const b: PointLightRecord = {
      id: 'point-2', color: [10, 20, 30],
      position: { x: 4, y: 5, z: 6 }, intensity: 3, range: 9,
    }
    const removed = removePointLightPatch([a, b], 'point-1').pointLights!
    expect(canAddPointLight({ ...resolveLightingControlValues(undefined), pointLights: removed })).toBe(true)
    // Re-adding reuses point-1 with fresh placement values.
    const readded = addPointLightPatch({
      ...resolveLightingControlValues(undefined),
      pointLights: removed,
    }).pointLights!
    expect(readded.map((l) => l.id)).toEqual(['point-2', 'point-1'])
    expect(readded[1].position).toEqual({ x: 2, y: 2, z: 2 })

    // Editing the reused id never touches the surviving sibling, and
    // editing the sibling never touches the reused light.
    const editedNew = updatePointLightPositionPatch(
      readded, 'point-1', 'x', 77,
    ).pointLights!
    expect(editedNew[1].position).toEqual({ x: 77, y: 2, z: 2 })
    expect(editedNew[0]).toEqual(b)
    const editedSibling = updatePointLightPatch(
      editedNew, 'point-2', { range: 4 },
    ).pointLights!
    expect(editedSibling[0].range).toBe(4)
    expect(editedSibling[1]).toEqual(editedNew[1])
  })

  it('rejects NaN/infinity/nonpositive range without mutation (L02)', () => {
    const lights: PointLightRecord[] = [
      {
        id: 'point-1', color: [255, 180, 90],
        position: { x: 1, y: 2, z: 3 }, intensity: 2, range: 6,
      },
      {
        id: 'point-2', color: [10, 20, 30],
        position: { x: 4, y: 5, z: 6 }, intensity: 3, range: 9,
      },
    ]
    const pristine = JSON.parse(JSON.stringify(lights)) as PointLightRecord[]
    for (const range of [0, -1, NaN, Infinity, -Infinity]) {
      expect(
        updatePointLightPatch(lights, 'point-1', { range }).pointLights,
      ).toEqual(pristine)
    }
    for (const bad of [NaN, Infinity, -Infinity]) {
      expect(
        updatePointLightPatch(lights, 'point-1', {
          position: { x: bad, y: 2, z: 3 },
        }).pointLights,
      ).toEqual(pristine)
      expect(
        updatePointLightPositionPatch(lights, 'point-2', 'y', bad).pointLights,
      ).toEqual(pristine)
      expect(
        updatePointLightPatch(lights, 'point-1', { intensity: bad }).pointLights,
      ).toEqual(pristine)
    }
    expect(
      updatePointLightPatch(lights, 'point-1', { intensity: -0.5 }).pointLights,
    ).toEqual(pristine)
    // Unknown id + valid value is likewise a no-op.
    expect(
      updatePointLightPositionPatch(lights, 'point-9', 'x', 5).pointLights,
    ).toEqual(pristine)
    // The input list itself was never mutated.
    expect(lights).toEqual(pristine)
  })

  it('draft cleanup drops only the removed point keys, incl. reused ids (L02)', () => {
    const drafts = {
      'point-point-1-position-x': '-',
      'point-point-1-range': '',
      'point-point-10-position-z': '5',
      'point-point-2-intensity': '3',
      'dir-intensity': '1',
    }
    expect(withoutPointLightDrafts(drafts, 'point-1')).toEqual({
      'point-point-10-position-z': '5',
      'point-point-2-intensity': '3',
      'dir-intensity': '1',
    })
    expect(drafts['point-point-1-position-x']).toBe('-')
  })

  it('demo: distant-focus add, Z+range edit, save/reopen round-trip (L02)', () => {
    const a: PointLightRecord = {
      id: 'burst', color: [255, 200, 120],
      position: { x: 0, y: 1, z: 0 }, intensity: 2, range: 6,
    }
    let document = createProject({ presentation: { pointLights: [{ ...a }] } })
    const values = resolveLightingControlValues(document.presentation)
    document = patchProjectPresentation(
      document,
      addPointLightPatch(values, {
        target: { x: 100, y: -50, z: 200 },
        boundsRadius: 10,
      }),
    )
    const afterAdd = resolveLightingControlValues(document.presentation)
    const added = afterAdd.pointLights.find((l) => l.id === 'point-1')!
    expect(added.position).toEqual({ x: 103.5, y: -45, z: 205 })
    expect(added.range).toBe(20)

    document = patchProjectPresentation(
      document,
      updatePointLightPositionPatch(afterAdd.pointLights, 'point-1', 'z', 260),
    )
    const afterZ = resolveLightingControlValues(document.presentation)
    document = patchProjectPresentation(
      document,
      updatePointLightPatch(afterZ.pointLights, 'point-1', { range: 12 }),
    )

    // Save/reopen: serialized document parses, validates, resolves equal.
    const reopened = JSON.parse(JSON.stringify(document)) as typeof document
    expect(validateProjectDocument(reopened)).toEqual([])
    const resolved = resolveLightingControlValues(reopened.presentation)
    const roundTripped = resolved.pointLights.find((l) => l.id === 'point-1')!
    expect(roundTripped.position).toEqual({ x: 103.5, y: -45, z: 260 })
    expect(roundTripped.range).toBe(12)
    expect(resolved.pointLights.find((l) => l.id === 'burst')).toEqual(a)

    // Removal after reopen leaves the sibling intact.
    const removed = resolveLightingControlValues(
      patchProjectPresentation(document, removePointLightPatch(resolved.pointLights, 'point-1'))
        .presentation,
    )
    expect(removed.pointLights).toEqual([a])
  })

  it('hex helpers round-trip and reject malformed input', () => {
    expect(rgbToHex([255, 180, 90])).toBe('#ffb45a')
    expect(hexToRgb('#FFB45A')).toEqual([255, 180, 90])
    expect(hexToRgb('#zzz')).toBeNull()
    expect(hexToRgb('ffb45a')).toBeNull()
  })
})

describe('shading looks and grain controls (P04)', () => {
  const legacyPresentation = {
    directional: {
      color: [200, 210, 255] as [number, number, number], intensity: 2.5,
      direction: { x: -1, y: 2, z: 3 },
    },
    ambient: { color: [255, 180, 90] as [number, number, number], intensity: 0.4 },
    glow: true,
    pointLights: [{
      id: 'burst', color: [255, 180, 90] as [number, number, number],
      position: { x: 2, y: 1, z: 0 }, intensity: 3, range: 6,
    }],
  }
  const legacyState = { enabled: true, grain: null as GrainRecord | null }

  function applyPatch(
    session: EditorSession,
    patch: ProjectPresentationPatch | null,
  ): boolean {
    if (patch === null) return false
    return session.apply((current) => patchProjectPresentation(current, patch))
  }

  it('five presets wire full grain+enabled; Flat preserves, Legacy clears+enables', () => {
    expect(SHADING_LOOK_PRESET_IDS).toEqual(['flat', 'retro', 'balanced', 'fine', 'cel'])
    expect(BALANCED_GRAIN).toEqual({ cellPx: 2, strength: 0.65, bands: 4 })
    expect(shadingLookPatch('retro', legacyState)).toEqual({
      ditheredLighting: true, grain: { cellPx: 3, strength: 1, bands: 3 },
    })
    expect(shadingLookPatch('balanced', legacyState)).toEqual({
      ditheredLighting: true, grain: { cellPx: 2, strength: 0.65, bands: 4 },
    })
    expect(shadingLookPatch('fine', legacyState)).toEqual({
      ditheredLighting: true, grain: { cellPx: 1.25, strength: 0.4, bands: 6 },
    })
    expect(shadingLookPatch('cel', legacyState)).toEqual({
      ditheredLighting: true, grain: { cellPx: 2, strength: 0, bands: 4 },
    })
    // Flat: enabled flag only — authored grain profile is preserved (Off).
    const authored: GrainRecord = { cellPx: 2.5, strength: 0.8, bands: 5 }
    expect(shadingLookPatch('flat', { enabled: true, grain: authored })).toEqual({
      ditheredLighting: false,
    })
    // Re-enabling via the master toggle keeps the preserved profile.
    expect(resolveShadingLook(false, authored)).toBe('flat')
    expect(resolveShadingLook(true, authored)).toBe('custom')
    // Distinct legacy reset: enables + clears grain.
    expect(legacyShadingPatch({ enabled: false, grain: authored })).toEqual({
      ditheredLighting: true, grain: null,
    })
    expect(legacyShadingPatch(legacyState)).toBeNull()
    expect(resolveShadingLook(true, null)).toBe('legacy')
    expect(resolveShadingLook(true, undefined)).toBe('legacy')
  })

  it('derived look: exact presets, Custom on any divergence, same preset is null', () => {
    const cases: Array<[ShadingLookPresetId, GrainRecord]> = [
      ['retro', { cellPx: 3, strength: 1, bands: 3 }],
      ['balanced', { cellPx: 2, strength: 0.65, bands: 4 }],
      ['fine', { cellPx: 1.25, strength: 0.4, bands: 6 }],
      ['cel', { cellPx: 2, strength: 0, bands: 4 }],
    ]
    for (const [id, grain] of cases) {
      expect(resolveShadingLook(true, grain)).toBe(id)
      expect(shadingLookPatch(id, { enabled: true, grain })).toBeNull()
    }
    // One-field divergence in any direction reads Custom, never the preset.
    expect(resolveShadingLook(true, { cellPx: 2, strength: 0.8, bands: 4 })).toBe('custom')
    expect(resolveShadingLook(true, { cellPx: 3, strength: 0.65, bands: 4 })).toBe('custom')
    expect(resolveShadingLook(true, { cellPx: 2, strength: 0.65, bands: 5 })).toBe('custom')
    // Same preset from a different state still patches (enables / rewrites).
    expect(shadingLookPatch('flat', { enabled: false, grain: null })).toBeNull()
    expect(shadingLookPatch('balanced', { enabled: false, grain: { ...BALANCED_GRAIN } }))
      .toEqual({ ditheredLighting: true, grain: { cellPx: 2, strength: 0.65, bands: 4 } })
  })

  it('failing case: Balanced on legacy, adjust, undo, Legacy — unrelated intact', () => {
    const session = new EditorSession(createProject({
      presentation: { ...legacyPresentation },
    }))
    const state = () => ({
      enabled: session.document.presentation?.ditheredLighting ?? true,
      grain: session.document.presentation?.grain ?? null,
    })
    expect(resolveShadingLook(state().enabled, state().grain)).toBe('legacy')

    expect(applyPatch(session, shadingLookPatch('balanced', state()))).toBe(true)
    expect(session.document.presentation?.grain).toEqual(BALANCED_GRAIN)
    expect(resolveShadingLook(state().enabled, state().grain)).toBe('balanced')

    // Adjust one parameter (strength 65% -> 80%): diverges to Custom.
    expect(applyPatch(session, grainStrengthPercentPatch(state(), 80))).toBe(true)
    expect(session.document.presentation?.grain)
      .toEqual({ cellPx: 2, strength: 0.8, bands: 4 })
    expect(resolveShadingLook(state().enabled, state().grain)).toBe('custom')

    // Undo returns to Balanced; undo again returns to the legacy file.
    expect(session.undo()).toBe(true)
    expect(session.document.presentation?.grain).toEqual(BALANCED_GRAIN)
    expect(session.undo()).toBe(true)
    expect(session.document.presentation?.grain).toBeUndefined()
    expect(resolveShadingLook(state().enabled, state().grain)).toBe('legacy')

    // Distinct legacy reset from Custom: grain cleared, lighting enabled,
    // unrelated authored lighting untouched.
    expect(applyPatch(session, shadingLookPatch('balanced', state()))).toBe(true)
    expect(applyPatch(session, grainCellPxPatch(state(), 4))).toBe(true)
    expect(applyPatch(session, legacyShadingPatch(state()))).toBe(true)
    const presentation = session.document.presentation!
    expect(presentation.grain).toBeUndefined()
    expect(presentation.ditheredLighting).toBe(true)
    expect(presentation.directional).toEqual(legacyPresentation.directional)
    expect(presentation.ambient).toEqual(legacyPresentation.ambient)
    expect(presentation.glow).toBe(true)
    expect(presentation.pointLights).toEqual(legacyPresentation.pointLights)
    expect(validateProjectDocument(session.document)).toEqual([])
  })

  it('same preset and invalid values add no history (null patches)', () => {
    const session = new EditorSession(createProject({
      presentation: {
        ...legacyPresentation,
        ditheredLighting: true,
        grain: { ...BALANCED_GRAIN },
      },
    }))
    const revision = session.revision
    const state = { enabled: true, grain: { ...BALANCED_GRAIN } }
    expect(shadingLookPatch('balanced', state)).toBeNull()
    expect(applyPatch(session, shadingLookPatch('balanced', state))).toBe(false)
    // Unchanged grain edits are likewise null.
    expect(grainCellPxPatch(state, 2)).toBeNull()
    expect(grainStrengthPercentPatch(state, 65)).toBeNull()
    expect(grainBandsPatch(state, 4)).toBeNull()
    // Invalid text values (out of range / non-integer / non-finite): null.
    for (const bad of [0, 0.99, 6.01, 7, NaN, Infinity]) {
      expect(grainCellPxPatch(state, bad)).toBeNull()
      expect(isValidGrainCellPx(bad)).toBe(false)
    }
    for (const bad of [-1, 100.01, 101, NaN, Infinity]) {
      expect(grainStrengthPercentPatch(state, bad)).toBeNull()
      expect(isValidGrainStrengthPercent(bad)).toBe(false)
    }
    for (const bad of [1, 17, 3.5, NaN]) {
      expect(grainBandsPatch(state, bad)).toBeNull()
      expect(isValidGrainBands(bad)).toBe(false)
    }
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(false)
  })

  it('cancelled grain gesture adds no history and restores committed preview', () => {
    const session = new EditorSession(createProject({
      presentation: {
        ...legacyPresentation,
        ditheredLighting: true,
        grain: { ...BALANCED_GRAIN },
      },
    }))
    const previews: Array<GrainRecord | null | undefined> = []
    let commitCalls = 0
    const controller = new LightGestureController({
      getState: () => ({
        revision: session.revision, generation: session.generation,
        isEditing: session.isEditing,
      }),
      getCommittedPresentation: () => session.committedDocument.presentation,
      onPreview: (p) => previews.push(p?.grain ?? null),
      onCommit: (patch) => {
        commitCalls += 1
        return session.apply((c) => patchProjectPresentation(c, patch))
          ? 'applied' : 'no-op'
      },
      requestFrame: () => 0,
      cancelFrame: () => undefined,
    })
    const token = controller.begin('grain-strength')!
    const patch = grainStrengthPercentPatch(
      { enabled: true, grain: { ...BALANCED_GRAIN } }, 100,
    )!
    expect(controller.stage(token, patch)).toBe(true)
    expect(controller.flushPreview(token)).toBe(true)
    expect(controller.cancel(token)).toEqual({ outcome: 'cancelled', applied: false })
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(commitCalls).toBe(0)
    expect(session.document.presentation?.grain).toEqual(BALANCED_GRAIN)
    // Preview restored to the committed (Balanced) grain on cancel.
    expect(previews.at(-1)).toEqual(BALANCED_GRAIN)
  })

  it('keyboard and sliders agree at endpoints (one patch builder per field)', () => {
    const state = { enabled: true, grain: { ...BALANCED_GRAIN } }
    // Endpoints are valid and identical whichever control produced them.
    expect(grainCellPxPatch(state, 1)?.grain).toEqual({ cellPx: 1, strength: 0.65, bands: 4 })
    expect(grainCellPxPatch(state, 6)?.grain).toEqual({ cellPx: 6, strength: 0.65, bands: 4 })
    expect(grainStrengthPercentPatch(state, 0)?.grain)
      .toEqual({ cellPx: 2, strength: 0, bands: 4 })
    expect(grainStrengthPercentPatch(state, 100)?.grain)
      .toEqual({ cellPx: 2, strength: 1, bands: 4 })
    expect(grainBandsPatch(state, 2)?.grain).toEqual({ cellPx: 2, strength: 0.65, bands: 2 })
    expect(grainBandsPatch(state, 16)?.grain).toEqual({ cellPx: 2, strength: 0.65, bands: 16 })
    for (const ok of [1, 6]) expect(isValidGrainCellPx(ok)).toBe(true)
    for (const ok of [0, 100]) expect(isValidGrainStrengthPercent(ok)).toBe(true)
    for (const ok of [2, 16]) expect(isValidGrainBands(ok)).toBe(true)
    // Percent display conversion round-trips the preset strengths.
    expect(grainStrengthToPercent(0.65)).toBe(65)
    expect(grainStrengthToPercent(0.333)).toBe(33.3)
    expect(grainStrengthFromPercent(65)).toBe(0.65)
    expect(grainStrengthFromPercent(0)).toBe(0)
    expect(grainStrengthFromPercent(100)).toBe(1)
    expect(grainStrengthFromPercent(101)).toBeNull()
    // Fractional cell sizes are allowed (design P).
    expect(grainCellPxPatch(state, 1.25)?.grain?.cellPx).toBe(1.25)
    // Editing from legacy (absent grain) starts from the Balanced base.
    expect(effectiveGrain(null)).toEqual(BALANCED_GRAIN)
    expect(grainBandsPatch(legacyState, 3)?.grain)
      .toEqual({ cellPx: 2, strength: 0.65, bands: 3 })
    expect(grainBandsPatch(legacyState, 3)?.ditheredLighting).toBe(true)
  })

  it('Cel is hard bands with no grain; Flat is unstepped; Retro differs from Legacy', () => {
    const cel = shadingLookPatch('cel', legacyState)!.grain!
    // Strength 0: shade factor is threshold-independent (no Bayer grain).
    for (const lambert of [0.1, 0.5, 0.9]) {
      const factors = [0, 0.25, 0.5, 0.99].map((t) => grainShadeFactor(lambert, t, cel))
      expect(new Set(factors).size).toBe(1)
    }
    // Flat patch carries no grain/bands at all: consumers bypass stepping
    // on the enabled flag, and the authored profile survives untouched.
    const flat = shadingLookPatch('flat', { enabled: true, grain: cel })
    expect(flat).toEqual({ ditheredLighting: false })
    expect(Object.keys(flat!)).toEqual(['ditheredLighting'])
    // Retro differs from Legacy: a grain record vs the absent legacy path.
    const retro = shadingLookPatch('retro', legacyState)!.grain!
    expect(retro).toEqual({ cellPx: 3, strength: 1, bands: 3 })
    expect(resolveGrainProfile({ grain: retro })).toEqual(retro)
    expect(resolveGrainProfile({})).toBeNull()
    expect(resolveShadingLook(true, retro)).toBe('retro')
    expect(resolveShadingLook(true, null)).toBe('legacy')
  })

  it('values survive the v23 manifest round trip (P02)', () => {
    const document = createProject({
      presentation: {
        ...legacyPresentation,
        ditheredLighting: true,
        grain: { cellPx: 2.5, strength: 0.8, bands: 5 },
      },
    })
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(23)
    expect(manifest.presentation?.grain).toEqual({ cellPx: 2.5, strength: 0.8, bands: 5 })
    // Document-level round trip preserves the resolved look + unrelated rig.
    const reopened = JSON.parse(JSON.stringify(document)) as typeof document
    expect(validateProjectDocument(reopened)).toEqual([])
    expect(reopened.presentation?.grain).toEqual({ cellPx: 2.5, strength: 0.8, bands: 5 })
    expect(resolveShadingLook(true, reopened.presentation?.grain)).toBe('custom')
    expect(reopened.presentation?.directional).toEqual(legacyPresentation.directional)
  })
})
