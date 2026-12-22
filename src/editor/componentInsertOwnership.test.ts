import { describe, expect, it } from 'vitest'
import { createGroup, createProject } from './document'
import { readGeneratedComponentMarker, writeGeneratedComponentMarker } from './generatedComponent'
import { remapComponentDocument } from './componentInsert'
import { createGeneratedOwnership } from '../scripting/generatedOwnership'

describe('component import of generated hierarchies', () => {
  it('strips copied generated ownership while preserving unrelated extras', () => {
    const sourceBase = {
      ...createProject({ id: 'source', name: 'Generated' }),
      groups: [
        createGroup({ id: 'root', name: 'Generated root', extras: { keep: 'ordinary' } }),
        createGroup({ id: 'child', name: 'Child', parentGroupId: 'root', extras: { modlerPoseLibrary: { version: 1 } } }),
      ],
    }
    const ownership = createGeneratedOwnership({ modelKey: 'thing', instanceKey: 'one', generatorVersion: '1', bindings: { root: 'root', child: 'child' }, values: { root: { name: 'Generated root' }, child: { name: 'Child' } } })
    const source = writeGeneratedComponentMarker(sourceBase, 'root', { version: 1, modelKey: 'thing', instanceKey: 'one', generatorVersion: '1', packageFingerprint: 'a'.repeat(64), ownership })
    const copied = remapComponentDocument(createProject({ id: 'target', name: 'Target' }), source, 'copy')
    expect(readGeneratedComponentMarker({ ...createProject(), groups: copied.groups }, copied.rootId)).toBeNull()
    expect(copied.groups.find(group => group.name === 'Generated root')?.extras).toEqual({ keep: 'ordinary' })
    expect(copied.groups.find(group => group.name === 'Child')?.extras).toEqual({ modlerPoseLibrary: { version: 1 } })
  })
})
