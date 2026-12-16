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
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-fpi')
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
    }
  })()`)

async function waitApp(label) {
  await waitFor(`document.querySelector('.app') !== null`, `${label} app`)
  await waitFor(`typeof window.lowpolyEditorApi?.execute === 'function'`, `${label} api`)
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

  // 2. Dirty edit + selection, then forced reload must recover.
  const added = await evaluate(`window.lowpolyEditorApi.execute({
    dslVersion: 1,
    baseRevision: window.lowpolyEditorApi.inspect().revision,
    commands: [{ type: 'add-part', partId: ${JSON.stringify(PART_ID)}, primitive: 'box', name: 'Recovery Box', position: { x: 0, y: 0, z: 0 }, scale: { x: 1.6, y: 1.6, z: 1.6 }, baseColor: [110, 150, 210, 255] }],
  })`)
  check('dirty-edit-applied', added?.ok === true, added)
  await evaluate(`document.querySelector('[data-part-id="${PART_ID}"]')?.click()`)
  await sleep(200)
  const preReload = await state()
  report.steps.preReload = preReload
  check('pre-reload-dirty', preReload.dirty === 'true' && preReload.partCount === '1', preReload)
  await waitFor(`localStorage.getItem(${JSON.stringify(STORAGE_KEY)}) !== null`, 'snapshot persisted')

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

  // 3. Save clears recovery: snapshot gone now and after another reload.
  await evaluate(`document.querySelector('[data-project-save]').click()`)
  await waitFor(`localStorage.getItem(${JSON.stringify(STORAGE_KEY)}) === null`, 'snapshot cleared on save')
  s = await state()
  report.steps.afterSave = s
  check('save-cleans', s.dirty === 'false' && s.banner === false, s)

  await send('Page.reload')
  await waitApp('post-save-reload')
  await sleep(600)
  s = await state()
  report.steps.postSaveReload = s
  check('post-save-reload-clean', s.dirty === 'false' && s.banner === false && s.snapshot === false, s)

  // 4. Dirty again + forced reload + explicit discard.
  const added2 = await evaluate(`window.lowpolyEditorApi.execute({
    dslVersion: 1,
    baseRevision: window.lowpolyEditorApi.inspect().revision,
    commands: [{ type: 'add-part', partId: ${JSON.stringify(PART_ID)}, primitive: 'box', name: 'Recovery Box', position: { x: 0, y: 0, z: 0 }, scale: { x: 1.6, y: 1.6, z: 1.6 }, baseColor: [110, 150, 210, 255] }],
  })`)
  check('second-dirty-edit', added2?.ok === true, added2)
  await waitFor(`localStorage.getItem(${JSON.stringify(STORAGE_KEY)}) !== null`, 'snapshot persisted again')
  await send('Page.reload')
  await waitApp('second-reload')
  await waitFor(`document.querySelector('[data-unsaved-recovery]') !== null`, 'recovery banner again')
  await evaluate(`document.querySelector('[data-unsaved-recovery-discard]').click()`)
  await sleep(500)
  s = await state()
  report.steps.afterDiscard = s
  check('discard-clears', s.dirty === 'false' && s.partCount === '0' && s.banner === false && s.snapshot === false, s)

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
