import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { AnimationClip, PoseKey } from '../editor/animationTypes'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import {
  AnimationTimelineDock,
  AnimationTimelineInspector,
  AnimationTimelineTransport,
  AnimationTimelineTracks,
  AnimationTimelineController,
  animationTimelineLaneWidth,
  ANIMATION_TIMELINE_MAX_LANE_WIDTH,
  type AnimationTimelineProps,
} from './AnimationTimeline'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (relative: string): string =>
  readFileSync(path.join(root, relative), 'utf8')
const app = read('src/App.tsx')
const css = read('src/App.css')
const sidebarTabsSource = read('src/ui/sidebarTabs.ts')

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }

function key(frame: number, x: number): PoseKey {
  return {
    frame,
    position: { x, y: 0, z: 0 },
    rotation: { ...IDENTITY },
  }
}

function fixture(endFrame = 24): {
  document: ProjectDocument
  clip: AnimationClip
} {
  const group = createGroup({ id: 'group-rig', name: 'Rig' })
  const part = createPart({
    id: 'part-door',
    name: 'Door',
    parentGroupId: group.id,
    transform: {
      ...createIdentityTransform(),
      position: { x: 1, y: 0, z: 0 },
    },
  })
  const other = createPart({ id: 'part-lamp', name: 'Lamp' })
  const clip: AnimationClip = {
    id: 'clip-walk',
    name: 'Walk',
    endFrame,
    loop: false,
    markers: [{ id: 'marker-beat', name: 'Beat', frame: 6 }],
    cameraCuts: [{ frame: 0, cameraId: 'camera-wide' }],
    tracks: [{ nodeId: 'part-door', keys: [key(0, 1), key(endFrame, 4)] }],
  }
  const document: ProjectDocument = {
    ...createProject({
      groups: [group],
      parts: [part, other],
      clips: [clip],
    }),
    cameras: [
      {
        id: 'camera-wide',
        name: 'Wide',
        position: { x: 0, y: 2, z: 10 },
        target: { x: 0, y: 0, z: 0 },
        projection: 'perspective',
        fovDegrees: 45,
      },
    ],
    textures: [
      {
        id: 'tex-paint',
        ownerPartId: 'part-door',
        width: 2,
        height: 2,
        pixels: new Uint8Array(16),
      },
    ],
  }
  return { document, clip }
}

function timelineProps(
  document: ProjectDocument,
  clip: AnimationClip,
  overrides: Partial<AnimationTimelineProps> = {},
): AnimationTimelineProps {
  return {
    document,
    activeClip: clip,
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
    applyTextureEdit: vi.fn() as never,
    geometryReview: createElement('div', {
      'data-test-geometry-review': '',
    }),
    onEditMarker: vi.fn(),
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
    selectedCameraId: 'camera-wide',
    selectedCameraName: 'Wide',
    selectedCameraLocked: false,
    onSelectCamera: vi.fn(),
    onSetCameraKey: vi.fn(),
    onMoveCameraKey: vi.fn(),
    onDeleteCameraKey: vi.fn(),
    onInsertCameraCut: vi.fn(),
    onRetimeCameraCut: vi.fn(),
    onRemoveCameraCut: vi.fn(),
    onApplyCameraPreset: vi.fn() as never,
    onApplyCameraFollow: vi.fn() as never,
    onApplyCameraFlythrough: vi.fn() as never,
    ...overrides,
  }
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1
}

describe('Animate dock integration (vxdf.5)', () => {
  it('owns one timeline controller in App and keeps surfaces mounted in the shell slots', () => {
    expect(occurrences(app, 'useAnimationTimelineController(')).toBe(1)
    expect(occurrences(app, 'new AnimationWorkspaceController')).toBe(1)
    expect(app).not.toContain('new AnimationTimelineController')
    expect(app).not.toContain('data-sidebar-panel="animation"')
    expect(app).not.toContain('sidebar-panel-animation')
    expect(app).not.toMatch(/<AnimationTimeline\s/)
    expect(app).toContain('<AnimationTimelineDock')
    expect(app).toContain('<AnimationTimelineInspector')
    expect(occurrences(app, 'controller={animationTimelineController}')).toBe(2)

    // Dock control and mounting: hidden wrapper keeps mounts across workspace
    // switches; the shell masks the dock collapsed outside Animate.
    expect(app).toContain('data-animation-dock=""')
    expect(app).toContain('hidden={!animationDockActive}')
    expect(app).toContain('data-workspace-panel-toggle="dock"')
    expect(app).toContain('effectiveWorkspacePanelState')
    expect(app).toContain('panelState={effectiveWorkspacePanelState}')
    expect(app).toContain('onPanelStateChange={handleWorkspacePanelStateChange}')

    // Rig, key/camera/texture/marker/geometry/camera-motion inspector and
    // motion review stay beside the viewport in the Animate layer.
    expect(app).toContain('data-animation-workspace-body=""')
    expect(app).toContain('data-animation-inspector=""')
    expect(app).toContain('<AnimationRigPanel')
    expect(app).toContain('data-motion-review=""')
    expect(app).toContain('geometryReview: activeClip && <GeometryReview')
    expect(app).toContain('onApplyCameraFollow')
    expect(app).toContain('onApplyCameraFlythrough')

    // Legacy Animation sidebar entry removed while Agent and Bridge remain.
    expect(sidebarTabsSource).not.toContain("'animation'")
    expect(app).toContain('data-sidebar-panel="parts"')
    expect(app).toContain('data-sidebar-panel="agent"')
    expect(app).toContain('<BridgePanel')
  })

  it('renders pinned transport above the track editor in the dock surface only', () => {
    const { document, clip } = fixture(240)
    const controller = new AnimationTimelineController(
      timelineProps(document, clip),
    )
    const markup = renderToStaticMarkup(
      createElement(AnimationTimelineDock, { controller }),
    )
    expect(markup).toContain('data-animation-timeline=""')
    expect(markup).toContain('data-animation-dock-transport=""')
    expect(markup).toContain('data-animation-dock-tracks=""')
    expect(markup.indexOf('data-animation-dock-transport=""')).toBeLessThan(
      markup.indexOf('data-animation-dock-tracks=""'),
    )
    expect(markup).toContain('--timeline-lane-width:2880px')
    expect(markup).toContain('data-animation-play=""')
    expect(markup).toContain('data-animation-auto-key=""')
    expect(markup).toContain('data-animation-frame-input=""')
    expect(markup).toContain('data-animation-scrub=""')
    expect(markup).toContain('data-animation-rows=""')
    expect(markup).toContain('data-active-clip-id="clip-walk"')

    // Key actions and secondary panels live in the inspector surface, not
    // duplicated inside the dock.
    expect(markup).not.toContain('data-animation-set-key=""')
    expect(markup).not.toContain('data-animation-markers=""')
    expect(markup).not.toContain('data-animation-cut-lane=""')
    expect(markup).not.toContain('data-camera-preset-panel=""')
  })

  it('composes dock and inspector controls exactly once with reachable secondary panels', () => {
    const { document, clip } = fixture(240)
    const controller = new AnimationTimelineController(
      timelineProps(document, clip),
    )
    const markup = renderToStaticMarkup(
      createElement(
        'div',
        null,
        createElement(AnimationTimelineDock, { controller }),
        createElement(AnimationTimelineInspector, { controller }),
      ),
    )
    for (const marker of [
      'data-animation-play=""',
      'data-animation-scrub=""',
      'data-animation-rows=""',
      'data-animation-set-key=""',
      'data-animation-cut-lane=""',
      'data-animation-markers=""',
      'data-test-geometry-review=""',
      'data-camera-preset-panel=""',
      'data-camera-follow-panel=""',
      'data-camera-flythrough-panel=""',
    ]) {
      expect(occurrences(markup, marker), marker).toBe(1)
    }
    expect(occurrences(markup, 'Texture changes')).toBe(1)
    expect(markup).toContain('data-animation-hint=""')
  })

  it('caps long-clip lane width and keeps plain surfaces reusable', () => {
    expect(animationTimelineLaneWidth(24)).toBe(288)
    expect(animationTimelineLaneWidth(240)).toBe(2880)
    expect(animationTimelineLaneWidth(10000)).toBe(
      ANIMATION_TIMELINE_MAX_LANE_WIDTH,
    )
    expect(animationTimelineLaneWidth(0)).toBe(0)
    expect(animationTimelineLaneWidth(Number.NaN)).toBe(0)

    const { document, clip } = fixture(24)
    const controller = new AnimationTimelineController(
      timelineProps(document, clip),
    )
    const transport = renderToStaticMarkup(
      createElement(AnimationTimelineTransport, { controller }),
    )
    const tracks = renderToStaticMarkup(
      createElement(AnimationTimelineTracks, { controller }),
    )
    expect(transport).not.toContain('data-animation-rows=""')
    expect(tracks).not.toContain('data-animation-play=""')
  })

  it('keeps clip name, selected key and drafts when a part is selected or the dock collapses', () => {
    const { document, clip } = fixture(24)
    const baseProps = timelineProps(document, clip)
    const controller = new AnimationTimelineController(baseProps)
    controller.setDraft('clipNameDraft', 'Half entered name')
    controller.selectKey('node', 'part-door', 0)
    controller.setDraft('moveTarget', '12')
    expect(controller.selectedKey).toEqual({
      targetKind: 'node',
      nodeId: 'part-door',
      frame: 0,
    })

    // Selecting another part and resizing/collapsing the dock refresh props;
    // the same controller keeps the half-entered clip name/key draft.
    controller.syncProps({
      ...baseProps,
      selectedNodeId: 'part-lamp',
      selectedNodeName: 'Lamp',
      selectedNodeEditable: true,
      frame: 6,
      activeClip: { ...clip },
    })
    expect(controller.clipNameDraft).toBe('Half entered name')
    expect(controller.moveTarget).toBe('12')
    expect(controller.selectedKey?.frame).toBe(0)

    // Dock surface unmounted (collapsed) and inspector remounted: drafts live
    // on the shared controller, not in surface-local state.
    const inspector = renderToStaticMarkup(
      createElement(AnimationTimelineInspector, { controller }),
    )
    expect(inspector).toContain('data-animation-selected-key=""')
    expect(inspector).toContain('value="12"')
    const dock = renderToStaticMarkup(
      createElement(AnimationTimelineDock, { controller }),
    )
    expect(dock).toContain('value="Half entered name"')
  })

  it('pins transport/scrub/key actions and aligns sticky labels with scrollable lanes', () => {
    expect(css).toMatch(
      /\.timeline-dock-panel\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column/s,
    )
    expect(css).toMatch(
      /\.timeline-dock-tracks \.timeline-scroll\s*\{[^}]*overflow:\s*auto/s,
    )
    expect(css).toMatch(
      /\.timeline-dock-tracks \.timeline-frame-range\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0/s,
    )
    expect(css).toMatch(
      /\.timeline-dock-tracks \.timeline-grid\s*\{[^}]*min-width:\s*calc\([^}]*--timeline-lane-width/s,
    )
    expect(css).toMatch(
      /\.timeline-dock-tracks \.timeline-row-label,\s*\.timeline-dock-tracks \.timeline-row-spacer\s*\{[^}]*position:\s*sticky;[^}]*left:\s*0/s,
    )
    expect(css).toMatch(
      /\.animation-inspector-panel \.timeline-key-actions\s*\{[^}]*position:\s*sticky/s,
    )
    expect(css).toMatch(
      /\.workspace-shell--editor \.workspace-shell__dock\s*\{[^}]*overflow:\s*hidden/s,
    )

    // vxdf.9 guard wrappers stay layout-transparent: inspector keeps grid
    // gap and dock panel fills the wrapper's bounded height.
    expect(css).toMatch(
      /\.animation-inspector-panel > \[data-animation-edit-guard\]\s*\{[^}]*display:\s*grid;[^}]*gap:\s*8px/s,
    )
    expect(css).toMatch(
      /\.animation-timeline-dock > \[data-animation-edit-guard\]\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*height:\s*100%;[^}]*min-height:\s*0/s,
    )
    expect(css).toMatch(
      /\.animation-timeline-dock > \[data-animation-edit-guard\] > \.timeline-dock-panel\s*\{[^}]*flex:\s*1 1 auto;[^}]*min-height:\s*0/s,
    )
  })
})
