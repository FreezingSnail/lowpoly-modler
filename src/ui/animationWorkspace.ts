/**
 * Session-only animation workspace: active clip, playhead, playback and
 * staged poses.
 *
 * The controller never edits the project. It samples resolved clip tracks and
 * keeps unkeyed staging in memory so the viewport can show a pose without
 * touching `EditorSession` revisions or undo history. A committed revision
 * invalidates stale staging and resamples from the new document. Scrubbing,
 * playback, clip switches and leaving Animate all clear staging.
 *
 * F2 subscription inventory (consumer classification):
 * - Structural state (shell/App root, updates rarely): active, active clip,
 *   playing, auto-key, staged presence, policy contexts, GIF/RAF gating,
 *   panel action reasons. These read `getStructuralSnapshot`.
 * - Live display (small leaves subscribe to the full snapshot keyed by
 *   publish: pose/camera/texture view in the viewport stage, OutputMonitor
 *   playhead, transport frame input + scale readout, track playhead/scrub,
 *   root + timeline `data-animation-frame` attributes): fractional advances
 *   re-render only these leaves, never the editor shell or the key grid.
 * - Event-time reads (callbacks, gestures, set-key, exports): read
 *   `getSnapshot()` fresh at action time so no handler captures a stale
 *   playhead; while playing they reject via the fresh `playing` flag.
 * The structural snapshot keeps referential identity across fractional
 * `advance` publishes while playing (loop wrap included); any `change`
 * publish (scrub, pause/snap, staging, clip/active/auto-key, document sync,
 * terminal one-shot stop) replaces it with the final current state.
 */

import {
  advancePlaybackFrame,
  clipTimingMetadata,
  PreviewCadenceTracker,
  resolveClipFps,
  tryResolveClipFps,
  type ClipFps,
  type ClipTimingMetadata,
} from '../editor/clipClock'
import type {
  AnimationClip,
  PropertyLaneValue,
  PropertyTargetKind,
} from '../editor/animationTypes'
import {
  clipPoseOverrides,
  clipPropertyOverlay,
  localPosesEqual,
  restPoseForNode,
  type LocalPose,
} from '../editor/animationPose'
import { applyPropertyOverlay } from '../editor/animationEdits'
import type { PropertyOverlayApplication } from '../editor/animationEdits'
import { collectGroupPartIds } from '../editor/groupNodes'
import { LIGHT_EVALUATION_PROPERTY_DESCRIPTORS } from '../editor/lightEvaluation'
import { documentTypedLights } from '../editor/typedLights'
import {
  createPropertyRegistry,
  overlayPropertyValue,
  propertyDescriptorFor,
  PROJECT_PROPERTY_TARGET_ID,
  type PropertyRegistry,
  type SampledPropertyOverlay,
} from '../editor/propertyLanes'
import type { OrderedFogRecord, ProjectDocument } from '../editor/document'
import { MERGED_CONTACT_AO_PROPERTY_REGISTRY } from '../viewport/contactAO'
import {
  mergeOrderedFogOverlay,
  ORDERED_FOG_PROJECT_LANE_PROPERTIES,
  type OrderedFogRecord as ViewportOrderedFogRecord,
} from '../viewport/orderedFog'
import type { NodeLocalTransform } from '../viewport/partTransform'

export interface AnimationWorkspaceSnapshot {
  /** Animate mode is showing the workspace. False returns the rest pose. */
  readonly active: boolean
  readonly activeClipId: string | null
  /** Fractional during playback; integer after a scrub or key action. */
  readonly frame: number
  readonly playing: boolean
  /**
   * Session-only Auto Key switch. Starts off when entering Animate or
   * opening a project and stays armed across clip switches in one session.
   */
  readonly autoKey: boolean
  /** Node ids with unkeyed staging that Set Key can capture. */
  readonly stagedNodeIds: readonly string[]
  /** Sampled clip poses merged with staging, keyed by node id. */
  readonly poseOverrides: ReadonlyMap<string, LocalPose>
  /**
   * Sampled typed property lanes at `frame` (1.3.1): the exact overlay the
   * viewport/live consumers apply via {@link effectiveDocumentForAnimationSample}
   * and the `animationSample.propertyOverlay` seam. Empty for inactive or
   * legacy clips, so their viewport path stays byte-identical. Optional so
   * fallback snapshot constructions outside this module stay valid; the
   * controller always populates it on publish (full-snapshot only, like the
   * cadence fields, keeping F2 structural identity across advances).
   */
  readonly propertyOverlay?: SampledPropertyOverlay
  /** Effective sampled lane values keyed by {@link propertyOverlayLaneKey}. */
  readonly sampledOverlayValues?: ReadonlyMap<string, PropertyLaneValue>
  /** Node ids hidden by sampled `visible=false` lanes (groups not expanded). */
  readonly hiddenNodeIds?: readonly string[]
  /** Effective committed document with property lanes applied (base untouched); null before a document is synced. */
  readonly propertyApplication?: PropertyOverlayApplication | null
  /** Monotonic publish sequence, independent of clip frame (F1). */
  readonly publishSequence: number
  /** Advances published so far; superseded advances are shown as coalesced by F1. */
  readonly advanceCount: number
  readonly publishKind: 'advance' | 'change'
  /**
   * Authored rate of the active clip (M01): the clip's validated `fps`,
   * 24 for legacy clips with no `fps`, or null with no active clip / an
   * invalid stored rate. Full-snapshot only: the structural snapshot
   * keeps its F2 identity across fractional advances, so live cadence
   * fields belong here, not there. Optional so fallback snapshot
   * constructions outside this module stay valid; the controller always
   * populates them on publish.
   */
  readonly authoredFps?: ClipFps | null
  /** Measured presented advances per second (preview cadence, not fps). */
  readonly measuredPreviewFps?: number | null
  /** Nominal presentations skipped during suspension-sized advances. */
  readonly droppedPresentationCount?: number
  /** Presented advances recorded in the current playback epoch. */
  readonly presentedCount?: number
  /**
   * Session-only playback speed multiplier (M05 keyboard transport). It
   * scales elapsed wall-clock time before the shared clock advances the
   * playhead; it is independent of the authored clip rate — a 60 fps clip
   * at speed 2 advances two authored frames per real frame interval, just
   * as a GIF preview cadence says nothing about authored fps. Default 1.
   * Full-snapshot only (like the cadence fields): speed changes are rare
   * user actions published as `change`, never per-tick.
   */
  readonly playbackSpeed?: number
}

/**
 * Referentially stable across fractional playback advances (F2). Carries the
 * structural fields plus the frame/pose as of the last structural publish:
 * while paused every frame/pose edit is a `change` publish, so those fields
 * are current exactly when paused editing reads them. Live leaves must use
 * the full snapshot for per-tick frame/pose during playback.
 */
export interface AnimationWorkspaceStructuralSnapshot {
  readonly active: boolean
  readonly activeClipId: string | null
  readonly frame: number
  readonly playing: boolean
  readonly autoKey: boolean
  readonly stagedNodeIds: readonly string[]
  readonly poseOverrides: ReadonlyMap<string, LocalPose>
}

export interface AnimationPublishDiagnostic {
  readonly sequence: number
  readonly kind: 'advance' | 'change'
  readonly clipId: string | null
  readonly frame: number
  readonly playing: boolean
  /** Monotonic timestamp (performance.now) captured inside publish. */
  readonly at: number
}

/**
 * Context frozen at the start of one viewport transform gesture. A gesture
 * identity plus this context is what a later release must still match before
 * Auto Key may commit; anything superseded in between makes the release
 * stale instead of writing a key for a pose nobody is looking at.
 */
export interface AutoKeyGesture {
  /** Monotonic identity; a late release from an older gesture never matches. */
  readonly id: number
  readonly clipId: string
  /** Whole playhead frame the gesture started at. */
  readonly frame: number
  readonly nodeId: string
  /** Committed document revision the gesture started against. */
  readonly revision: number
  /** Whether Auto Key was armed when the gesture started. */
  readonly autoKey: boolean
  /** Effective pose (staging, sampled clip, or rest) at gesture start. */
  readonly initialPose: LocalPose
}

/** Outcome of ending one captured gesture; only `commit` may write a key. */
export type AutoKeyGestureEnd =
  | {
      readonly status: 'commit'
      readonly clipId: string
      readonly nodeId: string
      readonly frame: number
      readonly pose: LocalPose
    }
  | { readonly status: 'unchanged' }
  | { readonly status: 'off' }
  | { readonly status: 'stale' }
  | { readonly status: 'no-gesture' }

const EMPTY_POSES: ReadonlyMap<string, LocalPose> = new Map()

/**
 * Live-editor property lane registry (1.3.1): the same composed registry as
 * `DocumentScene` — built-ins + cinematic/ordered fog + local fog + seeded
 * particles + contact AO + R02 light/project descriptors — so playback and
 * inspector sampling see every lane the render/export paths resolve.
 */
export const WORKSPACE_PROPERTY_REGISTRY: PropertyRegistry = createPropertyRegistry(
  LIGHT_EVALUATION_PROPERTY_DESCRIPTORS,
  MERGED_CONTACT_AO_PROPERTY_REGISTRY,
)

/** JSON-safe empty overlay for inactive/legacy playback. */
export const EMPTY_PROPERTY_OVERLAY: SampledPropertyOverlay = Object.freeze({
  frame: 0,
  values: Object.freeze([]),
})

const EMPTY_OVERLAY_VALUES: ReadonlyMap<string, PropertyLaneValue> = new Map()
const EMPTY_HIDDEN_NODE_IDS: readonly string[] = Object.freeze([])
const EMPTY_HIDDEN_PART_IDS: ReadonlySet<string> = new Set()

/** Stable identity key for one sampled lane in {@link sampledOverlayValues}. */
export function propertyOverlayLaneKey(
  targetKind: PropertyTargetKind,
  targetId: string,
  property: string,
): string {
  return `${targetKind}\0${targetId}\0${property}`
}

/** Effective sampled values keyed by {@link propertyOverlayLaneKey}. */
export function sampledOverlayValuesFor(
  overlay: SampledPropertyOverlay,
): ReadonlyMap<string, PropertyLaneValue> {
  if (overlay.values.length === 0) return EMPTY_OVERLAY_VALUES
  const values = new Map<string, PropertyLaneValue>()
  for (const entry of overlay.values) {
    const value = overlayPropertyValue(
      overlay,
      entry.targetKind,
      entry.targetId,
      entry.property,
    )
    if (value !== undefined) {
      values.set(
        propertyOverlayLaneKey(entry.targetKind, entry.targetId, entry.property),
        value,
      )
    }
  }
  return values
}

/**
 * Resolve one sampled overlay into a live viewport document + hidden part
 * ids without mutating the base document. Material destinations become fresh
 * material records (so `DocumentScene.sync` sees ordinary record edits),
 * ordered-fog project lanes merge onto presentation, and `visible=false`
 * node lanes expand groups to their descendant parts. Extension lanes owned
 * by `DocumentScene`'s light/vfx consumers stay in the overlay for the
 * `animationSample` seam rather than being rewritten as proxy geometry.
 */
export function effectiveDocumentForAnimationSample(
  document: ProjectDocument,
  overlay: SampledPropertyOverlay,
  baseHiddenPartIds?: ReadonlySet<string>,
): {
  readonly document: ProjectDocument
  readonly hiddenPartIds: ReadonlySet<string>
  readonly hiddenNodeIds: readonly string[]
  readonly unsupported: PropertyOverlayApplication['unsupported']
} {
  if (overlay.values.length === 0) {
    // Preserve structural-sync dependency identity (F1/F2): legacy clips
    // must not re-trigger DocumentScene.sync on every playback publish.
    return {
      document,
      hiddenPartIds: baseHiddenPartIds ?? EMPTY_HIDDEN_PART_IDS,
      hiddenNodeIds: EMPTY_HIDDEN_NODE_IDS,
      unsupported: [],
    }
  }
  const hiddenPartIds = new Set<string>(baseHiddenPartIds ?? [])
  const applied = applyPropertyOverlay(document, overlay)
  let effective = applied.document
  for (const nodeId of applied.hiddenNodeIds) {
    if (document.groups.some((group) => group.id === nodeId)) {
      for (const partId of collectGroupPartIds(document, nodeId)) {
        hiddenPartIds.add(partId)
      }
    } else {
      hiddenPartIds.add(nodeId)
    }
  }
  const hasOrderedFogLanes = ORDERED_FOG_PROJECT_LANE_PROPERTIES.some(
    (property) =>
      overlayPropertyValue(
        overlay,
        'project',
        PROJECT_PROPERTY_TARGET_ID,
        property,
      ) !== undefined,
  )
  if (hasOrderedFogLanes) {
    const mergedFog = mergeOrderedFogOverlay(
      effective.presentation?.orderedFog as ViewportOrderedFogRecord | undefined,
      overlay,
    )
    if (mergedFog !== null) {
      effective = {
        ...effective,
        presentation: {
          ...effective.presentation,
          orderedFog: mergedFog as unknown as OrderedFogRecord,
        },
      }
    }
  }
  return {
    document: effective,
    hiddenPartIds,
    hiddenNodeIds: applied.hiddenNodeIds,
    unsupported: applied.unsupported,
  }
}

/**
 * Filter a clip's base property lanes to descriptors this workspace samples.
 * Unregistered extension lanes are omitted from sampling (counted as
 * unconsumed by renderers) rather than throwing during playback.
 */
function clipForWorkspacePropertySampling(clip: AnimationClip): AnimationClip {
  const tracks = clip.propertyTracks ?? []
  const known = tracks.filter(
    (lane) =>
      propertyDescriptorFor(
        lane.targetKind,
        lane.property,
        WORKSPACE_PROPERTY_REGISTRY,
      ) !== undefined,
  )
  return known.length === tracks.length ? clip : { ...clip, propertyTracks: known }
}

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
  private autoKey = false
  /** Session-only speed multiplier for `advance` (M05); never persisted. */
  private playbackSpeed = 1
  private activeGesture: AutoKeyGesture | null = null
  private gestureCounter = 0
  private readonly staging = new Map<string, LocalPose>()
  private readonly listeners = new Set<() => void>()
  private readonly structuralListeners = new Set<() => void>()
  private publishSequence = 0
  private advanceCount = 0
  // Measured preview cadence for the current playback epoch (M01). Reset
  // on play() and on an actual clip switch; retained across pause so a
  // suspended (hidden-tab) interval still reports its dropped count.
  private readonly previewCadence = new PreviewCadenceTracker()
  private diagnosticListener: ((info: AnimationPublishDiagnostic) => void) | null = null
  private snapshot: AnimationWorkspaceSnapshot = {
    active: false,
    activeClipId: null,
    frame: 0,
    playing: false,
    autoKey: false,
    stagedNodeIds: [],
    poseOverrides: EMPTY_POSES,
    propertyOverlay: EMPTY_PROPERTY_OVERLAY,
    sampledOverlayValues: EMPTY_OVERLAY_VALUES,
    hiddenNodeIds: EMPTY_HIDDEN_NODE_IDS,
    propertyApplication: null,
    publishSequence: 0,
    advanceCount: 0,
    publishKind: 'change',
    authoredFps: null,
    measuredPreviewFps: null,
    droppedPresentationCount: 0,
    presentedCount: 0,
    playbackSpeed: 1,
  }
  private structuralSnapshot: AnimationWorkspaceStructuralSnapshot = {
    active: false,
    activeClipId: null,
    frame: 0,
    playing: false,
    autoKey: false,
    stagedNodeIds: this.snapshot.stagedNodeIds,
    poseOverrides: EMPTY_POSES,
  }

  /** F1 only: scalar publish notification; null (default) is a no-op. */
  setDiagnosticListener(fn: ((info: AnimationPublishDiagnostic) => void) | null): void {
    this.diagnosticListener = fn
  }

  getSnapshot = (): AnimationWorkspaceSnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Structural-only subscription (F2 shell): silent across fractional advances. */
  subscribeStructural = (listener: () => void): (() => void) => {
    this.structuralListeners.add(listener)
    return () => {
      this.structuralListeners.delete(listener)
    }
  }

  getStructuralSnapshot = (): AnimationWorkspaceStructuralSnapshot =>
    this.structuralSnapshot

  /**
   * Keep the controller in step with the committed document revision.
   * `projectReplaced` marks an Open/New boundary: Auto Key starts off again
   * for the newly opened project. Ordinary revisions keep the switch armed
   * but still supersede any gesture captured against the old revision.
   */
  syncDocument(
    document: ProjectDocument,
    revision: number,
    options: { readonly projectReplaced?: boolean } = {},
  ): void {
    const documentChanged = this.document !== document
    const revisionChanged = revision !== this.revision

    this.document = document
    this.revision = revision

    if (options.projectReplaced === true) {
      this.autoKey = false
    }

    if (revisionChanged) {
      // A committed edit replaced the preview baseline. Stale staging would
      // now describe a different authored snapshot, so discard it, along
      // with any Auto Key gesture captured against that baseline.
      this.activeGesture = null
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

    if (documentChanged || revisionChanged || options.projectReplaced === true) {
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
    this.activeGesture = null
    this.staging.clear()
    if (active) {
      // Auto Key is session-only and starts off on entering Animate.
      this.autoKey = false
    }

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
    this.activeGesture = null
    this.staging.clear()
    this.previewCadence.reset()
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
    this.activeGesture = null
    this.staging.clear()
    this.publish()
  }

  play(): void {
    const clip = this.activeClip()
    if (!this.active || clip === null) {
      return
    }
    this.activeGesture = null
    this.staging.clear()
    if (this.frame >= clip.endFrame) {
      this.frame = 0
    }
    // New playback epoch: cadence/dropped counts measure this run only.
    this.previewCadence.reset()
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

  /** Current session-only playback speed multiplier (M05). */
  getPlaybackSpeed(): number {
    return this.playbackSpeed
  }

  /**
   * Set the session-only playback speed multiplier (M05). Must be finite
   * and positive; it scales elapsed time in `advance` only, leaving the
   * authored clip rate (and measured preview cadence) untouched.
   */
  setPlaybackSpeed(speed: number): void {
    if (!Number.isFinite(speed) || speed <= 0) {
      throw new Error(
        `playback speed must be finite and positive; received ${speed}.`,
      )
    }
    if (speed === this.playbackSpeed) {
      return
    }
    this.playbackSpeed = speed
    this.publish()
  }

  /**
   * Advance playback by elapsed wall-clock seconds at the active clip's
   * authored rate (M01; legacy clips advance at 24 fps). The new frame is
   * derived from the absolute elapsed amount, so a suspension-sized
   * interval (hidden tab) resumes at the correct absolute position —
   * wrapped half-open for loops, terminal hold for play-once — while
   * the cadence tracker separately counts the skipped presentations.
   * An invalid stored clip rate throws via the shared clock validation
   * before any frame or counter moves.
   */
  advance(elapsedSeconds: number): void {
    if (!this.playing || !Number.isFinite(elapsedSeconds) || elapsedSeconds <= 0) {
      return
    }
    const clip = this.activeClip()
    if (clip === null) {
      this.playing = false
      this.publish('advance')
      return
    }

    // M05: the session speed multiplier scales elapsed time only. The
    // cadence tracker still records the real presentation interval, so
    // measured preview cadence stays a wall-clock fact at any speed.
    const result = advancePlaybackFrame({
      frame: this.frame,
      elapsedSeconds: elapsedSeconds * this.playbackSpeed,
      fps: resolveClipFps(clip),
      endFrame: clip.endFrame,
      loop: clip.loop,
    })
    this.previewCadence.record(elapsedSeconds)
    this.advanceCount += 1
    this.frame = result.frame
    this.playing = result.playing
    this.publish('advance')
  }

  /**
   * Read-only timing metadata for the active clip (M01), or null when no
   * clip is active. Preview requests no output rate, so
   * `requestedOutputFps` is null; authored rate, measured preview
   * cadence and dropped presentation counts stay separate fields. A
   * clip with an invalid stored rate throws rather than guessing a rate.
   */
  getTimingMetadata(): ClipTimingMetadata | null {
    const clip = this.activeClip()
    if (clip === null) {
      return null
    }
    const cadence = this.previewCadence.snapshot()
    return clipTimingMetadata(clip, {
      requestedOutputFps: null,
      measuredPreviewFps: cadence.measuredFps,
      droppedPresentationCount: cadence.droppedPresentationCount,
      presentedCount: cadence.presentedCount,
    })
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
    if (this.activeGesture !== null && nodeId !== this.activeGesture.nodeId) {
      // A preview for a different target supersedes the captured gesture:
      // its release must not write a key for the node it started on.
      this.staging.delete(this.activeGesture.nodeId)
      this.activeGesture = null
    }
    // Staging is paused editing: the sampled baseline it replaces must be the
    // same whole frame a manual key would be written at.
    this.playing = false
    this.snapPausedFrame()
    this.staging.set(nodeId, clonePose(pose))
    this.publish()
  }

  /** Stage a validated set of local poses atomically without writing keys. */
  stagePoses(poses: readonly { readonly nodeId: string; readonly pose: LocalPose }[]): void {
    if (!this.active || this.activeClip() === null || poses.length === 0) return
    if (this.document === null || poses.some(({ nodeId }) =>
      !this.document?.parts.some(part => part.id === nodeId) &&
      !this.document?.groups.some(group => group.id === nodeId))) return
    this.activeGesture = null
    this.playing = false
    this.snapPausedFrame()
    for (const { nodeId, pose } of poses) this.staging.set(nodeId, clonePose(pose))
    this.publish()
  }

  clearStaging(): void {
    if (this.staging.size === 0) {
      return
    }
    this.staging.clear()
    this.publish()
  }

  /**
   * Remove staging for only the given nodes (e.g. a prior reusable-pose
   * preview being replaced by a new one), leaving manual drag staging on
   * other nodes untouched.
   */
  clearStagedNodeIds(nodeIds: readonly string[]): void {
    let changed = false
    for (const nodeId of nodeIds) {
      if (this.staging.delete(nodeId)) changed = true
      if (this.activeGesture?.nodeId === nodeId) this.activeGesture = null
    }
    if (changed) this.publish()
  }

  /**
   * Arm or disarm Auto Key for this Animate session. Toggling mid-gesture
   * invalidates the captured gesture (its release writes nothing) but keeps
   * the staged preview, matching the Auto Key off release behaviour.
   */
  setAutoKey(enabled: boolean): void {
    if (this.autoKey === enabled) {
      return
    }
    this.autoKey = enabled
    this.activeGesture = null
    this.publish()
  }

  /**
   * Freeze the context of one viewport transform gesture: active clip,
   * whole frame, target node, committed revision, keying mode and the
   * effective starting pose. Capture happens before the caller clears
   * staging, so a pose staged by an earlier drag is the pose the gizmo
   * actually starts from. Returns null outside an editable Animate pose.
   * Pointer updates keep staging; nothing here touches the document.
   */
  beginAutoKeyGesture(nodeId: string | null): AutoKeyGesture | null {
    if (!this.active || nodeId === null) {
      return null
    }
    const clip = this.activeClip()
    const initialPose = this.poseForNode(nodeId)
    if (clip === null || initialPose === null) {
      return null
    }
    this.gestureCounter += 1
    const gesture: AutoKeyGesture = {
      id: this.gestureCounter,
      clipId: clip.id,
      frame: clamp(Math.round(finiteFrame(this.frame)), 0, clip.endFrame),
      nodeId,
      revision: this.revision,
      autoKey: this.autoKey,
      initialPose: clonePose(initialPose),
    }
    this.activeGesture = gesture
    return gesture
  }

  /**
   * End the captured gesture on release and decide whether it may write one
   * key through the same writer as Add Keyframe. The captured context is
   * rechecked against live state, and the final staged pose is compared
   * with the starting pose by effective orientation. A cancelled,
   * superseded or unchanged gesture commits zero changes; consumed or
   * identity-mismatched releases report `stale` and never disturb a newer
   * gesture's staging.
   */
  endAutoKeyGesture(gestureId: number): AutoKeyGestureEnd {
    if (this.activeGesture === null) {
      return gestureId > 0 ? { status: 'stale' } : { status: 'no-gesture' }
    }
    if (gestureId !== this.activeGesture.id) {
      return { status: 'stale' }
    }
    const gesture = this.activeGesture
    this.activeGesture = null

    if (!gesture.autoKey || !this.autoKey) {
      return { status: 'off' }
    }

    const clip = this.activeClip()
    const node =
      this.document === null
        ? undefined
        : (this.document.parts.find((part) => part.id === gesture.nodeId) ??
          this.document.groups.find((group) => group.id === gesture.nodeId))
    const frame = clamp(Math.round(finiteFrame(this.frame)), 0, clip?.endFrame ?? 0)
    if (
      !this.active ||
      this.playing ||
      clip === null ||
      clip.id !== gesture.clipId ||
      frame !== gesture.frame ||
      this.revision !== gesture.revision ||
      node === undefined
    ) {
      return { status: 'stale' }
    }

    const staged = this.staging.get(gesture.nodeId)
    if (staged === undefined) {
      return { status: 'unchanged' }
    }
    if (localPosesEqual(staged, gesture.initialPose, node.scale)) {
      this.staging.delete(gesture.nodeId)
      this.publish()
      return { status: 'unchanged' }
    }

    this.staging.delete(gesture.nodeId)
    this.publish()
    return {
      status: 'commit',
      clipId: gesture.clipId,
      nodeId: gesture.nodeId,
      frame: gesture.frame,
      pose: clonePose(staged),
    }
  }

  /**
   * Abandon the active gesture and clear its preview, showing the sampled
   * pose again. Returns whether a gesture was active.
   */
  cancelAutoKeyGesture(): boolean {
    return this.dropActiveGesture()
  }

  /**
   * Supersede the active gesture after a context change the workspace does
   * not observe itself (selection, tool, lock, pivot mode). Same effect as
   * cancellation: no key, preview cleared back to the sampled pose.
   */
  invalidateAutoKeyGesture(): boolean {
    return this.dropActiveGesture()
  }

  private dropActiveGesture(): boolean {
    if (this.activeGesture === null) {
      return false
    }
    this.staging.delete(this.activeGesture.nodeId)
    this.activeGesture = null
    this.publish()
    return true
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

  private sampledPoses(): ReadonlyMap<string, LocalPose> {
    if (!this.active) {
      return EMPTY_POSES
    }
    const document = this.document
    const clip = this.activeClip()
    if (document === null || clip === null) {
      return EMPTY_POSES
    }
    // 1.17 (C1): the live preview samples the same composed pipeline as
    // renders/exports — nested instances → base → ordered layers →
    // path constraints — with revision-fenced checkpoint retention, so
    // workspace poses equal the evaluator at every frame. Staging still
    // wins in poseOverrides() below.
    return clipPoseOverrides(document, clip, this.frame, {
      revision: this.revision >= 0 ? String(this.revision) : undefined,
    })
  }

  /**
   * Composed property lane sample at `frame` using the same merged registry
   * and target-existence rules as the live `DocumentScene` light/VFX branch
   * and the shot renderer. Pure; the committed document is never mutated.
   */
  private sampledPropertyOverlay(): SampledPropertyOverlay {
    if (!this.active || this.document === null) {
      return EMPTY_PROPERTY_OVERLAY
    }
    const clip = this.activeClip()
    if (clip === null) {
      return EMPTY_PROPERTY_OVERLAY
    }
    const document = this.document
    const lightIds = new Set(documentTypedLights(document).map((light) => light.id))
    try {
      return clipPropertyOverlay(document, clipForWorkspacePropertySampling(clip), this.frame, {
        registry: WORKSPACE_PROPERTY_REGISTRY,
        targetExists: (targetKind, targetId) =>
          targetKind === 'vfx' ||
          (targetKind === 'light' && lightIds.has(targetId)),
      })
    } catch {
      // A stale lane must never break a playback publish; the committed
      // document's own validation rejects malformed lanes before this point.
      return EMPTY_PROPERTY_OVERLAY
    }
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

  private publish(kind: 'advance' | 'change' = 'change'): void {
    this.publishSequence += 1
    const at = typeof performance !== 'undefined' ? performance.now() : 0
    // Reuse the staged-id array (and its identity) when membership is
    // unchanged, so advance publishes allocate no new structural arrays.
    const stagedNow = [...this.staging.keys()]
    const stagedPrev = this.snapshot.stagedNodeIds
    const stagedNodeIds =
      stagedNow.length === stagedPrev.length &&
      stagedNow.every((id, index) => id === stagedPrev[index])
        ? stagedPrev
        : stagedNow
    const activeClip = this.activeClip()
    const cadence = this.previewCadence.snapshot()
    const propertyOverlay = this.sampledPropertyOverlay()
    const propertyApplication =
      this.document === null
        ? null
        : applyPropertyOverlay(this.document, propertyOverlay)
    // Keep empty value/hidden collections referentially stable across
    // advances; legacy clips publish an empty overlay with the live frame
    // and reuse the committed document by reference.
    const sampledOverlayValues = sampledOverlayValuesFor(propertyOverlay)
    const hiddenNodeIds =
      propertyApplication === null || propertyApplication.hiddenNodeIds.length === 0
        ? EMPTY_HIDDEN_NODE_IDS
        : propertyApplication.hiddenNodeIds
    this.snapshot = {
      active: this.active,
      activeClipId: this.activeClipId,
      frame: this.frame,
      playing: this.playing,
      autoKey: this.autoKey,
      stagedNodeIds,
      poseOverrides: this.poseOverrides(),
      propertyOverlay,
      sampledOverlayValues,
      hiddenNodeIds,
      propertyApplication,
      publishSequence: this.publishSequence,
      advanceCount: this.advanceCount,
      publishKind: kind,
      // Null (not a thrown error) on the publish path: an invalid stored
      // rate must not break every publish; advance()/getTimingMetadata()
      // surface it explicitly instead. Legacy clips resolve to 24.
      authoredFps: activeClip === null ? null : tryResolveClipFps(activeClip),
      measuredPreviewFps: cadence.measuredFps,
      droppedPresentationCount: cadence.droppedPresentationCount,
      presentedCount: cadence.presentedCount,
      playbackSpeed: this.playbackSpeed,
    }
    // F2: structural identity changes on any `change` publish (paused
    // frame/pose edits, clip/active/auto-key/staging, document sync) and on
    // advances that alter a structural field (terminal one-shot stop,
    // missing clip). Pure fractional advances — loop wraps included — keep
    // the previous structural object untouched.
    const prev = this.structuralSnapshot
    const structuralChanged =
      kind === 'change' ||
      prev.active !== this.active ||
      prev.activeClipId !== this.activeClipId ||
      prev.playing !== this.playing ||
      prev.autoKey !== this.autoKey ||
      prev.stagedNodeIds !== stagedNodeIds
    if (structuralChanged) {
      this.structuralSnapshot = {
        active: this.active,
        activeClipId: this.activeClipId,
        frame: this.frame,
        playing: this.playing,
        autoKey: this.autoKey,
        stagedNodeIds,
        poseOverrides: this.snapshot.poseOverrides,
      }
    }
    if (this.diagnosticListener !== null) {
      this.diagnosticListener({
        sequence: this.publishSequence, kind,
        clipId: this.activeClipId, frame: this.frame, playing: this.playing, at,
      })
    }
    for (const listener of [...this.listeners]) {
      listener()
    }
    if (structuralChanged) {
      for (const listener of [...this.structuralListeners]) {
        listener()
      }
    }
  }
}
