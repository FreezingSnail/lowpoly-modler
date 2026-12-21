import { describe, expect, it } from 'vitest'
import { encodeGifSheet } from './gifSheet'

describe('encodeGifSheet', () => {
  it('composes eight ordered clips into a four by two sheet under the byte cap', async () => {
    const clips = Array.from({ length: 8 }, (_, index) => ({ id: `c${index}`, label: `Clip ${index}`, endFrame: 6 }))
    const seen: Array<[string, number]> = []
    const result = await encodeGifSheet({
      clips, columns: 4, cellWidth: 4, cellHeight: 3, tickDelayCs: 4, maxBytes: 20_000_000,
      renderCell: async (clip, frame) => {
        seen.push([clip.label, frame])
        const pixels = new Uint8Array(4 * 3 * 4)
        for (let i = 0; i < pixels.length; i += 4) {
          pixels[i] = Number(clip.id.slice(1)) * 20
          pixels[i + 3] = 255
        }
        return pixels
      },
    })
    expect(result.width).toBe(16)
    expect(result.height).toBe(6)
    expect(result.clipIds).toEqual(clips.map((clip) => clip.id))
    expect(result.frameCount).toBe(7)
    expect(result.delaysCs).toEqual(Array(7).fill(4))
    expect(seen.slice(0, 8).map(([label]) => label)).toEqual(clips.map((clip) => clip.label))
    expect(result.bytes.length).toBeLessThan(20_000_000)
  })

  it('rejects cancellation and byte budget overflow without returning a partial artifact', async () => {
    const controller = new AbortController()
    controller.abort()
    const spec = {
      clips: [{ id: 'one', label: 'One', endFrame: 0 }], columns: 1,
      cellWidth: 2, cellHeight: 2, tickDelayCs: 10, maxBytes: 1,
      renderCell: async () => new Uint8Array(16).fill(255),
    }
    await expect(encodeGifSheet({ ...spec, signal: controller.signal })).rejects.toThrow(/canceled/)
    await expect(encodeGifSheet({ ...spec, renderCell: async () => new Uint8Array(16).fill(255), signal: undefined }))
      .rejects.toThrow(/exceeding maxBytes/)
  })
})
