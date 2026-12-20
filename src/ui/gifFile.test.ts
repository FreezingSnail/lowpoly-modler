import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NamedCameraRecord } from '../editor/document'
import { buildGifQueueItems } from './gifQueue'
import { downloadApng, downloadGif, downloadWebm, downloadWebp, gifExportFileName } from './gifFile'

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

  it('saves an independently owned copy as an image/apng download', () => {
    const stubs = installBrowserStubs()
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])

    downloadApng(bytes, 'Storefront-Walk Cycle.apng')

    expect(stubs.blobs).toHaveLength(1)
    const part = (stubs.blobs[0].parts as ArrayBuffer[])[0]
    expect(Array.from(new Uint8Array(part))).toEqual([0x89, 0x50, 0x4e, 0x47])
    expect(part).not.toBe(bytes.buffer)
    expect(stubs.blobs[0].options).toEqual({ type: 'image/apng' })
    expect(stubs.anchor.download).toBe('Storefront-Walk Cycle.apng')
    expect(stubs.events).toEqual(['click', 'remove'])
    expect(stubs.revokeObjectURL).toHaveBeenCalledWith('blob:test-gif')
  })

  it('saves an independently owned copy as a video/webm download', () => {
    const stubs = installBrowserStubs()
    const bytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])

    downloadWebm(bytes, 'Storefront-Walk Cycle.webm')

    expect(stubs.blobs).toHaveLength(1)
    const part = (stubs.blobs[0].parts as ArrayBuffer[])[0]
    expect(Array.from(new Uint8Array(part))).toEqual([0x1a, 0x45, 0xdf, 0xa3])
    expect(part).not.toBe(bytes.buffer)
    expect(stubs.blobs[0].options).toEqual({ type: 'video/webm' })
    expect(stubs.anchor.download).toBe('Storefront-Walk Cycle.webm')
    expect(stubs.events).toEqual(['click', 'remove'])
    expect(stubs.revokeObjectURL).toHaveBeenCalledWith('blob:test-gif')
  })

  it('saves an independently owned copy as an image/webp download', () => {
    const stubs = installBrowserStubs()
    const bytes = new Uint8Array([0x52, 0x49, 0x46, 0x46])

    downloadWebp(bytes, 'Storefront-Walk Cycle.webp')

    expect(stubs.blobs).toHaveLength(1)
    const part = (stubs.blobs[0].parts as ArrayBuffer[])[0]
    expect(Array.from(new Uint8Array(part))).toEqual([0x52, 0x49, 0x46, 0x46])
    expect(part).not.toBe(bytes.buffer)
    expect(stubs.blobs[0].options).toEqual({ type: 'image/webp' })
    expect(stubs.anchor.download).toBe('Storefront-Walk Cycle.webp')
    expect(stubs.events).toEqual(['click', 'remove'])
    expect(stubs.revokeObjectURL).toHaveBeenCalledWith('blob:test-gif')
  })

  it('keeps browser download semantics for queued camera files with unique sanitized names', () => {
    const stubs = installBrowserStubs()
    const camera = (id: string, name: string): NamedCameraRecord => ({
      id,
      name,
      position: { x: 0, y: 1, z: 5 },
      target: { x: 0, y: 0, z: 0 },
      projection: 'perspective',
      fovDegrees: 45,
    })
    const cameras = [
      camera('camera-a', 'Wide'),
      camera('camera-b', 'Wide'),
      camera('camera-c', '../Dock: Reveal'),
    ]
    const items = buildGifQueueItems({
      projectName: 'Storefront',
      clipName: 'Walk Cycle',
      cameras,
      selectedCameraIds: ['camera-c', 'camera-a', 'camera-b'],
      clip: null,
      timingIdentity: 'timing',
    })
    expect(items.map((item) => item.filename)).toEqual([
      'Storefront-Walk Cycle-Wide-camera-a.gif',
      'Storefront-Walk Cycle-Wide-camera-b.gif',
      'Storefront-Walk Cycle--Dock- Reveal.gif',
    ])
    for (const item of items) {
      downloadGif(new Uint8Array([71, 73, 70, 56, item.cameraId.length]), item.filename)
    }
    expect(stubs.append).toHaveBeenCalledTimes(3)
    expect(stubs.createObjectURL).toHaveBeenCalledTimes(3)
    expect(stubs.revokeObjectURL).toHaveBeenCalledTimes(3)
    expect(stubs.anchor.download).toBe('Storefront-Walk Cycle--Dock- Reveal.gif')
    expect(stubs.events).toEqual([
      'click',
      'remove',
      'click',
      'remove',
      'click',
      'remove',
    ])
    expect(new Set(items.map((item) => item.filename)).size).toBe(3)
    expect(
      items.every((item) => !/[\\/:*?"<>|\u0000-\u001f]/.test(item.filename)),
    ).toBe(true)
  })
})
