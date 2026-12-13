/**
 * Reproducible legacy-versus-flat grain comparison runner (D01,
 * lowpoly-modler-krs.1.1).
 *
 * Follows test/desktop/dom/run-turntable-dialog.mjs conventions: starts the
 * repo Vite server, launches headless Chrome over CDP, waits for the
 * harness page (`lighting-comparison.html`) to report pass/fail/skip, and
 * writes evidence under `evidence/lowpoly-modler-krs.1.1/`.
 *
 * A clean checkout produces, with no live MCP session, no project file and
 * no absolute input path:
 * - one PNG per capture (whole/close x legacy/off at rest, plus
 *   whole-object legacy/off under a moving-part pose),
 * - `measurements.json`: machine-readable per-region CPU measurements
 *   (mean luminance, band variance, measured + analytic projected cell
 *   spacing), SHA-256 of each PNG, SHA-256 fingerprint of the shader/scene
 *   sources frozen for this baseline, and git HEAD when available,
 * - `camera.json`: the fixed cameras, canvas size and pixel ratio.
 *
 * Missing WebGL is reported as `skip` (exit 0, evidence JSON with
 * status "skip"), never as a pass. Legacy grain differences between the
 * solid and mapped halves of the uniformly coloured coplanar pair are
 * asserted as characterisation of current behaviour; they are not a
 * requirement for the future grain mode.
 *
 * D02 adds grain-profile captures on the same fixture (aligned rest
 * lattice; repaint/repack mask-identical; parent-pose motion capture).
 * D03 adds adaptive-pitch captures (slow zoom across two octave boundaries,
 * pan+orbit at three distances, DPR 2, moved sun at fixed camera), each
 * grain capture carrying its measured pitch record.
 * Set LIGHTING_COMPARISON_EVIDENCE to redirect outputs away from the
 * frozen D01 evidence directory.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
// Default stays the frozen D01 evidence dir; D02 runs point
// LIGHTING_COMPARISON_EVIDENCE at its own dir so the baseline is preserved.
const EVIDENCE = path.resolve(
  ROOT,
  process.env.LIGHTING_COMPARISON_EVIDENCE ?? 'evidence/lowpoly-modler-krs.1.1',
)
const EVIDENCE_REL = path.relative(ROOT, EVIDENCE)
const HARNESS = '/test/desktop/dom/lighting-comparison.html'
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

/** Fingerprint of the exact sources whose legacy behaviour is frozen here. */
function sourceFingerprint() {
  const files = [
    'src/viewport/ditheredLighting.ts',
    'src/viewport/sceneObjects.ts',
    'src/viewport/meshGeometry.ts',
    'test/desktop/dom/lighting-comparison.tsx',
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

function regionOf(captures, view, mode, pose, id) {
  return captures
    .find((c) => c.view === view && c.mode === mode && c.pose === pose)
    ?.regions.find((r) => r.id === id)
}

/** Node-side re-verification of the frozen legacy characterisation. */
function verifyCharacterisation(captures) {
  const failures = []
  for (const view of ['whole', 'close']) {
    const legSolid = regionOf(captures, view, 'legacy', 'rest', 'solid')
    const legCoarse = regionOf(captures, view, 'legacy', 'rest', 'mapped-coarse')
    const legFine = regionOf(captures, view, 'legacy', 'rest', 'mapped-fine')
    const offSolid = regionOf(captures, view, 'off', 'rest', 'solid')
    const offCoarse = regionOf(captures, view, 'off', 'rest', 'mapped-coarse')
    if (!legSolid || !legCoarse || !legFine || !offSolid || !offCoarse) {
      failures.push(`${view}: missing coplanar-pair regions`)
      continue
    }
    if (
      legCoarse.transitionSpacingPxX === null ||
      legSolid.transitionSpacingPxX === null ||
      !(legCoarse.transitionSpacingPxX > legSolid.transitionSpacingPxX * 1.8)
    ) {
      failures.push(
        `${view}: legacy grain does NOT differ solid vs mapped-coarse ` +
          `(${legCoarse.transitionSpacingPxX} vs ${legSolid.transitionSpacingPxX} px)`,
      )
    }
    if (Math.abs(offSolid.meanLuminanceBytes - offCoarse.meanLuminanceBytes) > 8) {
      failures.push(`${view}: off reference not uniform across coplanar pair`)
    }
    if (!(legSolid.luminanceStdDevBytes > 5 && legSolid.distinctLuminanceValues >= 2)) {
      failures.push(`${view}: legacy solid panel lacks mixed bands`)
    }
  }
  // D02 grain-profile captures (additive): one rest lattice across the
  // coplanar panels, unchanged by the repaint/repack capture.
  for (const view of ['whole', 'close']) {
    const gSolid = regionOf(captures, view, 'grain', 'rest', 'solid')
    const gCoarse = regionOf(captures, view, 'grain', 'rest', 'mapped-coarse')
    const gFine = regionOf(captures, view, 'grain', 'rest', 'mapped-fine')
    if (!gSolid || !gCoarse || !gFine) {
      failures.push(`${view}: missing D02 grain regions`)
      continue
    }
    const spacings = [
      gSolid.transitionSpacingPxX,
      gCoarse.transitionSpacingPxX,
      gFine.transitionSpacingPxX,
    ]
    if (
      spacings.some((value) => value === null || value <= 0) ||
      Math.max(...spacings) > Math.min(...spacings) * 2
    ) {
      failures.push(
        `${view}: D02 grain spacing NOT aligned solid/coarse/fine (${spacings.join('/')} px)`,
      )
    }
    if (
      Math.abs(gSolid.meanLuminanceBytes - gCoarse.meanLuminanceBytes) > 6 ||
      Math.abs(gSolid.meanLuminanceBytes - gFine.meanLuminanceBytes) > 6
    ) {
      failures.push(
        `${view}: D02 grain means differ across coplanar panels ` +
          `(solid=${gSolid.meanLuminanceBytes} coarse=${gCoarse.meanLuminanceBytes} fine=${gFine.meanLuminanceBytes})`,
      )
    }
  }
  const gRepaintedCoarse = regionOf(captures, 'whole', 'grain-repainted', 'rest', 'mapped-coarse')
  const gCoarseWhole = regionOf(captures, 'whole', 'grain', 'rest', 'mapped-coarse')
  if (!gRepaintedCoarse || !gCoarseWhole) {
    failures.push('whole: missing D02 grain-repainted region')
  } else if (
    Math.abs(gRepaintedCoarse.meanLuminanceBytes - gCoarseWhole.meanLuminanceBytes) > 0.01 ||
    Math.abs(gRepaintedCoarse.luminanceStdDevBytes - gCoarseWhole.luminanceStdDevBytes) > 0.01
  ) {
    failures.push('whole: D02 repaint/repack changed mapped-coarse statistics')
  }
  // D03 adaptive pitch: zoom series + pan/orbit keep readable grain near the
  // nominal 2 logical px target; DPR2 matches DPR1; moved sun keeps pitch.
  const grainCapture = (view) =>
    captures.find((c) => c.view === view && c.mode === 'grain' && c.pose === 'rest')
  const solidOf = (capture) => capture?.regions.find((r) => r.id === 'solid')
  for (let index = 0; index < 7; index += 1) {
    const capture = grainCapture(`zoom-${index}`)
    const solid = solidOf(capture)
    if (!solid || !capture?.grainFrame) {
      failures.push(`zoom-${index}: missing D03 grain capture/pitch data`)
      continue
    }
    if (!(solid.pixelCount > 20 && solid.luminanceStdDevBytes > 2)) {
      failures.push(
        `zoom-${index}: grain not readable (std=${solid.luminanceStdDevBytes} count=${solid.pixelCount})`,
      )
    }
    const { fineCellPx, coarseCellPx } = capture.grainFrame
    if (
      !(fineCellPx >= 1 && fineCellPx <= 2.000001) ||
      !(coarseCellPx >= 2 && coarseCellPx <= 4.000001)
    ) {
      failures.push(
        `zoom-${index}: octave pair does not bracket 2 px (fine=${fineCellPx} coarse=${coarseCellPx})`,
      )
    }
    if (
      solid.transitionSpacingPxX === null ||
      solid.transitionSpacingPxX < fineCellPx * 2.5 ||
      solid.transitionSpacingPxX > coarseCellPx * 5
    ) {
      failures.push(
        `zoom-${index}: measured spacing ${solid.transitionSpacingPxX} px far from level pitches fine=${fineCellPx} coarse=${coarseCellPx}`,
      )
    }
    if (!(capture.grainFrame.fineSpacing > 0) || !(capture.grainFrame.weight >= 0 && capture.grainFrame.weight <= 1)) {
      failures.push(`zoom-${index}: malformed pitch record ${JSON.stringify(capture.grainFrame)}`)
    }
  }
  for (let index = 0; index < 3; index += 1) {
    const solid = solidOf(grainCapture(`panorbit-${index}`))
    if (!solid || !(solid.pixelCount > 20 && solid.luminanceStdDevBytes > 2)) {
      failures.push(`panorbit-${index}: grain not readable under pan+orbit (std=${solid?.luminanceStdDevBytes})`)
    }
  }
  const dpr1 = solidOf(grainCapture('whole'))
  const dpr2 = solidOf(grainCapture('whole-dpr2'))
  if (!dpr1 || !dpr2) {
    failures.push('whole-dpr2: missing DPR capture')
  } else if (
    Math.abs(dpr2.meanLuminanceBytes - dpr1.meanLuminanceBytes) > 8 ||
    dpr2.transitionSpacingPxX === null ||
    dpr1.transitionSpacingPxX === null ||
    dpr2.transitionSpacingPxX < dpr1.transitionSpacingPxX * 0.6 ||
    dpr2.transitionSpacingPxX > dpr1.transitionSpacingPxX * 1.7
  ) {
    failures.push(
      `whole-dpr2: DPR2 pitch differs from DPR1 (means ${dpr2.meanLuminanceBytes}/${dpr1.meanLuminanceBytes}, spacing ${dpr2.transitionSpacingPxX}/${dpr1.transitionSpacingPxX} px)`,
    )
  }
  const moved = grainCapture('whole-light-moved')
  const whole = grainCapture('whole')
  if (!moved?.grainFrame || !whole?.grainFrame) {
    failures.push('whole-light-moved: missing pitch data')
  } else if (
    moved.grainFrame.fineSpacing !== whole.grainFrame.fineSpacing ||
    moved.grainFrame.weight !== whole.grainFrame.weight ||
    moved.grainFrame.centreFineCell?.join(',') !== whole.grainFrame.centreFineCell?.join(',')
  ) {
    failures.push('whole-light-moved: pitch changed when the sun moved at fixed camera')
  }
  return failures
}

/**
 * D04 parity record (additive): one posed frame across editor, turntable,
 * MCP, sheet and GIF-input paths. Verifies the in-page interior metrics
 * node-side and writes the bundle images/crops/mask-diff PNGs.
 */
function verifyAndWriteParity(parity) {
  const failures = []
  if (!parity || typeof parity !== 'object') {
    return { failures: ['D04 parity: missing parity record'], files: [] }
  }
  const expectedDims = {
    editor: [400, 300],
    turntable: [400, 300],
    mcp: [400, 300],
    sheet: [800, 300],
    gifInput: [256, 256],
    gifEditor: [256, 256],
  }
  for (const [name, dims] of Object.entries(expectedDims)) {
    const got = parity.dimensions?.[name]
    if (!got || got[0] !== dims[0] || got[1] !== dims[1]) {
      failures.push(`D04 parity ${name}: dimensions ${JSON.stringify(got)} != ${dims.join('x')}`)
    }
  }
  for (const [name, metric] of Object.entries(parity.metrics ?? {})) {
    if (
      !(metric.sampledInteriorPixels > 1000) ||
      metric.maxChannelDiff > 2 ||
      metric.mismatchesOver2 !== 0
    ) {
      failures.push(
        `D04 parity ${name}: interior mismatch ` +
          `(sampled=${metric.sampledInteriorPixels} maxDiff=${metric.maxChannelDiff} mismatches=${metric.mismatchesOver2})`,
      )
    }
  }
  if (parity.sheetLayoutColumnsIdentical !== true) {
    failures.push('D04 parity: sheet layout changed a cell')
  }
  const files = []
  const writePng = (label, dataUrl) => {
    const match = /^data:image\/png;base64,(.+)$/s.exec(dataUrl ?? '')
    if (match === null) {
      failures.push(`D04 parity ${label}: missing PNG data URL`)
      return
    }
    const png = Buffer.from(match[1], 'base64')
    if (png.length < 8 || png[0] !== 0x89 || png[1] !== 0x50 || png[2] !== 0x4e || png[3] !== 0x47) {
      failures.push(`D04 parity ${label}: decoded bytes are not a PNG`)
      return
    }
    const filename = `parity-${label}.png`
    writeFileSync(path.join(EVIDENCE, filename), png)
    files.push({
      label,
      file: `${EVIDENCE_REL}/${filename}`,
      sha256: sha256(png),
      byteLength: png.length,
    })
  }
  for (const [name, dataUrl] of Object.entries(parity.images ?? {})) {
    writePng(name, dataUrl)
  }
  for (const [name, dataUrl] of Object.entries(parity.crops ?? {})) {
    writePng(`crop-${name}`, dataUrl)
  }
  writePng('mask-diff-mcp-vs-editor', parity.maskDiff)
  return { failures, files }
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
          gitHead: gitHead(),
          sourceFingerprint: sourceFingerprint(),
          pageExceptions: exceptions,
        }, null, 2)}\n`,
      )
      console.log('SKIP lighting-comparison: WebGL unavailable in this environment (not a pass).')
      console.log(`Evidence: ${EVIDENCE_REL}/measurements.json`)
      return
    }

    if (result?.status !== 'pass') {
      const exit = await Promise.race([exited, sleep(2000).then(() => null)])
      throw new Error(
        [
          `Lighting comparison harness did not pass (status: ${result?.status ?? 'timeout'}).`,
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
    const failures = verifyCharacterisation(captures)
    if (failures.length > 0) {
      throw new Error(
        `Lighting comparison characterisation failed:\n${failures.join('\n')}`,
      )
    }
    const parity = verifyAndWriteParity(parsed.parity)
    if (parity.failures.length > 0) {
      throw new Error(
        `Lighting comparison D04 parity failed:\n${parity.failures.join('\n')}`,
      )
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
        view: capture.view,
        mode: capture.mode,
        pose: capture.pose,
        file: `${EVIDENCE_REL}/${filename}`,
        sha256: sha256(png),
        byteLength: png.length,
        width: capture.width,
        height: capture.height,
        pixelRatio: capture.pixelRatio,
        regions: capture.regions,
        ...(capture.grainFrame ? { grainFrame: capture.grainFrame } : {}),
      })
    }

    const cameras = {
      whole: { position: [5.2, 3.2, 10.5], target: [-0.4, -0.1, 0], fovDegrees: 42 },
      close: { position: [-1.0, 1.3, 5.0], target: [-2.6, 0, 0.12], fovDegrees: 42 },
      width: 800,
      height: 600,
      pixelRatio: 1,
      antialias: false,
    }
    writeFileSync(
      path.join(EVIDENCE, 'camera.json'),
      `${JSON.stringify(cameras, null, 2)}\n`,
    )

    const measurements = {
      status: 'pass',
      schema: 'lighting-comparison/v1',
      capturedAtNote: 'deterministic fixture; no timestamps affect rendering',
      environment: parsed.environment ?? {},
      pageExceptions: exceptions,
      gitHead: gitHead(),
      baselineNote:
        'Frozen legacy baseline at gitHead/sourceFingerprint. L01 and later ' +
        'leaves compare against these measurements; legacy differences are ' +
        'characterisation, not a new-mode requirement. D02 grain-profile ' +
        'captures (mode grain / grain-repainted) are additive on the same ' +
        'fixture; legacy/off captures are unchanged. D03 captures add the ' +
        'adaptive-pitch zoom series, pan/orbit views, DPR2 and moved-sun ' +
        'views with per-capture grainFrame pitch records. D04 parity ' +
        '(parity-editor/turntable/mcp/sheet/gif-input PNGs, solid-panel ' +
        'crops, mask-diff and interior metrics) is additive on the same ' +
        'fixture; legacy/off/grain captures are unchanged.',
      sourceFingerprint: sourceFingerprint(),
      cameras,
      checks: parsed.checks ?? [],
      captures: captureSummaries,
      parity: {
        width: parsed.parity?.width,
        height: parsed.parity?.height,
        posedFrame: parsed.parity?.posedFrame,
        clipId: parsed.parity?.clipId,
        directionSpace: parsed.parity?.directionSpace,
        antialias: parsed.parity?.antialias,
        glow: parsed.parity?.glow,
        dimensions: parsed.parity?.dimensions,
        metrics: parsed.parity?.metrics,
        sheetLayoutColumnsIdentical: parsed.parity?.sheetLayoutColumnsIdentical,
        files: parity.files,
        note: parsed.parity?.gifMetricNote,
      },
    }
    writeFileSync(
      path.join(EVIDENCE, 'measurements.json'),
      `${JSON.stringify(measurements, null, 2)}\n`,
    )

    console.log('Lighting comparison harness passed.')
    console.log('Images:')
    for (const summary of captureSummaries) {
      console.log(`  ${summary.file} sha256=${summary.sha256.slice(0, 16)} bytes=${summary.byteLength}`)
    }
    console.log(`Measurements: ${EVIDENCE_REL}/measurements.json`)
    console.log(`Camera: ${EVIDENCE_REL}/camera.json`)
    for (const view of ['whole', 'close']) {
      const solid = regionOf(captures, view, 'legacy', 'rest', 'solid')
      const coarse = regionOf(captures, view, 'legacy', 'rest', 'mapped-coarse')
      const fine = regionOf(captures, view, 'legacy', 'rest', 'mapped-fine')
      console.log(
        `${view} legacy transition spacing px: solid=${solid?.transitionSpacingPxX} ` +
          `mapped-coarse=${coarse?.transitionSpacingPxX} mapped-fine=${fine?.transitionSpacingPxX}; ` +
          `analytic cell px: solid=${solid?.analyticCellSpacingPx.x} ` +
          `coarse=${coarse?.analyticCellSpacingPx.x} fine=${fine?.analyticCellSpacingPx.x}`,
      )
      const gSolid = regionOf(captures, view, 'grain', 'rest', 'solid')
      const gCoarse = regionOf(captures, view, 'grain', 'rest', 'mapped-coarse')
      const gFine = regionOf(captures, view, 'grain', 'rest', 'mapped-fine')
      console.log(
        `${view} D02 grain transition spacing px: solid=${gSolid?.transitionSpacingPxX} ` +
          `mapped-coarse=${gCoarse?.transitionSpacingPxX} mapped-fine=${gFine?.transitionSpacingPxX}; ` +
          `means=${gSolid?.meanLuminanceBytes}/${gCoarse?.meanLuminanceBytes}/${gFine?.meanLuminanceBytes}`,
      )
    }
    for (const file of parity.files) {
      console.log(`  ${file.file} sha256=${file.sha256.slice(0, 16)} bytes=${file.byteLength}`)
    }
    for (const [name, metric] of Object.entries(parsed.parity?.metrics ?? {})) {
      console.log(
        `D04 parity ${name}: sampled=${metric.sampledInteriorPixels} maxDiff=${metric.maxChannelDiff} mismatches=${metric.mismatchesOver2}`,
      )
    }
    for (let index = 0; index < 7; index += 1) {
      const capture = captures.find((c) => c.view === `zoom-${index}` && c.mode === 'grain')
      const solid = capture?.regions.find((r) => r.id === 'solid')
      console.log(
        `zoom-${index} D03 depth=${capture?.grainFrame?.viewDepth} spacing=${solid?.transitionSpacingPxX}px ` +
          `nominal blended=${capture?.grainFrame?.blendedCellPx}px (fine=${capture?.grainFrame?.fineCellPx} coarse=${capture?.grainFrame?.coarseCellPx} w=${capture?.grainFrame?.weight}) ` +
          `centreFineCell=${capture?.grainFrame?.centreFineCell?.join(',')}`,
      )
    }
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
    rmSync(PROFILE_DIR, { recursive: true, force: true })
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
