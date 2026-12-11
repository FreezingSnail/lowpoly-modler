import { describe, expect, it } from 'vitest'
import { createProject, type ProjectDocument } from './document'
import { createPartViewState } from './editability'
import {
  deletePartWithPolicy,
  deletePartsWithPolicy,
  partLockedBlock,
  type EditPolicyBlock,
} from './editPolicy'
import { createPrimitivePart } from './primitives'
import { EditorSession } from './session'

function documentWithPartIds(
  partIds: readonly string[],
): ProjectDocument {
  return createProject({
    parts: partIds.map((id) =>
      createPrimitivePart({ id, name: id, kind: 'box' }),
    ),
  })
}

/**
 * The exact closure shape App's toolbar delete uses: run the shared
 * policy against the session's current document, capture the block,
 * and return the current snapshot so a blocked delete records nothing.
 */
function deleteViaSession(
  session: EditorSession,
  partIds: readonly string[],
  lockedPartIds: readonly string[],
): { applied: boolean; block: EditPolicyBlock | null } {
  const viewState = createPartViewState({ lockedPartIds })
  const outcome: { block: EditPolicyBlock | null } = { block: null }
  const applied = session.apply((current) => {
    const result = deletePartsWithPolicy(current, partIds, viewState)
    if (!result.ok) {
      outcome.block = result.block
      return current
    }
    return result.value
  })
  return { applied, block: outcome.block }
}

describe('shared part-delete edit policy', () => {
  it('blocks deletion of a locked part resolved in the document', () => {
    const document = documentWithPartIds(['part-a', 'part-b'])
    const viewState = createPartViewState({ lockedPartIds: ['part-a'] })

    expect(partLockedBlock(document, 'part-a', viewState)).toMatchObject({
      kind: 'part-locked',
      partIds: ['part-a'],
    })
    expect(partLockedBlock(document, 'part-b', viewState)).toBeNull()

    const result = deletePartWithPolicy(document, 'part-a', viewState)
    expect(result.ok).toBe(false)
    if (result.ok) {
      return
    }
    expect(result.block.kind).toBe('part-locked')
    expect(result.block.partIds).toEqual(['part-a'])
    // The input document is untouched by a blocked operation.
    expect(document.parts.map((part) => part.id)).toEqual([
      'part-a',
      'part-b',
    ])
  })

  it('deletes a hidden but unlocked part', () => {
    const document = documentWithPartIds(['part-hidden', 'part-shown'])
    const viewState = createPartViewState({
      hiddenPartIds: ['part-hidden'],
    })

    const result = deletePartWithPolicy(document, 'part-hidden', viewState)

    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    expect(result.value.parts.map((part) => part.id)).toEqual(['part-shown'])
  })

  it('resolves targets against the given document, not the lock set alone', () => {
    const document = documentWithPartIds(['part-a'])
    // A stale lock entry for a part the document no longer has is an
    // unknown target, not a lock block.
    const viewState = createPartViewState({ lockedPartIds: ['part-ghost'] })

    expect(partLockedBlock(document, 'part-ghost', viewState)).toBeNull()
    expect(() =>
      deletePartWithPolicy(document, 'part-ghost', viewState),
    ).toThrow(/unknown node/)
  })

  it('blocks a multi-part delete atomically when any target is locked', () => {
    const document = documentWithPartIds(['part-free', 'part-locked'])

    const result = deletePartsWithPolicy(
      document,
      ['part-free', 'part-locked'],
      createPartViewState({ lockedPartIds: ['part-locked'] }),
    )

    expect(result.ok).toBe(false)
    if (result.ok) {
      return
    }
    expect(result.block.partIds).toEqual(['part-locked'])
    expect(document.parts).toHaveLength(2)
  })

  it('keeps a blocked UI-path delete out of revision and undo history', () => {
    const start = documentWithPartIds(['part-a', 'part-b'])
    const session = new EditorSession(start)

    const blocked = deleteViaSession(session, ['part-a'], ['part-a'])

    expect(blocked.block?.kind).toBe('part-locked')
    expect(blocked.block?.partIds).toEqual(['part-a'])
    expect(blocked.applied).toBe(false)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('deletes an unlocked part through the session as one undo step', () => {
    const start = documentWithPartIds(['part-a', 'part-b'])
    const session = new EditorSession(start)

    const deleted = deleteViaSession(session, ['part-a'], [])

    expect(deleted.block).toBeNull()
    expect(deleted.applied).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.document.parts.map((part) => part.id)).toEqual(['part-b'])

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
    expect(session.undo()).toBe(false)
  })
})
