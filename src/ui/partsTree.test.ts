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
  normalizePartsSearch,
} from './partsTree'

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
