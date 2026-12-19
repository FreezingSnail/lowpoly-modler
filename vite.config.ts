/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

const rootDir = path.dirname(fileURLToPath(import.meta.url))

// A13 promotion: the web host ships the portable Rust/Wasm normal bake
// executor, so ordinary web dev/build runs generate the pinned local assets
// into the ignored staging tree before Vite starts and expose that tree as
// Vite's publicDir (including the nested GitHub Pages base). Desktop builds
// set LOWPOLY_NORMAL_BAKE_TARGET=desktop (Tauri beforeDevCommand/
// beforeBuildCommand and desktop-test-build) and skip these web assets,
// because the desktop host ships the native Rust executor instead.
const normalBakeDesktopTarget =
  process.env.LOWPOLY_NORMAL_BAKE_TARGET === 'desktop'
// Test-only comparison entry for the A12/A13 desktop measurement harness;
// production desktop builds never set VITE_NORMAL_BAKE_NATIVE.
const normalBakeNativeCompareEnabled =
  process.env.VITE_NORMAL_BAKE_NATIVE === '1'
const normalBakeWasmPublicRoot = path.join(
  rootDir,
  'src-tauri',
  'target',
  'normal-bake-wasm-assets',
)

function ensureNormalBakeWasmAssets(): void {
  if (
    normalBakeDesktopTarget ||
    process.env.LOWPOLY_NORMAL_BAKE_WASM_PREBUILT === '1' ||
    process.env.VITEST === 'true'
  ) {
    return
  }
  const script = path.join(rootDir, 'scripts', 'build-normal-bake-wasm.mjs')
  const result = spawnSync(process.execPath, [script], {
    cwd: rootDir,
    stdio: 'inherit',
    env: process.env,
  })
  if (result.error !== undefined) {
    throw new Error(`normal bake Wasm asset build failed to start: ${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(
      `normal bake Wasm asset build exited with status ${result.status ?? 'unknown'}`,
    )
  }
}

ensureNormalBakeWasmAssets()

export default defineConfig({
  plugins: [react()],
  publicDir: normalBakeDesktopTarget ? false : normalBakeWasmPublicRoot,
  // su8: prebundle the Weld worker's only bare dependency up front. The
  // worker is imported lazily at the first weld, so without this a cold
  // dev cache discovers `manifold-3d/manifold` only during that first
  // worker transform — Vite then rewrites every optimized dep hash and
  // emits a full-reload, resetting the renderer (empty revision-zero
  // session) mid-WASM-load. Prebundling at startup makes the first weld
  // transform a no-op for the optimizer. Production packaging is
  // unaffected (optimizeDeps is dev-only).
  optimizeDeps: {
    include: ['manifold-3d/manifold'],
  },
  // Keep the committed GLB and painted project fixtures available to `?inline`
  // imports in tests.
  assetsInclude: ['**/*.glb', '**/*.lowpoly'],
  // The Weld union runs in a bundled module worker (weldKernel.worker.ts);
  // emit it as an ES module so the Manifold WASM loader runs unchanged.
  worker: {
    format: 'es',
  },
  build: {
    rollupOptions: {
      input: {
        main: path.join(rootDir, 'index.html'),
        // Secondary entry so the production build always emits the Weld
        // adapter chunk (and its worker + WASM assets) for offline
        // verification, even before a toolbar action imports it.
        weldKernel: path.join(rootDir, 'src/editor/weldKernel.ts'),
        // Same guarantee for the geometry-to-normal bake worker (8ya.2):
        // the production bundle always emits the bundled bake worker chunk
        // for offline packaged verification, even before the Bake panel
        // action runs.
        normalBakeKernel: path.join(rootDir, 'src/paint/normalBakeKernel.ts'),
        ...(process.env.VITE_WDIO === '1'
          ? {
              normalBakeProduction: path.join(
                rootDir,
                'test/desktop/dom/normal-bake-production.html',
              ),
            }
          : {}),
        ...(normalBakeNativeCompareEnabled
          ? {
              normalBakeNativeCompare: path.join(
                rootDir,
                'test/desktop/dom/normal-bake-native-compare.html',
              ),
            }
          : {}),
      },
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'scripts/**/*.test.mjs'],
  },
})
