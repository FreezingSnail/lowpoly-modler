import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  BAYER_4X4,
  DITHER_AMBIENT_FLOOR,
  DITHER_BAND_COUNT,
  DITHERED_LIGHTING_SHADER_MARKER,
  bayer4x4Threshold,
  createDitheredLightingMaterial,
  createDitheredLightingState,
  quantizeShadeBand,
  shadeFactorForBand,
} from './ditheredLighting'
import { createPart, createProject } from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { DocumentScene } from './sceneObjects'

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

describe('shade bands', () => {
  it('keeps the darkest and brightest bands at the ramp ends', () => {
    expect(quantizeShadeBand(0, 0.25)).toBe(0)
    expect(quantizeShadeBand(1, 0.25)).toBe(DITHER_BAND_COUNT - 1)
    expect(shadeFactorForBand(0)).toBe(DITHER_AMBIENT_FLOOR)
    expect(shadeFactorForBand(DITHER_BAND_COUNT - 1)).toBe(1)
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

  it('shares the toggle and pixel-ratio uniforms across materials', () => {
    const lighting = createDitheredLightingState(true, 2)
    const solid = createDitheredLightingMaterial({
      name: 'solid',
      color: new THREE.Color(1, 1, 1),
      opacity: 1,
      transparent: false,
      texture: null,
      lighting,
    })

    lighting.setEnabled(false)
    expect(solid.uniforms.uDitherEnabled.value).toBe(0)

    lighting.setPixelRatio(3)
    expect(solid.uniforms.uPixelRatio.value).toBe(3)
  })

  it('keeps mapped textures and alpha on the model material', () => {
    const texture = new THREE.DataTexture(
      Uint8Array.of(255, 255, 255, 255),
      1,
      1,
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
