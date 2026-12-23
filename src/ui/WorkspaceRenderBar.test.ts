import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import WorkspaceRenderBar, {
  type WorkspaceRenderBarProps,
} from './WorkspaceRenderBar'
import type { LightingPanelProps } from './LightingPanel'
import { resolveLightingControlValues } from './lightingControls'

const lightingPanelProps: LightingPanelProps = {
  values: resolveLightingControlValues(undefined),
  ditheredLighting: true,
  grain: null,
  disabled: false,
  onPatch: vi.fn(),
}

function renderBar(overrides: Partial<WorkspaceRenderBarProps> = {}) {
  const props: WorkspaceRenderBarProps = {
    active: true,
    lightingPanelProps,
    cameraControls: createElement('button', { type: 'button' }, 'Camera control'),
    exporting: false,
    exportError: null,
    exportGlbButtonRef: { current: null },
    exportSpriteButtonRef: { current: null },
    exportGifButtonRef: { current: null },
    onOpenGlbExport: vi.fn(),
    onOpenTurntable: vi.fn(),
    onOpenGifExport: vi.fn(),
    ...overrides,
  }
  return renderToStaticMarkup(createElement(WorkspaceRenderBar, props))
}

describe('WorkspaceRenderBar', () => {
  it('hosts lighting, cameras, output/export and export formats only while active', () => {
    const active = renderBar()
    expect(active).toContain('data-workspace-render-bar=""')
    expect(active).toContain('data-workspace-render-active="true"')
    expect(active).not.toContain(' hidden=""')
    expect(active).toContain('aria-label="Render workspace controls"')
    expect(active).toContain('aria-label="Lighting controls"')
    expect(active).toContain('aria-label="Saved cameras"')
    expect(active).toContain('aria-label="Output and export"')
    expect(active).toContain('data-lighting-panel-toggle=""')
    expect(active).toContain('Camera control')
    expect(active).toContain('data-export-menu=""')
    for (const hook of [
      'data-project-export=""',
      'data-project-export-sprites=""',
      'data-project-export-gif=""',
      'aria-label="Export formats"',
    ]) {
      expect(active).toContain(hook)
    }
    expect(active.indexOf('data-project-export=""')).toBeLessThan(
      active.indexOf('data-project-export-sprites=""'),
    )

    const hidden = renderBar({ active: false })
    expect(hidden).toContain('hidden=""')
    expect(hidden).toContain('data-workspace-render-active="false"')
  })

  it('shows the X12 intended-output summary with return destination, read-only', () => {
    const summary = {
      format: 'gif' as const,
      label: 'GIF',
      fields: [],
      text: 'Camera: Hero · Clip: Walk Cycle',
      disabledReason: null,
      returnDestinationLabel: 'Animate',
      cameraLabel: 'Hero',
      gifPlan: null,
      glbClipIds: null,
    }
    const html = renderBar({ exportSummary: summary })
    expect(html).toContain('data-export-summary=""')
    expect(html).toContain('data-export-summary-format="gif"')
    expect(html).toContain('Camera: Hero · Clip: Walk Cycle')
    expect(html).toContain('data-export-summary-return=""')
    expect(html).toContain('Return to: Animate')
    expect(html).not.toContain('data-export-summary-disabled=""')

    const disabled = renderBar({
      exportSummary: { ...summary, disabledReason: 'This project has no animation clips.' },
    })
    expect(disabled).toContain('data-export-summary-disabled=""')
    expect(disabled).toContain('Unavailable: This project has no animation clips.')
    // No summary prop → no summary node (existing callers/tests unaffected).
    expect(renderBar()).not.toContain('data-export-summary=""')
  })

  it('surfaces export errors inline and disables GLB export while busy', () => {
    const busy = renderBar({ exporting: true, exportError: 'GLB export failed' })
    expect(busy).toMatch(/data-project-export=""[^>]*disabled=""/)
    expect(busy).toContain('data-export-error-inline=""')
    // Visual-only inline echo (X1): announcement happens once via the
    // single operation live region in WorkspaceStatusHints.
    expect(busy).not.toContain('role="alert"')
    expect(busy).toContain('GLB export failed')
  })
})
