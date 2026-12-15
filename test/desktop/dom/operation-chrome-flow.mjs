/**
 * Persistent operation/project chrome check (lowpoly-modler-15i).
 *
 * Runs the real Vite app in headless Chrome (desktop runtime stubbed on)
 * at 1024x700 and asserts, with the Parts list scrolled and the Agent tab
 * open: the project name + unsaved state in the titlebar, and busy /
 * failure / cancelled states in the sticky sidebar footer — never only at
 * the end of the Parts scroll area. Also asserts Join and Weld sit
 * together with scope, destination and effects copy, disabled reasons are
 * visible beside their actions, and a cancelled Weld reports beside Weld
 * plus in the footer.
 *
 * Usage: node test/desktop/dom/operation-chrome-flow.mjs
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-15i')
const FIXTURE = path.join(ROOT, 'test', 'desktop', 'fixtures', 'example-project.lowpoly')
const GARBAGE_GLB = path.join(OUT, 'not-a-model.glb')
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_OPERATION_CHROME_PORT ?? 4241)
const DEBUG_PORT = Number(process.env.LOWPOLY_OPERATION_CHROME_DEBUG_PORT ?? 9491)
const PROFILE = path.join(OUT, 'chrome-profile')

mkdirSync(OUT, { recursive: true })
rmSync(PROFILE, { recursive: true, force: true })
mkdirSync(PROFILE, { recursive: true })
writeFileSync(GARBAGE_GLB, 'this is not a glb model at all')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function assert(cond, msg) { if (!cond) throw new Error(`Check failed: ${msg}`) }

class Cdp {
  constructor(socket) {
    this.socket = socket; this.nextId = 0; this.pending = new Map()
    socket.addEventListener('message', (e) => {
      const m = JSON.parse(String(e.data))
      if (m.id === undefined) return
      const w = this.pending.get(m.id); this.pending.delete(m.id)
      if (m.error !== undefined) w.reject(new Error(`${w.method}: ${m.error.message}`))
      else w.resolve(m.result)
    })
    socket.addEventListener('close', () => { for (const w of this.pending.values()) w.reject(new Error('DevTools socket closed')) })
  }
  send(method, params = {}) {
    const id = ++this.nextId
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject, method }); this.socket.send(JSON.stringify({ id, method, params })) })
  }
  close() { this.socket.close() }
}
async function waitForEndpoint(timeout = 20000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    try {
      const list = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`).then((r) => r.json())
      const page = list.find((x) => x.type === 'page')
      if (page !== undefined) return page.webSocketDebuggerUrl
    } catch {}
    await sleep(100)
  }
  throw new Error('Chrome DevTools endpoint did not start')
}
let cdp
async function evaluate(expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true })
  if (result.exceptionDetails !== undefined) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
  return result.result.value
}
async function waitFor(expression, label, timeout = 30000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) { if (await evaluate(expression)) return; await sleep(80) }
  throw new Error(`timed out waiting for ${label}`)
}
async function screenshot(name) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(path.join(OUT, name), Buffer.from(shot.data, 'base64'))
}
async function setViewport(width, height) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
  await waitFor(`window.innerWidth === ${width} && window.innerHeight === ${height}`, `viewport ${width}x${height}`)
  await sleep(150)
}
const click = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)})?.click()`)
const metaClick = (selector) =>
  evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (node === null) return false
    node.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true }))
    return true
  })()`)
const clickText = (text) =>
  evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === ${JSON.stringify(text)})?.click()`)

const chromeStateExpr = `(() => {
  const rect = (el) => {
    if (el === null) return null
    const b = el.getBoundingClientRect()
    return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, width: b.width, height: b.height,
      inViewport: b.width > 0 && b.height > 0 && b.top >= -1 && b.bottom <= window.innerHeight + 1 && b.left >= -1 && b.right <= window.innerWidth + 1 }
  }
  const titlebarOp = document.querySelector('[data-active-operation]')
  const titleErr = document.querySelector('[data-active-operation-error]')
  const titleCancel = document.querySelector('[data-active-operation-cancelled]')
  const footerOp = document.querySelector('[data-operation-chrome]')
  return {
    innerWidth: window.innerWidth, innerHeight: window.innerHeight,
    docScrollWidth: document.documentElement.scrollWidth,
    projectName: document.querySelector('[data-project-name]')?.textContent?.trim() ?? '',
    saveState: document.querySelector('[data-project-save-state]')?.getAttribute('data-project-save-state') ?? '',
    saveStateText: document.querySelector('[data-project-save-state]')?.textContent?.trim() ?? '',
    projectChrome: rect(document.querySelector('[data-project-chrome]')),
    activeOperation: titlebarOp?.textContent?.trim() ?? '',
    activeOperationRect: rect(titlebarOp),
    titleError: titleErr !== null,
    titleCancelled: titleCancel !== null,
    footerTone: document.querySelector('[data-panel-footer]')?.getAttribute('data-operation-tone') ?? '',
    footerState: document.querySelector('[data-footer-operation-state]')?.textContent?.trim() ?? '',
    footerProjectState: document.querySelector('[data-footer-project-save-state]')?.getAttribute('data-footer-project-save-state') ?? '',
    footerOperation: footerOp?.textContent?.trim() ?? '',
    footerOperationRect: rect(footerOp),
    footerRect: rect(document.querySelector('[data-panel-footer]')),
    importErrorInline: document.querySelector('[data-import-error-inline]')?.textContent?.trim() ?? '',
    importErrorInlineRect: rect(document.querySelector('[data-import-error-inline]')),
    weldOutcomeTone: document.querySelector('[data-weld-outcome]')?.getAttribute('data-weld-outcome-tone') ?? '',
    weldOutcome: document.querySelector('[data-weld-outcome]')?.textContent?.trim() ?? '',
    weldCancelVisible: document.querySelector('[data-weld-cancel]') !== null,
    agentVisible: (() => { const p = document.querySelector('[data-sidebar-panel="agent"]'); return p !== null && !p.hidden })(),
  }
})()`
const chromeState = () => evaluate(chromeStateExpr)
const joinWeldStateExpr = `(() => {
  const panel = document.querySelector('[data-join-weld-panel]')
  const joinBtn = document.querySelector('[data-join-parts]')
  const weldBtn = document.querySelector('[data-weld-parts]')
  const rect = (el) => { if (el === null) return null; const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right } }
  return {
    panel: panel !== null,
    panelRect: (() => { if (panel === null) return null; const b = panel.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, inViewport: b.width > 0 && b.top >= -1 && b.bottom <= window.innerHeight + 1 } })(),
    scope: document.querySelector('[data-join-weld-scope]')?.textContent?.trim() ?? '',
    joinEffects: document.querySelector('[data-join-effects]')?.textContent?.trim() ?? '',
    weldEffects: document.querySelector('[data-weld-effects]')?.textContent?.trim() ?? '',
    joinDestSummary: document.querySelector('[data-join-destination-summary]')?.textContent?.trim() ?? '',
    weldDestSummary: document.querySelector('[data-weld-destination-summary]')?.textContent?.trim() ?? '',
    joinDestination: document.querySelector('[data-join-destination]')?.selectedOptions?.[0]?.textContent?.trim() ?? '',
    weldDestination: document.querySelector('[data-weld-destination]')?.selectedOptions?.[0]?.textContent?.trim() ?? '',
    joinDisabled: joinBtn?.disabled ?? null,
    weldDisabled: weldBtn?.disabled ?? null,
    joinReason: document.querySelector('[data-join-block-reason]')?.textContent?.trim() ?? '',
    weldReason: document.querySelector('[data-weld-block-reason]')?.textContent?.trim() ?? '',
    joinRect: rect(joinBtn), weldRect: rect(weldBtn),
    joinBeforeWeld: (() => { const j = joinBtn?.getBoundingClientRect(); const w = weldBtn?.getBoundingClientRect(); return j !== undefined && w !== undefined && j.top >= w.top && panel?.contains(joinBtn) && panel?.contains(weldBtn) })(),
    partsListBottom: document.querySelector('[data-parts-list-scroll]')?.getBoundingClientRect().bottom ?? null,
    panelAboveList: (() => { const p = panel?.getBoundingClientRect(); const l = document.querySelector('[data-parts-list-scroll]')?.getBoundingClientRect(); return p !== undefined && l !== undefined && p.bottom <= l.top + 1 })(),
  }
})()`
const joinWeldState = () => evaluate(joinWeldStateExpr)

async function keyZ({ meta = true, shift = false } = {}) {
  const modifiers = (meta ? 4 : 0) | (shift ? 8 : 0)
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: shift ? 'Z' : 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, nativeVirtualKeyCode: 90, modifiers })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: shift ? 'Z' : 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, nativeVirtualKeyCode: 90, modifiers })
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
    invoke() { return Promise.reject(new Error('offline operation-chrome check')) },
  }
})()`

async function addBox() {
  await evaluate(`document.querySelector('.add-button')?.click()`)
  await waitFor(`document.querySelectorAll('.add-menu button').length > 0`, 'add menu')
  await clickText('Box')
  await sleep(100)
}
const boxIds = () => evaluate(`[...document.querySelectorAll('[data-part-id]')]
  .filter((row) => row.querySelector('.part-name')?.textContent?.startsWith('Box'))
  .map((row) => row.getAttribute('data-part-id'))`)
async function selectBoxes(ids) {
  await click(`[data-part-id="${ids[0]}"]`)
  for (const id of ids.slice(1)) await metaClick(`[data-part-id="${id}"]`)
  await waitFor(`document.querySelectorAll('.part-row[aria-pressed="true"]').length === ${ids.length}`, `${ids.length} boxes selected`)
  await sleep(150)
}

async function main() {
  if (!existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME}. Set CHROME_PATH.`)
  const vite = await createServer({ root: ROOT, server: { host: '127.0.0.1', port: PORT, strictPort: true }, logLevel: 'error' })
  await vite.listen()
  const chrome = spawn(CHROME, ['--headless=new', '--no-sandbox', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${PROFILE}`, '--no-first-run', '--hide-scrollbars', 'about:blank'], { stdio: 'ignore' })
  const evidence = { issue: 'lowpoly-modler-15i', startedAt: new Date().toISOString(), checks: {}, states: {}, screenshots: [] }
  try {
    const socket = new WebSocket(await waitForEndpoint())
    await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }) })
    cdp = new Cdp(socket)
    await cdp.send('Page.enable'); await cdp.send('Runtime.enable'); await cdp.send('DOM.enable')
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT })
    await setViewport(1024, 700)
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
    await waitFor(`document.querySelector('[data-project-file-input]') !== null`, 'project input')

    const documentNode = await cdp.send('DOM.getDocument', { depth: 0 })
    const inputNode = await cdp.send('DOM.querySelector', { nodeId: documentNode.root.nodeId, selector: '[data-project-file-input]' })
    await cdp.send('DOM.setFileInputFiles', { files: [FIXTURE], nodeId: inputNode.nodeId })
    await waitFor(`document.querySelector('.app')?.getAttribute('data-part-count') === '5'`, 'fixture open')
    await sleep(300)

    let s = await chromeState()
    evidence.states.opened = s
    evidence.checks.projectNameInTitlebar = s.projectName.length > 0 && s.projectChrome?.inViewport === true
    evidence.checks.noHorizontalScrollOpened = s.docScrollWidth <= s.innerWidth + 1

    // Dirty: adding parts makes the project unsaved; the chip + footer say so.
    for (let i = 0; i < 8; i += 1) await addBox()
    await waitFor(`document.querySelector('[data-project-save-state]')?.getAttribute('data-project-save-state') === 'unsaved'`, 'unsaved chip')
    s = await chromeState()
    evidence.states.dirty = s
    evidence.checks.unsavedInTitlebar = s.saveState === 'unsaved' && /Unsaved/u.test(s.saveStateText) && s.projectChrome.inViewport
    evidence.checks.unsavedInFooter = s.footerProjectState === 'unsaved'

    // Scroll the Parts list (and the whole sidebar) to the bottom: chrome stays put.
    await evaluate(`(() => {
      const list = document.querySelector('[data-parts-list-scroll]')
      if (list !== null) list.scrollTop = list.scrollHeight
      const panel = document.querySelector('.parts-panel')
      if (panel !== null) panel.scrollTop = panel.scrollHeight
      return true
    })()`)
    await sleep(200)
    s = await chromeState()
    evidence.states.scrolled = s
    evidence.checks.chromeVisibleWhenPartsScrolled =
      s.projectChrome.inViewport === true && s.footerRect?.inViewport === true

    // Join + Weld together: scope, destinations, effects above the list.
    const boxes = await boxIds()
    assert(boxes.length >= 8, `expected 8 Box rows, saw ${boxes.length}`)
    await selectBoxes(boxes)
    // Return the sidebar to the top so the panel above the list is in view.
    await evaluate(`(() => {
      const panel = document.querySelector('.parts-panel')
      if (panel !== null) panel.scrollTop = 0
      const list = document.querySelector('[data-parts-list-scroll]')
      if (list !== null) list.scrollTop = 0
      return true
    })()`)
    await sleep(200)
    let jw = await joinWeldState()
    evidence.states.joinWeld = jw
    evidence.checks.joinWeldTogether =
      jw.panel === true && jw.joinBeforeWeld === true && jw.panelAboveList === true &&
      jw.panelRect?.inViewport === true
    evidence.checks.joinWeldScopeAndDestinations =
      /8 parts selected/u.test(jw.scope) &&
      jw.joinDestSummary.startsWith('into ') && jw.weldDestSummary.startsWith('into ')
    evidence.checks.joinWeldEffectsExplained =
      /paint stays on their faces/u.test(jw.joinEffects) &&
      /bakes onto a new sheet/u.test(jw.weldEffects) &&
      jw.joinDestination.length > 0 && jw.weldDestination.length > 0
    await screenshot('1024x700-join-weld.png'); evidence.screenshots.push('1024x700-join-weld.png')

    // Disabled reasons at the actions: lock one selected box.
    await click(`[data-part-toggle-lock="${boxes[1]}"]`)
    await sleep(200)
    jw = await joinWeldState()
    evidence.states.locked = jw
    evidence.checks.disabledReasonsBesideActions =
      jw.joinDisabled === true && jw.weldDisabled === true &&
      /Locked/u.test(jw.joinReason) && /Locked/u.test(jw.weldReason)
    await click(`[data-part-toggle-lock="${boxes[1]}"]`)
    await sleep(200)

    // Busy + cancelled Weld: capture the busy chrome, then cancel.
    let busySeen = null
    let cancelled = false
    for (let attempt = 0; attempt < 3 && !cancelled; attempt += 1) {
      await selectBoxes(boxes)
      await click('[data-weld-parts]')
      let seen = null
      for (let poll = 0; poll < 300 && seen === null; poll += 1) {
        const st = await chromeState()
        if (st.weldCancelVisible) seen = st
        else await sleep(10)
      }
      if (seen !== null && busySeen === null) busySeen = seen
      if (seen !== null) {
        await click('[data-weld-cancel]')
        try {
          await waitFor(`document.querySelector('[data-weld-outcome-tone="cancelled"]') !== null`, 'weld cancelled outcome', 15000)
          cancelled = true
        } catch {}
      }
      if (!cancelled) {
        // Weld finished before cancel landed: undo and retry.
        const count = await evaluate(`document.querySelector('.app')?.getAttribute('data-part-count')`)
        if (Number(count) < 13) {
          await keyZ()
          await waitFor(`document.querySelector('.app')?.getAttribute('data-part-count') === '13'`, 'undo raced weld')
        }
        await sleep(150)
      }
    }
    evidence.states.weldBusy = busySeen
    evidence.checks.busyVisibleWhileWelding =
      busySeen !== null && busySeen.footerTone === 'busy' &&
      /Weld/u.test(busySeen.activeOperation) && busySeen.footerOperationRect?.inViewport === true
    const afterCancel = await chromeState()
    evidence.states.weldCancelled = afterCancel
    evidence.checks.cancelledBesideWeldAndFooter =
      cancelled === true && afterCancel.weldOutcomeTone === 'cancelled' &&
      /cancelled/u.test(afterCancel.weldOutcome)

    // Agent tab open: cancelled + unsaved + project still visible.
    await click('[data-sidebar-tab="agent"]')
    await sleep(300)
    s = await chromeState()
    evidence.states.agentCancelled = s
    evidence.checks.agentTabOpen = s.agentVisible === true
    evidence.checks.chromeVisibleWithAgentOpen =
      s.projectChrome.inViewport === true &&
      /Unsaved/u.test(s.saveStateText) &&
      (s.footerTone === 'cancelled' ? s.footerOperationRect?.inViewport === true : false)
    await screenshot('1024x700-agent-cancelled.png'); evidence.screenshots.push('1024x700-agent-cancelled.png')

    // Back to Parts, then a failure: garbage import beside Import Model.
    await click('[data-sidebar-tab="parts"]')
    await sleep(200)
    const doc2 = await cdp.send('DOM.getDocument', { depth: 0 })
    const importNode = await cdp.send('DOM.querySelector', { nodeId: doc2.root.nodeId, selector: '[data-import-file-input]' })
    assert(importNode.nodeId !== undefined, 'import input exists')
    await cdp.send('DOM.setFileInputFiles', { files: [GARBAGE_GLB], nodeId: importNode.nodeId })
    await waitFor(`document.querySelector('[data-import-error-inline]') !== null`, 'inline import error', 20000)
    await sleep(200)
    s = await chromeState()
    evidence.states.importFailure = s
    evidence.checks.failureBesideImportAndFooter =
      s.importErrorInline.length > 0 && s.importErrorInlineRect?.inViewport === true &&
      s.footerTone === 'error' && s.footerOperationRect?.inViewport === true && s.titleError === true
    await screenshot('1024x700-import-failure.png'); evidence.screenshots.push('1024x700-import-failure.png')

    // Failure visible with Agent open too.
    await click('[data-sidebar-tab="agent"]')
    await sleep(300)
    s = await chromeState()
    evidence.states.agentFailure = s
    evidence.checks.failureVisibleWithAgentOpen =
      s.agentVisible === true && s.footerTone === 'error' &&
      s.footerOperationRect?.inViewport === true && s.projectChrome.inViewport === true
    await screenshot('1024x700-agent-failure.png'); evidence.screenshots.push('1024x700-agent-failure.png')
    await click('[data-sidebar-tab="parts"]')
    await sleep(200)

    // Laptop-width spot check at 1280x800.
    await setViewport(1280, 800)
    s = await chromeState()
    evidence.states.wide = s
    evidence.checks.chromeVisibleAt1280 =
      s.projectChrome.inViewport === true && s.footerRect?.inViewport === true &&
      s.docScrollWidth <= s.innerWidth + 1
    await screenshot('1280x800-operation-failure.png'); evidence.screenshots.push('1280x800-operation-failure.png')

    evidence.finishedAt = new Date().toISOString()
    const failed = Object.entries(evidence.checks).filter(([, v]) => v !== true).map(([k]) => k)
    evidence.ok = failed.length === 0
    writeFileSync(path.join(OUT, 'operation-chrome.json'), JSON.stringify(evidence, null, 2))
    console.log(JSON.stringify({ ok: evidence.ok, failed, checks: evidence.checks }, null, 2))
    if (failed.length > 0) process.exitCode = 1
  } catch (error) {
    evidence.ok = false
    evidence.error = error instanceof Error ? error.stack ?? error.message : String(error)
    evidence.finishedAt = new Date().toISOString()
    try { writeFileSync(path.join(OUT, 'operation-chrome.json'), JSON.stringify(evidence, null, 2)) } catch {}
    console.error(error)
    process.exitCode = 1
  } finally {
    try { cdp?.close() } catch {}
    chrome.kill('SIGTERM')
    await vite.close()
    await sleep(250)
    rmSync(PROFILE, { recursive: true, force: true })
  }
}
main()
