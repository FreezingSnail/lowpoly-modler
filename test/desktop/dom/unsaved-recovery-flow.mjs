/**
 * Forced-reload unsaved-project recovery flow (lowpoly-modler-fpi).
 *
 * Real Vite app in headless Chrome:
 * 1. clean load + clean reload: no snapshot, no banner, revision 0;
 * 2. dirty edit (live API add-part) + selection, snapshot persisted, then
 *    Page.reload (forced renderer reload) recovers the dirty document at
 *    the same revision with the same selection and a Discard banner;
 * 3. Save clears the snapshot (next reload starts clean/empty, no banner);
 * 4. dirty edit again + forced reload, then explicit Discard recovery
 *    clears the snapshot and starts a fresh empty session.
 *
 * Evidence under evidence/lowpoly-modler-fpi/ (result.json + screenshot).
 *   node test/desktop/dom/unsaved-recovery-flow.mjs
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-fpi')
const DEMO_OUT = path.join(
  ROOT,
  'evidence',
  process.env.LOWPOLY_RECOVERY_DEMO_DIR ?? 'lowpoly-modler-a8h.1',
)
const MEASURE_OUT = path.join(
  ROOT,
  'evidence',
  process.env.LOWPOLY_RECOVERY_MEASURE_DIR ?? 'lowpoly-modler-a8h.6',
)
const MEASURE_ISSUE =
  process.env.LOWPOLY_RECOVERY_MEASURE_ISSUE ?? 'lowpoly-modler-a8h.6'
const GARDEN_FIXTURE = path.join(
  ROOT,
  'example/hadal-garden/Hadal-Garden-Optimized.lowpoly',
)
const GARDEN_PART_COUNT = 236
const COLONY_FIXTURE = path.join(
  ROOT,
  'docs/planning/2026-12-13-meridian-viewport-performance/research/meridian-colony.lowpoly',
)
const COLONY_PART_COUNT = 1592
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_FPI_PORT ?? 4237)
const DEBUG_PORT = Number(process.env.LOWPOLY_FPI_DEBUG_PORT ?? 9397)
const PROFILE = path.join(OUT, 'chrome-profile-unsaved-recovery')
const STORAGE_KEY = 'lowpoly-modler:unsaved-recovery:v1'
const PART_ID = 'fpi-recovery-box'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const checks = {}
function check(name, condition, detail) {
  checks[name] = condition ? { pass: true } : { pass: false, detail: detail ?? null }
  if (!condition) throw new Error(`${name} failed: ${JSON.stringify(detail ?? null)}`)
}

if (!existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME}`)
mkdirSync(OUT, { recursive: true })
rmSync(PROFILE, { recursive: true, force: true })
mkdirSync(PROFILE, { recursive: true })

const vite = await createServer({
  root: ROOT,
  server: { host: '127.0.0.1', port: PORT, strictPort: true },
  logLevel: 'error',
})
await vite.listen()

const chrome = spawn(CHROME, [
  '--headless=new',
  '--no-sandbox',
  '--enable-unsafe-swiftshader',
  '--use-angle=swiftshader',
  `--remote-debugging-port=${DEBUG_PORT}`,
  `--user-data-dir=${PROFILE}`,
  '--no-first-run',
  '--hide-scrollbars',
  '--window-size=1280,800',
  'about:blank',
], { stdio: 'ignore' })

async function waitForEndpoint() {
  const deadline = Date.now() + 20000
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

const socket = new WebSocket(await waitForEndpoint())
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true })
  socket.addEventListener('error', reject, { once: true })
})
let sequence = 0
const pending = new Map()
socket.addEventListener('message', (event) => {
  const message = JSON.parse(String(event.data))
  if (message.id === undefined) return
  const waiter = pending.get(message.id)
  if (waiter === undefined) return
  pending.delete(message.id)
  if (message.error !== undefined) waiter.reject(new Error(`${waiter.method}: ${message.error.message}`))
  else waiter.resolve(message.result)
})
function send(method, params = {}) {
  sequence += 1
  const id = sequence
  socket.send(JSON.stringify({ id, method, params }))
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject, method }))
}
async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  })
  if (result.exceptionDetails !== undefined) {
    throw new Error(`${result.exceptionDetails.text} ${result.exceptionDetails.exception?.description ?? ''}`.trim())
  }
  return result.result.value
}
async function waitFor(expression, label, timeout = 30000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    try {
      if (await evaluate(`Boolean(${expression})`)) return
    } catch {}
    await sleep(100)
  }
  throw new Error(`timeout waiting for ${label}`)
}
const state = () =>
  evaluate(`(() => {
    const app = document.querySelector('.app')
    const save = document.querySelector('[data-project-save]')
    const view = window.lowpolyEditorApi?.inspect?.() ?? null
    return {
      revision: view?.revision ?? null,
      selection: view?.selection?.partIds ?? [],
      partCount: app?.dataset.partCount ?? null,
      dirty: save?.dataset.projectDirty ?? null,
      recoveredAttr: app?.dataset.unsavedRecovered ?? null,
      banner: document.querySelector('[data-unsaved-recovery]') !== null,
      snapshot: localStorage.getItem(${JSON.stringify(STORAGE_KEY)}) !== null,
      recoveryEncodes: Number(app?.dataset.recoveryEncodes ?? NaN),
      recoverySyncEncodes: Number(app?.dataset.recoverySyncEncodes ?? NaN),
      recoveryAsyncEncodes: Number(app?.dataset.recoveryAsyncEncodes ?? NaN),
      recoveryReuses: Number(app?.dataset.recoveryReuses ?? NaN),
      recoveryCachedArchives: Number(
        app?.dataset.recoveryCachedArchives ?? NaN,
      ),
      recoveryStorageWrites: Number(
        app?.dataset.recoveryStorageWrites ?? NaN,
      ),
      recoveryStorageFailures: Number(
        app?.dataset.recoveryStorageFailures ?? NaN,
      ),
      recoveryPending: Number(app?.dataset.recoveryPending ?? NaN),
      recoveryInFlight: app?.dataset.recoveryInFlight ?? null,
      recoveryPersisted: app?.dataset.recoveryPersisted ?? null,
      recoveryLastDispatchMs: Number(
        app?.dataset.recoveryLastDispatchMs ?? NaN,
      ),
      recoveryLastEncodeMs: Number(app?.dataset.recoveryLastEncodeMs ?? NaN),
      recoveryLastStorageMs: Number(app?.dataset.recoveryLastStorageMs ?? NaN),
      recoveryLastPngEncodes: Number(
        app?.dataset.recoveryLastPngEncodes ?? NaN,
      ),
      recoveryLastZipMs: Number(app?.dataset.recoveryLastZipMs ?? NaN),
      recoveryLastManifestMs: Number(
        app?.dataset.recoveryLastManifestMs ?? NaN,
      ),
      recoveryLastTransferBytes: Number(
        app?.dataset.recoveryLastTransferBytes ?? NaN,
      ),
      recoveryLastReusedEntries: Number(
        app?.dataset.recoveryLastReusedEntries ?? NaN,
      ),
      recoveryLastRetainedBytes: Number(
        app?.dataset.recoveryLastRetainedBytes ?? NaN,
      ),
      recoveryCacheBudgetBytes: Number(
        app?.dataset.recoveryCacheBudgetBytes ?? NaN,
      ),
      recoveryLastReseeded: app?.dataset.recoveryLastReseeded ?? null,
      workerSupported: typeof Worker === 'function',
    }
  })()`)

async function waitApp(label) {
  await waitFor(`document.querySelector('.app') !== null`, `${label} app`)
  await waitFor(`typeof window.lowpolyEditorApi?.execute === 'function'`, `${label} api`)
}

async function clickButtonText(text) {
  const clicked = await evaluate(`(() => {
    const button = [...document.querySelectorAll('button')].find(
      (node) => node.textContent?.trim() === ${JSON.stringify(text)} && !node.disabled,
    )
    if (!(button instanceof HTMLElement)) return false
    button.click()
    return true
  })()`)
  if (!clicked) throw new Error(`button "${text}" not found or disabled`)
}

async function openFixtureFile(fixturePath, partCount, label) {
  const documentNode = await send('DOM.getDocument', { depth: -1 })
  const input = await send('DOM.querySelector', {
    nodeId: documentNode.root.nodeId,
    selector: '[data-project-file-input]',
  })
  if (input.nodeId === 0) throw new Error('project file input not found')
  await send('DOM.setFileInputFiles', {
    files: [fixturePath],
    nodeId: input.nodeId,
  })
  await waitFor(
    `document.querySelector('.app')?.dataset.partCount === '${partCount}'`,
    `${label} archive opened`,
    120000,
  )
  await waitFor(
    `document.querySelector('[data-project-save]')?.dataset.projectDirty === 'false'`,
    `${label} clean baseline`,
    120000,
  )
  await sleep(600)
}

async function openGardenFixture() {
  await openFixtureFile(GARDEN_FIXTURE, GARDEN_PART_COUNT, 'Garden')
}

async function renameFirstGardenPart(newName) {
  const before = await evaluate(`(() => {
    const row = document.querySelector('[data-part-id]')
    if (!(row instanceof HTMLElement)) return null
    row.click()
    return {
      id: row.getAttribute('data-part-id'),
      name: row.querySelector('.part-name')?.textContent ?? '',
    }
  })()`)
  if (before === null) throw new Error('no Garden part row to rename')
  await waitFor(
    `[...document.querySelectorAll('button')].some((button) => button.textContent?.trim() === 'Rename' && !button.disabled)`,
    'Rename enabled',
  )
  await clickButtonText('Rename')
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
    setter.call(input, ${JSON.stringify(newName)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 120))
    input.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    }))
    return true
  })()`)
  if (!renamed) throw new Error('rename input did not accept value')
  await waitFor(
    `[...document.querySelectorAll('.part-name')].some((node) => node.textContent === ${JSON.stringify(newName)})`,
    'renamed Garden part row',
  )
  return { ...before, newName }
}

async function runGardenDemo() {
  mkdirSync(DEMO_OUT, { recursive: true })
  const checks = {}
  const steps = {}
  const check = (name, condition, detail) => {
    checks[name] = condition
      ? { pass: true }
      : { pass: false, detail: detail ?? null }
    if (!condition) throw new Error(`${name} failed: ${JSON.stringify(detail ?? null)}`)
  }
  const demo = {
    issue: 'lowpoly-modler-a8h.1',
    fixture: {
      path: path.relative(ROOT, GARDEN_FIXTURE),
      byteLength: statSync(GARDEN_FIXTURE).size,
      sha256: createHash('sha256')
        .update(readFileSync(GARDEN_FIXTURE))
        .digest('hex'),
      expectedPartCount: GARDEN_PART_COUNT,
    },
    host: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      chrome: CHROME,
    },
    counts: {},
    checks,
    steps,
    result: 'fail',
  }
  try {
    await openGardenFixture()
    const opened = await state()
    steps.opened = opened
    check('garden-opened-clean', opened.dirty === 'false' && opened.partCount === '236' && opened.snapshot === false, opened)

    const rename = await renameFirstGardenPart('Recovery Demo Renamed Part')
    steps.rename = rename
    await waitFor(
      `localStorage.getItem(${JSON.stringify(STORAGE_KEY)}) !== null`,
      'Garden recovery snapshot persisted',
      120000,
    )
    await waitFor(
      `Number(document.querySelector('.app')?.dataset.recoveryEncodes ?? -1) >= 2`,
      'Garden recovery archive encodes',
      120000,
    )
    const afterRename = await state()
    steps.afterRename = afterRename
    check('garden-rename-dirty', afterRename.dirty === 'true' && afterRename.partCount === '236' && afterRename.snapshot === true, afterRename)
    check(
      'garden-dirty-encodes-two',
      afterRename.recoveryEncodes === opened.recoveryEncodes + 2 &&
        afterRename.recoveryCachedArchives === 2,
      { afterRename, opened },
    )
    check(
      'garden-dirty-zero-sync-encodes',
      afterRename.recoverySyncEncodes === 0 &&
        afterRename.recoveryAsyncEncodes === afterRename.recoveryEncodes,
      afterRename,
    )
    check(
      'garden-seed-transfers-texture-buffers',
      afterRename.recoveryLastTransferBytes > 0 &&
        afterRename.recoveryLastPngEncodes > 0 &&
        afterRename.recoveryCacheBudgetBytes === 8 * 1024 * 1024,
      afterRename,
    )
    demo.counts.twoDirtySlots = {
      encodes: afterRename.recoveryEncodes - opened.recoveryEncodes,
      totalEncodes: afterRename.recoveryEncodes,
      reuses: afterRename.recoveryReuses,
      cachedArchives: afterRename.recoveryCachedArchives,
    }

    const secondPartId = await evaluate(`(() => {
      const rows = [...document.querySelectorAll('[data-part-id]')]
      const target = rows.find(
        (row) => row.getAttribute('data-part-id') !== ${JSON.stringify(rename.id)},
      )
      if (!(target instanceof HTMLElement)) return null
      target.click()
      return target.getAttribute('data-part-id')
    })()`)
    if (secondPartId === null) throw new Error('no second Garden part row')
    await waitFor(
      `(() => {
        const raw = localStorage.getItem(${JSON.stringify(STORAGE_KEY)})
        if (raw === null) return false
        try {
          return JSON.parse(raw).selection.partIds.includes(${JSON.stringify(secondPartId)})
        } catch {
          return false
        }
      })()`,
      'Garden selection-only snapshot persisted',
      120000,
    )
    const afterSelection = await state()
    steps.afterSelectionOnly = afterSelection
    check('garden-selection-updated', afterSelection.selection.includes(secondPartId), afterSelection)
    check(
      'garden-selection-zero-new-encodes',
      afterSelection.recoveryEncodes === afterRename.recoveryEncodes &&
        afterSelection.recoveryReuses > afterRename.recoveryReuses,
      { afterRename, afterSelection },
    )
    demo.counts.selectionOnly = {
      encodesDelta: afterSelection.recoveryEncodes - afterRename.recoveryEncodes,
      encodes: afterSelection.recoveryEncodes,
      reusesDelta: afterSelection.recoveryReuses - afterRename.recoveryReuses,
    }
    const revisionBeforeReload = afterSelection.revision

    await send('Page.reload')
    await waitApp('garden-forced-reload')
    await waitFor(
      `document.querySelector('[data-unsaved-recovery]') !== null`,
      'Garden recovery banner',
      120000,
    )
    await waitFor(
      `Number(document.querySelector('.app')?.dataset.recoveryEncodes ?? -1) >= 2`,
      'Garden recovered cache warmed',
      120000,
    )
    await sleep(300)
    const recovered = await state()
    const recoveredDom = await evaluate(`(() => ({
      renamedVisible: [...document.querySelectorAll('.part-name')].some(
        (node) => node.textContent === ${JSON.stringify('Recovery Demo Renamed Part')},
      ),
      selectedRowPressed:
        [...document.querySelectorAll('[data-part-id]')].some(
          (row) =>
            row.getAttribute('data-part-id') === ${JSON.stringify(secondPartId)} &&
            row.getAttribute('aria-pressed') === 'true',
        ),
    }))()`)
    steps.afterForcedReload = { ...recovered, ...recoveredDom }
    check('garden-recovered-revision', recovered.revision === revisionBeforeReload, { recovered, revisionBeforeReload })
    check('garden-recovered-dirty-part', recovered.dirty === 'true' && recovered.partCount === '236', recovered)
    check('garden-recovered-selection', recovered.selection.includes(secondPartId) && recoveredDom.selectedRowPressed, { recovered, recoveredDom })
    check('garden-recovered-rename', recoveredDom.renamedVisible, recoveredDom)
    check('garden-recovered-banner', recovered.banner === true && recovered.recoveredAttr === 'true', recovered)
    check(
      'garden-recovered-warm-encodes-two',
      recovered.recoveryEncodes === 2 &&
        recovered.recoveryCachedArchives === 2,
      recovered,
    )
    demo.counts.afterReload = {
      encodes: recovered.recoveryEncodes,
      reuses: recovered.recoveryReuses,
      cachedArchives: recovered.recoveryCachedArchives,
    }
    const shot = await send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(path.join(DEMO_OUT, 'garden-recovered.png'), Buffer.from(shot.data, 'base64'))

    await evaluate(`document.querySelector('[data-project-save]').click()`)
    await waitFor(
      `localStorage.getItem(${JSON.stringify(STORAGE_KEY)}) === null`,
      'Garden snapshot cleared on save',
      120000,
    )
    const afterSave = await state()
    steps.afterSave = afterSave
    check('garden-save-cleans', afterSave.dirty === 'false' && afterSave.banner === false, afterSave)
    check(
      'garden-save-clears-cache',
      afterSave.snapshot === false && afterSave.recoveryCachedArchives === 0,
      afterSave,
    )
    demo.counts.afterSave = {
      encodes: afterSave.recoveryEncodes,
      cachedArchives: afterSave.recoveryCachedArchives,
    }

    await send('Page.reload')
    await waitApp('garden-clean-reload')
    await sleep(800)
    const cleanReload = await state()
    steps.cleanReload = cleanReload
    check(
      'garden-clean-reload',
      cleanReload.dirty === 'false' &&
        cleanReload.banner === false &&
        cleanReload.snapshot === false &&
        cleanReload.recoveredAttr === 'false',
      cleanReload,
    )
    demo.counts.cleanReload = {
      encodes: cleanReload.recoveryEncodes,
      cachedArchives: cleanReload.recoveryCachedArchives,
    }
    demo.result = 'pass'
    writeFileSync(path.join(DEMO_OUT, 'garden-demo.json'), `${JSON.stringify(demo, null, 2)}\n`)
    return demo
  } catch (error) {
    demo.error = error instanceof Error ? error.message : String(error)
    writeFileSync(path.join(DEMO_OUT, 'garden-demo.json'), `${JSON.stringify(demo, null, 2)}\n`)
    throw error
  }
}

function nearestRankPercentile(values, percentile) {
  if (values.length === 0) return null
  const sorted = [...values].sort((left, right) => left - right)
  const rank = Math.max(1, Math.ceil((percentile / 100) * sorted.length))
  return sorted[Math.min(sorted.length - 1, rank - 1)]
}

function maxOf(values) {
  return values.length === 0 ? null : Math.max(...values)
}

const roundMs = (value) =>
  value === null || !Number.isFinite(value)
    ? null
    : Math.round(value * 1000) / 1000

async function measureFixture(fixturePath, partCount, label) {
  await openFixtureFile(fixturePath, partCount, label)
  const firstPartId = await evaluate(
    `document.querySelector('[data-part-id]')?.getAttribute('data-part-id') ?? null`,
  )
  if (firstPartId === null) throw new Error(`no part row for ${label}`)
  const observer = await evaluate(`(() => {
    performance.clearMeasures()
    window.__recoveryLongTasks = []
    window.__recoveryWorkers = []
    window.__recoveryIterationLongTasks = []
    window.__recoveryIterationGaps = []
    window.__recoveryIterationIncremental = []
    if (!window.__lowpolyNativeWorker) {
      window.__lowpolyNativeWorker = window.Worker
    }
    if (!window.__lowpolyWorkerWrapped) {
      const NativeWorker = window.__lowpolyNativeWorker
      if (typeof NativeWorker === 'function') {
        const WrappedWorker = function (...args) {
          const worker = new NativeWorker(...args)
          const entry = {
            url: String(args[0]),
            options: args[1] ?? null,
            created: performance.now(),
            terminated: null,
            posts: 0,
            messages: 0,
          }
          window.__recoveryWorkers.push(entry)
          const post = worker.postMessage.bind(worker)
          worker.postMessage = (message, transfer) => {
            entry.posts += 1
            return post(message, transfer)
          }
          worker.addEventListener('message', () => {
            entry.messages += 1
          })
          const terminate = worker.terminate.bind(worker)
          worker.terminate = () => {
            entry.terminated = performance.now()
            return terminate()
          }
          return worker
        }
        WrappedWorker.prototype = NativeWorker.prototype
        window.Worker = WrappedWorker
        window.__lowpolyWorkerWrapped = true
      }
    }
    window.__recoveryLongTaskObserver?.disconnect?.()
    let longTaskSupported = false
    try {
      if (PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
        window.__recoveryLongTaskObserver = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            window.__recoveryLongTasks.push({
              startTime: entry.startTime,
              duration: entry.duration,
            })
          }
        })
        window.__recoveryLongTaskObserver.observe({ type: 'longtask' })
        longTaskSupported = true
      }
    } catch {}
    window.__recoveryGapMonitor?.stop?.()
    const monitor = {
      maxGapMs: 0,
      last: performance.now(),
      active: true,
      timer: null,
      stop() {
        this.active = false
        if (this.timer !== null) clearTimeout(this.timer)
      },
    }
    const tick = () => {
      if (!monitor.active) return
      const now = performance.now()
      const gap = now - monitor.last
      if (gap > monitor.maxGapMs) monitor.maxGapMs = gap
      monitor.last = now
      monitor.timer = setTimeout(tick, 4)
    }
    monitor.timer = setTimeout(tick, 4)
    window.__recoveryGapMonitor = monitor
    const app = document.querySelector('.app')
    return {
      longTaskSupported,
      baseline: {
        encodes: Number(app?.dataset.recoveryEncodes ?? NaN),
        syncEncodes: Number(app?.dataset.recoverySyncEncodes ?? NaN),
        asyncEncodes: Number(app?.dataset.recoveryAsyncEncodes ?? NaN),
        reuses: Number(app?.dataset.recoveryReuses ?? NaN),
        storageWrites: Number(app?.dataset.recoveryStorageWrites ?? NaN),
        storageFailures: Number(app?.dataset.recoveryStorageFailures ?? NaN),
      },
    }
  })()`)

  const iterations = 6
  const rawIterations = []
  for (let index = 0; index < iterations; index += 1) {
    const edit = await evaluate(`(async () => {
      const api = window.lowpolyEditorApi
      const baseRevision = api.inspect().revision
      const started = performance.now()
      const result = api.execute({
        dslVersion: 1,
        baseRevision,
        commands: [{
          type: 'set-part',
          partId: ${JSON.stringify(firstPartId)},
          name: ${JSON.stringify(`${label} recovery measure ${index}`)},
        }],
      })
      // Let the edit's own React/viewport commit settle, then start the
      // recovery measurement window before the 400 ms debounce fires.
      await new Promise((resolve) => setTimeout(resolve, 60))
      const monitor = window.__recoveryGapMonitor
      const windowStart = performance.now()
      if (monitor) {
        monitor.maxGapMs = 0
        monitor.last = windowStart
      }
      window.__recoveryWindowStart = windowStart
      window.__recoveryLongTasks = []
      return {
        ok: result?.ok === true,
        revision: api.inspect().revision,
        editMs: performance.now() - started,
      }
    })()`)
    if (!edit.ok) throw new Error(`${label} edit ${index} failed`)
    await waitFor(
      `(() => {
        const raw = localStorage.getItem(${JSON.stringify(STORAGE_KEY)})
        if (raw === null) return false
        try {
          return JSON.parse(raw).revision === ${edit.revision}
        } catch {
          return false
        }
      })()`,
      `${label} recovery sample ${index}`,
      120000,
    )
    await waitFor(
      `document.querySelector('.app')?.dataset.recoveryInFlight === 'false' && document.querySelector('.app')?.dataset.recoveryPending === '0'`,
      `${label} recovery settle ${index}`,
      120000,
    )
    const iteration = await evaluate(`(() => {
      const windowStart = window.__recoveryWindowStart ?? 0
      const tasks = (window.__recoveryLongTasks ?? [])
        .filter((entry) => entry.startTime >= windowStart)
        .map((entry) => ({
          startTime: entry.startTime,
          duration: entry.duration,
        }))
      const monitor = window.__recoveryGapMonitor
      window.__recoveryIterationLongTasks.push(...tasks)
      window.__recoveryIterationGaps.push(monitor?.maxGapMs ?? 0)
      const app = document.querySelector('.app')
      const numeric = (name) => {
        const raw = app?.dataset[name]
        if (raw === undefined) return null
        const value = Number(raw)
        return Number.isFinite(value) ? value : null
      }
      const incremental = {
        pngEncodes: numeric('recoveryLastPngEncodes'),
        zipMs: numeric('recoveryLastZipMs'),
        manifestMs: numeric('recoveryLastManifestMs'),
        transferBytes: numeric('recoveryLastTransferBytes'),
        reusedEntries: numeric('recoveryLastReusedEntries'),
        retainedBytes: numeric('recoveryLastRetainedBytes'),
        cacheBudgetBytes: numeric('recoveryCacheBudgetBytes'),
        reseeded: app?.dataset.recoveryLastReseeded === 'true',
      }
      window.__recoveryIterationIncremental.push(incremental)
      return { tasks, gapMs: monitor?.maxGapMs ?? 0, incremental }
    })()`)
    rawIterations.push({ editMs: edit.editMs, ...iteration })
  }

  const raw = await evaluate(`(() => {
    const measures = performance.getEntriesByType('measure')
    const pick = (name) =>
      measures
        .filter((entry) => entry.name === 'lowpoly-recovery-' + name)
        .map((entry) => entry.duration)
    const longTasks = window.__recoveryIterationLongTasks ?? []
    const gaps = window.__recoveryIterationGaps ?? []
    const monitor = window.__recoveryGapMonitor
    if (monitor) monitor.stop()
    const app = document.querySelector('.app')
    return {
      dispatch: pick('dispatch'),
      encode: pick('encode'),
      serialize: pick('serialize'),
      storage: pick('storage'),
      total: pick('total'),
      longTasks,
      incrementalSamples: window.__recoveryIterationIncremental ?? [],
      workers: window.__recoveryWorkers ?? [],
      longestLongTaskMs: longTasks.reduce(
        (maximum, entry) => Math.max(maximum, entry.duration),
        0,
      ),
      maxEventLoopGapMs: gaps.reduce(
        (maximum, gap) => Math.max(maximum, gap),
        0,
      ),
      counts: {
        encodes: Number(app?.dataset.recoveryEncodes ?? NaN),
        syncEncodes: Number(app?.dataset.recoverySyncEncodes ?? NaN),
        asyncEncodes: Number(app?.dataset.recoveryAsyncEncodes ?? NaN),
        reuses: Number(app?.dataset.recoveryReuses ?? NaN),
        storageWrites: Number(app?.dataset.recoveryStorageWrites ?? NaN),
        storageFailures: Number(app?.dataset.recoveryStorageFailures ?? NaN),
      },
      last: {
        dispatchMs: Number(app?.dataset.recoveryLastDispatchMs ?? NaN),
        encodeMs: Number(app?.dataset.recoveryLastEncodeMs ?? NaN),
        storageMs: Number(app?.dataset.recoveryLastStorageMs ?? NaN),
      },
    }
  })()`)

  const longestUiTaskMs = Math.max(
    raw.longestLongTaskMs,
    raw.maxEventLoopGapMs,
  )
  const incrementalSamples = raw.incrementalSamples ?? []
  const finiteValues = (values) =>
    values.filter((value) => typeof value === 'number' && Number.isFinite(value))
  const sumIncremental = (samples, key) =>
    samples.reduce(
      (total, sample) =>
        total +
        (typeof sample[key] === 'number' && Number.isFinite(sample[key])
          ? sample[key]
          : 0),
      0,
    )
  const warmIncremental = incrementalSamples.slice(1)
  const incrementalZip = finiteValues(
    incrementalSamples.map((sample) => sample.zipMs),
  )
  const incrementalManifest = finiteValues(
    incrementalSamples.map((sample) => sample.manifestMs),
  )
  const incremental = {
    samples: incrementalSamples,
    totalPngEncodes: sumIncremental(incrementalSamples, 'pngEncodes'),
    totalTransferBytes: sumIncremental(incrementalSamples, 'transferBytes'),
    warmPngEncodes: sumIncremental(warmIncremental, 'pngEncodes'),
    warmTransferBytes: sumIncremental(warmIncremental, 'transferBytes'),
    peakRetainedBytes: Math.max(
      0,
      ...incrementalSamples.map((sample) =>
        typeof sample.retainedBytes === 'number' &&
        Number.isFinite(sample.retainedBytes)
          ? sample.retainedBytes
          : 0,
      ),
    ),
    cacheBudgetBytes:
      incrementalSamples.findLast(
        (sample) => typeof sample.cacheBudgetBytes === 'number',
      )?.cacheBudgetBytes ?? null,
    zipMs: {
      p95: roundMs(nearestRankPercentile(incrementalZip, 95)),
      longest: roundMs(maxOf(incrementalZip)),
    },
    manifestMs: {
      p95: roundMs(nearestRankPercentile(incrementalManifest, 95)),
      longest: roundMs(maxOf(incrementalManifest)),
    },
  }
  if (incrementalSamples.length !== iterations) {
    throw new Error(
      `${label} incremental samples ${incrementalSamples.length} !== ${iterations}`,
    )
  }
  if (
    !(incrementalSamples[0]?.pngEncodes > 0) ||
    !(incrementalSamples[0]?.transferBytes > 0)
  ) {
    throw new Error(`${label} seed did not transfer/encode textures`)
  }
  if (
    warmIncremental.some(
      (sample) => sample.pngEncodes !== 0 || sample.transferBytes !== 0,
    )
  ) {
    throw new Error(
      `${label} warm recovery still transferred or PNG-encoded textures: ${JSON.stringify(warmIncremental)}`,
    )
  }
  if (
    !incrementalSamples.every(
      (sample) =>
        sample.retainedBytes === null ||
        sample.retainedBytes <= sample.cacheBudgetBytes,
    )
  ) {
    throw new Error(`${label} retained bytes exceeded budget`)
  }
  const summary = {
    label,
    fixture: {
      path: path.relative(ROOT, fixturePath),
      byteLength: statSync(fixturePath).size,
      sha256: createHash('sha256').update(readFileSync(fixturePath)).digest('hex'),
      parts: partCount,
    },
    iterations,
    longTaskSupported: observer.longTaskSupported,
    samples: {
      dispatchMs: raw.dispatch.map(roundMs),
      encodeMs: raw.encode.map(roundMs),
      serializeMs: raw.serialize.map(roundMs),
      storageMs: raw.storage.map(roundMs),
      totalMs: raw.total.map(roundMs),
    },
    dispatchMs: {
      p95: roundMs(nearestRankPercentile(raw.dispatch, 95)),
      longest: roundMs(maxOf(raw.dispatch)),
    },
    encodeMs: {
      p95: roundMs(nearestRankPercentile(raw.encode, 95)),
      longest: roundMs(maxOf(raw.encode)),
    },
    serializeMs: {
      p95: roundMs(nearestRankPercentile(raw.serialize, 95)),
      longest: roundMs(maxOf(raw.serialize)),
    },
    storageMs: {
      p95: roundMs(nearestRankPercentile(raw.storage, 95)),
      longest: roundMs(maxOf(raw.storage)),
    },
    totalMs: {
      p95: roundMs(nearestRankPercentile(raw.total, 95)),
      longest: roundMs(maxOf(raw.total)),
    },
    longestUiTaskMs: roundMs(longestUiTaskMs),
    longestLongTaskMs: roundMs(raw.longestLongTaskMs),
    maxEventLoopGapMs: roundMs(raw.maxEventLoopGapMs),
    editSettleMs: {
      p95: roundMs(
        nearestRankPercentile(
          rawIterations.map((entry) => entry.editMs),
          95,
        ),
      ),
      longest: roundMs(
        maxOf(rawIterations.map((entry) => entry.editMs)),
      ),
    },
    iterationsDetail: rawIterations.map((entry) => ({
      editMs: roundMs(entry.editMs),
      recoveryLongestLongTaskMs: roundMs(
        entry.tasks.reduce(
          (maximum, task) => Math.max(maximum, task.duration),
          0,
        ),
      ),
      recoveryMaxEventLoopGapMs: roundMs(entry.gapMs),
    })),
    longTasks: raw.longTasks.map((entry) => ({
      startTime: roundMs(entry.startTime),
      duration: roundMs(entry.duration),
    })),
    workers: raw.workers.map((entry) => ({
      url: entry.url,
      posts: entry.posts,
      messages: entry.messages,
      created: roundMs(entry.created),
      terminated: roundMs(entry.terminated),
    })),
    counts: raw.counts,
    baselineCounts: observer.baseline,
    measuredCounts: {
      encodes: raw.counts.encodes - observer.baseline.encodes,
      syncEncodes: raw.counts.syncEncodes - observer.baseline.syncEncodes,
      asyncEncodes: raw.counts.asyncEncodes - observer.baseline.asyncEncodes,
      reuses: raw.counts.reuses - observer.baseline.reuses,
      storageWrites:
        raw.counts.storageWrites - observer.baseline.storageWrites,
      storageFailures:
        raw.counts.storageFailures - observer.baseline.storageFailures,
    },
    last: raw.last,
    incremental,
  }

  // Save then confirm no late recovery resurrection.
  await evaluate(`document.querySelector('[data-project-save]').click()`)
  await waitFor(
    `document.querySelector('[data-project-save]')?.dataset.projectDirty === 'false' && localStorage.getItem(${JSON.stringify(STORAGE_KEY)}) === null`,
    `${label} save clean`,
    120000,
  )
  await sleep(700)
  const afterSave = await state()
  summary.afterSave = afterSave
  return summary
}

async function runMeasurements() {
  mkdirSync(MEASURE_OUT, { recursive: true })
  const measurements = {
    issue: MEASURE_ISSUE,
    host: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      chrome: CHROME,
    },
    method:
      'Real headless Chrome app via Vite; 6 consecutive committed edit recoveries per fixture after opening fixture clean; 400 ms debounce, worker-backed archive encodes; performance.measure reports dispatch clone/post, worker encode, serialize and storage separately; edit-settle tasks are excluded by resetting the PerformanceObserver and 4 ms event-loop gap probe 60 ms after each commit (still before the 400 ms debounce), then measuring the recovery window through snapshot persistence.',
    fixtures: {},
    result: 'fail',
  }
  try {
    measurements.fixtures.Garden = await measureFixture(
      GARDEN_FIXTURE,
      GARDEN_PART_COUNT,
      'Garden',
    )
    measurements.fixtures.Colony = await measureFixture(
      COLONY_FIXTURE,
      COLONY_PART_COUNT,
      'Colony',
    )
    measurements.result = 'pass'
  } catch (error) {
    measurements.error = error instanceof Error ? error.message : String(error)
    writeFileSync(
      path.join(MEASURE_OUT, 'measurements.json'),
      `${JSON.stringify(measurements, null, 2)}\n`,
    )
    throw error
  }
  writeFileSync(
    path.join(MEASURE_OUT, 'measurements.json'),
    `${JSON.stringify(measurements, null, 2)}\n`,
  )
  return measurements
}

const report = { issue: 'lowpoly-modler-fpi', checks, steps: {} }
try {
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
  await waitApp('initial')
  await waitFor(`localStorage.getItem(${JSON.stringify(STORAGE_KEY)}) === null`, 'clean snapshot absent')

  // 1. Clean reload: nothing to recover, no banner.
  await send('Page.reload')
  await waitApp('clean-reload')
  let s = await state()
  report.steps.cleanReload = s
  check('clean-reload-no-banner', s.banner === false && s.recoveredAttr === 'false', s)
  check('clean-reload-clean', s.dirty === 'false' && s.revision === 0 && s.snapshot === false, s)

  // 2. Dirty edit, warm both slots, selection-only change, forced reload.
  const added = await evaluate(`window.lowpolyEditorApi.execute({
    dslVersion: 1,
    baseRevision: window.lowpolyEditorApi.inspect().revision,
    commands: [{ type: 'add-part', partId: ${JSON.stringify(PART_ID)}, primitive: 'box', name: 'Recovery Box', position: { x: 0, y: 0, z: 0 }, scale: { x: 1.6, y: 1.6, z: 1.6 }, baseColor: [110, 150, 210, 255] }],
  })`)
  check('dirty-edit-applied', added?.ok === true, added)
  await waitFor(`localStorage.getItem(${JSON.stringify(STORAGE_KEY)}) !== null`, 'initial snapshot persisted')
  const warmed = await state()
  report.steps.warmedDirty = warmed
  check(
    'warm-cache-encodes-two',
    warmed.recoveryEncodes === 2 && warmed.recoveryCachedArchives === 2,
    warmed,
  )
  check(
    'normal-debounce-zero-ui-thread-encodes',
    warmed.recoverySyncEncodes === 0 && warmed.recoveryAsyncEncodes === 2,
    warmed,
  )
  check(
    'normal-debounce-dispatch-storage-measured',
    Number.isFinite(warmed.recoveryLastDispatchMs) &&
      Number.isFinite(warmed.recoveryLastStorageMs) &&
      warmed.recoveryLastStorageMs >= 0,
    warmed,
  )
  await evaluate(`document.querySelector('[data-part-id="${PART_ID}"]')?.click()`)
  await waitFor(
    `(() => {
      const raw = localStorage.getItem(${JSON.stringify(STORAGE_KEY)})
      if (raw === null) return false
      try {
        return JSON.parse(raw).selection.partIds.includes(${JSON.stringify(PART_ID)})
      } catch {
        return false
      }
    })()`,
    'selection-only snapshot persisted',
  )
  const afterSelection = await state()
  report.steps.selectionOnly = afterSelection
  check(
    'selection-only-zero-encodes',
    afterSelection.recoveryEncodes === warmed.recoveryEncodes &&
      afterSelection.selection.includes(PART_ID),
    { afterSelection, warmed },
  )
  const preReload = await state()
  report.steps.preReload = preReload
  check('pre-reload-dirty', preReload.dirty === 'true' && preReload.partCount === '1', preReload)

  await send('Page.reload')
  await waitApp('forced-reload')
  await waitFor(`document.querySelector('[data-unsaved-recovery]') !== null`, 'recovery banner')
  s = await state()
  report.steps.afterForcedReload = s
  check('recovered-revision', s.revision === preReload.revision, { s, preReload })
  check('recovered-dirty-part', s.dirty === 'true' && s.partCount === '1', s)
  check('recovered-selection', s.selection.includes(PART_ID), s)
  check('recovered-banner', s.banner === true && s.recoveredAttr === 'true', s)

  const shot = await send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(path.join(OUT, 'recovered-after-reload.png'), Buffer.from(shot.data, 'base64'))

  // Fresh page cache warms both slots (2 encodes); selection-only change then
  // updates stored selection metadata with zero additional encodes.
  await waitFor(
    `document.querySelector('.app')?.dataset.recoveryEncodes === '2'`,
    'post-reload recovery warmed',
  )
  const recoveredWarm = await state()
  report.steps.afterForcedReloadWarm = recoveredWarm
  check(
    'recovered-warm-encodes-two',
    recoveredWarm.recoveryEncodes === 2 &&
      recoveredWarm.recoveryCachedArchives === 2,
    recoveredWarm,
  )
  check(
    'recovered-warm-zero-sync-encodes',
    recoveredWarm.recoverySyncEncodes === 0 &&
      recoveredWarm.recoveryAsyncEncodes === 2,
    recoveredWarm,
  )
  await evaluate(`document.querySelector('[data-part-id="${PART_ID}"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }))`)
  await waitFor(
    `(() => {
      const raw = localStorage.getItem(${JSON.stringify(STORAGE_KEY)})
      if (raw === null) return false
      try {
        return JSON.parse(raw).selection.partIds.length === 0
      } catch {
        return false
      }
    })()`,
    'post-reload selection-only snapshot',
  )
  const recoveredSelectionOnly = await state()
  report.steps.recoveredSelectionOnly = recoveredSelectionOnly
  check(
    'recovered-selection-only-zero-encodes',
    recoveredSelectionOnly.recoveryEncodes === recoveredWarm.recoveryEncodes &&
      recoveredSelectionOnly.selection.length === 0,
    { recoveredWarm, recoveredSelectionOnly },
  )

  // 3. Save clears recovery: snapshot gone now and after another reload.
  await evaluate(`document.querySelector('[data-project-save]').click()`)
  await waitFor(`localStorage.getItem(${JSON.stringify(STORAGE_KEY)}) === null`, 'snapshot cleared on save')
  s = await state()
  report.steps.afterSave = s
  check('save-cleans', s.dirty === 'false' && s.banner === false, s)
  check(
    'save-clears-recovery-cache',
    s.snapshot === false && s.recoveryCachedArchives === 0,
    s,
  )
  // A late worker completion from before the save must never resurrect it.
  await sleep(700)
  const afterSaveLate = await state()
  report.steps.afterSaveLate = afterSaveLate
  check(
    'save-no-late-recovery',
    afterSaveLate.snapshot === false &&
      afterSaveLate.recoveryCachedArchives === 0 &&
      afterSaveLate.dirty === 'false' &&
      afterSaveLate.recoveryInFlight === 'false',
    afterSaveLate,
  )

  await send('Page.reload')
  await waitApp('post-save-reload')
  await sleep(600)
  s = await state()
  report.steps.postSaveReload = s
  check('post-save-reload-clean', s.dirty === 'false' && s.banner === false && s.snapshot === false, s)
  check(
    'clean-reload-zero-encodes',
    s.recoveryEncodes === 0 && s.recoveryCachedArchives === 0,
    s,
  )

  // 4. Dirty again + forced reload + explicit discard.
  const added2 = await evaluate(`window.lowpolyEditorApi.execute({
    dslVersion: 1,
    baseRevision: window.lowpolyEditorApi.inspect().revision,
    commands: [{ type: 'add-part', partId: ${JSON.stringify(PART_ID)}, primitive: 'box', name: 'Recovery Box', position: { x: 0, y: 0, z: 0 }, scale: { x: 1.6, y: 1.6, z: 1.6 }, baseColor: [110, 150, 210, 255] }],
  })`)
  check('second-dirty-edit', added2?.ok === true, added2)
  await waitFor(`localStorage.getItem(${JSON.stringify(STORAGE_KEY)}) !== null`, 'snapshot persisted again')
  const secondDirty = await state()
  report.steps.secondDirtyWarm = secondDirty
  check(
    'second-dirty-warm-encodes-two',
    secondDirty.recoveryEncodes === 2 && secondDirty.recoveryCachedArchives === 2,
    secondDirty,
  )
  check(
    'second-dirty-zero-sync-encodes',
    secondDirty.recoverySyncEncodes === 0 && secondDirty.recoveryAsyncEncodes === 2,
    secondDirty,
  )
  await send('Page.reload')
  await waitApp('second-reload')
  await waitFor(`document.querySelector('[data-unsaved-recovery]') !== null`, 'recovery banner again')
  await evaluate(`document.querySelector('[data-unsaved-recovery-discard]').click()`)
  await sleep(500)
  s = await state()
  report.steps.afterDiscard = s
  check('discard-clears', s.dirty === 'false' && s.partCount === '0' && s.banner === false && s.snapshot === false, s)
  check(
    'discard-clears-recovery-cache',
    s.recoveryCachedArchives === 0,
    s,
  )

  // 5. Rapid edits then an immediate forced reload before the 400 ms debounce:
  // the lifecycle boundary flush persists the latest committed snapshot
  // synchronously (canonical fallback) and the reload recovers it.
  const rapid = await evaluate(`(() => {
    const api = window.lowpolyEditorApi
    const base0 = api.inspect().revision
    const added = api.execute({
      dslVersion: 1,
      baseRevision: base0,
      commands: [{ type: 'add-part', partId: 'rapid-recovery-box', primitive: 'box', name: 'Rapid Initial', position: { x: 0, y: 0, z: 0 }, scale: { x: 1.6, y: 1.6, z: 1.6 }, baseColor: [110, 150, 210, 255] }],
    })
    const base1 = api.inspect().revision
    const renamed = api.execute({
      dslVersion: 1,
      baseRevision: base1,
      commands: [{ type: 'set-part', partId: 'rapid-recovery-box', name: 'Rapid Latest' }],
    })
    window.addEventListener('beforeunload', () => {
      try {
        sessionStorage.setItem(
          'lowpoly-rapid-sync-encodes',
          document.querySelector('.app')?.dataset.recoverySyncEncodes ?? '',
        )
      } catch {}
    })
    return {
      added: added?.ok === true,
      renamed: renamed?.ok === true,
      revision: api.inspect().revision,
    }
  })()`)
  report.steps.rapidBeforeReload = rapid
  check('rapid-edits-applied', rapid.added && rapid.renamed, rapid)
  await send('Page.reload')
  await waitApp('rapid-forced-reload')
  await waitFor(`document.querySelector('[data-unsaved-recovery]') !== null`, 'rapid recovery banner', 120000)
  await waitFor(
    `[...document.querySelectorAll('.part-name')].some((node) => node.textContent === 'Rapid Latest')`,
    'rapid latest committed name recovered',
    120000,
  )
  const rapidRecovered = await state()
  const rapidSync = await evaluate(`Number(sessionStorage.getItem('lowpoly-rapid-sync-encodes') ?? NaN)`)
  report.steps.rapidAfterReload = { ...rapidRecovered, boundarySyncEncodes: rapidSync }
  check(
    'rapid-reload-latest-committed',
    rapidRecovered.dirty === 'true' &&
      rapidRecovered.revision === rapid.revision &&
      rapidRecovered.partCount === '1',
    { rapidRecovered, rapid },
  )
  check('rapid-reload-sync-boundary-fallback', rapidSync > 0, { rapidSync })
  await evaluate(`document.querySelector('[data-unsaved-recovery-discard]')?.click()`)
  await waitFor(
    `document.querySelector('[data-project-save]')?.dataset.projectDirty === 'false' && document.querySelector('.app')?.dataset.partCount === '0' && localStorage.getItem(${JSON.stringify(STORAGE_KEY)}) === null`,
    'rapid recovery discarded',
    120000,
  )

  // 6. Storage refusal: the snapshot cannot be written and a dirty unload is
  // blocked with the existing confirmation rule.
  await evaluate(`(() => {
    window.__lowpolyOriginalSetItem = Storage.prototype.setItem
    const original = window.__lowpolyOriginalSetItem
    Storage.prototype.setItem = function (key, value) {
      if (key === ${JSON.stringify(STORAGE_KEY)}) {
        throw new DOMException('QuotaExceededError', 'QuotaExceededError')
      }
      return original.call(this, key, value)
    }
    return true
  })()`)
  const refusal = await evaluate(`window.lowpolyEditorApi.execute({
    dslVersion: 1,
    baseRevision: window.lowpolyEditorApi.inspect().revision,
    commands: [{ type: 'add-part', partId: 'refusal-recovery-box', primitive: 'box', name: 'Refusal Box', position: { x: 0, y: 0, z: 0 }, scale: { x: 1.6, y: 1.6, z: 1.6 }, baseColor: [110, 150, 210, 255] }],
  })`)
  check('refusal-edit-applied', refusal?.ok === true, refusal)
  await waitFor(
    `Number(document.querySelector('.app')?.dataset.recoveryStorageFailures ?? 0) >= 1`,
    'refusal storage failure recorded',
    30000,
  )
  const refusalState = await state()
  const unloadBlocked = await evaluate(`(() => {
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    return event.defaultPrevented
  })()`)
  report.steps.storageRefusal = { ...refusalState, unloadBlocked }
  check(
    'storage-refusal-no-snapshot',
    refusalState.snapshot === false &&
      refusalState.dirty === 'true' &&
      refusalState.recoveryStorageFailures >= 1,
    refusalState,
  )
  check('storage-refusal-blocks-dirty-unload', unloadBlocked === true, { unloadBlocked })
  await evaluate(`(() => {
    Storage.prototype.setItem = window.__lowpolyOriginalSetItem
    delete window.__lowpolyOriginalSetItem
    return true
  })()`)
  await evaluate(`document.querySelector('[data-project-save]').click()`)
  await waitFor(
    `document.querySelector('[data-project-save]')?.dataset.projectDirty === 'false'`,
    'refusal project saved clean',
    120000,
  )
  await sleep(300)

  // 7. Over-limit payload: refusing to write past the bounded cap leaves the
  // previous snapshot intact and a normal schedule still persists.
  const overLimit = await evaluate(`(async () => {
    const docs = await import('/src/editor/document.fixtures.ts')
    const recovery = await import('/src/editor/unsavedRecovery.ts')
    const saved = docs.createSampleDocument()
    const current = {
      ...saved,
      parts: saved.parts.map((part, index) =>
        index === 0
          ? { ...part, position: { ...part.position, x: part.position.x + 1 } }
          : part,
      ),
    }
    const input = {
      document: current,
      savedDocument: saved,
      revision: 2,
      generation: 0,
      lifecycleGeneration: 0,
      savedRevision: 1,
      selection: { partIds: [], groupIds: [], faceIds: [] },
    }
    const map = new Map()
    const storage = {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => { map.set(key, value) },
      removeItem: (key) => { map.delete(key) },
    }
    const oversized = recovery.writeUnsavedRecovery(storage, input, {
      maxPayloadChars: 64,
    })
    const storedAfterOversized = map.has(recovery.UNSAVED_RECOVERY_STORAGE_KEY)
    const normal = recovery.writeUnsavedRecovery(storage, input)
    return {
      oversized,
      storedAfterOversized,
      normal,
      storedAfterNormal: map.has(recovery.UNSAVED_RECOVERY_STORAGE_KEY),
    }
  })()`)
  report.steps.overLimit = overLimit
  check(
    'over-limit-refuses-without-write',
    overLimit.oversized === false &&
      overLimit.storedAfterOversized === false &&
      overLimit.normal === true &&
      overLimit.storedAfterNormal === true,
    overLimit,
  )

  if (process.env.LOWPOLY_RECOVERY_MEASURE === '1') {
    const measurements = await runMeasurements()
    report.measurements = {
      result: measurements.result,
      fixtures: Object.fromEntries(
        Object.entries(measurements.fixtures).map(([name, entry]) => [
          name,
          {
            dispatchMs: entry.dispatchMs,
            storageMs: entry.storageMs,
            longestUiTaskMs: entry.longestUiTaskMs,
            counts: entry.counts,
          },
        ]),
      ),
    }
  }
  if (process.env.LOWPOLY_RECOVERY_GARDEN_DEMO === '1') {
    const gardenDemo = await runGardenDemo()
    report.gardenDemo = { result: gardenDemo.result, counts: gardenDemo.counts }
  }
  report.result = 'pass'
  writeFileSync(path.join(OUT, 'result.json'), `${JSON.stringify(report, null, 2)}\n`)
  console.log(JSON.stringify(report, null, 2))
} catch (error) {
  report.result = 'fail'
  report.error = error instanceof Error ? error.message : String(error)
  writeFileSync(path.join(OUT, 'result.json'), `${JSON.stringify(report, null, 2)}\n`)
  console.error(error)
  process.exitCode = 1
} finally {
  socket.close()
  chrome.kill('SIGTERM')
  await sleep(200)
  await vite.close()
  rmSync(PROFILE, { recursive: true, force: true })
}
