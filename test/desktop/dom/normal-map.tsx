/**
 * Normal-map vertical-slice WebGL harness (7t3.1).
 *
 * Deterministic DocumentScene fixture (no project file, no MCP session):
 * - `ridge-x`: mapped front with a vertical asymmetric ridge normal PNG
 *   (left slope faces -X, right slope faces +X).
 * - `ridge-y`: mapped front with a horizontal ridge (top slope faces +Y
 *   in tangent space, bottom slope -Y) — validates the green channel /
 *   V orientation axis.
 * - `flat`: identical grey mapped front with NO normal layer (control).
 * - `degen`: ridge texture with collapsed UVs (degenerate fallback).
 *
 * Captures under opposing key lights (left/right/above/below) plus a
 * save/reopen round trip under the left light. Checks: bright slope
 * reverses on both axes, flat control unchanged, degenerate panel stays
 * flat, shader define present only on normal-bound materials, triangle
 * counts identical before/after reopen. Missing WebGL reports `skip`.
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
import { assignNormalMap } from '../../../src/paint/normalMap'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../../../src/storage/projectArchive'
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
  document.title = `Normal map ${status}`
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

/** Normal PNG: split axis 'x' tilts ±X halves; 'y' tilts ±Y (green) halves. */
function ridgeNormalPng(axis: 'x' | 'y'): Uint8Array {
  const data = new Uint8Array(TEX * TEX * 3)
  for (let y = 0; y < TEX; y += 1) {
    for (let x = 0; x < TEX; x += 1) {
      const offset = (y * TEX + x) * 3
      const negativeHalf = axis === 'x' ? x < TEX / 2 : y >= TEX / 2
      // Image rows are top-first; document v=0 is the top row. For the
      // y-ridge the geometrically upper slope (small v, top rows) faces
      // +V in tangent space -> green high. Bottom rows face -V.
      if (axis === 'x') {
        data[offset] = negativeHalf ? 37 : 218
        data[offset + 1] = 128
      } else {
        data[offset] = 128
        data[offset + 1] = negativeHalf ? 37 : 218
      }
      data[offset + 2] = 218
    }
  }
  return encodePng({ width: TEX, height: TEX, data, channels: 3, depth: 8 })
}

interface PanelDef {
  id: string
  centre: [number, number]
  textureId: string
  uvs: 'full' | 'collapsed'
}

const PANELS: PanelDef[] = [
  { id: 'ridge-x', centre: [-1.7, 0.8], textureId: 'page-ridge-x', uvs: 'full' },
  { id: 'flat', centre: [1.7, 0.8], textureId: 'page-flat', uvs: 'full' },
  { id: 'ridge-y', centre: [-1.7, -1.3], textureId: 'page-ridge-y', uvs: 'full' },
  { id: 'degen', centre: [1.7, -1.3], textureId: 'page-degen', uvs: 'collapsed' },
]

function panelPart(panel: PanelDef) {
  const mesh = createBoxMesh({ idPrefix: panel.id, baseColor: GREY })
  const collapsed = panel.uvs === 'collapsed'
  mesh.faces = mesh.faces.map((face) =>
    face.id === `${panel.id}-face-front`
      ? {
          id: face.id,
          vertexIds: face.vertexIds,
          baseColor: face.baseColor,
          textureId: panel.textureId,
          slot: 0,
          uvs: collapsed
            ? [
                { u: 0.5, v: 0.5 },
                { u: 0.5, v: 0.5 },
                { u: 0.5, v: 0.5 },
                { u: 0.5, v: 0.5 },
              ]
            : [
                { u: 0, v: 0 },
                { u: 1, v: 0 },
                { u: 1, v: 1 },
                { u: 0, v: 1 },
              ],
        }
      : face,
  )
  return createPart({
    id: panel.id,
    name: panel.id,
    transform: {
      position: { x: panel.centre[0], y: panel.centre[1], z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 2.4, y: 1.6, z: 0.24 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh,
  })
}

type LightName = 'left' | 'right' | 'up' | 'down'
const LIGHT_DIRECTIONS: Record<LightName, { x: number; y: number; z: number }> = {
  left: { x: -0.75, y: 0, z: 0.66 },
  right: { x: 0.75, y: 0, z: 0.66 },
  up: { x: 0, y: 0.75, z: 0.66 },
  down: { x: 0, y: -0.75, z: 0.66 },
}

function buildDocument(light: LightName): ProjectDocument {
  const doc = createProject({
    id: 'normal-map-fixture',
    name: 'Normal map fixture',
    parts: PANELS.map(panelPart),
    textures: PANELS.map((panel) => greyTexture(panel.textureId, panel.id)),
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
  const withX = assignNormalMap(doc, 'page-ridge-x', ridgeNormalPng('x'))
  const withY = assignNormalMap(withX, 'page-ridge-y', ridgeNormalPng('y'))
  return assignNormalMap(withY, 'page-degen', ridgeNormalPng('x'))
}

interface HalfMeans {
  first: number
  second: number
  stdDev: number
  count: number
}

function projectPx(
  point: THREE.Vector3,
  camera: THREE.Camera,
): { x: number; y: number } {
  const v = point.clone().project(camera)
  return { x: ((v.x + 1) / 2) * WIDTH, y: ((1 - v.y) / 2) * HEIGHT }
}

/** Mean luminance of one half of a panel's front face (25% inset). */
function sampleHalf(
  pixels: Uint8ClampedArray,
  camera: THREE.Camera,
  panel: PanelDef,
  axis: 'x' | 'y',
  half: 'first' | 'second',
): HalfMeans {
  const [cx, cy] = panel.centre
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
  let y0 = minY + insetY
  let y1 = maxY - insetY
  if (axis === 'x') {
    const mid = (x0 + x1) / 2
    if (half === 'first') x1 = mid
    else x0 = mid
  } else {
    const mid = (y0 + y1) / 2
    // Screen y grows downward: 'first' = top half (geometric +Y side).
    if (half === 'first') y1 = mid
    else y0 = mid
  }
  let sum = 0
  let sumSq = 0
  let count = 0
  for (let y = Math.round(y0); y < Math.round(y1); y += 1) {
    for (let x = Math.round(x0); x < Math.round(x1); x += 1) {
      if (x < 0 || y < 0 || x >= WIDTH || y >= HEIGHT) continue
      const index = (y * WIDTH + x) * 4
      const lum =
        0.2126 * pixels[index]! +
        0.7152 * pixels[index + 1]! +
        0.0722 * pixels[index + 2]!
      sum += lum
      sumSq += lum * lum
      count += 1
    }
  }
  const mean = count > 0 ? sum / count : 0
  return {
    first: mean,
    second: mean,
    stdDev: count > 0 ? Math.sqrt(Math.max(0, sumSq / count - mean * mean)) : 0,
    count,
  }
}

interface CaptureRecord {
  id: string
  light: LightName | 'reopened-left'
  dataUrl: string
  panels: Record<string, { alongX: [number, number]; alongY: [number, number]; stdDevX: number }>
}

async function run(): Promise<{
  captures: CaptureRecord[]
  environment: Record<string, string>
  triangleCounts: Record<string, number>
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

  const panelById = new Map(PANELS.map((panel) => [panel.id, panel]))
  const captures: CaptureRecord[] = []

  const capture = (id: string, light: LightName | 'reopened-left', doc: ProjectDocument) => {
    documentScene.setDitheredLightingEnabled(true)
    documentScene.sync(doc)
    documentScene.setLightingFrame(camera, HEIGHT)
    renderer.render(threeScene, camera)
    sampleContext.drawImage(renderer.domElement, 0, 0, WIDTH, HEIGHT)
    const dataUrl = renderer.domElement.toDataURL('image/png')
    const image = sampleContext.getImageData(0, 0, WIDTH, HEIGHT)
    const panels: CaptureRecord['panels'] = {}
    for (const panel of PANELS) {
      const alongX: [number, number] = [
        sampleHalf(image.data, camera, panel, 'x', 'first').first,
        sampleHalf(image.data, camera, panel, 'x', 'second').first,
      ]
      const alongYTop = sampleHalf(image.data, camera, panel, 'y', 'first')
      const alongYBottom = sampleHalf(image.data, camera, panel, 'y', 'second')
      panels[panel.id] = {
        alongX,
        // [top, bottom] in screen space (top = geometric +Y side).
        alongY: [alongYTop.first, alongYBottom.first],
        stdDevX: sampleHalf(image.data, camera, panel, 'x', 'first').stdDev,
      }
      void panelById
    }
    captures.push({ id, light, dataUrl, panels })
  }

  const docLeft = buildDocument('left')
  const triangleCounts: Record<string, number> = {}
  for (const part of docLeft.parts) {
    triangleCounts[part.id] = derivePartGeometry(part, docLeft.materials).triangles.length
  }
  check(
    Object.values(triangleCounts).every((count) => count === 12),
    'fixture panels each derive 12 triangles',
  )

  capture('light-left', 'left', docLeft)
  capture('light-right', 'right', buildDocument('right'))
  capture('light-up', 'up', buildDocument('up'))
  capture('light-down', 'down', buildDocument('down'))

  // Shader binding evidence: normal-bound lit materials carry the define.
  let normalBound = 0
  let litPlain = 0
  documentScene.root.traverse((object) => {
    const mesh = object as THREE.Mesh
    const materials = Array.isArray(mesh.material)
      ? mesh.material
      : mesh.material
        ? [mesh.material]
        : []
    for (const material of materials) {
      const shader = material as THREE.ShaderMaterial
      if (shader.isShaderMaterial === true) {
        if (shader.defines?.USE_NORMAL_MAP !== undefined) normalBound += 1
        else litPlain += 1
      }
    }
  })
  check(normalBound >= 3, `normal-bound lit materials present (${normalBound})`)
  check(litPlain >= 1, `plain lit materials present (${litPlain})`)

  const reopened = decodeProjectArchive(encodeProjectArchive(docLeft))
  for (const part of reopened.parts) {
    const count = derivePartGeometry(part, reopened.materials).triangles.length
    check(count === triangleCounts[part.id], `triangle count survives reopen for ${part.id}`)
  }
  check(
    reopened.textures.find((t) => t.id === 'page-ridge-x')?.normalMap !== undefined,
    'normal layer survives save/reopen',
  )
  capture('reopened-left', 'reopened-left', reopened)

  const byId = new Map(captures.map((c) => [c.id, c]))
  const panel = (captureId: string, panelId: string) =>
    byId.get(captureId)!.panels[panelId]!

  // X axis: left light brightens the -X slope (left half); right light reverses.
  const leftUnderLeft = panel('light-left', 'ridge-x').alongX
  const leftUnderRight = panel('light-right', 'ridge-x').alongX
  check(
    leftUnderLeft[0] > leftUnderLeft[1] + 8,
    `ridge-x under left light: left slope brighter (${leftUnderLeft.join(' vs ')})`,
  )
  check(
    leftUnderRight[1] > leftUnderRight[0] + 8,
    `ridge-x under right light: right slope brighter (${leftUnderRight.join(' vs ')})`,
  )

  // Y axis: up light brightens the +Y slope (top half); down light reverses.
  const yUnderUp = panel('light-up', 'ridge-y').alongY
  const yUnderDown = panel('light-down', 'ridge-y').alongY
  check(
    yUnderUp[0] > yUnderUp[1] + 8,
    `ridge-y under up light: top slope brighter (${yUnderUp.join(' vs ')})`,
  )
  check(
    yUnderDown[1] > yUnderDown[0] + 8,
    `ridge-y under down light: bottom slope brighter (${yUnderDown.join(' vs ')})`,
  )

  // Flat control: halves equal and unchanged across opposing lights.
  for (const captureId of ['light-left', 'light-right', 'light-up', 'light-down']) {
    const flat = panel(captureId, 'flat')
    check(
      Math.abs(flat.alongX[0] - flat.alongX[1]) <= 6 &&
        Math.abs(flat.alongY[0] - flat.alongY[1]) <= 6,
      `flat control uniform under ${captureId} (${[...flat.alongX, ...flat.alongY].join(',')})`,
    )
  }
  const flatMean = (captureId: string) => {
    const flat = panel(captureId, 'flat')
    return (flat.alongX[0] + flat.alongX[1]) / 2
  }
  check(
    Math.abs(flatMean('light-left') - flatMean('light-right')) <= 6,
    'flat control unchanged between opposing X lights',
  )

  // Degenerate UVs: fallback stays flat (no NaN/black explosion).
  const degen = panel('light-left', 'degen')
  check(
    degen.stdDevX <= 8,
    `degenerate-UV panel renders flat (stdDev ${degen.stdDevX.toFixed(2)})`,
  )
  check(
    Math.abs(degen.alongX[0] - degen.alongX[1]) <= 6,
    'degenerate-UV panel halves equal',
  )

  // Reopened render matches the pre-save left-light render.
  const reopenedRidge = panel('reopened-left', 'ridge-x').alongX
  check(
    Math.abs(reopenedRidge[0] - leftUnderLeft[0]) <= 3 &&
      Math.abs(reopenedRidge[1] - leftUnderLeft[1]) <= 3,
    `reopened ridge matches saved render (${reopenedRidge.join(' vs ')} vs ${leftUnderLeft.join(' vs ')})`,
  )

  return {
    captures,
    environment: { webgl: probe.detail },
    triangleCounts,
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
