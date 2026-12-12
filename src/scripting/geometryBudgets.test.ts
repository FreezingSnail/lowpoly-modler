import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'

import {
  createGroup,
  createPart,
  createProject,
  type Face,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
  type Transform,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createLathePart, createPrimitivePart } from '../editor/primitives'
import { exportProjectGlb } from '../export/exportGlb'
import {
  InspectionError,
  MAX_GEOMETRY_CANDIDATES,
  MAX_GEOMETRY_PAGE_BYTES,
  MAX_GEOMETRY_PAIR_CHECKS,
  MAX_INSPECTION_PAGE_ROWS,
  validateInspectionQuery,
  type GeometryEnclosedCandidate,
  type GeometryInspectionResult,
} from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'

const IDENTITY_ROTATION = { x: 0, y: 0, z: 0, w: 1 }

function solidFace(id: string, vertexIds: string[], color: readonly [number, number, number, number] = [1, 2, 3, 255]): Face {
  return { id, vertexIds, baseColor: [...color] as [number, number, number, number], textureId: null, slot: null, uvs: null }
}

/** Custom part: vertices are [x,y,z] triples, faces are loops of vertex indices. */
function customPart(
  id: string,
  parentGroupId: string | null,
  vertices: readonly (readonly [number, number, number])[],
  loops: readonly (readonly number[])[],
  options: { name?: string; transform?: Transform; color?: readonly [number, number, number, number] } = {},
): PartRecord {
  return createPart({
    id,
    name: options.name ?? id,
    parentGroupId,
    ...(options.transform ? { transform: options.transform } : {}),
    mesh: {
      vertices: vertices.map((p, i) => ({ id: `${id}-v${i}`, position: { x: p[0], y: p[1], z: p[2] } })),
      faces: loops.map((loop, i) =>
        solidFace(`${id}-f${i}`, loop.map((v) => `${id}-v${v}`), options.color),
      ),
    },
  })
}

function transformAt(position: Transform['position'], scale: Transform['scale'] = { x: 1, y: 1, z: 1 }, rotation: Transform['rotation'] = IDENTITY_ROTATION): Transform {
  return { position, rotation, scale, pivot: { x: 0, y: 0, z: 0 } }
}

/** Unit box mesh (±0.5) part placed/scaled by transform. Deterministic loops => duplicate signature. */
function boxPart(id: string, parentGroupId: string | null, center: Transform['position'], size: number | Transform['scale'] = 1, color?: readonly [number, number, number, number]): PartRecord {
  const scale = typeof size === 'number' ? { x: size, y: size, z: size } : size
  return customPart(id, parentGroupId,
    [[-.5,-.5,-.5],[.5,-.5,-.5],[.5,-.5,.5],[-.5,-.5,.5],[-.5,.5,-.5],[.5,.5,-.5],[.5,.5,.5],[-.5,.5,.5]],
    [[0,3,2,1],[4,5,6,7],[0,1,5,4],[1,2,6,5],[2,3,7,6],[3,0,4,7]],
    { transform: transformAt(center, scale), ...(color ? { color } : {}) })
}

/** One-triangle part at x offset, unique local signature per `variant`. */
function triPart(id: string, parentGroupId: string | null, x: number, variant = 0): PartRecord {
  return customPart(id, parentGroupId,
    [[variant, 0, 0], [1 + variant, 0, 0], [variant, 1, 0]],
    [[0, 1, 2]],
    { transform: transformAt({ x, y: 0, z: 0 }) })
}

function group(id: string, parentGroupId: string | null = null, transform?: Transform): GroupRecord {
  return createGroup({ id, name: id, parentGroupId, ...(transform ? { transform } : {}) })
}

function apiFor(document: ProjectDocument, hiddenPartIds: string[] = [], selection?: { partIds: string[]; groupIds: string[]; faceIds: string[] }): { api: LiveEditorApi; session: EditorSession } {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ hiddenPartIds }),
    ...(selection ? { getSelection: () => selection } : {}),
  })
  return { api, session }
}

function geometry(api: LiveEditorApi, query: unknown): GeometryInspectionResult {
  return api.inspectDetails(query) as GeometryInspectionResult
}

/** Follow nextCursor collecting every ranked part row (parallel paging). */
function allPartRows(api: LiveEditorApi, query: Record<string, unknown>): GeometryInspectionResult['parts'] {
  const rows: GeometryInspectionResult['parts'] = []
  let cursor: { revision: number; offset: number } | undefined
  let guard = 0
  do {
    const page = geometry(api, { ...query, ...(cursor ? { cursor } : {}) })
    rows.push(...page.parts)
    cursor = page.nextCursor ?? undefined
    guard += 1
    if (guard > 200) throw new Error('paging did not terminate')
  } while (cursor !== undefined)
  return rows
}

function utf8Bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

function expectInspectionError(fn: () => unknown, code: string): void {
  let caught: unknown
  try { fn() } catch (error) { caught = error }
  expect(caught).toBeInstanceOf(InspectionError)
  expect((caught as InspectionError).code).toBe(code)
}

function enclosedFor(result: GeometryInspectionResult, partId: string): GeometryEnclosedCandidate {
  const found = result.candidates.find(
    (c): c is GeometryEnclosedCandidate => c.kind === 'enclosed-part' && c.partId === partId,
  )
  if (!found) throw new Error(`no enclosed candidate for ${partId}: ${JSON.stringify(result.candidates)}`)
  return found
}

function triangleCountOf(part: PartRecord): number {
  return part.mesh.faces.reduce((s, f) => s + Math.max(0, f.vertexIds.length - 2), 0)
}

describe('geometry budgets inspection', () => {
  it('totals match actual GLB triangulation (box + cylinder + lathe)', async () => {
    const box = createPrimitivePart({ id: 'glb-box', name: 'GLB Box', kind: 'box' })
    const cylinder = createPrimitivePart({ id: 'glb-cylinder', name: 'GLB Cylinder', kind: 'cylinder', segments: 16 })
    const lathe = createLathePart({
      id: 'glb-lathe', name: 'GLB Lathe', segments: 8,
      profile: [{ radius: 0, height: -1 }, { radius: 2, height: -1 }, { radius: 2, height: 0 }, { radius: 1, height: 0 }, { radius: 1, height: 1 }, { radius: 0, height: 1 }],
    })
    const document = createProject({ id: 'p-glb', name: 'GLB', parts: [box, cylinder, lathe] })
    const { api } = apiFor(document)
    const result = geometry(api, { kind: 'geometry' })

    const bytes = new Uint8Array(await exportProjectGlb(document))
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    expect(view.getUint32(0, true)).toBe(0x46546c67)
    const jsonLen = view.getUint32(12, true)
    const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)).replace(/\0+$/u, ''))
    let glbTriangles = 0
    for (const mesh of json.meshes ?? []) {
      for (const prim of mesh.primitives ?? []) {
        glbTriangles += prim.indices === undefined
          ? json.accessors[prim.attributes.POSITION].count / 3
          : json.accessors[prim.indices].count / 3
      }
    }

    expect(result.totals.triangleCount).toBe(glbTriangles)
    expect(result.totals.polygonCount).toBe(document.parts.reduce((s, p) => s + p.mesh.faces.length, 0))
    expect(result.totals.vertexCount).toBe(document.parts.reduce((s, p) => s + p.mesh.vertices.length, 0))
    expect(result.totals.partCount).toBe(3)
    for (const part of document.parts) {
      const row = result.parts.find((r) => r.partId === part.id)!
      expect(row.polygonCount).toBe(part.mesh.faces.length)
      expect(row.triangleCount).toBe(triangleCountOf(part))
      expect(row.vertexCount).toBe(part.mesh.vertices.length)
      expect(row.hidden).toBe(false)
    }
    // No face/vertex rows leak into the result.
    expect(JSON.stringify(result)).not.toContain('vertexIds')
    expect(JSON.stringify(result)).not.toContain('glb-box-face')
  })

  it('counts shared edges once per part (2 quads sharing an edge: 7 unique, not 8)', () => {
    const shared = customPart('shared', null,
      [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [2, 0, 0], [2, 1, 0]],
      [[0, 1, 2, 3], [1, 4, 5, 2]])
    const { api } = apiFor(createProject({ id: 'p-shared', name: 'Shared', parts: [shared] }))
    const result = geometry(api, { kind: 'geometry' })
    expect(result.parts[0]).toMatchObject({ partId: 'shared', polygonCount: 2, triangleCount: 4, vertexCount: 6, uniqueEdgeCount: 7 })
    expect(result.totals.uniqueEdgeCount).toBe(7)
  })

  it('hidden parts (host view state) appear in rows, totals and hidden-part candidates', () => {
    const document = createProject({
      id: 'p-hidden', name: 'Hidden', groups: [group('g1')],
      parts: [
        boxPart('visible', 'g1', { x: 0, y: 0, z: 0 }, 1),
        triPart('ghost', 'g1', 10),
        triPart('also-visible', 'g1', 20, 3),
      ],
    })
    const { api } = apiFor(document, ['ghost'])
    const result = geometry(api, { kind: 'geometry' })

    expect(result.totals).toMatchObject({ partCount: 3, hiddenPartCount: 1 })
    const rows = allPartRows(api, { kind: 'geometry' })
    expect(rows.find((r) => r.partId === 'ghost')).toMatchObject({ hidden: true, polygonCount: 1, triangleCount: 1 })
    expect(rows.find((r) => r.partId === 'visible')!.hidden).toBe(false)
    const hiddenCandidates = result.candidates.filter((c) => c.kind === 'hidden-part')
    expect(hiddenCandidates).toEqual([expect.objectContaining({
      kind: 'hidden-part', partId: 'ghost', hidden: true,
      evidence: expect.objectContaining({ hidden: true, polygonCount: 1, triangleCount: 1 }),
    })])
    // Group rollup also counts the hidden part.
    expect(result.groups.find((g) => g.groupId === 'g1')).toMatchObject({ partCount: 3, hiddenPartCount: 1 })
  })

  it('ranks by triangles/polygons/vertices with document-order tie stability', () => {
    // X: 2 quads (2p/4t/4v shared verts), Y: 3 tris (3p/3t/5v), Z: 1 quad (1p/2t/4v), W: clone of X counts after X.
    const parts = [
      customPart('px', null, [[0,0,0],[1,0,0],[1,1,0],[0,1,0]], [[0,1,2,3],[3,2,1,0]]),
      customPart('py', null, [[0,0,0],[1,0,0],[0,1,0],[2,0,0],[2,1,0]], [[0,1,2],[1,3,4],[1,4,2]]),
      customPart('pz', null, [[0,0,0],[1,0,0],[1,1,0],[0,1,0]], [[0,1,2,3]]),
      customPart('pw', null, [[0,0,0],[5,0,0],[5,1,0],[0,1,0]], [[0,1,2,3],[3,2,1,0]]),
    ]
    const { api } = apiFor(createProject({ id: 'p-rank', name: 'Rank', parts }))
    const ids = (rankBy: string) =>
      geometry(api, { kind: 'geometry', rankBy }).parts.map((r) => r.partId)

    expect(ids('triangles')).toEqual(['px', 'pw', 'py', 'pz']) // px/pw tie at 4t, doc order wins
    expect(ids('polygons')).toEqual(['py', 'px', 'pw', 'pz'])
    expect(ids('vertices')).toEqual(['py', 'px', 'pz', 'pw']) // px/pz/pw tie at 4v, doc order
    expect(geometry(api, { kind: 'geometry' }).rankBy).toBe('triangles')
    expect(geometry(api, { kind: 'geometry', rankBy: 'polygons' }).rankBy).toBe('polygons')
  })

  it('group rows are subtree-inclusive rollups, unlike summary direct-child counts', () => {
    const document = createProject({
      id: 'p-rollup', name: 'Rollup',
      groups: [group('g-root'), group('g-child', 'g-root')],
      parts: [
        boxPart('root-box', 'g-root', { x: 0, y: 0, z: 0 }, 1),
        triPart('child-tri', 'g-child', 10),
        triPart('child-tri-2', 'g-child', 20, 2),
        triPart('loose', null, 30, 4),
      ],
    })
    const { api } = apiFor(document)
    const result = geometry(api, { kind: 'geometry' })
    const root = result.groups.find((g) => g.groupId === 'g-root')!
    // Root rollup folds in child parts (summary would report root partCount 1, faceCount 6).
    expect(root).toMatchObject({ partCount: 3, polygonCount: 8, triangleCount: 14, vertexCount: 14, hiddenPartCount: 0 })
    expect(result.groups.find((g) => g.groupId === 'g-child')).toMatchObject({ partCount: 2, polygonCount: 2, triangleCount: 2 })
    // Root-level loose part is in totals but in no group row.
    expect(result.totals).toMatchObject({ partCount: 4, groupCount: 2, polygonCount: 9 })
  })

  it('demo: high-segment sphere inside a larger box is a likely enclosed candidate with savings', () => {
    const sphere = createPrimitivePart({
      id: 'inner-sphere', name: 'Inner Sphere', kind: 'sphere', segments: 32,
      transform: transformAt({ x: 0, y: 0, z: 0 }),
    })
    const box = createPrimitivePart({
      id: 'outer-box', name: 'Outer Box', kind: 'box',
      transform: transformAt({ x: 0, y: 0, z: 0 }, { x: 6, y: 6, z: 6 }),
    })
    const { api } = apiFor(createProject({ id: 'p-demo', name: 'Demo', parts: [sphere, box] }))
    const result = geometry(api, { kind: 'geometry' })

    const candidate = enclosedFor(result, 'inner-sphere')
    const sphereTriangles = triangleCountOf(sphere)
    expect(candidate.containerPartId).toBe('outer-box')
    expect(candidate.containment).toBe('sphere-in-aabb')
    expect(candidate.confidence).toBe('likely')
    expect(candidate.possiblyVisibleRisk).toBe(false)
    expect(candidate.evidence.potentialSavingsTriangles).toBe(sphereTriangles)
    expect(candidate.evidence.triangleCount).toBe(sphereTriangles)
    expect(candidate.evidence.intersectingPartIds).toEqual([])
    expect(candidate.evidence.volumeRatio).toBeCloseTo(1 / 216, 6) // (1)^3 / (6)^3
    expect(candidate.evidence.underAnimatedAncestor).toBe(false)
    expect(result.candidates.filter((c) => c.kind === 'enclosed-part')).toHaveLength(1)
  })

  it('demo rule: sphere inside a box but intersecting a visible neighbor is possible/risk, never likely', () => {
    const document = createProject({
      id: 'p-neighbor', name: 'Neighbor',
      parts: [
        boxPart('outer', null, { x: 0, y: 0, z: 0 }, 4),
        createPrimitivePart({ id: 'inner', name: 'Inner', kind: 'sphere', segments: 16, transform: transformAt({ x: 0, y: 0, z: 0 }) }),
        boxPart('neighbor', null, { x: 0.7, y: 0, z: 0 }, 0.6),
      ],
    })
    const { api } = apiFor(document)
    const candidate = enclosedFor(geometry(api, { kind: 'geometry' }), 'inner')
    expect(candidate.containerPartId).toBe('outer')
    expect(candidate.confidence).toBe('possible')
    expect(candidate.possiblyVisibleRisk).toBe(true)
    expect(candidate.evidence.intersectingPartIds).toContain('neighbor')
  })

  it('partially overlapping boxes produce no enclosed candidate; AABB-only containment is possible/risk', () => {
    const partial = createProject({
      id: 'p-partial', name: 'Partial',
      parts: [
        boxPart('a', null, { x: 0, y: 0, z: 0 }, 2),
        boxPart('b', null, { x: 1.5, y: 0, z: 0 }, 2),
      ],
    })
    const partialResult = geometry(apiFor(partial).api, { kind: 'geometry' })
    expect(partialResult.candidates.filter((c) => c.kind === 'enclosed-part')).toEqual([])

    // Inner box AABB (±1.9) sits inside outer AABB (±2) but its bounding sphere
    // (radius 1.9*sqrt(3)) pokes outside the outer AABB => aabb containment only.
    const aabbOnly = createProject({
      id: 'p-aabb', name: 'AabbOnly',
      parts: [
        boxPart('outer2', null, { x: 0, y: 0, z: 0 }, 4),
        boxPart('inner2', null, { x: 0, y: 0, z: 0 }, 3.8),
      ],
    })
    const candidate = enclosedFor(geometry(apiFor(aabbOnly).api, { kind: 'geometry' }), 'inner2')
    expect(candidate.containment).toBe('aabb')
    expect(candidate.confidence).toBe('possible')
    expect(candidate.possiblyVisibleRisk).toBe(true)
  })

  it('detects enclosure inside a rotated/translated parent group (rest world AABBs)', () => {
    const s = Math.SQRT1_2
    const q45 = { x: 0, y: Math.sin(Math.PI / 8), z: 0, w: Math.cos(Math.PI / 8) }
    const document = createProject({
      id: 'p-nested-xform', name: 'NestedXform',
      groups: [group('g-rot', null, transformAt({ x: 10, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }, q45))],
      parts: [
        boxPart('outer-rot', 'g-rot', { x: 0, y: 0, z: 0 }, { x: 6, y: 2, z: 2 }),
        triPart('inner-tri', 'g-rot', 0), // local triangle at origin, tiny
      ],
    })
    const candidate = enclosedFor(geometry(apiFor(document).api, { kind: 'geometry' }), 'inner-tri')
    expect(candidate.containerPartId).toBe('outer-rot')
    // Rotated 45° about Y: outer half-extent in x/z = (3+1)*cos45 ≈ 2.828 around centre x=10.
    expect(candidate.evidence.containerAabb.max[0]).toBeCloseTo(10 + 4 * s, 5)
    expect(candidate.evidence.containerAabb.min[0]).toBeCloseTo(10 - 4 * s, 5)
    expect(candidate.evidence.partAabb.max[0]).toBeCloseTo(10 + s, 5)
  })

  it('animated ancestor: rest-pose bounds still detect enclosure, evidence flags animation', () => {
    const s = Math.SQRT1_2
    const q45 = { x: 0, y: Math.sin(Math.PI / 8), z: 0, w: Math.cos(Math.PI / 8) }
    const document = createProject({
      id: 'p-animated', name: 'Animated',
      groups: [group('g-anim', null, transformAt({ x: 10, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }, q45))],
      parts: [
        boxPart('outer-anim', 'g-anim', { x: 0, y: 0, z: 0 }, { x: 6, y: 2, z: 2 }),
        triPart('inner-anim', 'g-anim', 0),
      ],
      clips: [{
        id: 'clip-anim', name: 'Anim', endFrame: 24, loop: false,
        tracks: [{
          nodeId: 'g-anim',
          keys: [
            { frame: 0, position: { x: 10, y: 0, z: 0 }, rotation: q45 },
            { frame: 24, position: { x: 999, y: 0, z: 0 }, rotation: IDENTITY_ROTATION },
          ],
        }],
      }],
    })
    const candidate = enclosedFor(geometry(apiFor(document).api, { kind: 'geometry' }), 'inner-anim')
    expect(candidate.containerPartId).toBe('outer-anim')
    expect(candidate.evidence.underAnimatedAncestor).toBe(true)
    // Key at x=999 is ignored for rest bounds.
    expect(candidate.evidence.containerAabb.max[0]).toBeCloseTo(10 + 4 * s, 5)
  })

  it('duplicate-mesh candidates group identical local meshes regardless of colour/transform', () => {
    const document = createProject({
      id: 'p-dup', name: 'Dup',
      parts: [
        boxPart('dup-a', null, { x: 0, y: 0, z: 0 }, 1, [255, 0, 0, 255]),
        boxPart('dup-b', null, { x: 50, y: 0, z: 0 }, 2, [0, 255, 0, 255]),
        boxPart('dup-c', null, { x: 90, y: 0, z: 0 }, 1, [0, 0, 255, 255]),
        // One vertex moved => different signature, not a duplicate.
        customPart('unique', null,
          [[-.5,-.5,-.5],[.5,-.5,-.5],[.5,-.5,.5],[-.5,-.5,.5],[-.5,.5,-.5],[.5,.5,-.5],[.5,.5,.5],[-.25,.5,.5]],
          [[0,3,2,1],[4,5,6,7],[0,1,5,4],[1,2,6,5],[2,3,7,6],[3,0,4,7]]),
      ],
    })
    const { api } = apiFor(document)
    const result = geometry(api, { kind: 'geometry' })
    const duplicates = result.candidates.filter((c) => c.kind === 'duplicate-mesh')
    expect(duplicates).toHaveLength(1)
    const dup = duplicates[0]
    expect(dup.kind).toBe('duplicate-mesh')
    if (dup.kind !== 'duplicate-mesh') throw new Error('unreachable')
    expect(dup.evidence.partIds).toEqual(['dup-a', 'dup-b', 'dup-c'])
    expect(dup.evidence).toMatchObject({ polygonCount: 6, triangleCount: 12, vertexCount: 8, potentialSavingsTriangles: 24 })
    expect(dup.signatureHash).toMatch(/^[0-9a-f]{8}$/)
    // Signature string itself is never returned.
    expect(JSON.stringify(result)).not.toContain('dup-a-v0')
  })

  it('scopes rows, groups and candidates to the requested group/part; unknown ids mirror parts/faces codes', () => {
    const document = createProject({
      id: 'p-scope', name: 'Scope',
      groups: [group('g-root'), group('g-child', 'g-root'), group('g-other')],
      parts: [
        boxPart('root-box', 'g-root', { x: 0, y: 0, z: 0 }, 1),
        triPart('child-ghost', 'g-child', 10),
        triPart('other-tri', 'g-other', 20, 5),
      ],
    })
    const { api } = apiFor(document, ['child-ghost'])

    const direct = geometry(api, { kind: 'geometry', groupId: 'g-root' })
    expect(direct.scope).toEqual({ groupId: 'g-root', partId: null, includeDescendants: false })
    expect(direct.parts.map((r) => r.partId)).toEqual(['root-box'])
    expect(direct.totals).toMatchObject({ partCount: 1, groupCount: 1, hiddenPartCount: 0 })
    expect(direct.groups.map((g) => g.groupId)).toEqual(['g-root'])
    expect(direct.candidates).toEqual([]) // child-ghost hidden candidate is out of direct scope

    const descendants = geometry(api, { kind: 'geometry', groupId: 'g-root', includeDescendants: true })
    expect(descendants.parts.map((r) => r.partId).sort()).toEqual(['child-ghost', 'root-box'])
    expect(descendants.groups.map((g) => g.groupId).sort()).toEqual(['g-child', 'g-root'])
    expect(descendants.totals).toMatchObject({ partCount: 2, groupCount: 2, hiddenPartCount: 1 })
    expect(descendants.candidates.flatMap((c) => c.kind === 'hidden-part' ? [c.partId] : [])).toEqual(['child-ghost'])

    const single = geometry(api, { kind: 'geometry', partId: 'child-ghost' })
    expect(single.parts.map((r) => r.partId)).toEqual(['child-ghost'])
    expect(single.groups.map((g) => g.groupId)).toEqual(['g-child'])
    expect(single.totals).toMatchObject({ partCount: 1, groupCount: 1 })

    const looseDoc = createProject({ id: 'p-loose-scope', name: 'Loose', parts: [triPart('loose-1', null, 0)] })
    const loose = geometry(apiFor(looseDoc).api, { kind: 'geometry', partId: 'loose-1' })
    expect(loose.groups).toEqual([])
    expect(loose.totals.groupCount).toBe(0)

    expectInspectionError(() => geometry(api, { kind: 'geometry', groupId: 'g-missing' }), 'unknown-group')
    expectInspectionError(() => geometry(api, { kind: 'geometry', groupId: 'root-box' }), 'unknown-group')
    expectInspectionError(() => geometry(api, { kind: 'geometry', partId: 'part-missing' }), 'unknown-part')
    expectInspectionError(() => geometry(api, { kind: 'geometry', partId: 'g-root' }), 'unknown-part')
  })

  it('rejects malformed geometry queries', () => {
    const valid: unknown[] = [
      { kind: 'geometry' },
      { kind: 'geometry', groupId: 'g1', rankBy: 'vertices', cursor: { revision: 0, offset: 64 } },
      { kind: 'geometry', partId: 'p1' },
      { kind: 'geometry', groupId: 'g1', includeDescendants: true },
    ]
    for (const q of valid) expect(validateInspectionQuery(q), JSON.stringify(q)).toEqual([])

    const invalid: unknown[] = [
      { kind: 'geometry', rankBy: 'faces' },
      { kind: 'geometry', rankBy: 3 },
      { kind: 'geometry', fields: ['name'] },
      { kind: 'geometry', groupId: 'g1', partId: 'p1' },
      { kind: 'geometry', includeDescendants: true },
      { kind: 'geometry', partId: 'p1', includeDescendants: false },
      { kind: 'geometry', groupId: 'g1', includeDescendants: 'yes' },
      { kind: 'geometry', groupId: '   ' },
      { kind: 'geometry', bogus: 1 },
      { kind: 'geometry', cursor: { revision: 0, offset: 0 } },
    ]
    const { api } = apiFor(createProject({ id: 'p-malformed', name: 'Malformed' }))
    for (const q of invalid) {
      expect(validateInspectionQuery(q).length, JSON.stringify(q)).toBeGreaterThan(0)
      expectInspectionError(() => api.inspectDetails(q), 'invalid-arguments')
    }
  })

  it('pages ranked parts and groups in parallel under row and byte budgets without skips or duplicates', () => {
    const parts = Array.from({ length: 300 }, (_, i) => triPart(`bp${i}`, 'g-budget', i * 10, i))
    // Long names force the 4000-byte budget to bind before 64 rows.
    for (const p of parts) p.name = `Budget part ${p.id} ${'x'.repeat(80)}`
    const document = createProject({
      id: 'p-budget', name: 'Budget',
      groups: [group('g-budget'), group('g-budget-2')],
      parts,
    })
    const { api } = apiFor(document)

    const seenParts: string[] = []
    const seenGroups: string[] = []
    let cursor: { revision: number; offset: number } | undefined
    let calls = 0
    do {
      const page = geometry(api, { kind: 'geometry', ...(cursor ? { cursor } : {}) })
      calls += 1
      expect(page.parts.length).toBeLessThanOrEqual(MAX_INSPECTION_PAGE_ROWS)
      expect(page.groups.length).toBeLessThanOrEqual(MAX_INSPECTION_PAGE_ROWS)
      expect(utf8Bytes(page.parts)).toBeLessThanOrEqual(MAX_GEOMETRY_PAGE_BYTES + 200)
      expect(utf8Bytes(page.groups)).toBeLessThanOrEqual(MAX_GEOMETRY_PAGE_BYTES + 200)
      expect(page.totals.partCount).toBe(300)
      seenParts.push(...page.parts.map((r) => r.partId))
      seenGroups.push(...page.groups.map((r) => r.groupId))
      cursor = page.nextCursor ?? undefined
      expect(calls).toBeLessThan(100)
    } while (cursor !== undefined)

    // All parts tie at 1 triangle => ranked order is document order.
    expect(seenParts).toEqual(parts.map((p) => p.id))
    expect(seenGroups).toEqual(['g-budget', 'g-budget-2'])
    expect(calls).toBeGreaterThan(1)
    const first = geometry(api, { kind: 'geometry' })
    expect(first.parts.length).toBeLessThan(MAX_INSPECTION_PAGE_ROWS)
  })

  it('caps candidates at MAX_GEOMETRY_CANDIDATES with exact total and truncated flag', () => {
    expect(MAX_GEOMETRY_CANDIDATES).toBe(64)
    const parts = Array.from({ length: 70 }, (_, i) => triPart(`hp${i}`, null, i * 10, i))
    const { api } = apiFor(createProject({ id: 'p-cap', name: 'Cap', parts }), parts.map((p) => p.id))
    const result = geometry(api, { kind: 'geometry' })
    expect(result.totalCandidateCount).toBe(70)
    expect(result.candidatesTruncated).toBe(true)
    expect(result.candidates).toHaveLength(MAX_GEOMETRY_CANDIDATES)
    expect(result.candidates.flatMap((c) => c.kind === 'hidden-part' ? [c.partId] : [])).toEqual(parts.slice(0, 64).map((p) => p.id))
  })

  it('bounds enclosure pair search at MAX_GEOMETRY_PAIR_CHECKS and flags partial results', () => {
    expect(MAX_GEOMETRY_PAIR_CHECKS).toBe(100_000)
    const parts: PartRecord[] = [
      boxPart('big-container', null, { x: 0, y: 0, z: 0 }, 10),
      createPrimitivePart({ id: 'early-inner', name: 'Early Inner', kind: 'sphere', segments: 8, transform: transformAt({ x: 0, y: 0, z: 0 }) }),
      ...Array.from({ length: 498 }, (_, i) => triPart(`far${i}`, null, 100 + i * 10, i + 1)),
    ]
    expect(parts).toHaveLength(500)
    const { api } = apiFor(createProject({ id: 'p-pairs', name: 'Pairs', parts }))
    const result = geometry(api, { kind: 'geometry' })
    expect(result.searchTruncated).toBe(true)
    expect(result.pairChecksPerformed).toBe(MAX_GEOMETRY_PAIR_CHECKS)
    // Enclosure found before the budget ran out is still reported (partial, flagged).
    const candidate = enclosedFor(result, 'early-inner')
    expect(candidate.containerPartId).toBe('big-container')
    expect(candidate.confidence).toBe('likely')
  })

  it('rejects stale cursors and out-of-range offsets', () => {
    const parts = Array.from({ length: 130 }, (_, i) => triPart(`sp${i}`, 'g-stale', i * 10, i))
    const document = createProject({ id: 'p-stale', name: 'Stale', groups: [group('g-stale')], parts })
    const { api, session } = apiFor(document)
    const first = geometry(api, { kind: 'geometry' })
    expect(first.nextCursor).not.toBeNull()

    session.apply((doc) => ({ ...doc, name: 'Changed' }))
    expectInspectionError(
      () => geometry(api, { kind: 'geometry', cursor: first.nextCursor }),
      'stale-revision',
    )
    expectInspectionError(
      () => geometry(api, { kind: 'geometry', cursor: { revision: session.revision, offset: 9999 } }),
      'invalid-arguments',
    )
  })

  it('returns zero totals and empty lists for an empty scene', () => {
    const { api } = apiFor(createProject({ id: 'p-empty', name: 'Empty' }))
    expect(geometry(api, { kind: 'geometry' })).toEqual({
      kind: 'geometry',
      revision: 0,
      scope: { groupId: null, partId: null, includeDescendants: false },
      rankBy: 'triangles',
      totals: { partCount: 0, groupCount: 0, polygonCount: 0, triangleCount: 0, vertexCount: 0, uniqueEdgeCount: 0, hiddenPartCount: 0 },
      parts: [],
      groups: [],
      candidates: [],
      totalCandidateCount: 0,
      candidatesTruncated: false,
      pairChecksPerformed: 0,
      searchTruncated: false,
      nextCursor: null,
    })
  })

  it('is read-only: revision, document, selection and undo history unchanged', () => {
    const document = createProject({
      id: 'p-readonly', name: 'Readonly', groups: [group('g-ro')],
      parts: [boxPart('ro-inner', 'g-ro', { x: 0, y: 0, z: 0 }, 1), boxPart('ro-outer', 'g-ro', { x: 0, y: 0, z: 0 }, 5)],
    })
    const selection = { partIds: ['ro-inner'], groupIds: [], faceIds: [] }
    const { api, session } = apiFor(document, ['ro-inner'], selection)
    const beforeInspect = JSON.stringify(api.inspect())
    const beforeDoc = session.document

    geometry(api, { kind: 'geometry' })
    geometry(api, { kind: 'geometry', groupId: 'g-ro', rankBy: 'vertices' })

    expect(session.revision).toBe(0)
    expect(session.document).toBe(beforeDoc)
    expect(session.canUndo).toBe(false)
    expect(selection).toEqual({ partIds: ['ro-inner'], groupIds: [], faceIds: [] })
    expect(JSON.stringify(api.inspect())).toBe(beforeInspect)
  })

  it('does not read unscoped parts faces or vertices (Proxy trap)', () => {
    const readsByFaceId = new Map<string, string[]>()
    const trappedFace = (target: Face): Face => {
      const reads: string[] = []
      readsByFaceId.set(target.id, reads)
      return new Proxy(target, {
        get(t, property, receiver) {
          reads.push(String(property))
          return Reflect.get(t, property, receiver)
        },
      })
    }
    let unrelatedVertexReads = 0
    const unrelated = triPart('unrelated', 'g-other', 100)
    const trappedVertices = new Proxy(unrelated.mesh.vertices, {
      get(t, property, receiver) {
        unrelatedVertexReads += 1
        return Reflect.get(t, property, receiver)
      },
    })
    const trappedUnrelated: PartRecord = {
      ...unrelated,
      mesh: { vertices: trappedVertices, faces: unrelated.mesh.faces.map(trappedFace) },
    }
    const document = createProject({
      id: 'p-trapped-geometry', name: 'Trapped Geometry',
      groups: [group('g-scoped'), group('g-other')],
      parts: [boxPart('scoped-box', 'g-scoped', { x: 0, y: 0, z: 0 }, 2), trappedUnrelated],
    })
    const { api } = apiFor(document)
    for (const reads of readsByFaceId.values()) reads.length = 0
    unrelatedVertexReads = 0

    const result = geometry(api, { kind: 'geometry', groupId: 'g-scoped' })
    expect(result.parts.map((r) => r.partId)).toEqual(['scoped-box'])
    expect(readsByFaceId.get('unrelated-f0')).toEqual([])
    expect(unrelatedVertexReads).toBe(0)

    // Sanity: full inspection does touch the traps.
    for (const reads of readsByFaceId.values()) reads.length = 0
    unrelatedVertexReads = 0
    api.inspect()
    expect(readsByFaceId.get('unrelated-f0')!.length).toBeGreaterThan(0)
    expect(unrelatedVertexReads).toBeGreaterThan(0)
  })

  it('returns candidates on every page consistently and clones rows', () => {
    const parts = Array.from({ length: 80 }, (_, i) => triPart(`cp${i}`, null, i * 10, i))
    const { api } = apiFor(createProject({ id: 'p-cand-page', name: 'CandPage', parts }), ['cp0'])
    const first = geometry(api, { kind: 'geometry' })
    expect(first.nextCursor).not.toBeNull()
    const second = geometry(api, { kind: 'geometry', cursor: first.nextCursor })
    expect(second.candidates).toEqual(first.candidates)
    // Mutating a returned row AABB array cannot reach the document/next query.
    const enclosedDoc = createProject({
      id: 'p-clone', name: 'Clone',
      parts: [boxPart('clone-outer', null, { x: 0, y: 0, z: 0 }, 6), boxPart('clone-inner', null, { x: 0, y: 0, z: 0 }, 1)],
    })
    const cloneApi = apiFor(enclosedDoc).api
    const page = geometry(cloneApi, { kind: 'geometry' })
    const cand = enclosedFor(page, 'clone-inner')
    cand.evidence.partAabb.min[0] = 999
    expect(enclosedFor(geometry(cloneApi, { kind: 'geometry' }), 'clone-inner').evidence.partAabb.min[0]).toBeCloseTo(-0.5, 6)
  })
})

// --- GLB canvas stubs (pattern from latheProfile.test.ts) -------------------
class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data)
    this.width = width; this.height = height
  }
}
class TestCanvasContext {
  private image: TestImageData | null = null
  translate(): void {}
  scale(): void {}
  putImageData(image: TestImageData): void { this.image = image }
  encode(): Uint8Array {
    if (!this.image) throw new Error('no image')
    return encodePng({ width: this.image.width, height: this.image.height, data: this.image.data, channels: 4, depth: 8 })
  }
}
class TestCanvas {
  width = 1; height = 1
  private readonly context = new TestCanvasContext()
  getContext(): TestCanvasContext { return this.context }
  toBlob(cb: (b: Blob | null) => void, _t?: string, _q?: number): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length); copy.set(bytes)
    cb(new Blob([copy], { type: 'image/png' }))
  }
}
class TestFileReader {
  result: ArrayBuffer | null = null
  onloadend: (() => void) | null = null
  readAsArrayBuffer(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => { this.result = buffer; this.onloadend?.() })
  }
}
beforeAll(() => {
  vi.stubGlobal('document', { createElement: (tag: string) => {
    if (tag !== 'canvas') throw new Error(`unexpected ${tag}`)
    return new TestCanvas()
  } })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close: () => {} }))
})
afterAll(() => { vi.unstubAllGlobals() })
