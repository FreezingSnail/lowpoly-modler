/**
 * Export-only APNG capture pipeline.
 *
 * Reuses the private capture session, frozen shot/framing snapshot and
 * format-neutral rational sample schedule from the GIF workflow
 * (`openGifCaptureSession`), then streams each captured RGBA frame through
 * `StreamingApngEncoder`. Nothing touches the live viewport, camera,
 * selection, playhead or editor history, and the capture session is disposed
 * on success, cancellation and failure alike.
 *
 * Background handling matches the GIF renderer contract: the capture always
 * renders with a transparent clear, so transparent APNG exports preserve the
 * exact captured RGBA (including partial alpha at edges); solid backgrounds
 * are composited onto the chosen color and written fully opaque. Timing uses
 * the shared schedule's exact rational holds (`apngFrameDelaysFromSchedule`),
 * never floating-point accumulation. Only compressed frame payloads are
 * buffered by the encoder; each captured RGBA buffer is released after push.
 */

import {
  MAX_APNG_DIMENSION,
  MAX_APNG_PIXELS_PER_FRAME,
  MIN_APNG_DIMENSION,
  StreamingApngEncoder,
  apngFrameDelaysFromSchedule,
  type ApngDelay,
  type ApngRgbaFrame,
} from './apngEncoder'
import {
  openGifCaptureSession,
  type GifCaptureSnapshot,
  type GifRenderOptions,
} from './gifRenderer'

function abortError(): Error {
  const error = new Error('APNG capture cancelled.')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw abortError()
  }
}

function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

/**
 * Composite top-left RGBA pixels onto one solid background color in place,
 * producing opaque pixels. Uses the same channel math as GIF solid
 * composition so both formats agree on foreground/background blending.
 */
export function compositeRgbaOntoBackground(
  rgba: Uint8Array,
  background: readonly [number, number, number],
): void {
  if (!(rgba instanceof Uint8Array)) {
    throw new TypeError('APNG background composition requires a Uint8Array.')
  }
  if (rgba.length % 4 !== 0) {
    throw new RangeError(
      `RGBA buffer length ${rgba.length} is not a whole number of pixels.`,
    )
  }
  if (
    !Array.isArray(background) ||
    background.length !== 3 ||
    !background.every(
      (channel) =>
        Number.isInteger(channel) && channel >= 0 && channel <= 255,
    )
  ) {
    throw new RangeError(
      'APNG solid background color must be three integer channels from 0 to 255.',
    )
  }
  for (let offset = 0; offset < rgba.length; offset += 4) {
    const alpha = rgba[offset + 3]
    if (alpha === 255) {
      continue
    }
    const weight = alpha / 255
    const inverse = 1 - weight
    rgba[offset] = Math.round(rgba[offset] * weight + background[0] * inverse)
    rgba[offset + 1] = Math.round(
      rgba[offset + 1] * weight + background[1] * inverse,
    )
    rgba[offset + 2] = Math.round(
      rgba[offset + 2] * weight + background[2] * inverse,
    )
    rgba[offset + 3] = 255
  }
}

function validateApngPlan(
  snapshot: GifCaptureSnapshot,
): readonly ApngDelay[] {
  const { plan } = snapshot
  const width = plan.width
  const height = plan.height
  for (const [axis, value] of [
    ['width', width],
    ['height', height],
  ] as const) {
    if (
      !Number.isSafeInteger(value) ||
      value < MIN_APNG_DIMENSION ||
      value > MAX_APNG_DIMENSION
    ) {
      throw new RangeError(
        `APNG ${axis} must be an integer from ${MIN_APNG_DIMENSION} to ${MAX_APNG_DIMENSION} px; received ${String(value)}.`,
      )
    }
  }
  if (width * height > MAX_APNG_PIXELS_PER_FRAME) {
    throw new RangeError(
      `A ${width} x ${height} APNG frame exceeds the ${MAX_APNG_PIXELS_PER_FRAME}-pixel per-frame limit.`,
    )
  }
  if (plan.schedule.samples.length === 0) {
    throw new Error('Cannot export an APNG without scheduled frames.')
  }
  // Validates the full rational schedule and fcTL representability before
  // any capture session or GPU resource is allocated.
  const delays = apngFrameDelaysFromSchedule(plan.schedule)
  if (snapshot.document.parts.length === 0) {
    throw new Error(
      'This project has no parts to export. Add a part before exporting an APNG.',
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
  return delays
}

/**
 * Capture every planned sample from one private session and stream it into
 * the APNG encoder. `onProgress` reports capture frames and encode frames
 * with the same shapes as the GIF pipeline. Cancellation rejects with
 * `AbortError`, drops buffered compressed frames and disposes the capture
 * session (including its renderer/render target), leaving no output.
 */
export async function exportAnimationApng(
  snapshot: GifCaptureSnapshot,
  options: GifRenderOptions = {},
): Promise<Uint8Array> {
  throwIfAborted(options.signal)
  const delays = validateApngPlan(snapshot)
  const { plan } = snapshot
  const total = plan.schedule.samples.length
  const session = await openGifCaptureSession(snapshot, options)
  let encoder: StreamingApngEncoder | null = null
  try {
    encoder = new StreamingApngEncoder({
      repeat: plan.repeat,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      totalFrames: total,
      onProgress: (completed, totalFrames) => {
        if (totalFrames !== null) {
          options.onProgress?.({
            stage: 'encode',
            completed,
            total: totalFrames,
          })
        }
      },
    })
    const activeEncoder = encoder
    for (let index = 0; index < total; index += 1) {
      throwIfAborted(options.signal)
      const rgba = session.captureSample(index)
      if (plan.background.kind === 'solid') {
        compositeRgbaOntoBackground(rgba, plan.background.color)
      }
      options.onProgress?.({
        stage: 'capture',
        completed: index + 1,
        total,
      })
      throwIfAborted(options.signal)
      const frame: ApngRgbaFrame = {
        rgba,
        width: session.width,
        height: session.height,
        delay: delays[index],
      }
      activeEncoder.push(frame)
      // Yield between frames so cancellation and UI updates stay responsive.
      await nextTask()
    }
    throwIfAborted(options.signal)
    return activeEncoder.finish()
  } finally {
    encoder?.cancel()
    session.dispose()
  }
}
