import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  SPRITE_SHEET_FILE_EXTENSION,
  downloadSpriteSheetPng,
  spriteSheetFileName,
} from './spriteSheetFile'

describe('spriteSheetFileName', () => {
  it('appends the sprite suffix to the project name', () => {
    expect(SPRITE_SHEET_FILE_EXTENSION).toBe('-sprites.png')
    expect(spriteSheetFileName('Storefront')).toBe('Storefront-sprites.png')
  })

  it('sanitizes path and reserved characters', () => {
    expect(spriteSheetFileName('  ../my:project?"<>|  ')).toBe(
      '-my-project--sprites.png',
    )
  })

  it('falls back when the name has no usable base', () => {
    expect(spriteSheetFileName('   ')).toBe('project-sprites.png')
    expect(spriteSheetFileName('...')).toBe('project-sprites.png')
  })
})

interface BrowserStubs {
  anchor: {
    href: string
    download: string
    rel: string
    click: () => void
    remove: () => void
  }
  events: string[]
  append: ReturnType<typeof vi.fn>
  createObjectURL: ReturnType<typeof vi.fn>
  revokeObjectURL: ReturnType<typeof vi.fn>
  blobs: Array<{ parts: unknown; options: unknown }>
}

function installBrowserStubs(): BrowserStubs {
  const events: string[] = []
  const anchor = {
    href: '',
    download: '',
    rel: '',
    click: () => events.push('click'),
    remove: () => events.push('remove'),
  }
  const append = vi.fn()
  const createObjectURL = vi.fn(() => 'blob:test-sprites')
  const revokeObjectURL = vi.fn()
  const blobs: Array<{ parts: unknown; options: unknown }> = []

  class TestBlob {
    parts: unknown
    options: unknown

    constructor(parts: unknown, options: unknown) {
      this.parts = parts
      this.options = options
      blobs.push(this)
    }
  }

  vi.stubGlobal('Blob', TestBlob)
  vi.stubGlobal('URL', { createObjectURL, revokeObjectURL })
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      expect(tag).toBe('a')
      return anchor
    },
    body: { append },
  })

  return { anchor, events, append, createObjectURL, revokeObjectURL, blobs }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('downloadSpriteSheetPng', () => {
  it('saves an independently owned copy as a named image/png download', () => {
    const stubs = installBrowserStubs()
    const bytes = new Uint8Array([137, 80, 78, 71])

    downloadSpriteSheetPng(bytes, 'Storefront-sprites.png')

    expect(stubs.blobs).toHaveLength(1)
    const part = (stubs.blobs[0].parts as ArrayBuffer[])[0]
    expect(Array.from(new Uint8Array(part))).toEqual([137, 80, 78, 71])
    expect(part).not.toBe(bytes.buffer)
    expect(stubs.blobs[0].options).toEqual({ type: 'image/png' })
    expect(stubs.createObjectURL).toHaveBeenCalledWith(stubs.blobs[0])
    expect(stubs.anchor.href).toBe('blob:test-sprites')
    expect(stubs.anchor.download).toBe('Storefront-sprites.png')
    expect(stubs.anchor.rel).toBe('noopener')
    expect(stubs.append).toHaveBeenCalledWith(stubs.anchor)
    expect(stubs.events).toEqual(['click', 'remove'])
    expect(stubs.revokeObjectURL).toHaveBeenCalledWith('blob:test-sprites')
  })
})
