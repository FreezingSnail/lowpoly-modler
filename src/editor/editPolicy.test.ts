import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createProject,
  type MappedFace,
  type ProjectDocument,
} from './document'
import { createSampleDocument } from './document.fixtures'
import { createPartViewState } from './editability'
import {
  deletePartWithPolicy,
  deletePartsWithPolicy,
  faceLockedBlock,
  nodeLockedBlock,
  partLockedBlock,
  partsLockedBlock,
  texturePageLockedBlock,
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

/** Outer group → inner group → two parts, plus one outer and one root part. */
function groupedDocument(): ProjectDocument {
  const outer = createGroup({ id: 'group-outer', name: 'Outer' })
  const inner = createGroup({
    id: 'group-inner',
    name: 'Inner',
    parentGroupId: 'group-outer',
  })
  return createProject({
    groups: [outer, inner],
    parts: [
      createPrimitivePart({
        id: 'part-free',
        name: 'Free',
        kind: 'box',
        parentGroupId: 'group-inner',
      }),
      createPrimitivePart({
        id: 'part-nested',
        name: 'Nested',
        kind: 'box',
        parentGroupId: 'group-inner',
      }),
      createPrimitivePart({
        id: 'part-outer',
        name: 'Outer part',
        kind: 'box',
        parentGroupId: 'group-outer',
      }),
      createPrimitivePart({ id: 'part-root', name: 'Root', kind: 'box' }),
    ],
  })
}

/** Sample document with the sign face also mapped into the shared page. */
function sharedPageDocument(): ProjectDocument {
  const base = createSampleDocument()
  return {
    ...base,
    parts: base.parts.map((part) =>
      part.id === 'part-sign'
        ? {
            ...part,
            mesh: {
              ...part.mesh,
              faces: part.mesh.faces.map((face) => ({
                ...(face as unknown as MappedFace),
                textureId: 'texture-sign',
                slot: 0,
                uvs: [
                  { u: 0, v: 0 },
                  { u: 1, v: 0 },
                  { u: 1, v: 1 },
                  { u: 0, v: 1 },
                ],
              })),
            },
          }
        : part,
    ),
  }
}

describe('shared lock policy node and face resolvers', () => {
  it('blocks a group transform for a locked nested descendant', () => {
    const document = groupedDocument()
    const viewState = createPartViewState({ lockedPartIds: ['part-nested'] })

    const block = nodeLockedBlock(document, 'group-outer', viewState)

    expect(block?.kind).toBe('part-locked')
    expect(block?.partIds).toEqual(['part-nested'])
    expect(block?.message).toContain('group-outer')
    // The inner group and the part itself resolve the same lock.
    expect(nodeLockedBlock(document, 'group-inner', viewState)?.partIds).toEqual(
      ['part-nested'],
    )
    expect(nodeLockedBlock(document, 'part-nested', viewState)?.partIds).toEqual(
      ['part-nested'],
    )
    expect(nodeLockedBlock(document, 'part-free', viewState)).toBeNull()
  })

  it('never blocks on hidden parts: hidden descendants follow their group', () => {
    const document = groupedDocument()
    const viewState = createPartViewState({
      hiddenPartIds: ['part-nested', 'part-outer'],
    })

    expect(nodeLockedBlock(document, 'group-outer', viewState)).toBeNull()
    expect(nodeLockedBlock(document, 'part-nested', viewState)).toBeNull()
  })

  it('returns no block for unknown nodes and dedupes part sets in order', () => {
    const document = groupedDocument()
    const viewState = createPartViewState({
      lockedPartIds: ['part-free', 'part-nested'],
    })

    expect(nodeLockedBlock(document, 'group-missing', viewState)).toBeNull()
    expect(
      partsLockedBlock(
        document,
        ['part-nested', 'part-free', 'part-nested', 'part-root'],
        viewState,
      )?.partIds,
    ).toEqual(['part-nested', 'part-free'])
  })

  it('resolves a face write to its owning part only on a shared page', () => {
    const document = sharedPageDocument()
    const viewState = createPartViewState({ lockedPartIds: ['part-wall'] })

    // The wall face is locked, but the sign face writes its own
    // writable region on the same page and stays writable.
    expect(faceLockedBlock(document, 'face-wall-front', viewState)?.partIds).toEqual(
      ['part-wall'],
    )
    expect(faceLockedBlock(document, 'face-sign-front', viewState)).toBeNull()
    expect(faceLockedBlock(document, 'face-missing', viewState)).toBeNull()
  })

  it('checks every mapped part for a whole-page replacement', () => {
    const document = sharedPageDocument()

    expect(
      texturePageLockedBlock(
        document,
        'texture-sign',
        createPartViewState({ lockedPartIds: ['part-sign'] }),
      )?.partIds,
    ).toEqual(['part-sign'])
    // A locked part with no face on the page does not block it, and
    // hidden mapped parts never block through the lock policy.
    const sample = createSampleDocument()
    expect(
      texturePageLockedBlock(
        sample,
        'texture-sign',
        createPartViewState({ lockedPartIds: ['part-sign'] }),
      ),
    ).toBeNull()
    expect(
      texturePageLockedBlock(
        document,
        'texture-sign',
        createPartViewState({ hiddenPartIds: ['part-wall', 'part-sign'] }),
      ),
    ).toBeNull()
    expect(
      texturePageLockedBlock(
        document,
        'texture-missing',
        createPartViewState({ lockedPartIds: ['part-wall'] }),
      ),
    ).toBeNull()
  })

  it('keeps a blocked UI-path group move out of history, then undoes in one step', () => {
    const start = groupedDocument()
    const session = new EditorSession(start)
    const moveGroup = (lockedPartIds: readonly string[]) => {
      const viewState = createPartViewState({ lockedPartIds })
      const outcome: { block: EditPolicyBlock | null } = { block: null }
      const applied = session.apply((current) => {
        const block = nodeLockedBlock(current, 'group-outer', viewState)
        if (block !== null) {
          outcome.block = block
          return current
        }
        return {
          ...current,
          groups: current.groups.map((group) =>
            group.id === 'group-outer'
              ? { ...group, position: { x: 3, y: 0, z: 0 } }
              : group,
          ),
        }
      })
      return { applied, block: outcome.block }
    }

    const blocked = moveGroup(['part-nested'])
    expect(blocked.applied).toBe(false)
    expect(blocked.block?.partIds).toEqual(['part-nested'])
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)

    const moved = moveGroup([])
    expect(moved.applied).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })
})

