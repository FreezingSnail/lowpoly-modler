import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const app = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../App.tsx'), 'utf8')

describe('SolidPalettePanel editor integration (oxt0)', () => {
  it('mounts the panel in the Paint workspace for the selected parts via liveApi', () => {
    expect(app).toContain("import { SolidPalettePanel } from './ui/SolidPalettePanel'")
    // Scope to the solid-palette wrapper segment so the identical hidden
    // literal on the neighbouring bake wrapper cannot satisfy these.
    const wrapperStart = app.indexOf('className="paint-solid-palette-panel"')
    expect(wrapperStart).toBeGreaterThan(-1)
    const panelStart = app.indexOf('<SolidPalettePanel', wrapperStart)
    expect(panelStart).toBeGreaterThan(wrapperStart)
    const segment = app.slice(wrapperStart, app.indexOf('/>', panelStart) + 2)
    expect(segment).toContain('data-paint-solid-palette-panel=""')
    expect(segment).toContain("hidden={workspaceState.workspace !== 'paint'}")
    expect(segment).toContain('<SolidPalettePanel')
    expect(segment).toContain('api={liveApi}')
    expect(segment).toContain('document={session.committedDocument}')
    expect(segment).toContain('revision={session.revision}')
    expect(segment).toContain('partIds={selectedPartIds}')
    expect(segment).not.toContain('NormalBakePanel')
  })

  it('keys the panel by generation, revision and selection so drafts invalidate', () => {
    expect(app).toContain('key={JSON.stringify([session.generation, session.revision, selectedPartIds])}')
  })
})
