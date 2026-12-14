/**
 * Scope classification and preview/commit planning for packing a model
 * selection into one editable texture sheet.
 *
 * `packTextureSheet.ts` owns the renderer-free sheet planner. This module adds
 * the shared policy every exposed entry point (editor panel and MCP command)
 * must apply before that planner runs:
 *
 * - hidden and locked parts are skipped and reported, never silently packed;
 * - parts participating in a live linked instance (source or materialized
 *   copy) are skipped, because repacking them would change the UV layout the
 *   link correspondence and paint overrides depend on;
 * - a source texture with a locked paint layout is skipped, because packing
 *   would change its dimensions, layout digest or face/UV assignment;
 * - the preview reports projected dimensions, used area, gutters, regions and
 *   affected ids without allocating a pixel buffer, and reports over-capacity
 *   scopes early with the required sheet size;
 * - commit is the same plan applied once, so a successful preview can never
 *   disagree with the committed result and one undo step reverts it.
 *
 * Planning is pure; callers own the `EditorSession.apply` commit.
 */

import type { PartRecord, ProjectDocument } from '../editor/document'
import {
  isPartHidden,
  isPartLocked,
  type PartViewState,
} from '../editor/editability'
import {
  packTextureSheet,
  planPackTextureSheet,
  type PackedTextureSheetReport,
  type PackTextureSheetFailure,
  type PackTextureSheetOptions,
  type PackTextureSheetPlan,
} from './packTextureSheet'

/** Why one scoped part is skipped. */
export type PackScopeSkipReason =
  /** Host view-state hidden flag. */
  | 'hidden'
  /** Host view-state lock. */
  | 'locked'
  /** Part is a source or materialized copy of a live linked instance. */
  | 'linked-instance'
  /** A face references a texture whose paint layout is locked. */
  | 'layout-locked'

/** One scoped part's eligibility row, in document order. */
export interface PackScopePartRow {
  partId: string
  name: string
  status: 'eligible' | 'skipped'
  /** Present only when `status` is `'skipped'`. */
  skipReason?: PackScopeSkipReason
  faceCount: number
  mappedFaceCount: number
  solidFaceCount: number
}

/** Shared classification inputs: explicit parts plus the host view state. */
export interface PackScopeRequest {
  parts: readonly PartRecord[]
  viewState: PartViewState
  options?: PackTextureSheetOptions
}

/**
 * Read-only projection of one pack: the plan when everything is eligible, the
 * typed planner failure when it is not, or the blocked rows when policy
 * refuses the scope before planning.
 */
export type PackScopePreview =
  | {
      status: 'ready'
      rows: PackScopePartRow[]
      plan: PackTextureSheetPlan
    }
  | {
      status: 'blocked'
      rows: PackScopePartRow[]
      /** Locked-layout textures referenced by skipped parts, sorted. */
      blockedTextureIds: string[]
      message: string
    }
  | {
      status: 'failed'
      rows: PackScopePartRow[]
      failure: PackTextureSheetFailure
    }

/** Outcome of committing a pack scope as one replacement document. */
export type PackScopeCommitResult =
  | {
      status: 'ok'
      rows: PackScopePartRow[]
      document: ProjectDocument
      report: PackedTextureSheetReport
    }
  | {
      status: 'blocked'
      rows: PackScopePartRow[]
      blockedTextureIds: string[]
      message: string
    }
  | {
      status: 'failed'
      rows: PackScopePartRow[]
      failure: PackTextureSheetFailure
    }

/**
 * Every part participating in a live linked instance: source parts and the
 * materialized copy root/descendants. `nodeIds` maps one-to-one, so both sides
 * are policies for repacking (changing source UVs breaks the stored
 * correspondence; changing copy UVs breaks paint-override rects).
 */
export function linkedInstancePartIds(
  document: ProjectDocument,
): Set<string> {
  const ids = new Set<string>()
  for (const link of document.instanceLinks ?? []) {
    for (const sourceId of Object.keys(link.nodeIds)) {
      ids.add(sourceId)
    }
    for (const copyId of Object.values(link.nodeIds)) {
      ids.add(copyId)
    }
  }
  return ids
}

/** Texture ids whose paint layout is locked. */
export function lockedLayoutTextureIds(
  document: ProjectDocument,
): Set<string> {
  return new Set(
    document.textures
      .filter((texture) => texture.layout?.locked === true)
      .map((texture) => texture.id),
  )
}

/** Classify every scoped part without touching the document. */
export function classifyPackScope(
  document: ProjectDocument,
  parts: readonly PartRecord[],
  viewState: PartViewState,
): PackScopePartRow[] {
  const linked = linkedInstancePartIds(document)
  const lockedLayouts = lockedLayoutTextureIds(document)
  return parts.map((part) => {
    let mappedFaceCount = 0
    let blockedLayout = false
    for (const face of part.mesh.faces) {
      if (face.textureId === null) {
        continue
      }
      mappedFaceCount += 1
      if (lockedLayouts.has(face.textureId)) {
        blockedLayout = true
      }
    }
    const row: PackScopePartRow = {
      partId: part.id,
      name: part.name,
      status: 'eligible',
      faceCount: part.mesh.faces.length,
      mappedFaceCount,
      solidFaceCount: part.mesh.faces.length - mappedFaceCount,
    }
    const reason: PackScopeSkipReason | null = isPartHidden(part.id, viewState)
      ? 'hidden'
      : isPartLocked(part.id, viewState)
        ? 'locked'
        : linked.has(part.id)
          ? 'linked-instance'
          : blockedLayout
            ? 'layout-locked'
            : null
    return reason === null ? row : { ...row, status: 'skipped', skipReason: reason }
  })
}

function blockedMessage(rows: readonly PackScopePartRow[]): string {
  const first = rows.find((row) => row.status === 'skipped')
  if (first === undefined) {
    return 'Packing scope is blocked'
  }
  const reason =
    first.skipReason === 'hidden'
      ? 'is hidden'
      : first.skipReason === 'locked'
        ? 'is locked'
        : first.skipReason === 'linked-instance'
          ? 'belongs to a linked instance'
          : 'references a texture with a locked paint layout'
  return `part "${first.partId}" ${reason}; narrow or unlock the pack scope first`
}

function blockedTextureIdsAmong(
  document: ProjectDocument,
  rows: readonly PackScopePartRow[],
): string[] {
  const lockedLayouts = lockedLayoutTextureIds(document)
  const ids = new Set<string>()
  for (const row of rows) {
    if (row.skipReason !== 'layout-locked') {
      continue
    }
    const part = document.parts.find((candidate) => candidate.id === row.partId)
    for (const face of part?.mesh.faces ?? []) {
      if (face.textureId !== null && lockedLayouts.has(face.textureId)) {
        ids.add(face.textureId)
      }
    }
  }
  return [...ids].sort()
}

/** Project a pack scope without allocating pixels or mutating the document. */
export function previewPackScope(
  document: ProjectDocument,
  request: PackScopeRequest,
): PackScopePreview {
  const rows = classifyPackScope(document, request.parts, request.viewState)
  const blockedRows = rows.filter((row) => row.status === 'skipped')
  if (blockedRows.length > 0) {
    return {
      status: 'blocked',
      rows,
      blockedTextureIds: blockedTextureIdsAmong(document, rows),
      message: blockedMessage(rows),
    }
  }

  const plan = planPackTextureSheet(
    document,
    request.parts.map((part) => part.id),
    request.options,
  )
  return plan.ok
    ? { status: 'ready', rows, plan: plan.plan }
    : { status: 'failed', rows, failure: plan }
}

/**
 * Re-derive the same classification and commit the pack as one replacement
 * document. A blocked or failing scope publishes nothing, so the caller can
 * apply only a successful result and a failed command leaves undo untouched.
 */
export function commitPackScope(
  document: ProjectDocument,
  request: PackScopeRequest,
): PackScopeCommitResult {
  const rows = classifyPackScope(document, request.parts, request.viewState)
  const blockedRows = rows.filter((row) => row.status === 'skipped')
  if (blockedRows.length > 0) {
    return {
      status: 'blocked',
      rows,
      blockedTextureIds: blockedTextureIdsAmong(document, rows),
      message: blockedMessage(rows),
    }
  }

  const packed = packTextureSheet(
    document,
    request.parts.map((part) => part.id),
    request.options,
  )
  return packed.ok
    ? { status: 'ok', rows, document: packed.document, report: packed.report }
    : { status: 'failed', rows, failure: packed }
}
