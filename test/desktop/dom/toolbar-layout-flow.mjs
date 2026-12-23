/**
 * Browser probe for reachable camera/mode toolbar controls (lowpoly-modler-aoz).
 *
 * Runs the real Vite app in headless Chrome via CDP. At 1024x700, 1280x800
 * and 1440x900 it asserts every visible toolbar control sits inside the
 * viewport (no clipping, no horizontal page scroll) in Model/Object and in
 * the Render workspace, drives the explicit Object/Shape/Paint/Animate mode
 * buttons and the 4/5/6 shortcuts, enters Render by pointer for Export and
 * saved-camera Manage (keyboard open, pointer close), captures a long-named
 * saved camera through Manage, returns from Render, and uses Undo + quick
 * views. In Animate it verifies the lower timeline dock (pinned transport
 * above scrollable tracks, keyboard resize, collapse/restore, short-window
 * fit), Parts-panel key/rig/motion jumps and clip-draft/mount persistence.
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
  const strip = document.querySelector('[data-viewport-display-strip]')
  const stripControls = []
  const stripClipped = []
  for (const el of strip?.querySelectorAll('button,select,input') ?? []) {
    if (el.getClientRects().length === 0) continue
    const box = el.getBoundingClientRect()
    if (box.width === 0 || box.height === 0) continue
    const label = el.getAttribute('aria-label') || el.textContent?.trim().slice(0, 40) || el.getAttribute('data-viewport-display-mode-option') || ''
    stripControls.push({ tag: el.tagName, label, left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width })
    if (box.left < -1.5 || box.right > window.innerWidth + 1.5 || box.top < -1.5 || box.bottom > window.innerHeight + 1.5) {
      stripClipped.push({ tag: el.tagName, label, left: box.left, right: box.right, top: box.top, bottom: box.bottom })
    }
  }
  const stripSlot = document.querySelector('[data-workspace-slot="viewportStrip"]')
  const modePressed = {}
  for (const b of document.querySelectorAll('[data-mode]')) modePressed[b.getAttribute('data-mode')] = b.getAttribute('aria-pressed')
  const select = document.querySelector('[data-named-camera-select]')
  const app = document.querySelector('.app')
  return {
    innerWidth: window.innerWidth, innerHeight: window.innerHeight,
    docScrollWidth: document.documentElement.scrollWidth, bodyScrollWidth: document.body.scrollWidth,
    mode: app?.dataset.editorMode ?? '',
    workspace: app?.dataset.workspace ?? '',
    renderReturn: app?.dataset.renderReturn ?? '',
    renderBarHidden: document.querySelector('[data-workspace-render-bar]')?.hidden ?? null,
    modePressed,
    toolbar: rect(toolbar),
    controls, clipped,
    strip: rect(strip),
    stripControls, stripClipped,
    stripScrollWidth: strip?.scrollWidth ?? null,
    stripClientWidth: strip?.clientWidth ?? null,
    stripSlot: rect(stripSlot),
    displayMeshMode: app?.dataset.displayMeshMode ?? '',
    displayCleanView: app?.dataset.displayCleanView ?? '',
    cleanButtonText: document.querySelector('[data-viewport-display-clean-view]')?.textContent?.trim() ?? '',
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
  assert(m.strip !== null && m.strip.width > 0 && m.strip.height > 0, `${label}: persistent display strip has layout size`)
  assert(m.strip.left >= -1 && m.strip.right <= m.innerWidth + 1 && m.strip.top >= -1 && m.strip.bottom <= m.innerHeight + 1, `${label}: display strip inside viewport ${JSON.stringify(m.strip)}`)
  assert(m.stripScrollWidth <= m.stripClientWidth + 1, `${label}: display strip has no horizontal scroll (${m.stripScrollWidth} <= ${m.stripClientWidth})`)
  assert(m.stripClipped.length === 0, `${label}: no clipped display strip controls ${JSON.stringify(m.stripClipped)}`)
  const stripLabels = m.stripControls.map((c) => c.label)
  assert(stripLabels.includes('Wireframe'), `${label}: persistent Wireframe control visible; labels=${JSON.stringify(stripLabels)}`)
  assert(stripLabels.some((text) => text.startsWith('Mesh display mode:')), `${label}: mesh mode trigger visible; labels=${JSON.stringify(stripLabels)}`)
  assert(stripLabels.includes('Clean View') || stripLabels.includes('Exit Clean View'), `${label}: Clean View control visible; labels=${JSON.stringify(stripLabels)}`)
  assert(stripLabels.includes('Display options'), `${label}: display options trigger visible; labels=${JSON.stringify(stripLabels)}`)
  for (const text of ['Undo', 'Redo', 'Frame Selection', 'Frame Scene', 'Front', 'Side', 'Top', '3D', 'Render workspace']) {
    assert(m.controls.some((c) => c.label === text), `${label}: quick control ${text} visible; labels=${JSON.stringify(m.controls.map((c) => c.label))}`)
  }
  if (m.workspace === 'render') {
    assert(m.renderBarHidden === false, `${label}: Render bar visible`)
    for (const text of ['Export formats', 'Manage saved cameras']) {
      assert(m.controls.some((c) => c.label === text), `${label}: Render control ${text} visible; labels=${JSON.stringify(m.controls.map((c) => c.label))}`)
    }
  } else {
    assert(m.renderBarHidden === true, `${label}: Render bar hidden outside Render`)
    for (const text of ['Export formats', 'Manage saved cameras']) {
      assert(!m.controls.some((c) => c.label === text), `${label}: ${text} stays in Render; labels=${JSON.stringify(m.controls.map((c) => c.label))}`)
    }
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
  const state = await evaluate(`(() => {
    const section = document.querySelector(${JSON.stringify(target)})
    const pane = section?.closest('[data-inspector-pane]')
    const heading = pane?.querySelector(':scope > .panel-heading, :scope > .inspector-pane-heading')
    if (!section || !heading) return { missing: true }
    const rect = section.getBoundingClientRect()
    return {
      focused: document.activeElement === section,
      activeTag: document.activeElement?.tagName ?? '',
      sectionTop: rect.top,
      headingBottom: heading.getBoundingClientRect().bottom,
      paneBottom: pane.getBoundingClientRect().bottom,
      paneScroll: pane.scrollTop,
    }
  })()`)
  assert(state.focused && state.sectionTop >= state.headingBottom - 1 && state.sectionTop < state.paneBottom, `sidebar jump focuses and reveals ${target} ${JSON.stringify(state)}`)
}

async function pressKey(key, code, vk) {
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk })
  await sleep(150)
}
async function modeIs(mode) { return evaluate(`document.querySelector('.app')?.dataset.editorMode === ${JSON.stringify(mode)}`) }
async function workspaceIs(workspace) { return evaluate(`document.querySelector('.app')?.dataset.workspace === ${JSON.stringify(workspace)}`) }
async function enterRender(from = 'model') {
  await pointerClick('[data-workspace-tab="render"]')
  assert(await workspaceIs('render'), 'Render tab -> render workspace')
  assert(await evaluate(`document.querySelector('.app')?.dataset.renderReturn === ${JSON.stringify(from)}`), `Render remembers return workspace ${from}`)
  await sleep(100)
}
async function exitRender(to = 'model') {
  await pointerClick('[data-workspace-render-return]')
  assert(await workspaceIs(to), `Exit Render returns to ${to}`)
  assert(await evaluate(`document.querySelector('.app')?.dataset.renderReturn === ''`), 'Render return cleared after exit')
  await sleep(100)
}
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
async function animateState() {
  return evaluate(`(() => {
    const shell = document.querySelector('[data-workspace-shell]')
    const parts = document.querySelector('[data-sidebar-panel="parts"]')
    const dockPanel = document.querySelector('[data-workspace-panel="dock"]')
    const animDock = document.querySelector('[data-animation-dock]')
    const timeline = document.querySelector('[data-animation-dock] [data-animation-timeline]')
    const transport = document.querySelector('[data-animation-dock] [data-animation-dock-transport]')
    const tracks = document.querySelector('[data-animation-dock] [data-animation-dock-tracks]')
    const workspaceBody = document.querySelector('[data-animation-workspace-body]')
    const inspector = document.querySelector('[data-animation-inspector]')
    const clipInput = document.querySelector('[data-animation-dock] [data-animation-new-clip-name]')
    const toggle = document.querySelector('[data-workspace-panel-toggle="dock"]')
    const placeholder = document.querySelector('[data-workspace-dock-placeholder]')
    const stage = document.querySelector('[data-workspace-stage]')
    const rect = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height } }
    const visible = (el) => el !== null && el.getClientRects().length > 0 && el.closest('[hidden]') === null
    const scroll = tracks?.querySelector('.timeline-scroll') ?? null
    const transportRect = rect(transport)
    const tracksRect = rect(tracks)
    return {
      workspace: document.querySelector('.app')?.dataset.workspace ?? '',
      partsVisible: visible(parts),
      partsSelected: document.querySelector('[data-sidebar-tab="parts"]')?.getAttribute('aria-selected') ?? '',
      agentTabPresent: document.querySelector('[data-sidebar-tab="agent"]') !== null,
      legacyTabPresent: document.querySelector('[data-sidebar-tab="animation"]') !== null,
      legacyPanelPresent: document.querySelector('[data-sidebar-panel="animation"]') !== null,
      dockCollapsed: shell?.dataset.dockCollapsed ?? '',
      dockHeight: Number(shell?.dataset.dockHeight ?? '0'),
      dock: rect(dockPanel),
      dockVisible: visible(dockPanel),
      animationDockVisible: visible(animDock),
      timeline: rect(timeline),
      transport: transportRect,
      tracks: tracksRect,
      timelineVisible: visible(timeline),
      transportVisible: visible(transport),
      tracksVisible: visible(tracks),
      timelineInDock: dockPanel !== null && timeline !== null && dockPanel.contains(timeline),
      transportAboveTracks: transportRect !== null && tracksRect !== null && transportRect.bottom <= tracksRect.top + 1,
      transportOutsideScroll: scroll !== null && transport !== null && !scroll.contains(transport),
      scrollInTracks: scroll !== null && tracks !== null && tracks.contains(scroll),
      scrubVisible: visible(document.querySelector('[data-animation-dock] [data-animation-scrub]')),
      rowsVisible: visible(document.querySelector('[data-animation-dock] [data-animation-rows]')),
      inspectorVisible: visible(inspector),
      workspaceBodyVisible: visible(workspaceBody),
      rigVisible: visible(document.querySelector('[data-rig-panel]')),
      motionVisible: visible(document.querySelector('[data-motion-review]')),
      keyActionsPresent: document.querySelector('.timeline-key-actions') !== null,
      toggleExpanded: toggle?.getAttribute('aria-expanded') ?? '',
      dockTogglePresent: toggle !== null,
      placeholderPresent: placeholder !== null,
      clipMounted: clipInput !== null,
      clipMountProbe: clipInput?.dataset.mountProbe ?? '',
      clipValue: clipInput instanceof HTMLInputElement ? clipInput.value : null,
      stage: rect(stage),
      docScrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
    }
  })()`)
}

function assertAnimateSurface(s, label) {
  assert(s.workspace === 'animate', `${label}: Animate workspace active`)
  assert(s.partsVisible && s.partsSelected === 'true', `${label}: Parts panel visible and selected`)
  assert(!s.legacyTabPresent && !s.legacyPanelPresent, `${label}: legacy Animation sidebar entry removed`)
  assert(s.dockCollapsed === 'false' && s.dockVisible, `${label}: lower dock expanded`)
  assert(s.animationDockVisible && s.timelineVisible, `${label}: animation timeline visible in lower dock`)
  assert(s.transportVisible && s.tracksVisible, `${label}: dock transport and tracks visible`)
  assert(s.timelineInDock, `${label}: timeline lives in lower dock`)
  assert(s.transportAboveTracks, `${label}: transport pinned above tracks ${JSON.stringify({ transport: s.transport, tracks: s.tracks })}`)
  assert(s.transportOutsideScroll && s.scrollInTracks, `${label}: track scroll separate from pinned transport`)
  assert(s.scrubVisible && s.rowsVisible, `${label}: scrub and track rows visible`)
  assert(s.workspaceBodyVisible && s.inspectorVisible, `${label}: Animate inspector visible beside viewport`)
  assert(s.rigVisible && s.motionVisible && s.keyActionsPresent, `${label}: rig, motion review and key actions reachable in Parts`)
  assert(s.dockTogglePresent && s.toggleExpanded === 'true', `${label}: dock toggle expanded`)
  assert(s.placeholderPresent === false, `${label}: non-Animate dock placeholder absent`)
  assert(s.timeline !== null && s.timeline.width > 0 && s.timeline.height > 0, `${label}: timeline has layout size`)
  assert(s.timeline.left >= -1 && s.timeline.right <= s.innerWidth + 1 && s.timeline.top >= -1 && s.timeline.bottom <= s.innerHeight + 1, `${label}: timeline within viewport ${JSON.stringify(s.timeline)}`)
  assert(s.dock !== null && s.dock.height > 0 && s.dock.bottom <= s.innerHeight + 1, `${label}: dock within viewport ${JSON.stringify(s.dock)}`)
  assert(s.stage !== null && s.stage.height > 0, `${label}: viewport stage retains height`)
  assert(s.docScrollWidth <= s.innerWidth + 1, `${label}: no horizontal page scroll`)
}

async function setClipDraft(name) {
  const ok = await evaluate(`(() => {
    const input = document.querySelector('[data-animation-dock] [data-animation-new-clip-name]')
    if (!(input instanceof HTMLInputElement)) return false
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, ${JSON.stringify(name)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  assert(ok, 'clip draft input'); await sleep(120)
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

    // Baseline layout at all acceptance sizes (Model/Object and Render).
    for (const [w, h] of [[1024, 700], [1280, 800], [1440, 900]]) {
      await setViewport(w, h)
      const m = await measure(`${w}x${h} object`)
      evidence.sizes.push({ label: `${w}x${h}`, mode: 'object', workspace: m.workspace, toolbar: m.toolbar, controlCount: m.controls.length, docScrollWidth: m.docScrollWidth, innerWidth: m.innerWidth, cameraSelectWidth: m.cameraSelect?.width })
      await screenshot(`${w}x${h}-object.png`); evidence.screenshots.push(`${w}x${h}-object.png`)
      await enterRender('model')
      const rm = await measure(`${w}x${h} render`)
      evidence.sizes.push({ label: `${w}x${h}`, mode: 'render', workspace: rm.workspace, toolbar: rm.toolbar, controlCount: rm.controls.length, docScrollWidth: rm.docScrollWidth, innerWidth: rm.innerWidth, cameraSelectWidth: rm.cameraSelect?.width })
      await screenshot(`${w}x${h}-render.png`); evidence.screenshots.push(`${w}x${h}-render.png`)
      await exitRender('model')
      assert(await modeIs('object'), `${w}x${h}: Render exit restores Object`)
    }

    for (const target of ['[data-part-tools]', '[data-parts-navigation]']) {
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
    await jumpToSection('[data-part-tools]')
    await jumpToSection('[data-shape-hud]')
    await jumpToSection('[data-parts-navigation]')
    for (const open of [false, true]) {
      const clear = await evaluate(`(() => {
        const sun = document.querySelector('.viewport-sun-overlay')
        const handle = sun?.querySelector('[data-sun-handle]')
        const monitor = document.querySelector('[data-output-monitor-panel]')
        if (!handle || monitor?.dataset.outputMonitorOpen !== '${open}') return false
        const r = handle.getBoundingClientRect()
        return monitor.getBoundingClientRect().top >= sun.getBoundingClientRect().bottom
          && handle.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
      })()`)
      assert(clear, `sun handle reachable with monitor open=${open}`)
      await pointerClick('[data-output-monitor-toggle]')
    }
    await measure('1024 shape'); await screenshot('1024x700-shape.png'); evidence.screenshots.push('1024x700-shape.png')
    await pointerClick('[data-mode="object"]'); assert(await modeIs('object'), 'Object button -> object from shape')
    const rotateAfter = await evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Rotate')?.getAttribute('aria-pressed')`)
    evidence.actions.objectPreservesTool = { rotateBefore: rotatePressed, rotateAfterObjectReturn: rotateAfter }

    await pointerClick('[data-mode="paint"]'); assert(await modeIs('paint'), 'Paint button -> paint')
    const paintM = await measure('1024 paint')
    const paintTools = await evaluate(`[...document.querySelectorAll('.paint-controls button')].map((b) => b.textContent.trim())`)
    assert(paintTools.includes('Pencil'), 'Paint tools visible in Paint mode')
    // Normal bake moved from the parts jumps into the Paint workspace panel.
    await jumpToSection('[data-paint-bake-panel]')
    const bakeVisible = await evaluate(`document.querySelector('[data-normal-bake-panel]')?.offsetParent !== null`)
    assert(bakeVisible, 'Normal bake panel reachable in Paint workspace')
    evidence.actions.paint = { mode: paintM.mode, tools: paintTools, bakeReachable: true }
    await screenshot('1024x700-paint.png'); evidence.screenshots.push('1024x700-paint.png')
    await pointerClick('[data-mode="object"]'); assert(await modeIs('object'), 'Object button -> object from paint')

    // Persistent display strip: Wireframe toggle and reversible Clean View.
    await pointerClick('[data-viewport-display-wireframe]')
    const wireOn = await evaluate(`({ mode: document.querySelector('.app')?.dataset.displayMeshMode, wire: document.querySelector('.app')?.dataset.displayWireMode, pressed: document.querySelector('[data-viewport-display-wireframe]')?.getAttribute('aria-pressed') })`)
    assert(wireOn.mode === 'solid-wireframe' && wireOn.wire === 'solid-wireframe' && wireOn.pressed === 'true', `Wireframe toggle enables last wire mode ${JSON.stringify(wireOn)}`)
    await pointerClick('[data-viewport-display-wireframe]')
    const wireOff = await evaluate(`({ mode: document.querySelector('.app')?.dataset.displayMeshMode, wire: document.querySelector('.app')?.dataset.displayWireMode, pressed: document.querySelector('[data-viewport-display-wireframe]')?.getAttribute('aria-pressed') })`)
    assert(wireOff.mode === 'solid' && wireOff.wire === 'solid-wireframe' && wireOff.pressed === 'false', `Wireframe toggle returns Solid ${JSON.stringify(wireOff)}`)
    await pointerClick('[data-viewport-display-clean-view]')
    const clean = await evaluate(`({ clean: document.querySelector('.app')?.dataset.displayCleanView, stripClean: document.querySelector('[data-viewport-display-strip]')?.getAttribute('data-clean-view'), text: document.querySelector('[data-viewport-display-clean-view]')?.textContent?.trim(), pressed: document.querySelector('[data-viewport-display-clean-view]')?.getAttribute('aria-pressed') })`)
    assert(clean.clean === 'true' && clean.stripClean === 'true' && clean.text === 'Exit Clean View' && clean.pressed === 'true', `Clean View enters with Exit label ${JSON.stringify(clean)}`)
    await measure('1024 clean view')
    await pointerClick('[data-viewport-display-clean-view]')
    const cleanRestored = await evaluate(`({ clean: document.querySelector('.app')?.dataset.displayCleanView, text: document.querySelector('[data-viewport-display-clean-view]')?.textContent?.trim(), pressed: document.querySelector('[data-viewport-display-clean-view]')?.getAttribute('aria-pressed'), mode: document.querySelector('.app')?.dataset.displayMeshMode, grid: document.querySelector('.app')?.dataset.displayGrid })`)
    assert(cleanRestored.clean === 'false' && cleanRestored.text === 'Clean View' && cleanRestored.pressed === 'false', `Clean View exits and restores label ${JSON.stringify(cleanRestored)}`)
    assert(cleanRestored.mode === 'solid' && cleanRestored.grid === 'true', `Clean View restore keeps display settings ${JSON.stringify(cleanRestored)}`)
    evidence.actions.displayStrip = { wireOn, wireOff, clean, cleanRestored }

    await pointerClick('[data-mode="animate"]'); assert(await modeIs('animate'), 'Animate button -> animate')
    assert(await workspaceIs('animate'), 'Animate button -> Animate workspace')
    let animate = await animateState()
    assertAnimateSurface(animate, '1024 animate')
    assert(animate.dockHeight >= 96 && animate.dockHeight <= 420, `dock height within bounds (${animate.dockHeight})`)
    await jumpToSection('.timeline-key-actions')
    const pinned = await evaluate(`(() => {
      const heading = document.querySelector('[data-sidebar-panel="parts"] .panel-heading')
      const keyActions = document.querySelector('.animation-inspector-panel .timeline-key-actions')
      const jump = document.querySelector('.panel-jumps button[data-sidebar-jump="[data-parts-navigation]"]')
      if (!heading || !keyActions || !jump) return { missing: true }
      const hb = heading.getBoundingClientRect()
      const kb = keyActions.getBoundingClientRect()
      const jb = jump.getBoundingClientRect()
      const keyHit = document.elementFromPoint(kb.left + kb.width / 2, kb.top + Math.min(kb.height / 2, 14))
      const jumpHit = document.elementFromPoint(jb.left + jb.width / 2, jb.top + jb.height / 2)
      return {
        headingBottom: hb.bottom,
        keyActionsTop: kb.top,
        keyActionsVisible: kb.height > 0 && kb.top >= hb.bottom - 1,
        keyHitInside: keyHit !== null && keyActions.contains(keyHit),
        keyHit: keyHit ? keyHit.tagName + ':' + (keyHit.textContent ?? '').trim().slice(0, 20) : null,
        jumpHitSelf: jumpHit === jump || jump.contains(jumpHit),
        jumpHit: jumpHit ? jumpHit.tagName + ':' + (jumpHit.textContent ?? '').trim().slice(0, 20) : null,
      }
    })()`)
    assert(pinned.keyActionsVisible && pinned.keyHitInside, `pinned key actions remain visible below heading ${JSON.stringify(pinned)}`)
    assert(pinned.jumpHitSelf, `heading jump remains clickable while scrolled ${JSON.stringify(pinned)}`)
    await jumpToSection('[data-rig-panel]')
    await jumpToSection('[data-motion-review]')
    await evaluate(`document.querySelector('[data-animation-dock] [data-animation-new-clip-name]').dataset.mountProbe = 'original'`)
    await setClipDraft('Draft Clip')
    animate = await animateState()
    assert(animate.clipMounted && animate.clipMountProbe === 'original' && animate.clipValue === 'Draft Clip', 'clip draft and mount probe established in dock')

    // Keyboard resize on the dock separator, collapse/restore and draft/mount persistence.
    await evaluate(`document.querySelector('[data-workspace-separator="dock"]')?.focus()`)
    const beforeResize = await animateState()
    await pressKey('ArrowUp', 'ArrowUp', 38)
    const grown = await animateState()
    assert(grown.dockHeight > beforeResize.dockHeight, `dock grows with ArrowUp (${beforeResize.dockHeight} -> ${grown.dockHeight})`)
    assertAnimateSurface(grown, '1024 animate dock grown')
    await pressKey('ArrowDown', 'ArrowDown', 40)
    const shrunk = await animateState()
    assert(shrunk.dockHeight === beforeResize.dockHeight, `dock ArrowDown restores height (${grown.dockHeight} -> ${shrunk.dockHeight}, expected ${beforeResize.dockHeight})`)
    assertAnimateSurface(shrunk, '1024 animate dock shrunk')

    await pointerClick('[data-workspace-panel-toggle="dock"]')
    await sleep(120)
    const collapsed = await animateState()
    assert(collapsed.dockCollapsed === 'true' && collapsed.dockVisible === false, 'dock toggle collapses lower dock')
    assert(collapsed.toggleExpanded === 'false', 'dock toggle reports collapsed')
    assert(collapsed.workspace === 'animate' && collapsed.partsVisible, 'dock collapse keeps Animate and Parts')
    assert(collapsed.clipMounted && collapsed.clipMountProbe === 'original' && collapsed.clipValue === 'Draft Clip', 'clip draft and mount survive dock collapse')
    await evaluate(`document.querySelector('[data-workspace-separator="dock"]')?.focus()`)
    await pressKey('Enter', 'Enter', 13)
    const restored = await animateState()
    assertAnimateSurface(restored, '1024 animate dock restored')
    assert(restored.clipMounted && restored.clipMountProbe === 'original' && restored.clipValue === 'Draft Clip', 'clip draft and mount survive dock restore')

    // Parts/Agent switch persistence (Agent exists only in the desktop runtime;
    // the web probe still verifies Parts-only sidebar behavior).
    if (restored.agentTabPresent) {
      await pointerClick('[data-sidebar-tab="agent"]')
      assert(await modeIs('animate') && await workspaceIs('animate'), 'browsing Agent keeps Animate active')
      const agent = await animateState()
      assert(agent.partsVisible === false, 'Agent tab hides Parts panel')
      assert(agent.clipMounted && agent.clipMountProbe === 'original' && agent.clipValue === 'Draft Clip', 'clip draft and mount survive Parts -> Agent')
      await pointerClick('[data-sidebar-tab="parts"]')
      const back = await animateState()
      assertAnimateSurface(back, '1024 animate back from Agent')
      assert(back.clipMounted && back.clipMountProbe === 'original' && back.clipValue === 'Draft Clip', 'clip draft and mount survive Agent -> Parts')
    } else {
      assert(restored.partsSelected === 'true', 'web sidebar exposes Parts only')
    }
    // Scrolled-deep jump back: heading must stay above sticky key actions and
    // intercept the pointer itself.
    await jumpToSection('[data-parts-navigation]')

    // Short-window responsive dock check.
    await setViewport(1024, 560)
    const shortWindow = await animateState()
    assertAnimateSurface(shortWindow, '1024x560 animate short window')
    assert(shortWindow.dockHeight >= 96 && shortWindow.dockHeight <= 420, `short window clamps dock height (${shortWindow.dockHeight})`)
    await measure('1024x560 animate short')
    evidence.actions.animate = {
      workspace: shortWindow.workspace,
      partsPanelVisible: shortWindow.partsVisible,
      legacyAnimationSidebarRemoved: !shortWindow.legacyTabPresent && !shortWindow.legacyPanelPresent,
      dockHeight: beforeResize.dockHeight,
      resizedDockHeight: grown.dockHeight,
      restoredDockHeight: shrunk.dockHeight,
      collapsed: collapsed.dockCollapsed === 'true',
      restored: restored.dockCollapsed === 'false',
      draftPersisted: restored.clipValue === 'Draft Clip' && restored.clipMountProbe === 'original',
      partsJumps: ['[data-parts-navigation]', '.timeline-key-actions', '[data-rig-panel]', '[data-motion-review]'],
      agentTabPresent: restored.agentTabPresent,
      shortWindowDockHeight: shortWindow.dockHeight,
      transportPinned: shortWindow.transportAboveTracks,
      stickyKeyActionsAccessible: pinned.keyActionsVisible && pinned.keyHitInside,
      scrolledJumpClickable: pinned.jumpHitSelf,
    }
    await setViewport(1024, 700)
    await measure('1024 animate'); await screenshot('1024x700-animate.png'); evidence.screenshots.push('1024x700-animate.png')
    await pointerClick('[data-mode="object"]'); assert(await modeIs('object'), 'Object button -> object from animate')
    assert(await workspaceIs('model'), 'Object returns to Model workspace')
    assert(await evaluate(`document.querySelector('[data-sidebar-tab="parts"]').getAttribute('aria-selected') === 'true'`), 'Object keeps Parts selected')
    const objectState = await animateState()
    assert(objectState.dockCollapsed === 'true' && objectState.dockVisible === false, 'Object masks lower dock collapsed')
    assert(objectState.placeholderPresent && objectState.animationDockVisible === false, 'Object shows dock placeholder and hides timeline')
    assert(objectState.clipMounted && objectState.clipMountProbe === 'original' && objectState.clipValue === 'Draft Clip', 'clip draft and mount stay mounted outside Animate')
    await pointerClick('[data-workspace-tab="animate"]')
    assert(await modeIs('animate') && await workspaceIs('animate'), 'Animate workspace tab activates Animate')
    const returned = await animateState()
    assertAnimateSurface(returned, '1024 animate returned from Object')
    assert(returned.clipMounted && returned.clipMountProbe === 'original' && returned.clipValue === 'Draft Clip', 'clip draft and mount survive Object/Animate workspace switch')
    await pointerClick('[data-mode="object"]')

    // Keyboard semantics preserved: 5 enters Paint, 5 again stays (existing).
    await evaluate(`document.querySelector('.titlebar')?.focus?.()`)
    await pressKey('5', 'Digit5', 53); assert(await modeIs('paint'), 'Digit5 -> paint')
    await pressKey('5', 'Digit5', 53); assert(await modeIs('paint'), 'Digit5 again stays in paint (preserved)')
    await pressKey('6', 'Digit6', 54); assert(await modeIs('animate'), 'Digit6 -> animate')
    assert(await workspaceIs('animate'), 'Digit6 -> Animate workspace')
    await pressKey('4', 'Digit4', 52); assert(await modeIs('shape'), 'Digit4 -> shape')
    await clickSelector('[data-mode="object"]'); assert(await modeIs('object'), 'Object button after shortcuts')
    evidence.actions.shortcuts = { digit5Paint: true, digit5AgainStays: true, digit6Animate: true, digit4Shape: true }

    // Quick camera view by real pointer.
    await pointerClick('[data-camera-view="front"]')
    const frontPressed = await evaluate(`document.querySelector('[data-camera-view="front"]')?.getAttribute('aria-pressed')`)
    assert(frontPressed === 'true', 'Front quick view pressed')
    await clickSelector('[data-frame-scene]')
    evidence.actions.quickCamera = { frontPressed }

    // Render hosts Export formats and saved-camera Manage; enter by pointer.
    await enterRender('model')
    let m = await measure('1024 render')
    assert(m.workspace === 'render' && m.renderBarHidden === false, 'Render workspace active')
    await screenshot('1024x700-render-workspace.png'); evidence.screenshots.push('1024x700-render-workspace.png')

    // Export behind disclosure: keyboard open, pointer close.
    m = await measure('1024 export closed')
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
    await exitRender('model')
    assert(await modeIs('object'), 'Render exit restores Object before editing')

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
    const finalAnimate = await animateState()
    assertAnimateSurface(finalAnimate, '1024 animate final surface')
    assert(finalAnimate.clipMounted && finalAnimate.clipMountProbe === 'original' && finalAnimate.clipValue === 'Draft Clip', 'clip draft and mount survive full tour')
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
