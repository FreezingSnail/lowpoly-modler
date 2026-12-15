/**
 * su8 regression: cold Vite dev cache must prebundle the Weld worker's
 * Manifold dependency before the first lazy worker transform.
 *
 * Reproduces the incident trigger with a fresh cacheDir and the real
 * transform order: transform the app entry, then transform
 * `weldKernel.worker.ts?worker_file`. Without `optimizeDeps.include` for
 * `manifold-3d/manifold` in vite.config.ts, that first worker transform
 * discovers the dependency late, rewrites every optimized dep hash, and
 * emits a client `full-reload` — which resets the desktop renderer to an
 * empty revision-zero session and kills the in-flight WASM load.
 *
 * Uses the repository vite.config.ts (not an inline copy) so removing the
 * prebundle entry fails this test.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEPENDENCY = 'manifold-3d/manifold'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function readMetadata(cacheDir) {
  const metadataPath = path.join(cacheDir, 'deps/_metadata.json')
  const deadline = Date.now() + 15_000
  for (;;) {
    try {
      return JSON.parse(await readFile(metadataPath, 'utf8'))
    } catch {
      if (Date.now() > deadline) throw new Error('Timed out waiting for optimizer metadata')
      await sleep(50)
    }
  }
}

describe('vite dev prebundle for the weld worker (su8)', () => {
  let cacheDir = null
  let server = null

  afterAll(async () => {
    await server?.close()
    server = null
    if (cacheDir !== null) {
      await rm(cacheDir, { recursive: true, force: true })
      cacheDir = null
    }
  })

  it('first weld worker transform changes zero dep hashes and emits no full-reload', async () => {
    cacheDir = await mkdtemp(path.join(ROOT, '.vite-su8-cache-'))
    server = await createServer({
      root: ROOT,
      configFile: path.join(ROOT, 'vite.config.ts'),
      cacheDir,
      logLevel: 'warn',
      server: { middlewareMode: true, hmr: false, watch: null },
    })

    const hotMessages = []
    const client = server.environments.client
    const originalSend = client.hot.send.bind(client.hot)
    client.hot.send = (...args) => {
      hotMessages.push(...args)
      return originalSend(...args)
    }

    try {
      await server.transformRequest('/src/main.tsx')
      const before = await readMetadata(cacheDir)

      // The whole point: manifold is already prebundled from the cold
      // start, before any worker has been transformed.
      expect(before.optimized[DEPENDENCY], 'manifold prebundled after app entry transform').toBeDefined()

      await server.transformRequest('/src/editor/weldKernel.worker.ts?worker_file&type=module')

      // Give any late re-optimization a chance to land before asserting.
      const deadline = Date.now() + 5_000
      let after = await readMetadata(cacheDir)
      while (Date.now() < deadline) {
        await sleep(100)
        const next = await readMetadata(cacheDir)
        const changed = Object.keys(before.optimized).filter(
          (key) => before.optimized[key].fileHash !== next.optimized[key]?.fileHash,
        )
        after = next
        if (changed.length > 0) break
      }
      await sleep(300)
      after = await readMetadata(cacheDir)

      const changed = Object.keys(before.optimized).filter(
        (key) => before.optimized[key].fileHash !== after.optimized[key]?.fileHash,
      )
      expect(changed, `late reoptimization changed deps: ${changed.join(', ')}`).toEqual([])

      const reloads = hotMessages.filter(
        (message) => message?.type === 'full-reload',
      )
      expect(reloads, 'no full-reload HMR messages after cold first weld transform').toEqual([])
    } finally {
      client.hot.send = originalSend
    }
  }, 60_000)
})
