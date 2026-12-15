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
import {
  isImportedTexture,
  type MappedFace,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import {
  isPartEditable,
  type PartViewState,
} from '../editor/editability'
import type { EyedropSample } from '../paint/eyedropper'
import type { ShapeDrawRequest, ShapeKind } from '../paint/shapes'
import type { StrokeSample } from '../paint/stroke'
import SheetUvPanel, {
  type SheetUvPreviewPolygon,
} from './SheetUvPanel'
import MaterialInspector from './MaterialInspector'
import {
  clampTextureZoom,
  displayPointToImagePoint,
  faceGuideEmphasis,
  faceSharesUvPixels,
  faceSlotOutline,
  faceUvPolygonPixels,
  fitTextureScale,
  mappedFacesOnTexture,
  resolveFaceAtImagePixel,
  resolveMappedFaceAtImagePixel,
  texturePageLabels,
  texturePagesForPart,
} from './textureCanvasGeometry'

/** Pointer travel that turns a click-only paint tool into a non-action drag. */
const CLICK_TOOL_SLOP_PX = 4

/** Visible height of the scroll viewport, matching the panel CSS. */
const TEXTURE_FIT_MAX_HEIGHT = 262

interface ShapePreview {
  kind: ShapeKind
  partId: string
  faceId: string
  textureId: string
  start: { x: number; y: number }
}

export interface TextureCanvasProps {
  document: ProjectDocument
  partId: string | null
  /** Session-only parts omitted from UV guides and paint targets. */
  hiddenPartIds?: ReadonlySet<string>
  /** Session-only parts that stay visible but reject paint. */
  lockedPartIds?: ReadonlySet<string>
  selectedFaceId: string | null
  /** Face highlighted by the 3D viewport, so both surfaces stay linked. */
  hoveredFaceId?: string | null
  onHoverFace?: (
    face: { partId: string; faceId: string } | null,
  ) => void
  /** Select a face from the 2D canvas without changing any pixels. */
  onInspectFace?: (partId: string, faceId: string) => void
  /** Active paint tool; the eyedropper and fill use click-only gestures. */
  tool:
    | 'pencil'
    | 'eraser'
    | 'eyedropper'
    | 'fill'
    | 'line'
    | 'rectangle'
  /** Report a click-only sample from the visible 2D texture page. */
  onEyedrop?: (sample: EyedropSample) => void
  /** Fill the clicked mapped face with the current paint colour. */
  onFillFace?: (sample: StrokeSample) => void
  /** Commit the second click of a Line or Rectangle Outline gesture. */
  onDrawShape?: (request: Omit<ShapeDrawRequest, 'color'>) => void
  /** Report that the first shape click fixed a face and page. */
  onShapeStart?: (kind: ShapeKind, partId: string) => void
  /** Report a locked or hidden paint target so the panel can explain the block. */
  onBlockedEdit?: (partId: string) => void
  onPaintStart: (sample: StrokeSample) => void
  onPaintSample: (sample: StrokeSample) => void
  onPaintEnd: () => void
  onPaintCancel: () => void
  /** Report the visible 2D texture page so Paint can target it explicitly. */
  onActiveTextureChange?: (textureId: string | null) => void
  /** Multi-face selection for the sheet/UV panel (defaults to the singular face). */
  uvSelectionFaceIds?: readonly string[]
  /** Part selection for the sheet/UV panel (defaults to the active part). */
  uvSelectionPartIds?: readonly string[]
  /** Commit a sheet/UV panel document as one undo step. */
  onApplyUvDocument?: (next: ProjectDocument) => boolean
  /** Session generation; a change resets any active PNG preview. */
  sheetPreviewGeneration?: number
  /** Texture id of the active external live link, if any. */
  sheetPreviewLinkTextureId?: string | null
  /** Report the active alternate-PNG preview payload to the viewport host. */
  onSheetPreviewChange?: (
    preview: {
      textureId: string
      pixels: Uint8Array
      width: number
      height: number
    } | null,
  ) => void
  /**
   * Minimal normal-map actions (7t3.1): import a page-sized RGB/RGBA PNG
   * onto the active page, or remove its layer. Handlers apply one
   * undoable session edit and return an error message (kept intact) or
   * null on success. Omitted = controls hidden.
   */
  onAssignNormalMap?: (textureId: string, bytes: Uint8Array) => string | null
  onRemoveNormalMap?: (textureId: string) => string | null
}

export default function TextureCanvas({
  document,
  partId,
  hiddenPartIds = new Set<string>(),
  lockedPartIds = new Set<string>(),
  selectedFaceId,
  hoveredFaceId = null,
  onHoverFace,
  onInspectFace,
  tool,
  onEyedrop,
  onFillFace,
  onDrawShape,
  onShapeStart,
  onBlockedEdit,
  onPaintStart,
  onPaintSample,
  onPaintEnd,
  onPaintCancel,
  onActiveTextureChange,
  uvSelectionFaceIds,
  uvSelectionPartIds,
  onApplyUvDocument,
  onSheetPreviewChange,
  sheetPreviewGeneration,
  sheetPreviewLinkTextureId = null,
  onAssignNormalMap,
  onRemoveNormalMap,
}: TextureCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const documentRef = useRef(document)
  const partIdRef = useRef(partId)
  const viewStateRef = useRef<PartViewState>({
    hiddenPartIds,
    lockedPartIds,
  })
  const textureRef = useRef<TextureRecord | null>(null)
  const onHoverFaceRef = useRef(onHoverFace)
  const onInspectFaceRef = useRef(onInspectFace)
  const toolRef = useRef(tool)
  const onEyedropRef = useRef(onEyedrop)
  const onFillFaceRef = useRef(onFillFace)
  const onDrawShapeRef = useRef(onDrawShape)
  const onShapeStartRef = useRef(onShapeStart)
  const onBlockedEditRef = useRef(onBlockedEdit)
  const onPaintStartRef = useRef(onPaintStart)
  const onPaintSampleRef = useRef(onPaintSample)
  const onPaintEndRef = useRef(onPaintEnd)
  const onPaintCancelRef = useRef(onPaintCancel)
  const onActiveTextureChangeRef = useRef(onActiveTextureChange)
  const cleanupRef = useRef<(() => void) | null>(null)
  const paintingRef = useRef<number | null>(null)
  const [shapePreview, setShapePreview] = useState<ShapePreview | null>(null)
  const [uvPreview, setUvPreview] = useState<{
    textureId: string
    polygons: SheetUvPreviewPolygon[]
  } | null>(null)
  const [uvWarnings, setUvWarnings] = useState<{
    textureId: string
    polygons: SheetUvPreviewPolygon[]
  } | null>(null)
  const [paintJobPreview, setPaintJobPreview] = useState<{
    textureId: string
    pixels: Uint8Array
    width: number
    height: number
  } | null>(null)
  const paintJobActive = paintJobPreview !== null
  const [shapeCursor, setShapeCursor] = useState<{
    x: number
    y: number
  } | null>(null)
  const [normalMapError, setNormalMapError] = useState<string | null>(null)
  const normalFileRef = useRef<HTMLInputElement | null>(null)
  const shapePreviewRef = useRef<ShapePreview | null>(shapePreview)
  shapePreviewRef.current = shapePreview

  documentRef.current = document
  partIdRef.current = partId
  viewStateRef.current = { hiddenPartIds, lockedPartIds }
  onHoverFaceRef.current = onHoverFace
  onInspectFaceRef.current = onInspectFace
  toolRef.current = tool
  onEyedropRef.current = onEyedrop
  onFillFaceRef.current = onFillFace
  onDrawShapeRef.current = onDrawShape
  onShapeStartRef.current = onShapeStart
  onBlockedEditRef.current = onBlockedEdit
  onPaintStartRef.current = onPaintStart
  onPaintSampleRef.current = onPaintSample
  onPaintEndRef.current = onPaintEnd
  onPaintCancelRef.current = onPaintCancel
  onActiveTextureChangeRef.current = onActiveTextureChange

  const pages = partId === null ? [] : texturePagesForPart(document, partId)
  const pageLabels = texturePageLabels(pages)
  const pageKey = pages.map((page) => page.id).join('\u0000')
  const [activeTextureId, setActiveTextureId] = useState<string | null>(null)
  const [zoom, setZoom] = useState(1)
  const [guidesVisible, setGuidesVisible] = useState(true)
  const [inspectMode, setInspectMode] = useState(false)
  const [fitWidth, setFitWidth] = useState(0)

  const activeTexture =
    pages.find((page) => page.id === activeTextureId) ?? pages[0] ?? null
  textureRef.current = activeTexture
  const activePageIndex =
    activeTexture === null
      ? -1
      : pages.findIndex((page) => page.id === activeTexture.id)
  const activePageLabel =
    activePageIndex >= 0 ? pageLabels[activePageIndex] : null

  useEffect(() => {
    setActiveTextureId((current) => {
      if (current !== null && pages.some((page) => page.id === current)) {
        return current
      }
      return pages[0]?.id ?? null
    })
  }, [pageKey])

  useEffect(() => {
    onActiveTextureChangeRef.current?.(activeTexture?.id ?? null)
  }, [activeTexture?.id])

  useEffect(() => {
    setZoom(1)
  }, [activeTexture?.id])

  // Selecting a face switches the canvas to the image it actually uses. Imported
  // faces and atlas faces can coexist in one part after Make paintable.
  useEffect(() => {
    if (partId === null || selectedFaceId === null) {
      return
    }
    const part = documentRef.current.parts.find(
      (candidate) => candidate.id === partId,
    )
    const face = part?.mesh.faces.find(
      (candidate) => candidate.id === selectedFaceId,
    )
    if (
      face !== undefined &&
      face.textureId !== null &&
      pages.some((page) => page.id === face.textureId)
    ) {
      setActiveTextureId(face.textureId)
    }
  }, [pageKey, partId, selectedFaceId])

  useEffect(() => {
    const scroll = scrollRef.current
    if (scroll === null) {
      return
    }
    const update = (): void => setFitWidth(scroll.clientWidth)
    update()
    if (typeof ResizeObserver === 'undefined') {
      return
    }
    const observer = new ResizeObserver(update)
    observer.observe(scroll)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (shapePreview === null) {
      return
    }
    if (
      tool !== shapePreview.kind ||
      activeTexture?.id !== shapePreview.textureId ||
      selectedFaceId !== shapePreview.faceId ||
      !isPartEditable(shapePreview.partId, { hiddenPartIds, lockedPartIds })
    ) {
      setShapePreview(null)
      setShapeCursor(null)
    }
  }, [
    activeTexture?.id,
    hiddenPartIds,
    lockedPartIds,
    selectedFaceId,
    shapePreview,
    tool,
  ])

  useEffect(() => {
    if (shapePreview === null) {
      return
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) {
        return
      }
      event.preventDefault()
      setShapePreview(null)
      setShapeCursor(null)
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [shapePreview])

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

    // While an alternate-PNG preview is active on this texture, the
    // canvas backdrop shows the preview pixels; the document record
    // underneath is never touched.
    const previewPixels =
      paintJobPreview !== null &&
      paintJobPreview.textureId === activeTexture.id
        ? paintJobPreview.pixels
        : activeTexture.pixels
    const image = new ImageData(
      new Uint8ClampedArray(previewPixels),
      activeTexture.width,
      activeTexture.height,
    )
    context.putImageData(image, 0, 0)
  }, [activeTexture, paintJobPreview])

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

  // Guides show every face mapped into the active image, across all parts, so
  // the shared atlas reads as one combined layout. Hidden session parts leave
  // their guides behind with the 3D viewport.
  const mappedFaces =
    activeTexture === null
      ? []
      : mappedFacesOnTexture(document, activeTexture.id, hiddenPartIds)
  const guideFaces = [...mappedFaces].sort((left, right) => {
    const rank = (faceId: string): number => {
      const emphasis = faceGuideEmphasis(
        faceId,
        selectedFaceId,
        hoveredFaceId,
      )
      return emphasis === 'selected' ? 2 : emphasis === 'hovered' ? 1 : 0
    }
    return rank(left.face.id) - rank(right.face.id)
  })

  const importedTexture =
    activeTexture !== null && isImportedTexture(activeTexture)
  // Imported images have no fixed slot; their only on-image guide is the UV
  // loop at source resolution.
  const slotRect =
    selectedFace === null || importedTexture || activeTexture === null
      ? null
      : faceSlotOutline(selectedFace, activeTexture)
  const polygonPoints =
    selectedFace === null || activeTexture === null
      ? []
      : faceUvPolygonPixels(
          selectedFace,
          activeTexture.width,
          activeTexture.height,
        )
  const selectedSharesUv =
    selectedFace !== null &&
    activeTexture !== null &&
    faceSharesUvPixels(document, activeTexture.id, selectedFace.id)

  const activePartEditable =
    partId !== null &&
    isPartEditable(partId, { hiddenPartIds, lockedPartIds })
  const partHasFaceOnActiveTexture =
    partId !== null &&
    activeTexture !== null &&
    (document.parts
      .find((part) => part.id === partId)
      ?.mesh.faces.some((face) => face.textureId === activeTexture.id) ??
      false)

  const imagePointAt = (
    clientX: number,
    clientY: number,
  ): { x: number; y: number } | null => {
    const canvas = canvasRef.current
    const texture = textureRef.current
    if (canvas === null || texture === null) {
      return null
    }
    return displayPointToImagePoint(
      clientX,
      clientY,
      canvas.getBoundingClientRect(),
      texture.width,
      texture.height,
    )
  }

  const inspectTargetAt = (clientX: number, clientY: number) => {
    const texture = textureRef.current
    const point = imagePointAt(clientX, clientY)
    if (texture === null || point === null) {
      return null
    }
    return resolveMappedFaceAtImagePixel(
      documentRef.current,
      texture.id,
      point.x,
      point.y,
      viewStateRef.current.hiddenPartIds,
    )
  }

  const sampleAt = (clientX: number, clientY: number): StrokeSample | null => {
    // Painting is disabled while an alternate-PNG preview is active:
    // strokes must never hit the real sheet pixels through the preview.
    if (paintJobActive) {
      return null
    }
    const canvas = canvasRef.current
    const texture = textureRef.current
    const activePartId = partIdRef.current
    if (canvas === null || texture === null || activePartId === null) {
      return null
    }
    if (!isPartEditable(activePartId, viewStateRef.current)) {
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
      origin: '2d',
    }
  }

  const handlePointerMove = (
    event: ReactPointerEvent<HTMLCanvasElement>,
  ): void => {
    if (paintingRef.current !== null) {
      return
    }
    if (shapePreviewRef.current !== null) {
      const point = imagePointAt(event.clientX, event.clientY)
      if (point !== null) {
        setShapeCursor(point)
      }
    }
    const target = inspectTargetAt(event.clientX, event.clientY)
    onHoverFaceRef.current?.(
      target === null
        ? null
        : { partId: target.partId, faceId: target.face.id },
    )
  }

  const handlePointerLeave = (): void => {
    if (paintingRef.current === null) {
      onHoverFaceRef.current?.(null)
    }
  }

  const sampleVisiblePageAt = (
    clientX: number,
    clientY: number,
  ): EyedropSample | null => {
    const texture = textureRef.current
    const point = imagePointAt(clientX, clientY)
    if (texture === null || point === null) {
      return null
    }
    return { textureId: texture.id, x: point.x, y: point.y }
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

    if (inspectMode) {
      const target = inspectTargetAt(event.clientX, event.clientY)
      if (target !== null) {
        event.preventDefault()
        onInspectFaceRef.current?.(target.partId, target.face.id)
      }
      return
    }

    if (toolRef.current === 'line' || toolRef.current === 'rectangle') {
      const texture = textureRef.current
      const point = imagePointAt(event.clientX, event.clientY)
      if (
        texture === null ||
        point === null ||
        onDrawShapeRef.current === undefined
      ) {
        return
      }

      const activePreview = shapePreviewRef.current
      if (activePreview !== null) {
        if (activePreview.textureId !== texture.id) {
          return
        }
        if (!isPartEditable(activePreview.partId, viewStateRef.current)) {
          onBlockedEditRef.current?.(activePreview.partId)
          return
        }

        event.preventDefault()
        onDrawShapeRef.current({
          kind: activePreview.kind,
          faceId: activePreview.faceId,
          start: activePreview.start,
          end: point,
        })
        setShapePreview(null)
        setShapeCursor(null)
        return
      }

      const target = resolveMappedFaceAtImagePixel(
        documentRef.current,
        texture.id,
        point.x,
        point.y,
        viewStateRef.current.hiddenPartIds,
      )
      if (target === null) {
        return
      }
      if (!isPartEditable(target.partId, viewStateRef.current)) {
        onBlockedEditRef.current?.(target.partId)
        return
      }

      event.preventDefault()
      setShapePreview({
        kind: toolRef.current,
        partId: target.partId,
        faceId: target.face.id,
        textureId: texture.id,
        start: point,
      })
      setShapeCursor(point)
      onInspectFaceRef.current?.(target.partId, target.face.id)
      onShapeStartRef.current?.(toolRef.current, target.partId)
      return
    }

    const activePartId = partIdRef.current
    if (
      activePartId !== null &&
      !isPartEditable(activePartId, viewStateRef.current)
    ) {
      onBlockedEditRef.current?.(activePartId)
      return
    }

    if (toolRef.current === 'fill') {
      const sample = sampleAt(event.clientX, event.clientY)
      if (sample === null || onFillFaceRef.current === undefined) {
        return
      }

      event.preventDefault()
      const pointerId = event.pointerId
      const canvas = event.currentTarget
      const startX = event.clientX
      const startY = event.clientY
      let moved = false
      let finished = false
      paintingRef.current = pointerId
      if (canvas.setPointerCapture !== undefined) {
        canvas.setPointerCapture(pointerId)
      }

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
        if (!cancelled && !moved) {
          onFillFaceRef.current?.(sample)
        }
      }
      const onMove = (moveEvent: PointerEvent): void => {
        if (moveEvent.pointerId !== pointerId) {
          return
        }
        if (
          !moved &&
          Math.hypot(
            moveEvent.clientX - startX,
            moveEvent.clientY - startY,
          ) >= CLICK_TOOL_SLOP_PX
        ) {
          moved = true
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
      return
    }

    if (toolRef.current === 'eyedropper') {
      const start = sampleVisiblePageAt(event.clientX, event.clientY)
      if (start === null) {
        return
      }

      event.preventDefault()
      const pointerId = event.pointerId
      const canvas = event.currentTarget
      const startX = event.clientX
      const startY = event.clientY
      let moved = false
      let finished = false
      paintingRef.current = pointerId
      if (canvas.setPointerCapture !== undefined) {
        canvas.setPointerCapture(pointerId)
      }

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
        if (!cancelled && !moved) {
          onEyedropRef.current?.(start)
        }
      }
      const onMove = (moveEvent: PointerEvent): void => {
        if (moveEvent.pointerId !== pointerId) {
          return
        }
        if (
          !moved &&
          Math.hypot(
            moveEvent.clientX - startX,
            moveEvent.clientY - startY,
          ) >= CLICK_TOOL_SLOP_PX
        ) {
          moved = true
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

  const fitScale =
    activeTexture === null || !importedTexture
      ? 1
      : fitTextureScale(activeTexture.width, activeTexture.height, {
          width: fitWidth > 0 ? Math.max(1, fitWidth - 4) : 0,
          height: TEXTURE_FIT_MAX_HEIGHT,
        })
  const displayScale = fitScale * zoom
  const displayWidth =
    activeTexture === null ? 0 : activeTexture.width * displayScale
  const displayHeight =
    activeTexture === null ? 0 : activeTexture.height * displayScale
  const polygonString = (points: { x: number; y: number }[]): string =>
    points
      .map((point) => `${point.x.toFixed(3)},${point.y.toFixed(3)}`)
      .join(' ')
  const polygon =
    polygonPoints.length === 0 ? '' : polygonString(polygonPoints)
  const guidesShown = guidesVisible && mappedFaces.length > 0
  const shapePreviewVisible =
    shapePreview !== null &&
    shapeCursor !== null &&
    activeTexture !== null &&
    shapePreview.textureId === activeTexture.id
  const shapePreviewRect =
    shapePreviewVisible && shapePreview.kind === 'rectangle'
      ? {
          x: Math.min(shapePreview.start.x, shapeCursor.x),
          y: Math.min(shapePreview.start.y, shapeCursor.y),
          width: Math.abs(shapeCursor.x - shapePreview.start.x),
          height: Math.abs(shapeCursor.y - shapePreview.start.y),
        }
      : null

  return (
    <section
      className="texture-canvas-panel"
      aria-label="2D texture canvas"
      data-texture-canvas=""
      data-texture-id={activeTexture?.id ?? ''}
      data-texture-name={activePageLabel ?? ''}
      data-page-index={activePageIndex}
      data-page-count={pages.length}
      data-zoom={zoom}
      data-texture-imported={importedTexture ? 'true' : 'false'}
      data-texture-fit-scale={fitScale}
      data-shared-uv={selectedSharesUv ? 'true' : 'false'}
      data-texture-guides={guidesVisible ? 'true' : 'false'}
      data-texture-inspect={inspectMode ? 'true' : 'false'}
      data-paint-tool={tool}
      data-shape-active={shapePreview?.kind ?? ''}
      data-shape-start-x={shapePreview?.start.x ?? ''}
      data-shape-start-y={shapePreview?.start.y ?? ''}
      data-shape-cursor-x={shapeCursor?.x ?? ''}
      data-shape-cursor-y={shapeCursor?.y ?? ''}
      data-part-editable={activePartEditable ? 'true' : 'false'}
      data-part-mapped-on-page={partHasFaceOnActiveTexture ? 'true' : 'false'}
      data-part-locked={partId !== null && lockedPartIds.has(partId) ? 'true' : 'false'}
      data-part-hidden={partId !== null && hiddenPartIds.has(partId) ? 'true' : 'false'}
      data-guide-count={mappedFaces.length}
      data-hovered-face-id={hoveredFaceId ?? ''}
      data-selected-face-id={selectedFace?.id ?? ''}
      data-selected-slot={selectedFace?.slot ?? ''}
      data-selected-slot-x={slotRect?.x ?? ''}
      data-selected-slot-y={slotRect?.y ?? ''}
      data-selected-slot-width={slotRect?.width ?? ''}
      data-selected-slot-height={slotRect?.height ?? ''}
    >
      <div className="texture-canvas-heading">
        <h2>2D Texture</h2>
        {activeTexture !== null && importedTexture && activePageLabel !== null && (
          <span className="texture-canvas-name" title="Imported source image">
            {activePageLabel}
          </span>
        )}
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
                  aria-label={`Show ${pageLabels[index]}`}
                  aria-pressed={page.id === activeTexture.id}
                  data-texture-page={index}
                  data-texture-page-name={pageLabels[index]}
                  title={`${pageLabels[index]} · ${page.width} × ${page.height}`}
                  onClick={() => setActiveTextureId(page.id)}
                >
                  {pageLabels[index]}
                </button>
              ))}
            </div>
          )}

          <div
            className="texture-canvas-scroll"
            ref={scrollRef}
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
                onPointerMove={handlePointerMove}
                onPointerLeave={handlePointerLeave}
              />
              {guidesShown && (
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
                  {guideFaces.map(({ partId: guidePartId, face }) => {
                    const emphasis = faceGuideEmphasis(
                      face.id,
                      selectedFaceId,
                      hoveredFaceId,
                    )
                    return (
                      <polygon
                        key={`${guidePartId}:${face.id}`}
                        points={polygonString(
                          faceUvPolygonPixels(
                            face,
                            activeTexture.width,
                            activeTexture.height,
                          ),
                        )}
                        className={`texture-face-guide texture-face-guide--${emphasis}`}
                        data-face-guide=""
                        data-face-id={face.id}
                        data-part-id={guidePartId}
                        data-guide-emphasis={emphasis}
                      />
                    )
                  })}
                  {polygon !== '' && (
                    <polygon
                      points={polygon}
                      className="texture-face-outline"
                      data-face-outline=""
                    />
                  )}
                  {uvWarnings !== null &&
                    uvWarnings.textureId === activeTexture.id &&
                    uvWarnings.polygons.map((warningPolygon) => (
                      <polygon
                        key={warningPolygon.faceId}
                        points={warningPolygon.points
                          .map((point) => `${point.x},${point.y}`)
                          .join(' ')}
                        className="texture-uv-warning-outline"
                        data-uv-warning=""
                        data-uv-warning-face-id={warningPolygon.faceId}
                      />
                    ))}
                  {uvPreview !== null &&
                    uvPreview.textureId === activeTexture.id &&
                    uvPreview.polygons.map((previewPolygon) => (
                      <polygon
                        key={previewPolygon.faceId}
                        points={previewPolygon.points
                          .map((point) => `${point.x},${point.y}`)
                          .join(' ')}
                        className="texture-uv-preview-outline"
                        data-uv-preview=""
                        data-uv-preview-face-id={previewPolygon.faceId}
                      />
                    ))}
                </svg>
              )}
              {shapePreviewVisible && (
                <svg
                  className="texture-canvas-outline texture-canvas-shape-preview"
                  viewBox={`0 0 ${activeTexture.width} ${activeTexture.height}`}
                  preserveAspectRatio="none"
                  data-shape-preview={shapePreview.kind}
                  data-shape-face-id={shapePreview.faceId}
                  data-shape-part-id={shapePreview.partId}
                  data-shape-texture-id={shapePreview.textureId}
                  data-shape-start-image-x={shapePreview.start.x}
                  data-shape-start-image-y={shapePreview.start.y}
                  data-shape-cursor-image-x={shapeCursor.x}
                  data-shape-cursor-image-y={shapeCursor.y}
                >
                  {shapePreview.kind === 'line' ? (
                    <line
                      x1={shapePreview.start.x}
                      y1={shapePreview.start.y}
                      x2={shapeCursor.x}
                      y2={shapeCursor.y}
                      className="texture-shape-preview"
                    />
                  ) : (
                    shapePreviewRect !== null && (
                      <rect
                        x={shapePreviewRect.x}
                        y={shapePreviewRect.y}
                        width={shapePreviewRect.width}
                        height={shapePreviewRect.height}
                        className="texture-shape-preview"
                      />
                    )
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
            <button
              type="button"
              aria-pressed={inspectMode}
              aria-label="Inspect faces without painting"
              data-texture-inspect-toggle=""
              onClick={() => setInspectMode((current) => !current)}
            >
              Inspect
            </button>
            <button
              type="button"
              aria-pressed={guidesVisible}
              aria-label="Show UV guides"
              data-texture-guides-toggle=""
              onClick={() => setGuidesVisible((current) => !current)}
            >
              Guides
            </button>
            {onAssignNormalMap !== undefined && activeTexture !== null && (
              <span className="texture-canvas-normal" data-normal-map-controls="">
                <span data-normal-map-state="">
                  {activeTexture.normalMap === undefined
                    ? 'No normal map'
                    : `Normal ${activeTexture.normalMap.enabled ? 'on' : 'off'} · strength ${activeTexture.normalMap.strength} · ${activeTexture.normalMap.width}×${activeTexture.normalMap.height}`}
                </span>
                <input
                  ref={normalFileRef}
                  type="file"
                  accept=".png,image/png"
                  data-normal-map-input=""
                  aria-label="Import normal map PNG"
                  hidden
                  onChange={(event) => {
                    const file = event.target.files?.[0] ?? null
                    event.target.value = ''
                    if (file === null) return
                    const textureId = activeTexture.id
                    void file
                      .arrayBuffer()
                      .then((buffer) => {
                        const error = onAssignNormalMap(
                          textureId,
                          new Uint8Array(buffer),
                        )
                        setNormalMapError(error)
                      })
                      .catch((error: unknown) => {
                        setNormalMapError(
                          error instanceof Error
                            ? error.message
                            : 'Normal map import failed',
                        )
                      })
                  }}
                />
                <button
                  type="button"
                  data-normal-map-import=""
                  onClick={() => normalFileRef.current?.click()}
                >
                  {activeTexture.normalMap === undefined
                    ? 'Import normal PNG'
                    : 'Replace normal PNG'}
                </button>
                {activeTexture.normalMap !== undefined &&
                  onRemoveNormalMap !== undefined && (
                    <button
                      type="button"
                      data-normal-map-remove=""
                      onClick={() =>
                        setNormalMapError(
                          onRemoveNormalMap(activeTexture.id),
                        )
                      }
                    >
                      Remove normal
                    </button>
                  )}
                {normalMapError !== null && (
                  <span data-normal-map-error="" role="alert">
                    {normalMapError}
                  </span>
                )}
              </span>
            )}
            <span className="texture-canvas-hint">
              {paintJobActive
                ? 'PREVIEW — alternate paint job · painting disabled until preview ends'
                : partId !== null && lockedPartIds.has(partId)
                ? 'Locked part · unlock it to paint in 2D or 3D'
                : partId !== null && hiddenPartIds.has(partId)
                  ? 'Hidden part · show it to paint'
                  : importedTexture && !partHasFaceOnActiveTexture
                    ? 'No face on this image · select a face that uses it to paint'
                    : tool === 'line'
                    ? shapePreview === null
                      ? 'Line · click a mapped face, then click the endpoint'
                      : 'Line · click the endpoint · Esc cancels'
                    : tool === 'rectangle'
                      ? shapePreview === null
                        ? 'Rectangle · click a mapped face, then click the opposite corner'
                        : 'Rectangle · click the opposite corner · Esc cancels'
                      : tool === 'fill'
                        ? 'Fill Face · click a mapped face to paint its whole UV area'
                        : tool === 'eyedropper'
                          ? 'Eyedropper · click a pixel to pick its colour'
                          : inspectMode
                            ? 'Inspect · click a face to select it without painting'
                            : selectedSharesUv
                              ? 'Overlapping UVs share pixels · painting updates every connected surface'
                              : importedTexture
                                ? 'Imported image · 2D brush edits source pixels directly · UV outlines show each face'
                                : 'Nearest-neighbour · click a mapped slot to paint'}
            </span>
          </div>
          {onApplyUvDocument !== undefined && (
            <SheetUvPanel
              document={document}
              partId={partId}
              partIds={
                uvSelectionPartIds ?? (partId !== null ? [partId] : [])
              }
              faceIds={
                uvSelectionFaceIds ??
                (selectedFaceId !== null ? [selectedFaceId] : [])
              }
              viewState={{ hiddenPartIds, lockedPartIds }}
              onCommit={onApplyUvDocument}
              onPreviewChange={setUvPreview}
              onWarningsChange={setUvWarnings}
              onPaintJobPreviewChange={(preview) => {
                setPaintJobPreview(preview)
                onSheetPreviewChange?.(preview)
              }}
              sheetPreviewGeneration={sheetPreviewGeneration}
              sheetPreviewLinkTextureId={sheetPreviewLinkTextureId}
            />
          )}
          {onApplyUvDocument !== undefined && (
            <MaterialInspector
              document={document}
              faceIds={
                uvSelectionFaceIds ??
                (selectedFaceId !== null ? [selectedFaceId] : [])
              }
              viewState={{ hiddenPartIds, lockedPartIds }}
              onCommit={onApplyUvDocument}
            />
          )}
        </>
      )}
    </section>
  )
}
