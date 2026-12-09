/**
 * App-level Simplify Model action.
 *
 * The action owns the user-facing rules around the pure simplifier and sheet
 * planner: it refuses to run during a gesture, skips hidden and locked parts,
 * merges redundant coplanar seams, packs the whole visible scope into one
 * editable texture sheet, and commits that result as exactly one
 * `EditorSession` undo step.
 *
 * Planning is pure. Merge and pack both run before `session.apply`, so an
 * overflow or unsupported-UV failure never changes the document, pixels,
 * selection or history. A scope that already uses one sheet and has no seams
 * left to merge is a no-op.
 */

import {
  packTextureSheet,
  type PackTextureSheetFailure,
  type PackTextureSheetOptions,
  type PackedTextureSheetReport,
} from '../paint/packTextureSheet'
import { isPartEditable, type PartViewState } from './editability'
import type { ProjectDocument, TextureRecord } from './document'
import type { EditorSession } from './session'
import {
  simplifyModel,
  type SimplifyModelResult,
} from './simplifyModel'

/** Inputs required to run Simplify Model from the editor. */
export interface SimplifyModelActionInput {
  session: EditorSession
  viewState: PartViewState
  /** Optional pack knobs, such as a 16 px or 8 px solid-island retry. */
  options?: PackTextureSheetOptions
}

/** User-facing outcome of one Simplify Model attempt. */
export interface SimplifyModelActionResult {
  applied: boolean
  /** Merge details, including the face-id remap used by selection. */
  result: SimplifyModelResult | null
  /** Successful packed-sheet details, or null when nothing was packed. */
  report: PackedTextureSheetReport | null
  /** Actionable overflow/unsupported-UV failure that changed nothing. */
  failure: PackTextureSheetFailure | null
  /** Explicit visible, unlocked part ids used for this plan. */
  scopePartIds: string[]
  status: string
}

function plural(count: number, singular: string, pluralForm: string): string {
  return `${count} ${count === 1 ? singular : pluralForm}`
}

/**
 * The one texture every in-scope face references, or null when the scope is
 * empty, has a solid face, or references more than one texture.
 */
function singleScopeTexture(
  document: ProjectDocument,
  scopePartIds: readonly string[],
): TextureRecord | null {
  const scope = new Set(scopePartIds)
  let textureId: string | null = null
  let faceCount = 0

  for (const part of document.parts) {
    if (!scope.has(part.id)) {
      continue
    }
    for (const face of part.mesh.faces) {
      faceCount += 1
      if (face.textureId === null) {
        return null
      }
      if (textureId === null) {
        textureId = face.textureId
      } else if (textureId !== face.textureId) {
        return null
      }
    }
  }

  if (faceCount === 0 || textureId === null) {
    return null
  }
  return (
    document.textures.find((texture) => texture.id === textureId) ?? null
  )
}

function successStatus(
  merge: SimplifyModelResult,
  report: PackedTextureSheetReport,
): string {
  return (
    `Simplified ${plural(merge.mergedRegions, 'region', 'regions')} · ` +
    `removed ${plural(merge.removedFaces, 'face', 'faces')} · ` +
    `${plural(report.sourceRegions, 'source region', 'source regions')} · ` +
    `${plural(report.solidIslands, 'solid island', 'solid islands')} · ` +
    `${report.width}x${report.height} sheet · Cmd/Ctrl+Z to undo`
  )
}

/** Simplify every visible, unlocked part and pack it as one committed edit. */
export function runSimplifyModelAction(
  input: SimplifyModelActionInput,
): SimplifyModelActionResult {
  const { session, viewState, options } = input
  const document = session.document
  const scopePartIds = document.parts
    .filter((part) => isPartEditable(part.id, viewState))
    .map((part) => part.id)

  if (session.isEditing) {
    return {
      applied: false,
      result: null,
      report: null,
      failure: null,
      scopePartIds,
      status: 'Finish the current edit before simplifying the model',
    }
  }

  if (scopePartIds.length === 0) {
    return {
      applied: false,
      result: null,
      report: null,
      failure: null,
      scopePartIds,
      status: 'No visible unlocked parts to simplify',
    }
  }

  const merge = simplifyModel(document, viewState)
  const existingSheet = singleScopeTexture(merge.document, scopePartIds)
  if (!merge.changed && existingSheet !== null) {
    return {
      applied: false,
      result: merge,
      report: null,
      failure: null,
      scopePartIds,
      status:
        `Already simplified · one ${existingSheet.width}x${existingSheet.height} ` +
        'sheet · nothing to merge',
    }
  }

  if (
    !merge.document.parts.some(
      (part) =>
        scopePartIds.includes(part.id) && part.mesh.faces.length > 0,
    )
  ) {
    return {
      applied: false,
      result: merge,
      report: null,
      failure: null,
      scopePartIds,
      status: 'Simplify Model needs at least one face in scope',
    }
  }

  const packed = packTextureSheet(merge.document, scopePartIds, options)
  if (!packed.ok) {
    return {
      applied: false,
      result: merge,
      report: null,
      failure: packed,
      scopePartIds,
      status: `${packed.message} · nothing changed`,
    }
  }

  const applied = session.apply(() => packed.document)
  if (!applied) {
    return {
      applied: false,
      result: merge,
      report: packed.report,
      failure: null,
      scopePartIds,
      status: 'Simplify Model made no document change',
    }
  }

  return {
    applied: true,
    result: merge,
    report: packed.report,
    failure: null,
    scopePartIds,
    status: successStatus(merge, packed.report),
  }
}
