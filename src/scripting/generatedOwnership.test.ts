import { describe, expect, it } from 'vitest'
import { advanceGeneratedOwnership, createGeneratedOwnership, createGeneratedOwnershipFromCommittedDocument, planGeneratedRegeneration, validateGeneratedOwnership } from './generatedOwnership'
import { createGroup, createPart, createProject } from '../editor/document'
import { compileProceduralModel } from './proceduralModel'

const values = (color: string, size: number) => ({ name: 'Part', transform: [0, 0, 0], color, vertices: [[0, 0, 0], [size, 0, 0]], faces: [[0, 1]] })
const makeOwnership = () => createGeneratedOwnership({ modelKey: 'miner', instanceKey: 'one', generatorVersion: '1', bindings: { cab: 'node-cab', drill: 'node-drill' }, values: { cab: values('blue', 1), drill: values('steel', 1) } })

describe('generated ownership', () => {
  it('builds baselines from committed nodes by package logical binding', () => {
    const pkg = compileProceduralModel({ modelKey: 'demo', instanceKey: 'one', generatorVersion: '1', nodes: [
      { kind: 'group', key: 'root', name: 'Root' },
      { kind: 'mesh', key: 'body', name: 'Body', parent: 'root', vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], faces: [{ loop: [0, 1, 2], color: [1, 2, 3, 255] }] },
    ] })
    const document = { ...createProject(), groups: [createGroup({ id: pkg.logicalIds.root, name: 'Root' })], parts: [createPart({ id: pkg.logicalIds.body, name: 'Body', parentGroupId: pkg.logicalIds.root, mesh: { vertices: [{ id: 'v0', position: { x: 0, y: 0, z: 0 } }, { id: 'v1', position: { x: 1, y: 0, z: 0 } }, { id: 'v2', position: { x: 0, y: 1, z: 0 } }], faces: [{ id: 'f0', vertexIds: ['v0', 'v1', 'v2'], baseColor: [1, 2, 3, 255], textureId: null, slot: null, uvs: null }] } })] }
    const ownership = createGeneratedOwnershipFromCommittedDocument(pkg, document)
    expect(ownership.bindings).toEqual(pkg.logicalIds)
    expect(ownership.baseline.body.faces).toBeDefined()
  })

  it('validates compact independent bindings and detects corrupt signatures', () => {
    const record = makeOwnership()
    expect(validateGeneratedOwnership(record)).toBe(true)
    expect(validateGeneratedOwnership({ ...record, baseline: { ...record.baseline, cab: { color: 'bad' } } })).toBe(false)
    expect(createGeneratedOwnership({ modelKey: 'miner', instanceKey: 'two', generatorVersion: '1', bindings: { cab: 'other-cab' }, values: { cab: values('blue', 1) } }).instanceKey).toBe('two')
  })

  it('applies generator-only edits and preserves manual-only values as overrides', () => {
    const ownership = makeOwnership()
    const current = { cab: { ...values('red', 1) }, drill: values('steel', 1) }
    const desired = { cab: { ...values('blue', 1) }, drill: values('steel', 2) }
    const plan = planGeneratedRegeneration({ ownership, current, desired })
    expect(plan.conflicts).toEqual([])
    expect(plan.changes).toEqual([{ key: 'drill', field: 'vertices', value: desired.drill.vertices }])
    expect(plan.preservedOverrides).toEqual([{ key: 'cab', field: 'color' }])
  })

  it('rejects divergent changes and unsafe removals without proposing mutation', () => {
    const ownership = makeOwnership()
    const plan = planGeneratedRegeneration({ ownership, current: { cab: { ...values('red', 1) }, drill: values('steel', 1) }, desired: { cab: { ...values('green', 1) } }, removalSafety: { drill: { referenced: true } } })
    expect(plan.changes).toEqual([])
    expect(plan.conflicts).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'cab', field: 'color', reason: 'live and generator changed the field differently' }),
      expect.objectContaining({ key: 'drill', field: 'removal' }),
    ]))
  })

  it('plans new keys and detects missing old baselines', () => {
    const ownership = makeOwnership()
    const plan = planGeneratedRegeneration({ ownership, current: { cab: values('blue', 1), drill: values('steel', 1) }, desired: { cab: values('blue', 1), drill: values('steel', 1), lamp: values('amber', 1) } })
    expect(plan.changes.filter(change => change.key === 'lamp')).toHaveLength(5)
    const corrupted = { ...ownership, baseline: { cab: ownership.baseline.cab } }
    expect(planGeneratedRegeneration({ ownership: corrupted, current: { cab: values('blue', 1), drill: values('steel', 1) }, desired: { cab: values('blue', 1), drill: values('steel', 1) } }).conflicts[0]).toMatchObject({ field: 'identity', reason: expect.stringContaining('invalid') })
    const cleanPlan = planGeneratedRegeneration({ ownership, current: { cab: values('blue', 1), drill: values('steel', 1) }, desired: { cab: values('blue', 1), drill: values('steel', 2) } })
    expect(advanceGeneratedOwnership(ownership, cleanPlan, { cab: 'node-cab', drill: 'node-drill' }, '2').generatorVersion).toBe('2')
  })
})
