import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type Face,
  type Rgba,
  type TextureRecord,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createLiveEditorApi } from './liveEditorApi'
import { validateEditBatch } from './editDsl'
import { SMOOTH_PART_DECLARATION } from './editBatchDeclarations'
import { MAX_SMOOTH_ITERATIONS, MAX_SMOOTH_WORK_PER_BATCH } from '../editor/procedural/smoothPart'

type Session = EditorSession

function sheetTexture(): TextureRecord {
  return {
    id: 'img-tex',
    ownerPartId: 'part-sheet',
    width: 64,
    height: 64,
    pixels: new Uint8Array(64 * 64 * 4).fill(255),
    kind: 'imported',
    source: {
      name: 'sheet.png',
      uri: null,
      mimeType: 'image/png',
      width: 64,
      height: 64,
      wrap: 'clamp',
    },
  }
}

/** 5x5 gridded sheet in XZ, centre bump y=2 falling to 0 at manhattan 2. */
function sheetDocument(options: { shuffle?: boolean; huge?: boolean } = {}) {
  let vertices = Array.from({ length: 25 }, (_, i) => {
    const r = Math.floor(i / 5)
    const c = i % 5
    const manhattan = Math.abs(c - 2) + Math.abs(r - 2)
    return {
      id: `v-${r}-${c}`,
      position: {
        x: options.huge ? 1e308 : c - 2,
        y: options.huge ? 1e308 : Math.max(0, 2 - manhattan),
        z: r - 2,
      },
    }
  })
  if (options.shuffle) vertices = [...vertices].reverse()
  const faces: Face[] = []
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      const mapped = r === 3 && c === 3
      faces.push({
        id: `face-${r}-${c}`,
        vertexIds: [`v-${r}-${c}`, `v-${r}-${c + 1}`, `v-${r + 1}-${c + 1}`, `v-${r + 1}-${c}`],
        baseColor: [160, 140, 120, 255] as Rgba,
        materialId: 'mat-red',
        smoothShading: r === 3 && c === 3 ? true : undefined,
        ...(mapped
          ? {
              textureId: 'img-tex',
              slot: 0,
              uvs: [
                { u: 0, v: 0 },
                { u: 0.1, v: 0 },
                { u: 0.1, v: 0.1 },
                { u: 0, v: 0.1 },
              ],
            }
          : { textureId: null, slot: null, uvs: null }),
      })
    }
  }
  const part = createPart({ id: 'part-sheet', name: 'Sheet', mesh: { vertices, faces } })
  return createProject({
    id: 'project-m04',
    name: 'M04',
    parts: [part],
    textures: [sheetTexture()],
    materials: [{ id: 'mat-red', name: 'Red', color: [200, 30, 90, 255] as Rgba }],
  })
}

function sheetSetup(options: Parameters<typeof sheetDocument>[0] = {}, lockedPartIds: string[] = []) {
  const doc = sheetDocument(options)
  const session = new EditorSession(doc)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api, start: doc }
}

const batchOf = (commands: unknown[], over: Record<string, unknown> = {}) => ({
  dslVersion: 1,
  baseRevision: 0,
  commands,
  ...over,
})

const smooth = (over: Record<string, unknown> = {}) => ({
  type: 'smooth-part',
  partId: 'part-sheet',
  iterations: 1,
  strength: 1,
  ...over,
})

function partOf(session: Session, partId = 'part-sheet') {
  return session.document.parts.find((candidate) => candidate.id === partId)!
}

function vertexOf(session: Session, id: string) {
  return partOf(session).mesh.vertices.find((vertex) => vertex.id === id)!
}

describe('smooth-part (M04)', () => {
  it('demo: reduces the centre bump of the gridded sheet, four sides fixed, one undo', () => {
    const { session, api } = sheetSetup()
    const beforePart = partOf(session)
    const beforeVertices = beforePart.mesh.vertices
    const beforePositions = beforeVertices.map((vertex) => ({ ...vertex.position }))
    const beforeFaces = beforePart.mesh.faces
    expect(vertexOf(session, 'v-2-2').position.y).toBe(2)

    const result = api.execute(batchOf([smooth()]))
    expect(result.ok).toBe(true)

    const afterPart = partOf(session)
    // Centre bump 2 -> 1 (average of four y=1 neighbours); orthogonal
    // neighbours 1 -> 0.5; diagonals 0 -> 0.5.
    expect(vertexOf(session, 'v-2-2').position).toEqual({ x: 0, y: 1, z: 0 })
    expect(vertexOf(session, 'v-2-3').position).toEqual({ x: 1, y: 0.5, z: 0 })
    expect(vertexOf(session, 'v-1-1').position).toEqual({ x: -1, y: 0.5, z: -1 })
    // Four sides fixed: every border vertex keeps its exact object.
    for (const vertex of afterPart.mesh.vertices) {
      const [, rs, cs] = vertex.id.match(/^v-(\d)-(\d)$/)!
      const r = Number(rs)
      const c = Number(cs)
      if (r === 0 || r === 4 || c === 0 || c === 4) {
        const before = beforeVertices.find((candidate) => candidate.id === vertex.id)!
        expect(vertex).toBe(before)
        expect(vertex.position).toEqual(before.position)
      }
    }
    // Vertex ids/order correspondence retained by index.
    expect(afterPart.mesh.vertices.map((vertex) => vertex.id)).toEqual(
      beforeVertices.map((vertex) => vertex.id),
    )
    // Faces array, ids, UVs, texture/slot, material and smoothShading all
    // preserved: face shading is independent of position relaxation.
    expect(afterPart.mesh.faces).toBe(beforeFaces)
    expect(afterPart.mesh.faces).toEqual(beforeFaces)
    const mapped = afterPart.mesh.faces.find((face) => face.id === 'face-3-3')!
    expect(mapped.textureId).toBe('img-tex')
    expect(mapped.materialId).toBe('mat-red')
    expect(mapped.smoothShading).toBe(true)
    expect(session.document.textures.map((texture) => texture.id)).toEqual(['img-tex'])

    if (result.ok) {
      expect(result.affected.partIds).toEqual(['part-sheet'])
      // Moved vertices are the interior 3x3 in mesh order.
      const interior: string[] = []
      for (let r = 1; r <= 3; r += 1) for (let c = 1; c <= 3; c += 1) interior.push(`v-${r}-${c}`)
      expect(result.affected.vertexIds).toEqual(interior)
      const movedIds = new Set(interior)
      expect(result.affected.faceIds).toEqual(
        beforeFaces.filter((face) => face.vertexIds.some((id) => movedIds.has(id))).map((face) => face.id),
      )
    }

    console.log(
      `demo M04: centre bump y=2 -> ${vertexOf(session, 'v-2-2').position.y}; ` +
      `border v-0-0 ${JSON.stringify(beforePositions[0])} -> ${JSON.stringify(vertexOf(session, 'v-0-0').position)}`,
    )

    expect(session.undo()).toBe(true)
    expect(partOf(session).mesh.vertices.map((vertex) => ({ ...vertex.position }))).toEqual(beforePositions)
    expect(session.canUndo).toBe(false)
  })

  it('shuffled vertex storage gives identical per-id results', () => {
    const base = sheetSetup()
    expect(base.api.execute(batchOf([smooth({ iterations: 2 })])).ok).toBe(true)
    const expected = new Map(
      partOf(base.session).mesh.vertices.map((vertex) => [vertex.id, { ...vertex.position }]),
    )
    const shuffled = sheetSetup({ shuffle: true })
    expect(shuffled.api.execute(batchOf([smooth({ iterations: 2 })])).ok).toBe(true)
    for (const vertex of partOf(shuffled.session).mesh.vertices) {
      expect({ ...vertex.position }).toEqual(expected.get(vertex.id))
    }
  })

  it('acts in part-local space: parent, pivot and transform are preserved', () => {
    const base = sheetDocument()
    const group = createGroup({
      id: 'grp',
      name: 'Grp',
      transform: {
        position: { x: 100, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 2, y: 2, z: 2 },
        pivot: { x: 0, y: 0, z: 0 },
      },
    })
    const part = {
      ...base.parts[0],
      parentGroupId: 'grp',
      position: { x: 10, y: 20, z: 30 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 3, y: 1, z: 1 },
      pivot: { x: 1, y: 2, z: 3 },
    }
    const doc = { ...base, groups: [group], parts: [part] }
    const session = new EditorSession(doc)
    const api = createLiveEditorApi({ session })
    expect(api.execute(batchOf([smooth()])).ok).toBe(true)
    const after = partOf(session)
    expect(vertexOf(session, 'v-2-2').position).toEqual({ x: 0, y: 1, z: 0 })
    expect(after.parentGroupId).toBe('grp')
    expect(after.position).toEqual({ x: 10, y: 20, z: 30 })
    expect(after.rotation).toEqual({ x: 0, y: 0, z: 0, w: 1 })
    expect(after.scale).toEqual({ x: 3, y: 1, z: 1 })
    expect(after.pivot).toEqual({ x: 1, y: 2, z: 3 })
  })

  it('zero strength and a closed box with no movable centre are exact no-ops', () => {
    const zero = sheetSetup()
    const result = zero.api.execute(batchOf([smooth({ strength: 0, iterations: 16 })]))
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.revision).toBe(0)
    expect(zero.session.document).toBe(zero.start)
    expect(zero.session.canUndo).toBe(false)

    // A box is a closed mesh: no boundary edges, corners average their
    // three neighbours and do move; a single isolated vertex part with
    // no faces has no neighbours and stays put.
    const lone = createPrimitivePart({
      id: 'part-lone',
      name: 'Lone',
      kind: 'plane',
      transform: createIdentityTransform(),
    })
    // Plane corners are boundary-pinned, so the whole primitive is a no-op.
    const loneDoc = createProject({ id: 'project-m04-plane', name: 'Plane', parts: [lone] })
    const loneSession = new EditorSession(loneDoc)
    const loneApi = createLiveEditorApi({ session: loneSession })
    const loneResult = loneApi.execute(batchOf([{
      type: 'smooth-part',
      partId: 'part-lone',
      iterations: 4,
      strength: 1,
    }]))
    expect(loneResult.ok).toBe(true)
    expect(loneSession.document).toBe(loneDoc)
    expect(loneSession.canUndo).toBe(false)
  })

  it('maximum iterations run on the sheet', () => {
    const { session, api } = sheetSetup()
    expect(api.execute(batchOf([smooth({ iterations: MAX_SMOOTH_ITERATIONS })])).ok).toBe(true)
    expect(vertexOf(session, 'v-2-2').position.y).toBeLessThan(1)
    expect(vertexOf(session, 'v-0-0').position).toEqual({ x: -2, y: 0, z: -2 })
  })

  it('rejects invalid strength, iterations and regions at validation with stable codes', () => {
    for (const strength of [Number.NaN, Number.POSITIVE_INFINITY, -0.1, 1.1, '1']) {
      const issues = validateEditBatch(batchOf([smooth({ strength })]))
      expect(
        issues.some((i) => i.code === 'invalid-smooth-strength' && i.field === 'strength'),
        String(strength),
      ).toBe(true)
    }
    for (const iterations of [0, 17, 1.5, '2', Number.NaN]) {
      const issues = validateEditBatch(batchOf([smooth({ iterations })]))
      expect(
        issues.some((i) => i.code === 'invalid-smooth-iterations' && i.field === 'iterations'),
        String(iterations),
      ).toBe(true)
    }
    const missingStrength: Record<string, unknown> = { ...smooth() }
    delete missingStrength.strength
    expect(
      validateEditBatch(batchOf([missingStrength])).some(
        (i) => i.code === 'missing-field' && i.field === 'strength',
      ),
    ).toBe(true)
    const missingIterations: Record<string, unknown> = { ...smooth() }
    delete missingIterations.iterations
    expect(
      validateEditBatch(batchOf([missingIterations])).some(
        (i) => i.code === 'missing-field' && i.field === 'iterations',
      ),
    ).toBe(true)
    const badRegions: Array<{ region: unknown; path: string }> = [
      { region: { axis: 'z', min: 1, max: 1 }, path: 'commands[0].region.max' },
      { region: { axis: 'z', min: -1, max: 1, falloff: 2 }, path: 'commands[0].region.falloff' },
      { region: { axis: 'w', min: -1, max: 1 }, path: 'commands[0].region.axis' },
      { region: { axis: 'z', max: 1 }, path: 'commands[0].region.min' },
      { region: { axis: 'z', min: -1, max: 1, extra: 1 }, path: 'commands[0].region.extra' },
    ]
    for (const { region, path } of badRegions) {
      const issues = validateEditBatch(batchOf([smooth({ region })]))
      expect(
        issues.some((i) => i.code === 'invalid-smooth-region' && i.path === path),
        path,
      ).toBe(true)
    }
    expect(validateEditBatch(batchOf([smooth({ strength: 0, iterations: 16 })]))).toEqual([])
    expect(validateEditBatch(batchOf([smooth({ strength: 1, iterations: 1 })]))).toEqual([])
  })

  it('region pins vertices outside the falloff band', () => {
    const { session, api } = sheetSetup()
    const result = api.execute(batchOf([smooth({
      region: { axis: 'z', min: -0.5, max: 0.5, falloff: 0 },
    })]))
    expect(result.ok).toBe(true)
    expect(vertexOf(session, 'v-2-2').position.y).toBe(1)
    // Diagonals at z=±1 are region-pinned.
    expect(vertexOf(session, 'v-1-1').position).toEqual({ x: -1, y: 0, z: -1 })
    expect(vertexOf(session, 'v-3-3').position).toEqual({ x: 1, y: 0, z: 1 })
    if (result.ok) {
      expect(result.affected.vertexIds).toEqual(['v-2-1', 'v-2-2', 'v-2-3'])
    }
  })

  it('locked, unknown and stale targets reject atomically', () => {
    const locked = sheetSetup({}, ['part-sheet'])
    expect(locked.api.execute(batchOf([smooth()])).ok).toBe(false)
    expect(locked.session.document).toBe(locked.start)

    const { session, api, start } = sheetSetup()
    const unknown = api.execute(batchOf([smooth({ partId: 'part-nope' })]))
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) {
      expect(unknown.issues).toContainEqual(expect.objectContaining({ code: 'unknown-part' }))
    }
    const stale = api.execute({ ...batchOf([smooth()]), baseRevision: 99 })
    expect(stale.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('a face referencing an unknown vertex rejects as invalid topology', () => {
    const { session, api } = sheetSetup()
    // The session validates documents at construction, so inject the
    // corrupt face afterwards to exercise the planner topology guard.
    const mutablePart = partOf(session) as unknown as { mesh: { faces: Face[] } }
    mutablePart.mesh.faces = [
      ...mutablePart.mesh.faces,
      {
        id: 'face-ghost',
        vertexIds: ['v-0-0', 'v-ghost', 'v-1-1'],
        baseColor: [160, 140, 120, 255] as Rgba,
        textureId: null,
        slot: null,
        uvs: null,
      },
    ]
    const start = session.document
    const result = api.execute(batchOf([smooth()]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: 'invalid-topology', field: 'partId' }),
      )
    }
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('an overflowing neighbour sum rejects atomically and rolls back the batch', () => {
    const { session, api, start } = sheetSetup({ huge: true })
    const beforeFaces = partOf(session).mesh.faces
    const result = api.execute(batchOf([
      { type: 'transform-part', partId: 'part-sheet', position: { x: 5, y: 0, z: 0 } },
      smooth(),
    ]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: 'collapsed-geometry', field: 'strength' }),
      )
    }
    expect(session.document).toBe(start)
    expect(partOf(session).mesh.faces).toBe(beforeFaces)
    expect(session.canUndo).toBe(false)
  })

  it('work over the cumulative cap rejects before publishing; repeated commands accumulate', () => {
    const { session, api, start } = sheetSetup()
    // 5x5 sheet: 25 vertices, 40 edges -> 80 entries; 16 passes = 1680 work.
    // 20 identical commands: 19 * 1680 = 31920 fits, the 20th exceeds 32768.
    expect(MAX_SMOOTH_WORK_PER_BATCH).toBe(32768)
    const commands = Array.from({ length: 20 }, () => smooth({ iterations: 16 }))
    const result = api.execute(batchOf(commands))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: 'expansion-budget-exceeded', field: 'iterations' }),
      )
      expect(result.issues[0].path).toBe('commands[19].iterations')
    }
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('declaration pins the smooth fields', () => {
    expect(SMOOTH_PART_DECLARATION.schemaName).toBe('smoothPart')
    const fields = new Map(SMOOTH_PART_DECLARATION.fields.map((f) => [f.name, f]))
    expect(fields.get('strength')?.required).toBe(true)
    expect(fields.get('strength')?.kind).toBe('number')
    expect(fields.get('strength')?.minimum).toBe(0)
    expect(fields.get('strength')?.maximum).toBe(1)
    expect(fields.get('iterations')?.required).toBe(true)
    expect(fields.get('iterations')?.kind).toBe('integer')
    expect(fields.get('iterations')?.minimum).toBe(1)
    expect(fields.get('iterations')?.maximum).toBe(16)
    expect(fields.get('region')?.required).toBe(false)
    expect(fields.get('partId')?.required).toBe(true)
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
      out[offset + 1] = this.signature
      out[offset + 2] = 80
      out[offset + 3] = 255
    }
  }
  dispose(): void {}
  forceContextLoss(): void {}
}

describe('smooth-part preview (M04 audit)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('previews without touching the session, commits with its digest once', async () => {
    const { session, start } = sheetSetup()
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
        return {}
      },
    })
    const renderer = new StubRenderer()
    const api = createLiveEditorApi({
      session,
      renderOptions: {
        rendererFactory: () => renderer as unknown as THREE.WebGLRenderer,
      },
    })
    const preview = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      previewBatch: batchOf([smooth()]),
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(renderer.partIds.has('part-sheet')).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    const mismatch = api.execute({
      ...batchOf([smooth({ strength: 0.5 })]),
      previewDigest: preview.previewDigest,
    })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(start)

    const committed = api.execute({ ...batchOf([smooth()]), previewDigest: preview.previewDigest })
    expect(committed.ok).toBe(true)
    expect(vertexOf(session, 'v-2-2').position).toEqual({ x: 0, y: 1, z: 0 })
  })
})
