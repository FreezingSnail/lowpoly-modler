/**
 * Session-only animation workspace: active clip, playhead, playback and
 * staged poses.
 *
 * The controller never edits the project. It samples resolved clip tracks and
 * keeps unkeyed staging in memory so the viewport can show a pose without
 * touching `EditorSession` revisions or undo history. A committed revision
 * invalidates stale staging and resamples from the new document. Scrubbing,
 * playback, clip switches and leaving Animate all clear staging.
 */

import { ANIMATION_FPS, type AnimationClip } from '../editor/animationTypes'
import {
  resolveClipTracks,
  restPoseForNode,
  sampleClipPose,
  type LocalPose,
  type ResolvedClipTrack,
} from '../editor/animationPose'
import type { ProjectDocument } from '../editor/document'
import type { NodeLocalTransform } from '../viewport/partTransform'

export interface AnimationWorkspaceSnapshot {
  /** Animate mode is showing the workspace. False returns the rest pose. */
  readonly active: boolean
  readonly activeClipId: string | null
  /** Fractional during playback; integer after a scrub or key action. */
  readonly frame: number
  readonly playing: boolean
  /** Node ids with unkeyed staging that Set Key can capture. */
  readonly stagedNodeIds: readonly string[]
  /** Sampled clip poses merged with staging, keyed by node id. */
  readonly poseOverrides: ReadonlyMap<string, LocalPose>
}

const EMPTY_POSES: ReadonlyMap<string, LocalPose> = new Map()

function clonePose(pose: LocalPose): LocalPose {
  return {
    position: { ...pose.position },
    rotation: { ...pose.rotation },
    ...(pose.scale === undefined ? {} : { scale: { ...pose.scale } }),
  }
}

function finiteFrame(frame: number): number {
  return Number.isFinite(frame) ? frame : 0
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

export class AnimationWorkspaceController {
  private document: ProjectDocument | null = null
  private revision = -1
  private active = false
  private activeClipId: string | null = null
  private frame = 0
  private playing = false
  private readonly staging = new Map<string, LocalPose>()
  private resolved: {
    document: ProjectDocument
    clipId: string
    tracks: ResolvedClipTrack[]
  } | null = null
  private readonly listeners = new Set<() => void>()
  private snapshot: AnimationWorkspaceSnapshot = {
    active: false,
    activeClipId: null,
    frame: 0,
    playing: false,
    stagedNodeIds: [],
    poseOverrides: EMPTY_POSES,
  }

  getSnapshot = (): AnimationWorkspaceSnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Keep the controller in step with the committed document revision. */
  syncDocument(document: ProjectDocument, revision: number): void {
    const documentChanged = this.document !== document
    const revisionChanged = revision !== this.revision

    this.document = document
    this.revision = revision

    if (revisionChanged) {
      // A committed edit replaced the preview baseline. Stale staging would
      // now describe a different authored snapshot, so discard it.
      this.staging.clear()
    }

    if (
      this.activeClipId !== null &&
      !document.clips.some((clip) => clip.id === this.activeClipId)
    ) {
      this.activeClipId = null
      this.frame = 0
      this.playing = false
      this.staging.clear()
    }

    if (
      this.active &&
      this.activeClipId === null &&
      document.clips.length > 0
    ) {
      this.activeClipId = document.clips[0].id
      this.frame = 0
    }

    const clip = this.activeClip()
    if (clip !== null) {
      this.frame = clamp(this.frame, 0, clip.endFrame)
    }

    if (documentChanged || revisionChanged) {
      this.publish()
    }
  }

  /** Enter or leave Animate. Leaving immediately shows the rest pose. */
  setActive(active: boolean): void {
    if (this.active === active) {
      return
    }
    this.active = active
    this.playing = false
    this.staging.clear()

    if (active && this.activeClipId === null) {
      this.activeClipId = this.document?.clips[0]?.id ?? null
    }
    if (active) {
      this.frame = 0
    }

    this.publish()
  }

  get isActive(): boolean {
    return this.active
  }

  /** Switch clips; unkeyed staging belongs to the previous clip and is lost. */
  setActiveClip(clipId: string | null): void {
    if (this.activeClipId === clipId) {
      return
    }
    this.activeClipId = clipId
    this.frame = 0
    this.playing = false
    this.staging.clear()
    this.publish()
  }

  /**
   * Snap the playhead to the whole frame paused editing samples. Playback is
   * the only fractional-time state; once paused, the displayed pose and any
   * key written at this frame describe the same whole frame.
   */
  private snapPausedFrame(): void {
    const clip = this.activeClip()
    this.frame =
      clip === null ? 0 : clamp(Math.round(finiteFrame(this.frame)), 0, clip.endFrame)
  }

  /** Scrub the playhead. Scrubbing discards unkeyed staging and pauses. */
  setFrame(frame: number): void {
    const clip = this.activeClip()
    const next = finiteFrame(frame)
    this.frame =
      clip === null ? 0 : clamp(Math.round(next), 0, clip.endFrame)
    this.playing = false
    this.staging.clear()
    this.publish()
  }

  play(): void {
    const clip = this.activeClip()
    if (!this.active || clip === null) {
      return
    }
    this.staging.clear()
    if (this.frame >= clip.endFrame) {
      this.frame = 0
    }
    this.playing = true
    this.publish()
  }

  pause(): void {
    if (!this.playing) {
      return
    }
    this.playing = false
    this.snapPausedFrame()
    this.publish()
  }

  togglePlay(): void {
    if (this.playing) {
      this.pause()
    } else {
      this.play()
    }
  }

  /** Advance playback by elapsed wall-clock seconds. */
  advance(elapsedSeconds: number): void {
    if (!this.playing || !Number.isFinite(elapsedSeconds) || elapsedSeconds <= 0) {
      return
    }
    const clip = this.activeClip()
    if (clip === null) {
      this.playing = false
      this.publish()
      return
    }

    const next = this.frame + elapsedSeconds * ANIMATION_FPS
    if (next < clip.endFrame) {
      this.frame = next
    } else if (clip.loop) {
      this.frame = clip.endFrame > 0 ? next % clip.endFrame : 0
    } else {
      this.frame = clip.endFrame
      this.playing = false
    }
    this.publish()
  }

  /**
   * Stage one target's local transform without touching the document. Scale is
   * carried through so a sampled scale pose stays visible while the user drags
   * position or rotation.
   */
  stageTransform(nodeId: string, transform: NodeLocalTransform): void {
    this.stagePose(nodeId, {
      position: transform.position,
      rotation: transform.rotation,
      scale: transform.scale,
    })
  }

  stagePose(nodeId: string, pose: LocalPose): void {
    if (!this.active || this.activeClip() === null) {
      return
    }
    // Staging is paused editing: the sampled baseline it replaces must be the
    // same whole frame a manual key would be written at.
    this.playing = false
    this.snapPausedFrame()
    this.staging.set(nodeId, clonePose(pose))
    this.publish()
  }

  clearStaging(): void {
    if (this.staging.size === 0) {
      return
    }
    this.staging.clear()
    this.publish()
  }

  /** The current pose for a target: staging, sampled clip, or rest. */
  poseForNode(nodeId: string): LocalPose | null {
    const staged = this.staging.get(nodeId)
    if (staged !== undefined) {
      return clonePose(staged)
    }
    const sampled = this.sampledPoses().get(nodeId)
    if (sampled !== undefined) {
      return clonePose(sampled)
    }
    return this.document === null
      ? null
      : restPoseForNode(this.document, nodeId)
  }

  /** Track keys for the current target in the active clip. */
  currentTrackKeys(nodeId: string | null): AnimationClip['tracks'][number]['keys'] {
    if (nodeId === null) {
      return []
    }
    const clip = this.activeClip()
    return (
      clip?.tracks.find((track) => track.nodeId === nodeId)?.keys ?? []
    )
  }

  private activeClip(): AnimationClip | null {
    if (this.document === null || this.activeClipId === null) {
      return null
    }
    return (
      this.document.clips.find((clip) => clip.id === this.activeClipId) ?? null
    )
  }

  private resolvedTracks(): ResolvedClipTrack[] | null {
    const document = this.document
    const clip = this.activeClip()
    if (document === null || clip === null) {
      return null
    }

    if (
      this.resolved !== null &&
      this.resolved.document === document &&
      this.resolved.clipId === clip.id
    ) {
      return this.resolved.tracks
    }

    const tracks = resolveClipTracks(document, clip)
    this.resolved = { document, clipId: clip.id, tracks }
    return tracks
  }

  private sampledPoses(): ReadonlyMap<string, LocalPose> {
    if (!this.active) {
      return EMPTY_POSES
    }
    const tracks = this.resolvedTracks()
    return tracks === null ? EMPTY_POSES : sampleClipPose(tracks, this.frame)
  }

  private poseOverrides(): ReadonlyMap<string, LocalPose> {
    if (!this.active) {
      return EMPTY_POSES
    }
    const sampled = this.sampledPoses()
    if (this.staging.size === 0) {
      return sampled
    }

    const merged = new Map(sampled)
    for (const [nodeId, pose] of this.staging) {
      merged.set(nodeId, clonePose(pose))
    }
    return merged
  }

  private publish(): void {
    this.snapshot = {
      active: this.active,
      activeClipId: this.activeClipId,
      frame: this.frame,
      playing: this.playing,
      stagedNodeIds: [...this.staging.keys()],
      poseOverrides: this.poseOverrides(),
    }
    for (const listener of [...this.listeners]) {
      listener()
    }
  }
}
