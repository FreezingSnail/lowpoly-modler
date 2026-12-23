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
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import {
  isImportedTexture,
  resolveUnlit,
  type MappedFace,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import {
  pinNormalMapCommit,
  referencedPartsForTexturePage,
  type NormalMapCommitPin,
} from '../paint/normalMap'
import {
  decodeHeightMapPixels,
  type PaintSurfaceChannel,
} from '../paint/heightMap'
import {
  describeHeightSeedReplacement,
  previewHeightSeed,
  type HeightSeedRequest,
  type HeightSeedSummary,
} from '../paint/heightSeed'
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
  clampPaintPanelWidth,
  describePaintScope,
  describePaintScopeReadout,
  describePaintTarget,
  filterPaintPages,
  isSolidFace,
  paintDraftDiscardReason,
  pinPaintDraft,
  PAINT_PANEL_DEFAULT_WIDTH,
  textureIdForFace,
  type PaintDraftPin,
} from './paintPanelModel'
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
  /** Channel the preview was started on; a channel switch discards it (X11). */
  channel: PaintSurfaceChannel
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
   * Normal-map controls (7t3.1/7t3.2). File selection is staged locally
   * and pinned to (revision, generation, page, referencing parts) at
   * selection time; Apply commits through these handlers, which re-verify
   * the pin at commit and return an error message (kept intact) or null.
   * Cancel never calls them. Omitted = controls hidden.
   */
  onAssignNormalMap?: (
    pin: NormalMapCommitPin,
    bytes: Uint8Array,
    options?: { directXInput?: boolean },
  ) => string | null
  onRemoveNormalMap?: (pin: NormalMapCommitPin) => string | null
  /** Enable/disable without deleting the stored layer (separate from remove). */
  onSetNormalMapEnabled?: (pin: NormalMapCommitPin, enabled: boolean) => string | null
  /** Fractional strength in [0, 4]; 0 renders flat but keeps the data. */
  onSetNormalMapStrength?: (pin: NormalMapCommitPin, strength: number) => string | null
  /** Session revision/generation used to pin staged file selections. */
  normalMapRevision?: number
  normalMapGeneration?: number
  /**
   * Active paint surface (7t3.3): 'color' paints RGBA as before; 'height'
   * routes pencil/line/rectangle/fill/sample through the height layer and
   * leaves colour bytes untouched. Omitted means colour.
   */
  surfaceChannel?: PaintSurfaceChannel
  onSurfaceChannelChange?: (channel: PaintSurfaceChannel) => void
  /**
   * Make the selected solid face(s) paintable (nvk): shown in context
   * when the selected face has no texture yet. Omitted = button hidden.
   */
  onMakeFacePaintable?: () => void
  /** Whether Make face paintable currently applies (solid face selected). */
  canMakeFacePaintable?: boolean
  /** Grayscale height value in [0, 255] for height pencil/shapes/fill. */
  heightValue?: number
  onHeightValueChange?: (value: number) => void
  /** Explicitly create (or replace the surface with) a neutral height layer. */
  onCreateHeightMap?: (pin: NormalMapCommitPin) => string | null
  /** Reset the height layer to neutral as one pinned undo step. */
  onResetHeightMap?: (pin: NormalMapCommitPin) => string | null
  /**
   * Seed editable height from colour paint (7t3.4): pinned one-undo commit
   * recomputing luminance from current colour. The canvas stages a
   * discarded preview first (invert + page/selected-region scope with an
   * overwrite disclosure); Apply calls this, Cancel never does.
   */
  onSeedHeightFromColor?: (
    pin: NormalMapCommitPin,
    request: Omit<HeightSeedRequest, 'textureId'> & { textureId?: string },
  ) => string | null
  /**
   * Temporary continuous-light comparison (session-only preview owned by
   * the host): lit views show normal relief with unbanded light; the
   * ordinary viewport appearance is untouched when off.
   */
  normalLitPreview?: boolean
  onNormalLitPreviewChange?: (enabled: boolean) => void
  /** Movable comparison light (azimuth/elevation degrees). */
  normalLitLight?: { azimuthDegrees: number; elevationDegrees: number }
  onNormalLitLightChange?: (light: {
    azimuthDegrees: number
    elevationDegrees: number
  }) => void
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
  onSetNormalMapEnabled,
  onSetNormalMapStrength,
  normalMapRevision = 0,
  normalMapGeneration = 0,
  surfaceChannel = 'color',
  onSurfaceChannelChange,
  onMakeFacePaintable,
  canMakeFacePaintable = false,
  heightValue = 128,
  onHeightValueChange,
  onCreateHeightMap,
  onResetHeightMap,
  onSeedHeightFromColor,
  normalLitPreview = false,
  onNormalLitPreviewChange,
  normalLitLight = { azimuthDegrees: -35, elevationDegrees: 35 },
  onNormalLitLightChange,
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
  /**
   * Staged (uncommitted) normal PNG selection. Nothing is applied until
   * Apply; Cancel discards it with the document/history untouched.
   */
  const [stagedNormal, setStagedNormal] = useState<{
    fileName: string
    bytes: Uint8Array
    pin: NormalMapCommitPin
    /** Part/page/channel at staging time (X11 draft pin). */
    draftPin: PaintDraftPin
  } | null>(null)
  const [directXInput, setDirectXInput] = useState(false)
  /**
   * Staged colour-to-height seed (7t3.4): a discarded preview computed from
   * the colour snapshot at Seed time. Nothing is published until Apply
   * commits through the pinned handler; Cancel discards it untouched.
   */
  const [seedInvert, setSeedInvert] = useState(false)
  const [seedScopeKind, setSeedScopeKind] = useState<'page' | 'face'>('page')
  const [stagedSeed, setStagedSeed] = useState<{
    pin: NormalMapCommitPin
    request: HeightSeedRequest
    summary: HeightSeedSummary
    pixels: Uint8Array
    /** Part/page/channel at staging time (X11 draft pin). */
    draftPin: PaintDraftPin
  } | null>(null)
  const [strengthDraft, setStrengthDraft] = useState<string | null>(null)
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
  // nvk panel chrome: page search, shared-scope expansion, collapse, width.
  const [pageSearch, setPageSearch] = useState('')
  const [scopeExpanded, setScopeExpanded] = useState(false)
  const [panelCollapsed, setPanelCollapsed] = useState(false)
  const [panelWidth, setPanelWidth] = useState(PAINT_PANEL_DEFAULT_WIDTH)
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

  // A staged file selection is pinned to one page of one part: switching
  // part, page or channel discards it (X11 draft pin) instead of ever
  // applying it to a different target. Revision/generation drift is
  // caught at Apply. Discarding is local state only — the document and
  // session revision are never touched by a switch.
  const stagedTextureId = stagedNormal?.pin.textureId ?? null
  useEffect(() => {
    if (stagedNormal === null) return
    const reason = paintDraftDiscardReason(stagedNormal.draftPin, {
      partId,
      textureId: activeTexture?.id ?? null,
      channel: surfaceChannel,
    }) ?? (activeTexture?.id !== stagedTextureId
      ? 'Draft discarded: the paint page changed before it was applied.'
      : null)
    if (reason !== null) {
      setStagedNormal(null)
      setDirectXInput(false)
      setNormalMapError(`Staged normal map discarded: ${reason.replace(/^Draft discarded: /, '')}`)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTexture?.id, partId, surfaceChannel])

  // Same discipline for a staged seed preview: part/page/channel switches
  // discard it instead of ever applying it to a different target.
  const stagedSeedTextureId = stagedSeed?.pin.textureId ?? null
  useEffect(() => {
    if (stagedSeed === null) return
    const reason = paintDraftDiscardReason(stagedSeed.draftPin, {
      partId,
      textureId: activeTexture?.id ?? null,
      channel: surfaceChannel,
      faceId: selectedFaceId,
    }) ?? (activeTexture?.id !== stagedSeedTextureId
      ? 'Draft discarded: the paint page changed before it was applied.'
      : null)
    if (reason !== null) {
      setStagedSeed(null)
      setNormalMapError(`Staged height seed discarded: ${reason.replace(/^Draft discarded: /, '')}`)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTexture?.id, partId, selectedFaceId, surfaceChannel])

  const committedStrength = activeTexture?.normalMap?.strength
  useEffect(() => {
    setStrengthDraft(
      committedStrength === undefined ? null : String(committedStrength),
    )
  }, [activeTexture?.id, committedStrength])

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
      surfaceChannel !== shapePreview.channel ||
      partId !== shapePreview.partId ||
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
    partId,
    selectedFaceId,
    shapePreview,
    surfaceChannel,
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
    // underneath is never touched. In height mode the backdrop shows the
    // grayscale height field (7t3.3) instead of colour.
    let displayPixels =
      paintJobPreview !== null &&
      paintJobPreview.textureId === activeTexture.id
        ? paintJobPreview.pixels
        : activeTexture.pixels
    // A staged seed preview (7t3.4) shows the would-be height field as
    // grayscale over the whole page; the document underneath is untouched.
    if (
      stagedSeed !== null &&
      stagedSeed.request.textureId === activeTexture.id
    ) {
      const grayscale = new Uint8Array(activeTexture.width * activeTexture.height * 4)
      for (let index = 0; index < stagedSeed.pixels.length; index += 1) {
        grayscale[index * 4] = stagedSeed.pixels[index]!
        grayscale[index * 4 + 1] = stagedSeed.pixels[index]!
        grayscale[index * 4 + 2] = stagedSeed.pixels[index]!
        grayscale[index * 4 + 3] = 255
      }
      displayPixels = grayscale
    } else if (
      surfaceChannel === 'height' &&
      activeTexture.normalMap?.kind === 'height'
    ) {
      const decoded = decodeHeightMapPixels(
        activeTexture.normalMap.sourceBytes,
        activeTexture.width,
        activeTexture.height,
      )
      if (decoded !== null) {
        const grayscale = new Uint8Array(activeTexture.width * activeTexture.height * 4)
        for (let index = 0; index < decoded.length; index += 1) {
          grayscale[index * 4] = decoded[index]!
          grayscale[index * 4 + 1] = decoded[index]!
          grayscale[index * 4 + 2] = decoded[index]!
          grayscale[index * 4 + 3] = 255
        }
        displayPixels = grayscale
      }
    }
    const image = new ImageData(
      new Uint8ClampedArray(displayPixels),
      activeTexture.width,
      activeTexture.height,
    )
    context.putImageData(image, 0, 0)
  }, [activeTexture, paintJobPreview, surfaceChannel, stagedSeed])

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

  // 7t3.2 shared-page disclosure: every part referencing the active page
  // (a normal edit affects all of them), plus whether any of those faces
  // are unlit (lighting/normal changes are invisible there by design).
  const normalReferencedParts =
    activeTexture === null
      ? []
      : referencedPartsForTexturePage(document, activeTexture.id, {
          hiddenPartIds,
          lockedPartIds,
        })
  const normalPageHasUnlitFaces =
    activeTexture !== null &&
    document.parts.some((part) =>
      part.mesh.faces.some(
        (face) =>
          face.textureId === activeTexture.id && resolveUnlit(document, face),
      ),
    )
  // nvk: persistent header target, compact shared scope, searchable pages.
  const activePart =
    partId === null
      ? null
      : (document.parts.find((candidate) => candidate.id === partId) ?? null)
  const facePageId = textureIdForFace(document, partId, selectedFaceId)
  const selectedFaceIsSolid = isSolidFace(document, partId, selectedFaceId)
  const paintTarget = describePaintTarget({
    partName: activePart?.name ?? null,
    faceId: selectedFaceId,
    faceIsSolid: selectedFaceIsSolid,
    facePageId,
    pageLabel: activePageLabel,
    pageIndex: activePageIndex,
    pageCount: pages.length,
    channel: surfaceChannel,
  })
  const sharedScope = describePaintScope(normalReferencedParts)
  // X11: explicit before-painting scope (target/channel/page owner/
  // affected counts), distinct texture vs solid-palette scopes.
  const scopeReadout = describePaintScopeReadout(document, {
    partId,
    faceId: selectedFaceId,
    channel: surfaceChannel,
    // Painting acts on the active page, not necessarily the face's page (X11 M2).
    activePageId: activeTexture?.id ?? null,
    pageLabel: activePageLabel,
    hiddenPartIds,
    lockedPartIds,
  })
  const filteredPages = filterPaintPages(
    pages.map((page, index) => ({
      id: page.id,
      label: pageLabels[index] ?? page.id,
      width: page.width,
      height: page.height,
    })),
    pageSearch,
  )
  const showMakeFacePaintable =
    onMakeFacePaintable !== undefined &&
    canMakeFacePaintable &&
    selectedFaceIsSolid
  const revealFacePage = (): void => {
    if (facePageId !== null && pages.some((page) => page.id === facePageId)) {
      setActiveTextureId(facePageId)
    }
  }
  const normalBlockedParts = normalReferencedParts.filter(
    (part) => !part.editable,
  )

  const pinActiveNormalPage = (): NormalMapCommitPin | null => {
    if (activeTexture === null) {
      return null
    }
    try {
      return pinNormalMapCommit({
        document: documentRef.current,
        textureId: activeTexture.id,
        revision: normalMapRevision,
        generation: normalMapGeneration,
        viewState: viewStateRef.current,
      })
    } catch (error) {
      setNormalMapError(
        error instanceof Error ? error.message : String(error),
      )
      return null
    }
  }

  const commitStrengthDraft = (): void => {
    if (
      activeTexture?.normalMap === undefined ||
      onSetNormalMapStrength === undefined ||
      strengthDraft === null
    ) {
      return
    }
    const value = Number(strengthDraft)
    if (!Number.isFinite(value) || value < 0 || value > 4) {
      setNormalMapError(
        `Normal map strength must be between 0 and 4, received "${strengthDraft}".`,
      )
      return
    }
    if (value === activeTexture.normalMap.strength) {
      return
    }
    const pin = pinActiveNormalPage()
    if (pin === null) {
      return
    }
    setNormalMapError(onSetNormalMapStrength(pin, value))
  }

  const buildSeedRequest = (
    scopeKind: 'page' | 'face',
    invert: boolean,
  ): HeightSeedRequest | null => {
    if (activeTexture === null) {
      setNormalMapError('Height seed needs an active paint page.')
      return null
    }
    if (scopeKind === 'face') {
      if (selectedFace === null) {
        setNormalMapError(
          'Height seed scope "Selected region" needs a mapped face selected on this page.',
        )
        return null
      }
      return {
        textureId: activeTexture.id,
        scope: { kind: 'face', faceId: selectedFace.id },
        invert,
      }
    }
    return { textureId: activeTexture.id, scope: { kind: 'page' }, invert }
  }

  const stageSeedPreview = (
    pin: NormalMapCommitPin,
    scopeKind: 'page' | 'face',
    invert: boolean,
  ): void => {
    const request = buildSeedRequest(scopeKind, invert)
    if (request === null) {
      return
    }
    try {
      const preview = previewHeightSeed(documentRef.current, request)
      setStagedSeed({
        pin,
        request,
        summary: preview.summary,
        pixels: preview.pixels,
        draftPin: pinPaintDraft({
          partId,
          textureId: pin.textureId,
          channel: surfaceChannel,
          // Seed previews are face-scoped when scope kind is 'face'; pinning
          // the face discards the preview if the selection moves (X11 M4).
          faceId: scopeKind === 'face' ? selectedFaceId : undefined,
        }),
      })
      setNormalMapError(null)
    } catch (error) {
      setNormalMapError(
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  const openSeedPreview = (): void => {
    const pin = pinActiveNormalPage()
    if (pin === null) {
      return
    }
    stageSeedPreview(pin, seedScopeKind, seedInvert)
  }

  const updateSeedDraft = (
    scopeKind: 'page' | 'face',
    invert: boolean,
  ): void => {
    setSeedScopeKind(scopeKind)
    setSeedInvert(invert)
    if (stagedSeed !== null) {
      // Same pin: revision drift since staging still rejects at Apply.
      stageSeedPreview(stagedSeed.pin, scopeKind, invert)
    }
  }

  const applyStagedSeed = (): void => {
    if (stagedSeed === null || onSeedHeightFromColor === undefined) {
      return
    }
    const error = onSeedHeightFromColor(stagedSeed.pin, {
      scope: stagedSeed.request.scope,
      invert: stagedSeed.request.invert,
    })
    setNormalMapError(error)
    if (error === null) {
      setStagedSeed(null)
      onSurfaceChannelChange?.('height')
    }
  }

  const cancelStagedSeed = (): void => {
    setStagedSeed(null)
    setNormalMapError(null)
  }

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
    // Painting is disabled while a seed preview is staged: strokes must
    // never land on height that has not been applied yet.
    if (stagedSeed !== null) {
      return null
    }
    // Height painting needs an existing height layer; without one the
    // Create-height control is the only way in (explicit switch).
    if (
      surfaceChannel === 'height' &&
      textureRef.current?.normalMap?.kind !== 'height'
    ) {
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
        channel: surfaceChannel,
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
      style={
        {
          '--nvk-paint-panel-width': `${panelWidth}px`,
        } as CSSProperties
      }
      data-paint-panel-collapsed={panelCollapsed ? 'true' : 'false'}
      data-paint-panel-width={panelWidth}
      data-paint-target-part={paintTarget.partLabel}
      data-paint-target-face={selectedFaceId ?? ''}
      data-paint-target-page-id={activeTexture?.id ?? ''}
      data-paint-face-page-id={facePageId ?? ''}
      data-paint-face-solid={selectedFaceIsSolid ? 'true' : 'false'}
      data-paint-scope-kind={scopeReadout.kind}
      data-paint-scope-label={scopeReadout.scopeLabel}
      data-paint-scope-owner-part-id={scopeReadout.ownerPartId ?? ''}
      data-paint-scope-owner-is-current-part={scopeReadout.ownerIsCurrentPart ? 'true' : 'false'}
      data-paint-scope-affected-parts={scopeReadout.affectedPartCount}
      data-paint-scope-affected-faces={scopeReadout.affectedFaceCount}
      data-paint-scope-affected-pages={scopeReadout.affectedPageCount}
      data-paint-scope-protected-faces={scopeReadout.protectedFaceCount}
      data-paint-scope-blocked-parts={scopeReadout.blockedPartCount}
      data-paint-scope-page-reach-parts={scopeReadout.pageReachPartCount}
      data-paint-scope-page-reach-faces={scopeReadout.pageReachFaceCount}
      data-paint-scope-accessible-parts={scopeReadout.accessiblePartCount}
      data-paint-scope-accessible-faces={scopeReadout.accessibleFaceCount}
      data-paint-scope-blocked-faces={scopeReadout.blockedFaceCount}
      data-paint-scope-solid-eligible={scopeReadout.solid?.eligibleFaceCount ?? ''}
      data-paint-scope-solid-protected={scopeReadout.solid?.protectedFaceCount ?? ''}
      data-paint-page-search={pageSearch}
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
      data-normal-map-enabled={
        activeTexture?.normalMap === undefined
          ? ''
          : activeTexture.normalMap.enabled
            ? 'true'
            : 'false'
      }
      data-normal-map-strength={activeTexture?.normalMap?.strength ?? ''}
      data-normal-map-shared={
        normalReferencedParts.length > 1 ? 'true' : 'false'
      }
      data-normal-map-staged={stagedNormal !== null ? 'true' : 'false'}
      data-normal-lit-preview={normalLitPreview ? 'true' : 'false'}
      data-surface-channel={surfaceChannel}
      data-height-value={heightValue}
      data-height-layer-kind={activeTexture?.normalMap?.kind ?? ''}
      data-height-seed-staged={stagedSeed !== null ? 'true' : 'false'}
      data-height-seed-scope={stagedSeed?.summary.scopeKind ?? seedScopeKind}
      data-height-seed-invert={
        stagedSeed !== null ? String(stagedSeed.summary.invert) : String(seedInvert)
      }
      data-height-seed-previous-kind={stagedSeed?.summary.previousKind ?? ''}
      data-height-seed-replaces-png={
        stagedSeed === null ? '' : String(stagedSeed.summary.replacesImportedPng)
      }
      data-height-seed-texels={stagedSeed?.summary.texelCount ?? ''}
    >
      <div className="texture-canvas-heading paint-panel-header" data-paint-header="">
        <div className="paint-panel-header-row">
          <h2>Paint</h2>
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
          <button
            type="button"
            className="paint-panel-collapse"
            aria-expanded={!panelCollapsed}
            data-paint-panel-collapse=""
            title={panelCollapsed ? 'Expand paint panel' : 'Collapse paint panel'}
            onClick={() => setPanelCollapsed((current) => !current)}
          >
            {panelCollapsed ? 'Expand' : 'Collapse'}
          </button>
        </div>
        <div className="paint-panel-target" data-paint-target="">
          <span data-paint-target-part-label="">{paintTarget.partLabel}</span>
          <span data-paint-target-face-label="" title={selectedFaceId ?? undefined}>
            {paintTarget.faceLabel}
          </span>
          <span data-paint-target-page-label="">{paintTarget.pageLabel}</span>
        </div>
        <p
          className="paint-panel-scope-readout"
          data-paint-scope-readout=""
        >
          <strong data-paint-scope-label-text="">{scopeReadout.scopeLabel}</strong>
          {' · '}
          <span data-paint-scope-summary-text="">{scopeReadout.summary}</span>
        </p>
        <div className="paint-panel-header-row paint-panel-header-controls">
          <span
            className="paint-panel-channel"
            role="group"
            aria-label="Paint channel"
            data-paint-channel-group=""
          >
            <button
              type="button"
              aria-pressed={surfaceChannel === 'color'}
              data-paint-channel="color"
              onClick={() => onSurfaceChannelChange?.('color')}
            >
              Color
            </button>
            <button
              type="button"
              aria-pressed={surfaceChannel === 'height'}
              data-paint-channel="height"
              onClick={() => onSurfaceChannelChange?.('height')}
            >
              Height
            </button>
          </span>
          <span data-paint-channel-label="">{paintTarget.channelLabel}</span>
          <button
            type="button"
            data-paint-reveal-page=""
            disabled={facePageId === null}
            title={
              facePageId === null
                ? 'Selected face is not mapped to a paint page'
                : 'Show the page the selected face uses'
            }
            onClick={revealFacePage}
          >
            Reveal face's page
          </button>
        </div>
        {showMakeFacePaintable && (
          <div className="paint-panel-make-row" data-paint-make-row="">
            <span>Selected face is solid — no paint page yet.</span>
            <button
              type="button"
              data-paint-make-paintable=""
              onClick={() => onMakeFacePaintable?.()}
            >
              Make face paintable
            </button>
          </div>
        )}
      </div>

      {!panelCollapsed &&
        (activeTexture === null ? (
          <div className="texture-canvas-empty" data-paint-empty="">
            {partId === null ? (
              <p>Select a part with a paint texture.</p>
            ) : (
              <>
                <p>
                  This part has no paint texture yet.
                  {selectedFaceIsSolid
                    ? ' Make the selected solid face paintable to allocate a page.'
                    : ' Select a mapped face, or make a solid face paintable.'}
                </p>
                {showMakeFacePaintable && (
                  <button
                    type="button"
                    data-paint-make-paintable-empty=""
                    onClick={() => onMakeFacePaintable?.()}
                  >
                    Make face paintable
                  </button>
                )}
              </>
            )}
          </div>
        ) : (
        <>
          {pages.length > 1 && (
            <div className="paint-panel-page-picker" data-paint-page-picker="">
              <div className="paint-panel-page-search-row">
                <span className="texture-canvas-page-label">
                  Page {activePageIndex + 1} / {pages.length}
                </span>
                <input
                  type="search"
                  value={pageSearch}
                  aria-label="Search texture pages"
                  placeholder="Search pages…"
                  data-paint-page-search=""
                  onChange={(event) => setPageSearch(event.target.value)}
                />
              </div>
              <div
                className="texture-canvas-pages"
                role="group"
                aria-label="Texture pages"
              >
                {filteredPages.map((page) => {
                  const index = pages.findIndex((candidate) => candidate.id === page.id)
                  return (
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
                  )
                })}
                {filteredPages.length === 0 && (
                  <span data-paint-page-search-empty="">No pages match “{pageSearch}”.</span>
                )}
              </div>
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
              <span
                className="texture-canvas-section texture-canvas-section--relief"
                data-paint-relief-section=""
              >
                <span className="texture-canvas-section-title">
                  Relief · <span data-paint-relief-channel="">{paintTarget.channelLabel}</span>
                </span>
              <span className="texture-canvas-normal" data-normal-map-controls="">
                <span data-normal-map-state="">
                  {activeTexture.normalMap === undefined
                    ? `No normal map · page ${activeTexture.width}×${activeTexture.height}`
                    : activeTexture.normalMap.kind === 'height'
                      ? `Height ${activeTexture.normalMap.enabled ? 'on' : 'off'} · strength ${activeTexture.normalMap.strength} · page ${activeTexture.width}×${activeTexture.height} = map ${activeTexture.normalMap.width}×${activeTexture.normalMap.height}`
                      : `Normal ${activeTexture.normalMap.enabled ? 'on' : 'off'} · strength ${activeTexture.normalMap.strength} · page ${activeTexture.width}×${activeTexture.height} = map ${activeTexture.normalMap.width}×${activeTexture.normalMap.height}`}
                </span>
                <span data-normal-map-referenced-parts="" data-paint-scope-summary="">
                  {sharedScope.summary}
                  {sharedScope.isShared && (
                    <>
                      {' '}
                      <button
                        type="button"
                        aria-expanded={scopeExpanded}
                        data-paint-scope-toggle=""
                        onClick={() => setScopeExpanded((current) => !current)}
                      >
                        {scopeExpanded ? 'Hide affected parts' : 'Show affected parts'}
                      </button>
                      {scopeExpanded && (
                        <span className="paint-panel-scope-list" data-paint-scope-list="">
                          {normalReferencedParts
                            .map(
                              (part) =>
                                `${part.name}${part.editable ? '' : ' (inaccessible)'}`,
                            )
                            .join(', ')}
                          . Edits affect every part listed.
                        </span>
                      )}
                    </>
                  )}
                </span>
                {normalPageHasUnlitFaces && (
                  <span data-normal-map-unlit-note="">
                    Some faces on this page are unlit — light and normal
                    changes are invisible on unlit materials; they keep
                    their authored colour.
                  </span>
                )}
                {onCreateHeightMap !== undefined && (
                  <span data-height-controls="">
                    <button
                      type="button"
                      aria-pressed={surfaceChannel === 'height'}
                      data-height-channel-toggle=""
                      onClick={() =>
                        onSurfaceChannelChange?.(
                          surfaceChannel === 'height' ? 'color' : 'height',
                        )
                      }
                    >
                      {surfaceChannel === 'height'
                        ? 'Painting height'
                        : 'Paint height'}
                    </button>
                    {onSeedHeightFromColor !== undefined && (
                      <span data-height-seed-controls="">
                        <label>
                          <input
                            type="checkbox"
                            checked={seedInvert}
                            data-height-seed-invert=""
                            onChange={(event) =>
                              updateSeedDraft(seedScopeKind, event.target.checked)
                            }
                          />
                          Invert seed
                        </label>
                        <label>
                          Scope{' '}
                          <select
                            value={seedScopeKind}
                            data-height-seed-scope=""
                            aria-label="Height seed scope"
                            onChange={(event) =>
                              updateSeedDraft(
                                event.target.value === 'face' ? 'face' : 'page',
                                seedInvert,
                              )
                            }
                          >
                            <option value="page">Whole page</option>
                            <option
                              value="face"
                              disabled={selectedFace === null}
                            >
                              Selected region (face)
                            </option>
                          </select>
                        </label>
                        {stagedSeed === null ? (
                          <button
                            type="button"
                            data-height-seed-open=""
                            disabled={normalBlockedParts.length > 0}
                            title={
                              normalBlockedParts.length > 0
                                ? 'A part sharing this page is locked or hidden'
                                : undefined
                            }
                            onClick={openSeedPreview}
                          >
                            Seed height from colour
                          </button>
                        ) : (
                          <span data-height-seed-staged-bar="">
                            <span data-height-seed-summary="">
                              {`Source page: ${activePageLabel ?? stagedSeed.summary.textureId} (${activeTexture.width}×${activeTexture.height}) · ${describeHeightSeedReplacement(stagedSeed.summary)}`}
                            </span>
                            <button
                              type="button"
                              data-height-seed-apply=""
                              onClick={applyStagedSeed}
                            >
                              Apply seed
                            </button>
                            <button
                              type="button"
                              data-height-seed-cancel=""
                              onClick={cancelStagedSeed}
                            >
                              Cancel seed
                            </button>
                          </span>
                        )}
                      </span>
                    )}
                    {surfaceChannel === 'height' && (
                      <>
                        <span data-height-value-controls="">
                          <input
                            type="range"
                            min={0}
                            max={255}
                            step={1}
                            value={heightValue}
                            aria-label="Height value"
                            data-height-value-slider=""
                            onChange={(event) => {
                              const value = Math.round(
                                Number(event.target.value),
                              )
                              if (Number.isFinite(value)) {
                                onHeightValueChange?.(
                                  Math.max(0, Math.min(255, value)),
                                )
                              }
                            }}
                          />
                          <input
                            type="number"
                            min={0}
                            max={255}
                            step={1}
                            value={heightValue}
                            aria-label="Height value number"
                            data-height-value-input=""
                            onChange={(event) => {
                              const value = Math.round(
                                Number(event.target.value),
                              )
                              if (
                                Number.isFinite(value) &&
                                value >= 0 &&
                                value <= 255
                              ) {
                                onHeightValueChange?.(value)
                              }
                            }}
                          />
                        </span>
                        <span data-height-note="">
                          {activeTexture.normalMap?.kind === 'height'
                            ? 'Height tools paint elevation only — colour is untouched. 128 is flat.'
                            : 'No height layer yet — create one to paint elevation without touching colour.'}
                        </span>
                        {activeTexture.normalMap?.kind !== 'height' && (
                          <button
                            type="button"
                            data-height-create=""
                            disabled={normalBlockedParts.length > 0}
                            title={
                              normalBlockedParts.length > 0
                                ? 'A part sharing this page is locked or hidden'
                                : undefined
                            }
                            onClick={() => {
                              const pin = pinActiveNormalPage()
                              if (pin === null) return
                              setNormalMapError(onCreateHeightMap(pin))
                            }}
                          >
                            {activeTexture.normalMap === undefined
                              ? 'Create height layer'
                              : 'Replace with height layer'}
                          </button>
                        )}
                        {activeTexture.normalMap?.kind === 'height' &&
                          onResetHeightMap !== undefined && (
                            <button
                              type="button"
                              data-height-reset=""
                              disabled={normalBlockedParts.length > 0}
                              onClick={() => {
                                const pin = pinActiveNormalPage()
                                if (pin === null) return
                                setNormalMapError(onResetHeightMap(pin))
                              }}
                            >
                              Reset height
                            </button>
                          )}
                      </>
                    )}
                  </span>
                )}
                {activeTexture.normalMap !== undefined && (
                  <>
                    {onSetNormalMapEnabled !== undefined && (
                      <button
                        type="button"
                        aria-pressed={activeTexture.normalMap.enabled}
                        data-normal-map-enabled-toggle=""
                        onClick={() => {
                          const pin = pinActiveNormalPage()
                          if (pin === null) return
                          setNormalMapError(
                            onSetNormalMapEnabled(
                              pin,
                              !activeTexture.normalMap!.enabled,
                            ),
                          )
                        }}
                      >
                        {activeTexture.normalMap.enabled
                          ? 'Disable normal'
                          : 'Enable normal'}
                      </button>
                    )}
                    {onSetNormalMapStrength !== undefined && (
                      <span data-normal-map-strength-controls="">
                        <input
                          type="range"
                          min={0}
                          max={4}
                          step={0.05}
                          value={
                            strengthDraft === null
                              ? activeTexture.normalMap.strength
                              : Number(strengthDraft) || 0
                          }
                          aria-label="Normal map strength"
                          data-normal-map-strength-slider=""
                          onChange={(event) =>
                            setStrengthDraft(event.target.value)
                          }
                          onPointerUp={commitStrengthDraft}
                          onBlur={commitStrengthDraft}
                        />
                        <input
                          type="number"
                          min={0}
                          max={4}
                          step={0.1}
                          value={strengthDraft ?? ''}
                          aria-label="Normal map strength value"
                          data-normal-map-strength-input=""
                          onChange={(event) =>
                            setStrengthDraft(event.target.value)
                          }
                          onBlur={commitStrengthDraft}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              commitStrengthDraft()
                            }
                          }}
                        />
                      </span>
                    )}
                  </>
                )}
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
                    // Stage only: pin now, commit later on Apply. Cancel
                    // (picker or staged bar) leaves the document untouched.
                    const pin = pinActiveNormalPage()
                    if (pin === null) return
                    void file
                      .arrayBuffer()
                      .then((buffer) => {
                        setStagedNormal({
                          fileName: file.name,
                          bytes: new Uint8Array(buffer),
                          pin,
                          draftPin: pinPaintDraft({
                            partId,
                            textureId: pin.textureId,
                            channel: surfaceChannel,
                          }),
                        })
                        setDirectXInput(false)
                        setNormalMapError(null)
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
                  disabled={normalBlockedParts.length > 0}
                  title={
                    normalBlockedParts.length > 0
                      ? 'A part sharing this page is locked or hidden'
                      : undefined
                  }
                  onClick={() => normalFileRef.current?.click()}
                >
                  {activeTexture.normalMap === undefined
                    ? 'Import normal PNG'
                    : 'Replace normal PNG'}
                </button>
                {stagedNormal !== null && (
                  <span data-normal-map-staged-bar="">
                    <span data-normal-map-staged-name="">
                      Staged: {stagedNormal.fileName}
                    </span>
                    <label>
                      <input
                        type="checkbox"
                        checked={directXInput}
                        data-normal-map-directx=""
                        onChange={(event) =>
                          setDirectXInput(event.target.checked)
                        }
                      />
                      DirectX input (invert green once)
                    </label>
                    <button
                      type="button"
                      data-normal-map-apply=""
                      onClick={() => {
                        const error = onAssignNormalMap(
                          stagedNormal.pin,
                          stagedNormal.bytes,
                          { directXInput },
                        )
                        setNormalMapError(error)
                        if (error === null) {
                          setStagedNormal(null)
                          setDirectXInput(false)
                        }
                      }}
                    >
                      Apply normal
                    </button>
                    <button
                      type="button"
                      data-normal-map-cancel=""
                      onClick={() => {
                        setStagedNormal(null)
                        setDirectXInput(false)
                        setNormalMapError(null)
                      }}
                    >
                      Cancel
                    </button>
                  </span>
                )}
                {activeTexture.normalMap !== undefined &&
                  onRemoveNormalMap !== undefined && (
                    <button
                      type="button"
                      data-normal-map-remove=""
                      disabled={normalBlockedParts.length > 0}
                      onClick={() => {
                        const pin = pinActiveNormalPage()
                        if (pin === null) return
                        setStagedNormal(null)
                        setNormalMapError(onRemoveNormalMap(pin))
                      }}
                    >
                      Remove normal
                    </button>
                  )}
                {onNormalLitPreviewChange !== undefined && (
                  <span data-normal-lit-controls="">
                    <button
                      type="button"
                      aria-pressed={normalLitPreview}
                      data-normal-lit-toggle=""
                      onClick={() =>
                        onNormalLitPreviewChange(!normalLitPreview)
                      }
                    >
                      {normalLitPreview ? 'Flat view' : 'Lit view'}
                    </button>
                    {normalLitPreview && (
                      <>
                        <label>
                          Light azimuth{' '}
                          <input
                            type="range"
                            min={-180}
                            max={180}
                            step={1}
                            value={normalLitLight.azimuthDegrees}
                            data-normal-lit-azimuth=""
                            aria-label="Comparison light azimuth"
                            onChange={(event) =>
                              onNormalLitLightChange?.({
                                ...normalLitLight,
                                azimuthDegrees: Number(event.target.value),
                              })
                            }
                          />
                          {normalLitLight.azimuthDegrees}°
                        </label>
                        <label>
                          Light elevation{' '}
                          <input
                            type="range"
                            min={-90}
                            max={90}
                            step={1}
                            value={normalLitLight.elevationDegrees}
                            data-normal-lit-elevation=""
                            aria-label="Comparison light elevation"
                            onChange={(event) =>
                              onNormalLitLightChange?.({
                                ...normalLitLight,
                                elevationDegrees: Number(
                                  event.target.value,
                                ),
                              })
                            }
                          />
                          {normalLitLight.elevationDegrees}°
                        </label>
                      </>
                    )}
                    <span data-normal-lit-note="">
                      Temporary lit comparison only — not saved. Exit via
                      the viewport Lighting preview banner, Escape, or
                      leaving Paint; the saved lighting is then restored.
                    </span>
                  </span>
                )}
                {normalMapError !== null && (
                  <span data-normal-map-error="" role="alert">
                    {normalMapError}
                  </span>
                )}
              </span>
              </span>
            )}
            <span className="texture-canvas-hint">
              {paintJobActive
                ? 'PREVIEW — alternate paint job · painting disabled until preview ends'
                : stagedSeed !== null
                  ? 'SEED PREVIEW — seeded height shown as grayscale · Apply to keep (one undo) or Cancel to discard · painting disabled'
                : surfaceChannel === 'height'
                  ? activeTexture.normalMap?.kind === 'height'
                    ? 'Height · pencil, line, rectangle, fill and sample paint elevation only · colour untouched'
                    : 'Height · create a height layer first · colour untouched'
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
            <section
              className="texture-canvas-section texture-canvas-section--uv"
              aria-label="UV and material"
              data-paint-uv-section=""
            >
              <h3 className="texture-canvas-section-title">UV / Material</h3>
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
            <MaterialInspector
              document={document}
              faceIds={
                uvSelectionFaceIds ??
                (selectedFaceId !== null ? [selectedFaceId] : [])
              }
              viewState={{ hiddenPartIds, lockedPartIds }}
              onCommit={onApplyUvDocument}
            />
            </section>
          )}
        </>
        ))}
      <div
        className="paint-panel-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize paint panel"
        aria-valuemin={260}
        aria-valuemax={560}
        aria-valuenow={panelWidth}
        tabIndex={0}
        data-paint-panel-resize=""
        onKeyDown={(event) => {
          if (event.key === 'ArrowRight') {
            event.preventDefault()
            setPanelWidth((current) => clampPaintPanelWidth(current + 16))
          } else if (event.key === 'ArrowLeft') {
            event.preventDefault()
            setPanelWidth((current) => clampPaintPanelWidth(current - 16))
          }
        }}
        onPointerDown={(event) => {
          event.preventDefault()
          const startX = event.clientX
          const startWidth = panelWidth
          const onMove = (moveEvent: PointerEvent): void => {
            setPanelWidth(
              clampPaintPanelWidth(startWidth + (moveEvent.clientX - startX)),
            )
          }
          const onUp = (): void => {
            window.removeEventListener('pointermove', onMove)
            window.removeEventListener('pointerup', onUp)
          }
          window.addEventListener('pointermove', onMove)
          window.addEventListener('pointerup', onUp)
        }}
      />
    </section>
  )
}
