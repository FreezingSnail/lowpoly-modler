// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { createGroup, createProject, type ProjectDocument } from '../editor/document'
import { captureSharedRig } from '../editor/sharedRig'
import { capturePose } from '../editor/poseLibrary'
import { createPart } from '../editor/document'
import { isRigReferencePart, removeRigReferenceGeometry } from '../editor/rigProject'
import AnimationRigPanel, { RigProjectSourcePicker } from './AnimationRigPanel'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function docWithRig(): ProjectDocument {
  const root = createGroup({ id: 'root', name: 'Car' })
  const wheel = createGroup({ id: 'wheel', name: 'Wheel', parentGroupId: 'root' })
  wheel.position = { x: 0.8, y: -0.4, z: 0.9 }
  const socket = createGroup({ id: 'sock', name: 'WheelMount', parentGroupId: 'wheel', extras: { socket: { version: 1, name: 'WheelMount', role: 'mount' } } })
  const base = createProject({ id: 'src-car', name: 'Car A', groups: [root, wheel, socket] })
  base.clips = [{ id: 'drive', name: 'Drive', endFrame: 24, loop: true, tracks: [{ nodeId: 'wheel', keys: [{ frame: 0, position: wheel.position, rotation: { x: 0, y: 0, z: 0, w: 1 } }] }] }]
  const captured = captureSharedRig(base, 'root', 'car')
  const withPose = capturePose(captured, 'Parked', new Map([['wheel', { position: wheel.position, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } }]]), 'pose-parked')
  return { ...withPose, sharedRig: { ...withPose.sharedRig!, libraryClips: [{ id: 'lib-1', name: 'Library Drive', endFrame: 12, loop: false, tracks: [{ nodeId: 'wheel', keys: [{ frame: 0, position: wheel.position, rotation: { x: 0, y: 0, z: 0, w: 1 } }] }] }] } }
}

function mountPanel(doc: ProjectDocument, extra: Record<string, unknown> = {}) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const onCreateRigProject = vi.fn()
  const onPickRigProjectSource = vi.fn()
  act(() => {
    root.render(createElement(AnimationRigPanel, {
      document: doc, selectedNodeId: 'root', setPivotEnabled: false, attachPending: false,
      preserveMotionOnReparent: false, onPreserveMotionOnReparentChange: vi.fn(),
      onToggleSetPivot: vi.fn(), onAddPivot: vi.fn(), onBeginAttach: vi.fn(), onCancelAttach: vi.fn(), onDetach: vi.fn(),
      sharedRigNamespace: '', onSharedRigNamespaceChange: vi.fn(), onCreateSharedRig: vi.fn(), onReviseSharedRig: vi.fn(), onClearSharedRig: vi.fn(),
      editSubmode: 'rig', onCreateRigProject, onPickRigProjectSource, ...extra,
    }))
  })
  return { container, onCreateRigProject, onPickRigProjectSource, unmount: () => act(() => root.unmount()) }
}

describe('AnimationRigPanel R4 rig project section', () => {
  it('renders source, control mapping rows, rest guide, socket slots, library selection; create passes options', () => {
    const doc = docWithRig()
    const h = mountPanel(doc)
    expect(h.container.querySelector('[data-rig-project-source]')?.textContent).toContain('Car A')
    expect(h.container.querySelector('[data-rig-project-source]')?.textContent).toContain('src-car')
    const controls = h.container.querySelector('[data-rig-project-controls]')?.textContent ?? ''
    expect(controls).toContain('wheel')
    expect(controls).toContain('parent car')
    expect(controls).toContain('included')
    const rest = h.container.querySelector('[data-rig-project-rest-guide]')?.textContent ?? ''
    expect(rest).toContain('pos 0.8, -0.4, 0.9')
    expect(h.container.querySelector('[data-rig-project-socket-slots]')?.textContent).toContain('wheel_wheelmount')
    const lib = h.container.querySelector<HTMLInputElement>('input[data-rig-library-clip="lib-1"]')!
    expect(lib).not.toBeNull()
    act(() => { lib.click() })
    expect(lib.checked).toBe(true)
    // Regular Drive clip selectable; preview.clips rows rendered.
    const drive = h.container.querySelector<HTMLInputElement>('input[data-rig-clip="drive"]')!
    expect(drive).not.toBeNull()
    act(() => { drive.click() })
    expect(drive.checked).toBe(true)
    const clipRows = h.container.querySelector('[data-rig-project-clip-rows]')?.textContent ?? ''
    expect(clipRows).toContain('Drive')
    expect(clipRows).toContain('clip')
    expect(clipRows).toContain('included')
    expect(h.container.querySelector('[data-rig-project-poses]')?.textContent).toContain('Parked')
    const create = h.container.querySelector<HTMLElement>('[data-create-rig-project]')!
    act(() => { create.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
    expect(h.onCreateRigProject).toHaveBeenCalledTimes(1)
    const [src, opts] = h.onCreateRigProject.mock.calls[0]
    expect(src.id).toBe('src-car')
    expect(opts.libraryClipIds).toContain('lib-1')
    expect(opts.clipIds).toContain('drive')
    expect(opts.deriveSocketSlots).toBe(true)
    h.unmount()
  })

  it('cancel button reports null source explicitly', () => {
    const h = mountPanel(docWithRig())
    const cancel = h.container.querySelector<HTMLElement>('[data-cancel-rig-project]')!
    act(() => { cancel.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
    expect(h.onPickRigProjectSource).toHaveBeenCalledWith(null)
    h.unmount()
  })

  it('S1 skeletal section: dry-run preview, cancel clears, apply passes ok plan; blocked without callback', () => {
    const onApplySkeletalPlan = vi.fn()
    const h = mountPanel(docWithRig(), { onApplySkeletalPlan })
    expect(h.container.querySelector('[data-skeletal-profile-status]')?.textContent).toContain('rigid-v1')
    const preview = h.container.querySelector<HTMLElement>('[data-skeletal-preview]')!
    act(() => { preview.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
    expect(h.container.querySelector('[data-skeletal-preview-summary]')?.textContent).toContain('Ready')
    // Cancel: preview cleared, apply never called, document untouched by panel.
    const cancel = h.container.querySelector<HTMLElement>('[data-skeletal-cancel]')!
    act(() => { cancel.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
    expect(h.container.querySelector('[data-skeletal-preview-result]')).toBeNull()
    expect(onApplySkeletalPlan).not.toHaveBeenCalled()
    // Preview again and apply.
    act(() => { preview.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
    const apply = h.container.querySelector<HTMLButtonElement>('[data-skeletal-apply]')!
    expect(apply.disabled).toBe(false)
    act(() => { apply.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
    expect(onApplySkeletalPlan).toHaveBeenCalledTimes(1)
    expect(onApplySkeletalPlan.mock.calls[0][0].ok).toBe(true)
    expect(onApplySkeletalPlan.mock.calls[0][0].definition.profile).toBe('skin-v1')
    h.unmount()

    const blocked = mountPanel(docWithRig())
    const blockedApply = blocked.container.querySelector<HTMLButtonElement>('[data-skeletal-apply]')!
    expect(blockedApply.disabled).toBe(true)
    expect(blockedApply.title).toContain('not wired')
    blocked.unmount()
  })

  it('RigProjectSourcePicker shows chosen source name/id', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(createElement(RigProjectSourcePicker, { sourceDocument: docWithRig(), onPick: vi.fn() })) })
    const text = container.querySelector('[data-rig-project-source]')?.textContent ?? ''
    expect(text).toContain('Car A')
    expect(text).toContain('car')
    act(() => root.unmount())
  })

  it('remove reference geometry: visible control, disabled reason, callback + helper', () => {
    const onRemoveRigReferenceGeometry = vi.fn()
    const base = docWithRig()
    const refPart = createPart({ id: 'ref-1', name: 'Ref body', parentGroupId: 'root', extras: { rigReference: true } })
    const doc: ProjectDocument = { ...base, parts: [refPart] }
    expect(isRigReferencePart(refPart)).toBe(true)
    expect(removeRigReferenceGeometry(doc).parts).toEqual([])
    const h = mountPanel(doc, { onRemoveRigReferenceGeometry })
    const btn = h.container.querySelector<HTMLButtonElement>('[data-remove-rig-reference-geometry]')!
    expect(btn).not.toBeNull()
    expect(btn.disabled).toBe(false)
    expect(btn.textContent).toContain('(1)')
    act(() => { btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
    expect(onRemoveRigReferenceGeometry).toHaveBeenCalledTimes(1)
    h.unmount()
    // No reference parts -> disabled with reason.
    const none = mountPanel(docWithRig(), { onRemoveRigReferenceGeometry: vi.fn() })
    const btn2 = none.container.querySelector<HTMLButtonElement>('[data-remove-rig-reference-geometry]')!
    expect(btn2.disabled).toBe(true)
    expect(btn2.title).toContain('No rig reference geometry')
    none.unmount()
    // No callback -> disabled not-wired reason even with ref parts.
    const unwired = mountPanel(doc)
    const btn3 = unwired.container.querySelector<HTMLButtonElement>('[data-remove-rig-reference-geometry]')!
    expect(btn3.disabled).toBe(true)
    expect(btn3.title).toContain('not wired')
    unwired.unmount()
  })
})
