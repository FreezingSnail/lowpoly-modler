import { describe, expect, it } from 'vitest'
import { createGroup, createPart, createProject } from './document'
import { capturePropFragment } from './propFragment'

describe('capturePropFragment', () => {
  it('includes selected group descendants and their transform ancestors as a static archive', () => {
    const source = createProject({
      groups: [createGroup({ id: 'parent', name: 'Parent' }), createGroup({ id: 'assembly', name: 'Assembly', parentGroupId: 'parent' }), createGroup({ id: 'nested', name: 'Nested', parentGroupId: 'assembly' }), createGroup({ id: 'unrelated', name: 'Other' })],
      parts: [createPart({ id: 'wheel', name: 'Wheel', parentGroupId: 'nested' }), createPart({ id: 'spare', name: 'Spare', parentGroupId: 'unrelated' })],
    })
    const captured = capturePropFragment(source, ['assembly'], { id: 'wheel-assembly', name: 'Wheel assembly', tags: ['wheel', 'wheel'] })
    expect(captured.document.groups.map((group) => group.id)).toEqual(['parent', 'assembly', 'nested'])
    expect(captured.document.parts.map((part) => part.id)).toEqual(['wheel'])
    expect(captured.document.clips).toEqual([])
    expect(captured.metadata).toMatchObject({ id: 'wheel-assembly', name: 'Wheel assembly', tags: ['wheel'], partCount: 1, groupCount: 3, revision: 1 })
    expect(captured.bytes.length).toBeGreaterThan(0)
  })

  it('rejects empty, missing and group-only selections with clear errors', () => {
    const source = createProject({ groups: [createGroup({ id: 'empty', name: 'Empty' })] })
    expect(() => capturePropFragment(source, [])).toThrow('Select at least one')
    expect(() => capturePropFragment(source, ['gone'])).toThrow('no longer')
    expect(() => capturePropFragment(source, ['empty'])).toThrow('no editable parts')
  })
})
