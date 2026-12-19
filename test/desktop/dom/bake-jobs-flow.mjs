/**
 * Normal-bake job evidence runner (8ya.2).
 *
 * Starts the repo Vite server, launches headless Chrome over CDP, waits
 * for the harness page (`bake-jobs.html`) to report pass/fail/skip, and
 * writes evidence under `evidence/lowpoly-modler-8ya.2/` (before/after
 * captures under two lights + measurements.json). The harness drives
 * the real live API + bundled worker: start → status → candidate renders
 * → commit → relief-pages → replay → undo, plus cancellation and stale
 * invalidation. The temporary Chrome profile lives in the OS temp dir
 * during the run and is removed before exit, so no chrome-profile
 * directory is stored. Missing WebGL is `skip` (exit 0), never a pass.
 * Host paths are scrubbed from the measurements.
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
  process.env.NORMAL_BAKE_EVIDENCE ?? 'evidence/lowpoly-modler-8ya.2',
)
const EVIDENCE_REL = path.relative(ROOT, EVIDENCE)
const HARNESS = '/test/desktop/dom/bake-jobs.html'
const BLOCK_WASM_ASSETS = process.env.NORMAL_BAKE_BLOCK_WASM === '1'
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
// Profile lives outside the evidence bundle (removed again in finally),
// so no chrome-profile directory is ever stored with the evidence.
const PROFILE_DIR = path.join(
  tmpdir(),
  `lowpoly-bake-jobs-chrome-${process.pid}`,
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
    'src/editor/normalBakeAction.ts',
    'src/paint/normalBakeKernel.ts',
    'src/paint/normalBakeKernel.worker.ts',
    'src/paint/normalMap.ts',
    'src/storage/projectArchive.ts',
    'src/viewport/sceneObjects.ts',
    'src/viewport/ditheredLighting.ts',
    'src/export/exportGlb.ts',
    'src/export/exportNormals.ts',
    'test/desktop/dom/bake-jobs.tsx',
    'src/editor/normalBakeJobs.ts',
    'src/scripting/liveEditorApi.ts',
    'src/scripting/sceneRender.ts',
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

/** Scrub host-specific paths/URLs from evidence text. */
function scrub(text) {
  return String(text)
    .split(ROOT).join('<root>')
    .replace(/https?:\/\/127\.0\.0\.1:\d+/g, '<dev-server>')
    .replace(/\/Users\/[^"'\s,]+/g, '<host-path>')
}

/** Node-side re-verification: all four comparison captures distinct. */
function verifyReversal(captures) {
  const failures = []
  const byId = new Map(captures.map((c) => [c.id, c]))
  const hashOf = (captureId) => {
    const capture = byId.get(captureId)
    const match = /^data:image\/png;base64,(.+)$/s.exec(capture?.dataUrl ?? '')
    if (match === null) {
      failures.push(`${captureId}: missing PNG data URL`)
      return null
    }
    return sha256(Buffer.from(match[1], 'base64'))
  }
  const beforeLeft = hashOf('before-left')
  const beforeRight = hashOf('before-right')
  const afterLeft = hashOf('after-left')
  const afterRight = hashOf('after-right')
  if (afterLeft !== null && afterLeft === afterRight) {
    failures.push('after renders identical under opposing lights (no light swap)')
  }
  if (beforeLeft !== null && beforeLeft === afterLeft) {
    failures.push('after render identical to before under left light (no bake effect)')
  }
  if (beforeRight !== null && beforeRight === afterRight) {
    failures.push('after render identical to before under right light (no bake effect)')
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
  const serverRequests = []
  const mainFrameNavigations = []

  try {
    server = await createServer({
      configFile: path.join(ROOT, 'vite.config.ts'),
      root: ROOT,
      logLevel: 'error',
      plugins: [
        {
          name: 'a13-normal-bake-request-observer',
          configureServer(devServer) {
            devServer.middlewares.use((req, res, next) => {
              const requestUrl = req.url ?? ''
              serverRequests.push(requestUrl)
              if (
                BLOCK_WASM_ASSETS &&
                requestUrl.includes('/normal-bake-wasm/')
              ) {
                // Demonstrate the promoted web fallback with the optional
                // Wasm backend unavailable.
                res.statusCode = 404
                res.setHeader('Content-Type', 'text/plain')
                res.end('optional normal bake backend unavailable')
                return
              }
              next()
            })
          },
        },
      ],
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
    cdp.on('Page.frameNavigated', (event) => {
      if (event.frame?.parentId === undefined) {
        mainFrameNavigations.push(event.frame?.url ?? '')
      }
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
      console.log('SKIP normal-map-flow: WebGL unavailable in this environment (not a pass).')
      console.log(`Evidence: ${EVIDENCE_REL}/measurements.json`)
      return
    }

    if (result?.status !== 'pass') {
      const exit = await Promise.race([exited, sleep(2000).then(() => null)])
      throw new Error(
        [
          `Bake jobs harness did not pass (status: ${result?.status ?? 'timeout'}).`,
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
    const failures = verifyReversal(captures)
    if (failures.length > 0) {
      throw new Error(`Bake jobs capture verification failed:\n${failures.join('\n')}`)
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
        light: capture.light,
        file: `${EVIDENCE_REL}/${filename}`,
        sha256: sha256(png),
        byteLength: png.length,
        panels: capture.panels,
      })
    }

    let glbSummary = null
    if (parsed.glb?.base64) {
      const glbBytes = Buffer.from(parsed.glb.base64, 'base64')
      writeFileSync(path.join(EVIDENCE, 'model.glb'), glbBytes)
      glbSummary = {
        file: `${EVIDENCE_REL}/model.glb`,
        sha256: sha256(glbBytes),
        byteLength: glbBytes.length,
        hasNormalTexture: parsed.glb.hasNormalTexture ?? null,
        hasTangents: parsed.glb.hasTangents ?? null,
        trianglesBefore: parsed.glb.trianglesBefore ?? null,
        trianglesAfter: parsed.glb.trianglesAfter ?? null,
      }
    }

    const normalBakeRequests = [
      ...new Set(
        serverRequests
          .filter((url) => url.includes('/normal-bake-wasm/'))
          .map((url) => {
            const suffix = url.slice(url.indexOf('/normal-bake-wasm/'))
            return `<dev-server>${suffix}`
          }),
      ),
    ]
    if (
      !BLOCK_WASM_ASSETS &&
      (!normalBakeRequests.some((url) =>
        url.endsWith('/normal-bake-wasm/modler_normal_bake_wasm.js'),
      ) ||
        !normalBakeRequests.some((url) =>
          url.endsWith('/normal-bake-wasm/modler_normal_bake_wasm_bg.wasm'),
        ))
    ) {
      throw new Error(
        `Ordinary web Bake action did not load the promoted Wasm assets; normalBakeRequests=${JSON.stringify(normalBakeRequests)} requests=${JSON.stringify(serverRequests.slice(0, 40))}`,
      )
    }
    if (
      BLOCK_WASM_ASSETS &&
      !normalBakeRequests.some((url) =>
        url.endsWith('/normal-bake-wasm/modler_normal_bake_wasm.js'),
      )
    ) {
      throw new Error(
        `Blocked-Wasm fallback run did not observe the blocked local asset requests; normalBakeRequests=${JSON.stringify(normalBakeRequests)}`,
      )
    }

    const harnessNavigations = mainFrameNavigations.filter((url) =>
      url.includes('/test/desktop/dom/bake-jobs.html'),
    )
    if (harnessNavigations.length !== 1) {
      throw new Error(
        `Dev server reloaded the harness main frame during the ordinary Bake action: navigations=${JSON.stringify(mainFrameNavigations)}`,
      )
    }
    const measurements = {
      status: 'pass',
      schema: 'bake-jobs-flow/v1',
      executorDemo: {
        mode: BLOCK_WASM_ASSETS ? 'web-default-blocked-wasm-fallback' : 'web-default-wasm',
        normalBakeRequests,
        blockedWasmAssets: BLOCK_WASM_ASSETS ? normalBakeRequests : [],
        mainFrameNavigations: harnessNavigations.length,
      },
      environment: parsed.environment ?? {},
      pageExceptions: exceptions.map((line) => scrub(line)),
      gitHead: gitHead(),
      sourceFingerprint: sourceFingerprint(),
      checks: parsed.checks ?? [],
      pin: parsed.pin ?? null,
      readySummary: parsed.readySummary ?? null,
      committedRevision: parsed.committedRevision ?? null,
      reliefAfterBytes: parsed.reliefAfterBytes ?? null,
      committedLayerBytes: parsed.committedLayerBytes ?? null,
      cancellation: parsed.cancellation ?? null,
      stale: parsed.stale ?? null,
      glb: glbSummary,
      captures: captureSummaries,
    }
    writeFileSync(
      path.join(EVIDENCE, 'measurements.json'),
      `${scrub(JSON.stringify(measurements, null, 2))}\n`,
    )

    console.log('Bake jobs harness passed.')
    console.log(
      `  executor demo=${measurements.executorDemo.mode} wasmRequests=${normalBakeRequests.length} blocked=${measurements.executorDemo.blockedWasmAssets.length}`,
    )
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
