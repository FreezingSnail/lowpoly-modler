/**
 * FL8.6 camera helper layer + collapsible clean output monitor flow.
 *
 * Boots the real Vite app in headless Chrome via CDP and drives:
 * - capture/set an explicit Output camera and open the docked monitor;
 * - verify the clean 384px-capped preview, gate changes and key identity;
 * - orbit the editor while the monitor camera/preview stays fixed;
 * - enable camera helpers, drag the output camera target once and Undo;
 * - hide the monitor and verify preview frame work stops;
 * - narrow 1024x700 layout containment.
 *
 * Usage: node test/desktop/dom/camera-monitor-flow.mjs
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-fl8.6')
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_MONITOR_PORT ?? 4266)
const DEBUG_PORT = Number(process.env.LOWPOLY_MONITOR_DEBUG_PORT ?? 9426)
const PROFILE = path.join(OUT, 'chrome-profile')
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
      }
    })
    socket.addEventListener('close', () => {
      for (const waiter of this.pending.values()) waiter.reject(new Error('DevTools socket closed'))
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
  close() { this.socket.close() }
}

async function waitForEndpoint(timeout = 20000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    try {
      const list = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`).then((r) => r.json())
      const page = list.find((entry) => entry.type === 'page')
      if (page !== undefined) return page.webSocketDebuggerUrl
    } catch {}
    await sleep(100)
  }
  throw new Error('Chrome DevTools endpoint did not start')
}

async function connect() {
  const socket = new WebSocket(await waitForEndpoint())
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  return new Cdp(socket)
}

let cdp
async function evaluate(expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true })
  if (result.exceptionDetails !== undefined) {
    throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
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
async function setViewport(width, height) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
  await waitFor(`window.innerWidth === ${width} && window.innerHeight === ${height}`, `viewport ${width}x${height}`)
  await sleep(180)
}
async function screenshot(name) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(path.join(OUT, name), Buffer.from(shot.data, 'base64'))
}
async function click(selector) {
  const ok = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!(el instanceof HTMLElement)) return false; el.click(); return true })()`)
  if (!ok) throw new Error(`click failed: ${selector}`)
  await sleep(180)
}
async function mouseDrag(from, to, steps = 4) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, button: 'none', buttons: 0 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 })
  await sleep(50)
  for (let step = 1; step <= steps; step += 1) {
    const t = step / steps
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: from.x + (to.x - from.x) * t,
      y: from.y + (to.y - from.y) * t,
      button: 'left',
      buttons: 1,
    })
    await sleep(35)
  }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 })
  await sleep(220)
}
async function clickText(text) {
  const ok = await evaluate(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent?.trim() === ${JSON.stringify(text)}); if (!(b instanceof HTMLElement)) return false; b.click(); return true })()`)
  if (!ok) throw new Error(`clickText failed: ${text}`)
  await sleep(220)
}
async function centerOf(selector) {
  return evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!(el instanceof HTMLElement)) return null; const b = el.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2, width: b.width, height: b.height, left: b.left, top: b.top, right: b.right, bottom: b.bottom } })()`)
}
async function monitorState() {
  return evaluate(`(() => {
    const panel = document.querySelector('[data-output-monitor-panel]')
    const img = document.querySelector('[data-output-monitor-preview]')
    const body = document.querySelector('[data-output-monitor]')
    const frame = document.querySelector('[data-output-monitor-frame]')
    const rect = (el) => el ? (() => { const b = el.getBoundingClientRect(); return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height } })() : null
    return {
      open: panel?.getAttribute('data-output-monitor-open') ?? null,
      active: panel?.getAttribute('data-output-monitor-active') ?? null,
      pending: panel?.getAttribute('data-output-monitor-pending') ?? null,
      frames: Number(panel?.getAttribute('data-output-monitor-frames') ?? '0'),
      starts: Number(panel?.getAttribute('data-output-monitor-starts') ?? '0'),
      disposed: Number(panel?.getAttribute('data-output-monitor-disposed') ?? '0'),
      skippedHidden: Number(panel?.getAttribute('data-output-monitor-skipped-hidden') ?? '0'),
      key: img?.getAttribute('data-output-monitor-key') ?? null,
      revision: img?.getAttribute('data-output-monitor-revision') ?? null,
      frame: img?.getAttribute('data-output-monitor-playhead-frame') ?? null,
      previewWidth: Number(img?.getAttribute('data-output-monitor-width') ?? '0'),
      previewHeight: Number(img?.getAttribute('data-output-monitor-height') ?? '0'),
      src: img?.getAttribute('src') ?? null,
      naturalWidth: img?.naturalWidth ?? 0,
      naturalHeight: img?.naturalHeight ?? 0,
      hasBody: body !== null,
      status: document.querySelector('[data-output-monitor-status]')?.textContent ?? null,
      panelRect: rect(panel),
      bodyRect: rect(body),
      frameRect: rect(frame),
      viewportRect: rect(document.querySelector('#workspace-viewport')),
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }
  })()`)
}
async function cameraState() {
  return evaluate(`window.__lowpolyViewportCamera8kv?.getCameraState() ?? null`)
}
async function targetFields() {
  return evaluate(`(() => {
    const read = (field) => document.querySelector('[data-camera-inspector-field="' + field + '"]')?.value ?? null
    return { x: read('targetX'), y: read('targetY'), z: read('targetZ') }
  })()`)
}
async function openManage() {
  const open = await evaluate(`(() => {
    const details = document.querySelector('[data-camera-manage]')
    if (!(details instanceof HTMLDetailsElement)) return false
    if (!details.open) details.open = true
    return details.open
  })()`)
  if (!open) throw new Error('camera Manage did not open')
  await sleep(180)
}
async function closeManage() {
  await evaluate(`(() => { const details = document.querySelector('[data-camera-manage]'); if (details instanceof HTMLDetailsElement) details.open = false; return true })()`)
  await sleep(120)
}

const evidence = {
  issue: 'lowpoly-modler-fl8.6',
  startedAt: new Date().toISOString(),
  steps: {},
  checks: {},
  screenshots: [],
}
function check(name, pass, details) {
  evidence.checks[name] = { pass: Boolean(pass), details }
  if (!pass) throw new Error(`Check failed: ${name} ${JSON.stringify(details)}`)
}

let vite
let chrome
try {
  if (!existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME}`)
  vite = await createServer({ root: ROOT, server: { host: '127.0.0.1', port: PORT, strictPort: true }, logLevel: 'error' })
  await vite.listen()
  chrome = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--enable-unsafe-swiftshader', '--use-angle=swiftshader',
    `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${PROFILE}`, '--no-first-run', '--hide-scrollbars', 'about:blank',
  ], { stdio: 'ignore' })
  cdp = await connect()
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await setViewport(1280, 800)
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
  await waitFor(`document.querySelector('#workspace-viewport canvas') !== null`, 'app viewport load')
  await sleep(900)

  // Add one box part.
  await evaluate(`(() => { document.querySelector('.add-button')?.click(); return true })()`)
  await waitFor(`[...document.querySelectorAll('.add-menu button')].some((b) => b.textContent?.trim() === 'Box')`, 'Box add item')
  await evaluate(`(() => { const b = [...document.querySelectorAll('.add-menu button')].find((x) => x.textContent?.trim() === 'Box'); b?.click(); return true })()`)
  await waitFor(`document.querySelectorAll('[data-part-row]').length > 0`, 'part added')
  await sleep(400)

  // Capture an explicit output camera.
  await openManage()
  await evaluate(`(() => {
    const input = document.querySelector('.named-camera-name')
    if (!(input instanceof HTMLInputElement)) return false
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, 'Dock Shot')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await sleep(120)
  await click('[data-named-camera-capture]')
  await waitFor(`[...document.querySelectorAll('[data-named-camera-select] option')].some((o) => o.textContent === 'Dock Shot')`, 'camera captured')
  await click('[data-named-camera-output]')
  await waitFor(`document.querySelector('[data-named-camera-output]')?.getAttribute('aria-pressed') === 'true'`, 'output camera set')
  const originalTarget = await targetFields()
  const outputCameraCount = await evaluate(`document.querySelectorAll('[data-camera-inspector-field]').length`)
  await closeManage()

  // Open the collapsible clean output monitor.
  await click('[data-output-monitor-toggle]')
  await waitFor(`document.querySelector('[data-output-monitor-preview]')?.naturalWidth > 0`, 'clean monitor preview rendered')
  await waitFor(`document.querySelector('[data-output-monitor-panel]')?.getAttribute('data-output-monitor-active') === 'false'`, 'monitor idle')
  let openState = await monitorState()
  check('monitor-opens-clean-square', openState.open === 'true' && openState.hasBody && openState.previewWidth === 384 && openState.previewHeight === 384 && openState.naturalWidth === 384 && openState.naturalHeight === 384, openState)
  evidence.steps.open = openState
  await screenshot('01-monitor-open.png'); evidence.screenshots.push('01-monitor-open.png')

  // Change gate to landscape: proportional capped resolution + new key.
  await evaluate(`(() => {
    const select = document.querySelector('[data-output-monitor-gate]')
    if (!(select instanceof HTMLSelectElement)) return false
    const option = [...select.options].find((o) => o.value === 'landscape')
    if (!option) return false
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
    setter.call(select, option.value)
    select.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
  await waitFor(`document.querySelector('[data-output-monitor-preview]')?.getAttribute('data-output-monitor-width') === '384' && document.querySelector('[data-output-monitor-preview]')?.getAttribute('data-output-monitor-height') === '216'`, 'landscape monitor render gate')
  let landscapeState = await monitorState()
  check('monitor-gate-resizes-proportionally', landscapeState.key !== openState.key && landscapeState.previewWidth === 384 && landscapeState.previewHeight === 216 && landscapeState.naturalWidth === 384 && landscapeState.naturalHeight === 216, landscapeState)
  evidence.steps.landscapeGate = landscapeState

  // Orbit the editor around the subject while the monitor stays fixed.
  const viewportRect = await evaluate(`(() => { const b = document.querySelector('#workspace-viewport').getBoundingClientRect(); return { left: b.left, top: b.top, width: b.width, height: b.height } })()`)
  const orbitFrom = { x: viewportRect.left + viewportRect.width * 0.28, y: viewportRect.top + viewportRect.height * 0.62 }
  const orbitTo = { x: orbitFrom.x + 95, y: orbitFrom.y - 34 }
  const orbitBefore = await cameraState()
  const previewBeforeOrbit = await monitorState()
  await mouseDrag(orbitFrom, orbitTo)
  const orbitAfter = await cameraState()
  const previewAfterOrbit = await monitorState()
  check('editor-orbits-monitor-stays-fixed', orbitBefore !== null && orbitAfter !== null && JSON.stringify(orbitBefore.position) !== JSON.stringify(orbitAfter.position) && previewAfterOrbit.key === previewBeforeOrbit.key && previewAfterOrbit.src === previewBeforeOrbit.src && previewAfterOrbit.frames === previewBeforeOrbit.frames, { orbitBefore, orbitAfter, before: previewBeforeOrbit, after: previewAfterOrbit })
  evidence.steps.orbit = { before: orbitBefore, after: orbitAfter, previewBefore: previewBeforeOrbit, previewAfter: previewAfterOrbit }
  await screenshot('02-monitor-fixed-after-orbit.png'); evidence.screenshots.push('02-monitor-fixed-after-orbit.png')

  // A saved output camera alone must not clutter the modeling viewport.
  const helpersHidden = `document.querySelector('.viewport-host')?.getAttribute('data-camera-helpers') === 'none' && document.querySelector('[data-camera-helper-handle]') === null`
  await waitFor(helpersHidden, 'camera helpers hidden by default')

  // Enable camera helpers and drag the output camera target once.
  await click('[data-output-monitor-camera-helpers]')
  await waitFor(`document.querySelector('.viewport-host')?.getAttribute('data-camera-helpers-mode') === 'true' && document.querySelector('[data-camera-helper-handle]') !== null`, 'camera helpers enabled')
  const handle = await centerOf('[data-camera-helper-handle][data-camera-helper-output="true"]')
  check('target-handle-present-in-camera-mode', handle !== null && handle.width > 0, handle)
  await screenshot('03-camera-helpers.png'); evidence.screenshots.push('03-camera-helpers.png')
  const framesBeforeDrag = (await monitorState()).frames
  await mouseDrag({ x: handle.x, y: handle.y }, { x: handle.x + 46, y: handle.y - 24 }, 5)
  await waitFor(`document.querySelector('[data-camera-inspector-field="targetX"]')?.value !== ${JSON.stringify(originalTarget.x)} || document.querySelector('[data-camera-inspector-field="targetY"]')?.value !== ${JSON.stringify(originalTarget.y)} || document.querySelector('[data-camera-inspector-field="targetZ"]')?.value !== ${JSON.stringify(originalTarget.z)}`, 'target drag updated camera record')
  await waitFor(`document.querySelector('[data-output-monitor-panel]')?.getAttribute('data-output-monitor-active') === 'false' && Number(document.querySelector('[data-output-monitor-panel]')?.getAttribute('data-output-monitor-frames') ?? '0') > ${framesBeforeDrag}`, 'monitor re-rendered after target edit')
  const draggedTarget = await targetFields()
  const draggedState = await monitorState()
  check('target-drag-commits-one-edit-and-refreshes-monitor', draggedTarget.x !== originalTarget.x || draggedTarget.y !== originalTarget.y || draggedTarget.z !== originalTarget.z, { originalTarget, draggedTarget, framesBeforeDrag, framesAfter: draggedState.frames })
  evidence.steps.targetDrag = { originalTarget, draggedTarget, framesBeforeDrag, framesAfter: draggedState.frames, state: draggedState }
  await screenshot('04-target-dragged.png'); evidence.screenshots.push('04-target-dragged.png')

  // One Undo restores the exact target and keyed monitor commits the new revision.
  await clickText('Undo')
  await sleep(400)
  const undoneTarget = await targetFields()
  check('single-undo-restores-target', undoneTarget.x === originalTarget.x && undoneTarget.y === originalTarget.y && undoneTarget.z === originalTarget.z, { originalTarget, draggedTarget, undoneTarget })
  evidence.steps.undo = { originalTarget, draggedTarget, undoneTarget }

  await click('[data-output-monitor-camera-helpers]')
  await waitFor(helpersHidden, 'camera helpers removed when camera editing ends')

  // Hide monitor: preview work stops while hidden and resources release.
  await click('[data-output-monitor-toggle]')
  await waitFor(`document.querySelector('[data-output-monitor-panel]')?.getAttribute('data-output-monitor-open') === 'false' && document.querySelector('[data-output-monitor]') === null`, 'monitor hidden')
  const hiddenStart = await monitorState()
  await sleep(350)
  const hiddenIdle = await monitorState()
  await mouseDrag(orbitFrom, { x: orbitFrom.x - 70, y: orbitFrom.y + 28 })
  await sleep(450)
  const hiddenAfterOrbit = await monitorState()
  check('hidden-monitor-stops-preview-work', hiddenStart.frames === hiddenIdle.frames && hiddenIdle.frames === hiddenAfterOrbit.frames && hiddenAfterOrbit.active === 'false' && hiddenAfterOrbit.disposed >= 1, { hiddenStart, hiddenIdle, hiddenAfterOrbit })
  evidence.steps.hidden = { hiddenStart, hiddenIdle, hiddenAfterOrbit }
  await screenshot('05-monitor-hidden.png'); evidence.screenshots.push('05-monitor-hidden.png')

  // Narrow desktop layout containment at 1024x700 with monitor open.
  await setViewport(1024, 700)
  await click('[data-output-monitor-toggle]')
  await waitFor(`document.querySelector('[data-output-monitor-preview]')?.naturalWidth > 0`, 'monitor reopened at narrow size')
  await sleep(250)
  const narrowState = await monitorState()
  check('narrow-desktop-monitor-contained', narrowState.scrollWidth <= narrowState.innerWidth + 1 && narrowState.bodyRect !== null && narrowState.bodyRect.left >= narrowState.viewportRect.left - 1 && narrowState.bodyRect.right <= narrowState.viewportRect.right + 1 && narrowState.bodyRect.top >= narrowState.viewportRect.top - 1 && narrowState.bodyRect.bottom <= narrowState.viewportRect.bottom + 1, narrowState)
  evidence.steps.narrow = narrowState
  await screenshot('06-narrow-1024x700.png'); evidence.screenshots.push('06-narrow-1024x700.png')

  evidence.finishedAt = new Date().toISOString()
  evidence.ok = Object.values(evidence.checks).every((entry) => entry.pass)
  writeFileSync(path.join(OUT, 'camera-monitor-flow.json'), `${JSON.stringify(evidence, null, 2)}\n`)
  console.log(JSON.stringify({ ok: evidence.ok, checks: evidence.checks, steps: Object.fromEntries(Object.entries(evidence.steps).map(([k, v]) => [k, k === 'orbit' ? { moved: true } : v])) }, null, 2))
} catch (error) {
  evidence.finishedAt = new Date().toISOString()
  evidence.ok = false
  evidence.error = error instanceof Error ? error.stack ?? error.message : String(error)
  try {
    evidence.debug = await evaluate(`({
      panel: document.querySelector('[data-output-monitor-panel]')?.outerHTML ?? null,
      status: document.querySelector('[data-output-monitor-status]')?.textContent ?? null,
      empty: document.querySelector('[data-output-monitor-empty]')?.textContent ?? null,
      preview: document.querySelector('[data-output-monitor-preview]')?.outerHTML ?? null,
      body: document.querySelector('[data-output-monitor]')?.outerHTML?.slice(0, 1200) ?? null,
    })`)
  } catch {}
  try { writeFileSync(path.join(OUT, 'camera-monitor-flow.json'), `${JSON.stringify(evidence, null, 2)}\n`) } catch {}
  console.error(error)
  process.exitCode = 1
} finally {
  try { cdp?.close() } catch {}
  try { chrome?.kill('SIGTERM') } catch {}
  try { await vite?.close() } catch {}
}
