/**
 * Versioned JSON editing DSL for agent-driven project edits.
 *
 * This module defines the wire contract and a pure runtime validator. It has
 * no React, DOM, browser-global or Three.js dependency: commands name stable
 * part and face ids on the canonical `ProjectDocument`, and a later runtime
 * layer applies an already-validated batch atomically.
 *
 * V1 has two commands:
 * - `resize-part` scales one local axis of a part by a positive factor.
 * - `fill-face` paints the mapped texture pixels covered by one face's UV
 *   polygon, leaving its `baseColor` and unrelated texels untouched.
 *
 * Unknown versions, command names and fields are rejected. Errors are
 * structured so callers can report both the command index and the field.
 */

import type { Quaternion, Rgba, Vec3 } from '../editor/document'

/** The only DSL version accepted by this validator. */
export const EDIT_DSL_VERSION = 1 as const
export type EditDslVersion = typeof EDIT_DSL_VERSION

/** Maximum number of commands in one batch. */
export const MAX_BATCH_COMMANDS = 64

/** Maximum number of characters in an optional batch label. */
export const MAX_BATCH_LABEL_LENGTH = 120

/** Maximum number of characters in a stable part or face id. */
export const MAX_STABLE_ID_LENGTH = 128

/**
 * Accepted local resize factors. Factors outside this range are rejected as
 * out-of-range rather than allowing a part to collapse or explode silently.
 */
export const MIN_RESIZE_FACTOR = 0.001
export const MAX_RESIZE_FACTOR = 1000

/** RGBA channels are integers in this inclusive range. */
export const MIN_COLOR_CHANNEL = 0
export const MAX_COLOR_CHANNEL = 255

/** Stable ids start alphanumeric and then allow `.`, `_` and `-`. */
const STABLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** Local axes accepted by `resize-part`. */
export type EditAxis = 'x' | 'y' | 'z'
const EDIT_AXES: readonly EditAxis[] = ['x', 'y', 'z']

/** Scale one local axis of a part by a positive factor. */
export interface ResizePartCommand {
  type: 'resize-part'
  /** Stable id of an existing part. */
  partId: string
  /** Local axis to scale. */
  axis: EditAxis
  /** Multiplier in the inclusive range MIN_RESIZE_FACTOR..MAX_RESIZE_FACTOR. */
  factor: number
}

/**
 * Paint the existing mapped texture pixels covered by one face.
 *
 * The write is clipped to the face's UV polygon in its texture slot. The
 * face's `baseColor` and every texel outside that polygon are unchanged.
 */
export interface FillFaceCommand {
  type: 'fill-face'
  /** Stable id of an existing face, unique across the whole project. */
  faceId: string
  /** Integer sRGB paint colour with alpha, each channel 0-255. */
  color: Rgba
}

/** Discriminated union of every accepted V1 command. */
export type EditCommand = ResizePartCommand | FillFaceCommand

/**
 * A complete edit request. `baseRevision` must equal the inspected project
 * revision at execution time; a mismatch is a stale request.
 */
export interface EditBatchRequest {
  dslVersion: EditDslVersion
  /** Non-negative safe integer revision returned by inspection. */
  baseRevision: number
  /** Optional human-readable purpose for the batch. */
  label?: string
  /** Ordered commands; at least one and at most MAX_BATCH_COMMANDS. */
  commands: EditCommand[]
}

/** Non-negative integer identifying an in-memory project revision. */
export type ProjectRevision = number

/** Stable ids touched by an applied batch. */
export interface EditBatchAffectedIds {
  partIds: string[]
  faceIds: string[]
}

/** Machine-readable result of applying a valid, current batch. */
export interface EditBatchSuccess {
  ok: true
  /** Revision after the batch committed. */
  revision: ProjectRevision
  /** Stable ids changed by the batch, in first-command order. */
  affected: EditBatchAffectedIds
  /** Batch label, or null when none was supplied. */
  label: string | null
}

/** Why a batch was not applied. */
export type EditBatchFailureCode = 'stale-revision' | 'invalid-batch'

/** Machine-readable result of a rejected batch; the document is unchanged. */
export interface EditBatchFailure {
  ok: false
  code: EditBatchFailureCode
  /** Revision currently open in the editor. */
  revision: ProjectRevision
  /** Schema issues, empty for a stale revision. */
  issues: EditDslIssue[]
}

export type EditBatchResult = EditBatchSuccess | EditBatchFailure

/** Selected stable ids reported by inspection. */
export interface SceneInspectionSelection {
  partIds: string[]
  groupIds: string[]
  faceIds: string[]
}

/** Local transform and identity of one part or group. */
export interface SceneInspectionNode {
  id: string
  name: string
  parentGroupId: string | null
  position: Vec3
  rotation: Quaternion
  scale: Vec3
  pivot: Vec3
  /** Local-space bounds when the renderer can provide them. */
  bounds?: {
    min: Vec3
    max: Vec3
  }
}

/** Compact face record for inspection. */
export interface SceneInspectionFace {
  id: string
  partId: string
  baseColor: Rgba
  textureId: string | null
}

/** Machine-readable snapshot an agent uses before submitting a batch. */
export interface SceneInspection {
  revision: ProjectRevision
  selection: SceneInspectionSelection
  groups: SceneInspectionNode[]
  parts: SceneInspectionNode[]
  faces: SceneInspectionFace[]
}

/** Stable machine-readable validation error categories. */
export type EditDslIssueCode =
  | 'invalid-envelope'
  | 'unknown-field'
  | 'missing-field'
  | 'unsupported-version'
  | 'invalid-revision'
  | 'invalid-label'
  | 'empty-batch'
  | 'batch-too-large'
  | 'invalid-command'
  | 'unknown-command'
  | 'invalid-id'
  | 'invalid-axis'
  | 'invalid-factor'
  | 'invalid-color'
  | 'unknown-part'
  | 'unknown-face'
  | 'unmapped-face'
  | 'missing-texture'
  | 'editor-busy'
  | 'invalid-paint-region'

/** One validation problem, addressed by path and command index. */
export interface EditDslIssue {
  code: EditDslIssueCode
  /** Full path from the request root, such as `commands[2].partId`. */
  path: string
  /** Zero-based command index, or null for envelope-level issues. */
  commandIndex: number | null
  /** Offending envelope or command field, such as `partId` or `color`. */
  field: string
  message: string
}

export class EditBatchValidationError extends Error {
  readonly issues: EditDslIssue[]

  constructor(issues: EditDslIssue[]) {
    const details = issues.map(
      (issue) => `- ${issue.path}: ${issue.message}`,
    )
    super(`Invalid edit batch:\n${details.join('\n')}`)
    this.name = 'EditBatchValidationError'
    this.issues = issues
  }
}

const BATCH_FIELDS = ['dslVersion', 'baseRevision', 'label', 'commands'] as const
const RESIZE_PART_FIELDS = ['type', 'partId', 'axis', 'factor'] as const
const FILL_FACE_FIELDS = ['type', 'faceId', 'color'] as const

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const isRevision = (value: unknown): value is ProjectRevision =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function issue(
  code: EditDslIssueCode,
  path: string,
  commandIndex: number | null,
  field: string,
  message: string,
): EditDslIssue {
  return { code, path, commandIndex, field, message }
}

/** Reject keys that are not part of the versioned contract. */
function validateKnownFields(
  value: Record<string, unknown>,
  knownFields: readonly string[],
  path: string,
  commandIndex: number | null,
  issues: EditDslIssue[],
): void {
  for (const field of Object.keys(value)) {
    if (!knownFields.includes(field)) {
      issues.push(
        issue(
          'unknown-field',
          `${path}.${field}`,
          commandIndex,
          field,
          `unknown field "${field}"`,
        ),
      )
    }
  }
}

function validateStableId(
  value: unknown,
  path: string,
  commandIndex: number | null,
  field: string,
  issues: EditDslIssue[],
): void {
  if (typeof value !== 'string') {
    issues.push(
      issue('invalid-id', path, commandIndex, field, 'expected a stable id string'),
    )
    return
  }

  if (value.length === 0 || value.length > MAX_STABLE_ID_LENGTH) {
    issues.push(
      issue(
        'invalid-id',
        path,
        commandIndex,
        field,
        `expected an id of 1-${MAX_STABLE_ID_LENGTH} characters`,
      ),
    )
    return
  }

  if (!STABLE_ID_PATTERN.test(value)) {
    issues.push(
      issue(
        'invalid-id',
        path,
        commandIndex,
        field,
        'expected an id that starts alphanumeric and contains only letters, digits, ".", "_" or "-"',
      ),
    )
  }
}

function validateColor(
  value: unknown,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  if (!Array.isArray(value) || value.length !== 4) {
    issues.push(
      issue(
        'invalid-color',
        path,
        commandIndex,
        'color',
        'expected an [r, g, b, a] tuple',
      ),
    )
    return
  }

  value.forEach((channel, index) => {
    if (
      !Number.isInteger(channel) ||
      (channel as number) < MIN_COLOR_CHANNEL ||
      (channel as number) > MAX_COLOR_CHANNEL
    ) {
      issues.push(
        issue(
          'invalid-color',
          `${path}[${index}]`,
          commandIndex,
          'color',
          `expected color channel ${index} to be an integer in the ${MIN_COLOR_CHANNEL}-${MAX_COLOR_CHANNEL} range`,
        ),
      )
    }
  })
}

function validateResizePart(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, RESIZE_PART_FIELDS, path, commandIndex, issues)

  if (!('partId' in command)) {
    issues.push(
      issue('missing-field', `${path}.partId`, commandIndex, 'partId', 'missing partId'),
    )
  } else {
    validateStableId(command.partId, `${path}.partId`, commandIndex, 'partId', issues)
  }

  if (!('axis' in command)) {
    issues.push(
      issue('missing-field', `${path}.axis`, commandIndex, 'axis', 'missing axis'),
    )
  } else if (
    typeof command.axis !== 'string' ||
    !EDIT_AXES.includes(command.axis as EditAxis)
  ) {
    issues.push(
      issue(
        'invalid-axis',
        `${path}.axis`,
        commandIndex,
        'axis',
        'expected one of "x", "y", "z"',
      ),
    )
  }

  if (!('factor' in command)) {
    issues.push(
      issue('missing-field', `${path}.factor`, commandIndex, 'factor', 'missing factor'),
    )
  } else if (
    !isFiniteNumber(command.factor) ||
    command.factor < MIN_RESIZE_FACTOR ||
    command.factor > MAX_RESIZE_FACTOR
  ) {
    issues.push(
      issue(
        'invalid-factor',
        `${path}.factor`,
        commandIndex,
        'factor',
        `expected a finite factor in the ${MIN_RESIZE_FACTOR}-${MAX_RESIZE_FACTOR} range`,
      ),
    )
  }
}

function validateFillFace(
  command: Record<string, unknown>,
  path: string,
  commandIndex: number,
  issues: EditDslIssue[],
): void {
  validateKnownFields(command, FILL_FACE_FIELDS, path, commandIndex, issues)

  if (!('faceId' in command)) {
    issues.push(
      issue('missing-field', `${path}.faceId`, commandIndex, 'faceId', 'missing faceId'),
    )
  } else {
    validateStableId(command.faceId, `${path}.faceId`, commandIndex, 'faceId', issues)
  }

  if (!('color' in command)) {
    issues.push(
      issue('missing-field', `${path}.color`, commandIndex, 'color', 'missing color'),
    )
  } else {
    validateColor(command.color, `${path}.color`, commandIndex, issues)
  }
}

function validateCommand(
  value: unknown,
  index: number,
  issues: EditDslIssue[],
): void {
  const path = `commands[${index}]`

  if (!isRecord(value)) {
    issues.push(
      issue('invalid-command', path, index, '$', 'expected a command object'),
    )
    return
  }

  if (!('type' in value)) {
    issues.push(
      issue('missing-field', `${path}.type`, index, 'type', 'missing command type'),
    )
    return
  }

  if (typeof value.type !== 'string') {
    issues.push(
      issue('invalid-command', `${path}.type`, index, 'type', 'expected a command type string'),
    )
    return
  }

  switch (value.type) {
    case 'resize-part':
      validateResizePart(value, path, index, issues)
      return
    case 'fill-face':
      validateFillFace(value, path, index, issues)
      return
    default:
      issues.push(
        issue(
          'unknown-command',
          `${path}.type`,
          index,
          'type',
          `unknown command type "${value.type}"`,
        ),
      )
  }
}

/**
 * Validate a candidate batch and return every schema problem. An empty array
 * means the value is an `EditBatchRequest`. Envelope issues use
 * `commandIndex: null`; command issues identify both index and field.
 *
 * Oversized batches are rejected before their commands are examined, keeping
 * validation bounded for untrusted input.
 */
export function validateEditBatch(value: unknown): EditDslIssue[] {
  const issues: EditDslIssue[] = []

  if (!isRecord(value)) {
    issues.push(
      issue('invalid-envelope', '$', null, '$', 'expected an edit batch object'),
    )
    return issues
  }

  validateKnownFields(value, BATCH_FIELDS, '$', null, issues)

  if (!('dslVersion' in value)) {
    issues.push(
      issue('missing-field', 'dslVersion', null, 'dslVersion', 'missing dslVersion'),
    )
  } else if (value.dslVersion !== EDIT_DSL_VERSION) {
    issues.push(
      issue(
        'unsupported-version',
        'dslVersion',
        null,
        'dslVersion',
        `unsupported dslVersion ${JSON.stringify(value.dslVersion)}, expected ${EDIT_DSL_VERSION}`,
      ),
    )
  }

  if (!('baseRevision' in value)) {
    issues.push(
      issue('missing-field', 'baseRevision', null, 'baseRevision', 'missing baseRevision'),
    )
  } else if (!isRevision(value.baseRevision)) {
    issues.push(
      issue(
        'invalid-revision',
        'baseRevision',
        null,
        'baseRevision',
        'expected a non-negative safe integer revision',
      ),
    )
  }

  if ('label' in value) {
    if (
      typeof value.label !== 'string' ||
      value.label.trim().length === 0
    ) {
      issues.push(
        issue('invalid-label', 'label', null, 'label', 'expected a non-empty string label'),
      )
    } else if (value.label.length > MAX_BATCH_LABEL_LENGTH) {
      issues.push(
        issue(
          'invalid-label',
          'label',
          null,
          'label',
          `expected a label of at most ${MAX_BATCH_LABEL_LENGTH} characters`,
        ),
      )
    }
  }

  if (!('commands' in value)) {
    issues.push(
      issue('missing-field', 'commands', null, 'commands', 'missing commands'),
    )
    return issues
  }

  if (!Array.isArray(value.commands)) {
    issues.push(
      issue('invalid-envelope', 'commands', null, 'commands', 'expected a commands array'),
    )
    return issues
  }

  if (value.commands.length === 0) {
    issues.push(
      issue('empty-batch', 'commands', null, 'commands', 'expected at least one command'),
    )
    return issues
  }

  if (value.commands.length > MAX_BATCH_COMMANDS) {
    issues.push(
      issue(
        'batch-too-large',
        'commands',
        null,
        'commands',
        `expected at most ${MAX_BATCH_COMMANDS} commands, received ${value.commands.length}`,
      ),
    )
    return issues
  }

  value.commands.forEach((command, index) => {
    validateCommand(command, index, issues)
  })

  return issues
}

/**
 * Validate an unknown value and return it as an `EditBatchRequest`. Throws an
 * `EditBatchValidationError` carrying every structured issue when invalid.
 */
export function parseEditBatch(value: unknown): EditBatchRequest {
  const issues = validateEditBatch(value)
  if (issues.length > 0) {
    throw new EditBatchValidationError(issues)
  }

  return value as EditBatchRequest
}
