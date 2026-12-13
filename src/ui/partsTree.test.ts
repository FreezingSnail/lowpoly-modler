import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import {
  expandAncestorsForNodeIds,
  filterPartsTree,
  indexPartsTree,
  instanceLinksByGroup,
  normalizePartsSearch,
  uniqueLinkedPlacementId,
} from './partsTree'
import { createLiveEditorApi, inspectInstanceLinks } from '../scripting/liveEditorApi'
import { EditorSession } from '../editor/session'

/** Hundreds of parts in four levels of nested groups. */
function largeFixture(): ProjectDocument {
  const groups = [
    createGroup({ id: 'rig', name: 'Rig' }),
    createGroup({ id: 'arms', name: 'Arms', parentGroupId: 'rig' }),
    createGroup({
      id: 'left-arm',
      name: 'Left Arm',
      parentGroupId: 'arms',
    }),
    createGroup({
      id: 'right-arm',
      name: 'Right Arm',
      parentGroupId: 'arms',
    }),
    createGroup({
      id: 'empty-branch',
      name: 'Empty Branch',
      parentGroupId: 'rig',
    }),
  ]
  const parts = Array.from({ length: 320 }, (_, index) => {
    const parentGroupId =
      index < 180
        ? 'left-arm'
        : index < 300
          ? 'right-arm'
          : index < 312
            ? 'rig'
            : null
    return createPart({
      id: `part-${index}`,
      name: index === 250 ? 'Needle Part' : `Bone ${String(index).padStart(3, '0')}`,
      parentGroupId,
    })
  })
  return createProject({ name: 'Large fixture', groups, parts })
}

describe('Parts tree navigation', () => {
  it('normalizes whitespace and case in search terms', () => {
    expect(normalizePartsSearch('  LEFT ARM ')).toBe('left arm')
    expect(normalizePartsSearch('\t')).toBe('')
  })

  it('shows the whole tree when the search is empty', () => {
    const document = largeFixture()
    const filter = filterPartsTree(document, '   ')

    expect(filter.term).toBe('')
    expect(filter.visiblePartIds.size).toBe(320)
    expect(filter.visibleGroupIds.size).toBe(5)
    expect(filter.hasMatches).toBe(true)
  })

  it('finds a deep part and keeps every ancestor group visible', () => {
    const document = largeFixture()
    const filter = filterPartsTree(document, 'needle')

    expect([...filter.visiblePartIds]).toEqual(['part-250'])
    expect([...filter.visibleGroupIds].sort()).toEqual([
      'arms',
      'rig',
      'right-arm',
    ])
    expect(filter.hasMatches).toBe(true)
  })

  it('matches parent group names and exposes their whole branch', () => {
    const document = largeFixture()
    const filter = filterPartsTree(document, 'left arm')

    expect(filter.visibleGroupIds.has('left-arm')).toBe(true)
    expect(filter.visibleGroupIds.has('arms')).toBe(true)
    expect(filter.visibleGroupIds.has('right-arm')).toBe(false)
    expect(filter.visiblePartIds.size).toBe(180)
  })

  it('shows empty matching groups and reports an empty result', () => {
    const document = largeFixture()
    const emptyGroup = filterPartsTree(document, 'empty branch')
    expect([...emptyGroup.visibleGroupIds].sort()).toEqual([
      'empty-branch',
      'rig',
    ])
    expect(emptyGroup.visiblePartIds.size).toBe(0)
    expect(emptyGroup.hasMatches).toBe(true)

    const miss = filterPartsTree(document, 'nothing here')
    expect(miss.visiblePartIds.size).toBe(0)
    expect(miss.visibleGroupIds.size).toBe(0)
    expect(miss.hasMatches).toBe(false)
  })

  it('expands only the ancestors of the selected node', () => {
    const document = largeFixture()
    const collapsed = new Set(['rig', 'arms', 'left-arm', 'right-arm'])

    const next = expandAncestorsForNodeIds(collapsed, document, ['part-295'])
    expect([...next].sort()).toEqual(['left-arm'])

    const groupNext = expandAncestorsForNodeIds(collapsed, document, [
      'left-arm',
    ])
    expect([...groupNext].sort()).toEqual(['left-arm', 'right-arm'])
    expect(groupNext.has('rig')).toBe(false)
  })

  it('keeps the same set when nothing needs expanding', () => {
    const document = largeFixture()
    const collapsed = new Set(['right-arm'])
    expect(
      expandAncestorsForNodeIds(collapsed, document, ['part-1', 'unknown']),
    ).toBe(collapsed)
    expect(expandAncestorsForNodeIds(collapsed, document, [])).toBe(collapsed)
  })

  it('finds every duplicate name in different nested branches', () => {
    const document = createProject({
      name: 'Duplicate names',
      groups: [
        createGroup({ id: 'body', name: 'Body' }),
        createGroup({ id: 'left', name: 'Left', parentGroupId: 'body' }),
        createGroup({ id: 'right', name: 'Right', parentGroupId: 'body' }),
        createGroup({ id: 'fingers', name: 'Fingers', parentGroupId: 'left' }),
      ],
      parts: [
        createPart({ id: 'a', name: 'Bolt', parentGroupId: 'left' }),
        createPart({ id: 'b', name: 'Bolt', parentGroupId: 'fingers' }),
        createPart({ id: 'c', name: 'Bolt', parentGroupId: 'right' }),
        createPart({ id: 'd', name: 'Bone', parentGroupId: 'right' }),
      ],
    })

    const filter = filterPartsTree(document, 'BOLT')
    expect([...filter.visiblePartIds].sort()).toEqual(['a', 'b', 'c'])
    expect([...filter.visibleGroupIds].sort()).toEqual([
      'body',
      'fingers',
      'left',
      'right',
    ])
  })

  it('indexes nested descendant counts once per document', () => {
    const document = largeFixture()
    const index = indexPartsTree(document)

    expect(index.descendantPartCounts.get('rig')).toBe(312)
    expect(index.descendantPartCounts.get('arms')).toBe(300)
    expect(index.descendantPartCounts.get('left-arm')).toBe(180)
    expect(index.descendantPartCounts.get('right-arm')).toBe(120)
    expect(index.descendantPartCounts.get('empty-branch')).toBe(0)
    expect(index.groupsByParent.get(null)?.map((group) => group.id)).toEqual([
      'rig',
    ])
    expect(
      index.partsByParent.get(null)?.map((part) => part.id),
    ).toHaveLength(8)
  })

  it('ignores cyclic parent links while counting descendants', () => {
    const document = createProject({
      name: 'Cycle fixture',
      groups: [
        createGroup({ id: 'a', name: 'A', parentGroupId: 'b' }),
        createGroup({ id: 'b', name: 'B', parentGroupId: 'a' }),
      ],
      parts: [createPart({ id: 'p', name: 'Part', parentGroupId: 'a' })],
    })
    const index = indexPartsTree(document)
    expect(index.descendantPartCounts.get('a')).toBe(1)
    expect(index.descendantPartCounts.get('b')).toBe(1)
  })
})

describe('linked instance tree exposure (I11)', () => {
  function wingDocument(): ProjectDocument {
    const wing = createGroup({ id: 'wing', name: 'Wing' })
    const fin = createPart({ id: 'part-fin', name: 'Fin', parentGroupId: 'wing' })
    return createProject({ name: 'I11', groups: [wing], parts: [fin] })
  }

  function stampLinked(document: ProjectDocument) {
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })
    expect(api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'instance-group',
        groupId: 'wing',
        linked: true,
        placements: [
          { id: 'wing-a', position: { x: 10, y: 0, z: 0 } },
          { id: 'wing-b', position: { x: 20, y: 0, z: 0 } },
        ],
      }],
    }).ok).toBe(true)
    return { session, api }
  }

  it('roles: copy roots and source group resolve to their links; unlinked groups do not', () => {
    const { session } = stampLinked(wingDocument())
    const byGroup = instanceLinksByGroup(session.document)
    expect(byGroup.get('wing-a-wing')).toMatchObject({ role: 'copy' })
    expect(byGroup.get('wing-a-wing')?.link.copyRootId).toBe('wing-a-wing')
    expect(byGroup.get('wing-b-wing')).toMatchObject({ role: 'copy' })
    expect(byGroup.get('wing')).toMatchObject({ role: 'source' })
    expect(byGroup.get('part-fin')).toBeUndefined()
  })

  it('placement ids are deterministic and collision-free', () => {
    const { session } = stampLinked(wingDocument())
    expect(uniqueLinkedPlacementId(session.document)).toBe('lnk-1')
    const taken = createProject({
      name: 'Taken',
      groups: [createGroup({ id: 'lnk-1-wing', name: 'Taken' })],
    })
    expect(uniqueLinkedPlacementId(taken)).toBe('lnk-2')
  })

  it('status rows survive reopen; detach from tree command drops the role', () => {
    const { session, api } = stampLinked(wingDocument())
    expect(inspectInstanceLinks(session.document).map((row) => [row.copyRootId, row.status]))
      .toEqual([
        ['wing-a-wing', 'current'],
        ['wing-b-wing', 'current'],
      ])

    // The tree Detach action dispatches make-unique through the API.
    expect(api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [{ type: 'make-unique', copyRootId: 'wing-a-wing' }],
    }).ok).toBe(true)
    expect(instanceLinksByGroup(session.document).get('wing-a-wing')).toBeUndefined()
    expect(inspectInstanceLinks(session.document).map((row) => row.copyRootId))
      .toEqual(['wing-b-wing'])

    // Undo restores the link and its tree role.
    expect(session.undo()).toBe(true)
    expect(instanceLinksByGroup(session.document).get('wing-a-wing'))
      .toMatchObject({ role: 'copy' })
  })
})

describe('linked-instance management helpers (I09)', () => {
  it('resolves a copy root to its link and lists distinct source materials in correspondence order', async () => {
    const { instanceLinkForCopy, sourceMaterialIdsForLink } = await import('./partsTree')
    const source = createGroup({ id: 'ship', name: 'Ship' })
    const copy = createGroup({ id: 'wing-a-ship', name: 'Ship copy' })
    const keel = createPart({
      id: 'part-keel', name: 'Keel', parentGroupId: 'ship',
      mesh: {
        vertices: [
          { id: 'v0', position: { x: 0, y: 0, z: 0 } },
          { id: 'v1', position: { x: 1, y: 0, z: 0 } },
          { id: 'v2', position: { x: 0, y: 1, z: 0 } },
        ],
        faces: [
          { id: 'face-a', vertexIds: ['v0', 'v1', 'v2'], baseColor: [1, 2, 3, 255], textureId: null, slot: null, uvs: null, materialId: 'mat-source' },
          { id: 'face-b', vertexIds: ['v0', 'v2', 'v1'], baseColor: [1, 2, 3, 255], textureId: null, slot: null, uvs: null, materialId: 'mat-source' },
          { id: 'face-c', vertexIds: ['v1', 'v0', 'v2'], baseColor: [1, 2, 3, 255], textureId: null, slot: null, uvs: null },
        ],
      },
    })
    const document = createProject({
      groups: [source, copy],
      parts: [keel],
      instanceLinks: [{
        sourceGroupId: 'ship',
        copyRootId: 'wing-a-ship',
        signature: 'ab'.repeat(32),
        nodeIds: { ship: 'wing-a-ship', 'part-keel': 'wing-a-part-keel' },
        faceIds: { 'face-a': 'wing-a-face-a', 'face-b': 'wing-a-face-b', 'face-c': 'wing-a-face-c', 'face-gone': 'wing-a-face-gone' },
      }],
    })
    const link = instanceLinkForCopy(document, 'wing-a-ship')
    expect(link?.sourceGroupId).toBe('ship')
    expect(instanceLinkForCopy(document, 'ship')).toBeUndefined()
    expect(instanceLinkForCopy(document, 'missing')).toBeUndefined()
    // Distinct, correspondence order; dangling source face ids skipped,
    // unbound faces contribute nothing.
    expect(sourceMaterialIdsForLink(document, link!)).toEqual(['mat-source'])
  })
})
