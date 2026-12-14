/**
 * DOM probe for lowpoly-modler-z50: adding a point light through the
 * Lighting panel at the Meridian hero camera keeps its projected center
 * and L04 gizmo bounds fully inside the visible canvas, clear of toolbar
 * and viewport overlays.
 *
 * Opens the archived Meridian Colony project through the normal `.lowpoly`
 * file input, recalls `meridian-camera-hero`, opens the Lighting panel,
 * clicks `+ Point`, and records the projected NDC/screen position using
 * the live camera snapshot hook. Writes evidence under
 * `evidence/lowpoly-modler-z50/` (JSON + screenshots).
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const MAIN_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
)
const ROOT = path.resolve(process.env.LOWPOLY_FLOW_ROOT ?? MAIN_ROOT)
const OUT = path.resolve(
  process.env.LOWPOLY_FLOW_OUT ??
    path.join(MAIN_ROOT, 'evidence', 'lowpoly-modler-z50'),
)
const ARCHIVE = path.resolve(
  process.env.LOWPOLY_COLONY_PATH ??
    path.join(
      MAIN_ROOT,
      'docs/planning/2026-12-13-meridian-viewport-performance/research/meridian-colony.lowpoly',
    ),
)
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_FLOW_PORT ?? 4198)
const DEBUG_PORT = Number(process.env.LOWPOLY_FLOW_DEBUG_PORT ?? 9360)
const WIDTH = 1024
const HEIGHT = 730
const DPR = 1

mkdirSync(OUT, { recursive: true })
const PROFILE = path.join(OUT, 'chrome-profile-z50')
rmSync(PROFILE, { recursive: true, force: true })
mkdirSync(PROFILE, { recursive: true })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const vite = await createServer({
  root: ROOT,
  server: { host: '127.0.0.1', port: PORT, strictPort: true },
  logLevel: 'error',
})
await vite.listen()

const chrome = spawn(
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
    `--window-size=${WIDTH},${HEIGHT}`,
    'about:blank',
  ],
  { stdio: 'ignore' },
)

async function waitForEndpoint() {
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    try {
      const list = await fetch(
        `http://127.0.0.1:${DEBUG_PORT}/json/list`,
      ).then((r) => r.json())
      const page = list.find((entry) => entry.type === 'page')
      if (page !== undefined) return page.webSocketDebuggerUrl
    } catch {}
    await sleep(100)
  }
  throw new Error('Chrome DevTools endpoint did not start')
}

const socket = new WebSocket(await waitForEndpoint())
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true })
  socket.addEventListener('error', reject, { once: true })
})

let sequence = 0
const pending = new Map()
socket.addEventListener('message', (event) => {
  const message = JSON.parse(String(event.data))
  if (message.id === undefined) {
    if (message.method === 'Runtime.exceptionThrown') {
      console.error('PAGE EXCEPTION', JSON.stringify(message.params))
    }
    return
  }
  const waiter = pending.get(message.id)
  if (waiter === undefined) return
  pending.delete(message.id)
  if (message.error !== undefined) {
    waiter.reject(new Error(`${message.error.message} (${waiter.method})`))
  } else {
    waiter.resolve(message.result)
  }
})
function send(method, params = {}) {
  sequence += 1
  const id = sequence
  socket.send(JSON.stringify({ id, method, params }))
  return new Promise((resolve, reject) =>
    pending.set(id, { resolve, reject, method }),
  )
}
async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  })
  if (result.exceptionDetails !== undefined) {
    const detail = result.exceptionDetails.exception?.description ?? ''
    throw new Error(`${result.exceptionDetails.text} ${detail}`.trim())
  }
  return result.result.value
}
async function waitFor(expression, label, timeout = 90000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return
    await sleep(100)
  }
  throw new Error(`timeout waiting for ${label}`)
}
async function click(selector) {
  const clicked = await evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (node === null) return false
    node.click()
    return true
  })()`)
  if (!clicked) throw new Error(`missing click target ${selector}`)
}
async function setSelect(selector, value) {
  const changed = await evaluate(`(() => {
    const select = document.querySelector(${JSON.stringify(selector)})
    if (!(select instanceof HTMLSelectElement)) return false
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
    select.focus()
    setter.call(select, ${JSON.stringify(value)})
    select.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
  if (!changed) throw new Error(`missing select ${selector}`)
  await sleep(150)
}
async function screenshot(name) {
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(path.join(OUT, name), Buffer.from(shot.data, 'base64'))
}

const PROJECT_AND_CHECK = `(function measure() {
  const hook = window.__lowpolyL5j1ViewportDebug ?? window.__lowpolyViewportDebug
  const camera = typeof hook?.camera === 'function' ? hook.camera() : null
  if (camera === null) return { error: 'camera hook unavailable' }
  const host = document.querySelector('.viewport-host')
  const canvasNode = document.querySelector('canvas')
  const canvas = canvasNode?.getBoundingClientRect() ?? null
  if (canvas === null) return { error: 'canvas missing' }
  const lighting = window.lowpolyEditorApi.inspectDetails({ kind: 'lighting' })
  const lights = lighting.authored?.pointLights ?? []
  const selectedId = host?.dataset.selectedPointLightId ?? ''
  const light = lights.find((entry) => entry.id === selectedId) ?? lights[lights.length - 1] ?? null
  if (light === null) return { error: 'point light missing' }

  const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z })
  const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z
  const cross = (a, b) => ({
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  })
  const norm = (a) => {
    const length = Math.hypot(a.x, a.y, a.z)
    return { x: a.x / length, y: a.y / length, z: a.z / length }
  }
  const position = light.position
  const delta = sub(position, camera.position)
  const forward = norm(sub(camera.target, camera.position))
  const right = norm(cross(forward, { x: 0, y: 1, z: 0 }))
  const up = cross(right, forward)
  const xLocal = dot(delta, right)
  const yLocal = dot(delta, up)
  const depth = dot(delta, forward)

  let ndcX
  let ndcY
  let gizmoRadiusPx
  if (camera.projection === 'orthographic') {
    const orthoHeight = camera.orthoHeight
    const orthoSize = orthoHeight / 2
    ndcX = xLocal / (orthoSize * camera.aspect)
    ndcY = yLocal / orthoSize
    const factor = orthoHeight / 1
    const worldRadius = 0.6 * factor * 0.85 / 4
    gizmoRadiusPx = worldRadius * (canvas.height / orthoHeight)
  } else {
    const fovDegrees = camera.fovDegrees ?? 45
    const tanHalf = Math.tan((fovDegrees * Math.PI) / 360)
    ndcX = xLocal / (depth * tanHalf * camera.aspect)
    ndcY = yLocal / (depth * tanHalf)
    const worldDistance = Math.hypot(delta.x, delta.y, delta.z)
    const factor = worldDistance * Math.min(1.9 * tanHalf, 7)
    const worldRadius = 0.6 * factor * 0.85 / 4
    // Approximate pixels per world unit at the lamp depth.
    const pixelsPerWorld = Math.max(
      canvas.height / (2 * depth * tanHalf),
      canvas.width / (2 * depth * tanHalf * camera.aspect),
    )
    gizmoRadiusPx = worldRadius * pixelsPerWorld
  }

  const screenX = canvas.left + ((ndcX + 1) / 2) * canvas.width
  const screenY = canvas.top + ((1 - ndcY) / 2) * canvas.height
  const bounds = {
    left: screenX - gizmoRadiusPx,
    right: screenX + gizmoRadiusPx,
    top: screenY - gizmoRadiusPx,
    bottom: screenY + gizmoRadiusPx,
  }
  const rectOf = (selector) => {
    const node = document.querySelector(selector)
    if (node === null) return null
    const rect = node.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    return { selector, left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height }
  }
  const overlays = [
    '.toolbar',
    '.lighting-panel-body',
    '.viewport-sun-overlay',
    '.sun-dial',
    '.viewport-help',
    '.viewport-help-panel',
  ].map(rectOf).filter((entry) => entry !== null)
  const intersects = (a, b) =>
    a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
  const transientSelectors = new Set(['.lighting-panel-body'])
  const allOverlayHits = overlays
    .filter((overlay) => intersects(bounds, overlay))
    .map((overlay) => overlay.selector)
  const allPointOverlayHits = overlays
    .filter((overlay) => screenX >= overlay.left && screenX <= overlay.right && screenY >= overlay.top && screenY <= overlay.bottom)
    .map((overlay) => overlay.selector)
  const transientOverlayHits = allOverlayHits.filter((selector) =>
    transientSelectors.has(selector),
  )
  const transientPointOverlayHits = allPointOverlayHits.filter((selector) =>
    transientSelectors.has(selector),
  )
  const overlayHits = allOverlayHits.filter(
    (selector) => !transientSelectors.has(selector),
  )
  const pointOverlayHits = allPointOverlayHits.filter(
    (selector) => !transientSelectors.has(selector),
  )
  const insideCanvas =
    bounds.left >= canvas.left &&
    bounds.right <= canvas.right &&
    bounds.top >= canvas.top &&
    bounds.bottom <= canvas.bottom
  const pointInsideCanvas =
    screenX >= canvas.left &&
    screenX <= canvas.right &&
    screenY >= canvas.top &&
    screenY <= canvas.bottom

  return {
    camera,
    pointLight: light,
    pointLights: lights,
    selectedPointLightId: selectedId,
    pointLightGizmo: host?.dataset.pointLightGizmo ?? '',
    canvas: {
      left: canvas.left,
      top: canvas.top,
      right: canvas.right,
      bottom: canvas.bottom,
      width: canvas.width,
      height: canvas.height,
    },
    projection: {
      ndc: { x: ndcX, y: ndcY },
      screen: { x: screenX, y: screenY },
      depth,
      insideCanvas: pointInsideCanvas,
      safeMargin: 0.32,
      withinSafeMargin: Math.abs(ndcX) <= 0.32 + 1e-9 && Math.abs(ndcY) <= 0.32 + 1e-9,
      pointOverlayHits,
      transientPointOverlayHits,
    },
    gizmo: {
      radiusPx: gizmoRadiusPx,
      bounds,
      insideCanvas,
      overlayHits,
      transientOverlayHits,
    },
    overlays,
    checks: {
      canvasInside: insideCanvas && pointInsideCanvas,
      safeNdcMargin: Math.abs(ndcX) <= 0.32 + 1e-9 && Math.abs(ndcY) <= 0.32 + 1e-9,
      pointClearOfOverlays: pointOverlayHits.length === 0,
      gizmoClearOfOverlays: overlayHits.length === 0,
      gizmoVisible: (host?.dataset.pointLightGizmo ?? '') === 'true',
    },
  }
})()`

let result = null
try {
  await send('Page.enable')
  await send('Runtime.enable')
  await send('DOM.enable')
  await send('Emulation.setDeviceMetricsOverride', {
    width: WIDTH,
    height: HEIGHT,
    deviceScaleFactor: DPR,
    mobile: false,
  })
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.__lowpolyZ50Probe = true`,
  })
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
  await waitFor(`document.querySelector('.app') !== null`, 'app load')
  await waitFor(
    `typeof window.lowpolyEditorApi?.execute === 'function'`,
    'live editor API',
  )

  const documentNode = await send('DOM.getDocument', { depth: -1 })
  const input = await send('DOM.querySelector', {
    nodeId: documentNode.root.nodeId,
    selector: '[data-project-file-input]',
  })
  if (input.nodeId === 0) throw new Error('project file input not found')
  await send('DOM.setFileInputFiles', {
    files: [ARCHIVE],
    nodeId: input.nodeId,
  })
  await sleep(600)
  const dialog = await evaluate(
    `document.querySelector('[data-dirty-project-dialog]') !== null`,
  )
  if (dialog) await click('[data-dirty-project-discard]')
  await waitFor(
    `document.querySelector('.app')?.dataset.partCount === '1592'`,
    'Meridian Colony parts',
  )
  await setSelect('[data-named-camera-select]', 'meridian-camera-hero')
  await sleep(800)
  await waitFor(
    `document.querySelector('[data-animation-active-clip-id]') !== null`,
    'animation status attributes',
  )

  await click('[data-lighting-panel-toggle]')
  await waitFor(
    `document.querySelector('[data-lighting-panel]') !== null`,
    'lighting panel open',
  )
  await click('[data-point-add]')
  await waitFor(
    `document.querySelector('.viewport-host')?.dataset.pointLightGizmo === 'true'`,
    'point light gizmo selected',
  )
  await waitFor(
    `document.querySelector('.viewport-host')?.dataset.selectedPointLightId !== ''`,
    'selected point light id',
  )
  await sleep(700)
  const withPanelOpen = await evaluate(PROJECT_AND_CHECK)
  await screenshot('z50-point-light-panel-open.png')

  await click('[data-lighting-panel-toggle]')
  await waitFor(
    `document.querySelector('[data-lighting-panel]') === null`,
    'lighting panel closed',
  )
  await sleep(300)
  const withPanelClosed = await evaluate(PROJECT_AND_CHECK)
  await screenshot('z50-point-light-hero.png')

  result = {
    issue: 'lowpoly-modler-z50',
    generatedAt: new Date().toISOString(),
    appRoot: ROOT,
    appCommit: (() => {
      try {
        return execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], {
          encoding: 'utf8',
        }).trim()
      } catch {
        return null
      }
    })(),
    archive: ARCHIVE,
    viewport: { width: WIDTH, height: HEIGHT, dpr: DPR },
    host: {
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      cpu: os.cpus()[0]?.model ?? null,
    },
    withPanelOpen,
    withPanelClosed,
    checks: {
      panelOpenCanvasInside: withPanelOpen.checks?.canvasInside === true,
      panelOpenSafeNdcMargin: withPanelOpen.checks?.safeNdcMargin === true,
      panelOpenPointClearOfOverlays:
        withPanelOpen.checks?.pointClearOfOverlays === true,
      panelOpenGizmoClearOfOverlays:
        withPanelOpen.checks?.gizmoClearOfOverlays === true,
      panelOpenGizmoVisible: withPanelOpen.checks?.gizmoVisible === true,
      panelClosedCanvasInside: withPanelClosed.checks?.canvasInside === true,
      panelClosedSafeNdcMargin: withPanelClosed.checks?.safeNdcMargin === true,
      panelClosedPointClearOfOverlays:
        withPanelClosed.checks?.pointClearOfOverlays === true,
      panelClosedGizmoClearOfOverlays:
        withPanelClosed.checks?.gizmoClearOfOverlays === true,
      panelClosedGizmoVisible: withPanelClosed.checks?.gizmoVisible === true,
    },
  }
  writeFileSync(
    path.join(OUT, 'point-light-placement.json'),
    `${JSON.stringify(result, null, 2)}\n`,
  )
  console.log(JSON.stringify(result, null, 2))
  const failed = Object.entries(result.checks).filter(
    ([, value]) => value !== true,
  )
  if (failed.length > 0) {
    console.error(`CHECK FAILURES: ${failed.map(([key]) => key).join(', ')}`)
    process.exitCode = 1
  }
} finally {
  try {
    socket.close()
  } catch {}
  chrome.kill('SIGTERM')
  await vite.close()
  await sleep(250)
  rmSync(PROFILE, { recursive: true, force: true })
}
