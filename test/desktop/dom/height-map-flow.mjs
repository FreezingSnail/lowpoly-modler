/**
 * Height-map runner (7t3.3).
 *
 * Starts the repo Vite server, launches headless Chrome over CDP, waits
 * for the harness page (`height-map.html`) to report
 * pass/fail/skip, and writes evidence under
 * `evidence/lowpoly-modler-7t3.3/` (PNG captures + measurements.json).
 * The temporary Chrome profile lives under the OS temp dir during the
 * run and is removed before exit, so no chrome-profile directory is
 * stored. Missing WebGL is `skip` (exit 0), never a pass.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const EVIDENCE = path.resolve(
  ROOT,
  process.env.NORMAL_MAP_EVIDENCE ?? 'evidence/lowpoly-modler-7t3.3',
)
const EVIDENCE_REL = path.relative(ROOT, EVIDENCE)
const HARNESS = '/test/desktop/dom/height-map.html'
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
// Profile lives outside the evidence bundle (removed again in finally),
// so no chrome-profile directory is ever stored with the evidence.
const PROFILE_DIR = path.join(
  tmpdir(),
  `lowpoly-height-map-chrome-${process.pid}`,
)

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

function sourceFingerprint() {
  const files = [
    'src/editor/document.ts',
    'src/paint/heightMap.ts',
    'src/paint/normalMap.ts',
    'src/ui/TextureCanvas.tsx',
    'src/ui/sunDirection.ts',
    'src/viewport/sceneObjects.ts',
    'src/viewport/ditheredLighting.ts',
    'src/viewport/Viewport.tsx',
    'src/storage/projectArchive.ts',
    'src/storage/projectManifest.ts',
    'test/desktop/dom/height-map.tsx',
  ]
  const hash = createHash('sha256')
  const perFile = {}
  for (const rel of files) {
    const bytes = readFileSync(path.join(ROOT, rel))
    perFile[rel] = sha256(bytes)
    hash.update(rel)
    hash.update(bytes)
  }
  return { combined: hash.digest('hex'), files: perFile }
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
  const file = path.join(PROFILE_DIR, 'DevToolsActivePort')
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

/** Node-side re-verification of the height-flow captures. */
function verifyControls(captures) {
  const failures = []
  const byId = new Map(captures.map((c) => [c.id, c]))
  const strip = (captureId, name) => {
    const found = byId.get(captureId)?.panels?.panel?.strips?.[name]
    if (found === undefined) {
      failures.push(captureId + "/panel strip " + name + ": missing")
      return 0
    }
    return found
  }
  const plainStrip = (captureId, name) => {
    const found = byId.get(captureId)?.panels?.plain?.strips?.[name]
    if (found === undefined) {
      failures.push(captureId + "/plain strip " + name + ": missing")
      return 0
    }
    return found
  }
  const gt = (captureId, a, b, margin = 4) => {
    const va = strip(captureId, a)
    const vb = strip(captureId, b)
    if (!(va > vb + margin)) {
      failures.push(captureId + ": " + a + " (" + va.toFixed(1) + ") not > " + b + " (" + vb.toFixed(1) + ") by " + margin)
    }
  }
  // Raised border (220): walls tilt outward. Light left (az -35):
  // left wall bright, right wall dark; light right reverses.
  gt("lit-left", "borderLeft", "borderRight")
  gt("lit-right", "borderRight", "borderLeft")
  // Recessed panel (64): walls tilt inward, opposite to the border.
  gt("lit-left", "recessRight", "recessLeft")
  gt("lit-right", "recessLeft", "recessRight")
  // Plain control panel never shows relief.
  for (const captureId of ["lit-left", "lit-right", "after-undo", "reopened"]) {
    const drift = Math.abs(plainStrip(captureId, "borderLeft") - plainStrip(captureId, "borderRight"))
    if (drift > 6) failures.push(captureId + ": plain panel shows relief drift " + drift.toFixed(1))
  }
  // Undo of the border stroke: border strips flatten, recess stays.
  const borderDrift = Math.abs(strip("after-undo", "borderLeft") - strip("after-undo", "borderRight"))
  if (borderDrift > 8) failures.push("after-undo: border not flat, drift " + borderDrift.toFixed(1))
  // after-undo is captured at azimuth +35: recess walls reverse too.
  gt("after-undo", "recessLeft", "recessRight")
  // Redo restores the raised border orientation.
  gt("lit-right-again", "borderRight", "borderLeft")
  gt("lit-right-again", "recessLeft", "recessRight")
  // Colour-only repaint: panel mean changes, relief orientation persists.
  const meanBefore = byId.get("lit-right")?.panels?.panel?.mean ?? 0
  const meanAfter = byId.get("color-repainted")?.panels?.panel?.mean ?? 0
  if (Math.abs(meanAfter - meanBefore) < 8) {
    failures.push("color-repainted: panel mean did not change (" + meanBefore.toFixed(1) + " -> " + meanAfter.toFixed(1) + ")")
  }
  gt("color-repainted", "borderRight", "borderLeft")
  gt("color-repainted", "recessLeft", "recessRight")
  // Reopened archive renders the preserved height identically.
  gt("reopened", "borderRight", "borderLeft")
  gt("reopened", "recessLeft", "recessRight")
  const reopenedMean = byId.get("reopened")?.panels?.panel?.mean ?? 0
  if (Math.abs(reopenedMean - meanBefore) > 10) {
    failures.push("reopened: panel mean drifted from lit-right (" + meanBefore.toFixed(1) + " -> " + reopenedMean.toFixed(1) + ")")
  }
  return failures
}

async function main() {
  if (!existsSync(CHROME)) {
    throw new Error(`Chrome not found at ${CHROME}. Set CHROME_PATH to an installed Chrome.`)
  }

  mkdirSync(EVIDENCE, { recursive: true })
  rmSync(PROFILE_DIR, { recursive: true, force: true })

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

    chrome = spawn(
      CHROME,
      [
        '--headless=new',
        '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader',
        '--no-first-run',
        '--no-default-browser-check',
        '--remote-debugging-port=0',
        `--user-data-dir=${PROFILE_DIR}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    )
    const chromeStderr = []
    chrome.stderr?.on('data', (chunk) => {
      chromeStderr.push(String(chunk))
    })
    const exited = new Promise((resolve) => {
      chrome.once('exit', (code, signal) => resolve({ code, signal }))
    })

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
    cdp.on('Log.entryAdded', (event) => {
      if (event.entry?.level === 'error') exceptions.push(event.entry.text)
    })
    await cdp.send('Runtime.enable')
    await cdp.send('Log.enable')
    await cdp.send('Page.enable')
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1024,
      height: 720,
      deviceScaleFactor: 1,
      mobile: false,
    })

    const loaded = cdp.waitFor('Page.loadEventFired')
    await cdp.send('Page.navigate', { url })
    await loaded

    const deadline = Date.now() + 90000
    let result = null
    while (Date.now() < deadline) {
      const evaluated = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const result = document.getElementById('result');
          return result === null
            ? { status: 'pending', text: document.body.innerText.slice(0, 1200) }
            : { status: result.dataset.status ?? 'pending', text: result.textContent ?? '' };
        })()`,
        returnByValue: true,
      })
      result = evaluated.result?.value ?? null
      if (result?.status === 'pass' || result?.status === 'fail' || result?.status === 'skip') {
        break
      }
      await sleep(100)
    }

    if (result?.status === 'skip') {
      const detail = safeJson(result.text)
      writeFileSync(
        path.join(EVIDENCE, 'measurements.json'),
        `${JSON.stringify({
          status: 'skip',
          reason: detail?.reason ?? 'webgl-unavailable',
          detail: detail?.detail ?? null,
          checks: detail?.checks ?? [],
          gitHead: gitHead(),
          sourceFingerprint: sourceFingerprint(),
          pageExceptions: exceptions,
        }, null, 2)}\n`,
      )
      console.log('SKIP height-map-flow: WebGL unavailable in this environment (not a pass).')
      console.log(`Evidence: ${EVIDENCE_REL}/measurements.json`)
      return
    }

    if (result?.status !== 'pass') {
      const exit = await Promise.race([exited, sleep(2000).then(() => null)])
      throw new Error(
        [
          `Height map harness did not pass (status: ${result?.status ?? 'timeout'}).`,
          result?.text?.slice(0, 20000) ?? 'No harness result was written.',
          exceptions.length > 0 ? `Page exceptions:\n${exceptions.join('\n')}` : '',
          exit !== null ? `Chrome exited early: ${JSON.stringify(exit)}` : '',
          chromeStderr.join('').slice(-2000),
        ]
          .filter((line) => line.length > 0)
          .join('\n'),
      )
    }

    const parsed = JSON.parse(result.text)
    const captures = parsed.captures ?? []
    const failures = verifyControls(captures)
    if (failures.length > 0) {
      throw new Error(`Height map verification failed:\n${failures.join('\n')}`)
    }

    const captureSummaries = []
    for (const capture of captures) {
      const match = /^data:image\/png;base64,(.+)$/s.exec(capture.dataUrl ?? '')
      if (match === null) throw new Error(`Capture ${capture.id}: missing PNG data URL`)
      const png = Buffer.from(match[1], 'base64')
      if (png.length < 8 || png[0] !== 0x89 || png[1] !== 0x50 || png[2] !== 0x4e || png[3] !== 0x47) {
        throw new Error(`Capture ${capture.id}: decoded bytes are not a PNG`)
      }
      const filename = `${capture.id}.png`
      writeFileSync(path.join(EVIDENCE, filename), png)
      captureSummaries.push({
        id: capture.id,
        file: `${EVIDENCE_REL}/${filename}`,
        sha256: sha256(png),
        byteLength: png.length,
        triangles: capture.triangles ?? null,
        panels: capture.panels,
      })
    }

    const measurements = {
      status: 'pass',
      schema: 'height-map-flow/v1',
      environment: parsed.environment ?? {},
      pageExceptions: exceptions,
      gitHead: gitHead(),
      sourceFingerprint: sourceFingerprint(),
      camera: { position: [0, 0, 9], target: [0, 0, 0], fovDegrees: 42, width: 640, height: 360 },
      triangleCounts: parsed.triangleCounts ?? {},
      checks: parsed.checks ?? [],
      captures: captureSummaries,
    }
    writeFileSync(
      path.join(EVIDENCE, 'measurements.json'),
      `${JSON.stringify(measurements, null, 2)}\n`,
    )

    console.log('Height map harness passed.')
    for (const summary of captureSummaries) {
      console.log(`  ${summary.file} sha256=${summary.sha256.slice(0, 16)} bytes=${summary.byteLength}`)
    }
    console.log(`Measurements: ${EVIDENCE_REL}/measurements.json`)
  } finally {
    try {
      cdp?.close()
    } catch {
      // The browser may already be gone.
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
    rmSync(PROFILE_DIR, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    })
  }
}

function safeJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
