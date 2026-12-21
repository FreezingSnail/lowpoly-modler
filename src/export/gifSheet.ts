import { encodeGif, type GifEncodeOptions, type GifRgbaFrame } from './gifEncoder'

export interface GifSheetClip {
  id: string
  label: string
  endFrame: number
  /** Clip-local frame rate; default 24. */
  fps?: number
}

export interface GifSheetSpec {
  clips: readonly GifSheetClip[]
  columns: number
  cellWidth: number
  cellHeight: number
  tickDelayCs: number
  maxBytes: number
  repeat?: boolean
  transparent?: boolean
  /** Called serially; the returned pixels must be exactly one cell. */
  renderCell: (clip: GifSheetClip, frame: number, signal: AbortSignal) => Promise<Uint8Array>
  signal?: AbortSignal
  onProgress?: (completed: number, total: number) => void
}

export interface GifSheetResult {
  bytes: Uint8Array
  width: number
  height: number
  frameCount: number
  delaysCs: number[]
  clipIds: string[]
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('GIF sheet export canceled', 'AbortError')
}

/** Compose and encode a registered multi-clip GIF sheet with a hard byte cap. */
export async function encodeGifSheet(spec: GifSheetSpec): Promise<GifSheetResult> {
  if (spec.clips.length === 0 || spec.clips.length > 16) throw new Error('GIF sheet needs 1 to 16 clips')
  if (new Set(spec.clips.map((clip) => clip.id)).size !== spec.clips.length) throw new Error('GIF sheet clip ids must be distinct')
  if (!Number.isSafeInteger(spec.columns) || spec.columns < 1 || spec.columns > spec.clips.length ||
      !Number.isSafeInteger(spec.cellWidth) || spec.cellWidth < 1 || !Number.isSafeInteger(spec.cellHeight) || spec.cellHeight < 1 ||
      !Number.isSafeInteger(spec.tickDelayCs) || spec.tickDelayCs < 1 || !Number.isSafeInteger(spec.maxBytes) || spec.maxBytes < 1) {
    throw new Error('invalid GIF sheet dimensions or limits')
  }
  for (const clip of spec.clips) if (!Number.isSafeInteger(clip.endFrame) || clip.endFrame < 0 || !Number.isFinite(clip.fps ?? 24) || (clip.fps ?? 24) <= 0) throw new Error(`invalid endFrame for ${clip.id}`)
  const rows = Math.ceil(spec.clips.length / spec.columns)
  const width = spec.columns * spec.cellWidth
  const height = rows * spec.cellHeight
  const frameCount = Math.max(0, ...spec.clips.map((clip) => Math.round(clip.endFrame / ((clip.fps ?? 24) * spec.tickDelayCs / 100)))) + 1
  const frameBytes = width * height * 4
  if (!Number.isSafeInteger(frameBytes * frameCount) || frameBytes * frameCount > 256 * 1024 * 1024) {
    throw new Error('GIF sheet frame memory exceeds 256 MiB; reduce resolution or frame count')
  }
  const delayCs = spec.tickDelayCs
  const signal = spec.signal ?? new AbortController().signal
  const frames: GifRgbaFrame[] = []
  for (let tick = 0; tick < frameCount; tick += 1) {
    checkAbort(spec.signal)
    const canvas = new Uint8Array(frameBytes)
    for (let index = 0; index < spec.clips.length; index += 1) {
      checkAbort(spec.signal)
      const clip = spec.clips[index]
      const fps = clip.fps ?? 24
      const frame = tick === frameCount - 1 ? clip.endFrame : Math.min(clip.endFrame, Math.round(tick * fps * delayCs / 100))
      const rgba = await spec.renderCell(clip, frame, signal)
      if (rgba.length !== spec.cellWidth * spec.cellHeight * 4) throw new Error(`renderCell for ${clip.id} returned incorrect RGBA byte length`)
      const x = (index % spec.columns) * spec.cellWidth
      const y = Math.floor(index / spec.columns) * spec.cellHeight
      for (let row = 0; row < spec.cellHeight; row += 1) {
        const sourceOffset = row * spec.cellWidth * 4
        const targetOffset = ((y + row) * width + x) * 4
        canvas.set(rgba.subarray(sourceOffset, sourceOffset + spec.cellWidth * 4), targetOffset)
      }
    }
    if (tick % 3 === 0) await new Promise(resolve => setTimeout(resolve, 0))
    frames.push({ rgba: canvas, width, height, delayCs })
    spec.onProgress?.(tick + 1, frameCount)
  }
  checkAbort(spec.signal)
  const options: GifEncodeOptions = {
    repeat: spec.repeat ?? true,
    transparent: spec.transparent ?? true,
    background: [0, 0, 0],
    dither: false,
    ...(spec.signal ? { signal: spec.signal } : {}),
  }
  const bytes = await encodeGif(frames, options)
  checkAbort(spec.signal)
  if (bytes.length > spec.maxBytes) throw new Error(`GIF sheet is ${bytes.length} bytes, exceeding maxBytes ${spec.maxBytes}; reduce resolution, frame rate or colors`)
  return { bytes, width, height, frameCount, delaysCs: frames.map((frame) => frame.delayCs), clipIds: spec.clips.map((clip) => clip.id) }
}
