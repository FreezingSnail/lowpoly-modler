/**
 * App-level Edge Length action shared by the Shape dock and its tests.
 *
 * The action owns the user-facing rules around the pure centered edge
 * resize: it refuses an active gesture, a missing selection, and a part
 * blocked by the shared lock policy (`partLockedBlock` from
 * `editPolicy`), then commits through the editor session as exactly one
 * undo step. A no-op resize records nothing and leaves the revision
 * unchanged; the point selection itself is never cleared by the action.
 */

import type { PartViewState } from './editability'
import { isPartHidden } from './editability'
import { resizeEdgeLengthEdit } from './editCorners'
import { partLockedBlock } from './editPolicy'
import { canonicalEdgeVertexIds } from './meshAdjacency'
import type { EditorSession } from './session'

export interface EdgeLengthActionInput {
  session: EditorSession
  partId: string | null
  /** Selected point ids; exactly two points on one edge are required. */
  vertexIds: readonly string[]
  /** Requested part-local edge length. */
  length: number
  viewState: PartViewState
}

export interface EdgeLengthActionResult {
  applied: boolean
  /** Canonical selected edge to keep selected, when two points were given. */
  vertexIds: readonly [string, string] | null
  status: string
}

function formatLength(length: number): string {
  return String(Number(length.toFixed(6)))
}

export function runEdgeLengthAction(
  input: EdgeLengthActionInput,
): EdgeLengthActionResult {
  const { session, partId, vertexIds, length, viewState } = input
  const pair: readonly [string, string] | null =
    vertexIds.length === 2
      ? canonicalEdgeVertexIds(vertexIds[0], vertexIds[1])
      : null

  if (session.isEditing) {
    return {
      applied: false,
      vertexIds: pair,
      status: 'Finish the current edit before resizing an edge',
    }
  }

  if (partId === null) {
    return {
      applied: false,
      vertexIds: pair,
      status: 'Select a part to resize an edge',
    }
  }

  if (pair === null) {
    return {
      applied: false,
      vertexIds: null,
      status: 'Select two points on one edge',
    }
  }

  const block = partLockedBlock(session.document, partId, viewState)
  if (block !== null) {
    return {
      applied: false,
      vertexIds: pair,
      status: 'Locked part · unlock it to resize an edge',
    }
  }
  if (isPartHidden(partId, viewState)) {
    return {
      applied: false,
      vertexIds: pair,
      status: 'Hidden part · show it to edit',
    }
  }

  let applied: boolean
  try {
    applied = session.apply(resizeEdgeLengthEdit(partId, pair, length))
  } catch (error) {
    return {
      applied: false,
      vertexIds: pair,
      status: `Edge Length failed · ${
        error instanceof Error ? error.message : 'unknown edge error'
      }`,
    }
  }

  if (!applied) {
    return {
      applied: false,
      vertexIds: pair,
      status: 'Edge length unchanged',
    }
  }

  return {
    applied: true,
    vertexIds: pair,
    status: `Edge resized to ${formatLength(length)} · Cmd/Ctrl+Z to undo`,
  }
}
