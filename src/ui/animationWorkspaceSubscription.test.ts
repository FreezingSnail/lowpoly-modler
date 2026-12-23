// @vitest-environment jsdom
/**
 * F2 mounted subscription regression (real ReactDOM render + commit/render
 * counters). The "old shell" below replicates the pre-F2 App wiring (root
 * subscribes to the full snapshot); the "new shell" subscribes only to the
 * structural snapshot. 48 fractional advances in separate updates must
 * produce zero commits attributable solely to advances for the new shell
 * and its stable grid, while live leaves advance every tick.
 */
import { act, createElement, memo, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import type { AnimationClip } from '../editor/animationTypes'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { AnimationWorkspaceController } from './animationWorkspace'
import { AnimationTimelineDock, useAnimationTimelineController } from './AnimationTimeline'
import type { AnimationTimelineProps } from './animationTimelineTypes'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }

function loopClip(): AnimationClip {
  return {
    id: 'clip-open',
    name: 'Open',
    endFrame: 24,
    loop: true,
    tracks: [
      {
        nodeId: 'part-door',
        keys: [
          { frame: 0, position: { x: 1, y: 0, z: 0 }, rotation: IDENTITY },
          { frame: 12, position: { x: 5, y: 0, z: 0 }, rotation: IDENTITY },
          { frame: 24, position: { x: 5, y: 0, z: 0 }, rotation: IDENTITY },
        ],
      },
    ],
  }
}

function makeDocument(clipRecord: AnimationClip): ProjectDocument {
  const group = createGroup({ id: 'group-rig', name: 'Rig' })
  const part = createPart({
    id: 'part-door',
    name: 'Door',
    parentGroupId: group.id,
    transform: { ...createIdentityTransform(), position: { x: 1, y: 0, z: 0 } },
  })
  return createProject({ groups: [group], parts: [part], clips: [clipRecord] })
}

function mount(element: ReturnType<typeof createElement>) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(element)
  })
  return {
    container,
    unmount: () => act(() => root.unmount()),
  }
}

interface Harness {
  readonly workspace: AnimationWorkspaceController
  readonly counts: {
    oldShell: number
    newShell: number
    grid: number
    live: number
  }
  readonly container: HTMLElement
  readonly unmount: () => void
}

/**
 * Mirrors the App topology in miniature: an old full-subscription shell, a
 * new structural shell with a memoized stable grid, and a live leaf that
 * reads pose+frame+sequence from one full-snapshot publication.
 */
function mountHarness(clipRecord: AnimationClip): Harness {
  const workspace = new AnimationWorkspaceController()
  workspace.syncDocument(makeDocument(clipRecord), 1)
  workspace.setActive(true)
  workspace.setActiveClip(clipRecord.id)

  const counts = { oldShell: 0, newShell: 0, grid: 0, live: 0 }
  const stableRows = ['row-a', 'row-b']

  const Grid = memo(function Grid(props: { readonly rows: readonly string[] }) {
    counts.grid += 1
    return createElement(
      'div',
      { 'data-grid': '' },
      props.rows.map((row) => createElement('span', { key: row }, row)),
    )
  })

  function LiveLeaf() {
    const snapshot = useSyncExternalStore(
      workspace.subscribe,
      workspace.getSnapshot,
      workspace.getSnapshot,
    )
    counts.live += 1
    const poseX = snapshot.poseOverrides.get('part-door')?.position.x ?? -1
    return createElement(
      'output',
      { 'data-live': '' },
      `${snapshot.frame.toFixed(3)}:${snapshot.publishSequence}:${poseX.toFixed(3)}:${snapshot.playing}`,
    )
  }

  function OldShell() {
    const snapshot = useSyncExternalStore(
      workspace.subscribe,
      workspace.getSnapshot,
      workspace.getSnapshot,
    )
    counts.oldShell += 1
    return createElement('div', { 'data-old-shell': '' }, String(Math.round(snapshot.frame)))
  }

  function NewShell() {
    const structural = useSyncExternalStore(
      workspace.subscribeStructural,
      workspace.getStructuralSnapshot,
      workspace.getStructuralSnapshot,
    )
    counts.newShell += 1
    return createElement(
      'div',
      {
        'data-new-shell': '',
        'data-structural-frame': String(structural.frame),
        'data-structural-playing': String(structural.playing),
      },
      createElement(Grid, { rows: stableRows }),
      createElement(LiveLeaf),
    )
  }

  const { container, unmount } = mount(
    createElement('div', null, createElement(OldShell), createElement(NewShell)),
  )
  return { workspace, counts, container, unmount }
}

function advanceTicks(workspace: AnimationWorkspaceController, ticks: number): void {
  for (let tick = 0; tick < ticks; tick += 1) {
    act(() => {
      workspace.advance(1 / 48)
    })
  }
}

describe('F2 mounted subscriptions: 48 fractional advances', () => {
  it('structural shell + stable grid commit 0 times for advances alone; old shell commits per tick; live leaf progresses coherently', () => {
    const { workspace, counts, container, unmount } = mountHarness(loopClip())
    const liveText = () =>
      container.querySelector('[data-live]')?.textContent ?? ''

    act(() => {
      workspace.play()
    })
    const baseline = { ...counts }

    advanceTicks(workspace, 48)

    const oldDelta = counts.oldShell - baseline.oldShell
    const newDelta = counts.newShell - baseline.newShell
    const gridDelta = counts.grid - baseline.grid
    const liveDelta = counts.live - baseline.live
    // Evidence line for the F2 report (before/after commit counts).
    console.log(
      `[f2-commits] advances=48 oldShell=${oldDelta} newShell=${newDelta} grid=${gridDelta} live=${liveDelta}`,
    )
    expect(oldDelta).toBeGreaterThanOrEqual(48)
    expect(newDelta).toBe(0)
    expect(gridDelta).toBe(0)
    expect(liveDelta).toBeGreaterThanOrEqual(48)
    // 48 ticks * 0.5 frame = 24 frames on a 24-frame loop -> wrapped to 0,
    // pose back at the frame-0 key, still playing. Frame/sequence/pose in
    // the live leaf come from one publication.
    expect(liveText().startsWith('0.000:')).toBe(true)
    expect(liveText().endsWith(':1.000:true')).toBe(true)
    expect(workspace.getSnapshot().playing).toBe(true)
    unmount()
  })

  it('live pose interpolates from the same publication as the playhead mid-playback', () => {
    const { workspace, container, unmount } = mountHarness(loopClip())
    act(() => {
      workspace.play()
    })
    advanceTicks(workspace, 10) // 10 * 0.5 = frame 5
    const [frame, , poseX] =
      (container.querySelector('[data-live]')?.textContent ?? '').split(':')
    expect(Number(frame)).toBeCloseTo(5)
    // Keys: frame 0 -> x1, frame 12 -> x5, so frame 5 -> 1 + 5/12*4.
    expect(Number(poseX)).toBeCloseTo(1 + (5 / 12) * 4)
    unmount()
  })

  it('pause snaps structural state; set-key frame read fresh equals the displayed frame', () => {
    const { workspace, counts, container, unmount } = mountHarness(loopClip())
    act(() => {
      workspace.play()
    })
    advanceTicks(workspace, 15) // frame 7.5, displayed rounded = 8
    const beforePause = counts.newShell
    act(() => {
      workspace.pause()
    })
    expect(counts.newShell).toBe(beforePause + 1)
    const shell = container.querySelector('[data-new-shell]')
    expect(shell?.getAttribute('data-structural-frame')).toBe('8')
    expect(shell?.getAttribute('data-structural-playing')).toBe('false')
    // Event-time read used by App set-key handlers.
    expect(Math.round(workspace.getSnapshot().frame)).toBe(8)
    expect(Math.round(workspace.getStructuralSnapshot().frame)).toBe(8)
    unmount()
  })

  it('one-shot end publishes terminal structural state exactly once', () => {
    const clipRecord = { ...loopClip(), loop: false }
    const { workspace, counts, container, unmount } = mountHarness(clipRecord)
    act(() => {
      workspace.play()
    })
    const before = counts.newShell
    act(() => {
      workspace.advance(2)
    })
    expect(counts.newShell).toBe(before + 1)
    const shell = container.querySelector('[data-new-shell]')
    expect(shell?.getAttribute('data-structural-frame')).toBe('24')
    expect(shell?.getAttribute('data-structural-playing')).toBe('false')
    expect(
      container.querySelector('[data-live]')?.textContent ?? '',
    ).toContain(':false')
    unmount()
  })

  it('scrub, auto-key and document replacement are structural commits; GIF suspension commits nothing', () => {
    const { workspace, counts, unmount } = mountHarness(loopClip())
    let before = counts.newShell
    act(() => {
      workspace.setFrame(6)
    })
    expect(counts.newShell).toBe(before + 1)

    before = counts.newShell
    act(() => {
      workspace.setAutoKey(true)
    })
    expect(counts.newShell).toBe(before + 1)

    // GIF-open: App cancels its RAF, so no advance() calls happen. The
    // workspace keeps playing intent and structural identity.
    act(() => {
      workspace.play()
    })
    before = counts.newShell
    const structural = workspace.getStructuralSnapshot()
    expect(workspace.getStructuralSnapshot()).toBe(structural)
    expect(counts.newShell).toBe(before)
    advanceTicks(workspace, 4)
    expect(counts.newShell).toBe(before)
    expect(workspace.getStructuralSnapshot()).toBe(structural)

    // Undo/replacement boundary: a new committed document publishes change.
    before = counts.newShell
    act(() => {
      workspace.syncDocument(makeDocument(loopClip()), 2)
    })
    expect(counts.newShell).toBe(before + 1)
    unmount()
  })

  it('unmount detaches all subscriptions: later advances render nothing and do not throw', () => {
    const { workspace, counts, unmount } = mountHarness(loopClip())
    act(() => {
      workspace.play()
    })
    unmount()
    const frozen = { ...counts }
    expect(() => advanceTicks(workspace, 8)).not.toThrow()
    expect(counts).toEqual(frozen)
  })
})

describe('F2 timeline leaves over a structural shell', () => {
  it('transport input, playhead and panel data-animation-frame follow live advances without shell commits', () => {
    const clipRecord = loopClip()
    const document = makeDocument(clipRecord)
    const workspace = new AnimationWorkspaceController()
    workspace.syncDocument(document, 1)
    workspace.setActive(true)
    workspace.setActiveClip(clipRecord.id)

    let shellRenders = 0
    function Harness() {
      const structural = useSyncExternalStore(
        workspace.subscribeStructural,
        workspace.getStructuralSnapshot,
        workspace.getStructuralSnapshot,
      )
      shellRenders += 1
      const props: AnimationTimelineProps = {
        document,
        activeClip: clipRecord,
        selectedNodeId: 'part-door',
        selectedNodeName: 'Door',
        selectedNodeEditable: true,
        selectedScale: null,
        animationWorkspace: workspace,
        frame: structural.frame,
        playing: structural.playing,
        staged: structural.stagedNodeIds.length > 0,
        autoKey: structural.autoKey,
        onToggleAutoKey: vi.fn(),
        onCreateClip: vi.fn(),
        onRenameClip: vi.fn(),
        onDeleteClip: vi.fn(),
        onSelectClip: vi.fn(),
        onSelectNode: vi.fn(),
        onScrub: (frame) => workspace.setFrame(frame),
        onTogglePlay: () => workspace.togglePlay(),
        onToggleLoop: vi.fn(),
        onCloseLoop: vi.fn(),
        vertexSnapEnabled: false,
        onToggleVertexSnap: vi.fn(),
        onSetLength: vi.fn(),
        onSetKey: vi.fn(),
        onMoveKey: vi.fn(),
        onDeleteKey: vi.fn(),
      }
      const controller = useAnimationTimelineController(props)
      return createElement(AnimationTimelineDock, { controller })
    }

    const { container, unmount } = mount(createElement(Harness))
    const frameInput = () =>
      container.querySelector<HTMLInputElement>('[data-animation-frame-input]')
    const playhead = () =>
      container.querySelector<HTMLElement>('[data-animation-playhead]')
    const keyButton = () =>
      container.querySelector('[data-animation-key-frame]')
    const panel = () => container.querySelector('[data-animation-timeline]')

    act(() => {
      workspace.play()
    })
    const rendersAfterPlay = shellRenders
    const keyBefore = keyButton()
    advanceTicks(workspace, 20) // frame 10 of 24

    expect(shellRenders).toBe(rendersAfterPlay)
    expect(frameInput()?.value).toBe('10')
    expect(parseFloat(playhead()?.style.left ?? '')).toBeCloseTo((10 / 24) * 100)
    expect(panel()?.getAttribute('data-animation-frame')).toBe('10')
    // Stable grid DOM is untouched by fractional advances.
    expect(keyButton()).toBe(keyBefore)

    act(() => {
      workspace.pause()
    })
    expect(shellRenders).toBeGreaterThan(rendersAfterPlay)
    expect(frameInput()?.value).toBe('10')
    expect(panel()?.getAttribute('data-animation-frame')).toBe('10')
    unmount()
  })
})
