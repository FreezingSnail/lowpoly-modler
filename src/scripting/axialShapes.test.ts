import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  createProject,
  type PartRecord,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import {
  MAX_AXIAL_SEGMENTS as DECL_MAX_SEGMENTS,
  MAX_AXIAL_STEPS as DECL_MAX_STEPS,
  MIN_AXIAL_SEGMENTS as DECL_MIN_SEGMENTS,
  MIN_AXIAL_STEPS as DECL_MIN_STEPS,
} from './editBatchDeclarations'
import { validateEditBatch } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'
import { countLatheGeometry } from '../editor/primitives'
import {
  MAX_AXIAL_SEGMENTS,
  MAX_AXIAL_STEPS,
  MIN_AXIAL_SEGMENTS,
  MIN_AXIAL_STEPS,
  axialShapeProfile,
  countAxialShapeGeometry,
  normalizeCapsuleSpec,
  normalizeDomeSpec,
  normalizeFrustumSpec,
  normalizeOgiveSpec,
} from '../editor/procedural/axialShapes'

const batchOf = (commands: unknown[], extra: Record<string, unknown> = {}) => ({
  dslVersion: 1,
  baseRevision: 0,
  commands,
  ...extra,
})

function capsuleCommand(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'create-shape',
    shape: 'capsule',
    position: { x: 0, y: 0, z: 0 },
    bottomRadius: 1,
    topRadius: 2,
    height: 8,
    segments: 6,
    steps: 4,
    ...overrides,
  }
}

function domeCommand(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'create-shape',
    shape: 'dome',
    position: { x: 0, y: 0, z: 0 },
    radius: 3,
    height: 2,
    segments: 6,
    steps: 4,
    ...overrides,
  }
}

function ogiveCommand(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'create-shape',
    shape: 'ogive',
    position: { x: 0, y: 0, z: 0 },
    radius: 2,
    height: 5,
    segments: 6,
    steps: 4,
    ...overrides,
  }
}

function frustumCommand(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'create-shape',
    shape: 'frustum',
    position: { x: 0, y: 0, z: 0 },
    bottomRadius: 1,
    topRadius: 2.5,
    height: 3,
    segments: 5,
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

function extremes(part: PartRecord) {
  const ys = part.mesh.vertices.map((v) => v.position.y)
  const min = Math.min(...ys)
  const max = Math.max(...ys)
  return {
    height: max - min,
    atMin: part.mesh.vertices.filter((v) => v.position.y === min).length,
    atMax: part.mesh.vertices.filter((v) => v.position.y === max).length,
  }
}

describe('create-shape D04 DSL validation', () => {
  it('accepts minimal capsule, dome, ogive and frustum commands', () => {
    expect(validateEditBatch(batchOf([capsuleCommand()]))).toEqual([])
    expect(validateEditBatch(batchOf([domeCommand()]))).toEqual([])
    expect(validateEditBatch(batchOf([ogiveCommand()]))).toEqual([])
    expect(validateEditBatch(batchOf([frustumCommand()]))).toEqual([])
    expect(
      validateEditBatch(
        batchOf([
          capsuleCommand({
            partId: 'cap',
            rotation: { x: 0, y: 0, z: 0, w: 1 },
            scale: { x: 1, y: 1, z: 1 },
            name: 'Cap',
            baseColor: [1, 2, 3, 255],
            parentGroupId: null,
            segments: MIN_AXIAL_SEGMENTS,
            steps: MIN_AXIAL_STEPS,
            smoothShading: true,
          }),
          domeCommand({ segments: MAX_AXIAL_SEGMENTS, steps: MAX_AXIAL_STEPS }),
        ]),
      ),
    ).toEqual([])
  })

  it('declaration caps mirror builder caps', () => {
    expect(DECL_MIN_SEGMENTS).toBe(MIN_AXIAL_SEGMENTS)
    expect(DECL_MAX_SEGMENTS).toBe(MAX_AXIAL_SEGMENTS)
    expect(DECL_MIN_STEPS).toBe(MIN_AXIAL_STEPS)
    expect(DECL_MAX_STEPS).toBe(MAX_AXIAL_STEPS)
  })

  it('rejects missing variant fields and cross-variant fields', () => {
    const missing: Array<[Record<string, unknown>, string]> = [
      [capsuleCommand(), 'bottomRadius'],
      [capsuleCommand(), 'topRadius'],
      [capsuleCommand(), 'height'],
      [capsuleCommand(), 'segments'],
      [capsuleCommand(), 'steps'],
      [domeCommand(), 'radius'],
      [ogiveCommand(), 'height'],
      [frustumCommand(), 'bottomRadius'],
      [frustumCommand(), 'topRadius'],
      [frustumCommand(), 'segments'],
    ]
    for (const [command, field] of missing) {
      const copy = { ...command }
      delete copy[field]
      expect(validateEditBatch(batchOf([copy])), field).toContainEqual(
        expect.objectContaining({ code: 'missing-field', path: `commands[0].${field}` }),
      )
    }
    const cross: Array<[Record<string, unknown>, string]> = [
      [domeCommand({ width: 2 }), 'width'],
      [domeCommand({ depth: 2 }), 'depth'],
      [capsuleCommand({ radius: 1 }), 'radius'],
      [domeCommand({ bottomRadius: 1 }), 'bottomRadius'],
      [frustumCommand({ steps: 4 }), 'steps'],
      [frustumCommand({ radius: 1 }), 'radius'],
      [capsuleCommand({ rings: 4 }), 'rings'],
      [ogiveCommand({ cornerRadii: [0, 0, 0, 0] }), 'cornerRadii'],
      [domeCommand({ latitudeExponent: 1 }), 'latitudeExponent'],
    ]
    for (const [command, field] of cross) {
      expect(validateEditBatch(batchOf([command])), field).toContainEqual(
        expect.objectContaining({ code: 'unknown-field', path: `commands[0].${field}`, field }),
      )
    }
  })

  it('rejects bad radii, residual capsule body, steps and segments with structured codes', () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ radius: 0 }, 'invalid-dimensions', 'radius'],
      [{ radius: -2 }, 'invalid-dimensions', 'radius'],
      [{ height: Number.NaN }, 'invalid-dimensions', 'height'],
      [{ segments: MIN_AXIAL_SEGMENTS - 1 }, 'invalid-segments', 'segments'],
      [{ segments: MAX_AXIAL_SEGMENTS + 1 }, 'invalid-segments', 'segments'],
      [{ steps: MIN_AXIAL_STEPS - 1 }, 'invalid-segments', 'steps'],
      [{ steps: MAX_AXIAL_STEPS + 1 }, 'invalid-segments', 'steps'],
      [{ steps: 2.5 }, 'invalid-segments', 'steps'],
      [{ smoothShading: 'yes' }, 'invalid-smooth-shading', 'smoothShading'],
    ]
    for (const [over, code, field] of cases) {
      const issues = validateEditBatch(batchOf([domeCommand(over)]))
      expect(issues, JSON.stringify(over)).toContainEqual(
        expect.objectContaining({
          code,
          path: `commands[0].${field}`,
          commandIndex: 0,
          field,
        }),
      )
    }
    // Asymmetric capsule radii checked independently.
    expect(validateEditBatch(batchOf([capsuleCommand({ bottomRadius: 0 })]))).toContainEqual(
      expect.objectContaining({ code: 'invalid-dimensions', path: 'commands[0].bottomRadius' }),
    )
    expect(validateEditBatch(batchOf([capsuleCommand({ topRadius: -1 })]))).toContainEqual(
      expect.objectContaining({ code: 'invalid-dimensions', path: 'commands[0].topRadius' }),
    )
    // Nonpositive residual body: height <= bottomRadius + topRadius.
    for (const height of [3, 2.9]) {
      expect(validateEditBatch(batchOf([capsuleCommand({ height })])), String(height)).toContainEqual(
        expect.objectContaining({ code: 'invalid-dimensions', path: 'commands[0].height' }),
      )
    }
    expect(validateEditBatch(batchOf([capsuleCommand({ height: 3.1 })]))).toEqual([])
    expect(validateEditBatch(batchOf([frustumCommand({ topRadius: 0 })]))).toContainEqual(
      expect.objectContaining({ code: 'invalid-dimensions', path: 'commands[0].topRadius' }),
    )
    // Unknown shape still invalid-shape.
    expect(validateEditBatch(batchOf([domeCommand({ shape: 'hyperboloid' })]))).toContainEqual(
      expect.objectContaining({ code: 'invalid-shape', path: 'commands[0].shape' }),
    )
  })

  it('rejects malformed caller partIds with invalid-id', () => {
    for (const partId of ['', 'bad id!', 7]) {
      expect(validateEditBatch(batchOf([domeCommand({ partId })]))).toContainEqual(
        expect.objectContaining({ code: 'invalid-id', path: 'commands[0].partId' }),
      )
    }
  })
})

describe('create-shape D04 planner', () => {
  it('demo: four named solids in one gallery batch, exact heights, one/two poles, loops inspected', () => {
    const start = createProject()
    const { session, api } = setup(start)
    const result = api.execute(
      batchOf([
        capsuleCommand({ partId: 'gallery-capsule', position: { x: -9, y: 0, z: 0 } }),
        domeCommand({ partId: 'gallery-dome', position: { x: -3, y: 0, z: 0 }, smoothShading: true }),
        ogiveCommand({ partId: 'gallery-ogive', position: { x: 3, y: 0, z: 0 } }),
        frustumCommand({ partId: 'gallery-frustum', position: { x: 9, y: 0, z: 0 }, smoothShading: true }),
      ], { includeCompactResult: true }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.revision).toBe(1)
    expect(result.affected.partIds).toEqual([
      'gallery-capsule',
      'gallery-dome',
      'gallery-ogive',
      'gallery-frustum',
    ])
    const capsule = findPart(session.document, 'gallery-capsule')
    const dome = findPart(session.document, 'gallery-dome')
    const ogive = findPart(session.document, 'gallery-ogive')
    const frustum = findPart(session.document, 'gallery-frustum')
    expect(extremes(capsule)).toEqual({ height: 8, atMin: 1, atMax: 1 })
    expect(extremes(dome).height).toBe(2)
    expect(extremes(dome).atMax).toBe(1)
    expect(extremes(dome).atMin).toBeGreaterThan(1)
    expect(extremes(ogive).height).toBe(5)
    expect(extremes(ogive).atMax).toBe(1)
    expect(extremes(ogive).atMin).toBeGreaterThan(1)
    expect(extremes(frustum)).toEqual({ height: 3, atMin: 6, atMax: 6 })
    // Top/bottom loops: every solid is closed (no zero-area faces).
    for (const part of [capsule, dome, ogive, frustum]) {
      const byId = new Map(part.mesh.vertices.map((v) => [v.id, v.position]))
      for (const face of part.mesh.faces) {
        const pts = face.vertexIds.map((id) => byId.get(id)!)
        let nx = 0
        let ny = 0
        let nz = 0
        for (let i = 0; i < pts.length; i += 1) {
          const a = pts[i]
          const b = pts[(i + 1) % pts.length]
          nx += (a.y - b.y) * (a.z + b.z)
          ny += (a.z - b.z) * (a.x + b.x)
          nz += (a.x - b.x) * (a.y + b.y)
        }
        expect(Math.hypot(nx, ny, nz)).toBeGreaterThan(0)
      }
    }
    // Frustum distinct cap normals: bottom cap triangles normal -Y, top +Y, caps flat while sides smooth.
    const frustumById = new Map(frustum.mesh.vertices.map((v) => [v.id, v.position]))
    const capFacesAt = (y: number) =>
      frustum.mesh.faces.filter((face) =>
        face.vertexIds.every((id) => Math.abs(frustumById.get(id)!.y - y) < 1e-12),
      )
    expect(capFacesAt(-1.5)).toHaveLength(5)
    expect(capFacesAt(1.5)).toHaveLength(5)
    expect(capFacesAt(-1.5).every((f) => f.smoothShading !== true)).toBe(true)
    expect(capFacesAt(1.5).every((f) => f.smoothShading !== true)).toBe(true)
    expect(frustum.mesh.faces.some((f) => f.smoothShading === true)).toBe(true)
    console.log(
      `demo D04 gallery: capsule=${capsule.mesh.vertices.length}v/${capsule.mesh.faces.length}f dome=${dome.mesh.vertices.length}v/${dome.mesh.faces.length}f ogive=${ogive.mesh.vertices.length}v/${ogive.mesh.faces.length}f frustum=${frustum.mesh.vertices.length}v/${frustum.mesh.faces.length}f`,
    )
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.redo()).toBe(true)
    expect(session.document.parts).toHaveLength(4)
  })

  it('legacy lathe parity: compiled dome profile matches countLatheGeometry/createLatheMesh counts', () => {
    const spec = normalizeDomeSpec({ radius: 3, height: 2, segments: 6, steps: 4 })
    const profile = axialShapeProfile(spec)
    const latheCounts = countLatheGeometry({ profile, segments: 6, closed: true })
    expect(countAxialShapeGeometry(spec)).toMatchObject({
      vertices: latheCounts.vertices,
      faces: latheCounts.faces,
    })
    // Legacy lathe-profile command still builds the same topology for the same profile.
    const { session, api } = setup()
    const result = api.execute(
      batchOf([
        {
          type: 'lathe-profile',
          partId: 'legacy-dome',
          position: { x: 0, y: 0, z: 0 },
          profile: profile.map((p) => ({ radius: p.radius, height: p.height })),
          segments: 6,
          closed: true,
        },
        domeCommand({ partId: 'axial-dome' }),
      ]),
    )
    expect(result.ok).toBe(true)
    const legacy = findPart(session.document, 'legacy-dome')
    const axial = findPart(session.document, 'axial-dome')
    expect(legacy.mesh.vertices.length).toBe(axial.mesh.vertices.length)
    expect(legacy.mesh.faces.length).toBe(axial.mesh.faces.length)
    expect(extremes(legacy).height).toBe(extremes(axial).height)
  })

  it('rejects over-budget gallery with rollback, duplicate ids and unknown parents', () => {
    const { session, api } = setup()
    const before = session.document
    const bigCapsule = capsuleCommand({ segments: MAX_AXIAL_SEGMENTS, steps: MAX_AXIAL_STEPS, height: 100 })
    const result = api.execute(batchOf([bigCapsule, bigCapsule, bigCapsule, bigCapsule, bigCapsule, bigCapsule]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: 'expansion-budget-exceeded', path: 'commands[5].segments' }),
      )
    }
    expect(session.document).toBe(before)
    expect(session.revision).toBe(0)

    const dup = api.execute(
      batchOf([domeCommand({ partId: 'same' }), ogiveCommand({ partId: 'same' })]),
    )
    expect(dup.ok).toBe(false)
    if (!dup.ok) {
      expect(dup.issues).toContainEqual(
        expect.objectContaining({ code: 'duplicate-id', commandIndex: 1 }),
      )
    }
    expect(session.document).toBe(before)

    const badParent = api.execute(batchOf([frustumCommand({ parentGroupId: 'no-such-group' })]))
    expect(badParent.ok).toBe(false)
    if (!badParent.ok) {
      expect(badParent.issues.length).toBeGreaterThan(0)
    }
    expect(session.document).toBe(before)
    // Builder-level residual check agrees.
    expect(() => normalizeCapsuleSpec({ bottomRadius: 2, topRadius: 2, height: 4, segments: 6, steps: 4 })).toThrow(/height/)
    expect(() => normalizeFrustumSpec({ bottomRadius: 1, topRadius: 1, height: 1, segments: 2 })).toThrow(/segments/)
    expect(() => normalizeOgiveSpec({ radius: 1, height: 1, segments: 6, steps: 1 })).toThrow(/steps/)
  })

  it('deterministic generated ids when partId omitted', () => {
    const { session, api } = setup()
    const result = api.execute(batchOf([domeCommand()], { includeCompactResult: true }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.affected.partIds).toEqual(['part-shape-r0-0'])
    expect(findPart(session.document, 'part-shape-r0-0').name).toBe('Dome')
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

describe('create-shape D04 preview', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const SHAPE_BATCH = batchOf([
    domeCommand({ partId: 'previewed-dome' }),
    frustumCommand({ partId: 'previewed-frustum', position: { x: 8, y: 0, z: 0 } }),
  ])

  it('demo: previews axial shapes, digest commits once, tampered digest rejects', async () => {
    const { doc, session, renderer, api } = previewSetup()
    const preview = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      previewBatch: SHAPE_BATCH,
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    console.log(`demo D04 preview: digest=${preview.previewDigest}`)
    expect(renderer.partIds.has('previewed-dome')).toBe(true)
    expect(renderer.partIds.has('previewed-frustum')).toBe(true)
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)

    const tampered = batchOf([domeCommand({ partId: 'previewed-dome', radius: 9 })])
    const mismatch = api.execute({ ...tampered, previewDigest: preview.previewDigest })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(doc)

    const committed = api.execute({ ...SHAPE_BATCH, previewDigest: preview.previewDigest })
    expect(committed).toMatchObject({ ok: true, revision: 1 })
    if (committed.ok) expect(committed.affected.partIds).toEqual(['previewed-dome', 'previewed-frustum'])
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(doc)
  })
})
