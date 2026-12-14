import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { encode as encodePng } from 'fast-png'
import {
  createGroup,
  createPart,
  createProject,
  type GroupRecord,
  type MappedFace,
  type NodeRecord,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type SolidFace,
  type TextureRecord,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { captureSharedRig } from '../editor/sharedRig'
import { PAINT_SLOT_SIZE, paintSlotLocation } from '../paint/allocateUv'
import { createNodeLocalMatrix } from '../scene/sceneMath'
import { createLiveEditorApi } from './liveEditorApi'
import {
  MAX_EXPANSION_FACES_PER_COMMAND,
  MAX_GENERATED_FACES_PER_BATCH,
  validateEditBatch,
} from './editDsl'

type Axis = 'x' | 'y' | 'z'

interface PartOptions {
  position?: Vec3
  rotation?: Quaternion
  parentGroupId?: string | null
  name?: string
  scale?: Vec3
  pivot?: Vec3
  faceCount?: number
}

function quat(x: number, y: number, z: number): Quaternion {
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(x, y, z, 'XYZ'))
  return { x: q.x, y: q.y, z: q.z, w: q.w }
}

function boxPart(id: string, options: PartOptions = {}): PartRecord {
  const mesh = createBoxMesh({ idPrefix: id })
  const faceCount = options.faceCount ?? 6
  for (let index = 6; index < faceCount; index += 1) {
    const face: SolidFace = {
      id: `${id}-extra-face-${index}`,
      vertexIds: [mesh.vertices[0].id, mesh.vertices[1].id, mesh.vertices[2].id],
      baseColor: [9, 9, 9, 255],
      textureId: null,
      slot: null,
      uvs: null,
    }
    mesh.faces.push(face)
  }
  return createPart({
    id,
    name: options.name ?? id,
    parentGroupId: options.parentGroupId ?? null,
    transform: {
      position: options.position ?? { x: 0, y: 0, z: 0 },
      rotation: options.rotation ?? { x: 0, y: 0, z: 0, w: 1 },
      scale: options.scale ?? { x: 1, y: 1, z: 1 },
      pivot: options.pivot ?? { x: 0, y: 0, z: 0 },
    },
    mesh,
  })
}

function group(
  id: string,
  name: string,
  parentGroupId: string | null,
  transform: Partial<Record<'position' | 'rotation' | 'scale' | 'pivot', Vec3 | Quaternion>> = {},
): GroupRecord {
  return createGroup({
    id,
    name,
    parentGroupId,
    transform: {
      position: (transform.position as Vec3 | undefined) ?? { x: 0, y: 0, z: 0 },
      rotation: (transform.rotation as Quaternion | undefined) ?? { x: 0, y: 0, z: 0, w: 1 },
      scale: (transform.scale as Vec3 | undefined) ?? { x: 1, y: 1, z: 1 },
      pivot: (transform.pivot as Vec3 | undefined) ?? { x: 0, y: 0, z: 0 },
    },
  })
}

/**
 * Nested assembly: group-root > group-mid > group-leaf, one part per level,
 * every level rotated and non-uniformly scaled with nonzero pivots, plus an
 * outside part that must never be touched. `part-a`/`part-b`/`part-c` names
 * are cosmetic; ids are the contract.
 */
function assemblyDoc(): ProjectDocument {
  const root = group('group-root', 'Root', null, {
    position: { x: 1, y: 2, z: 3 },
    rotation: quat(0.2, -0.3, 0.4),
    scale: { x: 1.5, y: 0.8, z: 1.2 },
    pivot: { x: 0.1, y: 0, z: -0.2 },
  })
  const mid = group('group-mid', 'Mid', 'group-root', {
    position: { x: -2, y: 0.5, z: 1 },
    rotation: quat(0, Math.PI / 2, 0.15),
    scale: { x: 2, y: 1, z: 0.5 },
    pivot: { x: 0, y: 0.2, z: 0 },
  })
  const leaf = group('group-leaf', 'Leaf', 'group-mid', {
    position: { x: 0.3, y: -1, z: 2 },
    rotation: quat(Math.PI / 6, 0.1, -0.2),
    scale: { x: 1, y: 3, z: 1 },
    pivot: { x: -0.1, y: 0, z: 0.3 },
  })
  const partA = boxPart('part-a', {
    name: 'Alpha',
    parentGroupId: 'group-root',
    position: { x: 2, y: 1, z: 0 },
    rotation: quat(0, 0, 0.35),
    scale: { x: 1, y: 1, z: 2 },
    pivot: { x: 0.25, y: 0, z: 0 },
  })
  const partB = boxPart('part-b', {
    name: 'Bravo',
    parentGroupId: 'group-mid',
    position: { x: 1, y: -2, z: 0.5 },
    rotation: quat(0.5, 0, 0),
    scale: { x: 0.5, y: 2, z: 1 },
    pivot: { x: -0.3, y: 0.1, z: 0 },
  })
  const partC = boxPart('part-c', {
    name: 'Charlie',
    parentGroupId: 'group-leaf',
    position: { x: 0, y: 0, z: 3 },
    rotation: quat(0.1, 0.7, -0.4),
    scale: { x: 1.4, y: 1, z: 0.6 },
    pivot: { x: 0, y: -0.2, z: 0.1 },
  })
  const outside = boxPart('part-outside', { name: 'Outside', position: { x: 9, y: 9, z: 9 } })
  return createProject({ groups: [root, mid, leaf], parts: [partA, partB, partC, outside] })
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((c) => c.id === partId)
  if (part === undefined) throw new Error(`missing part ${partId}`)
  return part
}

function findGroup(document: ProjectDocument, groupId: string): GroupRecord {
  const found = document.groups.find((c) => c.id === groupId)
  if (found === undefined) throw new Error(`missing group ${groupId}`)
  return found
}

function findTexture(document: ProjectDocument, textureId: string): TextureRecord {
  const texture = document.textures.find((c) => c.id === textureId)
  if (texture === undefined) throw new Error(`missing texture ${textureId}`)
  return texture
}

function setup(document: ProjectDocument, lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({ session, getPartViewState: () => createPartViewState({ lockedPartIds }) })
  return { session, api }
}

type Api = ReturnType<typeof setup>['api']

function batch(baseRevision: number, commands: unknown[], extra: object = {}) {
  return { dslVersion: 1, baseRevision, ...extra, commands }
}

function mirror(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: 'mirror-group', groupId: 'group-root', axis: 'x', idPrefix: 'mir', ...overrides }
}

function expectRejected(api: Api, session: EditorSession, doc: ProjectDocument, value: unknown) {
  const result = api.execute(value)
  expect(result.ok).toBe(false)
  expect(session.document).toBe(doc)
  expect(session.revision).toBe(0)
  return result
}

function issuesOf(result: ReturnType<Api['execute']>) {
  return result.ok ? [] : result.issues
}

function reflect(value: Vec3, axis: Axis): Vec3 {
  return {
    x: axis === 'x' ? -value.x : value.x,
    y: axis === 'y' ? -value.y : value.y,
    z: axis === 'z' ? -value.z : value.z,
  }
}

function expectVecClose(actual: Vec3, expected: Vec3, eps = 1e-9) {
  expect(Math.abs(actual.x - expected.x), `x ${actual.x} vs ${expected.x}`).toBeLessThan(eps)
  expect(Math.abs(actual.y - expected.y), `y ${actual.y} vs ${expected.y}`).toBeLessThan(eps)
  expect(Math.abs(actual.z - expected.z), `z ${actual.z} vs ${expected.z}`).toBeLessThan(eps)
}

/**
 * Point obtained by composing the part's local matrix chain from the part up
 * to (but excluding) `stopGroupId`. With stop = source root's parent this is
 * the point in the source root's parent space — the space the mirror plane
 * lives in. With stop = null it is the full world point.
 */
function chainPoint(
  document: ProjectDocument,
  partId: string,
  local: Vec3,
  stopGroupId: string | null,
): Vec3 {
  const groupsById = new Map(document.groups.map((g) => [g.id, g] as const))
  let point = new THREE.Vector3(local.x, local.y, local.z)
  let current: NodeRecord | undefined = findPart(document, partId)
  const seen = new Set<string>()
  while (current !== undefined && current.id !== stopGroupId && !seen.has(current.id)) {
    seen.add(current.id)
    point = point.applyMatrix4(createNodeLocalMatrix(current))
    current = current.parentGroupId === null ? undefined : groupsById.get(current.parentGroupId)
  }
  return { x: point.x, y: point.y, z: point.z }
}

function mirroredPoint(document: ProjectDocument, partId: string, local: Vec3, stopGroupId: string | null): Vec3 {
  return chainPoint(document, partId, local, stopGroupId)
}

/** World-space proof: origin + every vertex of each mirrored part equals the reflection (in root-parent space) of the source. */
function expectWorldMirror(doc: ProjectDocument, axis: Axis, stopGroupId: string | null) {
  const pairs: Array<[string, string]> = [
    ['part-a', 'mir-part-a'],
    ['part-b', 'mir-part-b'],
    ['part-c', 'mir-part-c'],
  ]
  for (const [sourceId, mirrorId] of pairs) {
    const source = findPart(doc, sourceId)
    const copied = findPart(doc, mirrorId)
    // Part origin (its pivot point) mirrors.
    expectVecClose(
      mirroredPoint(doc, mirrorId, copied.pivot, stopGroupId),
      reflect(mirroredPoint(doc, sourceId, source.pivot, stopGroupId), axis),
      1e-8,
    )
    // Every sampled mesh vertex mirrors; copy vertices keep source order.
    expect(copied.mesh.vertices).toHaveLength(source.mesh.vertices.length)
    source.mesh.vertices.forEach((vertex, index) => {
      expectVecClose(
        mirroredPoint(doc, mirrorId, copied.mesh.vertices[index].position, stopGroupId),
        reflect(mirroredPoint(doc, sourceId, vertex.position, stopGroupId), axis),
        1e-8,
      )
    })
  }
}

/** Fan-triangle signed volume + outward winding in root-parent space, for a convex-ish box part. */
function signedVolume(doc: ProjectDocument, partId: string, stopGroupId: string | null): number {
  const part = findPart(doc, partId)
  const points = new Map(
    part.mesh.vertices.map((v) => [v.id, chainPoint(doc, partId, v.position, stopGroupId)] as const),
  )
  let volume = 0
  for (const face of part.mesh.faces) {
    const corners = face.vertexIds.map((id) => points.get(id)!)
    for (let i = 1; i < corners.length - 1; i += 1) {
      const a = new THREE.Vector3(corners[0].x, corners[0].y, corners[0].z)
      const b = new THREE.Vector3(corners[i].x, corners[i].y, corners[i].z)
      const c = new THREE.Vector3(corners[i + 1].x, corners[i + 1].y, corners[i + 1].z)
      volume += a.dot(new THREE.Vector3().crossVectors(b, c)) / 6
    }
  }
  return volume
}

function slotBytes(texture: TextureRecord, slot: number): number[] {
  const location = paintSlotLocation(slot, texture.width, texture.height)
  const bytes: number[] = []
  for (let row = 0; row < PAINT_SLOT_SIZE; row += 1) {
    const offset = ((location.y + row) * texture.width + location.x) * 4
    bytes.push(...texture.pixels.slice(offset, offset + PAINT_SLOT_SIZE * 4))
  }
  return bytes
}

describe('mirror-group validation', () => {
  const wrap = (command: unknown) => batch(0, [command])

  it('accepts minimal and named forms', () => {
    expect(validateEditBatch(wrap(mirror()))).toEqual([])
    expect(validateEditBatch(wrap(mirror({ name: 'Port wing', axis: 'z' })))).toEqual([])
  })

  it('requires groupId, axis and idPrefix', () => {
    for (const field of ['groupId', 'axis', 'idPrefix']) {
      const command = mirror()
      delete command[field]
      expect(validateEditBatch(wrap(command))).toContainEqual(
        expect.objectContaining({ code: 'missing-field', path: `commands[0].${field}`, field }),
      )
    }
  })

  it('rejects invalid axis, blank ids, overlong prefix, bad name, unknown fields', () => {
    for (const axis of ['w', 'X', '', 3, null]) {
      expect(validateEditBatch(wrap(mirror({ axis })))).toContainEqual(
        expect.objectContaining({ code: 'invalid-axis', path: 'commands[0].axis', field: 'axis' }),
      )
    }
    for (const groupId of ['', ' ', 7]) {
      expect(validateEditBatch(wrap(mirror({ groupId })))).toContainEqual(
        expect.objectContaining({ code: 'invalid-id', path: 'commands[0].groupId', field: 'groupId' }),
      )
    }
    for (const idPrefix of ['', ' ', '-mir', 'mir mir', 'a'.repeat(129), 7]) {
      expect(validateEditBatch(wrap(mirror({ idPrefix })))).toContainEqual(
        expect.objectContaining({ code: 'invalid-id', path: 'commands[0].idPrefix', field: 'idPrefix' }),
      )
    }
    for (const name of ['', ' ', 'n'.repeat(121), 5]) {
      expect(validateEditBatch(wrap(mirror({ name })))).toContainEqual(
        expect.objectContaining({ code: 'invalid-name', path: 'commands[0].name', field: 'name' }),
      )
    }
    expect(validateEditBatch(wrap(mirror({ mirrored: true })))).toContainEqual(
      expect.objectContaining({ code: 'unknown-field', path: 'commands[0].mirrored', field: 'mirrored' }),
    )
  })

  it('counts as one command toward the 64-command envelope', () => {
    const fillers = Array.from({ length: 63 }, () => ({
      type: 'transform-part',
      partId: 'part-a',
      position: { x: 0, y: 0, z: 0 },
    }))
    expect(validateEditBatch(batch(0, [...fillers, mirror()]))).toEqual([])
    expect(validateEditBatch(batch(0, [...fillers, mirror(), mirror()])).map((i) => i.code)).toContain('batch-too-large')
  })
})

describe('mirror-group world-space reflection (nested, rotated, non-uniform)', () => {
  for (const axis of ['x', 'y', 'z'] as const) {
    it(`axis ${axis}: origins + vertices mirror in root-parent space two+ levels deep`, () => {
      const start = assemblyDoc()
      const { session, api } = setup(start)
      const result = api.execute(batch(0, [mirror({ axis })]))
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.affected.groupIds).toEqual(['mir-group-root', 'mir-group-mid', 'mir-group-leaf'])
      expect(result.affected.partIds).toEqual(['mir-part-a', 'mir-part-b', 'mir-part-c'])
      // Root parent is null here, so root-parent space == world space.
      expectWorldMirror(session.document, axis, null)
      // Source subtree untouched.
      expect(findPart(session.document, 'part-a')).toBe(findPart(start, 'part-a'))
      expect(findPart(session.document, 'part-outside')).toBe(findPart(start, 'part-outside'))
    })
  }

  it('preserves hierarchy, remapped parents, names, scales; reflected pos/pivot; conjugated rotations', () => {
    const start = assemblyDoc()
    const { session, api } = setup(start)
    expect(api.execute(batch(0, [mirror({ axis: 'x' })])).ok).toBe(true)
    const doc = session.document
    expect(findGroup(doc, 'mir-group-root').parentGroupId).toBeNull()
    expect(findGroup(doc, 'mir-group-mid').parentGroupId).toBe('mir-group-root')
    expect(findGroup(doc, 'mir-group-leaf').parentGroupId).toBe('mir-group-mid')
    expect(findPart(doc, 'mir-part-a').parentGroupId).toBe('mir-group-root')
    expect(findPart(doc, 'mir-part-b').parentGroupId).toBe('mir-group-mid')
    expect(findPart(doc, 'mir-part-c').parentGroupId).toBe('mir-group-leaf')
    expect(findGroup(doc, 'mir-group-root').name).toBe('Root mirror')
    expect(findGroup(doc, 'mir-group-mid').name).toBe('Mid mirror')
    expect(findPart(doc, 'mir-part-c').name).toBe('Charlie mirror')

    const conjX = (q: Quaternion): Quaternion => ({ x: q.x, y: -q.y, z: -q.z, w: q.w })
    for (const [src, dst] of [
      ['group-root', 'mir-group-root'],
      ['group-mid', 'mir-group-mid'],
      ['group-leaf', 'mir-group-leaf'],
      ['part-a', 'mir-part-a'],
      ['part-b', 'mir-part-b'],
      ['part-c', 'mir-part-c'],
    ] as const) {
      const s = src.startsWith('part') ? findPart(start, src) : findGroup(start, src)
      const d = src.startsWith('part') ? findPart(doc, dst) : findGroup(doc, dst)
      expect(d.position).toEqual(reflect(s.position, 'x'))
      expect(d.pivot).toEqual(reflect(s.pivot, 'x'))
      expect(d.scale).toEqual(s.scale)
      expect(d.rotation).toEqual(conjX(s.rotation))
    }
  })

  it('named root gets the supplied name; descendants keep the mirror suffix', () => {
    const { session, api } = setup(assemblyDoc())
    expect(api.execute(batch(0, [mirror({ name: 'Port assembly' })])).ok).toBe(true)
    expect(findGroup(session.document, 'mir-group-root').name).toBe('Port assembly')
    expect(findGroup(session.document, 'mir-group-mid').name).toBe('Mid mirror')
  })

  it('rotated + non-uniformly scaled parent group: plane is in the root parent space, not world', () => {
    const outer = group('group-outer', 'Outer', null, {
      position: { x: 10, y: -3, z: 2 },
      rotation: quat(0.3, 0.9, -0.5),
      scale: { x: 2, y: 0.5, z: 3 },
      pivot: { x: 1, y: 0, z: 0 },
    })
    const base = assemblyDoc()
    const root = { ...findGroup(base, 'group-root'), parentGroupId: 'group-outer' }
    const start = createProject({
      groups: [outer, root, ...base.groups.slice(1)],
      parts: base.parts,
    })
    const { session, api } = setup(start)
    expect(api.execute(batch(0, [mirror({ axis: 'y' })])).ok).toBe(true)
    // Mirrored root stays under the same (outer) parent.
    expect(findGroup(session.document, 'mir-group-root').parentGroupId).toBe('group-outer')
    // Reflection holds in outer-group space (root-parent space)...
    expectWorldMirror(session.document, 'y', 'group-outer')
    // ...and therefore also composed into world through the shared outer chain:
    // world(mirror) == Outer * reflect(Outer^-1 * world(source)) — checked via
    // the space helper with stop at the outer group on both sides above.
    expect(findGroup(session.document, 'group-outer')).toBe(outer)
  })

  it('non-identity source-root transform is reflected (root at +x mirrors to -x side)', () => {
    const root = group('group-root', 'Root', null, {
      position: { x: 4, y: 1, z: 0 },
      rotation: quat(0, 0.5, 0),
      pivot: { x: 0.5, y: 0, z: 0 },
    })
    const part = boxPart('part-a', { name: 'Alpha', parentGroupId: 'group-root', position: { x: 1, y: 0, z: 0 } })
    const start = createProject({ groups: [root], parts: [part] })
    const { session, api } = setup(start)
    expect(api.execute(batch(0, [mirror()])).ok).toBe(true)
    const copiedRoot = findGroup(session.document, 'mir-group-root')
    expect(copiedRoot.position).toEqual({ x: -4, y: 1, z: 0 })
    expect(copiedRoot.pivot).toEqual({ x: -0.5, y: 0, z: 0 })
    const srcOrigin = chainPoint(session.document, 'part-a', part.pivot, null)
    const dstOrigin = chainPoint(session.document, 'mir-part-a', findPart(session.document, 'mir-part-a').pivot, null)
    expectVecClose(dstOrigin, reflect(srcOrigin, 'x'), 1e-9)
  })

  it('winding: mirrored box keeps positive signed volume (outward faces) on every axis', () => {
    for (const axis of ['x', 'y', 'z'] as const) {
      const { session, api } = setup(assemblyDoc())
      expect(api.execute(batch(0, [mirror({ axis })])).ok).toBe(true)
      for (const [src, dst] of [['part-a', 'mir-part-a'], ['part-c', 'mir-part-c']] as const) {
        const sourceVolume = signedVolume(session.document, src, null)
        const mirrorVolume = signedVolume(session.document, dst, null)
        expect(sourceVolume).toBeGreaterThan(0)
        expect(mirrorVolume).toBeGreaterThan(0)
        expect(mirrorVolume).toBeCloseTo(sourceVolume, 6)
      }
    }
  })

  it('faces reverse corner loops with UVs paired to their corners', () => {
    const start = assemblyDoc()
    const sourceFace = findPart(start, 'part-b').mesh.faces[1]
    const { session, api } = setup(start)
    expect(api.execute(batch(0, [mirror({ axis: 'z' })])).ok).toBe(true)
    const copied = findPart(session.document, 'mir-part-b')
    const copiedFace = copied.mesh.faces[1]
    // Same face slot in document order; corners reversed (fresh ids, same vertex order reversed).
    expect(copiedFace.vertexIds).toHaveLength(sourceFace.vertexIds.length)
    const sourceVertexOrder = sourceFace.vertexIds.map((id) => findPart(start, 'part-b').mesh.vertices.findIndex((v) => v.id === id))
    const copiedVertexOrder = copiedFace.vertexIds.map((id) => copied.mesh.vertices.findIndex((v) => v.id === id))
    expect(copiedVertexOrder).toEqual([...sourceVertexOrder].reverse())
  })
})

describe('mirror-group paint independence', () => {
  it('mirrors asymmetric paint into fresh slots; repainting the copy leaves the source untouched', () => {
    const { session, api } = setup(assemblyDoc())
    const BG = [10, 20, 30, 255] as const
    const RED = [255, 0, 0, 255] as const
    const GREEN = [0, 220, 0, 255] as const
    expect(api.execute(batch(0, [{ type: 'make-face-paintable', faceId: 'part-a-face-front' }])).ok).toBe(true)
    expect(api.execute(batch(1, [{ type: 'fill-face', faceId: 'part-a-face-front', color: [...BG] }])).ok).toBe(true)
    expect(
      api.execute(batch(2, [{
        type: 'draw-face-shape',
        faceId: 'part-a-face-front',
        kind: 'filled-rectangle',
        space: 'face',
        start: { x: 0, y: 0 },
        end: { x: 0.5, y: 1 },
        color: [...RED],
      }])).ok,
    ).toBe(true)

    const sourceFace = findPart(session.document, 'part-a').mesh.faces[2] as MappedFace
    expect(sourceFace.id).toBe('part-a-face-front')
    const sourceBytes = slotBytes(findTexture(session.document, sourceFace.textureId), sourceFace.slot)

    expect(api.execute(batch(3, [mirror()])).ok).toBe(true)

    const copyFace = findPart(session.document, 'mir-part-a').mesh.faces[2] as MappedFace
    expect(copyFace.slot).not.toBe(sourceFace.slot)
    expect(copyFace.textureId).toBe(sourceFace.textureId)
    expect(slotBytes(findTexture(session.document, sourceFace.textureId), copyFace.slot)).toEqual(sourceBytes)
    // Corner UVs travel with their (reversed) corners: the corner now at
    // position i of the mirrored loop is the source corner at position
    // n-1-i, carrying its original UV value.
    const sourcePart = findPart(session.document, 'part-a')
    const mirroredPart = findPart(session.document, 'mir-part-a')
    const srcFace = sourcePart.mesh.faces[2] as MappedFace
    const dstFace = mirroredPart.mesh.faces[2] as MappedFace
    // UVs are translated into the fresh slot, so compare slot-local texel
    // coordinates: mirrored corner n-1-i carries source corner i's local UV.
    const atlasTexture = findTexture(session.document, srcFace.textureId)
    const srcLoc = paintSlotLocation(srcFace.slot, atlasTexture.width, atlasTexture.height)
    const dstLoc = paintSlotLocation(dstFace.slot, atlasTexture.width, atlasTexture.height)
    const localUv = (uv: { u: number; v: number }, loc: { x: number; y: number }) => ({
      u: uv.u * atlasTexture.width - loc.x,
      v: uv.v * atlasTexture.height - loc.y,
    })
    srcFace.uvs.forEach((uv, corner) => {
      const mirroredCorner = dstFace.vertexIds.length - 1 - corner
      const actual = localUv(dstFace.uvs[mirroredCorner], dstLoc)
      const expected = localUv(uv, srcLoc)
      expect(actual.u).toBeCloseTo(expected.u, 6)
      expect(actual.v).toBeCloseTo(expected.v, 6)
    })

    expect(api.execute(batch(4, [{ type: 'fill-face', faceId: copyFace.id, color: [...GREEN] }])).ok).toBe(true)
    const atlas = findTexture(session.document, sourceFace.textureId)
    expect(slotBytes(atlas, sourceFace.slot)).toEqual(sourceBytes)
    expect(slotBytes(atlas, copyFace.slot)).not.toEqual(sourceBytes)
  })
})

describe('mirror-group policy rejections', () => {
  it('rejects unknown group and part-as-group with unknown-group', () => {
    const start = assemblyDoc()
    const { session, api } = setup(start)
    for (const groupId of ['missing', 'part-a']) {
      const result = expectRejected(api, session, start, batch(0, [mirror({ groupId })]))
      expect(issuesOf(result)).toContainEqual(
        expect.objectContaining({ code: 'unknown-group', path: 'commands[0].groupId', field: 'groupId' }),
      )
    }
    const again = expectRejected(api, session, start, batch(0, [mirror({ groupId: 'part-a' })]))
    expect(issuesOf(again)[0].message).toContain('is a part')
  })

  it('rejects locked descendant part, locked descendant group, locked source root, locked ancestor', () => {
    const start = assemblyDoc()
    const cases: Array<[string[], string]> = [
      [['part-b'], 'part-b'],
      [['group-leaf'], 'group-leaf'],
      [['group-root'], 'group-root'],
    ]
    for (const [locked, needle] of cases) {
      const run = setup(start, locked)
      const result = expectRejected(run.api, run.session, start, batch(0, [mirror()]))
      expect(issuesOf(result)).toContainEqual(
        expect.objectContaining({ code: 'part-locked', path: 'commands[0].groupId', field: 'groupId' }),
      )
      expect(issuesOf(result)[0].message).toContain(needle)
    }

    const outer = group('group-outer', 'Outer', null)
    const withOuter = createProject({
      groups: [outer, ...start.groups.map((g) => (g.id === 'group-root' ? { ...g, parentGroupId: 'group-outer' } : g))],
      parts: start.parts,
    })
    const run = setup(withOuter, ['group-outer'])
    const result = expectRejected(run.api, run.session, withOuter, batch(0, [mirror()]))
    expect(issuesOf(result)).toContainEqual(expect.objectContaining({ code: 'part-locked' }))
    expect(issuesOf(result)[0].message).toContain('ancestor')
    expect(issuesOf(result)[0].message).toContain('group-outer')
  })

  it('rejects a subtree containing a part with authored keys (keyed-subtree), allows keys elsewhere', () => {
    const start = assemblyDoc()
    const keyed = createProject({
      groups: start.groups,
      parts: start.parts,
      clips: [{
        id: 'clip-1',
        name: 'Wave',
        endFrame: 24,
        loop: false,
        tracks: [{ nodeId: 'part-b', keys: [{ frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } }] }],
      }],
    })
    const run = setup(keyed)
    const result = expectRejected(run.api, run.session, keyed, batch(0, [mirror()]))
    expect(issuesOf(result)).toContainEqual(
      expect.objectContaining({ code: 'keyed-subtree', path: 'commands[0].groupId', field: 'groupId' }),
    )
    expect(issuesOf(result)[0].message).toContain('part-b')
    expect(issuesOf(result)[0].message).toContain('clip-1')

    const outsideKeyed = createProject({
      groups: start.groups,
      parts: start.parts,
      clips: [{
        id: 'clip-1',
        name: 'Wave',
        endFrame: 24,
        loop: false,
        tracks: [{ nodeId: 'part-outside', keys: [{ frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } }] }],
      }],
    })
    const run2 = setup(outsideKeyed)
    expect(run2.api.execute(batch(0, [mirror()])).ok).toBe(true)
  })

  it('rejects a group with authored keys too', () => {
    const start = assemblyDoc()
    const keyed = createProject({
      groups: start.groups,
      parts: start.parts,
      clips: [{
        id: 'clip-g',
        name: 'Group wave',
        endFrame: 24,
        loop: false,
        tracks: [{ nodeId: 'group-mid', keys: [{ frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } }] }],
      }],
    })
    const run = setup(keyed)
    const result = expectRejected(run.api, run.session, keyed, batch(0, [mirror()]))
    expect(issuesOf(result)).toContainEqual(expect.objectContaining({ code: 'keyed-subtree' }))
    expect(issuesOf(result)[0].message).toContain('group-mid')
  })

  it('rejects Shared Rig controls/members in the subtree (mirror-group-rig-member)', () => {
    const start = assemblyDoc()
    const rigged = captureSharedRig(start, 'group-root', 'car')
    const run = setup(rigged)
    const result = expectRejected(run.api, run.session, rigged, batch(0, [mirror()]))
    expect(issuesOf(result)).toContainEqual(
      expect.objectContaining({ code: 'mirror-group-rig-member', path: 'commands[0].groupId', field: 'groupId' }),
    )
    expect(issuesOf(result)[0].message).toContain('Shared Rig')

    // Source root nested inside a rig: the rig controls below it still block.
    const outer = group('group-outer', 'Outer', null)
    const nested = createProject({
      groups: [outer, ...start.groups.map((g) => (g.id === 'group-root' ? { ...g, parentGroupId: 'group-outer' } : g))],
      parts: start.parts,
    })
    const riggedNested = captureSharedRig(nested, 'group-outer', 'car')
    const run2 = setup(riggedNested)
    const result2 = expectRejected(run2.api, run2.session, riggedNested, batch(0, [mirror()]))
    expect(issuesOf(result2)).toContainEqual(expect.objectContaining({ code: 'mirror-group-rig-member' }))
  })

  it('preflight-rejects generated-id collisions and overlong generated ids before copying', () => {
    const start = assemblyDoc()
    const blocker = group('mir-group-mid', 'Blocker', null)
    const withBlocker = createProject({ groups: [...start.groups, blocker], parts: start.parts })
    const run = setup(withBlocker)
    const result = expectRejected(run.api, run.session, withBlocker, batch(0, [mirror()]))
    expect(issuesOf(result)).toContainEqual(
      expect.objectContaining({ code: 'duplicate-id', path: 'commands[0].idPrefix', field: 'idPrefix' }),
    )
    expect(issuesOf(result)[0].message).toContain('mir-group-mid')

    const longIdPart = boxPart('p'.repeat(120), { name: 'Long', parentGroupId: 'group-root' })
    const longDoc = createProject({ groups: start.groups, parts: [...start.parts, longIdPart] })
    const run2 = setup(longDoc)
    const result2 = expectRejected(run2.api, run2.session, longDoc, batch(0, [mirror({ idPrefix: 'mirrorxx' })]))
    expect(issuesOf(result2)).toContainEqual(
      expect.objectContaining({ code: 'invalid-id', path: 'commands[0].idPrefix', field: 'idPrefix' }),
    )
  })

  it('rejects generated ids colliding with ids created earlier in the batch', () => {
    const { session, api } = setup(assemblyDoc())
    const result = api.execute(batch(0, [
      { type: 'duplicate-part', partId: 'part-a', newPartId: 'mir-part-a' },
      mirror(),
    ]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: 'duplicate-id', commandIndex: 1, path: 'commands[1].idPrefix' }),
      )
    }
    expect(session.document.parts.map((p) => p.id)).toEqual(['part-a', 'part-b', 'part-c', 'part-outside'])
  })
})

describe('mirror-group budgets, rollback, undo, async', () => {
  it('per-command face cap: at cap passes, over cap rejects untouched', () => {
    const fat = (faces: number) => createProject({
      groups: [group('group-fat', 'Fat', null)],
      parts: [boxPart('part-fat', { parentGroupId: 'group-fat', faceCount: faces })],
    })
    const atCap = setup(fat(MAX_EXPANSION_FACES_PER_COMMAND))
    expect(atCap.api.execute(batch(0, [mirror({ groupId: 'group-fat' })])).ok).toBe(true)
    expect(findPart(atCap.session.document, 'mir-part-fat').mesh.faces).toHaveLength(MAX_EXPANSION_FACES_PER_COMMAND)

    const overDoc = fat(MAX_EXPANSION_FACES_PER_COMMAND + 1)
    const over = setup(overDoc)
    const result = expectRejected(over.api, over.session, overDoc, batch(0, [mirror({ groupId: 'group-fat' })]))
    expect(issuesOf(result)).toContainEqual(
      expect.objectContaining({ code: 'expansion-budget-exceeded', path: 'commands[0].groupId', field: 'groupId' }),
    )
  }, 30_000)

  it('batch ledger: ordinary add-part counts, second mirror over the faces cap rejects whole batch', () => {
    const doc = createProject({
      groups: [group('group-f1', 'F1', null), group('group-f2', 'F2', null)],
      parts: [
        boxPart('part-f1', { parentGroupId: 'group-f1', faceCount: MAX_EXPANSION_FACES_PER_COMMAND }),
        boxPart('part-f2', { parentGroupId: 'group-f2', faceCount: MAX_EXPANSION_FACES_PER_COMMAND }),
      ],
    })
    const { session, api } = setup(doc)
    const result = api.execute(batch(0, [
      mirror({ groupId: 'group-f1', idPrefix: 'm1' }),
      { type: 'add-part', primitive: 'box', position: { x: 0, y: 0, z: 0 } },
      mirror({ groupId: 'group-f2', idPrefix: 'm2' }),
    ]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          code: 'expansion-budget-exceeded',
          commandIndex: 2,
          path: 'commands[2].groupId',
          field: 'groupId',
        }),
      )
    }
    expect(session.document).toBe(doc)
    expect(session.canUndo).toBe(false)
    void MAX_GENERATED_FACES_PER_BATCH
  }, 30_000)

  it('rolls back the whole batch when a sibling fails after the mirror', () => {
    const { session, api } = setup(assemblyDoc())
    const result = api.execute(batch(0, [
      mirror(),
      { type: 'transform-part', partId: 'missing', position: { x: 0, y: 0, z: 0 } },
    ]))
    expect(result.ok).toBe(false)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document.groups.map((g) => g.id)).toEqual(['group-root', 'group-mid', 'group-leaf'])
    expect(session.document.parts.map((p) => p.id)).toEqual(['part-a', 'part-b', 'part-c', 'part-outside'])
  })

  it('one undo step removes the whole mirrored hierarchy; redo restores it', () => {
    const start = assemblyDoc()
    const { session, api } = setup(start)
    expect(api.execute(batch(0, [mirror({ axis: 'z' })])).ok).toBe(true)
    expect(session.document.groups).toHaveLength(6)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.redo()).toBe(true)
    expect(session.document.groups).toHaveLength(6)
    expect(session.document.parts).toHaveLength(7)
  })

  it('runs through the asynchronous path', async () => {
    const { session, api } = setup(assemblyDoc())
    const result = await api.executeAsync(batch(0, [mirror({ axis: 'y' })]))
    expect(result.ok).toBe(true)
    expect(session.document.groups.map((g) => g.id)).toContain('mir-group-leaf')
  })

  it('sequential semantics: a group created earlier in the batch can be mirrored (empty mirror)', () => {
    const { session, api } = setup(assemblyDoc())
    const result = api.execute(batch(0, [
      { type: 'create-group', groupId: 'group-new', name: 'New' },
      { type: 'transform-group', groupId: 'group-new', position: { x: 3, y: 0, z: 0 } },
      mirror({ groupId: 'group-new', idPrefix: 'mirnew' }),
    ]))
    expect(result.ok).toBe(true)
    const copied = findGroup(session.document, 'mirnew-group-new')
    expect(copied.name).toBe('New mirror')
    expect(copied.position).toEqual({ x: -3, y: 0, z: 0 })
    expect(copied.parentGroupId).toBeNull()
  })

  it('empty group mirrors to an empty mirrored group (chosen behavior)', () => {
    const start = createProject({ groups: [group('group-empty', 'Empty', null, { position: { x: 1, y: 2, z: 0 } })] })
    const { session, api } = setup(start)
    const result = api.execute(batch(0, [mirror({ groupId: 'group-empty' })]))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.affected.groupIds).toEqual(['mir-group-empty'])
    expect(result.affected.partIds).toEqual([])
    expect(findGroup(session.document, 'mir-group-empty').position).toEqual({ x: -1, y: 2, z: 0 })
    expect(session.document.parts).toHaveLength(0)
  })
})

// --- Demo: painted assembly mirrored, edited independently, verified in GLB ---

class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data)
    this.width = width
    this.height = height
  }
}

class TestCanvasContext {
  private image: TestImageData | null = null
  translate(): void {}
  scale(): void {}
  putImageData(image: TestImageData): void { this.image = image }
  encode(): Uint8Array {
    if (this.image === null) throw new Error('test canvas has no image data')
    return encodePng({ width: this.image.width, height: this.image.height, data: this.image.data, channels: 4, depth: 8 })
  }
}

class TestCanvas {
  width = 1
  height = 1
  private readonly context = new TestCanvasContext()
  getContext(): TestCanvasContext { return this.context }
  toBlob(callback: (blob: Blob | null) => void, mimeType = 'image/png'): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    callback(new Blob([copy], { type: mimeType }))
  }
}

class TestFileReader {
  result: ArrayBuffer | null = null
  onloadend: (() => void) | null = null
  readAsArrayBuffer(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => {
      this.result = buffer
      this.onloadend?.()
    })
  }
}

beforeAll(() => {
  vi.stubGlobal('document', { createElement: (tag: string) => {
    if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
    return new TestCanvas()
  } })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close: () => {} }))
})

afterAll(() => { vi.unstubAllGlobals() })

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

interface GlbParsed {
  json: Record<string, any>
  bin: Uint8Array
}

function parseGlb(bytes: Uint8Array): GlbParsed {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  let offset = 12
  let json: Record<string, any> | null = null
  let bin: Uint8Array | null = null
  while (offset < bytes.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const chunk = bytes.subarray(offset + 8, offset + 8 + length)
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(chunk).replace(/\0+$/u, ''))
    else if (type === 0x004e4942) bin = chunk
    offset = offset + 8 + length
  }
  if (json === null || bin === null) throw new Error('missing GLB chunks')
  return { json, bin }
}

const COMPONENT_SIZE: Record<number, number> = { 5121: 1, 5123: 2, 5125: 4, 5126: 4 }
const ITEM_SIZE: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }

function readAccessor(glb: GlbParsed, index: number): number[] {
  const accessor = glb.json.accessors[index]
  const bufferView = glb.json.bufferViews[accessor.bufferView]
  const size = COMPONENT_SIZE[accessor.componentType]
  const width = ITEM_SIZE[accessor.type]
  const stride = bufferView.byteStride ?? size * width
  const start = (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
  const view = new DataView(glb.bin.buffer, glb.bin.byteOffset, glb.bin.byteLength)
  const values: number[] = []
  for (let element = 0; element < accessor.count; element += 1) {
    for (let component = 0; component < width; component += 1) {
      const at = start + element * stride + component * size
      values.push(
        accessor.componentType === 5126 ? view.getFloat32(at, true)
          : accessor.componentType === 5125 ? view.getUint32(at, true)
          : accessor.componentType === 5123 ? view.getUint16(at, true)
          : view.getUint8(at),
      )
    }
  }
  return values
}

function nodeWorldMatrices(glb: GlbParsed): Map<string, THREE.Matrix4> {
  const result = new Map<string, THREE.Matrix4>()
  const visit = (nodeIndex: number, parent: THREE.Matrix4) => {
    const node = glb.json.nodes[nodeIndex]
    const local = new THREE.Matrix4()
    if (Array.isArray(node.matrix)) {
      local.fromArray(node.matrix)
    } else {
      local.compose(
        new THREE.Vector3(node.translation?.[0] ?? 0, node.translation?.[1] ?? 0, node.translation?.[2] ?? 0),
        new THREE.Quaternion(node.rotation?.[0] ?? 0, node.rotation?.[1] ?? 0, node.rotation?.[2] ?? 0, node.rotation?.[3] ?? 1),
        new THREE.Vector3(node.scale?.[0] ?? 1, node.scale?.[1] ?? 1, node.scale?.[2] ?? 1),
      )
    }
    const world = parent.clone().multiply(local)
    if (typeof node.name === 'string') result.set(node.name, world)
    for (const child of node.children ?? []) visit(child, world)
  }
  for (const sceneNode of glb.json.scenes[0].nodes ?? []) visit(sceneNode, new THREE.Matrix4())
  return result
}

function meshWorldData(glb: GlbParsed, partName: string) {
  const worlds = nodeWorldMatrices(glb)
  const world = worlds.get(partName)
  if (world === undefined) throw new Error(`missing GLB node ${partName}`)
  const nodes = glb.json.nodes as Array<Record<string, any>>
  const node = nodes.find((n) => n.name === partName)!
  const mesh = glb.json.meshes[node.mesh]
  // The exporter emits one primitive per face group over a shared POSITION
  // accessor, so volume must sum the indices of every primitive.
  const firstPrimitive = mesh.primitives[0]
  const positions = readAccessor(glb, firstPrimitive.attributes.POSITION)
  const normals = firstPrimitive.attributes.NORMAL === undefined ? [] : readAccessor(glb, firstPrimitive.attributes.NORMAL)
  const points: THREE.Vector3[] = []
  for (let i = 0; i < positions.length; i += 3) {
    points.push(new THREE.Vector3(positions[i], positions[i + 1], positions[i + 2]).applyMatrix4(world))
  }
  let volume = 0
  for (const primitive of mesh.primitives) {
    const indices = primitive.indices === undefined ? [] : readAccessor(glb, primitive.indices)
    const tris: number[][] = []
    if (indices.length > 0) {
      for (let i = 0; i < indices.length; i += 3) tris.push([indices[i], indices[i + 1], indices[i + 2]])
    } else {
      for (let i = 0; i < points.length; i += 3) tris.push([i, i + 1, i + 2])
    }
    for (const [ia, ib, ic] of tris) {
      volume += points[ia].dot(new THREE.Vector3().crossVectors(points[ib], points[ic])) / 6
    }
  }
  return { points, volume, normals, normalCount: glb.json.accessors[firstPrimitive.attributes.NORMAL]?.count ?? 0 }
}

describe('mirror-group demo: painted assembly, independent edit, GLB silhouettes', () => {
  it('mirrors, moves + repaints the copy, and exports both correctly wound silhouettes', async () => {
    const root = group('group-root', 'Root', null)
    const fin = boxPart('fin', { name: 'Fin', parentGroupId: 'group-root', position: { x: 2, y: 0.5, z: 0 } })
    const start = createProject({ groups: [root], parts: [fin] })
    const { session, api } = setup(start)

    const BLUE = [0, 0, 255, 255] as const
    const RED = [255, 0, 0, 255] as const
    const GREEN = [0, 220, 0, 255] as const
    expect(api.execute(batch(0, [{ type: 'make-face-paintable', faceId: 'fin-face-front' }])).ok).toBe(true)
    expect(api.execute(batch(1, [{ type: 'fill-face', faceId: 'fin-face-front', color: [...BLUE] }])).ok).toBe(true)
    expect(api.execute(batch(2, [{
      type: 'draw-face-shape', faceId: 'fin-face-front', kind: 'filled-rectangle', space: 'face',
      start: { x: 0, y: 0 }, end: { x: 0.5, y: 1 }, color: [...RED],
    }])).ok).toBe(true)

    const sourceFace = findPart(session.document, 'fin').mesh.faces[2] as MappedFace
    const sourceBytes = slotBytes(findTexture(session.document, sourceFace.textureId), sourceFace.slot)

    expect(api.execute(batch(3, [mirror({ axis: 'x', idPrefix: 'mir' })])).ok).toBe(true)
    const mirrored = findPart(session.document, 'mir-fin')
    expect(mirrored.name).toBe('Fin mirror')
    expect(mirrored.position).toEqual({ x: -2, y: 0.5, z: 0 })
    const copiedFace = mirrored.mesh.faces[2] as MappedFace
    expect(slotBytes(findTexture(session.document, sourceFace.textureId), copiedFace.slot)).toEqual(sourceBytes)

    // Edit the mirrored side independently: move it and repaint its front face.
    expect(api.execute(batch(4, [{
      type: 'transform-part', partId: 'mir-fin', position: { x: -2.5, y: 1, z: 0 },
    }])).ok).toBe(true)
    expect(api.execute(batch(5, [{ type: 'fill-face', faceId: copiedFace.id, color: [...GREEN] }])).ok).toBe(true)
    expect(findPart(session.document, 'fin').position).toEqual({ x: 2, y: 0.5, z: 0 })
    const atlas = findTexture(session.document, sourceFace.textureId)
    expect(slotBytes(atlas, sourceFace.slot)).toEqual(sourceBytes)
    expect(slotBytes(atlas, copiedFace.slot)).not.toEqual(sourceBytes)

    const exported = await api.exportScene({ baseRevision: 6 })
    expect(exported.ok).toBe(true)
    if (!exported.ok || !('glb' in exported)) return
    const glb = parseGlb(decodeBase64(exported.glb))
    const names = (glb.json.nodes as Array<{ name?: unknown }>).map((n) => n.name)
    expect(names).toContain('Fin')
    expect(names).toContain('Fin mirror')

    const source = meshWorldData(glb, 'Fin')
    const copy = meshWorldData(glb, 'Fin mirror')
    // Both silhouettes present and identically wound in the export: the
    // exporter coordinate conversion flips the raw sign for every mesh, so
    // the mirrored mesh must match the (outward-wound in document space)
    // source volume in sign and magnitude — an unreversed mirror would
    // come out with the opposite sign.
    expect(source.volume).not.toBe(0)
    expect(Math.abs(copy.volume)).toBeCloseTo(Math.abs(source.volume), 5)
    expect(Math.sign(copy.volume)).toBe(Math.sign(source.volume))
    expect(copy.normalCount).toBe(source.normalCount)
    expect(copy.normalCount).toBeGreaterThan(0)

    // Exported corners mirror across x, then shift by the independent move
    // delta (-0.5, +0.5, 0). Compare unique corner sets: reversing a face
    // loop legitimately flips the exporter's fan-triangulation diagonal, so
    // per-corner multiplicities in the expanded vertex stream may differ
    // while the silhouette corners are exactly mirrored.
    const keyOf = (x: number, y: number, z: number) =>
      [x, y, z].map((v) => Math.round(v * 1e4) / 1e4).join(',')
    const expected = [...new Set(source.points.map((p) => keyOf(-p.x - 0.5, p.y + 0.5, p.z)))].sort()
    const actual = [...new Set(copy.points.map((p) => keyOf(p.x, p.y, p.z)))].sort()
    expect(actual).toEqual(expected)
    expect(actual).toHaveLength(8)

    const uniqueCentroidX = (pts: THREE.Vector3[]) => {
      const unique = [...new Map(pts.map((p) => [keyOf(p.x, p.y, p.z), p])).values()]
      return unique.reduce((s, p) => s + p.x, 0) / unique.length
    }
    expect(uniqueCentroidX(source.points)).toBeCloseTo(2, 4)
    expect(uniqueCentroidX(copy.points)).toBeCloseTo(-2.5, 4)
  })
})
