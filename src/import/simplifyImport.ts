/**
 * Optional Simplify on Import planning.
 *
 * The import path always builds a candidate document with
 * `appendImportedModel`. When the session-only Simplify on Import toggle is
 * on, the candidate's newly imported part ids are the only scope: they are
 * merged with the same coplanar rules as Simplify Model and packed into one
 * editable texture sheet. Existing project parts and textures are never in
 * scope and keep their exact records.
 *
 * Planning is pure. An overflow or unsupported-UV failure returns the
 * actionable pack failure before any session edit, so the caller can either
 * retry with smaller solid islands or commit the unsimplified import. A
 * successful plan is one replacement document for one `EditorSession.apply`,
 * making the import and its simplification a single Undo step.
 */

import { createPartViewState } from '../editor/editability'
import type { ProjectDocument } from '../editor/document'
import type { SimplifyModelResult } from '../editor/simplifyModel'
import { simplifyModel } from '../editor/simplifyModel'
import {
  packTextureSheet,
  type PackTextureSheetFailure,
  type PackTextureSheetOptions,
  type PackedTextureSheetReport,
} from '../paint/packTextureSheet'
import { appendImportedModel, type ImportedModel } from './modelImport'

/** Inputs for one candidate import plan. */
export interface PlanImportedModelInput {
  /** Committed document the import is being applied to. */
  document: ProjectDocument
  model: ImportedModel
  /** Session-only toggle; when false this is byte-for-byte today's import. */
  simplifyOnImport: boolean
  /** Optional pack knobs, such as a 16 px or 8 px solid-island retry. */
  packOptions?: PackTextureSheetOptions
}

export interface PlanImportedModelSuccess {
  ok: true
  /** Single snapshot to commit, containing the import and any simplify. */
  document: ProjectDocument
  /** Whether the merge/pack pass ran and changed the candidate. */
  simplified: boolean
  merge: SimplifyModelResult | null
  report: PackedTextureSheetReport | null
  /** The incoming part ids, which are the whole simplify/pack scope. */
  scopePartIds: string[]
}

export interface PlanImportedModelFailure {
  ok: false
  /** Actionable preflight failure; no document or session change happened. */
  failure: PackTextureSheetFailure
  merge: SimplifyModelResult
  scopePartIds: string[]
}

export type PlanImportedModelResult =
  | PlanImportedModelSuccess
  | PlanImportedModelFailure

/**
 * Plan the imported candidate, optionally simplifying only its new parts.
 *
 * Toggle off returns the plain appended candidate, matching the existing
 * import path exactly. Toggle on with no imported faces also returns the plain
 * candidate because there is nothing to merge or pack.
 */
export function planImportedModel(
  input: PlanImportedModelInput,
): PlanImportedModelResult {
  const candidate = appendImportedModel(input.document, input.model)
  const scopePartIds = input.model.parts.map((part) => part.id)
  const scope = new Set(scopePartIds)

  if (!input.simplifyOnImport) {
    return {
      ok: true,
      document: candidate,
      simplified: false,
      merge: null,
      report: null,
      scopePartIds,
    }
  }

  const hasIncomingFaces = candidate.parts.some(
    (part) => scope.has(part.id) && part.mesh.faces.length > 0,
  )
  if (!hasIncomingFaces) {
    return {
      ok: true,
      document: candidate,
      simplified: false,
      merge: null,
      report: null,
      scopePartIds,
    }
  }

  const merge = simplifyModel(
    candidate,
    createPartViewState(),
    scopePartIds,
  )
  const packed = packTextureSheet(
    merge.document,
    scopePartIds,
    input.packOptions,
  )
  if (!packed.ok) {
    return {
      ok: false,
      failure: packed,
      merge,
      scopePartIds,
    }
  }

  return {
    ok: true,
    document: packed.document,
    simplified: true,
    merge,
    report: packed.report,
    scopePartIds,
  }
}

/** Count faces belonging to the incoming parts in a planned document. */
export function importedFaceCount(
  document: ProjectDocument,
  model: ImportedModel,
): number {
  const scope = new Set(model.parts.map((part) => part.id))
  return document.parts.reduce(
    (total, part) =>
      scope.has(part.id) ? total + part.mesh.faces.length : total,
    0,
  )
}
