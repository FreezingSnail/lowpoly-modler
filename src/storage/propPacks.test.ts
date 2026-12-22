import { describe, expect, it } from 'vitest'
import { createPart, createProject } from '../editor/document'
import { capturePropFragment } from '../editor/propFragment'
import { importPropCollectionPack, parsePropPack, PROP_PACK_FORMAT, PROP_PACK_VERSION, type PropPack } from './propPacks'

function pack(): PropPack {
  const capture = capturePropFragment(createProject({ parts: [createPart({ id: 'p', name: 'Part' })] }), ['p'], { id: 'pack-prop', name: 'Pack prop' })
  let binary = ''; for (const byte of capture.bytes) binary += String.fromCharCode(byte)
  return { format: PROP_PACK_FORMAT, version: PROP_PACK_VERSION, collection: { id: 'vehicle-kit', name: 'Vehicle Kit' }, entries: [{ metadata: capture.metadata, payloadBase64: btoa(binary) }] }
}

describe('portable prop collection packs', () => {
  it('validates and decodes native payloads before publishing', () => {
    const parsed = parsePropPack(new TextEncoder().encode(JSON.stringify(pack())))
    expect(parsed.collection.name).toBe('Vehicle Kit')
    expect(parsed.captures[0]?.document.parts).toHaveLength(1)
  })

  it('rejects unsupported versions, duplicate IDs and unsafe payload values', () => {
    const unsupported = { ...pack(), version: 2 }
    expect(() => parsePropPack(new TextEncoder().encode(JSON.stringify(unsupported)))).toThrow('unsupported')
    const duplicate = pack(); duplicate.entries.push(duplicate.entries[0]!)
    expect(() => parsePropPack(new TextEncoder().encode(JSON.stringify(duplicate)))).toThrow('duplicate')
    const invalid = pack(); invalid.entries[0]!.payloadBase64 = 'not/base64!'
    expect(() => parsePropPack(new TextEncoder().encode(JSON.stringify(invalid)))).toThrow('encoding is invalid')
  })

  it('validates the full pack before trying any storage writes', async () => {
    const malformed = new TextEncoder().encode(JSON.stringify({ format: PROP_PACK_FORMAT, version: PROP_PACK_VERSION, collection: { id: 'vehicle-kit', name: 'Vehicle Kit' }, entries: [] }))
    await expect(importPropCollectionPack(malformed, { indexedDB: { open: () => { throw new Error('must reject before DB') } } as unknown as IDBFactory })).rejects.toThrow('entry count')
  })
})
