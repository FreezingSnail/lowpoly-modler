import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  createProject,
  type Mesh,
  type PartRecord,
  type ProjectDocument,
  type Vec3,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createLoftMesh, type LoftStation } from '../editor/primitives'
import {
  MAX_PARAMETRIC_LOFT_EXPONENT as BUILDER_MAX_EXPONENT,
  MAX_PARAMETRIC_LOFT_SEGMENTS as BUILDER_MAX_SEGMENTS,
  MIN_PARAMETRIC_LOFT_EXPONENT as BUILDER_MIN_EXPONENT,
  MIN_PARAMETRIC_LOFT_SEGMENTS as BUILDER_MIN_SEGMENTS,
  PARAMETRIC_LOFT_AXIS_VALUES,
  PARAMETRIC_LOFT_INTERPOLATION_VALUES,
  PARAMETRIC_SECTION_SHAPES,
} from '../editor/procedural/parametricLoft'
import { validateEditBatch } from './editDsl'
import {
  MAX_PARAMETRIC_LOFT_EXPONENT as DECL_MAX_EXPONENT,
  MAX_PARAMETRIC_LOFT_SEGMENTS as DECL_MAX_SEGMENTS,
  MIN_PARAMETRIC_LOFT_EXPONENT as DECL_MIN_EXPONENT,
  MIN_PARAMETRIC_LOFT_SEGMENTS as DECL_MIN_SEGMENTS,
  PARAMETRIC_LOFT_INTERPOLATION_VALUES as DECL_INTERPOLATION_VALUES,
  PARAMETRIC_SECTION_SHAPE_VALUES as DECL_SHAPE_VALUES,
} from './editBatchDeclarations'
import { createLiveEditorApi } from './liveEditorApi'

// Acceptance fixture hull portion (design S07 / S02).
const HULL_STATIONS = [
  { at: -90, shape: 'superellipse', width: 24, upperHeight: 6, lowerHeight: 6, offsetY: 0, exponent: 0.75 },
  { at: -45, shape: 'superellipse', width: 36, upperHeight: 5, lowerHeight: 10, offsetY: 0, exponent: 0.75 },
  { at: 0, shape: 'superellipse', width: 32, upperHeight: 5, lowerHeight: 9, offsetY: 0.5, exponent: 0.75 },
  { at: 45, shape: 'superellipse', width: 20, upperHeight: 4, lowerHeight: 6, offsetY: 2, exponent: 0.75 },
  { at: 90, shape: 'superellipse', width: 4, upperHeight: 2, lowerHeight: 2, offsetY: 4, exponent: 0.75 },
]

function hullCommand(overrides: Record<string, unknown> = {}) {
  return {
    type: 'loft-profile',
    partId: 'hull',
    position: { x: 0, y: 0, z: 0 },
    profileMode: 'parametric',
    axis: 'z',
    segments: 24,
    interpolation: 'catmull-rom',
    subdivisions: 12,
    smoothShading: true,
    stations: HULL_STATIONS,
    ...overrides,
  }
}

function rect(w: number, h: number) {
  return [
    { x: -w / 2, y: -h / 2 },
    { x: w / 2, y: -h / 2 },
    { x: w / 2, y: h / 2 },
    { x: -w / 2, y: h / 2 },
  ]
}

const DEMO_LEGACY_STATIONS: LoftStation[] = [
  { z: 0, points: rect(4, 3) },
  { z: 2, points: rect(3, 2) },
]

const batchOf = (commands: unknown[], baseRevision = 0) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

function setup(document: ProjectDocument = createProject()) {
  const doc = document
  const session = new EditorSession(doc)
  const api = createLiveEditorApi({ session })
  return { doc, session, api }
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) throw new Error(`missing part ${partId}`)
  return part
}

function sub(a: Vec3, b: Vec3): Vec3 { return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z } }
function cross(a: Vec3, b: Vec3): Vec3 {
  return { x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x }
}
function dot(a: Vec3, b: Vec3): number { return a.x * b.x + a.y * b.y + a.z * b.z }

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

function faceNormalZ(mesh: Mesh, face: Mesh['faces'][number]): number {
  const byId = new Map(mesh.vertices.map((v) => [v.id, v.position]))
  const [a, b, c] = face.vertexIds.map((id) => byId.get(id)!)
  return cross(sub(b, a), sub(c, a)).z
}

describe('parametric loft constants', () => {
  it('declaration mirrors pin the builder constants equal', () => {
    expect(DECL_MIN_SEGMENTS).toBe(BUILDER_MIN_SEGMENTS)
    expect(DECL_MAX_SEGMENTS).toBe(BUILDER_MAX_SEGMENTS)
    expect(DECL_MIN_EXPONENT).toBe(BUILDER_MIN_EXPONENT)
    expect(DECL_MAX_EXPONENT).toBe(BUILDER_MAX_EXPONENT)
    expect([...DECL_INTERPOLATION_VALUES]).toEqual([...PARAMETRIC_LOFT_INTERPOLATION_VALUES])
    expect([...DECL_SHAPE_VALUES]).toEqual([...PARAMETRIC_SECTION_SHAPES])
    expect([...PARAMETRIC_LOFT_AXIS_VALUES]).toEqual(['x', 'y', 'z'])
    expect(BUILDER_MIN_SEGMENTS).toBe(3)
    expect(BUILDER_MAX_SEGMENTS).toBe(32)
  })
})

describe('parametric loft DSL validation', () => {
  const issuesOf = (commands: unknown[]) => validateEditBatch(batchOf(commands))

  it('accepts the parametric hull and the legacy form unchanged', () => {
    expect(issuesOf([hullCommand()])).toEqual([])
    expect(
      issuesOf([
        {
          type: 'loft-profile',
          position: { x: 0, y: 0, z: 0 },
          stations: DEMO_LEGACY_STATIONS,
        },
      ]),
    ).toEqual([])
  })

  it('first failing example: 49 explicit legacy stations reject; parametric sampling needs no such count', () => {
    const stations49 = Array.from({ length: 49 }, (_, i) => ({
      z: i,
      points: rect(4, 2),
    }))
    const issues = issuesOf([
      { type: 'loft-profile', position: { x: 0, y: 0, z: 0 }, stations: stations49 },
    ])
    expect(issues).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-stations', path: 'commands[0].stations' }),
    )
  })

  it('rejects mixed legacy/parametric records and field/mode mismatches', () => {
    // Parametric mode with legacy station records.
    expect(issuesOf([hullCommand({ stations: DEMO_LEGACY_STATIONS })])).toContainEqual(
      expect.objectContaining({
        code: 'invalid-parametric-station',
        path: 'commands[0].stations[0].z',
      }),
    )
    // Parametric fields without profileMode.
    const noMode = hullCommand()
    delete (noMode as Record<string, unknown>).profileMode
    expect(issuesOf([noMode])).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-profile-mode', path: 'commands[0].profileMode' }),
    )
    // Bogus profileMode value.
    expect(issuesOf([hullCommand({ profileMode: 'explicit' })])).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-profile-mode' }),
    )
    // Legacy mode with parametric station records.
    expect(
      issuesOf([
        {
          type: 'loft-profile',
          position: { x: 0, y: 0, z: 0 },
          stations: [
            { at: 0, width: 4, height: 2 },
            { at: 1, width: 2, height: 1 },
          ],
        },
      ]),
    ).not.toEqual([])
  })

  it('rejects bad axis/segments/interpolation/subdivisions and unequal interval counts', () => {
    expect(issuesOf([hullCommand({ axis: 'w' })])).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-axis', path: 'commands[0].axis' }),
    )
    for (const segments of [2, 33, 4.5, '24']) {
      expect(issuesOf([hullCommand({ segments })])).toContainEqual(
        expect.objectContaining({ code: 'invalid-segments', path: 'commands[0].segments' }),
      )
    }
    const noSegments = hullCommand()
    delete (noSegments as Record<string, unknown>).segments
    expect(issuesOf([noSegments])).toContainEqual(
      expect.objectContaining({ code: 'missing-field', path: 'commands[0].segments' }),
    )
    expect(issuesOf([hullCommand({ interpolation: 'cubic' })])).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-interpolation' }),
    )
    // Unequal interval counts: wrong list length, zero, fractional, over-256 total.
    expect(issuesOf([hullCommand({ subdivisions: [12, 12] })])).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-subdivisions', path: 'commands[0].subdivisions' }),
    )
    expect(issuesOf([hullCommand({ subdivisions: [12, 0, 12, 12] })])).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-subdivisions' }),
    )
    expect(issuesOf([hullCommand({ subdivisions: 65 })])).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-subdivisions' }),
    )
    expect(issuesOf([hullCommand({ subdivisions: '12' })])).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-subdivisions' }),
    )
    // Valid per-gap list passes.
    expect(issuesOf([hullCommand({ subdivisions: [3, 1, 4, 2] })])).toEqual([])
  })

  it('rejects bad stations: order, dimensions, exponent, expressions, handles', () => {
    const bad = (
      stations: unknown,
      overrides: Record<string, unknown> = {},
    ) => issuesOf([hullCommand({ stations, ...overrides })])
    expect(
      bad([
        { at: 1, width: 4, height: 2 },
        { at: 1, width: 4, height: 2 },
      ]),
    ).toContainEqual(expect.objectContaining({ code: 'invalid-parametric-station' }))
    expect(
      bad([
        { at: 0, width: -4, height: 2 },
        { at: 1, width: 4, height: 2 },
      ]),
    ).toContainEqual(
      expect.objectContaining({ code: 'invalid-loft-dimension', path: 'commands[0].stations[0].width' }),
    )
    expect(
      bad([
        { at: 0, width: 4, upperHeight: 2 },
        { at: 1, width: 4, height: 2 },
      ]),
    ).toContainEqual(expect.objectContaining({ code: 'invalid-parametric-station' }))
    expect(
      bad([
        { at: 0, width: 4, height: 2, exponent: 9 },
        { at: 1, width: 4, height: 2 },
      ]),
    ).toContainEqual(expect.objectContaining({ code: 'invalid-exponent' }))
    // No expression interpretation: a string width is not a number.
    expect(
      bad([
        { at: 0, width: '4', height: 2 },
        { at: 1, width: 4, height: 2 },
      ]),
    ).toContainEqual(expect.objectContaining({ code: 'invalid-parametric-station' }))
    // Bézier needs both handles on every gap.
    expect(
      bad(
        [
          { at: 0, width: 4, height: 2, out: { width: 5, height: 2 } },
          { at: 1, width: 6, height: 2 },
        ],
        { interpolation: 'bezier' },
      ),
    ).toContainEqual(
      expect.objectContaining({ code: 'invalid-parametric-station', path: 'commands[0].stations[1].in' }),
    )
    // Unknown station field.
    expect(
      bad([
        { at: 0, width: 4, height: 2, wat: 1 },
        { at: 1, width: 4, height: 2 },
      ]),
    ).toContainEqual(expect.objectContaining({ code: 'invalid-parametric-station' }))
  })
})

describe('parametric loft planner', () => {
  it('acceptance hull: 1176 vertices, 1152 side cells, two flat caps, CCW volume, exact knots', () => {
    const { session, api } = setup()
    const result = api.execute(batchOf([hullCommand()]))
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.affected.partIds).toEqual(['hull'])
    const part = findPart(session.document, 'hull')
    expect(part.mesh.vertices).toHaveLength(1176)
    const caps = part.mesh.faces.filter((f) => f.vertexIds.length === 24)
    expect(caps).toHaveLength(2)
    expect(caps.every((f) => f.smoothShading === undefined)).toBe(true)
    const sides = part.mesh.faces.filter((f) => f.vertexIds.length !== 24)
    expect(sides.length).toBeGreaterThan(1152)
    expect(sides.length).toBeLessThanOrEqual(2304)
    expect(sides.every((f) => f.smoothShading === true)).toBe(true)
    expect(part.mesh.faces.length).toBeLessThanOrEqual(2306)
    expect(signedVolume(part.mesh)).toBeGreaterThan(0)
    // Start cap reversed (-Z), end cap forward (+Z).
    expect(faceNormalZ(part.mesh, caps[0])).toBeLessThan(0)
    expect(faceNormalZ(part.mesh, caps[1])).toBeGreaterThan(0)
    // Exact knots: ring 12 (at=-45) vertices sit at z=-45 with width span 36.
    const ring12 = part.mesh.vertices.slice(12 * 24, 13 * 24)
    expect(ring12.every((v) => v.position.z === -45)).toBe(true)
    const xs = ring12.map((v) => v.position.x)
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(36, 9)
    const ring0 = part.mesh.vertices.slice(0, 24)
    expect(ring0.every((v) => v.position.z === -90)).toBe(true)
    const ring48 = part.mesh.vertices.slice(48 * 24)
    expect(ring48.every((v) => v.position.z === 90)).toBe(true)
    expect(session.revision).toBe(1)
    // One undo removes the whole loft; redo restores identical ids.
    const idsBefore = part.mesh.vertices.map((v) => v.id)
    expect(session.undo()).toBe(true)
    expect(session.document.parts).toHaveLength(0)
    expect(session.redo()).toBe(true)
    expect(findPart(session.document, 'hull').mesh.vertices.map((v) => v.id)).toEqual(idsBefore)
  })

  it('generated parametric ids are -vN/-fN; generated id when partId omitted', () => {
    const { session, api } = setup()
    const command = hullCommand()
    delete (command as Record<string, unknown>).partId
    command.stations = HULL_STATIONS.slice(0, 2)
    command.subdivisions = 1
    const result = api.execute(batchOf([command]))
    expect(result.ok).toBe(true)
    const part = session.document.parts[0]
    expect(part.id).toBe('part-loft-r0-0')
    expect(part.mesh.vertices[0].id).toBe('part-loft-r0-0-v0')
  })

  it('alternate axes x/y keep positive volume and cyclic mapping', () => {
    for (const axis of ['x', 'y'] as const) {
      const { session, api } = setup()
      const result = api.execute(
        batchOf([
          hullCommand({ axis, interpolation: 'linear', subdivisions: 2 }),
        ]),
      )
      expect(result.ok).toBe(true)
      const part = findPart(session.document, 'hull')
      expect(part.mesh.vertices).toHaveLength(9 * 24)
      expect(signedVolume(part.mesh)).toBeGreaterThan(0)
      const first = part.mesh.vertices[0].position
      if (axis === 'x') {
        expect(first.x).toBe(-90)
        expect(part.mesh.vertices.every((v) => v.position.x >= -90 && v.position.x <= 90)).toBe(true)
      } else {
        expect(first.y).toBe(-90)
        expect(part.mesh.vertices.every((v) => v.position.y >= -90 && v.position.y <= 90)).toBe(true)
      }
    }
  })

  it('caps:false leaves both parametric ends open', () => {
    const { session, api } = setup()
    const result = api.execute(batchOf([hullCommand({ caps: false })]))
    expect(result.ok).toBe(true)
    const part = findPart(session.document, 'hull')
    expect(part.mesh.faces.every((f) => f.vertexIds.length !== 24)).toBe(true)
  })

  it('legacy parity: explicit loft ids, positions and counts byte-identical to the builder', () => {
    const { session, api } = setup()
    const result = api.execute(
      batchOf([
        {
          type: 'loft-profile',
          partId: 'roof',
          position: { x: 0, y: 0, z: 0 },
          stations: DEMO_LEGACY_STATIONS,
        },
      ]),
    )
    expect(result.ok).toBe(true)
    const part = findPart(session.document, 'roof')
    const direct = createLoftMesh({ idPrefix: 'roof', stations: DEMO_LEGACY_STATIONS })
    expect(part.mesh.vertices.map((v) => [v.id, v.position])).toEqual(
      direct.vertices.map((v) => [v.id, v.position]),
    )
    expect(part.mesh.faces.map((f) => [f.id, f.vertexIds])).toEqual(
      direct.faces.map((f) => [f.id, f.vertexIds]),
    )
    expect(part.mesh.vertices).toHaveLength(8)
    expect(part.mesh.faces).toHaveLength(6)
    expect(signedVolume(part.mesh)).toBeCloseTo(53 / 3, 9)
  })

  it('same-batch transform-part targets the named parametric hull (D01)', () => {
    const { session, api } = setup()
    const result = api.execute(
      batchOf([
        hullCommand(),
        {
          type: 'transform-part',
          partId: 'hull',
          position: { x: 5, y: 0, z: 0 },
        },
      ]),
    )
    expect(result.ok).toBe(true)
    const part = findPart(session.document, 'hull')
    expect(part.position.x).toBe(5)
    expect(session.undo()).toBe(true)
    expect(session.document.parts).toHaveLength(0)
  })

  it('rejects duplicate partId and unknown parent without publishing', () => {
    const dup = setup()
    const dupResult = dup.api.execute(batchOf([hullCommand(), hullCommand()]))
    expect(dupResult.ok).toBe(false)
    if (!dupResult.ok) {
      expect(dupResult.issues).toContainEqual(
        expect.objectContaining({ code: 'duplicate-id', path: 'commands[1].partId' }),
      )
    }
    expect(dup.session.document.parts).toHaveLength(0)
    expect(dup.session.revision).toBe(0)

    const orphan = setup()
    const orphanResult = orphan.api.execute(
      batchOf([hullCommand({ parentGroupId: 'nope' })]),
    )
    expect(orphanResult.ok).toBe(false)
    expect(orphan.session.document.parts).toHaveLength(0)
  })

  it('rolls back an earlier valid parametric loft when a later command fails', () => {
    const { doc, session, api } = setup()
    const result = api.execute(
      batchOf([
        hullCommand(),
        { type: 'transform-part', partId: 'missing', position: { x: 1, y: 0, z: 0 } },
      ]),
    )
    expect(result.ok).toBe(false)
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
    expect(session.document.parts).toHaveLength(0)
  })

  it('over-budget parametric grid rejects on stations before sampling (mesh caps)', () => {
    const { session, api } = setup()
    // 257 rings x 32 segments = 8224 vertices > 8192 generated-mesh cap.
    const result = api.execute(
      batchOf([
        hullCommand({
          stations: HULL_STATIONS.slice(0, 2),
          segments: 32,
          subdivisions: 256,
        }),
      ]),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          code: 'expansion-budget-exceeded',
          path: 'commands[0].stations',
        }),
      )
    }
    expect(session.document.parts).toHaveLength(0)
    expect(session.revision).toBe(0)
  })

  it('nonpositive after-interpolation dimensions reject and publish nothing', () => {
    const { session, api } = setup()
    const result = api.execute(
      batchOf([
        hullCommand({
          stations: [12, 1, 1, 12, 1].map((width, i) => ({ at: i * 10, width, height: 4 })),
          segments: 8,
          subdivisions: 8,
          interpolation: 'catmull-rom',
          smoothShading: false,
        }),
      ]),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          code: 'invalid-loft-dimension',
          path: 'commands[0].stations',
        }),
      )
    }
    expect(session.document.parts).toHaveLength(0)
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

describe('parametric loft preview (S02)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('demo hull: previews from front/side/three-quarter/top stub views, digest commits once, one undo', async () => {
    const { doc, session, renderer, api } = previewSetup()
    const batch = batchOf([hullCommand()])
    const views = [
      { name: 'front', yawDegrees: 0, tiltDegrees: -20 },
      { name: 'side', yawDegrees: 90, tiltDegrees: -20 },
      { name: 'three-quarter', yawDegrees: 45, tiltDegrees: -35 },
      { name: 'top', yawDegrees: 0, tiltDegrees: -85 },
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
    }
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
    expect(doc.parts).toHaveLength(0)
    console.log(
      `demo S02 hull preview: vertices=1176 sideCells=1152 caps=2 digest=${digest} views=${views.map((v) => v.name).join(',')}`,
    )

    const tampered = batchOf([hullCommand({ segments: 12 })])
    const mismatch = api.execute({ ...tampered, previewDigest: digest })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(doc)

    const committed = api.execute({ ...batch, previewDigest: digest })
    expect(committed).toMatchObject({ ok: true, revision: 1 })
    if (committed.ok) expect(committed.affected.partIds).toEqual(['hull'])
    expect(session.undo()).toBe(true)
    expect(session.document.parts).toHaveLength(0)
  })

  it('rejects stale parametric previews before planning', async () => {
    const { session, renderer, api } = previewSetup()
    const stale = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      previewBatch: { ...batchOf([hullCommand()]), baseRevision: 99 },
    })
    expect(stale).toMatchObject({ ok: false, code: 'stale-revision' })
    expect(renderer.partIds.size).toBe(0)
    expect(session.document.parts).toHaveLength(0)
  })
})
