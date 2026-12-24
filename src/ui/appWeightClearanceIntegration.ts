/**
 * App wiring helpers for W1 WeightAuthoringPanel + A2 AnimatedClearanceReviewPanel.
 * Pure (except commitWeightEdit's single session.apply): preview/cancel and
 * clearance runs never mutate the document; jumps only plan frame/selection.
 */
import type { ProjectDocument } from '../editor/document'
import type { AnimationClip } from '../editor/animationTypes'
import type { DocumentEdit, EditorSession } from '../editor/session'
import { skinRecordFor } from '../editor/partSkin'
import {
  jointSegmentsForPart,
  type JointSegment,
  type MirrorPair,
} from '../editor/weightAuthoring'
import {
  reviewAnimatedClearance,
  assertAnimatedClearanceFresh,
  AnimatedClearanceError,
  type AnimatedClearanceReview,
  type AnimatedClearanceSpec,
} from '../editor/animatedClearanceReview'

// ── W1 ──────────────────────────────────────────────────────────────────────

export interface WeightAuthoringTarget {
  readonly partId: string | null
  readonly source: 'selected' | 'fallback' | 'none'
  readonly reason: string | null
  /** Union of Shape-mode corner ids and Animate transient ids, filtered to target mesh. */
  readonly selectedVertexIds: readonly string[]
  /** Transient (Animate-reachable) ids only, filtered to target mesh. */
  readonly transientVertexIds: readonly string[]
  /** All vertices of target part that have skin rows (mesh order). Source for select-all/range. */
  readonly allVertexIds: readonly string[]
  readonly segments: readonly JointSegment[]
}

export interface ResolveWeightTargetInput {
  readonly selectedPartIds?: readonly string[]
  readonly selectedCornerIds?: readonly string[]
  /** Animate-reachable transient vertex selection (no Shape mode needed). */
  readonly transientVertexIds?: readonly string[]
}

/** Skin-row vertex ids for a part in mesh order; [] when no skin/part. */
export function weightTargetVertexIds(document: ProjectDocument, partId: string | null): readonly string[] {
  if (partId === null) return []
  const record = skinRecordFor(document, partId)
  if (record === undefined) return []
  const rowIds = new Set(record.rows.map((r) => r.vertexId))
  const part = document.parts.find((p) => p.id === partId)
  return (part?.mesh.vertices.map((v) => v.id) ?? []).filter((id) => rowIds.has(id))
}

/** Select-all source for Animate transient selection. */
export function selectAllWeightVertices(document: ProjectDocument, partId: string | null): readonly string[] {
  return weightTargetVertexIds(document, partId)
}

/** Parse 1-based inclusive range "2-3" (or single "2") over `allIds`. */
export function parseWeightVertexRange(
  text: string,
  allIds: readonly string[],
): { readonly vertexIds: readonly string[]; readonly error: string | null } {
  const t = text.trim()
  if (t === '') return { vertexIds: [], error: null }
  const m = /^(\d+)(?:-(\d+))?$/.exec(t)
  if (!m) return { vertexIds: [], error: `Vertex range needs "start-end" 1-based indices (got "${t}").` }
  const start = Number(m[1]!)
  const end = m[2] !== undefined ? Number(m[2]) : start
  if (start < 1 || end < start || end > allIds.length) {
    return { vertexIds: [], error: `Vertex range ${start}-${end} is outside 1..${allIds.length}.` }
  }
  return { vertexIds: allIds.slice(start - 1, end), error: null }
}

/** Vertex ids from comma text, filtered to `allIds` when provided (unknown dropped + reported). */
export function parseWeightVertexSelection(
  text: string,
  allIds: readonly string[],
): { readonly vertexIds: readonly string[]; readonly unknownIds: readonly string[] } {
  const allowed = new Set(allIds)
  const parsed = parseLockedVertexIds(text)
  return {
    vertexIds: parsed.filter((id) => allowed.has(id)),
    unknownIds: parsed.filter((id) => !allowed.has(id)),
  }
}

export type LockedChannel = { readonly vertexId: string; readonly joint: string; readonly weight: number }

/** "v-elbow:elbow:0.6, v-tip:shoulder:0.25" → locked channels. Junk/negative = error. */
export function parseLockedChannelsText(
  text: string,
): { readonly channels: readonly LockedChannel[]; readonly error: string | null } {
  const channels: LockedChannel[] = []
  for (const part of text.split(',')) {
    const t = part.trim()
    if (t === '') continue
    const fields = t.split(':').map((s) => s.trim())
    if (fields.length !== 3 || fields.some((f) => f === '')) {
      return { channels: [], error: `Locked channels need "vertex:binding:weight" entries (got "${t}").` }
    }
    const weight = Number(fields[2])
    if (!Number.isFinite(weight) || weight < 0) {
      return { channels: [], error: `Locked weight for "${fields[0]}:${fields[1]}" must be a finite number >= 0.` }
    }
    channels.push({ vertexId: fields[0]!, joint: fields[1]!, weight })
  }
  return { channels, error: null }
}

export function formatLockedChannelsText(channels: readonly LockedChannel[]): string {
  return channels.map((c) => `${c.vertexId}:${c.joint}:${Number(c.weight.toFixed(4))}`).join(', ')
}

/** Drop transient selection + locks scoped to a previous part/project. Pure helper for tests/host effects. */
export function pruneWeightTransientSelection(
  transientVertexIds: readonly string[],
  allVertexIds: readonly string[],
): readonly string[] {
  const allowed = new Set(allVertexIds)
  return transientVertexIds.filter((id) => allowed.has(id))
}

const NO_SKINNED = 'Weight authoring unavailable: select a skinned part (no native skin in this project).'

/** Selected skinned part wins; else first skinned part (fallback, reason null
 *  but source flags it); else honest unavailable reason. Corner ids filtered
 *  to the target part's vertices. Segments derived from rest joints. */
export function resolveWeightAuthoringTarget(
  document: ProjectDocument,
  selectedNodeId: string | null,
  input: ResolveWeightTargetInput = {},
): WeightAuthoringTarget {
  const skinned = (id: string) => skinRecordFor(document, id) !== undefined
  const candidates: string[] = []
  if (selectedNodeId !== null) candidates.push(selectedNodeId)
  for (let i = (input.selectedPartIds?.length ?? 0) - 1; i >= 0; i -= 1) {
    candidates.push(input.selectedPartIds![i]!)
  }
  let partId: string | null = null
  let source: WeightAuthoringTarget['source'] = 'none'
  for (const id of candidates) {
    if (skinned(id)) { partId = id; source = 'selected'; break }
  }
  if (partId === null) {
    const first = document.parts.find((p) => skinned(p.id))
    if (first !== undefined) { partId = first.id; source = 'fallback' }
  }
  if (partId === null) {
    return { partId: null, source: 'none', reason: NO_SKINNED, selectedVertexIds: [], transientVertexIds: [], allVertexIds: [], segments: [] }
  }
  const allVertexIds = weightTargetVertexIds(document, partId)
  const vertexIds = new Set(
    document.parts.find((p) => p.id === partId)?.mesh.vertices.map((v) => v.id) ?? [],
  )
  const transientVertexIds = [...new Set(input.transientVertexIds ?? [])].filter((id) => vertexIds.has(id))
  const selectedVertexIds = [...new Set([...(input.selectedCornerIds ?? []), ...transientVertexIds])].filter((id) => vertexIds.has(id))
  return {
    partId, source, reason: null, selectedVertexIds, transientVertexIds, allVertexIds,
    segments: jointSegmentsForPart(document, partId),
  }
}

export function weightAuthoringDisabledReason(input: {
  readonly target: WeightAuthoringTarget
  readonly playing?: boolean
  readonly isEditing?: boolean
  readonly lockedPartIds?: ReadonlySet<string> | readonly string[]
}): string | null {
  if (input.target.partId === null) return input.target.reason ?? NO_SKINNED
  if (input.playing) return 'Weight authoring unavailable: stop playback first.'
  if (input.isEditing) return 'Weight authoring unavailable: finish the current edit first.'
  const locked = input.lockedPartIds === undefined
    ? false
    : input.lockedPartIds instanceof Set
      ? input.lockedPartIds.has(input.target.partId)
      : (input.lockedPartIds as readonly string[]).includes(input.target.partId)
  if (locked) return `Weight authoring unavailable: part "${input.target.partId}" is locked.`
  return null
}

/** "v-a, v-b" → ids (deduped, order kept). */
export function parseLockedVertexIds(text: string): readonly string[] {
  return [...new Set(text.split(',').map((s) => s.trim()).filter(Boolean))]
}

/** "src>target, src2>target2" → explicit mirror pairs; error text on junk. */
export function parseMirrorPairsText(
  text: string,
): { readonly pairs: readonly MirrorPair[]; readonly error: string | null } {
  const pairs: MirrorPair[] = []
  for (const part of text.split(',')) {
    const t = part.trim()
    if (t === '') continue
    const m = /^([A-Za-z0-9._-]+)\s*>\s*([A-Za-z0-9._-]+)$/.exec(t)
    if (!m) return { pairs: [], error: `Mirror pairs need "source>target" entries (got "${t}").` }
    pairs.push({ sourceVertexId: m[1]!, targetVertexId: m[2]! })
  }
  return { pairs, error: null }
}

/** "shoulder:shoulder, elbow:elbow" → binding map; error text on junk. */
export function parseMirrorBindingMapText(
  text: string,
): { readonly map: Readonly<Record<string, string>>; readonly error: string | null } {
  const map: Record<string, string> = {}
  for (const part of text.split(',')) {
    const t = part.trim()
    if (t === '') continue
    const m = /^([A-Za-z0-9._-]+)\s*:\s*([A-Za-z0-9._-]+)$/.exec(t)
    if (!m) return { map: {}, error: `Mirror binding map needs "from:to" entries (got "${t}").` }
    map[m[1]!] = m[2]!
  }
  return { map, error: null }
}

export interface WeightCommitResult {
  readonly applied: boolean
  readonly error: string | null
  readonly status: string
}

/** Exactly one session.apply(edit,label) = one undo step. Never retries on throw. */
export function commitWeightEdit(
  session: Pick<EditorSession, 'apply'>,
  edit: DocumentEdit,
  label: string,
): WeightCommitResult {
  try {
    const applied = session.apply(edit, label)
    return applied
      ? { applied: true, error: null, status: `${label} · Cmd/Ctrl+Z to undo` }
      : { applied: false, error: null, status: `${label} unchanged` }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Weight edit failed'
    return { applied: false, error: message, status: message }
  }
}

/** Cancel = drop host preview state only; document/revision untouched (pure). */
export function weightCancelStatus(): string {
  return 'Weight edit preview cancelled · project unchanged'
}

// ── A2 ──────────────────────────────────────────────────────────────────────

export const CLEARANCE_DEFAULT_BUDGET = {
  maxSamples: 128,
  maxPairFrames: 2048,
  maxPairs: 512,
  triangleBudget: 500_000,
  tolerance: 0,
  clearance: 0.01,
} as const

export type ClearanceRunResult =
  | { readonly kind: 'review'; readonly review: AnimatedClearanceReview }
  | { readonly kind: 'unavailable'; readonly reason: string }
  | { readonly kind: 'stale'; readonly reason: string }
  | { readonly kind: 'error'; readonly reason: string }

export function buildClearanceSpec(
  document: ProjectDocument,
  clip: AnimationClip | null,
  generation?: number | string,
): { readonly spec: AnimatedClearanceSpec } | { readonly reason: string } {
  if (clip === null) return { reason: 'Animated clearance unavailable: no active clip. Create or choose a clip first.' }
  if (!document.clips.some((c) => c.id === clip.id)) {
    return { reason: `Animated clearance unavailable: clip "${clip.id}" is not in this project.` }
  }
  if (document.parts.length < 2) {
    return { reason: 'Animated clearance unavailable: needs at least two parts to test.' }
  }
  const end = clip.endFrame
  const step = end <= 120 ? 1 : Math.ceil(end / 120)
  return {
    spec: {
      clipId: clip.id,
      start: 0,
      end,
      step,
      tolerance: CLEARANCE_DEFAULT_BUDGET.tolerance,
      clearance: CLEARANCE_DEFAULT_BUDGET.clearance,
      maxSamples: CLEARANCE_DEFAULT_BUDGET.maxSamples,
      maxPairFrames: CLEARANCE_DEFAULT_BUDGET.maxPairFrames,
      maxPairs: CLEARANCE_DEFAULT_BUDGET.maxPairs,
      triangleBudget: CLEARANCE_DEFAULT_BUDGET.triangleBudget,
      // keys / markers / seams / pose extremes included by reviewer defaults
      includeKeys: true,
      includeMarkers: true,
      includeSeams: true,
      includePoseExtremes: true,
      ...(generation !== undefined ? { generation } : {}),
    },
  }
}

/** Synchronous bounded review for the active clip; generation-pinned so a
 *  stale worker/result (generation moved on) is reported, never shown. */
export function runClearanceReviewForApp(
  document: ProjectDocument,
  clip: AnimationClip | null,
  generation?: number | string,
  isCurrent?: () => boolean,
): ClearanceRunResult {
  const built = buildClearanceSpec(document, clip, generation)
  if (!('spec' in built)) return { kind: 'unavailable', reason: built.reason }
  try {
    const review = reviewAnimatedClearance(document, built.spec, {
      expectedGeneration: generation,
      ...(isCurrent ? { isCurrent } : {}),
    })
    assertAnimatedClearanceFresh(review, generation)
    return { kind: 'review', review }
  } catch (error) {
    if (error instanceof AnimatedClearanceError && error.code === 'stale-generation') {
      return { kind: 'stale', reason: error.message }
    }
    const message = error instanceof Error ? error.message : 'Animated clearance review failed'
    return { kind: 'error', reason: message }
  }
}

export function clearanceRunStatus(result: ClearanceRunResult): string {
  switch (result.kind) {
    case 'review': {
      const r = result.review
      const unresolved = r.unresolvedContacts?.length ?? r.findings.filter((f) => f.kind === 'unresolved-contact').length
      const contactNote = unresolved > 0
        ? ` · ${unresolved} unresolved contact(s)${r.firstContact ? `, first at frame ${r.firstContact.frame}: ${r.firstContact.partIds.join(' + ')} gap ${r.firstContact.gapM.toFixed(4)} m` : ''} (not clear)`
        : ''
      const first = r.firstCollision !== null
        ? `First collision at frame ${r.firstCollision.frame}: ${r.firstCollision.partIds.join(' + ')}${contactNote}`
        : unresolved > 0
          ? `No collisions in tested range${contactNote}`
          : 'No collisions in tested range'
      return r.status === 'incomplete'
        ? `Animated clearance incomplete (not an all-clear) · ${first} · ${r.coverage.incompleteReasons.join('; ') || 'untested frames remain'}`
        : `Animated clearance complete · ${first}`
    }
    case 'unavailable': return result.reason
    case 'stale': return `Animated clearance result discarded (stale generation): ${result.reason}`
    case 'error': return `Animated clearance failed: ${result.reason}`
  }
}

export interface ClearanceJumpPlan {
  readonly frame: number
  readonly selectedPartIds: readonly string[]
  readonly selectedFaceIds: readonly string[]
}

/** Plan only: clamp frame to the clip, keep affected existing parts/faces.
 *  App applies via animationWorkspace.setFrame (rounds/pauses) + selection setters. */
export function planClearanceJump(
  document: ProjectDocument,
  clip: AnimationClip | null,
  frame: number,
  partIds: readonly string[],
  faceIds: readonly string[],
): ClearanceJumpPlan {
  const end = clip?.endFrame ?? 0
  const clamped = Number.isFinite(frame) ? Math.max(0, Math.min(end, frame)) : 0
  const partSet = new Set(document.parts.map((p) => p.id))
  const selectedPartIds = [...new Set(partIds)].filter((id) => partSet.has(id))
  const facesByPart = new Map(document.parts.map((p) => [p.id, new Set(p.mesh.faces.map((f) => f.id))]))
  const selectedFaceIds = [...new Set(faceIds)].filter((fid) =>
    selectedPartIds.some((pid) => facesByPart.get(pid)?.has(fid) ?? false),
  )
  return { frame: clamped, selectedPartIds, selectedFaceIds }
}

export function isClearanceGenerationCurrent(
  current: number | string | null | undefined,
  expected: number | string | undefined,
): boolean {
  return expected === undefined || current === expected
}
