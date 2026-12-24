/**
 * Disposable editor-only model wireframe overlay (vxdf.13).
 *
 * Consumes the unique local-space edge buffers derived by `modelEdges` and
 * renders them through screen-space expanded line geometry, so arbitrary
 * viewport-resolution-aware widths work even where native WebGL line width is
 * clamped to one pixel. Each part keeps its local geometry and is positioned
 * by its evaluated world matrix, so moving an ancestor or sampling a new pose
 * only refreshes matrices; buffers are rebuilt only when the mesh identity or
 * topology mode changes.
 *
 * The overlay owns its own root group, geometries and two shared materials.
 * It is never part of the project document, export graph or `DocumentScene`
 * root, and every line's `raycast` is a no-op so it can never become a pick
 * target. `dispose` is idempotent and releases only overlay-owned resources.
 */

import * as THREE from 'three'
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js'
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js'
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js'
import type {
  Mesh,
  PartRecord,
  ProjectDocument,
} from '../editor/document'
import {
  buildGroupLookup,
  createParentWorldMatrixCache,
  createPartWorldMatrixCached,
  type PoseOverrideMap,
} from '../scene/sceneMath'
import {
  DEFAULT_EDGE_DISPLAY_STYLE,
  EDGE_WIDTH_MAX,
  EDGE_WIDTH_MIN,
  type EdgeDisplayStyle,
  type EdgeScope,
  type OccludedEdgeMode,
} from '../ui/viewportDisplay'
import {
  deriveModelEdgeConnectivity,
  deriveModelEdgePositions,
  resolveModelEdgePositions,
  type ModelEdgeMode,
  type ModelEdgePositions,
} from './modelEdges'
import {
  sharedSkinEvaluationProvider,
  type EvaluatedSkinFrame,
  type SkinEvaluationProvider,
} from './skinnedEvaluation'

export const MODEL_EDGE_OVERLAY_NAME = 'ModelEdgeOverlay'
export const MODEL_EDGE_DEPTH_ROOT_NAME = 'ModelEdgeOverlayDepthTested'
export const MODEL_EDGE_THROUGH_ROOT_NAME = 'ModelEdgeOverlayThroughWall'

/** Through-wall opacity multiplier when `occluded` is `dimmed`. */
export const EDGE_DIMMED_OPACITY_SCALE = 0.35

const EMPTY_IDS: ReadonlySet<string> = new Set<string>()

export interface ModelEdgeOverlayOptions {
  /** Topology source for edge buffers; defaults to `boundary`. */
  readonly mode?: ModelEdgeMode
  /** Initial partial or complete edge display style. */
  readonly style?: Partial<EdgeDisplayStyle>
  /** Initial viewport CSS width in pixels. */
  readonly width?: number
  /** Initial viewport CSS height in pixels. */
  readonly height?: number
  /** Initial device pixel ratio applied to resolution and line width. */
  readonly pixelRatio?: number
  /**
   * Shared evaluated-skin provider (palette + frame cache). Defaults to
   * the process-wide `sharedSkinEvaluationProvider`; pass a scene's
   * provider (`DocumentScene.skinEvaluationProvider`) so overlay syncs
   * hit the scene's frames instead of evaluating a second copy.
   */
  readonly skinProvider?: SkinEvaluationProvider
  /** Custom evaluated-frame source; overrides `skinProvider` when given. */
  readonly skinFrameSource?: (
    document: ProjectDocument,
    partId: string,
    poseOverrides?: PoseOverrideMap,
  ) => EvaluatedSkinFrame | null
}

export interface ModelEdgeSyncOptions {
  /** Sampled animation pose overrides applied on top of document transforms. */
  readonly poseOverrides?: PoseOverrideMap
  /** Session-only effective visibility; hidden parts are absent from the overlay. */
  readonly hiddenPartIds?: ReadonlySet<string> | readonly string[]
  /** Selected part ids used by the `selection` edge scope. */
  readonly selectedPartIds?: ReadonlySet<string> | readonly string[]
  /** Topology mode for this sync; omitted keeps the current mode. */
  readonly mode?: ModelEdgeMode
}

/** One part's overlay entry: shared local geometry plus the two draw layers. */
interface PartOverlayEntry {
  readonly partId: string
  readonly mesh: Mesh
  readonly mode: ModelEdgeMode
  readonly geometry: LineSegmentsGeometry
  readonly depthLine: LineSegments2
  readonly throughLine: LineSegments2
  /** Numeric copy of the last world matrix applied to both lines. */
  matrixElements: readonly number[]
  /** S4 evaluated-sample key for skinned parts ('' for rigid). */
  skinKey: string
}

/**
 * Derived local edge buffers cached by mesh identity and topology mode.
 * Weak ownership means replaced document meshes release cached buffers with
 * the mesh; the cached arrays are never mutated after derivation.
 */
const edgePositionsByMesh = new WeakMap<
  Mesh,
  Map<ModelEdgeMode, ModelEdgePositions>
>()

function edgePositionsForPart(
  part: PartRecord,
  mode: ModelEdgeMode,
): Float32Array {
  let byMode = edgePositionsByMesh.get(part.mesh)
  if (byMode === undefined) {
    byMode = new Map<ModelEdgeMode, ModelEdgePositions>()
    edgePositionsByMesh.set(part.mesh, byMode)
  }
  let resolved = byMode.get(mode)
  if (resolved === undefined) {
    resolved = deriveModelEdgePositions(part, mode)
    byMode.set(mode, resolved)
  }
  return resolved.positions
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function isEdgeMode(value: unknown): value is ModelEdgeMode {
  return value === 'boundary' || value === 'triangles'
}

function isEdgeScope(value: unknown): value is EdgeScope {
  return value === 'all' || value === 'selection'
}

function isOccludedMode(value: unknown): value is OccludedEdgeMode {
  return value === 'hidden' || value === 'dimmed' || value === 'visible'
}

function normalizeEdgeStyle(
  current: EdgeDisplayStyle,
  patch: Partial<EdgeDisplayStyle>,
): EdgeDisplayStyle {
  const color =
    typeof patch.color === 'string' && patch.color.trim() !== ''
      ? patch.color
      : current.color
  const opacity =
    typeof patch.opacity === 'number' && Number.isFinite(patch.opacity)
      ? clamp(patch.opacity, 0, 1)
      : current.opacity
  const width =
    typeof patch.width === 'number' && Number.isFinite(patch.width)
      ? clamp(patch.width, EDGE_WIDTH_MIN, EDGE_WIDTH_MAX)
      : current.width
  const scope = isEdgeScope(patch.scope) ? patch.scope : current.scope
  const occluded = isOccludedMode(patch.occluded)
    ? patch.occluded
    : current.occluded
  if (
    color === current.color &&
    opacity === current.opacity &&
    width === current.width &&
    scope === current.scope &&
    occluded === current.occluded
  ) {
    return current
  }
  return { color, opacity, width, scope, occluded }
}

function styleEquals(left: EdgeDisplayStyle, right: EdgeDisplayStyle): boolean {
  return (
    left.color === right.color &&
    left.opacity === right.opacity &&
    left.width === right.width &&
    left.scope === right.scope &&
    left.occluded === right.occluded
  )
}

function toIdSet(
  ids: ReadonlySet<string> | readonly string[] | undefined,
): ReadonlySet<string> {
  if (ids === undefined) {
    return EMPTY_IDS
  }
  if (Array.isArray(ids)) {
    return ids.length === 0 ? EMPTY_IDS : new Set(ids)
  }
  const set = ids as ReadonlySet<string>
  return set.size === 0 ? EMPTY_IDS : set
}

function sameIdSet(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): boolean {
  if (left === right) {
    return true
  }
  if (left.size !== right.size) {
    return false
  }
  for (const id of left) {
    if (!right.has(id)) {
      return false
    }
  }
  return true
}

function matrixElementsEqual(
  left: readonly number[],
  right: ArrayLike<number>,
): boolean {
  if (left.length !== right.length) {
    return false
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false
    }
  }
  return true
}

function finitePositiveOr(
  value: number | undefined,
  fallback: number,
): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : fallback
}

/**
 * Editor-only wireframe overlay with `sync`, `setStyle`, `resize` and
 * `dispose`. Attach `root` to the viewport scene (never to `DocumentScene.root`
 * or any export/pick list); all children are non-pickable by construction.
 */
export class ModelEdgeOverlay {
  readonly root = new THREE.Group()
  private readonly depthRoot = new THREE.Group()
  private readonly throughRoot = new THREE.Group()
  private readonly depthMaterial: LineMaterial
  private readonly throughMaterial: LineMaterial
  private readonly entries = new Map<string, PartOverlayEntry>()
  private topologyMode: ModelEdgeMode
  private styleState: EdgeDisplayStyle
  private selectedPartIds: ReadonlySet<string> = EMPTY_IDS
  private viewportWidth: number
  private viewportHeight: number
  private pixelRatio: number
  private readonly skinProvider: SkinEvaluationProvider
  private readonly skinFrameSource: ModelEdgeOverlayOptions['skinFrameSource']
  private disposed = false

  constructor(options: ModelEdgeOverlayOptions = {}) {
    this.topologyMode = isEdgeMode(options.mode) ? options.mode : 'boundary'
    this.styleState = normalizeEdgeStyle(
      DEFAULT_EDGE_DISPLAY_STYLE,
      options.style ?? {},
    )
    this.viewportWidth = finitePositiveOr(options.width, 1)
    this.viewportHeight = finitePositiveOr(options.height, 1)
    this.pixelRatio = finitePositiveOr(options.pixelRatio, 1)
    this.skinProvider = options.skinProvider ?? sharedSkinEvaluationProvider
    this.skinFrameSource = options.skinFrameSource

    this.root.name = MODEL_EDGE_OVERLAY_NAME
    this.root.userData.editorOverlay = true
    this.root.userData.pickable = false
    this.depthRoot.name = MODEL_EDGE_DEPTH_ROOT_NAME
    this.throughRoot.name = MODEL_EDGE_THROUGH_ROOT_NAME
    this.depthRoot.userData.editorOverlay = true
    this.throughRoot.userData.editorOverlay = true

    // Depth-tested lines draw after through-wall lines so front geometry
    // overwrites the dimmed behind-wall pass in `dimmed` mode.
    this.root.add(this.depthRoot, this.throughRoot)

    this.depthMaterial = this.createMaterials(true)
    this.throughMaterial = this.createMaterials(false)
    this.applyViewportResolution()
    this.applyMaterialStyle()
  }

  /** Current topology source used for edge derivation. */
  get mode(): ModelEdgeMode {
    return this.topologyMode
  }

  /** Current immutable edge display style. */
  get style(): EdgeDisplayStyle {
    return this.styleState
  }

  /** Number of visible parts currently contributing line entries. */
  get entryCount(): number {
    return this.entries.size
  }

  /** Shared skin provider cache/palette counters (diagnostics/tests). */
  get skinStats() {
    return this.skinProvider.stats
  }

  /** Provider this overlay samples (scene-shared when wired by host). */
  get skinEvaluationProvider(): SkinEvaluationProvider {
    return this.skinProvider
  }

  /**
   * Reconcile the overlay with a document snapshot. `hiddenPartIds` and
   * `selectedPartIds` are the effective state for this sync (omitted means
   * empty). Returns true when geometry, transforms, visibility or ordering
   * changed.
   */
  sync(
    document: ProjectDocument,
    options: ModelEdgeSyncOptions = {},
  ): boolean {
    if (this.disposed) {
      return false
    }
    const mode = isEdgeMode(options.mode) ? options.mode : this.topologyMode
    const hidden = toIdSet(options.hiddenPartIds)
    const selected = toIdSet(options.selectedPartIds)
    let changed = false

    if (mode !== this.topologyMode) {
      this.topologyMode = mode
      changed = true
    }
    if (!sameIdSet(this.selectedPartIds, selected)) {
      this.selectedPartIds = selected
      changed = true
    }

    const groupsById = buildGroupLookup(document)
    const parentCache = createParentWorldMatrixCache(
      groupsById,
      options.poseOverrides,
    )
    const liveIds = new Set<string>()
    const depthOrder: LineSegments2[] = []
    const throughOrder: LineSegments2[] = []

    for (const part of document.parts) {
      if (hidden.has(part.id)) {
        continue
      }
      // S4: skinned parts draw edges at evaluated local positions from
      // the SHARED provider (one palette per rig/sample, cached frames);
      // rigid parts keep the mesh-identity cached buffers untouched.
      const frame = this.skinFrameSource !== undefined
        ? this.skinFrameSource(document, part.id, options.poseOverrides)
        : this.skinProvider.getFrame(document, part.id, options.poseOverrides)
      const skinKey = frame?.cacheKey ?? ''
      const positions = frame !== null
        ? resolveModelEdgePositions(deriveModelEdgeConnectivity(part, mode), frame.sourceLocal).positions
        : edgePositionsForPart(part, mode)
      if (positions.length === 0) {
        if (this.entries.has(part.id)) {
          this.removeEntry(part.id)
          changed = true
        }
        continue
      }
      liveIds.add(part.id)

      let entry = this.entries.get(part.id)
      if (
        entry !== undefined &&
        (entry.mesh !== part.mesh || entry.mode !== mode)
      ) {
        this.removeEntry(part.id)
        entry = undefined
        changed = true
      }
      if (entry === undefined) {
        entry = this.createEntry(part.id, part.mesh, mode, positions, skinKey)
        this.entries.set(part.id, entry)
        changed = true
      } else if (entry.skinKey !== skinKey) {
        // New evaluated sample: rewrite the existing line buffers IN
        // PLACE when topology/vertex counts are unchanged (no
        // recreate/dispose per pose tick); recreate only on mismatch.
        if (this.updateEntryPositions(entry, positions)) {
          entry.skinKey = skinKey
          changed = true
        } else {
          this.removeEntry(part.id)
          entry = this.createEntry(part.id, part.mesh, mode, positions, skinKey)
          this.entries.set(part.id, entry)
          changed = true
        }
      }

      const world = createPartWorldMatrixCached(
        part,
        document,
        options.poseOverrides,
        groupsById,
        parentCache,
      )
      if (!matrixElementsEqual(entry.matrixElements, world.elements)) {
        entry.matrixElements = Array.from(world.elements)
        entry.depthLine.matrix.copy(world)
        entry.throughLine.matrix.copy(world)
        entry.depthLine.matrixWorldNeedsUpdate = true
        entry.throughLine.matrixWorldNeedsUpdate = true
        changed = true
      }
      if (this.updateEntryVisibility(entry)) {
        changed = true
      }
      depthOrder.push(entry.depthLine)
      throughOrder.push(entry.throughLine)
    }

    for (const partId of [...this.entries.keys()]) {
      if (!liveIds.has(partId)) {
        this.removeEntry(partId)
        changed = true
      }
    }
    if (this.reorderChildren(this.depthRoot, depthOrder)) {
      changed = true
    }
    if (this.reorderChildren(this.throughRoot, throughOrder)) {
      changed = true
    }
    if (changed) {
      this.root.updateMatrixWorld(true)
    }
    return changed
  }

  /**
   * Apply a partial edge style. Values are clamped to the shared `.1`
   * bounds; invalid fields keep their previous values. Returns true when the
   * effective style changed.
   */
  setStyle(patch: Partial<EdgeDisplayStyle>): boolean {
    if (this.disposed) {
      return false
    }
    const next = normalizeEdgeStyle(this.styleState, patch)
    if (styleEquals(this.styleState, next)) {
      return false
    }
    this.styleState = next
    this.applyMaterialStyle()
    for (const entry of this.entries.values()) {
      this.updateEntryVisibility(entry)
    }
    return true
  }

  /**
   * Update viewport CSS size and device pixel ratio. Omitted/invalid values
   * keep the previous state; the resolution uniform receives drawing-buffer
   * pixels and widths scale by the pixel ratio.
   */
  resize(width: number, height: number, pixelRatio = this.pixelRatio): boolean {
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
    this.applyViewportResolution()
    this.applyLineWidth()
    return true
  }

  /**
   * Release overlay-owned geometry and materials and detach the root.
   * Shared document data and resources are never disposed; repeated calls are
   * no-ops.
   */
  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    for (const partId of [...this.entries.keys()]) {
      this.removeEntry(partId)
    }
    this.entries.clear()
    this.selectedPartIds = EMPTY_IDS
    this.depthRoot.clear()
    this.throughRoot.clear()
    this.root.clear()
    this.root.removeFromParent()
    this.root.visible = false
    this.depthMaterial.dispose()
    this.throughMaterial.dispose()
  }

  private createMaterials(depthTest: boolean): LineMaterial {
    const material = new LineMaterial({
      color: this.styleState.color,
      transparent: true,
      opacity: this.styleState.opacity,
      depthTest,
      depthWrite: false,
    })
    material.worldUnits = false
    return material
  }

  private applyMaterialStyle(): void {
    const color = this.styleState.color
    this.depthMaterial.color.set(color)
    this.throughMaterial.color.set(color)
    this.depthMaterial.opacity = this.styleState.opacity
    this.throughMaterial.opacity =
      this.styleState.occluded === 'dimmed'
        ? this.styleState.opacity * EDGE_DIMMED_OPACITY_SCALE
        : this.styleState.opacity
    this.applyLineWidth()
  }

  private applyViewportResolution(): void {
    const bufferWidth = this.viewportWidth * this.pixelRatio
    const bufferHeight = this.viewportHeight * this.pixelRatio
    this.depthMaterial.resolution.set(bufferWidth, bufferHeight)
    this.throughMaterial.resolution.set(bufferWidth, bufferHeight)
  }

  private applyLineWidth(): void {
    const linewidth = this.styleState.width * this.pixelRatio
    this.depthMaterial.linewidth = linewidth
    this.throughMaterial.linewidth = linewidth
  }

  private createEntry(
    partId: string,
    mesh: Mesh,
    mode: ModelEdgeMode,
    positions: Float32Array,
    skinKey = '',
  ): PartOverlayEntry {
    const geometry = new LineSegmentsGeometry()
    geometry.setPositions(positions)
    const depthLine = new LineSegments2(geometry, this.depthMaterial)
    const throughLine = new LineSegments2(geometry, this.throughMaterial)
    configureLine(depthLine, `model-edge:${partId}:depth`, 1)
    configureLine(throughLine, `model-edge:${partId}:through`, 0)
    this.depthRoot.add(depthLine)
    this.throughRoot.add(throughLine)
    const entry: PartOverlayEntry = {
      partId,
      mesh,
      mode,
      geometry,
      depthLine,
      throughLine,
      matrixElements: [],
      skinKey,
    }
    this.updateEntryVisibility(entry)
    return entry
  }

  /**
   * Rewrite an entry's interleaved line buffers in place. Returns false
   * when the vertex/topology count changed (caller recreates + disposes).
   */
  private updateEntryPositions(entry: PartOverlayEntry, positions: Float32Array): boolean {
    const attribute = entry.geometry.getAttribute('instanceStart') as
      | THREE.InterleavedBufferAttribute
      | undefined
    if (attribute === undefined) return false
    const target = attribute.data.array as Float32Array
    if (target.length !== positions.length) return false
    target.set(positions)
    attribute.data.needsUpdate = true
    if (entry.geometry.instanceCount !== positions.length / 6) return false
    // In-place rewrite invalidates bounds cached at setPositions time;
    // frustum culling reads them, so recompute for the new pose.
    entry.geometry.computeBoundingBox()
    entry.geometry.computeBoundingSphere()
    return true
  }

  private removeEntry(partId: string): void {
    const entry = this.entries.get(partId)
    if (entry === undefined) {
      return
    }
    this.entries.delete(partId)
    entry.depthLine.removeFromParent()
    entry.throughLine.removeFromParent()
    entry.geometry.dispose()
  }

  private updateEntryVisibility(entry: PartOverlayEntry): boolean {
    const inScope =
      this.styleState.scope === 'all' ||
      this.selectedPartIds.has(entry.partId)
    const depthVisible = inScope && this.styleState.occluded !== 'visible'
    const throughVisible = inScope && this.styleState.occluded !== 'hidden'
    let changed = false
    if (entry.depthLine.visible !== depthVisible) {
      entry.depthLine.visible = depthVisible
      changed = true
    }
    if (entry.throughLine.visible !== throughVisible) {
      entry.throughLine.visible = throughVisible
      changed = true
    }
    return changed
  }

  private reorderChildren(
    group: THREE.Group,
    desired: readonly THREE.Object3D[],
  ): boolean {
    const current = group.children
    if (
      current.length === desired.length &&
      desired.every((object, index) => current[index] === object)
    ) {
      return false
    }
    for (const child of [...current]) {
      group.remove(child)
    }
    for (const object of desired) {
      group.add(object)
    }
    return true
  }
}

function configureLine(
  line: LineSegments2,
  name: string,
  renderOrder: number,
): void {
  line.name = name
  line.userData.editorOverlay = true
  line.userData.pickable = false
  line.matrixAutoUpdate = false
  line.renderOrder = renderOrder
  // Editor wireframes are never selectable or export geometry.
  line.raycast = (): void => undefined
}
