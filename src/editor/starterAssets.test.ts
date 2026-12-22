import { describe, expect, it } from 'vitest'
import { validateProjectDocument } from './document'
import { STARTER_ASSET_VERSION, STARTER_IDS, createStarterDocument } from './starterAssets'
import { EditorSession } from './session'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'

describe('versioned starter scenes', () => {
  it('builds validated editable cart, robot and storefront scenes', () => {
    expect([...STARTER_IDS]).toEqual(['cart', 'robot', 'storefront'])
    for (const id of STARTER_IDS) {
      const document = createStarterDocument(id)
      expect(validateProjectDocument(document)).toEqual([])
      expect(document.parts.length).toBeGreaterThanOrEqual(8)
      expect(document.groups).toHaveLength(1)
      expect(document.groups[0]?.name).toBe(document.name)
      expect(document.assetExtras?.starter).toEqual({ version: STARTER_ASSET_VERSION, id })
      expect(new EditorSession(document).revision).toBe(0)
    }
  })

  it.each(STARTER_IDS)('is deterministic and independent for %s', (id) => {
    const first = createStarterDocument(id)
    const second = createStarterDocument(id)
    expect(second).toEqual(first)
    expect(second).not.toBe(first)
    expect(second.parts[0]).not.toBe(first.parts[0])
    second.parts[0]!.name = 'Changed copy'
    expect(first.parts[0]?.name).not.toBe('Changed copy')
  })

  it.each(STARTER_IDS)('survives native project archive round trip for %s', (id) => {
    const document = createStarterDocument(id)
    const reopened = decodeProjectArchive(encodeProjectArchive(document))
    expect(reopened.parts).toEqual(document.parts)
    expect(reopened.groups).toEqual(document.groups)
    expect(reopened.assetExtras).toEqual(document.assetExtras)
    expect(reopened.presentation).toEqual(document.presentation)
  })
})
