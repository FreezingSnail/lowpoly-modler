// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { createGroup, createProject, type ProjectDocument } from '../editor/document'
import { captureSharedRig } from '../editor/sharedRig'
import { RIG_SLOT_OCCUPANCY_KEY } from '../editor/componentReplacement'
import { EditorSession } from '../editor/session'
import RigComponentReplacementPanel, { rigComponentReplacementPreviewKey, rigComponentReplacementUiState } from './RigComponentReplacementPanel'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function host(): ProjectDocument {
  const root = createGroup({ id: 'g-root', name: 'Car' })
  const wheel = createGroup({ id: 'g-wheel', name: 'Wheel', parentGroupId: 'g-root' })
  const doc = createProject({ id: 'host', name: 'Host', groups: [root, wheel], clips: [{ id: 'drive', name: 'Drive', endFrame: 4, loop: false, tracks: [{ nodeId: 'g-wheel', keys: [{ frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } }] }] }] })
  const cap = captureSharedRig(doc, 'g-root', 'car')
  const occ = createGroup({ id: 'g-old', name: 'Old', parentGroupId: 'g-wheel', extras: { [RIG_SLOT_OCCUPANCY_KEY]: { slotId: 'wheel-mount', componentId: 'old', sourceId: 'old' } } })
  return { ...cap, groups: [...cap.groups, occ], sharedRig: { ...cap.sharedRig!, slots: [{ id: 'wheel-mount', anchorBinding: 'wheel', kinds: ['rigid'], required: true }] } }
}
function source(): ProjectDocument {
  const r = createGroup({ id: 's-root', name: 'Wheel' })
  return createProject({ id: 'wheel-prop', name: 'Small Wheel', groups: [r], clips: [] })
}

describe('RigComponentReplacementPanel', () => {
  it('pure state: disabled reasons before slot/source/preview', () => {
    expect(rigComponentReplacementUiState(null, null, 'x').disabledReason).toMatch(/slot/i)
    expect(rigComponentReplacementUiState(null, 's', null).disabledReason).toMatch(/source/i)
    expect(rigComponentReplacementUiState(null, 's', 'x').canApply).toBe(false)
  })

  it('preview then apply via callback edit; cancel clears preview without applying', () => {
    const doc = host()
    const container = document.createElement('div'); document.body.appendChild(container)
    const root = createRoot(container)
    const session = new EditorSession(doc)
    const onApply = vi.fn((edit: (d: ProjectDocument) => ProjectDocument) => { session.apply(edit) })
    const onCancel = vi.fn()
    act(() => { root.render(createElement(RigComponentReplacementPanel, { document: doc, revision: session.revision, slots: doc.sharedRig?.slots, sources: [{ id: 'wheel-prop', name: 'Small Wheel', kind: 'prop' as const, document: source() }], onApply, onCancel })) })
    const applyBtn = container.querySelector<HTMLButtonElement>('[data-r5-apply]')!
    expect(applyBtn.disabled).toBe(true)
    act(() => { container.querySelector<HTMLElement>('[data-r5-preview]')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(container.querySelector('[data-r5-preview-summary]')?.textContent).toContain('wheel-mount')
    expect(applyBtn.disabled).toBe(false)
    act(() => { container.querySelector<HTMLElement>('[data-r5-cancel]')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(onCancel).toHaveBeenCalled()
    expect(applyBtn.disabled).toBe(true)
    act(() => { container.querySelector<HTMLElement>('[data-r5-preview]')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    act(() => { applyBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(onApply).toHaveBeenCalledTimes(1)
    expect(session.document.groups.some((g) => g.id === 'g-old')).toBe(false)
    expect(JSON.stringify(session.document.clips)).toBe(JSON.stringify(doc.clips))
    act(() => root.unmount())
  })

  it('preview key includes host revision/generation and source revisions', () => {
    const doc = host(); const src = source()
    const base = { document: doc, revision: 1, generation: 2, sources: [{ id: 'wheel-prop', name: 'W', kind: 'prop' as const, revision: 3, document: src }] }
    const k = rigComponentReplacementPreviewKey(base)
    expect(rigComponentReplacementPreviewKey({ ...base, revision: 2 })).not.toBe(k)
    expect(rigComponentReplacementPreviewKey({ ...base, generation: 3 })).not.toBe(k)
    expect(rigComponentReplacementPreviewKey({ ...base, sources: [{ ...base.sources[0], revision: 4 }] })).not.toBe(k)
    expect(rigComponentReplacementPreviewKey({ ...base, document: { ...doc, id: 'other' } })).not.toBe(k)
  })

  it('stale preview is cleared and cannot apply after host revision or source changes', () => {
    const doc = host()
    const container = document.createElement('div'); document.body.appendChild(container)
    const root = createRoot(container)
    const session = new EditorSession(doc)
    const onApply = vi.fn()
    const sources = [{ id: 'wheel-prop', name: 'Small Wheel', kind: 'prop' as const, revision: 3, document: source() }]
    const render = (revision: number, srcs = sources, documentArg: ProjectDocument = doc) =>
      act(() => { root.render(createElement(RigComponentReplacementPanel, { document: documentArg, revision, generation: session.generation, slots: doc.sharedRig?.slots, sources: srcs, onApply })) })
    render(session.revision)
    act(() => { container.querySelector<HTMLElement>('[data-r5-preview]')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    const applyBtn = container.querySelector<HTMLButtonElement>('[data-r5-apply]')!
    expect(applyBtn.disabled).toBe(false)
    expect(container.querySelector('[data-r5-preview-summary]')).not.toBeNull()
    // Host revision advances: preview must clear, apply disabled, no stale apply.
    render(session.revision + 1)
    expect(container.querySelector('[data-r5-preview-summary]')).toBeNull()
    expect(applyBtn.disabled).toBe(true)
    act(() => { applyBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(onApply).not.toHaveBeenCalled()
    // Re-preview at new revision, then source revision changes: also stale.
    act(() => { container.querySelector<HTMLElement>('[data-r5-preview]')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(applyBtn.disabled).toBe(false)
    render(session.revision + 1, [{ ...sources[0], revision: 4 }])
    expect(container.querySelector('[data-r5-preview-summary]')).toBeNull()
    expect(applyBtn.disabled).toBe(true)
    act(() => { applyBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(onApply).not.toHaveBeenCalled()
    // Document identity change also clears.
    render(session.revision + 1, sources)
    act(() => { container.querySelector<HTMLElement>('[data-r5-preview]')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(applyBtn.disabled).toBe(false)
    render(session.revision + 1, sources, { ...doc, name: 'Changed' })
    expect(applyBtn.disabled).toBe(true)
    expect(onApply).not.toHaveBeenCalled()
    act(() => root.unmount())
  })
})
