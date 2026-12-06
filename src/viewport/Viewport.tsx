/**
 * Three.js editor viewport.
 *
 * One WebGL renderer and scene live for the component's lifetime. The plain
 * project document is synchronised into a `DocumentScene`, while the camera
 * rig owns orbit, pan, zoom and the orthographic named views. Pointer gestures
 * distinguish a click from a drag so selecting a part never changes the
 * camera, and a background drag without movement only clears the selection.
 */

import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
} from 'react'
import * as THREE from 'three'
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js'
import type { PartRecord, ProjectDocument, Vec3 } from '../editor/document'
import { collectGroupPartIds, findNode } from '../editor/groupNodes'
import {
  canTransformNode,
  findPartContainingFace,
  isFacePaintable,
  isPartEditable,
  type PartViewState,
} from '../editor/editability'
import type { EyedropSample } from '../paint/eyedropper'
import type { StrokeSample } from '../paint/stroke'
import {
  ViewportCamera,
  type ActiveCameraView,
  type CameraInteractionMode,
  type NamedView,
} from './cameraControls'
import {
  combinePartBounds,
  frameSelectionPartIds,
} from './frameSelection'
import {
  createNodeWorldMatrix,
  readPartHit,
  type PoseOverrideMap,
} from './meshGeometry'
import {
  pivotFromWorldPosition,
  pivotHandleMatrix,
  pivotWorldPosition,
} from './pivotHandle'
import { paintSampleFromHit } from './paintInteraction'
import {
  worldMatrixToLocalTransform,
  type NodeLocalTransform,
} from './partTransform'
import { DocumentScene } from './sceneObjects'
import {
  gestureSnapSteps,
  type SnapSettings,
} from './snapSettings'
import {
  axisDragAmount,
  faceNormal,
  normalizedScreenDirection,
  pointCentroid,
  pullDragDistance,
  pullHandlePlacement,
} from './shapeMath'
import { pickShapeFaceFromIntersections } from './shapePicking'
import type { ShapeFaceHit } from './shapePicking'
import {
  canHoverShapeFace,
  insetFaceControlState,
  selectedCornersMovable,
  SHAPE_FACE_ACTIONS,
  shapeOverlayVisibility,
} from './shapeSelection'
import { isPointOccluded } from './shapeVisibility'

/** Visible transform tools backed by a Three.js handle. */
export type TransformTool = 'move' | 'rotate' | 'resize'

/** Object transforms parts; Shape picks faces; Paint brushes pixels; Animate rigs pivots. */
export type EditorMode = 'object' | 'shape' | 'paint' | 'animate'

/** Shared painter mode used by the 3D brush and 2D canvas. */
export type PaintTool =
  | 'pencil'
  | 'eraser'
  | 'eyedropper'
  | 'fill'
  | 'line'
  | 'rectangle'

export type ShapeAxis = 'x' | 'y' | 'z'

export interface ViewportHandle {
  /** Look along the requested document axis with the orthographic camera. */
  setNamedView: (view: NamedView) => void
  /** Restore the saved free-perspective 3D camera. */
  setPerspectiveView: () => void
  /** Fit the selected part, or the whole scene when nothing is selected. */
  frameSelection: () => void
  /** Fit specific document parts, such as a freshly imported group. */
  framePartIds: (partIds: readonly string[]) => void
}

export interface ViewportProps {
  document: ProjectDocument
  /** Session-only parts that leave the viewport, picking and UV guides. */
  hiddenPartIds: ReadonlySet<string>
  /** Session-only parts that stay visible but reject edits and paint. */
  lockedPartIds: ReadonlySet<string>
  selectedPartId: string | null
  /** Every part selected in the Parts panel, including multi-selection. */
  selectedPartIds: readonly string[]
  /** Selected group row; kept separate from the mesh-part selection. */
  selectedGroupId: string | null
  interactionMode: CameraInteractionMode
  transformTool: TransformTool | null
  /** Move or rotate while previewing a timeline clip; null hides handles. */
  animateTool?: 'move' | 'rotate' | null
  /** Sampled clip poses merged with staging; never written to the document. */
  poseOverrides?: PoseOverrideMap
  snapEnabled: boolean
  /** Session-only Snap increments shared by every snapping gesture. */
  snapSettings: SnapSettings
  /** Preview vertex snapping on animated models; never touches the document. */
  vertexSnap?: boolean
  mode: EditorMode
  /** Primary face for single-face Pull, Shrink and Grow. */
  selectedFaceId: string | null
  /** Every face in the Shape-mode selection; highlighted together. */
  selectedFaceIds: readonly string[]
  selectedCornerIds: readonly string[]
  /** Face highlighted from the 2D texture canvas, linked back into 3D. */
  highlightFace?: ShapeFaceHit | null
  /** Report the face under the pointer so the 2D canvas can mirror it. */
  onHoverFace?: (face: ShapeFaceHit | null) => void
  /** Faces is the default; Edit Points reveals the existing corner targets. */
  pointEditing: boolean
  onTogglePointEditing: () => void
  onSelectPart: (partId: string | null) => void
  /** Select a part and face together from a Shape-mode click. */
  onPickShape: (
    partId: string | null,
    faceId: string | null,
    additive: boolean,
  ) => void
  /** Merge the selected same-part coplanar faces into one editable face. */
  onJoinFaces?: () => void
  /** Remove redundant coplanar seams across every visible, unlocked part. */
  onSimplifyModel?: () => void
  /** Session-only pull setting: absorb coplanar new side quads. */
  autoJoinOnPull?: boolean
  onToggleAutoJoinOnPull?: () => void
  /** Add or remove one corner from the Shape-mode selection. */
  onToggleCorner: (vertexId: string) => void
  /** Begin one undoable Shape drag. */
  onShapeDragStart?: (kind: 'corners' | 'pull') => void
  /** Move selected corners along one part-local axis. */
  onCornerDragPreview?: (axis: ShapeAxis, delta: number) => void
  /** Pull the selected face along its normal; zero restores the preview. */
  onPullPreview?: (distance: number) => void
  /** Finish the Shape drag so the session records one history step. */
  onShapeDragEnd?: () => void
  /** Abandon the Shape drag and restore its pre-drag snapshot. */
  onShapeDragCancel?: () => void
  /** Scale the selected cap by a relative factor. */
  onCapScale?: (factor: number) => void
  /** Inset the selected face and keep its center selected for Pull Face. */
  onInsetFace?: () => void
  /** Begin one undoable transform gesture. */
  onTransformStart?: () => void
  /** Intermediate local transform while a handle is being dragged. */
  onTransformPreview?: (
    nodeId: string,
    transform: NodeLocalTransform,
  ) => void
  /** Finish the gesture so the session can record one history step. */
  onTransformEnd?: () => void
  /** Animate Rig: expose the selected node's pivot marker and handle. */
  setPivotEnabled?: boolean
  /** Begin one undoable pivot drag. */
  onPivotStart?: () => void
  /** Move the saved pivot to a new local position without moving the mesh. */
  onPivotPreview?: (nodeId: string, pivot: Vec3) => void
  /** Finish the pivot drag so the session records one history step. */
  onPivotEnd?: () => void
  /** Begin one 3D paint gesture at the first mapped ray hit. */
  onPaintStart?: (sample: StrokeSample) => void
  /** Continue the active 3D paint gesture at a new mapped ray hit. */
  onPaintSample?: (sample: StrokeSample) => void
  /** Finish the paint gesture as one undo step. */
  onPaintEnd?: () => void
  /** Abandon a paint gesture and restore its starting pixels. */
  onPaintCancel?: () => void
  /** Active paint tool; the eyedropper uses a click-only gesture. */
  paintTool: PaintTool
  /** Report a click-only eyedropper sample from the hit face's own page. */
  onEyedrop?: (sample: EyedropSample) => void
  /** Fill the clicked mapped face with the current paint colour. */
  onFillFace?: (sample: StrokeSample) => void
  /** Report a locked or hidden 3D paint target so the panel can explain it. */
  onBlockedPaint?: (partId: string) => void
  /** Report which camera view control should appear active. */
  onCameraViewChange?: (view: ActiveCameraView) => void
  /** Apply PS1 stepped shading to model materials; off shows authored colour. */
  ditheredLighting: boolean
}

interface DragState {
  pointerId: number
  startX: number
  startY: number
  lastX: number
  lastY: number
  mode: 'orbit' | 'pan' | 'select' | 'paint' | 'eyedropper' | 'fill'
  partId: string | null
  additive: boolean
  moved: boolean
}

interface ViewportRuntime {
  renderer: THREE.WebGLRenderer
  scene: THREE.Scene
  cameraRig: ViewportCamera
  documentScene: DocumentScene
  requestRender: () => void
  setSelection: (partId: string | null, groupId: string | null) => void
  syncTransform: () => void
  syncShapeScene: () => void
  syncShapeOverlay: () => void
  clearShapeHover: () => void
  setDitheredLighting: (enabled: boolean) => void
  setVertexSnap: (enabled: boolean) => void
}

const DRAG_THRESHOLD_PX = 4
const EMPTY_POSE_OVERRIDES: PoseOverrideMap = new Map()

const AXIS_HANDLE_OFFSET_PX = 46
const PULL_HANDLE_OFFSET_PX = 72

const Viewport = forwardRef<ViewportHandle, ViewportProps>(function Viewport(
  props,
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null)
  const runtimeRef = useRef<ViewportRuntime | null>(null)
  const onSelectRef = useRef(props.onSelectPart)
  const selectedPartIdRef = useRef(props.selectedPartId)
  const selectedPartIdsRef = useRef(props.selectedPartIds)
  const selectedGroupIdRef = useRef(props.selectedGroupId)
  const interactionModeRef = useRef(props.interactionMode)
  const documentRef = useRef(props.document)
  const hiddenPartIdsRef = useRef(props.hiddenPartIds)
  const lockedPartIdsRef = useRef(props.lockedPartIds)
  const transformToolRef = useRef(props.transformTool)
  const animateToolRef = useRef(props.animateTool ?? null)
  const poseOverridesRef = useRef(
    props.poseOverrides ?? EMPTY_POSE_OVERRIDES,
  )
  const snapEnabledRef = useRef(props.snapEnabled)
  const snapSettingsRef = useRef(props.snapSettings)
  const onTransformStartRef = useRef(props.onTransformStart)
  const onTransformPreviewRef = useRef(props.onTransformPreview)
  const onTransformEndRef = useRef(props.onTransformEnd)
  const setPivotEnabledRef = useRef(props.setPivotEnabled ?? false)
  const onPivotStartRef = useRef(props.onPivotStart)
  const onPivotPreviewRef = useRef(props.onPivotPreview)
  const onPivotEndRef = useRef(props.onPivotEnd)
  const modeRef = useRef(props.mode)
  const selectedFaceIdRef = useRef(props.selectedFaceId)
  const selectedFaceIdsRef = useRef(props.selectedFaceIds)
  const selectedCornerIdsRef = useRef(props.selectedCornerIds)
  const highlightFaceRef = useRef(props.highlightFace ?? null)
  const onHoverFaceRef = useRef(props.onHoverFace)
  const pointEditingRef = useRef(props.pointEditing)
  const onPickShapeRef = useRef(props.onPickShape)
  const onJoinFacesRef = useRef(props.onJoinFaces)
  const onToggleCornerRef = useRef(props.onToggleCorner)
  const onShapeDragStartRef = useRef(props.onShapeDragStart)
  const onCornerDragPreviewRef = useRef(props.onCornerDragPreview)
  const onPullPreviewRef = useRef(props.onPullPreview)
  const onShapeDragEndRef = useRef(props.onShapeDragEnd)
  const onShapeDragCancelRef = useRef(props.onShapeDragCancel)
  const onPaintStartRef = useRef(props.onPaintStart)
  const onPaintSampleRef = useRef(props.onPaintSample)
  const onPaintEndRef = useRef(props.onPaintEnd)
  const onPaintCancelRef = useRef(props.onPaintCancel)
  const paintToolRef = useRef(props.paintTool)
  const onEyedropRef = useRef(props.onEyedrop)
  const onFillFaceRef = useRef(props.onFillFace)
  const onBlockedPaintRef = useRef(props.onBlockedPaint)
  const onCameraViewChangeRef = useRef(props.onCameraViewChange)
  const ditheredLightingRef = useRef(props.ditheredLighting)

  useEffect(() => {
    onSelectRef.current = props.onSelectPart
  }, [props.onSelectPart])

  useEffect(() => {
    selectedPartIdRef.current = props.selectedPartId
  }, [props.selectedPartId])

  useEffect(() => {
    selectedPartIdsRef.current = props.selectedPartIds
  }, [props.selectedPartIds])

  useEffect(() => {
    selectedGroupIdRef.current = props.selectedGroupId
  }, [props.selectedGroupId])

  useEffect(() => {
    interactionModeRef.current = props.interactionMode
  }, [props.interactionMode])

  useEffect(() => {
    documentRef.current = props.document
  }, [props.document])

  useEffect(() => {
    hiddenPartIdsRef.current = props.hiddenPartIds
  }, [props.hiddenPartIds])

  useEffect(() => {
    lockedPartIdsRef.current = props.lockedPartIds
  }, [props.lockedPartIds])

  useEffect(() => {
    transformToolRef.current = props.transformTool
  }, [props.transformTool])

  useEffect(() => {
    animateToolRef.current = props.animateTool ?? null
  }, [props.animateTool])

  useEffect(() => {
    poseOverridesRef.current =
      props.poseOverrides ?? EMPTY_POSE_OVERRIDES
  }, [props.poseOverrides])

  useEffect(() => {
    snapEnabledRef.current = props.snapEnabled
  }, [props.snapEnabled])

  useEffect(() => {
    snapSettingsRef.current = props.snapSettings
  }, [props.snapSettings])

  useEffect(() => {
    onTransformStartRef.current = props.onTransformStart
  }, [props.onTransformStart])

  useEffect(() => {
    onTransformPreviewRef.current = props.onTransformPreview
  }, [props.onTransformPreview])

  useEffect(() => {
    onTransformEndRef.current = props.onTransformEnd
  }, [props.onTransformEnd])

  useEffect(() => {
    setPivotEnabledRef.current = props.setPivotEnabled ?? false
  }, [props.setPivotEnabled])

  useEffect(() => {
    onPivotStartRef.current = props.onPivotStart
  }, [props.onPivotStart])

  useEffect(() => {
    onPivotPreviewRef.current = props.onPivotPreview
  }, [props.onPivotPreview])

  useEffect(() => {
    onPivotEndRef.current = props.onPivotEnd
  }, [props.onPivotEnd])

  useEffect(() => {
    modeRef.current = props.mode
  }, [props.mode])

  useEffect(() => {
    selectedFaceIdRef.current = props.selectedFaceId
  }, [props.selectedFaceId])

  useEffect(() => {
    selectedFaceIdsRef.current = props.selectedFaceIds
  }, [props.selectedFaceIds])

  useEffect(() => {
    selectedCornerIdsRef.current = props.selectedCornerIds
  }, [props.selectedCornerIds])

  useEffect(() => {
    highlightFaceRef.current = props.highlightFace ?? null
    runtimeRef.current?.syncShapeScene()
  }, [props.highlightFace])

  useEffect(() => {
    onHoverFaceRef.current = props.onHoverFace
  }, [props.onHoverFace])

  useEffect(() => {
    pointEditingRef.current = props.pointEditing
  }, [props.pointEditing])

  useEffect(() => {
    onPickShapeRef.current = props.onPickShape
  }, [props.onPickShape])

  useEffect(() => {
    onJoinFacesRef.current = props.onJoinFaces
  }, [props.onJoinFaces])

  useEffect(() => {
    onToggleCornerRef.current = props.onToggleCorner
  }, [props.onToggleCorner])

  useEffect(() => {
    onShapeDragStartRef.current = props.onShapeDragStart
  }, [props.onShapeDragStart])

  useEffect(() => {
    onCornerDragPreviewRef.current = props.onCornerDragPreview
  }, [props.onCornerDragPreview])

  useEffect(() => {
    onPullPreviewRef.current = props.onPullPreview
  }, [props.onPullPreview])

  useEffect(() => {
    onShapeDragEndRef.current = props.onShapeDragEnd
  }, [props.onShapeDragEnd])

  useEffect(() => {
    onShapeDragCancelRef.current = props.onShapeDragCancel
  }, [props.onShapeDragCancel])

  useEffect(() => {
    onPaintStartRef.current = props.onPaintStart
  }, [props.onPaintStart])

  useEffect(() => {
    onPaintSampleRef.current = props.onPaintSample
  }, [props.onPaintSample])

  useEffect(() => {
    onPaintEndRef.current = props.onPaintEnd
  }, [props.onPaintEnd])

  useEffect(() => {
    onPaintCancelRef.current = props.onPaintCancel
  }, [props.onPaintCancel])

  useEffect(() => {
    paintToolRef.current = props.paintTool
  }, [props.paintTool])

  useEffect(() => {
    onEyedropRef.current = props.onEyedrop
  }, [props.onEyedrop])

  useEffect(() => {
    onFillFaceRef.current = props.onFillFace
  }, [props.onFillFace])

  useEffect(() => {
    onBlockedPaintRef.current = props.onBlockedPaint
  }, [props.onBlockedPaint])

  useEffect(() => {
    onCameraViewChangeRef.current = props.onCameraViewChange
  }, [props.onCameraViewChange])

  useEffect(() => {
    ditheredLightingRef.current = props.ditheredLighting
    runtimeRef.current?.setDitheredLighting(props.ditheredLighting)
  }, [props.ditheredLighting])

  useEffect(() => {
    runtimeRef.current?.setVertexSnap(props.vertexSnap === true)
  }, [props.vertexSnap])

  useEffect(() => {
    const host = hostRef.current
    if (host === null) {
      return
    }

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
    })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.setClearColor(0x000000, 0)
    renderer.domElement.setAttribute('aria-label', '3D viewport')
    renderer.domElement.style.touchAction = 'none'
    host.appendChild(renderer.domElement)

    const scene = new THREE.Scene()
    scene.add(new THREE.HemisphereLight(0xdfe9ff, 0x1a2029, 1.15))

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.8)
    keyLight.position.set(6, 10, 8)
    scene.add(keyLight)

    const fillLight = new THREE.DirectionalLight(0x9bb7ff, 0.5)
    fillLight.position.set(-8, 5, -6)
    scene.add(fillLight)

    const grid = new THREE.GridHelper(20, 20, 0x5d7fa3, 0x2f3945)
    grid.material.transparent = true
    grid.material.opacity = 0.85
    scene.add(grid)

    const documentScene = new DocumentScene({
      ditheredLighting: ditheredLightingRef.current,
      vertexSnap: props.vertexSnap === true,
      vertexSnapAspect: host.clientWidth / Math.max(host.clientHeight, 1),
    })
    scene.add(documentScene.root)

    const shapeGroup = new THREE.Group()
    shapeGroup.name = 'ShapeOverlay'
    scene.add(shapeGroup)

    const shapeOverlay = document.createElement('div')
    shapeOverlay.className = 'shape-overlay'
    shapeOverlay.dataset.shapeOverlay = ''
    host.appendChild(shapeOverlay)
    host.dataset.hoveredPartId = ''
    host.dataset.hoveredFaceId = ''

    const cameraRig = new ViewportCamera()
    cameraRig.setViewportSize(host.clientWidth, host.clientHeight)

    const notifyCameraView = (): void => {
      onCameraViewChangeRef.current?.(cameraRig.view)
    }

    let dirty = true
    const requestRender = (): void => {
      dirty = true
    }

    let selection: THREE.BoxHelper | THREE.Box3Helper | null = null

    const clearSelection = (): void => {
      if (selection === null) {
        return
      }
      scene.remove(selection)
      selection.geometry.dispose()
      const material = selection.material as THREE.Material
      material.dispose()
      selection = null
    }

    const selectionBoxForGroup = (groupId: string): THREE.Box3 | null => {
      const box = new THREE.Box3()
      let found = false

      for (const partId of collectGroupPartIds(documentRef.current, groupId)) {
        const partObject = documentScene.getPartObject(partId)
        if (partObject === undefined) {
          continue
        }
        partObject.object.updateMatrixWorld(true)
        box.expandByObject(partObject.object)
        found = true
      }

      return found ? box : null
    }

    const setSelection = (
      partId: string | null,
      groupId: string | null,
    ): void => {
      clearSelection()

      let helper: THREE.BoxHelper | THREE.Box3Helper | null = null

      if (partId !== null) {
        const partObject = documentScene.getPartObject(partId)
        if (partObject !== undefined) {
          helper = new THREE.BoxHelper(partObject.object, 0xffc857)
        }
      } else if (groupId !== null) {
        const box = selectionBoxForGroup(groupId)
        if (box !== null) {
          helper = new THREE.Box3Helper(box, 0xffc857)
        }
      }

      if (helper === null) {
        return
      }

      const material = helper.material as THREE.LineBasicMaterial
      material.depthTest = false
      material.transparent = true
      material.opacity = 0.95
      helper.renderOrder = 10
      selection = helper
      scene.add(helper)
    }

    const transformProxy = new THREE.Object3D()
    transformProxy.name = 'TransformProxy'
    scene.add(transformProxy)

    const transformControls = new TransformControls(
      cameraRig.camera,
      renderer.domElement,
    )
    transformControls.setSize(0.85)
    const transformHelper = transformControls.getHelper()
    scene.add(transformHelper)
    transformControls.detach()

    let attachedNodeId: string | null = null
    let pivotEditActive = false
    let pivotDragBaseline: {
      node: NonNullable<ReturnType<typeof findNode>>
      document: ProjectDocument
    } | null = null

    const pivotMarker = new THREE.Group()
    pivotMarker.name = 'RigPivotMarker'
    pivotMarker.visible = false
    const pivotMarkerMaterial = new THREE.LineBasicMaterial({
      color: 0xffc857,
      depthTest: false,
      transparent: true,
      opacity: 0.98,
    })
    const pivotMarkerLines = new THREE.LineSegments(
      new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(-0.3, 0, 0),
        new THREE.Vector3(0.3, 0, 0),
        new THREE.Vector3(0, -0.3, 0),
        new THREE.Vector3(0, 0.3, 0),
        new THREE.Vector3(0, 0, -0.3),
        new THREE.Vector3(0, 0, 0.3),
      ]),
      pivotMarkerMaterial,
    )
    pivotMarkerLines.renderOrder = 12
    pivotMarker.add(pivotMarkerLines)
    scene.add(pivotMarker)

    const currentViewState = (): PartViewState => ({
      hiddenPartIds: hiddenPartIdsRef.current,
      lockedPartIds: lockedPartIdsRef.current,
    })

    const syncPivotMarker = (): void => {
      if (modeRef.current !== 'animate') {
        pivotMarker.visible = false
        return
      }

      const groupId = selectedGroupIdRef.current
      const partId = groupId === null ? selectedPartIdRef.current : null
      const nodeId = groupId ?? partId
      const node =
        nodeId === null ? undefined : findNode(documentRef.current, nodeId)
      if (node === undefined) {
        pivotMarker.visible = false
        return
      }

      pivotMarker.position.copy(
        pivotWorldPosition(
          node,
          documentRef.current,
          poseOverridesRef.current,
        ),
      )
      pivotMarker.visible = true
    }

    const syncTransform = (): void => {
      syncPivotMarker()

      const groupId = selectedGroupIdRef.current
      const partId = groupId === null ? selectedPartIdRef.current : null
      const nodeId = groupId ?? partId
      const tool = transformToolRef.current
      const animateTool = animateToolRef.current
      const viewState = currentViewState()
      const pivotMode =
        modeRef.current === 'animate' && setPivotEnabledRef.current
      const animateTransform =
        modeRef.current === 'animate' && !pivotMode && animateTool !== null
      const useHandles =
        nodeId !== null &&
        interactionModeRef.current === 'orbit' &&
        canTransformNode(documentRef.current, nodeId, viewState) &&
        (pivotMode ||
          (modeRef.current === 'object' && tool !== null) ||
          animateTransform)

      if (!useHandles) {
        pivotEditActive = false
        transformControls.detach()
        attachedNodeId = null
        requestRender()
        return
      }

      const node = findNode(documentRef.current, nodeId)
      const partObject =
        groupId === null && partId !== null
          ? documentScene.getPartObject(partId)
          : undefined

      if (
        node === undefined ||
        (groupId === null && partObject === undefined)
      ) {
        pivotEditActive = false
        transformControls.detach()
        attachedNodeId = null
        requestRender()
        return
      }

      if (!transformControls.dragging) {
        const position = new THREE.Vector3()
        const rotation = new THREE.Quaternion()
        const scale = new THREE.Vector3()
        let handleWorld: THREE.Matrix4

        if (pivotMode) {
          handleWorld = pivotHandleMatrix(
            node,
            documentRef.current,
            poseOverridesRef.current,
          )
        } else if (partObject !== undefined) {
          partObject.object.updateMatrixWorld(true)
          handleWorld = partObject.object.matrixWorld
            .clone()
            .multiply(
              new THREE.Matrix4().makeTranslation(
                node.pivot.x,
                node.pivot.y,
                node.pivot.z,
              ),
            )
        } else {
          handleWorld = createNodeWorldMatrix(
            node,
            documentRef.current,
            poseOverridesRef.current,
          ).multiply(
            new THREE.Matrix4().makeTranslation(
              node.pivot.x,
              node.pivot.y,
              node.pivot.z,
            ),
          )
        }

        handleWorld.decompose(position, rotation, scale)
        transformProxy.position.copy(position)
        transformProxy.quaternion.copy(rotation)
        transformProxy.scale.copy(scale)
        transformProxy.updateMatrixWorld(true)
      }

      attachedNodeId = node.id
      pivotEditActive = pivotMode
      transformControls.setMode(
        pivotMode
          ? 'translate'
          : animateTransform
            ? animateTool === 'rotate'
              ? 'rotate'
              : 'translate'
            : tool === 'move'
              ? 'translate'
              : tool === 'rotate'
                ? 'rotate'
                : 'scale',
      )
      transformControls.setSpace(
        pivotMode
          ? 'world'
          : animateTransform
            ? animateTool === 'rotate'
              ? 'local'
              : 'world'
            : tool !== 'rotate'
              ? 'world'
              : 'local',
      )
      const snap = snapEnabledRef.current
      const steps = gestureSnapSteps(snap, snapSettingsRef.current)
      transformControls.setTranslationSnap(steps.translation)
      transformControls.setRotationSnap(steps.rotation)
      transformControls.setScaleSnap(steps.scale)
      transformControls.attach(transformProxy)
      requestRender()
    }

    const onTransformObjectChange = (): void => {
      if (!transformControls.dragging || attachedNodeId === null) {
        return
      }

      transformProxy.updateMatrixWorld(true)

      if (pivotEditActive && pivotDragBaseline !== null) {
        const target = new THREE.Vector3().setFromMatrixPosition(
          transformProxy.matrixWorld,
        )
        const pivot = pivotFromWorldPosition(
          pivotDragBaseline.node,
          pivotDragBaseline.document,
          target,
        )
        onPivotPreviewRef.current?.(attachedNodeId, pivot)
        requestRender()
        return
      }

      const node = findNode(documentRef.current, attachedNodeId)
      if (node === undefined) {
        return
      }

      const transform = worldMatrixToLocalTransform(
        node,
        documentRef.current,
        transformProxy.matrixWorld,
        poseOverridesRef.current,
      )
      onTransformPreviewRef.current?.(node.id, transform)
      requestRender()
    }

    const onTransformDraggingChanged = (event: {
      value: unknown
    }): void => {
      if (Boolean(event.value)) {
        if (pivotEditActive && attachedNodeId !== null) {
          const node = findNode(documentRef.current, attachedNodeId)
          pivotDragBaseline =
            node === undefined
              ? null
              : { node, document: documentRef.current }
        } else {
          pivotDragBaseline = null
        }
        if (pivotEditActive) {
          onPivotStartRef.current?.()
        } else {
          onTransformStartRef.current?.()
        }
      } else {
        if (pivotEditActive) {
          onPivotEndRef.current?.()
        } else {
          onTransformEndRef.current?.()
        }
        pivotDragBaseline = null
      }
      requestRender()
    }

    transformControls.addEventListener('objectChange', onTransformObjectChange)
    transformControls.addEventListener(
      'dragging-changed',
      onTransformDraggingChanged,
    )

    const resize = (): void => {
      const width = host.clientWidth
      const height = host.clientHeight
      if (width === 0 || height === 0) {
        return
      }

      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
      renderer.setSize(width, height, false)
      cameraRig.setViewportSize(width, height)
      documentScene.setVertexSnapAspect(width / height)
      requestRender()
    }

    const resizeObserver = new ResizeObserver(resize)
    resizeObserver.observe(host)
    resize()

    let rafHandle = 0
    let syncShapeOverlay: () => void = () => {}
    const animate = (): void => {
      if (dirty) {
        renderer.render(scene, cameraRig.camera)
        dirty = false
      }
      if (modeRef.current === 'shape') {
        syncShapeOverlay()
      }
      rafHandle = window.requestAnimationFrame(animate)
    }
    rafHandle = window.requestAnimationFrame(animate)

    const raycaster = new THREE.Raycaster()
    const pickPartAt = (clientX: number, clientY: number): string | null => {
      const rect = renderer.domElement.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) {
        return null
      }

      raycaster.setFromCamera(
        new THREE.Vector2(
          ((clientX - rect.left) / rect.width) * 2 - 1,
          -((clientY - rect.top) / rect.height) * 2 + 1,
        ),
        cameraRig.camera,
      )

      for (const hit of raycaster.intersectObjects(
        documentScene.root.children,
        false,
      )) {
        const partId = hit.object.userData.partId
        if (typeof partId === 'string') {
          return partId
        }
      }

      return null
    }

    const pickShapeFaceAt = (
      clientX: number,
      clientY: number,
    ): { partId: string; faceId: string } | null => {
      const rect = renderer.domElement.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) {
        return null
      }

      raycaster.setFromCamera(
        new THREE.Vector2(
          ((clientX - rect.left) / rect.width) * 2 - 1,
          -((clientY - rect.top) / rect.height) * 2 + 1,
        ),
        cameraRig.camera,
      )

      return pickShapeFaceFromIntersections(
        raycaster.intersectObjects(documentScene.root.children, false),
        (partId) => documentScene.getPartObject(partId)?.derived,
      )
    }

    const paintSampleAt = (
      clientX: number,
      clientY: number,
    ): StrokeSample | null => {
      const rect = renderer.domElement.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) {
        return null
      }

      raycaster.setFromCamera(
        new THREE.Vector2(
          ((clientX - rect.left) / rect.width) * 2 - 1,
          -((clientY - rect.top) / rect.height) * 2 + 1,
        ),
        cameraRig.camera,
      )

      for (const hit of raycaster.intersectObjects(
        documentScene.root.children,
        false,
      )) {
        const partId = hit.object.userData.partId
        if (typeof partId !== 'string') {
          continue
        }
        const partObject = documentScene.getPartObject(partId)
        if (partObject === undefined) {
          continue
        }
        const read = readPartHit(hit, partObject.derived)
        if (read === null) {
          continue
        }
        const sample = paintSampleFromHit(documentRef.current, read)
        if (sample !== null) {
          if (!isFacePaintable(documentRef.current, sample.faceId, currentViewState())) {
            const part = findPartContainingFace(
              documentRef.current,
              sample.faceId,
            )
            if (part !== null) {
              onBlockedPaintRef.current?.(part.id)
            }
            return null
          }
          return sample
        }
      }

      return null
    }

    /**
     * The eyedropper inspects only the front-most part face. A solid/unmapped
     * hit is a miss instead of reaching through to a mapped face behind it.
     */
    const eyedropSampleAt = (
      clientX: number,
      clientY: number,
    ): EyedropSample | null => {
      const rect = renderer.domElement.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) {
        return null
      }

      raycaster.setFromCamera(
        new THREE.Vector2(
          ((clientX - rect.left) / rect.width) * 2 - 1,
          -((clientY - rect.top) / rect.height) * 2 + 1,
        ),
        cameraRig.camera,
      )

      for (const hit of raycaster.intersectObjects(
        documentScene.root.children,
        false,
      )) {
        const partId = hit.object.userData.partId
        if (typeof partId !== 'string') {
          continue
        }
        const partObject = documentScene.getPartObject(partId)
        if (partObject === undefined) {
          continue
        }
        const read = readPartHit(hit, partObject.derived)
        if (read === null) {
          return null
        }
        const sample = paintSampleFromHit(documentRef.current, read)
        if (sample === null) {
          return null
        }
        if (!isFacePaintable(documentRef.current, sample.faceId, currentViewState())) {
          const part = findPartContainingFace(
            documentRef.current,
            sample.faceId,
          )
          if (part !== null) {
            onBlockedPaintRef.current?.(part.id)
          }
          return null
        }
        return {
          textureId: sample.textureId,
          x: sample.x,
          y: sample.y,
        }
      }

      return null
    }

    const cornerElements = new Map<string, HTMLButtonElement>()
    const handleElements = new Map<string, HTMLElement>()

    const clearElementMap = (
      elements: Map<string, HTMLElement>,
      keep: ReadonlySet<string>,
    ): void => {
      for (const [key, element] of [...elements]) {
        if (!keep.has(key)) {
          element.remove()
          elements.delete(key)
        }
      }
    }

    const ensureCornerElement = (vertexId: string): HTMLButtonElement => {
      const existing = cornerElements.get(vertexId)
      if (existing !== undefined) {
        return existing
      }

      const element = document.createElement('button')
      element.type = 'button'
      element.className = 'shape-corner'
      element.dataset.vertexId = vertexId
      element.title = `Corner ${vertexId}`
      element.addEventListener('click', (event) => {
        event.preventDefault()
        event.stopPropagation()
        onToggleCornerRef.current?.(vertexId)
      })
      cornerElements.set(vertexId, element)
      shapeOverlay.appendChild(element)
      return element
    }

    interface HandleDragData {
      kind: 'axis' | 'pull'
      axis: ShapeAxis | null
      direction: { x: number; y: number }
      pixelsPerUnit: number
    }

    type DragHandleElement = HTMLButtonElement & {
      shapeDrag?: HandleDragData
    }

    const beginHandleDrag = (
      event: PointerEvent,
      element: HTMLElement,
      data: HandleDragData,
    ): void => {
      event.preventDefault()
      event.stopPropagation()

      const pointerId = event.pointerId
      const startX = event.clientX
      const startY = event.clientY
      let finished = false

      onShapeDragStartRef.current?.(
        data.kind === 'pull' ? 'pull' : 'corners',
      )

      if (element.setPointerCapture !== undefined) {
        element.setPointerCapture(pointerId)
      }

      const cleanup = (): void => {
        if (finished) {
          return
        }
        finished = true
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('keydown', onKeyDown)
        if (element.hasPointerCapture(pointerId)) {
          element.releasePointerCapture(pointerId)
        }
      }

      const onMove = (moveEvent: PointerEvent): void => {
        if (moveEvent.pointerId !== pointerId) {
          return
        }
        moveEvent.preventDefault()

        const deltaX = moveEvent.clientX - startX
        const deltaY = moveEvent.clientY - startY
        const snap = snapEnabledRef.current
          ? snapSettingsRef.current.distance
          : null

        if (data.kind === 'axis' && data.axis !== null) {
          const amount = axisDragAmount(
            deltaX,
            deltaY,
            data.direction,
            data.pixelsPerUnit,
            snap,
          )
          onCornerDragPreviewRef.current?.(data.axis, amount)
        } else {
          const distance = pullDragDistance(
            deltaX,
            deltaY,
            data.direction,
            data.pixelsPerUnit,
            snap,
          )
          onPullPreviewRef.current?.(distance)
        }
      }

      const onUp = (upEvent: PointerEvent): void => {
        if (upEvent.pointerId !== pointerId) {
          return
        }
        cleanup()
        onShapeDragEndRef.current?.()
      }

      const onCancel = (cancelEvent: PointerEvent): void => {
        if (cancelEvent.pointerId !== pointerId) {
          return
        }
        cleanup()
        onShapeDragCancelRef.current?.()
      }

      const onKeyDown = (keyEvent: KeyboardEvent): void => {
        if (keyEvent.key !== 'Escape') {
          return
        }
        keyEvent.preventDefault()
        cleanup()
        onShapeDragCancelRef.current?.()
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('keydown', onKeyDown)
    }

    const ensureHandleElement = (
      key: string,
      className: string,
      label: string,
    ): DragHandleElement => {
      const existing = handleElements.get(key) as
        | DragHandleElement
        | undefined
      if (existing !== undefined) {
        return existing
      }

      const element = document.createElement('button') as DragHandleElement
      element.type = 'button'
      element.className = className
      element.textContent = label
      element.dataset.handle = key
      element.addEventListener('pointerdown', (event) => {
        const data = element.shapeDrag
        if (data !== undefined) {
          beginHandleDrag(event, element, data)
        }
      })
      handleElements.set(key, element)
      shapeOverlay.appendChild(element)
      return element as DragHandleElement
    }

    const updatePullHandleContent = (
      element: DragHandleElement,
      label: string,
      hint: string,
    ): void => {
      let labelElement = element.querySelector<HTMLSpanElement>(
        '.shape-pull-label',
      )
      let hintElement = element.querySelector<HTMLSpanElement>(
        '.shape-pull-hint',
      )

      if (labelElement === null || hintElement === null) {
        element.textContent = ''
        labelElement = document.createElement('span')
        labelElement.className = 'shape-pull-label'
        hintElement = document.createElement('span')
        hintElement.className = 'shape-pull-hint'
        element.append(labelElement, hintElement)
      }

      labelElement.textContent = label
      hintElement.textContent = hint
      element.title = `${label} · ${hint}`
      element.setAttribute('aria-label', `${label}. ${hint}`)
    }

    const projectWorld = (
      world: THREE.Vector3,
    ): { x: number; y: number; visible: boolean } => {
      const rect = renderer.domElement.getBoundingClientRect()
      const projected = world.clone().project(cameraRig.camera)
      return {
        x: (projected.x * 0.5 + 0.5) * rect.width,
        y: (-projected.y * 0.5 + 0.5) * rect.height,
        visible: projected.z <= 1,
      }
    }

    const partCorners = (
      part: PartRecord,
      vertexIds: readonly string[],
    ): { local: Vec3[]; world: THREE.Vector3[] } | null => {
      const positions = new Map(
        part.mesh.vertices.map((vertex) => [
          vertex.id,
          vertex.position,
        ] as const),
      )
      const local: Vec3[] = []
      for (const vertexId of vertexIds) {
        const position = positions.get(vertexId)
        if (position === undefined) {
          return null
        }
        local.push(position)
      }

      const partObject = documentScene.getPartObject(part.id)
      if (partObject === undefined) {
        return null
      }
      partObject.object.updateMatrixWorld(true)
      const world = local.map((position) =>
        new THREE.Vector3(position.x, position.y, position.z).applyMatrix4(
          partObject.object.matrixWorld,
        ),
      )
      return { local, world }
    }

    let shapeSceneKey = ''
    let shapeSceneDocument: ProjectDocument | null = null

    const clearShapeScene = (): void => {
      for (const child of [...shapeGroup.children]) {
        shapeGroup.remove(child)
        const withGeometry = child as THREE.Mesh | THREE.Line
        withGeometry.geometry?.dispose()
        const material = withGeometry.material
        if (Array.isArray(material)) {
          for (const entry of material) {
            entry.dispose()
          }
        } else {
          material?.dispose()
        }
      }
    }

    let hoveredShapeFace: { partId: string; faceId: string } | null = null

    const addFaceHighlight = (
      partId: string,
      faceId: string,
      color: number,
      fillOpacity: number,
      lineOpacity: number,
      renderOrder: number,
    ): void => {
      const part = documentRef.current.parts.find(
        (candidate) => candidate.id === partId,
      )
      if (part === undefined) {
        return
      }

      const face = part.mesh.faces.find(
        (candidate) => candidate.id === faceId,
      )
      if (face === undefined) {
        return
      }

      const corners = partCorners(part, face.vertexIds)
      if (corners === null) {
        return
      }

      const partObject = documentScene.getPartObject(partId)
      if (partObject === undefined) {
        return
      }

      const outlineGeometry = new THREE.BufferGeometry().setFromPoints(
        corners.world,
      )
      const outline = new THREE.LineLoop(
        outlineGeometry,
        new THREE.LineBasicMaterial({
          color,
          depthTest: false,
          transparent: true,
          opacity: lineOpacity,
        }),
      )
      outline.renderOrder = renderOrder + 1
      shapeGroup.add(outline)

      // Fill exactly the triangles the renderer and picker use, so a concave
      // joined face highlights its real surface instead of a fan across it.
      const fillPositions: number[] = []
      partObject.object.updateMatrixWorld(true)
      const worldMatrix = partObject.object.matrixWorld
      for (const triangle of partObject.derived.triangles) {
        if (triangle.faceId !== faceId) {
          continue
        }
        for (const position of triangle.positions) {
          const world = new THREE.Vector3(
            position.x,
            position.y,
            position.z,
          ).applyMatrix4(worldMatrix)
          fillPositions.push(world.x, world.y, world.z)
        }
      }
      if (fillPositions.length > 0) {
        const fillGeometry = new THREE.BufferGeometry()
        fillGeometry.setAttribute(
          'position',
          new THREE.Float32BufferAttribute(fillPositions, 3),
        )
        const fill = new THREE.Mesh(
          fillGeometry,
          new THREE.MeshBasicMaterial({
            color,
            transparent: true,
            opacity: fillOpacity,
            depthTest: false,
            side: THREE.DoubleSide,
          }),
        )
        fill.renderOrder = renderOrder
        shapeGroup.add(fill)
      }
    }

    const syncShapeScene = (): void => {
      const partId = selectedPartIdRef.current
      const faceIds = selectedFaceIdsRef.current
      const mode = modeRef.current
      const highlightedFace =
        highlightFaceRef.current ??
        (mode === 'shape' && !pointEditingRef.current
          ? hoveredShapeFace
          : null)
      const key = `${mode}|${pointEditingRef.current}|${partId ?? ''}|${faceIds.join(',')}|${highlightedFace?.partId ?? ''}|${highlightedFace?.faceId ?? ''}`
      if (key === shapeSceneKey && documentRef.current === shapeSceneDocument) {
        return
      }
      shapeSceneKey = key
      shapeSceneDocument = documentRef.current
      clearShapeScene()

      if (mode !== 'shape' && mode !== 'paint') {
        requestRender()
        return
      }

      const selected = new Set(faceIds)
      if (partId !== null) {
        for (const faceId of faceIds) {
          addFaceHighlight(partId, faceId, 0xffc857, 0.18, 0.95, 19)
        }
      }

      if (
        highlightedFace !== null &&
        !(
          highlightedFace.partId === partId &&
          selected.has(highlightedFace.faceId)
        )
      ) {
        addFaceHighlight(
          highlightedFace.partId,
          highlightedFace.faceId,
          0x8fd3ff,
          0.16,
          0.9,
          17,
        )
      }

      requestRender()
    }

    syncShapeOverlay = (): void => {
      const selectedPartId = selectedPartIdRef.current
      const selectedEditable =
        selectedPartId !== null &&
        isPartEditable(selectedPartId, currentViewState())
      const active =
        modeRef.current === 'shape' && selectedPartId !== null && selectedEditable
      shapeOverlay.style.display = active ? 'block' : 'none'

      if (!active) {
        clearElementMap(cornerElements, new Set())
        clearElementMap(handleElements, new Set())
        return
      }

      const partId = selectedPartIdRef.current!
      const part = documentRef.current.parts.find(
        (candidate) => candidate.id === partId,
      )
      if (part === undefined) {
        return
      }

      const visibility = shapeOverlayVisibility(pointEditingRef.current)

      const partObject = documentScene.getPartObject(partId)
      if (partObject === undefined) {
        return
      }
      partObject.object.updateMatrixWorld(true)
      const worldMatrix = partObject.object.matrixWorld
      const toWorld = (position: Vec3): THREE.Vector3 =>
        new THREE.Vector3(position.x, position.y, position.z).applyMatrix4(
          worldMatrix,
        )

      const cornerKeys = new Set<string>()
      const positions = new Map(
        part.mesh.vertices.map((vertex) => [
          vertex.id,
          vertex.position,
        ] as const),
      )
      const selectedCorners = new Set(selectedCornerIdsRef.current)
      const occludedCornerIds = new Set<string>()

      if (visibility.cornerTargets) {
        const rect = renderer.domElement.getBoundingClientRect()
        const occlusionViewport = {
          viewportWidth: rect.width,
          viewportHeight: rect.height,
        }
        // Keep every part's world matrix current before the occlusion rays run.
        documentScene.root.updateMatrixWorld(true)

        for (const vertex of part.mesh.vertices) {
          cornerKeys.add(vertex.id)
          const element = ensureCornerElement(vertex.id)
          const world = toWorld(vertex.position)
          const screen = projectWorld(world)
          const occluded =
            screen.visible &&
            isPointOccluded(
              world,
              cameraRig.camera,
              raycaster,
              documentScene.root.children,
              occlusionViewport,
            )
          if (occluded) {
            occludedCornerIds.add(vertex.id)
          }

          const hidden = !screen.visible || occluded
          element.style.display = hidden ? 'none' : 'block'
          element.tabIndex = hidden ? -1 : 0
          element.style.left = `${screen.x}px`
          element.style.top = `${screen.y}px`
          element.dataset.position = `${vertex.position.x},${vertex.position.y},${vertex.position.z}`
          element.dataset.selected = selectedCorners.has(vertex.id)
            ? 'true'
            : 'false'
          element.dataset.occluded = occluded ? 'true' : 'false'
        }
      }
      clearElementMap(cornerElements, cornerKeys)

      const handleKeys = new Set<string>()

      const cornerLocal: Vec3[] = []
      for (const vertexId of selectedCornerIdsRef.current) {
        const position = positions.get(vertexId)
        if (position !== undefined) {
          cornerLocal.push(position)
        }
      }

      // A camera switch keeps the selected ids, but an occluded selection
      // removes the axis handles so a hidden point cannot be dragged.
      const anySelectedOccluded = !selectedCornersMovable(
        selectedCornerIdsRef.current,
        occludedCornerIds,
      )

      if (
        visibility.cornerHandles &&
        cornerLocal.length > 0 &&
        !anySelectedOccluded
      ) {
        const centroid = pointCentroid(cornerLocal)
        const centroidScreen = projectWorld(toWorld(centroid))

        for (const axis of ['x', 'y', 'z'] as const) {
          const offset: Vec3 =
            axis === 'x'
              ? { x: 1, y: 0, z: 0 }
              : axis === 'y'
                ? { x: 0, y: 1, z: 0 }
                : { x: 0, y: 0, z: 1 }
          const axisScreen = projectWorld(
            toWorld({
              x: centroid.x + offset.x,
              y: centroid.y + offset.y,
              z: centroid.z + offset.z,
            }),
          )
          const raw = {
            x: axisScreen.x - centroidScreen.x,
            y: axisScreen.y - centroidScreen.y,
          }
          const pixelsPerUnit = Math.hypot(raw.x, raw.y)
          if (pixelsPerUnit < 4) {
            continue
          }

          const direction = normalizedScreenDirection(raw)
          const key = `axis-${axis}`
          handleKeys.add(key)
          const element = ensureHandleElement(
            key,
            `shape-axis-handle shape-axis-handle--${axis}`,
            axis.toUpperCase(),
          )
          element.style.display = 'block'
          element.style.left = `${
            centroidScreen.x + direction.x * AXIS_HANDLE_OFFSET_PX
          }px`
          element.style.top = `${
            centroidScreen.y + direction.y * AXIS_HANDLE_OFFSET_PX
          }px`
          element.dataset.axis = axis
          element.dataset.screenDx = direction.x.toFixed(4)
          element.dataset.screenDy = direction.y.toFixed(4)
          element.dataset.pxPerUnit = pixelsPerUnit.toFixed(4)
          element.shapeDrag = {
            kind: 'axis',
            axis,
            direction,
            pixelsPerUnit,
          }
        }
      }

      const faceId = selectedFaceIdRef.current
      if (
        visibility.facePull &&
        faceId !== null &&
        selectedFaceIdsRef.current.length === 1 &&
        cornerLocal.length === 0
      ) {
        const face = part.mesh.faces.find(
          (candidate) => candidate.id === faceId,
        )
        if (face !== undefined) {
          const corners = partCorners(part, face.vertexIds)
          const normal =
            corners === null ? null : faceNormal(corners.local)
          if (corners !== null && normal !== null) {
            const centroid = pointCentroid(corners.local)
            const centroidScreen = projectWorld(toWorld(centroid))
            const normalScreen = projectWorld(
              toWorld({
                x: centroid.x + normal.x,
                y: centroid.y + normal.y,
                z: centroid.z + normal.z,
              }),
            )
            const raw = {
              x: normalScreen.x - centroidScreen.x,
              y: normalScreen.y - centroidScreen.y,
            }
            const placement = pullHandlePlacement(
              raw,
              Math.hypot(raw.x, raw.y),
            )

            const key = 'pull'
            handleKeys.add(key)
            const element = ensureHandleElement(
              key,
              'shape-pull-handle',
              placement.label,
            )
            updatePullHandleContent(
              element,
              placement.label,
              placement.hint,
            )
            // The pull handle is a two-row CSS grid (label above hint); keep
            // that layout instead of the generic block used by axis handles.
            element.style.display = 'grid'
            element.style.left = `${
              centroidScreen.x +
              placement.direction.x * PULL_HANDLE_OFFSET_PX
            }px`
            element.style.top = `${
              centroidScreen.y +
              placement.direction.y * PULL_HANDLE_OFFSET_PX
            }px`
            element.style.setProperty(
              '--pull-angle',
              `${placement.arrowAngleDeg.toFixed(1)}deg`,
            )
            element.dataset.faceId = face.id
            element.dataset.pullMode = placement.facingCamera
              ? 'facing-camera'
              : 'aligned'
            element.dataset.pullHint = placement.hint
            element.dataset.screenDx = placement.direction.x.toFixed(4)
            element.dataset.screenDy = placement.direction.y.toFixed(4)
            element.dataset.pxPerUnit =
              placement.pixelsPerUnit.toFixed(4)
            element.shapeDrag = {
              kind: 'pull',
              axis: null,
              direction: placement.direction,
              pixelsPerUnit: placement.pixelsPerUnit,
            }
          }
        }
      }

      clearElementMap(handleElements, handleKeys)
    }

    let drag: DragState | null = null

    const endDrag = (): void => {
      if (drag === null) {
        return
      }

      if (renderer.domElement.hasPointerCapture(drag.pointerId)) {
        renderer.domElement.releasePointerCapture(drag.pointerId)
      }
      renderer.domElement.style.cursor = ''
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      drag = null
    }

    const setHoveredShapeFace = (
      next: { partId: string; faceId: string } | null,
    ): void => {
      if (
        hoveredShapeFace?.partId === next?.partId &&
        hoveredShapeFace?.faceId === next?.faceId
      ) {
        return
      }
      hoveredShapeFace = next
      host.dataset.hoveredPartId = next?.partId ?? ''
      host.dataset.hoveredFaceId = next?.faceId ?? ''
      onHoverFaceRef.current?.(next)
      syncShapeScene()
    }

    const clearShapeHover = (): void => {
      setHoveredShapeFace(null)
    }

    const pickMappedFaceAt = (
      clientX: number,
      clientY: number,
    ): ShapeFaceHit | null => {
      const hit = pickShapeFaceAt(clientX, clientY)
      if (hit === null) {
        return null
      }
      const part = documentRef.current.parts.find(
        (candidate) => candidate.id === hit.partId,
      )
      const face = part?.mesh.faces.find(
        (candidate) => candidate.id === hit.faceId,
      )
      return face !== undefined && face.textureId !== null ? hit : null
    }

    const onHoverPointerMove = (event: PointerEvent): void => {
      if (modeRef.current === 'paint') {
        const blocked = drag !== null || transformControls.dragging
        setHoveredShapeFace(
          blocked ? null : pickMappedFaceAt(event.clientX, event.clientY),
        )
        return
      }

      if (
        !canHoverShapeFace({
          shapeMode: modeRef.current === 'shape',
          pointEditing: pointEditingRef.current,
          dragging: drag !== null || transformControls.dragging,
        })
      ) {
        clearShapeHover()
        return
      }

      setHoveredShapeFace(pickShapeFaceAt(event.clientX, event.clientY))
    }

    const onHoverPointerLeave = (): void => {
      clearShapeHover()
    }

    const onPointerMove = (event: PointerEvent): void => {
      if (drag === null || event.pointerId !== drag.pointerId) {
        return
      }

      const deltaX = event.clientX - drag.lastX
      const deltaY = event.clientY - drag.lastY
      drag.lastX = event.clientX
      drag.lastY = event.clientY

      if (drag.mode === 'paint') {
        event.preventDefault()
        const sample = paintSampleAt(event.clientX, event.clientY)
        if (sample !== null) {
          onPaintSampleRef.current?.(sample)
        }
        return
      }

      if (
        !drag.moved &&
        Math.hypot(
          event.clientX - drag.startX,
          event.clientY - drag.startY,
        ) >= DRAG_THRESHOLD_PX
      ) {
        drag.moved = true
      }

      if (!drag.moved) {
        return
      }

      if (drag.mode === 'orbit') {
        cameraRig.orbit(deltaX, deltaY)
        notifyCameraView()
        requestRender()
      } else if (drag.mode === 'pan') {
        cameraRig.pan(deltaX, deltaY)
        requestRender()
      }
    }

    const onPointerUp = (event: PointerEvent): void => {
      if (drag === null || event.pointerId !== drag.pointerId) {
        return
      }

      const finished = drag
      endDrag()

      if (finished.mode === 'paint') {
        onPaintEndRef.current?.()
        return
      }

      if (finished.mode === 'eyedropper') {
        if (!finished.moved) {
          const sample = eyedropSampleAt(finished.startX, finished.startY)
          if (sample !== null) {
            onEyedropRef.current?.(sample)
          }
        }
        return
      }

      if (finished.mode === 'fill') {
        if (!finished.moved) {
          const sample = paintSampleAt(finished.startX, finished.startY)
          if (sample !== null) {
            onFillFaceRef.current?.(sample)
          }
        }
        return
      }

      if (finished.moved) {
        return
      }

      if (modeRef.current === 'shape') {
        if (finished.mode === 'select') {
          const hit = pickShapeFaceAt(finished.startX, finished.startY)
          if (hit !== null) {
            onPickShapeRef.current?.(
              hit.partId,
              hit.faceId,
              finished.additive,
            )
          } else {
            onPickShapeRef.current?.(null, null, finished.additive)
          }
        } else if (finished.mode === 'orbit') {
          onPickShapeRef.current?.(null, null, finished.additive)
        }
        return
      }

      if (finished.mode === 'select') {
        onSelectRef.current(finished.partId)
      } else if (finished.mode === 'orbit') {
        onSelectRef.current(null)
      }
    }

    const onPointerCancel = (event: PointerEvent): void => {
      if (drag === null || event.pointerId !== drag.pointerId) {
        return
      }
      const finished = drag
      endDrag()
      if (finished.mode === 'paint') {
        onPaintCancelRef.current?.()
      }
    }

    const onPointerDown = (event: PointerEvent): void => {
      if (
        drag !== null ||
        event.button !== 0 ||
        event.isPrimary === false ||
        transformControls.dragging
      ) {
        return
      }

      clearShapeHover()
      const partId = pickPartAt(event.clientX, event.clientY)
      const eyedropper =
        modeRef.current === 'paint' &&
        paintToolRef.current === 'eyedropper' &&
        onEyedropRef.current !== undefined
      const fill =
        modeRef.current === 'paint' &&
        paintToolRef.current === 'fill' &&
        onFillFaceRef.current !== undefined
      const lineOrRectangle =
        modeRef.current === 'paint' &&
        (paintToolRef.current === 'line' ||
          paintToolRef.current === 'rectangle')
      const paintSample =
        modeRef.current === 'paint' &&
        !eyedropper &&
        !fill &&
        !lineOrRectangle &&
        onPaintStartRef.current !== undefined
          ? paintSampleAt(event.clientX, event.clientY)
          : null
      const eyedropSample = eyedropper
        ? eyedropSampleAt(event.clientX, event.clientY)
        : null
      const fillSample = fill
        ? paintSampleAt(event.clientX, event.clientY)
        : null
      const mode: DragState['mode'] =
        eyedropSample !== null
          ? 'eyedropper'
          : fillSample !== null
            ? 'fill'
            : paintSample !== null
              ? 'paint'
              : interactionModeRef.current === 'pan'
                ? 'pan'
                : partId === null
                  ? 'orbit'
                  : 'select'

      drag = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        lastX: event.clientX,
        lastY: event.clientY,
        mode,
        partId,
        additive: event.shiftKey && !pointEditingRef.current,
        moved: false,
      }

      if (mode === 'eyedropper') {
        event.preventDefault()
        renderer.domElement.setPointerCapture(event.pointerId)
        renderer.domElement.style.cursor = 'copy'
      } else if (mode === 'fill') {
        event.preventDefault()
        renderer.domElement.setPointerCapture(event.pointerId)
        renderer.domElement.style.cursor = 'cell'
      } else if (mode === 'paint' && paintSample !== null) {
        event.preventDefault()
        renderer.domElement.setPointerCapture(event.pointerId)
        renderer.domElement.style.cursor = 'crosshair'
        onPaintStartRef.current?.(paintSample)
      } else if (mode === 'orbit' || mode === 'pan') {
        event.preventDefault()
        renderer.domElement.setPointerCapture(event.pointerId)
        renderer.domElement.style.cursor = 'grabbing'
      }

      window.addEventListener('pointermove', onPointerMove)
      window.addEventListener('pointerup', onPointerUp)
      window.addEventListener('pointercancel', onPointerCancel)
    }

    const onWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const scale =
        event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1
      cameraRig.zoom(event.deltaY * scale)
      requestRender()
    }

    renderer.domElement.addEventListener('pointerdown', onPointerDown)
    renderer.domElement.addEventListener('pointermove', onHoverPointerMove)
    renderer.domElement.addEventListener('pointerleave', onHoverPointerLeave)
    renderer.domElement.addEventListener('wheel', onWheel, { passive: false })

    runtimeRef.current = {
      renderer,
      scene,
      cameraRig,
      documentScene,
      requestRender,
      setSelection,
      syncTransform,
      syncShapeScene,
      syncShapeOverlay,
      clearShapeHover,
      setDitheredLighting(enabled: boolean): void {
        documentScene.setDitheredLightingEnabled(enabled)
        requestRender()
      },
      setVertexSnap(enabled: boolean): void {
        documentScene.setVertexSnapEnabled(enabled)
        requestRender()
      },
    }

    return () => {
      endDrag()
      resizeObserver.disconnect()
      window.cancelAnimationFrame(rafHandle)

      renderer.domElement.removeEventListener('pointerdown', onPointerDown)
      renderer.domElement.removeEventListener(
        'pointermove',
        onHoverPointerMove,
      )
      renderer.domElement.removeEventListener(
        'pointerleave',
        onHoverPointerLeave,
      )
      renderer.domElement.removeEventListener('wheel', onWheel)

      transformControls.removeEventListener(
        'objectChange',
        onTransformObjectChange,
      )
      transformControls.removeEventListener(
        'dragging-changed',
        onTransformDraggingChanged,
      )
      transformControls.dispose()
      scene.remove(transformHelper)
      scene.remove(transformProxy)

      clearSelection()
      clearShapeScene()
      scene.remove(shapeGroup)
      if (shapeOverlay.parentNode === host) {
        host.removeChild(shapeOverlay)
      }
      documentScene.dispose()
      scene.remove(documentScene.root)

      grid.geometry.dispose()
      grid.material.dispose()
      scene.remove(grid)

      renderer.dispose()
      renderer.forceContextLoss()
      if (renderer.domElement.parentNode === host) {
        host.removeChild(renderer.domElement)
      }
      scene.clear()
      runtimeRef.current = null
    }
  }, [])

  useEffect(() => {
    const runtime = runtimeRef.current
    if (runtime === null) {
      return
    }

    runtime.documentScene.setHiddenPartIds(props.hiddenPartIds)
    runtime.documentScene.sync(props.document, props.poseOverrides)
    if (hostRef.current !== null) {
      hostRef.current.dataset.renderedPartCount = String(
        runtime.documentScene.root.children.length,
      )
    }
    runtime.setSelection(props.selectedPartId, props.selectedGroupId)
    runtime.syncTransform()
    if (
      props.mode === 'object' ||
      (props.mode === 'shape' && props.pointEditing)
    ) {
      runtime.clearShapeHover()
    }
    runtime.syncShapeScene()
    runtime.syncShapeOverlay()
    runtime.requestRender()
  }, [
    props.document,
    props.hiddenPartIds,
    props.lockedPartIds,
    props.selectedPartId,
    props.selectedGroupId,
    props.transformTool,
    props.snapEnabled,
    props.snapSettings,
    props.interactionMode,
    props.mode,
    props.setPivotEnabled,
    props.selectedFaceId,
    props.selectedFaceIds,
    props.selectedCornerIds,
    props.pointEditing,
  ])

  // Scrubs and playback only move existing objects. Geometry, materials and
  // textures keep their identity; the selection helper follows the new poses.
  useEffect(() => {
    const runtime = runtimeRef.current
    if (runtime === null) {
      return
    }

    runtime.documentScene.applyPose(
      props.document,
      props.poseOverrides ?? EMPTY_POSE_OVERRIDES,
    )
    runtime.setSelection(props.selectedPartId, props.selectedGroupId)
    runtime.syncTransform()
    runtime.requestRender()
  }, [props.poseOverrides])

  useImperativeHandle(
    ref,
    () => ({
      setNamedView(view: NamedView): void {
        const runtime = runtimeRef.current
        if (runtime === null) {
          return
        }
        runtime.cameraRig.setNamedView(view)
        onCameraViewChangeRef.current?.(runtime.cameraRig.view)
        runtime.requestRender()
      },
      setPerspectiveView(): void {
        const runtime = runtimeRef.current
        if (runtime === null) {
          return
        }
        runtime.cameraRig.setPerspective()
        onCameraViewChangeRef.current?.(runtime.cameraRig.view)
        runtime.requestRender()
      },
      frameSelection(): void {
        const runtime = runtimeRef.current
        if (runtime === null) {
          return
        }

        const groupId = selectedGroupIdRef.current
        const groupPartIds =
          groupId === null
            ? []
            : collectGroupPartIds(documentRef.current, groupId)
        const partIds = frameSelectionPartIds({
          groupId,
          groupPartIds,
          selectedPartIds: selectedPartIdsRef.current,
          primaryPartId: selectedPartIdRef.current,
        })

        let box = combinePartBounds(partIds, (partId) => {
          const partObject = runtime.documentScene.getPartObject(partId)
          if (partObject === undefined) {
            return null
          }
          partObject.object.updateMatrixWorld(true)
          return new THREE.Box3().setFromObject(partObject.object)
        })

        if (
          box === null &&
          groupId === null &&
          runtime.documentScene.root.children.length > 0
        ) {
          box = new THREE.Box3().setFromObject(runtime.documentScene.root)
        }

        runtime.cameraRig.frame(box)
        runtime.requestRender()
      },
      framePartIds(partIds: readonly string[]): void {
        const runtime = runtimeRef.current
        if (runtime === null || partIds.length === 0) {
          return
        }

        const box = combinePartBounds(partIds, (partId) => {
          const partObject = runtime.documentScene.getPartObject(partId)
          if (partObject === undefined) {
            return null
          }
          partObject.object.updateMatrixWorld(true)
          return new THREE.Box3().setFromObject(partObject.object)
        })

        if (box === null) {
          return
        }

        runtime.cameraRig.frame(box)
        runtime.requestRender()
      },
    }),
    [],
  )

  const selectedPartLocked =
    props.selectedPartId !== null &&
    props.lockedPartIds.has(props.selectedPartId)
  const insetControl = insetFaceControlState({
    selectedFaceCount: props.selectedFaceIds.length,
    pointEditing: props.pointEditing,
    partLocked: selectedPartLocked,
  })
  const shapeStatus =
    props.selectedPartId === null
      ? 'Select a part, then click a face'
      : selectedPartLocked
        ? 'Locked part · unlock it to reshape'
        : props.pointEditing
        ? props.selectedCornerIds.length > 0
          ? `${props.selectedCornerIds.length} corner${
              props.selectedCornerIds.length === 1 ? '' : 's'
            } selected · drag X/Y/Z`
          : 'Edit Points · click corners to select'
        : props.selectedFaceIds.length > 1
          ? `${props.selectedFaceIds.length} faces selected · click Join Faces to merge them`
          : props.selectedFaceId !== null
            ? 'Face selected · Shift-click another face to join, or drag Pull Face'
            : 'Hover a face to preview · click to select · Shift-click adds faces'

  return (
    <div
      className="viewport-host"
      ref={hostRef}
      data-interaction-mode={props.interactionMode}
      data-shape-mode={props.mode}
      data-shape-point-editing={props.pointEditing ? 'true' : 'false'}
      data-auto-join-pull={props.autoJoinOnPull ? 'true' : 'false'}
      data-hidden-part-count={props.hiddenPartIds.size}
      data-locked-part-count={props.lockedPartIds.size}
      data-selected-group-id={props.selectedGroupId ?? ''}
      data-set-pivot={props.setPivotEnabled ? 'true' : 'false'}
      data-selected-face-id={props.selectedFaceId ?? ''}
      data-selected-face-ids={props.selectedFaceIds.join(',')}
      data-selected-face-count={props.selectedFaceIds.length}
      data-selected-corner-count={props.selectedCornerIds.length}
      data-highlight-face-id={props.highlightFace?.faceId ?? ''}
      data-dithered-lighting={props.ditheredLighting ? 'true' : 'false'}
      data-vertex-snap={props.vertexSnap === true ? 'true' : 'false'}
    >
      <p className="viewport-hint">
        {props.mode === 'animate'
          ? props.setPivotEnabled
            ? 'Drag the amber pivot handle · Snap applies · Drag empty space to orbit'
            : 'Select a part or group · Set Pivot shows the rig handle'
          : props.mode === 'shape'
          ? 'Drag empty space to orbit · Scroll to zoom'
          : props.mode === 'paint'
            ? props.paintTool === 'fill'
              ? 'Click a face to fill it · Drag empty space to orbit · Scroll to zoom'
              : props.paintTool === 'eyedropper'
                ? 'Click a pixel to pick its colour · Drag empty space to orbit · Scroll to zoom'
                : props.paintTool === 'line' || props.paintTool === 'rectangle'
                  ? 'Draw lines and rectangles in the 2D Texture panel · Drag empty space to orbit · Scroll to zoom'
                  : props.interactionMode === 'pan'
                    ? 'Drag on the model to paint · Drag empty space to pan · Scroll to zoom'
                    : 'Drag on the model to paint · Drag empty space to orbit · Scroll to zoom'
            : props.interactionMode === 'pan'
              ? 'Drag to pan · Scroll to zoom'
              : 'Drag empty space to orbit · Scroll to zoom'}
      </p>
      {props.mode === 'shape' && (
        <div className="shape-hud" data-shape-hud>
          <div className="shape-hud-row">
            <span className="shape-hud-status" data-shape-status>
              {shapeStatus}
            </span>
            <button
              type="button"
              aria-pressed={props.pointEditing}
              aria-label="Edit Points"
              data-edit-points=""
              onClick={props.onTogglePointEditing}
              disabled={selectedPartLocked}
            >
              Edit Points
            </button>
            <button
              type="button"
              data-join-faces=""
              aria-label="Join Faces"
              disabled={props.selectedFaceIds.length < 2 || selectedPartLocked}
              onClick={() => props.onJoinFaces?.()}
            >
              Join Faces
            </button>
            <button
              type="button"
              data-simplify-model=""
              aria-label="Simplify Model"
              title="Remove redundant coplanar seams inside visible, unlocked parts"
              disabled={
                !props.document.parts.some(
                  (part) =>
                    !props.hiddenPartIds.has(part.id) &&
                    !props.lockedPartIds.has(part.id),
                )
              }
              onClick={() => props.onSimplifyModel?.()}
            >
              Simplify Model
            </button>
            <button
              type="button"
              aria-pressed={props.autoJoinOnPull === true}
              data-auto-join-pull=""
              aria-label="Auto-Join on Pull"
              title="Merge new Pull Face side quads into coplanar neighbours · session only"
              onClick={() => props.onToggleAutoJoinOnPull?.()}
            >
              Auto-Join on Pull
            </button>
            {insetControl.visible && (
              <button
                type="button"
                data-inset-face=""
                aria-label="Inset Face"
                title={insetControl.hint}
                disabled={insetControl.disabled}
                onClick={() => props.onInsetFace?.()}
              >
                Inset Face
              </button>
            )}
            {props.selectedFaceIds.length < 2 &&
              SHAPE_FACE_ACTIONS.map((action) => (
                <button
                  key={action.id}
                  type="button"
                  data-cap-scale={action.factor}
                  data-face-action={action.id}
                  aria-label={action.label}
                  disabled={
                    props.selectedFaceId === null || selectedPartLocked
                  }
                  onClick={() => props.onCapScale?.(action.factor)}
                >
                  {action.label}
                </button>
              ))}
          </div>
          <span className="shape-hud-hint">
            {props.pointEditing
              ? 'Click corners to add or remove · Shift-click also works · camera drags stay on empty space'
              : 'Click a face to replace the selection · Shift-click to toggle faces on the same part · Join Faces merges selected coplanar faces · Simplify Model removes redundant seams · drag Pull Face to lengthen one face'}
          </span>
        </div>
      )}
    </div>
  )
})

export default Viewport
