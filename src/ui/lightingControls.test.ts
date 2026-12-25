import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  patchProjectPresentation,
  validateProjectDocument,
  type GrainRecord,
  type PointLightRecord,
  type ProjectPresentationPatch,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createBoxMesh } from '../editor/primitives'
import {
  DITHER_AMBIENT_FLOOR,
  grainShadeFactor,
  resolveGrainProfile,
  resolveLightingRig,
} from '../viewport/ditheredLighting'
import type { TypedLightRecord } from '../editor/typedLights'
import { LAMP_PATCH_PRESET_IDS } from '../editor/lampAuthoring'
import { sunAnglesFromDirection } from './sunDirection'
import { serializeProjectManifest } from '../storage/projectManifest'
import { LightGestureController } from './lightGesture'
import {
  FALLBACK_POINT_LIGHT_PLACEMENT,
  LIGHTING_PANEL_SECTION_IDS,
  POINT_LIGHT_PLACEMENT_OFFSET,
  POINT_LIGHT_SAFE_NDC,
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
  TYPED_LAMP_PRESET_IDS,
  activeLocalTypedLampCount,
  buildTypedLampPatch,
  canAddTypedLamp,
  isValidSpotAnglePair,
  nextTypedLampControlId,
  typedLampConePreview,
  typedLampDraftKeyPrefix,
  withoutTypedLampDrafts,
  buildLocalFogConfigPatch,
  buildLocalFogVolumePatch,
  buildCinematicTonePatch,
  bakeContactAOForPart,
  buildContactAOPatch,
  contactAOBakeBadgesForPart,
  buildSeededParticleEmitterPatch,
  buildSeededParticlesConfigPatch,
  seededParticleDraftKeyPrefix,
  seededParticleFieldPlaceholder,
  withoutSeededParticleDrafts,
  localFogDraftKeyPrefix,
  withoutLocalFogDrafts,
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
  LIGHT_RIG_PRESET_IDS,
  LIGHT_RIG_PRESETS,
  lightRigPatch,
  lightRigResetPatch,
  resolveLightRig,
  type LightRigPresetId,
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
    expect(LIGHTING_PANEL_SECTION_IDS).toEqual(['shading', 'rig', 'sun', 'ambient', 'points', 'lamps'])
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

  it('placement: perspective frustum clamp scales the offset inside the safe NDC margin (z50)', () => {
    const context = {
      target: { x: 0, y: 0, z: 0 },
      boundsRadius: 10,
      projection: 'perspective' as const,
      aspect: 1.5,
      fovDegrees: 45,
      cameraDistance: 20,
    }
    const placed = pointLightPlacementFromContext(context)
    expect(placed.range).toBe(20)
    // Direction is preserved: local offset components keep the (0.35,0.5,0.5) ray.
    expect(placed.position.x / placed.position.y).toBeCloseTo(0.7, 12)
    expect(placed.position.z / placed.position.y).toBeCloseTo(1, 12)
    // Vertical constraint binds first; the projected center lands on the limit.
    const tanHalf = Math.tan((45 * Math.PI) / 360)
    const depth = context.cameraDistance - placed.position.z
    const ndcX = placed.position.x / (depth * tanHalf * context.aspect)
    const ndcY = placed.position.y / (depth * tanHalf)
    expect(ndcY).toBeCloseTo(POINT_LIGHT_SAFE_NDC, 12)
    expect(Math.abs(ndcX)).toBeLessThan(POINT_LIGHT_SAFE_NDC)
    // Legacy unscaled placement would project above the safe margin.
    const legacyY = 5 / ((20 - 5) * tanHalf)
    expect(legacyY).toBeGreaterThan(POINT_LIGHT_SAFE_NDC)
  })

  it('placement: perspective clamp respects aspect and stays in front of the camera (z50)', () => {
    const base = {
      target: { x: 0, y: 0, z: 0 },
      boundsRadius: 10,
      projection: 'perspective' as const,
      fovDegrees: 45,
      cameraDistance: 20,
    }
    const tanHalf = Math.tan((45 * Math.PI) / 360)
    // Narrow aspect: horizontal bound binds instead of vertical.
    const narrow = pointLightPlacementFromContext({ ...base, aspect: 0.4 })
    const narrowDepth = base.cameraDistance - narrow.position.z
    expect(
      narrow.position.x / (narrowDepth * tanHalf * 0.4),
    ).toBeCloseTo(POINT_LIGHT_SAFE_NDC, 12)
    expect(narrow.position.y / (narrowDepth * tanHalf)).toBeLessThan(
      POINT_LIGHT_SAFE_NDC,
    )
    // Wide aspect leaves the vertical constraint binding.
    const wide = pointLightPlacementFromContext({ ...base, aspect: 3 })
    const wideDepth = base.cameraDistance - wide.position.z
    expect(wide.position.y / (wideDepth * tanHalf)).toBeCloseTo(
      POINT_LIGHT_SAFE_NDC,
      12,
    )
    expect(wide.position.z).toBeGreaterThan(narrow.position.z)
    // Offset toward the camera never passes its 0.8×distance limit.
    const close = pointLightPlacementFromContext({
      ...base,
      aspect: 2,
      cameraDistance: 4,
      boundsRadius: 20,
    })
    expect(close.position.z).toBeLessThanOrEqual(0.8 * 4 + 1e-12)
    expect(4 - close.position.z).toBeGreaterThan(0)
  })

  it('placement: orthographic frustum clamp uses orthoHeight and aspect (z50)', () => {
    const base = {
      target: { x: 0, y: 0, z: 0 },
      boundsRadius: 10,
      projection: 'orthographic' as const,
      orthoHeight: 40,
      aspect: 2,
    }
    // Inside the safe margin already: unchanged legacy direction and scale.
    expect(pointLightPlacementFromContext(base)).toEqual({
      position: {
        x: POINT_LIGHT_PLACEMENT_OFFSET.x * 10,
        y: POINT_LIGHT_PLACEMENT_OFFSET.y * 10,
        z: POINT_LIGHT_PLACEMENT_OFFSET.z * 10,
      },
      range: 20,
    })
    const halfHeight = base.orthoHeight / 2
    // Vertical bound binds (y offset 20 on a 20-unit half-height).
    const tall = pointLightPlacementFromContext({ ...base, boundsRadius: 40 })
    expect(tall.position.y / halfHeight).toBeCloseTo(
      POINT_LIGHT_SAFE_NDC,
      12,
    )
    expect(
      Math.abs(tall.position.x / (halfHeight * base.aspect)),
    ).toBeLessThan(POINT_LIGHT_SAFE_NDC)
    // Narrow aspect: horizontal bound binds first.
    const narrow = pointLightPlacementFromContext({
      ...base,
      boundsRadius: 40,
      aspect: 0.5,
    })
    expect(
      Math.abs(narrow.position.x / (halfHeight * 0.5)),
    ).toBeCloseTo(POINT_LIGHT_SAFE_NDC, 12)
    expect(narrow.position.y / halfHeight).toBeLessThan(
      POINT_LIGHT_SAFE_NDC,
    )
    expect(narrow.position.x).toBeCloseTo(
      POINT_LIGHT_SAFE_NDC * halfHeight * 0.5,
      12,
    )
  })

  it('placement: invalid projection metadata falls back deterministically (z50)', () => {
    const fallback = FALLBACK_POINT_LIGHT_PLACEMENT
    const base = {
      target: { x: 0, y: 0, z: 0 },
      boundsRadius: 10,
    }
    for (const context of [
      { ...base, projection: 'perspective' as const },
      { ...base, projection: 'perspective' as const, aspect: 0, fovDegrees: 45, cameraDistance: 20 },
      { ...base, projection: 'perspective' as const, aspect: NaN, fovDegrees: 45, cameraDistance: 20 },
      { ...base, projection: 'perspective' as const, aspect: 1, fovDegrees: 0, cameraDistance: 20 },
      { ...base, projection: 'perspective' as const, aspect: 1, fovDegrees: 180, cameraDistance: 20 },
      { ...base, projection: 'perspective' as const, aspect: 1, fovDegrees: Infinity, cameraDistance: 20 },
      { ...base, projection: 'perspective' as const, aspect: 1, fovDegrees: 45, cameraDistance: 0 },
      { ...base, projection: 'perspective' as const, aspect: 1, fovDegrees: 45, cameraDistance: -2 },
      { ...base, projection: 'perspective' as const, aspect: 1, fovDegrees: 45, cameraDistance: NaN },
      { ...base, projection: 'orthographic' as const, aspect: 1 },
      { ...base, projection: 'orthographic' as const, aspect: 1, orthoHeight: 0 },
      { ...base, projection: 'orthographic' as const, aspect: 1, orthoHeight: NaN },
      { ...base, projection: 'orthographic' as const, aspect: 0, orthoHeight: 10 },
      { ...base, projection: 'isometric' as unknown as 'perspective', aspect: 1 },
    ]) {
      expect(pointLightPlacementFromContext(context)).toEqual(fallback)
    }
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

describe('light rig presets (L06)', () => {
  const customGrain: GrainRecord = { cellPx: 2.5, strength: 0.8, bands: 5 }
  const eightPoints: PointLightRecord[] = Array.from({ length: 8 }, (_, i) => ({
    id: `point-${i + 1}`,
    color: [255, 180, 90] as [number, number, number],
    position: { x: i, y: 1, z: 0 },
    intensity: 2 + i,
    range: 6,
  }))
  /** Custom scene of the failing case: 8 points, edited shading, camera
   *  lock, glow and an authored background. */
  const customScenePresentation = () => ({
    background: [12, 34, 56] as [number, number, number],
    ditheredLighting: true,
    grain: { ...customGrain },
    directionSpace: 'camera' as const,
    glow: true,
    ambient: { color: [255, 180, 90] as [number, number, number], intensity: 0.4 },
    directional: {
      color: [200, 210, 255] as [number, number, number], intensity: 2.5,
      direction: { x: -1, y: 2, z: 3 },
    },
    pointLights: eightPoints.map((l) => ({ ...l, color: [...l.color] as [number, number, number], position: { ...l.position } })),
  })

  const expectedRig: Record<LightRigPresetId, {
    azimuth: number; elevation: number
    keyColor: [number, number, number]; keyIntensity: number
    ambientColor: [number, number, number]; ambientIntensity: number
  }> = {
    studio: { azimuth: 35, elevation: 45, keyColor: [255, 244, 230], keyIntensity: 0.9, ambientColor: [218, 232, 255], ambientIntensity: 0.24 },
    'deep-space': { azimuth: -65, elevation: 24, keyColor: [228, 238, 255], keyIntensity: 1.15, ambientColor: [119, 155, 204], ambientIntensity: 0.08 },
    'rim-light': { azimuth: 150, elevation: 20, keyColor: [191, 232, 255], keyIntensity: 1.25, ambientColor: [216, 223, 255], ambientIntensity: 0.14 },
    retro: { azimuth: 45, elevation: 55, keyColor: [255, 224, 181], keyIntensity: 1, ambientColor: [147, 134, 178], ambientIntensity: 0.16 },
    overcast: { azimuth: 0, elevation: 75, keyColor: [232, 240, 255], keyIntensity: 0.55, ambientColor: [232, 240, 255], ambientIntensity: 0.45 },
  }

  function rigState(document: ReturnType<typeof createProject>) {
    return {
      ...resolveLightingControlValues(document.presentation),
      directionSpace:
        document.presentation?.directionSpace === 'camera' ? 'camera' as const : 'world' as const,
    }
  }

  function applyPatch(
    session: EditorSession,
    patch: ProjectPresentationPatch | null,
  ): boolean {
    if (patch === null) return false
    return session.apply((current) => patchProjectPresentation(current, patch))
  }

  it('concrete rig table: valid nonzero directions and legal colors', () => {
    expect(LIGHT_RIG_PRESET_IDS).toEqual(['studio', 'deep-space', 'rim-light', 'retro', 'overcast'])
    for (const id of LIGHT_RIG_PRESET_IDS) {
      const preset = LIGHT_RIG_PRESETS[id]
      const expected = expectedRig[id]
      expect(preset.azimuthDegrees).toBe(expected.azimuth)
      expect(preset.elevationDegrees).toBe(expected.elevation)
      expect(preset.directional.color).toEqual(expected.keyColor)
      expect(preset.directional.intensity).toBe(expected.keyIntensity)
      expect(preset.ambient.color).toEqual(expected.ambientColor)
      expect(preset.ambient.intensity).toBe(expected.ambientIntensity)
      const { x, y, z } = preset.directional.direction
      expect([x, y, z].every(Number.isFinite)).toBe(true)
      expect(Math.hypot(x, y, z)).toBeCloseTo(1, 12)
      const angles = sunAnglesFromDirection(preset.directional.direction)!
      expect(angles.azimuthDegrees).toBeCloseTo(expected.azimuth, 6)
      expect(angles.elevationDegrees).toBeCloseTo(expected.elevation, 6)
      for (const color of [preset.directional.color, preset.ambient.color]) {
        expect(color.every((c) => Number.isSafeInteger(c) && c >= 0 && c <= 255)).toBe(true)
      }
      expect(preset.directional.intensity).toBeGreaterThan(0)
      expect(preset.ambient.intensity).toBeGreaterThan(0)
    }
  })

  it('failing case: preset on custom scene changes only sun/space/ambient', () => {
    for (const id of LIGHT_RIG_PRESET_IDS) {
      const base = customScenePresentation()
      const document = createProject({ presentation: base })
      const patch = lightRigPatch(id)!
      // Exactly the documented fields — no grain/glow/points/background keys.
      expect(Object.keys(patch).sort()).toEqual(['ambient', 'directionSpace', 'directional'])
      expect(patch.directionSpace).toBe('world')
      const next = patchProjectPresentation(document, patch)
      const presentation = next.presentation!
      const expected = expectedRig[id]
      expect(presentation.directional?.color).toEqual(expected.keyColor)
      expect(presentation.directional?.intensity).toBe(expected.keyIntensity)
      expect(presentation.ambient).toEqual({
        color: expected.ambientColor, intensity: expected.ambientIntensity,
      })
      // World space: camera lock cleared (canonical absent), valid doc.
      expect(presentation.directionSpace).toBeUndefined()
      expect(validateProjectDocument(next)).toEqual([])
      // Everything else byte-intact: 8 points, edited shading, glow, background.
      expect(presentation.pointLights).toEqual(base.pointLights)
      expect(presentation.grain).toEqual(customGrain)
      expect(presentation.ditheredLighting).toBe(true)
      expect(presentation.glow).toBe(true)
      expect(presentation.background).toEqual([12, 34, 56])
      // Selected preset is computed from the resulting values.
      expect(resolveLightRig(rigState(next))).toBe(id)
      // The source document was not mutated by building/applying the patch.
      expect(document.presentation?.directionSpace).toBe('camera')
      expect(document.presentation?.grain).toEqual(customGrain)
    }
  })

  it('pure fresh patch builders: mutating a patch never corrupts the table', () => {
    const first = lightRigPatch('rim-light')!
    const second = lightRigPatch('rim-light')!
    expect(first).toEqual(second)
    expect(first.directional).not.toBe(second.directional)
    expect(first.directional!.color).not.toBe(second.directional!.color)
    expect(first.directional!.direction).not.toBe(second.directional!.direction)
    expect(first.ambient).not.toBe(second.ambient)
    ;(first.directional!.color as [number, number, number])[0] = 0
    first.directional!.direction.x = 99
    ;(first.ambient!.color as [number, number, number])[0] = 0
    first.ambient!.intensity = 99
    const fresh = lightRigPatch('rim-light')!
    expect(fresh.directional!.color).toEqual(expectedRig['rim-light'].keyColor)
    expect(fresh.directional!.direction.x).not.toBe(99)
    expect(fresh.ambient!.color).toEqual(expectedRig['rim-light'].ambientColor)
    expect(LIGHT_RIG_PRESETS['rim-light'].directional.color[0]).toBe(191)
    expect(fresh).toEqual(second)
  })

  it('light Retro is distinct from shading Retro', () => {
    const lightRetro = lightRigPatch('retro')!
    expect(Object.keys(lightRetro).sort()).toEqual(['ambient', 'directionSpace', 'directional'])
    const shadingRetro = shadingLookPatch('retro', { enabled: true, grain: null })!
    expect(Object.keys(shadingRetro).sort()).toEqual(['ditheredLighting', 'grain'])
    // Applying light Retro preserves the edited (custom) grain.
    const lit = patchProjectPresentation(
      createProject({ presentation: customScenePresentation() }), lightRetro,
    )
    expect(lit.presentation?.grain).toEqual(customGrain)
    expect(resolveLightRig(rigState(lit))).toBe('retro')
    expect(resolveShadingLook(true, lit.presentation?.grain)).toBe('custom')
    // Applying shading Retro preserves the Studio light rig untouched.
    const shaded = patchProjectPresentation(lit, lightRigPatch('studio')!)
    expect(resolveLightRig(rigState(shaded))).toBe('studio')
    const retroShaded = patchProjectPresentation(shaded, shadingRetro)
    expect(retroShaded.presentation?.directional).toEqual(shaded.presentation?.directional)
    expect(retroShaded.presentation?.ambient).toEqual(shaded.presentation?.ambient)
    expect(resolveShadingLook(true, retroShaded.presentation?.grain)).toBe('retro')
    expect(resolveLightRig(rigState(retroShaded))).toBe('studio')
  })

  it('edits mark Custom; point/grain edits leave the rig preset intact', () => {
    const rimDocument = patchProjectPresentation(
      createProject({ presentation: customScenePresentation() }),
      lightRigPatch('rim-light')!,
    )
    const rimState = rigState(rimDocument)
    expect(resolveLightRig(rimState)).toBe('rim-light')
    // Manual sun intensity edit diverges to Custom.
    const editedKey = patchProjectPresentation(rimDocument, directionalLightPatch({
      ...rimDocument.presentation!.directional!, intensity: 2,
    }))
    expect(resolveLightRig(rigState(editedKey))).toBe('custom')
    // Manual ambient edit diverges to Custom.
    const editedAmbient = patchProjectPresentation(rimDocument, ambientLightPatch({
      color: [1, 2, 3], intensity: 0.9,
    }))
    expect(resolveLightRig(rigState(editedAmbient))).toBe('custom')
    // Manual direction edit diverges to Custom.
    const editedDir = patchProjectPresentation(rimDocument, directionalLightPatch({
      ...rimDocument.presentation!.directional!,
      direction: { x: 0, y: 1, z: 0 },
    }))
    expect(resolveLightRig(rigState(editedDir))).toBe('custom')
    // Same numerics under a camera lock are not the (world) preset.
    expect(resolveLightRig({ ...rimState, directionSpace: 'camera' as const })).toBe('custom')
    // Point edits never touch the rig selection.
    const editedPoint = patchProjectPresentation(rimDocument, updatePointLightPatch(
      rimDocument.presentation!.pointLights!, 'point-1', { intensity: 9 },
    ))
    expect(resolveLightRig(rigState(editedPoint))).toBe('rim-light')
    // Grain edits never touch the rig selection.
    const editedGrain = patchProjectPresentation(rimDocument, grainCellPxPatch(
      { enabled: true, grain: rimDocument.presentation!.grain }, 4,
    )!)
    expect(resolveLightRig(rigState(editedGrain))).toBe('rim-light')
    // Legacy untouched values match no preset.
    expect(resolveLightRig({
      ...resolveLightingControlValues(undefined), directionSpace: 'world' as const,
    })).toBe('custom')
  })

  it('demo: five rigs at fixed grain, edit Rim manually, undo to preset, save/reload', () => {
    const session = new EditorSession(createProject({
      presentation: customScenePresentation(),
    }))
    const seenDirectionals: string[] = []
    for (const id of LIGHT_RIG_PRESET_IDS) {
      const before = session.revision
      expect(applyPatch(session, lightRigPatch(id, rigState(session.document)))).toBe(true)
      // One history entry per selection.
      expect(session.revision).toBe(before + 1)
      const presentation = session.document.presentation!
      expect(resolveLightRig(rigState(session.document))).toBe(id)
      // Fixed grain + untouched points/glow/background across all five.
      expect(presentation.grain).toEqual(customGrain)
      expect(presentation.pointLights).toEqual(customScenePresentation().pointLights)
      expect(presentation.glow).toBe(true)
      expect(presentation.background).toEqual([12, 34, 56])
      seenDirectionals.push(JSON.stringify(presentation.directional))
    }
    expect(new Set(seenDirectionals).size).toBe(5)

    // Re-apply Rim (one entry), edit it manually, undo back to the preset.
    expect(applyPatch(session, lightRigPatch('rim-light', rigState(session.document)))).toBe(true)
    expect(resolveLightRig(rigState(session.document))).toBe('rim-light')
    const rimValues = resolveLightingControlValues(session.document.presentation)
    expect(applyPatch(session, directionalLightPatch({
      ...rimValues.directional, intensity: 2,
    }))).toBe(true)
    expect(resolveLightRig(rigState(session.document))).toBe('custom')
    expect(session.undo()).toBe(true)
    expect(resolveLightRig(rigState(session.document))).toBe('rim-light')
    expect(session.document.presentation?.directional?.intensity).toBe(1.25)
    // Redo restores the manual edit; undo returns to Rim again.
    expect(session.redo()).toBe(true)
    expect(resolveLightRig(rigState(session.document))).toBe('custom')
    expect(session.undo()).toBe(true)
    expect(resolveLightRig(rigState(session.document))).toBe('rim-light')

    // Same preset again: null patch, no history.
    const revision = session.revision
    expect(lightRigPatch('rim-light', rigState(session.document))).toBeNull()
    expect(applyPatch(session, lightRigPatch('rim-light', rigState(session.document)))).toBe(false)
    expect(session.revision).toBe(revision)

    // Save/reload: v23 manifest + document round trip restore the rig.
    const manifest = serializeProjectManifest(session.document)
    expect(manifest.formatVersion).toBe(23)
    expect(manifest.presentation?.directional?.intensity).toBe(1.25)
    expect(manifest.presentation?.ambient).toEqual({
      color: expectedRig['rim-light'].ambientColor, intensity: 0.14,
    })
    expect(manifest.presentation?.directionSpace).toBeUndefined()
    expect(manifest.presentation?.pointLights).toHaveLength(8)
    expect(manifest.presentation?.grain).toEqual(customGrain)
    const reopened = JSON.parse(JSON.stringify(session.document)) as typeof session.document
    expect(validateProjectDocument(reopened)).toEqual([])
    expect(resolveLightRig(rigState(reopened))).toBe('rim-light')
    expect(reopened.presentation?.pointLights).toEqual(customScenePresentation().pointLights)
  })

  it('reset clears only sun/ambient/space and returns the ambient floor', () => {
    const rigged = patchProjectPresentation(
      createProject({ presentation: customScenePresentation() }),
      lightRigPatch('studio')!,
    )
    const patch = lightRigResetPatch(rigState(rigged))!
    expect(Object.keys(patch).sort()).toEqual(['ambient', 'directionSpace', 'directional'])
    expect(patch).toEqual({ directional: null, ambient: null, directionSpace: null })
    const session = new EditorSession(rigged)
    const before = session.revision
    expect(applyPatch(session, patch)).toBe(true)
    expect(session.revision).toBe(before + 1)
    const presentation = session.document.presentation!
    expect(presentation.directional).toBeUndefined()
    expect(presentation.ambient).toBeUndefined()
    expect(presentation.directionSpace).toBeUndefined()
    // Legacy defaults restored; the ambient floor (0.24) applies again.
    const values = resolveLightingControlValues(presentation)
    expect(values.directional).toEqual({
      color: [255, 255, 255], intensity: 1,
      direction: { x: 6, y: 10, z: 8 }, customized: false,
    })
    expect(values.ambient).toEqual({
      color: [255, 255, 255], intensity: 0, customized: false,
    })
    expect(resolveLightingRig(presentation).ambientFloor).toBe(DITHER_AMBIENT_FLOOR)
    // Points, grain, glow and background survive the reset.
    expect(presentation.pointLights).toEqual(customScenePresentation().pointLights)
    expect(presentation.grain).toEqual(customGrain)
    expect(presentation.glow).toBe(true)
    expect(presentation.background).toEqual([12, 34, 56])
    expect(validateProjectDocument(session.document)).toEqual([])
    // One undo restores the rig (including its authored ambient floor 0).
    expect(session.undo()).toBe(true)
    expect(resolveLightRig(rigState(session.document))).toBe('studio')
    expect(resolveLightingRig(session.document.presentation).ambientFloor).toBe(0)

    // Already-legacy state: nothing to reset, no history.
    expect(lightRigResetPatch({
      ...resolveLightingControlValues(undefined), directionSpace: 'world' as const,
    })).toBeNull()
    // Ambient-only authored state still resets.
    const ambientOnly = {
      ...resolveLightingControlValues({ ambient: { color: [1, 2, 3], intensity: 0.5 } }),
      directionSpace: 'world' as const,
    }
    expect(lightRigResetPatch(ambientOnly)).toEqual({
      directional: null, ambient: null, directionSpace: null,
    })
    // Camera-locked state resets its space too.
    expect(lightRigResetPatch({
      ...resolveLightingControlValues(customScenePresentation()),
      directionSpace: 'camera' as const,
    })).toEqual({ directional: null, ambient: null, directionSpace: null })
  })
})

describe('typed lamp controls (R04)', () => {
  const spot: TypedLightRecord = {
    id: 'lamp-search',
    kind: 'spot',
    parentNodeId: null,
    position: { x: 0, y: 1, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    enabled: true,
    intensity: 3,
    color: [255, 214, 160],
    range: 12,
    innerAngleDegrees: 12,
    outerAngleDegrees: 30,
  }
  const point: TypedLightRecord = {
    ...spot,
    id: 'lamp-point',
    kind: 'point',
    range: 6,
  } as TypedLightRecord
  const directional: TypedLightRecord = {
    id: 'lamp-sun',
    kind: 'directional',
    parentNodeId: null,
    position: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    enabled: true,
    intensity: 1,
    color: [255, 255, 255],
  }

  it('preset ids stay pinned to the lampAuthoring table (single source)', () => {
    expect([...TYPED_LAMP_PRESET_IDS]).toEqual([...LAMP_PATCH_PRESET_IDS])
  })

  it('builds valid patches and rejects kind/domain violations with null', () => {
    expect(buildTypedLampPatch(spot, { intensity: 5, color: [1, 2, 3] })).toEqual({
      intensity: 5,
      color: [1, 2, 3],
    })
    expect(buildTypedLampPatch(spot, { outerAngleDegrees: 10 })).toBeNull()
    expect(buildTypedLampPatch(spot, { innerAngleDegrees: 40 })).toBeNull()
    expect(buildTypedLampPatch(spot, { innerAngleDegrees: 20 })).toEqual({
      innerAngleDegrees: 20,
    })
    expect(buildTypedLampPatch(point, { outerAngleDegrees: 20 })).toBeNull()
    expect(buildTypedLampPatch(directional, { range: 4 })).toBeNull()
    expect(buildTypedLampPatch(spot, { intensity: -1 })).toBeNull()
    expect(buildTypedLampPatch(spot, { range: 0 })).toBeNull()
    expect(buildTypedLampPatch(spot, { shadowWeight: 2 })).toBeNull()
    expect(buildTypedLampPatch(spot, { preset: 'searchlight' })).toEqual({
      preset: 'searchlight',
    })
    expect(buildTypedLampPatch(spot, { preset: 'nope' })).toBeNull()
    expect(isValidSpotAnglePair(0, 0)).toBe(true)
    expect(isValidSpotAnglePair(10, 89.9)).toBe(true)
    expect(isValidSpotAnglePair(0, 90)).toBe(false)
  })

  it('counts slots and draft keys like the legacy points', () => {
    expect(activeLocalTypedLampCount([spot, point, directional])).toBe(2)
    expect(canAddTypedLamp([spot], 6, 'spot')).toBe(true)
    expect(canAddTypedLamp([spot], 7, 'spot')).toBe(false)
    expect(canAddTypedLamp([spot], 8, 'directional')).toBe(true)
    expect(nextTypedLampControlId([spot], 'spot')).toBe('spot-1')
    expect(nextTypedLampControlId([{ id: 'spot-1' }], 'spot')).toBe('spot-2')
    expect(typedLampDraftKeyPrefix('lamp-search')).toBe('lamp-lamp-search-')
    expect(
      withoutTypedLampDrafts(
        { 'lamp-lamp-search-intensity': 'x', other: 'y' },
        'lamp-search',
      ),
    ).toEqual({ other: 'y' })
  })

describe('local fog volume controls (R07 authoring, 3.21)', () => {
  const config = {
    enabled: true,
    volumes: [
      {
        id: 'bank-1',
        kind: 'box' as const,
        density: 0.1,
        softness: 0.3,
        center: { x: 0, y: 1, z: 0 },
        halfExtents: { x: 2, y: 1, z: 2 },
      },
      {
        id: 'shaft-1',
        kind: 'cone' as const,
        density: 0.05,
        lightId: 'spot-1',
      },
    ],
  }

  it('builds whole-config patches for volume field changes without mutating input', () => {
    const patch = buildLocalFogVolumePatch(config, 'bank-1', {
      density: 0.4,
      softness: 0.9,
      enabled: false,
    })
    expect(patch?.localFogVolumes?.volumes?.[0]).toEqual(
      expect.objectContaining({ id: 'bank-1', density: 0.4, softness: 0.9, enabled: false }),
    )
    expect(patch?.localFogVolumes?.volumes?.[1]?.density).toBe(0.05)
    expect(config.volumes[0].density).toBe(0.1)
    expect(
      buildLocalFogVolumePatch(config, 'shaft-1', { range: 9 })
        ?.localFogVolumes?.volumes?.[1]?.range,
    ).toBe(9)
  })

  it('rejects invalid changes, unknown volumes and absent configs', () => {
    expect(buildLocalFogVolumePatch(config, 'bank-1', { density: 5 })).toBeNull()
    expect(buildLocalFogVolumePatch(config, 'bank-1', { density: -0.1 })).toBeNull()
    expect(buildLocalFogVolumePatch(config, 'bank-1', { density: Number.NaN })).toBeNull()
    expect(buildLocalFogVolumePatch(config, 'bank-1', { softness: 1.5 })).toBeNull()
    expect(buildLocalFogVolumePatch(config, 'bank-1', { range: 0 })).toBeNull()
    expect(buildLocalFogVolumePatch(config, 'ghost', { density: 0.2 })).toBeNull()
    expect(buildLocalFogVolumePatch(null, 'bank-1', { density: 0.2 })).toBeNull()
    expect(buildLocalFogVolumePatch(undefined, 'bank-1', { density: 0.2 })).toBeNull()
  })

  it('builds config enabled patches and draft helpers', () => {
    expect(
      buildLocalFogConfigPatch(config, { enabled: false })?.localFogVolumes?.enabled,
    ).toBe(false)
    expect(config.enabled).toBe(true)
    expect(buildLocalFogConfigPatch(null, { enabled: false })).toBeNull()
    expect(localFogDraftKeyPrefix('bank-1')).toBe('local-fog-bank-1-')
    expect(
      withoutLocalFogDrafts(
        { 'local-fog-bank-1-density': 'x', other: 'y' },
        'bank-1',
      ),
    ).toEqual({ other: 'y' })
  })
})

describe('cinematic tone controls (R05 authoring, 3.14)', () => {
  const record = {
    enabled: true,
    blackPoint: 0.05,
    exposure: 1.2,
    bands: 8,
    anchor: 'rest' as const,
  }

  it('builds whole-record patches without mutating the input record', () => {
    const patch = buildCinematicTonePatch(record, {
      exposure: 2.5,
      bands: 16,
      anchor: 'screen',
      localCoupling: 'legacy',
    })
    expect(patch?.cinematicTone).toEqual({
      enabled: true,
      blackPoint: 0.05,
      exposure: 2.5,
      bands: 16,
      anchor: 'screen',
      localCoupling: 'legacy',
    })
    expect(record.exposure).toBe(1.2)
    expect(record.bands).toBe(8)
  })

  it('creates the record from an absent base (first panel edit)', () => {
    expect(buildCinematicTonePatch(null, { exposure: 2 })?.cinematicTone).toEqual(
      { exposure: 2 },
    )
    expect(
      buildCinematicTonePatch(undefined, { enabled: false })?.cinematicTone,
    ).toEqual({ enabled: false })
  })

  it('rejects every out-of-domain field', () => {
    expect(buildCinematicTonePatch(record, { blackPoint: 1 })).toBeNull()
    expect(buildCinematicTonePatch(record, { blackPoint: 0.999 })).not.toBeNull()
    expect(buildCinematicTonePatch(record, { shadowFloor: -0.1 })).toBeNull()
    expect(buildCinematicTonePatch(record, { exposure: 33 })).toBeNull()
    expect(buildCinematicTonePatch(record, { exposure: Number.NaN })).toBeNull()
    expect(buildCinematicTonePatch(record, { shoulder: 1.01 })).toBeNull()
    expect(buildCinematicTonePatch(record, { bands: 2.5 })).toBeNull()
    expect(buildCinematicTonePatch(record, { bands: 33 })).toBeNull()
    expect(buildCinematicTonePatch(record, { strength: -1 })).toBeNull()
    expect(buildCinematicTonePatch(record, { cellPx: 17 })).toBeNull()
    expect(buildCinematicTonePatch(record, { restCellSize: 0 })).toBeNull()
    expect(buildCinematicTonePatch(record, { restCellSize: 11 })).toBeNull()
    expect(
      buildCinematicTonePatch(record, { anchor: 'world' as never }),
    ).toBeNull()
    expect(
      buildCinematicTonePatch(record, { localCoupling: 'on' as never }),
    ).toBeNull()
    expect(
      buildCinematicTonePatch(record, { enabled: 'yes' as never }),
    ).toBeNull()
  })
})

describe('seeded particle controls (R10 authoring, 3.24)', () => {
  const config = {
    enabled: true,
    maxLiveParticles: 512,
    emitters: [
      {
        id: 'dust-1',
        preset: 'dust' as const,
        spawnRate: 24,
        lifetimeSeconds: 6,
      },
      { id: 'jet-1', preset: 'exhaust' as const, parentId: null },
    ],
  }

  it('builds whole-config emitter patches without mutating the input', () => {
    const patch = buildSeededParticleEmitterPatch(config, 'dust-1', {
      enabled: false,
      spawnRate: 10,
      lifetimeSeconds: 2,
      drag: 0.5,
      peakAlpha: 0.2,
      startSize: 0.05,
      endSize: 0.1,
      preset: 'haze',
    })
    expect(patch?.seededParticles?.emitters?.[0]).toEqual({
      id: 'dust-1',
      preset: 'haze',
      spawnRate: 10,
      lifetimeSeconds: 2,
      drag: 0.5,
      peakAlpha: 0.2,
      startSize: 0.05,
      endSize: 0.1,
      enabled: false,
    })
    // Sibling emitter and input config untouched.
    expect(patch?.seededParticles?.emitters?.[1]).toEqual(config.emitters[1])
    expect(config.emitters[0].spawnRate).toBe(24)
    expect(config.emitters[0].preset).toBe('dust')
  })

  it('builds config patches and rejects absent config/emitter', () => {
    const patch = buildSeededParticlesConfigPatch(config, { enabled: false })
    expect(patch?.seededParticles?.enabled).toBe(false)
    expect(config.enabled).toBe(true)
    expect(buildSeededParticlesConfigPatch(null, { enabled: false })).toBeNull()
    expect(
      buildSeededParticleEmitterPatch(null, 'dust-1', { spawnRate: 1 }),
    ).toBeNull()
    expect(
      buildSeededParticleEmitterPatch(config, 'ghost', { spawnRate: 1 }),
    ).toBeNull()
    expect(
      buildSeededParticleEmitterPatch({ enabled: true }, 'dust-1', {
        spawnRate: 1,
      }),
    ).toBeNull()
  })

  it('rejects every out-of-domain emitter field', () => {
    const build = (changes: Parameters<typeof buildSeededParticleEmitterPatch>[2]) =>
      buildSeededParticleEmitterPatch(config, 'dust-1', changes)
    expect(build({ enabled: 'yes' as never })).toBeNull()
    expect(build({ preset: 'smoke' as never })).toBeNull()
    expect(build({ preset: 'dust' })).not.toBeNull()
    expect(build({ spawnRate: 257 })).toBeNull()
    expect(build({ spawnRate: 256 })).not.toBeNull()
    expect(build({ spawnRate: Number.NaN })).toBeNull()
    expect(build({ lifetimeSeconds: 31 })).toBeNull()
    expect(build({ drag: 21 })).toBeNull()
    expect(build({ peakAlpha: 1.01 })).toBeNull()
    expect(build({ startSize: 0 })).toBeNull()
    expect(build({ endSize: 101 })).toBeNull()
    expect(build({ endSize: 100 })).not.toBeNull()
  })

  it('resolves placeholders from the named preset, else custom defaults', () => {
    expect(
      seededParticleFieldPlaceholder(config.emitters[0], 'spawnRate'),
    ).toBe('24')
    expect(
      seededParticleFieldPlaceholder(config.emitters[1], 'lifetimeSeconds'),
    ).toBe('1.2')
    expect(
      seededParticleFieldPlaceholder({ id: 'x' }, 'spawnRate'),
    ).toBe('10')
    expect(seededParticleDraftKeyPrefix('dust-1')).toBe('seeded-particle-dust-1-')
    expect(
      withoutSeededParticleDrafts(
        { 'seeded-particle-dust-1-rate': 'x', other: 'y' },
        'dust-1',
      ),
    ).toEqual({ other: 'y' })
  })
})

describe('contact-AO authoring + derived bake badges (R09, 3.27)', () => {
  it('builds whole-record patches with domain checks and one-undo session apply', () => {
    expect(buildContactAOPatch(null, { radiusMeters: 0.4, bakeEnabled: true })).toEqual({
      contactAO: { radiusMeters: 0.4, bakeEnabled: true },
    })
    expect(buildContactAOPatch({ radiusMeters: 0.4 }, { directionCount: 8 })).toEqual({
      contactAO: { radiusMeters: 0.4, directionCount: 8 },
    })
    expect(buildContactAOPatch(null, { radiusMeters: 0 })).toBeNull()
    expect(buildContactAOPatch(null, { directionCount: 3 })).toBeNull()
    expect(buildContactAOPatch({ enabled: true }, { enabled: false })).toEqual({
      contactAO: { enabled: false },
    })
  })

  it('computes version-key/static-only badges and refuses animated bake', () => {
    const rigid = createProject({
      id: 'contact-ao-bake',
      name: 'Contact AO bake',
      parts: [createPart({ id: 'box', name: 'Box', mesh: createBoxMesh({ idPrefix: 'box' }) })],
    })
    const badges = contactAOBakeBadgesForPart(rigid, 'box')!
    expect(badges.versionKey).toMatch(/hash:/)
    expect(badges.staticOnly).toBe(true)
    expect(badges.vertexCount).toBe(8)
    const baked = bakeContactAOForPart(rigid, 'box', { radiusMeters: 0.5, creviceStrength: 0.8 })!
    expect(baked.validity.valid).toBe(true)
    expect(baked.bake.factors.length).toBe(8)
    expect(contactAOBakeBadgesForPart(rigid, 'missing')).toBeNull()

    const animated = {
      ...rigid,
      clips: [{
        id: 'clip', name: 'Clip', endFrame: 24, loop: false,
        tracks: [{ nodeId: 'box', keys: [
          { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
          { frame: 24, position: { x: 1, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
        ] }],
      }],
    }
    const animatedBadges = contactAOBakeBadgesForPart(animated, 'box')!
    expect(animatedBadges.staticOnly).toBe(false)
    expect(animatedBadges.diagnostics).toContain('vertex-occlusion-bake-static-only-animated')
    expect(bakeContactAOForPart(animated, 'box', {})!.validity.valid).toBe(false)
  })
})

describe('typed lamp cone preview (R04)', () => {
  it('previews authored cone radii for spots only', () => {
    const cone = typedLampConePreview(spot)!
    expect(cone.range).toBe(12)
    expect(cone.radiusAtRange).toBeCloseTo(Math.tan((30 * Math.PI) / 180) * 12, 12)
    expect(cone.innerRadiusAtRange).toBeCloseTo(Math.tan((12 * Math.PI) / 180) * 12, 12)
    expect(typedLampConePreview(point)).toBeNull()
    expect(typedLampConePreview(directional)).toBeNull()
  })
})
})
