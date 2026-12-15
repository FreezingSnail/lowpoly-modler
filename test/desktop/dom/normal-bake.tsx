/**
 * Geometry-to-normal bake WebGL evidence harness (8ya.1).
 *
 * Deterministic fixture (no project file): a mapped receiver panel plus a
 * synthetic shallow ridge source floating just off its front face. The
 * bake runs through the real local worker (`prepareNormalBakeCandidate`
 * default runner) in the page; captures render the baked page under
 * opposing directional lights with the source part excluded from the
 * render document, plus a plain (never baked) control sequence, an
 * archive save/reopen capture, and GLB export stats. Checks: the ridge
 * highlight swaps sides when the light reverses, the plain control does
 * not move, base-color bytes are unchanged by the bake, and the reopened
 * archive renders identically.
 */
import * as THREE from 'three'
import {
  createPart,
  createProject,
  type Face,
  type Mesh,
  type ProjectDocument,
  type Rgba,
  type TextureRecord,
} from '../../../src/editor/document'
import { createBoxMesh } from '../../../src/editor/primitives'
import { decodeNormalMapPng } from '../../../src/paint/normalMap'
import { prepareNormalBakeCandidate } from '../../../src/editor/normalBakeAction'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../../../src/storage/projectArchive'
import { DocumentScene } from '../../../src/viewport/sceneObjects'
import { countModelExport, exportProjectGlb } from '../../../src/export/exportGlb'

const WIDTH = 640
const HEIGHT = 360
const GREY: Rgba = [190, 190, 190, 255]
const TEX = 64

const checks: string[] = []
function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(`Check failed: ${label}`)
  checks.push(label)
}

function finish(status: 'pass' | 'fail' | 'skip', detail: unknown): void {
  const result = document.getElementById('result')
  if (result !== null) {
    result.dataset.status = status
    result.textContent = JSON.stringify(detail)
  }
  document.body.dataset.result = status
  document.title = `Normal bake ${status}`
}

function probeWebGL(): { available: boolean; detail: string } {
  try {
    const canvas = document.createElement('canvas')
    const context =
      canvas.getContext('webgl2') ?? canvas.getContext('webgl')
    if (context === null) return { available: false, detail: 'no webgl/webgl2 context' }
    const debug = context.getExtension('WEBGL_debug_renderer_info')
    const renderer = debug
      ? String(context.getParameter(debug.UNMASKED_RENDERER_WEBGL))
      : String(context.getParameter(context.RENDERER))
    return {
      available: true,
      detail: `${context instanceof WebGL2RenderingContext ? 'webgl2' : 'webgl'}: ${renderer}`,
    }
  } catch (error) {
    return {
      available: false,
      detail: error instanceof Error ? error.message : String(error),
    }
  }
}

function greyTexture(id: string, ownerPartId: string): TextureRecord {
  const pixels = new Uint8Array(TEX * TEX * 4)
  for (let index = 0; index < pixels.length; index += 4) {
    pixels[index] = GREY[0]
    pixels[index + 1] = GREY[1]
    pixels[index + 2] = GREY[2]
    pixels[index + 3] = 255
  }
  return { id, ownerPartId, width: TEX, height: TEX, pixels }
}

function receiverPart() {
  const mesh = createBoxMesh({ idPrefix: 'receiver', baseColor: GREY })
  mesh.faces = mesh.faces.map((face) =>
    face.id === 'receiver-face-front'
      ? {
          id: face.id,
          vertexIds: face.vertexIds,
          baseColor: face.baseColor,
          textureId: 'page',
          slot: 0,
          uvs: [
            { u: 0, v: 0 },
            { u: 1, v: 0 },
            { u: 1, v: 1 },
            { u: 0, v: 1 },
          ],
        }
      : face,
  )
  return createPart({
    id: 'receiver',
    name: 'receiver',
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 2.8, y: 1.9, z: 0.24 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh,
  })
}

function ridgeSourcePart() {
  const v = (name: string, x: number, y: number, z: number) => ({
    id: `ridge-${name}`,
    position: { x, y, z },
  })
  const a = v('a', -1.05, -0.7, 0.16)
  const b = v('b', 0, -0.7, 0.62)
  const c = v('c', 0, 0.7, 0.62)
  const d = v('d', -1.05, 0.7, 0.16)
  const e = v('e', 1.05, -0.7, 0.16)
  const f = v('f', 1.05, 0.7, 0.16)
  const solid = (id: string, vertexIds: string[]): Face => ({
    id,
    vertexIds,
    baseColor: [120, 120, 200, 255],
    textureId: null,
    slot: null,
    uvs: null,
  })
  const mesh: Mesh = {
    vertices: [a, b, c, d, e, f],
    faces: [
      solid('ridge-left', [a.id, b.id, c.id, d.id]),
      solid('ridge-right', [b.id, e.id, f.id, c.id]),
    ],
  }
  return createPart({
    id: 'ridge',
    name: 'ridge',
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh,
  })
}

type LightName = 'left' | 'right'
const LIGHT_DIRECTIONS: Record<LightName, { x: number; y: number; z: number }> = {
  left: { x: -0.75, y: 0, z: 0.66 },
  right: { x: 0.75, y: 0, z: 0.66 },
}

function buildDocument(light: LightName, withSource: boolean): ProjectDocument {
  return createProject({
    id: 'normal-bake-fixture',
    name: 'Normal bake fixture',
    parts: withSource
      ? [receiverPart(), ridgeSourcePart()]
      : [receiverPart()],
    textures: [greyTexture('page', 'receiver')],
    presentation: {
      background: [24, 24, 28],
      ditheredLighting: true,
      directional: {
        color: [255, 255, 255],
        intensity: 1,
        direction: LIGHT_DIRECTIONS[light],
      },
    },
  })
}

function withoutParts(document: ProjectDocument, partIds: readonly string[]): ProjectDocument {
  return { ...document, parts: document.parts.filter((part) => !partIds.includes(part.id)) }
}

function projectPx(
  point: THREE.Vector3,
  camera: THREE.Camera,
): { x: number; y: number } {
  const v = point.clone().project(camera)
  return { x: ((v.x + 1) / 2) * WIDTH, y: ((1 - v.y) / 2) * HEIGHT }
}

function sampleHalfX(
  pixels: Uint8ClampedArray,
  camera: THREE.Camera,
  half: 'first' | 'second',
): { first: number; second: number } {
  const corners = [
    new THREE.Vector3(-1.4, -0.95, 0.12),
    new THREE.Vector3(1.4, -0.95, 0.12),
    new THREE.Vector3(1.4, 0.95, 0.12),
    new THREE.Vector3(-1.4, 0.95, 0.12),
  ].map((corner) => projectPx(corner, camera))
  const minX = Math.min(...corners.map((c) => c.x))
  const maxX = Math.max(...corners.map((c) => c.x))
  const minY = Math.min(...corners.map((c) => c.y))
  const maxY = Math.max(...corners.map((c) => c.y))
  const insetX = (maxX - minX) * 0.25
  const insetY = (maxY - minY) * 0.25
  let x0 = minX + insetX
  let x1 = maxX - insetX
  const y0 = minY + insetY
  const y1 = maxY - insetY
  const mid = (x0 + x1) / 2
  if (half === 'first') x1 = mid
  else x0 = mid
  let sum = 0
  let count = 0
  for (let y = Math.round(y0); y < Math.round(y1); y += 1) {
    for (let x = Math.round(x0); x < Math.round(x1); x += 1) {
      if (x < 0 || y < 0 || x >= WIDTH || y >= HEIGHT) continue
      const index = (y * WIDTH + x) * 4
      sum +=
        0.2126 * pixels[index]! +
        0.7152 * pixels[index + 1]! +
        0.0722 * pixels[index + 2]!
      count += 1
    }
  }
  return { first: count > 0 ? sum / count : 0, second: 0 }
}

interface CaptureRecord {
  id: string
  light: LightName | 'reopened-left'
  dataUrl: string
  panels: Record<string, { alongX: [number, number] }>
}

async function run(): Promise<unknown> {
  const probe = probeWebGL()
  if (!probe.available) {
    finish('skip', { reason: 'webgl-unavailable', detail: probe.detail, checks })
    throw new Error('__skip__')
  }

  // Bake through the real local worker against the committed snapshot.
  const bakeBase = buildDocument('left', true)
  const prepared = await prepareNormalBakeCandidate({
    document: bakeBase,
    sourcePartIds: ['ridge'],
    receiverFaceIds: ['receiver-face-front'],
    projectionDistance: 0.55,
    strength: 1,
  })
  check(prepared.ok, `bake candidate prepared (${prepared.ok ? '' : prepared.message})`)
  if (!prepared.ok) throw new Error(prepared.message)
  const bakeSummary = prepared.candidate.summary
  check(bakeSummary.pages.length === 1, 'bake summary covers one page')
  check(bakeSummary.pages[0]!.hitTexels > 0, 'bake produced hit texels')
  check(bakeSummary.pages[0]!.missTexels === 0, 'bake has no projection misses')

  const bakedTexture = prepared.candidate.document.textures.find((t) => t.id === 'page')!
  check(bakedTexture.normalMap !== undefined, 'candidate carries a normal layer')
  const decoded = decodeNormalMapPng(bakedTexture.normalMap!.sourceBytes, { width: TEX, height: TEX })
  const midRow = TEX / 2
  const leftR = decoded.pixels[(midRow * TEX + 12) * 4]!
  const rightR = decoded.pixels[(midRow * TEX + (TEX - 13)) * 4]!
  check(leftR < 128, `left slope tilts -X (R=${leftR})`)
  check(rightR > 128, `right slope tilts +X (R=${rightR})`)

  const baseColorBefore = bakeBase.textures.find((t) => t.id === 'page')!.pixels
  const baseColorAfter = bakedTexture.pixels
  check(
    baseColorAfter.length === baseColorBefore.length &&
      baseColorAfter.every((byte, index) => byte === baseColorBefore[index]),
    'base color bytes unchanged by bake',
  )

  const renderer = new THREE.WebGLRenderer({
    antialias: false,
    preserveDrawingBuffer: true,
  })
  renderer.debug.checkShaderErrors = true
  renderer.setPixelRatio(1)
  renderer.setSize(WIDTH, HEIGHT, false)
  renderer.outputColorSpace = THREE.SRGBColorSpace
  renderer.setClearColor(new THREE.Color(24 / 255, 24 / 255, 28 / 255, 1))
  renderer.domElement.style.width = `${WIDTH}px`
  renderer.domElement.style.height = `${HEIGHT}px`
  document.getElementById('root')?.appendChild(renderer.domElement)

  const threeScene = new THREE.Scene()
  const documentScene = new DocumentScene({ ditheredLighting: true })
  threeScene.add(documentScene.root)
  const camera = new THREE.PerspectiveCamera(42, WIDTH / HEIGHT, 0.1, 100)
  camera.position.set(0, 0, 3.4)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld(true)

  const sampleCanvas = document.createElement('canvas')
  sampleCanvas.width = WIDTH
  sampleCanvas.height = HEIGHT
  const sampleContext = sampleCanvas.getContext('2d')
  check(sampleContext !== null, '2d sample canvas available')

  const captures: CaptureRecord[] = []
  const capture = (
    id: string,
    light: LightName | 'reopened-left',
    doc: ProjectDocument,
  ) => {
    documentScene.setDitheredLightingEnabled(true)
    documentScene.sync(doc)
    documentScene.setLightingFrame(camera, HEIGHT)
    renderer.render(threeScene, camera)
    sampleContext.drawImage(renderer.domElement, 0, 0, WIDTH, HEIGHT)
    const dataUrl = renderer.domElement.toDataURL('image/png')
    const image = sampleContext.getImageData(0, 0, WIDTH, HEIGHT)
    const alongX: [number, number] = [
      sampleHalfX(image.data, camera, 'first').first,
      sampleHalfX(image.data, camera, 'second').first,
    ]
    captures.push({ id, light, dataUrl, panels: { panel: { alongX } } })
  }

  const bakedRenderDoc = withoutParts(prepared.candidate.document, ['ridge'])
  // Re-apply the light of each capture onto the baked document.
  const withLight = (doc: ProjectDocument, light: LightName): ProjectDocument => ({
    ...doc,
    presentation: {
      background: [24, 24, 28],
      ditheredLighting: true,
      directional: {
        color: [255, 255, 255],
        intensity: 1,
        direction: LIGHT_DIRECTIONS[light],
      },
    },
  })

  capture('plain-left', 'left', buildDocument('left', false))
  capture('plain-right', 'right', buildDocument('right', false))
  capture('baked-left', 'left', withLight(bakedRenderDoc, 'left'))
  capture('baked-right', 'right', withLight(bakedRenderDoc, 'right'))

  // Archive save/reopen round-trip on the baked render document.
  const reopened = decodeProjectArchive(encodeProjectArchive(bakedRenderDoc))
  const reopenedTexture = reopened.textures.find((t) => t.id === 'page')!
  check(reopenedTexture.normalMap !== undefined, 'normal layer survives save/reopen')
  check(
    reopenedTexture.normalMap!.sourceBytes.length ===
      bakedTexture.normalMap!.sourceBytes.length &&
      reopenedTexture.normalMap!.sourceBytes.every(
        (byte, index) => byte === bakedTexture.normalMap!.sourceBytes[index],
      ),
    'reopened normal bytes identical',
  )
  check(
    reopenedTexture.pixels.every((byte, index) => byte === baseColorBefore[index]),
    'reopened base color bytes identical',
  )
  capture('reopened-baked-left', 'reopened-left', withLight(reopened, 'left'))

  // GLB export stats (bytes are summarized, not dumped unbounded).
  const glbBuffer = await exportProjectGlb(bakedRenderDoc, { mode: 'model-only' })
  const view = new DataView(glbBuffer)
  const jsonLen = view.getUint32(12, true)
  const glbJson = JSON.parse(
    new TextDecoder().decode(new Uint8Array(glbBuffer, 20, jsonLen)).replace(/\0+$/u, ''),
  )
  const hasNormalTexture = (glbJson.materials ?? []).some(
    (material: { normalTexture?: unknown }) => material.normalTexture !== undefined,
  )
  const hasTangents = (glbJson.meshes ?? []).some((mesh: { primitives?: Array<Record<string, any>> }) =>
    (mesh.primitives ?? []).some((primitive) => primitive.attributes?.TANGENT !== undefined),
  )
  check(hasNormalTexture, 'GLB carries a normalTexture')
  check(hasTangents, 'GLB carries TANGENT attributes')
  const countsBefore = countModelExport(buildDocument('left', false))
  const countsAfter = countModelExport(bakedRenderDoc)
  check(countsAfter.triangles === countsBefore.triangles, 'GLB triangle count unchanged by bake')

  let glbBase64 = ''
  {
    const bytes = new Uint8Array(glbBuffer)
    let binary = ''
    const chunk = 0x8000
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
    }
    glbBase64 = btoa(binary)
  }

  return {
    captures,
    environment: { webgl: probe.detail },
    checks,
    bakeSummary: {
      pages: bakeSummary.pages.map((page) => ({
        textureId: page.textureId,
        width: page.width,
        height: page.height,
        mappedTexels: page.mappedTexels,
        hitTexels: page.hitTexels,
        missTexels: page.missTexels,
        gutterTexels: page.gutterTexels,
        textureBytes: page.textureBytes,
        gpuBytes: page.gpuBytes,
        replacesExistingNormalLayer: page.replacesExistingNormalLayer,
      })),
      sourceTriangles: bakeSummary.sourceTriangles,
      sourceTrianglesUsed: bakeSummary.sourceTrianglesUsed,
      receiverTriangles: bakeSummary.receiverTriangles,
      projectionDistance: bakeSummary.projectionDistance,
      strength: bakeSummary.strength,
      totalTextureBytes: bakeSummary.totalTextureBytes,
      totalGpuBytes: bakeSummary.totalGpuBytes,
    },
    archive: {
      format: 'v26',
      normalBytesPreserved: true,
      baseColorBytesPreserved: true,
    },
    glb: {
      byteLength: glbBuffer.byteLength,
      hasNormalTexture,
      hasTangents,
      trianglesBefore: countsBefore.triangles,
      trianglesAfter: countsAfter.triangles,
      base64: glbBase64,
    },
    triangleCounts: { receiver: countsAfter.triangles },
  }
}

run()
  .then((detail) => finish('pass', detail))
  .catch((error) => {
    if (error instanceof Error && error.message === '__skip__') return
    finish('fail', {
      message: error instanceof Error ? error.message : String(error),
      checks,
    })
  })
