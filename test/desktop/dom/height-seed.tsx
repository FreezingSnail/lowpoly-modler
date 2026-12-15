/**
 * Colour-to-height seed WebGL harness (7t3.4).
 *
 * Mounts the real TextureCanvas (seed wired through the same pinned
 * session-handler factory the App uses) next to a real DocumentScene
 * WebGL canvas. One page carries two faces: the left "seam" face has a
 * dark vertical seam in its colour; the right "number" face has a pale
 * digit "7" in its colour. Driving the real DOM controls — scope =
 * selected region (the seam face), invert on, preview, Cancel (bytes
 * unchanged), invert off, preview, Apply — seeds height only for the
 * seam region, leaving the number height neutral/flat. Lit captures
 * prove the seam walls reverse with light while the number stays flat;
 * a colour-only refill of the number face then proves seeded height
 * bytes stay fixed. One undo removes the seed, redo restores it, and the
 * archive codec preserves the seeded layer byte-identically.
 */
import * as THREE from 'three'
import { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  createPart,
  createProject,
  type ProjectDocument,
  type Rgba,
  type TextureRecord,
} from '../../../src/editor/document'
import { EditorSession } from '../../../src/editor/session'
import { fillFaceInSession } from '../../../src/paint/fillFace'
import {
  beginHeightStroke,
  createHeightSessionHandlers,
  heightPixelsOf,
  type PaintSurfaceChannel,
} from '../../../src/paint/heightMap'
import { createHeightSeedSessionHandlers } from '../../../src/paint/heightSeed'
import { createNormalMapSessionHandlers } from '../../../src/paint/normalMap'
import { beginStroke, type StrokeTransaction } from '../../../src/paint/stroke'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../../../src/storage/projectArchive'
import { DocumentScene } from '../../../src/viewport/sceneObjects'
import { resolveLightingRig } from '../../../src/viewport/ditheredLighting'
import { directionFromSunAngles } from '../../../src/ui/sunDirection'
import TextureCanvas from '../../../src/ui/TextureCanvas'

const WIDTH = 640
const HEIGHT = 360
const GREY: Rgba = [190, 190, 190, 255]
const TEX = 64
const SEAM_X0 = 18
const SEAM_X1 = 19
const SEAM_DARK = 30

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
  document.title = `Height seed ${status}`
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

function paintedTexture(id: string, ownerPartId: string): TextureRecord {
  const pixels = new Uint8Array(TEX * TEX * 4)
  const setTexel = (x: number, y: number, v: number): void => {
    const offset = (y * TEX + x) * 4
    pixels[offset] = v
    pixels[offset + 1] = v
    pixels[offset + 2] = v
    pixels[offset + 3] = 255
  }
  for (let y = 0; y < TEX; y += 1) {
    for (let x = 0; x < TEX; x += 1) setTexel(x, y, GREY[0])
  }
  // Seam face (page x 0..31): dark vertical seam, full height.
  for (let y = 0; y < TEX; y += 1) {
    for (let x = SEAM_X0; x <= SEAM_X1; x += 1) setTexel(x, y, SEAM_DARK)
  }
  // Number face (page x 32..63): pale digit "7" (top bar + stem).
  // Page rows map bottom-up on screen (v=0 at the bottom vertex), so the
  // bar sits at high page y to render at the top.
  for (let x = 38; x <= 52; x += 1) {
    for (let y = 49; y <= 52; y += 1) setTexel(x, y, 245)
  }
  for (let y = 35; y <= 52; y += 1) {
    for (let x = 44; x <= 47; x += 1) setTexel(x, y, 245)
  }
  // Imported page: face UVs address the whole image (no atlas slot window).
  return {
    id,
    ownerPartId,
    width: TEX,
    height: TEX,
    pixels,
    kind: 'imported',
    source: {
      name: id,
      uri: null,
      mimeType: 'image/png',
      width: TEX,
      height: TEX,
      wrap: 'clamp',
    },
  }
}

interface QuadDef {
  id: string
  corners: Array<[number, number]>
}

const QUADS: QuadDef[] = [
  {
    id: 'seam',
    corners: [
      [-1.7, -0.65],
      [-0.15, -0.65],
      [-0.15, 0.65],
      [-1.7, 0.65],
    ],
  },
  {
    id: 'number',
    corners: [
      [0.15, -0.65],
      [1.7, -0.65],
      [1.7, 0.65],
      [0.15, 0.65],
    ],
  },
]

function panelPart() {
  const quad = (prefix: string, x0: number, x1: number, u0: number, u1: number) => ({
    vertices: [
      { id: `${prefix}0`, position: { x: x0, y: -0.65, z: 0 } },
      { id: `${prefix}1`, position: { x: x1, y: -0.65, z: 0 } },
      { id: `${prefix}2`, position: { x: x1, y: 0.65, z: 0 } },
      { id: `${prefix}3`, position: { x: x0, y: 0.65, z: 0 } },
    ],
    face: {
      id: `${prefix}-face`,
      vertexIds: [`${prefix}0`, `${prefix}1`, `${prefix}2`, `${prefix}3`],
      baseColor: GREY,
      textureId: 'page-a',
      slot: 0,
      uvs: [
        { u: u0, v: 0 },
        { u: u1, v: 0 },
        { u: u1, v: 1 },
        { u: u0, v: 1 },
      ],
    },
  })
  const seam = quad('seam', -1.7, -0.15, 0, 0.5)
  const number = quad('number', 0.15, 1.7, 0.5, 1)
  return createPart({
    id: 'panel',
    name: 'panel',
    mesh: {
      vertices: [...seam.vertices, ...number.vertices],
      faces: [seam.face, number.face],
    },
  })
}

function buildDocument(): ProjectDocument {
  return createProject({
    id: 'height-seed-fixture',
    name: 'Height seed fixture',
    parts: [panelPart()],
    textures: [paintedTexture('page-a', 'panel')],
    presentation: {
      background: [24, 24, 28],
      ditheredLighting: false,
    },
  })
}

const FRONT = 'seam-face'
const NUMBER_FACE = 'number-face'

// ---------------------------------------------------------------- host

interface PanelMeasurement {
  mean: number
  strips: Record<string, number>
}

interface CaptureRecord {
  id: string
  dataUrl: string
  panels: Record<string, PanelMeasurement>
  triangles: number
}

interface HostBridge {
  session: EditorSession
  capture: (id: string) => CaptureRecord
  fillNumberColor: () => void
  reopen: () => { heightEqual: boolean; colorEqual: boolean }
}

let bridge: HostBridge | null = null

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index])
}

function Host(): React.JSX.Element {
  const session = useMemo(() => new EditorSession(buildDocument()), [])
  const [doc, setDoc] = useState<ProjectDocument>(session.document)
  const [lit, setLit] = useState(false)
  const [azimuth, setAzimuth] = useState(-35)
  const [channel, setChannel] = useState<PaintSurfaceChannel>('color')
  const [heightValue, setHeightValue] = useState(128)
  const channelRef = useRef(channel)
  channelRef.current = channel
  const heightValueRef = useRef(heightValue)
  heightValueRef.current = heightValue
  const strokeRef = useRef<StrokeTransaction | ReturnType<typeof beginHeightStroke> | null>(null)
  const glHostRef = useRef<HTMLDivElement>(null)
  const sceneRef = useRef<{
    renderer: THREE.WebGLRenderer
    scene: THREE.Scene
    documentScene: DocumentScene
    camera: THREE.PerspectiveCamera
    sampleContext: CanvasRenderingContext2D
  } | null>(null)
  const litRef = useRef(lit)
  litRef.current = lit
  const azimuthRef = useRef(azimuth)
  azimuthRef.current = azimuth

  useEffect(() => session.subscribe((next) => setDoc(next)), [session])

  useEffect(() => {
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
    glHostRef.current?.appendChild(renderer.domElement)
    const threeScene = new THREE.Scene()
    const documentScene = new DocumentScene({ ditheredLighting: false })
    threeScene.add(documentScene.root)
    const camera = new THREE.PerspectiveCamera(42, WIDTH / HEIGHT, 0.1, 100)
    camera.position.set(0, 0, 9)
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld(true)
    const sampleCanvas = document.createElement('canvas')
    sampleCanvas.width = WIDTH
    sampleCanvas.height = HEIGHT
    const sampleContext = sampleCanvas.getContext('2d')!
    sceneRef.current = { renderer, scene: threeScene, documentScene, camera, sampleContext }
    bridge = {
      session,
      capture: (id) => captureNow(id),
      fillNumberColor: () => {
        fillFaceInSession(session, NUMBER_FACE, [110, 80, 190, 255])
      },
      reopen: () => {
        const before = session.document.textures.find((t) => t.id === 'page-a')!
        const reopened = decodeProjectArchive(
          encodeProjectArchive(session.document),
        )
        const after = reopened.textures.find((t) => t.id === 'page-a')!
        const result = {
          heightEqual: bytesEqual(
            after.normalMap!.sourceBytes,
            before.normalMap!.sourceBytes,
          ),
          colorEqual: bytesEqual(after.pixels, before.pixels),
        }
        session.apply(() => reopened)
        return result
      },
    }
    return () => {
      renderer.dispose()
      renderer.domElement.remove()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const s = sceneRef.current
    if (s === null) return
    s.documentScene.sync(doc)
    applyLitRig()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, lit, azimuth])

  function applyLitRig(): void {
    const s = sceneRef.current
    if (s === null) return
    s.documentScene.setContinuousLightingEnabled(litRef.current)
    if (litRef.current) {
      const direction = directionFromSunAngles(azimuthRef.current, 35)
      if (direction !== null) {
        s.documentScene.previewLightingRig(
          resolveLightingRig({
            directional: { color: [255, 255, 255], intensity: 1, direction },
          }),
        )
      }
    } else {
      s.documentScene.previewLightingRig(resolveLightingRig(doc.presentation))
    }
  }

  function captureNow(id: string): CaptureRecord {
    const s = sceneRef.current
    if (s === null) throw new Error('scene not ready')
    applyLitRig()
    s.documentScene.setLightingFrame(s.camera, HEIGHT)
    s.renderer.render(s.scene, s.camera)
    const triangles = s.renderer.info.render.triangles
    s.sampleContext.drawImage(s.renderer.domElement, 0, 0, WIDTH, HEIGHT)
    const image = s.sampleContext.getImageData(0, 0, WIDTH, HEIGHT)
    const panels: Record<string, PanelMeasurement> = {}
    for (const quad of QUADS) {
      panels[quad.id] = measurePanel(image.data, s.camera, quad)
    }
    return { id, dataUrl: s.renderer.domElement.toDataURL('image/png'), panels, triangles }
  }

  const normalHandlers = createNormalMapSessionHandlers(session, () => ({
    hiddenPartIds: new Set<string>(),
    lockedPartIds: new Set<string>(),
  }))
  const heightHandlers = createHeightSessionHandlers(session, () => ({
    hiddenPartIds: new Set<string>(),
    lockedPartIds: new Set<string>(),
  }))
  const seedHandlers = createHeightSeedSessionHandlers(session, () => ({
    hiddenPartIds: new Set<string>(),
    lockedPartIds: new Set<string>(),
  }))
  const [selectedFace, setSelectedFace] = useState(FRONT)

  return (
    <div>
      <div ref={glHostRef} data-gl-host="" />
      <div>
        <button type="button" data-harness-undo="" onClick={() => session.undo()}>
          Undo
        </button>
        <button type="button" data-harness-redo="" onClick={() => session.redo()}>
          Redo
        </button>
        <span data-harness-lit-state={lit ? 'true' : 'false'} />
      </div>
      <TextureCanvas
        document={doc}
        partId="panel"
        selectedFaceId={selectedFace}
        onInspectFace={(_partId, faceId) => setSelectedFace(faceId)}
        tool="pencil"
        onPaintStart={(sample) => {
          strokeRef.current =
            channelRef.current === 'height'
              ? beginHeightStroke(session, {
                  tool: 'pencil',
                  value: heightValueRef.current,
                })
              : beginStroke(session, { tool: 'pencil', color: [110, 80, 190, 255] })
          strokeRef.current.addSample(sample)
        }}
        onPaintSample={(sample) => strokeRef.current?.addSample(sample)}
        onPaintEnd={() => {
          strokeRef.current?.commit()
          strokeRef.current = null
        }}
        onPaintCancel={() => {
          strokeRef.current?.cancel()
          strokeRef.current = null
        }}
        {...normalHandlers}
        {...heightHandlers}
        {...seedHandlers}
        surfaceChannel={channel}
        onSurfaceChannelChange={setChannel}
        heightValue={heightValue}
        onHeightValueChange={setHeightValue}
        normalMapRevision={session.revision}
        normalMapGeneration={session.generation}
        normalLitPreview={lit}
        onNormalLitPreviewChange={(enabled) => setLit(enabled)}
        normalLitLight={{ azimuthDegrees: azimuth, elevationDegrees: 35 }}
        onNormalLitLightChange={(light) => setAzimuth(light.azimuthDegrees)}
      />
    </div>
  )
}

// ---------------------------------------------------------------- sampling

function projectPx(
  point: THREE.Vector3,
  camera: THREE.Camera,
): { x: number; y: number } {
  const v = point.clone().project(camera)
  return { x: ((v.x + 1) / 2) * WIDTH, y: ((1 - v.y) / 2) * HEIGHT }
}

function fullPanelBounds(
  camera: THREE.Camera,
  quad: QuadDef,
): { x0: number; x1: number; y0: number; y1: number } {
  const corners = quad.corners.map(
    ([x, y]) => new THREE.Vector3(x, y, 0),
  ).map((corner) => projectPx(corner, camera))
  return {
    x0: Math.min(...corners.map((c) => c.x)),
    x1: Math.max(...corners.map((c) => c.x)),
    y0: Math.min(...corners.map((c) => c.y)),
    y1: Math.max(...corners.map((c) => c.y)),
  }
}

// Strip centres sit on the GREY texels flanking the seam (page x=17 and
// x=20, albedo 190 both) whose seeded heights tilt opposite ways, and on
// grey texels flanking the digit stem (page x=43 and x=49) which stay
// neutral when only the seam region is seeded. Face-local u: seam face
// spans page x 0..31, number face spans page x 32..63.
const STRIP_U: Record<string, Record<string, number>> = {
  seam: { leftWall: 17.5 / 32, rightWall: 20.5 / 32, edge: 0.08 },
  number: { leftWall: 11.5 / 32, rightWall: 17.5 / 32, edge: 0.85 },
}

function measurePanel(
  pixels: Uint8ClampedArray,
  camera: THREE.Camera,
  quad: QuadDef,
): PanelMeasurement {
  const { x0, x1, y0, y1 } = fullPanelBounds(camera, quad)
  const lum = (x: number, y: number): number => {
    const index = (y * WIDTH + x) * 4
    return (
      0.2126 * (pixels[index] ?? 0) +
      0.7152 * (pixels[index + 1] ?? 0) +
      0.0722 * (pixels[index + 2] ?? 0)
    )
  }
  let sum = 0
  let count = 0
  for (let y = Math.round(y0); y < Math.round(y1); y += 1) {
    for (let x = Math.round(x0); x < Math.round(x1); x += 1) {
      if (x < 0 || y < 0 || x >= WIDTH || y >= HEIGHT) continue
      sum += lum(x, y)
      count += 1
    }
  }
  const strips: Record<string, number> = {}
  const ya = Math.round(y0 + (y1 - y0) * 0.35)
  const yb = Math.round(y0 + (y1 - y0) * 0.65)
  for (const [name, u] of Object.entries(STRIP_U[quad.id] ?? {})) {
    const xc = Math.round(x0 + (x1 - x0) * u)
    let s = 0
    let c = 0
    for (let y = ya; y < yb; y += 1) {
      for (let x = xc; x <= xc; x += 1) {
        if (x < 0 || y < 0 || x >= WIDTH || y >= HEIGHT) continue
        s += lum(x, y)
        c += 1
      }
    }
    strips[name] = c > 0 ? s / c : 0
  }
  return { mean: count > 0 ? sum / count : 0, strips }
}

// ---------------------------------------------------------------- driving

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function until(
  predicate: () => boolean,
  label: string,
  timeoutMs = 10000,
): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return
    await sleep(50)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

function query<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector)
  if (element === null) throw new Error(`Missing element: ${selector}`)
  return element
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set
  if (setter !== undefined) setter.call(input, value)
  else input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(select) as object,
    'value',
  )?.set
  try {
    if (setter !== undefined) setter.call(select, value)
    else select.value = value
  } catch {
    select.value = value
  }
  select.dispatchEvent(new Event('change', { bubbles: true }))
}

function pageTexture() {
  return bridge!.session.document.textures.find((t) => t.id === 'page-a')!
}

async function run(): Promise<{ captures: CaptureRecord[]; checks: string[]; environment: Record<string, string> }> {
  const probe = probeWebGL()
  if (!probe.available) {
    finish('skip', { reason: 'webgl-unavailable', detail: probe.detail, checks })
    throw new Error('__skip__')
  }

  const rootElement = document.getElementById('root')
  check(rootElement !== null, 'root mounted')
  createRoot(rootElement).render(<Host />)
  await until(() => bridge !== null, 'host bridge')

  const colorBefore = pageTexture().pixels.slice()
  const canvasDataset = (): DOMStringMap =>
    query<HTMLElement>('[data-texture-canvas]').dataset
  check(pageTexture().normalMap === undefined, 'no surface layer initially')
  check(canvasDataset().selectedFaceId === FRONT, 'seam face selected')

  // DOM: scope the seed to the selected region (the seam face), preview
  // with invert on, then Cancel — nothing may be published.
  setSelectValue(query<HTMLSelectElement>('select[data-height-seed-scope]'), 'face')
  await until(() => canvasDataset().heightSeedScope === 'face', 'seed scope = face')
  check(true, 'DOM seed scope set to selected region')
  query<HTMLInputElement>('input[data-height-seed-invert]').click()
  await until(
    () => canvasDataset().heightSeedInvert === 'true',
    'seed invert on',
  )
  query<HTMLButtonElement>('[data-height-seed-open]').click()
  await until(
    () => canvasDataset().heightSeedStaged === 'true',
    'seed preview staged',
  )
  check(canvasDataset().heightSeedPreviousKind === 'none', 'preview shows no previous layer')
  check(pageTexture().normalMap === undefined, 'seed preview discarded: no layer published')
  check(bytesEqual(pageTexture().pixels, colorBefore), 'seed preview left colour untouched')
  const summaryText =
    query<HTMLElement>('[data-height-seed-summary]').textContent ?? ''
  check(summaryText.includes('Source page:'), 'preview discloses source page')
  check(
    summaryText.includes('selected face "seam-face"'),
    'preview discloses overwrite scope',
  )
  check(summaryText.includes('(inverted)'), 'preview shows invert state')
  query<HTMLButtonElement>('[data-height-seed-cancel]').click()
  await until(
    () => canvasDataset().heightSeedStaged === 'false',
    'seed preview cancelled',
  )
  check(pageTexture().normalMap === undefined, 'Cancel preserved exact previous state (no layer)')

  // Invert off, stage again, Apply: only the seam region seeds.
  query<HTMLInputElement>('input[data-height-seed-invert]').click()
  await until(
    () => canvasDataset().heightSeedInvert === 'false',
    'seed invert off',
  )
  query<HTMLButtonElement>('[data-height-seed-open]').click()
  await until(
    () => canvasDataset().heightSeedStaged === 'true',
    'seed preview staged again',
  )
  query<HTMLButtonElement>('[data-height-seed-apply]').click()
  await until(
    () => pageTexture().normalMap?.kind === 'height',
    'seed applied',
  )
  await until(
    () => canvasDataset().heightSeedStaged === 'false',
    'seed preview cleared after apply',
  )
  const heights = heightPixelsOf(pageTexture())!
  check(heights[20 * TEX + SEAM_X0] === SEAM_DARK, 'seam texels seeded dark (30)')
  check(heights[20 * TEX + SEAM_X1] === SEAM_DARK, 'seam texels seeded dark (30) right')
  check(heights[20 * TEX + 17] === 190, 'seam flank seeded from grey (190)')
  check(heights[20 * TEX + 20] === 190, 'seam flank seeded from grey (190) right')
  check(heights[40 * TEX + 45] === 128, 'number stem outside scope stays neutral (128)')
  check(heights[50 * TEX + 45] === 128, 'number bar outside scope stays neutral (128)')
  check(bytesEqual(pageTexture().pixels, colorBefore), 'seed apply left colour bytes unchanged')
  check(canvasDataset().surfaceChannel === 'height', 'apply switches to height editing')
  const seededBytes = pageTexture().normalMap!.sourceBytes.slice()

  const captures: CaptureRecord[] = []
  const capture = async (id: string): Promise<CaptureRecord> => {
    await sleep(120)
    const record = bridge!.capture(id)
    captures.push(record)
    return record
  }

  // Lit comparison, light from the left (default azimuth -35), then right.
  query<HTMLButtonElement>('[data-normal-lit-toggle]').click()
  await capture('seed-left')
  setInputValue(query<HTMLInputElement>('[data-normal-lit-azimuth]'), '35')
  await capture('seed-right')
  check(true, 'captured seed-left and seed-right')

  // One undo removes the whole seed apply; redo restores it.
  query<HTMLButtonElement>('[data-harness-undo]').click()
  await capture('seed-undone')
  check(pageTexture().normalMap === undefined, 'one undo removed the seed apply')
  query<HTMLButtonElement>('[data-harness-redo]').click()
  setInputValue(query<HTMLInputElement>('[data-normal-lit-azimuth]'), '-35')
  await capture('seed-redo')
  check(
    heightPixelsOf(pageTexture())![20 * TEX + SEAM_X0] === SEAM_DARK,
    'redo restored seeded seam',
  )

  // Colour-only change on the number face: seeded height bytes stay fixed.
  bridge!.fillNumberColor()
  check(
    bytesEqual(pageTexture().normalMap!.sourceBytes, seededBytes),
    'colour change left seeded height bytes fixed',
  )
  check(
    !bytesEqual(pageTexture().pixels, colorBefore),
    'colour change updated number face colour',
  )
  await capture('color-changed')

  // Reopen through the real archive codec; height preserved, then render.
  const reopened = bridge!.reopen()
  check(reopened.heightEqual, 'reopened height bytes identical')
  check(reopened.colorEqual, 'reopened colour bytes identical')
  await capture('reopened')

  return {
    captures,
    checks,
    environment: { renderer: probe.detail },
  }
}

run()
  .then((detail) => {
    finish('pass', detail)
  })
  .catch((error: unknown) => {
    if (error instanceof Error && error.message === '__skip__') return
    finish('fail', {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      checks,
    })
  })
