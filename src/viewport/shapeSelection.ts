/**
 * Pure rules for the two Shape tool submodes.
 *
 * Shape starts in Faces: the rendered surface is the target, so no corner
 * markers or point handles are shown. Edit Points reveals the existing corner
 * controls without changing face picking, selection or camera behaviour.
 */

export interface ShapeOverlayVisibility {
  /** Center markers are never part of the direct-face workflow. */
  faceMarkers: boolean
  /** Corner buttons that can be clicked to build a point selection. */
  cornerTargets: boolean
  /** Axis handles that move the selected corners. */
  cornerHandles: boolean
  /** Pointer hover may project a whole-face highlight. */
  faceHover: boolean
  /** The selected face exposes its whole-face Pull affordance. */
  facePull: boolean
}

export function shapeOverlayVisibility(
  pointEditing: boolean,
): ShapeOverlayVisibility {
  return {
    faceMarkers: false,
    cornerTargets: pointEditing,
    cornerHandles: pointEditing,
    faceHover: !pointEditing,
    facePull: !pointEditing,
  }
}

export interface ShapeFaceAction {
  id: 'shrink' | 'grow'
  label: string
  factor: number
}

/**
 * Visible sizing steps for the selected end face. Both use the existing cap
 * resize operation and therefore record one undo step per press.
 */
export const SHAPE_FACE_ACTIONS: ReadonlyArray<ShapeFaceAction> = [
  { id: 'shrink', label: 'Shrink Face', factor: 0.85 },
  { id: 'grow', label: 'Grow Face', factor: 1.18 },
]

/** Visibility and hint for the Shape HUD's Inset Face action. */
export interface InsetFaceControlState {
  /** The action is offered only for one selected face outside Edit Points. */
  visible: boolean
  disabled: boolean
  hint: string
}

/**
 * Inset Face sits beside the face sizing buttons. It appears for exactly one
 * selected face and stays disabled on a locked part so the status line and
 * tooltip can explain why nothing changes.
 */
export function insetFaceControlState(options: {
  selectedFaceCount: number
  pointEditing: boolean
  partLocked: boolean
}): InsetFaceControlState {
  return {
    visible: options.selectedFaceCount === 1 && !options.pointEditing,
    disabled: options.partLocked,
    hint: options.partLocked
      ? 'Locked part · unlock it to inset'
      : 'Inset a 25% border and keep the center selected for Pull Face',
  }
}

/** Parse a Shape dock Edge Length draft; null is empty, non-finite, or <= 0. */
export function parseEdgeLengthValue(raw: string): number | null {
  const trimmed = raw.trim()
  if (trimmed === '') {
    return null
  }
  const value = Number(trimmed)
  return Number.isFinite(value) && value > 0 ? value : null
}

/** Format a part-local edge length for the dock field. */
export function formatEdgeLengthValue(length: number): string {
  return String(Number(length.toFixed(6)))
}

/** Availability of the Shape dock Edge Length field and its Apply button. */
export interface EdgeLengthControlState {
  /** The field lives in the Edit Points dock; hidden in Faces mode. */
  visible: boolean
  /** The numeric field itself rejects input. */
  fieldDisabled: boolean
  /** Apply (or Enter) may commit. */
  disabled: boolean
  canApply: boolean
  /** Current part-local length when the selection forms an edge. */
  currentLength: number | null
  /** Draft text to seed the field with for the current edge. */
  draftLength: string | null
  hint: string
}

/**
 * Edge Length sits in the Edit Points dock beside the corner handles. The
 * field shows the current length once exactly two selected points form an
 * edge; Apply stays disabled for a locked part, a non-edge selection, an
 * invalid draft, a no-op value, or while a gesture is active.
 */
export function edgeLengthControlState(options: {
  pointEditing: boolean
  partLocked: boolean
  isEditing?: boolean
  edgeFormed: boolean
  currentLength?: number | null
  requestedLength?: number | null
}): EdgeLengthControlState {
  const currentLength = options.currentLength ?? null
  const requestedLength = options.requestedLength ?? null
  const visible = options.pointEditing
  const fieldDisabled =
    options.partLocked || (options.isEditing ?? false) || !options.edgeFormed
  const unchanged =
    options.edgeFormed &&
    currentLength !== null &&
    requestedLength !== null &&
    Math.abs(requestedLength - currentLength) <=
      Math.max(1e-9, Math.abs(currentLength) * 1e-9)
  const canApply =
    visible &&
    options.edgeFormed &&
    !options.partLocked &&
    !(options.isEditing ?? false) &&
    requestedLength !== null &&
    !unchanged

  let hint: string
  if (options.partLocked) {
    hint = 'Locked part · unlock it to resize an edge'
  } else if (options.isEditing ?? false) {
    hint = 'Finish the current edit before resizing an edge'
  } else if (!options.edgeFormed) {
    hint = 'Select two points on one edge'
  } else if (requestedLength === null) {
    hint = 'Enter a positive edge length'
  } else if (unchanged) {
    hint = 'Edge length unchanged'
  } else {
    hint = 'Resize about the edge midpoint · opposite points stay put'
  }

  return {
    visible,
    fieldDisabled,
    disabled: !canApply,
    canApply,
    currentLength,
    draftLength:
      currentLength === null ? null : formatEdgeLengthValue(currentLength),
    hint,
  }
}

/** Availability and scope label for the Shape dock Smooth/Flat Shading actions. */
export interface FaceShadingControlState {
  /** Shading actions live in Faces mode, never in Edit Points. */
  visible: boolean
  disabled: boolean
  /** True when the actions will hit every face of the part (no face selection). */
  wholePartScope: boolean
  hint: string
}

/**
 * Smooth/Flat Shading sit beside the other face actions. With a face
 * selection they apply to it; with one part selected and no faces chosen
 * they apply to the whole part and say so. Locked parts and active
 * gestures disable them.
 */
export function faceShadingControlState(options: {
  pointEditing: boolean
  partLocked: boolean
  isEditing?: boolean
  hasPart: boolean
  hasFaceSelection: boolean
  hasFaces: boolean
}): FaceShadingControlState {
  const wholePartScope =
    options.hasPart && !options.hasFaceSelection && options.hasFaces
  const visible = !options.pointEditing
  const disabled =
    !options.hasPart ||
    !options.hasFaces ||
    options.partLocked ||
    (options.isEditing ?? false)

  let hint: string
  if (options.partLocked) {
    hint = 'Locked part · unlock it to change shading'
  } else if (!options.hasPart) {
    hint = 'Select a part to change shading'
  } else if (!options.hasFaces) {
    hint = 'This part has no faces to shade'
  } else if (options.isEditing ?? false) {
    hint = 'Finish the current edit before changing shading'
  } else if (wholePartScope) {
    hint = 'Applies to the whole part · select faces for a smaller scope'
  } else {
    hint = 'Smooth blends across shallow shared edges · Flat restores geometric normals'
  }

  return { visible, disabled, wholePartScope, hint }
}

/** Parse a Shape dock Cut Face draft (percent); null outside 5%-95%. */
export function parseCutFacePercent(raw: string): number | null {
  const trimmed = raw.trim()
  if (trimmed === '') {
    return null
  }
  const value = Number(trimmed)
  return Number.isFinite(value) && value >= 5 && value <= 95 ? value / 100 : null
}

/** Format a cut fraction as the dock percent draft text. */
export function formatCutFacePercent(fraction: number): string {
  return String(Number((fraction * 100).toFixed(6)))
}

/** Availability of the Shape dock Cut Face button. */
export interface CutFaceControlState {
  /** Cut Face is offered for exactly one selected face in Faces mode. */
  visible: boolean
  disabled: boolean
  hint: string
}

/**
 * Cut Face sits beside the other single-face actions. It appears for one
 * selected face outside Edit Points and stays disabled on a locked part or
 * during a gesture so the dock can explain why nothing changes; opening it
 * starts the inline preview, whose Apply follows the same gates.
 */
export function cutFaceControlState(options: {
  selectedFaceCount: number
  pointEditing: boolean
  partLocked: boolean
  isEditing?: boolean
}): CutFaceControlState {
  const visible = options.selectedFaceCount === 1 && !options.pointEditing
  const disabled = options.partLocked || (options.isEditing ?? false)
  let hint: string
  if (options.partLocked) {
    hint = 'Locked part · unlock it to cut a face'
  } else if (options.isEditing ?? false) {
    hint = 'Finish the current edit before cutting a face'
  } else {
    hint = 'Split the selected quad along opposite edges at one position'
  }
  return { visible, disabled, hint }
}

/** Parse a Shape dock Bevel Edge width draft; null is empty, non-finite, or <= 0. */
export function parseBevelWidthValue(raw: string): number | null {
  const trimmed = raw.trim()
  if (trimmed === '') {
    return null
  }
  const value = Number(trimmed)
  return Number.isFinite(value) && value > 0 ? value : null
}

/** Format a part-local bevel width for the dock field. */
export function formatBevelWidthValue(width: number): string {
  return String(Number(width.toFixed(6)))
}

/** Availability of the Shape dock Bevel Edge button. */
export interface BevelEdgeControlState {
  /** Bevel Edge lives in Edit Points beside Edge Length. */
  visible: boolean
  disabled: boolean
  hint: string
}

/**
 * Bevel Edge sits in the Edit Points dock. It appears while point editing
 * and stays disabled on a locked part, during a gesture, or when the point
 * selection does not form one edge, so the dock can explain why nothing
 * changes; opening it starts the inline preview, whose Apply follows the
 * same gates plus the geometry probe.
 */
export function bevelEdgeControlState(options: {
  pointEditing: boolean
  partLocked: boolean
  isEditing?: boolean
  edgeFormed: boolean
}): BevelEdgeControlState {
  const visible = options.pointEditing
  const disabled =
    options.partLocked || (options.isEditing ?? false) || !options.edgeFormed
  let hint: string
  if (options.partLocked) {
    hint = 'Locked part · unlock it to bevel an edge'
  } else if (options.isEditing ?? false) {
    hint = 'Finish the current edit before beveling an edge'
  } else if (!options.edgeFormed) {
    hint = 'Select two points on one convex edge'
  } else {
    hint = 'Round the selected edge with a paintable strip · choose width and segments'
  }
  return { visible, disabled, hint }
}

/**
 * Coalesced viewport frame invalidations. A frame runs only when a flag was
 * invalidated; flags raised while a frame is executing are requeued for the
 * following frame rather than dropped.
 */
export type ViewportOverlayFlag =
  | 'render'
  | 'pivot'
  | 'shapeScene'
  | 'overlay'
  | 'hover'

export interface FrameClock {
  request(callback: () => void): number
  cancel(handle: number): void
}

/**
 * Own the one scheduled viewport frame. Invalidations accumulate until the
 * clock fires; the flush receives the snapshot that was pending. Any
 * invalidation emitted during the flush is scheduled on a new frame. Once
 * disposed no callback runs, including a late clock callback.
 */
export class CoalescedFrameScheduler<Flag extends string> {
  private readonly pending = new Set<Flag>()
  private handle: number | null = null
  private disposed = false
  private readonly clock: FrameClock
  private readonly flush: (flags: ReadonlySet<Flag>) => void

  constructor(
    clock: FrameClock,
    flush: (flags: ReadonlySet<Flag>) => void,
  ) {
    this.clock = clock
    this.flush = flush
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  get hasScheduledFrame(): boolean {
    return this.handle !== null
  }

  get pendingFlags(): ReadonlySet<Flag> {
    return new Set(this.pending)
  }

  invalidate(...flags: readonly Flag[]): boolean {
    if (this.disposed || flags.length === 0) {
      return false
    }
    for (const flag of flags) {
      this.pending.add(flag)
    }
    this.schedule()
    return true
  }

  private schedule(): void {
    if (this.disposed || this.handle !== null || this.pending.size === 0) {
      return
    }
    this.handle = this.clock.request(() => {
      this.run()
    })
  }

  private run(): void {
    this.handle = null
    if (this.disposed || this.pending.size === 0) {
      return
    }
    const flags = new Set(this.pending)
    this.pending.clear()
    this.flush(flags)
    if (!this.disposed) {
      this.schedule()
    }
  }

  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    if (this.handle !== null) {
      this.clock.cancel(this.handle)
      this.handle = null
    }
    this.pending.clear()
  }
}

/** Pointer coordinates queued between frames for hover picking. */
export interface HoverPointer {
  clientX: number
  clientY: number
}

/**
 * Latest-only hover pointer queue. A newer pointer overwrites an unprocessed
 * one so stale hover work is dropped; leave/drag/mode changes clear it.
 */
export class HoverPointerQueue<
  T extends HoverPointer = HoverPointer,
> {
  private pending: T | null = null
  private generation = 0

  get hasPending(): boolean {
    return this.pending !== null
  }

  get currentGeneration(): number {
    return this.generation
  }

  /** Returns true when an earlier unprocessed payload was replaced. */
  queue(payload: T): boolean {
    const replaced = this.pending !== null
    this.pending = payload
    return replaced
  }

  take(): T | null {
    const next = this.pending
    this.pending = null
    return next
  }

  clear(): void {
    this.pending = null
    this.generation += 1
  }

  isCurrent(generation: number): boolean {
    return generation === this.generation
  }
}

export interface PivotDisplayKeyInputs {
  nodeId: string
  viewportWidth: number
  viewportHeight: number
  proxyWorldPosition: { x: number; y: number; z: number }
  cameraViewMatrix: readonly number[]
  cameraProjectionMatrix: readonly number[]
}

/**
 * Inputs that determine the `data-transform-pivot` screen position. Repeated
 * frames with unchanged camera, viewport, proxy position and attachment reuse
 * the computed value and skip the DOM write.
 */
export function pivotDisplayCacheKey(
  inputs: PivotDisplayKeyInputs,
): string {
  return [
    inputs.nodeId,
    `${inputs.viewportWidth}x${inputs.viewportHeight}`,
    `${inputs.proxyWorldPosition.x},${inputs.proxyWorldPosition.y},${inputs.proxyWorldPosition.z}`,
    inputs.cameraViewMatrix.join(','),
    inputs.cameraProjectionMatrix.join(','),
  ].join('|')
}

export interface ShapeHoverConditions {
  shapeMode: boolean
  pointEditing: boolean
  dragging: boolean
}

/** Hover is transient UI state and never runs during any pointer drag. */
export function canHoverShapeFace(
  conditions: ShapeHoverConditions,
): boolean {
  return (
    conditions.shapeMode && !conditions.pointEditing && !conditions.dragging
  )
}

/**
 * Axis move handles stay available only while every selected corner is
 * visible. One occluded corner disables the handles so a drag can never move a
 * hidden point through the part.
 */
export function selectedCornersMovable(
  selectedCornerIds: readonly string[],
  occludedCornerIds: ReadonlySet<string>,
): boolean {
  return selectedCornerIds.every((vertexId) => !occludedCornerIds.has(vertexId))
}
