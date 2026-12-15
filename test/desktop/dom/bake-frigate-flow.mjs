/**
 * Frigate normal-bake acceptance runner (lowpoly-modler-hdf).
 *
 * Starts the repo Vite server, launches headless Chrome over CDP,
 * injects a staged copy of the supplied frigate project (read-only
 * original never modified), waits for `bake-frigate.html` to report
 * pass/fail/skip, and writes evidence under
 * `evidence/lowpoly-modler-hdf/`: before/after captures, before/after
 * GLB, baked `.lowpoly` archive, MCP-shaped transcript and
 * measurements.json. Env: BAKE_FRIGATE_MODE=probe|full,
 * BAKE_FRIGATE_PROJ=<projectionDistance>, BAKE_FRIGATE_DEADLINE_MS.
 * The temporary Chrome profile lives in the OS temp dir during the
 * run and is removed before exit. Host paths are scrubbed.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const EVIDENCE = path.resolve(ROOT, process.env.NORMAL_BAKE_EVIDENCE ?? 'evidence/lowpoly-modler-hdf')
const EVIDENCE_REL = path.relative(ROOT, EVIDENCE)
const MODE = process.env.BAKE_FRIGATE_MODE ?? 'full'
const PROJ = process.env.BAKE_FRIGATE_PROJ ?? '1.5'
const SS = process.env.BAKE_FRIGATE_SS ?? ''
const HARNESS = `/test/desktop/dom/bake-frigate.html?mode=${MODE}&proj=${PROJ}${SS !== '' ? `&ss=${SS}` : ''}`
const SOURCE_FILE = path.join(EVIDENCE, 'frigate-source.lowpoly')
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PROFILE_DIR = path.join(tmpdir(), `lowpoly-bake-frigate-chrome-${process.pid}`)
const DEADLINE_MS = Number(process.env.BAKE_FRIGATE_DEADLINE_MS ?? 30 * 60_000)

function sleep(milliseconds) { return new Promise((resolve) => setTimeout(resolve, milliseconds)) }
function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex') }

function gitHead() {
  try {
    const out = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' })
    const head = out.stdout?.trim()
    return out.status === 0 && /^[0-9a-f]{40}$/.test(head ?? '') ? head : null
  } catch { return null }
}

function sourceFingerprint() {
  const files = [
    'src/editor/document.ts', 'src/editor/normalBakeAction.ts', 'src/paint/normalBakeKernel.ts',
    'src/paint/normalBakeKernel.worker.ts', 'src/paint/normalMap.ts', 'src/storage/projectArchive.ts',
    'src/export/exportGlb.ts', 'src/export/exportNormals.ts', 'src/scripting/sceneExport.ts',
    'src/editor/normalBakeJobs.ts', 'src/scripting/liveEditorApi.ts', 'src/scripting/sceneRender.ts',
    'test/desktop/dom/bake-frigate.tsx', 'test/desktop/dom/bake-frigate-flow.mjs',
    'test/desktop/dom/bake-frigate.html',
  ]
  const hash = createHash('sha256'); const perFile = {}
  for (const rel of files) {
    const bytes = readFileSync(path.join(ROOT, rel))
    perFile[rel] = sha256(bytes); hash.update(rel); hash.update(bytes)
  }
  return { combined: hash.digest('hex'), files: perFile }
}

class Cdp {
  constructor(socket) {
    this.socket = socket; this.nextId = 0; this.pending = new Map(); this.waiters = new Map(); this.handlers = new Map()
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
        const index = list.indexOf(onEvent); if (index !== -1) list.splice(index, 1)
        reject(new Error(`Timed out waiting for DevTools event ${method}`))
      }, timeout)
      const onEvent = (params) => { clearTimeout(timer); resolve(params) }
      list.push(onEvent); this.waiters.set(method, list)
    })
  }
  on(method, handler) {
    const handlers = this.handlers.get(method) ?? []
    handlers.push(handler)
    this.handlers.set(method, handlers)
  }
  close() { this.socket.close() }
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

function scrub(text) {
  return String(text).split(ROOT).join('<root>')
    .replace(/https?:\/\/127\.0\.0\.1:\d+/g, '<dev-server>')
    .replace(/\/Users\/[^"'\s,]+/g, '<host-path>')
}

async function evalValue(cdp, expression) {
  const evaluated = await cdp.send('Runtime.evaluate', { expression, returnByValue: true })
  if (evaluated.exceptionDetails) {
    throw new Error(`Page evaluate failed: ${evaluated.exceptionDetails.exception?.description ?? evaluated.exceptionDetails.text ?? 'unknown'}`)
  }
  return evaluated.result?.value ?? null
}

async function retrieveBinary(cdp, key) {
  const length = await evalValue(cdp, `(() => { const b = window.__frigateBinaries; return b && typeof b[${JSON.stringify(key)}] === 'string' ? b[${JSON.stringify(key)}].length : -1; })()`)
  if (length === -1) return null
  const parts = []
  for (let start = 0; start < length; start += 1_000_000) {
    parts.push(await evalValue(cdp, `window.__frigateBinaries[${JSON.stringify(key)}].slice(${start}, ${start + 1_000_000})`))
  }
  return Buffer.from(parts.join(''), 'base64')
}

async function main() {
  if (!existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME}. Set CHROME_PATH.`)
  if (!existsSync(SOURCE_FILE)) throw new Error(`Staged source missing: ${SOURCE_FILE}`)
  mkdirSync(EVIDENCE, { recursive: true })
  rmSync(PROFILE_DIR, { recursive: true, force: true })
  const sourceB64 = readFileSync(SOURCE_FILE).toString('base64')
  const sourceSha256 = sha256(readFileSync(SOURCE_FILE))

  let server; let chrome; let cdp; const exceptions = []
  try {
    server = await createServer({
      configFile: path.join(ROOT, 'vite.config.ts'), root: ROOT, logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, strictPort: false },
    })
    await server.listen()
    const address = server.httpServer?.address()
    if (address === null || address === undefined || typeof address === 'string') throw new Error('Vite did not expose a TCP address')
    const url = `http://127.0.0.1:${address.port}${HARNESS}`

    chrome = spawn(CHROME, [
      '--headless=new', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
      '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
      `--user-data-dir=${PROFILE_DIR}`, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] })
    const chromeStderr = []; chrome.stderr?.on('data', (chunk) => chromeStderr.push(String(chunk)))
    const exited = new Promise((resolve) => chrome.once('exit', (code, signal) => resolve({ code, signal })))

    const port = await waitForDevToolsPort()
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    const page = targets.find((target) => target.type === 'page')
    if (page === undefined) throw new Error('Chrome exposed no page target')

    cdp = await openSocket(page.webSocketDebuggerUrl)
    cdp.on('Runtime.exceptionThrown', (event) => {
      exceptions.push(event.exceptionDetails?.exception?.description ?? event.exceptionDetails?.text ?? 'unknown page exception')
    })
    cdp.on('Log.entryAdded', (event) => { if (event.entry?.level === 'error') exceptions.push(event.entry.text) })
    await cdp.send('Runtime.enable'); await cdp.send('Log.enable'); await cdp.send('Page.enable')
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 720, deviceScaleFactor: 1, mobile: false })
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.__FRIGATE_SOURCE_B64__ = ${JSON.stringify(sourceB64)};`,
    })

    const loaded = cdp.waitFor('Page.loadEventFired')
    await cdp.send('Page.navigate', { url })
    await loaded

    const deadline = Date.now() + DEADLINE_MS
    let result = null
    while (Date.now() < deadline) {
      const value = await evalValue(cdp, `(() => {
        const result = document.getElementById('result');
        return result === null
          ? { status: 'pending', text: document.body.innerText.slice(0, 1200) }
          : { status: result.dataset.status ?? 'pending', text: result.textContent ?? '' };
      })()`)
      result = value
      if (result?.status === 'pass' || result?.status === 'fail' || result?.status === 'skip') break
      await sleep(500)
    }

    if (result?.status !== 'pass') {
      const exit = await Promise.race([exited, sleep(2000).then(() => null)])
      throw new Error([
        `Frigate bake harness did not pass (status: ${result?.status ?? 'timeout'}).`,
        result?.text?.slice(0, 30000) ?? 'No harness result was written.',
        exceptions.length > 0 ? `Page exceptions:\n${exceptions.join('\n')}` : '',
        exit !== null ? `Chrome exited early: ${JSON.stringify(exit)}` : '',
        chromeStderr.join('').slice(-2000),
      ].filter((line) => line.length > 0).join('\n'))
    }

    const parsed = JSON.parse(result.text)
    const captureSummaries = []; const captureWarnings = []
    const hashById = new Map()
    for (const capture of parsed.captures ?? []) {
      const match = /^data:image\/png;base64,(.+)$/s.exec(capture.dataUrl ?? '')
      if (match === null) throw new Error(`Capture ${capture.id}: missing PNG data URL`)
      const png = Buffer.from(match[1], 'base64')
      if (png.length < 8 || png[0] !== 0x89 || png[1] !== 0x50 || png[2] !== 0x4e || png[3] !== 0x47) {
        throw new Error(`Capture ${capture.id}: decoded bytes are not a PNG`)
      }
      const filename = `${capture.id}.png`
      writeFileSync(path.join(EVIDENCE, filename), png)
      const hash = sha256(png); hashById.set(capture.id, hash)
      captureSummaries.push({
        id: capture.id, side: capture.side, view: capture.view, phase: capture.phase, light: capture.light,
        yawDegrees: capture.yawDegrees, tiltDegrees: capture.tiltDegrees, lightDirection: capture.lightDirection,
        candidate: capture.candidate, removedPartIds: capture.removedPartIds ?? [],
        durationMs: capture.durationMs ?? null,
        file: `${EVIDENCE_REL}/${filename}`, sha256: hash, byteLength: png.length,
      })
    }
    for (const side of ['dorsal', 'ventral']) {
      for (const view of ['grazing', 'overhead']) {
        const l = hashById.get(`${side}-${view}-after-left`); const r = hashById.get(`${side}-${view}-after-right`)
        if (l && r && l === r) captureWarnings.push(`${side}-${view}: after renders identical under opposing lights`)
        const bl = hashById.get(`${side}-${view}-before-left`); const al = hashById.get(`${side}-${view}-after-left`)
        if (bl && al && bl === al) captureWarnings.push(`${side}-${view}: after-left identical to before-left`)
      }
    }

    const binarySummaries = {}
    const binaryFiles = { glbBefore: 'frigate-before.glb', glbAfter: 'frigate-after.glb', archiveAfter: 'frigate-baked.lowpoly' }
    for (const [key, filename] of Object.entries(binaryFiles)) {
      const bytes = await retrieveBinary(cdp, key)
      if (bytes === null) { binarySummaries[key] = null; continue }
      writeFileSync(path.join(EVIDENCE, filename), bytes)
      binarySummaries[key] = { file: `${EVIDENCE_REL}/${filename}`, sha256: sha256(bytes), byteLength: bytes.length }
    }

    const measurements = {
      status: 'pass', schema: 'bake-frigate-flow/v1', mode: MODE, projectionDistance: PROJ,
      environment: parsed.environment ?? {}, pageExceptions: exceptions.map((line) => scrub(line)),
      gitHead: gitHead(), sourceFingerprint: sourceFingerprint(),
      stagedSource: { file: `${EVIDENCE_REL}/frigate-source.lowpoly`, sha256: sourceSha256, byteLength: readFileSync(SOURCE_FILE).length },
      checks: parsed.checks ?? [], sourceMeasurement: parsed.sourceMeasurement ?? null,
      summaryRevision: parsed.summaryRevision ?? null, timings: parsed.timings ?? null,
      runs: parsed.runs ?? [], finalRevision: parsed.finalRevision ?? null,
      finalSnapshotCounts: {
        partCount: parsed.finalSnapshot?.partCount ?? null,
        faceCount: parsed.finalSnapshot?.faceCount ?? null,
        texturesWithNormalMap: (parsed.finalSnapshot?.textures ?? []).filter((t) => t.normalKind).map((t) => ({ id: t.id, normalKind: t.normalKind, normalBytes: t.normalBytes })),
      },
      reopenedArchiveCounts: parsed.reopenedArchive ? {
        partCount: parsed.reopenedArchive.partCount, faceCount: parsed.reopenedArchive.faceCount,
        texturesWithNormalMap: (parsed.reopenedArchive.textures ?? []).filter((t) => t.normalKind).map((t) => ({ id: t.id, normalKind: t.normalKind, normalBytes: t.normalBytes })),
      } : null,
      captures: captureSummaries, captureWarnings,
      binaries: binarySummaries,
    }
    writeFileSync(path.join(EVIDENCE, 'measurements.json'), `${scrub(JSON.stringify(measurements, null, 2))}\n`)
    writeFileSync(path.join(EVIDENCE, 'mcp-transcript.json'), `${scrub(JSON.stringify({
      schema: 'bake-frigate-mcp-transcript/v1', mode: MODE, projectionDistance: PROJ,
      note: 'Requests/responses recorded at the liveEditorApi dispatch behind the native MCP bake_surface_normals/render_scene/export_scene tools (same contract, real worker/renderer/exporter in the harness page).',
      transcript: parsed.transcript ?? [],
    }, null, 2))}\n`)

    console.log(`Frigate bake harness passed (mode=${MODE}).`)
    for (const s of captureSummaries) console.log(`  ${s.file} sha256=${s.sha256.slice(0, 16)} bytes=${s.byteLength}`)
    for (const [k, v] of Object.entries(binarySummaries)) if (v) console.log(`  ${k}: ${v.file} bytes=${v.byteLength} sha256=${v.sha256.slice(0, 16)}`)
    if (captureWarnings.length) console.log(`Capture warnings: ${captureWarnings.join('; ')}`)
    console.log(`Measurements: ${EVIDENCE_REL}/measurements.json`)
    console.log(`Transcript: ${EVIDENCE_REL}/mcp-transcript.json`)
  } finally {
    try { cdp?.close() } catch { /* browser may already be gone */ }
    if (chrome !== undefined && chrome.exitCode === null) {
      chrome.kill('SIGTERM')
      await Promise.race([new Promise((resolve) => chrome.once('exit', resolve)), sleep(3000)])
      if (chrome.exitCode === null) chrome.kill('SIGKILL')
    }
    if (server !== undefined) await server.close()
    rmSync(PROFILE_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

function safeJson(text) { try { return JSON.parse(text) } catch { return null } }
void safeJson

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
