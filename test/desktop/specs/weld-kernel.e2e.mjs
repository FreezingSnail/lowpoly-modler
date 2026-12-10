/**
 * Packaged Weld worker check for lowpoly-modler-adg.6.
 *
 * Gated by LOWPOLY_WELD_E2E=1 because it launches the packaged Tauri app
 * (`npm run desktop:test:build` first). Inside the packaged WKWebView —
 * under the real Tauri CSP and custom asset protocol — it starts the
 * locally bundled Weld worker chunk from `dist/assets`, unions two
 * overlapping boxes, and asserts the attributable result. No network is
 * involved: worker and WASM are same-origin packaged assets.
 */
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '..',
  '..',
  '..',
)
const EVIDENCE = path.join(ROOT, 'evidence', 'lowpoly-modler-adg.6')
const RUN = process.env.LOWPOLY_WELD_E2E === '1'
const describeOrSkip = RUN ? describe : describe.skip

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(fn, { timeout = 60000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    await sleep(200)
  }
  throw new Error(`timeout waiting for ${label}${last ? `: ${last.message}` : ''}`)
}

function distWorkerAsset() {
  const assetsDir = path.join(ROOT, 'dist', 'assets')
  const worker = readdirSync(assetsDir).find((f) =>
    /^weldKernel\.worker-.*\.js$/u.test(f),
  )
  const wasm = readdirSync(assetsDir).find((f) => /^manifold-.*\.wasm$/u.test(f))
  if (worker === undefined || wasm === undefined) {
    throw new Error('dist is missing Weld assets; run npm run build first')
  }
  return { worker, wasm }
}

describeOrSkip('packaged weld kernel worker', () => {
  it('loads the bundled worker and WASM offline and unions two boxes', async () => {
    mkdirSync(EVIDENCE, { recursive: true })
    const { worker, wasm } = distWorkerAsset()
    const report = { worker, wasm }

    await waitFor(async () => (await $('.app')).isExisting(), {
      label: 'editor app root',
    })

    await browser.execute((workerFile) => {
      const box = (min, size, partId) => {
        const [x0, y0, z0] = min
        const x1 = x0 + size[0]
        const y1 = y0 + size[1]
        const z1 = z0 + size[2]
        return {
          partId,
          positions: new Float64Array([
            x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0,
            x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1,
          ]),
          triangleIndices: new Uint32Array([
            0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4,
            3, 7, 6, 3, 6, 2, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5,
          ]),
        }
      }
      window.__weldDone = false
      window.__weldReport = null
      try {
        const instance = new Worker(`/assets/${workerFile}`, {
          type: 'module',
        })
        const timer = setTimeout(() => {
          window.__weldReport = { ok: false, stage: 'timeout' }
          window.__weldDone = true
          instance.terminate()
        }, 90000)
        instance.addEventListener('message', (event) => {
          clearTimeout(timer)
          const result = event.data.result
          window.__weldReport = {
            ok: result.ok,
            kind: result.ok ? null : result.kind,
            message: result.ok ? null : result.message,
            volume: result.ok ? result.signedVolume : null,
            triangleCount: result.ok
              ? result.sourceTriangleIndices.length
              : null,
            relativePrecision: result.ok ? result.relativePrecision : null,
          }
          window.__weldDone = true
          instance.terminate()
        })
        instance.addEventListener('error', (event) => {
          clearTimeout(timer)
          window.__weldReport = {
            ok: false,
            stage: 'worker-error',
            message: event.message || 'worker error',
          }
          window.__weldDone = true
        })
        const a = box([0, 0, 0], [1, 1, 1], 'a')
        const b = box([0.5, 0, 0], [1, 1, 1], 'b')
        instance.postMessage(
          { type: 'weld-union', operands: [a, b], tolerance: 1e-6 },
          [
            a.positions.buffer,
            a.triangleIndices.buffer,
            b.positions.buffer,
            b.triangleIndices.buffer,
          ],
        )
      } catch (error) {
        window.__weldReport = {
          ok: false,
          stage: 'throw',
          message: error instanceof Error ? error.message : String(error),
        }
        window.__weldDone = true
      }
    }, worker)

    await waitFor(
      async () =>
        browser.execute(() => window.__weldDone === true),
      { timeout: 120000, label: 'weld worker result' },
    )
    const outcome = await browser.execute(() => window.__weldReport)
    report.outcome = outcome
    report.checks = {
      unionOk: outcome?.ok === true,
      volumeMatches:
        outcome?.volume !== null &&
        outcome?.volume !== undefined &&
        Math.abs(outcome.volume - 1.5) < 1e-9,
      precision: outcome?.relativePrecision !== null &&
        outcome?.relativePrecision !== undefined &&
        outcome.relativePrecision <= 1e-12,
      attributable: (outcome?.triangleCount ?? 0) > 0,
    }
    writeFileSync(
      path.join(EVIDENCE, 'weld-worker-tauri.json'),
      JSON.stringify(report, null, 2),
    )
    expect(outcome?.ok).toBe(true)
    expect(report.checks.volumeMatches).toBe(true)
    expect(report.checks.precision).toBe(true)
  })
})
