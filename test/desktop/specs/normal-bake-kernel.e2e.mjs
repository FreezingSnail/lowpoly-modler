/**
 * Packaged normal-bake worker check for lowpoly-modler-8ya.2.
 *
 * Gated by LOWPOLY_NORMAL_BAKE_E2E=1 because it launches the packaged Tauri
 * app (`npm run desktop:test:build` first). Inside the packaged WKWebView —
 * under the real Tauri CSP and custom asset protocol — it starts the
 * locally bundled bake worker chunk from `dist/assets`, posts one
 * deterministic ridge-over-panel kernel request (the 8ya.1 fixture shape),
 * and asserts attributed hit statistics. No network is involved: the
 * worker is a same-origin packaged asset.
 */
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '..',
  '..',
  '..',
)
const EVIDENCE = path.join(ROOT, 'evidence', 'lowpoly-modler-8ya.2')
const RUN = process.env.LOWPOLY_NORMAL_BAKE_E2E === '1'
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
    /^normalBakeKernel\.worker-.*\.js$/u.test(f),
  )
  if (worker === undefined) {
    throw new Error('dist is missing the bake worker asset; run npm run build first')
  }
  return worker
}

describeOrSkip('packaged normal bake kernel worker', () => {
  it('loads the bundled worker offline and bakes the ridge fixture', async () => {
    mkdirSync(EVIDENCE, { recursive: true })
    const worker = distWorkerAsset()
    const report = { worker }

    await waitFor(async () => (await $('.app')).isExisting(), {
      label: 'editor app root',
    })

    await browser.execute((workerFile) => {
      const packTri = (positions, normals, uvs, ordinal) => [
        ...positions.flat(),
        ...normals.flat(),
        ...uvs.flat(),
        ordinal,
      ]
      const n = [0, 0, 1]
      const corners = [[-1, -1, 0], [1, -1, 0], [1, 1, 0], [-1, 1, 0]]
      const uvs = [[0.25, 0.25], [0.75, 0.25], [0.75, 0.75], [0.25, 0.75]]
      const receiver = new Float32Array([
        ...packTri([corners[0], corners[1], corners[2]], [n, n, n], [uvs[0], uvs[1], uvs[2]], 0),
        ...packTri([corners[0], corners[2], corners[3]], [n, n, n], [uvs[0], uvs[2], uvs[3]], 0),
      ])
      const s = Math.SQRT1_2
      const a = [-1, -1, 0.05]; const b = [0, -1, 0.55]; const c = [0, 1, 0.55]
      const d = [-1, 1, 0.05]; const e = [1, -1, 0.05]; const f = [1, 1, 0.05]
      const srcTris = [
        { p: [a, b, c], n: [-s, 0, s] },
        { p: [a, c, d], n: [-s, 0, s] },
        { p: [b, e, f], n: [s, 0, s] },
        { p: [b, f, c], n: [s, 0, s] },
      ]
      const sourcePositions = new Float32Array(srcTris.flatMap((t) => t.p.flat()))
      const sourceNormals = new Float32Array(srcTris.flatMap((t) => [t.n, t.n, t.n].flat()))
      window.__bakeDone = false
      window.__bakeReport = null
      try {
        const instance = new Worker(`/assets/${workerFile}`, { type: 'module' })
        const timer = setTimeout(() => {
          window.__bakeReport = { ok: false, stage: 'timeout' }
          window.__bakeDone = true
          instance.terminate()
        }, 60000)
        instance.addEventListener('message', (event) => {
          clearTimeout(timer)
          const result = event.data.result
          window.__bakeReport = {
            ok: result.ok === true,
            code: result.ok ? null : result.code,
            message: result.ok ? null : result.message,
            hitTexels: result.ok ? result.pages[0].stats.hitTexels : null,
            missTexels: result.ok ? result.pages[0].stats.missTexels : null,
            sourceTriangles: result.ok ? result.sourceTriangles : null,
          }
          window.__bakeDone = true
          instance.terminate()
        })
        instance.addEventListener('error', (event) => {
          clearTimeout(timer)
          window.__bakeReport = { ok: false, stage: 'worker-error', message: event.message || 'worker error' }
          window.__bakeDone = true
        })
        instance.postMessage(
          {
            type: 'geometry-normal-bake',
            requestId: 1,
            projectionDistance: 0.6,
            supersample: 2,
            gutter: 0,
            sourcePositions,
            sourceNormals,
            pages: [{ textureId: 'page', width: 16, height: 16, triangles: receiver }],
          },
          [sourcePositions.buffer, sourceNormals.buffer, receiver.buffer],
        )
      } catch (error) {
        window.__bakeReport = {
          ok: false,
          stage: 'throw',
          message: error instanceof Error ? error.message : String(error),
        }
        window.__bakeDone = true
      }
    }, worker)

    await waitFor(
      async () => browser.execute(() => window.__bakeDone === true),
      { label: 'bake worker result' },
    )
    const outcome = await browser.execute(() => window.__bakeReport)
    report.outcome = outcome
    writeFileSync(
      path.join(EVIDENCE, 'packaged-worker.json'),
      `${JSON.stringify(report, null, 2)}\n`,
    )
    expect(outcome.ok).toBe(true)
    expect(outcome.hitTexels).toBeGreaterThan(0)
    expect(outcome.sourceTriangles).toBe(4)
  })
})
