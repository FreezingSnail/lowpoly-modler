/**
 * Revision-pinned GLB export for the desktop scene bridge.
 *
 * `export_scene` is read-only: it exports the committed document at exactly the
 * inspected revision through the existing `exportProjectGlb` path, which keeps
 * the authored group hierarchy, geometry, atlas textures and committed clips.
 * It never reads or writes the live selection, viewport, editor previews,
 * animation workspace or Undo history.
 *
 * Modes mirror the editor exporter: omitted or `model-with-animations` is the
 * legacy bundled request, `model-only` drops clips, and
 * `animation-library` exports the declared Shared Rig hierarchy plus an
 * explicit selection of stored clip ids (with no meshes or images, and with
 * no visible geometry required). Request shape is validated first, then the
 * pinned revision, then the clip selection against the committed snapshot.
 *
 * The suggested filename and media type are produced here so a host can save
 * the artifact without supplying any filesystem destination. The embedded GLB
 * is bounded well below the native scene IPC ceiling; an oversize asset is
 * reported as a stable `scene-too-large` failure instead of being truncated.
 */

import type { ProjectDocument } from '../editor/document'
import { visiblePosedBounds } from '../export/turntableFraming'
import { exportProjectGlb } from '../export/exportGlb'
import {
  SharedRigExportError,
  type ExportProjectGlbOptions,
  type GlbExportMode,
} from '../export/sharedRigExport'
import { glbFileName } from '../ui/exportFile'
import { bytesToBase64 } from './sceneRender'

/**
 * Largest accepted GLB payload in bytes.
 *
 * Base64 expands a payload to four thirds of its size. This bound leaves ample
 * room for JSON framing inside the 16 MiB native scene response limit.
 */
export const MAX_SCENE_EXPORT_BYTES = 8 * 1024 * 1024

/** Media type of the returned binary artifact. */
export const SCENE_EXPORT_MEDIA_TYPE = 'model/gltf-binary'

export type SceneExportFailureCode =
  | 'invalid-arguments'
  | 'stale-revision'
  | 'empty-scene'
  | 'unknown-clip'
  | 'incompatible-clip'
  | 'shared-rig-required'
  | 'shared-rig-changed'
  | 'unknown-group'
  | 'invalid-root-group'
  | 'incompatible-shared-rig'
  | 'export-failed'
  | 'scene-too-large'

/** The three revision-pinned GLB shapes accepted by `export_scene`. */
export const SCENE_EXPORT_MODES: readonly GlbExportMode[] = [
  'model-with-animations',
  'model-only',
  'animation-library',
]

/** Fully normalized export request pinned to one committed revision. */
export interface SceneExportRequest {
  baseRevision: number
  /**
   * Export shape. Omitted means `model-with-animations`, the legacy bundled
   * model request.
   */
  mode?: GlbExportMode
  /**
   * Stored clip ids to export. Present only for `animation-library`; a
   * nonempty array of distinct exact ids.
   */
  clipIds?: string[]
  /**
   * Scope the model-only export to this group's subtree (plus its
   * transform-only ancestor chain). Requires explicit
   * `mode: 'model-only'`; omitted mode defaults to the legacy bundled
   * export and is incompatible.
   */
  rootGroupId?: string
}

/** Successful export result carried over the scene IPC and MCP boundary. */
export interface SceneExportSuccess {
  ok: true
  revision: number
  /** Safe `.glb` name derived from the committed project name. */
  filename: string
  mediaType: typeof SCENE_EXPORT_MEDIA_TYPE
  /** Exact encoded GLB byte length. */
  byteLength: number
  /** Standard base64 of one GLB (glTF binary) asset. */
  glb: string
}

export interface SceneExportFailure {
  ok: false
  code: SceneExportFailureCode
  message: string
}

export type SceneExportResult = SceneExportSuccess | SceneExportFailure

/** Typed failure thrown by the export helper before it reaches the IPC. */
export class SceneExportError extends Error {
  readonly code: SceneExportFailureCode

  constructor(code: SceneExportFailureCode, message: string) {
    super(message)
    this.name = 'SceneExportError'
    this.code = code
  }
}

export interface SceneExportOptions {
  /** Test seam for the bounded payload; defaults to the documented limit. */
  maxBytes?: number
}

const REQUEST_FIELDS = new Set(['baseRevision', 'mode', 'clipIds', 'rootGroupId'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalidArguments(message: string): SceneExportError {
  return new SceneExportError('invalid-arguments', message)
}

/**
 * Validate the outer `export_scene` arguments.
 *
 * The tool accepts no filesystem destination or naming fields. A missing or
 * unsafe revision, an unknown mode, a malformed library selection and every
 * unknown field are rejected before the document is read. `clipIds` is
 * accepted only in `animation-library` mode, where a nonempty array of
 * distinct nonblank stored clip ids is required; clips are never inferred,
 * omitted or reordered here.
 */
export function parseSceneExportRequest(value: unknown): SceneExportRequest {
  if (!isRecord(value)) {
    throw invalidArguments('export_scene arguments must be an object.')
  }
  for (const key of Object.keys(value)) {
    if (!REQUEST_FIELDS.has(key)) {
      throw invalidArguments(`export_scene does not accept field "${key}".`)
    }
  }

  const baseRevision = value.baseRevision
  if (
    typeof baseRevision !== 'number' ||
    !Number.isSafeInteger(baseRevision) ||
    baseRevision < 0
  ) {
    throw invalidArguments(
      'export_scene.baseRevision must be a non-negative JavaScript-safe integer.',
    )
  }

  let mode: GlbExportMode | undefined
  if (value.mode !== undefined) {
    if (
      typeof value.mode !== 'string' ||
      !SCENE_EXPORT_MODES.includes(value.mode as GlbExportMode)
    ) {
      throw invalidArguments(
        'export_scene.mode must be "model-with-animations", "model-only" or "animation-library".',
      )
    }
    mode = value.mode as GlbExportMode
  }

  let clipIds: string[] | undefined
  if (value.clipIds !== undefined) {
    if (mode !== 'animation-library') {
      throw invalidArguments(
        'export_scene.clipIds may only be supplied with mode "animation-library".',
      )
    }
    if (!Array.isArray(value.clipIds) || value.clipIds.length === 0) {
      throw invalidArguments(
        'export_scene.clipIds must be a nonempty array of stored clip ids for an animation-library export.',
      )
    }
    const seen = new Set<string>()
    for (const clipId of value.clipIds) {
      if (typeof clipId !== 'string' || !/\S/.test(clipId)) {
        throw invalidArguments(
          'export_scene.clipIds entries must be nonblank stored clip id strings.',
        )
      }
      if (seen.has(clipId)) {
        throw invalidArguments(
          `export_scene.clipIds repeats clip "${clipId}".`,
        )
      }
      seen.add(clipId)
    }
    clipIds = [...value.clipIds]
  } else if (mode === 'animation-library') {
    throw invalidArguments(
      'export_scene.clipIds must be a nonempty array of stored clip ids for an animation-library export.',
    )
  }

  let rootGroupId: string | undefined
  if (value.rootGroupId !== undefined) {
    if (typeof value.rootGroupId !== 'string' || !/\S/.test(value.rootGroupId)) {
      throw invalidArguments(
        'export_scene.rootGroupId must be a nonblank group id string.',
      )
    }
    // Omitted mode defaults to the legacy bundled (model-with-animations)
    // export, so a scoped export must say model-only explicitly.
    if (mode !== 'model-only') {
      throw invalidArguments(
        'export_scene.rootGroupId may only be supplied with mode "model-only".',
      )
    }
    rootGroupId = value.rootGroupId
  }

  const request: SceneExportRequest = { baseRevision }
  if (mode !== undefined) {
    request.mode = mode
  }
  if (clipIds !== undefined) {
    request.clipIds = clipIds
  }
  if (rootGroupId !== undefined) {
    request.rootGroupId = rootGroupId
  }
  return request
}

/**
 * Derive the scoped document for one static group export: the root
 * group's subtree (groups + descendant parts) plus its ancestor chain
 * as transform-only groups, materials/textures referenced by included
 * faces only (a texture record is kept by reference even when its
 * owner part is excluded), clips dropped, and any Shared Rig
 * declaration removed. A rig intersecting the scope or the ancestor
 * chain (root control or any recorded control group) is rejected;
 * a wholly disjoint rig simply does not participate. The input
 * document is never mutated.
 */
export function scopeDocumentToGroup(
  document: ProjectDocument,
  rootGroupId: string,
): ProjectDocument {
  const groupsById = new Map(document.groups.map((group) => [group.id, group]))
  if (!groupsById.has(rootGroupId)) {
    if (document.parts.some((part) => part.id === rootGroupId)) {
      throw new SceneExportError(
        'invalid-root-group',
        `export_scene.rootGroupId "${rootGroupId}" is a part, not a group.`,
      )
    }
    throw new SceneExportError(
      'unknown-group',
      `export_scene.rootGroupId "${rootGroupId}" does not name a group in the committed document.`,
    )
  }

  const ancestors = new Set<string>()
  let cursor = groupsById.get(rootGroupId)?.parentGroupId ?? null
  while (cursor !== null && groupsById.has(cursor) && !ancestors.has(cursor)) {
    ancestors.add(cursor)
    cursor = groupsById.get(cursor)?.parentGroupId ?? null
  }

  const childrenByParent = new Map<string, string[]>()
  for (const group of document.groups) {
    if (group.parentGroupId !== null) {
      const siblings = childrenByParent.get(group.parentGroupId) ?? []
      siblings.push(group.id)
      childrenByParent.set(group.parentGroupId, siblings)
    }
  }
  const subtree = new Set<string>([rootGroupId])
  const queue = [rootGroupId]
  while (queue.length > 0) {
    const current = queue.pop() as string
    for (const child of childrenByParent.get(current) ?? []) {
      if (!subtree.has(child)) {
        subtree.add(child)
        queue.push(child)
      }
    }
  }

  if (document.sharedRig !== undefined) {
    const rigGroupIds = new Set<string>([
      document.sharedRig.rootGroupId,
      ...document.sharedRig.controls.map((control) => control.groupId),
    ])
    const intersects = [...rigGroupIds].some(
      (id) => subtree.has(id) || ancestors.has(id),
    )
    if (intersects) {
      throw new SceneExportError(
        'incompatible-shared-rig',
        'export_scene.rootGroupId scope intersects the declared Shared Rig; scoped export is incompatible.',
      )
    }
  }

  const parts = document.parts.filter(
    (part) => part.parentGroupId !== null && subtree.has(part.parentGroupId),
  )
  if (parts.length === 0) {
    throw new SceneExportError(
      'empty-scene',
      `export_scene.rootGroupId "${rootGroupId}" contains no descendant parts to export.`,
    )
  }

  const includedGroups = new Set([...ancestors, ...subtree])
  const materialIds = new Set<string>()
  const textureIds = new Set<string>()
  for (const part of parts) {
    for (const face of part.mesh.faces) {
      const materialId = (face as { materialId?: string | null }).materialId
      if (typeof materialId === 'string' && materialId.length > 0) {
        materialIds.add(materialId)
      }
      const textureId = (face as { textureId?: string | null }).textureId
      if (typeof textureId === 'string' && textureId.length > 0) {
        textureIds.add(textureId)
      }
    }
  }

  return {
    ...document,
    groups: document.groups.filter((group) => includedGroups.has(group.id)),
    parts,
    textures: document.textures.filter((texture) => textureIds.has(texture.id)),
    materials: (document.materials ?? []).filter((material) =>
      materialIds.has(material.id),
    ),
    clips: [],
    sharedRig: undefined,
  }
}

/** Map one shared-rig exporter failure onto its stable MCP-facing code. */
function sceneExportErrorFrom(error: SharedRigExportError): SceneExportError {
  switch (error.code) {
    case 'unknown-clip':
      return new SceneExportError('unknown-clip', error.message)
    case 'incompatible-clip':
      return new SceneExportError('incompatible-clip', error.message)
    case 'shared-rig-required':
      return new SceneExportError('shared-rig-required', error.message)
    case 'shared-rig-changed':
    case 'invalid-shared-rig':
      return new SceneExportError('shared-rig-changed', error.message)
    case 'invalid-clip-selection':
    case 'invalid-export-mode':
      return new SceneExportError('invalid-arguments', error.message)
  }
}

/**
 * Export one committed document as a bounded base64 GLB.
 *
 * The request revision must already match the editor revision; the live API
 * owns that check so an export cannot race with a committed edit.
 */
export async function exportSceneGlb(
  document: ProjectDocument,
  revision: number,
  request: SceneExportRequest,
  options: SceneExportOptions = {},
): Promise<SceneExportSuccess> {
  const mode: GlbExportMode = request.mode ?? 'model-with-animations'

  // Scoped static-group export: derive the scoped document first (rig
  // intersection and empty-scope rejections happen before any export),
  // then run the unchanged model-only serializer and size bound on it.
  let exportDocument = document
  if (request.rootGroupId !== undefined) {
    exportDocument = scopeDocumentToGroup(document, request.rootGroupId)
    if (visiblePosedBounds(exportDocument, new Set<string>()) === null) {
      throw new SceneExportError(
        'empty-scene',
        `export_scene.rootGroupId "${request.rootGroupId}" contains no visible geometry to export.`,
      )
    }
  } else if (
    mode !== 'animation-library' &&
    visiblePosedBounds(document, new Set<string>()) === null
  ) {
    // Model exports keep the visible-geometry check. A library holding a
    // valid rig and clips is allowed even when the project has no meshes.
    throw new SceneExportError(
      'empty-scene',
      'The committed project has no visible geometry to export.',
    )
  }

  const maxBytes = options.maxBytes ?? MAX_SCENE_EXPORT_BYTES

  // The legacy baseRevision-only request calls the exporter exactly as
  // before, so its bytes stay identical to the pre-mode bundled export.
  const exportOptions: ExportProjectGlbOptions =
    request.rootGroupId !== undefined
      ? { mode: 'model-only' }
      : request.mode === undefined && request.clipIds === undefined
        ? {}
        : {
            mode,
            ...(request.clipIds === undefined
              ? {}
              : { clipIds: request.clipIds }),
          }

  let bytes: ArrayBuffer
  try {
    bytes = await exportProjectGlb(exportDocument, exportOptions)
  } catch (error) {
    if (error instanceof SceneExportError) {
      throw error
    }
    if (error instanceof SharedRigExportError) {
      throw sceneExportErrorFrom(error)
    }
    throw new SceneExportError(
      'export-failed',
      error instanceof Error
        ? `The exporter could not produce a GLB: ${error.message}`
        : 'The exporter could not produce a GLB.',
    )
  }

  if (bytes.byteLength > maxBytes) {
    throw new SceneExportError(
      'scene-too-large',
      `The encoded GLB is ${bytes.byteLength} bytes, above the ${maxBytes}-byte export limit.`,
    )
  }

  return {
    ok: true,
    revision,
    filename: glbFileName(document.name, mode),
    mediaType: SCENE_EXPORT_MEDIA_TYPE,
    byteLength: bytes.byteLength,
    glb: bytesToBase64(new Uint8Array(bytes)),
  }
}
