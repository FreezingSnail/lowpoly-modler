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
import type { ProjectDocument } from '../editor/document'
import {
  ViewportCamera,
  type CameraInteractionMode,
  type NamedView,
} from './cameraControls'
import {
  worldMatrixToLocalTransform,
  type NodeLocalTransform,
} from './partTransform'
import { DocumentScene } from './sceneObjects'

/** Visible transform tools backed by a Three.js handle. */
export type TransformTool = 'move' | 'rotate' | 'resize'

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
  onSelectPart: (partId: string | null) => void
  /** Begin one undoable transform gesture. */
  onTransformStart?: () => void
  /** Intermediate local transform while a handle is being dragged. */
  onTransformPreview?: (
    partId: string,
    transform: NodeLocalTransform,
  ) => void
  /** Finish the gesture so the session can record one history step. */
  onTransformEnd?: () => void
}

interface DragState {
  pointerId: number
  startX: number
  startY: number
  lastX: number
  lastY: number
  mode: 'orbit' | 'pan' | 'select'
  partId: string | null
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
}

const DRAG_THRESHOLD_PX = 4

const TRANSLATION_SNAP = 0.25
const ROTATION_SNAP = Math.PI / 12
const SCALE_SNAP = 0.1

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
    const animate = (): void => {
      if (dirty) {
        renderer.render(scene, cameraRig.camera)
        dirty = false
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

      if (finished.moved) {
        return
      }

      if (finished.mode === 'select') {
        onSelectRef.current(finished.partId)
      } else if (finished.mode === 'orbit') {
        onSelectRef.current(null)
      }
    }

    const onPointerCancel = (event: PointerEvent): void => {
      if (drag !== null && event.pointerId === drag.pointerId) {
        endDrag()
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
      const mode: DragState['mode'] =
        interactionModeRef.current === 'pan'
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
        moved: false,
      }

      if (mode === 'orbit' || mode === 'pan') {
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
    runtime.requestRender()
  }, [
    props.document,
    props.selectedPartId,
    props.transformTool,
    props.snapEnabled,
    props.interactionMode,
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

  return (
    <div
      className="viewport-host"
      ref={hostRef}
      data-interaction-mode={props.interactionMode}
    >
      <p className="viewport-hint">
        {props.interactionMode === 'pan'
          ? 'Drag to pan · Scroll to zoom'
          : 'Drag empty space to orbit · Scroll to zoom'}
      </p>
    </div>
  )
})

export default Viewport
