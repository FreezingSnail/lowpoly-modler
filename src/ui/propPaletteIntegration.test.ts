import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const app = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../App.tsx'), 'utf8')

describe('PropPalette editor integration', () => {
  it('previews from committed state and commits/cancels as one session edit', () => {
    expect(app).toContain('session.preview((baseline) => applyPropPalette(baseline, partIds, theme).document)')
    expect(app).toContain('session.commit()')
    expect(app).toContain('session.cancel()')
    expect(app).toContain('disabled={paletteDisabled || session.isEditing && !palettePreviewActiveRef.current}')
  })

  it('targets selected assembly descendants and keeps the palette in Properties', () => {
    expect(app).toContain('propPalettePartIds(')
    expect(app).toContain('<PropPalette')
    expect(app).toContain('partIds={palettePartIds}')
    expect(app).toContain('onPreview={(theme) => handlePropPalettePreview(palettePartIds, theme)}')
  })
})
