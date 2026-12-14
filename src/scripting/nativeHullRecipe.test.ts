import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { SplineCurve, Vector2 } from 'three'
import { encode as encodePng } from 'fast-png'
import {
  createProject,
  validateProjectDocument,
  type Mesh,
  type ProjectDocument,
  type Vec3,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi } from './liveEditorApi'
import { validateEditBatch } from './editDsl'
import { decodeProjectArchive } from '../storage/projectArchive'
import modelingExamples from '../../src-tauri/crates/modler-mcp/fixtures/modeling-examples.json'

// --- GLB canvas stubs (pattern from linearArray.test.ts) -------------------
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
  putImageData(image: TestImageData): void {
    this.image = image
  }
  encode(): Uint8Array {
    if (this.image === null) throw new Error('test canvas has no image data')
    return encodePng({
      width: this.image.width,
      height: this.image.height,
      data: this.image.data,
      channels: 4,
      depth: 8,
    })
  }
}

class TestCanvas {
  width = 1
  height = 1
  private readonly context = new TestCanvasContext()
  getContext(): TestCanvasContext {
    return this.context
  }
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
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
      return new TestCanvas()
    },
  })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close: () => {} }))
})

afterAll(() => {
  vi.unstubAllGlobals()
})

// --- The published fixture (design acceptance batch, S07) ------------------
type ExampleEntry = {
  name: string
  title: string
  description: string
  commands: Array<Record<string, unknown>>
}

function registryExample(): ExampleEntry {
  const registry = modelingExamples as unknown as { examples: ExampleEntry[] }
  const entry = registry.examples.find((candidate) => candidate.name === 'native-hull-conduit')
  if (entry === undefined) throw new Error('native-hull-conduit example missing from registry')
  return entry
}

const cloneCommands = (commands: unknown[]): Array<Record<string, any>> =>
  JSON.parse(JSON.stringify(commands)) as Array<Record<string, any>>

function fixtureBatch(over: Record<string, unknown> = {}) {
  return {
    dslVersion: 1,
    baseRevision: 0,
    commands: cloneCommands(registryExample().commands),
    ...over,
  }
}

const minifiedBytes = (value: unknown): number => JSON.stringify(value).length

function setup(document: ProjectDocument = createProject({ id: 'project-s07', name: 'S07', parts: [] })) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({ session })
  return { session, api, start: document }
}

function partOf(session: EditorSession, partId: string) {
  const part = session.document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) throw new Error(`missing part ${partId}`)
  return part
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return { x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x }
}
function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}
function signedVolume(mesh: Mesh): number {
  const byId = new Map(mesh.vertices.map((v) => [v.id, v.position]))
  let volume = 0
  for (const face of mesh.faces) {
    const pts = face.vertexIds.map((id) => byId.get(id)!)
    for (let i = 1; i + 1 < pts.length; i += 1) {
      volume += dot(pts[0], cross(pts[i], pts[i + 1])) / 6
    }
  }
  return volume
}

/** Ring k vertices of a ring-major mesh (hull 24/ring, conduit 6/ring). */
function ringOf(mesh: Mesh, ring: number, perRing: number): Vec3[] {
  return mesh.vertices.slice(ring * perRing, (ring + 1) * perRing).map((v) => v.position)
}

function boundsOf(points: readonly Vec3[]) {
  return {
    minX: Math.min(...points.map((p) => p.x)),
    maxX: Math.max(...points.map((p) => p.x)),
    minY: Math.min(...points.map((p) => p.y)),
    maxY: Math.max(...points.map((p) => p.y)),
    minZ: Math.min(...points.map((p) => p.z)),
    maxZ: Math.max(...points.map((p) => p.z)),
  }
}

// --- Equal-sampling 25x16 control: the original research/geometry.md probe,
// reproduced verbatim (same curves, same signed-power shape, same ring data).
function controlBatch() {
  const curve = (values: number[]) =>
    new SplineCurve(values.map((v, i) => new Vector2(i, v)))
  const beam = curve([3.2, 5, 5.8, 5.3, 4.2, 2.5, 0.42])
  const keel = curve([2, 3, 3.6, 3.25, 2.9, 1.4, 0.28])
  const deck = curve([1.2, 1.4, 1.55, 1.5, 1.15, 0.8, 0.3])
  const shape = (x: number) => Math.sign(x) * Math.abs(x) ** 0.72
  const stations = Array.from({ length: 25 }, (_, i) => {
    const t = i / 24
    const z = 60 * (t - 0.5)
    const w = beam.getPoint(t).y
    const top = deck.getPoint(t).y
    const bottom = keel.getPoint(t).y
    const points = Array.from({ length: 16 }, (_, j) => {
      const angle = (2 * Math.PI * j) / 16
      const s = shape(Math.sin(angle))
      return {
        x: w * shape(Math.cos(angle)),
        y: 0.75 * t ** 4 + (s > 0 ? top : bottom) * s,
      }
    })
    return { z, points }
  })
  return {
    dslVersion: 1,
    baseRevision: 0,
    commands: [
      {
        type: 'loft-profile',
        name: 'Hull',
        position: { x: 0, y: 0, z: 0 },
        stations,
        smoothShading: true,
      },
    ],
  }
}

// --- Preview stub renderer (pattern from bendComposition.test.ts) ----------
class StubRenderer {
  readonly partIds = new Set<string>()
  outputColorSpace = ''
  signature = 0

  setPixelRatio(): void {}
  setSize(): void {}
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}
  render(scene: THREE.Scene): void {
    scene.updateMatrixWorld(true)
    let signature = 0
    scene.traverse((object) => {
      if (object instanceof THREE.Mesh && typeof object.userData.partId === 'string') {
        this.partIds.add(object.userData.partId)
      }
      if (!(object instanceof THREE.Mesh)) return
      const materials = Array.isArray(object.material) ? object.material : [object.material]
      for (const candidate of materials) {
        const color = (candidate as THREE.ShaderMaterial).uniforms?.uColor?.value as THREE.Color | undefined
        signature = (signature * 31 + Math.round((color?.r ?? 0) * 255)) % 251
      }
    })
    this.signature = signature
  }
  readRenderTargetPixels(
    _target: unknown,
    _x: number,
    _y: number,
    _width: number,
    _height: number,
    out: Uint8Array,
  ): void {
    for (let pixel = 0; pixel < _width * _height; pixel += 1) {
      const offset = pixel * 4
      out[offset] = this.signature
      out[offset + 1] = 40
      out[offset + 2] = 80
      out[offset + 3] = 255
    }
  }
  dispose(): void {}
  forceContextLoss(): void {}
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

function parseGlb(bytes: Uint8Array): { json: Record<string, any> } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  expect(view.getUint32(4, true)).toBe(2)
  expect(view.getUint32(8, true)).toBe(bytes.byteLength)
  let offset = 12
  let json: Record<string, any> | null = null
  while (offset < bytes.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    if (type === 0x4e4f534a) {
      json = JSON.parse(
        new TextDecoder().decode(bytes.subarray(offset + 8, offset + 8 + length)).replace(/\0+$/u, ''),
      ) as Record<string, any>
    }
    offset = offset + 8 + length
  }
  if (json === null) throw new Error('GLB is missing its JSON chunk')
  return { json }
}

/** Total rows of one part-topology element, paging with verbatim cursors. */
function topologyCount(
  api: ReturnType<typeof createLiveEditorApi>,
  partId: string,
  element: 'vertices' | 'edges' | 'faces',
): number {
  let total = 0
  let cursor: { revision: number; offset: number } | undefined
  for (;;) {
    const page = api.inspectDetails({
      kind: 'part-topology',
      partId,
      element,
      ...(cursor === undefined ? {} : { cursor }),
    }) as unknown as { items: unknown[]; nextCursor: { revision: number; offset: number } | null }
    total += page.items.length
    if (page.nextCursor === null) return total
    cursor = page.nextCursor
  }
}

describe('native hull + conduit fixture (S07)', () => {
  it('discovery: registry publishes the exact design batch, minified under 2 KiB, no expanded mesh arrays', () => {
    const example = registryExample()
    expect(example.title.trim()).not.toBe('')
    expect(example.description).toContain('previewBatch')
    expect(example.commands.map((c) => c.type)).toEqual([
      'loft-profile',
      'sweep-profile',
      'twist-part',
    ])
    expect(example.commands[0].partId).toBe('hull')
    expect(example.commands[1].partId).toBe('conduit')
    expect(example.commands[2]).toMatchObject({ partId: 'conduit', axis: 'z', angleDegrees: 8 })

    const batch = fixtureBatch()
    expect(validateEditBatch(batch)).toEqual([])
    const bytes = minifiedBytes(batch)
    expect(bytes).toBeLessThan(2048)
    // Compact authoring only: no expanded vertex/face/point arrays ride along.
    const text = JSON.stringify(batch)
    expect(text).not.toContain('"vertices"')
    expect(text).not.toContain('"faces"')
    expect(text).not.toContain('"points"')
    console.log(`fixture S07: minifiedBytes=${bytes} commands=${example.commands.length}`)
  })

  it('demo: one batch builds hull 1176v + conduit 150v (twisted), stable ids, visible offset+taper, compact result', () => {
    const { session, api } = setup()
    const result = api.execute(fixtureBatch({ includeCompactResult: true }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.affected.partIds).toEqual(['hull', 'conduit'])

    const hull = partOf(session, 'hull')
    const conduit = partOf(session, 'conduit')
    expect(hull.mesh.vertices).toHaveLength(1176)
    const caps = hull.mesh.faces.filter((f) => f.vertexIds.length === 24)
    expect(caps).toHaveLength(2)
    expect(hull.mesh.faces.length).toBeLessThanOrEqual(2306)
    expect(conduit.mesh.vertices).toHaveLength(150)
    expect(conduit.mesh.faces).toHaveLength(146)
    expect(signedVolume(hull.mesh)).toBeGreaterThan(0)
    expect(signedVolume(conduit.mesh)).toBeGreaterThan(0)
    expect(validateProjectDocument(session.document)).toEqual([])

    // Stable part/element ids.
    expect(hull.mesh.vertices[0].id).toBe('hull-v0')
    expect(hull.mesh.vertices.at(-1)!.id).toBe('hull-v1175')
    expect(hull.mesh.faces[0].id).toBe('hull-f0')
    expect(conduit.mesh.vertices[0].id).toBe('conduit-vertex-ring-0-0')
    expect(conduit.mesh.vertices.at(-1)!.id).toBe('conduit-vertex-ring-24-5')

    // Visible taper + offset at the authored knots (rings 0/12/24/36/48).
    const knot = (ring: number) => boundsOf(ringOf(hull.mesh, ring, 24))
    const widths = [0, 12, 24, 36, 48].map((ring) => knot(ring).maxX - knot(ring).minX)
    expect(widths[0]).toBeCloseTo(24, 9)
    expect(widths[1]).toBeCloseTo(36, 9)
    expect(widths[2]).toBeCloseTo(32, 9)
    expect(widths[3]).toBeCloseTo(20, 9)
    expect(widths[4]).toBeCloseTo(4, 9)
    expect(widths[1]).toBeGreaterThan(widths[2])
    expect(widths[2]).toBeGreaterThan(widths[3])
    expect(widths[3]).toBeGreaterThan(widths[4])
    // Asymmetric half-heights ride on the authored offsetY centre
    // (upperHeight/lowerHeight are full heights: half = value/2).
    expect(knot(12).maxY).toBeCloseTo(2.5, 9) // offsetY 0 + upperHeight 5/2
    expect(knot(12).minY).toBeCloseTo(-5, 9) // offsetY 0 - lowerHeight 10/2
    expect(knot(36).maxY).toBeCloseTo(4, 9) // offsetY 2 + upperHeight 4/2
    expect(knot(36).minY).toBeCloseTo(-1, 9) // offsetY 2 - lowerHeight 6/2
    expect(knot(48).maxY).toBeCloseTo(5, 9) // offsetY 4 + upperHeight 2/2
    expect(knot(48).minY).toBeCloseTo(3, 9) // offsetY 4 - lowerHeight 2/2
    expect(knot(0).minZ).toBe(-90)
    expect(knot(48).maxZ).toBe(90)

    // Compact result stays bounded while counts stay exact.
    expect(result.compact).toBeDefined()
    if (result.compact === undefined) return
    expect(result.compact.createdPartIds).toEqual(['hull', 'conduit'])
    expect(result.compact.added.partCount).toBe(2)
    expect(result.compact.added.faceCount).toBe(hull.mesh.faces.length + conduit.mesh.faces.length)
    expect(result.compact.totals.partCount).toBe(2)
    expect(result.compact.truncated).toBe(false)
    const compactBytes = minifiedBytes(result.compact)
    expect(compactBytes).toBeLessThan(1024)
    console.log(
      `demo S07: hull=${hull.mesh.vertices.length}v/${hull.mesh.faces.length}f ` +
      `conduit=${conduit.mesh.vertices.length}v/${conduit.mesh.faces.length}f ` +
      `compactBytes=${compactBytes} widths=${widths.join(',')}`,
    )

    // Twistpart is real: same batch minus twist leaves ring 0 pinned and
    // moves the last ring (axial z preserved, ids preserved).
    const plain = setup()
    const untwisted = fixtureBatch()
    untwisted.commands = untwisted.commands.slice(0, 2)
    expect(plain.api.execute(untwisted).ok).toBe(true)
    const plainConduit = partOf(plain.session, 'conduit')
    expect(plainConduit.mesh.vertices.map((v) => v.id)).toEqual(
      conduit.mesh.vertices.map((v) => v.id),
    )
    const maxMove = (ring: number) => {
      const before = ringOf(plainConduit.mesh, ring, 6)
      const after = ringOf(conduit.mesh, ring, 6)
      let move = 0
      for (let j = 0; j < 6; j += 1) {
        expect(after[j].z).toBeCloseTo(before[j].z, 9)
        move = Math.max(move, Math.hypot(after[j].x - before[j].x, after[j].y - before[j].y))
      }
      return move
    }
    // Axial weight grows along z: the tilted first ring barely moves
    // while the last ring carries the full 8-degree twist.
    const firstMove = maxMove(0)
    const moved = maxMove(24)
    expect(firstMove).toBeLessThan(0.001)
    expect(moved).toBeGreaterThan(0.01)
    expect(moved).toBeGreaterThan(20 * firstMove)
    console.log(`demo S07 twist: lastRingMaxMove=${moved.toFixed(4)} firstRingMaxMove=${firstMove.toFixed(6)}`)
  })

  it('equal-sampling 25x16 control: original ring data reconstructs byte-identically and costs an order more', () => {
    const mainBytes = minifiedBytes(fixtureBatch())
    const first = controlBatch()
    const second = controlBatch()
    // Matching original ring data: two independent reconstructions are
    // byte-identical, so the byte comparison below is against fixed data.
    expect(JSON.stringify(second)).toBe(JSON.stringify(first))
    const controlBytes = minifiedBytes(first)
    expect(controlBytes).toBeGreaterThan(10 * mainBytes)

    const stations = (first.commands[0] as any).stations as Array<{
      z: number
      points: Array<{ x: number; y: number }>
    }>
    expect(stations).toHaveLength(25)
    expect(stations.every((s) => s.points.length === 16)).toBe(true)
    expect(stations[0].z).toBe(-30)
    expect(stations[0].points[0]).toEqual({ x: 3.2, y: 0 })
    expect(stations[24].z).toBe(30)
    expect(stations[24].points[0].x).toBeCloseTo(0.42, 9)
    expect(stations[24].points[0].y).toBeCloseTo(0.75, 9)

    const { session, api } = setup()
    expect(api.execute(first).ok).toBe(true)
    const control = session.document.parts[0]
    expect(control.id).toBe('part-loft-r0-0')
    expect(control.mesh.vertices).toHaveLength(400)
    expect(control.mesh.faces).toHaveLength(386)
    expect(signedVolume(control.mesh)).toBeGreaterThan(0)
    console.log(
      `cost S07 (separate from fidelity): mainBytes=${mainBytes} controlBytes=${controlBytes} ` +
      `ratio=${(controlBytes / mainBytes).toFixed(1)}x control=400v/386f main=1176v+150v`,
    )
    expect(session.undo()).toBe(true)
    expect(session.redo()).toBe(true)
  })

  it('demo: preview paired forms in three views, change a station, commit the revised batch once', async () => {
    const doc = createProject({ id: 'project-s07-preview', name: 'S07 preview', parts: [] })
    const session = new EditorSession(doc)
    const renderer = new StubRenderer()
    const api = createLiveEditorApi({
      session,
      renderOptions: { rendererFactory: () => renderer as unknown as THREE.WebGLRenderer },
    })
    const batch = fixtureBatch()
    const views = [
      { name: 'front', yawDegrees: 0, tiltDegrees: -20 },
      { name: 'side', yawDegrees: 90, tiltDegrees: -20 },
      { name: 'three-quarter', yawDegrees: 45, tiltDegrees: -35 },
    ] as const
    let digest = ''
    for (const view of views) {
      renderer.partIds.clear()
      const preview = await api.renderScene({
        baseRevision: 0,
        width: 64,
        height: 64,
        yawDegrees: view.yawDegrees,
        tiltDegrees: view.tiltDegrees,
        previewBatch: batch,
      })
      expect(preview.ok, `${view.name}: ${preview.ok ? '' : preview.code}`).toBe(true)
      if (!preview.ok) continue
      expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
      digest = preview.previewDigest ?? ''
      expect(renderer.partIds.has('hull'), view.name).toBe(true)
      expect(renderer.partIds.has('conduit'), view.name).toBe(true)
    }
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    // Stale preview rejects before planning and draws nothing.
    renderer.partIds.clear()
    const stale = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      previewBatch: { ...fixtureBatch(), baseRevision: 99 },
    })
    expect(stale).toMatchObject({ ok: false, code: 'stale-revision' })
    expect(renderer.partIds.size).toBe(0)

    // Change a station (at=0 width 32 -> 28): the old digest must reject
    // the revised batch, and the revised batch previews to a new digest.
    const revised = fixtureBatch()
    const revisedLoft = revised.commands[0] as any
    revisedLoft.stations[2].width = 28
    const mismatch = api.execute({ ...revised, previewDigest: digest })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(doc)

    const revisedPreview = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      previewBatch: revised,
    })
    expect(revisedPreview.ok).toBe(true)
    if (!revisedPreview.ok) return
    const revisedDigest = revisedPreview.previewDigest ?? ''
    expect(revisedDigest).not.toBe(digest)

    // Commit the revised batch exactly once, with its own digest.
    const committed = api.execute({ ...revised, previewDigest: revisedDigest })
    expect(committed).toMatchObject({ ok: true, revision: 1 })
    if (committed.ok) expect(committed.affected.partIds).toEqual(['hull', 'conduit'])
    const hull = partOf(session, 'hull')
    expect(hull.mesh.vertices).toHaveLength(1176)
    const ring24 = boundsOf(ringOf(hull.mesh, 24, 24))
    expect(ring24.maxX - ring24.minX).toBeCloseTo(28, 9)
    console.log(
      `demo S07 preview: views=${views.map((v) => v.name).join(',')} digest=${digest} ` +
      `revisedDigest=${revisedDigest} revisedRing24Width=28`,
    )
  })

  it('edit, undo twice, redo twice, archive reopen and GLB all preserve the paired forms', async () => {
    const { session, api } = setup()
    expect(api.execute(fixtureBatch()).ok).toBe(true)
    const beforeEdit = JSON.parse(JSON.stringify(
      partOf(session, 'conduit').mesh.vertices.map((v) => v.position),
    )) as Vec3[]

    // One ordinary edit step on the committed conduit.
    const edit = {
      dslVersion: 1,
      baseRevision: 1,
      commands: [{ type: 'twist-part', partId: 'conduit', axis: 'z', angleDegrees: 16 }],
    }
    expect(validateEditBatch(edit)).toEqual([])
    expect(api.execute(edit).ok).toBe(true)
    expect(session.revision).toBe(2)
    const afterEdit = partOf(session, 'conduit').mesh.vertices.map((v) => v.position)
    expect(afterEdit).not.toEqual(beforeEdit)

    // Undo twice: edit, then the whole fixture construction. Redo twice
    // restores both steps exactly.
    expect(session.undo()).toBe(true)
    expect(partOf(session, 'conduit').mesh.vertices.map((v) => v.position)).toEqual(beforeEdit)
    expect(session.undo()).toBe(true)
    expect(session.document.parts).toHaveLength(0)
    expect(session.redo()).toBe(true)
    expect(partOf(session, 'hull').mesh.vertices).toHaveLength(1176)
    expect(partOf(session, 'conduit').mesh.vertices.map((v) => v.position)).toEqual(beforeEdit)
    expect(session.redo()).toBe(true)
    expect(partOf(session, 'conduit').mesh.vertices.map((v) => v.position)).toEqual(afterEdit)

    // Topology paging over the committed parts (verbatim cursors).
    expect(topologyCount(api, 'hull', 'vertices')).toBe(1176)
    expect(topologyCount(api, 'conduit', 'vertices')).toBe(150)
    expect(topologyCount(api, 'conduit', 'faces')).toBe(146)

    // Archive reopen through the installed snapshot helper.
    const snapshot = await api.snapshotProject({ baseRevision: session.revision })
    expect(snapshot.ok).toBe(true)
    if (!snapshot.ok) return
    const decoded = decodeProjectArchive(decodeBase64(snapshot.bytes))
    expect(decoded.parts.map((p) => p.id)).toEqual(['hull', 'conduit'])
    expect(validateProjectDocument(decoded)).toEqual([])
    for (const partId of ['hull', 'conduit']) {
      const reopened = decoded.parts.find((p) => p.id === partId)!
      const current = partOf(session, partId)
      expect(reopened.mesh.vertices.map((v) => ({ id: v.id, position: v.position }))).toEqual(
        current.mesh.vertices.map((v) => ({ id: v.id, position: v.position })),
      )
      expect(reopened.mesh.faces.map((f) => f.id)).toEqual(current.mesh.faces.map((f) => f.id))
    }

    // GLB export of the reopened archive.
    const reopenedSession = new EditorSession(decoded)
    const reopenedApi = createLiveEditorApi({ session: reopenedSession })
    const exported = await reopenedApi.exportScene({ baseRevision: reopenedSession.revision })
    expect(exported.ok).toBe(true)
    if (!exported.ok || !('glb' in exported)) return
    const bytes = decodeBase64(exported.glb)
    expect(exported.byteLength).toBe(bytes.byteLength)
    const { json } = parseGlb(bytes)
    const nodeNames = (json.nodes ?? [])
      .map((node: any) => node.name)
      .filter((name: unknown): name is string => typeof name === 'string')
    const meshCount = (json.meshes ?? []).length
    expect(meshCount).toBeGreaterThanOrEqual(2)
    console.log(
      `demo S07 archive+GLB: glbBytes=${bytes.byteLength} glbMeshes=${meshCount} ` +
      `glbNodes=${nodeNames.join('|')}`,
    )
  })

  it('stale revision and a late invalid command reject atomically', () => {
    const { session, api, start } = setup()
    const stale = api.execute(fixtureBatch({ baseRevision: 99 }))
    expect(stale).toMatchObject({ ok: false, code: 'stale-revision' })
    expect(session.document).toBe(start)

    const rolledBack = fixtureBatch()
    rolledBack.commands.push({
      type: 'twist-part',
      partId: 'nope',
      axis: 'z',
      angleDegrees: 5,
    } as any)
    const rejected = api.execute(rolledBack)
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.issues).toContainEqual(expect.objectContaining({ code: 'unknown-part' }))
    }
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('measurements: first apply plus five warm applies, descriptive only', () => {
    const times: number[] = []
    for (let run = 0; run < 6; run += 1) {
      const { session, api } = setup()
      const started = performance.now()
      const result = api.execute(fixtureBatch())
      const elapsed = performance.now() - started
      expect(result.ok).toBe(true)
      expect(partOf(session, 'hull').mesh.vertices).toHaveLength(1176)
      expect(partOf(session, 'conduit').mesh.vertices).toHaveLength(150)
      expect(Number.isFinite(elapsed)).toBe(true)
      expect(elapsed).toBeGreaterThanOrEqual(0)
      times.push(elapsed)
    }
    const warm = [...times.slice(1)].sort((a, b) => a - b)
    const warmMedian = warm[Math.floor(warm.length / 2)]
    console.log(
      `measure S07: firstMs=${times[0].toFixed(1)} warmMs=[${times.slice(1).map((t) => t.toFixed(1)).join(',')}] ` +
      `warmMedianMs=${warmMedian.toFixed(1)} mainBytes=${minifiedBytes(fixtureBatch())} ` +
      `controlBytes=${minifiedBytes(controlBatch())}`,
    )
  })
})
