/**
 * Normal-map controls runner (7t3.2).
 *
 * Starts the repo Vite server, launches headless Chrome over CDP, waits
 * for the harness page (`normal-map-controls.html`) to report
 * pass/fail/skip, and writes evidence under
 * `evidence/lowpoly-modler-7t3.2/` (PNG captures + measurements.json).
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
  process.env.NORMAL_MAP_EVIDENCE ?? 'evidence/lowpoly-modler-7t3.2',
)
const EVIDENCE_REL = path.relative(ROOT, EVIDENCE)
const HARNESS = '/test/desktop/dom/normal-map-controls.html'
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
// Profile lives outside the evidence bundle (removed again in finally),
// so no chrome-profile directory is ever stored with the evidence.
const PROFILE_DIR = path.join(
  tmpdir(),
  `lowpoly-normal-map-controls-chrome-${process.pid}`,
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
    'src/paint/normalMap.ts',
    'src/ui/TextureCanvas.tsx',
    'src/ui/sunDirection.ts',
    'src/viewport/sceneObjects.ts',
    'src/viewport/ditheredLighting.ts',
    'src/viewport/Viewport.tsx',
    'test/desktop/dom/normal-map-controls.tsx',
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

/** Node-side re-verification of the controls-flow captures. */
function verifyControls(captures) {
  const failures = []
  const byId = new Map(captures.map((c) => [c.id, c]))
  const panel = (captureId, panelId) => byId.get(captureId)?.panels?.[panelId]
  const need = (captureId, panelId) => {
    const found = panel(captureId, panelId)
    if (!found) failures.push(`${captureId}/${panelId}: missing panel measurement`)
    return found
  }
  const contrast = (captureId, panelId) => {
    const found = need(captureId, panelId)
    return found ? Math.abs(found.alongX[0] - found.alongX[1]) : 0
  }
  const brightFirst = (captureId, panelId) => {
    const found = need(captureId, panelId)
    if (found && !(found.alongX[0] > found.alongX[1] + 8)) {
      failures.push(`${panelId} in ${captureId} not left-bright: ${found.alongX.join(' vs ')}`)
    }
  }
  const brightSecond = (captureId, panelId) => {
    const found = need(captureId, panelId)
    if (found && !(found.alongX[1] > found.alongX[0] + 8)) {
      failures.push(`${panelId} in ${captureId} not right-bright: ${found.alongX.join(' vs ')}`)
    }
  }
  const flat = (captureId, panelId, tolerance = 6) => {
    if (contrast(captureId, panelId) > tolerance) {
      failures.push(`${panelId} in ${captureId} not flat (contrast ${contrast(captureId, panelId).toFixed(1)})`)
    }
  }

  // Ordinary dither-off view: no relief visible.
  flat('flat-off', 'alpha')
  flat('flat-off', 'beta')
  flat('flat-off', 'gamma')

  // Lit comparison: shared page relief on both parts; reversed page flips.
  brightFirst('lit-left', 'alpha')
  brightFirst('lit-left', 'beta')
  brightSecond('lit-left', 'gamma')
  // Movable light reverses the bright side.
  brightSecond('lit-right', 'alpha')
  brightSecond('lit-right', 'beta')
  brightFirst('lit-right', 'gamma')

  // Unrelated plain + unlit panels keep their own (flat) lighting.
  for (const captureId of ['lit-left', 'lit-right', 'lit-strength-2', 'after-undo']) {
    flat(captureId, 'plain')
    flat(captureId, 'unlit')
  }
  const plainMeans = ['lit-left', 'lit-right', 'lit-strength-2', 'after-undo']
    .map((id) => need(id, 'plain')?.mean ?? 0)
  if (Math.max(...plainMeans) - Math.min(...plainMeans) > 6) {
    failures.push(`plain panel mean drifted: ${plainMeans.join(', ')}`)
  }
  const unlitMeans = ['lit-left', 'lit-right', 'lit-strength-2', 'after-undo']
    .map((id) => need(id, 'unlit')?.mean ?? 0)
  if (Math.max(...unlitMeans) - Math.min(...unlitMeans) > 6) {
    failures.push(`unlit panel mean drifted: ${unlitMeans.join(', ')}`)
  }

  // Strength ramp: 0 flat < 0.5 < 2.
  flat('lit-strength-0', 'alpha')
  const c05 = contrast('lit-strength-05', 'alpha')
  const c2 = contrast('lit-strength-2', 'alpha')
  if (!(c2 > c05)) failures.push(`strength 2 contrast ${c2.toFixed(1)} !> 0.5 contrast ${c05.toFixed(1)}`)
  if (!(c05 > contrast('lit-strength-0', 'alpha'))) {
    failures.push('strength 0.5 contrast not above strength 0')
  }

  // Replacement neutral renders flat; undo restores the ridge.
  flat('replaced-neutral', 'alpha', 8)
  brightFirst('after-undo', 'alpha')

  // Back to ordinary flat view.
  flat('flat-again', 'alpha')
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
      console.log('SKIP normal-map-controls-flow: WebGL unavailable in this environment (not a pass).')
      console.log(`Evidence: ${EVIDENCE_REL}/measurements.json`)
      return
    }

    if (result?.status !== 'pass') {
      const exit = await Promise.race([exited, sleep(2000).then(() => null)])
      throw new Error(
        [
          `Normal controls harness did not pass (status: ${result?.status ?? 'timeout'}).`,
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
      throw new Error(`Normal controls verification failed:\n${failures.join('\n')}`)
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
        panels: capture.panels,
      })
    }

    const measurements = {
      status: 'pass',
      schema: 'normal-map-controls-flow/v1',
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

    console.log('Normal controls harness passed.')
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
