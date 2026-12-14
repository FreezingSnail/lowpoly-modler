/**
 * Selected-recipe model for the radial/annular procedural controls (VUB.6).
 *
 * Resolves the recipe owned by the current selection, turns editable field
 * drafts into validated planner overrides, runs the same regeneration
 * planners the DSL uses (so an ephemeral preview is byte-identical to the
 * committed result) and reports the estimated slot/geometry change. Pure and
 * DOM-free; the React panel and App wiring stay thin.
 */

import {
  collectGroupSubtree,
} from '../editor/copyPart'
import type {
  AnnularRecipeContourPoint,
  AnnularRecipeRecord,
  PartRecord,
  ProjectDocument,
  RadialAssemblyRecipeRecord,
} from '../editor/document'
import {
  MAX_GENERATED_PARTS_PER_BATCH,
  MAX_EXPANSION_FACES_PER_COMMAND,
  MAX_EXPANSION_STEPS_PER_COMMAND,
  MAX_EXPANSION_WORK_PER_BATCH,
} from '../scripting/editBatchDeclarations'
import {
  MAX_ANNULAR_SEGMENTS,
  MIN_ANNULAR_SEGMENTS,
  countAnnularSectorGeometry,
  normalizeAnnularSectorSpec,
  type NormalizedAnnularSectorSpec,
} from '../editor/procedural/annularSector'
import {
  planAnnularRecipeUpdate,
  type AnnularRecipeUpdateInput,
} from '../editor/procedural/annularRecipe'
import {
  planRadialAssemblyUpdate,
  type RadialAssemblyLimits,
  type RadialAssemblyUpdateInput,
} from '../editor/procedural/radialAssemblyRecipe'

/** Current editor selection used to resolve a recipe panel target. */
export interface RecipePanelSelection {
  partId: string | null
  groupId: string | null
}

/** One selected recipe the panel can edit. */
export type RecipePanelTarget =
  | {
      kind: 'radial'
      sourceGroupId: string
      sourceName: string
      recipe: RadialAssemblyRecipeRecord
    }
  | {
      kind: 'annular'
      partId: string
      partName: string
      recipe: AnnularRecipeRecord
    }

/** Numeric text fields for one radial assembly layout. */
export interface RadialDraft {
  count: string
  radius: string
  phaseDegrees: string
  sweepDegrees: string
}

/** One editable cross-section point as numeric text. */
export interface AnnularContourDraftPoint {
  radial: string
  axial: string
}

/** Numeric text fields and optional contour for one annular recipe. */
export interface AnnularDraft {
  innerRadius: string
  outerRadius: string
  height: string
  spanDegrees: string
  segments: string
  /** Null keeps the rectangular cross-section. */
  contour: AnnularContourDraftPoint[] | null
}

/** Draft payload emitted by the React panel. */
export type RecipePanelDraft =
  | { kind: 'radial'; values: RadialDraft }
  | { kind: 'annular'; values: AnnularDraft }

/** Parsed planner overrides or one field validation error. */
export type ParsedRecipeDraft =
  | { ok: true; kind: 'radial'; overrides: RadialAssemblyUpdateInput }
  | { ok: true; kind: 'annular'; overrides: AnnularRecipeUpdateInput }
  | { ok: false; field: string; message: string }

/** Estimate returned beside a successful preview. */
export interface RecipePreviewEstimate {
  added: number
  removed: number
  retained: number
  /** One-line human summary, e.g. `Adds 8 districts · 24 total`. */
  summary: string
}

/** Result of planning one draft against the committed document. */
export type RecipePreviewResult =
  | {
      ok: true
      document: ProjectDocument
      changed: boolean
      estimate: RecipePreviewEstimate
    }
  | { ok: false; code: string; field: string; message: string }

/** Shared limits keep preview and DSL expansion accounting identical. */
export const RECIPE_PANEL_LIMITS: RadialAssemblyLimits = {
  maxFacesPerCommand: MAX_EXPANSION_FACES_PER_COMMAND,
  maxPartsPerBatch: MAX_GENERATED_PARTS_PER_BATCH,
  maxWorkPerBatch: MAX_EXPANSION_WORK_PER_BATCH,
}

/** Result shown beneath the controls after a preview, commit or bake. */
export interface RecipePanelFeedback {
  ok: boolean
  message: string
  code?: string
  field?: string
  summary?: string
}

function findAnnularRecipe(
  document: ProjectDocument,
  partId: string,
): AnnularRecipeRecord | null {
  return (
    (document.recipes ?? []).find(
      (recipe): recipe is AnnularRecipeRecord =>
        recipe.kind === 'annular-sector' && recipe.partId === partId,
    ) ?? null
  )
}

function findRadialRecipe(
  document: ProjectDocument,
  sourceGroupId: string,
): RadialAssemblyRecipeRecord | null {
  return (
    (document.recipes ?? []).find(
      (recipe): recipe is RadialAssemblyRecipeRecord =>
        recipe.kind === 'radial-assembly' &&
        recipe.sourceGroupId === sourceGroupId,
    ) ?? null
  )
}

/**
 * Resolve the recipe the current selection owns. Annular recipes attach to
 * the selected part; radial assemblies attach to the selected source group.
 * Ordinary meshes and groups resolve to null so the panel stays hidden.
 */
export function resolveRecipePanelTarget(
  document: ProjectDocument,
  selection: RecipePanelSelection,
): RecipePanelTarget | null {
  if (selection.groupId !== null) {
    const recipe = findRadialRecipe(document, selection.groupId)
    const source = document.groups.find(
      (group) => group.id === selection.groupId,
    )
    if (recipe !== null && source !== undefined) {
      return {
        kind: 'radial',
        sourceGroupId: source.id,
        sourceName: source.name,
        recipe,
      }
    }
    return null
  }
  if (selection.partId !== null) {
    const recipe = findAnnularRecipe(document, selection.partId)
    const part = document.parts.find(
      (candidate) => candidate.id === selection.partId,
    )
    if (recipe !== null && part !== undefined) {
      return {
        kind: 'annular',
        partId: part.id,
        partName: part.name,
        recipe,
      }
    }
  }
  return null
}

/** Compact numeric text without floating-point noise. */
export function formatRecipeNumber(value: number): string {
  if (!Number.isFinite(value)) return ''
  const rounded = Math.round(value * 1e6) / 1e6
  return `${rounded}`
}

/** Ring radius measured from the recipe pivot to the source group root. */
export function radialRecipeRadius(
  document: ProjectDocument,
  recipe: RadialAssemblyRecipeRecord,
): number {
  const source = document.groups.find(
    (group) => group.id === recipe.sourceGroupId,
  )
  if (source === undefined) return 0
  const pivot = recipe.params.pivot
  return Math.hypot(
    source.position.x - pivot.x,
    source.position.y - pivot.y,
    source.position.z - pivot.z,
  )
}

/** Populate controlled inputs from the committed recipe. */
export function draftFromRecipeTarget(
  target: RecipePanelTarget,
  document: ProjectDocument,
): RecipePanelDraft {
  if (target.kind === 'radial') {
    return {
      kind: 'radial',
      values: {
        count: `${target.recipe.params.count}`,
        radius: `${radialRecipeRadius(document, target.recipe)}`,
        phaseDegrees: `${target.recipe.params.phaseDegrees}`,
        sweepDegrees: `${target.recipe.params.sweepDegrees}`,
      },
    }
  }
  const contour = target.recipe.params.contour
  return {
    kind: 'annular',
    values: {
      innerRadius: `${target.recipe.params.innerRadius}`,
      outerRadius: `${target.recipe.params.outerRadius}`,
      height: `${target.recipe.params.height}`,
      spanDegrees: `${target.recipe.params.spanDegrees}`,
      segments: `${target.recipe.params.segments}`,
      contour:
        contour === undefined
          ? null
          : contour.map((point) => ({
              radial: `${point.radial}`,
              axial: `${point.axial}`,
            })),
    },
  }
}

function parseFiniteField(
  value: string,
  field: string,
): { ok: true; value: number } | { ok: false; field: string; message: string } {
  const trimmed = value.trim()
  if (trimmed === '') {
    return { ok: false, field, message: `${field} is required` }
  }
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed)) {
    return { ok: false, field, message: `${field} must be a finite number` }
  }
  return { ok: true, value: parsed }
}

/** Validate the radial numeric fields before planning. */
export function parseRadialDraft(
  draft: RadialDraft,
): ParsedRecipeDraft {
  const count = parseFiniteField(draft.count, 'count')
  if (!count.ok) return count
  if (
    !Number.isSafeInteger(count.value) ||
    count.value < 1 ||
    count.value > MAX_EXPANSION_STEPS_PER_COMMAND
  ) {
    return {
      ok: false,
      field: 'count',
      message: `count must be a whole number in 1-${MAX_EXPANSION_STEPS_PER_COMMAND}`,
    }
  }
  const radius = parseFiniteField(draft.radius, 'radius')
  if (!radius.ok) return radius
  if (radius.value <= 0) {
    return {
      ok: false,
      field: 'radius',
      message: 'radius must be greater than 0',
    }
  }
  const phase = parseFiniteField(draft.phaseDegrees, 'phaseDegrees')
  if (!phase.ok) return phase
  const sweep = parseFiniteField(draft.sweepDegrees, 'sweepDegrees')
  if (!sweep.ok) return sweep
  if (Math.abs(sweep.value) > 360) {
    return {
      ok: false,
      field: 'sweepDegrees',
      message: 'sweepDegrees must be in -360..360',
    }
  }
  return {
    ok: true,
    kind: 'radial',
    overrides: {
      count: count.value,
      radius: radius.value,
      phaseDegrees: phase.value,
      sweepDegrees: sweep.value,
    },
  }
}

/** Validate the annular numeric fields and contour rows. */
export function parseAnnularDraft(
  draft: AnnularDraft,
): ParsedRecipeDraft {
  const inner = parseFiniteField(draft.innerRadius, 'innerRadius')
  if (!inner.ok) return inner
  if (inner.value <= 0) {
    return {
      ok: false,
      field: 'innerRadius',
      message: 'innerRadius must be greater than 0',
    }
  }
  const outer = parseFiniteField(draft.outerRadius, 'outerRadius')
  if (!outer.ok) return outer
  if (outer.value <= 0) {
    return {
      ok: false,
      field: 'outerRadius',
      message: 'outerRadius must be greater than 0',
    }
  }
  const height = parseFiniteField(draft.height, 'height')
  if (!height.ok) return height
  if (height.value <= 0) {
    return {
      ok: false,
      field: 'height',
      message: 'height must be greater than 0',
    }
  }
  const span = parseFiniteField(draft.spanDegrees, 'spanDegrees')
  if (!span.ok) return span
  if (span.value <= 0 || span.value > 360) {
    return {
      ok: false,
      field: 'spanDegrees',
      message: 'spanDegrees must be in (0, 360]',
    }
  }
  const segments = parseFiniteField(draft.segments, 'segments')
  if (!segments.ok) return segments
  if (
    !Number.isSafeInteger(segments.value) ||
    segments.value < MIN_ANNULAR_SEGMENTS ||
    segments.value > MAX_ANNULAR_SEGMENTS
  ) {
    return {
      ok: false,
      field: 'segments',
      message: `segments must be a whole number in ${MIN_ANNULAR_SEGMENTS}-${MAX_ANNULAR_SEGMENTS}`,
    }
  }

  let contour: AnnularRecipeContourPoint[] | null = null
  if (draft.contour !== null) {
    if (draft.contour.length < 3) {
      return {
        ok: false,
        field: 'contour',
        message: 'contour needs at least 3 points',
      }
    }
    const points: AnnularRecipeContourPoint[] = []
    for (let index = 0; index < draft.contour.length; index += 1) {
      const row = draft.contour[index]!
      const radial = parseFiniteField(row.radial, `contour[${index}].radial`)
      if (!radial.ok) return radial
      const axial = parseFiniteField(row.axial, `contour[${index}].axial`)
      if (!axial.ok) return axial
      points.push({ radial: radial.value, axial: axial.value })
    }
    contour = points
  }

  return {
    ok: true,
    kind: 'annular',
    overrides: {
      innerRadius: inner.value,
      outerRadius: outer.value,
      height: height.value,
      spanDegrees: span.value,
      segments: segments.value,
      ...(contour === null ? { contour: null } : { contour }),
    },
  }
}

/** Parse a panel draft without knowing its kind up front. */
export function parseRecipePanelDraft(
  draft: RecipePanelDraft,
): ParsedRecipeDraft {
  return draft.kind === 'radial'
    ? parseRadialDraft(draft.values)
    : parseAnnularDraft(draft.values)
}

/**
 * Id namespace for regenerating `targetPartId` in place: every document id
 * and every element id of the other parts. Mirrors the DSL planner's
 * regeneration namespace so preview vertex/face ids match the commit.
 */
function regenerationOccupiedIds(
  document: ProjectDocument,
  targetPartId: string,
): Set<string> {
  const occupied = new Set<string>([
    ...document.groups.map((group) => group.id),
    ...document.parts
      .filter((part) => part.id !== targetPartId)
      .map((part) => part.id),
    ...document.textures.map((texture) => texture.id),
    ...(document.materials ?? []).map((material) => material.id),
    ...document.clips.map((clip) => clip.id),
  ])
  for (const part of document.parts) {
    if (part.id === targetPartId) continue
    for (const vertex of part.mesh.vertices) occupied.add(vertex.id)
    for (const face of part.mesh.faces) occupied.add(face.id)
  }
  return occupied
}

function radialTargetSteps(
  recipe: RadialAssemblyRecipeRecord,
  countOverride: number | undefined,
): Set<number> {
  const count = countOverride ?? recipe.params.count
  const includeSource = recipe.params.includeSource
  const steps = new Set<number>()
  if (includeSource) steps.add(0)
  const lastStep = includeSource ? count - 1 : count
  for (let step = 1; step <= lastStep; step += 1) steps.add(step)
  return steps
}

function radialEstimate(
  document: ProjectDocument,
  recipe: RadialAssemblyRecipeRecord,
  overrides: RadialAssemblyUpdateInput,
): RecipePreviewEstimate {
  const ownedSteps = new Set(recipe.ownership.slots.map((slot) => slot.step))
  const targetSteps = radialTargetSteps(recipe, overrides.count)
  const addedSteps = [...targetSteps].filter((step) => !ownedSteps.has(step))
  const removedSteps = [...ownedSteps].filter((step) => !targetSteps.has(step))
  const retainedSteps = [...ownedSteps].filter((step) => targetSteps.has(step))
  let sourceParts: readonly PartRecord[] = []
  try {
    sourceParts = collectGroupSubtree(document, recipe.sourceGroupId).parts
  } catch {
    sourceParts = []
  }
  const partsPerSlot = sourceParts.length
  const facesPerSlot = sourceParts.reduce(
    (total, part) => total + part.mesh.faces.length,
    0,
  )
  const parts = addedSteps.length * partsPerSlot
  const faces = addedSteps.length * facesPerSlot
  const segments: string[] = []
  if (addedSteps.length > 0) {
    segments.push(
      `adds ${addedSteps.length} district ${
        addedSteps.length === 1 ? 'copy' : 'copies'
      } (~${parts} parts, ${faces} faces)`,
    )
  }
  if (removedSteps.length > 0) {
    segments.push(`removes ${removedSteps.length}`)
  }
  segments.push(
    `${targetSteps.size} slots total · ${retainedSteps.length} kept`,
  )
  const summary =
    addedSteps.length === 0 && removedSteps.length === 0
      ? `No layout change · ${targetSteps.size} slots`
      : segments.join(' · ')
  return {
    added: addedSteps.length,
    removed: removedSteps.length,
    retained: retainedSteps.length,
    summary,
  }
}

function annularNextSpec(
  recipe: AnnularRecipeRecord,
  overrides: AnnularRecipeUpdateInput,
): NormalizedAnnularSectorSpec | null {
  try {
    return normalizeAnnularSectorSpec({
      innerRadius: overrides.innerRadius ?? recipe.params.innerRadius,
      outerRadius: overrides.outerRadius ?? recipe.params.outerRadius,
      height: overrides.height ?? recipe.params.height,
      spanDegrees: overrides.spanDegrees ?? recipe.params.spanDegrees,
      segments: overrides.segments ?? recipe.params.segments,
      ...('contour' in overrides
        ? overrides.contour === null || overrides.contour === undefined
          ? {}
          : { contour: overrides.contour }
        : recipe.params.contour === undefined
          ? {}
          : { contour: recipe.params.contour }),
    })
  } catch {
    return null
  }
}

function annularEstimate(
  recipe: AnnularRecipeRecord,
  nextSpec: NormalizedAnnularSectorSpec,
): RecipePreviewEstimate {
  let currentFaces = 0
  try {
    currentFaces = countAnnularSectorGeometry(
      normalizeAnnularSectorSpec({
        innerRadius: recipe.params.innerRadius,
        outerRadius: recipe.params.outerRadius,
        height: recipe.params.height,
        spanDegrees: recipe.params.spanDegrees,
        segments: recipe.params.segments,
        ...(recipe.params.contour === undefined
          ? {}
          : { contour: recipe.params.contour }),
      }),
    ).faces
  } catch {
    currentFaces = 0
  }
  const next = countAnnularSectorGeometry(nextSpec)
  const changes: string[] = []
  if (nextSpec.segments !== recipe.params.segments) {
    changes.push(`segments ${recipe.params.segments} → ${nextSpec.segments}`)
  }
  if (
    nextSpec.innerRadius !== recipe.params.innerRadius ||
    nextSpec.outerRadius !== recipe.params.outerRadius
  ) {
    changes.push(
      `radii ${formatRecipeNumber(recipe.params.innerRadius)}-${formatRecipeNumber(
        recipe.params.outerRadius,
      )} → ${formatRecipeNumber(nextSpec.innerRadius)}-${formatRecipeNumber(
        nextSpec.outerRadius,
      )}`,
    )
  }
  if (nextSpec.height !== recipe.params.height) {
    changes.push(
      `height ${formatRecipeNumber(recipe.params.height)} → ${formatRecipeNumber(
        nextSpec.height,
      )}`,
    )
  }
  const currentContour = recipe.params.contour === undefined ? 'rectangle' : 'contour'
  const nextContour = nextSpec.contour === undefined ? 'rectangle' : 'contour'
  if (currentContour !== nextContour) {
    changes.push(`profile ${currentContour} → ${nextContour}`)
  }
  changes.push(
    currentFaces === next.faces
      ? `${next.faces} faces`
      : `${currentFaces} → ${next.faces} faces`,
  )
  return {
    added: 0,
    removed: 0,
    retained: 0,
    summary: changes.join(' · '),
  }
}

/**
 * Run the shared regeneration planner for one draft. The returned document
 * is exactly what the corresponding DSL command would commit, and planning
 * failures (stale ownership, edit conflicts, budgets, malformed input) are
 * surfaced without mutating the input document.
 */
export function planRecipePreview(
  target: RecipePanelTarget,
  document: ProjectDocument,
  draft: RecipePanelDraft,
  limits: RadialAssemblyLimits = RECIPE_PANEL_LIMITS,
): RecipePreviewResult {
  const parsed = parseRecipePanelDraft(draft)
  if (!parsed.ok) {
    return {
      ok: false,
      code: 'invalid-input',
      field: parsed.field,
      message: parsed.message,
    }
  }
  if (target.kind === 'radial') {
    if (parsed.kind !== 'radial') {
      return {
        ok: false,
        code: 'invalid-recipe-update',
        field: 'type',
        message: 'radial assembly expects radial layout fields',
      }
    }
    const result = planRadialAssemblyUpdate(
      document,
      target.sourceGroupId,
      parsed.overrides,
      limits,
    )
    if (!result.ok) {
      return {
        ok: false,
        code: result.code,
        field: result.field,
        message: result.message,
      }
    }
    return {
      ok: true,
      document: result.document,
      changed: result.changed,
      estimate: radialEstimate(document, target.recipe, parsed.overrides),
    }
  }
  if (parsed.kind !== 'annular') {
    return {
      ok: false,
      code: 'invalid-recipe-update',
      field: 'type',
      message: 'annular recipe expects annular dimension fields',
    }
  }
  const nextSpec = annularNextSpec(target.recipe, parsed.overrides)
  if (nextSpec === null) {
    return {
      ok: false,
      code: 'invalid-recipe-update',
      field: 'params',
      message: 'the proposed dimensions are not a valid annular section',
    }
  }
  const result = planAnnularRecipeUpdate(
    document,
    target.partId,
    parsed.overrides,
    regenerationOccupiedIds(document, target.partId),
  )
  if (!result.ok) {
    return {
      ok: false,
      code: result.code,
      field: result.field,
      message: result.message,
    }
  }
  return {
    ok: true,
    document: result.document,
    changed: result.changed,
    estimate: annularEstimate(target.recipe, nextSpec),
  }
}

/** DSL command that commits one draft through the normal one-undo path. */
export function recipeCommitCommand(
  target: RecipePanelTarget,
  draft: RecipePanelDraft,
):
  | { ok: true; command: { type: 'update-radial-assembly' } & RadialAssemblyUpdateInput & { sourceGroupId: string } }
  | { ok: true; command: { type: 'update-annular-recipe' } & AnnularRecipeUpdateInput & { partId: string } }
  | { ok: false; field: string; message: string } {
  const parsed = parseRecipePanelDraft(draft)
  if (!parsed.ok) return parsed
  if (target.kind === 'radial') {
    if (parsed.kind !== 'radial') {
      return {
        ok: false,
        field: 'type',
        message: 'radial assembly expects radial layout fields',
      }
    }
    return {
      ok: true,
      command: {
        type: 'update-radial-assembly',
        sourceGroupId: target.sourceGroupId,
        ...parsed.overrides,
      },
    }
  }
  if (parsed.kind !== 'annular') {
    return {
      ok: false,
      field: 'type',
      message: 'annular recipe expects annular dimension fields',
    }
  }
  const { contour, ...dimensions } = parsed.overrides
  if (contour === null && target.recipe.params.contour !== undefined) {
    return {
      ok: false,
      field: 'contour',
      message:
        'clearing a custom profile is not supported by the update command; set rectangle points instead',
    }
  }
  return {
    ok: true,
    command: {
      type: 'update-annular-recipe',
      partId: target.partId,
      ...dimensions,
      ...(contour === null || contour === undefined ? {} : { contour }),
    },
  }
}

/** DSL command that drops recipe ownership while keeping the resolved mesh. */
export function recipeBakeCommand(
  target: RecipePanelTarget,
):
  | { type: 'bake-recipe'; partId: string }
  | { type: 'bake-recipe'; sourceGroupId: string } {
  return target.kind === 'radial'
    ? { type: 'bake-recipe', sourceGroupId: target.sourceGroupId }
    : { type: 'bake-recipe', partId: target.partId }
}
