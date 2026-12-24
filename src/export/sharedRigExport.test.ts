import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { decode as decodePng, encode as encodePng } from 'fast-png'
import validator from 'gltf-validator'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type Face,
  type GroupRecord,
  type Mesh,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type Transform,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import {
  captureSharedRig,
  evaluateSharedRigCompatibility,
  type SharedRigDefinition,
} from '../editor/sharedRig'
import { createNodeWorldMatrix } from '../viewport/meshGeometry'
import {
  createExportScene,
  exportProjectGlb,
  exportProjectGlbAnimationLibrary,
  exportProjectGlbModelOnly,
} from './exportGlb'
import { createAnimatedClips } from './projectAnimationExport'
import {
  SharedRigExportError,
  allocateDocumentClipRuntimeNames,
  evaluateSharedRigClipEligibilities,
  evaluateSharedRigClipEligibility,
  sharedRigContainerName,
  sharedRigContentsName,
  sharedRigControlPath,
  sharedRigControlPaths,
  sharedRigPivotName,
  validateAnimationLibraryClipSelection,
} from './sharedRigExport'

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
    if (this.image === null) throw new Error('test canvas has no image data')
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
    callback(new Blob([new Uint8Array(bytes)], { type: mimeType }))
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
      if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
      return new TestCanvas()
    },
  })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('createImageBitmap', async (blob: Blob) => {
    const png = decodePng(new Uint8Array(await blob.arrayBuffer()))
    return { width: png.width, height: png.height, close: () => {} }
  })
})

afterAll(() => {
  vi.unstubAllGlobals()
})

// ---------------------------------------------------------------------------
// Fixture: a car rig (car -> wheel -> hub, car -> door) with mesh
// attachments, signed scale on the wheel, offset pivots everywhere, a
// scale-animated hub and clips that mix registered and ordinary targets.
// ---------------------------------------------------------------------------

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }
const CAR_POS: Vec3 = { x: 1, y: 0, z: 0 }
const CAR_REST: Quaternion = rotY(90)
const WHEEL_POS: Vec3 = { x: 0.8, y: -0.4, z: 0.9 }
const HUB_POS: Vec3 = { x: 0, y: 0, z: 0.05 }
const DOOR_POS: Vec3 = { x: -0.2, y: 0.3, z: 1.1 }
const DOOR_REST: Quaternion = rotZ(90)
const TEXTURE_ID = 'texture-wheel'

function rotY(degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 180 / 2
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}

function rotZ(degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 180 / 2
  return { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) }
}

function tf(position: Vec3, overrides: Partial<Transform> = {}): Transform {
  return {
    ...createIdentityTransform(),
    position: { ...position },
    ...overrides,
  }
}

function paintedBox(idPrefix: string): Mesh {
  const mesh = createBoxMesh({ idPrefix })
  const uvs = [
    { u: 0, v: 0 },
    { u: 1, v: 0 },
    { u: 1, v: 1 },
    { u: 0, v: 1 },
  ]
  return {
    vertices: mesh.vertices,
    faces: mesh.faces.map((face): Face =>
      face.vertexIds.length === 4
        ? {
            ...face,
            textureId: TEXTURE_ID,
            slot: 0,
            uvs: uvs.map((uv) => ({ ...uv })),
          }
        : face,
    ),
  }
}

function boxPart(options: {
  id: string
  name: string
  parentGroupId?: string | null
  transform?: Transform
  painted?: boolean
}): PartRecord {
  return createPart({
    id: options.id,
    name: options.name,
    parentGroupId: options.parentGroupId ?? null,
    transform: options.transform ?? createIdentityTransform(),
    mesh: options.painted
      ? paintedBox(options.id)
      : createBoxMesh({ idPrefix: options.id }),
  })
}

interface CarBuildOptions {
  suffix: string
  labelSuffix?: string
  claimNames?: boolean
}

function buildCar(options: CarBuildOptions): ProjectDocument {
  const s = options.suffix
  const label = options.labelSuffix ?? ''
  const car = `g-car${s}`
  const wheel = `g-wheel${s}`
  const hub = `g-hub${s}`
  const door = `g-door${s}`
  const spare = `g-spare${s}`

  const groups: GroupRecord[] = [
    createGroup({
      id: car,
      name: `Car${label}`,
      transform: tf(CAR_POS, {
        rotation: { ...CAR_REST },
        pivot: { x: 0.5, y: 0, z: 0 },
      }),
    }),
    createGroup({
      id: wheel,
      name: `Front Left Wheel${label}`,
      parentGroupId: car,
      transform: tf(WHEEL_POS, {
        scale: { x: -1, y: 1, z: 1 },
        pivot: { x: 0, y: 0.1, z: 0 },
      }),
    }),
    createGroup({
      id: hub,
      name: `Wheel Hub${label}`,
      parentGroupId: wheel,
      transform: tf(HUB_POS, { pivot: { x: 0.1, y: 0, z: 0 } }),
    }),
    createGroup({
      id: door,
      name: `Driver Door${label}`,
      parentGroupId: car,
      transform: tf(DOOR_POS, {
        rotation: { ...DOOR_REST },
        pivot: { x: 0, y: 0, z: 0.2 },
      }),
    }),
    createGroup({
      id: spare,
      name: `Spare Parts${label}`,
      transform: tf({ x: 2, y: 0, z: 2 }),
    }),
  ]

  const parts: PartRecord[] = [
    boxPart({
      id: `part-wheel${s}`,
      name: `Wheel Mesh${label}`,
      parentGroupId: wheel,
      painted: true,
    }),
    boxPart({
      id: `part-hub${s}`,
      name: `Hubcap${label}`,
      parentGroupId: hub,
      transform: tf({ x: 0.2, y: 0, z: 0 }),
    }),
    boxPart({
      id: `part-door${s}`,
      name: `Door Mesh${label}`,
      parentGroupId: door,
      transform: tf({ x: 0.5, y: 0, z: 0 }),
    }),
    boxPart({
      id: `part-loose${s}`,
      name: `Loose Panel${label}`,
      transform: tf({ x: 3, y: 0, z: 0 }),
    }),
    boxPart({
      id: `part-spare${s}`,
      name: `Spare Panel${label}`,
      parentGroupId: spare,
    }),
  ]

  if (options.claimNames) {
    // Attachments deliberately named like shared paths, plus a new
    // attachment group under the root control and reversed part order.
    groups.push(
      createGroup({
        id: `g-trim${s}`,
        name: 'car_Rig',
        parentGroupId: car,
        transform: tf({ x: 0, y: 1, z: 0 }),
      }),
    )
    parts.push(
      boxPart({
        id: `part-steal${s}`,
        name: 'car_Pivot',
        parentGroupId: `g-trim${s}`,
      }),
    )
    parts.reverse()
  }

  const key = (
    frame: number,
    position: Vec3,
    rotation: Quaternion,
    scale?: Vec3,
  ) => ({
    frame,
    position: { ...position },
    rotation: { ...rotation },
    ...(scale === undefined ? {} : { scale: { ...scale } }),
  })

  const document = createProject({
    id: `project-car${s}`,
    name: 'Car',
    groups,
    parts,
    textures: [
      {
        id: TEXTURE_ID,
        ownerPartId: `part-wheel${s}`,
        width: 4,
        height: 4,
        pixels: new Uint8Array(4 * 4 * 4).fill(128),
      },
    ],
    clips: [
      {
        id: 'clip-empty',
        name: 'Spin',
        endFrame: 24,
        loop: false,
        tracks: [],
      },
      {
        id: 'clip-drive',
        name: 'Drive',
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: car,
            keys: [
              key(0, CAR_POS, CAR_REST),
              key(12, { x: 1, y: 0.2, z: 0 }, CAR_REST),
              key(24, CAR_POS, CAR_REST),
            ],
          },
          {
            nodeId: wheel,
            keys: [
              key(0, WHEEL_POS, IDENTITY),
              key(12, WHEEL_POS, rotY(45)),
              key(24, WHEEL_POS, rotY(90)),
            ],
          },
          {
            nodeId: hub,
            keys: [
              key(0, HUB_POS, IDENTITY, { x: 1, y: 1, z: 1 }),
              key(12, HUB_POS, IDENTITY, { x: 2, y: 1, z: 1 }),
              key(24, HUB_POS, IDENTITY, { x: 1, y: 1, z: 1 }),
            ],
          },
          {
            // No frame-zero key: resolution inserts the door rest pose.
            nodeId: door,
            keys: [key(12, DOOR_POS, rotZ(45)), key(24, DOOR_POS, rotZ(0))],
          },
        ],
      },
      {
        id: 'clip-spin-wheel',
        name: 'Spin',
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: wheel,
            keys: [key(0, WHEEL_POS, IDENTITY), key(24, WHEEL_POS, rotY(90))],
          },
        ],
      },
      {
        id: 'clip-spin-door',
        name: 'Spin',
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: door,
            keys: [key(0, DOOR_POS, DOOR_REST), key(24, DOOR_POS, rotZ(0))],
          },
        ],
      },
      {
        id: 'clip-spin-part',
        name: 'Spin',
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: `part-wheel${s}`,
            keys: [
              key(0, { x: 0, y: 0, z: 0 }, IDENTITY),
              key(24, { x: 0.5, y: 0, z: 0 }, IDENTITY),
            ],
          },
        ],
      },
    ],
  })

  return document
}

function masterDocument(): ProjectDocument {
  return captureSharedRig(buildCar({ suffix: '' }), 'g-car', 'car')
}

function remapDeclaration(
  definition: SharedRigDefinition,
  suffix: string,
): SharedRigDefinition {
  return {
    exportNamespace: definition.exportNamespace,
    rootGroupId: `${definition.rootGroupId}${suffix}`,
    controls: definition.controls.map((control) => ({
      groupId: `${control.groupId}${suffix}`,
      bindingName: control.bindingName,
      parentGroupId:
        control.parentGroupId === null
          ? null
          : `${control.parentGroupId}${suffix}`,
      rest: {
        position: { ...control.rest.position },
        rotation: { ...control.rest.rotation },
        scale: { ...control.rest.scale },
        pivot: { ...control.rest.pivot },
      },
    })),
  }
}

function variantDocument(): ProjectDocument {
  const master = masterDocument()
  const built = buildCar({
    suffix: '-v2',
    labelSuffix: ' (Variant)',
    claimNames: true,
  })
  return {
    ...built,
    sharedRig: remapDeclaration(master.sharedRig!, '-v2'),
  }
}

const EXPECTED_PATHS = [
  'car_Rig/car_Pivot',
  'car_Rig/car_Pivot/car_Contents/front_left_wheel_Pivot',
  'car_Rig/car_Pivot/car_Contents/front_left_wheel_Pivot/front_left_wheel_Contents/wheel_hub_Pivot',
  'car_Rig/car_Pivot/car_Contents/driver_door_Pivot',
]
const PIVOT_NAMES = [
  'car_Pivot',
  'front_left_wheel_Pivot',
  'wheel_hub_Pivot',
  'driver_door_Pivot',
]
const CONTENTS_NAMES = [
  'car_Contents',
  'front_left_wheel_Contents',
  'wheel_hub_Contents',
  'driver_door_Contents',
]

// ---------------------------------------------------------------------------
// GLB reading helpers (same shapes as the sibling export suites).
// ---------------------------------------------------------------------------

interface GlbChunks {
  json: Record<string, any>
  bin: Uint8Array
}

function parseGlb(buffer: ArrayBuffer): GlbChunks {
  const view = new DataView(buffer)
  if (view.getUint32(0, true) !== 0x46546c67) throw new Error('not a GLB')
  let offset = 12
  let json: Record<string, any> | null = null
  let bin: Uint8Array | null = null
  while (offset < buffer.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const start = offset + 8
    const bytes = new Uint8Array(buffer, start, length)
    if (type === 0x4e4f534a) {
      json = JSON.parse(new TextDecoder().decode(bytes).replace(/\0+$/u, ''))
    } else if (type === 0x004e4942) {
      bin = bytes
    }
    offset = start + length
  }
  if (json === null || bin === null) throw new Error('GLB missing chunks')
  return { json, bin }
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
      switch (accessor.componentType) {
        case 5126:
          values.push(view.getFloat32(at, true))
          break
        case 5125:
          values.push(view.getUint32(at, true))
          break
        case 5123:
          values.push(view.getUint16(at, true))
          break
        case 5121:
          values.push(view.getUint8(at))
          break
        default:
          throw new Error(`unsupported component ${accessor.componentType}`)
      }
    }
  }
  return values
}

function multiplyMatrices(a: number[], b: number[]): number[] {
  const result = new Array<number>(16).fill(0)
  for (let column = 0; column < 4; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0
      for (let index = 0; index < 4; index += 1) {
        sum += a[index * 4 + row] * b[column * 4 + index]
      }
      result[column * 4 + row] = sum
    }
  }
  return result
}

function nodeLocalMatrix(node: Record<string, any>): number[] {
  if (Array.isArray(node.matrix)) return node.matrix as number[]
  const [tx, ty, tz] = (node.translation as number[] | undefined) ?? [0, 0, 0]
  const [x, y, z, w] = (node.rotation as number[] | undefined) ?? [0, 0, 0, 1]
  const [sx, sy, sz] = (node.scale as number[] | undefined) ?? [1, 1, 1]
  return [
    (1 - 2 * (y * y + z * z)) * sx,
    2 * (x * y + w * z) * sx,
    2 * (x * z - w * y) * sx,
    0,
    2 * (x * y - w * z) * sy,
    (1 - 2 * (x * x + z * z)) * sy,
    2 * (y * z + w * x) * sy,
    0,
    2 * (x * z + w * y) * sz,
    2 * (y * z - w * x) * sz,
    (1 - 2 * (x * x + y * y)) * sz,
    0,
    tx,
    ty,
    tz,
    1,
  ]
}

function worldMatrices(json: Record<string, any>): number[][] {
  const matrices: number[][] = []
  const visit = (nodeIndex: number, parent: number[]): void => {
    const matrix = multiplyMatrices(parent, nodeLocalMatrix(json.nodes[nodeIndex]))
    matrices[nodeIndex] = matrix
    for (const child of (json.nodes[nodeIndex].children as number[] | undefined) ?? []) {
      visit(child, matrix)
    }
  }
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
  for (const root of (json.scenes[json.scene].nodes as number[] | undefined) ?? []) {
    visit(root, identity)
  }
  return matrices
}

function nodePaths(json: Record<string, any>): string[] {
  const parent = new Map<number, number>()
  json.nodes.forEach((node: Record<string, any>, index: number) => {
    for (const child of (node.children as number[] | undefined) ?? []) {
      parent.set(child, index)
    }
  })
  return json.nodes.map((_node: Record<string, any>, index: number) => {
    const segments: string[] = []
    let current: number | undefined = index
    while (current !== undefined) {
      segments.unshift(json.nodes[current].name as string)
      current = parent.get(current)
    }
    return segments.join('/')
  })
}

function nodeIndexByName(json: Record<string, any>, name: string): number {
  const index = json.nodes.findIndex(
    (node: Record<string, any>) => node.name === name,
  )
  if (index < 0) throw new Error(`missing node "${name}"`)
  return index
}

interface ControlSnapshot {
  path: string
  pivotTranslation: number[]
  pivotRotation: number[]
  pivotScale: number[]
  contentsTranslation: number[]
  pivotWorld: number[]
  contentsWorld: number[]
}

function controlSnapshots(glb: GlbChunks): ControlSnapshot[] {
  const paths = nodePaths(glb.json)
  const worlds = worldMatrices(glb.json)
  return PIVOT_NAMES.map((pivotName, index) => {
    const pivotIndex = nodeIndexByName(glb.json, pivotName)
    const contentsIndex = nodeIndexByName(glb.json, CONTENTS_NAMES[index])
    const pivot = glb.json.nodes[pivotIndex]
    const contents = glb.json.nodes[contentsIndex]
    return {
      path: paths[pivotIndex],
      pivotTranslation: pivot.translation ?? [0, 0, 0],
      pivotRotation: pivot.rotation ?? [0, 0, 0, 1],
      pivotScale: pivot.scale ?? [1, 1, 1],
      contentsTranslation: contents.translation ?? [0, 0, 0],
      pivotWorld: worlds[pivotIndex],
      contentsWorld: worlds[contentsIndex],
    }
  })
}

function expectClose(actual: number[], expected: number[]): void {
  expect(actual).toHaveLength(expected.length)
  actual.forEach((value, index) => {
    expect(value).toBeCloseTo(expected[index], 5)
  })
}

function expectRotationClose(actual: number[], expected: number[]): void {
  const same = actual.every(
    (value, index) => Math.abs(value - expected[index]) < 1e-5,
  )
  const negated = actual.every(
    (value, index) => Math.abs(value + expected[index]) < 1e-5,
  )
  expect(same || negated).toBe(true)
}

function expectSnapshotsEqual(
  actual: ControlSnapshot[],
  expected: ControlSnapshot[],
): void {
  expect(actual.map((entry) => entry.path)).toEqual(
    expected.map((entry) => entry.path),
  )
  actual.forEach((entry, index) => {
    expectClose(entry.pivotTranslation, expected[index].pivotTranslation)
    expectRotationClose(entry.pivotRotation, expected[index].pivotRotation)
    expectClose(entry.pivotScale, expected[index].pivotScale)
    expectClose(entry.contentsTranslation, expected[index].contentsTranslation)
    expectClose(entry.pivotWorld, expected[index].pivotWorld)
    expectClose(entry.contentsWorld, expected[index].contentsWorld)
  })
}

async function expectValidGlb(buffer: ArrayBuffer): Promise<GlbChunks> {
  const validation = await validator.validateBytes(new Uint8Array(buffer), {
    maxIssues: 0,
  })
  expect(validation.issues.numErrors).toBe(0)
  return parseGlb(buffer)
}

async function captureError(
  promise: Promise<unknown>,
): Promise<SharedRigExportError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(SharedRigExportError)
    return error as SharedRigExportError
  }
  throw new Error('expected export to reject')
}

function angleOf(quaternion: THREE.Quaternion): number {
  return THREE.MathUtils.radToDeg(
    2 * Math.acos(Math.min(1, Math.abs(quaternion.w))),
  )
}

describe('shared rig export planning helpers', () => {
  it('derives stable container, pivot and contents names and paths', () => {
    const definition = masterDocument().sharedRig!
    expect(sharedRigContainerName(definition)).toBe('car_Rig')
    expect(sharedRigPivotName(definition.controls[1])).toBe(
      'front_left_wheel_Pivot',
    )
    expect(sharedRigContentsName(definition.controls[1])).toBe(
      'front_left_wheel_Contents',
    )
    expect(sharedRigControlPaths(definition).map((entry) => entry.path)).toEqual(
      EXPECTED_PATHS,
    )
    expect(sharedRigControlPath(definition, 'g-wheel')).toBe(EXPECTED_PATHS[1])
    expect(sharedRigControlPath(definition, 'g-hub')).toBe(EXPECTED_PATHS[2])
    expect(() => sharedRigControlPath(definition, 'g-nope')).toThrow(
      /Unknown shared rig control/,
    )
    // A copied declaration with remapped ids yields identical paths.
    expect(
      sharedRigControlPaths(remapDeclaration(definition, '-v2')).map(
        (entry) => entry.path,
      ),
    ).toEqual(EXPECTED_PATHS)
  })

  it('allocates clip runtime names over all nonempty clips before filtering', () => {
    const document = masterDocument()
    const names = allocateDocumentClipRuntimeNames(document)
    expect(names.get('clip-drive')).toBe('Drive')
    expect(names.get('clip-spin-wheel')).toBe('Spin')
    expect(names.get('clip-spin-door')).toBe('Spin 2')
    expect(names.get('clip-spin-part')).toBe('Spin 3')
    expect(names.has('clip-empty')).toBe(false)

    const filtered = createAnimatedClips(document, {
      clipIds: new Set(['clip-spin-door']),
    })
    expect(filtered.map((clip) => clip.name)).toEqual(['Spin 2'])
  })

  it('reports library eligibility with documented precedence', () => {
    const document = masterDocument()
    const byClipId = new Map(
      evaluateSharedRigClipEligibilities(document).map((entry) => [
        entry.clipId,
        entry,
      ]),
    )
    expect(byClipId.get('clip-drive')).toMatchObject({
      eligible: true,
      runtimeName: 'Drive',
    })
    expect(byClipId.get('clip-spin-door')).toMatchObject({
      eligible: true,
      runtimeName: 'Spin 2',
    })
    expect(byClipId.get('clip-spin-part')).toMatchObject({
      eligible: false,
      reason: 'unregistered-target',
      nodeId: 'part-wheel',
    })
    expect(byClipId.get('clip-empty')).toMatchObject({
      eligible: false,
      reason: 'empty-clip',
      runtimeName: null,
    })

    const unrigged = buildCar({ suffix: '' })
    const drive = unrigged.clips.find((clip) => clip.id === 'clip-drive')!
    const empty = unrigged.clips.find((clip) => clip.id === 'clip-empty')!
    expect(evaluateSharedRigClipEligibility(unrigged, drive)).toMatchObject({
      eligible: false,
      reason: 'shared-rig-required',
    })
    // Empty wins over shared-rig-required.
    expect(evaluateSharedRigClipEligibility(unrigged, empty)).toMatchObject({
      eligible: false,
      reason: 'empty-clip',
    })

    const changed: ProjectDocument = {
      ...document,
      groups: document.groups.map((group) =>
        group.id === 'g-wheel'
          ? { ...group, position: { ...group.position, x: group.position.x + 1 } }
          : group,
      ),
    }
    expect(evaluateSharedRigClipEligibility(changed, drive)).toMatchObject({
      eligible: false,
      reason: 'shared-rig-changed',
    })
    expect(
      changed.clips.find((clip) => clip.id === 'clip-empty'),
    ).toBeDefined()
    expect(
      evaluateSharedRigClipEligibility(
        changed,
        changed.clips.find((clip) => clip.id === 'clip-empty')!,
      ),
    ).toMatchObject({ reason: 'empty-clip' })
  })

  it('validates library selections strictly in document order', () => {
    const document = masterDocument()
    expect(
      validateAnimationLibraryClipSelection(document, [
        'clip-spin-door',
        'clip-drive',
      ]).map((clip) => clip.id),
    ).toEqual(['clip-drive', 'clip-spin-door'])

    expect(() =>
      validateAnimationLibraryClipSelection(document, []),
    ).toThrow(SharedRigExportError)
    try {
      validateAnimationLibraryClipSelection(document, undefined)
      throw new Error('unreachable')
    } catch (error) {
      expect(error).toBeInstanceOf(SharedRigExportError)
      expect((error as SharedRigExportError).code).toBe(
        'invalid-clip-selection',
      )
    }
    try {
      validateAnimationLibraryClipSelection(document, [
        'clip-drive',
        'clip-drive',
      ])
      throw new Error('unreachable')
    } catch (error) {
      expect((error as SharedRigExportError).code).toBe(
        'invalid-clip-selection',
      )
      expect((error as Error).message).toContain('clip-drive')
    }
    try {
      validateAnimationLibraryClipSelection(document, ['clip-nope'])
      throw new Error('unreachable')
    } catch (error) {
      expect((error as SharedRigExportError).code).toBe('unknown-clip')
      expect((error as Error).message).toContain('clip-nope')
    }
    try {
      validateAnimationLibraryClipSelection(document, ['clip-spin-part'])
      throw new Error('unreachable')
    } catch (error) {
      const typed = error as SharedRigExportError
      expect(typed.code).toBe('incompatible-clip')
      expect(typed.nodeId).toBe('part-wheel')
      expect(typed.message).toContain('Wheel Mesh')
      expect(typed.message).toContain('part-wheel')
    }
    try {
      validateAnimationLibraryClipSelection(buildCar({ suffix: '' }), [
        'clip-drive',
      ])
      throw new Error('unreachable')
    } catch (error) {
      expect((error as SharedRigExportError).code).toBe('shared-rig-required')
    }
  })
})

describe('shared rig GLB exports', () => {
  it('exports all three forms with identical control paths and rest transforms', async () => {
    const master = masterDocument()
    const variant = variantDocument()
    expect(evaluateSharedRigCompatibility(variant)?.status).toBe('compatible')

    const bundled = await expectValidGlb(await exportProjectGlb(master))
    const modelOnly = await expectValidGlb(await exportProjectGlbModelOnly(master))
    const library = await expectValidGlb(
      await exportProjectGlb(master, {
        mode: 'animation-library',
        clipIds: ['clip-spin-door', 'clip-drive'],
      }),
    )
    const variantBundled = await expectValidGlb(await exportProjectGlb(variant))
    const variantModelOnly = await expectValidGlb(
      await exportProjectGlb(variant, { mode: 'model-only' }),
    )
    const noClips = await expectValidGlb(
      await exportProjectGlb({ ...master, clips: [] }),
    )

    for (const glb of [bundled, modelOnly, library, variantBundled, variantModelOnly, noClips]) {
      expect(controlSnapshots(glb).map((entry) => entry.path)).toEqual(
        EXPECTED_PATHS,
      )
    }

    const reference = controlSnapshots(bundled)
    expectSnapshotsEqual(controlSnapshots(modelOnly), reference)
    expectSnapshotsEqual(controlSnapshots(library), reference)
    expectSnapshotsEqual(controlSnapshots(variantBundled), reference)
    expectSnapshotsEqual(controlSnapshots(variantModelOnly), reference)
    expectSnapshotsEqual(controlSnapshots(noClips), reference)

    // Recorded rest values are written for controls, including the signed
    // wheel scale and offset contents translations.
    const wheelPivot = bundled.json.nodes[
      nodeIndexByName(bundled.json, 'front_left_wheel_Pivot')
    ]
    expect(wheelPivot.scale).toEqual([-1, 1, 1])
    const hubContents = bundled.json.nodes[
      nodeIndexByName(bundled.json, 'wheel_hub_Contents')
    ]
    expect(hubContents.translation).toEqual([-0.1, 0, 0])
    const carContents = bundled.json.nodes[
      nodeIndexByName(bundled.json, 'car_Contents')
    ]
    expect(carContents.translation).toEqual([-0.5, 0, 0])

    // Unique node names everywhere, including the variant whose meshes try
    // to claim shared path names.
    for (const glb of [bundled, variantBundled, variantModelOnly]) {
      const names = glb.json.nodes.map((node: Record<string, any>) => node.name)
      expect(new Set(names).size).toBe(names.length)
    }
    const variantNames = variantBundled.json.nodes.map(
      (node: Record<string, any>) => node.name as string,
    )
    // Attachments that tried to claim shared names were suffixed instead,
    // while each reserved control name appears exactly once.
    expect(variantNames).toContain('car_Rig')
    expect(variantNames).toContain('car_Rig 2')
    expect(variantNames).toContain('car_Pivot 2')
    for (const reserved of ['car_Rig', ...PIVOT_NAMES, ...CONTENTS_NAMES]) {
      expect(variantNames.filter((name: string) => name === reserved)).toHaveLength(1)
    }

    // Container identity and root placement.
    const containerIndex = nodeIndexByName(bundled.json, 'car_Rig')
    const container = bundled.json.nodes[containerIndex]
    expect(container.translation).toBeUndefined()
    expect(container.rotation).toBeUndefined()
    expect(container.scale).toBeUndefined()
    expect(bundled.json.scenes[bundled.json.scene].nodes).toContain(
      containerIndex,
    )
  })

  it('keeps mesh appearance transforms for nested offset pivots and signed scale', async () => {
    for (const document of [masterDocument(), variantDocument()]) {
      const glb = parseGlb(await exportProjectGlb(document))
      const worlds = worldMatrices(glb.json)
      for (const part of document.parts) {
        const expected = createNodeWorldMatrix(part, document).elements
        const found = glb.json.nodes.some(
          (node: Record<string, any>, index: number) =>
            node.mesh !== undefined && matrixClose(worlds[index], expected),
        )
        expect(found, `mesh node for part "${part.name}"`).toBe(true)
      }
    }
  })

  it('omits geometry, materials and textures from the library', async () => {
    const master = masterDocument()
    const library = parseGlb(
      await exportProjectGlbAnimationLibrary(master, ['clip-drive']),
    )
    expect(library.json.meshes).toBeUndefined()
    expect(library.json.materials).toBeUndefined()
    expect(library.json.textures).toBeUndefined()
    expect(library.json.images).toBeUndefined()
    expect(
      library.json.nodes.some((node: Record<string, any>) => node.mesh !== undefined),
    ).toBe(false)
    expect(library.json.scenes[library.json.scene].nodes).toEqual([
      nodeIndexByName(library.json, 'car_Rig'),
    ])

    const model = parseGlb(await exportProjectGlb(master))
    expect(model.json.meshes.length).toBe(master.parts.length)
    expect(model.json.images).toHaveLength(1)
    expect(model.json.materials.length).toBeGreaterThan(0)
  })

  it('keeps clip runtime names consistent when filtering for the library', async () => {
    const master = masterDocument()
    const bundled = parseGlb(await exportProjectGlb(master))
    expect(
      bundled.json.animations.map((animation: Record<string, any>) => animation.name),
    ).toEqual(['Drive', 'Spin', 'Spin 2', 'Spin 3'])

    const doorOnly = parseGlb(
      await exportProjectGlbAnimationLibrary(master, ['clip-spin-door']),
    )
    expect(
      doorOnly.json.animations.map((animation: Record<string, any>) => animation.name),
    ).toEqual(['Spin 2'])

    const reversed = parseGlb(
      await exportProjectGlbAnimationLibrary(master, [
        'clip-spin-door',
        'clip-spin-wheel',
      ]),
    )
    expect(
      reversed.json.animations.map((animation: Record<string, any>) => animation.name),
    ).toEqual(['Spin', 'Spin 2'])
  })

  it('emits scale channels only for scale-authored tracks and preserves signed rest scale', async () => {
    const master = masterDocument()
    const glb = parseGlb(await exportProjectGlb(master))
    const drive = glb.json.animations.find(
      (animation: Record<string, any>) => animation.name === 'Drive',
    )
    const scaleChannels = drive.channels.filter(
      (channel: Record<string, any>) => channel.target.path === 'scale',
    )
    expect(scaleChannels).toHaveLength(1)
    expect(
      glb.json.nodes[scaleChannels[0].target.node].name,
    ).toBe('wheel_hub_Pivot')
    const sampler = drive.samplers[scaleChannels[0].sampler]
    expect(readAccessor(glb.json, glb.bin, sampler.input)).toEqual([0, 0.5, 1])
    expect(readAccessor(glb.json, glb.bin, sampler.output)).toEqual([
      1, 1, 1, 2, 1, 1, 1, 1, 1,
    ])

    const spin = glb.json.animations.find(
      (animation: Record<string, any>) => animation.name === 'Spin',
    )
    expect(
      spin.channels.some(
        (channel: Record<string, any>) => channel.target.path === 'scale',
      ),
    ).toBe(false)

    for (const buffer of [
      await exportProjectGlbModelOnly(master),
      await exportProjectGlbAnimationLibrary(master, ['clip-drive']),
    ]) {
      const parsed = parseGlb(buffer)
      const wheel = parsed.json.nodes[
        nodeIndexByName(parsed.json, 'front_left_wheel_Pivot')
      ]
      expect(wheel.scale).toEqual([-1, 1, 1])
    }
  })

  it('plays the same midpoint motion on the model, the library and a variant', async () => {
    const master = masterDocument()
    const variant = variantDocument()

    const load = async (buffer: ArrayBuffer) =>
      new GLTFLoader().parseAsync(buffer.slice(0), '')
    const bundledGltf = await load(await exportProjectGlb(master))
    const libraryGltf = await load(
      await exportProjectGlbAnimationLibrary(master, ['clip-drive', 'clip-spin-wheel']),
    )
    const variantGltf = await load(await exportProjectGlb(variant))

    interface SampledPose {
      position: THREE.Vector3
      quaternion: THREE.Quaternion
      scale: THREE.Vector3
      matrixWorld: THREE.Matrix4
    }
    const sampleAt = (
      gltf: Awaited<ReturnType<typeof load>>,
      clipName: string,
      time: number,
    ): Record<string, SampledPose> => {
      const clip = gltf.animations.find((entry) => entry.name === clipName)!
      expect(clip).toBeDefined()
      const mixer = new THREE.AnimationMixer(gltf.scene)
      const action = mixer.clipAction(clip)
      action.setLoop(THREE.LoopOnce, 1)
      action.clampWhenFinished = true
      action.play()
      mixer.setTime(time)
      gltf.scene.updateMatrixWorld(true)
      // Capture before uncacheRoot, which restores rest poses.
      const objects: Record<string, SampledPose> = {}
      for (const name of [...PIVOT_NAMES, ...CONTENTS_NAMES]) {
        const object = gltf.scene.getObjectByName(name)
        expect(object, name).toBeDefined()
        objects[name] = {
          position: object!.position.clone(),
          quaternion: object!.quaternion.clone(),
          scale: object!.scale.clone(),
          matrixWorld: object!.matrixWorld.clone(),
        }
      }
      mixer.stopAllAction()
      mixer.uncacheRoot(gltf.scene)
      return objects
    }

    for (const time of [0, 0.25, 0.5, 1]) {
      const modelPose = sampleAt(bundledGltf, 'Drive', time)
      const libraryPose = sampleAt(libraryGltf, 'Drive', time)
      for (const name of PIVOT_NAMES) {
        const a = modelPose[name]
        const b = libraryPose[name]
        expect(
          new THREE.Vector3().setFromMatrixPosition(a.matrixWorld).distanceTo(
            new THREE.Vector3().setFromMatrixPosition(b.matrixWorld),
          ),
        ).toBeLessThan(1e-5)
        // Compare full world matrices: pivots nested under the signed-scale
        // wheel carry a reflection, so extracting a quaternion from the
        // world matrix would be ambiguous for those nodes.
        a.matrixWorld.elements.forEach((value, index) => {
          expect(value).toBeCloseTo(b.matrixWorld.elements[index], 4)
        })
      }
    }

    // Midpoint values: authored keys at frame 12 (0.5 s).
    const midpoint = sampleAt(bundledGltf, 'Drive', 0.5)
    const wheel = midpoint['front_left_wheel_Pivot']
    expect(angleOf(wheel.quaternion)).toBeCloseTo(45, 4)
    expect(wheel.scale.x).toBeCloseTo(-1, 5)
    const hub = midpoint['wheel_hub_Pivot']
    expect(hub.scale.x).toBeCloseTo(2, 5)
    expect(hub.scale.y).toBeCloseTo(1, 5)
    const door = midpoint['driver_door_Pivot']
    expect(angleOf(door.quaternion)).toBeCloseTo(45, 4)
    expect(midpoint['car_Pivot'].position.y).toBeCloseTo(0.2, 5)

    // Door starts at its rest pose (first authored key is frame 12) and
    // slerps from there: at 0.25 s it sits halfway between 90 and 45 degrees.
    const quarter = sampleAt(bundledGltf, 'Drive', 0.25)
    expect(angleOf(quarter['driver_door_Pivot'].quaternion)).toBeCloseTo(
      67.5,
      3,
    )
    const start = sampleAt(bundledGltf, 'Drive', 0)
    expect(angleOf(start['driver_door_Pivot'].quaternion)).toBeCloseTo(
      90,
      4,
    )

    // Cross-file playback: remap the library clip's uuid tracks onto the
    // variant by node name (the path binding importers perform) and play.
    const libraryClip = libraryGltf.animations.find(
      (entry) => entry.name === 'Drive',
    )!
    // GLTFLoader names tracks by target node name, so the library clip's
    // track prefixes are exactly the names to resolve on the variant.
    const remappedTracks = libraryClip.tracks.map((track) => {
      const dot = track.name.lastIndexOf('.')
      const property = track.name.slice(dot + 1)
      const targetName = track.name.slice(0, dot)
      const target = variantGltf.scene.getObjectByName(targetName)!
      expect(target, targetName).toBeDefined()
      const clone = track.clone()
      clone.name = `${target.uuid}.${property}`
      return clone
    })
    const remapped = new THREE.AnimationClip(
      libraryClip.name,
      libraryClip.duration,
      remappedTracks,
    )
    const mixer = new THREE.AnimationMixer(variantGltf.scene)
    const action = mixer.clipAction(remapped)
    action.setLoop(THREE.LoopOnce, 1)
    action.clampWhenFinished = true
    action.play()
    mixer.setTime(0.5)
    variantGltf.scene.updateMatrixWorld(true)
    const variantWheel = variantGltf.scene.getObjectByName(
      'front_left_wheel_Pivot',
    )!
    expect(angleOf(variantWheel.quaternion)).toBeCloseTo(45, 4)
    expect(
      new THREE.Vector3()
        .setFromMatrixPosition(variantWheel.matrixWorld)
        .distanceTo(
          new THREE.Vector3().setFromMatrixPosition(wheel.matrixWorld),
        ),
    ).toBeLessThan(1e-5)
    mixer.stopAllAction()
    mixer.uncacheRoot(variantGltf.scene)
  })

  it('leaves unkeyed targets at rest while keyed ancestors move them', async () => {
    const master = masterDocument()
    const gltf = await new GLTFLoader().parseAsync(
      (await exportProjectGlb(master)).slice(0),
      '',
    )
    const clip = gltf.animations.find((entry) => entry.name === 'Spin')!
    const door = gltf.scene.getObjectByName('driver_door_Pivot')!
    const hubcap = gltf.scene.getObjectByName('Hubcap_body')!
    const cartRest = door.quaternion.clone()
    const hubcapRest = new THREE.Vector3().setFromMatrixPosition(
      hubcap.matrixWorld,
    )

    const mixer = new THREE.AnimationMixer(gltf.scene)
    const action = mixer.clipAction(clip)
    action.setLoop(THREE.LoopOnce, 1)
    action.clampWhenFinished = true
    action.play()
    mixer.setTime(1)
    gltf.scene.updateMatrixWorld(true)

    // Door is not a Spin target: local pose stays at rest.
    expect(door.quaternion.angleTo(cartRest)).toBeLessThan(1e-5)
    // Hubcap is unkeyed but nested under the spinning wheel: it follows.
    const hubcapMoved = new THREE.Vector3().setFromMatrixPosition(
      hubcap.matrixWorld,
    )
    expect(hubcapMoved.distanceTo(hubcapRest)).toBeGreaterThan(0.01)
    mixer.stopAllAction()
    mixer.uncacheRoot(gltf.scene)
  })

  it('blocks all modes with useful errors when the rig is incompatible', async () => {
    const master = masterDocument()

    const movedWheel: ProjectDocument = {
      ...master,
      groups: master.groups.map((group) =>
        group.id === 'g-wheel'
          ? { ...group, position: { ...group.position, x: 1.8 } }
          : group,
      ),
    }
    for (const attempt of [
      () => exportProjectGlb(movedWheel),
      () => exportProjectGlbModelOnly(movedWheel),
      () =>
        exportProjectGlbAnimationLibrary(movedWheel, ['clip-drive']),
    ]) {
      const error = await captureError(attempt())
      expect(error.code).toBe('shared-rig-changed')
      expect(error.message).toContain('front_left_wheel')
      expect(error.message).toContain('position')
      expect(error.diagnostics?.[0].bindingName).toBe('front_left_wheel')
    }
    expect(() => createExportScene(movedWheel)).toThrow(/front_left_wheel/)

    const missingWheel: ProjectDocument = {
      ...master,
      groups: master.groups.filter(
        (group) => group.id !== 'g-wheel' && group.id !== 'g-hub',
      ),
      parts: master.parts.filter(
        (part) =>
          part.parentGroupId !== 'g-wheel' && part.parentGroupId !== 'g-hub',
      ),
    }
    const missingError = await captureError(exportProjectGlb(missingWheel))
    expect(missingError.code).toBe('shared-rig-changed')
    expect(missingError.message).toContain('front_left_wheel')
    expect(missingError.message).toContain('missing')

    const reparentedDoor: ProjectDocument = {
      ...master,
      groups: master.groups.map((group) =>
        group.id === 'g-door' ? { ...group, parentGroupId: 'g-spare' } : group,
      ),
    }
    const reparentError = await captureError(
      exportProjectGlbModelOnly(reparentedDoor),
    )
    expect(reparentError.message).toContain('driver_door')
    expect(reparentError.message).toContain('reparented')
  })

  it('rejects invalid library selections and stray clipIds at export time', async () => {
    const master = masterDocument()
    const unrigged = buildCar({ suffix: '' })

    const noRig = await captureError(
      exportProjectGlbAnimationLibrary(unrigged, ['clip-drive']),
    )
    expect(noRig.code).toBe('shared-rig-required')

    const emptySelection = await captureError(
      exportProjectGlbAnimationLibrary(master, []),
    )
    expect(emptySelection.code).toBe('invalid-clip-selection')

    const unknown = await captureError(
      exportProjectGlbAnimationLibrary(master, ['clip-nope']),
    )
    expect(unknown.code).toBe('unknown-clip')
    expect(unknown.message).toContain('clip-nope')

    const partTarget = await captureError(
      exportProjectGlbAnimationLibrary(master, ['clip-spin-part']),
    )
    expect(partTarget.code).toBe('incompatible-clip')
    expect(partTarget.nodeId).toBe('part-wheel')

    const emptyClip = await captureError(
      exportProjectGlbAnimationLibrary(master, ['clip-empty']),
    )
    expect(emptyClip.code).toBe('incompatible-clip')
    expect(emptyClip.message).toContain('empty')

    const stray = await captureError(
      exportProjectGlb(master, {
        mode: 'model-only',
        clipIds: ['clip-drive'],
      }),
    )
    expect(stray.code).toBe('invalid-clip-selection')

    const badMode = await captureError(
      exportProjectGlb(master, {
        mode: 'library' as never,
      }),
    )
    expect(badMode.code).toBe('invalid-export-mode')
  })

  it('preserves the default exporter for projects without a declaration', async () => {
    const unrigged = buildCar({ suffix: '' })

    const animated = parseGlb(await exportProjectGlb(unrigged))
    const animatedNames = animated.json.nodes.map(
      (node: Record<string, any>) => node.name as string,
    )
    expect(animatedNames.some((name: string) => name.endsWith('_Rig'))).toBe(
      false,
    )
    expect(animatedNames.some((name: string) => name.endsWith('_Pivot'))).toBe(
      false,
    )
    expect(animatedNames).toContain('Car body')
    expect(animated.json.animations).toHaveLength(4)

    // Model-only without a rig is the existing static shape: display names,
    // matrix nodes, no animations even though clips exist.
    const modelOnly = parseGlb(await exportProjectGlbModelOnly(unrigged))
    expect(modelOnly.json.animations).toBeUndefined()
    expect(modelOnly.json.nodes.map((node: Record<string, any>) => node.name)).toContain(
      'Car',
    )
    expect(
      modelOnly.json.nodes.some(
        (node: Record<string, any>) => Array.isArray(node.matrix),
      ),
    ).toBe(true)

    // Static-only projects keep the static path too.
    const staticOnly = parseGlb(
      await exportProjectGlb({ ...unrigged, clips: [] }),
    )
    expect(staticOnly.json.animations).toBeUndefined()
    expect(
      staticOnly.json.nodes.some(
        (node: Record<string, any>) => Array.isArray(node.matrix),
      ),
    ).toBe(true)
  })
})

function matrixClose(actual: number[], expected: ArrayLike<number>): boolean {
  return actual.every(
    (value, index) => Math.abs(value - expected[index]) < 1e-5,
  )
}

describe('rigid animation-library property lane reporting (M03 repair B2)', () => {
  it('carries animationPropertyLimitations extras in rigid library bytes', async () => {
    const master = masterDocument()
    master.materials = [{ id: 'mat-lamp', name: 'Lamp', color: [255, 200, 100, 255] }]
    const drive = master.clips.find((c) => c.id === 'clip-drive')!
    drive.propertyTracks = [
      { targetKind: 'material', targetId: 'mat-lamp', property: 'emissive', keys: [{ frame: 0, value: [1, 0.5, 0.1] }] },
    ]
    const library = await exportProjectGlbAnimationLibrary(master, ['clip-drive'])
    const { json } = parseGlb(library)
    const lines = json.asset?.extras?.animationPropertyLimitations
    expect(Array.isArray(lines)).toBe(true)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('"clip-drive"')
    expect(lines[0]).toContain('material.emissive on "mat-lamp"')
    expect(lines[0]).toContain('not represented in glTF animation export')
  })

  it('lane-less rigid libraries carry no property extras', async () => {
    const library = await exportProjectGlbAnimationLibrary(masterDocument(), ['clip-drive'])
    const { json } = parseGlb(library)
    expect(json.asset?.extras?.animationPropertyLimitations).toBeUndefined()
  })
})
