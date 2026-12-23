import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import type { AnimationClip, PoseKey } from '../editor/animationTypes'
import { EditorSession } from '../editor/session'
import { applyMotionPresetEdit, type MotionPresetPlan } from '../editor/motionPresetTrial'
import { AnimationTimelineController } from './animationTimelineController'
import AnimationTimelineTransport from './AnimationTimelineTransport'
import type { AnimationTimelineProps } from './animationTimelineTypes'

const ID = { x: 0, y: 0, z: 0, w: 1 }
const key = (frame: number, x: number): PoseKey => ({ frame, position: { x, y: 2, z: 0 }, rotation: { ...ID } })

function fixture() {
  const g = createGroup({ id: 'g', name: 'G' })
  const wheel = createPart({
    id: 'wheel', name: 'Wheel', parentGroupId: 'g',
    transform: { ...createIdentityTransform(), position: { x: 5, y: 2, z: 0 } },
  })
  const clip: AnimationClip = {
    id: 'clip', name: 'Demo', endFrame: 48, loop: true,
    tracks: [{ nodeId: 'wheel', keys: [key(0, 0), key(48, 0)] }],
  }
  const document: ProjectDocument = createProject({ groups: [g], parts: [wheel], clips: [clip] })
  return { document, clip }
}

function props(over: Partial<AnimationTimelineProps> = {}): AnimationTimelineProps {
  const { document, clip } = fixture()
  return {
    document, activeClip: clip, selectedNodeId: 'wheel', selectedNodeName: 'Wheel',
    selectedNodeEditable: true, selectedScale: null, frame: 0, playing: false, staged: false,
    autoKey: false, vertexSnapEnabled: false,
    onToggleAutoKey: vi.fn(), onCreateClip: vi.fn(), onRenameClip: vi.fn(), onDeleteClip: vi.fn(),
    onSelectClip: vi.fn(), onSelectNode: vi.fn(), onScrub: vi.fn(), onTogglePlay: vi.fn(),
    onToggleLoop: vi.fn(), onCloseLoop: vi.fn(), onToggleVertexSnap: vi.fn(), onSetLength: vi.fn(),
    onSetKey: vi.fn(), onMoveKey: vi.fn(), onDeleteKey: vi.fn(),
    ...over,
  }
}

function sessionHandler(session: EditorSession) {
  return (plan: MotionPresetPlan, options: { confirmReplace: boolean }): string | null => {
    try {
      return session.apply(applyMotionPresetEdit(plan, options)) ? null : 'already matches'
    } catch (e) {
      return e instanceof Error ? e.message : 'failed'
    }
  }
}

describe('X17 controller: preview -> cancel leaves no keys; apply is one undo', () => {
  it('preview stages midpoint pose without committing; cancel clears staging, revision unchanged', () => {
    const session = new EditorSession(fixture().document)
    const staged: Array<{ nodeId: string; frame?: number }> = []
    const cleared: string[][] = []
    const workspace = {
      stagePoses: vi.fn((poses: readonly { nodeId: string }[]) => staged.push(...poses.map((p) => ({ nodeId: p.nodeId })))),
      clearStagedNodeIds: vi.fn((ids: readonly string[]) => cleared.push([...ids])),
    }
    const c = new AnimationTimelineController(props({
      animationWorkspace: workspace as never,
      onApplyMotionPreset: sessionHandler(session),
    }))
    const rev0 = session.revision
    c.previewMotionPreset()
    expect(c.motionPresetPreview?.kind).toBe('spin')
    expect(c.motionPresetPreview?.keys.length).toBeGreaterThan(2)
    expect(staged.map((s) => s.nodeId)).toContain('wheel')
    expect(session.revision).toBe(rev0)
    expect(c.motionPresetStatus).toMatch(/No keys written yet/)

    c.cancelMotionPreset()
    expect(c.motionPresetPreview).toBeNull()
    expect(cleared.flat()).toContain('wheel')
    expect(session.revision).toBe(rev0)
    expect(session.document.clips[0].tracks[0].keys.map((k) => k.frame)).toEqual([0, 48])
  })

  it('apply writes keys (Auto Key off), one undo restores; disclosure in status', () => {
    const session = new EditorSession(fixture().document)
    const before = session.document
    const c = new AnimationTimelineController(props({
      autoKey: false,
      onApplyMotionPreset: sessionHandler(session),
    }))
    c.previewMotionPreset()
    expect(c.motionPresetApplyReason).toBeNull()
    c.applyMotionPreset()
    expect(c.motionPresetStatus).toMatch(/Auto Key is off, but presets write their keys directly regardless/)
    expect(session.document.clips[0].tracks[0].keys.length).toBeGreaterThan(2)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(before)
  })

  it('apply also writes with Auto Key on (disclosed either way)', () => {
    const session = new EditorSession(fixture().document)
    const c = new AnimationTimelineController(props({
      autoKey: true,
      onApplyMotionPreset: sessionHandler(session),
    }))
    c.setMotionPresetKind('bob')
    c.setMotionPresetAxis('y')
    c.previewMotionPreset()
    c.applyMotionPreset()
    expect(c.motionPresetStatus).toMatch(/Auto Key is on, but presets write their keys directly regardless/)
    const keys = session.document.clips[0].tracks[0].keys
    expect(keys.some((k) => k.position.y > 2)).toBe(true) // bob peak above base y=2 (sampled x=0 keys, y=2)
  })

  it('adjusting duration after preview requires re-preview (stale apply blocked)', () => {
    const session = new EditorSession(fixture().document)
    const c = new AnimationTimelineController(props({ onApplyMotionPreset: sessionHandler(session) }))
    c.previewMotionPreset()
    const rev = session.revision
    c.setMotionPresetDraft('motionDuration', '12')
    expect(c.motionPresetPreview).toBeNull()
    expect(c.motionPresetApplyReason).toMatch(/Preview the motion first/)
    c.applyMotionPreset()
    expect(session.revision).toBe(rev) // no keys written
  })

  it('duration beyond clip end is refused at preview with planner reason, nothing staged', () => {
    const session = new EditorSession(fixture().document)
    const stagePoses = vi.fn()
    const c = new AnimationTimelineController(props({
      frame: 30,
      animationWorkspace: { stagePoses, clearStagedNodeIds: vi.fn() } as never,
      onApplyMotionPreset: sessionHandler(session),
    }))
    c.previewMotionPreset() // default spin 24f from 30 -> 54 > 48
    expect(c.motionPresetPreview).toBeNull()
    expect(c.motionPresetStatus).toMatch(/outside clip/)
    expect(stagePoses).not.toHaveBeenCalled()
    expect(session.revision).toBe(0)
  })
})

describe('X17 controller: collisions and locked targets', () => {
  it('collision summary blocks apply until Overwrite is ticked; then replaces in range only', () => {
    const clip: AnimationClip = {
      id: 'clip', name: 'Demo', endFrame: 48, loop: true,
      tracks: [{ nodeId: 'wheel', keys: [key(0, 0), key(12, 99), key(48, 0)] }],
    }
    const { document } = fixture()
    const doc: ProjectDocument = { ...document, clips: [clip] }
    const session = new EditorSession(doc)
    const c = new AnimationTimelineController(props({
      document: doc, activeClip: clip,
      onApplyMotionPreset: sessionHandler(session),
    }))
    c.setMotionPresetKind('bob')
    expect(c.motionPresetCollisionSummary).toMatch(/1 existing key/)
    c.previewMotionPreset()
    expect(c.motionPresetPreview?.collisions).toContain(12)
    expect(c.motionPresetApplyReason).toMatch(/Overwrite existing keys/)
    const rev = session.revision
    c.applyMotionPreset()
    expect(session.revision).toBe(rev)
    c.setMotionOverwrite(true)
    c.applyMotionPreset()
    expect(session.revision).toBe(rev + 1)
    const keys = session.document.clips[0].tracks[0].keys
    expect(keys.find((k) => k.frame === 12)?.position.x).not.toBe(99)
    expect(keys.find((k) => k.frame === 48)).toBeDefined()
  })

  it('locked/hidden (non-editable) target is refused structurally', () => {
    const c = new AnimationTimelineController(props({
      selectedNodeEditable: false,
      onApplyMotionPreset: () => null,
    }))
    expect(c.motionPresetStructuralReason).toMatch(/not editable/)
    c.previewMotionPreset()
    expect(c.motionPresetPreview).toBeNull()
    expect(c.motionPresetStatus).toMatch(/not editable/)
  })

  it('L2: locked branch target resolved from a selected key is refused at preview (per-node gate)', () => {
    // Selected node is editable, but the trial target comes from the
    // selected KEY on a locked branch; the per-node gate must refuse.
    const c = new AnimationTimelineController(props({
      selectedNodeEditable: true,
      nodeEditable: (nodeId) => nodeId !== 'wheel',
      onApplyMotionPreset: () => null,
    }))
    c.selectedKey = { targetKind: 'node', nodeId: 'wheel', frame: 0 }
    expect(c.poseTrialNodeId).toBe('wheel')
    expect(c.motionPresetStructuralReason).toMatch(/not editable/)
    c.previewMotionPreset()
    expect(c.motionPresetPreview).toBeNull()
    expect(c.motionPresetStatus).toMatch(/not editable/)
  })

  it('L2: without a per-node gate, a key-resolved target differing from the selected node is refused', () => {
    const c = new AnimationTimelineController(props({
      selectedNodeId: 'some-other-node',
      selectedNodeEditable: true,
      onApplyMotionPreset: () => null,
    }))
    c.selectedKey = { targetKind: 'node', nodeId: 'wheel', frame: 0 }
    expect(c.motionPresetStructuralReason).toMatch(/not editable|Select it in the tree first/)
  })

  it('L2: per-node gate allowing the key-resolved target permits preview', () => {
    const c = new AnimationTimelineController(props({
      selectedNodeId: 'some-other-node',
      selectedNodeEditable: true,
      nodeEditable: () => true,
      onApplyMotionPreset: () => null,
    }))
    c.selectedKey = { targetKind: 'node', nodeId: 'wheel', frame: 0 }
    expect(c.motionPresetStructuralReason).toBeNull()
  })

  it('M2: summary warns when the preset would open the clip-loop seam', () => {
    const clip: AnimationClip = {
      id: 'clip', name: 'Demo', endFrame: 48, loop: true,
      tracks: [{ nodeId: 'wheel', keys: [key(0, 0), key(24, 10), key(48, 0)] }],
    }
    const { document } = fixture()
    const doc: ProjectDocument = { ...document, clips: [clip] }
    // current frame 24: base sampled at x=10, spin ends at clip end at x=10 != frame0 x=0
    const c = new AnimationTimelineController(props({
      document: doc, activeClip: clip, frame: 24,
      onApplyMotionPreset: () => null,
    }))
    expect(c.motionPresetSummary).toMatch(/WARNING: opens the clip-loop seam/)
    expect(c.motionPresetClipLoopWarning).toMatch(/opens the clip loop/)
    const markup = renderToStaticMarkup(createElement(AnimationTimelineTransport, { controller: c }))
    expect(markup).toMatch(/data-animation-motion-clip-loop-warning=""/)
    expect(markup).toMatch(/opens the clip loop/)
  })

  it('held-tail probe: bob replacing last key shows clip-loop warning in summary and transport', () => {
    const clip: AnimationClip = {
      id: 'clip', name: 'Demo', endFrame: 48, loop: true,
      tracks: [{ nodeId: 'wheel', keys: [key(0, 0), key(10, 10), key(40, 0)] }],
    }
    const { document } = fixture()
    const doc: ProjectDocument = { ...document, clips: [clip] }
    const c = new AnimationTimelineController(props({
      document: doc, activeClip: clip, frame: 20,
      onApplyMotionPreset: () => null,
    }))
    c.setMotionPresetKind('bob')
    c.setMotionPresetAxis('x')
    c.setMotionPresetDraft('motionDuration', '22')
    expect(c.motionPresetPreview).toBeNull()
    expect(c.motionPresetSummary).toMatch(/WARNING: opens the clip-loop seam/)
    expect(c.motionPresetClipLoopWarning).toMatch(/opens the clip loop/)
    const markup = renderToStaticMarkup(createElement(AnimationTimelineTransport, { controller: c }))
    expect(markup).toMatch(/data-animation-motion-clip-loop-warning=""/)
    expect(markup).toMatch(/opens the clip loop/)
    c.previewMotionPreset()
    expect(c.motionPresetPreview?.clipLoop).toBe('opened')
    expect(c.motionPresetPreview?.seamClosed).toBe(false)
    expect(c.motionPresetStatus).toMatch(/opens the clip-loop seam/)
  })

  it('drafts plan is memoized per document+params and recomputed on document/param change', () => {
    const drafts = (c: AnimationTimelineController) =>
      (c as unknown as { planMotionPresetDrafts(): { plan: MotionPresetPlan } | null }).planMotionPresetDrafts()
    const base = props({ onApplyMotionPreset: () => null })
    const c = new AnimationTimelineController(base)
    const first = drafts(c)
    expect(first).not.toBeNull()
    // repeated getter accesses (summary/collision/warning in one render) reuse it
    expect(c.motionPresetSummary).not.toBeNull()
    expect(c.motionPresetCollisionSummary).not.toBeNull()
    expect(drafts(c)).toBe(first)
    // param change recomputes
    c.setMotionPresetDraft('motionDuration', '12')
    const afterParam = drafts(c)
    expect(afterParam).not.toBeNull()
    expect(afterParam).not.toBe(first)
    expect(drafts(c)).toBe(afterParam)
    // new document identity (same content) recomputes — no cross-document staleness
    c.syncProps({ ...base, document: { ...base.document } })
    const afterDoc = drafts(c)
    expect(afterDoc).not.toBeNull()
    expect(afterDoc).not.toBe(afterParam)
    expect(drafts(c)).toBe(afterDoc)
  })

  it('L1: untracked target gets the new-track note in controller and transport', () => {
    const clip: AnimationClip = { id: 'clip', name: 'Demo', endFrame: 48, loop: true, tracks: [] }
    const { document } = fixture()
    const doc: ProjectDocument = { ...document, clips: [clip] }
    const c = new AnimationTimelineController(props({
      document: doc, activeClip: clip,
      onApplyMotionPreset: () => null,
    }))
    expect(c.motionPresetUntrackedNote).toMatch(/no track in this clip yet.*rest pose/)
    const markup = renderToStaticMarkup(createElement(AnimationTimelineTransport, { controller: c }))
    expect(markup).toMatch(/data-animation-motion-untracked-note=""/)
    expect(markup).toMatch(/other channels flatten/)
    expect(markup).toMatch(/untracked targets gain a new track from rest pose/)
    expect(markup).toMatch(/≤100/)
  })

  it('no clip and camera-key selection are refused structurally', () => {
    const c = new AnimationTimelineController(props({ activeClip: null, onApplyMotionPreset: () => null }))
    expect(c.motionPresetStructuralReason).toMatch(/Choose a clip/)
    const c2 = new AnimationTimelineController(props({ onApplyMotionPreset: () => null }))
    c2.selectedKey = { targetKind: 'camera', nodeId: 'cam-1', frame: 0 }
    expect(c2.motionPresetStructuralReason).toMatch(/not a camera key/)
  })
})

describe('X17 transport UI', () => {
  it('renders preset controls with Auto Key disclosure and collision summary', () => {
    const c = new AnimationTimelineController(props({ onApplyMotionPreset: () => null }))
    const markup = renderToStaticMarkup(createElement(AnimationTimelineTransport, { controller: c }))
    expect(markup).toMatch(/data-animation-motion-preset=""/)
    expect(markup).toMatch(/data-animation-motion-preview=""/)
    expect(markup).toMatch(/data-animation-motion-apply=""/)
    expect(markup).toMatch(/data-animation-motion-overwrite=""/)
    expect(markup).toMatch(/regardless of Auto Key/)
    expect(markup).toMatch(/data-animation-motion-summary=""/)
  })

  it('hides motion controls together with the pose-trial block when no clip', () => {
    const c = new AnimationTimelineController(props({ activeClip: null, onApplyMotionPreset: () => null }))
    const markup = renderToStaticMarkup(createElement(AnimationTimelineTransport, { controller: c }))
    expect(markup).not.toMatch(/data-animation-motion-preset/)
  })
})
