import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  createIdentityTransform,
  createPart,
  createProject,
  type Rgba,
  type TextureRecord,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createLiveEditorApi } from './liveEditorApi'
import { validateEditBatch } from './editDsl'
import {
  MAX_TWIST_ANGLE_DEGREES,
  TWIST_PART_DECLARATION,
} from './editBatchDeclarations'
import { MAX_TWIST_ANGLE_DEGREES as PURE_MAX_TWIST } from '../editor/procedural/twistPart'

type Session = EditorSession

const CORNERS: Array<[number, number]> = [
  [1, 0.5],
  [-1, 0.5],
  [-1, -0.5],
  [1, -0.5],
]

function railTexture(): TextureRecord {
  return {
    id: 'img-tex',
    ownerPartId: 'part-rail',
    width: 64,
    height: 64,
    pixels: new Uint8Array(64 * 64 * 4).fill(255),
    kind: 'imported',
    source: {
      name: 'rail.png',
      uri: null,
      mimeType: 'image/png',
      width: 64,
      height: 64,
      wrap: 'clamp',
    },
  }
}

/** Segmented square rail along z; the final segment's faces are mapped. */
function railDocument(ringZs: number[] = [-2, 0, 2]) {
  const vertices = ringZs.flatMap((z, ring) =>
    CORNERS.map(([x, y], corner) => ({
      id: `v-${ring}-${corner}`,
      position: { x, y, z },
    })),
  )
  const faces = ringZs.slice(0, -1).flatMap((_, segment) =>
    CORNERS.map((_, corner) => {
      const next = (corner + 1) % CORNERS.length
      const vertexIds = [
        `v-${segment}-${corner}`,
        `v-${segment}-${next}`,
        `v-${segment + 1}-${next}`,
        `v-${segment + 1}-${corner}`,
      ]
      const mapped = segment === ringZs.length - 2
      return {
        id: `face-seg${segment}-edge${corner}`,
        vertexIds,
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
      }
    }),
  )
  const part = createPart({
    id: 'part-rail',
    name: 'Rail',
    mesh: { vertices, faces },
  })
  return createProject({
    id: 'project-s05',
    name: 'S05',
    parts: [part],
    textures: [railTexture()],
    materials: [{ id: 'mat-red', name: 'Red', color: [200, 30, 90, 255] as Rgba }],
  })
}

function railSetup(ringZs?: number[], lockedPartIds: string[] = []) {
  const doc = railDocument(ringZs)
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

const twist = (over: Record<string, unknown> = {}) => ({
  type: 'twist-part',
  partId: 'part-rail',
  axis: 'z',
  angleDegrees: 90,
  ...over,
})

function partOf(session: Session, partId = 'part-rail') {
  return session.document.parts.find((candidate) => candidate.id === partId)!
}

function vertexOf(session: Session, id: string) {
  return partOf(session).mesh.vertices.find((vertex) => vertex.id === id)!
}

describe('twist-part (S05)', () => {
  it('demo: quarter twist rotates the mapped rail end, first ring fixed, paint preserved, one undo', () => {
    const { session, api } = railSetup()
    const beforePart = partOf(session)
    const beforeVertices = beforePart.mesh.vertices
    const beforePositions = beforeVertices.map((vertex) => ({ ...vertex.position }))
    const beforeFaces = beforePart.mesh.faces
    const initialFinalRing = beforePositions.slice(8)

    const result = api.execute(batchOf([twist()]))
    expect(result.ok).toBe(true)

    const afterPart = partOf(session)
    // First ring fixed: exact vertex objects retained.
    for (let i = 0; i < 4; i += 1) {
      expect(afterPart.mesh.vertices[i]).toBe(beforeVertices[i])
      expect(afterPart.mesh.vertices[i].position).toEqual(beforePositions[i])
    }
    // Middle ring at 45°, final ring at exactly 90° (right-handed about +z).
    const c = Math.SQRT1_2
    expect(vertexOf(session, 'v-1-0').position.x).toBeCloseTo(c - c * 0.5, 12)
    expect(vertexOf(session, 'v-1-0').position.y).toBeCloseTo(c + c * 0.5, 12)
    expect(afterPart.mesh.vertices.slice(8).map((vertex) => ({ ...vertex.position }))).toEqual([
      { x: -0.5, y: 1, z: 2 },
      { x: -0.5, y: -1, z: 2 },
      { x: 0.5, y: -1, z: 2 },
      { x: 0.5, y: 1, z: 2 },
    ])
    // Axial coordinates and corner correspondence retained by index.
    expect(afterPart.mesh.vertices.map((vertex) => vertex.position.z)).toEqual(
      beforePositions.map((position) => position.z),
    )
    expect(afterPart.mesh.vertices.map((vertex) => vertex.id)).toEqual(
      beforeVertices.map((vertex) => vertex.id),
    )

    // Faces array, ids, UV order, texture/slot and material bindings preserved.
    expect(afterPart.mesh.faces).toBe(beforeFaces)
    expect(afterPart.mesh.faces).toEqual(beforeFaces)
    const mapped = afterPart.mesh.faces.find((face) => face.id === 'face-seg1-edge0')!
    expect(mapped.textureId).toBe('img-tex')
    expect(mapped.materialId).toBe('mat-red')
    expect(session.document.textures.map((texture) => texture.id)).toEqual(['img-tex'])

    // Affected ids: part, moved vertices in mesh order, incident faces.
    if (result.ok) {
      expect(result.affected.partIds).toEqual(['part-rail'])
      expect(result.affected.vertexIds).toEqual(
        beforeVertices.slice(4).map((vertex) => vertex.id),
      )
      expect(result.affected.faceIds).toEqual(beforeFaces.map((face) => face.id))
    }

    console.log(
      `demo S05: initial final ring ${JSON.stringify(initialFinalRing)} -> ` +
      `final ${JSON.stringify(afterPart.mesh.vertices.slice(8).map((vtx) => vtx.position))}`,
    )

    // Exactly one undo restores the starting positions.
    expect(session.undo()).toBe(true)
    expect(partOf(session).mesh.vertices.map((vertex) => ({ ...vertex.position }))).toEqual(
      beforePositions,
    )
    expect(session.canUndo).toBe(false)
  })

  it('negative endpoint twists the final ring -90°', () => {
    const { session, api } = railSetup()
    expect(api.execute(batchOf([twist({ angleDegrees: -90 })])).ok).toBe(true)
    expect(vertexOf(session, 'v-2-0').position).toEqual({ x: 0.5, y: -1, z: 2 })
    expect(vertexOf(session, 'v-0-0').position).toEqual({ x: 1, y: 0.5, z: -2 })
  })

  it('zero angle and zero-span axis are exact no-ops returning the identical document', () => {
    const zero = railSetup()
    const result = zero.api.execute(batchOf([twist({ angleDegrees: 0 })]))
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.revision).toBe(0)
    expect(zero.session.document).toBe(zero.start)
    expect(zero.session.canUndo).toBe(false)

    const plane = createPrimitivePart({
      id: 'part-plane',
      name: 'Plane',
      kind: 'plane',
      transform: createIdentityTransform(),
    })
    const flatDoc = createProject({ id: 'project-s05-flat', name: 'Flat', parts: [plane] })
    const flatSession = new EditorSession(flatDoc)
    const flatApi = createLiveEditorApi({ session: flatSession })
    const flatResult = flatApi.execute(batchOf([{
      type: 'twist-part',
      partId: 'part-plane',
      axis: 'y',
      angleDegrees: 90,
    }]))
    expect(flatResult.ok).toBe(true)
    expect(flatSession.document).toBe(flatDoc)
    expect(flatSession.canUndo).toBe(false)
  })

  it('rejects invalid angles, axes and regions at validation with stable codes', () => {
    for (const angleDegrees of [361, -360.5, Number.NaN, Number.POSITIVE_INFINITY, '90']) {
      const issues = validateEditBatch(batchOf([twist({ angleDegrees })]))
      expect(
        issues.some((i) => i.code === 'invalid-twist-angle' && i.field === 'angleDegrees'),
        String(angleDegrees),
      ).toBe(true)
    }
    const missingAngle: Record<string, unknown> = { ...twist() }
    delete missingAngle.angleDegrees
    expect(
      validateEditBatch(batchOf([missingAngle])).some(
        (i) => i.code === 'missing-field' && i.field === 'angleDegrees',
      ),
    ).toBe(true)
    expect(
      validateEditBatch(batchOf([twist({ axis: 'w' })])).some(
        (i) => i.code === 'invalid-axis' && i.field === 'axis',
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
      const issues = validateEditBatch(batchOf([twist({ region })]))
      expect(
        issues.some((i) => i.code === 'invalid-twist-region' && i.path === path),
        path,
      ).toBe(true)
    }
    // Boundary angles are valid.
    expect(validateEditBatch(batchOf([twist({ angleDegrees: 360 })]))).toEqual([])
    expect(validateEditBatch(batchOf([twist({ angleDegrees: -360 })]))).toEqual([])
  })

  it('region fade pins the boundary ring and blends the middle ring', () => {
    const { session, api } = railSetup()
    const beforeVertices = partOf(session).mesh.vertices
    const result = api.execute(batchOf([twist({
      region: { axis: 'z', min: -2, max: 2, falloff: 2 },
    })]))
    expect(result.ok).toBe(true)
    const afterPart = partOf(session)
    // Final ring on the region boundary: weight 0, exact objects kept.
    for (let i = 8; i < 12; i += 1) expect(afterPart.mesh.vertices[i]).toBe(beforeVertices[i])
    // Mid ring at min+falloff: weight 1, full 45° twist.
    const c = Math.SQRT1_2
    expect(vertexOf(session, 'v-1-0').position.x).toBeCloseTo(c - c * 0.5, 12)
    if (result.ok) {
      expect(result.affected.vertexIds).toEqual(
        beforeVertices.slice(4, 8).map((vertex) => vertex.id),
      )
    }
  })

  it('locked, unknown and stale targets reject atomically', () => {
    const locked = railSetup(undefined, ['part-rail'])
    expect(locked.api.execute(batchOf([twist()])).ok).toBe(false)
    expect(locked.session.document).toBe(locked.start)

    const { session, api, start } = railSetup()
    const unknown = api.execute(batchOf([twist({ partId: 'part-nope' })]))
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) {
      expect(unknown.issues).toContainEqual(expect.objectContaining({ code: 'unknown-part' }))
    }
    const stale = api.execute({ ...batchOf([twist()]), baseRevision: 99 })
    expect(stale.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('a 180° twist over two rings folds a face and rejects atomically, rolling back the batch', () => {
    const { session, api, start } = railSetup([-1, 1])
    const result = api.execute(batchOf([
      { type: 'transform-part', partId: 'part-rail', position: { x: 5, y: 0, z: 0 } },
      twist({ angleDegrees: 180 }),
    ]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: 'collapsed-geometry', field: 'angleDegrees' }),
      )
    }
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('declaration pins angle bound equal to the pure module bound', () => {
    expect(MAX_TWIST_ANGLE_DEGREES).toBe(PURE_MAX_TWIST)
    expect(TWIST_PART_DECLARATION.schemaName).toBe('twistPart')
    const fields = new Map(TWIST_PART_DECLARATION.fields.map((f) => [f.name, f]))
    expect(fields.get('angleDegrees')).toMatchObject({
      required: true,
      minimum: -360,
      maximum: 360,
    })
    expect(fields.get('region')?.required).toBe(false)
    expect(fields.get('axis')?.required).toBe(true)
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

describe('twist-part preview (S05 audit)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('previews without touching the session, commits with its digest once', async () => {
    const { session, start } = railSetup()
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
      previewBatch: batchOf([twist()]),
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(renderer.partIds.has('part-rail')).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    const mismatch = api.execute({
      ...batchOf([twist({ angleDegrees: 45 })]),
      previewDigest: preview.previewDigest,
    })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(start)

    const committed = api.execute({ ...batchOf([twist()]), previewDigest: preview.previewDigest })
    expect(committed.ok).toBe(true)
    expect(vertexOf(session, 'v-2-0').position).toEqual({ x: -0.5, y: 1, z: 2 })
  })
})
