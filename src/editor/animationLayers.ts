/**
 * Ordered clip-local animation layers and scalar curve editing (M06).
 *
 * A clip's base tracks are sampled first, then the clip's `layers` compose
 * in document order over that base (the shared evaluation order in the
 * cinematics motion plan: nested time, then base + layered transforms and
 * scalars, then constraints). `override` blends toward the layer sample
 * (lerp / shortest-path slerp); `additive` applies the layer's delta
 * against an explicit reference pose (or the registry rest value for
 * property lanes): local translation deltas, post-multiplied weighted
 * quaternion deltas (`current * slerp(identity, ref^-1 * layer, w)`), and
 * positive per-axis scale ratios (`current * (layer/ref)^w`). Singular
 * (non-positive) reference scales and non-positive layer scales are
 * rejected because they cannot define a ratio.
 *
 * Continuous channels (pose nodes, scalar/RGB lanes) may be written by
 * successive layers, composing strictly in document order — rotation
 * composition is noncommutative, so order is part of the authored meaning
 * and is pinned by tests. Ownership is exclusive where blending has no
 * defined meaning: one layer may not write a channel twice, and a stepped
 * (boolean / enum) channel may be owned by at most one layer. Stepped
 * lanes are never blended: the owning override layer takes stepped
 * ownership (weight 0 keeps the current value, any positive weight takes
 * the layer's stepped value) and additive composition on a stepped lane
 * is rejected outright.
 *
 * `muted` is persisted on the layer record; solo is session-only preview
 * state passed in {@link AnimationLayerEvaluationOptions.soloLayerIds} and
 * never written into the clip. Everything here is pure: sampling never
 * mutates the document or the clip, and repeated seeks are deterministic.
 *
 * Scalar curve keys ({@link ScalarCurveKeyInput}) support linear, eased
 * (legacy smoothstep), hold and cubic Bézier handles in frame/value space.
 * Handles must stay monotone in time between their neighbouring keys; a
 * non-monotone handle falls back to linear interpolation with a named
 * warning instead of silently changing shape, as does evaluating a cubic
 * segment through the legacy linear-only path.
 *
 * Time remapping registers through the exported
 * {@link animationLayerTimeOwner} built-in remapper (see
 * {@link createAnimationLayerTimeRegistry}). Baking samples the composed output into a new layer-free clip
 * and reports residuals against the composed evaluation.
 */

import type {
  AnimationClip,
  AnimationLayer,
  AnimationLayerKeyEasing,
  AnimationLayerPoseTrack,
  AnimationLayerPropertyKey,
  AnimationLayerPropertyTrack,
  AnimationLayerReferencePose,
  PoseKey,
  PropertyLaneKey,
  PropertyLaneValue,
} from './animationTypes'
import type {
  GroupRecord,
  PartRecord,
  ProjectDocument,
  Quaternion,
  Vec3,
} from './document'
import type { LocalPose } from './animationPose'
import {
  PROPERTY_LANE_REGISTRY,
  clonePropertyValue,
  linearChannelToSrgb,
  propertyDescriptorFor,
  propertyTrackIdentity,
  resolvePropertyTracks,
  restPropertyValue,
  samplePropertyLaneValue,
  samplePropertyTracks,
  srgbChannelToLinear,
  type PropertyDescriptor,
  type PropertyRegistry,
  type ResolvedPropertyTrack,
  type SampledPropertyOverlay,
} from './propertyLanes'
import {
  ANIMATION_LAYER_TIME_OWNER,
  TIME_OWNER_REGISTRY,
  createTimeOwnerRegistry,
  type TimeOwnerRemapper,
} from './timeRemap'

/** Maximum layers one clip may carry (authoring budget, validation-enforced). */
export const MAX_ANIMATION_LAYERS_PER_CLIP = 64

/** Default key budget for {@link bakeComposedAnimationLayers}. */
export const MAX_BAKED_LAYER_KEYS = 16384

/** Session-only solo selection and registry overrides for layer evaluation. */
export interface AnimationLayerEvaluationOptions {
  /**
   * Session-only solo layer ids: when non-empty, only these layers evaluate
   * (muted layers stay muted). Never persisted on the clip.
   */
  readonly soloLayerIds?: readonly string[]
  /** Property registry for layer lane descriptors (defaults to built-ins). */
  readonly registry?: PropertyRegistry
  /** Existence check for extension property target kinds. */
  readonly targetExists?: (
    targetKind: AnimationLayerPropertyTrack['targetKind'],
    targetId: string,
  ) => boolean
}

/** Named diagnostic produced by curve evaluation instead of silent fallback. */
export interface ScalarCurveWarning {
  readonly code:
    | 'cubic-to-linear-fallback'
    | 'hold-to-linear-fallback'
    | 'handle-monotone-fallback'
  readonly message: string
  readonly layerId?: string
  readonly property?: string
  readonly frame?: number
  readonly segmentIndex?: number
}

/** One scalar curve key (the numeric subset of a layer property key). */
export interface ScalarCurveKeyInput {
  readonly frame: number
  readonly value: number
  readonly easing?: AnimationLayerKeyEasing
  readonly inHandle?: { readonly frame: number; readonly value: number }
  readonly outHandle?: { readonly frame: number; readonly value: number }
}

/** Inclusive scalar value domain a curve is constrained to. */
export interface ScalarCurveDomain {
  readonly min?: number
  readonly max?: number
}

/** Reusable scalar curve presets (see {@link applyScalarCurvePreset}). */
export type ScalarCurvePreset =
  | 'linear'
  | 'hold'
  | 'ease-in'
  | 'ease-out'
  | 'smooth'

/** Display-space curve point (UI-data parity for scalar curves). */
export interface ScalarCurveDisplayPoint {
  readonly frame: number
  /** Value normalized into the domain span, clamped to [0, 1]. */
  readonly value01: number
  readonly easing?: AnimationLayerKeyEasing
}

// ---------------------------------------------------------------------------
// Small quaternion / vector helpers (self-contained; pose sampling mirrors
// animationPose's shortest-path rules).
// ---------------------------------------------------------------------------

function cloneVec3(value: Vec3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function normalizeQuaternion(rotation: Quaternion): Quaternion {
  const { x, y, z, w } = rotation
  if (![x, y, z, w].every(Number.isFinite)) {
    throw new Error('Cannot normalize a non-finite quaternion')
  }
  const length = Math.hypot(x, y, z, w)
  if (!(length > 0)) {
    throw new Error('Cannot normalize a zero-length quaternion')
  }
  return { x: x / length, y: y / length, z: z / length, w: w / length }
}

function dot(left: Quaternion, right: Quaternion): number {
  return left.x * right.x + left.y * right.y + left.z * right.z + left.w * right.w
}

function negate(rotation: Quaternion): Quaternion {
  return { x: -rotation.x, y: -rotation.y, z: -rotation.z, w: -rotation.w }
}

function multiplyQuaternions(left: Quaternion, right: Quaternion): Quaternion {
  return normalizeQuaternion({
    x: left.w * right.x + left.x * right.w + left.y * right.z - left.z * right.y,
    y: left.w * right.y - left.x * right.z + left.y * right.w + left.z * right.x,
    z: left.w * right.z + left.x * right.y - left.y * right.x + left.z * right.w,
    w: left.w * right.w - left.x * right.x - left.y * right.y - left.z * right.z,
  })
}

function inverseQuaternion(rotation: Quaternion): Quaternion {
  const q = normalizeQuaternion(rotation)
  return { x: -q.x, y: -q.y, z: -q.z, w: q.w }
}

function slerp(left: Quaternion, right: Quaternion, blend: number): Quaternion {
  let rightOnPath = right
  let cosine = dot(left, right)
  if (cosine < 0) {
    rightOnPath = negate(right)
    cosine = -cosine
  }
  const clamped = Math.min(Math.max(cosine, -1), 1)
  if (clamped > 0.9995) {
    return normalizeQuaternion({
      x: left.x + (rightOnPath.x - left.x) * blend,
      y: left.y + (rightOnPath.y - left.y) * blend,
      z: left.z + (rightOnPath.z - left.z) * blend,
      w: left.w + (rightOnPath.w - left.w) * blend,
    })
  }
  const theta = Math.acos(clamped)
  const sinTheta = Math.sin(theta)
  const leftWeight = Math.sin((1 - blend) * theta) / sinTheta
  const rightWeight = Math.sin(blend * theta) / sinTheta
  return normalizeQuaternion({
    x: left.x * leftWeight + rightOnPath.x * rightWeight,
    y: left.y * leftWeight + rightOnPath.y * rightWeight,
    z: left.z * leftWeight + rightOnPath.z * rightWeight,
    w: left.w * leftWeight + rightOnPath.w * rightWeight,
  })
}

function lerp(left: number, right: number, blend: number): number {
  return left + (right - left) * blend
}

function lerpVec3(left: Vec3, right: Vec3, blend: number): Vec3 {
  return {
    x: lerp(left.x, right.x, blend),
    y: lerp(left.y, right.y, blend),
    z: lerp(left.z, right.z, blend),
  }
}

function clonePose(pose: LocalPose): LocalPose {
  return {
    position: cloneVec3(pose.position),
    rotation: { ...pose.rotation },
    ...(pose.scale === undefined ? {} : { scale: cloneVec3(pose.scale) }),
  }
}

const IDENTITY_QUATERNION: Quaternion = { x: 0, y: 0, z: 0, w: 1 }
const UNIT_SCALE: Vec3 = { x: 1, y: 1, z: 1 }

function assertWeight(weight: number, layerId: string): void {
  if (!Number.isFinite(weight) || weight < 0 || weight > 1) {
    throw new Error(
      `Animation layer "${layerId}" weight must be a finite number in [0, 1]; received ${weight}`,
    )
  }
}

function assertPositiveScale(scale: Vec3, label: string): void {
  for (const axis of ['x', 'y', 'z'] as const) {
    if (!Number.isFinite(scale[axis]) || !(scale[axis] > 0)) {
      throw new Error(
        `${label} must be positive on every axis to define a scale ratio; received ${axis}=${scale[axis]}`,
      )
    }
  }
}

// ---------------------------------------------------------------------------
// Records: clone, channel ownership, effective (mute/solo) selection.
// ---------------------------------------------------------------------------

/** Deep-copy one layer without sharing keys, handles or reference poses. */
export function cloneAnimationLayer(layer: AnimationLayer): AnimationLayer {
  return {
    id: layer.id,
    name: layer.name,
    mode: layer.mode,
    weight: layer.weight,
    ...(layer.muted === true ? { muted: true } : {}),
    ...(layer.tracks === undefined
      ? {}
      : {
          tracks: layer.tracks.map((track) => ({
            nodeId: track.nodeId,
            keys: track.keys.map((key) => ({
              frame: key.frame,
              position: cloneVec3(key.position),
              rotation: { ...key.rotation },
              ...(key.scale === undefined ? {} : { scale: cloneVec3(key.scale) }),
            })),
            ...(track.referencePose === undefined
              ? {}
              : {
                  referencePose: {
                    position: cloneVec3(track.referencePose.position),
                    rotation: { ...track.referencePose.rotation },
                    ...(track.referencePose.scale === undefined
                      ? {}
                      : { scale: cloneVec3(track.referencePose.scale) }),
                  },
                }),
          })),
        }),
    ...(layer.propertyTracks === undefined
      ? {}
      : {
          propertyTracks: layer.propertyTracks.map((track) => ({
            targetKind: track.targetKind,
            targetId: track.targetId,
            property: track.property,
            keys: track.keys.map((key) => ({
              frame: key.frame,
              value: clonePropertyValue(key.value),
              ...(key.easing === undefined ? {} : { easing: key.easing }),
              ...(key.inHandle === undefined ? {} : { inHandle: { ...key.inHandle } }),
              ...(key.outHandle === undefined ? {} : { outHandle: { ...key.outHandle } }),
            })),
          })),
        }),
  }
}

/** Deep-copy a layer list. */
export function cloneAnimationLayers(
  layers: readonly AnimationLayer[],
): AnimationLayer[] {
  return layers.map(cloneAnimationLayer)
}

/** Channel identities one layer writes: `pose:<nodeId>` / `property:<...>:<...>`. */
export function animationLayerChannels(layer: AnimationLayer): string[] {
  const channels: string[] = []
  for (const track of layer.tracks ?? []) channels.push(`pose:${track.nodeId}`)
  for (const track of layer.propertyTracks ?? []) {
    channels.push(
      `property:${propertyTrackIdentity(track)}`,
    )
  }
  return channels
}

/**
 * Problems with a layer list's ownership: duplicate layer ids, a layer
 * writing one channel twice, two layers owning one stepped channel
 * (exclusive stepped ownership — stepped values cannot be stacked or
 * blended), or weights outside [0, 1]. Continuous channels may be written
 * by successive layers because document-order composition defines the
 * result; the base tracks are never counted as owners.
 */
export function animationLayerOwnershipProblems(
  layers: readonly AnimationLayer[],
  registry: PropertyRegistry = PROPERTY_LANE_REGISTRY,
): string[] {
  const problems: string[] = []
  const seenIds = new Set<string>()
  const steppedOwnerByChannel = new Map<string, string>()
  for (const layer of layers) {
    if (typeof layer.id !== 'string' || layer.id.trim().length === 0) {
      problems.push('animation layer needs a non-empty id')
      continue
    }
    if (seenIds.has(layer.id)) {
      problems.push(`duplicate animation layer id "${layer.id}"`)
    }
    seenIds.add(layer.id)
    if (!Number.isFinite(layer.weight) || layer.weight < 0 || layer.weight > 1) {
      problems.push(
        `animation layer "${layer.id}" weight must be in [0, 1]; received ${layer.weight}`,
      )
    }
    const ownChannels = new Set<string>()
    for (const channel of animationLayerChannels(layer)) {
      if (ownChannels.has(channel)) {
        problems.push(
          `animation layer "${layer.id}" writes channel "${channel}" more than once`,
        )
      }
      ownChannels.add(channel)
    }
    for (const track of layer.propertyTracks ?? []) {
      const descriptor = propertyDescriptorFor(
        track.targetKind,
        track.property,
        registry,
      )
      if (descriptor?.interpolation !== 'stepped') continue
      const channel = `property:${propertyTrackIdentity(track)}`
      const owner = steppedOwnerByChannel.get(channel)
      if (owner !== undefined && owner !== layer.id) {
        problems.push(
          `animation layers "${owner}" and "${layer.id}" both own stepped channel "${channel}"; stepped ownership is exclusive because discrete values cannot be blended or stacked`,
        )
      } else {
        steppedOwnerByChannel.set(channel, layer.id)
      }
    }
  }
  return problems
}

/**
 * Layers that evaluate for a preview: document order, muted layers
 * excluded, and a non-empty session solo set restricts to those layers
 * (muted layers inside the solo set stay muted; solo never unmutes and is
 * never persisted).
 */
export function effectiveAnimationLayers(
  clip: AnimationClip,
  options: AnimationLayerEvaluationOptions = {},
): AnimationLayer[] {
  const solo =
    options.soloLayerIds !== undefined && options.soloLayerIds.length > 0
      ? new Set(options.soloLayerIds)
      : null
  return (clip.layers ?? []).filter(
    (layer) =>
      layer.muted !== true && (solo === null || solo.has(layer.id)),
  )
}

function assertLayerOwnership(
  clip: AnimationClip,
  options: AnimationLayerEvaluationOptions = {},
): void {
  const problems = animationLayerOwnershipProblems(
    clip.layers ?? [],
    options.registry,
  )
  if (problems.length > 0) {
    throw new Error(`Invalid animation layers on clip "${clip.id}": ${problems.join('; ')}`)
  }
}

// ---------------------------------------------------------------------------
// Pose composition.
// ---------------------------------------------------------------------------

/**
 * Override composition: position/scale lerp and shortest-path slerp toward
 * the layer pose by `weight`. Endpoints are exact (0 returns the current
 * pose, 1 returns the layer pose) and an omitted layer scale leaves the
 * scale channel untouched.
 */
export function composeOverridePose(
  current: LocalPose,
  layerPose: LocalPose,
  weight: number,
  layerId = 'layer',
): LocalPose {
  assertWeight(weight, layerId)
  if (weight === 0) return clonePose(current)
  const base = clonePose(current)
  if (weight === 1) {
    // Exact takeover: clone the layer pose as supplied (prepared layer
    // samples are already normalized by the track resolver).
    return {
      position: cloneVec3(layerPose.position),
      rotation: { ...layerPose.rotation },
      ...(layerPose.scale === undefined && base.scale === undefined
        ? {}
        : {
            scale: cloneVec3(
              layerPose.scale ?? base.scale ?? UNIT_SCALE,
            ),
          }),
    }
  }
  return {
    position: lerpVec3(base.position, layerPose.position, weight),
    rotation: slerp(
      normalizeQuaternion(base.rotation),
      normalizeQuaternion(layerPose.rotation),
      weight,
    ),
    ...(layerPose.scale === undefined && base.scale === undefined
      ? {}
      : {
          scale: lerpVec3(
            base.scale ?? layerPose.scale ?? UNIT_SCALE,
            layerPose.scale ?? base.scale ?? UNIT_SCALE,
            weight,
          ),
        }),
  }
}

/**
 * Additive composition against an explicit reference pose:
 * position `current + w * (layer - ref)`, rotation
 * `current * slerp(identity, ref^-1 * layer, w)` (post-multiplied weighted
 * delta), scale `current * (layer/ref)^w` per axis. Reference and layer
 * scales must be positive on every axis (singular references are rejected).
 * An omitted layer scale is a unit ratio; an omitted reference scale is 1.
 */
export function composeAdditivePose(
  current: LocalPose,
  layerPose: LocalPose,
  referencePose: LocalPose,
  weight: number,
  layerId = 'layer',
): LocalPose {
  assertWeight(weight, layerId)
  // Weight 0 is an exact no-op before any reference/scale validation: a
  // muted-out layer must never fail composition over a singular reference.
  if (weight === 0) return clonePose(current)
  const referenceScale = referencePose.scale ?? UNIT_SCALE
  assertPositiveScale(referenceScale, `Animation layer "${layerId}" reference scale`)
  const layerScale = layerPose.scale ?? referenceScale
  assertPositiveScale(layerScale, `Animation layer "${layerId}" scale`)

  const deltaRotation = multiplyQuaternions(
    inverseQuaternion(referencePose.rotation),
    layerPose.rotation,
  )
  const weightedDelta =
    weight === 1
      ? deltaRotation
      : slerp(IDENTITY_QUATERNION, deltaRotation, weight)
  const rotation = multiplyQuaternions(current.rotation, weightedDelta)

  const currentScale = current.scale ?? UNIT_SCALE
  const scale: Vec3 = {
    x: currentScale.x * Math.pow(layerScale.x / referenceScale.x, weight),
    y: currentScale.y * Math.pow(layerScale.y / referenceScale.y, weight),
    z: currentScale.z * Math.pow(layerScale.z / referenceScale.z, weight),
  }
  return {
    position: {
      x: current.position.x + weight * (layerPose.position.x - referencePose.position.x),
      y: current.position.y + weight * (layerPose.position.y - referencePose.position.y),
      z: current.position.z + weight * (layerPose.position.z - referencePose.position.z),
    },
    rotation,
    scale,
  }
}

function findNode(
  document: ProjectDocument,
  nodeId: string,
): PartRecord | GroupRecord | undefined {
  return (
    document.parts.find((part) => part.id === nodeId) ??
    document.groups.find((group) => group.id === nodeId)
  )
}

function restPoseForNode(
  document: ProjectDocument,
  nodeId: string,
): LocalPose | null {
  const node = findNode(document, nodeId)
  if (node === undefined) return null
  return {
    position: cloneVec3(node.position),
    rotation: normalizeQuaternion(node.rotation),
    scale: cloneVec3(node.scale),
  }
}

function referenceToPose(reference: AnimationLayerReferencePose): LocalPose {
  return {
    position: cloneVec3(reference.position),
    rotation: normalizeQuaternion(reference.rotation),
    ...(reference.scale === undefined ? {} : { scale: cloneVec3(reference.scale) }),
  }
}

/**
 * Resolve one layer pose track like a base track: boundary pose is the
 * explicit reference (additive) or the node rest pose, keys are normalized
 * with scale filled from that boundary, frame zero/end are materialised,
 * and rotations share a shortest-path sign chain.
 */
function prepareLayerPoseKeys(
  document: ProjectDocument,
  clip: AnimationClip,
  layer: AnimationLayer,
  track: AnimationLayerPoseTrack,
): PoseKey[] {
  const rest = restPoseForNode(document, track.nodeId)
  if (rest === null) {
    throw new Error(
      `Cannot resolve animation layer "${layer.id}" track for unknown node "${track.nodeId}"`,
    )
  }
  if (track.referencePose !== undefined && layer.mode === 'override') {
    throw new Error(
      `Animation layer "${layer.id}" is override but its track for node "${track.nodeId}" carries a referencePose; references only apply to additive layers`,
    )
  }
  const boundary: LocalPose =
    track.referencePose !== undefined ? referenceToPose(track.referencePose) : rest
  const boundaryScale = boundary.scale ?? rest.scale ?? UNIT_SCALE
  if (track.keys.length === 0) {
    throw new Error(
      `Cannot resolve empty animation layer "${layer.id}" track for node "${track.nodeId}"`,
    )
  }
  const keys: PoseKey[] = track.keys.map((key) => {
    if (
      !Number.isSafeInteger(key.frame) ||
      key.frame < 0 ||
      key.frame > clip.endFrame
    ) {
      throw new Error(
        `Animation layer "${layer.id}" key frame ${key.frame} for node "${track.nodeId}" is outside 0-${clip.endFrame}`,
      )
    }
    return {
      frame: key.frame,
      position: cloneVec3(key.position),
      rotation: normalizeQuaternion(key.rotation),
      scale: cloneVec3(key.scale ?? boundaryScale),
    }
  })
  keys.sort((left, right) => left.frame - right.frame)
  for (let index = 1; index < keys.length; index += 1) {
    if (keys[index].frame === keys[index - 1].frame) {
      throw new Error(
        `Animation layer "${layer.id}" track for node "${track.nodeId}" repeats frame ${keys[index].frame}`,
      )
    }
  }
  const asKey = (frame: number, pose: LocalPose): PoseKey => ({
    frame,
    position: cloneVec3(pose.position),
    rotation: normalizeQuaternion(pose.rotation),
    scale: cloneVec3(pose.scale ?? boundaryScale),
  })
  if (keys[0].frame > 0) keys.unshift(asKey(0, boundary))
  const last = keys[keys.length - 1]
  if (last.frame < clip.endFrame) {
    keys.push({
      frame: clip.endFrame,
      position: cloneVec3(last.position),
      rotation: { ...last.rotation },
      scale: cloneVec3(last.scale ?? boundaryScale),
    })
  }
  // Shortest-path sign chain, mirroring resolveClipTracks.
  let previous: Quaternion | null = null
  return keys.map((key) => {
    const rotation =
      previous !== null && dot(previous, key.rotation) < 0
        ? negate(key.rotation)
        : key.rotation
    previous = rotation
    return { ...key, rotation }
  })
}

/**
 * Sample prepared pose keys (sorted, boundary-materialised) at a frame.
 * Frames outside the keyed range clamp to the boundary poses.
 */
export function sampleResolvedPoseKeys(
  keys: readonly PoseKey[],
  frame: number,
): LocalPose {
  if (!Number.isFinite(frame)) {
    throw new Error('Pose sample frame must be a finite number')
  }
  if (keys.length === 0) {
    throw new Error('Cannot sample empty pose keys')
  }
  const sampleKey = (key: PoseKey): LocalPose => ({
    position: cloneVec3(key.position),
    rotation: { ...key.rotation },
    ...(key.scale === undefined ? {} : { scale: cloneVec3(key.scale) }),
  })
  const first = keys[0]
  const last = keys[keys.length - 1]
  if (frame <= first.frame) return sampleKey(first)
  if (frame >= last.frame) return sampleKey(last)
  let low = 0
  let high = keys.length - 1
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2)
    if (keys[middle].frame <= frame) low = middle
    else high = middle
  }
  const lower = keys[low]
  const upper = keys[high]
  const span = upper.frame - lower.frame
  const blend = span === 0 ? 0 : (frame - lower.frame) / span
  return {
    position: lerpVec3(lower.position, upper.position, blend),
    rotation: slerp(lower.rotation, upper.rotation, blend),
    scale: lerpVec3(
      lower.scale ?? UNIT_SCALE,
      upper.scale ?? UNIT_SCALE,
      blend,
    ),
  }
}

/** Result of applying the pose stages of a clip's layers at one frame. */
export interface AppliedLayerPoses {
  readonly poses: ReadonlyMap<string, LocalPose>
  readonly warnings: readonly ScalarCurveWarning[]
  readonly appliedLayerIds: readonly string[]
}

/**
 * Compose a clip's pose layers (document order) over `basePoses` at
 * `frame`. Pure: the base map and clip are never mutated. With no layers
 * the result is a clone of the base map (legacy callers see identical
 * values). Overlapping exclusive writers throw rather than composing.
 */
export function applyAnimationLayersToPoses(
  document: ProjectDocument,
  clip: AnimationClip,
  frame: number,
  basePoses: ReadonlyMap<string, LocalPose>,
  options: AnimationLayerEvaluationOptions = {},
): AppliedLayerPoses {
  const poses = new Map<string, LocalPose>()
  for (const [nodeId, pose] of basePoses) poses.set(nodeId, clonePose(pose))
  if ((clip.layers?.length ?? 0) === 0) {
    return { poses, warnings: [], appliedLayerIds: [] }
  }
  assertLayerOwnership(clip, options)
  const appliedLayerIds: string[] = []
  for (const layer of effectiveAnimationLayers(clip, options)) {
    assertWeight(layer.weight, layer.id)
    appliedLayerIds.push(layer.id)
    for (const track of layer.tracks ?? []) {
      const prepared = prepareLayerPoseKeys(document, clip, layer, track)
      const layerPose = sampleResolvedPoseKeys(prepared, frame)
      const current = poses.get(track.nodeId) ?? restPoseForNode(document, track.nodeId)
      if (current === null) {
        throw new Error(
          `Cannot compose animation layer "${layer.id}" for unknown node "${track.nodeId}"`,
        )
      }
      if (layer.mode === 'override') {
        poses.set(track.nodeId, composeOverridePose(current, layerPose, layer.weight, layer.id))
      } else {
        const reference =
          track.referencePose !== undefined
            ? referenceToPose(track.referencePose)
            : restPoseForNode(document, track.nodeId)
        if (reference === null) {
          throw new Error(
            `Cannot compose additive animation layer "${layer.id}" for unknown node "${track.nodeId}"`,
          )
        }
        poses.set(
          track.nodeId,
          composeAdditivePose(current, layerPose, reference, layer.weight, layer.id),
        )
      }
    }
  }
  return { poses, warnings: [], appliedLayerIds }
}

// ---------------------------------------------------------------------------
// Scalar curves: evaluation, warnings, presets and handle editing.
// ---------------------------------------------------------------------------

function clampDomainValue(
  value: number,
  domain: ScalarCurveDomain | undefined,
): number {
  let clamped = value
  if (domain?.min !== undefined) clamped = Math.max(clamped, domain.min)
  if (domain?.max !== undefined) clamped = Math.min(clamped, domain.max)
  return clamped
}

function cloneScalarKey(key: ScalarCurveKeyInput): ScalarCurveKeyInput {
  return {
    frame: key.frame,
    value: key.value,
    ...(key.easing === undefined ? {} : { easing: key.easing }),
    ...(key.inHandle === undefined ? {} : { inHandle: { ...key.inHandle } }),
    ...(key.outHandle === undefined ? {} : { outHandle: { ...key.outHandle } }),
  }
}

function sortedScalarKeys(
  keys: readonly ScalarCurveKeyInput[],
): ScalarCurveKeyInput[] {
  if (keys.length === 0) {
    throw new Error('Cannot sample an empty scalar curve')
  }
  const cloned = keys.map((key) => {
    if (!Number.isFinite(key.frame) || !Number.isFinite(key.value)) {
      throw new Error(
        `Scalar curve keys must have finite frame/value; received frame ${key.frame}, value ${key.value}`,
      )
    }
    if (
      key.inHandle !== undefined &&
      (!Number.isFinite(key.inHandle.frame) || !Number.isFinite(key.inHandle.value))
    ) {
      throw new Error('Scalar curve in-handle must have finite frame/value')
    }
    if (
      key.outHandle !== undefined &&
      (!Number.isFinite(key.outHandle.frame) || !Number.isFinite(key.outHandle.value))
    ) {
      throw new Error('Scalar curve out-handle must have finite frame/value')
    }
    return cloneScalarKey(key)
  })
  cloned.sort((left, right) => left.frame - right.frame)
  for (let index = 1; index < cloned.length; index += 1) {
    if (cloned[index].frame === cloned[index - 1].frame) {
      throw new Error(`Scalar curve repeats frame ${cloned[index].frame}`)
    }
  }
  return cloned
}

function handleIsMonotone(
  handle: { readonly frame: number } | undefined,
  lowFrame: number,
  highFrame: number,
): boolean {
  return handle === undefined || (handle.frame > lowFrame && handle.frame < highFrame)
}

/** Cubic Bézier segment value at `frame`, solving time by bisection. */
function cubicSegmentValue(
  lower: ScalarCurveKeyInput,
  upper: ScalarCurveKeyInput,
  frame: number,
  warnings: ScalarCurveWarning[],
  context: { readonly layerId?: string; readonly property?: string; readonly segmentIndex: number },
): number {
  const outMonotone = handleIsMonotone(lower.outHandle, lower.frame, upper.frame)
  const inMonotone = handleIsMonotone(upper.inHandle, lower.frame, upper.frame)
  if (!outMonotone || !inMonotone) {
    warnings.push({
      code: 'handle-monotone-fallback',
      message: `Cubic segment ${context.segmentIndex} (${context.property ?? 'scalar'} ${lower.frame}->${upper.frame}) has a handle outside its key interval; falling back to linear interpolation for this segment`,
      ...(context.layerId === undefined ? {} : { layerId: context.layerId }),
      ...(context.property === undefined ? {} : { property: context.property }),
      frame: lower.frame,
      segmentIndex: context.segmentIndex,
    })
    const span = upper.frame - lower.frame
    const blend = span === 0 ? 0 : (frame - lower.frame) / span
    return lerp(lower.value, upper.value, blend)
  }
  const span = upper.frame - lower.frame
  const p0 = { x: lower.frame, y: lower.value }
  const p1 = lower.outHandle ?? {
    frame: lower.frame + span / 3,
    value: lower.value + (upper.value - lower.value) / 3,
  }
  const p2 = upper.inHandle ?? {
    frame: upper.frame - span / 3,
    value: upper.value - (upper.value - lower.value) / 3,
  }
  const p3 = { x: upper.frame, y: upper.value }
  // X(t) is monotone because both handle frames lie strictly inside the
  // segment (or are the default thirds), so bisection is deterministic.
  let lo = 0
  let hi = 1
  for (let iteration = 0; iteration < 48; iteration += 1) {
    const mid = (lo + hi) / 2
    const x = cubicAxis(p0.x, p1.frame, p2.frame, p3.x, mid)
    if (x < frame) lo = mid
    else hi = mid
  }
  const t = (lo + hi) / 2
  return cubicAxis(p0.y, p1.value, p2.value, p3.y, t)
}

function cubicAxis(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const u = 1 - t
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3
}

/** Options for {@link sampleScalarCurve}. */
export interface SampleScalarCurveOptions {
  readonly domain?: ScalarCurveDomain
  /**
   * Evaluate cubic segments as linear (legacy consumer). Every cubic
   * segment actually sampled reports a `cubic-to-linear-fallback` warning.
   */
  readonly legacyLinearCubic?: boolean
  readonly layerId?: string
  readonly property?: string
}

/**
 * Sample a scalar curve at `frame`. Endpoint values clamp outside the
 * keyed interval; outputs clamp to the domain. Pure and seek-stable: the
 * result depends only on the keys and frame, never on call history.
 */
export function sampleScalarCurve(
  keysInput: readonly ScalarCurveKeyInput[],
  frame: number,
  options: SampleScalarCurveOptions = {},
): { readonly value: number; readonly warnings: readonly ScalarCurveWarning[] } {
  if (!Number.isFinite(frame)) {
    throw new Error('Scalar curve sample frame must be a finite number')
  }
  const keys = sortedScalarKeys(keysInput)
  const warnings: ScalarCurveWarning[] = []
  const first = keys[0]
  const last = keys[keys.length - 1]
  const context = {
    ...(options.layerId === undefined ? {} : { layerId: options.layerId }),
    ...(options.property === undefined ? {} : { property: options.property }),
  }
  if (frame <= first.frame) {
    return { value: clampDomainValue(first.value, options.domain), warnings }
  }
  if (frame >= last.frame) {
    return { value: clampDomainValue(last.value, options.domain), warnings }
  }
  let low = 0
  let high = keys.length - 1
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2)
    if (keys[middle].frame <= frame) low = middle
    else high = middle
  }
  const lower = keys[low]
  const upper = keys[high]
  const span = upper.frame - lower.frame
  const blend = span === 0 ? 0 : (frame - lower.frame) / span
  const easing = lower.easing ?? 'linear'
  let value: number
  if (easing === 'hold') {
    value = lower.value
  } else if (easing === 'cubic') {
    if (options.legacyLinearCubic === true) {
      warnings.push({
        code: 'cubic-to-linear-fallback',
        message: `Cubic segment ${low} (${options.property ?? 'scalar'} ${lower.frame}->${upper.frame}) cannot be represented by the legacy linear sampler; evaluated linearly`,
        ...context,
        frame: lower.frame,
        segmentIndex: low,
      })
      value = lerp(lower.value, upper.value, blend)
    } else {
      value = cubicSegmentValue(lower, upper, frame, warnings, {
        ...context,
        segmentIndex: low,
      })
    }
  } else if (easing === 'eased') {
    value = lerp(lower.value, upper.value, blend * blend * (3 - 2 * blend))
  } else {
    value = lerp(lower.value, upper.value, blend)
  }
  return { value: clampDomainValue(value, options.domain), warnings }
}

/**
 * Warnings a legacy conversion of this curve would incur: one per cubic
 * segment (`cubic-to-linear-fallback`) and one per hold segment
 * (`hold-to-linear-fallback`). Fallback is never silent.
 */
export function scalarCurveFallbackWarnings(
  keysInput: readonly ScalarCurveKeyInput[],
  options: { readonly layerId?: string; readonly property?: string } = {},
): readonly ScalarCurveWarning[] {
  const keys = sortedScalarKeys(keysInput)
  const warnings: ScalarCurveWarning[] = []
  for (let index = 0; index < keys.length - 1; index += 1) {
    const key = keys[index]
    const next = keys[index + 1]
    if (key.easing === 'cubic') {
      warnings.push({
        code: 'cubic-to-linear-fallback',
        message: `Cubic segment ${index} (${options.property ?? 'scalar'} ${key.frame}->${next.frame}) has no legacy representation; converting to linear drops its handles`,
        ...(options.layerId === undefined ? {} : { layerId: options.layerId }),
        ...(options.property === undefined ? {} : { property: options.property }),
        frame: key.frame,
        segmentIndex: index,
      })
    } else if (key.easing === 'hold') {
      warnings.push({
        code: 'hold-to-linear-fallback',
        message: `Hold segment ${index} (${options.property ?? 'scalar'} ${key.frame}->${next.frame}) has no legacy representation; converting to linear interpolates instead of stepping`,
        ...(options.layerId === undefined ? {} : { layerId: options.layerId }),
        ...(options.property === undefined ? {} : { property: options.property }),
        frame: key.frame,
        segmentIndex: index,
      })
    }
  }
  return warnings
}

/**
 * Convert scalar curve keys to legacy property-lane keys (linear/eased
 * only). Cubic and hold segments become linear and each conversion is
 * reported in `warnings`; handles are dropped with their segment warning.
 */
export function scalarCurveToLegacyPropertyKeys(
  keysInput: readonly ScalarCurveKeyInput[],
  options: { readonly layerId?: string; readonly property?: string } = {},
): {
  readonly keys: PropertyLaneKey[]
  readonly warnings: readonly ScalarCurveWarning[]
} {
  const warnings = scalarCurveFallbackWarnings(keysInput, options)
  const keys = sortedScalarKeys(keysInput).map((key, index, all) => ({
    frame: key.frame,
    value: key.value,
    ...(index >= all.length - 1 || key.easing === undefined
      ? {}
      : key.easing === 'eased'
        ? { easing: 'eased' as const }
        : { easing: 'linear' as const }),
  }))
  return { keys, warnings }
}

/** Scalar curve keys for one numeric property lane (base lane -> editable curve). */
export function propertyLaneToScalarCurveKeys(lane: {
  readonly keys: readonly PropertyLaneKey[]
}): ScalarCurveKeyInput[] {
  return lane.keys.map((key) => {
    if (typeof key.value !== 'number') {
      throw new Error(
        `Cannot convert a non-scalar property key at frame ${key.frame} to a scalar curve`,
      )
    }
    return {
      frame: key.frame,
      value: key.value,
      ...(key.easing === undefined ? {} : { easing: key.easing }),
    }
  })
}

/**
 * Move one key's incoming/outgoing handle, clamped into the monotone
 * interval between its neighbouring keys and the value domain. Pure: the
 * input keys are not modified. Handles on the first key's incoming side
 * and the last key's outgoing side have no segment and are rejected.
 */
export function setScalarCurveKeyHandle(
  keysInput: readonly ScalarCurveKeyInput[],
  frame: number,
  which: 'in' | 'out',
  handle: { readonly frame: number; readonly value: number },
  options: { readonly domain?: ScalarCurveDomain } = {},
): ScalarCurveKeyInput[] {
  const keys = sortedScalarKeys(keysInput)
  const index = keys.findIndex((key) => key.frame === frame)
  if (index < 0) {
    throw new Error(`Scalar curve has no key at frame ${frame} to edit a handle on`)
  }
  if (!Number.isFinite(handle.frame) || !Number.isFinite(handle.value)) {
    throw new Error('Scalar curve handle must have finite frame/value')
  }
  const key = keys[index]
  let lowFrame: number
  let highFrame: number
  if (which === 'out') {
    const next = keys[index + 1]
    if (next === undefined) {
      throw new Error(`Key at frame ${frame} is the last scalar key and has no outgoing segment for a handle`)
    }
    lowFrame = key.frame
    highFrame = next.frame
  } else {
    const previous = keys[index - 1]
    if (previous === undefined) {
      throw new Error(`Key at frame ${frame} is the first scalar key and has no incoming segment for a handle`)
    }
    lowFrame = previous.frame
    highFrame = key.frame
  }
  const inset = (highFrame - lowFrame) * 1e-6
  const clampedFrame = Math.min(
    Math.max(handle.frame, lowFrame + inset),
    highFrame - inset,
  )
  const clamped: ScalarCurveKeyInput = {
    ...key,
    // A handle edit puts its segment on the cubic path: the outgoing
    // segment's easing lives on this key, the incoming segment's easing
    // lives on the previous key (propagated below). Editing a handle on a
    // linear segment therefore changes sampled output instead of being
    // silently ignored.
    ...(which === 'out' ? { easing: 'cubic' as AnimationLayerKeyEasing } : {}),
    ...(key.inHandle === undefined ? {} : { inHandle: { ...key.inHandle } }),
    ...(key.outHandle === undefined ? {} : { outHandle: { ...key.outHandle } }),
    ...(which === 'in'
      ? {
          inHandle: {
            frame: clampedFrame,
            value: clampDomainValue(handle.value, options.domain),
          },
        }
      : {
          outHandle: {
            frame: clampedFrame,
            value: clampDomainValue(handle.value, options.domain),
          },
        }),
  }
  return keys.map((candidate, candidateIndex) => {
    if (candidateIndex === index) return clamped
    const cloned = cloneScalarKey(candidate)
    // Incoming-handle edits propagate cubic to the previous key, which
    // owns the segment easing.
    if (which === 'in' && candidateIndex === index - 1) {
      return { ...cloned, easing: 'cubic' as AnimationLayerKeyEasing }
    }
    return cloned
  })
}

/**
 * Apply a reusable preset to every segment of a scalar curve. Pure.
 * `ease-in`/`ease-out`/`smooth` author cubic handles shaped for the
 * preset; `hold` steps and `linear` clears handles. `smooth` is the
 * symmetric smoothstep shape (its midpoint equals the linear midpoint by
 * symmetry; quarter points differ) — there is intentionally no
 * `ease-in-out` preset, since a symmetric ease-in-out cannot be told
 * apart from linear at the midpoint probe.
 */
export function applyScalarCurvePreset(
  keysInput: readonly ScalarCurveKeyInput[],
  preset: ScalarCurvePreset,
  options: { readonly domain?: ScalarCurveDomain } = {},
): ScalarCurveKeyInput[] {
  const keys = sortedScalarKeys(keysInput)
  return keys.map((key, index) => {
    const next = keys[index + 1]
    const previous = keys[index - 1]
    const base: ScalarCurveKeyInput = {
      frame: key.frame,
      value: clampDomainValue(key.value, options.domain),
    }
    if (next === undefined) {
      return {
        ...base,
        ...(previous !== undefined && preset === 'ease-in'
          ? { inHandle: shapedHandle(previous, key, preset, 'in', options.domain) }
          : {}),
        ...(previous !== undefined &&
        (preset === 'ease-out' || preset === 'smooth')
          ? { inHandle: shapedHandle(previous, key, preset, 'in', options.domain) }
          : {}),
      }
    }
    if (preset === 'linear') {
      return {
        ...base,
        easing: 'linear',
        ...(previous === undefined ? {} : {}),
      }
    }
    if (preset === 'hold') {
      return { ...base, easing: 'hold' }
    }
    return {
      ...base,
      easing: 'cubic',
      ...(index === 0
        ? {}
        : { inHandle: shapedHandle(previous as ScalarCurveKeyInput, key, preset, 'in', options.domain) }),
      outHandle: shapedHandle(key, next, preset, 'out', options.domain),
    }
  })
}

function shapedHandle(
  lower: ScalarCurveKeyInput,
  upper: ScalarCurveKeyInput,
  preset: ScalarCurvePreset,
  which: 'in' | 'out',
  domain: ScalarCurveDomain | undefined,
): { readonly frame: number; readonly value: number } {
  const span = upper.frame - lower.frame
  const atThird = which === 'out' ? lower.frame + span / 3 : upper.frame - span / 3
  let value: number
  if (preset === 'ease-in') {
    value = lower.value
  } else if (preset === 'ease-out') {
    value = upper.value
  } else {
    // 'smooth': zero end tangents (out-handle at the lower value,
    // in-handle at the upper value). Handles at segment thirds along the
    // chord would parametrize the straight line identically, so they are
    // deliberately not used here.
    value = which === 'out' ? lower.value : upper.value
  }
  return {
    frame: atThird,
    value: clampDomainValue(value, domain),
  }
}

/**
 * Normalized display points for a scalar curve: one per key (plus
 * `endFrame` when given), values scaled into the domain and clamped to
 * [0, 1]. This is the UI-data twin of {@link sampleScalarCurve} sampling
 * at the same frames, so inspector polylines and evaluation agree.
 */
export function scalarCurveDisplayPoints(
  keysInput: readonly ScalarCurveKeyInput[],
  domain: ScalarCurveDomain & { readonly min: number; readonly max: number },
  endFrame?: number,
  options: SampleScalarCurveOptions = {},
): readonly ScalarCurveDisplayPoint[] {
  if (!(domain.max > domain.min)) return []
  const keys = sortedScalarKeys(keysInput)
  const frames = keys.map((key) => key.frame)
  if (endFrame !== undefined && !frames.includes(endFrame)) frames.push(endFrame)
  const span = domain.max - domain.min
  return frames.map((frame) => {
    const sampled = sampleScalarCurve(keys, frame, {
      ...options,
      domain: { min: domain.min, max: domain.max },
    })
    const keyAtFrame = keys.find((key) => key.frame === frame)
    return {
      frame,
      value01: Math.min(Math.max((sampled.value - domain.min) / span, 0), 1),
      ...(keyAtFrame?.easing === undefined ? {} : { easing: keyAtFrame.easing }),
    }
  })
}

// ---------------------------------------------------------------------------
// Property layer composition.
// ---------------------------------------------------------------------------

/** Result of applying the property stages of a clip's layers at one frame. */
export interface AppliedLayerProperties {
  readonly overlay: SampledPropertyOverlay
  readonly warnings: readonly ScalarCurveWarning[]
  readonly appliedLayerIds: readonly string[]
}

function clampScalarDomain(descriptor: PropertyDescriptor, value: number): number {
  return clampDomainValue(value, { min: descriptor.min, max: descriptor.max })
}

function clampPropertyValue(
  descriptor: PropertyDescriptor,
  value: PropertyLaneValue,
): PropertyLaneValue {
  if (descriptor.valueKind === 'scalar' && typeof value === 'number') {
    return clampScalarDomain(descriptor, value)
  }
  if (descriptor.valueKind === 'rgb' && Array.isArray(value)) {
    return [
      clampScalarDomain(descriptor, value[0]),
      clampScalarDomain(descriptor, value[1]),
      clampScalarDomain(descriptor, value[2]),
    ]
  }
  return clonePropertyValue(value)
}

function sampleLayerPropertyValue(
  descriptor: PropertyDescriptor,
  keys: readonly AnimationLayerPropertyKey[],
  frame: number,
  context: { readonly layerId: string; readonly property: string },
  warnings: ScalarCurveWarning[],
): PropertyLaneValue {
  if (keys.length === 0) {
    throw new Error(
      `Animation layer "${context.layerId}" property "${context.property}" has no keys`,
    )
  }
  const sorted = [...keys].sort((left, right) => left.frame - right.frame)
  if (descriptor.interpolation === 'stepped') {
    let chosen = sorted[0]
    for (const key of sorted) {
      if (key.frame <= frame) chosen = key
      else break
    }
    return clonePropertyValue(chosen.value)
  }
  if (descriptor.valueKind === 'scalar') {
    const numericKeys: ScalarCurveKeyInput[] = sorted.map((key) => {
      if (typeof key.value !== 'number') {
        throw new Error(
          `Animation layer "${context.layerId}" property "${context.property}" key at frame ${key.frame} must be a number`,
        )
      }
      return {
        frame: key.frame,
        value: key.value,
        ...(key.easing === undefined ? {} : { easing: key.easing }),
        ...(key.inHandle === undefined ? {} : { inHandle: { ...key.inHandle } }),
        ...(key.outHandle === undefined ? {} : { outHandle: { ...key.outHandle } }),
      }
    })
    const sampled = sampleScalarCurve(numericKeys, frame, {
      domain: { min: descriptor.min, max: descriptor.max },
      layerId: context.layerId,
      property: context.property,
    })
    warnings.push(...sampled.warnings)
    return sampled.value
  }
  // RGB: linear-light interpolation (or sRGB round-trip when declared).
  const first = sorted[0]
  const last = sorted[sorted.length - 1]
  if (frame <= first.frame) return clampPropertyValue(descriptor, first.value)
  if (frame >= last.frame) return clampPropertyValue(descriptor, last.value)
  let low = 0
  let high = sorted.length - 1
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2)
    if (sorted[middle].frame <= frame) low = middle
    else high = middle
  }
  const lower = sorted[low]
  const upper = sorted[high]
  if (lower.easing === 'cubic' || lower.easing === 'hold') {
    warnings.push({
      code:
        lower.easing === 'cubic'
          ? 'cubic-to-linear-fallback'
          : 'hold-to-linear-fallback',
      message: `Animation layer "${context.layerId}" RGB property "${context.property}" segment ${low} uses '${lower.easing}', which RGB lanes cannot represent; evaluated linearly`,
      layerId: context.layerId,
      property: context.property,
      frame: lower.frame,
      segmentIndex: low,
    })
  }
  const span = upper.frame - lower.frame
  const rawBlend = span === 0 ? 0 : (frame - lower.frame) / span
  const blend =
    lower.easing === 'eased' ? rawBlend * rawBlend * (3 - 2 * rawBlend) : rawBlend
  const left = lower.value as readonly [number, number, number]
  const right = upper.value as readonly [number, number, number]
  if (descriptor.rgbEncoding === 'srgb') {
    const linear = left.map((channel, index) =>
      lerp(srgbChannelToLinear(channel), srgbChannelToLinear(right[index]), blend),
    )
    return clampPropertyValue(descriptor, [
      linearChannelToSrgb(linear[0]),
      linearChannelToSrgb(linear[1]),
      linearChannelToSrgb(linear[2]),
    ])
  }
  return clampPropertyValue(descriptor, [
    lerp(left[0], right[0], blend),
    lerp(left[1], right[1], blend),
    lerp(left[2], right[2], blend),
  ])
}

function rgbToLinear(
  descriptor: PropertyDescriptor,
  rgb: readonly [number, number, number],
): [number, number, number] {
  return descriptor.rgbEncoding === 'srgb'
    ? [
        srgbChannelToLinear(rgb[0]),
        srgbChannelToLinear(rgb[1]),
        srgbChannelToLinear(rgb[2]),
      ]
    : [rgb[0], rgb[1], rgb[2]]
}

function rgbFromLinear(
  descriptor: PropertyDescriptor,
  linear: readonly [number, number, number],
): [number, number, number] {
  return descriptor.rgbEncoding === 'srgb'
    ? [
        linearChannelToSrgb(linear[0]),
        linearChannelToSrgb(linear[1]),
        linearChannelToSrgb(linear[2]),
      ]
    : [linear[0], linear[1], linear[2]]
}

/**
 * Blend two RGB values in the descriptor's light space: linear-light for
 * sRGB-encoded descriptors (so 0.5 black→white lands at the linear
 * midpoint ≈0.735 encoded, not 0.5), direct lerp for linear descriptors.
 */
function blendRgbValues(
  descriptor: PropertyDescriptor,
  from: readonly [number, number, number],
  to: readonly [number, number, number],
  weight: number,
): PropertyLaneValue {
  const linearFrom = rgbToLinear(descriptor, from)
  const linearTo = rgbToLinear(descriptor, to)
  return clampPropertyValue(
    descriptor,
    rgbFromLinear(descriptor, [
      lerp(linearFrom[0], linearTo[0], weight),
      lerp(linearFrom[1], linearTo[1], weight),
      lerp(linearFrom[2], linearTo[2], weight),
    ]),
  )
}

/** Additive RGB delta measured in the descriptor's light space. */
function addRgbDelta(
  descriptor: PropertyDescriptor,
  base: readonly [number, number, number],
  layerValue: readonly [number, number, number],
  reference: readonly [number, number, number],
  weight: number,
): PropertyLaneValue {
  const linearBase = rgbToLinear(descriptor, base)
  const linearLayer = rgbToLinear(descriptor, layerValue)
  const linearRef = rgbToLinear(descriptor, reference)
  return clampPropertyValue(
    descriptor,
    rgbFromLinear(descriptor, [
      linearBase[0] + weight * (linearLayer[0] - linearRef[0]),
      linearBase[1] + weight * (linearLayer[1] - linearRef[1]),
      linearBase[2] + weight * (linearLayer[2] - linearRef[2]),
    ]),
  )
}

function composeLayerPropertyValue(
  document: ProjectDocument,
  layer: AnimationLayer,
  track: AnimationLayerPropertyTrack,
  descriptor: PropertyDescriptor,
  current: PropertyLaneValue | undefined,
  layerValue: PropertyLaneValue,
  options: AnimationLayerEvaluationOptions,
): PropertyLaneValue | undefined {
  const label = `${layer.mode} animation layer "${layer.id}" on ${track.targetKind} target "${track.targetId}" property "${track.property}"`
  if (descriptor.interpolation === 'stepped') {
    if (layer.mode === 'additive') {
      throw new Error(
        `Cannot compose ${label}: stepped (boolean/enum) lanes cannot be blended additively; use an override layer with stepped ownership`,
      )
    }
    // Stepped ownership: weight 0 keeps the current value, any positive
    // weight takes the layer's stepped value wholesale.
    if (layer.weight <= 0) return current
    return clonePropertyValue(layerValue)
  }
  // Weight 0 is an exact no-op for both modes, before any rest-reference
  // lookup that could otherwise fail composition.
  if (layer.weight === 0) {
    return current
  }
  const rest = restPropertyValue(
    document,
    track.targetKind,
    track.targetId,
    track.property,
    options.registry,
  )
  if (layer.mode === 'additive') {
    const reference = rest
    if (reference === null || reference === undefined) {
      throw new Error(
        `Cannot compose ${label}: additive composition needs a rest reference value for this lane`,
      )
    }
    const base = current ?? reference
    if (descriptor.valueKind === 'scalar') {
      return clampScalarDomain(
        descriptor,
        (base as number) + layer.weight * ((layerValue as number) - (reference as number)),
      )
    }
    return addRgbDelta(
      descriptor,
      base as readonly [number, number, number],
      layerValue as readonly [number, number, number],
      reference as readonly [number, number, number],
      layer.weight,
    )
  }
  // Override.
  if (current === undefined) {
    if (rest === null || rest === undefined) {
      return clonePropertyValue(layerValue)
    }
    if (layer.weight === 0) return undefined
    if (descriptor.valueKind === 'scalar') {
      return clampScalarDomain(
        descriptor,
        lerp(rest as number, layerValue as number, layer.weight),
      )
    }
    return blendRgbValues(
      descriptor,
      rest as readonly [number, number, number],
      layerValue as readonly [number, number, number],
      layer.weight,
    )
  }
  if (layer.weight === 1) return clonePropertyValue(layerValue)
  if (descriptor.valueKind === 'scalar') {
    return clampScalarDomain(
      descriptor,
      lerp(current as number, layerValue as number, layer.weight),
    )
  }
  return blendRgbValues(
    descriptor,
    current as readonly [number, number, number],
    layerValue as readonly [number, number, number],
    layer.weight,
  )
}

/**
 * Compose a clip's property layers (document order) over a base overlay at
 * `frame`. Pure: the base overlay is never mutated. With no layers the
 * base overlay object is returned unchanged.
 */
export function applyAnimationLayersToProperties(
  document: ProjectDocument,
  clip: AnimationClip,
  frame: number,
  baseOverlay: SampledPropertyOverlay,
  options: AnimationLayerEvaluationOptions = {},
): AppliedLayerProperties {
  if ((clip.layers?.length ?? 0) === 0) {
    return { overlay: baseOverlay, warnings: [], appliedLayerIds: [] }
  }
  assertLayerOwnership(clip, options)
  const warnings: ScalarCurveWarning[] = []
  const byIdentity = new Map<
    string,
    { readonly value: PropertyLaneValue; readonly destination: string; readonly entry: SampledPropertyOverlay['values'][number] }
  >()
  for (const entry of baseOverlay.values) {
    byIdentity.set(propertyTrackIdentity(entry), {
      value: clonePropertyValue(entry.value),
      destination: entry.overlayDestination,
      entry,
    })
  }
  const appliedLayerIds: string[] = []
  for (const layer of effectiveAnimationLayers(clip, options)) {
    assertWeight(layer.weight, layer.id)
    appliedLayerIds.push(layer.id)
    for (const track of layer.propertyTracks ?? []) {
      const descriptor = propertyDescriptorFor(
        track.targetKind,
        track.property,
        options.registry,
      )
      if (descriptor === undefined) {
        throw new Error(
          `Cannot resolve animation layer "${layer.id}" property track for unregistered property "${track.property}" on ${track.targetKind} target "${track.targetId}"`,
        )
      }
      const layerValue = sampleLayerPropertyValue(
        descriptor,
        track.keys,
        frame,
        { layerId: layer.id, property: track.property },
        warnings,
      )
      const identity = propertyTrackIdentity(track)
      const current = byIdentity.get(identity)?.value
      const composed = composeLayerPropertyValue(
        document,
        layer,
        track,
        descriptor,
        current,
        layerValue,
        options,
      )
      if (composed === undefined) {
        byIdentity.delete(identity)
      } else {
        byIdentity.set(identity, {
          value: composed,
          destination: descriptor.overlayDestination,
          entry: {
            targetKind: track.targetKind,
            targetId: track.targetId,
            property: track.property,
            value: composed,
            overlayDestination: descriptor.overlayDestination,
          },
        })
      }
    }
  }
  const values = [...byIdentity.values()].map((held) => held.entry)
  const byCodeUnit = (left: string, right: string): number =>
    left < right ? -1 : left > right ? 1 : 0
  values.sort(
    (left, right) =>
      byCodeUnit(left.targetKind, right.targetKind) ||
      byCodeUnit(left.targetId, right.targetId) ||
      byCodeUnit(left.property, right.property),
  )
  return {
    overlay: { frame, values },
    warnings,
    appliedLayerIds,
  }
}

/** Evaluate both stages: layered poses and layered property overlay. */
export function evaluateAnimationLayers(
  document: ProjectDocument,
  clip: AnimationClip,
  frame: number,
  basePoses: ReadonlyMap<string, LocalPose>,
  baseOverlay: SampledPropertyOverlay,
  options: AnimationLayerEvaluationOptions = {},
): {
  readonly poses: ReadonlyMap<string, LocalPose>
  readonly overlay: SampledPropertyOverlay
  readonly warnings: readonly ScalarCurveWarning[]
  readonly appliedLayerIds: readonly string[]
} {
  const poseStage = applyAnimationLayersToPoses(document, clip, frame, basePoses, options)
  const propertyStage = applyAnimationLayersToProperties(
    document,
    clip,
    frame,
    baseOverlay,
    options,
  )
  return {
    poses: poseStage.poses,
    overlay: propertyStage.overlay,
    warnings: [...poseStage.warnings, ...propertyStage.warnings],
    appliedLayerIds: poseStage.appliedLayerIds,
  }
}

// ---------------------------------------------------------------------------
// Lifecycle: mute edits and target remapping (pure, one-edit shaped).
// ---------------------------------------------------------------------------

/**
 * Set one layer's persisted mute flag, returning a new clip. Applying the
 * result through the session is exactly one undo step that restores the
 * previous mute state.
 */
export function withAnimationLayerMuted(
  clip: AnimationClip,
  layerId: string,
  muted: boolean,
): AnimationClip {
  if ((clip.layers ?? []).every((layer) => layer.id !== layerId)) {
    throw new Error(`Clip "${clip.id}" has no animation layer "${layerId}" to mute`)
  }
  const layers = cloneAnimationLayers(clip.layers ?? []).map((layer) => {
    if (layer.id !== layerId) return layer
    if (muted) return { ...layer, muted: true }
    const { muted: _drop, ...rest } = layer
    void _drop
    return rest
  })
  return { ...clip, layers }
}

/**
 * Retarget every pose track of one node id across layers. Pure (input not
 * modified). Throws when a layer already writes the destination node, so a
 * remap can never create an exclusive-ownership collision.
 */
export function remapAnimationLayerNodeIds(
  layers: readonly AnimationLayer[],
  fromNodeId: string,
  toNodeId: string,
): AnimationLayer[] {
  if (toNodeId.trim().length === 0) {
    throw new Error('Cannot remap animation layers onto an empty node id')
  }
  const cloned = cloneAnimationLayers(layers)
  if (fromNodeId === toNodeId) return cloned
  for (const layer of cloned) {
    const tracks = layer.tracks ?? []
    if (
      tracks.some((track) => track.nodeId === fromNodeId) &&
      tracks.some((track) => track.nodeId === toNodeId)
    ) {
      throw new Error(
        `Cannot remap animation layers for node "${fromNodeId}" in layer "${layer.id}": that layer already writes node "${toNodeId}"`,
      )
    }
  }
  return cloned.map((layer) => ({
    ...layer,
    ...(layer.tracks === undefined
      ? {}
      : {
          tracks: layer.tracks.map((track) =>
            track.nodeId === fromNodeId ? { ...track, nodeId: toNodeId } : track,
          ),
        }),
  }))
}

/**
 * Retarget every property lane of one target across layers (node/material
 * rename). Pure. Throws on a same-layer destination collision.
 */
export function remapAnimationLayerPropertyTargets(
  layers: readonly AnimationLayer[],
  targetKind: AnimationLayerPropertyTrack['targetKind'],
  fromTargetId: string,
  toTargetId: string,
): AnimationLayer[] {
  if (toTargetId.trim().length === 0) {
    throw new Error('Cannot remap animation layers onto an empty target id')
  }
  const cloned = cloneAnimationLayers(layers)
  if (fromTargetId === toTargetId) return cloned
  for (const layer of cloned) {
    const lanes = layer.propertyTracks ?? []
    const moving = lanes.filter(
      (lane) => lane.targetKind === targetKind && lane.targetId === fromTargetId,
    )
    const occupied = new Set(
      lanes
        .filter((lane) => lane.targetKind === targetKind && lane.targetId === toTargetId)
        .map((lane) => lane.property),
    )
    for (const lane of moving) {
      if (occupied.has(lane.property)) {
        throw new Error(
          `Cannot remap animation layer "${layer.id}" ${targetKind} target "${fromTargetId}" property "${lane.property}" onto "${toTargetId}": that layer already writes the same property lane`,
        )
      }
    }
  }
  return cloned.map((layer) => ({
    ...layer,
    ...(layer.propertyTracks === undefined
      ? {}
      : {
          propertyTracks: layer.propertyTracks.map((lane) =>
            lane.targetKind === targetKind && lane.targetId === fromTargetId
              ? { ...lane, targetId: toTargetId }
              : lane,
          ),
        }),
  }))
}

/** Drop every pose/property write for one node from every layer. Pure. */
export function removeAnimationLayersForNode(
  layers: readonly AnimationLayer[],
  nodeId: string,
): AnimationLayer[] {
  return cloneAnimationLayers(layers).map((layer) => ({
    ...layer,
    ...(layer.tracks === undefined
      ? {}
      : { tracks: layer.tracks.filter((track) => track.nodeId !== nodeId) }),
    ...(layer.propertyTracks === undefined
      ? {}
      : {
          propertyTracks: layer.propertyTracks.filter(
            (lane) => !(lane.targetKind === 'node' && lane.targetId === nodeId),
          ),
        }),
  }))
}

// ---------------------------------------------------------------------------
// Time-remap registration: the layer remapper is a built-in time owner in
// timeRemap.ts (kind 'animation-layer'), re-exported here so layer
// consumers have one import site. Built-in registration means every live
// planner path (remap-clip-time, UI rate conversion, shot adapters) moves
// layer keys and handles with all other lanes by default.
// ---------------------------------------------------------------------------

/** Owner kind of the built-in animation-layer time remapper. */
export const ANIMATION_LAYER_TIME_OWNER_KIND = 'animation-layer'

/** The built-in layer remapper (defined in `timeRemap.ts`). */
export const animationLayerTimeOwner: TimeOwnerRemapper = ANIMATION_LAYER_TIME_OWNER

/**
 * A time-owner registry guaranteed to include the layer remapper: the
 * built-in registry already does, so this returns `base` (or the built-in
 * registry by default) unchanged when the kind is present, and registers
 * the remapper on top of a custom base that lacks it.
 */
export function createAnimationLayerTimeRegistry(
  base?: Parameters<typeof createTimeOwnerRegistry>[1],
): ReadonlyMap<string, TimeOwnerRemapper> {
  const registry = base ?? TIME_OWNER_REGISTRY
  return registry.has(ANIMATION_LAYER_TIME_OWNER_KIND)
    ? registry
    : createTimeOwnerRegistry([animationLayerTimeOwner], registry)
}

// ---------------------------------------------------------------------------
// Bake: composed output -> new layer-free clip, with residuals.
// ---------------------------------------------------------------------------

/** Options for {@link bakeComposedAnimationLayers}. */
export interface BakeComposedLayersOptions {
  /** Stable id of the baked clip. */
  readonly id: string
  /** User-facing name of the baked clip. */
  readonly name: string
  /** Base pose sampler (the clip's own tracks, before any layers). */
  readonly sampleBasePoses: (frame: number) => ReadonlyMap<string, LocalPose>
  /** Base property sampler; defaults to sampling the clip's base lanes. */
  readonly sampleBaseProperties?: (frame: number) => SampledPropertyOverlay
  readonly registry?: PropertyRegistry
  readonly targetExists?: AnimationLayerEvaluationOptions['targetExists']
  readonly soloLayerIds?: readonly string[]
  /** Refuse instead of building when estimated keys exceed this budget. */
  readonly maxKeys?: number
}

/** Composed-vs-baked residuals measured at fractional sample frames. */
export interface BakeResidualReport {
  readonly maxPositionComponentError: number
  readonly maxRotationErrorRadians: number
  readonly maxScaleComponentError: number
  readonly maxPropertyError: number
  /** Stepped/RGB property mismatches observed (RGB compares per channel). */
  readonly propertyMismatchCount: number
  readonly samplesCompared: number
}

function cloneJsonField<T>(value: T | undefined): T | undefined {
  if (value === undefined) return undefined
  return JSON.parse(JSON.stringify(value)) as T
}

/**
 * Sample a clip's composed (base + layered) output at every integer frame
 * into a new layer-free clip. Refuses (throws, no partial clip) when the
 * estimated key count exceeds the budget. Residuals compare the baked
 * clip against the composed evaluation at fractional frames between the
 * baked keys, so interpolation error of the bake is reported, not hidden.
 * Camera tracks, cuts, markers and texture keys carry over unchanged.
 */
export function bakeComposedAnimationLayers(
  document: ProjectDocument,
  clip: AnimationClip,
  options: BakeComposedLayersOptions,
): {
  readonly clip: AnimationClip
  readonly residuals: BakeResidualReport
  readonly warnings: readonly ScalarCurveWarning[]
  readonly keyCount: number
  readonly appliedLayerIds: readonly string[]
} {
  if (typeof options.id !== 'string' || options.id.trim().length === 0) {
    throw new Error('Baked clip needs a non-empty id')
  }
  if (typeof options.name !== 'string' || options.name.trim().length === 0) {
    throw new Error('Baked clip needs a non-empty name')
  }
  const evaluationOptions: AnimationLayerEvaluationOptions = {
    ...(options.soloLayerIds === undefined ? {} : { soloLayerIds: options.soloLayerIds }),
    ...(options.registry === undefined ? {} : { registry: options.registry }),
    ...(options.targetExists === undefined ? {} : { targetExists: options.targetExists }),
  }
  assertLayerOwnership(clip, evaluationOptions)
  const effective = effectiveAnimationLayers(clip, evaluationOptions)
  const appliedLayerIds = effective.map((layer) => layer.id)

  const nodeIds: string[] = []
  const seenNodes = new Set<string>()
  for (const track of clip.tracks) {
    if (!seenNodes.has(track.nodeId)) {
      seenNodes.add(track.nodeId)
      nodeIds.push(track.nodeId)
    }
  }
  for (const layer of effective) {
    for (const track of layer.tracks ?? []) {
      if (!seenNodes.has(track.nodeId)) {
        seenNodes.add(track.nodeId)
        nodeIds.push(track.nodeId)
      }
    }
  }

  const registry = options.registry
  const basePropertyTracks: ResolvedPropertyTrack[] = resolvePropertyTracks(
    document,
    clip,
    {
      ...(registry === undefined ? {} : { registry }),
      ...(options.targetExists === undefined ? {} : { targetExists: options.targetExists }),
    },
  )
  const sampleBaseProperties =
    options.sampleBaseProperties ??
    ((frame: number) => samplePropertyTracks(basePropertyTracks, frame))

  const channelByIdentity = new Map<
    string,
    { readonly track: AnimationLayerPropertyTrack; readonly descriptor: PropertyDescriptor }
  >()
  const addChannel = (track: AnimationLayerPropertyTrack): void => {
    const identity = propertyTrackIdentity(track)
    if (channelByIdentity.has(identity)) return
    const descriptor = propertyDescriptorFor(track.targetKind, track.property, registry)
    if (descriptor === undefined) {
      throw new Error(
        `Cannot bake unregistered property "${track.property}" on ${track.targetKind} target "${track.targetId}"`,
      )
    }
    channelByIdentity.set(identity, { track, descriptor })
  }
  for (const lane of clip.propertyTracks ?? []) addChannel(lane)
  for (const layer of effective) {
    for (const track of layer.propertyTracks ?? []) addChannel(track)
  }

  const frameCount = clip.endFrame + 1
  const estimatedKeys = frameCount * (nodeIds.length + channelByIdentity.size)
  const maxKeys = options.maxKeys ?? MAX_BAKED_LAYER_KEYS
  if (!Number.isSafeInteger(maxKeys) || maxKeys < 0) {
    throw new Error(`Bake key budget must be a non-negative integer; received ${maxKeys}`)
  }
  if (estimatedKeys > maxKeys) {
    throw new Error(
      `Refusing to bake clip "${clip.id}": composed output needs ${estimatedKeys} keys (${nodeIds.length} pose lanes + ${channelByIdentity.size} property lanes x ${frameCount} frames), exceeding the key budget of ${maxKeys}; no baked clip was produced`,
    )
  }

  const poseKeysByNode = new Map<string, PoseKey[]>(nodeIds.map((id) => [id, []]))
  const propertyKeysByIdentity = new Map<
    string,
    { frame: number; value: PropertyLaneValue }[]
  >([...channelByIdentity.keys()].map((id) => [id, []]))
  const warnings: ScalarCurveWarning[] = []
  const seenWarnings = new Set<string>()
  const collectWarnings = (incoming: readonly ScalarCurveWarning[]): void => {
    for (const warning of incoming) {
      const key = `${warning.code}:${warning.layerId ?? ''}:${warning.property ?? ''}:${warning.segmentIndex ?? ''}`
      if (seenWarnings.has(key) || warnings.length >= 32) continue
      seenWarnings.add(key)
      warnings.push(warning)
    }
  }

  for (let frame = 0; frame <= clip.endFrame; frame += 1) {
    const poseStage = applyAnimationLayersToPoses(
      document,
      clip,
      frame,
      options.sampleBasePoses(frame),
      evaluationOptions,
    )
    for (const nodeId of nodeIds) {
      const pose =
        poseStage.poses.get(nodeId) ?? restPoseForNode(document, nodeId)
      if (pose === null || pose === undefined) {
        throw new Error(
          `Cannot bake clip "${clip.id}": no composed pose for node "${nodeId}" at frame ${frame}`,
        )
      }
      const rest = restPoseForNode(document, nodeId)
      poseKeysByNode.get(nodeId)!.push({
        frame,
        position: cloneVec3(pose.position),
        rotation: normalizeQuaternion(pose.rotation),
        scale: cloneVec3(pose.scale ?? rest?.scale ?? UNIT_SCALE),
      })
    }
    const propertyStage = applyAnimationLayersToProperties(
      document,
      clip,
      frame,
      sampleBaseProperties(frame),
      evaluationOptions,
    )
    collectWarnings(propertyStage.warnings)
    const composedByIdentity = new Map<string, PropertyLaneValue>()
    for (const entry of propertyStage.overlay.values) {
      composedByIdentity.set(propertyTrackIdentity(entry), entry.value)
    }
    for (const identity of channelByIdentity.keys()) {
      const value = composedByIdentity.get(identity)
      if (value === undefined) {
        throw new Error(
          `Cannot bake clip "${clip.id}": no composed value for property channel "${identity}" at frame ${frame}`,
        )
      }
      propertyKeysByIdentity.get(identity)!.push({
        frame,
        value: clonePropertyValue(value),
      })
    }
  }

  const bakedTracks = nodeIds.map((nodeId) => ({
    nodeId,
    keys: poseKeysByNode.get(nodeId)!,
  }))
  const bakedPropertyTracks = [...channelByIdentity.entries()].map(
    ([, held]) => ({
      targetKind: held.track.targetKind,
      targetId: held.track.targetId,
      property: held.track.property,
      keys: propertyKeysByIdentity.get(propertyTrackIdentity(held.track))!,
    }),
  )

  const bakedClip: AnimationClip = {
    id: options.id,
    name: options.name,
    endFrame: clip.endFrame,
    ...(clip.fps === undefined ? {} : { fps: clip.fps }),
    loop: clip.loop,
    tracks: bakedTracks,
    ...(clip.cameraTracks === undefined
      ? {}
      : { cameraTracks: cloneJsonField(clip.cameraTracks)! }),
    ...(clip.cameraCuts?.length
      ? { cameraCuts: cloneJsonField(clip.cameraCuts)! }
      : {}),
    ...(clip.markers?.length ? { markers: cloneJsonField(clip.markers)! } : {}),
    ...(clip.textureKeys?.length
      ? { textureKeys: cloneJsonField(clip.textureKeys)! }
      : {}),
    ...(bakedPropertyTracks.length > 0 ? { propertyTracks: bakedPropertyTracks } : {}),
  }

  // Residuals at fractional frames between baked integer keys.
  const residualFrames: number[] = []
  for (let frame = 0; frame < clip.endFrame; frame += 1) {
    residualFrames.push(frame + 0.25, frame + 0.5, frame + 0.75)
  }
  const perFrameCost = Math.max(1, nodeIds.length + channelByIdentity.size)
  const maxResidualSamples = 20000
  const stride = Math.max(
    1,
    Math.ceil((residualFrames.length * perFrameCost) / maxResidualSamples),
  )
  let maxPosition = 0
  let maxRotation = 0
  let maxScale = 0
  let maxProperty = 0
  let propertyMismatches = 0
  let samplesCompared = 0
  const bakedKeysByNode = new Map(bakedTracks.map((track) => [track.nodeId, track.keys]))
  for (let index = 0; index < residualFrames.length; index += stride) {
    const frame = residualFrames[index]
    samplesCompared += 1
    const composed = applyAnimationLayersToPoses(
      document,
      clip,
      frame,
      options.sampleBasePoses(frame),
      evaluationOptions,
    )
    for (const nodeId of nodeIds) {
      const expected = composed.poses.get(nodeId)
      const baked = sampleResolvedPoseKeys(bakedKeysByNode.get(nodeId)!, frame)
      if (expected === undefined) continue
      maxPosition = Math.max(
        maxPosition,
        Math.abs(expected.position.x - baked.position.x),
        Math.abs(expected.position.y - baked.position.y),
        Math.abs(expected.position.z - baked.position.z),
      )
      const cosAngle = Math.min(
        1,
        Math.abs(dot(normalizeQuaternion(expected.rotation), normalizeQuaternion(baked.rotation))),
      )
      maxRotation = Math.max(maxRotation, 2 * Math.acos(cosAngle))
      const expectedScale = expected.scale ?? UNIT_SCALE
      const bakedScale = baked.scale ?? UNIT_SCALE
      maxScale = Math.max(
        maxScale,
        Math.abs(expectedScale.x - bakedScale.x),
        Math.abs(expectedScale.y - bakedScale.y),
        Math.abs(expectedScale.z - bakedScale.z),
      )
    }
    if (channelByIdentity.size > 0) {
      const propertyStage = applyAnimationLayersToProperties(
        document,
        clip,
        frame,
        sampleBaseProperties(frame),
        evaluationOptions,
      )
      const composedByIdentity = new Map<string, PropertyLaneValue>()
      for (const entry of propertyStage.overlay.values) {
        composedByIdentity.set(propertyTrackIdentity(entry), entry.value)
      }
      for (const [identity, held] of channelByIdentity) {
        const expected = composedByIdentity.get(identity)
        if (expected === undefined) continue
        const bakedKeys = propertyKeysByIdentity.get(identity)!
        const bakedValue = samplePropertyLaneValue(held.descriptor, bakedKeys, frame)
        if (held.descriptor.valueKind === 'scalar') {
          maxProperty = Math.max(
            maxProperty,
            Math.abs((expected as number) - (bakedValue as number)),
          )
        } else if (held.descriptor.valueKind === 'rgb') {
          const expectedRgb = expected as readonly [number, number, number]
          const bakedRgb = bakedValue as readonly [number, number, number]
          for (let channel = 0; channel < 3; channel += 1) {
            const error = Math.abs(expectedRgb[channel] - bakedRgb[channel])
            maxProperty = Math.max(maxProperty, error)
            if (error > 1e-9) propertyMismatches += 1
          }
        } else if (JSON.stringify(expected) !== JSON.stringify(bakedValue)) {
          propertyMismatches += 1
        }
      }
    }
  }

  const keyCount =
    bakedTracks.reduce((sum, track) => sum + track.keys.length, 0) +
    bakedPropertyTracks.reduce((sum, track) => sum + track.keys.length, 0)

  return {
    clip: bakedClip,
    residuals: {
      maxPositionComponentError: maxPosition,
      maxRotationErrorRadians: maxRotation,
      maxScaleComponentError: maxScale,
      maxPropertyError: maxProperty,
      propertyMismatchCount: propertyMismatches,
      samplesCompared,
    },
    warnings,
    keyCount,
    appliedLayerIds,
  }
}
