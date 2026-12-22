import { describe, expect, it } from 'vitest'
import { createBoxMesh } from './primitives'
import { createGroup, createPart, createProject, createIdentityTransform } from './document'
import { annotatePalettePart, applyPropPalette, inspectPropPalette, PROP_PALETTES, PROP_PALETTE_ROLE_KEY, propPalettePartIds } from './propPalette'

const doc = () => {
  const first = annotatePalettePart(createPart({
    id: 'body', name: 'Body', transform: createIdentityTransform(),
    mesh: createBoxMesh({ idPrefix: 'body', baseColor: [20, 30, 40, 137] }),
  }))
  const untouched = annotatePalettePart(createPart({
    id: 'other', name: 'Bolt', transform: createIdentityTransform(),
    mesh: createBoxMesh({ idPrefix: 'other', baseColor: [80, 90, 100, 211] }),
  }))
  return createProject({ id: 'test', name: 'Test', parts: [first, untouched] })
}

describe('role-based prop palettes', () => {
  it('defines all six themes and changes only annotated selected solid faces', () => {
    const source = doc()
    expect(Object.values(PROP_PALETTES).map(({ name }) => name)).toEqual([
      'Industrial yellow', 'Arctic research', 'Retro science fiction',
      'Desert salvage', 'Pastel toy', 'Weathered maritime',
    ])
    const result = applyPropPalette(source, ['body'], 'arctic')
    expect(result.summary.changedFaces).toBe(source.parts[0].mesh.faces.length)
    expect(result.document.parts[0].mesh.faces[0].baseColor).toEqual([...PROP_PALETTES.arctic.colors.primary.slice(0, 3), 137])
    expect(result.document.parts[1]).toBe(source.parts[1])
    expect(source.parts[0].mesh.faces[0].baseColor).toEqual([20, 30, 40, 137])
  })

  it('keeps mapped and named-material surfaces unchanged and preserves face flags and roles', () => {
    const source = doc()
    const part = source.parts[0]
    const faces = part.mesh.faces.map((face, index) => index === 0
      ? { ...face, materialId: 'named-material', smoothShading: true as const }
      : face)
    const mixed = { ...source, parts: [{ ...part, mesh: { ...part.mesh, faces } }, source.parts[1]] }
    const result = applyPropPalette(mixed, ['body'], 'industrial')
    expect(result.summary.skippedMappedFaces).toBe(1)
    expect(result.document.parts[0].mesh.faces[0]).toEqual(faces[0])
    expect(result.document.parts[0].extras?.[PROP_PALETTE_ROLE_KEY]).toEqual(part.extras?.[PROP_PALETTE_ROLE_KEY])
    expect(result.document.parts[0].mesh.faces[1].smoothShading).toBe(faces[1].smoothShading)
  })

  it('annotates and resolves selected group descendants without including unrelated parts', () => {
    const source = doc()
    const grouped = createProject({
      id: 'groups', name: 'Groups',
      groups: [createGroup({ id: 'root', name: 'Root' }), createGroup({ id: 'child', name: 'Child', parentGroupId: 'root' })],
      parts: [
        { ...source.parts[0], parentGroupId: 'child' },
        { ...source.parts[1], parentGroupId: null },
      ],
    })
    expect(propPalettePartIds(grouped, [], ['root'])).toEqual(['body'])
    expect(inspectPropPalette(grouped, ['body']).changedFaces).toBe(source.parts[0].mesh.faces.length)
  })
})
