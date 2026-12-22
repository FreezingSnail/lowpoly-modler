/**
 * Live browser probe for workspace navigation, display strip, rig hierarchy
 * and camera/Agent/Bridge availability (lowpoly-modler-vxdf.22).
 *
 * Runs the native Vite app in headless Chrome via CDP (no Blender, no mocked
 * DOM). Fixtures are generated from the existing deterministic rig display
 * builders in src/viewport/rigDisplayFixtures.ts, archived through the real
 * project codec and opened through the hidden project file input.
 *
 * Coverage:
 * - 1024x700, 1280x800 and 1440x900 layout containment with the persistent
 *   display strip, inspector, stage and Animate dock.
 * - Display strip: Wireframe toggle, all three mesh modes, X-Ray, grid, edge
 *   controls, Bones, overlays, rig bone preferences, accessible mode/options
 *   menus (keyboard open/close, Escape focus return), and reversible Clean
 *   View restore.
 * - Workspace/mode switches including Render round trip from Animate with an
 *   unchanged clip and frame.
 * - Rig branch hide/isolate/restore, lock count, stable selection ids and
 *   unchanged clip frame while selecting in the rig tree and timeline.
 * - Timeline key pointer drag, keyboard key move and pointer-cancel flow.
 * - Camera Fly W movement and F focus in Object mode.
 * - Branching character, mechanical arm chain and unrigged fixtures.
 * - Visible focus order via real Tab key traversal, plus Agent/Bridge
 *   availability in web and simulated desktop (`isTauri`) runtimes.
 *
 * Usage:
 *   node --check test/desktop/dom/workspace-rig-flow.mjs
 *   node test/desktop/dom/workspace-rig-flow.mjs
 *
 * Host requirements: macOS/Linux with Google Chrome (CHROME_PATH override),
 * Node 20+, loopback 127.0.0.1 and SwiftShader-capable headless Chrome.
 * Optional port overrides: LOWPOLY_WORKSPACE_RIG_PORT,
 * LOWPOLY_WORKSPACE_RIG_DEBUG_PORT.
 *
 * Evidence: evidence/lowpoly-modler-vxdf.22/ (ignored): master JSON, per-case
 * JSON + PNG under cases/, generated fixture archives under fixtures/.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-vxdf.22')
const CASES = path.join(OUT, 'cases')
const FIXTURES = path.join(OUT, 'fixtures')
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_WORKSPACE_RIG_PORT ?? 4272)
const DEBUG_PORT = Number(process.env.LOWPOLY_WORKSPACE_RIG_DEBUG_PORT ?? 9432)
const PROFILE = path.join(OUT, 'chrome-profile')

for (const dir of [OUT, CASES, FIXTURES]) {
  mkdirSync(dir, { recursive: true })
}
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
        return
      }
      if (message.method === 'Runtime.exceptionThrown') {
        evidence.limits.push(`Runtime exception: ${message.params?.exceptionDetails?.text ?? 'unknown'}`)
      }
    })
    socket.addEventListener('close', () => {
      for (const waiter of this.pending.values()) {
        waiter.reject(new Error(`${waiter.method}: DevTools socket closed`))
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
let vite
let chrome
const evidence = {
  issue: 'lowpoly-modler-vxdf.22',
  startedAt: new Date().toISOString(),
  hostRequirements: {
    os: process.platform,
    node: process.version,
    chrome: CHROME,
    chromePresent: existsSync(CHROME),
    loopback: '127.0.0.1',
    ports: { vite: PORT, debug: DEBUG_PORT },
    flags: ['--headless=new', '--no-sandbox', '--enable-unsafe-swiftshader', '--use-angle=swiftshader'],
    commandsFor10: [
      'node --check test/desktop/dom/workspace-rig-flow.mjs',
      'npm run desktop:test:toolbar-layout',
      'npm run sidebar:layout',
      'node test/desktop/dom/workspace-rig-flow.mjs',
      'npm run build && npm test -- src/ui src/viewport src/toolbarLayout.test.ts && npm run manual:check && npm run desktop:test:toolbar-layout && npm run sidebar:layout && node test/desktop/dom/workspace-rig-flow.mjs && npm run desktop:test:viewport-performance',
    ],
  },
  fixtures: {},
  cases: [],
  checks: {},
  failures: [],
  screenshots: [],
  limits: [],
}

function assert(condition, message) {
  if (!condition) throw new Error(`Check failed: ${message}`)
}

function noteMenuClipping(selector, hit) {
  let failure = evidence.failures.find((entry) => entry.kind === 'display-menu-clipped')
  if (failure === undefined) {
    failure = {
      kind: 'display-menu-clipped',
      message: 'Display strip menus are clipped by the ancestor overflow-y:hidden viewport-strip slot; pointer clicks land on the canvas or inspector instead of the menu option.',
      evidence: 'src/ui/WorkspaceShell.css .workspace-shell__viewport-strip has overflow-x:auto; overflow-y:hidden while src/ui/ViewportDisplayStrip.css positions .viewport-display-strip__menu absolutely below the strip.',
      suggestedFix: 'Allow the strip popovers to escape the clip (visible overflow on the viewport-strip slot or a portal/fixed menu) so mode and options controls are hit-testable by pointer.',
      affected: [],
    }
    evidence.failures.push(failure)
  }
  if (!failure.affected.some((entry) => entry.selector === selector)) {
    failure.affected.push({ selector, ...hit })
    console.error(`LIVE BUG: display menu clipped for ${selector}: hit=${JSON.stringify(hit.hit)}`)
  }
}

function recordCase(id, payload, screenshot = null) {
  const data = { id, recordedAt: new Date().toISOString(), ...payload }
  writeFileSync(path.join(CASES, `${id}.json`), `${JSON.stringify(data, null, 2)}\n`)
  evidence.cases.push({ id, screenshot, keys: Object.keys(payload) })
  return data
}

async function evaluate(expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  })
  if (result.exceptionDetails !== undefined) {
    throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
  }
  return result.result.value
}

async function waitFor(expression, label, timeout = 30000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    try {
      if (await evaluate(expression)) return
    } catch {}
    await sleep(60)
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function screenshot(name) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
  const filename = name.endsWith('.png') ? name : `${name}.png`
  writeFileSync(path.join(CASES, filename), Buffer.from(shot.data, 'base64'))
  evidence.screenshots.push(`cases/${filename}`)
  return filename
}

async function setViewport(width, height) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await waitFor(`window.innerWidth === ${width} && window.innerHeight === ${height}`, `viewport ${width}x${height}`)
  await sleep(180)
}

async function reloadApp() {
  await cdp.send('Page.reload', { ignoreCache: false })
  await waitFor(`document.querySelector('[data-workspace-shell]') !== null && document.querySelector('#workspace-viewport canvas') !== null`, 'app reload')
  await sleep(650)
}

async function focusSelector(selector) {
  const ok = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!(el instanceof HTMLElement)) return false
    el.focus({ preventScroll: true })
    return document.activeElement === el
  })()`)
  assert(ok, `focus ${selector}`)
  await sleep(60)
}

async function resetStripScroll() {
  await evaluate(`(() => {
    const slot = document.querySelector('[data-workspace-slot="viewportStrip"]')
    if (slot instanceof HTMLElement) slot.scrollTop = 0
    return true
  })()`)
}

async function scrollSelectorIntoView(selector) {
  const ok = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!(el instanceof HTMLElement)) return false
    el.scrollIntoView({ block: 'center', inline: 'center' })
    return true
  })()`)
  assert(ok, `scroll into view ${selector}`)
  await sleep(120)
}

async function centerOf(selector, scroll = false) {
  if (scroll) await scrollSelectorIntoView(selector)
  const center = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!(el instanceof HTMLElement)) return null
    const rect = el.getBoundingClientRect()
    return {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
    }
  })()`)
  assert(center !== null, `pointer target ${selector}`)
  assert(center.width > 0 && center.height > 0, `pointer target ${selector} has layout size`)
  return center
}

async function pointerClick(selector, options = {}) {
  const center = await centerOf(selector, options.scroll === true)
  assert(
    center.x >= 0 && center.x <= (await evaluate('window.innerWidth')) &&
      center.y >= 0 && center.y <= (await evaluate('window.innerHeight')),
    `pointer target ${selector} inside viewport ${JSON.stringify(center)}`,
  )
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: center.x, y: center.y, button: 'none', buttons: 0 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: center.x, y: center.y, button: 'left', buttons: 1, clickCount: 1 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: center.x, y: center.y, button: 'left', buttons: 0, clickCount: 1 })
  await sleep(options.wait ?? 140)
  return center
}

const KEY_CODES = {
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Enter: { key: 'Enter', code: 'Enter', vk: 13 },
  Space: { key: ' ', code: 'Space', vk: 32 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  KeyW: { key: 'w', code: 'KeyW', vk: 87 },
  KeyF: { key: 'f', code: 'KeyF', vk: 70 },
}

async function hitTest(selector) {
  return evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!(el instanceof HTMLElement)) return { missing: true }
    const r = el.getBoundingClientRect()
    const x = r.left + r.width / 2
    const y = r.top + r.height / 2
    const top = document.elementFromPoint(x, y)
    const stripSlot = document.querySelector('[data-workspace-slot="viewportStrip"]')
    const style = stripSlot ? getComputedStyle(stripSlot) : null
    return {
      rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height },
      center: { x, y },
      hitInside: top === el || el.contains(top),
      hit: top ? { tag: top.tagName, className: String(top.className ?? '').slice(0, 80), text: top.textContent?.trim().slice(0, 40) ?? '' } : null,
      stripSlot: stripSlot ? {
        rect: (() => { const b = stripSlot.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height } })(),
        overflowX: style?.overflowX ?? null,
        overflowY: style?.overflowY ?? null,
      } : null,
    }
  })()`)
}

async function clickOrKey(selector) {
  await resetStripScroll()
  const hit = await hitTest(selector)
  if (hit.missing) throw new Error(`missing control ${selector}`)
  if (hit.hitInside) {
    await pointerClick(selector)
    return { method: 'pointer', hit }
  }
  noteMenuClipping(selector, hit)
  await focusSelector(selector)
  await pressKey('Enter')
  await resetStripScroll()
  return { method: 'keyboard-fallback', hit }
}

async function pressKey(name, options = {}) {
  const entry = KEY_CODES[name] ?? { key: name, code: name, vk: options.vk ?? 0 }
  const modifiers = options.modifiers ?? 0
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: entry.key,
    code: entry.code,
    windowsVirtualKeyCode: entry.vk,
    nativeVirtualKeyCode: entry.vk,
    modifiers,
    ...(entry.key === ' ' ? { text: ' ' } : entry.key === 'Enter' ? { text: '\r' } : {}),
  })
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: entry.key,
    code: entry.code,
    windowsVirtualKeyCode: entry.vk,
    nativeVirtualKeyCode: entry.vk,
    modifiers,
  })
  await sleep(options.wait ?? 120)
}

async function keyDown(name) {
  const entry = KEY_CODES[name]
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: entry.key,
    code: entry.code,
    windowsVirtualKeyCode: entry.vk,
    nativeVirtualKeyCode: entry.vk,
  })
}

async function keyUp(name) {
  const entry = KEY_CODES[name]
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: entry.key,
    code: entry.code,
    windowsVirtualKeyCode: entry.vk,
    nativeVirtualKeyCode: entry.vk,
  })
}

async function pointerDrag(from, to, steps = 6) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, button: 'none', buttons: 0 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 })
  await sleep(40)
  for (let step = 1; step <= steps; step += 1) {
    const t = step / steps
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: from.x + (to.x - from.x) * t,
      y: from.y + (to.y - from.y) * t,
      button: 'left',
      buttons: 1,
    })
    await sleep(25)
  }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 })
  await sleep(180)
}

async function openFixture(file, expectedParts, expectedName) {
  const doc = await cdp.send('DOM.getDocument', { depth: -1 })
  const input = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '[data-project-file-input]' })
  assert(input.nodeId !== 0, 'project file input present')
  await cdp.send('DOM.setFileInputFiles', { files: [file], nodeId: input.nodeId })
  await waitFor(
    `document.querySelector('.app')?.dataset.partCount === '${expectedParts}' && document.querySelector('[data-project-name]')?.textContent?.includes(${JSON.stringify(expectedName)})`,
    `fixture ${expectedName}`,
  )
  await waitFor(`document.querySelector('[data-project-save]')?.dataset.projectDirty === 'false'`, `${expectedName} clean baseline`)
  await sleep(500)
}

async function generateFixtures() {
  const fixtures = await vite.ssrLoadModule('/src/viewport/rigDisplayFixtures.ts')
  const archive = await vite.ssrLoadModule('/src/storage/projectArchive.ts')
  const specs = [
    ['character', fixtures.createRigDisplayBranchingCharacterDocument, 8],
    ['mechanical', fixtures.createRigDisplayMechanicalArmDocument, 7],
    ['unrigged', fixtures.createRigDisplayUnriggedDocument, 2],
  ]
  for (const [name, build, expectedParts] of specs) {
    const document = build()
    const bytes = archive.encodeProjectArchive(document)
    const file = path.join(FIXTURES, `${name}.lowpoly`)
    writeFileSync(file, bytes)
    evidence.fixtures[name] = {
      file: path.relative(ROOT, file),
      projectName: document.name,
      partCount: document.parts.length,
      groupCount: document.groups.length,
      clipIds: document.clips.map((clip) => clip.id),
      expectedParts,
      byteLength: bytes.length,
    }
  }
}

async function appSnapshot() {
  return evaluate(`(() => {
    const app = document.querySelector('.app')
    const host = document.querySelector('.viewport-host')
    const strip = document.querySelector('[data-viewport-display-strip]')
    const shell = document.querySelector('[data-workspace-shell]')
    const timeline = document.querySelector('[data-animation-dock] [data-animation-timeline]')
    const rigTree = document.querySelector('[data-rig-tree]')
    const rigPanel = document.querySelector('[data-rig-panel]')
    const rect = (el) => {
      if (el === null) return null
      const box = el.getBoundingClientRect()
      return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height }
    }
    const ds = (el) => {
      if (el === null) return {}
      const out = {}
      for (const attr of el.attributes) {
        if (attr.name.startsWith('data-')) {
          const key = attr.name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())
          out[key] = attr.value
        }
      }
      return out
    }
    const api = window.lowpolyEditorApi
    const inspection = api?.inspect?.() ?? null
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      docScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      app: ds(app),
      host: ds(host),
      strip: ds(strip),
      shell: ds(shell),
      workspace: app?.dataset.workspace ?? '',
      editorMode: app?.dataset.editorMode ?? '',
      modelSubmode: app?.dataset.modelSubmode ?? '',
      animationEditSubmode: app?.dataset.animationEditSubmode ?? '',
      animationFrame: Number(app?.dataset.animationFrame ?? '-1'),
      animationClipId: app?.dataset.animationActiveClipId ?? '',
      animationPlaying: app?.dataset.animationPlaying ?? '',
      rigPrimaryTarget: app?.dataset.rigPrimaryTarget ?? '',
      dirty: document.querySelector('[data-project-save]')?.dataset.projectDirty ?? '',
      revision: inspection?.revision ?? -1,
      selection: inspection?.selection ?? null,
      partIds: inspection?.parts?.map((part) => part.id) ?? [],
      groupIds: inspection?.groups?.map((group) => group.id) ?? [],
      timeline: timeline ? ds(timeline) : null,
      timelineRect: rect(timeline),
      rigTree: rigTree ? ds(rigTree) : null,
      rigTreeRect: rect(rigTree),
      rigPanel: rigPanel ? ds(rigPanel) : null,
      rigTreeRows: [...document.querySelectorAll('[data-rig-row]')].map((row) => ({
        id: row.getAttribute('data-rig-row-id'),
        kind: row.getAttribute('data-rig-row-kind'),
        mask: row.getAttribute('data-rig-row-mask'),
        selected: row.getAttribute('data-rig-selected'),
        primary: row.getAttribute('data-rig-primary'),
        visible: row.getAttribute('data-rig-visible'),
        hidden: row.getAttribute('data-rig-hidden'),
        locked: row.getAttribute('data-rig-locked'),
        isolated: row.getAttribute('data-rig-isolated'),
        isolationRoot: row.getAttribute('data-rig-isolation-root'),
      })),
      isolation: document.querySelector('[data-rig-isolation]')?.textContent?.trim() ?? null,
      bridge: document.querySelector('[data-bridge-status]')?.getAttribute('data-bridge-status') ?? null,
      bridgeVisible: document.querySelector('[data-bridge-status]')?.getClientRects().length > 0,
      agentTab: document.querySelector('[data-sidebar-tab="agent"]') !== null,
      agentPanel: document.querySelector('[data-sidebar-panel="agent"]') !== null,
      agentPanelHidden: document.querySelector('[data-sidebar-panel="agent"]')?.hidden ?? null,
      partsTab: document.querySelector('[data-sidebar-tab="parts"]') !== null,
      camera: window.__lowpolyViewportCamera8kv?.getCameraState?.() ?? null,
      rects: {
        shell: rect(shell),
        strip: rect(strip),
        stage: rect(document.querySelector('[data-workspace-stage]')),
        inspector: rect(document.querySelector('[data-workspace-panel="inspector"]')),
        dock: rect(document.querySelector('[data-workspace-panel="dock"]')),
        leftTools: rect(document.querySelector('[data-workspace-panel="leftTools"]')),
        toolbar: rect(document.querySelector('.toolbar')),
        workspaceBar: rect(document.querySelector('[data-workspace-bar]')),
        displayMenu: rect(document.querySelector('[data-viewport-display-mode-menu]')),
        optionsMenu: rect(document.querySelector('[data-viewport-display-options]')),
      },
    }
  })()`)
}

const layoutExpression = `(() => {
  const rect = (el) => {
    if (el === null) return null
    const box = el.getBoundingClientRect()
    return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height }
  }
  const visible = (el) => el !== null && el.getClientRects().length > 0 && el.closest('[hidden]') === null
  const shell = document.querySelector('[data-workspace-shell]')
  const strip = document.querySelector('[data-viewport-display-strip]')
  const stage = document.querySelector('[data-workspace-stage]')
  const inspector = document.querySelector('[data-workspace-panel="inspector"]')
  const dock = document.querySelector('[data-workspace-panel="dock"]')
  const canvas = stage?.querySelector('canvas') ?? null
  const app = document.querySelector('.app')
  const controls = []
  const clipped = []
  for (const el of strip?.querySelectorAll('button,select,input') ?? []) {
    if (!(el instanceof HTMLElement) || el.getClientRects().length === 0) continue
    const box = el.getBoundingClientRect()
    if (box.width === 0 || box.height === 0) continue
    const label = el.getAttribute('aria-label') || el.textContent?.trim().slice(0, 40) || el.getAttribute('data-viewport-display-mode-option') || ''
    controls.push({ label, tag: el.tagName, left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height })
    if (box.left < -1.5 || box.right > window.innerWidth + 1.5 || box.top < -1.5 || box.bottom > window.innerHeight + 1.5) {
      clipped.push({ label, left: box.left, right: box.right, top: box.top, bottom: box.bottom })
    }
  }
  return {
    workspace: app?.dataset.workspace ?? '',
    editorMode: app?.dataset.editorMode ?? '',
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    docScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    shell: rect(shell),
    strip: rect(strip),
    stage: rect(stage),
    inspector: rect(inspector),
    dock: rect(dock),
    dockVisible: visible(dock),
    inspectorVisible: visible(inspector),
    stripVisible: visible(strip),
    canvas: canvas ? { cssWidth: canvas.getBoundingClientRect().width, cssHeight: canvas.getBoundingClientRect().height, width: canvas.width, height: canvas.height } : null,
    stripControls: controls,
    stripClipped: clipped,
    inspectorScrollWidth: inspector?.scrollWidth ?? null,
    inspectorClientWidth: inspector?.clientWidth ?? null,
    stripScrollWidth: strip?.scrollWidth ?? null,
    stripClientWidth: strip?.clientWidth ?? null,
    shellScrollWidth: shell?.scrollWidth ?? null,
    shellClientWidth: shell?.clientWidth ?? null,
  }
})()`

function assertLayout(m, label, options = {}) {
  assert(m.workspace !== '', `${label}: app loaded`)
  assert(m.docScrollWidth <= m.innerWidth + 1, `${label}: no document horizontal overflow (${m.docScrollWidth} <= ${m.innerWidth})`)
  assert(m.bodyScrollWidth <= m.innerWidth + 1, `${label}: no body horizontal overflow (${m.bodyScrollWidth} <= ${m.innerWidth})`)
  assert(m.shell !== null && m.shell.left >= -1 && m.shell.right <= m.innerWidth + 1, `${label}: shell within viewport ${JSON.stringify(m.shell)}`)
  assert(m.shellScrollWidth <= m.shellClientWidth + 1, `${label}: shell has no horizontal scroll (${m.shellScrollWidth} <= ${m.shellClientWidth})`)
  assert(m.stripVisible && m.strip !== null, `${label}: display strip visible`)
  assert(m.strip.left >= -1 && m.strip.right <= m.innerWidth + 1 && m.strip.top >= -1 && m.strip.bottom <= m.innerHeight + 1, `${label}: display strip inside viewport ${JSON.stringify(m.strip)}`)
  assert(m.stripScrollWidth <= m.stripClientWidth + 1, `${label}: display strip has no horizontal scroll (${m.stripScrollWidth} <= ${m.stripClientWidth})`)
  assert(m.stripClipped.length === 0, `${label}: no clipped display strip controls ${JSON.stringify(m.stripClipped)}`)
  const labels = m.stripControls.map((entry) => entry.label)
  assert(labels.includes('Wireframe'), `${label}: persistent Wireframe control visible; labels=${JSON.stringify(labels)}`)
  assert(labels.some((label) => label.startsWith('Mesh display mode:')), `${label}: mesh mode trigger visible; labels=${JSON.stringify(labels)}`)
  assert(labels.includes('Clean View') || labels.includes('Exit Clean View'), `${label}: Clean View control visible; labels=${JSON.stringify(labels)}`)
  assert(labels.includes('Display options'), `${label}: display options trigger visible; labels=${JSON.stringify(labels)}`)
  assert(m.stage !== null && m.stage.width > 0 && m.stage.height > 0, `${label}: stage retains layout size ${JSON.stringify(m.stage)}`)
  assert(m.stage.left >= -1 && m.stage.right <= m.innerWidth + 1 && m.stage.top >= -1 && m.stage.bottom <= m.innerHeight + 1, `${label}: stage inside viewport`)
  assert(m.canvas !== null && m.canvas.cssWidth > 0 && m.canvas.cssHeight > 0 && m.canvas.width > 0 && m.canvas.height > 0, `${label}: viewport canvas has live size`)
  assert(m.inspectorVisible && m.inspector !== null, `${label}: inspector visible`)
  assert(m.inspector.width >= 280 - 1, `${label}: inspector at least 280px (${m.inspector.width})`)
  assert(m.inspectorScrollWidth <= m.inspectorClientWidth + 1, `${label}: inspector has no horizontal scroll (${m.inspectorScrollWidth} <= ${m.inspectorClientWidth})`)
  if (options.animate) {
    assert(m.dockVisible && m.dock !== null && m.dock.height > 0, `${label}: Animate dock visible ${JSON.stringify(m.dock)}`)
    assert(m.dock.left >= -1 && m.dock.right <= m.innerWidth + 1 && m.dock.bottom <= m.innerHeight + 1, `${label}: dock inside viewport`)
    assert(m.stage.height >= 120, `${label}: stage keeps usable height beside dock (${m.stage.height})`)
  }
  if (options.inspectorWidth !== undefined) {
    assert(Math.abs(m.inspector.width - options.inspectorWidth) <= 1, `${label}: inspector width ${m.inspector.width} matches ${options.inspectorWidth}`)
  }
}

async function measureLayout(label) {
  return evaluate(layoutExpression)
}

async function ensureWorkspace(workspace, mode) {
  if (workspace === 'animate') {
    const active = await evaluate(`document.querySelector('.app')?.dataset.workspace === 'animate'`)
    if (!active) {
      await pointerClick('[data-mode="animate"]')
      await waitFor(`document.querySelector('.app')?.dataset.workspace === 'animate'`, 'animate workspace')
      await sleep(200)
    }
    return
  }
  if (workspace === 'paint') {
    const active = await evaluate(`document.querySelector('.app')?.dataset.workspace === 'paint'`)
    if (!active) {
      await pointerClick('[data-mode="paint"]')
      await waitFor(`document.querySelector('.app')?.dataset.workspace === 'paint'`, 'paint workspace')
      await sleep(180)
    }
    return
  }
  if (workspace === 'shape') {
    await pointerClick('[data-mode="shape"]')
    await waitFor(`document.querySelector('.app')?.dataset.editorMode === 'shape'`, 'shape mode')
    await sleep(160)
    return
  }
  if (workspace === 'render') {
    await pointerClick('[data-workspace-tab="render"]')
    await waitFor(`document.querySelector('.app')?.dataset.workspace === 'render'`, 'render workspace')
    await sleep(180)
    return
  }
  await pointerClick('[data-mode="object"]')
  await waitFor(`document.querySelector('.app')?.dataset.editorMode === 'object'`, 'object mode')
  await sleep(160)
  void mode
}

async function openOptionsMenu() {
  const open = await evaluate(`document.querySelector('[data-viewport-display-options]') !== null`)
  if (!open) await pointerClick('[data-viewport-display-options-trigger]')
  await waitFor(`document.querySelector('[data-viewport-display-options]') !== null`, 'options menu open')
  await sleep(100)
}

async function closeOptionsMenuWithEscape() {
  if (await evaluate(`document.querySelector('[data-viewport-display-options]') !== null`)) {
    await pressKey('Escape')
    await waitFor(`document.querySelector('[data-viewport-display-options]') === null`, 'options menu closed')
  }
}

async function displayState() {
  return evaluate(`(() => {
    const app = document.querySelector('.app')
    const host = document.querySelector('.viewport-host')
    const strip = document.querySelector('[data-viewport-display-strip]')
    const attr = (el, name) => el?.getAttribute(name) ?? null
    const pressed = (selector) => attr(document.querySelector(selector), 'aria-pressed')
    const value = (selector) => document.querySelector(selector)?.value ?? null
    const menuOpen = document.querySelector('[data-viewport-display-options]') !== null
    const modeMenuOpen = document.querySelector('[data-viewport-display-mode-menu]') !== null
    const cleanButton = document.querySelector('[data-viewport-display-clean-view]')
    return {
      app: {
        meshMode: attr(app, 'data-display-mesh-mode'),
        wireMode: attr(app, 'data-display-wire-mode'),
        grid: attr(app, 'data-display-grid'),
        xray: attr(app, 'data-display-xray'),
        bones: attr(app, 'data-display-bones'),
        editorOverrides: attr(app, 'data-display-editor-overrides'),
        cleanView: attr(app, 'data-display-clean-view'),
        rigBoneStyle: attr(app, 'data-rig-bone-style'),
        rigBoneXray: attr(app, 'data-rig-bone-xray'),
      },
      host: {
        displayMode: attr(host, 'data-model-display-mode'),
        edgeMode: attr(host, 'data-model-edge-mode'),
        edgeVisible: attr(host, 'data-model-edge-visible'),
        edgeCount: attr(host, 'data-model-edge-count'),
        xray: attr(host, 'data-model-xray'),
        grid: attr(host, 'data-model-grid'),
        cleanView: attr(host, 'data-model-clean-view'),
        overlays: {
          helpers: attr(host, 'data-model-overlay-helpers'),
          references: attr(host, 'data-model-overlay-references'),
          selection: attr(host, 'data-model-overlay-selection'),
          rig: attr(host, 'data-model-overlay-rig'),
          motion: attr(host, 'data-model-overlay-motion'),
        },
        rigOverlayVisible: attr(host, 'data-rig-overlay-visible'),
        rigPickable: attr(host, 'data-rig-pickable'),
        rigStyle: attr(host, 'data-rig-style'),
        rigBoneXray: attr(host, 'data-rig-bone-xray'),
        rigShowJoints: attr(host, 'data-rig-show-joints'),
        rigShowLabels: attr(host, 'data-rig-show-labels'),
        rigShowAxes: attr(host, 'data-rig-show-axes'),
        rigJointCount: Number(attr(host, 'data-rig-joint-count') ?? '0'),
        rigVisibleJointCount: Number(attr(host, 'data-rig-visible-joint-count') ?? '0'),
        rigBoneCount: Number(attr(host, 'data-rig-bone-count') ?? '0'),
      },
      strip: {
        meshMode: attr(strip, 'data-mesh-mode'),
        wireMode: attr(strip, 'data-wire-mode'),
        cleanView: attr(strip, 'data-clean-view'),
        wireframePressed: pressed('[data-viewport-display-wireframe]'),
        modeExpanded: attr(document.querySelector('[data-viewport-display-mode-trigger]'), 'aria-expanded'),
        modeLabel: attr(document.querySelector('[data-viewport-display-mode-trigger]'), 'aria-label'),
        cleanPressed: attr(cleanButton, 'aria-pressed'),
        cleanText: cleanButton?.textContent?.trim() ?? null,
        optionsExpanded: attr(document.querySelector('[data-viewport-display-options-trigger]'), 'aria-expanded'),
        menuOpen,
        modeMenuOpen,
        options: {
          xray: pressed('[data-viewport-display-xray]'),
          grid: pressed('[data-viewport-display-grid]'),
          bones: pressed('[data-viewport-display-bones]'),
          edgeColor: value('[data-viewport-display-edge-color]'),
          edgeOpacity: value('[data-viewport-display-edge-opacity]'),
          edgeWidth: value('[data-viewport-display-edge-width]'),
          edgeScope: value('[data-viewport-display-edge-scope]'),
          edgeOccluded: value('[data-viewport-display-edge-occluded]'),
          edgeOpacityOutput: document.querySelector('[data-viewport-display-edge-opacity]')?.closest('label')?.querySelector('output')?.textContent ?? null,
          edgeWidthOutput: document.querySelector('[data-viewport-display-edge-width]')?.closest('label')?.querySelector('output')?.textContent ?? null,
          boneStyle: value('[data-viewport-display-bone-style]'),
          boneXray: pressed('[data-viewport-display-bone-xray]'),
          boneJoints: pressed('[data-viewport-display-bone-joints]'),
          boneNames: pressed('[data-viewport-display-bone-names]'),
          boneAxes: pressed('[data-viewport-display-bone-axes]'),
          overlays: {
            helpers: pressed('[data-viewport-display-overlay="helpers"]'),
            references: pressed('[data-viewport-display-overlay="references"]'),
            selection: pressed('[data-viewport-display-overlay="selection"]'),
            rig: pressed('[data-viewport-display-overlay="rig"]'),
            motion: pressed('[data-viewport-display-overlay="motion"]'),
          },
        },
      },
      active: document.activeElement ? {
        tag: document.activeElement.tagName,
        id: document.activeElement.id,
        label: document.activeElement.getAttribute('aria-label') ?? '',
        text: document.activeElement.textContent?.trim().slice(0, 40) ?? '',
        isOptionsTrigger: document.activeElement === document.querySelector('[data-viewport-display-options-trigger]'),
        isModeTrigger: document.activeElement === document.querySelector('[data-viewport-display-mode-trigger]'),
        isCleanButton: document.activeElement === cleanButton,
      } : null,
    }
  })()`)
}

async function setNativeInputValue(selector, value, eventType = 'input') {
  const ok = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement)) return false
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
    setter.call(el, ${JSON.stringify(value)})
    el.dispatchEvent(new Event(${JSON.stringify(eventType)}, { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
  assert(ok, `set value ${selector}`)
  await sleep(100)
}

async function exerciseDisplayStripAndCleanView(fixtureLabel) {
  const initial = await displayState()
  assert(initial.app.meshMode === 'solid' && initial.app.grid === 'true' && initial.app.xray === 'false' && initial.app.cleanView === 'false', `${fixtureLabel}: default display state`)
  assert(initial.strip.wireframePressed === 'false' && initial.strip.cleanText === 'Clean View', `${fixtureLabel}: default strip labels`)

  // One-click Wireframe toggle round trip.
  await pointerClick('[data-viewport-display-wireframe]')
  let state = await displayState()
  assert(state.app.meshMode === 'solid-wireframe' && state.strip.meshMode === 'solid-wireframe' && state.strip.wireframePressed === 'true', `${fixtureLabel}: Wireframe toggle selects last wire mode`)
  assert(state.host.displayMode === 'solid-wireframe' && state.host.edgeVisible === 'true', `${fixtureLabel}: viewport follows Wireframe toggle`)
  await pointerClick('[data-viewport-display-wireframe]')
  state = await displayState()
  assert(state.app.meshMode === 'solid' && state.app.wireMode === 'solid-wireframe' && state.strip.wireframePressed === 'false', `${fixtureLabel}: Wireframe toggle returns Solid and remembers last wire mode`)

  // Mode menu via pointer: Wireframe Only.
  await pointerClick('[data-viewport-display-mode-trigger]')
  await waitFor(`document.querySelector('[data-viewport-display-mode-menu]') !== null`, 'mode menu open')
  const modeMenuState = await displayState()
  assert(modeMenuState.strip.modeExpanded === 'true' && modeMenuState.strip.modeMenuOpen, `${fixtureLabel}: mode menu expanded`)
  const modeChecks = await evaluate(`[...document.querySelectorAll('[data-viewport-display-mode-option]')].map((el) => ({ mode: el.getAttribute('data-viewport-display-mode-option'), checked: el.getAttribute('aria-checked'), role: el.getAttribute('role'), text: el.textContent?.trim() }))`)
  assert(modeChecks.length === 3 && modeChecks.every((entry) => entry.role === 'menuitemradio'), `${fixtureLabel}: mode menu lists three radio items ${JSON.stringify(modeChecks)}`)
  const modeOptionHit = await hitTest('[data-viewport-display-mode-option="wireframe"]')
  if (modeOptionHit.hitInside) {
    await pointerClick('[data-viewport-display-mode-option="wireframe"]')
    state = await displayState()
    assert(state.app.meshMode === 'wireframe' && state.app.wireMode === 'wireframe' && state.strip.modeMenuOpen === false, `${fixtureLabel}: pointer mode menu selects Wireframe Only`)
  } else {
    noteMenuClipping('[data-viewport-display-mode-option="wireframe"]', modeOptionHit)
    // Real pointer dispatch lands on the canvas when clipped; prove it leaves state unchanged.
    await pointerClick('[data-viewport-display-mode-option="wireframe"]')
    const pointerResult = await displayState()
    assert(pointerResult.app.meshMode === 'solid' && pointerResult.strip.modeMenuOpen === true, `${fixtureLabel}: clipped mode option pointer click cannot select a mode`)
    await focusSelector('[data-viewport-display-mode-option="wireframe"]')
    await pressKey('Enter')
    state = await displayState()
    assert(state.app.meshMode === 'wireframe' && state.app.wireMode === 'wireframe' && state.strip.modeMenuOpen === false, `${fixtureLabel}: keyboard fallback selects Wireframe Only while pointer path is blocked`)
  }
  assert(state.active?.isModeTrigger === true, `${fixtureLabel}: mode menu closes and returns focus to trigger`)

  // Mode menu via real keyboard: Enter opens, Tab moves through options, Enter chooses Solid + Wireframe.
  await pressKey('Enter')
  await waitFor(`document.querySelector('[data-viewport-display-mode-menu]') !== null`, 'mode menu keyboard open')
  state = await displayState()
  assert(state.strip.modeMenuOpen && state.active?.isModeTrigger === true, `${fixtureLabel}: Enter opens mode menu with trigger focused`)
  await pressKey('Tab')
  const firstOption = await evaluate(`document.activeElement?.getAttribute('data-viewport-display-mode-option') ?? ''`)
  assert(firstOption === 'solid', `${fixtureLabel}: Tab moves focus into first mode option (${firstOption})`)
  await pressKey('Tab')
  const secondOption = await evaluate(`document.activeElement?.getAttribute('data-viewport-display-mode-option') ?? ''`)
  assert(secondOption === 'solid-wireframe', `${fixtureLabel}: Tab moves focus to second mode option (${secondOption})`)
  await pressKey('Enter')
  await resetStripScroll()
  state = await displayState()
  assert(state.app.meshMode === 'solid-wireframe' && state.strip.modeMenuOpen === false, `${fixtureLabel}: keyboard selects Solid + Wireframe`)
  assert(state.active?.isModeTrigger === true, `${fixtureLabel}: keyboard mode selection returns focus to trigger`)

  // Mode menu via pointer/keyboard fallback: Solid (keeps last wire mode) then Wireframe Only.
  await pointerClick('[data-viewport-display-mode-trigger]')
  await clickOrKey('[data-viewport-display-mode-option="solid"]')
  state = await displayState()
  assert(state.app.meshMode === 'solid' && state.app.wireMode === 'solid-wireframe', `${fixtureLabel}: Solid mode keeps last wire mode`)
  await pointerClick('[data-viewport-display-mode-trigger]')
  await clickOrKey('[data-viewport-display-mode-option="wireframe"]')
  state = await displayState()
  assert(state.app.meshMode === 'wireframe', `${fixtureLabel}: wireframe active for options checks`)

  // Options menu: pointer open, toggles, edge/rig controls, Escape focus return.
  await openOptionsMenu()
  const optionsRect = (await appSnapshot()).rects.optionsMenu
  assert(optionsRect !== null && optionsRect.left >= -1 && optionsRect.right <= (await evaluate('window.innerWidth')) + 1 && optionsRect.top >= -1 && optionsRect.bottom <= (await evaluate('window.innerHeight')) + 1, `${fixtureLabel}: options menu layout rect inside viewport ${JSON.stringify(optionsRect)}`)
  const optionsHit = await hitTest('[data-viewport-display-options]')
  let menuClipShot = null
  if (!optionsHit.hitInside) {
    noteMenuClipping('[data-viewport-display-options]', optionsHit)
    menuClipShot = await screenshot(`${fixtureLabel}-display-menu-clipped`)
  }
  const optionLabels = await evaluate(`[...document.querySelectorAll('[data-viewport-display-options] button, [data-viewport-display-options] select, [data-viewport-display-options] input')].filter((el) => el.getClientRects().length > 0).map((el) => el.getAttribute('aria-label') || el.textContent?.trim() || el.getAttribute('data-viewport-display-overlay') || '')`)
  for (const required of ['X-Ray', 'Grid', 'Bones', 'Edge color', 'Edge opacity', 'Edge width', 'Edge scope', 'Occluded edges', 'Bone style', 'Bone X-Ray', 'Joints', 'Names', 'Axes', 'Helpers', 'References', 'Selection', 'Rig', 'Motion']) {
    assert(optionLabels.includes(required), `${fixtureLabel}: options control ${required} present; got ${JSON.stringify(optionLabels)}`)
  }

  await clickOrKey('[data-viewport-display-xray]')
  await clickOrKey('[data-viewport-display-grid]')
  await clickOrKey('[data-viewport-display-bones]')
  const overlayNames = ['helpers', 'references', 'selection', 'rig', 'motion']
  for (const overlay of overlayNames) {
    await clickOrKey(`[data-viewport-display-overlay="${overlay}"]`)
    const off = await displayState()
    assert(off.strip.options.overlays[overlay] === 'false', `${fixtureLabel}: overlay ${overlay} toggles off`)
  }
  for (const overlay of overlayNames) {
    await clickOrKey(`[data-viewport-display-overlay="${overlay}"]`)
  }
  state = await displayState()
  assert(state.strip.options.xray === 'true' && state.app.xray === 'true' && state.host.xray === 'true', `${fixtureLabel}: X-Ray toggles desired and effective state`)
  assert(state.strip.options.grid === 'false' && state.app.grid === 'false' && state.host.grid === 'false', `${fixtureLabel}: Grid toggles off`)
  assert(state.strip.options.bones === 'true' && state.app.bones === 'true', `${fixtureLabel}: Bones toggles on`)
  for (const overlay of ['helpers', 'references', 'selection', 'rig', 'motion']) {
    assert(state.strip.options.overlays[overlay] === 'true', `${fixtureLabel}: overlay ${overlay} pressed state=${JSON.stringify(state.strip.options.overlays)}`)
    assert(state.host.overlays[overlay] === 'true', `${fixtureLabel}: overlay ${overlay} reaches viewport host`)
  }
  assert(state.host.rigOverlayVisible === 'true' && state.host.rigPickable === 'true', `${fixtureLabel}: Bones + rig overlay makes rig visible and pickable in Animate`)

  // Edge controls: keyboard range/select + color value input.
  await focusSelector('[data-viewport-display-edge-opacity]')
  await pressKey('ArrowLeft')
  await pressKey('ArrowLeft')
  await focusSelector('[data-viewport-display-edge-width]')
  await pressKey('ArrowRight')
  await pressKey('ArrowRight')
  await setNativeInputValue('[data-viewport-display-edge-scope]', 'selection', 'change')
  await setNativeInputValue('[data-viewport-display-edge-occluded]', 'visible', 'change')
  await setNativeInputValue('[data-viewport-display-edge-color]', '#ff5500')
  state = await displayState()
  assert(Number(state.strip.options.edgeOpacity) < 1 && state.strip.options.edgeOpacityOutput !== '100%', `${fixtureLabel}: edge opacity changes by keyboard (${state.strip.options.edgeOpacity})`)
  assert(Number(state.strip.options.edgeWidth) > 1 && state.strip.options.edgeWidthOutput !== '1.00×', `${fixtureLabel}: edge width changes by keyboard (${state.strip.options.edgeWidth})`)
  assert(state.strip.options.edgeScope === 'selection', `${fixtureLabel}: edge scope changes by keyboard (${state.strip.options.edgeScope})`)
  assert(state.strip.options.edgeOccluded === 'visible', `${fixtureLabel}: occluded edge mode changes by keyboard (${state.strip.options.edgeOccluded})`)
  assert(state.strip.options.edgeColor === '#ff5500', `${fixtureLabel}: edge color accepted`)

  // Rig bone preferences via keyboard select and pointer toggles.
  await setNativeInputValue('[data-viewport-display-bone-style]', 'wire', 'change')
  await clickOrKey('[data-viewport-display-bone-xray]')
  await clickOrKey('[data-viewport-display-bone-names]')
  await clickOrKey('[data-viewport-display-bone-axes]')
  await clickOrKey('[data-viewport-display-bone-joints]')
  await clickOrKey('[data-viewport-display-bone-joints]')
  state = await displayState()
  assert(state.strip.options.boneStyle === 'wire' && state.app.rigBoneStyle === 'wire' && state.host.rigStyle === 'wire', `${fixtureLabel}: bone style changes to wire (${state.strip.options.boneStyle})`)
  assert(state.strip.options.boneXray === 'true' && state.app.rigBoneXray === 'true' && state.host.rigBoneXray === 'true', `${fixtureLabel}: Bone X-Ray toggles on`)
  assert(state.strip.options.boneNames === 'true' && state.host.rigShowLabels === 'true', `${fixtureLabel}: bone names toggle reaches viewport`)
  assert(state.strip.options.boneAxes === 'true' && state.host.rigShowAxes === 'true', `${fixtureLabel}: bone axes toggle reaches viewport`)
  assert(state.strip.options.boneJoints === 'true' && state.host.rigShowJoints === 'true', `${fixtureLabel}: bone joints restored on`)

  // Snapshot desired state while the options menu is open.
  const desired = await displayState()
  const desiredSnapshot = JSON.stringify({
    app: desired.app,
    strip: {
      meshMode: desired.strip.meshMode,
      wireMode: desired.strip.wireMode,
      wireframePressed: desired.strip.wireframePressed,
      options: desired.strip.options,
    },
    host: {
      displayMode: desired.host.displayMode,
      edgeVisible: desired.host.edgeVisible,
      rigStyle: desired.host.rigStyle,
      rigBoneXray: desired.host.rigBoneXray,
      rigShowJoints: desired.host.rigShowJoints,
      rigShowLabels: desired.host.rigShowLabels,
      rigShowAxes: desired.host.rigShowAxes,
    },
  })

  // Escape closes the options menu and returns focus to its trigger.
  await pressKey('Escape')
  state = await displayState()
  assert(state.strip.menuOpen === false && state.strip.optionsExpanded === 'false', `${fixtureLabel}: Escape closes options menu`)
  assert(state.active?.isOptionsTrigger === true, `${fixtureLabel}: Escape returns focus to options trigger`)

  // Enter Clean View by pointer; effective overlays hide, wireframe/edge stay.
  const cleanRect = await centerOf('[data-viewport-display-clean-view]')
  assert(cleanRect.width > 0 && cleanRect.height > 0, `${fixtureLabel}: Clean View button visible`)
  await pointerClick('[data-viewport-display-clean-view]')
  state = await displayState()
  assert(state.app.cleanView === 'true' && state.strip.cleanView === 'true' && state.host.cleanView === 'true', `${fixtureLabel}: Clean View active`)
  assert(state.strip.cleanText === 'Exit Clean View' && state.strip.cleanPressed === 'true', `${fixtureLabel}: Clean View exposes Exit label and pressed state`)
  assert(state.app.meshMode === 'wireframe' && state.host.displayMode === 'wireframe', `${fixtureLabel}: Clean View retains wireframe mesh mode`)
  const cleanActive = await evaluate(`document.activeElement === document.querySelector('[data-viewport-display-clean-view]')`)
  assert(cleanActive, `${fixtureLabel}: Clean View button retains focus`)

  // Inspect desired pressed states and effective viewport masks with options open.
  await pointerClick('[data-viewport-display-options-trigger]')
  await waitFor(`document.querySelector('[data-viewport-display-options]') !== null`, 'clean view options open')
  const cleanOpen = await displayState()
  assert(cleanOpen.strip.options.xray === 'true' && cleanOpen.app.xray === 'false' && cleanOpen.host.xray === 'false', `${fixtureLabel}: Clean View masks effective X-Ray without losing desired ${JSON.stringify({ app: cleanOpen.app, host: cleanOpen.host, options: cleanOpen.strip.options })}`)
  assert(cleanOpen.strip.options.grid === 'false' && cleanOpen.app.grid === 'false' && cleanOpen.host.grid === 'false', `${fixtureLabel}: Clean View keeps grid off`)
  assert(cleanOpen.app.bones === 'false' && cleanOpen.host.rigOverlayVisible === 'false' && cleanOpen.host.rigPickable === 'false', `${fixtureLabel}: Clean View hides rig bones and picking ${JSON.stringify({ app: cleanOpen.app, host: cleanOpen.host })}`)
  for (const overlay of ['helpers', 'references', 'selection', 'rig', 'motion']) {
    assert(cleanOpen.strip.options.overlays[overlay] === 'true', `${fixtureLabel}: Clean View keeps desired overlay ${overlay} pressed`)
    assert(cleanOpen.host.overlays[overlay] === 'false', `${fixtureLabel}: Clean View masks effective overlay ${overlay}`)
  }
  assert(cleanOpen.strip.options.edgeScope === 'selection' && cleanOpen.strip.options.edgeOccluded === 'visible', `${fixtureLabel}: Clean View retains edge style`)
  await pressKey('Escape')
  await waitFor(`document.querySelector('[data-viewport-display-options]') === null`, 'clean view options closed')

  // Exit Clean View by real keyboard Enter; all desired settings restore.
  await focusSelector('[data-viewport-display-clean-view]')
  await pressKey('Enter')
  state = await displayState()
  assert(state.app.cleanView === 'false' && state.strip.cleanView === 'false' && state.host.cleanView === 'false', `${fixtureLabel}: Enter exits Clean View`)
  assert(state.strip.cleanText === 'Clean View' && state.strip.cleanPressed === 'false', `${fixtureLabel}: Clean View button returns to entry label`)
  assert(state.host.rigOverlayVisible === 'true' && state.host.rigPickable === 'true', `${fixtureLabel}: Clean View exit restores rig overlay and picking`)
  await pointerClick('[data-viewport-display-options-trigger]')
  await waitFor(`document.querySelector('[data-viewport-display-options]') !== null`, 'restored options open')
  const restored = await displayState()
  const restoredSnapshot = JSON.stringify({
    app: restored.app,
    strip: {
      meshMode: restored.strip.meshMode,
      wireMode: restored.strip.wireMode,
      wireframePressed: restored.strip.wireframePressed,
      options: restored.strip.options,
    },
    host: {
      displayMode: restored.host.displayMode,
      edgeVisible: restored.host.edgeVisible,
      rigStyle: restored.host.rigStyle,
      rigBoneXray: restored.host.rigBoneXray,
      rigShowJoints: restored.host.rigShowJoints,
      rigShowLabels: restored.host.rigShowLabels,
      rigShowAxes: restored.host.rigShowAxes,
    },
  })
  assert(desiredSnapshot === restoredSnapshot, `${fixtureLabel}: Clean View restore matches exact desired settings desired=${desiredSnapshot} restored=${restoredSnapshot}`)
  await pressKey('Escape')
  state = restored
  const result = { desired: desired.strip, clean: cleanOpen, restored: restored.strip, cleanActive, menuClipShot, optionsHit, modeOptionHit }
  recordCase(`${fixtureLabel}-display-strip`, { initial: initial.strip, result, app: state.app, host: state.host }, await screenshot(`${fixtureLabel}-display-strip`))
  return { state, desiredSnapshot, restoredSnapshot }
}

async function focusOrderCheck(label) {
  const expected = await evaluate(`(() => {
    const selector = 'a[href],button,input,select,textarea,summary,[tabindex]'
    const result = []
    const describe = (el) => ({
      tag: el.tagName,
      id: el.id || '',
      key: el.hasAttribute('data-viewport-display-wireframe') ? 'wireframe'
      : el.hasAttribute('data-viewport-display-mode-trigger') ? 'mode-trigger'
      : el.hasAttribute('data-viewport-display-clean-view') ? 'clean-view'
      : el.hasAttribute('data-viewport-display-options-trigger') ? 'options-trigger'
      : el.getAttribute('data-mode') || el.getAttribute('data-tool') || el.getAttribute('data-workspace-tab') || el.getAttribute('data-workspace-separator') || el.getAttribute('data-sidebar-tab') || '',
      aria: el.getAttribute('aria-label') || '',
      text: (el.textContent || '').trim().slice(0, 36),
      type: el.getAttribute('type') || '',
    })
    for (const el of document.querySelectorAll(selector)) {
      if (!(el instanceof HTMLElement)) continue
      if (el.matches(':disabled')) continue
      if (el.getAttribute('tabindex') !== null && Number(el.getAttribute('tabindex')) < 0) continue
      if (el.tagName === 'INPUT' && (el.getAttribute('type') === 'hidden' || el.getAttribute('type') === 'file')) continue
      if (el.closest('[hidden], [inert]')) continue
      const closedDetails = el.closest('details:not([open])')
      if (closedDetails !== null && el.tagName !== 'SUMMARY') continue
      const style = getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden') continue
      const rect = el.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) continue
      result.push(describe(el))
    }
    return result
  })()`)
  const optionsIndex = expected.findIndex((entry) => entry.key === 'options-trigger')
  assert(optionsIndex >= 0, `${label}: options trigger present in visible focus order`)
  const targetCount = Math.min(expected.length, optionsIndex + 4)
  const focusCleared = await evaluate(`(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    window.scrollTo(0, 0)
    return document.activeElement === document.body || document.activeElement === null
  })()`)
  assert(focusCleared, `${label}: focus cleared before Tab traversal (${await evaluate(`document.activeElement?.tagName ?? 'none'`)})`)
  await sleep(80)
  const visited = []
  for (let index = 0; index < targetCount; index += 1) {
    await pressKey('Tab', { wait: 45 })
    const active = await evaluate(`(() => {
      const el = document.activeElement
      if (!(el instanceof HTMLElement)) return null
      const rect = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      return {
        tag: el.tagName,
        id: el.id || '',
        key: el.hasAttribute('data-viewport-display-wireframe') ? 'wireframe'
      : el.hasAttribute('data-viewport-display-mode-trigger') ? 'mode-trigger'
      : el.hasAttribute('data-viewport-display-clean-view') ? 'clean-view'
      : el.hasAttribute('data-viewport-display-options-trigger') ? 'options-trigger'
      : el.getAttribute('data-mode') || el.getAttribute('data-tool') || el.getAttribute('data-workspace-tab') || el.getAttribute('data-workspace-separator') || el.getAttribute('data-sidebar-tab') || '',
        aria: el.getAttribute('aria-label') || '',
        text: (el.textContent || '').trim().slice(0, 36),
        type: el.getAttribute('type') || '',
        visible: rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && el.closest('[hidden], [inert]') === null,
        inViewport: rect.left >= -1.5 && rect.right <= window.innerWidth + 1.5 && rect.top >= -1.5 && rect.bottom <= window.innerHeight + 1.5,
        rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height },
      }
    })()`)
    assert(active !== null, `${label}: Tab ${index + 1} focuses an element`)
    assert(active.visible, `${label}: Tab ${index + 1} focused control visible ${JSON.stringify(active)}`)
    assert(active.inViewport, `${label}: Tab ${index + 1} focused control inside viewport ${JSON.stringify(active)}`)
    const expectedEntry = expected[index]
    assert(
      active.tag === expectedEntry.tag && active.id === expectedEntry.id && active.key === expectedEntry.key && active.aria === expectedEntry.aria && active.text === expectedEntry.text,
      `${label}: Tab ${index + 1} order mismatch expected=${JSON.stringify(expectedEntry)} actual=${JSON.stringify({ ...active, rect: undefined, visible: undefined, inViewport: undefined })}`,
    )
    visited.push({ ...active, rect: undefined, visible: undefined, inViewport: undefined })
  }
  const keys = visited.map((entry) => `${entry.tag}:${entry.key || entry.aria || entry.text}`)
  const required = ['BUTTON:object', 'BUTTON:shape', 'BUTTON:paint', 'BUTTON:animate', 'BUTTON:render', 'BUTTON:wireframe', 'BUTTON:mode-trigger', 'BUTTON:clean-view', 'BUTTON:options-trigger']
  let cursor = -1
  for (const key of required) {
    const index = keys.indexOf(key)
    assert(index > cursor, `${label}: focus order contains ${key} after previous control (index ${index}, cursor ${cursor}) keys=${JSON.stringify(keys)}`)
    cursor = index
  }
  recordCase(`${label}-focus-order`, { expectedCount: expected.length, visited, keys, required }, await screenshot(`${label}-focus-order`))
  return { visited, keys }
}

async function rigState(fixtureLabel) {
  const snapshot = await appSnapshot()
  return snapshot
}

async function selectRigRow(rowId, label) {
  const selector = `[data-rig-row-id="${rowId}"] [data-rig-row-name]`
  await pointerClick(selector, { scroll: true })
  await sleep(160)
  const snapshot = await appSnapshot()
  assert(snapshot.rigPrimaryTarget === rowId, `${label}: rig primary target ${rowId} (got ${snapshot.rigPrimaryTarget})`)
  assert(snapshot.rigTree?.rigPrimaryTarget === rowId, `${label}: rig tree reports primary ${rowId}`)
  const selected = snapshot.rigTreeRows.find((row) => row.id === rowId)
  assert(selected?.selected === 'true' && selected?.primary === 'true', `${label}: row ${rowId} selected and primary ${JSON.stringify(selected)}`)
  return snapshot
}

async function branchIsolationFlow(label) {
  const before = await appSnapshot()
  const frameBefore = before.animationFrame
  const clipBefore = before.animationClipId
  const revisionBefore = before.revision
  const dirtyBefore = before.dirty
  const rowBefore = before.rigTreeRows.find((row) => row.id === 'character-elbow-left')
  assert(rowBefore?.hidden === 'false', `${label}: elbow-left visible before hide`)

  // Hide branch elbow-left (inherits to hand-left).
  await pointerClick('[data-rig-row-id="character-elbow-left"] [data-rig-hide-toggle]', { scroll: true })
  let state = await appSnapshot()
  const elbowHidden = state.rigTreeRows.find((row) => row.id === 'character-elbow-left')
  const handHidden = state.rigTreeRows.find((row) => row.id === 'character-hand-left')
  assert(elbowHidden?.hidden === 'true' && handHidden?.hidden === 'true', `${label}: hide branch propagates to descendants`)
  assert(state.animationFrame === frameBefore && state.animationClipId === clipBefore && state.revision === revisionBefore && state.dirty === dirtyBefore, `${label}: hide branch is session-only`)

  // Isolate shoulder-left while elbow-left stays explicitly hidden.
  await pointerClick('[data-rig-row-id="character-shoulder-left"] [data-rig-isolate]', { scroll: true })
  state = await appSnapshot()
  assert(state.isolation?.includes('character-shoulder-left') === true, `${label}: isolation status visible (${state.isolation})`)
  const root = state.rigTreeRows.find((row) => row.id === 'character-shoulder-left')
  const elbowIsolated = state.rigTreeRows.find((row) => row.id === 'character-elbow-left')
  const otherBranch = state.rigTreeRows.find((row) => row.id === 'character-shoulder-right')
  assert(root?.isolationRoot === 'true' && root?.isolated === 'true' && root?.visible === 'true', `${label}: isolation root row marked ${JSON.stringify(root)}`)
  assert(elbowIsolated?.isolated === 'true' && elbowIsolated?.hidden === 'true', `${label}: hidden branch stays hidden inside isolation ${JSON.stringify(elbowIsolated)}`)
  assert(otherBranch?.isolated === 'false' && otherBranch?.hidden === 'true', `${label}: sibling branch excluded by isolation ${JSON.stringify(otherBranch)}`)
  assert(state.animationFrame === frameBefore && state.revision === revisionBefore, `${label}: isolation is session-only`)

  // Restore isolation: explicit hide remains; sibling branch returns.
  await pointerClick('[data-rig-restore-isolation]', { scroll: true })
  state = await appSnapshot()
  assert(state.isolation === null, `${label}: restore removes isolation status`)
  const elbowRestored = state.rigTreeRows.find((row) => row.id === 'character-elbow-left')
  const siblingRestored = state.rigTreeRows.find((row) => row.id === 'character-shoulder-right')
  assert(elbowRestored?.hidden === 'true' && siblingRestored?.hidden === 'false' && siblingRestored?.visible === 'true', `${label}: restore keeps prior hide and restores sibling visibility`)
  assert(state.animationFrame === frameBefore && state.revision === revisionBefore && state.dirty === dirtyBefore, `${label}: restore leaves document and frame untouched`)

  // Show elbow-left again.
  await pointerClick('[data-rig-row-id="character-elbow-left"] [data-rig-hide-toggle]', { scroll: true })
  state = await appSnapshot()
  assert(state.rigTreeRows.find((row) => row.id === 'character-elbow-left')?.hidden === 'false', `${label}: show branch restores visibility`)

  // Lock branch count is session-only and reversible.
  await pointerClick('[data-rig-row-id="character-shoulder-right"] [data-rig-lock-toggle]', { scroll: true })
  state = await appSnapshot()
  assert(Number(state.app.rigControlLockCount) >= 1 && state.rigTreeRows.find((row) => row.id === 'character-shoulder-right')?.locked === 'true', `${label}: lock branch updates lock count (${state.app.rigControlLockCount})`)
  assert(state.revision === revisionBefore && state.dirty === dirtyBefore, `${label}: lock is session-only`)
  await pointerClick('[data-rig-row-id="character-shoulder-right"] [data-rig-lock-toggle]', { scroll: true })
  state = await appSnapshot()
  assert(state.app.rigControlLockCount === '0', `${label}: unlock clears lock count`)

  recordCase(`${label}-branch-isolation`, { before: { frame: frameBefore, clip: clipBefore, revision: revisionBefore }, after: { frame: state.animationFrame, clip: state.animationClipId, revision: state.revision }, rows: state.rigTreeRows, isolation: state.isolation }, await screenshot(`${label}-branch-isolation`))
  return state
}

async function selectionAndFrameFlow(label, rowId, timelineRowId = null) {
  // Set a nonzero frame through the real range input pointer interaction.
  const scrub = await centerOf('[data-animation-scrub]', true)
  const scrubRect = await evaluate(`(() => { const r = document.querySelector('[data-animation-scrub]').getBoundingClientRect(); return { left: r.left, width: r.width, top: r.top, height: r.height } })()`)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: scrubRect.left + scrubRect.width * 0.5, y: scrubRect.top + scrubRect.height * 0.5, button: 'left', buttons: 1, clickCount: 1 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: scrubRect.left + scrubRect.width * 0.5, y: scrubRect.top + scrubRect.height * 0.5, button: 'left', buttons: 0, clickCount: 1 })
  await sleep(180)
  let state = await appSnapshot()
  const frameSet = state.animationFrame
  const clipSet = state.animationClipId
  assert(frameSet > 0 && clipSet !== '', `${label}: pointer scrub sets nonzero frame and active clip (frame=${frameSet}, clip=${clipSet})`)
  const revisionSet = state.revision
  const dirtySet = state.dirty
  const timelineFrameSet = state.timeline?.animationFrame ?? null
  assert(String(frameSet) === String(timelineFrameSet), `${label}: timeline frame mirrors app frame (${timelineFrameSet})`)

  const selected = await selectRigRow(rowId, label)
  assert(selected.animationFrame === frameSet && selected.animationClipId === clipSet && selected.revision === revisionSet && selected.dirty === dirtySet, `${label}: rig tree selection preserves frame/clip/revision/dirty`)
  assert(selected.selection?.groupIds?.includes(rowId) === true, `${label}: selection ids contain ${rowId} (${JSON.stringify(selected.selection)})`)
  assert(selected.timeline?.animationFrame === timelineFrameSet && selected.timeline?.activeClipId === clipSet, `${label}: timeline frame and clip unchanged on rig selection`)

  // Timeline row selection synchronizes back to the rig tree without changing frame.
  let timelineSelected = null
  if (timelineRowId !== null) {
    const rowSelector = `[data-animation-row-label][data-animation-row-node-id="${timelineRowId}"]`
    const exists = await evaluate(`document.querySelector(${JSON.stringify(rowSelector)}) !== null`)
    if (exists) {
      await pointerClick(rowSelector, { scroll: true })
      await sleep(160)
      timelineSelected = await appSnapshot()
      assert(timelineSelected.rigPrimaryTarget === timelineRowId, `${label}: timeline row selects stable rig target ${timelineRowId} (got ${timelineSelected.rigPrimaryTarget})`)
      assert(timelineSelected.animationFrame === frameSet && timelineSelected.animationClipId === clipSet && timelineSelected.revision === revisionSet && timelineSelected.dirty === dirtySet, `${label}: timeline selection preserves frame/clip/revision/dirty`)
    }
  }

  // Clear primary target button is reachable and does not move the frame.
  const clearEnabled = await evaluate(`document.querySelector('[data-rig-clear-primary-target]')?.disabled === false`)
  assert(clearEnabled, `${label}: clear primary target enabled with selection`)
  await pointerClick('[data-rig-clear-primary-target]', { scroll: true })
  const cleared = await appSnapshot()
  assert(cleared.rigPrimaryTarget === '' && cleared.selection?.groupIds?.length === 0 && cleared.selection?.partIds?.length === 0, `${label}: clear primary target clears selection ids`)
  assert(cleared.animationFrame === frameSet && cleared.animationClipId === clipSet && cleared.revision === revisionSet, `${label}: clear target preserves frame/clip/revision`)

  // Restore selection for later flows.
  await selectRigRow(rowId, `${label} reselect`)
  recordCase(`${label}-selection-frame`, {
    frameSet,
    clipSet,
    timelineFrameSet,
    selected: { primary: selected.rigPrimaryTarget, selection: selected.selection, timeline: selected.timeline },
    timelineSelected: timelineSelected ? { primary: timelineSelected.rigPrimaryTarget, selection: timelineSelected.selection, frame: timelineSelected.animationFrame } : null,
    cleared: { primary: cleared.rigPrimaryTarget, selection: cleared.selection, frame: cleared.animationFrame },
  }, await screenshot(`${label}-selection-frame`))
  return frameSet
}

async function keyFramesFor(nodeId) {
  return evaluate(`(() => {
    const track = document.querySelector('[data-animation-key-track][data-animation-row-node-id="${nodeId}"]')
    if (track === null) return null
    return track.getAttribute('data-animation-key-frames')
  })()`)
}

async function timelineKeyFlow(label, nodeId) {
  const framesBefore = await keyFramesFor(nodeId)
  assert(framesBefore === '0,12,24', `${label}: fixture key frames 0,12,24 (got ${framesBefore})`)
  const keySelector = `[data-animation-key-frame="12"][data-animation-key-node-id="${nodeId}"]`
  await scrollSelectorIntoView(keySelector)
  const trackRect = await evaluate(`(() => { const track = document.querySelector('[data-animation-key-track][data-animation-row-node-id="${nodeId}"]'); const r = track.getBoundingClientRect(); return { left: r.left, width: r.width } })()`)
  const keyCenter = await centerOf(keySelector)
  const deltaFrames = 4
  const deltaX = (trackRect.width / 24) * deltaFrames
  let before = await appSnapshot()
  const revisionBefore = before.revision
  const frameBefore = before.animationFrame
  const clipBefore = before.animationClipId

  // Pointer drag key from frame 12 to ~16.
  await pointerDrag({ x: keyCenter.x, y: keyCenter.y }, { x: keyCenter.x + deltaX, y: keyCenter.y }, 5)
  await waitFor(`document.querySelector('[data-animation-key-track][data-animation-row-node-id="${nodeId}"]')?.getAttribute('data-animation-key-frames') !== '0,12,24'`, `${label}: key drag commits move`)
  const afterDrag = await appSnapshot()
  const framesAfterDrag = await keyFramesFor(nodeId)
  assert(framesAfterDrag !== null && framesAfterDrag !== framesBefore, `${label}: pointer drag moves key (${framesBefore} -> ${framesAfterDrag})`)
  assert(afterDrag.revision === revisionBefore + 1, `${label}: pointer key drag is one undoable edit (${revisionBefore} -> ${afterDrag.revision})`)
  assert(afterDrag.dirty === 'true', `${label}: key move marks project dirty`)
  assert(afterDrag.animationFrame === frameBefore && afterDrag.animationClipId === clipBefore, `${label}: key drag preserves clip frame and active clip`)

  // Undo restores exact keys.
  await pointerClick('button[aria-keyshortcuts="Meta+Z Control+Z"]')
  await waitFor(`document.querySelector('[data-animation-key-track][data-animation-row-node-id="${nodeId}"]')?.getAttribute('data-animation-key-frames') === '0,12,24'`, `${label}: undo restores key frames`)
  await sleep(160)
  const afterUndo = await appSnapshot()
  assert(afterUndo.dirty === 'false', `${label}: undo restores clean baseline (${JSON.stringify({ before: revisionBefore, after: afterUndo.revision, dirty: afterUndo.dirty })})`)

  // Keyboard key move: pointer selects key, real ArrowRight moves it.
  const keyCenter2 = await centerOf(keySelector)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: keyCenter2.x, y: keyCenter2.y, button: 'none', buttons: 0 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: keyCenter2.x, y: keyCenter2.y, button: 'left', buttons: 1, clickCount: 1 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: keyCenter2.x, y: keyCenter2.y, button: 'left', buttons: 0, clickCount: 1 })
  await sleep(160)
  const selectedKey = await evaluate(`document.querySelector('[data-animation-key-frame="12"][data-animation-key-node-id="${nodeId}"]')?.getAttribute('aria-pressed')`)
  assert(selectedKey === 'true', `${label}: pointer selects key frame 12`)
  await pressKey('ArrowRight')
  await waitFor(`document.querySelector('[data-animation-key-track][data-animation-row-node-id="${nodeId}"]')?.getAttribute('data-animation-key-frames') === '0,13,24'`, `${label}: keyboard ArrowRight moves key`)
  const afterKeyMove = await appSnapshot()
  const framesAfterKey = await keyFramesFor(nodeId)
  assert(framesAfterKey === '0,13,24', `${label}: keyboard key move frame 12 -> 13 (${framesAfterKey})`)
  assert(afterKeyMove.revision === afterUndo.revision + 1 && afterKeyMove.dirty === 'true', `${label}: keyboard key move records one edit (${afterUndo.revision} -> ${afterKeyMove.revision})`)
  assert(afterKeyMove.animationFrame === frameBefore && afterKeyMove.animationClipId === clipBefore, `${label}: keyboard key move preserves frame/clip`)

  await pointerClick('button[aria-keyshortcuts="Meta+Z Control+Z"]')
  await waitFor(`document.querySelector('[data-animation-key-track][data-animation-row-node-id="${nodeId}"]')?.getAttribute('data-animation-key-frames') === '0,12,24'`, `${label}: undo restores keyboard key move`)
  await sleep(160)
  const afterKeyUndo = await appSnapshot()
  assert(afterKeyUndo.dirty === 'false', `${label}: undo keyboard move restores clean baseline`)

  // Pointer-cancel key drag leaves keys and revision untouched.
  const keyCenter3 = await centerOf(keySelector)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: keyCenter3.x, y: keyCenter3.y, button: 'none', buttons: 0 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: keyCenter3.x, y: keyCenter3.y, button: 'left', buttons: 1, clickCount: 1 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: keyCenter3.x + deltaX, y: keyCenter3.y, button: 'left', buttons: 1 })
  await sleep(100)
  const dragPreview = await keyFramesFor(nodeId)
  await evaluate(`(() => {
    const el = document.querySelector('[data-animation-key-frame="12"][data-animation-key-node-id="${nodeId}"]')
    if (!(el instanceof HTMLElement)) return false
    el.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, bubbles: true, cancelable: true }))
    return true
  })()`)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: keyCenter3.x + deltaX, y: keyCenter3.y, button: 'left', buttons: 0, clickCount: 1 })
  await sleep(180)
  const afterCancel = await appSnapshot()
  const framesAfterCancel = await keyFramesFor(nodeId)
  assert(framesAfterCancel === '0,12,24', `${label}: pointercancel cancels key drag without changing frames (${framesAfterCancel})`)
  assert(afterCancel.revision === afterKeyUndo.revision && afterCancel.dirty === 'false', `${label}: cancelled key drag records no edit (${afterKeyUndo.revision} -> ${afterCancel.revision})`)

  recordCase(`${label}-timeline-key-flow`, {
    framesBefore,
    drag: { framesAfterDrag, revision: afterDrag.revision, dirty: afterDrag.dirty, frame: afterDrag.animationFrame },
    undo: { revision: afterUndo.revision, dirty: afterUndo.dirty },
    keyboard: { framesAfterKey, revision: afterKeyMove.revision, frame: afterKeyMove.animationFrame },
    cancel: { preview: dragPreview, framesAfterCancel, revision: afterCancel.revision, dirty: afterCancel.dirty },
  }, await screenshot(`${label}-timeline-key-flow`))
}

async function workspaceSwitchFlow(label, expectedFrame, expectedClip) {
  // Enter Render from Animate: return path remembers Animate and frame stays.
  const before = await appSnapshot()
  await ensureWorkspace('render')
  const renderState = await appSnapshot()
  assert(renderState.workspace === 'render' && renderState.editorMode === 'object' && renderState.app.renderReturn === 'animate', `${label}: Render entered from Animate remembers return`)
  assert(renderState.animationFrame === expectedFrame && renderState.animationClipId === expectedClip, `${label}: Render preserves frame/clip (${renderState.animationFrame}/${renderState.animationClipId})`)
  assert(renderState.rects.strip !== null && renderState.rects.strip.width > 0, `${label}: display strip persists in Render`)
  const renderLayout = await measureLayout('render')
  assertLayout(renderLayout, `${label} Render`)
  await screenshot(`${label}-render`)

  await pointerClick('[data-workspace-render-return]')
  await waitFor(`document.querySelector('.app')?.dataset.workspace === 'animate'`, 'return to animate')
  await sleep(220)
  const returned = await appSnapshot()
  assert(returned.workspace === 'animate' && returned.editorMode === 'animate' && returned.app.renderReturn === '', `${label}: Render exit returns to Animate`)
  assert(returned.animationFrame === expectedFrame && returned.animationClipId === expectedClip, `${label}: returning from Render keeps frame/clip`)

  // Paint switch keeps display settings and strip visible; then back to Animate.
  await ensureWorkspace('paint')
  const paintState = await appSnapshot()
  assert(paintState.workspace === 'paint' && paintState.editorMode === 'paint', `${label}: Paint workspace activates`)
  assert(paintState.strip.meshMode === before.strip.meshMode && paintState.host.modelDisplayMode === before.host.modelDisplayMode, `${label}: display strip settings persist into Paint`)
  const paintLayout = await measureLayout('paint')
  assertLayout(paintLayout, `${label} Paint`)
  await ensureWorkspace('animate')
  const animateAgain = await appSnapshot()
  assert(animateAgain.workspace === 'animate' && animateAgain.editorMode === 'animate', `${label}: Animate workspace returns`)
  assert(animateAgain.strip.meshMode === before.strip.meshMode && animateAgain.host.modelDisplayMode === before.host.modelDisplayMode, `${label}: display strip settings persist across workspace switches`)

  // Shape switch and back.
  await ensureWorkspace('shape')
  const shapeState = await appSnapshot()
  assert(shapeState.editorMode === 'shape' && shapeState.modelSubmode === 'shape' && shapeState.workspace === 'model', `${label}: Shape mode activates in Model`)
  assert(shapeState.host.modelDisplayMode === before.host.modelDisplayMode, `${label}: display settings persist in Shape`)
  await ensureWorkspace('object')
  const objectState = await appSnapshot()
  assert(objectState.editorMode === 'object' && objectState.workspace === 'model', `${label}: Object mode returns in Model`)

  recordCase(`${label}-workspaces`, {
    before: { workspace: before.workspace, frame: before.animationFrame, clip: before.animationClipId },
    render: { workspace: renderState.workspace, editorMode: renderState.editorMode, return: renderState.app.renderReturn, frame: renderState.animationFrame, clip: renderState.animationClipId },
    returned: { workspace: returned.workspace, editorMode: returned.editorMode, frame: returned.animationFrame, clip: returned.animationClipId },
    paint: { workspace: paintState.workspace, displayMode: paintState.host.modelDisplayMode },
    shape: { editorMode: shapeState.editorMode, workspace: shapeState.workspace },
    object: { editorMode: objectState.editorMode, workspace: objectState.workspace },
  }, await screenshot(`${label}-workspaces`))
}

async function cameraFlyFlow(label) {
  await ensureWorkspace('object')
  // Select a part through the Parts tree so F focuses a real target.
  const partRow = '[data-part-id="character-hand-mesh-right"]'
  const exists = await evaluate(`document.querySelector(${JSON.stringify(partRow)}) !== null`)
  assert(exists, `${label}: part row exists for selection`)
  await pointerClick(partRow, { scroll: true })
  await sleep(160)
  const selected = await appSnapshot()
  assert(selected.selection?.partIds?.includes('character-hand-mesh-right') === true, `${label}: part selected for F focus`)

  const before = await appSnapshot()
  const revisionBefore = before.revision
  const dirtyBefore = before.dirty
  const flyRect = await centerOf('[data-camera-nav="fly"]')
  assert(flyRect.width > 0 && flyRect.height > 0, `${label}: Fly button visible`)
  await pointerClick('[data-camera-nav="fly"]')
  const flyState = await appSnapshot()
  assert(flyState.host.interactionMode === 'fly', `${label}: Fly mode active (${flyState.host.interactionMode})`)
  const flyPressed = await evaluate(`document.querySelector('[data-camera-nav="fly"]')?.getAttribute('aria-pressed')`)
  assert(flyPressed === 'true', `${label}: Fly button reports pressed`)

  const camBeforeW = await evaluate(`window.__lowpolyViewportCamera8kv?.getCameraState?.() ?? null`)
  await keyDown('KeyW')
  await sleep(320)
  await keyUp('KeyW')
  await sleep(160)
  const camAfterW = await evaluate(`window.__lowpolyViewportCamera8kv?.getCameraState?.() ?? null`)
  assert(camBeforeW !== null && camAfterW !== null, `${label}: camera hook available`)
  const delta = {
    x: camAfterW.position.x - camBeforeW.position.x,
    y: camAfterW.position.y - camBeforeW.position.y,
    z: camAfterW.position.z - camBeforeW.position.z,
  }
  const forward = {
    x: camBeforeW.target.x - camBeforeW.position.x,
    y: camBeforeW.target.y - camBeforeW.position.y,
    z: camBeforeW.target.z - camBeforeW.position.z,
  }
  const forwardLen = Math.hypot(forward.x, forward.y, forward.z) || 1
  const forwardDistance = (delta.x * forward.x + delta.y * forward.y + delta.z * forward.z) / forwardLen
  const targetDelta = {
    x: (camAfterW.target.x - camBeforeW.target.x) - delta.x,
    y: (camAfterW.target.y - camBeforeW.target.y) - delta.y,
    z: (camAfterW.target.z - camBeforeW.target.z) - delta.z,
  }
  const targetDeltaDistance = Math.hypot(targetDelta.x, targetDelta.y, targetDelta.z)
  const afterW = await appSnapshot()
  assert(forwardDistance > 0.05, `${label}: holding W flies forward (${forwardDistance})`)
  assert(targetDeltaDistance < 1e-3, `${label}: Fly W moves eye and target together (${targetDeltaDistance})`)
  assert(afterW.revision === revisionBefore && afterW.dirty === dirtyBefore, `${label}: Fly W is view-only`)

  // F focuses selection in Object mode.
  const camBeforeF = await evaluate(`window.__lowpolyViewportCamera8kv?.getCameraState?.() ?? null`)
  await pressKey('KeyF', { wait: 220 })
  const camAfterF = await evaluate(`window.__lowpolyViewportCamera8kv?.getCameraState?.() ?? null`)
  const fDelta = {
    position: Math.hypot(camAfterF.position.x - camBeforeF.position.x, camAfterF.position.y - camBeforeF.position.y, camAfterF.position.z - camBeforeF.position.z),
    target: Math.hypot(camAfterF.target.x - camBeforeF.target.x, camAfterF.target.y - camBeforeF.target.y, camAfterF.target.z - camBeforeF.target.z),
  }
  const afterF = await appSnapshot()
  assert(fDelta.position > 0.01 || fDelta.target > 0.01, `${label}: F focuses selection (${JSON.stringify(fDelta)})`)
  assert(afterF.revision === revisionBefore && afterF.dirty === dirtyBefore, `${label}: F focus is view-only`)
  await pointerClick('[data-camera-nav="orbit"]')
  const orbitState = await appSnapshot()
  assert(orbitState.host.interactionMode === 'orbit', `${label}: Orbit restores interaction mode`)

  recordCase(`${label}-camera-fly`, {
    before: camBeforeW,
    afterW: camAfterW,
    forwardDistance,
    targetDeltaDistance,
    beforeF: camBeforeF,
    afterF: camAfterF,
    fDelta,
    revisionBefore,
    revisionAfter: afterF.revision,
    dirtyAfter: afterF.dirty,
  }, await screenshot(`${label}-camera-fly`))
}

async function fixtureLayoutSizes(label, sizes, options = {}) {
  const rows = []
  for (const [width, height] of sizes) {
    await setViewport(width, height)
    await ensureWorkspace(options.workspace ?? 'animate')
    const layout = await measureLayout(`${label} ${width}x${height}`)
    assertLayout(layout, `${label} ${width}x${height}`, { animate: (options.workspace ?? 'animate') === 'animate' })
    const snapshot = await appSnapshot()
    const caseId = `${label}-${width}x${height}-${options.workspace ?? 'animate'}`
    const filename = await screenshot(caseId)
    recordCase(caseId, {
      layout,
      app: { workspace: snapshot.workspace, editorMode: snapshot.editorMode, animationFrame: snapshot.animationFrame, animationClipId: snapshot.animationClipId },
      rects: snapshot.rects,
      host: { rigOverlayVisible: snapshot.host.rigOverlayVisible, rigJointCount: snapshot.host.rigJointCount, rigVisibleJointCount: snapshot.host.rigVisibleJointCount },
    }, filename)
    rows.push({ width, height, layout })
  }
  return rows
}

async function characterFixtureFlow() {
  await setViewport(1280, 800)
  await reloadApp()
  await openFixture(path.join(FIXTURES, 'character.lowpoly'), 8, 'Rig display branching character')
  const loaded = await appSnapshot()
  assert(loaded.partIds.length === 8 && loaded.groupIds.length === 9, 'character fixture loaded with expected parts/groups')
  assert(loaded.agentTab === false && loaded.bridge !== null && loaded.bridgeVisible === true, 'web runtime exposes Bridge and hides Agent tab')
  recordCase('character-loaded', { app: loaded.app, bridge: loaded.bridge, agentTab: loaded.agentTab, selection: loaded.selection }, await screenshot('character-loaded'))

  // Visible focus order in Model/Object at 1280x800.
  await focusOrderCheck('character')
  await ensureWorkspace('object')

  // Sizes layout and reversible Clean View at all three acceptance sizes.
  for (const [width, height] of [[1024, 700], [1280, 800], [1440, 900]]) {
    await setViewport(width, height)
    await ensureWorkspace('animate')
    const layout = await measureLayout('character animate size')
    assertLayout(layout, `character ${width}x${height} animate`, { animate: true })
    const beforeClean = await displayState()
    await pointerClick('[data-viewport-display-clean-view]')
    const clean = await displayState()
    assert(clean.app.cleanView === 'true' && clean.strip.cleanText === 'Exit Clean View', `character ${width}x${height}: Clean View enters`)
    const exitRect = await centerOf('[data-viewport-display-clean-view]')
    assert(exitRect.width > 0 && exitRect.height > 0 && exitRect.left >= -1 && exitRect.right <= width + 1 && exitRect.top >= -1 && exitRect.bottom <= height + 1, `character ${width}x${height}: Exit Clean View visible/unclipped`)
    await pointerClick('[data-viewport-display-clean-view]')
    const restored = await displayState()
    assert(restored.app.cleanView === 'false' && restored.strip.cleanText === 'Clean View', `character ${width}x${height}: Clean View exits`)
    assert(restored.app.meshMode === beforeClean.app.meshMode && restored.app.grid === beforeClean.app.grid && restored.app.xray === beforeClean.app.xray && restored.app.bones === beforeClean.app.bones, `character ${width}x${height}: Clean View restore keeps settings`)
    const snapshot = await appSnapshot()
    const caseId = `character-${width}x${height}-animate`
    const filename = await screenshot(caseId)
    recordCase(caseId, { layout, cleanView: { before: beforeClean, clean, restored, exitRect }, rects: snapshot.rects, host: snapshot.host }, filename)
  }
  await setViewport(1280, 800)
  await ensureWorkspace('animate')

  // Display strip full controls + reversible Clean View.
  await exerciseDisplayStripAndCleanView('character')

  // Branch isolation/restore and selection/frame sync.
  const frame = await selectionAndFrameFlow('character', 'character-spine', 'character-shoulder-left')
  await branchIsolationFlow('character')

  // Timeline key drag/key/cancel flow.
  await timelineKeyFlow('character', 'character-shoulder-left')

  // Workspace/mode switches including Render round trip preserving frame/clip.
  const beforeWorkspace = await appSnapshot()
  await workspaceSwitchFlow('character', beforeWorkspace.animationFrame, beforeWorkspace.animationClipId)

  // Camera Fly W/F in Object mode.
  await cameraFlyFlow('character')

  // Re-enter Animate for mechanical fixture.
  await ensureWorkspace('animate')
}

async function mechanicalFixtureFlow() {
  await reloadApp()
  await openFixture(path.join(FIXTURES, 'mechanical.lowpoly'), 7, 'Rig display mechanical arm')
  const loaded = await appSnapshot()
  assert(loaded.partIds.length === 7 && loaded.groupIds.length === 6, 'mechanical fixture loaded with expected parts/groups')
  await ensureWorkspace('animate')
  const initial = await appSnapshot()
  assert(initial.rigTreeRows.some((row) => row.id === 'arm-base' && row.kind === 'joint'), 'mechanical tree includes arm-base joint')
  assert(initial.rigTreeRows.some((row) => row.id === 'arm-wrist' && row.kind === 'joint'), 'mechanical tree includes arm-wrist joint')
  assert(initial.rigTreeRows.some((row) => row.id === 'arm-decor-bolt' && row.kind === 'geometry'), 'mechanical tree includes decorative bolt geometry row')
  assert(initial.rigTreeRows.some((row) => row.id === 'arm-tool-tip' && row.kind === 'joint'), 'mechanical tree includes animated tool-tip joint row')

  // Sizes containment for mechanical chain.
  await fixtureLayoutSizes('mechanical', [[1024, 700], [1280, 800], [1440, 900]], { workspace: 'animate' })
  await setViewport(1280, 800)
  await ensureWorkspace('animate')

  // Display strip quick checks: wireframe toggle and Clean View round trip.
  await pointerClick('[data-viewport-display-wireframe]')
  let state = await displayState()
  assert(state.app.meshMode === 'solid-wireframe', 'mechanical: Wireframe toggle works')
  await pointerClick('[data-viewport-display-wireframe]')
  state = await displayState()
  assert(state.app.meshMode === 'solid', 'mechanical: Wireframe toggle returns Solid')

  // Selection and branch isolation/restore on mechanical chain.
  const frame = await selectionAndFrameFlow('mechanical', 'arm-wrist', null)
  const before = await appSnapshot()
  await pointerClick('[data-rig-row-id="arm-wrist"] [data-rig-isolate]', { scroll: true })
  await sleep(160)
  state = await appSnapshot()
  assert(state.isolation?.includes('arm-wrist') === true, 'mechanical: wrist isolation visible')
  const wristRow = state.rigTreeRows.find((row) => row.id === 'arm-wrist')
  const elbowRow = state.rigTreeRows.find((row) => row.id === 'arm-elbow')
  const fingerRow = state.rigTreeRows.find((row) => row.id === 'arm-finger-upper')
  assert(wristRow?.isolationRoot === 'true' && wristRow?.isolated === 'true', 'mechanical: wrist isolation root marked')
  assert(fingerRow?.isolated === 'true', 'mechanical: wrist branch includes finger joint')
  assert(elbowRow?.isolated === 'false' && elbowRow?.hidden === 'true', 'mechanical: ancestor outside isolation hidden')
  assert(state.animationFrame === frame && state.animationClipId === before.animationClipId && state.revision === before.revision, 'mechanical: isolation preserves frame/clip/revision')
  await pointerClick('[data-rig-restore-isolation]', { scroll: true })
  await sleep(160)
  const restored = await appSnapshot()
  assert(restored.isolation === null && restored.rigTreeRows.find((row) => row.id === 'arm-elbow')?.visible === 'true', 'mechanical: isolation restore brings ancestor back')
  assert(restored.animationFrame === frame && restored.revision === before.revision, 'mechanical: restore is session-only')
  recordCase('mechanical-branch-isolation', { rows: restored.rigTreeRows, frame, revision: restored.revision }, await screenshot('mechanical-branch-isolation'))

  // Clean View toggle from the mechanical fixture as well.
  await pointerClick('[data-viewport-display-clean-view]')
  const clean = await displayState()
  assert(clean.app.cleanView === 'true' && clean.strip.cleanText === 'Exit Clean View', 'mechanical: Clean View enters')
  await pressKey('Enter')
  const afterClean = await displayState()
  assert(afterClean.app.cleanView === 'false' && afterClean.strip.cleanText === 'Clean View', 'mechanical: Clean View exits')
  recordCase('mechanical-clean-view', { clean: clean.app, restored: afterClean.app }, await screenshot('mechanical-clean-view'))

  // Leave isolation active intentionally before next fixture? Keep clean.
  await ensureWorkspace('object')
}

async function unriggedFixtureFlow() {
  await reloadApp()
  await openFixture(path.join(FIXTURES, 'unrigged.lowpoly'), 2, 'Rig display unrigged prop')
  const loaded = await appSnapshot()
  assert(loaded.partIds.length === 2 && loaded.groupIds.length === 0, 'unrigged fixture loaded with two parts and no groups')
  await ensureWorkspace('animate')
  await sleep(220)
  const initial = await appSnapshot()
  assert(initial.rigTreeRows.length === 2 && initial.rigTreeRows.every((row) => row.kind === 'geometry'), `unrigged: tree renders two geometry roots ${JSON.stringify(initial.rigTreeRows)}`)
  assert(initial.rigTreeRows.some((row) => row.id === 'prop-block-a') && initial.rigTreeRows.some((row) => row.id === 'prop-block-b'), 'unrigged: stable part ids in tree')
  assert(initial.rigTreeRows.every((row) => row.mask === 'mesh'), 'unrigged: rows use mesh mask, no fabricated controls')
  assert(Number(initial.host.rigJointCount) === 0, `unrigged: no rig joints (${initial.host.rigJointCount})`)
  assert(initial.animationClipId === '' && initial.animationFrame === 0, 'unrigged: no clips, frame 0')
  assert(await evaluate(`document.querySelector('[data-rig-empty]') === null`), 'unrigged: rows not empty state')

  await fixtureLayoutSizes('unrigged', [[1024, 700], [1280, 800], [1440, 900]], { workspace: 'animate' })
  await setViewport(1280, 800)
  await ensureWorkspace('animate')

  // Selecting an unrigged mesh row keeps stable selection and frame.
  const selected = await selectRigRow('prop-block-a', 'unrigged')
  assert(selected.selection?.partIds?.includes('prop-block-a') === true && selected.animationFrame === 0, 'unrigged: row selection uses part id and keeps frame 0')
  assert(selected.rigTreeRows.find((row) => row.id === 'prop-block-a')?.selected === 'true', 'unrigged: selected row state')

  // Display strip controls still work with no rig bones.
  await openOptionsMenu()
  await clickOrKey('[data-viewport-display-bones]')
  const bonesState = await displayState()
  assert(bonesState.app.bones === 'true' && bonesState.host.rigJointCount === 0 && bonesState.host.rigBoneCount === 0, 'unrigged: bones preference does not fabricate rig joints or bones')
  await clickOrKey('[data-viewport-display-bones]')
  await closeOptionsMenuWithEscape()
  await pointerClick('[data-viewport-display-clean-view]')
  const clean = await displayState()
  assert(clean.app.cleanView === 'true', 'unrigged: Clean View enters')
  await pressKey('Enter')
  const restored = await displayState()
  assert(restored.app.cleanView === 'false', 'unrigged: Clean View exits')
  recordCase('unrigged-selection-display', { rows: initial.rigTreeRows, selected: { primary: selected.rigPrimaryTarget, selection: selected.selection }, clean: clean.app, restored: restored.app }, await screenshot('unrigged-selection-display'))
  await ensureWorkspace('object')
}

async function agentBridgeFlow() {
  // Web runtime Bridge availability was verified with the fixtures above;
  // verify desktop Agent tab availability and absence of Bridge after reload.
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: 'globalThis.isTauri = true' })
  await setViewport(1280, 800)
  await reloadApp()
  await waitFor(`document.querySelector('[data-sidebar-tab="agent"]') !== null`, 'desktop Agent tab')
  const desktop = await appSnapshot()
  assert(desktop.agentTab === true && desktop.agentPanel === true, 'desktop runtime exposes Agent tab and panel')
  assert(desktop.bridge === null, 'desktop runtime does not mount browser Bridge panel')
  assert(await evaluate(`document.querySelector('[data-bridge-status]') === null`), 'desktop Bridge panel absent from DOM')
  await pointerClick('[data-sidebar-tab="agent"]')
  await waitFor(`document.querySelector('[data-sidebar-panel="agent"]')?.hidden === false`, 'Agent panel active')
  await sleep(220)
  const sizes = []
  for (const [width, height] of [[1024, 700], [1280, 800], [1440, 900]]) {
    await setViewport(width, height)
    await sleep(160)
    const layout = await measureLayout('desktop agent')
    assertLayout(layout, `desktop agent ${width}x${height}`)
    const state = await appSnapshot()
    assert(state.agentPanelHidden === false, `desktop agent ${width}x${height}: Agent panel visible`)
    assert(state.bridge === null, `desktop agent ${width}x${height}: Bridge remains absent`)
    const panel = await evaluate(`(() => {
      const el = document.querySelector('[data-sidebar-panel="agent"]')
      const r = el.getBoundingClientRect()
      return { text: el.textContent?.trim().slice(0, 160) ?? '', left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, visible: el.getClientRects().length > 0 }
    })()`)
    assert(panel.visible && panel.width > 0 && panel.height > 0 && panel.left >= -1 && panel.right <= width + 1, `desktop agent ${width}x${height}: Agent panel inside viewport ${JSON.stringify(panel)}`)
    sizes.push({ width, height, panel, layout: { inspector: layout.inspector, strip: layout.strip, stage: layout.stage } })
    if (width === 1024) await screenshot('desktop-agent-1024x700')
  }
  recordCase('agent-bridge-availability', { web: { bridgeStatus: 'disconnected', agentTab: false, bridgePanelPresent: true }, desktop: { agentTab: desktop.agentTab, agentPanel: desktop.agentPanel, bridgeAbsent: true, sizes } }, await screenshot('desktop-agent-1280x800'))
}

async function main() {
  if (!existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME}. Set CHROME_PATH.`)
  vite = await createServer({ root: ROOT, server: { host: '127.0.0.1', port: PORT, strictPort: true }, logLevel: 'error' })
  await vite.listen()
  await generateFixtures()
  chrome = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--enable-unsafe-swiftshader',
    '--use-angle=swiftshader',
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${PROFILE}`,
    '--no-first-run',
    '--hide-scrollbars',
    'about:blank',
  ], { stdio: 'ignore' })
  try {
    cdp = await connect()
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await cdp.send('DOM.enable')
    await setViewport(1280, 800)
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
    await waitFor(`document.querySelector('[data-workspace-shell]') !== null && document.querySelector('#workspace-viewport canvas') !== null`, 'app load')
    await sleep(700)

    await characterFixtureFlow()
    await mechanicalFixtureFlow()
    await unriggedFixtureFlow()
    await agentBridgeFlow()

    evidence.finishedAt = new Date().toISOString()
    evidence.ok = evidence.failures.length === 0
    writeFileSync(path.join(OUT, 'workspace-rig-flow.json'), `${JSON.stringify(evidence, null, 2)}\n`)
    if (evidence.failures.length > 0) {
      console.error(JSON.stringify({ ok: false, failures: evidence.failures }, null, 2))
      process.exitCode = 1
    }
    console.log(JSON.stringify({ ok: evidence.ok, failures: evidence.failures.length, fixtures: evidence.fixtures, cases: evidence.cases.length, screenshots: evidence.screenshots.length, hostRequirements: evidence.hostRequirements }, null, 2))
  } finally {
    try { cdp?.close() } catch {}
    try { chrome?.kill('SIGTERM') } catch {}
    try { await vite?.close() } catch {}
  }
}

main().catch(async (error) => {
  evidence.finishedAt = new Date().toISOString()
  evidence.ok = false
  evidence.error = error instanceof Error ? error.stack ?? error.message : String(error)
  try {
    if (cdp !== undefined) {
      evidence.debug = await evaluate(`(() => {
        const app = document.querySelector('.app')
        const host = document.querySelector('.viewport-host')
        return {
          workspace: app?.dataset.workspace ?? null,
          editorMode: app?.dataset.editorMode ?? null,
          display: app ? {
            meshMode: app.dataset.displayMeshMode,
            wireMode: app.dataset.displayWireMode,
            grid: app.dataset.displayGrid,
            xray: app.dataset.displayXray,
            bones: app.dataset.displayBones,
            clean: app.dataset.displayCleanView,
          } : null,
          host: host ? {
            displayMode: host.dataset.modelDisplayMode,
            clean: host.dataset.modelCleanView,
            rigOverlayVisible: host.dataset.rigOverlayVisible,
            rigPickable: host.dataset.rigPickable,
            rigJointCount: host.dataset.rigJointCount,
          } : null,
          active: document.activeElement?.tagName + ':' + (document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent?.trim().slice(0, 40) ?? ''),
          docScrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
        }
      })()`)
    }
  } catch {}
  try { writeFileSync(path.join(OUT, 'workspace-rig-flow.json'), `${JSON.stringify(evidence, null, 2)}\n`) } catch {}
  console.error(error)
  process.exitCode = 1
})
