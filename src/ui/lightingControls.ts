/**
 * Lighting control values + presentation patches (M11).
 *
 * Pure helpers behind the App lighting controls: resolves the authored
 * presentation lighting (or the legacy rig defaults when untouched) into
 * editable values, and builds `patchProjectPresentation` patches for
 * direction/brightness/points/glow edits. Patch omission preserves,
 * explicit null clears back to the legacy default.
 */

import {
  MAX_POINT_LIGHTS,
  type AmbientPresentationLight,
  type DirectionalPresentationLight,
  type PointLightRecord,
  type ProjectPresentation,
  type ProjectPresentationPatch,
  type Vec3,
} from '../editor/document'
import { DITHER_LIGHT_DIRECTION } from '../viewport/ditheredLighting'

export interface DirectionalControlValues {
  color: readonly [number, number, number]
  intensity: number
  direction: Vec3
  /** False when no authored directional record exists (legacy rig defaults). */
  customized: boolean
}

export interface AmbientControlValues {
  color: readonly [number, number, number]
  intensity: number
  customized: boolean
}

export interface LightingControlValues {
  directional: DirectionalControlValues
  ambient: AmbientControlValues
  pointLights: readonly PointLightRecord[]
  glow: boolean
}

/** Editable lighting values: authored records, else legacy rig defaults. */
export function resolveLightingControlValues(
  presentation: ProjectPresentation | undefined,
): LightingControlValues {
  const directional = presentation?.directional
  const ambient = presentation?.ambient
  return {
    directional: {
      color: directional?.color ?? [255, 255, 255],
      intensity: directional?.intensity ?? 1,
      direction: directional
        ? { ...directional.direction }
        : {
            x: DITHER_LIGHT_DIRECTION[0],
            y: DITHER_LIGHT_DIRECTION[1],
            z: DITHER_LIGHT_DIRECTION[2],
          },
      customized: directional !== undefined,
    },
    ambient: {
      color: ambient?.color ?? [255, 255, 255],
      intensity: ambient?.intensity ?? 0,
      customized: ambient !== undefined,
    },
    pointLights: presentation?.pointLights ?? [],
    glow: presentation?.glow === true,
  }
}

/** Patch setting the directional light record. */
export function directionalLightPatch(
  values: Omit<DirectionalPresentationLight, 'color'> & {
    color: readonly [number, number, number]
  },
): ProjectPresentationPatch {
  return {
    directional: {
      color: [...values.color] as [number, number, number],
      intensity: values.intensity,
      direction: { ...values.direction },
    },
  }
}

/** Patch setting the ambient light record. */
export function ambientLightPatch(
  values: Omit<AmbientPresentationLight, 'color'> & {
    color: readonly [number, number, number]
  },
): ProjectPresentationPatch {
  return {
    ambient: {
      color: [...values.color] as [number, number, number],
      intensity: values.intensity,
    },
  }
}

/** Patch replacing the whole point-light set (bounded to MAX_POINT_LIGHTS). */
export function pointLightPatch(
  lights: readonly PointLightRecord[],
): ProjectPresentationPatch {
  return {
    pointLights: lights.slice(0, MAX_POINT_LIGHTS).map((light) => ({
      id: light.id,
      color: [...light.color] as [number, number, number],
      position: { ...light.position },
      intensity: light.intensity,
      range: light.range,
    })),
  }
}

/** First unused `point-N` light id (deterministic). */
export function nextPointLightId(
  lights: readonly { id: string }[],
): string {
  const used = new Set(lights.map((light) => light.id))
  let suffix = 1
  while (used.has(`point-${suffix}`)) suffix += 1
  return `point-${suffix}`
}

/** Glow toggle patch: on sets true, off clears back to legacy absent. */
export function toggleGlowPatch(
  currentlyEnabled = false,
): ProjectPresentationPatch {
  return currentlyEnabled ? { glow: null } : { glow: true }
}

/** `[r,g,b]` bytes → `#rrggbb` for color inputs. */
export function rgbToHex(color: readonly [number, number, number]): string {
  const byte = (value: number): string =>
    Math.round(Math.min(255, Math.max(0, value)))
      .toString(16)
      .padStart(2, '0')
  return `#${byte(color[0])}${byte(color[1])}${byte(color[2])}`
}

/** `#rrggbb` → `[r,g,b]` bytes, or null when malformed. */
export function hexToRgb(
  hex: string,
): readonly [number, number, number] | null {
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return null
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ]
}
