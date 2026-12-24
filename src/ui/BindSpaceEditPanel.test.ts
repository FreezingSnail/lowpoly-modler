import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { boundArmDocument } from '../editor/partSkin.fixture'
import { planBindSpaceVertexEdit } from '../editor/bindSpaceEdit'
import { BindSpaceEditPanel } from './BindSpaceEditPanel'

const noop = vi.fn()
const edit = { vertexId: 'v-tip', position: { x: 0, y: 2.5, z: 0 } }

describe('BindSpaceEditPanel (S3 App contract surface)', () => {
  it('bind-space mode lists planned edits with apply/cancel wired', () => {
    const bound = boundArmDocument()
    const plan = planBindSpaceVertexEdit(bound, 'part-arm', [edit])
    const html = renderToStaticMarkup(createElement(BindSpaceEditPanel, {
      partId: 'part-arm', mode: 'bind-space' as const,
      onModeChange: noop, plan, onApplyPlan: noop, onCancelPlan: noop,
    }))
    expect(html).toContain('Bind-space editing')
    expect(html).toContain('v-tip')
    expect(html).toContain('Apply bind-space edits')
    expect(html).toContain('Cancel')
  })

  it('posed preview refuses edits explicitly and disables apply', () => {
    const bound = boundArmDocument()
    const plan = planBindSpaceVertexEdit(bound, 'part-arm', [edit])
    const html = renderToStaticMarkup(createElement(BindSpaceEditPanel, {
      partId: 'part-arm', mode: 'posed-preview' as const,
      onModeChange: noop, plan, onApplyPlan: noop, onCancelPlan: noop,
    }))
    expect(html).toContain('Posed preview is active')
    expect(html).toMatch(/disabled="[^"]*"[^>]*>Apply bind-space edits|Apply bind-space edits/)
    expect(html).toContain('disabled')
  })

  it('authoring controls + preview summary + disabled reason render when host supplies them', () => {
    const bound = boundArmDocument()
    const plan = planBindSpaceVertexEdit(bound, 'part-arm', [edit])
    const part = bound.parts.find((p) => p.id === 'part-arm')!
    const html = renderToStaticMarkup(createElement(BindSpaceEditPanel, {
      partId: 'part-arm', mode: 'bind-space' as const,
      onModeChange: noop, plan, onApplyPlan: noop, onCancelPlan: noop,
      vertices: part.mesh.vertices.map((v) => ({ id: v.id, position: v.position })),
      onAuthorEdit: noop,
      disabledReason: null,
      previewSummary: 'Preview (not applied): v-tip (0, 2, 0) → (0, 2.5, 0)',
    }))
    expect(html).toContain('Rest vertex position (bind space)')
    expect(html).toContain('Preview bind-space edit')
    expect(html).toContain('Bind-space rest X')
    expect(html).toContain('Preview (not applied): v-tip')
    expect(html).toContain('<option')
  })

  it('no skinned part: host disabled reason shown; legacy props still work', () => {
    const html = renderToStaticMarkup(createElement(BindSpaceEditPanel, {
      partId: '(no skinned part)', mode: 'bind-space' as const,
      onModeChange: noop, plan: null, onApplyPlan: noop, onCancelPlan: noop,
      vertices: [], onAuthorEdit: noop,
      disabledReason: 'Bind-space editing unavailable: select a skinned part (no native skin in this project).',
    }))
    expect(html).toContain('select a skinned part')
    expect(html).toContain('No pending bind-space edits.')
  })

  it('planner refusal is surfaced with its reason', () => {
    const bound = boundArmDocument()
    const plan = planBindSpaceVertexEdit(bound, 'part-arm', [edit], { posed: true })
    const html = renderToStaticMarkup(createElement(BindSpaceEditPanel, {
      partId: 'part-arm', mode: 'bind-space' as const,
      onModeChange: noop, plan, onApplyPlan: noop, onCancelPlan: noop,
    }))
    expect(html).toContain('posed preview')
    expect(html).toContain('role="alert"')
  })
})
