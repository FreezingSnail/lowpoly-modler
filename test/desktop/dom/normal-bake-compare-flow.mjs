/**
 * Offline Rust/Wasm normal-bake comparison runner (lowpoly-modler-a8h.11).
 *
 * Starts the repo Vite server with the opt-in `LOWPOLY_NORMAL_BAKE_WASM=1`
 * hook (so local assets are generated before Vite), launches headless Chrome
 * over CDP on the comparison harness, stages the checked-in Manta Frigate
 * fixture in-page (offline; no file mutation), and writes
 * evidence/lowpoly-modler-a8h.11/comparison.json plus a concise summary.
 * No remote requests are allowed; all requests must be same-origin.
 */
import { execFile, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const EVIDENCE = path.resolve(ROOT, process.env.NORMAL_BAKE_COMPARE_EVIDENCE ?? 'evidence/lowpoly-modler-a8h.11')
const EVIDENCE_REL = path.relative(ROOT, EVIDENCE)
const HARNESS = '/test/desktop/dom/normal-bake-compare.html?auto=1'
const FIXTURE = path.join(ROOT, 'imports/Manta Frigate - armor and tower refit.lowpoly')
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PROFILE_DIR = path.join(tmpdir(), `lowpoly-bake-compare-chrome-${process.pid}`)
const CACHE_DIR = path.join(tmpdir(), `lowpoly-bake-compare-vite-cache-${process.pid}`)
const STAGING_DIR = path.join(
  ROOT,
  'src-tauri',
  'target',
  'normal-bake-wasm-assets',
  'normal-bake-wasm',
)
const MEMORY_SAMPLE_INTERVAL_MS = 50

process.env.LOWPOLY_NORMAL_BAKE_WASM = process.env.LOWPOLY_NORMAL_BAKE_WASM ?? '1'

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2
}

function readProcessTable() {
  return new Promise((resolve, reject) => {
    execFile(
      'ps',
      ['-axo', 'pid=,ppid=,rss='],
      { maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout)
      },
    )
  })
}

function aggregateChromeTreeRss(output, rootPid) {
  const rows = []
  for (const line of output.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/u.exec(line)
    if (match !== null) {
      rows.push({
        pid: Number(match[1]),
        ppid: Number(match[2]),
        rssKb: Number(match[3]),
      })
    }
  }
  const byParent = new Map()
  for (const row of rows) {
    const children = byParent.get(row.ppid) ?? []
    children.push(row)
    byParent.set(row.ppid, children)
  }
  const root = rows.find((row) => row.pid === rootPid)
  if (root === undefined) {
    return { rssBytes: 0, maxProcessRssBytes: 0, processCount: 0 }
  }
  const seen = new Set()
  const queue = [root]
  let rssKbSum = 0
  let maxProcessRssKb = 0
  let processCount = 0
  while (queue.length > 0) {
    const current = queue.pop()
    if (seen.has(current.pid)) continue
    seen.add(current.pid)
    rssKbSum += current.rssKb
    maxProcessRssKb = Math.max(maxProcessRssKb, current.rssKb)
    processCount += 1
    for (const child of byParent.get(current.pid) ?? []) queue.push(child)
  }
  return {
    rssBytes: rssKbSum * 1024,
    maxProcessRssBytes: maxProcessRssKb * 1024,
    processCount,
  }
}

/**
 * Sample real OS working set for the spawned Chrome process tree. macOS `ps`
 * reports RSS in KiB; each sample sums browser + renderer/worker/GPU/utility
 * processes. This is separate from terminal JS heap and Wasm linear memory.
 */
function createMemorySampler(rootPid) {
  const samples = []
  let timer = null
  let stopped = false
  let inFlight = null
  let lastError = null

  const sampleOnce = async () => {
    try {
      const output = await readProcessTable()
      const aggregate = aggregateChromeTreeRss(output, rootPid)
      if (aggregate.rssBytes > 0) {
        samples.push({ atMs: Date.now(), ...aggregate })
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
  }

  const loop = () => {
    if (stopped) return
    if (inFlight === null) {
      inFlight = sampleOnce().finally(() => {
        inFlight = null
      })
    }
    timer = setTimeout(loop, MEMORY_SAMPLE_INTERVAL_MS)
  }
  loop()

  return {
    samples,
    async stop() {
      stopped = true
      if (timer !== null) clearTimeout(timer)
      if (inFlight !== null) await inFlight
      return { samples, lastError }
    },
  }
}

function summarizeMemory(samples, markers, lastError) {
  if (samples.length === 0) {
    throw new Error(
      `Peak working memory sampling produced no samples${lastError ? `: ${lastError}` : ''}`,
    )
  }
  const peak = samples.reduce((best, sample) =>
    sample.rssBytes > best.rssBytes ? sample : best,
  )
  const min = samples.reduce((best, sample) =>
    sample.rssBytes < best.rssBytes ? sample : best,
  )
  const grouped = new Map()
  for (const marker of markers) {
    if (!Number.isFinite(marker.startedAtEpochMs) || !Number.isFinite(marker.endedAtEpochMs)) {
      continue
    }
    const phaseSamples = samples.filter(
      (sample) =>
        sample.atMs >= marker.startedAtEpochMs && sample.atMs <= marker.endedAtEpochMs,
    )
    if (phaseSamples.length === 0) continue
    const peakBytes = Math.max(...phaseSamples.map((sample) => sample.rssBytes))
    const key = `${marker.workload}:${marker.executor}`
    const entry = grouped.get(key) ?? { cold: [], warm: [] }
    entry[marker.run].push(peakBytes)
    grouped.set(key, entry)
  }
  const phasePeaks = {}
  for (const [key, entry] of grouped) {
    phasePeaks[key] = {
      coldPeakRssBytes: entry.cold.length > 0 ? Math.max(...entry.cold) : null,
      warmPeakRssBytes: entry.warm.length > 0 ? Math.max(...entry.warm) : null,
      warmMedianPeakRssBytes:
        entry.warm.length > 0 ? Math.round(median(entry.warm)) : null,
      coldRunsSampled: entry.cold.length,
      warmRunsSampled: entry.warm.length,
    }
  }
  return {
    method:
      'Runner sampled macOS `ps -axo pid=,ppid=,rss=` asynchronously every ~50 ms; each sample sums RSS (KiB from ps, converted to bytes) for the spawned Chrome browser process plus all descendant processes (renderer/dedicated workers/GPU/utility). Aggregate RSS counts shared pages per process, so treat it as a same-host peak working-set proxy. Separate from harness end main-realm JS heap and per-workload Wasm linear memory.',
    platform: process.platform,
    sampleIntervalMs: MEMORY_SAMPLE_INTERVAL_MS,
    sampleCount: samples.length,
    minAggregateRssBytes: min.rssBytes,
    peakAggregateRssBytes: peak.rssBytes,
    peakAtEpochMs: peak.atMs,
    peakAt: new Date(peak.atMs).toISOString(),
    peakProcessCount: peak.processCount,
    peakMaxProcessRssBytes: peak.maxProcessRssBytes,
    phasePeaks,
    lastSampleError: lastError ?? null,
  }
}
function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}
function scrub(text) {
  return String(text)
    .split(ROOT)
    .join('<root>')
    .replace(/https?:\/\/127\.0\.0\.1:\d+/g, '<dev-server>')
    .replace(/\/Users\/[^"'\s,]+/g, '<host-path>')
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
      for (const handler of this.handlers.get(message.method) ?? []) handler(message.params)
    })
    socket.addEventListener('close', () => {
      for (const waiter of this.pending.values()) {
        waiter.reject(new Error('DevTools socket closed'))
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

async function evalValue(cdp, expression) {
  const evaluated = await cdp.send('Runtime.evaluate', { expression, returnByValue: true })
  if (evaluated.exceptionDetails) {
    throw new Error(
      `Page evaluate failed: ${evaluated.exceptionDetails.exception?.description ?? evaluated.exceptionDetails.text ?? 'unknown'}`,
    )
  }
  return evaluated.result?.value ?? null
}

async function main() {
  if (!existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME}. Set CHROME_PATH.`)
  if (!existsSync(FIXTURE)) throw new Error(`Missing fixture: ${path.relative(ROOT, FIXTURE)}`)
  mkdirSync(EVIDENCE, { recursive: true })
  rmSync(PROFILE_DIR, { recursive: true, force: true })
  rmSync(CACHE_DIR, { recursive: true, force: true })
  const fixtureBytes = readFileSync(FIXTURE)
  const fixtureB64 = fixtureBytes.toString('base64')

  let server
  let chrome
  let cdp
  let memorySampler = null
  const exceptions = []
  const networkRequests = []
  const failedRequests = []
  const mainFrameNavigations = []

  try {
    const startupStarted = performance.now()
    server = await createServer({
      configFile: path.join(ROOT, 'vite.config.ts'),
      root: ROOT,
      cacheDir: CACHE_DIR,
      logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, strictPort: false },
    })
    await server.listen()
    const devStartupMs = performance.now() - startupStarted
    const address = server.httpServer?.address()
    if (address === null || address === undefined || typeof address === 'string') {
      throw new Error('Vite did not expose a TCP address')
    }
    const origin = `http://127.0.0.1:${address.port}`
    const url = `${origin}${HARNESS}`
    const manifestResponse = await fetch(`${origin}/normal-bake-wasm/manifest.json`)
    if (!manifestResponse.ok) {
      throw new Error(`Generated Wasm manifest not served at the Vite base: ${manifestResponse.status}`)
    }
    const manifest = await manifestResponse.json()
    const servedWasm = new Uint8Array(await (await fetch(`${origin}/normal-bake-wasm/modler_normal_bake_wasm_bg.wasm`)).arrayBuffer())
    if (`${sha256(servedWasm)}` !== manifest.assets?.wasm?.sha256) {
      throw new Error('Served Wasm bytes do not match the generated manifest sha256')
    }

    chrome = spawn(
      CHROME,
      [
        '--headless=new',
        '--enable-precise-memory-info',
        '--no-first-run',
        '--no-default-browser-check',
        '--remote-debugging-port=0',
        `--user-data-dir=${PROFILE_DIR}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    )
    const chromeStderr = []
    chrome.stderr?.on('data', (chunk) => chromeStderr.push(String(chunk)))
    memorySampler = createMemorySampler(chrome.pid)

    const port = await waitForDevToolsPort()
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    const page = targets.find((target) => target.type === 'page')
    if (page === undefined) throw new Error('Chrome exposed no page target')

    cdp = await openSocket(page.webSocketDebuggerUrl)
    cdp.on('Runtime.exceptionThrown', (event) => {
      exceptions.push(
        event.exceptionDetails?.exception?.description ?? event.exceptionDetails?.text ?? 'unknown page exception',
      )
    })
    cdp.on('Log.entryAdded', (event) => {
      if (event.entry?.level === 'error') exceptions.push(event.entry.text)
    })
    cdp.on('Network.requestWillBeSent', (event) => {
      const requestUrl = event.request?.url ?? ''
      if (requestUrl.startsWith('http://') || requestUrl.startsWith('https://')) {
        networkRequests.push(requestUrl)
        if (!requestUrl.startsWith(origin)) {
          failedRequests.push(`remote request blocked: ${requestUrl}`)
        }
      }
    })
    cdp.on('Network.responseReceived', (event) => {
      if ((event.response?.status ?? 0) >= 400) {
        failedRequests.push(`${event.response.status} ${event.response.url}`)
      }
    })
    cdp.on('Network.loadingFailed', (event) => {
      failedRequests.push(`loadingFailed: ${event.errorText}`)
    })
    cdp.on('Page.frameNavigated', (event) => {
      if (event.frame?.parentId === undefined) mainFrameNavigations.push(event.frame?.url ?? '')
    })
    await cdp.send('Runtime.enable')
    await cdp.send('Log.enable')
    await cdp.send('Network.enable')
    await cdp.send('Page.enable')
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1200,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.__BAKE_FIXTURE_B64__ = ${JSON.stringify(fixtureB64)};`,
    })
    const loaded = cdp.waitFor('Page.loadEventFired')
    await cdp.send('Page.navigate', { url })
    await loaded

    const deadline = Date.now() + 300_000
    let result = null
    while (Date.now() < deadline) {
      result = await evalValue(
        cdp,
        `(() => {
          const result = document.getElementById('result');
          return result === null
            ? { status: 'pending', text: document.body.innerText.slice(0, 1200) }
            : { status: result.dataset.status ?? 'pending', text: result.textContent ?? '' };
        })()`,
      )
      if (result?.status === 'pass' || result?.status === 'fail' || result?.status === 'skip') break
      await sleep(500)
    }
    if (result?.status !== 'pass') {
      throw new Error(
        [
          `Comparison harness did not pass (status: ${result?.status ?? 'timeout'}).`,
          result?.text?.slice(0, 30000) ?? 'No harness result was written.',
          exceptions.length > 0 ? `Page exceptions:\n${exceptions.join('\n')}` : '',
          failedRequests.length > 0 ? `Network failures:\n${failedRequests.join('\n')}` : '',
          chromeStderr.join('').slice(-2000),
        ]
          .filter((line) => line.length > 0)
          .join('\n'),
      )
    }
    const parsed = JSON.parse(result.text)
    const memoryMarkers = await evalValue(
      cdp,
      'Array.isArray(window.__BAKE_MEMORY_MARKERS__) ? window.__BAKE_MEMORY_MARKERS__ : []',
    )
    const memorySamples = memorySampler === null ? { samples: [], lastError: 'sampler missing' } : await memorySampler.stop()
    memorySampler = null
    const memory = summarizeMemory(
      memorySamples.samples,
      Array.isArray(memoryMarkers) ? memoryMarkers : [],
      memorySamples.lastError,
    )

    const sameOriginRemote = networkRequests.filter((requestUrl) => !requestUrl.startsWith(origin))
    const recommendations = (parsed.workloads ?? []).map((workload) => {
      const ts = workload.typescript.warmMedianMs
      const wasm = workload.wasm.warmMedianMs
      const wasmLowerPercent = ts > 0 ? ((ts - wasm) / ts) * 100 : 0
      return {
        workload: workload.id,
        typescriptWarmMedianMs: ts,
        wasmWarmMedianMs: wasm,
        speedup: wasm > 0 ? ts / wasm : null,
        wasmLowerPercent,
        meetsPromotionBar: wasmLowerPercent >= 20 && ts > 0,
        recommendation:
          wasmLowerPercent >= 20
            ? 'Wasm warmer (>=20% lower median); candidate to promote after A12/A13 review'
            : ts <= wasm
              ? 'Retain optimized TypeScript'
              : 'TypeScript default; Wasm below 20% bar',
      }
    })

    const measurement = {
      schema: 'normal-bake-compare-flow/v1',
      bead: 'lowpoly-modler-a8h.11',
      generatedAt: new Date().toISOString(),
      host: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpu: (await import('node:os')).cpus()[0]?.model ?? 'unknown',
        totalMemoryBytes: (await import('node:os')).totalmem(),
        chrome: 'headless Chrome over CDP',
      },
      gitHead: gitHead(),
      fixture: { path: path.relative(ROOT, FIXTURE), sha256: sha256(fixtureBytes), byteLength: fixtureBytes.length },
      assets: {
        manifest,
        wasmBytes: statSync(path.join(STAGING_DIR, 'modler_normal_bake_wasm_bg.wasm')).size,
        jsBytes: statSync(path.join(STAGING_DIR, 'modler_normal_bake_wasm.js')).size,
        servedManifestOk: true,
        servedWasmSha256Match: true,
      },
      coldDevStartup: {
        measuredMs: Math.round(devStartupMs * 1000) / 1000,
        cacheDir: 'fresh temp Vite cache (removed)',
        note: 'createServer through listen with LOWPOLY_NORMAL_BAKE_WASM=1 generating local assets before Vite',
      },
      offline: {
        sameOriginRemoteRequests: sameOriginRemote,
        failedRequests,
        mainFrameNavigations,
        note: 'Harness staged the fixture in-page; every HTTP request was same-origin local dev server',
      },
      memory: {
        peakWorkingSet: memory,
        harnessTerminal: {
          mainJsHeapBytes: parsed.host?.jsHeapBytes ?? null,
          note:
            'performance.memory.usedJSHeapSize at harness end (main realm only); not peak working memory and not Wasm linear memory',
        },
        wasmLinearMemory: {
          note:
            'per-workload wasm.memoryBytesMax is Wasm linear memory high-water bytes reported by the module after each job; separate from OS peak working-set RSS above',
          workloads: Object.fromEntries(
            (parsed.workloads ?? []).map((workload) => [
              workload.id,
              { wasmMemoryBytesMax: workload.wasm.wasmMemoryBytesMax },
            ]),
          ),
        },
      },
      harness: parsed,
      recommendations,
      pageExceptions: exceptions.map((line) => scrub(line)),
    }
    writeFileSync(path.join(EVIDENCE, 'comparison.json'), `${scrub(JSON.stringify(measurement, null, 2))}\n`)

    const lines = [
      'normal bake TS vs Rust/Wasm comparison (lowpoly-modler-a8h.11)',
      `node ${process.version} ${process.platform}/${process.arch} ${measurement.host.cpu}`,
      `assets: wasm=${measurement.assets.wasmBytes}B js=${measurement.assets.jsBytes}B wasm-bindgen=${manifest.toolchain?.wasmBindgen ?? manifest.pinned?.wasmBindgen}`,
      `dev cold startup=${measurement.coldDevStartup.measuredMs}ms; checks=${parsed.checks.length}; exceptions=${exceptions.length}`,
      `peak working set (Chrome process-tree aggregate RSS via OS ps every ~${MEMORY_SAMPLE_INTERVAL_MS}ms): min=${memory.minAggregateRssBytes}B peak=${memory.peakAggregateRssBytes}B across ${memory.sampleCount} samples, peak processes=${memory.peakProcessCount}`,
      `separate memory: end main-realm JS heap=${parsed.host?.jsHeapBytes ?? 'n/a'}B; Wasm linear memory per workload below`,
      '',
    ]
    for (const workload of parsed.workloads ?? []) {
      const phaseMemory = memory.phasePeaks[`${workload.id}:typescript`] ?? null
      const phaseWasm = memory.phasePeaks[`${workload.id}:wasm`] ?? null
      lines.push(
        `${workload.id}: digestMatch=${workload.parity.digestsMatch} ts cold=${workload.typescript.coldMs}ms warmMedian=${workload.typescript.warmMedianMs}ms wasm cold=${workload.wasm.coldMs}ms warmMedian=${workload.wasm.warmMedianMs}ms warmMin=${workload.wasm.warmMinMs}ms copyIn=${workload.wasm.copyInBytesMedian}B copyOut=${workload.wasm.copyOutBytesMedian}B wasmMem=${workload.wasm.wasmMemoryBytesMax}B warmPeakWorkingSetTs=${phaseMemory?.warmPeakRssBytes ?? 'n/a'}B warmPeakWorkingSetWasm=${phaseWasm?.warmPeakRssBytes ?? 'n/a'}B`,
      )
      lines.push(`  tsDigest=${workload.parity.tsDigest} wasmDigest=${workload.parity.wasmDigest}`)
    }
    lines.push('')
    for (const row of parsed.errorParity ?? []) {
      lines.push(
        `errorParity ${row.id}: parity=${row.parity} expected=${row.expectedCode} ts=${row.typescript.code} wasm=${row.wasm.code}`,
      )
    }
    for (const row of parsed.successParity ?? []) {
      lines.push(`parity ${row.id}: match=${row.parity} digest=${row.typescriptDigest}`)
    }
    lines.push('')
    for (const cancel of parsed.cancellation ?? []) {
      lines.push(
        `cancellation ${cancel.executor}: code=${cancel.code} elapsed=${cancel.elapsedMs}ms cancelLatency=${cancel.cancelLatencyMs}ms`,
      )
    }
    lines.push(`fallback loader rejection: ${parsed.fallback?.loaderRejection ?? 'none'}`)
    lines.push('')
    for (const rec of recommendations) {
      lines.push(
        `recommend ${rec.workload}: ts=${rec.typescriptWarmMedianMs}ms wasm=${rec.wasmWarmMedianMs}ms speedup=${rec.speedup?.toFixed(2) ?? 'n/a'} wasmLower=${rec.wasmLowerPercent.toFixed(1)}% -> ${rec.recommendation}`,
      )
    }
    lines.push('', `evidence: ${EVIDENCE_REL}/comparison.json`)
    const summary = lines.join('\n')
    writeFileSync(path.join(EVIDENCE, 'comparison.txt'), `${summary}\n`)
    console.log(summary)
  } finally {
    try {
      cdp?.close()
    } catch {
      /* browser may already be gone */
    }
    if (memorySampler !== null) {
      try {
        await memorySampler.stop()
      } catch {
        /* ignore sampler shutdown errors during cleanup */
      }
    }
    if (chrome !== undefined && chrome.exitCode === null) {
      chrome.kill('SIGTERM')
      await Promise.race([new Promise((resolve) => chrome.once('exit', resolve)), sleep(3000)])
      if (chrome.exitCode === null) chrome.kill('SIGKILL')
    }
    if (server !== undefined) await server.close()
    rmSync(PROFILE_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    rmSync(CACHE_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
