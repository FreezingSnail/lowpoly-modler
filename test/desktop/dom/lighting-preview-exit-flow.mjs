/**
 * Temporary lighting preview exit flow (lowpoly-modler-w7v).
 *
 * Runs the real Vite app in headless Chrome, seeds one mapped box through
 * the live editor API, enters Paint, enables the Lit comparison, and
 * verifies every exit path restores the saved rig while leaving project
 * revision and dirty state untouched:
 *
 * - the viewport "Lighting preview" banner + pointer exit button,
 * - Escape (with focus outside any Escape-owning editor control),
 * - leaving Paint via the Paint mode button,
 * - leaving Paint via Digit4 (Shape) and Digit1 (Move/Object) shortcuts,
 * - project replacement (New + dirty Discard), including Escape being
 *   owned by the dirty-confirmation dialog while it is open (Escape
 *   cancels the dialog; the preview persists until a real exit).
 *
 * Evidence lands under `evidence/lowpoly-modler-w7v/` (result.json +
 * banner screenshot). The temporary Chrome profile is removed on exit.
 *
 *   node test/desktop/dom/lighting-preview-exit-flow.mjs
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const OUT = path.resolve(
  ROOT,
  process.env.LIGHTING_PREVIEW_EVIDENCE ?? 'evidence/lowpoly-modler-w7v',
)
const OUT_REL = path.relative(ROOT, OUT)
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_LIGHTING_PREVIEW_PORT ?? 4229)
const DEBUG_PORT = Number(process.env.LOWPOLY_LIGHTING_PREVIEW_DEBUG_PORT ?? 9389)
const PROFILE = path.join(OUT, 'chrome-profile')
const URL = `http://127.0.0.1:${PORT}/`
const PART_ID = 'w7v-preview-box'

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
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
        if (message.error !== undefined) {
          waiter.reject(new Error(`${waiter.method}: ${message.error.message}`))
        } else {
          waiter.resolve(message.result)
        }
        return
      }
      const waiters = this.waiters.get(message.method)
      if (waiters !== undefined && waiters.length > 0) {
        waiters.shift()(message.params)
      }
      for (const handler of this.handlers.get(message.method) ?? []) {
        handler(message.params)
      }
    })
    socket.addEventListener('close', () => {
      for (const waiter of this.pending.values()) {
        waiter.reject(new Error(`${waiter.method}: DevTools socket closed`))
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

const evidence = {
  issue: 'lowpoly-modler-w7v',
  gitHead: gitHead(),
  checks: {},
  steps: [],
}

function recordStep(name, state) {
  evidence.steps.push({ name, state })
}

function check(name, condition, detail) {
  evidence.checks[name] = condition
    ? { pass: true }
    : { pass: false, detail: detail ?? null }
  if (!condition) {
    throw new Error(
      `${name} failed${detail === undefined ? '' : `: ${JSON.stringify(detail)}`}`,
    )
  }
}

async function main() {
  if (!existsSync(CHROME)) {
    throw new Error(`Chrome not found at ${CHROME}. Set CHROME_PATH to an installed Chrome.`)
  }
  mkdirSync(OUT, { recursive: true })
  rmSync(PROFILE, { recursive: true, force: true })
  mkdirSync(PROFILE, { recursive: true })

  let server
  let chrome
  let cdp
  const exceptions = []

  const evaluate = async (expression) => {
    const evaluated = await cdp.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })
    if (evaluated.exceptionDetails !== undefined) {
      throw new Error(
        `evaluate failed: ${evaluated.exceptionDetails.exception?.description ?? evaluated.exceptionDetails.text ?? 'unknown'}`,
      )
    }
    return evaluated.result?.value
  }

  const waitFor = async (expression, label, timeout = 30000) => {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const value = await evaluate(`Boolean(${expression})`)
      if (value === true) return
      await sleep(100)
    }
    throw new Error(`timeout waiting for ${label}`)
  }

  const state = () =>
    evaluate(`(() => {
      const app = document.querySelector('.app')
      const viewport = document.querySelector('.viewport-host')
      const banner = document.querySelector('[data-lighting-preview-banner]')
      const save = document.querySelector('[data-project-save]')
      return {
        preview: app?.dataset.lightingPreview ?? null,
        mode: app?.dataset.editorMode ?? null,
        continuous: viewport?.dataset.continuousLighting ?? null,
        viewportPreview: viewport?.dataset.lightingPreview ?? null,
        banner: banner !== null,
        bannerText: banner?.textContent?.trim().replace(/\\s+/g, ' ') ?? null,
        exitVisible: (() => {
          const exit = document.querySelector('[data-lighting-preview-exit]')
          if (!(exit instanceof HTMLElement)) return false
          const rect = exit.getBoundingClientRect()
          return rect.width > 0 && rect.height > 0 && exit.offsetParent !== null
        })(),
        revision: window.lowpolyEditorApi.inspect().revision,
        dirty: save?.dataset.projectDirty ?? null,
        dialogs: document.querySelectorAll('[data-dirty-project-dialog]').length,
        litToggle: document.querySelector('[data-normal-lit-toggle]') !== null,
      }
    })()`)

  const clickSelector = (selector) =>
    evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!(el instanceof HTMLElement)) return false
      el.click()
      return true
    })()`)

  const clickModeButton = (label) =>
    evaluate(`(() => {
      const buttons = [...document.querySelectorAll('button')]
      const match = buttons.find(
        (button) =>
          button.textContent?.trim() === ${JSON.stringify(label)} &&
          button.hasAttribute('aria-pressed') &&
          button.offsetParent !== null,
      )
      if (match === undefined) return false
      match.click()
      return true
    })()`)

  const pressKey = async (key, code) => {
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key,
      code,
      windowsVirtualKeyCode: key === 'Escape' ? 27 : 49,
    })
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code,
      windowsVirtualKeyCode: key === 'Escape' ? 27 : 49,
    })
    await sleep(250)
  }

  const screenshot = async (filename) => {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
    const png = Buffer.from(shot.data, 'base64')
    writeFileSync(path.join(OUT, filename), png)
    return { file: `${OUT_REL}/${filename}`, sha256: sha256(png), byteLength: png.length }
  }

  try {
    server = await createServer({
      configFile: path.join(ROOT, 'vite.config.ts'),
      root: ROOT,
      logLevel: 'error',
      server: { host: '127.0.0.1', port: PORT, strictPort: false },
    })
    await server.listen()

    chrome = spawn(
      CHROME,
      [
        '--headless=new',
        '--no-sandbox',
        '--enable-unsafe-swiftshader',
        '--use-angle=swiftshader',
        '--remote-debugging-port=0',
        `--user-data-dir=${PROFILE}`,
        '--no-first-run',
        '--hide-scrollbars',
        '--window-size=1280,900',
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    )
    const chromeStderr = []
    chrome.stderr?.on('data', (chunk) => {
      chromeStderr.push(String(chunk))
    })
    evidence.chromeStderrTail = () => chromeStderr.join('').slice(-2000)

    const port = await waitForDevToolsPort()
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    const page = targets.find((target) => target.type === 'page')
    if (page === undefined) throw new Error('Chrome exposed no page target')

    cdp = await openSocket(page.webSocketDebuggerUrl)
    cdp.on('Runtime.exceptionThrown', (event) => {
      exceptions.push(
        event.exceptionDetails?.exception?.description ??
          event.exceptionDetails?.text ??
          'unknown page exception',
      )
    })
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    })
    const loaded = cdp.waitFor('Page.loadEventFired')
    await cdp.send('Page.navigate', { url: URL })
    await loaded

    await waitFor(`document.querySelector('.app') !== null`, 'app load')
    await waitFor(
      `typeof window.lowpolyEditorApi?.execute === 'function'`,
      'live editor API',
    )
    await waitFor(
      `document.querySelector('.viewport-host canvas') !== null`,
      'viewport canvas',
    )

    // Seed one mapped box (same pattern as viewport-camera-flow).
    const executeBatch = async (commands) => {
      const result = await evaluate(`window.lowpolyEditorApi.execute({
        dslVersion: 1,
        baseRevision: window.lowpolyEditorApi.inspect().revision,
        commands: ${JSON.stringify(commands)},
      })`)
      if (result?.ok !== true) {
        throw new Error(`edit batch failed: ${JSON.stringify(result)}`)
      }
      return result
    }
    await executeBatch([
      {
        type: 'add-part',
        partId: PART_ID,
        primitive: 'box',
        name: 'Preview Box',
        position: { x: 0, y: 0, z: 0 },
        scale: { x: 1.6, y: 1.6, z: 1.6 },
        baseColor: [110, 150, 210, 255],
      },
    ])
    await waitFor(
      `document.querySelector('[data-part-id="${PART_ID}"]') !== null`,
      'seeded part row',
    )
    const faces = await evaluate(`window.lowpolyEditorApi
      .inspect()
      .faces.filter((face) => face.partId === ${JSON.stringify(PART_ID)})
      .map((face) => face.id)`)
    check('seed-six-faces', faces.length === 6, faces)
    await executeBatch(
      faces.map((faceId) => ({ type: 'make-face-paintable', faceId })),
    )

    // Select the part and enter Paint.
    check('select-part-row', await clickSelector(`[data-part-id="${PART_ID}"]`))
    await sleep(200)
    check('enter-paint-mode', await clickModeButton('Paint'))
    await waitFor(
      `document.querySelector('[data-normal-lit-toggle]') !== null`,
      'lit toggle in Paint',
    )
    await sleep(300)

    const enableLit = async (label) => {
      check(`${label}: lit toggle present`, await clickSelector('[data-normal-lit-toggle]'))
      await waitFor(
        `document.querySelector('.app')?.dataset.lightingPreview === 'true'`,
        `${label}: preview on`,
      )
      await sleep(200)
      const s = await state()
      recordStep(label, s)
      return s
    }

    const expectOff = async (label, baseline) => {
      await waitFor(
        `document.querySelector('.app')?.dataset.lightingPreview === 'false'`,
        `${label}: preview off`,
      )
      await sleep(200)
      const s = await state()
      recordStep(label, s)
      check(`${label}: preview off`, s.preview === 'false', s)
      check(`${label}: continuous lighting off`, s.continuous === 'false', s)
      check(`${label}: viewport preview flag off`, s.viewportPreview === 'false', s)
      check(`${label}: banner gone`, s.banner === false, s)
      check(
        `${label}: revision untouched`,
        baseline === undefined || s.revision === baseline.revision,
        { baseline: baseline?.revision, actual: s.revision },
      )
      check(
        `${label}: dirty untouched`,
        baseline === undefined || s.dirty === baseline.dirty,
        { baseline: baseline?.dirty, actual: s.dirty },
      )
      return s
    }

    // 1. Enable lit: banner visible in viewport, revision/dirty baseline.
    const on1 = await enableLit('lit-on-banner')
    const baseline = { revision: on1.revision, dirty: on1.dirty }
    check('banner visible while preview active', on1.banner === true, on1)
    check(
      'banner labelled Lighting preview',
      (on1.bannerText ?? '').includes('Lighting preview'),
      on1,
    )
    check('banner exit button visible', on1.exitVisible === true, on1)
    check('continuous lighting on', on1.continuous === 'true', on1)
    check('viewport preview flag on', on1.viewportPreview === 'true', on1)
    check('still in paint mode', on1.mode === 'paint', on1)
    evidence.screenshot = await screenshot('lighting-preview-banner.png')

    // 2. Pointer exit via the viewport banner button.
    check('click banner exit', await clickSelector('[data-lighting-preview-exit]'))
    await expectOff('exit-via-banner-button', baseline)

    // 3. Escape exit (focus the viewport canvas first so no text-like
    // field owns Escape).
    await enableLit('lit-on-escape')
    await evaluate(`document.querySelector('.viewport-host canvas')?.focus?.()`)
    await pressKey('Escape', 'Escape')
    await expectOff('exit-via-escape', baseline)

    // 4. Leaving Paint via the Paint mode button.
    await enableLit('lit-on-paint-button')
    check('click Paint to leave', await clickModeButton('Paint'))
    const afterPaintButton = await expectOff('exit-via-paint-button', baseline)
    check('object mode after Paint button', afterPaintButton.mode === 'object', afterPaintButton)

    // 5. Leaving Paint via Digit4 (Shape shortcut).
    check('re-enter paint', await clickModeButton('Paint'))
    await waitFor(`document.querySelector('[data-normal-lit-toggle]') !== null`, 'lit toggle again')
    await enableLit('lit-on-digit4')
    await evaluate(`document.querySelector('.viewport-host canvas')?.focus?.()`)
    await pressKey('4', 'Digit4')
    const afterDigit4 = await expectOff('exit-via-digit4', baseline)
    check('shape mode after Digit4', afterDigit4.mode === 'shape', afterDigit4)

    // 6. Leaving Paint via Digit1 (Move/Object shortcut).
    check('re-enter paint 2', await clickModeButton('Paint'))
    await waitFor(`document.querySelector('[data-normal-lit-toggle]') !== null`, 'lit toggle again 2')
    await enableLit('lit-on-digit1')
    await evaluate(`document.querySelector('.viewport-host canvas')?.focus?.()`)
    await pressKey('1', 'Digit1')
    const afterDigit1 = await expectOff('exit-via-digit1', baseline)
    check('object mode after Digit1', afterDigit1.mode === 'object', afterDigit1)

    // 7. Project replacement: New opens the dirty dialog; Escape is owned
    // by the dialog (preview stays), Discard commits replacement and the
    // preview is restored/cleared with the new project.
    check('re-enter paint 3', await clickModeButton('Paint'))
    await waitFor(`document.querySelector('[data-normal-lit-toggle]') !== null`, 'lit toggle again 3')
    await enableLit('lit-on-replacement')
    check('click New', await clickSelector('[data-project-new-session]'))
    await waitFor(
      `document.querySelector('[data-dirty-project-dialog]') !== null`,
      'dirty dialog',
    )
    await sleep(300)
    await pressKey('Escape', 'Escape')
    await sleep(300)
    const duringDialog = await state()
    recordStep('escape-during-dirty-dialog', duringDialog)
    const dialogStillOpen = duringDialog.dialogs > 0
    check(
      'escape during dirty dialog keeps preview (dialog owns Escape)',
      duringDialog.preview === 'true',
      duringDialog,
    )
    // The native dialog Escape routes to its Cancel action: the dialog
    // closes, the replacement is cancelled, editing (and preview) persist.
    check('dirty dialog closed by its Escape/Cancel', !dialogStillOpen, duringDialog)
    check('click New again', await clickSelector('[data-project-new-session]'))
    await waitFor(
      `document.querySelector('[data-dirty-project-dialog]') !== null`,
      'dirty dialog again',
    )
    await sleep(300)
    check(
      'click Discard',
      await clickSelector('[data-dirty-project-discard]'),
    )
    const afterReplace = await expectOff('exit-via-project-replacement', undefined)
    check('object mode after replacement', afterReplace.mode === 'object', afterReplace)
    check('dirty dialog closed after replacement', afterReplace.dialogs === 0, afterReplace)

    evidence.pageExceptions = exceptions
    evidence.status = 'pass'
    writeFileSync(
      path.join(OUT, 'result.json'),
      `${JSON.stringify({ ...evidence, chromeStderrTail: undefined }, null, 2)}\n`,
    )
    console.log('Lighting preview exit flow passed.')
    console.log(`Screenshot: ${evidence.screenshot.file} sha256=${evidence.screenshot.sha256.slice(0, 16)} bytes=${evidence.screenshot.byteLength}`)
    console.log(`Result: ${OUT_REL}/result.json`)
  } catch (error) {
    evidence.status = 'fail'
    evidence.error = error instanceof Error ? error.message : String(error)
    evidence.pageExceptions = exceptions
    try {
      writeFileSync(
        path.join(OUT, 'result.json'),
        `${JSON.stringify(evidence, null, 2)}\n`,
      )
    } catch {
      // Evidence dir may be unavailable; the thrown error still reports.
    }
    throw error
  } finally {
    try {
      cdp?.close()
    } catch {
      // Browser may already be gone.
    }
    if (chrome !== undefined && chrome.exitCode === null) {
      chrome.kill('SIGTERM')
      await Promise.race([
        new Promise((resolve) => chrome.once('exit', resolve)),
        sleep(3000),
      ])
      if (chrome.exitCode === null) chrome.kill('SIGKILL')
    }
    if (server !== undefined) await server.close()
    rmSync(PROFILE, { recursive: true, force: true })
  }
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
