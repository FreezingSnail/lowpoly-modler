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

describe('component insert property lane remap (M03)', () => {
  it('remaps node and material lane targetIds with their owners and carries fps', () => {
    const source = createProject({
      id: 'source', name: 'Lamp',
      groups: [createGroup({ id: 'root', name: 'Root' })],
      materials: [{ id: 'mat-lamp', name: 'Lamp', color: [255, 200, 100, 255] }],
      clips: [{
        id: 'wake', name: 'Wake', endFrame: 24, fps: 48, loop: false, tracks: [],
        propertyTracks: [
          { targetKind: 'node', targetId: 'root', property: 'visible', keys: [{ frame: 0, value: false }] },
          { targetKind: 'material', targetId: 'mat-lamp', property: 'emissive', keys: [{ frame: 0, value: [0, 0, 0] }, { frame: 24, value: [1, 0.5, 0.1] }] },
        ],
      }],
    })
    const copied = remapComponentDocument(createProject({ id: 'target', name: 'Target' }), source, 'copy')
    expect(copied.clips[0].fps).toBe(48)
    const rootNew = copied.groups.find((g) => g.name === 'Root')!.id
    const matNew = copied.materials[0].id
    expect(matNew).not.toBe('mat-lamp')
    expect(copied.clips[0].propertyTracks).toEqual([
      { targetKind: 'node', targetId: rootNew, property: 'visible', keys: [{ frame: 0, value: false }] },
      { targetKind: 'material', targetId: matNew, property: 'emissive', keys: [{ frame: 0, value: [0, 0, 0] }, { frame: 24, value: [1, 0.5, 0.1] }] },
    ])
    // Source untouched.
    expect(source.clips[0].propertyTracks![1].targetId).toBe('mat-lamp')
  })

  it('rejects a lane pointing outside the fragment instead of dropping it', () => {
    const source = createProject({
      id: 'source', name: 'Broken',
      groups: [createGroup({ id: 'root', name: 'Root' })],
      clips: [{
        id: 'wake', name: 'Wake', endFrame: 24, loop: false, tracks: [],
        propertyTracks: [
          { targetKind: 'material', targetId: 'mat-elsewhere', property: 'emissiveStrength', keys: [{ frame: 0, value: 1 }] },
        ],
      }],
    })
    expect(() => remapComponentDocument(createProject({ id: 'target', name: 'Target' }), source, 'copy')).toThrow(/External component reference/)
  })
})

describe('component insert animation-layer remap (M06 repair B4)', () => {
  const layersOf = (nodeId: string, materialId = 'mat-lamp') => [
    {
      id: 'layer-a',
      name: 'A',
      mode: 'override' as const,
      weight: 0.5,
      tracks: [
        {
          nodeId,
          keys: [
            { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
          ],
        },
      ],
      propertyTracks: [
        {
          targetKind: 'node' as const,
          targetId: nodeId,
          property: 'visible',
          keys: [{ frame: 0, value: false }],
        },
        {
          targetKind: 'material' as const,
          targetId: materialId,
          property: 'emissiveStrength',
          keys: [{ frame: 0, value: 4 }],
        },
      ],
    },
  ]

  it('remaps layer pose/property targets with their owners', () => {
    const source = createProject({
      id: 'source', name: 'Lamp',
      groups: [createGroup({ id: 'root', name: 'Root' })],
      materials: [{ id: 'mat-lamp', name: 'Lamp', color: [255, 200, 100, 255] }],
      clips: [{
        id: 'wake', name: 'Wake', endFrame: 24, loop: false, tracks: [],
        layers: layersOf('root'),
      }],
    })
    const copied = remapComponentDocument(createProject({ id: 'target', name: 'Target' }), source, 'copy')
    const rootNew = copied.groups.find((g) => g.name === 'Root')!.id
    const matNew = copied.materials[0].id
    expect(copied.clips[0].layers?.[0].tracks?.[0].nodeId).toBe(rootNew)
    expect(copied.clips[0].layers?.[0].propertyTracks?.map((l) => l.targetId)).toEqual([
      rootNew,
      matNew,
    ])
    expect(source.clips[0].layers?.[0].tracks?.[0].nodeId).toBe('root')
  })

  it('refuses layer targets outside the fragment', () => {
    const source = createProject({
      id: 'source', name: 'Broken',
      groups: [createGroup({ id: 'root', name: 'Root' })],
      materials: [{ id: 'mat-lamp', name: 'Lamp', color: [255, 200, 100, 255] }],
      clips: [{
        id: 'wake', name: 'Wake', endFrame: 24, loop: false, tracks: [],
        layers: layersOf('ghost-node'),
      }],
    })
    expect(() => remapComponentDocument(createProject({ id: 'target', name: 'Target' }), source, 'copy')).toThrow(/External component reference/)
  })
})
