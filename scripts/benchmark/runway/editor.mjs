// Only used with a newly launched, disposable WebDriver session.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { readFileSync } from 'node:fs'
import {
  buildIdentity, diagnosticSnapshotOverhead, diagnosticsOverhead,
  playbackSample, summarizeDiagnosticTrace, windowMs,
} from './metrics.mjs'

export async function measureEditor(browser, host, archive, reviewQuery, extras = {}) {
  const wait = (fn, timeoutMsg) => browser.waitUntil(() => browser.execute(fn), {
    timeout: 30000, interval: 150, timeoutMsg,
  })
  const click = selector => browser.execute(s => {
    const element = document.querySelector(s)
    if (!element || element.disabled) throw Error('Control unavailable: ' + s)
    element.click()
  }, selector)
  const play = '[data-animation-play]'
  await wait(() => !!window.lowpolyEditorApi && !!document.querySelector('[data-project-file-input]'),
    'Editor failed to mount')
  await browser.execute(encoded => {
    const data = new DataTransfer()
    const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0))
    data.items.add(new File([bytes], 'runway.lowpoly', { type: 'application/zip' }))
    const input = document.querySelector('[data-project-file-input]')
    input.files = data.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }, archive)
  await wait(() => document.querySelector('.app')?.dataset.partCount === '305',
    'Synthetic project did not load')
  await click('[data-workspace-tab="animate"]')
  await wait(() => document.querySelector('[data-animation-clip-picker]')?.value === 'probe' &&
    document.querySelectorAll('[data-animation-key-frame]').length === 2327,
    'Expected all 2,327 model and camera keys in Animate')
  const info = await browser.execute(() => {
    const api = window.lowpolyEditorApi
    const revision = api.inspect().revision
    if (!api.cameraView({ baseRevision: revision, cameraId: 'front' }).ok) throw Error('Camera recall failed')
    return { revision, userAgent: navigator.userAgent, width: innerWidth, height: innerHeight }
  })
  const diagnosticsEnabled = process.env.MODLER_PERF_DIAGNOSTICS === '1'
  // B1: report the recorder's real state; fail when requested but the
  // launched page did not enable it (bare URL / missing query param).
  let recorderSnapshot = null
  if (diagnosticsEnabled) {
    recorderSnapshot = await browser.execute(() =>
      window.__lowpolyL5j1ViewportDebug?.playbackDiagnostics?.() ?? null)
    assert(recorderSnapshot?.enabled === true,
      'MODLER_PERF_DIAGNOSTICS=1 but playback recorder is disabled in-page (missing ?runwayDiagnostics=1)')
  }
  const captureIdentity = mode => browser.execute((modeValue, dirtyChanges, fixture) => ({
    dirtyChanges: dirtyChanges ?? 'unknown-not-injected-by-host',
    browserOrWebview: navigator.userAgent,
    userAgent: navigator.userAgent,
    viewport: { width: innerWidth, height: innerHeight },
    dpr: devicePixelRatio,
    display: modeValue,
    selectionPartCount: document.querySelector('.app')?.dataset.partCount ?? null,
    overlays: {
      meshMode: document.querySelector('[data-viewport-display-strip]')?.dataset.meshMode ?? null,
      modelDisplayMode: document.querySelector('[data-model-display-mode]')?.dataset.modelDisplayMode ?? null,
    },
    timeline: document.querySelector('[data-animation-scrub]')?.value ?? null,
    fixture,
  }), mode, extras.dirtyChanges ?? null, extras.fixture ?? 'runway-synthetic-305')
  const report = {
    host, ...info, modes: {}, reviews: [],
    diagnostics: { enabled: recorderSnapshot?.enabled ?? false, requested: diagnosticsEnabled },
  }
  // G1 GPU-timer support probe (disposable session only): async
  // EXT_disjoint_timer_query_webgl2 sample around a 1x1 clear on the app's own
  // context. Polls QUERY_RESULT_AVAILABLE across RAFs; never finish()/readback
  // blocking. This proves support only — it is NOT a fixture GPU duration.
  report.gpuTimerProbe = await browser.execute(async () => {
    try {
      const canvas = document.querySelector('canvas[aria-label="3D viewport"]')
      if (!canvas) return { supported: false, reason: 'no viewport canvas', probeElapsedMs: null }
      const gl = canvas.getContext('webgl2')
      if (!gl) return { supported: false, reason: 'app context is not webgl2', probeElapsedMs: null }
      const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2')
      if (!ext) return { supported: false, reason: 'EXT_disjoint_timer_query_webgl2 unavailable', probeElapsedMs: null }
      const query = gl.createQuery()
      const prevScissor = gl.isEnabled(gl.SCISSOR_TEST)
      const prevScissorBox = Array.from(gl.getParameter(gl.SCISSOR_BOX))
      const prevClear = gl.getParameter(gl.COLOR_CLEAR_VALUE)
      gl.enable(gl.SCISSOR_TEST)
      gl.scissor(0, 0, 1, 1)
      gl.beginQuery(ext.TIME_ELAPSED_EXT, query)
      gl.clearColor(0, 0, 0, 1)
      gl.clear(gl.COLOR_BUFFER_BIT)
      gl.endQuery(ext.TIME_ELAPSED_EXT)
      gl.scissor(...prevScissorBox)
      if (prevScissor) gl.enable(gl.SCISSOR_TEST); else gl.disable(gl.SCISSOR_TEST)
      gl.clearColor(...prevClear)
      const deadline = performance.now() + 2000
      let available = false
      while (performance.now() < deadline) {
        if (gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) { available = true; break }
        await new Promise(resolve => requestAnimationFrame(resolve))
      }
      const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT)
      const elapsedNs = available ? gl.getQueryParameter(query, gl.QUERY_RESULT) : null
      gl.deleteQuery(query)
      return {
        supported: true, resultAvailable: available, disjoint,
        // A disjoint occurrence invalidates the sample; never report its elapsed.
        probeElapsedMs: available && !disjoint && typeof elapsedNs === 'number' ? elapsedNs / 1e6 : null,
        renderer: gl.getParameter(gl.RENDERER), version: gl.getParameter(gl.VERSION),
      }
    } catch (e) {
      return { supported: false, reason: String(e?.message ?? e), probeElapsedMs: null }
    }
  })
  const stats = () => browser.execute(ms => window.lowpolyEditorApi.inspectDetails({
    kind: 'viewport-stats', playbackWindowMs: ms,
  }), windowMs)
  for (const mode of ['solid', 'solid-wireframe', 'wireframe']) {
    await click('[data-viewport-display-mode-trigger]')
    await wait(() => !!document.querySelector('[data-viewport-display-mode-menu]'), 'Display menu unavailable')
    await click('[data-viewport-display-mode-option="' + mode + '"]')
    await browser.waitUntil(() => browser.execute(expected =>
      document.querySelector('[data-viewport-display-strip]')?.dataset.meshMode === expected &&
      document.querySelector('[data-model-display-mode]')?.dataset.modelDisplayMode === expected, mode))
    // Restart each mode at the same authored frame and flush old receipts.
    await browser.execute(() => {
      const input = document.querySelector('[data-animation-scrub]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '0')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await wait(() => document.querySelector('[data-animation-scrub]')?.value === '0', 'Scrub failed')
    // Long-task observer spans the whole playback window for this mode.
    if (diagnosticsEnabled) {
      await browser.execute(() => {
        window.__runwayLongTasks = []
        try {
          window.__runwayLongTaskObserver = new PerformanceObserver(list => {
            for (const e of list.getEntries()) window.__runwayLongTasks.push(e.duration)
          })
          window.__runwayLongTaskObserver.observe({ entryTypes: ['longtask'] })
          window.__runwayLongTaskSupported = true
        } catch { window.__runwayLongTaskSupported = false }
      })
    }
    await click(play)
    try {
      await wait(() => document.querySelector('[data-animation-play]')?.getAttribute('aria-pressed') === 'true',
        'Play did not start')
      await delay(1200)
      const initial = await stats()
      let frame = initial.receipt?.frame
      const samples = []
      for (let i = 0; i < 3; i++) {
        await delay(windowMs + 100)
        const current = await stats()
        samples.push(playbackSample(current, frame))
        assert.equal(current.revision, info.revision)
        assert.equal(current.generation, initial.generation)
        assert.deepEqual(current.receipt.viewport, initial.receipt.viewport)
        frame = current.receipt.frame
      }
      let diagnosticSummary = null
      let longTasks = { supported: false, count: null, maxMs: null }
      let modeIdentity = null
      if (diagnosticsEnabled) {
        const trace = await browser.execute(() =>
          window.__lowpolyL5j1ViewportDebug?.playbackDiagnostics?.() ?? null)
        assert(trace?.enabled === true, 'Playback recorder disabled during ' + mode + ' window')
        diagnosticSummary = summarizeDiagnosticTrace(trace)
        recorderSnapshot = trace
        longTasks = await browser.execute(() => {
          try {
            window.__runwayLongTaskObserver?.disconnect()
            const entries = window.__runwayLongTasks ?? []
            return window.__runwayLongTaskSupported
              ? { supported: true, count: entries.length,
                  maxMs: entries.length ? Math.max(...entries) : null }
              : { supported: false, count: null, maxMs: null }
          } catch { return { supported: false, count: null, maxMs: null } }
        })
        modeIdentity = buildIdentity({ ...(await captureIdentity(mode)), host })
      }
      // Time a local control event to the first observed paused UI state.
      // No driver polling/transport delay is included.
      const pauseMs = await browser.execute(async () => {
        const button = document.querySelector('[data-animation-play]')
        const start = performance.now()
        button.click()
        while (button.getAttribute('aria-pressed') !== 'false') {
          if (performance.now() - start > 5000) throw Error('Pause timed out')
          await new Promise(resolve => requestAnimationFrame(resolve))
        }
        return performance.now() - start
      })
      const hz = samples.map(s => s.completedFrameHz).sort((a, b) => a - b)[1]
      report.modes[mode] = {
        viewport: initial.receipt.viewport, camera: initial.receipt.camera,
        medianCompletedHz: hz, reached24Hz: hz >= 24, pauseMs, samples,
        // G1: last completed frame's renderer counters (info.reset() runs
        // before each render) plus DocumentScene batching snapshot.
        g1: await browser.execute(() => {
          const dbg = window.__lowpolyL5j1ViewportDebug
          return {
            rendererInfo: dbg?.rendererInfo?.() ?? null,
            renderBatching: dbg?.renderBatching?.() ?? null,
          }
        }),
        ...(diagnosticsEnabled ? { diagnostics: diagnosticSummary, longTasks, buildIdentity: modeIdentity } : {}),
      }
    } finally {
      if (await browser.execute(() =>
        document.querySelector('[data-animation-play]')?.getAttribute('aria-pressed') === 'true')) {
        await click(play)
      }
    }
  }
  if (diagnosticsEnabled) {
    // B6: real off-path snapshot — toggle the recorder off in the disposable
    // session, trigger marks via a camera recall redraw, read, toggle back.
    const disabledSnapshot = await browser.execute(async () => {
      const api = window.__lowpolyL5j1ViewportDebug
      const raf = () => new Promise(r => requestAnimationFrame(r))
      api?.setPlaybackDiagnosticsEnabled?.(false)
      try {
        try { window.lowpolyEditorApi.cameraView({ baseRevision: window.lowpolyEditorApi.inspect().revision, cameraId: 'front' }) } catch { /* marks from prior paths still counted */ }
        // Let a frame actually flush so request/publish marks are attempted
        // against the disabled recorder before reading its snapshot.
        await raf(); await raf()
        return api?.playbackDiagnostics?.() ?? null
      } finally {
        api?.setPlaybackDiagnosticsEnabled?.(true)
      }
    })
    try {
      report.diagnostics.overhead = diagnosticSnapshotOverhead(disabledSnapshot, recorderSnapshot)
    } catch (e) {
      report.diagnostics.overhead = { unavailable: true, reason: String(e?.message ?? e) }
    }
    // Optional two-run bound: MODLER_PERF_BASELINE_REPORT=<off-run.json>
    if (process.env.MODLER_PERF_BASELINE_REPORT) {
      try {
        const baseline = JSON.parse(readFileSync(process.env.MODLER_PERF_BASELINE_REPORT, 'utf8'))
        const medianOf = r => {
          const vals = (r?.modes?.solid?.samples ?? []).map(s => s.medianIntervalMs).filter(Number.isFinite)
          return vals.length ? vals.sort((a, b) => a - b)[Math.floor(vals.length / 2)] : null
        }
        const baseMedian = medianOf(baseline); const onMedian = medianOf(report)
        if (baseMedian !== null && onMedian !== null) {
          report.diagnostics.twoRunOverhead = diagnosticsOverhead(
            { completedCount: baseline.modes.solid.samples.length, medianMs: baseMedian },
            { completedCount: report.modes.solid.samples.length, medianMs: onMedian },
          )
        }
      } catch (e) {
        report.diagnostics.twoRunOverhead = { unavailable: true, reason: String(e?.message ?? e) }
      }
    }
  }
  for (let i = 0; i < 3; i++) {
    const sample = await browser.execute(async query => {
      const start = performance.now()
      const result = window.lowpolyEditorApi.inspectDetailsAsync(query)
      const callerMs = performance.now() - start
      const { status, automatic, revision } = await result
      return { callerMs, totalMs: performance.now() - start, revision, status,
        partial: automatic.partial, frames: automatic.sampledFrameCount, pairs: automatic.pairs.length }
    }, reviewQuery)
    assert.equal(sample.status, 'complete')
    assert.equal(sample.revision, info.revision)
    assert(!sample.partial && sample.frames === 97 && sample.pairs > 0)
    report.reviews.push(sample)
  }
  const json = JSON.stringify(report, null, 2)
  if (process.env.MODLER_PERF_OUT) writeFileSync(process.env.MODLER_PERF_OUT, json + '\n', { flag: 'wx' })
  console.log(json)
  return report
}
