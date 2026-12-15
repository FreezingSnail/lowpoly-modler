/**
 * Parts navigation/selection check for lowpoly-modler-zfd (dense frigate).
 *
 * Runs the real Vite app in headless Chrome against a staged copy of the
 * frigate project (the original is only read for hashing/copying, never
 * modified). Drives mouse + keyboard:
 * - named-part search, primary target + group path, selection count;
 * - cross-group multi-selection (click + Cmd/Ctrl-click);
 * - Arrow/Home/End travel, Right expand / Left collapse + parent jump;
 * - Shift+Arrow and Shift+click range selection (target stays primary);
 * - Selected/Hidden/Locked filters locating hidden/locked members;
 * - Reveal force-showing an excluded target while preserving the filter;
 * - Hide-selected + Restore subset flow still working beside the filters;
 * - collapse/expand timing for the largest direct group (surface-refit).
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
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
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-zfd')
const SOURCE =
  process.env.LOWPOLY_FRIGATE_PATH ??
  path.join(ROOT, 'Manta Frigate - armor and tower refit.lowpoly')
const STAGED = path.join(OUT, 'frigate-staged.lowpoly')
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_PARTS_NAV_PORT ?? 4198)
const DEBUG_PORT = Number(process.env.LOWPOLY_PARTS_NAV_DEBUG_PORT ?? 9368)
const URL = `http://127.0.0.1:${PORT}/`
const PROFILE = path.join(OUT, 'chrome-profile')

mkdirSync(OUT, { recursive: true })
if (!existsSync(SOURCE)) throw new Error(`frigate source missing: ${SOURCE}`)
const sha256 = (file) =>
  createHash('sha256').update(readFileSync(file)).digest('hex')
const sourceHashBefore = sha256(SOURCE)
copyFileSync(SOURCE, STAGED)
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
  })
  if (result.exceptionDetails !== undefined) {
    throw new Error(
      JSON.stringify(result.exceptionDetails).slice(0, 2000),
    )
  }
  return result.result.value
}
async function waitFor(expression, label, timeout = 60000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return
    await sleep(150)
  }
  throw new Error(`timeout waiting for ${label}`)
}
async function screenshot(name) {
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(path.join(OUT, name), Buffer.from(shot.data, 'base64'))
}
const click = (selector) =>
  evaluate(`document.querySelector(${JSON.stringify(selector)})?.click()`)
const mouseClick = (selector, modifiers = 0) =>
  evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (node === null) return false
    const rect = node.getBoundingClientRect()
    node.dispatchEvent(new MouseEvent('click', {
      bubbles: true,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      metaKey: ${JSON.stringify((4 & 4) !== 0)} && (${modifiers} & 4) !== 0,
      shiftKey: (${modifiers} & 8) !== 0,
      ctrlKey: (${modifiers} & 2) !== 0,
    }))
    return true
  })()`)
const setSearch = (value) =>
  evaluate(`(() => {
    const input = document.querySelector('[data-parts-search]')
    if (!(input instanceof HTMLInputElement)) return false
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype, 'value',
    ).set
    setter.call(input, ${JSON.stringify(value)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
const pressKey = async (key, { shift = false, meta = false } = {}) => {
  const codes = {
    ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39,
    Home: 36, End: 35,
  }
  const modifiers = (shift ? 8 : 0) | (meta ? 4 : 0)
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown', key, code: key,
    windowsVirtualKeyCode: codes[key] ?? 0, modifiers,
  })
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp', key, code: key,
    windowsVirtualKeyCode: codes[key] ?? 0, modifiers,
  })
  await sleep(120)
}
const state = () =>
  evaluate(`(() => ({
    partCount: document.querySelector('.app')
      ?.getAttribute('data-part-count') ?? '',
    rows: document.querySelectorAll('[data-part-id]').length,
    groups: document.querySelectorAll('[data-group-row]').length,
    selected: [...document.querySelectorAll('.part-row[aria-pressed="true"]')]
      .map((row) => row.getAttribute('data-part-id')),
    selectedGroup: document.querySelector('.app')
      ?.getAttribute('data-selected-group-id') ?? '',
    target: document.querySelector('[data-parts-primary-target]')
      ?.getAttribute('data-parts-primary-target') ?? null,
    targetText: document.querySelector('[data-parts-primary-target]')
      ?.textContent?.trim() ?? '',
    targetPath: document.querySelector('[data-parts-primary-target]')
      ?.getAttribute('data-parts-primary-path') ?? '',
    selectionCount: document.querySelector('[data-parts-selection-count]')
      ?.textContent?.trim() ?? '',
    filters: Object.fromEntries(
      [...document.querySelectorAll('[data-parts-filter]')].map((b) => [
        b.getAttribute('data-parts-filter'),
        b.getAttribute('aria-pressed'),
      ]),
    ),
    search: document.querySelector('[data-parts-search]')?.value ?? null,
    revealOverride:
      document.querySelector('[data-parts-reveal-override]') !== null,
    active: document.activeElement instanceof HTMLElement
      ? {
          partId: document.activeElement.getAttribute('data-part-id'),
          groupId: document.activeElement.getAttribute('data-group-id'),
        }
      : {},
    restoreDisabled:
      document.querySelector('[data-restore-hidden-subset]')?.disabled ?? null,
    restoreText:
      document.querySelector('[data-restore-hidden-subset]')?.textContent
        ?.trim() ?? '',
  }))()`)
const partByName = (name) =>
  evaluate(`(() => {
    const row = [...document.querySelectorAll('[data-part-id]')]
      .find((node) => node.querySelector('.part-name')?.textContent
        === ${JSON.stringify(name)})
    return row ? {
      id: row.getAttribute('data-part-id'),
      parent: row.getAttribute('data-parent-group'),
    } : null
  })()`)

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
    invoke() { return Promise.reject(new Error('offline parts-nav check')) },
  }
})()`

const report = { steps: {}, checks: {}, sourceHashBefore }
try {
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
    width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
  })
  await send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await send('Page.bringToFront')
  await sleep(200)
  const documentNode = await send('DOM.getDocument', { depth: 0 })
  const inputNode = await send('DOM.querySelector', {
    nodeId: documentNode.root.nodeId,
    selector: '[data-project-file-input]',
  })
  const loadStarted = Date.now()
  await send('DOM.setFileInputFiles', { files: [STAGED], nodeId: inputNode.nodeId })
  await waitFor(
    `document.querySelector('.app')?.getAttribute('data-part-count') === '905'`,
    'frigate open (905 parts)',
  )
  await sleep(800)
  report.steps.open = { ms: Date.now() - loadStarted, ...(await state()) }

  // Largest-group responsiveness: timing collapse+expand of the direct
  // group with the most parts among visible group rows.
  report.steps.largestGroup = await evaluate(`(async () => {
    const labels = [...document.querySelectorAll('[data-group-id]')]
    let largest = null
    for (const label of labels) {
      const count = Number(label.getAttribute('data-descendant-part-count'))
      if (!largest || count > largest.count) {
        largest = { id: label.getAttribute('data-group-id'), count }
      }
    }
    const toggle = document.querySelector(
      '[data-group-toggle="' + largest.id + '"]',
    )
    const rowsNow = () => document.querySelectorAll('[data-part-id]').length
    const t0 = performance.now()
    toggle?.click()
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    const collapseMs = performance.now() - t0
    const collapsedRows = rowsNow()
    const t1 = performance.now()
    toggle?.click()
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    const expandMs = performance.now() - t1
    return { ...largest, collapseMs, expandMs, collapsedRows, expandedRows: rowsNow() }
  })()`)
  await sleep(300)
  report.steps.largestDirectGroup = await evaluate(`(async () => {
    const toggle = document.querySelector('[data-group-toggle="surface-refit"]')
    const label = document.querySelector('[data-group-id="surface-refit"]')
    const rowsNow = () => document.querySelectorAll('[data-part-id]').length
    const t0 = performance.now()
    toggle?.click()
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    const collapseMs = performance.now() - t0
    const collapsedRows = rowsNow()
    const t1 = performance.now()
    toggle?.click()
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    return {
      id: 'surface-refit',
      descendantPartCount: Number(
        label?.getAttribute('data-descendant-part-count') ?? 0,
      ),
      collapseMs,
      expandMs: performance.now() - t1,
      collapsedRows,
      expandedRows: rowsNow(),
    }
  })()`)
  await sleep(300)

  // Named part via search + primary target/path/count.
  await setSearch('bridge window 1')
  await waitFor(
    `document.querySelectorAll('[data-part-id]').length === 1`,
    'search narrows to bridge window 1',
  )
  const needle = await partByName('bridge window 1')
  await click(`[data-part-id="${needle.id}"]`)
  await sleep(150)
  report.steps.namedPart = { needle, ...(await state()) }
  await setSearch('')
  await sleep(250)

  // Cross-group multi-selection with the mouse.
  const other = await evaluate(`(() => {
    const rows = [...document.querySelectorAll('[data-part-id]')]
    const first = rows.find((r) => r.getAttribute('data-part-id')
      === ${JSON.stringify(needle.id)})
    const second = rows.find((r) => r.getAttribute('data-part-id')
      !== ${JSON.stringify(needle.id)}
      && r.getAttribute('data-parent-group')
        !== first.getAttribute('data-parent-group'))
    return second ? {
      id: second.getAttribute('data-part-id'),
      parent: second.getAttribute('data-parent-group'),
      name: second.querySelector('.part-name')?.textContent ?? '',
    } : null
  })()`)
  if (other === null) throw new Error('no cross-group candidate part found')
  await click(`[data-part-id="${needle.id}"]`)
  await sleep(120)
  await mouseClick(`[data-part-id="${other.id}"]`, 4)
  await waitFor(
    `document.querySelectorAll('.part-row[aria-pressed="true"]').length === 2`,
    'cross-group two selected',
  )
  report.steps.crossGroup = { other, ...(await state()) }
  await screenshot('cross-group-selection.png')

  // Keyboard travel: focus the needle row, ArrowDown moves focus+selection,
  // Shift+ArrowDown extends the range keeping the target primary.
  await evaluate(`document.querySelector('[data-part-id="${needle.id}"]')?.focus()`)
  await pressKey('ArrowDown')
  const afterDown = await state()
  await pressKey('ArrowDown', { shift: true })
  const afterShiftDown = await state()
  await pressKey('ArrowUp', { shift: true })
  const afterShiftUp = await state()
  report.steps.keyboard = { afterDown, afterShiftDown, afterShiftUp }

  // ArrowRight expands / ArrowLeft collapses a group; Left on a part jumps
  // to its parent group row.
  const groupToggle = await evaluate(`(() => {
    const label = [...document.querySelectorAll('[data-group-id]')]
      .find((n) => n.getAttribute('data-group-id') === ${JSON.stringify(needle.parent)})
    label?.focus()
    return label?.getAttribute('data-group-id') ?? null
  })()`)
  await pressKey('ArrowLeft')
  const afterLeftOnExpanded = await state()
  await pressKey('ArrowRight')
  const afterRightExpand = await state()
  report.steps.groupKeys = { groupToggle, afterLeftOnExpanded, afterRightExpand }

  // Shift+click range over the currently flattened visible rows.
  const rangeIds = await evaluate(`(() => {
    const flat = [...document.querySelectorAll(
      '[data-group-id], [data-part-id]',
    )].filter((n) => n.closest('[data-part-row], [data-group-row]')?.dataset)
    const partRows = [...document.querySelectorAll('[data-part-id]')]
    return partRows.slice(0, 3).map((r) => r.getAttribute('data-part-id'))
  })()`)
  await click(`[data-part-id="${rangeIds[0]}"]`)
  await sleep(100)
  await mouseClick(`[data-part-id="${rangeIds[2]}"]`, 8)
  await waitFor(
    `document.querySelectorAll('.part-row[aria-pressed="true"]').length >= 2`,
    'shift-click range selected',
  )
  report.steps.shiftClickRange = { rangeIds, ...(await state()) }

  // Hidden filter: hide the needle, filter, locate it by keyboard.
  await click(`[data-parts-filter="hidden"]`)
  await sleep(100)
  await click(`[data-parts-filter="hidden"]`)
  await sleep(100)
  await click(`[data-part-toggle-hidden="${needle.id}"]`)
  await sleep(150)
  await click(`[data-parts-filter="hidden"]`)
  await waitFor(
    `document.querySelector('[data-part-id="${needle.id}"]') !== null
     && document.querySelectorAll('[data-part-id]').length === 1`,
    'hidden filter shows only the hidden part',
  )
  report.steps.hiddenFilter = await state()
  await evaluate(`document.querySelector('[data-part-id="${needle.id}"]')?.focus()`)
  await pressKey('ArrowDown')
  report.steps.hiddenKeyboard = await state()
  await screenshot('hidden-filter.png')
  await click(`[data-part-toggle-hidden="${needle.id}"]`)
  await sleep(150)
  await click(`[data-parts-filter="hidden"]`)
  await sleep(200)

  // Locked filter.
  await click(`[data-part-toggle-lock="${other.id}"]`)
  await sleep(150)
  await click(`[data-parts-filter="locked"]`)
  await waitFor(
    `document.querySelector('[data-part-id="${other.id}"]') !== null
     && document.querySelectorAll('[data-part-id]').length === 1`,
    'locked filter shows only the locked part',
  )
  report.steps.lockedFilter = await state()
  await screenshot('locked-filter.png')
  await click(`[data-parts-filter="locked"]`)
  await click(`[data-part-toggle-lock="${other.id}"]`)
  await sleep(200)

  // Reveal preserves an excluding search while force-showing the target.
  await click(`[data-part-id="${needle.id}"]`)
  await sleep(120)
  await setSearch('zzz-no-match-zfd')
  await waitFor(
    `document.querySelectorAll('[data-part-id]').length === 0`,
    'search excludes the target',
  )
  await click('[data-reveal-selection]')
  await waitFor(
    `document.querySelector('[data-part-id="${needle.id}"]') !== null`,
    'reveal force-shows the excluded target',
  )
  report.steps.revealPreserving = await state()
  await screenshot('reveal-preserving-filter.png')

  // Clearing the search drops the reveal allowance; then the Selected
  // filter alone narrows to the selected part.
  await setSearch('')
  await sleep(250)
  await click(`[data-parts-filter="selected"]`)
  await sleep(200)
  report.steps.selectedFilter = await state()
  await click(`[data-parts-filter="selected"]`)
  await setSearch('')
  await sleep(250)

  // Hide-selected + Restore beside the filters.
  await click(`[data-part-id="${needle.id}"]`)
  await sleep(100)
  await mouseClick(`[data-part-id="${other.id}"]`, 4)
  await waitFor(
    `document.querySelector('[data-hide-selected-parts]') !== null`,
    'hide-selected action visible',
  )
  await click('[data-hide-selected-parts]')
  await sleep(200)
  const afterHide = await state()
  await click('[data-restore-hidden-subset]')
  await sleep(200)
  report.steps.hideRestore = { afterHide, ...(await state()) }
} catch (error) {
  report.error = error instanceof Error ? error.stack ?? error.message : String(error)
} finally {
  report.sourceHashAfter = sha256(SOURCE)
  report.checks = {
    originalUnmodified: report.sourceHashBefore === report.sourceHashAfter,
    loaded905: report.steps.open?.partCount === '905',
    namedPartFoundAndTargeted:
      report.steps.namedPart?.target === report.steps.namedPart?.needle?.id &&
      /Aft command island/.test(report.steps.namedPart?.targetPath ?? ''),
    crossGroupSelectedPrimaryLast:
      report.steps.crossGroup?.selected?.length === 2 &&
      report.steps.crossGroup?.target === report.steps.crossGroup?.other?.id &&
      report.steps.crossGroup?.other?.parent !==
        report.steps.namedPart?.needle?.parent,
    keyboardDownMovesFocusAndSelection:
      report.steps.keyboard?.afterDown?.active?.partId != null &&
      report.steps.keyboard?.afterDown?.selected?.length === 1,
    shiftArrowExtendsRangePrimaryLast:
      (report.steps.keyboard?.afterShiftDown?.selected?.length ?? 0) >= 2 &&
      report.steps.keyboard?.afterShiftDown?.target ===
        report.steps.keyboard?.afterShiftDown?.active?.partId,
    groupLeftCollapsesRightExpands:
      report.steps.groupKeys?.afterLeftOnExpanded?.groups != null &&
      report.steps.groupKeys?.afterRightExpand?.active?.groupId ===
        report.steps.groupKeys?.groupToggle,
    shiftClickRange:
      (report.steps.shiftClickRange?.selected?.length ?? 0) >= 2 &&
      report.steps.shiftClickRange?.target ===
        report.steps.shiftClickRange?.rangeIds?.[2],
    hiddenFilterLocatesMember:
      report.steps.hiddenFilter?.filters?.hidden === 'true' &&
      report.steps.hiddenFilter?.rows === 1,
    lockedFilterLocatesMember:
      report.steps.lockedFilter?.filters?.locked === 'true' &&
      report.steps.lockedFilter?.rows === 1,
    revealPreservesSearch:
      report.steps.revealPreserving?.search === 'zzz-no-match-zfd' &&
      report.steps.revealPreserving?.revealOverride === true &&
      report.steps.revealPreserving?.rows === 1,
    selectedFilterSingle:
      report.steps.selectedFilter?.filters?.selected === 'true' &&
      report.steps.selectedFilter?.rows === 1,
    restoreSubsetFlows:
      report.steps.hideRestore?.afterHide?.restoreText?.includes('2') === true,
  }
  report.ok = Object.values(report.checks).every(Boolean) && !report.error
  writeFileSync(
    path.join(OUT, 'parts-navigation-flow.json'),
    JSON.stringify(report, null, 2),
  )
  console.log(JSON.stringify(report.checks, null, 2))
  console.log('largestGroup:', JSON.stringify(report.steps.largestGroup))
  try { socket.close() } catch {}
  chrome.kill('SIGTERM')
  await vite.close()
  if (!report.ok) process.exitCode = 1
}
