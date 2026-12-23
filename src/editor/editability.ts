/**
 * Session-only part visibility and lock rules shared by the 3D and 2D editors.
 *
 * These flags deliberately live outside `ProjectDocument`: hiding or locking a
 * part never changes save, export or undo history, and reopening a project
 * starts with every part visible and unlocked. The helpers here are the single
 * source of truth for whether a part, face or group can be edited or painted.
 */

import type { PartRecord, ProjectDocument } from './document'
import { findNode } from './groupNodes'

/** Session-only view flags keyed by stable part id. */
export interface PartViewState {
  readonly hiddenPartIds: ReadonlySet<string>
  readonly lockedPartIds: ReadonlySet<string>
}

/** Empty view state: every part is visible and editable. */
export const EMPTY_PART_VIEW_STATE: PartViewState = {
  hiddenPartIds: new Set<string>(),
  lockedPartIds: new Set<string>(),
}

/** Build a view state from optional id collections. */
export function createPartViewState(options: {
  hiddenPartIds?: Iterable<string>
  lockedPartIds?: Iterable<string>
} = {}): PartViewState {
  return {
    hiddenPartIds: new Set(options.hiddenPartIds ?? []),
    lockedPartIds: new Set(options.lockedPartIds ?? []),
  }
}

/** Whether a part is hidden from the viewport, picking and UV guides. */
export function isPartHidden(
  partId: string,
  state: PartViewState,
): boolean {
  return state.hiddenPartIds.has(partId)
}

/** Whether a part is visible but protected from edits and paint. */
export function isPartLocked(
  partId: string,
  state: PartViewState,
): boolean {
  return state.lockedPartIds.has(partId)
}

/**
 * Whether a part accepts edits in either view. Hidden parts are not reachable
 * by picking and locked parts reject transforms, reshape actions, deletion and
 * every paint tool.
 */
export function isPartEditable(
  partId: string,
  state: PartViewState,
): boolean {
  return !isPartHidden(partId, state) && !isPartLocked(partId, state)
}

/** Find the part that owns a face id. */
export function findPartContainingFace(
  document: ProjectDocument,
  faceId: string,
): PartRecord | null {
  for (const part of document.parts) {
    if (part.mesh.faces.some((face) => face.id === faceId)) {
      return part
    }
  }
  return null
}

/** Whether a face belongs to a part that can receive paint edits. */
export function isFacePaintable(
  document: ProjectDocument,
  faceId: string,
  state: PartViewState,
): boolean {
  const part = findPartContainingFace(document, faceId)
  return part !== null && isPartEditable(part.id, state)
}

/**
 * Memoized locked-ancestor computation (per-frame rig masks call this for
 * every group joint; a naive per-group descendant rescan dominates).
 *
 * Cache identity is content-based, never reference-only:
 * - outer key: the `ProjectDocument` object itself, held in a `WeakMap` so a
 *   replaced/discarded document releases its entry (no global leak, and a new
 *   document object never inherits another document's result);
 * - hierarchy fingerprint: ordered `[groupId, parentGroupId]` pairs followed
 *   by `[partId, parentGroupId]` pairs, recomputed and compared on every
 *   call, so in-place hierarchy mutation on the same document object (or a
 *   replacement array) invalidates all profiles for that document;
 * - profile key: the locked-part ids sorted and JSON-encoded, so a fresh
 *   `Set`/array with the same contents hits, while lock/unlock (including
 *   mutating a passed-in `Set` in place) misses.
 * Per document at most {@link MAX_LOCKED_GROUP_PROFILES} profiles are kept
 * (least-recently-used evicted). The returned set is shared cache state:
 * callers must treat it as read-only.
 */
const MAX_LOCKED_GROUP_PROFILES = 8

interface LockedGroupCacheEntry {
  readonly fingerprint: readonly (string | null)[]
  readonly profiles: Map<string, ReadonlySet<string>>
}

const lockedGroupCache = new WeakMap<ProjectDocument, LockedGroupCacheEntry>()

function hierarchyFingerprint(
  document: ProjectDocument,
): (string | null)[] {
  const pairs: (string | null)[] = []
  for (const group of document.groups) {
    pairs.push(group.id, group.parentGroupId)
  }
  pairs.push(null)
  for (const part of document.parts) {
    pairs.push(part.id, part.parentGroupId)
  }
  return pairs
}

function sameFingerprint(
  a: readonly (string | null)[],
  b: readonly (string | null)[],
): boolean {
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false
  }
  return true
}

function computeLockedGroupIds(
  document: ProjectDocument,
  lockedPartIds: ReadonlySet<string>,
): ReadonlySet<string> {
  const locked = new Set<string>()
  if (lockedPartIds.size === 0) return locked
  // Last record wins for a duplicated group id, matching
  // `collectGroupPartIds`' `groupsById` construction.
  const groupsById = new Map(
    document.groups.map((group) => [group.id, group] as const),
  )
  for (const part of document.parts) {
    if (!lockedPartIds.has(part.id)) continue
    // Mark every ancestor group of this locked part. A group already in
    // `locked` was added by a walk that continued to all of its ancestors,
    // so the set stays ancestor-closed and the walk may stop there.
    const seen = new Set<string>()
    let parentId = part.parentGroupId
    while (parentId !== null && !seen.has(parentId)) {
      if (locked.has(parentId)) break
      seen.add(parentId)
      locked.add(parentId)
      parentId = groupsById.get(parentId)?.parentGroupId ?? null
    }
  }
  return locked
}

/**
 * Every group id (including a missing id named as a part's parent, matching
 * `collectGroupPartIds`) that has at least one locked part below it.
 */
export function groupIdsWithLockedDescendantParts(
  document: ProjectDocument,
  lockedPartIds: ReadonlySet<string>,
): ReadonlySet<string> {
  let entry = lockedGroupCache.get(document)
  if (entry !== undefined) {
    const fingerprint = hierarchyFingerprint(document)
    if (!sameFingerprint(entry.fingerprint, fingerprint)) {
      entry = undefined
    } else {
      const key = JSON.stringify([...lockedPartIds].sort())
      const cached = entry.profiles.get(key)
      if (cached !== undefined) {
        // Refresh recency for LRU eviction.
        entry.profiles.delete(key)
        entry.profiles.set(key, cached)
        return cached
      }
      const computed = computeLockedGroupIds(document, lockedPartIds)
      entry.profiles.set(key, computed)
      while (entry.profiles.size > MAX_LOCKED_GROUP_PROFILES) {
        const oldest = entry.profiles.keys().next().value as string
        entry.profiles.delete(oldest)
      }
      return computed
    }
  }
  const created: LockedGroupCacheEntry = {
    fingerprint: hierarchyFingerprint(document),
    profiles: new Map([
      [
        JSON.stringify([...lockedPartIds].sort()),
        computeLockedGroupIds(document, lockedPartIds),
      ],
    ]),
  }
  lockedGroupCache.set(document, created)
  return created.profiles.values().next().value as ReadonlySet<string>
}

/** Whether a group has at least one locked part anywhere below it. */
export function groupHasLockedPart(
  document: ProjectDocument,
  groupId: string,
  state: PartViewState,
): boolean {
  return groupIdsWithLockedDescendantParts(
    document,
    state.lockedPartIds,
  ).has(groupId)
}

/**
 * Whether a part or group can be transformed. A locked part cannot move; a
 * group containing any locked descendant cannot move until every one is
 * unlocked. Hidden parts still follow their group, because hiding is only a
 * viewport concern.
 */
export function canTransformNode(
  document: ProjectDocument,
  nodeId: string,
  state: PartViewState,
): boolean {
  const node = findNode(document, nodeId)
  if (node === undefined) {
    return false
  }
  if ('mesh' in node) {
    return isPartEditable(node.id, state)
  }
  return !groupHasLockedPart(document, node.id, state)
}

/** Human-readable reason a target cannot be edited, or null when it can. */
export function editableBlockReason(
  partId: string,
  state: PartViewState,
): string | null {
  if (isPartHidden(partId, state)) {
    return 'Hidden part · show it to edit'
  }
  if (isPartLocked(partId, state)) {
    return 'Locked part · unlock it to edit'
  }
  return null
}
