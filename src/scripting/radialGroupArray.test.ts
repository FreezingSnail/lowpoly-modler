import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { encode as encodePng } from 'fast-png'
import {
  createGroup,
  createPart,
  createProject,
  type GroupRecord,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type TextureRecord,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { PAINT_SLOT_SIZE, paintSlotLocation } from '../paint/allocateUv'
import { createLiveEditorApi } from './liveEditorApi'
import {
  MAX_EXPANSION_STEPS_PER_COMMAND,
  validateEditBatch,
  type ChangesInspectionResult,
} from './editDsl'
import { planRadialGroupPlacements } from './radialGroupArray'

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

function axisQuat(axis: 'x' | 'y' | 'z', degrees: number): Quaternion {
  const vector =
    axis === 'x'
      ? new THREE.Vector3(1, 0, 0)
      : axis === 'y'
        ? new THREE.Vector3(0, 1, 0)
        : new THREE.Vector3(0, 0, 1)
  const q = new THREE.Quaternion().setFromAxisAngle(vector, (degrees * Math.PI) / 180)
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
    mesh.faces.push({
      id: `${id}-extra-face-${index}`,
      vertexIds: [mesh.vertices[0].id, mesh.vertices[1].id, mesh.vertices[2].id],
      baseColor: [9, 9, 9, 255],
      textureId: null,
      slot: null,
      uvs: null,
    })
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

/** One district assembly: a root group with a hull and a sign part. */
function districtDoc(options: {
  position?: Vec3
  rotation?: Quaternion
  parentGroupId?: string | null
  parent?: GroupRecord
  signFaceCount?: number
} = {}): ProjectDocument {
  const root = group('district', 'District', options.parentGroupId ?? null, {
    position: options.position ?? { x: 10, y: 0, z: 0 },
    rotation: options.rotation ?? { x: 0, y: 0, z: 0, w: 1 },
  })
  const hull = boxPart('district-hull', {
    name: 'Hull',
    parentGroupId: 'district',
    position: { x: 0, y: 0, z: 0 },
  })
  const sign = boxPart('district-sign', {
    name: 'Sign',
    parentGroupId: 'district',
    position: { x: 0, y: 2, z: 0 },
    faceCount: options.signFaceCount ?? 6,
  })
  return createProject({
    groups: options.parent === undefined ? [root] : [options.parent, root],
    parts: [hull, sign],
  })
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) throw new Error(`missing part ${partId}`)
  return part
}

function findGroup(document: ProjectDocument, groupId: string): GroupRecord {
  const found = document.groups.find((candidate) => candidate.id === groupId)
  if (found === undefined) throw new Error(`missing group ${groupId}`)
  return found
}

function findTexture(document: ProjectDocument, textureId: string): TextureRecord {
  const texture = document.textures.find((candidate) => candidate.id === textureId)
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

/** Radial group defaults: district root at (10,0,0), pivot origin, +y, 360deg, 16 slots. */
function radialGroup(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'radial-group-array',
    groupId: 'district',
    axis: 'y',
    pivot: { x: 0, y: 0, z: 0 },
    sweepDegrees: 360,
    count: 16,
    idPrefix: 'ring',
    ...overrides,
  }
}

function expectRejected(api: Api, session: EditorSession, doc: ProjectDocument, value: unknown) {
  const result = api.execute(value)
  expect(result.ok).toBe(false)
  expect(session.document).toBe(doc)
  return result
}

function issuesOf(result: ReturnType<Api['execute']>) {
  return result.ok ? [] : result.issues
}

function expectVecClose(actual: Vec3, expected: Vec3, eps = 1e-9) {
  expect(Math.abs(actual.x - expected.x)).toBeLessThan(eps)
  expect(Math.abs(actual.y - expected.y)).toBeLessThan(eps)
  expect(Math.abs(actual.z - expected.z)).toBeLessThan(eps)
}

function expectQuatClose(actual: Quaternion, expected: Quaternion, eps = 1e-9) {
  const sign = Math.sign(
    actual.x * expected.x + actual.y * expected.y + actual.z * expected.z + actual.w * expected.w,
  ) || 1
  expect(Math.abs(sign * actual.x - expected.x)).toBeLessThan(eps)
  expect(Math.abs(sign * actual.y - expected.y)).toBeLessThan(eps)
  expect(Math.abs(sign * actual.z - expected.z)).toBeLessThan(eps)
  expect(Math.abs(sign * actual.w - expected.w)).toBeLessThan(eps)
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

describe('radial-group-array planner math', () => {
  const source = { position: { x: 10, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } }

  it('complete rings divide by total slots and never duplicate the endpoint', () => {
    const placements = planRadialGroupPlacements({
      ...source,
      axis: 'y',
      pivot: { x: 0, y: 0, z: 0 },
      sweepDegrees: 360,
      count: 16,
      idPrefix: 'ring',
    })
    expect(placements.map((placement) => placement.id)).toEqual(
      Array.from({ length: 15 }, (_, index) => `ring-${index + 1}`),
    )
    expectVecClose(placements[0].position, {
      x: 10 * Math.cos(Math.PI / 8),
      y: 0,
      z: -10 * Math.sin(Math.PI / 8),
    })
    // Last slot stops at 337.5deg: no copy lands back on +X.
    const endpointDistance = Math.hypot(
      placements[14].position.x - source.position.x,
      placements[14].position.z - source.position.z,
    )
    expect(endpointDistance).toBeGreaterThan(1)
  })

  it('partial arcs are endpoint-inclusive and negative sweeps mirror the angle', () => {
    const partial = planRadialGroupPlacements({
      ...source,
      axis: 'y',
      pivot: { x: 0, y: 0, z: 0 },
      sweepDegrees: 180,
      count: 5,
      includeSource: false,
      idPrefix: 'arc',
    })
    expect(partial).toHaveLength(5)
    expectVecClose(partial[4].position, { x: -10, y: 0, z: 0 })
    expectQuatClose(partial[4].rotation, axisQuat('y', 180))

    const negative = planRadialGroupPlacements({
      ...source,
      axis: 'y',
      pivot: { x: 0, y: 0, z: 0 },
      sweepDegrees: -90,
      count: 4,
      includeSource: false,
      idPrefix: 'neg',
    })
    expectVecClose(negative[3].position, { x: 0, y: 0, z: 10 })
    expectQuatClose(negative[3].rotation, axisQuat('y', -90))
  })

  it('handles off-center pivots, phase, count one and alignRotation false', () => {
    const offCenter = planRadialGroupPlacements({
      ...source,
      axis: 'y',
      pivot: { x: 2, y: 0, z: 0 },
      sweepDegrees: 360,
      count: 4,
      includeSource: false,
      idPrefix: 'quad',
    })
    expect(offCenter).toHaveLength(4)
    // includeSource false counts 5 slots (count + 1), so the first copy is 72deg.
    const firstAngle = (2 * Math.PI) / 5
    expectVecClose(offCenter[0].position, {
      x: 2 + 8 * Math.cos(firstAngle),
      y: 0,
      z: -8 * Math.sin(firstAngle),
    })

    const phased = planRadialGroupPlacements({
      ...source,
      axis: 'y',
      pivot: { x: 0, y: 0, z: 0 },
      sweepDegrees: 90,
      count: 2,
      phaseDegrees: 90,
      idPrefix: 'phase',
    })
    // phase 90 + one 90deg step = 180deg.
    expectVecClose(phased[0].position, { x: -10, y: 0, z: 0 })

    expect(
      planRadialGroupPlacements({
        ...source,
        axis: 'y',
        pivot: { x: 0, y: 0, z: 0 },
        sweepDegrees: 360,
        count: 1,
        idPrefix: 'one',
      }),
    ).toEqual([])

    const fixed = planRadialGroupPlacements({
      ...source,
      rotation: quat(0, 0.4, 0),
      axis: 'y',
      pivot: { x: 0, y: 0, z: 0 },
      sweepDegrees: 360,
      count: 4,
      includeSource: false,
      alignRotation: false,
      idPrefix: 'fixed',
    })
    for (const placement of fixed) {
      expect(placement.rotation).toEqual(quat(0, 0.4, 0))
    }
  })
})

describe('radial-group-array validation', () => {
  const wrap = (command: unknown) => batch(0, [command])

  it('accepts minimal, explicit options and the step cap', () => {
    const ok = (command: unknown) => expect(validateEditBatch(wrap(command))).toEqual([])
    ok(radialGroup())
    ok(radialGroup({ includeSource: false }))
    ok(radialGroup({ linked: true }))
    ok(radialGroup({ count: 1 }))
    ok(radialGroup({ count: MAX_EXPANSION_STEPS_PER_COMMAND }))
    ok(radialGroup({ sweepDegrees: -360 }))
    ok(radialGroup({ sweepDegrees: 0 }))
    ok(radialGroup({ phaseDegrees: -45.5, alignRotation: false }))
  })

  it('requires groupId, axis, pivot, sweepDegrees, count and idPrefix', () => {
    for (const field of ['groupId', 'axis', 'pivot', 'sweepDegrees', 'count', 'idPrefix']) {
      const command = radialGroup()
      delete command[field]
      expect(validateEditBatch(wrap(command))).toContainEqual(
        expect.objectContaining({ code: 'missing-field', path: `commands[0].${field}`, field }),
      )
    }
  })

  it('rejects invalid axes, sweeps, phases, counts and booleans', () => {
    expect(validateEditBatch(wrap(radialGroup({ axis: 'w' })))).toContainEqual(
      expect.objectContaining({ code: 'invalid-axis', path: 'commands[0].axis' }),
    )
    for (const sweepDegrees of [361, -361, NaN, '90']) {
      expect(validateEditBatch(wrap(radialGroup({ sweepDegrees })))).toContainEqual(
        expect.objectContaining({ code: 'invalid-sweep', path: 'commands[0].sweepDegrees' }),
      )
    }
    expect(validateEditBatch(wrap(radialGroup({ phaseDegrees: NaN })))).toContainEqual(
      expect.objectContaining({ code: 'invalid-phase', path: 'commands[0].phaseDegrees' }),
    )
    expect(validateEditBatch(wrap(radialGroup({ alignRotation: 'yes' })))).toContainEqual(
      expect.objectContaining({ code: 'invalid-rotation-alignment', path: 'commands[0].alignRotation' }),
    )
    expect(validateEditBatch(wrap(radialGroup({ includeSource: 'yes' })))).toContainEqual(
      expect.objectContaining({ code: 'invalid-source-inclusion', path: 'commands[0].includeSource' }),
    )
    expect(validateEditBatch(wrap(radialGroup({ linked: 'yes' })))).toContainEqual(
      expect.objectContaining({ code: 'invalid-link-mode', path: 'commands[0].linked' }),
    )
    for (const count of [0, 257, 1.5, NaN]) {
      expect(validateEditBatch(wrap(radialGroup({ count })))).toContainEqual(
        expect.objectContaining({ code: 'invalid-count', path: 'commands[0].count' }),
      )
    }
    expect(validateEditBatch(wrap(radialGroup({ idPrefix: '' })))).toContainEqual(
      expect.objectContaining({ code: 'invalid-id', path: 'commands[0].idPrefix' }),
    )
    expect(
      validateEditBatch(wrap(radialGroup({ idPrefix: 'p'.repeat(127), count: 10 }))),
    ).toContainEqual(
      expect.objectContaining({ code: 'invalid-id', path: 'commands[0].idPrefix' }),
    )
  })
})

describe('radial-group-array district assemblies', () => {
  it('places 16 districts around a complete ring with no duplicate endpoint', () => {
    const start = districtDoc()
    const { session, api } = setup(start)
    const result = api.execute(batch(0, [radialGroup()]))
    expect(result).toMatchObject({ ok: true, revision: 1 })
    if (!result.ok) return
    expect(result.affected.groupIds).toHaveLength(15)
    expect(result.affected.partIds).toHaveLength(30)
    expect(session.document.groups).toHaveLength(16)
    expect(session.document.parts).toHaveLength(32)

    const positions = session.document.groups.map((candidate) => candidate.position)
    for (let left = 0; left < positions.length; left += 1) {
      for (let right = left + 1; right < positions.length; right += 1) {
        expect(
          Math.hypot(
            positions[left].x - positions[right].x,
            positions[left].y - positions[right].y,
            positions[left].z - positions[right].z,
          ),
        ).toBeGreaterThan(1e-6)
      }
    }

    for (let step = 1; step < 16; step += 1) {
      const copy = findGroup(session.document, `ring-${step}-district`)
      const angle = (step * 2 * Math.PI) / 16
      expectVecClose(copy.position, {
        x: 10 * Math.cos(angle),
        y: 0,
        z: -10 * Math.sin(angle),
      })
      expectQuatClose(copy.rotation, axisQuat('y', step * 22.5))
      expect(copy.parentGroupId).toBe(null)
      expect(findPart(session.document, `ring-${step}-district-hull`).parentGroupId).toBe(
        `ring-${step}-district`,
      )
      expect(findPart(session.document, `ring-${step}-district-sign`).position).toEqual({
        x: 0,
        y: 2,
        z: 0,
      })
    }
    expect(findGroup(session.document, 'district').position).toEqual({ x: 10, y: 0, z: 0 })

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('16-to-24 placement math matches explicit instance-group placements', () => {
    const start = districtDoc()
    const sixteen = setup(start)
    expect(sixteen.api.execute(batch(0, [radialGroup({ count: 16 })])).ok).toBe(true)
    expect(sixteen.session.document.groups).toHaveLength(16)

    const twentyFour = setup(start)
    expect(twentyFour.api.execute(batch(0, [radialGroup({ count: 24 })])).ok).toBe(true)
    expect(twentyFour.session.document.groups).toHaveLength(24)
    expectVecClose(findGroup(twentyFour.session.document, 'ring-1-district').position, {
      x: 10 * Math.cos((15 * Math.PI) / 180),
      y: 0,
      z: -10 * Math.sin((15 * Math.PI) / 180),
    })

    // Explicit placements for the 16-slot ring reproduce the same document.
    const placements = planRadialGroupPlacements({
      position: { x: 10, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      axis: 'y',
      pivot: { x: 0, y: 0, z: 0 },
      sweepDegrees: 360,
      count: 16,
      idPrefix: 'ring',
    }).map((placement) => ({
      id: placement.id,
      position: placement.position,
      rotation: placement.rotation,
      name: `District ${placement.step}`,
    }))
    const explicit = setup(start)
    expect(
      explicit.api.execute(
        batch(0, [{ type: 'instance-group', groupId: 'district', placements }]),
      ).ok,
    ).toBe(true)
    expect(sixteen.session.document).toEqual(explicit.session.document)
  })

  it('supports rotated parents, off-center pivots and negative partial arcs', () => {
    const rig = group('rig', 'Rig', null, {
      position: { x: 0, y: 3, z: 0 },
      rotation: quat(0, Math.PI / 2, 0),
    })
    const rotatedStart = districtDoc({ parentGroupId: 'rig', parent: rig })
    const rotated = setup(rotatedStart)
    expect(
      rotated.api.execute(
        batch(0, [
          radialGroup({
            pivot: { x: 2, y: 1, z: 0 },
            sweepDegrees: -180,
            count: 5,
            idPrefix: 'arc',
          }),
        ]),
      ).ok,
    ).toBe(true)
    const expected = planRadialGroupPlacements({
      position: { x: 10, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      axis: 'y',
      pivot: { x: 2, y: 1, z: 0 },
      sweepDegrees: -180,
      count: 5,
      idPrefix: 'arc',
    })
    for (const placement of expected) {
      const copy = findGroup(rotated.session.document, `${placement.id}-district`)
      expectVecClose(copy.position, placement.position)
      expectQuatClose(copy.rotation, placement.rotation)
      expect(copy.parentGroupId).toBe('rig')
    }
    expect(findGroup(rotated.session.document, 'rig').position).toEqual({ x: 0, y: 3, z: 0 })
  })

  it('count one with the source included is a no-op', () => {
    const start = districtDoc()
    const { session, api } = setup(start)
    const result = api.execute(batch(0, [radialGroup({ count: 1 })]))
    expect(result.ok).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    // Without the source the single copy lands on the arc endpoint.
    expect(
      api.execute(batch(0, [radialGroup({ count: 1, includeSource: false, sweepDegrees: 90 })])).ok,
    ).toBe(true)
    expect(session.document.groups.map((candidate) => candidate.id)).toEqual([
      'district',
      'ring-1-district',
    ])
    expectVecClose(findGroup(session.document, 'ring-1-district').position, { x: 0, y: 0, z: -10 })
  })
})

describe('radial-group-array links, paint, guards and rollback', () => {
  it('records optional source links with node and face correspondence', () => {
    const start = districtDoc()
    const { session, api } = setup(start)
    expect(api.execute(batch(0, [radialGroup({ count: 4, linked: true })])).ok).toBe(true)
    const links = session.document.instanceLinks ?? []
    expect(links).toHaveLength(3)
    for (const link of links) {
      expect(link.sourceGroupId).toBe('district')
      expect(link.copyRootId).toMatch(/^ring-\d-district$/)
      expect(link.nodeIds['district']).toBe(link.copyRootId)
      expect(link.nodeIds['district-hull']).toMatch(/^ring-\d-district-hull$/)
      expect(link.faceIds['district-hull-face-front']).toMatch(
        new RegExp(`^${link.copyRootId}-hull-face-\\d+$`),
      )
      expect(link.signature.length).toBeGreaterThan(0)
    }

    const plain = setup(start)
    expect(plain.api.execute(batch(0, [radialGroup({ count: 4 })])).ok).toBe(true)
    expect(plain.session.document.instanceLinks ?? []).toHaveLength(0)
  })

  it('copies painted atoms into independent slots and leaves the source intact', () => {
    const start = districtDoc()
    const { session, api } = setup(start)
    const BG = [10, 20, 30, 255] as const
    const FILL = [200, 100, 50, 255] as const
    expect(api.execute(batch(0, [{ type: 'make-face-paintable', faceId: 'district-hull-face-front' }])).ok).toBe(true)
    expect(api.execute(batch(1, [{ type: 'fill-face', faceId: 'district-hull-face-front', color: [...BG] }])).ok).toBe(true)
    const sourceFace = findPart(session.document, 'district-hull').mesh.faces[2] as MappedFace
    const sourceBytes = slotBytes(findTexture(session.document, sourceFace.textureId!), sourceFace.slot!)

    expect(api.execute(batch(2, [radialGroup({ count: 3 })])).ok).toBe(true)
    const copyFace = findPart(session.document, 'ring-1-district-hull').mesh.faces[2] as MappedFace
    expect(copyFace.slot).not.toBe(sourceFace.slot)
    expect(copyFace.textureId).toBe(sourceFace.textureId)
    expect(slotBytes(findTexture(session.document, copyFace.textureId!), copyFace.slot!)).toEqual(sourceBytes)

    expect(api.execute(batch(3, [{ type: 'fill-face', faceId: copyFace.id, color: [...FILL] }])).ok).toBe(true)
    const atlas = findTexture(session.document, copyFace.textureId!)
    expect(slotBytes(atlas, copyFace.slot!)).not.toEqual(sourceBytes)
    expect(slotBytes(atlas, sourceFace.slot!)).toEqual(sourceBytes)
  })

  it('rejects locked subtrees, keyed sources and source-id collisions before copying', () => {
    const start = districtDoc()
    const lockedGroup = setup(start, ['district'])
    expect(issuesOf(expectRejected(lockedGroup.api, lockedGroup.session, start, batch(0, [radialGroup()]))))
      .toContainEqual(expect.objectContaining({ code: 'part-locked', path: 'commands[0].groupId' }))
    const lockedChild = setup(start, ['district-sign'])
    expect(issuesOf(expectRejected(lockedChild.api, lockedChild.session, start, batch(0, [radialGroup()]))))
      .toContainEqual(expect.objectContaining({ code: 'part-locked', path: 'commands[0].groupId' }))

    const unknown = setup(start)
    expect(issuesOf(expectRejected(unknown.api, unknown.session, start, batch(0, [radialGroup({ groupId: 'missing' })]))))
      .toContainEqual(expect.objectContaining({ code: 'unknown-group', path: 'commands[0].groupId' }))
    expect(issuesOf(expectRejected(unknown.api, unknown.session, start, batch(0, [radialGroup({ groupId: 'district-hull' })]))))
      .toContainEqual(expect.objectContaining({ code: 'unknown-group', path: 'commands[0].groupId' }))

    const keyedStart = createProject({
      groups: start.groups,
      parts: start.parts,
      clips: [
        {
          id: 'clip-wave',
          name: 'Wave',
          endFrame: 24,
          loop: false,
          tracks: [
            {
              nodeId: 'district',
              keys: [
                {
                  frame: 0,
                  position: { x: 10, y: 0, z: 0 },
                  rotation: { x: 0, y: 0, z: 0, w: 1 },
                },
              ],
            },
          ],
        },
      ],
    })
    const keyed = setup(keyedStart)
    expect(issuesOf(expectRejected(keyed.api, keyed.session, keyedStart, batch(0, [radialGroup()]))))
      .toContainEqual(expect.objectContaining({ code: 'keyed-subtree', path: 'commands[0].groupId' }))

    const taken = createProject({
      groups: [...start.groups, group('ring-1-district', 'Taken', null)],
      parts: start.parts,
    })
    const collision = setup(taken)
    expect(issuesOf(expectRejected(collision.api, collision.session, taken, batch(0, [radialGroup()]))))
      .toContainEqual(expect.objectContaining({ code: 'duplicate-id', path: 'commands[0].idPrefix' }))

    const longGroup = group('district-with-a-very-long-source-id', 'Long', null)
    const longStart = createProject({
      groups: [longGroup],
      parts: [boxPart('district-hull', { parentGroupId: longGroup.id })],
    })
    const long = setup(longStart)
    expect(
      issuesOf(
        expectRejected(
          long.api,
          long.session,
          longStart,
          batch(0, [
            radialGroup({
              groupId: longGroup.id,
              idPrefix: 'p'.repeat(120),
              count: 2,
            }),
          ]),
        ),
      ),
    ).toContainEqual(
      expect.objectContaining({ code: 'invalid-id', path: 'commands[0].idPrefix' }),
    )
  })

  it('reports the exact expansion overrun for a detailed source and preserves the document', () => {
    const detailedStart = districtDoc({ signFaceCount: 30 })
    const { session, api } = setup(detailedStart)
    const r = expectRejected(
      api,
      session,
      detailedStart,
      batch(0, [
        radialGroup({
          count: 200,
          includeSource: false,
          idPrefix: 'many',
        }),
      ]),
    )
    const budgetIssue = issuesOf(r).find(
      (candidate) => candidate.code === 'expansion-budget-exceeded',
    )
    expect(budgetIssue).toMatchObject({
      path: 'commands[0].count',
      field: 'count',
    })
    expect(budgetIssue?.message).toContain('radial-group-array')
    expect(budgetIssue?.message).toContain('7200 faces')
    expect(budgetIssue?.message).toContain('200 copies of 2 nested parts')
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document).toBe(detailedStart)
  }, 30_000)

  it('shares the batch expansion ledger across commands', () => {
    const start = districtDoc()
    const { session, api } = setup(start)
    const r = expectRejected(
      api,
      session,
      start,
      batch(0, [
        radialGroup({ count: 256, includeSource: false, idPrefix: 'a' }),
        radialGroup({ count: 256, includeSource: false, idPrefix: 'b' }),
      ]),
    )
    expect(issuesOf(r)).toContainEqual(
      expect.objectContaining({
        code: 'expansion-budget-exceeded',
        path: 'commands[1].count',
        commandIndex: 1,
        field: 'count',
      }),
    )
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document).toBe(start)
  }, 30_000)

  it('rolls back a whole batch when a sibling fails and keeps one undo step', () => {
    const start = districtDoc()
    const { session, api } = setup(start)
    const r = expectRejected(
      api,
      session,
      session.document,
      batch(0, [
        radialGroup({ count: 5 }),
        { type: 'transform-part', partId: 'missing', position: { x: 0, y: 0, z: 0 } },
      ]),
    )
    expect(issuesOf(r)).toContainEqual(expect.objectContaining({ code: 'unknown-part', commandIndex: 1 }))
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document).toBe(start)

    const ok = api.execute(batch(0, [radialGroup({ count: 5 })]))
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      const delta = api.inspectDetails({ kind: 'changes', sinceRevision: 0 }) as ChangesInspectionResult
      expect(delta.totals.createdPartCount).toBe(8)
      expect(delta.totals.createdGroupCount).toBe(4)
    }
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.redo()).toBe(true)
    expect(session.document.groups).toHaveLength(5)
  })
})
