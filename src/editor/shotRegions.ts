/**
 * Shot regions derived from the camera-cut lane, plus split / rename /
 * reorder / stretch planning (M05).
 *
 * A shot region is a half-open frame range `[startFrame, endFrameExclusive)`
 * derived from sorted `cameraCuts`: each cut starts a region that runs to
 * the next cut (or the clip end). A clip with no cuts is one implicit shot
 * spanning the whole clip. Terminal sampling stays separate from regions:
 * the play-once terminal frame (`endFrame`) belongs to the last region as
 * its endpoint, never as a sampled range member — except when a cut sits
 * exactly at `endFrame`, which derives a zero-length terminal region whose
 * camera owns that terminal sample.
 *
 * Persistent shot metadata (id, name, grouping) lives on the cuts
 * themselves (`CameraCut.id/name/groupId`) — never duplicated anywhere
 * else — so the M04 time remapper carries it for free: its camera-cuts
 * remapper spreads each cut and only rewrites `frame`. Repeated use of one
 * camera is two cuts with two distinct shot ids.
 *
 * Every planner here is pure: inputs are never mutated and domain problems
 * are reported (`ok: false` with coded issues), never thrown. Shot reorder
 * is a piecewise per-region translation applied to every participating
 * lane (pose, camera incl. holds, cuts, markers, texture variants,
 * property tracks) with a boundary-change preview; stretch and rate
 * conversion delegate to the landed M04 planner (`planTimeRemap`) so the
 * absolute-rational remap math exists exactly once. Applying any returned
 * `nextClip` through one session edit is one undo step; the inverse
 * reorder restores the original clip exactly.
 */

import type { AnimationClip, CameraCut, ClipFps } from './animationTypes'
import { cloneAnimationClips } from './animationClipValidation'
import { isSupportedClipFps } from './clipClock'
import { clonePropertyValue } from './propertyLanes'
import {
  MAX_TIME_REMAP_MOVED_KEYS,
  planTimeRemap,
  type TimeRemapOptions,
  type TimeRemapPlan,
} from './timeRemap'

/** Max issues/collisions listed in one reorder plan; the rest are counted. */
export const MAX_SHOT_REORDER_ISSUES = 64

/** One half-open shot range derived from the cut lane. */
export interface ShotRegion {
  /** Position of the region in cut order (0-based). */
  readonly index: number
  /** Persisted cut id, or null for legacy cuts / the implicit shot. */
  readonly shotId: string | null
  /**
   * Always-present selection id: the persisted shot id when present,
   * otherwise the derived `shot-${index}`. Derived ids are presentation
   * addresses only; they are never written into the document.
   */
  readonly derivedId: string
  readonly startFrame: number
  /** Exclusive end: the next cut's frame, or the clip end for the last shot. */
  readonly endFrameExclusive: number
  /** Selected camera for the region, or null for the implicit shot. */
  readonly cameraId: string | null
  readonly name: string | null
  readonly groupId: string | null
  /** True only for the single no-cuts region covering the whole clip. */
  readonly implicit: boolean
  /** Zero-length region (a cut at `endFrame`, or equal adjacent starts). */
  readonly empty: boolean
}

function sortedCuts(clip: AnimationClip): CameraCut[] {
  return [...(clip.cameraCuts ?? [])].sort((a, b) => a.frame - b.frame)
}

/**
 * Derive the half-open shot regions of a clip from its cut lane. No cuts
 * means one implicit shot over `[0, endFrame)` with no camera selection.
 */
export function deriveShotRegions(clip: AnimationClip): ShotRegion[] {
  const cuts = sortedCuts(clip)
  if (cuts.length === 0) {
    return [
      {
        index: 0,
        shotId: null,
        derivedId: 'shot-0',
        startFrame: 0,
        endFrameExclusive: clip.endFrame,
        cameraId: null,
        name: null,
        groupId: null,
        implicit: true,
        empty: clip.endFrame === 0,
      },
    ]
  }
  return cuts.map((cut, index) => {
    const startFrame = cut.frame
    const endFrameExclusive =
      index + 1 < cuts.length ? cuts[index + 1].frame : clip.endFrame
    const shotId = cut.id ?? null
    return {
      index,
      shotId,
      derivedId: shotId ?? `shot-${index}`,
      startFrame,
      endFrameExclusive,
      cameraId: cut.cameraId,
      name: cut.name ?? null,
      groupId: cut.groupId ?? null,
      implicit: false,
      empty: endFrameExclusive <= startFrame,
    }
  })
}

/**
 * Resolve a region by persisted shot id first, then derived id. Returns
 * undefined when neither matches (derived ids collide with a persisted id
 * of the same spelling only by user choice; persisted wins).
 */
export function resolveShotRegion(
  regions: readonly ShotRegion[],
  shotIdOrDerivedId: string,
): ShotRegion | undefined {
  return (
    regions.find((region) => region.shotId === shotIdOrDerivedId) ??
    regions.find((region) => region.derivedId === shotIdOrDerivedId)
  )
}

/**
 * The region containing `frame` under half-open semantics. The terminal
 * frame (`endFrame`) resolves to the last region — terminal sampling is
 * separate from the sampled ranges, so it never starts a sampled shot
 * unless an explicit cut at `endFrame` made that terminal region (which
 * is then last anyway).
 */
export function shotRegionAtFrame(
  regions: readonly ShotRegion[],
  frame: number,
  endFrame: number,
): ShotRegion {
  if (regions.length === 0) {
    // Defensive: deriveShotRegions never returns empty; keep total.
    return {
      index: 0,
      shotId: null,
      derivedId: 'shot-0',
      startFrame: 0,
      endFrameExclusive: endFrame,
      cameraId: null,
      name: null,
      groupId: null,
      implicit: true,
      empty: endFrame === 0,
    }
  }
  if (frame >= endFrame) return regions[regions.length - 1]
  if (frame <= 0) return regions[0]
  return (
    regions.find(
      (region) => frame >= region.startFrame && frame < region.endFrameExclusive,
    ) ?? regions[regions.length - 1]
  )
}

/** Deterministic default shot id for a cut position. */
export function defaultShotId(clipId: string, index: number): string {
  return `${clipId}-shot-${index}`
}

function uniqueShotId(candidate: string, taken: ReadonlySet<string>): string {
  if (!taken.has(candidate)) return candidate
  for (let suffix = 2; ; suffix += 1) {
    const next = `${candidate}-${suffix}`
    if (!taken.has(next)) return next
  }
}

/**
 * Return a copy of the clip with a persistent shot id assigned to every
 * cut that lacks one. Existing ids are never rewritten; generated ids are
 * deterministic for the given clip (`${clip.id}-shot-${index}`, suffixed
 * `-2`, `-3`, … on collision) unless `makeId` supplies its own. A factory
 * returning a blank id is a programmer error and throws, like the
 * time-owner registry's malformed-remapper guard.
 */
export function ensureShotCutIds(
  clip: AnimationClip,
  makeId?: (index: number, cut: CameraCut) => string,
): AnimationClip {
  const taken = new Set<string>()
  for (const cut of clip.cameraCuts ?? []) {
    if (cut.id !== undefined) taken.add(cut.id)
  }
  const next = cloneAnimationClips([clip])[0]
  if ((clip.cameraCuts ?? []).length === 0) return next
  next.cameraCuts = (clip.cameraCuts ?? []).map((cut, index) => {
    if (cut.id !== undefined) return { ...cut }
    const candidate = makeId?.(index, cut) ?? defaultShotId(clip.id, index)
    if (typeof candidate !== 'string' || candidate.trim().length === 0) {
      throw new Error(
        `shot id factory returned an empty id for cut ${index} of clip "${clip.id}"`,
      )
    }
    const id = uniqueShotId(candidate, taken)
    taken.add(id)
    return { ...cut, id }
  })
  return next
}

/** Result of one pure shot edit (split/rename/group). */
export interface ShotEditResult {
  readonly ok: boolean
  readonly errors: readonly string[]
  /** Replacement clip when `ok`; null whenever `errors` is non-empty. */
  readonly nextClip: AnimationClip | null
  /** Persisted shot id the edit created or addressed, when resolved. */
  readonly shotId?: string
}

function shotEditError(errors: string[], message: string, shotId?: string): ShotEditResult {
  errors.push(message)
  return { ok: false, errors, nextClip: null, ...(shotId === undefined ? {} : { shotId }) }
}

/** Failure result for errors already collected above (no extra message). */
function shotEditFailure(errors: string[], shotId?: string): ShotEditResult {
  return { ok: false, errors, nextClip: null, ...(shotId === undefined ? {} : { shotId }) }
}

function isBlankText(value: unknown): boolean {
  return typeof value !== 'string' || value.trim().length === 0
}

/**
 * Split the region containing `atFrame` by inserting a cut there. The new
 * half keeps the containing region's camera (and grouping) unless
 * `cameraId`/`groupId` override; `name` names the new half. Splitting the
 * implicit no-cuts shot also creates the frame-0 cut (`baseCameraId` falls
 * back to `cameraId`). Splitting at `endFrame` is allowed and derives the
 * zero-length terminal region. Pure: returns the replacement clip.
 */
export function splitShotRegion(
  clip: AnimationClip,
  options: {
    readonly atFrame: number
    readonly cameraId?: string
    readonly newShotId?: string
    readonly name?: string
    readonly groupId?: string
    readonly baseShotId?: string
    readonly baseCameraId?: string
  },
): ShotEditResult {
  const errors: string[] = []
  const { atFrame } = options
  if (!Number.isSafeInteger(atFrame) || atFrame < 0 || atFrame > clip.endFrame) {
    return shotEditError(
      errors,
      `split frame ${String(atFrame)} must be an integer within 0-${clip.endFrame} for clip "${clip.id}"`,
    )
  }
  const cuts = sortedCuts(clip)
  if (cuts.some((cut) => cut.frame === atFrame)) {
    return shotEditError(errors, `frame ${atFrame} already has a camera cut in clip "${clip.id}"`)
  }
  if (options.name !== undefined && isBlankText(options.name)) {
    errors.push('split shot name must be non-blank text when supplied')
  }
  if (options.groupId !== undefined && isBlankText(options.groupId)) {
    errors.push('split shot group id must be non-blank text when supplied')
  }
  if (options.newShotId !== undefined && isBlankText(options.newShotId)) {
    errors.push('new shot id must be non-blank text when supplied')
  }
  if (options.baseShotId !== undefined && isBlankText(options.baseShotId)) {
    errors.push('base shot id must be non-blank text when supplied')
  }
  const taken = new Set<string>()
  for (const cut of cuts) if (cut.id !== undefined) taken.add(cut.id)

  const regions = deriveShotRegions(clip)
  const containing = shotRegionAtFrame(regions, atFrame, clip.endFrame)
  const nextClip = cloneAnimationClips([clip])[0]

  if (cuts.length === 0) {
    const baseCameraId = options.baseCameraId ?? options.cameraId
    if (baseCameraId === undefined || isBlankText(baseCameraId)) {
      errors.push(
        `splitting the implicit shot of clip "${clip.id}" needs a cameraId (or baseCameraId) for the frame-0 cut`,
      )
    }
    if (options.cameraId !== undefined && isBlankText(options.cameraId)) {
      errors.push('split camera id must be non-blank text when supplied')
    }
    const splitCameraId = options.cameraId ?? baseCameraId
    const newShotId = options.newShotId ?? `${clip.id}-shot-${atFrame}`
    const baseShotId = options.baseShotId ?? defaultShotId(clip.id, 0)
    if (taken.has(newShotId)) {
      errors.push(`shot id "${newShotId}" already exists in clip "${clip.id}"; supply a distinct newShotId`)
    }
    if (taken.has(baseShotId) || baseShotId === newShotId) {
      errors.push(`base shot id "${baseShotId}" collides with an existing or the new shot id; supply a distinct baseShotId`)
    }
    if (errors.length > 0) return shotEditFailure(errors, newShotId)
    const baseCut: CameraCut = {
      frame: 0,
      cameraId: baseCameraId as string,
      id: baseShotId,
    }
    if (atFrame === 0) {
      nextClip.cameraCuts = [
        {
          frame: 0,
          cameraId: splitCameraId as string,
          id: newShotId,
          ...(options.name === undefined ? {} : { name: options.name }),
          ...(options.groupId === undefined ? {} : { groupId: options.groupId }),
        },
      ]
      return { ok: true, errors, nextClip, shotId: newShotId }
    }
    nextClip.cameraCuts = [
      baseCut,
      {
        frame: atFrame,
        cameraId: splitCameraId as string,
        id: newShotId,
        ...(options.name === undefined ? {} : { name: options.name }),
        ...(options.groupId === undefined ? {} : { groupId: options.groupId }),
      },
    ]
    return { ok: true, errors, nextClip, shotId: newShotId }
  }

  const cameraId = options.cameraId ?? containing.cameraId
  if (cameraId === null || cameraId === undefined || isBlankText(cameraId)) {
    errors.push(`splitting shot at frame ${atFrame} in clip "${clip.id}" needs a cameraId`)
  }
  if (options.cameraId !== undefined && isBlankText(options.cameraId)) {
    errors.push('split camera id must be non-blank text when supplied')
  }
  const newShotId = options.newShotId ?? `${clip.id}-shot-${atFrame}`
  if (taken.has(newShotId)) {
    errors.push(`shot id "${newShotId}" already exists in clip "${clip.id}"; supply a distinct newShotId`)
  }
  if (errors.length > 0) return shotEditFailure(errors, newShotId)
  const groupId = options.groupId ?? containing.groupId ?? undefined
  const inserted: CameraCut = {
    frame: atFrame,
    cameraId: cameraId as string,
    id: newShotId,
    ...(options.name === undefined ? {} : { name: options.name }),
    ...(groupId === undefined ? {} : { groupId }),
  }
  nextClip.cameraCuts = [...cuts.map((cut) => ({ ...cut })), inserted].sort(
    (a, b) => a.frame - b.frame,
  )
  return { ok: true, errors, nextClip, shotId: newShotId }
}

function withCutMetadata(
  clip: AnimationClip,
  shotId: string,
  apply: (cut: CameraCut) => CameraCut,
): ShotEditResult {
  const cuts = clip.cameraCuts ?? []
  const index = cuts.findIndex((cut) => cut.id === shotId)
  if (index < 0) {
    const known = cuts.flatMap((cut) => (cut.id === undefined ? [] : [cut.id]))
    return shotEditError(
      cuts.length === 0
        ? [`clip "${clip.id}" has no cuts, so shot "${shotId}" has no persisted id to address; ensure shot ids first`]
        : [`unknown shot id "${shotId}" in clip "${clip.id}" (known shots: ${known.join(', ') || 'none'})`],
      shotId,
    )
  }
  const nextClip = cloneAnimationClips([clip])[0]
  const nextCuts = (nextClip.cameraCuts ?? []).map((cut) =>
    cut.id === shotId ? apply(cut) : cut,
  )
  nextClip.cameraCuts = nextCuts
  return { ok: true, errors: [], nextClip, shotId }
}

/**
 * Rename one persisted shot. `name` null (or blank) clears the name so the
 * cut omits the field again; other names are stored trimmed.
 */
export function renameShotRegion(
  clip: AnimationClip,
  shotId: string,
  name: string | null,
): ShotEditResult {
  if (name !== null && typeof name === 'string' && name.trim().length === 0) {
    name = null
  }
  const trimmed = name === null ? null : name.trim()
  return withCutMetadata(clip, shotId, (cut) => {
    const { name: _old, ...rest } = cut
    void _old
    return trimmed === null ? rest : { ...rest, name: trimmed }
  })
}

/**
 * Set (or clear, with null) the grouping label of one persisted shot.
 * Grouping is organizational only and never changes ranges or cameras.
 */
export function setShotGroup(
  clip: AnimationClip,
  shotId: string,
  groupId: string | null,
): ShotEditResult {
  if (groupId !== null && typeof groupId === 'string' && groupId.trim().length === 0) {
    groupId = null
  }
  const trimmed = groupId === null ? null : groupId.trim()
  return withCutMetadata(clip, shotId, (cut) => {
    const { groupId: _old, ...rest } = cut
    void _old
    return trimmed === null ? rest : { ...rest, groupId: trimmed }
  })
}

// ---------------------------------------------------------------------------
// Reorder: piecewise translation over every participating lane.
// ---------------------------------------------------------------------------

export type ShotReorderIssueCode =
  | 'invalid-clip'
  | 'missing-shot-id'
  | 'not-a-permutation'
  | 'unknown-shot'
  | 'empty-shot-reorder'
  | 'frame-out-of-range'
  | 'hold-crosses-shot-boundary'
  | 'crossing-eased-segment'
  | 'hold-out-of-range'
  | 'key-collision'
  | 'over-budget'

export interface ShotReorderIssue {
  readonly code: ShotReorderIssueCode
  readonly message: string
  readonly laneId?: string
  readonly sourceFrame?: number
  readonly targetFrame?: number
}

export interface ShotBoundaryChange {
  readonly shotId: string
  readonly fromStartFrame: number
  readonly toStartFrame: number
  readonly fromEndFrameExclusive: number
  readonly toEndFrameExclusive: number
}

export interface ShotReorderCollision {
  readonly laneId: string
  readonly targetFrame: number
  readonly sourceFrames: readonly number[]
}

export interface ShotReorderPlan {
  readonly ok: boolean
  readonly clipId: string
  /** Resolved shot order (persisted ids) after the reorder. */
  readonly order: readonly string[]
  readonly errors: readonly ShotReorderIssue[]
  readonly omittedErrorCount: number
  readonly warnings: readonly ShotReorderIssue[]
  readonly collisions: readonly ShotReorderCollision[]
  readonly omittedCollisionCount: number
  /** Per-shot before/after ranges, in the new order (boundary preview). */
  readonly boundaryChanges: readonly ShotBoundaryChange[]
  readonly movedKeyCount: number
  readonly nextClip: AnimationClip | null
}

function reorderFailure(
  clipId: string,
  order: readonly string[],
  errors: ShotReorderIssue[],
  boundaryChanges: readonly ShotBoundaryChange[] = [],
): ShotReorderPlan {
  const listed = errors.slice(0, MAX_SHOT_REORDER_ISSUES)
  return {
    ok: false,
    clipId,
    order,
    errors: listed,
    omittedErrorCount: errors.length - listed.length,
    warnings: [],
    collisions: [],
    omittedCollisionCount: 0,
    boundaryChanges,
    movedKeyCount: 0,
    nextClip: null,
  }
}

/**
 * Plan moving whole shots to a new order. Each region's content translates
 * as one piece over every lane; cut ids/names/groups travel with their
 * shot, so a repeated camera keeps distinct shot identities. The terminal
 * frame key of the last shot maps to that shot's new end. Collisions
 * (distinct keys landing on one lane frame — e.g. a terminal key meeting
 * the following shot's first key), holds crossing a shot boundary, a
 * zero-length shot moved interior, out-of-range frames and over-budget
 * moves refuse with named issues; eased segments crossing a boundary are
 * warned (they retime piecewise). Pure: the input clip is never mutated.
 */
export function planShotReorder(
  clip: AnimationClip,
  orderedShotIds: readonly string[],
): ShotReorderPlan {
  const clipId = clip?.id ?? ''
  const regions = deriveShotRegions(clip)
  if (regions.length <= 1) {
    const order = regions.flatMap((r) => (r.shotId === null ? [] : [r.shotId]))
    return {
      ok: true,
      clipId,
      order,
      errors: [],
      omittedErrorCount: 0,
      warnings: [],
      collisions: [],
      omittedCollisionCount: 0,
      boundaryChanges: regions.map((r) => ({
        shotId: r.shotId ?? r.derivedId,
        fromStartFrame: r.startFrame,
        toStartFrame: r.startFrame,
        fromEndFrameExclusive: r.endFrameExclusive,
        toEndFrameExclusive: r.endFrameExclusive,
      })),
      movedKeyCount: 0,
      nextClip: cloneAnimationClips([clip])[0],
    }
  }

  const errors: ShotReorderIssue[] = []
  const missing = regions.filter((r) => r.shotId === null)
  if (missing.length > 0) {
    errors.push({
      code: 'missing-shot-id',
      message: `clip "${clipId}" shot(s) at index ${missing.map((r) => r.index).join(', ')} have no persisted shot id; call ensureShotCutIds before reordering`,
    })
    return reorderFailure(clipId, orderedShotIds, errors)
  }
  const shotIds = regions.map((r) => r.shotId as string)
  const seenOrder = new Set<string>()
  for (const id of orderedShotIds) {
    if (!shotIds.includes(id)) {
      errors.push({ code: 'unknown-shot', message: `unknown shot id "${id}" for clip "${clipId}"` })
    }
    if (seenOrder.has(id)) {
      errors.push({ code: 'not-a-permutation', message: `shot id "${id}" appears twice in the requested order` })
    }
    seenOrder.add(id)
  }
  if (orderedShotIds.length !== shotIds.length) {
    errors.push({
      code: 'not-a-permutation',
      message: `reorder must name every shot exactly once (${shotIds.length} shots, ${orderedShotIds.length} ids given)`,
    })
  }
  if (errors.length > 0) return reorderFailure(clipId, orderedShotIds, errors)

  const byId = new Map(regions.map((r) => [r.shotId as string, r]))
  const ordered = orderedShotIds.map((id) => byId.get(id) as ShotRegion)
  const newStartByShotId = new Map<string, number>()
  let cursor = 0
  for (const region of ordered) {
    newStartByShotId.set(region.shotId as string, cursor)
    cursor += region.endFrameExclusive - region.startFrame
  }
  const boundaryChanges: ShotBoundaryChange[] = ordered.map((region) => {
    const toStart = newStartByShotId.get(region.shotId as string) as number
    return {
      shotId: region.shotId as string,
      fromStartFrame: region.startFrame,
      toStartFrame: toStart,
      fromEndFrameExclusive: region.endFrameExclusive,
      toEndFrameExclusive: toStart + (region.endFrameExclusive - region.startFrame),
    }
  })
  ordered.forEach((region, position) => {
    if (region.empty && position !== ordered.length - 1) {
      errors.push({
        code: 'empty-shot-reorder',
        message: `zero-length shot "${region.shotId}" at frame ${region.startFrame}${
          region.startFrame === clip.endFrame ? ' (terminal cut)' : ''
        } cannot move interior: its cut would collide with the following shot's cut`,
      })
    }
  })

  const regionIndexAt = (frame: number): number => {
    if (frame >= clip.endFrame) return regions.length - 1
    const found = regions.findIndex(
      (r) => frame >= r.startFrame && frame < r.endFrameExclusive,
    )
    return found < 0 ? regions.length - 1 : found
  }
  const mapFrame = (frame: number): number => {
    if (frame === clip.endFrame) {
      const last = regions[regions.length - 1]
      return (
        (newStartByShotId.get(last.shotId as string) as number) +
        (last.endFrameExclusive - last.startFrame)
      )
    }
    const region = regions[regionIndexAt(frame)]
    return (newStartByShotId.get(region.shotId as string) as number) + (frame - region.startFrame)
  }

  // Frame-range scan + hold/eased crossing checks, per lane.
  const warnings: ShotReorderIssue[] = []
  let crossingEased = 0
  const scanFrames = (laneId: string, frames: readonly number[]): void => {
    for (const frame of frames) {
      if (!Number.isSafeInteger(frame) || frame < 0 || frame > clip.endFrame) {
        errors.push({
          code: 'frame-out-of-range',
          laneId,
          sourceFrame: frame,
          message: `lane "${laneId}" on clip "${clipId}" carries frame ${String(frame)} outside 0-${clip.endFrame}`,
        })
      }
    }
  }
  for (const track of clip.tracks ?? []) {
    scanFrames(`pose:${track.nodeId}`, track.keys.map((k) => k.frame))
  }
  for (const track of clip.cameraTracks ?? []) {
    const laneId = `camera:${track.cameraId}`
    scanFrames(laneId, track.keys.map((k) => k.frame))
    track.keys.forEach((key, keyIndex) => {
      if (key.hold !== undefined) {
        const holdEnd = key.frame + key.hold
        if (!Number.isFinite(key.hold) || holdEnd > clip.endFrame) {
          errors.push({
            code: 'hold-out-of-range',
            laneId,
            sourceFrame: key.frame,
            message: `camera key at frame ${key.frame} on lane "${laneId}" holds past the clip end (${key.hold})`,
          })
        } else if (regionIndexAt(key.frame) !== regionIndexAt(holdEnd) && holdEnd !== key.frame) {
          // A hold ending exactly at endFrame stays inside the last region
          // via the terminal rule; regionIndexAt(endFrame) is last too.
          errors.push({
            code: 'hold-crosses-shot-boundary',
            laneId,
            sourceFrame: key.frame,
            message: `camera hold at frame ${key.frame} on lane "${laneId}" crosses a shot boundary; reorder would split the held pose across shots`,
          })
        }
      }
      const next = track.keys[keyIndex + 1]
      if (key.easing === 'eased' && next !== undefined && regionIndexAt(key.frame) !== regionIndexAt(next.frame)) {
        crossingEased += 1
      }
    })
  }
  for (const lane of clip.propertyTracks ?? []) {
    const laneId = `property:${lane.targetKind}:${lane.targetId}:${lane.property}`
    scanFrames(laneId, lane.keys.map((k) => k.frame))
    lane.keys.forEach((key, keyIndex) => {
      const next = lane.keys[keyIndex + 1]
      if (key.easing === 'eased' && next !== undefined && regionIndexAt(key.frame) !== regionIndexAt(next.frame)) {
        crossingEased += 1
      }
    })
  }
  scanFrames('camera-cuts', (clip.cameraCuts ?? []).map((c) => c.frame))
  for (const marker of clip.markers ?? []) scanFrames(`marker:${marker.id}`, [marker.frame])
  const textureFrames = new Map<string, number[]>()
  for (const key of clip.textureKeys ?? []) {
    const frames = textureFrames.get(key.textureId) ?? []
    frames.push(key.frame)
    textureFrames.set(key.textureId, frames)
  }
  for (const [textureId, frames] of textureFrames) scanFrames(`texture:${textureId}`, frames)
  if (crossingEased > 0) {
    warnings.push({
      code: 'crossing-eased-segment',
      message: `${crossingEased} eased segment(s) cross shot boundaries and will retime piecewise under the reorder`,
    })
  }
  if (errors.length > 0) {
    const failure = reorderFailure(clipId, orderedShotIds, errors, boundaryChanges)
    return { ...failure, warnings }
  }

  // Collision detection on distinct-frame lanes + moved-key budget.
  const collisions: ShotReorderCollision[] = []
  let movedKeyCount = 0
  const checkLane = (laneId: string, frames: readonly number[]): void => {
    const byTarget = new Map<number, number[]>()
    for (const frame of frames) {
      const target = mapFrame(frame)
      if (target !== frame) movedKeyCount += 1
      const sources = byTarget.get(target) ?? []
      if (!sources.includes(frame)) sources.push(frame)
      byTarget.set(target, sources)
    }
    for (const [targetFrame, sourceFrames] of byTarget) {
      if (sourceFrames.length > 1) {
        collisions.push({ laneId, targetFrame, sourceFrames: [...sourceFrames].sort((a, b) => a - b) })
      }
    }
  }
  for (const track of clip.tracks ?? []) checkLane(`pose:${track.nodeId}`, track.keys.map((k) => k.frame))
  for (const track of clip.cameraTracks ?? []) checkLane(`camera:${track.cameraId}`, track.keys.map((k) => k.frame))
  for (const lane of clip.propertyTracks ?? []) {
    checkLane(`property:${lane.targetKind}:${lane.targetId}:${lane.property}`, lane.keys.map((k) => k.frame))
  }
  for (const [textureId, frames] of textureFrames) checkLane(`texture:${textureId}`, frames)
  for (const cut of clip.cameraCuts ?? []) {
    if (mapFrame(cut.frame) !== cut.frame) movedKeyCount += 1
  }
  for (const marker of clip.markers ?? []) {
    if (mapFrame(marker.frame) !== marker.frame) movedKeyCount += 1
  }
  if (collisions.length > 0) {
    errors.push({
      code: 'key-collision',
      message: `${collisions.length} lane frame collision(s) under the reorder on clip "${clipId}"; see collisions`,
    })
  }
  if (movedKeyCount > MAX_TIME_REMAP_MOVED_KEYS) {
    errors.push({
      code: 'over-budget',
      message: `reorder would move ${movedKeyCount} keys on clip "${clipId}", over the ${MAX_TIME_REMAP_MOVED_KEYS} moved-key budget`,
    })
  }
  if (errors.length > 0) {
    const failure = reorderFailure(clipId, orderedShotIds, errors, boundaryChanges)
    return {
      ...failure,
      warnings,
      collisions: collisions.slice(0, MAX_SHOT_REORDER_ISSUES),
      omittedCollisionCount: Math.max(0, collisions.length - MAX_SHOT_REORDER_ISSUES),
    }
  }

  const nextClip = cloneAnimationClips([clip])[0]
  nextClip.tracks = (clip.tracks ?? []).map((track) => ({
    nodeId: track.nodeId,
    keys: track.keys
      .map((key) => ({
        ...key,
        frame: mapFrame(key.frame),
        position: { ...key.position },
        rotation: { ...key.rotation },
        ...(key.scale === undefined ? {} : { scale: { ...key.scale } }),
      }))
      .sort((a, b) => a.frame - b.frame),
  }))
  if (clip.cameraTracks !== undefined) {
    nextClip.cameraTracks = clip.cameraTracks.map((track) => ({
      cameraId: track.cameraId,
      keys: track.keys
        .map((key) => {
          const frame = mapFrame(key.frame)
          return {
            ...key,
            frame,
            eye: { ...key.eye },
            rotation: { ...key.rotation },
            ...(key.shift === undefined ? {} : { shift: { ...key.shift } }),
            ...(key.hold === undefined
              ? {}
              : { hold: mapFrame(key.frame + key.hold) - frame }),
          }
        })
        .sort((a, b) => a.frame - b.frame),
    }))
  }
  nextClip.cameraCuts = ordered.map((region) => {
    const cut: CameraCut = {
      frame: newStartByShotId.get(region.shotId as string) as number,
      cameraId: region.cameraId as string,
      id: region.shotId as string,
      ...(region.name === null ? {} : { name: region.name }),
      ...(region.groupId === null ? {} : { groupId: region.groupId }),
    }
    return cut
  })
  if ((clip.markers?.length ?? 0) > 0) {
    nextClip.markers = (clip.markers ?? []).map((marker) => ({
      ...marker,
      frame: mapFrame(marker.frame),
    }))
  }
  if ((clip.textureKeys?.length ?? 0) > 0) {
    nextClip.textureKeys = (clip.textureKeys ?? []).map((key) => ({
      ...key,
      frame: mapFrame(key.frame),
    }))
  }
  if ((clip.propertyTracks?.length ?? 0) > 0) {
    nextClip.propertyTracks = (clip.propertyTracks ?? []).map((lane) => ({
      ...lane,
      keys: lane.keys
        .map((key) => ({ ...key, frame: mapFrame(key.frame), value: clonePropertyValue(key.value) }))
        .sort((a, b) => a.frame - b.frame),
    }))
  }

  return {
    ok: true,
    clipId,
    order: [...orderedShotIds],
    errors: [],
    omittedErrorCount: 0,
    warnings,
    collisions: [],
    omittedCollisionCount: 0,
    boundaryChanges,
    movedKeyCount,
    nextClip,
  }
}

// ---------------------------------------------------------------------------
// Stretch / rate conversion previews — thin adapters over the M04 planner.
// ---------------------------------------------------------------------------

/** Dry-run result of stretching one shot, delegating all math to M04. */
export interface ShotStretchPlan {
  readonly ok: boolean
  readonly shotId: string
  readonly startFrame: number
  readonly endFrameExclusive: number
  readonly durationFrames: number
  readonly errors: readonly string[]
  readonly plan: TimeRemapPlan | null
}

/**
 * Preview stretching one shot region to `durationFrames` at the clip's own
 * rate, via the landed M04 planner (`stretch-interval` over the region).
 * Scope/locks/registry follow `TimeRemapOptions` exactly — no remap math
 * is duplicated here. Apply by committing `plan.nextClip` as one edit.
 */
export function planShotStretch(
  clip: AnimationClip,
  shotIdOrDerivedId: string,
  durationFrames: number,
  options: TimeRemapOptions = {},
): ShotStretchPlan {
  const regions = deriveShotRegions(clip)
  const region = resolveShotRegion(regions, shotIdOrDerivedId)
  if (region === undefined) {
    return {
      ok: false,
      shotId: shotIdOrDerivedId,
      startFrame: 0,
      endFrameExclusive: 0,
      durationFrames,
      errors: [`unknown shot "${shotIdOrDerivedId}" in clip "${clip.id}"`],
      plan: null,
    }
  }
  const shotId = region.shotId ?? region.derivedId
  if (region.empty) {
    return {
      ok: false,
      shotId,
      startFrame: region.startFrame,
      endFrameExclusive: region.endFrameExclusive,
      durationFrames,
      errors: [`shot "${shotId}" in clip "${clip.id}" is zero-length (frames ${region.startFrame}-${region.endFrameExclusive}); it cannot be stretched`],
      plan: null,
    }
  }
  if (!Number.isSafeInteger(durationFrames) || durationFrames <= 0) {
    return {
      ok: false,
      shotId,
      startFrame: region.startFrame,
      endFrameExclusive: region.endFrameExclusive,
      durationFrames,
      errors: [`stretch duration must be a positive integer frame count; received ${String(durationFrames)}`],
      plan: null,
    }
  }
  const plan = planTimeRemap(
    clip,
    {
      kind: 'stretch-interval',
      startFrame: region.startFrame,
      endFrameExclusive: region.endFrameExclusive,
      durationFrames,
    },
    options,
  )
  return {
    ok: plan.ok,
    shotId,
    startFrame: region.startFrame,
    endFrameExclusive: region.endFrameExclusive,
    durationFrames,
    errors: plan.errors.map((issue) => issue.message),
    plan,
  }
}

/** Dry-run result of a duration-preserving rate conversion over one clip. */
export interface ClipRateConversionPlan {
  readonly ok: boolean
  readonly targetFps: number
  readonly errors: readonly string[]
  readonly plan: TimeRemapPlan | null
}

/**
 * Preview converting the whole clip clock to `targetFps` (duration in
 * seconds preserved), via the landed M04 planner's `convert-fps`
 * operation. FPS conversion always spans every lane — the planner refuses
 * a selected scope — so no scope is accepted here.
 */
export function planClipRateConversion(
  clip: AnimationClip,
  targetFps: ClipFps,
  options: Omit<TimeRemapOptions, 'scope'> = {},
): ClipRateConversionPlan {
  if (!isSupportedClipFps(targetFps)) {
    return {
      ok: false,
      targetFps,
      errors: [`target fps must be one of 24, 30, 48, 60; received ${String(targetFps)}`],
      plan: null,
    }
  }
  const plan = planTimeRemap(clip, { kind: 'convert-fps', targetFps }, options)
  return {
    ok: plan.ok,
    targetFps,
    errors: plan.errors.map((issue) => issue.message),
    plan,
  }
}
