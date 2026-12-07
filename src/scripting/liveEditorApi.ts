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
import {
  createClip,
  deleteClip,
  deleteKey,
  moveKey,
  renameClip,
  setClipLength,
  setClipLoop,
  setKey,
} from '../editor/animationEdits'
import { normalizeQuaternion as normalizePoseQuaternion } from '../editor/animationPose'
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
 * Every command family added by the animation and texturing epic. Unexpected
 * planner or commit errors in a batch that uses one of these report a generic
 * edit failure instead of leaking an internal message.
 */
const NEW_COMMAND_TYPES = new Set<EditCommand['type']>([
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

function negateQuaternion(value: Quaternion): Quaternion {
  return { x: -value.x, y: -value.y, z: -value.z, w: -value.w }
}

function findClip(
  document: ProjectDocument,
  clipId: string,
) {
  return document.clips.find((clip) => clip.id === clipId)
}

function findNode(
  document: ProjectDocument,
  nodeId: string,
): PartRecord | GroupRecord | undefined {
  return (
    document.parts.find((part) => part.id === nodeId) ??
    document.groups.find((group) => group.id === nodeId)
  )
}

/**
 * Whether a supplied key is exactly the stored pose, or its sign-negated
 * quaternion equivalent. Comparisons are component-exact and use the same
 * full normalization as `setKey` so a raw and a normalized spelling both
 * count. The legacy transform normalizer is deliberately not used here.
 */
function poseMatchesStoredKey(
  stored: { position: Vec3; rotation: Quaternion },
  command: { position: Vec3; rotation: Quaternion },
): boolean {
  if (!vec3Equal(stored.position, command.position)) {
    return false
  }

  const normalized = normalizePoseQuaternion(command.rotation)
  const storedRotations = [
    stored.rotation,
    negateQuaternion(stored.rotation),
  ]
  for (const candidate of [normalized, command.rotation]) {
    if (storedRotations.some((rotation) => quaternionEqual(candidate, rotation))) {
      return true
    }
  }
  return false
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

function applyCreateClip(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'create-clip' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  if (working.clips.some((clip) => clip.id === command.clipId)) {
    fail(
      issue(
        'duplicate-clip',
        `${commandPath}.clipId`,
        index,
        'clipId',
        `clip "${command.clipId}" already exists`,
      ),
    )
  }

  const next = createClip(working, {
    id: command.clipId,
    name: command.name,
    ...(command.endFrame === undefined ? {} : { endFrame: command.endFrame }),
    ...(command.loop === undefined ? {} : { loop: command.loop }),
  })
  recordAffected(affected, 'clip', command.clipId)
  return next
}

function applyUpdateClip(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'update-clip' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const clip = findClip(working, command.clipId)
  if (clip === undefined) {
    fail(
      issue(
        'unknown-clip',
        `${commandPath}.clipId`,
        index,
        'clipId',
        `unknown clip "${command.clipId}"`,
      ),
    )
  }

  let next = working
  let changed = false
  const endFrame = command.endFrame

  // Length first: a shrink must be blocked before any other metadata lands.
  if (endFrame !== undefined && endFrame !== clip.endFrame) {
    if (endFrame < clip.endFrame) {
      for (const track of clip.tracks) {
        const blocking = track.keys.find((key) => key.frame > endFrame)
        if (blocking !== undefined) {
          fail(
            issue(
              'clip-truncates-keys',
              `${commandPath}.endFrame`,
              index,
              'endFrame',
              `Cannot shorten clip "${clip.id}" to frame ${endFrame}: node "${track.nodeId}" has a key at frame ${blocking.frame}`,
            ),
          )
        }
      }
    }
    next = setClipLength(next, clip.id, endFrame)
    changed = true
  }

  if (command.name !== undefined && command.name !== clip.name) {
    next = renameClip(next, clip.id, command.name)
    changed = true
  }

  if (command.loop !== undefined && command.loop !== clip.loop) {
    next = setClipLoop(next, clip.id, command.loop)
    changed = true
  }

  if (changed) {
    recordAffected(affected, 'clip', clip.id)
  }
  return next
}

function applyDeleteClip(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'delete-clip' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  if (!working.clips.some((clip) => clip.id === command.clipId)) {
    fail(
      issue(
        'unknown-clip',
        `${commandPath}.clipId`,
        index,
        'clipId',
        `unknown clip "${command.clipId}"`,
      ),
    )
  }

  recordAffected(affected, 'clip', command.clipId)
  return deleteClip(working, command.clipId)
}

function applySetKey(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'set-key' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const clip = findClip(working, command.clipId)
  if (clip === undefined) {
    fail(
      issue(
        'unknown-clip',
        `${commandPath}.clipId`,
        index,
        'clipId',
        `unknown clip "${command.clipId}"`,
      ),
    )
  }

  if (findNode(working, command.nodeId) === undefined) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `unknown node "${command.nodeId}"`,
      ),
    )
  }

  if (command.frame > clip.endFrame) {
    fail(
      issue(
        'frame-out-of-range',
        `${commandPath}.frame`,
        index,
        'frame',
        `frame ${command.frame} is outside clip "${clip.id}" ending at ${clip.endFrame}`,
      ),
    )
  }

  const track = clip.tracks.find(
    (candidate) => candidate.nodeId === command.nodeId,
  )
  const stored = track?.keys.find((key) => key.frame === command.frame)
  if (stored !== undefined && poseMatchesStoredKey(stored, command)) {
    return working
  }

  const next = setKey(working, clip.id, command.nodeId, {
    frame: command.frame,
    position: cloneVec3(command.position),
    rotation: cloneQuaternion(command.rotation),
  })
  recordAffected(affected, 'clip', clip.id)
  return next
}

function applyMoveKey(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'move-key' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const clip = findClip(working, command.clipId)
  if (clip === undefined) {
    fail(
      issue(
        'unknown-clip',
        `${commandPath}.clipId`,
        index,
        'clipId',
        `unknown clip "${command.clipId}"`,
      ),
    )
  }

  if (findNode(working, command.nodeId) === undefined) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `unknown node "${command.nodeId}"`,
      ),
    )
  }

  if (command.fromFrame > clip.endFrame) {
    fail(
      issue(
        'frame-out-of-range',
        `${commandPath}.fromFrame`,
        index,
        'fromFrame',
        `source frame ${command.fromFrame} is outside clip "${clip.id}" ending at ${clip.endFrame}`,
      ),
    )
  }

  if (command.toFrame > clip.endFrame) {
    fail(
      issue(
        'frame-out-of-range',
        `${commandPath}.toFrame`,
        index,
        'toFrame',
        `destination frame ${command.toFrame} is outside clip "${clip.id}" ending at ${clip.endFrame}`,
      ),
    )
  }

  const track = clip.tracks.find(
    (candidate) => candidate.nodeId === command.nodeId,
  )
  const source = track?.keys.find((key) => key.frame === command.fromFrame)
  if (track === undefined || source === undefined) {
    fail(
      issue(
        'missing-key',
        `${commandPath}.fromFrame`,
        index,
        'fromFrame',
        `node "${command.nodeId}" has no key at frame ${command.fromFrame}`,
      ),
    )
  }

  if (command.fromFrame === command.toFrame) {
    return working
  }

  if (track.keys.some((key) => key.frame === command.toFrame)) {
    fail(
      issue(
        'key-collision',
        `${commandPath}.toFrame`,
        index,
        'toFrame',
        `node "${command.nodeId}" already has a key at frame ${command.toFrame}`,
      ),
    )
  }

  const next = moveKey(
    working,
    clip.id,
    command.nodeId,
    command.fromFrame,
    command.toFrame,
  )
  recordAffected(affected, 'clip', clip.id)
  return next
}

function applyDeleteKey(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'delete-key' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const clip = findClip(working, command.clipId)
  if (clip === undefined) {
    fail(
      issue(
        'unknown-clip',
        `${commandPath}.clipId`,
        index,
        'clipId',
        `unknown clip "${command.clipId}"`,
      ),
    )
  }

  if (findNode(working, command.nodeId) === undefined) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `unknown node "${command.nodeId}"`,
      ),
    )
  }

  if (command.frame > clip.endFrame) {
    fail(
      issue(
        'frame-out-of-range',
        `${commandPath}.frame`,
        index,
        'frame',
        `frame ${command.frame} is outside clip "${clip.id}" ending at ${clip.endFrame}`,
      ),
    )
  }

  const track = clip.tracks.find(
    (candidate) => candidate.nodeId === command.nodeId,
  )
  if (!track?.keys.some((key) => key.frame === command.frame)) {
    fail(
      issue(
        'missing-key',
        `${commandPath}.frame`,
        index,
        'frame',
        `node "${command.nodeId}" has no key at frame ${command.frame}`,
      ),
    )
  }

  const next = deleteKey(
    working,
    clip.id,
    command.nodeId,
    command.frame,
  )
  recordAffected(affected, 'clip', clip.id)
  return next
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
        working = applyCreateClip(working, command, index, affected)
        return
      case 'update-clip':
        working = applyUpdateClip(working, command, index, affected)
        return
      case 'delete-clip':
        working = applyDeleteClip(working, command, index, affected)
        return
      case 'set-key':
        working = applySetKey(working, command, index, affected)
        return
      case 'move-key':
        working = applyMoveKey(working, command, index, affected)
        return
      case 'delete-key':
        working = applyDeleteKey(working, command, index, affected)
        return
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

/** Whether this batch uses any command family added by the epic. */
function usesNewCommand(commands: readonly EditCommand[]): boolean {
  return commands.some((command) => NEW_COMMAND_TYPES.has(command.type))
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

      const newCommands = usesNewCommand(batch.commands)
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
            newCommands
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
            newCommands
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
