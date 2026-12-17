/**
 * Deterministic native surface-stage evidence for lowpoly-modler-ej2.8.
 *
 * Runs the checked-in kiosk surface fixtures on disposable native editor
 * projects (no live model run): paints previously unmapped faces through
 * selective mapping and palette materials, shows consistent palette/markings
 * in fixed front and three-quarter views while preserving silhouette,
 * transforms and keys, and exercises keyed normal-bake rejection plus the
 * explicit opt-in eligible rigid-rest path without deleting clips or source
 * geometry to force success.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createPart,
  createProject,
  resolveFaceAppearanceColor,
  validateProjectDocument,
  type Face,
  type GroupRecord,
  type Mesh,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
  type TextureRecord,
  type Vec3,
} from '../editor/document'
import { bakeNormalsKernel, type NormalBakeKernelRequest } from '../paint/normalBakeKernel'
import { EditorSession } from '../editor/session'
import {
  PAINT_PAGE_WIDTH,
  PAINT_SLOT_SIZE,
  paintSlotLocation,
} from '../paint/allocateUv'
import blockoutBatch from '../../src-tauri/crates/modler-mcp/fixtures/specialist-kiosk-blockout-batch.json'
import geometryBatch from '../../src-tauri/crates/modler-mcp/fixtures/specialist-kiosk-geometry-batch.json'
import surfaceBatch from '../../src-tauri/crates/modler-mcp/fixtures/specialist-kiosk-surface-batch.json'
import type { SpatialInspectionResult } from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'

type FixtureBatch = {
  dslVersion: number
  baseRevision: number
  label?: string
  commands: Array<Record<string, unknown>>
}

const CASE_RGBA: Rgba = [85, 96, 112, 255]
const TRIM_RGBA: Rgba = [200, 150, 60, 255]
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T

type CapturedMaterial = { name: string; hasMap: boolean }
type CapturedPart = { partId: string; materials: CapturedMaterial[] }

class FrameRenderer {
  outputColorSpace = ''
  readonly frames: CapturedPart[][] = []
  setPixelRatio(): void {}
  setSize(): void {}
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}
  render(scene: THREE.Scene): void {
    const entries: CapturedPart[] = []
    scene.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return
      const partId = object.userData.partId
      if (typeof partId !== 'string') return
      const materials = Array.isArray(object.material) ? object.material : [object.material]
      entries.push({
        partId,
        materials: materials.map((material) => ({
          name: material.name ?? '',
          hasMap: Boolean(
            (material as THREE.Material & {
              map?: unknown
              uniforms?: { uMap?: { value?: unknown } }
            }).map ?? (material as THREE.ShaderMaterial).uniforms?.uMap?.value,
          ),
        })),
      })
    })
    this.frames.push(entries)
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
      out[offset] = CASE_RGBA[0]
      out[offset + 1] = CASE_RGBA[1]
      out[offset + 2] = CASE_RGBA[2]
      out[offset + 3] = 255
    }
  }
  dispose(): void {}
  forceContextLoss(): void {}
}

function batchAt(fixture: FixtureBatch, baseRevision: number) {
  const batch = clone(fixture) as FixtureBatch
  batch.baseRevision = baseRevision
  batch.commands = batch.commands.map((command) => {
    const copy = clone(command) as Record<string, unknown>
    delete copy.baseRevision
    return copy
  })
  return batch
}

function spatial(api: LiveEditorApi, nodeId: string): SpatialInspectionResult {
  return api.inspectDetails({ kind: 'spatial', nodeId }) as SpatialInspectionResult
}

function findFace(document: ProjectDocument, faceId: string): Face {
  for (const part of document.parts) {
    const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
    if (face) return face
  }
  throw new Error(`missing face ${faceId}`)
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (!part) throw new Error(`missing part ${partId}`)
  return part
}

function slotColors(document: ProjectDocument, faceId: string): Rgba[] {
  const face = findFace(document, faceId)
  if (face.textureId === null || face.slot === null) {
    throw new Error(`face ${faceId} is not mapped`)
  }
  const texture = document.textures.find((candidate) => candidate.id === face.textureId)
  if (!texture) throw new Error(`missing texture ${face.textureId}`)
  const location = paintSlotLocation(face.slot)
  const colors: Rgba[] = []
  for (let y = location.y; y < location.y + PAINT_SLOT_SIZE; y += 1) {
    for (let x = location.x; x < location.x + PAINT_SLOT_SIZE; x += 1) {
      const offset = (y * PAINT_PAGE_WIDTH + x) * 4
      colors.push([
        texture.pixels[offset],
        texture.pixels[offset + 1],
        texture.pixels[offset + 2],
        texture.pixels[offset + 3],
      ])
    }
  }
  return colors
}

function hasRgba(colors: Rgba[], expected: Rgba): boolean {
  return colors.some(
    (color) =>
      color[0] === expected[0] &&
      color[1] === expected[1] &&
      color[2] === expected[2] &&
      color[3] === expected[3],
  )
}

function preservationSnapshot(
  document: ProjectDocument,
  partIds: string[],
  groupIds: string[],
): string {
  return JSON.stringify({
    groups: document.groups
      .filter((group) => groupIds.includes(group.id))
      .map((group) => ({
        id: group.id,
        parentGroupId: group.parentGroupId,
        position: group.position,
        rotation: group.rotation,
        scale: group.scale,
        pivot: group.pivot,
      })),
    parts: document.parts
      .filter((part) => partIds.includes(part.id))
      .map((part) => ({
        id: part.id,
        parentGroupId: part.parentGroupId,
        position: part.position,
        rotation: part.rotation,
        scale: part.scale,
        pivot: part.pivot,
      })),
    clips: document.clips,
  })
}

beforeAll(() => {
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
      return {}
    },
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('surface specialist kiosk paint, mapping and appearance evidence', () => {
  it('paints previously unmapped faces with a consistent palette while preserving silhouette, transforms and keys', async () => {
    const session = new EditorSession(
      createProject({
        id: 'project-specialist-surface-kiosk',
        name: 'Surface kiosk fixture',
      }),
    )
    const renderer = new FrameRenderer()
    const api = createLiveEditorApi({
      session,
      renderOptions: {
        rendererFactory: () => renderer as unknown as THREE.WebGLRenderer,
      },
    })

    const blockout = api.execute(batchAt(blockoutBatch as FixtureBatch, 0))
    expect(blockout.ok, JSON.stringify(blockout)).toBe(true)
    if (!blockout.ok) throw new Error('blockout fixture must apply')
    const geometry = api.execute(batchAt(geometryBatch as FixtureBatch, 1))
    expect(geometry.ok, JSON.stringify(geometry)).toBe(true)
    if (!geometry.ok) throw new Error('geometry fixture must apply')

    // Key the kiosk hierarchy before surface work so preservation of keys,
    // transforms and clips is measured across the paint batch.
    const animation = api.execute({
      dslVersion: 1,
      baseRevision: 2,
      commands: [
        { type: 'create-clip', clipId: 'clip-kiosk', name: 'Kiosk idle', endFrame: 24, loop: true },
        {
          type: 'set-key',
          clipId: 'clip-kiosk',
          nodeId: 'group-kiosk',
          frame: 0,
          position: { x: 0, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          scale: { x: 1, y: 1, z: 1 },
        },
        {
          type: 'set-key',
          clipId: 'clip-kiosk',
          nodeId: 'group-kiosk',
          frame: 12,
          position: { x: 0, y: 0.1, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          scale: { x: 1, y: 1, z: 1 },
        },
      ],
    })
    expect(animation.ok, JSON.stringify(animation)).toBe(true)
    if (!animation.ok) throw new Error('animation setup must apply')
    expect(session.revision).toBe(3)
    expect(session.document.clips).toHaveLength(1)

    const before = session.committedDocument
    const windowBounds = clone(spatial(api, 'part-window').bounds!.world)
    const casePart = findPart(session.document, 'case')
    const caseBefore = clone({
      position: casePart.position,
      rotation: casePart.rotation,
      scale: casePart.scale,
      pivot: casePart.pivot,
    })
    const kioskGroup = session.document.groups.find((group) => group.id === 'group-kiosk')!
    const groupBefore = clone({
      position: kioskGroup.position,
      rotation: kioskGroup.rotation,
      scale: kioskGroup.scale,
      pivot: kioskGroup.pivot,
    })
    const beforePreservation = preservationSnapshot(
      before,
      session.document.parts.map((part) => part.id),
      session.document.groups.map((group) => group.id),
    )
    expect(findFace(session.document, 'part-window-face-front').textureId).toBeNull()
    expect(findFace(session.document, 'case-face-front').textureId).toBeNull()

    const beforeFront = await api.renderScene({
      baseRevision: 3,
      width: 64,
      height: 64,
      view: 'front',
      visiblePixelTargets: ['part-window'],
    })
    expect(beforeFront.ok, JSON.stringify(beforeFront)).toBe(true)
    if (!beforeFront.ok) throw new Error(beforeFront.message)
    const beforeThreeQuarter = await api.renderScene({
      baseRevision: 3,
      width: 64,
      height: 64,
      view: 'three-quarter',
      visiblePixelTargets: ['part-window'],
    })
    expect(beforeThreeQuarter.ok, JSON.stringify(beforeThreeQuarter)).toBe(true)
    if (!beforeThreeQuarter.ok) throw new Error(beforeThreeQuarter.message)

    // Apply the surface fixture: named palette materials, selective mapping of
    // previously unmapped faces and matching panel markings.
    const painted = api.execute(batchAt(surfaceBatch as FixtureBatch, 3))
    expect(painted.ok, JSON.stringify(painted)).toBe(true)
    if (!painted.ok) throw new Error('surface fixture must apply')
    expect(session.revision).toBe(4)
    expect(validateProjectDocument(session.document)).toEqual([])

    const document = session.document
    expect(document.materials?.map((material) => material.id)).toEqual(['mat-case', 'mat-trim'])
    expect(document.materials?.find((material) => material.id === 'mat-case')?.color).toEqual(CASE_RGBA)
    expect(document.materials?.find((material) => material.id === 'mat-trim')?.color).toEqual(TRIM_RGBA)

    // Previously unmapped faces are now mapped with palette markings.
    const windowFace = findFace(document, 'part-window-face-front')
    const caseFront = findFace(document, 'case-face-front')
    expect(windowFace.textureId).not.toBeNull()
    expect(windowFace.slot).not.toBeNull()
    expect(caseFront.textureId).not.toBeNull()
    expect(caseFront.slot).not.toBeNull()
    expect(windowFace.slot).not.toBe(caseFront.slot)
    const windowColors = slotColors(document, 'part-window-face-front')
    const caseFrontColors = slotColors(document, 'case-face-front')
    // Window-grid markings combine the trim palette with a contrasting pane
    // background; the stripe-painted front case face resolves the trim palette.
    expect(hasRgba(windowColors, TRIM_RGBA)).toBe(true)
    expect(new Set(windowColors.map((color) => color.join(','))).size).toBeGreaterThan(1)
    expect(hasRgba(caseFrontColors, TRIM_RGBA)).toBe(true)

    // Named materials resolve consistently for solid faces while mapped faces
    // keep their authored markings; the rest of the kiosk stays palette-based.
    expect(
      resolveFaceAppearanceColor(document, findFace(document, 'case-face-top')),
    ).toEqual(CASE_RGBA)
    expect(
      resolveFaceAppearanceColor(document, findFace(document, 'part-window-face-top')),
    ).toEqual(TRIM_RGBA)

    // Silhouette, transforms, hierarchy and keys/clips are preserved exactly.
    expect(spatial(api, 'part-window').bounds!.world).toEqual(windowBounds)
    const caseAfter = findPart(document, 'case')
    expect({
      position: caseAfter.position,
      rotation: caseAfter.rotation,
      scale: caseAfter.scale,
      pivot: caseAfter.pivot,
    }).toEqual(caseBefore)
    const groupAfter = document.groups.find((group) => group.id === 'group-kiosk')!
    expect({
      position: groupAfter.position,
      rotation: groupAfter.rotation,
      scale: groupAfter.scale,
      pivot: groupAfter.pivot,
    }).toEqual(groupBefore)
    expect(
      preservationSnapshot(
        document,
        document.parts.map((part) => part.id),
        document.groups.map((group) => group.id),
      ),
    ).toBe(beforePreservation)
    expect(JSON.stringify(document.clips)).toBe(JSON.stringify(before.clips))

    // Same fixed approved views after painting: window stays readable and both
    // views render the same painted materials and mapped markings.
    renderer.frames.length = 0
    const afterFront = await api.renderScene({
      baseRevision: 4,
      width: 64,
      height: 64,
      view: 'front',
      visiblePixelTargets: ['part-window'],
    })
    expect(afterFront.ok, JSON.stringify(afterFront)).toBe(true)
    if (!afterFront.ok) throw new Error(afterFront.message)
    const afterThreeQuarter = await api.renderScene({
      baseRevision: 4,
      width: 64,
      height: 64,
      view: 'three-quarter',
      visiblePixelTargets: ['part-window'],
    })
    expect(afterThreeQuarter.ok, JSON.stringify(afterThreeQuarter)).toBe(true)
    if (!afterThreeQuarter.ok) throw new Error(afterThreeQuarter.message)
    expect(afterFront.visiblePixels!.visibility['part-window'].visiblePixels).toBeGreaterThan(0)
    expect(
      afterThreeQuarter.visiblePixels!.visibility['part-window'].visiblePixels,
    ).toBeGreaterThan(0)
    expect(afterFront.visiblePixels!.visibility['part-window'].visibilityRatio).toBeCloseTo(
      beforeFront.visiblePixels!.visibility['part-window'].visibilityRatio!,
      6,
    )
    expect(
      afterThreeQuarter.visiblePixels!.visibility['part-window'].visibilityRatio,
    ).toBeCloseTo(
      beforeThreeQuarter.visiblePixels!.visibility['part-window'].visibilityRatio!,
      6,
    )
    expect(renderer.frames).toHaveLength(2)
    for (const frame of renderer.frames) {
      const caseMesh = frame.find((entry) => entry.partId === 'case')
      const windowMesh = frame.find((entry) => entry.partId === 'part-window')
      expect(caseMesh?.materials.some((material) => material.name === 'solid:85,96,112,255')).toBe(
        true,
      )
      expect(
        windowMesh?.materials.some((material) => material.hasMap && material.name.startsWith('texture:')),
      ).toBe(true)
    }

    // The whole surface batch remains one undo step with no geometry loss.
    expect(session.undo()).toBe(true)
    expect(JSON.stringify(session.committedDocument.clips)).toBe(JSON.stringify(before.clips))
    expect(session.document.parts.some((part) => part.id === 'part-window')).toBe(true)
    expect(findFace(session.document, 'case-face-front').textureId).toBeNull()
  })
})

const PAGE = 32
const IDENTITY = { x: 0, y: 0, z: 0, w: 1 } as const
const ROT_Z_90 = { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 } as const

function greyPage(id: string, ownerPartId: string): TextureRecord {
  const pixels = new Uint8Array(PAGE * PAGE * 4)
  for (let index = 0; index < pixels.length; index += 4) {
    pixels[index] = 170
    pixels[index + 1] = 160
    pixels[index + 2] = 150
    pixels[index + 3] = 255
  }
  return { id, ownerPartId, width: PAGE, height: PAGE, pixels }
}

function quadPart(id: string, parentGroupId: string): PartRecord {
  const vertices = [
    { id: `${id}-v0`, position: { x: -1, y: -1, z: 0 } },
    { id: `${id}-v1`, position: { x: 1, y: -1, z: 0 } },
    { id: `${id}-v2`, position: { x: 1, y: 1, z: 0 } },
    { id: `${id}-v3`, position: { x: -1, y: 1, z: 0 } },
  ]
  const face: Face = {
    id: `${id}-face`,
    vertexIds: vertices.map((vertex) => vertex.id),
    baseColor: [200, 30, 30, 255],
    textureId: 'page',
    slot: 0,
    uvs: [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 1, v: 1 },
      { u: 0, v: 1 },
    ],
  }
  return createPart({
    id,
    name: id,
    parentGroupId,
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { ...IDENTITY },
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh: { vertices, faces: [face] },
  })
}

function ridgePart(id: string, parentGroupId: string): PartRecord {
  const point = (name: string, x: number, y: number, z: number) => ({
    id: `${id}-${name}`,
    position: { x, y, z } satisfies Vec3,
  })
  const a = point('a', -1, -1, 0.04)
  const b = point('b', 0, -1, 0.54)
  const c = point('c', 0, 1, 0.54)
  const d = point('d', -1, 1, 0.04)
  const e = point('e', 1, -1, 0.04)
  const f = point('f', 1, 1, 0.04)
  const mesh: Mesh = {
    vertices: [a, b, c, d, e, f],
    faces: [
      {
        id: `${id}-left`,
        vertexIds: [a.id, b.id, c.id, d.id],
        baseColor: [90, 90, 200, 255],
        textureId: null,
        slot: null,
        uvs: null,
      },
      {
        id: `${id}-right`,
        vertexIds: [b.id, e.id, f.id, c.id],
        baseColor: [90, 200, 90, 255],
        textureId: null,
        slot: null,
        uvs: null,
      },
    ],
  }
  return createPart({
    id,
    name: id,
    parentGroupId,
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { ...IDENTITY },
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh,
  })
}

function group(id: string, parentGroupId: string | null): GroupRecord {
  return createGroup({
    id,
    name: id,
    parentGroupId,
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { ...IDENTITY },
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
  })
}

function animatedBakeDocument(): ProjectDocument {
  return createProject({
    id: 'surface-keyed-bake-fixture',
    name: 'Surface keyed bake fixture',
    groups: [group('root-rig', null), group('rig', 'root-rig'), group('source-branch', 'rig')],
    parts: [quadPart('receiver', 'rig'), ridgePart('source', 'source-branch')],
    textures: [greyPage('page', 'receiver')],
    clips: [
      {
        id: 'swing',
        name: 'Swing',
        endFrame: 24,
        loop: true,
        tracks: [
          {
            nodeId: 'root-rig',
            keys: [
              { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { ...IDENTITY } },
              { frame: 12, position: { x: 1, y: 0.5, z: 0 }, rotation: { ...ROT_Z_90 } },
              { frame: 24, position: { x: 0, y: 0, z: 0 }, rotation: { ...IDENTITY } },
            ],
          },
          {
            nodeId: 'rig',
            keys: [
              { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { ...IDENTITY } },
              { frame: 12, position: { x: 0, y: 0.25, z: 0.5 }, rotation: { ...IDENTITY } },
              { frame: 24, position: { x: 0, y: 0, z: 0 }, rotation: { ...IDENTITY } },
            ],
          },
        ],
      },
    ],
  })
}

function structureAndAnimation(document: ProjectDocument): string {
  return JSON.stringify({
    groups: document.groups,
    parts: document.parts.map((part) => ({
      id: part.id,
      parentGroupId: part.parentGroupId,
      position: part.position,
      rotation: part.rotation,
      scale: part.scale,
      pivot: part.pivot,
    })),
    clips: document.clips,
  })
}

function syncRunner() {
  return (request: NormalBakeKernelRequest) => ({
    promise: Promise.resolve(bakeNormalsKernel(request)),
    cancel: () => {},
  })
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('surface specialist keyed normal-bake diagnostics and rigid-rest opt-in', () => {
  it('reports keyed rejection, then commits an eligible opt-in rigid-rest bake without deleting clips or source geometry', async () => {
    const document = animatedBakeDocument()
    const beforeStructure = structureAndAnimation(document)
    const beforeClips = JSON.stringify(document.clips)
    const session = new EditorSession(document)
    const api = createLiveEditorApi({
      session,
      bake: { runBake: syncRunner() },
    })

    // Strict default rejects the keyed selection with the typed conflict and
    // leaves the document, parts and clips untouched.
    const strictStart = api.bakeSurfaceNormals({
      action: 'start',
      baseRevision: 0,
      sourcePartIds: ['source'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
    })
    expect(strictStart.ok).toBe(true)
    await flush()
    const strictStatus = api.bakeSurfaceNormals({
      action: 'status',
      jobId: strictStart.jobId,
    })
    expect(strictStatus.status).toBe('failed')
    expect((strictStatus.error as { code: string }).code).toBe('keyed')
    expect((strictStatus.error as { message: string }).message).toContain('keyed')
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(structureAndAnimation(session.document)).toBe(beforeStructure)
    expect(JSON.stringify(session.document.clips)).toBe(beforeClips)

    // Explicit opt-in rigid-rest is eligible for the shared rigid ancestor and
    // preserves hierarchy, tracks and keys byte-for-byte.
    const started = api.bakeSurfaceNormals({
      action: 'start',
      baseRevision: 0,
      sourcePartIds: ['source'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
      posePolicy: 'rigid-rest',
    })
    expect(started.ok).toBe(true)
    expect(started.posePolicy).toBe('rigid-rest')
    await flush()
    const status = api.bakeSurfaceNormals({ action: 'status', jobId: started.jobId })
    expect(status.status).toBe('ready')
    expect(status.posePolicy).toBe('rigid-rest')
    const summary = status.summary as {
      rigidRest: { commonAncestorIds: string[]; animatedNodeIds: string[] }
      eligibility: { removalSupported: boolean; retainedPartIds: string[] }
    }
    expect(summary.rigidRest).toEqual({
      commonAncestorIds: ['rig', 'root-rig'],
      animatedNodeIds: ['root-rig', 'rig'],
    })
    expect(summary.eligibility.removalSupported).toBe(false)
    expect(summary.eligibility.retainedPartIds).toEqual(['source'])
    expect(structureAndAnimation(session.document)).toBe(beforeStructure)
    expect(JSON.stringify(session.document.clips)).toBe(beforeClips)

    // Removal is rejected under rigid-rest; source geometry and clips remain.
    const candidateId = status.candidateId as string
    const removalAttempt = api.bakeSurfaceNormals({
      action: 'commit',
      candidateId,
      baseRevision: 0,
      removePartIds: ['source'],
    })
    expect(removalAttempt.ok).toBe(false)
    expect(removalAttempt.code).toBe('ineligible-removal')
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document.parts.some((part) => part.id === 'source')).toBe(true)
    expect(JSON.stringify(session.document.clips)).toBe(beforeClips)

    // Maps-only commit lands one undoable edit and keeps clips/keys/sources.
    const committed = api.bakeSurfaceNormals({
      action: 'commit',
      candidateId,
      baseRevision: 0,
    })
    expect(committed.ok).toBe(true)
    expect(committed.outcome).toBe('committed')
    expect(committed.removedPartIds).toEqual([])
    expect(session.revision).toBe(1)
    expect(session.document.textures.find((texture) => texture.id === 'page')!.normalMap).toBeDefined()
    expect(session.document.parts.some((part) => part.id === 'source')).toBe(true)
    expect(structureAndAnimation(session.document)).toBe(beforeStructure)
    expect(JSON.stringify(session.document.clips)).toBe(beforeClips)

    expect(session.undo()).toBe(true)
    expect(session.document.textures.find((texture) => texture.id === 'page')!.normalMap).toBeUndefined()
    expect(session.document.parts.some((part) => part.id === 'source')).toBe(true)
    expect(JSON.stringify(session.document.clips)).toBe(beforeClips)
    expect(structureAndAnimation(session.document)).toBe(beforeStructure)
  })
})
