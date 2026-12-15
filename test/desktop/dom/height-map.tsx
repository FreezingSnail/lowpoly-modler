/**
 * Height-painting + derived-normal WebGL harness (7t3.3).
 *
 * Mounts the real TextureCanvas (height controls wired through the same
 * session-handler factories the App uses) next to a real DocumentScene
 * WebGL canvas, then drives the real DOM controls: channel toggle,
 * height-value slider, create-height. The recessed panel (filled shape,
 * value 64) and raised border (height pencil stroke, value 220) are drawn
 * through the same session ops the App routes gestures to. Captures prove
 * the light-move reversal on BOTH structures, colour-only repaint (height
 * bytes unchanged), undo of the border stroke, and reopen preservation
 * through the real archive codec, all in lit comparison view. Ordinary
 * dithered lighting stays off; the lit view is the temporary preview.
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
import { createBoxMesh } from '../../../src/editor/primitives'
import { EditorSession } from '../../../src/editor/session'
import { fillFaceInSession } from '../../../src/paint/fillFace'
import {
  beginHeightStroke,
  createHeightSessionHandlers,
  drawHeightShapeInSession,
  heightPixelsOf,
  type PaintSurfaceChannel,
} from '../../../src/paint/heightMap'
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
const PANEL_W = 1.55
const PANEL_H = 1.15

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
  document.title = `Height map ${status}`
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

function greyTexture(
  id: string,
  ownerPartId: string,
  imported = false,
): TextureRecord {
  const pixels = new Uint8Array(TEX * TEX * 4)
  for (let index = 0; index < pixels.length; index += 4) {
    pixels[index] = GREY[0]
    pixels[index + 1] = GREY[1]
    pixels[index + 2] = GREY[2]
    pixels[index + 3] = 255
  }
  // The patterned page is an imported image so its face UVs span the whole
  // page (no 32px atlas slot window clipping the border stroke).
  return imported
    ? {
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
    : { id, ownerPartId, width: TEX, height: TEX, pixels }
}

interface PanelDef {
  id: string
  centre: [number, number]
  textureId: string
}

const PANELS: PanelDef[] = [
  { id: 'panel', centre: [-1.6, 0.4], textureId: 'page-a' },
  { id: 'plain', centre: [1.6, 0.4], textureId: 'page-plain' },
]

function panelPart(panel: PanelDef) {
  const mesh = createBoxMesh({ idPrefix: panel.id, baseColor: GREY })
  mesh.faces = mesh.faces.map((face) =>
    face.id === `${panel.id}-face-front`
      ? {
          id: face.id,
          vertexIds: face.vertexIds,
          baseColor: face.baseColor,
          textureId: panel.textureId,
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
    id: panel.id,
    name: panel.id,
    transform: {
      position: { x: panel.centre[0], y: panel.centre[1], z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: PANEL_W, y: PANEL_H, z: 0.24 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh,
  })
}

function buildDocument(): ProjectDocument {
  return createProject({
    id: 'height-map-fixture',
    name: 'Height map fixture',
    parts: PANELS.map(panelPart),
    textures: [
      greyTexture('page-a', 'panel', true),
      greyTexture('page-plain', 'plain'),
    ],
    presentation: {
      background: [24, 24, 28],
      ditheredLighting: false,
    },
  })
}

const FRONT = 'panel-face-front'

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
  drawRecess: () => void
  strokeBorder: (value: number) => void
  fillColor: () => void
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
      drawRecess: () => {
        drawHeightShapeInSession(session, {
          kind: 'filled-rectangle',
          faceId: FRONT,
          start: { x: 14, y: 14 },
          end: { x: 49, y: 49 },
          value: 64,
        })
      },
      strokeBorder: (value: number) => {
        const stroke = beginHeightStroke(session, { tool: 'pencil', value })
        const corners: Array<[number, number]> = [
          [8, 8],
          [55, 8],
          [55, 55],
          [8, 55],
          [8, 8],
        ]
        for (const [x, y] of corners) {
          stroke.addSample({ textureId: 'page-a', slot: 0, faceId: FRONT, x, y })
        }
        stroke.commit()
      },
      fillColor: () => {
        fillFaceInSession(session, FRONT, [110, 80, 190, 255])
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
    for (const panel of PANELS) {
      panels[panel.id] = measurePanel(image.data, s.camera, panel)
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
        selectedFaceId={FRONT}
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
  panel: PanelDef,
): { x0: number; x1: number; y0: number; y1: number } {
  const [cx, cy] = panel.centre
  const corners = [
    new THREE.Vector3(cx - PANEL_W / 2, cy - PANEL_H / 2, 0.12),
    new THREE.Vector3(cx + PANEL_W / 2, cy - PANEL_H / 2, 0.12),
    new THREE.Vector3(cx + PANEL_W / 2, cy + PANEL_H / 2, 0.12),
    new THREE.Vector3(cx - PANEL_W / 2, cy + PANEL_H / 2, 0.12),
  ].map((corner) => projectPx(corner, camera))
  return {
    x0: Math.min(...corners.map((c) => c.x)),
    x1: Math.max(...corners.map((c) => c.x)),
    y0: Math.min(...corners.map((c) => c.y)),
    y1: Math.max(...corners.map((c) => c.y)),
  }
}

const STRIP_U: Record<string, number> = {
  // Centred on the texel pairs whose centered differences tilt: a 1px
  // raised line tilts the texels on both sides of its rising edge.
  borderLeft: 7.5 / TEX,
  borderRight: 55.5 / TEX,
  recessLeft: 13.5 / TEX,
  recessRight: 49.5 / TEX,
  centre: 0.5,
}

function measurePanel(
  pixels: Uint8ClampedArray,
  camera: THREE.Camera,
  panel: PanelDef,
): PanelMeasurement {
  const { x0, x1, y0, y1 } = fullPanelBounds(camera, panel)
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
  for (const [name, u] of Object.entries(STRIP_U)) {
    const xc = Math.round(x0 + (x1 - x0) * u)
    let s = 0
    let c = 0
    for (let y = ya; y < yb; y += 1) {
      for (let x = xc - 1; x <= xc + 1; x += 1) {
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
  // DOM: switch to the height channel, then create the layer explicitly.
  query<HTMLButtonElement>('[data-height-channel-toggle]').click()
  await until(
    () =>
      query<HTMLElement>('[data-texture-canvas]').dataset.surfaceChannel ===
      'height',
    'height channel active',
  )
  check(true, 'DOM channel toggle activates height painting')
  query<HTMLButtonElement>('[data-height-create]').click()
  await until(
    () => pageTexture().normalMap?.kind === 'height',
    'height layer created',
  )
  check(bytesEqual(pageTexture().pixels, colorBefore), 'create left colour bytes unchanged')
  check(
    heightPixelsOf(pageTexture())!.every((v) => v === 128),
    'created layer starts neutral 128',
  )
  // DOM: set the grayscale value used for the raised border.
  setInputValue(query<HTMLInputElement>('[data-height-value-slider]'), '220')
  await until(
    () =>
      query<HTMLElement>('[data-texture-canvas]').dataset.heightValue ===
      '220',
    'height value 220',
  )
  check(true, 'DOM height value slider set to 220')

  // Draw recessed panel (filled shape 64) + raised border (pencil stroke 220).
  bridge!.drawRecess()
  bridge!.strokeBorder(220)
  const heights = heightPixelsOf(pageTexture())!
  check(heights[20 * TEX + 20] === 64, 'recessed panel interior is low (64)')
  check(heights[20 * TEX + 8] === 220, 'raised border left wall is high (220)')
  check(heights[20 * TEX + 55] === 220, 'raised border right wall is high (220)')
  check(bytesEqual(pageTexture().pixels, colorBefore), 'height drawing left colour bytes unchanged')
  const heightBytesDrawn = pageTexture().normalMap!.sourceBytes.slice()

  const captures: CaptureRecord[] = []
  const capture = async (id: string): Promise<CaptureRecord> => {
    await sleep(120)
    const record = bridge!.capture(id)
    captures.push(record)
    return record
  }

  // Lit comparison, light from the left (default azimuth -35).
  query<HTMLButtonElement>('[data-normal-lit-toggle]').click()
  await capture('lit-left')
  // Move the light to the other side: orientation must reverse.
  setInputValue(query<HTMLInputElement>('[data-normal-lit-azimuth]'), '35')
  await capture('lit-right')
  check(true, 'captured lit-left and lit-right')

  // Undo the border stroke (one gesture): recess remains, border flat.
  query<HTMLButtonElement>('[data-harness-undo]').click()
  await capture('after-undo')
  const afterUndo = heightPixelsOf(pageTexture())!
  check(afterUndo[20 * TEX + 8] === 128, 'undo removed the raised border stroke')
  check(afterUndo[20 * TEX + 20] === 64, 'undo kept the recessed panel')

  query<HTMLButtonElement>('[data-harness-redo]').click()
  await capture('lit-right-again')
  check(heightPixelsOf(pageTexture())![20 * TEX + 8] === 220, 'redo restored the border stroke')

  // Colour-only repaint: switch back to colour, fill, height bytes fixed.
  query<HTMLButtonElement>('[data-height-channel-toggle]').click()
  await until(
    () =>
      query<HTMLElement>('[data-texture-canvas]').dataset.surfaceChannel ===
      'color',
    'colour channel active',
  )
  bridge!.fillColor()
  check(
    bytesEqual(pageTexture().normalMap!.sourceBytes, heightBytesDrawn),
    'colour repaint left height bytes unchanged',
  )
  check(
    !bytesEqual(pageTexture().pixels, colorBefore),
    'colour repaint changed colour bytes',
  )
  await capture('color-repainted')

  query<HTMLButtonElement>('[data-harness-undo]').click()
  await sleep(80)
  check(
    bytesEqual(pageTexture().pixels, colorBefore),
    'undoing the colour fill restored colour',
  )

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
