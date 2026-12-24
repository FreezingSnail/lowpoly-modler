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
 * is bounded well below the native scene IPC ceiling. The live API keeps the
 * legacy `scene-too-large` failure when no desktop host is available, and
 * otherwise hands the same encoded bytes to the editor-owned native save
 * picker as a bounded pending/poll delivery (see `SceneExportDeliveryResult`).
 */

import type { ProjectDocument } from '../editor/document'
import { visiblePosedBounds } from '../export/turntableFraming'
import { exportProjectGlb } from '../export/exportGlb'
import {
  SharedRigExportError,
  type ExportProjectGlbOptions,
  type GlbExportMode,
  type GlbExportProfile,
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
  | 'unknown-camera'
  | 'incompatible-clip'
  | 'shared-rig-required'
  | 'shared-rig-changed'
  | 'unknown-group'
  | 'invalid-root-group'
  | 'incompatible-shared-rig'
  | 'skinned-export-unsupported'
  | 'export-failed'
  | 'scene-too-large'

/** Delivery outcome kinds for an oversized desktop export. */
export type SceneExportDeliveryOutcome =
  | 'pending'
  | 'delivered'
  | 'canceled'
  | 'failed'
  | 'busy'
  | 'stale'
  | 'unsupported-host'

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
   * Serializer profile (S6). Omitted keeps the legacy rigid behavior
   * (byte-identical). `'skeletal'` selects the skin-v1 bundled/model-only
   * export or, with `mode: 'animation-library'`, the mesh-free
   * skin-declared library verified on Godot 4.7.2's animation_library
   * importer. Mixed profiles are refused by the exporter by name.
   */
  profile?: GlbExportProfile
  /**
   * Scope the model-only export to this group's subtree (plus its
   * transform-only ancestor chain). Requires explicit
   * `mode: 'model-only'`; omitted mode defaults to the legacy bundled
   * export and is incompatible.
   */
  rootGroupId?: string
  /**
   * Opaque poll token for an oversized desktop delivery. Present only on a
   * `{baseRevision, requestId}` poll request; every start-only field is
   * rejected alongside it.
   */
  requestId?: string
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

/**
 * Bounded pending/poll result for an oversized GLB delivered through the
 * editor-owned native save picker. The payload never crosses the protocol:
 * only a fixed outcome, the suggested/saved display name, media type and
 * exact byte count are reported. No filesystem path is ever included.
 */
export interface SceneExportDeliveryResult {
  ok: true
  outcome: SceneExportDeliveryOutcome
  /** Current session revision when the outcome was decided. */
  revision: number
  /** Opaque project generation token; a replacement changes it. */
  generation: string
  /** Suggested name while pending, saved display name after delivery. */
  filename?: string
  mediaType?: typeof SCENE_EXPORT_MEDIA_TYPE
  /** Exact exported GLB byte count, untouched by delivery. */
  byteLength?: number
  /** Minted token for `pending` and every terminal outcome. */
  requestId?: string
  /** Owning picker kind when another native picker blocks the start. */
  kind?: 'open' | 'import' | 'component' | 'normal-map' | 'export'
  /** Fixed, path-free text on `failed` only. */
  error?: string
}

export type SceneExportResult =
  | import('./sceneGifExport').GifStatus
  | SceneExportSuccess
  | SceneExportFailure
  | SceneExportDeliveryResult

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

const REQUEST_FIELDS = new Set([
  'baseRevision',
  'mode',
  'profile',
  'clipIds',
  'rootGroupId',
  'requestId',
])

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

  // Poll shape: exactly {baseRevision, requestId}. Every start-only field is
  // rejected so a poll can never begin a second export or reroute its mode.
  if (value.requestId !== undefined) {
    const keys = Object.keys(value)
    if (
      keys.length !== 2 ||
      !keys.includes('baseRevision') ||
      !keys.includes('requestId')
    ) {
      throw invalidArguments(
        'export_scene.requestId may only be supplied as exactly {baseRevision, requestId}.',
      )
    }
    const requestId = value.requestId
    if (
      typeof requestId !== 'string' ||
      requestId.length === 0 ||
      requestId.length > 128
    ) {
      throw invalidArguments(
        'export_scene.requestId must be a nonempty string of at most 128 characters.',
      )
    }
    return { baseRevision, requestId }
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

  let profile: GlbExportProfile | undefined
  if (value.profile !== undefined) {
    if (value.profile !== 'rigid' && value.profile !== 'skeletal') {
      throw invalidArguments(
        'export_scene.profile must be "rigid" or "skeletal".',
      )
    }
    profile = value.profile
  }

  const request: SceneExportRequest = { baseRevision }
  if (mode !== undefined) {
    request.mode = mode
  }
  if (profile !== undefined) {
    request.profile = profile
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
function sliceDocumentToGroup(
  document: ProjectDocument,
  rootGroupId: string,
  options: { rejectSharedRigIntersection: boolean; requireParts: boolean },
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

  if (options.rejectSharedRigIntersection && document.sharedRig !== undefined) {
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
  if (options.requireParts && parts.length === 0) {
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
    // Skin records belong to their parts: keep only records for included
    // parts so the static-export guard refuses exactly when the scoped
    // geometry is skinned (a disjoint scope stays exportable).
    ...(document.skins === undefined
      ? {}
      : {
          skins: document.skins.filter((skin) =>
            parts.some((part) => part.id === skin.partId)),
        }),
  }
}

/**
 * File-producing scope for one static group export. Rejects any scope
 * intersecting the declared Shared Rig (see {@link sliceDocumentToGroup}).
 */
export function scopeDocumentToGroup(
  document: ProjectDocument,
  rootGroupId: string,
): ProjectDocument {
  return sliceDocumentToGroup(document, rootGroupId, {
    rejectSharedRigIntersection: true,
    requireParts: true,
  })
}

/**
 * Read-only measurement view of one group's subtree for geometry counting
 * (asset checks): same subtree + ancestor-chain slice as
 * {@link scopeDocumentToGroup}, clips and Shared Rig declaration stripped,
 * but a rig intersection is NOT rejected and an empty subtree yields an
 * empty-parts document instead of `empty-scene`. This view must never be
 * fed to the file-producing exporter as a sliced rig — it exists so a
 * rigged asset's delivered (full-document, model-only) geometry can be
 * measured without slicing the rig for a static subgroup export.
 */
export function measurementDocumentToGroup(
  document: ProjectDocument,
  rootGroupId: string,
): ProjectDocument {
  return sliceDocumentToGroup(document, rootGroupId, {
    rejectSharedRigIntersection: false,
    requireParts: false,
  })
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
    case 'skinned-export-unsupported':
      return new SceneExportError('skinned-export-unsupported', error.message)
  }
}

/** One encoded, unbounded GLB artifact shared by inline and native delivery. */
export interface SceneExportArtifact {
  revision: number
  filename: string
  mediaType: typeof SCENE_EXPORT_MEDIA_TYPE
  byteLength: number
  /** Exact GLB bytes; never serialized into a scene response here. */
  bytes: Uint8Array
}

/**
 * Encode one committed document as a GLB without applying a size cap.
 *
 * The request revision must already match the editor revision; the live API
 * owns that check so an export cannot race with a committed edit. This is the
 * shared encoder behind both the bounded inline response and the oversized
 * native-delivery path, so the two always produce identical bytes.
 */
export async function buildSceneGlb(
  document: ProjectDocument,
  revision: number,
  request: SceneExportRequest,
): Promise<SceneExportArtifact> {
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

  // The legacy baseRevision-only request calls the exporter exactly as
  // before, so its bytes stay identical to the pre-mode bundled export.
  const exportOptions: ExportProjectGlbOptions =
    request.rootGroupId !== undefined
      ? { mode: 'model-only' }
      : request.mode === undefined && request.clipIds === undefined && request.profile === undefined
        ? {}
        : {
            mode,
            ...(request.profile === undefined
              ? {}
              : { profile: request.profile }),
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

  return {
    revision,
    filename: glbFileName(document.name, mode),
    mediaType: SCENE_EXPORT_MEDIA_TYPE,
    byteLength: bytes.byteLength,
    bytes: new Uint8Array(bytes),
  }
}

/**
 * Export one committed document as a bounded base64 GLB.
 *
 * A payload above the inline cap returns the legacy `scene-too-large` failure.
 * The live API calls {@link buildSceneGlb} directly so an oversized desktop
 * export can instead be delivered through the editor-owned native picker.
 */
export async function exportSceneGlb(
  document: ProjectDocument,
  revision: number,
  request: SceneExportRequest,
  options: SceneExportOptions = {},
): Promise<SceneExportSuccess> {
  const artifact = await buildSceneGlb(document, revision, request)
  const maxBytes = options.maxBytes ?? MAX_SCENE_EXPORT_BYTES
  if (artifact.byteLength > maxBytes) {
    throw new SceneExportError(
      'scene-too-large',
      `The encoded GLB is ${artifact.byteLength} bytes, above the ${maxBytes}-byte export limit.`,
    )
  }

  return {
    ok: true,
    revision: artifact.revision,
    filename: artifact.filename,
    mediaType: artifact.mediaType,
    byteLength: artifact.byteLength,
    glb: bytesToBase64(artifact.bytes),
  }
}
