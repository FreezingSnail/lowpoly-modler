/**
 * Export-only WebM video capture pipeline.
 *
 * Reuses the private capture session, frozen shot/framing snapshot and
 * format-neutral rational sample schedule from the GIF workflow
 * (`openGifCaptureSession`), then streams each captured RGBA frame through
 * `encodeWebmVideo` (WebCodecs VP8/VP9 adapter + pure TypeScript WebM muxer).
 * Nothing touches the live viewport, camera, selection, playhead or editor
 * history, and the capture session is disposed on success, cancellation and
 * failure alike.
 *
 * Background handling: WebM video has no alpha channel, so every frame is
 * alpha-composited onto an explicit opaque background before encoding. Solid
 * backgrounds use the chosen color; the dialog's transparent choice composites
 * onto a fixed opaque black (`DEFAULT_WEBM_OPAQUE_BACKGROUND`), documented and
 * surfaced in the dialog. Capture itself still renders with a transparent
 * clear so the same pre-encode RGBA feeds every format.
 *
 * Timing comes only from the shared schedule through `webmFrameTiming`
 * (cumulative millisecond boundaries from `startSeconds`, never source frame
 * indices). Output is one non-looping presentation pass; the container carries
 * no loop metadata. Only compressed chunk payloads are held until muxing, the
 * decoder queue is bounded (default 2 outstanding frames), VideoFrames are
 * released per frame, and the returned bytes are always a completed muxed
 * WebM file — never a raw chunk stream.
 *
 * Runtime capability is probed asynchronously and checked before any capture
 * session or renderer is allocated; unsupported targets fail with the probe's
 * actionable message and GIF fallback instead of falling back to a static
 * image.
 */

import {
  DEFAULT_WEBM_OPAQUE_BACKGROUND,
  encodeWebmVideo,
  probeWebmVideoSupport,
  validateWebmDimensions,
  webmFrameTiming,
  type WebmCapabilityProbeOptions,
  type WebmOpaqueBackground,
  type WebmSourceFrame,
  type WebmVideoCapability,
  type WebmVideoCodec,
  type WebmVideoEncodeMetrics,
  type WebmVideoRuntime,
  type WebmVideoScheduleLike,
} from './webmVideoEncoder'
import type { GifBackground } from './gifPlan'
import {
  openGifCaptureSession,
  type GifCaptureSnapshot,
  type GifExportPhaseMetrics,
  type GifExportProgress,
  type GifRenderOptions,
} from './gifRenderer'

export {
  DEFAULT_WEBM_OPAQUE_BACKGROUND,
  WEBM_CODEC_IDS,
  WEBM_CODEC_STRINGS,
  WEBM_VIDEO_CONTAINER,
  WEBM_VIDEO_EXTENSION,
  WEBM_VIDEO_FALLBACK_MESSAGE,
  WEBM_VIDEO_FORMAT,
  WEBM_VIDEO_LOOP,
  WEBM_VIDEO_MIME_TYPE,
  probeWebmVideoSupport,
  validateWebmDimensions,
  webmFrameTiming,
  webmVideoFileName,
  type WebmVideoCapability,
  type WebmVideoCodec,
  type WebmVideoRuntime,
} from './webmVideoEncoder'

/**
 * Opaque background color used when the dialog's transparent background is
 * combined with WebM video (no alpha): composites onto black.
 */
export const WEBM_TRANSPARENT_OPAQUE_BACKGROUND: WebmOpaqueBackground =
  DEFAULT_WEBM_OPAQUE_BACKGROUND

/** Resolve the explicit opaque composite color for a dialog background choice. */
export function webmOpaqueBackgroundFor(
  background: GifBackground,
): WebmOpaqueBackground {
  if (background.kind === 'solid') {
    return [
      background.color[0],
      background.color[1],
      background.color[2],
    ] as const
  }
  return WEBM_TRANSPARENT_OPAQUE_BACKGROUND
}

/** Injectable seams and format options for the WebM video pipeline. */
export interface WebmRenderOptions {
  /** Cancel before probe, between frames and during encoding. */
  readonly signal?: AbortSignal
  readonly onProgress?: (progress: GifExportProgress) => void
  /** Accepted for parity with GIF/APNG options; WebM reports no phase data. */
  readonly onPhaseMetrics?: (metrics: GifExportPhaseMetrics) => void
  /** Test seam, mirroring the GIF/APNG capture's renderer factory. */
  readonly rendererFactory?: GifRenderOptions['rendererFactory']
  /** Pre-probed runtime capability; omitted probes WebCodecs before capture. */
  readonly capability?: WebmVideoCapability
  /** Injectable WebCodecs runtime; production uses `globalThis`. */
  readonly runtime?: WebmVideoRuntime
  /** Restrict codec selection (VP8 or VP9); omitted tries VP8 then VP9. */
  readonly codec?: WebmVideoCodec
  /** Target bitrate in bits per second (encoder default is bounded). */
  readonly bitrate?: number
  /** Keyframe cadence in frames; defaults to one per second. */
  readonly keyframeIntervalFrames?: number
  /** Bounded outstanding encoder queue: 1 or 2 (default 2). */
  readonly maxQueueSize?: number
  /** Optional tighter job limits for tests and callers. */
  readonly maxFrames?: number
  readonly maxEncodedBytes?: number
  /** Optional probe overrides forwarded to `probeWebmVideoSupport`. */
  readonly probeOptions?: Omit<
    WebmCapabilityProbeOptions,
    'runtime' | 'width' | 'height' | 'frameRate' | 'preferredCodecs'
  >
  /** Observability hook for encode metrics. */
  readonly onMetrics?: (metrics: WebmVideoEncodeMetrics) => void
}

function abortError(): Error {
  const error = new Error('WebM video capture cancelled.')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw abortError()
  }
}

interface ValidatedWebmPlan {
  readonly width: number
  readonly height: number
  readonly frameCount: number
  readonly durationSeconds: number
  readonly effectiveFps: number
}

function validateWebmPlan(
  snapshot: GifCaptureSnapshot,
  options: WebmRenderOptions,
): ValidatedWebmPlan {
  const { plan } = snapshot
  const { width, height } = validateWebmDimensions(plan.width, plan.height)
  if (
    !Array.isArray(plan.schedule.samples) ||
    plan.schedule.samples.length === 0
  ) {
    throw new Error('Cannot export a WebM video without scheduled frames.')
  }
  // Validates the full shared schedule, frame/duration bounds and millisecond
  // representability before capability probe or capture allocation.
  const timing = webmFrameTiming(plan.schedule as WebmVideoScheduleLike, {
    ...(options.maxFrames === undefined
      ? {}
      : { maxFrames: options.maxFrames }),
  })
  if (snapshot.document.parts.length === 0) {
    throw new Error(
      'This project has no parts to export. Add a part before exporting a WebM video.',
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
  return {
    width,
    height,
    frameCount: timing.frameCount,
    durationSeconds: timing.durationMs / 1000,
    effectiveFps: plan.effectiveFps,
  }
}

/**
 * Resolve capability before allocating a capture session or renderer.
 * Returns the selected codec; unsupported runtimes throw the probe's clear
 * pre-render message (which includes the animated-GIF fallback).
 */
export async function resolveWebmRenderCapability(
  options: WebmRenderOptions,
  plan: Pick<ValidatedWebmPlan, 'width' | 'height' | 'effectiveFps'>,
): Promise<WebmVideoCapability> {
  const capability =
    options.capability !== undefined
      ? options.capability
      : await probeWebmVideoSupport({
          ...(options.runtime === undefined
            ? {}
            : { runtime: options.runtime }),
          ...(options.probeOptions ?? {}),
          width: plan.width,
          height: plan.height,
          frameRate: plan.effectiveFps,
          ...(options.bitrate === undefined
            ? {}
            : { bitrate: options.bitrate }),
          ...(options.codec === undefined
            ? {}
            : { preferredCodecs: [options.codec] }),
        })
  if (
    !capability.supported ||
    capability.codec === undefined ||
    capability.codecString === undefined
  ) {
    throw new Error(capability.message)
  }
  if (options.codec !== undefined && capability.codec !== options.codec) {
    throw new Error(
      `WebM video codec ${options.codec} was requested but capability selected ${capability.codec}. ${capability.fallback}`,
    )
  }
  return capability
}

/**
 * Capture every planned sample from one private session and stream it into
 * the WebCodecs + WebM muxer pipeline. `onProgress` reports capture and encode
 * frames with the same shapes as the GIF/APNG/WebP pipelines. Capability,
 * dimensions (even sides), timing, job bounds and visible parts are validated
 * before the capture session opens. Cancellation rejects with `AbortError`,
 * releases captured and encoded buffers, closes the encoder and disposes the
 * capture session (including its renderer/render target), leaving no output.
 */
export async function exportAnimationWebm(
  snapshot: GifCaptureSnapshot,
  options: WebmRenderOptions = {},
): Promise<Uint8Array> {
  throwIfAborted(options.signal)
  const validated = validateWebmPlan(snapshot, options)
  const capability = await resolveWebmRenderCapability(options, validated)
  throwIfAborted(options.signal)

  const gifOptions: GifRenderOptions = {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.rendererFactory === undefined
      ? {}
      : { rendererFactory: options.rendererFactory }),
  }
  const { plan } = snapshot
  const total = validated.frameCount
  const background = webmOpaqueBackgroundFor(plan.background)
  const selectedCodec = options.codec ?? capability.codec
  if (selectedCodec === undefined) {
    throw new Error(
      `WebM video codec capability is missing. ${capability.fallback}`,
    )
  }
  const session = await openGifCaptureSession(snapshot, gifOptions)
  try {
    const frames: AsyncIterable<WebmSourceFrame> = {
      async *[Symbol.asyncIterator](): AsyncGenerator<WebmSourceFrame> {
        for (let index = 0; index < total; index += 1) {
          throwIfAborted(options.signal)
          const rgba = session.captureSample(index)
          options.onProgress?.({
            stage: 'capture',
            completed: index + 1,
            total,
          })
          throwIfAborted(options.signal)
          yield {
            rgba,
            width: session.width,
            height: session.height,
          }
        }
      },
    }
    return await encodeWebmVideo(
      {
        width: validated.width,
        height: validated.height,
        schedule: plan.schedule as WebmVideoScheduleLike,
        background,
        codec: selectedCodec,
        capability,
        ...(options.bitrate === undefined
          ? {}
          : { bitrate: options.bitrate }),
        ...(options.keyframeIntervalFrames === undefined
          ? {}
          : { keyframeIntervalFrames: options.keyframeIntervalFrames }),
        ...(options.maxQueueSize === undefined
          ? {}
          : { maxQueueSize: options.maxQueueSize }),
        ...(options.maxFrames === undefined
          ? {}
          : { maxFrames: options.maxFrames }),
        ...(options.maxEncodedBytes === undefined
          ? {}
          : { maxEncodedBytes: options.maxEncodedBytes }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.runtime === undefined
          ? {}
          : { runtime: options.runtime }),
        ...(options.onMetrics === undefined
          ? {}
          : { onMetrics: options.onMetrics }),
        onProgress: (completedFrames, totalFrames) => {
          options.onProgress?.({
            stage: 'encode',
            completed: completedFrames,
            total: totalFrames,
          })
        },
      },
      frames,
    )
  } finally {
    session.dispose()
  }
}
