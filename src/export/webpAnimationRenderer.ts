/**
 * Export-only animated WebP capture pipeline.
 *
 * Reuses the private capture session, frozen shot/framing snapshot and
 * format-neutral rational sample schedule from the GIF workflow
 * (`openGifCaptureSession`), then streams each captured RGBA frame through
 * `encodeWebpAnimation` (static canvas WebP frames + pure RIFF/WEBP muxer).
 * Nothing touches the live viewport, camera, selection, playhead or editor
 * history, and the capture session is disposed on success, cancellation and
 * failure alike.
 *
 * Background handling matches the GIF/APNG renderer contract: capture renders
 * with a transparent clear, so transparent WebP exports preserve captured
 * RGBA (including partial alpha at moving edges); solid backgrounds are
 * composited onto the chosen color and encoded fully opaque. Timing uses the
 * shared schedule's exact rational holds through `webpScheduleDurations`
 * (cumulative millisecond boundaries, never floating-point accumulation).
 * Only compressed static frame payloads are buffered by the muxer; each
 * captured RGBA buffer is released after its frame is encoded.
 *
 * Runtime capability is probed asynchronously and checked before any capture
 * session or renderer is allocated; unsupported targets fail with the
 * encoder's actionable message instead of falling back to a static image.
 */

import {
  encodeWebpAnimation,
  probeWebpAnimationCapability,
  requireWebpAnimationSupport,
  resolveWebpAnimationLimits,
  webpScheduleDurations,
  type WebpAnimationCapability,
  type WebpAnimationLimits,
  type WebpBackground,
  type WebpCanvasHost,
  type WebpFrameBlend,
  type WebpFrameDisposal,
  type WebpStaticFrameEncoder,
} from './webpAnimationEncoder'
import {
  openGifCaptureSession,
  type GifCaptureSnapshot,
  type GifExportPhaseMetrics,
  type GifExportProgress,
  type GifRenderOptions,
} from './gifRenderer'

/** Injectable seams and format options for the animated WebP pipeline. */
export interface WebpRenderOptions {
  /** Cancel before probe, between frames and during static encoding. */
  readonly signal?: AbortSignal
  readonly onProgress?: (progress: GifExportProgress) => void
  /** Accepted for parity with GIF options; WebP does not report phase data. */
  readonly onPhaseMetrics?: (metrics: GifExportPhaseMetrics) => void
  /** Test seam, mirroring the GIF/APNG capture's renderer factory. */
  readonly rendererFactory?: GifRenderOptions['rendererFactory']
  /** Pre-probed runtime capability; omitted probes the runtime canvas. */
  readonly capability?: WebpAnimationCapability
  /** Injectable runtime canvas host used for capability probing. */
  readonly host?: WebpCanvasHost | null
  /** Injectable static-frame encoder overriding the probed encoder. */
  readonly encoder?: WebpStaticFrameEncoder | null
  /** Static frame quality from 0 to 100 (encoder default 80). */
  readonly quality?: number
  readonly disposal?: WebpFrameDisposal
  readonly blend?: WebpFrameBlend
  /** Optional limit overrides for bounded jobs and tests. */
  readonly limits?: Partial<WebpAnimationLimits>
}

function abortError(): Error {
  const error = new Error('Animated WebP capture cancelled.')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw abortError()
  }
}

const WEBP_ENCODER_ABSENT_MESSAGE =
  'Animated WebP is unavailable: no static WebP frame encoder was provided. Probe the target canvas capability first, or use GIF export.'

const WEBP_ALPHA_UNAVAILABLE_MESSAGE =
  'Animated WebP transparency is unavailable on this target: the canvas WebP encoder did not preserve alpha. Disable transparency for opaque animated WebP, use GIF export, or use a target with WebP alpha encoding.'

function validateWebpPlan(
  snapshot: GifCaptureSnapshot,
  limits: WebpAnimationLimits,
): { readonly totalFrames: number; readonly pixelsPerFrame: number } {
  const { plan } = snapshot
  const width = plan.width
  const height = plan.height
  for (const [axis, value] of [
    ['width', width],
    ['height', height],
  ] as const) {
    const max = axis === 'width' ? limits.maxWidth : limits.maxHeight
    if (!Number.isSafeInteger(value) || value < 1 || value > max) {
      throw new RangeError(
        `Animated WebP ${axis} must be an integer from 1 to ${max} px; received ${String(value)}.`,
      )
    }
  }
  const pixelsPerFrame = width * height
  if (pixelsPerFrame > limits.maxPixelsPerFrame) {
    throw new RangeError(
      `A ${width} x ${height} animated WebP frame exceeds the ${limits.maxPixelsPerFrame}-pixel per-frame limit.`,
    )
  }
  if (
    !Array.isArray(plan.schedule.samples) ||
    plan.schedule.samples.length === 0
  ) {
    throw new Error('Cannot export an animated WebP without scheduled frames.')
  }
  const totalFrames = plan.schedule.samples.length
  if (totalFrames === 1) {
    throw new Error(
      'Animated WebP requires at least 2 frames; refusing a one-frame animated fallback. Use static WebP or GIF export for a single frame.',
    )
  }
  if (totalFrames > limits.maxFrames) {
    throw new RangeError(
      `Animated WebP job has ${totalFrames} frames, exceeding the ${limits.maxFrames}-frame limit.`,
    )
  }
  const estimatedWork = pixelsPerFrame * totalFrames
  if (estimatedWork > limits.maxEstimatedWork) {
    throw new RangeError(
      `Animated WebP job estimated work ${estimatedWork} pixel-frames exceeds the ${limits.maxEstimatedWork} pixel-frame limit.`,
    )
  }
  // Validate the full rational schedule and 24-bit millisecond representability
  // before any capability probe or capture resource allocation.
  webpScheduleDurations(plan.schedule)
  if (snapshot.document.parts.length === 0) {
    throw new Error(
      'This project has no parts to export. Add a part before exporting an animated WebP.',
    )
  }
  if (
    snapshot.document.parts.every((part) =>
      snapshot.hiddenPartIds.has(part.id),
    )
  ) {
    throw new Error(
      'All parts are hidden. Show at least one part, then export again.',
    )
  }
  return { totalFrames, pixelsPerFrame }
}

/**
 * Probe (or accept an injected) runtime capability before capture and return
 * the usable static-frame encoder. Unsupported targets and missing alpha
 * support throw the encoder's actionable message; no renderer is allocated.
 */
export async function resolveWebpRenderEncoder(
  capability: WebpAnimationCapability | undefined,
  host: WebpCanvasHost | null | undefined,
  options: {
    readonly transparent: boolean
    readonly encoder?: WebpStaticFrameEncoder | null
  },
): Promise<{
  readonly capability: WebpAnimationCapability
  readonly encoder: WebpStaticFrameEncoder
}> {
  const resolvedCapability =
    capability === undefined
      ? await probeWebpAnimationCapability(host)
      : capability
  const capabilityEncoder = requireWebpAnimationSupport(resolvedCapability, {
    transparent: options.transparent,
  })
  if (options.encoder === null) {
    throw new Error(WEBP_ENCODER_ABSENT_MESSAGE)
  }
  if (
    options.transparent &&
    options.encoder !== undefined &&
    options.encoder.alphaSupported === false
  ) {
    throw new Error(WEBP_ALPHA_UNAVAILABLE_MESSAGE)
  }
  return {
    capability: resolvedCapability,
    encoder: options.encoder ?? capabilityEncoder,
  }
}

/**
 * Capture every planned sample from one private session and stream it into
 * the animated WebP encoder. `onProgress` reports capture and encode frames
 * with the same shapes as the GIF/APNG pipelines. Capability, dimensions,
 * timing, one-frame fallback and job bounds are validated before the capture
 * session opens. Cancellation rejects with `AbortError`, drops buffered
 * compressed frames and disposes the capture session (including its
 * renderer/render target), leaving no output.
 */
export async function exportAnimationWebp(
  snapshot: GifCaptureSnapshot,
  options: WebpRenderOptions = {},
): Promise<Uint8Array> {
  throwIfAborted(options.signal)
  const limits = resolveWebpAnimationLimits(options.limits)
  validateWebpPlan(snapshot, limits)
  const transparent = snapshot.plan.background.kind === 'transparent'
  const resolved = await resolveWebpRenderEncoder(
    options.capability,
    options.host,
    {
      transparent,
      ...(options.encoder === undefined ? {} : { encoder: options.encoder }),
    },
  )
  throwIfAborted(options.signal)
  const gifOptions: GifRenderOptions = {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.rendererFactory === undefined
      ? {}
      : { rendererFactory: options.rendererFactory }),
  }
  const { plan } = snapshot
  const total = plan.schedule.samples.length
  const background: WebpBackground =
    plan.background.kind === 'solid'
      ? [
          plan.background.color[0],
          plan.background.color[1],
          plan.background.color[2],
          255,
        ]
      : [0, 0, 0, 0]
  const session = await openGifCaptureSession(snapshot, gifOptions)
  try {
    return await encodeWebpAnimation({
      width: session.width,
      height: session.height,
      schedule: plan.schedule,
      captureFrame: (index) => {
        throwIfAborted(options.signal)
        const rgba = session.captureSample(index)
        options.onProgress?.({
          stage: 'capture',
          completed: index + 1,
          total,
        })
        throwIfAborted(options.signal)
        return rgba
      },
      capability: resolved.capability,
      encoder: resolved.encoder,
      transparent,
      background,
      repeat: plan.repeat,
      limits,
      ...(options.quality === undefined ? {} : { quality: options.quality }),
      ...(options.disposal === undefined
        ? {}
        : { disposal: options.disposal }),
      ...(options.blend === undefined ? {} : { blend: options.blend }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      onProgress: (progress) => {
        options.onProgress?.({
          stage: 'encode',
          completed: progress.completedFrames,
          total: progress.totalFrames,
        })
      },
    })
  } finally {
    session.dispose()
  }
}
