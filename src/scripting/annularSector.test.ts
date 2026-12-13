import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { createProject, type PartRecord, type ProjectDocument } from '../editor/document'
import { EditorSession } from '../editor/session'
import {
  CREATE_SHAPE_VALUES,
  MAX_ANNULAR_SEGMENTS as DECL_MAX_SEGMENTS,
  MIN_ANNULAR_SEGMENTS as DECL_MIN_SEGMENTS,
} from './editBatchDeclarations'
import { validateEditBatch } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'
import {
  MAX_ANNULAR_SEGMENTS,
  MIN_ANNULAR_SEGMENTS,
  countAnnularSectorGeometry,
  normalizeAnnularSectorSpec,
} from '../editor/procedural/annularSector'
import applyEditsSchema from '../../src-tauri/crates/modler-mcp/schema/apply-edits.generated.json'
import sceneToolsSchema from '../../src-tauri/crates/modler-mcp/schema/scene-tools.schema.json'

const batchOf = (commands: unknown[], extra: Record<string, unknown> = {}) => ({
  dslVersion: 1,
  baseRevision: 0,
  commands,
  ...extra,
})

function annularCommand(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'create-shape',
    shape: 'annular-sector',
    position: { x: 0, y: 0, z: 0 },
    innerRadius: 1,
    outerRadius: 3,
    height: 2,
    spanDegrees: 90,
    segments: 4,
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

function signedVolume(p: PartRecord): number {
  const byId = new Map(p.mesh.vertices.map((v) => [v.id, v.position]))
  let volume = 0
  for (const face of p.mesh.faces) {
    const pts = face.vertexIds.map((id) => byId.get(id)!)
    const a = pts[0]
    for (let i = 1; i + 1 < pts.length; i += 1) {
      const b = pts[i]
      const c = pts[i + 1]
      volume +=
        (a.x * (b.y * c.z - b.z * c.y) -
          a.y * (b.x * c.z - b.z * c.x) +
          a.z * (b.x * c.y - b.y * c.x)) /
        6
    }
  }
  return volume
}

function edgeIncidence(p: PartRecord): Map<string, number> {
  const indexById = new Map(p.mesh.vertices.map((v, i) => [v.id, i]))
  const map = new Map<string, number>()
  for (const face of p.mesh.faces) {
    const idx = face.vertexIds.map((id) => indexById.get(id)!)
    for (let i = 0; i < idx.length; i += 1) {
      const a = idx[i]
      const b = idx[(i + 1) % idx.length]
      const key = a < b ? `${a}-${b}` : `${b}-${a}`
      map.set(key, (map.get(key) ?? 0) + 1)
    }
  }
  return map
}

function radialCapCount(p: PartRecord): number {
  const byId = new Map(p.mesh.vertices.map((v) => [v.id, v.position]))
  let count = 0
  for (const face of p.mesh.faces) {
    const pts = face.vertexIds.map((id) => byId.get(id)!)
    const angles = pts.map((q) => Math.atan2(q.z, q.x))
    const same = angles.every((a) => Math.abs(a - angles[0]) < 1e-9)
    const spansY = pts.some((q) => q.y > 0) && pts.some((q) => q.y < 0)
    if (same && spansY) count += 1
  }
  return count
}

describe('create-shape D08 DSL validation', () => {
  it('accepts minimal and fully-optioned annular-sector commands', () => {
    expect(validateEditBatch(batchOf([annularCommand()]))).toEqual([])
    expect(
      validateEditBatch(
        batchOf([
          annularCommand({
            partId: 'quarter',
            rotation: { x: 0, y: 0, z: 0, w: 1 },
            scale: { x: 1, y: 1, z: 1 },
            name: 'Quarter Ring',
            baseColor: [1, 2, 3, 255],
            parentGroupId: null,
            spanDegrees: 360,
            segments: 12,
            smoothShading: true,
          }),
          annularCommand({ spanDegrees: 360, segments: 3 }),
          annularCommand({ segments: MAX_ANNULAR_SEGMENTS }),
        ]),
      ),
    ).toEqual([])
  })

  it('declaration caps mirror builder caps', () => {
    expect(DECL_MIN_SEGMENTS).toBe(MIN_ANNULAR_SEGMENTS)
    expect(DECL_MAX_SEGMENTS).toBe(MAX_ANNULAR_SEGMENTS)
    expect(CREATE_SHAPE_VALUES).toContain('annular-sector')
  })

  it('rejects missing variant fields and cross-variant fields', () => {
    for (const field of ['innerRadius', 'outerRadius', 'height', 'spanDegrees', 'segments']) {
      const copy = { ...annularCommand() }
      delete copy[field]
      expect(validateEditBatch(batchOf([copy])), field).toContainEqual(
        expect.objectContaining({ code: 'missing-field', path: `commands[0].${field}` }),
      )
    }
    const cross: Array<[Record<string, unknown>, string]> = [
      [annularCommand({ width: 2 }), 'width'],
      [annularCommand({ depth: 2 }), 'depth'],
      [annularCommand({ radius: 2 }), 'radius'],
      [annularCommand({ bottomRadius: 1 }), 'bottomRadius'],
      [annularCommand({ topRadius: 1 }), 'topRadius'],
      [annularCommand({ rings: 4 }), 'rings'],
      [annularCommand({ steps: 4 }), 'steps'],
      [annularCommand({ chord: 4 }), 'chord'],
      [annularCommand({ pitch: 1 }), 'pitch'],
      [annularCommand({ turns: 1 }), 'turns'],
      [annularCommand({ tubeRadius: 1 }), 'tubeRadius'],
      // Annular-only fields are cross-variant on other shapes too.
      [{ ...annularCommand(), shape: 'helix' }, 'innerRadius'],
      [{ ...annularCommand(), shape: 'airfoil' }, 'outerRadius'],
      [{ ...annularCommand(), shape: 'superellipsoid' }, 'spanDegrees'],
    ]
    for (const [command, field] of cross) {
      const issues = validateEditBatch(batchOf([command]))
      expect(issues, field).toContainEqual(
        expect.objectContaining({ code: 'unknown-field', path: `commands[0].${field}`, field }),
      )
    }
  })

  it('rejects bad radii/height/span/segments with structured codes', () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ innerRadius: 0 }, 'invalid-dimensions', 'innerRadius'],
      [{ innerRadius: -1 }, 'invalid-dimensions', 'innerRadius'],
      [{ innerRadius: Number.NaN }, 'invalid-dimensions', 'innerRadius'],
      [{ outerRadius: 0 }, 'invalid-dimensions', 'outerRadius'],
      [{ outerRadius: Number.POSITIVE_INFINITY }, 'invalid-dimensions', 'outerRadius'],
      // Inverted and equal radii reject on outerRadius.
      [{ innerRadius: 3, outerRadius: 1 }, 'invalid-dimensions', 'outerRadius'],
      [{ innerRadius: 2, outerRadius: 2 }, 'invalid-dimensions', 'outerRadius'],
      [{ height: 0 }, 'invalid-dimensions', 'height'],
      [{ height: -2 }, 'invalid-dimensions', 'height'],
      [{ height: Number.NaN }, 'invalid-dimensions', 'height'],
      [{ spanDegrees: 0 }, 'invalid-dimensions', 'spanDegrees'],
      [{ spanDegrees: -90 }, 'invalid-dimensions', 'spanDegrees'],
      [{ spanDegrees: 361 }, 'invalid-dimensions', 'spanDegrees'],
      [{ spanDegrees: Number.NaN }, 'invalid-dimensions', 'spanDegrees'],
      [{ spanDegrees: Number.POSITIVE_INFINITY }, 'invalid-dimensions', 'spanDegrees'],
      [{ segments: 0 }, 'invalid-segments', 'segments'],
      [{ segments: 257 }, 'invalid-segments', 'segments'],
      [{ segments: 1.5 }, 'invalid-segments', 'segments'],
      // Insufficient segments: interval at or past 180 degrees.
      [{ spanDegrees: 360, segments: 2 }, 'invalid-segments', 'segments'],
      [{ spanDegrees: 360, segments: 1 }, 'invalid-segments', 'segments'],
      [{ spanDegrees: 180, segments: 1 }, 'invalid-segments', 'segments'],
      [{ smoothShading: 'yes' }, 'invalid-smooth-shading', 'smoothShading'],
    ]
    for (const [over, code, field] of cases) {
      const issues = validateEditBatch(batchOf([annularCommand(over)]))
      expect(issues, JSON.stringify(over)).toContainEqual(
        expect.objectContaining({
          code,
          path: `commands[0].${field}`,
          commandIndex: 0,
          field,
        }),
      )
    }
    expect(validateEditBatch(batchOf([annularCommand({ shape: 'donut' })]))).toContainEqual(
      expect.objectContaining({ code: 'invalid-shape', path: 'commands[0].shape' }),
    )
  })

  it('rejects malformed caller partIds with invalid-id', () => {
    for (const partId of ['', 'bad id!', 7]) {
      expect(validateEditBatch(batchOf([annularCommand({ partId })]))).toContainEqual(
        expect.objectContaining({ code: 'invalid-id', path: 'commands[0].partId' }),
      )
    }
  })

  it('generated schemas expose the annular-sector variant and widened segments union', () => {
    const generated = applyEditsSchema as unknown as { inputSchema: { $defs: Record<string, unknown> } }
    const catalog = sceneToolsSchema as unknown as {
      tools: Array<{ name: string; inputSchema: { $defs: Record<string, unknown> } }>
    }
    const applyTool = catalog.tools.find((tool) => tool.name === 'apply_edits')
    if (applyTool === undefined) throw new Error('apply_edits tool missing from scene-tools schema')
    for (const defs of [generated.inputSchema.$defs, applyTool.inputSchema.$defs]) {
      const createShape = defs.createShape as {
        properties: Record<string, { enum?: string[]; maximum?: number; minimum?: number }>
      }
      expect(createShape.properties.shape.enum).toContain('annular-sector')
      expect(createShape.properties.innerRadius).toBeDefined()
      expect(createShape.properties.outerRadius).toBeDefined()
      expect(createShape.properties.spanDegrees).toBeDefined()
      // Flat-union segments range covers the prior 3..32 and annular 1..256.
      expect(createShape.properties.segments).toMatchObject({
        minimum: MIN_ANNULAR_SEGMENTS,
        maximum: MAX_ANNULAR_SEGMENTS,
      })
    }
  })
})

describe('create-shape D08 planner', () => {
  it('demo: quarter-annulus next to a full welded ring, one undo', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const result = api.execute(
      batchOf(
        [
          annularCommand({
            partId: 'quarter',
            position: { x: -6, y: 0, z: 0 },
            spanDegrees: 90,
            segments: 8,
            smoothShading: true,
          }),
          annularCommand({
            partId: 'full-ring',
            position: { x: 6, y: 0, z: 0 },
            spanDegrees: 360,
            segments: 12,
          }),
        ],
        { includeCompactResult: true },
      ),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.revision).toBe(1)
    expect(result.affected.partIds).toEqual(['quarter', 'full-ring'])

    const quarter = findPart(session.document, 'quarter')
    const full = findPart(session.document, 'full-ring')
    const quarterCounts = countAnnularSectorGeometry(
      normalizeAnnularSectorSpec({ innerRadius: 1, outerRadius: 3, height: 2, spanDegrees: 90, segments: 8 }),
    )
    const fullCounts = countAnnularSectorGeometry(
      normalizeAnnularSectorSpec({ innerRadius: 1, outerRadius: 3, height: 2, spanDegrees: 360, segments: 12 }),
    )
    expect(quarter.mesh.vertices).toHaveLength(quarterCounts.vertices)
    expect(quarter.mesh.faces).toHaveLength(quarterCounts.faces)
    expect(full.mesh.vertices).toHaveLength(fullCounts.vertices)
    expect(full.mesh.faces).toHaveLength(fullCounts.faces)
    // Partial ring closes both radial ends; full ring has no coincident caps.
    expect(radialCapCount(quarter)).toBe(2)
    expect(radialCapCount(full)).toBe(0)
    // Shared edges: every undirected edge incident to exactly 2 faces,
    // including the welded seam bands of the full ring.
    for (const count of edgeIncidence(full).values()) expect(count).toBe(2)
    for (const count of edgeIncidence(quarter).values()) expect(count).toBe(2)
    expect(signedVolume(quarter)).toBeGreaterThan(0)
    expect(signedVolume(full)).toBeGreaterThan(0)
    console.log(
      `demo D08: quarter=${quarter.mesh.vertices.length}v/${quarter.mesh.faces.length}f full=${full.mesh.vertices.length}v/${full.mesh.faces.length}f quarterVolume=${signedVolume(quarter).toFixed(3)} fullVolume=${signedVolume(full).toFixed(3)} seamEdges=2-incident`,
    )
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.redo()).toBe(true)
    expect(session.document.parts).toHaveLength(2)
  })

  it('smallest valid counts build through the planner (1x90deg, 3x360deg)', () => {
    const { session, api } = setup()
    const result = api.execute(
      batchOf([
        annularCommand({ partId: 'tiny-quarter', spanDegrees: 90, segments: 1 }),
        annularCommand({ partId: 'tiny-ring', spanDegrees: 360, segments: 3 }),
      ]),
    )
    expect(result.ok).toBe(true)
    expect(findPart(session.document, 'tiny-quarter').mesh.vertices).toHaveLength(8)
    expect(findPart(session.document, 'tiny-ring').mesh.vertices).toHaveLength(12)
    expect(signedVolume(findPart(session.document, 'tiny-quarter'))).toBeGreaterThan(0)
    expect(signedVolume(findPart(session.document, 'tiny-ring'))).toBeGreaterThan(0)
  })

  it('deterministic generated id, same-batch targeting, group parent', () => {
    const { session, api } = setup()
    const gen = api.execute(batchOf([annularCommand()], { includeCompactResult: true }))
    expect(gen.ok).toBe(true)
    if (!gen.ok) return
    expect(gen.affected.partIds).toEqual(['part-shape-r0-0'])
    expect(findPart(session.document, 'part-shape-r0-0').name).toBe('Annular Sector')

    const { session: s2, api: a2 } = setup()
    const targeted = a2.execute(
      batchOf([
        { type: 'create-group', groupId: 'rig', name: 'Rig', position: { x: 0, y: 0, z: 0 } },
        annularCommand({ partId: 'sector', parentGroupId: 'rig' }),
        { type: 'transform-part', partId: 'sector', position: { x: 5, y: 0, z: 0 } },
      ]),
    )
    expect(targeted.ok).toBe(true)
    const sector = findPart(s2.document, 'sector')
    expect(sector.parentGroupId).toBe('rig')
    expect(sector.position.x).toBe(5)
  })

  it('rejects duplicate ids, unknown/part parents and stale revision with rollback', () => {
    const { session, api } = setup()
    const before = session.document
    const dup = api.execute(
      batchOf([annularCommand({ partId: 'same' }), annularCommand({ partId: 'same' })]),
    )
    expect(dup.ok).toBe(false)
    if (!dup.ok) {
      expect(dup.issues).toContainEqual(
        expect.objectContaining({ code: 'duplicate-id', commandIndex: 1 }),
      )
    }
    expect(session.document).toBe(before)

    const badParent = api.execute(batchOf([annularCommand({ parentGroupId: 'no-such-group' })]))
    expect(badParent.ok).toBe(false)
    expect(session.document).toBe(before)

    const seed = api.execute(batchOf([annularCommand({ partId: 'seed' })]))
    expect(seed.ok).toBe(true)
    const afterSeed = session.document
    const partParent = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [annularCommand({ parentGroupId: 'seed' })],
    })
    expect(partParent.ok).toBe(false)
    expect(session.document).toBe(afterSeed)

    const stale = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [annularCommand()],
    })
    expect(stale.ok).toBe(false)
    expect(session.document).toBe(afterSeed)
    expect(session.revision).toBe(1)
  })

  it('batch over the shared face budget rejects on segments with rollback', () => {
    const { session, api } = setup()
    const before = session.document
    // Nine maximum full rings: 9 * (4*256) = 9216 faces > 8192 batch cap.
    const commands = Array.from({ length: 9 }, (_, i) =>
      annularCommand({
        partId: `big-${i}`,
        spanDegrees: 360,
        segments: MAX_ANNULAR_SEGMENTS,
      }),
    )
    const result = api.execute(batchOf(commands))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: 'expansion-budget-exceeded', field: 'segments' }),
      )
    }
    expect(session.document).toBe(before)
    expect(session.revision).toBe(0)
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
        const donor = (candidate as THREE.ShaderMaterial).uniforms?.uColor?.value as THREE.Color | undefined
        signature = (signature * 31 + Math.round((donor?.r ?? 0) * 255)) % 251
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

describe('create-shape D08 preview', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const DEMO_BATCH = batchOf([
    annularCommand({ partId: 'preview-quarter', position: { x: -6, y: 0, z: 0 } }),
    annularCommand({
      partId: 'preview-ring',
      position: { x: 6, y: 0, z: 0 },
      spanDegrees: 360,
      segments: 12,
    }),
  ])

  it('demo: previews quarter + full ring, digest commits once, tamper rejects', async () => {
    const { doc, session, renderer, api } = previewSetup()
    const preview = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      previewBatch: DEMO_BATCH,
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    console.log(
      `demo D08 preview: digest=${preview.previewDigest} quarter=36v/34f full=48v/48f (stub renderer)`,
    )
    expect(renderer.partIds.has('preview-quarter')).toBe(true)
    expect(renderer.partIds.has('preview-ring')).toBe(true)
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)

    const tampered = batchOf([
      annularCommand({ partId: 'preview-quarter', outerRadius: 4 }),
      annularCommand({
        partId: 'preview-ring',
        position: { x: 6, y: 0, z: 0 },
        spanDegrees: 360,
        segments: 12,
      }),
    ])
    const mismatch = api.execute({ ...tampered, previewDigest: preview.previewDigest })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(doc)

    const committed = api.execute({ ...DEMO_BATCH, previewDigest: preview.previewDigest })
    expect(committed).toMatchObject({ ok: true, revision: 1 })
    if (committed.ok) {
      expect(committed.affected.partIds).toEqual(['preview-quarter', 'preview-ring'])
    }
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(doc)
  })
})
