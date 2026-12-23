/**
 * Labeled left tool rail (vxdf.4).
 *
 * Groups live per workspace so every command has one visible home while the
 * rail stays resizable and collapsible through WorkspaceShell:
 *  - Model / Animate: transform tools (1–3), Snap and snap settings.
 *  - Paint: brushes, channels, brush size, texture size and external texture
 *    link (the TextureCanvas keeps UVs and materials; NormalBakePanel lives
 *    in the inspector).
 *  - Render: presentation view controls (antialias, outlines, background).
 *
 * Groups stay mounted and use `hidden` so transient drafts (snap inputs,
 * brush/external-link state) survive allowed workspace switches.
 */

import type { ChangeEvent, ComponentProps } from 'react'
import type { AnimateTool } from '../viewport/animateTool'
import type { PaintTool, TransformTool } from '../viewport/Viewport'
import type { PaintSurfaceChannel } from '../paint/heightMap'
import {
  resolveActiveSnapTool,
  toolSnapStep,
  type SnapSettingKey,
  type SnapSettings,
} from '../viewport/snapSettings'
import {
  workspaceEditorMode,
  type WorkspaceState,
} from './workspaceState'
import ExternalTexturePanel from './ExternalTexturePanel'
import SnapSettingsPanel from './SnapSettingsPanel'

export interface WorkspaceToolRailProps {
  readonly workspace: WorkspaceState
  readonly transformTool: TransformTool
  readonly animateTool: AnimateTool
  readonly transformTools: ReadonlyArray<{
    readonly id: TransformTool
    readonly label: string
  }>
  readonly snapEnabled: boolean
  readonly snapSettings: SnapSettings
  readonly onChooseTransformTool: (tool: TransformTool) => void
  readonly onToggleSnap: () => void
  readonly onCommitSnapSetting: (key: SnapSettingKey, value: number) => void
  readonly onRestoreSnapDefaults: () => void
  /** X4 trial: explicit-request precision suggestion from selection bounds. */
  readonly onSuggestPrecisionStep?: () => void
  readonly snapSuggestionAvailable?: boolean

  readonly surfaceChannel: PaintSurfaceChannel
  readonly paintColor: string
  readonly heightValue: number
  readonly paintTool: PaintTool
  readonly paintBrushSize: number
  readonly maxBrushSize: number
  readonly currentTextureSize: { readonly width: number; readonly height: number }
  readonly textureSizePresets: ReadonlyArray<{
    readonly id: string
    readonly label: string
    readonly width: number
    readonly height: number
  }>
  readonly textureSizeDisabled: boolean
  readonly canMakePaintable: boolean
  readonly makePaintableLabel: string
  readonly onSurfaceChannelChange: (channel: PaintSurfaceChannel) => void
  readonly onPaintColorChange: (color: string) => void
  readonly onHeightValueChange: (value: number) => void
  readonly onPaintToolChange: (tool: PaintTool) => void
  readonly onPaintBrushSizeChange: (size: number) => void
  readonly onMakePaintable: () => void
  readonly onTextureSizeChange: (event: ChangeEvent<HTMLSelectElement>) => void
  readonly externalTexturePanelProps: ComponentProps<typeof ExternalTexturePanel>

  readonly presentationAntialias: boolean
  readonly presentationOutlines: boolean
  readonly presentationDisabled: boolean
  readonly backgroundControl: {
    readonly selectValue: string
    readonly showCustomPicker: boolean
    readonly customHex: string
  }
  readonly onToggleAntialias: () => void
  readonly onToggleOutlines: () => void
  readonly onBackgroundSelectChange: (value: string) => void
  readonly onBackgroundColorChange: (value: string) => void
}

export const WORKSPACE_TOOL_SHORTCUTS: ReadonlyArray<{
  readonly tool: TransformTool
  readonly digit: '1' | '2' | '3'
}> = [
  { tool: 'move', digit: '1' },
  { tool: 'rotate', digit: '2' },
  { tool: 'resize', digit: '3' },
]

export default function WorkspaceToolRail({
  workspace,
  transformTool,
  animateTool,
  transformTools,
  snapEnabled,
  snapSettings,
  onChooseTransformTool,
  onToggleSnap,
  onCommitSnapSetting,
  onRestoreSnapDefaults,
  onSuggestPrecisionStep,
  snapSuggestionAvailable = false,
  surfaceChannel,
  paintColor,
  heightValue,
  paintTool,
  paintBrushSize,
  maxBrushSize,
  currentTextureSize,
  textureSizePresets,
  textureSizeDisabled,
  canMakePaintable,
  makePaintableLabel,
  onSurfaceChannelChange,
  onPaintColorChange,
  onHeightValueChange,
  onPaintToolChange,
  onPaintBrushSizeChange,
  onMakePaintable,
  onTextureSizeChange,
  externalTexturePanelProps,
  presentationAntialias,
  presentationOutlines,
  presentationDisabled,
  backgroundControl,
  onToggleAntialias,
  onToggleOutlines,
  onBackgroundSelectChange,
  onBackgroundColorChange,
}: WorkspaceToolRailProps) {
  const editorMode = workspaceEditorMode(workspace)
  const activeSnapTool = resolveActiveSnapTool(
    editorMode,
    animateTool,
    transformTool,
  )
  const activeSnapStep = toolSnapStep(snapEnabled, snapSettings, activeSnapTool)
  const activeSnapToolLabel =
    activeSnapTool === 'rotate'
      ? 'Rotate'
      : activeSnapTool === 'resize'
        ? 'Resize'
        : 'Move'
  const suggestTitle =
    activeSnapTool === 'resize'
      ? 'Set the Resize step to a flat 1% multiplier step (independent of target size). Settings only: no document edit, no undo entry, and Snap Off stays Off.'
      : activeSnapTool === 'rotate'
        ? "Set the Rotate step from the selected target's bounds (arc ≈1% of its smallest dimension at its radius; effective range 0.5°–0.573°). Settings only: no document edit, no undo entry, and Snap Off stays Off."
        : "Set the Move step to ~1% of the smallest selected dimension, clamped to [0.1 mm, 1 m]. Settings only: no document edit, no undo entry, and Snap Off stays Off."
  const showTransform =
    workspace.workspace === 'model' || workspace.workspace === 'animate'
  const showPaint = workspace.workspace === 'paint'
  const showRender = workspace.workspace === 'render'

  return (
    <nav
      className="workspace-tool-rail"
      aria-label="Workspace tool rail"
      data-workspace-tool-rail=""
      data-tool-rail-workspace={workspace.workspace}
    >
      <section
        className="tool-rail-section"
        role="group"
        aria-label="Transform tools"
        data-tool-group="transform"
        hidden={!showTransform}
      >
        <h3 className="tool-rail-heading">Transform tools</h3>
        <div className="tool-rail-buttons">
          {transformTools.map((tool) => {
            const shortcut =
              WORKSPACE_TOOL_SHORTCUTS.find((entry) => entry.tool === tool.id)
                ?.digit ?? '1'
            const pressed =
              editorMode === 'animate'
                ? animateTool === tool.id
                : editorMode === 'object' && transformTool === tool.id
            return (
              <span key={tool.id} className="mode-control">
                <button
                  type="button"
                  className="tool-rail-button"
                  data-transform-tool={tool.id}
                  aria-pressed={pressed}
                  aria-keyshortcuts={shortcut}
                  title={`${tool.label} (${shortcut})`}
                  onClick={() => onChooseTransformTool(tool.id)}
                >
                  {tool.label}
                </button>
                <kbd className="mode-shortcut" aria-hidden="true">
                  {shortcut}
                </kbd>
              </span>
            )
          })}
        </div>
        <button
          type="button"
          className="tool-rail-button"
          data-snap-toggle=""
          aria-pressed={snapEnabled}
          title="Toggle snapping for transform and shape drags"
          onClick={onToggleSnap}
        >
          Snap
        </button>
        <p
          className="tool-rail-hint"
          data-snap-active-step=""
          data-snap-step-key={activeSnapStep.key}
        >
          {snapEnabled
            ? `${activeSnapToolLabel} snap step: ${activeSnapStep.label}`
            : 'Snap Off — select Snap to enable the step below'}
          {' · Step only (no live drag delta in this trial) · frozen at drag start'}
        </p>
        <button
          type="button"
          className="tool-rail-button"
          data-snap-suggest=""
          disabled={!snapSuggestionAvailable || onSuggestPrecisionStep === undefined}
          aria-describedby="snap-suggest-hint"
          title={
            !snapSuggestionAvailable || onSuggestPrecisionStep === undefined
              ? `Select a visible part or group first — Suggest precision step then sizes the step from its bounds. ${suggestTitle}`
              : suggestTitle
          }
          onClick={onSuggestPrecisionStep}
        >
          Suggest precision step
        </button>
        <p className="tool-rail-hint" id="snap-suggest-hint">
          Suggestion sets the step value only — Snap Off stays Off until you
          press Snap. Sized from union bounds (spread parts → coarser step).
          Edit fields in Snap settings to set exact values.
        </p>
        <details className="tool-rail-disclosure" data-snap-settings-disclosure="">
          <summary>Snap settings</summary>
          <SnapSettingsPanel
            settings={snapSettings}
            onCommit={onCommitSnapSetting}
            onRestoreDefaults={onRestoreSnapDefaults}
          />
        </details>
        <p className="tool-rail-hint">
          {showTransform && workspace.workspace === 'animate'
            ? 'Animate tools apply to the selected rig node; playback and tracks stay in the lower timeline dock.'
            : 'Move, Rotate and Resize use 1–3 in Model and Animate.'}
        </p>
      </section>

      <section
        className="tool-rail-section paint-controls"
        role="group"
        aria-label="Paint tools"
        data-tool-group="paint"
        hidden={!showPaint}
      >
        <h3 className="tool-rail-heading">Paint tools</h3>
        <span
          className="paint-channel-toggle"
          role="group"
          aria-label="Paint channel"
          data-paint-channel-toggle=""
        >
          <button
            type="button"
            className="tool-rail-button"
            aria-pressed={surfaceChannel === 'color'}
            data-toolbar-channel="color"
            title="Paint the color channel"
            onClick={() => onSurfaceChannelChange('color')}
          >
            Color
          </button>
          <button
            type="button"
            className="tool-rail-button"
            aria-pressed={surfaceChannel === 'height'}
            data-toolbar-channel="height"
            title="Paint the height channel only"
            onClick={() => onSurfaceChannelChange('height')}
          >
            Height
          </button>
        </span>
        {surfaceChannel === 'color' ? (
          <label className="tool-rail-field">
            <span>Color</span>
            <input
              type="color"
              aria-label="Paint color"
              value={paintColor}
              onChange={(event) => onPaintColorChange(event.target.value)}
            />
          </label>
        ) : (
          <span className="paint-height-widget" data-paint-height-widget="">
            <input
              type="range"
              min={0}
              max={255}
              step={1}
              value={heightValue}
              aria-label="Paint height value"
              data-toolbar-height-value=""
              onChange={(event) => {
                const value = Math.round(Number(event.target.value))
                if (Number.isFinite(value)) {
                  onHeightValueChange(Math.max(0, Math.min(255, value)))
                }
              }}
            />
            <input
              type="number"
              min={0}
              max={255}
              step={1}
              value={heightValue}
              aria-label="Paint height value number"
              data-toolbar-height-value-input=""
              onChange={(event) => {
                const value = Math.round(Number(event.target.value))
                if (Number.isFinite(value) && value >= 0 && value <= 255) {
                  onHeightValueChange(value)
                }
              }}
            />
          </span>
        )}
        <div className="tool-rail-buttons tool-rail-buttons--wrap">
          <button
            type="button"
            className="tool-rail-button"
            aria-pressed={paintTool === 'pencil'}
            data-paint-tool="pencil"
            title="Pencil brush"
            onClick={() => onPaintToolChange('pencil')}
          >
            Pencil
          </button>
          <button
            type="button"
            className="tool-rail-button"
            aria-pressed={paintTool === 'eraser'}
            data-paint-tool="eraser"
            title="Eraser brush"
            onClick={() => onPaintToolChange('eraser')}
          >
            Eraser
          </button>
          <button
            type="button"
            className="tool-rail-button"
            data-make-paintable=""
            aria-label="Make selected solid faces paintable"
            title={
              canMakePaintable
                ? 'Allocate a project-atlas paint region for the selected solid faces'
                : 'Select solid faces first — this becomes available once a paintable face is selected'
            }
            disabled={!canMakePaintable}
            onClick={onMakePaintable}
          >
            {makePaintableLabel}
          </button>
          <button
            type="button"
            className="tool-rail-button"
            aria-pressed={paintTool === 'fill'}
            data-paint-tool="fill"
            title="Fill a face's UV area"
            onClick={() => onPaintToolChange('fill')}
          >
            Fill Face
          </button>
          <button
            type="button"
            className="tool-rail-button"
            aria-pressed={paintTool === 'line'}
            data-paint-tool="line"
            title="Draw a line between two clicks"
            onClick={() => onPaintToolChange('line')}
          >
            Line
          </button>
          <button
            type="button"
            className="tool-rail-button"
            aria-pressed={paintTool === 'rectangle'}
            data-paint-tool="rectangle"
            title="Draw a rectangle outline"
            onClick={() => onPaintToolChange('rectangle')}
          >
            Rectangle
          </button>
          <button
            type="button"
            className="tool-rail-button"
            aria-pressed={paintTool === 'eyedropper'}
            data-paint-tool="eyedropper"
            title="Pick a colour from the texture"
            onClick={() => onPaintToolChange('eyedropper')}
          >
            Eyedropper
          </button>
        </div>
        <label className="paint-brush-size tool-rail-field">
          <span>Brush</span>
          <input
            type="number"
            aria-label="Brush size"
            min={1}
            max={maxBrushSize}
            step={1}
            value={paintBrushSize}
            onChange={(event) => {
              const value = Number(event.target.value)
              if (!Number.isFinite(value)) {
                return
              }
              onPaintBrushSizeChange(
                Math.min(maxBrushSize, Math.max(1, Math.round(value))),
              )
            }}
          />
        </label>
        <label className="paint-brush-size tool-rail-field">
          <span>Texture</span>
          <select
            aria-label="Project texture size"
            data-texture-size-select=""
            value={`${currentTextureSize.width}x${currentTextureSize.height}`}
            disabled={textureSizeDisabled}
            title={
              textureSizeDisabled
                ? 'Finish the current edit or export before resizing the texture'
                : 'Resize the project texture sheet'
            }
            onChange={onTextureSizeChange}
          >
            {textureSizePresets.map((preset) => (
              <option
                key={preset.id}
                value={`${preset.width}x${preset.height}`}
              >
                {preset.label}
              </option>
            ))}
          </select>
        </label>
        <details
          className="tool-rail-disclosure"
          data-external-texture-disclosure=""
          open={
            externalTexturePanelProps.status.state === 'pairing' ||
            externalTexturePanelProps.status.state === 'connected' ||
            externalTexturePanelProps.status.state === 'linked' ||
            externalTexturePanelProps.status.state === 'paused'
          }
        >
          <summary>Advanced: external texture link</summary>
          <ExternalTexturePanel {...externalTexturePanelProps} />
        </details>
        <p className="tool-rail-hint">
          UVs and materials open in the 2D canvas; normal baking is in the
          inspector.
        </p>
      </section>

      <section
        className="tool-rail-section"
        role="group"
        aria-label="Presentation view controls"
        data-tool-group="render"
        hidden={!showRender}
      >
        <h3 className="tool-rail-heading">Presentation</h3>
        <div className="tool-rail-buttons tool-rail-buttons--wrap">
          <button
            type="button"
            className="tool-rail-button"
            aria-pressed={presentationAntialias}
            data-antialias-toggle=""
            disabled={presentationDisabled}
            title={
              presentationDisabled
                ? 'Finish the current edit before changing antialiasing'
                : 'Toggle antialiasing for the saved presentation'
            }
            onClick={onToggleAntialias}
          >
            Antialias
          </button>
          <button
            type="button"
            className="tool-rail-button"
            aria-pressed={presentationOutlines}
            data-outlines-toggle=""
            disabled={presentationDisabled}
            title={
              presentationDisabled
                ? 'Finish the current edit before changing outlines'
                : 'Toggle outlines for the saved presentation'
            }
            onClick={onToggleOutlines}
          >
            Outlines
          </button>
        </div>
        <label className="tool-rail-field">
          <span>Background</span>
          <select
            aria-label="Project background"
            data-background-select=""
            disabled={presentationDisabled}
            title={
              presentationDisabled
                ? 'Finish the current edit before changing the background'
                : 'Choose the saved presentation background'
            }
            value={backgroundControl.selectValue}
            onChange={(event) =>
              onBackgroundSelectChange(event.target.value)
            }
          >
            <option value="transparent">Transparent</option>
            <option value="black">Black</option>
            <option value="white">White</option>
            <option value="custom">Custom</option>
          </select>
        </label>
        {backgroundControl.showCustomPicker && (
          <label className="tool-rail-field">
            <span>Custom</span>
            <input
              type="color"
              aria-label="Custom background color"
              data-background-color=""
              disabled={presentationDisabled}
              value={backgroundControl.customHex}
              onChange={(event) =>
                onBackgroundColorChange(event.target.value)
              }
            />
          </label>
        )}
        <p className="tool-rail-hint">
          Lights, cameras, output and export open in the Render bar above.
        </p>
      </section>
    </nav>
  )
}
