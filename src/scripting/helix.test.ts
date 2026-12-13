import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { createProject, type PartRecord, type ProjectDocument } from '../editor/document'
import { EditorSession } from '../editor/session'
import {
  CREATE_SHAPE_VALUES,
  MAX_HELIX_SEGMENTS as DECL_MAX_SEGMENTS,
  MAX_HELIX_STEPS as DECL_MAX_STEPS,
  MIN_HELIX_SEGMENTS as DECL_MIN_SEGMENTS,
  MIN_HELIX_STEPS as DECL_MIN_STEPS,
} from './editBatchDeclarations'
import { validateEditBatch } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'
import {
  MAX_HELIX_SEGMENTS,
  MAX_HELIX_STEPS,
  MIN_HELIX_SEGMENTS,
  MIN_HELIX_STEPS,
  countHelixGeometry,
  normalizeHelixSpec,
} from '../editor/procedural/helix'
import applyEditsSchema from '../../src-tauri/crates/modler-mcp/schema/apply-edits.generated.json'
import sceneToolsSchema from '../../src-tauri/crates/modler-mcp/schema/scene-tools.schema.json'

const batchOf = (commands: unknown[], extra: Record<string, unknown> = {}) => ({
  dslVersion: 1,
  baseRevision: 0,
  commands,
  ...extra,
})

function helixCommand(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'create-shape',
    shape: 'helix',
    position: { x: 0, y: 0, z: 0 },
    radius: 3,
    pitch: 2,
    turns: 2,
    tubeRadius: 0.5,
    steps: 16,
    segments: 6,
    ...overrides,
  }
}

/** Complete torus through the existing create-arc command (no torus command). */
function torusCommand(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'create-arc',
    position: { x: 0, y: 0, z: 0 },
    radius: 3,
    tubeRadius: 0.5,
    spanDegrees: 360,
    arcSegments: 12,
    tubeSegments: 6,
    ...overrides,
  }
}

function partialTorusCommand(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return torusCommand({ spanDegrees: 270, arcSegments: 9, caps: true, ...overrides })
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

describe('create-shape D07 DSL validation', () => {
  it('accepts minimal and fully-optioned helix commands', () => {
    expect(validateEditBatch(batchOf([helixCommand()]))).toEqual([])
    expect(
      validateEditBatch(
        batchOf([
          helixCommand({
            partId: 'coil',
            rotation: { x: 0, y: 0, z: 0, w: 1 },
            scale: { x: 1, y: 1, z: 1 },
            name: 'Coil',
            baseColor: [1, 2, 3, 255],
            parentGroupId: null,
            pitch: -2,
            turns: 1.5,
            steps: 6,
            segments: MIN_HELIX_SEGMENTS,
            smoothShading: true,
          }),
          helixCommand({ steps: MAX_HELIX_STEPS, turns: 15.75, segments: MAX_HELIX_SEGMENTS }),
        ]),
      ),
    ).toEqual([])
  })

  it('declaration caps mirror builder caps', () => {
    expect(DECL_MIN_STEPS).toBe(MIN_HELIX_STEPS)
    expect(DECL_MAX_STEPS).toBe(MAX_HELIX_STEPS)
    expect(DECL_MIN_SEGMENTS).toBe(MIN_HELIX_SEGMENTS)
    expect(DECL_MAX_SEGMENTS).toBe(MAX_HELIX_SEGMENTS)
    expect(CREATE_SHAPE_VALUES).toContain('helix')
  })

  it('rejects missing variant fields and cross-variant fields', () => {
    for (const field of ['radius', 'pitch', 'turns', 'tubeRadius', 'steps', 'segments']) {
      const copy = { ...helixCommand() }
      delete copy[field]
      expect(validateEditBatch(batchOf([copy])), field).toContainEqual(
        expect.objectContaining({ code: 'missing-field', path: `commands[0].${field}` }),
      )
    }
    const cross: Array<[Record<string, unknown>, string]> = [
      [helixCommand({ width: 2 }), 'width'],
      [helixCommand({ depth: 2 }), 'depth'],
      [helixCommand({ height: 2 }), 'height'],
      [helixCommand({ bottomRadius: 1 }), 'bottomRadius'],
      [helixCommand({ topRadius: 1 }), 'topRadius'],
      [helixCommand({ rings: 4 }), 'rings'],
      [helixCommand({ chord: 4 }), 'chord'],
      [helixCommand({ thickness: 1 }), 'thickness'],
      [helixCommand({ camber: 1 }), 'camber'],
      [helixCommand({ span: 6 }), 'span'],
      [helixCommand({ tipScale: 1 }), 'tipScale'],
      [helixCommand({ latitudeExponent: 1 }), 'latitudeExponent'],
      [helixCommand({ longitudeExponent: 1 }), 'longitudeExponent'],
      [helixCommand({ cornerRadii: [0, 0, 0, 0] }), 'cornerRadii'],
      [helixCommand({ cornerSteps: 2 }), 'cornerSteps'],
      [helixCommand({ cornerHeights: [1, 1, 1, 1] }), 'cornerHeights'],
      // Helix-only fields are cross-variant on other shapes too.
      [{ ...helixCommand(), shape: 'airfoil' }, 'pitch'],
      [{ ...helixCommand(), shape: 'dome' }, 'tubeRadius'],
      [{ ...helixCommand(), shape: 'superellipsoid' }, 'turns'],
    ]
    for (const [command, field] of cross) {
      const issues = validateEditBatch(batchOf([command]))
      expect(issues, field).toContainEqual(
        expect.objectContaining({ code: 'unknown-field', path: `commands[0].${field}`, field }),
      )
    }
  })

  it('rejects bad radius/pitch/turns/tubeRadius/steps/segments with structured codes', () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ radius: 0 }, 'invalid-dimensions', 'radius'],
      [{ radius: -3 }, 'invalid-dimensions', 'radius'],
      [{ radius: Number.NaN }, 'invalid-dimensions', 'radius'],
      [{ radius: Number.POSITIVE_INFINITY }, 'invalid-dimensions', 'radius'],
      [{ tubeRadius: 0 }, 'invalid-dimensions', 'tubeRadius'],
      [{ tubeRadius: -0.5 }, 'invalid-dimensions', 'tubeRadius'],
      [{ tubeRadius: Number.NaN }, 'invalid-dimensions', 'tubeRadius'],
      [{ pitch: 0 }, 'invalid-dimensions', 'pitch'],
      [{ pitch: Number.NaN }, 'invalid-dimensions', 'pitch'],
      [{ pitch: Number.POSITIVE_INFINITY }, 'invalid-dimensions', 'pitch'],
      [{ turns: 0 }, 'invalid-dimensions', 'turns'],
      [{ turns: -1 }, 'invalid-dimensions', 'turns'],
      [{ turns: Number.NaN }, 'invalid-dimensions', 'turns'],
      [{ steps: MIN_HELIX_STEPS - 1 }, 'invalid-segments', 'steps'],
      [{ steps: MAX_HELIX_STEPS + 1 }, 'invalid-segments', 'steps'],
      [{ steps: 4.5 }, 'invalid-segments', 'steps'],
      // Fewer than four intervals per turn.
      [{ steps: 3, turns: 1 }, 'invalid-segments', 'steps'],
      [{ steps: 7, turns: 2 }, 'invalid-segments', 'steps'],
      [{ segments: MIN_HELIX_SEGMENTS - 1 }, 'invalid-segments', 'segments'],
      [{ segments: MAX_HELIX_SEGMENTS + 1 }, 'invalid-segments', 'segments'],
      [{ segments: 6.5 }, 'invalid-segments', 'segments'],
      [{ smoothShading: 'yes' }, 'invalid-smooth-shading', 'smoothShading'],
    ]
    for (const [over, code, field] of cases) {
      const issues = validateEditBatch(batchOf([helixCommand(over)]))
      expect(issues, JSON.stringify(over)).toContainEqual(
        expect.objectContaining({
          code,
          path: `commands[0].${field}`,
          commandIndex: 0,
          field,
        }),
      )
    }
    expect(validateEditBatch(batchOf([helixCommand({ shape: 'spiral' })]))).toContainEqual(
      expect.objectContaining({ code: 'invalid-shape', path: 'commands[0].shape' }),
    )
    // Negative pitch is valid (signed) — handedness flips, order does not.
    expect(validateEditBatch(batchOf([helixCommand({ pitch: -2 })]))).toEqual([])
  })

  it('rejects malformed caller partIds with invalid-id', () => {
    for (const partId of ['', 'bad id!', 7]) {
      expect(validateEditBatch(batchOf([helixCommand({ partId })]))).toContainEqual(
        expect.objectContaining({ code: 'invalid-id', path: 'commands[0].partId' }),
      )
    }
  })

  it('generated schemas expose the helix variant and widened steps union', () => {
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
      expect(createShape.properties.shape.enum).toContain('helix')
      expect(createShape.properties.pitch).toBeDefined()
      expect(createShape.properties.turns).toBeDefined()
      expect(createShape.properties.tubeRadius).toBeDefined()
      // Flat-union steps range covers the axial 2..24 and helix 3..63.
      expect(createShape.properties.steps.maximum).toBe(MAX_HELIX_STEPS)
      // D08 widened the flat-union segments range to the annular 1..256.
      expect(createShape.properties.segments).toMatchObject({ minimum: 1, maximum: 256 })
    }
  })
})

describe('create-shape D07 planner', () => {
  it('demo: helical conduit next to a complete create-arc torus, one undo', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const result = api.execute(
      batchOf(
        [
          helixCommand({
            partId: 'conduit',
            position: { x: -6, y: 0, z: 0 },
            pitch: 2,
            turns: 2,
            steps: 16,
            segments: 6,
            smoothShading: true,
          }),
          { ...torusCommand({ partId: 'torus' }), position: { x: 6, y: 0, z: 0 } },
          { ...partialTorusCommand({ partId: 'partial-torus' }), position: { x: 0, y: 0, z: 8 } },
        ],
        { includeCompactResult: true },
      ),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.revision).toBe(1)
    expect(result.affected.partIds).toEqual(['conduit', 'torus', 'partial-torus'])

    const conduit = findPart(session.document, 'conduit')
    const torus = findPart(session.document, 'torus')
    const partial = findPart(session.document, 'partial-torus')
    const counts = countHelixGeometry(
      normalizeHelixSpec({ radius: 3, pitch: 2, turns: 2, tubeRadius: 0.5, steps: 16, segments: 6 }),
    )
    expect(conduit.mesh.vertices).toHaveLength(counts.vertices)
    expect(conduit.mesh.faces).toHaveLength(counts.faces)
    // Current create-arc counts are unchanged: complete torus welds the
    // seam (arcSegments rings, no caps); the partial torus keeps both
    // endpoint rings plus fan-cap centres.
    expect(torus.mesh.vertices).toHaveLength(12 * 6)
    expect(torus.mesh.faces).toHaveLength(12 * 6)
    expect(partial.mesh.vertices).toHaveLength(10 * 6 + 2)
    expect(partial.mesh.faces).toHaveLength(9 * 6 + 2 * 6)
    expect(signedVolume(conduit)).toBeGreaterThan(0)
    expect(signedVolume(torus)).toBeGreaterThan(0)
    expect(signedVolume(partial)).toBeGreaterThan(0)
    // Helix caps are the last two faces (ngons); bands smooth, caps flat.
    const bands = conduit.mesh.faces.slice(0, 2 * 16 * 6)
    const caps = conduit.mesh.faces.slice(2 * 16 * 6)
    expect(caps).toHaveLength(2)
    expect(bands.every((f) => f.smoothShading === true)).toBe(true)
    expect(caps.every((f) => f.smoothShading !== true)).toBe(true)
    console.log(
      `demo D07: conduit=${conduit.mesh.vertices.length}v/${conduit.mesh.faces.length}f torus=${torus.mesh.vertices.length}v/${torus.mesh.faces.length}f partialTorus=${partial.mesh.vertices.length}v/${partial.mesh.faces.length}f conduitVolume=${signedVolume(conduit).toFixed(3)} torusVolume=${signedVolume(torus).toFixed(3)}`,
    )
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.redo()).toBe(true)
    expect(session.document.parts).toHaveLength(3)
  })

  it('negative pitch conduit mirrors heights with positive volume', () => {
    const { session, api } = setup()
    const result = api.execute(batchOf([helixCommand({ partId: 'left', pitch: -2 })]))
    expect(result.ok).toBe(true)
    const left = findPart(session.document, 'left')
    const ys = left.mesh.vertices.map((v) => v.position.y)
    expect(Math.min(...ys)).toBeLessThan(0)
    expect(signedVolume(left)).toBeGreaterThan(0)
  })

  it('deterministic generated id, same-batch targeting, group parent', () => {
    const { session, api } = setup()
    const gen = api.execute(batchOf([helixCommand()], { includeCompactResult: true }))
    expect(gen.ok).toBe(true)
    if (!gen.ok) return
    expect(gen.affected.partIds).toEqual(['part-shape-r0-0'])
    expect(findPart(session.document, 'part-shape-r0-0').name).toBe('Helix')

    const { session: s2, api: a2 } = setup()
    const targeted = a2.execute(
      batchOf([
        { type: 'create-group', groupId: 'rig', name: 'Rig', position: { x: 0, y: 0, z: 0 } },
        helixCommand({ partId: 'coil', parentGroupId: 'rig' }),
        { type: 'transform-part', partId: 'coil', position: { x: 5, y: 0, z: 0 } },
      ]),
    )
    expect(targeted.ok).toBe(true)
    const coil = findPart(s2.document, 'coil')
    expect(coil.parentGroupId).toBe('rig')
    expect(coil.position.x).toBe(5)
  })

  it('rejects duplicate ids, unknown/part parents and stale revision with rollback', () => {
    const { session, api } = setup()
    const before = session.document
    const dup = api.execute(
      batchOf([helixCommand({ partId: 'same' }), helixCommand({ partId: 'same' })]),
    )
    expect(dup.ok).toBe(false)
    if (!dup.ok) {
      expect(dup.issues).toContainEqual(
        expect.objectContaining({ code: 'duplicate-id', commandIndex: 1 }),
      )
    }
    expect(session.document).toBe(before)

    const badParent = api.execute(batchOf([helixCommand({ parentGroupId: 'no-such-group' })]))
    expect(badParent.ok).toBe(false)
    expect(session.document).toBe(before)

    const seed = api.execute(batchOf([helixCommand({ partId: 'seed' })]))
    expect(seed.ok).toBe(true)
    const afterSeed = session.document
    const partParent = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [helixCommand({ parentGroupId: 'seed' })],
    })
    expect(partParent.ok).toBe(false)
    expect(session.document).toBe(afterSeed)

    const stale = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [helixCommand()],
    })
    expect(stale.ok).toBe(false)
    expect(session.document).toBe(afterSeed)
    expect(session.revision).toBe(1)
  })

  it('batch over the shared face budget rejects on steps with rollback', () => {
    const { session, api } = setup()
    const before = session.document
    // Five maximum helices: 5 * (63*32+2) = 10090 faces > 8192 batch cap.
    const commands = Array.from({ length: 5 }, (_, i) =>
      helixCommand({
        partId: `big-${i}`,
        steps: MAX_HELIX_STEPS,
        turns: 15.75,
        segments: MAX_HELIX_SEGMENTS,
      }),
    )
    const result = api.execute(batchOf(commands))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: 'expansion-budget-exceeded', field: 'steps' }),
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

describe('create-shape D07 preview', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const DEMO_BATCH = batchOf([
    helixCommand({
      partId: 'preview-conduit',
      position: { x: -6, y: 0, z: 0 },
      pitch: 2,
      turns: 2,
    }),
    { ...torusCommand({ partId: 'preview-torus' }), position: { x: 6, y: 0, z: 0 } },
  ])

  it('demo: previews helical conduit next to complete torus, digest commits once, tamper rejects', async () => {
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
      `demo D07 preview: digest=${preview.previewDigest} conduit=102v/194f torus=72v/72f (stub renderer)`,
    )
    expect(renderer.partIds.has('preview-conduit')).toBe(true)
    expect(renderer.partIds.has('preview-torus')).toBe(true)
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)

    const tampered = batchOf([
      helixCommand({ partId: 'preview-conduit', pitch: 3 }),
      { ...torusCommand({ partId: 'preview-torus' }), position: { x: 6, y: 0, z: 0 } },
    ])
    const mismatch = api.execute({ ...tampered, previewDigest: preview.previewDigest })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(doc)

    const committed = api.execute({ ...DEMO_BATCH, previewDigest: preview.previewDigest })
    expect(committed).toMatchObject({ ok: true, revision: 1 })
    if (committed.ok) {
      expect(committed.affected.partIds).toEqual(['preview-conduit', 'preview-torus'])
    }
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(doc)
  })
})
