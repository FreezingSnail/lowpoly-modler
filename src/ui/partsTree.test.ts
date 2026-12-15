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
  flattenPartsTree,
  formatGroupPath,
  groupPathForNode,
  indexPartsTree,
  instanceLinksByGroup,
  normalizePartsSearch,
  partIdsBetweenRows,
  partsTreeRowKey,
  resolvePartsTreeKey,
  revealVisibleSets,
  uniqueLinkedPlacementId,
  type PartsVisibilityFilters,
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

describe('Parts visibility filters (selected/hidden/locked)', () => {
  function fixture(): ProjectDocument {
    return createProject({
      name: 'Filters',
      groups: [
        createGroup({ id: 'hull', name: 'Hull' }),
        createGroup({ id: 'turret', name: 'Turret', parentGroupId: 'hull' }),
        createGroup({ id: 'mast', name: 'Mast' }),
      ],
      parts: [
        createPart({ id: 'p1', name: 'Keel', parentGroupId: 'hull' }),
        createPart({ id: 'p2', name: 'Deck', parentGroupId: 'hull' }),
        createPart({ id: 'p3', name: 'Barrel', parentGroupId: 'turret' }),
        createPart({ id: 'p4', name: 'Sight', parentGroupId: 'turret' }),
        createPart({ id: 'p5', name: 'Pole', parentGroupId: 'mast' }),
        createPart({ id: 'p6', name: 'Loose' }),
      ],
    })
  }
  const only =
    (selected: boolean, hidden: boolean, locked: boolean): PartsVisibilityFilters => ({
      selected,
      hidden,
      locked,
    })

  it('selected filter shows only selected parts and their ancestors', () => {
    const filter = filterPartsTree(fixture(), '', {
      filters: only(true, false, false),
      selectedPartIds: ['p3', 'p5'],
    })
    expect([...filter.visiblePartIds].sort()).toEqual(['p3', 'p5'])
    expect([...filter.visibleGroupIds].sort()).toEqual(['hull', 'mast', 'turret'])
  })

  it('selected filter expands a selected group to its descendant parts', () => {
    const filter = filterPartsTree(fixture(), '', {
      filters: only(true, false, false),
      selectedPartIds: [],
      selectedGroupId: 'hull',
    })
    expect([...filter.visiblePartIds].sort()).toEqual(['p1', 'p2', 'p3', 'p4'])
  })

  it('hidden and locked filters AND together and with the search term', () => {
    const document = fixture()
    const hidden = filterPartsTree(document, '', {
      filters: only(false, true, false),
      hiddenPartIds: ['p2', 'p3'],
    })
    expect([...hidden.visiblePartIds].sort()).toEqual(['p2', 'p3'])
    const both = filterPartsTree(document, '', {
      filters: only(false, true, true),
      hiddenPartIds: ['p2', 'p3'],
      lockedPartIds: ['p3'],
    })
    expect([...both.visiblePartIds]).toEqual(['p3'])
    const searched = filterPartsTree(document, 'deck', {
      filters: only(false, true, false),
      hiddenPartIds: ['p3'],
    })
    expect(searched.visiblePartIds.size).toBe(0)
    expect(searched.hasMatches).toBe(false)
  })

  it('extraVisible Reveal nodes bypass an excluding filter', () => {
    const filter = filterPartsTree(fixture(), 'nomatch', {
      filters: only(true, false, false),
      selectedPartIds: ['p1'],
      extraVisiblePartIds: ['p4'],
      extraVisibleGroupIds: ['hull', 'turret'],
    })
    expect(filter.visiblePartIds.has('p4')).toBe(true)
    expect(filter.visibleGroupIds.has('turret')).toBe(true)
    expect(filter.hasMatches).toBe(true)
  })

  it('resolves group paths, reveal sets, flattened rows and range order', () => {
    const document = fixture()
    expect(formatGroupPath(groupPathForNode(document, 'p4'))).toBe('Hull > Turret')
    expect(formatGroupPath(groupPathForNode(document, 'p6'))).toBe('Root')
    expect(groupPathForNode(document, 'turret').map((e) => e.name)).toEqual(['Hull'])
    expect(groupPathForNode(document, 'missing')).toEqual([])

    const reveal = revealVisibleSets(document, { kind: 'part', id: 'p3' })
    expect([...reveal.visiblePartIds]).toEqual(['p3'])
    expect([...reveal.visibleGroupIds].sort()).toEqual(['hull', 'turret'])

    const all = filterPartsTree(document, '')
    const rows = flattenPartsTree(document, all, new Set(['turret']))
    expect(rows.map((r) => partsTreeRowKey(r.kind, r.id))).toEqual([
      'group:hull',
      'group:turret',
      'part:p1',
      'part:p2',
      'group:mast',
      'part:p5',
      'part:p6',
    ])
    const expanded = flattenPartsTree(document, all, new Set())
    // Flattened order is turret's parts before hull's own parts.
    expect(
      partIdsBetweenRows(expanded, 'part:p2', 'part:p4'),
    ).toEqual(['p2', 'p1', 'p4'])
    // Upward range: anchor first, target last (primary).
    expect(
      partIdsBetweenRows(expanded, 'part:p4', 'part:p2'),
    ).toEqual(['p4', 'p1', 'p2'])
    expect(partIdsBetweenRows(expanded, 'part:p4', 'part:gone')).toEqual([])
  })

  it('resolves arrow-key moves, expand, collapse and parent jumps', () => {
    const document = fixture()
    const all = filterPartsTree(document, '')
    const collapsed = flattenPartsTree(document, all, new Set(['turret', 'mast']))
    expect(resolvePartsTreeKey(collapsed, 'group:hull', 'ArrowDown')).toEqual({
      type: 'move',
      key: 'group:turret',
    })
    expect(resolvePartsTreeKey(collapsed, 'group:turret', 'ArrowRight')).toEqual({
      type: 'expand',
      groupId: 'turret',
    })
    const expanded = flattenPartsTree(document, all, new Set())
    expect(resolvePartsTreeKey(expanded, 'group:turret', 'ArrowLeft')).toEqual({
      type: 'collapse',
      groupId: 'turret',
    })
    expect(resolvePartsTreeKey(expanded, 'part:p3', 'ArrowLeft')).toEqual({
      type: 'move',
      key: 'group:turret',
    })
    expect(resolvePartsTreeKey(expanded, 'group:turret', 'ArrowRight')).toEqual({
      type: 'move',
      key: 'part:p3',
    })
    expect(resolvePartsTreeKey(expanded, 'part:p1', 'End')).toEqual({
      type: 'move',
      key: 'part:p6',
    })
    expect(resolvePartsTreeKey(expanded, 'part:p6', 'ArrowDown')).toEqual({
      type: 'none',
    })
  })
})
