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
import { facePaintBounds } from '../paint/fillFace'
import { createNodeLocalMatrix } from '../scene/sceneMath'
import { createLiveEditorApi } from './liveEditorApi'
import {
  MAX_EXPANSION_FACES_PER_COMMAND,
  validateEditBatch,
} from './editDsl'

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
    void mimeType
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    callback(new Blob([copy.buffer as ArrayBuffer], { type: 'image/png' }))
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
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('document', {
    createElement: () => new TestCanvas(),
  })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
})
afterAll(() => {
  vi.unstubAllGlobals()
})

function quat(x: number, y: number, z: number): Quaternion {
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(x, y, z, 'XYZ'))
  return { x: q.x, y: q.y, z: q.z, w: q.w }
}

function boxPart(id: string, options: {
  position?: Vec3
  rotation?: Quaternion
  parentGroupId?: string | null
  name?: string
  scale?: Vec3
  pivot?: Vec3
  faceCount?: number
} = {}): PartRecord {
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

/** Nested ship: ship > hull-group, one part per level, transforms everywhere. */
function shipDoc(): ProjectDocument {
  const root = group('ship', 'Ship', null, {
    position: { x: 1, y: 2, z: 3 },
    rotation: quat(0.2, -0.3, 0.4),
    scale: { x: 1.5, y: 0.8, z: 1.2 },
    pivot: { x: 0.1, y: 0, z: -0.2 },
  })
  const hull = group('hull-group', 'Hull', 'ship', {
    position: { x: -2, y: 0.5, z: 1 },
    rotation: quat(0, Math.PI / 2, 0.15),
    scale: { x: 2, y: 1, z: 0.5 },
    pivot: { x: 0, y: 0.2, z: 0 },
  })
  const keel = boxPart('part-keel', {
    name: 'Keel',
    parentGroupId: 'ship',
    position: { x: 2, y: 1, z: 0 },
    rotation: quat(0, 0, 0.35),
    scale: { x: 1, y: 1, z: 2 },
    pivot: { x: 0.25, y: 0, z: 0 },
  })
  const sail = boxPart('part-sail', {
    name: 'Sail',
    parentGroupId: 'hull-group',
    position: { x: 1, y: -2, z: 0.5 },
    rotation: quat(0.5, 0, 0),
    scale: { x: 0.5, y: 2, z: 1 },
    pivot: { x: -0.3, y: 0.1, z: 0 },
  })
  const outside = boxPart('part-outside', { name: 'Outside', position: { x: 9, y: 9, z: 9 } })
  return createProject({ groups: [root, hull], parts: [keel, sail, outside] })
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

function batch(baseRevision: number, commands: unknown[]) {
  return { dslVersion: 1, baseRevision, commands }
}

function duplicate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: 'duplicate-group', groupId: 'ship', idPrefix: 'cpy', ...overrides }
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

function slotBytes(texture: TextureRecord, slot: number): number[] {
  const location = paintSlotLocation(slot, texture.width, texture.height)
  const bytes: number[] = []
  for (let row = 0; row < PAINT_SLOT_SIZE; row += 1) {
    const offset = ((location.y + row) * texture.width + location.x) * 4
    bytes.push(...texture.pixels.slice(offset, offset + PAINT_SLOT_SIZE * 4))
  }
  return bytes
}

function chainPoint(document: ProjectDocument, partId: string, local: Vec3): Vec3 {
  const groupsById = new Map(document.groups.map((g) => [g.id, g] as const))
  let point = new THREE.Vector3(local.x, local.y, local.z)
  let current: NodeRecord | undefined = findPart(document, partId)
  const seen = new Set<string>()
  while (current !== undefined && !seen.has(current.id)) {
    seen.add(current.id)
    point = point.applyMatrix4(createNodeLocalMatrix(current))
    current = current.parentGroupId === null ? undefined : groupsById.get(current.parentGroupId)
  }
  return { x: point.x, y: point.y, z: point.z }
}

describe('duplicate-group validation', () => {
  it('accepts the minimal command and rejects unknown/missing/bad fields', () => {
    expect(validateEditBatch(batch(0, [duplicate()]))).toEqual([])
    expect(validateEditBatch(batch(0, [duplicate({ offset: { x: 1, y: 0, z: 0 } })]))).toEqual([])
    const unknown = validateEditBatch(batch(0, [duplicate({ axis: 'x' })]))
    expect(unknown.some((i) => i.code === 'unknown-field')).toBe(true)
    const missing = validateEditBatch(batch(0, [{ type: 'duplicate-group', groupId: 'ship' }]))
    expect(missing.some((i) => i.code === 'missing-field' && i.field === 'idPrefix')).toBe(true)
    const badOffset = validateEditBatch(batch(0, [duplicate({ offset: { x: 1, y: 0 } })]))
    expect(badOffset.length).toBeGreaterThan(0)
  })
})

describe('duplicate-group copy semantics', () => {
  it('copies a nested ship with fresh ids, verbatim TRS/pivots, remapped parents and preserved world placement', () => {
    const start = shipDoc()
    const { session, api } = setup(start)
    const result = api.execute(batch(0, [duplicate()]))
    expect(result.ok).toBe(true)
    const doc = session.document

    // Fresh ids everywhere, unique across the whole document.
    const nodeIds = [...doc.groups.map((g) => g.id), ...doc.parts.map((p) => p.id)]
    expect(new Set(nodeIds).size).toBe(nodeIds.length)
    for (const id of ['cpy-ship', 'cpy-hull-group', 'cpy-part-keel', 'cpy-part-sail']) {
      expect(nodeIds).toContain(id)
    }
    const vertexIds = doc.parts.flatMap((p) => p.mesh.vertices.map((v) => v.id))
    const faceIds = doc.parts.flatMap((p) => p.mesh.faces.map((f) => f.id))
    expect(new Set(vertexIds).size).toBe(vertexIds.length)
    expect(new Set(faceIds).size).toBe(faceIds.length)

    // Parent remap + root placement preserved (same parent, same local TRS).
    expect(findGroup(doc, 'cpy-ship').parentGroupId).toBeNull()
    expect(findGroup(doc, 'cpy-hull-group').parentGroupId).toBe('cpy-ship')
    expect(findPart(doc, 'cpy-part-keel').parentGroupId).toBe('cpy-ship')
    expect(findPart(doc, 'cpy-part-sail').parentGroupId).toBe('cpy-hull-group')
    for (const [srcId, copyId] of [['ship', 'cpy-ship'], ['hull-group', 'cpy-hull-group']] as const) {
      const src = findGroup(start, srcId)
      const copy = findGroup(doc, copyId)
      expect(copy.position).toEqual(src.position)
      expect(copy.rotation).toEqual(src.rotation)
      expect(copy.scale).toEqual(src.scale)
      expect(copy.pivot).toEqual(src.pivot)
      expect(copy.name).toBe(`${src.name} copy`)
    }
    for (const [srcId, copyId] of [['part-keel', 'cpy-part-keel'], ['part-sail', 'cpy-part-sail']] as const) {
      const src = findPart(start, srcId)
      const copy = findPart(doc, copyId)
      expect(copy.position).toEqual(src.position)
      expect(copy.rotation).toEqual(src.rotation)
      expect(copy.scale).toEqual(src.scale)
      expect(copy.pivot).toEqual(src.pivot)
      expect(copy.name).toBe(`${src.name} copy`)
      expect(copy.mesh.vertices.map((v) => v.position)).toEqual(src.mesh.vertices.map((v) => v.position))
      // World placement identical vertex-for-vertex.
      src.mesh.vertices.forEach((vertex, index) => {
        const a = chainPoint(doc, srcId, vertex.position)
        const b = chainPoint(doc, copyId, copy.mesh.vertices[index].position)
        expect(Math.abs(a.x - b.x)).toBeLessThan(1e-8)
        expect(Math.abs(a.y - b.y)).toBeLessThan(1e-8)
        expect(Math.abs(a.z - b.z)).toBeLessThan(1e-8)
      })
    }
    if (result.ok) {
      expect(result.affected.groupIds).toContain('cpy-ship')
      expect(result.affected.partIds).toContain('cpy-part-sail')
    }
    // Source subtree untouched.
    expect(findPart(doc, 'part-keel')).toBe(findPart(start, 'part-keel'))
    expect(doc.parts).toHaveLength(5)
    expect(doc.groups).toHaveLength(4)
  })

  it('offset shifts only the copy root in parent space', () => {
    const start = shipDoc()
    const { session, api } = setup(start)
    expect(api.execute(batch(0, [duplicate({ offset: { x: 10, y: 0, z: -1 } })])).ok).toBe(true)
    const root = findGroup(session.document, 'cpy-ship')
    const src = findGroup(start, 'ship')
    expect(root.position).toEqual({
      x: src.position.x + 10, y: src.position.y, z: src.position.z - 1,
    })
    expect(root.rotation).toEqual(src.rotation)
    expect(findGroup(session.document, 'cpy-hull-group').position)
      .toEqual(findGroup(start, 'hull-group').position)
  })

  it('paint and transforms are independent in both directions', () => {
    const { session, api } = setup(shipDoc())
    expect(api.execute(batch(0, [{ type: 'make-face-paintable', faceId: 'part-keel-face-front' }])).ok).toBe(true)
    expect(api.execute(batch(1, [{ type: 'fill-face', faceId: 'part-keel-face-front', color: [200, 10, 10, 255] }])).ok).toBe(true)
    const sourceFace = findPart(session.document, 'part-keel').mesh.faces[2] as MappedFace
    const sourceBytes = slotBytes(findTexture(session.document, sourceFace.textureId), sourceFace.slot)

    expect(api.execute(batch(2, [duplicate()])).ok).toBe(true)
    const copyFace = findPart(session.document, 'cpy-part-keel').mesh.faces[2] as MappedFace
    expect(copyFace.id).not.toBe(sourceFace.id)
    expect(copyFace.slot).not.toBe(sourceFace.slot)
    const atlas = () => findTexture(session.document, sourceFace.textureId)
    expect(slotBytes(atlas(), copyFace.slot)).toEqual(sourceBytes)

    // Edit the copy: source pixels and transform unchanged.
    expect(api.execute(batch(3, [{ type: 'fill-face', faceId: copyFace.id, color: [0, 220, 0, 255] }])).ok).toBe(true)
    expect(slotBytes(atlas(), sourceFace.slot)).toEqual(sourceBytes)
    const sourcePos = findPart(session.document, 'part-keel').position
    expect(api.execute(batch(4, [{
      type: 'transform-part', partId: 'cpy-part-keel', position: { x: 99, y: 0, z: 0 },
    }])).ok).toBe(true)
    expect(findPart(session.document, 'part-keel').position).toEqual(sourcePos)

    // Edit the source: copy pixels unchanged.
    const copyBytes = slotBytes(atlas(), copyFace.slot)
    expect(api.execute(batch(5, [{ type: 'fill-face', faceId: sourceFace.id, color: [0, 0, 220, 255] }])).ok).toBe(true)
    expect(slotBytes(atlas(), copyFace.slot)).toEqual(copyBytes)
  })

  it('one undo removes the whole copy', () => {
    const start = shipDoc()
    const { session, api } = setup(start)
    expect(api.execute(batch(0, [duplicate()])).ok).toBe(true)
    expect(session.document.groups).toHaveLength(4)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })
})

describe('duplicate-group rejections', () => {
  it('rejects unknown group and part-as-group', () => {
    const start = shipDoc()
    const { session, api } = setup(start)
    for (const groupId of ['missing', 'part-keel']) {
      const result = expectRejected(api, session, start, batch(0, [duplicate({ groupId })]))
      expect(issuesOf(result)).toContainEqual(
        expect.objectContaining({ code: 'unknown-group', path: 'commands[0].groupId', field: 'groupId' }),
      )
    }
  })

  it('rejects locked descendant part and locked root', () => {
    const start = shipDoc()
    for (const locked of ['part-sail', 'ship']) {
      const run = setup(start, [locked])
      const result = expectRejected(run.api, run.session, start, batch(0, [duplicate()]))
      expect(issuesOf(result)).toContainEqual(expect.objectContaining({ code: 'part-locked' }))
    }
  })

  it('rejects keyed parts and keyed groups in the subtree', () => {
    const start = shipDoc()
    for (const nodeId of ['part-sail', 'hull-group']) {
      const keyed = createProject({
        groups: start.groups,
        parts: start.parts,
        clips: [{
          id: 'clip-1', name: 'Wave', endFrame: 24, loop: false,
          tracks: [{ nodeId, keys: [{ frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } }] }],
        }],
      })
      const run = setup(keyed)
      const result = expectRejected(run.api, run.session, keyed, batch(0, [duplicate()]))
      expect(issuesOf(result)).toContainEqual(
        expect.objectContaining({ code: 'keyed-subtree', path: 'commands[0].groupId', field: 'groupId' }),
      )
    }
  })

  it('rejects Shared Rig controls in the subtree', () => {
    const start = shipDoc()
    const rigged = captureSharedRig(start, 'ship', 'car')
    const run = setup(rigged)
    const result = expectRejected(run.api, run.session, rigged, batch(0, [duplicate()]))
    expect(issuesOf(result)).toContainEqual(
      expect.objectContaining({ code: 'duplicate-group-rig-member', path: 'commands[0].groupId', field: 'groupId' }),
    )
  })

  it('rejects id collisions and overlong generated ids preflight', () => {
    const start = shipDoc()
    const blocker = group('cpy-hull-group', 'Blocker', null)
    const withBlocker = createProject({ groups: [...start.groups, blocker], parts: start.parts })
    const run = setup(withBlocker)
    const result = expectRejected(run.api, run.session, withBlocker, batch(0, [duplicate()]))
    expect(issuesOf(result)).toContainEqual(
      expect.objectContaining({ code: 'duplicate-id', path: 'commands[0].idPrefix', field: 'idPrefix' }),
    )

    const longIdPart = boxPart('p'.repeat(120), { name: 'Long', parentGroupId: 'ship' })
    const longDoc = createProject({ groups: start.groups, parts: [...start.parts, longIdPart] })
    const run2 = setup(longDoc)
    const result2 = expectRejected(run2.api, run2.session, longDoc, batch(0, [duplicate({ idPrefix: 'copyxxxx' })]))
    expect(issuesOf(result2)).toContainEqual(
      expect.objectContaining({ code: 'invalid-id', path: 'commands[0].idPrefix', field: 'idPrefix' }),
    )
  })

  it('budget failure creates no partial group', () => {
    const fat = createProject({
      groups: [group('group-fat', 'Fat', null)],
      parts: [boxPart('part-fat', { parentGroupId: 'group-fat', faceCount: MAX_EXPANSION_FACES_PER_COMMAND + 1 })],
    })
    const run = setup(fat)
    const result = expectRejected(run.api, run.session, fat, batch(0, [duplicate({ groupId: 'group-fat' })]))
    expect(issuesOf(result)).toContainEqual(
      expect.objectContaining({ code: 'expansion-budget-exceeded', path: 'commands[0].groupId', field: 'groupId' }),
    )
    expect(run.session.document.groups.map((g) => g.id)).toEqual(['group-fat'])
  }, 30_000)
})

describe('instance-group stamped copies (I02)', () => {
  function fighterDoc(): ProjectDocument {
    const fighter = group('fighter', 'Fighter', null, {
      position: { x: 1, y: 0, z: 0 },
      rotation: quat(0, 0.3, 0),
    })
    const canopy = boxPart('part-canopy', {
      name: 'Canopy',
      parentGroupId: 'fighter',
      position: { x: 0, y: 1, z: 0 },
    })
    const hull = boxPart('part-hull', {
      name: 'Hull',
      parentGroupId: 'fighter',
      position: { x: 0, y: 0, z: 2 },
    })
    return createProject({ groups: [fighter], parts: [canopy, hull] })
  }

  function placements() {
    return [
      { id: 'stamp-1', position: { x: 0, y: 0, z: 0 } },
      { id: 'stamp-2', position: { x: 10, y: 0, z: 0 }, rotation: quat(0, Math.PI / 2, 0) },
      { id: 'stamp-3', position: { x: 20, y: 1, z: 0 }, scale: { x: 2, y: 2, z: 2 } },
      { id: 'stamp-4', position: { x: 30, y: 0, z: -5 }, name: 'Wingman Four' },
    ]
  }

  function stamp(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      type: 'instance-group',
      groupId: 'fighter',
      linked: false,
      placements: placements(),
      ...overrides,
    }
  }

  it('stamps four fighters at explicit poses in one undo step', () => {
    const start = fighterDoc()
    const { session, api } = setup(start)
    const result = api.execute(batch(0, [stamp()]))
    expect(result).toMatchObject({ ok: true, revision: 1 })
    if (!result.ok) return
    for (const placement of placements()) {
      expect(result.affected.groupIds).toContain(`${placement.id}-fighter`)
      expect(result.affected.partIds).toContain(`${placement.id}-part-canopy`)
      expect(result.affected.partIds).toContain(`${placement.id}-part-hull`)
      const root = findGroup(session.document, `${placement.id}-fighter`)
      expect(root.position).toEqual(placement.position)
      expect(root.name).toBe(
        'name' in placement ? placement.name : 'Fighter copy',
      )
    }
    expect(findGroup(session.document, 'stamp-2-fighter').rotation)
      .toEqual(quat(0, Math.PI / 2, 0))
    expect(findGroup(session.document, 'stamp-3-fighter').scale)
      .toEqual({ x: 2, y: 2, z: 2 })
    // Omitted rotation keeps the source root rotation.
    expect(findGroup(session.document, 'stamp-1-fighter').rotation)
      .toEqual(quat(0, 0.3, 0))
    // Source untouched; copies are independent nodes.
    expect(findGroup(session.document, 'fighter').position).toEqual({ x: 1, y: 0, z: 0 })
    expect(findPart(session.document, 'stamp-4-part-canopy').parentGroupId)
      .toBe('stamp-4-fighter')

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('normalizes a non-unit placement rotation like sibling transform applies (I02 repair)', () => {
    const start = fighterDoc()
    const { session, api } = setup(start)
    const result = api.execute(batch(0, [{
      type: 'instance-group',
      groupId: 'fighter',
      linked: false,
      placements: [
        {
          id: 'unit',
          position: { x: 0, y: 0, z: 0 },
          rotation: { x: 0, y: 1, z: 0, w: 0 },
        },
        {
          id: 'scaled',
          position: { x: 0, y: 0, z: 0 },
          rotation: { x: 0, y: 2, z: 0, w: 0 },
        },
      ],
    }]))
    expect(result.ok).toBe(true)
    const scaledRotation = findGroup(session.document, 'scaled-fighter').rotation
    expect(Math.hypot(
      scaledRotation.x, scaledRotation.y, scaledRotation.z, scaledRotation.w,
    )).toBeCloseTo(1, 12)
    expect(scaledRotation).toEqual({ x: 0, y: 1, z: 0, w: 0 })
    expect(scaledRotation).toEqual(findGroup(session.document, 'unit-fighter').rotation)
    // World pose identical to the equivalent unit-quaternion placement.
    expect(chainPoint(session.document, 'scaled-part-canopy', { x: 0, y: 0, z: 0 }))
      .toEqual(chainPoint(session.document, 'unit-part-canopy', { x: 0, y: 0, z: 0 }))
  })

  it('changing one stamped canopy leaves source and siblings untouched', () => {
    const start = fighterDoc()
    const { session, api } = setup(start)
    expect(api.execute(batch(0, [stamp()])).ok).toBe(true)
    const sourceColor = [...findPart(session.document, 'part-canopy').mesh.faces[0].baseColor]
    const siblingColor = [
      ...findPart(session.document, 'stamp-1-part-canopy').mesh.faces[0].baseColor,
    ]

    const changed = api.execute(batch(1, [{
      type: 'set-part',
      partId: 'stamp-2-part-canopy',
      baseColor: [255, 0, 0, 255],
    }]))
    expect(changed.ok).toBe(true)
    expect(findPart(session.document, 'stamp-2-part-canopy').mesh.faces[0].baseColor)
      .toEqual([255, 0, 0, 255])
    expect([...findPart(session.document, 'part-canopy').mesh.faces[0].baseColor])
      .toEqual(sourceColor)
    expect([...findPart(session.document, 'stamp-1-part-canopy').mesh.faces[0].baseColor])
      .toEqual(siblingColor)

    expect(session.undo()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('duplicate placement ids and linked mode abort before any copy', () => {
    const start = fighterDoc()
    const { session, api } = setup(start)
    const dupPlacements = placements()
    dupPlacements[1] = { ...dupPlacements[1], id: 'stamp-1' }
    const dup = expectRejected(api, session, start, batch(0, [stamp({ placements: dupPlacements })]))
    expect(issuesOf(dup)).toContainEqual(expect.objectContaining({
      code: 'duplicate-id',
      path: 'commands[0].placements[1].id',
      commandIndex: 0,
    }))

    // I03: linked:true is now accepted (records source links); a
    // non-boolean linked value still rejects invalid-link-mode.
    expect(validateEditBatch(batch(0, [stamp({ linked: true })]))).toEqual([])
    const linked = validateEditBatch(batch(0, [stamp({ linked: 'yes' })]))
    expect(linked).toContainEqual(expect.objectContaining({
      code: 'invalid-link-mode',
      path: 'commands[0].linked',
      commandIndex: 0,
    }))
    expect(session.document).toBe(start)
  })

  it('generated-id collision and keyed sources abort the whole stamp', () => {
    const blocker = group('stamp-1-fighter', 'Blocker', null)
    const blockedDoc = createProject({
      groups: [...fighterDoc().groups, blocker],
      parts: fighterDoc().parts,
    })
    const blocked = setup(blockedDoc)
    const collision = expectRejected(
      blocked.api, blocked.session, blockedDoc, batch(0, [stamp()]),
    )
    expect(issuesOf(collision)).toContainEqual(expect.objectContaining({
      code: 'duplicate-id',
      path: 'commands[0].placements[0].id',
    }))
    expect(blocked.session.document.groups.map((g) => g.id)).toEqual(['fighter', 'stamp-1-fighter'])

    const keyed = {
      ...fighterDoc(),
      clips: [{
        id: 'clip-fighter',
        name: 'Fighter',
        endFrame: 24,
        loop: false,
        tracks: [{
          nodeId: 'part-canopy',
          keys: [{
            frame: 0,
            position: { x: 0, y: 1, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          }],
        }],
      }],
    }
    const run = setup(keyed)
    const rejected = expectRejected(run.api, run.session, keyed, batch(0, [stamp()]))
    expect(issuesOf(rejected)).toContainEqual(expect.objectContaining({
      code: 'keyed-subtree',
      path: 'commands[0].groupId',
    }))
  })
})

describe('linked instance stamps and status (I03)', () => {
  function linkedStamp(overrides: Record<string, unknown> = {}) {
    return {
      type: 'instance-group',
      groupId: 'ship',
      linked: true,
      placements: [
        { id: 'wing-a', position: { x: 10, y: 0, z: 0 } },
        { id: 'wing-b', position: { x: 20, y: 0, z: 0 } },
      ],
      ...overrides,
    }
  }

  function instancesOf(session: EditorSession) {
    const api = createLiveEditorApi({ session })
    return api.inspectDetails({ kind: 'instances' }) as unknown as {
      kind: string
      items: Array<{
        copyRootId: string
        sourceGroupId: string
        status: string
        nodeCount: number
      }>
    }
  }

  it('stamps two linked wings with correspondence and signature; both current', () => {
    const start = shipDoc()
    const { session, api } = setup(start)
    expect(api.execute(batch(0, [linkedStamp()])).ok).toBe(true)

    const links = session.document.instanceLinks!
    expect(links).toHaveLength(2)
    expect(links.map((link) => link.copyRootId).sort()).toEqual(['wing-a-ship', 'wing-b-ship'])
    for (const link of links) {
      expect(link.sourceGroupId).toBe('ship')
      expect(link.signature).toMatch(/^[0-9a-f]{64}$/)
      expect(link.nodeIds['part-keel']).toBe(`${link.copyRootId.replace('-ship', '')}-part-keel`)
      expect(link.nodeIds['hull-group']).toBeDefined()
      expect(link.faceIds).toBeDefined()
    }
    // Both links share the same source signature.
    expect(links[0].signature).toBe(links[1].signature)

    const inspected = instancesOf(session)
    expect(inspected.kind).toBe('instances')
    expect(inspected.items.map((item) => [item.copyRootId, item.status])).toEqual([
      ['wing-a-ship', 'current'],
      ['wing-b-ship', 'current'],
    ])
    expect(inspected.items[0].nodeCount).toBeGreaterThan(0)
  })

  it('a changed source reports stale; a missing source reports broken with geometry intact', () => {
    const start = shipDoc()
    const { session, api } = setup(start)
    expect(api.execute(batch(0, [linkedStamp()])).ok).toBe(true)
    const stampedPartCount = session.document.parts.length

    // I07 propagation: the source move refreshes copies in the same
    // commit, so links read current (not stale) immediately after.
    expect(api.execute(batch(1, [{
      type: 'transform-part',
      partId: 'part-keel',
      position: { x: 99, y: 0, z: 0 },
    }])).ok).toBe(true)
    expect(instancesOf(session).items.map((item) => item.status))
      .toEqual(['current', 'current'])
    expect(findPart(session.document, 'wing-a-part-keel').position)
      .toEqual({ x: 99, y: 0, z: 0 })

    const brokenDoc: ProjectDocument = {
      ...session.document,
      groups: session.document.groups
        .filter((group) => group.id !== 'ship')
        .map((group) =>
          group.parentGroupId === 'ship' ? { ...group, parentGroupId: null } : group,
        ),
      parts: session.document.parts.map((part) =>
        part.parentGroupId === 'ship' ? { ...part, parentGroupId: null } : part,
      ),
    }
    const brokenSession = new EditorSession(brokenDoc)
    const broken = instancesOf(brokenSession)
    expect(broken.items.map((item) => item.status)).toEqual(['broken', 'broken'])
    // Ordinary materialized geometry survives the missing reference.
    expect(brokenSession.document.parts).toHaveLength(stampedPartCount)
    expect(brokenSession.document.parts.some((part) => part.id === 'wing-a-part-keel'))
      .toBe(true)
  })

  it('linked:false stamps record no links', () => {
    const start = shipDoc()
    const { session, api } = setup(start)
    expect(api.execute(batch(0, [{
      type: 'instance-group',
      groupId: 'ship',
      linked: false,
      placements: [{ id: 'solo', position: { x: 10, y: 0, z: 0 } }],
    }])).ok).toBe(true)
    expect(session.document.instanceLinks).toBeUndefined()
    expect(instancesOf(session).items).toEqual([])
  })
})

describe('detach linked instance (I04)', () => {
  function linkedShip() {
    const start = shipDoc()
    const run = setup(start)
    expect(run.api.execute(batch(0, [{
      type: 'instance-group',
      groupId: 'ship',
      linked: true,
      placements: [
        { id: 'wing-a', position: { x: 10, y: 0, z: 0 } },
        { id: 'wing-b', position: { x: 20, y: 0, z: 0 } },
      ],
    }])).ok).toBe(true)
    return run
  }

  it('linked descendants reject geometry edits with a detach hint; root placement and material overrides pass', () => {
    const { session, api } = linkedShip()
    const start = session.document

    const move = api.execute(batch(1, [{
      type: 'transform-part',
      partId: 'wing-a-part-keel',
      position: { x: 99, y: 0, z: 0 },
    }]))
    expect(move.ok).toBe(false)
    if (!move.ok) {
      expect(move.issues).toContainEqual(expect.objectContaining({
        code: 'linked-instance',
      }))
      expect(move.issues[0].message).toContain('make-unique')
    }
    expect(session.document).toBe(start)

    const paint = api.execute(batch(1, [{
      type: 'fill-face',
      faceId: findPart(session.document, 'wing-a-part-keel').mesh.faces[0].id,
      color: [255, 0, 0, 255],
    }]))
    expect(paint.ok).toBe(false)
    if (!paint.ok) {
      expect(paint.issues).toContainEqual(expect.objectContaining({
        code: 'linked-instance',
      }))
    }
    expect(session.document).toBe(start)

    // Root placement is allowed.
    expect(api.execute(batch(1, [{
      type: 'transform-group',
      groupId: 'wing-a-ship',
      position: { x: 11, y: 0, z: 0 },
    }])).ok).toBe(true)
    expect(findGroup(session.document, 'wing-a-ship').position).toEqual({ x: 11, y: 0, z: 0 })

    // Material override on a linked descendant is allowed.
    expect(api.execute(batch(2, [{
      type: 'create-material',
      materialId: 'mat-override',
      name: 'Override',
      color: [10, 20, 30, 255],
    }, {
      type: 'assign-material',
      materialId: 'mat-override',
      selector: { faceIds: [findPart(session.document, 'wing-b-part-keel').mesh.faces[0].id] },
    }])).ok).toBe(true)
  })

  it('make-unique clears only the selected link; repaint works after detach; undo restores the link', () => {
    const { session, api } = linkedShip()
    const stampedDoc = session.document
    const partsBefore = stampedDoc.parts
    const keelFaceId = findPart(stampedDoc, 'wing-a-part-keel').mesh.faces[0].id

    const detached = api.execute(batch(1, [{
      type: 'make-unique',
      copyRootId: 'wing-a-ship',
    }]))
    expect(detached.ok).toBe(true)
    expect(session.document.instanceLinks).toHaveLength(1)
    expect(session.document.instanceLinks![0].copyRootId).toBe('wing-b-ship')
    // Meshes unmoved: same parts array, same transforms.
    expect(session.document.parts).toBe(partsBefore)

    // Repaint the detached wing independently (allocate + fill), while
    // the still-linked wing's same edit rejects.
    expect(api.execute(batch(2, [{
      type: 'make-face-paintable',
      faceId: keelFaceId,
    }])).ok).toBe(true)
    expect(api.execute(batch(3, [{
      type: 'fill-face',
      faceId: keelFaceId,
      color: [255, 0, 0, 255],
    }])).ok).toBe(true)
    const linkedFaceId = findPart(session.document, 'wing-b-part-keel').mesh.faces[0].id
    const stillLinked = api.execute(batch(4, [{
      type: 'make-face-paintable',
      faceId: linkedFaceId,
    }]))
    expect(stillLinked.ok).toBe(false)
    if (!stillLinked.ok) {
      expect(stillLinked.issues).toContainEqual(expect.objectContaining({
        code: 'linked-instance',
      }))
    }

    // Undo repaint, allocation, then detach: the link comes back.
    expect(session.undo()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(stampedDoc)
    expect(session.document.instanceLinks).toHaveLength(2)
  })

  it('source deletion is protected while linked; unknown detach targets reject atomically', () => {
    const { session, api } = linkedShip()
    const start = session.document
    const del = api.execute(batch(1, [{
      type: 'delete-part',
      partId: 'part-keel',
    }]))
    expect(del.ok).toBe(false)
    if (!del.ok) {
      expect(del.issues).toContainEqual(expect.objectContaining({
        code: 'linked-instance',
      }))
    }
    expect(session.document).toBe(start)

    const unknown = api.execute(batch(1, [{
      type: 'make-unique',
      copyRootId: 'no-such-copy',
    }]))
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) {
      expect(unknown.issues).toContainEqual(expect.objectContaining({
        code: 'unknown-instance',
        field: 'copyRootId',
      }))
    }
    expect(session.document).toBe(start)
  })

  it('guard covers transform-parts, animate, distribute, wrap, generation parents, metadata and panelize (repair)', () => {
    const { session, api } = linkedShip()
    const start = session.document
    const wingFace = findPart(start, 'wing-a-part-keel').mesh.faces[0].id
    const sourceFace = findPart(start, 'part-sail').mesh.faces[0].id
    const expectLinkedReject = (command: Record<string, unknown>) => {
      const result = api.execute(batch(1, [command]))
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.issues).toContainEqual(expect.objectContaining({
          code: 'linked-instance',
        }))
      }
      expect(session.document).toBe(start)
    }

    expectLinkedReject({
      type: 'transform-parts',
      partIds: ['wing-a-part-keel', 'wing-a-part-sail'],
      translation: { x: 1, y: 0, z: 0 },
    })
    expectLinkedReject({
      type: 'animate-rotation',
      clipId: 'clip-missing',
      nodeId: 'wing-a-part-keel',
      axis: 'y',
      turns: 1,
      startFrame: 0,
      endFrame: 24,
    })
    expectLinkedReject({
      type: 'distribute-details',
      partId: 'wing-a-part-keel',
      idPrefix: 'rivet-x',
      faceIds: [sourceFace],
      seed: 1,
      count: 2,
    })
    expectLinkedReject({
      type: 'wrap-around',
      detailPartId: 'wing-a-part-keel',
      cylinderPartId: 'part-sail',
      idPrefix: 'wrap-x',
      startAngleDegrees: 0,
      sweepDegrees: 90,
    })
    expectLinkedReject({
      type: 'wrap-around',
      detailPartId: 'part-keel',
      cylinderPartId: 'wing-a-part-sail',
      idPrefix: 'wrap-y',
      startAngleDegrees: 0,
      sweepDegrees: 90,
    })
    expectLinkedReject({
      type: 'create-arc',
      position: { x: 0, y: 0, z: 0 },
      parentGroupId: 'wing-a-hull-group',
      radius: 2,
      tubeRadius: 0.5,
      spanDegrees: 90,
      arcSegments: 8,
      tubeSegments: 8,
    })
    expectLinkedReject({
      type: 'set-metadata',
      nodeId: 'wing-a-part-keel',
      extras: { a: 1 },
    })
    expectLinkedReject({
      type: 'panelize-quad',
      partId: 'wing-a-part-keel',
      faceId: wingFace,
      groupId: 'panels-x',
      rows: 2,
      columns: 2,
      gap: 0.1,
      thickness: 0.1,
    })

    // Root placement via animate on the copy root stays allowed.
    expect(api.execute(batch(1, [{
      type: 'create-clip',
      clipId: 'clip-root',
      name: 'Root',
      endFrame: 288,
    }])).ok).toBe(true)
    expect(api.execute(batch(2, [{
      type: 'animate-rotation',
      clipId: 'clip-root',
      nodeId: 'wing-a-ship',
      axis: 'y',
      turns: 1,
      startFrame: 0,
      endFrame: 288,
    }])).ok).toBe(true)
  })

  it('set-sheet-layout on a descendant-owned texture rejects (repair)', () => {
    const start = shipDoc()
    const sheeted = setup(start)
    expect(sheeted.api.execute(batch(0, [{
      type: 'create-paint-sheet',
      textureId: 'sheet-keel',
      name: 'Keel Sheet',
      partId: 'part-keel',
      faceId: findPart(start, 'part-keel').mesh.faces[0].id,
      width: 64,
      height: 64,
      background: [10, 10, 10, 255],
    }])).ok).toBe(true)
    expect(sheeted.api.execute(batch(1, [{
      type: 'instance-group',
      groupId: 'ship',
      linked: true,
      placements: [{ id: 'wing-a', position: { x: 10, y: 0, z: 0 } }],
    }])).ok).toBe(true)
    const copyTexture = sheeted.session.document.textures.find(
      (texture) => texture.ownerPartId === 'wing-a-part-keel',
    )!
    const before = sheeted.session.document
    const rejected = sheeted.api.execute(batch(2, [{
      type: 'set-sheet-layout',
      textureId: copyTexture.id,
      regions: [{ name: 'r', x: 0, y: 0, width: 64, height: 64 }],
      locked: true,
    }]))
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.issues).toContainEqual(expect.objectContaining({
        code: 'linked-instance',
        field: 'textureId',
      }))
    }
    expect(sheeted.session.document).toBe(before)
  })

  it('scoped simplify/segments reject ancestor and scopeless scopes covering linked copies (repair)', () => {
    // Ancestor scope: fleet wraps ship; copies stamp under fleet.
    const fleetDoc = () => {
      const base = shipDoc()
      return createProject({
        groups: [
          group('fleet', 'Fleet', null),
          ...base.groups.map((g) =>
            g.id === 'ship' ? { ...g, parentGroupId: 'fleet' } : g,
          ),
        ],
        parts: base.parts,
      })
    }
    const start = fleetDoc()
    const run = setup(start)
    expect(run.api.execute(batch(0, [{
      type: 'instance-group',
      groupId: 'ship',
      linked: true,
      placements: [{ id: 'wing-a', position: { x: 10, y: 0, z: 0 } }],
    }])).ok).toBe(true)
    const stamped = run.session.document
    expect(findGroup(stamped, 'wing-a-ship').parentGroupId).toBe('fleet')

    const expectLinkedReject = (command: Record<string, unknown>, revision: number) => {
      const result = run.api.execute(batch(revision, [command]))
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.issues).toContainEqual(expect.objectContaining({
          code: 'linked-instance',
        }))
      }
      expect(run.session.document).toBe(stamped)
    }

    // Ancestor group + includeDescendants folds in the copy subtree.
    expectLinkedReject({
      type: 'simplify-parts',
      groupId: 'fleet',
      includeDescendants: true,
      previewRevision: 1,
    }, 1)
    expectLinkedReject({
      type: 'set-primitive-segments',
      groupId: 'fleet',
      includeDescendants: true,
      segments: 16,
      previewRevision: 1,
    }, 1)
    // Scopeless scope targets every part, copies included.
    expectLinkedReject({ type: 'simplify-parts', previewRevision: 1 }, 1)
    expectLinkedReject({ type: 'set-primitive-segments', segments: 16, previewRevision: 1 }, 1)
    // Scope naming the copy root itself: its member parts are linked
    // descendants (no root exemption for re-tessellation families).
    expectLinkedReject({
      type: 'simplify-parts',
      groupId: 'wing-a-ship',
      includeDescendants: true,
      previewRevision: 1,
    }, 1)

    // Regression: scoped simplify on an unlinked subtree still works.
    const plain = setup(fleetDoc())
    expect(plain.api.execute(batch(0, [{
      type: 'simplify-parts',
      groupId: 'fleet',
      includeDescendants: true,
      previewRevision: 0,
    }])).ok).toBe(true)
  })
})

describe('refresh linked instances (I05)', () => {
  function linkedShip() {
    const start = shipDoc()
    const run = setup(start)
    expect(run.api.execute(batch(0, [{
      type: 'instance-group',
      groupId: 'ship',
      linked: true,
      placements: [
        { id: 'wing-a', position: { x: 10, y: 0, z: 0 } },
        { id: 'wing-b', position: { x: 20, y: 0, z: 0 } },
      ],
    }])).ok).toBe(true)
    return run
  }

  function instancesOf(session: EditorSession) {
    const api = createLiveEditorApi({ session })
    return api.inspectDetails({ kind: 'instances' }) as unknown as {
      items: Array<{ copyRootId: string; status: string }>
    }
  }

  it('resize/reposition source wing, refresh two copies, root poses kept', () => {
    const { session, api } = linkedShip()
    expect(api.execute(batch(1, [{
      type: 'transform-part',
      partId: 'part-keel',
      position: { x: 7, y: 8, z: 9 },
      scale: { x: 2, y: 3, z: 4 },
    }, {
      type: 'transform-group',
      groupId: 'hull-group',
      position: { x: -3, y: 0.5, z: 1 },
    }])).ok).toBe(true)
    // I07: copies already propagated in the same commit.
    expect(instancesOf(session).items.map((item) => item.status))
      .toEqual(['current', 'current'])

    expect(api.execute(batch(2, [{ type: 'refresh-instances' }])).ok).toBe(true)
    for (const prefix of ['wing-a', 'wing-b']) {
      const keel = findPart(session.document, `${prefix}-part-keel`)
      expect(keel.position).toEqual({ x: 7, y: 8, z: 9 })
      expect(keel.scale).toEqual({ x: 2, y: 3, z: 4 })
      expect(findGroup(session.document, `${prefix}-hull-group`).position)
        .toEqual({ x: -3, y: 0.5, z: 1 })
      // Vertex positions copied from the source part (same index).
      expect(keel.mesh.vertices.map((v) => v.position))
        .toEqual(findPart(session.document, 'part-keel').mesh.vertices.map((v) => v.position))
    }
    // Each copy root keeps its own placement.
    expect(findGroup(session.document, 'wing-a-ship').position).toEqual({ x: 10, y: 0, z: 0 })
    expect(findGroup(session.document, 'wing-b-ship').position).toEqual({ x: 20, y: 0, z: 0 })
    expect(instancesOf(session).items.map((item) => item.status))
      .toEqual(['current', 'current'])
  })

  it('detached copy remains unchanged by refresh; single-target refresh updates only that link', () => {
    const { session, api } = linkedShip()
    expect(api.execute(batch(1, [{
      type: 'make-unique',
      copyRootId: 'wing-a-ship',
    }])).ok).toBe(true)
    expect(api.execute(batch(2, [{
      type: 'transform-part',
      partId: 'part-keel',
      position: { x: 42, y: 0, z: 0 },
    }])).ok).toBe(true)
    expect(api.execute(batch(3, [{ type: 'refresh-instances' }])).ok).toBe(true)
    expect(findPart(session.document, 'wing-a-part-keel').position)
      .not.toEqual({ x: 42, y: 0, z: 0 })
    expect(findPart(session.document, 'wing-b-part-keel').position)
      .toEqual({ x: 42, y: 0, z: 0 })
    expect(instancesOf(session).items.map((item) => [item.copyRootId, item.status]))
      .toEqual([['wing-b-ship', 'current']])
  })

  it('topology mismatch is explicit and atomic', () => {
    // I08 supersedes this expectation: added source leaves now
    // reconcile in the same commit instead of rejecting. The explicit
    // mismatch case is pinned by the rect-mismatch/loop tests in the
    // I06/I08 suites; here the add reconciles and links stay current.
    const { session, api } = linkedShip()
    expect(api.execute(batch(1, [{
      type: 'add-part',
      partId: 'part-extra',
      primitive: 'box',
      position: { x: 0, y: 0, z: 0 },
      parentGroupId: 'ship',
    }])).ok).toBe(true)
    expect(findPart(session.document, 'wing-a-part-extra')).toBeDefined()
    expect(findPart(session.document, 'wing-b-part-extra')).toBeDefined()
    expect(instancesOf(session).items.map((item) => item.status))
      .toEqual(['current', 'current'])
  })
})

describe('refresh mapped paint in linked copies (I06)', () => {
  function paintedLinkedShip() {
    const start = shipDoc()
    const run = setup(start)
    const keelFaceId = findPart(start, 'part-keel').mesh.faces[0].id
    expect(run.api.execute(batch(0, [{
      type: 'make-face-paintable',
      faceId: keelFaceId,
    }])).ok).toBe(true)
    expect(run.api.execute(batch(1, [{
      type: 'instance-group',
      groupId: 'ship',
      linked: true,
      placements: [
        { id: 'wing-a', position: { x: 10, y: 0, z: 0 } },
        { id: 'wing-b', position: { x: 20, y: 0, z: 0 } },
      ],
    }])).ok).toBe(true)
    return { ...run, keelFaceId }
  }

  function slotBytes(document: ProjectDocument, partId: string, faceIndex = 0): number[] {
    const part = findPart(document, partId)
    const face = part.mesh.faces[faceIndex] as MappedFace
    const texture = document.textures.find((t) => t.id === face.textureId)!
    const location = paintSlotLocation(face.slot!, texture.width, texture.height)
    const bytes: number[] = []
    for (let row = 0; row < PAINT_SLOT_SIZE; row += 1) {
      const offset = ((location.y + row) * texture.width + location.x) * 4
      bytes.push(...texture.pixels.slice(offset, offset + PAINT_SLOT_SIZE * 4))
    }
    return bytes
  }

  function instancesOf(session: EditorSession) {
    const api = createLiveEditorApi({ session })
    return api.inspectDetails({ kind: 'instances' }) as unknown as {
      items: Array<{ copyRootId: string; status: string }>
    }
  }

  it('paint-only source edit reads stale, refresh propagates slot pixels + material binding to both copies', () => {
    const { session, api, keelFaceId } = paintedLinkedShip()
    const sourceSlotBefore = slotBytes(session.document, 'part-keel')
    const atlasBefore = Uint8Array.from(
      session.document.textures.find(
        (t) => t.id === (findPart(session.document, 'part-keel').mesh.faces[0] as MappedFace).textureId,
      )!.pixels,
    )
    const atlasId = (findPart(session.document, 'part-keel').mesh.faces[0] as MappedFace).textureId!

    // Paint-only source change (texture pixels; no record changes).
    expect(api.execute(batch(2, [{
      type: 'fill-face',
      faceId: keelFaceId,
      color: [200, 40, 40, 255],
    }])).ok).toBe(true)
    expect(slotBytes(session.document, 'part-keel')).not.toEqual(sourceSlotBefore)
    // I07 auto-propagation: copies already painted + current in the
    // same commit (signature scope includes mapped paint, so the
    // pre-refresh stale state is consumed by propagation itself).
    expect(instancesOf(session).items.map((item) => item.status))
      .toEqual(['current', 'current'])
    expect(slotBytes(session.document, 'wing-a-part-keel'))
      .toEqual(slotBytes(session.document, 'part-keel'))

    expect(api.execute(batch(3, [{ type: 'refresh-instances' }])).ok).toBe(true)
    const sourceSlot = slotBytes(session.document, 'part-keel')
    expect(slotBytes(session.document, 'wing-a-part-keel')).toEqual(sourceSlot)
    expect(slotBytes(session.document, 'wing-b-part-keel')).toEqual(sourceSlot)
    // Adjacent slots unchanged: every atlas texel outside the three
    // keel slots (source + two copies) is byte-identical.
    {
      const atlasAfter = session.document.textures.find((t) => t.id === atlasId)!
      const keelRects = ['part-keel', 'wing-a-part-keel', 'wing-b-part-keel'].map((partId) => {
        const face = findPart(session.document, partId).mesh.faces[0] as MappedFace
        const loc = paintSlotLocation(face.slot!, atlasAfter.width, atlasAfter.height)
        return { x: loc.x, y: loc.y }
      })
      const inKeelSlot = (x: number, y: number) =>
        keelRects.some(
          (rect) => x >= rect.x && x < rect.x + PAINT_SLOT_SIZE && y >= rect.y && y < rect.y + PAINT_SLOT_SIZE,
        )
      for (let y = 0; y < atlasAfter.height; y += 1) {
        for (let x = 0; x < atlasAfter.width; x += 1) {
          if (inKeelSlot(x, y)) continue
          const offset = (y * atlasAfter.width + x) * 4
          expect(Array.from(atlasAfter.pixels.slice(offset, offset + 4)))
            .toEqual(Array.from(atlasBefore.slice(offset, offset + 4)))
        }
      }
    }
    expect(instancesOf(session).items.map((item) => item.status))
      .toEqual(['current', 'current'])

    // Named material binding on the source face propagates too.
    // (Auto-propagation made the explicit refresh above a no-op, so
    // no revision was bumped there; this batch is revision 3.)
    expect(api.execute(batch(3, [{
      type: 'create-material',
      materialId: 'mat-keel',
      name: 'KeelMat',
      color: [1, 2, 3, 255],
    }, {
      type: 'assign-material',
      materialId: 'mat-keel',
      selector: { faceIds: [keelFaceId] },
    }])).ok).toBe(true)
    expect(api.execute(batch(4, [{ type: 'refresh-instances' }])).ok).toBe(true)
    expect(findPart(session.document, 'wing-a-part-keel').mesh.faces[0].materialId)
      .toBe('mat-keel')
    expect(findPart(session.document, 'wing-b-part-keel').mesh.faces[0].materialId)
      .toBe('mat-keel')
  })

  it('detached copy keeps its own paint through refresh', () => {
    const { session, api, keelFaceId } = paintedLinkedShip()
    expect(api.execute(batch(2, [{
      type: 'make-unique',
      copyRootId: 'wing-a-ship',
    }])).ok).toBe(true)
    const detachedBefore = slotBytes(session.document, 'wing-a-part-keel')
    expect(api.execute(batch(3, [{
      type: 'fill-face',
      faceId: keelFaceId,
      color: [0, 200, 0, 255],
    }])).ok).toBe(true)
    expect(api.execute(batch(4, [{ type: 'refresh-instances' }])).ok).toBe(true)
    expect(slotBytes(session.document, 'wing-a-part-keel')).toEqual(detachedBefore)
    expect(slotBytes(session.document, 'wing-b-part-keel'))
      .toEqual(slotBytes(session.document, 'part-keel'))
  })

  it('unrepresentable mapping aborts refresh atomically', () => {
    const { session, api } = paintedLinkedShip()
    const brokenDoc: ProjectDocument = {
      ...session.document,
      parts: session.document.parts.map((part) =>
        part.id === 'wing-a-part-keel'
          ? {
              ...part,
              mesh: {
                ...part.mesh,
                faces: part.mesh.faces.map((face, faceIndex) =>
                  faceIndex === 0
                    ? { ...face, textureId: null, slot: null, uvs: null }
                    : face,
                ),
              },
            }
          : part,
      ),
    }
    const brokenSession = new EditorSession(brokenDoc)
    const brokenApi = createLiveEditorApi({ session: brokenSession })
    const before = brokenSession.document
    const rejected = brokenApi.execute(batch(0, [{ type: 'refresh-instances' }]))
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.issues).toContainEqual(expect.objectContaining({
        code: 'topology-mismatch',
        field: 'copyRootId',
      }))
    }
    expect(brokenSession.document).toBe(before)
    void api
    void session
  })

  it('strip-mapped source (128x16 variable-res sheet): paint edit reads stale, refresh copies by bounds rect (repair)', () => {
    const start = shipDoc()
    const keelFaceId = findPart(start, 'part-keel').mesh.faces[0].id
    const run = setup(start)
    expect(run.api.execute(batch(0, [{
      type: 'allocate-face-region',
      textureId: 'sheet-strip',
      name: 'Strip',
      partId: 'part-keel',
      faceId: keelFaceId,
      width: 128,
      height: 16,
      background: [10, 10, 10, 255],
    }])).ok).toBe(true)
    expect(run.api.execute(batch(1, [{
      type: 'instance-group',
      groupId: 'ship',
      linked: true,
      placements: [{ id: 'wing-a', position: { x: 10, y: 0, z: 0 } }],
    }])).ok).toBe(true)

    const rectOf = (document: ProjectDocument, partId: string) => {
      const face = findPart(document, partId).mesh.faces[0] as MappedFace
      const texture = document.textures.find((t) => t.id === face.textureId)!
      return { face, texture, bounds: facePaintBounds(texture, face)! }
    }
    const sourceRect = rectOf(run.session.document, 'part-keel')
    expect([sourceRect.bounds.width, sourceRect.bounds.height]).toEqual([128, 16])
    const destRect = rectOf(run.session.document, 'wing-a-part-keel')
    expect([destRect.bounds.width, destRect.bounds.height]).toEqual([128, 16])

    // Paint-only edit on the strip auto-propagates in the same commit
    // (signature covers bounds-rect pixels); already current after fill.
    expect(run.api.execute(batch(2, [{
      type: 'fill-face',
      faceId: keelFaceId,
      color: [200, 40, 40, 255],
    }])).ok).toBe(true)
    expect(instancesOf(run.session).items.map((item) => [item.copyRootId, item.status]))
      .toEqual([['wing-a-ship', 'current']])

    // Refresh copies by rect; dest strip bytes equal the source strip.
    expect(run.api.execute(batch(3, [{ type: 'refresh-instances' }])).ok).toBe(true)
    const destAfter = rectOf(run.session.document, 'wing-a-part-keel')
    const srcAfter = rectOf(run.session.document, 'part-keel')
    const rectBytes = (
      texture: TextureRecord,
      bounds: { x: number; y: number; width: number; height: number },
    ) => {
      const bytes: number[] = []
      for (let row = 0; row < bounds.height; row += 1) {
        const offset = ((bounds.y + row) * texture.width + bounds.x) * 4
        bytes.push(...texture.pixels.slice(offset, offset + bounds.width * 4))
      }
      return bytes
    }
    expect(rectBytes(destAfter.texture, destAfter.bounds))
      .toEqual(rectBytes(srcAfter.texture, srcAfter.bounds))
    expect(instancesOf(run.session).items.map((item) => item.status)).toEqual(['current'])
  })

  it('rect size mismatch aborts refresh atomically (repair)', () => {
    const { session, api } = paintedLinkedShip()
    void api
    const shrunk: ProjectDocument = {
      ...session.document,
      parts: session.document.parts.map((part) =>
        part.id === 'wing-a-part-keel'
          ? {
              ...part,
              mesh: {
                ...part.mesh,
                faces: part.mesh.faces.map((face, faceIndex) =>
                  faceIndex === 0 && face.uvs !== null
                    ? {
                        ...face,
                        uvs: face.uvs.map((uv) => ({ u: uv.u * 0.5, v: uv.v * 0.5 })),
                      }
                    : face,
                ),
              },
            }
          : part,
      ),
    }
    const shrunkSession = new EditorSession(shrunk)
    const shrunkApi = createLiveEditorApi({ session: shrunkSession })
    const before = shrunkSession.document
    const rejected = shrunkApi.execute(batch(0, [{ type: 'refresh-instances' }]))
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.issues).toContainEqual(expect.objectContaining({
        code: 'topology-mismatch',
        field: 'copyRootId',
      }))
    }
    expect(shrunkSession.document).toBe(before)
  })
})

describe('per-instance material overrides (I07)', () => {
  function sourcedShip() {
    const start = shipDoc()
    const run = setup(start)
    const keelFaceId = findPart(start, 'part-keel').mesh.faces[0].id
    expect(run.api.execute(batch(0, [{
      type: 'create-material',
      materialId: 'mat-source',
      name: 'Source',
      color: [90, 90, 90, 255],
    }, {
      type: 'create-material',
      materialId: 'mat-teal',
      name: 'Teal',
      color: [0, 128, 128, 255],
    }, {
      type: 'create-material',
      materialId: 'mat-rust',
      name: 'Rust',
      color: [180, 80, 40, 255],
    }, {
      type: 'assign-material',
      materialId: 'mat-source',
      selector: { faceIds: [keelFaceId] },
    }])).ok).toBe(true)
    return { ...run, keelFaceId }
  }

  const keelMaterial = (session: EditorSession, partId: string) =>
    findPart(session.document, partId).mesh.faces[0].materialId

  it('stamp-time overrides resolve per instance and survive refresh', () => {
    const { session, api } = sourcedShip()
    expect(api.execute(batch(1, [{
      type: 'instance-group',
      groupId: 'ship',
      linked: true,
      placements: [
        {
          id: 'wing-a',
          position: { x: 10, y: 0, z: 0 },
          materialOverrides: { 'mat-source': 'mat-teal' },
        },
        {
          id: 'wing-b',
          position: { x: 20, y: 0, z: 0 },
          materialOverrides: { 'mat-source': 'mat-rust' },
        },
      ],
    }])).ok).toBe(true)
    expect(keelMaterial(session, 'wing-a-part-keel')).toBe('mat-teal')
    expect(keelMaterial(session, 'wing-b-part-keel')).toBe('mat-rust')
    expect(keelMaterial(session, 'part-keel')).toBe('mat-source')
    expect(session.document.instanceLinks).toHaveLength(2)
    expect(session.document.instanceLinks![0].materialOverrides)
      .toEqual({ 'mat-source': 'mat-teal' })

    // Refresh keeps overrides applied last (source binding re-copied, then override).
    expect(api.execute(batch(2, [{ type: 'refresh-instances' }])).ok).toBe(true)
    expect(keelMaterial(session, 'wing-a-part-keel')).toBe('mat-teal')
    expect(keelMaterial(session, 'wing-b-part-keel')).toBe('mat-rust')
  })

  it('set-instance-material-override applies immediately and clears back to source binding', () => {
    const { session, api } = sourcedShip()
    expect(api.execute(batch(1, [{
      type: 'instance-group',
      groupId: 'ship',
      linked: true,
      placements: [{ id: 'wing-a', position: { x: 10, y: 0, z: 0 } }],
    }])).ok).toBe(true)
    expect(keelMaterial(session, 'wing-a-part-keel')).toBe('mat-source')

    expect(api.execute(batch(2, [{
      type: 'set-instance-material-override',
      copyRootId: 'wing-a-ship',
      sourceMaterialId: 'mat-source',
      replacementMaterialId: 'mat-teal',
    }])).ok).toBe(true)
    expect(keelMaterial(session, 'wing-a-part-keel')).toBe('mat-teal')

    expect(api.execute(batch(3, [{
      type: 'set-instance-material-override',
      copyRootId: 'wing-a-ship',
      sourceMaterialId: 'mat-source',
      replacementMaterialId: null,
    }])).ok).toBe(true)
    expect(keelMaterial(session, 'wing-a-part-keel')).toBe('mat-source')
    expect(session.document.instanceLinks![0].materialOverrides)
      .toBeUndefined()
  })

  it('missing materials reject before any write', () => {
    const { session, api } = sourcedShip()
    const start = session.document
    const badStamp = api.execute(batch(1, [{
      type: 'instance-group',
      groupId: 'ship',
      linked: true,
      placements: [{
        id: 'wing-a',
        position: { x: 10, y: 0, z: 0 },
        materialOverrides: { 'mat-source': 'mat-missing' },
      }],
    }]))
    expect(badStamp.ok).toBe(false)
    if (!badStamp.ok) {
      expect(badStamp.issues).toContainEqual(expect.objectContaining({
        code: 'unknown-material',
      }))
    }
    expect(session.document).toBe(start)

    expect(api.execute(batch(1, [{
      type: 'instance-group',
      groupId: 'ship',
      linked: true,
      placements: [{ id: 'wing-a', position: { x: 10, y: 0, z: 0 } }],
    }])).ok).toBe(true)
    const stamped = session.document
    const badSet = api.execute(batch(2, [{
      type: 'set-instance-material-override',
      copyRootId: 'wing-a-ship',
      sourceMaterialId: 'mat-source',
      replacementMaterialId: 'mat-missing',
    }]))
    expect(badSet.ok).toBe(false)
    if (!badSet.ok) {
      expect(badSet.issues).toContainEqual(expect.objectContaining({
        code: 'unknown-material',
        field: 'replacementMaterialId',
      }))
    }
    expect(session.document).toBe(stamped)
  })
})

describe('propagate safe source edits in the same undo (I07)', () => {
  function linkedShip() {
    const start = shipDoc()
    const run = setup(start)
    expect(run.api.execute(batch(0, [{
      type: 'instance-group',
      groupId: 'ship',
      linked: true,
      placements: [
        { id: 'wing-a', position: { x: 10, y: 0, z: 0 } },
        { id: 'wing-b', position: { x: 20, y: 0, z: 0 } },
      ],
    }])).ok).toBe(true)
    return run
  }

  it('moving the source wing once updates both copies in the same commit; undo restores all three', () => {
    const { session, api } = linkedShip()
    const beforeOverlay = findPart(session.document, 'wing-a-part-keel').position

    expect(api.execute(batch(1, [{
      type: 'transform-part',
      partId: 'part-keel',
      position: { x: 42, y: 0, z: 0 },
    }])).ok).toBe(true)
    // Immediate propagation in the same commit (no refresh-instances call).
    expect(findPart(session.document, 'wing-a-part-keel').position).toEqual({ x: 42, y: 0, z: 0 })
    expect(findPart(session.document, 'wing-b-part-keel').position).toEqual({ x: 42, y: 0, z: 0 })
    // Root placements preserved.
    expect(findGroup(session.document, 'wing-a-ship').position).toEqual({ x: 10, y: 0, z: 0 })
    expect(findGroup(session.document, 'wing-b-ship').position).toEqual({ x: 20, y: 0, z: 0 })
    void beforeOverlay

    // One undo restores source and both copies together.
    expect(session.undo()).toBe(true)
    expect(findPart(session.document, 'part-keel').position).toEqual({ x: 2, y: 1, z: 0 })
    expect(findPart(session.document, 'wing-a-part-keel').position).toEqual({ x: 2, y: 1, z: 0 })
    expect(findPart(session.document, 'wing-b-part-keel').position).toEqual({ x: 2, y: 1, z: 0 })
  })

  it('detached copy is preserved and UI-style session.apply commits propagate too', () => {
    const { session, api } = linkedShip()
    expect(api.execute(batch(1, [{
      type: 'make-unique',
      copyRootId: 'wing-a-ship',
    }])).ok).toBe(true)

    // Direct session commit (the UI publish path) shares the hook.
    const moved = {
      ...session.document,
      parts: session.document.parts.map((part) =>
        part.id === 'part-keel'
          ? { ...part, position: { x: 77, y: 0, z: 0 } }
          : part,
      ),
    }
    expect(session.apply(() => moved)).toBe(true)
    expect(findPart(session.document, 'wing-b-part-keel').position)
      .toEqual({ x: 77, y: 0, z: 0 })
    expect(findPart(session.document, 'wing-a-part-keel').position)
      .toEqual({ x: 2, y: 1, z: 0 })
    expect(findGroup(session.document, 'wing-a-ship').position).toEqual({ x: 10, y: 0, z: 0 })
  })

  it('topology-breaking source edit reconciles in the same commit (I08 supersedes abort)', () => {
    const { session, api } = linkedShip()
    const start = session.document
    expect(api.execute(batch(1, [{
      type: 'add-part',
      partId: 'part-extra',
      primitive: 'box',
      position: { x: 0, y: 0, z: 0 },
      parentGroupId: 'ship',
    }])).ok).toBe(true)
    expect(findPart(session.document, 'wing-a-part-extra')).toBeDefined()
    expect(findPart(session.document, 'wing-b-part-extra')).toBeDefined()
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('unrelated edits skip unchanged sources (copies byte-untouched)', () => {
    const { session, api } = linkedShip()
    const wingKeelBefore = findPart(session.document, 'wing-a-part-keel')
    expect(api.execute(batch(1, [{
      type: 'transform-part',
      partId: 'part-outside',
      position: { x: 1, y: 1, z: 1 },
    }])).ok).toBe(true)
    expect(findPart(session.document, 'wing-a-part-keel')).toBe(wingKeelBefore)
  })
})

describe('reconcile added and removed source parts (I08)', () => {
  function linkedShip() {
    const start = shipDoc()
    const run = setup(start)
    expect(run.api.execute(batch(0, [{
      type: 'instance-group',
      groupId: 'ship',
      linked: true,
      placements: [
        { id: 'wing-a', position: { x: 10, y: 0, z: 0 } },
        { id: 'wing-b', position: { x: 20, y: 0, z: 0 } },
      ],
    }])).ok).toBe(true)
    return run
  }

  function instancesOf(session: EditorSession) {
    const api = createLiveEditorApi({ session })
    return api.inspectDetails({ kind: 'instances' }) as unknown as {
      items: Array<{ copyRootId: string; status: string }>
    }
  }

  it('attach a fin: added source leaf reconciles into both copies same-commit, identities stable', () => {
    const { session, api } = linkedShip()
    const keelDestBefore = findPart(session.document, 'wing-a-part-keel')
    expect(api.execute(batch(1, [{
      type: 'add-part',
      partId: 'part-fin',
      primitive: 'box',
      position: { x: 0, y: 2, z: 0 },
      parentGroupId: 'ship',
    }])).ok).toBe(true)

    for (const prefix of ['wing-a', 'wing-b']) {
      const fin = findPart(session.document, `${prefix}-part-fin`)
      expect(fin.parentGroupId).toBe(`${prefix}-ship`)
      expect(fin.position).toEqual({ x: 0, y: 2, z: 0 })
      const link = session.document.instanceLinks!.find(
        (candidate) => candidate.copyRootId === `${prefix}-ship`,
      )!
      expect(fin.mesh.faces.map((face) => face.id).sort()).toEqual(
        findPart(session.document, 'part-fin').mesh.faces.map(
          (face) => link.faceIds[face.id],
        ).sort(),
      )
    }
    // Unaffected dest identities stable (same ids/transform/faces).
    const keelAfter = findPart(session.document, 'wing-a-part-keel')
    expect(keelAfter.position).toEqual(keelDestBefore.position)
    expect(keelAfter.mesh.faces.map((face) => face.id))
      .toEqual(keelDestBefore.mesh.faces.map((face) => face.id))
    // Correspondence extended; links current.
    const link = session.document.instanceLinks!
      .find((candidate) => candidate.copyRootId === 'wing-a-ship')!
    expect(link.nodeIds['part-fin']).toBe('wing-a-part-fin')
    expect(link.faceIds[findPart(session.document, 'part-fin').mesh.faces[0].id])
      .toBe(findPart(session.document, 'wing-a-part-fin').mesh.faces[0].id)
    expect(instancesOf(session).items.map((item) => item.status))
      .toEqual(['current', 'current'])
  })

  it('remove a pod: deleted source leaf reconciles out of copies, no stale texture owner remains', () => {
    const start = shipDoc()
    const run = setup(start)
    const sailFaceId = findPart(start, 'part-sail').mesh.faces[0].id
    expect(run.api.execute(batch(0, [{
      type: 'create-paint-sheet',
      textureId: 'sheet-sail',
      name: 'Sail Sheet',
      partId: 'part-sail',
      faceId: sailFaceId,
      width: 64,
      height: 64,
      background: [10, 20, 30, 255],
    }])).ok).toBe(true)
    expect(run.api.execute(batch(1, [{
      type: 'instance-group',
      groupId: 'ship',
      linked: true,
      placements: [{ id: 'wing-a', position: { x: 10, y: 0, z: 0 } }],
    }])).ok).toBe(true)
    const copySheet = run.session.document.textures.find(
      (texture) => texture.ownerPartId === 'wing-a-part-sail',
    )
    expect(copySheet).toBeDefined()

    // Source pod removed at the document level (delete-part is guarded
    // while linked — see unsafe-deletion test), then refresh reconciles.
    const withoutSail: ProjectDocument = {
      ...run.session.document,
      parts: run.session.document.parts.filter((part) => part.id !== 'part-sail'),
      textures: run.session.document.textures.filter(
        (texture) => texture.ownerPartId !== 'part-sail',
      ),
    }
    const session2 = new EditorSession(withoutSail)
    const api2 = createLiveEditorApi({ session: session2 })
    expect(api2.execute(batch(0, [{ type: 'refresh-instances' }])).ok).toBe(true)
    expect(session2.document.parts.some((part) => part.id === 'wing-a-part-sail')).toBe(false)
    expect(session2.document.textures.some((texture) => texture.id === copySheet!.id))
      .toBe(false)
    expect(session2.document.textures.some(
      (texture) => texture.ownerPartId === 'wing-a-part-sail',
    )).toBe(false)
    const link = session2.document.instanceLinks![0]
    expect(link.nodeIds['part-sail']).toBeUndefined()
    expect(Object.values(link.faceIds)).not.toContain(
      findPart(stampedDocCopy(run.session.document), 'wing-a-part-sail')?.mesh.faces[0].id,
    )
    expect(instancesOf(session2).items.map((item) => item.status)).toEqual(['current'])
  })

  function stampedDocCopy(document: ProjectDocument): ProjectDocument {
    return document
  }

  it('unsafe deletion offers detach before it succeeds', () => {
    const { session, api } = linkedShip()
    const stamped = session.document
    const rejected = api.execute(batch(1, [{
      type: 'delete-part',
      partId: 'part-sail',
    }]))
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.issues).toContainEqual(expect.objectContaining({
        code: 'linked-instance',
      }))
      expect(rejected.issues[0].message).toContain('make-unique')
    }
    expect(session.document).toBe(stamped)

    // Detach both links, then the deletion lands; copies keep their sail.
    expect(api.execute(batch(1, [{ type: 'make-unique', copyRootId: 'wing-a-ship' }])).ok).toBe(true)
    expect(api.execute(batch(2, [{ type: 'make-unique', copyRootId: 'wing-b-ship' }])).ok).toBe(true)
    expect(api.execute(batch(3, [{
      type: 'delete-part',
      partId: 'part-sail',
    }])).ok).toBe(true)
    expect(findPart(session.document, 'wing-a-part-sail')).toBeDefined()
    expect(session.document.parts.some((part) => part.id === 'part-sail')).toBe(false)
  })

  it('survivor face removal/addition aborts publish atomically via direct session commit (repair)', () => {
    const { session } = linkedShip()
    const stamped = session.document
    const storedSignature = stamped.instanceLinks![0].signature
    const keel = findPart(stamped, 'part-keel')

    const expectTopologyAbort = (candidate: ProjectDocument) => {
      let caught: unknown
      try {
        session.apply(() => candidate)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeDefined()
      const issues = (caught as { issue?: { code?: string } }).issue
        ? [(caught as { issue: { code?: string } }).issue]
        : []
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'topology-mismatch',
      }))
      // Whole pre-edit document preserved; signature NOT advanced.
      expect(session.document).toBe(stamped)
      expect(session.document.instanceLinks![0].signature).toBe(storedSignature)
    }

    // Removed source face on a surviving part (dest extra face remains).
    const removedFace: ProjectDocument = {
      ...stamped,
      parts: stamped.parts.map((part) =>
        part.id === 'part-keel'
          ? { ...part, mesh: { ...part.mesh, faces: part.mesh.faces.slice(1) } }
          : part,
      ),
    }
    expectTopologyAbort(removedFace)

    // Added source face on a surviving part (no correspondence).
    const extraFace = { ...keel.mesh.faces[0], id: 'face-keel-extra' }
    const addedFace: ProjectDocument = {
      ...stamped,
      parts: stamped.parts.map((part) =>
        part.id === 'part-keel'
          ? { ...part, mesh: { ...part.mesh, faces: [...part.mesh.faces, extraFace] } }
          : part,
      ),
    }
    expectTopologyAbort(addedFace)
  })
})

describe('linked assembly management flow (I09)', () => {
  it('link two copies, alter one override, refresh, detach; GLB keeps ordinary copy meshes', async () => {
    const { exportProjectGlb } = await import('../export/exportGlb')
    const start = shipDoc()
    const { session, api } = setup(start)
    const keelFaceId = findPart(start, 'part-keel').mesh.faces[0].id
    expect(api.execute(batch(0, [{
      type: 'create-material', materialId: 'mat-source', name: 'Source', color: [90, 90, 90, 255],
    }, {
      type: 'create-material', materialId: 'mat-teal', name: 'Teal', color: [0, 128, 128, 255],
    }, {
      type: 'assign-material', materialId: 'mat-source', selector: { faceIds: [keelFaceId] },
    }])).ok).toBe(true)

    expect(api.execute(batch(1, [{
      type: 'instance-group',
      groupId: 'ship',
      linked: true,
      placements: [
        { id: 'wing-a', position: { x: 10, y: 0, z: 0 } },
        { id: 'wing-b', position: { x: 20, y: 0, z: 0 } },
      ],
    }])).ok).toBe(true)
    expect(session.document.instanceLinks).toHaveLength(2)

    // Alter one override (editor picker path): only wing-a resolves teal.
    expect(api.execute(batch(2, [{
      type: 'set-instance-material-override',
      copyRootId: 'wing-a-ship',
      sourceMaterialId: 'mat-source',
      replacementMaterialId: 'mat-teal',
    }])).ok).toBe(true)
    expect(findPart(session.document, 'wing-a-part-keel').mesh.faces[0].materialId).toBe('mat-teal')
    expect(findPart(session.document, 'wing-b-part-keel').mesh.faces[0].materialId).toBe('mat-source')

    // Refresh (editor action) keeps the override; detach leaves meshes put.
    // (A no-change refresh may not advance the revision, so pin dynamically.)
    expect(api.execute(batch(session.revision, [{ type: 'refresh-instances', copyRootId: 'wing-a-ship' }])).ok).toBe(true)
    expect(findPart(session.document, 'wing-a-part-keel').mesh.faces[0].materialId).toBe('mat-teal')
    const wingAKeelBefore = findPart(session.document, 'wing-a-part-keel')
    expect(api.execute(batch(session.revision, [{ type: 'make-unique', copyRootId: 'wing-a-ship' }])).ok).toBe(true)
    expect(session.document.instanceLinks).toHaveLength(1)
    expect(findPart(session.document, 'wing-a-part-keel')).toBe(wingAKeelBefore)

    // GLB proof: linked + detached copies are ordinary editable meshes.
    const bytes = new Uint8Array(await exportProjectGlb(session.document))
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const jsonLen = view.getUint32(12, true)
    const json = JSON.parse(
      new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)).replace(/\0+$/u, ''),
    )
    const nodeNames: string[] = (json.nodes ?? []).map((n: any) => n.name)
    expect(nodeNames).toEqual(expect.arrayContaining(['Keel copy']))
    expect(json.meshes.length).toBeGreaterThanOrEqual(6)
  })
})

describe('per-instance paint overrides (I09)', () => {
  function paintedLinkedShip(lockedPartIds: string[] = []) {
    const start = shipDoc()
    const run = setup(start, lockedPartIds)
    const keelFaceId = findPart(start, 'part-keel').mesh.faces[0].id
    expect(run.api.execute(batch(0, [{
      type: 'make-face-paintable',
      faceId: keelFaceId,
    }])).ok).toBe(true)
    expect(run.api.execute(batch(1, [{
      type: 'instance-group',
      groupId: 'ship',
      linked: true,
      placements: [
        { id: 'wing-a', position: { x: 10, y: 0, z: 0 } },
        { id: 'wing-b', position: { x: 20, y: 0, z: 0 } },
        { id: 'wing-c', position: { x: 30, y: 0, z: 0 } },
      ],
    }])).ok).toBe(true)
    const faceOf = (copyRootId: string) =>
      run.session.document.instanceLinks!.find(
        (candidate) => candidate.copyRootId === copyRootId,
      )!.faceIds[keelFaceId]
    return {
      ...run,
      keelFaceId,
      wingAFaceId: faceOf('wing-a-ship'),
      wingBFaceId: faceOf('wing-b-ship'),
      wingCFaceId: faceOf('wing-c-ship'),
    }
  }

  function slotBytes(document: ProjectDocument, partId: string): number[] {
    const face = findPart(document, partId).mesh.faces[0] as MappedFace
    const texture = findTexture(document, face.textureId!)
    const location = paintSlotLocation(face.slot!, texture.width, texture.height)
    const bytes: number[] = []
    for (let row = 0; row < PAINT_SLOT_SIZE; row += 1) {
      const offset = ((location.y + row) * texture.width + location.x) * 4
      bytes.push(...texture.pixels.slice(offset, offset + PAINT_SLOT_SIZE * 4))
    }
    return bytes
  }

  function instancesOf(session: EditorSession) {
    const api = createLiveEditorApi({ session })
    return api.inspectDetails({ kind: 'instances' }) as unknown as {
      items: Array<{
        copyRootId: string
        status: string
        paintOverrideCount: number
        paintOverridePartIds: string[]
      }>
    }
  }

  it('two copies take different signs, source paint/geometry refresh keeps them', () => {
    const { session, api, keelFaceId, wingAFaceId, wingBFaceId } = paintedLinkedShip()

    expect(api.execute(batch(session.revision, [{
      type: 'set-instance-paint-override',
      copyRootId: 'wing-a-ship',
      faceIds: [wingAFaceId],
    }, {
      type: 'set-instance-paint-override',
      copyRootId: 'wing-b-ship',
      faceIds: [wingBFaceId],
    }])).ok).toBe(true)
    expect(session.document.instanceLinks![0].paintOverrides)
      .toEqual({ 'part-keel': [keelFaceId] })
    expect(instancesOf(session).items.map((item) => ({
      id: item.copyRootId,
      count: item.paintOverrideCount,
      parts: item.paintOverridePartIds,
    }))).toEqual([
      { id: 'wing-a-ship', count: 1, parts: ['part-keel'] },
      { id: 'wing-b-ship', count: 1, parts: ['part-keel'] },
      { id: 'wing-c-ship', count: 0, parts: [] },
    ])

    // Existing paint ops author each protected copy face independently.
    const sourceBefore = slotBytes(session.document, 'part-keel')
    expect(api.execute(batch(session.revision, [{
      type: 'fill-face',
      faceId: wingAFaceId,
      color: [220, 30, 30, 255],
    }])).ok).toBe(true)
    expect(api.execute(batch(session.revision, [{
      type: 'fill-face',
      faceId: wingBFaceId,
      color: [30, 200, 40, 255],
    }])).ok).toBe(true)
    const signA = slotBytes(session.document, 'wing-a-part-keel')
    const signB = slotBytes(session.document, 'wing-b-part-keel')
    expect(signA).not.toEqual(signB)
    expect(slotBytes(session.document, 'part-keel')).toEqual(sourceBefore)

    // Source paint auto-propagates to wing-c; A/B keep their own signs.
    expect(api.execute(batch(session.revision, [{
      type: 'fill-face',
      faceId: keelFaceId,
      color: [20, 60, 220, 255],
    }])).ok).toBe(true)
    expect(slotBytes(session.document, 'wing-a-part-keel')).toEqual(signA)
    expect(slotBytes(session.document, 'wing-b-part-keel')).toEqual(signB)
    expect(slotBytes(session.document, 'wing-c-part-keel'))
      .toEqual(slotBytes(session.document, 'part-keel'))
    expect(slotBytes(session.document, 'part-keel')).not.toEqual(signA)

    // Source geometry update refreshes vertices but not the local paint.
    expect(api.execute(batch(session.revision, [{
      type: 'transform-part',
      partId: 'part-keel',
      position: { x: 7, y: 8, z: 9 },
    }])).ok).toBe(true)
    expect(slotBytes(session.document, 'wing-a-part-keel')).toEqual(signA)
    expect(slotBytes(session.document, 'wing-b-part-keel')).toEqual(signB)
    for (const prefix of ['wing-a', 'wing-b', 'wing-c']) {
      expect(findPart(session.document, `${prefix}-part-keel`).position)
        .toEqual({ x: 7, y: 8, z: 9 })
    }
    expect(instancesOf(session).items.every((item) => item.status === 'current')).toBe(true)

    // Explicit refresh after the geometry edit is also paint-safe.
    expect(api.execute(batch(session.revision, [{ type: 'refresh-instances' }])).ok).toBe(true)
    expect(slotBytes(session.document, 'wing-a-part-keel')).toEqual(signA)
    expect(slotBytes(session.document, 'wing-b-part-keel')).toEqual(signB)
  })

  it('clear restores source follow-through and undo restores the override', () => {
    const { session, api, keelFaceId, wingAFaceId } = paintedLinkedShip()
    expect(api.execute(batch(session.revision, [{
      type: 'set-instance-paint-override',
      copyRootId: 'wing-a-ship',
      faceIds: [wingAFaceId],
    }])).ok).toBe(true)
    expect(api.execute(batch(session.revision, [{
      type: 'fill-face',
      faceId: wingAFaceId,
      color: [220, 30, 30, 255],
    }])).ok).toBe(true)
    expect(api.execute(batch(session.revision, [{
      type: 'fill-face',
      faceId: keelFaceId,
      color: [20, 60, 220, 255],
    }])).ok).toBe(true)
    const localSign = slotBytes(session.document, 'wing-a-part-keel')
    const sourceSign = slotBytes(session.document, 'part-keel')
    expect(localSign).not.toEqual(sourceSign)

    expect(api.execute(batch(session.revision, [{
      type: 'clear-instance-paint-override',
      copyRootId: 'wing-a-ship',
      faceIds: [wingAFaceId],
    }])).ok).toBe(true)
    expect(session.document.instanceLinks![0].paintOverrides).toBeUndefined()
    // Pixels are untouched until refresh.
    expect(slotBytes(session.document, 'wing-a-part-keel')).toEqual(localSign)
    expect(api.execute(batch(session.revision, [{ type: 'refresh-instances' }])).ok).toBe(true)
    expect(slotBytes(session.document, 'wing-a-part-keel')).toEqual(sourceSign)

    // Undo the explicit refresh, then the clear: the override is restored
    // with its authored pixels and later source paint no longer lands.
    expect(session.undo()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document.instanceLinks![0].paintOverrides)
      .toEqual({ 'part-keel': [keelFaceId] })
    expect(slotBytes(session.document, 'wing-a-part-keel')).toEqual(localSign)
    expect(api.execute(batch(session.revision, [{
      type: 'fill-face',
      faceId: keelFaceId,
      color: [10, 200, 40, 255],
    }])).ok).toBe(true)
    expect(slotBytes(session.document, 'wing-a-part-keel')).toEqual(localSign)
  })

  it('detach preserves local paint and drops the override record', () => {
    const { session, api, wingAFaceId } = paintedLinkedShip()
    expect(api.execute(batch(session.revision, [{
      type: 'set-instance-paint-override',
      copyRootId: 'wing-a-ship',
      faceIds: [wingAFaceId],
    }])).ok).toBe(true)
    expect(api.execute(batch(session.revision, [{
      type: 'fill-face',
      faceId: wingAFaceId,
      color: [220, 30, 30, 255],
    }])).ok).toBe(true)
    const localSign = slotBytes(session.document, 'wing-a-part-keel')
    expect(api.execute(batch(session.revision, [{
      type: 'make-unique',
      copyRootId: 'wing-a-ship',
    }])).ok).toBe(true)
    expect(session.document.instanceLinks).toHaveLength(2)
    expect(session.document.instanceLinks![0].paintOverrides).toBeUndefined()
    expect(api.execute(batch(session.revision, [{ type: 'refresh-instances' }])).ok).toBe(true)
    expect(slotBytes(session.document, 'wing-a-part-keel')).toEqual(localSign)

    // Relinking after detach is a fresh stamp: new link, no paint override.
    expect(api.execute(batch(session.revision, [{
      type: 'instance-group',
      groupId: 'ship',
      linked: true,
      placements: [{ id: 'wing-a-relinked', position: { x: 40, y: 0, z: 0 } }],
    }])).ok).toBe(true)
    expect(session.document.instanceLinks).toHaveLength(3)
    const relinked = session.document.instanceLinks!.find(
      (link) => link.copyRootId === 'wing-a-relinked-ship',
    )!
    expect(relinked.paintOverrides).toBeUndefined()
    expect(relinked.sourceGroupId).toBe('ship')
  })

  it('target validation rejects foreign, unmapped and unknown faces atomically', () => {
    const { session, api, wingAFaceId } = paintedLinkedShip()
    const before = session.document
    const foreign = api.execute(batch(session.revision, [{
      type: 'set-instance-paint-override',
      copyRootId: 'wing-a-ship',
      faceIds: [findPart(session.document, 'part-outside').mesh.faces[0].id],
    }]))
    expect(foreign.ok).toBe(false)
    if (!foreign.ok) {
      expect(foreign.issues).toContainEqual(expect.objectContaining({ code: 'foreign-face' }))
    }
    expect(session.document).toBe(before)

    const solidDoc: ProjectDocument = {
      ...session.document,
      parts: session.document.parts.map((part) =>
        part.id === 'wing-a-part-keel'
          ? {
              ...part,
              mesh: {
                ...part.mesh,
                faces: part.mesh.faces.map((face) =>
                  face.id === wingAFaceId ? { ...face, textureId: null, slot: null, uvs: null } : face,
                ),
              },
            }
          : part,
      ),
    }
    const solidSession = new EditorSession(solidDoc)
    const solidApi = createLiveEditorApi({ session: solidSession })
    const unmapped = solidApi.execute(batch(0, [{
      type: 'set-instance-paint-override',
      copyRootId: 'wing-a-ship',
      faceIds: [wingAFaceId],
    }]))
    expect(unmapped.ok).toBe(false)
    if (!unmapped.ok) {
      expect(unmapped.issues).toContainEqual(expect.objectContaining({ code: 'unmapped-face' }))
    }
    expect(solidSession.document).toBe(solidDoc)
  })

  it('orphaned or UV-incompatible overrides reject with paint-override-conflict and no paint loss', () => {
    const { session, api, wingAFaceId } = paintedLinkedShip()
    expect(api.execute(batch(session.revision, [{
      type: 'set-instance-paint-override',
      copyRootId: 'wing-a-ship',
      faceIds: [wingAFaceId],
    }])).ok).toBe(true)
    const painted = session.document
    const localSign = slotBytes(painted, 'wing-a-part-keel')

    const orphaned: ProjectDocument = {
      ...painted,
      instanceLinks: painted.instanceLinks!.map((link) =>
        link.copyRootId === 'wing-a-ship'
          ? { ...link, paintOverrides: { 'part-keel': ['face-missing'] } }
          : link,
      ),
    }
    const orphanSession = new EditorSession(orphaned)
    const orphanApi = createLiveEditorApi({ session: orphanSession })
    const rejected = orphanApi.execute(batch(0, [{ type: 'refresh-instances' }]))
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.issues).toContainEqual(expect.objectContaining({
        code: 'paint-override-conflict',
        field: 'copyRootId',
      }))
    }
    expect(orphanSession.document).toBe(orphaned)

    const shrunk: ProjectDocument = {
      ...painted,
      parts: painted.parts.map((part) =>
        part.id === 'wing-a-part-keel'
          ? {
              ...part,
              mesh: {
                ...part.mesh,
                faces: part.mesh.faces.map((face) =>
                  face.id === wingAFaceId && face.uvs !== null
                    ? { ...face, uvs: face.uvs.map((uv) => ({ u: uv.u * 0.5, v: uv.v * 0.5 })) }
                    : face,
                ),
              },
            }
          : part,
      ),
    }
    const shrunkSession = new EditorSession(shrunk)
    const shrunkApi = createLiveEditorApi({ session: shrunkSession })
    const uvRejected = shrunkApi.execute(batch(0, [{ type: 'refresh-instances' }]))
    expect(uvRejected.ok).toBe(false)
    if (!uvRejected.ok) {
      expect(uvRejected.issues).toContainEqual(expect.objectContaining({
        code: 'paint-override-conflict',
      }))
    }
    expect(shrunkSession.document).toBe(shrunk)
    expect(slotBytes(shrunk, 'wing-a-part-keel')).toEqual(localSign)
  })

  it('texture paint outranks a named-material override on the same face', () => {
    const { session, api, keelFaceId, wingAFaceId } = paintedLinkedShip()
    expect(api.execute(batch(session.revision, [{
      type: 'create-material',
      materialId: 'mat-source',
      name: 'Source',
      color: [90, 90, 90, 255],
    }, {
      type: 'create-material',
      materialId: 'mat-teal',
      name: 'Teal',
      color: [0, 128, 128, 255],
    }, {
      type: 'assign-material',
      materialId: 'mat-source',
      selector: { faceIds: [keelFaceId] },
    }])).ok).toBe(true)
    expect(api.execute(batch(session.revision, [{
      type: 'set-instance-paint-override',
      copyRootId: 'wing-a-ship',
      faceIds: [wingAFaceId],
    }, {
      type: 'set-instance-material-override',
      copyRootId: 'wing-a-ship',
      sourceMaterialId: 'mat-source',
      replacementMaterialId: 'mat-teal',
    }])).ok).toBe(true)
    expect(api.execute(batch(session.revision, [{
      type: 'fill-face',
      faceId: wingAFaceId,
      color: [220, 30, 30, 255],
    }])).ok).toBe(true)
    const localSign = slotBytes(session.document, 'wing-a-part-keel')
    expect(findPart(session.document, 'wing-a-part-keel').mesh.faces[0].materialId)
      .toBe('mat-teal')
    expect(api.execute(batch(session.revision, [{ type: 'refresh-instances' }])).ok).toBe(true)
    expect(findPart(session.document, 'wing-a-part-keel').mesh.faces[0].materialId)
      .toBe('mat-teal')
    expect(slotBytes(session.document, 'wing-a-part-keel')).toEqual(localSign)
  })

  it('locked copy parts reject refresh before any paint or geometry is written', () => {
    const { session, api } = paintedLinkedShip(['wing-a-part-keel'])
    const before = session.document
    const rejected = api.execute(batch(session.revision, [{ type: 'refresh-instances' }]))
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.issues).toContainEqual(expect.objectContaining({
        code: 'part-locked',
        field: 'copyRootId',
      }))
    }
    expect(session.document).toBe(before)
  })
})
