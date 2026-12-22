import { describe, expect, it } from 'vitest'
import { validateProjectDocument } from './document'
import { buildProp, builtInProps } from './propCatalog'

describe('built-in prop catalog pilot', () => {
  it('publishes the first three distinct editable props with searchable metadata and SVG thumbnails', () => {
    expect(builtInProps.map(({ id }) => id)).toEqual(['stool', 'crate', 'wheel'])
    expect(new Set(builtInProps.map(({ name }) => name)).size).toBe(3)
    for (const entry of builtInProps) {
      expect(entry.category).not.toBe('')
      expect(entry.tags.length).toBeGreaterThan(0)
      expect(entry.thumbnail).toMatch(/^data:image\/svg\+xml,/)
    }
  })

  it.each(['stool', 'crate', 'wheel'])('builds a valid grouped %s document', (id) => {
    const first = buildProp(id)
    const second = buildProp(id)
    expect(validateProjectDocument(first)).toEqual([])
    expect(first.groups.length).toBeGreaterThan(0)
    expect(first.parts.length).toBeGreaterThan(0)
    expect(second).toEqual(first)
    expect(second).not.toBe(first)
    expect(second.parts[0]).not.toBe(first.parts[0])
  })

  it('rejects unknown built-in ids', () => {
    expect(() => buildProp('unknown')).toThrow('Unknown built-in prop: unknown')
  })
})
