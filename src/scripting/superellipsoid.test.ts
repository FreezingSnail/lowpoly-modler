import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { encode as encodePng } from 'fast-png'
import {
  createGroup,
  createPart,
  createProject,
  type PartRecord,
  type ProjectDocument,
  type Vec3,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { exportProjectGlb } from '../export/exportGlb'
import {
  MAX_SUPERELLIPSOID_EXPONENT as DECL_MAX_EXPONENT,
  MAX_SUPERELLIPSOID_RINGS as DECL_MAX_RINGS,
  MAX_SUPERELLIPSOID_SEGMENTS as DECL_MAX_SEGMENTS,
  MIN_SUPERELLIPSOID_EXPONENT as DECL_MIN_EXPONENT,
  MIN_SUPERELLIPSOID_RINGS as DECL_MIN_RINGS,
  MIN_SUPERELLIPSOID_SEGMENTS as DECL_MIN_SEGMENTS,
} from './editBatchDeclarations'
import { validateEditBatch } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'
import {
  MAX_SUPERELLIPSOID_EXPONENT,
  MAX_SUPERELLIPSOID_RINGS,
  MAX_SUPERELLIPSOID_SEGMENTS,
  MIN_SUPERELLIPSOID_EXPONENT,
  MIN_SUPERELLIPSOID_RINGS,
  MIN_SUPERELLIPSOID_SEGMENTS,
  countSuperellipsoidGeometry,
} from '../editor/procedural/superellipsoid'

const batchOf = (commands: unknown[], extra: Record<string, unknown> = {}) => ({
  dslVersion: 1,
  baseRevision: 0,
  commands,
  ...extra,
})

function shapeCommand(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'create-shape',
    shape: 'superellipsoid',
    position: { x: 0, y: 0, z: 0 },
    width: 4,
    height: 2,
    depth: 6,
    segments: 8,
    rings: 4,
    ...overrides,
  }
}

function setup(document: ProjectDocument = createProject()) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({ session })
  return { session, api }
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) throw new Error(`missing part ${partId}`)
  return part
}

function issuesOf(result: ReturnType<ReturnType<typeof createLiveEditorApi>['execute']>) {
  return result.ok ? [] : result.issues
}

/** Equator-ring vertex nearest the 45-degree diagonal, as [x, z] fractions. */
function diagonalFraction(part: PartRecord, halfX: number, halfZ: number): [number, number] {
  let best: { score: number; x: number; z: number } | null = null
  for (const vertex of part.mesh.vertices) {
    const { x, y, z } = vertex.position
    if (Math.abs(y) > 1e-9 || x <= 0 || z <= 0) continue
    const score = Math.abs(x / halfX - z / halfZ)
    if (best === null || score < best.score) best = { score, x, z }
  }
  if (best === null) throw new Error(`no diagonal equator vertex on ${part.id}`)
  return [best.x / halfX, best.z / halfZ]
}

describe('create-shape DSL validation (D03 strict discriminator)', () => {
  it('accepts minimal and full superellipsoid commands', () => {
    expect(validateEditBatch(batchOf([shapeCommand()]))).toEqual([])
    expect(
      validateEditBatch(
        batchOf([
          shapeCommand({
            partId: 'squared',
            rotation: { x: 0, y: 0, z: 0, w: 1 },
            scale: { x: 1, y: 2, z: 1 },
            name: 'Squared',
            baseColor: [1, 2, 3, 255],
            parentGroupId: null,
            latitudeExponent: MIN_SUPERELLIPSOID_EXPONENT,
            longitudeExponent: MAX_SUPERELLIPSOID_EXPONENT,
            smoothShading: true,
          }),
        ]),
      ),
    ).toEqual([])
    expect(
      validateEditBatch(batchOf([shapeCommand({ segments: MIN_SUPERELLIPSOID_SEGMENTS, rings: MIN_SUPERELLIPSOID_RINGS })])),
    ).toEqual([])
    expect(
      validateEditBatch(batchOf([shapeCommand({ segments: MAX_SUPERELLIPSOID_SEGMENTS, rings: MAX_SUPERELLIPSOID_RINGS })])),
    ).toEqual([])
  })

  it('requires position, shape and the superellipsoid fields', () => {
    for (const field of ['position', 'shape', 'width', 'height', 'depth', 'segments', 'rings']) {
      const command = shapeCommand()
      delete command[field]
      const issues = validateEditBatch(batchOf([command]))
      expect(issues, field).toContainEqual(
        expect.objectContaining({ code: 'missing-field', path: `commands[0].${field}` }),
      )
    }
  })

  it('rejects unknown or non-string shape discriminators with invalid-shape', () => {
    for (const shape of ['hyperboloid', 'box', '', 7, null]) {
      const issues = validateEditBatch(batchOf([shapeCommand({ shape })]))
      expect(issues, JSON.stringify(shape)).toContainEqual(
        expect.objectContaining({ code: 'invalid-shape', path: 'commands[0].shape' }),
      )
    }
  })

  it('rejects bad dimensions, exponents, resolutions and stray fields', () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ width: 0 }, 'invalid-dimensions', 'width'],
      [{ width: -2 }, 'invalid-dimensions', 'width'],
      [{ height: Number.NaN }, 'invalid-dimensions', 'height'],
      [{ depth: Number.POSITIVE_INFINITY }, 'invalid-dimensions', 'depth'],
      [{ latitudeExponent: 0.24 }, 'invalid-exponent', 'latitudeExponent'],
      [{ latitudeExponent: 4.01 }, 'invalid-exponent', 'latitudeExponent'],
      [{ longitudeExponent: Number.NaN }, 'invalid-exponent', 'longitudeExponent'],
      [{ longitudeExponent: 'round' }, 'invalid-exponent', 'longitudeExponent'],
      [{ segments: 2 }, 'invalid-segments', 'segments'],
      [{ segments: MAX_SUPERELLIPSOID_SEGMENTS + 1 }, 'invalid-segments', 'segments'],
      [{ segments: 2.5 }, 'invalid-segments', 'segments'],
      [{ rings: 1 }, 'invalid-segments', 'rings'],
      [{ rings: MAX_SUPERELLIPSOID_RINGS + 1 }, 'invalid-segments', 'rings'],
      [{ rings: 'many' }, 'invalid-segments', 'rings'],
      [{ smoothShading: 'yes' }, 'invalid-smooth-shading', 'smoothShading'],
      [{ radius: 2 }, 'unknown-field', 'radius'],
      [{ bogus: true }, 'unknown-field', 'bogus'],
    ]
    for (const [over, code, field] of cases) {
      const issues = validateEditBatch(batchOf([shapeCommand(over)]))
      expect(issues, JSON.stringify(over)).toContainEqual(
        expect.objectContaining({ code, path: `commands[0].${field}`, commandIndex: 0, field }),
      )
    }
  })

  it('rejects malformed caller partIds with invalid-id', () => {
    for (const partId of ['', 'bad id!', '-leading-dash', 'x'.repeat(129), 7, null]) {
      const issues = validateEditBatch(batchOf([shapeCommand({ partId })]))
      expect(issues, JSON.stringify(partId)).toContainEqual(
        expect.objectContaining({ code: 'invalid-id', path: 'commands[0].partId' }),
      )
    }
  })

  it('declaration caps mirror builder caps', () => {
    expect(DECL_MIN_EXPONENT).toBe(MIN_SUPERELLIPSOID_EXPONENT)
    expect(DECL_MAX_EXPONENT).toBe(MAX_SUPERELLIPSOID_EXPONENT)
    expect(DECL_MIN_SEGMENTS).toBe(MIN_SUPERELLIPSOID_SEGMENTS)
    expect(DECL_MAX_SEGMENTS).toBe(MAX_SUPERELLIPSOID_SEGMENTS)
    expect(DECL_MIN_RINGS).toBe(MIN_SUPERELLIPSOID_RINGS)
    expect(DECL_MAX_RINGS).toBe(MAX_SUPERELLIPSOID_RINGS)
  })
})

describe('create-shape planner (D03)', () => {
  it('demo: stock sphere beside a squared-off ellipsoid, committed once, polar incidence inspected', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const result = api.execute(
      batchOf(
        [
          {
            type: 'add-part',
            primitive: 'sphere',
            partId: 'stock-sphere',
            position: { x: -4, y: 0, z: 0 },
          },
          shapeCommand({
            partId: 'squared',
            position: { x: 4, y: 0, z: 0 },
            width: 4,
            height: 2,
            depth: 6,
            latitudeExponent: 0.5,
            longitudeExponent: 0.5,
            segments: 8,
            rings: 6,
          }),
        ],
        { includeCompactResult: true },
      ),
    )
    expect(result).toMatchObject({ ok: true, revision: 1 })
    if (!result.ok) return
    expect(result.affected.partIds).toEqual(['stock-sphere', 'squared'])
    const compact = (result as unknown as { compact?: { createdPartIds: string[] } }).compact
    expect(compact?.createdPartIds).toEqual(['stock-sphere', 'squared'])

    const squared = findPart(session.document, 'squared')
    expect(squared.name).toBe('Superellipsoid')
    const counts = countSuperellipsoidGeometry({ segments: 8, rings: 6 })
    expect(squared.mesh.vertices).toHaveLength(counts.vertices)
    expect(squared.mesh.faces).toHaveLength(counts.faces)
    // Squared-off: the equator diagonal sits far fuller than the stock
    // sphere's 45-degree vertex (2^-0.25 ~= 0.841 vs sin45 ~= 0.707).
    const [sx, sz] = diagonalFraction(squared, 2, 3)
    expect(sx).toBeCloseTo(2 ** -0.25, 1e-6)
    expect(sz).toBeCloseTo(2 ** -0.25, 1e-6)
    const sphere = findPart(session.document, 'stock-sphere')
    const [bx, bz] = diagonalFraction(sphere, 0.5, 0.5)
    expect(bx).toBeCloseTo(Math.SQRT1_2, 1e-6)
    expect(bz).toBeCloseTo(Math.SQRT1_2, 1e-6)

    // Polar incidence: exactly two axis vertices, each in `segments` fans.
    const poles = squared.mesh.vertices.filter((v) => v.position.x === 0 && v.position.z === 0)
    expect(poles).toHaveLength(2)
    expect(poles.map((p) => p.position.y).sort()).toEqual([-1, 1])
    for (const pole of poles) {
      const incident = squared.mesh.faces.filter((face) => face.vertexIds.includes(pole.id))
      expect(incident).toHaveLength(8)
      for (const face of incident) expect(face.vertexIds).toHaveLength(3)
    }
    console.log(
      `demo D03 side-by-side: squared diagonal=${sx.toFixed(4)} stock sphere diagonal=${bx.toFixed(4)} squared poles=2 fans-per-pole=8`,
    )

    // One undo removes both; redo restores byte-identical ids.
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.redo?.()).toBe(true)
    expect(findPart(session.document, 'squared').mesh.vertices[0].id).toBe('squared-v0')
  })

  it('omitted partId keeps the generated shape id; caller id is stable and targetable', () => {
    const { session, api } = setup()
    const generated = api.execute(batchOf([shapeCommand()]))
    expect(generated.ok).toBe(true)
    if (generated.ok) expect(generated.affected.partIds).toEqual(['part-shape-r0-0'])
    expect(findPart(session.document, 'part-shape-r0-0').mesh.vertices[0].id).toBe('part-shape-r0-0-v0')

    const named = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [
        shapeCommand({ partId: 'squircle', position: { x: 9, y: 0, z: 0 } }),
        { type: 'transform-part', partId: 'squircle', position: { x: 12, y: 0, z: 0 } },
      ],
    })
    expect(named).toMatchObject({ ok: true, revision: 2 })
    if (named.ok) expect(named.affected.partIds).toEqual(['squircle'])
    expect(findPart(session.document, 'squircle').position.x).toBe(12)
  })

  it('resolves a group created earlier in the batch as parent, affecting both', () => {
    const { session, api } = setup()
    const result = api.execute(
      batchOf([
        { type: 'create-group', groupId: 'rig', name: 'Rig' },
        shapeCommand({ partId: 'child', parentGroupId: 'rig' }),
      ]),
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.affected.partIds).toEqual(['child'])
      expect(result.affected.groupIds).toEqual(['rig'])
    }
    expect(findPart(session.document, 'child').parentGroupId).toBe('rig')
  })

  it('smoothShading true tags every face; default leaves flags omitted', () => {
    const smooth = setup()
    expect(smooth.api.execute(batchOf([shapeCommand({ smoothShading: true })])).ok).toBe(true)
    const smoothPart = smooth.session.document.parts[0]
    expect(smoothPart.mesh.faces.every((face) => face.smoothShading === true)).toBe(true)

    const flat = setup()
    expect(flat.api.execute(batchOf([shapeCommand()])).ok).toBe(true)
    for (const face of flat.session.document.parts[0].mesh.faces) {
      expect(face.smoothShading).toBeUndefined()
    }
  })

  it('rejects duplicate caller ids (part, group, same-batch) with full rollback', () => {
    const existing = createPart({ id: 'taken-part', name: 'Taken' })
    const group = createGroup({ id: 'taken-group', name: 'Taken group' })
    const start = createProject({ parts: [existing], groups: [group] })
    const { session, api } = setup(start)
    const duplicateCases: Array<{ commands: Record<string, unknown>[]; index: number }> = [
      { commands: [shapeCommand({ partId: 'fresh' }), shapeCommand({ partId: 'taken-part' })], index: 1 },
      { commands: [shapeCommand({ partId: 'taken-group' })], index: 0 },
      { commands: [shapeCommand({ partId: 'twice' }), shapeCommand({ partId: 'twice' })], index: 1 },
    ]
    for (const { commands, index } of duplicateCases) {
      const result = api.execute(batchOf(commands))
      expect(issuesOf(result)).toContainEqual(
        expect.objectContaining({
          code: 'duplicate-id',
          path: `commands[${index}].partId`,
          commandIndex: index,
        }),
      )
      expect(session.document).toBe(start)
      expect(session.revision).toBe(0)
      expect(session.canUndo).toBe(false)
    }
  })

  it('rejects unknown and part-as-parent parents, rolling back', () => {
    const existing = createPart({ id: 'host-part', name: 'Host' })
    const start = createProject({ parts: [existing] })
    const { session, api } = setup(start)
    const unknown = api.execute(batchOf([shapeCommand({ partId: 'orphan', parentGroupId: 'no-group' })]))
    expect(issuesOf(unknown)).toContainEqual(
      expect.objectContaining({ code: 'unknown-group', path: 'commands[0].parentGroupId' }),
    )
    const partParent = api.execute(batchOf([shapeCommand({ partId: 'orphan2', parentGroupId: 'host-part' })]))
    expect(issuesOf(partParent)).toContainEqual(
      expect.objectContaining({ code: 'invalid-parent', path: 'commands[0].parentGroupId' }),
    )
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('budget rejection preflights before allocation: later max shapes publish nothing', () => {
    const start = createProject()
    const { session, api } = setup(start)
    // One max shape has 2048 faces; 4 fit the 8192 batch face cap and
    // the 5th (10240 faces) exceeds it — rejected at its own index with
    // nothing published, before the batch is applied.
    const commands = Array.from({ length: 9 }, () => shapeCommand({ segments: 32, rings: 64 }))
    const result = api.execute(batchOf(commands))
    expect(issuesOf(result)).toContainEqual(
      expect.objectContaining({
        code: 'expansion-budget-exceeded',
        path: 'commands[4].segments',
        commandIndex: 4,
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('stale revision rejects untouched; huge dimensions reject via the mesh gate', () => {
    const { session, api } = setup()
    const stale = api.execute({ dslVersion: 1, baseRevision: 99, commands: [shapeCommand()] })
    expect(stale).toMatchObject({ ok: false, code: 'stale-revision', revision: 0 })
    expect(session.document.parts).toHaveLength(0)

    const huge = api.execute(batchOf([shapeCommand({ width: 3_000_000 })]))
    expect(issuesOf(huge).length).toBeGreaterThan(0)
    expect(session.document.parts).toHaveLength(0)
    expect(session.canUndo).toBe(false)
  })

  it('legacy stock sphere behavior is unchanged (counts, ids, defaults)', () => {
    const { session, api } = setup()
    const result = api.execute(
      batchOf([{ type: 'add-part', primitive: 'sphere', position: { x: 0, y: 0, z: 0 } }]),
    )
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.affected.partIds).toEqual(['part-sphere-r0-0'])
    const sphere = findPart(session.document, 'part-sphere-r0-0')
    // Default 8 segments: 3 rings + 2 poles = 26 vertices, 32 faces.
    expect(sphere.mesh.vertices).toHaveLength(26)
    expect(sphere.mesh.faces).toHaveLength(32)
    expect(sphere.mesh.vertices[0].id).toBe('part-sphere-r0-0-vertex-top-pole')
    expect(sphere.mesh.faces[0].id).toBe('part-sphere-r0-0-face-top-0')
    expect(sphere.mesh.faces.every((face) => face.smoothShading === undefined)).toBe(true)
  })
})

// --- Preview (renderScene with previewBatch): trimmed stub renderer. ---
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
    width: number,
    height: number,
    out: Uint8Array,
  ): void {
    for (let pixel = 0; pixel < width * height; pixel += 1) {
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

function previewSetup() {
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
      return {}
    },
  })
  const doc = createProject()
  const session = new EditorSession(doc)
  const renderer = new StubRenderer()
  const api = createLiveEditorApi({
    session,
    renderOptions: {
      rendererFactory: () => renderer as unknown as THREE.WebGLRenderer,
    },
  })
  return { doc, session, renderer, api }
}

describe('create-shape preview (D03)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const SHAPE_BATCH = batchOf([
    shapeCommand({ partId: 'previewed', longitudeExponent: 0.5, position: { x: 2, y: 0, z: 0 } }),
  ])

  it('demo: previews the squared shape, digest commits it once, one undo restores', async () => {
    const { doc, session, renderer, api } = previewSetup()
    const preview = await api.renderScene({
      baseRevision: 0, width: 64, height: 64, previewBatch: SHAPE_BATCH,
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    console.log(`demo D03 preview: digest=${preview.previewDigest}`)
    expect(renderer.partIds.has('previewed')).toBe(true)
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(doc.parts).toHaveLength(0)

    const tampered = batchOf([shapeCommand({ partId: 'previewed', width: 9 })])
    const mismatch = api.execute({ ...tampered, previewDigest: preview.previewDigest })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(doc)

    const committed = api.execute({ ...SHAPE_BATCH, previewDigest: preview.previewDigest })
    expect(committed).toMatchObject({ ok: true, revision: 1 })
    if (committed.ok) expect(committed.affected.partIds).toEqual(['previewed'])
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(doc)
  })

  it('rejects stale and busy shape previews before planning', async () => {
    const { doc, session, renderer, api } = previewSetup()
    const stale = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: { ...SHAPE_BATCH, baseRevision: 99 },
    })
    expect(stale).toMatchObject({ ok: false, code: 'stale-revision' })

    session.begin()
    const busy = await api.renderScene({
      baseRevision: 0, width: 64, height: 64, previewBatch: SHAPE_BATCH,
    })
    expect(busy).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!busy.ok) expect(busy.message).toContain('busy')
    session.cancel()

    expect(renderer.partIds.size).toBe(0)
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
  })
})

// --- GLB bounds (canvas stubs pattern from createArc.test.ts) --------------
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

describe('create-shape GLB export', () => {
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

  it('GLB node present and positions stay inside the explicit dimensions', async () => {
    const { session, api } = setup(createProject())
    expect(
      api.execute(
        batchOf([
          shapeCommand({
            partId: 'squared',
            width: 4,
            height: 2,
            depth: 6,
            latitudeExponent: 0.5,
            longitudeExponent: 0.5,
            segments: 16,
            rings: 8,
          }),
        ]),
      ).ok,
    ).toBe(true)
    const bytes = new Uint8Array(await exportProjectGlb(session.document))
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    expect(view.getUint32(0, true)).toBe(0x46546c67)
    const jsonLen = view.getUint32(12, true)
    const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)).replace(/\0+$/u, ''))
    const node = (json.nodes ?? []).find((n: { name?: string }) => n.name === 'Superellipsoid')
    expect(node).toBeDefined()
    const prim = json.meshes[node.mesh].primitives[0]
    const accessor = json.accessors[prim.attributes.POSITION]
    const bv = json.bufferViews[accessor.bufferView]
    const binStart = 20 + jsonLen + 8
    const base = binStart + (bv.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
    expect(accessor.count).toBeGreaterThan(0)
    let maxX = 0
    let maxY = 0
    let maxZ = 0
    for (let i = 0; i < accessor.count; i += 1) {
      const x = Math.abs(view.getFloat32(base + i * 12, true))
      const y = Math.abs(view.getFloat32(base + i * 12 + 4, true))
      const z = Math.abs(view.getFloat32(base + i * 12 + 8, true))
      expect(x).toBeLessThanOrEqual(2 + 1e-4)
      expect(y).toBeLessThanOrEqual(1 + 1e-4)
      expect(z).toBeLessThanOrEqual(3 + 1e-4)
      maxX = Math.max(maxX, x)
      maxY = Math.max(maxY, y)
      maxZ = Math.max(maxZ, z)
    }
    expect(maxX).toBeCloseTo(2, 3)
    expect(maxY).toBeCloseTo(1, 3)
    expect(maxZ).toBeCloseTo(3, 3)
    // Part-local position accessor consumed without the part transform when
    // the exporter bakes the node transform separately; either way the
    // bounds above are the part-local extents (position is the origin).
    const part = findPart(session.document, 'squared') as unknown as { position: Vec3 }
    expect(part.position).toEqual({ x: 0, y: 0, z: 0 })
  })
})
