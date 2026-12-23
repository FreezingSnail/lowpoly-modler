import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import WorkspaceToolRail, {
  WORKSPACE_TOOL_SHORTCUTS,
  type WorkspaceToolRailProps,
} from './WorkspaceToolRail'
import { createInitialWorkspaceState } from './workspaceState'

function renderRail(
  overrides: Partial<WorkspaceToolRailProps> = {},
): string {
  const props: WorkspaceToolRailProps = {
    workspace: createInitialWorkspaceState(),
    transformTool: 'move',
    animateTool: 'move',
    transformTools: [
      { id: 'move', label: 'Move' },
      { id: 'rotate', label: 'Rotate' },
      { id: 'resize', label: 'Resize' },
    ],
    snapEnabled: true,
    snapSettings: { distance: 0.25, angleDegrees: 15, scale: 0.1 },
    onChooseTransformTool: vi.fn(),
    onToggleSnap: vi.fn(),
    onCommitSnapSetting: vi.fn(),
    onRestoreSnapDefaults: vi.fn(),
    surfaceChannel: 'color',
    paintColor: '#e0533d',
    heightValue: 128,
    paintTool: 'pencil',
    paintBrushSize: 1,
    maxBrushSize: 16,
    currentTextureSize: { width: 256, height: 265 },
    textureSizePresets: [
      {
        id: 'standard',
        label: 'Standard · 256 × 265',
        width: 256,
        height: 265,
      },
    ],
    textureSizeDisabled: false,
    canMakePaintable: false,
    makePaintableLabel: 'Make faces paintable',
    onSurfaceChannelChange: vi.fn(),
    onPaintColorChange: vi.fn(),
    onHeightValueChange: vi.fn(),
    onPaintToolChange: vi.fn(),
    onPaintBrushSizeChange: vi.fn(),
    onMakePaintable: vi.fn(),
    onTextureSizeChange: vi.fn(),
    externalTexturePanelProps: {
      status: { state: 'idle' },
      pairing: null,
      targetLabel: null,
      targetSize: null,
      sharedParts: 0,
      lastApply: null,
      busy: false,
      onStart: vi.fn(),
      onCopyCode: vi.fn(),
      onDisconnect: vi.fn(),
    },
    presentationAntialias: true,
    presentationOutlines: false,
    presentationDisabled: false,
    backgroundControl: {
      selectValue: 'transparent',
      showCustomPicker: false,
      customHex: '#ffffff',
    },
    onToggleAntialias: vi.fn(),
    onToggleOutlines: vi.fn(),
    onBackgroundSelectChange: vi.fn(),
    onBackgroundColorChange: vi.fn(),
    ...overrides,
  }
  return renderToStaticMarkup(createElement(WorkspaceToolRail, props))
}

function section(markup: string, group: string): string {
  const marker = markup.indexOf(`data-tool-group="${group}"`)
  expect(marker).toBeGreaterThanOrEqual(0)
  const start = markup.lastIndexOf('<section', marker)
  expect(start).toBeGreaterThanOrEqual(0)
  const next = markup.indexOf('<section', marker + 1)
  return markup.slice(start, next < 0 ? markup.length : next)
}

describe('WorkspaceToolRail', () => {
  it('shows labeled Model transform tools while hiding Paint and Render groups', () => {
    const markup = renderRail()
    expect(markup).toContain('aria-label="Workspace tool rail"')
    expect(markup).toContain('data-tool-rail-workspace="model"')
    const transform = section(markup, 'transform')
    expect(transform).not.toContain(' hidden=""')
    expect(transform).toContain('aria-label="Transform tools"')
    expect(transform).toContain('Move (1)')
    expect(transform).toContain('Rotate (2)')
    expect(transform).toContain('Resize (3)')
    expect(transform).toContain('data-snap-toggle=""')
    expect(transform).toContain('data-snap-settings=""')
    expect(section(markup, 'paint')).toContain('hidden=""')
    expect(section(markup, 'render')).toContain('hidden=""')
    expect(WORKSPACE_TOOL_SHORTCUTS.map((entry) => entry.digit)).toEqual([
      '1',
      '2',
      '3',
    ])
  })

  it('shows Paint brushes, channel, texture size, external panel and hides other groups', () => {
    const markup = renderRail({
      workspace: { workspace: 'paint', modelSubmode: 'object', renderReturn: null },
      paintTool: 'line',
    })
    const paint = section(markup, 'paint')
    expect(paint).not.toContain('hidden=""')
    expect(paint).toContain('data-paint-channel-toggle=""')
    expect(paint).toContain('data-paint-tool="pencil"')
    expect(paint).toContain('data-paint-tool="line"')
    expect(paint).toContain('aria-pressed="true"')
    expect(paint).toContain('data-paint-tool="eyedropper"')
    expect(paint).toContain('aria-label="Brush size"')
    expect(paint).toContain('data-texture-size-select=""')
    expect(paint).toContain('aria-label="Project texture size"')
    expect(paint).toContain('data-external-texture-action="start"')
    expect(section(markup, 'transform')).toContain('hidden=""')
    expect(section(markup, 'render')).toContain('hidden=""')
    // X1: advanced external-texture link is tucked in a closed disclosure
    // (existing details pattern) while unlinked; heading is unambiguous.
    expect(paint).toContain('>Paint tools</h3>')
    expect(paint).toContain('data-external-texture-disclosure=""')
    expect(paint).toContain('Advanced: external texture link')
    expect(paint).not.toContain('data-external-texture-disclosure="" open=""')
    // X1: blocked actions explain why on their title/description instead of
    // being silent when disabled.
    expect(paint).toContain('Select solid faces first')
  })

  it('X1: disabled Suggest precision step names the next step and keeps its hint', () => {
    const markup = renderRail()
    const transform = section(markup, 'transform')
    expect(transform).toContain('>Transform tools</h3>')
    expect(transform).toContain('aria-describedby="snap-suggest-hint"')
    expect(transform).toContain('id="snap-suggest-hint"')
    expect(transform).toContain('Select a visible part or group first')
    expect(transform).toContain('[0.1 mm, 1 m]')
  })

  it('shows Render presentation controls and hides Model/Paint groups', () => {
    const markup = renderRail({
      workspace: { workspace: 'render', modelSubmode: 'object', renderReturn: 'paint' },
      presentationOutlines: true,
      backgroundControl: {
        selectValue: 'custom',
        showCustomPicker: true,
        customHex: '#102030',
      },
    })
    const render = section(markup, 'render')
    expect(render).not.toContain('hidden=""')
    expect(render).toContain('data-antialias-toggle=""')
    expect(render).toContain('data-outlines-toggle=""')
    expect(render).toContain('aria-pressed="true"')
    expect(render).toContain('data-background-select=""')
    expect(render).toContain('data-background-color=""')
    expect(render).toContain('value="#102030"')
    expect(section(markup, 'transform')).toContain('hidden=""')
    expect(section(markup, 'paint')).toContain('hidden=""')
  })

  it('X4: shows tool-specific snap step, explicit Off, and suggestion button', () => {
    const move = section(renderRail(), 'transform')
    expect(move).toContain('data-snap-active-step=""')
    expect(move).toContain('Move snap step: 0.25 m')
    expect(move).toContain('data-snap-suggest=""')
    expect(move).toContain('Snap Off stays Off')

    const rotate = section(
      renderRail({
        transformTool: 'rotate',
        snapSuggestionAvailable: true,
        onSuggestPrecisionStep: vi.fn(),
      }),
      'transform',
    )
    expect(rotate).toContain('Rotate snap step: 15°')
    expect(rotate).toContain('data-snap-step-key="angleDegrees"')
    expect(rotate).not.toContain('disabled=""')

    const off = section(renderRail({ snapEnabled: false }), 'transform')
    expect(off).toContain('Snap Off — select Snap to enable')

    const resize = section(
      renderRail({ transformTool: 'resize' }),
      'transform',
    )
    expect(resize).toContain('Resize snap step: 10%')
    // Minors: Move clamp disclosed, resize excluded from %-of-dimension claim,
    // union-bounds hint present.
    expect(move).toContain('[0.1 mm, 1 m]')
    expect(resize).toContain('flat 1% multiplier step')
    expect(resize).not.toContain('~1% of the smallest selected dimension')
    expect(move).toContain('union bounds (spread parts → coarser step)')
    // MOD-1 rail side: animate rotate wins over model move.
    const animateRotate = section(
      renderRail({
        workspace: { workspace: 'animate', modelSubmode: 'object', renderReturn: null },
        animateTool: 'rotate',
        transformTool: 'move',
      }),
      'transform',
    )
    expect(animateRotate).toContain('Rotate snap step: 15°')
  })

  it('shows Animate tools in the rail with timeline dock hints', () => {
    const markup = renderRail({
      workspace: { workspace: 'animate', modelSubmode: 'object', renderReturn: null },
      animateTool: 'rotate',
    })
    const transform = section(markup, 'transform')
    expect(transform).not.toContain('hidden=""')
    expect(transform).toContain('Animate tools apply to the selected rig node')
    expect(transform).toContain('lower timeline dock')
  })
})
