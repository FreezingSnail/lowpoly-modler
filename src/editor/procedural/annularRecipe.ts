/**
 * VUB.4: persisted annular recipes, ownership, geometry signatures and safe
 * regeneration/bake planning.
 *
 * A recipe is the declarative source beside ordinary editable geometry. The
 * resolved part mesh stays authoritative for display, paint, render and
 * export; the recipe only records the generator inputs, the ids it owns and
 * an FNV-1a 64-bit signature of the geometry it produced. Regeneration
 * verifies that signature first, so an authored mesh edit makes the recipe
 * stale and rejects before anything is rewritten.
 */

import {
  ANNULAR_RECIPE_VERSION,
  cloneProceduralRecipes,
  type AnnularRecipeContourPoint,
  type AnnularRecipeParams,
  type AnnularRecipeRecord,
  type Face,
  type Mesh,
  type PartRecord,
  type ProjectDocument,
  type RecipeOwnership,
} from '../document'
import {
  ANNULAR_SECTOR_SHAPE,
  createAnnularSectorPart,
  normalizeAnnularSectorSpec,
  type AnnularSectorInput,
  type NormalizedAnnularSectorSpec,
} from './annularSector'

/** Decimal digits in an FNV-1a 64-bit hexadecimal digest. */
export const RECIPE_SIGNATURE_LENGTH = 16

/**
 * FNV-1a 64-bit over canonical JSON. An integrity/drift fingerprint, not a
 * security hash. The canonical payload deliberately excludes appearance
 * (colour, UVs, materials) so painting does not stale a recipe, while vertex
 * ids/positions and face ids/corner order do.
 */
function fnv1a64(canonical: string): string {
  let hash = 0xcbf29ce484222325n
  const prime = 0x100000001b3n
  for (let index = 0; index < canonical.length; index += 1) {
    hash ^= BigInt(canonical.charCodeAt(index))
    hash = (hash * prime) & 0xffffffffffffffffn
  }
  return hash.toString(16).padStart(RECIPE_SIGNATURE_LENGTH, '0')
}

/** FNV-1a 64-bit hexadecimal digest of one canonical string (VUB.5 reuse). */
export function fnv1a64Hex(canonical: string): string {
  return fnv1a64(canonical)
}

/** Stable geometry signature for one resolved mesh. */
export function annularMeshSignature(mesh: Mesh): string {
  return fnv1a64(
    JSON.stringify({
      vertices: mesh.vertices.map((vertex) => [
        vertex.id,
        vertex.position.x,
        vertex.position.y,
        vertex.position.z,
      ]),
      faces: mesh.faces.map((face) => [face.id, face.vertexIds]),
    }),
  )
}

/** Stable geometry signature for one resolved part. */
export function annularPartSignature(part: PartRecord): string {
  return annularMeshSignature(part.mesh)
}

/** Normalized generator params copied from a validated spec. */
export function annularRecipeParams(
  spec: NormalizedAnnularSectorSpec,
  smoothShading?: boolean,
): AnnularRecipeParams {
  return {
    innerRadius: spec.innerRadius,
    outerRadius: spec.outerRadius,
    height: spec.height,
    spanDegrees: spec.spanDegrees,
    segments: spec.segments,
    ...(spec.contour === undefined
      ? {}
      : {
          contour: spec.contour.map(
            (point): AnnularRecipeContourPoint => ({
              radial: point.radial,
              axial: point.axial,
            }),
          ),
        }),
    ...(smoothShading === true ? { smoothShading: true } : {}),
  }
}

/** Ownership ids read from a resolved part in document order. */
export function annularRecipeOwnership(part: PartRecord): RecipeOwnership {
  return {
    partId: part.id,
    vertexIds: part.mesh.vertices.map((vertex) => vertex.id),
    faceIds: part.mesh.faces.map((face) => face.id),
  }
}

/** Build the persisted recipe record for one newly resolved annular part. */
export function createAnnularRecipeRecord(
  part: PartRecord,
  spec: NormalizedAnnularSectorSpec,
  smoothShading?: boolean,
): AnnularRecipeRecord {
  return {
    kind: ANNULAR_SECTOR_SHAPE,
    version: ANNULAR_RECIPE_VERSION,
    partId: part.id,
    params: annularRecipeParams(spec, smoothShading),
    ownership: annularRecipeOwnership(part),
    signature: annularPartSignature(part),
  }
}

/** True when the part geometry no longer matches the recipe signature. */
export function isAnnularRecipeStale(
  recipe: AnnularRecipeRecord,
  part: PartRecord,
): boolean {
  return annularPartSignature(part) !== recipe.signature
}

function cloneParams(params: AnnularRecipeParams): AnnularRecipeParams {
  return {
    innerRadius: params.innerRadius,
    outerRadius: params.outerRadius,
    height: params.height,
    spanDegrees: params.spanDegrees,
    segments: params.segments,
    ...(params.contour === undefined
      ? {}
      : {
          contour: params.contour.map((point) => ({
            radial: point.radial,
            axial: point.axial,
          })),
        }),
    ...(params.smoothShading === undefined
      ? {}
      : { smoothShading: params.smoothShading }),
  }
}

/** Field overrides accepted by the update planner. */
export interface AnnularRecipeUpdateInput {
  innerRadius?: number
  outerRadius?: number
  height?: number
  spanDegrees?: number
  segments?: number
  /** Replacement contour; null clears back to the rectangular section. */
  contour?: readonly AnnularRecipeContourPoint[] | null
}

export type AnnularRecipePlanErrorCode =
  | 'unknown-recipe'
  | 'recipe-malformed'
  | 'recipe-stale'
  | 'recipe-conflict'
  | 'invalid-recipe-update'
  | 'recipe-rebuild-failed'

export interface AnnularRecipePlanError {
  ok: false
  code: AnnularRecipePlanErrorCode
  field: string
  message: string
}

export type AnnularRecipePlanResult =
  | { ok: true; document: ProjectDocument; changed: boolean }
  | AnnularRecipePlanError

function planError(
  code: AnnularRecipePlanErrorCode,
  field: string,
  message: string,
): AnnularRecipePlanError {
  return { ok: false, code, field, message }
}

function specFromRecipe(recipe: AnnularRecipeRecord): NormalizedAnnularSectorSpec {
  const input: AnnularSectorInput = {
    innerRadius: recipe.params.innerRadius,
    outerRadius: recipe.params.outerRadius,
    height: recipe.params.height,
    spanDegrees: recipe.params.spanDegrees,
    segments: recipe.params.segments,
    ...(recipe.params.contour === undefined
      ? {}
      : { contour: recipe.params.contour }),
  }
  return normalizeAnnularSectorSpec(input)
}

function idsMatch(owned: readonly string[], actual: readonly string[]): boolean {
  if (owned.length !== actual.length) {
    return false
  }
  return owned.every((id, index) => id === actual[index])
}

/** True when a face carries appearance that must not be silently dropped. */
function hasDependentAppearance(face: Face): boolean {
  return face.textureId !== null || face.materialId != null
}

/**
 * Preserve compatible face appearance from the previous resolved mesh.
 * Faces whose corner vertex ids are unchanged keep every authored field
 * (paint mapping, UVs, materials, colours, flags) and only take the new
 * face id. A dropped face with texture/material dependence is a conflict,
 * reported before any write.
 */
export function reconcileFaceAppearance(
  oldFaces: readonly Face[],
  newFaces: readonly Face[],
): { faces: Face[] } | { conflictFaceIds: string[] } {
  const oldByCorners = new Map<string, Face>()
  for (const face of oldFaces) {
    oldByCorners.set(face.vertexIds.join('\u0000'), face)
  }
  const consumed = new Set<string>()
  const faces: Face[] = newFaces.map((face) => {
    const key = face.vertexIds.join('\u0000')
    const previous = oldByCorners.get(key)
    if (previous === undefined) {
      return face
    }
    consumed.add(previous.id)
    return {
      ...previous,
      id: face.id,
      vertexIds: [...face.vertexIds],
    }
  })
  const conflictFaceIds: string[] = []
  for (const face of oldFaces) {
    if (!consumed.has(face.id) && hasDependentAppearance(face)) {
      conflictFaceIds.push(face.id)
    }
  }
  return conflictFaceIds.length > 0 ? { conflictFaceIds } : { faces }
}

/**
 * Regenerate one annular part in place after verifying recipe ownership and
 * geometry signature. Returns a new document with the same part id,
 * transform, parent, pivot, extras, authored keys and compatible face paint.
 * Any failure leaves the input untouched.
 */
export function planAnnularRecipeUpdate(
  document: ProjectDocument,
  partId: string,
  overrides: AnnularRecipeUpdateInput,
  occupiedIds: Iterable<string>,
): AnnularRecipePlanResult {
  const recipes = document.recipes ?? []
  const recipe = recipes.find(
    (candidate): candidate is AnnularRecipeRecord =>
      candidate.kind === ANNULAR_SECTOR_SHAPE && candidate.partId === partId,
  )
  if (recipe === undefined) {
    return planError(
      'unknown-recipe',
      'partId',
      `part "${partId}" has no persisted procedural recipe`,
    )
  }
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    return planError('unknown-recipe', 'partId', `unknown part "${partId}"`)
  }
  if (recipe.kind !== ANNULAR_SECTOR_SHAPE || recipe.version !== ANNULAR_RECIPE_VERSION) {
    return planError(
      'recipe-malformed',
      'partId',
      `part "${partId}" has an unsupported recipe kind or version`,
    )
  }
  let currentSpec: NormalizedAnnularSectorSpec
  try {
    currentSpec = specFromRecipe(recipe)
  } catch (error) {
    return planError(
      'recipe-malformed',
      'params',
      error instanceof Error ? error.message : 'invalid stored recipe parameters',
    )
  }
  if (
    !idsMatch(recipe.ownership.vertexIds, part.mesh.vertices.map((vertex) => vertex.id)) ||
    !idsMatch(recipe.ownership.faceIds, part.mesh.faces.map((face) => face.id))
  ) {
    return planError(
      'recipe-stale',
      'partId',
      `part "${partId}" topology no longer matches the recipe ownership; bake or rebake the recipe before regenerating`,
    )
  }
  if (annularPartSignature(part) !== recipe.signature) {
    return planError(
      'recipe-stale',
      'partId',
      `part "${partId}" geometry was edited after the recipe was generated; bake or rebake it before regenerating`,
    )
  }

  const mergedContour =
    'contour' in overrides
      ? overrides.contour === null || overrides.contour === undefined
        ? undefined
        : overrides.contour
      : currentSpec.contour
  let nextSpec: NormalizedAnnularSectorSpec
  try {
    nextSpec = normalizeAnnularSectorSpec({
      innerRadius: overrides.innerRadius ?? currentSpec.innerRadius,
      outerRadius: overrides.outerRadius ?? currentSpec.outerRadius,
      height: overrides.height ?? currentSpec.height,
      spanDegrees: overrides.spanDegrees ?? currentSpec.spanDegrees,
      segments: overrides.segments ?? currentSpec.segments,
      ...(mergedContour === undefined ? {} : { contour: mergedContour }),
    })
  } catch (error) {
    return planError(
      'invalid-recipe-update',
      'partId',
      error instanceof Error ? error.message : 'invalid recipe update',
    )
  }

  const smoothShading = recipe.params.smoothShading === true
  const unchanged =
    JSON.stringify(annularRecipeParams(currentSpec, smoothShading)) ===
    JSON.stringify(annularRecipeParams(nextSpec, smoothShading))
  if (unchanged) {
    return { ok: true, document, changed: false }
  }

  let built: ReturnType<typeof createAnnularSectorPart>
  try {
    built = createAnnularSectorPart({
      id: part.id,
      name: part.name,
      parentGroupId: part.parentGroupId,
      position: part.position,
      rotation: part.rotation,
      scale: part.scale,
      innerRadius: nextSpec.innerRadius,
      outerRadius: nextSpec.outerRadius,
      height: nextSpec.height,
      spanDegrees: nextSpec.spanDegrees,
      segments: nextSpec.segments,
      ...(nextSpec.contour === undefined ? {} : { contour: nextSpec.contour }),
      smoothShading,
      occupiedIds,
      path: 'recipe',
    })
  } catch (error) {
    return planError(
      'recipe-rebuild-failed',
      'partId',
      error instanceof Error ? error.message : 'failed to rebuild the annular part',
    )
  }
  if (!built.ok) {
    const first = built.issues[0]
    return planError(
      'recipe-rebuild-failed',
      'params',
      first?.message ?? 'failed to rebuild the annular part',
    )
  }

  const reconciled = reconcileFaceAppearance(part.mesh.faces, built.part.mesh.faces)
  if ('conflictFaceIds' in reconciled) {
    return planError(
      'recipe-conflict',
      'partId',
      `regeneration would drop mapped/material faces ${reconciled.conflictFaceIds.join(', ')}; bake or clear that paint before regenerating`,
    )
  }

  const nextPart: PartRecord = {
    ...part,
    mesh: {
      vertices: built.part.mesh.vertices,
      faces: reconciled.faces,
    },
  }
  const nextRecipe: AnnularRecipeRecord = {
    kind: ANNULAR_SECTOR_SHAPE,
    version: ANNULAR_RECIPE_VERSION,
    partId: part.id,
    params: annularRecipeParams(nextSpec, smoothShading),
    ownership: annularRecipeOwnership(nextPart),
    signature: annularPartSignature(nextPart),
  }

  return {
    ok: true,
    changed: true,
    document: {
      ...document,
      parts: document.parts.map((candidate) =>
        candidate.id === part.id ? nextPart : candidate,
      ),
      recipes: recipes.map((candidate) =>
        candidate.kind === ANNULAR_SECTOR_SHAPE && candidate.partId === part.id
          ? nextRecipe
          : candidate,
      ),
    },
  }
}

/**
 * Bake one recipe: drop the record while keeping the current resolved
 * geometry and appearance completely unchanged. Returns an unchanged
 * document with `changed: false` only when the recipe is already absent.
 */
export function planAnnularRecipeBake(
  document: ProjectDocument,
  partId: string,
): AnnularRecipePlanResult {
  const recipes = document.recipes ?? []
  const exists = recipes.some(
    (candidate) =>
      candidate.kind === ANNULAR_SECTOR_SHAPE && candidate.partId === partId,
  )
  if (!exists) {
    return planError(
      'unknown-recipe',
      'partId',
      `part "${partId}" has no persisted procedural recipe`,
    )
  }
  return {
    ok: true,
    changed: true,
    document: {
      ...document,
      recipes: cloneProceduralRecipes(
        recipes.filter(
          (candidate) =>
            !(candidate.kind === ANNULAR_SECTOR_SHAPE && candidate.partId === partId),
        ),
      ),
    },
  }
}

/** Copy recipe params back into a mutable update record for tests/tools. */
export function annularRecipeUpdateFromParams(
  params: AnnularRecipeParams,
): AnnularRecipeUpdateInput {
  return {
    innerRadius: params.innerRadius,
    outerRadius: params.outerRadius,
    height: params.height,
    spanDegrees: params.spanDegrees,
    segments: params.segments,
    ...(params.contour === undefined ? {} : { contour: cloneParams(params).contour }),
  }
}
