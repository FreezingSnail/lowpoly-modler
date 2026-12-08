/**
 * Parts-tab Join Parts check for lowpoly-modler-e9g.5.
 *
 * Runs the real Vite app in headless Chrome, loads the painted example
 * project, and drives the Parts context actions:
 * - locked, hidden and mixed-parent selections disable Join with a reason;
 * - two painted sibling parts join into the primary part as one row;
 * - one undo restores both rows and redo reapplies the join;
 * - Group still creates a pivot from sibling rows.
 *
 * Persistence, placement and paint are covered by the vitest round-trip suite;
 * the browser pass stays focused on the UI rules that need real DOM events.
 */
import { spawn } from 'node:child_process'
import {
  mkdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
)
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-e9g.5')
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
const PORT = Number(process.env.LOWPOLY_JOIN_PARTS_PORT ?? 4185)
const PROFILE = path.join(OUT, 'chrome-profile')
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
    '--remote-debugging-port=9345',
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
      const list = await fetch('http://127.0.0.1:9345/json/list').then((r) =>
        r.json(),
      )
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
    throw new Error(result.exceptionDetails.text)
  }
  return result.result.value
}
async function waitFor(expression, label, timeout = 20000) {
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
const setSearch = (value) =>
  evaluate(`(() => {
    const input = document.querySelector('[data-parts-search]')
    if (!(input instanceof HTMLInputElement)) return false
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, ${JSON.stringify(value)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
const clickText = (text) =>
  evaluate(
    `[...document.querySelectorAll('button')]
      .find((button) => button.textContent?.trim() === ${JSON.stringify(text)})
      ?.click()`,
  )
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
const joinState = () =>
  evaluate(`(() => {
    const button = document.querySelector('[data-join-parts]')
    const select = document.querySelector('[data-join-destination]')
    return {
      exists: button !== null,
      disabled: button?.disabled ?? null,
      title: button?.getAttribute('title') ?? '',
      destination: select?.value ?? '',
      destinationName: select?.selectedOptions?.[0]?.textContent ?? '',
    }
  })()`)
const partState = async (id) => {
  const rows = await evaluate(`(() => {
    const row = document.querySelector('[data-part-id="${id}"]')
    if (row === null) return null
    return {
      vertices: Number(row.getAttribute('data-vertex-count')),
      faces: Number(row.getAttribute('data-face-count')),
      position: row.getAttribute('data-position'),
      mappedFaces: Number(row.getAttribute('data-mapped-face-count')),
    }
  })()`)
  return rows
}
const appState = () =>
  evaluate(`(() => {
    const app = document.querySelector('.app')
    return {
      partCount: Number(app?.getAttribute('data-part-count') ?? 0),
      selectedGroup: app?.getAttribute('data-selected-group-id') ?? '',
      status: document.querySelector('.panel-status:not(.panel-status--error)')?.textContent?.trim() ?? '',
      joinButtonDisabled: document.querySelector('[data-join-parts]')?.disabled ?? null,
    }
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
      return Promise.reject(new Error('offline join check'))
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

const documentNode = await send('DOM.getDocument', { depth: 0 })
const inputNode = await send('DOM.querySelector', {
  nodeId: documentNode.root.nodeId,
  selector: '[data-project-file-input]',
})
await send('DOM.setFileInputFiles', {
  files: [FIXTURE],
  nodeId: inputNode.nodeId,
})
await waitFor(
  `document.querySelector('.app')?.getAttribute('data-part-count') === '5'`,
  'fixture open',
)
await sleep(300)

const hinge = await partIdByName('HingeBase')
const arm = await partIdByName('ArmBase')
const door = await partIdByName('Door')
if (hinge === null || arm === null || door === null) {
  throw new Error('fixture is missing expected painted parts')
}

const report = { ids: { hinge, arm, door } }

// Locked and hidden siblings make Join unavailable with the exact reason.
await click(`[data-part-id="${hinge}"]`)
await metaClick(`[data-part-id="${arm}"]`)
await waitFor(
  `document.querySelectorAll('.part-row[aria-pressed="true"]').length === 2`,
  'two selected parts',
)
await click(`[data-part-toggle-lock="${arm}"]`)
await sleep(150)
report.locked = await joinState()
await click(`[data-part-toggle-lock="${arm}"]`)
await click(`[data-part-toggle-hidden="${arm}"]`)
await sleep(150)
await click(`[data-part-id="${arm}"]`)
await metaClick(`[data-part-id="${hinge}"]`)
await sleep(150)
report.hidden = await joinState()
await click(`[data-part-toggle-hidden="${arm}"]`)

// Mixed parents are rejected before any document edit.
await click(`[data-part-id="${hinge}"]`)
await metaClick(`[data-part-id="${door}"]`)
await sleep(150)
report.mixedParent = await joinState()

// Two painted sibling parts join into the primary (last-selected) part.
await click(`[data-part-id="${hinge}"]`)
await metaClick(`[data-part-id="${arm}"]`)
await sleep(150)
report.before = {
  app: await appState(),
  selected: await selectedRows(),
  join: await joinState(),
  hinge: await partState(hinge),
  arm: await partState(arm),
}
await screenshot('before-join.png')

// A filter that hides the destination must be cleared by the join reveal.
await setSearch('Hinge')
await waitFor(
  `document.querySelectorAll('[data-part-id]').length === 1`,
  'filter hides destination',
)
report.filteredBeforeJoin = await appState()

await click('[data-join-parts]')
await waitFor(
  `document.querySelector('.app')?.getAttribute('data-part-count') === '4'`,
  'join applied',
)
await sleep(250)
report.joined = {
  app: await appState(),
  selected: await selectedRows(),
  join: await joinState(),
  part: await partState(arm),
  search: await evaluate(
    `document.querySelector('[data-parts-search]')?.value ?? null`,
  ),
  hingeRowExists:
    (await evaluate(
      `document.querySelector('[data-part-id="${hinge}"]') !== null`,
    )) === true,
}
await screenshot('after-join.png')

// One undo restores both rows, and redo reapplies the same join.
await keyZ({ meta: true })
await waitFor(
  `document.querySelector('.app')?.getAttribute('data-part-count') === '5'`,
  'undo join',
)
report.undo = await appState()
await keyZ({ meta: true, shift: true })
await waitFor(
  `document.querySelector('.app')?.getAttribute('data-part-count') === '4'`,
  'redo join',
)
report.redo = await appState()

// Group still works on two fresh sibling rows.
await evaluate(`document.querySelector('.add-button')?.click()`)
await waitFor(
  `document.querySelectorAll('.add-menu button').length > 0`,
  'add menu',
)
await clickText('Box')
await evaluate(`document.querySelector('.add-button')?.click()`)
await waitFor(
  `document.querySelectorAll('.add-menu button').length > 0`,
  'add menu again',
)
await clickText('Box')
await sleep(250)
const boxRows = await evaluate(`[...document.querySelectorAll('[data-part-id]')]
  .filter((row) => row.querySelector('.part-name')?.textContent?.startsWith('Box'))
  .map((row) => row.getAttribute('data-part-id'))`)
if (boxRows.length < 2) {
  throw new Error(`expected two Box rows, saw ${JSON.stringify(boxRows)}`)
}
await click(`[data-part-id="${boxRows[0]}"]`)
await metaClick(`[data-part-id="${boxRows[1]}"]`)
await sleep(120)
const groupBefore = await appState()
await clickText('Group')
await sleep(250)
report.group = {
  before: groupBefore,
  after: await appState(),
  groupRows: await evaluate(
    `document.querySelectorAll('[data-group-row]').length`,
  ),
}
await screenshot('group-still-works.png')

writeFileSync(
  path.join(OUT, 'browser-check.json'),
  JSON.stringify(report, null, 2),
)

report.checks = {
  joinBesideGroup:
    report.before.join.exists === true &&
    report.before.join.disabled === false,
  lockedRejected:
    report.locked.disabled === true && /Locked/u.test(report.locked.title),
  hiddenRejected:
    report.hidden.disabled === true && /Hidden/u.test(report.hidden.title),
  mixedParentRejected:
    report.mixedParent.disabled === true &&
    /sibling/u.test(report.mixedParent.title),
  primaryIsDestination:
    report.before.join.destination === arm &&
    report.before.join.destinationName === 'ArmBase',
  oneSelectedRow:
    report.joined.selected.length === 1 &&
    report.joined.selected[0].id === arm &&
    report.joined.selected[0].name === 'ArmBase' &&
    report.joined.hingeRowExists === false &&
    report.joined.app.selectedGroup === '',
  revealAfterJoin:
    report.filteredBeforeJoin.partCount === 5 &&
    report.joined.search === '' &&
    report.joined.app.partCount === 4,
  appearanceMerged:
    report.joined.part.vertices ===
      report.before.hinge.vertices + report.before.arm.vertices &&
    report.joined.part.faces ===
      report.before.hinge.faces + report.before.arm.faces &&
    report.joined.part.position === report.before.arm.position &&
    report.joined.part.mappedFaces ===
      report.before.hinge.mappedFaces + report.before.arm.mappedFaces,
  joinedStatus: /Joined 2 parts/u.test(report.joined.app.status),
  undoOnce:
    report.undo.partCount === 5 && /^Undo$/u.test(report.undo.status),
  redoOnce:
    report.redo.partCount === 4 && /^Redo$/u.test(report.redo.status),
  groupStillWorks:
    report.group.after.selectedGroup !== '' &&
    report.group.after.selectedGroup !== report.group.before.selectedGroup,
}

writeFileSync(path.join(OUT, 'browser-check.json'), JSON.stringify(report, null, 2))
console.log(JSON.stringify(report.checks, null, 2))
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
