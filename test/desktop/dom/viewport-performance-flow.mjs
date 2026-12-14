/**
 * Real-app viewport performance flow for lowpoly-modler-l5j.1.
 *
 * Runs the actual Vite app in headless Chrome (CDP, same harness pattern as
 * `socket-dock-flow.mjs`), opens the archived Meridian Colony project through
 * the app's normal `.lowpoly` file input, recalls `meridian-camera-hero`,
 * then records per rendered frame:
 * - WebGL submissions (`renderer.info.render.calls` / `.triangles` when the
 *   build exposes the debug hook, plus an independent draw-call interception
 *   that works on older trees without the hook);
 * - requestAnimationFrame intervals during a ~2 s orbit sweep and ~2 s of
 *   `meridian-ring-revolution` playback.
 *
 * Env:
 * - LOWPOLY_FLOW_ROOT       app root to serve (default: this repo)
 * - LOWPOLY_FLOW_OUT        evidence directory (default: <root>/evidence/...)
 * - LOWPOLY_FLOW_VARIANT    label written into the JSON (default: after)
 * - LOWPOLY_FLOW_PORT       Vite port (default 4199)
 * - LOWPOLY_FLOW_DEBUG_PORT Chrome CDP port (default 9361)
 * - LOWPOLY_COLONY_PATH     archive path (default: repo research fixture)
 * - CHROME_PATH             Chrome binary
 *
 * Counts are deterministic per build; frame timings depend on the host.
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
const VARIANT = process.env.LOWPOLY_FLOW_VARIANT ?? 'after'
const OUT = path.resolve(
  process.env.LOWPOLY_FLOW_OUT ??
    path.join(MAIN_ROOT, 'evidence', 'lowpoly-modler-l5j.1', VARIANT),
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
const PORT = Number(process.env.LOWPOLY_FLOW_PORT ?? 4199)
const DEBUG_PORT = Number(process.env.LOWPOLY_FLOW_DEBUG_PORT ?? 9361)
const PROFILE = path.join(OUT, `chrome-profile-${VARIANT}`)
const WIDTH = 1024
const HEIGHT = 730
const DPR = 1
const WARMUP_FRAMES = 30
const PHASE_MS = 2000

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

/**
 * Count real WebGL draw submissions before the app boots. This is the metric
 * on trees without the `renderer.info` debug hook and an independent
 * cross-check on trees that have it. `drawElements*`/`drawArrays*` counts map
 * 1:1 to Three.js renderer calls; triangles divide index counts by three and
 * multiply instanced draws by the instance count.
 */
const INSTRUMENT_SOURCE = `(() => {
  const state = { calls: 0, triangles: 0 }
  window.__webglFrameStats = { calls: 0, triangles: 0 }
  window.__webglFrameSerial = 0
  const add = (calls, triangles) => {
    state.calls += calls
    state.triangles += triangles
  }
  const TRIANGLES = 0x0004
  const TRIANGLE_STRIP = 0x0005
  const TRIANGLE_FAN = 0x0006
  const trianglesFor = (mode, count) => {
    if (mode === TRIANGLES) return Number(count) / 3
    if (mode === TRIANGLE_STRIP || mode === TRIANGLE_FAN) {
      return Math.max(0, Number(count) - 2)
    }
    return 0
  }
  const patch = (Ctor) => {
    if (typeof Ctor !== 'function' || Ctor.prototype.__l5j1Patched === true) return
    Ctor.prototype.__l5j1Patched = true
    const proto = Ctor.prototype
    const elements = proto.drawElements
    proto.drawElements = function (mode, count) {
      add(1, trianglesFor(mode, count))
      return elements.apply(this, arguments)
    }
    const arrays = proto.drawArrays
    proto.drawArrays = function (mode, first, count) {
      add(1, trianglesFor(mode, count))
      return arrays.apply(this, arguments)
    }
    const elementsInstanced = proto.drawElementsInstanced
    if (typeof elementsInstanced === 'function') {
      proto.drawElementsInstanced = function (mode, count, type, offset, instances) {
        add(1, trianglesFor(mode, count) * Number(instances))
        return elementsInstanced.apply(this, arguments)
      }
    }
    const arraysInstanced = proto.drawArraysInstanced
    if (typeof arraysInstanced === 'function') {
      proto.drawArraysInstanced = function (mode, first, count, instances) {
        add(1, trianglesFor(mode, count) * Number(instances))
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
      }
      window.__webglFrameSerial += 1
      state.calls = 0
      state.triangles = 0
    }
  }
  window.requestAnimationFrame = (callback) =>
    original((time) => {
      callback(time)
      snapshot()
    })
})()`

const START_SAMPLER = `(() => {
  const sampler = { active: true, samples: [] }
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
    sampler.samples.push({
      dt: now - last,
      rendererInfo,
      injected,
      serial,
      serialDelta: lastSerial < 0 ? (serial > 0 ? 1 : 0) : serial - lastSerial,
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
      mean:
        intervals.length === 0
          ? null
          : intervals.reduce((sum, value) => sum + value, 0) / intervals.length,
      min: intervals.length === 0 ? null : Math.min(...intervals),
      max: intervals.length === 0 ? null : Math.max(...intervals),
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

async function startSampler() {
  await evaluate(START_SAMPLER)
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

  await waitFor(
    `document.querySelector('.app')?.dataset.partCount === '1592'`,
    'Meridian Colony parts',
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
  if (inspection.parts !== 1592) {
    throw new Error(`expected 1592 parts, got ${inspection.parts}`)
  }

  // Recall the saved overview camera through the normal named-camera picker.
  await setSelect('[data-named-camera-select]', 'meridian-camera-hero')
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
    appCommit: execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim(),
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
      chromeFlags: ['headless=new', 'enable-unsafe-swiftshader', 'use-angle=swiftshader'],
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
