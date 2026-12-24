// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { createGroup, createProject, type ProjectDocument } from '../editor/document'
import { EditorSession } from '../editor/session'
import PoseMotionAuthoringPanel from './PoseMotionAuthoringPanel'
import { buildPoseMotionBakeEdit, buildPoseMotionViewModel } from './poseMotionAuthoringModel'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const ID = { x: 0, y: 0, z: 0, w: 1 }

/** rig > hip > knee > foot; rig translates so a planted foot must compensate. */
function legDocument(endFrame = 24): ProjectDocument {
  const doc = createProject({
    id: 'pose-panel', name: 'Pose panel',
    groups: [
      createGroup({ id: 'rig', name: 'Rig', transform: { position: { x: 0, y: 0, z: 0 }, rotation: ID, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } } }),
      createGroup({ id: 'hip', name: 'Hip', parentGroupId: 'rig', transform: { position: { x: 0, y: 1, z: 0 }, rotation: ID, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } } }),
      createGroup({ id: 'knee', name: 'Knee', parentGroupId: 'hip', transform: { position: { x: 1, y: 0, z: 0 }, rotation: ID, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } } }),
      createGroup({ id: 'foot', name: 'Foot', parentGroupId: 'knee', transform: { position: { x: 1, y: 0, z: 0 }, rotation: ID, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } } }),
      createGroup({ id: 'gripper', name: 'Gripper', transform: { position: { x: 0, y: 0, z: 0 }, rotation: ID, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } } }),
    ],
  })
  doc.clips = [{
    id: 'step', name: 'Step', endFrame, loop: true,
    markers: [{ id: 'plant', name: 'Plant', frame: 12 }],
    tracks: [{ nodeId: 'rig', keys: [
      { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: ID, scale: { x: 1, y: 1, z: 1 } },
      { frame: endFrame, position: { x: endFrame * 0.01, y: 0, z: 0 }, rotation: ID, scale: { x: 1, y: 1, z: 1 } },
    ] }],
  }]
  return doc
}

const baseInput = (document: ProjectDocument) => ({
  document, activeClipId: 'step', selectedNodeId: 'foot',
  target: { x: 1, y: 0.2, z: 0 }, pole: { x: 0, y: 2.5, z: 0 },
})

describe('poseMotionAuthoringModel', () => {
  it('pure builder: 96f planted drift <=1mm at every rate, times/duration invariant', () => {
    const vm = buildPoseMotionViewModel({ ...baseInput(legDocument(96)), endFrame: 96, pole: (f) => ({ x: f * 0.01, y: 2.5, z: 0 }) })
    expect(vm.ready).toBe(true)
    expect(vm.error).toBeNull()
    expect(vm.durationSeconds).toBe(4)
    expect(vm.intervalsByHz).toEqual({ 24: 96, 30: 120, 60: 240, 120: 480 })
    expect(vm.plantedByHz.map((p) => p.hz)).toEqual([24, 30, 60, 120])
    for (const p of vm.plantedByHz) {
      expect(p.startSecond).toBe(0)
      expect(p.endSecond).toBe(4)
      expect(p.maxDrift).toBeLessThanOrEqual(0.001)
    }
    expect(vm.markerTimesSeconds).toEqual([{ id: 'plant', name: 'Plant', frame: 12, second: 0.5 }])
    expect(vm.rootDisplacement).toBe('translating')
    expect(vm.reachableCount).toBe(vm.diagnostics.length)
  })

  it('overwrite guard: replaced keys block bake until explicit consent', () => {
    const doc = legDocument()
    doc.clips[0]!.tracks.push({ nodeId: 'hip', keys: [{ frame: 6, position: { x: 0, y: 1, z: 0 }, rotation: ID, scale: { x: 1, y: 1, z: 1 } }] })
    const blocked = buildPoseMotionViewModel(baseInput(doc))
    expect(blocked.replacedKeyCount).toBeGreaterThan(0)
    expect(blocked.canBake).toBe(false)
    expect(() => buildPoseMotionBakeEdit(blocked, 0)).toThrow(/overwrite/)
    const allowed = buildPoseMotionViewModel({ ...baseInput(doc), overwrite: true })
    expect(allowed.canBake).toBe(true)
    const { edit, label } = buildPoseMotionBakeEdit(allowed, 0)
    expect(label).toContain('one undo step')
    const session = new EditorSession(doc)
    session.apply(edit, label)
    session.undo()
    expect(session.document.clips[0]?.tracks.find((t) => t.nodeId === 'hip')?.keys.map((k) => k.frame)).toEqual([6])
  })

  it('locked / disabled / bad-chain reasons surface instead of a plan', () => {
    const locked = buildPoseMotionViewModel({ ...baseInput(legDocument()), lockedNodeIds: ['hip'] })
    expect(locked.canBake).toBe(false)
    expect(locked.disabledReason).toContain('hip')
    const disabled = buildPoseMotionViewModel({ ...baseInput(legDocument()), disabledReason: 'host paused' })
    expect(disabled.disabledReason).toBe('host paused')
    const bad = buildPoseMotionViewModel({ ...baseInput(legDocument()), selectedNodeId: 'gripper' })
    expect(bad.ready).toBe(false)
    expect(bad.error).toMatch(/parent/)
  })

  it('planted mode plans a root-level point hold', () => {
    const vm = buildPoseMotionViewModel({
      document: legDocument(), activeClipId: 'step', mode: 'planted', selectedNodeId: 'gripper',
      target: { x: 2.5, y: 0, z: 0 }, localPoint: { x: 0.5, y: 0, z: 0 },
    })
    expect(vm.ready).toBe(true)
    expect(vm.plantedByHz.every((p) => p.maxDrift <= 0.001)).toBe(true)
    expect(vm.affectedNodeIds).toEqual(['gripper'])
  })
})

function mount(doc: ProjectDocument, onBake = vi.fn()) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(createElement(PoseMotionAuthoringPanel, {
      document: doc, revision: 0, activeClipId: 'step', selectedNodeId: 'foot', onBake,
    }))
  })
  return { container, onBake, unmount: () => act(() => root.unmount()) }
}

function click(el: HTMLElement) {
  act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
}

describe('PoseMotionAuthoringPanel', () => {
  it('renders diagnostics and bakes one undoable edit via onBake', () => {
    const doc = legDocument()
    const h = mount(doc)
    const text = h.container.textContent ?? ''
    expect(text).toContain('Pose motion')
    expect(h.container.querySelector('[data-pose-motion-reachability]')?.textContent).toContain('reachable')
    expect(h.container.querySelector('[data-pose-motion-poles]')?.textContent).toContain('f0')
    expect(h.container.querySelector('[data-pose-motion-arcs]')?.textContent).toContain('foot')
    expect(h.container.querySelector('[data-pose-motion-markers]')?.textContent).toContain('Plant @ 0.5000s')
    expect(h.container.querySelector('[data-pose-motion-planted]')?.textContent).toContain('120Hz')
    expect(h.container.querySelector('[data-pose-motion-root]')?.textContent).toContain('translating')
    const button = [...h.container.querySelectorAll('button')].find((b) => b.textContent?.includes('Bake'))!
    expect(button.disabled).toBe(false)
    click(button)
    expect(h.onBake).toHaveBeenCalledTimes(1)
    const [edit, label] = h.onBake.mock.calls[0] as [never, string]
    expect(label).toContain('one undo step')
    const session = new EditorSession(doc)
    session.apply(edit as never, label)
    expect(session.document.clips[0]?.tracks.find((t) => t.nodeId === 'hip')?.keys.length).toBeGreaterThan(0)
    session.undo()
    expect(session.document.clips[0]?.tracks.find((t) => t.nodeId === 'hip')).toBeUndefined()
    h.unmount()
  })

  it('overwrite checkbox gates the bake button when keys would be replaced', () => {
    const doc = legDocument()
    doc.clips[0]!.tracks.push({ nodeId: 'hip', keys: [{ frame: 6, position: { x: 0, y: 1, z: 0 }, rotation: ID, scale: { x: 1, y: 1, z: 1 } }] })
    const h = mount(doc)
    const button = [...h.container.querySelectorAll('button')].find((b) => b.textContent?.includes('Bake'))!
    expect(button.disabled).toBe(true)
    expect(h.container.querySelector('[data-pose-motion-replaced]')?.textContent).not.toBe('0')
    const box = h.container.querySelector<HTMLInputElement>('input[aria-label="Overwrite existing keys"]')!
    act(() => { box.click() })
    expect(button.disabled).toBe(false)
    h.unmount()
  })

  it('shows a disabled reason and no bake when host disables it', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    act(() => {
      root.render(createElement(PoseMotionAuthoringPanel, {
        document: legDocument(), revision: 0, activeClipId: 'step', selectedNodeId: 'foot',
        disabledReason: 'Playback locked', onBake: vi.fn(),
      }))
    })
    expect(container.querySelector('[data-pose-motion-disabled]')?.textContent).toContain('Playback locked')
    const button = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Bake'))!
    expect(button.disabled).toBe(true)
    act(() => root.unmount())
  })
})
