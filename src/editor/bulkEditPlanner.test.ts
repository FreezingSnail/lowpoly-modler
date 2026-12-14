/**
 * Bulk part scope resolution (lowpoly-modler-aff.4).
 *
 * The planner runs before any mutation: explicit lists and group scopes
 * resolve in document order, the name filter intersects the scoped set, the
 * match cap rejects whole, and the impact report exposes session-only
 * hidden/locked members.
 */
import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createPart,
  createProject,
  type Face,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
} from './document'
import { createPartViewState } from './editability'
import {
  MAX_BULK_EDIT_PARTS,
  bulkNameMatches,
  inspectBulkEditMatch,
  resolveBulkEditPartIds,
  resolveBulkEditScope,
} from './bulkEditPlanner'

function vent(id: string, name: string, parentGroupId: string, mapped = false): PartRecord {
  const face: Face = mapped
    ? {
        id: `${id}-face`,
        vertexIds: [`${id}-v0`, `${id}-v1`, `${id}-v2`],
        baseColor: [10, 10, 10, 255] as Rgba,
        textureId: 'texture-atlas',
        slot: 0,
        uvs: [
          { u: 0, v: 0 },
          { u: 1, v: 0 },
          { u: 0, v: 1 },
        ],
      }
    : {
        id: `${id}-face`,
        vertexIds: [`${id}-v0`, `${id}-v1`, `${id}-v2`],
        baseColor: [10, 10, 10, 255] as Rgba,
        textureId: null,
        slot: null,
        uvs: null,
      }
  return createPart({
    id,
    name,
    parentGroupId,
    mesh: {
      vertices: [
        { id: `${id}-v0`, position: { x: 0, y: 0, z: 0 } },
        { id: `${id}-v1`, position: { x: 1, y: 0, z: 0 } },
        { id: `${id}-v2`, position: { x: 0, y: 1, z: 0 } },
      ],
      faces: [face],
    },
  })
}

function fixture(): ProjectDocument {
  const groups = [
    createGroup({ id: 'ship', name: 'Ship' }),
    createGroup({ id: 'district-a', name: 'District A', parentGroupId: 'ship' }),
    createGroup({ id: 'district-b', name: 'District B', parentGroupId: 'ship' }),
    createGroup({ id: 'vents-a', name: 'Vents A', parentGroupId: 'district-a' }),
  ]
  // Document order deliberately differs from alphabetical order.
  const parts = [
    vent('vent-a-2', 'Vent Intake 2', 'vents-a', true),
    vent('vent-b-1', 'Vent Intake 1', 'district-b'),
    vent('vent-a-1', 'Vent Intake 1', 'vents-a'),
    vent('vent-a-3', 'Vent Exhaust 3', 'district-a'),
  ]
  return createProject({ groups, parts, textures: [], clips: [] })
}

describe('bulkNameMatches', () => {
  it('supports exact, prefix, suffix and contains, case-sensitively', () => {
    expect(bulkNameMatches('Vent Intake 1', { kind: 'exact', value: 'Vent Intake 1' })).toBe(true)
    expect(bulkNameMatches('Vent Intake 1', { kind: 'prefix', value: 'Vent ' })).toBe(true)
    expect(bulkNameMatches('Vent Intake 1', { kind: 'suffix', value: '1' })).toBe(true)
    expect(bulkNameMatches('Vent Intake 1', { kind: 'contains', value: 'Intake' })).toBe(true)
    expect(bulkNameMatches('Vent Intake 1', { kind: 'contains', value: 'intake' })).toBe(false)
    expect(bulkNameMatches('Vent Intake 1', { kind: 'exact', value: 'vent intake 1' })).toBe(false)
  })
})

describe('resolveBulkEditScope', () => {
  it('resolves a group with descendants and a name filter in document order', () => {
    const document = fixture()
    const resolved = resolveBulkEditScope(document, {
      groupId: 'district-a',
      includeDescendants: true,
      nameFilter: { kind: 'contains', value: 'Vent' },
    })
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(resolved.parts.map((part) => part.id)).toEqual([
      'vent-a-2',
      'vent-a-1',
      'vent-a-3',
    ])
  })

  it('keeps direct-child parts when descendants are not requested', () => {
    const document = fixture()
    const resolved = resolveBulkEditScope(document, { groupId: 'district-a' })
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(resolved.parts.map((part) => part.id)).toEqual(['vent-a-3'])
  })

  it('reorders an explicit id list into document order', () => {
    const document = fixture()
    const resolved = resolveBulkEditScope(document, {
      partIds: ['vent-b-1', 'vent-a-2', 'vent-a-1'],
    })
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(resolved.parts.map((part) => part.id)).toEqual([
      'vent-a-2',
      'vent-b-1',
      'vent-a-1',
    ])
  })

  it('intersects a name filter with an explicit id list', () => {
    const document = fixture()
    const resolved = resolveBulkEditScope(document, {
      partIds: ['vent-a-1', 'vent-a-2', 'vent-b-1'],
      nameFilter: { kind: 'suffix', value: '2' },
    })
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(resolved.parts.map((part) => part.id)).toEqual(['vent-a-2'])
  })

  it('returns an empty success when nothing matches', () => {
    const document = fixture()
    const resolved = resolveBulkEditScope(document, {
      groupId: 'district-a',
      includeDescendants: true,
      nameFilter: { kind: 'exact', value: 'Missing' },
    })
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(resolved.parts).toEqual([])
  })

  it('reports unknown explicit parts with their member index', () => {
    const document = fixture()
    const resolved = resolveBulkEditScope(document, {
      partIds: ['vent-a-1', 'district-a'],
    })
    expect(resolved.ok).toBe(false)
    if (resolved.ok) return
    expect(resolved.error).toMatchObject({
      code: 'unknown-part',
      memberIndex: 1,
      partId: 'district-a',
    })
  })

  it('reports unknown groups distinctly from parts used as groups', () => {
    const missing = resolveBulkEditScope(fixture(), { groupId: 'missing' })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error.code).toBe('unknown-group')

    const wrongKind = resolveBulkEditScope(fixture(), { groupId: 'vent-a-1' })
    expect(wrongKind.ok).toBe(false)
    if (!wrongKind.ok) {
      expect(wrongKind.error.code).toBe('unknown-group')
      expect(wrongKind.error.message).toContain('is a part')
    }
  })

  it('rejects a scope that matches more than the cap', () => {
    const parts = Array.from({ length: MAX_BULK_EDIT_PARTS + 1 }, (_, index) =>
      vent(`vent-${index}`, `Vent ${index}`, 'ship'),
    )
    const document = createProject({
      groups: [createGroup({ id: 'ship', name: 'Ship' })],
      parts,
      textures: [],
      clips: [],
    })
    const resolved = resolveBulkEditScope(document, {
      groupId: 'ship',
      includeDescendants: true,
    })
    expect(resolved.ok).toBe(false)
    if (!resolved.ok) {
      expect(resolved.error.code).toBe('part-scope-too-large')
      expect(resolved.error.matchedCount).toBe(MAX_BULK_EDIT_PARTS + 1)
    }
  })

  it('resolves matched ids in one document-order list', () => {
    const ids = resolveBulkEditPartIds(fixture(), {
      groupId: 'ship',
      includeDescendants: true,
    })
    expect(ids.ok).toBe(true)
    if (!ids.ok) return
    expect(ids.partIds).toEqual([
      'vent-a-2',
      'vent-b-1',
      'vent-a-1',
      'vent-a-3',
    ])
  })
})

describe('inspectBulkEditMatch', () => {
  it('reports matched faces, mapped faces, hidden and locked members', () => {
    const document = fixture()
    const viewState = createPartViewState({
      hiddenPartIds: ['vent-b-1'],
      lockedPartIds: ['vent-a-1'],
    })
    const result = inspectBulkEditMatch(
      document,
      { groupId: 'ship', includeDescendants: true },
      viewState,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.report).toEqual({
      partIds: ['vent-a-2', 'vent-b-1', 'vent-a-1', 'vent-a-3'],
      faceCount: 4,
      mappedFaceCount: 1,
      hiddenPartIds: ['vent-b-1'],
      lockedPartIds: ['vent-a-1'],
    })
  })

  it('does not mutate the document or view state', () => {
    const document = fixture()
    const before = JSON.stringify(document)
    const viewState = createPartViewState({ lockedPartIds: ['vent-a-1'] })
    const lockedBefore = [...viewState.lockedPartIds]
    inspectBulkEditMatch(document, { groupId: 'ship' }, viewState)
    expect(JSON.stringify(document)).toBe(before)
    expect([...viewState.lockedPartIds]).toEqual(lockedBefore)
  })
})
