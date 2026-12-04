import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  GLB_FILE_EXTENSION,
  downloadGlbBytes,
  glbFileName,
} from './exportFile'

describe('glbFileName', () => {
  it('uses the project name with the glb extension', () => {
    expect(GLB_FILE_EXTENSION).toBe('.glb')
    expect(glbFileName('Storefront')).toBe('Storefront.glb')
  })

  it('sanitizes path and reserved characters', () => {
    expect(glbFileName('  ../my:project?"<>|  ')).toBe(
      '-my-project-.glb',
    )
  })

  it('falls back when the name has no usable base', () => {
    expect(glbFileName('   ')).toBe('project.glb')
    expect(glbFileName('...')).toBe('project.glb')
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
  const createObjectURL = vi.fn(() => 'blob:test-glb')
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

describe('downloadGlbBytes', () => {
  it('saves the bytes as a named model/gltf-binary download', () => {
    const stubs = installBrowserStubs()
    const bytes = new Uint8Array([1, 2, 3]).buffer

    downloadGlbBytes(bytes, 'Storefront.glb')

    expect(stubs.blobs).toHaveLength(1)
    expect(stubs.blobs[0].parts).toEqual([bytes])
    expect(stubs.blobs[0].options).toEqual({ type: 'model/gltf-binary' })
    expect(stubs.createObjectURL).toHaveBeenCalledWith(stubs.blobs[0])
    expect(stubs.anchor.href).toBe('blob:test-glb')
    expect(stubs.anchor.download).toBe('Storefront.glb')
    expect(stubs.anchor.rel).toBe('noopener')
    expect(stubs.append).toHaveBeenCalledWith(stubs.anchor)
    expect(stubs.events).toEqual(['click', 'remove'])
    expect(stubs.revokeObjectURL).toHaveBeenCalledWith('blob:test-glb')
  })
})
