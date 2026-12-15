import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const app = readFileSync(path.join(root, 'src', 'App.tsx'), 'utf8')
const css = readFileSync(path.join(root, 'src', 'App.css'), 'utf8')

function sliceBetween(start: string, end: string): string {
  const from = app.indexOf(start)
  const to = end === '' ? app.length : app.indexOf(end, from)
  expect(from, `marker ${start}`).toBeGreaterThanOrEqual(0)
  expect(to, `marker ${end}`).toBeGreaterThan(from)
  return app.slice(from, to)
}

describe('toolbar layout (aoz)', () => {
  it('gives Object, Shape, Paint and Animate explicit mode buttons', () => {
    for (const mode of ['object', 'shape', 'paint', 'animate']) {
      expect(app).toContain(`data-mode="${mode}"`)
      expect(app).toContain(`data-tool="${mode}"`)
    }
    expect(app).toContain("aria-pressed={editorMode === 'object'}")
    const objectButton = sliceBetween('data-tool="object"', "data-tool=\"shape\"")
    // Returning to Object reuses the existing toggle-off transitions so
    // animate cancel / paint / shape cleanup is preserved, not duplicated.
    expect(objectButton).toContain('toggleShapeMode()')
    expect(objectButton).toContain('togglePaintMode()')
    expect(objectButton).toContain('toggleAnimateMode()')
  })

  it('keeps mode shortcuts visible and assigned', () => {
    expect(app).toContain('aria-keyshortcuts="4"')
    expect(app).toContain('aria-keyshortcuts="5"')
    expect(app).toContain('aria-keyshortcuts="6"')
    expect(app).toContain('className="mode-shortcut"')
    // Digit 4/5/6 handling (stay-active semantics) is unchanged.
    expect(app).toContain('Shape mode stays active')
    expect(app).toContain('Paint mode stays active')
    expect(app).toContain('Animate mode stays active')
  })

  it('consolidates export formats behind Export, keeping handlers and data hooks', () => {
    const menu = sliceBetween('data-export-menu=""', 'data-simplify-model=""')
    expect(menu).toContain('data-export-menu-toggle=""')
    for (const marker of [
      'data-project-export=""',
      'data-project-export-sprites=""',
      'data-project-export-gif=""',
      'handleOpenGlbExport',
      'handleOpenTurntable',
      'handleOpenGifExport',
    ]) {
      expect(menu).toContain(marker)
    }
    expect(menu.indexOf('data-project-export=""')).toBeLessThan(
      menu.indexOf('data-project-export-sprites=""'),
    )
  })

  it('keeps quick camera views and framing direct, saved-camera management behind Manage', () => {
    const cameraGroup = sliceBetween('data-named-camera-select=""', 'data-frame-scene=""')
    for (const view of ['3d', 'front', 'side', 'top']) {
      expect(sliceBetween('aria-label="Camera views"', 'data-named-camera-select=""')).toContain(
        `data-camera-view="${view}"`,
      )
    }
    expect(cameraGroup).toContain('data-camera-manage=""')
    expect(cameraGroup).toContain('data-camera-manage-toggle=""')
    const manage = sliceBetween('data-camera-manage=""', 'data-frame-scene=""')
    for (const marker of [
      'named-camera-name',
      'data-named-camera-capture=""',
      'data-named-camera-replace=""',
      'data-named-camera-remove=""',
      'data-named-camera-startup=""',
    ]) {
      expect(manage).toContain(marker)
    }
    // Quick actions stay outside both disclosures.
    const viewGroup = sliceBetween('aria-label="View and history"', 'editorMode === \'paint\'')
    expect(viewGroup.indexOf('Undo')).toBeLessThan(viewGroup.indexOf('data-camera-manage=""'))
    expect(app).toContain('Frame Selection')
    expect(app).toContain('data-frame-scene=""')
  })

  it('wraps toolbar groups and caps the saved-camera picker at narrow widths', () => {
    expect(css).toMatch(/\.toolbar-group\s*{[^}]*flex-wrap:\s*wrap/)
    expect(css).toMatch(/\.named-camera-select\s*{[^}]*max-width:\s*150px/)
    expect(css).toMatch(/\.toolbar-disclosure-panel\s*{[^}]*max-width:\s*min\(340px/)
    expect(css).toContain('.toolbar-disclosure-panel--left')
    expect(css).toContain('.toolbar-disclosure-panel--right')
    expect(css).toContain('.mode-shortcut')
  })
})
