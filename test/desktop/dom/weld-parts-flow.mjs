/**
 * Parts-tab Weld check for lowpoly-modler-adg.10.
 *
 * Runs the real Vite app in headless Chrome. The marked camper fixture
 * (Saddle + Seat back, 12 painted faces) is encoded in-page through the
 * production archive encoder and opened through the real project file input,
 * so the click path is the shipped one end to end:
 * - a locked sibling disables Weld with the exact reason beside the button;
 * - the destination defaults to the last-selected part (picker convention);
 * - clicking Weld runs the bundled worker and fuses the pair into the single
 *   selected Saddle part with 10 faces (2 baked + 1 direct textured + 7 solid
 *   mapped/solid faces read back from the row), status reporting 12 -> 10;
 * - an immediate Cancel Weld click either cancels cleanly (2 parts, cancelled
 *   status) or loses the race to an already-applied weld, which is then undone
 *   back to the pair -- either terminal state alone is consistent;
 * - undo/redo restore and reapply the whole weld as one step;
 * - starting a Weld and immediately replacing the project ends on the fresh
 *   fixture either way (stale discard or applied-then-replaced);
 * - the welded part remains selectable in Shape and Paint modes.
 *
 * Deterministic cancel/stale/revision semantics, Shape/Paint edits, and the
 * save/reopen + GLB round-trip live in the vitest suite
 * `src/editor/weldPartsAction.test.ts`; this probe covers the real UI affordances.
 * Evidence lands under `evidence/lowpoly-modler-adg.10/`.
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
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-adg.10')
const FIXTURE = path.join(OUT, 'camper-weld.lowpoly')
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_WELD_PARTS_PORT ?? 4186)
const DEBUG_PORT = 9346
const PROFILE = path.join(OUT, 'chrome-profile-weld-parts')
const URL = `http://127.0.0.1:${PORT}/`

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
  if (message.id === undefined) return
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
    await sleep(100)
  }
  throw new Error(`timeout waiting for ${label}`)
}
async function screenshot(name) {
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(path.join(OUT, name), Buffer.from(shot.data, 'base64'))
}
const click = (selector) =>
  evaluate(`document.querySelector(${JSON.stringify(selector)})?.click()`)
const metaClick = (selector) =>
  evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (node === null) return false
    node.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true }))
    return true
  })()`)
const partIdByName = (name) =>
  evaluate(`(() => {
    const row = [...document.querySelectorAll('[data-part-id]')]
      .find((node) => node.querySelector('.part-name')?.textContent === ${JSON.stringify(name)})
    return row?.getAttribute('data-part-id') ?? null
  })()`)
const selectedRows = () =>
  evaluate(`[...document.querySelectorAll('.part-row[aria-pressed="true"]')]
    .map((row) => ({
      id: row.getAttribute('data-part-id'),
      name: row.querySelector('.part-name')?.textContent ?? '',
    }))`)
const partState = (id) =>
  evaluate(`(() => {
    const row = document.querySelector('[data-part-id="${id}"]')
    if (row === null) return null
    return {
      vertices: Number(row.getAttribute('data-vertex-count')),
      faces: Number(row.getAttribute('data-face-count')),
      mappedFaces: Number(row.getAttribute('data-mapped-face-count')),
      position: row.getAttribute('data-position'),
    }
  })()`)
const appState = () =>
  evaluate(`(() => {
    const app = document.querySelector('.app')
    return {
      partCount: Number(app?.getAttribute('data-part-count') ?? 0),
      mode: app?.getAttribute('data-editor-mode') ?? '',
      status:
        document.querySelector('.panel-status:not(.panel-status--error)')
          ?.textContent?.trim() ?? '',
    }
  })()`)
const weldState = () =>
  evaluate(`(() => {
    const button = document.querySelector('[data-weld-parts]')
    const select = document.querySelector('[data-weld-destination]')
    return {
      exists: button !== null,
      disabled: button?.disabled ?? null,
      title: button?.getAttribute('title') ?? '',
      reason:
        document.querySelector('[data-weld-block-reason]')?.textContent?.trim() ??
        '',
      destination: select?.value ?? '',
      destinationName: select?.selectedOptions?.[0]?.textContent ?? '',
      cancelExists: document.querySelector('[data-weld-cancel]') !== null,
      joinExists: document.querySelector('[data-join-parts]') !== null,
      joinDisabled: document.querySelector('[data-join-parts]')?.disabled ?? null,
    }
  })()`)
const setWeldDestination = (id) =>
  evaluate(`(() => {
    const select = document.querySelector('[data-weld-destination]')
    if (!(select instanceof HTMLSelectElement)) return false
    const setter = Object.getOwnPropertyDescriptor(
      HTMLSelectElement.prototype, 'value',
    ).set
    setter.call(select, ${JSON.stringify(id)})
    select.dispatchEvent(new Event('input', { bubbles: true }))
    select.dispatchEvent(new Event('change', { bubbles: true }))
    return select.value === ${JSON.stringify(id)}
  })()`)

async function keyZ({ meta = true, shift = false } = {}) {
  const modifiers = (meta ? 4 : 0) | (shift ? 8 : 0)
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: shift ? 'Z' : 'z',
    code: 'KeyZ',
    windowsVirtualKeyCode: 90,
    nativeVirtualKeyCode: 90,
    modifiers,
  })
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: shift ? 'Z' : 'z',
    code: 'KeyZ',
    windowsVirtualKeyCode: 90,
    nativeVirtualKeyCode: 90,
    modifiers,
  })
  await sleep(250)
}

const INIT = `(() => {
  window.isTauri = true
  let callbackId = 0
  window.__TAURI_INTERNALS__ = {
    transformCallback(callback) {
      callbackId += 1
      window.__TAURI_CALLBACKS = window.__TAURI_CALLBACKS || {}
      window.__TAURI_CALLBACKS[callbackId] = callback
      return callbackId
    },
    invoke() {
      return Promise.reject(new Error('offline weld check'))
    },
  }
})()`

await send('Page.enable')
await send('Runtime.enable')
await send('DOM.enable')
await send('Page.addScriptToEvaluateOnNewDocument', { source: INIT })
await send('Page.navigate', { url: URL })
await waitFor(`document.querySelector('.app') !== null`, 'app mount')
await waitFor(
  `document.querySelector('[data-project-file-input]') !== null`,
  'project input',
)
await send('Emulation.setDeviceMetricsOverride', {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  mobile: false,
})
await send('Emulation.setFocusEmulationEnabled', { enabled: true })
await send('Page.bringToFront')
await sleep(200)

// Encode the marked camper fixture through the production archive path.
const fixtureBase64 = await evaluate(`(async () => {
  const fx = await import('/src/editor/weldOperands.fixtures.ts')
  const store = await import('/src/storage/projectArchive.ts')
  const bytes = store.encodeProjectArchive(fx.createCamperWeldDocument())
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
})()`)
writeFileSync(FIXTURE, Buffer.from(fixtureBase64, 'base64'))

async function openFixture() {
  const documentNode = await send('DOM.getDocument', { depth: 0 })
  const inputNode = await send('DOM.querySelector', {
    nodeId: documentNode.root.nodeId,
    selector: '[data-project-file-input]',
  })
  await send('DOM.setFileInputFiles', {
    files: [FIXTURE],
    nodeId: inputNode.nodeId,
  })
}

await openFixture()
await waitFor(
  `document.querySelector('.app')?.getAttribute('data-part-count') === '2'`,
  'camper fixture open',
)
await sleep(300)

const saddle = await partIdByName('Saddle')
const seat = await partIdByName('Seat back')
if (saddle === null || seat === null) {
  throw new Error('camper fixture is missing Saddle / Seat back rows')
}

const report = { ids: { saddle, seat } }

async function selectBothIntoSaddle() {
  await click(`[data-part-id="${saddle}"]`)
  await metaClick(`[data-part-id="${seat}"]`)
  await waitFor(
    `document.querySelectorAll('.part-row[aria-pressed="true"]').length === 2`,
    'both camper parts selected',
  )
  await sleep(150)
}

// Both selected: destination defaults to the last-selected part (Seat back).
await selectBothIntoSaddle()
report.defaultDestination = await weldState()
await setWeldDestination(saddle)
await sleep(150)
report.saddleDestination = await weldState()
report.before = {
  app: await appState(),
  selected: await selectedRows(),
  saddle: await partState(saddle),
  seat: await partState(seat),
}
await screenshot('before-weld.png')

// Locked sibling disables Weld with the reason beside the button.
await click(`[data-part-toggle-lock="${seat}"]`)
await sleep(200)
report.locked = await weldState()
await click(`[data-part-toggle-lock="${seat}"]`)
await sleep(200)
report.unlocked = await weldState()

// Cancel attempt: click Weld, then hit Cancel Weld as soon as it appears.
// Either a clean cancellation or a completed weld (undone here) is consistent.
await click('[data-weld-parts]')
let cancelSeen = false
for (let attempt = 0; attempt < 400 && !cancelSeen; attempt += 1) {
  cancelSeen = (await weldState()).cancelExists === true
  if (!cancelSeen) await sleep(5)
}
if (cancelSeen) {
  await click('[data-weld-cancel]')
}
await waitFor(
  `document.querySelector('.panel-status:not(.panel-status--error)')?.textContent?.includes('cancelled') === true
   || document.querySelector('.app')?.getAttribute('data-part-count') === '1'`,
  'cancel attempt terminal state',
)
await sleep(300)
report.cancelAttempt = {
  cancelSeen,
  app: await appState(),
  saddle: await partState(saddle),
}
if (report.cancelAttempt.app.partCount === 1) {
  report.cancelAttempt.outcome = 'completed-before-cancel'
  await keyZ({ meta: true })
  await waitFor(
    `document.querySelector('.app')?.getAttribute('data-part-count') === '2'`,
    'undo raced weld',
  )
  await selectBothIntoSaddle()
  await setWeldDestination(saddle)
  await sleep(150)
} else {
  report.cancelAttempt.outcome = 'cancelled'
}

// The real weld: one click through the worker fuses 12 faces into 10.
await click('[data-weld-parts]')
await waitFor(
  `document.querySelector('.app')?.getAttribute('data-part-count') === '1'`,
  'weld applied',
  90000,
)
await sleep(300)
report.welded = {
  app: await appState(),
  selected: await selectedRows(),
  saddle: await partState(saddle),
}
await screenshot('after-weld.png')

// Shape and Paint modes reach the welded part.
await click('[data-tool="shape"]')
await sleep(250)
report.shapeMode = {
  app: await appState(),
  shapeHud: await evaluate(`document.querySelector('[data-shape-hud]') !== null`),
  selected: await selectedRows(),
}
await click('[data-tool="shape"]')
await sleep(200)
await click('[data-tool="paint"]')
await sleep(250)
report.paintMode = {
  app: await appState(),
  selected: await selectedRows(),
}
await click('[data-tool="paint"]')
await sleep(200)

// One undo restores both painted parts; redo reapplies the weld.
await keyZ({ meta: true })
await waitFor(
  `document.querySelector('.app')?.getAttribute('data-part-count') === '2'`,
  'undo weld',
)
report.undo = { app: await appState(), saddle: await partState(saddle) }
await keyZ({ meta: true, shift: true })
await waitFor(
  `document.querySelector('.app')?.getAttribute('data-part-count') === '1'`,
  'redo weld',
)
report.redo = { app: await appState(), saddle: await partState(saddle) }
await screenshot('redo-weld.png')

// Back to the pair, then weld + immediate project replacement: the final
// state is the fresh fixture regardless of which side of the race lands.
await keyZ({ meta: true })
await waitFor(
  `document.querySelector('.app')?.getAttribute('data-part-count') === '2'`,
  'undo weld before stale attempt',
)
await selectBothIntoSaddle()
await setWeldDestination(saddle)
await sleep(150)
await click('[data-weld-parts]')
await openFixture()
// Either race outcome ends at the fresh fixture (see checks below): the
// replacement cancels the in-flight weld, or the weld commits first and
// the now-dirty project pauses on the confirmation dialog, which we
// discard through. (15i: the weld started beating the file decode.)
await waitFor(
  `document.querySelector('.panel-status:not(.panel-status--error)')?.textContent?.includes('fresh edit history') === true
   || document.querySelector('[data-dirty-project-dialog]') !== null`,
  'project replaced during weld (or dirty confirmation)',
  90000,
)
if ((await evaluate(`document.querySelector('[data-dirty-project-dialog]') !== null`)) === true) {
  await click('[data-dirty-project-discard]')
  await waitFor(
    `document.querySelector('.panel-status:not(.panel-status--error)')?.textContent?.includes('fresh edit history') === true`,
    'fresh fixture after discarding raced weld',
    90000,
  )
}
await sleep(300)
report.staleAttempt = {
  app: await appState(),
  saddle: await partState(saddle),
  seat: await partState(seat),
}

report.checks = {
  fixtureOpen:
    report.before.app.partCount === 2 &&
    report.before.saddle.faces === 6 &&
    report.before.seat.faces === 6,
  defaultDestinationIsLastSelected:
    report.defaultDestination.destination === seat &&
    report.defaultDestination.destinationName === 'Seat back',
  pickerSelectsSaddle:
    report.saddleDestination.destination === saddle &&
    report.saddleDestination.disabled === false,
  joinPreservedBesideWeld:
    report.saddleDestination.joinExists === true,
  lockedBlockedWithReason:
    report.locked.disabled === true &&
    /Locked/u.test(report.locked.title) &&
    /Locked/u.test(report.locked.reason) &&
    report.unlocked.disabled === false,
  cancelTerminalConsistent:
    report.cancelAttempt.outcome === 'cancelled'
      ? report.cancelAttempt.app.partCount === 2 &&
        /cancelled/u.test(report.cancelAttempt.app.status)
      : report.cancelAttempt.outcome === 'completed-before-cancel' &&
        report.cancelAttempt.saddle.faces === 10,
  weldOnePartTenFaces:
    report.welded.app.partCount === 1 &&
    report.welded.saddle.faces === 10 &&
    report.welded.selected.length === 1 &&
    report.welded.selected[0].id === saddle,
  weldStatusReportsCounts:
    /12 → 10 faces/u.test(report.welded.app.status),
  weldPaintedFaces:
    report.welded.saddle.mappedFaces === 3,
  shapeModeReachesWeldedPart:
    report.shapeMode.app.mode === 'shape' &&
    report.shapeMode.shapeHud === true &&
    report.shapeMode.selected.length === 1 &&
    report.shapeMode.selected[0].id === saddle,
  paintModeReachesWeldedPart:
    report.paintMode.app.mode === 'paint' &&
    report.paintMode.selected.length === 1 &&
    report.paintMode.selected[0].id === saddle,
  undoOnce:
    report.undo.app.partCount === 2 &&
    report.undo.saddle.faces === 6 &&
    /^Undo$/u.test(report.undo.app.status),
  redoOnce:
    report.redo.app.partCount === 1 &&
    report.redo.saddle.faces === 10 &&
    /^Redo$/u.test(report.redo.app.status),
  staleReplacementEndsFresh:
    report.staleAttempt.app.partCount === 2 &&
    report.staleAttempt.saddle.faces === 6 &&
    report.staleAttempt.seat.faces === 6 &&
    /fresh edit history/u.test(report.staleAttempt.app.status),
}

writeFileSync(
  path.join(OUT, 'weld-parts-check.json'),
  JSON.stringify(report, null, 2),
)
console.log(JSON.stringify(report.checks, null, 2))
console.log(
  JSON.stringify(
    {
      cancelOutcome: report.cancelAttempt.outcome,
      cancelSeen: report.cancelAttempt.cancelSeen,
    },
    null,
    2,
  ),
)
socket.close()
chrome.kill('SIGTERM')
await vite.close()
await sleep(250)
rmSync(PROFILE, { recursive: true, force: true })

const failed = Object.entries(report.checks).filter(
  ([, value]) => value !== true,
)
if (failed.length > 0) {
  console.error('failed checks:', failed.map(([name]) => name).join(', '))
  process.exitCode = 1
}
