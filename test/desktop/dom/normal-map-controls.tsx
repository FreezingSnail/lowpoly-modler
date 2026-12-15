/**
 * Shared-page controls + lit-comparison WebGL harness (7t3.2).
 *
 * Mounts the real TextureCanvas (normal controls wired through the same
 * createNormalMapSessionHandlers factory the App uses) next to a real
 * DocumentScene WebGL canvas, then drives the actual DOM controls:
 * staged import cancel/apply, referenced-parts disclosure, strength
 * 0 / fractional / 2, flat/lit toggle, movable comparison light,
 * switching the active page to a same-colour page with the reversed
 * normal, replacing the shared page's source and undoing it.
 *
 * Panels: Alpha+Beta share page-a (ridge-x); Gamma uses page-b with
 * identical colour pixels but the reversed ridge; Plain has no normal
 * layer; UnlitPanel is an unlit face on page-a. Ordinary dithered
 * lighting is OFF in the scene; the lit view is the temporary
 * continuous-light comparison only.
 */
import * as THREE from 'three'
import { encode as encodePng } from 'fast-png'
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
import {
  assignNormalMap,
  createNormalMapSessionHandlers,
} from '../../../src/paint/normalMap'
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
  document.title = `Normal controls ${status}`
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

/** Ridge PNG: reversed=true swaps the two slopes (page-b control). */
function ridgeNormalPng(reversed: boolean): Uint8Array {
  const data = new Uint8Array(TEX * TEX * 3)
  for (let y = 0; y < TEX; y += 1) {
    for (let x = 0; x < TEX; x += 1) {
      const offset = (y * TEX + x) * 3
      const leftSlope = reversed ? x >= TEX / 2 : x < TEX / 2
      data[offset] = leftSlope ? 37 : 218
      data[offset + 1] = 128
      data[offset + 2] = 218
    }
  }
  return encodePng({ width: TEX, height: TEX, data, channels: 3, depth: 8 })
}

function neutralNormalPng(): Uint8Array {
  const data = new Uint8Array(TEX * TEX * 3)
  for (let offset = 0; offset < data.length; offset += 3) {
    data[offset] = 128
    data[offset + 1] = 128
    data[offset + 2] = 255
  }
  return encodePng({ width: TEX, height: TEX, data, channels: 3, depth: 8 })
}

interface PanelDef {
  id: string
  centre: [number, number]
  textureId: string
  unlit?: boolean
}

const PANELS: PanelDef[] = [
  { id: 'alpha', centre: [-2.0, 0.95], textureId: 'page-a' },
  { id: 'beta', centre: [0, 0.95], textureId: 'page-a' },
  { id: 'plain', centre: [2.0, 0.95], textureId: 'page-plain' },
  { id: 'gamma', centre: [-2.0, -0.95], textureId: 'page-b' },
  { id: 'unlit', centre: [0, -0.95], textureId: 'page-a', unlit: true },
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
          ...(panel.unlit === true ? { unlit: true as const } : {}),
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
    name: panel.id === 'alpha' ? 'Alpha' : panel.id === 'beta' ? 'Beta' : panel.id,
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
  const doc = createProject({
    id: 'normal-controls-fixture',
    name: 'Normal controls fixture',
    parts: PANELS.map(panelPart),
    textures: [
      greyTexture('page-a', 'alpha'),
      greyTexture('page-b', 'gamma'),
      greyTexture('page-plain', 'plain'),
    ],
    presentation: {
      background: [24, 24, 28],
      ditheredLighting: false,
    },
  })
  // Page-b (identical colour) starts with the reversed ridge.
  return assignNormalMap(doc, 'page-b', ridgeNormalPng(true))
}

// ---------------------------------------------------------------- host

interface HostBridge {
  session: EditorSession
  capture: (id: string) => CaptureRecord
  setLit: (enabled: boolean) => void
  setLight: (azimuth: number) => void
}

interface PanelMeasurement {
  alongX: [number, number]
  mean: number
}

interface CaptureRecord {
  id: string
  dataUrl: string
  panels: Record<string, PanelMeasurement>
}

let bridge: HostBridge | null = null

function Host(): React.JSX.Element {
  const session = useMemo(() => new EditorSession(buildDocument()), [])
  const [doc, setDoc] = useState<ProjectDocument>(session.document)
  const [partId, setPartId] = useState<string>('alpha')
  const [lit, setLit] = useState(false)
  const [azimuth, setAzimuth] = useState(-35)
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
      setLit: (enabled) => setLit(enabled),
      setLight: (next) => setAzimuth(next),
    }
    return () => {
      renderer.dispose()
      renderer.domElement.remove()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Sync committed doc, then re-apply the lit-comparison preview rig.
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
    s.documentScene.setLightingFrame(s.camera, HEIGHT)
    s.renderer.render(s.scene, s.camera)
    s.sampleContext.drawImage(s.renderer.domElement, 0, 0, WIDTH, HEIGHT)
    const image = s.sampleContext.getImageData(0, 0, WIDTH, HEIGHT)
    const panels: Record<string, PanelMeasurement> = {}
    for (const panel of PANELS) {
      panels[panel.id] = {
        alongX: [
          sampleHalf(image.data, s.camera, panel, 'first'),
          sampleHalf(image.data, s.camera, panel, 'second'),
        ],
        mean: samplePanelMean(image.data, s.camera, panel),
      }
    }
    return { id, dataUrl: s.renderer.domElement.toDataURL('image/png'), panels }
  }

  const handlers = createNormalMapSessionHandlers(session, () => ({
    hiddenPartIds: new Set<string>(),
    lockedPartIds: new Set<string>(),
  }))

  return (
    <div>
      <div ref={glHostRef} data-gl-host="" />
      <div>
        <button
          type="button"
          data-switch-part="alpha"
          onClick={() => setPartId('alpha')}
        >
          Alpha (page-a)
        </button>
        <button
          type="button"
          data-switch-part="gamma"
          onClick={() => setPartId('gamma')}
        >
          Gamma (page-b)
        </button>
        <button
          type="button"
          data-harness-undo=""
          onClick={() => session.undo()}
        >
          Undo
        </button>
        <button
          type="button"
          data-harness-redo=""
          onClick={() => session.redo()}
        >
          Redo
        </button>
        <span data-harness-lit-state={lit ? 'true' : 'false'} />
      </div>
      <TextureCanvas
        document={doc}
        partId={partId}
        selectedFaceId={null}
        tool="pencil"
        onPaintStart={() => undefined}
        onPaintSample={() => undefined}
        onPaintEnd={() => undefined}
        onPaintCancel={() => undefined}
        {...handlers}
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

function panelBounds(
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
  const minX = Math.min(...corners.map((c) => c.x))
  const maxX = Math.max(...corners.map((c) => c.x))
  const minY = Math.min(...corners.map((c) => c.y))
  const maxY = Math.max(...corners.map((c) => c.y))
  const insetX = (maxX - minX) * 0.25
  const insetY = (maxY - minY) * 0.25
  return {
    x0: minX + insetX,
    x1: maxX - insetX,
    y0: minY + insetY,
    y1: maxY - insetY,
  }
}

function sampleHalf(
  pixels: Uint8ClampedArray,
  camera: THREE.Camera,
  panel: PanelDef,
  half: 'first' | 'second',
): number {
  const { x0, x1, y0, y1 } = panelBounds(camera, panel)
  const mid = (x0 + x1) / 2
  const xa = half === 'first' ? x0 : mid
  const xb = half === 'first' ? mid : x1
  let sum = 0
  let count = 0
  for (let y = Math.round(y0); y < Math.round(y1); y += 1) {
    for (let x = Math.round(xa); x < Math.round(xb); x += 1) {
      if (x < 0 || y < 0 || x >= WIDTH || y >= HEIGHT) continue
      const index = (y * WIDTH + x) * 4
      sum +=
        0.2126 * pixels[index]! +
        0.7152 * pixels[index + 1]! +
        0.0722 * pixels[index + 2]!
      count += 1
    }
  }
  return count > 0 ? sum / count : 0
}

function samplePanelMean(
  pixels: Uint8ClampedArray,
  camera: THREE.Camera,
  panel: PanelDef,
): number {
  return (
    (sampleHalf(pixels, camera, panel, 'first') +
      sampleHalf(pixels, camera, panel, 'second')) /
    2
  )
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

async function stageFile(bytes: Uint8Array, name: string): Promise<void> {
  const input = query<HTMLInputElement>('[data-normal-map-input]')
  const transfer = new DataTransfer()
  transfer.items.add(new File([bytes.slice()], name, { type: 'image/png' }))
  input.files = transfer.files
  input.dispatchEvent(new Event('change', { bubbles: true }))
  await until(
    () => document.querySelector('[data-normal-map-staged-bar]') !== null,
    `staged bar for ${name}`,
  )
}

async function run(): Promise<{
  captures: CaptureRecord[]
  environment: Record<string, string>
  checks: string[]
}> {
  const probe = probeWebGL()
  if (!probe.available) {
    finish('skip', { reason: 'webgl-unavailable', detail: probe.detail, checks })
    throw new Error('__skip__')
  }

  const rootElement = document.getElementById('root')
  check(rootElement !== null, 'root element present')
  createRoot(rootElement!).render(<Host />)

  await until(() => bridge !== null, 'host bridge ready')
  await until(
    () => document.querySelector('[data-normal-map-controls]') !== null,
    'normal controls mounted',
  )
  const session = bridge!.session
  await sleep(150)

  // Shared-page disclosure before editing.
  const referencedText =
    query('[data-normal-map-referenced-parts]').textContent ?? ''
  check(
    referencedText.includes('Alpha') && referencedText.includes('Beta'),
    `referenced parts disclosed: ${referencedText}`,
  )
  check(
    query('[data-texture-canvas]').getAttribute('data-normal-map-shared') ===
      'true',
    'page-a flagged shared',
  )

  // Cancel: stage then cancel — revision/history untouched.
  const revisionBeforeCancel = session.revision
  await stageFile(ridgeNormalPng(false), 'ridge.png')
  query<HTMLButtonElement>('[data-normal-map-cancel]').click()
  await until(
    () => document.querySelector('[data-normal-map-staged-bar]') === null,
    'staged bar cleared after cancel',
  )
  check(session.revision === revisionBeforeCancel, 'cancel kept revision')
  check(
    session.document.textures.find((t) => t.id === 'page-a')!.normalMap ===
      undefined,
    'cancel left page-a without a normal layer',
  )

  // Apply the ridge to the shared page.
  await stageFile(ridgeNormalPng(false), 'ridge.png')
  query<HTMLButtonElement>('[data-normal-map-apply]').click()
  await until(
    () =>
      (query('[data-normal-map-state]').textContent ?? '').includes('Normal on'),
    'normal applied',
  )
  check(session.canUndo, 'apply is undoable')
  const appliedBytes = session.document.textures
    .find((t) => t.id === 'page-a')!
    .normalMap!.sourceBytes

  const captures: CaptureRecord[] = []
  const capture = async (id: string): Promise<CaptureRecord> => {
    await sleep(120)
    const record = bridge!.capture(id)
    captures.push(record)
    return record
  }

  // Ordinary view (dither off, lit comparison off): relief invisible.
  const flat = await capture('flat-off')
  check(
    Math.abs(flat.panels.alpha!.alongX[0] - flat.panels.alpha!.alongX[1]) <= 6,
    `ordinary dither-off view is flat (${flat.panels.alpha!.alongX.join(' vs ')})`,
  )

  // Lit comparison on: relief appears, shared panels agree, page-b flips.
  query<HTMLButtonElement>('[data-normal-lit-toggle]').click()
  await until(
    () =>
      query('[data-normal-lit-toggle]').textContent?.includes('Flat view') ===
      true,
    'lit view on',
  )
  const litLeft = await capture('lit-left')
  check(
    litLeft.panels.alpha!.alongX[0] > litLeft.panels.alpha!.alongX[1] + 8,
    `lit alpha left-bright (${litLeft.panels.alpha!.alongX.join(' vs ')})`,
  )
  check(
    litLeft.panels.beta!.alongX[0] > litLeft.panels.beta!.alongX[1] + 8,
    'shared beta shows the same page-a relief',
  )
  check(
    litLeft.panels.gamma!.alongX[1] > litLeft.panels.gamma!.alongX[0] + 8,
    'page-b reversed ridge flips under same light',
  )

  // Movable light: azimuth slider to +35 reverses the bright side.
  const azimuth = query<HTMLInputElement>('[data-normal-lit-azimuth]')
  setInputValue(azimuth, '35')
  await sleep(150)
  const litRight = await capture('lit-right')
  check(
    litRight.panels.alpha!.alongX[1] > litRight.panels.alpha!.alongX[0] + 8,
    `moved light reverses alpha (${litRight.panels.alpha!.alongX.join(' vs ')})`,
  )
  bridge!.setLight(-35)
  await sleep(150)

  // Unrelated parts keep their own lighting across views.
  for (const [label, record] of [
    ['lit-left', litLeft],
    ['lit-right', litRight],
  ] as const) {
    check(
      Math.abs(record.panels.plain!.mean - litLeft.panels.plain!.mean) <= 6,
      `plain panel unchanged in ${label}`,
    )
    check(
      Math.abs(record.panels.unlit!.mean - litLeft.panels.unlit!.mean) <= 6 &&
        Math.abs(
          record.panels.unlit!.alongX[0] - record.panels.unlit!.alongX[1],
        ) <= 6,
      `unlit panel unchanged/flat in ${label}`,
    )
  }

  // Strength: 0 renders flat (data kept), 0.5 partial, 2 strong.
  const strengthInput = query<HTMLInputElement>(
    '[data-normal-map-strength-input]',
  )
  const setStrength = async (value: string): Promise<void> => {
    setInputValue(strengthInput, value)
    await sleep(60)
    strengthInput.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    )
    await sleep(60)
    strengthInput.blur()
    strengthInput.dispatchEvent(
      new FocusEvent('focusout', { bubbles: true }),
    )
    await sleep(120)
  }
  await setStrength('0')
  const strengthError =
    document.querySelector('[data-normal-map-error]')?.textContent ?? ''
  const strengthState =
    document.querySelector('[data-normal-map-state]')?.textContent ?? ''
  check(
    strengthState.includes('strength 0'),
    `strength 0 committed (state: ${strengthState}; error: ${strengthError})`,
  )
  const litZero = await capture('lit-strength-0')
  check(
    Math.abs(
      litZero.panels.alpha!.alongX[0] - litZero.panels.alpha!.alongX[1],
    ) <= 6,
    `strength 0 is flat in lit view (${litZero.panels.alpha!.alongX.join(' vs ')})`,
  )
  check(
    session.document.textures.find((t) => t.id === 'page-a')!.normalMap!
      .strength === 0,
    'strength 0 committed, layer kept',
  )
  await setStrength('0.5')
  const litHalf = await capture('lit-strength-05')
  await setStrength('2')
  const litStrong = await capture('lit-strength-2')
  const contrast = (record: CaptureRecord): number =>
    Math.abs(record.panels.alpha!.alongX[0] - record.panels.alpha!.alongX[1])
  check(contrast(litStrong) > contrast(litHalf), 'strength 2 > 0.5 contrast')
  check(contrast(litHalf) > contrast(litZero), 'strength 0.5 > 0 contrast')
  await setStrength('1')

  // Disable vs delete: disable keeps bytes.
  query<HTMLButtonElement>('[data-normal-map-enabled-toggle]').click()
  await until(
    () =>
      (query('[data-normal-map-state]').textContent ?? '').includes('Normal off'),
    'normal disabled',
  )
  check(
    session.document.textures.find((t) => t.id === 'page-a')!.normalMap!
      .sourceBytes.length > 0,
    'disable kept source bytes',
  )
  query<HTMLButtonElement>('[data-normal-map-enabled-toggle]').click()
  await until(
    () =>
      (query('[data-normal-map-state]').textContent ?? '').includes('Normal on'),
    'normal re-enabled',
  )

  // Switch shared pages: Gamma shows page-b and its reversed normal.
  query<HTMLButtonElement>('[data-switch-part="gamma"]').click()
  await until(
    () =>
      (query('[data-normal-map-state]').textContent ?? '').includes('Normal on'),
    'page-b active',
  )
  const referencedB =
    query('[data-normal-map-referenced-parts]').textContent ?? ''
  check(referencedB.includes('gamma'), `page-b referenced parts: ${referencedB}`)
  query<HTMLButtonElement>('[data-switch-part="alpha"]').click()
  await until(
    () =>
      query('[data-texture-canvas]').getAttribute('data-texture-id') ===
      'page-a',
    'back on page-a',
  )

  // Replace with a neutral source, then undo the replacement.
  await stageFile(neutralNormalPng(), 'neutral.png')
  query<HTMLButtonElement>('[data-normal-map-apply]').click()
  await until(
    () =>
      !session.document.textures
        .find((t) => t.id === 'page-a')!
        .normalMap!.sourceBytes.every((byte, index) => byte === appliedBytes[index]),
    'neutral replacement applied',
  )
  const replaced = await capture('replaced-neutral')
  check(
    Math.abs(
      replaced.panels.alpha!.alongX[0] - replaced.panels.alpha!.alongX[1],
    ) <= 8,
    'neutral replacement renders flat under lit view',
  )
  query<HTMLButtonElement>('[data-harness-undo]').click()
  await until(
    () =>
      session.document.textures
        .find((t) => t.id === 'page-a')!
        .normalMap!.sourceBytes.every(
          (byte, index) => byte === appliedBytes[index],
        ),
    'undo restored ridge bytes',
  )
  const afterUndo = await capture('after-undo')
  check(
    afterUndo.panels.alpha!.alongX[0] > afterUndo.panels.alpha!.alongX[1] + 8,
    `undo restored ridge relief (${afterUndo.panels.alpha!.alongX.join(' vs ')})`,
  )

  // Flat view again: ordinary appearance restored.
  query<HTMLButtonElement>('[data-normal-lit-toggle]').click()
  await until(
    () =>
      query('[data-normal-lit-toggle]').textContent?.includes('Lit view') ===
      true,
    'lit view off',
  )
  const flatAgain = await capture('flat-again')
  check(
    Math.abs(
      flatAgain.panels.alpha!.alongX[0] - flatAgain.panels.alpha!.alongX[1],
    ) <= 6,
    'returning to flat view restores ordinary appearance',
  )

  return { captures, environment: { webgl: probe.detail }, checks }
}

run()
  .then((result) => {
    finish('pass', result)
  })
  .catch((error) => {
    if (error instanceof Error && error.message === '__skip__') return
    finish('fail', {
      error: error instanceof Error ? error.message : String(error),
      checks,
    })
    throw error
  })
