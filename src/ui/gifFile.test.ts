import { afterEach, describe, expect, it, vi } from 'vitest'
import { downloadGif, gifExportFileName } from './gifFile'

describe('gifExportFileName', () => {
  it('builds sanitized project-clip .gif names', () => {
    expect(gifExportFileName('Storefront', 'Walk Cycle')).toBe(
      'Storefront-Walk Cycle.gif',
    )
    expect(gifExportFileName('  ../my:project  ', '...')).toBe(
      '-my-project-clip.gif',
    )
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
  const createObjectURL = vi.fn(() => 'blob:test-gif')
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
      if (tag !== 'a') {
        throw new Error(`unexpected element "${tag}"`)
      }
      return anchor
    },
    body: { append },
  })

  return { anchor, events, append, createObjectURL, revokeObjectURL, blobs }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('downloadGif', () => {
  it('saves an independently owned copy as an image/gif download', () => {
    const stubs = installBrowserStubs()
    const bytes = new Uint8Array([71, 73, 70, 56])

    downloadGif(bytes, 'Storefront-Walk Cycle.gif')

    expect(stubs.blobs).toHaveLength(1)
    const part = (stubs.blobs[0].parts as ArrayBuffer[])[0]
    expect(Array.from(new Uint8Array(part))).toEqual([71, 73, 70, 56])
    expect(part).not.toBe(bytes.buffer)
    expect(stubs.blobs[0].options).toEqual({ type: 'image/gif' })
    expect(stubs.anchor.download).toBe('Storefront-Walk Cycle.gif')
    expect(stubs.events).toEqual(['click', 'remove'])
    expect(stubs.revokeObjectURL).toHaveBeenCalledWith('blob:test-gif')
  })
})
