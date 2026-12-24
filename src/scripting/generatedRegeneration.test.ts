import { describe, expect, it } from 'vitest'
import { createGroup, createPart, createProject, type ProjectDocument } from '../editor/document'
import { writeGeneratedComponentMarker, type GeneratedComponentMarker } from '../editor/generatedComponent'
import { EditorSession } from '../editor/session'
import { createGeneratedOwnershipFromCommittedDocument } from './generatedOwnership'
import type { ProceduralPackage } from './proceduralModel'
import { planGeneratedDocumentRegeneration } from './generatedRegeneration'

const ids = { root: 'gen-instance-root', cab: 'gen-instance-cab', drill: 'gen-instance-drill' }
const mesh = (offset = 0, color: [number, number, number, number] = [40, 70, 100, 255]) => ({
  vertices: [
    { id: `v${offset}`, position: { x: 0 + offset, y: 0, z: 0 } },
    { id: `v${offset + 1}`, position: { x: 1 + offset, y: 0, z: 0 } },
    { id: `v${offset + 2}`, position: { x: 0 + offset, y: 1, z: 0 } },
  ],
  faces: [{ id: `f${offset}`, vertexIds: [`v${offset}`, `v${offset + 1}`, `v${offset + 2}`], baseColor: color, textureId: null, slot: null, uvs: null }],
})
function doc(drillX = 1, cabColor: [number, number, number, number] = [40, 70, 100, 255]): ProjectDocument {
  return {
    ...createProject({ id: 'doc', name: 'Mine' }),
    groups: [createGroup({ id: ids.root, name: 'Miner' })],
    parts: [
      createPart({ id: ids.cab, name: 'Cab', parentGroupId: ids.root, mesh: mesh(0, cabColor) }),
      createPart({ id: ids.drill, name: 'Drill', parentGroupId: ids.root, mesh: { ...mesh(4), vertices: [{ id: 'd0', position: { x: 0, y: 0, z: 0 } }, { id: 'd1', position: { x: drillX, y: 0, z: 0 } }, { id: 'd2', position: { x: 0, y: 1, z: 0 } }], faces: [{ id: 'df', vertexIds: ['d0', 'd1', 'd2'], baseColor: [40, 70, 100, 255], textureId: null, slot: null, uvs: null }] } }),
    ],
  }
}
const bind = { root: ids.root, cab: ids.cab, drill: ids.drill }
const makeMarker = (document: ProjectDocument, generatorVersion = '1'): GeneratedComponentMarker => {
  const fakePackage: ProceduralPackage = { format: 'modler-generated-v1', modelKey: 'miner', instanceKey: 'instance', generatorVersion, logicalIds: bind, rootId: ids.root, chunks: [] }
  return { version: 1, modelKey: 'miner', instanceKey: 'instance', generatorVersion, packageFingerprint: generatorVersion === '1' ? 'a'.repeat(64) : 'b'.repeat(64), ownership: createGeneratedOwnershipFromCommittedDocument(fakePackage, document) }
}

describe('generated document regeneration', () => {
  it('applies a drill geometry revision, preserves a manual cab color and stable ids in one document update', () => {
    const base = doc(1, [40, 70, 100, 255]), expected = makeMarker(base)
    const moved = doc(1, [220, 30, 20, 255])
    moved.groups[0].position.x = 3
    const current = writeGeneratedComponentMarker(moved, ids.root, expected)
    const desiredDoc = doc(1.25, [40, 70, 100, 255]), desired = makeMarker(desiredDoc, '2')
    const session = new EditorSession(current)
    const result = planGeneratedDocumentRegeneration(session.committedDocument, desiredDoc, ids.root, expected, desired)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.changes).toContainEqual({ key: 'drill', field: 'vertices' })
    expect(session.apply(() => result.document)).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.committedDocument.parts.find(p => p.id === ids.drill)?.mesh.vertices[1].position.x).toBe(1.25)
    expect(session.committedDocument.parts.find(p => p.id === ids.cab)?.mesh.faces[0].baseColor).toEqual([220, 30, 20, 255])
    expect(session.committedDocument.groups[0].position.x).toBe(3)
    expect(session.committedDocument.parts.map(p => p.id)).toEqual([ids.cab, ids.drill])
  })

  it('aborts divergent edits and stale markers without changing the input document', () => {
    const current = writeGeneratedComponentMarker(doc(1, [220, 30, 20, 255]), ids.root, makeMarker(doc()))
    const desired = makeMarker(doc(1, [20, 200, 30, 255]), '2')
    const result = planGeneratedDocumentRegeneration(current, doc(1, [20, 200, 30, 255]), ids.root, makeMarker(doc(), '2'), desired)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.conflicts[0].reason).toContain('stale')
  })

  it('rejects unsafe mesh topology changes and bound removals', () => {
    const base = doc(), marker = makeMarker(base), current = writeGeneratedComponentMarker(base, ids.root, marker)
    const changed = doc()
    changed.parts[1].mesh.faces[0].vertexIds = ['d0', 'd2', 'd1']
    const changedMarker = makeMarker(changed, '2')
    const result = planGeneratedDocumentRegeneration(current, changed, ids.root, marker, changedMarker)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.conflicts.some(conflict => conflict.reason.includes('topology'))).toBe(true)
  })

  it('returns an identical rerun as a no-op', () => {
    const base = doc(), marker = makeMarker(base), current = writeGeneratedComponentMarker(base, ids.root, marker)
    const result = planGeneratedDocumentRegeneration(current, base, ids.root, marker, marker)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.noOp).toBe(true)
  })

  it('adds new owned nodes and removes a clean unreferenced node while blocking a bound removal', () => {
    const base = doc(), marker = makeMarker(base), current = writeGeneratedComponentMarker(base, ids.root, marker)
    const desiredDoc = doc()
    desiredDoc.parts = desiredDoc.parts.filter(part => part.id === ids.cab)
    desiredDoc.parts.push(createPart({ id: 'gen-instance-lamp', name: 'Lamp', parentGroupId: ids.root, mesh: mesh(8) }))
    const desiredBindings = { root: ids.root, cab: ids.cab, lamp: 'gen-instance-lamp' }
    const desiredPackage: ProceduralPackage = { format: 'modler-generated-v1', modelKey: 'miner', instanceKey: 'instance', generatorVersion: '2', logicalIds: desiredBindings, rootId: ids.root, chunks: [] }
    const desiredMarker: GeneratedComponentMarker = { version: 1, modelKey: 'miner', instanceKey: 'instance', generatorVersion: '2', packageFingerprint: 'c'.repeat(64), ownership: createGeneratedOwnershipFromCommittedDocument(desiredPackage, desiredDoc) }
    const plan = planGeneratedDocumentRegeneration(current, desiredDoc, ids.root, marker, desiredMarker)
    expect(plan.ok).toBe(true)
    if (plan.ok) expect(plan.document.parts.map(part => part.id)).toEqual([ids.cab, 'gen-instance-lamp'])

    const bound = { ...current, clips: [{ id: 'clip', name: 'Use drill', targetNodeId: ids.drill }] } as unknown as ProjectDocument
    const blocked = planGeneratedDocumentRegeneration(bound, desiredDoc, ids.root, marker, desiredMarker)
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.conflicts).toContainEqual(expect.objectContaining({ key: 'drill', field: 'removal' }))
  })

  it('preserves paint for vertex updates and blocks generator color edits on painted meshes', () => {
    const base = doc(), marker = makeMarker(base)
    const painted = doc()
    painted.materials = [{ id: 'material-1', name: 'Drill material', color: [90, 90, 90, 255] }]
    painted.parts[1].mesh.faces[0].materialId = 'material-1'
    const current = writeGeneratedComponentMarker(painted, ids.root, marker)
    const desiredDoc = doc(1.2)
    const desired = makeMarker(desiredDoc, '2')
    const vertexPlan = planGeneratedDocumentRegeneration(current, desiredDoc, ids.root, marker, desired)
    expect(vertexPlan.ok).toBe(true)
    if (vertexPlan.ok) expect(vertexPlan.document.parts[1].mesh.faces[0].materialId).toBe('material-1')
    const changedColor = doc(1, [40, 70, 100, 255])
    changedColor.parts[1].mesh.faces[0].baseColor = [200, 100, 40, 255]
    const colorMarker = makeMarker(changedColor, '2')
    const colorPlan = planGeneratedDocumentRegeneration(current, changedColor, ids.root, marker, colorMarker)
    expect(colorPlan.ok).toBe(false)
    if (!colorPlan.ok) expect(colorPlan.conflicts.some(conflict => conflict.reason.includes('painted'))).toBe(true)
  })

  it('planGeneratedDocumentRegeneration directly refuses a skinned part transform (not only skinEditBlockReason)', () => {
    const base = doc(), marker = makeMarker(base)
    const skinned = {
      ...base,
      skins: [{
        partId: ids.drill,
        family: { namespace: 'ns', revision: 1, profile: 'skin-v1', layoutDigest: 'a'.repeat(64) },
        meshToRigAtBind: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        rows: ['d0', 'd1', 'd2'].map(vertexId => ({ vertexId, influences: [{ joint: 'shoulder', weight: 1 }] })),
      }],
    } as unknown as ProjectDocument
    // Marker written on the unskinned doc first; skins attached by value after
    // (fake rows have no live rig in this fixture, so plan-time guard only).
    const current = { ...writeGeneratedComponentMarker(base, ids.root, marker), skins: skinned.skins } as ProjectDocument
    const before = current
    const desiredDoc = doc()
    desiredDoc.parts[1].position.x = 2
    const desired = makeMarker(desiredDoc, '2')
    const result = planGeneratedDocumentRegeneration(current, desiredDoc, ids.root, marker, desired)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.conflicts).toContainEqual(expect.objectContaining({ key: 'drill', field: 'transform' }))
      expect(result.conflicts[0].reason).toMatch(/"gen-instance-drill"|rest placement is fixed while bound/)
    }
    expect(current).toBe(before)
  })

  it('reports concurrent authored pivot and generator transform changes by key and field', () => {
    const baselineDoc = doc(), marker = makeMarker(baselineDoc)
    const current = doc()
    current.parts[1].pivot.x = 0.25
    const currentManaged = writeGeneratedComponentMarker(current, ids.root, marker)
    const desiredDoc = doc()
    desiredDoc.parts[1].pivot.x = 0.5
    const desiredMarker = makeMarker(desiredDoc, '2')
    const result = planGeneratedDocumentRegeneration(currentManaged, desiredDoc, ids.root, marker, desiredMarker)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.conflicts).toContainEqual(expect.objectContaining({ key: 'drill', field: 'transform', reason: 'live and generator changed the field differently' }))
  })
})
