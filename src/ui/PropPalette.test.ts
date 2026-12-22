import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { annotatePalettePart } from '../editor/propPalette'
import { createIdentityTransform, createPart, createProject } from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import PropPalette from './PropPalette'

const sample = () => {
  const part = annotatePalettePart(createPart({ id: 'box', name: 'Box', transform: createIdentityTransform(), mesh: createBoxMesh({ idPrefix: 'box' }) }))
  return createProject({ id: 'scene', name: 'Scene', parts: [part] })
}

describe('PropPalette', () => {
  it('offers all six named themes and explicit Reset, Cancel and Apply actions', () => {
    const markup = renderToStaticMarkup(createElement(PropPalette, {
      document: sample(), partIds: ['box'], onPreview: vi.fn(), onApply: vi.fn(),
    }))
    for (const theme of ['Industrial yellow', 'Arctic research', 'Retro science fiction', 'Desert salvage', 'Pastel toy', 'Weathered maritime']) expect(markup).toContain(theme)
    for (const action of ['Reset', 'Cancel', 'Apply']) expect(markup).toContain(`>${action}</button>`)
    expect(markup).toContain('palette-ready solid faces')
    expect(markup).toContain('aria-label="Choose a color theme"')
  })

  it('explains why an unannotated selection has no applicable theme', () => {
    const source = sample()
    const plain = { ...source, parts: [{ ...source.parts[0], extras: undefined }] }
    const markup = renderToStaticMarkup(createElement(PropPalette, {
      document: plain, partIds: ['box'], onPreview: vi.fn(), onApply: vi.fn(),
    }))
    expect(markup).toContain('This selection has no annotated solid colors')
    expect(markup).not.toContain('Apply</button>')
  })
})
