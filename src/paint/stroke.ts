/**
 * Shared pencil and eraser stroke transactions for the 3D and 2D paint inputs.
 *
 * Both surfaces reduce a pointer sample to the same small record: the texture
 * page, the targeted face slot, and a continuous image pixel coordinate. This
 * module owns the gesture state between those samples. It copies each touched
 * texture page once, stamps brush footprints into the copy, and publishes
 * complete document previews through the editor session, so a stroke that
 * crosses several atlas slots or pages still commits as one undo step.
 *
 * Pixel writes are clipped to the intersection of the face slot and the image.
 * A sample whose texel falls outside its slot is skipped without changing the
 * document. Erasing resolves the face's `baseColor` and writes those RGBA
 * bytes, restoring the slot's allocated colour.
 */

import type {
  MappedFace,
  ProjectDocument,
  Rgba,
  TextureRecord,
} from '../editor/document'
import type { EditorSession } from '../editor/session'
import {
  brushPixelRect,
  containsPixel,
  imagePixelRect,
  intersectPixelRects,
  rasterLine,
  slotPixelRect,
  toPixelPoint,
  type PixelPoint,
} from './pixelCoordinates'

export type StrokeTool = 'pencil' | 'eraser'

/**
 * One paint input sample. Coordinates are upper-left image pixels; the texel
 * containing `(x, y)` receives the brush.
 */
export interface StrokeSample {
  /** Texture page being painted. */
  textureId: string
  /** Document slot allocated to the targeted face. */
  slot: number
  /** Mapped face owning the slot; erasing restores its base colour. */
  faceId: string
  x: number
  y: number
}

export interface StrokeOptions {
  tool: StrokeTool
  /** Pencil colour. Ignored by the eraser, which uses the face base colour. */
  color: Rgba
  /** Square brush edge in whole pixels. Defaults to one texel. */
  brushSize?: number
}

interface PreparedSample {
  texture: TextureRecord
  face: MappedFace
  point: PixelPoint
}

/**
 * Pure stroke accumulator over an immutable document baseline. The editor
 * session publishes {@link document} as a preview after every changed sample.
 */
export class PaintStroke {
  private readonly baseline: ProjectDocument
  private readonly tool: StrokeTool
  private readonly color: Rgba
  private readonly brushSize: number
  private readonly workingPixels = new Map<string, Uint8Array>()
  private last: { key: string; point: PixelPoint } | null = null
  private dirty = false

  constructor(document: ProjectDocument, options: StrokeOptions) {
    if (options.tool !== 'pencil' && options.tool !== 'eraser') {
      throw new Error('stroke tool must be "pencil" or "eraser"')
    }
    if (!isRgba(options.color)) {
      throw new Error('stroke colour must be four integers in the 0-255 range')
    }

    const brushSize = options.brushSize ?? 1
    if (!Number.isSafeInteger(brushSize) || brushSize < 1) {
      throw new Error('brush size must be a positive integer')
    }

    this.baseline = document
    this.tool = options.tool
    this.color = options.color
    this.brushSize = brushSize
  }

  /** Document snapshot including every change made during this stroke. */
  get document(): ProjectDocument {
    if (!this.dirty) {
      return this.baseline
    }

    return {
      ...this.baseline,
      textures: this.baseline.textures.map((texture) => {
        const pixels = this.workingPixels.get(texture.id)
        return pixels === undefined ? texture : { ...texture, pixels }
      }),
    }
  }

  /** Whether any texel changed so far. */
  get changed(): boolean {
    return this.dirty
  }

  /**
   * Add one sampled pointer position. Returns whether any texel changed.
   * Samples outside the targeted slot are skipped safely.
   */
  addSample(sample: StrokeSample): boolean {
    const prepared = this.prepare(sample)
    if (prepared === null) {
      return false
    }

    const color = this.tool === 'eraser' ? prepared.face.baseColor : this.color
    const key = `${prepared.texture.id}\u0000${prepared.face.slot}`
    const centers =
      this.last !== null && this.last.key === key
        ? rasterLine(this.last.point, prepared.point)
        : [prepared.point]

    let changed = false
    for (const center of centers) {
      if (this.stamp(prepared.texture, prepared.face.slot, color, center)) {
        changed = true
      }
    }

    // A face or page switch starts fresh at the next sample; continuous
    // interpolation is only for consecutive samples on the same slot.
    this.last = { key, point: prepared.point }
    if (changed) {
      this.dirty = true
    }
    return changed
  }

  private prepare(sample: StrokeSample): PreparedSample | null {
    const texture = this.baseline.textures.find(
      (candidate) => candidate.id === sample.textureId,
    )
    if (texture === undefined) {
      throw new Error(`Cannot paint unknown texture "${sample.textureId}"`)
    }

    const face = findMappedFace(this.baseline, sample.faceId)
    if (face.textureId !== sample.textureId || face.slot !== sample.slot) {
      throw new Error(
        `Paint target for face "${sample.faceId}" does not match texture "${sample.textureId}" slot ${sample.slot}`,
      )
    }

    const point = toPixelPoint(sample.x, sample.y)
    if (
      !containsPixel(slotPixelRect(face.slot), point) ||
      !containsPixel(imagePixelRect(texture.width, texture.height), point)
    ) {
      return null
    }

    return { texture, face, point }
  }

  private stamp(
    texture: TextureRecord,
    slot: number,
    color: Rgba,
    center: PixelPoint,
  ): boolean {
    const slotRect = slotPixelRect(slot)
    const imageRect = imagePixelRect(texture.width, texture.height)
    const withinSlot = intersectPixelRects(
      brushPixelRect(center, this.brushSize),
      slotRect,
    )
    if (withinSlot === null) {
      return false
    }

    const bounds = intersectPixelRects(withinSlot, imageRect)
    if (bounds === null) {
      return false
    }

    let pixels = this.workingPixels.get(texture.id)
    if (pixels === undefined) {
      pixels = texture.pixels.slice()
      this.workingPixels.set(texture.id, pixels)
    }

    let changed = false
    for (let y = bounds.y; y < bounds.y + bounds.height; y += 1) {
      for (let x = bounds.x; x < bounds.x + bounds.width; x += 1) {
        const offset = (y * texture.width + x) * 4
        if (
          pixels[offset] === color[0] &&
          pixels[offset + 1] === color[1] &&
          pixels[offset + 2] === color[2] &&
          pixels[offset + 3] === color[3]
        ) {
          continue
        }

        pixels[offset] = color[0]
        pixels[offset + 1] = color[1]
        pixels[offset + 2] = color[2]
        pixels[offset + 3] = color[3]
        changed = true
      }
    }

    return changed
  }
}

/**
 * Session-bound stroke. Constructing it opens an editor transaction; every
 * changed sample publishes a live preview; `commit` records one undo step and
 * `cancel` restores the exact starting bytes.
 */
export class StrokeTransaction {
  private readonly session: EditorSession
  private readonly stroke: PaintStroke
  private state: 'active' | 'committed' | 'cancelled' = 'active'

  constructor(session: EditorSession, options: StrokeOptions) {
    this.stroke = new PaintStroke(session.document, options)
    this.session = session
    session.begin()
  }

  /** Whether the gesture can still receive samples. */
  get isActive(): boolean {
    return this.state === 'active'
  }

  /** Whether any texel changed so far. */
  get changed(): boolean {
    return this.stroke.changed
  }

  /** Add a sample and publish a preview when the pixels changed. */
  addSample(sample: StrokeSample): boolean {
    this.requireActive()
    const changed = this.stroke.addSample(sample)
    if (changed) {
      const document = this.stroke.document
      this.session.preview(() => document)
    }
    return changed
  }

  /** Finish the stroke as one undo step. */
  commit(): boolean {
    this.requireActive()
    this.state = 'committed'
    return this.session.commit()
  }

  /** Abandon the stroke and restore its exact starting snapshot. */
  cancel(): boolean {
    this.requireActive()
    this.state = 'cancelled'
    return this.session.cancel()
  }

  private requireActive(): void {
    if (this.state !== 'active') {
      throw new Error(`Paint stroke is already ${this.state}`)
    }
  }
}

/** Open a session-bound pencil or eraser stroke. */
export function beginStroke(
  session: EditorSession,
  options: StrokeOptions,
): StrokeTransaction {
  return new StrokeTransaction(session, options)
}

function findMappedFace(
  document: ProjectDocument,
  faceId: string,
): MappedFace {
  for (const part of document.parts) {
    const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
    if (face === undefined) {
      continue
    }
    if (face.textureId === null) {
      throw new Error(`Cannot paint unmapped face "${faceId}"`)
    }
    return face
  }

  throw new Error(`Cannot paint unknown face "${faceId}"`)
}

function isRgba(value: Rgba): boolean {
  return value.every(
    (channel) =>
      Number.isInteger(channel) && channel >= 0 && channel <= 255,
  )
}
