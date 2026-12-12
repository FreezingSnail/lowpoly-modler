/**
 * set-asset-profile (lowpoly-modler-3vw.1 / A1): explicit spatial contract
 * on a top-level asset root group, stored as validated namespaced extras
 * (`extras.assetProfile`), exposed via node-metadata, enforced at the
 * archive load boundary, and published unchanged on GLB node extras.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createGroup,
  createIdentityTransform,
  createProject,
  validateProjectDocument,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createPrimitivePart } from '../editor/primitives'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'
import { exportProjectGlb } from '../export/exportGlb'
import { serializeProjectManifest } from '../storage/projectManifest'
import type { NodeMetadataInspectionResult } from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'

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
  translate(): void {}
  scale(): void {}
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

const VEHICLE_PROFILE = {
  assetId: 'vehicle.camper',
  family: 'vehicle',
  units: 'meters',
  up: '+Y',
  forward: '+X',
  right: '+Z',
  origin: { position: [0, 0, 0], label: 'ground-center' },
} as const

const ROOM_PROFILE = {
  assetId: 'interior.room',
  family: 'interior',
  units: 'meters',
  up: '+Y',
  forward: '+Z',
  right: '+X',
  origin: { position: [1, 0, 2], label: 'room-center' },
} as const

function fixtureDocument(): ProjectDocument {
  const wheel = createPrimitivePart({
    id: 'part-wheel', name: 'Wheel', kind: 'box', baseColor: [40, 40, 40, 255],
    parentGroupId: 'g-axle',
    transform: { ...createIdentityTransform(), position: { x: 1, y: 0.4, z: 0 } },
  })
  const body = createPrimitivePart({
    id: 'part-body', name: 'Body', kind: 'box', baseColor: [150, 100, 60, 255],
    parentGroupId: 'g-vehicle',
    transform: { ...createIdentityTransform(), position: { x: 0, y: 1, z: 0 } },
  })
  const wall = createPrimitivePart({
    id: 'part-wall', name: 'Wall', kind: 'box', baseColor: [200, 200, 200, 255],
    parentGroupId: 'g-room',
    transform: { ...createIdentityTransform(), position: { x: 0, y: 1.5, z: -2 } },
  })
  return createProject({
    id: 'project-assets',
    name: 'Assets',
    groups: [
      createGroup({
        id: 'g-vehicle', name: 'Vehicle', parentGroupId: null,
        transform: { ...createIdentityTransform(), position: { x: 3, y: 0, z: 1 } },
      }),
      createGroup({ id: 'g-axle', name: 'Axle', parentGroupId: 'g-vehicle' }),
      createGroup({ id: 'g-room', name: 'Room', parentGroupId: null }),
    ],
    parts: [body, wheel, wall],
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

const setProfile = (overrides: Record<string, unknown> = {}) => ({
  type: 'set-asset-profile',
  rootGroupId: 'g-vehicle',
  ...VEHICLE_PROFILE,
  ...overrides,
})

function metadata(api: LiveEditorApi, nodeId: string): NodeMetadataInspectionResult {
  return api.inspectDetails({ kind: 'node-metadata', nodeId }) as NodeMetadataInspectionResult
}

function groupOf(doc: ProjectDocument, id: string) {
  return doc.groups.find((g) => g.id === id)!
}

describe('set-asset-profile happy paths', () => {
  it('stores vehicle +X/+Z and room +Z/+X profiles; matrices unchanged', () => {
    const { session, api } = setup()
    const before = structuredClone(session.committedDocument)

    const first = api.execute(batch(0, [setProfile()]))
    expect(first.ok).toBe(true)
    if (first.ok) expect(first.affected.groupIds).toEqual(['g-vehicle'])
    const second = api.execute(batch(session.revision, [
      setProfile({ rootGroupId: 'g-room', ...ROOM_PROFILE }),
    ]))
    expect(second.ok).toBe(true)

    const vehicleMeta = metadata(api, 'g-vehicle')
    expect(vehicleMeta.extras).toEqual({
      assetProfile: { version: 1, ...VEHICLE_PROFILE },
    })
    const roomMeta = metadata(api, 'g-room')
    expect(roomMeta.extras).toEqual({
      assetProfile: { version: 1, ...ROOM_PROFILE },
    })

    // Transforms and children are deep-equal to before (never auto-rotates).
    const after = session.committedDocument
    for (const id of ['g-vehicle', 'g-axle', 'g-room']) {
      const a = groupOf(after, id)
      const b = groupOf(before, id)
      expect(a.position).toEqual(b.position)
      expect(a.rotation).toEqual(b.rotation)
      expect(a.scale).toEqual(b.scale)
      expect(a.pivot).toEqual(b.pivot)
      expect(a.parentGroupId).toBe(b.parentGroupId)
    }
    expect(after.parts).toEqual(before.parts)
    // Exactly one revision per successful batch.
    expect(session.revision).toBe(2)
    // One undo removes only the last profile assignment.
    expect(session.undo()).toBe(true)
    expect(metadata(api, 'g-room').extras).toBeNull()
    expect(metadata(api, 'g-vehicle').extras).not.toBeNull()
  })

  it('replacement updates only the assetProfile key; sibling extras preserved', () => {
    const seeded: ProjectDocument = {
      ...fixtureDocument(),
      groups: fixtureDocument().groups.map((g) =>
        g.id === 'g-vehicle' ? { ...g, extras: { note: 'keep me' } } : g,
      ),
    }
    const { session, api } = setup(seeded)
    expect(api.execute(batch(0, [setProfile()])).ok).toBe(true)
    expect(metadata(api, 'g-vehicle').extras).toEqual({
      note: 'keep me',
      assetProfile: { version: 1, ...VEHICLE_PROFILE },
    })
    const replaced = api.execute(batch(session.revision, [
      setProfile({ forward: '+Z', right: '-X' }),
    ]))
    expect(replaced.ok).toBe(true)
    expect(metadata(api, 'g-vehicle').extras).toEqual({
      note: 'keep me',
      assetProfile: { version: 1, ...VEHICLE_PROFILE, forward: '+Z', right: '-X' },
    })
  })

  it('identical re-set is a no-op (revision unchanged)', () => {
    const { session, api } = setup()
    expect(api.execute(batch(0, [setProfile()])).ok).toBe(true)
    const revision = session.revision
    const again = api.execute(batch(revision, [setProfile()]))
    expect(again.ok).toBe(true)
    expect(session.revision).toBe(revision)
  })

  it('mixed batch is atomic: second command failure discards the first', () => {
    const { session, api } = setup()
    const result = api.execute(batch(0, [
      setProfile(),
      setProfile({ rootGroupId: 'g-room', ...ROOM_PROFILE, assetId: 'vehicle.camper' }),
    ]))
    expect(result.ok).toBe(false)
    expect(session.revision).toBe(0)
    expect(metadata(api, 'g-vehicle').extras).toBeNull()
  })
})

describe('set-asset-profile rejections', () => {
  it('rejects collinear/opposite axes and three-axis values', () => {
    const { api } = setup()
    for (const overrides of [
      { forward: '+X', right: '-X' },
      { forward: '+X', right: '+X' },
      { forward: '+Y', right: '+X' },
      { forward: '+X', right: '-Y' },
      { forward: '+X', right: '+Y' },
    ]) {
      const result = api.execute(batch(0, [setProfile(overrides)]))
      expect(result.ok).toBe(false)
      expect(JSON.stringify(result)).toContain('invalid-asset-profile')
    }
  })

  it('rejects invalid units/up/assetId/family/origin shapes', () => {
    const { api } = setup()
    for (const overrides of [
      { units: 'feet' },
      { units: 'Meters' },
      { up: '-Y' },
      { up: '+X' },
      { assetId: 'has space' },
      { assetId: '' },
      { assetId: '-leading-dash' },
      { family: '  ' },
      { family: 'x'.repeat(121) },
      { origin: { position: [0, 0, 0], label: ' ' } },
      { origin: { position: [0, 0], label: 'ok' } },
      { origin: { position: [0, 0, 0, 0], label: 'ok' } },
      { origin: { position: [0, Number.NaN, 0], label: 'ok' } },
      { origin: { label: 'ok' } },
      { origin: { position: [0, 0, 0] } },
    ]) {
      const result = api.execute(batch(0, [setProfile(overrides)]))
      expect(result.ok).toBe(false)
    }
  })

  it('rejects repeated assetId on a second root (first intact)', () => {
    const { session, api } = setup()
    expect(api.execute(batch(0, [setProfile()])).ok).toBe(true)
    const dup = api.execute(batch(session.revision, [
      setProfile({ rootGroupId: 'g-room', ...ROOM_PROFILE, assetId: 'vehicle.camper' }),
    ]))
    expect(dup.ok).toBe(false)
    expect(JSON.stringify(dup)).toContain('duplicate-id')
    expect(metadata(api, 'g-room').extras).toBeNull()
    expect(metadata(api, 'g-vehicle').extras).not.toBeNull()
  })

  it('rejects non-root group, part id, and unknown root distinctly', () => {
    const { api } = setup()
    const nested = api.execute(batch(0, [setProfile({ rootGroupId: 'g-axle' })]))
    expect(JSON.stringify(nested)).toContain('invalid-root-group')
    const part = api.execute(batch(0, [setProfile({ rootGroupId: 'part-body' })]))
    expect(JSON.stringify(part)).toContain('invalid-root-group')
    const unknown = api.execute(batch(0, [setProfile({ rootGroupId: 'g-nope' })]))
    expect(JSON.stringify(unknown)).toContain('unknown-group')
  })

  it('lock gate: locked group, locked descendant part/group reject; unlocked ok', () => {
    const lockedGroup = setup(fixtureDocument(), ['g-vehicle'])
    expect(lockedGroup.api.execute(batch(0, [setProfile()])).ok).toBe(false)

    const lockedPart = setup(fixtureDocument(), ['part-wheel'])
    const partResult = lockedPart.api.execute(batch(0, [setProfile()]))
    expect(partResult.ok).toBe(false)
    expect(JSON.stringify(partResult)).toContain('part-locked')

    const lockedDescendantGroup = setup(fixtureDocument(), ['g-axle'])
    expect(lockedDescendantGroup.api.execute(batch(0, [setProfile()])).ok).toBe(false)

    const free = setup(fixtureDocument(), ['part-wall'])
    expect(free.api.execute(batch(0, [setProfile()])).ok).toBe(true)
  })
})

describe('archive boundary + round trip', () => {
  it('profile survives encode/decode; manifest version unchanged by profile', () => {
    const { session, api } = setup()
    expect(api.execute(batch(0, [setProfile()])).ok).toBe(true)
    const withProfile = session.committedDocument
    const restored = decodeProjectArchive(encodeProjectArchive(withProfile))
    expect(groupOf(restored, 'g-vehicle').extras).toEqual({
      assetProfile: { version: 1, ...VEHICLE_PROFILE },
    })

    // Version parity: a profile adds no top-level fields, so the archive
    // format version equals an extras-only (note) document's version.
    const versionOf = (doc: ProjectDocument) =>
      serializeProjectManifest(doc).formatVersion
    const extrasOnly: ProjectDocument = {
      ...withProfile,
      groups: withProfile.groups.map((g) =>
        g.id === 'g-vehicle'
          ? { ...g, extras: { note: 'x' } }
          : g,
      ),
    }
    expect(versionOf(withProfile)).toBe(versionOf(extrasOnly))
  })

  it('load boundary rejects duplicate assetIds and misplaced profiles', () => {
    const base = fixtureDocument()
    const profile = JSON.parse(
      JSON.stringify({ version: 1, ...VEHICLE_PROFILE }),
    ) as Record<string, unknown>
    const asExtras = (value: unknown): ProjectDocument['groups'][number]['extras'] =>
      JSON.parse(JSON.stringify(value)) as ProjectDocument['groups'][number]['extras']
    const duplicate: ProjectDocument = {
      ...base,
      groups: base.groups.map((g) =>
        g.id === 'g-vehicle' || g.id === 'g-room'
          ? { ...g, extras: asExtras({ assetProfile: profile }) }
          : g,
      ),
    }
    expect(validateProjectDocument(duplicate).some((i) => i.path.includes('assetProfile'))).toBe(true)
    expect(() => decodeProjectArchive(encodeProjectArchive(duplicate))).toThrow()

    const nested: ProjectDocument = {
      ...base,
      groups: base.groups.map((g) =>
        g.id === 'g-axle' ? { ...g, extras: asExtras({ assetProfile: profile }) } : g,
      ),
    }
    expect(validateProjectDocument(nested).length).toBeGreaterThan(0)

    const badUnits: ProjectDocument = {
      ...base,
      groups: base.groups.map((g) =>
        g.id === 'g-vehicle'
          ? { ...g, extras: asExtras({ assetProfile: { ...profile, units: 'feet' } }) }
          : g,
      ),
    }
    expect(validateProjectDocument(badUnits).length).toBeGreaterThan(0)
  })
})

describe('demo: vehicle + room contracts recover from GLB node extras', () => {
  it('publishes both profiles on root nodes only, unchanged by export', async () => {
    const { session, api } = setup()
    expect(api.execute(batch(0, [setProfile()])).ok).toBe(true)
    expect(api.execute(batch(session.revision, [
      setProfile({ rootGroupId: 'g-room', ...ROOM_PROFILE }),
    ])).ok).toBe(true)

    const glb = new Uint8Array(
      await exportProjectGlb(session.committedDocument, { mode: 'model-only' }),
    )
    const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength)
    const jsonLen = view.getUint32(12, true)
    const json = JSON.parse(
      new TextDecoder().decode(glb.subarray(20, 20 + jsonLen)).replace(/\0+$/u, ''),
    ) as Record<string, any>
    const byName = new Map<string, any>(
      (json.nodes ?? []).map((n: any) => [n.name, n]),
    )
    expect(byName.get('Vehicle')?.extras?.assetProfile).toEqual({
      version: 1, ...VEHICLE_PROFILE,
    })
    expect(byName.get('Room')?.extras?.assetProfile).toEqual({
      version: 1, ...ROOM_PROFILE,
    })
    expect(byName.get('Axle')?.extras?.assetProfile).toBeUndefined()
    expect(byName.get('Body')?.extras?.assetProfile).toBeUndefined()
  })
})
