/**
 * Editor-only model display modes and wireframe lifecycle (vxdf.2).
 *
 * Owns the disposable `ModelEdgeOverlay` and the editor-only depth occluder
 * used by Wireframe Only. Nothing here touches the project document, the
 * undo stack, `DocumentScene` visibility or exported materials: mode changes
 * only affect how the live viewport submits its frame. Picking and surface
 * raycasts keep reading the ordinary document scene.
 */

import * as THREE from 'three'
import type { ProjectDocument } from '../editor/document'
import type { PoseOverrideMap } from '../scene/sceneMath'
import {
  createViewportDisplayState,
  effectiveViewportDisplay,
  type EdgeDisplayStyle,
  type EffectiveViewportDisplay,
  type MeshDisplayMode,
} from '../ui/viewportDisplay'
import { ModelEdgeOverlay } from './modelEdgeOverlay'
import type { ModelEdgeMode } from './modelEdges'
import type { SkinEvaluationProvider } from './skinnedEvaluation'

export const MODEL_DISPLAY_ROOT_NAME = 'ModelDisplayOverlay'
export const MODEL_DISPLAY_DEPTH_MATERIAL_NAME = 'ModelDisplayDepthOccluder'

/** Default resolved display shown when a host omits `viewportDisplay`. */
export const DEFAULT_EFFECTIVE_VIEWPORT_DISPLAY: EffectiveViewportDisplay =
  effectiveViewportDisplay(createViewportDisplayState())

export interface ModelDisplayRenderPlan {
  readonly meshMode: MeshDisplayMode
  /** Whether ordinary document surfaces draw to the colour buffer. */
  readonly showSurfaces: boolean
  /** Whether derived model edge line buffers draw. */
  readonly showEdges: boolean
  /** Wireframe Only draws a depth-only surface prepass before edges. */
  readonly useDepthPrepass: boolean
  readonly renderPasses: 1 | 2
}

export function resolveModelDisplayRenderPlan(
  meshMode: MeshDisplayMode,
): ModelDisplayRenderPlan {
  switch (meshMode) {
    case 'solid-wireframe':
      return {
        meshMode,
        showSurfaces: true,
        showEdges: true,
        useDepthPrepass: false,
        renderPasses: 1,
      }
    case 'wireframe':
      return {
        meshMode,
        showSurfaces: false,
        showEdges: true,
        useDepthPrepass: true,
        renderPasses: 2,
      }
    case 'solid':
    default:
      return {
        meshMode: 'solid',
        showSurfaces: true,
        showEdges: false,
        useDepthPrepass: false,
        renderPasses: 1,
      }
  }
}

/**
 * Disposable editor-only depth material for the Wireframe Only prepass. It
 * writes depth without touching colour, so hidden wireframe segments are
 * occluded by the surfaces while the surfaces themselves stay unpainted.
 */
export function createModelDisplayDepthMaterial(): THREE.MeshDepthMaterial {
  const material = new THREE.MeshDepthMaterial()
  material.name = MODEL_DISPLAY_DEPTH_MATERIAL_NAME
  material.colorWrite = false
  material.depthWrite = true
  material.depthTest = true
  material.side = THREE.DoubleSide
  material.userData.editorOverlay = true
  material.userData.pickable = false
  return material
}

export interface ModelDisplayControllerOptions {
  readonly meshMode?: MeshDisplayMode
  readonly edgeStyle?: Partial<EdgeDisplayStyle>
  readonly modelEdgeMode?: ModelEdgeMode
  readonly width?: number
  readonly height?: number
  readonly pixelRatio?: number
  /** Scene's shared skin provider; omitted uses overlay default singleton. */
  readonly skinProvider?: SkinEvaluationProvider
}

export interface ModelDisplaySyncOptions {
  readonly meshMode?: MeshDisplayMode
  readonly edgeStyle?: Partial<EdgeDisplayStyle>
  /** Sampled animation pose overrides applied on top of document transforms. */
  readonly poseOverrides?: PoseOverrideMap
  /** Session-only effective visibility; hidden parts are absent from edges. */
  readonly hiddenPartIds?: ReadonlySet<string> | readonly string[]
  readonly selectedPartIds?: ReadonlySet<string> | readonly string[]
  readonly modelEdgeMode?: ModelEdgeMode
  /** Project lifecycle generation; a change disposes and rebuilds the overlay. */
  readonly projectGeneration?: number
  /** Scene-shared skin provider; a change rebuilds the overlay onto it. */
  readonly skinProvider?: SkinEvaluationProvider
  readonly width?: number
  readonly height?: number
  readonly pixelRatio?: number
}

function finitePositiveOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : fallback
}

/**
 * Owns one editor-only overlay root and its disposable resources for the
 * lifetime of a viewport runtime. Mode toggles reuse the same overlay and
 * line buffers; only document replacement (generation change) or `dispose`
 * releases and rebuilds overlay resources.
 */
export class ModelDisplayController {
  /** Scene child added next to `DocumentScene.root`, never inside it. */
  readonly root = new THREE.Group()
  readonly depthMaterial: THREE.MeshDepthMaterial
  private currentOverlay: ModelEdgeOverlay
  private meshMode: MeshDisplayMode
  private modelEdgeMode: ModelEdgeMode
  private generation: number | null = null
  private viewportWidth: number
  private viewportHeight: number
  private pixelRatio: number
  private skinProvider: SkinEvaluationProvider | undefined
  private disposed = false

  constructor(options: ModelDisplayControllerOptions = {}) {
    this.meshMode = options.meshMode ?? 'solid'
    this.modelEdgeMode = options.modelEdgeMode ?? 'boundary'
    this.viewportWidth = finitePositiveOr(options.width, 1)
    this.viewportHeight = finitePositiveOr(options.height, 1)
    this.pixelRatio = finitePositiveOr(options.pixelRatio, 1)
    this.skinProvider = options.skinProvider
    this.root.name = MODEL_DISPLAY_ROOT_NAME
    this.root.userData.editorOverlay = true
    this.root.userData.pickable = false
    this.depthMaterial = createModelDisplayDepthMaterial()
    this.currentOverlay = this.createOverlay(options.edgeStyle)
    this.root.add(this.currentOverlay.root)
    this.applyModeVisibility()
  }

  /** Current disposable edge overlay; replaced on document replacement. */
  get overlay(): ModelEdgeOverlay {
    return this.currentOverlay
  }

  get mode(): MeshDisplayMode {
    return this.meshMode
  }

  /** Current wireframe topology source (`boundary` by default). */
  get topologyMode(): ModelEdgeMode {
    return this.modelEdgeMode
  }

  get plan(): ModelDisplayRenderPlan {
    return resolveModelDisplayRenderPlan(this.meshMode)
  }

  get entryCount(): number {
    return this.currentOverlay.entryCount
  }

  /** Provider the live overlay samples (scene-shared when wired). */
  get skinEvaluationProvider(): SkinEvaluationProvider {
    return this.currentOverlay.skinEvaluationProvider
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  /**
   * Reconcile the overlay with a document, evaluated poses, effective
   * visibility and display preferences. Returns true when overlay resources,
   * transforms, visibility, style or mode changed.
   */
  sync(
    document: ProjectDocument,
    options: ModelDisplaySyncOptions = {},
  ): boolean {
    if (this.disposed) {
      return false
    }
    let changed = false
    const generation = options.projectGeneration ?? 0
    if (this.generation !== generation) {
      if (this.generation !== null) {
        this.replaceOverlay(options.edgeStyle)
        changed = true
      }
      this.generation = generation
    }
    if (
      options.skinProvider !== undefined &&
      options.skinProvider !== this.skinProvider
    ) {
      this.skinProvider = options.skinProvider
      this.replaceOverlay(options.edgeStyle)
      changed = true
    }

    const nextMeshMode = options.meshMode ?? this.meshMode
    if (nextMeshMode !== this.meshMode) {
      this.meshMode = nextMeshMode
      changed = true
    }
    const nextEdgeMode = options.modelEdgeMode ?? this.modelEdgeMode
    if (nextEdgeMode !== this.modelEdgeMode) {
      this.modelEdgeMode = nextEdgeMode
      changed = true
    }
    if (
      options.edgeStyle !== undefined &&
      this.currentOverlay.setStyle(options.edgeStyle)
    ) {
      changed = true
    }
    if (
      this.resize(
        options.width ?? this.viewportWidth,
        options.height ?? this.viewportHeight,
        options.pixelRatio ?? this.pixelRatio,
      )
    ) {
      changed = true
    }
    // Solid mode has no edge pass. Keep the overlay's last valid resources
    // around, but defer topology, visibility and pose reconciliation until
    // edges become visible again; the next sync uses the newest inputs.
    if (
      this.plan.showEdges &&
      this.currentOverlay.sync(document, {
        ...(options.poseOverrides === undefined
          ? {}
          : { poseOverrides: options.poseOverrides }),
        ...(options.hiddenPartIds === undefined
          ? {}
          : { hiddenPartIds: options.hiddenPartIds }),
        ...(options.selectedPartIds === undefined
          ? {}
          : { selectedPartIds: options.selectedPartIds }),
        mode: this.modelEdgeMode,
      })
    ) {
      changed = true
    }
    if (changed) {
      this.applyModeVisibility()
    }
    return changed
  }

  /** Update viewport CSS size and device pixel ratio for line expansion. */
  resize(
    width?: number,
    height?: number,
    pixelRatio?: number,
  ): boolean {
    if (this.disposed) {
      return false
    }
    const nextWidth = finitePositiveOr(width, this.viewportWidth)
    const nextHeight = finitePositiveOr(height, this.viewportHeight)
    const nextPixelRatio = finitePositiveOr(pixelRatio, this.pixelRatio)
    if (
      nextWidth === this.viewportWidth &&
      nextHeight === this.viewportHeight &&
      nextPixelRatio === this.pixelRatio
    ) {
      return false
    }
    this.viewportWidth = nextWidth
    this.viewportHeight = nextHeight
    this.pixelRatio = nextPixelRatio
    return this.currentOverlay.resize(
      this.viewportWidth,
      this.viewportHeight,
      this.pixelRatio,
    )
  }

  /** Release all overlay-owned resources; repeated calls are no-ops. */
  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    this.currentOverlay.dispose()
    this.root.clear()
    this.root.removeFromParent()
    this.root.visible = false
    this.depthMaterial.dispose()
  }

  private createOverlay(
    edgeStyle?: Partial<EdgeDisplayStyle>,
  ): ModelEdgeOverlay {
    return new ModelEdgeOverlay({
      mode: this.modelEdgeMode,
      width: this.viewportWidth,
      height: this.viewportHeight,
      pixelRatio: this.pixelRatio,
      ...(this.skinProvider === undefined ? {} : { skinProvider: this.skinProvider }),
      ...(edgeStyle === undefined ? {} : { style: edgeStyle }),
    })
  }

  private replaceOverlay(edgeStyle?: Partial<EdgeDisplayStyle>): void {
    const previousStyle = this.currentOverlay.style
    this.currentOverlay.dispose()
    this.currentOverlay = this.createOverlay(
      edgeStyle === undefined ? previousStyle : edgeStyle,
    )
    this.root.add(this.currentOverlay.root)
  }

  private applyModeVisibility(): void {
    if (this.disposed) {
      return
    }
    const plan = resolveModelDisplayRenderPlan(this.meshMode)
    this.root.visible = plan.showEdges
  }
}

export interface RenderModelDisplayFrameOptions {
  readonly renderer: THREE.WebGLRenderer
  readonly scene: THREE.Scene
  readonly camera: THREE.Camera
  /** DocumentScene root; temporarily excluded only inside the color pass. */
  readonly modelRoot: THREE.Object3D
  /** Model display root (not the document scene). */
  readonly overlayRoot: THREE.Object3D
  readonly meshMode: MeshDisplayMode
  readonly depthMaterial: THREE.Material
}

export interface RenderModelDisplayFrameResult {
  readonly passes: 1 | 2
  readonly plan: ModelDisplayRenderPlan
}

/**
 * Submit one live editor frame according to the model display mode.
 *
 * Wireframe Only performs an editor-only depth prepass of the document
 * surfaces (no colour writes, no material/document mutation), clears the
 * depth buffer only conceptually by never clearing between passes, then
 * draws everything except the surface colours with the wireframe overlay.
 * Transient object visibility and `scene.overrideMaterial` are restored in
 * every exit path, and `DocumentScene` visibility/picking state is untouched.
 */
export function renderModelDisplayFrame(
  options: RenderModelDisplayFrameOptions,
): RenderModelDisplayFrameResult {
  const plan = resolveModelDisplayRenderPlan(options.meshMode)
  const {
    renderer,
    scene,
    camera,
    modelRoot,
    overlayRoot,
    depthMaterial,
  } = options
  const previousAutoClear = renderer.autoClear
  try {
    if (!plan.useDepthPrepass) {
      overlayRoot.visible = plan.showEdges
      renderer.render(scene, camera)
      return { passes: plan.renderPasses, plan }
    }

    // Pass 1: editor-only depth prepass of the document surfaces.
    overlayRoot.visible = false
    const savedVisibility: Array<{
      readonly object: THREE.Object3D
      readonly visible: boolean
    }> = []
    for (const child of scene.children) {
      savedVisibility.push({ object: child, visible: child.visible })
      if (child !== modelRoot) {
        child.visible = false
      }
    }
    const previousOverride = scene.overrideMaterial
    scene.overrideMaterial = depthMaterial
    renderer.autoClear = false
    try {
      renderer.clear(true, true, true)
      renderer.render(scene, camera)
    } finally {
      scene.overrideMaterial = previousOverride
      for (const entry of savedVisibility) {
        entry.object.visible = entry.visible
      }
    }

    // Pass 2: editor helpers and wireframe edges over the retained depth.
    const modelVisible = modelRoot.visible
    modelRoot.visible = false
    overlayRoot.visible = plan.showEdges
    try {
      renderer.render(scene, camera)
    } finally {
      modelRoot.visible = modelVisible
    }
    return { passes: 2, plan }
  } finally {
    renderer.autoClear = previousAutoClear
    overlayRoot.visible = plan.showEdges
  }
}
