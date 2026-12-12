import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createProject,
  type Mesh,
  type PartRecord,
  type ProjectDocument,
  type Vec3,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import {
  MAX_LOFT_POINTS,
  MAX_LOFT_STATIONS,
  MIN_LOFT_POINTS,
  MIN_LOFT_STATIONS,
  countLoftGeometry,
  createLoftMesh,
  createLoftPart,
  validateLoftStations,
  type LoftStation,
} from '../editor/primitives'
import {
  createSweepMesh,
  type SweepSectionPoint,
} from '../editor/primitives'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { exportProjectGlb } from '../export/exportGlb'
import { validateEditBatch } from './editDsl'
import {
  MAX_LOFT_POINTS as DECL_MAX_POINTS,
  MAX_LOFT_STATIONS as DECL_MAX_STATIONS,
  MIN_LOFT_POINTS as DECL_MIN_POINTS,
  MIN_LOFT_STATIONS as DECL_MIN_STATIONS,
} from './editBatchDeclarations'
import { createLiveEditorApi } from './liveEditorApi'

// CCW rectangle centred on the origin (positive signed area in (x, y)).
function rect(w: number, h: number): SweepSectionPoint[] {
  return [
    { x: -w / 2, y: -h / 2 },
    { x: w / 2, y: -h / 2 },
    { x: w / 2, y: h / 2 },
    { x: -w / 2, y: h / 2 },
  ]
}

const DEMO_STATIONS: LoftStation[] = [
  { z: 0, points: rect(4, 3) },
  { z: 2, points: rect(3, 2) },
]

function setup(document: ProjectDocument) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({ session })
  return { session, api }
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) throw new Error(`missing part ${partId}`)
  return part
}

function pos(mesh: Mesh, id: string): Vec3 {
  const v = mesh.vertices.find((c) => c.id === id)
  if (!v) throw new Error(`missing vertex ${id}`)
  return v.position
}

function sub(a: Vec3, b: Vec3): Vec3 { return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z } }
function cross(a: Vec3, b: Vec3): Vec3 {
  return { x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x }
}
function dot(a: Vec3, b: Vec3): number { return a.x * b.x + a.y * b.y + a.z * b.z }
function norm(a: Vec3): Vec3 { const l = Math.hypot(a.x, a.y, a.z); return { x: a.x / l, y: a.y / l, z: a.z / l } }
function unitNormal(mesh: Mesh, faceId: string): Vec3 {
  const face = mesh.faces.find((f) => f.id === faceId)
  if (!face) throw new Error(`missing face ${faceId}`)
  const [a, b, c] = face.vertexIds.map((id) => pos(mesh, id))
  return norm(cross(sub(b, a), sub(c, a)))
}
function signedVolume(mesh: Mesh): number {
  let v = 0
  for (const face of mesh.faces) {
    const pts = face.vertexIds.map((id) => pos(mesh, id))
    for (let i = 1; i < pts.length - 1; i += 1) v += dot(pts[0], cross(pts[i], pts[i + 1])) / 6
  }
  return v
}
function sortedPositions(mesh: Mesh): string[] {
  return mesh.vertices
    .map((v) => `${v.position.x.toFixed(9)},${v.position.y.toFixed(9)},${v.position.z.toFixed(9)}`)
    .sort()
}
function facePositionSets(mesh: Mesh): string[] {
  return mesh.faces
    .map((f) => f.vertexIds.map((id) => {
      const p = pos(mesh, id)
      return `${p.x.toFixed(9)},${p.y.toFixed(9)},${p.z.toFixed(9)}`
    }).sort().join('|'))
    .sort()
}

function loftCommand(overrides: Record<string, unknown> = {}) {
  return {
    type: 'loft-profile',
    position: { x: 0, y: 0, z: 0 },
    stations: DEMO_STATIONS,
    ...overrides,
  }
}

const batchOf = (commands: unknown[], baseRevision = 0) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

describe('loft-profile constants', () => {
  it('declaration mirrors pin the editor constants equal', () => {
    expect(DECL_MIN_STATIONS).toBe(MIN_LOFT_STATIONS)
    expect(DECL_MAX_STATIONS).toBe(MAX_LOFT_STATIONS)
    expect(DECL_MIN_POINTS).toBe(MIN_LOFT_POINTS)
    expect(DECL_MAX_POINTS).toBe(MAX_LOFT_POINTS)
    expect(MIN_LOFT_STATIONS).toBe(2)
    expect(MAX_LOFT_STATIONS).toBe(32)
    expect(MIN_LOFT_POINTS).toBe(3)
    expect(MAX_LOFT_POINTS).toBe(32)
  })
})

describe('createLoftMesh builder', () => {
  it('demo roof: counts, deterministic ids, outward volume', () => {
    const mesh = createLoftMesh({ idPrefix: 'roof', stations: DEMO_STATIONS })
    expect(countLoftGeometry({ stations: DEMO_STATIONS })).toEqual({ vertices: 8, faces: 6 })
    expect(mesh.vertices).toHaveLength(8)
    expect(mesh.faces).toHaveLength(6)
    expect(mesh.vertices.map((v) => v.id)).toEqual([
      'roof-vertex-ring-0-0', 'roof-vertex-ring-0-1', 'roof-vertex-ring-0-2', 'roof-vertex-ring-0-3',
      'roof-vertex-ring-1-0', 'roof-vertex-ring-1-1', 'roof-vertex-ring-1-2', 'roof-vertex-ring-1-3',
    ])
    expect(mesh.faces.map((f) => f.id)).toEqual([
      'roof-face-band-0-0', 'roof-face-band-0-1', 'roof-face-band-0-2', 'roof-face-band-0-3',
      'roof-face-cap-start', 'roof-face-cap-end',
    ])
    // The 4x3 -> 3x2 rectangles are not similar, so the triangulated
    // volume is not the similar-frustum formula; the fan-triangulated
    // divergence sum is exactly 53/3 for this fixture.
    expect(signedVolume(mesh)).toBeCloseTo(53 / 3, 9)
    expect(signedVolume(mesh)).toBeGreaterThan(0)
  })

  it('cap normals are -Z (start) and +Z (end); band normals point outward', () => {
    const mesh = createLoftMesh({ idPrefix: 'roof', stations: DEMO_STATIONS })
    expect(unitNormal(mesh, 'roof-face-cap-start').z).toBeCloseTo(-1, 9)
    expect(unitNormal(mesh, 'roof-face-cap-start').x).toBeCloseTo(0, 9)
    expect(unitNormal(mesh, 'roof-face-cap-end').z).toBeCloseTo(1, 9)
    for (let j = 0; j < 4; j += 1) {
      const face = mesh.faces.find((f) => f.id === `roof-face-band-0-${j}`)!
      const pts = face.vertexIds.map((id) => pos(mesh, id))
      const centroid = {
        x: pts.reduce((s, p) => s + p.x, 0) / pts.length,
        y: pts.reduce((s, p) => s + p.y, 0) / pts.length,
        z: pts.reduce((s, p) => s + p.z, 0) / pts.length,
      }
      const n = unitNormal(mesh, face.id)
      // Outward: normal has positive dot with (centroid - body axis point).
      expect(dot(n, { x: centroid.x, y: centroid.y, z: 0 }), face.id).toBeGreaterThan(0)
      // Tapered sides lean inward, so normals carry a +Z component.
      expect(n.z).toBeGreaterThan(0)
    }
  })

  it('caps off: open ends, band count only; caps default on', () => {
    const open = createLoftMesh({ idPrefix: 'roof', stations: DEMO_STATIONS, caps: false })
    expect(countLoftGeometry({ stations: DEMO_STATIONS, caps: false })).toEqual({ vertices: 8, faces: 4 })
    expect(open.faces).toHaveLength(4)
    expect(open.faces.some((f) => f.id.includes('cap'))).toBe(false)
  })

  it('straight extrusion equals sweep along +Z under the frame mapping', () => {
    // Sweep frame for tangent +Z: N = +X (least-aligned axis, X wins the
    // X/Y tie), B = N x T = (0,-1,0). So a loft point (x, y) corresponds
    // to sweep section point (x, -y) on path (0,0,z). That reflection
    // flips section orientation, so the sweep winding is the reverse of
    // the loft winding: identical vertex/face corner sets, opposite
    // signed volume.
    const stations: LoftStation[] = [
      { z: 0, points: rect(2, 1) },
      { z: 1.5, points: rect(2, 1) },
      { z: 3, points: rect(2, 1) },
    ]
    const loft = createLoftPart({
      id: 'loft',
      name: 'Loft',
      stations,
      transform: {
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
    })
    const sweep = createSweepMesh({
      idPrefix: 'sw',
      path: stations.map((s) => ({ x: 0, y: 0, z: s.z })),
      section: rect(2, 1).map((p) => ({ x: p.x, y: -p.y })),
    })
    expect(sortedPositions(loft.mesh)).toEqual(sortedPositions(sweep))
    expect(loft.mesh.faces).toHaveLength(sweep.faces.length)
    expect(facePositionSets(loft.mesh)).toEqual(facePositionSets(sweep))
    expect(signedVolume(loft.mesh)).toBeCloseTo(2 * 1 * 3, 9)
    expect(signedVolume(sweep)).toBeCloseTo(-2 * 1 * 3, 9) // reflected section flips facing
  })

  it('builder rejects mismatched counts, non-increasing z, CW and bowtie', () => {
    const rect3: SweepSectionPoint[] = [
      { x: -1, y: -1 }, { x: 1, y: -1 }, { x: 0, y: 1 },
    ]
    expect(() => createLoftMesh({
      idPrefix: 'x',
      stations: [{ z: 0, points: rect(2, 2) }, { z: 1, points: rect3 }],
    })).toThrow(/equal|mismatch|same number/i)
    expect(() => createLoftMesh({
      idPrefix: 'x',
      stations: [{ z: 0, points: rect(2, 2) }, { z: 0, points: rect(2, 2) }],
    })).toThrow(/strictly increase|increasing/i)
    expect(() => createLoftMesh({
      idPrefix: 'x',
      stations: [{ z: 1, points: rect(2, 2) }, { z: 0, points: rect(2, 2) }],
    })).toThrow(/strictly increase|increasing/i)
    const cw = [...rect(2, 2)].reverse()
    expect(() => createLoftMesh({
      idPrefix: 'x',
      stations: [{ z: 0, points: cw }, { z: 1, points: cw }],
    })).toThrow(/counter-clockwise|CCW|positive.*area/i)
    const bowtie: SweepSectionPoint[] = [
      { x: 0, y: 0 }, { x: 3, y: 3 }, { x: 3, y: 0 }, { x: 0, y: 1 },
    ]
    expect(() => createLoftMesh({
      idPrefix: 'x',
      stations: [{ z: 0, points: bowtie }, { z: 1, points: bowtie }],
    })).toThrow(/self-intersect/i)
    expect(validateLoftStations(DEMO_STATIONS)).toBeNull()
  })
})

describe('loft-profile DSL validation', () => {
  const wrap = (c: unknown) => batchOf([c])

  it('accepts the demo shape', () => {
    expect(validateEditBatch(wrap(loftCommand()))).toEqual([])
  })

  it('rejects mismatched point counts', () => {
    const issues = validateEditBatch(
      wrap(loftCommand({
        stations: [
          { z: 0, points: rect(2, 2) },
          { z: 1, points: rect(2, 2).slice(0, 3) },
        ],
      })),
    )
    expect(issues).toEqual([
      expect.objectContaining({
        code: 'mismatched-loft-points',
        path: 'commands[0].stations[1].points',
      }),
    ])
  })

  it('rejects repeated and decreasing z', () => {
    for (const stations of [
      [{ z: 0, points: rect(2, 2) }, { z: 0, points: rect(2, 2) }],
      [{ z: 1, points: rect(2, 2) }, { z: 0, points: rect(2, 2) }],
    ]) {
      expect(validateEditBatch(wrap(loftCommand({ stations })))).toEqual([
        expect.objectContaining({
          code: 'degenerate-loft-stations',
          path: 'commands[0].stations[1].z',
        }),
      ])
    }
  })

  it('rejects a clockwise station', () => {
    const cw = [...rect(2, 2)].reverse()
    const issues = validateEditBatch(
      wrap(loftCommand({
        stations: [{ z: 0, points: cw }, { z: 1, points: cw }],
      })),
    )
    expect(issues).toEqual([
      expect.objectContaining({
        code: 'clockwise-loft-section',
        path: 'commands[0].stations[0]',
      }),
    ])
  })

  it('rejects a bowtie station', () => {
    const bowtie = [
      { x: 0, y: 0 }, { x: 3, y: 3 }, { x: 3, y: 0 }, { x: 0, y: 1 },
    ]
    const issues = validateEditBatch(
      wrap(loftCommand({
        stations: [{ z: 0, points: bowtie }, { z: 1, points: bowtie }],
      })),
    )
    expect(issues).toEqual([
      expect.objectContaining({
        code: 'self-intersecting-loft-section',
      }),
    ])
  })

  it('rejects too few points, too many stations and non-finite coords', () => {
    const twoPoints = [
      { z: 0, points: [{ x: 0, y: 0 }, { x: 1, y: 0 }] },
      { z: 1, points: [{ x: 0, y: 0 }, { x: 1, y: 0 }] },
    ]
    expect(validateEditBatch(wrap(loftCommand({ stations: twoPoints })))).toEqual([
      expect.objectContaining({ code: 'invalid-loft-section' }),
    ])

    const manyStations = Array.from({ length: MAX_LOFT_STATIONS + 1 }, (_, i) => ({
      z: i,
      points: rect(2, 2),
    }))
    expect(
      validateEditBatch(wrap(loftCommand({ stations: manyStations }))),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-loft-stations',
        path: 'commands[0].stations',
      }),
    ])

    const manyPoints = Array.from(
      { length: MAX_LOFT_POINTS + 1 },
      (_, i) => ({ x: Math.cos((i / (MAX_LOFT_POINTS + 1)) * 2 * Math.PI), y: Math.sin((i / (MAX_LOFT_POINTS + 1)) * 2 * Math.PI) }),
    )
    expect(
      validateEditBatch(
        wrap(loftCommand({
          stations: [
            { z: 0, points: manyPoints },
            { z: 1, points: manyPoints },
          ],
        })),
      ),
    ).toEqual([
      expect.objectContaining({ code: 'invalid-loft-section' }),
    ])

    const nonfinite = [
      { z: 0, points: [{ x: Infinity, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }] },
      { z: 1, points: rect(2, 2).slice(0, 3) },
    ]
    const issues = validateEditBatch(wrap(loftCommand({ stations: nonfinite })))
    expect(issues).toEqual([
      expect.objectContaining({
        code: 'invalid-loft-section',
        path: 'commands[0].stations[0].points[0].x',
      }),
    ])

    const oneStation = [{ z: 0, points: rect(2, 2) }]
    expect(
      validateEditBatch(wrap(loftCommand({ stations: oneStation }))),
    ).toEqual([
      expect.objectContaining({ code: 'invalid-loft-stations' }),
    ])
  })

  it('rejects non-boolean caps', () => {
    expect(
      validateEditBatch(wrap(loftCommand({ caps: 'yes' }))),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-loft-caps',
        path: 'commands[0].caps',
      }),
    ])
  })
})

describe('loft-profile planner', () => {
  it('demo: two-section narrower roof via execute, deterministic part id', () => {
    const { session, api } = setup(createProject())
    const result = api.execute(batchOf([loftCommand()]))
    expect(result).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: { partIds: ['part-loft-r0-0'], faceIds: [] },
    })
    const part = findPart(session.document, 'part-loft-r0-0')
    expect(part.mesh.vertices).toHaveLength(8)
    expect(part.mesh.faces).toHaveLength(6)
    expect(signedVolume(part.mesh)).toBeGreaterThan(0)
    expect(unitNormal(part.mesh, 'part-loft-r0-0-face-cap-start').z).toBeCloseTo(-1, 9)
    expect(unitNormal(part.mesh, 'part-loft-r0-0-face-cap-end').z).toBeCloseTo(1, 9)
  })

  it('tapered cab: three shrinking stations, outward side normals', () => {
    const stations: LoftStation[] = [
      { z: 0, points: rect(4, 3) },
      { z: 1, points: rect(3.5, 2.5) },
      { z: 2.5, points: rect(3, 2) },
    ]
    const { session, api } = setup(createProject())
    expect(api.execute(batchOf([loftCommand({ stations })])).ok).toBe(true)
    const part = findPart(session.document, 'part-loft-r0-0')
    expect(countLoftGeometry({ stations })).toEqual({ vertices: 12, faces: 10 })
    expect(signedVolume(part.mesh)).toBeGreaterThan(0)
    for (const face of part.mesh.faces) {
      if (!face.id.includes('-face-band-')) continue
      const pts = face.vertexIds.map((id) => pos(part.mesh, id))
      const centroid = {
        x: pts.reduce((s, p) => s + p.x, 0) / pts.length,
        y: pts.reduce((s, p) => s + p.y, 0) / pts.length,
        z: pts.reduce((s, p) => s + p.z, 0) / pts.length,
      }
      expect(dot(unitNormal(part.mesh, face.id), { x: centroid.x, y: centroid.y, z: 0 }), face.id).toBeGreaterThan(0)
    }
  })

  it('batch budget overflow rejects untouched (nine maximal lofts)', () => {
    const big: LoftStation[] = Array.from({ length: 32 }, (_, i) => ({
      z: i,
      points: Array.from({ length: 32 }, (_, j) => {
        const a = (j / 32) * 2 * Math.PI
        return { x: Math.cos(a), y: Math.sin(a) }
      }),
    }))
    const counts = countLoftGeometry({ stations: big })
    expect(counts).toEqual({ vertices: 1024, faces: 994 })
    const commands = Array.from({ length: 9 }, () => loftCommand({ stations: big }))
    const { session, api } = setup(createProject())
    const result = api.execute(batchOf(commands))
    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      issues: [
        expect.objectContaining({
          code: 'expansion-budget-exceeded',
          path: 'commands[8].stations',
          field: 'stations',
        }),
      ],
    })
    expect(session.document.parts).toHaveLength(0)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('paintability: make-face-paintable + fill one band face', () => {
    const { session, api } = setup(createProject())
    expect(api.execute(batchOf([loftCommand()])).ok).toBe(true)
    const faceId = 'part-loft-r0-0-face-band-0-1'
    expect(
      api.execute(batchOf([{ type: 'make-face-paintable', faceId }], 1)).ok,
    ).toBe(true)
    expect(
      api.execute(
        batchOf([{ type: 'fill-face', faceId, color: [255, 0, 0, 255] }], 2),
      ).ok,
    ).toBe(true)
    const part = findPart(session.document, 'part-loft-r0-0')
    for (const f of part.mesh.faces) {
      if (f.id === faceId) {
        expect(f.textureId).not.toBeNull()
        expect(f.slot).not.toBeNull()
      } else {
        expect(f.textureId, f.id).toBeNull()
      }
    }
  })

  it('undo/redo and archive round-trip preserve geometry and ids', () => {
    const { session, api } = setup(createProject())
    const expected = createLoftPart({
      id: 'part-loft-r0-0',
      name: 'Loft',
      stations: DEMO_STATIONS,
      transform: {
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
    })
    expect(api.execute(batchOf([loftCommand()])).ok).toBe(true)
    expect(findPart(session.document, 'part-loft-r0-0').mesh).toEqual(expected.mesh)

    const decoded = decodeProjectArchive(encodeProjectArchive(session.document))
    const roundTripped = findPart(decoded, 'part-loft-r0-0')
    expect(roundTripped.mesh.faces.map((f) => f.id)).toEqual(
      expected.mesh.faces.map((f) => f.id),
    )
    expect(roundTripped.mesh.vertices.map((v) => v.position)).toEqual(
      expected.mesh.vertices.map((v) => v.position),
    )

    expect(session.undo()).toBe(true)
    expect(session.document.parts).toHaveLength(0)
    expect(session.redo()).toBe(true)
    expect(findPart(session.document, 'part-loft-r0-0').mesh).toEqual(expected.mesh)
  })

  it('executeAsync parity + compact counts reconcile', async () => {
    const { session, api } = setup(createProject())
    const result = await api.executeAsync({
      ...batchOf([loftCommand()]),
      includeCompactResult: true,
    })
    expect(result).toMatchObject({
      ok: true,
      revision: 1,
      affected: { partIds: ['part-loft-r0-0'], faceIds: [] },
    })
    if (!result.ok || result.compact === undefined) throw new Error('expected compact')
    expect(result.compact.added.partCount).toBe(1)
    expect(result.compact.added.faceCount).toBe(6)
    expect(result.compact.faceDelta).toBe(6)
    expect(findPart(session.document, 'part-loft-r0-0')).toBeDefined()
  })
})

// --- GLB decode (pattern from sweepProfile.test.ts) ---------------------------
class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data)
    this.width = width; this.height = height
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

interface GlbData {
  meshCount: number
  positions: Vec3[]
  triangles: Array<[Vec3, Vec3, Vec3]>
  indexCount: number
}

async function glbData(doc: ProjectDocument): Promise<GlbData> {
  const bytes = new Uint8Array(await exportProjectGlb(doc))
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  const jsonLen = view.getUint32(12, true)
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)).replace(/\0+$/u, ''))
  const binStart = 20 + jsonLen + 8
  const readAccessor = (accessorIndex: number): Vec3[] => {
    const accessor = json.accessors[accessorIndex]
    const bv = json.bufferViews[accessor.bufferView]
    const base = binStart + (bv.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
    const stride = bv.byteStride ?? 12
    const out: Vec3[] = []
    for (let i = 0; i < accessor.count; i += 1) {
      out.push({
        x: view.getFloat32(base + i * stride, true),
        y: view.getFloat32(base + i * stride + 4, true),
        z: view.getFloat32(base + i * stride + 8, true),
      })
    }
    return out
  }
  const readIndices = (accessorIndex: number): number[] => {
    const accessor = json.accessors[accessorIndex]
    const bv = json.bufferViews[accessor.bufferView]
    const base = binStart + (bv.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
    const out: number[] = []
    const size = accessor.componentType === 5123 ? 2 : 4
    for (let i = 0; i < accessor.count; i += 1) {
      out.push(size === 2 ? view.getUint16(base + i * 2, true) : view.getUint32(base + i * 4, true))
    }
    return out
  }
  const positions: Vec3[] = []
  const triangles: Array<[Vec3, Vec3, Vec3]> = []
  let indexCount = 0
  for (const mesh of json.meshes ?? []) {
    for (const prim of mesh.primitives ?? []) {
      const verts = readAccessor(prim.attributes.POSITION)
      const indices = prim.indices !== undefined ? readIndices(prim.indices) : verts.map((_, i) => i)
      indexCount += indices.length
      for (let i = 0; i < indices.length; i += 3) {
        triangles.push([verts[indices[i]], verts[indices[i + 1]], verts[indices[i + 2]]])
      }
      positions.push(...verts)
    }
  }
  return { meshCount: (json.meshes ?? []).length, positions, triangles, indexCount }
}

function hasTriangleWithVertices(triangles: GlbData['triangles'], expected: Vec3[]): boolean {
  const key = (p: Vec3) => `${p.x.toFixed(4)},${p.y.toFixed(4)},${p.z.toFixed(4)}`
  const want = expected.map(key).sort().join('|')
  return triangles.some((tri) => tri.map(key).sort().join('|') === want)
}

describe('loft-profile GLB export demo', () => {
  it('demo roof: closed shell, exact triangle count, fan diagonal a-c', async () => {
    const { session, api } = setup(createProject())
    expect(api.execute(batchOf([loftCommand()])).ok).toBe(true)
    const glb = await glbData(session.document)
    expect(glb.meshCount).toBe(1)
    // 4 band quads * 2 tris + 2 quad caps * 2 tris (fan) = 12 triangles.
    expect(glb.triangles).toHaveLength(12)
    expect(glb.indexCount).toBe(36)
    // Every exported vertex lies within the station bounds box.
    for (const p of glb.positions) {
      expect(p.x).toBeGreaterThanOrEqual(-2.001)
      expect(p.x).toBeLessThanOrEqual(2.001)
      expect(p.y).toBeGreaterThanOrEqual(-1.501)
      expect(p.y).toBeLessThanOrEqual(1.501)
      expect(p.z).toBeGreaterThanOrEqual(-0.001)
      expect(p.z).toBeLessThanOrEqual(2.001)
    }
    // Documented split: band-0-0 loop [a=(0,0), d=(0,1), c=(1,1), b=(1,0)]
    // (ring,point indices) fan-triangulates along diagonal a-c, giving
    // triangles (a,d,c) and (a,c,b).
    const a = { x: -2, y: -1.5, z: 0 }
    const d = { x: 2, y: -1.5, z: 0 }
    const c = { x: 1.5, y: -1, z: 2 }
    const b = { x: -1.5, y: -1, z: 2 }
    expect(hasTriangleWithVertices(glb.triangles, [a, d, c])).toBe(true)
    expect(hasTriangleWithVertices(glb.triangles, [a, c, b])).toBe(true)
  })
})
