import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  createProject,
  type PartRecord,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import {
  MAX_AIRFOIL_SEGMENTS as DECL_MAX_SEGMENTS,
  MIN_AIRFOIL_SEGMENTS as DECL_MIN_SEGMENTS,
} from './editBatchDeclarations'
import { validateEditBatch } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'
import { countLoftGeometry } from '../editor/primitives'
import {
  MAX_AIRFOIL_SEGMENTS,
  MIN_AIRFOIL_SEGMENTS,
  airfoilStations,
  countAirfoilGeometry,
  normalizeAirfoilSpec,
} from '../editor/procedural/airfoil'

const batchOf = (commands: unknown[], extra: Record<string, unknown> = {}) => ({
  dslVersion: 1,
  baseRevision: 0,
  commands,
  ...extra,
})

function airfoilCommand(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'create-shape',
    shape: 'airfoil',
    position: { x: 0, y: 0, z: 0 },
    chord: 4,
    thickness: 0.5,
    camber: 0.1,
    span: 6,
    tipScale: 0.5,
    segments: 8,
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

function ringAt(part: PartRecord, z: number) {
  return part.mesh.vertices.filter((v) => v.position.z === z).map((v) => v.position)
}

describe('create-shape D06 DSL validation', () => {
  it('accepts minimal and fully-optioned airfoil commands', () => {
    expect(validateEditBatch(batchOf([airfoilCommand()]))).toEqual([])
    expect(
      validateEditBatch(
        batchOf([
          airfoilCommand({
            partId: 'wing',
            rotation: { x: 0, y: 0, z: 0, w: 1 },
            scale: { x: 1, y: 1, z: 1 },
            name: 'Wing',
            baseColor: [1, 2, 3, 255],
            parentGroupId: null,
            camber: -0.2,
            tipScale: 2,
            segments: MIN_AIRFOIL_SEGMENTS,
            smoothShading: true,
          }),
          airfoilCommand({ segments: MAX_AIRFOIL_SEGMENTS, camber: 0 }),
        ]),
      ),
    ).toEqual([])
  })

  it('declaration caps mirror builder caps', () => {
    expect(DECL_MIN_SEGMENTS).toBe(MIN_AIRFOIL_SEGMENTS)
    expect(DECL_MAX_SEGMENTS).toBe(MAX_AIRFOIL_SEGMENTS)
  })

  it('rejects missing variant fields and cross-variant fields', () => {
    for (const field of ['chord', 'thickness', 'camber', 'span', 'tipScale', 'segments']) {
      const copy = { ...airfoilCommand() }
      delete copy[field]
      expect(validateEditBatch(batchOf([copy])), field).toContainEqual(
        expect.objectContaining({ code: 'missing-field', path: `commands[0].${field}` }),
      )
    }
    const cross: Array<[Record<string, unknown>, string]> = [
      [airfoilCommand({ width: 2 }), 'width'],
      [airfoilCommand({ depth: 2 }), 'depth'],
      [airfoilCommand({ height: 2 }), 'height'],
      [airfoilCommand({ radius: 1 }), 'radius'],
      [airfoilCommand({ bottomRadius: 1 }), 'bottomRadius'],
      [airfoilCommand({ topRadius: 1 }), 'topRadius'],
      [airfoilCommand({ steps: 4 }), 'steps'],
      [airfoilCommand({ rings: 4 }), 'rings'],
      [airfoilCommand({ cornerRadii: [0, 0, 0, 0] }), 'cornerRadii'],
      [airfoilCommand({ cornerSteps: 2 }), 'cornerSteps'],
      [airfoilCommand({ cornerHeights: [1, 1, 1, 1] }), 'cornerHeights'],
      [{ ...airfoilCommand({ shape: 'dome' }), chord: 4 }, 'chord'],
    ]
    for (const [command, field] of cross) {
      const issues = validateEditBatch(batchOf([command]))
      // dome+chord case: shape stays dome so chord is cross-variant too.
      expect(issues, field).toContainEqual(
        expect.objectContaining({ code: 'unknown-field', path: `commands[0].${field}`, field }),
      )
    }
  })

  it('rejects bad dimensions, zero tipScale and segment counts with structured codes', () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ chord: 0 }, 'invalid-dimensions', 'chord'],
      [{ chord: -4 }, 'invalid-dimensions', 'chord'],
      [{ chord: Number.NaN }, 'invalid-dimensions', 'chord'],
      [{ thickness: 0 }, 'invalid-dimensions', 'thickness'],
      [{ thickness: -0.5 }, 'invalid-dimensions', 'thickness'],
      [{ thickness: Number.POSITIVE_INFINITY }, 'invalid-dimensions', 'thickness'],
      [{ camber: Number.NaN }, 'invalid-dimensions', 'camber'],
      [{ camber: Number.NEGATIVE_INFINITY }, 'invalid-dimensions', 'camber'],
      [{ span: 0 }, 'invalid-dimensions', 'span'],
      [{ span: Number.NaN }, 'invalid-dimensions', 'span'],
      [{ tipScale: 0 }, 'invalid-dimensions', 'tipScale'],
      [{ tipScale: -1 }, 'invalid-dimensions', 'tipScale'],
      [{ tipScale: Number.NaN }, 'invalid-dimensions', 'tipScale'],
      [{ tipScale: Number.POSITIVE_INFINITY }, 'invalid-dimensions', 'tipScale'],
      [{ segments: MIN_AIRFOIL_SEGMENTS - 1 }, 'invalid-segments', 'segments'],
      [{ segments: MAX_AIRFOIL_SEGMENTS + 1 }, 'invalid-segments', 'segments'],
      [{ segments: 4.5 }, 'invalid-segments', 'segments'],
      [{ smoothShading: 'yes' }, 'invalid-smooth-shading', 'smoothShading'],
    ]
    for (const [over, code, field] of cases) {
      const issues = validateEditBatch(batchOf([airfoilCommand(over)]))
      expect(issues, JSON.stringify(over)).toContainEqual(
        expect.objectContaining({
          code,
          path: `commands[0].${field}`,
          commandIndex: 0,
          field,
        }),
      )
    }
    expect(validateEditBatch(batchOf([airfoilCommand({ shape: 'hyperboloid' })]))).toContainEqual(
      expect.objectContaining({ code: 'invalid-shape', path: 'commands[0].shape' }),
    )
    // Negative camber is valid (signed), zero camber is valid (symmetric).
    expect(validateEditBatch(batchOf([airfoilCommand({ camber: -0.4 })]))).toEqual([])
    expect(validateEditBatch(batchOf([airfoilCommand({ camber: 0 })]))).toEqual([])
  })

  it('rejects malformed caller partIds with invalid-id', () => {
    for (const partId of ['', 'bad id!', 7]) {
      expect(validateEditBatch(batchOf([airfoilCommand({ partId })]))).toContainEqual(
        expect.objectContaining({ code: 'invalid-id', path: 'commands[0].partId' }),
      )
    }
  })
})

describe('create-shape D06 planner', () => {
  it('demo: symmetric vs cambered sections side render batch, tapered end inspected, one undo', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const result = api.execute(
      batchOf(
        [
          airfoilCommand({
            partId: 'wing-symmetric',
            position: { x: -3, y: 0, z: 0 },
            camber: 0,
            tipScale: 0.5,
            smoothShading: true,
          }),
          airfoilCommand({
            partId: 'wing-cambered',
            position: { x: 3, y: 0, z: 0 },
            camber: 0.25,
            tipScale: 0.5,
          }),
        ],
        { includeCompactResult: true },
      ),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.revision).toBe(1)
    expect(result.affected.partIds).toEqual(['wing-symmetric', 'wing-cambered'])

    const symmetric = findPart(session.document, 'wing-symmetric')
    const cambered = findPart(session.document, 'wing-cambered')
    for (const part of [symmetric, cambered]) {
      // Centred span: exactly two rings at local z = ±span/2, loop = 2*segments.
      expect(ringAt(part, -3)).toHaveLength(16)
      expect(ringAt(part, 3)).toHaveLength(16)
      // Root chord spans x in [0, chord]; tip chord shrinks about midpoint x=2.
      const rootXs = ringAt(part, -3).map((p) => p.x)
      const tipXs = ringAt(part, 3).map((p) => p.x)
      expect(Math.min(...rootXs)).toBe(0)
      expect(Math.max(...rootXs)).toBe(4)
      expect(Math.min(...tipXs)).toBeCloseTo(1, 12)
      expect(Math.max(...tipXs)).toBeCloseTo(3, 12)
      // Thickness at centre: root = thickness, tip = tipScale * thickness.
      const rootMid = ringAt(part, -3).filter((p) => p.x === 2).map((p) => p.y)
      const tipMid = ringAt(part, 3).filter((p) => p.x === 2).map((p) => p.y)
      expect(Math.max(...rootMid) - Math.min(...rootMid)).toBeCloseTo(0.5, 12)
      expect(Math.max(...tipMid) - Math.min(...tipMid)).toBeCloseTo(0.25, 12)
      // No unreferenced vertices; caps are single ngons at both ends.
      const used = new Set(part.mesh.faces.flatMap((f) => f.vertexIds))
      expect(used.size).toBe(part.mesh.vertices.length)
      const capFaces = part.mesh.faces.filter((f) => f.vertexIds.length === 16)
      expect(capFaces).toHaveLength(2)
    }
    // Side (XY) section comparison: symmetric centre mean 0, cambered +0.25 at root.
    const rootMidOf = (part: PartRecord) =>
      ringAt(part, -3).filter((p) => p.x === 2).map((p) => p.y)
    const symYs = rootMidOf(symmetric)
    const camYs = rootMidOf(cambered)
    expect((Math.max(...symYs) + Math.min(...symYs)) / 2).toBeCloseTo(0, 12)
    expect((Math.max(...camYs) + Math.min(...camYs)) / 2).toBeCloseTo(0.25, 12)
    const tipYs = ringAt(cambered, 3).filter((p) => p.x === 2).map((p) => p.y)
    expect((Math.max(...tipYs) + Math.min(...tipYs)) / 2).toBeCloseTo(0.125, 12)
    // Smooth flags: symmetric bands smooth, caps flat.
    const byId = new Map(symmetric.mesh.vertices.map((v) => [v.id, v.position]))
    for (const face of symmetric.mesh.faces) {
      const isCap = new Set(face.vertexIds.map((id) => byId.get(id)!.z)).size === 1
      expect(face.smoothShading === true).toBe(!isCap)
    }
    expect(cambered.mesh.faces.every((f) => f.smoothShading !== true)).toBe(true)
    console.log(
      `demo D06 sections: symmetric=${symmetric.mesh.vertices.length}v/${symmetric.mesh.faces.length}f cambered=${cambered.mesh.vertices.length}v/${cambered.mesh.faces.length}f rootChord=4 tipChord=2`,
    )
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.redo()).toBe(true)
    expect(session.document.parts).toHaveLength(2)
  })

  it('legacy loft parity: same stations through loft-profile give identical counts', () => {
    const spec = normalizeAirfoilSpec({
      chord: 4,
      thickness: 0.5,
      camber: 0.1,
      span: 6,
      tipScale: 0.5,
      segments: 8,
    })
    const stations = airfoilStations(spec)
    const loftCounts = countLoftGeometry({ stations, caps: true })
    expect(countAirfoilGeometry(spec)).toMatchObject({
      vertices: loftCounts.vertices,
      faces: loftCounts.faces,
    })
    const { session, api } = setup()
    const result = api.execute(
      batchOf([
        {
          type: 'loft-profile',
          partId: 'legacy-wing',
          position: { x: 0, y: 0, z: 0 },
          stations,
        },
        airfoilCommand({ partId: 'created-wing' }),
      ]),
    )
    expect(result.ok).toBe(true)
    const legacy = findPart(session.document, 'legacy-wing')
    const created = findPart(session.document, 'created-wing')
    expect(legacy.mesh.vertices).toHaveLength(created.mesh.vertices.length)
    expect(legacy.mesh.faces).toHaveLength(created.mesh.faces.length)
  })

  it('deterministic generated id, same-batch targeting, group parent', () => {
    const { session, api } = setup()
    const gen = api.execute(batchOf([airfoilCommand()], { includeCompactResult: true }))
    expect(gen.ok).toBe(true)
    if (!gen.ok) return
    expect(gen.affected.partIds).toEqual(['part-shape-r0-0'])
    expect(findPart(session.document, 'part-shape-r0-0').name).toBe('Airfoil')

    const { session: s2, api: a2 } = setup()
    const targeted = a2.execute(
      batchOf([
        { type: 'create-group', groupId: 'rig', name: 'Rig', position: { x: 0, y: 0, z: 0 } },
        airfoilCommand({ partId: 'wing', parentGroupId: 'rig' }),
        {
          type: 'transform-part',
          partId: 'wing',
          position: { x: 5, y: 0, z: 0 },
        },
      ]),
    )
    expect(targeted.ok).toBe(true)
    if (!targeted.ok) return
    const wing = findPart(s2.document, 'wing')
    expect(wing.parentGroupId).toBe('rig')
    expect(wing.position.x).toBe(5)
  })

  it('rejects duplicate ids, unknown/part parents and stale revision with rollback', () => {
    const { session, api } = setup()
    const before = session.document
    const dup = api.execute(
      batchOf([airfoilCommand({ partId: 'same' }), airfoilCommand({ partId: 'same' })]),
    )
    expect(dup.ok).toBe(false)
    if (!dup.ok) {
      expect(dup.issues).toContainEqual(
        expect.objectContaining({ code: 'duplicate-id', commandIndex: 1 }),
      )
    }
    expect(session.document).toBe(before)

    const badParent = api.execute(batchOf([airfoilCommand({ parentGroupId: 'no-such-group' })]))
    expect(badParent.ok).toBe(false)
    expect(session.document).toBe(before)

    const seed = api.execute(batchOf([airfoilCommand({ partId: 'seed' })]))
    expect(seed.ok).toBe(true)
    const afterSeed = session.document
    const partParent = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [airfoilCommand({ parentGroupId: 'seed' })],
    })
    expect(partParent.ok).toBe(false)
    expect(session.document).toBe(afterSeed)

    const stale = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [airfoilCommand()],
    })
    expect(stale.ok).toBe(false)
    expect(session.document).toBe(afterSeed)
    expect(session.revision).toBe(1)
  })

  it('huge chord rejects through the generated-mesh gate with rollback', () => {
    const { session, api } = setup()
    const before = session.document
    const result = api.execute(batchOf([airfoilCommand({ chord: 3_000_000 })]))
    expect(result.ok).toBe(false)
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

describe('create-shape D06 preview', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const WING_BATCH = batchOf([
    airfoilCommand({ partId: 'preview-symmetric', camber: 0 }),
    airfoilCommand({
      partId: 'preview-cambered',
      position: { x: 8, y: 0, z: 0 },
      camber: 0.25,
    }),
  ])

  it('demo: previews symmetric+cambered wings, digest commits once, tampered digest rejects', async () => {
    const { doc, session, renderer, api } = previewSetup()
    const preview = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      previewBatch: WING_BATCH,
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    console.log(`demo D06 preview: digest=${preview.previewDigest}`)
    expect(renderer.partIds.has('preview-symmetric')).toBe(true)
    expect(renderer.partIds.has('preview-cambered')).toBe(true)
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)

    const tampered = batchOf([airfoilCommand({ partId: 'preview-symmetric', camber: 0.9 })])
    const mismatch = api.execute({ ...tampered, previewDigest: preview.previewDigest })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(doc)

    const committed = api.execute({ ...WING_BATCH, previewDigest: preview.previewDigest })
    expect(committed).toMatchObject({ ok: true, revision: 1 })
    if (committed.ok) {
      expect(committed.affected.partIds).toEqual(['preview-symmetric', 'preview-cambered'])
    }
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(doc)
  })
})
