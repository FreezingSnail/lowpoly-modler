// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { createGroup, createProject, type ProjectDocument } from '../editor/document'
import { EditorSession } from '../editor/session'
import { captureSharedRig } from '../editor/sharedRig'
import AnimationRigPanel from './AnimationRigPanel'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function armDocWithSocket(): ProjectDocument {
  const shoulder = createGroup({ id: 'shoulder', name: 'Shoulder' })
  const elbow = createGroup({ id: 'elbow', name: 'Elbow', parentGroupId: 'shoulder' })
  elbow.position = { x: 0, y: 1, z: 0 }
  const socket = createGroup({
    id: 'toolmount', name: 'ToolMount', parentGroupId: 'elbow',
    extras: { socket: { version: 1, name: 'ToolMount', role: 'mount' } },
  })
  const doc = createProject({ id: 'arm', name: 'Arm', groups: [shoulder, elbow, socket] })
  doc.clips = [{
    id: 'bend', name: 'Bend', endFrame: 24, loop: false,
    tracks: [{ nodeId: 'elbow', keys: [{ frame: 0, position: elbow.position, rotation: { x: 0, y: 0, z: 0, w: 1 } }] }],
  }]
  return captureSharedRig(doc, 'shoulder', 'arm')
}

function mount(doc: ProjectDocument, extra: Record<string, unknown> = {}) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(createElement(AnimationRigPanel, {
      document: doc, selectedNodeId: 'shoulder', setPivotEnabled: false, attachPending: false,
      preserveMotionOnReparent: false, onPreserveMotionOnReparentChange: vi.fn(),
      onToggleSetPivot: vi.fn(), onAddPivot: vi.fn(), onBeginAttach: vi.fn(), onCancelAttach: vi.fn(), onDetach: vi.fn(),
      sharedRigNamespace: '', onSharedRigNamespaceChange: vi.fn(), onCreateSharedRig: vi.fn(), onReviseSharedRig: vi.fn(), onClearSharedRig: vi.fn(),
      editSubmode: 'rig', ...extra,
    }))
  })
  return { container, unmount: () => act(() => root.unmount()) }
}

function click(el: HTMLElement) {
  act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
}

describe('AnimationRigPanel S1 skeletal cancel path', () => {
  it('dry-run preview + Cancel leaves document and session revision unchanged, reports socket exclusion', () => {
    const doc = armDocWithSocket()
    const session = new EditorSession(doc)
    const revisionBefore = session.revision
    const jsonBefore = JSON.stringify(session.document)
    const onApplySkeletalPlan = vi.fn()
    const h = mount(session.document, { onApplySkeletalPlan })

    const preview = h.container.querySelector<HTMLElement>('[data-skeletal-preview]')!
    expect(preview).not.toBeNull()
    click(preview)
    const result = h.container.querySelector('[data-skeletal-preview-result]')!
    expect(result).not.toBeNull()
    expect(h.container.querySelector('[data-skeletal-preview-summary]')?.textContent).toContain('Ready')
    expect(h.container.querySelector('[data-skeletal-diagnostic-kind="socket-excluded"]')?.textContent).toContain('ToolMount')
    expect(h.container.querySelector('[data-skeletal-excluded]')?.textContent).toContain('toolmount')
    // Preview is dry-run: no apply, no doc/session change yet.
    expect(onApplySkeletalPlan).not.toHaveBeenCalled()
    expect(session.revision).toBe(revisionBefore)
    expect(JSON.stringify(session.document)).toBe(jsonBefore)

    const cancel = h.container.querySelector<HTMLElement>('[data-skeletal-cancel]')!
    click(cancel)
    expect(h.container.querySelector('[data-skeletal-preview-result]')).toBeNull()
    expect(onApplySkeletalPlan).not.toHaveBeenCalled()
    expect(session.revision).toBe(revisionBefore)
    expect(JSON.stringify(session.document)).toBe(jsonBefore)
    expect(session.document.sharedRig?.profile).toBeUndefined()
    h.unmount()
  })

  it('cancel disabled with no preview; apply still requires explicit click after preview', () => {
    const doc = armDocWithSocket()
    const session = new EditorSession(doc)
    const revisionBefore = session.revision
    const onApplySkeletalPlan = vi.fn()
    const h = mount(session.document, { onApplySkeletalPlan })
    expect(h.container.querySelector<HTMLButtonElement>('[data-skeletal-cancel]')!.disabled).toBe(true)
    expect(h.container.querySelector<HTMLButtonElement>('[data-skeletal-apply]')!.disabled).toBe(true)
    click(h.container.querySelector<HTMLElement>('[data-skeletal-preview]')!)
    const apply = h.container.querySelector<HTMLButtonElement>('[data-skeletal-apply]')!
    expect(apply.disabled).toBe(false)
    click(apply)
    expect(onApplySkeletalPlan).toHaveBeenCalledTimes(1)
    expect(onApplySkeletalPlan.mock.calls[0][0].ok).toBe(true)
    // Panel itself never mutates the document on apply; App owns the edit.
    expect(session.revision).toBe(revisionBefore)
    h.unmount()
  })
})
