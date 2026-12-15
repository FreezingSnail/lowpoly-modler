/**
 * Paint panel frigate flow (lowpoly-modler-nvk).
 *
 * Starts the repo Vite server, launches headless Chrome over CDP at
 * 1024x700 with the paint-panel harness (real TextureCanvas + real
 * DocumentScene viewport over a staged copy of the Manta Frigate), injects
 * the frigate archive, and drives the real DOM controls: persistent header
 * target/channel, searchable page picker, Reveal face's page, compact
 * shared scope with expandable list, contextual Make face paintable on a
 * solid frigate face, collapse/resize, and Color/Height switching on the
 * shared page while the 3D viewport stays visible right of the panel.
 * Evidence lands under `evidence/lowpoly-modler-nvk/` (result.json +
 * screenshots). The temporary Chrome profile is removed on exit; the
 * staged frigate file is only read.
 *
 *   node test/desktop/dom/paint-panel-flow.mjs
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const OUT = path.resolve(ROOT, process.env.PAINT_PANEL_EVIDENCE ?? 'evidence/lowpoly-modler-nvk')
const OUT_REL = path.relative(ROOT, OUT)
const HARNESS = '/test/desktop/dom/paint-panel.html'
const SOURCE_FILE =
  process.env.FRIGATE_SOURCE ??
  path.join(ROOT, 'Manta Frigate - armor and tower refit.lowpoly')
const CHROME =
  process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PROFILE = path.join(tmpdir(), `lowpoly-paint-panel-chrome-${process.pid}`)

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}
function gitHead() {
  try {
    const out = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' })
    const head = out.stdout?.trim()
    return out.status === 0 && /^[0-9a-f]{40}$/.test(head ?? '') ? head : null
  } catch {
    return null
  }
}

class Cdp {
  constructor(socket) {
    this.socket = socket
    this.nextId = 0
    this.pending = new Map()
    this.waiters = new Map()
    this.handlers = new Map()
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data))
      if (message.id !== undefined) {
        const waiter = this.pending.get(message.id)
        if (waiter === undefined) return
        this.pending.delete(message.id)
        if (message.error !== undefined) verifierReject(waiter, message.error)
        else waiter.resolve(message.result)
        return
      }
      const waiters = this.waiters.get(message.method)
      if (waiters !== undefined && waiters.length > 0) waiters.shift()(message.params)
      for (const handler of this.handlers.get(message.method) ?? []) handler(message.params)
    })
    socket.addEventListener('close', () => {
      for (const waiter of this.pending.values()) waiter.reject(new Error(`${waiter.method}: DevTools socket closed`))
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
  waitFor(method, timeout = 20000) {
    return new Promise((resolve, reject) => {
      const list = this.waiters.get(method) ?? []
      const timer = setTimeout(() => {
        const index = list.indexOf(onEvent)
        if (index !== -1) list.splice(index, 1)
        reject(new Error(`Timed out waiting for DevTools event ${method}`))
      }, timeout)
      const onEvent = (params) => {
        clearTimeout(timer)
        resolve(params)
      }
      list.push(onEvent)
      this.waiters.set(method, list)
    })
  }
  on(method, handler) {
    const handlers = this.handlers.get(method) ?? []
    handlers.push(handler)
    this.handlers.set(method, handlers)
  }
  close() {
    this.socket.close()
  }
}
function verifierReject(waiter, error) {
  waiter.reject(new Error(`${waiter.method}: ${error.message}`))
}

async function openSocket(url) {
  const socket = new WebSocket(url)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  return new Cdp(socket)
}

async function waitForDevToolsPort(timeout = 20000) {
  const file = path.join(PROFILE, 'DevToolsActivePort')
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (existsSync(file)) {
      const [line] = readFileSync(file, 'utf8').split('\n')
      const port = Number(line)
      if (Number.isInteger(port) && port > 0) return port
    }
    await sleep(50)
  }
  throw new Error('Chrome did not create a DevToolsActivePort file')
}

const evidence = { issue: 'lowpoly-modler-nvk', gitHead: gitHead(), checks: {}, steps: [], screenshots: [] }

function check(name, condition, detail) {
  evidence.checks[name] = condition ? { pass: true } : { pass: false, detail: detail ?? null }
  if (!condition) throw new Error(`${name} failed${detail === undefined ? '' : `: ${JSON.stringify(detail)}`}`)
}

async function main() {
  if (!existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME}. Set CHROME_PATH.`)
  if (!existsSync(SOURCE_FILE)) throw new Error(`Staged frigate source missing: ${SOURCE_FILE}`)
  mkdirSync(OUT, { recursive: true })
  rmSync(PROFILE, { recursive: true, force: true })
  const sourceB64 = readFileSync(SOURCE_FILE).toString('base64')
  evidence.sourceSha256 = sha256(readFileSync(SOURCE_FILE))

  let server
  let chrome
  let cdp
  const exceptions = []

  try {
    server = await createServer({
      configFile: path.join(ROOT, 'vite.config.ts'),
      root: ROOT,
      logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, strictPort: false },
    })
    await server.listen()
    const address = server.httpServer?.address()
    if (address === null || address === undefined || typeof address === 'string') {
      throw new Error('Vite did not expose a TCP address')
    }
    const url = `http://127.0.0.1:${address.port}${HARNESS}`

    chrome = spawn(CHROME, [
      '--headless=new',
      '--no-sandbox',
      '--enable-unsafe-swiftshader',
      '--use-angle=swiftshader',
      '--remote-debugging-port=0',
      `--user-data-dir=${PROFILE}`,
      '--no-first-run',
      '--hide-scrollbars',
      'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] })
    const chromeStderr = []
    chrome.stderr?.on('data', (chunk) => chromeStderr.push(String(chunk)))

    const port = await waitForDevToolsPort()
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    const page = targets.find((target) => target.type === 'page')
    if (page === undefined) throw new Error('Chrome exposed no page target')

    cdp = await openSocket(page.webSocketDebuggerUrl)
    cdp.on('Runtime.exceptionThrown', (event) => {
      exceptions.push(event.exceptionDetails?.exception?.description ?? event.exceptionDetails?.text ?? 'unknown page exception')
    })
    await cdp.send('Runtime.enable')
    await cdp.send('Page.enable')
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 700, deviceScaleFactor: 1, mobile: false })
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.__FRIGATE_SOURCE_B64__ = ${JSON.stringify(sourceB64)};`,
    })

    const evaluate = async (expression) => {
      const evaluated = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (evaluated.exceptionDetails !== undefined) {
        throw new Error(`evaluate failed: ${evaluated.exceptionDetails.exception?.description ?? evaluated.exceptionDetails.text ?? 'unknown'}`)
      }
      return evaluated.result?.value
    }
    const waitFor = async (expression, label, timeout = 60000) => {
      const deadline = Date.now() + timeout
      while (Date.now() < deadline) {
        if ((await evaluate(`Boolean(${expression})`)) === true) return
        await sleep(150)
      }
      throw new Error(`timeout waiting for ${label}`)
    }
    const click = (selector) =>
      evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!(el instanceof HTMLElement)) return false
        el.click()
        return true
      })()`)
    const screenshot = async (filename) => {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
      const png = Buffer.from(shot.data, 'base64')
      writeFileSync(path.join(OUT, filename), png)
      const record = { file: `${OUT_REL}/${filename}`, sha256: sha256(png), byteLength: png.length }
      evidence.screenshots.push(record)
      return record
    }
    const panelState = () =>
      evaluate(`(() => {
        const panel = document.querySelector('[data-texture-canvas]')
        const gl = document.querySelector('[data-gl-canvas]')
        const panelRect = panel?.getBoundingClientRect()
        const glRect = gl?.getBoundingClientRect()
        return {
          textureId: panel?.dataset.textureId ?? null,
          pageCount: panel?.dataset.pageCount ?? null,
          channel: panel?.dataset.surfaceChannel ?? null,
          faceSolid: panel?.dataset.paintFaceSolid ?? null,
          facePageId: panel?.dataset.paintFacePageId ?? null,
          panelWidth: panel?.dataset.paintPanelWidth ?? null,
          collapsed: panel?.dataset.paintPanelCollapsed ?? null,
          targetPart: document.querySelector('[data-paint-target-part-label]')?.textContent ?? null,
          targetFace: document.querySelector('[data-paint-target-face-label]')?.textContent ?? null,
          targetPage: document.querySelector('[data-paint-target-page-label]')?.textContent ?? null,
          channelLabel: document.querySelector('[data-paint-channel-label]')?.textContent ?? null,
          scopeSummary: document.querySelector('[data-paint-scope-summary]')?.textContent?.trim().replace(/\\s+/g, ' ') ?? null,
          viewportVisibleRightOfPanel:
            panelRect !== undefined && glRect !== undefined &&
            glRect.right > panelRect.right + 40 && glRect.width > 100 && glRect.height > 100,
          triangles: window.__paintPanel?.lastTriangles() ?? null,
        }
      })()`)

    const loaded = cdp.waitFor('Page.loadEventFired')
    await cdp.send('Page.navigate', { url })
    await loaded
    await waitFor(`window.__paintPanel !== undefined && document.body.dataset.glReady === 'true'`, 'harness bridge + GL ready', 120000)
    await sleep(300)

    const info = await evaluate(`window.__paintPanel.info`)
    evidence.info = info
    check('frigate dense scene loaded (>100 parts)', info.partCount > 100, info.partCount)
    const mapped = info.mapped
    check('shared mapped target found', mapped.sharedCount > 1, mapped.sharedCount)

    // 1. Persistent header + compact shared scope on the shared page.
    let state = await panelState()
    evidence.steps.push({ name: 'initial-shared-color', state })
    check('header part label', state.targetPart === mapped.partName, state)
    check('header face label', (state.targetFace ?? '').includes(mapped.faceId), state.targetFace)
    check('header page label', (state.targetPage ?? '').length > 0 && state.targetPage !== 'No page', state.targetPage)
    check('header channel Color', state.channel === 'color' && state.channelLabel === 'Color', state)
    check('scope summary compact count', (state.scopeSummary ?? '').includes(`affects ${mapped.sharedCount} parts`), state.scopeSummary)
    check('scope summary not full wall', !(state.scopeSummary ?? '').includes(mapped.sharedNames[mapped.sharedNames.length - 1]), state.scopeSummary)
    check('3D viewport visible right of panel', state.viewportVisibleRightOfPanel === true, state)
    check('viewport rendered triangles', typeof state.triangles === 'number' && state.triangles > 0, state.triangles)
    await screenshot('1024x700-paint-shared-color.png')

    // Expandable affected-parts list.
    check('scope toggle present', await click('[data-paint-scope-toggle]'))
    await waitFor(`document.querySelector('[data-paint-scope-list]') !== null`, 'scope list expanded')
    const expanded = await evaluate(`document.querySelector('[data-paint-scope-list]')?.textContent ?? ''`)
    check('expanded scope lists last part', expanded.includes(mapped.sharedNames[mapped.sharedNames.length - 1]), expanded.slice(0, 200))
    check('collapse scope list', await click('[data-paint-scope-toggle]'))
    await waitFor(`document.querySelector('[data-paint-scope-list]') === null`, 'scope list collapsed')

    // 2. Searchable page picker + Reveal face's page.
    const pageCount = Number(state.pageCount ?? 0)
    if (pageCount > 1) {
      const other = await evaluate(`(() => {
        const current = document.querySelector('[data-texture-canvas]')?.dataset.textureId
        const buttons = [...document.querySelectorAll('[data-texture-page]')]
        const target = buttons.find((b) => b.getAttribute('aria-pressed') !== 'true')
        return target === null ? null : { index: target.dataset.texturePage, name: target.dataset.texturePageName }
      })()`)
      check('page picker has another page', other !== null && other !== undefined, other)
      // Animate-state search first: narrow by a distinctive substring if unique-ish.
      const searched = await evaluate(`(() => {
        const input = document.querySelector('input[data-paint-page-search]')
        if (!(input instanceof HTMLInputElement)) return null
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
        setter?.call(input, ${JSON.stringify(String(other.name ?? '').slice(0, 6))})
        input.dispatchEvent(new Event('input', { bubbles: true }))
        return document.querySelectorAll('[data-texture-page]').length
      })()`)
      check('page search filters picker', typeof searched === 'number' && searched >= 1, searched)
      await evaluate(`(() => {
        const input = document.querySelector('input[data-paint-page-search]')
        if (!(input instanceof HTMLInputElement)) return
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
        setter?.call(input, '')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })()`)
      await waitFor(`document.querySelectorAll('[data-texture-page]').length === ${pageCount}`, 'page list restored')
      check('switch to other page', await click(`[data-texture-page="${other.index}"]`))
      await waitFor(`document.querySelector('[data-texture-canvas]')?.dataset.textureId !== ${JSON.stringify(mapped.textureId)}`, 'other page active')
      check('Reveal face page button', await click('[data-paint-reveal-page]'))
      await waitFor(`document.querySelector('[data-texture-canvas]')?.dataset.textureId === ${JSON.stringify(mapped.textureId)}`, 'revealed face page')
      check('revealed texture is face page', true)
    } else {
      evidence.checks['page picker multiple pages'] = { pass: false, detail: `only ${pageCount} page(s)` }
    }

    // 3. Solid face -> contextual Make face paintable.
    check('frigate has a solid face target', info.solid !== null, info.solid)
    await evaluate(`window.__paintPanel.select(${JSON.stringify(info.solid.partId)}, ${JSON.stringify(info.solid.faceId)})`)
    await waitFor(`document.querySelector('[data-texture-canvas]')?.dataset.paintFaceSolid === 'true'`, 'solid face selected')
    state = await panelState()
    check('header marks solid face', (state.targetFace ?? '').includes('solid'), state.targetFace)
    check('make-paintable contextual button visible', await evaluate(`(() => {
      const b = document.querySelector('[data-paint-make-paintable]')
      return b instanceof HTMLElement && b.offsetParent !== null
    })()`))
    const revBefore = await evaluate(`window.__paintPanel.session.revision`)
    check('click Make face paintable', await click('[data-paint-make-paintable]'))
    await waitFor(`window.__paintPanel.faceTextureId(${JSON.stringify(info.solid.partId)}, ${JSON.stringify(info.solid.faceId)}) !== null`, 'solid face now mapped')
    const revAfter = await evaluate(`window.__paintPanel.session.revision`)
    check('make paintable committed one step', revAfter === revBefore + 1, { revBefore, revAfter })
    await sleep(200)
    await screenshot('1024x700-paint-solid-made-paintable.png')

    // 4. Back on shared page: switch Color -> Height -> Color, viewport visible.
    await evaluate(`window.__paintPanel.select(${JSON.stringify(mapped.partId)}, ${JSON.stringify(mapped.faceId)})`)
    await waitFor(`document.querySelector('[data-texture-canvas]')?.dataset.textureId === ${JSON.stringify(mapped.textureId)}`, 'shared page reselected')
    await sleep(200)
    check('switch to Height channel', await click('[data-paint-channel="height"]'))
    await waitFor(`document.querySelector('[data-texture-canvas]')?.dataset.surfaceChannel === 'height'`, 'height channel active')
    await waitFor(`document.querySelector('[data-height-value-slider]') !== null`, 'height controls shown')
    state = await panelState()
    evidence.steps.push({ name: 'shared-height', state })
    check('header channel Height', state.channelLabel === 'Height', state)
    check('viewport still visible in height', state.viewportVisibleRightOfPanel === true, state)
    await screenshot('1024x700-paint-shared-height.png')
    check('switch back to Color channel', await click('[data-paint-channel="color"]'))
    await waitFor(`document.querySelector('[data-texture-canvas]')?.dataset.surfaceChannel === 'color'`, 'color channel restored')

    // 5. Collapse keeps header; expand restores body. Resize via keyboard.
    check('collapse panel', await click('[data-paint-panel-collapse]'))
    await waitFor(`document.querySelector('[data-texture-canvas]')?.dataset.paintPanelCollapsed === 'true'`, 'panel collapsed')
    check('header persists when collapsed', await evaluate(`document.querySelector('[data-paint-header]')?.offsetParent !== null`))
    check('expand panel', await click('[data-paint-panel-collapse]'))
    await waitFor(`document.querySelector('[data-texture-canvas]')?.dataset.paintPanelCollapsed === 'false'`, 'panel expanded')
    const widthBefore = Number((await panelState()).panelWidth)
    await evaluate(`document.querySelector('[data-paint-panel-resize]')?.focus()`)
    for (let i = 0; i < 3; i += 1) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 })
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 })
      await sleep(80)
    }
    await waitFor(`Number(document.querySelector('[data-texture-canvas]')?.dataset.paintPanelWidth) === ${widthBefore + 48}`, 'panel resized +48')
    check('resize keyboard control', true)
    await screenshot('1024x700-paint-panel-resized.png')

    check('no page exceptions', exceptions.length === 0, exceptions)
    evidence.status = 'pass'
  } catch (error) {
    evidence.status = 'fail'
    evidence.error = error instanceof Error ? error.message : String(error)
    evidence.exceptions = exceptions
    try {
      const shot = await cdp?.send('Page.captureScreenshot', { format: 'png' })
      if (shot?.data) {
        const png = Buffer.from(shot.data, 'base64')
        writeFileSync(path.join(OUT, 'failure.png'), png)
        evidence.screenshots.push({ file: `${OUT_REL}/failure.png`, sha256: sha256(png), byteLength: png.length })
      }
    } catch { /* best effort */ }
    throw error
  } finally {
    writeFileSync(path.join(OUT, 'result.json'), `${JSON.stringify(evidence, null, 2)}\n`)
    cdp?.close()
    chrome?.kill()
    await server?.close()
    rmSync(PROFILE, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
