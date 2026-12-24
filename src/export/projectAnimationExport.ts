/**
 * Bridge from committed project clips to the seconds-based GLB animation
 * contract.
 *
 * `ProjectDocument.clips` stores authored integer frames and only the poses the
 * user keyed. This module resolves the boundary poses with the shared sampler,
 * converts frames to seconds on each clip's authored rate (24 fps for legacy
 * clips with no `fps`; see `editor/clipClock`) and hands the low-level
 * exporter the `AnimatedClip` shapes it already understands.
 *
 * The bridge is pure and reads only the committed document. It never looks at
 * the animate workspace, a scrubbed playhead or a staged preview pose, so a
 * preview on screen cannot change the exported asset.
 */

import {
  clipDurationSeconds,
  frameToSeconds,
  resolveClipFps,
  type ClipFps,
} from '../editor/clipClock'
import {
  bakeClipAnimationLayers,
  resolveClipTracks,
  restPoseForNode,
  sampleClipPoseWithConstraints,
} from '../editor/animationPose'
import { pathConstraintsForClip } from '../editor/pathConstraints'
import type { ProjectDocument, Vec3 } from '../editor/document'
import type {
  AnimatedClip,
  AnimatedNodeTrack,
  AnimatedPoseKey,
} from './exportGlb'
import { allocateDocumentClipRuntimeNames } from './sharedRigExport'
import type { AnimationClip } from '../editor/animationTypes'

function cloneVec3(value: Vec3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

/**
 * Reject tracks whose seconds collide once written as 32-bit floats. glTF
 * stores key times as Float32, so a pair that differs in double precision can
 * still land on the same value. Collapsing would silently drop authored keys.
 */
function assertStrictFloatTimes(
  clipName: string,
  keys: readonly AnimatedPoseKey[],
): void {
  let previous = Number.NEGATIVE_INFINITY

  for (const key of keys) {
    if (!Number.isFinite(key.time)) {
      throw new Error(
        `Animation clip "${clipName}" has a non-finite key time`,
      )
    }

    const time = Math.fround(key.time)
    if (!(time > previous)) {
      throw new Error(
        `Animation clip "${clipName}" key times collapse after Float32 conversion; move the adjacent frames further apart`,
      )
    }
    previous = time
  }
}

export interface CreateAnimatedClipsOptions {
  /**
   * Restrict conversion to these stored clip ids. Runtime names are still
   * allocated over every nonempty clip in the document before filtering, so
   * a selected clip keeps the name it has in the bundled model export.
   */
  clipIds?: ReadonlySet<string>
}

/**
 * Convert every nonempty committed clip to the exporter's seconds-based shape.
 *
 * Clips with no tracks are omitted. Resolved tracks already include an
 * explicit rest pose at frame zero and a held final pose at the clip end. Node
 * targets stay addressed by document node id; display names never bind.
 */
function clipHasLayerPoseTracks(clip: AnimationClip): boolean {
  return (clip.layers ?? []).some((layer) => (layer.tracks?.length ?? 0) > 0)
}

/** Nodes whose authored keys (incl. nested sources, recursively) set scale. */
function collectScaleNodes(
  document: ProjectDocument,
  clip: AnimationClip,
  into: Set<string>,
  seen: Set<string>,
): void {
  if (seen.has(clip.id)) return
  seen.add(clip.id)
  for (const track of clip.tracks) {
    if (track.keys.some((key) => key.scale !== undefined)) into.add(track.nodeId)
  }
  for (const layer of clip.layers ?? []) {
    for (const track of layer.tracks ?? []) {
      if (track.keys.some((key) => key.scale !== undefined)) into.add(track.nodeId)
    }
  }
  for (const instance of clip.instances ?? []) {
    const source = document.clips.find((candidate) => candidate.id === instance.sourceClipId)
    if (source !== undefined) collectScaleNodes(document, source, into, seen)
  }
}

/**
 * Export tracks for one nested or constrained clip (1.17 C1):
 * the composed output (nested instances → base → layers → path
 * constraints) sampled at every integer frame through
 * `sampleClipPoseWithConstraints`, so GLB playback equals the live
 * evaluator at start/mid/boundary/terminal frames — including
 * instances-only clips the legacy layered bake omitted. Scale ships
 * only for nodes whose authored keys (base/layer/nested sources) set it.
 */
function composedExportTracks(
  document: ProjectDocument,
  clip: AnimationClip,
  authoredFps: ClipFps,
): AnimatedNodeTrack[] {
  const scaleNodes = new Set<string>()
  collectScaleNodes(document, clip, scaleNodes, new Set())
  const samplesByNode = new Map<string, Map<number, { position: Vec3; rotation: { x: number; y: number; z: number; w: number }; scale?: Vec3 }>>()
  for (let frame = 0; frame <= clip.endFrame; frame += 1) {
    const { poses } = sampleClipPoseWithConstraints(document, clip, frame)
    for (const [nodeId, pose] of poses) {
      let byFrame = samplesByNode.get(nodeId)
      if (byFrame === undefined) {
        byFrame = new Map()
        samplesByNode.set(nodeId, byFrame)
      }
      byFrame.set(frame, {
        position: { ...pose.position },
        rotation: { ...pose.rotation },
        ...(pose.scale === undefined ? {} : { scale: { ...pose.scale } }),
      })
    }
  }
  const tracks: AnimatedNodeTrack[] = []
  for (const [nodeId, byFrame] of samplesByNode) {
    const usesScale = scaleNodes.has(nodeId)
    const rest = restPoseForNode(document, nodeId)
    const restScale = rest?.scale ?? { x: 1, y: 1, z: 1 }
    const keys: AnimatedPoseKey[] = []
    let last: { position: Vec3; rotation: { x: number; y: number; z: number; w: number }; scale?: Vec3 } | undefined
    for (let frame = 0; frame <= clip.endFrame; frame += 1) {
      const sampled = byFrame.get(frame) ?? last ?? (rest == null
        ? undefined
        : {
            position: { ...rest.position },
            rotation: { ...rest.rotation },
            ...(rest.scale === undefined ? {} : { scale: { ...rest.scale } }),
          })
      if (sampled === undefined) continue
      last = sampled
      keys.push({
        time: frameToSeconds(frame, authoredFps),
        position: { ...sampled.position },
        rotation: { ...sampled.rotation },
        ...(usesScale ? { scale: cloneVec3(sampled.scale ?? restScale) } : {}),
      })
    }
    if (keys.length === 0) continue
    assertStrictFloatTimes(clip.name, keys)
    tracks.push({ nodeId, keys })
  }
  return tracks
}

/** True when a clip needs composed (nested/constraint) export sampling. */
function clipNeedsComposedExport(
  document: ProjectDocument,
  clip: AnimationClip,
): boolean {
  return (clip.instances?.length ?? 0) > 0
    || pathConstraintsForClip(document.pathConstraints ?? [], clip.id).length > 0
}

/**
 * Export tracks for one layered clip (M06): the composed base + layered
 * output baked at every integer frame through the shared layered sampler,
 * so GLB playback matches workspace/render/GIF sampling exactly, including
 * nodes only a layer keys. Scale ships only when a base or layer key
 * authored scale on that node, preserving legacy bytes otherwise.
 */
function layeredExportTracks(
  document: ProjectDocument,
  clip: AnimationClip,
  authoredFps: ClipFps,
): AnimatedNodeTrack[] {
  const baked = bakeClipAnimationLayers(document, clip, {
    id: clip.id,
    name: clip.name,
  })
  const scaleNodes = new Set<string>()
  for (const track of clip.tracks) {
    if (track.keys.some((key) => key.scale !== undefined)) scaleNodes.add(track.nodeId)
  }
  for (const layer of clip.layers ?? []) {
    for (const track of layer.tracks ?? []) {
      if (track.keys.some((key) => key.scale !== undefined)) scaleNodes.add(track.nodeId)
    }
  }
  return baked.clip.tracks.map((track) => {
    const usesScale = scaleNodes.has(track.nodeId)
    const keys: AnimatedPoseKey[] = track.keys.map((key) => ({
      time: frameToSeconds(key.frame, authoredFps),
      position: { ...key.position },
      rotation: { ...key.rotation },
      ...(usesScale && key.scale !== undefined
        ? { scale: cloneVec3(key.scale) }
        : {}),
    }))
    assertStrictFloatTimes(clip.name, keys)
    return { nodeId: track.nodeId, keys }
  })
}

export function createAnimatedClips(
  document: ProjectDocument,
  options: CreateAnimatedClipsOptions = {},
): AnimatedClip[] {
  const runtimeNames = allocateDocumentClipRuntimeNames(document)
  const clips: AnimatedClip[] = []

  for (const clip of document.clips) {
    // M06: a clip whose only animation lives in layers is still exported.
    // 1.17: instances-only and constraint-only clips are exported too.
    if (
      clip.tracks.length === 0
      && !clipHasLayerPoseTracks(clip)
      && !clipNeedsComposedExport(document, clip)
    ) {
      continue
    }
    if (options.clipIds !== undefined && !options.clipIds.has(clip.id)) {
      continue
    }

    // Authored rate per clip (M01): legacy omission is exactly 24 fps, an
    // invalid stored rate rejects the export instead of shipping key times
    // at a guessed rate.
    const authoredFps = resolveClipFps(clip)
    const name = runtimeNames.get(clip.id) ?? clip.name
    if (clipNeedsComposedExport(document, clip)) {
      const tracks = composedExportTracks(document, clip, authoredFps)
      if (tracks.length > 0) {
        clips.push({ name, tracks })
      }
      continue
    }
    if ((clip.layers?.length ?? 0) > 0) {
      const tracks = layeredExportTracks(document, clip, authoredFps)
      if (tracks.length > 0) {
        clips.push({ name, tracks })
      }
      continue
    }
    const resolved = resolveClipTracks(document, clip)
    const authoredTracks = new Map(
      clip.tracks.map((track) => [track.nodeId, track] as const),
    )
    const tracks: AnimatedNodeTrack[] = resolved.map((track) => {
      // A track only owns a scale channel when at least one authored key set
      // scale explicitly. Clips authored before scale was animatable stay
      // position/rotation only, so their GLB bytes remain unchanged.
      const authored = authoredTracks.get(track.nodeId)
      const usesScale =
        authored?.keys.some((key) => key.scale !== undefined) ?? false
      const restScale =
        restPoseForNode(document, track.nodeId)?.scale ?? {
          x: 1,
          y: 1,
          z: 1,
        }

      const keys: AnimatedPoseKey[] = track.keys.map((key) => ({
        time: frameToSeconds(key.frame, authoredFps),
        position: { ...key.position },
        rotation: { ...key.rotation },
        ...(usesScale
          ? { scale: cloneVec3(key.scale ?? restScale) }
          : {}),
      }))
      assertStrictFloatTimes(clip.name, keys)
      return { nodeId: track.nodeId, keys }
    })

    clips.push({ name, tracks })
  }

  return clips
}

/**
 * Read-only per-clip timing metadata for the export bridge (M01). Unlike
 * {@link createAnimatedClips} this reports every clip in document order
 * (empty-track clips included, honoring `clipIds` when supplied) and does
 * not allocate runtime names. `authoredFps` is the clip's validated rate
 * (legacy omission resolves to 24 and throws when invalid);
 * `keyTimeFloat32MaxErrorSeconds` reports the worst |fround(t) - t| over
 * the clip's resolved key times, i.e. the glTF Float32 timestamp
 * quantization actually shipped for this clip (null for an empty clip).
 * This is metadata only: it never changes the exported `AnimatedClip`s.
 */
export interface ProjectClipExportTiming {
  readonly clipId: string
  readonly name: string
  readonly authoredFps: ClipFps
  readonly endFrame: number
  readonly durationSeconds: number
  readonly loop: boolean
  readonly keyTimeFloat32MaxErrorSeconds: number | null
}

export function projectClipTimingMetadata(
  document: ProjectDocument,
  options: CreateAnimatedClipsOptions = {},
): ProjectClipExportTiming[] {
  const timings: ProjectClipExportTiming[] = []
  for (const clip of document.clips) {
    if (options.clipIds !== undefined && !options.clipIds.has(clip.id)) {
      continue
    }
    const authoredFps = resolveClipFps(clip)
    let maxFloat32Error: number | null = null
    const recordTime = (time: number): void => {
      const error = Math.abs(Math.fround(time) - time)
      maxFloat32Error =
        maxFloat32Error === null ? error : Math.max(maxFloat32Error, error)
    }
    if (clipNeedsComposedExport(document, clip)) {
      // Timing reflects the composed key times actually shipped.
      for (const track of composedExportTracks(document, clip, authoredFps)) {
        for (const key of track.keys) recordTime(key.time)
      }
    } else if ((clip.layers?.length ?? 0) > 0) {
      // Timing reflects the baked layered key times actually shipped.
      for (const track of layeredExportTracks(document, clip, authoredFps)) {
        for (const key of track.keys) recordTime(key.time)
      }
    } else if (clip.tracks.length > 0) {
      const resolved = resolveClipTracks(document, clip)
      for (const track of resolved) {
        for (const key of track.keys) {
          recordTime(frameToSeconds(key.frame, authoredFps))
        }
      }
    }
    timings.push({
      clipId: clip.id,
      name: clip.name,
      authoredFps,
      endFrame: clip.endFrame,
      durationSeconds: clipDurationSeconds(clip),
      loop: clip.loop,
      keyTimeFloat32MaxErrorSeconds: maxFloat32Error,
    })
  }
  return timings
}
