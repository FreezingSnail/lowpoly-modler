import { describe, expect, it } from 'vitest'
import { createProject, type ProjectDocument } from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createLiveEditorApi } from './liveEditorApi'
import { collectAppearanceLighting } from './sceneRender'

function baseDocument(): ProjectDocument {
  return createProject({ id: 'art-profile-dsl', name: 'Art profile DSL', parts: [] })
}

function setup(document: ProjectDocument = baseDocument()) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({}),
  })
  return { session, api }
}

describe('R11 apply-art-profile DSL command (3.28)', () => {
  it('applies one versioned profile in one undo with an inspectable diff receipt', () => {
    const { session, api } = setup()
    const before = JSON.stringify(session.document)
    const result = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'apply-art-profile', profileId: 'retro-industrial', tier: 'reduced' }],
    })
    expect(result.ok).toBe(true)
    expect(session.undoDepth).toBe(1)
    expect(session.document.presentation?.orderedFog).toBeDefined()
    expect(session.document.presentation?.localFogVolumes).toBeDefined()
    if (result.ok) {
      expect(result.artProfilePlans).toHaveLength(1)
      const receipt = result.artProfilePlans![0]
      expect(receipt.profileId).toBe('retro-industrial')
      expect(receipt.profileVersion).toBe(1)
      expect(receipt.requestedTier).toBe('reduced')
      expect(receipt.effectiveTier).toBe('reduced')
      expect(receipt.diffFields.length).toBeGreaterThan(0)
      expect(receipt.applied).toBe(true)
      expect(receipt.dryRun).toBe(false)
    }
    expect(session.undo()).toBe(true)
    expect(JSON.stringify(session.document)).toBe(before)
  })

  it('dryRun plans diff/diagnostics without mutating or adding undo', () => {
    const { session, api } = setup()
    const before = JSON.stringify(session.document)
    const result = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'apply-art-profile', profileId: 'deep-space', dryRun: true }],
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.artProfilePlans![0].dryRun).toBe(true)
      expect(result.artProfilePlans![0].applied).toBe(false)
      expect(result.artProfilePlans![0].diffFields.length).toBeGreaterThan(0)
    }
    expect(JSON.stringify(session.document)).toBe(before)
    expect(session.undoDepth).toBe(0)
  })

  it('honors final/offline refusal on downgrade while interactive applies with diagnostics', () => {
    const interactive = setup()
    const adapted = interactive.api.execute({
      dslVersion: 1,
      baseRevision: interactive.session.revision,
      commands: [{ type: 'apply-art-profile', profileId: 'cinematic-low-poly', tier: 'minimal', output: 'interactive' }],
    })
    expect(adapted.ok).toBe(true)
    if (adapted.ok) {
      expect(adapted.artProfilePlans![0].downgrades.length).toBeGreaterThan(0)
    }

    const finalCapture = setup()
    const before = JSON.stringify(finalCapture.session.document)
    const refused = finalCapture.api.execute({
      dslVersion: 1,
      baseRevision: finalCapture.session.revision,
      commands: [{ type: 'apply-art-profile', profileId: 'cinematic-low-poly', tier: 'minimal', output: 'final' }],
    })
    expect(refused.ok).toBe(false)
    if (!refused.ok) {
      expect(refused.issues.map((issue) => issue.code)).toEqual(['invalid-art-profile'])
      expect(refused.issues[0].message).toContain('art-profile-final-tier-unsupported')
    }
    expect(JSON.stringify(finalCapture.session.document)).toBe(before)
    expect(finalCapture.session.revision).toBe(0)
  })

  it('legacy bypass returns the input document unchanged', () => {
    const { session, api } = setup()
    const before = JSON.stringify(session.document)
    const result = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'apply-art-profile' }],
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.artProfilePlans![0].profileId).toBeNull()
      expect(result.artProfilePlans![0].diagnostics).toContain('art-profile-legacy-bypass')
    }
    expect(JSON.stringify(session.document)).toBe(before)
  })

  it('shape-validates enum and capability fields with exact paths', () => {
    const { session, api } = setup()
    const result = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'apply-art-profile',
        profileId: 'unknown-profile',
        tier: 'ultra',
        capabilities: { marchedLocalFog: 'yes' },
      }],
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues.map((issue) => issue.path).sort()).toEqual([
        'commands[0].capabilities.marchedLocalFog',
        'commands[0].profileId',
        'commands[0].tier',
      ])
      expect(result.issues.every((issue) => issue.code === 'invalid-art-profile')).toBe(true)
    }
    expect(session.revision).toBe(0)
  })

  it('capture appearance seam reports the detected active profile (R11)', () => {
    const { session, api } = setup()
    expect(api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'apply-art-profile', profileId: 'high-contrast-pixel', tier: 'minimal' }],
    }).ok).toBe(true)
    const appearance = collectAppearanceLighting(session.document, {
      background: undefined,
      ditheredLighting: true,
      antialias: false,
      outline: false,
      glow: false,
    })
    expect(appearance.artProfile.profileId).toBe('high-contrast-pixel')
    expect(appearance.artProfile.profileVersion).toBe(1)
    expect(appearance.artProfile.legacy).toBe(false)
    expect(appearance.artProfile.activeEffects.length).toBeGreaterThan(0)

    const legacy = collectAppearanceLighting(baseDocument(), {
      background: undefined,
      ditheredLighting: true,
      antialias: false,
      outline: false,
      glow: false,
    })
    expect(legacy.artProfile.legacy).toBe(true)
    expect(legacy.artProfile.profileId).toBeNull()
  })
})
