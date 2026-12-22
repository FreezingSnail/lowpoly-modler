import { describe, expect, it } from 'vitest'
import { createProject, createGroup, validateProjectDocument } from './document'
import { clearGeneratedComponentMarker, readGeneratedComponentMarker, validateGeneratedComponentMarker, writeGeneratedComponentMarker } from './generatedComponent'
import { createGeneratedOwnership } from '../scripting/generatedOwnership'
import { encodeProjectArchive, decodeProjectArchive } from '../storage/projectArchive'
import { duplicateGroup } from './copyPart'
import { GENERATED_COMPONENT_MARKER_KEY, GENERATED_NODE_OWNERSHIP_KEY } from './generatedComponent'
import { EditorSession } from './session'

const ownership = createGeneratedOwnership({ modelKey: 'miner', instanceKey: 'copy-a', generatorVersion: '1', bindings: { root: 'root' }, values: { root: { name: 'Miner' } } })
const marker = { version: 1 as const, modelKey: 'miner', instanceKey: 'copy-a', generatorVersion: '1', packageFingerprint: 'a'.repeat(64), ownership }

describe('generated component markers', () => {
  const documentWithRoot = () => ({ ...createProject({ id: 'doc', name: 'Test' }), groups: [createGroup({ id: 'root', name: 'Miner' })] })

  it('validates, scopes, clones and round-trips ownership on the root', () => {
    const source = writeGeneratedComponentMarker(documentWithRoot(), 'root', marker)
    expect(readGeneratedComponentMarker(source, 'root')).toEqual(marker)
    expect(readGeneratedComponentMarker(source, 'missing')).toBeNull()
    const roundTrip = decodeProjectArchive(encodeProjectArchive(source))
    expect(readGeneratedComponentMarker(roundTrip, 'root')).toEqual(marker)
    expect(validateProjectDocument(roundTrip)).toEqual([])
  })

  it('rejects invalid fingerprints and clears ownership from copied extras', () => {
    expect(validateGeneratedComponentMarker({ ...marker, packageFingerprint: '../bad' })).toBe(false)
    const extras = { other: 'keep', modlerGeneratedComponent: marker }
    expect(clearGeneratedComponentMarker(extras)).toEqual({ other: 'keep' })
    expect(clearGeneratedComponentMarker({ modlerGeneratedComponent: marker })).toBeUndefined()
    const source = writeGeneratedComponentMarker(documentWithRoot(), 'root', marker)
    const duplicate = duplicateGroup(source, 'root', { idBySourceId: new Map([['root', 'root-copy']]) }).document
    expect(readGeneratedComponentMarker(duplicate, 'root')).toEqual(marker)
    expect(readGeneratedComponentMarker(duplicate, 'root-copy')).toBeNull()
  })

  it('treats a missing or malformed marker as unmanaged', () => {
    const source = writeGeneratedComponentMarker(documentWithRoot(), 'root', marker)
    const broken = { ...source, groups: source.groups.map(g => g.id === 'root' ? { ...g, extras: { modlerGeneratedComponent: { ...marker, ownership: { version: 9 } } } } : g) }
    expect(readGeneratedComponentMarker(broken, 'root')).toBeNull()
  })

  it('stores large ownership baselines per node and reconstructs the 169-node record', () => {
    const bindings: Record<string, string> = {}, values: Record<string, { name: string; transform: number[] }> = {}
    const groups = []
    for (let index = 0; index < 169; index++) {
      const key = index === 0 ? 'root' : `part-${index}`
      const id = index === 0 ? 'root' : `node-${index}`
      bindings[key] = id
      values[key] = { name: key, transform: [index, 0, 0] }
      groups.push(createGroup({ id, name: key }))
    }
    const largeOwnership = createGeneratedOwnership({ modelKey: 'bit', instanceKey: 'large', generatorVersion: '1', bindings, values })
    const largeMarker = { version: 1 as const, modelKey: 'bit', instanceKey: 'large', generatorVersion: '1', packageFingerprint: 'b'.repeat(64), ownership: largeOwnership }
    const source = { ...documentWithRoot(), groups }
    const saved = writeGeneratedComponentMarker(source, 'root', largeMarker)
    const rawRootMarker = saved.groups.find(group => group.id === 'root')?.extras?.[GENERATED_COMPONENT_MARKER_KEY] as Record<string, unknown>
    expect(rawRootMarker).not.toHaveProperty('ownership')
    expect(saved.groups[72].extras).toHaveProperty(GENERATED_NODE_OWNERSHIP_KEY)
    expect(readGeneratedComponentMarker(saved, 'root')?.ownership).toEqual(largeOwnership)
    expect(decodeProjectArchive(encodeProjectArchive(saved)).groups).toHaveLength(169)
    expect(readGeneratedComponentMarker(decodeProjectArchive(encodeProjectArchive(saved)), 'root')?.ownership).toEqual(largeOwnership)
  })

  it('keeps marker ownership through undo and redo and isolates independent instances', () => {
    const start = { ...documentWithRoot(), groups: [createGroup({ id: 'root', name: 'Miner' }), createGroup({ id: 'other-root', name: 'Miner copy' })] }
    const secondOwnership = createGeneratedOwnership({ modelKey: 'miner', instanceKey: 'copy-b', generatorVersion: '1', bindings: { root: 'other-root' }, values: { root: { name: 'Miner copy' } } })
    const secondMarker = { ...marker, instanceKey: 'copy-b', ownership: secondOwnership }
    const session = new EditorSession(start)
    expect(session.apply(document => writeGeneratedComponentMarker(document, 'root', marker))).toBe(true)
    expect(session.apply(document => writeGeneratedComponentMarker(document, 'other-root', secondMarker))).toBe(true)
    expect(readGeneratedComponentMarker(session.committedDocument, 'root')?.instanceKey).toBe('copy-a')
    expect(readGeneratedComponentMarker(session.committedDocument, 'other-root')?.instanceKey).toBe('copy-b')
    expect(session.undo()).toBe(true)
    expect(readGeneratedComponentMarker(session.committedDocument, 'other-root')).toBeNull()
    expect(session.redo()).toBe(true)
    expect(readGeneratedComponentMarker(session.committedDocument, 'other-root')?.instanceKey).toBe('copy-b')
  })
})

it('rejects a missing or reparented managed child instead of recreating it', () => {
  const doc = createProject({groups: [
    createGroup({id:'root',name:'Miner'}),
    createGroup({id:'cab',name:'Cab',parentGroupId:'root'}),
  ]})
  const managed = writeGeneratedComponentMarker(doc, 'root', { ...marker,
    ownership: createGeneratedOwnership({ ...ownership, bindings:{root:'root',cab:'cab'},
      values: {root:{name:'Miner'},cab:{name:'Cab'}} }),
  })
  const [root, cab] = managed.groups
  expect(readGeneratedComponentMarker(managed,'root')).toBeTruthy()
  expect(readGeneratedComponentMarker({...managed,groups:[root]},'root')).toBeNull()
  expect(readGeneratedComponentMarker({...managed,groups:[root,{...cab,parentGroupId:null}]},'root')).toBeNull()
})
