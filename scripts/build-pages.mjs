/**
 * Build the combined GitHub Pages artifact: the web editor at /app/ with its
 * exact Pages base and the static manual at the site root.
 *
 * Steps:
 *   1. safely clear dist/ (project-local only)
 *   2. typecheck with TypeScript
 *   3. build the Vite app into dist/app/ with base=/lowpoly-modler/app/
 *   4. generate the manual into dist/ root without touching dist/app/
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildManual,
  DEFAULT_MANUAL_DIR,
  DEFAULT_ROOT,
} from './build-manual.mjs'

const THIS_FILE = fileURLToPath(import.meta.url)

function runNode(rootDir, args, label, env = process.env) {
  const result = spawnSync(process.execPath, args, {
    cwd: rootDir,
    stdio: 'inherit',
    env,
  })
  if (result.error !== undefined) {
    throw new Error(`${label} failed to start: ${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(`${label} exited with status ${result.status ?? 'unknown'}`)
  }
}

export function buildPages({
  rootDir = DEFAULT_ROOT,
  manualDir = DEFAULT_MANUAL_DIR,
  run = runNode,
} = {}) {
  const resolvedRoot = path.resolve(rootDir)
  const distDir = path.resolve(resolvedRoot, 'dist')
  if (path.dirname(distDir) !== resolvedRoot || path.basename(distDir) !== 'dist') {
    throw new Error(`Refusing to clean unexpected dist path: ${distDir}`)
  }
  const appDir = path.join(distDir, 'app')
  const nodeModules = path.join(resolvedRoot, 'node_modules')
  const tscBin = path.join(nodeModules, 'typescript', 'bin', 'tsc')
  const viteBin = path.join(nodeModules, 'vite', 'bin', 'vite.js')

  rmSync(distDir, { recursive: true, force: true })
  mkdirSync(distDir, { recursive: true })

  // a8h.11 opt-in comparison build: generate local Wasm bake assets into the
  // ignored staging tree before Vite so the opt-in publicDir copies them under
  // dist/app/normal-bake-wasm/ with the Pages base. Ordinary builds skip this.
  const normalBakeWasmEnabled = process.env.LOWPOLY_NORMAL_BAKE_WASM === '1'
  if (normalBakeWasmEnabled) {
    run(
      resolvedRoot,
      [path.join(resolvedRoot, 'scripts', 'build-normal-bake-wasm.mjs')],
      'normal bake wasm build',
    )
  }
  run(resolvedRoot, [tscBin, '--noEmit'], 'typecheck')
  run(
    resolvedRoot,
    [
      viteBin,
      'build',
      '--base=/lowpoly-modler/app/',
      '--outDir',
      'dist/app',
      '--emptyOutDir',
    ],
    'vite build',
    normalBakeWasmEnabled
      ? { ...process.env, LOWPOLY_NORMAL_BAKE_WASM_PREBUILT: '1' }
      : process.env,
  )
  if (!appDir.startsWith(`${distDir}${path.sep}`)) {
    throw new Error(`App output escaped dist: ${appDir}`)
  }
  const result = buildManual({
    manualDir: path.resolve(manualDir),
    outDir: distDir,
  })
  return {
    distDir,
    appDir,
    manualFiles: result.fileKeys,
    pages: result.pages.length,
  }
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(THIS_FILE)
) {
  try {
    const result = buildPages()
    console.log(
      `build:pages ok — app -> ${path.relative(process.cwd(), result.appDir)}, manual -> ${path.relative(process.cwd(), result.distDir)} (${result.pages} pages)`,
    )
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
