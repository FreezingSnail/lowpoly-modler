/**
 * End-to-end sprite-sheet export check for lowpoly-modler-cv6.5.
 *
 * Runs the real Vite app in headless Chrome with SwiftShader, opens the
 * painted asymmetric animated fixture through the normal project input,
 * orbits away from the default view, scrubs an animation clip, then opens the
 * dialog from the toolbar and exports through the real WebGL renderer, PNG
 * compositor and browser download path.
 *
 * The check decodes the downloaded PNG and compares it with the live preview
 * canvas. It uses tolerant geometry and colour markers rather than a full
 * pixel golden, and records the actual environment in the evidence report.
 */
import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { decode as decodePng } from 'fast-png'

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
)
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-cv6.5')
const FIXTURE = path.join(
  ROOT,
  'test',
  'desktop',
  'fixtures',
  'example-project.lowpoly',
)
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PROFILE = path.join(OUT, 'chrome-profile')
const DOWNLOADS = path.join(OUT, 'downloads')

mkdirSync(OUT, { recursive: true })
rmSync(PROFILE, { recursive: true, force: true })
rmSync(DOWNLOADS, { recursive: true, force: true })
mkdirSync(PROFILE, { recursive: true })
mkdirSync(DOWNLOADS, { recursive: true })
rmSync(path.join(OUT, 'browser-export-failure.json'), { force: true })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const vite = await createServer({
  root: ROOT,
  server: { host: '127.0.0.1', port: 0, strictPort: false },
  logLevel: 'error',
})
await vite.listen()
const address = vite.httpServer?.address()
if (address === null || address === undefined || typeof address === 'string') {
  throw new Error('Vite did not expose a TCP address')
}
const URL = `http://127.0.0.1:${address.port}/`

const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--no-sandbox',
    '--enable-unsafe-swiftshader',
    '--use-angle=swiftshader',
    '--remote-debugging-port=0',
    `--user-data-dir=${PROFILE}`,
    '--no-first-run',
    '--hide-scrollbars',
    '--disable-features=DownloadBubble',
    'about:blank',
  ],
  { stdio: ['ignore', 'ignore', 'pipe'] },
)
const chromeStderr = []
chrome.stderr?.on('data', (chunk) => chromeStderr.push(String(chunk)))

async function waitForDevToolsPort(timeout = 20000) {
  const file = path.join(PROFILE, 'DevToolsActivePort')
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      const [line] = readFileSync(file, 'utf8').split('\n')
      const port = Number(line)
      if (Number.isInteger(port) && port > 0) return port
    }
    await sleep(50)
  }
  throw new Error('Chrome did not create a DevToolsActivePort file')
}

class Cdp {
  constructor(socket) {
    this.socket = socket
    this.nextId = 0
    this.pending = new Map()
    this.waiters = new Map()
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
      const waiters = this.waiters.get(message.method)
      if (waiters !== undefined && waiters.length > 0) {
        waiters.shift()(message.params)
      }
      for (const handler of this.handlers.get(message.method) ?? []) {
        handler(message.params)
      }
    })
  }

  send(method, params = {}) {
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }

  waitFor(method, timeout = 20000) {
    return new Promise((resolve, reject) => {
      const list = this.waiters.get(method) ?? []
      const timer = setTimeout(() => {
        const index = list.indexOf(onEvent)
        if (index !== -1) list.splice(index, 1)
        reject(new Error(`Timed out waiting for DevTools event ${method}`))
      }, timeout)
      const onEvent = (params) => {
        clearTimeout(timer)
        resolve(params)
      }
      list.push(onEvent)
      this.waiters.set(method, list)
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

async function openSocket(url) {
  const socket = new WebSocket(url)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  return new Cdp(socket)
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
    await sleep(100)
  }
  throw new Error(`timeout waiting for ${label}`)
}

const exceptions = []

function check(condition, label) {
  if (!condition) throw new Error(`Check failed: ${label}`)
}

function base64ToBytes(value) {
  return new Uint8Array(Buffer.from(value, 'base64'))
}

/** Read the visible preview canvas as top-left RGBA bytes. */
async function readPreview() {
  return evaluate(`(() => {
    const canvas = document.querySelector('[data-turntable-preview]')
    if (!(canvas instanceof HTMLCanvasElement)) return null
    const context = canvas.getContext('2d')
    if (context === null) return null
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height)
    let binary = ''
    const chunk = 0x8000
    for (let offset = 0; offset < data.length; offset += chunk) {
      binary += String.fromCharCode.apply(
        null,
        data.subarray(offset, Math.min(offset + chunk, data.length)),
      )
    }
    return {
      width: canvas.width,
      height: canvas.height,
      rgbaBase64: btoa(binary),
    }
  })()`)
}

function alphaAt(bytes, width, x, y) {
  return bytes[(y * width + x) * 4 + 3]
}

function cellHash(bytes, sheetWidth, cell) {
  let value = 2166136261
  for (let y = 0; y < cell.height; y += 1) {
    for (let x = 0; x < cell.width; x += 1) {
      const offset = ((cell.y + y) * sheetWidth + (cell.x + x)) * 4
      for (let channel = 0; channel < 4; channel += 1) {
        value ^= bytes[offset + channel]
        value = Math.imul(value, 16777619)
      }
    }
  }
  return (value >>> 0).toString(16).padStart(8, '0')
}

function cellStats(bytes, sheetWidth, cell) {
  const { x: left, y: top, width, height } = cell
  let alphaCount = 0
  let borderAlpha = 0
  let minX = width
  let maxX = -1
  let minY = height
  let maxY = -1
  const colours = { red: 0, green: 0, blue: 0, yellow: 0, magenta: 0 }

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = ((top + y) * sheetWidth + (left + x)) * 4
      const red = bytes[offset]
      const green = bytes[offset + 1]
      const blue = bytes[offset + 2]
      const alpha = bytes[offset + 3]
      if (alpha > 0) {
        alphaCount += 1
        minX = Math.min(minX, x)
        maxX = Math.max(maxX, x)
        minY = Math.min(minY, y)
        maxY = Math.max(maxY, y)
        const high = Math.max(red, green, blue)
        const low = Math.min(red, green, blue)
        if (alpha > 128 && high - low > 50) {
          if (red > 120 && green < 105 && blue < 105) colours.red += 1
          if (green > 100 && red < 120 && blue < 120) colours.green += 1
          if (blue > 120 && red < 120 && green < 120) colours.blue += 1
          if (red > 120 && green > 100 && blue < 110) colours.yellow += 1
          if (red > 120 && blue > 120 && green < 105) colours.magenta += 1
        }
      }
      if (
        (x === 0 || x === width - 1 || y === 0 || y === height - 1) &&
        alpha !== 0
      ) {
        borderAlpha += 1
      }
    }
  }

  return {
    alphaCount,
    borderAlpha,
    foreground:
      maxX < 0 ? null : { minX, maxX, minY, maxY, width: maxX - minX + 1, height: maxY - minY + 1 },
    colours,
  }
}

function layoutCells(layout) {
  return Array.from({ length: layout.shotCount }, (_, frameIndex) => ({
    frameIndex,
    column: frameIndex % layout.columns,
    row: Math.floor(frameIndex / layout.columns),
    x: (frameIndex % layout.columns) * (layout.cellWidth + layout.gap),
    y: Math.floor(frameIndex / layout.columns) * (layout.cellHeight + layout.gap),
    width: layout.cellWidth,
    height: layout.cellHeight,
  }))
}

/**
 * Compare preview canvas with decoded PNG. The dialog draws a one-pixel
 * selection rectangle around the selected cell, so that cell's outer two
 * pixels are excluded; everything else must match byte-for-byte.
 */
function compareSheet(previewBytes, pngBytes, layout) {
  const cells = layoutCells(layout)
  let compared = 0
  let mismatches = 0
  let maxChannelDelta = 0

  for (const cell of cells) {
    const inset = cell.frameIndex === 0 ? 2 : 0
    for (let y = inset; y < layout.cellHeight - inset; y += 1) {
      for (let x = inset; x < layout.cellWidth - inset; x += 1) {
        const offset =
          ((cell.y + y) * layout.width + (cell.x + x)) * 4
        compared += 1
        for (let channel = 0; channel < 4; channel += 1) {
          const delta = Math.abs(
            previewBytes[offset + channel] - pngBytes[offset + channel],
          )
          if (delta !== 0) {
            mismatches += 1
            maxChannelDelta = Math.max(maxChannelDelta, delta)
          }
        }
      }
    }
  }

  return { compared, mismatches, maxChannelDelta }
}

function layoutReport(layout) {
  return {
    shotCount: layout.shotCount,
    cellWidth: layout.cellWidth,
    cellHeight: layout.cellHeight,
    columns: layout.columns,
    gap: layout.gap,
    rows: Math.ceil(layout.shotCount / layout.columns),
    width: layout.width,
    height: layout.height,
  }
}

async function setNumberInput(selector, value) {
  await evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)})
    if (!(input instanceof HTMLInputElement)) return false
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    ).set
    setter.call(input, ${JSON.stringify(String(value))})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
}

async function waitForDownload(directory, timeout = 20000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const files = existsSync(directory)
      ? readdirSync(directory).filter((name) => name.endsWith('.png'))
      : []
    if (files.length > 0) {
      const file = path.join(directory, files[0])
      const bytes = readFileSync(file)
      if (
        bytes.length > 8 &&
        bytes[0] === 0x89 &&
        bytes.toString('ascii', 1, 4) === 'PNG'
      ) {
        return { file, bytes: new Uint8Array(bytes) }
      }
    }
    await sleep(100)
  }
  throw new Error(`No PNG download appeared in ${directory}`)
}

async function click(selector) {
  await evaluate(
    `document.querySelector(${JSON.stringify(selector)})?.click()`,
  )
}

async function readDialogSummary() {
  return evaluate(
    `document.querySelector('[data-turntable-summary]')?.textContent?.trim() ?? ''`,
  )
}

async function waitForDialogReady(label) {
  await waitFor(
    `document.querySelector('[data-turntable-dialog]')?.getAttribute('data-turntable-state') === 'ready'`,
    label,
  )
}

async function readPreviewSettings() {
  return evaluate(`(() => {
    const value = (selector) => document.querySelector(selector)?.value ?? null
    return {
      startAngle: value('[data-turntable-start-angle]'),
      tilt: value('[data-turntable-tilt]'),
      shotCount: value('[data-turntable-shot-count]'),
      cellWidth: value('[data-turntable-cell-width]'),
      cellHeight: value('[data-turntable-cell-height]'),
      columns: value('[data-turntable-columns]'),
      gap: value('[data-turntable-gap]'),
    }
  })()`)
}

async function exportSheet({ directory, label }) {
  rmSync(directory, { recursive: true, force: true })
  mkdirSync(directory, { recursive: true })
  await cdp.send('Page.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: directory,
  })
  const preview = await readPreview()
  check(preview !== null, `${label}: preview canvas exists`)
  const settings = await readPreviewSettings()
  const summary = await readDialogSummary()
  const revisionBefore = await evaluate(
    `window.lowpolyEditorApi.inspect().revision`,
  )

  await click('[data-turntable-export]')
  const download = await waitForDownload(directory)
  await waitFor(
    `document.querySelector('[data-turntable-dialog]') === null`,
    `${label}: dialog closes after export`,
  )
  const revisionAfter = await evaluate(
    `window.lowpolyEditorApi.inspect().revision`,
  )
  const decoded = decodePng(download.bytes)
  const layout = {
    shotCount: Number(settings.shotCount),
    cellWidth: Number(settings.cellWidth),
    cellHeight: Number(settings.cellHeight),
    columns: Number(settings.columns),
    gap: Number(settings.gap),
    rows: Math.ceil(Number(settings.shotCount) / Number(settings.columns)),
    width: decoded.width,
    height: decoded.height,
  }
  const previewBytes = base64ToBytes(preview.rgbaBase64)
  const pngBytes = new Uint8Array(decoded.data)
  const comparison = compareSheet(previewBytes, pngBytes, layout)
  const cells = layoutCells(layout)
  const stats = cells.map((cell) => ({
    frameIndex: cell.frameIndex,
    ...cellStats(pngBytes, layout.width, cell),
    hash: cellHash(pngBytes, layout.width, cell),
  }))

  return {
    label,
    filename: path.basename(download.file),
    settings,
    summary,
    preview: { width: preview.width, height: preview.height },
    png: { width: decoded.width, height: decoded.height },
    layout,
    comparison,
    stats,
    pixels: pngBytes,
    revisionBefore,
    revisionAfter,
  }
}

function sheetChecks(report, { expected, marker = false }) {
  const { layout, stats } = report
  const uniqueHashes = new Set(stats.map((frame) => frame.hash))
  const allPainted = stats.every((frame) => frame.alphaCount > 0)
  const borderClear = stats.every((frame) => frame.borderAlpha === 0)
  const cornersClear = [
    [0, 0],
    [layout.width - 1, 0],
    [0, layout.height - 1],
    [layout.width - 1, layout.height - 1],
  ]
  const pngBytes = report.pixels
  const cornerAlphas = cornersClear.map(([x, y]) =>
    pngBytes === undefined ? null : alphaAt(pngBytes, layout.width, x, y),
  )

  const checks = {
    dimensions:
      layout.width === expected.width && layout.height === expected.height,
    exactCells: stats.length === expected.shotCount,
    previewMatchesPng: report.comparison.mismatches === 0,
    allFramesPainted: allPainted,
    multipleDistinctViews: uniqueHashes.size >= Math.ceil(stats.length * 0.75),
    transparentCellBorders: borderClear,
    cornersTransparent:
      pngBytes === undefined || cornerAlphas.every((alpha) => alpha === 0),
    cornerAlphas,
    stableCellFraming: stats.every((frame) => {
      const box = frame.foreground
      return (
        box !== null &&
        box.minX >= 1 &&
        box.minY >= 1 &&
        box.maxX <= layout.cellWidth - 2 &&
        box.maxY <= layout.cellHeight - 2
      )
    }),
  }

  if (marker) {
    checks.markerVisible = stats.some((frame) => frame.colours.magenta > 10)
  }

  return checks
}

async function orbitViewport() {
  const rect = await evaluate(`(() => {
    const canvas = document.querySelector('.viewport-host canvas')
    if (!(canvas instanceof HTMLCanvasElement)) return null
    const bounds = canvas.getBoundingClientRect()
    return {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
    }
  })()`)
  check(rect !== null, 'viewport canvas exists for orbit')
  const start = {
    x: Math.round(rect.x + rect.width * 0.12),
    y: Math.round(rect.y + rect.height * 0.16),
  }
  const end = {
    x: Math.round(start.x + rect.width * 0.18),
    y: Math.round(start.y + rect.height * 0.1),
  }
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: start.x,
    y: start.y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  })
  for (let step = 1; step <= 12; step += 1) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(start.x + ((end.x - start.x) * step) / 12),
      y: Math.round(start.y + ((end.y - start.y) * step) / 12),
      button: 'left',
      buttons: 1,
    })
    await sleep(16)
  }
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: end.x,
    y: end.y,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  })
  await sleep(400)
  return { start, end, rect }
}

async function main() {
  if (!existsSync(CHROME)) {
    throw new Error(
      `Chrome not found at ${CHROME}. Set CHROME_PATH to an installed Chrome.`,
    )
  }
  const port = await waitForDevToolsPort()
  const targets = await (
    await fetch(`http://127.0.0.1:${port}/json/list`)
  ).json()
  const page = targets.find((target) => target.type === 'page')
  if (page === undefined) throw new Error('Chrome exposed no page target')

  cdp = await openSocket(page.webSocketDebuggerUrl)
  cdp.on('Runtime.exceptionThrown', (event) => {
    exceptions.push(
      event.exceptionDetails?.exception?.description ??
        event.exceptionDetails?.text ??
        'unknown page exception',
    )
  })
  cdp.on('Log.entryAdded', (event) => {
    if (event.entry?.level === 'error') exceptions.push(event.entry.text)
  })
  await cdp.send('Runtime.enable')
  await cdp.send('Log.enable')
  await cdp.send('Page.enable')
  await cdp.send('DOM.enable')
  await cdp.send('Page.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: DOWNLOADS,
  })
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  })

  const loaded = cdp.waitFor('Page.loadEventFired')
  await cdp.send('Page.navigate', { url: URL })
  await loaded
  await waitFor(`document.querySelector('.app') !== null`, 'app mount')

  const environment = await evaluate(`(() => {
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl')
    const debug = gl?.getExtension('WEBGL_debug_renderer_info') ?? null
    return {
      userAgent: navigator.userAgent,
      viewport: [window.innerWidth, window.innerHeight],
      webgl: gl === null ? null : {
        version: gl.getParameter(gl.VERSION),
        vendor: gl.getParameter(gl.VENDOR),
        renderer: gl.getParameter(gl.RENDERER),
        unmaskedVendor: debug ? gl.getParameter(debug.UNMASKED_VENDOR_WEBGL) : null,
        unmaskedRenderer: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : null,
      },
    }
  })()`)

  const fixtureFile = readFileSync(FIXTURE)
  const fixtureBytes = fixtureFile.length
  const fixtureBase64 = fixtureFile.toString('base64')

  // Open through the real hidden project input, after turning the door into a
  // solid magenta marker so hidden-part absence is unambiguous in the pixels.
  const loadedFixture = await evaluate(`(async () => {
    const { decodeProjectArchive, encodeProjectArchive } = await import(
      '/src/storage/projectArchive.ts'
    )
    const raw = Uint8Array.from(atob(${JSON.stringify(fixtureBase64)}), (c) =>
      c.charCodeAt(0),
    )
    const project = decodeProjectArchive(raw)
    const door = project.parts.find((part) => part.name === 'Door')
    if (door === undefined) throw new Error('fixture door missing')
    const marker = [255, 0, 255, 255]
    door.mesh = {
      vertices: door.mesh.vertices,
      faces: door.mesh.faces.map((face) => ({
        ...face,
        textureId: null,
        slot: null,
        uvs: null,
        baseColor: marker,
      })),
    }
    const bytes = encodeProjectArchive(project)
    const file = new File([bytes], 'animated-marker.lowpoly', {
      type: 'application/zip',
    })
    const transfer = new DataTransfer()
    transfer.items.add(file)
    const input = document.querySelector('[data-project-file-input]')
    if (!(input instanceof HTMLInputElement)) throw new Error('input missing')
    input.files = transfer.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
    return {
      filename: file.name,
      bytes: bytes.length,
      parts: project.parts.map((part) => part.name),
      clips: project.clips.map((clip) => clip.name),
      doorFaces: door.mesh.faces.length,
    }
  })()`)
  await waitFor(
    `document.querySelector('.app')?.getAttribute('data-part-count') === '5'`,
    'fixture open',
  )

  const orbit = await orbitViewport()
  const orbitState = await evaluate(`(() => ({
    perspective: document.querySelector('[data-camera-view="3d"]')
      ?.getAttribute('aria-pressed') ?? '',
    viewport: (() => {
      const canvas = document.querySelector('.viewport-host canvas')
      return canvas instanceof HTMLCanvasElement
        ? { width: canvas.width, height: canvas.height }
        : null
    })(),
  }))()`)

  await click('[data-tool="animate"]')
  await waitFor(
    `document.querySelector('.app')?.getAttribute('data-editor-mode') === 'animate'`,
    'animate mode',
  )
  const clipName = await evaluate(`(() => {
    const picker = document.querySelector('[data-animation-clip-picker]')
    if (!(picker instanceof HTMLSelectElement)) return null
    const option = [...picker.options].find((entry) => entry.textContent?.trim() === 'DoorSwing')
    if (option === undefined) return null
    const setter = Object.getOwnPropertyDescriptor(
      HTMLSelectElement.prototype,
      'value',
    ).set
    setter.call(picker, option.value)
    picker.dispatchEvent(new Event('change', { bubbles: true }))
    return option.textContent?.trim() ?? null
  })()`)
  check(clipName === 'DoorSwing', 'selected the painted DoorSwing clip')
  await waitFor(
    `document.querySelector('.app')?.getAttribute('data-animation-active-clip-id') !== ''`,
    'active animation clip',
  )
  await setNumberInput('[data-animation-frame-input]', 12)
  await waitFor(
    `document.querySelector('.app')?.getAttribute('data-animation-frame') === '12'`,
    'animation frame 12',
  )
  const poseState = await evaluate(`(() => ({
    frame: document.querySelector('.app')?.getAttribute('data-animation-frame'),
    clip: document.querySelector('.app')?.getAttribute('data-animation-active-clip-id'),
    staged: document.querySelector('.app')?.getAttribute('data-animation-staged'),
  }))()`)

  // Default eight-frame sheet through the normal toolbar entry.
  await click('[data-project-export-sprites]')
  await waitForDialogReady('default sprite dialog preview')
  const defaultSummary = await readDialogSummary()
  check(defaultSummary.includes('256 × 128 px'), 'default preview is 256 × 128 px')
  const defaultReport = await exportSheet({
    directory: path.join(DOWNLOADS, 'default'),
    label: 'default',
  })
  // The PNG bytes are re-read here only for whole-sheet corner checks.
  defaultReport.checks = sheetChecks(defaultReport, {
    expected: {
      width: 256,
      height: 128,
      shotCount: 8,
    },
    marker: true,
  })

  // Hide the marker door; the editor keeps the visibility change and the
  // exported sheet must lose every magenta marker pixel.
  const doorId = await evaluate(`(() => {
    const row = [...document.querySelectorAll('[data-part-id]')]
      .find((node) => node.querySelector('.part-name')?.textContent === 'Door')
    return row?.getAttribute('data-part-id') ?? null
  })()`)
  check(typeof doorId === 'string' && doorId.length > 0, 'door row exists')
  await click(`[data-part-toggle-hidden="${doorId}"]`)
  await waitFor(
    `document.querySelector('.app')?.getAttribute('data-hidden-part-count') === '1'`,
    'door hidden',
  )
  const hiddenStateBefore = await evaluate(`(() => ({
    hidden: document.querySelector('.app')?.getAttribute('data-hidden-part-count'),
    pressed: document.querySelector('[data-part-toggle-hidden="${doorId}"]')
      ?.getAttribute('aria-pressed'),
    partCount: document.querySelector('.app')?.getAttribute('data-part-count'),
    revision: window.lowpolyEditorApi.inspect().revision,
  }))()`)
  await click('[data-project-export-sprites]')
  await waitForDialogReady('hidden sprite dialog preview')
  const hiddenReport = await exportSheet({
    directory: path.join(DOWNLOADS, 'hidden'),
    label: 'hidden',
  })
  hiddenReport.checks = sheetChecks(hiddenReport, {
    expected: {
      width: 256,
      height: 128,
      shotCount: 8,
    },
  })
  const hiddenStateAfter = await evaluate(`(() => ({
    hidden: document.querySelector('.app')?.getAttribute('data-hidden-part-count'),
    pressed: document.querySelector('[data-part-toggle-hidden="${doorId}"]')
      ?.getAttribute('aria-pressed'),
    partCount: document.querySelector('.app')?.getAttribute('data-part-count'),
    revision: window.lowpolyEditorApi.inspect().revision,
    viewportContext: (() => {
      const canvas = document.querySelector('.viewport-host canvas')
      return canvas instanceof HTMLCanvasElement
        ? (canvas.getContext('webgl2') ?? canvas.getContext('webgl')) !== null
        : false
    })(),
  }))()`)
  const defaultMagenta = defaultReport.stats.reduce(
    (total, frame) => total + frame.colours.magenta,
    0,
  )
  const hiddenMagenta = hiddenReport.stats.reduce(
    (total, frame) => total + frame.colours.magenta,
    0,
  )

  // Return to all visible, then export a non-square/gap/partial-row grid.
  await click(`[data-part-toggle-hidden="${doorId}"]`)
  await waitFor(
    `document.querySelector('.app')?.getAttribute('data-hidden-part-count') === '0'`,
    'door visible again',
  )
  await click('[data-project-export-sprites]')
  await waitForDialogReady('custom sprite dialog preview')
  await setNumberInput('[data-turntable-shot-count]', 10)
  await setNumberInput('[data-turntable-cell-width]', 40)
  await setNumberInput('[data-turntable-cell-height]', 24)
  await setNumberInput('[data-turntable-columns]', 3)
  await setNumberInput('[data-turntable-gap]', 2)
  await waitFor(
    `document.querySelector('[data-turntable-summary]')?.textContent?.includes('124 × 102 px')`,
    'custom grid summary',
  )
  await waitForDialogReady('custom sprite preview after settings')
  const customSummary = await readDialogSummary()
  const customReport = await exportSheet({
    directory: path.join(DOWNLOADS, 'custom'),
    label: 'custom',
  })
  customReport.checks = sheetChecks(customReport, {
    expected: { width: 124, height: 102, shotCount: 10 },
    marker: true,
  })
  // Gap columns/rows and the two unused trailing cells stay transparent.
  const customLayout = customReport.layout
  const gapCells = []
  for (let column = 0; column < customLayout.columns - 1; column += 1) {
    const startX = column * (customLayout.cellWidth + customLayout.gap) + customLayout.cellWidth
    for (let y = 0; y < customLayout.height; y += 1) {
      for (let x = startX; x < startX + customLayout.gap; x += 1) {
        gapCells.push(alphaAt(customReport.pixels, customLayout.width, x, y))
      }
    }
  }
  for (let row = 0; row < customReport.layout.rows - 1; row += 1) {
    const startY = row * (customLayout.cellHeight + customLayout.gap) + customLayout.cellHeight
    for (let y = startY; y < startY + customLayout.gap; y += 1) {
      for (let x = 0; x < customLayout.width; x += 1) {
        gapCells.push(alphaAt(customReport.pixels, customLayout.width, x, y))
      }
    }
  }
  const trailingAlpha = []
  const gridCellCount = customLayout.rows * customLayout.columns
  for (
    let frameIndex = customLayout.shotCount;
    frameIndex < gridCellCount;
    frameIndex += 1
  ) {
    const column = frameIndex % customLayout.columns
    const row = Math.floor(frameIndex / customLayout.columns)
    const x0 = column * (customLayout.cellWidth + customLayout.gap)
    const y0 = row * (customLayout.cellHeight + customLayout.gap)
    for (let y = y0; y < y0 + customLayout.cellHeight; y += 1) {
      for (let x = x0; x < x0 + customLayout.cellWidth; x += 1) {
        trailingAlpha.push(
          alphaAt(customReport.pixels, customLayout.width, x, y),
        )
      }
    }
  }
  customReport.checks.partialRowHasFrame =
    customReport.stats[customLayout.shotCount - 1]?.alphaCount > 0
  customReport.checks.gapTransparent = gapCells.every((alpha) => alpha === 0)
  customReport.checks.nonZeroGapPixels = gapCells.filter(
    (alpha) => alpha !== 0,
  ).length
  customReport.checks.partialRowTransparent = trailingAlpha.every(
    (alpha) => alpha === 0,
  )
  customReport.checks.nonSquareCell =
    customLayout.cellWidth !== customLayout.cellHeight &&
    customLayout.rows === 4 &&
    customLayout.width === 124 &&
    customLayout.height === 102

  const report = {
    environment,
    fixture: {
      file: path.basename(FIXTURE),
      bytes: fixtureBytes,
      loaded: loadedFixture,
      orbit,
      orbitState,
      clipName,
      poseState,
    },
    default: defaultReport,
    hidden: {
      ...hiddenReport,
      hiddenStateBefore,
      hiddenStateAfter,
      markerPixelsVisible: defaultMagenta,
      markerPixelsHidden: hiddenMagenta,
    },
    custom: customReport,
    checks: {
      default: defaultReport.checks,
      hidden: hiddenReport.checks,
      hiddenPartAbsent:
        defaultMagenta > 50 &&
        hiddenMagenta <= 2 &&
        hiddenStateBefore.pressed === 'true' &&
        hiddenStateAfter.pressed === 'true' &&
        hiddenStateBefore.hidden === '1' &&
        hiddenStateAfter.hidden === '1' &&
        hiddenStateBefore.partCount === hiddenStateAfter.partCount,
      editorUnchanged:
        defaultReport.revisionBefore === defaultReport.revisionAfter &&
        hiddenReport.revisionBefore === hiddenReport.revisionAfter &&
        hiddenStateAfter.viewportContext === true,
      custom: customReport.checks,
    },
  }

  for (const sheetReport of [
    defaultReport,
    hiddenReport,
    customReport,
    report.hidden,
  ]) {
    delete sheetReport.pixels
  }

  writeFileSync(
    path.join(OUT, 'browser-export.json'),
    `${JSON.stringify(report, null, 2)}\n`,
  )

  for (const [group, checks] of Object.entries(report.checks)) {
    if (typeof checks !== 'object' || checks === null) continue
    for (const [name, value] of Object.entries(checks)) {
      if (value === false) {
        throw new Error(`Check failed: ${group}.${name}`)
      }
    }
  }
  console.log('Turntable browser export check passed.')
  console.log(
    JSON.stringify(
      {
        default: report.checks.default,
        hidden: report.checks.hidden,
        hiddenPartAbsent: report.checks.hiddenPartAbsent,
        editorUnchanged: report.checks.editorUnchanged,
        custom: report.checks.custom,
        environment,
      },
      null,
      2,
    ),
  )
  return report
}

async function run() {
  try {
    const report = await main()
    return report
  } finally {
    try {
      cdp?.close()
    } catch {}
    if (chrome !== undefined && chrome.exitCode === null) {
      chrome.kill('SIGTERM')
      await Promise.race([
        new Promise((resolve) => chrome.once('exit', resolve)),
        sleep(3000),
      ])
      if (chrome.exitCode === null) chrome.kill('SIGKILL')
    }
    rmSync(PROFILE, { recursive: true, force: true })
    await vite.close()
  }
}

run().catch((error) => {
  try {
    writeFileSync(
      path.join(OUT, 'browser-export-failure.json'),
      `${JSON.stringify(
        {
          error: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : null,
          exceptions,
          chromeStderr: chromeStderr.join('').slice(-6000),
        },
        null,
        2,
      )}\n`,
    )
  } catch {}
  console.error(error instanceof Error ? error.stack ?? error.message : error)
  process.exitCode = 1
})
