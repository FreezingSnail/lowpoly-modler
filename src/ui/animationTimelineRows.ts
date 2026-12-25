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

import type {
  AnimationClip,
  AnimationLayerPropertyTrack,
  PropertyLane,
} from '../editor/animationTypes'
import { resolveClipFps } from '../editor/clipClock'
import type { ProjectDocument } from '../editor/document'
import {
  bezierRouteEqualDistanceTicks,
  bezierRouteSummary,
  evaluateBezierDistanceCurve,
  linearBezierDistanceCurve,
  sampleBezierRouteMotion,
  type BezierDistanceKey,
  type BezierRouteSummary,
} from '../editor/bezierRoutes'
import {
  propertyDescriptorFor,
  samplePropertyLaneValue,
} from '../editor/propertyLanes'
import {
  scalarCurveDisplayPoints,
  type ScalarCurveKeyInput,
} from '../editor/animationLayers'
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
  readonly kind: 'part' | 'group' | 'unknown' | 'camera' | 'property'
  /** Tree depth; root-level rows are 0. Camera rows are always depth 0. */
  readonly depth: number
  /** True when the active clip already has a nonempty track for this target. */
  readonly keyed: boolean
  /** Sorted key frames for this row in the active clip. */
  readonly frames: readonly number[]
  /** Typed-lane target kind for property rows (M03). */
  readonly propertyTargetKind?: 'node' | 'material'
  /** Allowlisted property name for property rows (M03). */
  readonly property?: string
  /** Normalized scalar curve points (0..1) for scalar property rows; empty for stepped/RGB lanes. */
  readonly curve?: readonly { readonly frame: number; readonly value01: number }[]
  /** M06: animation layer id when this row belongs to a clip layer. */
  readonly layerId?: string
}

/**
 * Normalized curve samples for one scalar property lane (M03): each key
 * frame plus the clip end (endpoint-clamped), scaled into the descriptor
 * domain. Stepped and RGB lanes return no polyline (diamonds only).
 */
export function propertyCurvePoints(
  lane: PropertyLane,
  endFrame: number,
): readonly { readonly frame: number; readonly value01: number }[] {
  const descriptor = propertyDescriptorFor(lane.targetKind, lane.property)
  if (
    descriptor === undefined ||
    descriptor.valueKind !== 'scalar' ||
    descriptor.min === undefined ||
    descriptor.max === undefined ||
    descriptor.max <= descriptor.min ||
    lane.keys.length === 0
  ) {
    return []
  }
  const span = descriptor.max - descriptor.min
  const frames = [...lane.keys.map((k) => k.frame)]
  if (!frames.includes(endFrame)) frames.push(endFrame)
  return frames.map((frame) => {
    const value = samplePropertyLaneValue(descriptor, lane.keys, frame)
    const numeric = typeof value === 'number' ? value : descriptor.min!
    return {
      frame,
      value01: Math.min(Math.max((numeric - descriptor.min!) / span, 0), 1),
    }
  })
}

/**
 * Cubic/hold-aware normalized display points for one scalar property lane
 * (1.3.1): reuses `scalarCurveDisplayPoints` so the inspector curve matches
 * the evaluated key easing instead of straight key-to-key segments. Stepped,
 * RGB and empty lanes return `[]` (diamonds only).
 */
export function propertyLaneCurveDisplayPoints(
  lane: PropertyLane | AnimationLayerPropertyTrack,
  endFrame: number,
): readonly { readonly frame: number; readonly value01: number }[] {
  const descriptor = propertyDescriptorFor(lane.targetKind, lane.property)
  if (
    descriptor === undefined ||
    descriptor.valueKind !== 'scalar' ||
    descriptor.min === undefined ||
    descriptor.max === undefined ||
    descriptor.max <= descriptor.min ||
    lane.keys.length === 0
  ) {
    return []
  }
  const numericKeys: ScalarCurveKeyInput[] = lane.keys.flatMap((key) =>
    typeof key.value === 'number'
      ? [
          {
            frame: key.frame,
            value: key.value,
            ...(key.easing === undefined ? {} : { easing: key.easing }),
            ...('inHandle' in key && key.inHandle !== undefined
              ? { inHandle: key.inHandle }
              : {}),
            ...('outHandle' in key && key.outHandle !== undefined
              ? { outHandle: key.outHandle }
              : {}),
          },
        ]
      : [],
  )
  if (numericKeys.length === 0) return []
  return scalarCurveDisplayPoints(
    numericKeys,
    { min: descriptor.min, max: descriptor.max },
    endFrame,
  ).map((point) => ({ frame: point.frame, value01: point.value01 }))
}

/** Stable lane identity for a property timeline row (inspector selection). */
export function propertyRowIdentity(row: TimelineRow): string {
  return [
    row.layerId ?? '',
    row.propertyTargetKind ?? '',
    row.nodeId,
    row.property ?? '',
  ].join('\0')
}

/** Property rows in the inspector's lane picker order (timeline row order). */
export function propertyLaneInspectorOptions(
  rows: readonly TimelineRow[],
): readonly { readonly laneIdentity: string; readonly name: string; readonly row: TimelineRow }[] {
  return rows
    .filter((row) => row.kind === 'property')
    .map((row) => ({
      laneIdentity: propertyRowIdentity(row),
      name: row.layerId === undefined ? row.name : `${row.layerId} · ${row.name}`,
      row,
    }))
}

/** One property lane's curve and key diamonds for the inspector panel. */
export interface PropertyLaneInspectorView {
  readonly row: TimelineRow
  readonly laneIdentity: string
  readonly name: string
  readonly keyFrames: readonly number[]
  readonly curvePoints: readonly { readonly frame: number; readonly value01: number }[]
}

/**
 * Resolve the selected property lane for the inspector: an explicit lane
 * identity wins, else the lane matching the selected node (node lanes first),
 * else the first property row. Cubic display points come from the same
 * `scalarCurveDisplayPoints` helper as layered timeline rows, so the
 * inspector polyline agrees with the sampled values at integer and
 * fractional frames. Returns null for clips with no property lanes.
 */
export function propertyLaneInspectorView(
  clip: AnimationClip | null,
  rows: readonly TimelineRow[],
  options: {
    readonly selectedNodeId?: string | null
    readonly selectedTargetKind?: 'node' | 'material' | null
    readonly selectedLaneIdentity?: string | null
  } = {},
): PropertyLaneInspectorView | null {
  const optionsList = propertyLaneInspectorOptions(rows)
  if (optionsList.length === 0 || clip === null) return null
  const chosen =
    (options.selectedLaneIdentity === null || options.selectedLaneIdentity === undefined
      ? undefined
      : optionsList.find((entry) => entry.laneIdentity === options.selectedLaneIdentity)) ??
    (options.selectedNodeId === null || options.selectedNodeId === undefined
      ? undefined
      : optionsList.find(
          (entry) =>
            entry.row.nodeId === options.selectedNodeId &&
            entry.row.propertyTargetKind === (options.selectedTargetKind ?? 'node'),
        ) ??
        optionsList.find((entry) => entry.row.nodeId === options.selectedNodeId)) ??
    optionsList[0]
  const row = chosen.row
  const lane =
    row.layerId === undefined
      ? (clip.propertyTracks ?? []).find(
          (candidate) =>
            candidate.targetKind === row.propertyTargetKind &&
            candidate.targetId === row.nodeId &&
            candidate.property === row.property,
        )
      : (clip.layers ?? [])
          .find((layer) => layer.id === row.layerId)
          ?.propertyTracks?.find(
            (candidate) =>
              candidate.targetKind === row.propertyTargetKind &&
              candidate.targetId === row.nodeId &&
              candidate.property === row.property,
          )
  return {
    row,
    laneIdentity: chosen.laneIdentity,
    name: chosen.name,
    keyFrames: row.frames,
    curvePoints: lane === undefined ? [] : propertyLaneCurveDisplayPoints(lane, clip.endFrame),
  }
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
 * Stable lock identity for one timeline row (M05 grouped editing). Pose and
 * camera rows share `rowTargetKey`; property rows lock by their full lane
 * identity. Locks are session-local UI state, never persisted.
 */
export function rowLockKey(row: TimelineRow): string {
  if (row.kind === 'property') {
    return `property:${row.propertyTargetKind ?? ''}:${row.nodeId}:${row.property ?? ''}`
  }
  return rowTargetLockKey(row.kind === 'camera' ? 'camera' : 'node', row.nodeId)
}

/** Lock identity for a key-move target (`node:<id>` / `camera:<id>`). */
export function rowTargetLockKey(targetKind: 'node' | 'camera', id: string): string {
  return `${targetKind}:${id}`
}

/**
 * Rows remaining visible after collapsing scene-group folders (M05). Rows
 * arrive in depth-first tree order, so an ancestor stack by depth decides
 * visibility without a document walk: a row is hidden when any enclosing
 * group row (smaller depth, still on the stack) is collapsed. Camera and
 * property rows sit at depth 0 and are never hidden by folders.
 */
export function visibleTimelineRows(
  rows: readonly TimelineRow[],
  collapsedGroupIds: ReadonlySet<string>,
): TimelineRow[] {
  if (collapsedGroupIds.size === 0) {
    return rows as TimelineRow[]
  }
  const visible: TimelineRow[] = []
  const ancestors: Array<{ readonly id: string; readonly depth: number }> = []
  for (const row of rows) {
    while (
      ancestors.length > 0 &&
      ancestors[ancestors.length - 1].depth >= row.depth
    ) {
      ancestors.pop()
    }
    const hidden = ancestors.some((ancestor) => collapsedGroupIds.has(ancestor.id))
    if (!hidden) {
      visible.push(row)
    }
    if (row.kind === 'group') {
      ancestors.push({ id: row.nodeId, depth: row.depth })
    }
  }
  return visible
}

/**
 * Snap a frame to the nearest marker frame within `tolerance` frames
 * (M05 marker snapping); ties resolve to the earlier marker. Returns the
 * frame unchanged when no marker is in reach.
 */
export function snapFrameToMarkers(
  frame: number,
  markerFrames: readonly number[],
  tolerance: number,
): number {
  if (!Number.isFinite(tolerance) || tolerance <= 0 || markerFrames.length === 0) {
    return frame
  }
  let best: number | null = null
  let bestDistance = Infinity
  for (const markerFrame of markerFrames) {
    const distance = Math.abs(markerFrame - frame)
    if (
      distance < bestDistance ||
      (distance === bestDistance && best !== null && markerFrame < best)
    ) {
      best = markerFrame
      bestDistance = distance
    }
  }
  return best !== null && bestDistance <= tolerance ? best : frame
}

/** One key relocation in a grouped move (M05). */
export interface GroupedKeyMove {
  readonly targetKind: 'node' | 'camera'
  readonly nodeId: string
  readonly fromFrame: number
  readonly toFrame: number
}

/** Pure plan for one grouped key move over selected lanes. */
export interface GroupedKeyMovePlan {
  readonly ok: boolean
  readonly errors: readonly string[]
  /** Moves that actually change a frame (identity moves dropped). */
  readonly moves: readonly GroupedKeyMove[]
  /** Replacement clip when `ok`; null whenever `errors` is non-empty. */
  readonly nextClip: AnimationClip | null
}

/**
 * Plan moving a selected key set as one transaction (M05 grouped editing).
 * Every target must be an existing key on an existing pose/camera lane;
 * destinations must stay inside the clip, avoid locked lanes, avoid keys
 * that stay put, and avoid landing two set keys on one frame. The returned
 * clip rewrites only affected lanes (keys re-sorted per lane), so applying
 * it is a single undo-shaped edit. Marker snapping is the caller's job
 * (see {@link snapFrameToMarkers}) — this planner checks exact frames.
 */
export function planGroupedKeyMove(
  clip: AnimationClip,
  moves: readonly GroupedKeyMove[],
  options: { readonly lockedRowKeys?: ReadonlySet<string> | readonly string[] } = {},
): GroupedKeyMovePlan {
  const errors: string[] = []
  const locked = new Set(options.lockedRowKeys ?? [])
  const laneKey = (move: GroupedKeyMove): string =>
    `${move.targetKind}:${move.nodeId}`
  const laneFrames = (move: GroupedKeyMove): readonly number[] | null => {
    if (move.targetKind === 'camera') {
      return (
        clip.cameraTracks?.find((track) => track.cameraId === move.nodeId)?.keys.map(
          (key) => key.frame,
        ) ?? null
      )
    }
    return (
      clip.tracks.find((track) => track.nodeId === move.nodeId)?.keys.map(
        (key) => key.frame,
      ) ?? null
    )
  }

  const applied: GroupedKeyMove[] = []
  const seenSources = new Set<string>()
  for (const move of moves) {
    if (!Number.isSafeInteger(move.fromFrame) || !Number.isSafeInteger(move.toFrame)) {
      errors.push(`grouped move frames must be integers; received ${String(move.fromFrame)} -> ${String(move.toFrame)}`)
      continue
    }
    if (move.toFrame === move.fromFrame) continue
    const sourceKey = `${laneKey(move)}@${move.fromFrame}`
    if (seenSources.has(sourceKey)) {
      errors.push(`key ${move.nodeId}@${move.fromFrame} appears twice in the grouped move`)
      continue
    }
    seenSources.add(sourceKey)
    if (locked.has(rowTargetLockKey(move.targetKind, move.nodeId))) {
      errors.push(`lane "${move.nodeId}" is locked; its key at frame ${move.fromFrame} cannot move`)
      continue
    }
    if (move.toFrame < 0 || move.toFrame > clip.endFrame) {
      errors.push(`frame ${move.toFrame} is outside the clip (0-${clip.endFrame}) for "${move.nodeId}"`)
      continue
    }
    const frames = laneFrames(move)
    if (frames === null) {
      errors.push(`"${move.nodeId}" has no ${move.targetKind} lane in clip "${clip.id}"`)
      continue
    }
    if (!frames.includes(move.fromFrame)) {
      errors.push(`"${move.nodeId}" has no key at frame ${move.fromFrame} to move`)
      continue
    }
    applied.push(move)
  }

  // Final per-lane frame sets: destinations may reuse a frame vacated by
  // another set key on the same lane, but never a stationary key or a
  // sibling destination.
  const byLane = new Map<string, GroupedKeyMove[]>()
  for (const move of applied) {
    const key = laneKey(move)
    const laneMoves = byLane.get(key) ?? []
    laneMoves.push(move)
    byLane.set(key, laneMoves)
  }
  for (const [key, laneMoves] of byLane) {
    const first = laneMoves[0]
    const stationary = new Set(
      (laneFrames(first) ?? []).filter(
        (frame) => !laneMoves.some((move) => move.fromFrame === frame),
      ),
    )
    const destinations = new Set<number>()
    for (const move of laneMoves) {
      if (stationary.has(move.toFrame)) {
        errors.push(
          `frame ${move.toFrame} already has a stationary key for "${move.nodeId}" (lane ${key})`,
        )
      }
      if (destinations.has(move.toFrame)) {
        errors.push(
          `two selected keys for "${move.nodeId}" would land on frame ${move.toFrame}`,
        )
      }
      destinations.add(move.toFrame)
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, moves: applied, nextClip: null }
  }

  const targetByLane = new Map<string, Map<number, number>>()
  for (const move of applied) {
    const key = laneKey(move)
    const map = targetByLane.get(key) ?? new Map<number, number>()
    map.set(move.fromFrame, move.toFrame)
    targetByLane.set(key, map as Map<number, number>)
  }
  const nextClip: AnimationClip = {
    ...clip,
    tracks: clip.tracks.map((track) => {
      const map = targetByLane.get(`node:${track.nodeId}`)
      if (map === undefined) return track
      return {
        ...track,
        keys: track.keys
          .map((key) =>
            map.has(key.frame)
              ? {
                  ...key,
                  frame: map.get(key.frame) as number,
                  position: { ...key.position },
                  rotation: { ...key.rotation },
                  ...(key.scale === undefined ? {} : { scale: { ...key.scale } }),
                }
              : key,
          )
          .sort((a, b) => a.frame - b.frame),
      }
    }),
    ...(clip.cameraTracks === undefined
      ? {}
      : {
          cameraTracks: clip.cameraTracks.map((track) => {
            const map = targetByLane.get(`camera:${track.cameraId}`)
            if (map === undefined) return track
            return {
              ...track,
              keys: track.keys
                .map((key) =>
                  map.has(key.frame)
                    ? {
                        ...key,
                        frame: map.get(key.frame) as number,
                        eye: { ...key.eye },
                        rotation: { ...key.rotation },
                        ...(key.shift === undefined ? {} : { shift: { ...key.shift } }),
                      }
                    : key,
                )
                .sort((a, b) => a.frame - b.frame),
            }
          }),
        }),
  }
  return { ok: true, errors, moves: applied, nextClip }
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

// ---------------------------------------------------------------------------
// M08 rail/path display model (1.14)
//
// Route rows are a dedicated projection of the persisted `bezierRoutes` plus
// clip-scoped referencing constraints/rigs. They never alter key rows or the
// document: with no routes `buildTimelineRouteRows` returns `[]`, so legacy
// clips render byte-identically. All station positions, speeds and
// accelerations come from the `bezierRoutes` evaluator/curve APIs.
// ---------------------------------------------------------------------------

/** Bounded equal-distance station count per route (13 ticks = 12 intervals). */
export const ROUTE_STATION_INTERVALS = 12

export interface TimelineRouteStation {
  readonly index: number
  /** Arc length along the route in meters (equal spacing: L / intervals). */
  readonly distanceMeters: number
  /** Arc-length fraction in 0..1. */
  readonly fraction: number
  /** Deterministic clip frame where the traveller reaches `distanceMeters`. */
  readonly frame: number
  readonly speedMetersPerSecond: number
  readonly accelerationMetersPerSecondSquared: number
  readonly stationary: boolean
}

export interface TimelineRouteRow {
  readonly routeId: string
  readonly name: string
  readonly summary: BezierRouteSummary
  readonly startFrame: number
  readonly endFrame: number
  readonly intervals: number
  /** Arc-length meters between adjacent stations (L / intervals). */
  readonly spacingMeters: number
  readonly stations: readonly TimelineRouteStation[]
  /** Bounded speed readback (range when non-constant, else one value). */
  readonly speedLabel: string
  /** Peak absolute acceleration readback. */
  readonly accelerationLabel: string
  /** Constraint/rig ids binding this route to the active clip. */
  readonly referenceIds: readonly string[]
}

function clampToRange(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(Math.max(value, min), max)
}

function formatRate(value: number, unit: string): string {
  return `${(Number.isFinite(value) ? value : 0).toFixed(2)} ${unit}`
}

function formatSpeedRange(speeds: readonly number[]): string {
  if (speeds.length === 0) return formatRate(0, 'm/s')
  let min = Infinity
  let max = -Infinity
  for (const speed of speeds) {
    if (speed < min) min = speed
    if (speed > max) max = speed
  }
  return max - min <= 1e-6
    ? formatRate(max, 'm/s')
    : `${formatRate(min, 'm/s')}–${formatRate(max, 'm/s')}`
}

function formatAccelerationPeak(accelerations: readonly number[]): string {
  let peak = 0
  for (const acceleration of accelerations) {
    peak = Math.max(peak, Math.abs(Number.isFinite(acceleration) ? acceleration : 0))
  }
  return formatRate(peak, 'm/s²')
}

/**
 * Deterministic first-crossing time for each equal-distance station on a
 * distance curve. The dense bounded scan handles ease-in/out, holds and
 * reversals without solving cubic easing analytically.
 */
function stationTimesForCurve(
  curve: readonly BezierDistanceKey[],
  distances: readonly number[],
): number[] {
  const first = curve[0]
  const last = curve[curve.length - 1]
  const steps = 256
  const scan: { readonly timeSeconds: number; readonly distanceMeters: number }[] = []
  for (let index = 0; index <= steps; index += 1) {
    const timeSeconds =
      first.timeSeconds + ((last.timeSeconds - first.timeSeconds) * index) / steps
    scan.push({
      timeSeconds,
      distanceMeters: evaluateBezierDistanceCurve(curve, timeSeconds).distanceMeters,
    })
  }
  return distances.map((distance) => {
    if (distance <= scan[0].distanceMeters + 1e-9) return first.timeSeconds
    for (let index = 1; index < scan.length; index += 1) {
      const previous = scan[index - 1]
      const current = scan[index]
      if (current.distanceMeters >= distance - 1e-9) {
        const span = current.distanceMeters - previous.distanceMeters
        const u = span > 1e-12 ? clampToRange((distance - previous.distanceMeters) / span, 0, 1) : 0
        return clampToRange(
          previous.timeSeconds + (current.timeSeconds - previous.timeSeconds) * u,
          first.timeSeconds,
          last.timeSeconds,
        )
      }
    }
    return last.timeSeconds
  })
}

function routeFrameSpan(
  document: ProjectDocument,
  clip: AnimationClip,
  routeId: string,
): { readonly startFrame: number; readonly endFrame: number; readonly referenceIds: readonly string[] } {
  const endFrame = Math.max(0, Math.round(clip.endFrame))
  const referenceIds: string[] = []
  let start = endFrame
  let end = 0
  const include = (id: string, clipId: string | undefined, from: number, to: number): void => {
    if (clipId !== undefined && clipId !== clip.id) return
    referenceIds.push(id)
    start = Math.min(start, clampToRange(Math.round(from), 0, endFrame))
    end = Math.max(end, clampToRange(Math.round(to), 0, endFrame))
  }
  for (const constraint of document.pathConstraints ?? []) {
    if (constraint.pathRouteId !== routeId) continue
    include(
      constraint.id,
      constraint.clipId,
      constraint.pathStartFrame ?? 0,
      constraint.pathEndFrame ?? endFrame,
    )
  }
  for (const rig of document.cameraRigs ?? []) {
    const referencesRoute =
      (rig.position.kind === 'path' && rig.position.routeId === routeId) ||
      (rig.aim.kind === 'path-tangent' && rig.aim.routeId === routeId)
    if (!referencesRoute) continue
    const driverStart = rig.position.kind === 'path' ? rig.position.startFrame : undefined
    const driverEnd = rig.position.kind === 'path' ? rig.position.endFrame : undefined
    include(rig.id, rig.clipId, driverStart ?? rig.startFrame, driverEnd ?? rig.endFrame)
  }
  if (referenceIds.length === 0) {
    return { startFrame: 0, endFrame, referenceIds }
  }
  if (start > end) {
    start = end
  }
  return { startFrame: start, endFrame: end, referenceIds }
}

/**
 * Bounded rail/path rows for the active clip. Equal-distance stations are
 * sampled from the route's arc-length evaluator; speed and acceleration
 * readback uses the route's distance curve (or a linear curve over the
 * span at the clip's authored rate).
 */
export function buildTimelineRouteRows(
  document: ProjectDocument,
  clip: AnimationClip | null,
): TimelineRouteRow[] {
  const routes = document.bezierRoutes ?? []
  if (clip === null || routes.length === 0) {
    return []
  }
  const fps = resolveClipFps(clip)
  const rows: TimelineRouteRow[] = []
  for (const route of routes) {
    let summary: BezierRouteSummary
    let ticks: ReturnType<typeof bezierRouteEqualDistanceTicks>
    try {
      summary = bezierRouteSummary(route)
      ticks = bezierRouteEqualDistanceTicks(route, ROUTE_STATION_INTERVALS)
    } catch {
      // Degenerate or malformed route records must never break the timeline.
      continue
    }
    const span = routeFrameSpan(document, clip, route.id)
    const spanFrames = span.endFrame - span.startFrame
    const spanSeconds = Math.max(spanFrames / fps, 1 / fps)
    const curve =
      route.distanceCurve !== undefined
        ? route.distanceCurve
        : linearBezierDistanceCurve(summary.arcLengthMeters, spanSeconds)
    const firstTime = curve[0].timeSeconds
    const curveSpanSeconds = Math.max(curve[curve.length - 1].timeSeconds - firstTime, 1e-9)
    const stationTimes = stationTimesForCurve(
      curve,
      ticks.map((tick) => tick.distanceMeters),
    )
    let motion: ReturnType<typeof sampleBezierRouteMotion> | null = null
    try {
      motion = sampleBezierRouteMotion(route, curve, stationTimes)
    } catch {
      // Fall back to the analytic distance-curve readback when the strict
      // motion sampler refuses a curve/geometry mismatch.
      motion = null
    }
    const stations: TimelineRouteStation[] = ticks.map((tick, index) => {
      const timeSeconds = stationTimes[index] ?? firstTime
      const frame = clampToRange(
        span.startFrame +
          ((timeSeconds - firstTime) / curveSpanSeconds) * spanFrames,
        span.startFrame,
        span.endFrame,
      )
      const evaluated = evaluateBezierDistanceCurve(curve, timeSeconds)
      const sample = motion?.[index]
      return {
        index,
        distanceMeters: tick.distanceMeters,
        fraction: tick.fraction,
        frame: Math.round(frame),
        speedMetersPerSecond:
          sample?.speedMetersPerSecond ?? evaluated.speedMetersPerSecond,
        accelerationMetersPerSecondSquared:
          sample?.accelerationMetersPerSecondSquared ??
          evaluated.accelerationMetersPerSecondSquared,
        stationary: sample?.stationary ?? evaluated.stationary,
      }
    })
    // Endpoint samples are clamped keys with zero speed by definition; the
    // readback summarises interior stations so it describes actual travel.
    const interior = stations.length > 2 ? stations.slice(1, -1) : stations
    rows.push({
      routeId: route.id,
      name: route.name,
      summary,
      startFrame: span.startFrame,
      endFrame: span.endFrame,
      intervals: ROUTE_STATION_INTERVALS,
      spacingMeters: summary.arcLengthMeters / ROUTE_STATION_INTERVALS,
      stations,
      speedLabel: formatSpeedRange(interior.map((station) => station.speedMetersPerSecond)),
      accelerationLabel: formatAccelerationPeak(
        interior.map((station) => station.accelerationMetersPerSecondSquared),
      ),
      referenceIds: span.referenceIds,
    })
  }
  return rows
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

  // Typed property lanes (M03): one row per lane after pose/camera rows, in
  // stable (targetKind, targetId, property) order. Deleted targets keep
  // their row (labelled by raw id) so keys stay visible/inspectable.
  const nodeNameById = new Map<string, string>()
  for (const group of document.groups) nodeNameById.set(group.id, group.name)
  for (const part of document.parts) nodeNameById.set(part.id, part.name)
  const materialNameById = new Map(
    (document.materials ?? []).map((m) => [m.id, m.name] as const),
  )
  const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
  const propertyLanes = [...(clip.propertyTracks ?? [])].sort(
    (a, b) =>
      byCodeUnit(a.targetKind, b.targetKind) ||
      byCodeUnit(a.targetId, b.targetId) ||
      byCodeUnit(a.property, b.property),
  )
  for (const lane of propertyLanes) {
    if (lane.keys.length === 0) continue
    const targetName =
      lane.targetKind === 'material'
        ? (materialNameById.get(lane.targetId) ?? lane.targetId)
        : (nodeNameById.get(lane.targetId) ?? lane.targetId)
    rows.push({
      nodeId: lane.targetId,
      name: `${targetName} · ${lane.property}`,
      kind: 'property',
      depth: 0,
      keyed: true,
      frames: lane.keys.map((k) => k.frame),
      propertyTargetKind: lane.targetKind as 'node' | 'material',
      property: lane.property,
      curve: propertyCurvePoints(lane, clip.endFrame),
    })
  }

  // M06 layer property lanes: one row per layer lane after base lanes, in
  // document order, carrying the layer identity. Scalar curves consume the
  // shared display points (cubic/hold-aware) so the inspector polyline
  // matches sampled values; stepped/RGB lanes carry diamonds only.
  for (const layer of clip.layers ?? []) {
    for (const lane of layer.propertyTracks ?? []) {
      if (lane.keys.length === 0) continue
      const targetName =
        lane.targetKind === 'material'
          ? (materialNameById.get(lane.targetId) ?? lane.targetId)
          : (nodeNameById.get(lane.targetId) ?? lane.targetId)
      const curve = propertyLaneCurveDisplayPoints(lane, clip.endFrame)
      rows.push({
        nodeId: lane.targetId,
        name: `${targetName} · ${lane.property}`,
        kind: 'property',
        depth: 0,
        keyed: true,
        frames: lane.keys.map((k) => k.frame),
        propertyTargetKind: lane.targetKind as 'node' | 'material',
        property: lane.property,
        curve,
        layerId: layer.id,
      })
    }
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
