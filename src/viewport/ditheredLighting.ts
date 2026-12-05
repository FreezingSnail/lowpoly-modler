/**
 * PS1-style stepped lighting for viewport model materials.
 *
 * The light has one fixed world-space direction and an ambient floor. Face
 * brightness is quantised into a few bands, and a 4x4 ordered threshold
 * alternates between adjacent bands. The dither is anchored to the viewport
 * in CSS-pixel cells by dividing `gl_FragCoord` by the renderer pixel ratio,
 * so a stationary camera shows a stationary pattern on any display density.
 *
 * The brightest band is exactly the authored colour. When the toggle is off
 * the shader returns that authored colour directly. Rendered colours stay in
 * linear space until three's colorspace chunk converts them for output, which
 * keeps solid document sRGB records accurate in both modes.
 */

import * as THREE from 'three'

/** Marker kept in the fragment source so browser checks can identify the program. */
export const DITHERED_LIGHTING_SHADER_MARKER =
  'LOWPOLY_DITHERED_LIGHTING_ACTIVE'

/** Fixed world-space key direction; roughly matches the old key light. */
export const DITHER_LIGHT_DIRECTION = Object.freeze([6, 10, 8] as const)

/** Lowest shade factor, used for faces pointing away from the key light. */
export const DITHER_AMBIENT_FLOOR = 0.38

/** Number of discrete brightness bands, including the untouched top band. */
export const DITHER_BAND_COUNT = 4

/** Standard 4x4 Bayer thresholds, in row-major order. */
export const BAYER_4X4: readonly number[] = Object.freeze([
  0, 8, 2, 10,
  12, 4, 14, 6,
  3, 11, 1, 9,
  15, 7, 13, 5,
])

/** Normalised threshold in `[0, 1)` for one cell of the ordered matrix. */
export function bayer4x4Threshold(x: number, y: number): number {
  const column = ((Math.floor(x) % 4) + 4) % 4
  const row = ((Math.floor(y) % 4) + 4) % 4
  return (BAYER_4X4[row * 4 + column] + 0.5) / 16
}

/** Choose a shade band for a Lambert term and ordered threshold. */
export function quantizeShadeBand(
  lambert: number,
  threshold: number,
  bandCount = DITHER_BAND_COUNT,
): number {
  const bands = Math.max(2, Math.floor(bandCount))
  const clamped = Math.min(1, Math.max(0, lambert))
  const scaled = clamped * (bands - 1)
  return Math.min(bands - 1, Math.max(0, Math.floor(scaled + threshold)))
}

/** Shade factor for a band; the first uses the ambient floor, the last is 1. */
export function shadeFactorForBand(
  band: number,
  bandCount = DITHER_BAND_COUNT,
  ambientFloor = DITHER_AMBIENT_FLOOR,
): number {
  const bands = Math.max(2, Math.floor(bandCount))
  const index = Math.min(bands - 1, Math.max(0, Math.floor(band)))
  const step = index / (bands - 1)
  return ambientFloor + (1 - ambientFloor) * step
}

/** Shared uniforms; every model material points at the same toggle state. */
export interface DitheredLightingState {
  readonly uDitherEnabled: { value: number }
  readonly uPixelRatio: { value: number }
  setEnabled(enabled: boolean): void
  setPixelRatio(pixelRatio: number): void
}

export function createDitheredLightingState(
  enabled = true,
  pixelRatio = 1,
): DitheredLightingState {
  return {
    uDitherEnabled: { value: enabled ? 1 : 0 },
    uPixelRatio: { value: Math.max(1, pixelRatio) },
    setEnabled(next: boolean): void {
      this.uDitherEnabled.value = next ? 1 : 0
    },
    setPixelRatio(next: number): void {
      this.uPixelRatio.value = Math.max(1, next)
    },
  }
}

const VERTEX_SHADER = /* glsl */ `
varying vec2 vUv;
varying vec3 vViewNormal;

void main() {
  vUv = uv;
  vViewNormal = normalize(normalMatrix * normal);

  vec4 viewPosition = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * viewPosition;
}
`

const FRAGMENT_SHADER = /* glsl */ `
#define ${DITHERED_LIGHTING_SHADER_MARKER} 1

uniform vec3 uColor;
uniform float uOpacity;
uniform float uDitherEnabled;
uniform float uPixelRatio;
uniform vec3 uLightDirection;
uniform float uAmbientFloor;
uniform float uBandCount;

#ifdef USE_MAP
uniform sampler2D uMap;
#endif

varying vec2 vUv;
varying vec3 vViewNormal;

/**
 * 4x4 ordered thresholds, matching BAYER_4X4 in ditheredLighting.ts.
 * Written without dynamic array indexing for broad GLSL ES 1.0 support.
 */
float bayer4(vec2 cell) {
  vec2 wrapped = mod(floor(cell), 4.0);
  int x = int(wrapped.x);
  int y = int(wrapped.y);
  float value = 0.0;

  if (y == 0) {
    value = x == 0 ? 0.0 : x == 1 ? 8.0 : x == 2 ? 2.0 : 10.0;
  } else if (y == 1) {
    value = x == 0 ? 12.0 : x == 1 ? 4.0 : x == 2 ? 14.0 : 6.0;
  } else if (y == 2) {
    value = x == 0 ? 3.0 : x == 1 ? 11.0 : x == 2 ? 1.0 : 9.0;
  } else {
    value = x == 0 ? 15.0 : x == 1 ? 7.0 : x == 2 ? 13.0 : 5.0;
  }

  return (value + 0.5) / 16.0;
}

void main() {
  vec3 viewLightDirection = normalize(mat3(viewMatrix) * uLightDirection);
  vec3 surfaceNormal = normalize(vViewNormal);
  if (!gl_FrontFacing) {
    surfaceNormal = -surfaceNormal;
  }
  float lambert = clamp(dot(surfaceNormal, viewLightDirection), 0.0, 1.0);

  float bands = max(uBandCount, 2.0);
  float threshold = bayer4(gl_FragCoord.xy / uPixelRatio);
  float band = clamp(floor(lambert * (bands - 1.0) + threshold), 0.0, bands - 1.0);
  float litFactor = mix(uAmbientFloor, 1.0, band / (bands - 1.0));

  vec4 texel = vec4(1.0);
  #ifdef USE_MAP
    texel = texture2D(uMap, vUv);
  #endif

  vec4 diffuseColor = vec4(uColor * texel.rgb, uOpacity * texel.a);
  float factor = mix(1.0, litFactor, step(0.5, uDitherEnabled));

  gl_FragColor = vec4(diffuseColor.rgb * factor, diffuseColor.a);

  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`

export interface DitheredLightingMaterialOptions {
  name: string
  /** Linear-space colour; convert document sRGB bytes before calling. */
  color: THREE.Color
  opacity: number
  transparent: boolean
  texture: THREE.Texture | null
  lighting: DitheredLightingState
}

/** Build the viewport-only model material for one document appearance. */
export function createDitheredLightingMaterial(
  options: DitheredLightingMaterialOptions,
): THREE.ShaderMaterial {
  const uniforms: Record<string, THREE.IUniform> = {
    uColor: { value: options.color },
    uOpacity: { value: options.opacity },
    uLightDirection: {
      value: new THREE.Vector3(...DITHER_LIGHT_DIRECTION).normalize(),
    },
    uAmbientFloor: { value: DITHER_AMBIENT_FLOOR },
    uBandCount: { value: DITHER_BAND_COUNT },
    uDitherEnabled: options.lighting.uDitherEnabled,
    uPixelRatio: options.lighting.uPixelRatio,
  }

  const defines: Record<string, string> = {}
  if (options.texture !== null) {
    uniforms.uMap = { value: options.texture }
    defines.USE_MAP = ''
  }

  const material = new THREE.ShaderMaterial({
    name: options.name,
    uniforms,
    vertexShader: VERTEX_SHADER,
    fragmentShader: FRAGMENT_SHADER,
    defines,
    transparent: options.transparent,
  })

  // Keep the familiar Material fields in sync for callers that inspect them.
  material.opacity = options.opacity

  return material
}
