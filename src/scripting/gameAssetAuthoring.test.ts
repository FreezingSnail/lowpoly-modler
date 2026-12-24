import { describe, expect, it } from 'vitest'
import { armDocument, armRows, boundArmDocument } from '../editor/partSkin.fixture'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import {
  createGroup, createPart, createProject, type ProjectDocument,
} from '../editor/document'
import { applySkinBindPlan, planSkinBind, skinBindEdit, skinRecordFor } from '../editor/partSkin'
import {
  PROCEDURAL_FISH_INPUT, buildProceduralChainFixture,
} from '../editor/proceduralChainBinding'
import { captureSharedRig, cloneSharedRig } from '../editor/sharedRig'
import { RIG_SLOT_OCCUPANCY_KEY } from '../editor/componentReplacement'
import { createBoxMesh } from '../editor/primitives'
import { createLiveEditorApi } from './liveEditorApi'
import { validateInspectionQuery, type SkinAuthoringInspectionResult } from './editDsl'
import {
  GAME_ASSET_AUTHORING_MAX_PAGE_ROWS, GameAssetAuthoringError,
  discoverGameAssetOperations, summarizeSkinAuthoring,
} from './gameAssetAuthoring'
import recipeExamples from '../../src-tauri/crates/modler-mcp/fixtures/query-recipe-examples.json'

const QI = { x: 0, y: 0, z: 0, w: 1 }

function apiFor(doc: ProjectDocument) {
  const session = new EditorSession(doc)
  const api = createLiveEditorApi({ session, getPartViewState: () => createPartViewState({}) })
  return { session, api }
}

const skinQuery = (api: ReturnType<typeof apiFor>['api'], q: object) =>
  api.inspectDetails({ kind: 'skin-authoring', ...q }) as SkinAuthoringInspectionResult

describe('A3 operation discovery and profiles', () => {
  it('full profile on a bound arm exposes bind/transfer/swap/coverage operations', () => {
    const ops = discoverGameAssetOperations(boundArmDocument(), 'full')
    const byId = new Map(ops.map((o) => [o.id, o]))
    expect(ops).toHaveLength(12)
    for (const id of ['rig-adopt', 'scoped-weights', 'envelope-bind', 'chain-bind',
      'weight-transfer', 'weighted-swap', 'clip-sample', 'coverage', 'delivery-check'] as const) {
      expect(byId.get(id)?.available, id).toBe(true)
      expect(byId.get(id)?.unavailableReason).toBeNull()
    }
    // No catalog row carries a filesystem destination.
    expect(JSON.stringify(ops)).not.toMatch(/path|uri|file/i)
  })

  it('shared query-recipe fixture carries the real 12-operation catalog verbatim', () => {
    const fixture = (
      recipeExamples as unknown as {
        examples: Record<string, { result: { operations?: unknown } }>
      }
    ).examples['skin-authoring']
    const real = discoverGameAssetOperations(boundArmDocument(), 'full')
    expect(real).toHaveLength(12)
    expect(fixture.result.operations).toEqual(real)
  })

  it('limited profile keeps diagnostics/clip/coverage but refuses mutations by name', () => {
    const ops = discoverGameAssetOperations(boundArmDocument(), 'limited')
    const byId = new Map(ops.map((o) => [o.id, o]))
    expect(byId.get('clip-sample')?.available).toBe(true)
    expect(byId.get('coverage')?.available).toBe(true)
    expect(byId.get('delivery-check')?.available).toBe(true)
    for (const id of ['rig-create', 'scoped-weights', 'chain-bind', 'weight-transfer', 'rigid-swap', 'weighted-swap'] as const) {
      expect(byId.get(id)?.available, id).toBe(false)
      expect(byId.get(id)?.unavailableReason).toMatch(/limited profile/)
    }
  })

  it('legacy (old host/generation) profile exposes discovery and clip sample only', () => {
    const ops = discoverGameAssetOperations(boundArmDocument(), 'legacy')
    expect(ops.filter((o) => o.available).map((o) => o.id)).toEqual(['clip-sample'])
    expect(ops.find((o) => o.id === 'chain-bind')?.unavailableReason).toMatch(/legacy|host generation/)
  })

  it('validator accepts the three profiles and rejects picker/path fields and bad shapes', () => {
    for (const profile of ['full', 'limited', 'legacy']) {
      expect(validateInspectionQuery({ kind: 'skin-authoring', profile })).toEqual([])
    }
    expect(validateInspectionQuery({ kind: 'skin-authoring', path: '/tmp/x' }).length).toBeGreaterThan(0)
    expect(validateInspectionQuery({ kind: 'skin-authoring', sourcePath: 'x.glb' }).length).toBeGreaterThan(0)
    expect(validateInspectionQuery({ kind: 'skin-authoring', partId: 'a', groupId: 'g' }).length).toBeGreaterThan(0)
    expect(validateInspectionQuery({ kind: 'skin-authoring', frame: 1 }).length).toBeGreaterThan(0)
    expect(validateInspectionQuery({ kind: 'skin-authoring', profile: 'root' }).length).toBeGreaterThan(0)
    expect(validateInspectionQuery({ kind: 'skin-authoring', partId: '  ' }).length).toBeGreaterThan(0)
  })
})

describe('A3 bounded paged summaries', () => {
  function manyPartsDoc(count: number): ProjectDocument {
    const parts = Array.from({ length: count }, (_, i) => createPart({
      id: `part-${i}`, name: `P${i}`, parentGroupId: null,
      mesh: {
        vertices: [{ id: `v-${i}`, position: { x: i, y: 0, z: 0 } }],
        faces: [{ id: `f-${i}`, vertexIds: [`v-${i}`], baseColor: [1, 2, 3, 255], textureId: null, slot: null, uvs: null }] as never,
      },
    }))
    return createProject({ id: 'many', name: 'Many', parts: parts as never })
  }

  it('pages at the 64-row host cap with a revision-pinned cursor, no vertex rows', () => {
    const doc = manyPartsDoc(150)
    const first = summarizeSkinAuthoring(doc, 0)
    expect(first.items).toHaveLength(GAME_ASSET_AUTHORING_MAX_PAGE_ROWS)
    expect(first.nextCursor).toEqual({ revision: 0, offset: 64 })
    const second = summarizeSkinAuthoring(doc, 0, { cursor: first.nextCursor! })
    expect(second.items).toHaveLength(64)
    const third = summarizeSkinAuthoring(doc, 0, { cursor: second.nextCursor! })
    expect(third.items).toHaveLength(22)
    expect(third.nextCursor).toBeNull()
    const ids = [...first.items, ...second.items, ...third.items].map((i) => i.partId)
    expect(new Set(ids).size).toBe(150)
    for (const item of first.items) {
      expect(Object.keys(item).sort()).toEqual(
        ['diagnostics', 'faceCount', 'family', 'joints', 'partId', 'procedural', 'rowCount', 'skinned', 'vertexCount'].sort(),
      )
    }
    expect(JSON.stringify(first)).not.toMatch(/"rows"|"vertexId"|"weight":/)
  })

  it('bound arm summary carries counts and sorted joints only', () => {
    const { api, session } = apiFor(boundArmDocument())
    const result = skinQuery(api, { clipId: 'bend', frame: 12 })
    expect(result.totals).toMatchObject({ partCount: 1, skinnedPartCount: 1, hasSharedRig: true, clipCount: 1 })
    expect(result.items[0]).toMatchObject({
      partId: 'part-arm', skinned: true, rowCount: 4, joints: ['elbow', 'shoulder'],
      vertexCount: 4, faceCount: 2,
    })
    expect(result.items[0].family?.profile).toBeDefined()
    expect(result.clipSample).toMatchObject({ clipId: 'bend', frame: 12, endFrame: 24, truncated: false })
    expect(session.revision).toBe(0)
  })

  it('rejects invalid part/group/clip ids and out-of-range frames through the API', () => {
    const { api } = apiFor(boundArmDocument())
    expect(() => skinQuery(api, { partId: 'nope' })).toThrowError(
      expect.objectContaining({ code: 'unknown-part' }),
    )
    expect(() => skinQuery(api, { groupId: 'nope' })).toThrowError(
      expect.objectContaining({ code: 'unknown-group' }),
    )
    expect(() => skinQuery(api, { clipId: 'nope', frame: 0 })).toThrowError(
      expect.objectContaining({ code: 'unknown-clip' }),
    )
    expect(() => skinQuery(api, { clipId: 'bend', frame: 99 })).toThrowError(
      expect.objectContaining({ code: 'invalid-arguments' }),
    )
  })
})

describe('A3 stale generation, cancellation, duplicate apply', () => {
  it('stale cursor revision and stale expected revision reject without rows', () => {
    const doc = boundArmDocument()
    expect(() => summarizeSkinAuthoring(doc, 3, { cursor: { revision: 2, offset: 0 } }))
      .toThrowError(expect.objectContaining({ code: 'stale-revision' }) as never)
    expect(() => summarizeSkinAuthoring(doc, 3, { expectedRevision: 2 }))
      .toThrow(GameAssetAuthoringError)
    const { api } = apiFor(doc)
    expect(() => api.inspectDetails({ kind: 'skin-authoring', cursor: { revision: 9, offset: 1 } }))
      .toThrowError(expect.objectContaining({ code: 'stale-revision' }))
  })

  it('aborted signal cancels with no partial page; moved generation rejects stale', () => {
    const doc = boundArmDocument()
    const controller = new AbortController()
    controller.abort()
    expect(() => summarizeSkinAuthoring(doc, 0, { signal: controller.signal }))
      .toThrowError(expect.objectContaining({ code: 'cancelled' }))
    expect(() => summarizeSkinAuthoring(doc, 0, { isCurrent: () => false }))
      .toThrowError(expect.objectContaining({ code: 'stale-revision' }))
    const { api } = apiFor(doc)
    expect(() => api.inspectDetails(
      { kind: 'skin-authoring' },
      { signal: controller.signal },
    )).toThrowError(expect.objectContaining({ code: 'cancelled' }))
  })

  it('UI planner edit and agent pure apply produce the identical document, one revision, duplicate rejects', () => {
    const doc = armDocument()
    const plan = planSkinBind(doc, 'part-arm', armRows)
    expect(plan.ok).toBe(true)
    const pure = applySkinBindPlan(doc, plan)
    const session = new EditorSession(doc)
    expect(session.apply(skinBindEdit(plan), 'Bind arm')).toBe(true)
    expect(session.revision).toBe(1)
    // Same planner output through both surfaces (UI edit == agent apply).
    expect(JSON.stringify(session.document.skins)).toBe(JSON.stringify(pure.skins))
    expect(JSON.stringify(session.document.parts)).toBe(JSON.stringify(pure.parts))
    // DSL surface: same committed document through liveEditorApi.execute.
    const { api: dslApi, session: dslSession } = apiFor(doc)
    const dslResult = dslApi.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [{ type: 'bind-skin', partId: 'part-arm', rows: armRows.map((r) => ({ vertexId: r.vertexId, influences: r.influences.map((i) => ({ bindingName: i.bindingName, weight: i.weight })) })) }],
    })
    expect(dslResult.ok, JSON.stringify(dslResult.ok ? null : dslResult.issues)).toBe(true)
    expect(dslSession.revision).toBe(1)
    expect(JSON.stringify(dslSession.document.skins)).toBe(JSON.stringify(pure.skins))
    expect(JSON.stringify(dslSession.document.parts)).toBe(JSON.stringify(pure.parts))
    // Duplicate apply of the same plan is rejected by the stale token;
    // revision does not move a second time.
    expect(() => session.apply(skinBindEdit(plan), 'Bind arm again')).toThrow(/stale skin bind plan/)
    expect(session.revision).toBe(1)
    expect(skinRecordFor(session.document, 'part-arm')!.rows).toHaveLength(4)
  })

  it('DSL replay of an accepted batch rejects stale instead of repeating the edit', () => {
    const { api, session } = apiFor(boundArmDocument())
    const batch = {
      dslVersion: 1, baseRevision: 0,
      commands: [{ type: 'set-part', partId: 'part-arm', name: 'Arm v2' }],
    }
    expect(api.execute(batch).ok).toBe(true)
    expect(session.revision).toBe(1)
    const replay = api.execute(batch)
    expect(replay.ok).toBe(false)
    expect(session.revision).toBe(1)
    expect(session.document.parts.find((p) => p.id === 'part-arm')!.name).toBe('Arm v2')
  })
})

// ── R5 replacement fixture (compact copy of componentReplacement.test.ts) ──
function triPart(id: string, parent: string | null) {
  const p = createPart({ id, name: id, parentGroupId: parent })
  p.mesh = {
    vertices: [
      { id: `${id}-v0`, position: { x: 0, y: 0, z: 0 } },
      { id: `${id}-v1`, position: { x: 1, y: 0, z: 0 } },
      { id: `${id}-v2`, position: { x: 0, y: 1, z: 0 } },
    ],
    faces: [{ id: `${id}-f0`, vertexIds: [`${id}-v0`, `${id}-v1`, `${id}-v2`], baseColor: [255, 255, 255, 255], textureId: null, slot: null, uvs: null } as never],
  }
  return p
}
function wheelHostDoc(): ProjectDocument {
  const root = createGroup({ id: 'g-root', name: 'Car' })
  const wheel = createGroup({ id: 'g-wheel', name: 'Wheel', parentGroupId: 'g-root' })
  wheel.position = { x: 0.8, y: -0.4, z: 0.9 }; wheel.pivot = { x: 0.1, y: 0.2, z: 0 }
  const doc0 = createProject({ id: 'host-car', name: 'Host Car', groups: [root, wheel], parts: [] })
  const captured = captureSharedRig(doc0, 'g-root', 'car')
  const slot = {
    id: 'wheel-mount', anchorBinding: 'wheel', kinds: ['rigid'] as const, required: true,
    mountInJoint: { position: { x: 0, y: -0.1, z: 0 }, rotation: QI, scale: { x: 1, y: 1, z: 1 } },
  }
  const withSlot: ProjectDocument = {
    ...captured,
    sharedRig: { ...cloneSharedRig(captured.sharedRig!), slots: [slot as never] },
  }
  const occ = createGroup({
    id: 'g-old-wheel', name: 'OldWheel', parentGroupId: 'g-wheel',
    extras: { [RIG_SLOT_OCCUPANCY_KEY]: { slotId: 'wheel-mount', componentId: 'old-comp', sourceId: 'old-src' } },
  })
  return { ...withSlot, groups: [...withSlot.groups, occ], parts: [...withSlot.parts, triPart('p-old', 'g-old-wheel')] }
}
function wheelSourceDoc(): ProjectDocument {
  const rootG = createGroup({ id: 's-root', name: 'WheelComp' })
  rootG.position = { x: 2, y: 3, z: 0 }; rootG.pivot = { x: 0.05, y: -0.07, z: 0.02 }
  const sock = createGroup({
    id: 's-sock', name: 'Hub', parentGroupId: 's-root',
    extras: { socket: { version: 1, name: 'Hub', role: 'hitch' } },
  })
  sock.position = { x: 0, y: 0.3, z: 0 }
  const part = triPart('s-part', 's-root')
  part.position = { x: 0, y: 0.5, z: 0 }
  return createProject({ id: 'wheel-small', name: 'Wheel', groups: [rootG, sock], parts: [part], clips: [] })
}

describe('A3 demo: disposable fixture end to end', () => {
  it('discovers operations and binds a procedural chain in exactly one revision', () => {
    const fixture = buildProceduralChainFixture(PROCEDURAL_FISH_INPUT)
    const { api, session } = apiFor(fixture.document)
    const before = skinQuery(api, {})
    expect(before.operations.find((o) => o.id === 'chain-bind')?.available).toBe(true)
    const body = before.items.find((i) => i.partId === fixture.partId)!
    expect(body.skinned).toBe(false)
    expect(body.procedural).toBe(true)
    expect(body.rowCount).toBe(0)

    const bound = api.execute({
      dslVersion: 1, baseRevision: session.revision,
      commands: [{ type: 'bind-procedural-chain', partId: fixture.partId }],
    })
    expect(bound.ok, JSON.stringify(bound.ok ? null : bound.issues)).toBe(true)
    expect(session.revision).toBe(1)
    // Repeat bind attempt replans against the bound document; discovering
    // again shows the skin with counts only, still one committed revision.
    const after = skinQuery(api, { partId: fixture.partId })
    expect(after.items[0].skinned).toBe(true)
    expect(after.items[0].rowCount).toBeGreaterThan(0)
    expect(after.items[0].joints.length).toBeGreaterThan(0)
    expect(JSON.stringify(after)).not.toMatch(/"vertexId"|"influences"/)
    expect(session.revision).toBe(1)
  })

  it('replaces a rigid part through the DSL replace-component command in one revision; stale replay rejects', () => {
    const host = wheelHostDoc()
    const src = wheelSourceDoc()
    // Same-document donor: source groups/parts live in the host document,
    // which is exactly the surface the DSL command accepts (no paths).
    const merged: ProjectDocument = {
      ...host,
      groups: [...host.groups, ...src.groups],
      parts: [...host.parts, ...src.parts],
    }
    const { api, session } = apiFor(merged)
    const batch = {
      dslVersion: 1, baseRevision: session.revision,
      commands: [{ type: 'replace-component', slotId: 'wheel-mount', sourceRootId: 's-root' }],
    }
    const result = api.execute(batch)
    expect(result.ok, JSON.stringify(result.ok ? null : result.issues)).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.document.parts.some((p) => p.id === 'p-old')).toBe(false)
    const replay = api.execute(batch)
    expect(replay.ok).toBe(false)
    expect(session.revision).toBe(1)
  })

  it('diagnoses one bounded motion conflict without any vertex dump', () => {
    const identity = QI
    const key = (frame: number, x: number) => ({
      frame, position: { x, y: 0, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 },
    })
    const tr = (x: number) => ({
      position: { x, y: 0, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
    })
    const doc = createProject({
      id: 'p-cross', name: 'Cross',
      parts: [
        createPart({ id: 'wall', name: 'wall', parentGroupId: null, transform: tr(0), mesh: createBoxMesh({ idPrefix: 'wall' }) }),
        createPart({ id: 'mover', name: 'mover', parentGroupId: null, transform: tr(2), mesh: createBoxMesh({ idPrefix: 'mover' }) }),
      ],
      clips: [{
        id: 'cross', name: 'Cross', endFrame: 10, loop: false,
        tracks: [{ nodeId: 'mover', keys: [key(0, 2), key(10, -2)] }],
      }],
    })
    const { api } = apiFor(doc)
    const review = api.inspectDetails({
      kind: 'motion-analysis', clipId: 'cross', targetIds: ['mover', 'wall'],
      pairs: [{ partIds: ['mover', 'wall'] }],
      frameRange: { start: 0, end: 10, step: 1 },
    }) as unknown as {
      pairs: Array<{ partIds: string[]; minGapM: number | null; surfaceIntersection: unknown; clearanceViolation: unknown }>
      evaluatedFrameCount: number
    }
    expect(review.evaluatedFrameCount).toBeLessThanOrEqual(256)
    expect(review.pairs).toHaveLength(1)
    expect(review.pairs[0].partIds).toEqual(['mover', 'wall'])
    // One bounded motion conflict diagnosed through the inspection API.
    expect(review.pairs[0].surfaceIntersection ?? review.pairs[0].clearanceViolation).not.toBeNull()
    expect(review.pairs[0].minGapM).not.toBeNull()
    expect(JSON.stringify(review)).not.toMatch(/"vertices":|"vertexId":/)
  })
})
