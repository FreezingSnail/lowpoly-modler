import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (relative: string): string =>
  readFileSync(path.join(root, relative), 'utf8')
const app = read('src/App.tsx')
const css = read('src/App.css')
const workspaceBar = read('src/ui/WorkspaceBar.tsx')
const toolRail = read('src/ui/WorkspaceToolRail.tsx')
const renderBar = read('src/ui/WorkspaceRenderBar.tsx')
const cameraManager = app.slice(
  app.indexOf('interface WorkspaceCameraManagerProps'),
  app.indexOf('export default function App()'),
)
const statusHints = read('src/ui/WorkspaceStatusHints.tsx')

function sliceBetween(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  const to = end === '' ? source.length : source.indexOf(end, from)
  expect(from, `marker ${start}`).toBeGreaterThanOrEqual(0)
  expect(to, `marker ${end}`).toBeGreaterThan(from)
  return source.slice(from, to)
}

describe('workspace shell layout (vxdf.4)', () => {
  it('keeps File and View actions in compact menus and exposes Add in the header', () => {
    expect(app).toContain('data-toolbar-menu="file"')
    expect(app).toContain('data-toolbar-menu="view"')
    expect(app).toContain('data-toolbar-add=""')
    expect(app).toContain('data-open-add-browser=""')
    expect(app).toContain('setAddOpen((open) => !open)')
    expect(css).toContain('.toolbar-menu > summary')
    expect(css).toContain('.toolbar-menu > .toolbar-group')
    expect(css).toContain('.toolbar-add-action')
    expect(css).toContain('padding: 3px 8px')
  })

  it('mounts one WorkspaceShell around one stable viewport and persistent display strip', () => {
    expect(app).toContain("import WorkspaceShell, {")
    expect(app).toContain('<WorkspaceShell')
    expect(app.match(/<Viewport\b/g)?.length ?? 0).toBe(1)
    expect((app.match(/<ViewportDisplayStrip\b/g)?.length ?? 0)).toBe(1)
    expect(app).toContain('ref={workspaceShellRef}')
    expect(app).toContain('panelState={workspacePanelState}')
    expect(app).toContain('labels={EDITOR_WORKSPACE_SHELL_LABELS}')
    for (const slot of [
      'header={',
      'leftTools={',
      'viewportStrip={',
      'stage={',
      'inspector={',
      'dock={',
      'status={',
    ]) {
      expect(app, `shell slot ${slot}`).toContain(slot)
    }
    // One viewport, persistent strip, and existing dialogs remain direct children of the app root.
    expect(read('src/ui/WorkspaceShell.tsx')).toContain('data-workspace-shell')
    expect(app).toContain('workspacePanelState')
    expect(app).toContain('togglePanelCollapsed')
    expect(app).toContain('<WorkspaceBar')
    expect(app).toContain('<WorkspaceToolRail')
    expect(app).toContain('<WorkspaceRenderBar')
    expect(app).toContain('<WorkspaceStatusHints')
  })

  it('gives Model, Paint, Animate and Render explicit workspace controls preserving 1–6 semantics', () => {
    for (const mode of ['object', 'shape', 'paint', 'animate']) {
      expect(workspaceBar).toContain(`data-mode="${mode}"`)
      expect(workspaceBar).toContain(`data-tool="${mode}"`)
    }
    expect(workspaceBar).toContain('aria-label="Model workspace"')
    expect(workspaceBar).toContain('data-workspace-tab="render"')
    expect(workspaceBar).toContain('aria-pressed={objectActive}')
    expect(workspaceBar).toContain("workspace.workspace === 'model' && workspace.modelSubmode === 'object'")
    expect(workspaceBar).toContain("workspace.workspace === 'paint'")
    expect(workspaceBar).toContain("workspace.workspace === 'animate'")
    expect(workspaceBar).toContain("workspace.workspace === 'render'")
    expect(workspaceBar).toContain('onSelectModelObject')
    expect(workspaceBar).toContain('onSelectModelShape')
    expect(workspaceBar).toContain('onTogglePaint')
    expect(workspaceBar).toContain('onToggleAnimate')
    expect(workspaceBar).toContain('onSelectRender')
    expect(workspaceBar).toContain('onReturnFromRender')
    // Render has an explicit return path and exit control.
    expect(workspaceBar).toContain('data-workspace-render-controls')
    expect(workspaceBar).toContain('data-workspace-render-source')
    expect(workspaceBar).toContain('data-workspace-render-return')
    expect(workspaceBar).toContain('data-workspace-exit-render')
    expect(workspaceBar).toContain('Exit Render →')
    // Panel collapse/restore controls live in the persistent header.
    expect(workspaceBar).toContain('data-workspace-panel-toggle="leftTools"')
    expect(workspaceBar).toContain('data-workspace-panel-toggle="inspector"')
    expect(workspaceBar).toContain('aria-expanded={!panelState.inspector.collapsed}')

    // App preserves legacy toggle-off semantics and guarded workspace reducer.
    expect(app).toContain('selectModelObjectFromBar')
    expect(app).toContain('toggleShapeMode()')
    expect(app).toContain('togglePaintMode()')
    expect(app).toContain('toggleAnimateMode()')
    expect(app).toContain("type: 'select-workspace'")
    expect(app).toContain("workspace: 'render'")
    expect(app).toContain("type: 'return-from-render'")
    expect(app).toContain("type: 'select-model-submode'")
    expect(app).toContain('applyWorkspaceAction')
    // Navigation handlers never commit the document.
    const nav = sliceBetween(
      app,
      'const selectModelObjectFromBar = (): void => {',
      'const handlePresentationBackgroundSelect =',
    )
    expect(nav).not.toContain('session.apply')
    expect(nav).not.toContain('patchPresentation')
    expect(nav).not.toContain('setDocument')
  })

  it('keeps mode shortcuts visible and assigned', () => {
    expect(workspaceBar).toContain('aria-keyshortcuts="4"')
    expect(workspaceBar).toContain('aria-keyshortcuts="5"')
    expect(workspaceBar).toContain('aria-keyshortcuts="6"')
    expect(workspaceBar).toContain('className="mode-shortcut"')
    // Digit 4/5/6 handling (stay-active semantics) is unchanged.
    expect(app).toContain("Shape mode stays active")
    expect(app).toContain("Paint mode stays active")
    expect(app).toContain("Animate mode stays active")
    expect(app).toContain('resolveWorkspaceShortcut({')
    // Shortcut hints and titles remain reachable in the new bar.
    expect(workspaceBar).toContain('Edit shape')
    expect(workspaceBar).toContain('Paint (5)')
    expect(workspaceBar).toContain('Animate (6)')
  })

  it('consolidates export formats inside Render behind Export, keeping handlers and hooks', () => {
    const exportMenu = sliceBetween(renderBar, 'data-export-menu=""', 'data-export-error-inline')
    expect(exportMenu).toContain('data-export-menu-toggle=""')
    for (const marker of [
      'data-project-export=""',
      'data-project-export-sprites=""',
      'data-project-export-gif=""',
      'onOpenGlbExport',
      'onOpenTurntable',
      'onOpenGifExport',
    ]) {
      expect(exportMenu).toContain(marker)
    }
    expect(exportMenu.indexOf('data-project-export=""')).toBeLessThan(
      exportMenu.indexOf('data-project-export-sprites=""'),
    )
    expect(renderBar).toContain('disabled={exporting}')
    expect(renderBar).toContain('aria-haspopup="dialog"')
    expect(renderBar).toContain('hidden={!active}')
    expect(app).toContain('active={workspaceState.workspace === \'render\'}')
    expect(app).toContain('onOpenGlbExport={handleOpenGlbExport}')
    expect(app).toContain('onOpenTurntable={handleOpenTurntable}')
    expect(app).toContain('onOpenGifExport={handleOpenGifExport}')
    expect(app).toContain('exportGlbButtonRef={exportGlbButtonRef}')
    expect(app).toContain('exportSpriteButtonRef={exportSpriteButtonRef}')
    expect(app).toContain('exportGifButtonRef={exportGifButtonRef}')
    // Old global files group no longer duplicates the migrated export disclosure.
    const filesGroup = sliceBetween(
      app,
      'className="toolbar-group toolbar-group--files"',
      'className="toolbar-group toolbar-group--view"',
    )
    expect(filesGroup).not.toContain('data-project-export')
  })

  it('keeps quick camera views and framing direct while saved-camera management lives in Render', () => {
    const cameraGroup = sliceBetween(
      app,
      'aria-label="Camera views"',
      'aria-label="Camera navigation"',
    )
    for (const view of ['3d', 'front', 'side', 'top']) {
      expect(cameraGroup).toContain(`data-camera-view="${view}"`)
    }
    expect(cameraGroup).toContain('data-named-camera-select=""')
    expect(cameraGroup).not.toContain('data-camera-manage')
    expect(app).toContain('data-frame-scene=""')
    expect(app).toContain('Frame Selection')
    expect(app).toContain('data-camera-nav="orbit"')
    expect(app).toContain('data-camera-nav="fly"')
    expect(app).toContain('Frame Scene')

    // Saved-camera management hook set preserved in the Render bar component.
    expect(renderBar).toContain('{cameraControls}')
    expect(app).toContain('<WorkspaceCameraManager {...cameraManagerProps} />')
    expect(cameraManager).toContain('data-camera-manage=""')
    expect(cameraManager).toContain('data-camera-manage-toggle=""')
    for (const marker of [
      'named-camera-name',
      'data-named-camera-capture=""',
      'data-named-camera-replace=""',
      'data-named-camera-remove=""',
      'data-named-camera-startup=""',
      'data-named-camera-output=""',
      'data-named-camera-lock=""',
      'data-camera-helpers-toggle=""',
      'data-camera-pilot=""',
      'data-camera-pilot-apply=""',
      'data-camera-pilot-cancel=""',
      'data-camera-pilot-focus=""',
      'data-camera-pilot-pick-pivot=""',
      'data-camera-speed-up=""',
      'data-camera-speed-down=""',
      'data-camera-inspector-apply=""',
      'data-camera-inspector-bind=""',
      'data-camera-inspector-detach=""',
    ]) {
      expect(cameraManager, marker).toContain(marker)
    }
  })

  it('migrates Paint brushes, UV and baking into the Paint workspace', () => {
    const paintGroup = sliceBetween(
      toolRail,
      'data-tool-group="paint"',
      'data-tool-group="render"',
    )
    for (const marker of [
      'data-paint-channel-toggle=""',
      'data-paint-tool="pencil"',
      'data-paint-tool="eraser"',
      'data-paint-tool="fill"',
      'data-paint-tool="line"',
      'data-paint-tool="rectangle"',
      'data-paint-tool="eyedropper"',
      'data-toolbar-height-value=""',
      'data-make-paintable=""',
      'data-texture-size-select=""',
      'ExternalTexturePanel',
      'aria-label="Paint color"',
      'aria-label="Brush size"',
    ]) {
      expect(paintGroup, marker).toContain(marker)
    }
    expect(toolRail).toContain('hidden={!showPaint}')
    // TextureCanvas keeps the UV/material/sheet surfaces mounted for Paint drafts.
    expect(app).toContain('paint-workspace-layer')
    expect(app).toContain('hidden={editorMode !== \'paint\'}')
    expect(app).toContain('<TextureCanvas')
    // Normal baking lives in the Paint workspace inspector, mounted for drafts.
    const bakeWrapper = sliceBetween(
      app,
      'data-paint-bake-panel=""',
      '!desktopRuntime && <BridgePanel',
    )
    expect(bakeWrapper).toContain('hidden={workspaceState.workspace !== \'paint\'}')
    expect(bakeWrapper).toContain('<NormalBakePanel')
    expect(app).not.toContain('data-antialias-toggle=')
    expect(toolRail).toContain('data-antialias-toggle=""')
  })

  it('gives Render lights, cameras, output, export and presentation controls', () => {
    const renderPresentation = sliceBetween(
      toolRail,
      'data-tool-group="render"',
      '</nav>',
    )
    expect(renderPresentation).toContain('data-antialias-toggle=""')
    expect(renderPresentation).toContain('data-outlines-toggle=""')
    expect(renderPresentation).toContain('data-background-select=""')
    expect(renderPresentation).toContain('data-background-color=""')
    expect(toolRail).toContain('hidden={!showRender}')
    expect(renderBar).toContain('<LightingPanel')
    expect(renderBar).toContain('data-workspace-render-bar=""')
    expect(renderBar).toContain('hidden={!active}')
    expect(app).toContain('lightingPanelProps={lightingPanelProps}')
    expect(app).toContain('cameraControls={<WorkspaceCameraManager {...cameraManagerProps} />}')
    // Output monitor overlay remains mounted inside the stable stage.
    const stage = sliceBetween(app, '<WorkspaceShell', 'inspector={')
    expect(stage).toContain('<OutputMonitorPanel')
    expect(app).toContain('data-output-monitor-panel=')
  })

  it('keeps common file/history commands, project chrome, Agent, Bridge and dialogs', () => {
    for (const marker of [
      'data-project-new-session=""',
      'data-project-open=""',
      'data-import-model=""',
      'data-project-save=""',
      'data-simplify-model=""',
      'data-project-chrome=""',
      'data-project-name=""',
      'data-project-save-state=',
      'data-unsaved-recovery-discard=""',
      'data-panel-footer=""',
      'data-sidebar-status=""',
      'aria-label="Project files"',
      'aria-label="View and history"',
      'data-sidebar-tab={tab}',
      'data-sidebar-panel="parts"',
      'data-sidebar-panel="agent"',
      '<AgentAccessPanel',
      '<AgentSessionPanel',
      '<BridgePanel',
      '<CheckpointPanel',
      '<DirtyProjectDialog',
      '<TurntableDialog',
      '<GifExportDialog',
      '<GlbExportDialog',
    ]) {
      expect(app, marker).toContain(marker)
    }
    expect(app).toContain('!desktopRuntime && <BridgePanel')
    expect(app).toContain('desktopRuntime && (')
    // vxdf.5 removed the legacy Animation sidebar tab; the timeline lives in
    // the dock and inspector surfaces beside the Parts tree.
    expect(app).not.toContain('data-sidebar-panel="animation"')
    expect(app).not.toContain('sidebar-panel-animation')
    expect(app).toContain('<AnimationTimelineDock')
    expect(app).toContain('<AnimationTimelineInspector')
    expect(statusHints).toContain('1–3 Tool rail · 4 Edit shape · 5 Paint · 6 Animate')
    expect(statusHints).toContain('data-workspace-status-hints')
    expect(app).toContain('<WorkspaceStatusHints')
  })

  it('preserves drafts across allowed workspace switches via mounted hidden layers', () => {
    for (const marker of [
      'data-paint-workspace-layer',
      'data-transform-workspace-layer',
      'data-paint-linked-workspace-layer',
      'data-paint-bake-panel',
      'data-animation-workspace-body',
      'data-animation-dock=""',
      'data-workspace-dock-placeholder',
    ]) {
      expect(app, marker).toContain(marker)
    }
    expect(toolRail).toContain('hidden={!showTransform}')
    expect(toolRail).toContain('hidden={!showPaint}')
    expect(toolRail).toContain('hidden={!showRender}')
    expect(app).toContain('hidden={sidebarTab !== \'parts\'}')
    expect(app).toContain('inert={sidebarTab !== \'parts\'}')
  })

  it('wraps workspace chrome and caps narrow controls without page overflow', () => {
    expect(css).toMatch(/\.toolbar-group\s*{[^}]*flex-wrap:\s*wrap/)
    expect(css).toMatch(/\.named-camera-select\s*{[^}]*max-width:\s*150px/)
    expect(css).toMatch(/\.toolbar-disclosure-panel\s*{[^}]*max-width:\s*min\(340px/)
    expect(css).toContain('.toolbar-disclosure-panel--left')
    expect(css).toContain('.toolbar-disclosure-panel--right')
    expect(css).toContain('.mode-shortcut')
    expect(css).toMatch(/\.workspace-bar\s*{[^}]*flex-wrap:\s*wrap/)
    expect(css).toMatch(/\.workspace-render-bar\s*{[^}]*flex-wrap:\s*wrap/)
    expect(css).toMatch(/\.toolbar-controls\s*{[^}]*flex-wrap:\s*wrap/)
    expect(css).toMatch(/\.workspace-tool-rail\s*{[^}]*overflow-x:\s*hidden/)
    expect(css).toMatch(/\.workspace-status-hints\s*{[^}]*flex-wrap:\s*wrap/)
    expect(css).toContain('.workspace-shell--editor .workspace-shell__inspector')
    expect(css).toContain('.app-workspace-shell')
    expect(css).toMatch(/\.app\s*{[^}]*overflow:\s*hidden/)
  })

  it('preserves legacy workspace hooks and clamps the saved-camera disclosure', () => {
    const shell = read('src/ui/WorkspaceShell.tsx')
    for (const marker of [
      "'workspace-shell workspace'",
      'data-sidebar-width={layout.sizes.inspector}',
      'data-sidebar-requested-width={state.inspector.requested}',
      'data-sidebar-min={layout.bounds.inspector.min}',
      'data-sidebar-max={layout.bounds.inspector.max}',
      "data-sidebar-resizing={resizingPanel === 'inspector' ? 'true' : undefined}",
      "data-sidebar-separator={panel === 'inspector' ? '' : undefined}",
      'workspace-shell__stage viewport',
      'stageElementId',
    ]) {
      expect(shell, marker).toContain(marker)
    }
    expect(app).toContain('stageElementId="workspace-viewport"')
    expect(css).toMatch(
      /\.workspace:not\(\.workspace-shell\)\s*\{[^}]*grid-template-columns:/s,
    )
    expect(css).toMatch(
      /\.toolbar-disclosure--camera \.toolbar-disclosure-panel\s*\{[^}]*left:\s*0;[^}]*right:\s*auto;/s,
    )
  })
})
