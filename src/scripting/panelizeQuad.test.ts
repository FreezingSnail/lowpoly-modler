import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createGroup,
  createPart,
  createProject,
  type PartRecord,
  type ProjectDocument,
  type Vec3,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createLiveEditorApi } from './liveEditorApi'
import { validateEditBatch } from './editDsl'

function setup(document: ProjectDocument, lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api }
}

const batch = (baseRevision: number, commands: unknown[]) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((c) => c.id === partId)
  if (!part) throw new Error(`missing part ${partId}`)
  return part
}

function boxDocument(): ProjectDocument {
  const part = createPrimitivePart({
    id: 'part-box',
    name: 'Box',
    kind: 'box',
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
  })
  return createProject({ id: 'project-g05', name: 'G05', parts: [part] })
}

function panelize(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'panelize-quad',
    partId: 'part-box',
    faceId: 'part-box-face-top',
    groupId: 'panels-1',
    rows: 2,
    columns: 3,
    gap: 0.25,
    thickness: 0.1,
    ...over,
  }
}

function bilinear(corners: readonly Vec3[], s: number, t: number): Vec3 {
  const [c0, c1, c2, c3] = corners
  const lerp = (a: Vec3, b: Vec3, u: number): Vec3 => ({
    x: a.x + (b.x - a.x) * u,
    y: a.y + (b.y - a.y) * u,
    z: a.z + (b.z - a.z) * u,
  })
  const bottom = lerp(c0, c1, s)
  const top = lerp(c3, c2, s)
  return lerp(bottom, top, t)
}

describe('panelize-quad (G05)', () => {
  it('demo: 2x3 raised grid creates six independent plates in a new group; source untouched', () => {
    const start = boxDocument()
    const sourcePart = start.parts[0]
    const sourceMeshJson = JSON.stringify(sourcePart.mesh)
    const { session, api } = setup(start)
    const r = api.execute(batch(0, [panelize()]))
    expect(r.ok).toBe(true)

    const doc = session.document
    const group = doc.groups.find((g) => g.id === 'panels-1')!
    expect(group).toBeDefined()
    expect(group.parentGroupId).toBe(sourcePart.parentGroupId)
    // Group carries the source part transform so plate-local coords land
    // exactly on the source placement.
    expect(group.position).toEqual(sourcePart.position)
    expect(group.rotation).toEqual(sourcePart.rotation)

    const plates = doc.parts.filter((p) => p.parentGroupId === 'panels-1')
    expect(plates.map((p) => p.id)).toEqual([
      'panels-1-plate-r0c0',
      'panels-1-plate-r0c1',
      'panels-1-plate-r0c2',
      'panels-1-plate-r1c0',
      'panels-1-plate-r1c1',
      'panels-1-plate-r1c2',
    ])
    for (const plate of plates) {
      expect(plate.mesh.vertices).toHaveLength(8)
      expect(plate.mesh.faces).toHaveLength(6)
    }

    // Source mesh byte-identical and record identity preserved.
    expect(findPart(doc, 'part-box')).toBe(sourcePart)
    expect(JSON.stringify(findPart(doc, 'part-box').mesh)).toBe(sourceMeshJson)

    // Plate r0c0 bottom corners sit at the bilinear inset rect; top ring
    // raised along the face normal (+Y for the box top) by thickness.
    const face = sourcePart.mesh.faces.find((f) => f.id === 'part-box-face-top')!
    const byId = new Map(sourcePart.mesh.vertices.map((v) => [v.id, v.position] as const))
    const corners = face.vertexIds.map((id) => byId.get(id)!) as Vec3[]
    const s0 = 0.25 / 3
    const s1 = 1 / 3 - 0.25 / 3
    const t0 = 0.25 / 2
    const t1 = 1 / 2 - 0.25 / 2
    const plate = findPart(doc, 'panels-1-plate-r0c0')
    const expectedBottom = [
      bilinear(corners, s0, t0),
      bilinear(corners, s1, t0),
      bilinear(corners, s1, t1),
      bilinear(corners, s0, t1),
    ]
    const bottom = plate.mesh.vertices.filter((v) => v.id.includes('-vertex-bottom-'))
    expect(bottom).toHaveLength(4)
    bottom.forEach((vertex, j) => {
      expect(vertex.position.x).toBeCloseTo(expectedBottom[j].x, 9)
      expect(vertex.position.y).toBeCloseTo(expectedBottom[j].y, 9)
      expect(vertex.position.z).toBeCloseTo(expectedBottom[j].z, 9)
    })
    const top = plate.mesh.vertices.filter((v) => v.id.includes('-vertex-top-'))
    top.forEach((vertex, j) => {
      expect(vertex.position.y).toBeCloseTo(expectedBottom[j].y + 0.1, 9)
    })
  })

  it('rejects a warped (non-planar) quad atomically', () => {
    const warped = createPart({
      id: 'part-warp',
      name: 'Warp',
      transform: {
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: {
        vertices: [
          { id: 'w0', position: { x: 0, y: 0, z: 0 } },
          { id: 'w1', position: { x: 1, y: 0, z: 0 } },
          { id: 'w2', position: { x: 1, y: 1, z: 0.5 } },
          { id: 'w3', position: { x: 0, y: 1, z: 0 } },
        ],
        faces: [{
          id: 'w-face',
          vertexIds: ['w0', 'w1', 'w2', 'w3'],
          baseColor: [200, 30, 30, 255],
          textureId: null,
          slot: null,
          uvs: null,
        }],
      },
    })
    const start = createProject({ parts: [warped] })
    const { session, api } = setup(start)
    const r = api.execute(batch(0, [{
      type: 'panelize-quad', partId: 'part-warp', faceId: 'w-face',
      groupId: 'panels-w', rows: 1, columns: 1, gap: 0, thickness: 0.1,
    }]))
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.issues).toContainEqual(
        expect.objectContaining({ code: 'invalid-panel-quad', field: 'faceId' }),
      )
    }
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
  })

  it('rejects impossible gaps and out-of-range grids at validation', () => {
    expect(
      validateEditBatch(batch(0, [panelize({ gap: 0.5 })])),
    ).toContainEqual(expect.objectContaining({ code: 'invalid-panel-gap', field: 'gap' }))
    expect(
      validateEditBatch(batch(0, [panelize({ gap: -0.1 })])),
    ).toContainEqual(expect.objectContaining({ code: 'invalid-panel-gap', field: 'gap' }))
    expect(
      validateEditBatch(batch(0, [panelize({ rows: 0 })])),
    ).toContainEqual(expect.objectContaining({ code: 'invalid-panel-grid', field: 'rows' }))
    expect(
      validateEditBatch(batch(0, [panelize({ columns: 65 })])),
    ).toContainEqual(expect.objectContaining({ code: 'invalid-panel-grid', field: 'columns' }))
    expect(
      validateEditBatch(batch(0, [panelize({ thickness: -1 })])),
    ).toContainEqual(expect.objectContaining({ code: 'invalid-panel-thickness', field: 'thickness' }))
  })

  it('rejects locked source and duplicate output group atomically', () => {
    const locked = setup(boxDocument(), ['part-box'])
    const lockedResult = locked.api.execute(batch(0, [panelize()]))
    expect(lockedResult.ok).toBe(false)
    if (!lockedResult.ok) {
      expect(lockedResult.issues).toContainEqual(
        expect.objectContaining({ code: 'part-locked', field: 'partId' }),
      )
    }

    const start = boxDocument()
    const taken = createProject({
      groups: [createGroup({ id: 'panels-1', name: 'Taken' })],
      parts: start.parts,
    })
    const dup = setup(taken)
    const dupResult = dup.api.execute(batch(0, [panelize()]))
    expect(dupResult.ok).toBe(false)
    if (!dupResult.ok) {
      expect(dupResult.issues).toContainEqual(
        expect.objectContaining({ code: 'duplicate-id', field: 'groupId' }),
      )
    }
    expect(dup.session.document).toBe(taken)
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
