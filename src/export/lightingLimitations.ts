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
import { propertyExportLossReport } from '../editor/animationEdits'
import {
  resolveSeededParticlePlan,
  seededParticleExportWarningLines,
  type SeededParticlesConfig as ViewportSeededParticlesConfig,
} from '../viewport/seededParticles'
import {
  contactAOExportWarningLines,
  resolveContactAO,
  type ContactAORecord as ViewportContactAORecord,
} from '../viewport/contactAO'
import { artProfileExportWarningLines } from '../viewport/artProfiles'

/**
 * Deterministic limitation statements for the lighting effects authored
 * in this document's presentation, in fixed order: dithered lighting,
 * grain profile, cinematic tone, ordered fog, local fog volumes,
 * seeded particles, contact AO, ambient, directional, camera
 * direction space, point lights, glow, art profile (R11, appended
 * last only on an exact shipped-profile match).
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
  if (
    presentation.cinematicTone !== undefined &&
    presentation.cinematicTone.enabled !== false
  ) {
    lines.push(
      'Cinematic tone response (black point, shadow floor, exposure, shoulder and ordered band quantization with cell anchoring) is native-only and is not exported; recreate the cinematic tone curve and band quantization in the runtime renderer.',
    )
  }
  if (
    presentation.orderedFog !== undefined &&
    presentation.orderedFog.enabled !== false
  ) {
    lines.push(
      'Ordered distance and height fog (analytic density with ordered dithered coverage, tinted scattering, screen/world anchoring and background policy) is native-only and is not exported; recreate the fog factor and ordered coverage in the runtime renderer.',
    )
  }
  if (
    presentation.localFogVolumes !== undefined &&
    presentation.localFogVolumes.enabled !== false
  ) {
    lines.push(
      'Local fog banks and spotlight shafts (depth-clipped density volumes with ordered coverage and lamp-cone scattering) are native-only and are not exported; recreate the local volumes and shaft scattering in the runtime renderer.',
    )
  }
  if (
    presentation.seededParticles !== undefined &&
    presentation.seededParticles.enabled !== false
  ) {
    // R10 wiring: must-lose seeded-particle line (D1 taxonomy), after
    // the local-fog line. Text comes from the library's single loss
    // record so wording can never drift from the plan summary.
    for (const line of seededParticleExportWarningLines(
      resolveSeededParticlePlan(
        presentation.seededParticles as unknown as ViewportSeededParticlesConfig,
      ).plan,
    )) {
      lines.push(line)
    }
  }
  if (
    presentation.contactAO !== undefined &&
    presentation.contactAO.enabled !== false
  ) {
    // R09 wiring: must-lose contact-AO line (D1 taxonomy), after the
    // seeded-particle line. Text comes from the library's single loss
    // record so wording can never drift from the plan summary.
    for (const line of contactAOExportWarningLines(
      resolveContactAO(
        presentation.contactAO as unknown as ViewportContactAORecord,
      ).plan,
    )) {
      lines.push(line)
    }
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
  // R11 wiring (additive, appended last): a presentation that exactly
  // matches a shipped art profile also loses the profile's native-only
  // effects as a named preset. Text comes from the profile library's
  // single record so wording cannot drift; non-matching documents are
  // unaffected (byte-identical legacy lines).
  for (const line of artProfileExportWarningLines(presentation)) {
    lines.push(line)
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
  document: Pick<ProjectDocument, 'presentation' | 'assetExtras'> & {
    readonly clips?: ProjectDocument['clips']
  },
): JsonRecord | undefined {
  const limitations = summarizeNativeOnlyLightingEffects(document)
  const authored = document.assetExtras
  // M03: typed property lanes are not representable in the glTF animation
  // bridge (pose tracks only). Report them explicitly under their own key
  // instead of silently dropping authored animation.
  const losses = propertyExportLossReport(document)
  const lanesByClip = new Map<string, string[]>()
  for (const loss of losses) {
    const parts = lanesByClip.get(loss.clipId) ?? []
    parts.push(`${loss.targetKind}.${loss.property} on "${loss.targetId}"`)
    lanesByClip.set(loss.clipId, parts)
  }
  const propertyLines = [...lanesByClip.entries()].map(
    ([clipId, parts]) =>
      `Clip "${clipId}" property lane(s) (${parts.join('; ')}) are not represented in glTF animation export; exported animations contain pose tracks only — native/rendered delivery consumes these lanes, GLB consumers must recreate them.`,
  )
  if (limitations.length === 0 && propertyLines.length === 0) {
    return authored === undefined ? undefined : cloneJsonRecord(authored)
  }
  const base: JsonRecord =
    authored !== undefined && 'lightingLimitations' in authored
      ? cloneJsonRecord(authored)
      : {
          ...(authored === undefined ? {} : cloneJsonRecord(authored)),
          ...(limitations.length === 0 ? {} : { lightingLimitations: [...limitations] }),
        }
  if (propertyLines.length > 0 && !('animationPropertyLimitations' in base)) {
    base.animationPropertyLimitations = [...propertyLines]
  }
  return base
}
