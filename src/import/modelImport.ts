/**
 * Browser import orchestration for editable glTF/GLB models.
 *
 * This module joins the intake, conversion, and material steps into one
 * candidate model that the editor session can commit as a single undoable
 * edit. Nothing here touches a live document: the caller validates the
 * result, checks its request/session guard, then appends the candidate with
 * `appendImportedModel`.
 *
 * A failure returns every actionable issue plus the companion names that were
 * missing, so the UI can keep the current selection alive and ask for the
 * named files. The decoded Three.js scene is always disposed before the
 * result returns, whether the import succeeded or failed.
 */

import {
  cloneJsonRecord,
  type GroupRecord,
  type JsonRecord,
  type MaterialRecord,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import type {
  GltfImportFile,
  GltfImportIssue,
  GltfImportWarning,
} from './gltfImport'
import {
  loadPreparedGltfImport,
  prepareGltfImport,
} from './gltfImport'
import {
  convertGltfScene,
  type GltfSceneConversionStats,
} from './gltfScene'
import {
  importGltfMaterials,
  type GltfMaterialImportStats,
} from './gltfMaterials'

export type ImportModelPhase =
  | 'validating'
  | 'loading'
  | 'converting'
  | 'materials'

export interface ImportedModel {
  rootGroupId: string
  groups: readonly GroupRecord[]
  parts: readonly PartRecord[]
  textures: readonly TextureRecord[]
  /** Named-material records from the source (B2); appended atomically with parts. */
  materials: readonly MaterialRecord[]
  /** Source `asset.extras` contract (B3), merged per top-level key on append. */
  assetExtras?: JsonRecord
  warnings: readonly GltfImportWarning[]
  sceneStats: GltfSceneConversionStats
  materialStats: GltfMaterialImportStats
}

export interface ImportModelSuccess {
  ok: true
  model: ImportedModel
}

export interface ImportModelFailure {
  ok: false
  errors: GltfImportIssue[]
  /** Companion file names the user still needs to add, in source order. */
  missingResources: string[]
}

export type ImportModelResult = ImportModelSuccess | ImportModelFailure

export interface ImportModelOptions {
  /**
   * Fresh prefix for every group, part, vertex, face, and texture id. Reusing
   * a prefix would collide with the open project or an earlier import.
   */
  idPrefix: string
  /** Optional display name for the single import root group. */
  rootName?: string
  /** Called between async stages so the UI can show progress. */
  onProgress?: (phase: ImportModelPhase) => void
}

const MAIN_FILE_PATTERN = /\.(glb|gltf)$/i

function failure(
  errors: GltfImportIssue[],
  missingResources: string[] = missingResourcesFromErrors(errors),
): ImportModelFailure {
  return { ok: false, errors, missingResources }
}

function invalidPrefix(): ImportModelFailure {
  return failure(
    [
      {
        code: 'invalid-file-name',
        message: 'An import id prefix is required.',
      },
    ],
    [],
  )
}

/** Collect each missing companion name once, in the order it was reported. */
export function missingResourcesFromErrors(
  errors: readonly GltfImportIssue[],
): string[] {
  const seen = new Set<string>()
  const names: string[] = []

  for (const error of errors) {
    if (error.code !== 'missing-resource') {
      continue
    }
    const name = error.resource?.trim()
    if (name === undefined || name.length === 0 || seen.has(name)) {
      continue
    }
    seen.add(name)
    names.push(name)
  }

  return names
}

/**
 * Keep the previous selection when the user adds missing companions. Choosing
 * a new main model replaces the retained set so two main files can never reach
 * intake by accident.
 */
export function mergeCompanionSelection<T extends GltfImportFile>(
  retained: readonly T[],
  selected: readonly T[],
): T[] {
  if (selected.some((file) => MAIN_FILE_PATTERN.test(file.name))) {
    return [...selected]
  }

  const byName = new Map<string, T>()
  for (const file of [...retained, ...selected]) {
    byName.set(file.name, file)
  }
  return [...byName.values()]
}

/**
 * Validate, load, convert, and materialize a local file selection. All work is
 * candidate-only; callers decide whether it is still current before applying.
 */
export async function importModelFiles(
  files: readonly GltfImportFile[],
  options: ImportModelOptions,
): Promise<ImportModelResult> {
  const idPrefix = options.idPrefix.trim()
  if (idPrefix.length === 0) {
    return invalidPrefix()
  }

  options.onProgress?.('validating')
  const prepared = await prepareGltfImport(files)
  if (!prepared.ok) {
    return failure(prepared.errors)
  }

  options.onProgress?.('loading')
  const loaded = await loadPreparedGltfImport(prepared.preparation)
  if (!loaded.ok) {
    return failure(loaded.errors)
  }

  try {
    options.onProgress?.('converting')
    const converted = convertGltfScene(loaded, {
      idPrefix,
      rootName: options.rootName,
    })
    if (!converted.ok) {
      return failure(converted.errors)
    }

    options.onProgress?.('materials')
    const materials = await importGltfMaterials(converted.scene, {
      idPrefix,
    })
    if (!materials.ok) {
      return failure(materials.errors)
    }

    return {
      ok: true,
      model: {
        rootGroupId: converted.scene.rootGroupId,
        groups: converted.scene.groups,
        parts: materials.parts,
        textures: materials.textures,
        materials: materials.materials,
        ...(converted.scene.assetExtras === undefined
          ? {}
          : { assetExtras: converted.scene.assetExtras }),
        warnings: materials.warnings,
        sceneStats: converted.scene.stats,
        materialStats: materials.stats,
      },
    }
  } finally {
    loaded.dispose()
  }
}

/**
 * Append a candidate import as one new snapshot without mutating
 * `document`. Asset extras merge per top-level key, later import wins;
 * merged values are deep-cloned so neither side shares references.
 */
export function appendImportedModel(
  document: ProjectDocument,
  model: Pick<ImportedModel, 'parts' | 'groups' | 'textures' | 'materials' | 'assetExtras'>,
): ProjectDocument {
  const mergedAssetExtras =
    document.assetExtras === undefined && model.assetExtras === undefined
      ? undefined
      : {
          ...cloneJsonRecord(document.assetExtras ?? {}),
          ...cloneJsonRecord(model.assetExtras ?? {}),
        }
  return {
    ...document,
    groups: [...document.groups, ...model.groups],
    parts: [...document.parts, ...model.parts],
    textures: [...document.textures, ...model.textures],
    materials: [...(document.materials ?? []), ...(model.materials ?? [])],
    ...(mergedAssetExtras === undefined
      ? {}
      : { assetExtras: mergedAssetExtras }),
  }
}

export interface ImportedSelection {
  /** Editable part to select after the import, when the model has geometry. */
  partId: string | null
  /** Root group to select when the model produced no editable parts. */
  groupId: string | null
}

/** Prefer a part with geometry and fall back to the import root group. */
export function importedSelection(model: ImportedModel): ImportedSelection {
  const part =
    model.parts.find((candidate) => candidate.mesh.faces.length > 0) ??
    model.parts[0]

  if (part !== undefined) {
    return { partId: part.id, groupId: null }
  }
  return { partId: null, groupId: model.rootGroupId }
}

export interface ImportApplyGuard {
  /** Token captured when this import started. */
  requestId: number
  /** Latest issued file-operation token. */
  latestRequestId: number
  /** Session revision captured when this import started. */
  startRevision: number
  /** Session revision just before applying. */
  currentRevision: number
  /** Document snapshot captured when this import started. */
  startDocument: ProjectDocument
  /** Current session document just before applying. */
  currentDocument: ProjectDocument
  /** Whether a gesture holds the session open. */
  isEditing: boolean
}

/**
 * A candidate import may mutate the scene only when no newer file operation
 * started, the session is idle, and the document is still the exact snapshot
 * the import began against.
 */
export function canApplyImportedModel(guard: ImportApplyGuard): boolean {
  return (
    guard.requestId === guard.latestRequestId &&
    !guard.isEditing &&
    guard.startRevision === guard.currentRevision &&
    guard.startDocument === guard.currentDocument
  )
}
