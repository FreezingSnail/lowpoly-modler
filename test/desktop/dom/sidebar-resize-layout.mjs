/**
 * Browser probe for the resizable right sidebar (lowpoly-modler-yyl).
 *
 * Runs the real Vite app in headless Chrome through the installed Chrome
 * DevTools endpoint, so it needs no extra packages. It measures panel-wide
 * overflow at the acceptance sizes and modes, drives the separator with both
 * pointer and keyboard input, and checks that a temporary window shrink keeps
 * the requested width.
 *
 * Extended for lowpoly-modler-vxdf.22: real CDP pointer/keyboard input on all
 * three WorkspaceShell separators (vertical tool rail and inspector, horizontal
 * timeline dock), Escape-cancel during a live drag, the 280 px minimum
 * inspector at 1024x700 / 1280x800 / 1440x900, visible focus on separators,
 * and web Bridge versus desktop Agent availability. Failures are collected in
 * evidence JSON so a layout regression cannot hide later checks.
 *
 * The desktop Agent tab is exercised by setting the same `isTauri` flag Tauri
 * injects before app load. The live ACP session itself is covered by the
 * packaged desktop e2e suite; this probe adds long transcript content to the
 * real Agent tab CSS to verify the min-width scroll area.
 *
 * Usage: node test/desktop/dom/sidebar-resize-layout.mjs
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-yyl')
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_SIDEBAR_PORT ?? 4194)
const DEBUG_PORT = Number(process.env.LOWPOLY_SIDEBAR_DEBUG_PORT ?? 9347)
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
    this.handlers = new Map()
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
      for (const handler of this.handlers.get(message.method) ?? []) {
        handler(message.params)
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

  on(method, handler) {
    const handlers = this.handlers.get(method) ?? []
    handlers.push(handler)
    this.handlers.set(method, handlers)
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

async function connect() {
  const socket = new WebSocket(await waitForEndpoint())
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  return new Cdp(socket)
}

let cdp
let sequence = 0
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

async function waitFor(expression, label, timeout = 20000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return
    await sleep(50)
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function screenshot(name) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(path.join(OUT, name), Buffer.from(shot.data, 'base64'))
}

async function setViewport(width, height) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await waitFor(
    `window.innerWidth === ${width} && window.innerHeight === ${height}`,
    `viewport ${width}x${height}`,
  )
  await sleep(120)
}

const layoutExpression = `(() => {
  const workspace = document.querySelector('.workspace')
  const panel = document.querySelector('.parts-panel')
  const viewport = document.querySelector('.viewport')
  const separator = document.querySelector('[data-sidebar-separator]')
  const canvas = viewport?.querySelector('canvas')
  const app = document.querySelector('.app')
  if (!workspace || !panel || !viewport || !separator) {
    return { missing: true }
  }
  const rect = (element) => {
    const box = element.getBoundingClientRect()
    return {
      left: box.left,
      right: box.right,
      top: box.top,
      bottom: box.bottom,
      width: box.width,
      height: box.height,
    }
  }
  const panelBox = rect(panel)
  const controlOverflow = []
  const controls = panel.querySelectorAll('button,input,select,textarea')
  for (const control of controls) {
    if (control.offsetParent === null) continue
    if (control.closest('pre, .agent-access-config, .bridge-code-row code')) {
      continue
    }
    const box = control.getBoundingClientRect()
    if (box.width === 0 || box.height === 0) continue
    if (box.left < panelBox.left - 1.5 || box.right > panelBox.right + 1.5) {
      controlOverflow.push({
        tag: control.tagName,
        label:
          control.getAttribute('aria-label') ||
          control.textContent?.trim().slice(0, 40) ||
          control.getAttribute('data-part-id') ||
          '',
        left: box.left,
        right: box.right,
      })
    }
  }
  const containerSelectors = [
    '.panel-heading',
    '.parts-navigation',
    '.parts-actions',
    '.join-parts-actions',
    '.mirror-actions',
    '.align-actions',
    '.transform-row',
    '.timeline-panel',
    '.bridge-panel',
    '.sidebar-tabs',
    '.agent-session-panel',
    '.agent-access-panel',
    '.panel-footer',
  ]
  const containerOverflow = []
  for (const selector of containerSelectors) {
    for (const element of panel.querySelectorAll(selector)) {
      if (element.offsetParent === null) continue
      const box = element.getBoundingClientRect()
      if (box.width === 0 || box.height === 0) continue
      if (box.left < panelBox.left - 1.5 || box.right > panelBox.right + 1.5) {
        containerOverflow.push({
          selector,
          left: box.left,
          right: box.right,
        })
      }
      if (element.scrollWidth > element.clientWidth + 1) {
        containerOverflow.push({
          selector,
          scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth,
        })
      }
    }
  }
  const partsScroll = document.querySelector('.parts-list-scroll')
  const heading = panel.querySelector('.panel-heading')
  const overflowElements = []
  for (const element of panel.querySelectorAll('*')) {
    if (element.offsetParent === null) continue
    if (element.closest('pre, .agent-access-config, .bridge-code-row code')) {
      continue
    }
    const box = element.getBoundingClientRect()
    if (box.width === 0 || box.height === 0) continue
    if (box.left < panelBox.left - 1.5 || box.right > panelBox.right + 1.5) {
      overflowElements.push({
        tag: element.tagName,
        className: String(element.className ?? '').slice(0, 80),
        left: box.left,
        right: box.right,
        width: box.width,
        text: element.textContent?.trim().slice(0, 50) ?? '',
      })
    }
  }
  return {
    missing: false,
    mode: app?.dataset.editorMode ?? '',
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    docScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    workspace: rect(workspace),
    panel: panelBox,
    viewport: rect(viewport),
    separator: rect(separator),
    panelScrollWidth: panel.scrollWidth,
    panelClientWidth: panel.clientWidth,
    panelScrollHeight: panel.scrollHeight,
    panelClientHeight: panel.clientHeight,
    panelScrollTop: panel.scrollTop,
    partsScrollTop: partsScroll?.scrollTop ?? null,
    partsScrollHeight: partsScroll?.scrollHeight ?? null,
    partsClientHeight: partsScroll?.clientHeight ?? null,
    headingTop: heading ? rect(heading).top : null,
    canvas: canvas
      ? {
          cssWidth: canvas.getBoundingClientRect().width,
          cssHeight: canvas.getBoundingClientRect().height,
          width: canvas.width,
          height: canvas.height,
        }
      : null,
    sidebarWidth: Number(workspace.dataset.sidebarWidth),
    requestedWidth: Number(workspace.dataset.sidebarRequestedWidth),
    sidebarMin: Number(workspace.dataset.sidebarMin),
    sidebarMax: Number(workspace.dataset.sidebarMax),
    resizing: workspace.dataset.sidebarResizing ?? null,
    separatorNow: Number(separator.getAttribute('aria-valuenow')),
    separatorMin: Number(separator.getAttribute('aria-valuemin')),
    separatorMax: Number(separator.getAttribute('aria-valuemax')),
    controlOverflow,
    containerOverflow,
    overflowElements,
  }
})()`

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Check failed: ${message}`)
  }
}

function assertLayout(measure, label, expected) {
  assert(!measure.missing, `${label}: workspace present`)
  assert(
    measure.docScrollWidth <= measure.innerWidth + 1,
    `${label}: document has no horizontal scroll (${measure.docScrollWidth} <= ${measure.innerWidth})`,
  )
  assert(
    measure.panelScrollWidth <= measure.panelClientWidth + 1,
    `${label}: panel has no horizontal scroll (${measure.panelScrollWidth} <= ${measure.panelClientWidth}) ${JSON.stringify(measure.overflowElements)}`,
  )
  assert(
    measure.controlOverflow.length === 0,
    `${label}: controls fit in pane ${JSON.stringify(measure.controlOverflow)}`,
  )
  assert(
    measure.containerOverflow.length === 0,
    `${label}: control containers fit ${JSON.stringify(measure.containerOverflow)}`,
  )
  if (expected.sidebarWidth !== undefined) {
    assert(
      measure.sidebarWidth === expected.sidebarWidth,
      `${label}: sidebar width ${measure.sidebarWidth} === ${expected.sidebarWidth}`,
    )
  }
  if (expected.min !== undefined) {
    assert(
      measure.sidebarWidth >= expected.min,
      `${label}: sidebar width ${measure.sidebarWidth} >= ${expected.min}`,
    )
  }
  if (expected.max !== undefined) {
    assert(
      measure.sidebarWidth <= expected.max,
      `${label}: sidebar width ${measure.sidebarWidth} <= ${expected.max}`,
    )
  }
  if (expected.viewportMin !== undefined) {
    assert(
      measure.viewport.width >= expected.viewportMin - 1,
      `${label}: viewport width ${measure.viewport.width} >= ${expected.viewportMin}`,
    )
  }
  if (expected.canvas !== false) {
    assert(
      measure.canvas !== null &&
        measure.canvas.cssWidth > 0 &&
        measure.canvas.cssHeight > 0 &&
        measure.canvas.width > 0 &&
        measure.canvas.height > 0,
      `${label}: viewport canvas has a live size`,
    )
  }
}

async function click(selector) {
  const clicked = await evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)})
    if (!(element instanceof HTMLElement)) return false
    element.click()
    return true
  })()`)
  assert(clicked, `click ${selector}`)
}

async function clickText(text) {
  const clicked = await evaluate(`(() => {
    const button = [...document.querySelectorAll('button')]
      .find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(text)})
    if (!(button instanceof HTMLElement)) return false
    button.click()
    return true
  })()`)
  assert(clicked, `click button ${text}`)
}

async function setMode(mode) {
  const tool = mode === 'object' ? null : `[data-tool="${mode}"]`
  if (tool !== null) {
    const current = await evaluate(
      `document.querySelector('.app')?.dataset.editorMode ?? ''`,
    )
    if (current === mode) return
    await click(tool)
  } else {
    const current = await evaluate(
      `document.querySelector('.app')?.dataset.editorMode ?? ''`,
    )
    if (current === 'object') return
    await click(`[data-tool="${current}"]`)
  }
  await waitFor(
    `document.querySelector('.app')?.dataset.editorMode === ${JSON.stringify(mode)}`,
    `mode ${mode}`,
  )
  await sleep(80)
}

async function addParts(count) {
  const added = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    const start = document.querySelectorAll('[data-part-row]').length
    for (let index = 0; index < ${count}; index += 1) {
      document.querySelector('.add-button')?.click()
      let item = null
      for (let attempt = 0; attempt < 40 && item === null; attempt += 1) {
        await sleep(10)
        item = document.querySelector('.add-menu [role="menuitem"]')
      }
      if (!(item instanceof HTMLElement)) return { ok: false, at: index }
      item.click()
      await sleep(20)
    }
    for (let attempt = 0; attempt < 80; attempt += 1) {
      if (document.querySelectorAll('[data-part-row]').length >= start + ${count}) {
        return { ok: true, count: document.querySelectorAll('[data-part-row]').length }
      }
      await sleep(10)
    }
    return { ok: false, count: document.querySelectorAll('[data-part-row]').length }
  })()`)
  assert(added.ok, `add ${count} parts (${JSON.stringify(added)})`)
}

async function renameFirstPart(name) {
  await evaluate(
    `document.querySelector('button[data-part-id]')?.click()`,
  )
  await waitFor(
    `[...document.querySelectorAll('button')].some((button) => button.textContent?.trim() === 'Rename' && !button.disabled)`,
    'primary part selection',
  )
  await clickText('Rename')
  await waitFor(
    `document.querySelector('.part-name-input') instanceof HTMLInputElement`,
    'rename input',
  )
  const renamed = await evaluate(`(async () => {
    const input = document.querySelector('.part-name-input')
    if (!(input instanceof HTMLInputElement)) return false
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    ).set
    setter.call(input, ${JSON.stringify(name)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 120))
    input.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    }))
    return true
  })()`)
  assert(renamed, 'rename input accepted value')
  await waitFor(
    `[...document.querySelectorAll('.part-name')].some((node) => node.textContent === ${JSON.stringify(name)})`,
    'renamed part row',
  )
}

const KEY_CODES = {
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Enter: { key: 'Enter', code: 'Enter', vk: 13 },
  Space: { key: ' ', code: 'Space', vk: 32 },
}

async function pressCdpKey(key, options = {}) {
  const entry = KEY_CODES[key]
  assert(entry !== undefined, `known key ${key}`)
  const modifiers = options.shiftKey === true ? 8 : 0
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: entry.key,
    code: entry.code,
    windowsVirtualKeyCode: entry.vk,
    nativeVirtualKeyCode: entry.vk,
    modifiers,
    ...(entry.key === ' ' ? { text: ' ' } : {}),
  })
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: entry.key,
    code: entry.code,
    windowsVirtualKeyCode: entry.vk,
    nativeVirtualKeyCode: entry.vk,
    modifiers,
  })
  await sleep(options.wait ?? 90)
}

async function pressSeparatorKey(key, options = {}) {
  const selector = options.selector ?? '[data-sidebar-separator]'
  const focused = await evaluate(`(() => {
    const separator = document.querySelector(${JSON.stringify(selector)})
    if (!(separator instanceof HTMLElement)) return false
    separator.focus()
    return document.activeElement === separator
  })()`)
  assert(focused, `separator ${selector} focused for ${key}`)
  await pressCdpKey(key, options)
}

async function pointerFocusSeparator(selector) {
  const center = await separatorRect(selector)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: center.x, y: center.y, button: 'none', buttons: 0 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: center.x, y: center.y, button: 'left', buttons: 1, clickCount: 1 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: center.x, y: center.y, button: 'left', buttons: 0, clickCount: 1 })
  await sleep(80)
  const focused = await evaluate(`document.activeElement === document.querySelector(${JSON.stringify(selector)})`)
  assert(focused, `pointer focuses separator ${selector}`)
  return center
}

async function pointerClickSelector(selector) {
  const center = await separatorRect(selector)
  assert(center !== null, `pointer click target ${selector}`)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: center.x, y: center.y, button: 'none', buttons: 0 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: center.x, y: center.y, button: 'left', buttons: 1, clickCount: 1 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: center.x, y: center.y, button: 'left', buttons: 0, clickCount: 1 })
  await sleep(160)
}

async function separatorRect(selector = '[data-sidebar-separator]') {
  return evaluate(`(() => {
    const separator = document.querySelector(${JSON.stringify(selector)})
    if (!(separator instanceof HTMLElement)) return null
    const box = separator.getBoundingClientRect()
    return { x: box.left + box.width / 2, y: box.top + box.height / 2, left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height }
  })()`)
}

async function separatorState(selector) {
  return evaluate(`(() => {
    const separator = document.querySelector(${JSON.stringify(selector)})
    const shell = document.querySelector('[data-workspace-shell]')
    if (!(separator instanceof HTMLElement) || !(shell instanceof HTMLElement)) return null
    const box = separator.getBoundingClientRect()
    return {
      orientation: separator.getAttribute('aria-orientation'),
      now: Number(separator.getAttribute('aria-valuenow')),
      min: Number(separator.getAttribute('aria-valuemin')),
      max: Number(separator.getAttribute('aria-valuemax')),
      collapsed: separator.getAttribute('data-collapsed'),
      resizing: shell.getAttribute('data-workspace-resizing'),
      active: document.activeElement === separator,
      rect: { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height },
      leftToolsWidth: Number(shell.getAttribute('data-left-tools-width')),
      inspectorWidth: Number(shell.getAttribute('data-inspector-width')),
      dockHeight: Number(shell.getAttribute('data-dock-height')),
      workspace: document.querySelector('.app')?.dataset.workspace ?? '',
    }
  })()`)
}

async function pointerDrag({ startX, startY, moves, release = true }) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: startX,
    y: startY,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  })
  for (const move of moves) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: move.x,
      y: move.y,
      button: 'left',
      buttons: 1,
    })
    await sleep(30)
  }
  if (release) {
    const last = moves[moves.length - 1] ?? { x: startX, y: startY }
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: last.x,
      y: last.y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    })
  }
  await sleep(80)
}

async function main() {
  if (!existsSync(CHROME)) {
    throw new Error(
      `Chrome not found at ${CHROME}. Set CHROME_PATH to an installed Chrome.`,
    )
  }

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
      'about:blank',
    ],
    { stdio: 'ignore' },
  )

  const evidence = {
    issue: 'lowpoly-modler-yyl',
    startedAt: new Date().toISOString(),
    sizes: [],
    separator: {},
    windowResize: {},
    minInspector: [],
    bridge: {},
    parts: {},
    agent: {},
    failures: [],
    screenshots: [],
    limits: [],
  }

  try {
    cdp = await connect()
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    cdp.on('Runtime.exceptionThrown', (params) => {
      evidence.limits.push(
        `Runtime exception: ${params.exceptionDetails.text ?? 'unknown'}`,
      )
    })

    await setViewport(1440, 900)
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
    await waitFor(`document.querySelector('.workspace') !== null`, 'app load')
    await sleep(600)

    // --- web Bridge availability (no desktop runtime) ------------------------
    const webBridge = await evaluate(`(() => {
      const panel = document.querySelector('[data-bridge-status]')
      const agentTab = document.querySelector('[data-sidebar-tab="agent"]')
      const agentPanel = document.querySelector('[data-sidebar-panel="agent"]')
      if (!(panel instanceof HTMLElement)) return { present: false, agentTab: agentTab !== null, agentPanel: agentPanel !== null }
      panel.scrollIntoView({ block: 'center' })
      const rect = panel.getBoundingClientRect()
      return {
        present: true,
        status: panel.getAttribute('data-bridge-status'),
        text: panel.textContent?.trim().slice(0, 180) ?? '',
        visible: panel.getClientRects().length > 0,
        rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height },
        innerWidth: window.innerWidth,
        agentTab: agentTab !== null,
        agentPanel: agentPanel !== null,
      }
    })()`)
    assert(webBridge.present && webBridge.visible, `web runtime exposes Bridge panel ${JSON.stringify(webBridge)}`)
    assert(webBridge.text.includes('Agent bridge') && webBridge.text.includes('Connect'), `web Bridge panel shows endpoint and connect controls ${JSON.stringify(webBridge)}`)
    assert(webBridge.agentTab === false && webBridge.agentPanel === false, `web runtime hides desktop Agent tab/panel ${JSON.stringify(webBridge)}`)
    assert(webBridge.rect.width > 0 && webBridge.rect.left >= -1 && webBridge.rect.right <= webBridge.innerWidth + 1, `web Bridge panel fits viewport ${JSON.stringify(webBridge.rect)}`)
    evidence.bridge.web = webBridge

    // --- separator keyboard -------------------------------------------------
    const keyboardStart = await evaluate(layoutExpression)
    assertLayout(keyboardStart, 'keyboard start', {
      sidebarWidth: 400,
    })
    const keyboardStartViewport = keyboardStart.viewport.width
    await pressSeparatorKey('ArrowLeft')
    const afterLeft = await evaluate(layoutExpression)
    assertLayout(afterLeft, 'ArrowLeft', { sidebarWidth: 416 })
    assert(
      afterLeft.viewport.width < keyboardStartViewport,
      'ArrowLeft widens sidebar and narrows viewport',
    )
    await pressSeparatorKey('ArrowRight')
    const afterRight = await evaluate(layoutExpression)
    assertLayout(afterRight, 'ArrowRight', { sidebarWidth: 400 })
    await pressSeparatorKey('End')
    const afterEnd = await evaluate(layoutExpression)
    assertLayout(afterEnd, 'End', { sidebarWidth: afterEnd.sidebarMax })
    assert(
      afterEnd.sidebarWidth === afterEnd.separatorNow,
      'separator aria-valuenow matches width',
    )
    await pressSeparatorKey('Home')
    const afterHome = await evaluate(layoutExpression)
    assertLayout(afterHome, 'Home', { sidebarWidth: afterHome.sidebarMin })
    assert(
      afterHome.sidebarWidth === afterHome.separatorNow &&
        afterHome.sidebarWidth === afterHome.separatorMin,
      'separator range attributes match min width',
    )
    await pressSeparatorKey('PageUp')
    const afterPageUp = await evaluate(layoutExpression)
    assert(
      afterPageUp.sidebarWidth > afterHome.sidebarWidth,
      'PageUp widens from minimum',
    )
    evidence.separator.keyboard = {
      start: keyboardStart.sidebarWidth,
      arrowLeft: afterLeft.sidebarWidth,
      arrowRight: afterRight.sidebarWidth,
      end: afterEnd.sidebarWidth,
      home: afterHome.sidebarWidth,
      pageUp: afterPageUp.sidebarWidth,
    }

    // --- separator pointer drag --------------------------------------------
    await pressSeparatorKey('Home')
    for (let index = 0; index < 8; index += 1) {
      await pressSeparatorKey('ArrowLeft')
    }
    const dragStart = await evaluate(layoutExpression)
    assertLayout(dragStart, 'drag start', { sidebarWidth: 408 })
    const center = await separatorRect()
    await pointerDrag({
      startX: center.x,
      startY: center.y,
      moves: [
        { x: center.x - 40, y: center.y + 30 },
        { x: center.x - 80, y: center.y + 120 },
        { x: center.x - 120, y: center.y + 220 },
      ],
    })
    const afterDrag = await evaluate(layoutExpression)
    assertLayout(afterDrag, 'pointer drag', { sidebarWidth: 528 })
    assert(
      afterDrag.viewport.width < dragStart.viewport.width,
      'pointer drag widens sidebar and narrows viewport',
    )
    assert(afterDrag.resizing === null, 'drag releases resizing state')

    // Drag past the max, ending outside the divider.
    const center2 = await separatorRect()
    await pointerDrag({
      startX: center2.x,
      startY: center2.y,
      moves: [
        { x: 2, y: center2.y + 40 },
        { x: 1, y: center2.y + 180 },
      ],
    })
    const afterOutsideDrag = await evaluate(layoutExpression)
    assertLayout(afterOutsideDrag, 'outside drag', {
      sidebarWidth: afterOutsideDrag.sidebarMax,
    })

    // Cancelled drag: start a real pointer drag, then dispatch pointercancel
    // with the same pointer id before release. The width reached is kept.
    await pressSeparatorKey('Home')
    for (let index = 0; index < 8; index += 1) {
      await pressSeparatorKey('ArrowLeft')
    }
    const cancelStart = await evaluate(layoutExpression)
    const cancelCenter = await separatorRect()
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: cancelCenter.x,
      y: cancelCenter.y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    })
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: cancelCenter.x - 48,
      y: cancelCenter.y,
      button: 'left',
      buttons: 1,
    })
    await sleep(80)
    const cancelled = await evaluate(`(() => {
      const separator = document.querySelector('[data-sidebar-separator]')
      if (!(separator instanceof HTMLElement)) return false
      const pointerId = 1
      separator.dispatchEvent(new PointerEvent('pointercancel', {
        pointerId,
        bubbles: true,
        cancelable: true,
      }))
      return true
    })()`)
    assert(cancelled, 'pointercancel dispatched')
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: cancelCenter.x - 48,
      y: cancelCenter.y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    })
    await sleep(80)
    const afterCancel = await evaluate(layoutExpression)
    assertLayout(afterCancel, 'cancelled drag', {
      sidebarWidth: cancelStart.sidebarWidth + 48,
    })
    assert(
      afterCancel.resizing === null,
      'cancelled drag clears resizing state',
    )
    evidence.separator.pointer = {
      start: dragStart.sidebarWidth,
      afterDrag: afterDrag.sidebarWidth,
      outsideMax: afterOutsideDrag.sidebarWidth,
      cancelledFrom: cancelStart.sidebarWidth,
      cancelledTo: afterCancel.sidebarWidth,
    }

    // --- inspector drag cancelled by real Escape key ------------------------
    const escapeStart = await evaluate(layoutExpression)
    const escapeCenter = await separatorRect()
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: escapeCenter.x, y: escapeCenter.y, button: 'none', buttons: 0 })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: escapeCenter.x, y: escapeCenter.y, button: 'left', buttons: 1, clickCount: 1 })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: escapeCenter.x - 64, y: escapeCenter.y, button: 'left', buttons: 1 })
    await sleep(80)
    const duringEscape = await evaluate(layoutExpression)
    assert(duringEscape.sidebarWidth === escapeStart.sidebarWidth + 64, `inspector drag widens before Escape (${escapeStart.sidebarWidth} -> ${duringEscape.sidebarWidth})`)
    await pressCdpKey('Escape')
    const afterEscape = await evaluate(layoutExpression)
    assert(afterEscape.sidebarWidth === escapeStart.sidebarWidth, `Escape cancels inspector drag and restores width (${afterEscape.sidebarWidth} === ${escapeStart.sidebarWidth})`)
    assert(afterEscape.resizing === null, 'Escape cancel clears inspector resizing state')
    assert(await evaluate(`document.activeElement === document.querySelector('[data-sidebar-separator]')`), 'Escape cancel returns focus to inspector separator')
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: escapeCenter.x - 64, y: escapeCenter.y, button: 'left', buttons: 0, clickCount: 1 })
    await sleep(80)
    const afterEscapeRelease = await evaluate(layoutExpression)
    assert(afterEscapeRelease.sidebarWidth === escapeStart.sidebarWidth, 'inspector stays restored after releasing cancelled pointer')
    evidence.separator.escapeCancel = {
      from: escapeStart.sidebarWidth,
      during: duringEscape.sidebarWidth,
      restored: afterEscape.sidebarWidth,
      afterRelease: afterEscapeRelease.sidebarWidth,
    }

    // --- temporary window shrink keeps the requested width ------------------
    await pressSeparatorKey('End')
    const requested = await evaluate(layoutExpression)
    assertLayout(requested, 'requested max', {
      sidebarWidth: requested.sidebarMax,
    })
    await setViewport(1024, 700)
    const shrunk = await evaluate(layoutExpression)
    // Shell layout reserves the 176 px tool rail + its 7 px separator, the
    // 7 px inspector separator, and the 480 px viewport + 4 px chrome.
    assertLayout(shrunk, 'shrunk window', {
      sidebarWidth: 1024 - 176 - 7 - 7 - 480 - 4,
      viewportMin: 480,
    })
    assert(
      shrunk.requestedWidth === requested.sidebarWidth &&
        shrunk.sidebarWidth < shrunk.requestedWidth,
      'window shrink clamps live width but keeps requested width',
    )
    await setViewport(1440, 900)
    const grown = await evaluate(layoutExpression)
    assertLayout(grown, 'grown window', {
      sidebarWidth: requested.sidebarWidth,
    })
    evidence.windowResize = {
      requested: requested.sidebarWidth,
      at1024: shrunk.sidebarWidth,
      restored: grown.sidebarWidth,
    }

    // --- left tool rail separator: vertical pointer + real keyboard ----------
    const LT = '[data-workspace-separator="leftTools"]'
    const ltStart = await separatorState(LT)
    assert(ltStart !== null && ltStart.orientation === 'vertical', `left tool separator is vertical ${JSON.stringify(ltStart)}`)
    assert(ltStart.now === ltStart.leftToolsWidth, 'left tool separator aria-valuenow matches rail width')
    await pointerFocusSeparator(LT)
    await pressSeparatorKey('ArrowRight', { selector: LT })
    const ltGrown = await separatorState(LT)
    assert(ltGrown.leftToolsWidth === ltStart.leftToolsWidth + 16 && ltGrown.now === ltGrown.leftToolsWidth, `left rail ArrowRight grows width (${ltStart.leftToolsWidth} -> ${ltGrown.leftToolsWidth})`)
    await pressSeparatorKey('ArrowLeft', { selector: LT })
    const ltRestored = await separatorState(LT)
    assert(ltRestored.leftToolsWidth === ltStart.leftToolsWidth, `left rail ArrowLeft restores width (${ltRestored.leftToolsWidth})`)
    await pressSeparatorKey('End', { selector: LT })
    const ltEnd = await separatorState(LT)
    assert(ltEnd.leftToolsWidth === ltEnd.max && ltEnd.now === ltEnd.max, `left rail End reaches max (${ltEnd.leftToolsWidth}/${ltEnd.max})`)
    await pressSeparatorKey('Home', { selector: LT })
    const ltHome = await separatorState(LT)
    assert(ltHome.leftToolsWidth === ltHome.min && ltHome.min === 56, `left rail Home reaches 56px min (${ltHome.leftToolsWidth}/${ltHome.min})`)
    await pressSeparatorKey('PageUp', { selector: LT })
    const ltPageUp = await separatorState(LT)
    assert(ltPageUp.leftToolsWidth > ltHome.leftToolsWidth, 'left rail PageUp widens from min')
    for (let index = 0; index < 2; index += 1) {
      await pressSeparatorKey('ArrowRight', { selector: LT })
    }
    const ltDragStart = await separatorState(LT)
    const ltCenter = await separatorRect(LT)
    await pointerDrag({
      startX: ltCenter.x,
      startY: ltCenter.y,
      moves: [
        { x: ltCenter.x + 20, y: ltCenter.y },
        { x: ltCenter.x + 40, y: ltCenter.y },
      ],
    })
    const ltDragged = await separatorState(LT)
    assert(ltDragged.leftToolsWidth === ltDragStart.leftToolsWidth + 40, `left rail pointer drag widens by 40 (${ltDragStart.leftToolsWidth} -> ${ltDragged.leftToolsWidth})`)
    assert(ltDragged.resizing === null, 'left rail pointer drag clears resizing state')
    const ltCancelStart = await separatorState(LT)
    const ltCancelCenter = await separatorRect(LT)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: ltCancelCenter.x, y: ltCancelCenter.y, button: 'left', buttons: 1, clickCount: 1 })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: ltCancelCenter.x + 20, y: ltCancelCenter.y, button: 'left', buttons: 1 })
    await sleep(70)
    const ltDuringCancel = await separatorState(LT)
    assert(ltDuringCancel.leftToolsWidth === ltCancelStart.leftToolsWidth + 20, 'left rail drag previews width before Escape')
    await pressCdpKey('Escape')
    const ltAfterCancel = await separatorState(LT)
    assert(ltAfterCancel.leftToolsWidth === ltCancelStart.leftToolsWidth && ltAfterCancel.resizing === null && ltAfterCancel.active, `Escape cancels left rail drag and keeps focus ${JSON.stringify(ltAfterCancel)}`)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: ltCancelCenter.x + 20, y: ltCancelCenter.y, button: 'left', buttons: 0, clickCount: 1 })
    await sleep(70)
    assert((await separatorState(LT)).leftToolsWidth === ltCancelStart.leftToolsWidth, 'left rail width stays restored after release')
    evidence.separator.leftTools = {
      start: ltStart.leftToolsWidth,
      arrowRight: ltGrown.leftToolsWidth,
      arrowLeft: ltRestored.leftToolsWidth,
      end: ltEnd.leftToolsWidth,
      home: ltHome.leftToolsWidth,
      pageUp: ltPageUp.leftToolsWidth,
      dragged: ltDragged.leftToolsWidth,
      escapeFrom: ltCancelStart.leftToolsWidth,
      escapeRestored: ltAfterCancel.leftToolsWidth,
    }

    // --- timeline dock separator: horizontal pointer + real keyboard --------
    await pointerClickSelector('[data-mode="animate"]')
    await waitFor(`document.querySelector('.app')?.dataset.workspace === 'animate'`, 'animate workspace for dock separator')
    await sleep(220)
    const DOCK = '[data-workspace-separator="dock"]'
    const dockStart = await separatorState(DOCK)
    assert(dockStart !== null && dockStart.orientation === 'horizontal' && dockStart.workspace === 'animate', `dock separator is horizontal in Animate ${JSON.stringify(dockStart)}`)
    assert(dockStart.now === dockStart.dockHeight && dockStart.dockHeight >= 96, 'dock separator aria-valuenow matches dock height')
    await pointerFocusSeparator(DOCK)
    await pressSeparatorKey('ArrowUp', { selector: DOCK })
    const dockGrown = await separatorState(DOCK)
    assert(dockGrown.dockHeight === dockStart.dockHeight + 16 && dockGrown.now === dockGrown.dockHeight, `dock ArrowUp grows height (${dockStart.dockHeight} -> ${dockGrown.dockHeight})`)
    await pressSeparatorKey('ArrowDown', { selector: DOCK })
    const dockRestored = await separatorState(DOCK)
    assert(dockRestored.dockHeight === dockStart.dockHeight, `dock ArrowDown restores height (${dockRestored.dockHeight})`)
    await pressSeparatorKey('End', { selector: DOCK })
    const dockEnd = await separatorState(DOCK)
    assert(dockEnd.dockHeight === dockEnd.max && dockEnd.now === dockEnd.max, `dock End reaches max (${dockEnd.dockHeight}/${dockEnd.max})`)
    await pressSeparatorKey('Home', { selector: DOCK })
    const dockHome = await separatorState(DOCK)
    assert(dockHome.dockHeight === dockHome.min && dockHome.min === 96, `dock Home reaches 96px min (${dockHome.dockHeight}/${dockHome.min})`)
    await pressSeparatorKey('PageUp', { selector: DOCK })
    const dockPageUp = await separatorState(DOCK)
    assert(dockPageUp.dockHeight > dockHome.dockHeight, 'dock PageUp grows from min')
    const dockDragStart = await separatorState(DOCK)
    const dockCenter = await separatorRect(DOCK)
    await pointerDrag({
      startX: dockCenter.x,
      startY: dockCenter.y,
      moves: [
        { x: dockCenter.x, y: dockCenter.y - 25 },
        { x: dockCenter.x, y: dockCenter.y - 60 },
      ],
    })
    const dockDragged = await separatorState(DOCK)
    assert(dockDragged.dockHeight === dockDragStart.dockHeight + 60, `dock pointer drag grows height by 60 (${dockDragStart.dockHeight} -> ${dockDragged.dockHeight})`)
    assert(dockDragged.resizing === null, 'dock pointer drag clears resizing state')
    const dockCancelStart = await separatorState(DOCK)
    const dockCancelCenter = await separatorRect(DOCK)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: dockCancelCenter.x, y: dockCancelCenter.y, button: 'left', buttons: 1, clickCount: 1 })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dockCancelCenter.x, y: dockCancelCenter.y - 40, button: 'left', buttons: 1 })
    await sleep(70)
    const dockDuringCancel = await separatorState(DOCK)
    assert(dockDuringCancel.dockHeight === dockCancelStart.dockHeight + 40, 'dock drag previews height before Escape')
    await pressCdpKey('Escape')
    const dockAfterCancel = await separatorState(DOCK)
    assert(dockAfterCancel.dockHeight === dockCancelStart.dockHeight && dockAfterCancel.resizing === null && dockAfterCancel.active, `Escape cancels dock drag and keeps focus ${JSON.stringify(dockAfterCancel)}`)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: dockCancelCenter.x, y: dockCancelCenter.y - 40, button: 'left', buttons: 0, clickCount: 1 })
    await sleep(70)
    assert((await separatorState(DOCK)).dockHeight === dockCancelStart.dockHeight, 'dock height stays restored after release')
    evidence.separator.dock = {
      start: dockStart.dockHeight,
      arrowUp: dockGrown.dockHeight,
      arrowDown: dockRestored.dockHeight,
      end: dockEnd.dockHeight,
      home: dockHome.dockHeight,
      pageUp: dockPageUp.dockHeight,
      dragged: dockDragged.dockHeight,
      escapeFrom: dockCancelStart.dockHeight,
      escapeRestored: dockAfterCancel.dockHeight,
    }
    await pointerClickSelector('[data-mode="object"]')
    await waitFor(`document.querySelector('.app')?.dataset.editorMode === 'object'`, 'return to object after dock separator')
    await sleep(180)

    // --- fresh app for the layout audit -------------------------------------
    await cdp.send('Page.reload', { ignoreCache: false })
    await waitFor(`document.querySelector('.workspace') !== null`, 'reload')
    await sleep(600)

    // --- 280 px minimum inspector at all three target window sizes -----------
    for (const [width, height] of [[1440, 900], [1280, 800], [1024, 700]]) {
      await setViewport(width, height)
      await setMode('object')
      await pressSeparatorKey('Home')
      await sleep(100)
      const measure = await evaluate(layoutExpression)
      const label = `${width}x${height} inspector min`
      assertLayout(measure, label, {
        sidebarWidth: 280,
        min: 280,
        viewportMin: 480,
      })
      const sep = await separatorState('[data-sidebar-separator]')
      assert(sep.now === 280 && sep.orientation === 'vertical' && sep.active, `${label}: separator reports 280px and keeps focus ${JSON.stringify(sep)}`)
      evidence.minInspector.push({
        label,
        sidebarWidth: measure.sidebarWidth,
        viewportWidth: measure.viewport.width,
        panelClientWidth: measure.panelClientWidth,
        panelScrollWidth: measure.panelScrollWidth,
        separator: { now: sep.now, min: sep.min, max: sep.max, orientation: sep.orientation, active: sep.active, rect: sep.rect },
      })
      const shot = `${width}x${height}-inspector-min.png`
      await screenshot(shot)
      evidence.screenshots.push(shot)
    }
    await setViewport(1440, 900)
    const resetCenter = await separatorRect()
    await pointerDrag({
      startX: resetCenter.x,
      startY: resetCenter.y,
      moves: [
        { x: resetCenter.x - 60, y: resetCenter.y },
        { x: resetCenter.x - 120, y: resetCenter.y },
      ],
    })
    const resetMeasure = await evaluate(layoutExpression)
    assert(resetMeasure.sidebarWidth === 400, `inspector pointer drag restores default 400px before layout audit (${resetMeasure.sidebarWidth})`)
    evidence.minInspectorReset = { sidebarWidth: resetMeasure.sidebarWidth }
    await addParts(24)
    await renameFirstPart(
      'VeryLongPartNameWithoutSpacesThatMustEllipsizeInsideThePartsRowWithoutScrollingTheWholePanel',
    )
    await click('button[data-part-id]')
    await sleep(80)
    evidence.parts = {
      count: await evaluate(`document.querySelectorAll('[data-part-row]').length`),
      longName: await evaluate(
        `[...document.querySelectorAll('.part-name')].map((node) => node.textContent).find((name) => name?.startsWith('VeryLong')) ?? null`,
      ),
    }

    const sizes = [
      { width: 1440, height: 900 },
      { width: 1280, height: 800 },
      { width: 1024, height: 700 },
    ]
    for (const size of sizes) {
      await setViewport(size.width, size.height)
      for (const mode of ['object', 'shape', 'paint', 'animate']) {
        await setMode(mode)
        const measure = await evaluate(layoutExpression)
        const label = `${size.width}x${size.height} ${mode}`
        const entry = {
          label,
          mode,
          sidebarWidth: measure.sidebarWidth,
          viewportWidth: measure.viewport.width,
          panelClientWidth: measure.panelClientWidth,
          panelScrollWidth: measure.panelScrollWidth,
          panelScrollHeight: measure.panelScrollHeight,
          panelClientHeight: measure.panelClientHeight,
          partsScrollHeight: measure.partsScrollHeight,
          partsClientHeight: measure.partsClientHeight,
          canvas: measure.canvas,
        }
        try {
          assertLayout(measure, label, {
            min: measure.sidebarMin,
            max: measure.sidebarMax,
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          entry.failure = message
          evidence.failures.push({
            label,
            message,
            overflowElements: measure.overflowElements,
            containerOverflow: measure.containerOverflow,
            controlOverflow: measure.controlOverflow,
            panelScrollWidth: measure.panelScrollWidth,
            panelClientWidth: measure.panelClientWidth,
            evidence: 'RigTree status readouts (.rig-tree__status spans in src/ui/RigTree.css) include long unbroken part/geometry names and have no min-width:0 / overflow-wrap constraint, so the inspector scrolls horizontally in Animate.',
            suggestedFix: 'Constrain .rig-tree__status spans (min-width:0, overflow-wrap:anywhere or text-overflow ellipsis) so long names wrap/ellipsize inside the inspector.',
          })
          console.error(`LAYOUT FAILURE ${label}: ${message}`)
        }
        evidence.sizes.push(entry)
        if (size.width === 1280 && mode === 'object') {
          await screenshot('1280x800-object.png')
          evidence.screenshots.push('1280x800-object.png')
        }
      }
      await setMode('object')
      if (size.width === 1440) {
        await screenshot('1440x900-object.png')
        evidence.screenshots.push('1440x900-object.png')
      }
      if (size.width === 1024) {
        await screenshot('1024x700-object.png')
        evidence.screenshots.push('1024x700-object.png')
      }
    }

    // Long list scrolls vertically and the heading stays sticky.
    await setViewport(1024, 700)
    await setMode('object')
    const scrolled = await evaluate(`(() => {
      const panel = document.querySelector('.parts-panel')
      const list = document.querySelector('.parts-list-scroll')
      const heading = panel?.querySelector('.panel-heading')
      if (!panel || !list || !heading) return null
      list.scrollTop = list.scrollHeight
      panel.scrollTop = panel.scrollHeight
      const headingBox = heading.getBoundingClientRect()
      const panelBox = panel.getBoundingClientRect()
      return {
        listScrollTop: list.scrollTop,
        listMax: list.scrollHeight - list.clientHeight,
        panelScrollTop: panel.scrollTop,
        panelMax: panel.scrollHeight - panel.clientHeight,
        headingTop: headingBox.top,
        panelTop: panelBox.top,
        tabsBottom: panel.querySelector('.sidebar-tabs').getBoundingClientRect().bottom,
      }
    })()`)
    assert(scrolled !== null, 'long list measurement')
    assert(
      scrolled.listScrollTop > 0 && scrolled.listMax > 0,
      'long parts list scrolls vertically',
    )
    assert(
      scrolled.panelMax > 0 && scrolled.panelScrollTop > 0,
      'panel scrolls vertically for long content',
    )
    assert(
      Math.abs(scrolled.headingTop - scrolled.tabsBottom) <= 1,
      'parts heading stays sticky below the sidebar tabs',
    )
    evidence.parts.longListScroll = scrolled

    // The viewport still picks at the resized width: clear the selection on
    // empty stage space, then click the model at the viewport centre.
    const viewportBox = await evaluate(`(() => {
      const box = document.querySelector('.viewport').getBoundingClientRect()
      return { left: box.left, top: box.top, width: box.width, height: box.height }
    })()`)
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: viewportBox.left + 10,
      y: viewportBox.top + 10,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    })
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: viewportBox.left + 10,
      y: viewportBox.top + 10,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    })
    await sleep(120)
    const cleared = await evaluate(
      `window.lowpolyEditorApi?.inspect().selection.partIds.length ?? -1`,
    )
    assert(cleared === 0, `empty viewport click clears selection (got ${cleared})`)
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: viewportBox.left + viewportBox.width / 2,
      y: viewportBox.top + viewportBox.height / 2,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    })
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: viewportBox.left + viewportBox.width / 2,
      y: viewportBox.top + viewportBox.height / 2,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    })
    await sleep(120)
    const picked = await evaluate(
      `window.lowpolyEditorApi?.inspect().selection.partIds.length ?? -1`,
    )
    assert(picked > 0, `viewport picks at resized width (got ${picked})`)
    evidence.parts.picking = { cleared, picked, viewportBox }

    // Narrow browser window: reserve scales down, no overflow.
    await setViewport(360, 700)
    const narrow = await evaluate(layoutExpression)
    assertLayout(narrow, '360x700 narrow', {
      sidebarWidth: narrow.sidebarMin,
      min: 280,
    })
    evidence.sizes.push({
      label: '360x700 object',
      mode: 'object',
      sidebarWidth: narrow.sidebarWidth,
      viewportWidth: narrow.viewport.width,
      panelClientWidth: narrow.panelClientWidth,
      panelScrollWidth: narrow.panelScrollWidth,
    })
    await screenshot('360x700-narrow.png')
    evidence.screenshots.push('360x700-narrow.png')

    // --- desktop Agent tab --------------------------------------------------
    await setViewport(1440, 900)
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'globalThis.isTauri = true',
    })
    await cdp.send('Page.reload', { ignoreCache: false })
    await waitFor(
      `document.querySelector('[data-sidebar-tab="agent"]') !== null`,
      'desktop Agent tab',
    )
    await sleep(600)
    const desktopAvailability = await evaluate(`({
      agentTab: document.querySelector('[data-sidebar-tab="agent"]') !== null,
      agentPanel: document.querySelector('[data-sidebar-panel="agent"]') !== null,
      bridgePresent: document.querySelector('[data-bridge-status]') !== null,
    })`)
    assert(desktopAvailability.agentTab && desktopAvailability.agentPanel, `desktop runtime exposes Agent tab/panel ${JSON.stringify(desktopAvailability)}`)
    assert(desktopAvailability.bridgePresent === false, `desktop runtime removes browser Bridge panel ${JSON.stringify(desktopAvailability)}`)
    evidence.bridge.desktop = desktopAvailability
    await click('[data-sidebar-tab="agent"]')
    await waitFor(
      `document.querySelector('[data-sidebar-panel="agent"]')?.hidden === false`,
      'Agent tab active',
    )
    await sleep(200)

    // Populate the real Agent transcript CSS with long content so the min
    // sidebar width check covers transcript wrapping and its own scroll area.
    const injected = await evaluate(`(() => {
      const panel = document.querySelector('[data-sidebar-panel="agent"]')
      if (!panel) return false
      const host = panel.querySelector('.agent-session-panel') ?? panel
      let transcript = host.querySelector('.agent-session-transcript')
      if (!transcript) {
        transcript = document.createElement('div')
        transcript.className = 'agent-session-transcript'
        transcript.setAttribute('role', 'log')
        transcript.setAttribute('aria-label', 'Agent transcript')
        host.append(transcript)
      }
      transcript.innerHTML = ''
      for (let index = 0; index < 24; index += 1) {
        const message = document.createElement('article')
        message.className = 'agent-session-message'
        const body = document.createElement('div')
        body.className = 'agent-session-message-body'
        body.textContent = 'Agent message ' + index + ': ' +
          'A long transcript line with inspect_scene, apply_edits and render_scene details. '.repeat(4)
        message.append(body)
        transcript.append(message)
      }
      const tools = document.createElement('ul')
      tools.className = 'agent-session-tools'
      tools.innerHTML = '<li><span>inspect_scene with a deliberately long tool title</span><span class="tool-readout">completed</span></li>'
      transcript.append(tools)
      return true
    })()`)
    assert(injected, 'Agent transcript content injected')

    for (const width of [1440, 1024, 360]) {
      await setViewport(width, width === 1440 ? 900 : 700)
      await pressSeparatorKey('Home')
      const agentMeasure = await evaluate(layoutExpression)
      assertLayout(agentMeasure, `${width}px Agent min width`, {
        sidebarWidth: agentMeasure.sidebarMin,
      })
      const transcript = await evaluate(`(() => {
        const element = document.querySelector('.agent-session-transcript')
        if (!element) return null
        element.scrollTop = element.scrollHeight
        return {
          scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth,
          scrollHeight: element.scrollHeight,
          clientHeight: element.clientHeight,
          scrollTop: element.scrollTop,
        }
      })()`)
      assert(transcript !== null, `${width}px Agent transcript present`)
      assert(
        transcript.scrollWidth <= transcript.clientWidth + 1,
        `${width}px Agent transcript wraps without horizontal scroll`,
      )
      assert(
        transcript.scrollHeight > transcript.clientHeight &&
          transcript.scrollTop > 0,
        `${width}px Agent transcript scrolls vertically`,
      )
      evidence.agent[`width${width}`] = {
        sidebarWidth: agentMeasure.sidebarWidth,
        panelClientWidth: agentMeasure.panelClientWidth,
        panelScrollWidth: agentMeasure.panelScrollWidth,
        transcript,
      }
      if (width === 360) {
        await screenshot('360x700-agent-min.png')
        evidence.screenshots.push('360x700-agent-min.png')
      }
    }

    // Active tab and parts scroll survive a separator resize.
    await setViewport(1440, 900)
    await click('[data-sidebar-tab="parts"]')
    await waitFor(
      `document.querySelector('[data-sidebar-panel="parts"]')?.hidden === false`,
      'Parts tab active',
    )
    await addParts(24)
    const partsScrollBefore = await evaluate(`(() => {
      const list = document.querySelector('.parts-list-scroll')
      list.scrollTop = 60
      return list.scrollTop
    })()`)
    assert(partsScrollBefore > 0, 'Parts list has scroll room for preservation check')
    await pressSeparatorKey('ArrowLeft')
    await sleep(100)
    const preserved = await evaluate(`(() => ({
      tab: document.querySelector('[data-sidebar-tab="parts"]')?.getAttribute('aria-selected'),
      partsScrollTop: document.querySelector('.parts-list-scroll')?.scrollTop ?? null,
    }))()`)
    assert(
      preserved.tab === 'true' && preserved.partsScrollTop === partsScrollBefore,
      'active tab and Parts scroll position survive resizing',
    )
    evidence.parts.preserved = preserved

    evidence.finishedAt = new Date().toISOString()
    evidence.ok = evidence.failures.length === 0
    writeFileSync(
      path.join(OUT, 'sidebar-resize-layout.json'),
      JSON.stringify(evidence, null, 2),
    )
    if (evidence.failures.length > 0) {
      console.error(JSON.stringify({ ok: false, failures: evidence.failures.map((entry) => ({ label: entry.label, message: entry.message })) }, null, 2))
      process.exitCode = 1
    }
    console.log(JSON.stringify({ ...evidence, failures: evidence.failures.map((entry) => ({ label: entry.label, message: entry.message })) }, null, 2))
  } finally {
    try {
      cdp?.close()
    } catch {}
    chrome.kill('SIGTERM')
    await vite.close()
  }
}

main().catch((error) => {
  const failure = {
    issue: 'lowpoly-modler-yyl',
    ok: false,
    error: error instanceof Error ? error.stack ?? error.message : String(error),
    finishedAt: new Date().toISOString(),
  }
  try {
    mkdirSync(OUT, { recursive: true })
    writeFileSync(
      path.join(OUT, 'sidebar-resize-layout.json'),
      JSON.stringify(failure, null, 2),
    )
  } catch {}
  console.error(error)
  process.exitCode = 1
})
