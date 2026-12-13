/**
 * Pure model behind the Paint-mode sheet/UV panel: selection
 * availability, reversible previews and commits for
 * `create-paint-sheet`, `project-uv` and `transform-uv`. Every
 * operation delegates to the shared pure ops in `../paint/sheetOps`
 * (the same code the MCP planner wraps), so GUI and scripted results
 * agree exactly. Lock/visibility gating mirrors the planner: a locked
 * or hidden part disables every section (the planner still rechecks
 * on commit).
 */

import type { ProjectDocument, Rgba, TextureRecord } from '../editor/document'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi } from '../scripting/liveEditorApi'
import { isPartHidden, type PartViewState } from '../editor/editability'
import { partLockedBlock } from '../editor/editPolicy'
import { isProjectAtlasTexture } from '../paint/allocateUv'
import {
  SheetOpError,
  allocateFaceRegionDocument,
  createPaintSheetDocument,
  projectUvDocument,
  setSheetLayoutDocument,
  transformUvDocument,
  type CreatePaintSheetParams,
  type ProjectUvParams,
  type SetSheetLayoutParams,
  type TransformUvParams,
} from '../paint/sheetOps'
import { analyzeUvLayout } from '../paint/uvLayoutAnalysis'
import { facePaintBounds } from '../paint/fillFace'
import type { MappedFace } from '../editor/document'

/** Useful texel dimensions for one face (P08), shared with MCP face-paint inspection. */
export interface SheetFaceResolution {
  faceId: string
  textureId: string | null
  paintBounds: { x: number; y: number; width: number; height: number } | null
}

/**
 * Report the selected face's useful texel dimensions: its paint bounds
 * (the same `facePaintBounds` the MCP `face-paint` inspection returns),
 * so the panel and scripted callers agree on the working resolution.
 * Unmapped or degenerate faces report null bounds.
 */
export function sheetFaceResolution(
  document: ProjectDocument,
  faceId: string,
): SheetFaceResolution {
  for (const part of document.parts) {
    const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
    if (face === undefined) continue
    if (face.textureId === null) {
      return { faceId, textureId: null, paintBounds: null }
    }
    const texture = document.textures.find((t) => t.id === face.textureId)
    if (texture === undefined) {
      return { faceId, textureId: face.textureId, paintBounds: null }
    }
    return {
      faceId,
      textureId: texture.id,
      paintBounds: facePaintBounds(texture, face as MappedFace),
    }
  }
  return { faceId, textureId: null, paintBounds: null }
}

export type SheetPanelRequest =
  | ({ kind: 'create'; fill?: boolean } & CreatePaintSheetParams)
  | ({ kind: 'project' } & ProjectUvParams)
  | ({ kind: 'transform' } & TransformUvParams)
  | ({ kind: 'set-layout' } & SetSheetLayoutParams)

export interface SheetWarnings {
  textureId: string
  outOfRangeFaceIds: string[]
  degenerateFaceIds: string[]
  overlapFaceIds: string[]
  overlapPairCount: number
  truncated: boolean
  /** Current UV loop polygons (sheet pixels) for every flagged face. */
  highlightPolygons: Array<{ faceId: string; points: Array<{ x: number; y: number }> }>
}

/** Warning summary for one sheet, from the shared pure analysis. */
/**
 * Editable pattern presets (P09): the existing MCP pattern commands
 * offered in the panel with editable seed/palette. Builders return
 * plain command objects; preview/apply execute them through the shared
 * live planner on a throwaway session, so GUI and MCP validation,
 * preflight and clipping agree exactly.
 */
export interface PatternPreset {
  id: string
  label: string
}

export const PATTERN_PRESETS: readonly PatternPreset[] = [
  { id: 'window-grid', label: 'Window grid' },
  { id: 'vent', label: 'Vent slats' },
  { id: 'grille', label: 'Crossed grille' },
  { id: 'hazard-bands', label: 'Hazard bands' },
  { id: 'dotted-lights', label: 'Dotted lights' },
  { id: 'industrial-panels', label: 'Industrial panels' },
]

export type PatternPresetId = (typeof PATTERN_PRESETS)[number]['id']

export interface PatternPresetOptions {
  seed?: number
  colorA?: Rgba
  colorB?: Rgba
}

/** Build the MCP command for one preset on one explicit face. */
export function buildPatternPresetCommand(
  presetId: PatternPresetId,
  faceId: string,
  options: PatternPresetOptions = {},
): Record<string, unknown> {
  const colorA = options.colorA ?? [200, 30, 30, 255]
  const colorB = options.colorB ?? [70, 80, 90, 255]
  if (presetId === 'industrial-panels') {
    return {
      type: 'industrial-panels',
      faceId,
      seed: options.seed ?? 1,
      density: 0.5,
      palette: [colorA, colorB],
      pitch: 16,
    }
  }
  return {
    type: 'paint-pattern',
    faceId,
    pattern: presetId,
    color: colorA,
    ...(presetId === 'window-grid' ? { columns: 2, rows: 2 } : { pitch: 16 }),
  }
}

export type PatternPresetPreview =
  | { ok: true; document: ProjectDocument }
  | { ok: false; error: string }

/** Preview a preset command on a throwaway session; the input document is never touched. */
export function previewPatternPreset(
  document: ProjectDocument,
  viewState: PartViewState,
  command: Record<string, unknown>,
): PatternPresetPreview {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => viewState,
  })
  const result = api.execute({ dslVersion: 1, baseRevision: 0, commands: [command] })
  if (!result.ok) {
    return { ok: false, error: result.issues[0]?.message ?? 'pattern preview failed' }
  }
  return { ok: true, document: session.document }
}

/** Apply a preset command through the shared planner; throws SheetOpError on rejection. */
export function applyPatternPreset(
  document: ProjectDocument,
  viewState: PartViewState,
  command: Record<string, unknown>,
): ProjectDocument {
  const preview = previewPatternPreset(document, viewState, command)
  if (!preview.ok) {
    throw new SheetOpError('invalid-paint-region', 'faceId', preview.error)
  }
  return preview.document
}

export function sheetWarningsFor(
  document: ProjectDocument,
  textureId: string | null,
): SheetWarnings | null {
  if (textureId === null) {
    return null
  }
  const analysis = analyzeUvLayout(document, textureId)
  if (analysis === null) {
    return null
  }
  const outOfRangeFaceIds = analysis.faces
    .filter((row) => row.outOfRange)
    .map((row) => row.faceId)
  const degenerateFaceIds = analysis.faces
    .filter((row) => row.degenerate)
    .map((row) => row.faceId)
  const overlapFaceIds = [
    ...new Set(
      analysis.overlaps.flatMap((pair) => [pair.faceA.faceId, pair.faceB.faceId]),
    ),
  ]
  const flagged = new Set([
    ...outOfRangeFaceIds,
    ...degenerateFaceIds,
    ...overlapFaceIds,
  ])
  const highlightPolygons: SheetWarnings['highlightPolygons'] = []
  for (const part of document.parts) {
    for (const face of part.mesh.faces) {
      if (!flagged.has(face.id) || face.textureId !== textureId) {
        continue
      }
      highlightPolygons.push({
        faceId: face.id,
        points: face.uvs.map((uv) => ({ x: uv.u * analysis.width, y: uv.v * analysis.height })),
      })
    }
  }
  return {
    textureId,
    outOfRangeFaceIds,
    degenerateFaceIds,
    overlapFaceIds,
    overlapPairCount: analysis.totals.overlapPairCount,
    truncated: analysis.totals.truncated,
    highlightPolygons,
  }
}

/** Lock-button state for one sheet's layout. */
export function sheetLockControl(
  document: ProjectDocument,
  textureId: string | null,
): { locked: boolean; canToggle: boolean; reason: string | null } {
  if (textureId === null) {
    return { locked: false, canToggle: false, reason: 'No sheet selected' }
  }
  const texture = document.textures.find((candidate) => candidate.id === textureId)
  if (texture === undefined) {
    return { locked: false, canToggle: false, reason: 'Sheet not found' }
  }
  if (texture.layout?.locked === true) {
    return { locked: true, canToggle: true, reason: null }
  }
  if (texture.layout === undefined || texture.layout.regions.length === 0) {
    return {
      locked: false,
      canToggle: false,
      reason: 'Name regions before locking',
    }
  }
  return { locked: false, canToggle: true, reason: null }
}

export interface SheetPanelSelection {
  partId: string | null
  partIds: readonly string[]
  faceIds: readonly string[]
}

export interface SheetPanelAvailability {
  partId: string | null
  createEnabled: boolean
  createReason: string | null
  projectEnabled: boolean
  projectReason: string | null
  transformEnabled: boolean
  transformReason: string | null
  /** The one imported sheet every mapped selected face shares, if any. */
  sheetTextureId: string | null
  /** Non-atlas textures available as project targets, in document order. */
  targetTextureIds: string[]
}

export interface SheetPreviewPolygon {
  faceId: string
  points: Array<{ x: number; y: number }>
}

export type SheetPreview =
  | {
      ok: true
      kind: 'project' | 'transform'
      textureId: string
      polygons: SheetPreviewPolygon[]
      document: ProjectDocument
    }
  | { ok: false; kind: 'project' | 'transform'; error: string }

/** Apply one panel request through the shared pure ops. Throws SheetOpError. */
export function applySheetRequest(
  document: ProjectDocument,
  request: SheetPanelRequest,
): ProjectDocument {
  switch (request.kind) {
    case 'create':
      return request.fill === true
        ? allocateFaceRegionDocument(document, request).document
        : createPaintSheetDocument(document, request).document
    case 'project':
      return projectUvDocument(document, request).document
    case 'transform':
      return transformUvDocument(document, request).document
    case 'set-layout':
      return setSheetLayoutDocument(document, request).document
  }
}

/**
 * Compute a reversible preview for project/transform requests: runs the
 * pure op on the committed document (never mutates it) and reads the
 * resulting UV loops back as canvas pixel polygons on the target sheet.
 */
export function computeSheetPreview(
  document: ProjectDocument,
  request: Extract<SheetPanelRequest, { kind: 'project' | 'transform' }>,
): SheetPreview {
  try {
    const next = applySheetRequest(document, request)
    const textureId =
      request.kind === 'project'
        ? request.textureId
        : (next.parts
            .find((part) => part.id === request.partId)
            ?.mesh.faces.find((face) => face.id === request.faceIds[0])
            ?.textureId ?? null)
    if (textureId === null) {
      return { ok: false, kind: request.kind, error: 'Preview has no target sheet' }
    }
    const texture = next.textures.find((candidate) => candidate.id === textureId)
    if (texture === undefined) {
      return { ok: false, kind: request.kind, error: 'Preview target sheet is missing' }
    }
    const part = next.parts.find((candidate) => candidate.id === request.partId)
    const polygons: SheetPreviewPolygon[] = []
    for (const faceId of request.faceIds) {
      const face = part?.mesh.faces.find((candidate) => candidate.id === faceId)
      if (face === undefined || face.textureId === null) continue
      polygons.push({
        faceId,
        points: face.uvs.map((uv) => ({
          x: uv.u * texture.width,
          y: uv.v * texture.height,
        })),
      })
    }
    return { ok: true, kind: request.kind, textureId, polygons, document: next }
  } catch (error) {
    return {
      ok: false,
      kind: request.kind,
      error: error instanceof SheetOpError ? error.message : 'Preview failed',
    }
  }
}

function isArbitraryOn(
  face: { textureId: string | null },
  texture: TextureRecord | undefined,
): boolean {
  return (
    face.textureId !== null &&
    texture !== undefined &&
    texture.kind === 'imported' &&
    !isProjectAtlasTexture(texture)
  )
}

/** Deterministic free texture id derived from a sheet name. */
export function uniqueSheetTextureId(
  document: ProjectDocument,
  name: string,
): string {
  const slug =
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'sheet'
  const base = `sheet-${slug}`
  const taken = new Set(document.textures.map((texture) => texture.id))
  let candidate = base
  let suffix = 2
  while (taken.has(candidate)) {
    candidate = `${base}-${suffix}`
    suffix += 1
  }
  return candidate
}

/**
 * Which panel sections are enabled for the current selection. Create
 * needs exactly one solid face; project needs solid-or-same-sheet
 * faces (and a target sheet); transform needs same-sheet arbitrary
 * faces only. Locked/hidden parts and multi-part selections disable
 * everything with an inline reason.
 */
export function sheetPanelAvailability(
  document: ProjectDocument,
  selection: SheetPanelSelection,
  viewState: PartViewState,
): SheetPanelAvailability {
  const targetTextureIds = document.textures
    .filter(
      (texture) =>
        texture.kind === 'imported' && !isProjectAtlasTexture(texture),
    )
    .map((texture) => texture.id)

  const disabled = (
    reason: string,
  ): SheetPanelAvailability => ({
    partId: selection.partId,
    createEnabled: false,
    createReason: reason,
    projectEnabled: false,
    projectReason: reason,
    transformEnabled: false,
    transformReason: reason,
    sheetTextureId: null,
    targetTextureIds,
  })

  if (selection.partId === null || selection.partIds.length !== 1) {
    return disabled('Select faces on one part')
  }
  const part = document.parts.find(
    (candidate) => candidate.id === selection.partId,
  )
  if (part === undefined) {
    return disabled('Select faces on one part')
  }
  const lockBlock = partLockedBlock(document, part.id, viewState)
  if (lockBlock !== null) {
    return disabled(lockBlock.message)
  }
  if (isPartHidden(part.id, viewState)) {
    return disabled(`part "${part.id}" is hidden`)
  }

  const faces = selection.faceIds
    .map((faceId) => part.mesh.faces.find((face) => face.id === faceId))
    .filter((face) => face !== undefined)
  if (faces.length !== selection.faceIds.length) {
    return disabled('Selection spans multiple parts')
  }

  const textureOf = (textureId: string | null): TextureRecord | undefined =>
    textureId === null
      ? undefined
      : document.textures.find((candidate) => candidate.id === textureId)

  const mappedSheets = new Set<string>()
  let hasSolid = false
  let hasAtlasMapped = false
  for (const face of faces) {
    if (face.textureId === null) {
      hasSolid = true
      continue
    }
    const texture = textureOf(face.textureId)
    if (texture !== undefined && isArbitraryOn(face, texture)) {
      mappedSheets.add(texture.id)
    } else {
      hasAtlasMapped = true
    }
  }
  const sheetTextureId =
    mappedSheets.size === 1 ? [...mappedSheets][0] : null

  // Create: exactly one solid face.
  const onlyFace = faces.length === 1 ? faces[0] : undefined
  const createEnabled = onlyFace !== undefined && onlyFace.textureId === null
  const createReason = createEnabled
    ? null
    : faces.length === 0
      ? 'Select a face'
      : faces.length > 1
        ? 'Select exactly one face'
        : 'Face is already mapped'

  const sheetLocked =
    sheetTextureId !== null &&
    document.textures.find((t) => t.id === sheetTextureId)?.layout?.locked ===
      true

  // Project: solid or same-sheet arbitrary faces, with a target sheet.
  let projectReason: string | null = null
  if (faces.length === 0) {
    projectReason = 'Select at least one face'
  } else if (sheetLocked) {
    projectReason = 'Sheet layout is locked'
  } else if (hasAtlasMapped) {
    projectReason = 'Selection mixes atlas faces'
  } else if (mappedSheets.size > 1) {
    projectReason = 'Selection spans multiple sheets'
  } else if (sheetTextureId === null && targetTextureIds.length === 0) {
    projectReason = 'No paint sheet yet — create one first'
  }
  const projectEnabled = projectReason === null

  // Transform: same-sheet arbitrary faces only.
  let transformReason: string | null = null
  if (faces.length === 0) {
    transformReason = 'Select at least one face'
  } else if (sheetLocked) {
    transformReason = 'Sheet layout is locked'
  } else if (hasAtlasMapped) {
    transformReason = 'Atlas faces cannot be transformed'
  } else if (mappedSheets.size > 1) {
    transformReason = 'Selection spans multiple sheets'
  } else if (hasSolid) {
    transformReason = 'Faces must already be on a sheet'
  } else if (sheetTextureId === null) {
    transformReason = 'Faces must already be on a sheet'
  }
  const transformEnabled = transformReason === null

  return {
    partId: part.id,
    createEnabled,
    createReason,
    projectEnabled,
    projectReason,
    transformEnabled,
    transformReason,
    sheetTextureId,
    targetTextureIds,
  }
}
