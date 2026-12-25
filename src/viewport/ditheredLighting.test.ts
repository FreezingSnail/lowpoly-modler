import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  BAYER_4X4,
  DITHER_AMBIENT_FLOOR,
  DITHER_BAND_COUNT,
  DITHERED_LIGHTING_SHADER_MARKER,
  SOLID_DITHER_CELLS_PER_UNIT,
  bayer4x4Threshold,
  createDitheredLightingMaterial,
  createDitheredLightingState,
  resolveLightingRig,
  resolveViewLightDirection,
  applyGlowPass,
  resolveGlowEnabled,
  ditherAxisScales,
  quantizeShadeBand,
  shadeFactorForBand,
  pointLightDiffuseTerm,
  solidDitherCell,
  textureDitherCell,
  GRAIN_FRAME_DEPTH_EPSILON,
  GRAIN_OCTAVE_MAX_EXPONENT,
  GRAIN_OCTAVE_MIN_EXPONENT,
  GRAIN_REST_CELLS_PER_UNIT,
  GRAIN_REST_SPACING,
  createRestTransformUniforms,
  grainCellShadeFactor,
  grainFadeWeight,
  grainFootprintWorldPerPixel,
  grainFrameUnitsPerPixel,
  grainLevelShadeFactor,
  grainOctaveForTarget,
  grainPixelsPerCell,
  grainShadeFactor,
  quantizeGrainBand,
  resolveGrainFrame,
  resolveGrainOctave,
  resolveGrainProfile,
  restGrainCell,
  restGrainCellFromLocal,
  restTransformNormalMatrix,
  setRestTransformUniforms,
  transformToRestNormal,
  transformToRestPosition,
} from './ditheredLighting'
import {
  CONTACT_AO_SHADER_MARKER,
  contactAOShaderBudget,
} from './contactAO'
import { ditheredLightingContactAOUniformVectors } from './ditheredLighting'
import { createPart, createProject } from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { DocumentScene } from './sceneObjects'
import {
  ORDERED_FOG_SHADER_MARKER,
  ORDERED_FOG_UNBOUNDED_FAR,
  RETRO_ORDERED_FOG_PRESET,
} from './orderedFog'

describe('resolved lighting rig (M08)', () => {
  it('legacy defaults resolve to the fixed rig', () => {
    const rig = resolveLightingRig(undefined)
    expect(rig.ambientIntensity).toBe(0)
    expect(rig.directionalIntensity).toBe(1)
    expect(rig.ambientFloor).toBe(DITHER_AMBIENT_FLOOR)
    expect(rig.directionalColor).toEqual([1, 1, 1])
    expect(rig.ambientColor).toEqual([1, 1, 1])
    const len = Math.hypot(...rig.lightDirection)
    expect(len).toBeCloseTo(1, 12)
    expect(rig.lightDirection[0]).toBeGreaterThan(0)
  })

  it('custom ambient/directional resolve normalized with linear colours', () => {
    const rig = resolveLightingRig({
      ambient: { color: [255, 128, 0], intensity: 0.5 },
      directional: { color: [0, 128, 255], intensity: 2, direction: { x: 2, y: 0, z: 0 } },
    })
    expect(rig.lightDirection).toEqual([1, 0, 0])
    expect(rig.directionalIntensity).toBe(2)
    expect(rig.ambientIntensity).toBe(0.5)
    // Ambient record replaces the legacy floor.
    expect(rig.ambientFloor).toBe(0)
    expect(rig.ambientColor[0]).toBe(1)
    expect(rig.ambientColor[1]).toBeCloseTo(0.2158, 3)
    expect(rig.ambientColor[2]).toBe(0)
    expect(rig.directionalColor[2]).toBe(1)
  })

  it('relights a cube from opposite sides and both views share the rig uniforms', () => {
    const shadeFor = (direction: { x: number; y: number; z: number }) => {
      const rig = resolveLightingRig({
        directional: { color: [255, 255, 255], intensity: 1, direction },
      })
      const lambert = Math.max(0, rig.lightDirection[0])
      return shadeFactorForBand(quantizeShadeBand(lambert, 0), DITHER_BAND_COUNT, rig.ambientFloor)
    }
    expect(shadeFor({ x: 1, y: 0, z: 0 })).toBeGreaterThan(shadeFor({ x: -1, y: 0, z: 0 }))

    // Viewport DocumentScene materials carry the same rig uniforms the
    // physical turntable capture uses (both build through the shared
    // dithered material + lighting state).
    const doc = createProject({
      id: 'p-light',
      name: 'Light',
      parts: [createPart({
        id: 'part-cube',
        name: 'Cube',
        mesh: createBoxMesh({ idPrefix: 'part-cube' }),
      })],
      presentation: {
        directional: { color: [255, 255, 255], intensity: 1, direction: { x: -4, y: 0, z: 0 } },
      },
    })
    const scene = new DocumentScene({})
    scene.sync(doc)
    let directionUniform: [number, number, number] | null = null
    scene.root.traverse((object) => {
      const raw = (object as THREE.Mesh).material as
        | THREE.Material
        | readonly THREE.Material[]
        | undefined
      const materials = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]
      for (const material of materials) {
        const value = (material as THREE.ShaderMaterial).uniforms
          ?.uLightDirection?.value as THREE.Vector3 | undefined
        if (value !== undefined) {
          directionUniform = [value.x, value.y, value.z]
        }
      }
    })
    expect(directionUniform).toEqual([-1, 0, 0])
  })

  it('material uniforms take the rig with legacy defaults byte-identical', () => {
    const lighting = createDitheredLightingState(true)
    const make = () => createDitheredLightingMaterial({
      name: 'm',
      color: new THREE.Color(0.5, 0.5, 0.5),
      opacity: 1,
      transparent: false,
      texture: null,
      lighting,
    })
    const legacy = make()
    expect(legacy.uniforms.uAmbientIntensity.value).toBe(0)
    expect(legacy.uniforms.uDirectionalIntensity.value).toBe(1)
    expect(legacy.uniforms.uAmbientColor.value).toEqual(new THREE.Color(1, 1, 1))
    expect(legacy.uniforms.uDirectionalColor.value).toEqual(new THREE.Color(1, 1, 1))
    lighting.setRig(resolveLightingRig({
      ambient: { color: [255, 0, 0], intensity: 0.25 },
      directional: { color: [255, 255, 255], intensity: 2, direction: { x: 0, y: 3, z: 4 } },
    }))
    const rigged = make()
    const dir = rigged.uniforms.uLightDirection.value as THREE.Vector3
    expect(dir.x).toBeCloseTo(0, 12)
    expect(dir.y).toBeCloseTo(0.6, 12)
    expect(dir.z).toBeCloseTo(0.8, 12)
    expect(rigged.uniforms.uAmbientIntensity.value).toBe(0.25)
    expect(rigged.uniforms.uDirectionalIntensity.value).toBe(2)
  })
})

describe('ordered dither thresholds', () => {
  it('maps the 4x4 Bayer matrix into stable half-step thresholds', () => {
    BAYER_4X4.forEach((value, index) => {
      const x = index % 4
      const y = Math.floor(index / 4)
      expect(bayer4x4Threshold(x, y)).toBe((value + 0.5) / 16)
    })

    expect(bayer4x4Threshold(4, 0)).toBe(bayer4x4Threshold(0, 0))
    expect(bayer4x4Threshold(-1, -1)).toBe(bayer4x4Threshold(3, 3))
  })
})

describe('texture-space dither cells', () => {
  it('indexes the real texel grid, including non-square images', () => {
    expect(textureDitherCell(0, 0, 256, 265)).toEqual({ x: 0, y: 0 })
    expect(textureDitherCell(0.5, 0.5, 256, 265)).toEqual({
      x: 128,
      y: 132,
    })
    expect(textureDitherCell(0.25, 0.75, 17, 9)).toEqual({ x: 4, y: 6 })
  })

  it('keeps the lower-left renderer origin and clamps edges', () => {
    // Document upper-left v=1 arrives here after the one renderer-side flip.
    expect(textureDitherCell(0, 1, 256, 265)).toEqual({ x: 0, y: 264 })
    expect(textureDitherCell(1, 1, 256, 265)).toEqual({ x: 255, y: 264 })
    expect(textureDitherCell(-0.25, 1.5, 256, 265)).toEqual({
      x: 0,
      y: 264,
    })
  })

  it('scales cells with equivalent normalized coverage at two resolutions', () => {
    const small = textureDitherCell(0.25, 0.25, 256, 256)
    const large = textureDitherCell(0.25, 0.25, 512, 512)
    expect(small).toEqual({ x: 64, y: 64 })
    expect(large).toEqual({ x: 128, y: 128 })
  })

  it('gives the same dither density for the same texel count', () => {
    const small = textureDitherCell(16 / 256, 16 / 265, 256, 265)
    const large = textureDitherCell(16 / 512, 16 / 530, 512, 530)
    expect(small).toEqual({ x: 16, y: 16 })
    expect(large).toEqual({ x: 16, y: 16 })
    expect(bayer4x4Threshold(small.x, small.y)).toBe(
      bayer4x4Threshold(large.x, large.y),
    )
  })
})

describe('solid-face dither fallback', () => {
  it('projects onto two stable coordinates chosen by the face axis', () => {
    const position = { x: 1, y: 2, z: 3 }
    const scale = SOLID_DITHER_CELLS_PER_UNIT

    expect(solidDitherCell(position, { x: 1, y: 0, z: 0 })).toEqual({
      x: 3 * scale,
      y: 2 * scale,
    })
    expect(solidDitherCell(position, { x: 0, y: -1, z: 0 })).toEqual({
      x: scale,
      y: 3 * scale,
    })
    expect(solidDitherCell(position, { x: 0, y: 0, z: 1 })).toEqual({
      x: scale,
      y: 2 * scale,
    })
  })

  it('keeps a world-constant cell size on a 40x node-scaled ground', () => {
    // lowpoly-modler-035: the reported ground is a unit box scaled
    // (40, 0.1, 40). In geometry-local units it spanned only 64 dither
    // cells (0.625 world units each); with model-axis scaling it spans
    // 40 * 64 world cells like any baked 40-unit mesh.
    const topNormal = { x: 0, y: 1, z: 0 }
    const groundScale = { x: 40, y: 0.1, z: 40 }
    const cellAtWorldX = (worldX: number) =>
      solidDitherCell(
        { x: worldX / groundScale.x, y: 0.5, z: 0 },
        topNormal,
        SOLID_DITHER_CELLS_PER_UNIT,
        groundScale,
      ).x

    expect(cellAtWorldX(-20)).toBe(-20 * SOLID_DITHER_CELLS_PER_UNIT)
    // Last cell before the +20 edge: floor(19.999 * 64) = 1279, so the
    // plane spans 2560 world cells instead of the old 64 local cells.
    expect(cellAtWorldX(19.999)).toBe(1279)
    // Two points 0.02 world units apart fall in adjacent cells ...
    expect(cellAtWorldX(0.021) - cellAtWorldX(0.001)).toBe(1)
    // ... while the old unscaled local-space cell put them in the same one.
    const unscaled = (worldX: number) =>
      solidDitherCell(
        { x: worldX / groundScale.x, y: 0.5, z: 0 },
        topNormal,
      ).x
    expect(unscaled(0.021)).toBe(unscaled(0.001))
  })

  it('reads axis scales from a rotated model matrix', () => {
    const matrix = new THREE.Matrix4().compose(
      new THREE.Vector3(3, -0.11, 0),
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 3),
      new THREE.Vector3(40, 0.1, 40),
    )
    const scales = ditherAxisScales(matrix)
    expect(scales.x).toBeCloseTo(40)
    expect(scales.y).toBeCloseTo(0.1)
    expect(scales.z).toBeCloseTo(40)
  })

  it('scales the dither position by model-matrix column lengths in the shader', () => {
    const material = createDitheredLightingMaterial({
      name: 'solid',
      color: new THREE.Color(1, 1, 1),
      opacity: 1,
      transparent: false,
      texture: null,
      lighting: createDitheredLightingState(true),
    })
    expect(material.vertexShader).toContain('length(modelMatrix[0].xyz)')
    expect(material.vertexShader).toContain('length(modelMatrix[1].xyz)')
    expect(material.vertexShader).toContain('length(modelMatrix[2].xyz)')
    expect(material.vertexShader).toContain('vDitherPosition = position * modelAxisScale')
    expect(material.fragmentShader).toContain('vDitherPosition.xz')
    // R05/R09: gl_FragCoord appears only in opt-in branches (the
    // cinematic screen anchor after the legacy final colour, and the
    // R09 screen-field sample); the legacy solid cell computation
    // itself — everything before the R09 ambient block — never reads it.
    const legacyPart = material.fragmentShader.split('float contactAOAmbientFactor = 1.0;')[0]!
    expect(legacyPart).not.toContain('gl_FragCoord')
  })
})

describe('geometric-normal dither plane', () => {
  it('lights from corner normals but dithers solids from the geometric normal', () => {
    const material = createDitheredLightingMaterial({
      name: 'solid',
      color: new THREE.Color(1, 1, 1),
      opacity: 1,
      transparent: false,
      texture: null,
      lighting: createDitheredLightingState(true),
    })
    expect(material.vertexShader).toContain('attribute vec3 geometricNormal')
    expect(material.vertexShader).toContain('vObjectGeometricNormal = geometricNormal')
    expect(material.vertexShader).toContain('vViewNormal = normalize(normalMatrix * normal)')
    // The solid fallback (non-USE_MAP branch) reads the geometric varying.
    const solidBranch = material.fragmentShader.split('#else')[1] ?? ''
    expect(solidBranch).toContain('vObjectGeometricNormal')
    expect(solidBranch).toContain('geometricObjectNormal = vObjectNormal')
    // Lambert shading reads the interpolated lighting normal, not the
    // geometric one.
    expect(material.fragmentShader).toContain('dot(surfaceNormal, viewLightDirection)')
    expect(material.fragmentShader).toContain('vec3 surfaceNormal = normalize(vViewNormal)')
  })
})

describe('shade bands', () => {
  it('keeps the darkest and brightest bands at the ramp ends', () => {
    expect(quantizeShadeBand(0, 0.25)).toBe(0)
    expect(quantizeShadeBand(1, 0.25)).toBe(DITHER_BAND_COUNT - 1)
    expect(shadeFactorForBand(0)).toBe(DITHER_AMBIENT_FLOOR)
    expect(shadeFactorForBand(DITHER_BAND_COUNT - 1)).toBe(1)
  })

  it('leaves a wide step between PS1 contrast bands', () => {
    expect(DITHER_BAND_COUNT).toBe(3)
    expect(DITHER_AMBIENT_FLOOR).toBeLessThan(0.3)
    expect(
      shadeFactorForBand(1) - shadeFactorForBand(0),
    ).toBeGreaterThan(0.3)
  })

  it('chooses adjacent bands from the ordered threshold', () => {
    const mid = 1.5 / (DITHER_BAND_COUNT - 1)
    expect(quantizeShadeBand(mid, 0.24)).toBe(1)
    expect(quantizeShadeBand(mid, 0.75)).toBe(2)
  })
})

describe('dithered lighting material', () => {
  it('converts solid document sRGB bytes into linear colour', () => {
    const lighting = createDitheredLightingState(true)
    const material = createDitheredLightingMaterial({
      name: 'solid',
      color: new THREE.Color().setRGB(
        128 / 255,
        64 / 255,
        32 / 255,
        THREE.SRGBColorSpace,
      ),
      opacity: 1,
      transparent: false,
      texture: null,
      lighting,
    })

    const expected = new THREE.Color().setRGB(
      128 / 255,
      64 / 255,
      32 / 255,
      THREE.SRGBColorSpace,
    )
    const color = material.uniforms.uColor.value as THREE.Color
    expect(color.r).toBeCloseTo(expected.r)
    expect(color.g).toBeCloseTo(expected.g)
    expect(color.b).toBeCloseTo(expected.b)
    expect(material.defines.USE_MAP).toBeUndefined()
    expect(material.fragmentShader).toContain(DITHERED_LIGHTING_SHADER_MARKER)
  })

  it('shares the toggle and solid fallback scale across materials', () => {
    const lighting = createDitheredLightingState(true)
    const solid = createDitheredLightingMaterial({
      name: 'solid',
      color: new THREE.Color(1, 1, 1),
      opacity: 1,
      transparent: false,
      texture: null,
      lighting,
    })

    expect(solid.uniforms.uSolidCellScale.value).toBe(
      SOLID_DITHER_CELLS_PER_UNIT,
    )
    // Legacy cells are rest/UV based; screen pixels enter only via the
    // R05 opt-in anchor branch and the R09 screen-field sample, never
    // the legacy cell computation (before the R09 ambient block).
    expect(solid.fragmentShader.split('float contactAOAmbientFactor = 1.0;')[0]!).not.toContain('gl_FragCoord')
    expect(solid.fragmentShader).not.toContain('uPixelRatio')

    lighting.setEnabled(false)
    expect(solid.uniforms.uDitherEnabled.value).toBe(0)
  })

  it('keeps mapped textures, real dimensions and alpha on the material', () => {
    const texture = new THREE.DataTexture(
      Uint8Array.of(255, 255, 255, 255),
      17,
      9,
      THREE.RGBAFormat,
    )
    const lighting = createDitheredLightingState(true)
    const material = createDitheredLightingMaterial({
      name: 'mapped',
      color: new THREE.Color(1, 1, 1),
      opacity: 0.5,
      transparent: true,
      texture,
      lighting,
    })

    expect(material.defines.USE_MAP).toBe('')
    expect(material.uniforms.uMap.value).toBe(texture)
    expect(material.uniforms.uTextureSize.value).toEqual(
      new THREE.Vector2(17, 9),
    )
    expect(material.uniforms.uOpacity.value).toBe(0.5)
    expect(material.transparent).toBe(true)
  })
})

describe('DocumentScene lighting state', () => {
  it('toggles existing materials without rebuilding the part', () => {
    const scene = new DocumentScene({ ditheredLighting: true })
    const part = createPart({
      id: 'part-box',
      name: 'Box',
      mesh: createBoxMesh({ idPrefix: 'part-box' }),
    })

    scene.sync(createProject({ parts: [part] }))
    const partObject = scene.getPartObject(part.id)!
    const material = partObject.materials[0] as THREE.ShaderMaterial

    expect(material.uniforms.uDitherEnabled.value).toBe(1)

    scene.setDitheredLightingEnabled(false)
    expect(material.uniforms.uDitherEnabled.value).toBe(0)
    expect(scene.getPartObject(part.id)).toBe(partObject)

    scene.dispose()
  })
})

describe('point lights in the resolved rig (M09)', () => {
  const warm = {
    id: 'burst',
    color: [255, 180, 90] as [number, number, number],
    position: { x: 2, y: 1, z: 0 },
    intensity: 2,
    range: 6,
  }

  it('resolves point lights with linear colours; absent stays empty', () => {
    expect(resolveLightingRig(undefined).pointLights).toEqual([])
    expect(resolveLightingRig({}).pointLights).toEqual([])
    const rig = resolveLightingRig({ pointLights: [warm] })
    expect(rig.pointLights).toHaveLength(1)
    expect(rig.pointLights[0].id).toBe('burst')
    expect(rig.pointLights[0].position).toEqual([2, 1, 0])
    expect(rig.pointLights[0].intensity).toBe(2)
    expect(rig.pointLights[0].range).toBe(6)
    // sRGB 255,180,90 → linear (1, ~0.46, ~0.10)
    expect(rig.pointLights[0].color[0]).toBeCloseTo(1, 6)
    expect(rig.pointLights[0].color[1]).toBeGreaterThan(0.4)
    expect(rig.pointLights[0].color[1]).toBeLessThan(0.52)
    expect(rig.pointLights[0].color[2]).toBeLessThan(0.15)
  })

  it('state reconciles by id: updates apply, removals zero their slot', () => {
    const lighting = createDitheredLightingState(true)
    lighting.setRig(resolveLightingRig({
      pointLights: [
        warm,
        { id: 'cool', color: [80, 140, 255], position: { x: -3, y: 0, z: 2 }, intensity: 1, range: 4 },
      ],
    }))
    expect(lighting.pointLightIds()).toEqual(['burst', 'cool'])
    const intensities = () =>
      (lighting.uPointParams.value as THREE.Vector2[]).map((p) => p.x)
    expect(intensities().filter((v) => v > 0).sort((a, b) => a - b)).toEqual([1, 2])

    // Remove burst: slot zeroed, cool remains.
    lighting.setRig(resolveLightingRig({
      pointLights: [
        { id: 'cool', color: [80, 140, 255], position: { x: -3, y: 0, z: 5 }, intensity: 3, range: 4 },
      ],
    }))
    expect(lighting.pointLightIds()).toEqual(['cool'])
    expect(intensities().filter((v) => v > 0)).toEqual([3])
    const coolPos = (lighting.uPointPositions.value as THREE.Vector3[])
      .find((p) => p.z === 5)
    expect(coolPos).toBeDefined()

    lighting.setRig(resolveLightingRig(undefined))
    expect(lighting.pointLightIds()).toEqual([])
    expect(intensities().every((v) => v === 0)).toBe(true)
  })

  it('material shader carries the bounded point-light loop', () => {
    const lighting = createDitheredLightingState(true)
    lighting.setRig(resolveLightingRig({ pointLights: [warm] }))
    const material = createDitheredLightingMaterial({
      name: 'm',
      color: new THREE.Color(0.5, 0.5, 0.5),
      opacity: 1,
      transparent: false,
      texture: null,
      lighting,
    })
    expect(material.fragmentShader).toContain('uPointColors')
    expect(material.uniforms.uPointColors.value).toBe(lighting.uPointColors.value)
    expect(material.uniforms.uPointParams.value[0].x).toBe(2)
  })
})

describe('typed lights in the resolved rig (R03)', () => {
  const spot = {
    id: 'scan', kind: 'spot' as const, parentNodeId: null,
    position: { x: 0, y: 1, z: 2 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    enabled: true, intensity: 3, color: [255, 200, 100] as [number, number, number],
    range: 12, innerAngleDegrees: 15, outerAngleDegrees: 35,
  }
  const rect = {
    id: 'panel', kind: 'rectangular' as const, parentNodeId: null,
    position: { x: -2, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    enabled: true, intensity: 1, color: [120, 180, 255] as [number, number, number],
    range: 8, width: 3, height: 1.5,
  }
  const dir = {
    id: 'moon', kind: 'directional' as const, parentNodeId: null,
    position: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    enabled: true, intensity: 0.5, color: [200, 220, 255] as [number, number, number],
  }

  it('legacy rigs resolve empty typed slots with a zeroed report', () => {
    const rig = resolveLightingRig({ pointLights: [] })
    expect(rig.typedLights).toEqual([])
    expect(rig.typedDirectionals).toEqual([])
    expect(rig.typedLightReport?.slottedLocalCount).toBe(0)
    expect(rig.typedLightReport?.legacyPointCount).toBe(0)
  })

  it('resolves typed records into slots; legacy points consume budget first', () => {
    const rig = resolveLightingRig(
      {
        pointLights: Array.from({ length: 7 }, (_, i) => ({
          id: `legacy-${i}`, color: [255, 255, 255] as [number, number, number],
          position: { x: i, y: 0, z: 0 }, intensity: 1, range: 5,
        })),
      },
      { typedLights: [spot, rect, dir] },
    )
    // 7 legacy + spot fills the last local slot; rect overflows (reported).
    expect(rig.typedLights?.map((l) => l.id)).toEqual(['scan'])
    expect(rig.typedLights?.[0]?.cosOuter).toBeCloseTo(Math.cos((35 * Math.PI) / 180), 12)
    expect(rig.typedLightReport?.droppedLocal).toEqual([
      expect.objectContaining({ id: 'panel' }),
    ])
    expect(rig.typedDirectionals?.map((l) => l.id)).toEqual(['moon'])
    expect(rig.typedDirectionals?.[0]?.direction).toEqual([0, 0, -1])
  })

  it('parented typed lights resolve through the world-matrix option', () => {
    const parented = { ...spot, parentNodeId: 'pod' }
    const rig = resolveLightingRig(undefined, {
      typedLights: [parented],
      worldMatrixForNodeId: () => new THREE.Matrix4().makeTranslation(10, 0, 0).elements,
    })
    expect(rig.typedLights?.[0]?.position).toEqual([10, 1, 2])
    expect(rig.typedLights?.[0]?.parented).toBe(true)
    const unresolved = resolveLightingRig(undefined, { typedLights: [parented] })
    expect(unresolved.typedLights).toEqual([])
    expect(unresolved.typedLightReport?.unresolvedParent).toHaveLength(1)
  })

  it('state writes typed uniforms, zeroes removals, and shares them with materials', () => {
    const lighting = createDitheredLightingState(true)
    lighting.setRig(resolveLightingRig(undefined, { typedLights: [spot, rect, dir] }))
    expect(lighting.typedLightIds()).toEqual(['scan', 'panel'])
    expect(lighting.typedDirectionalLightIds()).toEqual(['moon'])
    expect(lighting.uTypedMeta.value[0]!.x).toBe(2) // spot kind code
    expect(lighting.uTypedMeta.value[1]!.x).toBe(4) // rectangular kind code
    expect(lighting.uTypedMeta.value[1]!.y).toBe(1) // sampled mode
    expect(lighting.uTypedParams.value[0]!.x).toBe(3)
    expect(lighting.uTypedParams.value[1]!.z).toBeCloseTo(1.5, 12) // rect half width
    expect(lighting.uTypedDirParams.value[0]!.x).toBe(0.5)

    const material = createDitheredLightingMaterial({
      name: 'm', color: new THREE.Color(0.5, 0.5, 0.5), opacity: 1,
      transparent: false, texture: null, lighting,
    })
    expect(material.uniforms.uTypedColors.value).toBe(lighting.uTypedColors.value)
    expect(material.uniforms.uTypedDirColors.value).toBe(lighting.uTypedDirColors.value)
    expect(material.fragmentShader).toContain('uTypedColors[8]')
    expect(material.fragmentShader).toContain('LOWPOLY_TYPED_LIGHTS_ACTIVE')
    expect(material.fragmentShader).toContain('typedSpotCone')
    expect(material.fragmentShader).toContain('typedRangeAttenuation')
    expect(material.fragmentShader).toContain('uEmissive')

    // Clearing the rig zeroes every typed slot exactly.
    lighting.setRig(resolveLightingRig(undefined))
    expect(lighting.typedLightIds()).toEqual([])
    expect(lighting.typedDirectionalLightIds()).toEqual([])
    expect(lighting.uTypedMeta.value.every((m) => m.x === 0)).toBe(true)
    expect(lighting.uTypedParams.value.every((p) => p.x === 0)).toBe(true)
    expect(lighting.uTypedDirParams.value.every((p) => p.x === 0)).toBe(true)
  })

  it('center-mode rectangles write rect mode 0', () => {
    const lighting = createDitheredLightingState(true)
    lighting.setRig(resolveLightingRig(undefined, {
      typedLights: [rect],
      rectApproximation: 'center',
    }))
    expect(lighting.uTypedMeta.value[0]!.x).toBe(4)
    expect(lighting.uTypedMeta.value[0]!.y).toBe(0)
  })
})

describe('point-light orbit math (L01)', () => {
  const surface = { x: 0, y: 0, z: 0 }
  const frontNormal = { x: 0, y: 0, z: 1 }
  const lamp = { x: 1, y: 2, z: 4 }
  const identity = new THREE.Matrix4()

  it('shader rotates the world offset into view space before the dot', () => {
    const lighting = createDitheredLightingState(true)
    const material = createDitheredLightingMaterial({
      name: 'm',
      color: new THREE.Color(0.5, 0.5, 0.5),
      opacity: 1,
      transparent: false,
      texture: null,
      lighting,
    })
    const shader = material.fragmentShader
    const rotate = shader.indexOf('normalize(mat3(viewMatrix) * lightDirWorld)')
    const dot = shader.indexOf('dot(surfaceNormal, lightDir)')
    expect(rotate).toBeGreaterThan(-1)
    expect(dot).toBeGreaterThan(rotate)
    // Legacy guards retained: zero-intensity slots skip, world range falloff.
    expect(shader).toContain('if (intensity > 0.0)')
    expect(shader).toContain('clamp(1.0 - dist / range, 0.0, 1.0)')
    expect(shader).toContain('dist > 0.000001 ? toLight / dist : vec3(0.0, 1.0, 0.0)')
  })

  it('point term is invariant under a 90-degree orbit at a fixed world point', () => {
    const color: [number, number, number] = [1, 0.5, 0.25]
    const front = pointLightDiffuseTerm(surface, frontNormal, lamp, color, 2, 10, identity)
    // Camera orbited 90 degrees about +Y (plus a translation that must not
    // affect a direction rotation).
    const side90 = new THREE.Matrix4()
      .makeRotationY(Math.PI / 2)
      .setPosition(5, 2, 0)
    const side = pointLightDiffuseTerm(surface, frontNormal, lamp, color, 2, 10, side90)
    const tilted = new THREE.Matrix4().makeRotationFromEuler(
      new THREE.Euler(0.4, -1.1, 0.2),
    )
    const tiltedTerm = pointLightDiffuseTerm(surface, frontNormal, lamp, color, 2, 10, tilted)
    for (let channel = 0; channel < 3; channel++) {
      expect(side[channel]).toBeCloseTo(front[channel]!, 12)
      expect(tiltedTerm[channel]).toBeCloseTo(front[channel]!, 12)
    }
    // World-space ground truth: ndl = 4/sqrt(21), attenuation 1-sqrt(21)/10.
    const dist = Math.hypot(1, 2, 4)
    const expected = color.map(
      (c) => c * 2 * (1 - dist / 10) * (4 / dist),
    ) as [number, number, number]
    expected.forEach((value, channel) => {
      expect(front[channel]).toBeCloseTo(value, 12)
    })
    // The pre-L01 mixed-space dot (view normal · world direction) at the
    // 90-degree orbit would have given ndl = 1/sqrt(21) instead of
    // 4/sqrt(21): this case really did exercise the bug.
    expect(Math.abs(1 / dist - 4 / dist)).toBeGreaterThan(0.5)
  })

  it('reaches zero at and beyond range, and stays finite at the origin', () => {
    const color: [number, number, number] = [1, 0.5, 0.25]
    // dist == range and dist > range both contribute nothing.
    expect(pointLightDiffuseTerm(
      surface, frontNormal, { x: 0, y: 0, z: 10 }, color, 2, 10, identity,
    )).toEqual([0, 0, 0])
    expect(pointLightDiffuseTerm(
      surface, frontNormal, { x: 0, y: 0, z: 25 }, color, 2, 10, identity,
    )).toEqual([0, 0, 0])
    // Light exactly on the surface: zero-distance guard (+Y world, here
    // aligned with the up normal) keeps the term finite, at full
    // attenuation, under any orbit.
    const upNormal = { x: 0, y: 1, z: 0 }
    const atOrigin = pointLightDiffuseTerm(surface, upNormal, surface, color, 2, 10, identity)
    atOrigin.forEach((value, channel) => {
      expect(Number.isFinite(value)).toBe(true)
      expect(value).toBeCloseTo(color[channel]! * 2, 12)
    })
    const orbited = pointLightDiffuseTerm(
      surface, upNormal, surface, color, 2, 10,
      new THREE.Matrix4().makeRotationY(Math.PI / 2),
    )
    orbited.forEach((value, channel) => {
      expect(value).toBeCloseTo(atOrigin[channel]!, 12)
    })
  })

  it('zero intensity contributes exactly nothing (legacy directional path)', () => {
    const color: [number, number, number] = [1, 1, 1]
    expect(pointLightDiffuseTerm(
      surface, frontNormal, lamp, color, 0, 10, identity,
    )).toEqual([0, 0, 0])
    // Absent point lights resolve to all-zero slots, which the shader skips.
    const lighting = createDitheredLightingState(true)
    lighting.setRig(resolveLightingRig(undefined))
    expect((lighting.uPointParams.value as THREE.Vector2[])
      .every((p) => p.x === 0)).toBe(true)
    expect(lighting.pointLightIds()).toEqual([])
  })

  it('two coloured points sum channel-wise; removing one zeroes only its slot', () => {
    const view = new THREE.Matrix4().makeRotationY(Math.PI / 3)
    const warm: [number, number, number] = [1, 0, 0]
    const cool: [number, number, number] = [0, 0.5, 1]
    const warmPos = { x: 0, y: 0, z: 4 }
    const coolPos = { x: 4, y: 0, z: 4 }
    const warmTerm = pointLightDiffuseTerm(surface, frontNormal, warmPos, warm, 2, 8, view)
    const coolTerm = pointLightDiffuseTerm(surface, frontNormal, coolPos, cool, 1, 8, view)
    // Warm: dist 4, attenuation 0.5, ndl 1 -> [1, 0, 0] under any orbit.
    expect(warmTerm[0]).toBeCloseTo(1, 12)
    expect(warmTerm[1]).toBe(0)
    expect(warmTerm[2]).toBe(0)
    // Cool: dist sqrt(32), ndl 4/sqrt(32), attenuation 1-sqrt(32)/8.
    const coolScale = (1 - Math.hypot(4, 4) / 8) * (4 / Math.hypot(4, 4))
    expect(coolTerm[0]).toBe(0)
    expect(coolTerm[1]).toBeCloseTo(0.5 * coolScale, 12)
    expect(coolTerm[2]).toBeCloseTo(coolScale, 12)

    const lighting = createDitheredLightingState(true)
    const warmRecord = {
      id: 'warm', color: [255, 0, 0] as [number, number, number],
      position: warmPos, intensity: 2, range: 8,
    }
    const coolRecord = {
      id: 'cool', color: [0, 128, 255] as [number, number, number],
      position: coolPos, intensity: 1, range: 8,
    }
    lighting.setRig(resolveLightingRig({ pointLights: [warmRecord, coolRecord] }))
    expect(lighting.pointLightIds()).toEqual(['warm', 'cool'])
    lighting.setRig(resolveLightingRig({ pointLights: [coolRecord] }))
    expect(lighting.pointLightIds()).toEqual(['cool'])
    const live = (lighting.uPointParams.value as THREE.Vector2[])
      .filter((p) => p.x > 0)
    expect(live).toHaveLength(1)
    expect(live[0]!.x).toBe(1)
  })
})

describe('grain profile rig (D02)', () => {
  const profile = { cellPx: 3, strength: 0.25, bands: 4 }

  it('absent grain resolves null (legacy); authored grain clones into the rig', () => {
    expect(resolveLightingRig(undefined).grain).toBeNull()
    expect(resolveLightingRig({}).grain).toBeNull()
    expect(resolveGrainProfile(undefined)).toBeNull()

    const authored = { ...profile }
    const rig = resolveLightingRig({ grain: authored })
    expect(rig.grain).toEqual(profile)
    authored.bands = 9
    authored.strength = 0.99
    // Cloned at resolve: later edits to the source record cannot leak in.
    expect(rig.grain).toEqual(profile)
    expect(rig.grain).not.toBe(authored)
  })

  it('shared profile uniforms follow the rig and restore legacy when cleared', () => {
    const lighting = createDitheredLightingState(true)
    expect(lighting.uGrainProfileActive.value).toBe(0)

    lighting.setRig(resolveLightingRig({ grain: profile }))
    expect(lighting.uGrainProfileActive.value).toBe(1)
    expect(lighting.uGrainBands.value).toBe(4)
    expect(lighting.uGrainStrength.value).toBe(0.25)
    expect(lighting.uGrainCellPx.value).toBe(3)

    const material = createDitheredLightingMaterial({
      name: 'm',
      color: new THREE.Color(0.5, 0.5, 0.5),
      opacity: 1,
      transparent: false,
      texture: null,
      lighting,
    })
    // One shared state: every material points at the same uniform objects.
    expect(material.uniforms.uGrainProfileActive.value).toBe(
      lighting.uGrainProfileActive.value,
    )
    expect(material.uniforms.uGrainBands.value).toBe(lighting.uGrainBands.value)
    expect(material.uniforms.uGrainStrength.value).toBe(
      lighting.uGrainStrength.value,
    )
    // D03: frame uniforms are the same shared objects; no per-material
    // uGrainCellScale remains. Default frame is the invalid legacy fallback.
    expect(material.uniforms.uGrainProjectionScale.value).toBe(
      lighting.uGrainProjectionScale.value,
    )
    expect(material.uniforms.uGrainLogicalHeight.value).toBe(
      lighting.uGrainLogicalHeight.value,
    )
    expect(material.uniforms.uGrainOrthographic.value).toBe(
      lighting.uGrainOrthographic.value,
    )
    expect(material.uniforms.uGrainFrameValid.value).toBe(0)
    expect(material.uniforms.uGrainCellScale).toBeUndefined()

    lighting.setRig(resolveLightingRig(undefined))
    expect(lighting.uGrainProfileActive.value).toBe(0)
    expect(material.uniforms.uGrainProfileActive.value).toBe(0)
    expect(material.uniforms.uGrainBands.value).toBe(DITHER_BAND_COUNT)
  })

  it('shader carries the rest branch, keeps legacy cells, decouples points', () => {
    const rest = createRestTransformUniforms(
      new THREE.Matrix4().makeTranslation(3, 0, 0),
    )
    const lighting = createDitheredLightingState(true)
    const material = createDitheredLightingMaterial({
      name: 'solid',
      color: new THREE.Color(1, 1, 1),
      opacity: 1,
      transparent: false,
      texture: null,
      lighting,
      restTransform: rest,
    })
    expect(material.uniforms.uRestMatrix.value).toBe(rest.uRestMatrix.value)
    expect(material.uniforms.uRestNormalMatrix.value).toBe(
      rest.uRestNormalMatrix.value,
    )
    expect(material.uniforms.uRestMatrix.value.elements[12]).toBe(3)

    // Rest-frame vertex transform (geometric-normal fallback source).
    expect(material.vertexShader).toContain('uniform mat4 uRestMatrix')
    expect(material.vertexShader).toContain('uRestMatrix * vec4(position, 1.0)')
    expect(material.vertexShader).toContain('uRestNormalMatrix * restNormalSource')
    expect(material.vertexShader).toContain('vRestPosition =')

    // Plane projection drops dominant axis: X->ZY, Y->XZ, Z->XY.
    const fragment = material.fragmentShader
    expect(fragment).toContain('vRestPosition.zy')
    expect(fragment).toContain('vRestPosition.xz')
    expect(fragment).toContain('vRestPosition.xy')
    // D03: per-level cells at the octave spacing, two shaded levels mixed.
    expect(fragment).toContain('floor(projectedRest / spacing)')
    expect(fragment).toContain('mix(0.5, grainThreshold, uGrainStrength)')
    expect(fragment).toContain('mix(fineFactor, coarseFactor, blendWeight)')
    expect(fragment).toContain('dFdx(vRestPosition)')
    expect(fragment).toContain('dFdy(vRestPosition)')
    expect(fragment).toContain('uGrainFrameValid')
    expect(fragment).not.toContain('uGrainCellScale')

    // Legacy paths remain verbatim for the inactive profile.
    expect(fragment).toContain('vDitherPosition.xz')
    expect(fragment).toContain('floor(clampedUv * uTextureSize)')
    expect(fragment).toContain('uBandCount')

    // Profile point diffuse is independent of the sun's quantised factor.
    expect(fragment).toContain('float pointCoupling = uGrainProfileActive > 0.5')
    expect(fragment).toContain('litVec += pointLightVec * pointCoupling')

    // Omitted rest transform binds a private identity per material.
    const a = createDitheredLightingMaterial({
      name: 'a', color: new THREE.Color(1, 1, 1), opacity: 1,
      transparent: false, texture: null, lighting,
    })
    const b = createDitheredLightingMaterial({
      name: 'b', color: new THREE.Color(1, 1, 1), opacity: 1,
      transparent: false, texture: null, lighting,
    })
    expect(a.uniforms.uRestMatrix.value).not.toBe(b.uniforms.uRestMatrix.value)
    expect(a.uniforms.uRestMatrix.value.elements).toEqual(
      new THREE.Matrix4().elements,
    )
  })
})

describe('grain profile quantization (D02)', () => {
  it('holds both endpoints for every threshold and strength', () => {
    for (const strength of [0, 0.25, 1]) {
      for (const threshold of [0, 0.03125, 0.5, 0.96875]) {
        expect(quantizeGrainBand(0, threshold, 4, strength)).toBe(0)
        expect(quantizeGrainBand(1, threshold, 4, strength)).toBe(3)
      }
    }
    expect(grainShadeFactor(0, 0.9, { bands: 4, strength: 1 })).toBe(
      DITHER_AMBIENT_FLOOR,
    )
    expect(grainShadeFactor(1, 0.1, { bands: 4, strength: 1 })).toBe(1)
  })

  it('strength 1 is the plain ordered threshold', () => {
    // b=3, x=0.5 -> floor(1.5 + T)
    expect(quantizeGrainBand(0.5, 0, 4, 1)).toBe(1)
    expect(quantizeGrainBand(0.5, 0.99, 4, 1)).toBe(2)
    // Two bands: x=0.05 -> floor(0.95) = 0 even at the top threshold.
    expect(quantizeGrainBand(0.05, 0.9, 2, 1)).toBe(0)
    expect(quantizeGrainBand(0.9, 0.9, 2, 1)).toBe(1)
  })

  it('strength 0 gives deterministic hard levels independent of threshold', () => {
    // mix(0.5, T, 0) = 0.5, so x=0.5 rounds to band 2 for any T.
    expect(quantizeGrainBand(0.5, 0, 4, 0)).toBe(2)
    expect(quantizeGrainBand(0.5, 0.99, 4, 0)).toBe(2)
    expect(quantizeGrainBand(0.4, 0, 4, 0)).toBe(1)
    expect(quantizeGrainBand(0.4, 0.99, 4, 0)).toBe(1)
    expect(grainShadeFactor(0.5, 0.99, { bands: 4, strength: 0 })).toBeCloseTo(
      DITHER_AMBIENT_FLOOR + (1 - DITHER_AMBIENT_FLOOR) * (2 / 3),
      12,
    )
  })

  it('partial strength blends the 0.5 midpoint with the threshold', () => {
    // strength 0.5, T=0.9 -> mixed 0.7; T=0.1 -> mixed 0.3.
    // x=0.45, b=3 -> 1.35 + mixed crosses the band-2 edge only for T=0.9.
    expect(quantizeGrainBand(0.45, 0.9, 4, 0.5)).toBe(2)
    expect(quantizeGrainBand(0.45, 0.1, 4, 0.5)).toBe(1)
  })
})

describe('rest-frame grain cells (D02)', () => {
  const position = { x: 1.5, y: 2.5, z: 3.5 }

  it('uses the fixed 1/64 lattice from the single project origin', () => {
    expect(GRAIN_REST_SPACING).toBe(1 / 64)
    expect(GRAIN_REST_SPACING * GRAIN_REST_CELLS_PER_UNIT).toBe(1)
    const front = { x: 0, y: 0, z: 1 }
    expect(restGrainCell({ x: 0, y: 0, z: 0 }, front)).toEqual({ x: 0, y: 0 })
    expect(
      restGrainCell({ x: GRAIN_REST_SPACING, y: 0, z: 0 }, front),
    ).toEqual({ x: 1, y: 0 })
    // Half a cell still floors into cell 0; just below the origin is cell -1.
    expect(restGrainCell({ x: 1 / 128, y: 0, z: 0 }, front)).toEqual({
      x: 0,
      y: 0,
    })
    expect(restGrainCell({ x: -1 / 128, y: 0, z: 0 }, front)).toEqual({
      x: -1,
      y: 0,
    })
    expect(
      restGrainCell({ x: 63 * GRAIN_REST_SPACING, y: 0, z: 0 }, front),
    ).toEqual({ x: 63, y: 0 })
  })

  it('drops the dominant axis, breaking ties X then Y then Z', () => {
    // X dominant (tie X=Y) -> ZY pair.
    expect(restGrainCell(position, { x: 1, y: 1, z: 0 })).toEqual({
      x: 224,
      y: 160,
    })
    // Y dominant (tie Y=Z) -> XZ pair.
    expect(restGrainCell(position, { x: 0, y: 1, z: 1 })).toEqual({
      x: 96,
      y: 224,
    })
    // Z dominant -> XY pair.
    expect(restGrainCell(position, { x: 0, y: 0, z: -2 })).toEqual({
      x: 96,
      y: 160,
    })
    // X dominant outright -> ZY pair.
    expect(restGrainCell(position, { x: -3, y: 1, z: 1 })).toEqual({
      x: 224,
      y: 160,
    })
  })

  it('falls back to the XY plane for zero or non-finite normals', () => {
    expect(restGrainCell(position, { x: 0, y: 0, z: 0 })).toEqual({
      x: 96,
      y: 160,
    })
    expect(restGrainCell(position, { x: Number.NaN, y: 0, z: 0 })).toEqual({
      x: 96,
      y: 160,
    })
  })

  it('is UV-independent: identical rest points share one cell and threshold', () => {
    // The failing case at cell level: a repainted/repacked panel keeps the
    // same rest coordinates, so the cell (and therefore the Bayer
    // threshold) cannot change — there is no UV input at all.
    const normal = { x: 0, y: 0, z: 1 }
    const cell = restGrainCell({ x: 2.25, y: -0.5, z: 0.12 }, normal)
    expect(cell).toEqual({ x: 144, y: -32 })
    expect(bayer4x4Threshold(cell.x, cell.y)).toBe(
      bayer4x4Threshold(144, -32),
    )
  })

  it('handles negative scale: positions mirror, dominant axis survives', () => {
    const rest = new THREE.Matrix4().compose(
      new THREE.Vector3(0, 0, 0),
      new THREE.Quaternion(),
      new THREE.Vector3(-2, 1, 1),
    )
    const local = { x: 1, y: 0.5, z: 0.25 }
    expect(transformToRestPosition(rest, local)).toEqual({
      x: -2,
      y: 0.5,
      z: 0.25,
    })
    // Front normal stays Z-dominant -> XY cell of the mirrored position.
    expect(restGrainCellFromLocal(rest, local, { x: 0, y: 0, z: 1 })).toEqual({
      x: -128,
      y: 32,
    })
    // Right normal flips sign under the inverse transpose but stays
    // X-dominant -> ZY cell.
    expect(restGrainCellFromLocal(rest, local, { x: 1, y: 0, z: 0 })).toEqual({
      x: 16,
      y: 32,
    })
  })

  it('handles nonuniform scale: inverse-transpose can change the dominant axis', () => {
    const rest = new THREE.Matrix4().compose(
      new THREE.Vector3(0, 0, 0),
      new THREE.Quaternion(),
      new THREE.Vector3(10, 1, 1),
    )
    const diagonal = 1 / Math.SQRT2
    const restNormal = transformToRestNormal(
      restTransformNormalMatrix(rest),
      { x: diagonal, y: diagonal, z: 0 },
    )
    // Local tie (X would win) becomes Y-dominant in rest space.
    expect(Math.abs(restNormal.y)).toBeGreaterThan(Math.abs(restNormal.x))
    expect(
      restGrainCellFromLocal(rest, { x: 1, y: 2, z: 3 }, {
        x: diagonal,
        y: diagonal,
        z: 0,
      }),
    ).toEqual({ x: 640, y: 192 })
  })

  it('composes parent transforms: rotated parent re-planes the face', () => {
    const parent = new THREE.Matrix4().compose(
      new THREE.Vector3(5, 0, 0),
      new THREE.Quaternion().setFromAxisAngle(
        new THREE.Vector3(0, 1, 0),
        Math.PI / 2,
      ),
      new THREE.Vector3(2, 2, 2),
    )
    const local = new THREE.Matrix4().makeTranslation(1, 0, 0)
    const rest = parent.clone().multiply(local)
    const point = { x: 0, y: 0, z: 0.5 }
    const restPoint = transformToRestPosition(rest, point)
    expect(restPoint.x).toBeCloseTo(6, 12)
    expect(restPoint.y).toBeCloseTo(0, 12)
    expect(restPoint.z).toBeCloseTo(-2, 12)
    const restNormal = transformToRestNormal(
      restTransformNormalMatrix(rest),
      { x: 0, y: 0, z: 1 },
    )
    // Inverse-transpose carries the parent's 1/2 scale; direction is +X.
    expect(restNormal.x).toBeCloseTo(0.5, 12)
    expect(restNormal.y).toBeCloseTo(0, 12)
    expect(restNormal.z).toBeCloseTo(0, 12)
    // Front (+Z local) faces rest +X, so the cell reads the ZY plane.
    expect(
      restGrainCellFromLocal(rest, point, { x: 0, y: 0, z: 1 }),
    ).toEqual({ x: -128, y: 0 })
  })

  it('singular rest matrices fall back to identity normals', () => {
    const singular = new THREE.Matrix4().compose(
      new THREE.Vector3(0, 0, 0),
      new THREE.Quaternion(),
      new THREE.Vector3(0, 1, 1),
    )
    expect(restTransformNormalMatrix(singular).elements).toEqual(
      new THREE.Matrix3().elements,
    )
    // Position collapses on X; plane reads the local (identity-rest) normal.
    expect(
      restGrainCellFromLocal(singular, { x: 1, y: 2, z: 3 }, {
        x: 0,
        y: 1,
        z: 0,
      }),
    ).toEqual({ x: 0, y: 192 })
  })

  it('rest uniforms copy the matrix and update in place', () => {
    const source = new THREE.Matrix4().makeTranslation(3, 0, 0)
    const uniforms = createRestTransformUniforms(source)
    source.setPosition(9, 0, 0)
    expect(uniforms.uRestMatrix.value.elements[12]).toBe(3)

    const valueBefore = uniforms.uRestMatrix.value
    setRestTransformUniforms(uniforms, source)
    expect(uniforms.uRestMatrix.value).toBe(valueBefore)
    expect(uniforms.uRestMatrix.value.elements[12]).toBe(9)
    expect(uniforms.uRestNormalMatrix.value.elements).toEqual(
      new THREE.Matrix3().elements,
    )
  })
})

describe('grain frame and octave pitch (D03)', () => {
  const grain = { bands: 3, strength: 1 }
  const perspectiveAt = (fovDegrees = 42, aspect = 4 / 3) => {
    const camera = new THREE.PerspectiveCamera(fovDegrees, aspect, 0.1, 100)
    camera.updateProjectionMatrix()
    return camera
  }
  const orthoCamera = (halfHeight: number) => {
    const camera = new THREE.OrthographicCamera(
      -halfHeight * 2,
      halfHeight * 2,
      halfHeight,
      -halfHeight,
      0.1,
      100,
    )
    camera.updateProjectionMatrix()
    return camera
  }

  it('resolves real projection data and logical height for both camera kinds', () => {
    const persp = resolveGrainFrame(perspectiveAt(42), 600)
    expect(persp.valid).toBe(true)
    expect(persp.orthographic).toBe(false)
    expect(persp.projectionScale).toBeCloseTo(1 / Math.tan((21 * Math.PI) / 180), 12)
    expect(persp.logicalHeight).toBe(600)
    // Perspective units-per-pixel: 2z/(height*p), depth-proportional.
    expect(grainFrameUnitsPerPixel(persp, 10)).toBeCloseTo(
      20 / (600 * persp.projectionScale),
      12,
    )
    expect(grainFrameUnitsPerPixel(persp, 20)).toBeCloseTo(
      2 * grainFrameUnitsPerPixel(persp, 10),
      12,
    )

    const height = 800
    const ortho = resolveGrainFrame(orthoCamera(5), height)
    expect(ortho.valid).toBe(true)
    expect(ortho.orthographic).toBe(true)
    expect(ortho.projectionScale).toBeCloseTo(0.2, 12)
    // Orthographic ignores depth entirely.
    expect(grainFrameUnitsPerPixel(ortho, 0.001)).toBeCloseTo(2 / (height * 0.2), 12)
    expect(grainFrameUnitsPerPixel(ortho, 500)).toBeCloseTo(2 / (height * 0.2), 12)
  })

  it('resolves malformed frames to the safe legacy fallback', () => {
    const camera = perspectiveAt()
    for (const bad of [0, 0.5, Number.NaN, Number.POSITIVE_INFINITY, -3]) {
      const frame = resolveGrainFrame(camera, bad)
      expect(frame.valid).toBe(false)
      const selection = resolveGrainOctave(frame, 2, 10)
      expect(selection.spacing).toBe(GRAIN_REST_SPACING)
      expect(selection.weight).toBe(0)
      expect(selection.frameValid).toBe(false)
    }
    // Unrecognised camera kind and a zeroed projection matrix are invalid.
    expect(resolveGrainFrame(new THREE.Camera(), 600).valid).toBe(false)
    const zeroed = perspectiveAt()
    zeroed.projectionMatrix.elements[5] = 0
    expect(resolveGrainFrame(zeroed, 600).valid).toBe(false)
    const nan = perspectiveAt()
    nan.projectionMatrix.elements[5] = Number.NaN
    expect(resolveGrainFrame(nan, 600).valid).toBe(false)
    // Legacy fallback factor equals the D02 fixed-lattice factor (no fade).
    const legacy = resolveGrainOctave(resolveGrainFrame(camera, 0), 2, 10)
    const xy = { x: 1.37, y: -0.42 }
    expect(grainCellShadeFactor(0.55, xy, grain, legacy, 1000)).toBe(
      grainShadeFactor(0.55, bayer4x4Threshold(87, -27), grain),
    )
  })

  it('fixes the failing case: 880 px across a 110-unit model is no longer subpixel', () => {
    // Fixed D02 lattice at 8 px/unit: a 1/64 cell is 0.125 logical px.
    const unitsPerPixel = 110 / 880
    expect(GRAIN_REST_SPACING / unitsPerPixel).toBeLessThan(0.5)
    // D03 with cellPx 2: target 0.25 world units -> e=4 exactly -> 2 px cells.
    const frame = resolveGrainFrame(orthoCamera(1), 16)
    expect(grainFrameUnitsPerPixel(frame, 123)).toBeCloseTo(unitsPerPixel, 12)
    const selection = resolveGrainOctave(frame, 2, 123)
    expect(selection.exponent).toBeCloseTo(4, 12)
    expect(selection.weight).toBeCloseTo(0, 12)
    expect(selection.spacing / selection.unitsPerPixel).toBeCloseTo(2, 12)
  })

  it('targets cellPx logical pixels nominally at any depth, DPR-invariant', () => {
    // Same LOGICAL height => same selection; device pixels never enter.
    const frame = resolveGrainFrame(perspectiveAt(), 600)
    const frameAtDpr2 = resolveGrainFrame(perspectiveAt(), 600)
    expect(resolveGrainOctave(frameAtDpr2, 2, 7.3)).toEqual(
      resolveGrainOctave(frame, 2, 7.3),
    )
    for (const depth of [0.5, 1, 3.3, 7.3, 12, 40, 200]) {
      const selection = resolveGrainOctave(frame, 2, depth)
      const finePx = selection.spacing / selection.unitsPerPixel
      const coarsePx = selection.coarseSpacing / selection.unitsPerPixel
      // The blended octave pair brackets the 2 px target at matched depth.
      expect(finePx).toBeGreaterThanOrEqual(1)
      expect(finePx).toBeLessThanOrEqual(2.000001)
      expect(coarsePx).toBeGreaterThanOrEqual(2)
      expect(coarsePx).toBeLessThanOrEqual(4.000001)
      // Effective (weight-blended) spacing in px stays within [1,4] px and
      // tends to exactly 2 px at octave boundaries.
      const blendedPx = finePx + (coarsePx - finePx) * selection.weight
      expect(blendedPx).toBeGreaterThanOrEqual(1)
      expect(blendedPx).toBeLessThanOrEqual(4.000001)
    }
    // At exact boundaries fine pitch is exactly the setting.
    const p = frame.projectionScale
    for (const k of [-3, -1, 0, 2, 5]) {
      const depth = (Math.pow(2, k) / 64 / 2) * ((600 * p) / 2)
      const selection = resolveGrainOctave(frame, 2, depth)
      expect(selection.spacing / selection.unitsPerPixel).toBeCloseTo(2, 9)
      expect(selection.weight).toBeCloseTo(0, 9)
    }
    // A different cellPx scales the target proportionally.
    const wide = resolveGrainOctave(frame, 4, 10)
    const narrow = resolveGrainOctave(frame, 1, 10)
    expect(wide.target).toBeCloseTo(4 * narrow.target, 12)
  })

  it('is continuous at octave boundaries: both sides share the same lattice', () => {
    const xy = { x: 2.71828, y: -1.41421 }
    for (const k of [-2, 0, 1, 3]) {
      const boundaryTarget = Math.pow(2, k) / 64
      const below = grainOctaveForTarget(boundaryTarget * (1 - 1e-9))
      const above = grainOctaveForTarget(boundaryTarget * (1 + 1e-9))
      // Below: weight -> 1 on the coarse (2^k/64) lattice. Above: weight -> 0
      // on the fine (2^k/64) lattice. Same spacing, same cells, same factor.
      expect(below.coarseSpacing).toBeCloseTo(above.spacing, 15)
      expect(below.weight).toBeGreaterThan(0.999999)
      expect(above.weight).toBeLessThan(0.000001)
      expect(Math.floor(xy.x / below.coarseSpacing)).toBe(
        Math.floor(xy.x / above.spacing),
      )
      expect(Math.floor(xy.y / below.coarseSpacing)).toBe(
        Math.floor(xy.y / above.spacing),
      )
      const footprint = boundaryTarget / 2
      const belowFactor = grainCellShadeFactor(0.47, xy, grain, below, footprint)
      const aboveFactor = grainCellShadeFactor(0.47, xy, grain, above, footprint)
      expect(Math.abs(belowFactor - aboveFactor)).toBeLessThan(1e-6)
    }
    // Weight follows smoothstep(fract(e)): 0 at integers, 0.5 mid-octave.
    expect(grainOctaveForTarget(2 / 64).weight).toBeCloseTo(0, 12)
    expect(grainOctaveForTarget((2 * Math.SQRT2) / 64).weight).toBeCloseTo(0.5, 12)
  })

  it('clamps exponents and keeps near-plane values finite', () => {
    const tiny = grainOctaveForTarget(1e-12)
    expect(tiny.floorExponent).toBe(GRAIN_OCTAVE_MIN_EXPONENT)
    expect(tiny.spacing).toBeGreaterThan(0)
    const huge = grainOctaveForTarget(1e9)
    expect(huge.floorExponent).toBe(GRAIN_OCTAVE_MAX_EXPONENT)
    expect(Number.isFinite(huge.spacing)).toBe(true)

    const frame = resolveGrainFrame(perspectiveAt(), 600)
    for (const depth of [0, -5, 1e-12, Number.NaN, Number.POSITIVE_INFINITY]) {
      const selection = resolveGrainOctave(frame, 2, depth)
      expect(Number.isFinite(selection.unitsPerPixel)).toBe(true)
      expect(Number.isFinite(selection.spacing)).toBe(true)
      expect(selection.spacing).toBeGreaterThan(0)
      const factor = grainCellShadeFactor(0.5, { x: 1, y: 2 }, grain, selection, 0.001)
      expect(Number.isFinite(factor)).toBe(true)
    }
    // Zero depth clamps to the epsilon instead of collapsing pitch to zero.
    expect(grainFrameUnitsPerPixel(frame, 0)).toBeCloseTo(
      (2 * GRAIN_FRAME_DEPTH_EPSILON) / (600 * frame.projectionScale),
      15,
    )
  })

  it('fades under-resolved levels to continuous illumination over 1-2 px/cell', () => {
    expect(grainFadeWeight(0.25)).toBe(0)
    expect(grainFadeWeight(1)).toBe(0)
    expect(grainFadeWeight(1.5)).toBeCloseTo(0.5, 12)
    expect(grainFadeWeight(2)).toBe(1)
    expect(grainFadeWeight(9)).toBe(1)
    expect(grainFadeWeight(Number.POSITIVE_INFINITY)).toBe(1)
    expect(grainPixelsPerCell(0.25, 0)).toBe(Number.POSITIVE_INFINITY)
    expect(grainPixelsPerCell(0.25, 0.125)).toBe(2)
    // Area footprint: front-facing equals units-per-pixel; one stretched
    // axis (oblique) grows it by sqrt(stretch); degenerate Jacobians are 0.
    expect(grainFootprintWorldPerPixel({ x: 0.02, y: 0 }, { x: 0, y: 0.02 })).toBeCloseTo(0.02, 15)
    expect(grainFootprintWorldPerPixel({ x: 0.04, y: 0 }, { x: 0, y: 0.02 })).toBeCloseTo(
      0.02 * Math.SQRT2,
      15,
    )
    expect(grainFootprintWorldPerPixel({ x: 1, y: 1 }, { x: 2, y: 2 })).toBe(0)

    const continuous = DITHER_AMBIENT_FLOOR + (1 - DITHER_AMBIENT_FLOOR) * 0.47
    // At <=1 px/cell the threshold cannot move the factor (continuous).
    expect(grainLevelShadeFactor(0.47, 0.01, grain, 0.8)).toBeCloseTo(continuous, 12)
    expect(grainLevelShadeFactor(0.47, 0.99, grain, 0.8)).toBeCloseTo(continuous, 12)
    // At >=2 px/cell it is exactly the quantised factor.
    expect(grainLevelShadeFactor(0.47, 0.99, grain, 2)).toBe(
      grainShadeFactor(0.47, 0.99, grain),
    )

    // Oblique/grazing footprint: footprint 10x the fine spacing fades both
    // levels fully to continuous regardless of octave weight.
    const selection = grainOctaveForTarget(0.3)
    const grazing = grainCellShadeFactor(
      0.47,
      { x: 3.3, y: 1.1 },
      grain,
      selection,
      selection.coarseSpacing * 10,
    )
    expect(grazing).toBeCloseTo(continuous, 12)
    // Front-facing footprint (unitsPerPixel) at a boundary: no fade at all.
    const boundary = grainOctaveForTarget(2 / 64)
    const front = grainCellShadeFactor(
      0.47,
      { x: 3.3, y: 1.1 },
      grain,
      boundary,
      boundary.target / 2,
    )
    expect(front).toBe(
      grainShadeFactor(
        0.47,
        bayer4x4Threshold(
          Math.floor(3.3 / boundary.spacing),
          Math.floor(1.1 / boundary.spacing),
        ),
        grain,
      ),
    )
  })

  it('pitch ignores UV/part inputs and light rigs: matched depth+xy only', () => {
    const frame = resolveGrainFrame(perspectiveAt(), 600)
    const a = resolveGrainOctave(frame, 2, 9.25)
    const b = resolveGrainOctave(frame, 2, 9.25)
    expect(b).toEqual(a)
    // Same rest projection from differently sized parts at the same depth
    // shades identically (the function has no UV or part-size input).
    const xy = { x: -0.777, y: 2.5 }
    expect(grainCellShadeFactor(0.6, xy, grain, a, a.unitsPerPixel)).toBe(
      grainCellShadeFactor(0.6, xy, grain, b, a.unitsPerPixel),
    )
    // Sanitised cellPx: out-of-record values clamp into [1,6], NaN defaults.
    expect(resolveGrainOctave(frame, 100, 5).target).toBeCloseTo(
      6 * grainFrameUnitsPerPixel(frame, 5),
      12,
    )
    expect(resolveGrainOctave(frame, Number.NaN, 5).target).toBeCloseTo(
      2 * grainFrameUnitsPerPixel(frame, 5),
      12,
    )
  })

  it('shared frame uniforms update in place and invalid frames fall back', () => {
    const lighting = createDitheredLightingState(true)
    lighting.setRig(resolveLightingRig({ grain: { cellPx: 2, strength: 1, bands: 3 } }))
    const material = createDitheredLightingMaterial({
      name: 'm',
      color: new THREE.Color(0.5, 0.5, 0.5),
      opacity: 1,
      transparent: false,
      texture: null,
      lighting,
    })
    expect(material.uniforms.uGrainFrameValid).toBeDefined()
    expect(material.uniforms.uGrainFrameValid.value).toBe(0)
    const pUniform = material.uniforms.uGrainProjectionScale
    const hUniform = material.uniforms.uGrainLogicalHeight

    const frame = resolveGrainFrame(perspectiveAt(50), 900)
    lighting.setGrainFrame(frame)
    expect(material.uniforms.uGrainProjectionScale.value).toBeCloseTo(
      frame.projectionScale,
      12,
    )
    expect(material.uniforms.uGrainLogicalHeight.value).toBe(900)
    expect(material.uniforms.uGrainOrthographic.value).toBe(0)
    expect(material.uniforms.uGrainFrameValid.value).toBe(1)
    // Same uniform objects after further updates (no per-frame allocation).
    lighting.setGrainFrame(resolveGrainFrame(orthoCamera(2), 480))
    expect(material.uniforms.uGrainProjectionScale).toBe(pUniform)
    expect(material.uniforms.uGrainLogicalHeight).toBe(hUniform)
    expect(material.uniforms.uGrainOrthographic.value).toBe(1)
    expect(material.uniforms.uGrainLogicalHeight.value).toBe(480)

    lighting.setGrainFrame({ projectionScale: 0, logicalHeight: 0, orthographic: false, valid: false })
    expect(material.uniforms.uGrainFrameValid.value).toBe(0)
    expect(material.uniforms.uGrainProjectionScale.value).toBe(1)
    expect(material.uniforms.uGrainLogicalHeight.value).toBe(1)
  })

  it('shader derives pitch from depth+projection and blends shaded levels', () => {
    const lighting = createDitheredLightingState(true)
    const material = createDitheredLightingMaterial({
      name: 'm',
      color: new THREE.Color(1, 1, 1),
      opacity: 1,
      transparent: false,
      texture: null,
      lighting,
    })
    const fragment = material.fragmentShader
    // Real projection + logical height, per-fragment depth, octave formula.
    expect(fragment).toContain('uGrainProjectionScale')
    expect(fragment).toContain('uGrainLogicalHeight')
    expect(fragment).toContain('uGrainOrthographic')
    expect(fragment).toContain('max(-vViewPosition.z, 0.0001)')
    expect(fragment).toContain('log(max(target * 64.0, 1e-8))')
    expect(fragment).toContain('smoothstep(1.0, 2.0, pixelsPerCell)')
    expect(fragment).toContain('projectedDerivX.x * projectedDerivY.y')
    // Derivatives are computed outside the plane-selection branches.
    const derivAt = fragment.indexOf('dFdx(vRestPosition)')
    const planeAt = fragment.indexOf('restNormal.x >= restNormal.y')
    expect(derivAt).toBeGreaterThanOrEqual(0)
    expect(planeAt).toBeGreaterThan(derivAt)
    // Inactive profile keeps legacy cells; frame data never enters the rig.
    expect(fragment).toContain('floor(clampedUv * uTextureSize)')
    expect(fragment).toContain('vDitherPosition.xz')
  })
})

describe('camera-locked sun direction (L05)', () => {
  const color: [number, number, number] = [255, 244, 230]
  const worldDir = { x: 6, y: 10, z: 8 }

  function pose(
    position: readonly [number, number, number],
    target: readonly [number, number, number] = [0, 0, 0],
    up: readonly [number, number, number] = [0, 1, 0],
    orthographic = false,
  ): { camera: THREE.Camera; viewMatrix: THREE.Matrix4 } {
    const camera = orthographic
      ? new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 1000)
      : new THREE.PerspectiveCamera(45, 1, 0.1, 1000)
    camera.up.set(up[0], up[1], up[2])
    camera.position.set(position[0], position[1], position[2])
    camera.lookAt(target[0], target[1], target[2])
    camera.updateMatrixWorld()
    return { camera, viewMatrix: camera.matrixWorldInverse.clone() }
  }

  function angleBetween(
    a: readonly [number, number, number],
    b: { x: number; y: number; z: number },
  ): number {
    const dot =
      (a[0] * b.x + a[1] * b.y + a[2] * b.z) /
      (Math.hypot(...a) * Math.hypot(b.x, b.y, b.z))
    return Math.acos(Math.min(1, Math.max(-1, dot)))
  }

  it('rig resolves world by default and camera only with a record', () => {
    expect(resolveLightingRig(undefined).directionSpace).toBe('world')
    expect(resolveLightingRig({}).directionSpace).toBe('world')
    expect(resolveLightingRig({
      directional: { color, intensity: 1, direction: worldDir },
    }).directionSpace).toBe('world')
    expect(resolveLightingRig({
      directional: { color, intensity: 1, direction: worldDir },
      directionSpace: 'camera',
    }).directionSpace).toBe('camera')
    // Camera space without a directional record is not persistable
    // (P02); resolution defensively keeps the legacy world basis.
    expect(resolveLightingRig({
      directionSpace: 'camera',
    }).directionSpace).toBe('world')
  })

  it('shared uniform flips with the rig and rides every material', () => {
    const lighting = createDitheredLightingState(true)
    expect(lighting.uDirectionSpaceCamera.value).toBe(0)
    const make = () => createDitheredLightingMaterial({
      name: 'm',
      color: new THREE.Color(0.5, 0.5, 0.5),
      opacity: 1,
      transparent: false,
      texture: null,
      lighting,
    })
    const material = make()
    // Same uniform object, shared by all materials from this state.
    expect(material.uniforms.uDirectionSpaceCamera).toBe(
      lighting.uDirectionSpaceCamera,
    )
    lighting.setRig(resolveLightingRig({
      directional: { color, intensity: 1, direction: worldDir },
      directionSpace: 'camera',
    }))
    expect(lighting.uDirectionSpaceCamera.value).toBe(1)
    expect(make().uniforms.uDirectionSpaceCamera.value).toBe(1)
    lighting.setRig(resolveLightingRig({
      directional: { color, intensity: 1, direction: worldDir },
    }))
    expect(lighting.uDirectionSpaceCamera.value).toBe(0)
  })

  it('shader transforms a world direction exactly once; locked used directly', () => {
    const material = createDitheredLightingMaterial({
      name: 'm',
      color: new THREE.Color(0.5, 0.5, 0.5),
      opacity: 1,
      transparent: false,
      texture: null,
      lighting: createDitheredLightingState(true),
    })
    const shader = material.fragmentShader
    expect(shader).toContain('uniform float uDirectionSpaceCamera;')
    expect(shader).toContain('normalize(uLightDirection)')
    // Exactly one world→view transform of the key direction.
    expect(shader.split('mat3(viewMatrix) * uLightDirection').length - 1).toBe(1)
    const branch = shader.indexOf('uDirectionSpaceCamera > 0.5')
    const direct = shader.indexOf('normalize(uLightDirection)')
    const world = shader.indexOf('normalize(mat3(viewMatrix) * uLightDirection)')
    expect(branch).toBeGreaterThanOrEqual(0)
    expect(branch).toBeLessThan(direct)
    expect(direct).toBeLessThan(world)
    // Point lights stay world-based (translated by viewMatrix inside
    // their own term, unchanged by the lock).
    expect(shader).toContain('normalize(mat3(viewMatrix) * lightDirWorld)')
    expect(shader).toContain('uPointPositions[i] - vWorldPosition')
  })

  it('CPU mirror: world uses view rotation once; locked is view-constant', () => {
    const oblique = pose([8, 5, 9])
    const orbited = pose([-9, 3, 4])
    const worldRig = resolveLightingRig({
      directional: { color, intensity: 1, direction: worldDir },
    })
    const lockedRig = resolveLightingRig({
      directional: { color, intensity: 1, direction: worldDir },
      directionSpace: 'camera',
    })
    // World mirror equals a direct transformDirection of the rig key.
    const expected = new THREE.Vector3(...worldRig.lightDirection)
      .transformDirection(oblique.viewMatrix)
    const mirrored = resolveViewLightDirection(worldRig, oblique.viewMatrix)
    expect(angleBetween(mirrored, { x: expected.x, y: expected.y, z: expected.z }))
      .toBeLessThanOrEqual(1e-5)
    // Locked mirror is the saved vector under every orbit.
    for (const { viewMatrix } of [oblique, orbited]) {
      const view = resolveViewLightDirection(lockedRig, viewMatrix)
      expect(angleBetween(view, worldDir)).toBeLessThanOrEqual(1e-5)
    }
    // World mirror rotates under orbit.
    expect(angleBetween(
      resolveViewLightDirection(worldRig, oblique.viewMatrix),
      (() => {
        const v = resolveViewLightDirection(worldRig, orbited.viewMatrix)
        return { x: v[0], y: v[1], z: v[2] }
      })(),
    )).toBeGreaterThan(0.1)
  })

  it('translation and zoom never rotate either basis (both projections)', () => {
    const base = pose([8, 5, 9])
    const panned = pose([13, 11, 14], [5, 6, 5])
    const dollied = pose([4, 2.5, 4.5])
    const ortho = pose([8, 5, 9], [0, 0, 0], [0, 1, 0], true)
    const orthoCam = ortho.camera as THREE.OrthographicCamera
    orthoCam.zoom = 2.5
    orthoCam.updateProjectionMatrix()
    const rigs = [
      resolveLightingRig({ directional: { color, intensity: 1, direction: worldDir } }),
      resolveLightingRig({
        directional: { color, intensity: 1, direction: worldDir },
        directionSpace: 'camera',
      }),
    ]
    for (const rig of rigs) {
      const reference = resolveViewLightDirection(rig, base.viewMatrix)
      for (const moved of [panned, dollied, ortho]) {
        const view = resolveViewLightDirection(rig, moved.viewMatrix)
        expect(angleBetween(reference, { x: view[0], y: view[1], z: view[2] }))
          .toBeLessThanOrEqual(1e-5)
      }
    }
  })

  it('non-default up: locked stays direct, world uses the rolled view', () => {
    const rolled = pose([8, 5, 9], [0, 0, 0], [1, 0, 0])
    const lockedRig = resolveLightingRig({
      directional: { color, intensity: 1, direction: worldDir },
      directionSpace: 'camera',
    })
    const view = resolveViewLightDirection(lockedRig, rolled.viewMatrix)
    expect(angleBetween(view, worldDir)).toBeLessThanOrEqual(1e-5)
    // Orthographic rolled pose resolves identically (projection-free).
    const rolledOrtho = pose([8, 5, 9], [0, 0, 0], [1, 0, 0], true)
    const orthoView = resolveViewLightDirection(lockedRig, rolledOrtho.viewMatrix)
    expect(angleBetween(view, { x: orthoView[0], y: orthoView[1], z: orthoView[2] }))
      .toBeLessThanOrEqual(1e-5)
  })

  it('DocumentScene sync + preview carry the basis through shared uniforms', () => {
    const doc = createProject({
      id: 'p-lock',
      name: 'Lock',
      parts: [createPart({
        id: 'part-cube',
        name: 'Cube',
        mesh: createBoxMesh({ idPrefix: 'part-cube' }),
      })],
      presentation: {
        directional: { color, intensity: 1, direction: { x: 0, y: 0, z: 5 } },
        directionSpace: 'camera',
        pointLights: [
          {
            id: 'point-1',
            color: [255, 180, 90],
            position: { x: 3, y: 1, z: -2 },
            intensity: 2,
            range: 12,
          },
        ],
      },
    })
    const scene = new DocumentScene({})
    scene.sync(doc)
    const readUniforms = (): { space: number; dir: [number, number, number] } => {
      let found: { space: number; dir: [number, number, number] } | null = null
      scene.root.traverse((object) => {
        const raw = (object as THREE.Mesh).material as
          | THREE.Material
          | readonly THREE.Material[]
          | undefined
        const materials = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]
        for (const material of materials) {
          const uniforms = (material as THREE.ShaderMaterial).uniforms
          const dir = uniforms?.uLightDirection?.value as THREE.Vector3 | undefined
          const space = uniforms?.uDirectionSpaceCamera?.value as number | undefined
          if (dir !== undefined && space !== undefined) {
            found = { space, dir: [dir.x, dir.y, dir.z] }
          }
        }
      })
      expect(found).not.toBeNull()
      return found!
    }
    // Locked: saved camera-basis vector + space flag on the materials.
    expect(readUniforms()).toEqual({ space: 1, dir: [0, 0, 1] })
    // P03 preview (uniform-only) flips the basis without a resync.
    scene.previewLightingRig(resolveLightingRig({
      directional: { color, intensity: 1, direction: { x: 5, y: 0, z: 0 } },
    }))
    expect(readUniforms()).toEqual({ space: 0, dir: [1, 0, 0] })
    // Point light ids/positions ride the rig unchanged by the lock.
    const rig = resolveLightingRig(doc.presentation)
    expect(rig.pointLights).toEqual([{
      id: 'point-1',
      color: rig.pointLights[0].color,
      position: [3, 1, -2],
      intensity: 2,
      range: 12,
    }])
  })
})

describe('glow pass (M10)', () => {
  function buffer(w: number, h: number, fill: (x: number, y: number) => [number, number, number, number]): Uint8Array {
    const out = new Uint8Array(w * h * 4)
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      const [r, g, b, a] = fill(x, y)
      out[i] = r; out[i + 1] = g; out[i + 2] = b; out[i + 3] = a
    }
    return out
  }

  it('bright emissive pixel casts a measurable halo over black; alpha preserved', () => {
    const inEngine = (x: number, y: number) => x >= 14 && x <= 17 && y >= 14 && y <= 17
    const src = buffer(32, 32, (x, y) => (inEngine(x, y) ? [255, 180, 90, 200] : [0, 0, 0, 200]))
    const report = applyGlowPass(src, 32, 32)
    expect(report.applied).toBe(true)
    expect(report.requested).toBe(true)
    const px = (x: number, y: number) => src[(y * 32 + x) * 4]
    expect(px(18, 16)).toBeGreaterThan(0)
    expect(px(16, 18)).toBeGreaterThan(0)
    expect(px(2, 2)).toBe(0)
    for (let i = 3; i < src.length; i += 4) expect(src[i]).toBe(200)
    expect(px(16, 16)).toBe(255)
  })

  it('matte control below threshold stays byte-identical', () => {
    const src = buffer(16, 16, () => [120, 120, 120, 255])
    const before = new Uint8Array(src)
    const report = applyGlowPass(src, 16, 16)
    expect(report.applied).toBe(true)
    expect(src).toEqual(before)
  })

  it('reports unavailable targets without touching pixels', () => {
    const src = buffer(2, 2, () => [255, 255, 255, 255])
    const before = new Uint8Array(src)
    const report = applyGlowPass(src, 2, 2)
    expect(report.applied).toBe(false)
    expect(report.reason).toBe('target-too-small')
    expect(src).toEqual(before)
  })

  it('disabled resolve leaves the legacy default off', () => {
    expect(resolveGlowEnabled(undefined)).toBe(false)
    expect(resolveGlowEnabled({})).toBe(false)
    expect(resolveGlowEnabled({ glow: true })).toBe(true)
    expect(resolveGlowEnabled({ glow: false })).toBe(false)
  })
})

describe('cinematic tone rig and shader (R05)', () => {
  const record = {
    blackPoint: 0.1,
    shadowFloor: 0.05,
    exposure: 1.5,
    shoulder: 0.5,
    bands: 6,
    strength: 0.75,
    cellPx: 3,
    anchor: 'screen' as const,
    localCoupling: 'legacy' as const,
  }

  it('absent cinematic record resolves null; legacy rig fields unchanged', () => {
    const rig = resolveLightingRig(undefined)
    expect(rig.cinematicTone).toBeNull()
    expect(rig.ambientFloor).toBe(DITHER_AMBIENT_FLOOR)
    expect(rig.directionalIntensity).toBe(1)
    expect(rig.grain).toBeNull()
    const disabled = resolveLightingRig(undefined, {
      cinematicTone: { ...record, enabled: false },
    })
    expect(disabled.cinematicTone).toBeNull()
  })

  it('record resolves sanitized through the rig options', () => {
    const rig = resolveLightingRig(undefined, { cinematicTone: record })
    expect(rig.cinematicTone).toMatchObject({
      blackPoint: 0.1,
      shadowFloor: 0.05,
      exposure: 1.5,
      shoulder: 0.5,
      bands: 6,
      strength: 0.75,
      cellPx: 3,
      anchor: 'screen',
      localCoupling: 'legacy',
    })
    const lighting = createDitheredLightingState(true)
    lighting.setRig({ ...rig, cinematicTone: undefined })
    expect(lighting.uCinematicActive.value).toBe(0)
  })

  it('state defaults inactive, syncs from the rig, clears back to legacy', () => {
    const lighting = createDitheredLightingState(true)
    expect(lighting.uCinematicActive.value).toBe(0)
    expect(lighting.uCinematicExposure.value).toBe(1)
    lighting.setRig(resolveLightingRig(undefined, { cinematicTone: record }))
    expect(lighting.uCinematicActive.value).toBe(1)
    expect(lighting.uCinematicBlackPoint.value).toBeCloseTo(0.1, 12)
    expect(lighting.uCinematicShadowFloor.value).toBeCloseTo(0.05, 12)
    expect(lighting.uCinematicExposure.value).toBeCloseTo(1.5, 12)
    expect(lighting.uCinematicShoulder.value).toBeCloseTo(0.5, 12)
    expect(lighting.uCinematicBands.value).toBe(6)
    expect(lighting.uCinematicStrength.value).toBeCloseTo(0.75, 12)
    expect(lighting.uCinematicCellPx.value).toBe(3)
    expect(lighting.uCinematicAnchor.value).toBe(1)
    expect(lighting.uCinematicLocalCoupling.value).toBe(1)
    lighting.setRig(resolveLightingRig(undefined))
    expect(lighting.uCinematicActive.value).toBe(0)
    expect(lighting.uCinematicBands.value).toBe(8)
    expect(lighting.uCinematicAnchor.value).toBe(0)
    expect(lighting.uCinematicLocalCoupling.value).toBe(0)
  })

  it('setCinematicTone resolves and clears; screen height sanitizes', () => {
    const lighting = createDitheredLightingState(true)
    lighting.setCinematicTone({ anchor: 'rest', localCoupling: 'independent' })
    expect(lighting.uCinematicActive.value).toBe(1)
    expect(lighting.uCinematicAnchor.value).toBe(0)
    expect(lighting.uCinematicLocalCoupling.value).toBe(0)
    lighting.setCinematicTone(null)
    expect(lighting.uCinematicActive.value).toBe(0)
    lighting.setCinematicScreenHeight(720)
    expect(lighting.uCinematicScreenHeight.value).toBe(720)
    lighting.setCinematicScreenHeight(Number.NaN)
    expect(lighting.uCinematicScreenHeight.value).toBe(0)
    lighting.setCinematicScreenHeight(0.5)
    expect(lighting.uCinematicScreenHeight.value).toBe(0)
  })

  it('materials share cinematic uniforms and bind per-material overrides', () => {
    const lighting = createDitheredLightingState(true)
    const plain = createDitheredLightingMaterial({
      name: 'plain', color: new THREE.Color(1, 1, 1), opacity: 1,
      transparent: false, texture: null, lighting,
    })
    expect(plain.uniforms.uCinematicActive.value).toBe(lighting.uCinematicActive.value)
    expect(plain.uniforms.uCinematicBands.value).toBe(lighting.uCinematicBands.value)
    expect(plain.uniforms.uCinematicEmissiveBypass.value).toBe(1)
    expect(plain.uniforms.uCinematicLocalIsolation.value).toBe(0)
    expect(plain.uniforms.uCinematicMatBands.value).toBe(0)
    expect(plain.uniforms.uCinematicMatStrength.value).toBe(-1)
    const overridden = createDitheredLightingMaterial({
      name: 'override', color: new THREE.Color(1, 1, 1), opacity: 1,
      transparent: false, texture: null, lighting,
      cinematic: {
        emissiveBypass: false,
        localLightIsolation: true,
        bands: 4,
        strength: 0.25,
      },
    })
    expect(overridden.uniforms.uCinematicEmissiveBypass.value).toBe(0)
    expect(overridden.uniforms.uCinematicLocalIsolation.value).toBe(1)
    expect(overridden.uniforms.uCinematicMatBands.value).toBe(4)
    expect(overridden.uniforms.uCinematicMatStrength.value).toBeCloseTo(0.25, 12)
    expect(lighting.uCinematicBands.value).toBe(8)
  })

  it('shader keeps the legacy final colour verbatim and gates the branch', () => {
    const material = createDitheredLightingMaterial({
      name: 'm', color: new THREE.Color(1, 1, 1), opacity: 1,
      transparent: false, texture: null,
      lighting: createDitheredLightingState(true),
    })
    const fragment = material.fragmentShader
    expect(fragment).toContain(
      'vec3 litFinalColor = diffuseColor.rgb * physicalDiffuseScale * litVec + physicalSpec * uDirectionalIntensity + typedSpecVec + uEmissive;',
    )
    expect(fragment).toContain('gl_FragColor = vec4(litFinalColor, effAlpha);')
    expect(fragment).toContain('uniform float uCinematicActive;')
    expect(fragment).toContain('LOWPOLY_CINEMATIC_TONE_ACTIVE')
    expect(fragment).toContain('cinematicToneQuantize(')
    expect(fragment).toContain('if (uCinematicActive > 0.5)')
    expect(fragment).toContain('uCinematicAnchor > 0.5')
    expect(fragment).toContain('vRestPosition.zy')
    expect(fragment).toContain('uCinematicLocalCoupling > 0.5 ? pointCoupling : 1.0')
    expect(fragment).toContain('uCinematicEmissiveBypass > 0.5')
    expect(fragment).toContain('uCinematicLocalIsolation < 0.5')
    const typedAt = fragment.indexOf('litVec += typedLightVec;')
    const branchAt = fragment.indexOf('if (uCinematicActive > 0.5)')
    const displayAt = fragment.indexOf('#include <tonemapping_fragment>')
    expect(typedAt).toBeGreaterThan(-1)
    expect(branchAt).toBeGreaterThan(typedAt)
    expect(displayAt).toBeGreaterThan(branchAt)
    expect(fragment).toContain('float pointCoupling = uGrainProfileActive > 0.5')
  })

  it('isolation splits typed specular: local gated, directional kept (repair)', () => {
    const material = createDitheredLightingMaterial({
      name: 'm', color: new THREE.Color(1, 1, 1), opacity: 1,
      transparent: false, texture: null,
      lighting: createDitheredLightingState(true),
    })
    const fragment = material.fragmentShader
    // The inactive legacy result still uses the mixed accumulator verbatim.
    expect(fragment).toContain(
      'vec3 litFinalColor = diffuseColor.rgb * physicalDiffuseScale * litVec + physicalSpec * uDirectionalIntensity + typedSpecVec + uEmissive;',
    )
    // Cinematic branch: defaults to the mixed sum, recomputes a
    // directional-only sum under isolation (same typed-directional
    // specular formula/guards), and the final colour uses the split.
    expect(fragment).toContain('vec3 cineTypedSpecVec = typedSpecVec;')
    expect(fragment).toContain('if (uCinematicLocalIsolation > 0.5)')
    expect(fragment).toContain('cineTypedSpecVec = vec3(0.0);')
    expect(fragment).toContain('uTypedDirDirections[cineDirI]')
    expect(fragment).toContain('uTypedDirColors[cineDirI]')
    expect(fragment).toContain(
      'cineTypedSpecVec += specColor * (cineDirSp * uMetallic * 1.2)',
    )
    expect(fragment).toContain('+ cineTypedSpecVec + cineEmissive;')
    // The recomputation sits inside the cinematic branch, after diffuse
    // gating and before the display-conversion includes.
    const gateAt = fragment.indexOf('uCinematicLocalIsolation < 0.5')
    const splitAt = fragment.indexOf('vec3 cineTypedSpecVec = typedSpecVec;')
    const finalAt = fragment.indexOf('+ cineTypedSpecVec + cineEmissive;')
    const displayAt = fragment.indexOf('#include <tonemapping_fragment>')
    expect(gateAt).toBeGreaterThan(-1)
    expect(splitAt).toBeGreaterThan(gateAt)
    expect(finalAt).toBeGreaterThan(splitAt)
    expect(displayAt).toBeGreaterThan(finalAt)
    // Bounded loop over the typed-directional pool only.
    expect(fragment).toContain('for (int cineDirI = 0; cineDirI < 4; cineDirI++)')
  })

  it('legacy fixtures unchanged when cinematic absent (rig + uniforms)', () => {
    const lighting = createDitheredLightingState(true)
    lighting.setRig(resolveLightingRig({
      ambient: { color: [255, 0, 0], intensity: 0.25 },
      directional: { color: [255, 255, 255], intensity: 2, direction: { x: 0, y: 3, z: 4 } },
    }))
    expect(lighting.uAmbientIntensity.value).toBe(0.25)
    expect(lighting.uDirectionalIntensity.value).toBe(2)
    expect(lighting.uAmbientFloor.value).toBe(0)
    expect(lighting.uGrainProfileActive.value).toBe(0)
    expect(lighting.uCinematicActive.value).toBe(0)
    const material = createDitheredLightingMaterial({
      name: 'm', color: new THREE.Color(0.5, 0.5, 0.5), opacity: 1,
      transparent: false, texture: null, lighting,
    })
    expect(material.uniforms.uDitherEnabled.value).toBe(1)
    expect(material.uniforms.uBandCount.value).toBe(DITHER_BAND_COUNT)
    expect(material.uniforms.uContinuousLighting.value).toBe(0)
  })
})

describe('DPR-correct cinematic screen-anchor cells (3.16)', () => {
  const toneRecord = {
    cellPx: 3,
    anchor: 'screen' as const,
    exposure: 2,
  }
  const toneProject = () =>
    createProject({
      parts: [createPart({
        id: 'part-tone',
        name: 'Tone box',
        mesh: createBoxMesh({ idPrefix: 'part-tone' }),
      })],
      presentation: { cinematicTone: toneRecord, orderedFog: { cellPx: 3 } },
    })
  const capturedUniforms = (scene: DocumentScene): Record<string, { value: unknown }> => {
    const partObject = scene.getPartObject('part-tone')!
    return (partObject.materials[0] as THREE.ShaderMaterial).uniforms as Record<
      string,
      { value: unknown }
    >
  }
  // Mirrors the exact GLSL expressions asserted below (logical pixels,
  // top-left origin via logical-height Y-flip, clamped cellPx).
  const logicalScreenCell = (
    deviceX: number,
    deviceY: number,
    pixelRatio: number,
    cellPx: number,
    logicalHeight: number,
  ): [number, number] => {
    const ratio = Math.min(16, Math.max(0.05, pixelRatio))
    const logicalX = deviceX / ratio
    const logicalY = deviceY / ratio
    const flippedY = logicalHeight > 0.5 ? logicalHeight - logicalY : logicalY
    const cell = Math.min(16, Math.max(1, cellPx))
    return [Math.floor(logicalX / cell), Math.floor(flippedY / cell)]
  }

  it('pixel ratio defaults to 1, sanitizes, survives rig writes, and is shared by materials', () => {
    const lighting = createDitheredLightingState(true)
    expect(lighting.uCinematicPixelRatio.value).toBe(1)
    lighting.setCinematicPixelRatio(2)
    lighting.setCinematicScreenHeight(720)
    expect(lighting.uCinematicPixelRatio.value).toBe(2)
    // Host frame state survives rig/tone writes (same contract as R06 fog).
    lighting.setRig(resolveLightingRig(undefined, { cinematicTone: toneRecord }))
    expect(lighting.uCinematicPixelRatio.value).toBe(2)
    expect(lighting.uCinematicScreenHeight.value).toBe(720)
    lighting.setCinematicTone(null)
    expect(lighting.uCinematicActive.value).toBe(0)
    expect(lighting.uCinematicPixelRatio.value).toBe(2)
    lighting.setCinematicPixelRatio(0)
    expect(lighting.uCinematicPixelRatio.value).toBe(1)
    lighting.setCinematicPixelRatio(Number.NaN)
    expect(lighting.uCinematicPixelRatio.value).toBe(1)
    lighting.setCinematicPixelRatio(0.01)
    expect(lighting.uCinematicPixelRatio.value).toBe(0.05)
    lighting.setCinematicPixelRatio(99)
    expect(lighting.uCinematicPixelRatio.value).toBe(16)
    lighting.setCinematicPixelRatio(1.5)
    expect(lighting.uCinematicPixelRatio.value).toBe(1.5)
    const material = createDitheredLightingMaterial({
      name: 'm', color: new THREE.Color(1, 1, 1), opacity: 1,
      transparent: false, texture: null, lighting,
    })
    expect(material.uniforms.uCinematicPixelRatio.value).toBe(lighting.uCinematicPixelRatio.value)
    expect(material.fragmentShader).toContain('uniform float uCinematicPixelRatio;')
  })

  it('shader divides device gl_FragCoord by pixel ratio before logical flip and cell floor', () => {
    const material = createDitheredLightingMaterial({
      name: 'm', color: new THREE.Color(1, 1, 1), opacity: 1,
      transparent: false, texture: null,
      lighting: createDitheredLightingState(true),
    })
    const fragment = material.fragmentShader
    expect(fragment).toContain('uniform float uCinematicPixelRatio;')
    expect(fragment).toContain('float cinePixelRatio = clamp(uCinematicPixelRatio, 0.05, 16.0);')
    expect(fragment).toContain('vec2 cineLogical = gl_FragCoord.xy / cinePixelRatio;')
    expect(fragment).toContain('? (uCinematicScreenHeight - cineLogical.y)')
    expect(fragment).toContain(': cineLogical.y;')
    expect(fragment).toContain(
      'vec2 cineCell = floor(vec2(cineLogical.x, cinePixelY) / clamp(uCinematicCellPx, 1.0, 16.0));',
    )
    const activeAt = fragment.indexOf('if (uCinematicActive > 0.5)')
    const anchorAt = fragment.indexOf('if (uCinematicAnchor > 0.5)')
    const restAt = fragment.indexOf('} else {', anchorAt)
    expect(anchorAt).toBeGreaterThan(activeAt)
    expect(fragment.indexOf('vec2 cineLogical =')).toBeGreaterThan(anchorAt)
    expect(fragment.indexOf('vec2 cineLogical =')).toBeLessThan(restAt)
    // Same logical-cell convention as R06 ordered fog (which adds its (1,2) phase).
    expect(fragment).toContain('float fogPixelRatio = clamp(uOrderedFogPixelRatio, 0.05, 16.0);')
    expect(fragment).toContain('vec2 fogLogical = gl_FragCoord.xy / fogPixelRatio;')
    expect(fragment).toContain('? (uOrderedFogScreenHeight - fogLogical.y)')
  })

  it('headless capture: active ratios 1 and 2 yield the same logical cell and threshold', () => {
    const scene = new DocumentScene({ ditheredLighting: true })
    scene.sync(toneProject())
    const uniforms = capturedUniforms(scene)
    expect(uniforms.uCinematicActive.value).toBe(1)
    expect(uniforms.uCinematicAnchor.value).toBe(1)
    expect(uniforms.uCinematicCellPx.value).toBe(3)
    expect(uniforms.uCinematicPixelRatio.value).toBe(1)

    // One fixed logical point (17.5, 31.25) in a 720px-tall viewport,
    // sampled at DPR 1 and 2 (device coords = logical * ratio).
    const logicalHeight = 720
    const logicalX = 17.5
    const logicalY = 31.25
    const cellForRatio = (ratio: number) => {
      scene.setCinematicScreenHeight(logicalHeight)
      scene.setCinematicPixelRatio(ratio)
      expect(uniforms.uCinematicPixelRatio.value).toBe(ratio)
      expect(uniforms.uCinematicScreenHeight.value).toBe(logicalHeight)
      return logicalScreenCell(
        logicalX * (uniforms.uCinematicPixelRatio.value as number),
        logicalY * (uniforms.uCinematicPixelRatio.value as number),
        uniforms.uCinematicPixelRatio.value as number,
        uniforms.uCinematicCellPx.value as number,
        uniforms.uCinematicScreenHeight.value as number,
      )
    }
    const at1 = cellForRatio(1)
    const at2 = cellForRatio(2)
    expect(at2).toEqual(at1)
    expect(bayer4x4Threshold(...at2)).toBe(bayer4x4Threshold(...at1))
    // Fog floors the same logical cell grid, adding only its documented
    // constant (1,2) Bayer decorrelation phase in the shader.
    expect((uniforms.uOrderedFogParamsB.value as THREE.Vector4).z).toBe(3)
    scene.setOrderedFogScreenHeight(logicalHeight)
    scene.setOrderedFogPixelRatio(2)
    const fogBaseCell2 = logicalScreenCell(
      logicalX * 2, logicalY * 2, 2,
      (uniforms.uOrderedFogParamsB.value as THREE.Vector4).z,
      uniforms.uOrderedFogScreenHeight.value as number,
    )
    expect(fogBaseCell2).toEqual(at2)
    expect(uniforms.uOrderedFogPixelRatio.value).toBe(2)
    scene.dispose()
  })

  it('legacy inactive path stays unchanged when a pixel ratio is pushed', () => {
    const scene = new DocumentScene({ ditheredLighting: true })
    scene.sync(createProject({
      parts: [createPart({
        id: 'part-tone',
        name: 'Tone box',
        mesh: createBoxMesh({ idPrefix: 'part-tone' }),
      })],
    }))
    const uniforms = capturedUniforms(scene)
    expect(uniforms.uCinematicActive.value).toBe(0)
    expect(uniforms.uCinematicPixelRatio.value).toBe(1)
    scene.setCinematicScreenHeight(720)
    scene.setCinematicPixelRatio(2)
    expect(uniforms.uCinematicActive.value).toBe(0)
    expect(uniforms.uCinematicPixelRatio.value).toBe(2)
    expect(uniforms.uCinematicScreenHeight.value).toBe(720)
    scene.dispose()
  })
})

describe('spotlight shadows in the resolved rig (R08)', () => {
  const DEG_TEST = Math.PI / 180
  const shadowSpot = {
    id: 'scan', kind: 'spot' as const, parentNodeId: null,
    position: { x: 0, y: 6, z: 8 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    enabled: true, intensity: 3, color: [255, 200, 100] as [number, number, number],
    range: 30, innerAngleDegrees: 15, outerAngleDegrees: 35,
    shadowEnabled: true, shadowWeight: 0.6,
  }
  const plainSpot = { ...shadowSpot, shadowEnabled: false, shadowWeight: undefined }
  const rect = {
    id: 'panel', kind: 'rectangular' as const, parentNodeId: null,
    position: { x: -2, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    enabled: true, intensity: 1, color: [120, 180, 255] as [number, number, number],
    range: 8, width: 3, height: 1.5,
  }
  const dummyTexture = () =>
    new THREE.DataTexture(new Float32Array(4), 2, 2, THREE.RedFormat, THREE.FloatType)

  it('legacy rigs resolve no shadow plan and inactive defaults', () => {
    const rig = resolveLightingRig(undefined, { typedLights: [plainSpot] })
    expect(rig.spotShadow).toBeNull()
    expect(resolveLightingRig(undefined).spotShadow).toBeNull()
    const lighting = createDitheredLightingState(true)
    expect(lighting.uSpotShadowActive.value).toBe(0)
    expect(lighting.uSpotShadowSlot.value).toBe(-1)
    expect(lighting.uSpotShadowMap.value).toBeNull()
    expect(lighting.uSpotShadowStrength.value).toBe(1)
    expect(lighting.spotShadowLightId()).toBeNull()
  })

  it('resolves the plan with slot, strength and report; over-budget spots reported', () => {
    const second = { ...shadowSpot, id: 'scan-2', position: { x: 4, y: 6, z: 8 } }
    const rig = resolveLightingRig(undefined, { typedLights: [shadowSpot, second] })
    expect(rig.spotShadow?.lightId).toBe('scan')
    expect(rig.spotShadow?.slotIndex).toBe(0)
    expect(rig.spotShadow?.sampling.strength).toBeCloseTo(0.6, 12)
    expect(rig.spotShadow?.lamp.position).toEqual([0, 6, 8])
    expect(rig.spotShadow?.lamp.range).toBe(30)
    expect(rig.spotShadow?.report.droppedOverBudget).toEqual([
      expect.objectContaining({ id: 'scan-2' }),
    ])
    // Both spots still illuminate through their typed slots.
    expect(rig.typedLights?.map((l) => l.id)).toEqual(['scan', 'scan-2'])
  })

  it('slot index follows typed-slot order (rect first pushes the shadow spot to 1)', () => {
    const rig = resolveLightingRig(undefined, { typedLights: [rect, shadowSpot] })
    expect(rig.spotShadow?.slotIndex).toBe(1)
    const lighting = createDitheredLightingState(true)
    lighting.setRig(rig)
    lighting.setSpotShadowTexture(dummyTexture())
    expect(lighting.uSpotShadowSlot.value).toBe(1)
    expect(lighting.uTypedMeta.value[1]!.x).toBe(2) // spot kind code at slot 1
  })

  it('parented shadow spots need a resolved world pose (no guessed casts)', () => {
    const parented = { ...shadowSpot, parentNodeId: 'pod' }
    const unresolved = resolveLightingRig(undefined, { typedLights: [parented] })
    expect(unresolved.typedLights).toEqual([])
    expect(unresolved.spotShadow).toBeNull()
    const resolved = resolveLightingRig(undefined, {
      typedLights: [parented],
      worldMatrixForNodeId: () =>
        new THREE.Matrix4().makeTranslation(10, 0, 0).elements,
    })
    expect(resolved.spotShadow?.lamp.position).toEqual([10, 6, 8])
  })

  it('state stays inactive until a texture is bound, then activates and clears', () => {
    const lighting = createDitheredLightingState(true)
    lighting.setRig(resolveLightingRig(undefined, {
      typedLights: [shadowSpot],
      spotShadow: { softness: 0.75, atlasSize: 128, biasScale: 2, normalBiasScale: 3, baseBiasMeters: 0.01 },
    }))
    // Plan present but no depth bound yet: graceful lit fallback.
    expect(lighting.uSpotShadowActive.value).toBe(0)
    expect(lighting.spotShadowLightId()).toBe('scan')
    expect(lighting.uSpotShadowSlot.value).toBe(0)
    expect(lighting.uSpotShadowStrength.value).toBeCloseTo(0.6, 12)
    expect(lighting.uSpotShadowParams.value.y).toBe(30) // far = range
    expect(lighting.uSpotShadowParams.value.z).toBeCloseTo(Math.tan(35 * DEG_TEST), 12)
    expect(lighting.uSpotShadowParams.value.w).toBeCloseTo(1 / 128, 12)
    expect(lighting.uSpotShadowBias.value.x).toBe(2)
    expect(lighting.uSpotShadowBias.value.y).toBe(3)
    expect(lighting.uSpotShadowBias.value.z).toBeCloseTo(0.01, 12)
    expect(lighting.uSpotShadowBias.value.w).toBeCloseTo(3, 12) // 0.75 * 4 texels

    const texture = dummyTexture()
    lighting.setSpotShadowTexture(texture)
    expect(lighting.uSpotShadowMap.value).toBe(texture)
    expect(lighting.uSpotShadowActive.value).toBe(1)

    lighting.setSpotShadowTexture(null)
    expect(lighting.uSpotShadowActive.value).toBe(0)

    lighting.setRig(resolveLightingRig(undefined))
    expect(lighting.uSpotShadowActive.value).toBe(0)
    expect(lighting.uSpotShadowSlot.value).toBe(-1)
    expect(lighting.spotShadowLightId()).toBeNull()
  })

  it('rig-less plan setter activates with a bound texture and clears', () => {
    const lighting = createDitheredLightingState(true)
    const rig = resolveLightingRig(undefined, { typedLights: [shadowSpot] })
    lighting.setSpotShadowTexture(dummyTexture())
    lighting.setSpotShadowPlan(rig.spotShadow ?? null)
    expect(lighting.uSpotShadowActive.value).toBe(1)
    lighting.setSpotShadowPlan(null)
    expect(lighting.uSpotShadowActive.value).toBe(0)
    expect(lighting.spotShadowLightId()).toBeNull()
  })

  it('materials share shadow uniforms; shader carries the gated factor', () => {
    const lighting = createDitheredLightingState(true)
    lighting.setRig(resolveLightingRig(undefined, { typedLights: [shadowSpot] }))
    const material = createDitheredLightingMaterial({
      name: 'm', color: new THREE.Color(0.5, 0.5, 0.5), opacity: 1,
      transparent: false, texture: null, lighting,
    })
    expect(material.uniforms.uSpotShadowMap.value).toBe(lighting.uSpotShadowMap.value)
    expect(material.uniforms.uSpotShadowParams.value).toBe(lighting.uSpotShadowParams.value)
    const fragment = material.fragmentShader
    expect(fragment).toContain('uniform sampler2D uSpotShadowMap;')
    expect(fragment).toContain('uniform int uSpotShadowSlot;')
    expect(fragment).toContain('LOWPOLY_SPOT_SHADOW_ACTIVE')
    expect(fragment).toContain('spotShadowVisibilityForSlot(i,')
    expect(fragment).toContain('cone * ndl * spotShadowVis')
    expect(fragment).toContain('cone * spotShadowVis')
    expect(fragment).toContain('dot(viewMatrix[0].xyz, surfaceNormal)')
    // Legacy final colour expression unchanged; R03 point line carries
    // only the R09 per-slot contact factor (1.0 when contact AO is
    // inactive — see the R09 wiring describe below).
    expect(fragment).toContain(
      'vec3 litFinalColor = diffuseColor.rgb * physicalDiffuseScale * litVec + physicalSpec * uDirectionalIntensity + typedSpecVec + uEmissive;',
    )
    expect(fragment).toContain('typedLightVec += color * (intensity * attenuation * ndl * contactAOSlotFactor(i));')
    // Shadow helper is defined before main() consumes it.
    expect(fragment.indexOf('float spotShadowVisibilityForSlot('))
      .toBeLessThan(fragment.indexOf('void main()'))
  })
})

describe('ordered fog in the resolved rig (R06)', () => {
  it('legacy rigs resolve no fog and inactive defaults', () => {
    expect(resolveLightingRig(undefined).orderedFog).toBeNull()
    expect(resolveLightingRig(undefined, {
      orderedFog: { ...RETRO_ORDERED_FOG_PRESET, enabled: false },
    }).orderedFog).toBeNull()
    const lighting = createDitheredLightingState(true)
    expect(lighting.uOrderedFogActive.value).toBe(0)
    expect(lighting.uOrderedFogScreenHeight.value).toBe(0)
    expect(lighting.uOrderedFogPixelRatio.value).toBe(1)
    expect(lighting.uOrderedFogTime.value).toBe(0)
    // Inactive pack carries the documented defaults (unbounded far sentinel).
    expect(lighting.uOrderedFogParamsA.value.w).toBe(ORDERED_FOG_UNBOUNDED_FAR)
    expect(lighting.uOrderedFogParamsB.value.x).toBe(4)
    expect(lighting.uOrderedFogAnchor.value).toBe(0)
    expect(lighting.uOrderedFogAlphaPolicy.value).toBe(0)
    expect(lighting.uOrderedFogBackground.value).toBe(0)
  })

  it('resolves the retro preset and packs uniforms; legacy rig clears', () => {
    const rig = resolveLightingRig(undefined, { orderedFog: RETRO_ORDERED_FOG_PRESET })
    expect(rig.orderedFog).toMatchObject({
      density: 0.06,
      heightDensity: 0.02,
      clearDistance: 2,
      farDistance: 40,
      levels: 4,
      orderedStrength: 0.9,
      cellPx: 2,
      anchor: 'screen',
      scattering: 1,
      alphaPolicy: 'preserve',
      backgroundPolicy: 'clear',
    })
    const lighting = createDitheredLightingState(true)
    lighting.setRig(rig)
    expect(lighting.uOrderedFogActive.value).toBe(1)
    expect(lighting.uOrderedFogParamsA.value.x).toBeCloseTo(0.06, 12)
    expect(lighting.uOrderedFogParamsA.value.y).toBeCloseTo(0.02, 12)
    expect(lighting.uOrderedFogParamsA.value.z).toBe(2)
    expect(lighting.uOrderedFogParamsA.value.w).toBe(40)
    expect(lighting.uOrderedFogParamsB.value.x).toBe(4)
    expect(lighting.uOrderedFogParamsB.value.y).toBeCloseTo(0.9, 12)
    expect(lighting.uOrderedFogParamsB.value.z).toBe(2)
    expect(lighting.uOrderedFogParamsC.value.z).toBe(1) // scattering
    // Tint is linear grey: below 0.5, channels equal.
    expect(lighting.uOrderedFogTint.value.r).toBeLessThan(0.5)
    expect(lighting.uOrderedFogTint.value.r).toBe(lighting.uOrderedFogTint.value.g)
    lighting.setRig(resolveLightingRig(undefined))
    expect(lighting.uOrderedFogActive.value).toBe(0)
  })

  it('rig-less setters activate, sanitize frame state, and clear', () => {
    const lighting = createDitheredLightingState(true)
    lighting.setOrderedFog(RETRO_ORDERED_FOG_PRESET)
    expect(lighting.uOrderedFogActive.value).toBe(1)
    lighting.setOrderedFogScreenHeight(720)
    expect(lighting.uOrderedFogScreenHeight.value).toBe(720)
    lighting.setOrderedFogScreenHeight(Number.NaN)
    expect(lighting.uOrderedFogScreenHeight.value).toBe(0)
    lighting.setOrderedFogPixelRatio(2)
    expect(lighting.uOrderedFogPixelRatio.value).toBe(2)
    lighting.setOrderedFogPixelRatio(0)
    expect(lighting.uOrderedFogPixelRatio.value).toBe(1)
    lighting.setOrderedFogTime(2.5)
    expect(lighting.uOrderedFogTime.value).toBe(2.5)
    lighting.setOrderedFogTime(Number.NaN)
    expect(lighting.uOrderedFogTime.value).toBe(0)
    // Frame state survives record changes (host state, not rig state).
    lighting.setOrderedFogScreenHeight(480)
    lighting.setOrderedFogPixelRatio(1.5)
    lighting.setOrderedFog(null)
    expect(lighting.uOrderedFogActive.value).toBe(0)
    expect(lighting.uOrderedFogScreenHeight.value).toBe(480)
    expect(lighting.uOrderedFogPixelRatio.value).toBe(1.5)
    // World anchor + policies pack as codes through the setter.
    lighting.setOrderedFog({
      anchor: 'world', alphaPolicy: 'coverage', backgroundPolicy: 'sky',
    })
    expect(lighting.uOrderedFogActive.value).toBe(1)
    expect(lighting.uOrderedFogAnchor.value).toBe(1)
    expect(lighting.uOrderedFogAlphaPolicy.value).toBe(1)
    expect(lighting.uOrderedFogBackground.value).toBe(1)
  })

  it('materials share fog uniforms; shader carries the gated branch', () => {
    const lighting = createDitheredLightingState(true)
    lighting.setRig(resolveLightingRig(undefined, { orderedFog: RETRO_ORDERED_FOG_PRESET }))
    const material = createDitheredLightingMaterial({
      name: 'm', color: new THREE.Color(0.5, 0.5, 0.5), opacity: 1,
      transparent: false, texture: null, lighting,
    })
    expect(material.uniforms.uOrderedFogActive.value).toBe(lighting.uOrderedFogActive.value)
    expect(material.uniforms.uOrderedFogParamsA.value).toBe(lighting.uOrderedFogParamsA.value)
    expect(material.uniforms.uOrderedFogTint.value).toBe(lighting.uOrderedFogTint.value)
    const fragment = material.fragmentShader
    expect(fragment).toContain('uniform float uOrderedFogActive;')
    expect(fragment).toContain('uniform vec4 uOrderedFogParamsA;')
    expect(fragment).toContain(ORDERED_FOG_SHADER_MARKER)
    expect(fragment).toContain('if (uOrderedFogActive > 0.5)')
    expect(fragment).toContain('orderedFogEvaluate(')
    expect(fragment).toContain('orderedFogMixedCoverage(')
    expect(fragment).toContain('orderedFogBayer4(fogCell)')
    // DPR-correct logical cells: device pixels divided by pixel ratio.
    expect(fragment).toContain('gl_FragCoord.xy / fogPixelRatio')
    expect(fragment).toContain('vec2(1.0, 2.0)')
    expect(fragment).toContain('cameraPosition')
    // World-anchor plane uses the unperturbed view normal.
    expect(fragment).toContain('vec3 fogViewNormal = normalize(vViewNormal);')
    // Fog helper defined before main; branch before final output.
    expect(fragment.indexOf('vec4 orderedFogEvaluate('))
      .toBeLessThan(fragment.indexOf('void main()'))
    const branchAt = fragment.indexOf('if (uOrderedFogActive > 0.5)')
    const outAt = fragment.indexOf('gl_FragColor = vec4(litFinalColor, effAlpha);')
    expect(branchAt).toBeGreaterThan(fragment.indexOf('void main()'))
    expect(branchAt).toBeLessThan(outAt)
    // Legacy final colour and output lines verbatim (inactive path).
    expect(fragment).toContain(
      'vec3 litFinalColor = diffuseColor.rgb * physicalDiffuseScale * litVec + physicalSpec * uDirectionalIntensity + typedSpecVec + uEmissive;',
    )
    expect(fragment).toContain('gl_FragColor = vec4(litFinalColor, effAlpha);')
    // R05 branch still precedes fog (tone before atmosphere).
    expect(fragment.indexOf('if (uCinematicActive > 0.5)')).toBeLessThan(branchAt)
    expect(fragment.indexOf('#include <tonemapping_fragment>')).toBeGreaterThan(outAt)
  })
})

describe('contact AO in the resolved rig (R09 wiring)', () => {
  it('legacy rigs resolve no contact AO and inactive defaults', () => {
    expect(resolveLightingRig(undefined).contactAO).toBeNull()
    expect(resolveLightingRig(undefined, { contactAO: { enabled: false } }).contactAO).toBeNull()
    const lighting = createDitheredLightingState(true)
    expect(lighting.uContactAOActive.value).toBe(0)
    expect(lighting.uContactAOScreenEnabled.value).toBe(0)
    expect(lighting.uContactAOBakedEnabled.value).toBe(0)
    expect(lighting.uContactAOBakedFactor.value).toBe(1)
    expect(lighting.uContactAODirectionalContact.value).toBe(1)
    expect(lighting.uContactAOContactFactors.value.every((f) => f === 1)).toBe(true)
    expect(lighting.uContactAOFieldTex.value).toBeNull()
    expect(ditheredLightingContactAOUniformVectors()).toBe(contactAOShaderBudget().uniformVectors)
  })

  it('resolves a record, packs uniforms, and capability fallback deactivates', () => {
    const rig = resolveLightingRig(undefined, { contactAO: { radiusMeters: 0.8, ambientStrength: 0.5 } })
    expect(rig.contactAO?.tier).toBe('contact-ao-half-res')
    const lighting = createDitheredLightingState(true)
    lighting.setRig(rig)
    expect(lighting.uContactAOActive.value).toBe(1)
    expect(lighting.uContactAOScreenEnabled.value).toBe(1)
    expect(lighting.uContactAOParamsA.value.x).toBeCloseTo(0.8, 12)
    expect(lighting.uContactAOParamsB.value.y).toBeCloseTo(0.5, 12)
    // Depth unavailable + no bake -> unavailable tier -> inactive.
    const fallback = resolveLightingRig(undefined, {
      contactAO: {},
      contactAOCapabilities: { depthAvailable: false, bakeAvailable: false },
    })
    expect(fallback.contactAO?.tier).toBe('contact-ao-unavailable')
    lighting.setRig(fallback)
    expect(lighting.uContactAOActive.value).toBe(0)
    expect(lighting.uContactAOScreenEnabled.value).toBe(0)
    lighting.setRig(resolveLightingRig(undefined))
    expect(lighting.uContactAOActive.value).toBe(0)
  })

  it('rig-less setters: field texture, viewport size, contact factors sanitize', () => {
    const lighting = createDitheredLightingState(true)
    lighting.setContactAO({ screenEnabled: true, bakeEnabled: true })
    expect(lighting.uContactAOActive.value).toBe(1)
    expect(lighting.uContactAOBakedEnabled.value).toBe(1)
    const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1)
    lighting.setContactAOFieldTexture(tex, 4, 2)
    expect(lighting.uContactAOFieldTex.value).toBe(tex)
    expect(lighting.uContactAOFieldSize.value.x).toBe(4)
    expect(lighting.uContactAOFieldSize.value.y).toBe(2)
    lighting.setContactAOViewportSize(800, 600)
    expect(lighting.uContactAOViewportSize.value.x).toBe(800)
    lighting.setContactAOViewportSize(Number.NaN, 600)
    expect(lighting.uContactAOViewportSize.value.x).toBe(0)
    lighting.setContactAOContactFactors({ typed: [0.25, Number.NaN], directional: 2 })
    expect(lighting.uContactAOContactFactors.value[0]).toBeCloseTo(0.25, 12)
    expect(lighting.uContactAOContactFactors.value[1]).toBe(1)
    expect(lighting.uContactAODirectionalContact.value).toBe(1)
    // Frame state survives plan changes; clearing texture zeroes size.
    lighting.setContactAO(null)
    expect(lighting.uContactAOActive.value).toBe(0)
    expect(lighting.uContactAOFieldSize.value.x).toBe(4)
    lighting.setContactAOFieldTexture(null)
    expect(lighting.uContactAOFieldSize.value.x).toBe(0)
  })

  it('shader: ambient-only AO insertion, per-slot contact in typed loop, emissive/spec verbatim', () => {
    const lighting = createDitheredLightingState(true)
    const material = createDitheredLightingMaterial({
      name: 'm', color: new THREE.Color(0.5, 0.5, 0.5), opacity: 1,
      transparent: false, texture: null, lighting,
      contactAO: { enabled: true, ambientWeight: 0.5 },
    })
    expect(material.uniforms.uContactAOActive.value).toBe(lighting.uContactAOActive.value)
    expect(material.uniforms.uContactAOMaterialAmbientWeight.value).toBeCloseTo(0.5, 12)
    const fragment = material.fragmentShader
    expect(fragment).toContain(CONTACT_AO_SHADER_MARKER)
    expect(fragment).toContain('uniform float uContactAOActive;')
    expect(fragment).toContain('uniform sampler2D uContactAOFieldTex;')
    expect(fragment).toContain('contactAOComposeAmbientFactor(')
    // Legacy ambient point: AO multiplies ambient only.
    expect(fragment).toContain('uAmbientColor * uAmbientIntensity * contactAOAmbientFactor')
    // Cinematic ambient point: same factor, before tone quantize.
    expect(fragment).toContain('vec3 cineIrradiance = uAmbientColor * uAmbientIntensity * contactAOAmbientFactor')
    // Directional contact scalar on directional terms only.
    expect(fragment).toContain('factor * contactAODirectionalFactor()')
    // Typed loop per-slot contact (diffuse), legacy point slot factor.
    expect(fragment).toContain('contactAOSlotFactor(i)')
    expect(fragment).toContain('uContactAOPointContactFactors[i]')
    // Emissive + specular final lines verbatim.
    expect(fragment).toContain(
      'vec3 litFinalColor = diffuseColor.rgb * physicalDiffuseScale * litVec + physicalSpec * uDirectionalIntensity + typedSpecVec + uEmissive;',
    )
    expect(fragment).toContain('+ physicalSpec * uDirectionalIntensity + cineTypedSpecVec + cineEmissive;')
    // AO computed before litVec and before the cinematic branch.
    expect(fragment.indexOf('float contactAOAmbientFactor = 1.0;'))
      .toBeLessThan(fragment.indexOf('vec3 litVec ='))
    expect(fragment.indexOf('float contactAOAmbientFactor = 1.0;'))
      .toBeLessThan(fragment.indexOf('if (uCinematicActive > 0.5)'))
  })

  it('3.26: half-res GPU target uniforms default inactive and bind/clear cleanly', () => {
    expect(contactAOShaderBudget()).toEqual({
      uniformVectors: 6,
      samplers: 3,
      maxDirections: 16,
      maxSteps: 8,
    })
    expect(ditheredLightingContactAOUniformVectors()).toBe(6)
    const lighting = createDitheredLightingState(true)
    expect(lighting.uContactAOGpuActive.value).toBe(0)
    expect(lighting.uContactAOGpuSize.value.toArray()).toEqual([0, 0])
    expect(lighting.uContactAODepthTex.value).not.toBeNull()
    expect(lighting.uContactAONormalTex.value).not.toBeNull()
    // Fallback depth texel is the empty sentinel (-1), normal is (0,0,-1).
    const depthFallback = lighting.uContactAODepthTex.value as THREE.DataTexture
    expect((depthFallback.image.data as Float32Array)[0]).toBe(-1)
    const normalFallback = lighting.uContactAONormalTex.value as THREE.DataTexture
    expect(Array.from(normalFallback.image.data as Uint8Array)).toEqual([128, 128, 0, 255])

    const depth = new THREE.DataTexture(new Float32Array(4), 1, 1)
    const normal = new THREE.DataTexture(new Uint8Array(4), 1, 1)
    lighting.setContactAO({})
    lighting.setContactAOGpuTextures({
      depthTexture: depth,
      normalTexture: normal,
      width: 400,
      height: 300,
      principalPointX: 199.5,
      principalPointY: 149.5,
      focalPixelsY: 60,
      orthoPixelsPerMeter: 32,
      orthographic: true,
      nearMeters: 0.2,
      farMeters: 80,
    })
    expect(lighting.uContactAOGpuActive.value).toBe(1)
    expect(lighting.uContactAODepthTex.value).toBe(depth)
    expect(lighting.uContactAONormalTex.value).toBe(normal)
    expect(lighting.uContactAOGpuSize.value.toArray()).toEqual([400, 300])
    expect(lighting.uContactAOGpuTexelSize.value.x).toBeCloseTo(1 / 400, 12)
    expect(lighting.uContactAOGpuCameraA.value.toArray()).toEqual([199.5, 149.5, 60, 32])
    expect(lighting.uContactAOGpuCameraB.value.toArray()).toEqual([1, 0.2, 80, 0])
    // Plan writes and frame state survive; null clears back to fallback.
    lighting.setContactAO(null)
    expect(lighting.uContactAOGpuActive.value).toBe(1)
    lighting.setContactAOGpuTextures(null)
    expect(lighting.uContactAOGpuActive.value).toBe(0)
    expect(lighting.uContactAOFieldTex.value).toBeNull()
    expect(lighting.uContactAODepthTex.value).toBe(depthFallback)
    expect(lighting.uContactAONormalTex.value).toBe(normalFallback)
    expect(lighting.uContactAOGpuSize.value.toArray()).toEqual([0, 0])
    // Missing one texture cannot activate a partial GPU walk.
    lighting.setContactAOGpuTextures({
      depthTexture: depth,
      normalTexture: null,
      width: 400,
      height: 300,
    })
    expect(lighting.uContactAOGpuActive.value).toBe(0)
  })

  it('3.26: compiles contactAOScreenAO behind a single-factor gate (no double darkening)', () => {
    const lighting = createDitheredLightingState(true)
    const material = createDitheredLightingMaterial({
      name: 'm', color: new THREE.Color(0.5, 0.5, 0.5), opacity: 1,
      transparent: false, texture: null, lighting,
    })
    const fragment = material.fragmentShader
    for (const declaration of [
      'uniform float uContactAOGpuActive;',
      'uniform sampler2D uContactAODepthTex;',
      'uniform sampler2D uContactAONormalTex;',
      'uniform vec2 uContactAOGpuSize;',
      'uniform vec2 uContactAOGpuTexelSize;',
      'uniform vec4 uContactAOGpuCameraA;',
      'uniform vec4 uContactAOGpuCameraB;',
      'float contactAOScreenAO(',
    ]) {
      expect(fragment).toContain(declaration)
    }
    const block = fragment.slice(
      fragment.indexOf('float contactAOAmbientFactor = 1.0;'),
      fragment.indexOf('vec3 litVec ='),
    )
    expect(block).toContain('if (uContactAOGpuActive > 0.5 && uContactAOViewportSize.x > 0.5)')
    expect(block).toContain('contactAOScreenFactor = contactAOScreenAO(')
    expect(block).toContain('} else if (uContactAOFieldSize.x > 0.5 && uContactAOViewportSize.x > 0.5)')
    expect(block).toContain('contactAOScreenFactor = texture2D(uContactAOFieldTex, contactAOFieldUv).r;')
    // Exactly one screen factor is composed (minimum with baked alias, never product).
    expect(block.match(/contactAOScreenFactor =/g)).toHaveLength(3)
    expect(block.match(/contactAOComposeAmbientFactor\(/g)).toHaveLength(1)
    expect(block).not.toContain('contactAOScreenFactor *')
    expect(block).not.toContain('screenApplied * bakedApplied')
    expect(fragment).toContain('min(screenApplied, bakedApplied)')
  })
})
