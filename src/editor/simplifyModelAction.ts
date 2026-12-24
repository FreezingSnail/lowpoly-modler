/**
 * App-level Simplify Model action.
 *
 * The action owns the user-facing rules around the pure simplifier and sheet
 * planner: it refuses to run during a gesture, skips hidden and locked parts,
 * merges redundant coplanar seams, and can optionally pack the whole visible
 * scope into one editable texture sheet. Planning is pure and returns the
 * seam-only geometry projection independently of the optional pack, so an
 * overflow or unsupported-UV failure still exposes projected face/triangle
 * savings and viable retry sizes before any pixels or history change.
 *
 * A scope with no seams to merge never packs by default: packing is an
 * intentional choice when only the texture layout would change. Geometry-only
 * apply, explicit pack-only apply, and merge-and-pack all commit as exactly
 * one `EditorSession` undo step, and previews are pinned to a revision and
 * scope so a stale plan is rejected untouched.
 */

import {
  DEFAULT_SOLID_ISLAND_SIZE,
  packTextureSheet,
  planPackTextureSheet,
  type PackTextureSheetFailure,
  type PackTextureSheetOptions,
  type PackedTextureSheetReport,
} from '../paint/packTextureSheet'
import { isPartEditable, type PartViewState } from './editability'
import type { ProjectDocument, TextureRecord } from './document'
import type { EditorSession } from './session'
import { skinBlockReasonForIds } from './partSkin'
import {
  simplifyModel,
  type SimplifyModelResult,
} from './simplifyModel'

/** Solid-island retry sizes offered when a sheet plan overflows. */
export const SIMPLIFY_RETRY_SOLID_ISLAND_SIZES = [16, 8] as const

/** Requested Simplify Model operation. */
export type SimplifyModelOperation = 'auto' | 'geometry' | 'pack'

/** Inputs required to plan Simplify Model from the editor. */
export interface SimplifyModelPreviewInput {
  session: EditorSession
  viewState: PartViewState
  /** Optional pack knobs, such as a 16 px or 8 px solid-island retry. */
  options?: PackTextureSheetOptions
}

/** Inputs required to run Simplify Model from the editor. */
export interface SimplifyModelActionInput extends SimplifyModelPreviewInput {
  /**
   * `auto` merges and packs only when geometry actually merged; `geometry`
   * never packs; `pack` always packs after any merge. Defaults to `auto`.
   */
  operation?: SimplifyModelOperation
}

/** Projected seam-merge savings over the explicit editable scope. */
export interface SimplifyGeometryProjection {
  beforeFaces: number
  afterFaces: number
  beforeTriangles: number
  afterTriangles: number
  removedFaces: number
  removedTriangles: number
  mergedRegions: number
  changed: boolean
}

/** One pure sheet-plan attempt (no pixel buffer allocated). */
export interface SimplifySheetAttempt {
  solidIslandSize: number
  ok: boolean
  width: number | null
  height: number | null
  /** Projected `width * height * 4` RGBA bytes for the sheet buffer. */
  rgbaBytes: number | null
  usedWidth: number | null
  usedHeight: number | null
  usedArea: number | null
  sheetArea: number | null
  sourceRegions: number | null
  solidIslands: number | null
  inScopeFaces: number | null
  mappedFaces: number | null
  solidFaces: number | null
  failure: PackTextureSheetFailure | null
}

/** Packing projection kept independent from geometry savings. */
export interface SimplifyPackingProjection {
  /** Attempt for the requested options (default solid island size is 32). */
  sheet: SimplifySheetAttempt
  /** Smaller solid-island retry attempts, populated when the sheet overflows. */
  retries: SimplifySheetAttempt[]
  /** Solid-island sizes from `retries` that fit the sheet limits. */
  viableRetrySizes: number[]
  ok: boolean
  failure: PackTextureSheetFailure | null
  /** True when no geometry changes and the pack only rewrites texture layout. */
  onlyTextureLayoutChanges: boolean
}

/** Read-only Simplify Model plan pinned to one editor revision and scope. */
export interface SimplifyModelPreview {
  revision: number
  generation: number
  scopePartIds: string[]
  options: PackTextureSheetOptions
  merge: SimplifyModelResult | null
  geometry: SimplifyGeometryProjection
  packing: SimplifyPackingProjection | null
  /** The scope already uses one texture and has no seams left to merge. */
  existingSheet: {
    textureId: string
    width: number
    height: number
  } | null
  canApplyGeometry: boolean
  canApplyPacking: boolean
  onlyTextureLayoutChanges: boolean
  status: string
}

/** User-facing outcome of one Simplify Model apply attempt. */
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
  /** Seam-only face/triangle projection, available even on pack failure. */
  geometry: SimplifyGeometryProjection
  /** Independent one-sheet projection, or null when no faces are in scope. */
  packing: SimplifyPackingProjection | null
  /** True only when the document changed texture layout without geometry. */
  onlyTextureLayoutChanges: boolean
  /** True when the preview was rejected because document or scope moved on. */
  stale: boolean
  operation: SimplifyModelOperation
}

/** Inputs for committing one previously previewed Simplify Model plan. */
export interface ApplySimplifyModelPreviewInput {
  session: EditorSession
  viewState: PartViewState
  preview: SimplifyModelPreview
  operation?: SimplifyModelOperation
  options?: PackTextureSheetOptions
}

const EMPTY_GEOMETRY: SimplifyGeometryProjection = {
  beforeFaces: 0,
  afterFaces: 0,
  beforeTriangles: 0,
  afterTriangles: 0,
  removedFaces: 0,
  removedTriangles: 0,
  mergedRegions: 0,
  changed: false,
}

function plural(count: number, singular: string, pluralForm: string): string {
  return `${count} ${count === 1 ? singular : pluralForm}`
}

function scopePartIdSet(
  document: ProjectDocument,
  viewState: PartViewState,
): string[] {
  return document.parts
    .filter((part) => isPartEditable(part.id, viewState))
    .map((part) => part.id)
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

function countScopeGeometry(
  document: ProjectDocument,
  scopePartIds: readonly string[],
): { faces: number; triangles: number } {
  const scope = new Set(scopePartIds)
  let faces = 0
  let triangles = 0
  for (const part of document.parts) {
    if (!scope.has(part.id)) {
      continue
    }
    faces += part.mesh.faces.length
    for (const face of part.mesh.faces) {
      triangles += Math.max(0, face.vertexIds.length - 2)
    }
  }
  return { faces, triangles }
}

function projectGeometry(
  before: ProjectDocument,
  after: ProjectDocument,
  scopePartIds: readonly string[],
  merge: SimplifyModelResult,
): SimplifyGeometryProjection {
  const start = countScopeGeometry(before, scopePartIds)
  const end = countScopeGeometry(after, scopePartIds)
  return {
    beforeFaces: start.faces,
    afterFaces: end.faces,
    beforeTriangles: start.triangles,
    afterTriangles: end.triangles,
    removedFaces: Math.max(0, start.faces - end.faces),
    removedTriangles: Math.max(0, start.triangles - end.triangles),
    mergedRegions: merge.mergedRegions,
    changed: merge.changed,
  }
}

function planSheetAttempt(
  document: ProjectDocument,
  scopePartIds: readonly string[],
  options: PackTextureSheetOptions,
  solidIslandSize: number,
): SimplifySheetAttempt {
  const planned = planPackTextureSheet(document, scopePartIds, {
    ...options,
    solidIslandSize,
  })
  if (!planned.ok) {
    return {
      solidIslandSize,
      ok: false,
      width: null,
      height: null,
      rgbaBytes: null,
      usedWidth: null,
      usedHeight: null,
      usedArea: null,
      sheetArea: null,
      sourceRegions: null,
      solidIslands: null,
      inScopeFaces: null,
      mappedFaces: null,
      solidFaces: null,
      failure: planned,
    }
  }

  const plan = planned.plan
  return {
    solidIslandSize,
    ok: true,
    width: plan.width,
    height: plan.height,
    rgbaBytes: plan.width * plan.height * 4,
    usedWidth: plan.usedWidth,
    usedHeight: plan.usedHeight,
    usedArea: plan.usedArea,
    sheetArea: plan.sheetArea,
    sourceRegions: plan.sourceRegions,
    solidIslands: plan.solidIslands,
    inScopeFaces: plan.inScopeFaces,
    mappedFaces: plan.mappedFaces,
    solidFaces: plan.solidFaces,
    failure: null,
  }
}

function planPacking(
  document: ProjectDocument,
  scopePartIds: readonly string[],
  options: PackTextureSheetOptions,
  geometryChanged: boolean,
): SimplifyPackingProjection {
  const requestedSize =
    options.solidIslandSize ?? DEFAULT_SOLID_ISLAND_SIZE
  const sheet = planSheetAttempt(
    document,
    scopePartIds,
    options,
    requestedSize,
  )
  const retries: SimplifySheetAttempt[] = []
  if (!sheet.ok) {
    for (const solidIslandSize of SIMPLIFY_RETRY_SOLID_ISLAND_SIZES) {
      if (solidIslandSize === requestedSize) {
        continue
      }
      retries.push(
        planSheetAttempt(
          document,
          scopePartIds,
          options,
          solidIslandSize,
        ),
      )
    }
  }
  return {
    sheet,
    retries,
    viableRetrySizes: retries
      .filter((attempt) => attempt.ok)
      .map((attempt) => attempt.solidIslandSize),
    ok: sheet.ok,
    failure: sheet.failure,
    onlyTextureLayoutChanges: !geometryChanged && sheet.ok,
  }
}

function geometryStatus(geometry: SimplifyGeometryProjection): string {
  if (!geometry.changed) {
    return (
      `No geometry changes · ${plural(geometry.beforeFaces, 'face', 'faces')} · ` +
      `${plural(geometry.beforeTriangles, 'triangle', 'triangles')}`
    )
  }
  return (
    `Geometry ${geometry.beforeFaces} → ${geometry.afterFaces} faces · ` +
    `${geometry.beforeTriangles} → ${geometry.afterTriangles} triangles · ` +
    `removed ${plural(geometry.removedFaces, 'face', 'faces')} · ` +
    `merged ${plural(geometry.mergedRegions, 'region', 'regions')}`
  )
}

function sheetRetryStatus(packing: SimplifyPackingProjection): string {
  const viable = packing.retries.filter((attempt) => attempt.ok)
  if (viable.length === 0) {
    return ''
  }
  return (
    ' · viable retry ' +
    viable
      .map(
        (attempt) =>
          `${attempt.solidIslandSize} px → ${attempt.width}x${attempt.height} sheet`,
      )
      .join(', ')
  )
}

function previewStatus(
  preview: Omit<SimplifyModelPreview, 'status'>,
  merge: SimplifyModelResult,
  existingSheet: TextureRecord | null,
): string {
  if (!merge.changed && existingSheet !== null) {
    return (
      `Already simplified · one ${existingSheet.width}x${existingSheet.height} ` +
      'sheet · nothing to merge'
    )
  }

  const geometry = geometryStatus(preview.geometry)
  if (preview.packing === null) {
    return geometry
  }

  if (!merge.changed) {
    if (preview.packing.ok && preview.packing.sheet.width !== null) {
      return (
        `${geometry} · packing only changes texture layout · ` +
        `${preview.packing.sheet.width}x${preview.packing.sheet.height} sheet · ` +
        `${preview.packing.sheet.rgbaBytes} RGBA bytes`
      )
    }
    return (
      `${geometry} · ${preview.packing.failure?.message ?? 'Packing is unavailable'}` +
      sheetRetryStatus(preview.packing)
    )
  }

  if (preview.packing.ok && preview.packing.sheet.width !== null) {
    return (
      `${geometry} · ${preview.packing.sheet.width}x${preview.packing.sheet.height} sheet · ` +
      `${preview.packing.sheet.rgbaBytes} RGBA bytes`
    )
  }
  return (
    `${geometry} · ${preview.packing.failure?.message ?? 'Packing is unavailable'}` +
    `${sheetRetryStatus(preview.packing)} · geometry can be applied separately`
  )
}

/**
 * Plan seam-only geometry changes and, independently, the optional one-sheet
 * pack without allocating sheet pixels or changing the session.
 */
export function previewSimplifyModelAction(
  input: SimplifyModelPreviewInput,
): SimplifyModelPreview {
  const { session, viewState, options = {} } = input
  const document = session.document
  const scopePartIds = scopePartIdSet(document, viewState)
  const revision = session.revision
  const generation = session.generation

  const blocked = (status: string): SimplifyModelPreview => ({
    revision,
    generation,
    scopePartIds,
    options,
    merge: null,
    geometry: EMPTY_GEOMETRY,
    packing: null,
    existingSheet: null,
    canApplyGeometry: false,
    canApplyPacking: false,
    onlyTextureLayoutChanges: false,
    status,
  })

  if (session.isEditing) {
    return blocked('Finish the current edit before simplifying the model')
  }
  if (scopePartIds.length === 0) {
    return blocked('No visible unlocked parts to simplify')
  }

  const hasFaces = document.parts.some(
    (part) =>
      scopePartIds.includes(part.id) && part.mesh.faces.length > 0,
  )
  if (!hasFaces) {
    return blocked('Simplify Model needs at least one face in scope')
  }

  const skinReason = skinBlockReasonForIds(document, scopePartIds, 'simplify')
  if (skinReason !== null) {
    return blocked(skinReason)
  }

  const merge = simplifyModel(document, viewState)
  const geometry = projectGeometry(
    document,
    merge.document,
    scopePartIds,
    merge,
  )
  const existingTexture = singleScopeTexture(merge.document, scopePartIds)
  const existingSheet =
    existingTexture === null
      ? null
      : {
          textureId: existingTexture.id,
          width: existingTexture.width,
          height: existingTexture.height,
        }
  const packing = planPacking(
    merge.document,
    scopePartIds,
    options,
    merge.changed,
  )

  const preview: Omit<SimplifyModelPreview, 'status'> = {
    revision,
    generation,
    scopePartIds,
    options,
    merge,
    geometry,
    packing,
    existingSheet,
    canApplyGeometry: merge.changed,
    canApplyPacking: packing.ok,
    onlyTextureLayoutChanges: packing.onlyTextureLayoutChanges,
  }
  return {
    ...preview,
    status: previewStatus(preview, merge, existingTexture),
  }
}

function staleResult(
  preview: SimplifyModelPreview,
  operation: SimplifyModelOperation,
  status: string,
): SimplifyModelActionResult {
  return {
    applied: false,
    result: preview.merge,
    report: null,
    failure: null,
    scopePartIds: preview.scopePartIds,
    status,
    geometry: preview.geometry,
    packing: preview.packing,
    onlyTextureLayoutChanges: false,
    stale: status.includes('stale'),
    operation,
  }
}

function successStatus(
  merge: SimplifyModelResult,
  geometry: SimplifyGeometryProjection,
  report: PackedTextureSheetReport,
): string {
  return (
    `Simplified ${plural(merge.mergedRegions, 'region', 'regions')} · ` +
    `removed ${plural(merge.removedFaces, 'face', 'faces')} · ` +
    `${geometry.beforeTriangles} → ${geometry.afterTriangles} triangles · ` +
    `${plural(report.sourceRegions, 'source region', 'source regions')} · ` +
    `${plural(report.solidIslands, 'solid island', 'solid islands')} · ` +
    `${report.width}x${report.height} sheet · ` +
    `${report.width * report.height * 4} RGBA bytes · Cmd/Ctrl+Z to undo`
  )
}

function geometryOnlyStatus(
  merge: SimplifyModelResult,
  geometry: SimplifyGeometryProjection,
): string {
  return (
    `Simplified ${plural(merge.mergedRegions, 'region', 'regions')} · ` +
    `removed ${plural(merge.removedFaces, 'face', 'faces')} · ` +
    `${geometry.beforeTriangles} → ${geometry.afterTriangles} triangles · ` +
    'geometry only · Cmd/Ctrl+Z to undo'
  )
}

function layoutOnlyStatus(report: PackedTextureSheetReport): string {
  return (
    `No geometry changes · packed texture layout only · ` +
    `${report.width}x${report.height} sheet · ` +
    `${report.width * report.height * 4} RGBA bytes · Cmd/Ctrl+Z to undo`
  )
}

function sameScope(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((id, index) => id === right[index])
  )
}

/**
 * Commit one previewed plan as a single undo step. Geometry-only, pack-only
 * and merge-and-pack are independent choices; a stale preview, active
 * gesture, geometry-only no-op or failed pack changes nothing.
 */
export function applySimplifyModelPreview(
  input: ApplySimplifyModelPreviewInput,
): SimplifyModelActionResult {
  const { session, viewState, preview } = input
  const operation = input.operation ?? 'auto'
  const options = input.options ?? preview.options

  if (session.isEditing) {
    return staleResult(
      preview,
      operation,
      'Finish the current edit before simplifying the model',
    )
  }

  if (
    session.revision !== preview.revision ||
    session.generation !== preview.generation ||
    !sameScope(preview.scopePartIds, scopePartIdSet(session.document, viewState))
  ) {
    return staleResult(
      preview,
      operation,
      'Simplify preview is stale · reopen Simplify Model · nothing changed',
    )
  }

  if (preview.merge === null) {
    return staleResult(preview, operation, preview.status)
  }
  const applySkinReason = skinBlockReasonForIds(session.document, preview.scopePartIds, 'simplify')
  if (applySkinReason !== null) {
    return staleResult(preview, operation, applySkinReason)
  }
  const merge = preview.merge

  if (operation === 'geometry') {
    if (!merge.changed) {
      return {
        applied: false,
        result: merge,
        report: null,
        failure: null,
        scopePartIds: preview.scopePartIds,
        status:
          'No geometry changes · nothing merged · packing would only change ' +
          'texture layout',
        geometry: preview.geometry,
        packing: preview.packing,
        onlyTextureLayoutChanges: false,
        stale: false,
        operation,
      }
    }
    const applied = session.apply(() => merge.document)
    if (!applied) {
      return {
        applied: false,
        result: merge,
        report: null,
        failure: null,
        scopePartIds: preview.scopePartIds,
        status: 'Simplify Model made no document change',
        geometry: preview.geometry,
        packing: preview.packing,
        onlyTextureLayoutChanges: false,
        stale: false,
        operation,
      }
    }
    return {
      applied: true,
      result: merge,
      report: null,
      failure: null,
      scopePartIds: preview.scopePartIds,
      status: geometryOnlyStatus(merge, preview.geometry),
      geometry: preview.geometry,
      packing: preview.packing,
      onlyTextureLayoutChanges: false,
      stale: false,
      operation,
    }
  }

  if (operation === 'auto' && !merge.changed) {
    return {
      applied: false,
      result: merge,
      report: null,
      failure: null,
      scopePartIds: preview.scopePartIds,
      status: preview.status,
      geometry: preview.geometry,
      packing: preview.packing,
      onlyTextureLayoutChanges: false,
      stale: false,
      operation,
    }
  }

  const packed = packTextureSheet(
    merge.document,
    preview.scopePartIds,
    options,
  )
  if (!packed.ok) {
    return {
      applied: false,
      result: merge,
      report: null,
      failure: packed,
      scopePartIds: preview.scopePartIds,
      status: `${packed.message} · nothing changed`,
      geometry: preview.geometry,
      packing: planPacking(
        merge.document,
        preview.scopePartIds,
        options,
        merge.changed,
      ),
      onlyTextureLayoutChanges: false,
      stale: false,
      operation,
    }
  }

  const applied = session.apply(() => packed.document)
  if (!applied) {
    return {
      applied: false,
      result: merge,
      report: packed.report,
      failure: null,
      scopePartIds: preview.scopePartIds,
      status: 'Simplify Model made no document change',
      geometry: preview.geometry,
      packing: preview.packing,
      onlyTextureLayoutChanges: false,
      stale: false,
      operation,
    }
  }

  const onlyTextureLayoutChanges = !merge.changed
  return {
    applied: true,
    result: merge,
    report: packed.report,
    failure: null,
    scopePartIds: preview.scopePartIds,
    status: merge.changed
      ? successStatus(merge, preview.geometry, packed.report)
      : layoutOnlyStatus(packed.report),
    geometry: preview.geometry,
    packing: preview.packing,
    onlyTextureLayoutChanges,
    stale: false,
    operation,
  }
}

/**
 * Run Simplify Model end to end: preview the geometry and optional sheet
 * first, then commit the chosen operation. `auto` preserves the legacy
 * merge-then-pack flow only when geometry actually merged; a no-merge scope
 * requires explicit `operation: 'pack'` (or preview + apply) to relayout
 * textures.
 */
export function runSimplifyModelAction(
  input: SimplifyModelActionInput,
): SimplifyModelActionResult {
  const operation = input.operation ?? 'auto'
  const preview = previewSimplifyModelAction(input)
  return applySimplifyModelPreview({
    session: input.session,
    viewState: input.viewState,
    preview,
    operation,
    options: input.options,
  })
}
