/**
 * Reproducible local build for the optional Rust/Wasm normal bake executor
 * (lowpoly-modler-a8h.11).
 *
 * Pinned inputs (asserted exactly below — no substring matching):
 *   - rustc: 1.97.1 (8bab26f4f 2026-07-14)
 *   - cargo: 1.97.1 (c980f4866 2026-06-30)
 *   - Rust target: wasm32-unknown-unknown (exact rustup target line)
 *   - wasm-bindgen CLI: wasm-bindgen 0.2.130
 *   - wasm-bindgen crate/js-sys: =0.2.130 / =0.3.107 (Cargo.lock exact)
 *   - dependency graph: src-tauri/Cargo.lock via `--locked`
 *
 * Emits browser-native local assets into the ignored staging tree
 * src-tauri/target/normal-bake-wasm-assets/normal-bake-wasm/. Vite copies
 * that public root ONLY when LOWPOLY_NORMAL_BAKE_WASM=1; ordinary builds set
 * publicDir=false and never emit these assets. No remote module loads.
 *
 * Run: npm run normal:bake:wasm:build
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PINNED = {
  rustcVersion: '1.97.1',
  rustcFull: 'rustc 1.97.1 (8bab26f4f 2026-07-14)',
  cargoVersion: '1.97.1',
  cargoFull: 'cargo 1.97.1 (c980f4866 2026-06-30)',
  rustTarget: 'wasm32-unknown-unknown',
  wasmBindgenVersion: '0.2.130',
  wasmBindgenFull: 'wasm-bindgen 0.2.130',
  jsSysVersion: '0.3.107',
  lockfile: 'src-tauri/Cargo.lock',
}
const CRATE_NAME = 'modler_normal_bake_wasm'
const OUT_ROOT = path.join(ROOT, 'src-tauri', 'target', 'normal-bake-wasm-assets')
const OUT_DIR = path.join(OUT_ROOT, 'normal-bake-wasm')
const MANIFEST = path.join(OUT_DIR, 'manifest.json')
const WASM_PATH = path.join(
  ROOT,
  'src-tauri',
  'target',
  PINNED.rustTarget,
  'release',
  `${CRATE_NAME}.wasm`,
)

function run(command, args, label) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  })
  if (result.error !== undefined) {
    throw new Error(`${label} failed to start: ${result.error.message}`)
  }
  if (result.status !== 0) {
    const details = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
    throw new Error(`${label} exited with status ${result.status ?? 'unknown'}${details ? `\n${details}` : ''}`)
  }
  return (result.stdout ?? '').trim()
}

function assertExact(label, actual, expected) {
  if (actual !== expected) {
    throw new Error(
      `${label} mismatch: expected exactly "${expected}", got "${actual}".\n` +
        `Install/select the pinned toolchain input before building the optional normal bake executor.`,
    )
  }
}

function assertLockPackageVersion(lockText, packageName, expectedVersion) {
  const pattern = new RegExp(
    `\\[\\[package\\]\\]\\s+name = "${packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s+version = "([^"]+)"`,
    'u',
  )
  const match = pattern.exec(lockText)
  if (match === null) {
    throw new Error(`${PINNED.lockfile} is missing the pinned ${packageName} package entry`)
  }
  assertExact(`${PINNED.lockfile} ${packageName}`, match[1], expectedVersion)
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

export function buildNormalBakeWasm({ log = console } = {}) {
  const rustc = run('rustc', ['--version'], 'rustc --version')
  const cargo = run('cargo', ['--version'], 'cargo --version')
  assertExact('rustc --version', rustc, PINNED.rustcFull)
  assertExact('cargo --version', cargo, PINNED.cargoFull)

  let cliVersion
  try {
    cliVersion = run('wasm-bindgen', ['--version'], 'wasm-bindgen --version')
  } catch (error) {
    throw new Error(
      `wasm-bindgen CLI is required to build the optional normal bake executor.\n` +
        `Install the pinned version: cargo install wasm-bindgen-cli --version ${PINNED.wasmBindgenVersion} --locked\n` +
        (error instanceof Error ? error.message : String(error)),
    )
  }
  assertExact('wasm-bindgen --version', cliVersion, PINNED.wasmBindgenFull)

  const installedTargets = run('rustup', ['target', 'list', '--installed'], 'rustup target list')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (!installedTargets.includes(PINNED.rustTarget)) {
    throw new Error(
      `Rust target ${PINNED.rustTarget} is not installed. Run: rustup target add ${PINNED.rustTarget}`,
    )
  }

  const lockText = readFileSync(path.join(ROOT, PINNED.lockfile), 'utf8')
  assertLockPackageVersion(lockText, 'wasm-bindgen', PINNED.wasmBindgenVersion)
  assertLockPackageVersion(lockText, 'js-sys', PINNED.jsSysVersion)

  run(
    'cargo',
    [
      'build',
      '--manifest-path',
      path.join(ROOT, 'src-tauri', 'Cargo.toml'),
      '-p',
      'modler-normal-bake-wasm',
      '--target',
      PINNED.rustTarget,
      '--release',
      '--locked',
    ],
    'cargo build wasm',
  )
  if (!existsSync(WASM_PATH)) {
    throw new Error(`cargo build did not produce ${path.relative(ROOT, WASM_PATH)}`)
  }
  mkdirSync(OUT_DIR, { recursive: true })
  run(
    'wasm-bindgen',
    [
      '--target',
      'web',
      '--out-dir',
      OUT_DIR,
      '--out-name',
      CRATE_NAME,
      WASM_PATH,
    ],
    'wasm-bindgen',
  )
  const jsPath = path.join(OUT_DIR, `${CRATE_NAME}.js`)
  const wasmOutPath = path.join(OUT_DIR, `${CRATE_NAME}_bg.wasm`)
  if (!existsSync(jsPath) || !existsSync(wasmOutPath)) {
    throw new Error('wasm-bindgen did not emit the expected JS/Wasm pair')
  }
  const wasmBytes = readFileSync(wasmOutPath)
  const jsBytes = readFileSync(jsPath)
  const outRel = path.relative(ROOT, OUT_DIR)
  const manifest = {
    bead: 'lowpoly-modler-a8h.11',
    pinned: {
      rustc: PINNED.rustcVersion,
      cargo: PINNED.cargoVersion,
      rustTarget: PINNED.rustTarget,
      wasmBindgen: PINNED.wasmBindgenVersion,
      jsSys: PINNED.jsSysVersion,
      lockfile: PINNED.lockfile,
    },
    toolchain: {
      rustc,
      cargo,
      wasmBindgen: cliVersion,
    },
    assets: {
      js: {
        path: `${outRel}/${CRATE_NAME}.js`,
        bytes: jsBytes.length,
        sha256: sha256(jsBytes),
      },
      wasm: {
        path: `${outRel}/${CRATE_NAME}_bg.wasm`,
        bytes: statSync(wasmOutPath).size,
        sha256: sha256(wasmBytes),
      },
    },
    cargoLockSha256: sha256(lockText),
    sourcesSha256: sha256(
      readFileSync(path.join(ROOT, 'src-tauri/crates/modler-normal-bake/src/lib.rs')),
    ),
    adapterSha256: sha256(
      readFileSync(path.join(ROOT, 'src-tauri/crates/modler-normal-bake-wasm/src/lib.rs')),
    ),
  }
  writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`)
  log.log(
    `normal:bake:wasm ok — ${path.relative(ROOT, wasmOutPath)} ${manifest.assets.wasm.bytes} bytes, ` +
      `${manifest.assets.js.bytes} bytes glue (rustc ${PINNED.rustcVersion}, wasm-bindgen ${PINNED.wasmBindgenVersion}, ${PINNED.rustTarget})`,
  )
  return manifest
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  try {
    buildNormalBakeWasm()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
