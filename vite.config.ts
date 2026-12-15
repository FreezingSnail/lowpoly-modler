/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

const rootDir = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  plugins: [react()],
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
      },
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'scripts/**/*.test.mjs'],
  },
})
