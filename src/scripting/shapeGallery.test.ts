import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { createProject, validateProjectDocument, type PartRecord, type ProjectDocument } from '../editor/document'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi } from './liveEditorApi'
import { validateEditBatch } from './editDsl'
import { CREATE_SHAPE_VALUES } from './editBatchDeclarations'
import modelingExamples from '../../src-tauri/crates/modler-mcp/fixtures/modeling-examples.json'
import publishedCatalog from '../../src-tauri/crates/modler-mcp/schema/scene-tools.schema.json'

// D09 gallery: every create-shape variant plus the existing create-arc torus,
// published as named offline modeling examples. No new MCP tool, no new DSL
// command: the gallery is data (fixtures) over the existing commands.

type ExampleEntry = {
  name: string
  title: string
  description: string
  commands: Array<Record<string, any>>
}

const registry = modelingExamples as unknown as { examples: ExampleEntry[] }

const GALLERY_NAMES = [
  'gallery-superellipsoid',
  'gallery-capsule',
  'gallery-dome',
  'gallery-ogive',
  'gallery-frustum',
  'gallery-rounded-box',
  'gallery-corner-wedge',
  'gallery-airfoil',
  'gallery-helix',
  'gallery-annular-sector',
  'gallery-torus',
] as const

const EXPECTED_SHAPES = [
  'superellipsoid',
  'capsule',
  'dome',
  'ogive',
  'frustum',
  'rounded-box',
  'corner-wedge',
  'airfoil',
  'helix',
  'annular-sector',
]

const DEFAULT_NAMES: Record<string, string> = {
  superellipsoid: 'Superellipsoid',
  capsule: 'Capsule',
  dome: 'Dome',
  ogive: 'Ogive',
  frustum: 'Frustum',
  'rounded-box': 'Rounded Box',
  'corner-wedge': 'Corner Wedge',
  airfoil: 'Airfoil',
  helix: 'Helix',
  'annular-sector': 'Annular Sector',
}

function galleryExamples(): ExampleEntry[] {
  return GALLERY_NAMES.map((name) => {
    const entry = registry.examples.find((candidate) => candidate.name === name)
    if (entry === undefined) throw new Error(`${name} example missing from registry`)
    return entry
  })
}

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T

function setup(document: ProjectDocument = createProject()) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({ session })
  return { session, api, start: session.document }
}

function partOf(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) throw new Error(`missing part ${partId}`)
  return part
}

function signedVolume(part: PartRecord): number {
  const byId = new Map(part.mesh.vertices.map((v) => [v.id, v.position]))
  let volume = 0
  for (const face of part.mesh.faces) {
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

function batchOf(commands: unknown[], extra: Record<string, unknown> = {}) {
  return { dslVersion: 1, baseRevision: 0, commands, ...extra }
}

function combinedBatch(extra: Record<string, unknown> = {}) {
  return batchOf(galleryExamples().flatMap((entry) => clone(entry.commands)), extra)
}

// Minimal stub renderer (pattern from bendComposition.test.ts): records the
// part ids it drew so preview tests can prove the gallery was rendered.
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

function stubCanvas(): void {
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
      return {}
    },
  })
}

describe('native primitive gallery (D09)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('offline discovery: one named example per variant plus the create-arc torus, each a valid bounded batch', () => {
    const examples = galleryExamples()
    expect(examples).toHaveLength(11)
    // The published create-shape discriminator set is exactly the gallery set.
    expect([...CREATE_SHAPE_VALUES].sort()).toEqual([...EXPECTED_SHAPES].sort())
    const shapes = examples
      .filter((entry) => entry.commands[0].type === 'create-shape')
      .map((entry) => entry.commands[0].shape)
    expect(shapes).toEqual(EXPECTED_SHAPES)

    const partIds = new Set<string>()
    for (const entry of examples) {
      expect(entry.title.trim(), entry.name).not.toBe('')
      expect(entry.description, entry.name).toContain('previewBatch')
      expect(entry.commands, entry.name).toHaveLength(1)
      const command = entry.commands[0]
      // Stable caller partId on every gallery command (the chaining contract).
      expect(typeof command.partId, entry.name).toBe('string')
      expect(partIds.has(command.partId), entry.name).toBe(false)
      partIds.add(command.partId)
      // Omitted defaults stay omitted in the fixtures themselves.
      expect(command).not.toHaveProperty('name')
      expect(command).not.toHaveProperty('rotation')
      expect(command).not.toHaveProperty('scale')
      expect(command).not.toHaveProperty('baseColor')
      // The whole fetched page stays under the 16 KiB named-example bound.
      const page = { name: entry.name, title: entry.title, description: entry.description, batch: batchOf(entry.commands) }
      expect(JSON.stringify(page).length, entry.name).toBeLessThanOrEqual(16 * 1024)
      expect(validateEditBatch(batchOf(entry.commands)), entry.name).toEqual([])
    }

    const torus = examples.find((entry) => entry.name === 'gallery-torus')!
    expect(torus.commands[0].type).toBe('create-arc')
    expect(torus.commands[0].spanDegrees).toBe(360)

    // No new MCP tool: the published catalog still lists only the known tools.
    const toolNames = (publishedCatalog as unknown as { tools: Array<{ name: string }> }).tools.map(
      (tool) => tool.name,
    )
    expect(toolNames).not.toContain('get_shape_gallery')
    expect(toolNames.every((name) => !name.includes('gallery'))).toBe(true)
    expect(toolNames).toContain('get_modeling_reference')
    console.log(`demo D09 discovery: ${examples.map((e) => e.name).join(',')}`)
  })

  it('generated schema: createShape enum matches the gallery variants and old catalog branches survive', () => {
    const catalog = publishedCatalog as unknown as {
      tools: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }>
      $defs?: Record<string, any>
    }
    // Manual catalog branches preserved: render_scene still carries previewBatch.
    const render = catalog.tools.find((tool) => tool.name === 'render_scene')
    expect(render).toBeDefined()
    const renderText = JSON.stringify(render)
    expect(renderText).toContain('previewBatch')
    expect(renderText).toContain('previewDigest')
    // The create-shape variant list is published nested in the schema enum.
    const applyTool = catalog.tools.find((tool) => tool.name === 'apply_edits') as any
    const defs = applyTool?.inputSchema?.$defs ?? (catalog as any).$defs ?? {}
    const createShape = defs.createShape as { properties?: { shape?: { enum?: string[] } } } | undefined
    expect([...(createShape?.properties?.shape?.enum ?? [])].sort()).toEqual(
      [...EXPECTED_SHAPES].sort(),
    )
  })

  it('valid generation: each fixture applies on a fresh session with default names, finite outward geometry', () => {
    for (const entry of galleryExamples()) {
      const { session, api } = setup()
      const result = api.execute(batchOf(clone(entry.commands)))
      expect(result.ok, entry.name).toBe(true)
      if (!result.ok) continue
      const command = entry.commands[0]
      expect(result.affected.partIds).toEqual([command.partId])
      const part = partOf(session.document, command.partId)
      if (command.type === 'create-shape') {
        expect(part.name, entry.name).toBe(DEFAULT_NAMES[command.shape])
      } else {
        expect(part.name).toBe('Arc')
      }
      expect(part.mesh.vertices.length, entry.name).toBeGreaterThan(0)
      expect(part.mesh.faces.length, entry.name).toBeGreaterThan(0)
      expect(signedVolume(part), entry.name).toBeGreaterThan(0)
      expect(validateProjectDocument(session.document), entry.name).toEqual([])
      expect(session.undo()).toBe(true)
      expect(session.document.parts).toHaveLength(0)
    }
  })

  it('demo: combined gallery previews, commits by digest, inspects named parts, undoes in one step', async () => {
    stubCanvas()
    const { session, start } = setup()
    const renderer = new StubRenderer()
    const api = createLiveEditorApi({
      session,
      renderOptions: { rendererFactory: () => renderer as unknown as THREE.WebGLRenderer },
    })
    const batch = combinedBatch()
    expect(validateEditBatch(batch)).toEqual([])
    expect(JSON.stringify(batch).length).toBeLessThanOrEqual(16 * 1024)

    const preview = await api.renderScene({ baseRevision: 0, width: 64, height: 64, previewBatch: batch })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    for (const name of GALLERY_NAMES) expect(renderer.partIds.has(name), name).toBe(true)
    // Preview touched nothing.
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    // A changed batch under the old digest rejects and commits nothing.
    const tampered = combinedBatch()
    ;(tampered.commands[0] as any).width = 99
    const mismatch = api.execute({ ...tampered, previewDigest: preview.previewDigest })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(start)

    const committed = api.execute({ ...batch, previewDigest: preview.previewDigest })
    expect(committed.ok).toBe(true)
    if (!committed.ok) return
    expect(committed.affected.partIds).toEqual([...GALLERY_NAMES])
    expect(session.document.parts).toHaveLength(11)

    const counts: Record<string, string> = {}
    for (const name of GALLERY_NAMES) {
      const part = partOf(session.document, name)
      counts[name] = `${part.mesh.vertices.length}v/${part.mesh.faces.length}f`
      expect(part.mesh.vertices.length, name).toBeGreaterThan(0)
      expect(part.mesh.faces.length, name).toBeGreaterThan(0)
      expect(signedVolume(part), name).toBeGreaterThan(0)
    }
    // Exact builder counts for the published gallery parameters.
    expect(counts['gallery-superellipsoid']).toBe('26v/32f')
    expect(counts['gallery-capsule']).toBe('50v/54f')
    expect(counts['gallery-dome']).toBe('26v/30f')
    expect(counts['gallery-ogive']).toBe('26v/30f')
    expect(counts['gallery-frustum']).toBe('12v/15f')
    expect(counts['gallery-rounded-box']).toBe('26v/15f')
    expect(counts['gallery-corner-wedge']).toBe('8v/7f')
    expect(counts['gallery-airfoil']).toBe('32v/18f')
    expect(counts['gallery-helix']).toBe('102v/194f')
    expect(counts['gallery-annular-sector']).toBe('20v/18f')
    expect(counts['gallery-torus']).toBe('72v/72f')
    expect(validateProjectDocument(session.document)).toEqual([])
    const digest = preview.previewDigest ?? ''
    console.log(
      `demo D09 gallery: ${Object.entries(counts).map(([k, v]) => `${k.replace('gallery-', '')}=${v}`).join(' ')} digest=${digest.slice(0, 12)}`,
    )

    // One undo removes the whole gallery; redo restores it.
    expect(session.undo()).toBe(true)
    expect(session.document.parts).toHaveLength(0)
    expect(session.canUndo).toBe(false)
    expect(session.redo()).toBe(true)
    expect(session.document.parts).toHaveLength(11)
  })

  it('partId chaining: a later command targets a gallery part by its stable id in the same batch', () => {
    const { session, api } = setup()
    const commands = combinedBatch().commands as Array<Record<string, any>>
    commands.push({ type: 'transform-part', partId: 'gallery-dome', position: { x: 99, y: 1, z: 0 } })
    const result = api.execute(batchOf(commands))
    expect(result.ok).toBe(true)
    const dome = partOf(session.document, 'gallery-dome')
    expect(dome.position).toEqual({ x: 99, y: 1, z: 0 })

    // Chaining to an unknown id rejects the whole batch atomically.
    const bad = setup()
    const badCommands = combinedBatch().commands as Array<Record<string, any>>
    badCommands.push({ type: 'transform-part', partId: 'gallery-nope', position: { x: 0, y: 0, z: 0 } })
    const rejected = bad.api.execute(batchOf(badCommands))
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.issues).toContainEqual(
        expect.objectContaining({ code: 'unknown-part' }),
      )
    }
    expect(bad.session.document).toBe(bad.start)
    expect(bad.session.revision).toBe(0)
    expect(bad.session.canUndo).toBe(false)
  })

  it('omitted defaults: superellipsoid without exponents is the ellipsoid; generated ids when partId omitted', () => {
    const { session, api } = setup()
    const command = clone(galleryExamples()[0].commands[0])
    delete command.partId
    delete command.latitudeExponent
    delete command.longitudeExponent
    const result = api.execute(batchOf([command]))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.affected.partIds).toEqual(['part-shape-r0-0'])
    const part = partOf(session.document, 'part-shape-r0-0')
    expect(part.name).toBe('Superellipsoid')
    expect(part.rotation).toEqual({ x: 0, y: 0, z: 0, w: 1 })
    expect(part.scale).toEqual({ x: 1, y: 1, z: 1 })
    // Ellipsoid reaches the authored half-extents (width 4, height 2, depth 6).
    const xs = part.mesh.vertices.map((v) => v.position.x)
    const ys = part.mesh.vertices.map((v) => v.position.y)
    const zs = part.mesh.vertices.map((v) => v.position.z)
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(4, 9)
    expect(Math.max(...ys) - Math.min(...ys)).toBeCloseTo(2, 9)
    expect(Math.max(...zs) - Math.min(...zs)).toBeCloseTo(6, 9)
  })

  it('malformed fixtures: structured rejection at the failing field, nothing published', () => {
    const helix = galleryExamples().find((entry) => entry.name === 'gallery-helix')!.commands[0]

    const cases: Array<{ label: string; mutate: (c: Record<string, any>) => void; code: string; path: string }> = [
      {
        label: 'unknown shape discriminator',
        mutate: (c) => { c.shape = 'hyperboloid' },
        code: 'invalid-shape',
        path: 'commands[0].shape',
      },
      {
        label: 'cross-variant field',
        mutate: (c) => { c.width = 4 },
        code: 'unknown-field',
        path: 'commands[0].width',
      },
      {
        label: 'missing required pitch',
        mutate: (c) => { delete c.pitch },
        code: 'missing-field',
        path: 'commands[0].pitch',
      },
      {
        label: 'zero pitch',
        mutate: (c) => { c.pitch = 0 },
        code: 'invalid-dimensions',
        path: 'commands[0].pitch',
      },
      {
        label: 'segments over the variant cap',
        mutate: (c) => { c.segments = 99 },
        code: 'invalid-segments',
        path: 'commands[0].segments',
      },
      {
        label: 'missing position',
        mutate: (c) => { delete c.position },
        code: 'missing-field',
        path: 'commands[0].position',
      },
    ]
    for (const testCase of cases) {
      const command = clone(helix)
      testCase.mutate(command)
      const issues = validateEditBatch(batchOf([command]))
      expect(issues, testCase.label).toContainEqual(
        expect.objectContaining({ code: testCase.code, path: testCase.path }),
      )
    }

    // Planner-level rejection is atomic: stale revision and a malformed
    // trailing command both publish nothing.
    const { session, api, start } = setup()
    const malformed = clone(helix)
    malformed.pitch = 0
    const rejected = api.execute(batchOf([clone(helix), malformed]))
    expect(rejected.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    const stale = api.execute({ ...batchOf([clone(helix)]), baseRevision: 99 })
    expect(stale).toMatchObject({ ok: false, code: 'stale-revision' })
    expect(session.document).toBe(start)
  })

  it('budget guidance: an over-budget gallery batch rejects on the resolution field with rollback', () => {
    const { session, api, start } = setup()
    // Nine maximum annular sectors exceed the 8,192-face batch cap
    // (9 x 1,024 faces); the rejection names commands[8].segments.
    const commands = Array.from({ length: 9 }, (_, i) => ({
      type: 'create-shape',
      shape: 'annular-sector',
      partId: `gallery-budget-${i}`,
      position: { x: i * 10, y: 0, z: 0 },
      innerRadius: 1,
      outerRadius: 3,
      height: 2,
      spanDegrees: 360,
      segments: 256,
    }))
    const result = api.execute(batchOf(commands))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: 'expansion-budget-exceeded', path: 'commands[8].segments' }),
      )
    }
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})
