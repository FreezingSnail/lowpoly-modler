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
import { indexPartsTree } from './partsTree'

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
