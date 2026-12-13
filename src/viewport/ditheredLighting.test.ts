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
  applyGlowPass,
  resolveGlowEnabled,
  ditherAxisScales,
  quantizeShadeBand,
  shadeFactorForBand,
  pointLightDiffuseTerm,
  solidDitherCell,
  textureDitherCell,
  GRAIN_REST_CELLS_PER_UNIT,
  GRAIN_REST_SPACING,
  createRestTransformUniforms,
  grainShadeFactor,
  quantizeGrainBand,
  resolveGrainProfile,
  restGrainCell,
  restGrainCellFromLocal,
  restTransformNormalMatrix,
  setRestTransformUniforms,
  transformToRestNormal,
  transformToRestPosition,
} from './ditheredLighting'
import { createPart, createProject } from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { DocumentScene } from './sceneObjects'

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
    expect(material.fragmentShader).not.toContain('gl_FragCoord')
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
    expect(solid.fragmentShader).not.toContain('gl_FragCoord')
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
    expect(material.uniforms.uGrainCellScale.value).toBe(
      GRAIN_REST_CELLS_PER_UNIT,
    )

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
    expect(fragment).toContain('floor(projectedRest * uGrainCellScale)')
    expect(fragment).toContain('mix(0.5, grainThreshold, uGrainStrength)')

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
