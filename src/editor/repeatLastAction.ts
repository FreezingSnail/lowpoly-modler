/**
 * X6 usability trial: record the last allowlisted action and repeat it
 * against the current selection through the original action's own guards.
 *
 * The record is a plain typed value — node ids and finite numbers only.
 * It never captures a callback, closure, face index or any other live
 * editor state, so it serializes to JSON losslessly and cannot go stale
 * by pointing into a replaced mesh. Repeating re-resolves the target from
 * the current selection, re-runs the same guards the original action used
 * (part editability for plain duplicate / numeric move; the X9 guarded
 * subtree checks for duplicate-along-axis), and lets the underlying copy
 * primitives allocate fresh ids, so every repeat is an independent copy
 * and exactly one session commit (one undo step).
 *
 * Repeat semantics, per kind:
 * - duplicate-part / duplicate-group / duplicate-along-axis duplicate the
 *   *current* target. After a duplicate the app selects the new copy, so
 *   repeating again duplicates that copy (nested copies, fresh ids).
 * - numeric-move applies the recorded signed delta (new value minus the
 *   value at commit time) to the current part's same transform field.
 *
 * The record is generation-scoped: a project replacement
 * ({@link syncRepeatGeneration}) clears it, and a stale generation on
 * record is refused rather than resurrecting the previous project's
 * action.
 */

import type { ProjectDocument } from './document'
import {
  collectGroupSubtree,
  duplicateAlongAxis,
  duplicateGroup,
  duplicatePart,
  type MirrorAxis,
} from './copyPart'
import {
  editableBlockReason,
  isPartEditable,
  type PartViewState,
} from './editability'
import {
  readRawTransformField,
  setNodeTransformField,
  type TransformField,
} from '../viewport/transformFields'

export type { TransformField }

/** One recordable action. Node ids and finite numbers only — JSON-safe. */
export type RepeatableAction =
  | { readonly kind: 'duplicate-part'; readonly nodeId: string }
  | { readonly kind: 'duplicate-group'; readonly nodeId: string }
  | {
      readonly kind: 'duplicate-along-axis'
      readonly nodeId: string
      readonly nodeKind: 'part' | 'group'
      readonly axis: MirrorAxis
      readonly spacing: number
      readonly count: number
    }
  | {
      readonly kind: 'numeric-move'
      readonly nodeId: string
      readonly field: TransformField
      readonly delta: number
    }

/** Generation-scoped last-action record. */
export interface RepeatRecordState {
  readonly generation: number
  readonly action: RepeatableAction | null
}

export function initialRepeatState(generation: number): RepeatRecordState {
  return { generation, action: null }
}

/**
 * Record a new last action. A record stamped with a different generation
 * than the state's is dropped with the old action and the new generation
 * adopted, so a replacement can never leak the previous project's repeat.
 */
export function recordRepeatAction(
  state: RepeatRecordState,
  action: RepeatableAction,
  generation: number,
): RepeatRecordState {
  validateRepeatableAction(action)
  if (generation !== state.generation) {
    return { generation, action }
  }
  return { generation: state.generation, action }
}

/** Clear the record when the project generation changes; otherwise no-op. */
export function syncRepeatGeneration(
  state: RepeatRecordState,
  generation: number,
): RepeatRecordState {
  if (generation === state.generation) {
    return state
  }
  return { generation, action: null }
}

const TRANSFORM_FIELDS: readonly TransformField[] = [
  'position-x', 'position-y', 'position-z',
  'rotation-x', 'rotation-y', 'rotation-z',
]
const MIRROR_AXES: readonly MirrorAxis[] = ['x', 'y', 'z']

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  kind: string,
): void {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) {
      throw new Error(
        `Repeat record "${kind}" carries unsupported field "${key}" (records hold node ids and finite numbers only)`,
      )
    }
  }
  for (const key of keys) {
    if (!(key in value)) {
      throw new Error(`Repeat record "${kind}" is missing field "${key}"`)
    }
  }
}

function requireNodeId(value: unknown, kind: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Repeat record "${kind}" requires a non-empty nodeId`)
  }
  return value
}

/**
 * Validate a candidate record (e.g. after a JSON round-trip). Rejects
 * anything carrying callbacks, face indices, extra fields or non-finite
 * numbers, so an obsolete or forged record can never execute.
 */
export function validateRepeatableAction(
  value: unknown,
): asserts value is RepeatableAction {
  if (!isRecordObject(value)) {
    throw new Error('Repeat record must be a plain object')
  }
  const kind = value.kind
  switch (kind) {
    case 'duplicate-part':
    case 'duplicate-group':
      requireExactKeys(value, ['kind', 'nodeId'], String(kind))
      requireNodeId(value.nodeId, String(kind))
      return
    case 'duplicate-along-axis': {
      requireExactKeys(
        value,
        ['kind', 'nodeId', 'nodeKind', 'axis', 'spacing', 'count'],
        String(kind),
      )
      requireNodeId(value.nodeId, String(kind))
      if (value.nodeKind !== 'part' && value.nodeKind !== 'group') {
        throw new Error('Repeat record "duplicate-along-axis" nodeKind must be part or group')
      }
      if (!MIRROR_AXES.includes(value.axis as MirrorAxis)) {
        throw new Error('Repeat record "duplicate-along-axis" axis must be x, y or z')
      }
      if (typeof value.spacing !== 'number' || !Number.isFinite(value.spacing) || value.spacing === 0) {
        throw new Error('Repeat record "duplicate-along-axis" spacing must be a finite non-zero number')
      }
      if (
        typeof value.count !== 'number' ||
        !Number.isInteger(value.count) ||
        value.count < 2 ||
        value.count > 64
      ) {
        throw new Error('Repeat record "duplicate-along-axis" count must be an integer between 2 and 64')
      }
      return
    }
    case 'numeric-move': {
      requireExactKeys(value, ['kind', 'nodeId', 'field', 'delta'], String(kind))
      requireNodeId(value.nodeId, String(kind))
      if (!TRANSFORM_FIELDS.includes(value.field as TransformField)) {
        throw new Error('Repeat record "numeric-move" field must be a transform field')
      }
      if (typeof value.delta !== 'number' || !Number.isFinite(value.delta) || value.delta === 0) {
        throw new Error('Repeat record "numeric-move" delta must be a finite non-zero number')
      }
      return
    }
    default:
      throw new Error(`Unsupported repeat record kind "${String(kind)}"`)
  }
}

function formatSigned(value: number): string {
  const rounded = Number(value.toFixed(3))
  return `${rounded > 0 ? '+' : ''}${rounded}`
}

/** Concise dynamic label from the recorded parameters alone. */
export function repeatActionLabel(action: RepeatableAction): string {
  switch (action.kind) {
    case 'duplicate-part':
      return 'Repeat duplicate'
    case 'duplicate-group':
      return 'Repeat duplicate group'
    case 'duplicate-along-axis':
      return `Repeat duplicate along ${action.axis.toUpperCase()} ×${action.count}`
    case 'numeric-move': {
      const [fieldKind, axis] = action.field.split('-')
      return fieldKind === 'position'
        ? `Repeat move ${formatSigned(action.delta)} m ${axis.toUpperCase()}`
        : `Repeat rotate ${formatSigned(action.delta)}° ${axis.toUpperCase()}`
    }
  }
}

export interface RepeatContext {
  /** Current selection target (primary part or selected group), if any. */
  readonly selectionNodeId: string | null
  readonly viewState: PartViewState
  /** True while a drag/gesture transaction or modeling preview is active. */
  readonly gestureActive?: boolean
}

export type RepeatAvailability =
  | {
      readonly available: true
      readonly label: string
      readonly targetId: string
      readonly targetKind: 'part' | 'group'
    }
  | {
      readonly available: false
      readonly label: string
      readonly reason: string
    }

function nodeKindOf(
  document: ProjectDocument,
  nodeId: string,
): 'part' | 'group' | null {
  if (document.parts.some((part) => part.id === nodeId)) return 'part'
  if (document.groups.some((group) => group.id === nodeId)) return 'group'
  return null
}

/** First blocked node under `nodeId` (the node itself, or any group descendant). */
function blockedReasonFor(
  document: ProjectDocument,
  nodeId: string,
  targetKind: 'part' | 'group',
  viewState: PartViewState,
): string | null {
  if (targetKind === 'part') {
    return editableBlockReason(nodeId, viewState)
  }
  const subtree = collectGroupSubtree(document, nodeId)
  for (const part of subtree.parts) {
    if (!isPartEditable(part.id, viewState)) {
      return editableBlockReason(part.id, viewState)
    }
  }
  return null
}

/**
 * Resolve whether the recorded action can repeat on the current selection.
 * Mirrors the original actions' guards: plain duplicate and numeric move
 * require an editable part (locked/hidden refuses); duplicate-along-axis
 * additionally refuses a group with any locked/hidden descendant as a
 * whole (the X9 `duplicateAlongAxis` locked-subtree guard, re-run at
 * execution). Nothing here mutates the document.
 */
export function describeRepeatAvailability(
  state: RepeatRecordState,
  document: ProjectDocument,
  context: RepeatContext,
): RepeatAvailability {
  const action = state.action
  const label = action === null ? 'Repeat last action' : repeatActionLabel(action)
  const refuse = (reason: string): RepeatAvailability => ({
    available: false,
    label,
    reason,
  })

  if (action === null) {
    return refuse('No recorded action yet · duplicate a part or type a move first')
  }
  if (context.gestureActive === true) {
    return refuse('Finish the current preview or drag first')
  }
  const targetId = context.selectionNodeId
  if (targetId === null) {
    return refuse('Select a part or group first')
  }
  const targetKind = nodeKindOf(document, targetId)
  if (targetKind === null) {
    return refuse('Selected node no longer exists · select a part or group')
  }

  switch (action.kind) {
    case 'duplicate-part':
      if (targetKind !== 'part') {
        return refuse('Recorded duplicate was for a part · select a part')
      }
      break
    case 'duplicate-group':
      if (targetKind !== 'group') {
        return refuse('Recorded duplicate was for a group · select a group')
      }
      break
    case 'numeric-move':
      if (targetKind !== 'part') {
        return refuse('Recorded move was for a part · select a part')
      }
      break
    case 'duplicate-along-axis':
      break
  }

  const blocked = blockedReasonFor(document, targetId, targetKind, context.viewState)
  if (blocked !== null) {
    return refuse(blocked)
  }

  return { available: true, label, targetId, targetKind }
}

export interface RepeatExecution {
  readonly document: ProjectDocument
  /** Newest created node id (copy / first row copy), or the moved target. */
  readonly newNodeId: string
  readonly targetId: string
}

function allocateGroupDuplicateIds(
  document: ProjectDocument,
  groupId: string,
): Map<string, string> {
  const subtree = collectGroupSubtree(document, groupId)
  const taken = new Set([
    ...document.parts.map((part) => part.id),
    ...document.groups.map((group) => group.id),
  ])
  const claim = (base: string): string => {
    let candidate = base
    let suffix = 2
    while (taken.has(candidate)) {
      candidate = `${base}-${suffix}`
      suffix += 1
    }
    taken.add(candidate)
    return candidate
  }
  const ids = new Map<string, string>()
  for (const node of [...subtree.groups, ...subtree.parts]) {
    ids.set(node.id, claim(`${node.id}-copy`))
  }
  return ids
}

/**
 * Execute the recorded action against `targetId` as one pure document
 * transform (one session commit / one undo step when applied). Guards are
 * re-resolved against the current document and view state and throw the
 * availability reason before anything is built, so a refusal never
 * partially applies. Ids are allocated fresh by the underlying copy
 * primitives on every call.
 */
export function executeRepeatAction(
  document: ProjectDocument,
  action: RepeatableAction,
  targetId: string,
  viewState: PartViewState,
): RepeatExecution {
  validateRepeatableAction(action)
  const state: RepeatRecordState = { generation: 0, action }
  const availability = describeRepeatAvailability(state, document, {
    selectionNodeId: targetId,
    viewState,
  })
  if (!availability.available) {
    throw new Error(availability.reason)
  }

  switch (action.kind) {
    case 'duplicate-part': {
      const result = duplicatePart(document, targetId)
      return { document: result.document, newNodeId: result.partId, targetId }
    }
    case 'duplicate-group': {
      const idBySourceId = allocateGroupDuplicateIds(document, targetId)
      const result = duplicateGroup(document, targetId, { idBySourceId })
      return {
        document: result.document,
        newNodeId: idBySourceId.get(targetId)!,
        targetId,
      }
    }
    case 'duplicate-along-axis': {
      const result = duplicateAlongAxis(document, targetId, {
        axis: action.axis,
        spacing: action.spacing,
        count: action.count,
        lockedNodeIds: viewState.lockedPartIds,
      })
      const firstCopyId = result.copiedRootIds[0]
      if (firstCopyId === undefined) {
        throw new Error('Repeat duplicate along axis created no copies')
      }
      return { document: result.document, newNodeId: firstCopyId, targetId }
    }
    case 'numeric-move': {
      const part = document.parts.find((candidate) => candidate.id === targetId)
      if (part === undefined) {
        throw new Error('Selected node no longer exists · select a part')
      }
      const current = readRawTransformField(part, action.field)
      const next = setNodeTransformField(part, action.field, current + action.delta)
      return {
        document: {
          ...document,
          parts: document.parts.map((candidate) =>
            candidate.id === targetId ? next : candidate,
          ),
        },
        newNodeId: targetId,
        targetId,
      }
    }
  }
}

/**
 * Find/CommandSearch entry fields for Repeat. Deliberately carries no
 * keyboard shortcut in this trial: the entry object has no shortcut field
 * at all, so key-repeat can never trigger it accidentally.
 */
export function repeatCommandEntry(availability: RepeatAvailability): {
  readonly id: string
  readonly label: string
  readonly aliases: readonly string[]
  readonly title: string
  readonly disabled: boolean
  readonly unavailableReason?: string
} {
  return {
    id: 'repeat-last',
    label: availability.label,
    aliases: ['repeat', 'repeat last action', 'do that again'],
    title: availability.available
      ? `Apply again to the current selection · one undo step per repeat`
      : availability.reason,
    disabled: !availability.available,
    ...(availability.available ? {} : { unavailableReason: availability.reason }),
  }
}
