/**
 * Revision-pinned GLB export for the desktop scene bridge.
 *
 * `export_scene` is read-only: it exports the committed document at exactly the
 * inspected revision through the existing `exportProjectGlb` path, which keeps
 * the authored group hierarchy, geometry, atlas textures and committed clips.
 * It never reads or writes the live selection, viewport, editor previews,
 * animation workspace or Undo history.
 *
 * The suggested filename and media type are produced here so a host can save
 * the artifact without supplying any filesystem destination. The embedded GLB
 * is bounded well below the native scene IPC ceiling; an oversize asset is
 * reported as a stable `scene-too-large` failure instead of being truncated.
 */

import type { ProjectDocument } from '../editor/document'
import { visiblePosedBounds } from '../export/turntableFraming'
import { exportProjectGlb } from '../export/exportGlb'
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
  | 'export-failed'
  | 'scene-too-large'

/** Fully normalized export request pinned to one committed revision. */
export interface SceneExportRequest {
  baseRevision: number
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

const REQUEST_FIELDS = new Set(['baseRevision'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate the outer `export_scene` arguments.
 *
 * The tool accepts no filesystem destination or naming fields. A missing or
 * unsafe revision and every unknown field are rejected before the document is
 * read.
 */
export function parseSceneExportRequest(value: unknown): SceneExportRequest {
  if (!isRecord(value)) {
    throw new SceneExportError(
      'invalid-arguments',
      'export_scene arguments must be an object.',
    )
  }
  for (const key of Object.keys(value)) {
    if (!REQUEST_FIELDS.has(key)) {
      throw new SceneExportError(
        'invalid-arguments',
        `export_scene does not accept field "${key}".`,
      )
    }
  }

  const baseRevision = value.baseRevision
  if (
    typeof baseRevision !== 'number' ||
    !Number.isSafeInteger(baseRevision) ||
    baseRevision < 0
  ) {
    throw new SceneExportError(
      'invalid-arguments',
      'export_scene.baseRevision must be a non-negative JavaScript-safe integer.',
    )
  }

  return { baseRevision }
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
  _request: SceneExportRequest,
  options: SceneExportOptions = {},
): Promise<SceneExportSuccess> {
  if (visiblePosedBounds(document, new Set<string>()) === null) {
    throw new SceneExportError(
      'empty-scene',
      'The committed project has no visible geometry to export.',
    )
  }

  const maxBytes = options.maxBytes ?? MAX_SCENE_EXPORT_BYTES

  let bytes: ArrayBuffer
  try {
    bytes = await exportProjectGlb(document)
  } catch (error) {
    if (error instanceof SceneExportError) {
      throw error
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
    filename: glbFileName(document.name),
    mediaType: SCENE_EXPORT_MEDIA_TYPE,
    byteLength: bytes.byteLength,
    glb: bytesToBase64(new Uint8Array(bytes)),
  }
}
