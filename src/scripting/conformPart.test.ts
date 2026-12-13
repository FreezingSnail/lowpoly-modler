import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createPart,
  createProject,
  type Face,
  type Rgba,
  type TextureRecord,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createLiveEditorApi } from './liveEditorApi'
import { validateEditBatch } from './editDsl'
import { CONFORM_PART_DECLARATION } from './editBatchDeclarations'

type Session = EditorSession

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }

function panelTexture(): TextureRecord {
  return {
    id: 'img-tex',
    ownerPartId: 'part-panel',
    width: 64,
    height: 64,
    pixels: new Uint8Array(64 * 64 * 4).fill(255),
    kind: 'imported',
    source: {
      name: 'panel.png',
      uri: null,
      mimeType: 'image/png',
      width: 64,
      height: 64,
      wrap: 'clamp',
    },
  }
}

interface DemoOptions {
  panelZ?: (x: number) => number
}

/**
 * First failing example: source panel and curved target sit in
 * different transformed groups (source group at x=10 scale 2, target
 * group at x=12 scale 2), so the target in source space is shifted
 * +1 along x. Panel columns x=0,1,2 therefore land on target
 * columns x=-1,0,1 (z=-0.5, 0, -0.5). A far sheet at z=-3 sits
 * behind the curved target to prove nearest-hit wins.
 */
function demoDocument(options: DemoOptions = {}) {
  const panelZ = options.panelZ ?? (() => 2)
  const xs = [0, 1, 2]
  const ys = [-0.5, 0, 0.5]
  const vertices = xs.flatMap((x, xi) =>
    ys.map((y, yi) => ({
      id: `pv-${xi}-${yi}`,
      position: { x, y, z: panelZ(x) },
    })),
  )
  const faces: Face[] = []
  for (let xi = 0; xi + 1 < xs.length; xi += 1) {
    for (let yi = 0; yi + 1 < ys.length; yi += 1) {
      const mapped = xi === 1 && yi === 1
      faces.push({
        id: `pf-${xi}-${yi}`,
        vertexIds: [
          `pv-${xi}-${yi}`,
          `pv-${xi + 1}-${yi}`,
          `pv-${xi + 1}-${yi + 1}`,
          `pv-${xi}-${yi + 1}`,
        ],
        baseColor: [160, 140, 120, 255] as Rgba,
        materialId: 'mat-red',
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
  const panel = {
    ...createPart({ id: 'part-panel', name: 'Panel', mesh: { vertices, faces } }),
    parentGroupId: 'grp-source',
  }

  const targetGrid = (idPrefix: string, facePrefix: string, zAt: (x: number) => number) => {
    const txs = [-1, 0, 1]
    const tys = [-1, 1]
    const tVertices = txs.flatMap((x, xi) =>
      tys.map((y, yi) => ({
        id: `${idPrefix}-${xi}-${yi}`,
        position: { x, y, z: zAt(x) },
      })),
    )
    const tFaces = txs.slice(0, -1).map((_, xi) => ({
      id: `${facePrefix}-${xi}`,
      vertexIds: [
        `${idPrefix}-${xi}-0`,
        `${idPrefix}-${xi + 1}-0`,
        `${idPrefix}-${xi + 1}-1`,
        `${idPrefix}-${xi}-1`,
      ],
      baseColor: [120, 130, 200, 255] as Rgba,
      materialId: 'mat-red',
      textureId: null,
      slot: null,
      uvs: null,
    }))
    return { tVertices, tFaces }
  }
  const near = targetGrid('tv', 'tf', (x) => -0.5 * x * x)
  const far = targetGrid('fv', 'ff', () => -3)
  const curve = {
    ...createPart({
      id: 'part-curve',
      name: 'Curve',
      mesh: {
        vertices: [...near.tVertices, ...far.tVertices],
        faces: [...near.tFaces, ...far.tFaces],
      },
    }),
    parentGroupId: 'grp-target',
  }

  const grpSource = createGroup({
    id: 'grp-source',
    name: 'SourceGrp',
    transform: {
      position: { x: 10, y: 5, z: 0 },
      rotation: IDENTITY,
      scale: { x: 2, y: 2, z: 2 },
      pivot: { x: 0, y: 0, z: 0 },
    },
  })
  const grpTarget = createGroup({
    id: 'grp-target',
    name: 'TargetGrp',
    transform: {
      position: { x: 12, y: 5, z: 0 },
      rotation: IDENTITY,
      scale: { x: 2, y: 2, z: 2 },
      pivot: { x: 0, y: 0, z: 0 },
    },
  })
  return createProject({
    id: 'project-m07',
    name: 'M07',
    groups: [grpSource, grpTarget],
    parts: [panel, curve],
    textures: [panelTexture()],
    materials: [{ id: 'mat-red', name: 'Red', color: [200, 30, 90, 255] as Rgba }],
  })
}

function demoSetup(lockedPartIds: string[] = [], options: DemoOptions = {}) {
  const doc = demoDocument(options)
  const session = new EditorSession(doc)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api, start: doc }
}

/** Flat-grid target (quads) + small panel, no group transforms. */
function flatGridDocument(ny: number) {
  const nx = 51
  const vertices: Array<{ id: string; position: { x: number; y: number; z: number } }> = []
  for (let i = 0; i < nx; i += 1) {
    for (let j = 0; j < ny; j += 1) {
      vertices.push({ id: `tv-${i}-${j}`, position: { x: i - 25, y: j - (ny - 1) / 2, z: 0 } })
    }
  }
  const faces: Face[] = []
  for (let i = 0; i + 1 < nx; i += 1) {
    for (let j = 0; j + 1 < ny; j += 1) {
      faces.push({
        id: `tf-${i}-${j}`,
        vertexIds: [`tv-${i}-${j}`, `tv-${i + 1}-${j}`, `tv-${i + 1}-${j + 1}`, `tv-${i}-${j + 1}`],
        baseColor: [120, 130, 200, 255] as Rgba,
        materialId: null,
        textureId: null,
        slot: null,
        uvs: null,
      })
    }
  }
  const target = createPart({ id: 'part-curve', name: 'Curve', mesh: { vertices, faces } })
  const panelVertices = [-1, 0, 1].flatMap((x, xi) =>
    [-0.5, 0, 0.5].map((y, yi) => ({
      id: `pv-${xi}-${yi}`,
      position: { x, y, z: 2 },
    })),
  )
  const panel = createPart({
    id: 'part-panel',
    name: 'Panel',
    mesh: { vertices: panelVertices, faces: [] },
  })
  return createProject({ id: 'project-m07-flat', name: 'M07 flat', parts: [panel, target] })
}

const batchOf = (commands: unknown[], over: Record<string, unknown> = {}) => ({
  dslVersion: 1,
  baseRevision: 0,
  commands,
  ...over,
})

const conform = (over: Record<string, unknown> = {}) => ({
  type: 'conform-part',
  partId: 'part-panel',
  targetPartId: 'part-curve',
  axis: 'z',
  direction: -1,
  maxDistance: 5,
  ...over,
})

function partOf(session: Session, partId = 'part-panel') {
  return session.document.parts.find((candidate) => candidate.id === partId)!
}

describe('conform-part (M07)', () => {
  it('demo: projects a gridded panel onto a curved part across transformed groups, target and parents untouched, one undo', () => {
    const { session, api } = demoSetup()
    const beforePanel = partOf(session)
    const beforeTarget = partOf(session, 'part-curve')
    const beforeFaces = beforePanel.mesh.faces
    const beforeGroups = session.document.groups.map((group) => ({ ...group }))

    const result = api.execute(batchOf([conform()]))
    expect(result.ok).toBe(true)

    const afterPanel = partOf(session)
    // Columns x=0,1,2 hit target x=-1,0,1: z = -0.5, 0, -0.5 exactly.
    expect(afterPanel.mesh.vertices.map((vertex) => vertex.position.z)).toEqual([
      -0.5, -0.5, -0.5, 0, 0, 0, -0.5, -0.5, -0.5,
    ])
    expect(afterPanel.mesh.vertices.map((vertex) => [vertex.position.x, vertex.position.y])).toEqual(
      beforePanel.mesh.vertices.map((vertex) => [vertex.position.x, vertex.position.y]),
    )
    // Target record and its vertices are the exact same objects.
    expect(partOf(session, 'part-curve')).toBe(beforeTarget)
    expect(partOf(session, 'part-curve').mesh.vertices).toBe(beforeTarget.mesh.vertices)
    // Parent group transforms, source transform/pivot/parent unchanged.
    expect(session.document.groups).toEqual(beforeGroups)
    expect(afterPanel.parentGroupId).toBe('grp-source')
    expect(afterPanel.position).toBe(beforePanel.position)
    expect(afterPanel.rotation).toBe(beforePanel.rotation)
    expect(afterPanel.scale).toBe(beforePanel.scale)
    expect(afterPanel.pivot).toBe(beforePanel.pivot)
    // Paint preserved: faces array reference, mapped slot/UVs, material.
    expect(afterPanel.mesh.faces).toBe(beforeFaces)
    const mapped = afterPanel.mesh.faces.find((face) => face.id === 'pf-1-1')!
    expect(mapped.textureId).toBe('img-tex')
    expect(mapped.materialId).toBe('mat-red')
    expect(session.document.textures.map((texture) => texture.id)).toEqual(['img-tex'])

    if (result.ok) {
      expect(result.affected.partIds).toEqual(['part-panel'])
      expect(result.affected.vertexIds).toEqual(
        beforePanel.mesh.vertices.map((vertex) => vertex.id),
      )
      expect(result.affected.faceIds).toEqual(
        beforeFaces.map((face) => face.id),
      )
    }

    console.log(
      `demo M07: panel z 2 -> ${JSON.stringify(afterPanel.mesh.vertices.map((vtx) => vtx.position.z))} ` +
      `on curved target across groups; target part object unchanged: ${partOf(session, 'part-curve') === beforeTarget}`,
    )

    expect(session.undo()).toBe(true)
    expect(partOf(session).mesh.vertices.map((vertex) => vertex.position.z)).toEqual(
      beforePanel.mesh.vertices.map((vertex) => vertex.position.z),
    )
    expect(session.canUndo).toBe(false)
  })

  it('is an exact no-op when the panel already lies on the target', () => {
    const { session, api, start } = demoSetup([], { panelZ: (x) => -0.5 * (x - 1) * (x - 1) })
    const result = api.execute(batchOf([conform()]))
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.revision).toBe(0)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('enforces the distance limit and rejects wrong-signed rays atomically', () => {
    const { session, api, start } = demoSetup()
    const tooFar = api.execute(batchOf([conform({ maxDistance: 2 })]))
    expect(tooFar.ok).toBe(false)
    if (!tooFar.ok) {
      expect(tooFar.issues).toContainEqual(
        expect.objectContaining({ code: 'no-hit', field: 'targetPartId' }),
      )
    }
    expect(session.document).toBe(start)

    const wrongWay = api.execute(batchOf([conform({ direction: 1 })]))
    expect(wrongWay.ok).toBe(false)
    if (!wrongWay.ok) {
      expect(wrongWay.issues).toContainEqual(expect.objectContaining({ code: 'no-hit' }))
    }
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)

    // Exactly at the limit (2.5 to the x=+-1 columns) succeeds.
    expect(api.execute(batchOf([conform({ maxDistance: 2.5 })])).ok).toBe(true)
    expect(partOf(session).mesh.vertices[0].position.z).toBe(-0.5)
  })

  it('a missed vertex rolls back an earlier command in the same batch', () => {
    const { session, api, start } = demoSetup()
    const beforeFaces = partOf(session).mesh.faces
    const result = api.execute(batchOf([
      { type: 'transform-part', partId: 'part-panel', position: { x: 5, y: 0, z: 0 } },
      conform({ maxDistance: 1 }),
    ]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: 'no-hit', field: 'targetPartId' }),
      )
    }
    expect(session.document).toBe(start)
    expect(partOf(session).mesh.faces).toBe(beforeFaces)
    expect(session.canUndo).toBe(false)
  })

  it('locked source rejects, locked target still conforms (read-only), unknown/stale/distinct reject atomically', () => {
    const lockedSource = demoSetup(['part-panel'])
    const lockedResult = lockedSource.api.execute(batchOf([conform()]))
    expect(lockedResult.ok).toBe(false)
    if (!lockedResult.ok) {
      expect(lockedResult.issues).toContainEqual(
        expect.objectContaining({ code: 'part-locked', field: 'partId' }),
      )
    }
    expect(lockedSource.session.document).toBe(lockedSource.start)

    const lockedTarget = demoSetup(['part-curve'])
    expect(lockedTarget.api.execute(batchOf([conform()])).ok).toBe(true)
    expect(partOf(lockedTarget.session).mesh.vertices[3].position.z).toBe(0)

    const { session, api, start } = demoSetup()
    const unknownTarget = api.execute(batchOf([conform({ targetPartId: 'part-nope' })]))
    expect(unknownTarget.ok).toBe(false)
    if (!unknownTarget.ok) {
      expect(unknownTarget.issues).toContainEqual(
        expect.objectContaining({ code: 'unknown-part', field: 'targetPartId' }),
      )
    }
    const unknownSource = api.execute(batchOf([conform({ partId: 'part-nope' })]))
    expect(unknownSource.ok).toBe(false)
    if (!unknownSource.ok) {
      expect(unknownSource.issues).toContainEqual(
        expect.objectContaining({ code: 'unknown-part', field: 'partId' }),
      )
    }
    const groupTarget = api.execute(batchOf([conform({ targetPartId: 'grp-target' })]))
    expect(groupTarget.ok).toBe(false)
    if (!groupTarget.ok) {
      expect(groupTarget.issues).toContainEqual(
        expect.objectContaining({ code: 'unknown-part', field: 'targetPartId' }),
      )
    }
    const same = api.execute(batchOf([conform({ targetPartId: 'part-panel' })]))
    expect(same.ok).toBe(false)
    if (!same.ok) {
      expect(same.issues).toContainEqual(
        expect.objectContaining({ code: 'invalid-target', field: 'targetPartId' }),
      )
    }
    const stale = api.execute({ ...batchOf([conform()]), baseRevision: 99 })
    expect(stale.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('singular source and target transforms reject on the offending field', () => {
    const doc = demoDocument()
    const withSourceScale = (scale: { x: number; y: number; z: number }) => ({
      ...doc,
      parts: doc.parts.map((part) =>
        part.id === 'part-panel' ? { ...part, scale } : part,
      ),
    })
    const singularSourceDoc = withSourceScale({ x: 0, y: 1, z: 1 })
    const singularSource = new EditorSession(singularSourceDoc)
    const sourceApi = createLiveEditorApi({ session: singularSource })
    const sourceResult = sourceApi.execute(batchOf([conform()]))
    expect(sourceResult.ok).toBe(false)
    if (!sourceResult.ok) {
      expect(sourceResult.issues).toContainEqual(
        expect.objectContaining({ code: 'singular-transform', field: 'partId' }),
      )
    }
    expect(singularSource.document).toBe(singularSourceDoc)
    expect(singularSource.canUndo).toBe(false)

    const withTargetScale = {
      ...doc,
      parts: doc.parts.map((part) =>
        part.id === 'part-curve' ? { ...part, scale: { x: 1, y: 0, z: 1 } } : part,
      ),
    }
    const singularTarget = new EditorSession(withTargetScale)
    const targetApi = createLiveEditorApi({ session: singularTarget })
    const targetResult = targetApi.execute(batchOf([conform()]))
    expect(targetResult.ok).toBe(false)
    if (!targetResult.ok) {
      expect(targetResult.issues).toContainEqual(
        expect.objectContaining({ code: 'singular-transform', field: 'targetPartId' }),
      )
    }
  })

  it('preflights per-command and cumulative work budgets before searching', () => {
    // 51 x 41 grid: 2000 quads -> 4000 triangles; 9 x 4000 = 36000 > 32768.
    const bigDoc = flatGridDocument(41)
    const bigSession = new EditorSession(bigDoc)
    const bigApi = createLiveEditorApi({ session: bigSession })
    const big = bigApi.execute(batchOf([conform()]))
    expect(big.ok).toBe(false)
    if (!big.ok) {
      expect(big.issues).toContainEqual(
        expect.objectContaining({ code: 'expansion-budget-exceeded', field: 'targetPartId' }),
      )
    }
    expect(bigSession.document).toBe(bigDoc)
    expect(bigSession.canUndo).toBe(false)

    // 51 x 21 grid: 1000 quads -> 2000 triangles; 9 x 2000 = 18000 per
    // command, so the second conform in the batch busts the cap.
    const cumDoc = flatGridDocument(21)
    const cumSession = new EditorSession(cumDoc)
    const cumApi = createLiveEditorApi({ session: cumSession })
    const cum = cumApi.execute(batchOf([conform(), conform()]))
    expect(cum.ok).toBe(false)
    if (!cum.ok) {
      expect(cum.issues).toContainEqual(
        expect.objectContaining({ code: 'expansion-budget-exceeded', field: 'targetPartId' }),
      )
    }
    expect(cumSession.document).toBe(cumDoc)
    expect(cumSession.canUndo).toBe(false)
  })

  it('rejects invalid direction, maxDistance and axis at validation with stable codes', () => {
    for (const direction of [0, 2, -2, 0.5, Number.NaN]) {
      const issues = validateEditBatch(batchOf([conform({ direction })]))
      expect(
        issues.some((i) => i.code === 'invalid-direction' && i.field === 'direction'),
        String(direction),
      ).toBe(true)
    }
    const missingDirection: Record<string, unknown> = { ...conform() }
    delete missingDirection.direction
    expect(
      validateEditBatch(batchOf([missingDirection])).some(
        (i) => i.code === 'missing-field' && i.field === 'direction',
      ),
    ).toBe(true)
    for (const maxDistance of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '5']) {
      const issues = validateEditBatch(batchOf([conform({ maxDistance })]))
      expect(
        issues.some((i) => i.code === 'invalid-max-distance' && i.field === 'maxDistance'),
        String(maxDistance),
      ).toBe(true)
    }
    const missingMax: Record<string, unknown> = { ...conform() }
    delete missingMax.maxDistance
    expect(
      validateEditBatch(batchOf([missingMax])).some(
        (i) => i.code === 'missing-field' && i.field === 'maxDistance',
      ),
    ).toBe(true)
    expect(
      validateEditBatch(batchOf([conform({ axis: 'w' })])).some(
        (i) => i.code === 'invalid-axis' && i.field === 'axis',
      ),
    ).toBe(true)
    const missingTarget: Record<string, unknown> = { ...conform() }
    delete missingTarget.targetPartId
    expect(
      validateEditBatch(batchOf([missingTarget])).some(
        (i) => i.code === 'missing-field' && i.field === 'targetPartId',
      ),
    ).toBe(true)
    expect(validateEditBatch(batchOf([conform()]))).toEqual([])
  })

  it('declaration pins the conform fields', () => {
    expect(CONFORM_PART_DECLARATION.schemaName).toBe('conformPart')
    const fields = new Map(CONFORM_PART_DECLARATION.fields.map((f) => [f.name, f]))
    expect(fields.get('targetPartId')?.required).toBe(true)
    expect(fields.get('direction')?.kind).toBe('integer')
    expect(fields.get('direction')?.minimum).toBe(-1)
    expect(fields.get('direction')?.maximum).toBe(1)
    expect(fields.get('maxDistance')?.required).toBe(true)
    expect(fields.get('maxDistance')?.kind).toBe('number')
    expect(fields.get('axis')?.kind).toBe('enum')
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

describe('conform-part preview (M07 audit)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('previews without touching the session, commits with its digest once', async () => {
    const { session, api, start } = demoSetup()
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
        return {}
      },
    })
    const renderer = new StubRenderer()
    const previewApi = createLiveEditorApi({
      session,
      renderOptions: {
        rendererFactory: () => renderer as unknown as THREE.WebGLRenderer,
      },
    })
    void api
    const preview = await previewApi.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      previewBatch: batchOf([conform()]),
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(renderer.partIds.has('part-panel')).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    const mismatch = previewApi.execute({
      ...batchOf([conform({ maxDistance: 4 })]),
      previewDigest: preview.previewDigest,
    })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(start)

    const committed = previewApi.execute({ ...batchOf([conform()]), previewDigest: preview.previewDigest })
    expect(committed.ok).toBe(true)
    expect(partOf(session).mesh.vertices[3].position.z).toBe(0)
    expect(partOf(session).mesh.vertices[0].position.z).toBe(-0.5)
  })
})
