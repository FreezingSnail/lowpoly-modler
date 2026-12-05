/**
 * Browser-side live editor API for agent inspection and revision-checked DSL
 * execution.
 *
 * This layer binds the pure versioned DSL to the canonical `EditorSession`.
 * It exposes a small `inspect`/`execute` surface, plans the full resulting
 * document before touching the session, and commits a valid batch as one undo
 * step.
 *
 * Revision numbers are owned by `EditorSession` and advance on every committed
 * human or agent change. A batch is accepted only when its `baseRevision`
 * exactly matches the open revision. Project replacement advances the revision
 * instead of resetting it, so ids from a previously open project can never be
 * reused by accident.
 */

import type {
  EditBatchRequest,
  EditBatchResult,
  EditCommand,
  EditDslIssue,
  EditDslIssueCode,
  SceneInspection,
  SceneInspectionFace,
  SceneInspectionNode,
  SceneInspectionSelection,
} from './editDsl'
import { validateEditBatch } from './editDsl'
import type {
  Face,
  GroupRecord,
  MappedFace,
  PartRecord,
  ProjectDocument,
  Rgba,
  TextureRecord,
  Vec3,
} from '../editor/document'
import type { EditorSession } from '../editor/session'
import {
  imagePixelRect,
  intersectPixelRects,
  slotPixelRect,
  type PixelPoint,
} from '../paint/pixelCoordinates'

/** Property name where the live API is published on a host object. */
export const LIVE_EDITOR_API_PROPERTY = 'lowpolyEditorApi' as const

/** Selection as reported by the human editor. */
export type LiveEditorSelection = SceneInspectionSelection

/** Dependencies for {@link createLiveEditorApi}. */
export interface LiveEditorApiOptions {
  /** Session bound to the currently open project. */
  session: EditorSession
  /** Current human selection; defaults to an empty selection. */
  getSelection?: () => LiveEditorSelection
}

/** Inspection and revision-checked execution surface for agents. */
export interface LiveEditorApi {
  /** Snapshot of the open revision, selection, hierarchy and faces. */
  inspect(): SceneInspection
  /** Validate, plan and apply one batch as a single undo step. */
  execute(value: unknown): EditBatchResult
}

/** Minimal shape of the object that receives the installed API. */
type LiveEditorApiHost = Record<string, unknown>

const EMPTY_SELECTION: LiveEditorSelection = {
  partIds: [],
  groupIds: [],
  faceIds: [],
}

/** A planning failure that maps to one structured DSL issue. */
class EditPlanError extends Error {
  readonly issue: EditDslIssue

  constructor(issue: EditDslIssue) {
    super(issue.message)
    this.name = 'EditPlanError'
    this.issue = issue
  }
}

interface PlannedBatch {
  document: ProjectDocument
  affected: {
    partIds: string[]
    faceIds: string[]
  }
}

interface MutableAffected {
  partIds: string[]
  faceIds: string[]
  seenPartIds: Set<string>
  seenFaceIds: Set<string>
}

function issue(
  code: EditDslIssueCode,
  path: string,
  commandIndex: number | null,
  field: string,
  message: string,
): EditDslIssue {
  return { code, path, commandIndex, field, message }
}

function fail(issueValue: EditDslIssue): never {
  throw new EditPlanError(issueValue)
}

function cloneVec3(value: Vec3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function cloneRgba(value: Rgba): Rgba {
  return [value[0], value[1], value[2], value[3]]
}

/** Local-space bounds of a part mesh, or `null` when it has no vertices. */
function partBounds(
  part: PartRecord,
): { min: Vec3; max: Vec3 } | null {
  if (part.mesh.vertices.length === 0) {
    return null
  }

  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity

  for (const vertex of part.mesh.vertices) {
    minX = Math.min(minX, vertex.position.x)
    minY = Math.min(minY, vertex.position.y)
    minZ = Math.min(minZ, vertex.position.z)
    maxX = Math.max(maxX, vertex.position.x)
    maxY = Math.max(maxY, vertex.position.y)
    maxZ = Math.max(maxZ, vertex.position.z)
  }

  return {
    min: { x: minX, y: minY, z: minZ },
    max: { x: maxX, y: maxY, z: maxZ },
  }
}

function inspectionNode(node: GroupRecord | PartRecord): SceneInspectionNode {
  const result: SceneInspectionNode = {
    id: node.id,
    name: node.name,
    parentGroupId: node.parentGroupId,
    position: cloneVec3(node.position),
    rotation: { ...node.rotation },
    scale: cloneVec3(node.scale),
    pivot: cloneVec3(node.pivot),
  }

  if ('mesh' in node) {
    const bounds = partBounds(node)
    if (bounds !== null) {
      result.bounds = bounds
    }
  }

  return result
}

function inspectionFace(
  partId: string,
  face: Face,
): SceneInspectionFace {
  return {
    id: face.id,
    partId,
    baseColor: cloneRgba(face.baseColor),
    textureId: face.textureId,
  }
}

/** Whether `point` lies on the closed segment `a`-`b`. */
function pointOnSegment(
  point: PixelPoint,
  a: PixelPoint,
  b: PixelPoint,
): boolean {
  const cross =
    (point.y - a.y) * (b.x - a.x) - (point.x - a.x) * (b.y - a.y)
  if (Math.abs(cross) > 1e-6) {
    return false
  }

  const dot =
    (point.x - a.x) * (b.x - a.x) + (point.y - a.y) * (b.y - a.y)
  if (dot < -1e-6) {
    return false
  }

  const lengthSquared = (b.x - a.x) ** 2 + (b.y - a.y) ** 2
  return dot <= lengthSquared + 1e-6
}

/** Even-odd point-in-polygon test that includes polygon boundaries. */
function pointInPolygon(
  point: PixelPoint,
  polygon: readonly PixelPoint[],
): boolean {
  if (polygon.length < 3) {
    return false
  }

  let inside = false
  for (let index = 0, previous = polygon.length - 1; index < polygon.length; previous = index, index += 1) {
    const a = polygon[index]
    const b = polygon[previous]

    if (pointOnSegment(point, a, b)) {
      return true
    }

    const straddles = (a.y > point.y) !== (b.y > point.y)
    if (
      straddles &&
      point.x <
        ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x
    ) {
      inside = !inside
    }
  }

  return inside
}

/**
 * Paint every texel whose centre lies inside both the face UV polygon and its
 * slot, clipped to the image. Returns the original buffer when nothing changed.
 */
function paintFacePixels(
  texture: TextureRecord,
  face: MappedFace,
  color: Rgba,
): { pixels: Uint8Array; changed: boolean } {
  const bounds = intersectPixelRects(
    slotPixelRect(face.slot),
    imagePixelRect(texture.width, texture.height),
  )
  if (bounds === null) {
    return { pixels: texture.pixels, changed: false }
  }

  const polygon: PixelPoint[] = face.uvs.map((uv) => ({
    x: uv.u * texture.width,
    y: uv.v * texture.height,
  }))

  const pixels = texture.pixels.slice()
  let changed = false

  for (let y = bounds.y; y < bounds.y + bounds.height; y += 1) {
    for (let x = bounds.x; x < bounds.x + bounds.width; x += 1) {
      if (!pointInPolygon({ x: x + 0.5, y: y + 0.5 }, polygon)) {
        continue
      }

      const offset = (y * texture.width + x) * 4
      if (
        pixels[offset] === color[0] &&
        pixels[offset + 1] === color[1] &&
        pixels[offset + 2] === color[2] &&
        pixels[offset + 3] === color[3]
      ) {
        continue
      }

      pixels[offset] = color[0]
      pixels[offset + 1] = color[1]
      pixels[offset + 2] = color[2]
      pixels[offset + 3] = color[3]
      changed = true
    }
  }

  return { pixels, changed }
}

function recordAffected(affected: MutableAffected, kind: 'part' | 'face', id: string): void {
  if (kind === 'part') {
    if (!affected.seenPartIds.has(id)) {
      affected.seenPartIds.add(id)
      affected.partIds.push(id)
    }
    return
  }

  if (!affected.seenFaceIds.has(id)) {
    affected.seenFaceIds.add(id)
    affected.faceIds.push(id)
  }
}

function applyResizePart(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'resize-part' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const partIndex = working.parts.findIndex(
    (part) => part.id === command.partId,
  )
  if (partIndex === -1) {
    fail(
      issue(
        'unknown-part',
        `${commandPath}.partId`,
        index,
        'partId',
        `unknown part "${command.partId}"`,
      ),
    )
  }

  const part = working.parts[partIndex]
  const currentValue = part.scale[command.axis]
  const nextValue = currentValue * command.factor

  if (!Number.isFinite(nextValue)) {
    fail(
      issue(
        'invalid-factor',
        `${commandPath}.factor`,
        index,
        'factor',
        `resizing part "${command.partId}" axis "${command.axis}" produced a non-finite scale`,
      ),
    )
  }

  if (nextValue === currentValue) {
    return working
  }

  const nextPart: PartRecord = {
    ...part,
    scale: { ...part.scale, [command.axis]: nextValue },
  }

  recordAffected(affected, 'part', part.id)

  return {
    ...working,
    parts: working.parts.map((candidate, candidateIndex) =>
      candidateIndex === partIndex ? nextPart : candidate,
    ),
  }
}

function applyFillFace(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'fill-face' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`

  let partIndex = -1
  let face: Face | undefined
  for (let candidateIndex = 0; candidateIndex < working.parts.length; candidateIndex += 1) {
    const candidate = working.parts[candidateIndex]
    const match = candidate.mesh.faces.find(
      (candidateFace) => candidateFace.id === command.faceId,
    )
    if (match !== undefined) {
      partIndex = candidateIndex
      face = match
      break
    }
  }

  if (face === undefined || partIndex === -1) {
    fail(
      issue(
        'unknown-face',
        `${commandPath}.faceId`,
        index,
        'faceId',
        `unknown face "${command.faceId}"`,
      ),
    )
  }

  if (face.textureId === null || face.slot === null || face.uvs === null) {
    fail(
      issue(
        'unmapped-face',
        `${commandPath}.faceId`,
        index,
        'faceId',
        `face "${command.faceId}" has no mapped texture`,
      ),
    )
  }

  if (face.uvs.length < 3) {
    fail(
      issue(
        'invalid-paint-region',
        `${commandPath}.faceId`,
        index,
        'faceId',
        `face "${command.faceId}" has an invalid paint region`,
      ),
    )
  }

  const mappedFace: MappedFace = face
  const textureIndex = working.textures.findIndex(
    (texture) => texture.id === mappedFace.textureId,
  )
  if (textureIndex === -1) {
    fail(
      issue(
        'missing-texture',
        `${commandPath}.faceId`,
        index,
        'faceId',
        `face "${command.faceId}" references missing texture "${mappedFace.textureId}"`,
      ),
    )
  }

  const texture = working.textures[textureIndex]
  const painted = paintFacePixels(texture, mappedFace, command.color)
  if (!painted.changed) {
    return working
  }

  recordAffected(affected, 'face', mappedFace.id)

  return {
    ...working,
    textures: working.textures.map((candidate, candidateIndex) =>
      candidateIndex === textureIndex
        ? { ...candidate, pixels: painted.pixels }
        : candidate,
    ),
  }
}

/** Plan the entire resulting document without touching the session. */
function planBatch(
  document: ProjectDocument,
  commands: readonly EditCommand[],
): PlannedBatch {
  const affected: MutableAffected = {
    partIds: [],
    faceIds: [],
    seenPartIds: new Set<string>(),
    seenFaceIds: new Set<string>(),
  }

  let working = document
  commands.forEach((command, index) => {
    switch (command.type) {
      case 'resize-part':
        working = applyResizePart(working, command, index, affected)
        return
      case 'fill-face':
        working = applyFillFace(working, command, index, affected)
        return
    }
  })

  return {
    document: working,
    affected: {
      partIds: affected.partIds,
      faceIds: affected.faceIds,
    },
  }
}

/**
 * Create a live editor API bound to one session.
 *
 * `inspect` reports the current revision and selection. `execute` rejects a
 * stale revision or a busy session before planning, and commits a valid batch
 * exactly once through `session.apply`, so it forms one undo step.
 */
export function createLiveEditorApi(
  options: LiveEditorApiOptions,
): LiveEditorApi {
  const { session, getSelection } = options

  return {
    inspect(): SceneInspection {
      const document = session.document
      const selection = getSelection?.() ?? EMPTY_SELECTION

      return {
        revision: session.revision,
        selection: {
          partIds: [...selection.partIds],
          groupIds: [...selection.groupIds],
          faceIds: [...selection.faceIds],
        },
        groups: document.groups.map(inspectionNode),
        parts: document.parts.map(inspectionNode),
        faces: document.parts.flatMap((part) =>
          part.mesh.faces.map((face) => inspectionFace(part.id, face)),
        ),
      }
    },

    execute(value: unknown): EditBatchResult {
      const schemaIssues = validateEditBatch(value)
      if (schemaIssues.length > 0) {
        return {
          ok: false,
          code: 'invalid-batch',
          revision: session.revision,
          issues: schemaIssues,
        }
      }

      const batch = value as EditBatchRequest

      if (batch.baseRevision !== session.revision) {
        return {
          ok: false,
          code: 'stale-revision',
          revision: session.revision,
          issues: [],
        }
      }

      if (session.isEditing) {
        return {
          ok: false,
          code: 'invalid-batch',
          revision: session.revision,
          issues: [
            issue(
              'editor-busy',
              '$',
              null,
              '$',
              'the editor is busy with an active transaction',
            ),
          ],
        }
      }

      let planned: PlannedBatch
      try {
        planned = planBatch(session.document, batch.commands)
      } catch (error) {
        if (error instanceof EditPlanError) {
          return {
            ok: false,
            code: 'invalid-batch',
            revision: session.revision,
            issues: [error.issue],
          }
        }

        return {
          ok: false,
          code: 'invalid-batch',
          revision: session.revision,
          issues: [
            issue(
              'invalid-paint-region',
              '$',
              null,
              '$',
              error instanceof Error
                ? error.message
                : 'failed to plan the edit batch',
            ),
          ],
        }
      }

      let applied = false
      try {
        applied = session.apply(() => planned.document)
      } catch (error) {
        return {
          ok: false,
          code: 'invalid-batch',
          revision: session.revision,
          issues: [
            issue(
              'invalid-paint-region',
              '$',
              null,
              '$',
              error instanceof Error
                ? error.message
                : 'failed to apply the edit batch',
            ),
          ],
        }
      }

      return {
        ok: true,
        revision: session.revision,
        affected: applied
          ? {
              partIds: planned.affected.partIds,
              faceIds: planned.affected.faceIds,
            }
          : { partIds: [], faceIds: [] },
        label: batch.label ?? null,
      }
    },
  }
}

/**
 * Publish an API on a host object, by default the global object. Returns a
 * cleanup that removes the property only if it still refers to `api`.
 */
export function installLiveEditorApi(
  api: LiveEditorApi,
  host: LiveEditorApiHost = globalThis as unknown as LiveEditorApiHost,
): () => void {
  host[LIVE_EDITOR_API_PROPERTY] = api

  return () => {
    if (host[LIVE_EDITOR_API_PROPERTY] === api) {
      delete host[LIVE_EDITOR_API_PROPERTY]
    }
  }
}
