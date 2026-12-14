/**
 * Filtered bulk part edits (lowpoly-modler-aff.4).
 *
 * Resolves one bounded part scope — an explicit id list or a group with an
 * optional descendant/name filter — in document order, before any mutation.
 * The report exposes the matched ids and the session-only locked/hidden
 * members so an impact preview can show what a bulk edit would touch.
 *
 * Scope resolution is pure: it never mutates the document, revision,
 * selection or undo history. The apply layer reuses `set-part`,
 * `assign-material` and `transform-parts` semantics for the actual edit and
 * commits the whole batch as one undo step.
 */

import type { PartRecord, ProjectDocument } from './document'
import { createPartViewState, isPartHidden, isPartLocked, type PartViewState } from './editability'
import { collectGroupPartIds } from './groupNodes'

/** Largest number of parts one bulk edit may match. */
export const MAX_BULK_EDIT_PARTS = 256

/** Largest number of matched ids echoed per list by a preview report. */
export const MAX_BULK_EDIT_PREVIEW_IDS = 64

/** Name-filter kinds accepted by `bulk-edit-parts` and its preview. */
export const BULK_NAME_FILTER_KINDS = ['exact', 'prefix', 'suffix', 'contains'] as const

/** One deterministic, case-sensitive part-name filter. */
export interface BulkNameFilter {
  kind: (typeof BULK_NAME_FILTER_KINDS)[number]
  value: string
}

/**
 * Bounded bulk-edit scope: an explicit id list XOR a group scope, plus an
 * optional name filter applied to the resolved set. Exact validation lives
 * in `editDsl.ts`; this planner assumes the shape is already valid.
 */
export interface BulkPartScope {
  partIds?: string[]
  groupId?: string
  includeDescendants?: boolean
  nameFilter?: BulkNameFilter
}

/** Why a bulk scope could not be resolved against the document. */
export interface BulkEditScopeError {
  code: 'unknown-part' | 'unknown-group' | 'part-scope-too-large'
  message: string
  /** Index into `scope.partIds` for an unknown explicit id. */
  memberIndex?: number
  partId?: string
  groupId?: string
  matchedCount?: number
}

/** One resolved scope plus the view-state flags an impact preview reports. */
export interface BulkEditMatchReport {
  /** Matched part ids in document order (at most {@link MAX_BULK_EDIT_PARTS}). */
  partIds: string[]
  /** Faces carried by the matched parts. */
  faceCount: number
  /** Matched faces that carry a texture mapping (recolor leaves them). */
  mappedFaceCount: number
  /** Matched parts hidden by the host session view state, in document order. */
  hiddenPartIds: string[]
  /** Matched parts locked by the host session view state, in document order. */
  lockedPartIds: string[]
}

/** Document-order part index, used to resolve every scope deterministically. */
function documentOrderIndex(document: ProjectDocument): Map<string, number> {
  const index = new Map<string, number>()
  document.parts.forEach((part, partIndex) => {
    index.set(part.id, partIndex)
  })
  return index
}

/** Whether a part name matches the requested filter (case-sensitive). */
export function bulkNameMatches(name: string, filter: BulkNameFilter): boolean {
  switch (filter.kind) {
    case 'exact':
      return name === filter.value
    case 'prefix':
      return name.startsWith(filter.value)
    case 'suffix':
      return name.endsWith(filter.value)
    case 'contains':
      return name.includes(filter.value)
  }
}

/**
 * Resolve one bulk scope to matching part records in document order.
 * Explicit ids are checked and reordered; group scopes walk direct-child
 * parts or the whole descendant subtree. The name filter intersects the
 * scoped set. More than {@link MAX_BULK_EDIT_PARTS} matches fails whole.
 */
export function resolveBulkEditScope(
  document: ProjectDocument,
  scope: BulkPartScope,
): { ok: true; parts: PartRecord[] } | { ok: false; error: BulkEditScopeError } {
  const order = documentOrderIndex(document)
  const selected = new Set<string>()

  if (scope.partIds !== undefined) {
    for (const [memberIndex, partId] of scope.partIds.entries()) {
      if (!order.has(partId)) {
        const wrongKind = document.groups.some((group) => group.id === partId)
        return {
          ok: false,
          error: {
            code: 'unknown-part',
            memberIndex,
            partId,
            message: wrongKind
              ? `"${partId}" is a group, not a part`
              : `unknown part "${partId}"`,
          },
        }
      }
      selected.add(partId)
    }
  } else if (scope.groupId !== undefined) {
    const group = document.groups.find((candidate) => candidate.id === scope.groupId)
    if (group === undefined) {
      const wrongKind = document.parts.some((part) => part.id === scope.groupId)
      return {
        ok: false,
        error: {
          code: 'unknown-group',
          groupId: scope.groupId,
          message: wrongKind
            ? `"${scope.groupId}" is a part, not a group`
            : `unknown group "${scope.groupId}"`,
        },
      }
    }
    const partIds =
      scope.includeDescendants === true
        ? collectGroupPartIds(document, group.id)
        : document.parts
            .filter((part) => part.parentGroupId === group.id)
            .map((part) => part.id)
    for (const partId of partIds) {
      selected.add(partId)
    }
  }

  const filter = scope.nameFilter
  const parts: PartRecord[] = []
  for (const part of document.parts) {
    if (!selected.has(part.id)) continue
    if (filter !== undefined && !bulkNameMatches(part.name, filter)) continue
    parts.push(part)
  }

  if (parts.length > MAX_BULK_EDIT_PARTS) {
    return {
      ok: false,
      error: {
        code: 'part-scope-too-large',
        matchedCount: parts.length,
        message: `resolved scope matched ${parts.length} parts, exceeding the cap of ${MAX_BULK_EDIT_PARTS}`,
      },
    }
  }

  return { ok: true, parts }
}

/** Resolve a scope, returning only matched ids in document order. */
export function resolveBulkEditPartIds(
  document: ProjectDocument,
  scope: BulkPartScope,
): { ok: true; partIds: string[] } | { ok: false; error: BulkEditScopeError } {
  const resolved = resolveBulkEditScope(document, scope)
  if (!resolved.ok) return resolved
  return { ok: true, partIds: resolved.parts.map((part) => part.id) }
}

/**
 * Resolve one scope and describe its impact: matched ids in document order
 * plus the session-only hidden and locked members. Read-only.
 */
export function inspectBulkEditMatch(
  document: ProjectDocument,
  scope: BulkPartScope,
  viewState: PartViewState = createPartViewState(),
): { ok: true; report: BulkEditMatchReport } | { ok: false; error: BulkEditScopeError } {
  const resolved = resolveBulkEditScope(document, scope)
  if (!resolved.ok) return resolved
  let faceCount = 0
  let mappedFaceCount = 0
  const hiddenPartIds: string[] = []
  const lockedPartIds: string[] = []
  for (const part of resolved.parts) {
    faceCount += part.mesh.faces.length
    for (const face of part.mesh.faces) {
      if (face.textureId !== null) mappedFaceCount += 1
    }
    if (isPartHidden(part.id, viewState)) hiddenPartIds.push(part.id)
    if (isPartLocked(part.id, viewState)) lockedPartIds.push(part.id)
  }
  return {
    ok: true,
    report: {
      partIds: resolved.parts.map((part) => part.id),
      faceCount,
      mappedFaceCount,
      hiddenPartIds,
      lockedPartIds,
    },
  }
}
