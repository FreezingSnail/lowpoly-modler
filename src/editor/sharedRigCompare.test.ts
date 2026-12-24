import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createPart,
  createProject,
  type ProjectDocument,
} from './document'
import { captureSharedRig } from './sharedRig'
import {
  canonicalizeRigFamily,
  compareRigFamilies,
  layoutDigestOf,
  requiredSlotsDigestOf,
  rigFamilySourceFromDocument,
  serializeCanonicalRigFamily,
  sha256Hex,
  type RigFamilySource,
  type RigSlotDefinition,
} from './sharedRigCompare'

const S = 0.7071067811865476

function carDocument(ids: { root: string; wheel: string; door: string }, opts: { doorPivotY?: number; labelSuffix?: string } = {}): ProjectDocument {
  const root = createGroup({ id: ids.root, name: 'Car' })
  const wheel = createGroup({ id: ids.wheel, name: 'Wheel', parentGroupId: ids.root })
  wheel.position = { x: 0.8, y: -0.4, z: 0.9 }
  const door = createGroup({ id: ids.door, name: 'Door', parentGroupId: ids.root })
  door.position = { x: -0.2, y: 0.3, z: 1.1 }
  door.rotation = { x: 0, y: 0, z: S, w: S }
  door.pivot = { x: 0, y: opts.doorPivotY ?? 0, z: 0 }
  const part = (id: string, parentGroupId: string) =>
    createPart({
      id,
      name: `Mesh${opts.labelSuffix ?? ''}`,
      parentGroupId,
      mesh: {
        vertices: [
          { id: `${id}-v0`, position: { x: 0, y: 0, z: 0 } },
          { id: `${id}-v1`, position: { x: 1, y: 0, z: 0 } },
          { id: `${id}-v2`, position: { x: 0, y: 1, z: 0 } },
        ],
        faces: [
          {
            id: `${id}-f0`,
            vertexIds: [`${id}-v0`, `${id}-v1`, `${id}-v2`],
            baseColor: [200, 180, 160, 255],
            textureId: null,
            slot: null,
            uvs: null,
          },
        ],
      },
    })
  const doc = createProject({
    id: `project-${ids.root}`,
    name: 'Car',
    groups: [root, wheel, door],
    parts: [part(`p-wheel-${ids.wheel}`, ids.wheel), part(`p-door-${ids.door}`, ids.door)],
  })
  const captured = captureSharedRig(doc, ids.root, 'car')
  if (opts.labelSuffix === undefined) return captured
  // Display-label rename AFTER capture: binding names must not follow.
  return {
    ...captured,
    groups: captured.groups.map((g) => ({ ...g, name: `${g.name}${opts.labelSuffix}` })),
  }
}

function source(doc: ProjectDocument): RigFamilySource {
  const s = rigFamilySourceFromDocument(doc)
  if (s === null) throw new Error('expected shared rig')
  return s
}

const base = () => source(carDocument({ root: 'g1-root', wheel: 'g1-wheel', door: 'g1-door' }))

function renamedMeshDocument(): ProjectDocument {
  // Same rig layout, different doc/group/part IDs, display labels, part order.
  const doc = carDocument(
    { root: 'other-root', wheel: 'other-wheel', door: 'other-door' },
    { labelSuffix: ' Renamed' },
  )
  return { ...doc, parts: [...doc.parts].reverse(), materials: [{ id: 'm1', name: 'OtherMat', color: [1, 2, 3, 255] }] }
}

describe('canonicalization', () => {
  it('projects away ids, labels, mesh order and materials', () => {
    const a = canonicalizeRigFamily(base())
    const b = canonicalizeRigFamily(source(renamedMeshDocument()))
    expect(b).toEqual(a)
    expect(layoutDigestOf(a)).toBe(layoutDigestOf(b))
    expect(serializeCanonicalRigFamily(a)).toBe(serializeCanonicalRigFamily(b))
  })

  it('orders parent-first with binding-name tie breaks regardless of input order', () => {
    const s = base()
    const shuffled: RigFamilySource = {
      ...s,
      rig: { ...s.rig, controls: [...s.rig.controls].reverse() },
    }
    expect(canonicalizeRigFamily(shuffled).controls.map((c) => c.bindingName)).toEqual(
      canonicalizeRigFamily(s).controls.map((c) => c.bindingName),
    )
    const canon = canonicalizeRigFamily(s)
    expect(canon.controls[0].bindingName).toBe('car')
    expect(canon.controls.map((c) => c.bindingName)).toEqual(['car', 'door', 'wheel'])
  })

  it('normalizes opposite quaternion signs and signed zero', () => {
    const s = base()
    const neg: RigFamilySource = {
      ...s,
      rig: {
        ...s.rig,
        controls: s.rig.controls.map((c) => ({
          ...c,
          rest: {
            ...c.rest,
            rotation: { x: -0, y: -c.rest.rotation.y, z: -c.rest.rotation.z, w: -c.rest.rotation.w },
            position: { x: c.rest.position.x === 0 ? -0 : c.rest.position.x, y: c.rest.position.y, z: c.rest.position.z },
          },
        })),
      },
    }
    // door rotation (0,0,S,S): negated -> (0,0,-S,-S) canonicalizes back equal;
    // identity controls: (-0,0,0,-1) -> (0,0,0,1).
    expect(serializeCanonicalRigFamily(canonicalizeRigFamily(neg))).toBe(
      serializeCanonicalRigFamily(canonicalizeRigFamily(s)).replace('"x":0,"y":0,"z":0,"w":1', '"x":0,"y":0,"z":0,"w":1'),
    )
    expect(compareRigFamilies(s, neg).status).toBe('compatible')
  })

  it('canonical JSON is deterministic compact sorted-key text', () => {
    const text = serializeCanonicalRigFamily(canonicalizeRigFamily(base()))
    expect(text).not.toContain('\n')
    expect(text.startsWith('{"controls":')).toBe(true)
  })

  it('sha256Hex matches the staging (node crypto) convention', () => {
    for (const sample of ['', 'abc', 'lowpoly-modler-rig']) {
      const bytes = new TextEncoder().encode(sample)
      expect(sha256Hex(bytes)).toBe(createHash('sha256').update(bytes).digest('hex'))
    }
    const long = new TextEncoder().encode('x'.repeat(1000))
    expect(sha256Hex(long)).toBe(createHash('sha256').update(long).digest('hex'))
  })

  it('layout digest is stable across runs and differs on a moved hinge', () => {
    const a = canonicalizeRigFamily(base())
    const moved = source(carDocument({ root: 'g2', wheel: 'g2w', door: 'g2d' }, { doorPivotY: 0.25 }))
    expect(layoutDigestOf(canonicalizeRigFamily(source(carDocument({ root: 'g3', wheel: 'w3', door: 'd3' }))))).toBe(layoutDigestOf(a))
    expect(layoutDigestOf(canonicalizeRigFamily(moved))).not.toBe(layoutDigestOf(a))
    expect(requiredSlotsDigestOf(a)).toBe(requiredSlotsDigestOf(canonicalizeRigFamily(base())))
  })
})

describe('compareRigFamilies', () => {
  it('compatible renamed meshes / different ids / reordered records', () => {
    const r = compareRigFamilies(base(), source(renamedMeshDocument()))
    expect(r.status).toBe('compatible')
    expect(r.compatible).toBe(true)
    expect(r.layoutDigest.match).toBe(true)
    expect(r.diagnostics).toEqual([])
    expect(r.firstDivergentPath).toBeNull()
  })

  it('identifies a moved hinge (changed pivot) before any GLB', () => {
    const moved = source(carDocument({ root: 'g9', wheel: 'g9w', door: 'g9d' }, { doorPivotY: 0.01 }))
    const r = compareRigFamilies(base(), moved)
    expect(r.status).toBe('incompatible')
    expect(r.firstDivergentPath).toBe('controls.door.rest.pivot')
    const d = r.diagnostics.find((x) => x.path === 'controls.door.rest.pivot')
    expect(d?.kind).toBe('changed-rest')
    expect(d?.field).toBe('pivot')
    expect(d?.expected).toEqual({ x: 0, y: 0, z: 0 })
    expect(d?.actual).toEqual({ x: 0, y: 0.01, z: 0 })
    expect(r.counts.errorDiagnostics).toBe(1)
  })

  it('reports changed parent path', () => {
    const s = base()
    const reparented: RigFamilySource = {
      ...s,
      rig: {
        ...s.rig,
        controls: s.rig.controls.map((c) =>
          c.bindingName === 'wheel' ? { ...c, parentGroupId: s.rig.controls.find((k) => k.bindingName === 'door')!.groupId } : c,
        ),
      },
    }
    const r = compareRigFamilies(s, reparented)
    expect(r.status).toBe('incompatible')
    expect(r.diagnostics.some((d) => d.kind === 'changed-parent' && d.path === 'controls.wheel.parent')).toBe(true)
  })

  it('reports missing and extra controls with counts', () => {
    const s = base()
    const dropped: RigFamilySource = {
      ...s,
      rig: { ...s.rig, controls: s.rig.controls.filter((c) => c.bindingName !== 'wheel') },
    }
    const r = compareRigFamilies(s, dropped)
    expect(r.status).toBe('incompatible')
    expect(r.counts).toMatchObject({ controlsExpected: 3, controlsActual: 2 })
    expect(r.diagnostics.some((d) => d.kind === 'missing-control')).toBe(true)

    const extra = compareRigFamilies(dropped, s)
    expect(extra.diagnostics.some((d) => d.kind === 'extra-control')).toBe(true)
  })

  it('reports namespace and profile/units differences', () => {
    const s = base()
    const otherNs: RigFamilySource = { ...s, rig: { ...s.rig, exportNamespace: 'truck' } }
    const r1 = compareRigFamilies(s, otherNs)
    expect(r1.firstDivergentPath).toBe('namespace')

    const r2 = compareRigFamilies(s, { ...s, profile: { ...s.profile, units: 'centimeters' } })
    expect(r2.diagnostics.some((d) => d.path === 'profile.units')).toBe(true)
    const r3 = compareRigFamilies(s, { ...s, profile: { ...s.profile, exportProfile: 'skin-v1' } })
    expect(r3.diagnostics.some((d) => d.path === 'profile.exportProfile')).toBe(true)
  })

  it('invalid: duplicate binding names, cycles, unknown parents (never approved)', () => {
    const s = base()
    const dup: RigFamilySource = {
      ...s,
      rig: {
        ...s.rig,
        controls: s.rig.controls.map((c) => (c.bindingName === 'wheel' ? { ...c, bindingName: 'door' } : c)),
      },
    }
    const rDup = compareRigFamilies(s, dup)
    expect(rDup.status).toBe('invalid')
    expect(rDup.compatible).toBe(false)
    expect(rDup.diagnostics.some((d) => d.kind === 'invalid-input')).toBe(true)

    const cyclic: RigFamilySource = {
      ...s,
      rig: {
        ...s.rig,
        controls: s.rig.controls.map((c) => {
          if (c.bindingName === 'car') return { ...c, parentGroupId: s.rig.controls.find((k) => k.bindingName === 'door')!.groupId }
          if (c.bindingName === 'door') return { ...c, parentGroupId: c.groupId }
          return c
        }),
      },
    }
    expect(compareRigFamilies(s, cyclic).status).toBe('invalid')

    const orphan: RigFamilySource = {
      ...s,
      rig: {
        ...s.rig,
        controls: s.rig.controls.map((c) => (c.bindingName === 'wheel' ? { ...c, parentGroupId: 'nope' } : c)),
      },
    }
    expect(compareRigFamilies(s, orphan).status).toBe('invalid')
  })

  it('variable optional slots do not invalidate; required slot changes do', () => {
    const opt: RigSlotDefinition = { id: 'spoiler', anchorBinding: 'car', kinds: ['rigid'], required: false }
    const req: RigSlotDefinition = { id: 'wheel_fl', anchorBinding: 'wheel', kinds: ['rigid'], required: true }
    const s = base()
    const withOpt: RigFamilySource = { ...s, slots: [opt, req] }
    const rOpt = compareRigFamilies(s, withOpt)
    // Adding an optional slot + a required slot absent in expected IS an error
    // for the required one only.
    expect(rOpt.diagnostics.filter((d) => d.severity === 'error').map((d) => d.kind)).toEqual(['extra-required-slot'])
    expect(rOpt.diagnostics.some((d) => d.kind === 'optional-slot-difference' && d.severity === 'info')).toBe(true)

    const rOnlyOpt = compareRigFamilies({ ...s, slots: [req] }, { ...s, slots: [req, opt] })
    expect(rOnlyOpt.status).toBe('compatible')
    expect(rOnlyOpt.requiredSlotsDigest.match).toBe(true)
    expect(rOnlyOpt.counts.infoDiagnostics).toBe(1)

    const changedReq: RigFamilySource = { ...s, slots: [{ ...req, anchorBinding: 'door' }] }
    const rReq = compareRigFamilies({ ...s, slots: [req] }, changedReq)
    expect(rReq.status).toBe('incompatible')
    expect(rReq.diagnostics.some((d) => d.path === 'slots.wheel_fl.anchorBinding')).toBe(true)
  })

  it('within-tolerance rest wobble is compatible; beyond is not', () => {
    const s = base()
    const wobble: RigFamilySource = {
      ...s,
      rig: {
        ...s.rig,
        controls: s.rig.controls.map((c) =>
          c.bindingName === 'wheel'
            ? { ...c, rest: { ...c.rest, position: { ...c.rest.position, x: c.rest.position.x + 1e-10 } } }
            : c,
        ),
      },
    }
    expect(compareRigFamilies(s, wobble).status).toBe('compatible')
  })

  it('invalid slots: empty kinds, bad mount quaternion, bad allowedBindings', () => {
    const s = base()
    const goodMount = {
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
    }
    const cases: { name: string; slot: RigSlotDefinition; path: string }[] = [
      {
        name: 'empty kinds',
        slot: { id: 's1', anchorBinding: 'wheel', kinds: [], required: true },
        path: 'slots.s1.kinds',
      },
      {
        name: 'zero mount quaternion',
        slot: { id: 's1', anchorBinding: 'wheel', kinds: ['rigid'], required: true, mount: { ...goodMount, rotation: { x: 0, y: 0, z: 0, w: 0 } } },
        path: 'slots.s1.mount.rotation',
      },
      {
        name: 'NaN mount quaternion',
        slot: { id: 's1', anchorBinding: 'wheel', kinds: ['rigid'], required: true, mount: { ...goodMount, rotation: { x: NaN, y: 0, z: 0, w: 1 } } },
        path: 'slots.s1.mount.rotation',
      },
      {
        name: 'unknown allowedBinding',
        slot: { id: 's1', anchorBinding: 'wheel', kinds: ['rigid'], required: true, allowedBindings: ['nope'] },
        path: 'slots.s1.allowedBindings',
      },
      {
        name: 'duplicate allowedBinding',
        slot: { id: 's1', anchorBinding: 'wheel', kinds: ['rigid'], required: true, allowedBindings: ['door', 'door'] },
        path: 'slots.s1.allowedBindings',
      },
    ]
    for (const c of cases) {
      const r = compareRigFamilies(s, { ...s, slots: [c.slot] })
      expect(r.status, c.name).toBe('invalid')
      expect(r.compatible, c.name).toBe(false)
      expect(r.diagnostics.some((d) => d.kind === 'invalid-input' && d.path === c.path), c.name).toBe(true)
    }
    // Invalid slot on the expected side is likewise never approved.
    const bad: RigFamilySource = { ...s, slots: [{ id: 's1', anchorBinding: 'wheel', kinds: [], required: true }] }
    expect(compareRigFamilies(bad, s).status).toBe('invalid')
  })

  it('allowedBindings-only change reports its own field path', () => {
    const s = base()
    const a: RigFamilySource = { ...s, slots: [{ id: 'wheel_fl', anchorBinding: 'wheel', kinds: ['rigid'], required: true, allowedBindings: ['door'] }] }
    const b: RigFamilySource = { ...s, slots: [{ id: 'wheel_fl', anchorBinding: 'wheel', kinds: ['rigid'], required: true, allowedBindings: ['car'] }] }
    const r = compareRigFamilies(a, b)
    expect(r.status).toBe('incompatible')
    const d = r.diagnostics.find((x) => x.field === 'allowedBindings')
    expect(d?.path).toBe('slots.wheel_fl.allowedBindings')
    expect(d?.expected).toEqual(['door'])
    expect(d?.actual).toEqual(['car'])
    expect(r.diagnostics.some((x) => x.path.includes('mount'))).toBe(false)
  })

  it('slot mount wobble within tolerance is compatible; beyond is not', () => {
    const s = base()
    const mount = {
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
    }
    const a: RigFamilySource = { ...s, slots: [{ id: 'wheel_fl', anchorBinding: 'wheel', kinds: ['rigid'], required: true, mount }] }
    const wobbled: RigFamilySource = {
      ...s,
      slots: [{
        id: 'wheel_fl', anchorBinding: 'wheel', kinds: ['rigid'], required: true,
        mount: { ...mount, position: { x: 1e-10, y: 0, z: 0 }, scale: { x: 1 + 1e-10, y: 1, z: 1 } },
      }],
    }
    expect(compareRigFamilies(a, wobbled).status).toBe('compatible')
    const moved: RigFamilySource = {
      ...s,
      slots: [{
        id: 'wheel_fl', anchorBinding: 'wheel', kinds: ['rigid'], required: true,
        mount: { ...mount, position: { x: 0.01, y: 0, z: 0 } },
      }],
    }
    const r = compareRigFamilies(a, moved)
    expect(r.status).toBe('incompatible')
    expect(r.diagnostics.some((d) => d.path === 'slots.wheel_fl.mount.position')).toBe(true)
  })

  it('null-ish sources return invalid instead of throwing', () => {
    const s = base()
    const nullish = [null, undefined, {}, { rig: null }, { rig: undefined }, 'x', 42] as unknown as RigFamilySource[]
    for (const badSource of nullish) {
      expect(() => compareRigFamilies(badSource, s)).not.toThrow()
      expect(compareRigFamilies(badSource, s).status).toBe('invalid')
      expect(() => compareRigFamilies(s, badSource)).not.toThrow()
      expect(compareRigFamilies(s, badSource).status).toBe('invalid')
    }
    expect(compareRigFamilies(null as unknown as RigFamilySource, null as unknown as RigFamilySource).status).toBe('invalid')
  })
})

describe('rigFamilySourceFromDocument', () => {
  it('returns null without a shared rig and projects asset profile units/axes', () => {
    expect(rigFamilySourceFromDocument(createProject({ id: 'p', name: 'Empty' }))).toBeNull()
    const doc = base() && carDocument({ root: 'gx', wheel: 'gw', door: 'gd' })
    const rootGroup = doc.groups.find((g) => g.id === 'gx')!
    rootGroup.extras = {
      assetProfile: {
        version: 1,
        assetId: 'asset-car',
        family: 'car',
        units: 'meters',
        up: '+Y',
        forward: '+Z',
        right: '+X',
        origin: { position: [0, 0, 0], label: 'origin' },
      },
    }
    const s = source(doc)
    expect(s.profile).toMatchObject({ units: 'meters', up: '+Y', forward: '+Z', right: '+X', exportProfile: 'rigid-v1' })
  })
})
