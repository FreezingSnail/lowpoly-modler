import type { ProjectDocument } from '../editor/document'
import {
  planGifExport,
  GIF_FRAME_STEPS,
  type GifExportPlan,
} from '../export/gifPlan'
import { openGifCaptureSession } from '../export/gifRenderer'
import { openGifEncoderSession } from '../export/gifEncoderWorker'
import { buildGifQueueItems, type GifQueueItemSpec } from '../ui/gifQueue'
import { bytesToBase64 } from './sceneRender'
import { SceneExportError, type SceneExportResult } from './sceneExport'

const CHUNK = 4 * 1024 * 1024
const MAX_BYTES = 128 * 1024 * 1024
const LABEL_HEIGHT = 24
type Args = Record<string, unknown>
interface Artifact {
  filename: string
  byteLength: number
  cameraId?: string
  clipId?: string
}
export interface GifStatus {
  ok: true
  format: 'gif'
  outcome: 'pending' | 'ready' | 'canceled' | 'busy'
  revision: number
  requestId: string
  completed: number
  total: number
  artifacts?: Artifact[]
  artifactIndex?: number
  filename?: string
  mediaType?: 'image/gif'
  byteLength?: number
  offset?: number
  nextOffset?: number | null
  gif?: string
}
interface Cell {
  plan: GifExportPlan
  camera: GifQueueItemSpec
  frames: Uint8Array[]
}
function invalid(message: string): never {
  throw new SceneExportError('invalid-arguments', message)
}
function sizeError(): never {
  throw new SceneExportError(
    'scene-too-large',
    'GIF job exceeds limits. Reduce dimensions, sample count or selection.',
  )
}
function ids(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > 16 ||
    value.some((id) => typeof id !== 'string' || !id.trim()) ||
    new Set(value).size !== value.length
  ) {
    invalid('Select 1–16 distinct ids per list.')
  }
  return value
}
function fields(input: Args, allowed: string[]) {
  if (Object.keys(input).some((field) => !allowed.includes(field)))
    invalid('Unexpected GIF argument.')
}
function prepare(doc: ProjectDocument, input: Args) {
  fields(input, [
    'format',
    'baseRevision',
    'clipIds',
    'cameraIds',
    'output',
    'width',
    'height',
    'repeat',
    'frameStep',
    'background',
  ])
  const {
    output = 'individual',
    width = 512,
    height = 288,
    frameStep = 1,
    repeat = true,
    background = 'transparent',
  } = input
  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    typeof frameStep !== 'number' ||
    !GIF_FRAME_STEPS.some((n) => n === frameStep) ||
    typeof repeat !== 'boolean' ||
    !['individual', 'grid', 'both'].some((mode) => mode === output)
  )
    invalid('Invalid GIF settings.')
  if (
    background !== 'transparent' &&
    (!Array.isArray(background) ||
      background.length !== 3 ||
      background.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
  )
    invalid('Expected transparent or RGB bytes.')
  const clipIds = ids(input.clipIds)
  const cameraIds = ids(input.cameraIds)
  if (clipIds.length * cameraIds.length > 16) sizeError()
  const cameras = cameraIds.map((id) => {
    const camera = doc.cameras?.find((item) => item.id === id)
    if (!camera)
      throw new SceneExportError(
        'unknown-camera',
        'Select an existing saved camera.',
      )
    return camera
  })
  const cells: Cell[] = []
  let total = 0
  for (const clipId of clipIds) {
    const clip = doc.clips.find((item) => item.id === clipId)
    if (!clip)
      throw new SceneExportError('unknown-clip', 'Select an existing clip.')
    if (clip.endFrame / frameStep > 4096) sizeError()
    let plan: GifExportPlan
    try {
      plan = planGifExport(doc, clipId, {
        width,
        height,
        frameStep,
        repeat,
        background:
          background === 'transparent'
            ? { kind: 'transparent' }
            : { kind: 'solid', color: background as [number, number, number] },
      })
    } catch {
      invalid('Invalid animation, GIF dimensions or timing.')
    }
    const queue = buildGifQueueItems({
      projectName: doc.name,
      clipName: clip.name,
      clip,
      cameras,
      selectedCameraIds: cameraIds,
    })
    for (const camera of queue) {
      cells.push({ plan, camera, frames: [] })
      total += plan.frameCount
    }
  }
  const columns = cameras.length
  const rows = clipIds.length
  const longest = cells.reduce((a, b) =>
    a.plan.totalDelayCs >= b.plan.totalDelayCs ? a : b,
  ).plan
  const gridWidth = columns * width
  const gridHeight = rows * (height + LABEL_HEIGHT)
  const gridPixels = gridWidth * gridHeight
  if (total * width * height > 100_000_000 || total > 8192) sizeError()
  if (output !== 'individual') {
    if (
      width < 96 ||
      gridPixels > 4_194_304 ||
      gridPixels * longest.frameCount > 200_000_000
    )
      sizeError()
    total += longest.frameCount
  }
  return { cells, columns, longest, output, gridWidth, gridHeight, total }
}
type Batch = ReturnType<typeof prepare>

function label(cell: Cell): Uint8Array {
  const canvas = document.createElement('canvas')
  canvas.width = cell.plan.width
  canvas.height = LABEL_HEIGHT
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Missing 2D context')
  ctx.fillStyle = '#182939'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.fillStyle = '#effafa'
  ctx.font = 'bold 13px sans-serif'
  ctx.fillText(
    cell.plan.clip.name + '  /  ' + cell.camera.cameraName,
    8,
    17,
    canvas.width - 16,
  )
  return new Uint8Array(
    ctx.getImageData(0, 0, canvas.width, canvas.height).data.buffer,
  )
}

// All clips start at tick zero, use one sampling step and hold on their final
// sample until the longest row ends. No simultaneous WebGL contexts are needed.
function gridReader(batch: Batch) {
  const {
    cells,
    columns,
    longest: { width, height },
    gridWidth,
    gridHeight,
  } = batch
  const labels = cells.map(label)
  return (index: number) => {
    const rgba = new Uint8Array(gridWidth * gridHeight * 4)
    cells.forEach(({ frames }, i) => {
      const pixels = frames[Math.min(index, frames.length - 1)]
      const x = (i % columns) * width
      const y = Math.floor(i / columns) * (height + LABEL_HEIGHT)
      for (let line = 0; line < height + LABEL_HEIGHT; line++) {
        const header = line < LABEL_HEIGHT
        const src = header ? labels[i] : pixels
        const start = (header ? line : line - LABEL_HEIGHT) * width * 4
        rgba.set(
          src.subarray(start, start + width * 4),
          ((y + line) * gridWidth + x) * 4,
        )
      }
    })
    return rgba
  }
}

interface Job {
  status: GifStatus
  control: AbortController
  files: Uint8Array[]
  error?: SceneExportError
}
async function run(
  job: Job,
  doc: ProjectDocument,
  batch: Batch,
  current: () => boolean,
) {
  const { signal } = job.control
  function check() {
    signal.throwIfAborted()
    if (!current())
      throw new SceneExportError(
        'stale-revision',
        'Scene changed during GIF export.',
      )
  }
  const artifacts: Artifact[] = []
  let retained = 0
  async function encode(
    plan: GifExportPlan,
    read: (index: number) => Uint8Array,
    meta: Omit<Artifact, 'byteLength'>,
    width = plan.width,
    height = plan.height,
    countFrames = false,
  ) {
    check()
    const frame = (i: number) => ({
      width,
      height,
      rgba: read(i),
      delayCs: plan.delaysCs[i],
    })
    const n = Math.min(4, plan.frameCount)
    const palette = Array.from({ length: n }, (_, i) =>
      frame(Math.floor((i * plan.frameCount) / n)),
    )
    const encoder = await openGifEncoderSession(palette, {
      repeat: plan.repeat,
      signal,
      alphaPolicy: plan.alphaPolicy,
      transparent: plan.background.kind === 'transparent',
      background:
        plan.background.kind === 'solid' ? plan.background.color : undefined,
    })
    try {
      for (let i = 0; i < plan.frameCount; i++) {
        check()
        await encoder.waitForCapacity()
        await encoder.submitFrame(frame(i))
        if (countFrames) job.status.completed++
        if (retained + encoder.encodedFrameByteLength > MAX_BYTES) sizeError()
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      const bytes = await encoder.finish()
      retained += bytes.length
      if (retained > MAX_BYTES) sizeError()
      artifacts.push({ ...meta, byteLength: bytes.length })
      job.files.push(bytes)
    } finally {
      encoder.close()
    }
  }
  for (const cell of batch.cells) {
    check()
    const { camera, plan, frames } = cell
    const meta = {
      filename: artifacts.length + 1 + '-' + camera.filename,
      cameraId: camera.cameraId,
      clipId: plan.clipId,
    }
    const capture = await openGifCaptureSession(
      {
        document: doc,
        clip: plan.clip,
        plan,
        source: camera.source,
        hiddenPartIds: new Set(),
        headingDegrees: 0,
        tiltDegrees: 0,
        ditheredLighting: true,
      },
      { signal },
    )
    try {
      if (batch.output === 'individual') {
        // Stream each cell directly when no joined image needs its pixels.
        await encode(
          plan,
          (i) => capture.captureSample(i),
          meta,
          plan.width,
          plan.height,
          true,
        )
        continue
      }
      for (let i = 0; i < plan.frameCount; i++) {
        check()
        frames.push(capture.captureSample(i))
        job.status.completed++
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
    } finally {
      capture.dispose()
    }
    if (batch.output !== 'grid') {
      // Worker submission transfers ownership. Preserve source pixels for the grid.
      await encode(plan, (i) => frames[i].slice(), meta)
    }
  }
  if (batch.output !== 'individual') {
    await encode(
      batch.longest,
      gridReader(batch),
      { filename: 'animation-grid.gif' },
      batch.gridWidth,
      batch.gridHeight,
      true,
    )
  }
  check()
  job.status.artifacts = artifacts
  job.status.outcome = 'ready'
}

/** One bounded job per live editor. A new start replaces a completed job. */
export function createGifExporter() {
  let job: Job | undefined
  function poll(input: Args, active: Job): GifStatus {
    fields(input, [
      'format',
      'baseRevision',
      'requestId',
      'cancel',
      'artifactIndex',
      'offset',
    ])
    const { artifactIndex, offset = 0, cancel = false } = input
    if (
      typeof cancel !== 'boolean' ||
      (cancel && artifactIndex !== undefined) ||
      (artifactIndex === undefined && input.offset !== undefined)
    )
      invalid('Invalid GIF poll.')
    if (cancel) {
      active.control.abort()
      active.files.length = 0
      job = undefined
      return { ...active.status, outcome: 'canceled' }
    }
    if (active.error) throw active.error
    if (artifactIndex === undefined) return { ...active.status }
    if (
      typeof artifactIndex !== 'number' ||
      !Number.isInteger(artifactIndex) ||
      typeof offset !== 'number' ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      active.status.outcome !== 'ready'
    )
      invalid('Poll for ready before reading an artifact.')
    const bytes = active.files[artifactIndex]
    if (!bytes || offset >= bytes.length)
      invalid('Unknown GIF artifact or offset.')
    const end = Math.min(offset + CHUNK, bytes.length)
    return {
      ...active.status,
      artifactIndex,
      mediaType: 'image/gif',
      filename: active.status.artifacts![artifactIndex].filename,
      byteLength: bytes.length,
      offset,
      nextOffset: end === bytes.length ? null : end,
      gif: bytesToBase64(bytes.subarray(offset, end)),
    }
  }
  return (
    input: Args,
    revision: number,
    doc: ProjectDocument,
    current: () => boolean,
  ): SceneExportResult => {
    try {
      if (
        !Number.isSafeInteger(input.baseRevision) ||
        Number(input.baseRevision) < 0
      )
        invalid('Invalid revision.')
      if ('requestId' in input) {
        if (!job || job.status.requestId !== input.requestId)
          invalid('Unknown GIF request.')
        if (
          input.baseRevision !== job.status.revision ||
          (job.status.revision !== revision && input.cancel !== true)
        ) {
          throw new SceneExportError(
            'stale-revision',
            'Scene changed during GIF export.',
          )
        }
        return poll(input, job)
      }
      if (input.baseRevision !== revision)
        throw new SceneExportError(
          'stale-revision',
          'Inspect the current scene.',
        )
      if (job?.status.outcome === 'pending' && !job.error)
        return { ...job.status, outcome: 'busy' }
      const batch = prepare(doc, input)
      const active: Job = {
        status: {
          format: 'gif',
          ok: true,
          outcome: 'pending',
          revision,
          requestId: 'gif-' + crypto.randomUUID(),
          total: batch.total,
          completed: 0,
        },
        control: new AbortController(),
        files: [],
      }
      job = active
      void run(active, doc, batch, current).catch((error) => {
        active.files.length = 0
        active.error =
          error instanceof SceneExportError
            ? error
            : new SceneExportError(
                'export-failed',
                'Could not render or encode GIF.',
              )
      })
      return { ...active.status }
    } catch (error) {
      if (error instanceof SceneExportError)
        return { ok: false, code: error.code, message: error.message }
      return {
        ok: false,
        code: 'invalid-arguments',
        message: 'Invalid GIF request.',
      }
    }
  }
}
