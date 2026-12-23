import { describe, expect, it } from 'vitest'
import { buildProp, builtInProps } from './propCatalog'
import {
  BUILT_IN_CATALOG_PREVIEW_REVISION,
  cachedCatalogGeometryPreview,
  catalogGeometryPreviewCacheSize,
  clearCatalogGeometryPreviewCache,
  projectCatalogGeometryPreview,
} from './catalogGeometryPreview'

describe('built-in catalog geometry previews', () => {
  it('projects all catalog geometry without changing scene data and distinguishes the hand poses', () => {
    const previews = new Map<string, string>()
    for (const entry of builtInProps) {
      const source = buildProp(entry.id)
      const before = structuredClone(source)
      const preview = projectCatalogGeometryPreview(source)
      expect(preview).toMatch(/^data:image\/svg\+xml,/)
      expect(decodeURIComponent(preview)).toContain('<polygon')
      expect(source).toEqual(before)
      previews.set(entry.id, preview)
    }
    expect(new Set(['right-grip-hand', 'left-support-hand', 'open-hand'].map((id) => previews.get(id))).size).toBe(3)
    expect(new Set(['detailed-right-grip', 'detailed-left-support'].map((id) => previews.get(id))).size).toBe(2)
  })

  it('reuses warm cache entries and bounds retained preview strings', () => {
    clearCatalogGeometryPreviewCache()
    const source = buildProp('wheel')
    const first = cachedCatalogGeometryPreview('built-in', 'wheel', BUILT_IN_CATALOG_PREVIEW_REVISION, source)
    const second = cachedCatalogGeometryPreview('built-in', 'wheel', BUILT_IN_CATALOG_PREVIEW_REVISION, source)
    expect(second).toBe(first)
    for (let index = 0; index < 70; index += 1) {
      cachedCatalogGeometryPreview('test', `item-${index}`, 'test-v1', source)
    }
    expect(catalogGeometryPreviewCacheSize()).toBe(64)
    clearCatalogGeometryPreviewCache()
  })

  it('invalidates personal previews when their saved revision changes', () => {
    clearCatalogGeometryPreviewCache()
    const first = cachedCatalogGeometryPreview('my-prop', 'wheel', 'revision-1', buildProp('wheel'))
    const second = cachedCatalogGeometryPreview('my-prop', 'wheel', 'revision-2', buildProp('crate'))
    expect(second).not.toBe(first)
    clearCatalogGeometryPreviewCache()
  })

  it('includes per-part transforms from multipart personal assets', () => {
    const source = buildProp('wheel')
    const before = projectCatalogGeometryPreview(source)
    source.parts[0]!.position.x += 0.35
    expect(projectCatalogGeometryPreview(source)).not.toBe(before)
  })
})
