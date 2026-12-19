/**
 * Loader and packed execution helper for the optional Rust/Wasm normal bake
 * executor (lowpoly-modler-a8h.11).
 *
 * `scripts/build-normal-bake-wasm.mjs` emits local assets into the ignored
 * staging tree `src-tauri/target/normal-bake-wasm-assets/normal-bake-wasm/`.
 * Only an opt-in Vite build (`LOWPOLY_NORMAL_BAKE_WASM=1`) exposes that tree
 * as publicDir (served at the Vite base root, including the nested Pages base
 * and packaged Tauri frontendDist); ordinary builds emit no such assets and
 * the default TypeScript path never imports this module. Missing assets reject
 * here and the worker falls back to the TypeScript kernel.
 */

import {
  NORMAL_BAKE_DEFAULT_LIMITS,
  type NormalBakeKernelRequest,
  type NormalBakeKernelResult,
  type NormalBakeLimits,
} from './normalBakeKernel'
import {
  packNormalBakeRequest,
  unpackNormalBakeResponse,
} from './normalBakePacked'

export const NORMAL_BAKE_WASM_ASSET_DIR = 'normal-bake-wasm'
export const NORMAL_BAKE_WASM_JS = 'modler_normal_bake_wasm.js'
export const NORMAL_BAKE_WASM_BIN = 'modler_normal_bake_wasm_bg.wasm'

export interface NormalBakeWasmModule {
  bake_packed(request: Uint8Array): Uint8Array
  frame_version(): number
  wasm_memory_bytes?: () => number
}

export interface LoadNormalBakeWasmOptions {
  /** Override base URL (defaults to Vite `BASE_URL`, e.g. `/lowpoly-modler/app/`). */
  baseUrl?: string
  /** Override worker/document location used to resolve the base URL. */
  locationHref?: string
  /** Inject the dynamic import (tests // non-browser hosts). */
  importModule?: (url: string) => Promise<unknown>
  /** Override the asset URL passed to the wasm-bindgen init function. */
  wasmUrl?: string
}

function defaultLocationHref(): string | undefined {
  const candidate = self as unknown as { location?: { href?: string } }
  return candidate.location?.href
}

function defaultBaseUrl(): string {
  const env = (import.meta as unknown as { env?: { BASE_URL?: string } }).env
  return env?.BASE_URL ?? '/'
}

/**
 * Resolve and initialize the local wasm-bindgen ES module. Rejects when the
 * generated assets are missing or fail to instantiate so the worker can
 * select the TypeScript kernel.
 */
export async function loadNormalBakeWasm(
  options: LoadNormalBakeWasmOptions = {},
): Promise<NormalBakeWasmModule> {
  const base = options.baseUrl ?? defaultBaseUrl()
  const locationHref = options.locationHref ?? defaultLocationHref() ?? 'http://localhost/'
  const baseUrl = new URL(base.endsWith('/') ? base : `${base}/`, locationHref)
  const scriptUrl = new URL(
    `${NORMAL_BAKE_WASM_ASSET_DIR}/${NORMAL_BAKE_WASM_JS}`,
    baseUrl,
  ).href
  const wasmUrl =
    options.wasmUrl ??
    new URL(`${NORMAL_BAKE_WASM_ASSET_DIR}/${NORMAL_BAKE_WASM_BIN}`, baseUrl).href
  const importer =
    options.importModule ??
    ((url: string) => import(/* @vite-ignore */ url) as Promise<unknown>)
  const module = (await importer(scriptUrl)) as {
    default?: (input: { module_or_path: string | URL }) => Promise<unknown>
    initSync?: (input: { module: WebAssembly.Module }) => unknown
    bake_packed?: (request: Uint8Array) => Uint8Array
    frame_version?: () => number
    wasm_memory_bytes?: () => number
  }
  if (typeof module.default !== 'function') {
    throw new Error('Normal bake Wasm module is missing its initializer export')
  }
  await module.default({ module_or_path: new URL(wasmUrl) })
  if (
    typeof module.bake_packed !== 'function' ||
    typeof module.frame_version !== 'function'
  ) {
    throw new Error('Normal bake Wasm module is missing its bake exports')
  }
  return {
    bake_packed: module.bake_packed.bind(module) as (request: Uint8Array) => Uint8Array,
    frame_version: module.frame_version.bind(module) as () => number,
    ...(typeof module.wasm_memory_bytes === 'function'
      ? {
          wasm_memory_bytes: module.wasm_memory_bytes.bind(module) as () => number,
        }
      : {}),
  }
}

export interface WasmBakeTimings {
  packMs: number
  copyInBytes: number
  bakeMs: number
  copyOutBytes: number
  unpackMs: number
}

export interface WasmBakeExecution {
  result: NormalBakeKernelResult
  timings: WasmBakeTimings
  wasmMemoryBytes: number | null
}

/**
 * Pack one A4 job, invoke the Wasm `bake_packed` export, and unpack the
 * response back into the ordinary kernel result shape. The returned bytes
 * stay inside this function (no full-scene serialization).
 */
export function executePackedNormalBake(
  request: NormalBakeKernelRequest,
  module: NormalBakeWasmModule,
  limits: NormalBakeLimits = NORMAL_BAKE_DEFAULT_LIMITS,
): WasmBakeExecution {
  const packStarted = performance.now()
  const packed = packNormalBakeRequest(request, limits)
  const packMs = performance.now() - packStarted
  const bakeStarted = performance.now()
  const responseBytes = module.bake_packed(packed)
  const bakeMs = performance.now() - bakeStarted
  const unpackStarted = performance.now()
  const result = unpackNormalBakeResponse(responseBytes)
  const unpackMs = performance.now() - unpackStarted
  return {
    result,
    timings: {
      packMs,
      copyInBytes: packed.byteLength,
      bakeMs,
      copyOutBytes: responseBytes.byteLength,
      unpackMs,
    },
    wasmMemoryBytes:
      module.wasm_memory_bytes === undefined ? null : module.wasm_memory_bytes(),
  }
}
