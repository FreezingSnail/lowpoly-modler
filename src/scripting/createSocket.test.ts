/**
 * create-socket (lowpoly-modler-3vw.2 / A2): named empty unit-scale
 * socket groups with validated `extras.socket`, editor-only guides,
 * shared-rig recapture exclusion, and clean GLB publication.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { encode as encodePng } from 'fast-png'
import {
  createGroup,
  createIdentityTransform,
  createProject,
  validateProjectDocument,
  type ProjectDocument,
  type Transform,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createPrimitivePart } from '../editor/primitives'
import { captureSharedRig } from '../editor/sharedRig'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import { exportProjectGlb } from '../export/exportGlb'
import { DocumentScene, createSocketGuides } from '../viewport/sceneObjects'
import { createLiveEditorApi } from './liveEditorApi'
import { validateEditBatch } from './editDsl'

class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data as ArrayLike<number>)
    this.width = width
    this.height = height
  }
}
class TestCanvasContext {
  private image: TestImageData | null = null
  fillStyle = ''
  font = ''
  translate(): void {}
  scale(): void {}
  fillRect(): void {}
  fillText(): void {}
  putImageData(image: TestImageData): void { this.image = image }
  encode(): Uint8Array {
    if (!this.image) throw new Error('no image')
    return encodePng({ width: this.image.width, height: this.image.height, data: this.image.data, channels: 4, depth: 8 })
  }
}
class TestCanvas {
  width = 1
  height = 1
  private readonly context = new TestCanvasContext()
  getContext(): TestCanvasContext { return this.context }
  toBlob(cb: (b: Blob | null) => void, _t?: string, _q?: number): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    cb(new Blob([copy], { type: 'image/png' }))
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
  vi.stubGlobal('document', { createElement: () => new TestCanvas() })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
  vi.stubGlobal('self', globalThis)
})
afterAll(() => {
  vi.unstubAllGlobals()
})

function xform(overrides: Partial<Transform>): Transform {
  return { ...createIdentityTransform(), ...overrides }
}

function quatY(degrees: number): Transform['rotation'] {
  const q = new THREE.Quaternion().setFromAxisAngle(
    new THREE.Vector3(0, 1, 0),
    THREE.MathUtils.degToRad(degrees),
  )
  return { x: q.x, y: q.y, z: q.z, w: q.w }
}

const ROT_Y_90 = quatY(90)

function fixtureDocument(): ProjectDocument {
  const wheel = createPrimitivePart({
    id: 'part-wheel', name: 'Wheel', kind: 'box', baseColor: [40, 40, 40, 255],
    parentGroupId: 'g-axle',
    transform: xform({ position: { x: 1, y: 0.4, z: 0 } }),
  })
  const body = createPrimitivePart({
    id: 'part-body', name: 'Body', kind: 'box', baseColor: [150, 100, 60, 255],
    parentGroupId: 'g-vehicle',
    transform: xform({ position: { x: 0, y: 1, z: 0 } }),
  })
  const shelf = createPrimitivePart({
    id: 'part-shelf', name: 'Shelf', kind: 'box', baseColor: [90, 90, 90, 255],
    parentGroupId: 'g-room',
    transform: xform({ position: { x: 0, y: 1, z: 0 } }),
  })
  return createProject({
    id: 'project-assets',
    name: 'Assets',
    groups: [
      createGroup({
        id: 'g-vehicle', name: 'Vehicle', parentGroupId: null,
        transform: xform({
          position: { x: 2, y: 0, z: 0 },
          rotation: ROT_Y_90,
          scale: { x: 2, y: 1, z: 1 },
        }),
      }),
      createGroup({ id: 'g-axle', name: 'Axle', parentGroupId: 'g-vehicle' }),
      createGroup({ id: 'g-room', name: 'Room', parentGroupId: null }),
    ],
    parts: [body, wheel, shelf],
  })
}

function setup(document: ProjectDocument = fixtureDocument(), lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api }
}

const batch = (baseRevision: number, commands: unknown[]) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

const createSocket = (overrides: Record<string, unknown> = {}) => ({
  type: 'create-socket',
  parentGroupId: 'g-axle',
  groupId: 'g-socket-wheel-fl',
  name: 'wheel-fl',
  role: 'ground-contact',
  position: { x: 1, y: 0, z: 0.2 },
  rotation: { x: 0, y: 0, z: 0, w: 1 },
  ...overrides,
})

function parseGlbJson(bytes: Uint8Array): Record<string, any> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const jsonLen = view.getUint32(12, true)
  return JSON.parse(
    new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)).replace(/\0+$/u, ''),
  )
}

function nodeWorldMatrices(json: Record<string, any>): Map<number, THREE.Matrix4> {
  const nodes: any[] = json.nodes ?? []
  const worlds = new Map<number, THREE.Matrix4>()
  const visit = (index: number, parent: THREE.Matrix4) => {
    const node = nodes[index]
    const local = new THREE.Matrix4()
    if (node.matrix) {
      local.fromArray(node.matrix)
    } else {
      const p = node.translation ?? [0, 0, 0]
      const q = node.rotation ?? [0, 0, 0, 1]
      const s = node.scale ?? [1, 1, 1]
      local.compose(
        new THREE.Vector3(p[0], p[1], p[2]),
        new THREE.Quaternion(q[0], q[1], q[2], q[3]),
        new THREE.Vector3(s[0], s[1], s[2]),
      )
    }
    const world = parent.clone().multiply(local)
    worlds.set(index, world)
    for (const child of node.children ?? []) visit(child, world)
  }
  for (const root of json.scenes?.[json.scene ?? 0]?.nodes ?? []) visit(root, new THREE.Matrix4())
  return worlds
}

describe('create-socket basics', () => {
  it('creates the exact group record: unit scale, zero pivot, socket extras', () => {
    const { session, api } = setup()
    const result = api.execute(batch(0, [createSocket()]))
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.affected.groupIds).toContain('g-socket-wheel-fl')
    }
    const group = session.committedDocument.groups.find((g) => g.id === 'g-socket-wheel-fl')!
    expect(group).toBeDefined()
    expect(group.name).toBe('wheel-fl')
    expect(group.parentGroupId).toBe('g-axle')
    expect(group.position).toEqual({ x: 1, y: 0, z: 0.2 })
    expect(group.rotation).toEqual({ x: 0, y: 0, z: 0, w: 1 })
    expect(group.scale).toEqual({ x: 1, y: 1, z: 1 })
    expect(group.pivot).toEqual({ x: 0, y: 0, z: 0 })
    expect(group.extras).toEqual({
      socket: { version: 1, name: 'wheel-fl', role: 'ground-contact' },
    })
    // Empty group: no parts parented to it.
    expect(session.committedDocument.parts.some((p) => p.parentGroupId === 'g-socket-wheel-fl')).toBe(false)
    expect(session.revision).toBe(1)
  })

  it('stores spanM only when supplied; repeated role with distinct names ok', () => {
    const { session, api } = setup()
    expect(api.execute(batch(0, [
      createSocket({ spanM: 1.2 }),
      createSocket({
        groupId: 'g-socket-wheel-fr', name: 'wheel-fr',
        position: { x: -1, y: 0, z: 0.2 },
      }),
    ])).ok).toBe(true)
    const first = session.committedDocument.groups.find((g) => g.id === 'g-socket-wheel-fl')!
    expect(first.extras).toEqual({
      socket: { version: 1, name: 'wheel-fl', role: 'ground-contact', spanM: 1.2 },
    })
    const second = session.committedDocument.groups.find((g) => g.id === 'g-socket-wheel-fr')!
    expect(second.extras).toEqual({
      socket: { version: 1, name: 'wheel-fr', role: 'ground-contact' },
    })
    expect(session.revision).toBe(1)
  })

  it('undo removes the socket group; redo restores it', () => {
    const { session, api } = setup()
    expect(api.execute(batch(0, [createSocket()])).ok).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.committedDocument.groups.some((g) => g.id === 'g-socket-wheel-fl')).toBe(false)
    expect(session.redo()).toBe(true)
    expect(session.committedDocument.groups.some((g) => g.id === 'g-socket-wheel-fl')).toBe(true)
  })

  it('later group transforms move the socket with extras intact', () => {
    const { session, api } = setup()
    expect(api.execute(batch(0, [createSocket()])).ok).toBe(true)
    const moved = api.execute(batch(session.revision, [{
      type: 'transform-group',
      groupId: 'g-socket-wheel-fl',
      position: { x: 2, y: 1, z: 3 },
    }]))
    expect(moved.ok).toBe(true)
    const group = session.committedDocument.groups.find((g) => g.id === 'g-socket-wheel-fl')!
    expect(group.position).toEqual({ x: 2, y: 1, z: 3 })
    expect(group.extras).toEqual({
      socket: { version: 1, name: 'wheel-fl', role: 'ground-contact' },
    })
  })
})

describe('create-socket rejections', () => {
  it('duplicate socket name within the same root rejects; other root ok', () => {
    const { session, api } = setup()
    expect(api.execute(batch(0, [createSocket()])).ok).toBe(true)
    // Same root (g-vehicle) via a different parent still collides.
    const dup = api.execute(batch(session.revision, [
      createSocket({ groupId: 'g-socket-other', parentGroupId: 'g-vehicle' }),
    ]))
    expect(dup.ok).toBe(false)
    expect(JSON.stringify(dup)).toContain('duplicate-socket-name')
    // Same name under the Room root is fine.
    const room = api.execute(batch(session.revision, [
      createSocket({ groupId: 'g-socket-room', parentGroupId: 'g-room' }),
    ]))
    expect(room.ok).toBe(true)
  })

  it('occupied groupId rejects for both part and group ids', () => {
    const { api } = setup()
    for (const groupId of ['part-body', 'g-axle']) {
      const result = api.execute(batch(0, [createSocket({ groupId })]))
      expect(result.ok).toBe(false)
      expect(JSON.stringify(result)).toContain('duplicate-id')
    }
  })

  it('unknown parent and part-as-parent reject distinctly', () => {
    const { api } = setup()
    const unknown = api.execute(batch(0, [createSocket({ parentGroupId: 'g-nope' })]))
    expect(JSON.stringify(unknown)).toContain('unknown-group')
    const partParent = api.execute(batch(0, [createSocket({ parentGroupId: 'part-body' })]))
    expect(JSON.stringify(partParent)).toContain('invalid-parent')
  })

  it('locked parent chain rejects (self, ancestor group, descendant part)', () => {
    const selfLocked = setup(fixtureDocument(), ['g-axle'])
    expect(selfLocked.api.execute(batch(0, [createSocket()])).ok).toBe(false)
    const ancestorLocked = setup(fixtureDocument(), ['g-vehicle'])
    expect(ancestorLocked.api.execute(batch(0, [createSocket()])).ok).toBe(false)
    const descendantLocked = setup(fixtureDocument(), ['part-wheel'])
    const result = descendantLocked.api.execute(batch(0, [createSocket()]))
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('part-locked')
    const free = setup(fixtureDocument(), ['part-shelf'])
    expect(free.api.execute(batch(0, [createSocket()])).ok).toBe(true)
  })

  it('validator rejects bad role, span, name, position, rotation', () => {
    for (const overrides of [
      { role: 'other' },
      { role: 3 },
      { spanM: 0 },
      { spanM: -1 },
      { spanM: 'wide' },
      { name: ' ' },
      { name: 'x'.repeat(121) },
      { position: { x: 0, y: Number.NaN, z: 0 } },
      { position: { x: 0, y: 0 } },
      { rotation: { x: 0, y: 0, z: 0, w: 0 } },
      { rotation: { x: 0, y: 0, z: 0 } },
      { groupId: 'has space' },
    ]) {
      const issues = validateEditBatch(batch(0, [createSocket(overrides)]))
      expect(issues.length, JSON.stringify(overrides)).toBeGreaterThan(0)
    }
  })
})

describe('socket load validation', () => {
  it('rejects archives whose socket name mismatches the group name or role/span invalid', () => {
    const base = fixtureDocument()
    const withSocket = (socket: unknown, name = 'Axle'): ProjectDocument => ({
      ...base,
      groups: base.groups.map((g) =>
        g.id === 'g-axle'
          ? { ...g, name, extras: { socket } as ProjectDocument['groups'][number]['extras'] }
          : g,
      ),
    })
    const valid = withSocket({ version: 1, name: 'Axle', role: 'mount' })
    expect(validateProjectDocument(valid)).toEqual([])
    const mismatched = withSocket({ version: 1, name: 'other-name', role: 'mount' })
    expect(
      validateProjectDocument(mismatched).some((i) => i.path.includes('extras.socket')),
    ).toBe(true)
    const badRole = withSocket({ version: 1, name: 'Axle', role: 'other' })
    expect(validateProjectDocument(badRole).length).toBeGreaterThan(0)
    const badSpan = withSocket({ version: 1, name: 'Axle', role: 'mount', spanM: 0 })
    expect(validateProjectDocument(badSpan).length).toBeGreaterThan(0)
    const badVersion = withSocket({ version: 2, name: 'Axle', role: 'mount' })
    expect(validateProjectDocument(badVersion).length).toBeGreaterThan(0)
  })
})

describe('editor guides', () => {
  it('builds overlay-only axes+label+hit proxy, excluded from DocumentScene root meshes', () => {
    const doc = fixtureDocument()
    const { session, api } = setup(doc)
    expect(api.execute(batch(0, [createSocket({ spanM: 1.2 })])).ok).toBe(true)
    const withSocket = session.committedDocument

    const guides = createSocketGuides(withSocket)
    expect(guides.userData.editorOnly).toBe(true)
    const flat: THREE.Object3D[] = []
    guides.traverse((o) => flat.push(o))
    const hit = flat.find((o) => o.userData.socketGroupId === 'g-socket-wheel-fl')
    expect(hit).toBeDefined()
    const sprites = flat.filter((o) => o instanceof THREE.Sprite)
    expect(sprites.length).toBeGreaterThan(0)
    const lines = flat.filter((o) => o instanceof THREE.LineSegments)
    expect(lines.length).toBeGreaterThan(0)

    // DocumentScene: guides live outside the part-mesh root.
    const scene = new DocumentScene()
    scene.sync(withSocket)
    expect(scene.guidesRoot.children.length).toBeGreaterThan(0)
    expect(scene.root.children.every((c) => c.userData.partId !== undefined)).toBe(true)
    expect(scene.root.children.some((c) => c === scene.guidesRoot)).toBe(false)
    scene.dispose()
  })
})

describe('shared rig recapture exclusion', () => {
  it('socket groups are excluded from captured controls', () => {
    const { session, api } = setup()
    expect(api.execute(batch(0, [createSocket()])).ok).toBe(true)
    const withSocket = session.committedDocument
    const captured = captureSharedRig(withSocket, 'g-vehicle', 'car')
    const controlIds = captured.sharedRig!.controls.map((c) => c.groupId)
    expect(controlIds).not.toContain('g-socket-wheel-fl')
    expect(controlIds).toContain('g-vehicle')
    expect(controlIds).toContain('g-axle')

    // Same capture without the socket yields identical controls.
    const capturedPlain = captureSharedRig(fixtureDocument(), 'g-vehicle', 'car')
    expect(captured.sharedRig!.controls).toEqual(capturedPlain.sharedRig!.controls)
  })
})

describe('demo: vehicle sockets export poses', () => {
  it('rear-wing datum + wheel contacts keep world poses in GLB; no guides in GLB', async () => {
    const { session, api } = setup()
    // Asset profile on the root (A1) rides along unchanged.
    expect(api.execute(batch(0, [{
      type: 'set-asset-profile',
      rootGroupId: 'g-vehicle',
      assetId: 'vehicle.camper',
      family: 'vehicle',
      units: 'meters',
      up: '+Y',
      forward: '+X',
      right: '+Z',
      origin: { position: [0, 0, 0], label: 'ground-center' },
    }])).ok).toBe(true)
    const rev = session.revision
    expect(api.execute(batch(rev, [
      createSocket({
        groupId: 'g-socket-rear-wing', name: 'rear-wing-datum', role: 'placement',
        parentGroupId: 'g-vehicle', position: { x: 0, y: 1.6, z: -2.2 }, spanM: 1.2,
      }),
      createSocket({
        groupId: 'g-socket-wheel-fl', name: 'wheel-fl', role: 'ground-contact',
        position: { x: 1, y: 0, z: 0.2 },
      }),
      createSocket({
        groupId: 'g-socket-wheel-fr', name: 'wheel-fr', role: 'ground-contact',
        position: { x: -1, y: 0, z: 0.2 },
      }),
    ])).ok).toBe(true)

    const doc = session.committedDocument
    const glb = new Uint8Array(await exportProjectGlb(doc, { mode: 'model-only' }))
    const json = parseGlbJson(glb)
    const worlds = nodeWorldMatrices(json)
    const nodeIndexByName = new Map<string, number>(
      (json.nodes ?? []).map((n: any, i: number) => [n.name, i]),
    )
    const expectWorld = (socketId: string, nodeName: string) => {
      const group = doc.groups.find((g) => g.id === socketId)!
      const expected = createNodeWorldMatrix(group, doc)
      const index = nodeIndexByName.get(nodeName)!
      expect(index).toBeDefined()
      const actual = worlds.get(index)!
      const ePos = new THREE.Vector3().setFromMatrixPosition(expected)
      const aPos = new THREE.Vector3().setFromMatrixPosition(actual)
      expect(aPos.x).toBeCloseTo(ePos.x, 4)
      expect(aPos.y).toBeCloseTo(ePos.y, 4)
      expect(aPos.z).toBeCloseTo(ePos.z, 4)
      const node = json.nodes[index]
      expect(node.mesh).toBeUndefined()
      return node
    }
    const datum = expectWorld('g-socket-rear-wing', 'rear-wing-datum')
    expect(datum.extras.socket).toEqual({
      version: 1, name: 'rear-wing-datum', role: 'placement', spanM: 1.2,
    })
    const fl = expectWorld('g-socket-wheel-fl', 'wheel-fl')
    expect(fl.extras.socket).toEqual({
      version: 1, name: 'wheel-fl', role: 'ground-contact',
    })
    expectWorld('g-socket-wheel-fr', 'wheel-fr')
    // Vehicle root still carries its A1 profile.
    expect(json.nodes[nodeIndexByName.get('Vehicle')!].extras.assetProfile).toMatchObject({
      assetId: 'vehicle.camper', forward: '+X',
    })
    // No guide geometry: mesh count equals part count (3), no extra meshes.
    expect(json.meshes).toHaveLength(3)
    expect(meshNodeNames(json)).toEqual(
      expect.arrayContaining(['Body', 'Wheel', 'Shelf']),
    )
    expect(meshNodeNames(json)).not.toContain('wheel-fl')
  })

  it('animated export keeps socket nodes with extras and adds no guides', async () => {
    const { session, api } = setup()
    expect(api.execute(batch(0, [createSocket()])).ok).toBe(true)
    const doc = session.committedDocument
    const withClip: ProjectDocument = {
      ...doc,
      clips: [{
        id: 'clip-spin', name: 'Spin', endFrame: 10, loop: false,
        tracks: [{
          nodeId: 'part-wheel',
          keys: [
            { frame: 0, position: { x: 1, y: 0.4, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } },
            { frame: 10, position: { x: 1, y: 0.4, z: 0 }, rotation: ROT_Y_90, scale: { x: 1, y: 1, z: 1 } },
          ],
        }],
      }],
    }
    const glb = new Uint8Array(await exportProjectGlb(withClip))
    const json = parseGlbJson(glb)
    const node = (json.nodes ?? []).find((n: any) => n.name === 'wheel-fl')
    expect(node).toBeDefined()
    expect(node.mesh).toBeUndefined()
    expect(node.extras.socket).toEqual({
      version: 1, name: 'wheel-fl', role: 'ground-contact',
    })
    expect(json.meshes).toHaveLength(3)
  })
})

function meshNodeNames(json: Record<string, any>): string[] {
  return (json.nodes ?? [])
    .filter((n: any) => n.mesh !== undefined)
    .map((n: any) => n.name)
}
