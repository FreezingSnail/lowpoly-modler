/**
 * Versioned art-profile preset patches + quality tiers + aggregated
 * resolved-pass diagnostics (R11, lowpoly-modler-5pss.3.11).
 *
 * A profile is pure data: an inspectable {@link ProjectPresentationPatch}
 * over the presentation-owned effect fields (background, banding/grain,
 * cinematic tone, ordered fog, local fog, seeded particles, contact AO,
 * ambient/directional light defaults, glow, outlines). Applying a profile
 * is a pure planner transition built on the existing
 * `patchProjectPresentation` semantics (read-only consumption — that seam
 * is not modified here): omitted fields preserve, explicit `null` clears,
 * an unchanged patch returns the input document by reference, and the
 * planner reports an exact before/after diff plus the inverse patch that
 * restores the prior presentation in one undo-shaped step.
 *
 * Legacy bypass: planning with no profile (`null`/`undefined`) returns the
 * input document by reference (byte-identical), so projects that never
 * opted into a profile keep the legacy shading path exactly.
 *
 * Quality tiers (`full` / `reduced` / `minimal`) are capability sets over
 * the expensive effects. Every tier reduction of a profile is an explicit
 * downgrade diagnostic — never silent:
 *
 * - `output: 'final'` and `output: 'offline'` refuse (no next document)
 *   when the requested tier/host capabilities would downgrade any profile
 *   effect. A requested final tier that the host cannot deliver is a
 *   refusal, not a silent downgrade.
 * - `output: 'interactive'` (the default) applies the tier adaptation,
 *   labeled with one diagnostic per downgrade. Interactive adaptation is
 *   limited to the features with already-existing named fallback patterns:
 *   marched→analytic local fog (R07 `local-fog-analytic-fallback`),
 *   shaft removal (lamp-context fallback), particle budget/soft-depth
 *   refusal (R10 budget diagnostics), contact-AO screen→baked-only
 *   (R09 capability tiers), and glow removal. Tone, ordered fog, grain,
 *   outlines and the ambient/directional defaults are kept at every tier.
 *
 * Resolved diagnostics ({@link summarizeArtProfile}) aggregate the existing
 * library summaries/reports (tone, ordered fog, local fog, seeded
 * particles, contact AO) into one pass list in rendering pipeline order
 * (surface → contact AO → tone → ordered fog → local fog → particles →
 * glow), authored light-slot demand against the shared 8-slot budget, and
 * every fallback with its reason. Slot *resolution* (which typed records
 * win slots) stays the rig owner's diagnostic (`resolveTypedLights` in
 * `typedLightShading.ts`); this module reports authored demand only and
 * says so.
 *
 * This module imports no renderer (`three`) and edits no landed module:
 * records are consumed as data through their existing resolvers.
 */

import {
  patchProjectPresentation,
  validateProjectDocument,
  type ProjectDocument,
  type ProjectPresentation,
  type ProjectPresentationPatch,
} from '../editor/document'
import {
  MAX_LOCAL_LIGHT_SLOTS,
  activeLocalTypedLightCount,
  documentTypedLights,
  totalActiveLocalLightCount,
  type TypedLightKind,
} from '../editor/typedLights'
import {
  cinematicToneSummary,
  resolveCinematicTone,
  type CinematicToneRecord as ViewportCinematicToneRecord,
} from './cinematicTone'
import {
  orderedFogShaderBudget,
  orderedFogSummary,
  resolveOrderedFog,
  type OrderedFogRecord as ViewportOrderedFogRecord,
} from './orderedFog'
import {
  localFogShaderBudget,
  localFogSummary,
  resolveLocalFogPlan,
  type LocalFogVolumesConfig as ViewportLocalFogVolumesConfig,
} from './localFogVolumes'
import {
  resolveSeededParticlePlan,
  seededParticlesShaderBudget,
  seededParticlesSummary,
  type SeededParticlesConfig as ViewportSeededParticlesConfig,
} from './seededParticles'
import {
  contactAOShaderBudget,
  contactAOSummary,
  resolveContactAO,
  type ContactAOCapabilities,
  type ContactAORecord as ViewportContactAORecord,
} from './contactAO'
import type { ResolvedTypedLocalLight } from './typedLightShading'

// ---------------------------------------------------------------------------
// Profile library (pure data)
// ---------------------------------------------------------------------------

/** Library version stamped on every shipped profile; planners refuse others. */
export const ART_PROFILE_LIBRARY_VERSION = 1

/** Presentation fields a profile patch may own (scene lights/cameras excluded). */
export const ART_PROFILE_FIELDS = [
  'background',
  'ditheredLighting',
  'grain',
  'cinematicTone',
  'orderedFog',
  'localFogVolumes',
  'seededParticles',
  'contactAO',
  'ambient',
  'directional',
  'glow',
  'outlines',
] as const

export type ArtProfileField = (typeof ART_PROFILE_FIELDS)[number]

/** A profile patch: document patch fields, restricted to profile-owned fields. */
export type ArtProfilePatch = {
  readonly [K in ArtProfileField]?: ProjectPresentationPatch[K]
}

export type ArtQualityTier = 'full' | 'reduced' | 'minimal'

/** Delivery context; `final`/`offline` refuse any downgrade, `interactive` labels it. */
export type ArtProfileOutputKind = 'interactive' | 'final' | 'offline'

export type ArtProfileId =
  | 'deep-space'
  | 'low-light-survival'
  | 'retro-industrial'
  | 'high-contrast-pixel'
  | 'cinematic-low-poly'

export interface ArtProfile {
  readonly id: ArtProfileId | (string & {})
  readonly version: number
  readonly name: string
  readonly description: string
  /** Lowest tier that delivers this patch with zero downgrades (derived, pinned by tests). */
  readonly requiredTier: ArtQualityTier
  readonly patch: ArtProfilePatch
}

// ---------------------------------------------------------------------------
// Quality tiers: capability sets + downgrade diagnostics
// ---------------------------------------------------------------------------

export interface ArtQualityTierCapabilities {
  readonly tier: ArtQualityTier
  /** Local-fog integration the tier may use: marched, analytic-only, or off. */
  readonly localFogMode: 'marched' | 'analytic' | 'off'
  /** Lamp-bound shaft volumes (cone + `lightId`) allowed. */
  readonly localFogShafts: boolean
  /** Live-particle budget ceiling; 0 disables seeded particles. */
  readonly particleMaxLive: number
  /** Soft-intersection particle depth fade allowed. */
  readonly particleSoftDepth: boolean
  /** Contact-AO effect allowed at all (baked-only still counts as allowed). */
  readonly contactAO: boolean
  /** Screen-space contact AO allowed (vs baked-only). */
  readonly contactAOScreen: boolean
  /** Glow post pass allowed. */
  readonly glow: boolean
}

export const ART_QUALITY_TIERS: Readonly<Record<ArtQualityTier, ArtQualityTierCapabilities>> =
  Object.freeze({
    full: Object.freeze({
      tier: 'full' as const,
      localFogMode: 'marched' as const,
      localFogShafts: true,
      particleMaxLive: 1024,
      particleSoftDepth: true,
      contactAO: true,
      contactAOScreen: true,
      glow: true,
    }),
    reduced: Object.freeze({
      tier: 'reduced' as const,
      localFogMode: 'analytic' as const,
      localFogShafts: false,
      particleMaxLive: 256,
      particleSoftDepth: false,
      contactAO: true,
      contactAOScreen: false,
      glow: true,
    }),
    minimal: Object.freeze({
      tier: 'minimal' as const,
      localFogMode: 'off' as const,
      localFogShafts: false,
      particleMaxLive: 0,
      particleSoftDepth: false,
      contactAO: false,
      contactAOScreen: false,
      glow: false,
    }),
  })

/** Host capability claims consulted on top of the requested tier. */
export interface ArtProfileHostCapabilities {
  /** False when the host cannot march local fog (analytic fallback instead). */
  readonly marchedLocalFog?: boolean
  /** False when lamp-bound shafts cannot resolve (e.g. no evaluated lamps). */
  readonly localFogShafts?: boolean
  /** False when no scene-depth target backs soft particle fades (3.23). */
  readonly particleSoftDepth?: boolean
  /** False when screen-space AO targets are unavailable (3.26). */
  readonly contactAOScreen?: boolean
  /** False when the glow pass is unavailable. */
  readonly glow?: boolean
}

export type ArtDowngradeSource = 'tier' | 'host'

export interface ArtTierDowngrade {
  readonly effect: string
  readonly field: ArtProfileField
  readonly detail: string
  readonly diagnostic: string
  readonly source: ArtDowngradeSource
  readonly volumeId?: string
  readonly emitterId?: string
}

export const ART_PROFILE_LEGACY_BYPASS = 'art-profile-legacy-bypass'
export const ART_PROFILE_ALREADY_APPLIED = 'art-profile-already-applied'
export const ART_PROFILE_UNKNOWN = 'art-profile-unknown'
export const ART_PROFILE_VERSION_UNSUPPORTED = 'art-profile-version-unsupported'
export const ART_PROFILE_INVALID_PATCH = 'art-profile-invalid-patch'
export const ART_PROFILE_FINAL_TIER_UNSUPPORTED = 'art-profile-final-tier-unsupported'
export const ART_PROFILE_LOCAL_SLOT_BUDGET = 'art-profile-local-slot-budget-exceeded'
export const ART_PROFILE_DOWNGRADE_LOCAL_FOG_ANALYTIC =
  'art-profile-tier-downgrade-local-fog-to-analytic'
export const ART_PROFILE_DOWNGRADE_LOCAL_FOG_DISABLED =
  'art-profile-tier-downgrade-local-fog-disabled'
export const ART_PROFILE_DOWNGRADE_SHAFT = 'art-profile-tier-downgrade-shaft-disabled'
export const ART_PROFILE_DOWNGRADE_PARTICLES_DISABLED =
  'art-profile-tier-downgrade-particles-disabled'
export const ART_PROFILE_DOWNGRADE_PARTICLE_BUDGET =
  'art-profile-tier-downgrade-particle-budget'
export const ART_PROFILE_DOWNGRADE_PARTICLE_SOFT_DEPTH =
  'art-profile-tier-downgrade-particle-soft-depth'
export const ART_PROFILE_DOWNGRADE_CONTACT_AO_DISABLED =
  'art-profile-tier-downgrade-contact-ao-disabled'
export const ART_PROFILE_DOWNGRADE_CONTACT_AO_SCREEN =
  'art-profile-tier-downgrade-contact-ao-screen-disabled'
export const ART_PROFILE_DOWNGRADE_GLOW = 'art-profile-tier-downgrade-glow-disabled'

interface EffectiveCapabilities {
  readonly caps: ArtQualityTierCapabilities
  readonly localFogSource: ArtDowngradeSource
  readonly shaftSource: ArtDowngradeSource
  readonly softDepthSource: ArtDowngradeSource
  readonly contactScreenSource: ArtDowngradeSource
  readonly glowSource: ArtDowngradeSource
}

function effectiveCapabilities(
  tier: ArtQualityTier,
  host: ArtProfileHostCapabilities,
): EffectiveCapabilities {
  const base = ART_QUALITY_TIERS[tier]
  const marchedBlocked = host.marchedLocalFog === false
  const localFogMode =
    base.localFogMode === 'marched' && marchedBlocked ? 'analytic' : base.localFogMode
  const shaftsBlocked = host.localFogShafts === false
  const softBlocked = host.particleSoftDepth === false
  const screenBlocked = host.contactAOScreen === false
  const glowBlocked = host.glow === false
  return {
    caps: {
      ...base,
      localFogMode,
      localFogShafts: base.localFogShafts && !shaftsBlocked,
      particleSoftDepth: base.particleSoftDepth && !softBlocked,
      contactAOScreen: base.contactAOScreen && !screenBlocked,
      glow: base.glow && !glowBlocked,
    },
    localFogSource: marchedBlocked ? 'host' : 'tier',
    shaftSource: shaftsBlocked ? 'host' : 'tier',
    softDepthSource: softBlocked ? 'host' : 'tier',
    contactScreenSource: screenBlocked ? 'host' : 'tier',
    glowSource: glowBlocked ? 'host' : 'tier',
  }
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function deepCloneJson<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  return JSON.parse(JSON.stringify(value)) as T
}

/** Key-order-insensitive JSON equality for presentation records (all JSON-safe). */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
}

function jsonEqual(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b)
}

/** Presentation field value with absent read as explicit `null` (clear sentinel). */
function fieldValue(
  presentation: ProjectPresentation | undefined,
  field: ArtProfileField,
): unknown {
  const value = presentation?.[field]
  return value === undefined ? null : value
}

function patchFieldValue(patch: ArtProfilePatch, field: ArtProfileField): unknown {
  const value = patch[field]
  return value === undefined ? undefined : value
}

function recordActive(value: unknown): boolean {
  if (value === null || value === undefined || typeof value !== 'object') return false
  return (value as { readonly enabled?: boolean }).enabled !== false
}

function localFogActive(patch: ArtProfilePatch): boolean {
  const config = patch.localFogVolumes
  return (
    recordActive(config) &&
    Array.isArray((config as { readonly volumes?: readonly unknown[] }).volumes) &&
    (config as { readonly volumes: readonly unknown[] }).volumes.length > 0
  )
}

function particlesActive(patch: ArtProfilePatch): boolean {
  const config = patch.seededParticles
  return (
    recordActive(config) &&
    Array.isArray((config as { readonly emitters?: readonly unknown[] }).emitters) &&
    (config as { readonly emitters: readonly unknown[] }).emitters.length > 0
  )
}

function contactAOActive(patch: ArtProfilePatch): boolean {
  return recordActive(patch.contactAO)
}

// ---------------------------------------------------------------------------
// Downgrade computation + tier transform (must mirror each other)
// ---------------------------------------------------------------------------

export function artTierDowngrades(
  patch: ArtProfilePatch,
  tier: ArtQualityTier,
  host: ArtProfileHostCapabilities = {},
): readonly ArtTierDowngrade[] {
  const eff = effectiveCapabilities(tier, host)
  const caps = eff.caps
  const downgrades: ArtTierDowngrade[] = []

  if (localFogActive(patch)) {
    const config = patch.localFogVolumes as {
      readonly tier?: string
      readonly maxSamplesPerRay?: number
      readonly volumes: readonly { readonly id: string; readonly lightId?: string | null }[]
    }
    if (caps.localFogMode === 'off') {
      downgrades.push({
        effect: 'local-fog-volumes',
        field: 'localFogVolumes',
        detail: `tier "${tier}" disables local fog volumes (${config.volumes.length} authored)`,
        diagnostic: ART_PROFILE_DOWNGRADE_LOCAL_FOG_DISABLED,
        source: 'tier',
      })
    } else {
      if (
        caps.localFogMode === 'analytic' &&
        (config.tier !== 'analytic' || (config.maxSamplesPerRay ?? 8) > 0)
      ) {
        downgrades.push({
          effect: 'local-fog-volumes',
          field: 'localFogVolumes',
          detail: `marched local fog downgraded to analytic (host marched=${host.marchedLocalFog !== false}, tier "${tier}")`,
          diagnostic: ART_PROFILE_DOWNGRADE_LOCAL_FOG_ANALYTIC,
          source: eff.localFogSource,
        })
      }
      if (!caps.localFogShafts) {
        for (const volume of config.volumes) {
          if (volume.lightId !== null && volume.lightId !== undefined) {
            downgrades.push({
              effect: 'local-fog-volumes',
              field: 'localFogVolumes',
              detail: `lamp-bound shaft volume "${volume.id}" (light "${volume.lightId}") disabled`,
              diagnostic: ART_PROFILE_DOWNGRADE_SHAFT,
              source: eff.shaftSource,
              volumeId: volume.id,
            })
          }
        }
      }
    }
  }

  if (particlesActive(patch)) {
    const config = patch.seededParticles as {
      readonly maxLiveParticles?: number
      readonly emitters: readonly { readonly id: string; readonly softDistance?: number }[]
    }
    if (caps.particleMaxLive === 0) {
      downgrades.push({
        effect: 'seeded-particles',
        field: 'seededParticles',
        detail: `tier "${tier}" disables seeded particles (${config.emitters.length} authored emitters)`,
        diagnostic: ART_PROFILE_DOWNGRADE_PARTICLES_DISABLED,
        source: 'tier',
      })
    } else {
      const authoredCap = config.maxLiveParticles ?? 1024
      if (authoredCap > caps.particleMaxLive) {
        downgrades.push({
          effect: 'seeded-particles',
          field: 'seededParticles',
          detail: `particle live budget ${authoredCap} exceeds tier ceiling ${caps.particleMaxLive}`,
          diagnostic: ART_PROFILE_DOWNGRADE_PARTICLE_BUDGET,
          source: 'tier',
        })
      }
      if (!caps.particleSoftDepth) {
        for (const emitter of config.emitters) {
          // Absent softDistance resolves to a positive preset/custom default
          // in the R10 resolver, so only an explicit 0 avoids the downgrade.
          if ((emitter.softDistance ?? 0.25) > 0) {
            downgrades.push({
              effect: 'seeded-particles',
              field: 'seededParticles',
              detail: `soft-intersection depth fade disabled for emitter "${emitter.id}"`,
              diagnostic: ART_PROFILE_DOWNGRADE_PARTICLE_SOFT_DEPTH,
              source: eff.softDepthSource,
              emitterId: emitter.id,
            })
          }
        }
      }
    }
  }

  if (contactAOActive(patch)) {
    const record = patch.contactAO as {
      readonly screenEnabled?: boolean
      readonly contactEnabled?: boolean
    }
    if (!caps.contactAO) {
      downgrades.push({
        effect: 'contact-ao',
        field: 'contactAO',
        detail: `tier "${tier}" disables contact AO`,
        diagnostic: ART_PROFILE_DOWNGRADE_CONTACT_AO_DISABLED,
        source: 'tier',
      })
    } else if (
      !caps.contactAOScreen &&
      (record.screenEnabled !== false || record.contactEnabled !== false)
    ) {
      downgrades.push({
        effect: 'contact-ao',
        field: 'contactAO',
        detail: 'screen-space contact AO disabled; baked-only tier remains',
        diagnostic: ART_PROFILE_DOWNGRADE_CONTACT_AO_SCREEN,
        source: eff.contactScreenSource,
      })
    }
  }

  if (patch.glow === true && !caps.glow) {
    downgrades.push({
      effect: 'glow',
      field: 'glow',
      detail: `glow disabled by tier "${tier}"/host capability`,
      diagnostic: ART_PROFILE_DOWNGRADE_GLOW,
      source: eff.glowSource,
    })
  }

  return downgrades
}

/** Lowest tier delivering `patch` with zero downgrades (host assumed capable). */
export function minimumArtTierForPatch(patch: ArtProfilePatch): ArtQualityTier {
  if (artTierDowngrades(patch, 'minimal').length === 0) return 'minimal'
  if (artTierDowngrades(patch, 'reduced').length === 0) return 'reduced'
  return 'full'
}

function transformPatchToCapabilities(
  patch: ArtProfilePatch,
  caps: ArtQualityTierCapabilities,
): ArtProfilePatch {
  const next = deepCloneJson(patch) as Record<string, unknown>

  if (localFogActive(patch)) {
    const config = next.localFogVolumes as {
      tier?: string
      maxSamplesPerRay?: number
      volumes: { lightId?: string | null }[]
    }
    if (caps.localFogMode === 'off') {
      next.localFogVolumes = null
    } else {
      if (caps.localFogMode === 'analytic') {
        config.tier = 'analytic'
        config.maxSamplesPerRay = 0
      }
      if (!caps.localFogShafts) {
        config.volumes = config.volumes.filter(
          (volume) => volume.lightId === null || volume.lightId === undefined,
        )
        if (config.volumes.length === 0) next.localFogVolumes = null
      }
    }
  }

  if (particlesActive(patch)) {
    if (caps.particleMaxLive === 0) {
      next.seededParticles = null
    } else {
      const config = next.seededParticles as {
        maxLiveParticles?: number
        emitters: { softDistance?: number }[]
      }
      const authoredCap = config.maxLiveParticles ?? 1024
      if (authoredCap > caps.particleMaxLive) config.maxLiveParticles = caps.particleMaxLive
      if (!caps.particleSoftDepth) {
        for (const emitter of config.emitters) emitter.softDistance = 0
      }
    }
  }

  if (contactAOActive(patch)) {
    if (!caps.contactAO) {
      next.contactAO = null
    } else if (!caps.contactAOScreen) {
      const record = next.contactAO as { screenEnabled?: boolean; contactEnabled?: boolean }
      record.screenEnabled = false
      record.contactEnabled = false
    }
  }

  if (patch.glow === true && !caps.glow) {
    next.glow = null
  }

  return next as ArtProfilePatch
}

// ---------------------------------------------------------------------------
// The five shipped profiles (authored at library v1; values inside the
// strict document domains enforced by `validateProjectDocument`).
// Every profile sets/clears every owned effect field explicitly, so an
// apply is deterministic regardless of the prior presentation and the
// diff/inverse stay exact. Scene point lights, cameras and antialiasing
// are never owned: profiles only supply ambient/directional defaults.
// ---------------------------------------------------------------------------

interface RawArtProfile {
  readonly id: ArtProfileId
  readonly name: string
  readonly description: string
  readonly patch: ArtProfilePatch
}

const RAW_PROFILES: readonly RawArtProfile[] = [
  {
    id: 'deep-space',
    name: 'Deep Space',
    description:
      'Black empty space (clear background policy, near-zero ambient, faint blue star-dust) with a hard banded key light, thin distant haze, a nebula bank and full contact AO.',
    patch: {
      background: [0, 0, 0],
      ditheredLighting: true,
      grain: null,
      cinematicTone: {
        blackPoint: 0.08, shadowFloor: 0, exposure: 1.15, shoulder: 0.65,
        bands: 6, strength: 0.9, cellPx: 2, anchor: 'rest', localCoupling: 'independent',
      },
      orderedFog: {
        density: 0.004, heightDensity: 0, clearDistance: 8, farDistance: 120,
        levels: 4, orderedStrength: 0.7, cellPx: 2, anchor: 'screen',
        tint: [30, 34, 52], scattering: 0.8, backgroundPolicy: 'clear',
      },
      localFogVolumes: {
        tier: 'marched', maxSamplesPerRay: 8, levels: 4, orderedStrength: 0.9,
        volumes: [{
          id: 'nebula-bank', kind: 'sphere', center: { x: 0, y: 2, z: -6 }, radius: 4,
          density: 0.05, softness: 0.6, tint: [70, 80, 120], scattering: 0.7,
          noiseScale: 3, noiseAmount: 0.5,
        }],
      },
      seededParticles: {
        maxLiveParticles: 512, levels: 4, orderedStrength: 0.9,
        emitters: [{
          id: 'star-dust', preset: 'dust', shape: 'sphere', radius: 6,
          position: { x: 0, y: 1, z: -4 }, spawnRate: 16, lifetimeSeconds: 8,
          peakAlpha: 0.5, tint: [180, 190, 220], softDistance: 0.25, seed: 7001,
        }],
      },
      contactAO: {
        screenEnabled: true, contactEnabled: true, bakeEnabled: true,
        radiusMeters: 0.6, contactRadiusMeters: 0.25, aoStrength: 0.9,
        ambientStrength: 1, contactStrength: 0.9, resolutionScale: 1,
      },
      ambient: { color: [40, 50, 80], intensity: 0.12 },
      directional: {
        color: [255, 244, 230], intensity: 2.2, direction: { x: -0.5, y: 0.8, z: 0.6 },
      },
      glow: true,
      outlines: null,
    },
  },
  {
    id: 'low-light-survival',
    name: 'Low-Light Survival',
    description:
      'PS1 survival-horror darkness: crushed blacks with a faint floor, dense ordered ground mist, analytic mist bank, room dust without soft depth, baked-only contact AO.',
    patch: {
      background: [4, 4, 6],
      ditheredLighting: true,
      grain: { cellPx: 2, strength: 0.85, bands: 5 },
      cinematicTone: {
        blackPoint: 0.22, shadowFloor: 0.03, exposure: 1.3, shoulder: 0.8,
        bands: 5, strength: 1, cellPx: 2, anchor: 'screen', localCoupling: 'independent',
      },
      orderedFog: {
        density: 0.09, heightDensity: 0.12, clearDistance: 3, farDistance: 34,
        levels: 4, orderedStrength: 0.95, cellPx: 2, anchor: 'screen',
        tint: [86, 92, 104], scattering: 0.85, referenceHeight: 0, heightScale: 2.5,
        backgroundPolicy: 'clear',
      },
      localFogVolumes: {
        tier: 'analytic', maxSamplesPerRay: 0, levels: 4, orderedStrength: 0.95,
        volumes: [{
          id: 'ground-mist', kind: 'box', center: { x: 0, y: 0.4, z: 0 },
          halfExtents: { x: 6, y: 0.5, z: 6 }, density: 0.16, softness: 0.5,
          tint: [100, 108, 124], scattering: 0.8, noiseScale: 1.2, noiseAmount: 0.5,
        }],
      },
      seededParticles: {
        maxLiveParticles: 192, levels: 4, orderedStrength: 0.95,
        emitters: [{
          id: 'room-dust', preset: 'dust', shape: 'box',
          halfExtents: { x: 4, y: 1.2, z: 4 }, spawnRate: 10, lifetimeSeconds: 5,
          peakAlpha: 0.28, softDistance: 0, seed: 3101,
        }],
      },
      contactAO: {
        screenEnabled: false, contactEnabled: false, bakeEnabled: true,
        aoStrength: 0.85, ambientStrength: 0.9, radiusMeters: 0.5, resolutionScale: 0.5,
      },
      ambient: { color: [70, 80, 110], intensity: 0.18 },
      directional: {
        color: [150, 170, 210], intensity: 0.35, direction: { x: 0.4, y: -0.7, z: 0.3 },
      },
      glow: null,
      outlines: null,
    },
  },
  {
    id: 'retro-industrial',
    name: 'Retro Industrial',
    description:
      'Dark retro industrial bay: 4-level ordered fog at 2px cells, neutral desaturated tint, analytic mist bank + standalone shaft cone, bay dust and vent haze, warm key with glow.',
    patch: {
      background: [12, 12, 14],
      ditheredLighting: true,
      grain: { cellPx: 2, strength: 0.9, bands: 4 },
      cinematicTone: {
        blackPoint: 0.05, shadowFloor: 0.02, exposure: 1.05, shoulder: 0.7,
        bands: 5, strength: 0.95, cellPx: 2, anchor: 'screen', localCoupling: 'independent',
      },
      orderedFog: {
        density: 0.065, heightDensity: 0.03, clearDistance: 2, farDistance: 42,
        levels: 4, orderedStrength: 0.9, cellPx: 2, anchor: 'screen',
        tint: [118, 118, 112], scattering: 1, referenceHeight: 0, heightScale: 3.5,
        backgroundPolicy: 'clear',
      },
      localFogVolumes: {
        tier: 'analytic', maxSamplesPerRay: 0, levels: 4, orderedStrength: 0.9,
        volumes: [
          {
            id: 'bay-mist', kind: 'sphere', center: { x: 3, y: 1, z: -4 }, radius: 3.5,
            density: 0.12, softness: 0.45, tint: [150, 145, 130], scattering: 0.9,
            noiseAmount: 0.45,
          },
          {
            id: 'bay-shaft', kind: 'cone', apex: { x: 3, y: 3.4, z: -4 },
            direction: { x: 0, y: -1, z: 0.15 }, outerAngleDegrees: 24, range: 5,
            density: 0.1, softness: 0.4, noiseAmount: 0.3,
          },
        ],
      },
      seededParticles: {
        maxLiveParticles: 160, levels: 4, orderedStrength: 0.9,
        emitters: [
          {
            id: 'bay-dust', preset: 'dust', shape: 'sphere', radius: 3,
            position: { x: 3, y: 1, z: -4 }, spawnRate: 12, lifetimeSeconds: 5,
            peakAlpha: 0.3, softDistance: 0, seed: 4201,
          },
          {
            id: 'vent-haze', preset: 'haze', position: { x: -3, y: 2, z: -2 },
            spawnRate: 6, lifetimeSeconds: 4, peakAlpha: 0.18, softDistance: 0,
            emissiveIntensity: 1.2, tint: [255, 190, 120], seed: 4202,
          },
        ],
      },
      contactAO: {
        screenEnabled: false, contactEnabled: false, bakeEnabled: true,
        aoStrength: 0.8, ambientStrength: 0.85, contactStrength: 0.8,
        radiusMeters: 0.45, resolutionScale: 0.5,
      },
      ambient: { color: [120, 110, 95], intensity: 0.3 },
      directional: {
        color: [255, 230, 190], intensity: 0.9, direction: { x: -0.6, y: 0.9, z: 0.4 },
      },
      glow: true,
      outlines: null,
    },
  },
  {
    id: 'high-contrast-pixel',
    name: 'High-Contrast Pixel',
    description:
      'Crunchy 3-band pixel look: hard tone bands + coarse grain + outlines, short 3-level ordered fog, and no local volumes, particles, contact AO or glow (minimal-tier native).',
    patch: {
      background: [8, 8, 10],
      ditheredLighting: true,
      grain: { cellPx: 3, strength: 1, bands: 3 },
      cinematicTone: {
        blackPoint: 0.18, shadowFloor: 0, exposure: 1.25, shoulder: 0.25,
        bands: 3, strength: 1, cellPx: 3, anchor: 'screen', localCoupling: 'independent',
      },
      orderedFog: {
        density: 0.05, heightDensity: 0, clearDistance: 4, farDistance: 36,
        levels: 3, orderedStrength: 1, cellPx: 3, anchor: 'screen',
        tint: [140, 140, 140], scattering: 1, backgroundPolicy: 'clear',
      },
      localFogVolumes: null,
      seededParticles: null,
      contactAO: null,
      ambient: { color: [90, 90, 90], intensity: 0.25 },
      directional: {
        color: [255, 255, 255], intensity: 1.6, direction: { x: -0.5, y: 1, z: 0.5 },
      },
      glow: null,
      outlines: true,
    },
  },
  {
    id: 'cinematic-low-poly',
    name: 'Cinematic Low-Poly',
    description:
      'Full showcase: soft shoulder tone curve, gentle 6-level fog, marched shaft cone + mist bank, soft-depth dust/haze, screen contact AO and glow.',
    patch: {
      background: [16, 18, 24],
      ditheredLighting: true,
      grain: null,
      cinematicTone: {
        blackPoint: 0.02, shadowFloor: 0.015, exposure: 1.1, shoulder: 0.85,
        bands: 10, strength: 0.7, cellPx: 2, anchor: 'rest', localCoupling: 'independent',
      },
      orderedFog: {
        density: 0.02, heightDensity: 0.01, clearDistance: 6, farDistance: 90,
        levels: 6, orderedStrength: 0.6, cellPx: 2, anchor: 'screen',
        tint: [128, 134, 150], scattering: 0.9, heightScale: 6,
        backgroundPolicy: 'clear',
      },
      localFogVolumes: {
        tier: 'marched', maxSamplesPerRay: 8, levels: 6, orderedStrength: 0.6,
        volumes: [
          {
            id: 'hero-shaft', kind: 'cone', apex: { x: 2, y: 4, z: 2 },
            direction: { x: -0.2, y: -1, z: -0.2 }, outerAngleDegrees: 20, range: 7,
            density: 0.07, softness: 0.5, tint: [255, 214, 150], scattering: 0.9,
            noiseAmount: 0.25,
          },
          {
            id: 'hero-bank', kind: 'box', center: { x: 0, y: 0.6, z: -3 },
            halfExtents: { x: 5, y: 0.7, z: 3 }, density: 0.09, softness: 0.55,
            tint: [150, 158, 175], scattering: 0.85, noiseAmount: 0.4,
          },
        ],
      },
      seededParticles: {
        maxLiveParticles: 768, levels: 6, orderedStrength: 0.6,
        emitters: [
          {
            id: 'hero-dust', preset: 'dust', shape: 'sphere', radius: 4,
            position: { x: 0, y: 1.5, z: 0 }, spawnRate: 28, lifetimeSeconds: 7,
            peakAlpha: 0.4, softDistance: 0.35, seed: 5101,
          },
          {
            id: 'hero-haze', preset: 'haze', position: { x: 2, y: 1, z: -2 },
            spawnRate: 10, lifetimeSeconds: 5, peakAlpha: 0.25, softDistance: 0.6,
            seed: 5102,
          },
        ],
      },
      contactAO: {
        screenEnabled: true, contactEnabled: true, bakeEnabled: true,
        radiusMeters: 0.55, contactRadiusMeters: 0.22, aoStrength: 0.95,
        ambientStrength: 1, contactStrength: 0.95, directionCount: 8,
        stepsPerDirection: 4, resolutionScale: 0.5,
      },
      ambient: { color: [140, 150, 180], intensity: 0.45 },
      directional: {
        color: [255, 240, 220], intensity: 1.4, direction: { x: -0.45, y: 0.85, z: 0.55 },
      },
      glow: true,
      outlines: null,
    },
  },
]

/** The five shipped profiles (library v1), patches frozen against mutation. */
export const ART_PROFILES: readonly ArtProfile[] = Object.freeze(
  RAW_PROFILES.map((raw) =>
    Object.freeze({
      id: raw.id,
      version: ART_PROFILE_LIBRARY_VERSION,
      name: raw.name,
      description: raw.description,
      requiredTier: minimumArtTierForPatch(raw.patch),
      patch: Object.freeze(deepCloneJson(raw.patch)),
    }),
  ),
)

export function getArtProfile(id: string): ArtProfile | null {
  return ART_PROFILES.find((profile) => profile.id === id) ?? null
}

export function listArtProfiles(): readonly ArtProfile[] {
  return ART_PROFILES
}

// ---------------------------------------------------------------------------
// Planner: diff + inverse + pure next document
// ---------------------------------------------------------------------------

export interface ArtProfileDiffEntry {
  readonly field: ArtProfileField
  /** Before value (deep clone); `null` = field absent. */
  readonly before: unknown
  /** After value (deep clone); `null` = field absent/cleared. */
  readonly after: unknown
}

export interface PlanArtProfileOptions {
  readonly tier?: ArtQualityTier
  readonly output?: ArtProfileOutputKind
  readonly capabilities?: ArtProfileHostCapabilities
}

export interface ArtProfilePlan {
  readonly ok: boolean
  readonly profileId: string | null
  readonly profileVersion: number | null
  readonly requestedTier: ArtQualityTier
  readonly output: ArtProfileOutputKind
  /** Tier actually applied (interactive downgrades keep requested tier + diagnostics). */
  readonly effectiveTier: ArtQualityTier
  readonly requiredTier: ArtQualityTier | null
  readonly downgrades: readonly ArtTierDowngrade[]
  readonly diagnostics: readonly string[]
  /** Refusal reasons (empty when `ok`). */
  readonly refusals: readonly string[]
  /** Effective patch to apply; `null` on refusal or legacy bypass. */
  readonly patch: ArtProfilePatch | null
  /** Inverse patch restoring the prior presentation (one undo step). */
  readonly inversePatch: ArtProfilePatch
  readonly diff: readonly ArtProfileDiffEntry[]
  /** Pure next document; the input reference on legacy bypass / no-op. `null` on refusal. */
  readonly nextDocument: ProjectDocument | null
}

const LEGACY_PLAN_DIAGNOSTICS: readonly string[] = [ART_PROFILE_LEGACY_BYPASS]

function diffPresentations(
  before: ProjectPresentation | undefined,
  after: ProjectPresentation | undefined,
): ArtProfileDiffEntry[] {
  const diff: ArtProfileDiffEntry[] = []
  for (const field of ART_PROFILE_FIELDS) {
    const beforeValue = fieldValue(before, field)
    const afterValue = fieldValue(after, field)
    if (!jsonEqual(beforeValue, afterValue)) {
      diff.push({
        field,
        before: deepCloneJson(beforeValue),
        after: deepCloneJson(afterValue),
      })
    }
  }
  return diff
}

function inversePatchFromDiff(diff: readonly ArtProfileDiffEntry[]): ArtProfilePatch {
  const inverse: Record<string, unknown> = {}
  for (const entry of diff) {
    inverse[entry.field] = entry.before === null ? null : deepCloneJson(entry.before)
  }
  return inverse as ArtProfilePatch
}

function refusalPlan(
  document: ProjectDocument,
  profile: ArtProfile | null,
  options: Required<PlanArtProfileOptions>,
  refusals: readonly string[],
  downgrades: readonly ArtTierDowngrade[] = [],
): ArtProfilePlan {
  void document
  return {
    ok: false,
    profileId: profile?.id ?? null,
    profileVersion: profile?.version ?? null,
    requestedTier: options.tier,
    output: options.output,
    effectiveTier: options.tier,
    requiredTier: profile?.requiredTier ?? null,
    downgrades,
    diagnostics: [...refusals],
    refusals: [...refusals],
    patch: null,
    inversePatch: {},
    diff: [],
    nextDocument: null,
  }
}

/**
 * Plan applying a profile (or legacy bypass) to `document`. Pure: the
 * input is never mutated. See the module doc for refusal/downgrade rules.
 */
export function planArtProfile(
  document: ProjectDocument,
  profile: ArtProfile | string | null | undefined,
  options: PlanArtProfileOptions = {},
): ArtProfilePlan {
  const resolvedOptions: Required<PlanArtProfileOptions> = {
    tier: options.tier ?? 'full',
    output: options.output ?? 'interactive',
    capabilities: options.capabilities ?? {},
  }

  // Legacy bypass: no profile -> byte-identical legacy document.
  if (profile === null || profile === undefined) {
    return {
      ok: true,
      profileId: null,
      profileVersion: null,
      requestedTier: resolvedOptions.tier,
      output: resolvedOptions.output,
      effectiveTier: resolvedOptions.tier,
      requiredTier: null,
      downgrades: [],
      diagnostics: [...LEGACY_PLAN_DIAGNOSTICS],
      refusals: [],
      patch: null,
      inversePatch: {},
      diff: [],
      nextDocument: document,
    }
  }

  const resolved = typeof profile === 'string' ? getArtProfile(profile) : profile
  if (resolved === null || typeof resolved !== 'object' || typeof resolved.id !== 'string') {
    return refusalPlan(document, null, resolvedOptions, [
      `${ART_PROFILE_UNKNOWN}: unknown art profile "${String(profile)}"`,
    ])
  }
  if (resolved.version !== ART_PROFILE_LIBRARY_VERSION) {
    return refusalPlan(document, resolved, resolvedOptions, [
      `${ART_PROFILE_VERSION_UNSUPPORTED}: profile "${resolved.id}" version ${String(resolved.version)}; library supports v${ART_PROFILE_LIBRARY_VERSION}`,
    ])
  }
  if (resolved.patch === null || typeof resolved.patch !== 'object') {
    return refusalPlan(document, resolved, resolvedOptions, [
      `${ART_PROFILE_INVALID_PATCH}: profile "${resolved.id}" carries no patch object`,
    ])
  }

  const downgrades = artTierDowngrades(
    resolved.patch,
    resolvedOptions.tier,
    resolvedOptions.capabilities,
  )

  // Final/offline: any downgrade is a refusal, never a silent substitution.
  if (downgrades.length > 0 && resolvedOptions.output !== 'interactive') {
    const refusals = downgrades.map(
      (downgrade) =>
        `${ART_PROFILE_FINAL_TIER_UNSUPPORTED}: ${downgrade.diagnostic} (${downgrade.source}) ${downgrade.detail}`,
    )
    refusals.push(
      `${ART_PROFILE_FINAL_TIER_UNSUPPORTED}: profile "${resolved.id}" (requires tier "${resolved.requiredTier}") cannot be delivered at requested tier "${resolvedOptions.tier}" for ${resolvedOptions.output} output; explicit fallback selection is required`,
    )
    return refusalPlan(document, resolved, resolvedOptions, refusals, downgrades)
  }

  const caps = effectiveCapabilities(resolvedOptions.tier, resolvedOptions.capabilities).caps
  const effectivePatch = transformPatchToCapabilities(resolved.patch, caps)
  const candidate = patchProjectPresentation(
    document,
    effectivePatch as ProjectPresentationPatch,
  )
  // `patchProjectPresentation` compares the background tuple by reference,
  // so a deep-equal re-apply can still return a fresh document. The
  // planner owns the no-op guarantee by value: an empty diff over the
  // owned fields returns the input document itself.
  const nextDocument =
    diffPresentations(document.presentation, candidate.presentation).length === 0
      ? document
      : candidate

  // Reject only validation issues the patch itself introduces; a document
  // that was already invalid upstream keeps its pre-existing issues.
  const beforeIssues = new Set(
    validateProjectDocument(document).map((issue) => `${issue.path} ${issue.message}`),
  )
  const newIssues =
    nextDocument === document
      ? []
      : validateProjectDocument(nextDocument).filter(
          (issue) => !beforeIssues.has(`${issue.path} ${issue.message}`),
        )
  if (newIssues.length > 0) {
    return refusalPlan(
      document,
      resolved,
      resolvedOptions,
      newIssues.map(
        (issue) =>
          `${ART_PROFILE_INVALID_PATCH}: ${issue.path} ${issue.message}`,
      ),
      downgrades,
    )
  }

  const diff = diffPresentations(document.presentation, nextDocument.presentation)
  const diagnostics: string[] = downgrades.map(
    (downgrade) =>
      `${downgrade.diagnostic} (${downgrade.source}, interactive tier adaptation): ${downgrade.detail}`,
  )
  if (nextDocument === document) diagnostics.push(ART_PROFILE_ALREADY_APPLIED)

  return {
    ok: true,
    profileId: resolved.id,
    profileVersion: resolved.version,
    requestedTier: resolvedOptions.tier,
    output: resolvedOptions.output,
    effectiveTier: resolvedOptions.tier,
    requiredTier: resolved.requiredTier,
    downgrades,
    diagnostics,
    refusals: [],
    patch: effectivePatch,
    inversePatch: inversePatchFromDiff(diff),
    diff,
    nextDocument,
  }
}

/**
 * Apply a successful plan's inverse patch (the one-undo step). Throws on a
 * refused/legacy plan with no inverse semantics beyond the empty patch.
 */
export function applyArtProfileInverse(
  document: ProjectDocument,
  plan: ArtProfilePlan,
): ProjectDocument {
  if (!plan.ok || plan.nextDocument === null) {
    throw new Error(
      `cannot apply inverse of refused art profile plan: ${plan.refusals.join('; ')}`,
    )
  }
  return patchProjectPresentation(document, plan.inversePatch as ProjectPresentationPatch)
}

// ---------------------------------------------------------------------------
// Detection + export-loss lines
// ---------------------------------------------------------------------------

export interface ArtProfileDetection {
  readonly profileId: string
  readonly profileVersion: number
  readonly matchedFields: number
}

/** Exact match: every field the profile patch sets/clears equals the presentation. */
export function detectArtProfile(
  presentation: ProjectPresentation | undefined,
): ArtProfileDetection | null {
  for (const profile of ART_PROFILES) {
    const fields = ART_PROFILE_FIELDS.filter(
      (field) => patchFieldValue(profile.patch, field) !== undefined,
    )
    if (fields.length === 0) continue
    const matched = fields.every((field) =>
      jsonEqual(fieldValue(presentation, field), patchFieldValue(profile.patch, field)),
    )
    if (matched) {
      return {
        profileId: profile.id,
        profileVersion: profile.version,
        matchedFields: fields.length,
      }
    }
  }
  return null
}

const EFFECT_LABELS: Readonly<Record<string, string>> = {
  cinematicTone: 'cinematic tone',
  orderedFog: 'ordered fog',
  localFogVolumes: 'local fog volumes',
  seededParticles: 'seeded particles',
  contactAO: 'contact AO',
  grain: 'grain profile',
  glow: 'glow',
  outlines: 'outlines',
  ambient: 'ambient light default',
  directional: 'directional light default',
}

function activeEffectLabels(
  presentation: ProjectPresentation | undefined,
  patch: ArtProfilePatch,
): string[] {
  const labels: string[] = []
  for (const field of ART_PROFILE_FIELDS) {
    if (patchFieldValue(patch, field) === undefined) continue
    const value = fieldValue(presentation, field)
    let active = false
    if (field === 'localFogVolumes') active = localFogActive(patch) && recordActive(value)
    else if (field === 'seededParticles') active = particlesActive(patch) && recordActive(value)
    else if (field === 'glow' || field === 'outlines') active = value === true
    else if (field === 'background' || field === 'ditheredLighting') active = false
    else active = recordActive(value)
    if (active) labels.push(EFFECT_LABELS[field] ?? field)
  }
  return labels
}

/**
 * Native-only GLB warning lines for a presentation matching a shipped
 * profile. Empty when no profile matches exactly or no profiled effect is
 * active, so non-profile documents keep their existing lines byte-identical.
 */
export function artProfileExportWarningLines(
  presentation: ProjectPresentation | undefined,
): readonly string[] {
  const detection = detectArtProfile(presentation)
  if (detection === null) return []
  const profile = getArtProfile(detection.profileId)
  if (profile === null) return []
  const labels = activeEffectLabels(presentation, profile.patch)
  if (labels.length === 0) return []
  return [
    `Art profile "${profile.id}" (library v${profile.version}: ${labels.join(', ')}) relies on native-only presentation effects that are not exported to GLB; recreate the profile's presentation records in the runtime renderer.`,
  ]
}

// ---------------------------------------------------------------------------
// Aggregated resolved-pass diagnostics
// ---------------------------------------------------------------------------

export interface ArtPassDiagnostic {
  /** Pipeline pass id, in rendering order. */
  readonly pass: string
  readonly active: boolean
  /** Existing library summary for the pass, or `null` when inactive. */
  readonly summary: unknown
  /** Fallback/warning reasons attached to this pass. */
  readonly fallbacks: readonly string[]
}

export interface ArtFallbackEntry {
  readonly effect: string
  readonly reason: string
}

export interface ResolvedArtProfileDiagnostics {
  readonly profileId: string | null
  readonly profileVersion: number | null
  /** True when every cinematic effect resolves inactive (legacy path). */
  readonly legacy: boolean
  readonly passes: readonly ArtPassDiagnostic[]
  readonly activeEffects: readonly string[]
  readonly slots: {
    readonly legacyPointLights: number
    readonly typedLightsAuthored: number
    readonly typedActiveLocal: number
    readonly typedEnabledByKind: Readonly<Record<TypedLightKind, number>>
    readonly totalActiveLocal: number
    readonly localSlotBudget: number
    readonly localSlotOverflow: number
    readonly localFogVolumesAccepted: number
    readonly particleEmittersAccepted: number
    readonly particleLiveAllowanceTotal: number
  }
  readonly fallbacks: readonly ArtFallbackEntry[]
  readonly diagnostics: readonly string[]
  readonly warnings: readonly string[]
  readonly shaderBudget: {
    readonly uniformVectorsKnown: number
    readonly samplersKnown: number
    readonly byEffect: Readonly<Record<string, number>>
  }
  readonly summaries: {
    readonly cinematicTone: unknown
    readonly orderedFog: unknown
    readonly localFogVolumes: unknown
    readonly seededParticles: unknown
    readonly contactAO: unknown
  }
}

export interface SummarizeArtProfileOptions {
  /** Explicit profile id (e.g. from a plan); otherwise exact detection is used. */
  readonly profileId?: string
  readonly contactAOCapabilities?: ContactAOCapabilities
  /** Evaluated typed locals for lamp-bound local-fog shafts; default none. */
  readonly localFogLamps?: readonly ResolvedTypedLocalLight[]
}

/**
 * Aggregate resolved pass diagnostics for a document from the existing
 * per-effect resolvers/summaries. Pure; authored records are cast to the
 * viewport shapes exactly as the export wiring does (structurally identical).
 */
export function summarizeArtProfile(
  document: Pick<ProjectDocument, 'presentation' | 'lights'>,
  options: SummarizeArtProfileOptions = {},
): ResolvedArtProfileDiagnostics {
  const presentation = document.presentation
  const detection =
    options.profileId !== undefined
      ? (() => {
          const profile = getArtProfile(options.profileId)
          return profile === null
            ? null
            : {
                profileId: profile.id,
                profileVersion: profile.version,
                matchedFields: 0,
              }
        })()
      : detectArtProfile(presentation)

  const tone = resolveCinematicTone(
    (presentation?.cinematicTone ?? null) as ViewportCinematicToneRecord | null,
  )
  const fog = resolveOrderedFog(
    (presentation?.orderedFog ?? null) as ViewportOrderedFogRecord | null,
  )
  const localFog = resolveLocalFogPlan(
    (presentation?.localFogVolumes ?? null) as ViewportLocalFogVolumesConfig | null,
    options.localFogLamps ?? [],
  )
  const particles = resolveSeededParticlePlan(
    (presentation?.seededParticles ?? null) as ViewportSeededParticlesConfig | null,
  )
  const contact = resolveContactAO(
    (presentation?.contactAO ?? null) as ViewportContactAORecord | null,
    options.contactAOCapabilities ?? {},
  )

  const fallbacks: ArtFallbackEntry[] = []
  const diagnostics: string[] = []
  const warnings: string[] = []

  for (const drop of localFog.report.dropped) {
    fallbacks.push({
      effect: 'local-fog-volumes',
      reason: `volume "${drop.id}" (${drop.kind}) dropped: ${drop.reason}`,
    })
  }
  fallbacks.push(...localFog.report.diagnostics.map((reason) => ({
    effect: 'local-fog-volumes', reason,
  })))
  warnings.push(...localFog.report.warnings)
  diagnostics.push(...localFog.report.diagnostics)

  for (const drop of particles.report.dropped) {
    fallbacks.push({
      effect: 'seeded-particles',
      reason: `emitter "${drop.id}" dropped: ${drop.reason}`,
    })
  }
  fallbacks.push(...particles.report.diagnostics.map((reason) => ({
    effect: 'seeded-particles', reason,
  })))
  warnings.push(...particles.report.warnings)
  diagnostics.push(...particles.report.diagnostics)
  if (particles.plan !== null) {
    for (const emitter of particles.plan.emitters) {
      if (emitter.truncatedAnalyticCount > 0) {
        fallbacks.push({
          effect: 'seeded-particles',
          reason: `emitter "${emitter.id}" truncated by ${emitter.truncatedAnalyticCount} live particle(s) (allowance ${emitter.liveAllowance} of analytic ${emitter.analyticMaxLive})`,
        })
      }
    }
  }

  const contactPlan = contact.plan
  if (contactPlan !== null) {
    for (const reason of contactPlan.diagnostics) {
      fallbacks.push({ effect: 'contact-ao', reason })
    }
    if (contactPlan.tier === 'contact-ao-unavailable') {
      fallbacks.push({
        effect: 'contact-ao',
        reason: `tier "contact-ao-unavailable" (screen=${String(contactPlan.resolved.screenEnabled)}, contact=${String(contactPlan.resolved.contactEnabled)}, bake=${String(contactPlan.resolved.bakeEnabled)})`,
      })
    }
  }
  diagnostics.push(...contact.report.diagnostics)
  warnings.push(...contact.report.warnings)

  const typed = documentTypedLights(document)
  const byKind: Record<TypedLightKind, number> = {
    point: 0, spot: 0, directional: 0, rectangular: 0,
  }
  for (const light of typed) {
    if (light.enabled) byKind[light.kind] += 1
  }
  const legacyPointLights = presentation?.pointLights?.length ?? 0
  const totalActiveLocal = totalActiveLocalLightCount(document)
  if (totalActiveLocal > MAX_LOCAL_LIGHT_SLOTS) {
    const reason =
      `${ART_PROFILE_LOCAL_SLOT_BUDGET}: ${totalActiveLocal} active local lights ` +
      `(${legacyPointLights} legacy + ${activeLocalTypedLightCount(typed)} typed) exceed the shared ${MAX_LOCAL_LIGHT_SLOTS}-slot budget; rig resolution drops overflow by name`
    fallbacks.push({ effect: 'surface-lighting', reason })
    diagnostics.push(reason)
  }

  const byEffectBudget: Record<string, number> = {}
  let uniformVectorsKnown = 0
  let samplersKnown = 0
  if (fog !== null) {
    byEffectBudget.orderedFog = orderedFogShaderBudget().uniformVectors
    uniformVectorsKnown += byEffectBudget.orderedFog
  }
  if (localFog.plan !== null) {
    byEffectBudget.localFogVolumes = localFogShaderBudget().uniformVectors
    uniformVectorsKnown += byEffectBudget.localFogVolumes
  }
  if (particles.plan !== null) {
    byEffectBudget.seededParticles = seededParticlesShaderBudget().uniformVectors
    uniformVectorsKnown += byEffectBudget.seededParticles
  }
  if (contactPlan !== null) {
    const budget = contactAOShaderBudget()
    byEffectBudget.contactAO = budget.uniformVectors
    uniformVectorsKnown += budget.uniformVectors
    samplersKnown += budget.samplers
  }

  const passes: ArtPassDiagnostic[] = [
    {
      pass: 'surface-lighting',
      active: true,
      summary: {
        ambientAuthored: presentation?.ambient !== undefined,
        directionalAuthored: presentation?.directional !== undefined,
        grainAuthored: presentation?.grain !== undefined,
        legacyPointLights,
      },
      fallbacks: fallbacks
        .filter((entry) => entry.effect === 'surface-lighting')
        .map((entry) => entry.reason),
    },
    {
      pass: 'contact-ao',
      active: contactPlan !== null,
      summary: contactAOSummary(contactPlan),
      fallbacks: fallbacks
        .filter((entry) => entry.effect === 'contact-ao')
        .map((entry) => entry.reason),
    },
    {
      pass: 'cinematic-tone',
      active: tone !== null,
      summary: cinematicToneSummary(tone),
      fallbacks: [],
    },
    {
      pass: 'ordered-fog',
      active: fog !== null,
      summary: orderedFogSummary(fog),
      fallbacks: [],
    },
    {
      pass: 'local-fog',
      active: localFog.plan !== null,
      summary: localFogSummary(localFog.plan),
      fallbacks: fallbacks
        .filter((entry) => entry.effect === 'local-fog-volumes')
        .map((entry) => entry.reason),
    },
    {
      pass: 'seeded-particles',
      active: particles.plan !== null,
      summary: seededParticlesSummary(particles.plan),
      fallbacks: fallbacks
        .filter((entry) => entry.effect === 'seeded-particles')
        .map((entry) => entry.reason),
    },
    {
      pass: 'glow',
      active: presentation?.glow === true,
      summary: presentation?.glow === true ? { active: true } : null,
      fallbacks: [],
    },
  ]

  return {
    profileId: detection?.profileId ?? null,
    profileVersion: detection?.profileVersion ?? null,
    legacy:
      tone === null &&
      fog === null &&
      localFog.plan === null &&
      particles.plan === null &&
      contactPlan === null,
    passes,
    activeEffects: passes.filter((pass) => pass.active).map((pass) => pass.pass),
    slots: {
      legacyPointLights,
      typedLightsAuthored: typed.length,
      typedActiveLocal: activeLocalTypedLightCount(typed),
      typedEnabledByKind: byKind,
      totalActiveLocal,
      localSlotBudget: MAX_LOCAL_LIGHT_SLOTS,
      localSlotOverflow: Math.max(0, totalActiveLocal - MAX_LOCAL_LIGHT_SLOTS),
      localFogVolumesAccepted: localFog.plan?.volumes.length ?? 0,
      particleEmittersAccepted: particles.plan?.emitters.length ?? 0,
      particleLiveAllowanceTotal:
        particles.plan?.emitters.reduce((sum, emitter) => sum + emitter.liveAllowance, 0) ?? 0,
    },
    fallbacks,
    diagnostics,
    warnings,
    shaderBudget: { uniformVectorsKnown, samplersKnown, byEffect: byEffectBudget },
    summaries: {
      cinematicTone: cinematicToneSummary(tone),
      orderedFog: orderedFogSummary(fog),
      localFogVolumes: localFogSummary(localFog.plan),
      seededParticles: seededParticlesSummary(particles.plan),
      contactAO: contactAOSummary(contactPlan),
    },
  }
}
