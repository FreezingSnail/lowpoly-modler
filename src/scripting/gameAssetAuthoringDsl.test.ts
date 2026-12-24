import { describe, expect, it } from 'vitest'
import { armDocument, armRows, boundArmDocument } from '../editor/partSkin.fixture'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createGroup, createPart, createProject, type ProjectDocument } from '../editor/document'
import { captureSharedRig, cloneSharedRig, type SharedRigSlot } from '../editor/sharedRig'
import { skinFamilyRefForRig, skinRecordFor } from '../editor/partSkin'
import { createLiveEditorApi } from './liveEditorApi'
import { validateEditBatch } from './editDsl'

const QI = { x: 0, y: 0, z: 0, w: 1 }
const IDENTITY_MOUNT = { position: { x: 0, y: 0, z: 0 }, rotation: QI, scale: { x: 1, y: 1, z: 1 } }

function apiFor(doc: ProjectDocument) {
  const session = new EditorSession(doc)
  const api = createLiveEditorApi({ session, getPartViewState: () => createPartViewState({}) })
  return { session, api }
}

function lockedApiFor(doc: ProjectDocument, lockedPartIds: string[]) {
  const session = new EditorSession(doc)
  const api = createLiveEditorApi({ session, getPartViewState: () => createPartViewState({ lockedPartIds }) })
  return { session, api }
}

function firstCode(result: ReturnType<typeof exec>): string {
  expect(result.ok).toBe(false)
  return result.ok ? '' : result.issues[0].code
}
const exec = (api: ReturnType<typeof apiFor>['api'], session: EditorSession, commands: unknown[]) =>
  api.execute({ dslVersion: 1, baseRevision: session.revision, commands })

describe('A3 DSL authoring commands end-to-end through liveEditorApi', () => {
  it('set-skin-weights rigid/two-joint/envelope each commit exactly one revision', () => {
    const { api, session } = apiFor(boundArmDocument())
    const rigid = exec(api, session, [{
      type: 'set-skin-weights', partId: 'part-arm', operationId: 'op-rigid',
      mode: 'rigid', bindingName: 'elbow', vertexIds: ['v-base'],
    }])
    expect(rigid.ok, JSON.stringify(rigid.ok ? null : rigid.issues)).toBe(true)
    expect(session.revision).toBe(1)
    expect(skinRecordFor(session.document, 'part-arm')!.rows.find((r) => r.vertexId === 'v-base')!.influences)
      .toEqual([{ joint: 'elbow', weight: 1 }])
    // Duplicate/stale replay of the same batch shape rejects without a second commit.
    const replay = api.execute({ dslVersion: 1, baseRevision: 0, commands: [{ type: 'set-skin-weights', partId: 'part-arm', operationId: 'op-rigid', mode: 'rigid', bindingName: 'elbow', vertexIds: ['v-base'] }] })
    expect(replay.ok).toBe(false)
    expect(session.revision).toBe(1)

    const blend = exec(api, session, [{
      type: 'set-skin-weights', partId: 'part-arm', operationId: 'op-blend',
      mode: 'two-joint', bindingA: 'shoulder', bindingB: 'elbow', weightA: 0.25, vertexIds: ['v-base'],
    }])
    expect(blend.ok, JSON.stringify(blend.ok ? null : blend.issues)).toBe(true)
    expect(session.revision).toBe(2)

    const envelope = exec(api, session, [{
      type: 'set-skin-weights', partId: 'part-arm', operationId: 'op-envelope',
      mode: 'envelope', radius: 10, vertexIds: ['v-base'],
    }])
    expect(envelope.ok, JSON.stringify(envelope.ok ? null : envelope.issues)).toBe(true)
    expect(session.revision).toBe(3)
  })

  it('transfer-weights binds a fitted copy from the skinned source in one revision', () => {
    const base = boundArmDocument()
    const arm = base.parts.find((p) => p.id === 'part-arm')!
    const copy = createPart({
      id: 'part-arm-copy', name: 'Copy', parentGroupId: null,
      mesh: {
        vertices: arm.mesh.vertices.map((v) => ({ id: `c-${v.id}`, position: { ...v.position } })),
        faces: arm.mesh.faces.map((f) => ({ ...f, id: `c-${f.id}`, vertexIds: f.vertexIds.map((id) => `c-${id}`) })),
      },
    })
    const doc: ProjectDocument = { ...base, parts: [...base.parts, copy] }
    const { api, session } = apiFor(doc)
    const result = exec(api, session, [{
      type: 'transfer-weights', sourcePartId: 'part-arm', targetPartId: 'part-arm-copy',
      maxDistance: 1, minNormalDot: -1,
    }])
    expect(result.ok, JSON.stringify(result.ok ? null : result.issues)).toBe(true)
    expect(session.revision).toBe(1)
    const rows = skinRecordFor(session.document, 'part-arm-copy')!.rows
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every((r) => r.influences.every((i) => ['shoulder', 'elbow'].includes(i.joint)))).toBe(true)
  })

  it('preflight accepts bind-skin without mutating, and rejects it opaquely when unknown', () => {
    const { api, session } = apiFor(armDocument())
    const result = api.inspectDetails({
      kind: 'edit-batch-preflight', baseRevision: session.revision,
      commands: [{ type: 'bind-skin', partId: 'part-arm', rows: armRows }],
    }) as unknown as { ok: boolean; complete?: boolean; commandCount?: number }
    expect(result.ok).toBe(true)
    expect(session.revision).toBe(0)
    // Shape validation is shared: unknown command on an old host rejects.
    const issues = validateEditBatch({
      dslVersion: 1, baseRevision: 0,
      commands: [{ type: 'bind-skin', partId: 'part-arm', rows: [{ vertexId: 'v-base', influences: [{ bindingName: 'elbow', weight: 1 }] }] }],
    })
    expect(issues).toEqual([])
    const oldHost = validateEditBatch({
      dslVersion: 1, baseRevision: 0,
      commands: [{ type: 'author-skin-v9', partId: 'part-arm' }],
    })
    expect(oldHost[0]?.code).toBe('unknown-command')
  })

  it('locked targets reject part-locked on every skin command, without committing', () => {
    const lockedBind = lockedApiFor(armDocument(), ['part-arm'])
    const bind = exec(lockedBind.api, lockedBind.session, [{
      type: 'bind-skin', partId: 'part-arm', rows: armRows,
    }])
    expect(firstCode(bind)).toBe('part-locked')
    expect(lockedBind.session.revision).toBe(0)

    const lockedWeights = lockedApiFor(boundArmDocument(), ['part-arm'])
    const weights = exec(lockedWeights.api, lockedWeights.session, [{
      type: 'set-skin-weights', partId: 'part-arm', operationId: 'op-locked',
      mode: 'rigid', bindingName: 'elbow', vertexIds: ['v-base'],
    }])
    expect(firstCode(weights)).toBe('part-locked')
    expect(lockedWeights.session.revision).toBe(0)

    // Lock guard precedes the recipe check, so even a recipe-less part
    // reports its lock rather than invalid-procedural-chain.
    const lockedChain = lockedApiFor(boundArmDocument(), ['part-arm'])
    const chain = exec(lockedChain.api, lockedChain.session, [{
      type: 'bind-procedural-chain', partId: 'part-arm',
    }])
    expect(firstCode(chain)).toBe('part-locked')
    expect(lockedChain.session.revision).toBe(0)
  })

  it('transfer-weights locks only the rewritten target; a locked source still reads', () => {
    const base = boundArmDocument()
    const arm = base.parts.find((p) => p.id === 'part-arm')!
    const copy = createPart({
      id: 'part-arm-copy', name: 'Copy', parentGroupId: null,
      mesh: {
        vertices: arm.mesh.vertices.map((v) => ({ id: `c-${v.id}`, position: { ...v.position } })),
        faces: arm.mesh.faces.map((f) => ({ ...f, id: `c-${f.id}`, vertexIds: f.vertexIds.map((id) => `c-${id}`) })),
      },
    })
    const doc: ProjectDocument = { ...base, parts: [...base.parts, copy] }
    const cmd = {
      type: 'transfer-weights', sourcePartId: 'part-arm', targetPartId: 'part-arm-copy',
      maxDistance: 1, minNormalDot: -1,
    }
    const lockedTarget = lockedApiFor(doc, ['part-arm-copy'])
    const blocked = exec(lockedTarget.api, lockedTarget.session, [cmd])
    expect(firstCode(blocked)).toBe('part-locked')
    expect(lockedTarget.session.revision).toBe(0)

    const lockedSource = lockedApiFor(doc, ['part-arm'])
    const allowed = exec(lockedSource.api, lockedSource.session, [cmd])
    expect(allowed.ok, JSON.stringify(allowed.ok ? null : allowed.issues)).toBe(true)
    expect(lockedSource.session.revision).toBe(1)
  })

  it('unknown ids emit their exact published codes per command', () => {
    const { api, session } = apiFor(boundArmDocument())
    expect(firstCode(exec(api, session, [{
      type: 'set-skin-weights', partId: 'nope', operationId: 'op-x',
      mode: 'rigid', bindingName: 'elbow',
    }]))).toBe('unknown-part')
    expect(firstCode(exec(api, session, [{
      type: 'bind-procedural-chain', partId: 'nope',
    }]))).toBe('unknown-part')
    const badSource = exec(api, session, [{
      type: 'transfer-weights', sourcePartId: 'nope', targetPartId: 'part-arm',
      maxDistance: 1, minNormalDot: -1,
    }])
    expect(firstCode(badSource)).toBe('unknown-part')
    if (!badSource.ok) expect(badSource.issues[0].field).toBe('sourcePartId')
    const badTarget = exec(api, session, [{
      type: 'transfer-weights', sourcePartId: 'part-arm', targetPartId: 'nope',
      maxDistance: 1, minNormalDot: -1,
    }])
    expect(firstCode(badTarget)).toBe('unknown-part')
    if (!badTarget.ok) expect(badTarget.issues[0].field).toBe('targetPartId')
    expect(session.revision).toBe(0)
  })

  it('rejects invalid ids, path-shaped fields and stale revisions without committing', () => {
    const { api, session } = apiFor(boundArmDocument())
    const badPart = exec(api, session, [{
      type: 'bind-skin', partId: 'nope', rows: [{ vertexId: 'v-base', influences: [{ bindingName: 'elbow', weight: 1 }] }],
    }])
    expect(badPart.ok).toBe(false)
    expect(session.revision).toBe(0)
    const withPath = api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [{ type: 'bind-skin', partId: 'part-arm', sourcePath: '/tmp/x.glb', rows: [{ vertexId: 'v-base', influences: [{ bindingName: 'elbow', weight: 1 }] }] }],
    })
    expect(withPath.ok).toBe(false)
    if (!withPath.ok) expect(withPath.issues[0].code).toBe('unknown-field')
    expect(session.revision).toBe(0)
    const stale = api.execute({
      dslVersion: 1, baseRevision: 99,
      commands: [{ type: 'set-skin-weights', partId: 'part-arm', operationId: 'op-x', mode: 'rigid', bindingName: 'elbow' }],
    })
    expect(stale.ok).toBe(false)
    expect(session.revision).toBe(0)
  })
})

// ── M1 same-document weighted module exchange fixture ──
function triMesh(partId: string) {
  return {
    vertices: [
      { id: `${partId}-v0`, position: { x: 0, y: 0, z: 0 } },
      { id: `${partId}-v1`, position: { x: 0.3, y: 1.2, z: 0 } },
      { id: `${partId}-v2`, position: { x: 0, y: 2, z: 0 } },
    ],
    faces: [{
      id: `${partId}-f0`, vertexIds: [`${partId}-v0`, `${partId}-v1`, `${partId}-v2`],
      baseColor: [255, 255, 255, 255], textureId: null, slot: null, uvs: null,
    } as never],
  }
}

function moduleDoc(): ProjectDocument {
  const body = createGroup({ id: 'g-body', name: 'Body' })
  const shoulder = createGroup({ id: 'g-shoulder-l', name: 'Shoulder L', parentGroupId: 'g-body' })
  const elbow = createGroup({ id: 'g-elbow-l', name: 'Elbow L', parentGroupId: 'g-shoulder-l' })
  elbow.position = { x: 0, y: 1, z: 0 }; elbow.pivot = { x: 0, y: 0.5, z: 0 }
  const doc0 = createProject({ id: 'host-mod', name: 'HostMod', groups: [body, shoulder, elbow], parts: [] })
  const captured = captureSharedRig(doc0, 'g-body', 'arm')
  const def = cloneSharedRig(captured.sharedRig!)
  def.profile = 'skin-v1'
  def.family = { namespace: 'arm', revision: 1, profile: 'skin-v1' }
  const bindingByGroup = new Map(def.controls.map((c) => [c.groupId, c.bindingName] as const))
  def.skeletal = {
    rootBinding: 'body',
    joints: def.controls.map((c) => ({
      bindingName: c.bindingName,
      parentBinding: c.parentGroupId === null ? null : bindingByGroup.get(c.parentGroupId)!,
      endLocal: { x: 0, y: 1, z: 0 },
    })),
  }
  def.family.layoutDigest = skinFamilyRefForRig(def)!.layoutDigest
  const slotL: SharedRigSlot = { id: 'sleeve-l', anchorBinding: 'shoulder_l', kinds: ['skin'], required: true, mountInJoint: IDENTITY_MOUNT, allowedBindings: ['shoulder_l', 'elbow_l'] }
  def.slots = [slotL]
  // Occupant + donor roots in the same document.
  const occ = createGroup({
    id: 'g-occ-sleeve', name: 'OldSleeve', parentGroupId: 'g-shoulder-l',
    extras: { rigSlotOccupancy: { slotId: 'sleeve-l', componentId: 'old-sleeve', sourceId: 'old-src' } },
  })
  const donor = createGroup({ id: 'g-sleeve-src', name: 'SleeveSrc' })
  const oldPart = createPart({ id: 'p-occ-sleeve', name: 'Old', parentGroupId: 'g-occ-sleeve', mesh: triMesh('p-occ-sleeve') })
  const donorPart = createPart({ id: 'p-sleeve', name: 'Sleeve', parentGroupId: 'g-sleeve-src', mesh: triMesh('p-sleeve') })
  return {
    ...doc0, sharedRig: def,
    groups: [...doc0.groups, occ, donor],
    parts: [oldPart, donorPart],
  }
}

describe('A3 weighted module exchange (M1) through the DSL', () => {
  it('binds donor via bind-skin then exchanges it into the slot, one revision each', () => {
    const { api, session } = apiFor(moduleDoc())
    const donorRows = ['p-sleeve-v0', 'p-sleeve-v1', 'p-sleeve-v2'].map((vertexId, i) => ({
      vertexId,
      influences: i === 0 ? [{ bindingName: 'shoulder_l', weight: 1 }]
        : i === 1 ? [{ bindingName: 'elbow_l', weight: 1 }]
        : [{ bindingName: 'shoulder_l', weight: 0.5 }, { bindingName: 'elbow_l', weight: 0.5 }],
    }))
    const bound = exec(api, session, [{ type: 'bind-skin', partId: 'p-sleeve', rows: donorRows }])
    expect(bound.ok, JSON.stringify(bound.ok ? null : bound.issues)).toBe(true)
    expect(session.revision).toBe(1)

    const exchanged = exec(api, session, [{
      type: 'exchange-weighted-module', slotId: 'sleeve-l', sourceRootId: 'g-sleeve-src',
      componentId: 'sleeve-v2',
    }])
    expect(exchanged.ok, JSON.stringify(exchanged.ok ? null : exchanged.issues)).toBe(true)
    expect(session.revision).toBe(2)
    // Occupant replaced; an installed skinned part carries the donor rows.
    expect(session.document.parts.some((p) => p.id === 'p-occ-sleeve')).toBe(false)
    const installed = (session.document.skins ?? []).filter((s) => s.partId !== 'p-sleeve')
    expect(installed.length).toBeGreaterThan(0)
    expect(installed[0].rows).toHaveLength(3)
  })

  it('exchange/replace emit unknown-group, stale-source and part-locked exactly', () => {
    const unknownRoot = apiFor(moduleDoc())
    const missing = exec(unknownRoot.api, unknownRoot.session, [{
      type: 'exchange-weighted-module', slotId: 'sleeve-l', sourceRootId: 'g-nope',
    }])
    expect(firstCode(missing)).toBe('unknown-group')
    if (!missing.ok) expect(missing.issues[0].field).toBe('sourceRootId')
    const missingReplace = exec(unknownRoot.api, unknownRoot.session, [{
      type: 'replace-component', slotId: 'sleeve-l', sourceRootId: 'g-nope',
    }])
    expect(firstCode(missingReplace)).toBe('unknown-group')

    const stale = exec(unknownRoot.api, unknownRoot.session, [{
      type: 'exchange-weighted-module', slotId: 'sleeve-l', sourceRootId: 'g-sleeve-src',
      sourceRevision: 1, expectedSourceRevision: 2,
    }])
    expect(firstCode(stale)).toBe('stale-source')
    const staleReplace = exec(unknownRoot.api, unknownRoot.session, [{
      type: 'replace-component', slotId: 'sleeve-l', sourceRootId: 'g-sleeve-src',
      sourceRevision: 1, expectedSourceRevision: 2,
    }])
    expect(firstCode(staleReplace)).toBe('stale-source')
    expect(unknownRoot.session.revision).toBe(0)

    const lockedDonor = lockedApiFor(moduleDoc(), ['p-sleeve'])
    const lockedExchange = exec(lockedDonor.api, lockedDonor.session, [{
      type: 'exchange-weighted-module', slotId: 'sleeve-l', sourceRootId: 'g-sleeve-src',
      componentId: 'sleeve-v2',
    }])
    expect(firstCode(lockedExchange)).toBe('part-locked')
    const lockedReplace = exec(lockedDonor.api, lockedDonor.session, [{
      type: 'replace-component', slotId: 'sleeve-l', sourceRootId: 'g-sleeve-src',
    }])
    expect(firstCode(lockedReplace)).toBe('part-locked')
    expect(lockedDonor.session.revision).toBe(0)
  })
})
