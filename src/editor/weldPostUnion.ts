/**
 * Post-union Weld worker: exterior reconstruction, paint mapping and texture
 * baking after the Manifold union worker resolves.
 *
 * The Manifold union stays in `weldKernel.ts` / `weldKernel.worker.ts`. This
 * module owns the remaining pipeline as one cancellable job:
 *
 * 1. reconstruct the editable exterior (`reconstructWeldExteriorFromUnion`),
 * 2. classify/transfer paint (`mapWeldExteriorSurfaces`) and
 * 3. rasterize bake islands onto a new sheet (`bakeWeldSurfacesWithMetrics`).
 *
 * Inputs are minimal owned copies: the union buffers, only the provenance
 * fields downstream uses, source triangle corner positions only where a
 * textured source triangle is actually used by the union, and copied pixels
 * only for textures referenced by used source triangles. Document texture
 * buffers are never transferred or detached. Deterministic generated ids use
 * the same reserved-id prefix filter as the inline path, and candidate
 * validation/publication stays in the editor.
 *
 * In production the job runs in a fresh bundled module worker per attempt
 * (`weldPostUnion.worker.ts`); the client terminates it exactly once on
 * success, failure, timeout, cancellation or dispatch error. Node test
 * environments without a global Worker run the same pure job inline so
 * existing API paths stay synchronous there.
 */

import type {
  Mesh,
  ProjectDocument,
  Rgba,
  TextureNormalMap,
  TextureRecord,
  Uv,
} from './document'
import { reconstructWeldExteriorFromUnion } from './weldExterior'
import type { WeldUnionSuccess } from './weldKernel'
import type { WeldOperand, WeldSourceTriangle } from './weldOperands'
import { mapWeldExteriorSurfaces } from '../paint/weldSurfaceMapping'
import {
  bakeWeldSurfacesWithMetrics,
  type WeldSurfaceBakeMetrics,
  type WeldSurfaceBakeOptions,
} from '../paint/weldSurfaceBake'

export type WeldPostUnionPhase =
  | 'exterior'
  | 'surface-mapping'
  | 'rasterization'

export type WeldPostUnionFailureStage =
  | 'exterior'
  | 'surface-mapping'
  | 'bake'

/** Knobs that can cross the worker boundary (no callbacks/signals). */
export type WeldPostUnionBakeOptions = Omit<
  WeldSurfaceBakeOptions,
  'ownerPartId' | 'signal' | 'onPhase'
>

/** Minimal source-triangle provenance needed downstream of the union. */
export interface WeldPostUnionSourceTrianglePayload {
  partId: string
  faceId: string
  faceTriangleIndex: number
  baseColor: Rgba
  textureId: string | null
  slot: number | null
  uvs: readonly [Uv, Uv, Uv] | null
}

/** Minimal owned texture input; `pixels` is copied only when referenced. */
export interface WeldPostUnionTexturePayload {
  id: string
  ownerPartId: string
  width: number
  height: number
  pixels: Uint8Array | null
  hasNormalMap: boolean
}

export interface WeldPostUnionRequest {
  type: 'weld-post-union'
  requestId: number
  union: {
    positions: Float64Array
    triangleIndices: Uint32Array
    sourceTriangleIndices: Uint32Array
    tolerance: number
  }
  /** Tolerance used by the surface mapping stage. */
  tolerance: number
  destinationPartId: string
  sourceTriangles: readonly WeldPostUnionSourceTrianglePayload[]
  /** Flat 9-number source corners per source triangle, or null. */
  sourceTrianglePositions: readonly (Float64Array | null)[]
  reservedIds: readonly string[]
  textures: readonly WeldPostUnionTexturePayload[]
  bakeOptions: WeldPostUnionBakeOptions
}

export interface WeldPostUnionResponse {
  type: 'weld-post-union-result'
  requestId: number
  result: WeldPostUnionWorkerResult
}

export interface WeldPostUnionPhaseMessage {
  type: 'weld-post-union-phase'
  requestId: number
  phase: WeldPostUnionPhase
}

export interface WeldPostUnionCounters {
  exteriorFaces: number
  exteriorVertices: number
  exteriorFragments: number
  solidFaces: number
  textureFaces: number
  bakeFaces: number
  bakeIslands: number
  rasterizedTexels: number
  sampledTexels: number
  nearestFillTexels: number
  partialCoverageIslands: number
  sliverFallbackIslands: number
  gutterTexels: number
  texturedFragments: number
  sheetWidth: number
  sheetHeight: number
  sheetTexels: number
  sheetBytes: number
}

export interface WeldPostUnionJobMetrics {
  phases: {
    reconstructionMs: number
    mappingMs: number
    rasterMs: number
    totalMs: number
  }
  bake?: WeldSurfaceBakeMetrics
}

export interface WeldPostUnionSuccess {
  ok: true
  mesh: Mesh
  textureAdditions: readonly TextureRecord[]
  solidCount: number
  textureCount: number
  bakedCount: number
  counters: WeldPostUnionCounters
  metrics: WeldPostUnionJobMetrics
}

export interface WeldPostUnionFailure {
  ok: false
  kind: 'failed' | 'cancelled'
  stage: WeldPostUnionFailureStage
  message: string
  code?: string
  metrics?: WeldPostUnionJobMetrics
}

/** Worker-side infrastructure failure (malformed request or thrown job). */
export interface WeldPostUnionWorkerErrorResult {
  ok: false
  kind: 'worker-error'
  stage: 'surface-worker'
  message: string
}

export type WeldPostUnionJobResult =
  | WeldPostUnionSuccess
  | WeldPostUnionFailure

export type WeldPostUnionWorkerResult =
  | WeldPostUnionJobResult
  | WeldPostUnionWorkerErrorResult

export interface WeldPostUnionJobOptions {
  signal?: AbortSignal
  onPhase?: (phase: WeldPostUnionPhase) => void
  now?: () => number
}

function phaseNowMs(): number {
  if (
    typeof performance !== 'undefined' &&
    typeof performance.now === 'function'
  ) {
    return performance.now()
  }
  return Date.now()
}

function createJobMetrics(): WeldPostUnionJobMetrics {
  return {
    phases: {
      reconstructionMs: 0,
      mappingMs: 0,
      rasterMs: 0,
      totalMs: 0,
    },
  }
}

function failure(
  kind: 'failed' | 'cancelled',
  stage: WeldPostUnionFailureStage,
  message: string,
  metrics: WeldPostUnionJobMetrics,
  now: () => number,
  startedAt: number,
  code?: string,
): WeldPostUnionFailure {
  metrics.phases.totalMs = now() - startedAt
  return {
    ok: false,
    kind,
    stage,
    message,
    ...(code === undefined ? {} : { code }),
    metrics,
  }
}

function expandSourceTriangles(
  payload: readonly WeldPostUnionSourceTrianglePayload[],
): WeldSourceTriangle[] {
  return payload.map((source) => ({
    partId: source.partId,
    faceId: source.faceId,
    faceTriangleIndex: source.faceTriangleIndex,
    // Legacy provenance fields are not consumed by the post-union stages;
    // placeholders keep the historical `WeldSourceTriangle` shape without
    // serializing source vertex ids through the worker boundary.
    cornerIndices: [0, 1, 2] as [number, number, number],
    sourceVertexIds: ['', '', ''] as [string, string, string],
    baseColor: [...source.baseColor] as Rgba,
    textureId: source.textureId,
    slot: source.slot,
    uvs:
      source.uvs === null
        ? null
        : (source.uvs.map((uv) => ({ u: uv.u, v: uv.v })) as [Uv, Uv, Uv]),
  }))
}

const EMPTY_TEXTURE_PIXELS = new Uint8Array(0)
const PLACEHOLDER_NORMAL_MAP = {} as TextureNormalMap

function expandTextures(
  payload: readonly WeldPostUnionTexturePayload[],
): TextureRecord[] {
  return payload.map((texture) => ({
    id: texture.id,
    ownerPartId: texture.ownerPartId,
    width: texture.width,
    height: texture.height,
    pixels: texture.pixels ?? EMPTY_TEXTURE_PIXELS,
    ...(texture.hasNormalMap ? { normalMap: PLACEHOLDER_NORMAL_MAP } : {}),
  }))
}

/**
 * Execute one post-union job synchronously (inside the worker, or inline for
 * environments without a worker). Staged failures match the editor pipeline;
 * `signal` is checked before each phase and inside the bake loops.
 */
export function runWeldPostUnionJob(
  request: WeldPostUnionRequest,
  options: WeldPostUnionJobOptions = {},
): WeldPostUnionJobResult {
  const now = options.now ?? phaseNowMs
  const startedAt = now()
  const metrics = createJobMetrics()
  const signal = options.signal

  const enterPhase = (phase: WeldPostUnionPhase): boolean => {
    options.onPhase?.(phase)
    return !(signal?.aborted ?? false)
  }
  const cancelled = (
    stage: WeldPostUnionFailureStage,
  ): WeldPostUnionFailure =>
    failure('cancelled', stage, 'Weld surface job was cancelled', metrics, now, startedAt)

  if (!enterPhase('exterior')) {
    return cancelled('exterior')
  }
  const exteriorStarted = now()
  let exterior: ReturnType<typeof reconstructWeldExteriorFromUnion>
  try {
    exterior = reconstructWeldExteriorFromUnion(
      {
        positions: request.union.positions,
        triangleIndices: request.union.triangleIndices,
        sourceTriangleIndices: request.union.sourceTriangleIndices,
        tolerance: request.union.tolerance,
      },
      expandSourceTriangles(request.sourceTriangles),
      {
        idPrefix: request.destinationPartId,
        reservedIds: request.reservedIds,
        destinationPartId: request.destinationPartId,
        sourceTrianglePositions: request.sourceTrianglePositions,
      },
    )
  } finally {
    metrics.phases.reconstructionMs = now() - exteriorStarted
  }
  if (!exterior.ok) {
    return failure(
      'failed',
      'exterior',
      exterior.message,
      metrics,
      now,
      startedAt,
    )
  }

  if (!enterPhase('surface-mapping')) {
    return cancelled('surface-mapping')
  }
  const mappingStarted = now()
  let mapped: ReturnType<typeof mapWeldExteriorSurfaces>
  try {
    mapped = mapWeldExteriorSurfaces(exterior, {
      destinationPartId: request.destinationPartId,
      tolerance: request.tolerance,
    })
  } finally {
    metrics.phases.mappingMs = now() - mappingStarted
  }
  if (!mapped.ok) {
    return failure(
      'failed',
      'surface-mapping',
      mapped.message,
      metrics,
      now,
      startedAt,
    )
  }

  if (!enterPhase('rasterization')) {
    return cancelled('bake')
  }
  const bakeStarted = now()
  const textures = expandTextures(request.textures)
  const bakeResult = bakeWeldSurfacesWithMetrics(mapped, textures, {
    ...request.bakeOptions,
    ownerPartId: request.destinationPartId,
    signal,
  })
  metrics.phases.rasterMs = now() - bakeStarted
  metrics.bake = bakeResult.metrics
  if (!bakeResult.result.ok) {
    if (bakeResult.result.code === 'cancelled') {
      return cancelled('bake')
    }
    return failure(
      'failed',
      'bake',
      bakeResult.result.message,
      metrics,
      now,
      startedAt,
      bakeResult.result.code,
    )
  }
  if (signal?.aborted) {
    return cancelled('bake')
  }

  const baked = bakeResult.result
  const bakeCounters = bakeResult.metrics.counters
  const exteriorFragments = exterior.faces.reduce(
    (count, face) => count + face.fragments.length,
    0,
  )
  metrics.phases.totalMs = now() - startedAt
  return {
    ok: true,
    mesh: baked.mesh,
    textureAdditions: baked.textureAdditions,
    solidCount: mapped.solidCount,
    textureCount: mapped.textureCount,
    bakedCount: baked.bakedCount,
    counters: {
      exteriorFaces: exterior.faceCount,
      exteriorVertices: exterior.vertexCount,
      exteriorFragments,
      solidFaces: mapped.solidCount,
      textureFaces: mapped.textureCount,
      bakeFaces: mapped.bakeCount,
      bakeIslands: bakeCounters.bakeFaces,
      rasterizedTexels: bakeCounters.rasterizedTexels,
      sampledTexels: bakeCounters.sampledTexels,
      nearestFillTexels: bakeCounters.nearestFillTexels,
      partialCoverageIslands: bakeCounters.partialCoverageIslands,
      sliverFallbackIslands: bakeCounters.sliverFallbackIslands,
      gutterTexels: bakeCounters.gutterTexels,
      texturedFragments: bakeCounters.texturedFragments,
      sheetWidth: bakeCounters.sheetWidth,
      sheetHeight: bakeCounters.sheetHeight,
      sheetTexels: bakeCounters.sheetTexels,
      sheetBytes: bakeCounters.sheetBytes,
    },
    metrics,
  }
}

// ---- Owned request construction ------------------------------------------------

export interface BuildWeldPostUnionRequestInput {
  requestId?: number
  union: Pick<
    WeldUnionSuccess,
    'positions' | 'triangleIndices' | 'sourceTriangleIndices' | 'tolerance'
  >
  sourceTriangles: readonly WeldSourceTriangle[]
  operands: readonly Pick<WeldOperand, 'positions' | 'triangleIndices'>[]
  reservedIds: readonly string[]
  destinationPartId: string
  tolerance: number
  textures: readonly TextureRecord[]
  bakeOptions?: WeldPostUnionBakeOptions
}

export interface BuiltWeldPostUnionRequest {
  request: WeldPostUnionRequest
  /** Byte length of all owned typed-array buffers sent (transferables). */
  requestBytes: number
  sourceTextureCount: number
  sourceTextureBytes: number
}

let nextRequestId = 1

function copyBakeKnobs(
  options: WeldPostUnionBakeOptions | undefined,
): WeldPostUnionBakeOptions {
  if (options === undefined) return {}
  return {
    ...(options.gutter === undefined ? {} : { gutter: options.gutter }),
    ...(options.maxAxis === undefined ? {} : { maxAxis: options.maxAxis }),
    ...(options.maxPixels === undefined ? {} : { maxPixels: options.maxPixels }),
    ...(options.minimumIslandSize === undefined
      ? {}
      : { minimumIslandSize: options.minimumIslandSize }),
    ...(options.densityScale === undefined
      ? {}
      : { densityScale: options.densityScale }),
    ...(options.sheetTextureId === undefined
      ? {}
      : { sheetTextureId: options.sheetTextureId }),
  }
}

/**
 * Build the owned, minimal worker request for one post-union attempt. Every
 * typed array is a fresh copy; source texture pixels are copied only for
 * textures referenced by source triangles that survived into the union output.
 * The caller may transfer the returned buffers without touching the document.
 */
export function buildWeldPostUnionRequest(
  input: BuildWeldPostUnionRequestInput,
): BuiltWeldPostUnionRequest {
  const requestId = input.requestId ?? nextRequestId++
  const union = input.union
  const sourceTriangles = input.sourceTriangles

  const usedSourceIndices = new Set<number>()
  let malformedSourceIndex = false
  const sourceTriangleIndices = Uint32Array.from(union.sourceTriangleIndices)
  for (const index of sourceTriangleIndices) {
    if (
      Number.isInteger(index) &&
      index >= 0 &&
      index < sourceTriangles.length
    ) {
      usedSourceIndices.add(index)
    } else {
      malformedSourceIndex = true
    }
  }

  // Source triangle corner positions are needed only to interpolate UVs for
  // textured source triangles that survive into the union output.
  const sourceTrianglePositions: Array<Float64Array | null> = new Array(
    sourceTriangles.length,
  ).fill(null)
  let globalIndex = 0
  for (const operand of input.operands) {
    const triCount = Math.floor(operand.triangleIndices.length / 3)
    for (let triangle = 0; triangle < triCount; triangle += 1) {
      const index = globalIndex
      globalIndex += 1
      if (index >= sourceTriangles.length) break
      const source = sourceTriangles[index]
      if (source === undefined || source.uvs === null) continue
      if (!malformedSourceIndex && !usedSourceIndices.has(index)) continue
      const flat = new Float64Array(9)
      for (let corner = 0; corner < 3; corner += 1) {
        const vertex = operand.triangleIndices[triangle * 3 + corner]
        flat[corner * 3] = operand.positions[vertex * 3]
        flat[corner * 3 + 1] = operand.positions[vertex * 3 + 1]
        flat[corner * 3 + 2] = operand.positions[vertex * 3 + 2]
      }
      sourceTrianglePositions[index] = flat
    }
  }

  const referencedTextureIds = new Set<string>()
  if (malformedSourceIndex) {
    for (const source of sourceTriangles) {
      if (source.textureId !== null) referencedTextureIds.add(source.textureId)
    }
  } else {
    for (const index of usedSourceIndices) {
      const source = sourceTriangles[index]
      if (source?.textureId != null) referencedTextureIds.add(source.textureId)
    }
  }

  let sourceTextureCount = 0
  let sourceTextureBytes = 0
  const textures: WeldPostUnionTexturePayload[] = input.textures.map(
    (texture) => {
      const referenced = referencedTextureIds.has(texture.id)
      let pixels: Uint8Array | null = null
      if (referenced) {
        pixels = new Uint8Array(texture.pixels)
        sourceTextureCount += 1
        sourceTextureBytes += pixels.byteLength
      }
      return {
        id: texture.id,
        ownerPartId: texture.ownerPartId,
        width: texture.width,
        height: texture.height,
        pixels,
        hasNormalMap: texture.normalMap !== undefined,
      }
    },
  )

  const request: WeldPostUnionRequest = {
    type: 'weld-post-union',
    requestId,
    union: {
      positions: Float64Array.from(union.positions),
      triangleIndices: Uint32Array.from(union.triangleIndices),
      sourceTriangleIndices,
      tolerance:
        typeof union.tolerance === 'number' &&
        Number.isFinite(union.tolerance)
          ? union.tolerance
          : input.tolerance,
    },
    tolerance: input.tolerance,
    destinationPartId: input.destinationPartId,
    sourceTriangles: sourceTriangles.map((source) => ({
      partId: source.partId,
      faceId: source.faceId,
      faceTriangleIndex: source.faceTriangleIndex,
      baseColor: [...source.baseColor] as Rgba,
      textureId: source.textureId,
      slot: source.slot,
      uvs:
        source.uvs === null
          ? null
          : (source.uvs.map((uv) => ({ u: uv.u, v: uv.v })) as [
              Uv,
              Uv,
              Uv,
            ]),
    })),
    sourceTrianglePositions,
    reservedIds: [...input.reservedIds],
    textures,
    bakeOptions: copyBakeKnobs(input.bakeOptions),
  }

  let requestBytes = 0
  for (const buffer of weldPostUnionTransferables(request)) {
    requestBytes += buffer.byteLength
  }
  return {
    request,
    requestBytes,
    sourceTextureCount,
    sourceTextureBytes,
  }
}

/** Transferable buffers owned by a request (full-buffer views only). */
export function weldPostUnionTransferables(
  request: WeldPostUnionRequest,
): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>()
  const add = (view: ArrayBufferView | null | undefined): void => {
    if (view === null || view === undefined) return
    const buffer = view.buffer
    if (
      buffer instanceof ArrayBuffer &&
      view.byteOffset === 0 &&
      view.byteLength === buffer.byteLength
    ) {
      buffers.add(buffer)
    }
  }
  add(request.union.positions)
  add(request.union.triangleIndices)
  add(request.union.sourceTriangleIndices)
  for (const entry of request.sourceTrianglePositions) add(entry)
  for (const texture of request.textures) add(texture.pixels)
  return [...buffers]
}

// ---- Worker client --------------------------------------------------------------

export interface WeldPostUnionWorkerLike {
  postMessage(message: unknown, transfer?: readonly Transferable[]): void
  terminate(): void
  addEventListener(
    type: 'message' | 'error',
    listener: (event: { data?: unknown; message?: string }) => void,
  ): void
  removeEventListener(
    type: 'message' | 'error',
    listener: (event: { data?: unknown; message?: string }) => void,
  ): void
}

export type WeldPostUnionInfrastructureFailureKind =
  | 'worker-error'
  | 'malformed-response'
  | 'dispatch-failed'
  | 'timeout'

export type WeldPostUnionRunResult =
  | WeldPostUnionSuccess
  | WeldPostUnionFailure
  | {
      ok: false
      kind: WeldPostUnionInfrastructureFailureKind
      stage: 'surface-worker'
      message: string
    }

export interface RunWeldPostUnionOptions {
  signal?: AbortSignal
  timeoutMs?: number
  workerFactory?: () => WeldPostUnionWorkerLike
  onPhase?: (phase: WeldPostUnionPhase) => void
  now?: () => number
}

export interface WeldPostUnionHandle {
  promise: Promise<WeldPostUnionRunResult>
  cancel: () => void
}

function defaultPostUnionWorkerFactory(): WeldPostUnionWorkerLike {
  return new Worker(new URL('./weldPostUnion.worker.ts', import.meta.url), {
    type: 'module',
  }) as unknown as WeldPostUnionWorkerLike
}

function isPhase(value: unknown): value is WeldPostUnionPhase {
  return (
    value === 'exterior' ||
    value === 'surface-mapping' ||
    value === 'rasterization'
  )
}

function phaseToStage(
  phase: WeldPostUnionPhase | null,
): WeldPostUnionFailureStage {
  if (phase === 'surface-mapping') return 'surface-mapping'
  if (phase === 'rasterization') return 'bake'
  return 'exterior'
}

function isPostUnionWorkerResult(
  value: unknown,
): value is WeldPostUnionWorkerResult {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { ok?: unknown; kind?: unknown; message?: unknown }
  if (candidate.ok === true) {
    const success = value as Partial<WeldPostUnionSuccess>
    return (
      typeof success.mesh === 'object' &&
      success.mesh !== null &&
      Array.isArray(success.mesh.vertices) &&
      Array.isArray(success.mesh.faces) &&
      Array.isArray(success.textureAdditions) &&
      typeof success.counters === 'object' &&
      success.counters !== null &&
      typeof success.metrics === 'object' &&
      success.metrics !== null
    )
  }
  if (candidate.ok !== false) return false
  if (candidate.kind === 'worker-error') {
    return typeof candidate.message === 'string'
  }
  if (candidate.kind !== 'failed' && candidate.kind !== 'cancelled') {
    return false
  }
  return (
    typeof candidate.message === 'string' &&
    (candidate as { stage?: unknown }).stage !== undefined
  )
}

/**
 * Run the post-union job in a fresh bundled worker (or the same pure job
 * inline when the host has no global Worker). The worker is terminated
 * exactly once on every terminal path; cancellation resolves with the
 * phase-appropriate cancelled failure and never rejects.
 */
export function runWeldPostUnion(
  request: WeldPostUnionRequest,
  options: RunWeldPostUnionOptions = {},
): WeldPostUnionHandle {
  let resolvePromise!: (result: WeldPostUnionRunResult) => void
  const promise = new Promise<WeldPostUnionRunResult>((resolve) => {
    resolvePromise = resolve
  })
  const now = options.now ?? phaseNowMs
  const controller = new AbortController()
  let settled = false
  let worker: WeldPostUnionWorkerLike | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let currentPhase: WeldPostUnionPhase | null = null

  const settle = (result: WeldPostUnionRunResult): void => {
    if (settled) return
    settled = true
    if (timer !== null) clearTimeout(timer)
    if (options.signal !== undefined) {
      options.signal.removeEventListener('abort', onExternalAbort)
    }
    controller.signal.removeEventListener('abort', onAbort)
    if (worker !== null) {
      const active = worker
      worker = null
      active.removeEventListener('message', onMessage)
      active.removeEventListener('error', onError)
      active.terminate()
    }
    resolvePromise(result)
  }

  const onExternalAbort = (): void => {
    controller.abort()
  }
  const onAbort = (): void => {
    settle({
      ok: false,
      kind: 'cancelled',
      stage: phaseToStage(currentPhase),
      message: 'Weld surface job was cancelled',
    })
  }
  const onMessage = (event: { data?: unknown }): void => {
    const data = event.data as
      | WeldPostUnionPhaseMessage
      | WeldPostUnionResponse
      | null
    if (
      data !== null &&
      typeof data === 'object' &&
      data.type === 'weld-post-union-phase'
    ) {
      if (
        data.requestId !== request.requestId ||
        !isPhase(data.phase)
      ) {
        settle({
          ok: false,
          kind: 'malformed-response',
          stage: 'surface-worker',
          message: 'Weld surface worker sent a malformed phase message',
        })
        return
      }
      currentPhase = data.phase
      options.onPhase?.(data.phase)
      return
    }
    if (
      data === null ||
      typeof data !== 'object' ||
      data.type !== 'weld-post-union-result' ||
      data.requestId !== request.requestId ||
      !isPostUnionWorkerResult(data.result)
    ) {
      settle({
        ok: false,
        kind: 'malformed-response',
        stage: 'surface-worker',
        message: 'Weld surface worker returned a malformed response',
      })
      return
    }
    settle(data.result)
  }
  const onError = (event: { message?: string }): void => {
    settle({
      ok: false,
      kind: 'worker-error',
      stage: 'surface-worker',
      message: `Weld surface worker failed: ${event.message ?? 'unknown worker error'}`,
    })
  }

  if (options.signal?.aborted) {
    settle({
      ok: false,
      kind: 'cancelled',
      stage: 'exterior',
      message: 'Weld surface job was cancelled',
    })
    return { promise, cancel: () => {} }
  }
  if (options.signal !== undefined) {
    options.signal.addEventListener('abort', onExternalAbort, { once: true })
  }
  controller.signal.addEventListener('abort', onAbort, { once: true })

  const inline =
    options.workerFactory === undefined && typeof Worker === 'undefined'
  if (inline) {
    queueMicrotask(() => {
      if (settled) return
      try {
        const result = runWeldPostUnionJob(request, {
          signal: controller.signal,
          onPhase: (phase) => {
            currentPhase = phase
            options.onPhase?.(phase)
          },
          now,
        })
        settle(result)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        settle({
          ok: false,
          kind: 'failed',
          stage: 'exterior',
          message: `Weld surface job failed: ${message}`,
        })
      }
    })
    return {
      promise,
      cancel: () => {
        if (!settled) controller.abort()
      },
    }
  }

  try {
    worker = (options.workerFactory ?? defaultPostUnionWorkerFactory)()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    settle({
      ok: false,
      kind: 'worker-error',
      stage: 'surface-worker',
      message: `Could not start the Weld surface worker: ${message}`,
    })
    return { promise, cancel: () => {} }
  }
  worker.addEventListener('message', onMessage)
  worker.addEventListener('error', onError)
  if (
    options.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
  ) {
    timer = setTimeout(() => {
      settle({
        ok: false,
        kind: 'timeout',
        stage: 'surface-worker',
        message: 'Weld surface job timed out in the worker',
      })
    }, options.timeoutMs)
  }
  try {
    worker.postMessage(request, weldPostUnionTransferables(request))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    settle({
      ok: false,
      kind: 'dispatch-failed',
      stage: 'surface-worker',
      message: `Could not dispatch the Weld surface job: ${message}`,
    })
  }
  return {
    promise,
    cancel: () => {
      if (settled) return
      controller.abort()
    },
  }
}

/** Reserved ids that can collide with the exterior's deterministic ids. */
export function filterWeldReservedIds(
  document: ProjectDocument,
  selectedIds: ReadonlySet<string>,
  destinationPartId: string,
): string[] {
  const vertexPrefix = `${destinationPartId}-vertex-`
  const facePrefix = `${destinationPartId}-face-`
  const reserved: string[] = []
  for (const part of document.parts) {
    if (selectedIds.has(part.id)) continue
    for (const vertex of part.mesh.vertices) {
      if (vertex.id.startsWith(vertexPrefix)) reserved.push(vertex.id)
    }
    for (const face of part.mesh.faces) {
      if (face.id.startsWith(facePrefix)) reserved.push(face.id)
    }
  }
  return reserved
}
