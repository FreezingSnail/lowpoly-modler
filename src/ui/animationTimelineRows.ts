/**
 * Pure row/frame math for the Animate timeline.
 *
 * The timeline shows one row per keyed target in scene-tree order (the same
 * depth-first, groups-before-parts walk the Parts panel renders), plus the
 * selected editable target when it has no keys yet. These helpers carry no
 * React or DOM state so row ordering, whole-frame snapping, key-drag frame
 * resolution, occupied-frame rejection and bounded ruler ticks are testable
 * without a browser harness.
 */

import type { AnimationClip } from '../editor/animationTypes'
import type { ProjectDocument } from '../editor/document'
import type { RigDisplayModel } from '../viewport/rigDisplayModel'
import { indexPartsTree } from './partsTree'
import {
  evaluateAnimationEditPolicy,
  type AnimationEditIntent,
  type AnimationEditPolicyContext,
  type AnimationEditTargetState,
} from './animationEditPolicy'
import {
  expandRigTreeAncestors,
  type RigMaskResolution,
  type RigTreeSelection,
  type RigTreeState,
} from './rigTreeModel'

export interface TimelineRow {
  readonly nodeId: string
  /**
   * Saved-camera id for a camera lane row (FL8.10). Camera rows share the
   * row shape but live in a separate id namespace from node rows.
   */
  readonly cameraId?: string
  /** Parts-tree display name, camera name, or raw id for an orphaned track. */
  readonly name: string
  readonly kind: 'part' | 'group' | 'unknown' | 'camera'
  /** Tree depth; root-level rows are 0. Camera rows are always depth 0. */
  readonly depth: number
  /** True when the active clip already has a nonempty track for this target. */
  readonly keyed: boolean
  /** Sorted key frames for this row in the active clip. */
  readonly frames: readonly number[]
}

/** Clamp a frame to a whole frame inside `0..endFrame`. */
export function snapFrame(frame: number, endFrame: number): number {
  if (!Number.isFinite(frame)) {
    return 0
  }
  const end = Math.max(0, Math.round(endFrame))
  return Math.min(Math.max(Math.round(frame), 0), end)
}

/** Resolve a pointer position over a track of known width to a whole frame. */
export function frameAtPointer(
  clientX: number,
  trackLeft: number,
  trackWidth: number,
  endFrame: number,
): number {
  if (!Number.isFinite(trackWidth) || trackWidth <= 0) {
    return 0
  }
  const fraction = (clientX - trackLeft) / trackWidth
  const clamped = Math.min(Math.max(fraction, 0), 1)
  return snapFrame(Math.round(clamped * endFrame), endFrame)
}

/** True when another key (not the moving one) already sits at `toFrame`. */
export function isFrameOccupied(
  frames: readonly number[],
  fromFrame: number,
  toFrame: number,
): boolean {
  return toFrame !== fromFrame && frames.includes(toFrame)
}

/**
 * Validate a one-key move before an edit is dispatched. Returns a
 * user-readable reason the move must be rejected, or null when it may run.
 * The document edit repeats these checks; this only keeps both keys visibly
 * in place and explains why.
 */
export function keyMoveError(
  frames: readonly number[],
  fromFrame: number,
  toFrame: number,
  endFrame: number,
  nodeName: string,
): string | null {
  if (!Number.isSafeInteger(toFrame) || toFrame < 0 || toFrame > endFrame) {
    return `Frame ${toFrame} is outside the clip (0–${endFrame})`
  }
  if (isFrameOccupied(frames, fromFrame, toFrame)) {
    return `Frame ${toFrame} already has a key for ${nodeName} — key kept at frame ${fromFrame}`
  }
  return null
}

/**
 * Ruler tick frames for the shared ruler. Steps double from the historical
 * six-frame spacing so a long clip never renders unbounded tick labels.
 */
export function rulerTicks(endFrame: number): readonly number[] {
  const end = Math.max(0, Math.round(endFrame))
  let step = 6
  while (end / step > 40) {
    step *= 2
  }
  const ticks: number[] = []
  for (let tick = 0; tick <= end; tick += step) {
    ticks.push(tick)
  }
  return ticks
}

function ancestorDepth(
  parentGroupId: string | null,
  groupsById: ReadonlyMap<string, { parentGroupId: string | null }>,
): number {
  let depth = 0
  const seen = new Set<string>()
  let current = parentGroupId
  while (current !== null && !seen.has(current)) {
    seen.add(current)
    depth += 1
    current = groupsById.get(current)?.parentGroupId ?? null
  }
  return depth
}

/**
 * Rows for the active clip in scene-tree order: every keyed target, plus the
 * selected editable target (passed as `selectedEditableNodeId`) when it is
 * not keyed yet. Tracks whose node no longer exists in the document are kept
 * at the end so their keys stay visible and deletable instead of vanishing.
 */
export function buildTimelineRows(
  document: ProjectDocument,
  clip: AnimationClip | null,
  selectedEditableNodeId: string | null,
  selectedCameraId: string | null = null,
): TimelineRow[] {
  if (clip === null) {
    return []
  }
  const framesByNode = new Map<string, readonly number[]>()
  for (const track of clip.tracks) {
    if (track.keys.length > 0) {
      framesByNode.set(
        track.nodeId,
        track.keys.map((key) => key.frame),
      )
    }
  }

  const { groupsById, groupsByParent, partsByParent } =
    indexPartsTree(document)
  const rows: TimelineRow[] = []
  const emitted = new Set<string>()

  const push = (
    nodeId: string,
    name: string,
    kind: TimelineRow['kind'],
    depth: number,
  ): void => {
    if (emitted.has(nodeId)) {
      return
    }
    const frames = framesByNode.get(nodeId)
    const keyed = frames !== undefined
    if (!keyed && nodeId !== selectedEditableNodeId) {
      return
    }
    emitted.add(nodeId)
    rows.push({
      nodeId,
      name,
      kind,
      depth,
      keyed,
      frames: frames ?? [],
    })
  }

  const visit = (parentGroupId: string | null, depth: number): void => {
    for (const group of groupsByParent.get(parentGroupId) ?? []) {
      push(group.id, group.name, 'group', depth)
      visit(group.id, depth + 1)
    }
    for (const part of partsByParent.get(parentGroupId) ?? []) {
      push(part.id, part.name, 'part', depth)
    }
  }
  visit(null, 0)

  // Nodes whose parent group is missing (or part of a cycle) are unreachable
  // from the root walk; surface their rows in document order at their real
  // ancestor depth rather than dropping keyed targets.
  for (const group of document.groups) {
    if (!emitted.has(group.id)) {
      push(
        group.id,
        group.name,
        'group',
        ancestorDepth(group.parentGroupId, groupsById),
      )
    }
  }
  for (const part of document.parts) {
    if (!emitted.has(part.id)) {
      push(
        part.id,
        part.name,
        'part',
        ancestorDepth(part.parentGroupId, groupsById),
      )
    }
  }

  // Orphaned tracks (node deleted after keying) stay listed so the keys can
  // still be inspected and removed.
  for (const track of clip.tracks) {
    if (track.keys.length > 0 && !emitted.has(track.nodeId)) {
      emitted.add(track.nodeId)
      rows.push({
        nodeId: track.nodeId,
        name: track.nodeId,
        kind: 'unknown',
        depth: 0,
        keyed: true,
        frames: (framesByNode.get(track.nodeId) ?? []).slice(),
      })
    }
  }

  // Dedicated camera lane: keyed camera tracks come after node rows in clip
  // order. Camera ids use their own emitted set so a node and camera with the
  // same id string produce two independent rows.
  const camerasById = new Map(
    (document.cameras ?? []).map((camera) => [camera.id, camera] as const),
  )
  const emittedCameras = new Set<string>()
  for (const track of clip.cameraTracks ?? []) {
    if (track.keys.length === 0) {
      continue
    }
    emittedCameras.add(track.cameraId)
    const camera = camerasById.get(track.cameraId)
    rows.push({
      nodeId: track.cameraId,
      cameraId: track.cameraId,
      name: camera?.name ?? track.cameraId,
      kind: 'camera',
      depth: 0,
      keyed: true,
      frames: track.keys.map((key) => key.frame),
    })
  }
  if (
    selectedCameraId !== null &&
    !emittedCameras.has(selectedCameraId)
  ) {
    const camera = camerasById.get(selectedCameraId)
    rows.push({
      nodeId: selectedCameraId,
      cameraId: selectedCameraId,
      name: camera?.name ?? selectedCameraId,
      kind: 'camera',
      depth: 0,
      keyed: false,
      frames: [],
    })
  }

  return rows
}

// ---------------------------------------------------------------------------
// Rig hierarchy <-> existing node-selection synchronization (vxdf.8)
//
// The rig tree is a projection of the live document, not a second selection
// owner. These pure helpers map between the existing selected group/parts
// state and the tree's selected/primary ids so the tree, viewport bone picks
// and timeline target rows all read and write the same stable node ids.
// ---------------------------------------------------------------------------

function uniqueIds(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const id of ids) {
    if (id.length === 0 || seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

/** Derive the rig-tree selection from the editor's single selection state. */
export function rigTreeSelectionFromNodeSelection(
  selectedGroupId: string | null,
  selectedPartIds: readonly string[],
): RigTreeSelection {
  if (selectedGroupId !== null) {
    return { primaryTargetId: selectedGroupId, selectedIds: [selectedGroupId] }
  }
  const selectedIds = uniqueIds(selectedPartIds)
  if (selectedIds.length === 0) {
    return { primaryTargetId: null, selectedIds: [] }
  }
  return {
    primaryTargetId: selectedIds[selectedIds.length - 1] ?? null,
    selectedIds,
  }
}

export interface RigNodeSelection {
  readonly selectedGroupId: string | null
  readonly selectedPartIds: readonly string[]
}

/**
 * Map a rig-tree selection onto the existing group/parts selection state.
 * Groups stay single-select (existing Parts semantics); multi-selection is
 * preserved for parts with the primary target ordered last so `primaryPartId`
 * remains the same stable node. Unknown/stale ids are ignored.
 */
export function nodeSelectionFromRigTreeSelection(
  document: ProjectDocument,
  selection: RigTreeSelection,
): RigNodeSelection {
  const groupIds = new Set(document.groups.map((group) => group.id))
  const partIds = new Set(document.parts.map((part) => part.id))
  const ordered = uniqueIds(selection.selectedIds).filter(
    (id) => groupIds.has(id) || partIds.has(id),
  )
  const requestedPrimary =
    selection.primaryTargetId !== null &&
    (groupIds.has(selection.primaryTargetId) ||
      partIds.has(selection.primaryTargetId)) &&
    ordered.includes(selection.primaryTargetId)
      ? selection.primaryTargetId
      : (ordered[ordered.length - 1] ?? null)
  if (requestedPrimary !== null && groupIds.has(requestedPrimary)) {
    return { selectedGroupId: requestedPrimary, selectedPartIds: [] }
  }
  const selectedParts = ordered.filter((id) => partIds.has(id))
  if (requestedPrimary !== null && partIds.has(requestedPrimary)) {
    const withoutPrimary = selectedParts.filter((id) => id !== requestedPrimary)
    return {
      selectedGroupId: null,
      selectedPartIds: [...withoutPrimary, requestedPrimary],
    }
  }
  return { selectedGroupId: null, selectedPartIds: selectedParts }
}

/** Overlay the shared node selection onto session-only rig tree state. */
export function withRigTreeSelection(
  state: RigTreeState,
  selection: RigTreeSelection,
): RigTreeState {
  const selectedIds = uniqueIds(selection.selectedIds)
  const primaryTargetId =
    selection.primaryTargetId !== null &&
    selectedIds.includes(selection.primaryTargetId)
      ? selection.primaryTargetId
      : (selectedIds[selectedIds.length - 1] ?? null)
  const sameSelection =
    primaryTargetId === state.primaryTargetId &&
    selectedIds.length === state.selectedIds.length &&
    selectedIds.every((id, index) => state.selectedIds[index] === id)
  if (sameSelection) {
    return state
  }
  return {
    ...state,
    selectedIds,
    primaryTargetId,
    selectionAnchorId: primaryTargetId,
  }
}

/**
 * Reveal the primary/path ancestors for every selected target by clearing
 * those ancestors from `collapsedIds`; the target's own disclosure state and
 * search term are preserved.
 */
export function revealRigTreeSelectionAncestors(
  model: RigDisplayModel,
  state: RigTreeState,
  selectedIds: readonly string[] = state.selectedIds,
  options: { readonly document?: ProjectDocument } = {},
): RigTreeState {
  let collapsedIds = state.collapsedIds
  for (const id of uniqueIds(selectedIds)) {
    collapsedIds = expandRigTreeAncestors(model, collapsedIds, id, options)
  }
  if (collapsedIds === state.collapsedIds) {
    return state
  }
  return { ...state, collapsedIds }
}

/** Find the non-camera timeline row for a stable node id, if present. */
export function timelineRowForNode(
  rows: readonly TimelineRow[],
  nodeId: string | null,
): TimelineRow | undefined {
  if (nodeId === null) {
    return undefined
  }
  return rows.find((row) => row.kind !== 'camera' && row.nodeId === nodeId)
}

/** Minimal element shape for scrolling a rendered timeline row into view. */
export interface TimelineRowRevealElement {
  getAttribute(name: string): string | null
  scrollIntoView(options?: { block?: 'nearest' }): void
}

/** Minimal document shape used by the timeline row reveal helper. */
export interface TimelineRowRevealRoot {
  querySelectorAll(selector: string): Iterable<TimelineRowRevealElement>
}

/**
 * Scroll the rendered timeline row for a stable node id into view without
 * touching the frame, keys or selection. Camera rows expose an empty node id
 * attribute, so only non-camera rows match.
 */
export function revealTimelineRowForNode(
  root: TimelineRowRevealRoot | null,
  nodeId: string | null,
): boolean {
  if (root === null || nodeId === null || nodeId.length === 0) {
    return false
  }
  for (const row of root.querySelectorAll(
    '.timeline-row[data-animation-row-node-id]',
  )) {
    if (row.getAttribute('data-animation-row-node-id') === nodeId) {
      row.scrollIntoView({ block: 'nearest' })
      return true
    }
  }
  return false
}

function hiddenTargetReason(intent: AnimationEditIntent): string {
  switch (intent) {
    case 'pose-preview':
    case 'pose-mirror-preview':
      return 'Hidden target · show it before previewing reusable poses.'
    case 'pose-apply':
      return 'Hidden target · show it before applying reusable poses.'
    case 'bake-preview':
      return 'Hidden target · show it before previewing a bake.'
    case 'bake-commit':
      return 'Hidden target · show it before committing a bake.'
    default:
      return 'Hidden target · show it before editing.'
  }
}

/**
 * Evaluate one Rig/Pose edit intent against every affected node before staging
 * or writing. Uses the .18 policy per node and additionally rejects hidden
 * pose/bake targets, whose policy branches only inspect branch locks.
 */
export function rigTargetEditBlockReason(
  intent: AnimationEditIntent,
  nodeIds: readonly string[],
  targetForNode: (nodeId: string) => AnimationEditTargetState,
  context: Omit<AnimationEditPolicyContext, 'intent' | 'target'>,
): string | null {
  for (const nodeId of uniqueIds(nodeIds)) {
    const target = targetForNode(nodeId)
    const decision = evaluateAnimationEditPolicy({ ...context, intent, target })
    if (!decision.allowed) {
      return decision.reason
    }
    if (target.hidden === true) {
      return hiddenTargetReason(intent)
    }
  }
  return null
}

/**
 * Owner joint id for a live node id in the rig display model. Geometry parts
 * resolve to the joint that directly owns them; joints (including explicitly
 * animated parts) resolve to themselves.
 */
export function rigControlOwnerJointId(
  model: RigDisplayModel,
  nodeId: string,
): string | null {
  if (model.jointIds.includes(nodeId)) {
    return nodeId
  }
  for (const joint of model.joints) {
    if (joint.geometryIds.includes(nodeId)) {
      return joint.id
    }
  }
  return null
}

/**
 * Whether a live node id sits inside a locked control branch. Control mask
 * resolution already propagates ancestor group locks to descendant joints;
 * geometry attached to a locked/descendant joint is locked with it.
 */
export function isRigNodeControlLocked(
  model: RigDisplayModel,
  lockedJointIds: ReadonlySet<string> | readonly string[],
  nodeId: string,
): boolean {
  const locked =
    lockedJointIds instanceof Set
      ? lockedJointIds
      : new Set(lockedJointIds as readonly string[])
  if (locked.size === 0) {
    return false
  }
  const owner = rigControlOwnerJointId(model, nodeId)
  return owner !== null && locked.has(owner)
}

/** Whether a node id is hidden by either session mask resolution. */
export function isRigNodeHiddenByMasks(
  controls: Pick<RigMaskResolution, 'hiddenIds'>,
  mesh: Pick<RigMaskResolution, 'hiddenIds'>,
  nodeId: string,
): boolean {
  return controls.hiddenIds.has(nodeId) || mesh.hiddenIds.has(nodeId)
}

export interface RigTargetGeometry {
  readonly id: string
  readonly name: string
}

/** Geometry attached to a joint target, or the target itself for mesh rows. */
export function rigTargetAssociatedGeometry(
  model: RigDisplayModel,
  document: ProjectDocument,
  nodeId: string | null,
): RigTargetGeometry[] {
  if (nodeId === null) {
    return []
  }
  const partNames = new Map(
    document.parts.map((part) => [part.id, part.name] as const),
  )
  const direct = model.joints.find((joint) => joint.id === nodeId)
  const ids =
    direct !== undefined
      ? [...direct.geometryIds]
      : model.unassociatedGeometryIds.includes(nodeId) ||
          model.joints.some((joint) => joint.geometryIds.includes(nodeId))
        ? [nodeId]
        : []
  return uniqueIds(ids).map((id) => ({
    id,
    name: partNames.get(id) ?? id,
  }))
}
