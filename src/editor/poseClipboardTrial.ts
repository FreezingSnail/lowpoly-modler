/**
 * X15 usability trial: generation-scoped pose clipboard + range loop closure.
 *
 * Pure planning/edit layer over existing primitives:
 * - capture samples the *resolved* pose at the displayed integer frame
 *   (`resolveClipTracks` + `sampleClipPose`), so interpolated poses between
 *   keys, rest-derived boundaries and held tails are copied exactly as seen;
 * - paste/closure write through the ordinary `setKey` edit, so one
 *   `session.apply` is one undo step and an unchanged pose is a no-op
 *   (same document reference back, i.e. no new revision);
 * - camera tracks/cuts and unselected node tracks are never touched.
 *
 * Clipboard itself is NOT in the document: callers (timeline controller)
 * hold it in local UI state and clear it when the clip changes or the
 * document identity changes (project replacement). That is the actual
 * guard — there is no generation token in this layer, so a reopened
 * project reusing the same clip/node ids is a residual risk the pure
 * layer cannot detect. Stale targets (node deleted/renamed since copy)
 * are skipped with a reason at plan/apply time rather than rejecting the
 * whole paste, mirroring `poseTrial` skip semantics; a paste with no
 * valid targets changes nothing. Capture samples the *authored* resolved
 * pose, ignoring any staged preview poses in the workspace.
 */
import type { PoseKey } from './animationTypes'
import {
  resolveClipTracks,
  restPoseForNode,
  sampleClipPose,
  type LocalPose,
} from './animationPose'
import type { ProjectDocument } from './document'
import type { DocumentEdit } from './session'
import { setKey } from './animationEdits'

export interface PoseClipboardEntry {
  nodeId: string
  pose: LocalPose
}
export interface PoseClipboard {
  clipId: string
  /** Displayed integer source frame the pose was sampled at. */
  frame: number
  entries: readonly PoseClipboardEntry[]
}
export interface PoseClipboardSkip { nodeId: string; reason: string }
export interface PastePlan {
  clipId: string
  frame: number
  updates: readonly PoseClipboardEntry[]
  skipped: readonly PoseClipboardSkip[]
  /** Valid targets that already have a key at the destination frame. */
  collisions: readonly string[]
}

function findClip(document: ProjectDocument, clipId: string) {
  const clip = document.clips.find((c) => c.id === clipId)
  if (!clip) throw new Error(`Cannot find animation clip "${clipId}"`)
  return clip
}
function nodeExists(document: ProjectDocument, nodeId: string): boolean {
  return document.parts.some((p) => p.id === nodeId) || document.groups.some((g) => g.id === nodeId)
}
function clonePose(pose: LocalPose): LocalPose {
  return {
    position: { ...pose.position },
    rotation: { ...pose.rotation },
    ...(pose.scale ? { scale: { ...pose.scale } } : {}),
  }
}
function requireIntFrame(frame: number, label: string): void {
  if (!Number.isSafeInteger(frame) || frame < 0) throw new Error(`${label} must be a non-negative integer frame`)
}

/**
 * Copy a subset of node poses at `frame` (integer, within clip). Tracked
 * nodes sample their resolved (interpolated) pose; untracked nodes copy
 * their rest pose (a paste then authors that rest pose explicitly).
 * Unknown nodes are reported skipped, not copied.
 */
export function capturePoseClipboard(
  document: ProjectDocument,
  clipId: string,
  frame: number,
  nodeIds: readonly string[],
): { clipboard: PoseClipboard; skipped: readonly PoseClipboardSkip[] } {
  const clip = findClip(document, clipId)
  requireIntFrame(frame, 'copy frame')
  if (frame > clip.endFrame) throw new Error(`Cannot copy pose at frame ${frame}: clip "${clipId}" ends at ${clip.endFrame}`)
  if (nodeIds.length === 0) throw new Error('Copy pose needs at least one target node')
  const sampled = sampleClipPose(resolveClipTracks(document, clip), frame)
  const entries: PoseClipboardEntry[] = []
  const skipped: PoseClipboardSkip[] = []
  for (const nodeId of new Set(nodeIds)) {
    const pose = sampled.get(nodeId) ?? restPoseForNode(document, nodeId)
    if (pose === null) {
      skipped.push({ nodeId, reason: `Node "${nodeId}" no longer exists; skipped.` })
    } else {
      entries.push({ nodeId, pose: clonePose(pose) })
    }
  }
  return { clipboard: { clipId, frame, entries }, skipped }
}

/**
 * Plan a paste at destination `frame` in clip `clipId` (may differ from the
 * source clip). Pure: commits nothing, stages nothing. Targets that no
 * longer exist are skipped with a reason; existing-key collisions are
 * reported (apply overwrites only listed targets, only at that frame).
 */
export function planPosePaste(
  document: ProjectDocument,
  clipboard: PoseClipboard,
  clipId: string,
  frame: number,
): PastePlan {
  const clip = findClip(document, clipId)
  requireIntFrame(frame, 'paste destination frame')
  if (frame > clip.endFrame) throw new Error(`Cannot paste pose at frame ${frame}: clip "${clipId}" ends at ${clip.endFrame}`)
  const updates: PoseClipboardEntry[] = []
  const skipped: PoseClipboardSkip[] = []
  const collisions: string[] = []
  for (const entry of clipboard.entries) {
    if (!nodeExists(document, entry.nodeId)) {
      skipped.push({ nodeId: entry.nodeId, reason: `Node "${entry.nodeId}" no longer exists; skipped.` })
      continue
    }
    updates.push({ nodeId: entry.nodeId, pose: clonePose(entry.pose) })
    if (clip.tracks.find((t) => t.nodeId === entry.nodeId)?.keys.some((k) => k.frame === frame)) {
      collisions.push(entry.nodeId)
    }
  }
  return { clipId, frame, updates, skipped, collisions }
}

/** One undoable edit applying a paste plan; no valid targets = same document. */
export function applyPosePaste(
  document: ProjectDocument,
  plan: PastePlan,
): ProjectDocument {
  // Re-plan against the document actually being edited so a target deleted
  // between preview and apply is skipped here too (never throws mid-batch).
  const live = planPosePaste(document, { clipId: plan.clipId, frame: plan.frame, entries: plan.updates }, plan.clipId, plan.frame)
  return live.updates.reduce((next, entry) => setKey(next, plan.clipId, entry.nodeId, {
    frame: plan.frame,
    position: { ...entry.pose.position },
    rotation: { ...entry.pose.rotation },
    ...(entry.pose.scale ? { scale: { ...entry.pose.scale } } : {}),
  }), document)
}
export function applyPosePasteEdit(plan: PastePlan): DocumentEdit {
  return (document) => applyPosePaste(document, plan)
}

/**
 * Range loop closure on selected *node* tracks only: write a key at `end`
 * equal to the sampled pose at `start` for each selected track.
 *
 * Rules (disclosed trial decisions):
 * - `end > start`, both integer frames inside the clip, else reject.
 * - A selected node with no track, or no authored key at/before `start`,
 *   rejects the whole edit — a sampled value there is only the resolver's
 *   implicit rest pose, which full-clip `closeLoop` uses at frame 0 but a
 *   named range must not silently invent. (Sampling between earlier keys
 *   is fine: interpolation supplies the start value.)
 * - The start pose is sampled with any key AT `end` on the selected
 *   tracks stripped (for sampling only). Otherwise a key previously
 *   written at `end` interpolates back into the start sample and a second
 *   identical closure would keep rewriting the end key (no idempotence).
 *   With the strip, first closure replaces a pre-existing end key based
 *   on the start pose as authored without it, and a second closure on a
 *   matching range writes the identical key → `setKey` no-op, same
 *   document returned (no new revision).
 * - Unselected tracks, camera tracks/cuts: byte-identical.
 */
export function closeRangeLoop(
  document: ProjectDocument,
  clipId: string,
  nodeIds: readonly string[],
  start: number,
  end: number,
): ProjectDocument {
  const clip = findClip(document, clipId)
  requireIntFrame(start, 'range start frame')
  requireIntFrame(end, 'range end frame')
  if (end <= start) throw new Error(`Range end frame ${end} must be after range start frame ${start}`)
  if (end > clip.endFrame) throw new Error(`Cannot close loop at frame ${end}: clip "${clipId}" ends at ${clip.endFrame}`)
  if (nodeIds.length === 0) throw new Error('Close loop on selection needs at least one selected node track')
  const distinct = [...new Set(nodeIds)]
  for (const nodeId of distinct) {
    const track = clip.tracks.find((t) => t.nodeId === nodeId)
    if (!track) throw new Error(`Cannot close range loop: node "${nodeId}" has no track in clip "${clipId}" (camera tracks are never closed by this action)`)
    if (!track.keys.some((k) => k.frame <= start)) {
      throw new Error(`Cannot close range loop for node "${nodeId}": no key at or before range start frame ${start}`)
    }
  }
  // Sample start from a clip copy with selected tracks' keys at `end`
  // stripped, so the key being written/replaced at `end` cannot
  // interpolate back into the start value (M3 idempotence).
  const sampledClip = {
    ...clip,
    tracks: clip.tracks.map((t) => distinct.includes(t.nodeId)
      ? { ...t, keys: t.keys.filter((k) => k.frame !== end) }
      : t),
  }
  const resolved = resolveClipTracks(document, sampledClip).filter((t) => distinct.includes(t.nodeId))
  const startPoses = sampleClipPose(resolved, start)
  let next = document
  for (const nodeId of distinct) {
    const pose = startPoses.get(nodeId)
    if (!pose) throw new Error(`Cannot close range loop for node "${nodeId}": no sampled pose at frame ${start}`)
    const endKey: PoseKey = {
      frame: end,
      position: { ...pose.position },
      rotation: { ...pose.rotation },
      ...(pose.scale ? { scale: { ...pose.scale } } : {}),
    }
    next = setKey(next, clipId, nodeId, endKey) // setKey no-ops (same doc) when end key already matches
  }
  return next
}
export function closeRangeLoopEdit(
  clipId: string,
  nodeIds: readonly string[],
  start: number,
  end: number,
): DocumentEdit {
  return (document) => closeRangeLoop(document, clipId, nodeIds, start, end)
}
