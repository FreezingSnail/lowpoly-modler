import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  assertValidProjectDocument,
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type TextureRecord,
  type Vec3,
} from './document'
import { createBoxMesh } from './primitives'
import { EditorSession } from './session'
import {
  MAX_DUPLICATE_ALONG_AXIS_EXPANDED_NODES,
  MAX_DUPLICATE_ALONG_AXIS_TOTAL,
  duplicateAlongAxis,
  duplicateAlongAxisEdit,
  duplicateAlongAxisExpansion,
  mirrorCounterpart,
  mirrorCounterpartEdit,
  type MirrorAxis,
} from './copyPart'
import { createClip, setKey } from './animationEdits'
import { captureSharedRig } from './sharedRig'
import { createPartWorldMatrix } from '../viewport/meshGeometry'

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }

function partWithTexture(id: string, name: string, parentGroupId: string | null, position: Vec3): { part: PartRecord; texture: TextureRecord } {
  const mesh = createBoxMesh({ idPrefix: id })
  const first = mesh.faces[0]
  const mapped: MappedFace = {
    id: first.id, vertexIds: [...first.vertexIds], baseColor: first.baseColor,
    textureId: `${id}-tex`, slot: 0,
    uvs: [{ u: 0.05, v: 0.1 }, { u: 0.95, v: 0.1 }, { u: 0.95, v: 0.9 }, { u: 0.05, v: 0.9 }],
  }
  return {
    part: createPart({
      id, name, parentGroupId,
      transform: { ...createIdentityTransform(), position },
      mesh: { vertices: mesh.vertices, faces: [mapped, ...mesh.faces.slice(1)] },
    }),
    texture: {
      id: `${id}-tex`, ownerPartId: id, width: 2, height: 2,
      pixels: Uint8Array.of(255, 255, 255, 255, 255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255),
    },
  }
}

function rowDocument(): ProjectDocument {
  const outer = createGroup({
    id: 'group-outer', name: 'Outer',
    transform: {
      ...createIdentityTransform(),
      position: { x: 3, y: 0, z: 0 },
      rotation: { x: 0, y: Math.sin(Math.PI / 4), z: 0, w: Math.cos(Math.PI / 4) },
      scale: { x: 2, y: 1, z: 1 },
    },
  })
  const leg = createGroup({
    id: 'group-leg-left', name: 'Leg Left', parentGroupId: 'group-outer',
    transform: { ...createIdentityTransform(), position: { x: 1, y: 2, z: 0 } },
  })
  const { part, texture } = partWithTexture('part-wheel', 'Wheel Left', 'group-leg-left', { x: 0.5, y: 0, z: 0 })
  return createProject({ id: 'p', name: 'P', groups: [outer, leg], parts: [part], textures: [texture] })
}

function findPart(doc: ProjectDocument, id: string): PartRecord {
  const part = doc.parts.find((p) => p.id === id)
  if (!part) throw new Error(`missing ${id}`)
  return part
}

function worldPos(doc: ProjectDocument, id: string): THREE.Vector3 {
  const e = createPartWorldMatrix(findPart(doc, id), doc).elements
  return new THREE.Vector3(e[12], e[13], e[14])
}

function expectOutwardWinding(doc: ProjectDocument, id: string): void {
  const part = findPart(doc, id)
  const world = createPartWorldMatrix(part, doc)
  const pos = new Map(part.mesh.vertices.map((v) => [v.id, new THREE.Vector3(v.position.x, v.position.y, v.position.z).applyMatrix4(world)]))
  const center = new THREE.Vector3()
  for (const p of pos.values()) center.add(p)
  center.divideScalar(pos.size)
  for (const face of part.mesh.faces) {
    const c = face.vertexIds.map((vid) => pos.get(vid)!)
    const normal = new THREE.Vector3().subVectors(c[1], c[0]).cross(new THREE.Vector3().subVectors(c[2], c[0]))
    const tri = new THREE.Vector3().add(c[0]).add(c[1]).add(c[2]).divideScalar(3)
    expect(normal.dot(tri.sub(center))).toBeGreaterThan(0)
  }
}

describe('duplicateAlongAxis (X9)', () => {
  it('creates a spaced row of 3+ in one call, source untouched', () => {
    const start = rowDocument()
    const before = structuredClone(start.parts[0])
    const result = duplicateAlongAxis(start, 'part-wheel', { axis: 'z', spacing: 1.25, count: 4 })
    assertValidProjectDocument(result.document)
    expect(result.copiedRootIds).toHaveLength(3)
    expect(findPart(result.document, 'part-wheel')).toEqual(before)
    result.copiedRootIds.forEach((id, i) => {
      expect(findPart(result.document, id).position.z).toBeCloseTo(0 + (i + 1) * 1.25)
      expect(findPart(result.document, id).position.x).toBe(0.5)
    })
    expect(new Set(result.copiedRootIds).size).toBe(3)
  })

  it('negative spacing extends the row opposite', () => {
    const result = duplicateAlongAxis(rowDocument(), 'part-wheel', { axis: 'x', spacing: -2, count: 3 })
    expect(result.copiedRootIds.map((id) => findPart(result.document, id).position.x)).toEqual([-1.5, -3.5])
  })

  it('rejects invalid counts and spacing', () => {
    const doc = rowDocument()
    for (const count of [0, -1, 1.5, Number.NaN, MAX_DUPLICATE_ALONG_AXIS_TOTAL + 1]) {
      expect(() => duplicateAlongAxis(doc, 'part-wheel', { axis: 'x', spacing: 1, count })).toThrow(/count/)
    }
    for (const spacing of [0, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => duplicateAlongAxis(doc, 'part-wheel', { axis: 'x', spacing, count: 2 })).toThrow(/spacing/)
    }
    expect(duplicateAlongAxis(doc, 'part-wheel', { axis: 'x', spacing: 1, count: 1 }).document).toBe(doc)
    expect(() => duplicateAlongAxis(doc, 'part-wheel', { axis: 'q' as MirrorAxis, spacing: 1, count: 2 })).toThrow(/axis/)
  })

  it('group row composes under a rotated, non-uniformly scaled parent', () => {
    const start = rowDocument()
    const result = duplicateAlongAxis(start, 'group-leg-left', { axis: 'y', spacing: 0.5, count: 3 })
    expect(result.copiedRootIds).toHaveLength(2)
    // Local step is exact in the outer group's space...
    expect(result.document.groups.find((g) => g.id === result.copiedRootIds[0])!.position.y).toBe(2.5)
    // ...and the world offset is the parent transform applied to it:
    // outer rotationY90 maps +Y to +Y, scaleY=1, so delta is +0.5Y exactly.
    const src = worldPos(start, 'part-wheel')
    const copy = worldPos(result.document, result.copiedRootIds[0] + '-part-wheel')
    expect(copy.y - src.y).toBeCloseTo(0.5, 9)
    expect(copy.x - src.x).toBeCloseTo(0, 9)
    expect(copy.z - src.z).toBeCloseTo(0, 9)
  })

  it('copies get independent owned textures; mutating a copy leaves the source unchanged', () => {
    const start = rowDocument()
    const result = duplicateAlongAxis(start, 'part-wheel', { axis: 'x', spacing: 1, count: 2 })
    const copy = findPart(result.document, result.copiedRootIds[0])
    const copyTex = result.document.textures.find((t) => t.id === (copy.mesh.faces[0] as MappedFace).textureId)!
    expect(copyTex.id).not.toBe('part-wheel-tex')
    expect(copyTex.ownerPartId).toBe(copy.id)
    copyTex.pixels[0] = 7
    expect(result.document.textures.find((t) => t.id === 'part-wheel-tex')!.pixels[0]).toBe(255)
    expect(start.textures[0].pixels[0]).toBe(255)
  })

  it('rejects locked nodes when a lock set is supplied', () => {
    expect(() => duplicateAlongAxis(rowDocument(), 'part-wheel', {
      axis: 'x', spacing: 1, count: 2, lockedNodeIds: new Set(['part-wheel']),
    })).toThrow(/locked/)
  })

  it('rejects keyed sources instead of silently dropping keys', () => {
    const other = partWithTexture('part-other', 'Other', null, { x: 9, y: 0, z: 0 })
    const base: ProjectDocument = {
      ...rowDocument(),
      parts: [...rowDocument().parts, other.part],
      textures: [...rowDocument().textures, other.texture],
    }
    let doc = createClip(base, { id: 'clip-1', name: 'C', endFrame: 24 })
    doc = setKey(doc, 'clip-1', 'part-wheel', { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: IDENTITY })
    expect(() => duplicateAlongAxis(doc, 'part-wheel', { axis: 'x', spacing: 1, count: 2 })).toThrow(/authored keys.*does not copy animation/)
    expect(() => mirrorCounterpart(doc, 'part-wheel', 'x')).toThrow(/authored keys/)
    // A key on an unrelated node does NOT block: copy is made, key untouched.
    let doc2 = createClip(base, { id: 'clip-1', name: 'C', endFrame: 24 })
    doc2 = setKey(doc2, 'clip-1', 'part-other', { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: IDENTITY })
    const ok = duplicateAlongAxis(doc2, 'part-wheel', { axis: 'x', spacing: 1, count: 2 })
    expect(ok.copiedRootIds).toHaveLength(1)
    expect(ok.document.clips[0].tracks.map((t) => t.nodeId)).toEqual(['part-other'])
  })

  it('rejects a keyed group itself (group track) as source', () => {
    let doc = createClip(rowDocument(), { id: 'clip-1', name: 'C', endFrame: 24 })
    doc = setKey(doc, 'clip-1', 'group-leg-left', { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: IDENTITY })
    expect(() => duplicateAlongAxis(doc, 'group-leg-left', { axis: 'x', spacing: 1, count: 2 })).toThrow(/authored keys/)
    expect(() => mirrorCounterpart(doc, 'group-leg-left', 'x')).toThrow(/authored keys/)
  })

  it('rejects Shared Rig members/ancestors and copies no control ids (M1)', () => {
    const doc = captureSharedRig(rowDocument(), 'group-outer', 'rig')
    expect(doc.sharedRig?.controls.map((c) => c.groupId)).toContain('group-leg-left')
    expect(() => duplicateAlongAxis(doc, 'group-leg-left', { axis: 'x', spacing: 1, count: 2 })).toThrow(/Shared Rig/)
    expect(() => mirrorCounterpart(doc, 'group-outer', 'x')).toThrow(/Shared Rig/)
    // Part source under control group-leg-left (ancestor, not subtree): rejected.
    expect(() => duplicateAlongAxis(doc, 'part-wheel', { axis: 'x', spacing: 1, count: 2 })).toThrow(/ancestor group .* is (a Shared Rig control|the Shared Rig root)/)
    expect(() => mirrorCounterpart(doc, 'part-wheel', 'x')).toThrow(/Shared Rig/)
    // Part source under the rig root via a non-control branch is also an ancestor case:
    const doc2 = captureSharedRig(
      { ...rowDocument(), parts: [...rowDocument().parts, createPart({ id: 'part-direct', name: 'Direct', parentGroupId: 'group-outer', mesh: createBoxMesh({ idPrefix: 'direct' }) })] },
      'group-outer', 'rig',
    )
    expect(() => duplicateAlongAxis(doc2, 'part-direct', { axis: 'x', spacing: 1, count: 2 })).toThrow(/Shared Rig root/)
  })

  it('rejects locked ancestors and locked descendants (M1)', () => {
    expect(() => duplicateAlongAxis(rowDocument(), 'part-wheel', {
      axis: 'x', spacing: 1, count: 2, lockedNodeIds: new Set(['group-outer']),
    })).toThrow(/ancestor group "group-outer" is locked/)
    expect(() => mirrorCounterpart(rowDocument(), 'part-wheel', 'x', { lockedNodeIds: new Set(['group-leg-left']) })).toThrow(/ancestor group "group-leg-left" is locked/)
    // Locked descendant inside a group source.
    expect(() => duplicateAlongAxis(rowDocument(), 'group-leg-left', {
      axis: 'x', spacing: 1, count: 2, lockedNodeIds: new Set(['part-wheel']),
    })).toThrow(/node "part-wheel" is locked/)
  })

  it('expansion preview math and expanded-node cap (M2)', () => {
    const doc = rowDocument()
    expect(duplicateAlongAxisExpansion(doc, 'part-wheel', 4)).toEqual({
      sourceNodes: 1, sourceFaces: 6, newRoots: 3, newNodes: 3, newFaces: 18,
    })
    expect(duplicateAlongAxisExpansion(doc, 'group-leg-left', 3)).toEqual({
      sourceNodes: 2, sourceFaces: 6, newRoots: 2, newNodes: 4, newFaces: 12,
    })
    expect(() => duplicateAlongAxisExpansion(doc, 'part-wheel', 0)).toThrow(/count/)

    // Huge group × 64 exceeds the expanded-node cap; a smaller row is fine.
    const bigGroup = createGroup({ id: 'group-big', name: 'Big' })
    const tri = (id: string) => createPart({
      id, name: id, parentGroupId: 'group-big',
      mesh: {
        vertices: [
          { id: `${id}-v0`, position: { x: 0, y: 0, z: 0 } },
          { id: `${id}-v1`, position: { x: 1, y: 0, z: 0 } },
          { id: `${id}-v2`, position: { x: 0, y: 1, z: 0 } },
        ],
        faces: [{
          id: `${id}-f0`, vertexIds: [`${id}-v0`, `${id}-v1`, `${id}-v2`],
          baseColor: [200, 180, 160, 255] as [number, number, number, number],
          textureId: null, slot: null, uvs: null,
        }],
      },
    })
    const bigDoc = createProject({
      id: 'big', name: 'Big',
      groups: [bigGroup],
      parts: Array.from({ length: 66 }, (_, i) => tri(`part-big-${i}`)),
    })
    // 67 source nodes × 63 copies = 4221 > cap.
    expect(() => duplicateAlongAxis(bigDoc, 'group-big', { axis: 'x', spacing: 1, count: 64 })).toThrow(
      new RegExp(`exceeding the cap of ${MAX_DUPLICATE_ALONG_AXIS_EXPANDED_NODES} expanded nodes`),
    )
    const small = duplicateAlongAxis(bigDoc, 'group-big', { axis: 'x', spacing: 1, count: 2 })
    expect(small.copiedRootIds).toHaveLength(1)
  })

  it('rejects non-finite stepped positions before building (LOW)', () => {
    expect(() => duplicateAlongAxis(rowDocument(), 'part-wheel', { axis: 'x', spacing: 1e308, count: 64 })).toThrow(/stepped position.*not finite/)
    expect(() => duplicateAlongAxis(rowDocument(), 'group-leg-left', { axis: 'x', spacing: 1e308, count: 64 })).toThrow(/stepped position.*not finite/)
  })

  it('claims descendant ids deterministically on collision (M3)', () => {
    const rootBase = 'group-leg-left-along-x-1'
    const derivedPart = `${rootBase}-part-wheel`
    const blocker = createPart({
      id: derivedPart, name: 'Blocker', parentGroupId: 'group-outer',
      mesh: createBoxMesh({ idPrefix: 'blocker' }),
    })
    const doc: ProjectDocument = { ...rowDocument(), parts: [...rowDocument().parts, blocker] }
    const result = duplicateAlongAxis(doc, 'group-leg-left', { axis: 'x', spacing: 1, count: 2 })
    expect(result.copiedRootIds).toEqual([rootBase])
    const copied = result.document.parts.find((p) => p.name === 'Wheel Left copy')!
    expect(copied.id).toBe(`${derivedPart}-2`)
    assertValidProjectDocument(result.document)
    // Source id itself ending like a generated row id just works.
    const suffixed = rowDocument()
    const renamed: ProjectDocument = {
      ...suffixed,
      parts: suffixed.parts.map((p) => ({ ...p, id: 'wheel-along-x-1' })),
      textures: suffixed.textures.map((t) => ({ ...t, ownerPartId: 'wheel-along-x-1' })),
    }
    const again = duplicateAlongAxis(renamed, 'wheel-along-x-1', { axis: 'x', spacing: 1, count: 2 })
    expect(again.copiedRootIds).toEqual(['wheel-along-x-1-along-x-1'])
  })

  it('mirror claims descendant ids on collision incl. explicit prefix (M3)', () => {
    const derivedPart = 'group-leg-left-mirror-x-part-wheel'
    const blocker = createPart({
      id: derivedPart, name: 'Blocker', parentGroupId: 'group-outer',
      mesh: createBoxMesh({ idPrefix: 'blocker2' }),
    })
    const doc: ProjectDocument = { ...rowDocument(), parts: [...rowDocument().parts, blocker] }
    const result = mirrorCounterpart(doc, 'group-leg-left', 'x')
    expect(result.partIdBySourceId.get('part-wheel')).toBe(`${derivedPart}-2`)
    assertValidProjectDocument(result.document)
    // Explicit prefix that already names a node degrades instead of throwing.
    const explicit = mirrorCounterpart(rowDocument(), 'group-leg-left', 'x', { idPrefix: 'group-outer' })
    expect(explicit.nodeId).toBe('group-outer-2')
    assertValidProjectDocument(explicit.document)
  })

  it('whole row is one undo step; editing one copy leaves source and siblings unchanged', () => {
    const start = rowDocument()
    const session = new EditorSession(start)
    expect(session.apply(duplicateAlongAxisEdit('part-wheel', { axis: 'x', spacing: 2, count: 3 }))).toBe(true)
    expect(session.document.parts).toHaveLength(3)
    const rows = session.document.parts.map((p) => p.id)
    // Move only the first copy.
    expect(session.apply((current) => ({
      ...current,
      parts: current.parts.map((p) => p.id === rows[1] ? { ...p, position: { ...p.position, y: 9 } } : p),
    }))).toBe(true)
    expect(findPart(session.document, rows[0]).position).toEqual(start.parts[0].position)
    // Document order is [source, step2, step1]: each copy inserts after the source.
    expect(findPart(session.document, rows[2]).position.x).toBeCloseTo(2.5)
    expect(session.undo()).toBe(true) // undo the move
    expect(session.undo()).toBe(true) // undo the whole row at once
    expect(session.document).toBe(start)
  })
})

describe('mirrorCounterpart (X9)', () => {
  it.each(['x', 'y', 'z'] as const)('mirrors across the %s plane with outward winding', (axis) => {
    const start = rowDocument()
    const before = structuredClone(start.parts[0])
    const result = mirrorCounterpart(start, 'part-wheel', axis)
    assertValidProjectDocument(result.document)
    expect(findPart(result.document, 'part-wheel')).toEqual(before)
    const copy = findPart(result.document, result.nodeId)
    const expected = { x: 0.5, y: 0, z: 0 }
    expected[axis] = -expected[axis]
    expect(copy.position).toEqual(expected)
    expect(copy.name).toBe('Wheel Left mirror') // existing naming convention; side wording preserved
    expectOutwardWinding(result.document, result.nodeId)
  })

  it('mirrors a group subtree to the other side as one undo step', () => {
    const start = rowDocument()
    const session = new EditorSession(start)
    expect(session.apply(mirrorCounterpartEdit('group-leg-left', 'x'))).toBe(true)
    const mirrored = session.document.groups.find((g) => g.name === 'Leg Left mirror')!
    expect(mirrored.position.x).toBe(-1)
    expect(mirrored.position.y).toBe(2)
    const mirroredPart = session.document.parts.find((p) => p.name === 'Wheel Left mirror')!
    expectOutwardWinding(session.document, mirroredPart.id)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('rejects locked sources', () => {
    expect(() => mirrorCounterpart(rowDocument(), 'part-wheel', 'x', { lockedNodeIds: new Set(['part-wheel']) })).toThrow(/locked/)
  })

  it('demo: row of 3+, mirror to other side, edit one copy only', () => {
    const start = rowDocument()
    const row = duplicateAlongAxis(start, 'part-wheel', { axis: 'z', spacing: 1.5, count: 3 })
    const mirrored = mirrorCounterpart(row.document, 'part-wheel', 'x')
    const moved = {
      ...mirrored.document,
      parts: mirrored.document.parts.map((p) => p.id === row.copiedRootIds[0] ? { ...p, position: { ...p.position, y: 5 } } : p),
    }
    expect(findPart(moved, 'part-wheel').position).toEqual({ x: 0.5, y: 0, z: 0 })
    expect(findPart(moved, row.copiedRootIds[1]).position.y).toBe(0)
    expect(findPart(moved, mirrored.nodeId).position.y).toBe(0)
    expect(findPart(moved, row.copiedRootIds[0]).position.y).toBe(5)
  })
})
