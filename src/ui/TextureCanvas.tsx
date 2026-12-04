/**
 * Shared 2D pixel canvas for the active part texture.
 *
 * The canvas draws the same RGBA record the 3D viewport samples, scaled with
 * nearest-neighbour rendering. Pointer gestures resolve the displayed pixel to
 * a mapped face slot and send the resulting `StrokeSample` through the same
 * stroke callbacks the 3D brush uses, so both views update live and share one
 * undo history. The selected face's UV loop and slot are outlined on top.
 */

import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import type {
  MappedFace,
  ProjectDocument,
  TextureRecord,
} from '../editor/document'
import type { StrokeSample } from '../paint/stroke'
import {
  clampTextureZoom,
  displayPointToImagePoint,
  faceSlotOutline,
  faceUvPolygonPixels,
  resolveFaceAtImagePixel,
  texturePagesForPart,
} from './textureCanvasGeometry'

export interface TextureCanvasProps {
  document: ProjectDocument
  partId: string | null
  selectedFaceId: string | null
  onPaintStart: (sample: StrokeSample) => void
  onPaintSample: (sample: StrokeSample) => void
  onPaintEnd: () => void
  onPaintCancel: () => void
}

export default function TextureCanvas({
  document,
  partId,
  selectedFaceId,
  onPaintStart,
  onPaintSample,
  onPaintEnd,
  onPaintCancel,
}: TextureCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const documentRef = useRef(document)
  const partIdRef = useRef(partId)
  const textureRef = useRef<TextureRecord | null>(null)
  const onPaintStartRef = useRef(onPaintStart)
  const onPaintSampleRef = useRef(onPaintSample)
  const onPaintEndRef = useRef(onPaintEnd)
  const onPaintCancelRef = useRef(onPaintCancel)
  const cleanupRef = useRef<(() => void) | null>(null)
  const paintingRef = useRef<number | null>(null)

  documentRef.current = document
  partIdRef.current = partId
  onPaintStartRef.current = onPaintStart
  onPaintSampleRef.current = onPaintSample
  onPaintEndRef.current = onPaintEnd
  onPaintCancelRef.current = onPaintCancel

  const pages = partId === null ? [] : texturePagesForPart(document, partId)
  const pageKey = pages.map((page) => page.id).join('\u0000')
  const [activeTextureId, setActiveTextureId] = useState<string | null>(null)
  const [zoom, setZoom] = useState(1)

  const activeTexture =
    pages.find((page) => page.id === activeTextureId) ?? pages[0] ?? null
  textureRef.current = activeTexture
  const activePageIndex =
    activeTexture === null
      ? -1
      : pages.findIndex((page) => page.id === activeTexture.id)

  useEffect(() => {
    setActiveTextureId((current) => {
      if (current !== null && pages.some((page) => page.id === current)) {
        return current
      }
      return pages[0]?.id ?? null
    })
  }, [pageKey])

  useEffect(() => {
    setZoom(1)
  }, [activeTexture?.id, partId])

  useEffect(() => {
    return () => {
      cleanupRef.current?.()
    }
  }, [])

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null || activeTexture === null) {
      return
    }

    canvas.width = activeTexture.width
    canvas.height = activeTexture.height
    const context = canvas.getContext('2d')
    if (context === null) {
      return
    }

    const image = new ImageData(
      new Uint8ClampedArray(activeTexture.pixels),
      activeTexture.width,
      activeTexture.height,
    )
    context.putImageData(image, 0, 0)
  }, [activeTexture])

  let selectedFace: MappedFace | null = null
  if (partId !== null && activeTexture !== null && selectedFaceId !== null) {
    const part = document.parts.find((candidate) => candidate.id === partId)
    const face = part?.mesh.faces.find(
      (candidate) => candidate.id === selectedFaceId,
    )
    if (
      face !== undefined &&
      face.textureId === activeTexture.id &&
      face.slot !== null
    ) {
      selectedFace = face as MappedFace
    }
  }

  const slotRect =
    selectedFace === null ? null : faceSlotOutline(selectedFace)
  const polygonPoints =
    selectedFace === null || activeTexture === null
      ? []
      : faceUvPolygonPixels(
          selectedFace,
          activeTexture.width,
          activeTexture.height,
        )

  const sampleAt = (clientX: number, clientY: number): StrokeSample | null => {
    const canvas = canvasRef.current
    const texture = textureRef.current
    const activePartId = partIdRef.current
    if (canvas === null || texture === null || activePartId === null) {
      return null
    }

    const point = displayPointToImagePoint(
      clientX,
      clientY,
      canvas.getBoundingClientRect(),
      texture.width,
      texture.height,
    )
    if (point === null) {
      return null
    }

    const face = resolveFaceAtImagePixel(
      documentRef.current,
      activePartId,
      texture.id,
      point.x,
      point.y,
    )
    if (face === null) {
      return null
    }

    return {
      textureId: texture.id,
      slot: face.slot,
      faceId: face.id,
      x: point.x,
      y: point.y,
    }
  }

  const handlePointerDown = (
    event: ReactPointerEvent<HTMLCanvasElement>,
  ): void => {
    if (
      event.button !== 0 ||
      event.isPrimary === false ||
      paintingRef.current !== null
    ) {
      return
    }

    const sample = sampleAt(event.clientX, event.clientY)
    if (sample === null) {
      return
    }

    event.preventDefault()
    const pointerId = event.pointerId
    const canvas = event.currentTarget
    paintingRef.current = pointerId
    if (canvas.setPointerCapture !== undefined) {
      canvas.setPointerCapture(pointerId)
    }
    onPaintStartRef.current(sample)

    let finished = false
    const cleanup = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      if (canvas.hasPointerCapture(pointerId)) {
        canvas.releasePointerCapture(pointerId)
      }
      if (paintingRef.current === pointerId) {
        paintingRef.current = null
      }
      if (cleanupRef.current === cleanup) {
        cleanupRef.current = null
      }
    }
    const finish = (cancelled: boolean): void => {
      if (finished) {
        return
      }
      finished = true
      cleanup()
      if (cancelled) {
        onPaintCancelRef.current()
      } else {
        onPaintEndRef.current()
      }
    }
    const onMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) {
        return
      }
      moveEvent.preventDefault()
      const next = sampleAt(moveEvent.clientX, moveEvent.clientY)
      if (next !== null) {
        onPaintSampleRef.current(next)
      }
    }
    const onUp = (upEvent: PointerEvent): void => {
      if (upEvent.pointerId !== pointerId) {
        return
      }
      finish(false)
    }
    const onCancel = (cancelEvent: PointerEvent): void => {
      if (cancelEvent.pointerId !== pointerId) {
        return
      }
      finish(true)
    }

    cleanupRef.current = () => finish(true)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>): void => {
    event.preventDefault()
    setZoom((current) =>
      clampTextureZoom(current + (event.deltaY < 0 ? 1 : -1)),
    )
  }

  const displayWidth =
    activeTexture === null ? 0 : activeTexture.width * zoom
  const displayHeight =
    activeTexture === null ? 0 : activeTexture.height * zoom
  const polygon =
    polygonPoints.length === 0
      ? ''
      : polygonPoints
          .map((point) => `${point.x.toFixed(3)},${point.y.toFixed(3)}`)
          .join(' ')

  return (
    <section
      className="texture-canvas-panel"
      aria-label="2D texture canvas"
      data-texture-canvas=""
      data-texture-id={activeTexture?.id ?? ''}
      data-page-index={activePageIndex}
      data-page-count={pages.length}
      data-zoom={zoom}
      data-selected-face-id={selectedFace?.id ?? ''}
      data-selected-slot={selectedFace?.slot ?? ''}
      data-selected-slot-x={slotRect?.x ?? ''}
      data-selected-slot-y={slotRect?.y ?? ''}
      data-selected-slot-width={slotRect?.width ?? ''}
      data-selected-slot-height={slotRect?.height ?? ''}
    >
      <div className="texture-canvas-heading">
        <h2>2D Texture</h2>
        {activeTexture !== null && (
          <span className="texture-canvas-size">
            {activeTexture.width} × {activeTexture.height}
          </span>
        )}
      </div>

      {activeTexture === null ? (
        <p className="texture-canvas-empty">
          {partId === null
            ? 'Select a part with a paint texture.'
            : 'This part has no paint texture yet. Add a primitive to allocate one.'}
        </p>
      ) : (
        <>
          {pages.length > 1 && (
            <div
              className="texture-canvas-pages"
              role="group"
              aria-label="Texture pages"
            >
              <span className="texture-canvas-page-label">
                Page {activePageIndex + 1} / {pages.length}
              </span>
              {pages.map((page, index) => (
                <button
                  key={page.id}
                  type="button"
                  aria-pressed={page.id === activeTexture.id}
                  data-texture-page={index}
                  onClick={() => setActiveTextureId(page.id)}
                >
                  {index + 1}
                </button>
              ))}
            </div>
          )}

          <div
            className="texture-canvas-scroll"
            onWheel={handleWheel}
            data-texture-scroll=""
          >
            <div
              className="texture-canvas-stage"
              style={{
                width: `${displayWidth}px`,
                height: `${displayHeight}px`,
              }}
            >
              <canvas
                ref={canvasRef}
                className="texture-canvas-image"
                aria-label="Texture pixels"
                data-image-width={activeTexture.width}
                data-image-height={activeTexture.height}
                onPointerDown={handlePointerDown}
              />
              {(selectedFace !== null || polygon !== '') && (
                <svg
                  className="texture-canvas-outline"
                  viewBox={`0 0 ${activeTexture.width} ${activeTexture.height}`}
                  preserveAspectRatio="none"
                  data-texture-outline=""
                >
                  {slotRect !== null && (
                    <rect
                      x={slotRect.x}
                      y={slotRect.y}
                      width={slotRect.width}
                      height={slotRect.height}
                      className="texture-slot-outline"
                      data-slot-outline=""
                    />
                  )}
                  {polygon !== '' && (
                    <polygon
                      points={polygon}
                      className="texture-face-outline"
                      data-face-outline=""
                    />
                  )}
                </svg>
              )}
            </div>
          </div>

          <div className="texture-canvas-controls">
            <button
              type="button"
              aria-label="Zoom out texture"
              data-texture-zoom-out=""
              onClick={() => setZoom((current) => clampTextureZoom(current - 1))}
            >
              −
            </button>
            <span className="texture-canvas-zoom" data-texture-zoom="">
              ×{zoom}
            </span>
            <button
              type="button"
              aria-label="Zoom in texture"
              data-texture-zoom-in=""
              onClick={() => setZoom((current) => clampTextureZoom(current + 1))}
            >
              +
            </button>
            <span className="texture-canvas-hint">
              Nearest-neighbour · click a mapped slot to paint
            </span>
          </div>
        </>
      )}
    </section>
  )
}
