import * as THREE from 'three'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createPart,
  createProject,
  type Face,
  type Mesh,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
  type Vec3,
} from './document'
import { EditorSession } from './session'
import { createPartViewState, type PartViewState } from './editability'
import { decodeNormalMapPixels } from '../viewport/sceneObjects'
import { bakeNormalsKernel, type NormalBakeKernelRequest } from '../paint/normalBakeKernel'
import {
  commitNormalBakeCandidate,
  prepareNormalBakeCandidate,
  startNormalBakeAction,
} from './normalBakeAction'
import { NormalBakeJobRegistry } from './normalBakeJobs'
import { createLiveEditorApi } from '../scripting/liveEditorApi'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'

/**
 * 8ya.3 tests: shared/overlapping receiver UVs, isolated islands,
 * source-coverage eligibility, and atomic removal commits. Synthetic
 * fixtures only; no existing project files are touched.
 */

const PAGE = 32

function patternedPage(id = 'page', ownerPartId = 'receiver'): TextureRecord {
  const pixels = new Uint8Array(PAGE * PAGE * 4)
  for (let y = 0; y < PAGE; y += 1) {
    for (let x = 0; x < PAGE; x += 1) {
      const o = (y * PAGE + x) * 4
      pixels[o] = (x * 8) % 256
      pixels[o + 1] = (y * 8) % 256
      pixels[o + 2] = 120
      pixels[o + 3] = 255
    }
  }
  return { id, ownerPartId, width: PAGE, height: PAGE, pixels }
}

function quadPart(
  id: string,
  options?: {
    textureId?: string | null
    uvRect?: [number, number, number, number]
    offsetX?: number
  },
): PartRecord {
  const textureId = options?.textureId === undefined ? 'page' : options.textureId
  const [u0, v0, u1, v1] = options?.uvRect ?? [0, 0, 1, 1]
  const ox = options?.offsetX ?? 0
  const vertices = [
    { id: `${id}-v0`, position: { x: -1 + ox, y: -1, z: 0 } },
    { id: `${id}-v1`, position: { x: 1 + ox, y: -1, z: 0 } },
    { id: `${id}-v2`, position: { x: 1 + ox, y: 1, z: 0 } },
    { id: `${id}-v3`, position: { x: -1 + ox, y: 1, z: 0 } },
  ]
  const face: Face = textureId === null
    ? {
        id: `${id}-face`,
        vertexIds: vertices.map((v) => v.id),
        baseColor: [200, 30, 30, 255],
        textureId: null,
        slot: null,
        uvs: null,
      }
    : {
        id: `${id}-face`,
        vertexIds: vertices.map((v) => v.id),
        baseColor: [200, 30, 30, 255],
        textureId,
        slot: 0,
        uvs: [{ u: u0, v: v0 }, { u: u1, v: v0 }, { u: u1, v: v1 }, { u: u0, v: v1 }],
      }
  return createPart({
    id,
    name: id,
    transform: { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } },
    mesh: { vertices, faces: [face] },
  })
}

/** Open two-slope ridge; height above its base plane is `height`. */
function ridgePart(id: string, height = 0.08, baseZ = 0.02): PartRecord {
  const p = (name: string, x: number, y: number, z: number) => ({ id: `${id}-${name}`, position: { x, y, z } satisfies Vec3 })
  const a = p('a', -1, -1, baseZ); const b = p('b', 0, -1, baseZ + height); const c = p('c', 0, 1, baseZ + height)
  const d = p('d', -1, 1, baseZ); const e = p('e', 1, -1, baseZ); const f = p('e2', 1, 1, baseZ)
  const mesh: Mesh = {
    vertices: [a, b, c, d, e, f],
    faces: [
      { id: `${id}-left`, vertexIds: [a.id, b.id, c.id, d.id], baseColor: [90, 90, 200, 255], textureId: null, slot: null, uvs: null },
      { id: `${id}-right`, vertexIds: [b.id, e.id, f.id, c.id], baseColor: [90, 200, 90, 255], textureId: null, slot: null, uvs: null },
    ],
  }
  return createPart({
    id, name: id,
    transform: { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } },
    mesh,
  })
}

/** One part with a shallow west ridge (component 0) + a detached floater (component 1). */
function packedPart(id: string, withFloater: boolean): PartRecord {
  const v = (name: string, x: number, y: number, z: number) => ({ id: `${id}-${name}`, position: { x, y, z } satisfies Vec3 })
  const a = v('a', -1, -1, 0.02); const b = v('b', -0.5, -1, 0.1); const c = v('c', -0.5, 1, 0.1)
  const d = v('d', -1, 1, 0.02); const e = v('e', 0, -1, 0.02); const f = v('f', 0, 1, 0.02)
  const vertices = [a, b, c, d, e, f]
  const faces: Face[] = [
    { id: `${id}-w-left`, vertexIds: [a.id, b.id, c.id, d.id], baseColor: [90, 90, 200, 255], textureId: null, slot: null, uvs: null },
    { id: `${id}-w-right`, vertexIds: [b.id, e.id, f.id, c.id], baseColor: [90, 200, 90, 255], textureId: null, slot: null, uvs: null },
  ]
  if (withFloater) {
    const g = v('g', 9, -1, 5); const h = v('h', 10, -1, 5.08); const i = v('i', 10, 1, 5.08)
    const j = v('j', 9, 1, 5); const k = v('k', 11, -1, 5); const l = v('l', 11, 1, 5)
    vertices.push(g, h, i, j, k, l)
    faces.push(
      { id: `${id}-f-left`, vertexIds: [g.id, h.id, i.id, j.id], baseColor: [200, 90, 90, 255], textureId: null, slot: null, uvs: null },
      { id: `${id}-f-right`, vertexIds: [h.id, k.id, l.id, i.id], baseColor: [200, 90, 90, 255], textureId: null, slot: null, uvs: null },
    )
  }
  return createPart({
    id, name: id,
    transform: { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } },
    mesh: { vertices, faces },
  })
}

/** Closed beveled stud (8ya.4): base ±0.4 at baseZ, top ±topHalf at baseZ+height. */
function studPart(id: string, baseZ = 0.01, height = 0.1, topHalf = 0.25): PartRecord {
  const v = (name: string, x: number, y: number, z: number) => ({ id: `${id}-${name}`, position: { x, y, z } satisfies Vec3 })
  const b0 = v('b0', -0.4, -0.4, baseZ); const b1 = v('b1', 0.4, -0.4, baseZ)
  const b2 = v('b2', 0.4, 0.4, baseZ); const b3 = v('b3', -0.4, 0.4, baseZ)
  const t0 = v('t0', -topHalf, -topHalf, baseZ + height); const t1 = v('t1', topHalf, -topHalf, baseZ + height)
  const t2 = v('t2', topHalf, topHalf, baseZ + height); const t3 = v('t3', -topHalf, topHalf, baseZ + height)
  const face = (name: string, ids: string[]): Face => ({
    id: `${id}-${name}`, vertexIds: ids, baseColor: [90, 90, 200, 255], textureId: null, slot: null, uvs: null,
  })
  const mesh: Mesh = {
    vertices: [b0, b1, b2, b3, t0, t1, t2, t3],
    faces: [
      face('top', [t0.id, t1.id, t2.id, t3.id]),
      face('bottom', [b0.id, b3.id, b2.id, b1.id]),
      face('west', [b0.id, b3.id, t3.id, t0.id]),
      face('east', [b1.id, t1.id, t2.id, b2.id]),
      face('south', [b0.id, t0.id, t1.id, b1.id]),
      face('north', [b3.id, b2.id, t2.id, t3.id]),
    ],
  }
  return createPart({
    id, name: id,
    transform: { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } },
    mesh,
  })
}

/** Single quad facing DOWN (-Z) above the receiver (8ya.4 backface-only). */
function downPlatePart(id: string): PartRecord {
  const v = (name: string, x: number, y: number, z: number) => ({ id: `${id}-${name}`, position: { x, y, z } satisfies Vec3 })
  const a = v('a', -0.5, -0.5, 0.1); const b = v('b', -0.5, 0.5, 0.1)
  const c = v('c', 0.5, 0.5, 0.1); const d = v('d', 0.5, -0.5, 0.1)
  const mesh: Mesh = {
    vertices: [a, b, c, d],
    faces: [{ id: `${id}-down`, vertexIds: [a.id, b.id, c.id, d.id], baseColor: [200, 90, 90, 255], textureId: null, slot: null, uvs: null }],
  }
  return createPart({
    id, name: id,
    transform: { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } },
    mesh,
  })
}

/** Two stacked +Z plates, same footprint: lower (visible) + upper (occluded). */
function stackedPlatesPart(id: string): PartRecord {
  const v = (name: string, x: number, y: number, z: number) => ({ id: `${id}-${name}`, position: { x, y, z } satisfies Vec3 })
  const plate = (prefix: string, z: number) => {
    const a = v(`${prefix}a`, -0.5, -0.5, z); const b = v(`${prefix}b`, 0.5, -0.5, z)
    const c = v(`${prefix}c`, 0.5, 0.5, z); const d = v(`${prefix}d`, -0.5, 0.5, z)
    return {
      vertices: [a, b, c, d],
      face: { id: `${id}-${prefix}`, vertexIds: [a.id, b.id, c.id, d.id], baseColor: [90, 200, 90, 255], textureId: null, slot: null, uvs: null } as Face,
    }
  }
  const lower = plate('lower', 0.03)
  const upper = plate('upper', 0.09)
  const mesh: Mesh = {
    vertices: [...lower.vertices, ...upper.vertices],
    faces: [lower.face, upper.face],
  }
  return createPart({
    id, name: id,
    transform: { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } },
    mesh,
  })
}

function buildDocument(parts: PartRecord[]): ProjectDocument {
  return createProject({
    id: 'bake-shared-fixture',
    name: 'Bake shared fixture',
    parts,
    textures: [patternedPage()],
  })
}

function syncRunner() {
  return (request: NormalBakeKernelRequest) => ({
    promise: Promise.resolve(bakeNormalsKernel(request)),
    cancel: () => {},
  })
}
const SYNC_RUN = { runBake: syncRunner() }

async function flush(): Promise<void> {
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
}

function normalBytesOf(document: ProjectDocument, textureId: string): Uint8Array {
  const layer = document.textures.find((t) => t.id === textureId)!.normalMap!
  return layer.kind === 'png' ? layer.sourceBytes : new Uint8Array()
}

describe('shared pages (copy-page isolation)', () => {
  it('preserves the sharer page/livery exactly and bakes only the receiver copy', async () => {
    const sharer = quadPart('sharer', { offsetX: 6, uvRect: [0, 0, 0.5, 1] })
    const doc = buildDocument([quadPart('receiver'), ridgePart('source', 0.5, 0.04), sharer])
    const result = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['source'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const { candidate } = result
    const summary = candidate.summary.pages[0]!
    expect(summary.strategy).toBe('copy-page')
    expect(summary.sharedWithPartIds).toEqual(['sharer'])
    const original = candidate.document.textures.find((t) => t.id === 'page')!
    expect(original.pixels).toBe(doc.textures[0]!.pixels)
    expect(original.normalMap).toBeUndefined()
    const copy = candidate.document.textures.find((t) => t.id === summary.textureId)!
    expect([...copy.pixels]).toEqual([...doc.textures[0]!.pixels])
    expect(decodeNormalMapPixels(normalBytesOf(candidate.document, summary.textureId), PAGE, PAGE)).not.toBeNull()
    const sharerFace = candidate.document.parts.find((p) => p.id === 'sharer')!.mesh.faces[0]!
    expect(candidate.document.parts.find((p) => p.id === 'sharer')).toBe(sharer)
    expect(sharerFace.textureId).toBe('page')
  })

  it('save/reopen preserves the copied page, sharer page and baked layer', async () => {
    const sharer = quadPart('sharer', { offsetX: 6 })
    const doc = buildDocument([quadPart('receiver'), ridgePart('source', 0.5, 0.04), sharer])
    const result = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['source'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const reopened = decodeProjectArchive(encodeProjectArchive(result.candidate.document))
    const copyId = result.candidate.summary.pages[0]!.textureId
    const copyBefore = result.candidate.document.textures.find((t) => t.id === copyId)!
    const copyAfter = reopened.textures.find((t) => t.id === copyId)!
    expect([...copyAfter.pixels]).toEqual([...copyBefore.pixels])
    expect([...normalBytesOf(reopened, copyId)]).toEqual([...normalBytesOf(result.candidate.document, copyId)])
    const originalAfter = reopened.textures.find((t) => t.id === 'page')!
    expect([...originalAfter.pixels]).toEqual([...doc.textures[0]!.pixels])
    expect(originalAfter.normalMap).toBeUndefined()
  })

  it('commit+undo restores the pre-bake shared state exactly', async () => {
    const sharer = quadPart('sharer', { offsetX: 6 })
    const doc = buildDocument([quadPart('receiver'), ridgePart('source', 0.5, 0.04), sharer])
    const session = new EditorSession(doc)
    const prepared = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['source'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      revision: session.revision,
      generation: session.generation,
      ...SYNC_RUN,
    })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    expect(commitNormalBakeCandidate(session, prepared.candidate).applied).toBe(true)
    expect(session.document.textures.some((t) => t.id.endsWith('-bake-copy'))).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(doc)
  })
})

describe('overlapping receiver UVs', () => {
  it('allows equivalent overlap (coincident duplicate receivers)', async () => {
    const doc = buildDocument([
      quadPart('receiverA'),
      quadPart('receiverB'),
      ridgePart('source', 0.5, 0.04),
    ])
    const result = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['source'],
      receiverPartIds: ['receiverA', 'receiverB'],
      projectionDistance: 0.6,
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.candidate.summary.pages[0]!.strategy).toBe('reuse')
    expect(result.candidate.summary.receiverCoverage.equivalentOverlapTexels).toBeGreaterThan(0)
    expect(result.candidate.summary.receiverCoverage.conflictTexels).toBe(0)
  })

  it('isolates incompatible overlap onto padded islands with 1:1 colour and density', async () => {
    const doc = buildDocument([
      quadPart('receiverA', { uvRect: [0, 0, 1, 1] }),
      quadPart('receiverB', { uvRect: [0, 0, 0.5, 1] }),
      ridgePart('source', 0.5, 0.04),
    ])
    const result = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['source'],
      receiverPartIds: ['receiverA', 'receiverB'],
      projectionDistance: 0.6,
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const { candidate } = result
    const summary = candidate.summary.pages[0]!
    expect(summary.strategy).toBe('isolated-islands')
    expect(summary.texelDensityRatio).toBeCloseTo(1, 5)
    const sheet = candidate.document.textures.find((t) => t.id === summary.textureId)!
    expect(sheet.normalMap).toBeDefined()
    // 1:1 colour reprojection: B's island interior texels equal the
    // source page texels at the same relative footprint offset, and
    // stay disjoint from A's island.
    const faceB = candidate.document.parts.find((p) => p.id === 'receiverB')!.mesh.faces[0] as { uvs: Array<{ u: number; v: number }> }
    const faceA = candidate.document.parts.find((p) => p.id === 'receiverA')!.mesh.faces[0] as { uvs: Array<{ u: number; v: number }> }
    const bbox = (uvs: Array<{ u: number; v: number }>) => ({
      x0: Math.min(...uvs.map((u) => u.u)) * sheet.width,
      y0: Math.min(...uvs.map((u) => u.v)) * sheet.height,
      x1: Math.max(...uvs.map((u) => u.u)) * sheet.width,
      y1: Math.max(...uvs.map((u) => u.v)) * sheet.height,
    })
    const boxB = bbox(faceB.uvs)
    const boxA = bbox(faceA.uvs)
    const overlaps = !(boxB.x1 <= boxA.x0 || boxA.x1 <= boxB.x0 || boxB.y1 <= boxA.y0 || boxA.y1 <= boxB.y0)
    expect(overlaps).toBe(false)
    const source = doc.textures[0]!
    for (let dy = 2; dy < 6; dy += 1) {
      for (let dx = 2; dx < 8; dx += 1) {
        const sheetPx = (Math.floor(boxB.y0) + dy) * sheet.width + Math.floor(boxB.x0) + dx
        // B's source footprint starts at (0,0): relative offset is identity.
        const srcPx = dy * PAGE + dx
        expect([...sheet.pixels.subarray(sheetPx * 4, sheetPx * 4 + 4)])
          .toEqual([...source.pixels.subarray(srcPx * 4, srcPx * 4 + 4)])
      }
    }
    // No geometry change on receivers: vertex positions identical.
    for (const partId of ['receiverA', 'receiverB']) {
      const before = doc.parts.find((p) => p.id === partId)!
      const after = candidate.document.parts.find((p) => p.id === partId)!
      expect(after.mesh.vertices.map((v) => ({ ...v.position })))
        .toEqual(before.mesh.vertices.map((v) => ({ ...v.position })))
      expect(after.mesh.faces[0]!.vertexIds).toEqual(before.mesh.faces[0]!.vertexIds)
    }
    // Original page untouched (still referenced, no baked layer on it
    // unless a face remains — here both receivers were isolated).
    const original = candidate.document.textures.find((t) => t.id === 'page')!
    expect([...original.pixels]).toEqual([...source.pixels])
    expect(original.normalMap).toBeUndefined()
  })
})

describe('source coverage + removal eligibility', () => {
  it('marks a shallow low-profile ridge eligible with full coverage', async () => {
    const doc = buildDocument([quadPart('receiver'), ridgePart('shallow', 0.08, 0.02)])
    const result = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['shallow'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const row = result.candidate.summary.eligibility.parts[0]!
    expect(row.coverageRatio).toBeGreaterThanOrEqual(0.95)
    expect(row.eligible).toBe(true)
    expect(result.candidate.summary.eligibility.eligibleRemovalPartIds).toEqual(['shallow'])
    expect(result.candidate.summary.sourceCoverage.usedTriangles).toBeGreaterThan(0)
  })

  it('retains substantial-height / silhouette detail and reports reasons', async () => {
    const doc = buildDocument([quadPart('receiver'), ridgePart('tall', 1.5, 0.04)])
    const result = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['tall'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const row = result.candidate.summary.eligibility.parts[0]!
    expect(row.eligible).toBe(false)
    expect(row.reasons).toContain('substantial-height')
    expect(result.candidate.summary.eligibility.retainedPartIds).toEqual(['tall'])
  })

  it('examines each packed component: a detached floater retains the whole part', async () => {
    const doc = buildDocument([quadPart('receiver'), packedPart('packed', true)])
    const result = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['packed'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const row = result.candidate.summary.eligibility.parts[0]!
    expect(row.eligible).toBe(false)
    expect(row.componentCount).toBe(2)
    expect(row.ineligibleComponentCount).toBe(1)
    expect(row.reasons).toContain('out-of-range')
    const floater = row.components.find((c) => c.componentIndex === 1)!
    expect(floater.coverageRatio).toBe(0)
    expect(floater.reasons).toContain('missing-projection')
  })

  it('measures height from the curved receiver surface, not its centroid plane (hdf)', async () => {
    // Arched (∩) receiver: flat crown quad at z=2 flanked by slopes to
    // z=0. A shallow ridge flush on the crown is ~0.1 above the surface
    // but ~1 above the centroid plane (avg normal +Z, centroid z≈1.1),
    // so the old plane measure falsely reported substantial-height.
    const station = (name: string, x: number, z: number) => ({
      id: `arched-${name}`,
      position: { x, y: -1, z } satisfies Vec3,
    })
    const stations = [
      station('w0', -3, 0), station('w1', -1, 2),
      station('e0', 1, 2), station('e1', 3, 0),
    ]
    const top = stations.map((s) => ({ id: `${s.id}-top`, position: { ...s.position, y: 1 } }))
    const vertices = [...stations, ...top]
    const quad = (id: string, a: number, b: number, uv: [number, number, number, number]): Face => ({
      id,
      vertexIds: [stations[a]!.id, stations[b]!.id, top[b]!.id, top[a]!.id],
      baseColor: [180, 180, 180, 255],
      textureId: 'page',
      slot: 0,
      uvs: [
        { u: uv[0], v: uv[1] }, { u: uv[2], v: uv[1] },
        { u: uv[2], v: uv[3] }, { u: uv[0], v: uv[3] },
      ],
    })
    const receiver = createPart({
      id: 'arched', name: 'arched',
      transform: { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } },
      mesh: {
        vertices,
        faces: [
          quad('arched-west', 0, 1, [0, 0, 0.33, 1]),
          quad('arched-crown', 1, 2, [0.33, 0, 0.66, 1]),
          quad('arched-east', 2, 3, [0.66, 0, 1, 1]),
        ],
      },
    })
    const doc = buildDocument([receiver, ridgePart('crown-ridge', 0.08, 2.02)])
    const result = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['crown-ridge'],
      receiverPartIds: ['arched'],
      projectionDistance: 0.6,
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const row = result.candidate.summary.eligibility.parts[0]!
    expect(row.reasons).not.toContain('substantial-height')
    expect(row.eligible).toBe(true)
    expect(result.candidate.summary.eligibility.eligibleRemovalPartIds).toEqual(['crown-ridge'])
  })

  it('a fully covered packed part (no floater) is eligible', async () => {
    const doc = buildDocument([quadPart('receiver'), packedPart('packed', false)])
    const result = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['packed'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const row = result.candidate.summary.eligibility.parts[0]!
    expect(row.eligible).toBe(true)
  })
})

describe('receiver-facing projection eligibility (8ya.4)', () => {
  it('marks a proud shallow beveled stud eligible; underside stays hidden', async () => {
    const doc = buildDocument([quadPart('receiver'), studPart('stud')])
    const result = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['stud'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const row = result.candidate.summary.eligibility.parts[0]!
    expect(row.eligible).toBe(true)
    expect(row.coverageRatio).toBeGreaterThanOrEqual(0.95)
    // Underside/contact tris are hidden, not missing-projection.
    expect(row.hiddenTriangles).toBeGreaterThan(0)
    expect(row.visibleTriangles).toBeGreaterThan(0)
    expect(result.candidate.summary.sourceCoverage.visibleCoverageRatio).toBeGreaterThanOrEqual(0.95)
  })

  it('marks a proud stud on a curved (arched) receiver eligible', async () => {
    const station = (name: string, x: number, z: number) => ({
      id: `arched-${name}`,
      position: { x, y: -1, z } satisfies Vec3,
    })
    const stations = [
      station('w0', -3, 0), station('w1', -1, 2),
      station('e0', 1, 2), station('e1', 3, 0),
    ]
    const top = stations.map((s) => ({ id: `${s.id}-top`, position: { ...s.position, y: 1 } }))
    const vertices = [...stations, ...top]
    const quad = (id: string, a: number, b: number, uv: [number, number, number, number]): Face => ({
      id,
      vertexIds: [stations[a]!.id, stations[b]!.id, top[b]!.id, top[a]!.id],
      baseColor: [180, 180, 180, 255],
      textureId: 'page',
      slot: 0,
      uvs: [
        { u: uv[0], v: uv[1] }, { u: uv[2], v: uv[1] },
        { u: uv[2], v: uv[3] }, { u: uv[0], v: uv[3] },
      ],
    })
    const receiver = createPart({
      id: 'arched', name: 'arched',
      transform: { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } },
      mesh: {
        vertices,
        faces: [
          quad('arched-west', 0, 1, [0, 0, 0.33, 1]),
          quad('arched-crown', 1, 2, [0.33, 0, 0.66, 1]),
          quad('arched-east', 2, 3, [0.66, 0, 1, 1]),
        ],
      },
    })
    const doc = buildDocument([receiver, studPart('crown-stud', 2.01, 0.08)])
    const result = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['crown-stud'],
      receiverPartIds: ['arched'],
      projectionDistance: 0.6,
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const row = result.candidate.summary.eligibility.parts[0]!
    expect(row.eligible).toBe(true)
    expect(row.reasons).not.toContain('substantial-height')
  })

  it('accepts a taller template stud under the calibrated height rule, retains one just above it (8ya.4 product decision)', async () => {
    // PAGE receiver texelSize 0.0625, projDist 0.6: calibrated limit
    // max(0.8*0.6, 6*0.0625) = 0.48 (was max(0.3, 0.25) = 0.3).
    // Top at 0.42 passes; top at 0.52 retains substantial-height.
    const accepted = await prepareNormalBakeCandidate({
      document: buildDocument([quadPart('receiver'), studPart('tallish', 0.02, 0.4)]),
      sourcePartIds: ['tallish'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      ...SYNC_RUN,
    })
    expect(accepted.ok).toBe(true)
    if (!accepted.ok) return
    expect(accepted.candidate.summary.eligibility.parts[0]!.eligible).toBe(true)

    const retained = await prepareNormalBakeCandidate({
      document: buildDocument([quadPart('receiver'), studPart('over-limit', 0.02, 0.5)]),
      sourcePartIds: ['over-limit'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      ...SYNC_RUN,
    })
    expect(retained.ok).toBe(true)
    if (!retained.ok) return
    const row = retained.candidate.summary.eligibility.parts[0]!
    expect(row.eligible).toBe(false)
    expect(row.reasons).toContain('substantial-height')
  })

  it('retains a tall fin-like frustum (substantial height)', async () => {
    const doc = buildDocument([quadPart('receiver'), studPart('fin', 0.02, 1.2)])
    const result = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['fin'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const row = result.candidate.summary.eligibility.parts[0]!
    expect(row.eligible).toBe(false)
    expect(row.reasons).toContain('substantial-height')
  })

  it('retains a backface-only plate (no receiver-facing surface)', async () => {
    const doc = buildDocument([quadPart('receiver'), downPlatePart('down')])
    const result = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['down'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const row = result.candidate.summary.eligibility.parts[0]!
    expect(row.visibleTriangles).toBe(0)
    expect(row.eligible).toBe(false)
    expect(row.reasons).toContain('missing-projection')
  })

  it('measures height/sub-texel thresholds against the local receiver page density (8ya.4 follow-up)', async () => {
    // Coarse 8x8 page under the ridge (texelSize 0.25 -> height limit
    // max(0.48, 6*0.25=1.5) under the calibrated rule); a dense 32x32
    // receiver page elsewhere would pool the average texel size down
    // to ~0.086 (limit max(0.48, 6*0.086)~0.51) and falsely flag the
    // 0.58-high ridge substantial-height.
    const coarsePage: TextureRecord = {
      id: 'coarse', ownerPartId: 'coarse-receiver', width: 8, height: 8,
      pixels: new Uint8Array(8 * 8 * 4).fill(200),
    }
    const doc = createProject({
      id: 'bake-local-texel-fixture',
      name: 'Bake local texel fixture',
      parts: [
        quadPart('coarse-receiver', { textureId: 'coarse' }),
        quadPart('dense-receiver', { offsetX: 6 }),
        ridgePart('ridge', 0.56, 0.02),
      ],
      textures: [patternedPage(), coarsePage],
    })
    const result = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['ridge'],
      receiverPartIds: ['coarse-receiver', 'dense-receiver'],
      projectionDistance: 0.6,
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const row = result.candidate.summary.eligibility.parts[0]!
    expect(row.reasons).not.toContain('substantial-height')
    expect(row.eligible).toBe(true)
  })

  it('treats near-vertical stud walls as sub-texel projected slivers, not missing-projection (8ya.4 follow-up)', async () => {
    // Steep frustum (top ±0.38 over base ±0.4, height 0.1) on a coarse
    // 8x8 page: wall projected areas (~0.008) fall below a quarter of
    // the local texel (0.0625), so receiver rays cannot represent them
    // and they must not block eligibility; the flat top bakes cleanly.
    const coarsePage: TextureRecord = {
      id: 'coarse', ownerPartId: 'coarse-receiver', width: 8, height: 8,
      pixels: new Uint8Array(8 * 8 * 4).fill(200),
    }
    const doc = createProject({
      id: 'bake-sliver-fixture',
      name: 'Bake sliver fixture',
      parts: [
        quadPart('coarse-receiver', { textureId: 'coarse' }),
        studPart('steep-stud', 0.01, 0.1, 0.38),
      ],
      textures: [coarsePage],
    })
    const result = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['steep-stud'],
      receiverPartIds: ['coarse-receiver'],
      projectionDistance: 0.6,
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const row = result.candidate.summary.eligibility.parts[0]!
    expect(row.hiddenTriangles).toBeGreaterThan(0)
    expect(row.eligible).toBe(true)
  })

  it('does not let a fully occluded upper layer block an otherwise eligible part', async () => {
    const doc = buildDocument([quadPart('receiver'), stackedPlatesPart('stacked')])
    const result = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['stacked'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const row = result.candidate.summary.eligibility.parts[0]!
    expect(row.eligible).toBe(true)
    const occluded = row.components.find((c) => c.componentIndex === 1)!
    expect(occluded.visibleTriangles).toBe(0)
    expect(occluded.eligible).toBe(true)
  })
})

describe('atomic removal commits', () => {
  it('removes shallow scatter in the same commit as its maps; one undo restores all', async () => {
    const doc = buildDocument([quadPart('receiver'), ridgePart('shallow', 0.08, 0.02)])
    const session = new EditorSession(doc)
    const prepared = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['shallow'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      revision: session.revision,
      generation: session.generation,
      ...SYNC_RUN,
    })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    const commit = commitNormalBakeCandidate(session, prepared.candidate, { removePartIds: ['shallow'] })
    expect(commit.applied).toBe(true)
    if (commit.applied) expect(commit.removedPartIds).toEqual(['shallow'])
    expect(session.document.parts.map((p) => p.id)).toEqual(['receiver'])
    expect(session.document.textures[0]!.normalMap).toBeDefined()
    // Colour bytes preserved exactly through the removal commit.
    expect([...session.document.textures[0]!.pixels]).toEqual([...doc.textures[0]!.pixels])
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(doc)
    expect(session.document.parts.map((p) => p.id)).toContain('shallow')
    expect(session.document.textures[0]!.normalMap).toBeUndefined()
  })

  it('rejects removal of an ineligible part atomically and keeps the candidate usable', async () => {
    const doc = buildDocument([quadPart('receiver'), ridgePart('tall', 1.5, 0.04)])
    const session = new EditorSession(doc)
    const prepared = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['tall'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      revision: session.revision,
      generation: session.generation,
      ...SYNC_RUN,
    })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    const rejected = commitNormalBakeCandidate(session, prepared.candidate, { removePartIds: ['tall'] })
    expect(rejected.applied).toBe(false)
    expect(session.document).toBe(doc)
    expect(session.canUndo).toBe(false)
    // Partial bake: maps-only commit still works with the source retained.
    const mapsOnly = commitNormalBakeCandidate(session, prepared.candidate)
    expect(mapsOnly.applied).toBe(true)
    expect(session.document.parts.map((p) => p.id)).toContain('tall')
    expect(session.document.textures[0]!.normalMap).toBeDefined()
  })

  it('partial bake: eligible part removed, ineligible part retained, in one commit', async () => {
    const doc = buildDocument([
      quadPart('receiver'),
      ridgePart('shallow', 0.08, 0.02),
      ridgePart('tall', 1.5, 0.04),
    ])
    const session = new EditorSession(doc)
    const result = await startNormalBakeAction({
      session,
      sourcePartIds: ['shallow', 'tall'],
      receiverPartIds: ['receiver'],
      projectionDistance: 1.6,
      removePartIds: ['shallow'],
      ...SYNC_RUN,
    }).promise
    expect(result.applied).toBe(true)
    expect(session.document.parts.map((p) => p.id)).toEqual(['receiver', 'tall'])
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(doc)
  })

  it('replaying a removal commit does not double-apply', async () => {
    const doc = buildDocument([quadPart('receiver'), ridgePart('shallow', 0.08, 0.02)])
    const session = new EditorSession(doc)
    const prepared = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['shallow'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      revision: session.revision,
      generation: session.generation,
      ...SYNC_RUN,
    })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    expect(commitNormalBakeCandidate(session, prepared.candidate, { removePartIds: ['shallow'] }).applied).toBe(true)
    const revision = session.revision
    const replay = commitNormalBakeCandidate(session, prepared.candidate, { removePartIds: ['shallow'] })
    expect(replay.applied).toBe(false)
    expect(session.revision).toBe(revision)
  })

  it('refuses removal when the part became locked between prepare and commit (registry)', async () => {
    const doc = buildDocument([quadPart('receiver'), ridgePart('shallow', 0.08, 0.02)])
    const session = new EditorSession(doc)
    let viewState: PartViewState | undefined = createPartViewState()
    const registry = new NormalBakeJobRegistry({
      session,
      runBake: syncRunner(),
      getViewState: () => viewState,
    })
    const revision = session.revision
    const started = registry.handle({
      action: 'start', baseRevision: revision,
      sourcePartIds: ['shallow'], receiverPartIds: ['receiver'], projectionDistance: 0.6,
    })
    expect(started.ok).toBe(true)
    await flush()
    const status = registry.handle({ action: 'status', jobId: started.jobId })
    expect(status.status).toBe('ready')
    viewState = createPartViewState({ lockedPartIds: ['shallow'] })
    const locked = registry.handle({
      action: 'commit', candidateId: status.candidateId, baseRevision: revision, removePartIds: ['shallow'],
    })
    expect(locked.ok).toBe(false)
    expect(locked.code).toBe('ineligible-removal')
    expect(session.document).toBe(doc)
    expect(session.canUndo).toBe(false)
    expect(registry.handle({ action: 'status', jobId: started.jobId }).status).toBe('ready')
    viewState = createPartViewState()
    const committed = registry.handle({
      action: 'commit', candidateId: status.candidateId, baseRevision: revision, removePartIds: ['shallow'],
    })
    expect(committed.ok).toBe(true)
    expect(committed.removedPartIds).toEqual(['shallow'])
    expect(session.document.parts.map((p) => p.id)).toEqual(['receiver'])
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(doc)
    registry.dispose()
  })

  it('registry commit with removals publishes one revision and replays', async () => {
    const doc = buildDocument([quadPart('receiver'), ridgePart('shallow', 0.08, 0.02)])
    const session = new EditorSession(doc)
    const registry = new NormalBakeJobRegistry({ session, runBake: syncRunner() })
    const revision = session.revision
    const started = registry.handle({
      action: 'start', baseRevision: revision,
      sourcePartIds: ['shallow'], receiverPartIds: ['receiver'], projectionDistance: 0.6,
    })
    await flush()
    const status = registry.handle({ action: 'status', jobId: started.jobId })
    const summary = status.summary as { eligibility: { eligibleRemovalPartIds: string[]; parts: Array<{ reasons: string[] }> } }
    expect(summary.eligibility.eligibleRemovalPartIds).toEqual(['shallow'])
    const args = {
      action: 'commit', candidateId: status.candidateId, baseRevision: revision, removePartIds: ['shallow'],
    }
    const first = registry.handle(args)
    expect(first.ok).toBe(true)
    expect(session.revision).toBe(revision + 1)
    const second = registry.handle(args)
    expect(second.replayed).toBe(true)
    expect(session.revision).toBe(revision + 1)
    registry.dispose()
  })
})

describe('desktop/MCP parity', () => {
  it('live-API (MCP) and direct action (desktop) commits produce identical normal bytes with removals', async () => {
    const build = () => buildDocument([quadPart('receiver'), ridgePart('shallow', 0.08, 0.02)])
    // MCP-shaped path through the live API registry.
    const mcpSession = new EditorSession(build())
    const api = createLiveEditorApi({ session: mcpSession, bake: { runBake: syncRunner() } })
    const mcpRevision = mcpSession.revision
    const started = api.bakeSurfaceNormals({
      action: 'start', baseRevision: mcpRevision,
      sourcePartIds: ['shallow'], receiverPartIds: ['receiver'], projectionDistance: 0.6,
    })
    await flush()
    const status = api.bakeSurfaceNormals({ action: 'status', jobId: started.jobId })
    const mcpCommit = api.bakeSurfaceNormals({
      action: 'commit', candidateId: status.candidateId, baseRevision: mcpRevision, removePartIds: ['shallow'],
    })
    expect(mcpCommit.ok).toBe(true)
    const mcpBytes = normalBytesOf(mcpSession.document, 'page')

    // Desktop direct-action path.
    const desktopSession = new EditorSession(build())
    const desktopResult = await startNormalBakeAction({
      session: desktopSession,
      sourcePartIds: ['shallow'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      removePartIds: ['shallow'],
      ...SYNC_RUN,
    }).promise
    expect(desktopResult.applied).toBe(true)
    const desktopBytes = normalBytesOf(desktopSession.document, 'page')
    expect([...desktopBytes]).toEqual([...mcpBytes])
    expect(desktopSession.document.parts.map((p) => p.id)).toEqual(mcpSession.document.parts.map((p) => p.id))
  })
})

/** Minimal renderer stub (pattern from normalBakeApi.test.ts). */
class StubRenderer {
  readonly partIds = new Set<string>()
  setPixelRatio(): void {}
  setSize(): void {}
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}
  render(scene: THREE.Scene): void {
    scene.updateMatrixWorld(true)
    scene.traverse((object) => {
      if (object instanceof THREE.Mesh && object.userData.partId !== undefined) {
        this.partIds.add(object.userData.partId as string)
      }
    })
  }
  readRenderTargetPixels(_t: unknown, _x: number, _y: number, width: number, height: number, out: Uint8Array): void {
    for (let i = 0; i < width * height; i += 1) {
      out[i * 4] = 90; out[i * 4 + 1] = 80; out[i * 4 + 2] = 70; out[i * 4 + 3] = 255
    }
  }
  dispose(): void {}
  forceContextLoss(): void {}
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('candidate comparison render with removePartIds', () => {
  it('hides only eligible proposed removals and echoes them; ineligible ids fail typed', async () => {
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
        return {}
      },
    })
    const doc = buildDocument([quadPart('receiver'), ridgePart('shallow', 0.08, 0.02)])
    const session = new EditorSession(doc)
    const renderer = new StubRenderer()
    const api = createLiveEditorApi({
      session,
      bake: { runBake: syncRunner() },
      renderOptions: { rendererFactory: () => renderer as unknown as THREE.WebGLRenderer },
    })
    const revision = session.revision
    const started = api.bakeSurfaceNormals({
      action: 'start', baseRevision: revision,
      sourcePartIds: ['shallow'], receiverPartIds: ['receiver'], projectionDistance: 0.6,
    })
    await flush()
    const status = api.bakeSurfaceNormals({ action: 'status', jobId: started.jobId })
    const candidateId = status.candidateId as string

    const rendered = await api.renderScene({
      baseRevision: revision,
      width: 16,
      height: 16,
      bakeCandidateId: candidateId,
      removePartIds: ['shallow'],
    })
    expect(rendered.ok).toBe(true)
    if (!rendered.ok) return
    expect(rendered.removedPartIds).toEqual(['shallow'])
    expect(rendered.hiddenPartIds).toEqual(['shallow'])
    expect(renderer.partIds.has('shallow')).toBe(false)
    expect(renderer.partIds.has('receiver')).toBe(true)
    expect(session.document).toBe(doc)

    const bad = await api.renderScene({
      baseRevision: revision,
      width: 16,
      height: 16,
      bakeCandidateId: candidateId,
      removePartIds: ['receiver'],
    })
    expect(bad).toMatchObject({ ok: false, code: 'invalid-arguments' })
  })
})

describe('bounds', () => {
  it('isolated-island bake still respects the output-texel budget', async () => {
    const doc = buildDocument([
      quadPart('receiverA', { uvRect: [0, 0, 1, 1] }),
      quadPart('receiverB', { uvRect: [0, 0, 0.5, 1] }),
      ridgePart('source', 0.5, 0.04),
    ])
    const result = await prepareNormalBakeCandidate({
      document: doc,
      sourcePartIds: ['source'],
      receiverPartIds: ['receiverA', 'receiverB'],
      projectionDistance: 0.6,
      limits: { maxOutputTexels: 64 },
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('budget-exceeded')
  })
})
