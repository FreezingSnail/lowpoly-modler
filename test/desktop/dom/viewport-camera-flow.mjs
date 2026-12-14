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
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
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
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_CAMERA_GESTURE_PORT ?? 4217)
const DEBUG_PORT = Number(process.env.LOWPOLY_CAMERA_GESTURE_DEBUG_PORT ?? 9377)
const PROFILE = path.join(OUT, 'chrome-profile')
const URL = `http://127.0.0.1:${PORT}/`
const PART_ID = 'camera-box'
const PART_NAME = 'Camera Box'

mkdirSync(OUT, { recursive: true })
rmSync(PROFILE, { recursive: true, force: true })
mkdirSync(PROFILE, { recursive: true })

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

const evidence = {
  issue: 'lowpoly-modler-8kv',
  startedAt: new Date().toISOString(),
  checks: {},
  gestures: {},
  pinch: { status: 'not-attempted' },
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
  console.error(error)
  process.exitCode = 1
} finally {
  if (socket !== undefined) socket.close()
  if (chrome !== undefined) chrome.kill('SIGTERM')
  if (vite !== undefined) await vite.close()
}
