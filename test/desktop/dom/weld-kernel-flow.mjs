/**
 * Weld kernel worker loading check for lowpoly-modler-adg.6.
 *
 * Dev mode (default): serves the real Vite app, imports the committed
 * weldOperands fixture plus `weldKernel.ts` in the page, and runs the
 * production client (`runWeldUnion`) against the camper pair through the
 * bundled local worker. Also checks immediate cancellation.
 *
 * Dist mode (`--dist`): serves the production `dist/` build statically,
 * discovers the emitted `weldKernel.worker-*.js` and `manifold-*.wasm`
 * assets, injects the exact CSP from `src-tauri/tauri.conf.json`, and drives
 * the built worker directly with two overlapping boxes. This proves the
 * packaged frontend assets load offline (same-origin only, CSP-enforced).
 *
 * Run `npm run build` before `--dist`. Evidence lands in
 * `evidence/lowpoly-modler-adg.6/`.
 */
import { spawn } from 'node:child_process'
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
)
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-adg.6')
const DIST = path.join(ROOT, 'dist')
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_WELD_PORT ?? 4193)
const DEBUG_PORT = 9353
const DIST_MODE = process.argv.includes('--dist')
const PROFILE = path.join(OUT, 'chrome-profile')

mkdirSync(OUT, { recursive: true })
rmSync(PROFILE, { recursive: true, force: true })
mkdirSync(PROFILE, { recursive: true })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let vite = null
let httpServer = null
let chrome = null
let socket = null

async function startServer() {
  if (!DIST_MODE) {
    vite = await createServer({
      root: ROOT,
      server: { host: '127.0.0.1', port: PORT, strictPort: true },
      logLevel: 'error',
    })
    await vite.listen()
    return `http://127.0.0.1:${PORT}/`
  }
  const mime = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.wasm': 'application/wasm',
  }
  httpServer = createHttpServer((req, res) => {
    const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname)
    const file = path.join(DIST, urlPath === '/' ? 'index.html' : urlPath)
    if (!file.startsWith(DIST) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404).end('not found')
      return
    }
    res.writeHead(200, {
      'content-type': mime[path.extname(file)] ?? 'application/octet-stream',
    })
    createReadStream(file).pipe(res)
  })
  await new Promise((resolve) => httpServer.listen(PORT, '127.0.0.1', resolve))
  return `http://127.0.0.1:${PORT}/`
}

async function startChrome(url) {
  chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--no-sandbox',
      '--enable-unsafe-swiftshader',
      `--remote-debugging-port=${DEBUG_PORT}`,
      `--user-data-dir=${PROFILE}`,
      '--no-first-run',
      '--hide-scrollbars',
      'about:blank',
    ],
    { stdio: 'ignore' },
  )
  const deadline = Date.now() + 20000
  let wsUrl = null
  while (Date.now() < deadline && wsUrl === null) {
    try {
      const list = await fetch(
        `http://127.0.0.1:${DEBUG_PORT}/json/list`,
      ).then((r) => r.json())
      wsUrl = list.find((entry) => entry.type === 'page')?.webSocketDebuggerUrl
    } catch {}
    if (wsUrl === null) await sleep(100)
  }
  if (wsUrl === null) throw new Error('Chrome DevTools endpoint did not start')
  socket = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  sequence = 0
  pending.clear()
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data))
    if (message.id === undefined) return
    const waiter = pending.get(message.id)
    if (waiter === undefined) return
    pending.delete(message.id)
    if (message.error !== undefined) {
      waiter.reject(new Error(`${message.error.message} (${waiter.method})`))
    } else {
      waiter.resolve(message.result)
    }
  })
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Page.navigate', { url })
}

let sequence = 0
const pending = new Map()
function send(method, params = {}) {
  sequence += 1
  const id = sequence
  socket.send(JSON.stringify({ id, method, params }))
  return new Promise((resolve, reject) =>
    pending.set(id, { resolve, reject, method }),
  )
}
async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  })
  if (result.exceptionDetails !== undefined) {
    const detail = result.exceptionDetails.exception?.description ?? ''
    throw new Error(
      `${result.exceptionDetails.text} ${detail}`.trim(),
    )
  }
  return result.result.value
}
async function waitFor(expression, label, timeout = 30000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    try {
      if (await evaluate(expression)) return
    } catch {
      // Target still navigating; retry until the deadline.
    }
    await sleep(150)
  }
  throw new Error(`timeout waiting for ${label}`)
}

const report = { mode: DIST_MODE ? 'dist' : 'dev' }

try {
  const url = await startServer()
  await startChrome(url)
  await waitFor(`document.querySelector('#root') !== null || document.body !== null`, 'page')

  if (!DIST_MODE) {
    report.dev = await evaluate(`(async () => {
      const weld = await import('/src/editor/weldKernel.ts')
      const ops = await import('/src/editor/weldOperands.ts')
      const fx = await import('/src/editor/weldOperands.fixtures.ts')
      const prepared = ops.prepareWeldOperands(
        fx.createCamperWeldDocument(),
        [fx.CAMPER_SADDLE_ID, fx.CAMPER_SEAT_BACK_ID],
        fx.CAMPER_SADDLE_ID,
      )
      if (!prepared.ok) return { ok: false, stage: 'prepare' }
      const handle = weld.runWeldUnion(prepared.operands, {
        tolerance: prepared.tolerance,
        timeoutMs: 60000,
      })
      const result = await handle.promise
      const cancelHandle = weld.runWeldUnion(prepared.operands, {
        tolerance: prepared.tolerance,
      })
      cancelHandle.cancel()
      const cancelled = await cancelHandle.promise
      return {
        ok: result.ok,
        kind: result.ok ? null : result.kind,
        message: result.ok ? null : result.message,
        worldVolume: result.ok ? result.signedVolume * 0.72 * 0.14 * 0.52 : null,
        triangleCount: result.ok ? result.sourceTriangleIndices.length : null,
        sourceCount: prepared.sourceTriangles.length,
        distinctSources: result.ok
          ? new Set([...result.sourceTriangleIndices]).size
          : null,
        relativePrecision: result.ok ? result.relativePrecision : null,
        cancelledKind: cancelled.ok ? 'ok' : cancelled.kind,
      }
    })()`)
    report.checks = {
      unionOk: report.dev.ok === true,
      volumeMatches:
        report.dev.worldVolume !== null &&
        Math.abs(report.dev.worldVolume - 0.086544) < 1e-9,
      attributable:
        report.dev.triangleCount > 0 &&
        report.dev.distinctSources > 1 &&
        report.dev.distinctSources <= report.dev.sourceCount,
      precision: report.dev.relativePrecision <= 1e-12,
      cancellation: report.dev.cancelledKind === 'cancelled',
    }
  } else {
    const assetsDir = path.join(DIST, 'assets')
    const files = readdirSync(assetsDir)
    const workerFile = files.find((f) => /^weldKernel\.worker-.*\.js$/u.test(f))
    const wasmFile = files.find((f) => /^manifold-.*\.wasm$/u.test(f))
    if (workerFile === undefined || wasmFile === undefined) {
      throw new Error(
        `dist is missing Weld assets (worker=${workerFile} wasm=${wasmFile}); run npm run build`,
      )
    }
    const tauriConf = JSON.parse(
      readFileSync(path.join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8'),
    )
    const csp = tauriConf.app.security.csp
    report.dist = await evaluate(`(async () => {
      const meta = document.createElement('meta')
      meta.setAttribute('http-equiv', 'Content-Security-Policy')
      meta.content = ${JSON.stringify(csp)}
      document.head.appendChild(meta)
      const wasmResponse = await fetch('/assets/${wasmFile}')
      const wasmBytes = (await wasmResponse.arrayBuffer()).byteLength
      const box = (min, size) => {
        const [x0, y0, z0] = min
        const x1 = x0 + size[0], y1 = y0 + size[1], z1 = z0 + size[2]
        return {
          positions: new Float64Array([
            x0,y0,z0, x1,y0,z0, x1,y1,z0, x0,y1,z0,
            x0,y0,z1, x1,y0,z1, x1,y1,z1, x0,y1,z1,
          ]),
          triangleIndices: new Uint32Array([
            0,2,1, 0,3,2, 4,5,6, 4,6,7, 0,1,5, 0,5,4,
            3,7,6, 3,6,2, 0,4,7, 0,7,3, 1,2,6, 1,6,5,
          ]),
        }
      }
      const worker = new Worker('/assets/${workerFile}', { type: 'module' })
      const result = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('worker timeout')), 60000)
        worker.addEventListener('message', (event) => {
          clearTimeout(timer)
          resolve(event.data.result)
        })
        worker.addEventListener('error', (event) => {
          clearTimeout(timer)
          reject(new Error(event.message || 'worker error'))
        })
        const a = box([0,0,0], [1,1,1]); a.partId = 'a'
        const b = box([0.5,0,0], [1,1,1]); b.partId = 'b'
        worker.postMessage(
          { type: 'weld-union', operands: [a, b], tolerance: 1e-6 },
          [...[a,b].flatMap((o) => [o.positions.buffer, o.triangleIndices.buffer])],
        )
      })
      worker.terminate()
      return {
        wasmStatus: wasmResponse.status,
        wasmBytes,
        ok: result.ok,
        kind: result.ok ? null : result.kind,
        message: result.ok ? null : result.message,
        volume: result.ok ? result.signedVolume : null,
        triangleCount: result.ok ? result.sourceTriangleIndices.length : null,
        relativePrecision: result.ok ? result.relativePrecision : null,
      }
    })()`)
    report.dist.workerFile = workerFile
    report.dist.wasmFile = wasmFile
    report.dist.wasmFileBytes = statSync(path.join(assetsDir, wasmFile)).size
    report.checks = {
      wasmLoadedSameOrigin:
        report.dist.wasmStatus === 200 &&
        report.dist.wasmBytes === report.dist.wasmFileBytes &&
        report.dist.wasmFileBytes > 100000,
      unionOk: report.dist.ok === true,
      volumeMatches:
        report.dist.volume !== null &&
        Math.abs(report.dist.volume - 1.5) < 1e-9,
      precision: report.dist.relativePrecision <= 1e-12,
    }
  }
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error)
  report.checks = { [DIST_MODE ? 'dist' : 'dev']: false }
} finally {
  try {
    socket?.close()
  } catch {}
  chrome?.kill('SIGTERM')
  await vite?.close().catch(() => {})
  await new Promise((resolve) => {
    if (httpServer === null) return resolve()
    httpServer.close(() => resolve())
  })
  await sleep(250)
  rmSync(PROFILE, { recursive: true, force: true })
}

writeFileSync(
  path.join(OUT, DIST_MODE ? 'weld-worker-dist.json' : 'weld-worker-dev.json'),
  JSON.stringify(report, null, 2),
)
console.log(JSON.stringify(report, null, 2))
const failed = Object.entries(report.checks ?? {}).filter(
  ([, value]) => value !== true,
)
if (failed.length > 0) {
  console.error('failed checks:', failed.map(([name]) => name).join(', '))
  process.exitCode = 1
}
