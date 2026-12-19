/**
 * Production delivery check for the promoted host-selected normal bake
 * executors (lowpoly-modler-a8h.13).
 *
 * 1. Builds the web app with the nested GitHub Pages base
 *    `/lowpoly-modler/app/` (default web target generating and copying local
 *    Wasm assets before Vite).
 * 2. Builds the desktop-target frontend bundle and asserts its dist contains
 *    no `normal-bake-wasm` assets and no test comparison entry even though the
 *    staging tree exists (desktop ships the native executor instead).
 * 3. Serves the nested-base web build from a local loopback static server with
 *    the real Tauri CSP header and Chrome host resolution limited to loopback
 *    (explicitly NOT the packaged asset protocol; the packaged ordinary Bake
 *    action is covered by the A13 production spec/flow). It runs the bundled
 *    worker through both executors, asserts full result parity and that the
 *    worker loaded `normal-bake-wasm/*` under the nested base without fallback.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const EVIDENCE = path.resolve(ROOT, process.env.NORMAL_BAKE_DELIVERY_EVIDENCE ?? 'evidence/lowpoly-modler-a8h.13')
const EVIDENCE_REL = path.relative(ROOT, EVIDENCE)
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const BUILD_ROOT = path.join(tmpdir(), `lowpoly-bake-delivery-build-${process.pid}`)
const PROFILE_DIR = path.join(tmpdir(), `lowpoly-bake-delivery-chrome-${process.pid}`)
const BASE = '/lowpoly-modler/app/'
const TSCONFIG = path.join(ROOT, 'src-tauri/tauri.conf.json')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const scrub = (text) =>
  String(text)
    .split(ROOT)
    .join('<root>')
    .replace(/https?:\/\/127\.0\.0\.1:\d+/g, '<local-server>')
    .replace(/\/Users\/[^"'\s,]+/g, '<host-path>')

function run(command, args, env = process.env, label = command) {
  const started = performance.now()
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const elapsedMs = performance.now() - started
  if (result.error !== undefined) throw new Error(`${label} failed to start: ${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(
      `${label} exited ${result.status}\n${(result.stdout ?? '').slice(-4000)}\n${(result.stderr ?? '').slice(-4000)}`,
    )
  }
  return { elapsedMs, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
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
        if (message.error !== undefined) waiter.reject(new Error(`${waiter.method}: ${message.error.message}`))
        else waiter.resolve(message.result)
        return
      }
      const waiters = this.waiters.get(message.method)
      if (waiters !== undefined && waiters.length > 0) waiters.shift()(message.params)
      for (const handler of this.handlers.get(message.method) ?? []) handler(message.params)
    })
    socket.addEventListener('close', () => {
      for (const waiter of this.pending.values()) waiter.reject(new Error('DevTools socket closed'))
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

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary',
  '.lowpoly': 'application/octet-stream',
}

function startStaticServer(appDir, csp) {
  const requested = []
  const server = http.createServer((req, res) => {
    const rawPath = decodeURIComponent((req.url ?? '/').split('?')[0])
    requested.push(rawPath)
    const headers = {
      'Content-Security-Policy': csp,
      'Cache-Control': 'no-store',
    }
    if (rawPath === '/favicon.ico') {
      res.writeHead(204, headers)
      res.end()
      return
    }
    if (!rawPath.startsWith(BASE)) {
      res.writeHead(404, headers)
      res.end('outside base')
      return
    }
    let rest = rawPath.slice(BASE.length)
    if (rest === '' || rest.endsWith('/')) rest += 'index.html'
    if (rest.split('/').some((part) => part === '..' || part === '.')) {
      res.writeHead(400, headers)
      res.end('bad path')
      return
    }
    const file = path.join(appDir, rest)
    if (!file.startsWith(appDir) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, headers)
      res.end('not found')
      return
    }
    const body = readFileSync(file)
    const type = MIME[path.extname(file)] ?? 'application/octet-stream'
    res.writeHead(200, { ...headers, 'Content-Type': type, 'Content-Length': body.length })
    res.end(body)
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve({ server, port: address.port, requested })
    })
  })
}

async function evalValue(cdp, expression, awaitPromise = false) {
  const evaluated = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise,
  })
  if (evaluated.exceptionDetails) {
    throw new Error(
      `Page evaluate failed: ${evaluated.exceptionDetails.exception?.description ?? evaluated.exceptionDetails.text ?? 'unknown'}`,
    )
  }
  return evaluated.result?.value ?? null
}

function findWorkerAsset(appDir) {
  const assetsDir = path.join(appDir, 'assets')
  const worker = readdirSync(assetsDir).find((file) => /^normalBakeKernel\.worker-.*\.js$/u.test(file))
  if (worker === undefined) throw new Error('production build is missing the bake worker chunk')
  return worker
}

function findBundleEntries(rootDir, needle) {
  const found = []
  const walk = (dir, prefix = '') => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
      if (rel.includes(needle)) found.push(rel)
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel)
    }
  }
  if (existsSync(rootDir)) walk(rootDir)
  return found
}

function findNormalBakeAssetEntries(rootDir) {
  return findBundleEntries(rootDir, 'normal-bake-wasm')
}

async function main() {
  if (!existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME}. Set CHROME_PATH.`)
  mkdirSync(EVIDENCE, { recursive: true })
  rmSync(BUILD_ROOT, { recursive: true, force: true })
  rmSync(PROFILE_DIR, { recursive: true, force: true })
  mkdirSync(BUILD_ROOT, { recursive: true })

  const tauriConfig = JSON.parse(readFileSync(TSCONFIG, 'utf8'))
  const csp = tauriConfig.app.security.csp
  const viteBin = path.join(ROOT, 'node_modules/vite/bin/vite.js')

  let staticServer
  let chrome
  let cdp
  const exceptions = []
  const networkRequests = []
  const failedRequests = []

  try {
    // 1. Default web/Pages build under the nested Pages base. This generates
    // the ignored staging tree and copies it through publicDir.
    const appDir = path.join(BUILD_ROOT, 'app')
    const webBuildEnv = { ...process.env, LOWPOLY_NORMAL_BAKE_TARGET: 'web' }
    delete webBuildEnv.LOWPOLY_NORMAL_BAKE_WASM_PREBUILT
    const wasmBuild = run(
      process.execPath,
      [viteBin, 'build', `--base=${BASE}`, '--outDir', appDir, '--emptyOutDir'],
      webBuildEnv,
      'pages-base web vite build',
    )
    const workerFile = findWorkerAsset(appDir)
    const emittedWasm = path.join(appDir, 'normal-bake-wasm/modler_normal_bake_wasm_bg.wasm')
    const emittedJs = path.join(appDir, 'normal-bake-wasm/modler_normal_bake_wasm.js')
    const emittedManifestPath = path.join(appDir, 'normal-bake-wasm/manifest.json')
    if (!existsSync(emittedWasm) || !existsSync(emittedJs) || !existsSync(emittedManifestPath)) {
      throw new Error('nested-base build did not emit normal-bake-wasm local assets')
    }
    const emittedManifest = JSON.parse(readFileSync(emittedManifestPath, 'utf8'))
    const emittedWasmSha = sha256(readFileSync(emittedWasm))
    if (emittedWasmSha !== emittedManifest.assets.wasm.sha256) {
      throw new Error('emitted Wasm asset does not match the pinned build manifest')
    }

    // 2. Desktop-target frontend build: no web Wasm assets and no test
    // comparison entry even though the staging tree exists on disk.
    const stagingAssetPresent = existsSync(
      path.join(
        ROOT,
        'src-tauri/target/normal-bake-wasm-assets/normal-bake-wasm/modler_normal_bake_wasm_bg.wasm',
      ),
    )
    const defaultDir = path.join(BUILD_ROOT, 'default')
    const desktopBuildEnv = { ...process.env, LOWPOLY_NORMAL_BAKE_TARGET: 'desktop' }
    delete desktopBuildEnv.LOWPOLY_NORMAL_BAKE_NATIVE
    delete desktopBuildEnv.VITE_NORMAL_BAKE_NATIVE
    const defaultBuild = run(
      process.execPath,
      [viteBin, 'build', '--outDir', defaultDir, '--emptyOutDir'],
      desktopBuildEnv,
      'desktop-target vite build',
    )
    const defaultWorker = findWorkerAsset(defaultDir)
    const ordinaryWasmEntries = findNormalBakeAssetEntries(defaultDir)
    const ordinaryCompareEntries = findBundleEntries(
      defaultDir,
      'normal-bake-native-compare',
    )

    const started = await startStaticServer(appDir, csp)
    staticServer = started.server

    chrome = spawn(
      CHROME,
      [
        '--headless=new',
        '--enable-unsafe-swiftshader',
        '--use-angle=swiftshader',
        '--no-first-run',
        '--no-default-browser-check',
        '--remote-debugging-port=0',
        `--user-data-dir=${PROFILE_DIR}`,
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    )
    const chromeStderr = []
    chrome.stderr?.on('data', (chunk) => chromeStderr.push(String(chunk)))
    const port = await waitForDevToolsPort()
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    const page = targets.find((target) => target.type === 'page')
    if (page === undefined) throw new Error('Chrome exposed no page target')
    cdp = await openSocket(page.webSocketDebuggerUrl)
    const origin = `http://127.0.0.1:${started.port}`
    cdp.on('Runtime.exceptionThrown', (event) => {
      exceptions.push(event.exceptionDetails?.exception?.description ?? event.exceptionDetails?.text ?? 'unknown')
    })
    cdp.on('Log.entryAdded', (event) => {
      if (event.entry?.level === 'error') exceptions.push(event.entry.text)
    })
    cdp.on('Network.requestWillBeSent', (event) => {
      const requestUrl = event.request?.url ?? ''
      if (requestUrl.startsWith('http://') || requestUrl.startsWith('https://')) {
        networkRequests.push(requestUrl)
        if (!requestUrl.startsWith(`${origin}${BASE}`) && !requestUrl.startsWith(origin)) {
          failedRequests.push(`remote request: ${requestUrl}`)
        }
      }
    })
    cdp.on('Network.responseReceived', (event) => {
      if ((event.response?.status ?? 0) >= 400) {
        failedRequests.push(`${event.response.status} ${event.response.url}`)
      }
    })
    await cdp.send('Runtime.enable')
    await cdp.send('Log.enable')
    await cdp.send('Network.enable')
    await cdp.send('Page.enable')
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.__CSP_VIOLATIONS__ = [];
        document.addEventListener('securitypolicyviolation', (event) => {
          window.__CSP_VIOLATIONS__.push({ directive: event.violatedDirective, blocked: event.blockedURI });
        });`,
    })
    const loaded = cdp.waitFor('Page.loadEventFired')
    await cdp.send('Page.navigate', { url: `${origin}${BASE}` })
    await loaded
    await sleep(300)
    const cspViolationsAfterLoad = await evalValue(cdp, 'window.__CSP_VIOLATIONS__ ?? []')

    const workerUrl = `${origin}${BASE}assets/${workerFile}`
    const rawReport = await evalValue(
      cdp,
      `(async () => {
        const workerUrl = ${JSON.stringify(workerUrl)};
        const packTri = (positions, normals, uvs, ordinal) => [
          ...positions.flat(), ...normals.flat(), ...uvs.flat(), ordinal,
        ];
        const n = [0, 0, 1];
        const corners = [[-1, -1, 0], [1, -1, 0], [1, 1, 0], [-1, 1, 0]];
        const uvs = [[0.25, 0.25], [0.75, 0.25], [0.75, 0.75], [0.25, 0.75]];
        const receiver = new Float32Array([
          ...packTri([corners[0], corners[1], corners[2]], [n, n, n], [uvs[0], uvs[1], uvs[2]], 0),
          ...packTri([corners[0], corners[2], corners[3]], [n, n, n], [uvs[0], uvs[2], uvs[3]], 0),
        ]);
        const s = Math.SQRT1_2;
        const a = [-1, -1, 0.05]; const b = [0, -1, 0.55]; const c = [0, 1, 0.55];
        const d = [-1, 1, 0.05]; const e = [1, -1, 0.05]; const f = [1, 1, 0.05];
        const srcTris = [
          { p: [a, b, c], n: [-s, 0, s] },
          { p: [a, c, d], n: [-s, 0, s] },
          { p: [b, e, f], n: [s, 0, s] },
          { p: [b, f, c], n: [s, 0, s] },
        ];
        const sourcePositions = new Float32Array(srcTris.flatMap((t) => t.p.flat()));
        const sourceNormals = new Float32Array(srcTris.flatMap((t) => [t.n, t.n, t.n].flat()));
        const run = (executor) => new Promise((resolve, reject) => {
          const worker = new Worker(workerUrl, { type: 'module' });
          const timer = setTimeout(() => { worker.terminate(); reject(new Error('timeout ' + executor)); }, 60000);
          worker.addEventListener('message', (event) => {
            clearTimeout(timer);
            worker.terminate();
            resolve({ result: event.data.result, diagnostics: event.data.diagnostics ?? null });
          });
          worker.addEventListener('error', (event) => {
            clearTimeout(timer);
            reject(new Error(event.message || 'worker error'));
          });
          const start = performance.now();
          worker.postMessage({
            type: 'geometry-normal-bake',
            requestId: executor === 'wasm' ? 2 : 1,
            executor,
            projectionDistance: 0.6,
            supersample: 2,
            gutter: 0,
            sourcePositions,
            sourceNormals,
            pages: [{ textureId: 'page', width: 16, height: 16, triangles: receiver }],
          });
          worker.__startedAt = start;
        });
        const ts = await run('typescript');
        const wasm = await run('wasm');
        const manifest = await fetch('/lowpoly-modler/app/normal-bake-wasm/manifest.json').then((r) => r.json());
        const violations = window.__CSP_VIOLATIONS__ ?? [];
        return { ts, wasm, manifest, violations, pageViolations: ${JSON.stringify(cspViolationsAfterLoad)} };
      })()`,
      true,
    )

    const tsResult = rawReport.ts.result
    const wasmResult = rawReport.wasm.result
    const parity = JSON.stringify(tsResult) === JSON.stringify(wasmResult)
    const wasmDiagnostics = rawReport.wasm.diagnostics
    const normalBakeRequests = started.requested.filter((url) => url.includes('/normal-bake-wasm/'))
    const expectedPins = {
      rustc: '1.97.1',
      cargo: '1.97.1',
      rustTarget: 'wasm32-unknown-unknown',
      wasmBindgen: '0.2.130',
      jsSys: '0.3.107',
      lockfile: 'src-tauri/Cargo.lock',
    }
    const expectedToolchain = {
      rustc: 'rustc 1.97.1 (8bab26f4f 2026-07-14)',
      cargo: 'cargo 1.97.1 (c980f4866 2026-06-30)',
      wasmBindgen: 'wasm-bindgen 0.2.130',
    }
    const manifestPinsExact =
      Object.entries(expectedPins).every(
        ([key, value]) => emittedManifest.pinned?.[key] === value,
      ) &&
      Object.entries(expectedToolchain).every(
        ([key, value]) => emittedManifest.toolchain?.[key] === value,
      )
    const checks = {
      desktopTargetBuildOk: defaultBuild.elapsedMs >= 0 && typeof defaultWorker === 'string',
      webPagesBuildOk: wasmBuild.elapsedMs >= 0 && typeof workerFile === 'string',
      desktopExcludesWasmAssets:
        stagingAssetPresent && ordinaryWasmEntries.length === 0,
      desktopExcludesComparisonEntry: ordinaryCompareEntries.length === 0,
      emittedAssetShaMatches: emittedWasmSha === emittedManifest.assets.wasm.sha256,
      manifestPinsExact,
      resultParity: parity,
      typescriptOk: tsResult?.ok === true,
      wasmOk: wasmResult?.ok === true,
      wasmExecutorNoFallback: wasmDiagnostics?.executor === 'wasm' && wasmDiagnostics?.fallback === undefined,
      wasmMemoryReported: typeof wasmDiagnostics?.wasmMemoryBytes === 'number' && wasmDiagnostics.wasmMemoryBytes > 0,
      nestedBaseWasmRequests:
        normalBakeRequests.includes(`${BASE}normal-bake-wasm/modler_normal_bake_wasm.js`) &&
        normalBakeRequests.includes(`${BASE}normal-bake-wasm/modler_normal_bake_wasm_bg.wasm`) &&
        normalBakeRequests.includes(`${BASE}normal-bake-wasm/manifest.json`),
      cspHeaderPresent: csp.length > 0,
      cspViolations: rawReport.violations.length === 0 && rawReport.pageViolations.length === 0,
      noRemoteRequests:
        failedRequests.length === 0 &&
        networkRequests.every((url) => url.startsWith(origin)),
      offlineLoopbackOnly: networkRequests.every((url) => url.startsWith(origin)),
    }
    const failures = Object.entries(checks)
      .filter(([, value]) => value !== true)
      .map(([key]) => key)
    if (failures.length > 0) {
      throw new Error(
        [
          `Delivery checks failed: ${failures.join(', ')}`,
          `failedRequests: ${JSON.stringify(failedRequests)}`,
          `networkRequests: ${JSON.stringify(networkRequests.map((url) => url.replace(origin, '<local>' )))}`,
          `normalBakeRequests: ${JSON.stringify(normalBakeRequests)}`,
          `wasmDiagnostics: ${JSON.stringify(wasmDiagnostics)}`,
          `tsDiagnostics: ${JSON.stringify(rawReport.ts.diagnostics)}`,
          `violations: ${JSON.stringify(rawReport.violations)}`,
          `exceptions: ${JSON.stringify(exceptions.map(scrub))}`,
          `requested: ${JSON.stringify(started.requested)}`,
          chromeStderr.join('').slice(-1500),
        ].join('\n'),
      )
    }
    const report = {
      schema: 'normal-bake-delivery-flow/v2',
      bead: 'lowpoly-modler-a8h.13',
      generatedAt: new Date().toISOString(),
      checks,
      builds: {
        desktopTarget: {
          elapsedMs: Math.round(defaultBuild.elapsedMs),
          workerAsset: defaultWorker,
          normalBakeWasmEntries: ordinaryWasmEntries,
          comparisonEntries: ordinaryCompareEntries,
          stagedAssetsPresentDuringBuild: stagingAssetPresent,
        },
        pagesBase: {
          elapsedMs: Math.round(wasmBuild.elapsedMs),
          base: BASE,
          workerAsset: workerFile,
          wasmBytes: statSync(emittedWasm).size,
          jsBytes: statSync(emittedJs).size,
          manifest: emittedManifest,
        },
      },
      csp,
      cspHeaderPresent: true,
      offline: {
        chromeHostResolver: 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        servedBy:
          'local Node loopback static server with Tauri CSP header (headless Chrome; not packaged Tauri asset protocol)',
        packagedEquivalent: false,
        normalBakeRequests,
        networkRequests: networkRequests.map((url) => url.replace(origin, '<local>')),
        failedRequests,
      },
      packagedWasmLoad: {
        status: 'historical-a11-opt-in-only',
        note: 'Desktop now ships the native executor by default; packaged ordinary action and fallback are recorded in packaged-production.json and packaged-fallback.json.',
        spec: 'test/desktop/specs/normal-bake-production.e2e.mjs',
        flow: 'node test/desktop/dom/normal-bake-production-packaged-flow.mjs',
        evidence: `${EVIDENCE_REL}/packaged-production-flow.json`,
      },
      result: {
        parity,
        typescriptDiagnostics: rawReport.ts.diagnostics,
        wasmDiagnostics,
        sourceTriangles: tsResult?.sourceTriangles,
        pages: tsResult?.pages?.map((page) => ({
          textureId: page.textureId,
          width: page.width,
          height: page.height,
          stats: page.stats,
        })),
      },
      pageExceptions: exceptions.map(scrub),
      evidence: `${EVIDENCE_REL}/delivery.json`,
    }
    writeFileSync(path.join(EVIDENCE, 'delivery.json'), `${scrub(JSON.stringify(report, null, 2))}\n`)
    console.log(
      `delivery checks passed: parity=${parity} wasmExecutor=${wasmDiagnostics?.executor} desktopExcludesWasmAssets=${checks.desktopExcludesWasmAssets} nestedBaseRequests=${normalBakeRequests.length} desktopBuildMs=${Math.round(defaultBuild.elapsedMs)} pagesBuildMs=${Math.round(wasmBuild.elapsedMs)}`,
    )
  } finally {
    try {
      cdp?.close()
    } catch {
      /* ignore */
    }
    if (chrome !== undefined && chrome.exitCode === null) {
      chrome.kill('SIGTERM')
      await Promise.race([new Promise((resolve) => chrome.once('exit', resolve)), sleep(3000)])
      if (chrome.exitCode === null) chrome.kill('SIGKILL')
    }
    if (staticServer !== undefined) await new Promise((resolve) => staticServer.close(resolve))
    rmSync(BUILD_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    rmSync(PROFILE_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
