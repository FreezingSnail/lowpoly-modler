/**
 * App-level Join Parts action shared by the Object tools and its tests.
 *
 * The action owns the user-facing rules around the pure `joinParts` edit: it
 * refuses an active gesture, missing or invalid selections, non-siblings,
 * hidden or locked parts, and directly animated parts. Every rejection happens
 * before `EditorSession` is touched, so the document, revision and undo history
 * are unchanged. A successful join commits as exactly one undo step and
 * reports the destination part to keep selected.
 */

import type { ProjectDocument } from './document'
import { editableBlockReason, type PartViewState } from './editability'
import {
  directlyKeyedPartIds,
  joinPartsEdit,
} from './joinParts'
import type { EditorSession } from './session'
import { skinBlockReasonForIds } from './partSkin'

/** Selection and view state needed to judge a Join Parts attempt. */
export interface JoinPartsSelection {
  document: ProjectDocument
  partIds: readonly string[]
  destinationId: string | null
  viewState: PartViewState
}

/** Inputs required to run Join Parts from the editor. */
export interface JoinPartsActionInput {
  session: EditorSession
  partIds: readonly string[]
  destinationId: string | null
  viewState: PartViewState
}

/** User-facing outcome of one Join Parts attempt. */
export interface JoinPartsActionResult {
  /** Whether the session recorded one committed edit. */
  applied: boolean
  /** Destination part to keep selected after success. */
  destinationId: string | null
  /** Status line explaining success or the exact rejection. */
  status: string
}

/**
 * Human-readable reason the current selection cannot be joined, or null when
 * it can. Validation mirrors the pure edit so an invalid action never builds a
 * snapshot or advances undo history.
 */
export function describeJoinPartsSelection(
  selection: JoinPartsSelection,
): string | null {
  const { document, partIds, destinationId, viewState } = selection

  if (partIds.length < 2) {
    return 'Select two or more sibling parts to join'
  }

  const uniqueIds = new Set(partIds)
  if (uniqueIds.size !== partIds.length) {
    return 'Cannot join duplicate parts'
  }

  if (destinationId === null) {
    return 'Choose a destination part'
  }
  if (!uniqueIds.has(destinationId)) {
    return 'Join destination must be one of the selected parts'
  }

  const partsById = new Map(
    document.parts.map((part) => [part.id, part] as const),
  )
  const selected = partIds.map((partId) => partsById.get(partId))
  const missingIndex = selected.findIndex((part) => part === undefined)
  if (missingIndex >= 0) {
    return 'Selection changed · choose available parts again'
  }

  const parts = selected as NonNullable<(typeof selected)[number]>[]
  const parentGroupId = parts[0].parentGroupId
  if (parts.some((part) => part.parentGroupId !== parentGroupId)) {
    return 'Join Parts needs sibling parts under one pivot'
  }

  for (const part of parts) {
    const blockReason = editableBlockReason(part.id, viewState)
    if (blockReason !== null) {
      return blockReason
    }
  }

  const skinReason = skinBlockReasonForIds(document, partIds, 'merge')
  if (skinReason !== null) {
    return skinReason
  }

  const keyedPartIds = directlyKeyedPartIds(document)
  const keyed = parts.find((part) => keyedPartIds.has(part.id))
  if (keyed !== undefined) {
    return `Cannot join ${keyed.name}: remove its animation keys first`
  }

  return null
}

/** Join the selected sibling parts into the chosen destination. */
export function runJoinPartsAction(
  input: JoinPartsActionInput,
): JoinPartsActionResult {
  const { session, partIds, destinationId, viewState } = input

  if (session.isEditing) {
    return {
      applied: false,
      destinationId: null,
      status: 'Finish the current edit before joining parts',
    }
  }

  const blockReason = describeJoinPartsSelection({
    document: session.document,
    partIds,
    destinationId,
    viewState,
  })
  if (blockReason !== null) {
    return {
      applied: false,
      destinationId: null,
      status: blockReason,
    }
  }

  let applied: boolean
  try {
    applied = session.apply(
      joinPartsEdit(partIds, destinationId as string),
    )
  } catch (error) {
    return {
      applied: false,
      destinationId: null,
      status: `Join Parts failed · ${
        error instanceof Error ? error.message : 'unknown join error'
      }`,
    }
  }

  if (!applied) {
    return {
      applied: false,
      destinationId: null,
      status: 'Parts already joined',
    }
  }

  const destination = session.document.parts.find(
    (part) => part.id === destinationId,
  )
  return {
    applied: true,
    destinationId,
    status: `Joined ${partIds.length} parts into ${
      destination?.name ?? 'the destination'
    } · Cmd/Ctrl+Z to undo`,
  }
}
