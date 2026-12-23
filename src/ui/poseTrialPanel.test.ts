// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { createGroup, createProject, type ProjectDocument } from '../editor/document'
import { captureSharedRig } from '../editor/sharedRig'
import { capturePose } from '../editor/poseLibrary'
import AnimationRigPanel from './AnimationRigPanel'
import { AnimationWorkspaceController } from './animationWorkspace'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }
const appSource = readFileSync('src/App.tsx', 'utf8')

function documentWithRig(): ProjectDocument {
  const root = createGroup({ id: 'root', name: 'Root' })
  const left = createGroup({ id: 'left', name: 'Left Arm', parentGroupId: 'root' })
  const right = createGroup({ id: 'right', name: 'Right Arm', parentGroupId: 'root' })
  const base = createProject({ id: 'panel-pose', name: 'Panel Pose', groups: [root, left, right] })
  base.clips = [{ id: 'clip-1', name: 'Clip', endFrame: 24, loop: false, tracks: [] }]
  return captureSharedRig(base, 'root', 'character')
}

function withWavePose(document: ProjectDocument): ProjectDocument {
  return capturePose(document, 'Wave', new Map([
    ['left', { position: { x: 2, y: 3, z: 4 }, rotation: { x: 0.1, y: 0.2, z: 0.3, w: 0.9 }, scale: { x: 1, y: 1, z: 1 } }],
    ['right', { position: { x: -2, y: 3, z: 4 }, rotation: IDENTITY, scale: { x: 1, y: 1, z: 1 } }],
  ]), 'wave')
}

interface Harness {
  container: HTMLElement
  onPreviewPose: ReturnType<typeof vi.fn>
  onApplyPose: ReturnType<typeof vi.fn>
  onMirrorPose: ReturnType<typeof vi.fn>
  unmount: () => void
}

function mount(doc: ProjectDocument): Harness {
  const onPreviewPose = vi.fn()
  const onApplyPose = vi.fn()
  const onMirrorPose = vi.fn()
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(createElement(AnimationRigPanel, {
      document: doc,
      selectedNodeId: 'root',
      setPivotEnabled: false,
      attachPending: false,
      preserveMotionOnReparent: false,
      onPreserveMotionOnReparentChange: vi.fn(),
      onToggleSetPivot: vi.fn(),
      onAddPivot: vi.fn(),
      onBeginAttach: vi.fn(),
      onCancelAttach: vi.fn(),
      onDetach: vi.fn(),
      sharedRigNamespace: '',
      onSharedRigNamespaceChange: vi.fn(),
      onCreateSharedRig: vi.fn(),
      onReviseSharedRig: vi.fn(),
      onClearSharedRig: vi.fn(),
      onCapturePose: vi.fn(),
      onRemovePose: vi.fn(),
      onPreviewPose,
      onApplyPose,
      onMirrorPose,
      editSubmode: 'pose',
    }))
  })
  return { container, onPreviewPose, onApplyPose, onMirrorPose, unmount: () => act(() => root.unmount()) }
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
  act(() => {
    setter.call(select, value)
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

function click(element: HTMLElement): void {
  act(() => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  })
}

describe('AnimationRigPanel pose trial (X14) — mounted interaction', () => {
  it('shows Shared Rig setup help when no rig is declared', () => {
    const bare = createProject({ id: 'bare', name: 'Bare', groups: [createGroup({ id: 'root', name: 'Root' })] })
    const h = mount(bare)
    expect(h.container.querySelector('[data-rig-pose-setup-help]')?.textContent).toContain('Shared Rig')
    expect(h.container.textContent).toContain('Create Shared Rig')
    h.unmount()
  })

  it('hides stale-namespace poses with a per-pose reason', () => {
    const withPose = withWavePose(documentWithRig())
    const staleOther = capturePose(withPose, 'Other', new Map([
      ['left', { position: { x: 0, y: 0, z: 0 }, rotation: IDENTITY, scale: { x: 1, y: 1, z: 1 } }],
    ]), 'other-pose')
    // Re-namespace the rig so both poses are stale, each with its own reason path.
    const stale = { ...staleOther, sharedRig: { ...staleOther.sharedRig!, exportNamespace: 'other-rig' } }
    const h = mount(stale)
    const note = h.container.querySelector('[data-rig-pose-incompatible]')
    expect(note?.textContent).toContain('Wave')
    expect(note?.textContent).toContain('Other')
    expect(note?.textContent).toContain('other-rig')
    const select = h.container.querySelector<HTMLSelectElement>('select[aria-label="Saved reusable pose"]')!
    expect(select.textContent).not.toContain('Wave')
    h.unmount()
  })

  it('subset checkbox flows to Preview callback; pairs line is subset-aware', () => {
    const h = mount(withWavePose(documentWithRig()))
    const select = h.container.querySelector<HTMLSelectElement>('select[aria-label="Saved reusable pose"]')!
    setSelectValue(select, 'wave')
    // Both sides selected: matched pair shown.
    expect(h.container.querySelector('[data-rig-pose-counterpart-pairs]')?.textContent).toContain('left_arm ↔ right_arm')
    // Uncheck right_arm.
    const rightBox = h.container.querySelector<HTMLInputElement>('input[data-rig-pose-subset-binding="right_arm"]')!
    click(rightBox)
    expect(rightBox.checked).toBe(false)
    // Pairs line no longer claims the pair; mirror no-op warning appears.
    expect(h.container.querySelector('[data-rig-pose-counterpart-pairs]')?.textContent ?? '').not.toContain('↔')
    // The remaining side (left_arm) is the one mirror will skip.
    expect(h.container.querySelector('[data-rig-pose-counterpart-warning]')?.textContent).toContain('left_arm')
    // Preview receives exactly the selected subset.
    click(h.container.querySelector<HTMLElement>('[data-rig-pose-preview]')!)
    expect(h.onPreviewPose).toHaveBeenCalledWith('wave', ['left_arm'])
    // Apply likewise.
    click(h.container.querySelector<HTMLElement>('[data-rig-pose-apply]')!)
    expect(h.onApplyPose).toHaveBeenCalledWith('wave', ['left_arm'])
    h.unmount()
  })

  it('mirror pairs input: manual text passes through; empty text passes empty (host derives fallback)', () => {
    const h = mount(withWavePose(documentWithRig()))
    const select = h.container.querySelector<HTMLSelectElement>('select[aria-label="Saved reusable pose"]')!
    setSelectValue(select, 'wave')
    const input = h.container.querySelector<HTMLInputElement>('input[aria-label="Pose mirror binding pairs"]')!
    expect(input.value).toContain('left_arm:right_arm') // derived prefill
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    act(() => {
      valueSetter.call(input, 'left_arm:right_arm')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    click(h.container.querySelector<HTMLElement>('[data-rig-pose-mirror]')!)
    expect(h.onMirrorPose).toHaveBeenCalledWith('wave', 'left_arm:right_arm', ['left_arm', 'right_arm'])
    // Clear → empty string passed; App host falls back to derived pairs (disclosed in label).
    act(() => {
      valueSetter.call(input, '')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    click(h.container.querySelector<HTMLElement>('[data-rig-pose-mirror]')!)
    expect(h.onMirrorPose).toHaveBeenLastCalledWith('wave', '', ['left_arm', 'right_arm'])
    expect(h.container.textContent).toContain('empty = derived')
    h.unmount()
  })

  it('re-preview staging replacement is scoped: prior trial nodes replaced, manual staging preserved', () => {
    const document = withWavePose(documentWithRig())
    const workspace = new AnimationWorkspaceController()
    workspace.syncDocument(document, 1)
    workspace.setActive(true)
    workspace.setActiveClip('clip-1')
    const pose = { position: { x: 1, y: 0, z: 0 }, rotation: IDENTITY }
    // Manual drag staging on root must survive trial-preview replacement.
    workspace.stagePose('root', pose)
    // Trial preview [left], then re-preview [right] via scoped clear.
    workspace.stagePose('left', pose)
    workspace.clearStagedNodeIds(['left'])
    workspace.stagePose('right', pose)
    expect([...workspace.getSnapshot().stagedNodeIds].sort()).toEqual(['right', 'root'])
  })

  it('App host guards: preview stores source pose + intent; staging replaced scoped; no selected-node veto', () => {
    expect(appSource).toContain('sourcePose: pose, mirror: false')
    expect(appSource).toContain('sourcePose: pose,\n          mirror: true')
    expect(appSource).toContain('clearStagedNodeIds(poseTrialStagedNodeIdsRef.current)')
    expect(appSource).toContain('poseTrialBlockedNodeIds(pose, subsetBindings)')
    // The early selected-node policy vetoes in the trial handlers are gone.
    expect(appSource).not.toContain("evaluateAnimationPolicy(\n        'pose-apply',")
  })
})
