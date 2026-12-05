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
import type { StrokeSample } from '../paint/stroke'
import {
  ViewportCamera,
  type CameraInteractionMode,
  type NamedView,
} from './cameraControls'
import { readPartHit } from './meshGeometry'
import { paintSampleFromHit } from './paintInteraction'
import {
  worldMatrixToLocalTransform,
  type NodeLocalTransform,
} from './partTransform'
import { DocumentScene } from './sceneObjects'
import {
  axisDragAmount,
  faceNormal,
  normalizedScreenDirection,
  pointCentroid,
  pullDragDistance,
} from './shapeMath'

/** Visible transform tools backed by a Three.js handle. */
export type TransformTool = 'move' | 'rotate' | 'resize'

/** Object transforms parts; Shape edits corners and faces; Paint brushes pixels. */
export type EditorMode = 'object' | 'shape' | 'paint'

/** Shared painter mode used by the 3D brush. */
export type PaintTool = 'pencil' | 'eraser'

export type ShapeAxis = 'x' | 'y' | 'z'

export interface ViewportHandle {
  /** Look along the requested document axis with the orthographic camera. */
  setNamedView: (view: NamedView) => void
  /** Fit the selected part, or the whole scene when nothing is selected. */
  frameSelection: () => void
}

export interface ViewportProps {
  document: ProjectDocument
  selectedPartId: string | null
  interactionMode: CameraInteractionMode
  transformTool: TransformTool | null
  snapEnabled: boolean
  mode: EditorMode
  /** Primary face for single-face Pull, Cap and corner tools. */
  selectedFaceId: string | null
  /** Every face in the Shape-mode selection; highlighted together. */
  selectedFaceIds: readonly string[]
  selectedCornerIds: readonly string[]
  onSelectPart: (partId: string | null) => void
  /** Select a part and face together from a Shape-mode click. */
  onPickShape: (
    partId: string | null,
    faceId: string | null,
    additive: boolean,
  ) => void
  /** Merge the selected same-part coplanar faces into one editable face. */
  onJoinFaces?: () => void
  /** Add or remove one corner from the Shape-mode selection. */
  onToggleCorner: (vertexId: string) => void
  /** Begin one undoable Shape drag. */
  onShapeDragStart?: () => void
  /** Move selected corners along one part-local axis. */
  onCornerDragPreview?: (axis: ShapeAxis, delta: number) => void
  /** Pull the selected face along its normal. */
  onPullPreview?: (distance: number) => void
  /** Finish the Shape drag so the session records one history step. */
  onShapeDragEnd?: () => void
  /** Scale the selected cap by a relative factor. */
  onCapScale?: (factor: number) => void
  /** Begin one undoable transform gesture. */
  onTransformStart?: () => void
  /** Intermediate local transform while a handle is being dragged. */
  onTransformPreview?: (
    partId: string,
    transform: NodeLocalTransform,
  ) => void
  /** Finish the gesture so the session can record one history step. */
  onTransformEnd?: () => void
  /** Begin one 3D paint gesture at the first mapped ray hit. */
  onPaintStart?: (sample: StrokeSample) => void
  /** Continue the active 3D paint gesture at a new mapped ray hit. */
  onPaintSample?: (sample: StrokeSample) => void
  /** Finish the paint gesture as one undo step. */
  onPaintEnd?: () => void
  /** Abandon a paint gesture and restore its starting pixels. */
  onPaintCancel?: () => void
}

interface DragState {
  pointerId: number
  startX: number
  startY: number
  lastX: number
  lastY: number
  mode: 'orbit' | 'pan' | 'select' | 'paint'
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
  setSelection: (partId: string | null) => void
  syncTransform: () => void
  syncShapeScene: () => void
  syncShapeOverlay: () => void
}

const DRAG_THRESHOLD_PX = 4

const TRANSLATION_SNAP = 0.25
const ROTATION_SNAP = Math.PI / 12
const SCALE_SNAP = 0.1
const SHAPE_SNAP = 0.25
const AXIS_HANDLE_OFFSET_PX = 46
const PULL_HANDLE_OFFSET_PX = 58
const FALLBACK_HANDLE_PX_PER_UNIT = 110

const Viewport = forwardRef<ViewportHandle, ViewportProps>(function Viewport(
  props,
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null)
  const runtimeRef = useRef<ViewportRuntime | null>(null)
  const onSelectRef = useRef(props.onSelectPart)
  const selectedPartIdRef = useRef(props.selectedPartId)
  const interactionModeRef = useRef(props.interactionMode)
  const documentRef = useRef(props.document)
  const transformToolRef = useRef(props.transformTool)
  const snapEnabledRef = useRef(props.snapEnabled)
  const onTransformStartRef = useRef(props.onTransformStart)
  const onTransformPreviewRef = useRef(props.onTransformPreview)
  const onTransformEndRef = useRef(props.onTransformEnd)
  const modeRef = useRef(props.mode)
  const selectedFaceIdRef = useRef(props.selectedFaceId)
  const selectedFaceIdsRef = useRef(props.selectedFaceIds)
  const selectedCornerIdsRef = useRef(props.selectedCornerIds)
  const onPickShapeRef = useRef(props.onPickShape)
  const onJoinFacesRef = useRef(props.onJoinFaces)
  const onToggleCornerRef = useRef(props.onToggleCorner)
  const onShapeDragStartRef = useRef(props.onShapeDragStart)
  const onCornerDragPreviewRef = useRef(props.onCornerDragPreview)
  const onPullPreviewRef = useRef(props.onPullPreview)
  const onShapeDragEndRef = useRef(props.onShapeDragEnd)
  const onPaintStartRef = useRef(props.onPaintStart)
  const onPaintSampleRef = useRef(props.onPaintSample)
  const onPaintEndRef = useRef(props.onPaintEnd)
  const onPaintCancelRef = useRef(props.onPaintCancel)

  useEffect(() => {
    onSelectRef.current = props.onSelectPart
  }, [props.onSelectPart])

  useEffect(() => {
    selectedPartIdRef.current = props.selectedPartId
  }, [props.selectedPartId])

  useEffect(() => {
    interactionModeRef.current = props.interactionMode
  }, [props.interactionMode])

  useEffect(() => {
    documentRef.current = props.document
  }, [props.document])

  useEffect(() => {
    transformToolRef.current = props.transformTool
  }, [props.transformTool])

  useEffect(() => {
    snapEnabledRef.current = props.snapEnabled
  }, [props.snapEnabled])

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

    const documentScene = new DocumentScene()
    scene.add(documentScene.root)

    const shapeGroup = new THREE.Group()
    shapeGroup.name = 'ShapeOverlay'
    scene.add(shapeGroup)

    const shapeOverlay = document.createElement('div')
    shapeOverlay.className = 'shape-overlay'
    shapeOverlay.dataset.shapeOverlay = ''
    host.appendChild(shapeOverlay)

    const cameraRig = new ViewportCamera()
    cameraRig.setViewportSize(host.clientWidth, host.clientHeight)

    let dirty = true
    const requestRender = (): void => {
      dirty = true
    }

    let selection: THREE.BoxHelper | null = null

    const clearSelection = (): void => {
      if (selection === null) {
        return
      }
      scene.remove(selection)
      selection.geometry.dispose()
      selection.material.dispose()
      selection = null
    }

    const setSelection = (partId: string | null): void => {
      clearSelection()

      if (partId === null) {
        return
      }

      const partObject = documentScene.getPartObject(partId)
      if (partObject === undefined) {
        return
      }

      const helper = new THREE.BoxHelper(partObject.object, 0xffc857)
      helper.material.depthTest = false
      helper.material.transparent = true
      helper.material.opacity = 0.95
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

    let attachedPartId: string | null = null

    const syncTransform = (): void => {
      const partId = selectedPartIdRef.current
      const tool = transformToolRef.current
      const useHandles =
        modeRef.current === 'object' &&
        partId !== null &&
        tool !== null &&
        interactionModeRef.current === 'orbit'

      if (!useHandles) {
        transformControls.detach()
        attachedPartId = null
        requestRender()
        return
      }

      const partObject = documentScene.getPartObject(partId)
      const part = documentRef.current.parts.find(
        (candidate) => candidate.id === partId,
      )

      if (partObject === undefined || part === undefined) {
        transformControls.detach()
        attachedPartId = null
        requestRender()
        return
      }

      if (!transformControls.dragging) {
        const position = new THREE.Vector3()
        const rotation = new THREE.Quaternion()
        const scale = new THREE.Vector3()
        partObject.object.updateMatrixWorld(true)
        partObject.object.matrixWorld
          .clone()
          .multiply(
            new THREE.Matrix4().makeTranslation(
              part.pivot.x,
              part.pivot.y,
              part.pivot.z,
            ),
          )
          .decompose(position, rotation, scale)
        transformProxy.position.copy(position)
        transformProxy.quaternion.copy(rotation)
        transformProxy.scale.copy(scale)
        transformProxy.updateMatrixWorld(true)
      }

      attachedPartId = partId
      transformControls.setMode(
        tool === 'move' ? 'translate' : tool === 'rotate' ? 'rotate' : 'scale',
      )
      transformControls.setSpace(tool === 'rotate' ? 'local' : 'world')
      const snap = snapEnabledRef.current
      transformControls.setTranslationSnap(
        snap ? TRANSLATION_SNAP : null,
      )
      transformControls.setRotationSnap(snap ? ROTATION_SNAP : null)
      transformControls.setScaleSnap(snap ? SCALE_SNAP : null)
      transformControls.attach(transformProxy)
      requestRender()
    }

    const onTransformObjectChange = (): void => {
      if (!transformControls.dragging || attachedPartId === null) {
        return
      }

      const part = documentRef.current.parts.find(
        (candidate) => candidate.id === attachedPartId,
      )
      if (part === undefined) {
        return
      }

      transformProxy.updateMatrixWorld(true)
      const transform = worldMatrixToLocalTransform(
        part,
        documentRef.current,
        transformProxy.matrixWorld,
      )
      onTransformPreviewRef.current?.(part.id, transform)
      requestRender()
    }

    const onTransformDraggingChanged = (event: {
      value: unknown
    }): void => {
      if (Boolean(event.value)) {
        onTransformStartRef.current?.()
      } else {
        onTransformEndRef.current?.()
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
        if (read !== null) {
          return { partId, faceId: read.faceId }
        }
      }

      return null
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
          return sample
        }
      }

      return null
    }

    const cornerElements = new Map<string, HTMLButtonElement>()
    const faceElements = new Map<string, HTMLButtonElement>()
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

    const ensureFaceElement = (faceId: string): HTMLButtonElement => {
      const existing = faceElements.get(faceId)
      if (existing !== undefined) {
        return existing
      }

      const element = document.createElement('button')
      element.type = 'button'
      element.className = 'shape-face'
      element.dataset.faceId = faceId
      element.title = `Face ${faceId}`
      element.addEventListener('click', (event) => {
        event.preventDefault()
        event.stopPropagation()
        onPickShapeRef.current?.(
          selectedPartIdRef.current,
          faceId,
          event.shiftKey,
        )
      })
      faceElements.set(faceId, element)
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

      onShapeDragStartRef.current?.()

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
        window.removeEventListener('pointercancel', onUp)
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
        const snap = snapEnabledRef.current ? SHAPE_SNAP : null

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

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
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

    const addShapeFaceHighlight = (
      partId: string,
      faceId: string,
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
      const partObject = documentScene.getPartObject(partId)
      if (corners === null || partObject === undefined) {
        return
      }

      const outline = new THREE.LineLoop(
        new THREE.BufferGeometry().setFromPoints(corners.world),
        new THREE.LineBasicMaterial({
          color: 0xffc857,
          depthTest: false,
          transparent: true,
          opacity: 0.95,
        }),
      )
      outline.renderOrder = 20
      shapeGroup.add(outline)

      // Match the renderer and picker triangulation so concave joined faces
      // highlight their actual surface instead of fanning across the hollow.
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
            color: 0xffc857,
            transparent: true,
            opacity: 0.18,
            depthTest: false,
            side: THREE.DoubleSide,
          }),
        )
        fill.renderOrder = 19
        shapeGroup.add(fill)
      }
    }

    const syncShapeScene = (): void => {
      const partId = selectedPartIdRef.current
      const faceIds = selectedFaceIdsRef.current
      const key = `${modeRef.current}|${partId ?? ''}|${faceIds.join(',')}`
      if (key === shapeSceneKey && documentRef.current === shapeSceneDocument) {
        return
      }
      shapeSceneKey = key
      shapeSceneDocument = documentRef.current
      clearShapeScene()

      if (modeRef.current !== 'shape' || partId === null) {
        requestRender()
        return
      }

      for (const faceId of faceIds) {
        addShapeFaceHighlight(partId, faceId)
      }

      requestRender()
    }

    syncShapeOverlay = (): void => {
      const active =
        modeRef.current === 'shape' && selectedPartIdRef.current !== null
      shapeOverlay.style.display = active ? 'block' : 'none'

      if (!active) {
        clearElementMap(cornerElements, new Set())
        clearElementMap(faceElements, new Set())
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

      for (const vertex of part.mesh.vertices) {
        cornerKeys.add(vertex.id)
        const element = ensureCornerElement(vertex.id)
        const screen = projectWorld(toWorld(vertex.position))
        element.style.display = screen.visible ? 'block' : 'none'
        element.style.left = `${screen.x}px`
        element.style.top = `${screen.y}px`
        element.dataset.position = `${vertex.position.x},${vertex.position.y},${vertex.position.z}`
        element.dataset.selected = selectedCorners.has(vertex.id)
          ? 'true'
          : 'false'
      }
      clearElementMap(cornerElements, cornerKeys)

      const faceKeys = new Set<string>()
      for (const face of part.mesh.faces) {
        faceKeys.add(face.id)
        const corners = partCorners(part, face.vertexIds)
        if (corners === null) {
          continue
        }
        const centroid = pointCentroid(corners.local)
        const screen = projectWorld(toWorld(centroid))
        const element = ensureFaceElement(face.id)
        element.style.display = screen.visible ? 'block' : 'none'
        element.style.left = `${screen.x}px`
        element.style.top = `${screen.y}px`
        element.dataset.cornerCount = String(face.vertexIds.length)
        element.dataset.vertexIds = face.vertexIds.join(',')
        element.dataset.textureId = face.textureId ?? ''
        element.dataset.slot = face.slot === null ? '' : String(face.slot)
        element.dataset.selected =
          selectedFaceIdsRef.current.includes(face.id) ? 'true' : 'false'
      }
      clearElementMap(faceElements, faceKeys)

      const handleKeys = new Set<string>()

      const cornerLocal: Vec3[] = []
      for (const vertexId of selectedCornerIdsRef.current) {
        const position = positions.get(vertexId)
        if (position !== undefined) {
          cornerLocal.push(position)
        }
      }

      if (cornerLocal.length > 0) {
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
            const projected = Math.hypot(raw.x, raw.y)
            const direction =
              projected < 8
                ? { x: 0, y: -1 }
                : normalizedScreenDirection(raw)
            const pixelsPerUnit =
              projected < 8 ? FALLBACK_HANDLE_PX_PER_UNIT : projected

            const key = 'pull'
            handleKeys.add(key)
            const element = ensureHandleElement(
              key,
              'shape-pull-handle',
              'Pull',
            )
            element.style.display = 'block'
            element.style.left = `${
              centroidScreen.x + direction.x * PULL_HANDLE_OFFSET_PX
            }px`
            element.style.top = `${
              centroidScreen.y + direction.y * PULL_HANDLE_OFFSET_PX
            }px`
            element.dataset.faceId = face.id
            element.dataset.screenDx = direction.x.toFixed(4)
            element.dataset.screenDy = direction.y.toFixed(4)
            element.dataset.pxPerUnit = pixelsPerUnit.toFixed(4)
            element.shapeDrag = {
              kind: 'pull',
              axis: null,
              direction,
              pixelsPerUnit,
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

      const partId = pickPartAt(event.clientX, event.clientY)
      const paintSample =
        modeRef.current === 'paint' && onPaintStartRef.current !== undefined
          ? paintSampleAt(event.clientX, event.clientY)
          : null
      const mode: DragState['mode'] =
        paintSample !== null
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
        additive: event.shiftKey,
        moved: false,
      }

      if (mode === 'paint' && paintSample !== null) {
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
    }

    return () => {
      endDrag()
      resizeObserver.disconnect()
      window.cancelAnimationFrame(rafHandle)

      renderer.domElement.removeEventListener('pointerdown', onPointerDown)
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

    runtime.documentScene.sync(props.document)
    runtime.setSelection(props.selectedPartId)
    runtime.syncTransform()
    runtime.syncShapeScene()
    runtime.syncShapeOverlay()
    runtime.requestRender()
  }, [
    props.document,
    props.selectedPartId,
    props.transformTool,
    props.snapEnabled,
    props.interactionMode,
    props.mode,
    props.selectedFaceId,
    props.selectedFaceIds,
    props.selectedCornerIds,
  ])

  useImperativeHandle(
    ref,
    () => ({
      setNamedView(view: NamedView): void {
        const runtime = runtimeRef.current
        if (runtime === null) {
          return
        }
        runtime.cameraRig.setNamedView(view)
        runtime.requestRender()
      },
      frameSelection(): void {
        const runtime = runtimeRef.current
        if (runtime === null) {
          return
        }

        const selectedId = selectedPartIdRef.current
        const selectedObject =
          selectedId === null
            ? undefined
            : runtime.documentScene.getPartObject(selectedId)?.object

        let box: THREE.Box3 | null = null
        if (selectedObject !== undefined) {
          box = new THREE.Box3().setFromObject(selectedObject)
        } else if (runtime.documentScene.root.children.length > 0) {
          box = new THREE.Box3().setFromObject(runtime.documentScene.root)
        }

        runtime.cameraRig.frame(box)
        runtime.requestRender()
      },
    }),
    [],
  )

  const shapeStatus =
    props.selectedPartId === null
      ? 'Select a part to reveal its corners and faces'
      : props.selectedCornerIds.length > 0
        ? `${props.selectedCornerIds.length} corner${
            props.selectedCornerIds.length === 1 ? '' : 's'
          } selected · drag X/Y/Z`
        : props.selectedFaceIds.length > 1
          ? `${props.selectedFaceIds.length} faces selected · click Join Faces to merge them`
          : props.selectedFaceId !== null
            ? 'Face selected · Shift-click another face to join'
            : 'Click a face marker or corner to select · Shift-click adds faces'

  return (
    <div
      className="viewport-host"
      ref={hostRef}
      data-interaction-mode={props.interactionMode}
      data-shape-mode={props.mode}
      data-selected-face-id={props.selectedFaceId ?? ''}
      data-selected-face-ids={props.selectedFaceIds.join(',')}
      data-selected-face-count={props.selectedFaceIds.length}
      data-selected-corner-count={props.selectedCornerIds.length}
    >
      <p className="viewport-hint">
        {props.mode === 'shape'
          ? 'Drag empty space to orbit · Scroll to zoom'
          : props.mode === 'paint'
            ? props.interactionMode === 'pan'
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
              data-join-faces=""
              aria-label="Join Faces"
              disabled={props.selectedFaceIds.length < 2}
              onClick={() => props.onJoinFaces?.()}
            >
              Join Faces
            </button>
            {props.selectedFaceIds.length < 2 && (
              <>
                <button
                  type="button"
                  data-cap-scale="0.85"
                  disabled={props.selectedFaceId === null}
                  onClick={() => props.onCapScale?.(0.85)}
                >
                  Cap −
                </button>
                <button
                  type="button"
                  data-cap-scale="1.18"
                  disabled={props.selectedFaceId === null}
                  onClick={() => props.onCapScale?.(1.18)}
                >
                  Cap +
                </button>
              </>
            )}
          </div>
          <span className="shape-hud-hint">
            Click a face marker or corner to select · Shift-click adds faces on
            the same part · Join Faces merges coplanar faces · camera drags stay
            on empty space
          </span>
        </div>
      )}
    </div>
  )
})

export default Viewport
