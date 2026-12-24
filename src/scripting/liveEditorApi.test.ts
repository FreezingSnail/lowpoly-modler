import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { encode as encodePng } from 'fast-png'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  validateProjectDocument,
  type Face,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
  type SolidFace,
  type TextureRecord,
} from '../editor/document'
import { createSampleDocument } from '../editor/document.fixtures'
import modelingExamples from '../../src-tauri/crates/modler-mcp/fixtures/modeling-examples.json'
import { createBoxMesh, createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import {
  deletePartsWithPolicy,
  nodeLockedBlock,
  type EditPolicyBlock,
} from '../editor/editPolicy'
import {
  createNodeWorldMatrix,
  createPartWorldMatrix,
} from '../viewport/meshGeometry'
import { sceneMathStats } from '../scene/sceneMath'
import {
  PAINT_PAGE_HEIGHT,
  PAINT_PAGE_WIDTH,
  PAINT_SLOT_SIZE,
  PaintAllocationError,
  allocateUv,
  paintSlotLocation,
  projectAtlasTextureId,
} from '../paint/allocateUv'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'
import {
  LIVE_EDITOR_API_PROPERTY,
  createLiveEditorApi,
  installLiveEditorApi,
  sha256HexDigest,
  type LiveEditorApi,
  type LiveEditorSelection,
} from './liveEditorApi'
import { getMeshAdjacency } from '../editor/meshAdjacency'
import {
  InspectionError,
  MAX_INSPECTION_PAGE_ROWS,
  type ClipsInspectionResult,
  type FacePaintInspectionResult,
  type GeometryInspectionResult,
  type InspectionErrorCode,
  type IntersectionsInspectionResult,
  type KeysInspectionResult,
  type LightingInspectionResult,
  type PartTopologyEdgesInspectionResult,
  type PartTopologyFacesInspectionResult,
  type PartTopologyVerticesInspectionResult,
  type SceneInspectionQueryResult,
  type SpatialInspectionResult,
  type SummaryInspectionResult,
  validateEditBatch,
} from './editDsl'
import type { AnimationClip } from '../editor/animationTypes'
import { captureSharedRig } from '../editor/sharedRig'
import {
  evaluateSharedRigClipEligibility,
  sharedRigControlPaths,
  validateAnimationLibraryClipSelection,
} from '../export/sharedRigExport'
import type { SharedRigInspectionResult } from './editDsl'

// Delegate to the real allocator by default so tests can inject one unexpected
// failure without replacing allocation behavior elsewhere.
vi.mock('../paint/allocateUv', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../paint/allocateUv')>()
  return { ...actual, allocateUv: vi.fn(actual.allocateUv) }
})

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`missing part ${partId}`)
  }
  return part
}

function findNode(document: ProjectDocument, nodeId: string) {
  const node =
    document.parts.find((candidate) => candidate.id === nodeId) ??
    document.groups.find((candidate) => candidate.id === nodeId)
  if (node === undefined) {
    throw new Error(`missing node ${nodeId}`)
  }
  return node
}

function expectWorldClose(
  before: ProjectDocument,
  after: ProjectDocument,
  nodeId: string,
): void {
  const expected = createNodeWorldMatrix(findNode(before, nodeId), before)
  const actual = createNodeWorldMatrix(findNode(after, nodeId), after)
  for (let index = 0; index < 16; index += 1) {
    expect(actual.elements[index]).toBeCloseTo(expected.elements[index], 9)
  }
}

function worldVertexPositions(
  document: ProjectDocument,
  partId: string,
): Array<[number, number, number]> {
  const part = findPart(document, partId)
  const world = createNodeWorldMatrix(part, document)
  return part.mesh.vertices.map((vertex) =>
    new THREE.Vector3(vertex.position.x, vertex.position.y, vertex.position.z)
      .applyMatrix4(world)
      .toArray(),
  )
}

function expectWorldVerticesClose(
  before: ProjectDocument,
  after: ProjectDocument,
  partId: string,
): void {
  const expected = worldVertexPositions(before, partId)
  const actual = worldVertexPositions(after, partId)
  expect(actual).toHaveLength(expected.length)
  actual.forEach((vertex, vertexIndex) => {
    vertex.forEach((component, axisIndex) => {
      expect(component).toBeCloseTo(expected[vertexIndex][axisIndex], 9)
    })
  })
}

function findTexture(
  document: ProjectDocument,
  textureId: string,
): TextureRecord {
  const texture = document.textures.find(
    (candidate) => candidate.id === textureId,
  )
  if (texture === undefined) {
    throw new Error(`missing texture ${textureId}`)
  }
  return texture
}

function mixedBatch(baseRevision: number) {
  return {
    dslVersion: 1,
    baseRevision,
    label: 'warm the storefront',
    commands: [
      {
        type: 'resize-part',
        partId: 'part-sign',
        axis: 'y',
        factor: 2,
      },
      {
        type: 'fill-face',
        faceId: 'face-wall-front',
        color: [12, 34, 56, 255],
      },
    ],
  }
}

const BG: Rgba = [10, 20, 30, 255]
const FILL: Rgba = [200, 100, 50, 255]

interface ClippingDocument {
  document: ProjectDocument
  slot: number
  textureId: string
}

/**
 * One part with a 4-corner face mapped into slot 3 of a real 256 x 265 atlas.
 * The slot is pre-painted with `BG`; the UV polygon covers only the top-left
 * portion of the slot and continues into the neighbouring slot.
 */
function clippingDocument(): ClippingDocument {
  const slot = 3
  const location = paintSlotLocation(slot)
  const pixels = new Uint8Array(PAINT_PAGE_WIDTH * PAINT_PAGE_HEIGHT * 4)

  for (let row = 0; row < PAINT_SLOT_SIZE; row += 1) {
    for (let column = 0; column < PAINT_SLOT_SIZE; column += 1) {
      const offset =
        ((location.y + row) * PAINT_PAGE_WIDTH + location.x + column) * 4
      pixels[offset] = BG[0]
      pixels[offset + 1] = BG[1]
      pixels[offset + 2] = BG[2]
      pixels[offset + 3] = BG[3]
    }
  }

  const atlas: TextureRecord = {
    id: projectAtlasTextureId(0),
    ownerPartId: 'part-a',
    width: PAINT_PAGE_WIDTH,
    height: PAINT_PAGE_HEIGHT,
    pixels,
  }
  const unrelated: TextureRecord = {
    id: 'unrelated',
    ownerPartId: 'part-a',
    width: 1,
    height: 1,
    pixels: Uint8Array.of(9, 8, 7, 255),
  }

  const pixelUvs: Array<[number, number]> = [
    [96, 0],
    [144, 0],
    [144, 20],
    [96, 20],
  ]
  const face: MappedFace = {
    id: 'face-a',
    vertexIds: ['v0', 'v1', 'v2', 'v3'],
    baseColor: [1, 2, 3, 255],
    textureId: atlas.id,
    slot,
    uvs: pixelUvs.map(([x, y]) => ({
      u: x / PAINT_PAGE_WIDTH,
      v: y / PAINT_PAGE_HEIGHT,
    })),
  }
  const part = createPart({
    id: 'part-a',
    name: 'Part A',
    mesh: {
      vertices: [
        { id: 'v0', position: { x: 0, y: 0, z: 0 } },
        { id: 'v1', position: { x: 1, y: 0, z: 0 } },
        { id: 'v2', position: { x: 1, y: 1, z: 0 } },
        { id: 'v3', position: { x: 0, y: 1, z: 0 } },
      ],
      faces: [face],
    },
  })

  return {
    document: createProject({
      id: 'project-clip',
      name: 'Clip',
      parts: [part],
      textures: [atlas, unrelated],
    }),
    slot,
    textureId: atlas.id,
  }
}

function setTexel(
  pixels: Uint8Array,
  width: number,
  x: number,
  y: number,
  color: Rgba,
): void {
  const offset = (y * width + x) * 4
  pixels[offset] = color[0]
  pixels[offset + 1] = color[1]
  pixels[offset + 2] = color[2]
  pixels[offset + 3] = color[3]
}

function hasColor(pixels: Uint8Array, color: Rgba): boolean {
  for (let offset = 0; offset < pixels.length; offset += 4) {
    if (
      pixels[offset] === color[0] &&
      pixels[offset + 1] === color[1] &&
      pixels[offset + 2] === color[2] &&
      pixels[offset + 3] === color[3]
    ) {
      return true
    }
  }
  return false
}

/** One triangle mapped into an imported image with no slot-window clipping. */
function importedDocument(
  faceId: string,
  uvs: Array<{ u: number; v: number }>,
  width = 8,
  height = 8,
): { document: ProjectDocument; textureId: string } {
  const textureId = 'imported-paint'
  const texture: TextureRecord = {
    id: textureId,
    ownerPartId: 'part-a',
    width,
    height,
    kind: 'imported',
    source: {
      name: 'Paint import',
      uri: null,
      mimeType: 'image/png',
      width,
      height,
      wrap: 'clamp',
    },
    pixels: new Uint8Array(width * height * 4),
  }
  const face: MappedFace = {
    id: faceId,
    vertexIds: ['v0', 'v1', 'v2'],
    baseColor: [1, 2, 3, 255],
    textureId,
    slot: 0,
    uvs,
  }
  const part = createPart({
    id: 'part-a',
    name: 'Part A',
    mesh: {
      vertices: [
        { id: 'v0', position: { x: 0, y: 0, z: 0 } },
        { id: 'v1', position: { x: 1, y: 0, z: 0 } },
        { id: 'v2', position: { x: 0, y: 1, z: 0 } },
      ],
      faces: [face],
    },
  })
  return {
    document: createProject({
      id: 'project-import',
      name: 'Import',
      parts: [part],
      textures: [texture],
    }),
    textureId,
  }
}

/** One authored identity pose at a frame. */
function makeKey(frame: number) {
  return {
    frame,
    position: { x: frame, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
  }
}

/** Build one clip from node ids and their ascending frames. */
function makeClip(
  id: string,
  tracks: Array<[nodeId: string, frames: number[]]> = [],
): AnimationClip {
  return {
    id,
    name: `Clip ${id}`,
    endFrame: 1000,
    loop: false,
    tracks: tracks.map(([nodeId, frames]) => ({
      nodeId,
      keys: frames.map(makeKey),
    })),
  }
}

/** Assert a typed, renderer-safe inspection failure. */
function expectInspectionError(
  run: () => unknown,
  code: InspectionErrorCode,
): InspectionError {
  let caught: unknown
  try {
    run()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(InspectionError)
  const inspectionError = caught as InspectionError
  expect(inspectionError.code).toBe(code)
  return inspectionError
}

/** Narrow a mixed detail result to the shape the query asked for. */
function detail<T extends SceneInspectionQueryResult>(
  result: SceneInspectionQueryResult,
): T {
  return result as T
}

function rotatedPart(
  id: string,
  position: { x: number; y: number; z: number },
  rotationY = 0,
  scale?: { x: number; y: number; z: number },
): PartRecord {
  const transform = createIdentityTransform()
  transform.position = position
  if (scale !== undefined) {
    transform.scale = scale
  }
  if (rotationY !== 0) {
    const half = (rotationY * Math.PI) / 360
    transform.rotation = { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
  }
  return createPrimitivePart({
    id,
    name: id,
    kind: 'box',
    transform,
  })
}

function intersectionProject(parts: PartRecord[]): ProjectDocument {
  return createProject({ id: 'project-intersections', name: 'Hits', parts })
}

describe('live editor api revision and execution', () => {
  it('exposes committed inspection stamps across edits and undo', () => {
    const session = new EditorSession(createSampleDocument())
    const api = createLiveEditorApi({ session })
    expect(api.getInspectionStamp?.()).toMatchObject({ revision: 0 })
    api.execute(mixedBatch(0))
    expect(api.getInspectionStamp?.()).toMatchObject({ revision: 1 })
    expect(session.undo()).toBe(true)
    expect(api.getInspectionStamp?.()).toMatchObject({ revision: 2 })
  })

  it('applies a mixed resize and fill batch as one undo step', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute(mixedBatch(0))

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: ['part-sign'],
        faceIds: ['face-wall-front'],
      },
      label: 'warm the storefront',
    })

    const sign = findPart(session.document, 'part-sign')
    expect(sign.scale).toEqual({ x: 1, y: 2, z: 1 })

    const wallFace = findPart(session.document, 'part-wall').mesh
      .faces[0] as MappedFace
    expect(wallFace.baseColor).toEqual([180, 170, 150, 255])
    const atlas = findTexture(session.document, wallFace.textureId)
    expect(Array.from(atlas.pixels)).toEqual(
      new Array(4).fill(0).flatMap(() => [12, 34, 56, 255]),
    )

    expect(session.revision).toBe(1)
    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(2)
    expect(session.canUndo).toBe(false)
  })

  it('rejects a stale base revision without mutating or recording history', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute(mixedBatch(7))

    expect(result).toEqual({
      ok: false,
      code: 'stale-revision',
      revision: 0,
      issues: [],
    })
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('keeps the entire document unchanged when a later command is invalid', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'resize-part',
          partId: 'part-sign',
          axis: 'x',
          factor: 3,
        },
        {
          type: 'fill-face',
          faceId: 'face-missing',
          color: [0, 0, 0, 255],
        },
      ],
    })

    expect(result.ok).toBe(false)
    if (result.ok) {
      throw new Error('expected invalid batch')
    }
    expect(result.code).toBe('invalid-batch')
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: 'unknown-face',
        path: 'commands[1].faceId',
        commandIndex: 1,
        field: 'faceId',
      }),
    ])
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('reports an unknown part without changing the document', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'resize-part',
          partId: 'part-missing',
          axis: 'y',
          factor: 2,
        },
      ],
    })

    expect(result).toEqual({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'unknown-part',
          path: 'commands[0].partId',
          commandIndex: 0,
          field: 'partId',
        }),
      ],
    })
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('reports a busy editor without mutating the active preview', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    session.begin()
    session.preview((document) => ({ ...document, name: 'preview' }))

    const result = api.execute(mixedBatch(0))

    expect(result.ok).toBe(false)
    if (result.ok) {
      throw new Error('expected invalid batch')
    }
    expect(result.code).toBe('invalid-batch')
    expect(result.issues).toEqual([
      expect.objectContaining({ code: 'editor-busy' }),
    ])
    expect(session.document.name).toBe('preview')
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    session.cancel()
    expect(session.document).toBe(start)
  })

  it('replaces the project revision identity and rejects old batches', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    expect(api.execute(mixedBatch(0)).ok).toBe(true)
    expect(session.revision).toBe(1)

    const replacement = createProject({
      id: 'opened',
      name: 'Opened project',
      parts: [createPart({ id: 'opened-part', name: 'Opened part' })],
    })
    session.replaceDocument(replacement)

    expect(session.revision).toBe(2)
    expect(api.inspect().revision).toBe(2)
    expect(api.inspect().parts.map((part) => part.id)).toEqual([
      'opened-part',
    ])
    expect(api.inspect().parts[0].bounds).toBeUndefined()
    expect(api.inspect().faces).toEqual([])

    expect(api.execute(mixedBatch(1))).toEqual({
      ok: false,
      code: 'stale-revision',
      revision: 2,
      issues: [],
    })
    expect(session.document).toBe(replacement)
  })
})

describe('live editor api inspection', () => {
  it('reports revision, selection, hierarchy, bounds and stable face ids', () => {
    const selection: LiveEditorSelection = {
      partIds: ['part-sign'],
      groupIds: ['group-building'],
      faceIds: ['face-sign-front'],
    }
    const session = new EditorSession(createSampleDocument())
    const api = createLiveEditorApi({
      session,
      getSelection: () => selection,
    })

    const before = api.inspect()

    expect(before.revision).toBe(0)
    expect(before.selection).toEqual(selection)
    expect(before.selection).not.toBe(selection)

    expect(before.groups).toHaveLength(1)
    expect(before.groups[0]).toMatchObject({
      id: 'group-building',
      name: 'Building',
      parentGroupId: null,
      position: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
    })
    expect('bounds' in before.groups[0]).toBe(false)

    const wall = before.parts.find((part) => part.id === 'part-wall')!
    expect(wall).toMatchObject({
      name: 'Wall',
      parentGroupId: 'group-building',
    })
    expect(wall.bounds).toEqual({
      min: { x: -1, y: 0, z: 0 },
      max: { x: 1, y: 2, z: 0 },
    })

    const sign = before.parts.find((part) => part.id === 'part-sign')!
    expect(sign.bounds).toEqual({
      min: { x: -0.5, y: 1, z: 0.1 },
      max: { x: 0.5, y: 1.4, z: 0.1 },
    })

    expect(before.faces).toEqual([
      {
        id: 'face-wall-front',
        partId: 'part-wall',
        baseColor: [180, 170, 150, 255],
        textureId: 'texture-sign',
        materialId: null,
        paintable: true,
      },
      {
        id: 'face-sign-front',
        partId: 'part-sign',
        baseColor: [240, 210, 80, 255],
        textureId: null,
        materialId: null,
        paintable: false,
      },
    ])

    expect(
      before.faces.map((face) => [face.id, face.paintable]),
    ).toEqual([
      ['face-wall-front', true],
      ['face-sign-front', false],
    ])

    // Inspection owns cloned transforms, so callers cannot mutate the project.
    wall.position.x = 99
    expect(findPart(session.document, 'part-wall').position.x).toBe(0)

    expect(
      session.apply((document) => ({
        ...document,
        parts: document.parts.map((part) =>
          part.id === 'part-sign' ? { ...part, name: 'Renamed sign' } : part,
        ),
      })),
    ).toBe(true)

    const afterHumanEdit = api.inspect()
    expect(afterHumanEdit.revision).toBe(1)
    expect(
      afterHumanEdit.parts.find((part) => part.id === 'part-sign')?.name,
    ).toBe('Renamed sign')

    expect(session.undo()).toBe(true)
    expect(api.inspect().revision).toBe(2)
    expect(
      api.inspect().parts.find((part) => part.id === 'part-sign')?.name,
    ).toBe('Sign')
  })

  it('omits bounds for an empty part', () => {
    const document = createProject({
      id: 'project-empty',
      name: 'Empty',
      parts: [createPart({ id: 'empty-part', name: 'Empty part' })],
    })
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    expect(api.inspect().parts).toEqual([
      expect.objectContaining({ id: 'empty-part' }),
    ])
    expect(api.inspect().parts[0].bounds).toBeUndefined()
  })
})

describe('live editor api lighting inspection (M01)', () => {
  const twoPointPresentation = {
    ditheredLighting: false,
    grain: { cellPx: 2, strength: 0.65, bands: 4 },
    directionSpace: 'camera' as const,
    ambient: { color: [10, 20, 30] as [number, number, number], intensity: 0.3 },
    directional: {
      color: [255, 244, 230] as [number, number, number],
      intensity: 0.9,
      direction: { x: 0, y: 3, z: 4 },
    },
    pointLights: [
      {
        id: 'point-a',
        color: [255, 180, 90] as [number, number, number],
        position: { x: 1, y: 2, z: 3 },
        intensity: 1.5,
        range: 12,
      },
      {
        id: 'point-b',
        color: [90, 160, 255] as [number, number, number],
        position: { x: -4, y: 5, z: -6 },
        intensity: 0.75,
        range: 9,
      },
    ],
    glow: true,
  }

  it('resolves legacy defaults for an empty project', () => {
    const session = new EditorSession(createProject({}))
    const api = createLiveEditorApi({ session })

    const result = detail<LightingInspectionResult>(
      api.inspectDetails({ kind: 'lighting' }),
    )
    const length = Math.hypot(6, 10, 8)
    const direction = { x: 6 / length, y: 10 / length, z: 8 / length }

    expect(Object.keys(result)).toEqual([
      'kind',
      'revision',
      'authored',
      'effective',
    ])
    expect(result).toEqual({
      kind: 'lighting',
      revision: 0,
      authored: {},
      effective: {
        enabled: true,
        grain: null,
        space: 'world',
        direction,
        directional: { color: [255, 255, 255], intensity: 1, direction },
        ambient: { color: [255, 255, 255], intensity: 0 },
        ambientFloor: 0.24,
        pointLights: [],
        glow: false,
      },
    })
    expect(result.revision).toBe(api.inspect().revision)
  })

  it('reads both authored point lights with ids so one can move without deleting its sibling', () => {
    const parts = [
      rotatedPart('lamp-a', { x: 0, y: 0, z: 0 }),
      rotatedPart('lamp-b', { x: 3, y: 0, z: 0 }),
      rotatedPart('lamp-c', { x: 6, y: 0, z: 0 }),
    ]
    const session = new EditorSession(
      createProject({ presentation: twoPointPresentation, parts }),
    )
    const api = createLiveEditorApi({ session })

    const result = detail<LightingInspectionResult>(
      api.inspectDetails({ kind: 'lighting' }),
    )

    expect(Object.keys(result)).toEqual([
      'kind',
      'revision',
      'authored',
      'effective',
    ])
    // Authored is verbatim (direction not normalized) and present-only.
    expect(result.authored).toEqual(twoPointPresentation)
    expect(result.authored.pointLights?.map((light) => light.id)).toEqual([
      'point-a',
      'point-b',
    ])
    expect(result.effective.enabled).toBe(false)
    expect(result.effective.grain).toEqual({ cellPx: 2, strength: 0.65, bands: 4 })
    expect(result.effective.space).toBe('camera')
    expect(result.effective.direction).toEqual({ x: 0, y: 0.6, z: 0.8 })
    expect(result.effective.directional).toEqual({
      color: [255, 244, 230],
      intensity: 0.9,
      direction: { x: 0, y: 0.6, z: 0.8 },
    })
    expect(result.effective.ambient).toEqual({
      color: [10, 20, 30],
      intensity: 0.3,
    })
    // An authored ambient record sets the legacy floor to zero.
    expect(result.effective.ambientFloor).toBe(0)
    expect(result.effective.pointLights).toEqual(twoPointPresentation.pointLights)
    expect(result.effective.glow).toBe(true)

    // Geometry size cannot change the reply: same presentation, no parts.
    const bare = createLiveEditorApi({
      session: new EditorSession(
        createProject({ presentation: twoPointPresentation }),
      ),
    })
    expect(
      detail<LightingInspectionResult>(bare.inspectDetails({ kind: 'lighting' })),
    ).toEqual(result)
  })

  it('returns all eight authored point lights bounded by the light list', () => {
    const pointLights = Array.from({ length: 8 }, (_, index) => ({
      id: `point-${index}`,
      color: [index, index + 1, index + 2] as [number, number, number],
      position: { x: index, y: index * 2, z: -index },
      intensity: index + 1,
      range: 10 + index,
    }))
    const api = createLiveEditorApi({
      session: new EditorSession(
        createProject({ presentation: { pointLights } }),
      ),
    })

    const result = detail<LightingInspectionResult>(
      api.inspectDetails({ kind: 'lighting' }),
    )

    expect(result.authored).toEqual({ pointLights })
    expect(result.effective.pointLights).toEqual(pointLights)
    expect(result.effective.pointLights.map((light) => light.id)).toEqual(
      pointLights.map((light) => light.id),
    )
    expect(Object.keys(result.effective)).not.toContain('items')
    expect(JSON.stringify(result).length).toBeLessThan(4000)
  })

  it('deep-copies nested arrays so mutating the reply cannot mutate the scene', () => {
    const session = new EditorSession(
      createProject({ presentation: twoPointPresentation }),
    )
    const api = createLiveEditorApi({ session })

    const result = detail<LightingInspectionResult>(
      api.inspectDetails({ kind: 'lighting' }),
    )
    result.authored.pointLights![0].position.x = 999
    ;(result.authored.pointLights![0].color as unknown as number[])[0] = 0
    result.authored.directional!.direction.y = 999
    result.effective.grain!.cellPx = 6
    result.effective.direction.x = 999
    result.effective.pointLights[1].position.z = 999
    ;(result.effective.ambient.color as unknown as number[])[0] = 0

    // Authored and effective clones are independent within one reply.
    expect(result.effective.pointLights[0].position.x).toBe(1)

    const reread = detail<LightingInspectionResult>(
      api.inspectDetails({ kind: 'lighting' }),
    )
    expect(reread.authored).toEqual(twoPointPresentation)
    expect(reread.effective.pointLights).toEqual(twoPointPresentation.pointLights)
    expect(session.committedDocument.presentation).toEqual(twoPointPresentation)
  })

  it('rejects extra scope, cursor and selection fields', () => {
    const api = createLiveEditorApi({
      session: new EditorSession(
        createProject({ presentation: twoPointPresentation }),
      ),
    })

    for (const query of [
      { kind: 'lighting', cursor: { revision: 0, offset: 1 } },
      { kind: 'lighting', groupId: 'group-a' },
      { kind: 'lighting', partId: 'part-a' },
      { kind: 'lighting', includeDescendants: true },
      { kind: 'lighting', fields: ['id'] },
      { kind: 'lighting', limit: 5 },
    ]) {
      expectInspectionError(
        () => api.inspectDetails(query),
        'invalid-arguments',
      )
    }
  })

  it('keeps query-free inspection and summary shapes stable', () => {
    const session = new EditorSession(
      createProject({ presentation: twoPointPresentation }),
    )
    const api = createLiveEditorApi({ session })

    const full = api.inspect() as unknown as Record<string, unknown>
    expect(full).not.toHaveProperty('authored')
    expect(full).not.toHaveProperty('effective')
    expect(full).not.toHaveProperty('nextCursor')

    const summary = detail<SummaryInspectionResult>(
      api.inspectDetails({ kind: 'summary' }),
    )
    expect(summary.kind).toBe('summary')
    expect(summary.revision).toBe(api.inspect().revision)
    expect(Object.keys(summary)).toEqual([
      'kind',
      'revision',
      'projectName',
      'generation',
      'selection',
      'totals',
      'groups',
      'nextCursor',
    ])
  })

  it('identifies a replacement document in a fresh summary', () => {
    const session = new EditorSession(createProject({ id: 'same-id', name: 'First' }))
    const api = createLiveEditorApi({ session })
    const first = detail<SummaryInspectionResult>(api.inspectDetails({ kind: 'summary' }))
    session.replaceDocument(createProject({ id: 'same-id', name: 'Replacement' }))
    const next = detail<SummaryInspectionResult>(api.inspectDetails({ kind: 'summary' }))
    expect(first.projectName).toBe('First')
    expect(next.projectName).toBe('Replacement')
    expect(next.generation).not.toBe(first.generation)
    expect(next.revision).toBeGreaterThan(first.revision)
  })
})

describe('live editor api detail inspection', () => {
  it('pages stored clips in document order with a next cursor', () => {
    const clips = Array.from({ length: 65 }, (_, index) =>
      makeClip(`clip-${index}`),
    )
    const session = new EditorSession(createProject({ clips }))
    const api = createLiveEditorApi({ session })

    const first = detail<ClipsInspectionResult>(
      api.inspectDetails({ kind: 'clips' }),
    )
    expect(first).toEqual({
      kind: 'clips',
      revision: 0,
      fps: 24,
      items: clips.slice(0, MAX_INSPECTION_PAGE_ROWS).map((clip) => ({
        clipId: clip.id,
        name: clip.name,
        endFrame: clip.endFrame,
        loop: clip.loop,
        trackCount: 0,
        loopClosed: null,
        loopMismatches: [],
      })),
      nextCursor: { revision: 0, offset: MAX_INSPECTION_PAGE_ROWS },
    })

    const second = detail<ClipsInspectionResult>(
      api.inspectDetails({
        kind: 'clips',
        cursor: first.nextCursor!,
      }),
    )
    expect(second.items).toHaveLength(1)
    expect(second.items[0].clipId).toBe('clip-64')
    expect(second.nextCursor).toBeNull()

    const exact = new EditorSession(
      createProject({ clips: clips.slice(0, MAX_INSPECTION_PAGE_ROWS) }),
    )
    const exactPage = detail<ClipsInspectionResult>(
      createLiveEditorApi({
        session: exact,
      }).inspectDetails({ kind: 'clips' }),
    )
    expect(exactPage.items).toHaveLength(MAX_INSPECTION_PAGE_ROWS)
    expect(exactPage.nextCursor).toBeNull()
  })

  it('reports loop closure and mismatched tracks on clip rows', () => {
    const pose = (frame: number, x: number) => ({
      frame,
      position: { x, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
    })
    const open: AnimationClip = {
      id: 'clip-open',
      name: 'Open',
      endFrame: 24,
      loop: true,
      tracks: [
        {
          nodeId: 'part-sign',
          keys: [pose(0, 0), pose(24, 3)],
        },
      ],
    }
    const closed: AnimationClip = {
      id: 'clip-closed',
      name: 'Closed',
      endFrame: 24,
      loop: true,
      tracks: [
        {
          nodeId: 'part-sign',
          keys: [pose(0, 1), pose(24, 1)],
        },
      ],
    }
    const session = new EditorSession({
      ...createSampleDocument(),
      clips: [open, closed],
    })
    const api = createLiveEditorApi({ session })

    const result = detail<ClipsInspectionResult>(
      api.inspectDetails({ kind: 'clips' }),
    )

    expect(result.items).toEqual([
      {
        clipId: 'clip-open',
        name: 'Open',
        endFrame: 24,
        loop: true,
        trackCount: 1,
        loopClosed: false,
        loopMismatches: [
          {
            nodeId: 'part-sign',
            nodeName: 'Sign',
            position: true,
            rotation: false,
            scale: false,
          },
        ],
      },
      {
        clipId: 'clip-closed',
        name: 'Closed',
        endFrame: 24,
        loop: true,
        trackCount: 1,
        loopClosed: true,
        loopMismatches: [],
      },
    ])
  })

  it('rejects an empty cursor at the row count but serves an empty first page', () => {
    const empty = new EditorSession(createProject({}))
    const api = createLiveEditorApi({ session: empty })

    expect(api.inspectDetails({ kind: 'clips' })).toMatchObject({
      items: [],
      nextCursor: null,
    })
    expectInspectionError(
      () =>
        api.inspectDetails({
          kind: 'clips',
          cursor: { revision: 0, offset: 1 },
        }),
      'invalid-arguments',
    )

    const clips = Array.from({ length: 65 }, (_, index) =>
      makeClip(`clip-${index}`),
    )
    const paged = createLiveEditorApi({
      session: new EditorSession(createProject({ clips })),
    })
    expectInspectionError(
      () =>
        paged.inspectDetails({
          kind: 'clips',
          cursor: { revision: 0, offset: 65 },
        }),
      'invalid-arguments',
    )
  })

  it('rejects a clip cursor after an edit and again after undo', () => {
    const clips = Array.from({ length: 65 }, (_, index) =>
      makeClip(`clip-${index}`),
    )
    const session = new EditorSession(createProject({ clips }))
    const api = createLiveEditorApi({ session })
    const cursor = detail<ClipsInspectionResult>(
      api.inspectDetails({ kind: 'clips' }),
    ).nextCursor!
    const query = { kind: 'clips' as const, cursor }

    expect(
      session.apply((document) => ({ ...document, name: 'Renamed' })),
    ).toBe(true)
    expectInspectionError(
      () => api.inspectDetails(query),
      'stale-revision',
    )

    expect(session.undo()).toBe(true)
    expectInspectionError(
      () => api.inspectDetails(query),
      'stale-revision',
    )
  })

  it('pages keys across tracks in stored order and ascending frame', () => {
    const frames = (count: number) => Array.from({ length: count }, (_, i) => i)
    const clip = makeClip('clip-a', [
      ['part-sign', frames(40)],
      ['part-wall', frames(30)],
    ])
    const document = { ...createSampleDocument(), clips: [clip] }
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    const first = detail<KeysInspectionResult>(
      api.inspectDetails({ kind: 'keys', clipId: 'clip-a' }),
    )
    expect(first).toMatchObject({
      kind: 'keys',
      revision: 0,
      clipId: 'clip-a',
      nextCursor: { revision: 0, offset: MAX_INSPECTION_PAGE_ROWS },
    })
    expect(first.items).toHaveLength(MAX_INSPECTION_PAGE_ROWS)
    expect(first.items.slice(0, 40).every((row) => row.nodeId === 'part-sign')).toBe(
      true,
    )
    expect(first.items[40]).toEqual({
      nodeId: 'part-wall',
      frame: 0,
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
    })

    const second = detail<KeysInspectionResult>(
      api.inspectDetails({
        kind: 'keys',
        clipId: 'clip-a',
        cursor: first.nextCursor!,
      }),
    )
    expect(second.items).toHaveLength(6)
    expect(second.items[0]).toMatchObject({ nodeId: 'part-wall', frame: 24 })
    expect(second.nextCursor).toBeNull()
  })

  it('handles exact, empty and out-of-range key pages', () => {
    const frames = Array.from(
      { length: MAX_INSPECTION_PAGE_ROWS },
      (_, index) => index,
    )
    const exact = createLiveEditorApi({
      session: new EditorSession({
        ...createSampleDocument(),
        clips: [makeClip('clip-a', [['part-sign', frames]])],
      }),
    })
    const page = detail<KeysInspectionResult>(
      exact.inspectDetails({ kind: 'keys', clipId: 'clip-a' }),
    )
    expect(page.items).toHaveLength(MAX_INSPECTION_PAGE_ROWS)
    expect(page.nextCursor).toBeNull()
    expectInspectionError(
      () =>
        exact.inspectDetails({
          kind: 'keys',
          clipId: 'clip-a',
          cursor: { revision: 0, offset: MAX_INSPECTION_PAGE_ROWS },
        }),
      'invalid-arguments',
    )

    const empty = createLiveEditorApi({
      session: new EditorSession({
        ...createSampleDocument(),
        clips: [makeClip('clip-a')],
      }),
    })
    expect(
      detail<KeysInspectionResult>(
        empty.inspectDetails({ kind: 'keys', clipId: 'clip-a' }),
      ),
    ).toMatchObject({ items: [], nextCursor: null })
    expectInspectionError(
      () =>
        empty.inspectDetails({
          kind: 'keys',
          clipId: 'clip-a',
          cursor: { revision: 0, offset: 1 },
        }),
      'invalid-arguments',
    )
  })

  it('filters keys by multiple node ids and projects requested channels', () => {
    const session = new EditorSession({
      ...createSampleDocument(),
      clips: [makeClip('clip-a', [['part-wall', [0, 24]], ['part-sign', [12]]])],
    })
    const api = createLiveEditorApi({ session })
    const page = detail<KeysInspectionResult>(api.inspectDetails({
      kind: 'keys', clipId: 'clip-a', nodeIds: ['part-sign', 'part-wall'], channels: ['scale'],
    }))
    expect(page.items.map(({ nodeId, frame }) => [nodeId, frame])).toEqual([
      ['part-wall', 0], ['part-wall', 24], ['part-sign', 12],
    ])
    expect(page.items[0]).toMatchObject({ nodeId: 'part-wall', frame: 0, scale: { x: 1, y: 1, z: 1 } })
    expect(page.items[0]).not.toHaveProperty('position')
    expect(page.items[0]).not.toHaveProperty('rotation')
    expect(page.items[0]).toHaveProperty('authoredScale', false)
  })

  it('pages multi-node key filters using the filtered row count', () => {
    const frames = (count: number) => Array.from({ length: count }, (_, i) => i)
    const api = createLiveEditorApi({
      session: new EditorSession({
        ...createSampleDocument(),
        clips: [makeClip('clip-a', [
          ['part-wall', frames(40)], ['part-sign', frames(30)],
        ])],
      }),
    })
    const first = detail<KeysInspectionResult>(api.inspectDetails({
      kind: 'keys', clipId: 'clip-a', nodeIds: ['part-sign', 'part-wall'], channels: ['position'],
    }))
    expect(first.items).toHaveLength(MAX_INSPECTION_PAGE_ROWS)
    expect(first.nextCursor).toEqual({ revision: 0, offset: MAX_INSPECTION_PAGE_ROWS })
    const second = detail<KeysInspectionResult>(api.inspectDetails({
      kind: 'keys', clipId: 'clip-a', nodeIds: ['part-sign', 'part-wall'], channels: ['position'],
      cursor: first.nextCursor!,
    }))
    expect(second.items).toHaveLength(6)
    expect(second.items.every((row) => row.nodeId === 'part-sign')).toBe(true)
    expect(second.items[0]).not.toHaveProperty('scale')
    expect(second.items[0]).not.toHaveProperty('authoredScale')
    expect(second.nextCursor).toBeNull()
  })

  it('keeps key rows isolated from the stored pose records', () => {
    const document = {
      ...createSampleDocument(),
      clips: [makeClip('clip-a', [['part-sign', [0]]])],
    }
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    const page = detail<KeysInspectionResult>(
      api.inspectDetails({ kind: 'keys', clipId: 'clip-a' }),
    )
    page.items[0].position!.x = 99
    page.items[0].rotation!.w = 0
    page.items[0].scale!.x = 99
    page.items[0].frame = 12

    const stored = session.document.clips[0].tracks[0].keys[0]
    expect(stored.position.x).toBe(0)
    expect(stored.rotation.w).toBe(1)
    expect(stored.scale).toBeUndefined()
    expect(stored.frame).toBe(0)
  })

  it('checks cursor staleness before resolving a missing clip', () => {
    const session = new EditorSession(
      createProject({ clips: [makeClip('clip-a')] }),
    )
    const api = createLiveEditorApi({ session })

    expectInspectionError(
      () => api.inspectDetails({ kind: 'keys', clipId: 'missing' }),
      'unknown-clip',
    )

    expect(
      session.apply((document) => ({ ...document, name: 'Renamed' })),
    ).toBe(true)
    expectInspectionError(
      () =>
        api.inspectDetails({
          kind: 'keys',
          clipId: 'missing',
          cursor: { revision: 0, offset: 1 },
        }),
      'stale-revision',
    )
  })

  it('reports solid, legacy, atlas and imported face paint rows', () => {
    const sample = createLiveEditorApi({
      session: new EditorSession(createSampleDocument()),
    })

    expect(
      sample.inspectDetails({ kind: 'face-paint', faceId: 'face-sign-front' }),
    ).toEqual({
      kind: 'face-paint',
      revision: 0,
      faceId: 'face-sign-front',
      partId: 'part-sign',
      texture: null,
      paintBounds: null,
    })
    expect(
      sample.inspectDetails({ kind: 'face-paint', faceId: 'face-wall-front' }),
    ).toEqual({
      kind: 'face-paint',
      revision: 0,
      faceId: 'face-wall-front',
      partId: 'part-wall',
      texture: {
        textureId: 'texture-sign',
        width: 2,
        height: 2,
        kind: 'legacy-slot',
        slot: null,
      },
      paintBounds: { x: 0, y: 0, width: 2, height: 2 },
    })

    const atlas = createLiveEditorApi({
      session: new EditorSession(clippingDocument().document),
    })
    expect(
      atlas.inspectDetails({ kind: 'face-paint', faceId: 'face-a' }),
    ).toEqual({
      kind: 'face-paint',
      revision: 0,
      faceId: 'face-a',
      partId: 'part-a',
      texture: {
        textureId: projectAtlasTextureId(0),
        width: PAINT_PAGE_WIDTH,
        height: PAINT_PAGE_HEIGHT,
        kind: 'atlas',
        slot: 3,
      },
      paintBounds: { x: 96, y: 0, width: 32, height: 20 },
    })

    const imported = importedDocument('face-import', [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 0, v: 1 },
    ])
    const importedApi = createLiveEditorApi({
      session: new EditorSession(imported.document),
    })
    expect(
      importedApi.inspectDetails({
        kind: 'face-paint',
        faceId: 'face-import',
      }),
    ).toEqual({
      kind: 'face-paint',
      revision: 0,
      faceId: 'face-import',
      partId: 'part-a',
      texture: {
        textureId: imported.textureId,
        width: 8,
        height: 8,
        kind: 'imported',
        slot: null,
      },
      paintBounds: { x: 0, y: 0, width: 8, height: 8 },
    })
  })

  it('reports unknown faces and a missing mapped texture', () => {
    const real = createLiveEditorApi({
      session: new EditorSession(createSampleDocument()),
    })
    expectInspectionError(
      () => real.inspectDetails({ kind: 'face-paint', faceId: 'missing' }),
      'unknown-face',
    )

    const broken = {
      ...createSampleDocument(),
      textures: [],
    }
    const stubSession = {
      revision: 0,
      committedDocument: broken,
    } as unknown as EditorSession
    const stub = createLiveEditorApi({ session: stubSession })
    expectInspectionError(
      () =>
        stub.inspectDetails({
          kind: 'face-paint',
          faceId: 'face-wall-front',
        }),
      'missing-texture',
    )
  })

  it('reads the committed snapshot and revision during an active preview', () => {
    const previewClip = makeClip('clip-preview')
    const document = {
      ...createSampleDocument(),
      clips: [makeClip('clip-a', [['part-sign', [0]]])],
    }
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    const inspectionBefore = api.inspect()
    const clipsBefore = api.inspectDetails({ kind: 'clips' })

    session.begin()
    session.preview((staged) => ({
      ...staged,
      name: 'Preview name',
      clips: [...staged.clips, previewClip],
    }))

    expect(session.document.clips).toHaveLength(2)
    expect(api.inspect()).toEqual(inspectionBefore)
    expect(api.inspectDetails({ kind: 'clips' })).toEqual(clipsBefore)

    session.commit()
    expect(api.inspect().revision).toBe(1)
    expect(
      detail<ClipsInspectionResult>(api.inspectDetails({ kind: 'clips' })).items.map(
        (row) => row.clipId,
      ),
    ).toEqual(['clip-a', 'clip-preview'])
  })

  it('pairs the inspection snapshot and revision before selection runs', () => {
    const session = new EditorSession(createSampleDocument())
    const api = createLiveEditorApi({
      session,
      getSelection: () => {
        session.apply((document) => ({
          ...document,
          parts: document.parts.map((part) =>
            part.id === 'part-sign'
              ? { ...part, position: { ...part.position, x: 1 } }
              : part,
          ),
        }))
        return { partIds: [], groupIds: [], faceIds: [] }
      },
    })

    const inspection = api.inspect()
    expect(inspection.revision).toBe(0)
    expect(
      inspection.parts.find((part) => part.id === 'part-sign')?.position.x,
    ).toBe(0)
    expect(session.revision).toBe(1)
    expect(findPart(session.document, 'part-sign').position.x).toBe(1)
  })

  it('rejects malformed queries with a generic renderer-safe message', () => {
    const api = createLiveEditorApi({
      session: new EditorSession(createSampleDocument()),
    })
    const hugeField = 'x'.repeat(200_000)
    const error = expectInspectionError(
      () => api.inspectDetails({ kind: 'clips', [hugeField]: true }),
      'invalid-arguments',
    )
    expect(error.message).toBe('invalid inspection query')
    expect(error.message).not.toContain(hugeField.slice(0, 32))
  })
})

describe('live editor api part-topology inspection', () => {
  function topologyApi(document: ProjectDocument) {
    const session = new EditorSession(document)
    return { session, api: createLiveEditorApi({ session }) }
  }

  function stripDocument(): ProjectDocument {
    const vertices: PartRecord['mesh']['vertices'] = [
      ...Array.from({ length: 35 }, (_, index) => ({
        id: `vertex-strip-bottom-${index}`,
        position: { x: index, y: 0, z: 0 },
      })),
      ...Array.from({ length: 35 }, (_, index) => ({
        id: `vertex-strip-top-${index}`,
        position: { x: index, y: 1, z: 0 },
      })),
    ]
    const faces: PartRecord['mesh']['faces'] = Array.from(
      { length: 34 },
      (_, index) => ({
        id: `face-strip-${index}`,
        vertexIds: [
          `vertex-strip-bottom-${index}`,
          `vertex-strip-bottom-${index + 1}`,
          `vertex-strip-top-${index + 1}`,
          `vertex-strip-top-${index}`,
        ],
        baseColor: [10, 20, 30, 255] as Rgba,
        textureId: null,
        slot: null,
        uvs: null,
      }),
    )
    const part = createPart({
      id: 'part-strip',
      name: 'Strip',
      mesh: { vertices, faces },
    })
    return createProject({
      id: 'project-strip',
      name: 'Strip',
      parts: [part],
    })
  }

  it('discovers the painted wall quad vertices, edges and face in mesh order', () => {
    const document = createSampleDocument()
    const { api } = topologyApi(document)
    const wall = findPart(document, 'part-wall')

    const vertices = detail<PartTopologyVerticesInspectionResult>(
      api.inspectDetails({
        kind: 'part-topology',
        partId: 'part-wall',
        element: 'vertices',
      }),
    )
    expect(vertices).toEqual({
      kind: 'part-topology',
      revision: 0,
      partId: 'part-wall',
      element: 'vertices',
      items: wall.mesh.vertices.map((vertex) => ({
        vertexId: vertex.id,
        position: vertex.position,
      })),
      nextCursor: null,
    })

    const edges = detail<PartTopologyEdgesInspectionResult>(
      api.inspectDetails({
        kind: 'part-topology',
        partId: 'part-wall',
        element: 'edges',
      }),
    )
    expect(edges.items).toEqual([
      {
        vertexIds: ['vertex-wall-0', 'vertex-wall-1'],
        faceIds: ['face-wall-front'],
        length: 2,
      },
      {
        vertexIds: ['vertex-wall-1', 'vertex-wall-2'],
        faceIds: ['face-wall-front'],
        length: 2,
      },
      {
        vertexIds: ['vertex-wall-2', 'vertex-wall-3'],
        faceIds: ['face-wall-front'],
        length: 2,
      },
      {
        vertexIds: ['vertex-wall-0', 'vertex-wall-3'],
        faceIds: ['face-wall-front'],
        length: 2,
      },
    ])
    expect(edges.items.map(({ vertexIds, faceIds }) => ({ vertexIds, faceIds }))).toEqual(
      getMeshAdjacency(wall.mesh).edges.map((edge) => ({
        vertexIds: [...edge.vertexIds],
        faceIds: [...edge.faceIds],
      })),
    )

    const faces = detail<PartTopologyFacesInspectionResult>(
      api.inspectDetails({
        kind: 'part-topology',
        partId: 'part-wall',
        element: 'faces',
      }),
    )
    expect(faces.items).toEqual([
      {
        faceId: 'face-wall-front',
        vertexIds: [
          'vertex-wall-0',
          'vertex-wall-1',
          'vertex-wall-2',
          'vertex-wall-3',
        ],
        smoothShading: false,
        twoSided: false,
        // One-face parts render two-sided under the legacy rule.
        effectivelyTwoSided: true,
      },
    ])

    // The painted mapping for the discovered face still resolves.
    expect(
      detail<FacePaintInspectionResult>(
        api.inspectDetails({ kind: 'face-paint', faceId: 'face-wall-front' }),
      ).partId,
    ).toBe('part-wall')
  })

  it('matches editor adjacency and authored face flags on a multi-face part', () => {
    const box = createPrimitivePart({
      id: 'part-box',
      name: 'Box',
      kind: 'box',
      transform: createIdentityTransform(),
    })
    const flagged: PartRecord = {
      ...box,
      mesh: {
        ...box.mesh,
        faces: box.mesh.faces.map((face, index) =>
          index === 0
            ? { ...face, smoothShading: true as const, twoSided: true as const }
            : face,
        ),
      },
    }
    const document = createProject({
      id: 'project-box',
      name: 'Box',
      parts: [flagged],
    })
    const { api } = topologyApi(document)

    const edges = detail<PartTopologyEdgesInspectionResult>(
      api.inspectDetails({
        kind: 'part-topology',
        partId: 'part-box',
        element: 'edges',
      }),
    )
    const positionById = new Map(
      flagged.mesh.vertices.map((vertex) => [vertex.id, vertex.position]),
    )
    expect(edges.items).toEqual(
      getMeshAdjacency(flagged.mesh).edges.map((edge) => {
        const first = positionById.get(edge.vertexIds[0])!
        const second = positionById.get(edge.vertexIds[1])!
        return {
          vertexIds: [...edge.vertexIds],
          faceIds: [...edge.faceIds],
          length: Math.hypot(
            first.x - second.x,
            first.y - second.y,
            first.z - second.z,
          ),
        }
      }),
    )
    expect(edges.items.some((edge) => edge.faceIds.length === 2)).toBe(true)

    const faces = detail<PartTopologyFacesInspectionResult>(
      api.inspectDetails({
        kind: 'part-topology',
        partId: 'part-box',
        element: 'faces',
      }),
    )
    expect(faces.items.map((face) => face.vertexIds)).toEqual(
      flagged.mesh.faces.map((face) => face.vertexIds),
    )
    expect(faces.items[0]).toEqual({
      faceId: flagged.mesh.faces[0].id,
      vertexIds: flagged.mesh.faces[0].vertexIds,
      smoothShading: true,
      twoSided: true,
      effectivelyTwoSided: true,
    })
    expect(
      faces.items.slice(1).every(
        (face) =>
          face.smoothShading === false &&
          face.twoSided === false &&
          face.effectivelyTwoSided === false,
      ),
    ).toBe(true)
  })

  it('pages vertices and edges at 64 rows and rejects offsets outside the set', () => {
    const document = stripDocument()
    const strip = findPart(document, 'part-strip')
    const { api } = topologyApi(document)

    const vertexPages: PartTopologyVerticesInspectionResult[] = []
    let cursor: { revision: number; offset: number } | undefined
    do {
      const page: PartTopologyVerticesInspectionResult =
        detail<PartTopologyVerticesInspectionResult>(
          api.inspectDetails({
            kind: 'part-topology',
            partId: 'part-strip',
            element: 'vertices',
            ...(cursor === undefined ? {} : { cursor }),
          }),
        )
      vertexPages.push(page)
      cursor = page.nextCursor ?? undefined
    } while (cursor !== undefined)
    expect(vertexPages.map((page) => page.items.length)).toEqual([64, 6])
    expect(vertexPages[0].nextCursor).toEqual({ revision: 0, offset: 64 })
    expect(vertexPages.flatMap((page) => page.items)).toEqual(
      strip.mesh.vertices.map((vertex) => ({
        vertexId: vertex.id,
        position: vertex.position,
      })),
    )

    const adjacency = getMeshAdjacency(strip.mesh)
    const edgePages: PartTopologyEdgesInspectionResult[] = []
    cursor = undefined
    do {
      const page: PartTopologyEdgesInspectionResult =
        detail<PartTopologyEdgesInspectionResult>(
          api.inspectDetails({
            kind: 'part-topology',
            partId: 'part-strip',
            element: 'edges',
            ...(cursor === undefined ? {} : { cursor }),
          }),
        )
      edgePages.push(page)
      cursor = page.nextCursor ?? undefined
    } while (cursor !== undefined)
    expect(edgePages[0].items).toHaveLength(MAX_INSPECTION_PAGE_ROWS)
    expect(edgePages.flatMap((page) => page.items).map((edge) => edge.vertexIds)).toEqual(
      adjacency.edges.map((edge) => [...edge.vertexIds]),
    )
    expectInspectionError(
      () =>
        api.inspectDetails({
          kind: 'part-topology',
          partId: 'part-strip',
          element: 'edges',
          cursor: { revision: 0, offset: adjacency.edges.length },
        }),
      'invalid-arguments',
    )

    const empty = createPart({
      id: 'part-empty',
      name: 'Empty',
      mesh: { vertices: [], faces: [] },
    })
    const emptyApi = topologyApi(
      createProject({ id: 'project-empty', name: 'Empty', parts: [empty] }),
    ).api
    expect(
      emptyApi.inspectDetails({
        kind: 'part-topology',
        partId: 'part-empty',
        element: 'faces',
      }),
    ).toEqual({
      kind: 'part-topology',
      revision: 0,
      partId: 'part-empty',
      element: 'faces',
      items: [],
      nextCursor: null,
    })
  })

  it('rejects stale cursors, unknown parts and malformed selectors', () => {
    const document = createSampleDocument()
    const { session, api } = topologyApi(document)

    for (const partId of ['part-missing', 'group-building']) {
      expectInspectionError(
        () =>
          api.inspectDetails({
            kind: 'part-topology',
            partId,
            element: 'edges',
          }),
        'unknown-part',
      )
    }

    for (const query of [
      { kind: 'part-topology', element: 'edges' },
      { kind: 'part-topology', partId: '   ', element: 'edges' },
      { kind: 'part-topology', partId: 'part-wall' },
      { kind: 'part-topology', partId: 'part-wall', element: 'corners' },
      { kind: 'part-topology', partId: 'part-wall', element: 3 },
      {
        kind: 'part-topology',
        partId: 'part-wall',
        element: 'faces',
        faceId: 'face-wall-front',
      },
      {
        kind: 'part-topology',
        partId: 'part-wall',
        element: 'vertices',
        cursor: { revision: 0, offset: 0 },
      },
    ]) {
      expectInspectionError(
        () => api.inspectDetails(query),
        'invalid-arguments',
      )
    }

    const first = detail<PartTopologyVerticesInspectionResult>(
      api.inspectDetails({
        kind: 'part-topology',
        partId: 'part-wall',
        element: 'vertices',
      }),
    )
    session.apply((doc) => ({ ...doc, name: 'Renamed' }))
    expectInspectionError(
      () =>
        api.inspectDetails({
          kind: 'part-topology',
          partId: 'part-wall',
          element: 'vertices',
          cursor: { revision: first.revision, offset: 1 },
        }),
      'stale-revision',
    )
  })

  it('returns immutable pages that cannot mutate the committed mesh', () => {
    const document = createSampleDocument()
    const { session, api } = topologyApi(document)
    const query = {
      kind: 'part-topology',
      partId: 'part-wall',
    } as const

    const vertices = detail<PartTopologyVerticesInspectionResult>(
      api.inspectDetails({ ...query, element: 'vertices' }),
    )
    vertices.items[0].position.x = 999
    const edges = detail<PartTopologyEdgesInspectionResult>(
      api.inspectDetails({ ...query, element: 'edges' }),
    )
    edges.items[0].vertexIds[0] = 'vertex-hacked'
    edges.items[0].faceIds.push('face-hacked')
    edges.items[0].length = -1
    const faces = detail<PartTopologyFacesInspectionResult>(
      api.inspectDetails({ ...query, element: 'faces' }),
    )
    faces.items[0].vertexIds.push('vertex-hacked')

    const wall = findPart(document, 'part-wall')
    expect(wall.mesh.vertices[0].position).toEqual({ x: -1, y: 0, z: 0 })
    expect(wall.mesh.faces[0].vertexIds).toHaveLength(4)
    expect(session.revision).toBe(0)
    expect(session.document).toBe(document)

    const reread = detail<PartTopologyVerticesInspectionResult>(
      api.inspectDetails({ ...query, element: 'vertices' }),
    )
    expect(reread.items[0].position).toEqual({ x: -1, y: 0, z: 0 })
    expect(
      detail<PartTopologyEdgesInspectionResult>(
        api.inspectDetails({ ...query, element: 'edges' }),
      ).items[0],
    ).toEqual({
      vertexIds: ['vertex-wall-0', 'vertex-wall-1'],
      faceIds: ['face-wall-front'],
      length: 2,
    })
    expect(
      detail<PartTopologyFacesInspectionResult>(
        api.inspectDetails({ ...query, element: 'faces' }),
      ).items[0].vertexIds,
    ).toHaveLength(4)
  })
})

describe('live editor api discrete modeling planner', () => {
  function modelingApi(
    document: ProjectDocument,
    viewState?: ReturnType<typeof createPartViewState>,
  ) {
    const session = new EditorSession(document)
    const api = createLiveEditorApi({
      session,
      ...(viewState === undefined
        ? {}
        : { getPartViewState: () => viewState }),
    })
    return { session, api }
  }

  function paintedBoxDocument(): ProjectDocument {
    const box = createPrimitivePart({
      id: 'part-box',
      name: 'Box',
      kind: 'box',
      transform: createIdentityTransform(),
    })
    const solid = createProject({
      id: 'project-box',
      name: 'Box',
      parts: [box],
    })
    return allocateUv(
      solid,
      'part-box',
      box.mesh.faces.map((face) => face.id),
    ).document
  }

  function topologyEdges(
    api: ReturnType<typeof createLiveEditorApi>,
    partId: string,
  ): PartTopologyEdgesInspectionResult {
    return detail<PartTopologyEdgesInspectionResult>(
      api.inspectDetails({ kind: 'part-topology', partId, element: 'edges' }),
    )
  }

  function topologyFaces(
    api: ReturnType<typeof createLiveEditorApi>,
    partId: string,
  ): PartTopologyFacesInspectionResult {
    return detail<PartTopologyFacesInspectionResult>(
      api.inspectDetails({ kind: 'part-topology', partId, element: 'faces' }),
    )
  }

  function expectFailure(
    result: ReturnType<ReturnType<typeof createLiveEditorApi>['execute']>,
    code: string,
    path: string,
    field: string,
  ): void {
    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code,
          path,
          commandIndex: expect.any(Number),
          field,
        }),
      ],
    })
  }

  // Minimal canvas globals so the GLB exporter can encode textures under
  // the node test environment (same stub shape as sceneExport.test.ts).
  class TestImageData {
    readonly data: Uint8ClampedArray
    readonly width: number
    readonly height: number
    constructor(
      data: Uint8ClampedArray | Uint8Array | number[],
      width: number,
      height: number,
    ) {
      this.data =
        data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data)
      this.width = width
      this.height = height
    }
  }

  class TestCanvasContext {
    private image: TestImageData | null = null
    translate(): void {}
    scale(): void {}
    putImageData(image: TestImageData): void {
      this.image = image
    }
    encode(): Uint8Array {
      if (this.image === null) {
        throw new Error('test canvas has no image data')
      }
      return encodePng({
        width: this.image.width,
        height: this.image.height,
        data: this.image.data,
        channels: 4,
        depth: 8,
      })
    }
  }

  class TestCanvas {
    width = 1
    height = 1
    private readonly context = new TestCanvasContext()
    getContext(): TestCanvasContext {
      return this.context
    }
    toBlob(callback: (blob: Blob | null) => void, mimeType = 'image/png'): void {
      const bytes = this.context.encode()
      const copy = new Uint8Array(bytes.length)
      copy.set(bytes)
      callback(new Blob([copy], { type: mimeType }))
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

  function stubGlbExportGlobals(): void {
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag !== 'canvas') {
          throw new Error(`unexpected element "${tag}"`)
        }
        return new TestCanvas()
      },
    })
    vi.stubGlobal('ImageData', TestImageData)
    vi.stubGlobal('FileReader', TestFileReader)
    vi.stubGlobal('self', globalThis)
    vi.stubGlobal('createImageBitmap', async () => ({
      width: 1,
      height: 1,
      close: () => {},
    }))
  }

  it('resizes a discovered painted wall edge symmetrically, retaining ids and UVs', () => {
    const start = createSampleDocument()
    const { session, api } = modelingApi(start)
    const wallBefore = findPart(start, 'part-wall')
    const faceBefore = wallBefore.mesh.faces[0] as MappedFace
    const pixelsBefore = findTexture(start, faceBefore.textureId!).pixels

    const discovered = topologyEdges(api, 'part-wall')
    const edge = discovered.items.find(
      (candidate) =>
        candidate.vertexIds[0] === 'vertex-wall-0' &&
        candidate.vertexIds[1] === 'vertex-wall-1',
    )!
    expect(edge.length).toBe(2)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'set-edge-length',
          partId: 'part-wall',
          vertexIds: edge.vertexIds,
          length: 1,
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: {
        partIds: ['part-wall'],
        faceIds: ['face-wall-front'],
        vertexIds: ['vertex-wall-0', 'vertex-wall-1'],
      },
    })

    const wall = findPart(session.document, 'part-wall')
    const positionOf = (vertexId: string) =>
      wall.mesh.vertices.find((vertex) => vertex.id === vertexId)!.position
    // Both endpoints moved symmetrically about the saved midpoint (0, 0, 0).
    expect(positionOf('vertex-wall-0')).toEqual({ x: -0.5, y: 0, z: 0 })
    expect(positionOf('vertex-wall-1')).toEqual({ x: 0.5, y: 0, z: 0 })
    expect(positionOf('vertex-wall-2')).toEqual({ x: 1, y: 2, z: 0 })
    expect(positionOf('vertex-wall-3')).toEqual({ x: -1, y: 2, z: 0 })

    const faceAfter = wall.mesh.faces[0] as MappedFace
    expect(faceAfter.id).toBe(faceBefore.id)
    expect(faceAfter.vertexIds).toEqual(faceBefore.vertexIds)
    expect(faceAfter.uvs).toEqual(faceBefore.uvs)
    expect(faceAfter.textureId).toBe(faceBefore.textureId)
    expect(findTexture(session.document, faceAfter.textureId!).pixels).toBe(
      pixelsBefore,
    )

    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('treats resizing to the current length as a no-op and rejects bad edges atomically', () => {
    const start = createSampleDocument()
    const { session, api } = modelingApi(start)

    const noop = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'set-edge-length',
          partId: 'part-wall',
          vertexIds: ['vertex-wall-0', 'vertex-wall-1'],
          length: 2,
        },
      ],
    })
    expect(noop).toEqual({
      ok: true,
      revision: 0,
      label: null,
      affected: { partIds: [], faceIds: [] },
    })
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)

    expectFailure(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'set-edge-length',
            partId: 'part-missing',
            vertexIds: ['vertex-wall-0', 'vertex-wall-1'],
            length: 1,
          },
        ],
      }),
      'unknown-part',
      'commands[0].partId',
      'partId',
    )
    expectFailure(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'set-edge-length',
            partId: 'group-building',
            vertexIds: ['vertex-wall-0', 'vertex-wall-1'],
            length: 1,
          },
        ],
      }),
      'unknown-part',
      'commands[0].partId',
      'partId',
    )
    expectFailure(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'set-edge-length',
            partId: 'part-wall',
            vertexIds: ['vertex-wall-0', 'vertex-missing'],
            length: 1,
          },
        ],
      }),
      'unknown-vertex',
      'commands[0].vertexIds[1]',
      'vertexIds',
    )
    expectFailure(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'set-edge-length',
            partId: 'part-wall',
            // Diagonal of the quad: both endpoints exist, no edge joins them.
            vertexIds: ['vertex-wall-0', 'vertex-wall-2'],
            length: 1,
          },
        ],
      }),
      'unknown-edge',
      'commands[0].vertexIds',
      'vertexIds',
    )
    expectFailure(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'set-edge-length',
            partId: 'part-wall',
            vertexIds: ['vertex-wall-0', 'vertex-wall-1'],
            length: 1e-12,
          },
        ],
      }),
      'invalid-edge-length',
      'commands[0].length',
      'length',
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('blocks edge edits on locked and hidden parts like the editor action', () => {
    const start = createSampleDocument()
    const locked = modelingApi(
      start,
      createPartViewState({ lockedPartIds: ['part-wall'] }),
    )
    expectFailure(
      locked.api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'set-edge-length',
            partId: 'part-wall',
            vertexIds: ['vertex-wall-0', 'vertex-wall-1'],
            length: 1,
          },
        ],
      }),
      'part-locked',
      'commands[0].partId',
      'partId',
    )
    expect(locked.session.document).toBe(start)

    const hidden = modelingApi(
      start,
      createPartViewState({ hiddenPartIds: ['part-wall'] }),
    )
    expectFailure(
      hidden.api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'set-edge-length',
            partId: 'part-wall',
            vertexIds: ['vertex-wall-0', 'vertex-wall-1'],
            length: 1,
          },
        ],
      }),
      'part-hidden',
      'commands[0].partId',
      'partId',
    )
    expect(hidden.session.document).toBe(start)
    expect(hidden.session.canUndo).toBe(false)
  })

  it('sets and clears smooth shading for explicit faces and the whole part', () => {
    const start = paintedBoxDocument()
    const { session, api } = modelingApi(start)
    const before = findPart(start, 'part-box')
    const discovered = topologyFaces(api, 'part-box').items.map(
      (row) => row.faceId,
    )
    expect(discovered).toEqual(before.mesh.faces.map((face) => face.id))
    expect(discovered.every((_, index) => before.mesh.faces[index].smoothShading === undefined)).toBe(true)

    const subset = [discovered[1], discovered[2]]
    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'set-face-shading',
          partId: 'part-box',
          smoothShading: true,
          faceIds: subset,
        },
      ],
    })
    expect(result).toMatchObject({
      ok: true,
      revision: 1,
      affected: { partIds: ['part-box'], faceIds: subset },
    })
    const after = findPart(session.document, 'part-box')
    for (const face of after.mesh.faces) {
      expect(face.smoothShading === true).toBe(subset.includes(face.id))
      const beforeFace = before.mesh.faces.find((f) => f.id === face.id)!
      expect(face.vertexIds).toEqual(beforeFace.vertexIds)
      expect(face.textureId).toBe(beforeFace.textureId)
      expect(face.uvs).toEqual(beforeFace.uvs)
      expect(face.twoSided).toBe(beforeFace.twoSided)
    }

    // Clearing with the flags already matching is a no-op.
    const noopSessionDocument = session.document
    const noop = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [
        {
          type: 'set-face-shading',
          partId: 'part-box',
          smoothShading: true,
          faceIds: subset,
        },
      ],
    })
    expect(noop).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: { partIds: [], faceIds: [] },
    })
    expect(session.document).toBe(noopSessionDocument)

    // Omission selects every face; clearing changes only the faces that
    // were actually smooth, so only the subset is reported.
    const cleared = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [
        { type: 'set-face-shading', partId: 'part-box', smoothShading: false },
      ],
    })
    expect(cleared).toMatchObject({ ok: true, revision: 2 })
    if (cleared.ok) {
      expect(cleared.affected.faceIds).toEqual(subset)
      expect(cleared.affected.vertexIds).toBeUndefined()
    }
    const flat = findPart(session.document, 'part-box')
    expect(
      flat.mesh.faces.every((face) => face.smoothShading === undefined),
    ).toBe(true)

    expect(session.undo()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('validates shading targets and honours lock and visibility', () => {
    const painted = paintedBoxDocument()
    const sample = createSampleDocument()
    const wall = findPart(sample, 'part-wall')
    const document = createProject({
      id: 'project-shading',
      name: 'Shading',
      parts: [
        findPart(painted, 'part-box'),
        { ...wall, parentGroupId: null },
        createPart({
          id: 'part-empty',
          name: 'Empty',
          mesh: { vertices: [], faces: [] },
        }),
      ],
      textures: [...painted.textures, ...sample.textures],
    })
    const { session, api } = modelingApi(document)

    expectFailure(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'set-face-shading',
            partId: 'part-box',
            smoothShading: true,
            faceIds: ['face-missing'],
          },
        ],
      }),
      'unknown-face',
      'commands[0].faceIds[0]',
      'faceIds',
    )
    expectFailure(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'set-face-shading',
            partId: 'part-box',
            smoothShading: true,
            // Exists in the project, but belongs to another part.
            faceIds: ['face-wall-front'],
          },
        ],
      }),
      'unknown-face',
      'commands[0].faceIds[0]',
      'faceIds',
    )
    expectFailure(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'set-face-shading',
            partId: 'part-empty',
            smoothShading: true,
          },
        ],
      }),
      'invalid-face-ids',
      'commands[0].faceIds',
      'faceIds',
    )
    expect(session.document).toBe(document)

    const locked = modelingApi(
      document,
      createPartViewState({ lockedPartIds: ['part-box'] }),
    )
    expectFailure(
      locked.api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'set-face-shading',
            partId: 'part-box',
            smoothShading: true,
          },
        ],
      }),
      'part-locked',
      'commands[0].partId',
      'partId',
    )

    const hidden = modelingApi(
      document,
      createPartViewState({ hiddenPartIds: ['part-box'] }),
    )
    expectFailure(
      hidden.api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'set-face-shading',
            partId: 'part-box',
            smoothShading: true,
          },
        ],
      }),
      'part-hidden',
      'commands[0].partId',
      'partId',
    )
    expect(hidden.session.document).toBe(document)
  })

  it('cuts a two-sided sign panel, retaining the first-corner child id', () => {
    const start = createSampleDocument()
    const { session, api } = modelingApi(start)
    const discovered = topologyFaces(api, 'part-sign')
    expect(discovered.items[0].effectivelyTwoSided).toBe(true)
    const vertexIdsBefore = new Set(
      findPart(start, 'part-sign').mesh.vertices.map((v) => v.id),
    )

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'cut-face',
          partId: 'part-sign',
          faceId: 'face-sign-front',
          direction: 0,
          fraction: 0.5,
        },
      ],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('cut failed')
    expect(result.revision).toBe(1)
    expect(result.affected.partIds).toEqual(['part-sign'])
    expect(result.affected.faceIds[0]).toBe('face-sign-front')

    const sign = findPart(session.document, 'part-sign')
    expect(sign.mesh.faces).toHaveLength(2)
    const retained = sign.mesh.faces.find(
      (face) => face.id === 'face-sign-front',
    )!
    const created = sign.mesh.faces.find(
      (face) => face.id !== 'face-sign-front',
    )!
    expect(result.affected.faceIds).toContain(created.id)
    // The retained child contains the original first corner.
    expect(retained.vertexIds).toContain('vertex-sign-0')
    expect(created.vertexIds).not.toContain('vertex-sign-0')
    expect(retained.vertexIds).toContain(created.vertexIds[0])
    expect(retained.twoSided).toBe(true)
    expect(created.twoSided).toBe(true)

    const newVertexIds = result.affected.vertexIds!
    expect(newVertexIds).toHaveLength(2)
    for (const vertexId of newVertexIds) {
      expect(vertexIdsBefore.has(vertexId)).toBe(false)
      expect(
        sign.mesh.vertices.some((vertex) => vertex.id === vertexId),
      ).toBe(true)
      expect(retained.vertexIds).toContain(vertexId)
      expect(created.vertexIds).toContain(vertexId)
    }

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('cuts a painted closed box face with conforming neighbours and cropped UVs', () => {
    const start = paintedBoxDocument()
    const { session, api } = modelingApi(start)
    const boxBefore = findPart(start, 'part-box')
    const topBefore = boxBefore.mesh.faces.find((face) =>
      face.id.endsWith('-face-top'),
    ) as MappedFace
    const neighborsBefore = boxBefore.mesh.faces.filter(
      (face) =>
        face.id !== topBefore.id &&
        face.vertexIds.some((vertexId) => topBefore.vertexIds.includes(vertexId)),
    )
    expect(neighborsBefore).toHaveLength(4)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'cut-face',
          partId: 'part-box',
          faceId: topBefore.id,
          direction: 0,
          fraction: 0.5,
        },
      ],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('cut failed')

    const box = findPart(session.document, 'part-box')
    expect(box.mesh.faces).toHaveLength(7)
    const retained = box.mesh.faces.find((face) => face.id === topBefore.id) as MappedFace
    const created = box.mesh.faces.find(
      (face) => !boxBefore.mesh.faces.some((before) => before.id === face.id),
    ) as MappedFace
    expect(created).toBeDefined()
    expect(result.affected.faceIds).toContain(created.id)
    for (const child of [retained, created]) {
      expect(child.vertexIds).toHaveLength(4)
      expect(child.textureId).toBe(topBefore.textureId)
      expect(child.uvs).toHaveLength(4)
      expect(child.uvs).not.toEqual(topBefore.uvs)
    }
    // Neighbours walked by a cut edge gained the shared new vertex; the
    // other two neighbours kept their loops.
    const cutEdgeNeighbors = neighborsBefore.filter((face) =>
      result.affected.faceIds.includes(face.id) && face.id !== topBefore.id,
    )
    expect(cutEdgeNeighbors).toHaveLength(2)
    const gainedVertices = new Set<string>()
    for (const neighbor of cutEdgeNeighbors) {
      const rebuilt = box.mesh.faces.find((face) => face.id === neighbor.id)!
      expect(rebuilt.vertexIds).toHaveLength(neighbor.vertexIds.length + 1)
      // Each conforming neighbour gains the one new vertex on its cut edge.
      const gained = result.affected.vertexIds!.filter((vertexId) =>
        rebuilt.vertexIds.includes(vertexId),
      )
      expect(gained).toHaveLength(1)
      gained.forEach((vertexId) => gainedVertices.add(vertexId))
    }
    expect(gainedVertices).toEqual(new Set(result.affected.vertexIds))
    expect(result.affected.vertexIds).toHaveLength(2)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('runs later commands against retained ids from an earlier cut in one undo step', () => {
    const start = createSampleDocument()
    const { session, api } = modelingApi(start)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'cut-face',
          partId: 'part-sign',
          faceId: 'face-sign-front',
          direction: 1,
          fraction: 0.25,
        },
        {
          type: 'set-face-shading',
          partId: 'part-sign',
          smoothShading: true,
          faceIds: ['face-sign-front'],
        },
      ],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('mixed cut batch failed')
    expect(result.affected.vertexIds).toHaveLength(2)
    expect(result.affected.faceIds).toContain('face-sign-front')

    const sign = findPart(session.document, 'part-sign')
    expect(sign.mesh.faces).toHaveLength(2)
    expect(
      sign.mesh.faces.find((face) => face.id === 'face-sign-front')
        ?.smoothShading,
    ).toBe(true)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects ineligible cuts and foreign faces without publishing', () => {
    const triangle = createProject({
      id: 'project-triangle',
      name: 'Triangle',
      parts: [
        createPart({
          id: 'part-triangle',
          name: 'Triangle',
          mesh: {
            vertices: [
              { id: 'v0', position: { x: 0, y: 0, z: 0 } },
              { id: 'v1', position: { x: 1, y: 0, z: 0 } },
              { id: 'v2', position: { x: 0, y: 1, z: 0 } },
            ],
            faces: [
              {
                id: 'face-triangle',
                vertexIds: ['v0', 'v1', 'v2'],
                baseColor: [1, 2, 3, 255],
                textureId: null,
                slot: null,
                uvs: null,
              },
            ],
          },
        }),
      ],
    })
    const { session, api } = modelingApi(triangle)

    expectFailure(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'cut-face',
            partId: 'part-triangle',
            faceId: 'face-triangle',
            direction: 0,
            fraction: 0.5,
          },
        ],
      }),
      'ineligible-cut',
      'commands[0].faceId',
      'faceId',
    )
    expectFailure(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'cut-face',
            partId: 'part-triangle',
            faceId: 'face-missing',
            direction: 0,
            fraction: 0.5,
          },
        ],
      }),
      'unknown-face',
      'commands[0].faceId',
      'faceId',
    )
    expect(session.document).toBe(triangle)
    expect(session.canUndo).toBe(false)

    const start = createSampleDocument()
    const foreign = modelingApi(start)
    expectFailure(
      foreign.api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'cut-face',
            partId: 'part-sign',
            faceId: 'face-wall-front',
            direction: 0,
            fraction: 0.5,
          },
        ],
      }),
      'unknown-face',
      'commands[0].faceId',
      'faceId',
    )
    expect(foreign.session.document).toBe(start)
  })

  it('bevels a discovered painted box edge, allocates strip paint, and exports', async () => {
    const start = paintedBoxDocument()
    const { session, api } = modelingApi(start)
    const boxBefore = findPart(start, 'part-box')

    const discovered = topologyEdges(api, 'part-box')
    const edge = discovered.items.find((candidate) =>
      candidate.faceIds.some((faceId) => faceId.endsWith('-face-top')),
    )!
    const endpoints = new Set(edge.vertexIds)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'bevel-edge',
          partId: 'part-box',
          vertexIds: edge.vertexIds,
          width: 0.1,
          segments: 2,
        },
      ],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('bevel failed')
    expect(result.revision).toBe(1)
    expect(result.affected.partIds).toEqual(['part-box'])
    expect(result.affected.vertexIds).toHaveLength(6)
    expect(result.affected.textureIds).toBeDefined()

    const box = findPart(session.document, 'part-box')
    // Both endpoints retired; six profile vertices allocated.
    for (const vertexId of endpoints) {
      expect(box.mesh.vertices.some((v) => v.id === vertexId)).toBe(false)
    }
    for (const vertexId of result.affected.vertexIds!) {
      expect(box.mesh.vertices.some((v) => v.id === vertexId)).toBe(true)
      expect(boxBefore.mesh.vertices.some((v) => v.id === vertexId)).toBe(false)
    }
    expect(box.mesh.vertices).toHaveLength(
      boxBefore.mesh.vertices.length - 2 + 6,
    )

    const stripIds = new Set(
      box.mesh.faces
        .filter(
          (face) => !boxBefore.mesh.faces.some((before) => before.id === face.id),
        )
        .map((face) => face.id),
    )
    expect(stripIds).toHaveLength(2)
    for (const faceId of stripIds) {
      expect(result.affected.faceIds).toContain(faceId)
    }
    for (const face of box.mesh.faces) {
      if (stripIds.has(face.id)) {
        // New strips received allocated paint.
        expect(face.textureId).not.toBeNull()
        expect(face.slot).not.toBeNull()
        expect(face.uvs).toHaveLength(face.vertexIds.length)
      } else if (edge.faceIds.includes(face.id)) {
        // Incident faces retained their paint on the trimmed rail.
        const before = boxBefore.mesh.faces.find((f) => f.id === face.id) as MappedFace
        const after = face as MappedFace
        expect(after.textureId).toBe(before.textureId)
        expect(after.uvs).toHaveLength(after.vertexIds.length)
      }
    }
    expect(box.mesh.faces).toHaveLength(boxBefore.mesh.faces.length + 2)

    // Topology discovery at the new revision sees the strips.
    const facesAfter = topologyFaces(api, 'part-box')
    expect(facesAfter.revision).toBe(1)
    for (const faceId of stripIds) {
      expect(facesAfter.items.some((row) => row.faceId === faceId)).toBe(true)
    }

    // The committed document round-trips through the project archive.
    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    const reopenedBox = findPart(reopened, 'part-box')
    expect(reopenedBox.mesh.faces.map((face) => face.id)).toEqual(
      box.mesh.faces.map((face) => face.id),
    )
    expect(
      reopenedBox.mesh.faces
        .filter((face) => stripIds.has(face.id))
        .every((face) => face.textureId !== null),
    ).toBe(true)

    stubGlbExportGlobals()
    try {
      const glb = await api.exportScene({ baseRevision: 1 })
      expect(glb.ok).toBe(true)
      if (glb.ok) {
        expect(glb.byteLength).toBeGreaterThan(0)
      }
    } finally {
      vi.unstubAllGlobals()
    }

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('rolls back bevels for width, topology, lock, visibility and allocation failures', () => {
    const start = paintedBoxDocument()
    const { session, api } = modelingApi(start)
    const edge = topologyEdges(api, 'part-box').items[0]

    expectFailure(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'bevel-edge',
            partId: 'part-box',
            vertexIds: edge.vertexIds,
            width: 100,
            segments: 1,
          },
        ],
      }),
      'ineligible-bevel',
      'commands[0].width',
      'width',
    )
    expectFailure(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'bevel-edge',
            partId: 'part-box',
            // Opposite corners of the bottom quad form no edge.
            vertexIds: ['part-box-vertex-0', 'part-box-vertex-2'],
            width: 0.1,
            segments: 1,
          },
        ],
      }),
      'unknown-edge',
      'commands[0].vertexIds',
      'vertexIds',
    )
    expectFailure(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'bevel-edge',
            partId: 'part-box',
            vertexIds: ['part-box-vertex-0', 'vertex-missing'],
            width: 0.1,
            segments: 1,
          },
        ],
      }),
      'unknown-vertex',
      'commands[0].vertexIds[1]',
      'vertexIds',
    )
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)

    const locked = modelingApi(
      start,
      createPartViewState({ lockedPartIds: ['part-box'] }),
    )
    expectFailure(
      locked.api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'bevel-edge',
            partId: 'part-box',
            vertexIds: edge.vertexIds,
            width: 0.1,
            segments: 1,
          },
        ],
      }),
      'part-locked',
      'commands[0].partId',
      'partId',
    )
    const hidden = modelingApi(
      start,
      createPartViewState({ hiddenPartIds: ['part-box'] }),
    )
    expectFailure(
      hidden.api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'bevel-edge',
            partId: 'part-box',
            vertexIds: edge.vertexIds,
            width: 0.1,
            segments: 1,
          },
        ],
      }),
      'part-hidden',
      'commands[0].partId',
      'partId',
    )

    vi.mocked(allocateUv).mockImplementationOnce(() => {
      throw new PaintAllocationError('atlas page is full')
    })
    expectFailure(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'bevel-edge',
            partId: 'part-box',
            vertexIds: edge.vertexIds,
            width: 0.1,
            segments: 1,
          },
        ],
      }),
      'paint-allocation-failed',
      'commands[0].vertexIds',
      'vertexIds',
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('discards earlier commands when a later modeling command fails', () => {
    const start = createSampleDocument()
    const { session, api } = modelingApi(start)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'set-edge-length',
          partId: 'part-wall',
          vertexIds: ['vertex-wall-0', 'vertex-wall-1'],
          length: 1,
        },
        {
          // A one-face panel is not a closed mesh, so beveling its edge is
          // ineligible; the earlier resize must not publish either.
          type: 'bevel-edge',
          partId: 'part-wall',
          vertexIds: ['vertex-wall-0', 'vertex-wall-1'],
          width: 0.1,
          segments: 1,
        },
      ],
    })
    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'ineligible-bevel',
          path: 'commands[1].vertexIds',
          commandIndex: 1,
          field: 'vertexIds',
        }),
      ],
    })
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})

describe('live editor api shared transform and sibling grouping planner', () => {
  function sharedApi(
    document: ProjectDocument,
    options?: {
      viewState?: ReturnType<typeof createPartViewState>
      selection?: LiveEditorSelection
    },
  ) {
    const session = new EditorSession(document)
    const selection = options?.selection
    const viewState = options?.viewState
    const api = createLiveEditorApi({
      session,
      ...(selection === undefined ? {} : { getSelection: () => selection }),
      ...(viewState === undefined
        ? {}
        : { getPartViewState: () => viewState }),
    })
    return { session, api }
  }

  function transformWith(
    overrides: Partial<ReturnType<typeof createIdentityTransform>>,
  ): ReturnType<typeof createIdentityTransform> {
    return { ...createIdentityTransform(), ...overrides }
  }

  function quatY(radians: number) {
    const quaternion = new THREE.Quaternion().setFromAxisAngle(
      new THREE.Vector3(0, 1, 0),
      radians,
    )
    return { x: quaternion.x, y: quaternion.y, z: quaternion.z, w: quaternion.w }
  }

  function boxPart(
    id: string,
    parentGroupId: string | null,
    transform: ReturnType<typeof createIdentityTransform>,
  ): PartRecord {
    return createPrimitivePart({
      id,
      name: id,
      kind: 'box',
      parentGroupId,
      transform,
    })
  }

  function rootPair(): ProjectDocument {
    return createProject({
      parts: [
        boxPart('part-a', null, transformWith({
          position: { x: 1, y: 0.5, z: 0 },
          rotation: quatY(0.25),
          scale: { x: 1.5, y: 1, z: 1 },
          pivot: { x: 0.25, y: 0.15, z: -0.1 },
        })),
        boxPart('part-b', null, transformWith({
          position: { x: -1.5, y: 1, z: 2 },
          rotation: quatY(-0.5),
          scale: { x: -1, y: 2, z: 1 },
          pivot: { x: -0.2, y: 0.4, z: 0.1 },
        })),
      ],
    })
  }

  function independentParents(): ProjectDocument {
    const groupA = createGroup({
      id: 'group-a',
      name: 'Group A',
      transform: transformWith({
        position: { x: 2, y: -1, z: 0.5 },
        rotation: quatY(Math.PI / 2),
      }),
    })
    const groupB = createGroup({
      id: 'group-b',
      name: 'Group B',
      transform: transformWith({
        position: { x: -1, y: 3, z: 0 },
        rotation: quatY(-Math.PI / 2),
        scale: { x: 2, y: 1, z: 0.5 },
      }),
    })
    return createProject({
      groups: [groupA, groupB],
      parts: [
        boxPart('part-a', groupA.id, transformWith({
          position: { x: 1, y: 0.5, z: 0 },
          rotation: quatY(0.25),
          scale: { x: 1.5, y: 1, z: 1 },
          pivot: { x: 0.25, y: 0.15, z: -0.1 },
        })),
        boxPart('part-b', groupB.id, transformWith({
          position: { x: -0.5, y: 2, z: 1 },
          rotation: quatY(-0.5),
          scale: { x: -1, y: 2, z: 1 },
          pivot: { x: -0.2, y: 0.4, z: 0.1 },
        })),
      ],
    })
  }

  /** Combined world-bounds centre by the gizmo rule (local box corners). */
  function gizmoCenter(document: ProjectDocument, partIds: string[]) {
    const combined = new THREE.Box3()
    for (const partId of partIds) {
      const part = findPart(document, partId)
      const min = new THREE.Vector3()
      const max = new THREE.Vector3()
      part.mesh.vertices.forEach((vertex, vertexIndex) => {
        const point = new THREE.Vector3(
          vertex.position.x,
          vertex.position.y,
          vertex.position.z,
        )
        if (vertexIndex === 0) {
          min.copy(point)
          max.copy(point)
        } else {
          min.min(point)
          max.max(point)
        }
      })
      const world = createNodeWorldMatrix(part, document)
      for (const x of [min.x, max.x]) {
        for (const y of [min.y, max.y]) {
          for (const z of [min.z, max.z]) {
            combined.expandByPoint(
              new THREE.Vector3(x, y, z).applyMatrix4(world),
            )
          }
        }
      }
    }
    const center = combined.getCenter(new THREE.Vector3())
    return { x: center.x, y: center.y, z: center.z }
  }

  function deltaAbout(
    center: { x: number; y: number; z: number },
    translation: { x: number; y: number; z: number },
    rotation: { x: number; y: number; z: number; w: number },
    scale: { x: number; y: number; z: number },
  ): THREE.Matrix4 {
    return new THREE.Matrix4()
      .makeTranslation(
        center.x + translation.x,
        center.y + translation.y,
        center.z + translation.z,
      )
      .multiply(
        new THREE.Matrix4().makeRotationFromQuaternion(
          new THREE.Quaternion(rotation.x, rotation.y, rotation.z, rotation.w),
        ),
      )
      .multiply(new THREE.Matrix4().makeScale(scale.x, scale.y, scale.z))
      .multiply(new THREE.Matrix4().makeTranslation(-center.x, -center.y, -center.z))
  }

  function expectWorldsFollowDelta(
    before: ProjectDocument,
    after: ProjectDocument,
    partIds: string[],
    delta: THREE.Matrix4,
  ): void {
    for (const partId of partIds) {
      const expected = delta
        .clone()
        .multiply(createNodeWorldMatrix(findNode(before, partId), before))
      const actual = createNodeWorldMatrix(findNode(after, partId), after)
      expect(actual.elements).toHaveLength(16)
      actual.elements.forEach((value, elementIndex) => {
        expect(value).toBeCloseTo(expected.elements[elementIndex], 9)
      })
      expect(findPart(after, partId).pivot).toEqual(
        findPart(before, partId).pivot,
      )
      expect(findPart(after, partId).parentGroupId).toBe(
        findPart(before, partId).parentGroupId,
      )
      expect(findPart(after, partId).mesh).toBe(findPart(before, partId).mesh)
    }
  }

  function expectSharedFailure(
    result: ReturnType<ReturnType<typeof createLiveEditorApi>['execute']>,
    code: string,
    path: string,
    field: string,
  ): void {
    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({ code, path, field }),
      ],
    })
  }

  it('moves root parts by one world translation without touching selection, pivots or mesh', () => {
    const start = rootPair()
    const selection: LiveEditorSelection = {
      partIds: ['part-a'],
      groupIds: [],
      faceIds: [],
    }
    const { session, api } = sharedApi(start, { selection })
    const delta = { x: 0.5, y: -1, z: 2 }

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'transform-parts', partIds: ['part-a', 'part-b'], translation: delta },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: { partIds: ['part-a', 'part-b'], faceIds: [] },
    })
    for (const partId of ['part-a', 'part-b']) {
      const before = worldVertexPositions(start, partId)
      const after = worldVertexPositions(session.document, partId)
      after.forEach((vertex, vertexIndex) => {
        expect(vertex[0]).toBeCloseTo(before[vertexIndex][0] + delta.x, 9)
        expect(vertex[1]).toBeCloseTo(before[vertexIndex][1] + delta.y, 9)
        expect(vertex[2]).toBeCloseTo(before[vertexIndex][2] + delta.z, 9)
      })
      // Translation-only path preserves rotation and signed scale exactly.
      expect(findPart(session.document, partId).rotation).toEqual(
        findPart(start, partId).rotation,
      )
      expect(findPart(session.document, partId).scale).toEqual(
        findPart(start, partId).scale,
      )
    }
    expect(api.inspect().selection).toEqual(selection)
    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('honors distinct parents for a world translation', () => {
    const start = independentParents()
    const { session, api } = sharedApi(start)
    const delta = { x: 1, y: 0.25, z: -0.5 }

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'transform-parts', partIds: ['part-a', 'part-b'], translation: delta },
      ],
    })

    expect(result).toMatchObject({ ok: true, revision: 1 })
    for (const partId of ['part-a', 'part-b']) {
      const before = worldVertexPositions(start, partId)
      const after = worldVertexPositions(session.document, partId)
      after.forEach((vertex, vertexIndex) => {
        expect(vertex[0]).toBeCloseTo(before[vertexIndex][0] + delta.x, 9)
        expect(vertex[1]).toBeCloseTo(before[vertexIndex][1] + delta.y, 9)
        expect(vertex[2]).toBeCloseTo(before[vertexIndex][2] + delta.z, 9)
      })
      expect(findPart(session.document, partId).parentGroupId).toBe(
        findPart(start, partId).parentGroupId,
      )
    }
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('rotates and translates explicit parts about the combined centre', () => {
    const start = rootPair()
    const { session, api } = sharedApi(start)
    const center = gizmoCenter(start, ['part-a', 'part-b'])
    const rotation = quatY(Math.PI / 2)
    const translation = { x: 0.25, y: 0, z: -0.5 }
    const delta = deltaAbout(
      center,
      translation,
      rotation,
      { x: 1, y: 1, z: 1 },
    )

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-parts',
          partIds: ['part-a', 'part-b'],
          translation,
          rotation,
        },
      ],
    })

    expect(result).toMatchObject({ ok: true, revision: 1 })
    if (!result.ok) return
    expect(result.affected.partIds).toEqual(['part-a', 'part-b'])
    expectWorldsFollowDelta(start, session.document, ['part-a', 'part-b'], delta)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('resizes axis-aligned explicit parts about the combined centre', () => {
    const start = createProject({
      parts: [
        boxPart('part-a', null, transformWith({
          position: { x: 1, y: 0, z: 0 },
          scale: { x: 1.5, y: 1, z: 1 },
          pivot: { x: 0.25, y: 0.15, z: -0.1 },
        })),
        boxPart('part-b', null, transformWith({
          position: { x: -1, y: 0.5, z: 0.25 },
          scale: { x: 1, y: 2, z: 0.5 },
          pivot: { x: -0.2, y: 0.4, z: 0.1 },
        })),
      ],
    })
    const { session, api } = sharedApi(start)
    const center = gizmoCenter(start, ['part-a', 'part-b'])
    const scale = { x: 2, y: 1, z: 0.5 }
    const delta = deltaAbout(
      center,
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 0, w: 1 },
      scale,
    )

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'transform-parts', partIds: ['part-a', 'part-b'], scale },
      ],
    })

    expect(result).toMatchObject({ ok: true, revision: 1 })
    expectWorldsFollowDelta(start, session.document, ['part-a', 'part-b'], delta)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('rejects a shear-producing rotation atomically, naming the member', () => {
    const start = independentParents()
    const { session, api } = sharedApi(start)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-parts',
          partIds: ['part-a', 'part-b'],
          rotation: quatY(Math.PI / 2),
        },
      ],
    })

    expectSharedFailure(
      result,
      'transform-not-representable',
      'commands[0].partIds[1]',
      'partIds',
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rejects a singular shared scale atomically', () => {
    const start = rootPair()
    const { session, api } = sharedApi(start)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-parts',
          partIds: ['part-a', 'part-b'],
          scale: { x: 1e308, y: 1e308, z: 1e308 },
        },
      ],
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'transform-not-representable',
          field: 'partIds',
        }),
      ],
    })
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects unknown, group, locked and hidden members at their index', () => {
    const start = independentParents()

    const unknown = sharedApi(start)
    expectSharedFailure(
      unknown.api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'transform-parts',
            partIds: ['part-a', 'part-gone'],
            translation: { x: 1, y: 0, z: 0 },
          },
        ],
      }),
      'unknown-part',
      'commands[0].partIds[1]',
      'partIds',
    )
    expect(unknown.session.document).toBe(start)

    const groupKind = sharedApi(start)
    const groupResult = groupKind.api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-parts',
          partIds: ['part-a', 'group-a'],
          translation: { x: 1, y: 0, z: 0 },
        },
      ],
    })
    expectSharedFailure(
      groupResult,
      'unknown-part',
      'commands[0].partIds[1]',
      'partIds',
    )
    if (!groupResult.ok) {
      expect(groupResult.issues[0].message).toContain('group')
    }

    const locked = sharedApi(start, {
      viewState: createPartViewState({ lockedPartIds: ['part-b'] }),
    })
    expectSharedFailure(
      locked.api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'transform-parts',
            partIds: ['part-a', 'part-b'],
            scale: { x: 2, y: 2, z: 2 },
          },
        ],
      }),
      'part-locked',
      'commands[0].partIds[1]',
      'partIds',
    )
    expect(locked.session.document).toBe(start)

    const hidden = sharedApi(start, {
      viewState: createPartViewState({ hiddenPartIds: ['part-a'] }),
    })
    expectSharedFailure(
      hidden.api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'transform-parts',
            partIds: ['part-a', 'part-b'],
            translation: { x: 1, y: 0, z: 0 },
          },
        ],
      }),
      'part-hidden',
      'commands[0].partIds[0]',
      'partIds',
    )
    expect(hidden.session.document).toBe(start)
  })

  it('treats an identity shared delta as a no-op and keeps keyed clips intact', () => {
    const clip = makeClip('clip-drive', [['part-a', [0, 12]]])
    const base = rootPair()
    const start = { ...base, clips: [clip] }
    const { session, api } = sharedApi(start)

    const noop = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-parts',
          partIds: ['part-a', 'part-b'],
          translation: { x: 0, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 3 },
          scale: { x: 1, y: 1, z: 1 },
        },
      ],
    })
    expect(noop).toEqual({
      ok: true,
      revision: 0,
      label: null,
      affected: { partIds: [], faceIds: [] },
    })
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)

    // Rest-transform rules allow keyed parts: the clip and track survive.
    const moved = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-parts',
          partIds: ['part-a', 'part-b'],
          translation: { x: 2, y: 0, z: 0 },
        },
      ],
    })
    expect(moved).toMatchObject({ ok: true, revision: 1 })
    expect(session.document.clips).toBe(start.clips)
    expect(session.document.clips[0].tracks[0].keys).toHaveLength(2)
    expect(findPart(session.document, 'part-a').pivot).toEqual(
      findPart(start, 'part-a').pivot,
    )
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  function paintedSiblings(): ProjectDocument {
    const parent = createGroup({
      id: 'group-parent',
      name: 'Parent',
      transform: transformWith({
        position: { x: 2, y: -1, z: 0.5 },
        rotation: quatY(0.3),
        pivot: { x: 0.5, y: 0.25, z: 0 },
      }),
    })
    const document = createProject({
      groups: [parent],
      parts: [
        boxPart('part-a', parent.id, transformWith({
          position: { x: -1, y: 0.5, z: 0 },
          pivot: { x: 0.1, y: 0, z: 0 },
        })),
        boxPart('part-b', parent.id, transformWith({
          position: { x: 2, y: 1, z: -1 },
          rotation: quatY(-0.4),
          scale: { x: 1, y: 2, z: 1 },
          pivot: { x: 0, y: 0.2, z: 0 },
        })),
      ],
    })
    const paintA = allocateUv(
      document,
      'part-a',
      findPart(document, 'part-a').mesh.faces.map((face) => face.id),
    ).document
    return allocateUv(
      paintA,
      'part-b',
      findPart(paintA, 'part-b').mesh.faces.map((face) => face.id),
    ).document
  }

  it('groups painted siblings world-preserved with identity group in one undo', () => {
    const start = paintedSiblings()
    const { session, api } = sharedApi(start)
    const faceIdsBefore = findPart(start, 'part-a').mesh.faces.map((f) => f.id)
    const textureIdsBefore = start.textures.map((texture) => texture.id)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'group-parts',
          partIds: ['part-a', 'part-b'],
          groupId: 'group-pair',
          name: 'Pair',
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: {
        partIds: ['part-a', 'part-b'],
        faceIds: [],
        groupIds: ['group-pair', 'group-parent'],
      },
    })
    const pair = session.document.groups.find((group) => group.id === 'group-pair')!
    expect(pair.parentGroupId).toBe('group-parent')
    expect(pair.rotation).toEqual({ x: 0, y: 0, z: 0, w: 1 })
    expect(pair.scale).toEqual({ x: 1, y: 1, z: 1 })
    expect(pair.pivot).toEqual(pair.position)
    for (const partId of ['part-a', 'part-b']) {
      expect(findPart(session.document, partId).parentGroupId).toBe('group-pair')
      expectWorldVerticesClose(start, session.document, partId)
      expect(
        findPart(session.document, partId).mesh.faces.map((face) => face.id),
      ).toEqual(
        partId === 'part-a'
          ? faceIdsBefore
          : findPart(start, partId).mesh.faces.map((face) => face.id),
      )
      expect(findPart(session.document, partId).pivot).toEqual(
        findPart(start, partId).pivot,
      )
      expect(findPart(session.document, partId).position).toEqual(
        findPart(start, partId).position,
      )
    }
    expect(session.document.textures.map((texture) => texture.id)).toEqual(
      textureIdsBefore,
    )
    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('groups root siblings without reporting a parent group', () => {
    const start = rootPair()
    const { session, api } = sharedApi(start)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'group-parts',
          partIds: ['part-a', 'part-b'],
          groupId: 'group-root-pair',
          name: 'Root pair',
        },
      ],
    })

    expect(result).toMatchObject({
      ok: true,
      revision: 1,
      affected: { partIds: ['part-a', 'part-b'], groupIds: ['group-root-pair'] },
    })
    expect(
      session.document.groups.find((group) => group.id === 'group-root-pair')!
        .parentGroupId,
    ).toBeNull()
    expectWorldVerticesClose(start, session.document, 'part-a')
    expectWorldVerticesClose(start, session.document, 'part-b')
  })

  it('rejects non-siblings, duplicate group ids, unknown and locked members atomically', () => {
    const start = paintedSiblings()
    const other = boxPart('part-out', null, createIdentityTransform())
    const withOutsider: ProjectDocument = {
      ...start,
      parts: [...start.parts, other],
    }

    const nonSiblings = sharedApi(withOutsider)
    expectSharedFailure(
      nonSiblings.api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'group-parts',
            partIds: ['part-a', 'part-out'],
            groupId: 'group-pair',
            name: 'Pair',
          },
        ],
      }),
      'not-siblings',
      'commands[0].partIds[1]',
      'partIds',
    )
    expect(nonSiblings.session.document).toBe(withOutsider)

    const duplicate = sharedApi(start)
    expectSharedFailure(
      duplicate.api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'group-parts',
            partIds: ['part-a', 'part-b'],
            groupId: 'part-a',
            name: 'Pair',
          },
        ],
      }),
      'duplicate-id',
      'commands[0].groupId',
      'groupId',
    )
    expect(duplicate.session.document).toBe(start)

    const unknown = sharedApi(start)
    expectSharedFailure(
      unknown.api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'group-parts',
            partIds: ['part-a', 'part-gone'],
            groupId: 'group-pair',
            name: 'Pair',
          },
        ],
      }),
      'unknown-part',
      'commands[0].partIds[1]',
      'partIds',
    )

    const locked = sharedApi(start, {
      viewState: createPartViewState({ lockedPartIds: ['part-b'] }),
    })
    expectSharedFailure(
      locked.api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'group-parts',
            partIds: ['part-a', 'part-b'],
            groupId: 'group-pair',
            name: 'Pair',
          },
        ],
      }),
      'part-locked',
      'commands[0].partIds[1]',
      'partIds',
    )
    expect(locked.session.document).toBe(start)
  })

  it('preserves clips and pivots when grouping keyed siblings, then moves the new group in one batch', () => {
    const clip = makeClip('clip-pair', [['part-a', [0, 24]]])
    const base = paintedSiblings()
    const start: ProjectDocument = { ...base, clips: [clip] }
    const { session, api } = sharedApi(start)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'group-parts',
          partIds: ['part-a', 'part-b'],
          groupId: 'group-pair',
          name: 'Pair',
        },
        {
          type: 'transform-group',
          groupId: 'group-pair',
          position: { x: 3, y: 0.5, z: 0 },
        },
      ],
    })

    expect(result).toMatchObject({ ok: true, revision: 1 })
    if (!result.ok) return
    expect(result.affected.groupIds).toContain('group-pair')
    expect(session.document.clips).toBe(start.clips)
    expect(session.document.clips[0].tracks[0].nodeId).toBe('part-a')
    for (const partId of ['part-a', 'part-b']) {
      expect(findPart(session.document, partId).parentGroupId).toBe('group-pair')
      expect(findPart(session.document, partId).pivot).toEqual(
        findPart(start, partId).pivot,
      )
      expect(findPart(session.document, partId).position).toEqual(
        findPart(start, partId).position,
      )
      expect(findPart(session.document, partId).rotation).toEqual(
        findPart(start, partId).rotation,
      )
    }
    // One undo for the whole mixed batch.
    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('moves then groups in one candidate batch as one undo step', () => {
    const start = paintedSiblings()
    const { session, api } = sharedApi(start)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-parts',
          partIds: ['part-a', 'part-b'],
          translation: { x: 0, y: 2, z: 0 },
        },
        {
          type: 'group-parts',
          partIds: ['part-a', 'part-b'],
          groupId: 'group-pair',
          name: 'Pair',
        },
      ],
    })

    expect(result).toMatchObject({ ok: true, revision: 1 })
    for (const partId of ['part-a', 'part-b']) {
      const before = worldVertexPositions(start, partId)
      const after = worldVertexPositions(session.document, partId)
      after.forEach((vertex, vertexIndex) => {
        expect(vertex[1]).toBeCloseTo(before[vertexIndex][1] + 2, 9)
      })
    }
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })
})

describe('live editor api shared-rig inspection and clip eligibility', () => {
  /** Two-control rig document; ids vary so variants keep independent ids. */
  function rigProject(prefix: string): ProjectDocument {
    const body = createGroup({
      id: `${prefix}-body`,
      name: 'Body',
      transform: {
        ...createIdentityTransform(),
        position: { x: 1, y: 0, z: 0 },
      },
    })
    const arm = createGroup({
      id: `${prefix}-arm`,
      name: 'Arm',
      parentGroupId: body.id,
      transform: {
        ...createIdentityTransform(),
        position: { x: 0, y: 1, z: 0 },
        pivot: { x: 0.1, y: 0, z: 0 },
      },
    })
    const part = createPrimitivePart({
      id: `${prefix}-weight`,
      name: `${prefix} Weight`,
      kind: 'box',
      parentGroupId: arm.id,
      transform: {
        ...createIdentityTransform(),
        position: { x: 0.5, y: 0, z: 0 },
      },
    })
    return createProject({ groups: [body, arm], parts: [part] })
  }

  function capturedRigProject(prefix = 'g'): ProjectDocument {
    return captureSharedRig(rigProject(prefix), `${prefix}-body`, 'car')
  }

  function sharedRigPage(
    api: ReturnType<typeof createLiveEditorApi>,
    cursor?: { revision: number; offset: number },
  ): SharedRigInspectionResult {
    return detail<SharedRigInspectionResult>(
      api.inspectDetails(
        cursor === undefined
          ? { kind: 'shared-rig' }
          : { kind: 'shared-rig', cursor },
      ),
    )
  }

  it('reports an undeclared rig and rejects its cursors', () => {
    const api = createLiveEditorApi({
      session: new EditorSession(createProject({})),
    })

    expect(sharedRigPage(api)).toEqual({
      kind: 'shared-rig',
      revision: 0,
      rig: null,
      items: [],
      nextCursor: null,
    })
    expectInspectionError(
      () =>
        api.inspectDetails({
          kind: 'shared-rig',
          cursor: { revision: 9, offset: 1 },
        }),
      'stale-revision',
    )
    expectInspectionError(
      () =>
        api.inspectDetails({
          kind: 'shared-rig',
          cursor: { revision: 0, offset: 1 },
        }),
      'invalid-arguments',
    )
  })

  it('reports a compatible rig with canonical carrier paths and recorded rest', () => {
    const document = capturedRigProject()
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    const page = sharedRigPage(api)
    const exporterPaths = sharedRigControlPaths(document.sharedRig!)

    expect(page).toMatchObject({
      kind: 'shared-rig',
      revision: 0,
      rig: {
        rootGroupId: 'g-body',
        exportNamespace: 'car',
        controlCount: 2,
        status: 'compatible',
      },
      nextCursor: null,
    })
    expect(page.items.map((item) => item.path)).toEqual([
      'car_Rig/body_Pivot',
      'car_Rig/body_Pivot/body_Contents/arm_Pivot',
    ])
    expect(page.items.map((item) => item.path)).toEqual(
      exporterPaths.map((entry) => entry.path),
    )
    expect(page.items[0]).toEqual({
      groupId: 'g-body',
      parentGroupId: null,
      bindingName: 'body',
      path: 'car_Rig/body_Pivot',
      rest: {
        position: { x: 1, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
      diagnostics: [],
    })
    expect(page.items[1]).toMatchObject({
      groupId: 'g-arm',
      parentGroupId: 'g-body',
      bindingName: 'arm',
      rest: {
        position: { x: 0, y: 1, z: 0 },
        pivot: { x: 0.1, y: 0, z: 0 },
      },
      diagnostics: [],
    })

    page.items[1].rest.position.x = 99
    expect(document.sharedRig?.controls[1].rest.position.x).toBe(0)
  })

  it('names the same carrier paths on a second mesh variant with different ids', () => {
    const first = capturedRigProject('a')
    const second = capturedRigProject('b')
    const firstPage = sharedRigPage(
      createLiveEditorApi({ session: new EditorSession(first) }),
    )
    const secondPage = sharedRigPage(
      createLiveEditorApi({ session: new EditorSession(second) }),
    )

    expect(secondPage.items.map((item) => item.path)).toEqual(
      firstPage.items.map((item) => item.path),
    )
    expect(secondPage.items.map((item) => item.bindingName)).toEqual(
      firstPage.items.map((item) => item.bindingName),
    )
    expect(secondPage.items.map((item) => item.rest)).toEqual(
      firstPage.items.map((item) => item.rest),
    )
    expect(secondPage.items.map((item) => item.groupId)).toEqual([
      'b-body',
      'b-arm',
    ])
    expect(secondPage.rig).toEqual({
      rootGroupId: 'b-body',
      exportNamespace: 'car',
      controlCount: 2,
      status: 'compatible',
    })
  })

  it('reports a moved control as a changed rest field', () => {
    const session = new EditorSession(capturedRigProject())
    const api = createLiveEditorApi({ session })
    session.apply((document) => ({
      ...document,
      groups: document.groups.map((group) =>
        group.id === 'g-arm'
          ? { ...group, position: { x: 0, y: 2, z: 0 } }
          : group,
      ),
    }))

    const page = sharedRigPage(api)
    expect(page.rig?.status).toBe('changed')
    expect(page.items[0].diagnostics).toEqual([])
    expect(page.items[1].diagnostics).toEqual([
      {
        kind: 'changed-rest',
        bindingName: 'arm',
        groupId: 'g-arm',
        field: 'position',
        expected: { x: 0, y: 1, z: 0 },
        actual: { x: 0, y: 2, z: 0 },
        message: 'Control "arm" rest position changed',
      },
    ])
  })

  it('reports a missing control and a changed parent', () => {
    const missingSession = new EditorSession(capturedRigProject())
    const missingApi = createLiveEditorApi({ session: missingSession })
    missingSession.apply((document) => ({
      ...document,
      groups: document.groups.filter((group) => group.id !== 'g-arm'),
      parts: document.parts.map((part) =>
        part.id === 'g-weight' ? { ...part, parentGroupId: 'g-body' } : part,
      ),
    }))
    const missing = sharedRigPage(missingApi)
    expect(missing.rig?.status).toBe('changed')
    expect(missing.items[1].diagnostics).toEqual([
      {
        kind: 'missing-control',
        bindingName: 'arm',
        groupId: 'g-arm',
        message: 'Control "arm" is missing from the project',
      },
    ])

    const reparentedSession = new EditorSession(capturedRigProject())
    const reparentedApi = createLiveEditorApi({
      session: reparentedSession,
    })
    reparentedSession.apply((document) => ({
      ...document,
      groups: document.groups.map((group) =>
        group.id === 'g-arm' ? { ...group, parentGroupId: null } : group,
      ),
    }))
    const reparented = sharedRigPage(reparentedApi)
    expect(reparented.rig?.status).toBe('changed')
    expect(reparented.items[1].diagnostics).toEqual([
      {
        kind: 'changed-parent',
        bindingName: 'arm',
        groupId: 'g-arm',
        expected: 'g-body',
        actual: null,
        message: 'Control "arm" was reparented',
      },
    ])
  })

  it('pages 65 controls at 64 rows and rejects out-of-range and stale cursors', () => {
    const groups = [
      createGroup({
        id: 'root',
        name: 'Root',
        transform: createIdentityTransform(),
      }),
      ...Array.from({ length: 64 }, (_, index) =>
        createGroup({
          id: `child-${index}`,
          name: `Child ${index}`,
          parentGroupId: 'root',
          transform: createIdentityTransform(),
        }),
      ),
    ]
    const document = captureSharedRig(
      createProject({ groups }),
      'root',
      'rig',
    )
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    const first = sharedRigPage(api)
    expect(first.rig).toEqual({
      rootGroupId: 'root',
      exportNamespace: 'rig',
      controlCount: 65,
      status: 'compatible',
    })
    expect(first.items).toHaveLength(MAX_INSPECTION_PAGE_ROWS)
    expect(first.items[0].bindingName).toBe('root')
    expect(first.nextCursor).toEqual({
      revision: 0,
      offset: MAX_INSPECTION_PAGE_ROWS,
    })

    const second = sharedRigPage(api, first.nextCursor!)
    expect(second.items).toHaveLength(1)
    expect(second.items[0]).toMatchObject({
      bindingName: 'child_63',
      path: 'rig_Rig/root_Pivot/root_Contents/child_63_Pivot',
    })
    expect(second.nextCursor).toBeNull()

    expectInspectionError(
      () =>
        api.inspectDetails({
          kind: 'shared-rig',
          cursor: { revision: 0, offset: 65 },
        }),
      'invalid-arguments',
    )

    session.apply((doc) => ({ ...doc, name: 'Renamed' }))
    expectInspectionError(
      () => api.inspectDetails({ kind: 'shared-rig', cursor: first.nextCursor! }),
      'stale-revision',
    )
    expect(session.undo()).toBe(true)
    expectInspectionError(
      () => api.inspectDetails({ kind: 'shared-rig', cursor: first.nextCursor! }),
      'stale-revision',
    )

    const exact = createLiveEditorApi({
      session: new EditorSession({
        ...document,
        sharedRig: {
          ...document.sharedRig!,
          controls: document.sharedRig!.controls.slice(0, 64),
        },
      }),
    })
    const exactPage = sharedRigPage(exact)
    expect(exactPage.items).toHaveLength(MAX_INSPECTION_PAGE_ROWS)
    expect(exactPage.nextCursor).toBeNull()
  })

  function eligibilityDocument(
    clips: AnimationClip[],
    captured: boolean,
  ): ProjectDocument {
    const base = captured ? capturedRigProject() : rigProject('g')
    return { ...base, clips }
  }

  function eligibilityRows(
    api: ReturnType<typeof createLiveEditorApi>,
  ): ClipsInspectionResult {
    return detail<ClipsInspectionResult>(
      api.inspectDetails({ kind: 'clips', includeLibraryEligibility: true }),
    )
  }

  it('keeps the legacy clip row shape when eligibility is not requested', () => {
    const document = eligibilityDocument(
      [makeClip('clip-drive', [['g-arm', [0]]])],
      true,
    )
    const api = createLiveEditorApi({ session: new EditorSession(document) })

    for (const query of [
      { kind: 'clips' as const },
      { kind: 'clips' as const, includeLibraryEligibility: false },
    ]) {
      const page = detail<ClipsInspectionResult>(api.inspectDetails(query))
      expect(page.items).toEqual([
        {
          clipId: 'clip-drive',
          name: 'Clip clip-drive',
          endFrame: 1000,
          loop: false,
          trackCount: 1,
          loopClosed: null,
          loopMismatches: [],
        },
      ])
      expect('libraryEligibility' in page.items[0]).toBe(false)
    }
  })

  it('agrees with the library exporter on every eligibility reason', () => {
    const clips = [
      makeClip('clip-empty'),
      makeClip('clip-drive', [['g-arm', [0]]]),
      makeClip('clip-part', [['g-weight', [0]]]),
      makeClip('clip-mixed', [
        ['g-arm', [0]],
        ['g-weight', [0]],
      ]),
    ]
    const document = eligibilityDocument(clips, true)
    const api = createLiveEditorApi({ session: new EditorSession(document) })

    const rows = eligibilityRows(api).items
    expect(rows.map((row) => row.libraryEligibility)).toEqual([
      { eligible: false, reason: 'empty-clip' },
      { eligible: true },
      { eligible: false, reason: 'unregistered-target', nodeId: 'g-weight' },
      { eligible: false, reason: 'unregistered-target', nodeId: 'g-weight' },
    ])

    for (const clip of clips) {
      const expected = evaluateSharedRigClipEligibility(document, clip)
      const row = rows.find((candidate) => candidate.clipId === clip.id)!
      if (expected.eligible) {
        expect(row.libraryEligibility).toEqual({ eligible: true })
        expect(
          validateAnimationLibraryClipSelection(document, [clip.id]).map(
            (selected) => selected.id,
          ),
        ).toEqual([clip.id])
      } else {
        expect(row.libraryEligibility).toEqual({
          eligible: false,
          reason: expected.reason,
          ...(expected.nodeId !== undefined ? { nodeId: expected.nodeId } : {}),
        })
        expect(() =>
          validateAnimationLibraryClipSelection(document, [clip.id]),
        ).toThrow()
      }
    }
    expect('nodeId' in rows[0].libraryEligibility!).toBe(false)
    expect('reason' in rows[1].libraryEligibility!).toBe(false)
  })

  it('applies empty-clip before shared-rig-required without a rig', () => {
    const document = eligibilityDocument(
      [
        makeClip('clip-empty'),
        makeClip('clip-drive', [['g-arm', [0]]]),
      ],
      false,
    )
    const api = createLiveEditorApi({ session: new EditorSession(document) })

    expect(eligibilityRows(api).items.map((row) => row.libraryEligibility)).toEqual([
      { eligible: false, reason: 'empty-clip' },
      { eligible: false, reason: 'shared-rig-required' },
    ])
    for (const clip of document.clips) {
      expect(evaluateSharedRigClipEligibility(document, clip).eligible).toBe(
        false,
      )
      expect(() =>
        validateAnimationLibraryClipSelection(document, [clip.id]),
      ).toThrow()
    }
  })

  it('reports shared-rig-changed ahead of unregistered targets', () => {
    const document = eligibilityDocument(
      [makeClip('clip-part', [['g-weight', [0]]])],
      true,
    )
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })
    session.apply((doc) => ({
      ...doc,
      groups: doc.groups.map((group) =>
        group.id === 'g-arm'
          ? { ...group, position: { x: 9, y: 1, z: 0 } }
          : group,
      ),
    }))

    const changed = session.document
    expect(eligibilityRows(api).items[0].libraryEligibility).toEqual({
      eligible: false,
      reason: 'shared-rig-changed',
    })
    expect(
      evaluateSharedRigClipEligibility(changed, changed.clips[0]).reason,
    ).toBe('shared-rig-changed')
    expect(() =>
      validateAnimationLibraryClipSelection(changed, ['clip-part']),
    ).toThrow(/shared rig/)
  })

  it('carries eligibility across clip pages when opted in', () => {
    const clips = Array.from({ length: 65 }, (_, index) =>
      makeClip(`clip-${index}`),
    )
    const document = eligibilityDocument(clips, true)
    const api = createLiveEditorApi({ session: new EditorSession(document) })

    const first = eligibilityRows(api)
    expect(first.items).toHaveLength(MAX_INSPECTION_PAGE_ROWS)
    expect(first.items[0].libraryEligibility).toEqual({
      eligible: false,
      reason: 'empty-clip',
    })
    const second = detail<ClipsInspectionResult>(
      api.inspectDetails({
        kind: 'clips',
        includeLibraryEligibility: true,
        cursor: first.nextCursor!,
      }),
    )
    expect(second.items.map((row) => row.clipId)).toEqual(['clip-64'])
    expect(second.items[0].libraryEligibility).toEqual({
      eligible: false,
      reason: 'empty-clip',
    })
    expect(second.nextCursor).toBeNull()
  })

  it('rejects malformed shared-rig and eligibility queries before reading data', () => {
    const api = createLiveEditorApi({
      session: new EditorSession(capturedRigProject()),
    })
    for (const query of [
      { kind: 'shared-rig', cursor: { revision: 0, offset: 0 } },
      { kind: 'shared-rig', clipId: 'clip-a' },
      { kind: 'clips', includeLibraryEligibility: 'yes' },
    ]) {
      expectInspectionError(
        () => api.inspectDetails(query),
        'invalid-arguments',
      )
    }
  })
})

describe('live editor api fill-face clipping', () => {
  it('paints only texel centres inside both the UV polygon and the slot', () => {
    const { document, slot, textureId } = clippingDocument()
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })
    const originalTexture = findTexture(document, textureId)
    const originalPixels = Uint8Array.from(originalTexture.pixels)
    const unrelated = findTexture(document, 'unrelated')

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'fill-face',
          faceId: 'face-a',
          color: FILL,
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: [], faceIds: ['face-a'] },
      label: null,
    })

    const location = paintSlotLocation(slot)
    const expected = Uint8Array.from(originalPixels)
    // Polygon x 96..144, y 0..20; slot x 96..128, y 0..32. Only the top 20
    // rows of the slot are covered, and the polygon's spill into the next slot
    // is clipped away.
    for (let y = 0; y < 20; y += 1) {
      for (let x = location.x; x < location.x + PAINT_SLOT_SIZE; x += 1) {
        setTexel(expected, PAINT_PAGE_WIDTH, x, y, FILL)
      }
    }

    const afterTexture = findTexture(session.document, textureId)
    expect(afterTexture.pixels).not.toBe(originalTexture.pixels)
    expect(Array.from(afterTexture.pixels)).toEqual(Array.from(expected))

    // The face keeps its base colour; only its mapped texture record changed.
    const face = findPart(session.document, 'part-a').mesh.faces[0]
    expect(face.baseColor).toEqual([1, 2, 3, 255])
    expect(session.document.parts).toBe(document.parts)
    expect(findTexture(session.document, 'unrelated')).toBe(unrelated)
  })
})

describe('live editor api faceRef (N02)', () => {
  const FRONT_FILL: Rgba = [200, 30, 30, 255]

  function emptyStart(): ProjectDocument {
    return createProject({ id: 'project-faceref', name: 'FaceRef' })
  }

  it('creates a named box and fills its front in one batch via faceRef', () => {
    const start = emptyStart()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      label: 'Paint the hull front',
      commands: [
        {
          type: 'add-part',
          partId: 'hull-main',
          primitive: 'box',
          position: { x: 0, y: 0.5, z: 0 },
          name: 'Hull',
        },
        {
          type: 'make-face-paintable',
          faceRef: { partId: 'hull-main', name: 'front' },
        },
        {
          type: 'fill-face',
          faceRef: { partId: 'hull-main', name: 'front' },
          color: FRONT_FILL,
        },
      ],
    })

    expect(result).toMatchObject({
      ok: true,
      revision: 1,
      affected: { partIds: ['hull-main'], faceIds: ['hull-main-face-front'] },
    })
    const hull = findPart(session.document, 'hull-main')
    const front = hull.mesh.faces.find((face) => face.id === 'hull-main-face-front')!
    const back = hull.mesh.faces.find((face) => face.id === 'hull-main-face-back')!
    expect(front.textureId).not.toBeNull()
    expect(front.uvs).not.toBeNull()
    expect(back.textureId).toBeNull()
    let filledTexels = 0
    for (const texture of session.document.textures) {
      for (let i = 0; i < texture.pixels.length; i += 4) {
        if (
          texture.pixels[i] === FRONT_FILL[0]
          && texture.pixels[i + 1] === FRONT_FILL[1]
          && texture.pixels[i + 2] === FRONT_FILL[2]
          && texture.pixels[i + 3] === FRONT_FILL[3]
        ) {
          filledTexels += 1
        }
      }
    }
    expect(filledTexels).toBeGreaterThan(0)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects a missing side name without mutation', () => {
    for (const [primitive, name] of [
      ['box', 'side-0'],
      ['sphere', 'front'],
    ] as const) {
      const start = emptyStart()
      const session = new EditorSession(start)
      const api = createLiveEditorApi({ session })
      const result = api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'add-part',
            partId: 'hull-main',
            primitive,
            position: { x: 0, y: 0.5, z: 0 },
          },
          {
            type: 'make-face-paintable',
            faceRef: { partId: 'hull-main', name },
          },
        ],
      })
      expect(result.ok ? [] : result.issues).toContainEqual(
        expect.objectContaining({
          code: 'unknown-face',
          path: 'commands[1].faceRef.name',
          commandIndex: 1,
          field: 'faceRef.name',
        }),
      )
      expect(session.document).toBe(start)
      expect(session.revision).toBe(0)
      expect(session.canUndo).toBe(false)
    }
  })

  it('rejects supplying both faceId and faceRef, neither form, and malformed faceRefs without mutation', () => {
    const start = emptyStart()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const cases: Array<{ commands: unknown[]; code: string; path: string }> = [
      {
        commands: [{
          type: 'fill-face',
          faceId: 'hull-main-face-front',
          faceRef: { partId: 'hull-main', name: 'front' },
          color: FRONT_FILL,
        }],
        code: 'invalid-face-reference',
        path: 'commands[0].faceRef',
      },
      {
        commands: [{
          type: 'make-face-paintable',
          faceId: 'hull-main-face-front',
          faceRef: { partId: 'hull-main', name: 'front' },
        }],
        code: 'invalid-face-reference',
        path: 'commands[0].faceRef',
      },
      {
        commands: [{ type: 'fill-face', color: FRONT_FILL }],
        code: 'missing-field',
        path: 'commands[0].faceId',
      },
      {
        commands: [{
          type: 'make-face-paintable',
          faceRef: { partId: 'hull-main' },
        }],
        code: 'missing-field',
        path: 'commands[0].faceRef.name',
      },
      {
        commands: [{
          type: 'make-face-paintable',
          faceRef: { partId: 'hull-main', name: 'front', index: 0 },
        }],
        code: 'unknown-field',
        path: 'commands[0].faceRef.index',
      },
      {
        commands: [{
          type: 'make-face-paintable',
          faceRef: { partId: ' ', name: 'front' },
        }],
        code: 'invalid-id',
        path: 'commands[0].faceRef.partId',
      },
    ]
    for (const { commands, code, path } of cases) {
      const result = api.execute({ dslVersion: 1, baseRevision: 0, commands })
      expect(result).toMatchObject({ ok: false, code: 'invalid-batch', revision: 0 })
      expect(result.ok ? [] : result.issues).toContainEqual(
        expect.objectContaining({ code, path }),
      )
      expect(session.document).toBe(start)
      expect(session.revision).toBe(0)
      expect(session.canUndo).toBe(false)
    }
  })

  it('rejects unknown or wrong-kind faceRef parts atomically', () => {
    const start = createProject({
      id: 'project-faceref-groups',
      name: 'FaceRef groups',
      groups: [createGroup({ id: 'group-main', name: 'Main' })],
    })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    for (const partId of ['part-missing', 'group-main']) {
      const result = api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'make-face-paintable',
            faceRef: { partId, name: 'front' },
          },
        ],
      })
      const issues = result.ok ? [] : result.issues
      expect(issues).toContainEqual(
        expect.objectContaining({
          code: 'unknown-part',
          path: 'commands[0].faceRef.partId',
          commandIndex: 0,
          field: 'faceRef.partId',
        }),
      )
      expect(session.document).toBe(start)
      expect(session.revision).toBe(0)
      expect(session.canUndo).toBe(false)
    }
    expect(
      (api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [{
          type: 'make-face-paintable',
          faceRef: { partId: 'group-main', name: 'front' },
        }],
      }) as { issues?: Array<{ message: string }> }).issues?.[0].message,
    ).toContain('group')
  })
})

describe('live editor api faceRef draw + inspect (N03)', () => {
  const STRIPE: Rgba = [220, 120, 20, 255]

  function recipeBatch() {
    return [
      {
        type: 'add-part',
        partId: 'drum-main',
        primitive: 'cylinder',
        position: { x: 0, y: 0.5, z: 0 },
        name: 'Drum',
      },
      {
        type: 'make-face-paintable',
        faceRef: { partId: 'drum-main', name: 'side-0' },
      },
      {
        type: 'draw-face-shape',
        faceRef: { partId: 'drum-main', name: 'side-0' },
        kind: 'filled-rectangle',
        space: 'face',
        start: { x: 0, y: 0 },
        end: { x: 1, y: 0.25 },
        color: STRIPE,
      },
    ]
  }

  function paintedCylinder() {
    const start = createProject({ id: 'project-faceref-draw', name: 'FaceRef draw' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const result = api.execute({ dslVersion: 1, baseRevision: 0, commands: recipeBatch() })
    expect(result).toMatchObject({ ok: true, revision: 1 })
    return { start, session, api }
  }

  it('recipe: one batch creates a cylinder, allocates side-0 and paints a stripe without generated ids', () => {
    const { session, api } = paintedCylinder()

    const drum = findPart(session.document, 'drum-main')
    const side = drum.mesh.faces.find((face) => face.id === 'drum-main-face-side-0')!
    expect(side.textureId).not.toBeNull()
    expect(side.uvs).not.toBeNull()
    let stripeTexels = 0
    for (const texture of session.document.textures) {
      for (let i = 0; i < texture.pixels.length; i += 4) {
        if (
          texture.pixels[i] === STRIPE[0]
          && texture.pixels[i + 1] === STRIPE[1]
          && texture.pixels[i + 2] === STRIPE[2]
          && texture.pixels[i + 3] === STRIPE[3]
        ) {
          stripeTexels += 1
        }
      }
    }
    expect(stripeTexels).toBeGreaterThan(0)

    // Inspect it back by faceRef and by the resolved stored faceId.
    const byRef = api.inspectDetails({
      kind: 'face-paint',
      faceRef: { partId: 'drum-main', name: 'side-0' },
    }) as { kind: string; faceId: string; partId: string; texture: unknown; paintBounds: unknown }
    expect(byRef).toMatchObject({
      kind: 'face-paint',
      faceId: 'drum-main-face-side-0',
      partId: 'drum-main',
    })
    expect(byRef.texture).not.toBeNull()
    expect(byRef.paintBounds).not.toBeNull()
    const byId = api.inspectDetails({ kind: 'face-paint', faceId: 'drum-main-face-side-0' })
    expect(byId).toEqual(byRef)
  })

  it('rejects an absent side after a topology change, atomically', () => {
    const { session, api } = paintedCylinder()
    const before = session.document

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [
        { type: 'delete-part', partId: 'drum-main' },
        {
          type: 'add-part',
          partId: 'drum-main',
          primitive: 'box',
          position: { x: 0, y: 0.5, z: 0 },
        },
        {
          type: 'draw-face-shape',
          faceRef: { partId: 'drum-main', name: 'side-0' },
          kind: 'filled-rectangle',
          space: 'face',
          start: { x: 0, y: 0 },
          end: { x: 1, y: 0.25 },
          color: STRIPE,
        },
      ],
    })

    expect(result.ok ? [] : result.issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-face',
        path: 'commands[2].faceRef.name',
        commandIndex: 2,
        field: 'faceRef.name',
      }),
    )
    expect(session.document).toBe(before)
    expect(session.revision).toBe(1)
    // The rebuilt-box batch rolled back: the painted cylinder still reads back.
    const stillThere = api.inspectDetails({
      kind: 'face-paint',
      faceRef: { partId: 'drum-main', name: 'side-0' },
    }) as { faceId: string }
    expect(stillThere.faceId).toBe('drum-main-face-side-0')
  })

  it('rejects both-forms draw and invalid face-paint lookups without mutation', () => {
    const { session, api } = paintedCylinder()
    const before = session.document

    const both = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [{
        type: 'draw-face-shape',
        faceId: 'drum-main-face-side-0',
        faceRef: { partId: 'drum-main', name: 'side-0' },
        kind: 'line',
        space: 'face',
        start: { x: 0, y: 0 },
        end: { x: 1, y: 1 },
        color: STRIPE,
      }],
    })
    expect(both.ok ? [] : both.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-face-reference',
        path: 'commands[0].faceRef',
      }),
    )
    expect(session.document).toBe(before)
    expect(session.revision).toBe(1)

    const inspectionError = (query: unknown): string => {
      try {
        api.inspectDetails(query)
      } catch (error) {
        expect(error).toBeInstanceOf(InspectionError)
        return (error as InspectionError).code
      }
      throw new Error('expected inspection to fail')
    }
    expect(inspectionError({
      kind: 'face-paint',
      faceId: 'drum-main-face-side-0',
      faceRef: { partId: 'drum-main', name: 'side-0' },
    })).toBe('invalid-arguments')
    expect(inspectionError({ kind: 'face-paint' })).toBe('invalid-arguments')
    expect(inspectionError({
      kind: 'face-paint',
      faceRef: { partId: 'part-missing', name: 'side-0' },
    })).toBe('unknown-part')
    expect(inspectionError({
      kind: 'face-paint',
      faceRef: { partId: 'drum-main', name: 'side-99' },
    })).toBe('unknown-face')
    expect(session.document).toBe(before)
    expect(session.revision).toBe(1)
  })
})

describe('live editor api set-world-transform (N07)', () => {
  const yaw = (degrees: number) => ({
    x: 0,
    y: Math.sin((degrees * Math.PI) / 360),
    z: 0,
    w: Math.cos((degrees * Math.PI) / 360),
  })
  const identity = { x: 0, y: 0, z: 0, w: 1 }

  function worldFixture(): ProjectDocument {
    const child = createPart({
      id: 'part-child',
      name: 'Child',
      parentGroupId: 'g-rot',
      transform: {
        position: { x: 0, y: 0, z: 0 }, rotation: identity,
        scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0.5, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-child' }),
    })
    const shearedChild = createPart({
      id: 'part-shear',
      name: 'Shear child',
      parentGroupId: 'g-shear',
      transform: {
        position: { x: 0, y: 0, z: 0 }, rotation: yaw(45),
        scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-shear' }),
    })
    const other = createPart({
      id: 'part-other',
      name: 'Other',
      transform: {
        position: { x: 5, y: 0, z: 5 }, rotation: identity,
        scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-other' }),
    })
    return createProject({
      id: 'project-world',
      name: 'World',
      groups: [
        createGroup({
          id: 'g-rot', name: 'Rot', parentGroupId: null,
          transform: {
            position: { x: 10, y: 0, z: 0 }, rotation: yaw(90),
            scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
          },
        }),
        createGroup({
          id: 'g-shear', name: 'Shear', parentGroupId: null,
          transform: {
            position: { x: 0, y: 0, z: 0 }, rotation: yaw(45),
            scale: { x: 2, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
          },
        }),
      ],
      parts: [child, shearedChild, other],
    })
  }

  function spatialOf(api: LiveEditorApi, nodeId: string): SpatialInspectionResult {
    return api.inspectDetails({ kind: 'spatial', nodeId }) as SpatialInspectionResult
  }

  function sessionFor(
    doc: ProjectDocument,
    lockedPartIds: string[] = [],
  ): { session: EditorSession; api: LiveEditorApi } {
    const session = new EditorSession(doc)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({ lockedPartIds }),
    })
    return { session, api }
  }

  it('places a child under a rotated parent by world pivot and inspects the exact pose back', () => {
    const { session, api } = sessionFor(worldFixture())

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'set-world-transform',
        nodeId: 'part-child',
        position: { x: 10, y: 2, z: -3 },
        rotation: identity,
        scale: { x: 2, y: 1, z: 1 },
      }],
    })
    expect(result).toMatchObject({
      ok: true,
      revision: 1,
      affected: { partIds: ['part-child'] },
    })

    const inspected = spatialOf(api, 'part-child')
    expect(inspected.worldPivot.x).toBeCloseTo(10, 9)
    expect(inspected.worldPivot.y).toBeCloseTo(2, 9)
    expect(inspected.worldPivot.z).toBeCloseTo(-3, 9)
    expect(inspected.basis.x).toEqual({ x: 1, y: 0, z: 0 })
    expect(inspected.determinant).toBeCloseTo(2, 9)
    expect(inspected.worldTrs).not.toBeNull()
    expect(Math.abs(inspected.worldTrs!.rotation.w)).toBeCloseTo(1, 9)
    expect(inspected.worldTrs!.scale.x).toBeCloseTo(2, 9)
    // Local compensation, hand-derived: parentInverse * desired world pose
    // gives local position (3,2,0), rotation -90° about Y, scale (2,1,1);
    // the authored pivot is preserved.
    expect(inspected.local.position.x).toBeCloseTo(3, 9)
    expect(inspected.local.position.y).toBeCloseTo(2, 9)
    expect(inspected.local.position.z).toBeCloseTo(0, 9)
    expect(Math.abs(inspected.local.rotation.y)).toBeCloseTo(Math.SQRT1_2, 9)
    expect(inspected.local.scale).toEqual({ x: 2, y: 1, z: 1 })
    expect(inspected.local.pivot).toEqual({ x: 0.5, y: 0, z: 0 })
    expect(session.revision).toBe(1)
  })

  it('position-only keeps the current world rotation and scale', () => {
    const { api } = sessionFor(worldFixture())
    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'set-world-transform',
        nodeId: 'part-child',
        position: { x: 10, y: 0, z: -3 },
      }],
    })
    expect(result).toMatchObject({ ok: true, revision: 1 })
    const inspected = spatialOf(api, 'part-child')
    expect(inspected.worldPivot.x).toBeCloseTo(10, 9)
    expect(inspected.worldPivot.z).toBeCloseTo(-3, 9)
    // World rotation stays +90° about Y (parent's), so local stays identity.
    expect(inspected.local.rotation).toEqual(identity)
    expect(inspected.local.position.x).toBeCloseTo(3, 9)
    expect(inspected.local.position.z).toBeCloseTo(0, 9)
  })

  it('sets a group pose in world coordinates', () => {
    const { api } = sessionFor(worldFixture())
    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'set-world-transform',
        nodeId: 'g-rot',
        position: { x: 0, y: 0, z: 5 },
        rotation: identity,
        scale: { x: 1, y: 1, z: 1 },
      }],
    })
    expect(result).toMatchObject({
      ok: true,
      revision: 1,
      affected: expect.objectContaining({ groupIds: ['g-rot'] }),
    })
    const inspected = spatialOf(api, 'g-rot')
    expect(inspected.worldPivot).toEqual({ x: 0, y: 0, z: 5 })
    expect(inspected.basis.x).toEqual({ x: 1, y: 0, z: 0 })
  })

  it('rejects shear targets and sheared current poses atomically', () => {
    const start = worldFixture()
    const { session, api } = sessionFor(start)

    const shearTarget = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-part',
          partId: 'part-other',
          position: { x: 9, y: 9, z: 9 },
        },
        {
          type: 'set-world-transform',
          nodeId: 'part-shear',
          position: { x: 1, y: 2, z: 3 },
          rotation: identity,
          scale: { x: 1, y: 1, z: 1 },
        },
      ],
    })
    expect(shearTarget.ok ? [] : shearTarget.issues).toContainEqual(
      expect.objectContaining({
        code: 'transform-not-representable',
        path: 'commands[1].position',
        commandIndex: 1,
        field: 'position',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    // Position-only on an already-sheared world pose cannot borrow the
    // omitted rotation/scale from a decomposition that does not exist.
    const shearedCurrent = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'set-world-transform',
        nodeId: 'part-shear',
        position: { x: 1, y: 2, z: 3 },
      }],
    })
    expect(shearedCurrent.ok ? [] : shearedCurrent.issues).toContainEqual(
      expect.objectContaining({
        code: 'transform-not-representable',
        path: 'commands[0].nodeId',
        commandIndex: 0,
        field: 'nodeId',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
  })

  it('rejects invalid scale, unknown nodes and locked targets atomically', () => {
    const start = worldFixture()
    const { session, api } = sessionFor(start, ['part-child'])

    const invalidScale = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'set-world-transform',
        nodeId: 'part-other',
        position: { x: 0, y: 0, z: 0 },
        scale: { x: 0, y: 1, z: 1 },
      }],
    })
    expect(invalidScale.ok ? [] : invalidScale.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-transform',
        path: 'commands[0].scale.x',
        commandIndex: 0,
      }),
    )

    const unknown = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'set-world-transform',
        nodeId: 'part-missing',
        position: { x: 0, y: 0, z: 0 },
      }],
    })
    expect(unknown.ok ? [] : unknown.issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-node',
        path: 'commands[0].nodeId',
        commandIndex: 0,
        field: 'nodeId',
      }),
    )

    const locked = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-part',
          partId: 'part-other',
          position: { x: 9, y: 9, z: 9 },
        },
        {
          type: 'set-world-transform',
          nodeId: 'part-child',
          position: { x: 10, y: 2, z: -3 },
        },
      ],
    })
    expect(locked.ok ? [] : locked.issues).toContainEqual(
      expect.objectContaining({
        code: 'part-locked',
        path: 'commands[1].nodeId',
        commandIndex: 1,
        field: 'nodeId',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})

describe('live editor api rotate commands (N08)', () => {
  const yaw = (degrees: number) => ({
    x: 0,
    y: Math.sin((degrees * Math.PI) / 360),
    z: 0,
    w: Math.cos((degrees * Math.PI) / 360),
  })
  const identity = { x: 0, y: 0, z: 0, w: 1 }

  function rotateFixture(): ProjectDocument {
    const tilted = createPart({
      id: 'part-tilt',
      name: 'Tilted',
      parentGroupId: 'g-tilt',
      transform: {
        position: { x: 1, y: 0, z: 0 }, rotation: identity,
        scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0.5, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-tilt' }),
    })
    const spinner = createPart({
      id: 'part-spin',
      name: 'Spinner',
      transform: {
        position: { x: 2, y: 0, z: 0 }, rotation: identity,
        scale: { x: 2, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-spin' }),
    })
    return createProject({
      id: 'project-rotate',
      name: 'Rotate',
      groups: [
        createGroup({
          id: 'g-tilt', name: 'Tilt', parentGroupId: null,
          transform: {
            position: { x: 5, y: 0, z: 0 }, rotation: yaw(45),
            scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
          },
        }),
        createGroup({ id: 'g-spin', name: 'Spin group' }),
      ],
      parts: [tilted, spinner],
    })
  }

  function spatialOf(api: LiveEditorApi, nodeId: string): SpatialInspectionResult {
    return api.inspectDetails({ kind: 'spatial', nodeId }) as SpatialInspectionResult
  }

  function quatDot(
    a: { x: number; y: number; z: number; w: number },
    b: { x: number; y: number; z: number; w: number },
  ): number {
    return Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w)
  }

  it('four local 90° turns restore orientation; a 360° turn is a no-op', () => {
    const session = new EditorSession(rotateFixture())
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })
    const before = spatialOf(api, 'part-spin')
    expect(before.local.rotation).toEqual(identity)

    for (let turn = 0; turn < 4; turn += 1) {
      const result = api.execute({
        dslVersion: 1,
        baseRevision: turn,
        commands: [{
          type: 'rotate-node',
          nodeId: 'part-spin',
          axis: { x: 1, y: 0, z: 0 },
          degrees: 90,
        }],
      })
      expect(result).toMatchObject({ ok: true, revision: turn + 1 })
    }
    const after = spatialOf(api, 'part-spin')
    // Quaternion double-cover: orientation restored (dot ≈ 1, matrix equal),
    // pivot world position never moved.
    expect(quatDot(after.local.rotation, identity)).toBeCloseTo(1, 9)
    for (let i = 0; i < 16; i += 1) {
      expect(after.worldMatrix[i]).toBeCloseTo(before.worldMatrix[i], 9)
    }
    expect(after.worldPivot).toEqual(before.worldPivot)

    const docBeforeNoop = session.document
    const noop = api.execute({
      dslVersion: 1,
      baseRevision: 4,
      commands: [{
        type: 'rotate-node',
        nodeId: 'part-spin',
        axis: { x: 0, y: 1, z: 0 },
        degrees: 360,
      }],
    })
    expect(noop).toMatchObject({ ok: true, revision: 4 })
    expect(session.document).toBe(docBeforeNoop)
  })

  it('world premultiplication differs from local postmultiplication on a tilted node, pivot fixed', () => {
    const session = new EditorSession(rotateFixture())
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })
    const before = spatialOf(api, 'part-tilt')
    expect(before.worldPivot.x).toBeCloseTo(5 + Math.SQRT1_2, 9)
    expect(before.worldPivot.z).toBeCloseTo(-Math.SQRT1_2, 9)

    const localTurn = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'rotate-node',
        nodeId: 'part-tilt',
        axis: { x: 0, y: 0, z: 1 },
        degrees: 90,
        space: 'local',
      }],
    })
    expect(localTurn).toMatchObject({ ok: true, revision: 1 })
    const localResult = spatialOf(api, 'part-tilt')
    expect(localResult.local.rotation.z).toBeCloseTo(Math.SQRT1_2, 9)
    expect(localResult.local.rotation.w).toBeCloseTo(Math.SQRT1_2, 9)
    expect(localResult.worldPivot.x).toBeCloseTo(before.worldPivot.x, 9)
    expect(localResult.worldPivot.y).toBeCloseTo(before.worldPivot.y, 9)
    expect(localResult.worldPivot.z).toBeCloseTo(before.worldPivot.z, 9)

    // Undo, then the same degrees about the same world axis.
    expect(session.undo()).toBe(true)
    const worldTurn = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'rotate-node',
        nodeId: 'part-tilt',
        axis: { x: 0, y: 0, z: 1 },
        degrees: 90,
        space: 'world',
      }],
    })
    expect(worldTurn).toMatchObject({ ok: true })
    const worldResult = spatialOf(api, 'part-tilt')
    expect(worldResult.worldPivot.x).toBeCloseTo(before.worldPivot.x, 9)
    expect(worldResult.worldPivot.y).toBeCloseTo(before.worldPivot.y, 9)
    expect(worldResult.worldPivot.z).toBeCloseTo(before.worldPivot.z, 9)

    // Expected world-space result: local = Ry(-45°) * Rz(90°) * Ry(45°),
    // which is not the local postmultiplication Rz(90°).
    const q = (degrees: number, axis: 'x' | 'y' | 'z') => {
      const half = (degrees * Math.PI) / 360
      return new THREE.Quaternion(
        axis === 'x' ? Math.sin(half) : 0,
        axis === 'y' ? Math.sin(half) : 0,
        axis === 'z' ? Math.sin(half) : 0,
        Math.cos(half),
      )
    }
    const expected = q(-45, 'y').multiply(q(90, 'z')).multiply(q(45, 'y'))
    expect(quatDot(worldResult.local.rotation, expected)).toBeCloseTo(1, 9)
    expect(quatDot(worldResult.local.rotation, localResult.local.rotation))
      .toBeLessThan(0.99)
  })

  it('rotate-group rotates groups (and rejects parts); rotate-node accepts either', () => {
    const session = new EditorSession(rotateFixture())
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })

    const wrongKind = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'rotate-group',
        groupId: 'part-spin',
        axis: { x: 0, y: 1, z: 0 },
        degrees: 90,
      }],
    })
    expect(wrongKind.ok ? [] : wrongKind.issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-group',
        path: 'commands[0].groupId',
        commandIndex: 0,
        field: 'groupId',
      }),
    )
    expect(session.revision).toBe(0)

    const groupTurn = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'rotate-group',
        groupId: 'g-spin',
        axis: { x: 0, y: 1, z: 0 },
        degrees: 90,
      }],
    })
    expect(groupTurn).toMatchObject({
      ok: true,
      revision: 1,
      affected: expect.objectContaining({ groupIds: ['g-spin'] }),
    })
    expect(spatialOf(api, 'g-spin').local.rotation.y).toBeCloseTo(Math.SQRT1_2, 9)

    const nodeTurn = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [{
        type: 'rotate-node',
        nodeId: 'g-spin',
        axis: { x: 0, y: 1, z: 0 },
        degrees: 90,
      }],
    })
    expect(nodeTurn).toMatchObject({ ok: true, revision: 2 })
    expect(Math.abs(spatialOf(api, 'g-spin').local.rotation.w)).toBeCloseTo(0, 9)
  })

  it('rejects zero axis, invalid degrees, unknown and locked targets atomically', () => {
    const start = rotateFixture()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({ lockedPartIds: ['part-spin'] }),
    })

    const zeroAxis = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'rotate-node',
        nodeId: 'part-spin',
        axis: { x: 0, y: 0, z: 0 },
        degrees: 90,
      }],
    })
    expect(zeroAxis.ok ? [] : zeroAxis.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-axis',
        path: 'commands[0].axis',
        commandIndex: 0,
        field: 'axis',
      }),
    )

    const badDegrees = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'rotate-node',
        nodeId: 'part-spin',
        axis: { x: 1, y: 0, z: 0 },
        degrees: Number.NaN,
      }],
    })
    expect(badDegrees.ok ? [] : badDegrees.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-degrees',
        path: 'commands[0].degrees',
        commandIndex: 0,
        field: 'degrees',
      }),
    )

    const unknown = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'rotate-node',
        nodeId: 'part-missing',
        axis: { x: 1, y: 0, z: 0 },
        degrees: 90,
      }],
    })
    expect(unknown.ok ? [] : unknown.issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-node',
        path: 'commands[0].nodeId',
        commandIndex: 0,
        field: 'nodeId',
      }),
    )

    const locked = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'rotate-group',
          groupId: 'g-spin',
          axis: { x: 0, y: 1, z: 0 },
          degrees: 45,
        },
        {
          type: 'rotate-node',
          nodeId: 'part-spin',
          axis: { x: 1, y: 0, z: 0 },
          degrees: 90,
        },
      ],
    })
    expect(locked.ok ? [] : locked.issues).toContainEqual(
      expect.objectContaining({
        code: 'part-locked',
        path: 'commands[1].nodeId',
        commandIndex: 1,
        field: 'nodeId',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})

describe('live editor api align-axis (N09)', () => {
  const identity = { x: 0, y: 0, z: 0, w: 1 }

  function drumFixture(): ProjectDocument {
    return createProject({
      id: 'project-align',
      name: 'Align',
      groups: [
        createGroup({
          id: 'g-tilt', name: 'Tilt', parentGroupId: null,
          transform: {
            position: { x: 5, y: 0, z: 0 },
            rotation: {
              x: 0,
              y: Math.sin(Math.PI / 8),
              z: 0,
              w: Math.cos(Math.PI / 8),
            },
            scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
          },
        }),
      ],
      parts: [
        createPrimitivePart({
          id: 'part-drum',
          name: 'Drum',
          kind: 'cylinder',
          transform: {
            position: { x: 2, y: 1, z: 0 }, rotation: identity,
            scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0.5, z: 0 },
          },
        }),
        createPrimitivePart({
          id: 'part-child-drum',
          name: 'Child drum',
          kind: 'cylinder',
          parentGroupId: 'g-tilt',
          transform: {
            position: { x: 1, y: 0, z: 0 }, rotation: identity,
            scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
          },
        }),
      ],
    })
  }

  function spatialOf(api: LiveEditorApi, nodeId: string): SpatialInspectionResult {
    return api.inspectDetails({ kind: 'spatial', nodeId }) as SpatialInspectionResult
  }

  function closeVec(
    actual: { x: number; y: number; z: number },
    expected: { x: number; y: number; z: number },
  ): void {
    expect(actual.x).toBeCloseTo(expected.x, 9)
    expect(actual.y).toBeCloseTo(expected.y, 9)
    expect(actual.z).toBeCloseTo(expected.z, 9)
  }

  it('aligns a cylinder +Y antiparallel to world -Y with pivot fixed and finite result', () => {
    const session = new EditorSession(drumFixture())
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })
    const before = spatialOf(api, 'part-drum')
    expect(before.basis.y).toEqual({ x: 0, y: 1, z: 0 })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'align-axis',
        nodeId: 'part-drum',
        axis: { x: 0, y: 1, z: 0 },
        target: { x: 0, y: -1, z: 0 },
      }],
    })
    expect(result).toMatchObject({
      ok: true,
      revision: 1,
      affected: { partIds: ['part-drum'] },
    })
    const after = spatialOf(api, 'part-drum')
    closeVec(after.basis.y!, { x: 0, y: -1, z: 0 })
    expect(after.worldPivot).toEqual(before.worldPivot)
    for (const value of after.worldMatrix) {
      expect(Number.isFinite(value)).toBe(true)
    }

    // Deterministic: aligning again is a no-op (already antiparallel-aligned).
    const docAfter = session.document
    const again = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [{
        type: 'align-axis',
        nodeId: 'part-drum',
        axis: { x: 0, y: 1, z: 0 },
        target: { x: 0, y: -1, z: 0 },
      }],
    })
    expect(again).toMatchObject({ ok: true, revision: 1 })
    expect(session.document).toBe(docAfter)
  })

  it('aligns to an unnormalized diagonal target under a rotated parent, pivot fixed', () => {
    const session = new EditorSession(drumFixture())
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })
    const before = spatialOf(api, 'part-child-drum')

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'align-axis',
        nodeId: 'part-child-drum',
        axis: { x: 0, y: 1, z: 0 },
        target: { x: 2, y: 2, z: 0 },
      }],
    })
    expect(result).toMatchObject({ ok: true, revision: 1 })
    const after = spatialOf(api, 'part-child-drum')
    closeVec(after.basis.y!, { x: Math.SQRT1_2, y: Math.SQRT1_2, z: 0 })
    expect(after.worldPivot.x).toBeCloseTo(before.worldPivot.x, 9)
    expect(after.worldPivot.y).toBeCloseTo(before.worldPivot.y, 9)
    expect(after.worldPivot.z).toBeCloseTo(before.worldPivot.z, 9)
  })

  it('rejects zero axis/target vectors, unknown nodes and locked targets atomically', () => {
    const start = drumFixture()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({ lockedPartIds: ['part-drum'] }),
    })

    const zeroAxis = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'align-axis',
        nodeId: 'part-drum',
        axis: { x: 0, y: 0, z: 0 },
        target: { x: 0, y: 1, z: 0 },
      }],
    })
    expect(zeroAxis.ok ? [] : zeroAxis.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-axis',
        path: 'commands[0].axis',
        commandIndex: 0,
        field: 'axis',
      }),
    )

    const zeroTarget = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'align-axis',
        nodeId: 'part-drum',
        axis: { x: 0, y: 1, z: 0 },
        target: { x: 0, y: 0, z: 0 },
      }],
    })
    expect(zeroTarget.ok ? [] : zeroTarget.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-axis',
        path: 'commands[0].target',
        commandIndex: 0,
        field: 'target',
      }),
    )

    const unknown = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'align-axis',
        nodeId: 'part-missing',
        axis: { x: 0, y: 1, z: 0 },
        target: { x: 1, y: 0, z: 0 },
      }],
    })
    expect(unknown.ok ? [] : unknown.issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-node',
        path: 'commands[0].nodeId',
        commandIndex: 0,
        field: 'nodeId',
      }),
    )

    const locked = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'rotate-node',
          nodeId: 'part-child-drum',
          axis: { x: 0, y: 1, z: 0 },
          degrees: 45,
        },
        {
          type: 'align-axis',
          nodeId: 'part-drum',
          axis: { x: 0, y: 1, z: 0 },
          target: { x: 1, y: 0, z: 0 },
        },
      ],
    })
    expect(locked.ok ? [] : locked.issues).toContainEqual(
      expect.objectContaining({
        code: 'part-locked',
        path: 'commands[1].nodeId',
        commandIndex: 1,
        field: 'nodeId',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})

describe('live editor api look-at (N10)', () => {
  const identity = { x: 0, y: 0, z: 0, w: 1 }

  function aimFixture(): ProjectDocument {
    const fighter = createPart({
      id: 'part-fighter',
      name: 'Fighter',
      transform: {
        position: { x: 0, y: 0, z: 0 }, rotation: identity,
        scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-fighter' }),
    })
    const wingman = createPart({
      id: 'part-wingman',
      name: 'Wingman',
      parentGroupId: 'g-tilt',
      transform: {
        position: { x: 1, y: 0, z: 0 }, rotation: identity,
        scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-wingman' }),
    })
    const enemy = createPart({
      id: 'part-enemy',
      name: 'Enemy',
      transform: {
        position: { x: 0, y: 0, z: -10 }, rotation: identity,
        scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-enemy' }),
    })
    return createProject({
      id: 'project-aim',
      name: 'Aim',
      groups: [
        createGroup({
          id: 'g-tilt', name: 'Tilt', parentGroupId: null,
          transform: {
            position: { x: 5, y: 0, z: 0 },
            rotation: {
              x: 0,
              y: Math.sin(Math.PI / 8),
              z: 0,
              w: Math.cos(Math.PI / 8),
            },
            scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
          },
        }),
      ],
      parts: [fighter, wingman, enemy],
    })
  }

  function spatialOf(api: LiveEditorApi, nodeId: string): SpatialInspectionResult {
    return api.inspectDetails({ kind: 'spatial', nodeId }) as SpatialInspectionResult
  }

  function closeVec(
    actual: { x: number; y: number; z: number },
    expected: { x: number; y: number; z: number },
  ): void {
    expect(actual.x).toBeCloseTo(expected.x, 9)
    expect(actual.y).toBeCloseTo(expected.y, 9)
    expect(actual.z).toBeCloseTo(expected.z, 9)
  }

  it('aims a fighter +X at an enemy node and inspects the exact basis back', () => {
    const session = new EditorSession(aimFixture())
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })
    const before = spatialOf(api, 'part-fighter')

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'look-at',
        nodeId: 'part-fighter',
        forward: { x: 1, y: 0, z: 0 },
        targetNodeId: 'part-enemy',
      }],
    })
    expect(result).toMatchObject({
      ok: true,
      revision: 1,
      affected: { partIds: ['part-fighter'] },
    })
    const after = spatialOf(api, 'part-fighter')
    closeVec(after.basis.x!, { x: 0, y: 0, z: -1 })
    closeVec(after.basis.y!, { x: 0, y: 1, z: 0 })
    closeVec(after.basis.z!, { x: 1, y: 0, z: 0 })
    expect(after.worldPivot).toEqual(before.worldPivot)
    expect(after.local.scale).toEqual({ x: 1, y: 1, z: 1 })
    expect(after.determinant).toBeCloseTo(1, 9)
  })

  it('aims under a rotated parent by target point, pivot fixed', () => {
    const session = new EditorSession(aimFixture())
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })
    const before = spatialOf(api, 'part-wingman')
    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'look-at',
        nodeId: 'part-wingman',
        forward: { x: 1, y: 0, z: 0 },
        target: {
          x: before.worldPivot.x,
          y: before.worldPivot.y,
          z: before.worldPivot.z - 10,
        },
      }],
    })
    expect(result).toMatchObject({ ok: true, revision: 1 })
    const after = spatialOf(api, 'part-wingman')
    closeVec(after.basis.x!, { x: 0, y: 0, z: -1 })
    expect(after.worldPivot.x).toBeCloseTo(before.worldPivot.x, 9)
    expect(after.worldPivot.y).toBeCloseTo(before.worldPivot.y, 9)
    expect(after.worldPivot.z).toBeCloseTo(before.worldPivot.z, 9)
  })

  it('parallel world up falls back deterministically to the least-aligned canonical axis', () => {
    const session = new EditorSession(aimFixture())
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })
    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'look-at',
        nodeId: 'part-fighter',
        forward: { x: 1, y: 0, z: 0 },
        up: { x: 0, y: 0, z: 1 },
        worldUp: { x: 0, y: 0, z: 5 },
        target: { x: 0, y: 0, z: -10 },
      }],
    })
    expect(result).toMatchObject({ ok: true, revision: 1 })
    const after = spatialOf(api, 'part-fighter')
    closeVec(after.basis.x!, { x: 0, y: 0, z: -1 })
    // Fallback up is canonical +X (least aligned to -Z, X wins the tie).
    closeVec(after.basis.z!, { x: 1, y: 0, z: 0 })
    for (const value of after.worldMatrix) {
      expect(Number.isFinite(value)).toBe(true)
    }
  })

  it('rejects coincident targets, both/neither targets, bad axis pairs and locked nodes atomically', () => {
    const start = aimFixture()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })

    const coincident = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'look-at',
        nodeId: 'part-fighter',
        forward: { x: 1, y: 0, z: 0 },
        target: { x: 0, y: 0, z: 0 },
      }],
    })
    expect(coincident.ok ? [] : coincident.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-target',
        path: 'commands[0].target',
        commandIndex: 0,
        field: 'target',
      }),
    )

    const both = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'look-at',
        nodeId: 'part-fighter',
        forward: { x: 1, y: 0, z: 0 },
        target: { x: 0, y: 0, z: -10 },
        targetNodeId: 'part-enemy',
      }],
    })
    expect(both.ok ? [] : both.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-target',
        path: 'commands[0].targetNodeId',
        commandIndex: 0,
        field: 'targetNodeId',
      }),
    )

    const neither = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'look-at',
        nodeId: 'part-fighter',
        forward: { x: 1, y: 0, z: 0 },
      }],
    })
    expect(neither.ok ? [] : neither.issues).toContainEqual(
      expect.objectContaining({
        code: 'missing-field',
        path: 'commands[0].target',
        commandIndex: 0,
        field: 'target',
      }),
    )

    const badPair = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'look-at',
        nodeId: 'part-fighter',
        forward: { x: 1, y: 0, z: 0 },
        up: { x: 1, y: 1, z: 0 },
        target: { x: 0, y: 0, z: -10 },
      }],
    })
    expect(badPair.ok ? [] : badPair.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-axis',
        path: 'commands[0].up',
        commandIndex: 0,
        field: 'up',
      }),
    )

    const lockedApi = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({ lockedPartIds: ['part-fighter'] }),
    })
    const locked = lockedApi.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'rotate-node',
          nodeId: 'part-wingman',
          axis: { x: 0, y: 1, z: 0 },
          degrees: 45,
        },
        {
          type: 'look-at',
          nodeId: 'part-fighter',
          forward: { x: 1, y: 0, z: 0 },
          targetNodeId: 'part-enemy',
        },
      ],
    })
    expect(locked.ok ? [] : locked.issues).toContainEqual(
      expect.objectContaining({
        code: 'part-locked',
        path: 'commands[1].nodeId',
        commandIndex: 1,
        field: 'nodeId',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})

describe('live editor api offset-along-axis (N11)', () => {
  const yaw = (degrees: number) => ({
    x: 0,
    y: Math.sin((degrees * Math.PI) / 360),
    z: 0,
    w: Math.cos((degrees * Math.PI) / 360),
  })
  const identity = { x: 0, y: 0, z: 0, w: 1 }

  function mastFixture(): ProjectDocument {
    const mast = createPart({
      id: 'part-mast',
      name: 'Mast',
      parentGroupId: 'g-parent',
      transform: {
        position: { x: 1, y: 0, z: 0 }, rotation: identity,
        scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-mast' }),
    })
    const other = createPart({
      id: 'part-other',
      name: 'Other',
      transform: {
        position: { x: 9, y: 0, z: 9 }, rotation: identity,
        scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-other' }),
    })
    return createProject({
      id: 'project-offset',
      name: 'Offset',
      groups: [
        createGroup({
          id: 'g-parent', name: 'Parent', parentGroupId: null,
          transform: {
            position: { x: 5, y: 0, z: 0 }, rotation: yaw(90),
            scale: { x: 2, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
          },
        }),
        createGroup({
          id: 'g-singular', name: 'Singular', parentGroupId: null,
          transform: {
            position: { x: 0, y: 0, z: 0 }, rotation: identity,
            scale: { x: 0, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
          },
        }),
      ],
      parts: [
        mast,
        other,
        createPart({
          id: 'part-flat-mast',
          name: 'Flat mast',
          parentGroupId: 'g-singular',
          transform: {
            position: { x: 1, y: 0, z: 0 }, rotation: identity,
            scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
          },
          mesh: createBoxMesh({ idPrefix: 'part-flat-mast' }),
        }),
      ],
    })
  }

  function spatialOf(api: LiveEditorApi, nodeId: string): SpatialInspectionResult {
    return api.inspectDetails({ kind: 'spatial', nodeId }) as SpatialInspectionResult
  }

  function offsetCommand(distance: number, axis = { x: 1, y: 0, z: 0 }) {
    return {
      type: 'offset-along-axis',
      nodeId: 'part-mast',
      axis,
      distance,
    }
  }

  it('moves a mast two local units under a scaled rotated parent; negative reverses exactly', () => {
    const session = new EditorSession(mastFixture())
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })
    const before = spatialOf(api, 'part-mast')
    // Parent: (5,0,0) rotY90 scale(2,1,1); mast local (1,0,0) -> world (5,0,-2).
    expect(before.worldPivot.x).toBeCloseTo(5, 9)
    expect(before.worldPivot.z).toBeCloseTo(-2, 9)

    const moved = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [offsetCommand(2)],
    })
    expect(moved).toMatchObject({
      ok: true,
      revision: 1,
      affected: { partIds: ['part-mast'] },
    })
    const after = spatialOf(api, 'part-mast')
    // Local +2 along +X; world displacement is the parent-transformed
    // local offset: Ry90 * (2*2,0,0) = (0,0,-4).
    expect(after.local.position).toEqual({ x: 3, y: 0, z: 0 })
    expect(after.worldPivot.x).toBeCloseTo(5, 9)
    expect(after.worldPivot.z).toBeCloseTo(-6, 9)
    expect(after.worldPivot.z - before.worldPivot.z).toBeCloseTo(-4, 9)
    expect(after.worldPivot.x - before.worldPivot.x).toBeCloseTo(0, 9)

    const reversed = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [offsetCommand(-2)],
    })
    expect(reversed).toMatchObject({ ok: true, revision: 2 })
    const restored = spatialOf(api, 'part-mast')
    expect(restored.worldPivot.x).toBeCloseTo(before.worldPivot.x, 9)
    expect(restored.worldPivot.y).toBeCloseTo(before.worldPivot.y, 9)
    expect(restored.worldPivot.z).toBeCloseTo(before.worldPivot.z, 9)
    expect(restored.local.position).toEqual({ x: 1, y: 0, z: 0 })
  })

  it('zero distance is a no-op', () => {
    const start = mastFixture()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })
    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [offsetCommand(0)],
    })
    expect(result).toMatchObject({ ok: true, revision: 0 })
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects zero axis, non-finite distance, unknown/singular/locked targets atomically', () => {
    const start = mastFixture()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({ lockedPartIds: ['part-mast'] }),
    })

    const zeroAxis = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [offsetCommand(1, { x: 0, y: 0, z: 0 })],
    })
    expect(zeroAxis.ok ? [] : zeroAxis.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-axis',
        path: 'commands[0].axis',
        commandIndex: 0,
        field: 'axis',
      }),
    )

    const badDistance = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [offsetCommand(Number.NaN)],
    })
    expect(badDistance.ok ? [] : badDistance.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-distance',
        path: 'commands[0].distance',
        commandIndex: 0,
        field: 'distance',
      }),
    )

    const unknown = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ ...offsetCommand(1), nodeId: 'part-missing' }],
    })
    expect(unknown.ok ? [] : unknown.issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-node',
        path: 'commands[0].nodeId',
        commandIndex: 0,
        field: 'nodeId',
      }),
    )

    const singular = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ ...offsetCommand(1), nodeId: 'part-flat-mast' }],
    })
    expect(singular.ok ? [] : singular.issues).toContainEqual(
      expect.objectContaining({
        code: 'transform-not-representable',
        path: 'commands[0].nodeId',
        commandIndex: 0,
        field: 'nodeId',
      }),
    )

    const locked = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-part',
          partId: 'part-other',
          position: { x: 0, y: 0, z: 0 },
        },
        offsetCommand(2),
      ],
    })
    expect(locked.ok ? [] : locked.issues).toContainEqual(
      expect.objectContaining({
        code: 'part-locked',
        path: 'commands[1].nodeId',
        commandIndex: 1,
        field: 'nodeId',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})

describe('live editor api fit-between (N12)', () => {
  const identity = { x: 0, y: 0, z: 0, w: 1 }
  const yaw45 = {
    x: 0,
    y: Math.sin(Math.PI / 8),
    z: 0,
    w: Math.cos(Math.PI / 8),
  }

  function braceFixture(): ProjectDocument {
    const brace = createPart({
      id: 'part-brace',
      name: 'Brace',
      transform: {
        position: { x: 0, y: 0, z: 0 }, rotation: identity,
        scale: { x: 1, y: 2, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-brace' }),
    })
    const childBrace = createPart({
      id: 'part-child-brace',
      name: 'Child brace',
      parentGroupId: 'g-rot',
      transform: {
        position: { x: 1, y: 0, z: 0 }, rotation: identity,
        scale: { x: 1, y: 2, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-child-brace' }),
    })
    const offCenter = createPart({
      id: 'part-offcenter',
      name: 'Off center',
      transform: {
        position: { x: 0, y: 0, z: 0 }, rotation: identity,
        scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0.4, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-offcenter' }),
    })
    const flat = createPart({
      id: 'part-flat',
      name: 'Flat',
      transform: {
        position: { x: 9, y: 0, z: 0 }, rotation: identity,
        scale: { x: 1, y: 0, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-flat' }),
    })
    return createProject({
      id: 'project-fit',
      name: 'Fit',
      groups: [
        createGroup({
          id: 'g-rot', name: 'Rot', parentGroupId: null,
          transform: {
            position: { x: 5, y: 0, z: 0 }, rotation: yaw45,
            scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
          },
        }),
      ],
      parts: [brace, childBrace, offCenter, flat],
    })
  }

  function spatialOf(api: LiveEditorApi, nodeId: string): SpatialInspectionResult {
    return api.inspectDetails({ kind: 'spatial', nodeId }) as SpatialInspectionResult
  }

  function endpointsOf(row: SpatialInspectionResult, axis: 'x' | 'y' | 'z') {
    const half = row.bounds!.oriented!.halfExtents[axis]
    const direction = row.bounds!.oriented!.axes[axis]
    const center = row.bounds!.oriented!.center
    return {
      minus: {
        x: center.x - direction.x * half,
        y: center.y - direction.y * half,
        z: center.z - direction.z * half,
      },
      plus: {
        x: center.x + direction.x * half,
        y: center.y + direction.y * half,
        z: center.z + direction.z * half,
      },
    }
  }

  function fitCommand(overrides: Record<string, unknown> = {}) {
    return {
      type: 'fit-between',
      nodeId: 'part-brace',
      axis: { x: 0, y: 1, z: 0 },
      from: { x: -3, y: 0, z: -4 },
      to: { x: 3, y: 0, z: 4 },
      ...overrides,
    }
  }

  it('fits a centered brace between diagonal endpoints, scaling only the long axis', () => {
    const session = new EditorSession(braceFixture())
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [fitCommand()],
    })
    expect(result).toMatchObject({
      ok: true,
      revision: 1,
      affected: { partIds: ['part-brace'] },
    })

    const after = spatialOf(api, 'part-brace')
    // Midpoint of the endpoints is the (unchanged) pivot at the origin.
    expect(after.worldPivot).toEqual({ x: 0, y: 0, z: 0 })
    // Only the long (Y) dimension scaled: world scale (1,10,1), others kept.
    expect(after.worldTrs!.scale.x).toBeCloseTo(1, 9)
    expect(after.worldTrs!.scale.y).toBeCloseTo(10, 9)
    expect(after.worldTrs!.scale.z).toBeCloseTo(1, 9)
    expect(after.local.scale).toEqual({ x: 1, y: 10, z: 1 })
    expect(after.basis.y!.x).toBeCloseTo(0.6, 9)
    expect(after.basis.y!.z).toBeCloseTo(0.8, 9)
    // Measured endpoints meet the requested points.
    const endpoints = endpointsOf(after, 'y')
    const closeToEither = (
      point: { x: number; y: number; z: number },
      a: { x: number; y: number; z: number },
      b: { x: number; y: number; z: number },
    ) =>
      (Math.abs(point.x - a.x) < 1e-9 && Math.abs(point.z - a.z) < 1e-9)
      || (Math.abs(point.x - b.x) < 1e-9 && Math.abs(point.z - b.z) < 1e-9)
    expect(closeToEither(endpoints.minus, { x: -3, y: 0, z: -4 }, { x: 3, y: 0, z: 4 })).toBe(true)
    expect(closeToEither(endpoints.plus, { x: -3, y: 0, z: -4 }, { x: 3, y: 0, z: 4 })).toBe(true)
    expect(after.bounds!.oriented!.halfExtents.y).toBeCloseTo(5, 9)
  })

  it('fits under a rotated parent through the working hierarchy', () => {
    const session = new EditorSession(braceFixture())
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })
    const before = spatialOf(api, 'part-child-brace')
    const from = {
      x: before.worldPivot.x,
      y: before.worldPivot.y,
      z: before.worldPivot.z + 3,
    }
    const to = {
      x: before.worldPivot.x,
      y: before.worldPivot.y,
      z: before.worldPivot.z - 3,
    }
    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [fitCommand({ nodeId: 'part-child-brace', from, to })],
    })
    expect(result).toMatchObject({ ok: true, revision: 1 })
    const after = spatialOf(api, 'part-child-brace')
    expect(after.worldPivot.x).toBeCloseTo(before.worldPivot.x, 9)
    expect(after.worldPivot.z).toBeCloseTo(before.worldPivot.z, 9)
    expect(after.basis.y!.z).toBeCloseTo(-1, 9)
    expect(after.bounds!.oriented!.halfExtents.y).toBeCloseTo(3, 9)
  })

  it('rejects coincident endpoints, zero extents, non-centered parts, non-canonical axes and locked targets atomically', () => {
    const start = braceFixture()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({ lockedPartIds: ['part-brace'] }),
    })

    const coincident = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [fitCommand({ to: { x: -3, y: 0, z: -4 } })],
    })
    expect(coincident.ok ? [] : coincident.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-target',
        path: 'commands[0].to',
        commandIndex: 0,
        field: 'to',
      }),
    )

    const nonCanonical = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [fitCommand({ axis: { x: 1, y: 1, z: 0 } })],
    })
    expect(nonCanonical.ok ? [] : nonCanonical.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-axis',
        path: 'commands[0].axis',
        commandIndex: 0,
        field: 'axis',
      }),
    )

    const zeroExtent = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [fitCommand({ nodeId: 'part-flat' })],
    })
    expect(zeroExtent.ok ? [] : zeroExtent.issues).toContainEqual(
      expect.objectContaining({
        code: 'zero-extent',
        path: 'commands[0].axis',
        commandIndex: 0,
        field: 'axis',
      }),
    )

    const offCenter = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [fitCommand({ nodeId: 'part-offcenter' })],
    })
    expect(offCenter.ok ? [] : offCenter.issues).toContainEqual(
      expect.objectContaining({
        code: 'transform-not-representable',
        path: 'commands[0].nodeId',
        commandIndex: 0,
        field: 'nodeId',
      }),
    )

    const locked = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'rotate-node',
          nodeId: 'part-child-brace',
          axis: { x: 0, y: 1, z: 0 },
          degrees: 45,
        },
        fitCommand(),
      ],
    })
    expect(locked.ok ? [] : locked.issues).toContainEqual(
      expect.objectContaining({
        code: 'part-locked',
        path: 'commands[1].nodeId',
        commandIndex: 1,
        field: 'nodeId',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})

describe('live editor api attach-to-node (N13)', () => {
  const yaw = (degrees: number) => ({
    x: 0,
    y: Math.sin((degrees * Math.PI) / 360),
    z: 0,
    w: Math.cos((degrees * Math.PI) / 360),
  })
  const identity = { x: 0, y: 0, z: 0, w: 1 }

  function attachFixture(): ProjectDocument {
    return createProject({
      id: 'project-attach',
      name: 'Attach',
      groups: [
        createGroup({
          id: 'g-parent', name: 'Parent', parentGroupId: null,
          transform: {
            position: { x: 5, y: 0, z: 0 }, rotation: yaw(90),
            scale: { x: 2, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
          },
        }),
        createGroup({
          id: 'g-child', name: 'Child group', parentGroupId: 'g-parent',
        }),
        createGroup({
          id: 'g-shear', name: 'Shear', parentGroupId: null,
          transform: {
            position: { x: 0, y: 0, z: 0 }, rotation: yaw(45),
            scale: { x: 2, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
          },
        }),
      ],
      parts: [
        createPart({
          id: 'part-antenna',
          name: 'Antenna',
          transform: {
            position: { x: 0, y: 1, z: 0 }, rotation: identity,
            scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0.5, z: 0 },
          },
          mesh: createBoxMesh({ idPrefix: 'part-antenna' }),
        }),
        createPart({
          id: 'part-other',
          name: 'Other',
          transform: {
            position: { x: 9, y: 9, z: 9 }, rotation: identity,
            scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
          },
          mesh: createBoxMesh({ idPrefix: 'part-other' }),
        }),
      ],
    })
  }

  function spatialOf(api: LiveEditorApi, nodeId: string): SpatialInspectionResult {
    return api.inspectDetails({ kind: 'spatial', nodeId }) as SpatialInspectionResult
  }

  it('attach at a parent-local offset preserves world orientation; rotating the parent moves the tip', () => {
    const session = new EditorSession(attachFixture())
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })

    const attached = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'attach-to-node',
        nodeId: 'part-antenna',
        parentGroupId: 'g-parent',
        offset: { x: 1, y: 0, z: 0 },
      }],
    })
    expect(attached).toMatchObject({
      ok: true,
      revision: 1,
      affected: expect.objectContaining({ partIds: ['part-antenna'] }),
    })
    const afterAttach = spatialOf(api, 'part-antenna')
    expect(afterAttach.parentGroupId).toBe('g-parent')
    expect(afterAttach.local.position.x).toBeCloseTo(1, 9)
    expect(afterAttach.local.position.y).toBeCloseTo(0, 9)
    expect(afterAttach.local.position.z).toBeCloseTo(0, 9)
    // Parent (5,0,0) rotY90 scale(2,1,1): pivot lands at (5,0,-2);
    // world orientation preserved (identity), so local rotation compensates.
    expect(afterAttach.worldPivot.x).toBeCloseTo(5, 9)
    expect(afterAttach.worldPivot.z).toBeCloseTo(-2, 9)
    expect(afterAttach.basis.x!.x).toBeCloseTo(1, 9)
    expect(afterAttach.basis.x!.z).toBeCloseTo(0, 9)
    expect(afterAttach.local.pivot).toEqual({ x: 0, y: 0.5, z: 0 })

    const rotated = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [{
        type: 'rotate-node',
        nodeId: 'g-parent',
        axis: { x: 0, y: 1, z: 0 },
        degrees: 90,
      }],
    })
    expect(rotated).toMatchObject({ ok: true, revision: 2 })
    const afterRotate = spatialOf(api, 'part-antenna')
    // Parent world rotation is now 180°: tip pivot swings to (3,0,0),
    // while the antenna's local offset is unchanged.
    expect(afterRotate.worldPivot.x).toBeCloseTo(3, 9)
    expect(afterRotate.worldPivot.z).toBeCloseTo(0, 9)
    expect(afterRotate.local.position.x).toBeCloseTo(1, 9)
    expect(afterRotate.local.position.y).toBeCloseTo(0, 9)
    expect(afterRotate.local.position.z).toBeCloseTo(0, 9)
    expect(afterRotate.basis.x!.x).toBeCloseTo(0, 9)
    expect(afterRotate.basis.x!.z).toBeCloseTo(-1, 9)
  })

  it('preserveWorld=false keeps the authored local rotation', () => {
    const session = new EditorSession(attachFixture())
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })
    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'attach-to-node',
        nodeId: 'part-antenna',
        parentGroupId: 'g-parent',
        preserveWorld: false,
      }],
    })
    expect(result).toMatchObject({ ok: true, revision: 1 })
    const after = spatialOf(api, 'part-antenna')
    expect(after.local.rotation).toEqual(identity)
    // Default offset (0,0,0): pivot lands exactly on the parent pivot.
    expect(after.worldPivot).toEqual({ x: 5, y: 0, z: 0 })
    expect(after.basis.x!.z).toBeCloseTo(-1, 9)
  })

  it('default offset lands exactly on a nonzero parent pivot in both preserve modes', () => {
    const doc = createProject({
      id: 'project-attach-pivot',
      name: 'Attach pivot',
      groups: [
        createGroup({
          id: 'g-pivot-parent', name: 'Pivot parent', parentGroupId: null,
          transform: {
            position: { x: 5, y: 0, z: 0 }, rotation: yaw(90),
            scale: { x: 2, y: 1, z: 1 }, pivot: { x: 0.5, y: 0.25, z: 0 },
          },
        }),
      ],
      parts: [
        createPart({
          id: 'part-antenna',
          name: 'Antenna',
          transform: {
            position: { x: 0, y: 1, z: 0 }, rotation: identity,
            scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0.5, z: 0 },
          },
          mesh: createBoxMesh({ idPrefix: 'part-antenna' }),
        }),
      ],
    })

    // Preserve-world (default): child pivot coincides with parent pivot.
    const preservedSession = new EditorSession(doc)
    const preservedApi = createLiveEditorApi({
      session: preservedSession,
      getPartViewState: () => createPartViewState({}),
    })
    const preserved = preservedApi.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'attach-to-node',
        nodeId: 'part-antenna',
        parentGroupId: 'g-pivot-parent',
      }],
    })
    expect(preserved).toMatchObject({ ok: true, revision: 1 })
    const preservedRow = spatialOf(preservedApi, 'part-antenna')
    const parentRow = spatialOf(preservedApi, 'g-pivot-parent')
    expect(preservedRow.worldPivot.x).toBeCloseTo(parentRow.worldPivot.x, 9)
    expect(preservedRow.worldPivot.y).toBeCloseTo(parentRow.worldPivot.y, 9)
    expect(preservedRow.worldPivot.z).toBeCloseTo(parentRow.worldPivot.z, 9)
    expect(preservedRow.worldPivot).toEqual({ x: 5, y: 0, z: 0 })

    // preserveWorld:false: child local position is exactly parent.pivot.
    const localSession = new EditorSession(doc)
    const localApi = createLiveEditorApi({
      session: localSession,
      getPartViewState: () => createPartViewState({}),
    })
    const local = localApi.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'attach-to-node',
        nodeId: 'part-antenna',
        parentGroupId: 'g-pivot-parent',
        preserveWorld: false,
      }],
    })
    expect(local).toMatchObject({ ok: true, revision: 1 })
    const localRow = spatialOf(localApi, 'part-antenna')
    expect(localRow.local.position).toEqual({ x: 0.5, y: 0.25, z: 0 })
    expect(localRow.worldPivot.x).toBeCloseTo(5, 9)
    expect(localRow.worldPivot.y).toBeCloseTo(0, 9)
    expect(localRow.worldPivot.z).toBeCloseTo(0, 9)
  })

  it('rejects cycles, unknown parents, unsafe shear conversion and locked children atomically', () => {
    const start = attachFixture()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })

    const cycle = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'attach-to-node',
        nodeId: 'g-parent',
        parentGroupId: 'g-child',
      }],
    })
    expect(cycle.ok ? [] : cycle.issues).toContainEqual(
      expect.objectContaining({
        code: 'reparent-cycle',
        path: 'commands[0].parentGroupId',
        commandIndex: 0,
        field: 'parentGroupId',
      }),
    )

    const unknownParent = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'attach-to-node',
        nodeId: 'part-antenna',
        parentGroupId: 'g-missing',
      }],
    })
    expect(unknownParent.ok ? [] : unknownParent.issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-group',
        path: 'commands[0].parentGroupId',
        commandIndex: 0,
        field: 'parentGroupId',
      }),
    )

    const shear = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'attach-to-node',
        nodeId: 'part-other',
        parentGroupId: 'g-shear',
      }],
    })
    expect(shear.ok ? [] : shear.issues).toContainEqual(
      expect.objectContaining({
        code: 'reparent-shear',
        path: 'commands[0].parentGroupId',
        commandIndex: 0,
        field: 'parentGroupId',
      }),
    )

    const lockedApi = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({ lockedPartIds: ['part-antenna'] }),
    })
    const locked = lockedApi.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'rotate-node',
          nodeId: 'g-parent',
          axis: { x: 0, y: 1, z: 0 },
          degrees: 45,
        },
        {
          type: 'attach-to-node',
          nodeId: 'part-antenna',
          parentGroupId: 'g-parent',
        },
      ],
    })
    expect(locked.ok ? [] : locked.issues).toContainEqual(
      expect.objectContaining({
        code: 'part-locked',
        path: 'commands[1].nodeId',
        commandIndex: 1,
        field: 'nodeId',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})

describe('live editor api place-on-face (N14)', () => {
  const identity = { x: 0, y: 0, z: 0, w: 1 }
  const roll45 = {
    x: 0,
    y: 0,
    z: Math.sin(Math.PI / 8),
    w: Math.cos(Math.PI / 8),
  }

  function placeFixture(): ProjectDocument {
    const slab = createPart({
      id: 'part-slab',
      name: 'Slab',
      transform: {
        position: { x: 0, y: 0, z: 0 }, rotation: roll45,
        scale: { x: 4, y: 1, z: 4 }, pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-slab' }),
    })
    const light = createPart({
      id: 'part-light',
      name: 'Light',
      transform: {
        position: { x: 5, y: 5, z: 5 }, rotation: identity,
        scale: { x: 1, y: 0.5, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-light' }),
    })
    const degenerate = createPart({
      id: 'part-degen',
      name: 'Degenerate',
      transform: {
        position: { x: 9, y: 0, z: 0 }, rotation: identity,
        scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: {
        vertices: [
          { id: 'part-degen-vertex-0', position: { x: 0, y: 0, z: 0 } },
          { id: 'part-degen-vertex-1', position: { x: 1, y: 0, z: 0 } },
          { id: 'part-degen-vertex-2', position: { x: 2, y: 0, z: 0 } },
        ],
        faces: [{
          id: 'part-degen-face-flat',
          vertexIds: [
            'part-degen-vertex-0',
            'part-degen-vertex-1',
            'part-degen-vertex-2',
          ],
          baseColor: [200, 200, 200, 255],
          textureId: null,
          slot: null,
          uvs: null,
        }],
      },
    })
    return createProject({
      id: 'project-place',
      name: 'Place',
      parts: [slab, light, degenerate],
    })
  }

  function spatialOf(api: LiveEditorApi, nodeId: string): SpatialInspectionResult {
    return api.inspectDetails({ kind: 'spatial', nodeId }) as SpatialInspectionResult
  }

  function worldVertices(
    doc: ProjectDocument,
    partId: string,
    worldMatrix: number[],
  ): Array<{ x: number; y: number; z: number }> {
    const part = doc.parts.find((candidate) => candidate.id === partId)!
    const matrix = new THREE.Matrix4().fromArray(worldMatrix)
    return part.mesh.vertices.map((vertex) => {
      const point = new THREE.Vector3(
        vertex.position.x,
        vertex.position.y,
        vertex.position.z,
      ).applyMatrix4(matrix)
      return { x: point.x, y: point.y, z: point.z }
    })
  }

  const FACET_NORMAL = { x: -Math.SQRT1_2, y: Math.SQRT1_2, z: 0 }
  const FACET_CENTER = { x: -0.5 * Math.SQRT1_2, y: 0.5 * Math.SQRT1_2, z: 0 }

  function contactGap(
    doc: ProjectDocument,
    row: SpatialInspectionResult,
  ): number {
    const verts = worldVertices(doc, row.nodeId, row.worldMatrix)
    return Math.min(
      ...verts.map((v) =>
        (v.x - FACET_CENTER.x) * FACET_NORMAL.x
        + (v.y - FACET_CENTER.y) * FACET_NORMAL.y
        + (v.z - FACET_CENTER.z) * FACET_NORMAL.z),
    )
  }

  it('sits a light flush on a tilted facet with stated clearance', () => {
    const session = new EditorSession(placeFixture())
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'place-on-face',
        nodeId: 'part-light',
        faceRef: { partId: 'part-slab', name: 'top' },
        axis: { x: 0, y: -1, z: 0 },
        gap: 0.25,
      }],
    })
    expect(result).toMatchObject({
      ok: true,
      revision: 1,
      affected: { partIds: ['part-light'] },
    })

    const after = spatialOf(api, 'part-light')
    // Flush orientation: local +Y now aligns with the facet normal.
    expect(after.basis.y!.x).toBeCloseTo(FACET_NORMAL.x, 9)
    expect(after.basis.y!.y).toBeCloseTo(FACET_NORMAL.y, 9)
    expect(after.basis.y!.z).toBeCloseTo(0, 9)
    // Pivot sits gap + half-height (0.25) above the facet plane, keeping
    // its lateral offset from the initial placement (normal-only move).
    const pivotPlaneDistance =
      (after.worldPivot.x - FACET_CENTER.x) * FACET_NORMAL.x
      + (after.worldPivot.y - FACET_CENTER.y) * FACET_NORMAL.y
      + (after.worldPivot.z - FACET_CENTER.z) * FACET_NORMAL.z
    expect(pivotPlaneDistance).toBeCloseTo(0.5, 9)
    // Measured contact gap along the normal equals the requested gap.
    expect(contactGap(session.document, after)).toBeCloseTo(0.25, 9)
  })

  it('default contact axis picks the signed canonical axis most anti-aligned with the normal', () => {
    const session = new EditorSession(placeFixture())
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })
    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'place-on-face',
        nodeId: 'part-light',
        faceId: 'part-slab-face-top',
      }],
    })
    expect(result).toMatchObject({ ok: true, revision: 1 })
    const after = spatialOf(api, 'part-light')
    // Some signed canonical world axis is anti-parallel to the normal and
    // the contact gap is zero (flush).
    const dots = [after.basis.x, after.basis.y, after.basis.z].map((axis) =>
      Math.max(
        Math.abs(axis!.x * FACET_NORMAL.x + axis!.y * FACET_NORMAL.y + axis!.z * FACET_NORMAL.z),
      ))
    expect(Math.max(...dots)).toBeCloseTo(1, 9)
    expect(contactGap(session.document, after)).toBeCloseTo(0, 9)
  })

  it('rejects degenerate faces, self-targets, negative gap and locked parts atomically', () => {
    const start = placeFixture()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })

    const degenerate = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'place-on-face',
        nodeId: 'part-light',
        faceRef: { partId: 'part-degen', name: 'flat' },
        axis: { x: 0, y: -1, z: 0 },
      }],
    })
    expect(degenerate.ok ? [] : degenerate.issues).toContainEqual(
      expect.objectContaining({
        code: 'unsupported-geometry',
        path: 'commands[0].faceRef.name',
        commandIndex: 0,
        field: 'faceRef.name',
      }),
    )

    const selfTarget = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'place-on-face',
        nodeId: 'part-slab',
        faceRef: { partId: 'part-slab', name: 'top' },
      }],
    })
    expect(selfTarget.ok ? [] : selfTarget.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-target',
        path: 'commands[0].faceRef.partId',
        commandIndex: 0,
        field: 'faceRef.partId',
      }),
    )

    const negativeGap = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'place-on-face',
        nodeId: 'part-light',
        faceRef: { partId: 'part-slab', name: 'top' },
        gap: -1,
      }],
    })
    expect(negativeGap.ok ? [] : negativeGap.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-distance',
        path: 'commands[0].gap',
        commandIndex: 0,
        field: 'gap',
      }),
    )

    const lockedApi = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({ lockedPartIds: ['part-light'] }),
    })
    const locked = lockedApi.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'rotate-node',
          nodeId: 'part-slab',
          axis: { x: 0, y: 0, z: 1 },
          degrees: 10,
        },
        {
          type: 'place-on-face',
          nodeId: 'part-light',
          faceRef: { partId: 'part-slab', name: 'top' },
        },
      ],
    })
    expect(locked.ok ? [] : locked.issues).toContainEqual(
      expect.objectContaining({
        code: 'part-locked',
        path: 'commands[1].nodeId',
        commandIndex: 1,
        field: 'nodeId',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})

describe('live editor api distribute-along-axis (N15)', () => {
  const identity = { x: 0, y: 0, z: 0, w: 1 }
  const roll45 = {
    x: 0,
    y: 0,
    z: Math.sin(Math.PI / 8),
    w: Math.cos(Math.PI / 8),
  }

  function bandsFixture(): ProjectDocument {
    const band = (id: string, x: number) =>
      createPart({
        id,
        name: id,
        parentGroupId: 'g-span',
        transform: {
          position: { x, y: 0, z: 0 }, rotation: identity,
          scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
        },
        mesh: createBoxMesh({ idPrefix: id }),
      })
    return createProject({
      id: 'project-distribute',
      name: 'Distribute',
      groups: [
        createGroup({
          id: 'g-span', name: 'Span', parentGroupId: null,
          transform: {
            position: { x: 0, y: 0, z: 0 }, rotation: roll45,
            scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
          },
        }),
      ],
      parts: [
        band('band-0', 10),
        band('band-1', 20),
        band('band-2', 30),
        band('band-3', 40),
      ],
    })
  }

  function spatialOf(api: LiveEditorApi, nodeId: string): SpatialInspectionResult {
    return api.inspectDetails({ kind: 'spatial', nodeId }) as SpatialInspectionResult
  }

  const BAND_IDS = ['band-0', 'band-1', 'band-2', 'band-3']
  const FROM = { x: 0, y: 0, z: 0 }
  const TO = { x: 3, y: 3, z: 0 }

  it('spaces four bands over a tilted span with exact endpoints', () => {
    const session = new EditorSession(bandsFixture())
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'distribute-along-axis',
        nodeIds: BAND_IDS,
        from: FROM,
        to: TO,
      }],
    })
    expect(result).toMatchObject({
      ok: true,
      revision: 1,
      affected: { partIds: BAND_IDS },
    })

    BAND_IDS.forEach((bandId, index) => {
      const row = spatialOf(api, bandId)
      const expected = {
        x: FROM.x + ((TO.x - FROM.x) * index) / 3,
        y: FROM.y + ((TO.y - FROM.y) * index) / 3,
        z: 0,
      }
      expect(row.worldPivot.x).toBeCloseTo(expected.x, 9)
      expect(row.worldPivot.y).toBeCloseTo(expected.y, 9)
      expect(row.worldPivot.z).toBeCloseTo(expected.z, 9)
      // Rotation/scale preserved: local identity rotation under the
      // rotated parent comes back as the authored identity (to fp noise).
      expect(row.local.rotation.x).toBeCloseTo(0, 9)
      expect(row.local.rotation.y).toBeCloseTo(0, 9)
      expect(row.local.rotation.z).toBeCloseTo(0, 9)
      expect(row.local.rotation.w).toBeCloseTo(1, 9)
      expect(row.local.scale).toEqual({ x: 1, y: 1, z: 1 })
    })
    // Endpoints are the explicit span ends.
    expect(spatialOf(api, 'band-0').worldPivot.x).toBeCloseTo(FROM.x, 9)
    expect(spatialOf(api, 'band-3').worldPivot.x).toBeCloseTo(TO.x, 9)
    expect(spatialOf(api, 'band-3').worldPivot.y).toBeCloseTo(TO.y, 9)
  })

  it('rejects duplicates, single members, coincident endpoints, unknown and locked members atomically', () => {
    const start = bandsFixture()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({ lockedPartIds: ['band-2'] }),
    })

    const duplicate = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'distribute-along-axis',
        nodeIds: ['band-0', 'band-1', 'band-1'],
        from: FROM,
        to: TO,
      }],
    })
    expect(duplicate.ok ? [] : duplicate.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-node-ids',
        path: 'commands[0].nodeIds[2]',
        commandIndex: 0,
        field: 'nodeIds',
      }),
    )

    const single = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'distribute-along-axis',
        nodeIds: ['band-0'],
        from: FROM,
        to: TO,
      }],
    })
    expect(single.ok ? [] : single.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-node-ids',
        path: 'commands[0].nodeIds',
        commandIndex: 0,
        field: 'nodeIds',
      }),
    )

    const coincident = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'distribute-along-axis',
        nodeIds: BAND_IDS,
        from: FROM,
        to: FROM,
      }],
    })
    expect(coincident.ok ? [] : coincident.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-target',
        path: 'commands[0].to',
        commandIndex: 0,
        field: 'to',
      }),
    )

    const unknown = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'distribute-along-axis',
        nodeIds: ['band-0', 'band-missing'],
        from: FROM,
        to: TO,
      }],
    })
    expect(unknown.ok ? [] : unknown.issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-node',
        path: 'commands[0].nodeIds[1]',
        commandIndex: 0,
        field: 'nodeIds',
      }),
    )

    const locked = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'distribute-along-axis',
        nodeIds: BAND_IDS,
        from: FROM,
        to: TO,
      }],
    })
    expect(locked.ok ? [] : locked.issues).toContainEqual(
      expect.objectContaining({
        code: 'part-locked',
        path: 'commands[0].nodeIds[2]',
        commandIndex: 0,
        field: 'nodeIds',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})

describe('live editor api rotate-around-point (N16)', () => {
  const identity = { x: 0, y: 0, z: 0, w: 1 }
  const yaw45 = {
    x: 0,
    y: Math.sin(Math.PI / 8),
    z: 0,
    w: Math.cos(Math.PI / 8),
  }

  function orbitFixture(): ProjectDocument {
    const mast = createPart({
      id: 'part-mast',
      name: 'Mast',
      parentGroupId: 'g-rot',
      transform: {
        position: { x: 2, y: 0, z: 0 }, rotation: identity,
        scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-mast' }),
    })
    const other = createPart({
      id: 'part-other',
      name: 'Other',
      transform: {
        position: { x: 9, y: 9, z: 9 }, rotation: identity,
        scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-other' }),
    })
    return createProject({
      id: 'project-orbit',
      name: 'Orbit',
      groups: [
        createGroup({
          id: 'g-rot', name: 'Rot', parentGroupId: null,
          transform: {
            position: { x: 5, y: 0, z: 0 }, rotation: yaw45,
            scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
          },
        }),
      ],
      parts: [mast, other],
    })
  }

  function spatialOf(api: LiveEditorApi, nodeId: string): SpatialInspectionResult {
    return api.inspectDetails({ kind: 'spatial', nodeId }) as SpatialInspectionResult
  }

  function orbitCommand(degrees: number, overrides: Record<string, unknown> = {}) {
    return {
      type: 'rotate-around-point',
      nodeId: 'part-mast',
      axis: { x: 0, y: 1, z: 0 },
      degrees,
      center: { x: 5, y: 0, z: 0 },
      ...overrides,
    }
  }

  function radiusFromHub(
    pivot: { x: number; y: number; z: number },
  ): number {
    return Math.hypot(pivot.x - 5, pivot.y, pivot.z)
  }

  it('orbits a mast about a remote hub: radius fixed, inverse restores, undo restores', () => {
    const start = orbitFixture()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })
    const before = spatialOf(api, 'part-mast')
    expect(radiusFromHub(before.worldPivot)).toBeCloseTo(2, 9)

    const orbited = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [orbitCommand(180)],
    })
    expect(orbited).toMatchObject({
      ok: true,
      revision: 1,
      affected: { partIds: ['part-mast'] },
    })
    const after = spatialOf(api, 'part-mast')
    // Ry180 about hub (5,0,0): radius still 2, pivot swung to the far side.
    expect(radiusFromHub(after.worldPivot)).toBeCloseTo(2, 9)
    expect(after.worldPivot.x).toBeCloseTo(10 - before.worldPivot.x, 9)
    expect(after.worldPivot.z).toBeCloseTo(-before.worldPivot.z, 9)
    expect(after.worldPivot.y).toBeCloseTo(0, 9)
    // Orientation orbited too: world rotation Ry45 * Ry180 premultiplied
    // gives Ry225, so basis.x = (cos225, 0, -sin225) = (-0.707, 0, 0.707).
    expect(after.basis.x!.x).toBeCloseTo(-Math.SQRT1_2, 9)
    expect(after.basis.x!.z).toBeCloseTo(Math.SQRT1_2, 9)

    const restored = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [orbitCommand(-180)],
    })
    expect(restored).toMatchObject({ ok: true, revision: 2 })
    const back = spatialOf(api, 'part-mast')
    expect(back.worldPivot.x).toBeCloseTo(before.worldPivot.x, 9)
    expect(back.worldPivot.y).toBeCloseTo(before.worldPivot.y, 9)
    expect(back.worldPivot.z).toBeCloseTo(before.worldPivot.z, 9)
    for (let i = 0; i < 16; i += 1) {
      expect(back.worldMatrix[i]).toBeCloseTo(before.worldMatrix[i], 9)
    }

    // Undo both orbits: the original document object comes back.
    expect(session.undo()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('360 degrees is a no-op and axis need not be normalized', () => {
    const start = orbitFixture()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })
    const noop = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [orbitCommand(360, { axis: { x: 0, y: 5, z: 0 } })],
    })
    expect(noop).toMatchObject({ ok: true, revision: 0 })
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects zero axis, non-finite degrees/center, unknown and locked targets atomically', () => {
    const start = orbitFixture()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({ lockedPartIds: ['part-mast'] }),
    })

    const zeroAxis = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [orbitCommand(90, { axis: { x: 0, y: 0, z: 0 } })],
    })
    expect(zeroAxis.ok ? [] : zeroAxis.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-axis',
        path: 'commands[0].axis',
        commandIndex: 0,
        field: 'axis',
      }),
    )

    const badDegrees = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [orbitCommand(Number.NaN)],
    })
    expect(badDegrees.ok ? [] : badDegrees.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-degrees',
        path: 'commands[0].degrees',
        commandIndex: 0,
        field: 'degrees',
      }),
    )

    const badCenter = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [orbitCommand(90, { center: { x: Number.POSITIVE_INFINITY, y: 0, z: 0 } })],
    })
    expect(badCenter.ok ? [] : badCenter.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-target',
        path: 'commands[0].center',
        commandIndex: 0,
        field: 'center',
      }),
    )

    const unknown = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [orbitCommand(90, { nodeId: 'part-missing' })],
    })
    expect(unknown.ok ? [] : unknown.issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-node',
        path: 'commands[0].nodeId',
        commandIndex: 0,
        field: 'nodeId',
      }),
    )

    const locked = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-part',
          partId: 'part-other',
          position: { x: 0, y: 0, z: 0 },
        },
        orbitCommand(90),
      ],
    })
    expect(locked.ok ? [] : locked.issues).toContainEqual(
      expect.objectContaining({
        code: 'part-locked',
        path: 'commands[1].nodeId',
        commandIndex: 1,
        field: 'nodeId',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})

describe('live editor api preview digest commit (V08)', () => {
  class DigestStubRenderer {
    outputColorSpace = ''
    setPixelRatio(): void {}
    setSize(): void {}
    setClearColor(): void {}
    setRenderTarget(): void {}
    clear(): void {}
    render(): void {}
    readRenderTargetPixels(
      _t: unknown, _x: number, _y: number, width: number, height: number, out: Uint8Array,
    ): void {
      for (let i = 0; i < width * height; i += 1) {
        const o = i * 4
        out[o] = 9; out[o + 1] = 9; out[o + 2] = 9; out[o + 3] = 255
      }
    }
    dispose(): void {}
    forceContextLoss(): void {}
  }

  function stubCanvas(): void {
    vi.stubGlobal('document', { createElement: () => ({}) })
  }

  afterEach(() => { vi.unstubAllGlobals() })

  function hingeFixture(): ProjectDocument {
    const door = createPart({
      id: 'part-door',
      name: 'Door',
      transform: {
        position: { x: 0, y: 1, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-door' }),
    })
    return createProject({
      id: 'project-digest',
      name: 'Digest',
      parts: [door],
    })
  }

  function hingeBatch(degrees: number, extra: Record<string, unknown> = {}) {
    const half = (degrees * Math.PI) / 360
    return {
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'transform-part',
        partId: 'part-door',
        rotation: { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) },
      }],
      ...extra,
    }
  }

  function digestApi(session: EditorSession) {
    return createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
      renderOptions: {
        rendererFactory: () => new DigestStubRenderer() as unknown as THREE.WebGLRenderer,
      },
    })
  }

  it('sha256 helper matches published test vectors', () => {
    expect(sha256HexDigest('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
    expect(sha256HexDigest('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
    expect(sha256HexDigest('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    )
  })

  it('preview digest commits the reviewed batch as one undo step', async () => {
    stubCanvas()
    const start = hingeFixture()
    const session = new EditorSession(start)
    const api = digestApi(session)

    const preview = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: hingeBatch(45),
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    const digest = preview.previewDigest
    expect(digest).toMatch(/^[0-9a-f]{64}$/)
    // Preview left the session untouched.
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)

    const committed = api.execute({
      ...hingeBatch(45),
      previewDigest: digest,
    })
    expect(committed).toMatchObject({ ok: true, revision: 1 })
    const door = findPart(session.document, 'part-door')
    expect(Math.abs(door.rotation.y)).toBeCloseTo(Math.sin(Math.PI / 8), 9)

    // Exactly one undo step returns the original document object.
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('digest is stable across label and key order, and rejects tampering atomically', async () => {
    stubCanvas()
    const start = hingeFixture()
    const session = new EditorSession(start)
    const api = digestApi(session)

    const first = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: { ...hingeBatch(45), label: 'first look' },
    })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const reordered = JSON.parse(
      '{"commands":[{"rotation":{"w":0.9238795325112867,"z":0,"y":0.3826834323650898,"x":0},"partId":"part-door","type":"transform-part"}],"baseRevision":0,"dslVersion":1,"label":"second look"}',
    ) as unknown
    const second = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: reordered,
    })
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.previewDigest).toBe(first.previewDigest)

    const tampered = api.execute({
      ...hingeBatch(90),
      previewDigest: first.previewDigest,
    })
    expect(tampered.ok ? [] : tampered.issues).toContainEqual(
      expect.objectContaining({
        code: 'digest-mismatch',
        path: 'previewDigest',
        commandIndex: null,
        field: 'previewDigest',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('intervening edits and project replacement invalidate the digest', async () => {
    stubCanvas()
    const start = hingeFixture()
    const session = new EditorSession(start)
    const api = digestApi(session)

    const preview = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: hingeBatch(45),
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    const digest = preview.previewDigest!

    // Intervening ordinary edit bumps the revision: stale wins.
    expect(api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'set-part',
        partId: 'part-door',
        name: 'Renamed door',
      }],
    })).toMatchObject({ ok: true, revision: 1 })
    const afterEdit = api.execute({ ...hingeBatch(45), previewDigest: digest })
    expect(afterEdit).toMatchObject({ ok: false, code: 'stale-revision' })

    // Replacement bumps generation (and revision): even repricing the
    // envelope onto the new revision cannot reuse the old digest.
    session.replaceDocument(hingeFixture())
    const afterReplace = api.execute({
      ...hingeBatch(45),
      baseRevision: session.revision,
      previewDigest: digest,
    })
    expect(afterReplace.ok ? [] : afterReplace.issues).toContainEqual(
      expect.objectContaining({
        code: 'digest-mismatch',
        path: 'previewDigest',
        field: 'previewDigest',
      }),
    )
  })

  it('rejects malformed previewDigest values at validation', () => {
    const session = new EditorSession(hingeFixture())
    const api = digestApi(session)
    const malformed = api.execute({
      ...hingeBatch(45),
      previewDigest: 'not-a-digest',
    })
    expect(malformed.ok ? [] : malformed.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-digest',
        path: 'previewDigest',
        field: 'previewDigest',
      }),
    )
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})

const DRAW: Rgba = [90, 80, 70, 255]
const IDENTITY_POSE = { x: 0, y: 0, z: 0, w: 1 }

function mixedPaintCommands(): Array<Record<string, unknown>> {
  return [
    { type: 'create-clip', clipId: 'clip-paint', name: 'Paint' },
    {
      type: 'set-key',
      clipId: 'clip-paint',
      nodeId: 'part-sign',
      frame: 0,
      position: { x: 0, y: 0, z: 0 },
      rotation: IDENTITY_POSE,
    },
    { type: 'make-face-paintable', faceId: 'face-sign-front' },
    { type: 'fill-face', faceId: 'face-sign-front', color: FILL },
    {
      type: 'draw-face-shape',
      faceId: 'face-sign-front',
      kind: 'line' as const,
      space: 'face' as const,
      start: { x: 0, y: 0 },
      end: { x: 1, y: 1 },
      color: DRAW,
    },
  ]
}

describe('live editor api set-part planner', () => {
  it('renames and recolours a 32-face solid sphere without a texture', () => {
    const sphere = createPrimitivePart({
      id: 'part-sphere',
      name: 'Sphere',
      kind: 'sphere',
    })
    expect(sphere.mesh.faces).toHaveLength(32)
    const start = createProject({
      id: 'project-sphere',
      name: 'Sphere study',
      parts: [sphere],
    })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const color: Rgba = [200, 100, 50, 128]

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'set-part',
          partId: 'part-sphere',
          name: 'Orb',
          baseColor: color,
        },
      ],
    })

    const faceIds = sphere.mesh.faces.map((face) => face.id)
    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: ['part-sphere'], faceIds },
      label: null,
    })
    expect(session.document.textures).toHaveLength(0)

    const part = findPart(session.document, 'part-sphere')
    expect(part.id).toBe('part-sphere')
    expect(part.name).toBe('Orb')
    expect(part.mesh.faces).toHaveLength(32)
    for (const face of part.mesh.faces) {
      expect(face.baseColor).toEqual(color)
      expect(face.textureId).toBeNull()
    }

    const inspection = api.inspect()
    expect(inspection.parts.find((node) => node.id === 'part-sphere')?.name).toBe(
      'Orb',
    )
    expect(inspection.faces.map((face) => face.baseColor)).toEqual(
      faceIds.map(() => color),
    )

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(findPart(session.document, 'part-sphere').name).toBe('Sphere')
    expect(session.canUndo).toBe(false)
  })

  it('keeps mapped faces and texture bytes untouched on a mixed part', () => {
    const { document, textureId } = importedDocument('face-mapped', [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 0, v: 1 },
    ])
    const part = document.parts[0]
    const mapped: MappedFace = {
      ...(part.mesh.faces[0] as MappedFace),
      baseColor: [7, 8, 9, 42],
    }
    const solid: SolidFace = {
      id: 'face-solid',
      vertexIds: ['v0', 'v1', 'v2'],
      baseColor: [10, 20, 30, 255],
      textureId: null,
      slot: null,
      uvs: null,
    }
    const faces: Face[] = [mapped, solid]
    const mixed = {
      ...document,
      parts: [
        {
          ...part,
          name: 'Mixed',
          mesh: { ...part.mesh, faces },
        },
      ],
    }
    const texture = findTexture(mixed, textureId)
    setTexel(texture.pixels, texture.width, 0, 0, [4, 5, 6, 200])
    const pixels = texture.pixels
    const bytes = Uint8Array.from(pixels)
    const session = new EditorSession(mixed)
    const api = createLiveEditorApi({ session })
    const color: Rgba = [200, 100, 50, 77]

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'set-part',
          partId: part.id,
          name: 'Painted Mixed',
          baseColor: color,
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: [part.id], faceIds: ['face-solid'] },
      label: null,
    })

    const nextPart = findPart(session.document, part.id)
    expect(nextPart.name).toBe('Painted Mixed')
    const nextFaces = nextPart.mesh.faces
    expect(nextFaces[0]).toBe(mapped)
    expect(nextFaces[0]).toMatchObject({
      id: 'face-mapped',
      baseColor: [7, 8, 9, 42],
      textureId,
      slot: 0,
      uvs: mapped.uvs,
    })
    expect(nextFaces[1]).toMatchObject({
      id: 'face-solid',
      baseColor: color,
      textureId: null,
    })
    expect(session.document.textures).toBe(mixed.textures)
    expect(findTexture(session.document, textureId).pixels).toBe(pixels)
    expect(findTexture(session.document, textureId).pixels).toEqual(bytes)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(mixed)
  })

  it('treats identical name and colour updates as no-ops', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'set-part',
          partId: 'part-sign',
          name: 'Sign',
          baseColor: [240, 210, 80, 255],
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 0,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rolls back a prior set-part when a later target is unknown', () => {
    const sphere = createPrimitivePart({
      id: 'part-sphere',
      name: 'Sphere',
      kind: 'sphere',
    })
    const start = createProject({
      id: 'project-rollback',
      name: 'Rollback',
      parts: [sphere],
    })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'set-part',
          partId: 'part-sphere',
          name: 'Orb',
          baseColor: [1, 2, 3, 255],
        },
        {
          type: 'set-part',
          partId: 'part-missing',
          name: 'Ghost',
        },
      ],
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'unknown-part',
          path: 'commands[1].partId',
          commandIndex: 1,
          field: 'partId',
        }),
      ],
    })
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})

describe('live editor api paint planner', () => {
  it('commits animation, allocation, fill and face drawing as one undo step', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      label: 'paint the hinge',
      commands: mixedPaintCommands(),
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: [],
        faceIds: ['face-sign-front'],
        clipIds: ['clip-paint'],
        textureIds: ['project-atlas'],
      },
      label: 'paint the hinge',
    })

    const clip = session.document.clips[0]
    expect(clip.id).toBe('clip-paint')
    expect(clipFrames(session.document, 'clip-paint')).toEqual([0])

    const face = findPart(session.document, 'part-sign').mesh
      .faces[0] as MappedFace
    expect(face.textureId).toBe('project-atlas')
    expect(face.slot).toBe(0)
    // Allocation keeps the solid face colour; only the mapping changes.
    expect(face.baseColor).toEqual([240, 210, 80, 255])
    expect(face.uvs).toHaveLength(face.vertexIds.length)

    const atlas = findTexture(session.document, 'project-atlas')
    expect(hasColor(atlas.pixels, FILL)).toBe(true)
    expect(hasColor(atlas.pixels, DRAW)).toBe(true)
    const committedPixels = Uint8Array.from(atlas.pixels)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(2)
    expect(session.canUndo).toBe(false)
    expect(session.document.clips).toEqual([])
    expect(
      (findPart(session.document, 'part-sign').mesh.faces[0] as MappedFace)
        .textureId,
    ).toBeNull()
    expect(session.document.textures).toHaveLength(1)
    expect(session.document.textures[0].pixels).not.toEqual(committedPixels)
  })

  it('rolls back a mixed paint batch whose final endpoint is off-image', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const commands = mixedPaintCommands()
    commands[4] = {
      type: 'draw-face-shape',
      faceId: 'face-sign-front',
      kind: 'line',
      start: { x: 0, y: 0 },
      end: { x: 256, y: 0 },
      color: DRAW,
    }

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands,
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'invalid-pixel-coordinate',
          path: 'commands[4].end.x',
          commandIndex: 4,
          field: 'end',
        }),
      ],
    })
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document.textures).toHaveLength(1)
    expect(session.document.clips).toEqual([])
  })

  it('leaves an existing imported mapping alone for make-face-paintable', () => {
    const { document, textureId } = importedDocument('face-imported', [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 0, v: 1 },
    ])
    const imported = findTexture(document, textureId)
    const pixels = imported.pixels
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'make-face-paintable', faceId: 'face-imported' }],
    })

    expect(result).toEqual({
      ok: true,
      revision: 0,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    expect(session.document).toBe(document)
    expect(findTexture(session.document, textureId).pixels).toBe(pixels)
    const face = findPart(session.document, 'part-a').mesh.faces[0] as MappedFace
    expect(face.textureId).toBe(textureId)
    expect(face.slot).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('draws a rectangle in image space and clips it to the atlas slot', () => {
    const { document, slot, textureId } = clippingDocument()
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'draw-face-shape',
          faceId: 'face-a',
          kind: 'rectangle',
          start: { x: 96, y: 0 },
          end: { x: 127, y: 19 },
          color: DRAW,
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: [],
        faceIds: ['face-a'],
        textureIds: [textureId],
      },
      label: null,
    })

    const texture = findTexture(session.document, textureId)
    const texel = (x: number, y: number) =>
      Array.from(texture.pixels.slice((y * PAINT_PAGE_WIDTH + x) * 4, (y * PAINT_PAGE_WIDTH + x) * 4 + 4))
    expect(texel(96, 0)).toEqual([...DRAW])
    expect(texel(127, 19)).toEqual([...DRAW])
    expect(texel(96, 19)).toEqual([...DRAW])
    expect(texel(127, 0)).toEqual([...DRAW])
    // The polygon spills into the next slot, but the slot window clips it.
    expect(texel(128, 0)).toEqual([0, 0, 0, 0])
    expect(texel(95, 0)).toEqual([0, 0, 0, 0])
    const face = findPart(session.document, 'part-a').mesh.faces[0]
    expect(face.baseColor).toEqual([1, 2, 3, 255])
    expect(session.document.parts).toBe(document.parts)
    expect(slot).toBe(3)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(document)
    expect(findTexture(session.document, textureId).pixels).toBe(
      findTexture(document, textureId).pixels,
    )
  })

  it('draws a filled rectangle in image space and clips it to the atlas slot', () => {
    const { document, textureId } = clippingDocument()
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'draw-face-shape',
          faceId: 'face-a',
          kind: 'filled-rectangle',
          start: { x: 96, y: 0 },
          end: { x: 160, y: 19 },
          color: DRAW,
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: [],
        faceIds: ['face-a'],
        textureIds: [textureId],
      },
      label: null,
    })

    const texture = findTexture(session.document, textureId)
    const texel = (x: number, y: number) =>
      Array.from(texture.pixels.slice((y * PAINT_PAGE_WIDTH + x) * 4, (y * PAINT_PAGE_WIDTH + x) * 4 + 4))
    expect(texel(96, 0)).toEqual([...DRAW])
    expect(texel(127, 19)).toEqual([...DRAW])
    expect(texel(110, 10)).toEqual([...DRAW])
    // The shape spills into the next slot, but the slot window clips it.
    expect(texel(128, 0)).toEqual([0, 0, 0, 0])
    expect(texel(95, 0)).toEqual([0, 0, 0, 0])
    expect(texel(127, 20)).toEqual([...BG])
  })

  it('draws a single-texel filled ellipse through face space', () => {
    const { document, textureId } = clippingDocument()
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    expect(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'draw-face-shape',
            faceId: 'face-a',
            kind: 'filled-ellipse',
            space: 'face',
            start: { x: 0.5, y: 0.5 },
            end: { x: 0.5, y: 0.5 },
            color: DRAW,
          },
        ],
      }),
    ).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: [],
        faceIds: ['face-a'],
        textureIds: [textureId],
      },
      label: null,
    })

    const texture = findTexture(session.document, textureId)
    const texel = (x: number, y: number) =>
      Array.from(texture.pixels.slice((y * PAINT_PAGE_WIDTH + x) * 4, (y * PAINT_PAGE_WIDTH + x) * 4 + 4))
    // paintBounds are 32 x 20, so 0.5 maps to texel (112, 10).
    expect(texel(112, 10)).toEqual([...DRAW])
    expect(texel(111, 10)).toEqual([...BG])
    expect(texel(112, 9)).toEqual([...BG])
  })

  it('projects face-space endpoints onto a nonzero atlas slot', () => {
    const { document, textureId } = clippingDocument()
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'draw-face-shape',
          faceId: 'face-a',
          kind: 'line',
          space: 'face',
          start: { x: 0, y: 0 },
          end: { x: 1, y: 1 },
          color: FILL,
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: [],
        faceIds: ['face-a'],
        textureIds: [textureId],
      },
      label: null,
    })

    const texture = findTexture(session.document, textureId)
    const texel = (x: number, y: number) =>
      Array.from(texture.pixels.slice((y * PAINT_PAGE_WIDTH + x) * 4, (y * PAINT_PAGE_WIDTH + x) * 4 + 4))
    // The slot's paintBounds start at x = 96, y = 0 and are 32 x 20 texels.
    expect(texel(96, 0)).toEqual([...FILL])
    expect(texel(127, 19)).toEqual([...FILL])
    expect(texel(128, 0)).toEqual([0, 0, 0, 0])
  })

  it('maps a one-texel face-space dimension to its sole texel', () => {
    const { document, textureId } = importedDocument(
      'face-tiny',
      [
        { u: 4.2 / 8, v: 4.2 / 8 },
        { u: 4.8 / 8, v: 4.2 / 8 },
        { u: 4.2 / 8, v: 4.8 / 8 },
      ],
      8,
      8,
    )
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    expect(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'draw-face-shape',
            faceId: 'face-tiny',
            kind: 'rectangle',
            space: 'face',
            start: { x: 0, y: 0 },
            end: { x: 1, y: 1 },
            color: DRAW,
          },
        ],
      }),
    ).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: [],
        faceIds: ['face-tiny'],
        textureIds: [textureId],
      },
      label: null,
    })

    const texture = findTexture(session.document, textureId)
    const texel = (x: number, y: number) =>
      Array.from(texture.pixels.slice((y * 8 + x) * 4, (y * 8 + x) * 4 + 4))
    expect(texel(4, 4)).toEqual([...DRAW])
    expect(texel(3, 4)).toEqual([0, 0, 0, 0])
    expect(texel(5, 4)).toEqual([0, 0, 0, 0])
  })

  it('treats identical-colour and empty-intersection draws as no-ops', () => {
    const { document } = clippingDocument()
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    const same = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'draw-face-shape',
          faceId: 'face-a',
          kind: 'line',
          start: { x: 96, y: 0 },
          end: { x: 96, y: 0 },
          color: BG,
        },
      ],
    })
    expect(same).toEqual({
      ok: true,
      revision: 0,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    expect(session.document).toBe(document)

    const offImage = importedDocument('face-off', [
      { u: 20.5 / 16, v: 20.5 / 16 },
      { u: 24.5 / 16, v: 20.5 / 16 },
      { u: 20.5 / 16, v: 24.5 / 16 },
    ], 16, 16)
    const offSession = new EditorSession(offImage.document)
    const offApi = createLiveEditorApi({ session: offSession })

    const empty = offApi.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'draw-face-shape',
          faceId: 'face-off',
          kind: 'line',
          space: 'face',
          start: { x: 0, y: 0 },
          end: { x: 1, y: 1 },
          color: DRAW,
        },
      ],
    })
    expect(empty).toEqual({
      ok: true,
      revision: 0,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    expect(offSession.document).toBe(offImage.document)
    expect(offSession.canUndo).toBe(false)
  })

  it('maps an allocation failure to paint-allocation-failed on the face', () => {
    const flat = createProject({
      id: 'project-flat',
      name: 'Flat',
      parts: [
        createPart({
          id: 'part-flat',
          name: 'Flat',
          mesh: {
            vertices: [
              { id: 'v0', position: { x: 0, y: 0, z: 0 } },
              { id: 'v1', position: { x: 1, y: 0, z: 0 } },
              { id: 'v2', position: { x: 2, y: 0, z: 0 } },
            ],
            faces: [
              {
                id: 'face-flat',
                vertexIds: ['v0', 'v1', 'v2'],
                baseColor: [1, 2, 3, 255],
                textureId: null,
                slot: null,
                uvs: null,
              },
            ],
          },
        }),
      ],
    })
    const session = new EditorSession(flat)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'make-face-paintable', faceId: 'face-flat' }],
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'paint-allocation-failed',
          path: 'commands[0].faceId',
          commandIndex: 0,
          field: 'faceId',
        }),
      ],
    })
    if (!result.ok) {
      expect(result.issues[0].message).not.toMatch(/degenerate/i)
    }
    expect(session.document).toBe(flat)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('uses the generic edit-failed boundary for unexpected allocator errors', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    vi.mocked(allocateUv).mockImplementationOnce(() => {
      throw new RangeError('internal projection exploded')
    })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'make-face-paintable', faceId: 'face-sign-front' }],
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'edit-failed',
          path: '$',
          commandIndex: null,
          field: '$',
        }),
      ],
    })
    if (!result.ok) {
      expect(result.issues[0].message).not.toContain('internal projection')
    }
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('uses the generic edit-failed boundary for a missing allocation result', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    vi.mocked(allocateUv).mockImplementationOnce(() => ({
      document: start,
      allocations: [],
    }))

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'make-face-paintable', faceId: 'face-sign-front' }],
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'edit-failed',
          path: '$',
          commandIndex: null,
          field: '$',
        }),
      ],
    })
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('reports a draw on an unmapped face target', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'draw-face-shape',
          faceId: 'face-sign-front',
          kind: 'line',
          start: { x: 0, y: 0 },
          end: { x: 1, y: 1 },
          color: DRAW,
        },
      ],
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      issues: [
        expect.objectContaining({
          code: 'unmapped-face',
          path: 'commands[0].faceId',
          field: 'faceId',
          message: expect.stringContaining('make-face-paintable'),
        }),
      ],
    })
    const message =
      !result.ok && result.code === 'invalid-batch'
        ? result.issues[0]?.message
        : undefined
    expect(message).toContain('face-sign-front')
    expect(message).toContain('"type":"make-face-paintable"')
    const mapped = api.inspect().faces.find(
      (face) => face.id === 'face-sign-front',
    )
    expect(mapped?.paintable).toBe(false)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })
})

describe('live editor api empty-scene creation', () => {
  function emptyProject(): ProjectDocument {
    return createProject({ id: 'project-empty', name: 'Empty' })
  }

  it('creates and places a primitive from revision zero as one undo step', () => {
    const start = emptyProject()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    expect(api.inspect()).toMatchObject({
      revision: 0,
      parts: [],
      faces: [],
    })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      label: 'Add and place a box',
      commands: [
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 1, y: 0.5, z: -2 },
        },
        {
          type: 'transform-part',
          partId: 'part-box-r0-0',
          rotation: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 },
          scale: { x: 2, y: 1, z: 0.5 },
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: ['part-box-r0-0'], faceIds: [] },
      label: 'Add and place a box',
    })

    expect(session.revision).toBe(1)
    expect(session.document.parts).toHaveLength(1)
    const created = findPart(session.document, 'part-box-r0-0')
    expect(created).toMatchObject({
      name: 'Box',
      parentGroupId: null,
      position: { x: 1, y: 0.5, z: -2 },
      rotation: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 },
      scale: { x: 2, y: 1, z: 0.5 },
      pivot: { x: 0, y: 0, z: 0 },
    })
    expect(created.mesh.vertices).toHaveLength(8)
    expect(created.mesh.faces).toHaveLength(6)
    expect(created.mesh.faces[0].baseColor).toEqual([200, 200, 200, 255])
    expect(created.mesh.vertices[0].id).toBe('part-box-r0-0-vertex-0')
    expect(created.mesh.faces[0].id).toBe('part-box-r0-0-face-bottom')

    const after = api.inspect()
    expect(after.revision).toBe(1)
    const inspected = after.parts.find((part) => part.id === 'part-box-r0-0')
    expect(inspected?.bounds).toEqual({
      min: { x: -0.5, y: -0.5, z: -0.5 },
      max: { x: 0.5, y: 0.5, z: 0.5 },
    })
    expect(after.faces.map((face) => face.id)).toContain(
      'part-box-r0-0-face-bottom',
    )

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(2)
    expect(session.canUndo).toBe(false)

    expect(
      session.apply((document) => ({ ...document, name: 'Started again' })),
    ).toBe(true)
    expect(session.revision).toBe(3)
    expect(session.document.name).toBe('Started again')
  })

  it('creates a named coloured primitive inside a same-batch group', () => {
    const start = emptyProject()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      label: 'Build a weevil thorax',
      commands: [
        { type: 'create-group', groupId: 'group-body', name: 'Body' },
        {
          type: 'add-part',
          primitive: 'sphere',
          position: { x: 0, y: 1, z: -2 },
          rotation: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 },
          scale: { x: 2, y: 1, z: 0.5 },
          name: 'Thorax',
          baseColor: [18, 52, 86, 255],
          parentGroupId: 'group-body',
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: ['part-sphere-r0-1'],
        faceIds: [],
        groupIds: ['group-body'],
      },
      label: 'Build a weevil thorax',
    })

    const created = findPart(session.document, 'part-sphere-r0-1')
    expect(created).toMatchObject({
      name: 'Thorax',
      parentGroupId: 'group-body',
      position: { x: 0, y: 1, z: -2 },
      rotation: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 },
      scale: { x: 2, y: 1, z: 0.5 },
      pivot: { x: 0, y: 0, z: 0 },
    })
    expect(created.mesh.faces.length).toBeGreaterThan(0)
    for (const face of created.mesh.faces) {
      expect(face).toMatchObject({
        baseColor: [18, 52, 86, 255],
        textureId: null,
        slot: null,
        uvs: null,
      })
    }
    expect(session.document.textures).toEqual([])

    const inspected = api.inspect()
    expect(inspected.parts).toContainEqual(
      expect.objectContaining({
        id: 'part-sphere-r0-1',
        name: 'Thorax',
        parentGroupId: 'group-body',
      }),
    )
    expect(inspected.faces).toContainEqual(
      expect.objectContaining({
        partId: 'part-sphere-r0-1',
        baseColor: [18, 52, 86, 255],
        textureId: null,
      }),
    )

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('creates a part at a caller-supplied partId and transforms it in the same batch', () => {
    const start = emptyProject()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      label: 'Named hull',
      commands: [
        {
          type: 'add-part',
          partId: 'hull-main',
          primitive: 'box',
          position: { x: 1, y: 0.5, z: -2 },
          name: 'Hull',
        },
        {
          type: 'transform-part',
          partId: 'hull-main',
          position: { x: 3, y: 0.5, z: -2 },
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: ['hull-main'], faceIds: [] },
      label: 'Named hull',
    })
    const created = findPart(session.document, 'hull-main')
    expect(created).toMatchObject({
      name: 'Hull',
      position: { x: 3, y: 0.5, z: -2 },
    })
    expect(created.mesh.vertices[0].id).toBe('hull-main-vertex-0')
    expect(created.mesh.faces[0].id).toBe('hull-main-face-bottom')

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('omitted partId keeps the generated legacy ids', () => {
    const start = emptyProject()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 1, y: 0.5, z: -2 },
        },
      ],
    })

    expect(result).toMatchObject({ ok: true, revision: 1 })
    const created = findPart(session.document, 'part-box-r0-0')
    expect(created.mesh.vertices[0].id).toBe('part-box-r0-0-vertex-0')
    expect(created.mesh.faces[0].id).toBe('part-box-r0-0-face-bottom')
  })

  it('rejects caller partIds colliding with parts or groups, rolling back the batch', () => {
    const start = createProject({
      id: 'project-taken',
      name: 'Taken',
      parts: [createPart({ id: 'taken-part', name: 'Taken part' })],
    })
    const collidesWithPart = new EditorSession(start)
    const partApi = createLiveEditorApi({ session: collidesWithPart })
    const partResult = partApi.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 0, y: 0, z: 0 },
        },
        {
          type: 'add-part',
          partId: 'taken-part',
          primitive: 'sphere',
          position: { x: 2, y: 0, z: 0 },
        },
      ],
    })
    expect(partResult.ok ? [] : partResult.issues).toContainEqual(
      expect.objectContaining({
        code: 'duplicate-id',
        path: 'commands[1].partId',
        commandIndex: 1,
        field: 'partId',
      }),
    )
    expect(collidesWithPart.document).toBe(start)
    expect(collidesWithPart.revision).toBe(0)
    expect(collidesWithPart.canUndo).toBe(false)

    const groupStart = emptyProject()
    const collidesWithGroup = new EditorSession(groupStart)
    const groupApi = createLiveEditorApi({ session: collidesWithGroup })
    const groupResult = groupApi.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'create-group', groupId: 'shared-id', name: 'Shared' },
        {
          type: 'add-part',
          partId: 'shared-id',
          primitive: 'box',
          position: { x: 0, y: 0, z: 0 },
        },
      ],
    })
    expect(groupResult.ok ? [] : groupResult.issues).toContainEqual(
      expect.objectContaining({
        code: 'duplicate-id',
        path: 'commands[1].partId',
        commandIndex: 1,
        field: 'partId',
      }),
    )
    expect(collidesWithGroup.document).toBe(groupStart)
    expect(collidesWithGroup.revision).toBe(0)
    expect(collidesWithGroup.canUndo).toBe(false)

    const repeatedStart = emptyProject()
    const repeated = new EditorSession(repeatedStart)
    const repeatedApi = createLiveEditorApi({ session: repeated })
    const repeatedResult = repeatedApi.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'add-part',
          partId: 'hull-twice',
          primitive: 'box',
          position: { x: 0, y: 0, z: 0 },
        },
        {
          type: 'add-part',
          partId: 'hull-twice',
          primitive: 'sphere',
          position: { x: 2, y: 0, z: 0 },
        },
      ],
    })
    expect(repeatedResult.ok ? [] : repeatedResult.issues).toContainEqual(
      expect.objectContaining({
        code: 'duplicate-id',
        path: 'commands[1].partId',
        commandIndex: 1,
        field: 'partId',
      }),
    )
    expect(repeated.document).toBe(repeatedStart)
    expect(repeated.revision).toBe(0)
  })

  it('rejects malformed caller partIds atomically', () => {
    const start = emptyProject()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    for (const partId of ['', 'bad id!', '-leading-dash', 'x'.repeat(129), 7]) {
      const result = api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'add-part',
            partId,
            primitive: 'box',
            position: { x: 0, y: 0, z: 0 },
          },
        ],
      })
      expect(result).toMatchObject({ ok: false, code: 'invalid-batch', revision: 0 })
      expect(result.ok ? [] : result.issues).toContainEqual(
        expect.objectContaining({
          code: 'invalid-id',
          path: 'commands[0].partId',
          commandIndex: 0,
          field: 'partId',
        }),
      )
      expect(session.document).toBe(start)
      expect(session.revision).toBe(0)
      expect(session.canUndo).toBe(false)
    }
  })

  it.each([8, 16, 32] as const)(
    'creates a %i-sided tube, cylinder and sphere from add-part segments',
    (segments) => {
      for (const primitive of ['cylinder', 'tube', 'sphere'] as const) {
        const start = emptyProject()
        const session = new EditorSession(start)
        const api = createLiveEditorApi({ session })
        const result = api.execute({
          dslVersion: 1,
          baseRevision: 0,
          commands: [
            {
              type: 'add-part',
              primitive,
              position: { x: 0, y: 0.5, z: 0 },
              segments,
            },
          ],
        })
        expect(result.ok, primitive).toBe(true)
        const part = session.document.parts[0]
        const triangles = part.mesh.faces.reduce(
          (total, face) => total + Math.max(0, face.vertexIds.length - 2),
          0,
        )
        if (primitive === 'cylinder') {
          expect(part.mesh.vertices).toHaveLength(segments * 2)
          expect(triangles).toBe(segments * 4 - 4)
        } else if (primitive === 'tube') {
          expect(part.mesh.vertices).toHaveLength(segments * 4)
          expect(part.mesh.faces).toHaveLength(segments * 4)
          expect(triangles).toBe(segments * 8)
        } else {
          const rings = segments / 2 - 1
          expect(part.mesh.vertices).toHaveLength(2 + segments * rings)
          expect(triangles).toBe(segments * rings * 2)
        }
        expect(session.revision).toBe(1)
      }
    },
  )

  it('creates a smooth-shaded tube from add-part smoothShading', () => {
    const session = new EditorSession(emptyProject())
    const api = createLiveEditorApi({ session })

    const created = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'add-part',
          primitive: 'tube',
          position: { x: 0, y: 0.5, z: 0 },
          segments: 32,
          smoothShading: true,
          name: 'Pipe',
        },
      ],
    })
    expect(created).toMatchObject({ ok: true, revision: 1 })
    const part = findPart(session.document, 'part-tube-r0-0')
    const smooth = part.mesh.faces.filter((face) => face.smoothShading === true)
    expect(smooth).toHaveLength(64)
    expect(
      smooth.every(
        (face) =>
          face.id.includes('-face-outer-side-') ||
          face.id.includes('-face-inner-side-'),
      ),
    ).toBe(true)
    for (const rim of part.mesh.faces.filter((face) => face.id.includes('-cap-'))) {
      expect('smoothShading' in rim).toBe(false)
    }

    // A non-round pairing rolls the whole batch back.
    const rejected = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 0, y: 0.5, z: 0 },
          smoothShading: true,
        },
      ],
    })
    expect(rejected).toMatchObject({ ok: false, revision: 1 })
    if (!rejected.ok) {
      expect(rejected.issues).toContainEqual(
        expect.objectContaining({
          code: 'invalid-smooth-shading',
          path: 'commands[0].smoothShading',
        }),
      )
    }
    expect(session.document.parts).toHaveLength(1)
  })

  it('creates and paints a 32-sided tube with an open bore', () => {
    const start = emptyProject()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const created = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'add-part',
          primitive: 'tube',
          position: { x: 0, y: 0.5, z: 0 },
          segments: 32,
          name: 'Pipe',
        },
      ],
    })
    expect(created).toMatchObject({
      ok: true,
      revision: 1,
      affected: { partIds: ['part-tube-r0-0'] },
    })
    const part = findPart(session.document, 'part-tube-r0-0')
    expect(part.mesh.faces).toHaveLength(128)
    const positions = new Map(
      part.mesh.vertices.map((vertex) => [vertex.id, vertex.position]),
    )
    for (const vertex of part.mesh.vertices) {
      expect(Math.hypot(vertex.position.x, vertex.position.z)).toBeGreaterThan(
        0,
      )
    }

    const innerFaceId = 'part-tube-r0-0-face-inner-side-0'
    const painted = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [
        { type: 'make-face-paintable', faceId: innerFaceId },
        {
          type: 'fill-face',
          faceId: innerFaceId,
          color: [20, 180, 90, 255],
        },
      ],
    })
    expect(painted).toMatchObject({ ok: true, revision: 2 })
    const paintedPart = findPart(session.document, 'part-tube-r0-0')
    const paintedFace = paintedPart.mesh.faces.find(
      (face) => face.id === innerFaceId,
    )!
    expect(paintedFace.textureId).not.toBeNull()
    expect(paintedFace.uvs).not.toBeNull()
    let paintedTexels = 0
    for (const texture of session.document.textures) {
      for (let i = 0; i < texture.pixels.length; i += 4) {
        if (
          texture.pixels[i] === 20 &&
          texture.pixels[i + 1] === 180 &&
          texture.pixels[i + 2] === 90
        ) {
          paintedTexels += 1
        }
      }
    }
    expect(paintedTexels).toBeGreaterThan(0)
    // Bore remains open: every painted-part vertex stays off the axis.
    for (const face of paintedPart.mesh.faces) {
      for (const vertexId of face.vertexIds) {
        const position = positions.get(vertexId)!
        expect(Math.hypot(position.x, position.z)).toBeGreaterThan(0.3)
      }
    }
  })

  it('rejects invalid add-part segments atomically', () => {
    const start = emptyProject()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    for (const command of [
      {
        type: 'add-part',
        primitive: 'tube',
        position: { x: 0, y: 0, z: 0 },
        segments: 12,
      },
      {
        type: 'add-part',
        primitive: 'box',
        position: { x: 0, y: 0, z: 0 },
        segments: 32,
      },
    ]) {
      const result = api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [command],
      })
      expect(result).toMatchObject({
        ok: false,
        code: 'invalid-batch',
        revision: 0,
      })
      expect(result.ok ? [] : result.issues).toContainEqual(
        expect.objectContaining({
          code: 'invalid-segments',
          path: 'commands[0].segments',
          commandIndex: 0,
          field: 'segments',
        }),
      )
      expect(session.document).toBe(start)
      expect(session.revision).toBe(0)
      expect(session.canUndo).toBe(false)
    }

    // A valid first command does not partially apply when a later
    // command carries invalid segments.
    const mixed = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 0, y: 0, z: 0 },
        },
        {
          type: 'add-part',
          primitive: 'sphere',
          position: { x: 0, y: 0, z: 0 },
          segments: 64,
        },
      ],
    })
    expect(mixed.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
  })

  it('rejects unknown and wrong-kind add-part parents atomically', () => {
    const start = createProject({
      id: 'project-parents',
      name: 'Parents',
      parts: [createPart({ id: 'part-parent', name: 'Parent' })],
    })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const unknown = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 0, y: 0, z: 0 },
          parentGroupId: 'group-missing',
        },
      ],
    })
    expect(unknown.ok ? [] : unknown.issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-group',
        path: 'commands[0].parentGroupId',
        commandIndex: 0,
        field: 'parentGroupId',
      }),
    )

    const wrongKind = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 0, y: 0, z: 0 },
          parentGroupId: 'part-parent',
        },
      ],
    })
    expect(wrongKind.ok ? [] : wrongKind.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-parent',
        path: 'commands[0].parentGroupId',
        commandIndex: 0,
        field: 'parentGroupId',
      }),
    )

    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('resolves deterministic generated ids around existing nodes', () => {
    const start = createProject({
      id: 'project-existing',
      name: 'Existing',
      parts: [
        createPart({ id: 'part-box-r0-0', name: 'Preexisting box' }),
      ],
    })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 0, y: 0, z: 0 },
        },
      ],
    })

    expect(result).toMatchObject({
      ok: true,
      revision: 1,
      affected: { partIds: ['part-box-r0-0-1'] },
    })
    expect(session.document.parts.map((part) => part.id)).toEqual([
      'part-box-r0-0',
      'part-box-r0-0-1',
    ])
  })

  it('rejects a stale add batch without mutating the empty scene', () => {
    const start = emptyProject()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    expect(
      api.execute({
        dslVersion: 1,
        baseRevision: 1,
        commands: [
          {
            type: 'add-part',
            primitive: 'plane',
            position: { x: 0, y: 0, z: 0 },
          },
        ],
      }),
    ).toEqual({
      ok: false,
      code: 'stale-revision',
      revision: 0,
      issues: [],
    })
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rejects unknown primitives and invalid transforms atomically', () => {
    const start = emptyProject()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const unknown = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'add-part',
          primitive: 'dodecahedron',
          position: { x: 0, y: 0, z: 0 },
        },
      ],
    })
    expect(unknown).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'unknown-primitive',
          path: 'commands[0].primitive',
          commandIndex: 0,
          field: 'primitive',
        }),
      ],
    })

    const invalid = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 0, y: 0, z: 0 },
        },
        {
          type: 'transform-part',
          partId: 'part-box-r0-0',
          scale: { x: 1, y: 0, z: 1 },
        },
      ],
    })
    expect(invalid).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'invalid-transform',
          path: 'commands[1].scale.y',
          commandIndex: 1,
          field: 'scale',
        }),
      ],
    })

    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rejects a batch whose later transform targets a missing part', () => {
    const start = emptyProject()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'add-part',
          primitive: 'cylinder',
          position: { x: 0, y: 0.5, z: 0 },
        },
        {
          type: 'transform-part',
          partId: 'part-missing',
          position: { x: 5, y: 0, z: 0 },
        },
      ],
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'unknown-part',
          path: 'commands[1].partId',
          commandIndex: 1,
          field: 'partId',
        }),
      ],
    })
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('transforms an existing part without touching its mesh or pivot', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const original = findPart(start, 'part-sign')

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-part',
          partId: 'part-sign',
          position: { x: 2, y: 3, z: 4 },
          rotation: { x: 0, y: 2, z: 0, w: 2 },
          scale: { x: 2, y: 2, z: 2 },
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: ['part-sign'], faceIds: [] },
      label: null,
    })
    const transformed = findPart(session.document, 'part-sign')
    expect(transformed.position).toEqual({ x: 2, y: 3, z: 4 })
    expect(transformed.rotation.x).toBe(0)
    expect(transformed.rotation.y).toBeCloseTo(Math.SQRT1_2, 12)
    expect(transformed.rotation.z).toBe(0)
    expect(transformed.rotation.w).toBeCloseTo(Math.SQRT1_2, 12)
    expect(transformed.scale).toEqual({ x: 2, y: 2, z: 2 })
    expect(transformed.pivot).toEqual(original.pivot)
    expect(transformed.mesh).toBe(original.mesh)
  })
})

const IDENTITY_ROTATION = { x: 0, y: 0, z: 0, w: 1 }

function clipFrames(document: ProjectDocument, clipId: string): number[] {
  const clip = document.clips.find((candidate) => candidate.id === clipId)
  const track = clip?.tracks.find((candidate) => candidate.nodeId === 'part-sign')
  return track?.keys.map((key) => key.frame) ?? []
}

function seedAnimation(): {
  session: EditorSession
  api: ReturnType<typeof createLiveEditorApi>
} {
  const session = new EditorSession(createSampleDocument())
  const api = createLiveEditorApi({ session })
  const result = api.execute({
    dslVersion: 1,
    baseRevision: 0,
    commands: [
      { type: 'create-clip', clipId: 'clip-a', name: 'A', endFrame: 24 },
      {
        type: 'set-key',
        clipId: 'clip-a',
        nodeId: 'part-sign',
        frame: 0,
        position: { x: 1, y: 0, z: 0 },
        rotation: IDENTITY_ROTATION,
      },
      {
        type: 'set-key',
        clipId: 'clip-a',
        nodeId: 'part-sign',
        frame: 12,
        position: { x: 2, y: 0, z: 0 },
        rotation: IDENTITY_ROTATION,
      },
      {
        type: 'set-key',
        clipId: 'clip-a',
        nodeId: 'part-sign',
        frame: 24,
        position: { x: 3, y: 0, z: 0 },
        rotation: IDENTITY_ROTATION,
      },
      {
        type: 'set-key',
        clipId: 'clip-a',
        nodeId: 'group-building',
        frame: 0,
        position: { x: 0, y: 0, z: 0 },
        rotation: IDENTITY_ROTATION,
      },
    ],
  })
  if (!result.ok) {
    throw new Error('expected the animation seed batch to succeed')
  }
  return { session, api }
}

describe('live editor api animation planner', () => {
  it('creates a clip and keys parts and groups in one batch with defaults', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'create-clip', clipId: 'clip-wave', name: 'Wave' },
        {
          type: 'set-key',
          clipId: 'clip-wave',
          nodeId: 'part-sign',
          frame: 12,
          position: { x: 1, y: 2, z: 3 },
          rotation: IDENTITY_ROTATION,
        },
        {
          type: 'set-key',
          clipId: 'clip-wave',
          nodeId: 'part-sign',
          frame: 0,
          position: { x: 0, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
        {
          type: 'set-key',
          clipId: 'clip-wave',
          nodeId: 'part-sign',
          frame: 24,
          position: { x: 2, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
        {
          type: 'set-key',
          clipId: 'clip-wave',
          nodeId: 'group-building',
          frame: 0,
          position: { x: 0, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: [],
        faceIds: [],
        clipIds: ['clip-wave'],
      },
      label: null,
    })

    const clip = session.document.clips[0]
    expect(clip).toMatchObject({
      id: 'clip-wave',
      name: 'Wave',
      endFrame: 24,
      loop: false,
    })
    expect(clip.tracks.map((track) => track.nodeId)).toEqual([
      'part-sign',
      'group-building',
    ])
    expect(clipFrames(session.document, 'clip-wave')).toEqual([0, 12, 24])
    // Animation edits only change the clip, never the target's rest transform.
    expect(findPart(session.document, 'part-sign').position).toEqual(
      findPart(start, 'part-sign').position,
    )

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(2)
  })

  it('keys, inspects and defaults optional pose scale', () => {
    const start = createSampleDocument()
    const restScale = findPart(start, 'part-sign').scale
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'create-clip', clipId: 'clip-squash', name: 'Squash' },
        {
          type: 'set-key',
          clipId: 'clip-squash',
          nodeId: 'part-sign',
          frame: 0,
          position: { x: 0, y: 1, z: 0 },
          rotation: IDENTITY_ROTATION,
          scale: { x: 2, y: 0.5, z: 1 },
        },
        {
          type: 'set-key',
          clipId: 'clip-squash',
          nodeId: 'part-sign',
          frame: 12,
          position: { x: 0, y: 1, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
      ],
    })
    expect(result).toMatchObject({
      ok: true,
      affected: { clipIds: ['clip-squash'] },
    })

    const keys = session.document.clips[0].tracks[0].keys
    expect(keys.map((key) => key.scale)).toEqual([
      { x: 2, y: 0.5, z: 1 },
      undefined,
    ])

    const page = detail<KeysInspectionResult>(
      api.inspectDetails({ kind: 'keys', clipId: 'clip-squash' }),
    )
    expect(page.items.map((item) => item.scale)).toEqual([
      { x: 2, y: 0.5, z: 1 },
      restScale,
    ])

    // Repeating the effective rest scale as an omitted key is a no-op.
    const before = session.document
    const noop = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [
        {
          type: 'set-key',
          clipId: 'clip-squash',
          nodeId: 'part-sign',
          frame: 12,
          position: { x: 0, y: 1, z: 0 },
          rotation: IDENTITY_ROTATION,
          scale: restScale,
        },
      ],
    })
    expect(noop).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    expect(session.document).toBe(before)
  })

  it('allows duplicate display names and dedups clip ids in first-touch order', () => {
    const session = new EditorSession(createSampleDocument())
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'create-clip', clipId: 'clip-b', name: 'Take' },
        { type: 'create-clip', clipId: 'clip-a', name: 'Take' },
        {
          type: 'set-key',
          clipId: 'clip-b',
          nodeId: 'part-sign',
          frame: 0,
          position: { x: 0, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
        {
          type: 'set-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          frame: 0,
          position: { x: 1, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
        {
          type: 'set-key',
          clipId: 'clip-b',
          nodeId: 'part-sign',
          frame: 1,
          position: { x: 2, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: [],
        faceIds: [],
        clipIds: ['clip-b', 'clip-a'],
      },
      label: null,
    })
    expect(session.document.clips.map((clip) => [clip.id, clip.name])).toEqual([
      ['clip-b', 'Take'],
      ['clip-a', 'Take'],
    ])
  })

  it('runs replace, move, update and delete as one revision and one undo', () => {
    const { session, api } = seedAnimation()
    const afterSeed = session.document

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      label: 'retime the wave',
      commands: [
        {
          type: 'set-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          frame: 12,
          position: { x: 9, y: 1, z: 2 },
          rotation: IDENTITY_ROTATION,
        },
        {
          type: 'move-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          fromFrame: 0,
          toFrame: 6,
        },
        {
          type: 'update-clip',
          clipId: 'clip-a',
          name: 'Wave 2',
          endFrame: 30,
          loop: true,
        },
        {
          type: 'delete-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          frame: 24,
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 2,
      affected: {
        partIds: [],
        faceIds: [],
        clipIds: ['clip-a'],
      },
      label: 'retime the wave',
    })

    const clip = session.document.clips[0]
    expect(clip).toMatchObject({ name: 'Wave 2', endFrame: 30, loop: true })
    expect(clipFrames(session.document, 'clip-a')).toEqual([6, 12])

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(afterSeed)
    expect(session.revision).toBe(3)
    expect(session.document.clips[0]).toMatchObject({
      name: 'A',
      endFrame: 24,
      loop: false,
    })
    expect(clipFrames(session.document, 'clip-a')).toEqual([0, 12, 24])
  })

  it('treats exact repeats, sign-equivalent poses and same-frame moves as no-ops', () => {
    const session = new EditorSession(createSampleDocument())
    const api = createLiveEditorApi({ session })

    expect(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          { type: 'create-clip', clipId: 'clip-a', name: 'A' },
          {
            type: 'set-key',
            clipId: 'clip-a',
            nodeId: 'part-sign',
            frame: 0,
            position: { x: 1, y: 2, z: 3 },
            // A raw scale is normalized to the identity rotation.
            rotation: { x: 0, y: 0, z: 0, w: 2 },
          },
        ],
      }).ok,
    ).toBe(true)
    const before = session.document
    const storedRotation = session.document.clips[0].tracks[0].keys[0].rotation
    expect(storedRotation).toEqual(IDENTITY_ROTATION)

    const noop = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [
        {
          type: 'set-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          frame: 0,
          position: { x: 1, y: 2, z: 3 },
          // Sign-negated spelling of the stored identity pose.
          rotation: { x: 0, y: 0, z: 0, w: -1 },
        },
        {
          type: 'update-clip',
          clipId: 'clip-a',
          name: 'A',
          endFrame: 24,
          loop: false,
        },
        {
          type: 'move-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          fromFrame: 0,
          toFrame: 0,
        },
      ],
    })

    expect(noop).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    expect(session.document).toBe(before)
    expect(session.revision).toBe(1)
    expect(session.document.clips[0].tracks[0].keys[0].rotation).toEqual(
      IDENTITY_ROTATION,
    )
  })

  it('does not report a clip for near-unit or sign-equivalent rekeys', () => {
    const session = new EditorSession(createSampleDocument())
    const api = createLiveEditorApi({ session })
    const position = { x: 1, y: 2, z: 3 }

    expect(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          { type: 'create-clip', clipId: 'clip-a', name: 'A' },
          {
            type: 'set-key',
            clipId: 'clip-a',
            nodeId: 'part-sign',
            frame: 0,
            position,
            rotation: IDENTITY_ROTATION,
          },
        ],
      }).ok,
    ).toBe(true)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [
        {
          type: 'set-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          frame: 0,
          position,
          // Just outside the legacy normalizer's skip threshold, but the
          // full animation normalizer still yields the exact stored pose.
          rotation: { x: 0, y: 0, z: 0, w: 1 + 1e-13 },
        },
        {
          type: 'set-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          frame: 0,
          position,
          rotation: { x: 0, y: 0, z: 0, w: -(1 + 1e-13) },
        },
        {
          type: 'resize-part',
          partId: 'part-sign',
          axis: 'y',
          factor: 2,
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 2,
      affected: { partIds: ['part-sign'], faceIds: [] },
      label: null,
    })
    expect(findPart(session.document, 'part-sign').scale.y).toBe(2)
    expect(session.document.clips[0].tracks[0].keys[0].rotation).toEqual(
      IDENTITY_ROTATION,
    )
  })

  it('returns the committed revision for a fully reverted batch', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'create-clip', clipId: 'clip-temp', name: 'Temp' },
        { type: 'delete-clip', clipId: 'clip-temp' },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 0,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('maps every documented animation failure to its indexed field', () => {
    const { session, api } = seedAnimation()
    const before = session.document

    const cases: Array<{
      name: string
      command: Record<string, unknown>
      code: string
      path: string
      field: string
      message?: RegExp
    }> = [
      {
        name: 'duplicate clip',
        command: { type: 'create-clip', clipId: 'clip-a', name: 'Again' },
        code: 'duplicate-clip',
        path: 'commands[0].clipId',
        field: 'clipId',
      },
      {
        name: 'unknown update clip',
        command: { type: 'update-clip', clipId: 'clip-missing', name: 'X' },
        code: 'unknown-clip',
        path: 'commands[0].clipId',
        field: 'clipId',
      },
      {
        name: 'unknown delete clip',
        command: { type: 'delete-clip', clipId: 'clip-missing' },
        code: 'unknown-clip',
        path: 'commands[0].clipId',
        field: 'clipId',
      },
      {
        name: 'set-key unknown clip',
        command: {
          type: 'set-key',
          clipId: 'clip-missing',
          nodeId: 'part-sign',
          frame: 0,
          position: { x: 0, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
        code: 'unknown-clip',
        path: 'commands[0].clipId',
        field: 'clipId',
      },
      {
        name: 'set-key unknown node',
        command: {
          type: 'set-key',
          clipId: 'clip-a',
          nodeId: 'node-missing',
          frame: 0,
          position: { x: 0, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
        code: 'unknown-node',
        path: 'commands[0].nodeId',
        field: 'nodeId',
      },
      {
        name: 'set-key frame out of range',
        command: {
          type: 'set-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          frame: 25,
          position: { x: 0, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
        code: 'frame-out-of-range',
        path: 'commands[0].frame',
        field: 'frame',
      },
      {
        name: 'move unknown clip',
        command: {
          type: 'move-key',
          clipId: 'clip-missing',
          nodeId: 'part-sign',
          fromFrame: 0,
          toFrame: 1,
        },
        code: 'unknown-clip',
        path: 'commands[0].clipId',
        field: 'clipId',
      },
      {
        name: 'move unknown node',
        command: {
          type: 'move-key',
          clipId: 'clip-a',
          nodeId: 'node-missing',
          fromFrame: 0,
          toFrame: 1,
        },
        code: 'unknown-node',
        path: 'commands[0].nodeId',
        field: 'nodeId',
      },
      {
        name: 'move source frame out of range',
        command: {
          type: 'move-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          fromFrame: 25,
          toFrame: 0,
        },
        code: 'frame-out-of-range',
        path: 'commands[0].fromFrame',
        field: 'fromFrame',
      },
      {
        name: 'move destination frame out of range',
        command: {
          type: 'move-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          fromFrame: 0,
          toFrame: 25,
        },
        code: 'frame-out-of-range',
        path: 'commands[0].toFrame',
        field: 'toFrame',
      },
      {
        name: 'move missing key',
        command: {
          type: 'move-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          fromFrame: 5,
          toFrame: 6,
        },
        code: 'missing-key',
        path: 'commands[0].fromFrame',
        field: 'fromFrame',
      },
      {
        name: 'move onto occupied frame',
        command: {
          type: 'move-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          fromFrame: 0,
          toFrame: 12,
        },
        code: 'key-collision',
        path: 'commands[0].toFrame',
        field: 'toFrame',
      },
      {
        name: 'delete unknown clip',
        command: {
          type: 'delete-key',
          clipId: 'clip-missing',
          nodeId: 'part-sign',
          frame: 0,
        },
        code: 'unknown-clip',
        path: 'commands[0].clipId',
        field: 'clipId',
      },
      {
        name: 'delete unknown node',
        command: {
          type: 'delete-key',
          clipId: 'clip-a',
          nodeId: 'node-missing',
          frame: 0,
        },
        code: 'unknown-node',
        path: 'commands[0].nodeId',
        field: 'nodeId',
      },
      {
        name: 'delete frame out of range',
        command: {
          type: 'delete-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          frame: 25,
        },
        code: 'frame-out-of-range',
        path: 'commands[0].frame',
        field: 'frame',
      },
      {
        name: 'delete missing key',
        command: {
          type: 'delete-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          frame: 5,
        },
        code: 'missing-key',
        path: 'commands[0].frame',
        field: 'frame',
      },
      {
        name: 'shorten past a surviving key',
        command: {
          type: 'update-clip',
          clipId: 'clip-a',
          endFrame: 10,
        },
        code: 'clip-truncates-keys',
        path: 'commands[0].endFrame',
        field: 'endFrame',
        message: /part-sign.*frame 12/,
      },
    ]

    for (const testCase of cases) {
      const result = api.execute({
        dslVersion: 1,
        baseRevision: 1,
        commands: [testCase.command],
      })

      expect(result, testCase.name).toMatchObject({
        ok: false,
        code: 'invalid-batch',
        revision: 1,
        issues: [
          expect.objectContaining({
            code: testCase.code,
            path: testCase.path,
            commandIndex: 0,
            field: testCase.field,
          }),
        ],
      })
      if (testCase.message !== undefined && !result.ok) {
        expect(result.issues[0].message).toMatch(testCase.message)
      }
      // Invalid planning leaves the committed snapshot and history untouched.
      expect(session.document, testCase.name).toBe(before)
      expect(session.revision, testCase.name).toBe(1)
    }
  })

  it('rolls back a batch that fails late on a key collision', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'create-clip', clipId: 'clip-late', name: 'Late' },
        {
          type: 'set-key',
          clipId: 'clip-late',
          nodeId: 'part-sign',
          frame: 0,
          position: { x: 0, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
        {
          type: 'set-key',
          clipId: 'clip-late',
          nodeId: 'part-sign',
          frame: 12,
          position: { x: 1, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
        {
          type: 'move-key',
          clipId: 'clip-late',
          nodeId: 'part-sign',
          fromFrame: 0,
          toFrame: 12,
        },
      ],
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'key-collision',
          path: 'commands[3].toFrame',
          commandIndex: 3,
          field: 'toFrame',
        }),
      ],
    })
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('shortens after earlier commands remove the blocking keys', () => {
    const session = new EditorSession(createSampleDocument())
    const api = createLiveEditorApi({ session })
    expect(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          { type: 'create-clip', clipId: 'clip-a', name: 'A' },
          {
            type: 'set-key',
            clipId: 'clip-a',
            nodeId: 'part-sign',
            frame: 20,
            position: { x: 1, y: 0, z: 0 },
            rotation: IDENTITY_ROTATION,
          },
        ],
      }).ok,
    ).toBe(true)

    expect(
      api.execute({
        dslVersion: 1,
        baseRevision: 1,
        commands: [
          {
            type: 'move-key',
            clipId: 'clip-a',
            nodeId: 'part-sign',
            fromFrame: 20,
            toFrame: 16,
          },
          { type: 'update-clip', clipId: 'clip-a', endFrame: 16 },
        ],
      }).ok,
    ).toBe(true)
    expect(session.document.clips[0].endFrame).toBe(16)
    expect(clipFrames(session.document, 'clip-a')).toEqual([16])

    expect(
      api.execute({
        dslVersion: 1,
        baseRevision: 2,
        commands: [
          {
            type: 'delete-key',
            clipId: 'clip-a',
            nodeId: 'part-sign',
            frame: 16,
          },
          { type: 'update-clip', clipId: 'clip-a', endFrame: 8 },
        ],
      }).ok,
    ).toBe(true)
    expect(session.document.clips[0].endFrame).toBe(8)
    expect(session.document.clips[0].tracks).toEqual([])
  })
})

describe('live editor api group commands', () => {
  const halfTurn = { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 }
  const quarterTurn = {
    x: 0,
    y: 0,
    z: Math.SQRT1_2,
    w: Math.SQRT1_2,
  }

  it('creates a root group with zero pivot and identity transform defaults', () => {
    const start = createProject({ id: 'project-groups', name: 'Groups' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'create-group', groupId: 'group-body', name: 'Body' },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: [], faceIds: [], groupIds: ['group-body'] },
      label: null,
    })
    expect(session.document.groups).toEqual([
      {
        id: 'group-body',
        name: 'Body',
        parentGroupId: null,
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
    ])
    expect(api.inspect().groups[0].parentGroupId).toBeNull()

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('lets a same-batch nested create and reparent reference earlier groups', () => {
    const root = createGroup({
      id: 'group-old',
      name: 'Old root',
      transform: {
        ...createIdentityTransform(),
        position: { x: 2, y: 0, z: 0 },
        rotation: halfTurn,
      },
    })
    const part = createPart({
      id: 'part-door',
      name: 'Door',
      parentGroupId: root.id,
      transform: {
        ...createIdentityTransform(),
        position: { x: 1, y: 0.5, z: 0 },
        rotation: quarterTurn,
        pivot: { x: 0.2, y: 0, z: 0.1 },
      },
    })
    const start = createProject({
      id: 'project-rig',
      name: 'Rig',
      groups: [root],
      parts: [part],
    })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'create-group', groupId: 'group-body', name: 'Body' },
        {
          type: 'create-group',
          groupId: 'group-arm',
          name: 'Arm',
          parentGroupId: 'group-body',
          position: { x: 0, y: 1, z: 0 },
          rotation: halfTurn,
        },
        {
          type: 'reparent-node',
          nodeId: 'part-door',
          parentGroupId: 'group-arm',
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: ['part-door'],
        faceIds: [],
        groupIds: ['group-body', 'group-arm', 'group-old'],
      },
      label: null,
    })
    expect(findPart(session.document, 'part-door').parentGroupId).toBe(
      'group-arm',
    )
    expectWorldClose(start, session.document, 'part-door')
  })

  it('rejects a colliding group id without changing nodes or history', () => {
    const start = createProject({
      parts: [createPart({ id: 'group-body', name: 'Existing' })],
    })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'create-group', groupId: 'group-body', name: 'Body' },
      ],
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
    })
    expect(result.ok ? [] : result.issues).toContainEqual(
      expect.objectContaining({
        code: 'duplicate-id',
        path: 'commands[0].groupId',
        commandIndex: 0,
        field: 'groupId',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('reports unknown and wrong-kind parents with indexed issues', () => {
    const start = createProject({
      parts: [createPart({ id: 'part-parent', name: 'Parent' })],
    })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const unknown = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'create-group',
          groupId: 'group-body',
          name: 'Body',
          parentGroupId: 'group-missing',
        },
      ],
    })
    expect(unknown.ok ? [] : unknown.issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-group',
        path: 'commands[0].parentGroupId',
        commandIndex: 0,
      }),
    )

    const wrongKind = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'create-group',
          groupId: 'group-body',
          name: 'Body',
          parentGroupId: 'part-parent',
        },
      ],
    })
    expect(wrongKind.ok ? [] : wrongKind.issues).toContainEqual(
      expect.objectContaining({
        code: 'invalid-parent',
        path: 'commands[0].parentGroupId',
        commandIndex: 0,
      }),
    )
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('reparents and detaches nodes while preserving world placement', () => {
    const oldParent = createGroup({
      id: 'group-old',
      name: 'Old',
      transform: {
        ...createIdentityTransform(),
        position: { x: 1, y: -2, z: 0.5 },
        rotation: halfTurn,
        scale: { x: 1.5, y: 1.5, z: 1.5 },
      },
    })
    const newParent = createGroup({
      id: 'group-new',
      name: 'New',
      transform: {
        ...createIdentityTransform(),
        position: { x: -2, y: 1, z: 0 },
        rotation: quarterTurn,
        scale: { x: 0.75, y: 0.75, z: 0.75 },
      },
    })
    const part = createPart({
      id: 'part-door',
      name: 'Door',
      parentGroupId: oldParent.id,
      transform: {
        ...createIdentityTransform(),
        position: { x: 0.5, y: 0.5, z: 0 },
        rotation: quarterTurn,
        pivot: { x: 0.1, y: 0.2, z: -0.05 },
      },
    })
    const start = createProject({
      groups: [oldParent, newParent],
      parts: [part],
    })

    const attachSession = new EditorSession(start)
    const attachApi = createLiveEditorApi({ session: attachSession })
    const attached = attachApi.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'reparent-node',
          nodeId: 'part-door',
          parentGroupId: 'group-new',
        },
      ],
    })
    expect(attached).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: ['part-door'],
        faceIds: [],
        groupIds: ['group-old', 'group-new'],
      },
      label: null,
    })
    expect(findPart(attachSession.document, 'part-door').parentGroupId).toBe(
      'group-new',
    )
    expectWorldClose(start, attachSession.document, 'part-door')

    const detachSession = new EditorSession(start)
    const detachApi = createLiveEditorApi({ session: detachSession })
    const detached = detachApi.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'reparent-node',
          nodeId: 'part-door',
          parentGroupId: null,
        },
      ],
    })
    expect(detached).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: ['part-door'],
        faceIds: [],
        groupIds: ['group-old'],
      },
      label: null,
    })
    expect(findPart(detachSession.document, 'part-door').parentGroupId).toBeNull()
    expectWorldClose(start, detachSession.document, 'part-door')
  })

  it('reparents a group subtree while preserving every descendant world pose', () => {
    const oldParent = createGroup({
      id: 'group-old',
      name: 'Old',
      transform: {
        ...createIdentityTransform(),
        position: { x: 1, y: 0, z: 0 },
      },
    })
    const newParent = createGroup({
      id: 'group-new',
      name: 'New',
      transform: {
        ...createIdentityTransform(),
        position: { x: -1, y: 2, z: 0.5 },
        rotation: halfTurn,
      },
    })
    const arm = createGroup({
      id: 'group-arm',
      name: 'Arm',
      parentGroupId: oldParent.id,
      transform: {
        ...createIdentityTransform(),
        position: { x: 0.5, y: 0.25, z: 0 },
        rotation: quarterTurn,
      },
    })
    const hand = createPart({
      id: 'part-hand',
      name: 'Hand',
      parentGroupId: arm.id,
      transform: {
        ...createIdentityTransform(),
        position: { x: 0.1, y: 0.2, z: 0.3 },
        pivot: { x: 0.05, y: 0, z: 0 },
      },
    })
    const start = createProject({
      groups: [oldParent, newParent, arm],
      parts: [hand],
    })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'reparent-node',
          nodeId: 'group-arm',
          parentGroupId: 'group-new',
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: [],
        faceIds: [],
        groupIds: ['group-arm', 'group-old', 'group-new'],
      },
      label: null,
    })
    expect(findNode(session.document, 'group-arm').parentGroupId).toBe(
      'group-new',
    )
    expectWorldClose(start, session.document, 'group-arm')
    expectWorldClose(start, session.document, 'part-hand')
  })

  it('maps cycles, keyed subtrees, singular parents and shear to indexed issues', () => {
    const cycleRoot = createGroup({ id: 'group-a', name: 'A' })
    const cycleChild = createGroup({
      id: 'group-b',
      name: 'B',
      parentGroupId: cycleRoot.id,
    })
    const cycleSession = new EditorSession(
      createProject({ groups: [cycleRoot, cycleChild] }),
    )
    const cycleApi = createLiveEditorApi({ session: cycleSession })
    const cycle = cycleApi.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'reparent-node',
          nodeId: 'group-a',
          parentGroupId: 'group-b',
        },
      ],
    })
    expect(cycle.ok ? [] : cycle.issues).toContainEqual(
      expect.objectContaining({
        code: 'reparent-cycle',
        path: 'commands[0].parentGroupId',
        commandIndex: 0,
      }),
    )
    expect(cycleSession.document.groups[0]).toBe(cycleRoot)
    expect(cycleSession.canUndo).toBe(false)

    const keyedParent = createGroup({ id: 'group-body', name: 'Body' })
    const keyedPart = createPart({
      id: 'part-arm',
      name: 'Arm',
      parentGroupId: keyedParent.id,
    })
    const keyedStart = createProject({
      groups: [keyedParent],
      parts: [keyedPart],
      clips: [
        {
          id: 'clip-test',
          name: 'Test',
          endFrame: 24,
          loop: false,
          tracks: [
            {
              nodeId: keyedPart.id,
              keys: [
                {
                  frame: 0,
                  position: { ...keyedPart.position },
                  rotation: { ...keyedPart.rotation },
                },
              ],
            },
          ],
        },
      ],
    })
    const keyedSession = new EditorSession(keyedStart)
    const keyedApi = createLiveEditorApi({ session: keyedSession })
    const keyed = keyedApi.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'create-group', groupId: 'group-other', name: 'Other' },
        {
          type: 'reparent-node',
          nodeId: 'group-body',
          parentGroupId: 'group-other',
        },
      ],
    })
    expect(keyed.ok ? [] : keyed.issues).toContainEqual(
      expect.objectContaining({
        code: 'keyed-subtree',
        path: 'commands[1].nodeId',
        commandIndex: 1,
      }),
    )
    expect(keyedSession.document).toBe(keyedStart)
    expect(keyedSession.document.groups).toHaveLength(1)
    expect(keyedSession.canUndo).toBe(false)

    const singularParent = createGroup({
      id: 'group-zero',
      name: 'Zero',
      transform: {
        ...createIdentityTransform(),
        scale: { x: 0, y: 1, z: 1 },
      },
    })
    const freePart = createPart({ id: 'part-free', name: 'Free' })
    const singularStart = createProject({
      groups: [singularParent],
      parts: [freePart],
    })
    const singularSession = new EditorSession(singularStart)
    const singularApi = createLiveEditorApi({ session: singularSession })
    const singular = singularApi.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'reparent-node',
          nodeId: 'part-free',
          parentGroupId: 'group-zero',
        },
      ],
    })
    expect(singular.ok ? [] : singular.issues).toContainEqual(
      expect.objectContaining({
        code: 'singular-parent',
        path: 'commands[0].parentGroupId',
        commandIndex: 0,
      }),
    )
    expect(singularSession.document).toBe(singularStart)
    expect(singularSession.canUndo).toBe(false)

    const shearedParent = createGroup({
      id: 'group-sheared',
      name: 'Sheared',
      transform: {
        ...createIdentityTransform(),
        scale: { x: 2, y: 1, z: 0.5 },
      },
    })
    const rotatedPart = createPart({
      id: 'part-rotated',
      name: 'Rotated',
      transform: {
        ...createIdentityTransform(),
        position: { x: 0.5, y: 0.25, z: 0 },
        rotation: {
          x: 0,
          y: 0,
          z: 0.3826834323650898,
          w: 0.9238795325112867,
        },
      },
    })
    const shearStart = createProject({
      groups: [shearedParent],
      parts: [rotatedPart],
    })
    const shearSession = new EditorSession(shearStart)
    const shearApi = createLiveEditorApi({ session: shearSession })
    const shear = shearApi.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'reparent-node',
          nodeId: 'part-rotated',
          parentGroupId: 'group-sheared',
        },
      ],
    })
    expect(shear.ok ? [] : shear.issues).toContainEqual(
      expect.objectContaining({
        code: 'reparent-shear',
        path: 'commands[0].parentGroupId',
        commandIndex: 0,
      }),
    )
    expect(shearSession.document).toBe(shearStart)
    expect(shearSession.canUndo).toBe(false)
  })

  it('keeps an unchanged parent a no-op and leaves a stale batch untouched', () => {
    const parent = createGroup({ id: 'group-parent', name: 'Parent' })
    const part = createPart({
      id: 'part-free',
      name: 'Free',
      parentGroupId: parent.id,
    })
    const start = createProject({ groups: [parent], parts: [part] })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const noOp = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'reparent-node',
          nodeId: 'part-free',
          parentGroupId: 'group-parent',
        },
      ],
    })
    expect(noOp).toEqual({
      ok: true,
      revision: 0,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })

    const stale = api.execute({
      dslVersion: 1,
      baseRevision: 99,
      commands: [
        { type: 'create-group', groupId: 'group-body', name: 'Body' },
      ],
    })
    expect(stale).toMatchObject({ ok: false, code: 'stale-revision' })

    const invalidMixed = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'create-group', groupId: 'group-body', name: 'Body' },
        {
          type: 'reparent-node',
          nodeId: 'part-missing',
          parentGroupId: 'group-body',
        },
      ],
    })
    expect(invalidMixed.ok ? [] : invalidMixed.issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-node',
        path: 'commands[1].nodeId',
        commandIndex: 1,
      }),
    )
    expect(session.document).toBe(start)
    expect(session.document.groups).toHaveLength(1)
    expect(session.canUndo).toBe(false)
  })

  it('transforms a group so nested content moves and export keeps the hierarchy', () => {
    const root = createGroup({
      id: 'group-root',
      name: 'Root',
      transform: {
        ...createIdentityTransform(),
        position: { x: 1, y: 0, z: 0 },
      },
    })
    const child = createGroup({
      id: 'group-child',
      name: 'Child',
      parentGroupId: root.id,
      transform: {
        ...createIdentityTransform(),
        position: { x: 2, y: 0, z: 0 },
      },
    })
    const part = createPart({
      id: 'part-tip',
      name: 'Tip',
      parentGroupId: child.id,
      transform: {
        ...createIdentityTransform(),
        position: { x: 3, y: 0, z: 0 },
      },
    })
    const start = createProject({
      groups: [root, child],
      parts: [part],
    })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const before = createNodeWorldMatrix(
      findPart(start, 'part-tip'),
      start,
    )
    expect(before.elements[12]).toBeCloseTo(6)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-group',
          groupId: 'group-root',
          position: { x: 10, y: 0, z: 0 },
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: [], faceIds: [], groupIds: ['group-root'] },
      label: null,
    })
    expect(findNode(session.document, 'group-root').position).toEqual({
      x: 10,
      y: 0,
      z: 0,
    })
    expect(findNode(session.document, 'group-child').position).toEqual({
      x: 2,
      y: 0,
      z: 0,
    })
    expect(findPart(session.document, 'part-tip').position).toEqual({
      x: 3,
      y: 0,
      z: 0,
    })
    const after = createNodeWorldMatrix(
      findPart(session.document, 'part-tip'),
      session.document,
    )
    expect(after.elements[12]).toBeCloseTo(15)

    const noOp = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [
        {
          type: 'transform-group',
          groupId: 'group-root',
          position: { x: 10, y: 0, z: 0 },
        },
      ],
    })
    expect(noOp).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })

    const unknown = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [
        {
          type: 'transform-group',
          groupId: 'group-missing',
          position: { x: 0, y: 0, z: 0 },
        },
      ],
    })
    expect(unknown.ok ? [] : unknown.issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-group',
        path: 'commands[0].groupId',
        commandIndex: 0,
      }),
    )
  })
})

describe('live editor api set-pivot planner', () => {
  const quarterTurn = {
    x: 0,
    y: 0,
    z: Math.SQRT1_2,
    w: Math.SQRT1_2,
  }
  const halfTurn = { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 }

  function nestedPivotRig(): {
    start: ProjectDocument
    part: PartRecord
  } {
    const root = createGroup({
      id: 'group-root',
      name: 'Root',
      transform: {
        ...createIdentityTransform(),
        position: { x: 2, y: -1, z: 0.5 },
        rotation: quarterTurn,
        scale: { x: 1.5, y: 0.75, z: 2 },
      },
    })
    const nested = createGroup({
      id: 'group-nested',
      name: 'Nested',
      parentGroupId: root.id,
      transform: {
        ...createIdentityTransform(),
        position: { x: -0.5, y: 1.25, z: 0.25 },
        rotation: halfTurn,
        scale: { x: 0.5, y: 1.25, z: 0.8 },
      },
    })
    const part = createPart({
      id: 'part-antenna',
      name: 'Antenna',
      parentGroupId: nested.id,
      transform: {
        ...createIdentityTransform(),
        position: { x: 0.5, y: 0.75, z: -0.25 },
        rotation: quarterTurn,
        scale: { x: 1.25, y: 0.6, z: 2 },
        pivot: { x: 0.1, y: -0.2, z: 0.05 },
      },
      mesh: {
        vertices: [
          { id: 'v0', position: { x: 0, y: 0, z: 0 } },
          { id: 'v1', position: { x: 0.4, y: 0.1, z: -0.2 } },
          { id: 'v2', position: { x: -0.15, y: 0.3, z: 0.25 } },
        ],
        faces: [],
      },
    })
    return {
      start: createProject({ groups: [root, nested], parts: [part] }),
      part,
    }
  }

  it('moves a rotated scaled nested pivot and preserves world vertices', () => {
    const { start, part } = nestedPivotRig()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const nextPivot = { x: 0.6, y: 0.35, z: -0.45 }

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'set-pivot', partId: part.id, pivot: nextPivot }],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: ['part-antenna'], faceIds: [] },
      label: null,
    })
    const moved = findPart(session.document, part.id)
    expect(moved.pivot).toEqual(nextPivot)
    expect(moved.position).not.toEqual(part.position)
    expect(moved.rotation).toEqual(part.rotation)
    expect(moved.scale).toEqual(part.scale)
    expect(moved.mesh).toEqual(part.mesh)
    expectWorldVerticesClose(start, session.document, part.id)

    expect(session.undo()).toBe(true)
    const restored = findPart(session.document, part.id)
    expect(restored.pivot).toEqual(part.pivot)
    expect(restored.position).toEqual(part.position)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('uses the compensated hinge for a later rotation and key', () => {
    const { start, part } = nestedPivotRig()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const pivoted = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'set-pivot',
          partId: part.id,
          pivot: { x: 0.5, y: 0.25, z: -0.35 },
        },
      ],
    })
    expect(pivoted.ok).toBe(true)
    const hinge = findPart(session.document, part.id)
    const movedPosition = { ...hinge.position }
    const nextRotation = halfTurn

    const keyed = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [
        {
          type: 'transform-part',
          partId: part.id,
          rotation: nextRotation,
        },
        { type: 'create-clip', clipId: 'clip-antenna', name: 'Antenna' },
        {
          type: 'set-key',
          clipId: 'clip-antenna',
          nodeId: part.id,
          frame: 0,
          position: movedPosition,
          rotation: nextRotation,
        },
      ],
    })

    expect(keyed.ok).toBe(true)
    const key = session.document.clips[0].tracks[0].keys[0]
    expect(key.position).toEqual(movedPosition)
    expect(key.rotation.x).toBeCloseTo(nextRotation.x, 12)
    expect(key.rotation.y).toBeCloseTo(nextRotation.y, 12)
    expect(key.rotation.z).toBeCloseTo(nextRotation.z, 12)
    expect(key.rotation.w).toBeCloseTo(nextRotation.w, 12)
    expect(findPart(session.document, part.id).pivot).toEqual(hinge.pivot)
    expect(findPart(session.document, part.id).position).toEqual(movedPosition)
  })

  it('rejects a keyed part with a structured issue and no history', () => {
    const { start, part } = nestedPivotRig()
    const keyedStart = {
      ...start,
      clips: [
        {
          id: 'clip-test',
          name: 'Test',
          endFrame: 24,
          loop: false,
          tracks: [
            {
              nodeId: part.id,
              keys: [
                {
                  frame: 0,
                  position: { ...part.position },
                  rotation: { ...part.rotation },
                },
              ],
            },
          ],
        },
      ],
    }
    const session = new EditorSession(keyedStart)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'set-pivot',
          partId: part.id,
          pivot: { x: 0.2, y: 0.3, z: 0.4 },
        },
      ],
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
    })
    expect(result.ok ? [] : result.issues).toContainEqual(
      expect.objectContaining({
        code: 'keyed-target',
        path: 'commands[0].partId',
        commandIndex: 0,
        field: 'partId',
      }),
    )
    expect(session.document).toBe(keyedStart)
    expect(session.canUndo).toBe(false)
  })

  it('treats an identical pivot as a no-op', () => {
    const { start, part } = nestedPivotRig()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'set-pivot', partId: part.id, pivot: part.pivot }],
    })

    expect(result).toEqual({
      ok: true,
      revision: 0,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rolls back an earlier pivot move when a later part is unknown', () => {
    const { start, part } = nestedPivotRig()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'set-pivot',
          partId: part.id,
          pivot: { x: 0.2, y: 0.3, z: 0.4 },
        },
        {
          type: 'set-pivot',
          partId: 'part-missing',
          pivot: { x: 0, y: 0, z: 0 },
        },
      ],
    })

    expect(result.ok ? [] : result.issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-part',
        path: 'commands[1].partId',
        commandIndex: 1,
        field: 'partId',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('maps a non-finite compensation to pivot-not-representable', () => {
    const { start, part } = nestedPivotRig()
    const oversized = {
      ...part,
      scale: { x: 10, y: 10, z: 10 },
    }
    const oversizedStart = {
      ...start,
      parts: [oversized],
    }
    const session = new EditorSession(oversizedStart)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'set-pivot',
          partId: part.id,
          pivot: { x: 1e308, y: 0, z: 0 },
        },
      ],
    })

    expect(result.ok ? [] : result.issues).toContainEqual(
      expect.objectContaining({
        code: 'pivot-not-representable',
        path: 'commands[0].pivot',
        commandIndex: 0,
        field: 'pivot',
      }),
    )
    expect(session.document).toBe(oversizedStart)
    expect(session.canUndo).toBe(false)
  })
})

describe('live editor api group pivot, shared rig and loop closure planner', () => {
  const quarterTurn = {
    x: 0,
    y: 0,
    z: Math.SQRT1_2,
    w: Math.SQRT1_2,
  }
  const halfTurnY = { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 }
  const identityRotation = { x: 0, y: 0, z: 0, w: 1 }

  function rigStart(): ProjectDocument {
    const body = createGroup({
      id: 'group-body',
      name: 'Body',
      transform: {
        ...createIdentityTransform(),
        position: { x: 1, y: 0, z: 0 },
      },
    })
    const arm = createGroup({
      id: 'group-arm',
      name: 'Arm',
      parentGroupId: body.id,
      transform: {
        ...createIdentityTransform(),
        position: { x: 0, y: 1, z: 0 },
        pivot: { x: 0.1, y: 0, z: 0 },
      },
    })
    const part = createPart({
      id: 'part-weight',
      name: 'Weight',
      parentGroupId: arm.id,
      transform: {
        ...createIdentityTransform(),
        position: { x: 0.5, y: 0.25, z: 0 },
      },
      mesh: {
        vertices: [
          { id: 'v0', position: { x: 0, y: 0, z: 0 } },
          { id: 'v1', position: { x: 0.4, y: 0.1, z: -0.2 } },
          { id: 'v2', position: { x: -0.15, y: 0.3, z: 0.25 } },
        ],
        faces: [],
      },
    })
    return createProject({ groups: [body, arm], parts: [part] })
  }

  function issuesOf(result: ReturnType<ReturnType<typeof createLiveEditorApi>['execute']>) {
    return result.ok ? [] : result.issues
  }

  it('creates nested groups, pivots one, captures the rig, keys it and closes the loop in one batch', () => {
    const start = createProject()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const armRest = { x: 0.25, y: 1.5, z: -0.25 }

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      label: 'Build and animate the rig',
      commands: [
        {
          type: 'create-group',
          groupId: 'group-body',
          name: 'Body',
          position: { x: 1, y: 0, z: 0 },
          rotation: quarterTurn,
          scale: { x: 2, y: 1, z: 1 },
        },
        {
          type: 'create-group',
          groupId: 'group-arm',
          name: 'Arm',
          parentGroupId: 'group-body',
          position: { x: 0, y: 1, z: 0 },
        },
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 0.5, y: 0, z: 0 },
          name: 'Weight',
          parentGroupId: 'group-arm',
        },
        {
          type: 'set-group-pivot',
          groupId: 'group-arm',
          pivot: { x: 0.25, y: 0.5, z: -0.25 },
        },
        {
          type: 'capture-shared-rig',
          rootGroupId: 'group-body',
          exportNamespace: 'car',
        },
        {
          type: 'create-clip',
          clipId: 'clip-drive',
          name: 'Drive',
          endFrame: 24,
          loop: true,
        },
        {
          type: 'set-key',
          clipId: 'clip-drive',
          nodeId: 'group-arm',
          frame: 0,
          position: armRest,
          rotation: identityRotation,
        },
        {
          type: 'set-key',
          clipId: 'clip-drive',
          nodeId: 'group-arm',
          frame: 12,
          position: armRest,
          rotation: halfTurnY,
        },
        { type: 'close-loop', clipId: 'clip-drive' },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: ['part-box-r0-2'],
        faceIds: [],
        groupIds: ['group-body', 'group-arm'],
        clipIds: ['clip-drive'],
        sharedRigChanged: true,
      },
      label: 'Build and animate the rig',
    })
    expect(session.revision).toBe(1)

    const document = session.document
    expect(document.sharedRig?.exportNamespace).toBe('car')
    expect(document.sharedRig?.rootGroupId).toBe('group-body')
    expect(
      document.sharedRig?.controls.map((control) => control.groupId),
    ).toEqual(['group-body', 'group-arm'])
    expect(
      document.sharedRig?.controls.map((control) => control.bindingName),
    ).toEqual(['body', 'arm'])
    const capturedArm = document.sharedRig?.controls[1]
    expect(capturedArm?.rest.position).toEqual(armRest)
    expect(capturedArm?.rest.pivot).toEqual({ x: 0.25, y: 0.5, z: -0.25 })

    const keys = document.clips[0].tracks[0].keys
    expect(keys.map((key) => key.frame)).toEqual([0, 12, 24])
    expect(keys[2].position).toEqual(armRest)
    expect(keys[2].rotation).toEqual(identityRotation)
    expect(keys[2].scale).toEqual({ x: 1, y: 1, z: 1 })

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('moves a nested group pivot preserving world placement and treats an identical pivot as a no-op', () => {
    const start = rigStart()
    const arm = start.groups[1]
    const rotatedStart: ProjectDocument = {
      ...start,
      groups: [
        {
          ...start.groups[0],
          rotation: quarterTurn,
          scale: { x: 1.5, y: 0.75, z: 2 },
        },
        {
          ...arm,
          rotation: halfTurnY,
          scale: { x: 0.5, y: 1.25, z: 0.8 },
        },
      ],
    }
    const session = new EditorSession(rotatedStart)
    const api = createLiveEditorApi({ session })
    const nextPivot = { x: 0.6, y: 0.35, z: -0.45 }

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'set-group-pivot', groupId: 'group-arm', pivot: nextPivot },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: [], faceIds: [], groupIds: ['group-arm'] },
      label: null,
    })
    const moved = session.document.groups.find(
      (group) => group.id === 'group-arm',
    )
    expect(moved?.pivot).toEqual(nextPivot)
    expect(moved?.rotation).toEqual(halfTurnY)
    expect(moved?.scale).toEqual({ x: 0.5, y: 1.25, z: 0.8 })
    expectWorldClose(rotatedStart, session.document, 'group-arm')
    expectWorldClose(rotatedStart, session.document, 'part-weight')

    const noopSession = new EditorSession(rotatedStart)
    const noopApi = createLiveEditorApi({ session: noopSession })
    const noop = noopApi.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'set-group-pivot',
          groupId: 'group-arm',
          pivot: { ...arm.pivot },
        },
      ],
    })
    expect(noop).toEqual({
      ok: true,
      revision: 0,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    expect(noopSession.document).toBe(rotatedStart)
    expect(noopSession.canUndo).toBe(false)
  })

  it('rejects keyed, unknown and wrong-kind group pivots with structured issues', () => {
    const start = rigStart()
    const keyedStart: ProjectDocument = {
      ...start,
      clips: [
        {
          id: 'clip-test',
          name: 'Test',
          endFrame: 24,
          loop: false,
          tracks: [
            {
              nodeId: 'group-arm',
              keys: [
                {
                  frame: 0,
                  position: { x: 0, y: 1, z: 0 },
                  rotation: identityRotation,
                },
              ],
            },
          ],
        },
      ],
    }
    const session = new EditorSession(keyedStart)
    const api = createLiveEditorApi({ session })

    const keyed = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'set-group-pivot',
          groupId: 'group-arm',
          pivot: { x: 0.2, y: 0.3, z: 0.4 },
        },
      ],
    })
    expect(issuesOf(keyed)).toContainEqual(
      expect.objectContaining({
        code: 'keyed-target',
        path: 'commands[0].groupId',
        commandIndex: 0,
        field: 'groupId',
      }),
    )
    expect(session.document).toBe(keyedStart)
    expect(session.canUndo).toBe(false)

    for (const groupId of ['group-missing', 'part-weight']) {
      const result = api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'set-group-pivot',
            groupId,
            pivot: { x: 0, y: 0, z: 0 },
          },
        ],
      })
      expect(issuesOf(result)).toContainEqual(
        expect.objectContaining({
          code: 'unknown-group',
          path: 'commands[0].groupId',
          field: 'groupId',
        }),
      )
    }
    expect(session.document).toBe(keyedStart)
  })

  it('rejects a group pivot when a descendant part is locked', () => {
    const start = rigStart()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () =>
        createPartViewState({ lockedPartIds: ['part-weight'] }),
    })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'set-group-pivot',
          groupId: 'group-arm',
          pivot: { x: 0.2, y: 0.3, z: 0.4 },
        },
      ],
    })

    expect(issuesOf(result)).toContainEqual(
      expect.objectContaining({
        code: 'part-locked',
        path: 'commands[0].groupId',
        commandIndex: 0,
        field: 'groupId',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('captures, no-ops, replaces explicitly and clears the shared rig', () => {
    const start = rigStart()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const captured = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'capture-shared-rig',
          rootGroupId: 'group-body',
          exportNamespace: 'car',
        },
      ],
    })
    expect(captured).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: [], faceIds: [], sharedRigChanged: true },
      label: null,
    })

    const recaptured = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [
        {
          type: 'capture-shared-rig',
          rootGroupId: 'group-body',
          exportNamespace: 'car',
        },
      ],
    })
    expect(recaptured).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    expect(session.document.sharedRig?.exportNamespace).toBe('car')

    // Moving a live control makes the declaration stale without changing
    // its stored definition, so the flag stays omitted.
    const moved = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [
        {
          type: 'transform-group',
          groupId: 'group-arm',
          position: { x: 0, y: 2, z: 0 },
        },
      ],
    })
    expect(moved).toEqual({
      ok: true,
      revision: 2,
      affected: { partIds: [], faceIds: [], groupIds: ['group-arm'] },
      label: null,
    })

    const implicit = api.execute({
      dslVersion: 1,
      baseRevision: 2,
      commands: [
        {
          type: 'capture-shared-rig',
          rootGroupId: 'group-body',
          exportNamespace: 'car',
        },
      ],
    })
    expect(issuesOf(implicit)).toContainEqual(
      expect.objectContaining({
        code: 'shared-rig-exists',
        path: 'commands[0].replace',
        commandIndex: 0,
        field: 'replace',
      }),
    )
    expect(session.revision).toBe(2)
    expect(session.document.sharedRig?.exportNamespace).toBe('car')

    const sameNamespace = api.execute({
      dslVersion: 1,
      baseRevision: 2,
      commands: [
        {
          type: 'capture-shared-rig',
          rootGroupId: 'group-body',
          exportNamespace: 'car',
          replace: true,
        },
      ],
    })
    expect(issuesOf(sameNamespace)).toContainEqual(
      expect.objectContaining({
        code: 'invalid-rig-namespace',
        path: 'commands[0].exportNamespace',
        commandIndex: 0,
        field: 'exportNamespace',
      }),
    )
    expect(session.revision).toBe(2)

    const replaced = api.execute({
      dslVersion: 1,
      baseRevision: 2,
      commands: [
        {
          type: 'capture-shared-rig',
          rootGroupId: 'group-body',
          exportNamespace: 'car_v2',
          replace: true,
        },
      ],
    })
    expect(replaced).toEqual({
      ok: true,
      revision: 3,
      affected: { partIds: [], faceIds: [], sharedRigChanged: true },
      label: null,
    })
    expect(session.document.sharedRig?.exportNamespace).toBe('car_v2')
    expect(session.document.sharedRig?.controls[1].rest.position).toEqual({
      x: 0,
      y: 2,
      z: 0,
    })

    const cleared = api.execute({
      dslVersion: 1,
      baseRevision: 3,
      commands: [{ type: 'clear-shared-rig' }],
    })
    expect(cleared).toEqual({
      ok: true,
      revision: 4,
      affected: { partIds: [], faceIds: [], sharedRigChanged: true },
      label: null,
    })
    expect(session.document.sharedRig).toBeUndefined()
    expect(session.document.groups).toHaveLength(2)
    expect(session.document.parts).toHaveLength(1)

    const clearedAgain = api.execute({
      dslVersion: 1,
      baseRevision: 4,
      commands: [{ type: 'clear-shared-rig' }],
    })
    expect(clearedAgain).toEqual({
      ok: true,
      revision: 4,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
  })

  it('rejects nested, part and unknown rig roots', () => {
    const start = rigStart()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    for (const [rootGroupId, code] of [
      ['group-arm', 'invalid-rig-root'],
      ['part-weight', 'invalid-rig-root'],
      ['group-missing', 'unknown-group'],
    ] as const) {
      const result = api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'capture-shared-rig',
            rootGroupId,
            exportNamespace: 'car',
          },
        ],
      })
      expect(issuesOf(result), rootGroupId).toContainEqual(
        expect.objectContaining({
          code,
          path: 'commands[0].rootGroupId',
          commandIndex: 0,
          field: 'rootGroupId',
        }),
      )
    }
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('omits sharedRigChanged when a changed batch leaves the declaration identical', () => {
    const start = rigStart()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    expect(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'capture-shared-rig',
            rootGroupId: 'group-body',
            exportNamespace: 'car',
          },
        ],
      }).ok,
    ).toBe(true)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [
        {
          type: 'capture-shared-rig',
          rootGroupId: 'group-body',
          exportNamespace: 'car',
        },
        { type: 'set-part', partId: 'part-weight', name: 'Heavy' },
      ],
    })
    expect(result).toEqual({
      ok: true,
      revision: 2,
      affected: { partIds: ['part-weight'], faceIds: [] },
      label: null,
    })
  })

  it('closes open loop seams only for looping clips and no-ops when closed', () => {
    const start: ProjectDocument = {
      ...rigStart(),
      clips: [
        {
          id: 'clip-wave',
          name: 'Wave',
          endFrame: 24,
          loop: false,
          tracks: [
            {
              nodeId: 'group-arm',
              keys: [
                {
                  frame: 0,
                  position: { x: 0, y: 1, z: 0 },
                  rotation: identityRotation,
                },
                {
                  frame: 12,
                  position: { x: 0, y: 1, z: 0 },
                  rotation: halfTurnY,
                },
              ],
            },
          ],
        },
      ],
    }
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const oneShot = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'close-loop', clipId: 'clip-wave' }],
    })
    expect(issuesOf(oneShot)).toContainEqual(
      expect.objectContaining({
        code: 'clip-not-looping',
        path: 'commands[0].clipId',
        commandIndex: 0,
        field: 'clipId',
      }),
    )

    const unknown = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'close-loop', clipId: 'clip-missing' }],
    })
    expect(issuesOf(unknown)).toContainEqual(
      expect.objectContaining({
        code: 'unknown-clip',
        path: 'commands[0].clipId',
        field: 'clipId',
      }),
    )
    expect(session.document).toBe(start)

    const closed = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'update-clip',
          clipId: 'clip-wave',
          loop: true,
        },
        { type: 'close-loop', clipId: 'clip-wave' },
      ],
    })
    expect(closed).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: [], faceIds: [], clipIds: ['clip-wave'] },
      label: null,
    })
    const keys = session.document.clips[0].tracks[0].keys
    expect(keys.map((key) => key.frame)).toEqual([0, 12, 24])
    expect(keys[2].position).toEqual({ x: 0, y: 1, z: 0 })
    expect(keys[2].rotation).toEqual(identityRotation)
    expect(keys[2].scale).toEqual({ x: 1, y: 1, z: 1 })

    const before = session.document
    const again = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [{ type: 'close-loop', clipId: 'clip-wave' }],
    })
    expect(again).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    expect(session.document).toBe(before)
  })

  it('treats an empty looping clip as a close-loop no-op', () => {
    const start: ProjectDocument = {
      ...rigStart(),
      clips: [
        {
          id: 'clip-empty',
          name: 'Empty',
          endFrame: 24,
          loop: true,
          tracks: [],
        },
      ],
    }
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'close-loop', clipId: 'clip-empty' }],
    })
    expect(result).toEqual({
      ok: true,
      revision: 0,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rolls back earlier commands on a late failure and rejects stale revisions', () => {
    const start = rigStart()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const failed = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'create-group',
          groupId: 'group-new',
          name: 'New',
        },
        {
          type: 'capture-shared-rig',
          rootGroupId: 'group-body',
          exportNamespace: 'car',
        },
        { type: 'close-loop', clipId: 'clip-missing' },
      ],
    })
    expect(issuesOf(failed)).toContainEqual(
      expect.objectContaining({
        code: 'unknown-clip',
        path: 'commands[2].clipId',
        commandIndex: 2,
        field: 'clipId',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document.sharedRig).toBeUndefined()

    const stale = api.execute({
      dslVersion: 1,
      baseRevision: 99,
      commands: [{ type: 'clear-shared-rig' }],
    })
    expect(stale).toEqual({
      ok: false,
      code: 'stale-revision',
      revision: 0,
      issues: [],
    })
    expect(session.document).toBe(start)

    // Capturing and clearing in one batch nets to no declaration change.
    const netted = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'capture-shared-rig',
          rootGroupId: 'group-body',
          exportNamespace: 'car',
        },
        { type: 'clear-shared-rig' },
      ],
    })
    expect(netted).toEqual({
      ok: true,
      revision: 0,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)

    // Pre-existing payloads without the new commands keep working.
    const legacy = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-group',
          groupId: 'group-arm',
          position: { x: 0, y: 3, z: 0 },
        },
      ],
    })
    expect(legacy).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: [], faceIds: [], groupIds: ['group-arm'] },
      label: null,
    })
  })
})

describe('live editor api part copy and delete planner', () => {
  function atlasSource(): {
    start: ProjectDocument
    sourceFace: MappedFace
    atlas: TextureRecord
  } {
    const { document } = clippingDocument()
    return {
      start: document,
      sourceFace: findPart(document, 'part-a').mesh.faces[0] as MappedFace,
      atlas: findTexture(document, projectAtlasTextureId(0)),
    }
  }

  function slotBytes(
    texture: TextureRecord,
    slot: number,
  ): number[] {
    const location = paintSlotLocation(slot, texture.width, texture.height)
    const bytes: number[] = []
    for (let row = 0; row < PAINT_SLOT_SIZE; row += 1) {
      const offset =
        ((location.y + row) * texture.width + location.x) * 4
      bytes.push(
        ...texture.pixels.slice(offset, offset + PAINT_SLOT_SIZE * 4),
      )
    }
    return bytes
  }

  it('duplicates an atlas-painted part with an independent paint region', () => {
    const { start, sourceFace, atlas } = atlasSource()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const sourceLocation = paintSlotLocation(
      sourceFace.slot!,
      atlas.width,
      atlas.height,
    )
    const sourceSlot = slotBytes(atlas, sourceFace.slot!)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'duplicate-part',
          partId: 'part-a',
          newPartId: 'part-b',
        },
      ],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    const copyFace = findPart(session.document, 'part-b')
      .mesh.faces[0] as MappedFace
    expect(copyFace.id).not.toBe(sourceFace.id)
    expect(copyFace.textureId).toBe(sourceFace.textureId)
    expect(copyFace.slot).not.toBe(sourceFace.slot)
    expect(copyFace.vertexIds).toHaveLength(sourceFace.vertexIds.length)
    expect(result.affected.partIds).toEqual(['part-b'])
    expect(result.affected.faceIds).toEqual([copyFace.id])
    expect(result.affected.textureIds).toEqual([
      atlas.id,
      'part-b-texture',
    ])

    const current = findTexture(session.document, atlas.id)
    const copyLocation = paintSlotLocation(
      copyFace.slot!,
      current.width,
      current.height,
    )
    expect(slotBytes(current, copyFace.slot!)).toEqual(sourceSlot)
    expect(
      Array.from(
        current.pixels.slice(
          ((sourceLocation.y + 1) * current.width + sourceLocation.x) * 4,
          ((sourceLocation.y + 1) * current.width +
            sourceLocation.x +
            PAINT_SLOT_SIZE) *
            4,
        ),
      ),
    ).toEqual(
      Array.from(
        atlas.pixels.slice(
          ((sourceLocation.y + 1) * atlas.width + sourceLocation.x) * 4,
          ((sourceLocation.y + 1) * atlas.width +
            sourceLocation.x +
            PAINT_SLOT_SIZE) *
            4,
        ),
      ),
    )

    sourceFace.uvs!.forEach((uv, corner) => {
      expect(copyFace.uvs![corner].u * current.width).toBeCloseTo(
        uv.u * atlas.width - sourceLocation.x + copyLocation.x,
        9,
      )
      expect(copyFace.uvs![corner].v * current.height).toBeCloseTo(
        uv.v * atlas.height - sourceLocation.y + copyLocation.y,
        9,
      )
    })

    // Painting the copy leaves the source region byte-for-byte unchanged.
    const sourceBefore = slotBytes(current, sourceFace.slot!)
    const painted = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [{ type: 'fill-face', faceId: copyFace.id, color: FILL }],
    })
    expect(painted.ok).toBe(true)
    const repainted = findTexture(session.document, atlas.id)
    expect(slotBytes(repainted, sourceFace.slot!)).toEqual(sourceBefore)
  })

  it('mirrors atlas paint with reversed winding and matching corner pixels', () => {
    const { start, sourceFace, atlas } = atlasSource()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const sourcePart = findPart(start, 'part-a')
    const sourceLocation = paintSlotLocation(
      sourceFace.slot!,
      atlas.width,
      atlas.height,
    )
    const sourceSlot = slotBytes(atlas, sourceFace.slot!)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'duplicate-part',
          partId: 'part-a',
          newPartId: 'part-b',
          mirrorAxis: 'x',
        },
      ],
    })

    expect(result.ok).toBe(true)
    const copy = findPart(session.document, 'part-b')
    const copyFace = copy.mesh.faces[0] as MappedFace
    expect(copyFace.slot).not.toBe(sourceFace.slot)
    const current = findTexture(session.document, atlas.id)
    const copyLocation = paintSlotLocation(
      copyFace.slot!,
      current.width,
      current.height,
    )
    expect(slotBytes(current, copyFace.slot!)).toEqual(sourceSlot)

    // The reflected copy reverses the corner order and every corner keeps
    // its source UV translated by the slot offset.
    const cornerCount = sourceFace.vertexIds.length
    sourceFace.vertexIds.forEach((sourceVertexId, index) => {
      const mappedCorner = copyFace.vertexIds[cornerCount - 1 - index]
      const copyVertex = copy.mesh.vertices.find(
        (vertex) => vertex.id === mappedCorner,
      )!
      const sourceVertex = sourcePart.mesh.vertices.find(
        (vertex) => vertex.id === sourceVertexId,
      )!
      expect(copyVertex.position.x).toBeCloseTo(-sourceVertex.position.x)
      expect(copyVertex.position.y).toBeCloseTo(sourceVertex.position.y)
      expect(copyVertex.position.z).toBeCloseTo(sourceVertex.position.z)

      const sourceUv = sourceFace.uvs![cornerCount - 1 - index]
      expect(copyFace.uvs![index].u * current.width).toBeCloseTo(
        sourceUv.u * atlas.width - sourceLocation.x + copyLocation.x,
        9,
      )
      expect(copyFace.uvs![index].v * current.height).toBeCloseTo(
        sourceUv.v * atlas.height - sourceLocation.y + copyLocation.y,
        9,
      )
    })

    const positions = copyFace.vertexIds.map((vertexId) => {
      const vertex = copy.mesh.vertices.find(
        (candidate) => candidate.id === vertexId,
      )!
      return vertex.position
    })
    const normal = new THREE.Vector3()
      .subVectors(positions[1], positions[0])
      .cross(new THREE.Vector3().subVectors(positions[2], positions[0]))
    expect(normal.z).toBeGreaterThan(0)
  })

  it('copies imported texture bytes into a fresh independent record', () => {
    const { document: start, textureId } = importedDocument(
      'face-imported',
      [
        { u: 0, v: 0 },
        { u: 1, v: 0 },
        { u: 0, v: 1 },
      ],
    )
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const original = findTexture(start, textureId)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'duplicate-part',
          partId: 'part-a',
          newPartId: 'part-b',
        },
      ],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    const copyFace = findPart(session.document, 'part-b')
      .mesh.faces[0] as MappedFace
    expect(copyFace.textureId).not.toBe(textureId)
    const copied = findTexture(session.document, copyFace.textureId!)
    expect(copied.ownerPartId).toBe('part-b')
    expect(copied.kind).toBe('imported')
    expect(Array.from(copied.pixels)).toEqual(Array.from(original.pixels))
    expect(copied.pixels).not.toBe(original.pixels)
    expect(findTexture(session.document, textureId).ownerPartId).toBe('part-a')
    expect(result.affected.textureIds).toEqual([copied.id])
    expect(result.affected.faceIds).toEqual([copyFace.id])
  })

  it('deletes a keyed part, re-owns shared texture and keeps other tracks', () => {
    const shared: TextureRecord = {
      id: 'texture-shared',
      ownerPartId: 'part-owner',
      width: 2,
      height: 2,
      pixels: Uint8Array.of(
        10, 20, 30, 255,
        40, 50, 60, 255,
        70, 80, 90, 255,
        1, 2, 3, 255,
      ),
    }
    const owner = createPart({
      id: 'part-owner',
      name: 'Owner',
      mesh: {
        vertices: [
          { id: 'owner-v0', position: { x: 0, y: 0, z: 0 } },
          { id: 'owner-v1', position: { x: 1, y: 0, z: 0 } },
          { id: 'owner-v2', position: { x: 0, y: 1, z: 0 } },
        ],
        faces: [
          {
            id: 'face-owner',
            vertexIds: ['owner-v0', 'owner-v1', 'owner-v2'],
            baseColor: [1, 1, 1, 255],
            textureId: shared.id,
            slot: 0,
            uvs: [
              { u: 0, v: 0 },
              { u: 1, v: 0 },
              { u: 0, v: 1 },
            ],
          },
        ],
      },
    })
    const survivor = createPart({
      id: 'part-survivor',
      name: 'Survivor',
      mesh: {
        vertices: [
          { id: 'survivor-v0', position: { x: 2, y: 0, z: 0 } },
          { id: 'survivor-v1', position: { x: 3, y: 0, z: 0 } },
          { id: 'survivor-v2', position: { x: 2, y: 1, z: 0 } },
        ],
        faces: [
          {
            id: 'face-survivor',
            vertexIds: ['survivor-v0', 'survivor-v1', 'survivor-v2'],
            baseColor: [2, 2, 2, 255],
            textureId: shared.id,
            slot: 1,
            uvs: [
              { u: 0, v: 0 },
              { u: 1, v: 0 },
              { u: 0, v: 1 },
            ],
          },
        ],
      },
    })
    const start = createProject({
      parts: [owner, survivor],
      textures: [shared],
      clips: [makeClip('clip-shared', [[owner.id, [0]], [survivor.id, [0]]])],
    })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'delete-part', partId: owner.id }],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    expect(result.affected).toEqual({
      partIds: ['part-owner'],
      faceIds: ['face-owner'],
      textureIds: ['texture-shared'],
      clipIds: ['clip-shared'],
    })
    expect(session.document.parts.map((part) => part.id)).toEqual([
      'part-survivor',
    ])
    expect(findTexture(session.document, shared.id).ownerPartId).toBe(
      'part-survivor',
    )
    const clip = session.document.clips[0]
    expect(clip.tracks.map((track) => track.nodeId)).toEqual([
      'part-survivor',
    ])
    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('rejects unknown, group and colliding targets without history', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const cases: Array<{
      command: unknown
      code: string
      path: string
      field: string
    }> = [
      {
        command: {
          type: 'duplicate-part',
          partId: 'part-missing',
          newPartId: 'part-copy',
        },
        code: 'unknown-part',
        path: 'commands[0].partId',
        field: 'partId',
      },
      {
        command: {
          type: 'duplicate-part',
          partId: 'group-building',
          newPartId: 'part-copy',
        },
        code: 'unknown-part',
        path: 'commands[0].partId',
        field: 'partId',
      },
      {
        command: {
          type: 'duplicate-part',
          partId: 'part-sign',
          newPartId: 'part-wall',
        },
        code: 'duplicate-id',
        path: 'commands[0].newPartId',
        field: 'newPartId',
      },
      {
        command: { type: 'delete-part', partId: 'group-building' },
        code: 'unknown-part',
        path: 'commands[0].partId',
        field: 'partId',
      },
      {
        command: { type: 'delete-part', partId: 'part-missing' },
        code: 'unknown-part',
        path: 'commands[0].partId',
        field: 'partId',
      },
    ]

    for (const entry of cases) {
      const result = api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [entry.command],
      })
      expect(result.ok).toBe(false)
      expect(result.ok ? [] : result.issues).toContainEqual(
        expect.objectContaining({
          code: entry.code,
          path: entry.path,
          commandIndex: 0,
          field: entry.field,
        }),
      )
      expect(session.document).toBe(start)
      expect(session.canUndo).toBe(false)
    }
  })

  it('rolls back an earlier command when the atlas copy cannot allocate', () => {
    const { start, atlas } = atlasSource()
    const part = findPart(start, 'part-a')
    const degenerate = {
      ...part,
      mesh: {
        vertices: part.mesh.vertices.map((vertex, index) => ({
          ...vertex,
          position: { x: index, y: 0, z: 0 },
        })),
        faces: part.mesh.faces,
      },
    }
    const broken = {
      ...start,
      parts: [degenerate],
    }
    const session = new EditorSession(broken)
    const api = createLiveEditorApi({ session })
    const beforePixels = Array.from(atlas.pixels)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-part',
          partId: 'part-a',
          position: { x: 5, y: 6, z: 7 },
        },
        {
          type: 'duplicate-part',
          partId: 'part-a',
          newPartId: 'part-b',
        },
      ],
    })

    expect(result.ok).toBe(false)
    expect(result.ok ? [] : result.issues).toContainEqual(
      expect.objectContaining({
        code: 'paint-allocation-failed',
        path: 'commands[1].newPartId',
        commandIndex: 1,
        field: 'newPartId',
      }),
    )
    expect(session.document).toBe(broken)
    expect(session.canUndo).toBe(false)
    expect(Array.from(findTexture(broken, atlas.id).pixels)).toEqual(
      beforePixels,
    )
  })

  it('rejects deleting a locked part with an indexed part-locked issue', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () =>
        createPartViewState({ lockedPartIds: ['part-wall'] }),
    })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'delete-part', partId: 'part-wall' }],
    })

    expect(result.ok).toBe(false)
    expect(result).toMatchObject({ code: 'invalid-batch', revision: 0 })
    expect(result.ok ? [] : result.issues).toEqual([
      expect.objectContaining({
        code: 'part-locked',
        path: 'commands[0].partId',
        commandIndex: 0,
        field: 'partId',
      }),
    ])
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rolls back an earlier valid command when a later delete is locked', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () =>
        createPartViewState({ lockedPartIds: ['part-wall'] }),
    })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-part',
          partId: 'part-sign',
          position: { x: 5, y: 6, z: 7 },
        },
        { type: 'delete-part', partId: 'part-wall' },
      ],
    })

    expect(result.ok).toBe(false)
    expect(result.ok ? [] : result.issues).toContainEqual(
      expect.objectContaining({
        code: 'part-locked',
        path: 'commands[1].partId',
        commandIndex: 1,
        field: 'partId',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('deletes an explicitly addressed hidden but unlocked part', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () =>
        createPartViewState({ hiddenPartIds: ['part-wall'] }),
    })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'delete-part', partId: 'part-wall' }],
    })

    expect(result.ok).toBe(true)
    expect(
      session.document.parts.some((part) => part.id === 'part-wall'),
    ).toBe(false)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('demo: lock rejects UI and automation deletes, unlock then deletes in one undo step', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    let viewState = createPartViewState({ lockedPartIds: ['part-wall'] })
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => viewState,
    })

    // UI entry point: the toolbar delete runs the shared policy against
    // the session document and keeps the snapshot when blocked.
    const uiOutcome: { block: EditPolicyBlock | null } = { block: null }
    const uiApplied = session.apply((current) => {
      const result = deletePartsWithPolicy(current, ['part-wall'], viewState)
      if (!result.ok) {
        uiOutcome.block = result.block
        return current
      }
      return result.value
    })
    expect(uiApplied).toBe(false)
    expect(uiOutcome.block?.kind).toBe('part-locked')
    expect(uiOutcome.block?.partIds).toEqual(['part-wall'])
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    // Automation entry point: the same lock rejects the batch delete.
    const rejected = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'delete-part', partId: 'part-wall' }],
    })
    expect(rejected.ok).toBe(false)
    expect(rejected.ok ? [] : rejected.issues).toContainEqual(
      expect.objectContaining({
        code: 'part-locked',
        path: 'commands[0].partId',
        commandIndex: 0,
        field: 'partId',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    // Unlock, delete through automation, and restore with one undo.
    viewState = createPartViewState()
    const deleted = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'delete-part', partId: 'part-wall' }],
    })
    expect(deleted.ok).toBe(true)
    expect(
      session.document.parts.some((part) => part.id === 'part-wall'),
    ).toBe(false)
    expect(session.revision).toBe(1)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })
})

describe('live editor api shared lock policy for transforms, geometry, and paint', () => {
  function lockedApi(
    session: EditorSession,
    viewState: ReturnType<typeof createPartViewState>,
  ) {
    return createLiveEditorApi({
      session,
      getPartViewState: () => viewState,
    })
  }

  /** Sample document with both faces mapped into the one shared page. */
  function sharedPageSample(): ProjectDocument {
    const base = createSampleDocument()
    return {
      ...base,
      parts: base.parts.map((part) =>
        part.id === 'part-sign'
          ? {
              ...part,
              mesh: {
                ...part.mesh,
                faces: part.mesh.faces.map((face) => ({
                  ...(face as unknown as MappedFace),
                  textureId: 'texture-sign',
                  slot: 0,
                  uvs: [
                    { u: 0, v: 0 },
                    { u: 1, v: 0 },
                    { u: 1, v: 1 },
                    { u: 0, v: 1 },
                  ],
                })),
              },
            }
          : part,
      ),
    }
  }

  function expectPartLocked(
    result: ReturnType<ReturnType<typeof createLiveEditorApi>['execute']>,
    path: string,
    field: string,
  ): void {
    expect(result.ok).toBe(false)
    expect(result.ok ? [] : result.issues).toContainEqual(
      expect.objectContaining({
        code: 'part-locked',
        path,
        field,
        commandIndex: Number(path.match(/\[(\d+)\]/)?.[1] ?? 0),
      }),
    )
  }

  it('rejects a direct transform and resize of a locked part', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = lockedApi(
      session,
      createPartViewState({ lockedPartIds: ['part-wall'] }),
    )

    expectPartLocked(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'transform-part',
            partId: 'part-wall',
            position: { x: 5, y: 6, z: 7 },
          },
        ],
      }),
      'commands[0].partId',
      'partId',
    )
    expectPartLocked(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          { type: 'resize-part', partId: 'part-wall', axis: 'x', factor: 2 },
        ],
      }),
      'commands[0].partId',
      'partId',
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rejects a group transform when a descendant is locked', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = lockedApi(
      session,
      createPartViewState({ lockedPartIds: ['part-sign'] }),
    )

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-group',
          groupId: 'group-building',
          position: { x: 1, y: 0, z: 0 },
        },
      ],
    })

    expectPartLocked(result, 'commands[0].groupId', 'groupId')
    expect(result.ok ? '' : result.issues[0].message).toContain('part-sign')
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('allows a group transform when only a descendant is hidden', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = lockedApi(
      session,
      createPartViewState({ hiddenPartIds: ['part-sign'] }),
    )

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-group',
          groupId: 'group-building',
          position: { x: 1, y: 0, z: 0 },
        },
        {
          type: 'transform-part',
          partId: 'part-sign',
          position: { x: 9, y: 9, z: 9 },
        },
      ],
    })

    expect(result.ok).toBe(true)
    expect(session.document.groups[0].position).toEqual({ x: 1, y: 0, z: 0 })
    expect(findPart(session.document, 'part-sign').position).toEqual({
      x: 9,
      y: 9,
      z: 9,
    })
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('rejects pivot moves and reparents of locked nodes', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = lockedApi(
      session,
      createPartViewState({ lockedPartIds: ['part-wall'] }),
    )

    expectPartLocked(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          { type: 'set-pivot', partId: 'part-wall', pivot: { x: 1, y: 0, z: 0 } },
        ],
      }),
      'commands[0].partId',
      'partId',
    )
    expectPartLocked(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          { type: 'reparent-node', nodeId: 'part-wall', parentGroupId: null },
        ],
      }),
      'commands[0].nodeId',
      'nodeId',
    )
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects paint writes to a locked face owner but allows the shared-page neighbour', () => {
    const start = sharedPageSample()
    const session = new EditorSession(start)
    const api = lockedApi(
      session,
      createPartViewState({ lockedPartIds: ['part-wall'] }),
    )

    expectPartLocked(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          { type: 'fill-face', faceId: 'face-wall-front', color: FILL },
        ],
      }),
      'commands[0].faceId',
      'faceId',
    )
    expectPartLocked(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'draw-face-shape',
            faceId: 'face-wall-front',
            kind: 'line',
            space: 'face',
            start: { x: 0, y: 0 },
            end: { x: 1, y: 1 },
            color: DRAW,
          },
        ],
      }),
      'commands[0].faceId',
      'faceId',
    )
    expect(session.document).toBe(start)

    // The sign face writes its own region of the same page while the
    // wall (its page neighbour) is locked.
    const filled = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'fill-face', faceId: 'face-sign-front', color: FILL },
      ],
    })
    expect(filled.ok).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('rejects making a locked solid face paintable', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = lockedApi(
      session,
      createPartViewState({ lockedPartIds: ['part-sign'] }),
    )

    expectPartLocked(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [{ type: 'make-face-paintable', faceId: 'face-sign-front' }],
      }),
      'commands[0].faceId',
      'faceId',
    )
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects recolours of a locked part but still allows renaming it', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = lockedApi(
      session,
      createPartViewState({ lockedPartIds: ['part-sign'] }),
    )

    expectPartLocked(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          { type: 'set-part', partId: 'part-sign', baseColor: FILL },
        ],
      }),
      'commands[0].partId',
      'partId',
    )
    expect(session.document).toBe(start)

    const renamed = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'set-part', partId: 'part-sign', name: 'Renamed' }],
    })
    expect(renamed.ok).toBe(true)
    expect(findPart(session.document, 'part-sign').name).toBe('Renamed')
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('still duplicates locked geometry and authors keys on locked parts', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = lockedApi(
      session,
      createPartViewState({ lockedPartIds: ['part-wall'] }),
    )

    const duplicated = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'duplicate-part',
          partId: 'part-wall',
          newPartId: 'part-wall-copy',
        },
      ],
    })
    expect(duplicated.ok).toBe(true)
    expect(findPart(session.document, 'part-wall-copy')).toBeDefined()
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)

    const keyed = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [
        { type: 'create-clip', clipId: 'clip-locked', name: 'Locked' },
        {
          type: 'set-key',
          clipId: 'clip-locked',
          nodeId: 'part-wall',
          frame: 0,
          position: { x: 0, y: 0, z: 0 },
          rotation: IDENTITY_POSE,
        },
      ],
    })
    expect(keyed.ok).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('leaves earlier valid batch changes unapplied when a later command is locked', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = lockedApi(
      session,
      createPartViewState({ lockedPartIds: ['part-sign'] }),
    )

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-part',
          partId: 'part-wall',
          position: { x: 5, y: 6, z: 7 },
        },
        {
          type: 'transform-group',
          groupId: 'group-building',
          position: { x: 1, y: 0, z: 0 },
        },
      ],
    })

    expectPartLocked(result, 'commands[1].groupId', 'groupId')
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('demo: lock blocks group movement in UI path and automation, unlock succeeds as one undo step', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    let viewState = createPartViewState({ lockedPartIds: ['part-sign'] })
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => viewState,
    })
    const moveCommand = {
      type: 'transform-group',
      groupId: 'group-building',
      position: { x: 2, y: 0, z: 0 },
    } as const

    // UI entry point: the gesture consults the shared node resolver
    // against the session document and keeps the snapshot when blocked.
    const uiOutcome: { block: EditPolicyBlock | null } = { block: null }
    const uiApplied = session.apply((current) => {
      const block = nodeLockedBlock(current, 'group-building', viewState)
      if (block !== null) {
        uiOutcome.block = block
        return current
      }
      return {
        ...current,
        groups: current.groups.map((group) =>
          group.id === 'group-building'
            ? { ...group, position: { x: 2, y: 0, z: 0 } }
            : group,
        ),
      }
    })
    expect(uiApplied).toBe(false)
    expect(uiOutcome.block?.partIds).toEqual(['part-sign'])
    expect(session.document).toBe(start)

    // Automation entry point: the same lock rejects the batch.
    expectPartLocked(
      api.execute({ dslVersion: 1, baseRevision: 0, commands: [moveCommand] }),
      'commands[0].groupId',
      'groupId',
    )
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)

    // Unlock: the group move succeeds and is one undo step.
    viewState = createPartViewState()
    const moved = api.execute({ dslVersion: 1, baseRevision: 0, commands: [moveCommand] })
    expect(moved.ok).toBe(true)
    expect(session.document.groups[0].position).toEqual({ x: 2, y: 0, z: 0 })
    expect(session.revision).toBe(1)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })
})

describe('live editor api render_scene', () => {
  class StubRenderer {
    outputColorSpace = ''
    setPixelRatio(): void {}
    setSize(): void {}
    setClearColor(): void {}
    setRenderTarget(): void {}
    clear(): void {}
    render(scene: THREE.Scene): void {
      const pivot = scene.getObjectByName('TurntablePivot')
      this.angle = THREE.MathUtils.radToDeg(pivot?.rotation.y ?? 0)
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
        out[offset] = Math.round(this.angle) % 256
        out[offset + 1] = 40
        out[offset + 2] = 80
        out[offset + 3] = 255
      }
    }
    dispose(): void {}
    forceContextLoss(): void {}
    private angle = 0
  }

  function renderOptions() {
    return {
      rendererFactory: () => new StubRenderer() as unknown as THREE.WebGLRenderer,
    }
  }

  function animatedSampleDocument() {
    const base = createSampleDocument()
    const sign = base.parts.find((part) => part.id === 'part-sign')
    if (sign === undefined) {
      throw new Error('sample document lost its sign part')
    }
    const clip: AnimationClip = {
      id: 'clip-sign',
      name: 'Sign pulse',
      endFrame: 8,
      loop: false,
      tracks: [
        {
          nodeId: sign.id,
          keys: [
            {
              frame: 0,
              position: { ...sign.position },
              rotation: { ...sign.rotation },
              scale: { x: 1, y: 1, z: 1 },
            },
            {
              frame: 8,
              position: { ...sign.position },
              rotation: { ...sign.rotation },
              scale: { x: 1.5, y: 1.5, z: 1.5 },
            },
          ],
        },
      ],
    }
    return { ...base, clips: [clip] }
  }

  it('renders the committed revision without touching selection, revision or history', async () => {
    vi.stubGlobal('document', {
      createElement: () => ({}),
    })
    const session = new EditorSession(createSampleDocument())
    const selection: LiveEditorSelection = {
      partIds: ['part-sign'],
      groupIds: [],
      faceIds: ['face-sign-front'],
    }
    const api = createLiveEditorApi({
      session,
      getSelection: () => selection,
      renderOptions: renderOptions(),
    })
    const beforeDocument = session.document
    const beforeUndo = session.canUndo
    const beforeRedo = session.canRedo

    const result = await api.renderScene({ baseRevision: 0, width: 16, height: 16 })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.revision).toBe(0)
      expect(result.width).toBe(16)
      expect(result.height).toBe(16)
      expect(result.png.startsWith('iVBORw0KGgo')).toBe(true)
    }
    expect(session.revision).toBe(0)
    expect(session.document).toBe(beforeDocument)
    expect(session.canUndo).toBe(beforeUndo)
    expect(session.canRedo).toBe(beforeRedo)
    expect(selection).toEqual({
      partIds: ['part-sign'],
      groupIds: [],
      faceIds: ['face-sign-front'],
    })
    vi.unstubAllGlobals()
  })

  it('rejects a stale revision and invalid arguments without rendering', async () => {
    const session = new EditorSession(createSampleDocument())
    const api = createLiveEditorApi({ session, renderOptions: renderOptions() })

    await expect(api.renderScene({ baseRevision: 1 })).resolves.toMatchObject({
      ok: false,
      code: 'stale-revision',
    })
    await expect(
      api.renderScene({ baseRevision: 0, width: 4 }),
    ).resolves.toMatchObject({ ok: false, code: 'invalid-arguments' })
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('samples a committed clip frame and rejects unknown or mixed requests', async () => {
    vi.stubGlobal('document', {
      createElement: () => ({}),
    })
    const session = new EditorSession(animatedSampleDocument())
    const api = createLiveEditorApi({ session, renderOptions: renderOptions() })
    const base = { baseRevision: 0, width: 16, height: 16 }

    await expect(
      api.renderScene({ ...base, clipId: 'clip-sign', frame: 8 }),
    ).resolves.toMatchObject({ ok: true, revision: 0 })
    await expect(
      api.renderScene({ ...base, clipId: 'clip-sign', frame: 9 }),
    ).resolves.toMatchObject({ ok: false, code: 'invalid-arguments' })
    await expect(
      api.renderScene({ ...base, clipId: 'clip-missing', frame: 0 }),
    ).resolves.toMatchObject({ ok: false, code: 'invalid-arguments' })
    await expect(
      api.renderScene({ ...base, clipId: 'clip-sign' }),
    ).resolves.toMatchObject({ ok: false, code: 'invalid-arguments' })
    await expect(
      api.renderScene({ ...base, baseRevision: 1, clipId: 'clip-sign', frame: 0 }),
    ).resolves.toMatchObject({ ok: false, code: 'stale-revision' })
    expect(session.revision).toBe(0)
    vi.unstubAllGlobals()
  })

  class CapturingRenderer {
    outputColorSpace = ''
    partMatrices: Array<Map<string, string>> = []
    cameras: THREE.Camera[] = []
    setPixelRatio(): void {}
    setSize(): void {}
    setClearColor(): void {}
    setRenderTarget(): void {}
    clear(): void {}
    render(scene: THREE.Scene, camera?: THREE.Camera): void {
      if (camera !== undefined) this.cameras.push(camera)
      scene.updateMatrixWorld(true)
      const matrices = new Map<string, string>()
      scene.traverse((object) => {
        const partId = object.userData.partId
        if (typeof partId === 'string' && object instanceof THREE.Mesh) {
          matrices.set(partId, object.matrixWorld.elements.join(','))
        }
      })
      this.partMatrices.push(matrices)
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
        out[offset] = 30
        out[offset + 1] = 40
        out[offset + 2] = 80
        out[offset + 3] = 255
      }
    }
    dispose(): void {}
    forceContextLoss(): void {}
  }

  function isolatedModuleDocument() {
    return createProject({
      id: 'project-isolated-module',
      name: 'Isolated module',
      groups: [createGroup({ id: 'g-module', name: 'Module' })],
      parts: [
        createPart({
          id: 'part-core',
          name: 'Core',
          parentGroupId: 'g-module',
          mesh: createBoxMesh({ idPrefix: 'part-core' }),
        }),
        createPart({
          id: 'part-arm',
          name: 'Arm',
          parentGroupId: 'g-module',
          transform: {
            ...createIdentityTransform(),
            position: { x: 1.2, y: 0, z: 0 },
          },
          mesh: createBoxMesh({ idPrefix: 'part-arm' }),
        }),
        createPart({
          id: 'part-wall',
          name: 'Occluder',
          mesh: createBoxMesh({ idPrefix: 'part-wall' }),
          transform: {
            ...createIdentityTransform(),
            position: { x: 0, y: 0, z: 4 },
            scale: { x: 20, y: 20, z: 0.1 },
          },
        }),
        createPart({
          id: 'part-rock',
          name: 'Ancient ground',
          mesh: createBoxMesh({ idPrefix: 'part-rock' }),
          transform: {
            ...createIdentityTransform(),
            position: { x: 30, y: 0, z: -30 },
          },
        }),
      ],
      clips: [{
        id: 'clip-turn',
        name: 'Turn',
        endFrame: 720,
        loop: false,
        tracks: [{
          nodeId: 'part-arm',
          keys: [
            {
              frame: 0,
              position: { x: 1.2, y: 0, z: 0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
            },
            {
              frame: 720,
              position: { x: 1.2, y: 0, z: 0 },
              rotation: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 },
            },
          ],
        }],
      }],
    })
  }

  it('renders an isolated module at several frames through the saved default camera', async () => {
    vi.stubGlobal('document', { createElement: () => ({}) })
    const session = new EditorSession(isolatedModuleDocument())
    const capture = new CapturingRenderer()
    const selection: LiveEditorSelection = {
      partIds: ['part-core'],
      groupIds: [],
      faceIds: [],
    }
    const viewState = createPartViewState({ hiddenPartIds: ['part-rock'] })
    const api = createLiveEditorApi({
      session,
      getSelection: () => selection,
      getPartViewState: () => viewState,
      renderOptions: {
        rendererFactory: () => capture as unknown as THREE.WebGLRenderer,
      },
    })

    expect(api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'save-camera',
          cameraId: 'camera-hero',
          name: 'Hero',
          position: { x: 0, y: 0, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 40,
        },
        { type: 'set-presentation', defaultCameraId: 'camera-hero' },
      ],
    })).toMatchObject({ ok: true, revision: 1 })
    const beforeDocument = session.document
    const beforeUndo = session.canUndo
    const beforeRedo = session.canRedo

    const cameras = api.inspectDetails({ kind: 'cameras' }) as unknown as {
      items: Array<{ id: string; isDefault: boolean }>
    }
    expect(cameras.items).toEqual([
      expect.objectContaining({ id: 'camera-hero', isDefault: true }),
    ])

    const result = await api.renderScene({
      baseRevision: 1,
      width: 32,
      height: 32,
      clipId: 'clip-turn',
      frames: [0, 360, 720],
      cameraId: 'camera-hero',
      isolateNodeIds: ['g-module'],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.cells).toHaveLength(3)
    expect(result.cells!.map((cell) => cell.frame)).toEqual([0, 360, 720])

    // One saved camera locks every frame; isolation filters drawing only.
    const [first, ...rest] = result.cells!
    for (const cell of rest) {
      expect(cell.camera).toEqual(first.camera)
      expect(cell.framing).toEqual(first.framing)
      expect(cell.viewMatrix).toEqual(first.viewMatrix)
      expect(cell.projectionMatrix).toEqual(first.projectionMatrix)
      expect(cell.isolatedNodeIds).toEqual(['g-module'])
    }
    expect(first.cameraId).toBe('camera-hero')
    expect(first.fixedCamera).toMatchObject({
      mode: 'explicit',
      projection: 'perspective',
      fovDegrees: 40,
      position: { x: 0, y: 0, z: 10 },
    })

    // Occluders never reach the scene; only module parts are drawn.
    expect(capture.partMatrices).toHaveLength(3)
    for (const drawn of capture.partMatrices) {
      expect([...drawn.keys()].sort()).toEqual(['part-arm', 'part-core'])
    }
    const armMatrices = capture.partMatrices.map((drawn) => drawn.get('part-arm'))
    expect(new Set(armMatrices).size).toBe(3)
    const coreMatrices = capture.partMatrices.map((drawn) => drawn.get('part-core'))
    expect(new Set(coreMatrices).size).toBe(1)

    // Reads and renders leave revision, history, visibility and selection intact.
    const missing = await api.renderScene({
      baseRevision: 1,
      width: 32,
      height: 32,
      clipId: 'clip-turn',
      frames: [0],
      cameraId: 'camera-hero',
      isolateNodeIds: ['part-missing'],
    })
    expect(missing).toMatchObject({ ok: false, code: 'unknown-node' })
    expect(session.revision).toBe(1)
    expect(session.document).toBe(beforeDocument)
    expect(session.canUndo).toBe(beforeUndo)
    expect(session.canRedo).toBe(beforeRedo)
    expect(selection).toEqual({
      partIds: ['part-core'],
      groupIds: [],
      faceIds: [],
    })
    expect([...viewState.hiddenPartIds]).toEqual(['part-rock'])
    expect([...viewState.lockedPartIds]).toEqual([])
    vi.unstubAllGlobals()
  })
})

describe('live editor api installation', () => {
  it('publishes and cleans up the global property', () => {
    const host: Record<string, unknown> = {}
    const session = new EditorSession(createSampleDocument())
    const api = createLiveEditorApi({ session })

    const cleanup = installLiveEditorApi(api, host)
    expect(host[LIVE_EDITOR_API_PROPERTY]).toBe(api)

    cleanup()
    expect(LIVE_EDITOR_API_PROPERTY in host).toBe(false)
  })
})

describe('live editor api intersection inspection', () => {
  it('confirms a box passing through another box', () => {
    const session = new EditorSession(
      intersectionProject([
        rotatedPart('box-a', { x: 0, y: 0, z: 0 }),
        rotatedPart('box-b', { x: 0.5, y: 0, z: 0 }),
      ]),
    )
    const api = createLiveEditorApi({ session })

    const result = detail<IntersectionsInspectionResult>(
      api.inspectDetails({ kind: 'intersections' }),
    )

    expect(result.kind).toBe('intersections')
    expect(result.revision).toBe(0)
    expect(result.nextCursor).toBeNull()
    expect(result.items).toHaveLength(1)
    expect(result.items[0]).toMatchObject({
      pairId: 'box-a::box-b',
      partIds: ['box-a', 'box-b'],
      status: 'intersecting',
      aabbOverlap: true,
      penetration: { axis: 'x', depth: 0.5 },
    })
    expect(result.items[0].triangleIntersections).toBeGreaterThan(0)
    expect(result.items[0].point).not.toBeNull()
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('returns no rows for disjoint boxes', () => {
    const session = new EditorSession(
      intersectionProject([
        rotatedPart('box-a', { x: 0, y: 0, z: 0 }),
        rotatedPart('box-b', { x: 2, y: 0, z: 0 }),
      ]),
    )
    const api = createLiveEditorApi({ session })

    expect(api.inspectDetails({ kind: 'intersections' })).toMatchObject({
      kind: 'intersections',
      revision: 0,
      items: [],
      nextCursor: null,
    })
  })

  it('reports tangent face contact as intersecting', () => {
    const session = new EditorSession(
      intersectionProject([
        rotatedPart('box-a', { x: 0, y: 0, z: 0 }),
        rotatedPart('box-b', { x: 1, y: 0, z: 0 }),
      ]),
    )
    const api = createLiveEditorApi({ session })

    const result = detail<IntersectionsInspectionResult>(
      api.inspectDetails({ kind: 'intersections' }),
    )

    expect(result.items).toHaveLength(1)
    expect(result.items[0]).toMatchObject({
      pairId: 'box-a::box-b',
      status: 'intersecting',
      aabbOverlap: true,
      penetration: { axis: 'x', depth: 0 },
    })
    expect(result.items[0].triangleIntersections).toBeGreaterThan(0)
    expect(result.items[0].point).not.toBeNull()
  })

  it('filters a rotated thin AABB overlap with no triangle contact', () => {
    const offset = 0.5 * Math.SQRT1_2
    const session = new EditorSession(
      intersectionProject([
        rotatedPart('box-a', { x: 0, y: 0, z: 0 }, 45, {
          x: 2,
          y: 1,
          z: 0.2,
        }),
        rotatedPart('box-b', { x: offset, y: 0, z: offset }, 45, {
          x: 2,
          y: 1,
          z: 0.2,
        }),
      ]),
    )
    const api = createLiveEditorApi({ session })

    const result = detail<IntersectionsInspectionResult>(
      api.inspectDetails({ kind: 'intersections' }),
    )

    expect(result.items).toHaveLength(1)
    expect(result.items[0]).toMatchObject({
      pairId: 'box-a::box-b',
      status: 'aabb-only',
      aabbOverlap: true,
      triangleIntersections: 0,
      point: null,
    })
  })

  it('scopes pairs, deduplicates and rejects an unknown node', () => {
    const session = new EditorSession(
      intersectionProject([
        rotatedPart('box-a', { x: 0, y: 0, z: 0 }),
        rotatedPart('box-b', { x: 0.5, y: 0, z: 0 }),
        rotatedPart('box-c', { x: 10, y: 0, z: 0 }),
      ]),
    )
    const api = createLiveEditorApi({ session })

    const scoped = detail<IntersectionsInspectionResult>(
      api.inspectDetails({
        kind: 'intersections',
        nodeIds: ['box-b', 'box-a'],
      }),
    )
    expect(scoped.items.map((item) => item.pairId)).toEqual(['box-a::box-b'])

    expectInspectionError(
      () =>
        api.inspectDetails({
          kind: 'intersections',
          nodeIds: ['missing-part'],
        }),
      'unknown-node',
    )
  })

  it('rejects a cursor from another revision', () => {
    const session = new EditorSession(
      intersectionProject([
        rotatedPart('box-a', { x: 0, y: 0, z: 0 }),
        rotatedPart('box-b', { x: 0.5, y: 0, z: 0 }),
      ]),
    )
    const api = createLiveEditorApi({ session })

    expectInspectionError(
      () =>
        api.inspectDetails({
          kind: 'intersections',
          cursor: { revision: 3, offset: 1 },
        }),
      'stale-revision',
    )
  })

  it('pages unique overlapping pairs at the bounded row size', () => {
    const parts = Array.from({ length: 13 }, (_, index) =>
      rotatedPart(`box-${index}`, { x: 0, y: 0, z: 0 }),
    )
    const session = new EditorSession(intersectionProject(parts))
    const api = createLiveEditorApi({ session })

    const first = detail<IntersectionsInspectionResult>(
      api.inspectDetails({ kind: 'intersections' }),
    )
    expect(first.items).toHaveLength(MAX_INSPECTION_PAGE_ROWS)
    expect(first.nextCursor).toEqual({
      revision: 0,
      offset: MAX_INSPECTION_PAGE_ROWS,
    })
    expect(new Set(first.items.map((item) => item.pairId)).size).toBe(
      first.items.length,
    )

    const second = detail<IntersectionsInspectionResult>(
      api.inspectDetails({
        kind: 'intersections',
        cursor: first.nextCursor!,
      }),
    )
    expect(first.items.length + second.items.length).toBe((13 * 12) / 2)
    expect(second.nextCursor).toBeNull()
  })
})

// --- D03 modeling-example execution (repair hunk; split from N02 changes) ---
describe('D03 modeling example execution: rotate-child-group', () => {
  it('executes the published batch on an empty document and bakes rotation keys on the child group', () => {
    const registry = modelingExamples as unknown as {
      examples: Array<{ name: string; commands: unknown[] }>
    }
    const example = registry.examples.find(
      (candidate) => candidate.name === 'rotate-child-group',
    )
    expect(example, 'registry carries rotate-child-group').toBeDefined()

    const start = createProject({ id: 'project-d03-example', name: 'D03 example' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    expect(session.revision).toBe(0)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: example!.commands,
    })

    expect(result).toMatchObject({ ok: true, revision: 1 })
    expect(session.revision).toBe(1)

    const forearm = session.document.groups.find(
      (group) => group.id === 'example-forearm',
    )
    expect(forearm?.parentGroupId).toBe('example-arm')
    const tip = findPart(session.document, 'example-tip')
    expect(tip.parentGroupId).toBe('example-forearm')

    const clip = session.document.clips.find(
      (candidate) => candidate.id === 'example-spin',
    )
    expect(clip).toMatchObject({ name: 'Example spin', endFrame: 48, loop: true })

    const track = clip!.tracks.find(
      (candidate) => candidate.nodeId === 'example-forearm',
    )
    expect(track, 'rotation track on example-forearm').toBeDefined()
    expect(track!.keys.map((key) => key.frame)).toEqual([0, 12, 24, 36, 48])

    const s = Math.SQRT1_2
    const expectedRotations = [
      { x: 0, y: 0, z: 0, w: 1 },
      { x: 0, y: s, z: 0, w: s },
      { x: 0, y: 1, z: 0, w: 0 },
      { x: 0, y: s, z: 0, w: -s },
      { x: 0, y: 0, z: 0, w: -1 },
    ]
    track!.keys.forEach((key, index) => {
      expect(key.position).toEqual({ x: 0, y: 0, z: 0 })
      const expected = expectedRotations[index]
      expect(key.rotation.x, `key ${key.frame} rotation.x`).toBeCloseTo(expected.x, 9)
      expect(key.rotation.y, `key ${key.frame} rotation.y`).toBeCloseTo(expected.y, 9)
      expect(key.rotation.z, `key ${key.frame} rotation.z`).toBeCloseTo(expected.z, 9)
      expect(key.rotation.w, `key ${key.frame} rotation.w`).toBeCloseTo(expected.w, 9)
    })
  })
})

// --- R06 save-camera (completion hunk; split from N12/N13 regions) ---
describe('save-camera (R06)', () => {
  it('saves two named poses in one batch and undoes as one step', () => {
    const start = createProject({ id: 'project-r06', name: 'R06' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'save-camera',
          cameraId: 'camera-front',
          name: 'Front',
          position: { x: 0, y: 2, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 50,
        },
        {
          type: 'save-camera',
          cameraId: 'camera-top',
          name: 'Top orthographic',
          position: { x: 0, y: 10, z: 0.001 },
          target: { x: 0, y: 0, z: 0 },
          up: { x: 0, y: 0, z: -1 },
          projection: 'orthographic',
          orthoHeight: 8,
        },
      ],
    })

    expect(result).toMatchObject({
      ok: true,
      revision: 1,
      affected: { cameraIds: ['camera-front', 'camera-top'] },
    })
    expect(session.document.cameras).toEqual([
      {
        id: 'camera-front',
        name: 'Front',
        position: { x: 0, y: 2, z: 10 },
        target: { x: 0, y: 0, z: 0 },
        projection: 'perspective',
        fovDegrees: 50,
      },
      {
        id: 'camera-top',
        name: 'Top orthographic',
        position: { x: 0, y: 10, z: 0.001 },
        target: { x: 0, y: 0, z: 0 },
        up: { x: 0, y: 0, z: -1 },
        projection: 'orthographic',
        orthoHeight: 8,
      },
    ])

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.document.cameras).toBeUndefined()
  })

  it('rejects a duplicate camera id atomically without mutating', () => {
    const start = createProject({ id: 'project-r06-dup', name: 'R06 dup' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const save = (cameraId: string) => ({
      type: 'save-camera' as const,
      cameraId,
      name: 'View',
      position: { x: 0, y: 1, z: 5 },
      target: { x: 0, y: 0, z: 0 },
    })
    const first = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [save('camera-main')],
    })
    expect(first.ok).toBe(true)
    const before = session.document

    const duplicate = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [save('camera-main')],
    })
    expect(duplicate).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 1,
      issues: [
        expect.objectContaining({
          code: 'duplicate-id',
          path: 'commands[0].cameraId',
          field: 'cameraId',
        }),
      ],
    })
    expect(session.document).toBe(before)
    expect(session.revision).toBe(1)
  })
})

// --- R12 set-presentation (completion hunk; split from R07/N15 regions) ---
describe('set-presentation lighting (M08)', () => {
  it('sets ambient/directional, rejects zero direction and negatives, null clears', () => {
    const start = createProject({ id: 'project-m08', name: 'M08' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const set = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'set-presentation',
        ambient: { color: [255, 128, 0], intensity: 0.5 },
        directional: {
          color: [255, 255, 255], intensity: 2,
          direction: { x: -4, y: 0, z: 0 },
        },
      }],
    })
    expect(set.ok).toBe(true)
    expect(session.document.presentation).toEqual({
      ambient: { color: [255, 128, 0], intensity: 0.5 },
      directional: {
        color: [255, 255, 255], intensity: 2,
        direction: { x: -4, y: 0, z: 0 },
      },
    })

    for (const bad of [
      {
        type: 'set-presentation',
        directional: { color: [1, 1, 1], intensity: 1, direction: { x: 0, y: 0, z: 0 } },
      },
      {
        type: 'set-presentation',
        ambient: { color: [1, 1, 1], intensity: -1 },
      },
      {
        type: 'set-presentation',
        directional: { color: [256, 1, 1], intensity: 1, direction: { x: 1, y: 0, z: 0 } },
      },
    ]) {
      const before = session.document
      const rejected = api.execute({ dslVersion: 1, baseRevision: 1, commands: [bad] })
      expect(rejected.ok).toBe(false)
      expect(session.document).toBe(before)
    }

    const cleared = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [{ type: 'set-presentation', ambient: null, directional: null }],
    })
    expect(cleared.ok).toBe(true)
    expect(session.document.presentation).toBeUndefined()
  })
})

describe('set-presentation (R12)', () => {
  it('patches, preserves omission, clears with null, and undoes as one step', () => {
    const start = createProject({ id: 'project-r12', name: 'R12' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const set = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'set-presentation',
          background: [0, 0, 0],
          ditheredLighting: false,
          antialias: false,
        },
      ],
    })
    expect(set.ok).toBe(true)
    expect(session.document.presentation).toEqual({
      background: [0, 0, 0],
      ditheredLighting: false,
      antialias: false,
    })

    const patch = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [{ type: 'set-presentation', antialias: true }],
    })
    expect(patch.ok).toBe(true)
    expect(session.document.presentation).toEqual({
      background: [0, 0, 0],
      ditheredLighting: false,
      antialias: true,
    })

    const cleared = api.execute({
      dslVersion: 1,
      baseRevision: 2,
      commands: [
        {
          type: 'set-presentation',
          background: null,
          ditheredLighting: null,
          antialias: null,
        },
      ],
    })
    expect(cleared.ok).toBe(true)
    expect(session.document.presentation).toBeUndefined()

    expect(session.undo()).toBe(true)
    expect(session.document.presentation).toEqual({
      background: [0, 0, 0],
      ditheredLighting: false,
      antialias: true,
    })
  })

  it('rejects malformed presentation values field-named and atomically', () => {
    const start = createProject({ id: 'project-r12-bad', name: 'R12 bad' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    for (const [field, value] of [
      ['background', [256, 0, 0]],
      ['background', 'red'],
      ['ditheredLighting', 'off'],
      ['antialias', 1],
    ] as const) {
      const result = api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [{ type: 'set-presentation', [field]: value }],
      })
      expect(result.ok, `${field}`).toBe(false)
      expect(JSON.stringify(result)).toContain(field)
      expect(session.document).toBe(start)
      expect(session.revision).toBe(0)
    }
    const emptyPatch = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'set-presentation' }],
    })
    expect(emptyPatch.ok).toBe(false)
    expect(session.document).toBe(start)
  })
})

// --- R06/R07 wiring fog authoring (lowpoly-modler-5pss.3.21) ---
describe('set-presentation orderedFog/localFogVolumes (3.21)', () => {
  const orderedFog = {
    enabled: true,
    density: 0.12,
    clearDistance: 4,
    farDistance: 40,
    levels: 6,
    tint: [200, 210, 220] as const,
  }
  const localFogVolumes = {
    enabled: true,
    maxSamplesPerRay: 6,
    tier: 'marched' as const,
    volumes: [
      {
        id: 'bank-1',
        kind: 'box' as const,
        density: 0.2,
        softness: 0.4,
        center: { x: 0, y: 1, z: 0 },
        halfExtents: { x: 2, y: 1, z: 2 },
      },
      {
        id: 'shaft-1',
        kind: 'cone' as const,
        density: 0.05,
        lightId: 'spot-1',
      },
    ],
  }

  it('patches both records, preserves on omission, clears with null, undoes', () => {
    const start = createProject({ id: 'project-321', name: '3.21' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const set = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'set-presentation',
          orderedFog,
          localFogVolumes,
        },
      ],
    })
    expect(set.ok).toBe(true)
    expect(session.document.presentation?.orderedFog).toEqual(orderedFog)
    expect(session.document.presentation?.localFogVolumes).toEqual(
      localFogVolumes,
    )

    const patch = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'set-presentation', orderedFog: { density: 0.2 } }],
    })
    expect(patch.ok).toBe(true)
    // Ordered fog replaces wholesale; local fog preserves on omission.
    expect(session.document.presentation?.orderedFog).toEqual({ density: 0.2 })
    expect(session.document.presentation?.localFogVolumes).toEqual(
      localFogVolumes,
    )

    const cleared = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [
        { type: 'set-presentation', orderedFog: null, localFogVolumes: null },
      ],
    })
    expect(cleared.ok).toBe(true)
    expect(session.document.presentation).toBeUndefined()

    expect(session.undo()).toBe(true)
    expect(session.document.presentation?.localFogVolumes).toEqual(
      localFogVolumes,
    )
  })

  it('rejects malformed fog records at exact sub-paths atomically', () => {
    const start = createProject({ id: 'project-321-bad', name: '3.21 bad' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const cases: Array<readonly [string, Record<string, unknown>]> = [
      [
        'commands[0].orderedFog.farDistance',
        { type: 'set-presentation', orderedFog: { clearDistance: 10, farDistance: 5 } },
      ],
      [
        'commands[0].orderedFog.density',
        { type: 'set-presentation', orderedFog: { density: 9 } },
      ],
      [
        'commands[0].orderedFog.tint[1]',
        { type: 'set-presentation', orderedFog: { tint: [0, 300, 0] } },
      ],
      [
        'commands[0].localFogVolumes.volumes[0].density',
        {
          type: 'set-presentation',
          localFogVolumes: {
            volumes: [
              {
                id: 'b',
                kind: 'box',
                density: 9,
                center: { x: 0, y: 0, z: 0 },
                halfExtents: { x: 1, y: 1, z: 1 },
              },
            ],
          },
        },
      ],
      [
        'commands[0].localFogVolumes.volumes[0].halfExtents',
        {
          type: 'set-presentation',
          localFogVolumes: {
            volumes: [{ id: 'b', kind: 'box', center: { x: 0, y: 0, z: 0 } }],
          },
        },
      ],
      [
        'commands[0].localFogVolumes.volumes[0].direction',
        {
          type: 'set-presentation',
          localFogVolumes: {
            volumes: [
              {
                id: 'c',
                kind: 'cone',
                apex: { x: 0, y: 0, z: 0 },
                range: 5,
              },
            ],
          },
        },
      ],
      [
        'commands[0].localFogVolumes.volumes[1].id',
        {
          type: 'set-presentation',
          localFogVolumes: {
            volumes: [
              {
                id: 'dup',
                kind: 'sphere',
                center: { x: 0, y: 0, z: 0 },
                radius: 1,
              },
              {
                id: 'dup',
                kind: 'sphere',
                center: { x: 0, y: 0, z: 0 },
                radius: 1,
              },
            ],
          },
        },
      ],
      [
        'commands[0].localFogVolumes.volumes',
        {
          type: 'set-presentation',
          localFogVolumes: { volumes: [] },
        },
      ],
    ]
    for (const [path, command] of cases) {
      const result = api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [command as never],
      })
      expect(result.ok, path).toBe(false)
      expect(JSON.stringify(result)).toContain(path)
      expect(session.document).toBe(start)
      expect(session.revision).toBe(0)
    }
  })

  it('accepts a shaft cone omitting apex/direction/range and a center-alias cone', () => {
    const start = createProject({ id: 'project-321-cones', name: '3.21 cones' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'set-presentation',
          localFogVolumes: {
            volumes: [
              { id: 'shaft', kind: 'cone', lightId: 'spot-1' },
              {
                id: 'cone',
                kind: 'cone',
                center: { x: 0, y: 2, z: 0 },
                direction: { x: 0, y: -1, z: 0 },
                range: 8,
              },
            ],
          },
        },
      ],
    })
    expect(result.ok).toBe(true)
    expect(session.document.presentation?.localFogVolumes?.volumes).toHaveLength(2)
  })
})

// --- R05 cinematic tone authoring (lowpoly-modler-5pss.3.14) ---
describe('set-presentation cinematicTone (3.14)', () => {
  const cinematicTone = {
    enabled: true,
    blackPoint: 0.05,
    shadowFloor: 0.1,
    exposure: 1.4,
    shoulder: 0.6,
    bands: 12,
    strength: 0.8,
    cellPx: 3,
    restCellSize: 0.05,
    anchor: 'screen' as const,
    localCoupling: 'legacy' as const,
  }

  it('patches the record, preserves on omission, clears with null, undoes', () => {
    const start = createProject({ id: 'project-314', name: '3.14' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const set = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'set-presentation', cinematicTone }],
    })
    expect(set.ok).toBe(true)
    expect(session.document.presentation?.cinematicTone).toEqual(cinematicTone)

    const patch = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [
        { type: 'set-presentation', cinematicTone: { exposure: 2 } },
      ],
    })
    expect(patch.ok).toBe(true)
    // The tone record replaces wholesale; other fields preserve by omission.
    expect(session.document.presentation?.cinematicTone).toEqual({
      exposure: 2,
    })

    const cleared = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'set-presentation', cinematicTone: null }],
    })
    expect(cleared.ok).toBe(true)
    expect(session.document.presentation).toBeUndefined()

    expect(session.undo()).toBe(true)
    expect(session.document.presentation?.cinematicTone).toEqual({
      exposure: 2,
    })
  })

  it('accepts an empty record (all defaults) and boundary values', () => {
    const start = createProject({ id: 'project-314-empty', name: '3.14 empty' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'set-presentation',
          cinematicTone: {
            blackPoint: 0.999,
            shadowFloor: 0,
            exposure: 32,
            bands: 2,
            cellPx: 16,
            restCellSize: 10,
          },
        },
      ],
    })
    expect(result.ok).toBe(true)
    expect(session.document.presentation?.cinematicTone?.bands).toBe(2)
  })

  it('rejects malformed tone records at exact sub-paths atomically', () => {
    const start = createProject({ id: 'project-314-bad', name: '3.14 bad' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const cases: Array<readonly [string, Record<string, unknown>]> = [
      [
        'commands[0].cinematicTone.blackPoint',
        { type: 'set-presentation', cinematicTone: { blackPoint: 1 } },
      ],
      [
        'commands[0].cinematicTone.shadowFloor',
        { type: 'set-presentation', cinematicTone: { shadowFloor: -0.1 } },
      ],
      [
        'commands[0].cinematicTone.exposure',
        { type: 'set-presentation', cinematicTone: { exposure: 33 } },
      ],
      [
        'commands[0].cinematicTone.shoulder',
        { type: 'set-presentation', cinematicTone: { shoulder: 1.5 } },
      ],
      [
        'commands[0].cinematicTone.bands',
        { type: 'set-presentation', cinematicTone: { bands: 2.5 } },
      ],
      [
        'commands[0].cinematicTone.bands',
        { type: 'set-presentation', cinematicTone: { bands: 1 } },
      ],
      [
        'commands[0].cinematicTone.strength',
        { type: 'set-presentation', cinematicTone: { strength: 2 } },
      ],
      [
        'commands[0].cinematicTone.cellPx',
        { type: 'set-presentation', cinematicTone: { cellPx: 0 } },
      ],
      [
        'commands[0].cinematicTone.restCellSize',
        { type: 'set-presentation', cinematicTone: { restCellSize: 0 } },
      ],
      [
        'commands[0].cinematicTone.anchor',
        { type: 'set-presentation', cinematicTone: { anchor: 'world' } },
      ],
      [
        'commands[0].cinematicTone.localCoupling',
        { type: 'set-presentation', cinematicTone: { localCoupling: 'coupled' } },
      ],
      [
        'commands[0].cinematicTone.enabled',
        { type: 'set-presentation', cinematicTone: { enabled: 'yes' } },
      ],
      [
        'commands[0].cinematicTone',
        { type: 'set-presentation', cinematicTone: { unknownField: 1 } },
      ],
      [
        'commands[0].cinematicTone',
        { type: 'set-presentation', cinematicTone: 7 },
      ],
    ]
    for (const [path, command] of cases) {
      const result = api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [command as never],
      })
      expect(result.ok, path).toBe(false)
      expect(JSON.stringify(result)).toContain(path)
      expect(session.document).toBe(start)
      expect(session.revision).toBe(0)
    }
  })

  it('keeps cinematic project lanes unauthorable via property commands (boundary premise, 3.14 §3)', () => {
    // Tone *lanes* (`cinematicExposure` etc.) have no property-command
    // authoring path: the live project dispatch accepts only the fog
    // subset, so no authored document can carry a tone lane. That is
    // why the document/manifest boundary registries deliberately keep
    // rejecting tone lanes instead of composing the cinematic registry.
    const start = createProject({
      id: 'project-314-lanes',
      name: '3.14 lanes',
      clips: [
        { id: 'clip-tone', name: 'Tone', endFrame: 24, loop: false, tracks: [] },
      ],
    })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'set-property-key',
          clipId: 'clip-tone',
          targetKind: 'project',
          targetId: 'project',
          property: 'cinematicExposure',
          frame: 0,
          value: 2,
        } as never,
      ],
    })
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('commands[0].property')
    expect(session.revision).toBe(0)
    expect(session.document.clips[0].propertyTracks).toBeUndefined()
  })
})

describe('set-presentation seededParticles (3.24)', () => {
  const seededParticles = {
    enabled: true,
    maxLiveParticles: 512,
    levels: 4,
    orderedStrength: 0.9,
    emitters: [
      {
        id: 'dust-1',
        preset: 'dust' as const,
        spawnRate: 24,
        lifetimeSeconds: 6,
        drag: 0.05,
        peakAlpha: 0.35,
        startSize: 0.015,
        endSize: 0.03,
      },
      { id: 'jet-1', preset: 'exhaust' as const, parentId: null },
    ],
  }

  it('patches the config, preserves on omission, clears with null, undoes', () => {
    const start = createProject({ id: 'project-324', name: '3.24' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const set = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'set-presentation', seededParticles }],
    })
    expect(set.ok).toBe(true)
    expect(session.document.presentation?.seededParticles).toEqual(
      seededParticles,
    )

    // Full-record replace semantics: a later patch replaces wholesale.
    const patch = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [
        {
          type: 'set-presentation',
          seededParticles: { emitters: [{ id: 'haze-1', preset: 'haze' }] },
        },
      ],
    })
    expect(patch.ok).toBe(true)
    expect(session.document.presentation?.seededParticles).toEqual({
      emitters: [{ id: 'haze-1', preset: 'haze' }],
    })

    const cleared = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'set-presentation', seededParticles: null }],
    })
    expect(cleared.ok).toBe(true)
    expect(session.document.presentation).toBeUndefined()

    expect(session.undo()).toBe(true)
    expect(session.document.presentation?.seededParticles).toEqual({
      emitters: [{ id: 'haze-1', preset: 'haze' }],
    })
  })

  it('rejects malformed configs at exact nested paths atomically', () => {
    const start = createProject({ id: 'project-324-bad', name: '3.24 bad' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const cases: Array<readonly [string, Record<string, unknown>]> = [
      [
        'commands[0].seededParticles.emitters[0].spawnRate',
        {
          type: 'set-presentation',
          seededParticles: { emitters: [{ id: 'dust-1', spawnRate: 999 }] },
        },
      ],
      [
        'commands[0].seededParticles.emitters[0].lifetimeSeconds',
        {
          type: 'set-presentation',
          seededParticles: {
            emitters: [{ id: 'dust-1', lifetimeSeconds: 31 }],
          },
        },
      ],
      [
        'commands[0].seededParticles.emitters[0].preset',
        {
          type: 'set-presentation',
          seededParticles: { emitters: [{ id: 'dust-1', preset: 'smoke' }] },
        },
      ],
      [
        'commands[0].seededParticles.emitters',
        { type: 'set-presentation', seededParticles: { emitters: [] } },
      ],
      [
        'commands[0].seededParticles.emitters[0]',
        {
          type: 'set-presentation',
          seededParticles: { emitters: [{ id: 'dust-1', bogus: 1 }] },
        },
      ],
    ]
    for (const [path, command] of cases) {
      const result = api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [command as never],
      })
      expect(result.ok, path).toBe(false)
      expect(JSON.stringify(result)).toContain(path)
      expect(session.document).toBe(start)
      expect(session.revision).toBe(0)
    }
  })

  it('keeps seeded lanes unauthorable via property commands (boundary premise, 3.24 §4)', () => {
    // Seeded *lanes* (`vfx` per-emitter + project `seededParticles*`)
    // have no property-command authoring path: the DSL selector rejects
    // the `vfx` target kind and the live project dispatch accepts only
    // the fog subset, so no authored document can carry a seeded lane.
    // That is why the document/manifest boundary registries keep
    // rejecting seeded lanes instead of composing the merged seeded
    // registry (pinned in document/projectManifest tests).
    const start = createProject({
      id: 'project-324-lanes',
      name: '3.24 lanes',
      clips: [
        { id: 'clip-seeded', name: 'Seeded', endFrame: 24, loop: false, tracks: [] },
      ],
    })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const cases: Array<Record<string, unknown>> = [
      {
        type: 'set-property-key',
        clipId: 'clip-seeded',
        targetKind: 'vfx',
        targetId: 'dust-1',
        property: 'seededParticleSpawnRate',
        frame: 0,
        value: 3,
      },
      {
        type: 'set-property-key',
        clipId: 'clip-seeded',
        targetKind: 'project',
        targetId: 'project',
        property: 'seededParticlesEnabled',
        frame: 0,
        value: true,
      },
    ]
    for (const command of cases) {
      const result = api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [command as never],
      })
      expect(result.ok).toBe(false)
      expect(JSON.stringify(result)).toContain('commands[0]')
      expect(session.revision).toBe(0)
      expect(session.document.clips[0].propertyTracks).toBeUndefined()
    }
  })
})

// --- R13 presentation outlines (completion hunk) ---
describe('set-presentation outlines (R13)', () => {
  it('patches outlines, clears with null, removes record when empty, undoes', () => {
    const start = createProject({ id: 'project-r13', name: 'R13' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const set = api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [{ type: 'set-presentation', outlines: true }],
    })
    expect(set.ok).toBe(true)
    expect(session.document.presentation).toEqual({ outlines: true })
    // Display-only: geometry records untouched.
    expect(session.document.parts).toBe(start.parts)
    expect(session.document.groups).toBe(start.groups)

    const cleared = api.execute({
      dslVersion: 1, baseRevision: 1,
      commands: [{ type: 'set-presentation', outlines: null }],
    })
    expect(cleared.ok).toBe(true)
    expect(session.document.presentation).toBeUndefined()
    expect(session.undo()).toBe(true)
    expect(session.document.presentation).toEqual({ outlines: true })
  })

  it('rejects non-boolean outlines field-named and atomically', () => {
    const start = createProject({ id: 'project-r13-bad', name: 'R13 bad' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const result = api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [{ type: 'set-presentation', outlines: 'yes' }],
    })
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('outlines')
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
  })
})

// --- G01 randomize-vertices (completion hunk) ---
describe('randomize-vertices (G01)', () => {
  function rockDocument() {
    const rock = createPrimitivePart({
      id: 'part-rock',
      name: 'Rock',
      kind: 'sphere',
      segments: 8,
      transform: createIdentityTransform(),
    })
    return createProject({ id: 'project-g01', name: 'G01', parts: [rock] })
  }

  function setupRock(lockedPartIds: string[] = []) {
    const session = new EditorSession(rockDocument())
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({ lockedPartIds }),
    })
    return { session, api }
  }

  const jitter = (overrides: Record<string, unknown> = {}) => ({
    type: 'randomize-vertices',
    partId: 'part-rock',
    seed: 42,
    amplitudes: { x: 0.1, y: 0.05, z: 0.02 },
    ...overrides,
  })

  const positionsOf = (session: EditorSession) =>
    session.document.parts[0].mesh.vertices.map((v) => ({ ...v.position }))

  it('two equal seeds deform identically; a different seed differs; displacements stay within amplitudes', () => {
    const first = setupRock()
    expect(first.api.execute({ dslVersion: 1, baseRevision: 0, commands: [jitter()] }).ok).toBe(true)
    const second = setupRock()
    expect(second.api.execute({ dslVersion: 1, baseRevision: 0, commands: [jitter()] }).ok).toBe(true)
    expect(positionsOf(second.session)).toEqual(positionsOf(first.session))

    const other = setupRock()
    expect(other.api.execute({ dslVersion: 1, baseRevision: 0, commands: [jitter({ seed: 43 })] }).ok).toBe(true)
    expect(positionsOf(other.session)).not.toEqual(positionsOf(first.session))

    const start = rockDocument()
    const amps = { x: 0.1, y: 0.05, z: 0.02 }
    first.session.document.parts[0].mesh.vertices.forEach((vertex, index) => {
      const before = start.parts[0].mesh.vertices[index].position
      expect(Math.abs(vertex.position.x - before.x)).toBeLessThanOrEqual(amps.x)
      expect(Math.abs(vertex.position.y - before.y)).toBeLessThanOrEqual(amps.y)
      expect(Math.abs(vertex.position.z - before.z)).toBeLessThanOrEqual(amps.z)
    })
    // Topology/UV identity preserved: same ids, loops and order.
    expect(first.session.document.parts[0].mesh.faces).toEqual(start.parts[0].mesh.faces)
    expect(
      first.session.document.parts[0].mesh.vertices.map((v) => v.id),
    ).toEqual(start.parts[0].mesh.vertices.map((v) => v.id))
  })

  it('pinned vertices remain fixed', () => {
    const start = rockDocument()
    const pinnedId = start.parts[0].mesh.vertices[3].id
    const pinnedBefore = { ...start.parts[0].mesh.vertices[3].position }
    const { session, api } = setupRock()
    expect(api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [jitter({ pinnedVertexIds: [pinnedId] })],
    }).ok).toBe(true)
    const pinned = session.document.parts[0].mesh.vertices.find((v) => v.id === pinnedId)!
    expect(pinned.position).toEqual(pinnedBefore)
  })

  it('zero amplitudes are a no-op after validation; locked and unknown targets reject', () => {
    const { session, api } = setupRock()
    const before = session.document
    expect(api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [jitter({ amplitudes: { x: 0, y: 0, z: 0 } })],
    }).ok).toBe(true)
    expect(session.document).toBe(before)

    const locked = setupRock(['part-rock'])
    const lockedResult = locked.api.execute({
      dslVersion: 1, baseRevision: 0, commands: [jitter()],
    })
    expect(lockedResult.ok).toBe(false)
    expect(JSON.stringify(lockedResult)).toContain('part-locked')

    const unknownPin = api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [jitter({ pinnedVertexIds: ['missing-vertex'] })],
    })
    expect(unknownPin.ok).toBe(false)
    if (!unknownPin.ok) {
      expect(unknownPin.issues).toContainEqual(
        expect.objectContaining({ code: 'unknown-vertex', field: 'pinnedVertexIds' }),
      )
    }
    expect(session.document).toBe(before)
  })

  it('rejects negative amplitudes and collapses/inversions atomically', () => {
    const { session, api } = setupRock()
    const start = session.document
    const badAmp = api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [jitter({ amplitudes: { x: -1, y: 0, z: 0 } })],
    })
    expect(badAmp.ok).toBe(false)
    if (!badAmp.ok) {
      expect(badAmp.issues).toContainEqual(
        expect.objectContaining({ code: 'invalid-amplitude', field: 'amplitudes' }),
      )
    }

    const huge = api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [jitter({ seed: 7, amplitudes: { x: 100, y: 100, z: 100 } })],
    })
    expect(huge.ok).toBe(false)
    if (!huge.ok) {
      expect(huge.issues).toContainEqual(
        expect.objectContaining({ code: 'collapsed-geometry' }),
      )
    }
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})

describe('taper-part (G02)', () => {
  function hullDocument() {
    const hull = createPrimitivePart({
      id: 'part-hull',
      name: 'Hull',
      kind: 'box',
      transform: createIdentityTransform(),
    })
    return createProject({ id: 'project-g02', name: 'G02', parts: [hull] })
  }

  function setupHull(lockedPartIds: string[] = []) {
    const session = new EditorSession(hullDocument())
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({ lockedPartIds }),
    })
    return { session, api }
  }

  const taper = (overrides: Record<string, unknown> = {}) => ({
    type: 'taper-part',
    partId: 'part-hull',
    axis: 'y',
    startFactor: 1,
    endFactor: 0.25,
    ...overrides,
  })

  const vertexAt = (session: EditorSession, x: number, y: number, z: number) =>
    session.document.parts[0].mesh.vertices.find(
      (vertex) =>
        Math.abs(vertex.position.x - x) < 1e-9 &&
        Math.abs(vertex.position.y - y) < 1e-9 &&
        Math.abs(vertex.position.z - z) < 1e-9,
    )

  it('tapers a box into a hull along y, retaining face ids, UVs and axial ends', () => {
    const { session, api } = setupHull()
    const beforeFaces = session.document.parts[0].mesh.faces.map((face) => ({
      id: face.id,
      uvs: face.uvs === null ? null : face.uvs.map((uv) => ({ ...uv })),
    }))
    expect(api.execute({ dslVersion: 1, baseRevision: 0, commands: [taper()] }).ok).toBe(true)
    expect(vertexAt(session, -0.5, -0.5, -0.5)).toBeDefined()
    expect(vertexAt(session, 0.125, 0.5, 0.125)).toBeDefined()
    expect(vertexAt(session, -0.125, 0.5, -0.125)).toBeDefined()
    expect(vertexAt(session, 0.5, 0.5, 0.5)).toBeUndefined()
    const afterFaces = session.document.parts[0].mesh.faces.map((face) => ({
      id: face.id,
      uvs: face.uvs === null ? null : face.uvs.map((uv) => ({ ...uv })),
    }))
    expect(afterFaces).toEqual(beforeFaces)
  })

  it('interpolates factors linearly and scales about the transverse centre on x', () => {
    const { session, api } = setupHull()
    expect(api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [taper({ axis: 'x', startFactor: 0.5, endFactor: 2 })],
    }).ok).toBe(true)
    expect(vertexAt(session, -0.5, -0.25, -0.25)).toBeDefined()
    expect(vertexAt(session, 0.5, 1, 1)).toBeDefined()
    expect(vertexAt(session, 0.5, 0.5, 0.5)).toBeUndefined()
  })

  it('rejects zero and negative factors by field, atomically', () => {
    const { session, api } = setupHull()
    const start = session.document
    for (const [field, value] of [
      ['startFactor', 0],
      ['endFactor', 0],
      ['startFactor', -1],
      ['endFactor', Number.NaN],
    ] as const) {
      const bad = { dslVersion: 1, baseRevision: 0, commands: [taper({ [field]: value })] }
      const issues = validateEditBatch(bad)
      expect(issues.some(
        (i) => i.code === 'invalid-taper-factor' && i.field === field,
      ), `${field}=${String(value)}`).toBe(true)
      expect(api.execute(bad).ok).toBe(false)
      expect(session.document).toBe(start)
      expect(session.canUndo).toBe(false)
    }
  })

  it('locked parts reject; identity taper keeps positions; overflow collapses atomically', () => {
    const locked = setupHull(['part-hull'])
    const lockedStart = locked.session.document
    expect(locked.api.execute({ dslVersion: 1, baseRevision: 0, commands: [taper()] }).ok).toBe(false)
    expect(locked.session.document).toBe(lockedStart)

    const identity = setupHull()
    const identityStart = identity.session.document
    expect(identity.api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [taper({ startFactor: 1, endFactor: 1 })],
    }).ok).toBe(true)
    expect(identity.session.document.parts[0].mesh.vertices)
      .toEqual(identityStart.parts[0].mesh.vertices)

    const huge = setupHull()
    const hugeStart = huge.session.document
    const overflow = huge.api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [taper({ startFactor: 1e308, endFactor: 1e308 })],
    })
    expect(overflow.ok).toBe(false)
    if (!overflow.ok) {
      expect(overflow.issues).toContainEqual(
        expect.objectContaining({ code: 'collapsed-geometry' }),
      )
    }
    expect(huge.session.document).toBe(hugeStart)
    expect(huge.session.canUndo).toBe(false)
  })

  it('identity taper (1,1) on disparate transverse ranges returns the identical document', () => {
    const hull = createPrimitivePart({
      id: 'part-hull',
      name: 'Hull',
      kind: 'box',
      transform: createIdentityTransform(),
    })
    const stretched = {
      ...hull,
      mesh: {
        ...hull.mesh,
        vertices: hull.mesh.vertices.map((vertex) => ({
          ...vertex,
          position: {
            x: vertex.position.x < 0 ? 0.1 : 100,
            y: vertex.position.y,
            z: vertex.position.z < 0 ? -50 : 25,
          },
        })),
      },
    }
    const start = createProject({
      id: 'project-g02-identity',
      name: 'G02 identity',
      parts: [stretched],
    })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const result = api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [taper({ startFactor: 1, endFactor: 1 })],
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.revision).toBe(0)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document.parts[0].mesh.vertices).toBe(start.parts[0].mesh.vertices)
  })
})

describe('connect-points (G06)', () => {
  function rotatedAssemblyDocument(parentScale = { x: 2, y: 2, z: 2 }) {
    const assembly = createGroup({
      id: 'g-assembly',
      name: 'Assembly',
      transform: {
        position: { x: 5, y: 0, z: 0 },
        rotation: {
          x: 0,
          y: Math.sin(Math.PI / 12),
          z: 0,
          w: Math.cos(Math.PI / 12),
        },
        scale: parentScale,
        pivot: { x: 0, y: 0, z: 0 },
      },
    })
    return createProject({ id: 'project-g06', name: 'G06', groups: [assembly] })
  }

  const connect = (overrides: Record<string, unknown> = {}) => ({
    type: 'connect-points',
    primitive: 'cylinder',
    from: { x: 0, y: 0, z: 0 },
    to: { x: 3, y: 4, z: 0 },
    size: 0.5,
    ...overrides,
  })

  const partById = (session: EditorSession, id: string) =>
    session.document.parts.find((part) => part.id === id)!

  const rotatedEnds = (session: EditorSession, partId: string) => {
    const part = partById(session, partId)
    const q = new THREE.Quaternion(
      part.rotation.x, part.rotation.y, part.rotation.z, part.rotation.w,
    )
    const dir = new THREE.Vector3(0, 1, 0).applyQuaternion(q)
    const half = new THREE.Vector3(
      part.position.x, part.position.y, part.position.z,
    )
    const along = dir.multiplyScalar(part.scale.y / 2)
    return {
      from: half.clone().sub(along),
      to: half.clone().add(along),
    }
  }

  it('diagonal cylinder strut reaches both endpoints exactly', () => {
    const session = new EditorSession(createProject({ id: 'project-g06-a', name: 'G06a' }))
    const api = createLiveEditorApi({ session })
    const result = api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [connect({ partId: 'part-strut' })],
    })
    expect(result.ok).toBe(true)
    const part = partById(session, 'part-strut')
    expect(part.mesh.vertices).toHaveLength(16)
    expect(part.scale).toEqual({ x: 0.5, y: 5, z: 0.5 })
    expect(part.position).toEqual({ x: 1.5, y: 2, z: 0 })
    const ends = rotatedEnds(session, 'part-strut')
    expect(ends.from.toArray().map((v) => Math.round(v * 1e9) / 1e9)).toEqual([0, 0, 0])
    expect(ends.to.toArray().map((v) => Math.round(v * 1e9) / 1e9)).toEqual([3, 4, 0])
    // Cylinder diameter equals the transverse size.
    const maxRadial = Math.max(
      ...part.mesh.vertices.map((v) => Math.hypot(v.position.x, v.position.z)),
    )
    expect(maxRadial * part.scale.x).toBeCloseTo(0.25, 12)
  })

  it('connects under a rotated assembly in world endpoints with parent-local pose', () => {
    const session = new EditorSession(rotatedAssemblyDocument())
    const api = createLiveEditorApi({ session })
    const from = { x: 5, y: 1, z: 0 }
    const to = { x: 8, y: 5, z: 2 }
    expect(api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [connect({
        partId: 'part-strut',
        primitive: 'box',
        from, to, size: 1,
        parentGroupId: 'g-assembly',
      })],
    }).ok).toBe(true)

    const part = partById(session, 'part-strut')
    expect(part.parentGroupId).toBe('g-assembly')
    // World ends through the parent chain land on the requested endpoints.
    const parentWorld = createNodeWorldMatrix(
      session.document.groups[0], session.document,
    )
    const ends = rotatedEnds(session, 'part-strut')
    const worldFrom = ends.from.clone().applyMatrix4(parentWorld)
    const worldTo = ends.to.clone().applyMatrix4(parentWorld)
    expect(worldFrom.toArray().map((v) => Math.round(v * 1e6) / 1e6))
      .toEqual([from.x, from.y, from.z])
    expect(worldTo.toArray().map((v) => Math.round(v * 1e6) / 1e6))
      .toEqual([to.x, to.y, to.z])
    // Uniform parent scale 2 halves the local transverse size.
    expect(part.scale.x).toBeCloseTo(0.5, 12)
    expect(part.scale.z).toBeCloseTo(0.5, 12)
  })

  it('zero length, bad size, shear parents and locked parents reject atomically', () => {
    const session = new EditorSession(rotatedAssemblyDocument())
    const api = createLiveEditorApi({ session })
    const start = session.document

    const zero = api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [connect({ from: { x: 1, y: 1, z: 1 }, to: { x: 1, y: 1, z: 1 } })],
    })
    expect(zero.ok).toBe(false)
    if (!zero.ok) {
      expect(zero.issues).toContainEqual(expect.objectContaining({
        code: 'zero-extent', field: 'to',
      }))
    }
    expect(session.document).toBe(start)

    const badSize = { dslVersion: 1, baseRevision: 0, commands: [connect({ size: 0 })] }
    expect(validateEditBatch(badSize)).toContainEqual(expect.objectContaining({
      code: 'invalid-dimensions', field: 'size',
    }))
    expect(api.execute(badSize).ok).toBe(false)
    expect(session.document).toBe(start)

    const shearedSession = new EditorSession(
      rotatedAssemblyDocument({ x: 2, y: 1, z: 1 }),
    )
    const shearedApi = createLiveEditorApi({ session: shearedSession })
    const shearedStart = shearedSession.document
    const sheared = shearedApi.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [connect({ parentGroupId: 'g-assembly' })],
    })
    expect(sheared.ok).toBe(false)
    if (!sheared.ok) {
      expect(sheared.issues).toContainEqual(expect.objectContaining({
        code: 'parent-shear', field: 'parentGroupId',
      }))
    }
    expect(shearedSession.document).toBe(shearedStart)
  })
})

describe('bend-part (G03)', () => {
  function stripDocument(halfHeight = 0.5) {
    const vertices = [
      { id: 'v-0', position: { x: -1, y: -halfHeight, z: 0 } },
      { id: 'v-1', position: { x: -1, y: halfHeight, z: 0 } },
      { id: 'v-2', position: { x: 0, y: -halfHeight, z: 0 } },
      { id: 'v-3', position: { x: 0, y: halfHeight, z: 0 } },
      { id: 'v-4', position: { x: 1, y: -halfHeight, z: 0 } },
      { id: 'v-5', position: { x: 1, y: halfHeight, z: 0 } },
    ]
    const uvs = [
      { u: 0, v: 0 }, { u: 0, v: 1 }, { u: 0.5, v: 0 },
      { u: 0.5, v: 1 }, { u: 1, v: 0 }, { u: 1, v: 1 },
    ]
    const faces = [
      {
        id: 'face-seg-0',
        vertexIds: ['v-0', 'v-2', 'v-3', 'v-1'],
        baseColor: [200, 100, 50, 255] as Rgba,
        textureId: null,
        slot: null,
        uvs: null,
      },
      {
        id: 'face-seg-1',
        vertexIds: ['v-2', 'v-4', 'v-5', 'v-3'],
        baseColor: [200, 100, 50, 255] as Rgba,
        textureId: null,
        slot: null,
        uvs: null,
      },
    ]
    void uvs
    const part = createPart({
      id: 'part-strip',
      name: 'Strip',
      mesh: { vertices, faces },
    })
    return createProject({ id: 'project-g03', name: 'G03', parts: [part] })
  }

  function setupStrip(halfHeight = 0.5, lockedPartIds: string[] = []) {
    const session = new EditorSession(stripDocument(halfHeight))
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({ lockedPartIds }),
    })
    return { session, api }
  }

  const bend = (overrides: Record<string, unknown> = {}) => ({
    type: 'bend-part',
    partId: 'part-strip',
    axis: 'x',
    transverseAxis: 'y',
    angleDegrees: 30,
    ...overrides,
  })

  const vertexById = (session: EditorSession, id: string) =>
    session.document.parts[0].mesh.vertices.find((vertex) => vertex.id === id)!

  it('bends a segmented strip 30 degrees along a circular arc, preserving topology', () => {
    const { session, api } = setupStrip()
    const beforeFaces = session.document.parts[0].mesh.faces.map((face) => ({
      id: face.id,
      vertexIds: [...face.vertexIds],
    }))
    expect(api.execute({ dslVersion: 1, baseRevision: 0, commands: [bend()] }).ok).toBe(true)

    // Centre station (s=0) is unchanged; the +x end follows the arc:
    // radius R = L/θ = 2/(π/6), φ = θ·s/L = 15° at s=1, radial offset dv.
    const centre = vertexById(session, 'v-3').position
    expect(centre.x).toBeCloseTo(0, 12)
    expect(centre.y).toBeCloseTo(0.5, 12)
    expect(centre.z).toBe(0)
    const radius = 2 / (Math.PI / 6)
    const phi = (Math.PI / 6) * (1 / 2)
    const dv = 0.5
    const expectedX = (radius + dv) * Math.sin(phi)
    const expectedY = -radius + (radius + dv) * Math.cos(phi)
    const end = vertexById(session, 'v-5').position
    expect(end.x).toBeCloseTo(expectedX, 9)
    expect(end.y).toBeCloseTo(expectedY, 9)
    expect(end.z).toBe(0)
    // The -x end mirrors in x, same y (arc symmetric about the centre).
    expect(vertexById(session, 'v-1').position.x).toBeCloseTo(-expectedX, 9)
    expect(vertexById(session, 'v-1').position.y).toBeCloseTo(expectedY, 9)

    expect(session.document.parts[0].mesh.faces.map((face) => ({
      id: face.id,
      vertexIds: [...face.vertexIds],
    }))).toEqual(beforeFaces)

    // Undo restores positions exactly.
    expect(session.undo()).toBe(true)
    expect(vertexById(session, 'v-5').position).toEqual({ x: 1, y: 0.5, z: 0 })
  })

  it('zero angle is an explicit no-op returning the identical document', () => {
    const { session, api } = setupStrip()
    const start = session.document
    const result = api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [bend({ angleDegrees: 0 })],
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.revision).toBe(0)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects foldovers, angles past 180, same-axis pairs and locked parts atomically', () => {
    // Inner radius not positive: transverse half-extent 3 > R = 2/π at 180°.
    const fat = setupStrip(3)
    const fatStart = fat.session.document
    const folded = fat.api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [bend({ angleDegrees: 180 })],
    })
    expect(folded.ok).toBe(false)
    if (!folded.ok) {
      expect(folded.issues).toContainEqual(
        expect.objectContaining({ code: 'collapsed-geometry', field: 'angleDegrees' }),
      )
    }
    expect(fat.session.document).toBe(fatStart)

    const { session, api } = setupStrip()
    const start = session.document
    const cases: Array<{ raw: unknown; code: string; path: string; field: string }> = [
      {
        raw: { dslVersion: 1, baseRevision: 0, commands: [bend({ angleDegrees: 181 })] },
        code: 'invalid-bend-angle',
        path: 'commands[0].angleDegrees',
        field: 'angleDegrees',
      },
      {
        raw: { dslVersion: 1, baseRevision: 0, commands: [bend({ transverseAxis: 'x' })] },
        code: 'invalid-axis',
        path: 'commands[0].transverseAxis',
        field: 'transverseAxis',
      },
    ]
    for (const { raw, code, path, field } of cases) {
      expect(validateEditBatch(raw)).toContainEqual(
        expect.objectContaining({ code, path, field }),
      )
      expect(api.execute(raw).ok).toBe(false)
      expect(session.document).toBe(start)
    }

    const locked = setupStrip(0.5, ['part-strip'])
    const lockedStart = locked.session.document
    expect(locked.api.execute({
      dslVersion: 1, baseRevision: 0, commands: [bend()],
    }).ok).toBe(false)
    expect(locked.session.document).toBe(lockedStart)
  })
})

describe('distribute-details (G08)', () => {
  function rivetDocument() {
    const rivet = createPrimitivePart({
      id: 'part-rivet',
      name: 'Rivet',
      kind: 'box',
      transform: createIdentityTransform(),
    })
    const slab = createPrimitivePart({
      id: 'part-slab',
      name: 'Slab',
      kind: 'box',
      transform: {
        ...createIdentityTransform(),
        scale: { x: 4, y: 0.5, z: 2 },
      },
    })
    const post = createPrimitivePart({
      id: 'part-post',
      name: 'Post',
      kind: 'box',
      transform: {
        ...createIdentityTransform(),
        position: { x: 6, y: 1, z: 0 },
        scale: { x: 1, y: 2, z: 1 },
      },
    })
    return createProject({
      id: 'project-g08',
      name: 'G08',
      parts: [rivet, slab, post],
    })
  }

  function setupRivets(lockedPartIds: string[] = []) {
    const session = new EditorSession(rivetDocument())
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({ lockedPartIds }),
    })
    return { session, api }
  }

  const distribute = (overrides: Record<string, unknown> = {}) => ({
    type: 'distribute-details',
    partId: 'part-rivet',
    idPrefix: 'rivet',
    faceIds: ['part-slab-face-top', 'part-post-face-front'],
    seed: 42,
    count: 6,
    ...overrides,
  })

  const copyPositions = (session: EditorSession) =>
    session.document.parts
      .filter((part) => part.id.startsWith('rivet-'))
      .map((part) => ({ id: part.id, position: { ...part.position } }))

  const onSelectedFace = (p: { x: number; y: number; z: number }): string | null => {
    // Slab top: y=0.25, x∈[-2,2], z∈[-1,1]. Post front: z=0.5, x∈[5.5,6.5], y∈[0,2].
    if (Math.abs(p.y - 0.25) < 1e-9 && p.x >= -2 && p.x <= 2 && p.z >= -1 && p.z <= 1) {
      return 'slab-top'
    }
    if (Math.abs(p.z - 0.5) < 1e-9 && p.x >= 5.5 && p.x <= 6.5 && p.y >= 0 && p.y <= 2) {
      return 'post-front'
    }
    return null
  }

  it('scatters repeatable rivets over two unequal surfaces, every anchor on a selected face', () => {
    const first = setupRivets()
    expect(first.api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [distribute({ alignToNormal: true, minSeparation: 0.25 })],
    }).ok).toBe(true)
    const copies = copyPositions(first.session)
    expect(copies).toHaveLength(6)
    expect(copies.map((copy) => copy.id).sort()).toEqual(
      ['rivet-1', 'rivet-2', 'rivet-3', 'rivet-4', 'rivet-5', 'rivet-6'],
    )
    const surfaces = new Set<string>()
    for (const copy of copies) {
      const surface = onSelectedFace(copy.position)
      expect(surface, `${copy.id} at ${JSON.stringify(copy.position)}`).not.toBeNull()
      surfaces.add(surface!)
      // Normal alignment: slab-top copies keep +Y up; post-front copies map +Y to +Z.
      const part = first.session.document.parts.find((p) => p.id === copy.id)!
      const q = new THREE.Quaternion(
        part.rotation.x, part.rotation.y, part.rotation.z, part.rotation.w,
      )
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(q)
      if (surface === 'slab-top') {
        expect(up.y).toBeCloseTo(1, 6)
      } else {
        expect(up.z).toBeCloseTo(1, 6)
      }
    }
    expect(surfaces.size).toBeGreaterThan(0)

    // Same seed + input reproduces identical anchors; different seed differs.
    const second = setupRivets()
    expect(second.api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [distribute({ alignToNormal: true, minSeparation: 0.25 })],
    }).ok).toBe(true)
    expect(copyPositions(second.session)).toEqual(copies)

    const other = setupRivets()
    expect(other.api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [distribute({ seed: 43, alignToNormal: true, minSeparation: 0.25 })],
    }).ok).toBe(true)
    expect(copyPositions(other.session)).not.toEqual(copies)
    // Source rivet untouched.
    expect(first.session.document.parts[0].position).toEqual({ x: 0, y: 0, z: 0 })
  })

  it('unsatisfiable separation leaves no copies; validation and locks are atomic', () => {
    const { session, api } = setupRivets()
    const start = session.document
    const impossible = api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [distribute({ count: 4, minSeparation: 100 })],
    })
    expect(impossible.ok).toBe(false)
    if (!impossible.ok) {
      expect(impossible.issues).toContainEqual(expect.objectContaining({
        code: 'distribute-placement-failed',
      }))
    }
    expect(session.document).toBe(start)
    expect(session.document.parts).toHaveLength(3)

    const locked = setupRivets(['part-slab'])
    const lockedStart = locked.session.document
    expect(locked.api.execute({
      dslVersion: 1, baseRevision: 0, commands: [distribute()],
    }).ok).toBe(false)
    expect(locked.session.document).toBe(lockedStart)

    const both = {
      dslVersion: 1, baseRevision: 0,
      commands: [distribute({ selector: { faceIds: ['part-slab-face-top'] } })],
    }
    expect(validateEditBatch(both)).toContainEqual(expect.objectContaining({
      code: 'invalid-face-reference',
      path: 'commands[0].selector',
    }))
    const { faceIds: _omitted, ...noFaces } = distribute()
    const neither = {
      dslVersion: 1, baseRevision: 0,
      commands: [noFaces],
    }
    expect(validateEditBatch(neither).some((i) => i.code === 'missing-field')).toBe(true)
  })
})

// --- M09 point lights (completion hunk) ---
describe('set-presentation pointLights (M09)', () => {
  const burst = {
    id: 'burst',
    color: [255, 180, 90] as [number, number, number],
    position: { x: 2, y: 1, z: 0 },
    intensity: 2,
    range: 6,
  }

  it('sets, replaces by whole array, clears with null, and undoes', () => {
    const start = createProject({ id: 'project-m09', name: 'M09' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const set = api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [{ type: 'set-presentation', pointLights: [burst] }],
    })
    expect(set.ok).toBe(true)
    expect(session.document.presentation?.pointLights).toEqual([burst])

    const replaced = api.execute({
      dslVersion: 1, baseRevision: 1,
      commands: [{ type: 'set-presentation', pointLights: [] }],
    })
    expect(replaced.ok).toBe(true)
    // Empty array clears every light; with no other presentation field
    // set the record itself collapses to absent (legacy no-lights rig).
    expect(session.document.presentation?.pointLights ?? []).toEqual([])
    expect(session.document.presentation).toBeUndefined()

    expect(api.execute({
      dslVersion: 1, baseRevision: 2,
      commands: [{ type: 'set-presentation', pointLights: [burst] }],
    }).ok).toBe(true)
    const cleared = api.execute({
      dslVersion: 1, baseRevision: 3,
      commands: [{ type: 'set-presentation', pointLights: null }],
    })
    expect(cleared.ok).toBe(true)
    expect(session.document.presentation).toBeUndefined()
    expect(session.undo()).toBe(true)
    expect(session.document.presentation?.pointLights).toEqual([burst])
  })

  it('rejects over-bound, duplicate-id, zero-range and negative-intensity lights field-named', () => {
    const start = createProject({ id: 'project-m09-bad', name: 'M09 bad' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const nine = Array.from({ length: 9 }, (_, i) => ({ ...burst, id: `l${i}` }))
    const cases: Array<[unknown, string]> = [
      [nine, 'pointLights'],
      [[burst, burst], 'pointLights[1].id'],
      [[{ ...burst, range: 0 }], 'pointLights[0].range'],
      [[{ ...burst, intensity: -1 }], 'pointLights[0].intensity'],
      [[{ ...burst, color: [256, 0, 0] }], 'pointLights[0].color'],
    ]
    for (const [pointLights, field] of cases) {
      const result = api.execute({
        dslVersion: 1, baseRevision: 0,
        commands: [{ type: 'set-presentation', pointLights }],
      })
      expect(result.ok, field).toBe(false)
      expect(JSON.stringify(result)).toContain(field)
      expect(session.document).toBe(start)
      expect(session.revision).toBe(0)
    }
  })
})

describe('set-presentation glow (M10)', () => {
  it('sets, clears with null, and undoes in one step', () => {
    const start = createProject({ id: 'project-m10', name: 'M10' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const set = api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [{ type: 'set-presentation', glow: true }],
    })
    expect(set.ok).toBe(true)
    expect(session.document.presentation?.glow).toBe(true)
    const cleared = api.execute({
      dslVersion: 1, baseRevision: 1,
      commands: [{ type: 'set-presentation', glow: null }],
    })
    expect(cleared.ok).toBe(true)
    expect(session.document.presentation).toBeUndefined()
    expect(session.undo()).toBe(true)
    expect(session.document.presentation?.glow).toBe(true)
  })

  it('rejects non-boolean glow field-named', () => {
    const start = createProject({ id: 'project-m10-bad', name: 'M10 bad' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const result = api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [{ type: 'set-presentation', glow: 'yes' }],
    })
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('glow')
    expect(session.document).toBe(start)
  })
})

describe('set-presentation grain/directionSpace (M02)', () => {
  const pointA = {
    id: 'point-a', color: [255, 180, 90] as [number, number, number],
    position: { x: 1, y: 2, z: 3 }, intensity: 1.5, range: 12,
  }
  const pointB = {
    id: 'point-b', color: [90, 160, 255] as [number, number, number],
    position: { x: -4, y: 5, z: -6 }, intensity: 0.75, range: 9,
  }
  const keyLight = {
    color: [255, 244, 230] as [number, number, number], intensity: 0.9,
    direction: { x: 0, y: 3, z: 4 },
  }

  it('demo: moves second light and changes shading in one revision-pinned edit, sibling unchanged, one undo', () => {
    const start = createProject({
      id: 'project-m02-demo', name: 'M02 demo',
      presentation: { ditheredLighting: true, pointLights: [pointA, pointB] },
    })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const movedB = { ...pointB, position: { x: 7, y: 8, z: 9 } }
    const result = api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [{
        type: 'set-presentation',
        ditheredLighting: true,
        grain: { cellPx: 2, strength: 0.65, bands: 4 },
        directional: keyLight,
        directionSpace: 'camera',
        pointLights: [pointA, movedB],
      }],
    })
    expect(result.ok).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.document.presentation).toEqual({
      ditheredLighting: true,
      grain: { cellPx: 2, strength: 0.65, bands: 4 },
      directional: keyLight,
      directionSpace: 'camera',
      pointLights: [pointA, movedB],
    })
    // Sibling unchanged (same record values)
    expect(session.document.presentation?.pointLights?.[0]).toEqual(pointA)
    const reread = detail<LightingInspectionResult>(api.inspectDetails({ kind: 'lighting' }))
    expect(reread.authored.grain).toEqual({ cellPx: 2, strength: 0.65, bands: 4 })
    expect(reread.authored.directionSpace).toBe('camera')
    expect(reread.effective.space).toBe('camera')
    expect(reread.authored.pointLights).toEqual([pointA, movedB])
    expect(session.undo()).toBe(true)
    expect(session.document.presentation).toEqual(start.presentation)
    expect(session.revision).toBe(2)
  })

  it('first failing case: invalid nested strength + valid point move rejects whole batch at nested field, revision unchanged', () => {
    const start = createProject({
      id: 'project-m02-atomic', name: 'M02 atomic',
      presentation: { pointLights: [pointA, pointB] },
    })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const movedB = { ...pointB, position: { x: 7, y: 8, z: 9 } }
    const result = api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [
        { type: 'set-presentation', grain: { cellPx: 2, strength: 2, bands: 4 } },
        { type: 'set-presentation', pointLights: [pointA, movedB] },
      ],
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues.some((i) => i.path === 'commands[0].grain.strength' && i.code === 'invalid-presentation')).toBe(true)
    }
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
  })

  it('rejects invalid grain sizes/bands/missing/unknown and unknown directionSpace atomically', () => {
    const start = createProject({ id: 'project-m02-bad', name: 'M02 bad' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ grain: { cellPx: 0, strength: 0.5, bands: 4 } }, 'commands[0].grain.cellPx'],
      [{ grain: { cellPx: 7, strength: 0.5, bands: 4 } }, 'commands[0].grain.cellPx'],
      [{ grain: { cellPx: 2, strength: -0.1, bands: 4 } }, 'commands[0].grain.strength'],
      [{ grain: { cellPx: 2, strength: 0.5 } }, 'commands[0].grain.bands'],
      [{ grain: { strength: 0.5, bands: 4 } }, 'commands[0].grain.cellPx'],
      [{ grain: { cellPx: 2, strength: 0.5, bands: 1 } }, 'commands[0].grain.bands'],
      [{ grain: { cellPx: 2, strength: 0.5, bands: 17 } }, 'commands[0].grain.bands'],
      [{ grain: { cellPx: 2, strength: 0.5, bands: 2.5 } }, 'commands[0].grain.bands'],
      [{ grain: { cellPx: 2, strength: 0.5, bands: 4, extra: 1 } }, 'commands[0].grain'],
      [{ grain: 'fine' }, 'commands[0].grain'],
      [{ grain: { cellPx: Number.NaN, strength: 0.5, bands: 4 } }, 'commands[0].grain.cellPx'],
      [{ directionSpace: 'side' }, 'commands[0].directionSpace'],
      [{ directionSpace: 1 }, 'commands[0].directionSpace'],
      [{ pointLights: [{ ...pointA, position: { x: Number.NaN, y: 0, z: 0 } }] }, 'commands[0].pointLights[0].position'],
    ]
    for (const [patch, fieldPath] of cases) {
      const result = api.execute({
        dslVersion: 1, baseRevision: 0,
        commands: [{ type: 'set-presentation', ...patch } as never],
      })
      expect(result.ok, fieldPath).toBe(false)
      if (!result.ok) {
        expect(result.issues.some((i) => i.path === fieldPath), fieldPath).toBe(true)
      }
      expect(session.document).toBe(start)
      expect(session.revision).toBe(0)
    }
    // stale revision atomic for otherwise legal grain/space
    const stale = api.execute({
      dslVersion: 1, baseRevision: 99,
      commands: [{ type: 'set-presentation', grain: { cellPx: 2, strength: 0.5, bands: 4 } }],
    })
    expect(stale.ok).toBe(false)
    if (!stale.ok) expect(stale.code).toBe('stale-revision')
    expect(session.document).toBe(start)
  })

  it('validates complete grain and replaces wholesale; null clears without forcing enabled; identical is no-op', () => {
    const start = createProject({ id: 'project-m02-grain', name: 'M02 grain' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    expect(api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [{ type: 'set-presentation', ditheredLighting: false, grain: { cellPx: 3, strength: 1, bands: 3 } }],
    }).ok).toBe(true)
    expect(session.document.presentation).toEqual({
      ditheredLighting: false, grain: { cellPx: 3, strength: 1, bands: 3 },
    })
    // identical patch: no revision bump (patchProjectPresentation same-ref)
    const rev = session.revision
    const docBefore = session.document
    expect(api.execute({
      dslVersion: 1, baseRevision: rev,
      commands: [{ type: 'set-presentation', grain: { cellPx: 3, strength: 1, bands: 3 } }],
    }).ok).toBe(true)
    expect(session.revision).toBe(rev)
    expect(session.document).toBe(docBefore)
    // replace wholesale
    expect(api.execute({
      dslVersion: 1, baseRevision: rev,
      commands: [{ type: 'set-presentation', grain: { cellPx: 1.25, strength: 0.4, bands: 6 } }],
    }).ok).toBe(true)
    expect(session.document.presentation?.grain).toEqual({ cellPx: 1.25, strength: 0.4, bands: 6 })
    // null clears grain, preserves enabled=false
    expect(api.execute({
      dslVersion: 1, baseRevision: session.revision,
      commands: [{ type: 'set-presentation', grain: null }],
    }).ok).toBe(true)
    expect(session.document.presentation).toEqual({ ditheredLighting: false })
    const reread = detail<LightingInspectionResult>(api.inspectDetails({ kind: 'lighting' }))
    expect(reread.authored.grain).toBeUndefined()
    expect(reread.effective.grain).toBeNull()
    expect(reread.effective.enabled).toBe(false)
  })

  it('resolves directionSpace/clear semantics against candidate including existing records', () => {
    const start = createProject({ id: 'project-m02-space', name: 'M02 space' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    // camera without any directional rejects at directionSpace, atomic
    const noDir = api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [{ type: 'set-presentation', directionSpace: 'camera' }],
    })
    expect(noDir.ok).toBe(false)
    if (!noDir.ok) expect(noDir.issues.some((i) => i.path === 'commands[0].directionSpace' && i.code === 'invalid-presentation')).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)

    // camera + supplied directional in same patch succeeds
    expect(api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [{ type: 'set-presentation', directional: keyLight, directionSpace: 'camera' }],
    }).ok).toBe(true)
    expect(session.document.presentation).toEqual({ directional: keyLight, directionSpace: 'camera' })

    // camera + clearing directional in same patch rejects
    const docBefore = session.document
    const revBefore = session.revision
    const clash = api.execute({
      dslVersion: 1, baseRevision: revBefore,
      commands: [{ type: 'set-presentation', directional: null, directionSpace: 'camera' }],
    })
    expect(clash.ok).toBe(false)
    if (!clash.ok) expect(clash.issues.some((i) => i.path === 'commands[0].directionSpace')).toBe(true)
    expect(session.document).toBe(docBefore)
    expect(session.revision).toBe(revBefore)

    // new directional without space inherits camera
    const key2 = { ...keyLight, intensity: 1.2 }
    expect(api.execute({
      dslVersion: 1, baseRevision: revBefore,
      commands: [{ type: 'set-presentation', directional: key2 }],
    }).ok).toBe(true)
    expect(session.document.presentation).toEqual({ directional: key2, directionSpace: 'camera' })

    // world canonicalizes to absent, keeps directional
    expect(api.execute({
      dslVersion: 1, baseRevision: session.revision,
      commands: [{ type: 'set-presentation', directionSpace: 'world' }],
    }).ok).toBe(true)
    expect(session.document.presentation).toEqual({ directional: key2 })

    // camera via existing directional (space-only patch) succeeds
    expect(api.execute({
      dslVersion: 1, baseRevision: session.revision,
      commands: [{ type: 'set-presentation', directionSpace: 'camera' }],
    }).ok).toBe(true)
    expect(session.document.presentation).toEqual({ directional: key2, directionSpace: 'camera' })

    // clearing directional alone clears space too
    expect(api.execute({
      dslVersion: 1, baseRevision: session.revision,
      commands: [{ type: 'set-presentation', directional: null }],
    }).ok).toBe(true)
    expect(session.document.presentation).toBeUndefined()

    // null directionSpace clears to world/absent (with directional present)
    expect(api.execute({
      dslVersion: 1, baseRevision: session.revision,
      commands: [{ type: 'set-presentation', directional: keyLight, directionSpace: 'camera' }],
    }).ok).toBe(true)
    expect(api.execute({
      dslVersion: 1, baseRevision: session.revision,
      commands: [{ type: 'set-presentation', directionSpace: null }],
    }).ok).toBe(true)
    expect(session.document.presentation).toEqual({ directional: keyLight })
  })

  it('re-reads after set, null-clear, undo and archive reload; old commands still work', () => {
    const start = createProject({ id: 'project-m02-reload', name: 'M02 reload' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    expect(api.execute({
      dslVersion: 1, baseRevision: 0,
      commands: [{
        type: 'set-presentation',
        grain: { cellPx: 2, strength: 0.65, bands: 4 },
        directional: keyLight, directionSpace: 'camera',
        pointLights: [pointA, pointB],
      }],
    }).ok).toBe(true)
    let reread = detail<LightingInspectionResult>(api.inspectDetails({ kind: 'lighting' }))
    expect(reread.authored.grain).toEqual({ cellPx: 2, strength: 0.65, bands: 4 })
    expect(reread.effective.space).toBe('camera')

    // archive reload round-trip preserves grain+space
    const decoded = decodeProjectArchive(encodeProjectArchive(session.document))
    expect(decoded.presentation?.grain).toEqual({ cellPx: 2, strength: 0.65, bands: 4 })
    expect(decoded.presentation?.directionSpace).toBe('camera')
    const reloadedApi = createLiveEditorApi({ session: new EditorSession(decoded) })
    const rr = detail<LightingInspectionResult>(reloadedApi.inspectDetails({ kind: 'lighting' }))
    expect(rr.authored.grain).toEqual({ cellPx: 2, strength: 0.65, bands: 4 })
    expect(rr.effective.space).toBe('camera')

    // null clear + undo
    expect(api.execute({
      dslVersion: 1, baseRevision: session.revision,
      commands: [{ type: 'set-presentation', grain: null, directionSpace: null }],
    }).ok).toBe(true)
    reread = detail<LightingInspectionResult>(api.inspectDetails({ kind: 'lighting' }))
    expect(reread.authored.grain).toBeUndefined()
    expect(reread.effective.space).toBe('world')
    expect(reread.authored.directional).toEqual(keyLight)
    expect(session.undo()).toBe(true)
    reread = detail<LightingInspectionResult>(api.inspectDetails({ kind: 'lighting' }))
    expect(reread.authored.grain).toEqual({ cellPx: 2, strength: 0.65, bands: 4 })
    expect(reread.effective.space).toBe('camera')

    // old command shape (no grain/space) still works and preserves them
    expect(api.execute({
      dslVersion: 1, baseRevision: session.revision,
      commands: [{ type: 'set-presentation', background: [1, 2, 3] }],
    }).ok).toBe(true)
    expect(session.document.presentation?.grain).toEqual({ cellPx: 2, strength: 0.65, bands: 4 })
    expect(session.document.presentation?.directionSpace).toBe('camera')
  })
})

describe('geometry and intersections share one group lookup (F06)', () => {
  const ROT_Y_30 = { x: 0, y: 0.2588190451, z: 0, w: 0.9659258263 }
  const ROT_Z_45 = { x: 0, y: 0, z: 0.3826834324, w: 0.9238795325 }

  function f06Part(
    id: string,
    parentGroupId: string | null,
    position: { x: number; y: number; z: number },
    scale: number,
  ): PartRecord {
    return createPart({
      id,
      name: id,
      parentGroupId,
      transform: {
        ...createIdentityTransform(),
        position,
        scale: { x: scale, y: scale, z: scale },
      },
      mesh: createBoxMesh({ idPrefix: id }),
    })
  }

  function f06Document(): ProjectDocument {
    const groups = [
      createGroup({
        id: 'f06-root',
        name: 'Root',
        transform: {
          position: { x: 1, y: 0, z: 0 },
          rotation: ROT_Y_30,
          scale: { x: 2, y: 1, z: 1 },
          pivot: { x: 0, y: 0, z: 0 },
        },
      }),
      createGroup({
        id: 'f06-leaf',
        name: 'Leaf',
        parentGroupId: 'f06-root',
        transform: {
          position: { x: 0, y: 1, z: 0 },
          rotation: ROT_Z_45,
          scale: { x: 1, y: 1, z: 3 },
          pivot: { x: 0, y: 0, z: 0 },
        },
      }),
    ]
    const parts = [
      f06Part('container', 'f06-leaf', { x: 0, y: 0, z: 0 }, 4),
      f06Part('inner', 'f06-leaf', { x: 0, y: 0, z: 0 }, 0.5),
      f06Part('outer', 'f06-leaf', { x: 1.5, y: 0, z: 0 }, 1),
      f06Part('root-a', null, { x: 20, y: 0, z: 0 }, 1),
      f06Part('root-b', null, { x: 20.4, y: 0, z: 0 }, 1),
      createPart({
        id: 'empty',
        name: 'empty',
        parentGroupId: 'f06-leaf',
      }),
    ]
    return createProject({ id: 'project-f06', name: 'F06', groups, parts })
  }

  /** World AABB of one part via the direct per-part matrix path (oracle). */
  function oracleAabb(
    document: ProjectDocument,
    partId: string,
  ): { min: number[]; max: number[] } {
    const part = findPart(document, partId)
    const matrix = createPartWorldMatrix(part, document)
    const min = [Infinity, Infinity, Infinity]
    const max = [-Infinity, -Infinity, -Infinity]
    for (const vertex of part.mesh.vertices) {
      const point = new THREE.Vector3(
        vertex.position.x,
        vertex.position.y,
        vertex.position.z,
      ).applyMatrix4(matrix)
      const coords = [point.x, point.y, point.z]
      for (let axis = 0; axis < 3; axis += 1) {
        min[axis] = Math.min(min[axis], coords[axis])
        max[axis] = Math.max(max[axis], coords[axis])
      }
    }
    return { min, max }
  }

  function expectCloseVec(actual: readonly number[], expected: readonly number[]): void {
    expect(actual).toHaveLength(expected.length)
    for (let index = 0; index < expected.length; index += 1) {
      expect(actual[index]).toBeCloseTo(expected[index], 9)
    }
  }

  it('geometry builds at most one parent lookup per query, incl. scoped and later pages', () => {
    const document = f06Document()
    const api = createLiveEditorApi({ session: new EditorSession(document) })

    sceneMathStats.parentLookupBuilds = 0
    const first = detail<GeometryInspectionResult>(api.inspectDetails({ kind: 'geometry' }))
    expect(sceneMathStats.parentLookupBuilds).toBeLessThanOrEqual(1)
    expect(first.kind).toBe('geometry')
    expect(first.revision).toBe(0)
    expect(first.totals.partCount).toBe(document.parts.length)
    expect(first.totals.groupCount).toBe(2)

    // Enclosed candidate bounds must match the direct-matrix oracle:
    // sharing the lookup must not change rest-pose world bounds.
    const enclosed = first.candidates.find(
      (candidate) => candidate.kind === 'enclosed-part' && candidate.partId === 'inner',
    )
    expect(enclosed).toBeDefined()
    if (enclosed?.kind === 'enclosed-part') {
      expect(enclosed.containerPartId).toBe('container')
      const innerBounds = oracleAabb(document, 'inner')
      const containerBounds = oracleAabb(document, 'container')
      expectCloseVec(enclosed.evidence.partAabb.min, innerBounds.min)
      expectCloseVec(enclosed.evidence.partAabb.max, innerBounds.max)
      expectCloseVec(enclosed.evidence.containerAabb.min, containerBounds.min)
      expectCloseVec(enclosed.evidence.containerAabb.max, containerBounds.max)
    }

    // Scoped queries (group subtree and single root part) stay within budget.
    sceneMathStats.parentLookupBuilds = 0
    const scoped = detail<GeometryInspectionResult>(
      api.inspectDetails({ kind: 'geometry', groupId: 'f06-root', includeDescendants: true }),
    )
    expect(sceneMathStats.parentLookupBuilds).toBeLessThanOrEqual(1)
    expect(scoped.totals.partCount).toBe(4)
    expect(scoped.scope).toEqual({ groupId: 'f06-root', partId: null, includeDescendants: true })

    sceneMathStats.parentLookupBuilds = 0
    const single = detail<GeometryInspectionResult>(
      api.inspectDetails({ kind: 'geometry', partId: 'root-a' }),
    )
    expect(sceneMathStats.parentLookupBuilds).toBeLessThanOrEqual(1)
    expect(single.totals.partCount).toBe(1)
    expect(single.parts.map((row) => row.partId)).toEqual(['root-a'])

    // Every later page is a fresh query and must stay within budget too.
    const pagePartIds: string[] = []
    let cursor: GeometryInspectionResult['nextCursor'] = first.nextCursor
    let guard = 0
    while (cursor !== null && guard < 50) {
      sceneMathStats.parentLookupBuilds = 0
      const page: GeometryInspectionResult = detail<GeometryInspectionResult>(
        api.inspectDetails({ kind: 'geometry', cursor }),
      )
      expect(sceneMathStats.parentLookupBuilds).toBeLessThanOrEqual(1)
      expect(page.revision).toBe(0)
      pagePartIds.push(...page.parts.map((row) => row.partId))
      cursor = page.nextCursor
      guard += 1
    }
    expect(guard).toBeLessThan(50)
    // Equal triangle counts rank in document order; the empty part ranks last.
    const ranked = [...first.parts.map((row) => row.partId), ...pagePartIds]
    expect(ranked).toEqual([
      'container',
      'inner',
      'outer',
      'root-a',
      'root-b',
      'empty',
    ])
  })

  it('intersections builds at most one parent lookup per query, incl. scoped and later pages', () => {
    const document = f06Document()
    const api = createLiveEditorApi({ session: new EditorSession(document) })

    sceneMathStats.parentLookupBuilds = 0
    const all = detail<IntersectionsInspectionResult>(
      api.inspectDetails({ kind: 'intersections' }),
    )
    expect(sceneMathStats.parentLookupBuilds).toBeLessThanOrEqual(1)
    expect(all.revision).toBe(0)
    const pairIds = all.items.map((item) => item.pairId)
    expect(pairIds).toContain('container::inner')
    expect(pairIds).toContain('root-a::root-b')
    // Document first/second index order is preserved.
    expect(pairIds.indexOf('container::inner')).toBeLessThan(
      pairIds.indexOf('root-a::root-b'),
    )

    const rootPair = all.items.find((item) => item.pairId === 'root-a::root-b')
    expect(rootPair?.status).toBe('intersecting')
    expect(rootPair?.triangleIntersections).toBeGreaterThan(0)
    expect(rootPair?.penetration?.axis).toBe('x')
    expect(rootPair?.penetration?.depth).toBeCloseTo(0.6, 9)

    // Grouped pair penetration must match the direct-matrix AABB oracle.
    // The inner box sits wholly inside the container, so the narrow phase
    // reports aabb-only with no point while penetration still comes from
    // the shared-lookup world AABBs.
    const groupedPair = all.items.find((item) => item.pairId === 'container::inner')
    expect(groupedPair?.status).toBe('aabb-only')
    expect(groupedPair?.triangleIntersections).toBe(0)
    expect(groupedPair?.point).toBeNull()
    const a = oracleAabb(document, 'container')
    const b = oracleAabb(document, 'inner')
    const depths = [0, 1, 2].map((axis) =>
      Math.max(0, Math.min(a.max[axis], b.max[axis]) - Math.max(a.min[axis], b.min[axis])),
    )
    const expectedAxis = depths[0] <= depths[1] && depths[0] <= depths[2]
      ? 'x'
      : depths[1] <= depths[2]
        ? 'y'
        : 'z'
    expect(groupedPair?.penetration?.axis).toBe(expectedAxis)
    expect(groupedPair?.penetration?.depth).toBeCloseTo(
      depths[expectedAxis === 'x' ? 0 : expectedAxis === 'y' ? 1 : 2],
      9,
    )

    // A one-part scope still builds only the one shared lookup.
    sceneMathStats.parentLookupBuilds = 0
    const scoped = detail<IntersectionsInspectionResult>(
      api.inspectDetails({ kind: 'intersections', nodeIds: ['inner'] }),
    )
    expect(sceneMathStats.parentLookupBuilds).toBeLessThanOrEqual(1)
    expect(scoped.items.every((item) => item.partIds.includes('inner'))).toBe(true)
    expect(scoped.items.map((item) => item.pairId)).toContain('container::inner')

    // Later pages: 13 identical grouped boxes overlap pairwise (78 pairs).
    const many = createProject({
      id: 'project-f06-pages',
      name: 'F06 pages',
      groups: document.groups,
      parts: Array.from({ length: 13 }, (_, index) =>
        f06Part(`page-${index}`, 'f06-leaf', { x: 0, y: 0, z: 0 }, 1),
      ),
    })
    const pageApi = createLiveEditorApi({ session: new EditorSession(many) })
    const expectedPairs: string[] = []
    for (let firstIndex = 0; firstIndex < 13; firstIndex += 1) {
      for (let secondIndex = firstIndex + 1; secondIndex < 13; secondIndex += 1) {
        expectedPairs.push(`page-${firstIndex}::page-${secondIndex}`)
      }
    }
    const collected: string[] = []
    let pageCursor: { revision: number; offset: number } | null = null
    let pageGuard = 0
    do {
      sceneMathStats.parentLookupBuilds = 0
      const page: IntersectionsInspectionResult = detail<IntersectionsInspectionResult>(
        pageApi.inspectDetails({
          kind: 'intersections',
          ...(pageCursor ? { cursor: pageCursor } : {}),
        }),
      )
      expect(sceneMathStats.parentLookupBuilds).toBeLessThanOrEqual(1)
      collected.push(...page.items.map((item) => item.pairId))
      pageCursor = page.nextCursor
      pageGuard += 1
    } while (pageCursor !== null && pageGuard < 10)
    expect(collected).toEqual(expectedPairs)
  })
})

describe('inspection summary computes totals and group counts in one pass (F08)', () => {
  const F08_TEXTURE = 'f08-tex'

  function f08Face(
    id: string,
    kind: 'painted' | 'solid' | 'dangling-texture',
  ): Face {
    const base = {
      id,
      vertexIds: ['v0', 'v1', 'v2'],
      baseColor: [1, 2, 3, 255] as const,
    }
    if (kind === 'solid') {
      return { ...base, textureId: null, slot: null, uvs: null }
    }
    return {
      ...base,
      textureId: kind === 'painted' ? F08_TEXTURE : 'f08-missing-tex',
      slot: 0,
      uvs: [
        { u: 0, v: 0 },
        { u: 1, v: 0 },
        { u: 0, v: 1 },
      ],
    }
  }

  function f08Part(
    id: string,
    parentGroupId: string | null,
    faces: Face[],
  ): PartRecord {
    return createPart({
      id,
      name: id,
      parentGroupId,
      mesh: {
        vertices: [
          { id: `${id}-v0`, position: { x: 0, y: 0, z: 0 } },
          { id: `${id}-v1`, position: { x: 1, y: 0, z: 0 } },
          { id: `${id}-v2`, position: { x: 0, y: 1, z: 0 } },
        ],
        faces: faces.map((face) => ({
          ...face,
          vertexIds: face.vertexIds.map((vertex) => `${id}-${vertex}`),
        })),
      },
    })
  }

  /** Nested groups, a root (ungrouped) part, a dangling-parent part/group,
   * painted / solid / dangling-texture faces. Invalid only as a committed
   * snapshot (dangling refs), so it is served through a stub session —
   * the same pattern as the missing-texture face-paint test above. */
  function f08Document(): ProjectDocument {
    return createProject({
      id: 'project-f08',
      name: 'F08',
      groups: [
        createGroup({ id: 'f08-root', name: 'Root' }),
        createGroup({
          id: 'f08-child',
          name: 'Child',
          parentGroupId: 'f08-root',
        }),
        createGroup({
          id: 'f08-orphan',
          name: 'Orphan',
          parentGroupId: 'f08-missing-parent',
        }),
      ],
      parts: [
        f08Part('f08-grouped', 'f08-root', [
          f08Face('f08-g0', 'painted'),
          f08Face('f08-g1', 'solid'),
        ]),
        f08Part('f08-nested-part', 'f08-child', [
          f08Face('f08-n0', 'painted'),
          f08Face('f08-n1', 'painted'),
          f08Face('f08-n2', 'dangling-texture'),
        ]),
        f08Part('f08-loose', null, [f08Face('f08-l0', 'painted')]),
        f08Part('f08-dangling-parent', 'f08-missing-group', [
          f08Face('f08-d0', 'solid'),
        ]),
      ],
      textures: [
        {
          id: F08_TEXTURE,
          ownerPartId: 'f08-grouped',
          width: 1,
          height: 1,
          pixels: Uint8Array.of(0, 0, 0, 255),
        },
      ],
      clips: [
        { id: 'f08-clip', name: 'Clip', endFrame: 24, loop: false, tracks: [] },
      ],
    })
  }

  /** Independent reference: plain recount of totals and direct-child rows. */
  function referenceSummary(document: ProjectDocument) {
    const textureIds = new Set(document.textures.map((texture) => texture.id))
    const rows = new Map(
      document.groups.map((group) => [
        group.id,
        {
          groupId: group.id,
          parentGroupId: group.parentGroupId,
          partCount: 0,
          groupCount: 0,
          faceCount: 0,
          paintableFaceCount: 0,
        },
      ]),
    )
    for (const group of document.groups) {
      if (group.parentGroupId !== null) {
        const parent = rows.get(group.parentGroupId)
        if (parent) parent.groupCount += 1
      }
    }
    let faceCount = 0
    let paintableFaceCount = 0
    for (const part of document.parts) {
      let partPaintable = 0
      for (const face of part.mesh.faces) {
        faceCount += 1
        if (face.textureId !== null && textureIds.has(face.textureId)) {
          partPaintable += 1
        }
      }
      paintableFaceCount += partPaintable
      if (part.parentGroupId !== null) {
        const row = rows.get(part.parentGroupId)
        if (row) {
          row.partCount += 1
          row.faceCount += part.mesh.faces.length
          row.paintableFaceCount += partPaintable
        }
      }
    }
    return {
      totals: {
        partCount: document.parts.length,
        groupCount: document.groups.length,
        faceCount,
        paintableFaceCount,
        clipCount: document.clips.length,
        materialCount: document.materials?.length ?? 0,
      },
      groups: [...rows.values()],
    }
  }

  function stubApi(
    document: ProjectDocument,
    getSelection?: () => LiveEditorSelection,
  ): LiveEditorApi {
    const session = {
      revision: 0,
      committedDocument: document,
    } as unknown as EditorSession
    return createLiveEditorApi({
      session,
      ...(getSelection ? { getSelection } : {}),
    })
  }

  function summaryOf(api: LiveEditorApi): SummaryInspectionResult {
    return detail<SummaryInspectionResult>(api.inspectDetails({ kind: 'summary' }))
  }

  it('visits each face at most once and deep-equals the reference totals/groups', () => {
    const document = f08Document()
    const selection: LiveEditorSelection = {
      partIds: ['f08-grouped', 'f08-loose'],
      groupIds: ['f08-root'],
      faceIds: ['f08-g0'],
    }
    const api = stubApi(document, () => selection)

    // Wrap every face in a proxy counting `textureId` reads (one read per
    // visit in a single-pass count). Proxies wrap the live face objects in
    // the stubbed committed document.
    const readsByFaceId = new Map<string, number>()
    for (const part of document.parts) {
      part.mesh.faces = part.mesh.faces.map((face) => {
        readsByFaceId.set(face.id, 0)
        return new Proxy(face, {
          get(target, property, receiver) {
            if (property === 'textureId') {
              readsByFaceId.set(
                target.id,
                (readsByFaceId.get(target.id) ?? 0) + 1,
              )
            }
            return Reflect.get(target, property, receiver)
          },
        })
      })
    }
    const faceTotal = document.parts.reduce(
      (sum, part) => sum + part.mesh.faces.length,
      0,
    )

    const result = summaryOf(api)
    // Snapshot before the reference recount below also reads `textureId`.
    const readsDuringSummary = new Map(readsByFaceId)
    const reference = referenceSummary(document)

    expect([...readsDuringSummary.values()].every((reads) => reads <= 1)).toBe(true)
    expect([...readsDuringSummary.values()].reduce((a, b) => a + b, 0)).toBe(faceTotal)
    expect(result.totals).toEqual(reference.totals)
    expect(result.totals).toEqual({
      partCount: 4,
      groupCount: 3,
      faceCount: 7,
      paintableFaceCount: 4,
      clipCount: 1,
      materialCount: 0,
    })
    expect(result.groups).toEqual(reference.groups)
    expect(result.selection).toEqual({
      partCount: 2,
      groupCount: 1,
      faceCount: 1,
    })
    expect(result.nextCursor).toBeNull()
    expect('faces' in result).toBe(false)
  })

  it('deep-equals the reference for an empty project', () => {
    const document = createProject({ id: 'project-f08-empty', name: 'Empty' })
    const result = summaryOf(stubApi(document))
    const reference = referenceSummary(document)
    expect(result.totals).toEqual(reference.totals)
    expect(result.groups).toEqual(reference.groups)
    expect(result.selection).toEqual({
      partCount: 0,
      groupCount: 0,
      faceCount: 0,
    })
    expect(result.nextCursor).toBeNull()
  })

  it('pages byte-limited group rows deep-equal to the reference, one visit per call', () => {
    // Long group ids push each page past the 4,000-byte row budget well
    // before the 64-row limit.
    const longId = (index: number) =>
      `f08-page-group-${index}-${'x'.repeat(120)}`
    const groups = Array.from({ length: 40 }, (_, index) =>
      createGroup({
        id: longId(index),
        name: longId(index),
        parentGroupId: index === 0 ? null : longId(0),
      }),
    )
    const document = createProject({
      id: 'project-f08-pages',
      name: 'F08 pages',
      groups,
      parts: [
        f08Part(longId(0) + '-part', longId(0), [
          f08Face('f08-p0', 'painted'),
          f08Face('f08-p1', 'solid'),
        ]),
        f08Part('f08-page-loose', null, [f08Face('f08-p2', 'painted')]),
      ],
      textures: [
        {
          id: F08_TEXTURE,
          ownerPartId: longId(0) + '-part',
          width: 1,
          height: 1,
          pixels: Uint8Array.of(0, 0, 0, 255),
        },
      ],
    })
    const api = stubApi(document)
    const reference = referenceSummary(document)
    const seen: SummaryInspectionResult['groups'] = []
    let cursor: SummaryInspectionResult['nextCursor'] = null
    let pages = 0
    do {
      const page: SummaryInspectionResult = detail<SummaryInspectionResult>(
        api.inspectDetails({
          kind: 'summary',
          ...(cursor ? { cursor } : {}),
        }),
      )
      pages += 1
      expect(pages).toBeLessThan(20)
      expect(page.totals).toEqual(reference.totals)
      seen.push(...page.groups)
      cursor = page.nextCursor
    } while (cursor !== null)
    expect(pages).toBeGreaterThan(1)
    expect(seen).toEqual(reference.groups)
  })

  it('page two reflects a selection change (live selection is not memoized)', () => {
    const document = f08Document()
    let selection: LiveEditorSelection = {
      partIds: ['f08-grouped'],
      groupIds: [],
      faceIds: [],
    }
    const api = stubApi(document, () => selection)
    const first = summaryOf(api)
    expect(first.selection).toEqual({
      partCount: 1,
      groupCount: 0,
      faceCount: 0,
    })

    // Force a second page, then change the live selection between calls:
    // totals/groups must be identical, selection counts must follow the
    // new selection rather than any cached first-page value.
    const manyGroups = createProject({
      id: 'project-f08-sel',
      name: 'F08 selection',
      groups: Array.from({ length: 70 }, (_, index) =>
        createGroup({ id: `f08-sel-g${index}`, name: `g${index}` }),
      ),
      parts: document.parts,
      textures: document.textures,
      clips: document.clips,
    })
    let liveSelection: LiveEditorSelection = {
      partIds: ['f08-grouped'],
      groupIds: [],
      faceIds: [],
    }
    const pagedApi = stubApi(manyGroups, () => liveSelection)
    const pageOne = summaryOf(pagedApi)
    expect(pageOne.nextCursor).not.toBeNull()
    expect(pageOne.selection).toEqual({
      partCount: 1,
      groupCount: 0,
      faceCount: 0,
    })

    liveSelection = {
      partIds: ['f08-grouped', 'f08-loose', 'f08-nested-part'],
      groupIds: ['f08-root', 'f08-child'],
      faceIds: ['f08-g0', 'f08-l0'],
    }
    const pageTwo = detail<SummaryInspectionResult>(
      pagedApi.inspectDetails({ kind: 'summary', cursor: pageOne.nextCursor }),
    )
    expect(pageTwo.selection).toEqual({
      partCount: 3,
      groupCount: 2,
      faceCount: 2,
    })
    expect(pageTwo.totals).toEqual(pageOne.totals)
    expect(pageTwo.groups.map((row) => row.groupId)).toEqual(
      manyGroups.groups
        .slice(pageOne.groups.length)
        .map((group) => group.id),
    )
  })
})

// --- FL8.4 camera lock, shift, depth planes and output selection ---
describe('named camera lock, shift, depth planes and output selection (FL8.4)', () => {
  const baseCamera = {
    type: 'save-camera' as const,
    cameraId: 'camera-hero',
    name: 'Hero',
    position: { x: 6, y: 4, z: 8 },
    target: { x: 0, y: 0.5, z: 0 },
    up: { x: 0.2, y: 0.98, z: 0 },
    projection: 'perspective' as const,
    fovDegrees: 55,
  }

  it('saves, inspects, undoes and redoes lock, shift, near/far and output selection', () => {
    const start = createProject({ id: 'project-fl84-ext', name: 'Ext' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const saved = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          ...baseCamera,
          locked: true,
          shift: { x: 0.25, y: -0.125 },
          near: 0.4,
          far: 75,
        },
        { type: 'set-presentation', defaultCameraId: 'camera-hero', outputCameraId: 'camera-hero' },
      ],
    })
    expect(saved).toMatchObject({
      ok: true,
      revision: 1,
      affected: { cameraIds: ['camera-hero'] },
    })
    expect(session.document.cameras).toEqual([{
      id: 'camera-hero',
      name: 'Hero',
      position: { x: 6, y: 4, z: 8 },
      target: { x: 0, y: 0.5, z: 0 },
      up: { x: 0.2, y: 0.98, z: 0 },
      projection: 'perspective',
      fovDegrees: 55,
      locked: true,
      shift: { x: 0.25, y: -0.125 },
      near: 0.4,
      far: 75,
    }])
    expect(session.document.presentation).toEqual({
      defaultCameraId: 'camera-hero',
      outputCameraId: 'camera-hero',
    })
    const cameras = api.inspectDetails({ kind: 'cameras' }) as unknown as {
      items: Array<Record<string, unknown>>
    }
    expect(cameras.items).toEqual([
      expect.objectContaining({
        id: 'camera-hero',
        isDefault: true,
        isOutput: true,
        locked: true,
        shift: { x: 0.25, y: -0.125 },
        near: 0.4,
        far: 75,
      }),
    ])

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.document.cameras).toBeUndefined()
    expect(session.document.presentation).toBeUndefined()
    expect(session.redo()).toBe(true)
    expect(session.document.cameras?.[0]).toMatchObject({
      locked: true,
      shift: { x: 0.25, y: -0.125 },
      near: 0.4,
      far: 75,
    })
    expect(session.document.presentation?.outputCameraId).toBe('camera-hero')
  })

  it('blocks replacing and removing a locked camera until explicitly unlocked', () => {
    const start = createProject({ id: 'project-fl84-lock', name: 'Lock' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    expect(api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ ...baseCamera, locked: true }],
    })).toMatchObject({ ok: true, revision: 1 })
    const before = session.document

    const replaceBlocked = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [{
        ...baseCamera,
        replace: true,
        position: { x: 12, y: 2, z: 6 },
      }],
    })
    expect(replaceBlocked).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      issues: [
        expect.objectContaining({
          code: 'camera-locked',
          path: 'commands[0].cameraId',
          field: 'cameraId',
        }),
      ],
    })
    expect(session.document).toBe(before)

    const removeBlocked = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [{ type: 'save-camera', cameraId: 'camera-hero', remove: true }],
    })
    expect(removeBlocked).toMatchObject({ ok: false, code: 'invalid-batch' })
    if (!removeBlocked.ok) {
      expect(removeBlocked.issues[0]).toMatchObject({ code: 'camera-locked' })
    }
    expect(session.document).toBe(before)

    // Explicit locked:false unlocks and updates in one undoable transaction.
    const unlocked = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [{
        ...baseCamera,
        replace: true,
        locked: false,
        position: { x: 12, y: 2, z: 6 },
        shift: { x: 0.1, y: 0.2 },
        near: 0.5,
        far: 40,
      }],
    })
    expect(unlocked).toMatchObject({ ok: true, revision: 2 })
    expect(session.document.cameras?.[0]).toMatchObject({
      position: { x: 12, y: 2, z: 6 },
      shift: { x: 0.1, y: 0.2 },
      near: 0.5,
      far: 40,
    })
    expect(session.document.cameras?.[0]).not.toHaveProperty('locked')

    // Now ordinary replace/remove work; undo restores the unlocked refusal state.
    expect(api.execute({
      dslVersion: 1,
      baseRevision: 2,
      commands: [{ ...baseCamera, replace: true, locked: false, name: 'Renamed' }],
    })).toMatchObject({ ok: true, revision: 3 })
    expect(api.execute({
      dslVersion: 1,
      baseRevision: 3,
      commands: [{ type: 'save-camera', cameraId: 'camera-hero', remove: true }],
    })).toMatchObject({ ok: true, revision: 4 })
    expect(session.document.cameras).toEqual([])
    expect(session.undo()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document.cameras?.[0]).toMatchObject({
      locked: true,
      position: { x: 6, y: 4, z: 8 },
      name: 'Hero',
    })
    expect(session.redo()).toBe(true)
    expect(session.document.cameras?.[0]).toMatchObject({
      position: { x: 12, y: 2, z: 6 },
      shift: { x: 0.1, y: 0.2 },
    })
    expect(session.document.cameras?.[0]).not.toHaveProperty('locked')
  })

  it('keeps startup and output independent and clears both references on deletion', () => {
    const start = createProject({ id: 'project-fl84-refs', name: 'Refs' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    expect(api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { ...baseCamera, cameraId: 'camera-start', name: 'Start' },
        { ...baseCamera, cameraId: 'camera-out', name: 'Out', position: { x: 2, y: 2, z: 4 } },
        { type: 'set-presentation', defaultCameraId: 'camera-start', outputCameraId: 'camera-out' },
      ],
    })).toMatchObject({ ok: true, revision: 1 })
    const inspect = () => (api.inspectDetails({ kind: 'cameras' }) as unknown as {
      items: Array<{ id: string; isDefault: boolean; isOutput: boolean }>
    }).items
    expect(inspect()).toEqual([
      expect.objectContaining({ id: 'camera-start', isDefault: true, isOutput: false }),
      expect.objectContaining({ id: 'camera-out', isDefault: false, isOutput: true }),
    ])
    expect(session.document.presentation).toEqual({
      defaultCameraId: 'camera-start',
      outputCameraId: 'camera-out',
    })

    // Output selection is allowed while a camera is locked and does not
    // change startup.
    expect(api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [{
        type: 'set-presentation',
        outputCameraId: 'camera-start',
      }],
    })).toMatchObject({ ok: true, revision: 2 })
    expect(session.document.presentation).toEqual({
      defaultCameraId: 'camera-start',
      outputCameraId: 'camera-start',
    })
    expect(inspect()[0]).toMatchObject({ isDefault: true, isOutput: true })

    // Unknown output id rejects naming the field; document unchanged.
    const beforeUnknown = session.document
    const unknown = api.execute({
      dslVersion: 1,
      baseRevision: 2,
      commands: [{ type: 'set-presentation', outputCameraId: 'camera-missing' }],
    })
    expect(unknown).toMatchObject({ ok: false, code: 'invalid-batch' })
    if (!unknown.ok) {
      expect(unknown.issues[0]).toMatchObject({
        code: 'unknown-camera',
        path: 'commands[0].outputCameraId',
        field: 'outputCameraId',
      })
    }
    expect(session.document).toBe(beforeUnknown)

    // Deleting one referenced record clears only its own references.
    expect(api.execute({
      dslVersion: 1,
      baseRevision: 2,
      commands: [
        { type: 'set-presentation', outputCameraId: 'camera-out' },
        { type: 'save-camera', cameraId: 'camera-start', remove: true },
      ],
    })).toMatchObject({ ok: true, revision: 3 })
    expect(session.document.presentation).toEqual({ outputCameraId: 'camera-out' })
    expect(api.execute({
      dslVersion: 1,
      baseRevision: 3,
      commands: [{ type: 'save-camera', cameraId: 'camera-out', remove: true }],
    })).toMatchObject({ ok: true, revision: 4 })
    expect(session.document.presentation).toBeUndefined()
    expect(session.document.cameras).toEqual([])
    expect(session.undo()).toBe(true)
    expect(session.document.presentation).toEqual({ outputCameraId: 'camera-out' })
    expect(session.undo()).toBe(true)
    expect(session.document.presentation).toEqual({
      defaultCameraId: 'camera-start',
      outputCameraId: 'camera-start',
    })
    expect(session.redo()).toBe(true)
    expect(session.redo()).toBe(true)
    expect(session.document.presentation).toBeUndefined()
  })

  it('rejects invalid shift and depth planes atomically with field paths', () => {
    const start = createProject({ id: 'project-fl84-invalid', name: 'Invalid' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const bad = [
      { ...baseCamera, shift: { x: 1, y: Number.NaN } },
      { ...baseCamera, shift: { x: 1, y: 2, z: 3 } },
      { ...baseCamera, near: 2 },
      { ...baseCamera, far: 2 },
      { ...baseCamera, near: 2, far: 2 },
      { ...baseCamera, near: 4, far: 2 },
      { ...baseCamera, near: -1, far: 2 },
      { ...baseCamera, locked: 'yes' },
    ]
    for (const command of bad) {
      const result = api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [command as never],
      })
      expect(result).toMatchObject({ ok: false, code: 'invalid-batch' })
      if (!result.ok) {
        expect(result.issues.length).toBeGreaterThan(0)
        expect(result.issues.every((issue) => issue.path.startsWith('commands[0].'))).toBe(true)
      }
      expect(session.document).toBe(start)
      expect(session.revision).toBe(0)
    }
  })
})


// --- FL8.10 save-camera camera-lane reference protection ---
describe('save-camera camera-lane reference protection (FL8.10)', () => {
  const baseCameraRecord = {
    id: 'camera-hero',
    name: 'Hero',
    position: { x: 6, y: 4, z: 8 },
    target: { x: 0, y: 0.5, z: 0 },
    projection: 'perspective' as const,
    fovDegrees: 55,
  }
  const baseCamera = {
    type: 'save-camera' as const,
    cameraId: baseCameraRecord.id,
    name: baseCameraRecord.name,
    position: baseCameraRecord.position,
    target: baseCameraRecord.target,
    projection: baseCameraRecord.projection,
    fovDegrees: baseCameraRecord.fovDegrees,
  }
  const clipWithCamera = (id: string, cameraId = 'camera-hero'): AnimationClip => ({
    id,
    name: `Clip ${id}`,
    endFrame: 24,
    loop: false,
    tracks: [],
    cameraTracks: [
      {
        cameraId,
        keys: [
          {
            frame: 0,
            eye: { x: 0, y: 2, z: 10 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
            focus: 10,
            fovDegrees: 55,
          },
        ],
      },
    ],
  })
  const startDocument = () => createProject({
    id: 'project-fl810-refs',
    name: 'Camera lane refs',
    cameras: [baseCameraRecord],
    clips: [
      clipWithCamera('clip-a'),
      clipWithCamera('clip-b'),
      makeClip('clip-other'),
      makeClip('clip-model'),
    ],
  })

  it('rejects removing a referenced camera atomically and lists affected clip ids', () => {
    const start = startDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'save-camera',
          cameraId: 'camera-new',
          name: 'New',
          position: { x: 0, y: 1, z: 5 },
          target: { x: 0, y: 0, z: 0 },
        },
        { type: 'save-camera', cameraId: 'camera-hero', remove: true },
      ],
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'camera-in-use',
          path: 'commands[1].cameraId',
          commandIndex: 1,
          field: 'cameraId',
          affectedClipIds: ['clip-a', 'clip-b'],
        }),
      ],
    })
    if (!result.ok) {
      expect(result.issues[0].message).toContain('"clip-a"')
      expect(result.issues[0].message).toContain('"clip-b"')
      expect(result.issues[0].message).not.toContain('clip-other')
    }
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.document.cameras).toEqual([baseCameraRecord])
    expect(session.document.clips).toBe(start.clips)
  })

  it('rejects removing a camera referenced only by clip cameraCuts', () => {
    const cutClip: AnimationClip = {
      ...makeClip('clip-cut'),
      cameraCuts: [{ frame: 0, cameraId: 'camera-hero' }],
    }
    const start = createProject({
      id: 'project-fl819-cut-refs',
      name: 'Camera cut refs',
      cameras: [baseCameraRecord],
      clips: [cutClip, clipWithCamera('clip-track'), makeClip('clip-other')],
    })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'save-camera', cameraId: 'camera-hero', remove: true }],
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'camera-in-use',
          path: 'commands[0].cameraId',
          commandIndex: 0,
          field: 'cameraId',
          affectedClipIds: ['clip-cut', 'clip-track'],
        }),
      ],
    })
    if (!result.ok) {
      expect(result.issues[0].message).toContain('camera cuts')
      expect(result.issues[0].message).toContain('"clip-cut"')
      expect(result.issues[0].message).toContain('"clip-track"')
      expect(result.issues[0].message).not.toContain('clip-other')
    }
    expect(session.document).toBe(start)
    expect(session.document.cameras).toEqual([baseCameraRecord])
  })

  it('rejects projection-changing replace, allows same-projection replace and undoes atomically', () => {
    const start = startDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const { fovDegrees: _fov, ...baseCameraWithoutLens } = baseCamera
    void _fov
    const incompatible = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          ...baseCameraWithoutLens,
          replace: true,
          projection: 'orthographic',
          orthoHeight: 8,
        },
      ],
    })
    expect(incompatible).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'camera-projection-incompatible',
          path: 'commands[0].cameraId',
          commandIndex: 0,
          field: 'cameraId',
          affectedClipIds: ['clip-a', 'clip-b'],
        }),
      ],
    })
    if (!incompatible.ok) {
      expect(incompatible.issues[0].message).toContain('perspective')
      expect(incompatible.issues[0].message).toContain('orthographic')
      expect(incompatible.issues[0].message).toContain('"clip-a"')
      expect(incompatible.issues[0].message).toContain('"clip-b"')
    }
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.document.clips).toBe(start.clips)

    const compatible = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          ...baseCamera,
          replace: true,
          position: { x: 8, y: 5, z: 9 },
          fovDegrees: 70,
        },
      ],
    })
    expect(compatible).toMatchObject({
      ok: true,
      revision: 1,
      affected: { cameraIds: ['camera-hero'] },
    })
    expect(session.document.cameras).toEqual([
      {
        ...baseCameraRecord,
        position: { x: 8, y: 5, z: 9 },
        fovDegrees: 70,
      },
    ])
    expect(session.document.clips).toBe(start.clips)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.document.cameras).toEqual([baseCameraRecord])
    expect(session.document.clips).toBe(start.clips)
  })

  it('rejects replacing a projection when the replaced command omits projection explicitly', () => {
    const start = startDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const { projection: _projection, fovDegrees: _fov, ...rest } = baseCamera
    void _projection
    void _fov
    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          ...rest,
          replace: true,
          orthoHeight: 8,
        },
      ],
    })
    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      issues: [
        expect.objectContaining({
          code: 'camera-projection-incompatible',
          affectedClipIds: ['clip-a', 'clip-b'],
        }),
      ],
    })
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
  })
})

describe('cinematic records commands and inspection (1.17 repair R1)', () => {
  const routeRecord = (id: string) => ({
    version: 1,
    id,
    name: `Route ${id}`,
    closed: false,
    space: 'world',
    anchors: [
      {
        id: 'a0',
        position: { x: 0, y: 0, z: 0 },
        handleIn: { x: -1, y: 0, z: 0 },
        handleOut: { x: 1, y: 0, z: 0 },
      },
      {
        id: 'a1',
        position: { x: 3, y: 0, z: 0 },
        handleIn: { x: 2, y: 0, z: 0 },
        handleOut: { x: 4, y: 0, z: 0 },
      },
    ],
  })
  const rigRecord = (id: string): import('../editor/cameraRigs').CameraRigRecord => ({
    version: 1,
    id,
    cameraId: 'cam-1',
    clipId: 'clip-main',
    profile: 'look-at',
    startFrame: 0,
    endFrame: 48,
    position: { kind: 'saved' },
    aim: { kind: 'world', point: { x: 0, y: 0, z: 0 } },
    lens: { kind: 'saved' },
    shift: { kind: 'saved' },
  })

  function rigDocument() {
    return createProject({
      groups: [createGroup({ id: 'pod', name: 'Pod' })],
      parts: [],
      cameras: [
        {
          id: 'cam-1',
          name: 'Cam',
          position: { x: 0, y: 2, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 50,
        },
      ],
      clips: [
        {
          id: 'clip-main',
          name: 'Main',
          endFrame: 48,
          loop: false,
          tracks: [
            {
              nodeId: 'pod',
              keys: [
                { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
                { frame: 48, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
              ],
            },
          ],
        },
      ],
    })
  }

  it('creates route+constraint+rig in one batch (one undo), inspects, then deletes clean', () => {
    const start = rigDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const created = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'create-bezier-route', route: routeRecord('route-1') },
        {
          type: 'create-path-constraint',
          constraint: {
            version: 1,
            id: 'constraint-1',
            subjectId: 'pod',
            clipId: 'clip-main',
            pathRouteId: 'route-1',
            pathEndFrame: 48,
            attitude: 'keep',
          },
        },
        { type: 'create-camera-rig', rig: rigRecord('rig-1') },
      ],
    })
    expect(created).toMatchObject({ ok: true, revision: 1 })
    expect(created.ok && created.affected.routeIds).toEqual(['route-1'])
    expect(created.ok && created.affected.constraintIds).toEqual(['constraint-1'])
    expect(created.ok && created.affected.rigIds).toEqual(['rig-1'])
    expect(session.document.bezierRoutes).toHaveLength(1)
    expect(validateProjectDocument(session.document)).toEqual([])

    const inspected = api.inspectDetails({ kind: 'cinematic-records' })
    expect(inspected.kind).toBe('cinematic-records')
    if (inspected.kind === 'cinematic-records') {
      expect(inspected.items.map((row) => row.recordKind)).toEqual([
        'route',
        'constraint',
        'rig',
      ])
      expect(inspected.nextCursor).toBeNull()
    }

    // Route delete refuses while referenced.
    const refused = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [{ type: 'delete-bezier-route', routeId: 'route-1' }],
    })
    expect(refused.ok).toBe(false)
    if (!refused.ok) {
      expect(refused.issues[0].code).toBe('route-in-use')
    }
    expect(session.revision).toBe(1)

    // Modify rig, delete all records: fields omitted when emptied.
    const cleaned = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [
        {
          type: 'modify-camera-rig',
          rigId: 'rig-1',
          rig: { ...rigRecord('rig-1'), endFrame: 96 },
        },
        { type: 'delete-camera-rig', rigId: 'rig-1' },
        { type: 'delete-path-constraint', constraintId: 'constraint-1' },
        { type: 'delete-bezier-route', routeId: 'route-1' },
      ],
    })
    expect(cleaned).toMatchObject({ ok: true, revision: 2 })
    expect(session.document.cameraRigs).toBeUndefined()
    expect(session.document.pathConstraints).toBeUndefined()
    expect(session.document.bezierRoutes).toBeUndefined()
    expect(validateProjectDocument(session.document)).toEqual([])

    // One undo per batch: undo twice returns to the start document.
    expect(session.undo()).toBe(true)
    expect(session.document.cameraRigs).toHaveLength(1)
    expect(session.undo()).toBe(true)
    expect(session.document.bezierRoutes).toBeUndefined()
  })

  it('rejects stale revisions, duplicates and dangling references with coded issues', () => {
    const session = new EditorSession(rigDocument())
    const api = createLiveEditorApi({ session })
    const stale = api.execute({
      dslVersion: 1,
      baseRevision: 9,
      commands: [{ type: 'create-bezier-route', route: routeRecord('route-1') }],
    })
    expect(stale.ok).toBe(false)
    if (!stale.ok) expect(stale.code).toBe('stale-revision')

    const unknownRoute = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'create-path-constraint',
          constraint: {
            version: 1,
            id: 'constraint-x',
            subjectId: 'pod',
            pathRouteId: 'missing-route',
            pathEndFrame: 48,
            attitude: 'keep',
          },
        },
      ],
    })
    expect(unknownRoute.ok).toBe(false)
    if (!unknownRoute.ok) expect(unknownRoute.issues[0].code).toBe('unknown-route')

    const unknownCamera = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'create-camera-rig',
          rig: { ...rigRecord('rig-x'), cameraId: 'missing-cam' },
        },
      ],
    })
    expect(unknownCamera.ok).toBe(false)
    if (!unknownCamera.ok) expect(unknownCamera.issues[0].code).toBe('unknown-camera')
    expect(session.revision).toBe(0)
  })

  it('bakes a rig to editable camera keys in one undo step', () => {
    const start = {
      ...rigDocument(),
      cameraRigs: [rigRecord('rig-1')],
    }
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const baked = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'bake-camera-rig', rigId: 'rig-1' }],
    })
    expect(baked).toMatchObject({ ok: true, revision: 1 })
    const clip = session.document.clips[0]
    expect(clip.cameraTracks?.find((track) => track.cameraId === 'cam-1')?.keys.length).toBeGreaterThanOrEqual(2)
    // Rig source retained unchanged.
    expect(session.document.cameraRigs).toHaveLength(1)
    expect(session.undo()).toBe(true)
    expect(session.document.clips[0].cameraTracks).toBeUndefined()
  })

  it('pages cinematic-records inspection with revision-pinned cursors', () => {
    const routes = Array.from({ length: 70 }, (_, i) => routeRecord(`route-${String(i).padStart(3, '0')}`))
    const session = new EditorSession({
      ...rigDocument(),
      bezierRoutes: routes,
    } as ProjectDocument)
    const api = createLiveEditorApi({ session })
    const seen: string[] = []
    let cursor: { revision: number; offset: number } | null | undefined
    let pages = 0
    do {
      const page = api.inspectDetails(
        cursor === undefined ? { kind: 'cinematic-records' } : { kind: 'cinematic-records', cursor },
      )
      expect(page.kind).toBe('cinematic-records')
      if (page.kind !== 'cinematic-records') return
      expect(page.items.length).toBeGreaterThan(0)
      expect(page.items.length).toBeLessThanOrEqual(64)
      seen.push(...page.items.map((row) => row.id))
      cursor = page.nextCursor
      pages += 1
    } while (cursor !== null)
    expect(pages).toBeGreaterThan(1)
    expect(seen).toHaveLength(70)
    expect(seen[0]).toBe('route-000')
    expect(seen[69]).toBe('route-069')
  })
})
