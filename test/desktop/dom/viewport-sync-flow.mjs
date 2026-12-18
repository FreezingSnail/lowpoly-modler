/**
 * Viewport document-sync isolation check for lowpoly-modler-5sr.5 (F05).
 *
 * Runs the real Vite app in headless Chrome with a dense fixture (60 boxes
 * added through the real UI). The Viewport mirrors its structural
 * document-sync and pose-sync effect executions onto the host dataset
 * (`data-document-sync-count` / `data-pose-sync-count`). After mount
 * settles, the probe performs 100 selection changes (Parts-list clicks
 * cycling the fixture), interleaved Snap toggles and transform-tool
 * switches, plus a Shape-mode hover scan. With a stable document, pose,
 * visibility and textures none of those changes may run a document sync:
 *
 *   node test/desktop/dom/viewport-sync-flow.mjs
 *
 * Set VIEWPORT_SYNC_ALLOW_SYNC=1 to record a baseline instead of
 * asserting (used for the pre-split measurement on F05).
 *
 * Interaction samples are click-to-outline-update latencies measured
 * through the same CDP poll before and after the effect split; compare
 * p50/p95 from the JSON evidence, not absolute values.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-5sr.5')
const A2_OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-a8h.2')
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_VIEWPORT_SYNC_PORT ?? 4205)
const DEBUG_PORT = Number(process.env.LOWPOLY_VIEWPORT_SYNC_DEBUG_PORT ?? 9365)
const PROFILE = path.join(
  OUT,
  process.env.LOWPOLY_VIEWPORT_SYNC_PROFILE ?? `chrome-profile-${process.pid}`,
)
const PART_COUNT = 60
const SELECTION_CHANGES = 100
const ALLOW_SYNC = process.env.VIEWPORT_SYNC_ALLOW_SYNC === '1'

mkdirSync(OUT, { recursive: true })
mkdirSync(A2_OUT, { recursive: true })
mkdirSync(PROFILE, { recursive: true })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const percentile = (sorted, p) =>
  sorted.length === 0
    ? null
    : sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]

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
    await sleep(10)
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function syncCounts() {
  return evaluate(`(() => {
    const host = document.querySelector('.viewport-host')
    return {
      documentSync: Number(host?.dataset.documentSyncCount ?? 0),
      poseSync: Number(host?.dataset.poseSyncCount ?? 0),
      renderedPartCount: Number(host?.dataset.renderedPartCount ?? 0),
    }
  })()`)
}

async function partDragSnapshot(partId) {
  return evaluate(`(() => {
    const host = document.querySelector('.viewport-host')
    const inspection = window.lowpolyEditorApi?.inspect()
    const part = inspection?.parts?.find((candidate) => candidate.id === ${JSON.stringify(partId)})
    const row = document.querySelector('[data-part-id=' + JSON.stringify(${JSON.stringify(partId)}) + ']')
    const rawPosition = (row?.getAttribute('data-position') ?? '').split(',')
    const previewPosition = rawPosition.length === 3 && rawPosition.every((value) => Number.isFinite(Number(value)))
      ? { x: Number(rawPosition[0]), y: Number(rawPosition[1]), z: Number(rawPosition[2]) }
      : null
    return {
      revision: inspection?.revision ?? -1,
      selection: inspection?.selection?.partIds ?? [],
      position: part?.position ?? null,
      previewPosition,
      documentSync: Number(host?.dataset.documentSyncCount ?? 0),
      poseSync: Number(host?.dataset.poseSyncCount ?? 0),
      selectionOutlinePartIds: host?.dataset.selectionOutlinePartIds ?? '',
      transformPivot: host?.dataset.transformPivot ?? '',
      status: document.querySelector('.panel-status:not(.panel-status--error)')?.textContent?.trim() ?? '',
    }
  })()`)
}

async function waitForSettledCounts(label) {
  let previous = await syncCounts()
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    await sleep(120)
    const next = await syncCounts()
    if (
      Number.isFinite(next.documentSync) &&
      next.documentSync === previous.documentSync &&
      next.poseSync === previous.poseSync
    ) {
      return next
    }
    previous = next
  }
  throw new Error(`sync counts never settled (${label})`)
}

const click = (selector) =>
  evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!(node instanceof HTMLElement)) return false
    node.click()
    return true
  })()`)

const clickText = (text) =>
  evaluate(`(() => {
    const button = [...document.querySelectorAll('button')]
      .find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(text)})
    if (!(button instanceof HTMLElement)) return false
    button.click()
    return true
  })()`)

async function waitFrames(count = 3) {
  return evaluate(`new Promise((resolve) => {
    let remaining = ${count}
    const step = () => {
      remaining -= 1
      if (remaining <= 0) resolve(true)
      else requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  })`)
}

const overlayStats = () =>
  evaluate(`window.__lowpolyL5j1ViewportDebug?.overlayStats?.() ?? null`)
const resetOverlayStats = () =>
  evaluate(`window.__lowpolyL5j1ViewportDebug?.resetOverlayStats?.() ?? false`)
const resetPaintTrace = () =>
  evaluate(`window.__lowpolyL5j1ViewportDebug?.resetPaintTrace?.() ?? false`)
const paintTrace = () =>
  evaluate(`window.__lowpolyL5j1ViewportDebug?.paintTrace?.() ?? []`)
const cameraState = () =>
  evaluate(`window.__lowpolyViewportCamera8kv?.getCameraState?.() ?? null`)

const cornerSnapshot = () =>
  evaluate(`(() => {
    const overlay = document.querySelector('.shape-overlay')
    const corners = [...document.querySelectorAll('.shape-overlay .shape-corner')].map((element) => ({
      vertexId: element.dataset.vertexId ?? '',
      display: element.style.display ?? '',
      occluded: element.dataset.occluded === 'true',
      left: element.style.left ?? '',
      top: element.style.top ?? '',
      position: element.dataset.position ?? '',
      selected: element.dataset.selected === 'true',
      tabIndex: element.tabIndex,
    }))
    const visible = corners.filter((corner) => corner.display === 'block')
    const hidden = corners.filter((corner) => corner.display === 'none')
    return {
      display: overlay?.style.display ?? null,
      cornerCount: corners.length,
      visibleCount: visible.length,
      hiddenCount: hidden.length,
      occludedCount: corners.filter((corner) => corner.occluded).length,
      occludedIds: corners.filter((corner) => corner.occluded).map((corner) => corner.vertexId),
      visibleTargets: visible.map((corner) => ({
        vertexId: corner.vertexId,
        left: corner.left,
        top: corner.top,
      })),
      corners,
    }
  })()`)

const canvasRect = () =>
  evaluate(`(() => {
    const rect = document.querySelector('.viewport-host canvas')?.getBoundingClientRect()
    return rect ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height } : null
  })()`)

async function leftPointerDown(point) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: point.x,
    y: point.y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  })
}

async function leftPointerMove(point) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: point.x,
    y: point.y,
    button: 'left',
    buttons: 1,
  })
}

async function leftPointerUp(point) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: point.x,
    y: point.y,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  })
}

async function leftDragSnapshot(partId, from, to, steps = 12, escapeAtEnd = false) {
  const before = await partDragSnapshot(partId)
  await leftPointerDown(from)
  await sleep(60)
  for (let step = 1; step <= steps; step += 1) {
    await leftPointerMove({
      x: from.x + ((to.x - from.x) * step) / steps,
      y: from.y + ((to.y - from.y) * step) / steps,
    })
    await sleep(25)
  }
  await sleep(100)
  const mid = await partDragSnapshot(partId)
  if (escapeAtEnd) {
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
    })
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
    })
    await sleep(150)
  }
  const heldState = escapeAtEnd ? await partDragSnapshot(partId) : null
  await leftPointerUp(to)
  await sleep(250)
  const after = await partDragSnapshot(partId)
  return { before, mid, after, heldState, from, to }
}

async function gizmoDragPoint(offsetX, offsetY) {
  return evaluate(`(() => {
    const host = document.querySelector('.viewport-host')
    const raw = host?.dataset.transformPivot ?? ''
    const canvas = document.querySelector('.viewport-host canvas')
    const [x, y] = raw.split(',').map(Number)
    if (!Number.isFinite(x) || !Number.isFinite(y) || canvas === null) return null
    const rect = canvas.getBoundingClientRect()
    return { x: rect.left + x + ${offsetX}, y: rect.top + y + ${offsetY} }
  })()`)
}

const dragPositionsClose = (a, b, tolerance = 0.0002) =>
  a !== null &&
  b !== null &&
  ['x', 'y', 'z'].every((axis) => Math.abs(a[axis] - b[axis]) <= tolerance)
const dragPositionsMoved = (a, b) =>
  a !== null &&
  b !== null &&
  Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) > 0.002

const GIZMO_GRAB_OFFSETS = [
  [0, 0], [10, 0], [-10, 0], [0, 10], [0, -10],
  [26, 0], [-26, 0], [0, 26], [0, -26], [44, 0],
]

async function dragSinglePoseUntil(partId, check) {
  const attempts = []
  for (const [offsetX, offsetY] of GIZMO_GRAB_OFFSETS) {
    const from = await gizmoDragPoint(offsetX, offsetY)
    if (from === null) {
      await sleep(150)
      continue
    }
    const to = { x: from.x + 72, y: from.y + 18 }
    const result = await leftDragSnapshot(partId, from, to)
    attempts.push({
      offset: [offsetX, offsetY],
      beforeRevision: result.before.revision,
      afterRevision: result.after.revision,
      beforeDocumentSync: result.before.documentSync,
      midDocumentSync: result.mid.documentSync,
      midPoseSync: result.mid.poseSync,
      afterDocumentSync: result.after.documentSync,
    })
    if (check(result)) {
      return { ...result, offset: [offsetX, offsetY], attempts }
    }
  }
  throw new Error(`could not drag single part ${partId} with pose preview`)
}

async function beginHeldLeftDrag(partId, from, to, steps = 12) {
  const before = await partDragSnapshot(partId)
  await leftPointerDown(from)
  await sleep(60)
  for (let step = 1; step <= steps; step += 1) {
    await leftPointerMove({
      x: from.x + ((to.x - from.x) * step) / steps,
      y: from.y + ((to.y - from.y) * step) / steps,
    })
    await sleep(25)
  }
  await sleep(100)
  const mid = await partDragSnapshot(partId)
  return { before, mid }
}

async function mouseDrag(start, end, button = 'middle', buttons = 4) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: start.x,
    y: start.y,
    button,
    buttons,
    clickCount: 1,
  })
  const steps = 6
  for (let step = 1; step <= steps; step += 1) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: start.x + ((end.x - start.x) * step) / steps,
      y: start.y + ((end.y - start.y) * step) / steps,
      button,
      buttons,
    })
    await sleep(12)
  }
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: end.x,
    y: end.y,
    button,
    buttons: 0,
    clickCount: 1,
  })
}

async function observeIdle(ms) {
  await evaluate(`(() => {
    const host = document.querySelector('.viewport-host')
    const overlay = document.querySelector('.shape-overlay')
    window.__a2Idle = { transformPivotWrites: 0, overlayMutations: 0 }
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'attributes' && record.attributeName === 'data-transform-pivot') {
          window.__a2Idle.transformPivotWrites += 1
        } else {
          window.__a2Idle.overlayMutations += 1
        }
      }
    })
    if (host) observer.observe(host, { attributes: true, attributeFilter: ['data-transform-pivot'] })
    if (overlay) observer.observe(overlay, { attributes: true, childList: true, subtree: true })
    window.__a2IdleObserver = observer
    return true
  })()`)
  await resetOverlayStats()
  await sleep(ms)
  const stats = await overlayStats()
  const mutations = await evaluate(`(() => {
    window.__a2IdleObserver?.disconnect()
    window.__a2IdleObserver = null
    return window.__a2Idle ?? null
  })()`)
  return { stats, mutations }
}

async function addBoxes(count) {
  const added = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (document.querySelector('.add-button') instanceof HTMLElement) break
      await sleep(25)
    }
    for (let index = 0; index < ${count}; index += 1) {
      document.querySelector('.add-button')?.click()
      let item = null
      for (let attempt = 0; attempt < 200 && item === null; attempt += 1) {
        await sleep(25)
        item = document.querySelector('.add-menu button[role="menuitem"]')
      }
      if (!(item instanceof HTMLElement)) {
        return {
          ok: false,
          at: index,
          addButton: document.querySelector('.add-button')?.outerHTML?.slice(0, 200) ?? null,
          menuHtml: document.querySelector('.add-menu')?.outerHTML?.slice(0, 300) ?? null,
          rows: document.querySelectorAll('[data-part-row]').length,
        }
      }
      item.click()
      await sleep(90)
    }
    return { ok: true }
  })()`)
  if (!added.ok) throw new Error(`add ${count} boxes (${JSON.stringify(added)})`)
  await waitFor(
    `document.querySelectorAll('[data-part-row]').length >= ${count}`,
    `${count} part rows`,
  )
  await sleep(150)
}

async function selectionOutlinePartIds() {
  return evaluate(`(document.querySelector('.viewport-host')?.dataset.selectionOutlinePartIds ?? '')
    .split(',').filter(Boolean)`)
}

async function waitForOutline(expectedPartId, label) {
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    const actual = await selectionOutlinePartIds()
    if (actual.length === 1 && actual[0] === expectedPartId) return
    await sleep(5)
  }
  throw new Error(`timed out waiting for outline ${expectedPartId} (${label})`)
}

const evidence = {
  issue: 'lowpoly-modler-5sr.5',
  startedAt: new Date().toISOString(),
  partCount: PART_COUNT,
  selectionChanges: SELECTION_CHANGES,
  allowSync: ALLOW_SYNC,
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
  await waitFor(
    `typeof window.lowpolyEditorApi?.execute === 'function'`,
    'live editor API',
  )
  await sleep(500)

  await addBoxes(PART_COUNT)
  const ids = await evaluate(`[...document.querySelectorAll('[data-part-row]')]
    .map((row) => row.getAttribute('data-part-row'))`)
  if (ids.length !== PART_COUNT) {
    throw new Error(`expected ${PART_COUNT} parts, saw ${JSON.stringify(ids.length)}`)
  }
  evidence.ids = ids

  const before = await waitForSettledCounts('after mount')
  evidence.before = before
  evidence.checks.renderedAllParts = before.renderedPartCount === PART_COUNT

  // 100 selection changes with interleaved Snap toggles and tool switches.
  const samplesMs = []
  const tools = ['Rotate', 'Resize', 'Move']
  for (let index = 0; index < SELECTION_CHANGES; index += 1) {
    const partId = ids[index % ids.length]
    const startedAt = performance.now()
    if (!(await click(`[data-part-id="${partId}"]`))) {
      throw new Error(`part row missing at change ${index}: ${partId}`)
    }
    await waitForOutline(partId, `selection change ${index}`)
    samplesMs.push(performance.now() - startedAt)

    if (index % 5 === 4) {
      const beforeSnap = await evaluate(`[...document.querySelectorAll('button')]
        .find((b) => b.textContent?.trim() === 'Snap')?.getAttribute('aria-pressed')`)
      if (!(await clickText('Snap'))) throw new Error('Snap button missing')
      await waitFor(
        `[...document.querySelectorAll('button')]
          .find((b) => b.textContent?.trim() === 'Snap')?.getAttribute('aria-pressed') !== ${JSON.stringify(beforeSnap)}`,
        `snap toggle at ${index}`,
      )
    }
    if (index % 10 === 9) {
      const tool = tools[Math.floor(index / 10) % tools.length]
      if (!(await clickText(tool))) throw new Error(`tool button missing: ${tool}`)
      await sleep(30)
    }
  }
  const afterSelections = await waitForSettledCounts('after selections')
  evidence.afterSelections = afterSelections
  evidence.selectionDelta = {
    documentSync: afterSelections.documentSync - before.documentSync,
    poseSync: afterSelections.poseSync - before.poseSync,
  }
  const sorted = [...samplesMs].sort((a, b) => a - b)
  evidence.interactionMs = {
    samples: samplesMs.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    max: sorted.at(-1) ?? null,
  }
  evidence.checks.selectionOutlinesAccurate = true

  // Hover still resolves parts in Shape mode after the selection churn.
  if (!(await click('[data-tool="shape"]'))) throw new Error('Shape tool missing')
  await waitFor(
    `document.querySelector('.app')?.dataset.editorMode === 'shape'`,
    'shape mode',
  )
  const rect = await evaluate(`(() => {
    const box = document.querySelector('.viewport-host canvas')?.getBoundingClientRect()
    return box ? { left: box.left, top: box.top, width: box.width, height: box.height } : null
  })()`)
  if (rect === null) throw new Error('viewport canvas missing')
  let hoverHits = 0
  for (let row = 0; row < 5; row += 1) {
    for (let column = 0; column < 5; column += 1) {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: rect.left + rect.width * (0.25 + (0.5 * column) / 4),
        y: rect.top + rect.height * (0.25 + (0.5 * row) / 4),
        button: 'none',
        buttons: 0,
      })
      await sleep(35)
      const hoveredPartId = await evaluate(
        `document.querySelector('.viewport-host')?.dataset.hoveredPartId ?? ''`,
      )
      if (hoveredPartId !== '') hoverHits += 1
    }
  }
  evidence.hoverHits = hoverHits
  evidence.checks.hoverResolvesParts = hoverHits > 0

  if (!(await clickText('Move'))) throw new Error('Move tool missing')
  await sleep(200)

  const after = await waitForSettledCounts('after hover')
  evidence.after = after
  evidence.totalDelta = {
    documentSync: after.documentSync - before.documentSync,
    poseSync: after.poseSync - before.poseSync,
  }
  evidence.checks.noDocumentSyncForSelectionOrSnap =
    evidence.selectionDelta.documentSync === 0
  evidence.checks.noPoseSyncForSelectionOrSnap =
    evidence.selectionDelta.poseSync === 0
  evidence.checks.noDocumentSyncForHover =
    evidence.totalDelta.documentSync === evidence.selectionDelta.documentSync

  // ------------------------------------------------------------------
  // A2: coalesced overlay/pivot invalidation, idle work and hover/paint order.
  // ------------------------------------------------------------------
  const movePart = async (partId, position) => {
    const result = await evaluate(`window.lowpolyEditorApi.execute({
      dslVersion: 1,
      baseRevision: window.lowpolyEditorApi.inspect().revision,
      commands: [{
        type: 'transform-part',
        partId: ${JSON.stringify(partId)},
        position: ${JSON.stringify(position)},
      }],
    })`)
    if (result?.ok !== true) {
      throw new Error(`transform-part failed (${partId}): ${JSON.stringify(result)}`)
    }
    return result
  }
  const check = (name, condition, detail) => {
    evidence.checks[name] = Boolean(condition)
    evidence.details[name] = { pass: Boolean(condition), detail }
    if (!condition) console.error(`CHECK FAILED ${name}`, JSON.stringify(detail))
  }
  evidence.details = {}
  evidence.phases = {}

  await waitFor(
    `typeof window.__lowpolyL5j1ViewportDebug?.overlayStats === 'function'`,
    'overlay diagnostics hook',
  )

  const targetId = ids[0]
  const occluderId = ids[1]
  // Park a neighbour far from the target so the first occlusion baseline is
  // the target box alone (front corners visible, back corners hidden).
  await movePart(occluderId, { x: 80, y: 0, z: 80 })

  if (!(await click('[data-tool="shape"]'))) throw new Error('Shape tool missing')
  await waitFor(
    `document.querySelector('.app')?.dataset.editorMode === 'shape'`,
    'shape mode for edit points',
  )
  if (!(await click(`[data-part-id="${targetId}"]`))) {
    throw new Error(`target part row missing: ${targetId}`)
  }
  await waitForOutline(targetId, 'target selection')
  if (!(await clickText('Frame Selection'))) {
    throw new Error('Frame Selection button missing')
  }
  await waitFrames(4)
  await sleep(140)
  if (!(await click('[data-edit-points]'))) {
    throw new Error('Edit Points button missing')
  }
  await waitFor(
    `document.querySelector('.viewport-host')?.dataset.shapePointEditing === 'true'`,
    'edit points active',
  )
  await waitFrames(4)
  await sleep(140)

  const editBaseline = await cornerSnapshot()
  check(
    'editPointsMixedVisibleAndHiddenCorners',
    editBaseline.display === 'block' &&
      editBaseline.visibleCount > 0 &&
      editBaseline.hiddenCount > 0 &&
      editBaseline.occludedCount > 0 &&
      editBaseline.cornerCount > 0,
    editBaseline,
  )
  check(
    'editPointsTargetsMatchVertices',
    editBaseline.corners.every(
      (corner) =>
        corner.vertexId !== '' &&
        corner.position !== '' &&
        borderTargetsFinite(corner),
    ),
    editBaseline.visibleTargets,
  )
  function borderTargetsFinite(corner) {
    return (
      Number.isFinite(Number.parseFloat(corner.left)) &&
      Number.isFinite(Number.parseFloat(corner.top)) &&
      (corner.display === 'block' ? corner.tabIndex === 0 : corner.tabIndex === -1)
    )
  }

  const editIdle = await observeIdle(2000)
  const editIdleStats = editIdle.stats ?? {}
  evidence.phases.editPointsIdle = {
    baseline: editBaseline,
    stats: editIdleStats,
    mutations: editIdle.mutations,
  }
  check(
    'idleEditPointsZeroRaysAndWrites',
    editIdleStats.scheduledFrames === 0 &&
      editIdleStats.frameCount === 0 &&
      editIdleStats.cornerVisibilityEvaluations === 0 &&
      editIdleStats.cornerVisibilityRays === 0 &&
      editIdleStats.cornerVisibilityIntersections === 0 &&
      editIdleStats.pivotComputations === 0 &&
      editIdleStats.pivotWrites === 0 &&
      editIdleStats.shapeSceneRebuilds === 0 &&
      editIdleStats.overlayLayouts === 0 &&
      editIdleStats.hoverPointersProcessed === 0 &&
      editIdle.mutations?.transformPivotWrites === 0 &&
      editIdle.mutations?.overlayMutations === 0,
    { stats: editIdleStats, mutations: editIdle.mutations },
  )

  // Resize: CSS viewport change must refresh corner targets on the next frame.
  await resetOverlayStats()
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 820,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await waitFrames(4)
  await sleep(160)
  const resizedSnapshot = await cornerSnapshot()
  const resizeStats = await overlayStats()
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await waitFrames(4)
  await sleep(160)
  const restoredResizeSnapshot = await cornerSnapshot()
  evidence.phases.resize = {
    before: editBaseline,
    resized: resizedSnapshot,
    restored: restoredResizeSnapshot,
    stats: resizeStats,
  }
  check(
    'resizeRefreshesCornerTargets',
    JSON.stringify(resizedSnapshot.visibleTargets) !==
      JSON.stringify(editBaseline.visibleTargets) &&
      resizeStats.cornerVisibilityEvaluations > 0 &&
      resizeStats.cornerVisibilityRays > 0 &&
      restoredResizeSnapshot.occludedIds.join(',') ===
        editBaseline.occludedIds.join(',') &&
      restoredResizeSnapshot.visibleCount === editBaseline.visibleCount,
    { stats: resizeStats, resized: resizedSnapshot.visibleTargets },
  )

  // Projection switch (orthographic Top -> restored 3D) must recompute occlusion.
  const preProjectionCamera = await cameraState()
  const preProjectionSnapshot = await cornerSnapshot()
  await resetOverlayStats()
  if (!(await click('[data-camera-view="top"]'))) {
    throw new Error('Top camera view button missing')
  }
  await waitFrames(4)
  await sleep(140)
  const topSnapshot = await cornerSnapshot()
  const projectionStats = await overlayStats()
  if (!(await click('[data-camera-view="3d"]'))) {
    throw new Error('3D camera view button missing')
  }
  await waitFrames(4)
  await sleep(140)
  const restoredProjectionCamera = await cameraState()
  const restoredProjectionSnapshot = await cornerSnapshot()
  evidence.phases.projection = {
    before: preProjectionSnapshot,
    top: topSnapshot,
    restored: restoredProjectionSnapshot,
    stats: projectionStats,
  }
  check(
    'projectionChangeRefreshesCorners',
    JSON.stringify(topSnapshot.visibleTargets) !==
      JSON.stringify(preProjectionSnapshot.visibleTargets) &&
      projectionStats.cornerVisibilityEvaluations > 0 &&
      projectionStats.cornerVisibilityRays > 0 &&
      restoredProjectionSnapshot.occludedIds.join(',') ===
        preProjectionSnapshot.occludedIds.join(',') &&
      JSON.stringify(restoredProjectionCamera) ===
        JSON.stringify(preProjectionCamera),
    { stats: projectionStats, top: topSnapshot.visibleTargets },
  )

  // Orbit: camera change refreshes visible corner targets, then settles idle.
  const preOrbitCamera = await cameraState()
  const preOrbitSnapshot = await cornerSnapshot()
  await resetOverlayStats()
  const viewportRect = await canvasRect()
  if (viewportRect === null) throw new Error('viewport canvas missing for orbit')
  await mouseDrag(
    {
      x: viewportRect.left + viewportRect.width * 0.5,
      y: viewportRect.top + viewportRect.height * 0.5,
    },
    {
      x: viewportRect.left + viewportRect.width * 0.5 + 64,
      y: viewportRect.top + viewportRect.height * 0.5 + 22,
    },
    'middle',
    4,
  )
  await waitFrames(4)
  await sleep(140)
  const orbitStats = await overlayStats()
  const postOrbitCamera = await cameraState()
  const postOrbitSnapshot = await cornerSnapshot()
  const orbitIdle = await observeIdle(2000)
  evidence.phases.orbit = {
    before: preOrbitSnapshot,
    after: postOrbitSnapshot,
    cameraBefore: preOrbitCamera,
    cameraAfter: postOrbitCamera,
    stats: orbitStats,
    idle: orbitIdle,
  }
  check(
    'orbitRefreshesCornerOcclusion',
    JSON.stringify(postOrbitCamera) !== JSON.stringify(preOrbitCamera) &&
      JSON.stringify(postOrbitSnapshot.visibleTargets) !==
        JSON.stringify(preOrbitSnapshot.visibleTargets) &&
      orbitStats.cornerVisibilityEvaluations > 0 &&
      orbitStats.cornerVisibilityRays > 0,
    { stats: orbitStats, cameraBefore: preOrbitCamera, cameraAfter: postOrbitCamera },
  )
  check(
    'idleAfterOrbitZeroWork',
    orbitIdle.stats?.scheduledFrames === 0 &&
      orbitIdle.stats?.frameCount === 0 &&
      orbitIdle.stats?.cornerVisibilityRays === 0 &&
      orbitIdle.stats?.pivotWrites === 0 &&
      orbitIdle.mutations?.transformPivotWrites === 0 &&
      orbitIdle.mutations?.overlayMutations === 0,
    orbitIdle,
  )

  // Moving occluder: move a neighbour in front of the selected part, then
  // hide it through the normal row toggle and verify the baseline returns.
  const occluderBaseline = await cornerSnapshot()
  const targetPosition = await evaluate(`(() => {
    const part = window.lowpolyEditorApi.inspect().parts.find(
      (candidate) => candidate.id === ${JSON.stringify(targetId)},
    )
    return part?.position ?? null
  })()`)
  if (targetPosition === null) throw new Error('target position unavailable')
  const occlusionCamera = await cameraState()
  const dx = occlusionCamera.position.x - targetPosition.x
  const dy = occlusionCamera.position.y - targetPosition.y
  const dz = occlusionCamera.position.z - targetPosition.z
  const distance = Math.hypot(dx, dy, dz) || 1
  const occluderPosition = {
    x: targetPosition.x + (dx / distance) * 0.75,
    y: targetPosition.y + (dy / distance) * 0.75,
    z: targetPosition.z + (dz / distance) * 0.75,
  }
  await resetOverlayStats()
  await movePart(occluderId, occluderPosition)
  await waitFrames(4)
  await sleep(160)
  const movedOccluderSnapshot = await cornerSnapshot()
  const movedOccluderStats = await overlayStats()
  if (
    !(await click(`[data-part-toggle-hidden="${occluderId}"]`))
  ) {
    throw new Error(`occluder hide toggle missing: ${occluderId}`)
  }
  await waitFrames(4)
  await sleep(160)
  const hiddenOccluderSnapshot = await cornerSnapshot()
  evidence.phases.occluder = {
    baseline: occluderBaseline,
    moved: movedOccluderSnapshot,
    hidden: hiddenOccluderSnapshot,
    stats: movedOccluderStats,
    occluderPosition,
  }
  check(
    'movingOccluderRefreshesCorners',
    movedOccluderStats.cornerVisibilityEvaluations > 0 &&
      movedOccluderStats.cornerVisibilityRays > 0 &&
      (movedOccluderSnapshot.occludedIds.join(',') !==
        occluderBaseline.occludedIds.join(',') ||
        movedOccluderSnapshot.visibleCount !== occluderBaseline.visibleCount),
    {
      before: occluderBaseline.occludedIds,
      after: movedOccluderSnapshot.occludedIds,
      stats: movedOccluderStats,
    },
  )
  check(
    'hidingOccluderRestoresVisibility',
    hiddenOccluderSnapshot.occludedIds.join(',') ===
      occluderBaseline.occludedIds.join(',') &&
      hiddenOccluderSnapshot.visibleCount === occluderBaseline.visibleCount &&
      JSON.stringify(hiddenOccluderSnapshot.visibleTargets) ===
        JSON.stringify(occluderBaseline.visibleTargets),
    {
      baseline: occluderBaseline.occludedIds,
      hidden: hiddenOccluderSnapshot.occludedIds,
    },
  )

  // Mode switch: overlay DOM must disappear by the scheduled frame and paint
  // input stays synchronous/lossless in order; cancel abandons the gesture.
  await resetOverlayStats()
  if (!(await click('[data-tool="paint"]'))) throw new Error('Paint tool missing')
  await waitFor(
    `document.querySelector('.app')?.dataset.editorMode === 'paint'`,
    'paint mode',
  )
  await waitFrames(3)
  await sleep(100)
  const paintEntrySnapshot = await cornerSnapshot()
  const paintEntryStats = await overlayStats()
  await waitFor(
    `window.lowpolyEditorApi.inspect().selection.partIds.includes(${JSON.stringify(targetId)})`,
    'paint target selection',
  )
  if (!(await clickText('Frame Selection'))) {
    throw new Error('Frame Selection button missing in paint mode')
  }
  await waitFrames(3)
  await sleep(120)
  if (!(await click('[data-paint-tool="pencil"]'))) {
    throw new Error('Pencil paint tool missing')
  }
  const paintRect = await canvasRect()
  if (paintRect === null) throw new Error('viewport canvas missing for paint')
  const paintStart = {
    x: paintRect.left + paintRect.width * 0.5,
    y: paintRect.top + paintRect.height * 0.5,
  }
  const paintMoves = [0, 1, 2, 3, 4, 5].map((step) => ({
    x: paintStart.x + step * 2,
    y: paintStart.y + (step % 2),
  }))
  await resetPaintTrace()
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: paintStart.x,
    y: paintStart.y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  })
  await sleep(30)
  for (const move of paintMoves) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: move.x,
      y: move.y,
      button: 'left',
      buttons: 1,
    })
    await sleep(15)
  }
  await sleep(50)
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: paintMoves.at(-1).x,
    y: paintMoves.at(-1).y,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  })
  await waitFrames(2)
  await sleep(80)
  const strokeTrace = await paintTrace()
  const traceSamples = strokeTrace.filter((entry) => entry.kind === 'sample')
  const strokeOrderOk =
    strokeTrace[0]?.kind === 'start' &&
    strokeTrace[0]?.faceId !== undefined &&
    strokeTrace.at(-1)?.kind === 'end' &&
    traceSamples.length === paintMoves.length &&
    traceSamples.every(
      (entry, index) =>
        entry.sampled === true &&
        entry.clientX === paintMoves[index].x &&
        entry.clientY === paintMoves[index].y &&
        entry.pointerId === strokeTrace[0].pointerId,
    ) &&
    strokeTrace.every(
      (entry, index) =>
        index === 0 || entry.sequence > strokeTrace[index - 1].sequence,
    )
  const committedRevision = await evaluate(
    `window.lowpolyEditorApi.inspect().revision`,
  )

  // Pointer cancel on an active stroke: previewed samples are abandoned and a
  // trailing release cannot commit or append samples.
  await resetPaintTrace()
  const cancelBeforeRevision = await evaluate(
    `window.lowpolyEditorApi.inspect().revision`,
  )
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: paintStart.x,
    y: paintStart.y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  })
  await sleep(30)
  for (const move of paintMoves.slice(0, 3)) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: move.x,
      y: move.y,
      button: 'left',
      buttons: 1,
    })
    await sleep(15)
  }
  await sleep(60)
  const midCancelTrace = await paintTrace()
  const cancelPointerId =
    midCancelTrace.find((entry) => entry.kind === 'start')?.pointerId ?? 1
  await evaluate(
    `window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: ${cancelPointerId}, bubbles: true }))`,
  )
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: paintMoves[2].x,
    y: paintMoves[2].y,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  })
  await waitFrames(2)
  await sleep(80)
  const cancelTrace = await paintTrace()
  const cancelBeforeRevisionAfter = await evaluate(
    `window.lowpolyEditorApi.inspect().revision`,
  )
  evidence.phases.paint = {
    entry: { stats: paintEntryStats, snapshot: paintEntrySnapshot },
    stroke: { trace: strokeTrace, committedRevision },
    cancel: {
      trace: cancelTrace,
      cancelBeforeRevision,
      cancelBeforeRevisionAfter,
      committedRevision,
    },
  }
  check(
    'modeSwitchHidesOverlayByFrame',
    paintEntrySnapshot.display === 'none' &&
      paintEntrySnapshot.cornerCount === 0 &&
      paintEntryStats.overlayLayouts > 0,
    { snapshot: paintEntrySnapshot, stats: paintEntryStats },
  )
  check('paintSamplesSynchronousInOrder', strokeOrderOk, {
    trace: strokeTrace,
    dispatched: paintMoves,
  })
  check(
    'paintCancelAbandonsWithoutTrailingSample',
    cancelTrace[0]?.kind === 'start' &&
      cancelTrace.at(-1)?.kind === 'cancel' &&
      cancelTrace.filter((entry) => entry.kind === 'end').length === 0 &&
      cancelBeforeRevisionAfter === cancelBeforeRevision,
    {
      trace: cancelTrace,
      cancelBeforeRevision,
      cancelBeforeRevisionAfter,
      committedRevision,
    },
  )

  // Leave: a pending hover pointer queued then left before the frame must be
  // dropped without invoking hover picking.
  if (!(await click('[data-tool="shape"]'))) throw new Error('Shape tool missing')
  await waitFor(
    `document.querySelector('.app')?.dataset.editorMode === 'shape'`,
    'shape mode for hover leave',
  )
  const shapePointEditing = await evaluate(
    `document.querySelector('.viewport-host')?.dataset.shapePointEditing ?? ''`,
  )
  if (shapePointEditing === 'true') {
    if (!(await click('[data-edit-points]'))) {
      throw new Error('Edit Points button missing to leave points')
    }
    await waitFor(
      `document.querySelector('.viewport-host')?.dataset.shapePointEditing === 'false'`,
      'shape faces mode',
    )
  }
  await waitFrames(3)
  await sleep(100)
  const hoverRect = await canvasRect()
  if (hoverRect === null) throw new Error('viewport canvas missing for hover')
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: hoverRect.left + hoverRect.width * 0.5,
    y: hoverRect.top + hoverRect.height * 0.5,
    button: 'none',
    buttons: 0,
  })
  await waitFrames(2)
  await sleep(60)
  const hoverAfterMoveStats = await overlayStats()
  await resetOverlayStats()
  await evaluate(`(() => {
    const canvas = document.querySelector('.viewport-host canvas')
    if (!canvas) return false
    const rect = canvas.getBoundingClientRect()
    const clientX = rect.left + rect.width * 0.5 + 12
    const clientY = rect.top + rect.height * 0.5 + 6
    canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX, clientY, pointerId: 7 }))
    canvas.dispatchEvent(new PointerEvent('pointerleave', { bubbles: false, pointerId: 7 }))
    return true
  })()`)
  await waitFrames(2)
  await sleep(80)
  const hoverLeaveStats = await overlayStats()
  const hoveredAfterLeave = await evaluate(
    `document.querySelector('.viewport-host')?.dataset.hoveredPartId ?? ''`,
  )
  evidence.phases.leave = {
    afterMove: hoverAfterMoveStats,
    afterLeave: hoverLeaveStats,
    hoveredAfterLeave,
  }
  check(
    'hoverPointerCoalescedAndLeaveDropsPending',
    hoverAfterMoveStats.hoverPointersProcessed >= 1 &&
      hoverLeaveStats.hoverPointersProcessed === 0 &&
      hoverLeaveStats.hoverPointersDropped >= 1 &&
      hoveredAfterLeave === '',
    {
      afterMove: hoverAfterMoveStats,
      afterLeave: hoverLeaveStats,
      hoveredAfterLeave,
    },
  )

  // Object Move pivot: attached gizmo pivot must settle to zero pivot DOM
  // writes, then refresh exactly on camera orbit.
  if (!(await click('[data-tool="object"]'))) {
    throw new Error('Object tool missing')
  }
  await waitFor(
    `document.querySelector('.app')?.dataset.editorMode === 'object'`,
    'object mode',
  )
  if (!(await click(`[data-part-id="${targetId}"]`))) {
    throw new Error('target part row missing in object mode')
  }
  await waitForOutline(targetId, 'object target selection')
  if (!(await clickText('Move'))) throw new Error('Move tool missing')
  await waitFrames(4)
  await waitFor(
    `(document.querySelector('.viewport-host')?.dataset.transformPivot ?? '') !== ''`,
    'transform pivot attached',
  )
  await sleep(120)
  const pivotBeforeIdle = await evaluate(
    `document.querySelector('.viewport-host')?.dataset.transformPivot ?? ''`,
  )
  const objectIdle = await observeIdle(2000)
  const objectIdleStats = objectIdle.stats ?? {}
  await resetOverlayStats()
  const objectOrbitRect = await canvasRect()
  if (objectOrbitRect === null) throw new Error('viewport canvas missing for pivot orbit')
  // Right-drag pans, which moves the attached pivot in screen space (an orbit
  // around the framed target keeps a centred pivot fixed at the same pixel).
  await mouseDrag(
    {
      x: objectOrbitRect.left + objectOrbitRect.width * 0.5,
      y: objectOrbitRect.top + objectOrbitRect.height * 0.5,
    },
    {
      x: objectOrbitRect.left + objectOrbitRect.width * 0.5 + 56,
      y: objectOrbitRect.top + objectOrbitRect.height * 0.5 + 18,
    },
    'right',
    2,
  )
  await waitFrames(3)
  await sleep(120)
  const objectOrbitStats = await overlayStats()
  const pivotAfterOrbit = await evaluate(
    `document.querySelector('.viewport-host')?.dataset.transformPivot ?? ''`,
  )
  evidence.phases.objectPivot = {
    beforeIdle: pivotBeforeIdle,
    idle: { stats: objectIdleStats, mutations: objectIdle.mutations },
    afterOrbit: pivotAfterOrbit,
    orbitStats: objectOrbitStats,
  }
  check(
    'idleObjectPivotZeroWrites',
    pivotBeforeIdle !== '' &&
      objectIdleStats.scheduledFrames === 0 &&
      objectIdleStats.frameCount === 0 &&
      objectIdleStats.pivotComputations === 0 &&
      objectIdleStats.pivotWrites === 0 &&
      objectIdleStats.cornerVisibilityRays === 0 &&
      objectIdleStats.overlayLayouts === 0 &&
      objectIdle.mutations?.transformPivotWrites === 0 &&
      objectIdle.mutations?.overlayMutations === 0,
    { pivotBeforeIdle, idle: objectIdle },
  )
  check(
    'pivotRefreshesOnCameraChange',
    pivotAfterOrbit !== pivotBeforeIdle &&
      objectOrbitStats.pivotComputations > 0 &&
      objectOrbitStats.pivotWrites > 0,
    {
      before: pivotBeforeIdle,
      after: pivotAfterOrbit,
      stats: objectOrbitStats,
    },
  )

  // Renderer recreation (antialias toggle) rebuilds overlay state and casts
  // fresh corner rays, then stays quiet.
  if (!(await click('[data-tool="shape"]'))) throw new Error('Shape tool missing')
  await waitFor(
    `document.querySelector('.app')?.dataset.editorMode === 'shape'`,
    'shape mode before antialias',
  )
  if (!(await click(`[data-part-id="${targetId}"]`))) {
    throw new Error('target part row missing before antialias')
  }
  await waitForOutline(targetId, 'antialias target selection')
  if (!(await clickText('Frame Selection'))) {
    throw new Error('Frame Selection button missing before antialias')
  }
  await waitFrames(3)
  await sleep(100)
  const antialiasPointEditing = await evaluate(
    `document.querySelector('.viewport-host')?.dataset.shapePointEditing ?? ''`,
  )
  if (antialiasPointEditing !== 'true') {
    if (!(await click('[data-edit-points]'))) {
      throw new Error('Edit Points button missing before antialias')
    }
    await waitFor(
      `document.querySelector('.viewport-host')?.dataset.shapePointEditing === 'true'`,
      'edit points before antialias',
    )
  }
  await waitFrames(3)
  await sleep(120)
  const beforeAntialias = await cornerSnapshot()
  await evaluate(`(() => {
    window.__a2OldCanvas = document.querySelector('.viewport-host canvas')
    window.__lowpolyL5j1ViewportDebug?.resetOverlayStats?.()
    return window.__a2OldCanvas !== null
  })()`)
  if (!(await click('[data-antialias-toggle]'))) {
    throw new Error('Antialias toggle missing')
  }
  await waitFor(
    `document.querySelector('.viewport-host canvas') !== window.__a2OldCanvas`,
    'renderer recreated after antialias toggle',
  )
  await waitFor(
    `typeof window.__lowpolyL5j1ViewportDebug?.overlayStats === 'function'`,
    'overlay diagnostics after renderer recreation',
  )
  await waitFrames(4)
  await sleep(160)
  const afterAntialias = await cornerSnapshot()
  const antialiasStats = await overlayStats()
  evidence.phases.antialias = {
    before: beforeAntialias,
    after: afterAntialias,
    stats: antialiasStats,
  }
  check(
    'rendererRecreationRefreshesCorners',
    antialiasStats.cornerVisibilityEvaluations > 0 &&
      antialiasStats.cornerVisibilityRays > 0 &&
      afterAntialias.display === 'block' &&
      afterAntialias.visibleCount === beforeAntialias.visibleCount &&
      afterAntialias.occludedIds.join(',') ===
        beforeAntialias.occludedIds.join(',') &&
      JSON.stringify(afterAntialias.visibleTargets) ===
        JSON.stringify(beforeAntialias.visibleTargets),
    {
      stats: antialiasStats,
      before: beforeAntialias.visibleTargets,
      after: afterAntialias.visibleTargets,
    },
  )

  // ------------------------------------------------------------------
  // A7: single-part modeling drag uses baseline + pose overrides. Structural
  // syncs stay at zero during motion, release commits one sync/undo step,
  // Escape restores the baseline pose without a structural sync, and a no-op
  // release creates neither history nor sync work.
  // ------------------------------------------------------------------
  if (!(await click('[data-tool="object"]'))) {
    throw new Error('Object tool missing for A7 drag')
  }
  await waitFor(
    `document.querySelector('.app')?.dataset.editorMode === 'object'`,
    'object mode for A7 drag',
  )
  if (!(await click(`[data-part-id="${targetId}"]`))) {
    throw new Error(`target part row missing for A7 drag: ${targetId}`)
  }
  await waitForOutline(targetId, 'A7 target selection')
  if (!(await clickText('Move'))) throw new Error('Move tool missing for A7 drag')
  await waitFrames(4)
  await waitFor(
    `(document.querySelector('.viewport-host')?.dataset.transformPivot ?? '') !== ''`,
    'A7 transform gizmo attached',
  )
  await sleep(120)

  const a7Drag = await dragSinglePoseUntil(
    targetId,
    (result) =>
      result.after.revision === result.before.revision + 1 &&
      dragPositionsMoved(result.after.position, result.before.position),
  )
  evidence.phases.a7 = { drag: a7Drag }
  check(
    'a7EligibleDragZeroStructuralSyncs',
    a7Drag.mid.documentSync === a7Drag.before.documentSync &&
      a7Drag.mid.poseSync > a7Drag.before.poseSync &&
      a7Drag.mid.revision === a7Drag.before.revision &&
      dragPositionsMoved(a7Drag.mid.previewPosition, a7Drag.before.position) &&
      (a7Drag.mid.selectionOutlinePartIds ?? '')
        .split(',').includes(targetId),
    a7Drag,
  )
  check(
    'a7ReleaseAppliesFinalSampleAndOneCommittedSync',
    a7Drag.after.revision === a7Drag.before.revision + 1 &&
      a7Drag.after.documentSync === a7Drag.before.documentSync + 1 &&
      dragPositionsMoved(a7Drag.after.position, a7Drag.before.position) &&
      dragPositionsClose(a7Drag.after.position, a7Drag.mid.previewPosition),
    {
      before: a7Drag.before,
      mid: a7Drag.mid,
      after: a7Drag.after,
    },
  )

  if (!(await clickText('Undo'))) throw new Error('Undo button missing for A7')
  await sleep(350)
  const a7Undo = await partDragSnapshot(targetId)
  check(
    'a7OneUndoRestoresBaseline',
    dragPositionsClose(a7Undo.position, a7Drag.before.position) &&
      a7Undo.revision === a7Drag.before.revision + 2,
    { undo: a7Undo, before: a7Drag.before },
  )

  const a7Cancel = await leftDragSnapshot(
    targetId,
    a7Drag.from,
    a7Drag.to,
    12,
    true,
  )
  evidence.phases.a7.cancel = a7Cancel
  check(
    'a7EscapeCancelRestoresPoseWithoutSyncOrHistory',
    a7Cancel.mid.documentSync === a7Cancel.before.documentSync &&
      a7Cancel.mid.poseSync > a7Cancel.before.poseSync &&
      dragPositionsMoved(a7Cancel.mid.previewPosition, a7Cancel.before.position) &&
      a7Cancel.heldState.documentSync === a7Cancel.before.documentSync &&
      a7Cancel.heldState.poseSync > a7Cancel.mid.poseSync &&
      a7Cancel.heldState.revision === a7Cancel.before.revision &&
      dragPositionsClose(a7Cancel.heldState.previewPosition, a7Cancel.before.position) &&
      a7Cancel.after.documentSync === a7Cancel.before.documentSync &&
      a7Cancel.after.revision === a7Cancel.before.revision &&
      dragPositionsClose(a7Cancel.after.position, a7Cancel.before.position),
    {
      before: a7Cancel.before,
      mid: a7Cancel.mid,
      held: a7Cancel.heldState,
      after: a7Cancel.after,
    },
  )

  const noOpBefore = await partDragSnapshot(targetId)
  await leftPointerDown(a7Drag.from)
  await sleep(120)
  await leftPointerUp(a7Drag.from)
  await sleep(250)
  const noOpAfter = await partDragSnapshot(targetId)
  evidence.phases.a7.noOp = { before: noOpBefore, after: noOpAfter }
  check(
    'a7NoOpReleaseCreatesNoSyncOrHistory',
    noOpAfter.revision === noOpBefore.revision &&
      noOpAfter.documentSync === noOpBefore.documentSync &&
      noOpAfter.poseSync === noOpBefore.poseSync &&
      dragPositionsClose(noOpAfter.position, noOpBefore.position),
    { before: noOpBefore, after: noOpAfter },
  )

  // Locking the dragged part mid-drag discards the pose preview and restores
  // the baseline with no structural sync or history entry.
  const lockHeldStart = await beginHeldLeftDrag(targetId, a7Drag.from, a7Drag.to)
  await evaluate(
    `document.querySelector('[data-part-toggle-lock="${targetId}"]')?.click()`,
  )
  await sleep(220)
  const lockHeld = await partDragSnapshot(targetId)
  await leftPointerUp(a7Drag.to)
  await sleep(250)
  const lockReleased = await partDragSnapshot(targetId)
  await evaluate(
    `document.querySelector('[data-part-toggle-lock="${targetId}"]')?.click()`,
  )
  await sleep(220)
  evidence.phases.a7.lockChange = {
    before: lockHeldStart.before,
    mid: lockHeldStart.mid,
    held: lockHeld,
    released: lockReleased,
  }
  check(
    'a7LockChangeMidDragDiscardsPreviewWithoutSync',
    lockHeldStart.mid.documentSync === lockHeldStart.before.documentSync &&
      lockHeldStart.mid.poseSync > lockHeldStart.before.poseSync &&
      dragPositionsMoved(
        lockHeldStart.mid.previewPosition,
        lockHeldStart.before.position,
      ) &&
      lockHeld.documentSync === lockHeldStart.before.documentSync &&
      lockHeld.poseSync > lockHeldStart.mid.poseSync &&
      lockHeld.revision === lockHeldStart.before.revision &&
      dragPositionsClose(
        lockHeld.previewPosition,
        lockHeldStart.before.position,
      ) &&
      lockReleased.documentSync === lockHeldStart.before.documentSync &&
      lockReleased.revision === lockHeldStart.before.revision &&
      dragPositionsClose(
        lockReleased.position,
        lockHeldStart.before.position,
      ),
    evidence.phases.a7.lockChange,
  )

  // Selecting another part mid-drag discards the old target's pose preview.
  if (!(await click(`[data-part-id="${targetId}"]`))) {
    throw new Error(`target row missing before selection-change drag: ${targetId}`)
  }
  await waitForOutline(targetId, 'target reselected for selection-change drag')
  await waitFor(
    `(document.querySelector('.viewport-host')?.dataset.transformPivot ?? '') !== ''`,
    'transform gizmo reattached after unlock',
  )
  await waitFrames(3)
  await sleep(120)
  // ids[1] was hidden by the occluder phase above; pick a visible part.
  const otherId = ids.find((id, index) => index > 1 && id !== targetId)
  if (otherId === undefined) throw new Error('second visible part id missing')
  const selectionChangeStart = await beginHeldLeftDrag(
    targetId,
    a7Drag.from,
    a7Drag.to,
  )
  await click(`[data-part-id="${otherId}"]`)
  await sleep(220)
  const selectionChanged = await partDragSnapshot(targetId)
  const newSelectionState = await evaluate(
    `document.querySelector('.viewport-host')?.dataset.selectionOutlinePartIds ?? ''`,
  )
  await leftPointerUp(a7Drag.to)
  await sleep(250)
  const selectionReleased = await partDragSnapshot(targetId)
  evidence.phases.a7.selectionChange = {
    before: selectionChangeStart.before,
    mid: selectionChangeStart.mid,
    changed: selectionChanged,
    released: selectionReleased,
    selectionOutlinePartIds: newSelectionState,
  }
  check(
    'a7SelectionChangeMidDragDiscardsPreviewWithoutSync',
    selectionChangeStart.mid.documentSync ===
      selectionChangeStart.before.documentSync &&
      selectionChangeStart.mid.poseSync > selectionChangeStart.before.poseSync &&
      dragPositionsMoved(
        selectionChangeStart.mid.previewPosition,
        selectionChangeStart.before.position,
      ) &&
      selectionChanged.documentSync === selectionChangeStart.before.documentSync &&
      selectionChanged.poseSync > selectionChangeStart.mid.poseSync &&
      selectionChanged.revision === selectionChangeStart.before.revision &&
      dragPositionsClose(
        selectionChanged.previewPosition,
        selectionChangeStart.before.position,
      ) &&
      selectionReleased.documentSync === selectionChangeStart.before.documentSync &&
      selectionReleased.revision === selectionChangeStart.before.revision &&
      dragPositionsClose(
        selectionReleased.position,
        selectionChangeStart.before.position,
      ) &&
      selectionChanged.selection.join(',') === otherId &&
      newSelectionState.split(',').includes(otherId),
    evidence.phases.a7.selectionChange,
  )

  evidence.finishedAt = new Date().toISOString()
  evidence.ok =
    Object.values(evidence.checks).every(Boolean) ||
    (ALLOW_SYNC &&
      evidence.checks.renderedAllParts &&
      evidence.checks.selectionOutlinesAccurate &&
      evidence.checks.hoverResolvesParts)
  writeFileSync(
    path.join(OUT, 'viewport-sync-flow.json'),
    JSON.stringify(evidence, null, 2),
  )
  writeFileSync(
    path.join(A2_OUT, 'viewport-sync-flow.json'),
    JSON.stringify(evidence, null, 2),
  )
  console.log(JSON.stringify({
    checks: evidence.checks,
    before: evidence.before,
    selectionDelta: evidence.selectionDelta,
    totalDelta: evidence.totalDelta,
    interactionMs: evidence.interactionMs,
    hoverHits: evidence.hoverHits,
    a2: {
      editPointsIdle: evidence.phases?.editPointsIdle,
      orbit: evidence.phases?.orbit?.stats,
      occluder: evidence.phases?.occluder?.stats,
      paint: evidence.phases?.paint?.stroke?.trace?.length ?? null,
      objectPivotIdle: evidence.phases?.objectPivot?.idle,
      antialias: evidence.phases?.antialias?.stats,
    },
    ok: evidence.ok,
  }, null, 2))
  if (!evidence.ok) {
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
      path.join(OUT, 'viewport-sync-flow.json'),
      JSON.stringify(evidence, null, 2),
    )
    writeFileSync(
      path.join(A2_OUT, 'viewport-sync-flow.json'),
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
