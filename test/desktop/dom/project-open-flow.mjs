/**
 * Real-browser project open profile for lowpoly-modler-x1b.
 *
 * Serves the Vite app, opens the archived Meridian Colony project (and a small
 * project) through the normal hidden file input in headless Chrome, and
 * records per open:
 * - archive worker creation/termination (proves the bundled module worker ran);
 * - change event -> DOM commit revision/part-count -> next rendered frame;
 * - main-thread long tasks and rAF gaps overlapping the open;
 * - a real pointer input after the frame and its handling time.
 *
 * Cold = first Meridian open in a fresh page; repeated = subsequent opens with
 * the app and worker module already loaded. The fixture is only read.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
)
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-x1b')
const MERIDIAN = path.join(
  ROOT,
  'docs/planning/2026-12-13-meridian-viewport-performance/research/meridian-colony.lowpoly',
)
const SMALL = path.join(ROOT, 'evidence/kgd.3/fixture/storefront.lowpoly')
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_OPEN_FLOW_PORT ?? 4211)
const DEBUG_PORT = Number(process.env.LOWPOLY_OPEN_DEBUG_PORT ?? 9371)
const PROFILE = path.join(OUT, 'chrome-profile-project-open')
const WIDTH = 1024
const HEIGHT = 730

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
      ).then((response) => response.json())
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
    try {
      if (await evaluate(expression)) return
    } catch {}
    await sleep(50)
  }
  throw new Error(`timeout waiting for ${label}`)
}

const INSTRUMENT_SOURCE = `(() => {
  const longTasks = []
  let longTaskSupported = false
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        longTasks.push({ startTime: entry.startTime, duration: entry.duration })
      }
    })
    observer.observe({ type: 'longtask', buffered: true })
    longTaskSupported = true
  } catch {}
  window.__openLongTasks = longTasks
  window.__openLongTaskSupported = longTaskSupported

  const workers = []
  window.__openWorkers = workers
  const NativeWorker = window.Worker
  if (typeof NativeWorker === 'function') {
    const WrappedWorker = function (...args) {
      const worker = new NativeWorker(...args)
      const entry = {
        url: String(args[0]),
        options: args[1] ?? null,
        created: performance.now(),
        terminated: null,
      }
      workers.push(entry)
      const nativeTerminate = worker.terminate.bind(worker)
      worker.terminate = () => {
        entry.terminated = performance.now()
        return nativeTerminate()
      }
      return worker
    }
    WrappedWorker.prototype = NativeWorker.prototype
    window.Worker = WrappedWorker
  }

  window.__openProbe = null
  const startProbe = () => {
    const host = document.querySelector('.viewport-host')
    const probe = {
      start: performance.now(),
      frames: [],
      partCountAtStart: document.querySelector('.app')?.dataset.partCount ?? null,
      documentSyncCountAtStart: Number(host?.dataset.documentSyncCount ?? 0),
      revisionAtStart: null,
      domCommitObservedAt: null,
      sceneSyncObservedAt: null,
      firstFrameAfterSceneSync: null,
      partCountAtFrame: null,
      renderedPartCountAtFrame: null,
    }
    try {
      probe.revisionAtStart =
        window.lowpolyEditorApi?.inspect?.().revision ?? null
    } catch {}
    window.__openProbe = probe
    let observedCommit = false
    let observedSceneSync = false
    const step = (now) => {
      probe.frames.push(now)
      if (window.__openProbe !== probe) return
      const partCount =
        document.querySelector('.app')?.dataset.partCount ?? null
      let revision = null
      try {
        revision = window.lowpolyEditorApi?.inspect?.().revision ?? null
      } catch {}
      const viewportHost = document.querySelector('.viewport-host')
      const syncCount = Number(viewportHost?.dataset.documentSyncCount ?? 0)
      const commitObserved =
        probe.revisionAtStart === null
          ? partCount !== probe.partCountAtStart
          : revision !== null && revision !== probe.revisionAtStart
      if (!observedCommit && commitObserved) {
        observedCommit = true
        probe.domCommitObservedAt = now
        probe.partCountAtFrame = partCount
      }
      if (observedCommit && !observedSceneSync &&
          syncCount > probe.documentSyncCountAtStart) {
        observedSceneSync = true
        probe.sceneSyncObservedAt = now
        probe.renderedPartCountAtFrame =
          viewportHost?.dataset.renderedPartCount ?? null
      } else if (observedSceneSync && probe.firstFrameAfterSceneSync === null) {
        probe.firstFrameAfterSceneSync = now
      }
      if (
        probe.firstFrameAfterSceneSync === null &&
        performance.now() - probe.start < 15000
      ) {
        requestAnimationFrame(step)
      }
    }
    requestAnimationFrame(step)
  }
  window.__startOpenProbe = startProbe
  document.addEventListener(
    'change',
    (event) => {
      const target = event.target
      if (
        target instanceof HTMLInputElement &&
        target.matches('[data-project-file-input]')
      ) {
        startProbe()
      }
    },
    true,
  )
})()`

async function fileInputNodeId() {
  const documentNode = await send('DOM.getDocument', { depth: -1 })
  const input = await send('DOM.querySelector', {
    nodeId: documentNode.root.nodeId,
    selector: '[data-project-file-input]',
  })
  if (input.nodeId === 0) throw new Error('project file input not found')
  return input.nodeId
}

async function openArchive(inputNodeId, archivePath, expectedParts) {
  const before = await evaluate(`(() => {
    const value = window.lowpolyEditorApi.inspect()
    return {
      revision: value.revision,
      partCount: document.querySelector('.app')?.dataset.partCount ?? null,
      workers: window.__openWorkers.length,
    }
  })()`)
  await send('DOM.setFileInputFiles', {
    files: [archivePath],
    nodeId: inputNodeId,
  })
  await waitFor(
    `(() => {
      const probe = window.__openProbe
      return probe !== null && probe.domCommitObservedAt !== null &&
        probe.sceneSyncObservedAt !== null &&
        probe.firstFrameAfterSceneSync !== null
    })()`,
    `archive open ${path.basename(archivePath)}`,
  )
  if (expectedParts !== null) {
    await waitFor(
      `document.querySelector('.app')?.dataset.partCount === '${expectedParts}'`,
      `part count ${expectedParts}`,
    )
  }
  // Arm a real pointer listener, dispatch pointer movement, and record how
  // long the event waits before the page handles it.
  await evaluate(`(() => {
    window.__inputProbe = { armed: performance.now(), seen: null }
    window.addEventListener('pointermove', () => {
      if (window.__inputProbe !== null && window.__inputProbe.seen === null) {
        window.__inputProbe.seen = performance.now()
      }
    }, { once: true, capture: true })
    return true
  })()`)
  const dispatchStart = Date.now()
  await send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: 8,
    y: 8,
  })
  await waitFor(
    `window.__inputProbe?.seen !== null && window.__inputProbe?.seen !== undefined`,
    'pointermove handled',
  )
  const dispatchEnd = Date.now()
  await sleep(200)

  const detail = await evaluate(`(() => {
    const probe = window.__openProbe
    const input = window.__inputProbe
    const end = Math.max(
      probe.firstFrameAfterSceneSync,
      input.seen ?? probe.firstFrameAfterSceneSync,
    )
    const longTasks = window.__openLongTasks.filter(
      (task) => task.startTime + task.duration >= probe.start &&
        task.startTime <= end + 50,
    )
    const gaps = []
    const frames = probe.frames.filter((t) => t <= end + 50)
    let previous = probe.start
    for (const frame of frames) {
      gaps.push(frame - previous)
      previous = frame
    }
    const workers = window.__openWorkers.slice(${before.workers}).map((entry) => ({
      url: entry.url,
      options: entry.options,
      createdOffset: entry.created - probe.start,
      terminatedOffset:
        entry.terminated === null ? null : entry.terminated - probe.start,
      isArchiveWorker: entry.url.includes('projectArchive.worker'),
    }))
    const inspection = window.lowpolyEditorApi.inspect()
    return {
      notes: {
        light: 'DOM commit = app data-part-count/revision observed at a rAF; scene sync = viewport-host data-document-sync-count advanced; first frame = next rAF after scene sync',
      },
      startToDomCommitMs: probe.domCommitObservedAt - probe.start,
      startToSceneSyncObservedMs: probe.sceneSyncObservedAt - probe.start,
      startToFirstFrameAfterSceneSyncMs:
        probe.firstFrameAfterSceneSync - probe.start,
      startToInputHandledMs: input.seen - probe.start,
      inputArmedToHandledMs: input.seen - input.armed,
      inputDispatchRoundTripMs: ${dispatchEnd} - ${dispatchStart},
      frameGapsMs: {
        count: gaps.length,
        max: gaps.length === 0 ? null : Math.max(...gaps),
      },
      longTasks: {
        supported: window.__openLongTaskSupported,
        count: longTasks.length,
        totalMs: longTasks.reduce((sum, task) => sum + task.duration, 0),
        maxMs: longTasks.length === 0
          ? null
          : Math.max(...longTasks.map((task) => task.duration)),
        entries: longTasks.map((task) => ({
          startOffsetMs: task.startTime - probe.start,
          durationMs: task.duration,
        })),
      },
      workers,
      project: {
        revision: inspection.revision,
        partCount: Number(document.querySelector('.app')?.dataset.partCount ?? -1),
        groups: inspection.groups.length,
        faces: inspection.faces.length,
      },
      partCountAtStart: probe.partCountAtStart,
      partCountAtFrame: probe.partCountAtFrame,
      renderedPartCountAtFrame: probe.renderedPartCountAtFrame,
      probeStartAbsoluteMs: probe.start,
    }
  })()`)
  return { archive: path.basename(archivePath), ...detail }
}

const report = {
  schemaVersion: 1,
  host: { platform: process.platform, arch: process.arch },
  fixture: {
    meridian: MERIDIAN,
    small: SMALL,
  },
  opens: {},
}

try {
  await send('Page.enable')
  await send('Runtime.enable')
  await send('DOM.enable')
  await send('Emulation.setDeviceMetricsOverride', {
    width: WIDTH,
    height: HEIGHT,
    deviceScaleFactor: 1,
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
  const inputNodeId = await fileInputNodeId()

  const meridianCold = await openArchive(inputNodeId, MERIDIAN, '1592')
  const meridianWarm = []
  for (let run = 0; run < 3; run += 1) {
    meridianWarm.push(await openArchive(inputNodeId, MERIDIAN, '1592'))
  }
  const smallWarm = []
  for (let run = 0; run < 3; run += 1) {
    smallWarm.push(await openArchive(inputNodeId, SMALL, null))
  }

  report.opens = {
    meridianCold,
    meridianWarm,
    smallWarm,
  }
  writeFileSync(
    path.join(OUT, 'browser-open-profile.json'),
    `${JSON.stringify(report, null, 2)}\n`,
  )
  console.log(JSON.stringify(report, null, 2))
} finally {
  socket.close()
  chrome.kill('SIGTERM')
  await sleep(200)
  await vite.close()
  rmSync(PROFILE, { recursive: true, force: true })
}
