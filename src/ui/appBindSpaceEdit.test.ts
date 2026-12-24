import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { boundArmDocument, armDocument } from '../editor/partSkin.fixture'
import { EditorSession } from '../editor/session'
import {
  bindSpaceModeTransition, bindSpacePreviewSummary, buildBindSpaceDraftPlan,
  commitBindSpacePlan, resolveBindSpaceTarget,
} from './appBindSpaceEdit'

const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8')
const edit = { vertexId: 'v-tip', position: { x: 0, y: 2.5, z: 0 } }
const tipY = (doc: ReturnType<typeof boundArmDocument>) =>
  doc.parts.find((p) => p.id === 'part-arm')!.mesh.vertices.find((v) => v.id === 'v-tip')!.position.y

describe('App bind-space integration (S3)', () => {
  it('reachable surface: App mounts panel in Rig surface with host state + handlers', () => {
    expect(appSource).toContain('data-bind-space-edit-host')
    expect(appSource).toContain('<BindSpaceEditPanel')
    expect(appSource).toContain("useState<SkinEditSpaceMode>('posed-preview')")
    expect(appSource).toContain('handleBindSpaceModeChange')
    expect(appSource).toContain('handleAuthorBindSpaceEdit')
    expect(appSource).toContain('handleApplyBindSpacePlan')
    expect(appSource).toContain('handleCancelBindSpacePlan')
    expect(appSource).toContain('commitBindSpacePlan(session, plan)')
    expect(appSource).toContain("}, 'Bind-space edit')")
    // mounted after S2 skin preview section, before pose motion panel
    const skinIdx = appSource.indexOf('data-skin-deformation-preview-host')
    const bindIdx = appSource.indexOf('data-bind-space-edit-host')
    const poseIdx = appSource.indexOf('<PoseMotionAuthoringPanel')
    expect(skinIdx).toBeGreaterThan(-1)
    expect(bindIdx).toBeGreaterThan(skinIdx)
    expect(bindIdx).toBeLessThan(poseIdx)
  })

  it('resolves selected skinned part + vertices; unskinned project gives reason', () => {
    const bound = boundArmDocument()
    const t = resolveBindSpaceTarget(bound, 'part-arm')
    expect(t.partId).toBe('part-arm')
    expect(t.vertices.map((v) => v.id)).toContain('v-tip')
    expect(t.reason).toBeNull()
    const none = resolveBindSpaceTarget(armDocument(), 'part-arm')
    expect(none.partId).toBeNull()
    expect(none.reason).toMatch(/skinned part/)
    expect(none.vertices).toEqual([])
  })

  it('mode toggle refusal: posed-preview drops plan and planner refuses', () => {
    const bound = boundArmDocument()
    expect(bindSpaceModeTransition('posed-preview')).toEqual({ mode: 'posed-preview', dropPlan: true })
    expect(bindSpaceModeTransition('bind-space')).toEqual({ mode: 'bind-space', dropPlan: false })
    const refused = buildBindSpaceDraftPlan(bound, 'part-arm', edit, 'posed-preview')
    expect(refused.ok).toBe(false)
    expect(refused.previewDocument).toBeNull()
    expect(refused.errors.join('; ')).toMatch(/posed preview|bind-space/)
  })

  it('preview vs commit: previewDocument differs, live doc unchanged until commit; one undo restores', () => {
    const session = new EditorSession(boundArmDocument())
    const before = session.document
    const plan = buildBindSpaceDraftPlan(session.document, 'part-arm', edit, 'bind-space')
    expect(plan.ok).toBe(true)
    expect(tipY(plan.previewDocument!)).toBe(2.5)
    expect(session.document).toBe(before)
    expect(tipY(session.document)).toBe(2)
    const summary = bindSpacePreviewSummary(session.document, plan)
    expect(summary).toContain('Preview (not applied)')
    expect(summary).toContain('v-tip')
    expect(summary).toContain('2.5')

    const result = commitBindSpacePlan(session, plan)
    expect(result).toMatchObject({ applied: true, error: null })
    expect(tipY(session.document)).toBe(2.5)
    expect(session.undo()).toBe(true)
    expect(tipY(session.document)).toBe(2)
  })

  it('cancel (drop plan) leaves revision/document unchanged', () => {
    const session = new EditorSession(boundArmDocument())
    const rev = session.revision
    const docRef = session.document
    const plan = buildBindSpaceDraftPlan(session.document, 'part-arm', edit, 'bind-space')
    expect(plan.ok).toBe(true)
    // cancel = drop plan (App setBindSpacePlan(null)); no session call
    expect(session.revision).toBe(rev)
    expect(session.document).toBe(docRef)
    expect(bindSpacePreviewSummary(session.document, null)).toBeNull()
  })

  it('stale plan: commit rejects, no mutation, caller clears plan', () => {
    const session = new EditorSession(boundArmDocument())
    const stale = buildBindSpaceDraftPlan(session.document, 'part-arm', edit, 'bind-space')
    // intervening committed edit moves same vertex -> token stale
    const other = buildBindSpaceDraftPlan(session.document, 'part-arm',
      { vertexId: 'v-tip', position: { x: 0, y: 3, z: 0 } }, 'bind-space')
    expect(commitBindSpacePlan(session, other).applied).toBe(true)
    const rev = session.revision
    const result = commitBindSpacePlan(session, stale)
    expect(result.applied).toBe(false)
    expect(result.error).toMatch(/stale bind-space edit plan/)
    expect(session.revision).toBe(rev)
    expect(tipY(session.document)).toBe(3)
  })

  it('non-finite draft refused by planner', () => {
    const bound = boundArmDocument()
    const plan = buildBindSpaceDraftPlan(bound, 'part-arm',
      { vertexId: 'v-tip', position: { x: NaN, y: 0, z: 0 } }, 'bind-space')
    expect(plan.ok).toBe(false)
    expect(plan.errors.join('; ')).toMatch(/finite/)
  })
})
