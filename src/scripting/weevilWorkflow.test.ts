import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { decode as decodePng } from 'fast-png'
import * as THREE from 'three'

import {
  createProject,
  type ProjectDocument,
  type Vec3,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createNodeWorldMatrix } from '../viewport/meshGeometry'
import { createLiveEditorApi } from './liveEditorApi'

/**
 * End-to-end verification of the modelled weevil workflow through the same
 * live API the stdio MCP bridge calls. Everything below goes through the
 * revision check, planner, atomic apply and Undo history: no editor helper is
 * called directly.
 */

const REVISION_0 = 0
const BODY_COLOR: [number, number, number, number] = [72, 50, 32, 255]
const BODY_RECOLOR: [number, number, number, number] = [96, 66, 40, 255]
const SPOT_COLOR: [number, number, number, number] = [18, 10, 6, 255]
const LEG_PIVOT = { x: 0, y: 0.25, z: 0 }
const ANTENNA_PIVOT = { x: 0, y: -0.2, z: 0 }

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

/** Canvas stub consumed by GLTFExporter's image path. */
class TestCanvas {
  width = 1
  height = 1

  getContext(): {
    translate: () => void
    scale: () => void
    putImageData: () => void
  } {
    return {
      translate: () => {},
      scale: () => {},
      putImageData: () => {},
    }
  }

  toBlob(callback: (blob: Blob | null) => void, mimeType = 'image/png'): void {
    callback(new Blob([new Uint8Array([137, 80, 78, 71])], { type: mimeType }))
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

/** Minimal deterministic renderer seam; drives both pixels and view parity. */
class StubRenderer {
  outputColorSpace = ''
  private angle = 0
  private signature = 0

  setPixelRatio(): void {}
  setSize(): void {}
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}
  dispose(): void {}
  forceContextLoss(): void {}

  render(scene: THREE.Scene): void {
    const pivot = scene.getObjectByName('TurntablePivot')
    this.angle = THREE.MathUtils.radToDeg(pivot?.rotation.y ?? 0)
    let signature = 0
    scene.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return
      signature = (signature * 31 + 7) % 251
      const materials = Array.isArray(object.material)
        ? object.material
        : [object.material]
      for (const candidate of materials) {
        const material = candidate as THREE.ShaderMaterial
        const texture = material.uniforms?.uMap?.value as
          | THREE.DataTexture
          | undefined
        const data = (texture?.image as { data?: Uint8Array } | undefined)
          ?.data
        if (data === undefined) continue
        for (let index = 0; index < data.length; index += 1) {
          signature = (signature * 31 + data[index]) % 251
        }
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
      out[offset] = Math.round(this.angle) % 256
      out[offset + 1] = this.signature
      out[offset + 2] = 80
      out[offset + 3] = 255
    }
  }
}

interface GlbChunks {
  json: Record<string, any>
  bin: Uint8Array
}

function parseGlb(bytes: Uint8Array): GlbChunks {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  expect(view.getUint32(4, true)).toBe(2)
  expect(view.getUint32(8, true)).toBe(bytes.byteLength)

  let offset = 12
  let json: Record<string, any> | null = null
  let bin: Uint8Array | null = null
  while (offset < bytes.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const start = offset + 8
    const chunk = bytes.subarray(start, start + length)
    if (type === 0x4e4f534a) {
      json = JSON.parse(
        new TextDecoder().decode(chunk).replace(/\0+$/u, ''),
      ) as Record<string, any>
    } else if (type === 0x004e4942) {
      bin = chunk
    }
    offset = start + length
  }
  if (json === null || bin === null) {
    throw new Error('GLB is missing its JSON or BIN chunk')
  }
  return { json, bin }
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

const COMPONENT_SIZE: Record<number, number> = {
  5120: 1,
  5121: 1,
  5122: 2,
  5123: 2,
  5125: 4,
  5126: 4,
}
const ITEM_SIZE: Record<string, number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
}

function readAccessor(
  json: Record<string, any>,
  bin: Uint8Array,
  index: number,
): number[] {
  const accessor = json.accessors[index]
  const bufferView = json.bufferViews[accessor.bufferView]
  const size = COMPONENT_SIZE[accessor.componentType]
  const width = ITEM_SIZE[accessor.type]
  const stride = bufferView.byteStride ?? size * width
  const start = (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  const values: number[] = []
  for (let element = 0; element < accessor.count; element += 1) {
    for (let component = 0; component < width; component += 1) {
      const at = start + element * stride + component * size
      values.push(
        accessor.componentType === 5126
          ? view.getFloat32(at, true)
          : accessor.componentType === 5125
            ? view.getUint32(at, true)
            : view.getUint16(at, true),
      )
    }
  }
  return values
}

function worldVertices(
  document: ProjectDocument,
  partId: string,
): Array<[number, number, number]> {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) throw new Error(`missing part ${partId}`)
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
  const expected = worldVertices(before, partId)
  const actual = worldVertices(after, partId)
  expect(actual).toHaveLength(expected.length)
  actual.forEach((vertex, vertexIndex) => {
    vertex.forEach((component, axisIndex) => {
      expect(component).toBeCloseTo(expected[vertexIndex][axisIndex], 9)
    })
  })
}

function partById(document: ProjectDocument, id: string) {
  const part = document.parts.find((candidate) => candidate.id === id)
  if (part === undefined) throw new Error(`missing part ${id}`)
  return part
}

function solidFaces(document: ProjectDocument, partId: string) {
  return partById(document, partId).mesh.faces.filter(
    (face) => face.textureId === null,
  )
}

function keyBatch(
  clipId: string,
  nodeId: string,
  position: Vec3,
  frames: readonly number[],
  rotations: ReadonlyArray<{ x: number; y: number; z: number; w: number }>,
) {
  return frames.map((frame, index) => ({
    type: 'set-key',
    clipId,
    nodeId,
    frame,
    position,
    rotation: rotations[index],
  }))
}

beforeAll(() => {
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
})

afterAll(() => {
  vi.unstubAllGlobals()
})

describe('weevil workflow through the live editor API', () => {
  it('models, rigs, paints, renders and exports a deterministic scene', async () => {
    const session = new EditorSession(
      createProject({ id: 'weevil-study', name: 'Weevil Study' }),
    )
    const api = createLiveEditorApi({
      session,
      renderOptions: {
        rendererFactory: () =>
          new StubRenderer() as unknown as THREE.WebGLRenderer,
      },
    })

    // --- Batch 1: one command creates a 32-face solid body, plus nested rig.
    const structure = await api.execute({
      dslVersion: 1,
      baseRevision: REVISION_0,
      label: 'Weevil structure',
      commands: [
        {
          type: 'create-group',
          groupId: 'group-weevil',
          name: 'Weevil',
        },
        {
          type: 'create-group',
          groupId: 'group-weevil-body',
          name: 'Body',
          parentGroupId: 'group-weevil',
          position: { x: 0, y: 0.7, z: 0 },
        },
        {
          type: 'create-group',
          groupId: 'group-weevil-legs',
          name: 'Legs',
          parentGroupId: 'group-weevil',
        },
        {
          type: 'create-group',
          groupId: 'group-weevil-antennae',
          name: 'Antennae',
          parentGroupId: 'group-weevil',
        },
        {
          type: 'add-part',
          primitive: 'sphere',
          parentGroupId: 'group-weevil-body',
          name: 'Weevil Shell',
          baseColor: BODY_COLOR,
          position: { x: 0, y: 0.65, z: 0 },
          scale: { x: 0.55, y: 0.4, z: 0.7 },
        },
        {
          type: 'add-part',
          primitive: 'cylinder',
          parentGroupId: 'group-weevil-legs',
          name: 'Front Left Leg',
          baseColor: [42, 30, 20, 255],
          position: { x: -0.48, y: 0.45, z: 0.28 },
          scale: { x: 0.06, y: 0.5, z: 0.06 },
        },
        {
          type: 'add-part',
          primitive: 'cylinder',
          parentGroupId: 'group-weevil-legs',
          name: 'Middle Left Leg',
          baseColor: [42, 30, 20, 255],
          position: { x: -0.55, y: 0.45, z: 0 },
          scale: { x: 0.06, y: 0.5, z: 0.06 },
        },
        {
          type: 'add-part',
          primitive: 'cylinder',
          parentGroupId: 'group-weevil-legs',
          name: 'Back Left Leg',
          baseColor: [42, 30, 20, 255],
          position: { x: -0.5, y: 0.45, z: -0.28 },
          scale: { x: 0.06, y: 0.5, z: 0.06 },
        },
        {
          type: 'add-part',
          primitive: 'cylinder',
          parentGroupId: 'group-weevil-antennae',
          name: 'Left Antenna',
          baseColor: [30, 24, 18, 255],
          position: { x: -0.12, y: 0.95, z: 0.52 },
          scale: { x: 0.025, y: 0.4, z: 0.025 },
        },
        {
          type: 'add-part',
          primitive: 'cylinder',
          parentGroupId: 'group-weevil-antennae',
          name: 'Snout Draft',
          baseColor: [30, 24, 18, 255],
          position: { x: 0, y: 0.98, z: 0.58 },
          scale: { x: 0.05, y: 0.3, z: 0.05 },
        },
      ],
    })
    expect(structure).toMatchObject({
      ok: true,
      revision: 1,
      label: 'Weevil structure',
    })
    if (!structure.ok) throw new Error('structure batch failed')
    expect(structure.affected.partIds).toEqual([
      'part-sphere-r0-4',
      'part-cylinder-r0-5',
      'part-cylinder-r0-6',
      'part-cylinder-r0-7',
      'part-cylinder-r0-8',
      'part-cylinder-r0-9',
    ])
    expect(structure.affected.groupIds).toEqual([
      'group-weevil',
      'group-weevil-body',
      'group-weevil-legs',
      'group-weevil-antennae',
    ])

    const shellId = 'part-sphere-r0-4'
    const leftLegs = [
      'part-cylinder-r0-5',
      'part-cylinder-r0-6',
      'part-cylinder-r0-7',
    ]
    const leftAntenna = 'part-cylinder-r0-8'
    const snoutDraft = 'part-cylinder-r0-9'

    const afterStructure = session.document
    expect(afterStructure.textures).toHaveLength(0)
    const shell = partById(afterStructure, shellId)
    expect(shell.name).toBe('Weevil Shell')
    expect(shell.parentGroupId).toBe('group-weevil-body')
    expect(shell.mesh.faces).toHaveLength(32)
    expect(solidFaces(afterStructure, shellId)).toHaveLength(32)
    expect(shell.mesh.faces.every((face) => face.baseColor[0] === 72)).toBe(
      true,
    )
    expect(
      afterStructure.groups.find((group) => group.id === 'group-weevil-legs')
        ?.parentGroupId,
    ).toBe('group-weevil')

    const inspection = api.inspect()
    expect(
      inspection.parts.find((part) => part.id === shellId)?.name,
    ).toBe('Weevil Shell')
    expect(
      inspection.faces.filter((face) => face.partId === shellId),
    ).toHaveLength(32)
    expect(
      inspection.faces
        .filter((face) => face.partId === shellId)
        .every((face) => face.textureId === null),
    ).toBe(true)

    // --- One set-part recolours all 32 solid faces without an atlas slot.
    const recolor = await api.execute({
      dslVersion: 1,
      baseRevision: 1,
      label: 'Recolour shell',
      commands: [
        {
          type: 'set-part',
          partId: shellId,
          name: 'Weevil Shell',
          baseColor: BODY_RECOLOR,
        },
      ],
    })
    expect(recolor).toMatchObject({ ok: true, revision: 2 })
    if (!recolor.ok) throw new Error('recolour failed')
    expect(recolor.affected.partIds).toEqual([shellId])
    expect(recolor.affected.faceIds).toHaveLength(32)
    expect(recolor.affected.textureIds).toBeUndefined()
    expect(session.document.textures).toHaveLength(0)
    expect(
      solidFaces(session.document, shellId).every(
        (face) => face.baseColor[0] === 96 && face.textureId === null,
      ),
    ).toBe(true)

    // --- Batch 2: mirror legs/antenna and replace the provisional snout.
    const mirrorAndReplace = await api.execute({
      dslVersion: 1,
      baseRevision: 2,
      label: 'Mirror limbs',
      commands: [
        {
          type: 'duplicate-part',
          partId: leftLegs[0],
          newPartId: 'part-leg-front-right',
          name: 'Front Right Leg',
          mirrorAxis: 'x',
        },
        {
          type: 'duplicate-part',
          partId: leftLegs[1],
          newPartId: 'part-leg-middle-right',
          name: 'Middle Right Leg',
          mirrorAxis: 'x',
        },
        {
          type: 'duplicate-part',
          partId: leftLegs[2],
          newPartId: 'part-leg-back-right',
          name: 'Back Right Leg',
          mirrorAxis: 'x',
        },
        {
          type: 'duplicate-part',
          partId: leftAntenna,
          newPartId: 'part-antenna-right',
          name: 'Right Antenna',
          mirrorAxis: 'x',
        },
        { type: 'delete-part', partId: snoutDraft },
        {
          type: 'add-part',
          primitive: 'cylinder',
          parentGroupId: 'group-weevil-antennae',
          name: 'Weevil Snout',
          baseColor: [38, 28, 18, 255],
          position: { x: 0, y: 0.98, z: 0.58 },
          scale: { x: 0.05, y: 0.3, z: 0.05 },
        },
      ],
    })
    expect(mirrorAndReplace).toMatchObject({ ok: true, revision: 3 })
    if (!mirrorAndReplace.ok) throw new Error('mirror batch failed')
    expect(mirrorAndReplace.affected.partIds).toEqual(
      expect.arrayContaining([
        'part-leg-front-right',
        'part-leg-middle-right',
        'part-leg-back-right',
        'part-antenna-right',
        snoutDraft,
        'part-cylinder-r2-5',
      ]),
    )
    const snoutId = 'part-cylinder-r2-5'
    expect(session.document.parts.some((part) => part.id === snoutDraft)).toBe(
      false,
    )
    expect(partById(session.document, 'part-leg-front-right').position.x).toBe(
      -partById(session.document, leftLegs[0]).position.x,
    )
    expect(partById(session.document, snoutId).name).toBe('Weevil Snout')

    // --- Set working pivots without moving any resting geometry.
    const beforePivots = session.document
    const pivotTargets = [
      ...leftLegs,
      'part-leg-front-right',
      'part-leg-middle-right',
      'part-leg-back-right',
      leftAntenna,
      'part-antenna-right',
    ]
    const pivots = await api.execute({
      dslVersion: 1,
      baseRevision: 3,
      label: 'Set pivots',
      commands: pivotTargets.map((partId) => ({
        type: 'set-pivot' as const,
        partId,
        pivot: partId.includes('antenna') ? ANTENNA_PIVOT : LEG_PIVOT,
      })),
    })
    expect(pivots).toMatchObject({ ok: true, revision: 4 })
    for (const partId of pivotTargets) {
      expectWorldVerticesClose(beforePivots, session.document, partId)
      expect(partById(session.document, partId).pivot).toEqual(
        partId.includes('antenna') ? ANTENNA_PIVOT : LEG_PIVOT,
      )
    }

    // --- Batch 3: one gait clip with alternating leg phases and antennae.
    const gaitCommands: unknown[] = [
      {
        type: 'create-clip',
        clipId: 'clip-weevil-gait',
        name: 'Weevil Gait',
        endFrame: 12,
        loop: true,
      },
    ]
    const phaseA = [
      { x: 0.35, y: 0, z: 0, w: 0.9367497 },
      { x: -0.35, y: 0, z: 0, w: 0.9367497 },
      { x: 0.35, y: 0, z: 0, w: 0.9367497 },
    ]
    const phaseB = [
      { x: -0.35, y: 0, z: 0, w: 0.9367497 },
      { x: 0.35, y: 0, z: 0, w: 0.9367497 },
      { x: -0.35, y: 0, z: 0, w: 0.9367497 },
    ]
    for (const [index, partId] of pivotTargets.entries()) {
      if (partId.includes('antenna')) continue
      const part = partById(session.document, partId)
      gaitCommands.push(
        ...keyBatch(
          'clip-weevil-gait',
          partId,
          part.position,
          [0, 6, 12],
          index % 2 === 0 ? phaseA : phaseB,
        ),
      )
    }
    const antennaSway = [
      { x: 0, y: 0, z: 0.12, w: 0.99278 },
      { x: 0, y: 0, z: -0.12, w: 0.99278 },
      { x: 0, y: 0, z: 0.12, w: 0.99278 },
    ]
    for (const partId of [leftAntenna, 'part-antenna-right']) {
      const part = partById(session.document, partId)
      gaitCommands.push(
        ...keyBatch(
          'clip-weevil-gait',
          partId,
          part.position,
          [0, 6, 12],
          antennaSway,
        ),
      )
    }
    const gait = await api.execute({
      dslVersion: 1,
      baseRevision: 4,
      label: 'Weave gait',
      commands: gaitCommands as any,
    })
    expect(gait).toMatchObject({ ok: true, revision: 5 })
    if (!gait.ok) throw new Error('gait batch failed')
    expect(gait.affected.clipIds).toEqual(['clip-weevil-gait'])

    const clips = api.inspectDetails({ kind: 'clips' })
    expect(clips).toMatchObject({
      kind: 'clips',
      revision: 5,
      fps: 24,
    })
    if (clips.kind !== 'clips') throw new Error('unexpected clips result')
    expect(clips.items).toEqual([
      expect.objectContaining({
        clipId: 'clip-weevil-gait',
        name: 'Weevil Gait',
        endFrame: 12,
        loop: true,
        trackCount: 8,
      }),
    ])
    const keys = api.inspectDetails({
      kind: 'keys',
      clipId: 'clip-weevil-gait',
    })
    if (keys.kind !== 'keys') throw new Error('unexpected keys result')
    expect(keys.items.map((item) => item.frame)).toEqual(
      pivotTargets.flatMap(() => [0, 6, 12]),
    )
    expect(new Set(keys.items.map((item) => item.nodeId))).toEqual(
      new Set(pivotTargets),
    )

    // --- Render the rigged rest pose before any atlas allocation.
    const beforeSpots = await api.renderScene({
      baseRevision: 5,
      width: 48,
      height: 48,
      yawDegrees: 0,
    })
    expect(beforeSpots).toMatchObject({
      ok: true,
      revision: 5,
      width: 48,
      height: 48,
    })
    if (!beforeSpots.ok) throw new Error('initial render failed')
    const beforePng = decodePng(decodeBase64(beforeSpots.png))
    expect(beforePng.width).toBe(48)
    expect(beforePng.height).toBe(48)

    // --- Batch 4: atlas spots on four shell faces.
    const spotFaces = [
      `${shellId}-face-band-1-0`,
      `${shellId}-face-band-1-1`,
      `${shellId}-face-band-1-7`,
      `${shellId}-face-top-0`,
    ]
    const spotCommands: unknown[] = []
    for (const faceId of spotFaces) {
      spotCommands.push({ type: 'make-face-paintable', faceId })
      spotCommands.push({
        type: 'draw-face-shape',
        faceId,
        kind: 'filled-ellipse',
        space: 'face',
        start: { x: 0.2, y: 0.2 },
        end: { x: 0.8, y: 0.8 },
        color: SPOT_COLOR,
      })
    }
    const spots = await api.execute({
      dslVersion: 1,
      baseRevision: 5,
      label: 'Paint atlas spots',
      commands: spotCommands as any,
    })
    expect(spots).toMatchObject({ ok: true, revision: 6 })
    if (!spots.ok) throw new Error('spot batch failed')
    expect(spots.affected.textureIds).toEqual(['project-atlas'])
    expect(spots.affected.faceIds).toEqual(spotFaces)

    expect(session.document.textures).toHaveLength(1)
    const atlas = session.document.textures[0]
    expect(atlas.id).toBe('project-atlas')
    expect(atlas.width).toBeGreaterThan(0)
    expect(atlas.height).toBeGreaterThan(0)
    const spotTexels = atlas.pixels.reduce((count, channel, index) => {
      if (index % 4 !== 0) return count
      return channel === SPOT_COLOR[0] &&
        atlas.pixels[index + 1] === SPOT_COLOR[1] &&
        atlas.pixels[index + 2] === SPOT_COLOR[2] &&
        atlas.pixels[index + 3] === SPOT_COLOR[3]
        ? count + 1
        : count
    }, 0)
    expect(spotTexels).toBeGreaterThan(0)
    for (const faceId of spotFaces) {
      expect(
        api.inspectDetails({ kind: 'face-paint', faceId }),
      ).toMatchObject({
        kind: 'face-paint',
        revision: 6,
        faceId,
        partId: shellId,
        texture: {
          textureId: 'project-atlas',
          kind: 'atlas',
        },
      })
    }
    expect(solidFaces(session.document, shellId)).toHaveLength(32 - 4)

    const afterSpots = await api.renderScene({
      baseRevision: 6,
      width: 48,
      height: 48,
      yawDegrees: 0,
    })
    expect(afterSpots).toMatchObject({ ok: true, revision: 6 })
    if (!afterSpots.ok) throw new Error('spot render failed')
    expect(afterSpots.png).not.toBe(beforeSpots.png)

    const sideView = await api.renderScene({
      baseRevision: 6,
      width: 48,
      height: 48,
      yawDegrees: 90,
    })
    expect(sideView).toMatchObject({ ok: true, revision: 6 })
    if (!sideView.ok) throw new Error('side render failed')
    expect(sideView.png).not.toBe(afterSpots.png)
    const sidePng = decodePng(decodeBase64(sideView.png))
    expect(sidePng.width).toBe(48)

    // --- Stale and late-failing batches leave the committed scene intact.
    const beforeFailures = session.document
    const beforeFailuresRevision = session.revision
    const beforeFailuresUndo = session.canUndo
    const beforeFailuresRedo = session.canRedo
    const beforeFailureInspection = api.inspect()
    const beforeFailureClips = api.inspectDetails({ kind: 'clips' })
    const beforeFailureKeys = api.inspectDetails({
      kind: 'keys',
      clipId: 'clip-weevil-gait',
    })
    const beforeFailurePixels = Uint8Array.from(atlas.pixels)

    const stale = await api.execute({
      dslVersion: 1,
      baseRevision: 5,
      label: 'Stale weevil batch',
      commands: [
        { type: 'resize-part', partId: shellId, axis: 'y', factor: 1.5 },
        {
          type: 'fill-face',
          faceId: spotFaces[0],
          color: [1, 2, 3, 255],
        },
      ],
    })
    expect(stale).toEqual({
      ok: false,
      code: 'stale-revision',
      revision: 6,
      issues: [],
    })

    const lateFailure = await api.execute({
      dslVersion: 1,
      baseRevision: 6,
      label: 'Late mixed failure',
      commands: [
        {
          type: 'fill-face',
          faceId: spotFaces[1],
          color: [9, 9, 9, 255],
        },
        {
          type: 'move-key',
          clipId: 'clip-weevil-gait',
          nodeId: leftLegs[0],
          fromFrame: 0,
          toFrame: 6,
        },
      ],
    })
    expect(lateFailure).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 6,
      issues: [
        expect.objectContaining({
          code: 'key-collision',
          commandIndex: 1,
          field: 'toFrame',
        }),
      ],
    })
    expect(session.document).toBe(beforeFailures)
    expect(session.revision).toBe(beforeFailuresRevision)
    expect(session.canUndo).toBe(beforeFailuresUndo)
    expect(session.canRedo).toBe(beforeFailuresRedo)
    expect(api.inspect()).toEqual(beforeFailureInspection)
    expect(api.inspectDetails({ kind: 'clips' })).toEqual(beforeFailureClips)
    expect(
      api.inspectDetails({ kind: 'keys', clipId: 'clip-weevil-gait' }),
    ).toEqual(beforeFailureKeys)
    expect(Array.from(session.document.textures[0].pixels)).toEqual(
      Array.from(beforeFailurePixels),
    )

    // --- One successful mixed batch is one Undo step.
    const beforeMixed = session.document
    const beforeMixedInspection = api.inspect()
    const mixed = await api.execute({
      dslVersion: 1,
      baseRevision: 6,
      label: 'Mixed adjustments',
      commands: [
        {
          type: 'transform-part',
          partId: 'part-leg-front-right',
          position: { x: 0.48, y: 0.45, z: 0.28 },
        },
        {
          type: 'fill-face',
          faceId: spotFaces[2],
          color: [70, 20, 10, 255],
        },
        {
          type: 'update-clip',
          clipId: 'clip-weevil-gait',
          name: 'Weevil Gait Final',
        },
      ],
    })
    expect(mixed).toMatchObject({ ok: true, revision: 7 })
    if (!mixed.ok) throw new Error('mixed batch failed')
    expect(mixed.affected).toMatchObject({
      partIds: ['part-leg-front-right'],
      faceIds: [spotFaces[2]],
      clipIds: ['clip-weevil-gait'],
    })
    expect(session.canUndo).toBe(true)

    expect(session.undo()).toBe(true)
    expect(session.revision).toBe(8)
    expect(session.document).toBe(beforeMixed)
    const restored = api.inspect()
    expect(restored.parts).toEqual(beforeMixedInspection.parts)
    expect(restored.groups).toEqual(beforeMixedInspection.groups)
    expect(restored.faces).toEqual(beforeMixedInspection.faces)

    // --- Export the recovered committed document as a parseable animated GLB.
    const exported = await api.exportScene({ baseRevision: 8 })
    expect(exported).toMatchObject({
      ok: true,
      revision: 8,
      mediaType: 'model/gltf-binary',
    })
    if (!exported.ok) throw new Error(exported.message)
    if (!('glb' in exported)) throw new Error('expected an inline GLB export')
    const bytes = decodeBase64(exported.glb)
    expect(exported.byteLength).toBe(bytes.byteLength)
    const { json, bin } = parseGlb(bytes)

    const nodeNames = json.nodes
      .map((node: Record<string, any>) => node.name)
      .filter((name: unknown): name is string => typeof name === 'string')
    expect(nodeNames).toEqual(
      expect.arrayContaining([
        'Weevil',
        'Body',
        'Legs',
        'Antennae',
        'Weevil Shell',
        'Front Left Leg',
        'Front Right Leg',
        'Left Antenna',
        'Right Antenna',
        'Weevil Snout',
      ]),
    )
    const nodeIndexByName = new Map<string, number>()
    json.nodes.forEach((node: Record<string, any>, index: number) => {
      if (typeof node.name === 'string') nodeIndexByName.set(node.name, index)
    })
    const weevilNode = json.nodes[nodeIndexByName.get('Weevil')!]
    const weevilBodyNode = json.nodes[weevilNode.children[0]]
    expect(weevilBodyNode.name).toBe('Weevil body')
    expect(weevilBodyNode.children).toEqual(
      expect.arrayContaining([
        nodeIndexByName.get('Body'),
        nodeIndexByName.get('Legs'),
        nodeIndexByName.get('Antennae'),
      ]),
    )
    const bodyGroup = json.nodes[nodeIndexByName.get('Body')!]
    const bodyY = bodyGroup.matrix
      ? bodyGroup.matrix[13]
      : bodyGroup.translation?.[1]
    expect(bodyY).toBeCloseTo(0.7)
    const shellNode = json.nodes[nodeIndexByName.get('Weevil Shell')!]
    const shellMeshNode = json.nodes[shellNode.children[0]]
    const shellPrimitive = json.meshes[shellMeshNode.mesh].primitives[0]
    const positions = json.accessors[shellPrimitive.attributes.POSITION]
    expect(positions.type).toBe('VEC3')
    expect(positions.count).toBeGreaterThan(0)
    expect(positions.min).toHaveLength(3)
    expect(json.textures.length).toBeGreaterThan(0)
    expect(json.images[0].mimeType).toBe('image/png')
    expect(json.skins ?? []).toEqual([])

    expect(Array.isArray(json.animations)).toBe(true)
    const gaitAnimation = json.animations.find(
      (animation: Record<string, any>) => animation.name === 'Weevil Gait',
    )
    expect(gaitAnimation).toBeDefined()
    expect(gaitAnimation.channels.length).toBeGreaterThan(0)
    const legChannel = gaitAnimation.channels.find(
      (channel: Record<string, any>) =>
        json.nodes[channel.target.node].name === 'Front Left Leg',
    )
    expect(legChannel).toBeDefined()
    expect(['translation', 'rotation']).toContain(legChannel.target.path)
    const sampler = gaitAnimation.samplers[legChannel.sampler]
    const times = readAccessor(json, bin, sampler.input)
    expect(times).toEqual([0, 0.25, 0.5])

    expect(session.document).toBe(beforeMixed)
    expect(session.revision).toBe(8)
  })

  it('keys, inspects and exports an optional scale track through the live editor API', async () => {
    const session = new EditorSession(
      createProject({ id: 'scale-study', name: 'Scale Study' }),
    )
    const api = createLiveEditorApi({ session })

    const added = await api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'add-part',
          primitive: 'box',
          name: 'Squash Cube',
          position: { x: 0, y: 0.5, z: 0 },
          scale: { x: 1, y: 1, z: 1 },
        },
      ],
    })
    expect(added.ok).toBe(true)
    if (!added.ok) throw new Error('add-part failed')
    const nodeId = added.affected.partIds[0]
    expect(nodeId).toBeDefined()

    const identity = { x: 0, y: 0, z: 0, w: 1 }
    const position = { x: 0, y: 0.5, z: 0 }
    const keyed = await api.execute({
      dslVersion: 1,
      baseRevision: added.revision,
      label: 'Squash scale track',
      commands: [
        {
          type: 'create-clip',
          clipId: 'clip-squash',
          name: 'Squash',
          endFrame: 24,
        },
        {
          type: 'set-key',
          clipId: 'clip-squash',
          nodeId,
          frame: 0,
          position,
          rotation: identity,
          scale: { x: 1, y: 1, z: 1 },
        },
        {
          type: 'set-key',
          clipId: 'clip-squash',
          nodeId,
          frame: 12,
          position,
          rotation: identity,
          scale: { x: 2, y: 0.5, z: 1 },
        },
        {
          type: 'set-key',
          clipId: 'clip-squash',
          nodeId,
          frame: 24,
          position,
          rotation: identity,
          scale: { x: 1, y: 1, z: 1 },
        },
      ],
    })
    expect(keyed).toMatchObject({
      ok: true,
      affected: { clipIds: ['clip-squash'] },
    })
    if (!keyed.ok) throw new Error('scale key batch failed')

    const inspected = api.inspectDetails({
      kind: 'keys',
      clipId: 'clip-squash',
    })
    if (inspected.kind !== 'keys') throw new Error('unexpected inspection result')
    expect(inspected.items.map((item) => item.frame)).toEqual([0, 12, 24])
    expect(inspected.items.map((item) => item.scale)).toEqual([
      { x: 1, y: 1, z: 1 },
      { x: 2, y: 0.5, z: 1 },
      { x: 1, y: 1, z: 1 },
    ])

    const exported = await api.exportScene({ baseRevision: keyed.revision })
    expect(exported).toMatchObject({ ok: true, revision: keyed.revision })
    if (!exported.ok) throw new Error(exported.message)
    if (!('glb' in exported)) throw new Error('expected an inline GLB export')
    const { json, bin } = parseGlb(decodeBase64(exported.glb))

    const animation = json.animations.find(
      (candidate: Record<string, any>) => candidate.name === 'Squash',
    )
    expect(animation).toBeDefined()
    const scaleChannel = animation.channels.find(
      (channel: Record<string, any>) => channel.target.path === 'scale',
    )
    expect(scaleChannel).toBeDefined()
    expect(json.nodes[scaleChannel.target.node].name).toBe('Squash Cube')
    const sampler = animation.samplers[scaleChannel.sampler]
    expect(readAccessor(json, bin, sampler.input)).toEqual([0, 0.5, 1])
    expect(readAccessor(json, bin, sampler.output)).toEqual([
      1, 1, 1, 2, 0.5, 1, 1, 1, 1,
    ])
  })
})
