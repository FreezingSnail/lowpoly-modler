/**
 * Native-only lighting export summary (M11).
 *
 * The GLB exporter writes materials/geometry only; the presentation
 * lighting rig (ambient/directional/point lights), dithered banding and
 * the glow post pass live in the native renderer. When a project has
 * explicitly authored any of those effects, the export records which
 * ones a runtime consumer must recreate under
 * `asset.extras.lightingLimitations` instead of silently dropping them.
 * Projects that never touched lighting settings report nothing, so their
 * exported bytes stay identical to legacy exports.
 */

import {
  cloneJsonRecord,
  type JsonRecord,
  type ProjectDocument,
} from '../editor/document'

/**
 * Deterministic limitation statements for the lighting effects authored
 * in this document's presentation, in fixed order: dithered lighting,
 * grain profile, ambient, directional, camera direction space, point
 * lights, glow.
 */
export function summarizeNativeOnlyLightingEffects(
  document: Pick<ProjectDocument, 'presentation'>,
): readonly string[] {
  const presentation = document.presentation
  if (presentation === undefined) return []
  const lines: string[] = []
  if (presentation.ditheredLighting === true) {
    lines.push(
      'Dithered lighting (quantized banded shading) is native-only and is not exported; recreate the banded look in the runtime renderer.',
    )
  }
  if (presentation.grain !== undefined) {
    lines.push(
      'Custom grain shading profile (cell size, strength and bands) is native-only and is not exported; recreate the grain profile in the runtime renderer.',
    )
  }
  if (presentation.ambient !== undefined) {
    lines.push(
      'Custom ambient light is native presentation and is not exported; recreate it in the runtime scene lighting.',
    )
  }
  if (presentation.directional !== undefined) {
    lines.push(
      'Custom directional light is native presentation and is not exported; recreate its direction, color and intensity in the runtime scene lighting.',
    )
  }
  if (presentation.directionSpace === 'camera') {
    lines.push(
      'Camera-relative directional light space is native presentation and is not exported; recreate the camera-relative direction in the runtime scene lighting.',
    )
  }
  const pointLights = presentation.pointLights ?? []
  if (pointLights.length > 0) {
    const ids = pointLights.map((light) => light.id).join(', ')
    lines.push(
      `${pointLights.length} point light(s) (${ids}) are native presentation and are not exported; recreate them in the runtime (e.g. KHR_lights_punctual or engine lights).`,
    )
  }
  if (presentation.glow === true) {
    lines.push(
      'Glow (bloom) is a native post pass and is not exported; recreate bloom in the runtime renderer.',
    )
  }
  return lines
}

/**
 * `asset.extras` for a GLB export of this document: the authored B3
 * contract verbatim, plus computed `lightingLimitations` when authored
 * lighting effects exist and the contract does not already carry that
 * key. Returns undefined when there is nothing to inject.
 */
export function glbAssetExtrasForDocument(
  document: Pick<ProjectDocument, 'presentation' | 'assetExtras'>,
): JsonRecord | undefined {
  const limitations = summarizeNativeOnlyLightingEffects(document)
  const authored = document.assetExtras
  if (limitations.length === 0) {
    return authored === undefined ? undefined : cloneJsonRecord(authored)
  }
  if (authored !== undefined && 'lightingLimitations' in authored) {
    return cloneJsonRecord(authored)
  }
  return {
    ...(authored === undefined ? {} : cloneJsonRecord(authored)),
    lightingLimitations: [...limitations],
  }
}
