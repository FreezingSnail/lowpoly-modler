import { describe, expect, it } from 'vitest'
import { captureNativeProp, checkPropLibrary, createPropThumbnail, getProp, importPropBackup, listSessionProps, saveSessionProp, updateSessionProp } from './propLibrary'
import { createPart, createProject } from '../editor/document'
import { capturePropFragment } from '../editor/propFragment'

describe('propLibrary', () => {
  it('reports missing IndexedDB as unavailable rather than claiming durable storage', async () => {
    const factory = {
      open: () => { throw new Error('profile disabled') },
    } as unknown as IDBFactory
    const result = await checkPropLibrary({ indexedDB: factory })
    expect(result.available).toBe(false)
    expect(result.message).toContain('profile disabled')
  })

  it('surfaces a profile storage failure without misreporting a missing record', async () => {
    const factory = { open: () => { throw new Error('profile disabled') } } as unknown as IDBFactory
    await expect(getProp('missing', { indexedDB: factory })).rejects.toThrow('profile disabled')
  })

  it('keeps session fallback explicitly in memory and uses revision checks', () => {
    const capture = capturePropFragment(createProject({ parts: [createPart({ id: 'p', name: 'Part' })] }), ['p'], { id: 'session-prop', name: 'Session prop' })
    const first = saveSessionProp(capture)
    expect(first.revision).toBe(1)
    expect(listSessionProps().some((row) => row.id === first.id)).toBe(true)
    const favorite = updateSessionProp(first.id, first.revision, { favorite: true })
    expect(favorite.favorite).toBe(true)
    expect(() => updateSessionProp(first.id, first.revision, { favorite: false })).toThrow('changed')
  })

  it('creates safe SVG thumbnails from only the isolated prop document', () => {
    const document = createProject({ parts: [createPart({ id: 'p', name: 'Part', mesh: { vertices: [{ id: 'a', position: { x: 0, y: 0, z: 0 } }, { id: 'b', position: { x: 1, y: 2, z: 0 } }], faces: [] } })] })
    const thumbnail = createPropThumbnail(document)
    expect(thumbnail).toContain('<svg')
    expect(thumbnail).toContain('<polygon')
    expect(thumbnail).not.toContain('script')
  })

  it('decodes native prop archives and rejects malformed backup metadata before storage access', () => {
    const source = createProject({ parts: [createPart({ id: 'part', name: 'Part' })] })
    const captured = capturePropFragment(source, ['part'], { id: 'native-source', name: 'Native source' })
    const imported = captureNativeProp(captured.bytes, 'Imported wheel', ['wheel'])
    expect(imported.metadata.name).toBe('Imported wheel')
    expect(imported.metadata.tags).toEqual(['wheel'])
    expect(imported.document.parts).toHaveLength(1)
    const bytes = new TextEncoder().encode(JSON.stringify({ format: 'lowpoly-prop-backup', version: 1, metadata: { id: 'bad', name: 'Bad' }, bytes: [256] }))
    return expect(importPropBackup(bytes, { indexedDB: { open: () => { throw new Error('must reject before opening') } } as unknown as IDBFactory })).rejects.toMatchObject({ code: 'invalid-backup' })
  })
})
