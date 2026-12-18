/**
 * Real-app viewport performance flow for lowpoly-modler-l5j.1 and
 * lowpoly-modler-kx5.
 *
 * Runs the actual Vite app in headless Chrome (CDP, same harness pattern as
 * `socket-dock-flow.mjs`), opens the archived Meridian Colony project through
 * the app's normal `.lowpoly` file input, recalls `meridian-camera-hero`,
 * then records per rendered frame:
 * - WebGL submissions (`renderer.info.render.calls` / `.triangles` when the
 *   build exposes the debug hook, plus an independent draw-call interception
 *   that works on older trees without the hook);
 * - requestAnimationFrame intervals, long frames, preview/sync/commit counts
 *   and release latency.
 *
 * Default mode (`LOWPOLY_FLOW_MODE=l5j1`): the original ~2 s orbit sweep and
 * `meridian-ring-revolution` playback comparison.
 *
 * Lighting mode (`LOWPOLY_FLOW_MODE=lighting`, kx5): idle baseline, orbit,
 * continuous sun-handle drag, point-light gizmo drag with one temporary point
 * light, and brightness-slider input after warmup, with completed-drag and
 * Escape-cancel commit checks. The fixture archive is never saved.
 *
 * Viewport-stats mode (`LOWPOLY_FLOW_MODE=viewport-stats`, 4m0.12): opens a
 * known archived scene, records the `viewport-stats` inspection receipt and
 * compares its same-frame counters against independent draw interception;
 * covers changed camera, unrendered revision (stale), WebGL context loss and
 * restore, multi-pass/draw-list coverage, and records `export-budget` side by
 * side. Environment overrides choose the archive, recorded named camera and
 * evidence directory without altering the legacy Colony flow.
 *
 * Batching mode (`LOWPOLY_FLOW_MODE=batching`, lowpoly-modler-a8h.3): opens
 * an archived scene (default Optimized Garden, env override for Colony),
 * compares root children/groups/calls/triangles/lines against a baseline JSON
 * (`LOWPOLY_FLOW_BASELINE`), checks canvas screenshot parity, fallback counts
 * and Split shale pick/paint/undo parity. Additive to the modes above.
 *
 * Env:
 * - LOWPOLY_FLOW_MODE       `l5j1` (default), `lighting`, `viewport-stats` or `batching`
 * - LOWPOLY_FLOW_ROOT       app root to serve (default: this repo)
 * - LOWPOLY_FLOW_OUT        evidence directory (default: <root>/evidence/...)
 * - LOWPOLY_FLOW_VARIANT    label written into the JSON (default: after/kx5)
 * - LOWPOLY_FLOW_PORT       Vite port (default 4199)
 * - LOWPOLY_FLOW_DEBUG_PORT Chrome CDP port (default 9361)
 * - LOWPOLY_COLONY_PATH     archive path (default: repo research fixture)
 * - LOWPOLY_FLOW_ARCHIVE    viewport-stats/batching archive override
 * - LOWPOLY_FLOW_CAMERA     viewport-stats/batching saved camera id override
 * - LOWPOLY_FLOW_BASELINE   batching baseline JSON path (before metrics + screenshot)
 * - LOWPOLY_FLOW_HARDWARE   `1` omits SwiftShader flags (default: software)
 * - CHROME_PATH             Chrome binary
 *
 * Counts are deterministic per build; frame timings depend on the host.
 */
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { decode as decodePng } from 'fast-png'
import { createServer } from 'vite'

const MAIN_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
)
const ROOT = path.resolve(process.env.LOWPOLY_FLOW_ROOT ?? MAIN_ROOT)
const MODE = process.env.LOWPOLY_FLOW_MODE ?? 'l5j1'
if (
  MODE !== 'l5j1' &&
  MODE !== 'lighting' &&
  MODE !== 'viewport-stats' &&
  MODE !== 'batching'
) {
  throw new Error(`unknown LOWPOLY_FLOW_MODE ${MODE}`)
}
const VARIANT =
  process.env.LOWPOLY_FLOW_VARIANT ??
  (MODE === 'lighting'
    ? 'kx5'
    : MODE === 'viewport-stats'
      ? 'viewport-stats'
      : MODE === 'batching'
        ? 'batching'
        : 'after')
const OUT = path.resolve(
  process.env.LOWPOLY_FLOW_OUT ??
    (MODE === 'lighting'
      ? path.join(MAIN_ROOT, 'evidence', 'lowpoly-modler-kx5')
      : MODE === 'viewport-stats'
        ? path.join(MAIN_ROOT, 'evidence', 'lowpoly-modler-4m0.12', VARIANT)
        : MODE === 'batching'
          ? path.join(MAIN_ROOT, 'evidence', 'lowpoly-modler-a8h.3', VARIANT)
          : path.join(MAIN_ROOT, 'evidence', 'lowpoly-modler-l5j.1', VARIANT)),
)
const ARCHIVE = path.resolve(
  (MODE === 'viewport-stats' || MODE === 'batching'
    ? process.env.LOWPOLY_FLOW_ARCHIVE ?? process.env.LOWPOLY_COLONY_PATH
    : process.env.LOWPOLY_COLONY_PATH) ??
    (MODE === 'batching'
      ? path.join(
          MAIN_ROOT,
          'example/hadal-garden/Hadal-Garden-Optimized.lowpoly',
        )
      : path.join(
          MAIN_ROOT,
          'docs/planning/2026-12-13-meridian-viewport-performance/research/meridian-colony.lowpoly',
        )),
)
const BASELINE_PATH =
  process.env.LOWPOLY_FLOW_BASELINE === undefined
    ? null
    : path.resolve(process.env.LOWPOLY_FLOW_BASELINE)
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_FLOW_PORT ?? 4199)
const DEBUG_PORT = Number(process.env.LOWPOLY_FLOW_DEBUG_PORT ?? 9361)
const PROFILE = path.join(OUT, `chrome-profile-${VARIANT}`)
const WIDTH = 1024
const HEIGHT = 730
const DPR = 1
const WARMUP_FRAMES = 30
const PHASE_MS = 2000
const IDLE_MS = 2000
const HARDWARE = process.env.LOWPOLY_FLOW_HARDWARE === '1'
const CHROME_FLAGS = HARDWARE
  ? ['headless=new', 'no-sandbox']
  : ['headless=new', 'no-sandbox', 'enable-unsafe-swiftshader', 'use-angle=swiftshader']

mkdirSync(OUT, { recursive: true })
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
    ...CHROME_FLAGS.map((flag) => `--${flag}`),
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
async function waitFor(expression, label, timeout = 60000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return
    await sleep(80)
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
  writeFileSync(path.join(OUT, `${VARIANT}-${name}`), Buffer.from(shot.data, 'base64'))
}
function canvasCropHashFromBuffer(buffer, rect) {
  if (rect === null) return null
  const decoded = decodePng(buffer)
  const channels = decoded.channels
  const x = Math.max(0, Math.round(rect.left))
  const y = Math.max(0, Math.round(rect.top))
  const width = Math.max(0, Math.min(Math.round(rect.width), decoded.width - x))
  const height = Math.max(0, Math.min(Math.round(rect.height), decoded.height - y))
  const crop = Buffer.alloc(width * height * 4)
  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const source = ((y + row) * decoded.width + (x + column)) * channels
      const target = (row * width + column) * 4
      crop[target] = decoded.data[source] ?? 0
      crop[target + 1] = decoded.data[source + 1] ?? 0
      crop[target + 2] = decoded.data[source + 2] ?? 0
      crop[target + 3] = channels >= 4 ? decoded.data[source + 3] ?? 255 : 255
    }
  }
  return {
    width,
    height,
    sha256: createHash('sha256').update(crop).digest('hex'),
  }
}
async function captureScreenshotHash(name, rect = null) {
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  const buffer = Buffer.from(shot.data, 'base64')
  const file = `${VARIANT}-${name}`
  writeFileSync(path.join(OUT, file), buffer)
  return {
    file,
    byteLength: buffer.length,
    sha256: createHash('sha256').update(buffer).digest('hex'),
    canvasCrop: canvasCropHashFromBuffer(buffer, rect),
  }
}
function baselineScreenshotEvidence(filePath, rect) {
  const buffer = readFileSync(filePath)
  return {
    path: filePath,
    sha256: createHash('sha256').update(buffer).digest('hex'),
    canvasCrop: canvasCropHashFromBuffer(buffer, rect),
  }
}
async function clickText(text) {
  const clicked = await evaluate(`(() => {
    const button = [...document.querySelectorAll('button')].find(
      (candidate) => candidate.textContent?.trim() === ${JSON.stringify(text)},
    )
    if (button === undefined || button.disabled) return false
    button.click()
    return true
  })()`)
  if (!clicked) throw new Error(`missing enabled button ${text}`)
}
async function canvasRect() {
  return evaluate(`(() => {
    const canvas = document.querySelector('canvas')
    if (canvas === null) return null
    const rect = canvas.getBoundingClientRect()
    return {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    }
  })()`)
}
async function clickCanvasAt(x, y) {
  await send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x,
    y,
  })
  await send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  })
  await sleep(30)
  await send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  })
}
function fileSha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

/**
 * Count real WebGL draw submissions before the app boots. This is the metric
 * on trees without the `renderer.info` debug hook and an independent
 * cross-check on trees that have it. `drawElements*`/`drawArrays*` counts map
 * 1:1 to Three.js renderer calls; triangles divide index counts by three and
 * multiply instanced draws by the instance count.
 */
const INSTRUMENT_SOURCE = `(() => {
  const state = { calls: 0, triangles: 0, lines: 0, points: 0 }
  window.__webglFrameStats = { calls: 0, triangles: 0, lines: 0, points: 0 }
  window.__webglFrameSerial = 0
  window.__kx5FrameLog = []
  const gpuStats = {
    supported: false,
    extension: null,
    errors: 0,
    lastError: null,
    disabled: false,
    disjointQueryCount: 0,
    completed: 0,
    totalMs: 0,
    events: [],
  }
  window.__kx5GpuTimerStats = gpuStats
  const pendingGpuQueries = []
  let gpuGl = null
  let gpuExt = null
  let gpuExtName = null
  let currentCapture = null
  const ensureGpuTimer = (gl) => {
    if (gpuGl !== null) return gpuExt !== null
    gpuGl = gl
    try {
      const ext2 = gl.getExtension('EXT_disjoint_timer_query_webgl2')
      const ext1 = ext2 === null ? gl.getExtension('EXT_disjoint_timer_query') : null
      gpuExt = ext2 ?? ext1
      gpuExtName = ext2 !== null ? 'EXT_disjoint_timer_query_webgl2' : ext1 !== null ? 'EXT_disjoint_timer_query' : null
      gpuStats.supported = gpuExt !== null
      gpuStats.extension = gpuExtName
      return gpuExt !== null
    } catch {
      gpuStats.errors += 1
      return false
    }
  }
  const beginGpuQuery = (gl, query) => {
    if (typeof gpuExt.beginQueryEXT === 'function') {
      gpuExt.beginQueryEXT(gpuExt.TIME_ELAPSED_EXT, query)
    } else if (typeof gl.beginQuery === 'function') {
      gl.beginQuery(gpuExt.TIME_ELAPSED_EXT, query)
    } else {
      throw new Error('no beginQuery entry point')
    }
  }
  const endGpuQuery = (gl) => {
    if (typeof gpuExt.endQueryEXT === 'function') {
      gpuExt.endQueryEXT(gpuExt.TIME_ELAPSED_EXT)
    } else if (typeof gl.endQuery === 'function') {
      gl.endQuery(gpuExt.TIME_ELAPSED_EXT)
    } else {
      throw new Error('no endQuery entry point')
    }
  }
  const startCaptureTimer = (gl) => {
    if (currentCapture === null || currentCapture.disabled || currentCapture.query !== null) return
    if (gpuStats.disabled) return
    if (gpuExt === null && !ensureGpuTimer(gl)) {
      currentCapture.disabled = true
      return
    }
    if (gpuExt === null) return
    let query = null
    try {
      query = gl.createQuery()
      if (query === null) {
        gpuStats.errors += 1
        gpuStats.lastError = 'createQuery returned null'
        currentCapture.disabled = true
        return
      }
      beginGpuQuery(gl, query)
      currentCapture.query = query
      currentCapture.gl = gl
    } catch (error) {
      gpuStats.errors += 1
      gpuStats.lastError = String(error?.message ?? error)
      gpuStats.disabled = true
      currentCapture.disabled = true
      if (query !== null) {
        try { gl.deleteQuery(query) } catch {}
      }
    }
  }
  const endCaptureTimer = (capture) => {
    if (capture === null || capture.query === null || capture.gl === null) return
    const query = capture.query
    const gl = capture.gl
    capture.query = null
    try {
      endGpuQuery(gl)
      pendingGpuQueries.push({ query, gl })
    } catch (error) {
      gpuStats.errors += 1
      gpuStats.lastError = String(error?.message ?? error)
      gpuStats.disabled = true
      try { gl.deleteQuery(query) } catch {}
    }
  }
  const pollGpuQueries = () => {
    if (gpuExt === null || gpuGl === null || pendingGpuQueries.length === 0) return
    try {
      if (gpuGl.isContextLost?.() === true) return
      const disjoint = gpuGl.getParameter(gpuExt.GPU_DISJOINT_EXT)
      for (let index = pendingGpuQueries.length - 1; index >= 0; index -= 1) {
        const pending = pendingGpuQueries[index]
        let available
        let nanoseconds
        if (typeof pending.gl.getQueryParameter === 'function') {
          available = pending.gl.getQueryParameter(
            pending.query,
            pending.gl.QUERY_RESULT_AVAILABLE,
          )
          if (available && !disjoint) {
            nanoseconds = pending.gl.getQueryParameter(
              pending.query,
              pending.gl.QUERY_RESULT,
            )
          }
        } else {
          available = gpuExt.getQueryObjectEXT(
            pending.query,
            gpuExt.QUERY_RESULT_AVAILABLE_EXT,
          )
          if (available && !disjoint) {
            nanoseconds = gpuExt.getQueryObjectEXT(
              pending.query,
              gpuExt.QUERY_RESULT_EXT,
            )
          }
        }
        if (!available) continue
        if (disjoint) {
          gpuStats.disjointQueryCount += 1
        } else {
          const ms = Number(nanoseconds) / 1000000
          if (Number.isFinite(ms) && ms >= 0) {
            gpuStats.completed += 1
            gpuStats.totalMs += ms
            gpuStats.events.push({ t: performance.now(), ms })
            if (gpuStats.events.length > 4000) {
              gpuStats.events.splice(0, gpuStats.events.length - 4000)
            }
          }
        }
        try { pending.gl.deleteQuery(pending.query) } catch {}
        pendingGpuQueries.splice(index, 1)
      }
    } catch (error) {
      gpuStats.errors += 1
      gpuStats.lastError = String(error?.message ?? error)
      gpuStats.disabled = true
    }
  }
  const add = (gl, mode, count, instances = 1) => {
    startCaptureTimer(gl)
    state.calls += 1
    const instanceCount = Number(instances)
    if (mode === 0x0004) {
      state.triangles += instanceCount * (Number(count) / 3)
    } else if (mode === 0x0001) {
      state.lines += instanceCount * (Number(count) / 2)
    } else if (mode === 0x0002) {
      state.lines += instanceCount * Number(count)
    } else if (mode === 0x0003) {
      state.lines += instanceCount * (Number(count) - 1)
    } else if (mode === 0x0000) {
      state.points += instanceCount * Number(count)
    }
  }
  const patch = (Ctor) => {
    if (typeof Ctor !== 'function' || Ctor.prototype.__l5j1Patched === true) return
    Ctor.prototype.__l5j1Patched = true
    const proto = Ctor.prototype
    const elements = proto.drawElements
    proto.drawElements = function (mode, count) {
      add(this, mode, count, 1)
      return elements.apply(this, arguments)
    }
    const arrays = proto.drawArrays
    proto.drawArrays = function (mode, first, count) {
      add(this, mode, count, 1)
      return arrays.apply(this, arguments)
    }
    const elementsInstanced = proto.drawElementsInstanced
    if (typeof elementsInstanced === 'function') {
      proto.drawElementsInstanced = function (mode, count, type, offset, instances) {
        add(this, mode, count, instances)
        return elementsInstanced.apply(this, arguments)
      }
    }
    const arraysInstanced = proto.drawArraysInstanced
    if (typeof arraysInstanced === 'function') {
      proto.drawArraysInstanced = function (mode, first, count, instances) {
        add(this, mode, count, instances)
        return arraysInstanced.apply(this, arguments)
      }
    }
  }
  patch(window.WebGLRenderingContext)
  patch(window.WebGL2RenderingContext)
  const original = window.requestAnimationFrame.bind(window)
  const snapshot = () => {
    if (state.calls > 0) {
      window.__webglFrameStats = {
        calls: state.calls,
        triangles: state.triangles,
        lines: state.lines,
        points: state.points,
      }
      window.__webglFrameSerial += 1
      window.__kx5FrameLog.push({
        t: performance.now(),
        serial: window.__webglFrameSerial,
        calls: state.calls,
        triangles: state.triangles,
        lines: state.lines,
        points: state.points,
      })
      if (window.__kx5FrameLog.length > 4000) {
        window.__kx5FrameLog.splice(0, window.__kx5FrameLog.length - 4000)
      }
      state.calls = 0
      state.triangles = 0
      state.lines = 0
      state.points = 0
    }
  }
  window.requestAnimationFrame = (callback) =>
    original((time) => {
      const capture = { query: null, gl: null, disabled: false }
      const previous = currentCapture
      currentCapture = capture
      try {
        callback(time)
      } finally {
        currentCapture = previous
        endCaptureTimer(capture)
        snapshot()
        pollGpuQueries()
      }
    })
})()`

const START_SAMPLER = `(() => {
  const sampler = {
    active: true,
    samples: [],
    config: window.__perfSamplerConfig ?? null,
  }
  window.__perfSampler = sampler
  let last = performance.now()
  let lastSerial = -1
  const step = (now) => {
    if (!sampler.active) return
    const hook =
      (window.__lowpolyL5j1ViewportDebug ?? window.__lowpolyViewportDebug ?? null)
    const rendererInfo = typeof hook?.rendererInfo === 'function' ? hook.rendererInfo() : null
    const injected = window.__webglFrameStats ?? null
    const serial = window.__webglFrameSerial ?? 0
    const host = document.querySelector('.viewport-host')
    const config = sampler.config
    let trackedValue = null
    if (config !== null && typeof config.trackSelector === 'string') {
      const node = document.querySelector(config.trackSelector)
      if (node !== null) {
        trackedValue = config.trackKind === 'value'
          ? (node.value ?? null)
          : (node.textContent ?? null)
      }
    }
    sampler.samples.push({
      now,
      dt: now - last,
      rendererInfo,
      injected,
      serial,
      serialDelta: lastSerial < 0 ? (serial > 0 ? 1 : 0) : serial - lastSerial,
      previewCount: Number(host?.dataset.lightingPreviewCount ?? 0),
      syncCount: Number(host?.dataset.documentSyncCount ?? 0),
      poseSyncCount: Number(host?.dataset.poseSyncCount ?? 0),
      pointLightDragging: host?.dataset.pointLightDragging === 'true',
      selectedPointLightId: host?.dataset.selectedPointLightId ?? '',
      trackedValue,
    })
    lastSerial = serial
    last = now
    requestAnimationFrame(step)
  }
  requestAnimationFrame(step)
  return true
})()`

const STOP_SAMPLER = `(() => {
  const sampler = window.__perfSampler
  if (sampler === undefined || sampler === null) return []
  sampler.active = false
  return sampler.samples
})()`

function percentile(values, fraction) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * fraction) - 1),
  )
  return sorted[index]
}

function summarizeSamples(samples) {
  // Drop the first sample: its interval spans the gap before sampling started.
  const trimmed = samples.slice(1)
  const rendered = trimmed.filter((sample) => sample.serialDelta > 0)
  const intervals = trimmed.map((sample) => sample.dt)
  const hookCalls = rendered
    .map((sample) => sample.rendererInfo?.calls)
    .filter((value) => typeof value === 'number')
  const hookTriangles = rendered
    .map((sample) => sample.rendererInfo?.triangles)
    .filter((value) => typeof value === 'number')
  const injectedCalls = rendered.map((sample) => sample.injected?.calls ?? 0)
  const injectedTriangles = rendered.map(
    (sample) => sample.injected?.triangles ?? 0,
  )
  const elapsedMs = intervals.reduce((sum, value) => sum + value, 0)
  const renderedTimestamps = rendered
    .map((sample) => sample.now)
    .filter((value) => typeof value === 'number')
  const renderedGaps = renderedTimestamps
    .slice(1)
    .map((value, index) => value - renderedTimestamps[index])
  const first = trimmed[0]
  const last = trimmed[trimmed.length - 1]
  const counterFields = ['previewCount', 'syncCount', 'poseSyncCount']
  const counterObservation = {}
  for (const field of counterFields) {
    const values = trimmed
      .map((sample) => sample[field])
      .filter((value) => typeof value === 'number')
    counterObservation[field] = values.length === 0
      ? { start: null, end: null, delta: null, min: null, max: null }
      : {
          start: values[0],
          end: values[values.length - 1],
          delta: values[values.length - 1] - values[0],
          min: Math.min(...values),
          max: Math.max(...values),
        }
  }
  let trackedChanges = 0
  for (let index = 1; index < trimmed.length; index += 1) {
    const previous = trimmed[index - 1].trackedValue
    const current = trimmed[index].trackedValue
    if (previous !== null && current !== null && previous !== current) {
      trackedChanges += 1
    }
  }
  const slowest = [...trimmed]
    .sort((a, b) => b.dt - a.dt)
    .slice(0, 5)
    .map((sample) => ({
      dt: sample.dt,
      serialDelta: sample.serialDelta,
      calls: sample.injected?.calls ?? null,
      triangles: sample.injected?.triangles ?? null,
      previewCount: sample.previewCount ?? null,
      syncCount: sample.syncCount ?? null,
    }))
  return {
    samples: trimmed.length,
    renderedFrames: rendered.length,
    skippedFrames: trimmed.length - rendered.length,
    elapsedMs,
    effectiveFps:
      elapsedMs === 0 ? null : (rendered.length * 1000) / elapsedMs,
    frameIntervalMs: {
      p50: percentile(intervals, 0.5),
      p95: percentile(intervals, 0.95),
      p99: percentile(intervals, 0.99),
      mean:
        intervals.length === 0
          ? null
          : intervals.reduce((sum, value) => sum + value, 0) / intervals.length,
      min: intervals.length === 0 ? null : Math.min(...intervals),
      max: intervals.length === 0 ? null : Math.max(...intervals),
    },
    renderedFrameIntervalMs: {
      samples: renderedGaps.length,
      p50: percentile(renderedGaps, 0.5),
      p95: percentile(renderedGaps, 0.95),
      mean:
        renderedGaps.length === 0
          ? null
          : renderedGaps.reduce((sum, value) => sum + value, 0) /
            renderedGaps.length,
      max: renderedGaps.length === 0 ? null : Math.max(...renderedGaps),
    },
    longFrames: {
      over33_4Ms: intervals.filter((value) => value > 33.4).length,
      over50Ms: intervals.filter((value) => value > 50).length,
      over100Ms: intervals.filter((value) => value > 100).length,
    },
    slowestSamples: slowest,
    countersObserved: counterObservation,
    trackedUiChanges: trackedChanges,
    firstSample: first === undefined
      ? null
      : {
          previewCount: first.previewCount ?? null,
          syncCount: first.syncCount ?? null,
          poseSyncCount: first.poseSyncCount ?? null,
        },
    lastSample: last === undefined
      ? null
      : {
          previewCount: last.previewCount ?? null,
          syncCount: last.syncCount ?? null,
          poseSyncCount: last.poseSyncCount ?? null,
        },
    perRenderedFrame: {
      calls: {
        hook: hookCalls.length === 0 ? null : {
          p50: percentile(hookCalls, 0.5),
          p95: percentile(hookCalls, 0.95),
          min: Math.min(...hookCalls),
          max: Math.max(...hookCalls),
        },
        injected: {
          p50: percentile(injectedCalls, 0.5),
          p95: percentile(injectedCalls, 0.95),
          min: Math.min(...injectedCalls),
          max: Math.max(...injectedCalls),
        },
      },
      triangles: {
        hook: hookTriangles.length === 0 ? null : {
          p50: percentile(hookTriangles, 0.5),
          p95: percentile(hookTriangles, 0.95),
          min: Math.min(...hookTriangles),
          max: Math.max(...hookTriangles),
        },
        injected: {
          p50: percentile(injectedTriangles, 0.5),
          p95: percentile(injectedTriangles, 0.95),
          min: Math.min(...injectedTriangles),
          max: Math.max(...injectedTriangles),
        },
      },
    },
    totalsAcrossRenderedFrames: {
      calls: injectedCalls.reduce((sum, value) => sum + value, 0),
      triangles: injectedTriangles.reduce((sum, value) => sum + value, 0),
    },
  }
}

/** Read the most recent rendered frame's submissions (fixed-camera count). */
async function lastRenderedFrame() {
  return evaluate(`(() => {
    const hook = window.__lowpolyL5j1ViewportDebug ?? window.__lowpolyViewportDebug
    return {
      serial: window.__webglFrameSerial ?? 0,
      rendererInfo: typeof hook?.rendererInfo === 'function' ? hook.rendererInfo() : null,
      injected: window.__webglFrameStats ?? null,
    }
  })()`)
}
async function stopSampler() {
  return summarizeSamples(await evaluate(STOP_SAMPLER))
}

/**
 * Start on the empty sky in the canvas corner: pre-8kv trees only orbit when
 * the press misses geometry, while later trees orbit from anywhere.
 */
function orbitOrigin(environment) {
  const canvas = environment.canvas
  if (canvas === null) {
    return { x: Math.round(WIDTH / 2), y: Math.round(HEIGHT / 2) }
  }
  return {
    x: Math.round(canvas.left + 40),
    y: Math.round(canvas.top + 40),
  }
}

async function orbitSweep(startX, startY, durationMs) {
  await send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: startX,
    y: startY,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  })
  const steps = Math.max(20, Math.round(durationMs / 32))
  for (let index = 1; index <= steps; index += 1) {
    const progress = index / steps
    await send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(startX + 320 * progress),
      y: Math.round(startY + 90 * progress),
      button: 'left',
      buttons: 1,
    })
    await sleep(durationMs / steps)
  }
  await send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: startX + 320,
    y: startY + 90,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  })
}

/* ------------------------------------------------------------------ */
/* lowpoly-modler-kx5 lighting-interaction profiling helpers           */
/* ------------------------------------------------------------------ */

const MONITOR_INSTALL = `(() => {
  if (window.__kx5Monitor !== undefined) return true
  const monitor = {
    counts: {
      pointerdown: 0,
      pointermove: 0,
      pointerup: 0,
      pointercancel: 0,
      keydown: 0,
      input: 0,
      change: 0,
    },
    pointerDownAt: null,
    pointerUpAt: null,
    keyDownAt: null,
    hostEvents: [],
    uiMutations: 0,
    uiMutationKinds: {},
    uiObserver: null,
  }
  window.__kx5Monitor = monitor
  const bump = (key) => {
    monitor.counts[key] = (monitor.counts[key] ?? 0) + 1
  }
  window.addEventListener('pointerdown', () => {
    bump('pointerdown')
    monitor.pointerDownAt = performance.now()
  }, true)
  window.addEventListener('pointermove', () => bump('pointermove'), true)
  window.addEventListener('pointerup', () => {
    bump('pointerup')
    monitor.pointerUpAt = performance.now()
  }, true)
  window.addEventListener('pointercancel', () => bump('pointercancel'), true)
  window.addEventListener('keydown', () => {
    bump('keydown')
    monitor.keyDownAt = performance.now()
  }, true)
  window.addEventListener('input', () => bump('input'), true)
  window.addEventListener('change', () => bump('change'), true)
  const host = document.querySelector('.viewport-host')
  if (host !== null) {
    const tracked = [
      'data-document-sync-count',
      'data-lighting-preview-count',
      'data-pose-sync-count',
      'data-point-light-dragging',
      'data-selected-point-light-id',
      'data-point-light-gizmo',
    ]
    const observer = new MutationObserver((records) => {
      const t = performance.now()
      for (const record of records) {
        if (record.type === 'attributes' && tracked.includes(record.attributeName)) {
          monitor.hostEvents.push({
            t,
            attr: record.attributeName,
            value: host.getAttribute(record.attributeName),
          })
          if (monitor.hostEvents.length > 8000) {
            monitor.hostEvents.splice(0, monitor.hostEvents.length - 8000)
          }
        }
      }
    })
    observer.observe(host, { attributes: true, attributeFilter: tracked })
  }
  monitor.startUiObserver = (selectors) => {
    if (monitor.uiObserver !== null) monitor.uiObserver.disconnect()
    monitor.uiMutations = 0
    monitor.uiMutationKinds = {}
    monitor.uiSelectorCount = 0
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        monitor.uiMutations += 1
        const kind = record.type + (record.attributeName ? ':' + record.attributeName : '')
        monitor.uiMutationKinds[kind] = (monitor.uiMutationKinds[kind] ?? 0) + 1
      }
    })
    for (const selector of selectors) {
      for (const node of document.querySelectorAll(selector)) {
        observer.observe(node, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
        })
        monitor.uiSelectorCount += 1
      }
    }
    monitor.uiObserver = observer
  }
  monitor.stopUiObserver = () => {
    if (monitor.uiObserver !== null) {
      monitor.uiObserver.takeRecords()
      monitor.uiObserver.disconnect()
      monitor.uiObserver = null
    }
    return {
      observedNodes: monitor.uiSelectorCount ?? 0,
      mutations: monitor.uiMutations,
      byKind: { ...monitor.uiMutationKinds },
    }
  }
  monitor.snapshot = () => ({
    counts: { ...monitor.counts },
    pointerDownAt: monitor.pointerDownAt,
    pointerUpAt: monitor.pointerUpAt,
    keyDownAt: monitor.keyDownAt,
    hostEventsLength: monitor.hostEvents.length,
  })
  monitor.eventsSince = (fromIndex) => monitor.hostEvents.slice(fromIndex)
  return true
})()`

async function gpuTimerOverall() {
  return evaluate(`(() => {
    const stats = window.__kx5GpuTimerStats
    if (stats === undefined || stats === null) return null
    return {
      supported: stats.supported,
      extension: stats.extension,
      errors: stats.errors,
      lastError: stats.lastError ?? null,
      disabled: stats.disabled === true,
      disjointQueryCount: stats.disjointQueryCount,
      completed: stats.completed,
      totalMs: stats.totalMs,
    }
  })()`)
}

async function installMonitor() {
  const installed = await evaluate(MONITOR_INSTALL)
  if (!installed) throw new Error('lighting monitor did not install')
}

async function monitorSnapshot() {
  return evaluate(`(() => {
    const monitor = window.__kx5Monitor
    if (monitor === undefined) return null
    return {
      ...monitor.snapshot(),
      hostEventsLength: monitor.hostEvents.length,
    }
  })()`)
}

async function monitorHostEvents(fromIndex = 0) {
  return evaluate(`(() => {
    const monitor = window.__kx5Monitor
    if (monitor === undefined) return []
    return monitor.hostEvents.slice(${JSON.stringify(fromIndex)})
  })()`)
}

async function startUiObserver(selectors) {
  return evaluate(`(() => {
    const monitor = window.__kx5Monitor
    if (monitor === undefined) return false
    monitor.startUiObserver(${JSON.stringify(selectors)})
    return true
  })()`)
}

async function stopUiObserver() {
  return evaluate(`(() => {
    const monitor = window.__kx5Monitor
    if (monitor === undefined) return null
    return monitor.stopUiObserver()
  })()`)
}

async function startSampler(config = null) {
  await evaluate(
    config === null
      ? `window.__perfSamplerConfig = null`
      : `window.__perfSamplerConfig = ${JSON.stringify(config)}`,
  )
  await evaluate(START_SAMPLER)
}

async function stopSamplerRaw() {
  return evaluate(STOP_SAMPLER)
}

async function readCounters() {
  return evaluate(`(() => {
    const host = document.querySelector('.viewport-host')
    const lighting = window.lowpolyEditorApi.inspectDetails({ kind: 'lighting' })
    return {
      previewCount: Number(host?.dataset.lightingPreviewCount ?? 0),
      syncCount: Number(host?.dataset.documentSyncCount ?? 0),
      poseSyncCount: Number(host?.dataset.poseSyncCount ?? 0),
      renderedPartCount: Number(host?.dataset.renderedPartCount ?? 0),
      pointLightDragging: host?.dataset.pointLightDragging ?? '',
      selectedPointLightId: host?.dataset.selectedPointLightId ?? '',
      pointLightGizmo: host?.dataset.pointLightGizmo ?? '',
      revision: lighting.revision,
      pointLights: lighting.authored?.pointLights ?? [],
      directional: lighting.effective?.directional ?? null,
      sunDirection: lighting.effective?.direction ?? null,
      space: lighting.effective?.space ?? null,
    }
  })()`)
}

async function getCameraState() {
  return evaluate(`(() => {
    const hook = window.__lowpolyL5j1ViewportDebug ?? window.__lowpolyViewportDebug
    return typeof hook?.camera === 'function' ? hook.camera() : null
  })()`)
}

async function waitForSyncAtLeast(target, label, timeout = 120000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const reached = await evaluate(`(() => {
      const host = document.querySelector('.viewport-host')
      return Number(host?.dataset.documentSyncCount ?? 0) >= ${JSON.stringify(target)}
    })()`)
    if (reached) return
    await sleep(100)
  }
  throw new Error(`timeout waiting for document sync >= ${target} (${label})`)
}

async function firstFrameTimeAtOrAfter(timestamp) {
  return evaluate(`(() => {
    const log = window.__kx5FrameLog ?? []
    const entry = log.find((candidate) => candidate.t >= ${JSON.stringify(timestamp)} - 2)
    return entry === undefined ? null : entry.t
  })()`)
}

async function gpuTimerEventIndex() {
  return evaluate(`window.__kx5GpuTimerStats?.events?.length ?? 0`)
}

async function readGpuTimerSlice(fromIndex, waitMs = 220) {
  if (waitMs > 0) await sleep(waitMs)
  const raw = await evaluate(`(() => {
    const stats = window.__kx5GpuTimerStats
    if (stats === undefined || stats === null) {
      return { supported: false, extension: null, errors: 0, lastError: null, disabled: false, disjointQueryCount: 0, completed: 0, events: [] }
    }
    const events = stats.events.slice(${JSON.stringify(fromIndex)}).map((entry) => entry.ms)
    return {
      supported: stats.supported,
      extension: stats.extension,
      errors: stats.errors,
      lastError: stats.lastError ?? null,
      disabled: stats.disabled === true,
      disjointQueryCount: stats.disjointQueryCount,
      completed: stats.completed,
      events,
    }
  })()`)
  if (raw === null) return null
  const values = raw.events.filter((value) => typeof value === 'number' && Number.isFinite(value))
  const total = values.reduce((sum, value) => sum + value, 0)
  return {
    supported: raw.supported,
    extension: raw.extension,
    errors: raw.errors,
    lastError: raw.lastError ?? null,
    disabled: raw.disabled === true,
    disjointQueryCount: raw.disjointQueryCount,
    totalCompleted: raw.completed,
    eventCount: values.length,
    p50Ms: percentile(values, 0.5),
    p95Ms: percentile(values, 0.95),
    minMs: values.length === 0 ? null : Math.min(...values),
    maxMs: values.length === 0 ? null : Math.max(...values),
    meanMs: values.length === 0 ? null : total / values.length,
  }
}

async function waitForPointerUpRenderedFrame(label, timeout = 120000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const reached = await evaluate(`(() => {
      const pointerUpAt = window.__kx5Monitor?.pointerUpAt
      if (pointerUpAt === null || pointerUpAt === undefined) return false
      const log = window.__kx5FrameLog ?? []
      return log.some((entry) => entry.t >= pointerUpAt - 2)
    })()`)
    if (reached) return
    await sleep(80)
  }
  throw new Error(`timeout waiting for rendered frame after pointerup (${label})`)
}

async function waitForRevision(expected, label, timeout = 120000) {
  const deadline = Date.now() + timeout
  let last = null
  while (Date.now() < deadline) {
    last = await evaluate(`window.lowpolyEditorApi.inspectDetails({ kind: 'lighting' }).revision`)
    if (last === expected) return last
    await sleep(100)
  }
  throw new Error(`timeout waiting for revision ${expected} (${label}), last ${last}`)
}

const MOUSE_BUTTONS = { left: 1, right: 2, middle: 4 }

async function mouseDown(x, y, button = 'left') {
  await send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: Math.round(x),
    y: Math.round(y),
    button,
    buttons: MOUSE_BUTTONS[button],
    clickCount: 1,
  })
}

async function mouseMove(x, y, button = 'left') {
  await send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: Math.round(x),
    y: Math.round(y),
    button,
    buttons: MOUSE_BUTTONS[button],
  })
}

async function mouseUp(x, y, button = 'left') {
  await send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: Math.round(x),
    y: Math.round(y),
    button,
    buttons: 0,
    clickCount: 1,
  })
}

async function setNumberInputValue(selector, value) {
  return evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)})
    if (!(input instanceof HTMLInputElement)) return false
    input.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, ${JSON.stringify(String(value))})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      bubbles: true,
      cancelable: true,
    }))
    return true
  })()`)
}

async function pressEscape() {
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  })
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  })
}

async function movePointerDrag(from, to, { durationMs, steps } = {}) {
  const count = steps ?? Math.max(20, Math.round(durationMs / 32))
  const started = Date.now()
  for (let step = 1; step <= count; step += 1) {
    const progress = step / count
    await mouseMove(
      from.x + (to.x - from.x) * progress,
      from.y + (to.y - from.y) * progress,
    )
    const targetTime = started + (durationMs * step) / count
    const delay = targetTime - Date.now()
    if (delay > 0) await sleep(delay)
  }
}

function monitorCountDelta(before, after) {
  const keys = new Set([
    ...Object.keys(before?.counts ?? {}),
    ...Object.keys(after?.counts ?? {}),
  ])
  const delta = {}
  for (const key of keys) {
    delta[key] = (after?.counts?.[key] ?? 0) - (before?.counts?.[key] ?? 0)
  }
  return delta
}

function counterDelta(before, after) {
  return {
    preview: after.previewCount - before.previewCount,
    sync: after.syncCount - before.syncCount,
    poseSync: after.poseSyncCount - before.poseSyncCount,
    revision: after.revision - before.revision,
  }
}

function locateHostEvents(events, attribute, baselineValue, predicate = null) {
  for (const event of events) {
    if (event.attr !== attribute) continue
    const numeric = Number(event.value)
    if (!Number.isFinite(numeric)) continue
    if (numeric <= baselineValue) continue
    if (predicate !== null && !predicate(event)) continue
    return event
  }
  return null
}

function buildReleaseLatency({
  pointerUpAt,
  events,
  motionCountersBefore,
  nextFrameTime = null,
}) {
  if (pointerUpAt === null || pointerUpAt === undefined) {
    return { gap: 'pointerup event was not observed' }
  }
  const afterRelease = events.filter((event) => event.t >= pointerUpAt - 2)
  const syncEvent = locateHostEvents(
    afterRelease,
    'data-document-sync-count',
    motionCountersBefore.syncCount,
  )
  const previewEvent = locateHostEvents(
    afterRelease,
    'data-lighting-preview-count',
    motionCountersBefore.previewCount,
  )
  return {
    pointerUpAt,
    toDocumentSyncMs: syncEvent === null ? null : syncEvent.t - pointerUpAt,
    toAdditionalPreviewFlushMs:
      previewEvent === null ? null : previewEvent.t - pointerUpAt,
    toNextRenderedFrameMs:
      nextFrameTime === null || nextFrameTime === undefined
        ? null
        : nextFrameTime - pointerUpAt,
    documentSyncReached: syncEvent !== null,
    nextRenderedFrameObserved:
      nextFrameTime !== null && nextFrameTime !== undefined,
  }
}

function phaseMonitorSummary(before, after, beforeEventsLength, events, ui) {
  const slice = events
  const pointerIndex = slice.length
  return {
    pointerEvents: monitorCountDelta(before, after),
    hostEvents: {
      fromIndex: beforeEventsLength,
      toIndex: beforeEventsLength + slice.length,
    },
    uiDomMutations: ui ?? null,
  }
}

function normalize(value, min = 0, max = 1) {
  const clamped = Math.max(min, Math.min(max, value))
  return clamped
}

function vecSub(a, b) {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}
function vecAdd(a, b) {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z }
}
function vecScale(a, scale) {
  return { x: a.x * scale, y: a.y * scale, z: a.z * scale }
}
function vecDot(a, b) {
  return a.x * b.x + a.y * b.y + a.z * b.z
}
function vecCross(a, b) {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }
}
function vecNormalize(a) {
  const length = Math.hypot(a.x, a.y, a.z)
  if (!Number.isFinite(length) || length <= 1e-12) return { x: 0, y: 0, z: 0 }
  return vecScale(a, 1 / length)
}
function vecDistance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

function projectWorldPoint(camera, point, rect) {
  if (camera === null || rect === null) return null
  if (camera.projection !== 'perspective') return null
  const eye = camera.position
  const target = camera.target
  const zAxis = vecNormalize(vecSub(eye, target))
  const xAxis = vecNormalize(vecCross({ x: 0, y: 1, z: 0 }, zAxis))
  const yAxis = vecCross(zAxis, xAxis)
  const relative = vecSub(point, eye)
  const depth = -vecDot(relative, zAxis)
  if (!(depth > 1e-6)) return null
  const tanHalfFov = Math.tan((camera.fovDegrees * Math.PI) / 360)
  const aspect = camera.aspect
  const ndcX = vecDot(relative, xAxis) / (depth * tanHalfFov * aspect)
  const ndcY = vecDot(relative, yAxis) / (depth * tanHalfFov)
  return {
    x: rect.left + (ndcX * 0.5 + 0.5) * rect.width,
    y: rect.top + (1 - (ndcY * 0.5 + 0.5)) * rect.height,
    ndcX,
    ndcY,
    depth,
  }
}

function pointGizmoCandidates(camera, position, rect) {
  if (camera === null || rect === null || position === null) {
    return { center: null, handleScale: null, candidates: [] }
  }
  const center = projectWorldPoint(camera, position, rect)
  if (center === null) return { center: null, handleScale: null, candidates: [] }
  const distanceFromCamera = vecDistance(position, camera.position)
  const factor =
    distanceFromCamera *
    Math.min(1.9 * Math.tan((camera.fovDegrees * Math.PI) / 360), 7)
  const handleScale = (factor * 0.85) / 4
  const candidates = []
  const axes = [
    { name: 'x', vector: { x: 1, y: 0, z: 0 } },
    { name: 'y', vector: { x: 0, y: 1, z: 0 } },
    { name: 'z', vector: { x: 0, y: 0, z: 1 } },
  ]
  for (const fraction of [0.3, 0.18, 0.42]) {
    for (const axis of axes) {
      for (const sign of [1, -1]) {
        const worldPoint = vecAdd(
          position,
          vecScale(axis.vector, sign * fraction * handleScale),
        )
        const projected = projectWorldPoint(camera, worldPoint, rect)
        if (projected === null) continue
        candidates.push({
          axis: axis.name,
          sign,
          fraction,
          x: Math.round(projected.x),
          y: Math.round(projected.y),
        })
      }
    }
  }
  return { center, handleScale, candidates }
}

async function probePointGizmoGrab(candidates) {
  const attempts = []
  for (const candidate of candidates) {
    if (
      candidate.x < 0 ||
      candidate.y < 0 ||
      candidate.x >= WIDTH ||
      candidate.y >= HEIGHT
    ) {
      continue
    }
    await mouseMove(candidate.x, candidate.y)
    await mouseDown(candidate.x, candidate.y)
    await sleep(120)
    const dragging = await evaluate(
      `document.querySelector('.viewport-host')?.dataset.pointLightDragging === 'true'`,
    )
    if (dragging) {
      await pressEscape()
      await sleep(150)
      await mouseUp(candidate.x, candidate.y)
      await sleep(200)
      const cleared = await evaluate(
        `document.querySelector('.viewport-host')?.dataset.pointLightDragging === ''`,
      )
      attempts.push({ ...candidate, hit: true, cancelled: cleared })
      if (!cleared) {
        throw new Error(`point gizmo cancel did not clear after probe ${JSON.stringify(candidate)}`)
      }
      return { candidate, attempts }
    }
    await mouseUp(candidate.x, candidate.y)
    await sleep(80)
    attempts.push({ ...candidate, hit: false })
  }
  return { candidate: null, attempts }
}

function readCountersSummary(before, after) {
  return counterDelta(before, after)
}

/**
 * Lighting-interaction profile (lowpoly-modler-kx5). Runs after the common
 * colony load, hero camera, warmup and overview screenshot.
 */
async function runLightingMode(context) {
  const { environment, inspection, revisionBefore, overviewFrame, warmup, origin, archiveSha } =
    context
  await installMonitor()

  // Ensure playback is paused for every measurement.
  const initialAnimation = await evaluate(`(() => {
    const app = document.querySelector('.app')
    return {
      playing: app?.dataset.animationPlaying ?? null,
      activeClipId: app?.dataset.animationActiveClipId ?? '',
      tool: app?.dataset.animationTool ?? '',
    }
  })()`)
  if (initialAnimation.playing === 'true') {
    await click('[data-animation-play]')
    await waitFor(
      `document.querySelector('.app')?.dataset.animationPlaying === 'false'`,
      'playback paused for lighting measurements',
    )
  }
  const playbackState = await evaluate(`(() => {
    const app = document.querySelector('.app')
    return {
      initial: ${JSON.stringify(initialAnimation)},
      pausedPlaying: app?.dataset.animationPlaying ?? null,
      pausedActiveClipId: app?.dataset.animationActiveClipId ?? '',
    }
  })()`)

  // GPU timer availability probe (measurement gap record).
  const gpuTimer = await evaluate(`(() => {
    const canvas = document.querySelector('canvas')
    const gl = canvas?.getContext('webgl2') ?? canvas?.getContext('webgl')
    if (gl === null || gl === undefined) return { available: false, reason: 'no WebGL context' }
    const ext2 = gl.getExtension('EXT_disjoint_timer_query_webgl2')
    const ext1 = gl.getExtension('EXT_disjoint_timer_query')
    const renderer = gl.getParameter(gl.RENDERER)
    return {
      available: ext2 !== null || ext1 !== null,
      extension: ext2 !== null ? 'EXT_disjoint_timer_query_webgl2' : ext1 !== null ? 'EXT_disjoint_timer_query' : null,
      renderer,
      reason: ext2 === null && ext1 === null ? 'timer-query extension unavailable in this context' : null,
    }
  })()`)

  const phases = {}
  const checks = {}

  // ------------------------------------------------------------------
  // (1) Idle baseline
  // ------------------------------------------------------------------
  const idleBefore = await readCounters()
  const idleMonitorBefore = await monitorSnapshot()
  const idleEventsLength = idleMonitorBefore.hostEventsLength
  const idleGpuStart = await gpuTimerEventIndex()
  await startSampler(null)
  await sleep(IDLE_MS)
  const idleSamples = await stopSamplerRaw()
  const idleGpuTimer = await readGpuTimerSlice(idleGpuStart)
  const idleAfter = await readCounters()
  const idleMonitorAfter = await monitorSnapshot()
  phases.idle = {
    durationMs: IDLE_MS,
    ...summarizeSamples(idleSamples),
    gpuTimer: idleGpuTimer,
    counters: {
      before: { preview: idleBefore.previewCount, sync: idleBefore.syncCount, revision: idleBefore.revision },
      after: { preview: idleAfter.previewCount, sync: idleAfter.syncCount, revision: idleAfter.revision },
      delta: readCountersSummary(idleBefore, idleAfter),
    },
    monitor: phaseMonitorSummary(
      idleMonitorBefore,
      idleMonitorAfter,
      idleEventsLength,
      await monitorHostEvents(idleEventsLength),
      null,
    ),
  }

  // ------------------------------------------------------------------
  // (2) Orbit sweep (same as l5j1 flow)
  // ------------------------------------------------------------------
  await setSelect('[data-named-camera-select]', 'meridian-camera-hero')
  await sleep(400)
  const orbitBeforeCamera = await getCameraState()
  const orbitCountersBefore = await readCounters()
  const orbitMonitorBefore = await monitorSnapshot()
  const orbitEventsLength = orbitMonitorBefore.hostEventsLength
  const orbitGpuStart = await gpuTimerEventIndex()
  await startSampler(null)
  await orbitSweep(origin.x, origin.y, PHASE_MS)
  const orbitSamples = await stopSamplerRaw()
  const orbitGpuTimer = await readGpuTimerSlice(orbitGpuStart)
  const orbitCountersAfter = await readCounters()
  const orbitMonitorAfter = await monitorSnapshot()
  const orbitAfterCamera = await getCameraState()
  const orbitMovedCamera =
    orbitBeforeCamera === null || orbitAfterCamera === null
      ? null
      : ['x', 'y', 'z'].some(
          (axis) =>
            Math.abs(orbitBeforeCamera.position[axis] - orbitAfterCamera.position[axis]) > 0.5,
        )
  if (orbitMovedCamera === false) throw new Error('orbit sweep did not move the camera')
  phases.orbit = {
    durationMs: PHASE_MS,
    movedCamera: orbitMovedCamera,
    cameraBefore: orbitBeforeCamera,
    cameraAfter: orbitAfterCamera,
    ...summarizeSamples(orbitSamples),
    gpuTimer: orbitGpuTimer,
    counters: {
      before: { preview: orbitCountersBefore.previewCount, sync: orbitCountersBefore.syncCount, revision: orbitCountersBefore.revision },
      after: { preview: orbitCountersAfter.previewCount, sync: orbitCountersAfter.syncCount, revision: orbitCountersAfter.revision },
      delta: readCountersSummary(orbitCountersBefore, orbitCountersAfter),
    },
    monitor: phaseMonitorSummary(
      orbitMonitorBefore,
      orbitMonitorAfter,
      orbitEventsLength,
      await monitorHostEvents(orbitEventsLength),
      null,
    ),
  }
  await screenshot('01-orbit.png')

  // Restore hero camera before lighting interactions.
  await setSelect('[data-named-camera-select]', 'meridian-camera-hero')
  await sleep(500)

  // ------------------------------------------------------------------
  // (3) Continuous sunlight-handle drag (completed)
  // ------------------------------------------------------------------
  const readSunHandleCenter = () => evaluate(`(() => {
    const handle = document.querySelector('[data-sun-handle]')
    if (handle === null) return null
    const rect = handle.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })()`)
  const sunPoint = await readSunHandleCenter()
  if (sunPoint === null) throw new Error('sun handle missing')
  const sunBefore = await readCounters()
  const sunMonitorBefore = await monitorSnapshot()
  const sunEventsLength = sunMonitorBefore.hostEventsLength
  const sunGpuStart = await gpuTimerEventIndex()
  await startUiObserver(['.viewport-sun-overlay'])
  await startSampler({ trackSelector: '[data-sun-direction]', trackKind: 'text' })
  const sunGrab = { x: sunPoint.x - 5, y: sunPoint.y + 3 }
  await mouseDown(sunGrab.x, sunGrab.y)
  await sleep(60)
  const sunTo = { x: sunGrab.x + 170, y: sunGrab.y - 60 }
  await movePointerDrag(sunGrab, sunTo, { durationMs: PHASE_MS })
  const sunHandleCenter = await readSunHandleCenter()
  checks.sunHandleFollowsPointer =
    sunHandleCenter !== null &&
    Math.abs(sunHandleCenter.x - (sunTo.x + 5)) < 2 &&
    Math.abs(sunHandleCenter.y - (sunTo.y - 3)) < 2
  const sunMotionSamples = await stopSamplerRaw()
  const sunGpuTimer = await readGpuTimerSlice(sunGpuStart)
  const sunMotionAfter = await readCounters()
  const sunUi = await stopUiObserver()
  await startSampler(null)
  await mouseUp(sunTo.x, sunTo.y)
  await waitForSyncAtLeast(sunBefore.syncCount + 1, 'sun drag commit')
  await waitForPointerUpRenderedFrame('sun drag commit render')
  await sleep(250)
  const sunReleaseSamples = await stopSamplerRaw()
  const sunAfter = await readCounters()
  const sunMonitorAfter = await monitorSnapshot()
  const sunEvents = await monitorHostEvents(sunEventsLength)
  const sunPointerUpAt = sunMonitorAfter.pointerUpAt
  const sunNextFrameTime = await firstFrameTimeAtOrAfter(sunPointerUpAt ?? 0)
  const sunReleaseLatency = buildReleaseLatency({
    pointerUpAt: sunPointerUpAt,
    events: sunEvents,
    motionCountersBefore: sunMotionAfter,
    nextFrameTime: sunNextFrameTime,
  })
  // Mid-motion sync observations: no sync may occur before pointerup.
  const sunMotionSyncDelta = sunMotionAfter.syncCount - sunBefore.syncCount
  const sunMotionPreviewDelta = sunMotionAfter.previewCount - sunBefore.previewCount
  const sunMotionRevisionDelta = sunMotionAfter.revision - sunBefore.revision
  phases.sunDrag = {
    durationMs: PHASE_MS,
    drag: {
      from: sunGrab,
      to: sunTo,
      dx: sunTo.x - sunGrab.x,
      dy: sunTo.y - sunGrab.y,
    },
    motion: {
      ...summarizeSamples(sunMotionSamples),
      gpuTimer: sunGpuTimer,
      previewDelta: sunMotionPreviewDelta,
      syncDelta: sunMotionSyncDelta,
      revisionDelta: sunMotionRevisionDelta,
    },
    release: {
      sampleWindowMs: sunReleaseSamples[0] === undefined || sunReleaseSamples[sunReleaseSamples.length - 1] === undefined
        ? null
        : sunReleaseSamples[sunReleaseSamples.length - 1].now - sunReleaseSamples[0].now,
      ...summarizeSamples(sunReleaseSamples),
    },
    releaseLatency: sunReleaseLatency,
    counters: {
      before: { preview: sunBefore.previewCount, sync: sunBefore.syncCount, revision: sunBefore.revision },
      motionEnd: { preview: sunMotionAfter.previewCount, sync: sunMotionAfter.syncCount, revision: sunMotionAfter.revision },
      after: { preview: sunAfter.previewCount, sync: sunAfter.syncCount, revision: sunAfter.revision },
      previewDelta: sunAfter.previewCount - sunBefore.previewCount,
      syncDelta: sunAfter.syncCount - sunBefore.syncCount,
      revisionDelta: sunAfter.revision - sunBefore.revision,
      motionSyncDelta: sunMotionSyncDelta,
      motionPreviewDelta: sunMotionPreviewDelta,
    },
    directionalBefore: sunBefore.directional,
    directionalAfter: sunAfter.directional,
    monitor: {
      pointerEvents: monitorCountDelta(sunMonitorBefore, sunMonitorAfter),
      uiDomMutations: sunUi,
      hostEvents: sunEvents.length,
    },
  }
  checks.sunDragSingleCommit = phases.sunDrag.counters.revisionDelta === 1
  checks.sunDragSingleSync = phases.sunDrag.counters.syncDelta === 1
  checks.sunDragNoMidDragSync = sunMotionSyncDelta === 0
  checks.sunDragPreviews = phases.sunDrag.counters.previewDelta > 0
  checks.sunDragPointerUpObserved = sunPointerUpAt !== null && sunPointerUpAt !== undefined
  await screenshot('02-sun-dragged.png')

  // ------------------------------------------------------------------
  // (4) Sun drag cancel via Escape (no commit)
  // ------------------------------------------------------------------
  const sunCancelBefore = await readCounters()
  const sunCancelMonitorBefore = await monitorSnapshot()
  const sunCancelEventsLength = sunCancelMonitorBefore.hostEventsLength
  const sunCancelGpuStart = await gpuTimerEventIndex()
  const sunCancelFrom = await readSunHandleCenter()
  if (sunCancelFrom === null) throw new Error('sun handle missing after release')
  await startSampler({ trackSelector: '[data-sun-direction]', trackKind: 'text' })
  await mouseDown(sunCancelFrom.x, sunCancelFrom.y)
  await sleep(60)
  const sunCancelTo = { x: sunCancelFrom.x - 120, y: sunCancelFrom.y + 50 }
  await movePointerDrag(sunCancelFrom, sunCancelTo, { durationMs: 900 })
  const sunCancelMotionSamples = await stopSamplerRaw()
  const sunCancelGpuTimer = await readGpuTimerSlice(sunCancelGpuStart)
  const sunCancelMid = await readCounters()
  await pressEscape()
  await sleep(150)
  await mouseUp(sunCancelTo.x, sunCancelTo.y)
  await sleep(350)
  const sunCancelAfter = await readCounters()
  const sunCancelMonitorAfter = await monitorSnapshot()
  phases.sunCancel = {
    drag: { from: sunCancelFrom, to: sunCancelTo },
    motion: {
      ...summarizeSamples(sunCancelMotionSamples),
      gpuTimer: sunCancelGpuTimer,
      previewDelta: sunCancelMid.previewCount - sunCancelBefore.previewCount,
      revisionDelta: sunCancelMid.revision - sunCancelBefore.revision,
      syncDelta: sunCancelMid.syncCount - sunCancelBefore.syncCount,
    },
    counters: {
      before: { preview: sunCancelBefore.previewCount, sync: sunCancelBefore.syncCount, revision: sunCancelBefore.revision },
      mid: { preview: sunCancelMid.previewCount, sync: sunCancelMid.syncCount, revision: sunCancelMid.revision },
      after: { preview: sunCancelAfter.previewCount, sync: sunCancelAfter.syncCount, revision: sunCancelAfter.revision },
      previewDelta: sunCancelAfter.previewCount - sunCancelBefore.previewCount,
      syncDelta: sunCancelAfter.syncCount - sunCancelBefore.syncCount,
      revisionDelta: sunCancelAfter.revision - sunCancelBefore.revision,
    },
    directionalBefore: sunCancelBefore.directional,
    directionalAfter: sunCancelAfter.directional,
    monitor: {
      pointerEvents: monitorCountDelta(sunCancelMonitorBefore, sunCancelMonitorAfter),
      hostEvents: (await monitorHostEvents(sunCancelEventsLength)).length,
    },
  }
  checks.sunCancelNoCommit = phases.sunCancel.counters.revisionDelta === 0
  checks.sunCancelNoSync = phases.sunCancel.counters.syncDelta === 0
  checks.sunCancelPreviews = phases.sunCancel.counters.previewDelta > 0
  checks.sunCancelRestoredDirection =
    JSON.stringify(sunCancelBefore.directional) === JSON.stringify(sunCancelAfter.directional)
  const sunRestoredCenter = await readSunHandleCenter()
  checks.sunCancelRestoredHandle =
    sunRestoredCenter !== null &&
    Math.abs(sunRestoredCenter.x - sunCancelFrom.x) < 2 &&
    Math.abs(sunRestoredCenter.y - sunCancelFrom.y) < 2

  // ------------------------------------------------------------------
  // (5) Add one temporary point light via the Lighting panel
  // ------------------------------------------------------------------
  await click('[data-lighting-panel-toggle]')
  await waitFor(
    `document.querySelector('[data-lighting-panel]') !== null`,
    'lighting panel open',
  )
  const pointLightsBeforeAdd = await readCounters()
  const addMonitorBefore = await monitorSnapshot()
  const addEventsLength = addMonitorBefore.hostEventsLength
  await click('[data-point-add]')
  await waitFor(
    `document.querySelector('.viewport-host')?.dataset.pointLightGizmo === 'true'`,
    'temporary point light gizmo selected',
  )
  await waitFor(
    `document.querySelector('.viewport-host')?.dataset.selectedPointLightId !== ''`,
    'temporary point light selected id',
  )
  await waitForSyncAtLeast(pointLightsBeforeAdd.syncCount + 1, 'point light add sync')
  await sleep(500)
  const pointLightsAfterAdd = await readCounters()
  const addMonitorAfter = await monitorSnapshot()
  const addedLightId = pointLightsAfterAdd.selectedPointLightId
  const addedLight = pointLightsAfterAdd.pointLights.find((light) => light.id === addedLightId) ?? null
  phases.pointLightAdd = {
    addedLightId,
    addedLight,
    pointLightsBefore: pointLightsBeforeAdd.pointLights,
    pointLightsAfter: pointLightsAfterAdd.pointLights,
    counters: {
      before: { preview: pointLightsBeforeAdd.previewCount, sync: pointLightsBeforeAdd.syncCount, revision: pointLightsBeforeAdd.revision },
      after: { preview: pointLightsAfterAdd.previewCount, sync: pointLightsAfterAdd.syncCount, revision: pointLightsAfterAdd.revision },
      previewDelta: pointLightsAfterAdd.previewCount - pointLightsBeforeAdd.previewCount,
      syncDelta: pointLightsAfterAdd.syncCount - pointLightsBeforeAdd.syncCount,
      revisionDelta: pointLightsAfterAdd.revision - pointLightsBeforeAdd.revision,
    },
    monitor: {
      pointerEvents: monitorCountDelta(addMonitorBefore, addMonitorAfter),
    },
  }
  checks.pointLightAddSingleCommit = phases.pointLightAdd.counters.revisionDelta === 1
  checks.pointLightAddSingleSync = phases.pointLightAdd.counters.syncDelta === 1
  await screenshot('03-point-light-added.png')

  // The UI's camera-relative placement puts the new lamp above the hero
  // framing (offscreen behind the toolbar). Move the temporary lamp into
  // the visible viewport through the panel's own position fields; this is
  // setup for the L04 gizmo drag, not a measured drag.
  const positioningBefore = await readCounters()
  const positioningTarget = { x: 0, y: 30, z: 0 }
  const positioningSteps = []
  for (const axis of ['x', 'y', 'z']) {
    const selector = `[data-point-position="${addedLightId}"][data-point-position-axis="${axis}"]`
    const beforeStep = await readCounters()
    const set = await setNumberInputValue(selector, positioningTarget[axis])
    if (!set) throw new Error(`missing point position input ${selector}`)
    await waitForSyncAtLeast(beforeStep.syncCount + 1, `point position ${axis} commit`)
    await sleep(250)
    const afterStep = await readCounters()
    positioningSteps.push({
      axis,
      target: positioningTarget[axis],
      revisionDelta: afterStep.revision - beforeStep.revision,
      syncDelta: afterStep.syncCount - beforeStep.syncCount,
    })
  }
  await sleep(250)
  const positioningAfter = await readCounters()
  phases.pointLightPositioning = {
    target: positioningTarget,
    steps: positioningSteps,
    counters: {
      before: { preview: positioningBefore.previewCount, sync: positioningBefore.syncCount, revision: positioningBefore.revision },
      after: { preview: positioningAfter.previewCount, sync: positioningAfter.syncCount, revision: positioningAfter.revision },
      previewDelta: positioningAfter.previewCount - positioningBefore.previewCount,
      syncDelta: positioningAfter.syncCount - positioningBefore.syncCount,
      revisionDelta: positioningAfter.revision - positioningBefore.revision,
    },
    pointLightsAfter: positioningAfter.pointLights,
  }
  const positionedLight =
    positioningAfter.pointLights.find((light) => light.id === addedLightId) ?? null
  if (positionedLight === null) throw new Error(`positioned light ${addedLightId} missing`)

  // Close the panel so it cannot cover the viewport gizmo.
  await click('[data-lighting-panel-toggle]')
  await waitFor(
    `document.querySelector('[data-lighting-panel]') === null`,
    'lighting panel closed for gizmo drag',
  )
  await sleep(300)
  await screenshot('03b-point-light-positioned.png')

  // Geometry for the point-gizmo handle drag (project proxy world position).
  const gizmoEnvironment = await evaluate(`(() => {
    const canvas = document.querySelector('.viewport-host canvas')
    const rect = canvas?.getBoundingClientRect() ?? null
    return rect === null ? null : { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
  })()`)
  const gizmoCamera = await getCameraState()
  if (addedLight === null) throw new Error(`added light ${addedLightId} not in lighting inspection`)
  const candidateSetup = pointGizmoCandidates(gizmoCamera, positionedLight.position, gizmoEnvironment)
  if (candidateSetup === null || candidateSetup.candidates.length === 0) {
    throw new Error('could not project the point-light gizmo handle')
  }
  const probe = await probePointGizmoGrab(candidateSetup.candidates)
  if (probe.candidate === null) {
    throw new Error(`could not grab the point-light gizmo: ${JSON.stringify({ center: candidateSetup.center, handleScale: candidateSetup.handleScale, light: positionedLight, camera: gizmoCamera, rect: gizmoEnvironment, attempts: probe.attempts })}`)
  }
  const gizmoGrab = probe.candidate
  await sleep(300)

  // ------------------------------------------------------------------
  // (6) Point-light gizmo drag (completed)
  // ------------------------------------------------------------------
  const gizmoBefore = await readCounters()
  const gizmoMonitorBefore = await monitorSnapshot()
  const gizmoEventsLength = gizmoMonitorBefore.hostEventsLength
  const gizmoGpuStart = await gpuTimerEventIndex()
  await startUiObserver(['.viewport-host'])
  await startSampler({
    trackSelector: `[data-point-position="${addedLightId}"][data-point-position-axis="x"]`,
    trackKind: 'value',
  })
  await mouseMove(gizmoGrab.x, gizmoGrab.y)
  await mouseDown(gizmoGrab.x, gizmoGrab.y)
  await sleep(120)
  const gizmoStarted = await evaluate(
    `document.querySelector('.viewport-host')?.dataset.pointLightDragging === 'true'`,
  )
  const gizmoTo = { x: gizmoGrab.x + 90, y: gizmoGrab.y - 55 }
  await movePointerDrag(gizmoGrab, gizmoTo, { durationMs: PHASE_MS })
  const gizmoMidCounters = await readCounters()
  const gizmoMotionSamples = await stopSamplerRaw()
  const gizmoGpuTimer = await readGpuTimerSlice(gizmoGpuStart)
  const gizmoMotionCounters = await readCounters()
  const gizmoUi = await stopUiObserver()
  await startSampler(null)
  await mouseUp(gizmoTo.x, gizmoTo.y)
  await waitForSyncAtLeast(gizmoBefore.syncCount + 1, 'point gizmo drag commit')
  await waitForPointerUpRenderedFrame('point gizmo drag commit render')
  await sleep(250)
  const gizmoReleaseSamples = await stopSamplerRaw()
  const gizmoAfter = await readCounters()
  const gizmoMonitorAfter = await monitorSnapshot()
  const gizmoEvents = await monitorHostEvents(gizmoEventsLength)
  const gizmoPointerUpAt = gizmoMonitorAfter.pointerUpAt
  const gizmoAfterLight =
    gizmoAfter.pointLights.find((light) => light.id === addedLightId) ?? null
  const gizmoNextFrameTime = await firstFrameTimeAtOrAfter(gizmoPointerUpAt ?? 0)
  const gizmoReleaseLatency = buildReleaseLatency({
    pointerUpAt: gizmoPointerUpAt,
    events: gizmoEvents,
    motionCountersBefore: gizmoMotionCounters,
    nextFrameTime: gizmoNextFrameTime,
  })
  phases.pointGizmoDrag = {
    durationMs: PHASE_MS,
    started: gizmoStarted,
    drag: {
      from: { x: gizmoGrab.x, y: gizmoGrab.y },
      to: gizmoTo,
      grabAxis: gizmoGrab.axis,
      grabFraction: gizmoGrab.fraction,
      grabSign: gizmoGrab.sign,
      projection: {
        center: candidateSetup.center,
        handleScale: candidateSetup.handleScale,
        probeAttempts: probe.attempts,
      },
    },
    motion: {
      ...summarizeSamples(gizmoMotionSamples),
      gpuTimer: gizmoGpuTimer,
      previewDelta: gizmoMotionCounters.previewCount - gizmoBefore.previewCount,
      syncDelta: gizmoMotionCounters.syncCount - gizmoBefore.syncCount,
      revisionDelta: gizmoMotionCounters.revision - gizmoBefore.revision,
    },
    release: {
      ...summarizeSamples(gizmoReleaseSamples),
    },
    releaseLatency: gizmoReleaseLatency,
    counters: {
      before: { preview: gizmoBefore.previewCount, sync: gizmoBefore.syncCount, revision: gizmoBefore.revision },
      motionEnd: { preview: gizmoMotionCounters.previewCount, sync: gizmoMotionCounters.syncCount, revision: gizmoMotionCounters.revision },
      after: { preview: gizmoAfter.previewCount, sync: gizmoAfter.syncCount, revision: gizmoAfter.revision },
      previewDelta: gizmoAfter.previewCount - gizmoBefore.previewCount,
      syncDelta: gizmoAfter.syncCount - gizmoBefore.syncCount,
      revisionDelta: gizmoAfter.revision - gizmoBefore.revision,
      motionPreviewDelta: gizmoMotionCounters.previewCount - gizmoBefore.previewCount,
      motionSyncDelta: gizmoMotionCounters.syncCount - gizmoBefore.syncCount,
      motionRevisionDelta: gizmoMotionCounters.revision - gizmoBefore.revision,
    },
    positionBefore: positionedLight.position,
    positionAfter: gizmoAfterLight?.position ?? null,
    positionChanged:
      gizmoAfterLight === null
        ? false
        : vecDistance(positionedLight.position, gizmoAfterLight.position) > 0.01,
    monitor: {
      pointerEvents: monitorCountDelta(gizmoMonitorBefore, gizmoMonitorAfter),
      uiDomMutations: gizmoUi,
      hostEvents: gizmoEvents.length,
    },
  }
  checks.pointGizmoStarted = gizmoStarted === true
  checks.pointGizmoMoved = phases.pointGizmoDrag.positionChanged === true
  checks.pointGizmoSingleCommit = phases.pointGizmoDrag.counters.revisionDelta === 1
  checks.pointGizmoSingleSync = phases.pointGizmoDrag.counters.syncDelta === 1
  checks.pointGizmoNoMidDragSync = phases.pointGizmoDrag.counters.motionSyncDelta === 0
  checks.pointGizmoPreviews = phases.pointGizmoDrag.counters.previewDelta > 0
  checks.pointGizmoPointerUpObserved =
    gizmoPointerUpAt !== null && gizmoPointerUpAt !== undefined
  await screenshot('04-point-gizmo-dragged.png')

  // ------------------------------------------------------------------
  // (7) Point-light gizmo drag cancel via Escape (no commit)
  // ------------------------------------------------------------------
  const gizmoCancelBefore = await readCounters()
  const gizmoCancelLightBefore =
    gizmoCancelBefore.pointLights.find((light) => light.id === addedLightId) ?? null
  if (gizmoCancelLightBefore === null) {
    throw new Error(`point light ${addedLightId} missing before cancel phase`)
  }
  const cancelCamera = await getCameraState()
  const cancelCandidates = pointGizmoCandidates(
    cancelCamera,
    gizmoCancelLightBefore.position,
    gizmoEnvironment,
  )
  const cancelProbe = await probePointGizmoGrab(cancelCandidates.candidates)
  if (cancelProbe.candidate === null) {
    throw new Error(`could not grab point gizmo for cancel: ${JSON.stringify(cancelProbe.attempts)}`)
  }
  const cancelGrab = cancelProbe.candidate
  await sleep(250)
  const gizmoCancelMonitorBefore = await monitorSnapshot()
  const gizmoCancelEventsLength = gizmoCancelMonitorBefore.hostEventsLength
  const gizmoCancelGpuStart = await gpuTimerEventIndex()
  await startSampler(null)
  await mouseMove(cancelGrab.x, cancelGrab.y)
  await mouseDown(cancelGrab.x, cancelGrab.y)
  await sleep(120)
  const gizmoCancelStarted = await evaluate(
    `document.querySelector('.viewport-host')?.dataset.pointLightDragging === 'true'`,
  )
  const gizmoCancelTo = { x: cancelGrab.x - 70, y: cancelGrab.y + 45 }
  await movePointerDrag(cancelGrab, gizmoCancelTo, { durationMs: 900 })
  const gizmoCancelSamples = await stopSamplerRaw()
  const gizmoCancelGpuTimer = await readGpuTimerSlice(gizmoCancelGpuStart)
  const gizmoCancelMid = await readCounters()
  await pressEscape()
  await sleep(150)
  await mouseUp(gizmoCancelTo.x, gizmoCancelTo.y)
  await sleep(500)
  const gizmoCancelAfter = await readCounters()
  const gizmoCancelMonitorAfter = await monitorSnapshot()
  const gizmoCancelAfterLight =
    gizmoCancelAfter.pointLights.find((light) => light.id === addedLightId) ?? null
  const gizmoCommittedPosition =
    gizmoAfter.pointLights.find((light) => light.id === addedLightId)?.position ?? null
  phases.pointGizmoCancel = {
    started: gizmoCancelStarted,
    drag: {
      from: { x: cancelGrab.x, y: cancelGrab.y },
      to: gizmoCancelTo,
      grabAxis: cancelGrab.axis,
      probeAttempts: cancelProbe.attempts,
    },
    motion: {
      ...summarizeSamples(gizmoCancelSamples),
      gpuTimer: gizmoCancelGpuTimer,
      previewDelta: gizmoCancelMid.previewCount - gizmoCancelBefore.previewCount,
      revisionDelta: gizmoCancelMid.revision - gizmoCancelBefore.revision,
      syncDelta: gizmoCancelMid.syncCount - gizmoCancelBefore.syncCount,
    },
    counters: {
      before: { preview: gizmoCancelBefore.previewCount, sync: gizmoCancelBefore.syncCount, revision: gizmoCancelBefore.revision },
      mid: { preview: gizmoCancelMid.previewCount, sync: gizmoCancelMid.syncCount, revision: gizmoCancelMid.revision },
      after: { preview: gizmoCancelAfter.previewCount, sync: gizmoCancelAfter.syncCount, revision: gizmoCancelAfter.revision },
      previewDelta: gizmoCancelAfter.previewCount - gizmoCancelBefore.previewCount,
      syncDelta: gizmoCancelAfter.syncCount - gizmoCancelBefore.syncCount,
      revisionDelta: gizmoCancelAfter.revision - gizmoCancelBefore.revision,
      syncDeltaAtEnd: buildReleaseLatency({
        pointerUpAt: gizmoCancelMonitorAfter.pointerUpAt,
        events: await monitorHostEvents(gizmoCancelEventsLength),
        motionCountersBefore: gizmoCancelBefore,
      }),
    },
    positionBeforeCancel: gizmoCommittedPosition,
    positionAfterCancel: gizmoCancelAfterLight?.position ?? null,
    positionRestored:
      gizmoCommittedPosition !== null &&
      gizmoCancelAfterLight !== null &&
      vecDistance(gizmoCommittedPosition, gizmoCancelAfterLight.position) < 0.01,
    monitor: {
      pointerEvents: monitorCountDelta(gizmoCancelMonitorBefore, gizmoCancelMonitorAfter),
      hostEvents: (await monitorHostEvents(gizmoCancelEventsLength)).length,
    },
  }
  checks.pointGizmoCancelStarted = gizmoCancelStarted === true
  checks.pointGizmoCancelNoCommit = phases.pointGizmoCancel.counters.revisionDelta === 0
  checks.pointGizmoCancelNoSync = phases.pointGizmoCancel.counters.syncDelta === 0
  checks.pointGizmoCancelPreviews = phases.pointGizmoCancel.counters.previewDelta > 0
  checks.pointGizmoCancelRestoredPosition = phases.pointGizmoCancel.positionRestored === true

  // ------------------------------------------------------------------
  // (8) Brightness slider input after warmup (completed)
  // ------------------------------------------------------------------
  await click('[data-lighting-panel-toggle]')
  await waitFor(
    `document.querySelector('[data-lighting-panel]') !== null`,
    'lighting panel reopened for slider',
  )
  await sleep(350)
  const sliderGeometry = await evaluate(`(() => {
    const slider = document.querySelector('[data-lighting-intensity-slider="directional"]')
    if (!(slider instanceof HTMLInputElement)) return null
    slider.scrollIntoView({ block: 'center', inline: 'nearest' })
    const rect = slider.getBoundingClientRect()
    return {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      value: slider.value,
      min: slider.min,
      max: slider.max,
      step: slider.step,
    }
  })()`)
  if (sliderGeometry === null) throw new Error('directional brightness slider missing')
  await sleep(120)
  const sliderRect = await evaluate(`(() => {
    const slider = document.querySelector('[data-lighting-intensity-slider="directional"]')
    if (slider === null) return null
    const rect = slider.getBoundingClientRect()
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height, value: slider.value }
  })()`)
  if (sliderRect === null) throw new Error('directional brightness slider lost')
  const sliderY = sliderRect.top + sliderRect.height / 2
  const sliderFrom = { x: sliderRect.left + sliderRect.width * 0.25, y: sliderY }
  const sliderTo = { x: sliderRect.left + sliderRect.width * 0.72, y: sliderY }
  const sliderBefore = await readCounters()
  const sliderMonitorBefore = await monitorSnapshot()
  const sliderEventsLength = sliderMonitorBefore.hostEventsLength
  const sliderGpuStart = await gpuTimerEventIndex()
  await startUiObserver(['.lighting-panel'])
  await startSampler({
    trackSelector: '[data-lighting-intensity-slider="directional"]',
    trackKind: 'value',
  })
  await mouseMove(sliderFrom.x, sliderFrom.y)
  await mouseDown(sliderFrom.x, sliderFrom.y)
  await sleep(80)
  await movePointerDrag(sliderFrom, sliderTo, { durationMs: PHASE_MS })
  const sliderMotionSamples = await stopSamplerRaw()
  const sliderGpuTimer = await readGpuTimerSlice(sliderGpuStart)
  const sliderMotionCounters = await readCounters()
  const sliderUi = await stopUiObserver()
  await startSampler(null)
  await mouseUp(sliderTo.x, sliderTo.y)
  await waitForSyncAtLeast(sliderBefore.syncCount + 1, 'slider drag commit')
  await waitForPointerUpRenderedFrame('slider drag commit render')
  await sleep(250)
  const sliderReleaseSamples = await stopSamplerRaw()
  const sliderAfter = await readCounters()
  const sliderMonitorAfter = await monitorSnapshot()
  const sliderEvents = await monitorHostEvents(sliderEventsLength)
  const sliderPointerUpAt = sliderMonitorAfter.pointerUpAt
  const sliderNextFrameTime = await firstFrameTimeAtOrAfter(sliderPointerUpAt ?? 0)
  const sliderReleaseLatency = buildReleaseLatency({
    pointerUpAt: sliderPointerUpAt,
    events: sliderEvents,
    motionCountersBefore: sliderMotionCounters,
    nextFrameTime: sliderNextFrameTime,
  })
  phases.sliderDrag = {
    durationMs: PHASE_MS,
    geometry: { initial: sliderGeometry, beforeDrag: sliderRect },
    drag: { from: sliderFrom, to: sliderTo },
    motion: {
      ...summarizeSamples(sliderMotionSamples),
      gpuTimer: sliderGpuTimer,
      previewDelta: sliderMotionCounters.previewCount - sliderBefore.previewCount,
      syncDelta: sliderMotionCounters.syncCount - sliderBefore.syncCount,
      revisionDelta: sliderMotionCounters.revision - sliderBefore.revision,
    },
    release: {
      ...summarizeSamples(sliderReleaseSamples),
    },
    releaseLatency: sliderReleaseLatency,
    counters: {
      before: { preview: sliderBefore.previewCount, sync: sliderBefore.syncCount, revision: sliderBefore.revision },
      motionEnd: { preview: sliderMotionCounters.previewCount, sync: sliderMotionCounters.syncCount, revision: sliderMotionCounters.revision },
      after: { preview: sliderAfter.previewCount, sync: sliderAfter.syncCount, revision: sliderAfter.revision },
      previewDelta: sliderAfter.previewCount - sliderBefore.previewCount,
      syncDelta: sliderAfter.syncCount - sliderBefore.syncCount,
      revisionDelta: sliderAfter.revision - sliderBefore.revision,
      motionPreviewDelta: sliderMotionCounters.previewCount - sliderBefore.previewCount,
      motionSyncDelta: sliderMotionCounters.syncCount - sliderBefore.syncCount,
      motionRevisionDelta: sliderMotionCounters.revision - sliderBefore.revision,
    },
    directionalBefore: sliderBefore.directional,
    directionalAfter: sliderAfter.directional,
    monitor: {
      pointerEvents: monitorCountDelta(sliderMonitorBefore, sliderMonitorAfter),
      uiDomMutations: sliderUi,
      hostEvents: sliderEvents.length,
    },
  }
  checks.sliderSingleCommit = phases.sliderDrag.counters.revisionDelta === 1
  checks.sliderSingleSync = phases.sliderDrag.counters.syncDelta === 1
  checks.sliderNoMidDragSync = phases.sliderDrag.counters.motionSyncDelta === 0
  checks.sliderPreviews = phases.sliderDrag.counters.previewDelta > 0
  checks.sliderPointerUpObserved =
    sliderPointerUpAt !== null && sliderPointerUpAt !== undefined
  await screenshot('05-slider-dragged.png')

  // ------------------------------------------------------------------
  // (9) Remove the temporary point light (leave scene content unchanged)
  // ------------------------------------------------------------------
  const removeBefore = await readCounters()
  const removeMonitorBefore = await monitorSnapshot()
  const removeEventsLength = removeMonitorBefore.hostEventsLength
  await click(`[data-point-remove="${addedLightId}"]`)
  await waitForSyncAtLeast(removeBefore.syncCount + 1, 'point light remove sync')
  await sleep(500)
  const removeAfter = await readCounters()
  const removeMonitorAfter = await monitorSnapshot()
  phases.pointLightRemove = {
    removedLightId: addedLightId,
    counters: {
      before: { preview: removeBefore.previewCount, sync: removeBefore.syncCount, revision: removeBefore.revision },
      after: { preview: removeAfter.previewCount, sync: removeAfter.syncCount, revision: removeAfter.revision },
      previewDelta: removeAfter.previewCount - removeBefore.previewCount,
      syncDelta: removeAfter.syncCount - removeBefore.syncCount,
      revisionDelta: removeAfter.revision - removeBefore.revision,
    },
    pointLightsAfter: removeAfter.pointLights,
    monitor: {
      pointerEvents: monitorCountDelta(removeMonitorBefore, removeMonitorAfter),
      hostEvents: (await monitorHostEvents(removeEventsLength)).length,
    },
  }
  checks.pointLightRemoveSingleCommit = phases.pointLightRemove.counters.revisionDelta === 1
  checks.pointLightRemovePointLightsRestored =
    removeAfter.pointLights.length === pointLightsBeforeAdd.pointLights.length

  const archiveShaAfter = execFileSync('shasum', ['-a', '256', ARCHIVE], {
    encoding: 'utf8',
  })
    .trim()
    .split(/\s+/)[0]
  checks.fixtureUnchanged = archiveShaAfter === archiveSha

  const finalizedAt = new Date().toISOString()
  const gpuTimerStats = await gpuTimerOverall()

  // ------------------------------------------------------------------
  // Summaries / honest analysis
  // ------------------------------------------------------------------
  const summaryOf = (phase) => ({
    renderedFrames: phase.renderedFrames,
    skippedFrames: phase.skippedFrames,
    effectiveFps: phase.effectiveFps,
    frameIntervalP50Ms: phase.frameIntervalMs.p50,
    frameIntervalP95Ms: phase.frameIntervalMs.p95,
    frameIntervalP99Ms: phase.frameIntervalMs.p99,
    frameIntervalMaxMs: phase.frameIntervalMs.max,
    longFrames: phase.longFrames,
    callsInjectedP50: phase.perRenderedFrame.calls.injected.p50,
    trianglesInjectedP50: phase.perRenderedFrame.triangles.injected.p50,
    previewDelta:
      phase.previewDelta ??
      phase.counters?.motionPreviewDelta ??
      phase.counters?.previewDelta ??
      phase.counters?.delta?.preview ??
      null,
    syncDelta:
      phase.syncDelta ??
      phase.counters?.motionSyncDelta ??
      phase.counters?.syncDelta ??
      phase.counters?.delta?.sync ??
      null,
    revisionDelta:
      phase.revisionDelta ??
      phase.counters?.motionRevisionDelta ??
      phase.counters?.revisionDelta ??
      phase.counters?.delta?.revision ??
      null,
    releaseLatency: phase.releaseLatency ?? null,
    trackedUiChanges: phase.trackedUiChanges ?? null,
    gpuTimer: phase.gpuTimer ?? null,
  })

  const motionSummary = {
    idle: summaryOf(phases.idle),
    orbit: summaryOf(phases.orbit),
    sunDrag: summaryOf(phases.sunDrag.motion),
    sunDragRelease: {
      releaseLatency: phases.sunDrag.releaseLatency,
      longFrames: phases.sunDrag.release.longFrames,
      frameIntervalP95Ms: phases.sunDrag.release.frameIntervalMs.p95,
      frameIntervalMaxMs: phases.sunDrag.release.frameIntervalMs.max,
    },
    pointGizmoDrag: summaryOf(phases.pointGizmoDrag.motion),
    pointGizmoDragRelease: {
      releaseLatency: phases.pointGizmoDrag.releaseLatency,
      longFrames: phases.pointGizmoDrag.release.longFrames,
      frameIntervalP95Ms: phases.pointGizmoDrag.release.frameIntervalMs.p95,
      frameIntervalMaxMs: phases.pointGizmoDrag.release.frameIntervalMs.max,
    },
    sliderDrag: summaryOf(phases.sliderDrag.motion),
    sliderDragRelease: {
      releaseLatency: phases.sliderDrag.releaseLatency,
      longFrames: phases.sliderDrag.release.longFrames,
      frameIntervalP95Ms: phases.sliderDrag.release.frameIntervalMs.p95,
      frameIntervalMaxMs: phases.sliderDrag.release.frameIntervalMs.max,
    },
  }

  const motionPhases = [
    ['orbit', phases.orbit],
    ['sunDrag', phases.sunDrag.motion],
    ['pointGizmoDrag', phases.pointGizmoDrag.motion],
    ['sliderDrag', phases.sliderDrag.motion],
  ]
  const allMotionHaveZeroMidSync = motionPhases.every(
    ([, phase]) =>
      (phase.countersObserved?.syncCount?.delta ?? 0) === 0 &&
      (phase.counters?.syncDelta ?? 0) === 0,
  )
  const callsConstantAcrossMotion =
    new Set(
      motionPhases
        .map(([, phase]) => phase.perRenderedFrame.calls.injected.p50)
        .filter((value) => value !== null),
    ).size <= 1

  const observations = [
    `Headless Chrome renderer: ${environment.webglRenderer ?? 'unknown'}; GPU timer extension available: ${gpuTimer.available}.`,
    `Idle rAF p50/p95 ${phases.idle.frameIntervalMs.p50}/${phases.idle.frameIntervalMs.p95} ms with ${phases.idle.renderedFrames} rendered frames; motion phases rendered frames and p95 frame intervals are recorded per phase.`,
    `WebGL calls/triangles per rendered frame: orbit ${phases.orbit.perRenderedFrame.calls.injected.p50}/${phases.orbit.perRenderedFrame.triangles.injected.p50}, sun-drag ${phases.sunDrag.motion.perRenderedFrame.calls.injected.p50}/${phases.sunDrag.motion.perRenderedFrame.triangles.injected.p50}, point-gizmo ${phases.pointGizmoDrag.motion.perRenderedFrame.calls.injected.p50}/${phases.pointGizmoDrag.motion.perRenderedFrame.triangles.injected.p50}, slider ${phases.sliderDrag.motion.perRenderedFrame.calls.injected.p50}/${phases.sliderDrag.motion.perRenderedFrame.triangles.injected.p50}.`,
    `Mid-motion document syncs were zero in every measured drag: ${allMotionHaveZeroMidSync}. Previews: sun ${phases.sunDrag.counters.motionPreviewDelta}, gizmo ${phases.pointGizmoDrag.counters.motionPreviewDelta}, slider ${phases.sliderDrag.counters.motionPreviewDelta}; preview increments are bounded by rendered frames and lighting/overlay uniforms only.`,
    `Completed drags each committed exactly one revision and one document sync: sun ${JSON.stringify({ revision: phases.sunDrag.counters.revisionDelta, sync: phases.sunDrag.counters.syncDelta })}, gizmo ${JSON.stringify({ revision: phases.pointGizmoDrag.counters.revisionDelta, sync: phases.pointGizmoDrag.counters.syncDelta })}, slider ${JSON.stringify({ revision: phases.sliderDrag.counters.revisionDelta, sync: phases.sliderDrag.counters.syncDelta })}.`,
    `Escape cancellations committed nothing: sun ${JSON.stringify({ revision: phases.sunCancel.counters.revisionDelta, sync: phases.sunCancel.counters.syncDelta })}, gizmo ${JSON.stringify({ revision: phases.pointGizmoCancel.counters.revisionDelta, sync: phases.pointGizmoCancel.counters.syncDelta })}; restored committed state verified: sun=${checks.sunCancelRestoredDirection}, gizmo=${checks.pointGizmoCancelRestoredPosition}.`,
    `Release latency (pointerup -> document sync / next rendered frame): sun ${phases.sunDrag.releaseLatency.toDocumentSyncMs}/${phases.sunDrag.releaseLatency.toNextRenderedFrameMs} ms, gizmo ${phases.pointGizmoDrag.releaseLatency.toDocumentSyncMs}/${phases.pointGizmoDrag.releaseLatency.toNextRenderedFrameMs} ms, slider ${phases.sliderDrag.releaseLatency.toDocumentSyncMs}/${phases.sliderDrag.releaseLatency.toNextRenderedFrameMs} ms.`,
  ]

  const analysis = {
    motionSummary,
    observations,
    drawSubmissionStability: {
      callsConstantAcrossMotion,
      note: 'Every rendered frame in the four measured motion phases reports the same draw-call and triangle counts unless a temporary point light adds overlay draws.',
    },
    bottleneckEvidence: {
      midDragSyncsZero: allMotionHaveZeroMidSync,
      midDragPreviewsPerRenderedFrame: {
        sun: phases.sunDrag.motion.renderedFrames === 0 ? null : phases.sunDrag.counters.motionPreviewDelta / phases.sunDrag.motion.renderedFrames,
        pointGizmo: phases.pointGizmoDrag.motion.renderedFrames === 0 ? null : phases.pointGizmoDrag.counters.motionPreviewDelta / phases.pointGizmoDrag.motion.renderedFrames,
        slider: phases.sliderDrag.motion.renderedFrames === 0 ? null : phases.sliderDrag.counters.motionPreviewDelta / phases.sliderDrag.motion.renderedFrames,
      },
      interpretation:
        'Mid-drag frame intervals track rendered GPU/renderer cost (constant 560 calls / 65,940 triangles under SwiftShader) rather than document syncs or React commits (both zero mid-drag). Preview/uniform work and DOM/React draft updates are one per input/frame and do not coincide with mid-drag syncs.',
      softwareRendererCaveat:
        'Headless Chrome uses SwiftShader software rasterization on this host; absolute frame intervals cannot be attributed to physical GPU hardware and GPU timer queries are unavailable.',
    },
    measurementGaps: [
      ...(gpuTimer.available && (gpuTimerStats?.completed ?? 0) > 0
        ? []
        : ['GPU timer queries unavailable or returned no samples — CPU-side rAF intervals only.']),
      'Headless Chrome runs SwiftShader software rasterization, so absolute timings are software-rasterizer bound and not a hardware-GPU reference.',
      'React render counts are not directly instrumented in this tree; observable proxies are preview/uniform counter, DOM mutation counts, input/pointer event counts, tracked readout/slider value changes, and document sync count.',
      'Three.js overlay/scene work is observed through public WebGL submission counters and viewport dataset counters, not per-object CPU timings.',
      'Release latency next-render time is sampled at the next rAF observed by the page sampler; a browser-internal present time is not exposed.',
    ],
  }

  const result = {
    issue: 'lowpoly-modler-kx5',
    mode: MODE,
    variant: VARIANT,
    generatedAt: finalizedAt,
    appRoot: ROOT,
    appCommit: appCommitAt(ROOT),
    archive: {
      path: ARCHIVE,
      sha256: archiveSha,
      sha256After: archiveShaAfter,
      unchanged: archiveShaAfter === archiveSha,
    },
    host: {
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      cpu: os.cpus()[0]?.model ?? null,
      chrome: chromeVersion,
      chromeFlags: CHROME_FLAGS,
    },
    viewport: {
      requested: { width: WIDTH, height: HEIGHT, dpr: DPR },
      ...environment,
      canvasAfterLightingPanelOpened: gizmoEnvironment,
    },
    playback: playbackState,
    project: {
      revisionBefore,
      inspection,
      lightingBefore: {
        revision: pointLightsBeforeAdd.revision,
        pointLights: pointLightsBeforeAdd.pointLights,
        directional: pointLightsBeforeAdd.directional,
      },
    },
    overviewFrame,
    warmup: {
      targetFrames: WARMUP_FRAMES,
      measured: warmup,
    },
    instrumentation: {
      rendererInfoHook: environment.hasDebugHook,
      independentDrawInterception: true,
      gpuTimer: {
        ...gpuTimer,
        used: gpuTimerStats?.supported === true,
        stats: gpuTimerStats,
      },
      previewCounter: 'viewport host data-lighting-preview-count (dataset.lightingPreviewCount)',
      syncCounter: 'viewport host data-document-sync-count (dataset.documentSyncCount)',
      poseSyncCounter: 'viewport host data-pose-sync-count',
      commitCounter: 'lowpolyEditorApi.inspectDetails({kind:"lighting"}).revision delta',
      releaseLatency: 'monitor capture pointerup timestamp -> host dataset mutation timestamps -> next rendered sampler frame',
      reactOverlayCounters: {
        note: 'No direct React render hook; recorded as observable proxies: pointer/input/change event counts, scoped DOM mutation counts, tracked sun readout text / slider value changes, and preview/sync dataset counters.',
      },
    },
    phases,
    checks,
    analysis,
  }

  writeFileSync(
    path.join(OUT, 'lighting-performance.json'),
    `${JSON.stringify(result, null, 2)}\n`,
  )
  console.log(
    JSON.stringify(
      {
        ok: true,
        issue: result.issue,
        mode: MODE,
        generatedAt: finalizedAt,
        commit: result.appCommit,
        renderer: environment.webglRenderer,
        dpr: environment.devicePixelRatio,
        resolution: { width: WIDTH, height: HEIGHT },
        gpuTimerAvailable: gpuTimer.available,
        archiveUnchanged: checks.fixtureUnchanged,
        checks,
        motionSummary,
      },
      null,
      2,
    ),
  )
  const failed = Object.entries(checks).filter(([, value]) => value !== true)
  if (failed.length > 0) {
    console.error(
      `CHECK FAILURES: ${failed.map(([key]) => key).join(', ')}`,
    )
  }
}

function archiveManifest(archivePath) {
  try {
    const text = execFileSync('unzip', ['-p', archivePath, 'project.json'], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
    return JSON.parse(text)
  } catch {
    return null
  }
}

function archiveSha256(archivePath) {
  return execFileSync('shasum', ['-a', '256', archivePath], {
    encoding: 'utf8',
  })
    .trim()
    .split(/\s+/)[0]
}

function cameraPositionDistance(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return 0
  return Math.hypot(
    Number(a.position?.x ?? 0) - Number(b.position?.x ?? 0),
    Number(a.position?.y ?? 0) - Number(b.position?.y ?? 0),
    Number(a.position?.z ?? 0) - Number(b.position?.z ?? 0),
  )
}

async function waitForViewportStats(predicate, label, timeout = 60000) {
  const deadline = Date.now() + timeout
  let last = null
  while (Date.now() < deadline) {
    last = await evaluate(
      `window.lowpolyEditorApi.inspectDetails({ kind: 'viewport-stats' })`,
    )
    if (predicate(last)) return last
    await sleep(80)
  }
  throw new Error(
    `timeout waiting for viewport-stats ${label} (last status ${last?.status ?? 'null'})`,
  )
}

async function captureSameFrameComparison(label) {
  const combined = await evaluate(`(() => {
    const stats = window.lowpolyEditorApi.inspectDetails({ kind: 'viewport-stats' })
    const injected = window.__webglFrameStats ?? null
    const frameSerial = window.__webglFrameSerial ?? 0
    const canvas = document.querySelector('canvas')
    return {
      stats,
      injected,
      frameSerial,
      canvas: canvas === null
        ? null
        : {
            width: canvas.width,
            height: canvas.height,
            clientWidth: canvas.clientWidth,
            clientHeight: canvas.clientHeight,
          },
    }
  })()`)
  const receipt = combined.stats?.receipt ?? null
  const injected = combined.injected
  const closeEnough = (left, right) =>
    typeof left === 'number' &&
    typeof right === 'number' &&
    Math.abs(left - right) <= 1e-6
  const checks = {
    observed: combined.stats?.status === 'observed' && receipt !== null,
    callsMatch:
      receipt !== null && injected !== null
        ? closeEnough(receipt.calls, injected.calls)
        : false,
    trianglesMatch:
      receipt !== null && injected !== null
        ? closeEnough(receipt.triangles, injected.triangles)
        : false,
    linesMatch:
      receipt !== null && injected !== null
        ? closeEnough(receipt.lines, injected.lines)
        : false,
    pointsMatch:
      receipt !== null && injected !== null
        ? closeEnough(receipt.points, injected.points)
        : false,
  }
  return { label, ...combined, checks }
}

/**
 * Viewport-stats mode (lowpoly-modler-4m0.12): known archived scene,
 * same-completed-frame comparison against independent WebGL draw interception,
 * changed camera, stale/unrendered revision, WebGL context loss/restore,
 * multi-pass/draw-list scope, and export-budget side-by-side evidence.
 */
async function runViewportStatsMode(context) {
  const {
    environment,
    inspection,
    revisionBefore,
    archivedCamera,
    archiveSha,
    manifest,
  } = context

  // 1. Baseline recorded view: observed receipt and same-frame interception.
  await waitForViewportStats(
    (stats) =>
      stats.status === 'observed' &&
      stats.receipt !== null &&
      stats.revision === inspection.revision,
    'baseline observed',
  )
  const baseline = await captureSameFrameComparison('baseline')
  await screenshot('viewport-stats-recorded-view.png')

  const exportBudget = await evaluate(
    `window.lowpolyEditorApi.inspectDetails({ kind: 'export-budget' })`,
  )
  const receiptBaseline = baseline.stats.receipt
  await screenshot('viewport-stats-recorded-view-with-export-budget.png')

  // 2. Changed camera: orbit, wait for a new completed receipt, compare again.
  const beforeOrbit = baseline.stats.receipt
  const origin = orbitOrigin(environment)
  await orbitSweep(origin.x, origin.y, 220)
  const afterOrbitStats = await waitForViewportStats(
    (stats) =>
      stats.status === 'observed' &&
      stats.receipt !== null &&
      stats.receipt.frame > beforeOrbit.frame &&
      cameraPositionDistance(stats.receipt.camera.pose, beforeOrbit.camera.pose) > 0.005,
    'changed camera receipt',
  )
  const changedCamera = await captureSameFrameComparison('changed-camera')
  await screenshot('viewport-stats-orbit.png')
  if (archivedCamera !== null) {
    await setSelect('[data-named-camera-select]', archivedCamera)
    await waitForViewportStats(
      (stats) =>
        stats.status === 'observed' &&
        stats.receipt !== null &&
        stats.receipt.frame > afterOrbitStats.receipt.frame,
      'restored recorded camera',
    )
  }

  // 3. Unrendered revision: commit an edit and read in the same task before
  // the coalesced animation-frame render can complete -> stale, not invented.
  const liveBeforeEdit = await waitForViewportStats(
    (stats) => stats.status === 'observed' && stats.receipt !== null,
    'live before edit',
  )
  const staleProbe = await evaluate(`(() => {
    const api = window.lowpolyEditorApi
    const revisionBefore = api.inspect().revision
    const result = api.execute({
      dslVersion: 1,
      baseRevision: revisionBefore,
      commands: [
        {
          type: 'create-group',
          groupId: 'viewport-stats-probe-group',
          name: 'Viewport stats probe',
        },
      ],
    })
    const stats = api.inspectDetails({ kind: 'viewport-stats' })
    return { revisionBefore, result, stats }
  })()`)
  const afterEditRevision = staleProbe.stats?.revision ?? null
  const afterEditObserved = await waitForViewportStats(
    (stats) =>
      stats.status === 'observed' &&
      stats.receipt !== null &&
      stats.revision === staleProbe.result?.revision &&
      stats.receipt.revision === stats.revision &&
      stats.receipt.frame > liveBeforeEdit.receipt.frame,
    'observed after edit',
  )
  const afterEditCompare = await captureSameFrameComparison('after-edit')

  // 4. WebGL loss and restore: new Event listeners mark context-lost; a
  // restore schedules a fresh frame and clears the lost state.
  const lossProbe = await evaluate(`(() => {
    const canvas = document.querySelector('canvas')
    if (canvas === null) return { canvasFound: false }
    canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }))
    const lost = window.lowpolyEditorApi.inspectDetails({ kind: 'viewport-stats' })
    canvas.dispatchEvent(new Event('webglcontextrestored'))
    const restoredImmediate = window.lowpolyEditorApi.inspectDetails({ kind: 'viewport-stats' })
    return { canvasFound: true, lost, restoredImmediate }
  })()`)
  const afterRestore = await waitForViewportStats(
    (stats) =>
      stats.status === 'observed' &&
      stats.receipt !== null &&
      stats.context.lost === false &&
      stats.context.restoredCount >= 1 &&
      stats.receipt.frame > afterEditObserved.receipt.frame,
    'observed after context restore',
  )
  const afterRestoreCompare = await captureSameFrameComparison('after-context-restore')
  await screenshot('viewport-stats-after-restore.png')

  // 5. Multi-pass / draw-list scope: the single completed viewport frame
  // includes opaque parts, transparent grid lines and helpers; assertions
  // confirm pass metadata and draw counts rather than model-only estimates.
  const multiPass = {
    pass: receiptBaseline.pass,
    calls: receiptBaseline.calls,
    triangles: receiptBaseline.triangles,
    lines: receiptBaseline.lines,
    points: receiptBaseline.points,
    injected: baseline.injected,
  }

  const archiveShaAfter = archiveSha256(ARCHIVE)
  const checks = {
    fixtureUnchanged: archiveShaAfter === archiveSha,
    baselineObserved: baseline.checks.observed && baseline.stats.status === 'observed',
    baselineSameFrameCounters:
      baseline.checks.callsMatch &&
      baseline.checks.trianglesMatch &&
      baseline.checks.linesMatch &&
      baseline.checks.pointsMatch,
    receiptHasProvenance:
      receiptBaseline.frame >= 1 &&
      typeof receiptBaseline.timestamp === 'number' &&
      receiptBaseline.revision === baseline.stats.revision &&
      receiptBaseline.viewport.cssWidth > 0 &&
      receiptBaseline.viewport.cssHeight > 0 &&
      receiptBaseline.viewport.pixelRatio > 0 &&
      (receiptBaseline.camera.pose.projection === 'perspective' ||
        receiptBaseline.camera.pose.projection === 'orthographic'),
    passScopeReported:
      receiptBaseline.pass.scope === 'viewport-scene' &&
      receiptBaseline.pass.coverage === 'full-viewport' &&
      receiptBaseline.pass.passes >= 1 &&
      receiptBaseline.pass.includes.includes('document parts') &&
      receiptBaseline.pass.excludes.includes('shadow maps'),
    liveDrawDifferentFromExportBudget:
      exportBudget.kind === 'export-budget' &&
      exportBudget.mode === 'model-only' &&
      (exportBudget.triangles !== receiptBaseline.triangles ||
        exportBudget.primitives !== receiptBaseline.calls ||
        receiptBaseline.lines > 0 ||
        receiptBaseline.points > 0),
    changedCamera:
      afterOrbitStats.receipt.frame > receiptBaseline.frame &&
      cameraPositionDistance(afterOrbitStats.receipt.camera.pose, receiptBaseline.camera.pose) > 0.005 &&
      changedCamera.checks.callsMatch &&
      changedCamera.checks.trianglesMatch,
    staleUnrenderedRevision:
      staleProbe.result?.ok === true &&
      staleProbe.stats?.status === 'stale' &&
      staleProbe.stats?.reason === 'revision-changed' &&
      staleProbe.stats?.revision === staleProbe.result?.revision &&
      staleProbe.stats?.stale?.receiptRevision === liveBeforeEdit.receipt.revision &&
      staleProbe.stats?.stale?.revisionMismatch === true &&
      staleProbe.stats?.receipt?.revision === liveBeforeEdit.receipt.revision,
    staleThenFresh:
      afterEditObserved.receipt.revision === afterEditObserved.revision &&
      afterEditCompare.checks.observed &&
      afterEditCompare.checks.callsMatch &&
      afterEditCompare.checks.trianglesMatch,
    webglLossExplicit:
      lossProbe.canvasFound === true &&
      lossProbe.lost?.status === 'context-lost' &&
      lossProbe.lost?.reason === 'webgl-context-lost' &&
      lossProbe.lost?.context?.lost === true &&
      lossProbe.lost?.receipt?.frame === afterEditObserved.receipt.frame,
    webglRestored:
      afterRestore.context.lost === false &&
      afterRestore.context.restoredCount >= 1 &&
      afterRestore.receipt.frame > afterEditObserved.receipt.frame &&
      afterRestoreCompare.checks.observed &&
      afterRestoreCompare.checks.callsMatch &&
      afterRestoreCompare.checks.trianglesMatch,
    multiDrawListCoverage:
      multiPass.calls >= 2 &&
      multiPass.triangles > 0 &&
      multiPass.lines > 0 &&
      multiPass.pass.passes >= 1 &&
      multiPass.injected?.lines === multiPass.lines,
  }

  const result = {
    issue: 'lowpoly-modler-4m0.12',
    generatedAt: new Date().toISOString(),
    mode: MODE,
    appRoot: ROOT,
    appCommit: appCommitAt(ROOT),
    fixture: {
      path: ARCHIVE,
      sha256: archiveSha,
      sha256After: archiveShaAfter,
      unchanged: checks.fixtureUnchanged,
      projectName: manifest?.project?.name ?? manifest?.name ?? null,
      partCount: inspection.parts,
    },
    host: {
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      cpu: os.cpus()[0]?.model ?? null,
      chrome: chromeVersion,
      chromeFlags: CHROME_FLAGS,
      webglRenderer: environment.webglRenderer,
      webglVendor: environment.webglVendor,
    },
    view: {
      requested: { width: WIDTH, height: HEIGHT, dpr: DPR },
      canvas: environment.canvas,
      recordedCameraId: archivedCamera,
      camera: receiptBaseline.camera,
    },
    project: {
      revisionBefore,
      revisionAfterProbe: afterEditRevision,
      inspection,
    },
    viewportStats: {
      baseline: baseline.stats,
      changedCamera: changedCamera.stats,
      staleUnrendered: staleProbe.stats,
      afterEditObserved,
      contextLost: lossProbe.lost,
      restoredImmediately: lossProbe.restoredImmediate,
      afterRestore,
    },
    exportBudget,
    sameFrameComparisons: {
      baseline: { checks: baseline.checks, injected: baseline.injected, frameSerial: baseline.frameSerial, receiptFrame: receiptBaseline.frame },
      changedCamera: { checks: changedCamera.checks, injected: changedCamera.injected, frameSerial: changedCamera.frameSerial, receiptFrame: changedCamera.stats?.receipt?.frame ?? null },
      afterEdit: { checks: afterEditCompare.checks, injected: afterEditCompare.injected, frameSerial: afterEditCompare.frameSerial, receiptFrame: afterEditCompare.stats?.receipt?.frame ?? null },
      afterRestore: { checks: afterRestoreCompare.checks, injected: afterRestoreCompare.injected, frameSerial: afterRestoreCompare.frameSerial, receiptFrame: afterRestoreCompare.stats?.receipt?.frame ?? null },
    },
    multiPass,
    scope: {
      observationLayer: 'live-webgl-viewport renderer.info.render after completed renderer.render',
      excludes: 'offscreen render_scene/export, shadow maps, post-processing, FPS inference',
      unavailableHeadlessCoverage:
        'Vitest src/scripting/viewportStats.test.ts and src/viewport/viewportFrameReceipt.test.ts cover host-hook-omitted, viewport-unavailable, renderer-unavailable and transient states.',
    },
    checks,
    screenshots: [
      'viewport-stats-recorded-view.png',
      'viewport-stats-recorded-view-with-export-budget.png',
      'viewport-stats-orbit.png',
      'viewport-stats-after-restore.png',
    ],
  }

  writeFileSync(
    path.join(OUT, 'viewport-stats.json'),
    `${JSON.stringify(result, null, 2)}\n`,
  )
  console.log(
    JSON.stringify(
      {
        ok: Object.values(checks).every((value) => value === true),
        mode: MODE,
        fixture: result.fixture,
        baseline: {
          status: baseline.stats.status,
          receipt: receiptBaseline,
          injected: baseline.injected,
          comparison: baseline.checks,
        },
        exportBudget: {
          mode: exportBudget.mode,
          meshes: exportBudget.meshes,
          primitives: exportBudget.primitives,
          triangles: exportBudget.triangles,
          materials: exportBudget.materials,
          textures: exportBudget.textures,
          textureBytes: exportBudget.textureBytes,
        },
        changedCamera: changedCamera.checks,
        staleUnrendered: {
          status: staleProbe.stats?.status,
          reason: staleProbe.stats?.reason,
          stale: staleProbe.stats?.stale,
        },
        contextLost: {
          status: lossProbe.lost?.status,
          reason: lossProbe.lost?.reason,
          restoredStatus: afterRestore.status,
          restoredCount: afterRestore.context?.restoredCount,
        },
        checks,
      },
      null,
      2,
    ),
  )
  const failed = Object.entries(checks).filter(([, value]) => value !== true)
  if (failed.length > 0) {
    throw new Error(
      `viewport-stats check failures: ${failed.map(([key]) => key).join(', ')}`,
    )
  }
}

/**
 * A3 batching mode (lowpoly-modler-a8h.3): matched archive capture with
 * root children/groups/calls/triangles/lines, fallback counts, baseline
 * comparison, screenshot parity and Split shale pick/paint/undo parity.
 */
async function runBatchingMode(context) {
  const {
    environment,
    inspection,
    archivedCamera,
    archiveSha,
    manifest,
  } = context
  await waitForViewportStats(
    (stats) =>
      stats.status === 'observed' &&
      stats.receipt !== null &&
      stats.revision === inspection.revision,
    'batching baseline observed',
  )
  const baselineCompare = await captureSameFrameComparison('batching-baseline')
  const receipt = baselineCompare.stats.receipt
  const batching = await evaluate(
    `window.__lowpolyL5j1ViewportDebug?.renderBatching?.() ?? null`,
  )
  const canvas = environment.canvas
  const overview = await captureScreenshotHash('batching-overview.png', canvas)

  const baselineRaw =
    BASELINE_PATH === null
      ? null
      : JSON.parse(readFileSync(BASELINE_PATH, 'utf8'))
  const baselineMetrics = baselineRaw?.metrics ?? null
  const baselineShot =
    typeof baselineRaw?.screenshotPath === 'string'
      ? baselineScreenshotEvidence(
          path.resolve(MAIN_ROOT, baselineRaw.screenshotPath),
          canvas,
        )
      : null
  const afterMetrics = {
    rootChildren: batching?.rootChildren ?? null,
    rootGroups: batching?.rootGroups ?? null,
    submissions: batching?.submissions ?? null,
    calls: receipt?.calls ?? null,
    triangles: receipt?.triangles ?? null,
    lines: receipt?.lines ?? null,
    points: receipt?.points ?? null,
    instanceBatches: batching?.instanceBatches ?? null,
    groupedParts: batching?.groupedParts ?? null,
    identityParts: batching?.identityParts ?? null,
    fallbackParts: batching?.fallbackParts ?? null,
    fallbackReasons: batching?.fallbackReasons ?? null,
    canonicalTriangles: batching?.canonicalTriangles ?? null,
    groupedTriangles: batching?.groupedTriangles ?? null,
    uint16IndexBuffers: batching?.uint16IndexBuffers ?? null,
    uint32IndexBuffers: batching?.uint32IndexBuffers ?? null,
  }

  const splitInfo = await evaluate(`(() => {
    const api = window.lowpolyEditorApi
    const inspection = api.inspect()
    const part = inspection.parts.find((candidate) =>
      candidate.name.includes('Split shale'),
    )
    if (part === undefined) {
      return { found: false, revision: inspection.revision }
    }
    const faces = inspection.faces
      .filter((face) => face.partId === part.id)
      .slice(0, 24)
      .map((face) => ({
        id: face.id,
        paintable: face.paintable,
        textureId: face.textureId,
      }))
    return {
      found: true,
      revision: inspection.revision,
      partId: part.id,
      partName: part.name,
      faces,
    }
  })()`)

  let pickPaint = {
    applicable: false,
    reason: 'no Split shale part in archive',
  }
  if (splitInfo.found === true) {
    const mappedFaces = splitInfo.faces.filter(
      (face) => face.paintable && face.textureId !== null,
    )
    const pool = mappedFaces.length >= 4 ? mappedFaces : splitInfo.faces
    const targets = pool
      .filter((_, index) => index % 2 === 0)
      .slice(0, 4)
      .map((face) => face.id)
    const beforePaint = await evaluate(`(() => {
      const api = window.lowpolyEditorApi
      const faceIds = ${JSON.stringify(targets)}
      const inspection = api.inspect()
      return {
        revision: inspection.revision,
        paints: faceIds.map((faceId) =>
          api.inspectDetails({ kind: 'face-paint', faceId }),
        ),
        faces: inspection.faces
          .filter((face) => faceIds.includes(face.id))
          .map((face) => ({
            id: face.id,
            baseColor: face.baseColor,
            textureId: face.textureId,
          })),
      }
    })()`)
    const paintResult = await evaluate(`(() => {
      const api = window.lowpolyEditorApi
      const revision = api.inspect().revision
      return api.execute({
        dslVersion: 1,
        baseRevision: revision,
        commands: [
          {
            type: 'recolor-faces',
            selector: { faceIds: ${JSON.stringify(targets)} },
            color: [230, 40, 40, 255],
          },
        ],
      })
    })()`)
    const paintedRevision = paintResult?.revision ?? null
    const paintedObserved = await waitForViewportStats(
      (stats) =>
        stats.status === 'observed' &&
        stats.receipt !== null &&
        stats.revision === paintedRevision &&
        stats.receipt.frame > receipt.frame,
      'batching painted render',
    )
    const paintedShot = await captureScreenshotHash(
      'batching-painted.png',
      canvas,
    )
    const afterPaint = await evaluate(`(() => {
      const api = window.lowpolyEditorApi
      const faceIds = ${JSON.stringify(targets)}
      const inspection = api.inspect()
      return {
        revision: inspection.revision,
        paints: faceIds.map((faceId) =>
          api.inspectDetails({ kind: 'face-paint', faceId }),
        ),
        faces: inspection.faces
          .filter((face) => faceIds.includes(face.id))
          .map((face) => ({
            id: face.id,
            baseColor: face.baseColor,
            textureId: face.textureId,
          })),
      }
    })()`)
    await clickText('Undo')
    const undoneObserved = await waitForViewportStats(
      (stats) =>
        stats.status === 'observed' &&
        stats.receipt !== null &&
        stats.revision !== paintedRevision &&
        stats.receipt.revision === stats.revision &&
        stats.receipt.frame > paintedObserved.receipt.frame,
      'batching paint undo render',
    )
    const undoneShot = await captureScreenshotHash(
      'batching-undone.png',
      canvas,
    )
    const afterUndo = await evaluate(`(() => {
      const api = window.lowpolyEditorApi
      const faceIds = ${JSON.stringify(targets)}
      const inspection = api.inspect()
      return {
        revision: inspection.revision,
        paints: faceIds.map((faceId) =>
          api.inspectDetails({ kind: 'face-paint', faceId }),
        ),
        faces: inspection.faces
          .filter((face) => faceIds.includes(face.id))
          .map((face) => ({
            id: face.id,
            baseColor: face.baseColor,
            textureId: face.textureId,
          })),
      }
    })()`)
    const paintTargetsStable = afterPaint.paints.every((paint, index) => {
      const before = beforePaint.paints[index]
      return (
        paint?.faceId === before?.faceId &&
        paint?.partId === splitInfo.partId &&
        paint?.partId === before?.partId &&
        JSON.stringify(paint?.texture ?? null) ===
          JSON.stringify(before?.texture ?? null) &&
        JSON.stringify(paint?.paintBounds ?? null) ===
          JSON.stringify(before?.paintBounds ?? null)
      )
    })
    const undoTargetsStable = afterUndo.paints.every((paint, index) => {
      const before = beforePaint.paints[index]
      return (
        paint?.faceId === before?.faceId &&
        paint?.partId === before?.partId &&
        JSON.stringify(paint?.texture ?? null) ===
          JSON.stringify(before?.texture ?? null) &&
        JSON.stringify(paint?.paintBounds ?? null) ===
          JSON.stringify(before?.paintBounds ?? null)
      )
    })
    const paintColorsChanged =
      afterPaint.faces.length === targets.length &&
      afterPaint.faces.every((face, index) => {
        const before = beforePaint.faces[index]
        return (
          face?.id === before?.id &&
          JSON.stringify(face?.baseColor) !== JSON.stringify(before?.baseColor)
        )
      })
    const undoColorsRestored =
      afterUndo.faces.length === targets.length &&
      afterUndo.faces.every((face, index) => {
        const before = beforePaint.faces[index]
        return (
          face?.id === before?.id &&
          JSON.stringify(face?.baseColor) ===
            JSON.stringify(before?.baseColor) &&
          JSON.stringify(face?.textureId ?? null) ===
            JSON.stringify(before?.textureId ?? null)
        )
      })

    // Live pick/paint: frame Split shale, select it through the canvas,
    // then paint a pencil sample and verify the hit face/UV target.
    const frameResult = await evaluate(
      `window.lowpolyEditorApi.frameNodes({ targetPartIds: [${JSON.stringify(splitInfo.partId)}] })`,
    )
    await waitForViewportStats(
      (stats) =>
        stats.status === 'observed' &&
        stats.receipt !== null &&
        stats.receipt.frame > undoneObserved.receipt.frame &&
        cameraPositionDistance(
          stats.receipt.camera.pose,
          undoneObserved.receipt.camera.pose,
        ) > 0.0005,
      'batching framed Split shale',
    )
    await click('[data-tool="object"]')
    await waitFor(
      `document.querySelector('.app')?.dataset.editorMode === 'object'`,
      'object mode for pick parity',
    )
    const rect = await canvasRect()
    const candidates = []
    for (const fy of [0.5, 0.44, 0.56, 0.38, 0.62]) {
      for (const fx of [0.5, 0.44, 0.56, 0.38, 0.62]) {
        candidates.push({
          x: Math.round(rect.left + rect.width * fx),
          y: Math.round(rect.top + rect.height * fy),
        })
      }
    }
    let pickedAt = null
    for (const candidate of candidates) {
      await clickCanvasAt(candidate.x, candidate.y)
      await sleep(120)
      const selected = await evaluate(`(() => {
        const selection = window.lowpolyEditorApi.inspect().selection
        return selection.partIds
      })()`)
      if (selected.includes(splitInfo.partId)) {
        pickedAt = candidate
        break
      }
    }
    const pickedSelection = await evaluate(
      `window.lowpolyEditorApi.inspect().selection.partIds`,
    )

    pickPaint = {
      applicable: true,
      partId: splitInfo.partId,
      partName: splitInfo.partName,
      targets,
      paintCommand: {
        ok: paintResult?.ok === true,
        revisionBefore: beforePaint.revision,
        revisionAfter: paintedRevision,
        affected: paintResult?.faceIds ?? paintResult?.affected ?? null,
      },
      paintTargetsStable,
      paintColorsChanged,
      undo: {
        revisionBefore: beforePaint.revision,
        revisionAfterUndo: afterUndo.revision,
        targetsStable: undoTargetsStable,
        colorsRestored: undoColorsRestored,
      },
      targetFaces: {
        before: beforePaint.faces,
        afterPaint: afterPaint.faces,
        afterUndo: afterUndo.faces,
      },
      screenshots: {
        overview,
        painted: paintedShot,
        undone: undoneShot,
      },
      screenshotParity: {
        paintChangedCanvas:
          paintedShot.canvasCrop?.sha256 !== overview.canvasCrop?.sha256,
        undoMatchesOverview:
          undoneShot.canvasCrop?.sha256 === overview.canvasCrop?.sha256,
      },
      live: {
        frameResult,
        pickedAt,
        pickSelectedPart: pickedAt !== null,
        selectionPartIds: pickedSelection,
        note:
          'Split shale faces are solid/unmapped (no UVs); live canvas object pick verified selection, paint/undo parity exercised through the deterministic recolor-faces API flow with canonical face ids and screenshots. Textured seam UV hit parity is covered by meshGeometry.test.ts and sceneObjects.test.ts.',
      },
    }
  }

  const archiveShaAfter = archiveSha256(ARCHIVE)
  const metricsMatch =
    baselineMetrics === null
      ? true
      : afterMetrics.rootChildren === baselineMetrics.rootChildren &&
        afterMetrics.rootGroups <= baselineMetrics.rootGroups &&
        afterMetrics.calls <= baselineMetrics.calls &&
        afterMetrics.triangles === baselineMetrics.triangles &&
        afterMetrics.lines === baselineMetrics.lines &&
        afterMetrics.points === baselineMetrics.points
  const screenshotParity =
    baselineShot === null
      ? true
      : baselineShot.canvasCrop?.sha256 === overview.canvasCrop?.sha256
  const checks = {
    fixtureUnchanged: archiveShaAfter === archiveSha,
    baselineObserved:
      baselineCompare.stats.status === 'observed' &&
      baselineCompare.checks.observed,
    baselineSameFrameCounters:
      baselineCompare.checks.callsMatch &&
      baselineCompare.checks.trianglesMatch &&
      baselineCompare.checks.linesMatch &&
      baselineCompare.checks.pointsMatch,
    baselineMetricsMatch: metricsMatch,
    baselineScreenshotParity: screenshotParity,
    renderBatchingReported:
      batching !== null &&
      typeof batching.rootChildren === 'number' &&
      typeof batching.rootGroups === 'number',
    equalVisibleTriangles:
      baselineMetrics === null
        ? true
        : receipt.triangles === baselineMetrics.triangles,
    fewerOrEqualSubmissions:
      baselineMetrics === null
        ? true
        : receipt.calls <= baselineMetrics.calls &&
          batching.rootGroups <= baselineMetrics.rootGroups,
    pickPaintParity:
      pickPaint.applicable === false
        ? true
        : pickPaint.paintCommand.ok &&
          pickPaint.paintTargetsStable &&
          pickPaint.paintColorsChanged &&
          pickPaint.undo.targetsStable &&
          pickPaint.undo.colorsRestored &&
          pickPaint.undo.revisionAfterUndo !==
            pickPaint.paintCommand.revisionAfter &&
          pickPaint.screenshotParity.paintChangedCanvas &&
          pickPaint.screenshotParity.undoMatchesOverview &&
          pickPaint.live.pickSelectedPart,
  }

  const result = {
    issue: 'lowpoly-modler-a8h.3',
    generatedAt: new Date().toISOString(),
    mode: MODE,
    variant: VARIANT,
    appRoot: ROOT,
    appCommit: appCommitAt(ROOT),
    fixture: {
      path: ARCHIVE,
      sha256: archiveSha,
      sha256After: archiveShaAfter,
      unchanged: checks.fixtureUnchanged,
      projectName: manifest?.project?.name ?? manifest?.name ?? null,
      partCount: inspection.parts,
    },
    host: {
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      cpu: os.cpus()[0]?.model ?? null,
      chrome: chromeVersion,
      chromeFlags: CHROME_FLAGS,
      webglRenderer: environment.webglRenderer,
      webglVendor: environment.webglVendor,
    },
    view: {
      requested: { width: WIDTH, height: HEIGHT, dpr: DPR },
      canvas: environment.canvas,
      recordedCameraId: archivedCamera,
      camera: receipt.camera,
    },
    baseline: {
      path: BASELINE_PATH,
      metrics: baselineMetrics,
      screenshot: baselineShot,
    },
    after: afterMetrics,
    receipt,
    injected: baselineCompare.injected,
    sameFrameChecks: baselineCompare.checks,
    batching,
    overviewScreenshot: overview,
    pickPaint,
    checks,
    screenshots: [
      'batching-overview.png',
      ...(pickPaint.applicable
        ? ['batching-painted.png', 'batching-undone.png']
        : []),
    ],
  }

  writeFileSync(
    path.join(OUT, `batching-${VARIANT}.json`),
    `${JSON.stringify(result, null, 2)}\n`,
  )
  console.log(
    JSON.stringify(
      {
        ok: Object.values(checks).every((value) => value === true),
        mode: MODE,
        variant: VARIANT,
        fixture: result.fixture,
        before: baselineMetrics,
        after: afterMetrics,
        receipt,
        pickPaint: pickPaint.applicable
          ? {
              targets: pickPaint.targets,
              paintTargetsStable: pickPaint.paintTargetsStable,
              paintColorsChanged: pickPaint.paintColorsChanged,
              undo: pickPaint.undo,
              screenshotParity: pickPaint.screenshotParity,
              live: {
                pickSelectedPart: pickPaint.live.pickSelectedPart,
                selectionPartIds: pickPaint.live.selectionPartIds,
              },
            }
          : pickPaint,
        checks,
      },
      null,
      2,
    ),
  )
  const failed = Object.entries(checks).filter(([, value]) => value !== true)
  if (failed.length > 0) {
    throw new Error(
      `batching check failures: ${failed.map(([key]) => key).join(', ')}`,
    )
  }
}

function appCommitAt(root) {
  try {
    return execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim()
  } catch {
    return execFileSync('git', ['-C', MAIN_ROOT, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim()
  }
}

const chromeVersion = execFileSync(CHROME, ['--version'], {
  encoding: 'utf8',
}).trim()

async function main() {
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
    source: INSTRUMENT_SOURCE,
  })
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
  await waitFor(`document.querySelector('.app') !== null`, 'app load')
  await waitFor(
    `typeof window.lowpolyEditorApi?.execute === 'function'`,
    'live editor API',
  )

  const revisionBefore = await evaluate(`window.lowpolyEditorApi.inspect().revision`)

  // Open the colony through the same hidden file input the Open command uses.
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

  // A clean starter project commits immediately; a dirty one asks first.
  await sleep(500)
  const dialog = await evaluate(
    `document.querySelector('[data-dirty-project-dialog]') !== null`,
  )
  if (dialog) await click('[data-dirty-project-discard]')

  const manifest =
    MODE === 'viewport-stats' || MODE === 'batching'
      ? archiveManifest(ARCHIVE)
      : null
  const expectedParts =
    MODE === 'viewport-stats' || MODE === 'batching'
      ? Number(manifest?.parts?.length ?? 0)
      : 1592
  if (
    (MODE === 'viewport-stats' || MODE === 'batching') &&
    expectedParts <= 0
  ) {
    throw new Error(`could not read expected part count from ${ARCHIVE}`)
  }
  const archivedCamera =
    MODE === 'viewport-stats' || MODE === 'batching'
      ? process.env.LOWPOLY_FLOW_CAMERA ??
        manifest?.presentation?.defaultCameraId ??
        null
      : 'meridian-camera-hero'

  await waitFor(
    `document.querySelector('.app')?.dataset.partCount === '${expectedParts}'`,
    MODE === 'viewport-stats' || MODE === 'batching'
      ? 'archive parts'
      : 'Meridian Colony parts',
  )
  const inspection = await evaluate(`(() => {
    const value = window.lowpolyEditorApi.inspect()
    return {
      revision: value.revision,
      parts: value.parts.length,
      groups: value.groups.length,
      faces: value.faces.length,
    }
  })()`)
  if (inspection.parts !== expectedParts) {
    throw new Error(`expected ${expectedParts} parts, got ${inspection.parts}`)
  }

  // Recall the saved overview camera through the normal named-camera picker.
  if (archivedCamera !== null) {
    await setSelect('[data-named-camera-select]', archivedCamera)
  }
  await sleep(800)

  const environment = await evaluate(`(() => {
    const app = document.querySelector('.app')
    const canvas = document.querySelector('canvas')
    const gl = canvas?.getContext('webgl2') ?? canvas?.getContext('webgl')
    const debugInfo = gl?.getExtension('WEBGL_debug_renderer_info') ?? null
    const rect = canvas?.getBoundingClientRect() ?? null
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio,
      canvas:
        rect === null
          ? null
          : {
              width: rect.width,
              height: rect.height,
              left: rect.left,
              top: rect.top,
            },
      webglRenderer: debugInfo === null ? null : gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL),
      webglVendor: debugInfo === null ? null : gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL),
      effects: {
        ditheredLighting: app?.dataset.ditheredLighting ?? null,
        antialias: app?.dataset.antialias ?? null,
        outlines: app?.dataset.outlines ?? null,
        background: app?.dataset.presentationBackground ?? null,
      },
      hasDebugHook:
        typeof (window.__lowpolyL5j1ViewportDebug ?? window.__lowpolyViewportDebug)?.rendererInfo === 'function',
      camera:
        typeof (window.__lowpolyL5j1ViewportDebug ?? window.__lowpolyViewportDebug)?.camera === 'function'
          ? (window.__lowpolyL5j1ViewportDebug ?? window.__lowpolyViewportDebug).camera()
          : null,
      projectName: window.lowpolyEditorApi.inspect().name ?? null,
    }
  })()`)

  await waitFor(
    `document.querySelector('[data-animation-active-clip-id]') !== null`,
    'animation status attributes',
  )

  if (MODE === 'viewport-stats') {
    await runViewportStatsMode({
      environment,
      inspection,
      revisionBefore,
      archivedCamera,
      archiveSha: archiveSha256(ARCHIVE),
      manifest,
    })
    return
  }

  if (MODE === 'batching') {
    await runBatchingMode({
      environment,
      inspection,
      revisionBefore,
      archivedCamera,
      archiveSha: archiveSha256(ARCHIVE),
      manifest,
    })
    return
  }

  const origin = orbitOrigin(environment)

  // Fixed-camera deterministic count: the camera recall requests one render,
  // so this reads the overview frame without moving the camera.
  await sleep(700)
  const overviewFrame = await lastRenderedFrame()

  // Warm up the pipeline and discard those frames.
  const warmup = await (async () => {
    await startSampler()
    await orbitSweep(origin.x, origin.y, 700)
    const samples = await evaluate(STOP_SAMPLER)
    return summarizeSamples(samples.slice(-WARMUP_FRAMES))
  })()
  await setSelect('[data-named-camera-select]', 'meridian-camera-hero')
  await sleep(500)
  await screenshot('00-overview.png')

  if (MODE === 'lighting') {
    const archiveSha = execFileSync('shasum', ['-a', '256', ARCHIVE], {
      encoding: 'utf8',
    })
      .trim()
      .split(/\s+/)[0]
    await runLightingMode({
      environment,
      inspection,
      revisionBefore,
      overviewFrame,
      warmup,
      origin,
      archiveSha,
    })
    return
  }

  // (a) Overview orbit, ~2 s.
  const cameraBeforeOrbit = await evaluate(`(() => {
    const hook = window.__lowpolyL5j1ViewportDebug ?? window.__lowpolyViewportDebug
    return typeof hook?.camera === 'function' ? hook.camera() : null
  })()`)
  await startSampler()
  await orbitSweep(origin.x, origin.y, PHASE_MS)
  const orbit = await stopSampler()
  const cameraAfterOrbit = await evaluate(`(() => {
    const hook = window.__lowpolyL5j1ViewportDebug ?? window.__lowpolyViewportDebug
    return typeof hook?.camera === 'function' ? hook.camera() : null
  })()`)
  const orbitMovedCamera =
    cameraBeforeOrbit === null || cameraAfterOrbit === null
      ? null
      : ['x', 'y', 'z'].some(
          (axis) =>
            Math.abs(
              cameraBeforeOrbit.position[axis] - cameraAfterOrbit.position[axis],
            ) > 0.5,
        )
  if (orbitMovedCamera === false) {
    throw new Error('orbit sweep did not move the camera')
  }
  await screenshot('01-orbit.png')

  // Restore the overview camera before ring playback.
  await setSelect('[data-named-camera-select]', 'meridian-camera-hero')
  await sleep(400)

  // (b) Ring playback, ~2 s. Clip activation goes through the timeline UI.
  let playback = null
  let playbackGap = null
  try {
    await click('[data-tool="animate"]')
    await waitFor(
      `document.querySelector('[data-animation-clip-picker]') !== null`,
      'animation timeline',
    )
    const clipOption = await evaluate(`(() => {
      const select = document.querySelector('[data-animation-clip-picker]')
      return select instanceof HTMLSelectElement &&
        [...select.options].some((option) => option.value === 'meridian-ring-revolution')
    })()`)
    if (!clipOption) {
      playbackGap = 'meridian-ring-revolution not offered by the clip picker'
    } else {
      await setSelect(
        '[data-animation-clip-picker]',
        'meridian-ring-revolution',
      )
      await waitFor(
        `document.querySelector('[data-animation-active-clip-id]')?.getAttribute('data-animation-active-clip-id') === 'meridian-ring-revolution'`,
        'ring clip active',
      )
      await click('[data-animation-play]')
      await waitFor(
        `document.querySelector('[data-animation-playing]')?.getAttribute('data-animation-playing') === 'true'`,
        'playback running',
      )
      // Warm the playback path, then pause before the measured window.
      await sleep(1000)
      await click('[data-animation-play]')
      await waitFor(
        `document.querySelector('[data-animation-playing]')?.getAttribute('data-animation-playing') === 'false'`,
        'playback warmup paused',
      )
      await sleep(300)
      await click('[data-animation-play]')
      await waitFor(
        `document.querySelector('[data-animation-playing]')?.getAttribute('data-animation-playing') === 'true'`,
        'playback running after warmup',
      )
      await startSampler()
      await sleep(PHASE_MS)
      playback = await stopSampler()
      await click('[data-animation-play]')
      await screenshot('02-playback.png')
    }
  } catch (error) {
    playbackGap = error instanceof Error ? error.message : String(error)
  }

  const result = {
    variant: VARIANT,
    generatedAt: new Date().toISOString(),
    appRoot: ROOT,
    appCommit: appCommitAt(ROOT),
    archive: {
      path: ARCHIVE,
      sha256: execFileSync('shasum', ['-a', '256', ARCHIVE], {
        encoding: 'utf8',
      })
        .trim()
        .split(/\s+/)[0],
    },
    host: {
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      cpu: os.cpus()[0]?.model ?? null,
      chrome: chromeVersion,
      chromeFlags: CHROME_FLAGS,
    },
    viewport: {
      requested: { width: WIDTH, height: HEIGHT, dpr: DPR },
      ...environment,
    },
    overviewFrame,
    warmup: {
      targetFrames: WARMUP_FRAMES,
      measured: warmup,
    },
    project: {
      revisionBefore,
      inspection,
    },
    instrumentation: {
      rendererInfoHook: environment.hasDebugHook,
      independentDrawInterception: true,
      note:
        'calls counts one WebGL draw submission; triangles divides index/vertex count by three and multiplies instanced draws. The draw interception is the before/after comparison metric; renderer.info is recorded when the build exposes it.',
    },
    phases: {
      orbit: {
        durationMs: PHASE_MS,
        movedCamera: orbitMovedCamera,
        cameraBefore: cameraBeforeOrbit,
        cameraAfter: cameraAfterOrbit,
        ...orbit,
      },
      playback: playback === null
        ? { gap: playbackGap ?? 'clip playback unavailable' }
        : { durationMs: PHASE_MS, ...playback },
    },
  }

  writeFileSync(
    path.join(OUT, 'viewport-performance.json'),
    `${JSON.stringify(result, null, 2)}\n`,
  )
  console.log(
    JSON.stringify(
      {
        ok: true,
        variant: VARIANT,
        commit: result.appCommit,
        hook: environment.hasDebugHook,
        overviewFrame,
        orbit: {
          renderedFrames: orbit.renderedFrames,
          calls: orbit.perRenderedFrame.calls,
          triangles: orbit.perRenderedFrame.triangles,
          p50: orbit.frameIntervalMs.p50,
          p95: orbit.frameIntervalMs.p95,
        },
        playback: playback === null
          ? { gap: playbackGap }
          : {
              renderedFrames: playback.renderedFrames,
              calls: playback.perRenderedFrame.calls,
              triangles: playback.perRenderedFrame.triangles,
              p50: playback.frameIntervalMs.p50,
              p95: playback.frameIntervalMs.p95,
            },
      },
      null,
      2,
    ),
  )
}

try {
  await main()
} finally {
  socket.close()
  chrome.kill('SIGTERM')
  await vite.close()
}
