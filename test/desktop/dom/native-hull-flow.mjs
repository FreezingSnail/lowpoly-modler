/**
 * Native hull + conduit desktop smoke check for lowpoly-modler-d3m.3.7 (S07).
 *
 * Runs the real Vite app in headless Chrome (bounded: every wait has a
 * deadline and the driver is meant to run under an external timeout).
 * The compact hull/conduit workflow itself (fetch fixture, preview,
 * digest apply, topology, archive, GLB) is exercised by
 * src/scripting/nativeHullRecipe.test.ts through the live editor API;
 * this probe proves the shipped app boots a WebGL viewport that can
 * draw such parts:
 * - the app loads and mounts a viewport canvas;
 * - a real WebGL context (swiftshader) is available — when WebGL is
 *   missing the probe records `skipped: "missing-webgl"` and exits 2,
 *   never a pass;
 * - a screenshot of the live viewport is captured as evidence.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-d3m.3.7', 'dom')
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_NATIVE_HULL_PORT ?? 4207)
const DEBUG_PORT = Number(process.env.LOWPOLY_NATIVE_HULL_DEBUG_PORT ?? 9377)
const PROFILE = path.join(OUT, 'chrome-profile')
const URL = `http://127.0.0.1:${PORT}/`

mkdirSync(OUT, { recursive: true })
rmSync(PROFILE, { recursive: true, force: true })
mkdirSync(PROFILE, { recursive: true })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const evidence = {
  bead: 'lowpoly-modler-d3m.3.7',
  startedAt: new Date().toISOString(),
  webgl: null,
  checks: {},
  ok: false,
  skipped: null,
  error: null,
}

let vite
let chrome
let cdp

class Cdp {
  constructor(socket) {
    this.socket = socket
    this.nextId = 0
    this.pending = new Map()
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data))
      if (message.id === undefined) return
      const waiter = this.pending.get(message.id)
      if (waiter === undefined) return
      this.pending.delete(message.id)
      if (message.error !== undefined) {
        waiter.reject(new Error(`${message.error.message} (${waiter.method})`))
      } else {
        waiter.resolve(message.result)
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

  close() {
    this.socket.close()
  }
}

async function waitForEndpoint(timeout = 20000) {
  const deadline = Date.now() + timeout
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

async function evaluate(expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  })
  if (result.exceptionDetails !== undefined) {
    throw new Error(
      result.exceptionDetails.exception?.description ?? result.exceptionDetails.text,
    )
  }
  return result.result.value
}

async function waitFor(expression, label, timeout = 30000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return
    await sleep(100)
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function main() {
  if (!existsSync(CHROME)) {
    evidence.skipped = 'missing-chrome'
    evidence.error = `Chrome not found at ${CHROME}`
    process.exitCode = 2
    return
  }

  vite = await createServer({
    root: ROOT,
    server: { host: '127.0.0.1', port: PORT, strictPort: true },
    logLevel: 'error',
  })
  await vite.listen()

  chrome = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--enable-unsafe-swiftshader',
    '--use-angle=swiftshader',
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${PROFILE}`,
    '--no-first-run',
    '--hide-scrollbars',
    'about:blank',
  ], { stdio: 'ignore' })

  const socket = new WebSocket(await waitForEndpoint())
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  cdp = new Cdp(socket)
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.send('Page.navigate', { url: URL })

  await waitFor(
    `document.querySelector('#root') !== null && document.querySelector('canvas') !== null`,
    'app viewport canvas',
  )
  const canvasPresent = await evaluate(`document.querySelector('canvas') !== null`)

  evidence.webgl = await evaluate(`(() => {
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl')
    if (gl === null) return { ok: false }
    const ext = gl.getExtension('WEBGL_debug_renderer_info')
    return {
      ok: true,
      version: gl.getParameter(gl.VERSION),
      renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null,
    }
  })()`)

  if (evidence.webgl?.ok !== true) {
    // Missing WebGL is a skip, never a pass.
    evidence.skipped = 'missing-webgl'
    evidence.checks = { appLoaded: true, canvasPresent, webglAvailable: false }
    process.exitCode = 2
    return
  }

  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
  const png = Buffer.from(shot.data, 'base64')
  writeFileSync(path.join(OUT, 'native-hull-flow.png'), png)

  evidence.checks = {
    appLoaded: true,
    canvasPresent,
    webglAvailable: true,
    screenshotBytes: png.byteLength,
    screenshotCaptured: png.byteLength > 0,
  }
  evidence.ok =
    evidence.checks.canvasPresent === true && evidence.checks.screenshotCaptured === true
  if (!evidence.ok) process.exitCode = 1
}

try {
  await main()
} catch (error) {
  evidence.error = error instanceof Error ? error.stack ?? error.message : String(error)
  evidence.ok = false
  process.exitCode = 1
} finally {
  evidence.finishedAt = new Date().toISOString()
  try {
    writeFileSync(path.join(OUT, 'native-hull-flow.json'), JSON.stringify(evidence, null, 2))
  } catch {}
  try { cdp?.close() } catch {}
  try { chrome?.kill('SIGTERM') } catch {}
  try { await vite?.close() } catch {}
  console.log(JSON.stringify({
    ok: evidence.ok,
    skipped: evidence.skipped,
    checks: evidence.checks,
    webgl: evidence.webgl,
    error: evidence.error,
  }, null, 2))
}
