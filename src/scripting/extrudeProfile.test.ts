import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createGroup,
  createProject,
  type Mesh,
  type PartRecord,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import {
  createExtrudeMesh,
  type SweepSectionPoint,
} from '../editor/primitives'
import { createLiveEditorApi } from './liveEditorApi'
import { validateEditBatch } from './editDsl'

// CCW five-point wing outline (positive signed area in (x, y)).
const WING: SweepSectionPoint[] = [
  { x: 0, y: 0 },
  { x: 2, y: 0.3 },
  { x: 3, y: 1 },
  { x: 1, y: 1.6 },
  { x: -0.5, y: 0.8 },
]
// Bow-tie (figure-8, asymmetric so signed area ≠ 0): the first and
// third edges cross near (1, 0.67).
const BOW_TIE: SweepSectionPoint[] = [
  { x: 0, y: 0 },
  { x: 3, y: 2 },
  { x: 3, y: 0 },
  { x: 0, y: 1 },
]

function signedVolume(mesh: Mesh): number {
  const byId = new Map(mesh.vertices.map((v) => [v.id, v.position] as const))
  let volume = 0
  for (const face of mesh.faces) {
    const pts = face.vertexIds.map((id) => byId.get(id)!)
    for (let i = 1; i < pts.length - 1; i += 1) {
      const a = pts[0]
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

function outlineArea(points: SweepSectionPoint[]): number {
  let twice = 0
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]
    const b = points[(i + 1) % points.length]
    twice += a.x * b.y - b.x * a.y
  }
  return twice / 2
}

type V3 = { x: number; y: number; z: number }
function subV(a: V3, b: V3): V3 { return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z } }
function addV(a: V3, b: V3): V3 { return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z } }
function scaleV(a: V3, s: number): V3 { return { x: a.x * s, y: a.y * s, z: a.z * s } }
function dotV(a: V3, b: V3): number { return a.x * b.x + a.y * b.y + a.z * b.z }
function crossV(a: V3, b: V3): V3 {
  return { x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x }
}
function normV(a: V3): V3 {
  const l = Math.hypot(a.x, a.y, a.z)
  return { x: a.x / l, y: a.y / l, z: a.z / l }
}
/** Independent section-axis frame: unit hint projected off the tangent, B = N x T. */
function hintFrame(offset: V3, hint: V3): { tangent: V3; normal: V3; binormal: V3 } {
  const tangent = normV(offset)
  const normal = normV(subV(hint, scaleV(tangent, dotV(hint, tangent))))
  return { tangent, normal, binormal: crossV(normal, tangent) }
}
function expectManifold(mesh: Mesh): void {
  const uses = new Map<string, number>()
  for (const face of mesh.faces) {
    const ids = face.vertexIds
    for (let i = 0; i < ids.length; i += 1) {
      const key = [ids[i], ids[(i + 1) % ids.length]].sort().join('|')
      uses.set(key, (uses.get(key) ?? 0) + 1)
    }
  }
  for (const [key, count] of uses) expect(count, key).toBe(2)
}

describe('createExtrudeMesh builder (G04)', () => {
  it('extrudes a five-point wing outline into a capped two-station sweep', () => {
    const mesh = createExtrudeMesh({
      idPrefix: 'wing1',
      outline: WING,
      offset: { x: 0, y: 0, z: 2 },
    })
    expect(mesh.vertices).toHaveLength(10)
    expect(mesh.faces).toHaveLength(7)
    expect(mesh.faces.map((f) => f.id)).toContain('wing1-face-cap-start')
    expect(mesh.faces.map((f) => f.id)).toContain('wing1-face-cap-end')
    // Sweep frame for +Z extrusion: N=+X, B=-Y (documented convention).
    const ring0 = mesh.vertices.filter((v) => v.id.includes('-vertex-ring-0-'))
    const ring1 = mesh.vertices.filter((v) => v.id.includes('-vertex-ring-1-'))
    ring0.forEach((vertex, j) => {
      expect(vertex.position).toEqual({ x: WING[j].x, y: 0 - WING[j].y, z: 0 })
    })
    ring1.forEach((vertex, j) => {
      expect(vertex.position).toEqual({ x: WING[j].x, y: 0 - WING[j].y, z: 2 })
    })
    expect(signedVolume(mesh)).toBeCloseTo(outlineArea(WING) * 2, 9)
  })

  it('reverse winding flips volume consistently and stays capped', () => {
    const reversed = [...WING].reverse()
    const mesh = createExtrudeMesh({
      idPrefix: 'wing2',
      outline: reversed,
      offset: { x: 0, y: 0, z: 2 },
    })
    expect(mesh.faces).toHaveLength(7)
    expect(signedVolume(mesh)).toBeCloseTo(-outlineArea(WING) * 2, 9)
  })

  it('rejects bow-tie outlines and zero offsets in the builder', () => {
    expect(() =>
      createExtrudeMesh({ idPrefix: 'bad', outline: BOW_TIE, offset: { x: 0, y: 0, z: 1 } }),
    ).toThrow(/self-intersect/)
    expect(() =>
      createExtrudeMesh({ idPrefix: 'bad', outline: WING, offset: { x: 0, y: 0, z: 0 } }),
    ).toThrow(/nonzero/)
  })
})

describe('createExtrudeMesh sectionAxis hint (VUB.2)', () => {
  const cases: Array<{ offset: V3; hint: V3 }> = [
    { offset: { x: 2, y: 0, z: 0 }, hint: { x: 0, y: 1, z: 0 } },
    { offset: { x: -2, y: 0, z: 0 }, hint: { x: 0, y: 0, z: 1 } },
    { offset: { x: 0, y: 2, z: 0 }, hint: { x: 0, y: 0, z: 1 } },
    { offset: { x: 0, y: -2, z: 0 }, hint: { x: 1, y: 0, z: 0 } },
    { offset: { x: 0, y: 0, z: 2 }, hint: { x: 0, y: 1, z: 0 } },
    { offset: { x: 0, y: 0, z: -2 }, hint: { x: 1, y: 0, z: 0 } },
    { offset: { x: 1, y: 1, z: 1 }, hint: { x: 0, y: 0, z: 1 } },
  ]
  it('pins the planform frame on every positive/negative axis and an oblique offset', () => {
    cases.forEach(({ offset }, index) => {
      const hint = cases[index].hint
      const mesh = createExtrudeMesh({ idPrefix: 'wing', outline: WING, offset, sectionAxis: hint })
      const { normal, binormal } = hintFrame(offset, hint)
      const ring0 = mesh.vertices.filter((v) => v.id.includes('-vertex-ring-0-'))
      const ring1 = mesh.vertices.filter((v) => v.id.includes('-vertex-ring-1-'))
      ring0.forEach((vertex, j) => {
        const expected = addV(scaleV(normal, WING[j].x), scaleV(binormal, WING[j].y))
        expect(vertex.position.x).toBeCloseTo(expected.x, 9)
        expect(vertex.position.y).toBeCloseTo(expected.y, 9)
        expect(vertex.position.z).toBeCloseTo(expected.z, 9)
      })
      ring1.forEach((vertex, j) => {
        const expected = addV(offset, addV(scaleV(normal, WING[j].x), scaleV(binormal, WING[j].y)))
        expect(vertex.position.x).toBeCloseTo(expected.x, 9)
        expect(vertex.position.y).toBeCloseTo(expected.y, 9)
        expect(vertex.position.z).toBeCloseTo(expected.z, 9)
      })
      // Winding, caps and manifold shell unchanged by the hint.
      expect(mesh.faces).toHaveLength(7)
      expect(mesh.faces.map((f) => f.id)).toContain('wing-face-cap-start')
      expect(mesh.faces.map((f) => f.id)).toContain('wing-face-cap-end')
      expectManifold(mesh)
      const length = Math.hypot(offset.x, offset.y, offset.z)
      expect(signedVolume(mesh)).toBeCloseTo(outlineArea(WING) * length, 9)
    })
  })

  it('scaling the hint does not change the frame; omitted hint is byte-identical', () => {
    const a = createExtrudeMesh({
      idPrefix: 'wing', outline: WING, offset: { x: 0, y: 0, z: 2 }, sectionAxis: { x: 0, y: 1, z: 0 },
    })
    const b = createExtrudeMesh({
      idPrefix: 'wing', outline: WING, offset: { x: 0, y: 0, z: 2 }, sectionAxis: { x: 0, y: 7, z: 0 },
    })
    expect(b).toEqual(a)
    const legacy = createExtrudeMesh({ idPrefix: 'wing', outline: WING, offset: { x: 1, y: 1, z: 1 } })
    const explicit = createExtrudeMesh({ idPrefix: 'wing', outline: WING, offset: { x: 1, y: 1, z: 1 }, sectionAxis: undefined })
    expect(JSON.stringify(explicit)).toBe(JSON.stringify(legacy))
  })

  it('rejects zero, non-finite and offset-parallel hints in the builder', () => {
    const build = (sectionAxis: unknown) =>
      createExtrudeMesh({ idPrefix: 'bad', outline: WING, offset: { x: 0, y: 0, z: 2 }, sectionAxis: sectionAxis as V3 })
    expect(() => build({ x: 0, y: 0, z: 0 })).toThrow(/nonzero/)
    expect(() => build({ x: 0, y: 0, z: 1 })).toThrow(/parallel/)
    expect(() => build({ x: Number.NaN, y: 0, z: 1 })).toThrow(/finite/)
  })
})


function setup(document: ProjectDocument) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds: [] }),
  })
  return { session, api }
}

const batch = (baseRevision: number, commands: unknown[]) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

function extrude(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'extrude-profile',
    position: { x: 1, y: 2, z: 3 },
    outline: WING.map((p) => ({ ...p })),
    offset: { x: 0, y: 0, z: 2 },
    ...over,
  }
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((c) => c.id === partId)
  if (!part) throw new Error(`missing part ${partId}`)
  return part
}

describe('extrude-profile planner (G04)', () => {
  it('demo: wing outline extrudes to an editable capped part, one undo step', () => {
    const start = createProject({ groups: [createGroup({ id: 'g1', name: 'G' })] })
    const { session, api } = setup(start)
    const r = api.execute(batch(0, [extrude({
      name: 'Wing', baseColor: [10, 20, 30, 255], parentGroupId: 'g1',
    })]))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.affected.partIds).toEqual(['part-extrude-r0-0'])
    const part = findPart(session.document, 'part-extrude-r0-0')
    expect(part.name).toBe('Wing')
    expect(part.parentGroupId).toBe('g1')
    expect(part.position).toEqual({ x: 1, y: 2, z: 3 })
    expect(part.mesh.vertices).toHaveLength(10)
    expect(part.mesh.faces).toHaveLength(7)
    expect(part.mesh.faces[0].baseColor).toEqual([10, 20, 30, 255])
    expect(signedVolume(part.mesh)).toBeGreaterThan(0)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('bow-tie outline rejects at validation with self-intersecting-sweep-section', () => {
    const issues = validateEditBatch(batch(0, [extrude({
      outline: BOW_TIE.map((p) => ({ ...p })),
    })]))
    expect(issues).toContainEqual(
      expect.objectContaining({ code: 'self-intersecting-sweep-section', field: 'outline' }),
    )
    const { session, api } = setup(createProject())
    expect(api.execute(batch(0, [extrude({
      outline: BOW_TIE.map((p) => ({ ...p })),
    })])).ok).toBe(false)
    expect(session.revision).toBe(0)
    expect(session.document.parts).toEqual([])
  })

  it('zero offset rejects invalid-extrusion-offset', () => {
    const issues = validateEditBatch(batch(0, [extrude({ offset: { x: 0, y: 0, z: 0 } })]))
    expect(issues).toContainEqual(
      expect.objectContaining({ code: 'invalid-extrusion-offset', field: 'offset' }),
    )
  })

  it('sectionAxis hint validates and rejects at the hint field', () => {
    expect(validateEditBatch(batch(0, [extrude({ sectionAxis: { x: 0, y: 1, z: 0 } })]))).toEqual([])
    const cases: Array<[unknown, string]> = [
      [{ x: 0, y: 0, z: 1 }, 'commands[0].sectionAxis'],
      [{ x: 0, y: 0, z: 0 }, 'commands[0].sectionAxis'],
      [{ x: Number.NaN, y: 0, z: 1 }, 'commands[0].sectionAxis.x'],
      [{ x: 1, y: 0 }, 'commands[0].sectionAxis.z'],
      ['nope', 'commands[0].sectionAxis'],
    ]
    for (const [sectionAxis, path] of cases) {
      expect(
        validateEditBatch(batch(0, [extrude({ sectionAxis })])),
        JSON.stringify(sectionAxis),
      ).toContainEqual(
        expect.objectContaining({ code: 'invalid-section-axis', path, field: 'sectionAxis' }),
      )
    }
    expect(validateEditBatch(batch(0, [extrude({ sectionAxis: { x: 1, y: 0, z: 0, w: 0 } })])))
      .toContainEqual(
        expect.objectContaining({ code: 'unknown-field', path: 'commands[0].sectionAxis.w', field: 'sectionAxis' }),
      )
  })

  it('sectionAxis hint: apply matches the builder, mirrors the wing, one undo step', () => {
    const start = createProject({ groups: [createGroup({ id: 'g1', name: 'Wings' })] })
    const { session, api } = setup(start)
    const hint = { x: 0, y: 1, z: 0 }
    const offset = { x: 0, y: 0, z: 2 }
    const r = api.execute(batch(0, [
      extrude({ name: 'Right wing', parentGroupId: 'g1', sectionAxis: hint, offset }),
      { type: 'mirror-group', groupId: 'g1', axis: 'x', idPrefix: 'mir' },
    ]))
    expect(r.ok).toBe(true)
    const right = findPart(session.document, 'part-extrude-r0-0')
    expect(right.parentGroupId).toBe('g1')
    expect(right.position).toEqual({ x: 1, y: 2, z: 3 })
    // Preview parity: the committed mesh is exactly the builder output.
    expect(right.mesh).toEqual(createExtrudeMesh({
      idPrefix: 'part-extrude-r0-0',
      outline: WING,
      offset,
      sectionAxis: hint,
    }))
    const mirrored = findPart(session.document, 'mir-part-extrude-r0-0')
    mirrored.mesh.vertices.forEach((vertex, index) => {
      const source = right.mesh.vertices[index].position
      expect(vertex.position.x).toBeCloseTo(-source.x, 9)
      expect(vertex.position.y).toBeCloseTo(source.y, 9)
      expect(vertex.position.z).toBeCloseTo(source.z, 9)
    })
    expect(mirrored.position.x).toBeCloseTo(-right.position.x, 9)
    expect(mirrored.position.y).toBeCloseTo(right.position.y, 9)
    expect(mirrored.position.z).toBeCloseTo(right.position.z, 9)
    expect(mirrored.mesh.faces).toHaveLength(right.mesh.faces.length)
    expectManifold(mirrored.mesh)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })
})

// --- canvas stubs (pattern from sweepProfile.test.ts) ---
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
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected ${tag}`)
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
