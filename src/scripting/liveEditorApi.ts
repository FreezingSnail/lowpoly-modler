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
  EditBatchAffectedIds,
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
  Quaternion,
  Rgba,
  Transform,
  Vec3,
} from '../editor/document'
import type { EditorSession } from '../editor/session'
import {
  createPrimitivePart,
  type PrimitiveKind,
} from '../editor/primitives'
import { paintFacePixels } from '../paint/fillFace'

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
  affected: Required<EditBatchAffectedIds>
}

/** Insertion-ordered ID sets accumulated while planning one batch. */
interface MutableAffected {
  partIds: Set<string>
  faceIds: Set<string>
  clipIds: Set<string>
  textureIds: Set<string>
}

/**
 * Commands whose execution branches land in later slices. Until then they are
 * validated by the wire contract but rejected explicitly by the planner.
 */
const PENDING_COMMAND_TYPES = new Set<EditCommand['type']>([
  'create-clip',
  'update-clip',
  'delete-clip',
  'set-key',
  'move-key',
  'delete-key',
  'make-face-paintable',
  'draw-face-shape',
])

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

function cloneQuaternion(value: Quaternion): Quaternion {
  return { x: value.x, y: value.y, z: value.z, w: value.w }
}

/**
 * Normalize a supplied rotation. The DSL rejects zero-length quaternions, and
 * scale is irrelevant to a rotation, so any non-zero input becomes a unit
 * quaternion deterministically.
 */
function normalizeQuaternion(value: Quaternion): Quaternion {
  const length = Math.hypot(value.x, value.y, value.z, value.w)
  if (Math.abs(length - 1) <= 1e-12) {
    return cloneQuaternion(value)
  }
  return {
    x: value.x / length,
    y: value.y / length,
    z: value.z / length,
    w: value.w / length,
  }
}

const IDENTITY_ROTATION: Quaternion = { x: 0, y: 0, z: 0, w: 1 }
const UNIT_SCALE: Vec3 = { x: 1, y: 1, z: 1 }
const ZERO_PIVOT: Vec3 = { x: 0, y: 0, z: 0 }

/** Stable, readable default name for a generated primitive part. */
function primitiveDisplayName(primitive: PrimitiveKind): string {
  return primitive
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

/**
 * Deterministic id for a part created by one command.
 *
 * The open revision plus the command index identify the creation event, so
 * replaying the same inspected document and batch produces the same id. Any
 * collision with an existing group or part (for example an imported id in a
 * fresh session) is resolved with a deterministic numeric suffix.
 */
function generatePartId(
  document: ProjectDocument,
  primitive: PrimitiveKind,
  baseRevision: number,
  commandIndex: number,
): string {
  const base = `part-${primitive}-r${baseRevision}-${commandIndex}`
  const usedIds = new Set<string>([
    ...document.groups.map((group) => group.id),
    ...document.parts.map((part) => part.id),
  ])

  let candidate = base
  let suffix = 1
  while (usedIds.has(candidate)) {
    candidate = `${base}-${suffix}`
    suffix += 1
  }
  return candidate
}

function vec3Equal(left: Vec3, right: Vec3): boolean {
  return left.x === right.x && left.y === right.y && left.z === right.z
}

function quaternionEqual(left: Quaternion, right: Quaternion): boolean {
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.z === right.z &&
    left.w === right.w
  )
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

type AffectedKind = 'part' | 'face' | 'clip' | 'texture'

const AFFECTED_SET_BY_KIND: Record<AffectedKind, keyof MutableAffected> = {
  part: 'partIds',
  face: 'faceIds',
  clip: 'clipIds',
  texture: 'textureIds',
}

function recordAffected(
  affected: MutableAffected,
  kind: AffectedKind,
  id: string,
): void {
  affected[AFFECTED_SET_BY_KIND[kind]].add(id)
}

/** Emit optional ID families only when the commit changed at least one. */
function affectedIds(affected: Required<EditBatchAffectedIds>): EditBatchAffectedIds {
  const result: EditBatchAffectedIds = {
    partIds: affected.partIds,
    faceIds: affected.faceIds,
  }
  if (affected.clipIds.length > 0) {
    result.clipIds = affected.clipIds
  }
  if (affected.textureIds.length > 0) {
    result.textureIds = affected.textureIds
  }
  return result
}

/** A pending command fails closed at its indexed top-level type field. */
function rejectPendingCommand(
  command: EditCommand,
  index: number,
): never {
  const commandPath = `commands[${index}]`
  fail(
    issue(
      'invalid-command',
      `${commandPath}.type`,
      index,
      'type',
      `command type "${command.type}" is not executable yet`,
    ),
  )
}

function applyAddPart(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'add-part' }>,
  index: number,
  baseRevision: number,
  affected: MutableAffected,
): ProjectDocument {
  const id = generatePartId(working, command.primitive, baseRevision, index)
  const transform: Transform = {
    position: cloneVec3(command.position),
    rotation: command.rotation
      ? normalizeQuaternion(command.rotation)
      : cloneQuaternion(IDENTITY_ROTATION),
    scale: command.scale ? cloneVec3(command.scale) : cloneVec3(UNIT_SCALE),
    pivot: cloneVec3(ZERO_PIVOT),
  }

  const part = createPrimitivePart({
    id,
    name: primitiveDisplayName(command.primitive),
    kind: command.primitive,
    transform,
  })

  recordAffected(affected, 'part', part.id)

  return {
    ...working,
    parts: [...working.parts, part],
  }
}

function applyTransformPart(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'transform-part' }>,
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
  const position = command.position ? cloneVec3(command.position) : part.position
  const rotation = command.rotation
    ? normalizeQuaternion(command.rotation)
    : part.rotation
  const scale = command.scale ? cloneVec3(command.scale) : part.scale

  if (
    vec3Equal(position, part.position) &&
    quaternionEqual(rotation, part.rotation) &&
    vec3Equal(scale, part.scale)
  ) {
    return working
  }

  recordAffected(affected, 'part', part.id)

  const nextPart: PartRecord = {
    ...part,
    position,
    rotation,
    scale,
  }

  return {
    ...working,
    parts: working.parts.map((candidate, candidateIndex) =>
      candidateIndex === partIndex ? nextPart : candidate,
    ),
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
  baseRevision: number,
): PlannedBatch {
  const affected: MutableAffected = {
    partIds: new Set<string>(),
    faceIds: new Set<string>(),
    clipIds: new Set<string>(),
    textureIds: new Set<string>(),
  }

  let working = document
  commands.forEach((command, index) => {
    switch (command.type) {
      case 'add-part':
        working = applyAddPart(working, command, index, baseRevision, affected)
        return
      case 'transform-part':
        working = applyTransformPart(working, command, index, affected)
        return
      case 'resize-part':
        working = applyResizePart(working, command, index, affected)
        return
      case 'fill-face':
        working = applyFillFace(working, command, index, affected)
        return
      case 'create-clip':
      case 'update-clip':
      case 'delete-clip':
      case 'set-key':
      case 'move-key':
      case 'delete-key':
      case 'make-face-paintable':
      case 'draw-face-shape':
        rejectPendingCommand(command, index)
    }
  })

  return {
    document: working,
    affected: {
      partIds: [...affected.partIds],
      faceIds: [...affected.faceIds],
      clipIds: [...affected.clipIds],
      textureIds: [...affected.textureIds],
    },
  }
}

/** Whether this batch asks for a command family not executable yet. */
function usesPendingCommand(commands: readonly EditCommand[]): boolean {
  return commands.some((command) => PENDING_COMMAND_TYPES.has(command.type))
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

      const pendingCommands = usesPendingCommand(batch.commands)
      let planned: PlannedBatch
      try {
        planned = planBatch(
          session.document,
          batch.commands,
          batch.baseRevision,
        )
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
            pendingCommands
              ? issue('edit-failed', '$', null, '$', 'failed to plan the edit batch')
              : issue(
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
            pendingCommands
              ? issue('edit-failed', '$', null, '$', 'failed to apply the edit batch')
              : issue(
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
          ? affectedIds(planned.affected)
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
