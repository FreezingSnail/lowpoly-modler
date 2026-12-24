import { describe, expect, it } from 'vitest'
import {
  createProject,
  validateProjectDocument,
  type ProjectDocument,
} from '../editor/document'
import {
  ART_PROFILES,
  ART_PROFILE_FIELDS,
  ART_PROFILE_FINAL_TIER_UNSUPPORTED,
  ART_PROFILE_LIBRARY_VERSION,
  applyArtProfileInverse,
  artProfileExportWarningLines,
  artTierDowngrades,
  detectArtProfile,
  getArtProfile,
  listArtProfiles,
  minimumArtTierForPatch,
  planArtProfile,
  summarizeArtProfile,
  type ArtProfile,
  type ArtQualityTier,
} from './artProfiles'
import type { TypedLightRecord } from '../editor/typedLights'

function fixtureDocument(): ProjectDocument {
  return createProject({
    id: 'art-profile-fixture',
    name: 'Art profile fixture',
    presentation: {
      background: [9, 9, 9],
      glow: false,
      ambient: { color: [200, 200, 200], intensity: 0.5 },
      pointLights: [
        { id: 'scene-point', color: [255, 180, 90], position: { x: 2, y: 1, z: 0 }, intensity: 3, range: 6 },
      ],
    },
  })
}

function typedPoint(id: string, enabled = true): TypedLightRecord {
  return {
    id,
    kind: 'point',
    parentNodeId: null,
    position: { x: 0, y: 1, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    enabled,
    intensity: 1,
    color: [255, 255, 255],
    range: 5,
  }
}

/** Summary accessors over the aggregated diagnostics. */
function passSummary(doc: ProjectDocument, pass: string): Record<string, unknown> | null {
  const found = summarizeArtProfile(doc).passes.find((entry) => entry.pass === pass)
  if (found === undefined) throw new Error(`missing pass ${pass}`)
  return found.summary as Record<string, unknown> | null
}

describe('art profile library (R11)', () => {
  it('ships the five named profiles at library v1 with derived required tiers', () => {
    expect(ART_PROFILES).toHaveLength(5)
    expect(listArtProfiles().map((p) => p.id)).toEqual([
      'deep-space',
      'low-light-survival',
      'retro-industrial',
      'high-contrast-pixel',
      'cinematic-low-poly',
    ])
    for (const profile of ART_PROFILES) {
      expect(profile.version).toBe(ART_PROFILE_LIBRARY_VERSION)
      expect(profile.name.length).toBeGreaterThan(0)
      // requiredTier is derived: recomputing the minimum tier from the
      // patch data alone must reproduce it (no hand-stamped drift).
      expect(minimumArtTierForPatch(profile.patch)).toBe(profile.requiredTier)
      // Every shipped profile is authoritative over every owned field.
      for (const field of ART_PROFILE_FIELDS) {
        expect(profile.patch[field], `${profile.id}.${field} authored`).not.toBeUndefined()
      }
    }
    expect(getArtProfile('deep-space')?.requiredTier).toBe('full')
    expect(getArtProfile('low-light-survival')?.requiredTier).toBe('reduced')
    expect(getArtProfile('retro-industrial')?.requiredTier).toBe('reduced')
    expect(getArtProfile('high-contrast-pixel')?.requiredTier).toBe('minimal')
    expect(getArtProfile('cinematic-low-poly')?.requiredTier).toBe('full')
    expect(getArtProfile('no-such-profile')).toBeNull()
  })

  it('applies each profile to a fixture doc with the intended resolved effects', () => {
    const expectations: Record<
      string,
      {
        tier: ArtQualityTier
        toneBands: number | null
        fogLevels: number | null
        localFog: { count: number; tier: string } | null
        particleEmitters: number | null
        contactTier: string | null
        glow: boolean
      }
    > = {
      'deep-space': {
        tier: 'full', toneBands: 6, fogLevels: 4,
        localFog: { count: 1, tier: 'marched' }, particleEmitters: 1,
        contactTier: 'contact-ao-full', glow: true,
      },
      'low-light-survival': {
        tier: 'reduced', toneBands: 5, fogLevels: 4,
        localFog: { count: 1, tier: 'analytic' }, particleEmitters: 1,
        contactTier: 'contact-ao-baked-only', glow: false,
      },
      'retro-industrial': {
        tier: 'reduced', toneBands: 5, fogLevels: 4,
        localFog: { count: 2, tier: 'analytic' }, particleEmitters: 2,
        contactTier: 'contact-ao-baked-only', glow: true,
      },
      'high-contrast-pixel': {
        tier: 'minimal', toneBands: 3, fogLevels: 3,
        localFog: null, particleEmitters: null,
        contactTier: null, glow: false,
      },
      'cinematic-low-poly': {
        tier: 'full', toneBands: 10, fogLevels: 6,
        localFog: { count: 2, tier: 'marched' }, particleEmitters: 2,
        contactTier: 'contact-ao-half-res', glow: true,
      },
    }

    for (const profile of ART_PROFILES) {
      const doc = fixtureDocument()
      const plan = planArtProfile(doc, profile.id)
      expect(plan.ok, profile.id).toBe(true)
      expect(plan.downgrades).toEqual([])
      const next = plan.nextDocument!
      // Applied documents stay inside the strict document domains.
      expect(validateProjectDocument(next), `${profile.id} valid`).toEqual([])
      // Scene point lights are not profile-owned and survive verbatim.
      expect(next.presentation?.pointLights).toEqual(doc.presentation?.pointLights)

      const expected = expectations[profile.id]!
      const diagnostics = summarizeArtProfile(next, { profileId: profile.id })
      expect(diagnostics.profileId).toBe(profile.id)
      expect(diagnostics.legacy).toBe(false)

      const tone = diagnostics.summaries.cinematicTone as { bands: number } | null
      expect(tone?.bands, `${profile.id} tone bands`).toBe(expected.toneBands)
      const fog = diagnostics.summaries.orderedFog as { levels: number } | null
      expect(fog?.levels, `${profile.id} fog levels`).toBe(expected.fogLevels)

      const localFog = passSummary(next, 'local-fog')
      if (expected.localFog === null) {
        expect(localFog).toBeNull()
      } else {
        expect(localFog?.volumeCount).toBe(expected.localFog.count)
        expect(localFog?.tier).toBe(expected.localFog.tier)
      }

      const particles = diagnostics.summaries.seededParticles as
        | { emitterCount: number }
        | null
      expect(particles?.emitterCount ?? null, `${profile.id} emitters`).toBe(
        expected.particleEmitters,
      )

      const contact = diagnostics.summaries.contactAO as { tier: string } | null
      expect(contact?.tier ?? null, `${profile.id} contact tier`).toBe(expected.contactTier)
      expect(
        diagnostics.passes.find((pass) => pass.pass === 'glow')?.active,
        `${profile.id} glow`,
      ).toBe(expected.glow)

      // Detection agrees with the applied profile.
      expect(detectArtProfile(next.presentation)?.profileId).toBe(profile.id)
    }
  })

  it('produces an inspectable diff and a one-step inverse (undo round-trip)', () => {
    const doc = fixtureDocument()
    const plan = planArtProfile(doc, 'deep-space')
    expect(plan.ok).toBe(true)
    const toneEntry = plan.diff.find((entry) => entry.field === 'cinematicTone')
    expect(toneEntry?.before).toBeNull()
    expect(toneEntry?.after).toMatchObject({ bands: 6, exposure: 1.15 })
    const glowEntry = plan.diff.find((entry) => entry.field === 'glow')
    expect(glowEntry?.before).toBe(false)
    expect(glowEntry?.after).toBe(true)
    // Inverse keys are exactly the diff fields.
    expect(Object.keys(plan.inversePatch).sort()).toEqual(
      plan.diff.map((entry) => entry.field).sort(),
    )

    const restored = applyArtProfileInverse(plan.nextDocument!, plan)
    expect(restored.presentation).toEqual(doc.presentation)
    // Deep-equal round-trip; JSON-equal here because fixtures are in the
    // patch cloners' canonical key order (a non-canonical input order need
    // not round-trip byte-identically — restoration is by value).
    expect(JSON.stringify(restored)).toBe(JSON.stringify(doc))

    // Round-trip from a presentation-free legacy doc restores its absence.
    const bare = createProject({ id: 'bare', name: 'Bare' })
    const barePlan = planArtProfile(bare, 'retro-industrial')
    expect(barePlan.ok).toBe(true)
    const bareRestored = applyArtProfileInverse(barePlan.nextDocument!, barePlan)
    expect(bareRestored.presentation).toBeUndefined()
    expect(JSON.stringify(bareRestored)).toBe(JSON.stringify(bare))
  })

  it('re-applying the same profile is a same-reference no-op', () => {
    const first = planArtProfile(fixtureDocument(), 'cinematic-low-poly')
    const second = planArtProfile(first.nextDocument!, 'cinematic-low-poly')
    expect(second.ok).toBe(true)
    expect(second.nextDocument).toBe(first.nextDocument)
    expect(second.diff).toEqual([])
    expect(second.diagnostics).toContain('art-profile-already-applied')
  })

  it('legacy bypass: no profile returns the identical document', () => {
    const doc = fixtureDocument()
    for (const profile of [null, undefined] as const) {
      const plan = planArtProfile(doc, profile)
      expect(plan.ok).toBe(true)
      expect(plan.nextDocument).toBe(doc)
      expect(JSON.stringify(plan.nextDocument)).toBe(JSON.stringify(doc))
      expect(plan.diff).toEqual([])
      expect(plan.diagnostics).toContain('art-profile-legacy-bypass')
    }
    const summary = summarizeArtProfile(doc)
    expect(summary.legacy).toBe(true)
    expect(summary.profileId).toBeNull()
    expect(summary.summaries).toEqual({
      cinematicTone: null,
      orderedFog: null,
      localFogVolumes: null,
      seededParticles: null,
      contactAO: null,
    })
  })

  it('refuses silent downgrade in final/offline output (positive control at required tier)', () => {
    const doc = fixtureDocument()
    for (const output of ['final', 'offline'] as const) {
      const refused = planArtProfile(doc, 'deep-space', { tier: 'minimal', output })
      expect(refused.ok).toBe(false)
      expect(refused.nextDocument).toBeNull()
      expect(refused.patch).toBeNull()
      expect(refused.refusals.length).toBeGreaterThan(0)
      expect(refused.refusals.join(' ')).toContain(ART_PROFILE_FINAL_TIER_UNSUPPORTED)
      expect(refused.downgrades.map((d) => d.diagnostic)).toContain(
        'art-profile-tier-downgrade-local-fog-disabled',
      )
      // Input untouched by the refusal.
      expect(doc.presentation?.cinematicTone).toBeUndefined()
    }
    // The pixel profile is minimal-native: minimal final delivers it whole.
    const delivered = planArtProfile(doc, 'high-contrast-pixel', {
      tier: 'minimal',
      output: 'final',
    })
    expect(delivered.ok).toBe(true)
    expect(delivered.downgrades).toEqual([])
    expect(delivered.nextDocument!.presentation?.cinematicTone?.bands).toBe(3)
  })

  it('interactive tier adaptation is labeled per downgrade and stays resolvable', () => {
    const doc = fixtureDocument()
    const plan = planArtProfile(doc, 'deep-space', { tier: 'minimal' })
    expect(plan.ok).toBe(true)
    const codes = plan.downgrades.map((d) => d.diagnostic)
    expect(codes).toContain('art-profile-tier-downgrade-local-fog-disabled')
    expect(codes).toContain('art-profile-tier-downgrade-particles-disabled')
    expect(codes).toContain('art-profile-tier-downgrade-contact-ao-disabled')
    expect(codes).toContain('art-profile-tier-downgrade-glow-disabled')
    for (const downgrade of plan.downgrades) {
      expect(plan.diagnostics.join(' ')).toContain(downgrade.diagnostic)
      expect(plan.diagnostics.join(' ')).toContain(downgrade.detail)
    }
    const next = plan.nextDocument!
    expect(next.presentation?.localFogVolumes).toBeUndefined()
    expect(next.presentation?.seededParticles).toBeUndefined()
    expect(next.presentation?.contactAO).toBeUndefined()
    // Tone + ordered fog are kept at every tier (real surface lamp stays).
    const summary = summarizeArtProfile(next)
    expect(summary.summaries.cinematicTone).not.toBeNull()
    expect(summary.summaries.orderedFog).not.toBeNull()
    expect(summary.summaries.localFogVolumes).toBeNull()
  })

  it('reduced tier transforms marched fog, particle budget/soft depth and screen AO', () => {
    const doc = fixtureDocument()
    const plan = planArtProfile(doc, 'cinematic-low-poly', { tier: 'reduced' })
    expect(plan.ok).toBe(true)
    const codes = plan.downgrades.map((d) => d.diagnostic)
    expect(codes).toContain('art-profile-tier-downgrade-local-fog-to-analytic')
    expect(codes).toContain('art-profile-tier-downgrade-particle-budget')
    expect(codes).toContain('art-profile-tier-downgrade-particle-soft-depth')
    expect(codes).toContain('art-profile-tier-downgrade-contact-ao-screen-disabled')
    expect(plan.downgrades.filter((d) => d.emitterId !== undefined)).toHaveLength(2)

    const next = plan.nextDocument!
    expect(next.presentation?.localFogVolumes?.tier).toBe('analytic')
    expect(next.presentation?.localFogVolumes?.maxSamplesPerRay).toBe(0)
    expect(next.presentation?.seededParticles?.maxLiveParticles).toBe(256)
    expect(next.presentation?.seededParticles?.emitters?.every((e) => e.softDistance === 0)).toBe(true)
    expect(next.presentation?.contactAO?.screenEnabled).toBe(false)
    expect(next.presentation?.contactAO?.contactEnabled).toBe(false)
    const contact = summarizeArtProfile(next).summaries.contactAO as { tier: string }
    expect(contact.tier).toBe('contact-ao-baked-only')
    expect(validateProjectDocument(next)).toEqual([])
  })

  it('host capability limits downgrade interactively (labeled host) and refuse finally', () => {
    const doc = fixtureDocument()
    const interactive = planArtProfile(doc, 'cinematic-low-poly', {
      capabilities: { contactAOScreen: false, particleSoftDepth: false },
    })
    expect(interactive.ok).toBe(true)
    const byCode = new Map(interactive.downgrades.map((d) => [d.diagnostic, d]))
    expect(byCode.get('art-profile-tier-downgrade-contact-ao-screen-disabled')?.source).toBe('host')
    expect(byCode.get('art-profile-tier-downgrade-particle-soft-depth')?.source).toBe('host')

    const refused = planArtProfile(doc, 'cinematic-low-poly', {
      output: 'final',
      capabilities: { contactAOScreen: false },
    })
    expect(refused.ok).toBe(false)
    expect(refused.refusals.join(' ')).toContain('art-profile-tier-downgrade-contact-ao-screen-disabled')
  })

  it('lamp-bound shafts are disabled below full tier with a per-volume diagnostic', () => {
    const shaftProfile: ArtProfile = {
      id: 'shaft-test',
      version: ART_PROFILE_LIBRARY_VERSION,
      name: 'Shaft test',
      description: 'test',
      requiredTier: 'full',
      patch: {
        localFogVolumes: {
          tier: 'marched',
          maxSamplesPerRay: 8,
          volumes: [{
            id: 'lamp-shaft', kind: 'cone', lightId: 'spot-1',
            apex: { x: 0, y: 3, z: 0 }, direction: { x: 0, y: -1, z: 0 }, range: 6,
            density: 0.1,
          }],
        },
      },
    }
    const doc = fixtureDocument()
    const plan = planArtProfile(doc, shaftProfile, { tier: 'reduced' })
    expect(plan.ok).toBe(true)
    expect(
      plan.downgrades.filter((d) => d.diagnostic === 'art-profile-tier-downgrade-shaft-disabled'),
    ).toEqual([expect.objectContaining({ volumeId: 'lamp-shaft' })])
    expect(plan.nextDocument!.presentation?.localFogVolumes).toBeUndefined()
    expect(planArtProfile(doc, shaftProfile, { tier: 'reduced', output: 'final' }).ok).toBe(false)
    expect(planArtProfile(doc, shaftProfile, { tier: 'full' }).ok).toBe(true)
  })

  it('refuses unknown ids and unsupported profile versions', () => {
    const doc = fixtureDocument()
    const unknown = planArtProfile(doc, 'does-not-exist')
    expect(unknown.ok).toBe(false)
    expect(unknown.refusals.join(' ')).toContain('art-profile-unknown')

    const future: ArtProfile = {
      ...getArtProfile('deep-space')!,
      version: ART_PROFILE_LIBRARY_VERSION + 1,
    }
    const refused = planArtProfile(doc, future)
    expect(refused.ok).toBe(false)
    expect(refused.refusals.join(' ')).toContain('art-profile-version-unsupported')
  })

  it('aggregates slots, budgets and fallbacks from the existing summaries', () => {
    const doc = createProject({
      id: 'slots-fixture',
      name: 'Slots',
      presentation: {
        pointLights: Array.from({ length: 8 }, (_, i) => ({
          id: `legacy-${i}`,
          color: [255, 255, 255] as [number, number, number],
          position: { x: i, y: 1, z: 0 },
          intensity: 1,
          range: 5,
        })),
        localFogVolumes: {
          volumes: [{
            id: 'shaftless', kind: 'sphere', center: { x: 0, y: 0, z: 0 }, radius: 2, density: 0.1,
          }],
        },
        seededParticles: {
          maxLiveParticles: 10,
          emitters: [{ id: 'dust-1', preset: 'exhaust', spawnRate: 90, lifetimeSeconds: 1.2, seed: 7 }],
        },
      },
      lights: [typedPoint('typed-1'), typedPoint('typed-off', false)],
    })
    const planned = planArtProfile(doc, 'retro-industrial')
    expect(planned.ok).toBe(true)
    const summary = summarizeArtProfile(planned.nextDocument!)
    expect(summary.slots.legacyPointLights).toBe(8)
    expect(summary.slots.typedLightsAuthored).toBe(2)
    expect(summary.slots.typedActiveLocal).toBe(1)
    expect(summary.slots.typedEnabledByKind).toEqual({
      point: 1, spot: 0, directional: 0, rectangular: 0,
    })
    expect(summary.slots.totalActiveLocal).toBe(9)
    expect(summary.slots.localSlotBudget).toBe(8)
    expect(summary.slots.localSlotOverflow).toBe(1)
    expect(summary.fallbacks).toContainEqual(
      expect.objectContaining({
        effect: 'surface-lighting',
        reason: expect.stringContaining('art-profile-local-slot-budget-exceeded'),
      }),
    )
    // Particle budget refusal is named by the R10 resolver and aggregated.
    expect(summary.slots.particleLiveAllowanceTotal).toBeLessThanOrEqual(160)
    expect(summary.fallbacks.some((entry) => entry.effect === 'local-fog-volumes')).toBe(false)
    expect(summary.shaderBudget.uniformVectorsKnown).toBeGreaterThan(0)
    expect(Object.keys(summary.shaderBudget.byEffect).length).toBeGreaterThan(0)
  })

  it('names local-fog drops (lamp context) as fallbacks instead of hiding them', () => {
    const doc = createProject({
      id: 'shaft-drop',
      name: 'Shaft drop',
      presentation: {
        localFogVolumes: {
          volumes: [{
            id: 'orphan-shaft', kind: 'cone', lightId: 'missing-spot',
            apex: { x: 0, y: 3, z: 0 }, direction: { x: 0, y: -1, z: 0 }, range: 6, density: 0.1,
          }],
        },
      },
    })
    const summary = summarizeArtProfile(doc)
    expect(summary.summaries.localFogVolumes).toBeNull()
    expect(summary.fallbacks).toContainEqual(
      expect.objectContaining({
        effect: 'local-fog-volumes',
        reason: expect.stringContaining('orphan-shaft'),
      }),
    )
  })

  it('detection is exact: partial matches and legacy docs do not claim a profile', () => {
    const doc = fixtureDocument()
    expect(detectArtProfile(doc.presentation)).toBeNull()
    expect(artProfileExportWarningLines(doc.presentation)).toEqual([])
    const partial = createProject({
      id: 'partial',
      name: 'Partial',
      presentation: { cinematicTone: { bands: 6, exposure: 1.15 } },
    })
    expect(detectArtProfile(partial.presentation)).toBeNull()
  })

  it('export lines name the matched profile and its native-only effects', () => {
    const applied = planArtProfile(fixtureDocument(), 'retro-industrial')
    const lines = artProfileExportWarningLines(applied.nextDocument!.presentation)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('"retro-industrial"')
    expect(lines[0]).toContain('library v1')
    expect(lines[0]).toContain('ordered fog')
    expect(lines[0]).toContain('not exported')
    expect(lines[0]).toContain('native-only')
  })

  it('downgrade computation is tier-monotonic and mirrors plan diagnostics', () => {
    for (const profile of ART_PROFILES) {
      const minimal = artTierDowngrades(profile.patch, 'minimal')
      const reduced = artTierDowngrades(profile.patch, 'reduced')
      const full = artTierDowngrades(profile.patch, 'full')
      expect(full).toEqual([])
      // Effect coverage shrinks monotonically with tier; entry *counts* need
      // not (reduced names per-emitter/per-volume downgrades that minimal
      // collapses into one effect-level entry).
      const effectsOf = (entries: typeof reduced) => new Set(entries.map((d) => d.effect))
      for (const effect of effectsOf(reduced)) expect(effectsOf(minimal)).toContain(effect)
      for (const tier of ['minimal', 'reduced', 'full'] as const) {
        const plan = planArtProfile(fixtureDocument(), profile.id, { tier })
        expect(plan.ok, `${profile.id}@${tier}`).toBe(true)
        expect(plan.downgrades).toEqual(artTierDowngrades(profile.patch, tier))
      }
    }
  })
})
