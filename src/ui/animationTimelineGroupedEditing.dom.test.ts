// @vitest-environment jsdom
/**
 * M05 repair: DOM-level multi-select mouse flow. Regression coverage for
 * the pointerdown bug where beginKeyDrag unconditionally reset the key
 * set before the modifier click could toggle into it.
 */
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import type { AnimationClip, PoseKey } from '../editor/animationTypes'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { AnimationTimelineController } from './animationTimelineController'
import AnimationTimelineTracks from './AnimationTimelineTracks'
import type { AnimationTimelineProps } from './animationTimelineTypes'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }

function poseKey(frame: number): PoseKey {
  return { frame, position: { x: frame, y: 0, z: 0 }, rotation: { ...IDENTITY } }
}

function fixture(): { document: ProjectDocument; clip: AnimationClip } {
  const group = createGroup({ id: 'group-rig', name: 'Rig' })
  const door = createPart({
    id: 'part-door',
    name: 'Door',
    parentGroupId: group.id,
    transform: createIdentityTransform(),
  })
  const arm = createPart({
    id: 'part-arm',
    name: 'Arm',
    parentGroupId: group.id,
    transform: createIdentityTransform(),
  })
  const clip: AnimationClip = {
    id: 'clip-m05-dom',
    name: 'DOM',
    endFrame: 72,
    loop: false,
    tracks: [
      { nodeId: 'part-door', keys: [0, 12, 24].map(poseKey) },
      { nodeId: 'part-arm', keys: [24, 60].map(poseKey) },
      { nodeId: 'group-rig', keys: [poseKey(0)] },
    ],
    cameraCuts: [
      { frame: 0, cameraId: 'camera-wide', id: 'shot-open' },
      { frame: 24, cameraId: 'camera-hero', id: 'shot-push' },
    ],
  }
  const document = createProject({
    groups: [group],
    parts: [door, arm],
    cameras: [
      { id: 'camera-wide', name: 'Wide', position: { x: 0, y: 1, z: 10 }, target: { x: 0, y: 0, z: 0 }, projection: 'perspective', fovDegrees: 50 },
      { id: 'camera-hero', name: 'Hero', position: { x: 0, y: 1, z: 5 }, target: { x: 0, y: 0, z: 0 }, projection: 'perspective', fovDegrees: 50 },
    ],
    clips: [clip],
  })
  return { document, clip }
}

function dispatch(element: Element, type: string, init: MouseEventInit = {}): void {
  act(() => {
    element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...init }))
  })
}

describe('M05 multi-select mouse flow (DOM)', () => {
  it('shift-pointerdown preserves the set, shift-click toggles in, grouped move applies through the same path', () => {
    const { document: projectDocument } = fixture()
    const session = new EditorSession(projectDocument)
    const props: AnimationTimelineProps = {
      document: projectDocument,
      activeClip: projectDocument.clips[0],
      selectedNodeId: 'part-door',
      selectedNodeName: 'Door',
      selectedNodeEditable: true,
      selectedScale: null,
      frame: 0,
      playing: false,
      staged: false,
      autoKey: false,
      onToggleAutoKey: vi.fn(),
      onCreateClip: vi.fn(),
      onRenameClip: vi.fn(),
      onDeleteClip: vi.fn(),
      onSelectClip: vi.fn(),
      onSelectNode: vi.fn(),
      onScrub: vi.fn(),
      onTogglePlay: vi.fn(),
      onToggleLoop: vi.fn(),
      onCloseLoop: vi.fn(),
      vertexSnapEnabled: false,
      onToggleVertexSnap: vi.fn(),
      onSetLength: vi.fn(),
      onSetKey: vi.fn(),
      onMoveKey: vi.fn(),
      onDeleteKey: vi.fn(),
      applyClipEdit: (edit) => {
        session.apply(edit)
      },
    }
    const controller = new AnimationTimelineController(props)
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const rerender = () => {
      act(() => {
        root.render(createElement(AnimationTimelineTracks, { controller }))
      })
    }
    rerender()
    const keyButton = (nodeId: string, frame: number): HTMLButtonElement => {
      const found = host.querySelector<HTMLButtonElement>(
        `button[data-animation-key-node-id="${nodeId}"][data-animation-key-frame="${frame}"]`,
      )
      if (found === null) throw new Error(`key button ${nodeId}@${frame} not rendered`)
      return found
    }

    // Plain click on door@12: pointerdown begins drag, up finishes, click selects.
    const door12 = keyButton('part-door', 12)
    dispatch(door12, 'pointerdown')
    dispatch(door12, 'pointerup')
    dispatch(door12, 'click')
    expect(controller.selectedKeys).toEqual([
      { targetKind: 'node', nodeId: 'part-door', frame: 12 },
    ])

    // Shift gesture on arm@24: pointerdown must not reset the set…
    const arm24 = keyButton('part-arm', 24)
    dispatch(arm24, 'pointerdown', { shiftKey: true })
    expect(controller.selectedKeys).toEqual([
      { targetKind: 'node', nodeId: 'part-door', frame: 12 },
    ])
    expect(controller.dragState).toBeNull()
    dispatch(arm24, 'pointerup', { shiftKey: true })
    // …and the shift-click toggles INTO the set (not straight back out).
    dispatch(arm24, 'click', { shiftKey: true })
    expect(controller.selectedKeys).toEqual([
      { targetKind: 'node', nodeId: 'part-door', frame: 12 },
      { targetKind: 'node', nodeId: 'part-arm', frame: 24 },
    ])

    // Same-path grouped move via the rendered Move keys button.
    act(() => {
      controller.setDraft('groupMoveDelta', '2')
    })
    rerender()
    const moveButton = host.querySelector<HTMLButtonElement>(
      'button[data-animation-move-selected-keys]',
    )
    if (moveButton === null) throw new Error('move-selected-keys button not rendered')
    dispatch(moveButton, 'click')
    expect(session.revision).toBe(1)
    const moved = session.document.clips[0]
    expect(moved.tracks[0].keys.map((k) => k.frame)).toEqual([0, 14, 24])
    expect(moved.tracks[1].keys.map((k) => k.frame)).toEqual([26, 60])
    expect(controller.selectedKeys.map((s) => s.frame)).toEqual([14, 26])

    // Plain click afterwards still resets to a single-key selection.
    const door0 = keyButton('part-door', 0)
    // The mounted tracks still project the pre-move clip; sync the
    // controller to the committed clip like the shell would.
    act(() => {
      controller.syncProps({
        ...props,
        document: session.document,
        activeClip: session.document.clips[0],
      })
    })
    rerender()
    void door0
    const door14 = host.querySelector<HTMLButtonElement>(
      'button[data-animation-key-node-id="part-door"][data-animation-key-frame="14"]',
    )
    if (door14 === null) throw new Error('moved key button not rendered after sync')
    dispatch(door14, 'pointerdown')
    dispatch(door14, 'pointerup')
    dispatch(door14, 'click')
    expect(controller.selectedKeys).toEqual([
      { targetKind: 'node', nodeId: 'part-door', frame: 14 },
    ])

    act(() => root.unmount())
  })
})
