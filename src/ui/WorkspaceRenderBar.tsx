/**
 * Render workspace command bar (vxdf.4).
 *
 * Mounted persistently inside the header but hidden outside Render so
 * disclosure state and drafts survive workspace switches. Hosts the migrated
 * lighting controls (LightingPanel), saved-camera management/capture/pilot
 * (WorkspaceCameraManager) and export formats disclosure. Output monitor
 * remains the existing viewport overlay; presentation controls live in the
 * Render tool rail.
 */

import type { ReactNode, RefObject } from 'react'
import LightingPanel, { type LightingPanelProps } from './LightingPanel'
import type { ExportSummary } from './exportSummary'

export interface WorkspaceRenderBarProps {
  readonly active: boolean
  readonly lightingPanelProps: LightingPanelProps
  readonly cameraControls: ReactNode
  readonly exporting: boolean
  readonly exportError: string | null
  readonly exportGlbButtonRef: RefObject<HTMLButtonElement | null>
  readonly exportSpriteButtonRef: RefObject<HTMLButtonElement | null>
  readonly exportGifButtonRef: RefObject<HTMLButtonElement | null>
  readonly onOpenGlbExport: () => void
  readonly onOpenTurntable: () => void
  readonly onOpenGifExport: () => void
  /**
   * X12 trial: read-only intended-output summary (see exportSummary.ts).
   * Render-bar summary previews GIF (camera/range-sensitive format); other
   * exporters resolve inside their dialogs (GLB resolver retained/tested
   * for future format selection). Omitted renders nothing; rendering it
   * never changes frame/camera state.
   */
  readonly exportSummary?: ExportSummary | null
}

export default function WorkspaceRenderBar({
  active,
  lightingPanelProps,
  cameraControls,
  exporting,
  exportError,
  exportGlbButtonRef,
  exportSpriteButtonRef,
  exportGifButtonRef,
  onOpenGlbExport,
  onOpenTurntable,
  onOpenGifExport,
  exportSummary,
}: WorkspaceRenderBarProps) {
  return (
    <div
      className="workspace-render-bar toolbar-group"
      role="region"
      aria-label="Render workspace controls"
      data-workspace-render-bar=""
      data-workspace-render-active={active ? 'true' : 'false'}
      hidden={!active}
    >
      <span className="workspace-render-bar__label" aria-hidden="true">
        Render
      </span>

      <div
        className="toolbar-group workspace-render-bar__lighting"
        role="group"
        aria-label="Lighting controls"
      >
        <LightingPanel {...lightingPanelProps} />
      </div>

      <div
        className="toolbar-group workspace-render-bar__cameras"
        role="group"
        aria-label="Saved cameras"
      >
        {cameraControls}
      </div>

      <div
        className="toolbar-group workspace-render-bar__output"
        role="group"
        aria-label="Output and export"
      >
        <details
          className="toolbar-disclosure toolbar-disclosure--export"
          data-export-menu=""
        >
          <summary
            className="toolbar-disclosure-summary"
            data-export-menu-toggle=""
            aria-label="Export formats"
            title="Export formats"
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                const details = event.currentTarget.closest('details')
                if (details !== null) {
                  details.open = !details.open
                }
              }
            }}
          >
            Export
          </summary>
          <div
            className="toolbar-disclosure-panel toolbar-disclosure-panel--left"
            role="group"
            aria-label="Export formats"
          >
            <button
              ref={exportGlbButtonRef}
              type="button"
              data-project-export=""
              aria-haspopup="dialog"
              title="Choose Model + Animations, Model Only, or an Animation Library"
              onClick={onOpenGlbExport}
              disabled={exporting}
            >
              Export GLB
            </button>
            <button
              ref={exportSpriteButtonRef}
              type="button"
              data-project-export-sprites=""
              aria-haspopup="dialog"
              title="Render a transparent turntable sprite sheet"
              onClick={onOpenTurntable}
            >
              Export Sprite Sheet
            </button>
            <button
              ref={exportGifButtonRef}
              type="button"
              data-project-export-gif=""
              aria-haspopup="dialog"
              title="Export the active animation clip as an animated GIF"
              onClick={onOpenGifExport}
            >
              Export GIF
            </button>
          </div>
        </details>
      </div>

      {exportSummary !== undefined && exportSummary !== null && (
        <span
          className="workspace-render-bar__export-summary"
          data-export-summary=""
          data-export-summary-format={exportSummary.format}
          title={exportSummary.text}
        >
          {exportSummary.label}: {exportSummary.text}
          {exportSummary.disabledReason !== null && (
            <span data-export-summary-disabled="">
              {' '}
              · Unavailable: {exportSummary.disabledReason}
            </span>
          )}
          {exportSummary.returnDestinationLabel !== null && (
            <span data-export-summary-return="">
              {' '}
              · Return to: {exportSummary.returnDestinationLabel}
            </span>
          )}
        </span>
      )}

      {exportError !== null && (
        <span
          className="toolbar-operation-error"
          data-export-error-inline=""
        >
          {exportError}
        </span>
      )}
    </div>
  )
}
