import { encodeGifSheet } from './gifSheet'
import { planGifExport } from './gifPlan'
import { openGifCaptureSession, type GifCaptureSession, type GifCaptureSnapshot, type GifRenderOptions } from './gifRenderer'

/** All cells share a static camera. Shorter clips hold their final pose. */
export async function exportRegisteredGifSheet(snapshot: GifCaptureSnapshot, options: GifRenderOptions) {
  const { document: project, source, hiddenPartIds } = snapshot
  if (source?.kind !== 'camera' || source.animated) throw Error('Choose a static saved camera for the sheet.')
  if (project.clips.length > 12) throw Error('The desktop sheet supports up to twelve clips.')
  const columns = Math.min(4, project.clips.length)
  const tickDelayCs = Math.max(4, Math.round(100 / snapshot.plan.effectiveFps))
  const ticks = Math.max(...project.clips.map(clip => Math.round(clip.endFrame * 100 / (24 * tickDelayCs)))) + 1
  const pixels = Math.floor(256 * 1024 ** 2 / (4 * ticks * columns * Math.ceil(project.clips.length / columns)))
  const aspect = snapshot.plan.height / snapshot.plan.width
  const width = Math.min(256, snapshot.plan.width, Math.floor(Math.sqrt(pixels / aspect)))
  const height = Math.min(Math.round(width * aspect), Math.floor(pixels / width))
  if (width < 96 || height < 48) throw Error('For readable labels, increase cell size or reduce the frame rate.')
  if (height > 320) throw Error('Use a wider camera gate for the sheet.')
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) throw Error('Cannot draw GIF labels.')
  const sessions = new Map<string, GifCaptureSession>()
  try {
    const result = await encodeGifSheet({
      clips: project.clips.map(clip => ({ id: clip.id, label: clip.name, endFrame: clip.endFrame })),
      columns, cellWidth: width, cellHeight: height,
      tickDelayCs,
      signal: options.signal, repeat: snapshot.plan.repeat, maxBytes: 20_000_000,
      onProgress(completed, total) { options.onProgress?.({ stage: 'capture', completed, total }) },
      async renderCell(item, frame) {
        let session = sessions.get(item.id)
        if (!session) {
          const clip = project.clips.find(clip => clip.id === item.id)!
          const plan = planGifExport(project, clip.id, { width, height, frameStep: snapshot.plan.frameStep }, hiddenPartIds)
          session = await openGifCaptureSession({ ...snapshot, clip, plan, source }, { signal: options.signal })
          sessions.set(item.id, session)
        }
        const pixels = session.captureFrame(frame)
        context.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0)
        context.fillStyle = '#13202d'
        context.fillRect(0, 0, width, 20)
        context.fillStyle = '#ffffff'
        context.font = 'bold 12px sans-serif'
        context.fillText(item.label, 6, 14, width - 12)
        return new Uint8Array(context.getImageData(0, 0, width, height).data.buffer)
      },
    })
    return result.bytes
  } finally {
    for (const session of sessions.values()) session.dispose()
  }
}
