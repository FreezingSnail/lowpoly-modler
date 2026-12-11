/**
 * Bridge from committed project clips to the seconds-based GLB animation
 * contract.
 *
 * `ProjectDocument.clips` stores authored integer frames and only the poses the
 * user keyed. This module resolves the boundary poses with the shared sampler,
 * converts frames to seconds on the 24 fps time base and hands the low-level
 * exporter the `AnimatedClip` shapes it already understands.
 *
 * The bridge is pure and reads only the committed document. It never looks at
 * the animate workspace, a scrubbed playhead or a staged preview pose, so a
 * preview on screen cannot change the exported asset.
 */

import { ANIMATION_FPS } from '../editor/animationTypes'
import { resolveClipTracks, restPoseForNode } from '../editor/animationPose'
import type { ProjectDocument, Vec3 } from '../editor/document'
import type {
  AnimatedClip,
  AnimatedNodeTrack,
  AnimatedPoseKey,
} from './exportGlb'
import { allocateDocumentClipRuntimeNames } from './sharedRigExport'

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
export function createAnimatedClips(
  document: ProjectDocument,
  options: CreateAnimatedClipsOptions = {},
): AnimatedClip[] {
  const runtimeNames = allocateDocumentClipRuntimeNames(document)
  const clips: AnimatedClip[] = []

  for (const clip of document.clips) {
    if (clip.tracks.length === 0) {
      continue
    }
    if (options.clipIds !== undefined && !options.clipIds.has(clip.id)) {
      continue
    }

    const resolved = resolveClipTracks(document, clip)
    const name = runtimeNames.get(clip.id) ?? clip.name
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
        time: key.frame / ANIMATION_FPS,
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
