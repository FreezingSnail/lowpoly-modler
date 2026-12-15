/**
 * Relief-preservation WebGL harness (7t3.5).
 *
 * Deterministic fixture (no project file): a marked panel (asymmetric
 * ridge-x PNG normal) with an owned page, a flat control, and a
 * height-step panel. Real editor ops then run in-page:
 * `duplicatePart` (owned copy, repositioned), `mirrorPart` across X,
 * and `packTextureSheet` on the copy. Captures under opposing side
 * lights prove the ridge reverses identically on original, copy,
 * mirror and packed sheet. Finally a weld bake against the packed
 * sheet (which carries relief) must refuse before any loss, with the
 * sheet relief bytes unchanged. Missing WebGL reports `skip`.
 */
import * as THREE from 'three'
import { encode as encodePng } from 'fast-png'
import {
  createPart,
  createProject,
  type ProjectDocument,
  type Rgba,
  type TextureRecord,
} from '../../../src/editor/document'
import { createBoxMesh } from '../../../src/editor/primitives'
import { duplicatePart, mirrorPart } from '../../../src/editor/copyPart'
import {
  createHeightMap,
  withHeightPixels,
} from '../../../src/paint/heightMap'
import { assignNormalMap, decodeNormalMapPng } from '../../../src/paint/normalMap'
import { packTextureSheet } from '../../../src/paint/packTextureSheet'
import { bakeWeldSurfaces } from '../../../src/paint/weldSurfaceBake'
import type { WeldSurfaceMappingSuccess } from '../../../src/paint/weldSurfaceMapping'
import { DocumentScene } from '../../../src/viewport/sceneObjects'
import { derivePartGeometry } from '../../../src/viewport/meshGeometry'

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
  document.title = `Relief preservation ${status}`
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

/** Ridge-x normal PNG: left half faces -X, right half +X. */
function ridgeNormalPng(): Uint8Array {
  const data = new Uint8Array(TEX * TEX * 3)
  for (let y = 0; y < TEX; y += 1) {
    for (let x = 0; x < TEX; x += 1) {
      const offset = (y * TEX + x) * 3
      data[offset] = x < TEX / 2 ? 37 : 218
      data[offset + 1] = 128
      data[offset + 2] = 218
    }
  }
  return encodePng({ width: TEX, height: TEX, data, channels: 3, depth: 8 })
}

interface PanelDef {
  id: string
  centre: [number, number]
  textureId: string
}

const CENTRES: Record<string, [number, number]> = {
  original: [-2.7, 1.15],
  copy: [0, 1.15],
  mirror: [2.7, 1.15],
  height: [-2.7, -1.15],
  flat: [2.7, -1.15],
}

function panelPart(id: string, textureId: string) {
  const mesh = createBoxMesh({ idPrefix: id, baseColor: GREY })
  mesh.faces = mesh.faces.map((face) =>
    face.id === `${id}-face-front`
      ? {
          id: face.id,
          vertexIds: face.vertexIds,
          baseColor: face.baseColor,
          textureId,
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
  const [cx, cy] = CENTRES[id]!
  return createPart({
    id,
    name: id,
    transform: {
      position: { x: cx, y: cy, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 2.4, y: 1.6, z: 0.24 },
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

function withLight(doc: ProjectDocument, light: LightName): ProjectDocument {
  return {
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
  }
}

function buildBaseDocument(): ProjectDocument {
  const doc = createProject({
    id: 'relief-preservation-fixture',
    name: 'Relief preservation fixture',
    parts: [
      panelPart('original', 'page-original'),
      panelPart('height', 'page-height'),
      panelPart('flat', 'page-flat'),
    ],
    textures: [
      greyTexture('page-original', 'original'),
      greyTexture('page-height', 'height'),
      greyTexture('page-flat', 'flat'),
    ],
  })
  const withNormal = assignNormalMap(doc, 'page-original', ridgeNormalPng())
  const withHeight = createHeightMap(withNormal, 'page-height')
  const step = new Uint8Array(TEX * TEX)
  for (let y = 0; y < TEX; y += 1) {
    for (let x = 0; x < TEX; x += 1) {
      // Tent ridge: constant slope each half, peak at the centre.
      step[y * TEX + x] = x < TEX / 2 ? x * 8 : 255 - (x - TEX / 2) * 8
    }
  }
  return withHeightPixels(withHeight, 'page-height', step)
}

/** duplicate + mirror the marked part through the real editor ops. */
function buildOperatedDocument(): { doc: ProjectDocument; copyId: string } {
  const base = buildBaseDocument()
  const duplicated = duplicatePart(base, 'original', { id: 'copy' })
  // duplicatePart keeps the source transform; park the copy centre-stage.
  const repositioned: ProjectDocument = {
    ...duplicated.document,
    parts: duplicated.document.parts.map((part) =>
      part.id === 'copy'
        ? { ...part, position: { ...part.position, x: 0 } }
        : part,
    ),
  }
  const mirrored = mirrorPart(repositioned, 'original', 'x', { id: 'mirror' })
  return { doc: mirrored.document, copyId: duplicated.partId }
}

function projectPx(
  point: THREE.Vector3,
  camera: THREE.Camera,
): { x: number; y: number } {
  const v = point.clone().project(camera)
  return { x: ((v.x + 1) / 2) * WIDTH, y: ((1 - v.y) / 2) * HEIGHT }
}

interface HalfMeans {
  first: number
  second: number
}

function sampleHalf(
  pixels: Uint8ClampedArray,
  camera: THREE.Camera,
  panelId: string,
  half: 'first' | 'second',
): HalfMeans {
  const [cx, cy] = CENTRES[panelId]!
  const corners = [
    new THREE.Vector3(cx - 1.2, cy - 0.8, 0.12),
    new THREE.Vector3(cx + 1.2, cy - 0.8, 0.12),
    new THREE.Vector3(cx + 1.2, cy + 0.8, 0.12),
    new THREE.Vector3(cx - 1.2, cy + 0.8, 0.12),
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
  const mean = count > 0 ? sum / count : 0
  return { first: mean, second: mean }
}

interface CaptureRecord {
  id: string
  light: LightName
  stage: 'operated' | 'packed'
  dataUrl: string
  panels: Record<string, { alongX: [number, number] }>
}

async function run(): Promise<{
  captures: CaptureRecord[]
  environment: Record<string, string>
  triangleCounts: Record<string, number>
  weldRefusal: { refused: boolean; message: string; reliefIntact: boolean }
}> {
  const probe = probeWebGL()
  if (!probe.available) {
    finish('skip', { reason: 'webgl-unavailable', detail: probe.detail, checks })
    throw new Error('__skip__')
  }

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
  camera.position.set(0, 0, 9)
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
    stage: CaptureRecord['stage'],
    light: LightName,
    doc: ProjectDocument,
    panelIds: string[],
  ) => {
    documentScene.setDitheredLightingEnabled(true)
    documentScene.sync(doc)
    documentScene.setLightingFrame(camera, HEIGHT)
    renderer.render(threeScene, camera)
    sampleContext.drawImage(renderer.domElement, 0, 0, WIDTH, HEIGHT)
    const dataUrl = renderer.domElement.toDataURL('image/png')
    const image = sampleContext.getImageData(0, 0, WIDTH, HEIGHT)
    const panels: CaptureRecord['panels'] = {}
    for (const panelId of panelIds) {
      panels[panelId] = {
        alongX: [
          sampleHalf(image.data, camera, panelId, 'first').first,
          sampleHalf(image.data, camera, panelId, 'second').first,
        ],
      }
    }
    captures.push({ id, light, stage, dataUrl, panels })
  }

  // Stage A: copy + mirror through the real ops.
  const { doc: operatedDoc, copyId } = buildOperatedDocument()
  const copyTexture = operatedDoc.textures.find((t) => t.ownerPartId === copyId)!
  const originalTexture = operatedDoc.textures.find(
    (t) => t.id === 'page-original',
  )!
  check(copyTexture.normalMap !== undefined, 'copy carries its own relief layer')
  check(
    copyTexture.normalMap!.sourceBytes !== originalTexture.normalMap!.sourceBytes,
    'copy relief is an independent slice',
  )
  const mirrorPartRecord = operatedDoc.parts.find((p) => p.id === 'mirror')!
  check(
    Math.abs(mirrorPartRecord.position.x - 2.7) < 1e-9,
    'mirror lands reflected across X',
  )

  const triangleCounts: Record<string, number> = {}
  for (const part of operatedDoc.parts) {
    triangleCounts[part.id] = derivePartGeometry(
      part,
      operatedDoc.materials,
    ).triangles.length
  }

  const stageAPanels = ['original', 'copy', 'mirror', 'height', 'flat']
  capture('operated-left', 'operated', 'left', withLight(operatedDoc, 'left'), stageAPanels)
  capture('operated-right', 'operated', 'right', withLight(operatedDoc, 'right'), stageAPanels)

  // Stage B: repack the copy's sheet and compare under the same lights.
  const packed = packTextureSheet(operatedDoc, [copyId])
  check(packed.ok, 'pack of the copied part succeeds with relief')
  if (!packed.ok) throw new Error('unreachable')
  const sheet = packed.document.textures.find(
    (t) => t.id === packed.report.sheetTextureId,
  )!
  check(sheet.normalMap !== undefined, 'packed sheet carries a relief layer')
  const sheetDecoded = decodeNormalMapPng(sheet.normalMap!.sourceBytes, sheet)
  const copyDecoded = decodeNormalMapPng(
    copyTexture.normalMap!.sourceBytes,
    copyTexture,
  )
  const region = packed.report.regions.find((r) => r.kind === 'source')!
  const probeOffset = (region.sheetRect.y + 10) * sheet.width + region.sheetRect.x + 5
  const sourceOffset = 10 * TEX + 5
  check(
    sheetDecoded.pixels[probeOffset * 4] === copyDecoded.pixels[sourceOffset * 4] &&
      sheetDecoded.pixels[probeOffset * 4 + 1] ===
        copyDecoded.pixels[sourceOffset * 4 + 1],
    'packed sheet interior texel matches the copy source texel',
  )
  const gutterOffset =
    (region.sheetRect.y + 10) * sheet.width + region.sheetRect.x - 1
  check(
    sheetDecoded.pixels[gutterOffset * 4] === 128 &&
      sheetDecoded.pixels[gutterOffset * 4 + 1] === 128 &&
      sheetDecoded.pixels[gutterOffset * 4 + 2] === 255,
    'packed sheet gutter is neutral, not smeared',
  )

  capture('packed-left', 'packed', 'left', withLight(packed.document, 'left'), ['copy', 'original', 'flat'])
  capture('packed-right', 'packed', 'right', withLight(packed.document, 'right'), ['copy', 'original', 'flat'])

  // Stage C: unsupported weld bake refuses before any loss.
  const sheetReliefBefore = new Uint8Array(sheet.normalMap!.sourceBytes)
  const frontFace = packed.document.parts
    .find((p) => p.id === copyId)!
    .mesh.faces.find((f) => f.textureId === sheet.id)!
  const mapping: WeldSurfaceMappingSuccess = {
    ok: true,
    mesh: {
      vertices: [
        { id: 'w0', position: { x: 0, y: 0, z: 0 } },
        { id: 'w1', position: { x: 2, y: 0, z: 0 } },
        { id: 'w2', position: { x: 2, y: 2, z: 0 } },
        { id: 'w3', position: { x: 0, y: 2, z: 0 } },
      ],
      faces: [
        {
          id: 'weld-face',
          vertexIds: ['w0', 'w1', 'w2', 'w3'],
          baseColor: GREY,
          textureId: null,
          slot: null,
          uvs: null,
        },
      ],
    },
    mappings: [
      {
        kind: 'bake',
        faceId: 'weld-face',
        reason: 'mixed-textures',
        fragments: [
          {
            triangleIndex: 0,
            sourceTriangleIndex: 0,
            partId: copyId,
            faceId: frontFace.id,
            faceTriangleIndex: 0,
            baseColor: GREY,
            textureId: sheet.id,
            slot: frontFace.slot ?? 0,
            positions: [
              { x: 0, y: 0, z: 0 },
              { x: 2, y: 0, z: 0 },
              { x: 2, y: 2, z: 0 },
            ],
            sourcePositions: [
              { x: 0, y: 0, z: 0 },
              { x: 2, y: 0, z: 0 },
              { x: 2, y: 2, z: 0 },
            ],
            sourceUvs: [
              { u: 0, v: 0 },
              { u: 1, v: 0 },
              { u: 1, v: 1 },
            ],
            uvs: [
              { u: 0, v: 0 },
              { u: 1, v: 0 },
              { u: 1, v: 1 },
            ],
            visibleArea: 2,
          },
        ],
      },
    ],
    solidCount: 0,
    textureCount: 0,
    bakeCount: 1,
  }
  const weld = bakeWeldSurfaces(mapping, packed.document.textures, {
    ownerPartId: copyId,
  })
  const weldRefusal = {
    refused: weld.ok === false,
    message: weld.ok ? '' : weld.message,
    reliefIntact:
      sheet.normalMap!.sourceBytes.length === sheetReliefBefore.length &&
      sheet.normalMap!.sourceBytes.every(
        (byte, index) => byte === sheetReliefBefore[index],
      ),
  }
  check(weldRefusal.refused, 'weld bake of relief sheet refuses')
  check(/normal map/.test(weldRefusal.message), 'weld refusal names the normal map')
  check(weldRefusal.reliefIntact, 'sheet relief intact after refused weld')

  return {
    captures,
    environment: { webgl: probe.detail },
    triangleCounts,
    weldRefusal,
  }
}

run()
  .then((result) => {
    finish('pass', { ...result, checks })
  })
  .catch((error) => {
    if (error instanceof Error && error.message === '__skip__') return
    finish('fail', {
      error: error instanceof Error ? error.message : String(error),
      checks,
    })
    throw error
  })
