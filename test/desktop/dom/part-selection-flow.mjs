/**
 * Object viewport Shift-select check for lowpoly-modler-adg.1.
 *
 * Runs the real Vite app in headless Chrome. Three boxes are spaced along X
 * through the real Transform fields, framed together, and located by a
 * Shape-mode hover scan (the same hover readback the packaged workflow
 * suite uses). The probe then drives real viewport clicks:
 * - plain click selects one part, Shift-clicks toggle the same three parts
 *   the Parts list toggles with Cmd/Ctrl;
 * - removing an earlier member while the last-selected part stays primary
 *   redraws both the ordered selection and the per-part viewport outlines
 *   (`.viewport-host` `data-selection-outline-part-ids`);
 * - a plain click replaces a multi-selection and empty space clears it;
 * - back in Shape mode, Shift-click still toggles faces on one part.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-adg.1')
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_PART_SELECTION_PORT ?? 4196)
const DEBUG_PORT = Number(process.env.LOWPOLY_PART_SELECTION_DEBUG_PORT ?? 9357)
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
      }
    })
    socket.addEventListener('close', () => {
      for (const waiter of this.pending.values()) {
        waiter.reject(new Error('DevTools socket closed'))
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

async function waitFor(expression, label, timeout = 20000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return
    await sleep(50)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function sameIds(actual, expected) {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    actual.every((id, index) => id === expected[index])
  )
}

async function screenshot(name) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(path.join(OUT, name), Buffer.from(shot.data, 'base64'))
}

const click = (selector) =>
  evaluate(`document.querySelector(${JSON.stringify(selector)})?.click()`)

const clickText = (text) =>
  evaluate(`(() => {
    const button = [...document.querySelectorAll('button')]
      .find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(text)})
    if (!(button instanceof HTMLElement)) return false
    button.click()
    return true
  })()`)

const metaClick = (selector) =>
  evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (node === null) return false
    node.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true }))
    return true
  })()`)

async function addBoxes(count) {
  const added = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    for (let index = 0; index < ${count}; index += 1) {
      document.querySelector('.add-button')?.click()
      let item = null
      for (let attempt = 0; attempt < 40 && item === null; attempt += 1) {
        await sleep(10)
        item = document.querySelector('.add-menu button')
      }
      if (!(item instanceof HTMLElement)) return { ok: false, at: index }
      item.click()
      await sleep(40)
    }
    for (let attempt = 0; attempt < 80; attempt += 1) {
      if (document.querySelectorAll('[data-part-row]').length >= ${count}) {
        return { ok: true, count: document.querySelectorAll('[data-part-row]').length }
      }
      await sleep(10)
    }
    return { ok: false, count: document.querySelectorAll('[data-part-row]').length }
  })()`)
  if (!added.ok) throw new Error(`add ${count} boxes (${JSON.stringify(added)})`)
}

async function setPartPositionX(id, x) {
  await click(`[data-part-id="${id}"]`)
  await waitFor(
    `document.querySelector('[data-transform-field="position-x"]') !== null`,
    `transform field for ${id}`,
  )
  await evaluate(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    const details = document.querySelector('[data-transform-section]')
    if (details instanceof HTMLDetailsElement) details.open = true
    const input = document.querySelector('[data-transform-field="position-x"]')
    if (!(input instanceof HTMLInputElement)) return false
    input.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, ${JSON.stringify(String(x))})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await sleep(60)
    input.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    }))
    return true
  })()`)
  await waitFor(
    `document.querySelector('[data-part-id="${id}"]')?.getAttribute('data-position')?.startsWith(${JSON.stringify(`${x},`)}) === true`,
    `part ${id} positioned at x=${x}`,
  )
  await sleep(80)
}

async function selectionState() {
  return evaluate(`(() => {
    const host = document.querySelector('.viewport-host')
    const inspection = window.lowpolyEditorApi?.inspect()
    return {
      partIds: inspection?.selection.partIds ?? [],
      faceIds: inspection?.selection.faceIds ?? [],
      outlinePartIds: (host?.dataset.selectionOutlinePartIds ?? '')
        .split(',').filter(Boolean),
      selectedRows: [...document.querySelectorAll('.part-row[aria-pressed="true"]')]
        .map((row) => row.getAttribute('data-part-id')),
      mode: document.querySelector('.app')?.dataset.editorMode ?? '',
    }
  })()`)
}

async function waitForSelection(expectedPartIds, label, expectedFaceIds) {
  const deadline = Date.now() + 10000
  let state = null
  while (Date.now() < deadline) {
    state = await selectionState()
    if (
      sameIds(state.partIds, expectedPartIds) &&
      sameIds(state.outlinePartIds, expectedPartIds) &&
      (expectedFaceIds === undefined || sameIds(state.faceIds, expectedFaceIds))
    ) {
      return state
    }
    await sleep(60)
  }
  throw new Error(
    `timed out waiting for ${label}: expected parts/outlines ` +
      `${JSON.stringify(expectedPartIds)} faces ${JSON.stringify(expectedFaceIds)} ` +
      `got ${JSON.stringify(state)}`,
  )
}

async function viewportClick(x, y, { shift = false } = {}) {
  const modifiers = shift ? 8 : 0
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
    modifiers,
  })
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button: 'left',
    buttons: 0,
    clickCount: 1,
    modifiers,
  })
  await sleep(150)
}

async function setMode(mode) {
  if (mode === 'object') {
    await clickText('Move')
  } else {
    await click(`[data-tool="${mode}"]`)
  }
  await waitFor(
    `document.querySelector('.app')?.dataset.editorMode === ${JSON.stringify(mode)}`,
    `mode ${mode}`,
  )
  await sleep(150)
}

const evidence = {
  issue: 'lowpoly-modler-adg.1',
  startedAt: new Date().toISOString(),
  steps: {},
  checks: {},
}
let vite
let chrome

async function main() {
  if (!existsSync(CHROME)) {
    throw new Error(
      `Chrome not found at ${CHROME}. Set CHROME_PATH to an installed Chrome.`,
    )
  }
  vite = await createServer({
    root: ROOT,
    server: { host: '127.0.0.1', port: PORT, strictPort: true },
    logLevel: 'error',
  })
  await vite.listen()

  chrome = spawn(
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

  const socket = new WebSocket(await waitForEndpoint())
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  cdp = new Cdp(socket)
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
  await waitFor(`document.querySelector('.app') !== null`, 'app load')
  await sleep(500)

  await addBoxes(3)
  const ids = await evaluate(`[...document.querySelectorAll('[data-part-id]')]
    .map((row) => row.getAttribute('data-part-id'))`)
  if (ids.length !== 3) throw new Error(`expected 3 parts, saw ${JSON.stringify(ids)}`)
  const [first, second, third] = ids
  evidence.ids = { first, second, third }

  await setPartPositionX(first, -1.8)
  await setPartPositionX(second, 0)
  await setPartPositionX(third, 1.8)

  // Frame the whole set the way a user would: select all three rows, then
  // Frame Selection.
  await click(`[data-part-id="${first}"]`)
  await metaClick(`[data-part-id="${second}"]`)
  await metaClick(`[data-part-id="${third}"]`)
  evidence.steps.partsListSelectAll = await waitForSelection(
    [first, second, third],
    'parts list select all',
  )
  const framed = await clickText('Frame Selection')
  if (!framed) throw new Error('Frame Selection button missing')
  await sleep(400)
  await screenshot('framed.png')

  // Locate a screen point on each part by hovering in Shape mode.
  await setMode('shape')
  const rect = await evaluate(`(() => {
    const box = document.querySelector('.viewport-host canvas')?.getBoundingClientRect()
    return box ? { left: box.left, top: box.top, width: box.width, height: box.height } : null
  })()`)
  if (rect === null) throw new Error('viewport canvas missing')
  evidence.rect = rect

  const points = {}
  for (
    let row = 0;
    row < 12 && Object.keys(points).length < 3;
    row += 1
  ) {
    for (
      let column = 0;
      column < 16 && Object.keys(points).length < 3;
      column += 1
    ) {
      const x = rect.left + rect.width * (0.12 + (0.76 * column) / 15)
      const y = rect.top + rect.height * (0.15 + (0.7 * row) / 11)
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x,
        y,
        button: 'none',
        buttons: 0,
      })
      await sleep(35)
      const hovered = await evaluate(`(() => {
        const host = document.querySelector('.viewport-host')
        return {
          partId: host?.dataset.hoveredPartId ?? '',
          faceId: host?.dataset.hoveredFaceId ?? '',
        }
      })()`)
      if (
        hovered.partId !== '' &&
        hovered.faceId !== '' &&
        ids.includes(hovered.partId) &&
        points[hovered.partId] === undefined
      ) {
        points[hovered.partId] = { x, y, faceId: hovered.faceId }
      }
    }
  }
  if (Object.keys(points).length !== 3) {
    throw new Error(`hover scan found ${JSON.stringify(points)}`)
  }
  evidence.points = points
  await screenshot('shape-hover-scan.png')

  await setMode('object')

  // Viewport: plain click replaces, Shift-click toggles in order.
  await viewportClick(points[first].x, points[first].y)
  evidence.steps.viewportPlainFirst = await waitForSelection([first], 'viewport plain first')

  await viewportClick(points[second].x, points[second].y, { shift: true })
  evidence.steps.viewportShiftSecond = await waitForSelection(
    [first, second],
    'viewport shift second',
  )

  await viewportClick(points[third].x, points[third].y, { shift: true })
  evidence.steps.viewportShiftThird = await waitForSelection(
    [first, second, third],
    'viewport shift third',
  )
  await screenshot('viewport-three-selected.png')

  // Removing the earlier member leaves the primary (third) unchanged, and
  // the outlines must redraw to the remaining set.
  await viewportClick(points[first].x, points[first].y, { shift: true })
  evidence.steps.viewportRemoveFirst = await waitForSelection(
    [second, third],
    'viewport remove non-primary',
  )
  await screenshot('viewport-nonprimary-removed.png')

  await viewportClick(points[first].x, points[first].y, { shift: true })
  evidence.steps.viewportReaddFirst = await waitForSelection(
    [second, third, first],
    'viewport re-add first',
  )

  // The Parts list reaches the same ordered selection with Cmd/Ctrl.
  await click(`[data-part-id="${first}"]`)
  evidence.steps.partsPlainFirst = await waitForSelection([first], 'parts plain first')
  await metaClick(`[data-part-id="${second}"]`)
  await metaClick(`[data-part-id="${third}"]`)
  evidence.steps.partsToggleThree = await waitForSelection(
    [first, second, third],
    'parts toggle three',
  )
  await metaClick(`[data-part-id="${first}"]`)
  evidence.steps.partsRemoveFirst = await waitForSelection(
    [second, third],
    'parts remove non-primary',
  )

  // A plain viewport click replaces the multi-selection; empty space clears.
  await viewportClick(points[second].x, points[second].y)
  evidence.steps.viewportPlainReplaces = await waitForSelection(
    [second],
    'viewport plain replaces',
  )
  await viewportClick(rect.left + 12, rect.top + 12)
  evidence.steps.viewportEmptyClears = await waitForSelection([], 'viewport empty clears')

  // Shape mode keeps its own rules: plain click selects a face of the third
  // part, Shift-click on the same point toggles that face off and on, and
  // the part selection never becomes a multi-part selection.
  await viewportClick(points[third].x, points[third].y)
  evidence.steps.beforeShape = await waitForSelection([third], 'viewport plain third')
  await setMode('shape')
  const faceId = points[third].faceId

  await viewportClick(points[third].x, points[third].y)
  evidence.steps.shapePlainFace = await waitForSelection([third], 'shape plain face', [faceId])

  await viewportClick(points[third].x, points[third].y, { shift: true })
  evidence.steps.shapeShiftToggleOff = await waitForSelection(
    [third],
    'shape shift toggles face off',
    [],
  )

  await viewportClick(points[third].x, points[third].y, { shift: true })
  evidence.steps.shapeShiftToggleOn = await waitForSelection(
    [third],
    'shape shift toggles face on',
    [faceId],
  )
  await screenshot('shape-face-toggled.png')

  evidence.checks = {
    viewportPlainSelectsOne:
      sameIds(evidence.steps.viewportPlainFirst.partIds, [first]) &&
      sameIds(evidence.steps.viewportPlainFirst.outlinePartIds, [first]),
    viewportShiftTogglesSameThree:
      sameIds(evidence.steps.viewportShiftThird.partIds, [first, second, third]) &&
      sameIds(evidence.steps.viewportShiftThird.outlinePartIds, [first, second, third]),
    viewportRemoveNonPrimaryKeepsPrimaryAndOutlines:
      sameIds(evidence.steps.viewportRemoveFirst.partIds, [second, third]) &&
      sameIds(evidence.steps.viewportRemoveFirst.outlinePartIds, [second, third]),
    viewportReaddAppendsAsPrimary:
      sameIds(evidence.steps.viewportReaddFirst.partIds, [second, third, first]),
    partsListTogglesSameThree:
      sameIds(evidence.steps.partsToggleThree.partIds, [first, second, third]) &&
      sameIds(evidence.steps.partsRemoveFirst.partIds, [second, third]) &&
      sameIds(evidence.steps.partsRemoveFirst.outlinePartIds, [second, third]),
    plainViewportClickReplacesMulti:
      sameIds(evidence.steps.viewportPlainReplaces.partIds, [second]),
    plainEmptyClickClears:
      sameIds(evidence.steps.viewportEmptyClears.partIds, []),
    shapeShiftTogglesFaces:
      sameIds(evidence.steps.shapeShiftToggleOff.faceIds, []) &&
      sameIds(evidence.steps.shapeShiftToggleOn.faceIds, [faceId]),
    shapeKeepsSinglePartSelection:
      sameIds(evidence.steps.shapePlainFace.partIds, [third]) &&
      sameIds(evidence.steps.shapeShiftToggleOff.partIds, [third]) &&
      sameIds(evidence.steps.shapeShiftToggleOn.partIds, [third]),
  }

  evidence.finishedAt = new Date().toISOString()
  evidence.ok = Object.values(evidence.checks).every(Boolean)
  writeFileSync(
    path.join(OUT, 'part-selection-flow.json'),
    JSON.stringify(evidence, null, 2),
  )
  console.log(JSON.stringify(evidence.checks, null, 2))
  if (!evidence.ok) {
    console.error('failed checks:', JSON.stringify(evidence.checks))
    process.exitCode = 1
  }
}

try {
  await main()
} catch (error) {
  evidence.error = error instanceof Error ? error.stack ?? error.message : String(error)
  evidence.finishedAt = new Date().toISOString()
  evidence.ok = false
  try {
    writeFileSync(
      path.join(OUT, 'part-selection-flow.json'),
      JSON.stringify(evidence, null, 2),
    )
  } catch {}
  console.error(error)
  process.exitCode = 1
} finally {
  try {
    cdp?.close()
  } catch {}
  chrome?.kill('SIGTERM')
  await vite?.close()
}
