/**
 * Packaged Tauri offline Rust/Wasm normal-bake load check for
 * lowpoly-modler-a8h.11.
 *
 * Gated by LOWPOLY_NORMAL_BAKE_WASM_E2E=1 because it launches the packaged
 * Tauri app under its real custom asset protocol / CSP. Build the test-only
 * packaged app with web-target assets first:
 *
 *   LOWPOLY_NORMAL_BAKE_TARGET=web npm run desktop:test:build
 *   npm run desktop:test:normal-bake-wasm:packaged
 *
 * Inside the packaged WKWebView it fetches the embedded manifest/JS/Wasm
 * through the packaged asset protocol, starts the bundled bake worker chunk
 * from `/assets`, runs both TypeScript and Wasm executors on the same A4 job,
 * and asserts exact result parity plus `executor: 'wasm'` with no fallback.
 * No network is involved: worker and Wasm assets are embedded packaged files.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '..',
  '..',
  '..',
)
const EVIDENCE = path.join(ROOT, 'evidence', 'lowpoly-modler-a8h.11')
const DIST_WASM_DIR = path.join(ROOT, 'dist', 'normal-bake-wasm')
const RUN = process.env.LOWPOLY_NORMAL_BAKE_WASM_E2E === '1'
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

function distWasmAssets() {
  const assetsDir = path.join(ROOT, 'dist', 'assets')
  const worker = readdirSync(assetsDir).find((file) =>
    /^normalBakeKernel\.worker-.*\.js$/u.test(file),
  )
  if (worker === undefined) {
    throw new Error('dist is missing the bake worker asset; run npm run build first')
  }
  const manifestPath = path.join(DIST_WASM_DIR, 'manifest.json')
  const wasmPath = path.join(DIST_WASM_DIR, 'modler_normal_bake_wasm_bg.wasm')
  const jsPath = path.join(DIST_WASM_DIR, 'modler_normal_bake_wasm.js')
  if (!existsSync(manifestPath) || !existsSync(wasmPath) || !existsSync(jsPath)) {
    throw new Error(
      'dist is missing normal-bake-wasm assets; rebuild with LOWPOLY_NORMAL_BAKE_TARGET=web npm run desktop:test:build',
    )
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  return { worker, manifest, wasmPath, jsPath }
}

describeOrSkip('packaged Tauri normal bake Wasm executor', () => {
  it('loads embedded Wasm assets through the packaged asset protocol offline and matches TypeScript', async () => {
    mkdirSync(EVIDENCE, { recursive: true })
    const { worker, manifest } = distWasmAssets()
    const report = {
      worker,
      distManifest: manifest,
      expectedWasmBytes: manifest.assets?.wasm?.bytes ?? null,
      expectedJsBytes: manifest.assets?.js?.bytes ?? null,
    }

    await waitFor(async () => (await $('.app')).isExisting(), {
      label: 'editor app root',
    })

    await browser.execute(
      (workerFile, expectedWasmBytes, expectedJsBytes) => {
        const packTri = (positions, normals, uvs, ordinal) => [
          ...positions.flat(),
          ...normals.flat(),
          ...uvs.flat(),
          ordinal,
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
        const run = (executor) =>
          new Promise((resolve, reject) => {
            const instance = new Worker(`/assets/${workerFile}`, { type: 'module' });
            const timer = setTimeout(() => {
              instance.terminate();
              reject(new Error(`timeout ${executor}`));
            }, 60000);
            instance.addEventListener('message', (event) => {
              clearTimeout(timer);
              instance.terminate();
              resolve({
                result: event.data.result,
                diagnostics: event.data.diagnostics ?? null,
              });
            });
            instance.addEventListener('error', (event) => {
              clearTimeout(timer);
              reject(new Error(event.message || 'worker error'));
            });
            instance.postMessage({
              type: 'geometry-normal-bake',
              requestId: executor === 'wasm' ? 2 : 1,
              executor,
              projectionDistance: 0.6,
              supersample: 2,
              gutter: 0,
              sourcePositions: sourcePositions.slice(),
              sourceNormals: sourceNormals.slice(),
              pages: [{ textureId: 'page', width: 16, height: 16, triangles: receiver.slice() }],
            });
          });
        window.__wasmLoadDone = false;
        window.__wasmLoadReport = null;
        void (async () => {
          try {
            const manifestResponse = await fetch('/normal-bake-wasm/manifest.json', {
              cache: 'no-store',
            });
            const manifest = manifestResponse.ok ? await manifestResponse.json() : null;
            const jsResponse = await fetch('/normal-bake-wasm/modler_normal_bake_wasm.js', {
              cache: 'no-store',
            });
            const wasmResponse = await fetch(
              '/normal-bake-wasm/modler_normal_bake_wasm_bg.wasm',
              { cache: 'no-store' },
            );
            const jsBytes = jsResponse.ok ? (await jsResponse.arrayBuffer()).byteLength : null;
            const wasmBytes = wasmResponse.ok
              ? (await wasmResponse.arrayBuffer()).byteLength
              : null;
            const ts = await run('typescript');
            const wasm = await run('wasm');
            const tsResult = ts.result;
            const wasmResult = wasm.result;
            window.__wasmLoadReport = {
              protocol: location.protocol,
              origin: location.origin,
              href: location.href,
              manifestOk: manifestResponse.ok,
              manifestStatus: manifestResponse.status,
              manifest,
              jsOk: jsResponse.ok,
              wasmOk: wasmResponse.ok,
              jsBytes,
              wasmBytes,
              expectedJsBytes,
              expectedWasmBytes,
              typescriptOk: tsResult?.ok === true,
              wasmResultOk: wasmResult?.ok === true,
              parity: JSON.stringify(tsResult) === JSON.stringify(wasmResult),
              typescriptDiagnostics: ts.diagnostics,
              wasmDiagnostics: wasm.diagnostics,
              sourceTriangles: tsResult?.sourceTriangles ?? null,
            };
          } catch (error) {
            window.__wasmLoadReport = {
              ok: false,
              stage: 'throw',
              message: error instanceof Error ? error.message : String(error),
            };
          } finally {
            window.__wasmLoadDone = true;
          }
        })();
      },
      worker,
      report.expectedWasmBytes,
      report.expectedJsBytes,
    )

    await waitFor(
      async () => browser.execute(() => window.__wasmLoadDone === true),
      { timeout: 120000, label: 'packaged Wasm load result' },
    )
    const outcome = await browser.execute(() => window.__wasmLoadReport)
    report.outcome = outcome
    report.checks = {
      packagedAssetProtocol:
        typeof outcome?.protocol === 'string' && outcome.protocol.length > 0,
      manifestFetched: outcome?.manifestOk === true,
      jsFetched: outcome?.jsOk === true,
      wasmFetched: outcome?.wasmOk === true,
      jsBytesMatch:
        outcome?.expectedJsBytes !== null &&
        outcome?.jsBytes === outcome?.expectedJsBytes &&
        outcome?.manifest?.assets?.js?.bytes === outcome?.jsBytes,
      wasmBytesMatch:
        outcome?.expectedWasmBytes !== null &&
        outcome?.wasmBytes === outcome?.expectedWasmBytes &&
        outcome?.manifest?.assets?.wasm?.bytes === outcome?.wasmBytes,
      resultParity: outcome?.parity === true,
      typescriptOk: outcome?.typescriptOk === true,
      wasmOk: outcome?.wasmResultOk === true,
      wasmNoFallback:
        outcome?.wasmDiagnostics?.executor === 'wasm' &&
        outcome?.wasmDiagnostics?.fallback === undefined,
    }
    writeFileSync(
      path.join(EVIDENCE, 'packaged-wasm.json'),
      `${JSON.stringify(report, null, 2)}\n`,
    )
    expect(report.checks.packagedAssetProtocol).toBe(true)
    expect(report.checks.manifestFetched).toBe(true)
    expect(report.checks.jsFetched).toBe(true)
    expect(report.checks.wasmFetched).toBe(true)
    expect(report.checks.jsBytesMatch).toBe(true)
    expect(report.checks.wasmBytesMatch).toBe(true)
    expect(report.checks.resultParity).toBe(true)
    expect(report.checks.typescriptOk).toBe(true)
    expect(report.checks.wasmOk).toBe(true)
    expect(report.checks.wasmNoFallback).toBe(true)
  })
})
