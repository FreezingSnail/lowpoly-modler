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
import { applyPosePasteEdit, closeRangeLoopEdit, planPosePaste } from '../editor/poseClipboardTrial'
import { AnimationTimelineController } from './animationTimelineController'
import AnimationTimelineTransport from './AnimationTimelineTransport'
import type { AnimationTimelineProps } from './animationTimelineTypes'

const ID = { x: 0, y: 0, z: 0, w: 1 }
const key = (frame: number, x: number): PoseKey => ({ frame, position: { x, y: 0, z: 0 }, rotation: { ...ID } })

function fixture() {
  const g = createGroup({ id: 'g', name: 'G' })
  const wrist = createPart({ id: 'wrist', name: 'Wrist', parentGroupId: 'g', transform: { ...createIdentityTransform(), position: { x: 9, y: 0, z: 0 } } })
  const clip: AnimationClip = {
    id: 'clip', name: 'Wave', endFrame: 24, loop: false,
    tracks: [{ nodeId: 'wrist', keys: [key(0, 0), key(12, 4), key(24, 8)] }],
  }
  const document: ProjectDocument = createProject({ groups: [g], parts: [wrist], clips: [clip] })
  return { document, clip }
}

function props(over: Partial<AnimationTimelineProps> = {}): AnimationTimelineProps {
  const { document, clip } = fixture()
  return {
    document, activeClip: clip, selectedNodeId: 'wrist', selectedNodeName: 'Wrist',
    selectedNodeEditable: true, selectedScale: null, frame: 6, playing: false, staged: false,
    autoKey: false, vertexSnapEnabled: false,
    onToggleAutoKey: vi.fn(), onCreateClip: vi.fn(), onRenameClip: vi.fn(), onDeleteClip: vi.fn(),
    onSelectClip: vi.fn(), onSelectNode: vi.fn(), onScrub: vi.fn(), onTogglePlay: vi.fn(),
    onToggleLoop: vi.fn(), onCloseLoop: vi.fn(), onToggleVertexSnap: vi.fn(), onSetLength: vi.fn(),
    onSetKey: vi.fn(), onMoveKey: vi.fn(), onDeleteKey: vi.fn(),
    ...over,
  }
}

describe('X15 controller: copy -> preview at B -> discard -> apply', () => {
  it('stages preview without committing, discard clears staging only, apply is one edit', () => {
    const session = new EditorSession(fixture().document)
    const staged: string[] = []
    const cleared: string[][] = []
    const workspace = {
      stagePoses: vi.fn((poses: readonly { nodeId: string }[]) => staged.push(...poses.map((p) => p.nodeId))),
      clearStagedNodeIds: vi.fn((ids: readonly string[]) => cleared.push([...ids])),
    }
    const base = props({
      animationWorkspace: workspace as never,
      onPastePoseClipboard: (clipId, frame, entries) => {
        const plan = planPosePaste(session.document, { clipId, frame, entries }, clipId, frame)
        return session.apply(applyPosePasteEdit(plan)) ? null : 'unchanged'
      },
    })
    const c = new AnimationTimelineController(base)
    c.copyPose()
    expect(c.poseClipboard?.frame).toBe(6)
    expect(c.poseClipboard?.entries[0].pose.position.x).toBeCloseTo(2) // interpolated wrist pose

    // scrub to B=18, preview, then discard: no commit, revision unchanged
    const rev0 = session.revision
    const c2props = { ...base, frame: 18 }
    c.syncProps(c2props)
    c.previewPosePaste()
    expect(c.posePastePreview?.frame).toBe(18)
    expect(staged).toContain('wrist')
    expect(session.revision).toBe(rev0)
    c.discardPosePastePreview()
    expect(c.posePastePreview).toBeNull()
    expect(cleared.length).toBeGreaterThan(0)
    expect(session.revision).toBe(rev0)

    // apply at B: one revision, key x=2 at 18, one undo restores
    const before = session.document
    c.applyPosePaste()
    expect(session.revision).toBe(rev0 + 1)
    expect(session.document.clips[0].tracks[0].keys.find((k) => k.frame === 18)?.position.x).toBeCloseTo(2)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(before)
  })

  it('clip change clears clipboard (generation-scoped); invalid range and camera selection block closure', () => {
    const base = props({ onCloseRangeLoop: () => null })
    const c = new AnimationTimelineController(base)
    c.copyPose()
    expect(c.poseClipboard).not.toBeNull()
    const otherClip: AnimationClip = { id: 'clip2', name: 'Two', endFrame: 24, loop: false, tracks: [] }
    c.syncProps({ ...base, activeClip: otherClip })
    expect(c.poseClipboard).toBeNull()
    expect(c.closeRangeLoopStructuralReason).toMatch(/has no track/)
    c.syncProps(base) // back to tracked clip for validity checks

    c.setDraft('rangeLoopStart', '12'); c.setDraft('rangeLoopEnd', '12')
    expect(c.closeRangeLoopReason).toMatch(/after/)
    c.setDraft('rangeLoopEnd', '24')
    expect(c.closeRangeLoopReason).toBeNull()
    c.selectedKey = { targetKind: 'camera', nodeId: 'cam-1', frame: 0 }
    expect(c.closeRangeLoopReason).toMatch(/camera/)
  })

  it('range closure via handler commits once and second closure reports no-op without revision', () => {
    const session = new EditorSession(fixture().document)
    const c = new AnimationTimelineController(props({
      onCloseRangeLoop: (clipId, nodeIds, start, end) => {
        try { return session.apply(closeRangeLoopEdit(clipId, nodeIds, start, end)) ? null : 'already closed' }
        catch (e) { return e instanceof Error ? e.message : 'failed' }
      },
    }))
    c.setDraft('rangeLoopStart', '12'); c.setDraft('rangeLoopEnd', '24')
    c.closeSelectedRangeLoop()
    expect(session.document.clips[0].tracks[0].keys.find((k) => k.frame === 24)?.position.x).toBe(4)
    const rev = session.revision
    c.closeSelectedRangeLoop()
    expect(session.revision).toBe(rev)
    expect(c.poseTrialStatus).toMatch(/already closed/)
  })

  it('M1: mount at end frame defaults start<end; validity blocks button only, inputs stay editable', () => {
    const c = new AnimationTimelineController(props({ frame: 24, onCloseRangeLoop: () => null, onPastePoseClipboard: () => null }))
    expect(c.rangeLoopStart).toBe('23')
    expect(c.rangeLoopEnd).toBe('24')
    expect(c.closeRangeLoopStructuralReason).toBeNull()
    expect(c.closeRangeLoopValidityReason).toBeNull()
    let markup = renderToStaticMarkup(createElement(AnimationTimelineTransport, { controller: c }))
    expect(markup).toMatch(/data-animation-range-loop-start=""[^>]*>/)
    expect(markup).not.toMatch(/data-animation-range-loop-start=""[^>]*disabled/)
    expect(markup).not.toMatch(/data-animation-close-range-loop=""[^>]*disabled/)

    c.setDraft('rangeLoopStart', '6.9')
    expect(c.closeRangeLoopStructuralReason).toBeNull()
    expect(c.closeRangeLoopValidityReason).toMatch(/whole-number/)
    markup = renderToStaticMarkup(createElement(AnimationTimelineTransport, { controller: c }))
    expect(markup).not.toMatch(/data-animation-range-loop-start=""[^>]*disabled/) // still editable
    expect(markup).toMatch(/data-animation-close-range-loop=""[^>]*disabled/)
    expect(markup).toContain('data-animation-close-range-loop-reason')

    c.setDraft('rangeLoopStart', '6'); c.setDraft('rangeLoopEnd', '20')
    expect(c.closeRangeLoopValidityReason).toBeNull()
    markup = renderToStaticMarkup(createElement(AnimationTimelineTransport, { controller: c }))
    expect(markup).not.toMatch(/data-animation-close-range-loop=""[^>]*disabled/)
  })

  it('M2: scrub away from preview clears it + scoped staging (other node survives); apply blocked until re-preview', () => {
    const cleared: string[][] = []
    const session = new EditorSession(fixture().document)
    const workspace = {
      stagePoses: vi.fn(), clearStagedNodeIds: vi.fn((ids: readonly string[]) => cleared.push([...ids])),
    }
    const base = props({
      animationWorkspace: workspace as never,
      onPastePoseClipboard: () => 'must not be called',
    })
    const c = new AnimationTimelineController(base)
    c.copyPose()
    c.syncProps({ ...base, frame: 18 })
    c.previewPosePaste()
    expect(c.posePastePreview?.frame).toBe(18)
    cleared.length = 0
    // simulate manual staging on another node existing in workspace; scrub sync:
    c.syncProps({ ...base, frame: 20 })
    expect(c.posePastePreview).toBeNull()
    expect(c.posePasteStale).toBe(true)
    expect(cleared).toEqual([['wrist']]) // scoped only — other-node staging untouched by controller
    expect(c.pastePoseReason).toMatch(/stale/)
    const rev = session.revision
    c.applyPosePaste()
    expect(c.poseTrialStatus).toMatch(/blocked.*stale/i)
    expect(session.revision).toBe(rev)
    // re-preview at 20 clears stale
    c.previewPosePaste()
    expect(c.posePasteStale).toBe(false)
    expect(c.posePastePreview?.frame).toBe(20)
  })

  it('M2c: copyPose during an active preview scoped-clears prior preview staging', () => {
    const cleared: string[][] = []
    const workspace = { stagePoses: vi.fn(), clearStagedNodeIds: vi.fn((ids: readonly string[]) => cleared.push([...ids])) }
    const base = props({ animationWorkspace: workspace as never, onPastePoseClipboard: () => null })
    const c = new AnimationTimelineController(base)
    c.copyPose()
    c.syncProps({ ...base, frame: 18 })
    c.previewPosePaste()
    expect(c.posePastePreview).not.toBeNull()
    cleared.length = 0
    c.copyPose()
    expect(c.posePastePreview).toBeNull()
    expect(cleared).toEqual([['wrist']])
  })

  it('L1: document identity change clears clipboard+preview; L2 missing-start reason pre-click + replace disclosure', () => {
    const base = props({ onCloseRangeLoop: () => null, onPastePoseClipboard: () => null })
    const c = new AnimationTimelineController(base)
    c.copyPose()
    expect(c.poseClipboard).not.toBeNull()
    const { document: otherDoc, clip: otherClip } = fixture()
    c.syncProps({ ...base, document: otherDoc, activeClip: otherClip })
    expect(c.poseClipboard).toBeNull()
    expect(c.posePastePreview).toBeNull()

    // L2: late-first-key track (wrist keys start at 0 here, so move start before first key
    // via a doc whose wrist track begins at 12) — use validity getter on such a controller.
    const { document: doc2 } = fixture()
    const clip2: AnimationClip = { ...doc2.clips[0], tracks: [{ nodeId: 'wrist', keys: [key(12, 4), key(24, 8)] }] }
    const c2 = new AnimationTimelineController(props({
      document: { ...doc2, clips: [clip2] }, activeClip: clip2, onCloseRangeLoop: () => null,
    }))
    c2.setDraft('rangeLoopStart', '6'); c2.setDraft('rangeLoopEnd', '20')
    expect(c2.closeRangeLoopValidityReason).toMatch(/No key at or before frame 6/)
    c2.setDraft('rangeLoopStart', '12'); c2.setDraft('rangeLoopEnd', '24')
    expect(c2.closeRangeLoopValidityReason).toBeNull()
    expect(c2.closeRangeLoopReplaceNote).toMatch(/Replaces the existing key at frame 24/)
  })

  it('transport renders trial controls with disabled reasons', () => {
    const c = new AnimationTimelineController(props({ onPastePoseClipboard: () => null, onCloseRangeLoop: () => null }))
    const markup = renderToStaticMarkup(createElement(AnimationTimelineTransport, { controller: c }))
    expect(markup).toContain('data-animation-copy-pose')
    expect(markup).toContain('data-animation-paste-pose-preview')
    expect(markup).toContain('data-animation-close-range-loop')
    expect(markup).toContain('Copy pose')
    // no clipboard yet: paste disabled with reason in title
    expect(markup).toMatch(/data-animation-paste-pose-preview=""[^>]*disabled/)
    expect(markup).toContain('Copy a pose first')
  })
})
