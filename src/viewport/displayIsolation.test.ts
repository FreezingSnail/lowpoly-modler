import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { encode as encodePng } from 'fast-png'
import { unzipSync } from 'fflate'
import type { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js'
import {
  desiredViewportDisplay,
  effectiveViewportDisplay,
  reduceViewportDisplay,
  VIEWPORT_OVERLAYS,
  type EffectiveViewportDisplay,
  type MeshDisplayMode,
  type ViewportDisplayAction,
  type ViewportDisplayState,
} from '../ui/viewportDisplay'
import {
  XRAY_SURFACE_OPACITY,
  XrayMaterialOverride,
  createDefaultViewportDisplayState,
  renderViewportDisplayFrame,
} from './Viewport'
import {
  MODEL_DISPLAY_DEPTH_MATERIAL_NAME,
  MODEL_DISPLAY_ROOT_NAME,
  ModelDisplayController,
  renderModelDisplayFrame,
} from './modelDisplay'
import {
  EDGE_DIMMED_OPACITY_SCALE,
  MODEL_EDGE_DEPTH_ROOT_NAME,
  MODEL_EDGE_OVERLAY_NAME,
  MODEL_EDGE_THROUGH_ROOT_NAME,
} from './modelEdgeOverlay'
import {
  RIG_OVERLAY_DEPTH_ROOT_NAME,
  RIG_OVERLAY_HIT_ROOT_NAME,
  RIG_OVERLAY_LABEL_ROOT_NAME,
  RIG_OVERLAY_NAME,
  RIG_OVERLAY_THROUGH_ROOT_NAME,
  RigOverlay,
  type RigBoneStyle,
  type RigOverlaySyncOptions,
} from './rigOverlay'
import {
  DEFAULT_RIG_VIEWPORT_PREFERENCES,
  mergeRigViewportPreferences,
  resolveRigSelectedIds,
  resolveRigViewportGate,
  resolveRigViewportMasks,
} from './rigViewport'
import {
  buildRigDisplay,
  buildRigDisplayForClip,
  type RigDisplayModel,
} from './rigDisplayModel'
import { DocumentScene } from './sceneObjects'
import { resolveClipTracks, sampleClipPose } from '../editor/animationPose'
import {
  validateProjectDocument,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { ProjectLifecycle } from '../editor/projectLifecycle'
import type { PoseOverrideMap } from '../scene/sceneMath'
import { serializeProjectManifest } from '../storage/projectManifest'
import { encodeProjectArchive } from '../storage/projectArchive'
import { createExportScene, exportProjectGlb } from '../export/exportGlb'
import {
  captureAnimationGifFrames,
  exportAnimationGif,
  type GifCaptureSnapshot,
} from '../export/gifRenderer'
import { planGifExport } from '../export/gifPlan'
import {
  renderTurntableFrames,
  type TurntableCaptureSnapshot,
} from '../export/turntableRenderer'
import {
  DISPLAY_ISOLATION_FIXTURES,
  type DisplayIsolationFixture,
} from './displayIsolationFixtures'

// ---------------------------------------------------------------------------
// Test canvas / GLB exporter support (node environment)
// ---------------------------------------------------------------------------

class IsolationImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number

  constructor(
    data: Uint8ClampedArray | Uint8Array | number[],
    width: number,
    height: number,
  ) {
    this.data =
      data instanceof Uint8ClampedArray
        ? data
        : new Uint8ClampedArray(data as ArrayLike<number>)
    this.width = width
    this.height = height
  }
}

class IsolationCanvasContext {
  fillStyle = ''
  font = ''
  textBaseline = ''
  private image: IsolationImageData | null = null

  translate(): void {}
  scale(): void {}
  fillRect(): void {}
  fillText(): void {}

  putImageData(image: IsolationImageData): void {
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

class IsolationCanvas {
  width = 1
  height = 1
  private readonly context = new IsolationCanvasContext()

  getContext(kind: string): IsolationCanvasContext | null {
    return kind === '2d' ? this.context : null
  }

  toBlob(
    callback: (blob: Blob | null) => void,
    mimeType = 'image/png',
  ): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    callback(new Blob([copy], { type: mimeType }))
  }
}

class IsolationFileReader {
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
      if (tag !== 'canvas') {
        throw new Error(`unexpected test DOM element "${tag}"`)
      }
      return new IsolationCanvas()
    },
  })
  vi.stubGlobal('ImageData', IsolationImageData)
  vi.stubGlobal('FileReader', IsolationFileReader)
})

afterAll(() => {
  vi.unstubAllGlobals()
})

// ---------------------------------------------------------------------------
// Deterministic hashing and snapshots
// ---------------------------------------------------------------------------

function hashBytes(bytes: Uint8Array): string {
  let hash = 2166136261
  for (let index = 0; index < bytes.length; index += 1) {
    hash ^= bytes[index]!
    hash = Math.imul(hash, 16777619)
  }
  return `${(hash >>> 0).toString(16).padStart(8, '0')}:${bytes.length}`
}

function arrayViewBytes(view: ArrayBufferView): Uint8Array {
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
}

function hashText(text: string): number {
  let hash = 2166136261
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function expectBytesEqual(
  actual: Uint8Array,
  expected: Uint8Array,
  label: string,
): void {
  expect(actual.byteLength, `${label} length`).toBe(expected.byteLength)
  let mismatch = -1
  for (let index = 0; index < actual.byteLength; index += 1) {
    if (actual[index] !== expected[index]) {
      mismatch = index
      break
    }
  }
  expect(mismatch, `${label} first differing byte`).toBe(-1)
}

/**
 * Compare saved archive entries exactly (manifest JSON and PNG texture bytes).
 * The outer ZIP container's per-entry DOS timestamp is volatile metadata, so
 * the container header bytes are not compared.
 */
function expectArchiveContentEqual(
  actual: Uint8Array,
  expected: Uint8Array,
  label: string,
): void {
  const actualEntries = unzipSync(actual)
  const expectedEntries = unzipSync(expected)
  expect(Object.keys(actualEntries).sort()).toEqual(
    Object.keys(expectedEntries).sort(),
  )
  for (const name of Object.keys(expectedEntries)) {
    expectBytesEqual(
      actualEntries[name]!,
      expectedEntries[name]!,
      `${label} entry ${name}`,
    )
  }
}

function snapshotDocument(document: ProjectDocument): unknown {
  return {
    manifest: serializeProjectManifest(document),
    textures: document.textures.map((texture) => ({
      id: texture.id,
      width: texture.width,
      height: texture.height,
      pixels: Array.from(texture.pixels),
    })),
  }
}

function snapshotTexture(texture: THREE.Texture): unknown {
  const image = texture.image as
    | { data?: Uint8Array; width?: number; height?: number }
    | undefined
  return {
    name: texture.name,
    type: texture.type,
    colorSpace: texture.colorSpace,
    flipY: texture.flipY,
    magFilter: texture.magFilter,
    minFilter: texture.minFilter,
    generateMipmaps: texture.generateMipmaps,
    wrapS: texture.wrapS,
    wrapT: texture.wrapT,
    image:
      image?.data instanceof Uint8Array
        ? {
            width: image.width ?? null,
            height: image.height ?? null,
            hash: hashBytes(image.data),
          }
        : null,
  }
}

function snapshotUniformValue(value: unknown): unknown {
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'string' ||
    value === null
  ) {
    return value
  }
  if (value instanceof THREE.Texture) {
    return { texture: snapshotTexture(value) }
  }
  if (value instanceof THREE.Color) {
    return value.getHexString()
  }
  if (
    value instanceof THREE.Vector2 ||
    value instanceof THREE.Vector3 ||
    value instanceof THREE.Vector4
  ) {
    return value.toArray()
  }
  if (value instanceof THREE.Matrix3 || value instanceof THREE.Matrix4) {
    return Array.from(value.elements)
  }
  if (Array.isArray(value)) {
    return value.map((entry) => snapshotUniformValue(entry))
  }
  if (ArrayBuffer.isView(value)) {
    return {
      length: value.byteLength,
      hash: hashBytes(arrayViewBytes(value)),
    }
  }
  return null
}

function snapshotMaterial(material: THREE.Material): {
  readonly name: string
  readonly type: string
  readonly transparent: boolean
  readonly opacity: number
  readonly depthTest: boolean
  readonly depthWrite: boolean
  readonly alphaTest: number
  readonly side: THREE.Side
  readonly colorWrite: boolean
  readonly toneMapped: boolean
  readonly blending: THREE.Blending
  readonly vertexColors: boolean
  readonly wireframe: boolean
  readonly flatShading: boolean
  readonly color: string | null
  readonly map: unknown
  readonly uniforms: Record<string, unknown>
} {
  const shader = material as THREE.ShaderMaterial
  const uniforms: Record<string, unknown> = {}
  if (shader.uniforms !== undefined && shader.uniforms !== null) {
    for (const key of Object.keys(shader.uniforms).sort()) {
      uniforms[key] = snapshotUniformValue(shader.uniforms[key]?.value)
    }
  }
  const color = (material as { color?: unknown }).color
  const map = (material as { map?: unknown }).map
  return {
    name: material.name,
    type: material.type,
    transparent: material.transparent,
    opacity: material.opacity,
    depthTest: material.depthTest,
    depthWrite: material.depthWrite,
    alphaTest: material.alphaTest,
    side: material.side,
    colorWrite: material.colorWrite,
    toneMapped: material.toneMapped,
    blending: material.blending,
    vertexColors: (material as { vertexColors?: boolean }).vertexColors === true,
    wireframe: (material as { wireframe?: boolean }).wireframe === true,
    flatShading: (material as { flatShading?: boolean }).flatShading === true,
    color: color instanceof THREE.Color ? color.getHexString() : null,
    map: map instanceof THREE.Texture ? snapshotTexture(map) : null,
    uniforms,
  }
}

type MaterialSnapshot = ReturnType<typeof snapshotMaterial>
type MaterialStates = Record<string, MaterialSnapshot[]>

function bufferAttributeArray(
  attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
): ArrayLike<number> {
  const interleaved = attribute as THREE.InterleavedBufferAttribute
  if (interleaved.data !== undefined) {
    return interleaved.data.array
  }
  return (attribute as THREE.BufferAttribute).array
}

function snapshotGeometry(geometry: THREE.BufferGeometry): unknown {
  const attributes: Record<string, unknown> = {}
  for (const name of Object.keys(geometry.attributes).sort()) {
    const attribute = geometry.attributes[name] as
      | THREE.BufferAttribute
      | THREE.InterleavedBufferAttribute
    const array = bufferAttributeArray(attribute)
    const bytes = ArrayBuffer.isView(array)
      ? arrayViewBytes(array)
      : new Uint8Array(0)
    attributes[name] = {
      count: attribute.count,
      itemSize: attribute.itemSize,
      normalized:
        (attribute as { normalized?: boolean }).normalized === true,
      hash: hashBytes(bytes),
    }
  }
  const index = geometry.index
  return {
    attributes,
    index:
      index === null
        ? null
        : {
            count: index.count,
            hash: hashBytes(arrayViewBytes(index.array)),
          },
    groups: geometry.groups.map((group) => ({
      start: group.start,
      count: group.count,
      materialIndex: group.materialIndex ?? null,
    })),
    drawRange: {
      start: geometry.drawRange.start,
      count: geometry.drawRange.count,
    },
  }
}

function snapshotObject(object: THREE.Object3D): unknown {
  const mesh = object as THREE.Mesh & {
    material?: THREE.Material | THREE.Material[]
    geometry?: THREE.BufferGeometry
  }
  const materials =
    mesh.material === undefined
      ? null
      : Array.isArray(mesh.material)
        ? mesh.material.map(snapshotMaterial)
        : snapshotMaterial(mesh.material)
  return {
    name: object.name,
    type: object.type,
    visible: object.visible,
    renderOrder: object.renderOrder,
    matrix: Array.from(object.matrix.elements),
    matrixWorld: Array.from(object.matrixWorld.elements),
    geometry:
      mesh.geometry === undefined ? null : snapshotGeometry(mesh.geometry),
    materials,
    children: object.children.map(snapshotObject),
  }
}

function captureSceneMaterialStates(
  documentScene: DocumentScene,
): MaterialStates {
  const states: MaterialStates = {}
  documentScene.root.traverse((object) => {
    const partId = object.userData.partId
    if (typeof partId !== 'string') {
      return
    }
    const material = (object as THREE.Mesh).material as
      | THREE.Material
      | THREE.Material[]
      | undefined
    if (material === undefined) {
      return
    }
    const list = Array.isArray(material) ? material : [material]
    states[partId] = list.map(snapshotMaterial)
  })
  return states
}

function captureVisibility(documentScene: DocumentScene): Record<string, boolean> {
  const visibility: Record<string, boolean> = {
    root: documentScene.root.visible,
  }
  documentScene.root.traverse((object) => {
    const partId = object.userData.partId
    if (typeof partId === 'string') {
      visibility[partId] = object.visible
    }
  })
  return visibility
}

function collectObjectNames(root: THREE.Object3D): string[] {
  const names: string[] = []
  root.traverse((object) => {
    names.push(object.name)
  })
  return names
}

function findObject(root: THREE.Object3D, name: string): THREE.Object3D {
  let found: THREE.Object3D | undefined
  root.traverse((object) => {
    if (object.name === name && found === undefined) {
      found = object
    }
  })
  if (found === undefined) {
    throw new Error(`missing scene object "${name}"`)
  }
  return found
}

function findEdgeLine(
  root: THREE.Object3D,
  partId: string,
  layer: 'depth' | 'through' = 'depth',
): THREE.Object3D {
  return findObject(root, `model-edge:${partId}:${layer}`)
}

const FORBIDDEN_HELPER_NAMES: ReadonlySet<string> = new Set([
  MODEL_DISPLAY_ROOT_NAME,
  MODEL_DISPLAY_DEPTH_MATERIAL_NAME,
  MODEL_EDGE_OVERLAY_NAME,
  MODEL_EDGE_DEPTH_ROOT_NAME,
  MODEL_EDGE_THROUGH_ROOT_NAME,
  RIG_OVERLAY_NAME,
  RIG_OVERLAY_DEPTH_ROOT_NAME,
  RIG_OVERLAY_THROUGH_ROOT_NAME,
  RIG_OVERLAY_LABEL_ROOT_NAME,
  RIG_OVERLAY_HIT_ROOT_NAME,
  'EditorHelper',
])

const FORBIDDEN_HELPER_PREFIXES = [
  'model-edge:',
  'rig-joint:',
  'rig-bone:',
  'rig-label:',
  'rig-hit:',
  'rig-axes:',
] as const

function isForbiddenHelperName(name: string | null | undefined): boolean {
  if (typeof name !== 'string') {
    return false
  }
  if (FORBIDDEN_HELPER_NAMES.has(name)) {
    return true
  }
  return FORBIDDEN_HELPER_PREFIXES.some((prefix) => name.startsWith(prefix))
}

function assertNoHelperNodes(names: readonly (string | null | undefined)[]): void {
  for (const name of names) {
    expect(isForbiddenHelperName(name)).toBe(false)
  }
}

function assertNoDocumentHelperNodes(document: ProjectDocument): void {
  for (const node of [...document.groups, ...document.parts]) {
    expect(isForbiddenHelperName(node.id)).toBe(false)
    expect(isForbiddenHelperName(node.name)).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(node, 'visible')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(node, 'hidden')).toBe(false)
  }
}

function captureExportSceneSnapshot(document: ProjectDocument): unknown {
  const built = createExportScene(document)
  try {
    built.scene.updateMatrixWorld(true)
    assertNoHelperNodes(collectObjectNames(built.scene))
    return snapshotObject(built.scene)
  } finally {
    built.dispose()
  }
}

interface ParsedGlb {
  readonly json: Record<string, any>
  readonly bin: Uint8Array
}

function parseGlb(buffer: ArrayBuffer): ParsedGlb {
  const view = new DataView(buffer)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  expect(view.getUint32(4, true)).toBe(2)
  expect(view.getUint32(8, true)).toBe(buffer.byteLength)
  let offset = 12
  let json: Record<string, any> | null = null
  let bin: Uint8Array | null = null
  while (offset < buffer.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const start = offset + 8
    const bytes = new Uint8Array(buffer, start, length)
    if (type === 0x4e4f534a) {
      json = JSON.parse(
        new TextDecoder().decode(bytes).replace(/\0+$/u, ''),
      ) as Record<string, any>
    } else if (type === 0x004e4942) {
      bin = bytes
    }
    offset = start + length
  }
  if (json === null || bin === null) {
    throw new Error('GLB is missing its JSON or BIN chunk')
  }
  return { json, bin }
}

interface GlbSnapshot {
  readonly bytes: Uint8Array
  readonly json: Record<string, any>
  readonly bin: Uint8Array
}

async function captureGlb(document: ProjectDocument): Promise<GlbSnapshot> {
  const buffer = await exportProjectGlb(document)
  const parsed = parseGlb(buffer)
  const bytes = new Uint8Array(buffer)
  assertNoHelperNodes(
    (parsed.json.nodes ?? []).map(
      (node: Record<string, any>) => node.name as string | undefined,
    ),
  )
  assertNoHelperNodes(
    (parsed.json.materials ?? []).map(
      (material: Record<string, any>) => material.name as string | undefined,
    ),
  )
  expect(Array.isArray(parsed.json.nodes)).toBe(true)
  expect(parsed.json.nodes.length).toBeGreaterThan(0)
  expect(Array.isArray(parsed.json.materials)).toBe(true)
  expect(parsed.json.materials.length).toBeGreaterThan(0)
  expect((parsed.json.images ?? []).length).toBe(document.textures.length)
  return { bytes, json: parsed.json, bin: parsed.bin }
}

// ---------------------------------------------------------------------------
// Fake renderers for live display and export capture
// ---------------------------------------------------------------------------

interface ViewportRenderCall {
  readonly overrideMaterial: string | null
  readonly autoClear: boolean
  readonly depthWrite: boolean
  readonly depthTest: boolean
  readonly depthColorWrite: boolean
  readonly visibility: {
    readonly documentRoot: boolean
    readonly overlayRoot: boolean
    readonly rigRoot: boolean
    readonly helper: boolean
  }
  readonly materials: MaterialStates
}

function createViewportRenderHarness(targets: {
  readonly documentScene: DocumentScene
  readonly controller: ModelDisplayController
  readonly rigOverlay: RigOverlay
  readonly helper: THREE.Group
}): {
  readonly renderer: THREE.WebGLRenderer
  readonly raw: {
    autoClear: boolean
    clear: ReturnType<typeof vi.fn>
    render: (scene: THREE.Scene, camera: THREE.Camera) => void
  }
  readonly calls: ViewportRenderCall[]
} {
  const calls: ViewportRenderCall[] = []
  const raw = {
    autoClear: true,
    clear: vi.fn(),
    render: (scene: THREE.Scene, _camera: THREE.Camera) => {
      calls.push({
        overrideMaterial: scene.overrideMaterial?.name ?? null,
        autoClear: raw.autoClear,
        depthWrite: targets.controller.depthMaterial.depthWrite,
        depthTest: targets.controller.depthMaterial.depthTest,
        depthColorWrite: targets.controller.depthMaterial.colorWrite,
        visibility: {
          documentRoot: targets.documentScene.root.visible,
          overlayRoot: targets.controller.root.visible,
          rigRoot: targets.rigOverlay.root.visible,
          helper: targets.helper.visible,
        },
        materials: captureSceneMaterialStates(targets.documentScene),
      })
    },
  }
  return {
    renderer: raw as unknown as THREE.WebGLRenderer,
    raw,
    calls,
  }
}

class RecordingRenderer {
  readonly pixelRatios: number[] = []
  readonly sizes: Array<[number, number, boolean | undefined]> = []
  readonly clearColors: Array<[unknown, number | undefined]> = []
  readonly renders: Array<{
    readonly names: string[]
    readonly partIds: string[]
    readonly matrices: Record<string, number[]>
    readonly materials: MaterialStates
    readonly pivotRotation: number
    readonly projection: number[]
    readonly cameraPosition: number[]
  }> = []
  readonly names = new Set<string>()
  readonly partIdsByFrame: string[][] = []
  readonly localMatricesByFrame: Array<Record<string, number[]>> = []
  outputColorSpace = ''
  disposed = false
  disposeCalls = 0
  contextLost = false
  private clearColor = 0
  private clearAlpha = 1

  setPixelRatio(ratio: number): void {
    this.pixelRatios.push(ratio)
  }

  setSize(width: number, height: number, updateStyle?: boolean): void {
    this.sizes.push([width, height, updateStyle])
  }

  setClearColor(color: unknown, alpha?: number): void {
    this.clearColor = typeof color === 'number' ? color : 0
    this.clearAlpha = alpha ?? 1
    this.clearColors.push([color, alpha])
  }

  getClearColor(target: THREE.Color): THREE.Color {
    target.setHex(this.clearColor)
    return target
  }

  getClearAlpha(): number {
    return this.clearAlpha
  }

  setRenderTarget(): void {}
  clear(): void {}

  render(scene: THREE.Scene, camera: THREE.Camera): void {
    camera.updateMatrixWorld(true)
    const names: string[] = []
    const partIds: string[] = []
    const matrices: Record<string, number[]> = {}
    const materials: MaterialStates = {}
    scene.traverse((object) => {
      names.push(object.name)
      this.names.add(object.name)
      const partId = object.userData.partId
      if (typeof partId === 'string' && object instanceof THREE.Mesh) {
        partIds.push(partId)
        matrices[partId] = [...object.matrix.elements]
        const list = Array.isArray(object.material)
          ? object.material
          : [object.material]
        materials[partId] = list.map(snapshotMaterial)
      }
    })
    const pivot =
      scene.getObjectByName('TurntablePivot') ??
      scene.getObjectByName('GifCapturePivot')
    this.renders.push({
      names,
      partIds: [...partIds].sort(),
      matrices,
      materials,
      pivotRotation: pivot?.rotation.y ?? Number.NaN,
      projection: [...camera.projectionMatrix.elements],
      cameraPosition: camera.position.toArray(),
    })
    this.partIdsByFrame.push([...partIds].sort())
    this.localMatricesByFrame.push(matrices)
  }

  readRenderTargetPixels(
    _target: unknown,
    _x: number,
    _y: number,
    width: number,
    height: number,
    buffer: Uint8Array,
  ): void {
    const last = this.renders[this.renders.length - 1]
    let state = hashText(
      JSON.stringify({
        names: last?.names,
        partIds: last?.partIds,
        matrices: last?.matrices,
        materials: last?.materials,
        pivot: last?.pivotRotation,
        projection: last?.projection,
      }),
    )
    const rowBytes = width * 4
    for (let row = 0; row < height; row += 1) {
      for (let column = 0; column < width; column += 1) {
        state = Math.imul(
          state ^ (row * 73856093 + column * 19349663),
          16777619,
        ) >>> 0
        const offset = row * rowBytes + column * 4
        buffer[offset] = state & 0xff
        buffer[offset + 1] = (state >>> 8) & 0xff
        buffer[offset + 2] = (state >>> 16) & 0xff
        buffer[offset + 3] = 255
      }
    }
  }

  dispose(): void {
    this.disposed = true
    this.disposeCalls += 1
  }

  forceContextLoss(): void {
    this.contextLost = true
  }
}

function snapshotRenderInputs(renderer: RecordingRenderer): unknown {
  return {
    pixelRatios: renderer.pixelRatios,
    sizes: renderer.sizes,
    clearColors: renderer.clearColors,
    renders: renderer.renders,
    names: [...renderer.names].sort(),
    partIdsByFrame: renderer.partIdsByFrame,
    localMatricesByFrame: renderer.localMatricesByFrame,
    disposed: renderer.disposed,
    disposeCalls: renderer.disposeCalls,
    contextLost: renderer.contextLost,
  }
}

function makeGifSnapshot(
  fixture: DisplayIsolationFixture,
  document: ProjectDocument,
): GifCaptureSnapshot | null {
  if (fixture.clipId === null) {
    return null
  }
  const clip = document.clips.find((candidate) => candidate.id === fixture.clipId)
  if (clip === undefined) {
    throw new Error(`fixture clip "${fixture.clipId}" is missing`)
  }
  const hiddenPartIds = new Set<string>()
  return {
    document,
    clip,
    hiddenPartIds,
    headingDegrees: 30,
    tiltDegrees: -20,
    ditheredLighting: true,
    plan: planGifExport(
      document,
      clip.id,
      { width: 32, height: 32, frameStep: 12 },
      hiddenPartIds,
    ),
  }
}

interface GifBaseline {
  readonly frames: unknown
  readonly inputs: unknown
  readonly bytes: Uint8Array
  readonly exportInputs: unknown
}

function serializeGifResult(
  result: Awaited<ReturnType<typeof captureAnimationGifFrames>>,
): unknown {
  return {
    frames: result.frames.map((frame) => ({
      frame: frame.frame,
      width: frame.width,
      height: frame.height,
      rgba: Array.from(frame.rgba),
    })),
    framing: JSON.parse(JSON.stringify(result.framing)) as unknown,
    shot: result.shot === null ? null : 'explicit',
  }
}

async function captureGifBaseline(
  fixture: DisplayIsolationFixture,
  document: ProjectDocument,
): Promise<GifBaseline | null> {
  const snapshot = makeGifSnapshot(fixture, document)
  if (snapshot === null) {
    return null
  }
  const captureRenderer = new RecordingRenderer()
  const result = await captureAnimationGifFrames(snapshot, {
    rendererFactory: () =>
      captureRenderer as unknown as THREE.WebGLRenderer,
  })
  const exportRenderer = new RecordingRenderer()
  const bytes = await exportAnimationGif(snapshot, {
    rendererFactory: () => exportRenderer as unknown as THREE.WebGLRenderer,
    encoder: 'main',
  })
  return {
    frames: serializeGifResult(result),
    inputs: snapshotRenderInputs(captureRenderer),
    bytes,
    exportInputs: snapshotRenderInputs(exportRenderer),
  }
}

function turntablePoseOverrides(
  fixture: DisplayIsolationFixture,
  document: ProjectDocument,
): PoseOverrideMap {
  if (fixture.clipId !== null) {
    const clip = document.clips.find(
      (candidate) => candidate.id === fixture.clipId,
    )
    if (clip === undefined) {
      throw new Error(`fixture clip "${fixture.clipId}" is missing`)
    }
    return sampleClipPose(resolveClipTracks(document, clip), 12)
  }
  return new Map([
    [
      fixture.animatedPartId,
      {
        position: { x: -0.3, y: 0.75, z: 0.1 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
      },
    ],
  ])
}

interface TurntableBaseline {
  readonly result: unknown
  readonly inputs: unknown
}

function serializeTurntableResult(
  result: Awaited<ReturnType<typeof renderTurntableFrames>>,
): unknown {
  return {
    frames: result.frames.map((frame) => ({
      frameIndex: frame.frameIndex,
      angleDegrees: frame.angleDegrees,
      relativeAngleDegrees: frame.relativeAngleDegrees,
      width: frame.width,
      height: frame.height,
      rgba: Array.from(frame.rgba),
    })),
    rasterProjection: result.rasterProjection,
    viewMatrix: [...result.viewMatrix],
    projectionMatrix: [...result.projectionMatrix],
    antialias: result.antialias,
    outline: result.outline,
    glow: result.glow,
    framing: JSON.parse(JSON.stringify(result.framing)) as unknown,
    settings: JSON.parse(JSON.stringify(result.settings)) as unknown,
    anglesDegrees: [...result.anglesDegrees],
  }
}

async function captureTurntableBaseline(
  fixture: DisplayIsolationFixture,
  document: ProjectDocument,
): Promise<TurntableBaseline> {
  const snapshot: TurntableCaptureSnapshot = {
    document,
    poseOverrides: turntablePoseOverrides(fixture, document),
    hiddenPartIds: new Set<string>(),
    headingDegrees: 30,
    tiltDegrees: -20,
    ditheredLighting: true,
    settings: {
      shotCount: 2,
      cellWidth: 16,
      cellHeight: 16,
      columns: 2,
      gap: 0,
      startAngleDegrees: 0,
    },
  }
  const renderer = new RecordingRenderer()
  const result = await renderTurntableFrames(snapshot, {
    rendererFactory: () => renderer as unknown as THREE.WebGLRenderer,
  })
  return {
    result: serializeTurntableResult(result),
    inputs: snapshotRenderInputs(renderer),
  }
}

// ---------------------------------------------------------------------------
// Live viewport harness and display/rig exercise
// ---------------------------------------------------------------------------

interface LiveHarness {
  readonly documentScene: DocumentScene
  readonly scene: THREE.Scene
  readonly helper: THREE.Group
  readonly controller: ModelDisplayController
  readonly rigOverlay: RigOverlay
  readonly camera: THREE.PerspectiveCamera
  readonly renderHarness: ReturnType<typeof createViewportRenderHarness>
  dispose(): void
}

function createLiveHarness(document: ProjectDocument): LiveHarness {
  const documentScene = new DocumentScene()
  documentScene.sync(document)
  const scene = new THREE.Scene()
  documentScene.root.name = 'DocumentRoot'
  const helper = new THREE.Group()
  helper.name = 'EditorHelper'
  const controller = new ModelDisplayController({
    width: 640,
    height: 480,
    pixelRatio: 2,
  })
  const rigOverlay = new RigOverlay({
    width: 640,
    height: 480,
    pixelRatio: 2,
  })
  scene.add(documentScene.root, helper, controller.root, rigOverlay.root)
  const camera = new THREE.PerspectiveCamera(45, 640 / 480, 0.1, 100)
  camera.position.set(0, 1.5, 5)
  camera.lookAt(0, 0.8, 0)
  camera.updateMatrixWorld(true)
  const renderHarness = createViewportRenderHarness({
    documentScene,
    controller,
    rigOverlay,
    helper,
  })
  return {
    documentScene,
    scene,
    helper,
    controller,
    rigOverlay,
    camera,
    renderHarness,
    dispose(): void {
      controller.dispose()
      rigOverlay.dispose()
      documentScene.dispose()
    },
  }
}

function displayStateWith(
  actions: readonly ViewportDisplayAction[],
): ViewportDisplayState {
  let state = createDefaultViewportDisplayState()
  for (const action of actions) {
    state = reduceViewportDisplay(state, action)
  }
  return state
}

function rigSyncOptions(
  rigModel: RigDisplayModel,
  document: ProjectDocument,
  selectedPartIds: readonly string[],
  overrides: Partial<RigOverlaySyncOptions> = {},
): RigOverlaySyncOptions {
  const masks = resolveRigViewportMasks({ document, model: rigModel })
  return {
    style: 'octahedral',
    xray: false,
    showJoints: true,
    showAxes: false,
    showLabels: false,
    hiddenJointIds: masks.hiddenJointIds,
    hiddenSegmentIds: masks.hiddenSegmentIds,
    visibleJointIds: masks.visibleJointIds,
    lockedJointIds: masks.lockedJointIds,
    lockedSegmentIds: masks.lockedSegmentIds,
    selectedIds: resolveRigSelectedIds(rigModel, selectedPartIds),
    hoveredId: null,
    ikJointIds: [],
    ...overrides,
  }
}

function renderViewportFrame(
  harness: LiveHarness,
  display: EffectiveViewportDisplay,
  xrayOverride?: XrayMaterialOverride,
): {
  readonly result: ReturnType<typeof renderViewportDisplayFrame>
  readonly calls: ViewportRenderCall[]
} {
  harness.renderHarness.calls.length = 0
  const result = renderViewportDisplayFrame({
    renderer: harness.renderHarness.renderer,
    scene: harness.scene,
    camera: harness.camera,
    modelRoot: harness.documentScene.root,
    overlayRoot: harness.controller.root,
    display,
    depthMaterial: harness.controller.depthMaterial,
    ...(xrayOverride === undefined ? {} : { xrayOverride }),
  })
  return { result, calls: [...harness.renderHarness.calls] }
}

function exerciseDisplayAndRigControls(
  fixture: DisplayIsolationFixture,
  document: ProjectDocument,
  harness: LiveHarness,
  baselineMaterials: MaterialStates,
): void {
  const { documentScene, scene, helper, controller, rigOverlay, camera } =
    harness
  const rigModel = buildRigDisplay(document)
  const selectedPartId = document.parts[0]!.id
  const otherPartId = document.parts[1]!.id
  const hiddenPartIds = new Set<string>()
  const lockedPartIds = new Set<string>()
  let state = createDefaultViewportDisplayState()
  const persistentXray = new XrayMaterialOverride()
  let sawGhosted = false
  let sawWirePrepass = false
  const renderViewport = (
    display: EffectiveViewportDisplay,
    xrayOverride?: XrayMaterialOverride,
  ) => renderViewportFrame(harness, display, xrayOverride)

  const modes: readonly MeshDisplayMode[] = [
    'solid',
    'solid-wireframe',
    'wireframe',
  ]
  for (const mode of modes) {
    for (const xrayEnabled of [false, true]) {
      state = reduceViewportDisplay(state, { type: 'set-mesh-mode', mode })
      state = reduceViewportDisplay(state, {
        type: 'set-xray',
        enabled: xrayEnabled,
      })
      state = reduceViewportDisplay(state, { type: 'set-bones', enabled: true })
      state = reduceViewportDisplay(state, {
        type: 'set-overlay',
        overlay: 'rig',
        enabled: true,
      })
      const display = effectiveViewportDisplay(state)
      controller.sync(document, {
        meshMode: display.meshMode,
        edgeStyle: display.edge,
        hiddenPartIds,
        selectedPartIds: [selectedPartId],
        width: 640,
        height: 480,
        pixelRatio: 2,
        modelEdgeMode: mode === 'wireframe' ? 'triangles' : 'boundary',
      })
      expect(controller.mode).toBe(display.meshMode)
      const masks = resolveRigViewportMasks({
        document,
        model: rigModel,
        hiddenPartIds,
        lockedPartIds,
      })
      const gate = resolveRigViewportGate({ mode: 'animate', display })
      expect(gate).toEqual({ visible: true, pickable: true, reason: null })
      rigOverlay.root.visible = gate.visible
      rigOverlay.sync(
        rigModel,
        rigSyncOptions(rigModel, document, [selectedPartId], {
          xray: xrayEnabled,
          hiddenJointIds: masks.hiddenJointIds,
          hiddenSegmentIds: masks.hiddenSegmentIds,
          visibleJointIds: masks.visibleJointIds,
          lockedJointIds: masks.lockedJointIds,
          lockedSegmentIds: masks.lockedSegmentIds,
        }),
      )

      const { result, calls } = renderViewport(display, persistentXray)
      const expectedPasses = display.meshMode === 'wireframe' ? 2 : 1
      expect(result.passes).toBe(expectedPasses)
      expect(calls).toHaveLength(expectedPasses)
      expect(harness.renderHarness.raw.autoClear).toBe(true)
      expect(scene.overrideMaterial).toBeNull()
      expect(documentScene.root.visible).toBe(true)
      expect(helper.visible).toBe(true)
      expect(rigOverlay.root.visible).toBe(true)
      expect(controller.root.visible).toBe(result.plan.showEdges)

      if (display.meshMode === 'wireframe') {
        sawWirePrepass = true
        expect(calls[0]).toMatchObject({
          overrideMaterial: MODEL_DISPLAY_DEPTH_MATERIAL_NAME,
          visibility: {
            documentRoot: true,
            overlayRoot: false,
            rigRoot: false,
            helper: false,
          },
        })
        expect(calls[1]).toMatchObject({
          overrideMaterial: null,
          visibility: {
            documentRoot: false,
            overlayRoot: true,
            rigRoot: true,
            helper: true,
          },
        })
        if (xrayEnabled) {
          expect(calls.every((call) => call.depthWrite === false)).toBe(true)
          expect(controller.depthMaterial.depthWrite).toBe(true)
        }
      } else {
        expect(calls[0]).toMatchObject({
          overrideMaterial: null,
          visibility: {
            documentRoot: true,
            overlayRoot: result.plan.showEdges,
            rigRoot: true,
            helper: true,
          },
        })
      }

      if (display.xray && display.meshMode !== 'wireframe') {
        sawGhosted = true
        expect(persistentXray.active).toBe(true)
        expect(persistentXray.materialCount).toBeGreaterThan(0)
        const original = baselineMaterials[selectedPartId]![0]!
        const rendered = calls[0]!.materials[selectedPartId]![0]!
        expect(rendered.opacity).toBeCloseTo(
          original.opacity * XRAY_SURFACE_OPACITY,
          6,
        )
        expect(rendered.transparent).toBe(true)
        expect(rendered.depthWrite).toBe(false)
        expect(captureSceneMaterialStates(documentScene)).not.toEqual(
          baselineMaterials,
        )
      } else {
        expect(persistentXray.active).toBe(false)
        expect(captureSceneMaterialStates(documentScene)).toEqual(
          baselineMaterials,
        )
      }

      // Disable X-Ray through the effective display; persistent override must
      // restore every material verbatim.
      state = reduceViewportDisplay(state, {
        type: 'set-xray',
        enabled: false,
      })
      renderViewport(effectiveViewportDisplay(state), persistentXray)
      expect(persistentXray.active).toBe(false)
      expect(captureSceneMaterialStates(documentScene)).toEqual(
        baselineMaterials,
      )
    }
  }
  expect(sawGhosted).toBe(true)
  expect(sawWirePrepass).toBe(true)

  // Direct editor frame path also leaves pass state and visibility restored.
  controller.sync(document, {
    meshMode: 'solid-wireframe',
    edgeStyle: effectiveViewportDisplay(state).edge,
    hiddenPartIds,
    selectedPartIds: [selectedPartId],
    width: 640,
    height: 480,
    pixelRatio: 2,
  })
  harness.renderHarness.calls.length = 0
  const direct = renderModelDisplayFrame({
    renderer: harness.renderHarness.renderer,
    scene,
    camera,
    modelRoot: documentScene.root,
    overlayRoot: controller.root,
    meshMode: 'solid-wireframe',
    depthMaterial: controller.depthMaterial,
  })
  expect(direct.passes).toBe(1)
  expect(harness.renderHarness.calls).toHaveLength(1)
  expect(harness.renderHarness.calls[0]).toMatchObject({
    overrideMaterial: null,
    visibility: {
      documentRoot: true,
      overlayRoot: true,
      rigRoot: true,
      helper: true,
    },
  })
  expect(scene.overrideMaterial).toBeNull()
  expect(harness.renderHarness.raw.autoClear).toBe(true)

  // Edge style/scope and topology changes are display-only.
  state = displayStateWith([
    { type: 'set-mesh-mode', mode: 'solid-wireframe' },
    { type: 'set-xray', enabled: false },
    {
      type: 'set-edge-style',
      patch: {
        color: '#00aaff',
        opacity: 0.5,
        width: 3,
        scope: 'selection',
        occluded: 'dimmed',
      },
    },
  ])
  let display = effectiveViewportDisplay(state)
  controller.sync(document, {
    meshMode: display.meshMode,
    edgeStyle: display.edge,
    hiddenPartIds,
    selectedPartIds: [selectedPartId],
    width: 640,
    height: 480,
    pixelRatio: 2,
    modelEdgeMode: 'boundary',
  })
  const selectedLine = findEdgeLine(controller.root, selectedPartId, 'depth')
  const otherLine = findEdgeLine(controller.root, otherPartId, 'depth')
  const selectedThrough = findEdgeLine(
    controller.root,
    selectedPartId,
    'through',
  )
  expect(selectedLine.visible).toBe(true)
  expect(otherLine.visible).toBe(false)
  const selectedMaterial = (selectedLine as THREE.Mesh)
    .material as unknown as LineMaterial
  expect(selectedMaterial.color.getHexString()).toBe('00aaff')
  expect(selectedMaterial.opacity).toBeCloseTo(0.5, 6)
  expect(selectedMaterial.linewidth).toBe(6)
  expect(selectedMaterial.resolution.x).toBe(1280)
  expect(selectedMaterial.resolution.y).toBe(960)
  expect(selectedMaterial.depthTest).toBe(true)
  const throughMaterial = (selectedThrough as THREE.Mesh)
    .material as unknown as LineMaterial
  expect(throughMaterial.opacity).toBeCloseTo(
    0.5 * EDGE_DIMMED_OPACITY_SCALE,
    6,
  )
  expect(throughMaterial.depthTest).toBe(false)

  state = reduceViewportDisplay(state, {
    type: 'set-edge-style',
    patch: { scope: 'all', occluded: 'visible' },
  })
  display = effectiveViewportDisplay(state)
  controller.sync(document, {
    meshMode: display.meshMode,
    edgeStyle: display.edge,
    hiddenPartIds,
    selectedPartIds: [selectedPartId],
    width: 640,
    height: 480,
    pixelRatio: 2,
    modelEdgeMode: 'triangles',
  })
  expect(findEdgeLine(controller.root, otherPartId, 'depth').visible).toBe(
    false,
  )
  expect(findEdgeLine(controller.root, otherPartId, 'through').visible).toBe(
    true,
  )
  expect(
    ((findEdgeLine(controller.root, selectedPartId) as THREE.Mesh)
      .material as unknown as LineMaterial).opacity,
  ).toBeCloseTo(0.5, 6)

  // Clean View round trips mask effective overlays without losing desired
  // choices, and wireframe/edge style stay effective.
  state = displayStateWith([
    { type: 'set-mesh-mode', mode: 'wireframe' },
    { type: 'set-xray', enabled: true },
    { type: 'set-bones', enabled: true },
    { type: 'set-editor-overrides', enabled: true },
    {
      type: 'set-edge-style',
      patch: {
        color: '#ff5500',
        opacity: 0.5,
        width: 2,
        scope: 'selection',
        occluded: 'dimmed',
      },
    },
    ...VIEWPORT_OVERLAYS.map((overlay) => ({
      type: 'set-overlay' as const,
      overlay,
      enabled: true,
    })),
  ])
  const desiredBefore = desiredViewportDisplay(state)
  const effectiveBefore = effectiveViewportDisplay(state)
  for (let round = 0; round < 2; round += 1) {
    state = reduceViewportDisplay(state, { type: 'toggle-clean-view' })
    const clean = effectiveViewportDisplay(state)
    expect(clean.cleanView).toBe(true)
    expect(clean.meshMode).toBe('wireframe')
    expect(clean.edge).toEqual(desiredBefore.edge)
    expect(clean.xray).toBe(false)
    expect(clean.grid).toBe(false)
    expect(clean.bones).toBe(false)
    expect(clean.editorOverrides).toBe(false)
    for (const overlay of VIEWPORT_OVERLAYS) {
      expect(clean.overlays[overlay]).toBe(false)
    }
    expect(desiredViewportDisplay(state)).toEqual(desiredBefore)
    controller.sync(document, {
      meshMode: clean.meshMode,
      edgeStyle: clean.edge,
      hiddenPartIds,
      selectedPartIds: [selectedPartId],
      width: 640,
      height: 480,
      pixelRatio: 2,
    })
    expect(controller.root.visible).toBe(true)
    expect(findEdgeLine(controller.root, selectedPartId).visible).toBe(true)
    expect(findEdgeLine(controller.root, otherPartId).visible).toBe(false)
    const gate = resolveRigViewportGate({ mode: 'animate', display: clean })
    expect(gate).toEqual({
      visible: false,
      pickable: false,
      reason: 'clean-view',
    })
    rigOverlay.root.visible = gate.visible
    rigOverlay.sync(
      rigModel,
      rigSyncOptions(rigModel, document, [selectedPartId], {
        xray: clean.bones,
      }),
    )
    renderViewport(clean)
    expect(captureSceneMaterialStates(documentScene)).toEqual(
      baselineMaterials,
    )
    expect(documentScene.root.visible).toBe(true)
    expect(helper.visible).toBe(true)
    expect(rigOverlay.root.visible).toBe(false)

    state = reduceViewportDisplay(state, { type: 'toggle-clean-view' })
    const restored = effectiveViewportDisplay(state)
    expect(restored).toEqual({ ...desiredBefore, cleanView: false })
    expect(restored).toEqual(effectiveBefore)
    rigOverlay.root.visible = true
  }

  // Bone overlay styles and independent bone X-Ray never enter project data.
  const styles: readonly RigBoneStyle[] = ['stick', 'octahedral', 'wire']
  for (const style of styles) {
    for (const boneXray of [false, true]) {
      const prefs = mergeRigViewportPreferences(
        DEFAULT_RIG_VIEWPORT_PREFERENCES,
        {
          style,
          boneXray,
          showJoints: true,
          showAxes: true,
          showLabels: style === 'octahedral' && !boneXray,
        },
      )
      const masks = resolveRigViewportMasks({
        document,
        model: rigModel,
        hiddenPartIds,
        lockedPartIds,
      })
      rigOverlay.sync(
        rigModel,
        rigSyncOptions(rigModel, document, [selectedPartId], {
          style: prefs.style,
          xray: prefs.boneXray,
          showJoints: prefs.showJoints,
          showAxes: prefs.showAxes,
          showLabels: prefs.showLabels,
          hiddenJointIds: masks.hiddenJointIds,
          hiddenSegmentIds: masks.hiddenSegmentIds,
          visibleJointIds: masks.visibleJointIds,
          lockedJointIds: masks.lockedJointIds,
          lockedSegmentIds: masks.lockedSegmentIds,
        }),
      )
      expect(rigOverlay.style).toBe(style)
      expect(rigOverlay.xray).toBe(boneXray)
      if (fixture.rigged) {
        expect(rigOverlay.jointCount).toBe(rigModel.joints.length)
        expect(rigOverlay.boneCount).toBe(rigModel.segments.length)
        expect(rigOverlay.hitTargetCount).toBeGreaterThan(0)
      } else {
        expect(rigOverlay.jointCount).toBe(0)
        expect(rigOverlay.boneCount).toBe(0)
        expect(rigOverlay.hitTargetCount).toBe(0)
      }
    }
  }

  // Reversible branch isolation restores every overlay entry.
  const branchJointId = rigModel.branchJointIds[0]
  if (branchJointId !== undefined) {
    const isolated = resolveRigViewportMasks({
      document,
      model: rigModel,
      isolatedJointId: branchJointId,
    })
    rigOverlay.sync(
      rigModel,
      rigSyncOptions(rigModel, document, [selectedPartId], {
        hiddenJointIds: isolated.hiddenJointIds,
        hiddenSegmentIds: isolated.hiddenSegmentIds,
        visibleJointIds: isolated.visibleJointIds,
        lockedJointIds: isolated.lockedJointIds,
        lockedSegmentIds: isolated.lockedSegmentIds,
      }),
    )
    expect(rigOverlay.jointCount).toBeGreaterThan(0)
    expect(rigOverlay.jointCount).toBeLessThan(rigModel.joints.length)
    rigOverlay.sync(rigModel, rigSyncOptions(rigModel, document, [selectedPartId]))
    expect(rigOverlay.jointCount).toBe(rigModel.joints.length)
    expect(rigOverlay.boneCount).toBe(rigModel.segments.length)
  }

  // Pose overrides / playback are visibly applied to display and rig paths,
  // then restored without touching document or export data.
  const animatedPartId = fixture.animatedPartId
  controller.sync(document, {
    meshMode: 'solid-wireframe',
    edgeStyle: effectiveViewportDisplay(state).edge,
    hiddenPartIds,
    selectedPartIds: [selectedPartId],
    width: 640,
    height: 480,
    pixelRatio: 2,
  })
  const restLineMatrix = Array.from(
    findEdgeLine(controller.root, animatedPartId).matrix.elements,
  )
  const restPartMatrix = Array.from(
    documentScene.getPartObject(animatedPartId)!.object.matrix.elements,
  )
  let poseOverrides: PoseOverrideMap
  let posedRigModel: RigDisplayModel
  if (fixture.clipId !== null) {
    const clip = document.clips.find(
      (candidate) => candidate.id === fixture.clipId,
    )
    if (clip === undefined) {
      throw new Error(`fixture clip "${fixture.clipId}" is missing`)
    }
    poseOverrides = sampleClipPose(resolveClipTracks(document, clip), 12)
    posedRigModel = buildRigDisplayForClip(document, clip, 12)
    const restJoint = rigModel.joints.find(
      (joint) => joint.id === fixture.animatedNodeId,
    )
    const posedJoint = posedRigModel.joints.find(
      (joint) => joint.id === fixture.animatedNodeId,
    )
    expect(restJoint).toBeDefined()
    expect(posedJoint).toBeDefined()
    if (restJoint === undefined || posedJoint === undefined) {
      throw new Error('posed rig joint is missing')
    }
    const delta = Math.hypot(
      posedJoint.worldPosition.x - restJoint.worldPosition.x,
      posedJoint.worldPosition.y - restJoint.worldPosition.y,
      posedJoint.worldPosition.z - restJoint.worldPosition.z,
    )
    expect(delta).toBeGreaterThan(1e-6)
  } else {
    poseOverrides = new Map([
      [
        animatedPartId,
        {
          position: { x: 1.1, y: 0.9, z: 0.2 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
    ])
    posedRigModel = buildRigDisplay(document, { poseOverrides })
  }
  controller.sync(document, {
    meshMode: 'solid-wireframe',
    edgeStyle: effectiveViewportDisplay(state).edge,
    hiddenPartIds,
    selectedPartIds: [selectedPartId],
    width: 640,
    height: 480,
    pixelRatio: 2,
    poseOverrides,
  })
  expect(
    Array.from(
      findEdgeLine(controller.root, animatedPartId).matrix.elements,
    ),
  ).not.toEqual(restLineMatrix)
  documentScene.applyPose(document, poseOverrides)
  expect(
    Array.from(
      documentScene.getPartObject(animatedPartId)!.object.matrix.elements,
    ),
  ).not.toEqual(restPartMatrix)
  rigOverlay.sync(
    posedRigModel,
    rigSyncOptions(posedRigModel, document, [selectedPartId]),
  )
  if (fixture.rigged && fixture.animatedNodeId !== null) {
    const posedJoint = posedRigModel.joints.find(
      (joint) => joint.id === fixture.animatedNodeId,
    )
    if (posedJoint === undefined) {
      throw new Error('posed rig joint is missing')
    }
    const marker = findObject(
      rigOverlay.root,
      `rig-joint:${fixture.animatedNodeId}:depth`,
    )
    expect(marker.position.x).toBeCloseTo(posedJoint.worldPosition.x, 6)
    expect(marker.position.y).toBeCloseTo(posedJoint.worldPosition.y, 6)
    expect(marker.position.z).toBeCloseTo(posedJoint.worldPosition.z, 6)
  }

  // Restore rest pose and display state.
  documentScene.applyPose(document, undefined)
  documentScene.sync(document)
  controller.sync(document, {
    meshMode: 'solid-wireframe',
    edgeStyle: effectiveViewportDisplay(state).edge,
    hiddenPartIds,
    selectedPartIds: [selectedPartId],
    width: 640,
    height: 480,
    pixelRatio: 2,
  })
  rigOverlay.sync(rigModel, rigSyncOptions(rigModel, document, [selectedPartId]))
  expect(
    Array.from(
      findEdgeLine(controller.root, animatedPartId).matrix.elements,
    ),
  ).toEqual(restLineMatrix)
  expect(
    Array.from(
      documentScene.getPartObject(animatedPartId)!.object.matrix.elements,
    ),
  ).toEqual(restPartMatrix)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('display-only isolation across model fixtures', () => {
  for (const fixture of DISPLAY_ISOLATION_FIXTURES) {
    it(`keeps ${fixture.id} document, session, scene and exports unchanged by display and rig controls`, async () => {
      const document = fixture.createDocument()
      expect(validateProjectDocument(document)).toEqual([])
      assertNoDocumentHelperNodes(document)
      const baselineDocument = snapshotDocument(document)
      const baselineTextureBytes = document.textures.map((texture) =>
        Array.from(texture.pixels),
      )
      const baselineArchive = encodeProjectArchive(document)
      const baselineExportScene = captureExportSceneSnapshot(document)
      const baselineGlb = await captureGlb(document)
      const baselineGif = await captureGifBaseline(fixture, document)
      const baselineTurntable = await captureTurntableBaseline(
        fixture,
        document,
      )

      const session = new EditorSession(document)
      const lifecycle = new ProjectLifecycle(session)
      const harness = createLiveHarness(document)
      const selectedPartId = document.parts[0]!.id
      const hiddenPartIds = new Set<string>()
      const baselineMaterials = captureSceneMaterialStates(
        harness.documentScene,
      )
      const baselineVisibility = captureVisibility(harness.documentScene)
      harness.documentScene.root.updateMatrixWorld(true)
      const baselineLiveScene = snapshotObject(harness.documentScene.root)

      try {
        exerciseDisplayAndRigControls(
          fixture,
          document,
          harness,
          baselineMaterials,
        )

        // Saved content and live document are byte-for-byte unchanged.
        expect(snapshotDocument(document)).toEqual(baselineDocument)
        expect(validateProjectDocument(document)).toEqual([])
        expect(document.textures.map((texture) => Array.from(texture.pixels))).toEqual(
          baselineTextureBytes,
        )
        expect(document.textures[0]!.pixels).toHaveLength(4 * 4 * 4)
        expectArchiveContentEqual(
          encodeProjectArchive(document),
          baselineArchive,
          'project archive',
        )
        assertNoDocumentHelperNodes(document)

        // Session, revision, history and dirty state are untouched.
        expect(session.document).toBe(document)
        expect(session.committedDocument).toBe(document)
        expect(session.revision).toBe(0)
        expect(session.generation).toBe(0)
        expect(session.canUndo).toBe(false)
        expect(session.canRedo).toBe(false)
        expect(session.undo()).toBe(false)
        expect(lifecycle.generation).toBe(0)
        expect(lifecycle.savedDocument).toBe(document)
        expect(lifecycle.savedRevision).toBe(0)
        expect(lifecycle.isDirty).toBe(false)

        // Live scene graph, visibility and materials restored exactly.
        expect(captureSceneMaterialStates(harness.documentScene)).toEqual(
          baselineMaterials,
        )
        expect(captureVisibility(harness.documentScene)).toEqual(
          baselineVisibility,
        )
        harness.documentScene.root.updateMatrixWorld(true)
        expect(snapshotObject(harness.documentScene.root)).toEqual(
          baselineLiveScene,
        )
        expect(harness.documentScene.root.getObjectByName(MODEL_DISPLAY_ROOT_NAME)).toBeUndefined()
        expect(harness.documentScene.root.getObjectByName(MODEL_EDGE_OVERLAY_NAME)).toBeUndefined()
        expect(harness.documentScene.root.getObjectByName(RIG_OVERLAY_NAME)).toBeUndefined()
        expect(harness.controller.root.parent).toBe(harness.scene)
        expect(harness.rigOverlay.root.parent).toBe(harness.scene)
        expect(harness.controller.root.parent).not.toBe(
          harness.documentScene.root,
        )
        expect(harness.rigOverlay.root.parent).not.toBe(
          harness.documentScene.root,
        )

        // Export scene graph is rebuilt identically with no helper nodes.
        expect(captureExportSceneSnapshot(document)).toEqual(
          baselineExportScene,
        )

        // GLB nodes, materials, images, JSON and binary bytes are identical.
        const afterGlb = await captureGlb(document)
        expect(afterGlb.json.nodes).toEqual(baselineGlb.json.nodes)
        expect(afterGlb.json.materials).toEqual(baselineGlb.json.materials)
        expect(afterGlb.json.meshes).toEqual(baselineGlb.json.meshes)
        expect(afterGlb.json.images).toEqual(baselineGlb.json.images)
        expectBytesEqual(afterGlb.bin, baselineGlb.bin, 'glb bin bytes')
        expectBytesEqual(afterGlb.bytes, baselineGlb.bytes, 'glb bytes')

        // GIF capture + encoded bytes are identical, with no overlay nodes.
        if (baselineGif !== null) {
          const afterGif = await captureGifBaseline(fixture, document)
          if (afterGif === null) {
            throw new Error('GIF baseline disappeared')
          }
          expect(afterGif.frames).toEqual(baselineGif.frames)
          expect(afterGif.inputs).toEqual(baselineGif.inputs)
          expect(afterGif.exportInputs).toEqual(baselineGif.exportInputs)
          expectBytesEqual(
            afterGif.bytes,
            baselineGif.bytes,
            'gif encoded bytes',
          )
          assertNoHelperNodes(
            (afterGif.inputs as { names: string[] }).names,
          )
          assertNoHelperNodes(
            (afterGif.exportInputs as { names: string[] }).names,
          )
        }

        // Turntable inputs and captured frames are identical.
        const afterTurntable = await captureTurntableBaseline(
          fixture,
          document,
        )
        expect(afterTurntable.result).toEqual(baselineTurntable.result)
        expect(afterTurntable.inputs).toEqual(baselineTurntable.inputs)
        assertNoHelperNodes(
          (afterTurntable.inputs as { names: string[] }).names,
        )

        // A real edit creates dirty/history state; a display-only pass on
        // that dirty project adds no history entry and preserves identity.
        const editedDocument: ProjectDocument = {
          ...document,
          parts: document.parts.map((part, index) =>
            index === 0
              ? {
                  ...part,
                  position: {
                    ...part.position,
                    x: part.position.x + 0.25,
                  },
                }
              : part,
          ),
        }
        expect(session.apply(() => editedDocument)).toBe(true)
        expect(session.revision).toBe(1)
        expect(session.canUndo).toBe(true)
        expect(session.canRedo).toBe(false)
        expect(lifecycle.isDirty).toBe(true)
        expect(lifecycle.savedRevision).toBe(0)
        const dirtySnapshot = snapshotDocument(editedDocument)
        const dirtyRevision = session.revision

        harness.documentScene.sync(editedDocument)
        const editedMaterials = captureSceneMaterialStates(
          harness.documentScene,
        )
        harness.controller.sync(editedDocument, {
          meshMode: 'wireframe',
          edgeStyle: {
            color: '#ff5500',
            opacity: 0.5,
            width: 2,
            scope: 'all',
            occluded: 'visible',
          },
          hiddenPartIds,
          selectedPartIds: [selectedPartId],
          width: 640,
          height: 480,
          pixelRatio: 2,
          modelEdgeMode: 'triangles',
        })
        const editedRigModel = buildRigDisplay(editedDocument)
        harness.rigOverlay.sync(
          editedRigModel,
          rigSyncOptions(editedRigModel, editedDocument, [selectedPartId], {
            style: 'stick',
            xray: true,
            showJoints: true,
            showAxes: true,
            showLabels: true,
          }),
        )
        harness.rigOverlay.root.visible = true
        const dirtyDisplay = displayStateWith([
          { type: 'set-mesh-mode', mode: 'wireframe' },
          { type: 'set-xray', enabled: true },
          { type: 'set-bones', enabled: true },
        ])
        renderViewportFrame(harness, effectiveViewportDisplay(dirtyDisplay))
        expect(captureSceneMaterialStates(harness.documentScene)).toEqual(
          editedMaterials,
        )
        expect(session.document).toBe(editedDocument)
        expect(session.revision).toBe(dirtyRevision)
        expect(session.canUndo).toBe(true)
        expect(session.canRedo).toBe(false)
        expect(lifecycle.isDirty).toBe(true)
        expect(snapshotDocument(session.document)).toEqual(dirtySnapshot)

        // Undo reaches the exact pre-edit snapshot: no display history entry.
        expect(session.undo()).toBe(true)
        expect(session.document).toBe(document)
        expect(lifecycle.isDirty).toBe(false)
        expect(session.redo()).toBe(true)
        expect(session.document).toBe(editedDocument)
        expect(lifecycle.isDirty).toBe(true)
      } finally {
        harness.dispose()
      }
    })
  }
})

describe('project replacement and teardown isolation', () => {
  for (const fixture of DISPLAY_ISOLATION_FIXTURES) {
    it(`isolates replacement and teardown for ${fixture.id}`, async () => {
      const oldDocument = fixture.createDocument()
      const replacementFixture = DISPLAY_ISOLATION_FIXTURES.find(
        (candidate) => candidate.id !== fixture.id,
      )
      if (replacementFixture === undefined) {
        throw new Error('replacement fixture is missing')
      }
      const replacementDocument = replacementFixture.createDocument()
      const oldSnapshot = snapshotDocument(oldDocument)
      const oldArchive = encodeProjectArchive(oldDocument)
      const oldParts = oldDocument.parts.map((part) => part.id)
      const events: string[] = []
      const session = new EditorSession(oldDocument)
      const lifecycle = new ProjectLifecycle(session, {
        cancelActiveWork: () => {
          events.push('cancel')
        },
        invalidatePinnedWork: (generation, previousGeneration) => {
          events.push(`invalidate:${previousGeneration}->${generation}`)
        },
        notifyProjectChanged: (generation, projectName) => {
          events.push(`notify:${generation}:${projectName}`)
        },
        resetProjectScopedState: (generation) => {
          events.push(`reset:${generation}`)
        },
      })
      const harness = createLiveHarness(oldDocument)
      const oldModel = buildRigDisplay(oldDocument)
      const oldOverlay = harness.controller.overlay
      const oldOverlayRoot = oldOverlay.root
      const oldDisposeSpy = vi.spyOn(oldOverlay, 'dispose')
      harness.controller.sync(oldDocument, {
        meshMode: 'solid-wireframe',
        projectGeneration: lifecycle.generation,
        width: 640,
        height: 480,
        pixelRatio: 2,
      })
      harness.rigOverlay.sync(
        oldModel,
        rigSyncOptions(oldModel, oldDocument, [oldParts[0]!], {
          xray: true,
          showAxes: true,
        }),
      )
      expect(harness.controller.entryCount).toBe(oldDocument.parts.length)

      const outcome = lifecycle.replaceProject({
        filename: 'replacement.lowpoly',
        document: replacementDocument,
      })
      expect(outcome).toMatchObject({
        status: 'replaced',
        generation: 1,
        filename: 'replacement.lowpoly',
        document: replacementDocument,
      })
      expect(events).toEqual([
        'cancel',
        'invalidate:0->1',
        `notify:1:${replacementDocument.name}`,
        'reset:1',
      ])
      expect(session.document).toBe(replacementDocument)
      expect(session.revision).toBe(1)
      expect(session.generation).toBe(1)
      expect(session.canUndo).toBe(false)
      expect(session.canRedo).toBe(false)
      expect(lifecycle.generation).toBe(1)
      expect(lifecycle.savedDocument).toBe(replacementDocument)
      expect(lifecycle.savedRevision).toBe(session.revision)
      expect(lifecycle.isDirty).toBe(false)

      const replacementSnapshot = snapshotDocument(replacementDocument)
      const replacementArchive = encodeProjectArchive(replacementDocument)
      const replacementGlbBefore = await captureGlb(replacementDocument)

      harness.controller.sync(replacementDocument, {
        meshMode: 'wireframe',
        projectGeneration: lifecycle.generation,
        width: 640,
        height: 480,
        pixelRatio: 2,
      })
      expect(oldDisposeSpy).toHaveBeenCalledTimes(1)
      expect(harness.controller.overlay).not.toBe(oldOverlay)
      expect(oldOverlayRoot.parent).toBeNull()
      expect(harness.controller.entryCount).toBe(
        replacementDocument.parts.length,
      )
      const newModel = buildRigDisplay(replacementDocument)
      harness.rigOverlay.sync(
        newModel,
        rigSyncOptions(newModel, replacementDocument, [
          replacementDocument.parts[0]!.id,
        ], {
          style: 'wire',
          xray: true,
          showJoints: true,
          showAxes: true,
          showLabels: true,
        }),
      )
      if (replacementFixture.rigged) {
        expect(harness.rigOverlay.jointCount).toBe(newModel.joints.length)
        expect(harness.rigOverlay.boneCount).toBe(newModel.segments.length)
      } else {
        expect(harness.rigOverlay.jointCount).toBe(0)
        expect(harness.rigOverlay.boneCount).toBe(0)
      }
      harness.documentScene.sync(replacementDocument)
      for (const oldPartId of oldParts) {
        expect(harness.documentScene.getPartObject(oldPartId)).toBeUndefined()
      }
      harness.documentScene.root.updateMatrixWorld(true)
      const freshScene = new DocumentScene()
      freshScene.root.name = harness.documentScene.root.name
      freshScene.sync(replacementDocument)
      freshScene.root.updateMatrixWorld(true)
      try {
        expect(snapshotObject(harness.documentScene.root)).toEqual(
          snapshotObject(freshScene.root),
        )
      } finally {
        freshScene.dispose()
      }

      // Replacement content stays unchanged and exports identically after the
      // new project's display/rig state is built.
      expect(snapshotDocument(replacementDocument)).toEqual(
        replacementSnapshot,
      )
      expectArchiveContentEqual(
        encodeProjectArchive(replacementDocument),
        replacementArchive,
        'replacement archive',
      )
      const replacementGlbAfter = await captureGlb(session.document)
      expect(replacementGlbAfter.json).toEqual(
        replacementGlbBefore.json,
      )
      expectBytesEqual(
        replacementGlbAfter.bytes,
        replacementGlbBefore.bytes,
        'replacement glb bytes',
      )
      expect(snapshotDocument(oldDocument)).toEqual(oldSnapshot)
      expectArchiveContentEqual(
        encodeProjectArchive(oldDocument),
        oldArchive,
        'old project archive',
      )

      // Teardown releases overlay/document resources once and detaches roots.
      harness.controller.dispose()
      harness.controller.dispose()
      harness.rigOverlay.dispose()
      harness.rigOverlay.dispose()
      harness.documentScene.dispose()
      expect(harness.controller.isDisposed).toBe(true)
      expect(harness.controller.root.parent).toBeNull()
      expect(harness.controller.root.children).toHaveLength(0)
      expect(harness.rigOverlay.root.parent).toBeNull()
      expect(harness.rigOverlay.root.children).toHaveLength(0)
      expect(harness.documentScene.root.children).toHaveLength(0)
      expect(harness.controller.sync(replacementDocument)).toBe(false)
      expect(harness.rigOverlay.sync(newModel)).toBe(false)
    })
  }
})
