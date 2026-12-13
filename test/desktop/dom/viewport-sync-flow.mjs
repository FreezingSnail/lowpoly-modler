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
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_VIEWPORT_SYNC_PORT ?? 4205)
const DEBUG_PORT = Number(process.env.LOWPOLY_VIEWPORT_SYNC_DEBUG_PORT ?? 9365)
const PROFILE = path.join(OUT, 'chrome-profile')
const PART_COUNT = 60
const SELECTION_CHANGES = 100
const ALLOW_SYNC = process.env.VIEWPORT_SYNC_ALLOW_SYNC === '1'

mkdirSync(OUT, { recursive: true })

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
  console.log(JSON.stringify({
    checks: evidence.checks,
    before: evidence.before,
    selectionDelta: evidence.selectionDelta,
    totalDelta: evidence.totalDelta,
    interactionMs: evidence.interactionMs,
    hoverHits: evidence.hoverHits,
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
