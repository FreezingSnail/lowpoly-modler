/**
 * App-level Weld Parts action: fuse selected sibling solid parts into one
 * editable, painted exterior as exactly one undo step.
 *
 * The action drives the committed Weld pipeline against an immutable
 * committed snapshot captured at invocation:
 *
 * 1. `prepareWeldOperands` validates every selected part as a closed solid in
 *    the destination frame (`weldOperands.ts`).
 * 2. `runWeldUnion` runs the attributable Manifold union in the bundled local
 *    worker (`weldKernel.ts` / `weldKernel.worker.ts`); the worker is
 *    terminated on success, failure, timeout and cancellation.
 * 3. A second cancellable local worker job (`weldPostUnion.ts` /
 *    `weldPostUnion.worker.ts`) reconstructs the editable exterior polygons
 *    (`weldExterior.ts`), transfers compatible paint and classifies mixed
 *    paint as bake requests (`weldSurfaceMapping.ts`), and rasterizes those
 *    requests into a new editable sheet (`weldSurfaceBake.ts`). It owns
 *    minimal copied inputs and is terminated exactly once on every terminal
 *    path; phase timings (`union`, `reconstruction`, `mapping`, `raster`,
 *    `transfer`) and deterministic counters are reported on the candidate and
 *    applied result.
 *
 * Nothing is committed until the whole pipeline succeeds and the captured
 * context still matches the live editor: the operation identity, the project
 * generation, the session revision (and document snapshot identity), and the
 * caller's selection check (`isCurrent`) are all re-verified synchronously
 * before the single `EditorSession.apply`. A stale, cancelled or failed weld
 * therefore leaves the active document, revision, history and paint exactly
 * as they are. The destination part keeps its id, name, pivot, transform and
 * parent; consumed parts are removed; textures owned by consumed parts move
 * to the destination while any surviving face still references them, and
 * affected textures with no surviving reference are pruned.
 *
 * Join Parts and Join Faces keep their existing actions untouched.
 */

import {
  hasAuthoredFaceFlags,
  type Face,
  type Mesh,
  type MeshVertex,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
} from './document'
import { faceNormal } from './faceGeometry'
import { editableBlockReason, type PartViewState } from './editability'
import { directlyKeyedPartIds } from './joinParts'
import type { EditorSession } from './session'
import { skinBlockReasonForIds } from './partSkin'
import {
  prepareWeldOperands,
  type WeldOperand,
} from './weldOperands'
import {
  runWeldUnion,
  type RunWeldUnionOptions,
  type WeldUnionFailureKind,
  type WeldUnionHandle,
} from './weldKernel'
import {
  buildWeldPostUnionRequest,
  filterWeldReservedIds,
  runWeldPostUnion,
  type RunWeldPostUnionOptions,
  type WeldPostUnionHandle,
  type WeldPostUnionInfrastructureFailureKind,
  type WeldPostUnionRequest,
  type WeldPostUnionRunResult,
  type WeldPostUnionWorkerLike,
} from './weldPostUnion'
import type {
  WeldSurfaceBakeMetrics,
  WeldSurfaceBakeOptions,
} from '../paint/weldSurfaceBake'

/** Serializable bake knobs (callbacks/signals cannot cross the worker). */
export type WeldPartsBakeOptions = Omit<
  WeldSurfaceBakeOptions,
  'ownerPartId' | 'signal' | 'onPhase'
>

/** Pipeline phase names reported by the Weld metrics. */
export type WeldPipelinePhase =
  | 'union'
  | 'exterior'
  | 'surface-mapping'
  | 'rasterization'
  | 'transfer'

export interface WeldPhaseTimings {
  unionMs: number
  reconstructionMs: number
  mappingMs: number
  rasterMs: number
  transferMs: number
  totalMs: number
}

/** Deterministic work counts for reporting one Weld candidate. */
export interface WeldPipelineCounters {
  operandParts: number
  sourceTriangles: number
  unionVertices: number
  unionTriangles: number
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
  sourceTextureCount: number
  sourceTextureBytes: number
  /** Owned typed-array buffer bytes copied/transferred into the job. */
  requestBytes: number
  /** Transferred response buffer bytes (new bake sheet pixels). */
  responseBytes: number
}

/** Phase timings, deterministic counters and bake sub-phase metrics. */
export interface WeldPipelineMetrics {
  phases: WeldPhaseTimings
  counters: WeldPipelineCounters
  bake?: WeldSurfaceBakeMetrics
}

function metricsNowMs(): number {
  if (
    typeof performance !== 'undefined' &&
    typeof performance.now === 'function'
  ) {
    return performance.now()
  }
  return Date.now()
}

/** Selection and view state needed to judge a Weld attempt. */
export interface WeldPartsSelection {
  document: ProjectDocument
  partIds: readonly string[]
  destinationId: string | null
  viewState: PartViewState
}

/** How the attempt ended. Blocked/cancelled/stale/failed change nothing. */
export type WeldPartsActionKind =
  | 'applied'
  | 'blocked'
  | 'cancelled'
  | 'stale'
  | 'failed'

/** Inputs required to run Weld from the editor. */
export interface WeldPartsActionInput {
  session: EditorSession
  partIds: readonly string[]
  destinationId: string | null
  viewState: PartViewState
  /** Live lock and visibility state, read again immediately before commit. */
  getViewState?: () => PartViewState
  /**
   * Caller-owned operation identity (monotonic per Weld invocation). When
   * omitted the action allocates one from its own counter; either way the
   * identity is reported on the handle so late completions can be matched.
   */
  operationId?: number
  /**
   * Project generation captured by the caller at invocation, paired with
   * `getProjectGeneration` for the commit-time check. The App supplies both
   * from `projectGenerationRef`.
   */
  projectGeneration?: number
  getProjectGeneration?: () => number
  /**
   * Caller-side currency check evaluated at commit time (for example: the
   * operation is still the latest Weld and the selection is unchanged).
   * Returning false discards the prepared result as stale.
   */
  isCurrent?: () => boolean
  /** AbortSignal that cancels the in-flight union, like `handle.cancel()`. */
  signal?: AbortSignal
  /** Union timeout forwarded to the worker client. */
  timeoutMs?: number
  /**
   * Union runner override, injectable for tests. Defaults to `runWeldUnion`
   * (the bundled local worker); production callers should not set this.
   */
  runUnion?: (
    operands: readonly WeldOperand[],
    options: RunWeldUnionOptions,
  ) => WeldUnionHandle
  /** Worker factory forwarded to the default union runner (tests). */
  workerFactory?: RunWeldUnionOptions['workerFactory']
  /**
   * Post-union runner override, injectable for tests. Defaults to
   * `runWeldPostUnion` (the bundled local surface worker).
   */
  runPostUnion?: (
    request: WeldPostUnionRequest,
    options: RunWeldPostUnionOptions,
  ) => WeldPostUnionHandle
  /** Worker factory for the default post-union runner (tests). */
  postUnionWorkerFactory?: () => WeldPostUnionWorkerLike
  /** Bake knobs (sheet sizing, gutter, limits); owner is forced to destination. */
  bakeOptions?: WeldPartsBakeOptions
}

/** User-facing outcome of one Weld attempt. */
export interface WeldPartsActionResult {
  applied: boolean
  kind: WeldPartsActionKind
  /** Operation identity captured for this attempt. */
  operationId: number
  /** Destination part kept selected after success; null otherwise. */
  destinationId: string | null
  /** Status line explaining success or the exact terminal reason. */
  status: string
  /** Editable polygon count of the selected parts before the weld. */
  beforeFaceCount: number
  /** Editable polygon count of the fused exterior after a successful weld. */
  afterFaceCount: number | null
  /** Parts consumed into the destination (empty unless applied). */
  consumedPartIds: readonly string[]
  /** Faces whose paint was baked onto the new sheet (0 unless applied). */
  bakedCount: number
  /** Faces transferred as one solid colour (0 unless applied). */
  solidCount: number
  /** Faces transferred with a direct texture mapping (0 unless applied). */
  textureCount: number
  /**
   * Whether any source face carried authored smooth/two-sided settings.
   * The rebuilt exterior always starts flat and single-sided, and the
   * applied status line calls that reset out when this is true.
   */
  authoredFaceSettingsReset: boolean
  /** Phase timings and deterministic counters (present when applied). */
  metrics?: WeldPipelineMetrics
}

/** Cancellable handle for an in-flight Weld. `promise` never rejects. */
export interface WeldPartsActionHandle {
  operationId: number
  promise: Promise<WeldPartsActionResult>
  cancel: () => void
}

let nextOperationId = 1

/**
 * Human-readable reason the current selection cannot be welded, or null when
 * it can. Mirrors the Join Parts rules (siblings, destination among the
 * selection, visible, unlocked, no direct animation keys) so an invalid
 * action never spawns the worker, builds a snapshot, or advances history.
 */
export function describeWeldPartsSelection(
  selection: WeldPartsSelection,
): string | null {
  const { document, partIds, destinationId, viewState } = selection

  if (partIds.length < 2) {
    return 'Select two or more sibling parts to weld'
  }

  const uniqueIds = new Set(partIds)
  if (uniqueIds.size !== partIds.length) {
    return 'Cannot weld duplicate parts'
  }

  if (destinationId === null) {
    return 'Choose a destination part'
  }
  if (!uniqueIds.has(destinationId)) {
    return 'Weld destination must be one of the selected parts'
  }

  const partsById = new Map(
    document.parts.map((part) => [part.id, part] as const),
  )
  const selected = partIds.map((partId) => partsById.get(partId))
  if (selected.some((part) => part === undefined)) {
    return 'Selection changed · choose available parts again'
  }

  const parts = selected as NonNullable<(typeof selected)[number]>[]
  const parentGroupId = parts[0].parentGroupId
  if (parts.some((part) => part.parentGroupId !== parentGroupId)) {
    return 'Weld needs sibling parts under one parent'
  }

  for (const part of parts) {
    const blockReason = editableBlockReason(part.id, viewState)
    if (blockReason !== null) {
      return blockReason
    }
  }

  const skinReason = skinBlockReasonForIds(document, partIds, 'merge')
  if (skinReason !== null) {
    return skinReason
  }

  const keyedPartIds = directlyKeyedPartIds(document)
  const keyed = parts.find((part) => keyedPartIds.has(part.id))
  if (keyed !== undefined) {
    return `Cannot weld ${keyed.name}: remove its animation keys first`
  }

  return null
}

/**
 * Build the welded document from a committed snapshot: the destination keeps
 * its record with the fused mesh, consumed parts are removed, texture
 * ownership moves to the destination for every texture a surviving face
 * still references, and affected textures left with no surviving reference
 * are pruned. Unrelated parts, textures and clips pass through untouched.
 */
export function applyWeldResultToDocument(
  document: ProjectDocument,
  input: {
    partIds: readonly string[]
    destinationId: string
    mesh: Mesh
    textureAdditions: readonly TextureRecord[]
  },
): ProjectDocument {
  const { partIds, destinationId, mesh, textureAdditions } = input
  const consumedIds = new Set(
    partIds.filter((partId) => partId !== destinationId),
  )
  const selectedIds = new Set(partIds)

  const parts = document.parts.flatMap<PartRecord>((part) => {
    if (part.id === destinationId) {
      return [{ ...part, mesh }]
    }
    if (consumedIds.has(part.id)) {
      return []
    }
    return [part]
  })

  const referencedTextureIds = new Set<string>()
  for (const part of parts) {
    for (const face of part.mesh.faces) {
      if (face.textureId !== null) {
        referencedTextureIds.add(face.textureId)
      }
    }
  }

  const additionIds = new Set(textureAdditions.map((texture) => texture.id))
  const textures: TextureRecord[] = []
  for (const texture of document.textures) {
    if (additionIds.has(texture.id)) {
      continue
    }
    const affected = selectedIds.has(texture.ownerPartId)
    if (affected && !referencedTextureIds.has(texture.id)) {
      // Owned by a welded-away part (or the destination's replaced mesh)
      // and no surviving face references it: prune rather than leak.
      continue
    }
    textures.push(
      consumedIds.has(texture.ownerPartId)
        ? { ...texture, ownerPartId: destinationId }
        : texture,
    )
  }
  for (const addition of textureAdditions) {
    textures.push(
      consumedIds.has(addition.ownerPartId)
        ? { ...addition, ownerPartId: destinationId }
        : addition,
    )
  }

  return { ...document, parts, textures }
}

function isFinitePoint(value: unknown): value is { x: number; y: number; z: number } {
  if (typeof value !== 'object' || value === null) return false
  const point = value as { x?: unknown; y?: unknown; z?: unknown }
  return (
    typeof point.x === 'number' &&
    Number.isFinite(point.x) &&
    typeof point.y === 'number' &&
    Number.isFinite(point.y) &&
    typeof point.z === 'number' &&
    Number.isFinite(point.z)
  )
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Independently verify a reconstructed worker candidate before it can be
 * exposed or committed:
 * - mesh: unique finite vertices, valid face loops and finite colors/UVs;
 * - winding: closed, consistently oriented face loops with positive outward
 *   signed volume;
 * - paint: every mapped face names a known source or newly baked texture with
 *   a valid slot/UV list, and every texture addition owns exact pixel bytes
 *   matching its dimensions with the reported solid/texture/baked counts.
 * Returns a human-readable failure or null when the candidate is coherent.
 */
export function verifyWeldCandidateResult(input: {
  mesh: Mesh
  textureAdditions: readonly TextureRecord[]
  solidCount: number
  textureCount: number
  bakedCount: number
  destinationPartId: string
  sourceTextures: readonly TextureRecord[]
}): string | null {
  const { mesh, textureAdditions } = input
  if (
    typeof mesh !== 'object' ||
    mesh === null ||
    !Array.isArray(mesh.vertices) ||
    !Array.isArray(mesh.faces)
  ) {
    return 'Weld candidate mesh is malformed'
  }
  if (
    !Array.isArray(textureAdditions) ||
    !Array.isArray(input.sourceTextures)
  ) {
    return 'Weld candidate paint additions are malformed'
  }

  const sourceTextureIds = new Set<string>()
  for (const texture of input.sourceTextures) {
    if (typeof texture.id === 'string' && texture.id.length > 0) {
      sourceTextureIds.add(texture.id)
    }
  }
  const additionIds = new Set<string>()
  for (const addition of textureAdditions) {
    if (
      typeof addition !== 'object' ||
      addition === null ||
      typeof addition.id !== 'string' ||
      addition.id.length === 0
    ) {
      return 'Weld candidate texture addition has no id'
    }
    if (additionIds.has(addition.id) || sourceTextureIds.has(addition.id)) {
      return `Weld candidate texture addition "${addition.id}" collides with an existing texture id`
    }
    if (addition.ownerPartId !== input.destinationPartId) {
      return `Weld candidate texture addition "${addition.id}" is not owned by the destination`
    }
    if (
      !Number.isSafeInteger(addition.width) ||
      !Number.isSafeInteger(addition.height) ||
      addition.width <= 0 ||
      addition.height <= 0
    ) {
      return `Weld candidate texture addition "${addition.id}" has invalid dimensions`
    }
    if (
      !(addition.pixels instanceof Uint8Array) ||
      addition.pixels.byteLength !== addition.width * addition.height * 4
    ) {
      return `Weld candidate texture addition "${addition.id}" pixels do not match its dimensions`
    }
    additionIds.add(addition.id)
  }

  const positions = new Map<string, { x: number; y: number; z: number }>()
  const vertices = mesh.vertices as unknown as MeshVertex[]
  for (const vertex of vertices) {
    if (
      typeof vertex !== 'object' ||
      vertex === null ||
      typeof vertex.id !== 'string' ||
      vertex.id.length === 0
    ) {
      return 'Weld candidate vertex has no id'
    }
    if (positions.has(vertex.id)) {
      return `Weld candidate has duplicate vertex id "${vertex.id}"`
    }
    if (!isFinitePoint(vertex.position)) {
      return `Weld candidate vertex "${vertex.id}" is not finite`
    }
    positions.set(vertex.id, vertex.position)
  }
  if (positions.size === 0) return 'Weld candidate mesh has no vertices'

  const faces = mesh.faces as unknown as Face[]
  if (faces.length === 0) return 'Weld candidate mesh has no faces'
  const seenFaceIds = new Set<string>()
  const directedEdges = new Map<string, number>()
  let solidFaces = 0
  let textureFaces = 0
  let bakedFaces = 0
  let signedVolume = 0

  for (const face of faces) {
    if (
      typeof face !== 'object' ||
      face === null ||
      typeof face.id !== 'string' ||
      face.id.length === 0
    ) {
      return 'Weld candidate face has no id'
    }
    if (seenFaceIds.has(face.id)) {
      return `Weld candidate has duplicate face id "${face.id}"`
    }
    seenFaceIds.add(face.id)
    if (!Array.isArray(face.vertexIds) || face.vertexIds.length < 3) {
      return `Weld candidate face "${face.id}" has fewer than three corners`
    }
    const loop: string[] = []
    const corners: Array<{ x: number; y: number; z: number }> = []
    for (const vertexId of face.vertexIds) {
      if (typeof vertexId !== 'string') {
        return `Weld candidate face "${face.id}" has a non-string vertex id`
      }
      const position = positions.get(vertexId)
      if (position === undefined) {
        return `Weld candidate face "${face.id}" references unknown vertex "${vertexId}"`
      }
      loop.push(vertexId)
      corners.push(position)
    }
    if (
      !Array.isArray(face.baseColor) ||
      face.baseColor.length !== 4 ||
      !face.baseColor.every(isFiniteNumber)
    ) {
      return `Weld candidate face "${face.id}" has an invalid base colour`
    }
    const faceRecord = face as unknown as {
      textureId?: unknown
      slot?: unknown
      uvs?: unknown
    }
    if (faceRecord.textureId === null) {
      if (faceRecord.slot !== null || faceRecord.uvs !== null) {
        return `Weld candidate solid face "${face.id}" carries texture paint fields`
      }
      solidFaces += 1
    } else if (typeof faceRecord.textureId === 'string') {
      const textureId = faceRecord.textureId
      if (!sourceTextureIds.has(textureId) && !additionIds.has(textureId)) {
        return `Weld candidate face "${face.id}" paints with unknown texture "${textureId}"`
      }
      if (
        typeof faceRecord.slot !== 'number' ||
        !Number.isSafeInteger(faceRecord.slot) ||
        faceRecord.slot < 0
      ) {
        return `Weld candidate face "${face.id}" has an invalid paint slot`
      }
      if (
        !Array.isArray(faceRecord.uvs) ||
        faceRecord.uvs.length !== loop.length
      ) {
        return `Weld candidate face "${face.id}" paint UVs do not match its corners`
      }
      for (const uv of faceRecord.uvs) {
        if (
          typeof uv !== 'object' ||
          uv === null ||
          !isFiniteNumber((uv as { u?: unknown }).u) ||
          !isFiniteNumber((uv as { v?: unknown }).v)
        ) {
          return `Weld candidate face "${face.id}" has a non-finite UV`
        }
      }
      if (additionIds.has(textureId)) {
        bakedFaces += 1
      } else {
        textureFaces += 1
      }
    } else {
      return `Weld candidate face "${face.id}" has an invalid texture reference`
    }

    if (faceNormal(corners, 1e-12) === null) {
      return `Weld candidate face "${face.id}" is degenerate`
    }
    for (let index = 0; index < loop.length; index += 1) {
      const from = loop[index]
      const to = loop[(index + 1) % loop.length]
      if (from === to) {
        return `Weld candidate face "${face.id}" repeats a corner`
      }
      const key = `${from}\u0000${to}`
      directedEdges.set(key, (directedEdges.get(key) ?? 0) + 1)
    }
    const origin = corners[0]
    for (let index = 1; index + 1 < corners.length; index += 1) {
      const b = corners[index]
      const c = corners[index + 1]
      const crossX = b.y * c.z - b.z * c.y
      const crossY = b.z * c.x - b.x * c.z
      const crossZ = b.x * c.y - b.y * c.x
      signedVolume +=
        (origin.x * crossX + origin.y * crossY + origin.z * crossZ) / 6
    }
  }

  for (const [key, count] of directedEdges) {
    const [from, to] = key.split('\u0000')
    if (count !== 1 || (directedEdges.get(`${to}\u0000${from}`) ?? 0) !== 1) {
      return 'Weld candidate winding is not a closed consistently oriented shell'
    }
  }
  if (!(signedVolume > 0) || !Number.isFinite(signedVolume)) {
    return 'Weld candidate winding is not outward (non-positive signed volume)'
  }
  if (
    input.solidCount !== solidFaces ||
    input.textureCount !== textureFaces ||
    input.bakedCount !== bakedFaces ||
    solidFaces + textureFaces + bakedFaces !== faces.length
  ) {
    return 'Weld candidate paint counts do not match its reconstructed faces'
  }
  return null
}

/** Inputs for preparing one Weld candidate against an immutable document. */
export interface WeldPartsCandidateInput {
  /** Immutable input document; never mutated or committed by preparation. */
  document: ProjectDocument
  partIds: readonly string[]
  destinationId: string
  /** Cancels the in-flight union/post-union job; late completions discard. */
  signal?: AbortSignal
  /** End-to-end timeout forwarded to both worker stages. */
  timeoutMs?: number
  /**
   * Union runner override, injectable for tests. Defaults to `runWeldUnion`
   * (the bundled local worker); production callers should not set this.
   */
  runUnion?: (
    operands: readonly WeldOperand[],
    options: RunWeldUnionOptions,
  ) => WeldUnionHandle
  /** Worker factory forwarded to the default union runner (tests). */
  workerFactory?: RunWeldUnionOptions['workerFactory']
  /**
   * Post-union runner override, injectable for tests. Defaults to
   * `runWeldPostUnion` (the bundled local surface worker).
   */
  runPostUnion?: (
    request: WeldPostUnionRequest,
    options: RunWeldPostUnionOptions,
  ) => WeldPostUnionHandle
  /** Worker factory for the default post-union runner (tests). */
  postUnionWorkerFactory?: () => WeldPostUnionWorkerLike
  /** Bake knobs (sheet sizing, gutter, limits); owner is forced to destination. */
  bakeOptions?: WeldPartsBakeOptions
}

/** Pipeline stage a failed Weld candidate stopped at. */
export type WeldPartsCandidateStage =
  | 'operands'
  | 'union'
  | 'exterior'
  | 'surface-mapping'
  | 'bake'
  | 'surface-worker'

/**
 * Outcome of {@link prepareWeldPartsCandidate}. The success document is a
 * candidate only: callers re-verify their own binding (revision, project
 * generation, request grant, deadline and editability) synchronously and
 * then publish it exactly once, so a stale result can never leak in.
 */
export type WeldPartsCandidateResult =
  | {
      ok: true
      /** Candidate document with the fused destination mesh applied. */
      document: ProjectDocument
      mesh: Mesh
      textureAdditions: readonly TextureRecord[]
      consumedPartIds: readonly string[]
      beforeFaceCount: number
      afterFaceCount: number
      bakedCount: number
      solidCount: number
      textureCount: number
      /** Phase timings and deterministic counters for this candidate. */
      metrics: WeldPipelineMetrics
    }
  | {
      ok: false
      kind: 'failed' | 'cancelled'
      stage: WeldPartsCandidateStage
      message: string
      unionKind?: WeldUnionFailureKind
      /** Infrastructure failure kind from the post-union worker. */
      workerKind?: WeldPostUnionInfrastructureFailureKind
      /** Typed surface-bake failure code when the bake stage rejected. */
      code?: string
    }

/**
 * Prepare the Weld geometry and paint for `partIds` against the immutable
 * `document`: validate operands, run the cancellable solid union, rebuild
 * the exterior, transfer/bake paint, and apply the result to a candidate
 * copy of the document. Nothing is committed and the input document is
 * never mutated; cancelling `signal` terminates the union job and any late
 * completion resolves as cancelled instead of a usable candidate.
 */
export async function prepareWeldPartsCandidate(
  input: WeldPartsCandidateInput,
): Promise<WeldPartsCandidateResult> {
  const { document, partIds, destinationId } = input
  const cancelled = (
    stage: WeldPartsCandidateStage = 'union',
  ): WeldPartsCandidateResult => ({
    ok: false,
    kind: 'cancelled',
    stage,
    message: 'Weld was cancelled',
  })

  if (input.signal?.aborted) {
    return cancelled()
  }

  const skinReason = skinBlockReasonForIds(document, partIds, 'merge')
  if (skinReason !== null) {
    return { ok: false, kind: 'failed', stage: 'operands', message: skinReason }
  }

  const pipelineStartedAt = metricsNowMs()
  let currentStage: WeldPartsCandidateStage = 'union'

  try {
    const prepared = prepareWeldOperands(document, partIds, destinationId)
    if (!prepared.ok) {
      const first = prepared.failures[0]
      return {
        ok: false,
        kind: 'failed',
        stage: 'operands',
        message: first?.message ?? 'selected parts are not closed solids',
      }
    }

    const runUnion = input.runUnion ?? runWeldUnion
    const handle = runUnion(prepared.operands, {
      tolerance: prepared.tolerance,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
      workerFactory: input.workerFactory,
    })
    const onAbort = (): void => handle.cancel()
    input.signal?.addEventListener('abort', onAbort, { once: true })
    const unionStartedAt = metricsNowMs()
    let union: Awaited<WeldUnionHandle['promise']>
    let unionMs = 0
    try {
      union = await handle.promise
    } finally {
      unionMs = metricsNowMs() - unionStartedAt
      input.signal?.removeEventListener('abort', onAbort)
    }

    if (input.signal?.aborted) {
      return cancelled()
    }
    if (!union.ok) {
      if (union.kind === 'cancelled') {
        return cancelled()
      }
      return {
        ok: false,
        kind: 'failed',
        stage: 'union',
        message: union.message,
        unionKind: union.kind,
      }
    }

    currentStage = 'surface-worker'
    if (input.signal?.aborted) {
      return cancelled('exterior')
    }
    const serializeStartedAt = metricsNowMs()
    const built = buildWeldPostUnionRequest({
      union,
      sourceTriangles: prepared.sourceTriangles,
      operands: prepared.operands,
      reservedIds: filterWeldReservedIds(
        document,
        new Set(partIds),
        destinationId,
      ),
      destinationPartId: destinationId,
      tolerance: prepared.tolerance,
      textures: document.textures,
      bakeOptions: input.bakeOptions,
    })
    const serializeMs = metricsNowMs() - serializeStartedAt
    if (input.signal?.aborted) {
      return cancelled('exterior')
    }

    const elapsedBeforePost = metricsNowMs() - pipelineStartedAt
    const postTimeoutMs =
      input.timeoutMs !== undefined &&
      Number.isFinite(input.timeoutMs) &&
      input.timeoutMs > 0
        ? Math.max(1, input.timeoutMs - elapsedBeforePost)
        : undefined
    const runPostUnion = input.runPostUnion ?? runWeldPostUnion
    const postHandle = runPostUnion(built.request, {
      signal: input.signal,
      timeoutMs: postTimeoutMs,
      workerFactory: input.postUnionWorkerFactory,
    })
    const onPostAbort = (): void => postHandle.cancel()
    input.signal?.addEventListener('abort', onPostAbort, { once: true })
    const postStartedAt = metricsNowMs()
    let post: WeldPostUnionRunResult
    try {
      post = await postHandle.promise
    } finally {
      input.signal?.removeEventListener('abort', onPostAbort)
    }
    const postElapsedMs = metricsNowMs() - postStartedAt

    if (!post.ok) {
      if (post.kind === 'cancelled') {
        return cancelled(post.stage)
      }
      if (post.kind === 'failed') {
        return {
          ok: false,
          kind: 'failed',
          stage: post.stage,
          message: post.message,
          ...(post.code === undefined ? {} : { code: post.code }),
        }
      }
      return {
        ok: false,
        kind: 'failed',
        stage: 'surface-worker',
        message: post.message,
        workerKind: post.kind,
      }
    }

    if (input.signal?.aborted) {
      return cancelled('bake')
    }

    // Verify the reconstructed mesh, outward winding and transferred paint
    // before any candidate document or pixel buffer can be exposed/committed.
    const verification = verifyWeldCandidateResult({
      mesh: post.mesh,
      textureAdditions: post.textureAdditions,
      solidCount: post.solidCount,
      textureCount: post.textureCount,
      bakedCount: post.bakedCount,
      destinationPartId: destinationId,
      sourceTextures: document.textures,
    })
    if (verification !== null) {
      return {
        ok: false,
        kind: 'failed',
        stage: 'surface-worker',
        message: verification,
        workerKind: 'malformed-response',
      }
    }

    const textureAdditions = post.textureAdditions
    const responseBytes = textureAdditions.reduce(
      (total, texture) => total + texture.pixels.byteLength,
      0,
    )
    const computeMs =
      post.metrics.phases.reconstructionMs +
      post.metrics.phases.mappingMs +
      post.metrics.phases.rasterMs
    const transferMs =
      serializeMs + Math.max(0, postElapsedMs - computeMs)
    const beforeFaceCount = document.parts
      .filter((part) => partIds.includes(part.id))
      .reduce((count, part) => count + part.mesh.faces.length, 0)
    const candidateDocument = applyWeldResultToDocument(document, {
      partIds,
      destinationId,
      mesh: post.mesh,
      textureAdditions,
    })
    const metrics: WeldPipelineMetrics = {
      phases: {
        unionMs,
        reconstructionMs: post.metrics.phases.reconstructionMs,
        mappingMs: post.metrics.phases.mappingMs,
        rasterMs: post.metrics.phases.rasterMs,
        transferMs,
        totalMs: metricsNowMs() - pipelineStartedAt,
      },
      counters: {
        ...post.counters,
        operandParts: prepared.operands.length,
        sourceTriangles: prepared.sourceTriangles.length,
        unionVertices: union.positions.length / 3,
        unionTriangles: union.triangleIndices.length / 3,
        sourceTextureCount: built.sourceTextureCount,
        sourceTextureBytes: built.sourceTextureBytes,
        requestBytes: built.requestBytes,
        responseBytes,
      },
      ...(post.metrics.bake === undefined ? {} : { bake: post.metrics.bake }),
    }
    return {
      ok: true,
      document: candidateDocument,
      mesh: post.mesh,
      textureAdditions,
      consumedPartIds: partIds.filter((id) => id !== destinationId),
      beforeFaceCount,
      afterFaceCount: post.mesh.faces.length,
      bakedCount: post.bakedCount,
      solidCount: post.solidCount,
      textureCount: post.textureCount,
      metrics,
    }
  } catch (error) {
    if (input.signal?.aborted) {
      return cancelled(currentStage)
    }
    return {
      ok: false,
      kind: 'failed',
      stage: currentStage,
      message:
        error instanceof Error ? error.message : 'unknown weld error',
    }
  }
}

/**
 * Start a Weld of the selected sibling parts into the destination.
 *
 * The returned handle resolves (never rejects) with a typed result.
 * `cancel()` terminates the worker job and discards any late completion;
 * the commit re-verifies operation identity, project generation, session
 * revision/snapshot and the caller's currency check, so a result prepared
 * against a replaced or edited project is discarded as stale.
 */
export function startWeldPartsAction(
  input: WeldPartsActionInput,
): WeldPartsActionHandle {
  const operationId = input.operationId ?? nextOperationId++
  if (input.operationId !== undefined && input.operationId >= nextOperationId) {
    nextOperationId = input.operationId + 1
  }

  const { session, viewState } = input
  const partIds = [...input.partIds]
  const destinationId = input.destinationId
  const snapshot = session.document
  const capturedRevision = session.revision
  const capturedGeneration =
    input.projectGeneration ?? input.getProjectGeneration?.() ?? null
  const beforeFaceCount = snapshot.parts
    .filter((part) => partIds.includes(part.id))
    .reduce((count, part) => count + part.mesh.faces.length, 0)
  const authoredFaceSettingsReset = hasAuthoredFaceFlags({
    parts: snapshot.parts.filter((part) => partIds.includes(part.id)),
  })

  const base = {
    operationId,
    beforeFaceCount,
    afterFaceCount: null,
    consumedPartIds: [] as readonly string[],
    bakedCount: 0,
    solidCount: 0,
    textureCount: 0,
    authoredFaceSettingsReset,
  }

  let settled = false
  let cancelRequested = false
  const controller = new AbortController()

  const onExternalAbort = (): void => {
    cancelRequested = true
    controller.abort()
  }
  if (input.signal !== undefined) {
    if (input.signal.aborted) {
      cancelRequested = true
    } else {
      input.signal.addEventListener('abort', onExternalAbort, { once: true })
    }
  }

  const finish = (
    result: Omit<WeldPartsActionResult, keyof typeof base>,
  ): WeldPartsActionResult => {
    settled = true
    if (input.signal !== undefined) {
      input.signal.removeEventListener('abort', onExternalAbort)
    }
    return { ...base, ...result }
  }

  const cancelledResult = (): WeldPartsActionResult =>
    finish({
      applied: false,
      kind: 'cancelled',
      destinationId: null,
      status: 'Weld cancelled · nothing changed',
    })

  const staleResult = (): WeldPartsActionResult =>
    finish({
      applied: false,
      kind: 'stale',
      destinationId: null,
      status:
        'Weld discarded · the project changed while welding · nothing applied',
    })

  const failedResult = (message: string): WeldPartsActionResult =>
    finish({
      applied: false,
      kind: 'failed',
      destinationId: null,
      status: `Weld failed · ${message} · nothing changed`,
    })

  /** Commit-time currency check; always evaluated synchronously before apply. */
  const isStale = (): boolean => {
    if (session.isEditing) {
      return true
    }
    if (session.revision !== capturedRevision) {
      return true
    }
    if (session.document !== snapshot) {
      return true
    }
    if (
      capturedGeneration !== null &&
      input.getProjectGeneration !== undefined &&
      input.getProjectGeneration() !== capturedGeneration
    ) {
      return true
    }
    if (input.isCurrent !== undefined && !input.isCurrent()) {
      return true
    }
    return (
      describeWeldPartsSelection({
        document: session.document,
        partIds,
        destinationId,
        viewState: input.getViewState?.() ?? viewState,
      }) !== null
    )
  }

  const promise = (async (): Promise<WeldPartsActionResult> => {
    try {
      if (cancelRequested) {
        return cancelledResult()
      }

      if (session.isEditing) {
        return finish({
          applied: false,
          kind: 'blocked',
          destinationId: null,
          status: 'Finish the current edit before welding parts',
        })
      }

      const blockReason = describeWeldPartsSelection({
        document: snapshot,
        partIds,
        destinationId,
        viewState,
      })
      if (blockReason !== null || destinationId === null) {
        return finish({
          applied: false,
          kind: 'blocked',
          destinationId: null,
          status: blockReason ?? 'Choose a destination part',
        })
      }

      const prepared = await prepareWeldPartsCandidate({
        document: snapshot,
        partIds,
        destinationId,
        signal: controller.signal,
        timeoutMs: input.timeoutMs,
        runUnion: input.runUnion,
        workerFactory: input.workerFactory,
        runPostUnion: input.runPostUnion,
        postUnionWorkerFactory: input.postUnionWorkerFactory,
        bakeOptions: input.bakeOptions,
      })

      if (cancelRequested) {
        return cancelledResult()
      }
      if (!prepared.ok) {
        return prepared.kind === 'cancelled'
          ? cancelledResult()
          : failedResult(prepared.message)
      }

      // One synchronous verification immediately before the one commit.
      if (isStale()) {
        return staleResult()
      }

      let applied = false
      try {
        applied = session.apply(() => prepared.document)
      } catch (error) {
        return failedResult(
          error instanceof Error ? error.message : 'unknown weld commit error',
        )
      }
      if (!applied) {
        return failedResult('Weld made no document change')
      }

      const destination = session.document.parts.find(
        (part) => part.id === destinationId,
      )
      const consumedPartIds = partIds.filter((id) => id !== destinationId)
      return {
        ...base,
        applied: true,
        kind: 'applied' as const,
        destinationId,
        status:
          `Welded ${partIds.length} parts into ${
            destination?.name ?? 'the destination'
          } · ${beforeFaceCount} → ${prepared.mesh.faces.length} faces` +
          (authoredFaceSettingsReset
            ? ' · authored smooth/two-sided settings reset to flat on the rebuilt exterior'
            : '') +
          ' · Cmd/Ctrl+Z to undo',
        afterFaceCount: prepared.afterFaceCount,
        consumedPartIds,
        bakedCount: prepared.bakedCount,
        solidCount: prepared.solidCount,
        textureCount: prepared.textureCount,
        metrics: prepared.metrics,
      }
    } catch (error) {
      return failedResult(
        error instanceof Error ? error.message : 'unknown weld error',
      )
    } finally {
      settled = true
      if (input.signal !== undefined) {
        input.signal.removeEventListener('abort', onExternalAbort)
      }
    }
  })()

  return {
    operationId,
    promise,
    cancel: () => {
      if (settled || cancelRequested) {
        return
      }
      cancelRequested = true
      controller.abort()
    },
  }
}

/** Convenience wrapper for callers that do not need cancellation. */
export function runWeldPartsAction(
  input: WeldPartsActionInput,
): Promise<WeldPartsActionResult> {
  return startWeldPartsAction(input).promise
}
