/**
 * Browser probe for reachable camera/mode toolbar controls (lowpoly-modler-aoz).
 *
 * Runs the real Vite app in headless Chrome via CDP. At 1024x700, 1280x800
 * and 1440x900 it asserts every visible toolbar control sits inside the
 * viewport (no clipping, no horizontal page scroll), drives the explicit
 * Object/Shape/Paint/Animate mode buttons and the 4/5/6 shortcuts, opens
 * Export and saved-camera Manage with pointer and keyboard, captures a
 * long-named saved camera through Manage, and uses Undo + quick views.
 *
 * Usage: node test/desktop/dom/toolbar-layout-flow.mjs
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-aoz')
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_TOOLBAR_PORT ?? 4231)
const DEBUG_PORT = Number(process.env.LOWPOLY_TOOLBAR_DEBUG_PORT ?? 9391)
const PROFILE = path.join(OUT, 'chrome-profile')
const LONG_CAMERA = 'VeryLongSavedCameraNameWithoutSpacesThatMustNotPushTheToolbarOffscreenAt1024'

mkdirSync(OUT, { recursive: true })
rmSync(PROFILE, { recursive: true, force: true })
mkdirSync(PROFILE, { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

class Cdp {
  constructor(socket) {
    this.socket = socket; this.nextId = 0; this.pending = new Map()
    socket.addEventListener('message', (e) => {
      const m = JSON.parse(String(e.data))
      if (m.id !== undefined) {
        const w = this.pending.get(m.id); this.pending.delete(m.id)
        if (m.error !== undefined) w.reject(new Error(`${w.method}: ${m.error.message}`))
        else w.resolve(m.result)
        return
      }
    })
    socket.addEventListener('close', () => { for (const w of this.pending.values()) w.reject(new Error('DevTools socket closed')) })
  }
  send(method, params = {}) {
    const id = ++this.nextId
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject, method }); this.socket.send(JSON.stringify({ id, method, params })) })
  }
  close() { this.socket.close() }
}
async function waitForEndpoint(timeout = 20000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    try {
      const list = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`).then((r) => r.json())
      const page = list.find((x) => x.type === 'page')
      if (page !== undefined) return page.webSocketDebuggerUrl
    } catch {}
    await sleep(100)
  }
  throw new Error('Chrome DevTools endpoint did not start')
}
async function connect() {
  const socket = new WebSocket(await waitForEndpoint())
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }) })
  return new Cdp(socket)
}
let cdp
async function evaluate(expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true })
  if (result.exceptionDetails !== undefined) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
  return result.result.value
}
async function waitFor(expression, label, timeout = 20000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) { if (await evaluate(expression)) return; await sleep(50) }
  throw new Error(`timed out waiting for ${label}`)
}
async function screenshot(name) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(path.join(OUT, name), Buffer.from(shot.data, 'base64'))
}
async function setViewport(width, height) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
  await waitFor(`window.innerWidth === ${width} && window.innerHeight === ${height}`, `viewport ${width}x${height}`)
  await sleep(150)
}
function assert(cond, msg) { if (!cond) throw new Error(`Check failed: ${msg}`) }

const measureExpression = `(() => {
  const toolbar = document.querySelector('.toolbar')
  const controls = []
  const clipped = []
  for (const el of toolbar?.querySelectorAll('button, summary, select, input') ?? []) {
    if (el.offsetParent === null && el.tagName !== 'SUMMARY') continue
    const type = el.getAttribute('type') || ''
    if (type === 'file') continue
    const box = el.getBoundingClientRect()
    if (box.width === 0 || box.height === 0) continue
    const label = el.getAttribute('aria-label') || el.textContent?.trim().slice(0, 40) || el.getAttribute('data-tool') || el.placeholder || ''
    controls.push({ tag: el.tagName, label, dataTool: el.getAttribute('data-tool') ?? '', left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width })
    if (box.left < -1.5 || box.right > window.innerWidth + 1.5 || box.top < -1.5) clipped.push({ tag: el.tagName, label, left: box.left, right: box.right, top: box.top })
  }
  const rect = (el) => el ? (() => { const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height } })() : null
  const modePressed = {}
  for (const b of document.querySelectorAll('[data-mode]')) modePressed[b.getAttribute('data-mode')] = b.getAttribute('aria-pressed')
  const select = document.querySelector('[data-named-camera-select]')
  return {
    innerWidth: window.innerWidth, innerHeight: window.innerHeight,
    docScrollWidth: document.documentElement.scrollWidth, bodyScrollWidth: document.body.scrollWidth,
    mode: document.querySelector('.app')?.dataset.editorMode ?? '',
    modePressed,
    toolbar: rect(toolbar),
    controls, clipped,
    cameraSelect: rect(select),
    cameraOptions: [...(select?.options ?? [])].map((o) => o.textContent),
    exportOpen: document.querySelector('[data-export-menu]')?.open ?? null,
    cameraManageOpen: document.querySelector('[data-camera-manage]')?.open ?? null,
  }
})()`

async function measure(label) {
  const m = await evaluate(measureExpression)
  assert(m.docScrollWidth <= m.innerWidth + 1, `${label}: no horizontal page scroll (${m.docScrollWidth} <= ${m.innerWidth})`)
  assert(m.clipped.length === 0, `${label}: no clipped toolbar controls ${JSON.stringify(m.clipped)}`)
  assert(m.toolbar !== null && m.toolbar.bottom <= m.innerHeight + 1, `${label}: toolbar fully on screen (bottom ${m.toolbar?.bottom} <= ${m.innerHeight})`)
  for (const mode of ['object', 'shape', 'paint', 'animate']) {
    assert(mode in m.modePressed, `${label}: explicit ${mode} button present`)
    const c = m.controls.find((x) => x.dataTool === mode)
    assert(c !== undefined, `${label}: ${mode} button visible in viewport`)
  }
  for (const text of ['Undo', 'Redo', 'Frame Selection', 'Frame Scene', 'Export formats', 'Manage saved cameras', 'Front', 'Side', 'Top', '3D']) {
    assert(m.controls.some((c) => c.label === text), `${label}: quick control ${text} visible; labels=${JSON.stringify(m.controls.map((c) => c.label))}`)
  }
  return m
}

async function clickSelector(selector) {
  const ok = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!(el instanceof HTMLElement)) return false; el.click(); return true })()`)
  assert(ok, `click ${selector}`); await sleep(120)
}
async function clickText(text) {
  const ok = await evaluate(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent?.trim() === ${JSON.stringify(text)}); if (!(b instanceof HTMLElement)) return false; b.click(); return true })()`)
  assert(ok, `clickText ${text}`); await sleep(120)
}
async function centerOf(selector) {
  return evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2, width: b.width } })()`)
}
async function pointerClick(selector) {
  const c = await centerOf(selector); assert(c !== null, `pointer target ${selector}`)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: c.x, y: c.y, button: 'left', buttons: 1, clickCount: 1 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c.x, y: c.y, button: 'left', buttons: 0, clickCount: 1 })
  await sleep(150); return c
}
async function jumpToSection(target) {
  const selector = `.panel-jumps button[data-sidebar-jump="${target}"]`
  await pointerClick(selector)
  const reached = await evaluate(`(() => {
    const section = document.querySelector(${JSON.stringify(target)})
    const heading = section?.closest('[role=tabpanel]')?.querySelector('.panel-heading')
    const footer = document.querySelector('.panel-footer')
    if (!section || !heading || !footer || document.activeElement !== section) return false
    const top = section.getBoundingClientRect().top
    return top >= heading.getBoundingClientRect().bottom - 1 && top < footer.getBoundingClientRect().top
  })()`)
  assert(reached, `sidebar jump focuses and reveals ${target}`)
}

async function pressKey(key, code, vk) {
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk })
  await sleep(150)
}
async function modeIs(mode) { return evaluate(`document.querySelector('.app')?.dataset.editorMode === ${JSON.stringify(mode)}`) }
async function addPart() {
  const added = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    document.querySelector('.add-button')?.click()
    let labels = []
    for (let i = 0; i < 60; i += 1) {
      await sleep(25)
      const items = [...document.querySelectorAll('.add-menu button')]
      labels = items.map((b) => b.textContent?.trim())
      const item = items.find((b) => b.textContent?.trim() === 'Box') ?? items[0]
      if (item instanceof HTMLElement) { item.click(); break }
    }
    for (let i = 0; i < 60; i += 1) {
      await sleep(25)
      if (document.querySelectorAll('[data-part-row]').length > 0) break
    }
    return { count: document.querySelectorAll('[data-part-row]').length, labels, mode: document.querySelector('.app')?.dataset.editorMode }
  })()`)
  assert(added.count > 0, `part added (${JSON.stringify(added)})`); return added.count
}
async function setNamedCameraName(name) {
  const ok = await evaluate(`(() => {
    const input = document.querySelector('.named-camera-name')
    if (!(input instanceof HTMLInputElement)) return false
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, ${JSON.stringify(name)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  assert(ok, 'camera name input'); await sleep(120)
}

async function main() {
  if (!existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME}. Set CHROME_PATH.`)
  const vite = await createServer({ root: ROOT, server: { host: '127.0.0.1', port: PORT, strictPort: true }, logLevel: 'error' })
  await vite.listen()
  const chrome = spawn(CHROME, ['--headless=new', '--no-sandbox', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${PROFILE}`, '--no-first-run', '--hide-scrollbars', 'about:blank'], { stdio: 'ignore' })
  const evidence = { issue: 'lowpoly-modler-aoz', startedAt: new Date().toISOString(), sizes: [], actions: {}, screenshots: [], limits: [] }
  try {
    cdp = await connect()
    await cdp.send('Page.enable'); await cdp.send('Runtime.enable')
    await setViewport(1440, 900)
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
    await waitFor(`document.querySelector('.workspace') !== null`, 'app load')
    await sleep(700)

    // Baseline layout at all acceptance sizes (Object mode).
    for (const [w, h] of [[1024, 700], [1280, 800], [1440, 900]]) {
      await setViewport(w, h)
      const m = await measure(`${w}x${h} object`)
      evidence.sizes.push({ label: `${w}x${h}`, mode: 'object', toolbar: m.toolbar, controlCount: m.controls.length, docScrollWidth: m.docScrollWidth, innerWidth: m.innerWidth, cameraSelectWidth: m.cameraSelect?.width })
      await screenshot(`${w}x${h}-object.png`); evidence.screenshots.push(`${w}x${h}-object.png`)
    }

    for (const target of ['[data-normal-bake-panel]', '[data-part-tools]', '[data-session-checkpoints]', '[data-parts-navigation]']) {
      await jumpToSection(target)
    }

    // Pointer mode tour at 1024x700 incl. explicit Object from each mode.
    await setViewport(1024, 700)
    assert(await modeIs('object'), 'starts in Object')
    // Pick Rotate (2) first so Object return must preserve the transform tool.
    await pressKey('2', 'Digit2', 50); await sleep(100)
    assert(await modeIs('object'), 'Digit2 stays Object')
    const rotatePressed = await evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Rotate')?.getAttribute('aria-pressed')`)
    await pointerClick('[data-mode="shape"]'); assert(await modeIs('shape'), 'Shape button -> shape')
    await measure('1024 shape'); await screenshot('1024x700-shape.png'); evidence.screenshots.push('1024x700-shape.png')
    await pointerClick('[data-mode="object"]'); assert(await modeIs('object'), 'Object button -> object from shape')
    const rotateAfter = await evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Rotate')?.getAttribute('aria-pressed')`)
    evidence.actions.objectPreservesTool = { rotateBefore: rotatePressed, rotateAfterObjectReturn: rotateAfter }

    await pointerClick('[data-mode="paint"]'); assert(await modeIs('paint'), 'Paint button -> paint')
    const paintM = await measure('1024 paint')
    const paintTools = await evaluate(`[...document.querySelectorAll('.paint-controls button')].map((b) => b.textContent.trim())`)
    assert(paintTools.includes('Pencil'), 'Paint tools visible in Paint mode')
    evidence.actions.paint = { mode: paintM.mode, tools: paintTools }
    await screenshot('1024x700-paint.png'); evidence.screenshots.push('1024x700-paint.png')
    await pointerClick('[data-mode="object"]'); assert(await modeIs('object'), 'Object button -> object from paint')

    await pointerClick('[data-mode="animate"]'); assert(await modeIs('animate'), 'Animate button -> animate')
    const animationVisible = () => evaluate(`document.querySelector('[data-sidebar-panel="animation"]:not([hidden]) [data-animation-timeline]') !== null && document.querySelector('[data-sidebar-panel="parts"]').hidden`)
    assert(await animationVisible(), 'Animate opens a separate animation panel')
    await jumpToSection('[data-animation-timeline]')
    await jumpToSection('.timeline-key-actions')
    await jumpToSection('[data-rig-panel]')
    await jumpToSection('[data-motion-review]')
    await evaluate(`document.querySelector('[data-animation-new-clip-name]').dataset.mountProbe = 'original'`)
    await pointerClick('[data-sidebar-tab="parts"]')
    assert(await modeIs('animate'), 'browsing Parts keeps animation active')
    await jumpToSection('[data-parts-navigation]')
    await pointerClick('[data-sidebar-tab="animation"]')
    assert(await animationVisible(), 'return to Animation')
    assert(await evaluate(`document.querySelector('[data-animation-new-clip-name]').dataset.mountProbe === 'original'`), 'clip editor stays mounted between tabs')
    await jumpToSection('[data-animation-timeline]')
    await measure('1024 animate'); await screenshot('1024x700-animate.png'); evidence.screenshots.push('1024x700-animate.png')
    await pointerClick('[data-mode="object"]'); assert(await modeIs('object'), 'Object button -> object from animate')

    assert(await evaluate(`document.querySelector('[data-sidebar-tab="parts"]').getAttribute('aria-selected') === 'true'`), 'Object brings Parts back')
    await pointerClick('[data-sidebar-tab="animation"]')
    assert(await modeIs('animate') && await animationVisible(), 'Animation tab activates Animate')
    await pointerClick('[data-mode="object"]')

    // Keyboard semantics preserved: 5 enters Paint, 5 again stays (existing).
    await evaluate(`document.querySelector('.titlebar')?.focus?.()`)
    await pressKey('5', 'Digit5', 53); assert(await modeIs('paint'), 'Digit5 -> paint')
    await pressKey('5', 'Digit5', 53); assert(await modeIs('paint'), 'Digit5 again stays in paint (preserved)')
    await pressKey('6', 'Digit6', 54); assert(await modeIs('animate'), 'Digit6 -> animate')
    await pressKey('4', 'Digit4', 52); assert(await modeIs('shape'), 'Digit4 -> shape')
    await clickSelector('[data-mode="object"]'); assert(await modeIs('object'), 'Object button after shortcuts')
    evidence.actions.shortcuts = { digit5Paint: true, digit5AgainStays: true, digit6Animate: true, digit4Shape: true }

    // Quick camera view by real pointer.
    await pointerClick('[data-camera-view="front"]')
    const frontPressed = await evaluate(`document.querySelector('[data-camera-view="front"]')?.getAttribute('aria-pressed')`)
    assert(frontPressed === 'true', 'Front quick view pressed')
    await clickSelector('[data-frame-scene]')
    evidence.actions.quickCamera = { frontPressed }

    // Export behind disclosure: keyboard open, pointer close.
    let m = await measure('1024 export closed')
    assert(m.exportOpen === false, 'export closed initially')
    await evaluate(`document.querySelector('[data-export-menu-toggle]')?.focus()`)
    const focusedExport = await evaluate(`document.activeElement?.getAttribute('data-export-menu-toggle')`)
    assert(focusedExport === '', 'Export summary keyboard-focusable')
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
    await sleep(200)
    m = await measure('1024 export open')
    assert(m.exportOpen === true, 'Enter on Export summary opens formats')
    for (const t of ['Export GLB', 'Export Sprite Sheet', 'Export GIF']) assert(m.controls.some((c) => c.label === t), `export format ${t} reachable`)
    await screenshot('1024x700-export-open.png'); evidence.screenshots.push('1024x700-export-open.png')
    await pointerClick('[data-export-menu-toggle]')
    m = await evaluate(measureExpression); assert(m.exportOpen === false, 'pointer on Export closes again')
    evidence.actions.export = { keyboardOpen: true, formatsVisible: true, pointerClose: true }

    // Saved-camera management behind Manage with a long name.
    await pointerClick('[data-camera-manage-toggle]')
    m = await evaluate(measureExpression); assert(m.cameraManageOpen === true, 'Manage opens saved-camera controls')
    await setNamedCameraName(LONG_CAMERA)
    await clickSelector('[data-named-camera-capture]')
    await waitFor(`[...document.querySelectorAll('[data-named-camera-select] option')].some((o) => o.textContent === ${JSON.stringify(LONG_CAMERA)})`, 'long camera captured')
    m = await measure('1024 long camera captured')
    assert(m.cameraSelect.width <= 152, `saved-camera select capped (width ${m.cameraSelect.width})`)
    evidence.actions.longCamera = { nameLength: LONG_CAMERA.length, selectWidth: m.cameraSelect.width, options: m.cameraOptions }
    await screenshot('1024x700-camera-manage-long-name.png'); evidence.screenshots.push('1024x700-camera-manage-long-name.png')
    // Recall via picker, then management actions enabled.
    const recalled = await evaluate(`(() => {
      const select = document.querySelector('[data-named-camera-select]')
      if (!(select instanceof HTMLSelectElement)) return false
      const option = [...select.options].find((o) => o.textContent === ${JSON.stringify(LONG_CAMERA)})
      if (!option) return false
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
      setter.call(select, option.value)
      select.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    })()`)
    assert(recalled, 'recall long camera'); await sleep(150)
    const manageState = await evaluate(`(() => ({
      replaceDisabled: document.querySelector('[data-named-camera-replace]')?.disabled,
      removeDisabled: document.querySelector('[data-named-camera-remove]')?.disabled,
      startupDisabled: document.querySelector('[data-named-camera-startup]')?.disabled,
    }))()`)
    assert(manageState.replaceDisabled === false && manageState.removeDisabled === false, 'Replace/Remove enabled after recall')
    await clickSelector('[data-named-camera-remove]')
    await waitFor(`![...document.querySelectorAll('[data-named-camera-select] option')].some((o) => o.textContent === ${JSON.stringify(LONG_CAMERA)})`, 'long camera removed')
    evidence.actions.longCameraManagement = { recalled: true, manageState, removed: true }

    // Undo reachable + functional at 1024x700.
    const before = await addPart()
    const undoEnabled = await evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Undo')?.disabled`)
    assert(undoEnabled === false, 'Undo enabled after add part')
    await clickText('Undo')
    const afterUndo = await evaluate(`document.querySelectorAll('[data-part-row]').length`)
    assert(afterUndo === before - 1, `Undo removes added part (${before} -> ${afterUndo})`)
    evidence.actions.undo = { before, afterUndo }

    // Final layout pass in Paint + Animate at the smallest size.
    await clickSelector('[data-mode="paint"]'); await measure('1024 paint final')
    await clickSelector('[data-mode="object"]')
    await clickSelector('[data-mode="animate"]'); await measure('1024 animate final')
    await clickSelector('[data-mode="object"]'); await measure('1024 object final')

    evidence.finishedAt = new Date().toISOString(); evidence.ok = true
    writeFileSync(path.join(OUT, 'toolbar-layout.json'), JSON.stringify(evidence, null, 2))
    console.log(JSON.stringify({ ok: true, sizes: evidence.sizes, actions: evidence.actions, screenshots: evidence.screenshots }, null, 2))
  } finally {
    try { cdp?.close() } catch {}
    chrome.kill('SIGTERM')
    await vite.close()
  }
}
main().catch((error) => {
  const failure = { issue: 'lowpoly-modler-aoz', ok: false, error: error instanceof Error ? error.stack ?? error.message : String(error), finishedAt: new Date().toISOString() }
  try { mkdirSync(OUT, { recursive: true }); writeFileSync(path.join(OUT, 'toolbar-layout.json'), JSON.stringify(failure, null, 2)) } catch {}
  console.error(error); process.exitCode = 1
})
