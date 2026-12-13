/**
 * Reproducible mixed-scale MCP lighting recipe replay runner (M03,
 * lowpoly-modler-krs.4.3).
 *
 * Follows test/desktop/dom/lighting-comparison.mjs conventions: starts the
 * repo Vite server, launches headless Chrome over CDP, waits for the
 * harness page (`lighting-recipe.html`) to report pass/fail/skip, verifies
 * the recipe invariants node-side from the returned lighting snapshots,
 * and writes evidence under `evidence/lowpoly-modler-krs.4.3/`:
 *
 * - `before.png` / `after.png` / `reopened.png` — fixed-camera MCP renders
 *   pinned to the inspected revision at each stage,
 * - `editor-after.png` — guide-free matched editor capture (standalone
 *   DocumentScene at the same explicit camera),
 * - `fixture.lowpoly` — native snapshot archive from `snapshotProject`,
 * - `transcript.json` — the page's ordered command transcript (inspect /
 *   stale / invalid / apply / renders / snapshot / reopen),
 * - `measurements.json` — hashes, lighting snapshots, pixel stats, checks,
 *   git HEAD and honest skip records.
 *
 * The page drives the same in-process `LiveEditorApi` handlers the desktop
 * MCP tools forward to; no live packaged-app socket is opened. That leg is
 * recorded as `skip-live-socket` in measurements.json, never as a pass.
 * Missing WebGL in the page reports `skip` (exit 0), never a pass.
 *
 * Set LIGHTING_RECIPE_EVIDENCE to redirect outputs.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const EVIDENCE = path.resolve(
  ROOT,
  process.env.LIGHTING_RECIPE_EVIDENCE ?? 'evidence/lowpoly-modler-krs.4.3',
)
const EVIDENCE_REL = path.relative(ROOT, EVIDENCE)
const HARNESS = '/test/desktop/dom/lighting-recipe.html'
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PROFILE_DIR = path.join(EVIDENCE, 'chrome-profile')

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
    'src/scripting/liveEditorApi.ts',
    'src/scripting/editDsl.ts',
    'src/scripting/sceneRender.ts',
    'src/editor/document.ts',
    'src/storage/projectArchive.ts',
    'test/desktop/dom/lighting-recipe.tsx',
    'test/desktop/dom/lighting-recipe.mjs',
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

function jsonEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** Node-side re-verification of the recipe invariants from the snapshots. */
function verifyRecipe(parsed) {
  const failures = []
  const { lighting, renders, pixels, snapshot } = parsed ?? {}
  if (!lighting?.before || !lighting?.after || !lighting?.reopened) {
    return ['missing lighting snapshots']
  }
  const beforePoints = lighting.before.authored?.pointLights ?? []
  const afterPoints = lighting.after.authored?.pointLights ?? []
  const reopenedPoints = lighting.reopened.authored?.pointLights ?? []
  if (beforePoints.length !== 2 || afterPoints.length !== 2) {
    failures.push('expected exactly two point lights before/after')
  }
  if (!jsonEqual(afterPoints[0], beforePoints[0])) {
    failures.push('sibling point record changed across the edit')
  }
  if (!jsonEqual(reopenedPoints, afterPoints)) {
    failures.push('reopened point lights differ from after-edit point lights')
  }
  if (!jsonEqual(lighting.reopened.authored, lighting.after.authored)) {
    failures.push('reopened authored lighting differs from after-edit authored lighting')
  }
  if (!jsonEqual(renders?.after?.fixedCamera, renders?.before?.fixedCamera)) {
    failures.push('fixed camera changed between before/after renders')
  }
  if (!jsonEqual(renders?.reopened?.fixedCamera, renders?.after?.fixedCamera)) {
    failures.push('fixed camera changed across reopen')
  }
  if (!(pixels?.beforeAfter?.changedFraction > 0.005)) {
    failures.push(`before/after PNGs too similar (${JSON.stringify(pixels?.beforeAfter)})`)
  }
  if (pixels?.afterReopened?.maxDiff !== 0) {
    failures.push(`after/reopened PNGs differ (${JSON.stringify(pixels?.afterReopened)})`)
  }
  if (!(pixels?.editorMatch?.objectPixels > 1000) || pixels?.editorMatch?.maxDiff > 2) {
    failures.push(`editor match failed (${JSON.stringify(pixels?.editorMatch)})`)
  }
  if (!snapshot?.bytesBase64 || !(snapshot.byteLength > 0)) {
    failures.push('snapshot archive missing')
  }
  const steps = (parsed.transcript ?? []).map((entry) => entry.step)
  for (const required of [
    'inspect-before',
    'render-before',
    'stale-batch',
    'invalid-batch',
    'inspect-after-rejections',
    'apply-edit',
    'inspect-after',
    'render-after',
    'editor-capture',
    'snapshot',
    'inspect-reopened',
    'render-reopened',
  ]) {
    if (!steps.includes(required)) failures.push(`transcript missing step ${required}`)
  }
  return failures
}

function decodePngBase64(base64, label) {
  const png = Buffer.from(base64 ?? '', 'base64')
  if (
    png.length < 8 ||
    png[0] !== 0x89 ||
    png[1] !== 0x50 ||
    png[2] !== 0x4e ||
    png[3] !== 0x47
  ) {
    throw new Error(`${label}: decoded bytes are not a PNG`)
  }
  return png
}

async function main() {
  if (!existsSync(CHROME)) {
    throw new Error(`Chrome not found at ${CHROME}. Set CHROME_PATH to an installed Chrome.`)
  }

  mkdirSync(EVIDENCE, { recursive: true })
  rmSync(PROFILE_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })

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
        // No --disable-gpu: WebGL must be attempted (SwiftShader fallback).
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
      height: 768,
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
          liveSocket: 'skip-live-socket',
          gitHead: gitHead(),
          sourceFingerprint: sourceFingerprint(),
          pageExceptions: exceptions,
        }, null, 2)}\n`,
      )
      console.log('SKIP lighting-recipe: WebGL unavailable in this environment (not a pass).')
      console.log(`Evidence: ${EVIDENCE_REL}/measurements.json`)
      return
    }

    if (result?.status !== 'pass') {
      const exit = await Promise.race([exited, sleep(2000).then(() => null)])
      throw new Error(
        [
          `Lighting recipe harness did not pass (status: ${result?.status ?? 'timeout'}).`,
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
    const failures = verifyRecipe(parsed)
    if (failures.length > 0) {
      throw new Error(`Lighting recipe node-side verification failed:\n${failures.join('\n')}`)
    }

    const files = []
    const writePng = (filename, bytes) => {
      writeFileSync(path.join(EVIDENCE, filename), bytes)
      files.push({
        file: `${EVIDENCE_REL}/${filename}`,
        sha256: sha256(bytes),
        byteLength: bytes.length,
      })
    }
    writePng('before.png', decodePngBase64(parsed.renders.before.png, 'before'))
    writePng('after.png', decodePngBase64(parsed.renders.after.png, 'after'))
    writePng('reopened.png', decodePngBase64(parsed.renders.reopened.png, 'reopened'))
    const editorMatch = /^data:image\/png;base64,(.+)$/s.exec(
      parsed.renders.editorPngDataUrl ?? '',
    )
    if (editorMatch === null) throw new Error('editor capture: missing PNG data URL')
    writePng('editor-after.png', Buffer.from(editorMatch[1], 'base64'))

    const archive = Buffer.from(parsed.snapshot.bytesBase64, 'base64')
    if (archive.length !== parsed.snapshot.byteLength) {
      throw new Error(`snapshot archive byte length mismatch (${archive.length} vs ${parsed.snapshot.byteLength})`)
    }
    writeFileSync(path.join(EVIDENCE, 'fixture.lowpoly'), archive)
    files.push({
      file: `${EVIDENCE_REL}/fixture.lowpoly`,
      sha256: sha256(archive),
      byteLength: archive.length,
    })

    writeFileSync(
      path.join(EVIDENCE, 'transcript.json'),
      `${JSON.stringify({
        status: 'pass',
        discoveredIds: parsed.discoveredIds ?? [],
        steps: parsed.transcript ?? [],
      }, null, 2)}\n`,
    )

    const measurements = {
      status: 'pass',
      schema: 'lighting-recipe/v1',
      capturedAtNote: 'deterministic fixture; no timestamps affect rendering',
      gitHead: gitHead(),
      sourceFingerprint: sourceFingerprint(),
      pageExceptions: exceptions,
      checks: parsed.checks ?? [],
      discoveredIds: parsed.discoveredIds ?? [],
      lighting: parsed.lighting,
      pixels: parsed.pixels,
      snapshot: {
        filename: parsed.snapshot.filename,
        byteLength: parsed.snapshot.byteLength,
        sha256: sha256(archive),
      },
      files,
      skips: {
        liveSocket:
          'skip-live-socket: replay drives the in-process LiveEditorApi handlers MCP forwards to; the packaged-app socket was not driven in this run',
        recoveredVessel:
          'skip: optional disposable-copy vessel run not performed; recipe is demonstrated on the locally rebuilt mixed-scale fixture',
      },
    }
    writeFileSync(
      path.join(EVIDENCE, 'measurements.json'),
      `${JSON.stringify(measurements, null, 2)}\n`,
    )

    console.log('Lighting recipe replay passed.')
    for (const file of files) {
      console.log(`  ${file.file} sha256=${file.sha256.slice(0, 16)} bytes=${file.byteLength}`)
    }
    console.log(`Transcript: ${EVIDENCE_REL}/transcript.json`)
    console.log(`Measurements: ${EVIDENCE_REL}/measurements.json`)
    console.log(
      `pixels beforeAfter changed=${parsed.pixels?.beforeAfter?.changedFraction} ` +
        `meanAbsDiff=${parsed.pixels?.beforeAfter?.meanAbsDiff}; ` +
        `afterReopened maxDiff=${parsed.pixels?.afterReopened?.maxDiff}; ` +
        `editorMatch objectPixels=${parsed.pixels?.editorMatch?.objectPixels} maxDiff=${parsed.pixels?.editorMatch?.maxDiff}`,
    )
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
    rmSync(PROFILE_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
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
