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
 * 3. `reconstructWeldExterior` rebuilds the editable exterior polygons
 *    (`weldExterior.ts`), `mapWeldExteriorSurfaces` transfers compatible
 *    paint directly and classifies mixed paint as bake requests
 *    (`weldSurfaceMapping.ts`), and `bakeWeldSurfaces` rasterizes those
 *    requests into a new editable sheet (`weldSurfaceBake.ts`).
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
  type Mesh,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
} from './document'
import { editableBlockReason, type PartViewState } from './editability'
import { directlyKeyedPartIds } from './joinParts'
import type { EditorSession } from './session'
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
  collectWeldSourceTrianglePositions,
  reconstructWeldExteriorFromUnion,
} from './weldExterior'
import {
  mapWeldExteriorSurfaces,
} from '../paint/weldSurfaceMapping'
import {
  bakeWeldSurfaces,
  type WeldSurfaceBakeOptions,
} from '../paint/weldSurfaceBake'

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
  /** Bake knobs (sheet sizing, gutter, limits); owner is forced to destination. */
  bakeOptions?: Omit<WeldSurfaceBakeOptions, 'ownerPartId'>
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

/** Vertex/face ids of parts that survive untouched; new ids must avoid them. */
function reservedIdsSurviving(
  document: ProjectDocument,
  selectedIds: ReadonlySet<string>,
): string[] {
  const ids: string[] = []
  for (const part of document.parts) {
    if (selectedIds.has(part.id)) {
      continue
    }
    for (const vertex of part.mesh.vertices) {
      ids.push(vertex.id)
    }
    for (const face of part.mesh.faces) {
      ids.push(face.id)
    }
  }
  return ids
}

/** Inputs for preparing one Weld candidate against an immutable document. */
export interface WeldPartsCandidateInput {
  /** Immutable input document; never mutated or committed by preparation. */
  document: ProjectDocument
  partIds: readonly string[]
  destinationId: string
  /** Cancels the in-flight union; a late completion is discarded. */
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
  /** Bake knobs (sheet sizing, gutter, limits); owner is forced to destination. */
  bakeOptions?: Omit<WeldSurfaceBakeOptions, 'ownerPartId'>
}

/** Pipeline stage a failed Weld candidate stopped at. */
export type WeldPartsCandidateStage =
  | 'operands'
  | 'union'
  | 'exterior'
  | 'surface-mapping'
  | 'bake'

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
    }
  | {
      ok: false
      kind: 'failed' | 'cancelled'
      stage: WeldPartsCandidateStage
      message: string
      unionKind?: WeldUnionFailureKind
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
    let union: Awaited<WeldUnionHandle['promise']>
    try {
      union = await handle.promise
    } finally {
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

    const exterior = reconstructWeldExteriorFromUnion(
      union,
      prepared.sourceTriangles,
      {
        idPrefix: destinationId,
        reservedIds: reservedIdsSurviving(document, new Set(partIds)),
        destinationPartId: destinationId,
        sourceTrianglePositions: collectWeldSourceTrianglePositions(
          prepared.operands,
        ),
      },
    )
    if (!exterior.ok) {
      return {
        ok: false,
        kind: 'failed',
        stage: 'exterior',
        message: exterior.message,
      }
    }

    const mapped = mapWeldExteriorSurfaces(exterior, {
      destinationPartId: destinationId,
      tolerance: prepared.tolerance,
    })
    if (!mapped.ok) {
      return {
        ok: false,
        kind: 'failed',
        stage: 'surface-mapping',
        message: mapped.message,
      }
    }

    const baked = bakeWeldSurfaces(mapped, document.textures, {
      ...input.bakeOptions,
      ownerPartId: destinationId,
    })
    if (!baked.ok) {
      return {
        ok: false,
        kind: 'failed',
        stage: 'bake',
        message: baked.message,
      }
    }

    if (input.signal?.aborted) {
      return cancelled('bake')
    }

    const beforeFaceCount = document.parts
      .filter((part) => partIds.includes(part.id))
      .reduce((count, part) => count + part.mesh.faces.length, 0)
    return {
      ok: true,
      document: applyWeldResultToDocument(document, {
        partIds,
        destinationId,
        mesh: baked.mesh,
        textureAdditions: baked.textureAdditions,
      }),
      mesh: baked.mesh,
      textureAdditions: baked.textureAdditions,
      consumedPartIds: partIds.filter((id) => id !== destinationId),
      beforeFaceCount,
      afterFaceCount: baked.mesh.faces.length,
      bakedCount: baked.bakedCount,
      solidCount: mapped.solidCount,
      textureCount: mapped.textureCount,
    }
  } catch (error) {
    if (input.signal?.aborted) {
      return cancelled()
    }
    return {
      ok: false,
      kind: 'failed',
      stage: 'union',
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
