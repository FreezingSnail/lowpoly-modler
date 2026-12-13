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
import { DISPLACE_PART_DECLARATION } from './editBatchDeclarations'
import { MAX_DISPLACE_SEED } from '../editor/procedural/displacePart'

type Session = EditorSession

function curveTexture(): TextureRecord {
  return {
    id: 'img-tex',
    ownerPartId: 'part-curve',
    width: 64,
    height: 64,
    pixels: new Uint8Array(64 * 64 * 4).fill(255),
    kind: 'imported',
    source: {
      name: 'curve.png',
      uri: null,
      mimeType: 'image/png',
      width: 64,
      height: 64,
      wrap: 'clamp',
    },
  }
}

/**
 * Open half-cylinder strip: rows y=-1 (r=0) and y=1 (r=1), stations
 * c=0..4 at angles 0,45,90,135,180 degrees, radius 2 in XZ. Faces are
 * wound outward. The last face is mapped and smooth-shaded.
 */
function curveDocument() {
  const vertices = Array.from({ length: 10 }, (_, i) => {
    const row = Math.floor(i / 5)
    const c = i % 5
    const a = ((c * 45 * Math.PI) / 180)
    return {
      id: `v-${row}-${c}`,
      position: { x: 2 * Math.cos(a), y: row === 0 ? -1 : 1, z: 2 * Math.sin(a) },
    }
  })
  const faces: Face[] = []
  for (let c = 0; c < 4; c += 1) {
    const mapped = c === 3
    faces.push({
      id: `face-${c}`,
      // row0-c, row1-c, row1-(c+1), row0-(c+1): outward winding.
      vertexIds: [`v-0-${c}`, `v-1-${c}`, `v-1-${c + 1}`, `v-0-${c + 1}`],
      baseColor: [160, 140, 120, 255] as Rgba,
      materialId: 'mat-red',
      smoothShading: mapped ? true : undefined,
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
  const part = createPart({ id: 'part-curve', name: 'Curve', mesh: { vertices, faces } })
  return createProject({
    id: 'project-m05',
    name: 'M05',
    parts: [part],
    textures: [curveTexture()],
    materials: [{ id: 'mat-red', name: 'Red', color: [200, 30, 90, 255] as Rgba }],
  })
}

function curveSetup(lockedPartIds: string[] = []) {
  const doc = curveDocument()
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

const displace = (over: Record<string, unknown> = {}) => ({
  type: 'displace-part',
  partId: 'part-curve',
  seed: 42,
  amplitude: 0.05,
  ...over,
})

function partOf(session: Session, partId = 'part-curve') {
  return session.document.parts.find((candidate) => candidate.id === partId)!
}

function vertexOf(session: Session, id: string) {
  return partOf(session).mesh.vertices.find((vertex) => vertex.id === id)!
}

function positionsOf(session: Session) {
  return partOf(session).mesh.vertices.map((vertex) => ({ ...vertex.position }))
}

describe('displace-part (M05)', () => {
  it('demo: repeatable subtle relief on a curved part, exact after undo + reapply', () => {
    const { session, api } = curveSetup()
    const beforePart = partOf(session)
    const beforeFaces = beforePart.mesh.faces
    const beforePositions = positionsOf(session)
    const topBefore = { ...vertexOf(session, 'v-0-2').position }

    const result = api.execute(batchOf([displace()]))
    expect(result.ok).toBe(true)
    const relief = positionsOf(session)

    // Relief actually happened, bounded by the amplitude, and the
    // curved top station moved (essentially) only along +z, its
    // averaged normal — uniform Cartesian jitter could not do that.
    expect(relief).not.toEqual(beforePositions)
    const movedTop = vertexOf(session, 'v-0-2').position
    expect(movedTop.x).toBeCloseTo(topBefore.x, 12)
    expect(movedTop.y).toBe(topBefore.y)
    expect(Math.abs(movedTop.z - topBefore.z)).toBeLessThanOrEqual(0.05)
    for (let i = 0; i < relief.length; i += 1) {
      const delta = Math.hypot(
        relief[i].x - beforePositions[i].x,
        relief[i].y - beforePositions[i].y,
        relief[i].z - beforePositions[i].z,
      )
      expect(delta).toBeLessThanOrEqual(0.05 * (1 + 1e-12))
    }
    // Faces array, ids, UVs, texture/slot, material and the
    // smoothShading flag all preserved: shading stays independent.
    expect(partOf(session).mesh.faces).toBe(beforeFaces)
    expect(partOf(session).mesh.faces).toEqual(beforeFaces)
    const mapped = partOf(session).mesh.faces.find((face) => face.id === 'face-3')!
    expect(mapped.textureId).toBe('img-tex')
    expect(mapped.materialId).toBe('mat-red')
    expect(mapped.smoothShading).toBe(true)
    if (result.ok) {
      expect(result.affected.partIds).toEqual(['part-curve'])
      expect((result.affected.vertexIds ?? []).length).toBeGreaterThan(0)
    }

    console.log(
      `demo M05: top station z=${topBefore.z} -> ${movedTop.z} ` +
      `(offset ${movedTop.z - topBefore.z}), moved=${result.ok ? (result.affected.vertexIds ?? []).length : 0}`,
    )

    // One undo restores the exact original positions, and the same
    // seed then reproduces the relief exactly.
    expect(session.undo()).toBe(true)
    expect(positionsOf(session)).toEqual(beforePositions)
    expect(session.canUndo).toBe(false)
    // Undo advanced the (monotonic) revision; pin the reapply to it.
    expect(
      api.execute(batchOf([displace()], { baseRevision: session.revision })).ok,
    ).toBe(true)
    expect(positionsOf(session)).toEqual(relief)
  })

  it('different seeds give different relief; same seed is stable across sessions', () => {
    const first = curveSetup()
    expect(first.api.execute(batchOf([displace({ seed: 42 })])).ok).toBe(true)
    const seed42 = positionsOf(first.session)
    const second = curveSetup()
    expect(second.api.execute(batchOf([displace({ seed: 43 })])).ok).toBe(true)
    expect(positionsOf(second.session)).not.toEqual(seed42)
    const third = curveSetup()
    expect(third.api.execute(batchOf([displace({ seed: 42 })])).ok).toBe(true)
    expect(positionsOf(third.session)).toEqual(seed42)
  })

  it('negative amplitude flips the relief sign', () => {
    const positive = curveSetup()
    expect(positive.api.execute(batchOf([displace({ amplitude: 0.05 })])).ok).toBe(true)
    const posPositions = positionsOf(positive.session)
    const before = curveDocument().parts[0].mesh.vertices.map((vertex) => ({ ...vertex.position }))
    const negative = curveSetup()
    expect(negative.api.execute(batchOf([displace({ amplitude: -0.05 })])).ok).toBe(true)
    const negPositions = positionsOf(negative.session)
    for (let i = 0; i < before.length; i += 1) {
      const posDelta = posPositions[i].z - before[i].z
      const negDelta = negPositions[i].z - before[i].z
      expect(negDelta).toBeCloseTo(-posDelta, 9)
    }
  })

  it('region pins the y=-1 row exactly and leaves y=1 offsets unchanged', () => {
    const full = curveSetup()
    expect(full.api.execute(batchOf([displace()])).ok).toBe(true)
    const fullPositions = positionsOf(full.session)

    const regional = curveSetup()
    const result = regional.api.execute(batchOf([
      displace({ region: { axis: 'y', min: 0.5, max: 1.5, falloff: 0 } }),
    ]))
    expect(result.ok).toBe(true)
    const before = curveDocument().parts[0].mesh.vertices.map((vertex) => ({ ...vertex.position }))
    for (let c = 0; c < 5; c += 1) {
      expect(vertexOf(regional.session, `v-0-${c}`).position).toEqual(before[c])
      expect(vertexOf(regional.session, `v-1-${c}`).position).toEqual(fullPositions[5 + c])
    }
    if (result.ok) {
      expect((result.affected.vertexIds ?? []).every((id) => id.startsWith('v-1-'))).toBe(true)
    }
  })

  it('zero amplitude is an exact no-op', () => {
    const { session, api, start } = curveSetup()
    const result = api.execute(batchOf([displace({ amplitude: 0 })]))
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.revision).toBe(0)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('acts in part-local space: parent, pivot and transform are preserved', () => {
    const base = curveDocument()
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
    const before = positionsOf(session)
    expect(api.execute(batchOf([displace()])).ok).toBe(true)
    const after = partOf(session)
    // Same local relief as the unparented part.
    expect(positionsOf(session)).not.toEqual(before)
    expect(after.parentGroupId).toBe('grp')
    expect(after.position).toEqual({ x: 10, y: 20, z: 30 })
    expect(after.rotation).toEqual({ x: 0, y: 0, z: 0, w: 1 })
    expect(after.scale).toEqual({ x: 3, y: 1, z: 1 })
    expect(after.pivot).toEqual({ x: 1, y: 2, z: 3 })
  })

  it('rejects invalid seed, amplitude and regions at validation with stable codes', () => {
    for (const seed of [-1, 4294967296, 1.5, '42', Number.NaN]) {
      const issues = validateEditBatch(batchOf([displace({ seed })]))
      expect(
        issues.some((i) => i.code === 'invalid-displace-seed' && i.field === 'seed'),
        String(seed),
      ).toBe(true)
    }
    expect(validateEditBatch(batchOf([displace({ seed: MAX_DISPLACE_SEED })]))).toEqual([])
    for (const amplitude of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '0.05']) {
      const issues = validateEditBatch(batchOf([displace({ amplitude })]))
      expect(
        issues.some((i) => i.code === 'invalid-displace-amplitude' && i.field === 'amplitude'),
        String(amplitude),
      ).toBe(true)
    }
    const missingSeed: Record<string, unknown> = { ...displace() }
    delete missingSeed.seed
    expect(
      validateEditBatch(batchOf([missingSeed])).some(
        (i) => i.code === 'missing-field' && i.field === 'seed',
      ),
    ).toBe(true)
    const missingAmplitude: Record<string, unknown> = { ...displace() }
    delete missingAmplitude.amplitude
    expect(
      validateEditBatch(batchOf([missingAmplitude])).some(
        (i) => i.code === 'missing-field' && i.field === 'amplitude',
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
      const issues = validateEditBatch(batchOf([displace({ region })]))
      expect(
        issues.some((i) => i.code === 'invalid-displace-region' && i.path === path),
        path,
      ).toBe(true)
    }
    expect(validateEditBatch(batchOf([displace()]))).toEqual([])
  })

  it('locked, unknown and stale targets reject atomically', () => {
    const locked = curveSetup(['part-curve'])
    expect(locked.api.execute(batchOf([displace()])).ok).toBe(false)
    expect(locked.session.document).toBe(locked.start)

    const { session, api, start } = curveSetup()
    const unknown = api.execute(batchOf([displace({ partId: 'part-nope' })]))
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) {
      expect(unknown.issues).toContainEqual(expect.objectContaining({ code: 'unknown-part' }))
    }
    const stale = api.execute({ ...batchOf([displace()]), baseRevision: 99 })
    expect(stale.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('a face referencing an unknown vertex rejects as invalid topology', () => {
    const { session, api } = curveSetup()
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
    const result = api.execute(batchOf([displace()]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: 'invalid-topology', field: 'partId' }),
      )
    }
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('cancelling incident normals reject ambiguous-normal and publish nothing', () => {
    const { session, api } = curveSetup()
    const mutablePart = partOf(session) as unknown as { mesh: { faces: Face[] } }
    const first = mutablePart.mesh.faces[0]
    // Append the first quad with reversed winding: its corner vertices
    // (v-0-0, v-1-0) now average exactly opposing unit normals.
    mutablePart.mesh.faces = [
      ...mutablePart.mesh.faces,
      { ...first, id: 'face-reversed', vertexIds: [...first.vertexIds].reverse() },
    ]
    const start = session.document
    const result = api.execute(batchOf([displace()]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: 'ambiguous-normal', field: 'partId' }),
      )
    }
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('a collapsing amplitude rejects and rolls back the whole batch (no mutation after a failed later command)', () => {
    const { session, api, start } = curveSetup()
    const beforeFaces = partOf(session).mesh.faces
    const result = api.execute(batchOf([
      { type: 'transform-part', partId: 'part-curve', position: { x: 5, y: 0, z: 0 } },
      displace({ amplitude: 1e308 }),
    ]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: 'collapsed-geometry', field: 'amplitude' }),
      )
    }
    expect(session.document).toBe(start)
    expect(partOf(session).mesh.faces).toBe(beforeFaces)
    expect(session.canUndo).toBe(false)

    // A valid first command followed by an unknown-part displace also
    // leaves the document identical.
    const second = curveSetup()
    const rolledBack = second.api.execute(batchOf([
      displace(),
      displace({ partId: 'part-nope', seed: 1 }),
    ]))
    expect(rolledBack.ok).toBe(false)
    expect(second.session.document).toBe(second.start)
    expect(second.session.canUndo).toBe(false)
  })

  it('declaration pins the displace fields', () => {
    expect(DISPLACE_PART_DECLARATION.schemaName).toBe('displacePart')
    const fields = new Map(DISPLACE_PART_DECLARATION.fields.map((f) => [f.name, f]))
    expect(fields.get('seed')?.required).toBe(true)
    expect(fields.get('seed')?.kind).toBe('integer')
    expect(fields.get('seed')?.minimum).toBe(0)
    expect(fields.get('seed')?.maximum).toBe(MAX_DISPLACE_SEED)
    expect(fields.get('amplitude')?.required).toBe(true)
    expect(fields.get('amplitude')?.kind).toBe('number')
    expect(fields.get('region')?.required).toBe(false)
    expect(fields.get('region')?.kind).toBe('taperRegion')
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

describe('displace-part preview (M05 audit)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('previews without touching the session, commits with its digest once', async () => {
    const { session, start } = curveSetup()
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
    const beforePositions = positionsOf(session)
    const preview = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      previewBatch: batchOf([displace()]),
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(renderer.partIds.has('part-curve')).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(positionsOf(session)).toEqual(beforePositions)

    const mismatch = api.execute({
      ...batchOf([displace({ seed: 43 })]),
      previewDigest: preview.previewDigest,
    })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(start)

    const committed = api.execute({ ...batchOf([displace()]), previewDigest: preview.previewDigest })
    expect(committed.ok).toBe(true)
    expect(positionsOf(session)).not.toEqual(beforePositions)
  })
})
