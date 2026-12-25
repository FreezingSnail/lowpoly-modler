// @vitest-environment jsdom
/**
 * 1.3.1: inspector property-lane key diamond + curve. Reuses
 * `propertyLaneInspectorView`/`scalarCurveDisplayPoints` from
 * `animationTimelineRows`, so the inspector polyline and diamond scrub agree
 * with the evaluated scalar curve (including cubic/hold layer lanes).
 */
import { act, createElement } from 'react'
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
import AnimationTimelineInspector from './AnimationTimelineInspector'
import { AnimationTimelineController } from './animationTimelineController'
import {
  propertyLaneInspectorView,
  propertyLaneCurveDisplayPoints,
} from './animationTimelineRows'
import type { AnimationTimelineProps } from './animationTimelineTypes'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function fixture(): {
  readonly document: ProjectDocument
  readonly clip: AnimationClip
  readonly onScrub: ReturnType<typeof vi.fn>
  readonly controller: AnimationTimelineController
} {
  const group = createGroup({ id: 'grp-rig', name: 'Rig' })
  const part = createPart({
    id: 'part-lens',
    name: 'Lens',
    parentGroupId: group.id,
    transform: createIdentityTransform(),
  })
  const clip: AnimationClip = {
    id: 'clip-inspector-property',
    name: 'Property',
    endFrame: 24,
    loop: false,
    tracks: [],
    propertyTracks: [
      {
        targetKind: 'node',
        targetId: 'grp-rig',
        property: 'visible',
        keys: [{ frame: 0, value: true }, { frame: 12, value: false }],
      },
      {
        targetKind: 'material',
        targetId: 'mat-glow',
        property: 'emissiveStrength',
        keys: [
          { frame: 0, value: 0, easing: 'eased' },
          { frame: 12, value: 4 },
          { frame: 24, value: 8 },
        ],
      },
    ],
    layers: [
      {
        id: 'layer-curve',
        name: 'Curve layer',
        mode: 'override',
        weight: 1,
        muted: false,
        tracks: [],
        propertyTracks: [
          {
            targetKind: 'material',
            targetId: 'mat-glow',
            property: 'emissiveStrength',
            keys: [
              { frame: 0, value: 0, easing: 'cubic', outHandle: { frame: 4, value: 3 } },
              { frame: 12, value: 4, easing: 'hold', inHandle: { frame: 8, value: 3 } },
              { frame: 24, value: 8 },
            ],
          },
        ],
      },
    ],
  }
  const document = createProject({
    groups: [group],
    parts: [part],
    materials: [{ id: 'mat-glow', name: 'Glow', color: [40, 30, 20, 255], emissiveStrength: 0 }],
    clips: [clip],
  })
  const onScrub = vi.fn()
  const props: AnimationTimelineProps = {
    document,
    activeClip: clip,
    selectedNodeId: 'grp-rig',
    selectedNodeName: 'Rig',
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
    onScrub,
    onTogglePlay: vi.fn(),
    onToggleLoop: vi.fn(),
    onCloseLoop: vi.fn(),
    vertexSnapEnabled: false,
    onToggleVertexSnap: vi.fn(),
    onSetLength: vi.fn(),
    onSetKey: vi.fn(),
    onMoveKey: vi.fn(),
    onDeleteKey: vi.fn(),
  }
  return { document, clip, onScrub, controller: new AnimationTimelineController(props) }
}

function mount(controller: AnimationTimelineController) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(createElement(AnimationTimelineInspector, { controller }))
  })
  return {
    container,
    unmount: () => act(() => root.unmount()),
  }
}

function click(element: Element): void {
  act(() => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  })
}

function changeSelect(element: HTMLSelectElement, value: string): void {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
    setter?.call(element, value)
    element.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

describe('AnimationTimelineInspector property lane diamonds + curve (1.3.1)', () => {
  it('shows the selected node property lane with diamonds and its scalar display curve', () => {
    const { controller, clip } = fixture()
    const view = propertyLaneInspectorView(clip, controller.rows, {
      selectedNodeId: 'grp-rig',
    })
    expect(view?.name).toBe('Rig · visible')
    // Stepped visibility lane carries diamonds only.
    expect(view?.curvePoints).toEqual([])
    const { container, unmount } = mount(controller)
    const section = container.querySelector('[data-animation-property-inspector=""]')
    expect(section).not.toBeNull()
    expect(section?.textContent).toContain('Rig · visible')
    const keys = [...section!.querySelectorAll('[data-animation-inspector-property-key=""]')]
    expect(keys.map((key) => key.getAttribute('data-animation-property-key-frame'))).toEqual(['0', '12'])
    expect(section!.querySelector('[data-animation-property-inspector-curve]')).toBeNull()
    unmount()
  })

  it('renders scalarCurveDisplayPoints polyline for a cubic/hold layer lane and scrubs from diamond clicks', () => {
    const { controller, clip, onScrub } = fixture()
    const layerLane = clip.layers![0].propertyTracks![0]
    const expected = propertyLaneCurveDisplayPoints(layerLane, clip.endFrame)
    // scalarCurveDisplayPoints emits one point per key + clip end, evaluating
    // cubic/hold easing at those frames (never a flat key-to-key line).
    expect(expected.map((point) => point.frame)).toEqual([0, 12, 24])
    expect(expected[0].value01).toBe(0)
    expect(expected[2].value01).toBeGreaterThan(expected[1].value01)
    const { container, unmount } = mount(controller)
    const laneSelect = container.querySelector<HTMLSelectElement>(
      '[data-animation-property-inspector-select=""]',
    )!
    const layerOption = [...laneSelect.options].find((option) =>
      option.textContent?.includes('layer-curve'),
    )!
    changeSelect(laneSelect, layerOption.value)

    const svg = container.querySelector('[data-animation-property-inspector-curve=""]')
    const polyline = svg?.querySelector('polyline')
    expect(polyline?.getAttribute('points')).toBe(
      expected
        .map((point) => `${(point.frame / clip.endFrame) * 100},${100 - point.value01 * 100}`)
        .join(' '),
    )
    const keys = [...container.querySelectorAll('[data-animation-inspector-property-key=""]')]
    expect(keys.map((key) => key.getAttribute('data-animation-property-key-frame'))).toEqual([
      '0', '12', '24',
    ])
    click(keys[2])
    expect(onScrub).toHaveBeenCalledWith(24)
    unmount()
  })

  it('emits no property inspector for legacy clips with no property lanes', () => {
    const { document, controller } = fixture()
    const legacyClip: AnimationClip = {
      id: 'clip-legacy',
      name: 'Legacy',
      endFrame: 24,
      loop: false,
      tracks: [{ nodeId: 'part-lens', keys: [] }],
    }
    const legacy = createProject({ ...document, clips: [legacyClip] })
    const props: AnimationTimelineProps = {
      ...controller.timelineProps,
      document: legacy,
      activeClip: legacyClip,
    }
    const legacyController = new AnimationTimelineController(props)
    const { container, unmount } = mount(legacyController)
    expect(container.querySelector('[data-animation-property-inspector=""]')).toBeNull()
    unmount()
  })
})
