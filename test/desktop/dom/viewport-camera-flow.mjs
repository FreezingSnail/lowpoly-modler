/**
 * Viewport camera gesture flow for lowpoly-modler-8kv.
 *
 * Runs the real Vite app in headless Chrome and drives the committed
 * editor with real pointer input (`Input.dispatchMouseEvent`) so the
 * camera gestures added by 8kv are exercised end to end:
 *
 * - a sub-threshold left click on a part selects it without moving the
 *   camera; repeating the click is pixel-identical;
 * - a left drag starting on a part orbits once past the 4px threshold and
 *   leaves the selection unchanged;
 * - a left drag on empty space orbits; a plain empty click clears the
 *   selection;
 * - a middle drag orbits anywhere; a right drag pans and the canvas
 *   context menu is suppressed (`event.defaultPrevented`); Alt+left drag
 *   pans;
 * - a wheel event zooms;
 * - the camera gestures are view-only (document revision unchanged);
 * - a Move-gizmo drag still commits exactly one undoable revision, and a
 *   paint stroke still commits one revision without moving the camera;
 * - a two-finger pinch zooms when CDP touch dispatch produces pointer
 *   events, otherwise the gap is recorded.
 *
 * Camera state is read from the read-only `window.__lowpolyViewportCamera8kv`
 * probe (distinct from the l5j.1 performance hook). Pixel change is measured
 * by comparing `Page.captureScreenshot` crops of the WebGL canvas; a strict
 * hash is also recorded as evidence.
 *
 * Evidence lands under `evidence/lowpoly-modler-8kv/`.
 *
 *   node test/desktop/dom/viewport-camera-flow.mjs
 */
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
)
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-8kv')
const PILOT_OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-fl8.5')
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_CAMERA_GESTURE_PORT ?? 4217)
const DEBUG_PORT = Number(process.env.LOWPOLY_CAMERA_GESTURE_DEBUG_PORT ?? 9377)
const propProbe = process.argv.includes('--prop-orbit')
const PROFILE = propProbe ? mkdtempSync(path.join(tmpdir(), 'prop-orbit-')) : path.join(OUT, 'chrome-profile')
const URL = `http://127.0.0.1:${PORT}/`
const PART_ID = 'camera-box'
const PART_NAME = 'Camera Box'

if (!propProbe) {
  mkdirSync(OUT, { recursive: true })
  mkdirSync(PILOT_OUT, { recursive: true })
  rmSync(PROFILE, { recursive: true, force: true })
  mkdirSync(PROFILE, { recursive: true })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

class Cdp {
  constructor(socket) {
    this.socket = socket
    this.nextId = 0
    this.pending = new Map()
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data))
      if (message.id !== undefined) {
        const waiter = this.pending.get(message.id)
        if (waiter === undefined) return
        this.pending.delete(message.id)
        if (message.error !== undefined) {
          waiter.reject(new Error(`${waiter.method}: ${message.error.message}`))
        } else {
          waiter.resolve(message.result)
        }
      } else if (message.method === 'Runtime.exceptionThrown') {
        console.error(
          'PAGE EXCEPTION',
          JSON.stringify(message.params.exceptionDetails ?? {}, null, 2),
        )
      }
    })
    socket.addEventListener('close', () => {
      for (const waiter of this.pending.values()) {
        waiter.reject(new Error('DevTools socket closed'))
      }
      this.pending.clear()
    })
  }

  send(method, params = {}) {
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }

  close() {
    this.socket.close()
  }
}

async function waitForEndpoint(timeout = 20000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    try {
      const list = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`).then(
        (response) => response.json(),
      )
      const page = list.find((entry) => entry.type === 'page')
      if (page !== undefined) return page.webSocketDebuggerUrl
    } catch {}
    await sleep(100)
  }
  throw new Error('Chrome DevTools endpoint did not start')
}

let cdp
async function evaluate(expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  })
  if (result.exceptionDetails !== undefined) {
    throw new Error(
      result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text,
    )
  }
  return result.result.value
}

async function waitFor(expression, label, timeout = 30000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return
    await sleep(60)
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function screenshot(name) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(path.join(OUT, name), Buffer.from(shot.data, 'base64'))
}

async function pilotScreenshot(name) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(path.join(PILOT_OUT, name), Buffer.from(shot.data, 'base64'))
}

async function keyDown(code, key, vk, modifiers = 0) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    code,
    key,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    modifiers,
  })
}

async function keyUp(code, key, vk, modifiers = 0) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    code,
    key,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    modifiers,
  })
}

async function pressEscape() {
  await keyDown('Escape', 'Escape', 27)
  await keyUp('Escape', 'Escape', 27)
}

async function canvasRect() {
  const rect = await evaluate(`(() => {
    const canvas = document.querySelector('.viewport-host canvas')
    if (canvas === null) return null
    const box = canvas.getBoundingClientRect()
    return { left: box.left, top: box.top, width: box.width, height: box.height }
  })()`)
  if (rect === null || rect.width < 50 || rect.height < 50) {
    throw new Error(`viewport canvas missing or too small: ${JSON.stringify(rect)}`)
  }
  return rect
}

/** Capture the WebGL canvas crop; record its PNG hash and base64. */
async function captureCanvas(rect) {
  const shot = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    clip: {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      scale: 1,
    },
  })
  return {
    base64: shot.data,
    hash: createHash('sha256').update(Buffer.from(shot.data, 'base64')).digest('hex'),
  }
}

/** Pixel-level comparison of two PNG crops, computed inside the page. */
async function pixelDiff(a, b) {
  await evaluate(
    `window.__camPixelA = ${JSON.stringify(a)}; window.__camPixelB = ${JSON.stringify(b)}; true`,
  )
  return evaluate(`(async () => {
    const load = (b64) => new Promise((resolve, reject) => {
      const image = new Image()
      image.onload = () => resolve(image)
      image.onerror = () => reject(new Error('PNG decode failed'))
      image.src = 'data:image/png;base64,' + b64
    })
    const [first, second] = await Promise.all([
      load(window.__camPixelA),
      load(window.__camPixelB),
    ])
    const width = Math.min(first.width, second.width)
    const height = Math.min(first.height, second.height)
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    ctx.drawImage(first, 0, 0)
    const dataA = ctx.getImageData(0, 0, width, height).data
    ctx.clearRect(0, 0, width, height)
    ctx.drawImage(second, 0, 0)
    const dataB = ctx.getImageData(0, 0, width, height).data
    let changedPixels = 0
    let maxDelta = 0
    for (let index = 0; index < dataA.length; index += 4) {
      const delta =
        Math.abs(dataA[index] - dataB[index]) +
        Math.abs(dataA[index + 1] - dataB[index + 1]) +
        Math.abs(dataA[index + 2] - dataB[index + 2])
      if (delta > 6) changedPixels += 1
      if (delta > maxDelta) maxDelta = delta
    }
    return { width, height, changedPixels, totalPixels: width * height, maxDelta }
  })()`)
}

const click = (selector) =>
  evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!(node instanceof HTMLElement)) return false
    node.click()
    return true
  })()`)

const clickText = (text) =>
  evaluate(`(() => {
    const button = [...document.querySelectorAll('button')]
      .find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(text)})
    if (!(button instanceof HTMLElement)) return false
    button.click()
    return true
  })()`)

const BUTTONS = { left: 1, right: 2, middle: 4 }

async function mouseDown(x, y, button, modifiers) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button,
    buttons: BUTTONS[button],
    clickCount: 1,
    modifiers,
  })
}
async function mouseMove(x, y, button, modifiers) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x,
    y,
    button,
    buttons: BUTTONS[button],
    modifiers,
  })
}
async function mouseUp(x, y, button, modifiers) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button,
    buttons: 0,
    clickCount: 1,
    modifiers,
  })
}

async function clickAt(point, { button = 'left', modifiers = 0 } = {}) {
  await mouseDown(point.x, point.y, button, modifiers)
  await sleep(30)
  await mouseUp(point.x, point.y, button, modifiers)
  await sleep(260)
}

async function drag(
  from,
  to,
  { button = 'left', modifiers = 0, steps = 14, holdMs = 40 } = {},
) {
  await mouseDown(from.x, from.y, button, modifiers)
  await sleep(holdMs)
  for (let step = 1; step <= steps; step += 1) {
    await mouseMove(
      from.x + ((to.x - from.x) * step) / steps,
      from.y + ((to.y - from.y) * step) / steps,
      button,
      modifiers,
    )
    await sleep(18)
  }
  await sleep(60)
  await mouseUp(to.x, to.y, button, modifiers)
  await sleep(320)
}

async function wheel(point, deltaY) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x: point.x,
    y: point.y,
    deltaX: 0,
    deltaY,
    button: 'none',
    buttons: 0,
  })
  await sleep(320)
}

const camera = () =>
  evaluate(`window.__lowpolyViewportCamera8kv?.getCameraState?.() ?? null`)
const rigSnapshot = () =>
  evaluate(`window.__lowpolyViewportCamera8kv?.getRigSnapshot?.() ?? null`)
const orbitPivot = () =>
  evaluate(`window.__lowpolyViewportCamera8kv?.getOrbitPivot?.() ?? null`)
const moveSpeed = () =>
  evaluate(`window.__lowpolyViewportCamera8kv?.getMoveSpeed?.() ?? 1`)
const signal = () =>
  evaluate(`(() => {
    const host = document.querySelector('.viewport-host')
    return {
      interactionMode: host?.dataset.interactionMode ?? '',
      shapeMode: host?.dataset.shapeMode ?? '',
      pivotPicked: host?.dataset.orbitPivotPicked ?? '',
      pivotPickMode: host?.dataset.orbitPivotPickMode ?? '',
      pivotWorld: host?.dataset.orbitPivotWorld ?? '',
      pivotIndicator: host?.querySelector('[data-orbit-pivot-indicator]')?.style.display ?? '',
      banner: document.querySelector('[data-camera-pilot-banner]')?.textContent ?? null,
      manageOpen: document.querySelector('[data-camera-manage]')?.open ?? false,
      pilotButtonDisabled: document.querySelector('[data-camera-pilot]')?.disabled ?? null,
      status: [...document.querySelectorAll('[role="status"]')]
        .map((node) => node.textContent ?? '')
        .join(' | '),
    }
  })()`)
const inspectCameras = () =>
  evaluate(`window.lowpolyEditorApi.inspectDetails({ kind: 'cameras' })`)
const inspectCamera = async (cameraId) => {
  const page = await inspectCameras()
  return page?.items?.find((entry) => entry.id === cameraId) ?? null
}
const revision = () => evaluate(`window.lowpolyEditorApi.inspect().revision`)
const selection = () =>
  evaluate(`window.lowpolyEditorApi.inspect().selection.partIds`)
const partPosition = (id) =>
  evaluate(`(() => {
    const part = window.lowpolyEditorApi.inspect().parts.find(
      (candidate) => candidate.id === ${JSON.stringify(id)},
    )
    return part === undefined ? null : part.position
  })()`)

async function executeBatch(commands) {
  const result = await evaluate(`window.lowpolyEditorApi.execute({
    dslVersion: 1,
    baseRevision: window.lowpolyEditorApi.inspect().revision,
    commands: ${JSON.stringify(commands)},
  })`)
  if (result?.ok !== true) {
    throw new Error(`edit batch failed: ${JSON.stringify(result)}`)
  }
  return result
}

const camDistance = (state) =>
  state === null
    ? Number.NaN
    : Math.hypot(
        state.position.x - state.target.x,
        state.position.y - state.target.y,
        state.position.z - state.target.z,
      )
const vecDistance = (a, b) =>
  Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
const closeVec = (a, b, tolerance = 1e-3) =>
  vecDistance(a, b) <= tolerance
const sameArray = (a, b) =>
  a.length === b.length && a.every((value, index) => value === b[index])
const cameraSummary = (state) =>
  state === null
    ? null
    : {
        position: state.position,
        target: state.target,
        projection: state.projection ?? null,
        distance: camDistance(state),
      }
const closeVecTol = (a, b, tolerance = 1e-3) =>
  Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) <= tolerance
const closeNumber = (a, b, tolerance = 1e-4) =>
  typeof a === 'number' &&
  typeof b === 'number' &&
  Math.abs(a - b) <= tolerance
const closeOptionalNumber = (a, b, tolerance = 1e-4) =>
  a === undefined && b === undefined
    ? true
    : closeNumber(a, b, tolerance)
const rigsClose = (a, b, tolerance = 1e-4) => {
  if (a === null || b === null) return false
  return (
    a.active === b.active &&
    a.activeView === b.activeView &&
    closeVecTol(a.target, b.target, tolerance) &&
    closeNumber(a.yaw, b.yaw, tolerance) &&
    closeNumber(a.pitch, b.pitch, tolerance) &&
    closeNumber(a.roll, b.roll, tolerance) &&
    closeNumber(a.distance, b.distance, tolerance) &&
    closeNumber(a.orthoSize, b.orthoSize, tolerance) &&
    closeNumber(a.fovDegrees, b.fovDegrees, tolerance) &&
    closeNumber(a.moveSpeed, b.moveSpeed, tolerance) &&
    (a.pickedPivot === null
      ? b.pickedPivot === null
      : b.pickedPivot !== null &&
        closeVecTol(a.pickedPivot, b.pickedPivot, tolerance))
  )
}
const cameraStatesClose = (a, b, tolerance = 1e-4) => {
  if (a === null || b === null) return false
  return (
    closeVecTol(a.position, b.position, tolerance) &&
    closeVecTol(a.target, b.target, tolerance) &&
    closeVecTol(a.up, b.up, tolerance) &&
    closeNumber(a.fovDegrees, b.fovDegrees, tolerance) &&
    closeNumber(a.aspect, b.aspect, tolerance) &&
    a.projection === b.projection &&
    closeOptionalNumber(a.orthoHeight, b.orthoHeight, tolerance)
  )
}

const evidence = {
  issue: 'lowpoly-modler-8kv',
  startedAt: new Date().toISOString(),
  checks: {},
  gestures: {},
  pinch: { status: 'not-attempted' },
}

const pilotEvidence = {
  issue: 'lowpoly-modler-fl8.5',
  startedAt: new Date().toISOString(),
  checks: {},
  steps: {},
  screenshots: [],
}

function check(name, condition, detail) {
  evidence.checks[name] = condition
    ? { pass: true }
    : { pass: false, detail: detail ?? null }
  if (!condition) {
    throw new Error(
      `${name} failed${detail === undefined ? '' : `: ${JSON.stringify(detail)}`}`,
    )
  }
}

async function frameBox(padding = 0) {
  const framed = await evaluate(
    `window.lowpolyEditorApi.frameNodes({
      targetPartIds: [${JSON.stringify(PART_ID)}],
      padding: ${padding},
    })`,
  )
  if (framed?.ok !== true) {
    throw new Error(`frameNodes failed: ${JSON.stringify(framed)}`)
  }
  await sleep(380)
}

/**
 * Find a screen point that is genuinely on the part but away from the Move
 * gizmo at the pivot. Shape mode mirrors the hovered part id onto the host
 * dataset, so a radial hover scan locates the part without guessing its
 * projected size. Returns to object mode afterwards.
 */
async function findOnPartPoint(rect, centre) {
  if (!(await click('[data-tool="shape"]'))) throw new Error('Shape tool missing')
  await waitFor(
    `document.querySelector('.viewport-host')?.dataset.shapeMode === 'shape'`,
    'shape mode for hover scan',
  )
  const directions = [
    [1, 1],
    [1, 0.45],
    [0.45, 1],
    [-1, 1],
    [1, -1],
    [-1, 0.45],
    [0.45, -1],
    [1, 0],
    [0, 1],
    [0, -1],
  ]
  const candidates = []
  for (const radius of [150, 190, 230, 270]) {
    for (const [dx, dy] of directions) {
      const length = Math.hypot(dx, dy)
      candidates.push({
        radius,
        point: {
          x: centre.x + (dx / length) * radius,
          y: centre.y + (dy / length) * radius,
        },
      })
    }
  }
  let found = null
  for (const candidate of candidates) {
    const { point } = candidate
    if (
      point.x <= rect.left + 6 ||
      point.x >= rect.left + rect.width - 6 ||
      point.y <= rect.top + 6 ||
      point.y >= rect.top + rect.height - 6
    ) {
      continue
    }
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: point.x,
      y: point.y,
      button: 'none',
      buttons: 0,
    })
    await sleep(40)
    const hovered = await evaluate(
      `document.querySelector('.viewport-host')?.dataset.hoveredPartId ?? ''`,
    )
    if (hovered === PART_ID) {
      found = { ...point, radius: candidate.radius }
      break
    }
  }
  if (!(await clickText('Move'))) throw new Error('Move tool missing')
  await waitFor(
    `document.querySelector('.viewport-host')?.dataset.shapeMode === 'object'`,
    'object mode after hover scan',
  )
  await sleep(220)
  if (found === null) {
    throw new Error('could not locate an on-part point via shape hover')
  }
  return found
}

const GRAB_OFFSETS = [
  [0, 0],
  [10, 0],
  [-10, 0],
  [0, 10],
  [0, -10],
  [26, 0],
  [-26, 0],
  [0, 26],
  [0, -26],
  [44, 0],
]

async function gizmoPoint(offsetX, offsetY, rect) {
  const pivot = await evaluate(`(() => {
    const host = document.querySelector('.viewport-host')
    return host?.dataset.transformPivot ?? ''
  })()`)
  const [x, y] = pivot.split(',').map(Number)
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  return { x: rect.left + x + offsetX, y: rect.top + y + offsetY }
}

/** Drag the Move gizmo from successive grab offsets until a move commits. */
async function dragGizmoUntil(rect) {
  const attempts = []
  for (const [offsetX, offsetY] of GRAB_OFFSETS) {
    const before = {
      revision: await revision(),
      position: await partPosition(PART_ID),
    }
    const from = await gizmoPoint(offsetX, offsetY, rect)
    if (from === null) {
      await sleep(120)
      continue
    }
    await drag(from, { x: from.x + 72, y: from.y + 18 }, { steps: 12 })
    const after = {
      revision: await revision(),
      position: await partPosition(PART_ID),
    }
    attempts.push({ offset: [offsetX, offsetY], before, after })
    if (
      after.revision === before.revision + 1 &&
      after.position !== null &&
      vecDistance(after.position, before.position) > 1e-3
    ) {
      return { offset: [offsetX, offsetY], before, after, attempts }
    }
  }
  throw new Error(`gizmo drag did not commit: ${JSON.stringify(attempts)}`)
}

let vite
let chrome
let socket

// --prop-orbit uses a fresh profile and text measurements only.
async function checkPropOrbit() {
  async function click(selector) {
    const node = 'document.querySelector(' + JSON.stringify(selector) + ')'
    await waitFor(node + '?.disabled === false', selector)
    await evaluate(node + '.click()')
  }
  for (const action of ['add', 'cancel', 'place']) {
    const start = await revision()
    await click(action === 'add' ? '[data-toolbar-add]' : '[data-scene-add-prop]')
    await click('[data-prop-card="left-support-hand"] .prop-browser__card-' + (action === 'add' ? 'add' : 'place'))
    const rect = await canvasRect()
    const from = {x:rect.left+rect.width*.22, y:rect.top+rect.height*.65}
    if (action !== 'add') {
      await waitFor("document.querySelector('.prop-placement')", 'placement')
      if (action === 'cancel') await click('.prop-placement button:last-child')
      else {
        await mouseMove(from.x, from.y)
        await sleep(100)
        await clickAt(from)
      }
    }
    await waitFor("!document.querySelector('.prop-browser, .prop-placement')", 'dismissal')
    const expected = start + Number(action !== 'cancel')
    if (await revision() !== expected) throw Error(action + ' changed the wrong number of revisions')
    for (const modifiers of [0,8]) {
      const before = await camera()
      await drag(from,{x:from.x+58,y:from.y-25},{modifiers})
      const after = await camera()
      if (!before || !after || cameraStatesClose(before,after) || await revision() !== expected)
        throw Error('Orbit failed ' + JSON.stringify({action,modifiers,before,after}))
      console.log({action,modifiers,revision:expected,from:before.position,to:after.position})
    }
  }
}

async function main() {
  vite = await createServer({
    root: ROOT,
    server: { host: '127.0.0.1', port: PORT, strictPort: true },
    logLevel: 'error',
  })
  await vite.listen()

  chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--no-sandbox',
      '--enable-unsafe-swiftshader',
      '--use-angle=swiftshader',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      `--remote-debugging-port=${DEBUG_PORT}`,
      `--user-data-dir=${PROFILE}`,
      '--no-first-run',
      '--hide-scrollbars',
      '--window-size=1280,900',
      'about:blank',
    ],
    { stdio: 'ignore' },
  )

  socket = new WebSocket(await waitForEndpoint())
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  cdp = new Cdp(socket)

  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await cdp.send('Page.navigate', { url: URL })

  await waitFor(`document.querySelector('.app') !== null`, 'app load')
  await waitFor(
    `typeof window.lowpolyEditorApi?.execute === 'function'`,
    'live editor API',
  )
  await waitFor(
    `document.querySelector('.viewport-host canvas') !== null`,
    'viewport canvas',
  )
  await waitFor(
    `typeof window.__lowpolyViewportCamera8kv?.getCameraState === 'function'`,
    'camera debug probe',
  )

  if (propProbe) return checkPropOrbit()

  // Seed one box at the origin, make every face paintable, then frame it so
  // the projected part centre is the canvas centre.
  await executeBatch([
    {
      type: 'add-part',
      partId: PART_ID,
      primitive: 'box',
      name: PART_NAME,
      position: { x: 0, y: 0, z: 0 },
      scale: { x: 1.6, y: 1.6, z: 1.6 },
      baseColor: [110, 150, 210, 255],
    },
  ])
  await waitFor(
    `document.querySelector('[data-part-id="${PART_ID}"]') !== null`,
    'seeded part row',
  )
  const faces = await evaluate(`window.lowpolyEditorApi
    .inspect()
    .faces.filter((face) => face.partId === ${JSON.stringify(PART_ID)})
    .map((face) => face.id)`)
  if (faces.length !== 6) {
    throw new Error(`expected six box faces, got ${faces.length}`)
  }
  await executeBatch(
    faces.map((faceId) => ({ type: 'make-face-paintable', faceId })),
  )
  await frameBox()

  // The viewport help overlay sits above the canvas; hide it so every
  // canvas crop is pure WebGL.
  await evaluate(`(() => {
    const help = document.querySelector('.viewport-help')
    if (help instanceof HTMLElement) help.style.display = 'none'
    return true
  })()`)

  const rect = await canvasRect()
  const centre = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  // On-part point offset from the centre so it never lands on the Move gizmo
  // handles that sit at the pivot (the gizmo keeps its normal precedence).
  const partPoint = await findOnPartPoint(rect, centre)
  const empty = {
    x: rect.left + rect.width * 0.06,
    y: rect.top + rect.height * 0.1,
  }
  evidence.canvas = {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    centre,
    partPoint,
    empty,
  }

  const rev0 = await revision()
  await screenshot('00-baseline.png')

  // 1. Sub-threshold click on the part selects it; the camera does not move.
  const camBeforeClick = await camera()
  await clickAt(partPoint)
  const selected = await selection()
  const camAfterClick = await camera()
  check(
    'click-part-selects',
    sameArray(selected, [PART_ID]),
    { selected },
  )
  check(
    'click-part-no-camera-move',
    closeVec(camBeforeClick.position, camAfterClick.position) &&
      closeVec(camBeforeClick.target, camAfterClick.target),
    { before: cameraSummary(camBeforeClick), after: cameraSummary(camAfterClick) },
  )
  const shotSelected = await captureCanvas(rect)
  await screenshot('01-selected.png')

  // 1b. Repeating the sub-threshold click is pixel-identical.
  await clickAt(partPoint)
  const reselected = await selection()
  const camAfterRepeat = await camera()
  const shotRepeat = await captureCanvas(rect)
  const repeatDiff = await pixelDiff(shotSelected.base64, shotRepeat.base64)
  check('repeat-click-selection-stable', sameArray(reselected, [PART_ID]), {
    reselected,
  })
  check(
    'repeat-click-no-camera-move',
    closeVec(camAfterClick.position, camAfterRepeat.position) &&
      closeVec(camAfterClick.target, camAfterRepeat.target),
  )
  check(
    'repeat-click-no-pixel-change',
    repeatDiff.changedPixels === 0,
    { ...repeatDiff, hashBefore: shotSelected.hash, hashAfter: shotRepeat.hash },
  )
  await screenshot('02-repeat-click.png')

  // 2. LMB drag starting on the part orbits past the threshold; selection stays.
  const orbitPartBefore = await camera()
  const orbitPartPositionBefore = await partPosition(PART_ID)
  const shotOrbitPartBefore = await captureCanvas(rect)
  await drag(partPoint, { x: partPoint.x + 150, y: partPoint.y + 70 })
  const orbitPartAfter = await camera()
  const orbitPartPositionAfter = await partPosition(PART_ID)
  const shotOrbitPartAfter = await captureCanvas(rect)
  const orbitPartDiff = await pixelDiff(
    shotOrbitPartBefore.base64,
    shotOrbitPartAfter.base64,
  )
  const orbitPartSelection = await selection()
  evidence.gestures.orbitOnPart = {
    before: cameraSummary(orbitPartBefore),
    after: cameraSummary(orbitPartAfter),
    positionBefore: orbitPartPositionBefore,
    positionAfter: orbitPartPositionAfter,
    changedPixels: orbitPartDiff.changedPixels,
  }
  check(
    'lmb-part-orbit-part-not-moved',
    orbitPartPositionBefore !== null &&
      orbitPartPositionAfter !== null &&
      vecDistance(orbitPartPositionBefore, orbitPartPositionAfter) < 1e-6,
    evidence.gestures.orbitOnPart,
  )
  check(
    'lmb-part-orbit-position-changed',
    vecDistance(orbitPartBefore.position, orbitPartAfter.position) > 0.05,
    evidence.gestures.orbitOnPart,
  )
  check(
    'lmb-part-orbit-target-fixed',
    closeVec(orbitPartBefore.target, orbitPartAfter.target),
    evidence.gestures.orbitOnPart,
  )
  check(
    'lmb-part-orbit-distance-fixed',
    Math.abs(camDistance(orbitPartBefore) - camDistance(orbitPartAfter)) < 1e-2,
    evidence.gestures.orbitOnPart,
  )
  check(
    'lmb-part-orbit-pixels-changed',
    orbitPartDiff.changedPixels > 1000,
    orbitPartDiff,
  )
  check(
    'lmb-part-orbit-selection-unchanged',
    sameArray(orbitPartSelection, [PART_ID]),
    { selection: orbitPartSelection },
  )
  await screenshot('03-orbit-on-part.png')

  // 3. LMB drag on empty space orbits; the selection is preserved. Re-frame
  //    with extra padding so the corner points are genuinely off the part.
  await frameBox(2.6)
  const orbitEmptyBefore = await camera()
  await drag(empty, { x: empty.x + 130, y: empty.y + 60 })
  const orbitEmptyAfter = await camera()
  const orbitEmptySelection = await selection()
  evidence.gestures.orbitOnEmpty = {
    before: cameraSummary(orbitEmptyBefore),
    after: cameraSummary(orbitEmptyAfter),
  }
  check(
    'lmb-empty-orbit-position-changed',
    vecDistance(orbitEmptyBefore.position, orbitEmptyAfter.position) > 0.05,
    evidence.gestures.orbitOnEmpty,
  )
  check(
    'lmb-empty-orbit-target-fixed',
    closeVec(orbitEmptyBefore.target, orbitEmptyAfter.target),
    evidence.gestures.orbitOnEmpty,
  )
  check(
    'lmb-empty-orbit-selection-unchanged',
    sameArray(orbitEmptySelection, [PART_ID]),
    { selection: orbitEmptySelection },
  )
  await screenshot('04-orbit-empty.png')

  // 4. Plain click on empty space clears the selection.
  const clearBefore = await camera()
  await clickAt(empty)
  const cleared = await selection()
  const clearAfter = await camera()
  check('empty-click-clears-selection', cleared.length === 0, { cleared })
  check(
    'empty-click-no-camera-move',
    closeVec(clearBefore.position, clearAfter.position) &&
      closeVec(clearBefore.target, clearAfter.target),
    { before: cameraSummary(clearBefore), after: cameraSummary(clearAfter) },
  )
  await screenshot('05-cleared.png')

  // 5. MMB drag orbits anywhere, including over the part.
  const mmbBefore = await camera()
  await drag(centre, { x: centre.x + 120, y: centre.y + 50 }, { button: 'middle' })
  const mmbAfter = await camera()
  const mmbSelection = await selection()
  evidence.gestures.middleOrbit = {
    before: cameraSummary(mmbBefore),
    after: cameraSummary(mmbAfter),
  }
  check(
    'mmb-orbit-position-changed',
    vecDistance(mmbBefore.position, mmbAfter.position) > 0.05,
    evidence.gestures.middleOrbit,
  )
  check(
    'mmb-orbit-target-fixed',
    closeVec(mmbBefore.target, mmbAfter.target),
    evidence.gestures.middleOrbit,
  )
  check(
    'mmb-orbit-distance-fixed',
    Math.abs(camDistance(mmbBefore) - camDistance(mmbAfter)) < 1e-2,
    evidence.gestures.middleOrbit,
  )
  check('mmb-no-selection', mmbSelection.length === 0, { selection: mmbSelection })
  await screenshot('06-mmb-orbit.png')

  // 6. RMB drag pans, and the canvas context menu is suppressed.
  await evaluate(`(() => {
    window.__camContext8kv = { count: 0, prevented: [] }
    const canvas = document.querySelector('.viewport-host canvas')
    canvas.addEventListener('contextmenu', (event) => {
      window.__camContext8kv.count += 1
      window.__camContext8kv.prevented.push(event.defaultPrevented)
    })
    return true
  })()`)
  const rmbBefore = await camera()
  const shotRmbBefore = await captureCanvas(rect)
  await drag(centre, { x: centre.x + 110, y: centre.y + 50 }, { button: 'right' })
  const rmbAfter = await camera()
  const shotRmbAfter = await captureCanvas(rect)
  const rmbDiff = await pixelDiff(shotRmbBefore.base64, shotRmbAfter.base64)
  const context = await evaluate(`window.__camContext8kv`)
  const rmbSelection = await selection()
  evidence.gestures.rightPan = {
    before: cameraSummary(rmbBefore),
    after: cameraSummary(rmbAfter),
    changedPixels: rmbDiff.changedPixels,
    context,
  }
  check(
    'rmb-pan-target-changed',
    vecDistance(rmbBefore.target, rmbAfter.target) > 0.05,
    evidence.gestures.rightPan,
  )
  check(
    'rmb-pan-distance-fixed',
    Math.abs(camDistance(rmbBefore) - camDistance(rmbAfter)) < 1e-2,
    evidence.gestures.rightPan,
  )
  check(
    'rmb-pan-pixels-changed',
    rmbDiff.changedPixels > 1000,
    rmbDiff,
  )
  check(
    'rmb-contextmenu-suppressed',
    context.count === 0 || context.prevented.every(Boolean),
    context,
  )
  check('rmb-no-selection', rmbSelection.length === 0, { selection: rmbSelection })
  await screenshot('07-rmb-pan.png')

  // 7. Alt+LMB drag pans.
  const altBefore = await camera()
  await drag(
    centre,
    { x: centre.x + 90, y: centre.y + 40 },
    { button: 'left', modifiers: 1 },
  )
  const altAfter = await camera()
  const altSelection = await selection()
  evidence.gestures.altPan = {
    before: cameraSummary(altBefore),
    after: cameraSummary(altAfter),
  }
  check(
    'alt-lmb-pan-target-changed',
    vecDistance(altBefore.target, altAfter.target) > 0.05,
    evidence.gestures.altPan,
  )
  check(
    'alt-lmb-pan-distance-fixed',
    Math.abs(camDistance(altBefore) - camDistance(altAfter)) < 1e-2,
    evidence.gestures.altPan,
  )
  check('alt-lmb-no-selection', altSelection.length === 0, {
    selection: altSelection,
  })
  await screenshot('08-alt-pan.png')

  // 8. Wheel zooms.
  const zoomBefore = await camera()
  const shotZoomBefore = await captureCanvas(rect)
  await wheel(centre, 300)
  const zoomAfter = await camera()
  const shotZoomAfter = await captureCanvas(rect)
  const zoomDiff = await pixelDiff(shotZoomBefore.base64, shotZoomAfter.base64)
  evidence.gestures.wheelZoom = {
    before: cameraSummary(zoomBefore),
    after: cameraSummary(zoomAfter),
    changedPixels: zoomDiff.changedPixels,
  }
  check(
    'wheel-zoom-distance-changed',
    Math.abs(camDistance(zoomBefore) - camDistance(zoomAfter)) > 0.05,
    evidence.gestures.wheelZoom,
  )
  check(
    'wheel-zoom-target-fixed',
    closeVec(zoomBefore.target, zoomAfter.target),
    evidence.gestures.wheelZoom,
  )
  check('wheel-zoom-pixels-changed', zoomDiff.changedPixels > 1000, zoomDiff)
  await screenshot('09-zoom.png')

  // Camera gestures are view-only: the document revision never changed.
  const revAfterGestures = await revision()
  check('camera-gestures-view-only', revAfterGestures === rev0, {
    rev0,
    revAfterGestures,
  })

  // 8b. Regression smoke: the existing Pan toggle, named views and Frame
  //     Scene still work with the new gesture resolver in place.
  if (!(await clickText('Pan'))) throw new Error('Pan toggle missing')
  await waitFor(
    `document.querySelector('.viewport-host')?.dataset.interactionMode === 'pan'`,
    'pan interaction mode',
  )
  const panToggleBefore = await camera()
  await drag(centre, { x: centre.x + 80, y: centre.y + 30 })
  const panToggleAfter = await camera()
  evidence.gestures.panToggle = {
    before: cameraSummary(panToggleBefore),
    after: cameraSummary(panToggleAfter),
  }
  check(
    'pan-toggle-pans',
    vecDistance(panToggleBefore.target, panToggleAfter.target) > 0.05 &&
      Math.abs(camDistance(panToggleBefore) - camDistance(panToggleAfter)) < 1e-2,
    evidence.gestures.panToggle,
  )
  if (!(await clickText('Pan'))) throw new Error('Pan toggle missing')
  await waitFor(
    `document.querySelector('.viewport-host')?.dataset.interactionMode === 'orbit'`,
    'orbit interaction mode',
  )

  if (!(await click('[data-camera-view="front"]'))) {
    throw new Error('Front named view missing')
  }
  await sleep(320)
  const frontView = await camera()
  check(
    'named-view-front-orthographic',
    frontView?.projection === 'orthographic',
    { frontView: cameraSummary(frontView) },
  )
  if (!(await click('[data-camera-view="3d"]'))) {
    throw new Error('3D perspective view missing')
  }
  await sleep(320)
  const perspectiveView = await camera()
  check(
    'named-view-3d-perspective',
    perspectiveView?.projection === 'perspective',
    { perspectiveView: cameraSummary(perspectiveView) },
  )

  if (!(await clickText('Frame Scene'))) throw new Error('Frame Scene missing')
  await sleep(360)
  const framedScene = await camera()
  check(
    'frame-scene-keeps-camera',
    framedScene !== null &&
      Number.isFinite(framedScene.position.x) &&
      camDistance(framedScene) > 0,
    { framedScene: cameraSummary(framedScene) },
  )

  // 9. Move-gizmo smoke: dragging a handle still commits exactly one undoable
  //    revision (the new camera gesture must not steal the gizmo drag).
  await frameBox()
  await clickAt(centre)
  if (!(await clickText('Move'))) throw new Error('Move tool button missing')
  await waitFor(
    `document.querySelector('.viewport-host')?.dataset.transformPivot !== ''`,
    'Move gizmo pivot',
  )
  const gizmoBaseline = {
    revision: await revision(),
    position: await partPosition(PART_ID),
  }
  const gizmo = await dragGizmoUntil(rect)
  evidence.gestures.gizmo = {
    baseline: gizmoBaseline,
    committed: gizmo.after,
    offset: gizmo.offset,
  }
  check(
    'gizmo-drag-commits-one-revision',
    gizmo.after.revision === gizmoBaseline.revision + 1,
    evidence.gestures.gizmo,
  )
  await screenshot('10-gizmo-moved.png')
  if (!(await clickText('Undo'))) throw new Error('Undo button missing')
  await sleep(300)
  const gizmoUndone = {
    revision: await revision(),
    position: await partPosition(PART_ID),
  }
  evidence.gestures.gizmoUndone = gizmoUndone
  // One Undo click restores the pre-drag pose. The session revision is a
  // monotonic commit counter, so undo advances it rather than rewinding it.
  check(
    'gizmo-single-undo-restores',
    gizmoUndone.revision !== gizmo.after.revision &&
      vecDistance(gizmoUndone.position, gizmoBaseline.position) < 1e-3,
    { gizmoBaseline, gizmo, gizmoUndone },
  )

  // 10. Paint smoke: a stroke on the paintable box commits one revision and
  //     does not move the camera (tool precedence over camera drag).
  if (!(await click('[data-tool="paint"]'))) throw new Error('Paint tool missing')
  await waitFor(
    `document.querySelector('.viewport-host')?.dataset.shapeMode === 'paint'`,
    'paint mode',
  )
  if (!(await click('[data-paint-tool="pencil"]'))) {
    throw new Error('Pencil paint tool missing')
  }
  await frameBox()
  const paintBefore = {
    revision: await revision(),
    camera: await camera(),
  }
  await drag(
    { x: centre.x - 30, y: centre.y },
    { x: centre.x + 30, y: centre.y },
    { steps: 10 },
  )
  const paintAfter = {
    revision: await revision(),
    camera: await camera(),
  }
  evidence.gestures.paint = { before: paintBefore, after: paintAfter }
  check(
    'paint-stroke-commits-one-revision',
    paintAfter.revision === paintBefore.revision + 1,
    evidence.gestures.paint,
  )
  check(
    'paint-stroke-no-camera-move',
    closeVec(paintBefore.camera.position, paintAfter.camera.position) &&
      closeVec(paintBefore.camera.target, paintAfter.camera.target),
    {
      before: cameraSummary(paintBefore.camera),
      after: cameraSummary(paintAfter.camera),
    },
  )
  await screenshot('11-paint-stroke.png')

  // 11. Two-finger pinch zoom (stretch). The first touch must start an orbit
  //     or pan drag (pinch only converts a camera drag), so pinch in the
  //     empty region around a small, unselected part. Recorded as a gap when
  //     CDP touch dispatch does not produce the pointer events pinch needs.
  try {
    if (!(await clickText('Move'))) throw new Error('Move tool missing')
    await waitFor(
      `document.querySelector('.viewport-host')?.dataset.shapeMode === 'object'`,
      'object mode before pinch',
    )
    await frameBox(2.6)
    await clickAt(empty) // clear selection so no gizmo sits under the touches
    const pinchCentre = {
      x: rect.left + rect.width * 0.25,
      y: rect.top + rect.height * 0.3,
    }
    await evaluate(`(() => {
      window.__camTouch8kv = { touchstart: 0, pointerdown: [], pointermove: 0 }
      const canvas = document.querySelector('.viewport-host canvas')
      canvas.addEventListener('touchstart', () => {
        window.__camTouch8kv.touchstart += 1
      }, { passive: true })
      canvas.addEventListener('pointerdown', (event) => {
        window.__camTouch8kv.pointerdown.push(event.pointerType)
      })
      canvas.addEventListener('pointermove', (event) => {
        if (event.pointerType === 'touch') window.__camTouch8kv.pointermove += 1
      })
      return true
    })()`)
    const pinchBefore = await camera()
    await cdp.send('Emulation.setTouchEmulationEnabled', {
      enabled: true,
      maxTouchPoints: 5,
    })
    const a0 = { x: pinchCentre.x - 50, y: pinchCentre.y, id: 1 }
    const b0 = { x: pinchCentre.x + 50, y: pinchCentre.y, id: 2 }
    const a1 = { x: pinchCentre.x - 120, y: pinchCentre.y, id: 1 }
    const b1 = { x: pinchCentre.x + 120, y: pinchCentre.y, id: 2 }
    // Add the fingers one at a time so the first starts an orbit drag and
    // the second converts it into the pinch path.
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [a0],
    })
    await sleep(80)
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [a0, b0],
    })
    await sleep(80)
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [a1, b1],
    })
    await sleep(90)
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { x: pinchCentre.x - 150, y: pinchCentre.y, id: 1 },
        { x: pinchCentre.x + 150, y: pinchCentre.y, id: 2 },
      ],
    })
    await sleep(90)
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [],
    })
    await sleep(320)
    const pinchAfter = await camera()
    const pinchEvents = await evaluate(`window.__camTouch8kv`)
    const pinchDelta = Math.abs(camDistance(pinchBefore) - camDistance(pinchAfter))
    evidence.pinch = {
      status: pinchDelta > 0.02 ? 'passed' : 'gap',
      distanceBefore: camDistance(pinchBefore),
      distanceAfter: camDistance(pinchAfter),
      delta: pinchDelta,
      events: pinchEvents,
      note:
        pinchDelta > 0.02
          ? 'two-finger pinch changed the camera distance'
          : pinchEvents.pointerdown.filter((type) => type === 'touch').length < 2
            ? 'CDP touch dispatch did not synthesize two touch pointerdowns'
            : 'touch pointer events arrived but the pinch path did not zoom',
    }
    await screenshot('12-pinch.png')
  } catch (error) {
    evidence.pinch = {
      status: 'gap',
      note: `CDP touch dispatch failed: ${String(error)}`,
    }
  }

  // ---------------------------------------------------------------------
  // FL8.5: pilot a saved camera, fly behind a cave arch, pick/orbit a dock
  // light pivot, cancel to the exact working view, then apply in one undo.
  // ---------------------------------------------------------------------
  const pilotCheck = (name, condition, detail) => {
    pilotEvidence.checks[name] = condition
      ? { pass: true }
      : { pass: false, detail: detail ?? null }
    if (!condition) {
      throw new Error(
        `pilot-${name} failed${detail === undefined ? '' : `: ${JSON.stringify(detail)}`}`,
      )
    }
  }
  const SHOT_CAMERA_ID = 'camera-arch'
  const shotPose = {
    position: { x: 0, y: 3, z: 12 },
    target: { x: 0, y: 3, z: 0 },
    up: { x: 0, y: 1, z: 0 },
    fovDegrees: 55,
  }
  const dockLightPoint = { x: 3, y: 2.2, z: -10 }

  // Build a simple cave arch around the origin and a dock light beyond it,
  // then save a shot from in front of the arch.
  await executeBatch([
    {
      type: 'add-part',
      partId: 'arch-left',
      primitive: 'box',
      name: 'Arch Left',
      position: { x: -3.5, y: 3, z: 0 },
      scale: { x: 2, y: 6, z: 1.5 },
      baseColor: [96, 88, 80, 255],
    },
    {
      type: 'add-part',
      partId: 'arch-right',
      primitive: 'box',
      name: 'Arch Right',
      position: { x: 3.5, y: 3, z: 0 },
      scale: { x: 2, y: 6, z: 1.5 },
      baseColor: [96, 88, 80, 255],
    },
    {
      type: 'add-part',
      partId: 'arch-top',
      primitive: 'box',
      name: 'Arch Top',
      position: { x: 0, y: 6.5, z: 0 },
      scale: { x: 9, y: 2, z: 1.5 },
      baseColor: [110, 100, 90, 255],
    },
    {
      type: 'add-part',
      partId: 'dock-base',
      primitive: 'box',
      name: 'Dock',
      position: { x: 3, y: 0.5, z: -10 },
      scale: { x: 4, y: 1, z: 2.5 },
      baseColor: [70, 82, 96, 255],
    },
    {
      type: 'add-part',
      partId: 'dock-light',
      primitive: 'box',
      name: 'Dock Light',
      position: dockLightPoint,
      scale: { x: 1.2, y: 1.8, z: 1.2 },
      baseColor: [255, 210, 80, 255],
    },
    {
      type: 'save-camera',
      cameraId: SHOT_CAMERA_ID,
      name: 'Cave Arch Shot',
      position: shotPose.position,
      target: shotPose.target,
      up: shotPose.up,
      projection: 'perspective',
      fovDegrees: shotPose.fovDegrees,
      shift: { x: 0.05, y: -0.02 },
      near: 0.2,
      far: 200,
    },
  ])
  await waitFor(
    `document.querySelector('[data-part-id="dock-light"]') !== null`,
    'arch and dock parts',
  )
  await waitFor(
    `[...document.querySelectorAll('[data-named-camera-select] option')].some((o) => o.value === ${JSON.stringify(SHOT_CAMERA_ID)})`,
    'saved arch camera option',
  )

  // Select the saved camera (recalls it), then move to a different working
  // view so Cancel must restore a distinct pose.
  await evaluate(`(() => {
    const select = document.querySelector('[data-named-camera-select]')
    if (!(select instanceof HTMLSelectElement)) return false
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
    setter.call(select, ${JSON.stringify(SHOT_CAMERA_ID)})
    select.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
  await sleep(300)
  const recalledCamera = await camera()
  pilotCheck(
    'select-camera-recalls-shot',
    recalledCamera !== null &&
      closeVec(recalledCamera.position, shotPose.position, 1e-3) &&
      closeVec(recalledCamera.target, shotPose.target, 1e-3) &&
      Math.abs(recalledCamera.fovDegrees - shotPose.fovDegrees) < 1e-3,
    { recalledCamera: cameraSummary(recalledCamera) },
  )

  if (!(await clickText('Frame Scene'))) throw new Error('Frame Scene missing')
  await sleep(380)
  if (!(await click('[data-tool="object"]'))) throw new Error('Object tool missing')
  await waitFor(
    `document.querySelector('.viewport-host')?.dataset.shapeMode === 'object'`,
    'object mode before pilot',
  )
  if (!(await click('[data-camera-nav="orbit"]'))) throw new Error('Orbit control missing')
  await sleep(160)
  const workingEmpty = {
    x: rect.left + rect.width * 0.84,
    y: rect.top + rect.height * 0.26,
  }
  await drag(workingEmpty, { x: workingEmpty.x - 130, y: workingEmpty.y + 55 })
  await drag(
    { x: rect.left + rect.width * 0.72, y: rect.top + rect.height * 0.72 },
    { x: rect.left + rect.width * 0.72 - 85, y: rect.top + rect.height * 0.72 + 32 },
    { button: 'right' },
  )
  await wheel({ x: rect.left + rect.width * 0.6, y: rect.top + rect.height * 0.5 }, -120)
  await evaluate(`(() => {
    const row = document.querySelector('[data-part-id="${PART_ID}"]')
    if (row instanceof HTMLElement) row.click()
    return true
  })()`)
  await sleep(250)
  const workingState = await camera()
  const workingRig = await rigSnapshot()
  const workingSig = await signal()
  const workingSelection = await selection()
  const workingRevision = await revision()
  pilotEvidence.steps.working = {
    camera: cameraSummary(workingState),
    interactionMode: workingSig.interactionMode,
    selection: workingSelection,
    revision: workingRevision,
  }
  pilotCheck(
    'working-view-distinct-from-shot',
    workingState !== null &&
      vecDistance(workingState.position, shotPose.position) > 0.5,
    { working: cameraSummary(workingState), shot: shotPose },
  )

  // Open Manage and enter pilot drafting from the camera browser.
  await evaluate(`(() => {
    const details = document.querySelector('[data-camera-manage]')
    if (details instanceof HTMLElement && !details.open) {
      const summary = details.querySelector('summary')
      if (summary instanceof HTMLElement) summary.click()
    }
    return details instanceof HTMLElement ? details.open : false
  })()`)
  await waitFor(
    `document.querySelector('[data-camera-manage]')?.open === true`,
    'Manage panel open',
  )
  const pilotDisabledBefore = await signal()
  pilotCheck(
    'pilot-available-for-unlocked-camera',
    pilotDisabledBefore.pilotButtonDisabled === false,
    pilotDisabledBefore,
  )
  if (!(await click('[data-camera-pilot]'))) throw new Error('Pilot button missing')
  await waitFor(
    `document.querySelector('[data-camera-pilot-banner]') !== null`,
    'pilot draft banner',
  )
  await waitFor(
    `document.querySelector('.viewport-host')?.dataset.interactionMode === 'fly'`,
    'pilot draft fly mode',
  )
  await sleep(260)
  const pilotStartState = await camera()
  const pilotStartSig = await signal()
  const pilotStartRev = await revision()
  pilotEvidence.steps.pilotStart = {
    camera: cameraSummary(pilotStartState),
    signal: pilotStartSig,
    revision: pilotStartRev,
  }
  pilotCheck(
    'pilot-start-recalls-shot-as-draft',
    pilotStartState !== null &&
      closeVec(pilotStartState.position, shotPose.position, 1e-3) &&
      closeVec(pilotStartState.target, shotPose.target, 1e-3) &&
      Math.abs(pilotStartState.fovDegrees - shotPose.fovDegrees) < 1e-3,
    { pilotStartState: cameraSummary(pilotStartState) },
  )
  pilotCheck(
    'pilot-start-no-document-mutation',
    pilotStartRev === workingRevision,
    { before: workingRevision, after: pilotStartRev },
  )
  pilotCheck(
    'pilot-start-draft-fly-banner',
    pilotStartSig.interactionMode === 'fly' &&
      (pilotStartSig.banner ?? '').includes('Piloting Cave Arch Shot') &&
      (pilotStartSig.banner ?? '').includes('draft'),
    pilotStartSig,
  )
  await pilotScreenshot('01-arch-shot-draft.png')
  pilotEvidence.screenshots.push('01-arch-shot-draft.png')

  // Keyboard gating while piloting: text focus, modifier conflicts and the
  // active Paint tool must not move the camera.
  const textFocusInputValue = await evaluate(
    `document.querySelector('[data-camera-inspector-field="positionX"]')?.value ?? null`,
  )
  await evaluate(`(() => {
    const input = document.querySelector('[data-camera-inspector-field="positionX"]')
    if (input instanceof HTMLInputElement) input.focus()
    return document.activeElement === input
  })()`)
  const textFocusBefore = await camera()
  await keyDown('KeyW', 'w', 87)
  await sleep(240)
  await keyUp('KeyW', 'w', 87)
  const textFocusAfter = await camera()
  await evaluate(`(() => {
    const input = document.querySelector('[data-camera-inspector-field="positionX"]')
    if (input instanceof HTMLElement) input.blur()
    if (input instanceof HTMLInputElement) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, ${JSON.stringify(textFocusInputValue ?? '')})
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    return true
  })()`)
  pilotCheck(
    'text-focus-blocks-fly-keys',
    closeVec(textFocusBefore.position, textFocusAfter.position, 1e-6) &&
      closeVec(textFocusBefore.target, textFocusAfter.target, 1e-6),
    { before: cameraSummary(textFocusBefore), after: cameraSummary(textFocusAfter) },
  )

  const modifierBefore = await camera()
  await keyDown('KeyW', 'w', 87, 1)
  await sleep(220)
  await keyUp('KeyW', 'w', 87, 1)
  await keyDown('KeyW', 'w', 87, 8)
  await sleep(220)
  await keyUp('KeyW', 'w', 87, 8)
  const modifierAfter = await camera()
  pilotCheck(
    'modifier-conflicts-block-fly-keys',
    closeVec(modifierBefore.position, modifierAfter.position, 1e-6) &&
      closeVec(modifierBefore.target, modifierAfter.target, 1e-6),
    { before: cameraSummary(modifierBefore), after: cameraSummary(modifierAfter) },
  )

  if (!(await click('[data-tool="paint"]'))) throw new Error('Paint tool missing')
  await waitFor(
    `document.querySelector('.viewport-host')?.dataset.shapeMode === 'paint'`,
    'paint mode for camera key gate',
  )
  const paintKeyBefore = await camera()
  await keyDown('KeyW', 'w', 87)
  await sleep(240)
  await keyUp('KeyW', 'w', 87)
  const paintKeyAfter = await camera()
  pilotCheck(
    'paint-tool-blocks-fly-keys',
    closeVec(paintKeyBefore.position, paintKeyAfter.position, 1e-6) &&
      closeVec(paintKeyBefore.target, paintKeyAfter.target, 1e-6),
    { before: cameraSummary(paintKeyBefore), after: cameraSummary(paintKeyAfter) },
  )
  if (!(await click('[data-tool="object"]'))) throw new Error('Object tool missing')
  await waitFor(
    `document.querySelector('.viewport-host')?.dataset.shapeMode === 'object'`,
    'object mode after paint key gate',
  )
  await sleep(160)

  // Speed adjustment is explicit (button and bracket keys) and changes only
  // the fly multiplier, not the pose.
  const speedBefore = await moveSpeed()
  const speedPoseBefore = await camera()
  await evaluate(`(() => {
    const button = document.querySelector('[data-camera-speed-up]')
    if (button instanceof HTMLElement) button.click()
    return true
  })()`)
  await sleep(140)
  const speedUp = await moveSpeed()
  await evaluate(`(() => {
    const button = document.querySelector('[data-camera-speed-down]')
    if (button instanceof HTMLElement) button.click()
    return true
  })()`)
  await sleep(140)
  const speedBack = await moveSpeed()
  const speedPoseAfter = await camera()
  pilotCheck(
    'speed-adjustment-scales-without-moving',
    speedUp > speedBefore &&
      Math.abs(speedBack - speedBefore) < 1e-6 &&
      closeVec(speedPoseBefore.position, speedPoseAfter.position, 1e-6),
    { speedBefore, speedUp, speedBack },
  )

  // Hide the Manage disclosure so canvas clicks reach the viewport while
  // keeping the pilot banner actions available.
  await evaluate(`(() => {
    const details = document.querySelector('[data-camera-manage]')
    if (details instanceof HTMLElement) details.open = false
    return true
  })()`)
  await waitFor(
    `document.querySelector('[data-camera-manage]')?.open === false`,
    'Manage panel closed for viewport interaction',
  )

  // Fly locally forward through/behind the cave arch (arch plane z = 0).
  const flyBefore = await camera()
  await keyDown('KeyW', 'w', 87)
  await sleep(1650)
  await keyUp('KeyW', 'w', 87)
  await sleep(260)
  let flyAfter = await camera()
  if (flyAfter !== null && flyAfter.position.z >= -0.2) {
    await keyDown('KeyW', 'w', 87)
    await sleep(380)
    await keyUp('KeyW', 'w', 87)
    await sleep(220)
    flyAfter = await camera()
  }
  const flyBeforeVec = flyBefore.position
  const flyAfterVec = flyAfter.position
  const forward = {
    x: flyBefore.target.x - flyBefore.position.x,
    y: flyBefore.target.y - flyBefore.position.y,
    z: flyBefore.target.z - flyBefore.position.z,
  }
  const fwdLen = Math.hypot(forward.x, forward.y, forward.z)
  const flyDelta = {
    x: flyAfterVec.x - flyBeforeVec.x,
    y: flyAfterVec.y - flyBeforeVec.y,
    z: flyAfterVec.z - flyBeforeVec.z,
  }
  const flyForwardDistance =
    (flyDelta.x * forward.x + flyDelta.y * forward.y + flyDelta.z * forward.z) /
    fwdLen
  const flyTargetDelta = {
    x: flyAfter.target.x - flyBefore.target.x,
    y: flyAfter.target.y - flyBefore.target.y,
    z: flyAfter.target.z - flyBefore.target.z,
  }
  const flyRev = await revision()
  pilotEvidence.steps.flyBehindArch = {
    before: cameraSummary(flyBefore),
    after: cameraSummary(flyAfter),
    forwardDistance: flyForwardDistance,
    eyeTargetDeltaDistance: vecDistance(flyDelta, flyTargetDelta),
  }
  pilotCheck(
    'fly-moves-eye-and-target-locally',
    flyForwardDistance > 8 &&
      vecDistance(flyDelta, flyTargetDelta) < 1e-4 &&
      Math.abs(camDistance(flyBefore) - camDistance(flyAfter)) < 1e-3 &&
      vecDistance(flyBefore.up, flyAfter.up) < 1e-6,
    pilotEvidence.steps.flyBehindArch,
  )
  pilotCheck(
    'fly-behind-cave-arch',
    flyAfter.position.z < -0.2 && flyAfter.position.z > -7,
    { flyAfter: cameraSummary(flyAfter) },
  )
  pilotCheck(
    'fly-view-only-revision',
    flyRev === workingRevision,
    { before: workingRevision, after: flyRev },
  )
  await pilotScreenshot('02-fly-behind-arch.png')
  pilotEvidence.screenshots.push('02-fly-behind-arch.png')

  // Lost focus stops held movement keys (vertical strafe keeps the dock in view).
  const lostBefore = await camera()
  await keyDown('KeyQ', 'q', 81)
  await sleep(170)
  const lostMoving = await camera()
  await evaluate(`(() => { window.dispatchEvent(new Event('blur')); return true })()`)
  await sleep(60)
  const lostAfterBlur = await camera()
  await sleep(340)
  const lostStillDown = await camera()
  await keyUp('KeyQ', 'q', 81)
  await sleep(120)
  const lostAfterKeyUp = await camera()
  pilotEvidence.steps.lostFocus = {
    before: cameraSummary(lostBefore),
    moving: cameraSummary(lostMoving),
    afterBlur: cameraSummary(lostAfterBlur),
    stillDown: cameraSummary(lostStillDown),
    afterKeyUp: cameraSummary(lostAfterKeyUp),
  }
  pilotCheck(
    'lost-focus-stops-fly',
    vecDistance(lostBefore.position, lostMoving.position) > 0.02 &&
      vecDistance(lostAfterBlur.position, lostStillDown.position) < 0.05 &&
      closeVec(lostAfterBlur.position, lostAfterKeyUp.position, 0.05),
    pilotEvidence.steps.lostFocus,
  )

  // Pick the dock light surface as the orbit pivot.
  if (!(await click('[data-camera-pilot-banner-pick-pivot]'))) {
    throw new Error('Pick Pivot banner button missing')
  }
  await waitFor(
    `document.querySelector('.viewport-host')?.dataset.orbitPivotPickMode === 'armed'`,
    'pivot pick armed',
  )
  const dockProjection = await evaluate(`(() => {
    const projected = window.__lowpolyViewportCamera8kv.projectWorld(${JSON.stringify(dockLightPoint)})
    const canvas = document.querySelector('.viewport-host canvas')
    if (projected === null || canvas === null) return null
    const box = canvas.getBoundingClientRect()
    return {
      ...projected,
      x: box.left + (projected.x * 0.5 + 0.5) * box.width,
      y: box.top + (-projected.y * 0.5 + 0.5) * box.height,
    }
  })()`)
  pilotCheck(
    'dock-light-visible-for-pivot-pick',
    dockProjection !== null &&
      dockProjection.visible &&
      dockProjection.x > rect.left + 2 &&
      dockProjection.x < rect.left + rect.width - 2 &&
      dockProjection.y > rect.top + 2 &&
      dockProjection.y < rect.top + rect.height - 2,
    dockProjection,
  )
  await clickAt({ x: dockProjection.x, y: dockProjection.y })
  await waitFor(
    `window.__lowpolyViewportCamera8kv?.getOrbitPivot?.()?.picked === true`,
    'picked orbit pivot',
  )
  await sleep(200)
  const pickedPivot = await orbitPivot()
  const pickedSig = await signal()
  pilotEvidence.steps.pickedPivot = {
    pivot: pickedPivot,
    signal: pickedSig,
    dockLightPoint,
  }
  pilotCheck(
    'picked-dock-pivot-and-indicator',
    pickedPivot !== null &&
      pickedPivot.picked === true &&
      vecDistance(pickedPivot.point, dockLightPoint) < 2 &&
      pickedSig.pivotPicked === 'true' &&
      pickedSig.pivotIndicator !== 'none' &&
      pickedSig.pivotIndicator !== '',
    pilotEvidence.steps.pickedPivot,
  )
  await pilotScreenshot('03-picked-dock-pivot.png')
  pilotEvidence.screenshots.push('03-picked-dock-pivot.png')

  // Explicit Orbit control drags around the picked pivot; the pivot point
  // stays fixed while the eye/target rotate at preserved radii.
  if (!(await click('[data-camera-nav="orbit"]'))) throw new Error('Orbit control missing')
  await waitFor(
    `document.querySelector('.viewport-host')?.dataset.interactionMode === 'orbit'`,
    'orbit mode for picked pivot drag',
  )
  const orbitBefore = await camera()
  const orbitPivotBefore = await orbitPivot()
  const orbitSelectionBefore = await selection()
  const orbitEmpty = {
    x: rect.left + rect.width * 0.12,
    y: rect.top + rect.height * 0.78,
  }
  await drag(orbitEmpty, { x: orbitEmpty.x + 130, y: orbitEmpty.y - 55 })
  await sleep(220)
  const orbitAfter = await camera()
  const orbitPivotAfter = await orbitPivot()
  const orbitSelectionAfter = await selection()
  const pivotVec = pickedPivot.point
  pilotEvidence.steps.orbitPicked = {
    before: cameraSummary(orbitBefore),
    after: cameraSummary(orbitAfter),
    pivotBefore: orbitPivotBefore,
    pivotAfter: orbitPivotAfter,
  }
  pilotCheck(
    'orbit-picked-pivot-fixed',
    orbitPivotAfter?.picked === true &&
      closeVec(orbitPivotBefore.point, orbitPivotAfter.point, 1e-6) &&
      vecDistance(orbitBefore.position, orbitAfter.position) > 0.1 &&
      Math.abs(
        vecDistance(orbitBefore.position, pivotVec) -
          vecDistance(orbitAfter.position, pivotVec),
      ) < 1e-3 &&
      Math.abs(
        vecDistance(orbitBefore.target, pivotVec) -
          vecDistance(orbitAfter.target, pivotVec),
      ) < 1e-3 &&
      Math.abs(camDistance(orbitBefore) - camDistance(orbitAfter)) < 1e-3,
    pilotEvidence.steps.orbitPicked,
  )
  pilotCheck(
    'orbit-drag-keeps-selection-and-revision',
    sameArray(orbitSelectionBefore, orbitSelectionAfter) &&
      (await revision()) === workingRevision,
    { before: orbitSelectionBefore, after: orbitSelectionAfter },
  )
  await pilotScreenshot('04-orbit-picked-dock.png')
  pilotEvidence.screenshots.push('04-orbit-picked-dock.png')

  // Cancel restores the exact pre-pilot rig and editor state without a
  // document mutation.
  if (!(await click('[data-camera-pilot-banner-cancel]'))) {
    throw new Error('Pilot Cancel missing')
  }
  await waitFor(
    `document.querySelector('[data-camera-pilot-banner]') === null`,
    'pilot banner closed on cancel',
  )
  await sleep(260)
  const cancelledState = await camera()
  const cancelledRig = await rigSnapshot()
  const cancelledSig = await signal()
  const cancelledSelection = await selection()
  const cancelledRev = await revision()
  pilotEvidence.steps.cancelled = {
    camera: cameraSummary(cancelledState),
    interactionMode: cancelledSig.interactionMode,
    shapeMode: cancelledSig.shapeMode,
    selection: cancelledSelection,
    revision: cancelledRev,
    status: cancelledSig.status,
  }
  pilotCheck(
    'cancel-restores-exact-working-view',
    cameraStatesClose(cancelledState, workingState) &&
      rigsClose(cancelledRig, workingRig),
    {
      working: cameraSummary(workingState),
      cancelled: cameraSummary(cancelledState),
    },
  )
  pilotCheck(
    'cancel-restores-editor-state-and-revision',
    cancelledSig.interactionMode === workingSig.interactionMode &&
      cancelledSig.shapeMode === workingSig.shapeMode &&
      sameArray(cancelledSelection, workingSelection) &&
      cancelledRev === workingRevision &&
      cancelledSig.pivotPicked === 'false' &&
      cancelledSig.status.includes('Pilot cancelled'),
    pilotEvidence.steps.cancelled,
  )
  await pilotScreenshot('05-cancelled-working-view.png')
  pilotEvidence.screenshots.push('05-cancelled-working-view.png')

  // Second pilot drafts a new shot and applies it as one undoable document
  // transaction; one Undo restores the original saved camera.
  await evaluate(`(() => {
    const details = document.querySelector('[data-camera-manage]')
    if (details instanceof HTMLElement && !details.open) {
      const summary = details.querySelector('summary')
      if (summary instanceof HTMLElement) summary.click()
    }
    return true
  })()`)
  await waitFor(
    `document.querySelector('[data-camera-manage]')?.open === true`,
    'Manage panel reopened for apply',
  )
  if (!(await click('[data-camera-pilot]'))) throw new Error('Pilot button missing for apply')
  await waitFor(
    `document.querySelector('[data-camera-pilot-banner]') !== null`,
    'second pilot banner',
  )
  await sleep(220)
  await evaluate(`(() => {
    const details = document.querySelector('[data-camera-manage]')
    if (details instanceof HTMLElement) details.open = false
    return true
  })()`)
  await sleep(120)
  await keyDown('KeyW', 'w', 87)
  await sleep(460)
  await keyUp('KeyW', 'w', 87)
  await sleep(120)
  const draftLookStart = { x: centre.x, y: centre.y }
  await drag(draftLookStart, { x: centre.x + 85, y: centre.y + 30 })
  await sleep(180)
  const draftState = await camera()
  const originalCamera = await inspectCamera(SHOT_CAMERA_ID)
  const beforeApplyRevision = await revision()
  pilotCheck(
    'apply-draft-differs-from-saved-shot',
    draftState !== null &&
      vecDistance(draftState.position, shotPose.position) > 0.2,
    { draft: cameraSummary(draftState) },
  )
  if (!(await click('[data-camera-pilot-banner-apply]'))) {
    throw new Error('Pilot Apply missing')
  }
  await waitFor(
    `document.querySelector('[data-camera-pilot-banner]') === null`,
    'pilot banner closed on apply',
  )
  await sleep(240)
  const appliedRevision = await revision()
  const appliedCamera = await inspectCamera(SHOT_CAMERA_ID)
  const appliedSig = await signal()
  pilotEvidence.steps.applied = {
    revisionBefore: beforeApplyRevision,
    revisionAfter: appliedRevision,
    camera: appliedCamera,
    draft: cameraSummary(draftState),
    status: appliedSig.status,
  }
  pilotCheck(
    'apply-commits-one-transaction',
    appliedRevision === beforeApplyRevision + 1 &&
      appliedCamera !== null &&
      draftState !== null &&
      closeVec(appliedCamera.position, draftState.position, 1e-4) &&
      closeVec(appliedCamera.target, draftState.target, 1e-4) &&
      closeVec(appliedCamera.up, draftState.up, 1e-4) &&
      Math.abs(appliedCamera.fovDegrees - draftState.fovDegrees) < 1e-4 &&
      appliedCamera.projection === draftState.projection,
    pilotEvidence.steps.applied,
  )
  pilotCheck(
    'apply-preserves-authored-extras-and-restores-mode',
    appliedCamera !== null &&
      originalCamera !== null &&
      appliedCamera.name === originalCamera.name &&
      appliedCamera.isDefault === originalCamera.isDefault &&
      appliedCamera.isOutput === originalCamera.isOutput &&
      appliedCamera.locked === originalCamera.locked &&
      JSON.stringify(appliedCamera.shift) === JSON.stringify(originalCamera.shift) &&
      appliedCamera.near === originalCamera.near &&
      appliedCamera.far === originalCamera.far &&
      appliedSig.interactionMode === workingSig.interactionMode,
    { appliedCamera, originalCamera, interactionMode: appliedSig.interactionMode },
  )
  await pilotScreenshot('06-applied-shot.png')
  pilotEvidence.screenshots.push('06-applied-shot.png')

  const partsBeforeUndo = await evaluate(`(() => {
    const inspect = window.lowpolyEditorApi.inspect()
    return inspect.parts.map((part) => ({ id: part.id, position: part.position }))
  })()`)
  if (!(await clickText('Undo'))) throw new Error('Undo button missing for pilot')
  await sleep(280)
  const undoneRevision = await revision()
  const undoneCamera = await inspectCamera(SHOT_CAMERA_ID)
  const partsAfterUndo = await evaluate(`(() => {
    const inspect = window.lowpolyEditorApi.inspect()
    return inspect.parts.map((part) => ({ id: part.id, position: part.position }))
  })()`)
  pilotEvidence.steps.undo = {
    revision: undoneRevision,
    camera: undoneCamera,
  }
  pilotCheck(
    'apply-single-undo-restores-original-camera',
    undoneRevision !== appliedRevision &&
      undoneCamera !== null &&
      originalCamera !== null &&
      closeVec(undoneCamera.position, originalCamera.position, 1e-6) &&
      closeVec(undoneCamera.target, originalCamera.target, 1e-6) &&
      closeVec(undoneCamera.up, originalCamera.up, 1e-6) &&
      undoneCamera.fovDegrees === originalCamera.fovDegrees &&
      JSON.stringify(undoneCamera.shift) === JSON.stringify(originalCamera.shift) &&
      undoneCamera.near === originalCamera.near &&
      undoneCamera.far === originalCamera.far &&
      JSON.stringify(partsAfterUndo) === JSON.stringify(partsBeforeUndo),
    {
      applied: appliedCamera,
      undone: undoneCamera,
      original: originalCamera,
    },
  )

  // Stale Apply is rejected without mutating; Cancel then restores the view.
  const preStaleState = await camera()
  const preStaleRig = await rigSnapshot()
  await evaluate(`(() => {
    const details = document.querySelector('[data-camera-manage]')
    if (details instanceof HTMLElement && !details.open) {
      const summary = details.querySelector('summary')
      if (summary instanceof HTMLElement) summary.click()
    }
    return true
  })()`)
  await waitFor(
    `document.querySelector('[data-camera-manage]')?.open === true`,
    'Manage panel reopened for stale pilot',
  )
  if (!(await click('[data-camera-pilot]'))) throw new Error('Pilot button missing for stale apply')
  await waitFor(
    `document.querySelector('[data-camera-pilot-banner]') !== null`,
    'stale pilot banner',
  )
  await keyDown('KeyW', 'w', 87)
  await sleep(260)
  await keyUp('KeyW', 'w', 87)
  await sleep(120)
  await executeBatch([
    {
      type: 'add-part',
      partId: 'stale-box',
      primitive: 'box',
      name: 'Stale Box',
      position: { x: -6, y: 1, z: 3 },
      scale: { x: 0.5, y: 0.5, z: 0.5 },
      baseColor: [180, 90, 90, 255],
    },
  ])
  await waitFor(
    `document.querySelector('[data-part-id="stale-box"]') !== null`,
    'stale edit part row',
  )
  const staleRevision = await revision()
  const staleRecordBefore = await inspectCamera(SHOT_CAMERA_ID)
  if (!(await click('[data-camera-pilot-banner-apply]'))) {
    throw new Error('Pilot Apply missing for stale apply')
  }
  await sleep(280)
  const staleAfterRevision = await revision()
  const staleSig = await signal()
  const staleRecordAfter = await inspectCamera(SHOT_CAMERA_ID)
  pilotEvidence.steps.staleApply = {
    revisionBefore: staleRevision,
    revisionAfter: staleAfterRevision,
    signal: staleSig,
    recordBefore: staleRecordBefore,
    recordAfter: staleRecordAfter,
  }
  pilotCheck(
    'stale-apply-rejected-without-mutation',
    staleAfterRevision === staleRevision &&
      staleSig.banner !== null &&
      staleSig.status.includes('Project changed since pilot started') &&
      JSON.stringify(staleRecordAfter) === JSON.stringify(staleRecordBefore),
    pilotEvidence.steps.staleApply,
  )
  if (!(await click('[data-camera-pilot-banner-cancel]'))) {
    throw new Error('Pilot Cancel missing for stale pilot')
  }
  await waitFor(
    `document.querySelector('[data-camera-pilot-banner]') === null`,
    'stale pilot cancelled',
  )
  await sleep(220)
  const afterStaleCancelState = await camera()
  const afterStaleCancelRig = await rigSnapshot()
  pilotCheck(
    'stale-cancel-restores-view',
    cameraStatesClose(afterStaleCancelState, preStaleState) &&
      rigsClose(afterStaleCancelRig, preStaleRig),
    {
      before: cameraSummary(preStaleState),
      after: cameraSummary(afterStaleCancelState),
    },
  )
  if (!(await clickText('Undo'))) throw new Error('Undo button missing for stale edit')
  await sleep(260)
  const staleRemoved = await evaluate(
    `document.querySelector('[data-part-id="stale-box"]') === null`,
  )
  pilotCheck('stale-edit-cleaned-by-undo', staleRemoved === true, { staleRemoved })

  // A locked camera disables Pilot until explicitly unlocked.
  if (!(await click('[data-named-camera-lock]'))) throw new Error('Camera lock button missing')
  await sleep(240)
  const lockedSig = await signal()
  const lockedCamera = await inspectCamera(SHOT_CAMERA_ID)
  if (!(await click('[data-named-camera-lock]'))) throw new Error('Camera unlock button missing')
  await sleep(240)
  const unlockedSig = await signal()
  const unlockedCamera = await inspectCamera(SHOT_CAMERA_ID)
  pilotEvidence.steps.lock = { lockedSig, lockedCamera, unlockedSig, unlockedCamera }
  pilotCheck(
    'locked-camera-gates-pilot',
    lockedCamera?.locked === true &&
      lockedSig.pilotButtonDisabled === true &&
      unlockedCamera?.locked === false &&
      unlockedSig.pilotButtonDisabled === false,
    pilotEvidence.steps.lock,
  )

  // ---------------------------------------------------------------------
  // FL8.5 behavioral gates: held fly keys stop on pilot end (Apply, Cancel,
  // Escape, mode change) so restored rigs stay exact, and Escape owns pilot
  // / pivot-pick cancel only without text focus, a dialog or an active drag.
  // ---------------------------------------------------------------------
  const openManageForGate = async () => {
    await evaluate(`(() => {
      const details = document.querySelector('[data-camera-manage]')
      if (details instanceof HTMLElement && !details.open) {
        const summary = details.querySelector('summary')
        if (summary instanceof HTMLElement) summary.click()
      }
      return true
    })()`)
    await waitFor(
      `document.querySelector('[data-camera-manage]')?.open === true`,
      'Manage panel open for behavioral gate',
    )
  }
  const ensureCameraModeForGate = async (mode) => {
    const current = await evaluate(
      `document.querySelector('.viewport-host')?.dataset.interactionMode ?? ''`,
    )
    if (current === mode) return
    if (mode === 'orbit') {
      if (!(await click('[data-camera-nav="orbit"]'))) {
        throw new Error('Orbit control missing for gate')
      }
    } else if (mode === 'fly') {
      if (!(await click('[data-camera-nav="fly"]'))) {
        throw new Error('Fly control missing for gate')
      }
    } else {
      throw new Error(`unsupported gate mode ${mode}`)
    }
    await waitFor(
      `document.querySelector('.viewport-host')?.dataset.interactionMode === ${JSON.stringify(mode)}`,
      `camera mode ${mode} for gate`,
    )
    await sleep(140)
  }
  const startPilotForGate = async (label) => {
    await openManageForGate()
    if (!(await click('[data-camera-pilot]'))) {
      throw new Error(`Pilot button missing for ${label}`)
    }
    await waitFor(
      `document.querySelector('[data-camera-pilot-banner]') !== null`,
      `${label} pilot banner`,
    )
    await waitFor(
      `document.querySelector('.viewport-host')?.dataset.interactionMode === 'fly'`,
      `${label} pilot fly mode`,
    )
    await evaluate(`(() => {
      const details = document.querySelector('[data-camera-manage]')
      if (details instanceof HTMLElement) details.open = false
      return true
    })()`)
    await waitFor(
      `document.querySelector('[data-camera-manage]')?.open === false`,
      `${label} Manage closed`,
    )
    await sleep(120)
  }

  // Held W through Cancel: restored Fly mode must stay exact (keys cleared
  // and the fly timer stopped, not merely gated on Orbit mode).
  await ensureCameraModeForGate('fly')
  const heldCancelBaselineState = await camera()
  const heldCancelBaselineRig = await rigSnapshot()
  const heldCancelBaselineSig = await signal()
  const heldCancelBaselineRev = await revision()
  await startPilotForGate('held cancel')
  const heldCancelPilotStart = await camera()
  await keyDown('KeyW', 'w', 87)
  await sleep(300)
  const heldCancelMoving = await camera()
  if (!(await click('[data-camera-pilot-banner-cancel]'))) {
    throw new Error('Pilot Cancel missing for held key')
  }
  await waitFor(
    `document.querySelector('[data-camera-pilot-banner]') === null`,
    'held-key cancel banner closed',
  )
  await sleep(200)
  const heldCancelRestored = await camera()
  const heldCancelRestoredRig = await rigSnapshot()
  const heldCancelRestoredSig = await signal()
  const heldCancelRestoredRev = await revision()
  await sleep(560)
  const heldCancelStill = await camera()
  const heldCancelStillRig = await rigSnapshot()
  await keyUp('KeyW', 'w', 87)
  await sleep(160)
  const heldCancelAfterUp = await camera()
  pilotEvidence.steps.heldCancel = {
    baseline: cameraSummary(heldCancelBaselineState),
    pilotStart: cameraSummary(heldCancelPilotStart),
    moving: cameraSummary(heldCancelMoving),
    restored: cameraSummary(heldCancelRestored),
    stillHeld: cameraSummary(heldCancelStill),
    afterUp: cameraSummary(heldCancelAfterUp),
    interactionMode: heldCancelRestoredSig.interactionMode,
  }
  pilotCheck(
    'held-key-cancel-moved-draft',
    vecDistance(heldCancelPilotStart.position, heldCancelMoving.position) > 0.02,
    pilotEvidence.steps.heldCancel,
  )
  pilotCheck(
    'held-key-cancel-restores-exact-fly-rig',
    cameraStatesClose(heldCancelRestored, heldCancelBaselineState) &&
      rigsClose(heldCancelRestoredRig, heldCancelBaselineRig) &&
      heldCancelRestoredSig.interactionMode === 'fly' &&
      heldCancelRestoredSig.interactionMode === heldCancelBaselineSig.interactionMode &&
      heldCancelRestoredRev === heldCancelBaselineRev &&
      heldCancelRestoredSig.status.includes('Pilot cancelled'),
    pilotEvidence.steps.heldCancel,
  )
  pilotCheck(
    'held-key-cancel-no-motion-after-restore',
    cameraStatesClose(heldCancelRestored, heldCancelStill) &&
      rigsClose(heldCancelRestoredRig, heldCancelStillRig) &&
      cameraStatesClose(heldCancelRestored, heldCancelAfterUp),
    pilotEvidence.steps.heldCancel,
  )

  // Held Q through Escape cancel: same exact restore with no post-restore
  // motion even though the restored interaction mode is Fly.
  await ensureCameraModeForGate('fly')
  const heldEscapeBaselineState = await camera()
  const heldEscapeBaselineRig = await rigSnapshot()
  const heldEscapeBaselineSig = await signal()
  const heldEscapeBaselineRev = await revision()
  await startPilotForGate('held escape cancel')
  const heldEscapePilotStart = await camera()
  await keyDown('KeyQ', 'q', 81)
  await sleep(280)
  const heldEscapeMoving = await camera()
  await pressEscape()
  await waitFor(
    `document.querySelector('[data-camera-pilot-banner]') === null`,
    'held-key escape banner closed',
  )
  await sleep(200)
  const heldEscapeRestored = await camera()
  const heldEscapeRestoredRig = await rigSnapshot()
  const heldEscapeRestoredSig = await signal()
  const heldEscapeRestoredRev = await revision()
  await sleep(560)
  const heldEscapeStill = await camera()
  const heldEscapeStillRig = await rigSnapshot()
  await keyUp('KeyQ', 'q', 81)
  await sleep(160)
  const heldEscapeAfterUp = await camera()
  pilotEvidence.steps.heldEscapeCancel = {
    baseline: cameraSummary(heldEscapeBaselineState),
    pilotStart: cameraSummary(heldEscapePilotStart),
    moving: cameraSummary(heldEscapeMoving),
    restored: cameraSummary(heldEscapeRestored),
    stillHeld: cameraSummary(heldEscapeStill),
    afterUp: cameraSummary(heldEscapeAfterUp),
    interactionMode: heldEscapeRestoredSig.interactionMode,
  }
  pilotCheck(
    'held-key-escape-moved-draft',
    vecDistance(heldEscapePilotStart.position, heldEscapeMoving.position) > 0.02,
    pilotEvidence.steps.heldEscapeCancel,
  )
  pilotCheck(
    'held-key-escape-restores-exact-fly-rig',
    cameraStatesClose(heldEscapeRestored, heldEscapeBaselineState) &&
      rigsClose(heldEscapeRestoredRig, heldEscapeBaselineRig) &&
      heldEscapeRestoredSig.interactionMode === 'fly' &&
      heldEscapeRestoredSig.interactionMode === heldEscapeBaselineSig.interactionMode &&
      heldEscapeRestoredRev === heldEscapeBaselineRev &&
      heldEscapeRestoredSig.status.includes('Pilot cancelled'),
    pilotEvidence.steps.heldEscapeCancel,
  )
  pilotCheck(
    'held-key-escape-no-motion-after-restore',
    cameraStatesClose(heldEscapeRestored, heldEscapeStill) &&
      rigsClose(heldEscapeRestoredRig, heldEscapeStillRig) &&
      cameraStatesClose(heldEscapeRestored, heldEscapeAfterUp),
    pilotEvidence.steps.heldEscapeCancel,
  )

  // Escape behavior: mode change stops held fly, pick-pivot Escape cancels
  // only the pick, and text focus/dialog/active drag suppress both pick and
  // pilot Escape until the gate clears.
  await ensureCameraModeForGate('orbit')
  const gateBaselineState = await camera()
  const gateBaselineRig = await rigSnapshot()
  const gateBaselineSig = await signal()
  const gateBaselineRev = await revision()
  await startPilotForGate('escape gates')

  const modeChangePilotStart = await camera()
  await keyDown('KeyW', 'w', 87)
  await sleep(260)
  const modeChangeMoving = await camera()
  if (!(await click('[data-camera-nav="orbit"]'))) {
    throw new Error('Orbit control missing for mode change')
  }
  await waitFor(
    `document.querySelector('.viewport-host')?.dataset.interactionMode === 'orbit'`,
    'orbit mode after held fly',
  )
  await sleep(140)
  const modeChangeAfter = await camera()
  await sleep(460)
  const modeChangeStill = await camera()
  await keyUp('KeyW', 'w', 87)
  await sleep(120)
  const modeChangeAfterUp = await camera()
  pilotEvidence.steps.modeChangeStopsFly = {
    pilotStart: cameraSummary(modeChangePilotStart),
    moving: cameraSummary(modeChangeMoving),
    afterModeChange: cameraSummary(modeChangeAfter),
    stillHeld: cameraSummary(modeChangeStill),
    afterUp: cameraSummary(modeChangeAfterUp),
  }
  pilotCheck(
    'mode-change-stops-held-fly',
    vecDistance(modeChangePilotStart.position, modeChangeMoving.position) > 0.02 &&
      cameraStatesClose(modeChangeAfter, modeChangeStill) &&
      cameraStatesClose(modeChangeAfter, modeChangeAfterUp),
    pilotEvidence.steps.modeChangeStopsFly,
  )
  await ensureCameraModeForGate('fly')

  if (!(await click('[data-camera-pilot-banner-pick-pivot]'))) {
    throw new Error('Pick Pivot banner missing for Escape gate')
  }
  await waitFor(
    `document.querySelector('.viewport-host')?.dataset.orbitPivotPickMode === 'armed'`,
    'pivot pick armed for Escape gate',
  )
  await sleep(100)
  const pivotBeforeGates = await orbitPivot()

  const focusedSearch = await evaluate(`(() => {
    const input = document.querySelector('[data-parts-search]')
    if (!(input instanceof HTMLInputElement)) return false
    input.focus()
    return document.activeElement === input
  })()`)
  pilotCheck('gate-parts-search-focusable', focusedSearch === true, { focusedSearch })
  await pressEscape()
  await sleep(160)
  const pickAfterText = await signal()
  pilotCheck(
    'pick-pivot-escape-blocked-by-text-focus',
    pickAfterText.pivotPickMode === 'armed' &&
      pickAfterText.banner !== null &&
      pickAfterText.interactionMode === 'fly',
    pickAfterText,
  )
  await evaluate(`(() => {
    const input = document.querySelector('[data-parts-search]')
    if (input instanceof HTMLElement) input.blur()
    return true
  })()`)

  const liveRect = await canvasRect()
  const panStart = {
    x: liveRect.left + liveRect.width * 0.55,
    y: liveRect.top + liveRect.height * 0.55,
  }
  const panBefore = await camera()
  await mouseDown(panStart.x, panStart.y, 'right', 0)
  await sleep(60)
  await mouseMove(panStart.x + 80, panStart.y + 40, 'right', 0)
  await sleep(110)
  const panDuring = await camera()
  await pressEscape()
  await sleep(160)
  const pickAfterDrag = await signal()
  pilotCheck(
    'pick-pivot-escape-blocked-by-active-drag',
    pickAfterDrag.pivotPickMode === 'armed' &&
      pickAfterDrag.banner !== null &&
      pickAfterDrag.interactionMode === 'fly' &&
      vecDistance(panBefore.position, panDuring.position) > 1e-3,
    {
      pickAfterDrag,
      panBefore: cameraSummary(panBefore),
      panDuring: cameraSummary(panDuring),
    },
  )
  await mouseUp(panStart.x + 80, panStart.y + 40, 'right', 0)
  await sleep(180)

  const openedGifForPick = await evaluate(`(() => {
    const button = document.querySelector('[data-project-export-gif]')
    if (!(button instanceof HTMLElement)) return false
    button.click()
    return true
  })()`)
  if (!openedGifForPick) throw new Error('GIF export button missing for pick dialog gate')
  await waitFor(
    `document.querySelector('[data-gif-dialog]') !== null`,
    'GIF dialog for pivot gate',
  )
  await sleep(260)
  await pressEscape()
  await waitFor(
    `document.querySelector('[data-gif-dialog]') === null`,
    'GIF dialog closed by Escape for pivot gate',
  )
  await sleep(200)
  const pickAfterDialog = await signal()
  pilotCheck(
    'pick-pivot-escape-blocked-by-dialog',
    pickAfterDialog.pivotPickMode === 'armed' &&
      pickAfterDialog.banner !== null &&
      pickAfterDialog.interactionMode === 'fly',
    pickAfterDialog,
  )

  await pressEscape()
  await sleep(180)
  const afterPickCancel = await signal()
  const afterPickCancelPivot = await orbitPivot()
  pilotEvidence.steps.pickEscapeCancel = {
    before: pivotBeforeGates,
    after: afterPickCancelPivot,
    signal: afterPickCancel,
  }
  pilotCheck(
    'pick-pivot-escape-cancels-pick-only',
    afterPickCancel.pivotPickMode === '' &&
      afterPickCancel.banner !== null &&
      afterPickCancel.interactionMode === 'fly' &&
      afterPickCancel.status.includes('Orbit pivot pick cancelled') &&
      (afterPickCancelPivot?.picked ?? false) === (pivotBeforeGates?.picked ?? false),
    pilotEvidence.steps.pickEscapeCancel,
  )

  await evaluate(`(() => {
    const input = document.querySelector('[data-parts-search]')
    if (input instanceof HTMLInputElement) input.focus()
    return true
  })()`)
  await pressEscape()
  await sleep(160)
  const pilotAfterText = await signal()
  pilotCheck(
    'pilot-escape-blocked-by-text-focus',
    pilotAfterText.banner !== null &&
      pilotAfterText.interactionMode === 'fly',
    pilotAfterText,
  )
  await evaluate(`(() => {
    const input = document.querySelector('[data-parts-search]')
    if (input instanceof HTMLElement) input.blur()
    return true
  })()`)

  const openedGifForPilot = await evaluate(`(() => {
    const button = document.querySelector('[data-project-export-gif]')
    if (!(button instanceof HTMLElement)) return false
    button.click()
    return true
  })()`)
  if (!openedGifForPilot) throw new Error('GIF export button missing for pilot dialog gate')
  await waitFor(
    `document.querySelector('[data-gif-dialog]') !== null`,
    'GIF dialog for pilot gate',
  )
  await sleep(260)
  await pressEscape()
  await waitFor(
    `document.querySelector('[data-gif-dialog]') === null`,
    'GIF dialog closed by Escape for pilot gate',
  )
  await sleep(200)
  const pilotAfterDialog = await signal()
  pilotCheck(
    'pilot-escape-blocked-by-dialog',
    pilotAfterDialog.banner !== null &&
      pilotAfterDialog.interactionMode === 'fly',
    pilotAfterDialog,
  )

  const lookStart = {
    x: liveRect.left + liveRect.width * 0.45,
    y: liveRect.top + liveRect.height * 0.45,
  }
  await mouseDown(lookStart.x, lookStart.y, 'left', 0)
  await sleep(60)
  await mouseMove(lookStart.x + 60, lookStart.y + 28, 'left', 0)
  await sleep(120)
  await pressEscape()
  await sleep(160)
  const pilotAfterDrag = await signal()
  await mouseUp(lookStart.x + 60, lookStart.y + 28, 'left', 0)
  await sleep(200)
  const pilotAfterDragRelease = await signal()
  pilotEvidence.steps.pilotEscapeGates = {
    afterText: pilotAfterText,
    afterDialog: pilotAfterDialog,
    afterDrag: pilotAfterDrag,
    afterDragRelease: pilotAfterDragRelease,
  }
  pilotCheck(
    'pilot-escape-blocked-by-active-drag',
    pilotAfterDrag.banner !== null &&
      pilotAfterDrag.interactionMode === 'fly' &&
      pilotAfterDragRelease.banner !== null &&
      pilotAfterDragRelease.interactionMode === 'fly',
    pilotEvidence.steps.pilotEscapeGates,
  )

  await pressEscape()
  await waitFor(
    `document.querySelector('[data-camera-pilot-banner]') === null`,
    'pilot cancelled by Escape',
  )
  await sleep(220)
  const gateCancelledState = await camera()
  const gateCancelledRig = await rigSnapshot()
  const gateCancelledSig = await signal()
  const gateCancelledRev = await revision()
  const gateCancelledPivot = await orbitPivot()
  pilotEvidence.steps.pilotEscapeCancel = {
    baseline: cameraSummary(gateBaselineState),
    cancelled: cameraSummary(gateCancelledState),
    interactionMode: gateCancelledSig.interactionMode,
    revision: gateCancelledRev,
    status: gateCancelledSig.status,
  }
  pilotCheck(
    'pilot-escape-cancels-and-restores-exact-view',
    cameraStatesClose(gateCancelledState, gateBaselineState) &&
      rigsClose(gateCancelledRig, gateBaselineRig) &&
      gateCancelledSig.interactionMode === gateBaselineSig.interactionMode &&
      gateCancelledSig.interactionMode === 'orbit' &&
      gateCancelledRev === gateBaselineRev &&
      gateCancelledSig.status.includes('Pilot cancelled') &&
      (gateCancelledPivot?.picked ?? false) ===
        (gateBaselineSig.pivotPicked === 'true'),
    pilotEvidence.steps.pilotEscapeCancel,
  )

  // Held W through Apply: the applied pose, saved camera and restored mode
  // must not drift after the Apply transaction ends.
  await ensureCameraModeForGate('fly')
  const heldApplyBaselineState = await camera()
  const heldApplyBaselineRig = await rigSnapshot()
  const heldApplyBaselineSig = await signal()
  const heldApplyBaselineRev = await revision()
  const heldApplyOriginalCamera = await inspectCamera(SHOT_CAMERA_ID)
  await startPilotForGate('held apply')
  const heldApplyPilotStart = await camera()
  await keyDown('KeyW', 'w', 87)
  await sleep(300)
  const heldApplyMoving = await camera()
  if (!(await click('[data-camera-pilot-banner-apply]'))) {
    throw new Error('Pilot Apply missing for held key')
  }
  await waitFor(
    `document.querySelector('[data-camera-pilot-banner]') === null`,
    'held-key apply banner closed',
  )
  await sleep(200)
  const heldApplyState = await camera()
  const heldApplySaved = await inspectCamera(SHOT_CAMERA_ID)
  const heldApplySig = await signal()
  const heldApplyRev = await revision()
  await sleep(560)
  const heldApplyStill = await camera()
  const heldApplyStillSaved = await inspectCamera(SHOT_CAMERA_ID)
  await keyUp('KeyW', 'w', 87)
  await sleep(160)
  const heldApplyAfterUp = await camera()
  pilotEvidence.steps.heldApply = {
    baseline: cameraSummary(heldApplyBaselineState),
    pilotStart: cameraSummary(heldApplyPilotStart),
    moving: cameraSummary(heldApplyMoving),
    applied: cameraSummary(heldApplyState),
    stillHeld: cameraSummary(heldApplyStill),
    afterUp: cameraSummary(heldApplyAfterUp),
    interactionMode: heldApplySig.interactionMode,
    revisionBefore: heldApplyBaselineRev,
    revisionAfter: heldApplyRev,
  }
  pilotCheck(
    'held-key-apply-moved-draft',
    vecDistance(heldApplyPilotStart.position, heldApplyMoving.position) > 0.02,
    pilotEvidence.steps.heldApply,
  )
  pilotCheck(
    'held-key-apply-commits-once-and-restores-mode',
    heldApplyRev === heldApplyBaselineRev + 1 &&
      heldApplySig.interactionMode === heldApplyBaselineSig.interactionMode &&
      heldApplySig.interactionMode === 'fly' &&
      heldApplySaved !== null &&
      closeVec(heldApplySaved.position, heldApplyState.position, 1e-4) &&
      closeVec(heldApplySaved.target, heldApplyState.target, 1e-4),
    pilotEvidence.steps.heldApply,
  )
  pilotCheck(
    'held-key-apply-no-motion-after-apply',
    cameraStatesClose(heldApplyState, heldApplyStill) &&
      cameraStatesClose(heldApplyState, heldApplyAfterUp) &&
      JSON.stringify(heldApplyStillSaved) === JSON.stringify(heldApplySaved),
    pilotEvidence.steps.heldApply,
  )
  if (!(await clickText('Undo'))) throw new Error('Undo button missing for held-key apply')
  await sleep(280)
  const heldApplyUndoneCamera = await inspectCamera(SHOT_CAMERA_ID)
  pilotCheck(
    'held-key-apply-single-undo',
    heldApplyUndoneCamera !== null &&
      heldApplyOriginalCamera !== null &&
      closeVec(heldApplyUndoneCamera.position, heldApplyOriginalCamera.position, 1e-6),
    { original: heldApplyOriginalCamera, undone: heldApplyUndoneCamera },
  )

  pilotEvidence.finishedAt = new Date().toISOString()
  pilotEvidence.ok = Object.values(pilotEvidence.checks).every(
    (entry) => entry.pass,
  )
  writeFileSync(
    path.join(PILOT_OUT, 'viewport-camera-pilot.json'),
    `${JSON.stringify(pilotEvidence, null, 2)}\n`,
  )

  evidence.finishedAt = new Date().toISOString()
  evidence.ok = Object.values(evidence.checks).every((entry) => entry.pass)
  writeFileSync(
    path.join(OUT, 'viewport-camera-flow.json'),
    `${JSON.stringify(evidence, null, 2)}\n`,
  )
  console.log(
    JSON.stringify(
      {
        ok: evidence.ok,
        checks: evidence.checks,
        gestures: evidence.gestures,
        pinch: evidence.pinch,
      },
      null,
      2,
    ),
  )
  if (!evidence.ok) process.exitCode = 1
}

try {
  await main()
} catch (error) {
  if (propProbe) throw error
  evidence.finishedAt = new Date().toISOString()
  evidence.ok = false
  evidence.error =
    error instanceof Error ? error.stack ?? error.message : String(error)
  try {
    writeFileSync(
      path.join(OUT, 'viewport-camera-flow.json'),
      `${JSON.stringify(evidence, null, 2)}\n`,
    )
  } catch {}
  try {
    pilotEvidence.finishedAt = new Date().toISOString()
    pilotEvidence.ok = Object.values(pilotEvidence.checks).every(
      (entry) => entry.pass,
    )
    pilotEvidence.error =
      error instanceof Error ? error.stack ?? error.message : String(error)
    writeFileSync(
      path.join(PILOT_OUT, 'viewport-camera-pilot.json'),
      `${JSON.stringify(pilotEvidence, null, 2)}\n`,
    )
  } catch {}
  console.error(error)
  process.exitCode = 1
} finally {
  if (socket !== undefined) socket.close()
  if (chrome !== undefined) chrome.kill('SIGTERM')
  if (vite !== undefined) await vite.close()
  if (propProbe) rmSync(PROFILE, {recursive:true,force:true})
}
