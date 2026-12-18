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
const DEMO_OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-a8h.1')
const GARDEN_FIXTURE = path.join(
  ROOT,
  'example/hadal-garden/Hadal-Garden-Optimized.lowpoly',
)
const GARDEN_PART_COUNT = 236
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
      recoveryReuses: Number(app?.dataset.recoveryReuses ?? NaN),
      recoveryCachedArchives: Number(
        app?.dataset.recoveryCachedArchives ?? NaN,
      ),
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

async function openGardenFixture() {
  const documentNode = await send('DOM.getDocument', { depth: -1 })
  const input = await send('DOM.querySelector', {
    nodeId: documentNode.root.nodeId,
    selector: '[data-project-file-input]',
  })
  if (input.nodeId === 0) throw new Error('project file input not found')
  await send('DOM.setFileInputFiles', {
    files: [GARDEN_FIXTURE],
    nodeId: input.nodeId,
  })
  await waitFor(
    `document.querySelector('.app')?.dataset.partCount === '${GARDEN_PART_COUNT}'`,
    'Garden archive opened',
    120000,
  )
  await waitFor(
    `document.querySelector('[data-project-save]')?.dataset.projectDirty === 'false'`,
    'Garden clean baseline',
    120000,
  )
  await sleep(600)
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
      afterRename.recoveryEncodes === 2 &&
        afterRename.recoveryCachedArchives === 2,
      afterRename,
    )
    demo.counts.twoDirtySlots = {
      encodes: afterRename.recoveryEncodes,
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
