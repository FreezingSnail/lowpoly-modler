// Only used with a newly launched, disposable WebDriver session.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { playbackSample, windowMs } from './metrics.mjs'

export async function measureEditor(browser, host, archive, reviewQuery) {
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
  const report = { host, ...info, modes: {}, reviews: [] }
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
      }
    } finally {
      if (await browser.execute(() =>
        document.querySelector('[data-animation-play]')?.getAttribute('aria-pressed') === 'true')) {
        await click(play)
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
