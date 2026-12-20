/**
 * Durable reproducible evidence demo for lowpoly-modler-fl8.14: loop seam
 * report over the real Hadal Garden Titanium project clip `abyss-drift`.
 * Run from the repo root with `npm run evidence:fl8.14`.
 *
 * Node-only (no Python/Blender). Defaults to hardware Metal WebGL flags in
 * headless Chrome; set LOWPOLY_FL814_GPU_MODE=legacy-swiftshader for
 * software rendering. Outputs are written only under the ignored
 * `evidence/lowpoly-modler-fl8.14/` directory.
 *
 * 1. Pure real-data report through Vite SSR: abyss-drift forward repeat
 *    [0,192) shows frames 191, 192 and 0, omits boundary 192 from the 192
 *    scheduled output samples, and reports a clean loop seam.
 * 2. On disposable in-memory camera-track variants of the same real project,
 *    introduce a lens discontinuity (fov 61 -> 71 at equal poses) and,
 *    separately, a velocity jump (mid-loop eye excursion with equal endpoints
 *    and matching lens). Confirm each finding is identified separately.
 * 3. Through the real Vite app in headless Chrome, open the real project,
 *    read the GIF dialog seam preview (191 / 192 / 0 + source IDs), encode the
 *    192-frame forward repeat, and independently parse the GIF bytes.
 */
import { createHash } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-fl8.14')
const PROJECT = path.join(ROOT, 'example/hadal-garden/Hadal-Garden-Titanium.lowpoly')
const APP_PROJECT = path.join(ROOT, 'example/hadal-garden/Hadal-Garden.lowpoly')
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_FL814_PORT ?? 4291)
const DEBUG_PORT = Number(process.env.LOWPOLY_FL814_DEBUG_PORT ?? 9491)
const PROFILE = path.join(OUT, 'chrome-profile')
const WIDTH = Number(process.env.LOWPOLY_FL814_WIDTH ?? 64)
const HEIGHT = Number(process.env.LOWPOLY_FL814_HEIGHT ?? 36)
const RUN_STARTED = Date.now()
const CPU_SAMPLE_INTERVAL_MS = 500
const GPU_MODE =
  process.env.LOWPOLY_FL814_GPU_MODE === 'legacy-swiftshader'
    ? 'legacy-swiftshader'
    : 'hardware'
const GPU_FLAGS =
  GPU_MODE === 'legacy-swiftshader'
    ? ['--enable-unsafe-swiftshader', '--use-angle=swiftshader']
    : ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist']
const CHROME_FLAGS = [
  '--headless=new',
  '--no-sandbox',
  ...GPU_FLAGS,
  `--remote-debugging-port=${DEBUG_PORT}`,
  `--user-data-dir=${PROFILE}`,
  '--no-first-run',
  '--hide-scrollbars',
  '--window-size=1280,900',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  'about:blank',
]

mkdirSync(OUT, { recursive: true })
rmSync(PROFILE, { recursive: true, force: true })
mkdirSync(PROFILE, { recursive: true })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

function decodeGifTiming(bytes) {
  const text = (start, length) =>
    String.fromCharCode(...bytes.subarray(start, start + length))
  if (text(0, 6) !== 'GIF89a') throw new Error('not GIF89a')
  let offset = 6
  const width = bytes[offset] | (bytes[offset + 1] << 8)
  const height = bytes[offset + 2] | (bytes[offset + 3] << 8)
  const packed = bytes[offset + 4]
  offset += 7
  if ((packed & 0x80) !== 0) offset += 3 * (2 << (packed & 0x07))
  const skipSubBlocks = () => {
    for (;;) {
      const size = bytes[offset]
      offset += 1
      if (size === 0) return
      offset += size
    }
  }
  const delaysCs = []
  let hasLoopExtension = false
  let loopCount = null
  let pendingDelay = 0
  for (;;) {
    const marker = bytes[offset]
    offset += 1
    if (marker === 0x3b) break
    if (marker === 0x21) {
      const label = bytes[offset]
      offset += 1
      if (label === 0xf9) {
        const size = bytes[offset]
        offset += 1
        if (size !== 4) throw new Error('bad GCE size')
        pendingDelay = bytes[offset + 1] | (bytes[offset + 2] << 8)
        offset += size + 1
      } else if (label === 0xff) {
        const appSize = bytes[offset]
        offset += 1
        const appId = text(offset, appSize)
        offset += appSize
        const dataStart = offset
        skipSubBlocks()
        if (appId === 'NETSCAPE2.0') {
          hasLoopExtension = true
          loopCount = bytes[dataStart + 2] | (bytes[dataStart + 3] << 8)
        }
      } else {
        skipSubBlocks()
      }
      continue
    }
    if (marker === 0x2c) {
      const imagePacked = bytes[offset + 8]
      offset += 9
      if ((imagePacked & 0x80) !== 0) {
        offset += 3 * (2 << (imagePacked & 0x07))
      }
      offset += 1
      skipSubBlocks()
      delaysCs.push(pendingDelay)
      pendingDelay = 0
      continue
    }
    throw new Error(`unexpected GIF marker 0x${marker.toString(16)}`)
  }
  return {
    bytes: bytes.length,
    sha256: sha256(bytes),
    width,
    height,
    frames: delaysCs.length,
    delaysCs,
    totalDelayCs: delaysCs.reduce((sum, delay) => sum + delay, 0),
    hasLoopExtension,
    loopCount,
  }
}

const originalHash = sha256(readFileSync(PROJECT))
const vite = await createServer({
  root: ROOT,
  server: { host: '127.0.0.1', port: PORT, strictPort: true },
  logLevel: 'error',
})
await vite.listen()

const archive = await vite.ssrLoadModule('/src/storage/projectArchive.ts')
const planMod = await vite.ssrLoadModule('/src/export/gifPlan.ts')
const seamMod = await vite.ssrLoadModule('/src/export/shotSeam.ts')
const shotMod = await vite.ssrLoadModule('/src/export/shotResolution.ts')

const baseDocument = archive.decodeProjectArchive(
  new Uint8Array(readFileSync(PROJECT)),
)
const baseClip = baseDocument.clips.find((candidate) => candidate.id === 'abyss-drift')
if (baseClip === undefined) throw new Error('missing abyss-drift')
const baseSchedule = planMod.gifSampleSchedule(baseClip, {
  repeat: true,
  startFrame: 0,
  endFrame: 192,
  frameStep: 1,
  direction: 'forward',
  speed: 1,
})

function seamSummary(report, extra = {}) {
  return {
    ...extra,
    available: report.available,
    seamKind: report.seamKind,
    advisory: report.advisory,
    sourceId: report.sourceId,
    clipId: report.clipId,
    scheduleSampleCount: report.scheduleSampleCount,
    boundaryDisplayed: report.boundaryDisplayed,
    boundaryOmitted: report.boundaryOmitted,
    authoredStartFrame: report.authoredStartFrame,
    authoredBoundaryFrame: report.authoredBoundaryFrame,
    samples: {
      lastDisplayed: report.samples.lastDisplayed && {
        sourceFrame: report.samples.lastDisplayed.sourceFrame,
        sampleIndex: report.samples.lastDisplayed.sampleIndex,
        displayed: report.samples.lastDisplayed.displayed,
        sourceId: report.samples.lastDisplayed.sourceId,
        sampleId: report.samples.lastDisplayed.sampleId,
      },
      boundary: report.samples.boundary && {
        sourceFrame: report.samples.boundary.sourceFrame,
        sampleIndex: report.samples.boundary.sampleIndex,
        displayed: report.samples.boundary.displayed,
        sourceId: report.samples.boundary.sourceId,
        sampleId: report.samples.boundary.sampleId,
      },
      firstDisplayed: report.samples.firstDisplayed && {
        sourceFrame: report.samples.firstDisplayed.sourceFrame,
        sampleIndex: report.samples.firstDisplayed.sampleIndex,
        displayed: report.samples.firstDisplayed.displayed,
        sourceId: report.samples.firstDisplayed.sourceId,
        sampleId: report.samples.firstDisplayed.sampleId,
      },
    },
    startToBoundary: report.startToBoundary && {
      eyeDistance: report.startToBoundary.eyeDistance,
      rotationDegrees: report.startToBoundary.rotationDegrees,
      lens: report.startToBoundary.lens,
      projectedTarget: report.startToBoundary.projectedTarget,
    },
    displayedSeam: report.displayedSeam && {
      eyeDistance: report.displayedSeam.eyeDistance,
      rotationDegrees: report.displayedSeam.rotationDegrees,
      projectedTarget: report.displayedSeam.projectedTarget,
    },
    motion: report.motion && {
      eyeVelocityJump: report.motion.eyeVelocityJump,
      angularVelocityJump: report.motion.angularVelocityJump,
      incomingElapsedSeconds: report.motion.incoming?.elapsedSeconds ?? null,
      outgoingElapsedSeconds: report.motion.outgoing?.elapsedSeconds ?? null,
      wrapElapsedSeconds: report.motion.wrap?.elapsedSeconds ?? null,
    },
    issues: report.issues.map((issue) => ({ ...issue })),
    tolerances: report.tolerances,
  }
}

const cpuMeasurement = {
  gpuMode: GPU_MODE,
  gpuFlags: GPU_FLAGS,
  flags: CHROME_FLAGS,
  webglRenderer: null,
  webglVendor: null,
  webglVersion: null,
  sampleIntervalMs: CPU_SAMPLE_INTERVAL_MS,
  sampleCount: 0,
  samples: [],
  peakTotalPercent: 0,
  peakGpuHelperPercent: 0,
  peakRendererPercent: 0,
  peakBrowserPercent: 0,
  runWallMs: null,
  encodeElapsedMs: null,
  chromeTreeRemainingAfterCleanup: null,
}

const measurements = {
  original: { path: PROJECT, sha256: originalHash },
  cpu: cpuMeasurement,
  schedule: {
    sampleCount: baseSchedule.sourceFrames.length,
    first: baseSchedule.sourceFrames[0],
    last: baseSchedule.sourceFrames[191],
    containsBoundary192: baseSchedule.sourceFrames.includes(192),
    totalTicks: baseSchedule.clock.totalTicks,
    totalDelayCs: planMod.gifScheduleDelays(baseSchedule).reduce((a, b) => a + b, 0),
  },
}

// 1. Real abyss-drift clean forward repeat report with saved camera turbines.
measurements.realBaseline = seamSummary(
  seamMod.planShotSeamReport({
    document: baseDocument,
    clip: baseClip,
    source: { kind: 'camera', cameraId: 'turbines' },
    schedule: baseSchedule,
    width: 512,
    height: 512,
  }),
)

const turbines = baseDocument.cameras.find((camera) => camera.id === 'turbines')
const key0 = shotMod.cameraPoseKeyFromRecord(turbines, 0)

function variantReport(keys) {
  const document = structuredClone(baseDocument)
  const clip = document.clips.find((candidate) => candidate.id === 'abyss-drift')
  clip.cameraTracks = [{ cameraId: 'turbines', keys }]
  const schedule = planMod.gifSampleSchedule(clip, {
    repeat: true,
    startFrame: 0,
    endFrame: 192,
    frameStep: 1,
    direction: 'forward',
    speed: 1,
  })
  const report = seamMod.planShotSeamReport({
    document,
    clip,
    source: { kind: 'camera', cameraId: 'turbines', animated: true },
    schedule,
    width: 512,
    height: 512,
  })
  return { report, schedule }
}

// 2a. Lens discontinuity: equal endpoints and motion, fov 61 -> 71.
const lensVariant = variantReport([
  { ...key0, frame: 0, fovDegrees: 61 },
  { ...key0, frame: 192, fovDegrees: 71 },
])
measurements.lensDiscontinuity = seamSummary(lensVariant.report)

// 2b. Separate velocity jump: equal endpoints/lens, eye excursion at frame 96.
const velocityVariant = variantReport([
  { ...key0, frame: 0 },
  {
    ...key0,
    frame: 96,
    eye: { x: key0.eye.x + 0.3, y: key0.eye.y + 0.05, z: key0.eye.z },
  },
  { ...key0, frame: 192 },
])
measurements.velocityJump = seamSummary(velocityVariant.report)

if (measurements.realBaseline.seamKind !== 'loop') throw new Error('baseline not loop')
if (measurements.realBaseline.samples.lastDisplayed.sourceFrame !== 191) throw new Error('last not 191')
if (measurements.realBaseline.samples.boundary.sourceFrame !== 192) throw new Error('boundary not 192')
if (measurements.realBaseline.samples.firstDisplayed.sourceFrame !== 0) throw new Error('first not 0')
if (measurements.realBaseline.samples.boundary.displayed !== false) throw new Error('boundary displayed')
if (measurements.realBaseline.boundaryOmitted !== true) throw new Error('boundary not omitted')
if (measurements.realBaseline.issues.length !== 0) throw new Error('baseline issues')
if (
  !measurements.lensDiscontinuity.issues.some((issue) => issue.code === 'lens-discontinuity') ||
  measurements.lensDiscontinuity.issues.some((issue) => issue.code === 'velocity-jump')
) {
  throw new Error('lens discontinuity not isolated')
}
if (
  !measurements.velocityJump.issues.some((issue) => issue.code === 'velocity-jump') ||
  measurements.velocityJump.issues.some((issue) => issue.code === 'lens-discontinuity')
) {
  throw new Error('velocity jump not isolated')
}

let chrome = null
let socket = null
let chromePid = null
let cpuSampleTimer = null
let cpuSamplingInFlight = null
let failed = null

function parsePsRows(stdout) {
  const rows = []
  for (const line of stdout.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/)
    if (match === null) continue
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      cpuPercent: Number(match[3]),
      args: match[4],
    })
  }
  return rows
}

function psRows() {
  return new Promise((resolve) => {
    execFile(
      'ps',
      ['-axww', '-o', 'pid=,ppid=,%cpu=,args='],
      { maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        if (error !== null) resolve([])
        else resolve(parsePsRows(stdout))
      },
    )
  })
}

function treeRows(rows, rootPid) {
  const children = new Map()
  for (const row of rows) {
    const list = children.get(row.ppid) ?? []
    list.push(row)
    children.set(row.ppid, list)
  }
  const result = []
  const queue = rows.filter((row) => row.pid === rootPid)
  while (queue.length > 0) {
    const row = queue.shift()
    result.push(row)
    for (const child of children.get(row.pid) ?? []) queue.push(child)
  }
  return result
}

function classifyChromeRow(row, rootPid) {
  if (row.pid === rootPid) return 'browser'
  if (/--type=gpu-process\b/.test(row.args)) return 'gpu-helper'
  if (/--type=renderer\b/.test(row.args)) return 'renderer'
  if (/--type=utility\b/.test(row.args)) return 'utility'
  if (/--type=/.test(row.args)) return 'other-helper'
  if (/GPU/i.test(row.args)) return 'gpu-helper'
  if (/Renderer/i.test(row.args)) return 'renderer'
  return 'other'
}

const round1 = (value) => Math.round(value * 10) / 10

async function takeCpuSample() {
  if (chromePid === null) return null
  const rows = await psRows()
  const tree = treeRows(rows, chromePid)
  if (tree.length === 0) return null
  const processes = tree.map((row) => ({
    pid: row.pid,
    type: classifyChromeRow(row, chromePid),
    cpuPercent: round1(row.cpuPercent),
  }))
  let total = 0
  let gpu = 0
  let renderer = 0
  let browser = 0
  let other = 0
  for (const proc of processes) {
    total += proc.cpuPercent
    if (proc.type === 'gpu-helper') gpu += proc.cpuPercent
    else if (proc.type === 'renderer') renderer += proc.cpuPercent
    else if (proc.type === 'browser') browser += proc.cpuPercent
    else other += proc.cpuPercent
  }
  const sample = {
    tMs: Date.now() - RUN_STARTED,
    totalPercent: round1(total),
    gpuHelperPercent: round1(gpu),
    rendererPercent: round1(renderer),
    browserPercent: round1(browser),
    otherPercent: round1(other),
    processCount: processes.length,
    processes,
  }
  cpuMeasurement.samples.push(sample)
  cpuMeasurement.sampleCount = cpuMeasurement.samples.length
  cpuMeasurement.peakTotalPercent = Math.max(
    cpuMeasurement.peakTotalPercent,
    sample.totalPercent,
  )
  cpuMeasurement.peakGpuHelperPercent = Math.max(
    cpuMeasurement.peakGpuHelperPercent,
    sample.gpuHelperPercent,
  )
  cpuMeasurement.peakRendererPercent = Math.max(
    cpuMeasurement.peakRendererPercent,
    sample.rendererPercent,
  )
  cpuMeasurement.peakBrowserPercent = Math.max(
    cpuMeasurement.peakBrowserPercent,
    sample.browserPercent,
  )
  return sample
}

async function cleanupChromeTree(rootPid) {
  if (rootPid === null) return 0
  const knownPids = new Set([rootPid])
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const rows = await psRows()
    let discovered = true
    while (discovered) {
      discovered = false
      for (const row of rows) {
        if (knownPids.has(row.pid)) continue
        if (knownPids.has(row.ppid)) {
          knownPids.add(row.pid)
          discovered = true
        }
      }
    }
    const alive = rows.filter((row) => knownPids.has(row.pid))
    if (alive.length === 0) return 0
    for (const row of alive.reverse()) {
      try {
        process.kill(row.pid, attempt < 2 ? 'SIGTERM' : 'SIGKILL')
      } catch {}
    }
    await sleep(attempt < 2 ? 300 : 150)
  }
  const rows = await psRows()
  return rows.filter((row) => knownPids.has(row.pid)).length
}

async function waitForEndpoint() {
  const deadline = Date.now() + 20000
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

try {
  chrome = spawn(CHROME, CHROME_FLAGS, { stdio: 'ignore' })
  chromePid = chrome.pid ?? null
  cpuSampleTimer = setInterval(() => {
    if (cpuSamplingInFlight !== null) return
    cpuSamplingInFlight = takeCpuSample()
      .catch(() => {})
      .finally(() => {
        cpuSamplingInFlight = null
      })
  }, CPU_SAMPLE_INTERVAL_MS)

  socket = new WebSocket(await waitForEndpoint())
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  let sequence = 0
  const pending = new Map()
  const exceptions = []
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data))
    if (message.id === undefined) {
      if (message.method === 'Runtime.exceptionThrown') {
        exceptions.push(message.params.exceptionDetails)
      }
      return
    }
    const waiter = pending.get(message.id)
    if (waiter === undefined) return
    pending.delete(message.id)
    if (message.error !== undefined) waiter.reject(new Error(message.error.message))
    else waiter.resolve(message.result)
  })
  function send(method, params = {}) {
    const id = ++sequence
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
      throw new Error(
        `${result.exceptionDetails.text} ${result.exceptionDetails.exception?.description ?? ''}`.trim(),
      )
    }
    return result.result.value
  }
  async function waitFor(expression, label, timeout = 180000) {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      try {
        if (await evaluate(expression)) return
      } catch {}
      await sleep(100)
    }
    throw new Error(`timeout waiting for ${label}`)
  }

  await send('Page.enable')
  await send('Runtime.enable')
  await send('DOM.enable')
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await send('Page.bringToFront')
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
  await waitFor(`document.querySelector('.app') !== null`, 'app mount')
  measurements.visibilityState = await evaluate(`document.visibilityState`)
  await waitFor(
    `document.visibilityState === 'visible'`,
    'visible document',
    15000,
  )
  measurements.webgl = await evaluate(`(() => {
    try {
      const canvas = document.createElement('canvas')
      const gl = canvas.getContext('webgl2') || canvas.getContext('webgl')
      if (gl === null) return { ok: false, error: 'no webgl context' }
      const ext = gl.getExtension('WEBGL_debug_renderer_info')
      return {
        ok: true,
        version: gl.getParameter(gl.VERSION),
        vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
        renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
      }
    } catch (error) {
      return { ok: false, error: String(error) }
    }
  })()`)
  cpuMeasurement.webglRenderer = measurements.webgl.renderer ?? null
  cpuMeasurement.webglVendor = measurements.webgl.vendor ?? null
  cpuMeasurement.webglVersion = measurements.webgl.version ?? null
  await waitFor(
    `document.querySelector('[data-project-file-input]') !== null`,
    'project input',
  )
  const documentNode = await send('DOM.getDocument', { depth: 0 })
  const inputNode = await send('DOM.querySelector', {
    nodeId: documentNode.root.nodeId,
    selector: '[data-project-file-input]',
  })
  await send('DOM.setFileInputFiles', {
    files: [APP_PROJECT],
    nodeId: inputNode.nodeId,
  })
  await waitFor(
    `document.querySelector('.app')?.getAttribute('data-part-count') === '240'`,
    'Hadal Garden open',
    120000,
  )
  await sleep(700)

  const setSelect = async (selector, value) => {
    const ok = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!(el instanceof HTMLSelectElement)) return false
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
      setter.call(el, ${JSON.stringify(value)})
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    })()`)
    if (!ok) throw new Error(`select not found: ${selector}`)
    await sleep(220)
  }
  const setInput = async (selector, value) => {
    const ok = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!(el instanceof HTMLInputElement)) return false
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(el, ${JSON.stringify(String(value))})
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    })()`)
    if (!ok) throw new Error(`input not found: ${selector}`)
    await sleep(180)
  }

  await evaluate(`document.querySelector('[data-project-export-gif]')?.click()`)
  await waitFor(`document.querySelector('[data-gif-dialog]') !== null`, 'gif dialog open')
  await setSelect('[data-gif-clip]', 'abyss-drift')
  await setSelect('[data-gif-source]', 'camera:garden-view')
  await setInput('[data-gif-width]', WIDTH)
  await setInput('[data-gif-height]', HEIGHT)
  await evaluate(`(() => {
    const el = document.querySelector('[data-gif-repeat]')
    if (el instanceof HTMLInputElement && !el.checked) el.click()
  })()`)
  await setInput('[data-gif-start-frame]', 0)
  await setInput('[data-gif-end-frame]', 192)
  await setSelect('[data-gif-frame-step]', '1')
  await setSelect('[data-gif-speed]', '1')
  await setSelect('[data-gif-direction]', 'forward')
  await waitFor(
    `document.querySelector('[data-gif-seam-report]') !== null`,
    'seam report panel',
  )
  await sleep(250)

  measurements.dialogPanel = await evaluate(`(() => {
    const panel = document.querySelector('[data-gif-seam-report]')
    const samples = [...document.querySelectorAll('[data-gif-seam-sample]')].map((el) => ({
      role: el.getAttribute('data-gif-seam-sample'),
      frame: el.getAttribute('data-gif-seam-frame'),
      sourceId: el.getAttribute('data-gif-seam-source-id'),
      sampleId: el.getAttribute('data-gif-seam-sample-id'),
      displayed: el.getAttribute('data-gif-seam-displayed'),
      text: el.textContent?.trim() ?? '',
    }))
    return {
      kind: panel?.getAttribute('data-gif-seam-kind') ?? null,
      advisory: panel?.getAttribute('data-gif-seam-advisory') ?? null,
      summary: document.querySelector('[data-gif-seam-summary]')?.textContent?.trim() ?? '',
      samples,
      details: [...document.querySelectorAll('[data-gif-seam-details] li')].map((el) => el.textContent?.trim() ?? ''),
      tolerances: document.querySelector('[data-gif-seam-tolerances]')?.textContent?.trim() ?? '',
      dialogSummary: document.querySelector('[data-gif-summary]')?.textContent?.trim() ?? '',
    }
  })()`)

  const started = Date.now()
  await evaluate(`document.querySelector('[data-gif-export]')?.click()`)
  await waitFor(
    `(() => {
      const state = document.querySelector('[data-gif-dialog]')?.getAttribute('data-gif-state')
      return state === 'ready' || state === 'error'
    })()`,
    'encoded preview',
    600000,
  )
  measurements.encodeElapsedMs = Date.now() - started
  cpuMeasurement.encodeElapsedMs = measurements.encodeElapsedMs
  const state = await evaluate(
    `document.querySelector('[data-gif-dialog]')?.getAttribute('data-gif-state') ?? null`,
  )
  if (state !== 'ready') {
    measurements.encodeError = await evaluate(
      `document.querySelector('[data-gif-run-error]')?.textContent?.trim() ?? null`,
    )
    throw new Error(`encode failed: ${measurements.encodeError}`)
  }
  const base64 = await evaluate(`(async () => {
    const img = document.querySelector('[data-gif-preview]')
    if (img === null) throw new Error('no encoded preview')
    const buffer = await (await fetch(img.src)).arrayBuffer()
    const bytes = new Uint8Array(buffer)
    let binary = ''
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
    }
    return btoa(binary)
  })()`)
  const gifBytes = Buffer.from(base64, 'base64')
  writeFileSync(path.join(OUT, 'abyss-drift-192-frame-forward-repeat.gif'), gifBytes)
  measurements.encodedGif = decodeGifTiming(gifBytes)
  measurements.exceptions = exceptions.length
} catch (error) {
  failed = error
  measurements.ok = false
  measurements.error = error instanceof Error ? error.stack ?? error.message : String(error)
} finally {
  clearInterval(cpuSampleTimer)
  cpuSampleTimer = null
  if (cpuSamplingInFlight !== null) {
    try {
      await cpuSamplingInFlight
    } catch {}
  }
  if (chromePid !== null) {
    try {
      await takeCpuSample()
    } catch {}
  }
  try {
    socket?.close()
  } catch {}
  const remaining = await cleanupChromeTree(chromePid)
  cpuMeasurement.chromeTreeRemainingAfterCleanup = remaining
  cpuMeasurement.runWallMs = Date.now() - RUN_STARTED
  cpuMeasurement.encodeElapsedMs = measurements.encodeElapsedMs ?? null
  const afterHash = sha256(readFileSync(PROJECT))
  measurements.original.sha256After = afterHash
  measurements.original.unchanged = afterHash === originalHash
  if (failed === null) measurements.ok = true
  writeFileSync(path.join(OUT, 'measurements.json'), JSON.stringify(measurements, null, 2))
  await vite.close()
}

if (failed !== null) {
  console.error(failed)
  process.exitCode = 1
} else {
  console.log('FL814_DEMO_OK')
}
