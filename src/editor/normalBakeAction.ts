/**
 * Geometry-to-normal bake action (8ya.1): bounded preview candidate +
 * guarded commit on isolated mapped receivers.
 *
 * Mirrors the Weld Parts pattern (`weldPartsAction.ts`): preparation runs
 * against an immutable committed snapshot, the raster/projection work runs
 * in the local worker (`normalBakeKernel.ts` via `runNormalBake`), and
 * nothing is committed until the captured revision/generation/document
 * identity (and the caller's currency check) re-verify synchronously
 * before the single `EditorSession.apply`. A stale, cancelled or failed
 * bake therefore leaves the document, history and paint exactly as they
 * are.
 *
 * Scope of this slice: receivers must be lit and UV-mapped, and every
 * affected paint page must be isolated (referenced only by the selected
 * receiver faces). An existing normal layer on an affected page rejects
 * unless `replaceExistingNormalLayer` is set, in which case the summary
 * carries a replacement notice. Colour pixels, materials, roughness and
 * all geometry pass through untouched: the candidate document differs
 * from the snapshot only in those pages' `normalMap` layers.
 */

import * as THREE from 'three'
import { encode as encodePng } from 'fast-png'
import {
  TEXTURE_NORMAL_MAP_DEFAULT_STRENGTH,
  TEXTURE_NORMAL_MAP_MAX_STRENGTH,
  TEXTURE_NORMAL_MAP_MIN_STRENGTH,
  resolveUnlit,
  type Face,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
} from './document'
import { editableBlockReason, type PartViewState } from './editability'
import { directlyKeyedPartIds } from './joinParts'
import type { EditorSession } from './session'
import { assignNormalMap } from '../paint/normalMap'
import { restTransformNormalMatrix } from '../viewport/ditheredLighting'
import { derivePartGeometry } from '../viewport/meshGeometry'
import { createPartWorldMatrix } from '../scene/sceneMath'
import {
  estimateNormalBakeWork,
  resolveNormalBakeLimits,
  runNormalBake,
  type NormalBakeErrorCode,
  type NormalBakeHandle,
  type NormalBakeKernelRequest,
  type NormalBakeLimits,
  type RunNormalBakeOptions,
} from '../paint/normalBakeKernel'

export type { NormalBakeErrorCode, NormalBakeLimits }

export const NORMAL_BAKE_MAX_SOURCE_PARTS = 1024
export const NORMAL_BAKE_MAX_RECEIVER_PARTS = 1024
export const NORMAL_BAKE_MAX_RECEIVER_FACES = 16_384

export type NormalBakeRejectCode =
  | NormalBakeErrorCode
  | 'stale'
  | 'hidden'
  | 'locked'
  | 'keyed'
  | 'linked'
  | 'unmapped'
  | 'unlit'
  | 'unsupported'
  | 'existing-normal-layer'
  | 'shared-page'

export interface NormalBakePageSummary {
  textureId: string
  width: number
  height: number
  receiverTriangles: number
  mappedTexels: number
  hitTexels: number
  missTexels: number
  gutterTexels: number
  conflictTexels: number
  ambiguousSamples: number
  /** Encoded PNG bytes stored for this page's new normal layer. */
  textureBytes: number
  /** Runtime RGBA field size (width × height × 4). */
  gpuBytes: number
  /** True when this bake replaces an existing normal layer on the page. */
  replacesExistingNormalLayer: boolean
}

export interface NormalBakeSummary {
  pages: NormalBakePageSummary[]
  sourcePartIds: string[]
  receiverFaceIds: string[]
  sourceTriangles: number
  sourceTrianglesUsed: number
  degenerateSourceTriangles: number
  receiverTriangles: number
  projectionDistance: number
  strength: number
  totalTextureBytes: number
  totalGpuBytes: number
}

export interface NormalBakeCandidateInput {
  /** Immutable committed snapshot; never mutated by preparation. */
  document: ProjectDocument
  sourcePartIds: readonly string[]
  /** Receiver parts (all their faces) and/or explicit receiver faces. */
  receiverPartIds?: readonly string[]
  receiverFaceIds?: readonly string[]
  /** World-space projection search radius; finite and > 0. */
  projectionDistance: number
  /** Normal layer strength in [0, 4]; stored on the layer, applied once by renderers. */
  strength?: number
  supersample?: number
  gutter?: number
  /** Explicitly replace an existing normal layer on isolated pages. */
  replaceExistingNormalLayer?: boolean
  viewState?: PartViewState
  limits?: Partial<NormalBakeLimits>
  signal?: AbortSignal
  timeoutMs?: number
  /** Bake runner override, injectable for tests. Defaults to the worker. */
  runBake?: (
    request: NormalBakeKernelRequest,
    options: RunNormalBakeOptions,
  ) => NormalBakeHandle
  workerFactory?: RunNormalBakeOptions['workerFactory']
  /** Pins recorded on the candidate for the guarded commit. */
  revision?: number
  generation?: number
}

export type NormalBakeCandidateResult =
  | {
      ok: true
      candidate: NormalBakeCandidate
    }
  | {
      ok: false
      code: NormalBakeRejectCode
      message: string
    }

/** Opaque preview candidate: raster stays in the editor, never serialized. */
export interface NormalBakeCandidate {
  /** Monotonic opaque id; committing twice is a typed no-op failure. */
  id: number
  /** Snapshot the bake was prepared against (identity-checked at commit). */
  baseDocument: ProjectDocument
  revision: number | null
  generation: number | null
  /** Candidate document: snapshot + baked normal layers only. */
  document: ProjectDocument
  summary: NormalBakeSummary
}

let nextCandidateId = 1
const committedCandidateIds = new Set<number>()

interface PreparedSelection {
  sourceParts: PartRecord[]
  receiverFaces: Array<{ part: PartRecord; face: Face }>
  pages: Map<string, TextureRecord>
  keyed: Set<string>
}

function reject(code: NormalBakeRejectCode, message: string): NormalBakeCandidateResult {
  return { ok: false, code, message }
}

function ancestorGroupIds(document: ProjectDocument, part: PartRecord): string[] {
  const groupsById = new Map(document.groups.map((g) => [g.id, g] as const))
  const chain: string[] = []
  let parentId = part.parentGroupId
  const seen = new Set<string>([part.id])
  while (parentId !== null && !seen.has(parentId)) {
    seen.add(parentId)
    chain.push(parentId)
    parentId = groupsById.get(parentId)?.parentGroupId ?? null
  }
  return chain
}

function linkedNodeIds(document: ProjectDocument): Set<string> {
  const ids = new Set<string>()
  for (const link of document.instanceLinks ?? []) {
    for (const [sourceId, copyId] of Object.entries(link.nodeIds)) {
      ids.add(sourceId)
      ids.add(copyId)
    }
    ids.add(link.sourceGroupId)
    ids.add(link.copyRootId)
  }
  return ids
}

/**
 * Validate a bake selection against the snapshot. Returns a typed
 * rejection or the resolved parts/faces/pages. Runs entirely before any
 * geometry packing or worker dispatch.
 */
function resolveSelection(
  input: NormalBakeCandidateInput,
  limits: NormalBakeLimits,
): PreparedSelection | NormalBakeCandidateResult {
  const { document } = input
  const partsById = new Map(document.parts.map((p) => [p.id, p] as const))
  const texturesById = new Map(document.textures.map((t) => [t.id, t] as const))

  if (input.sourcePartIds.length === 0) {
    return reject('invalid-input', 'Normal bake needs at least one source part')
  }
  if (input.sourcePartIds.length > NORMAL_BAKE_MAX_SOURCE_PARTS) {
    return reject(
      'invalid-input',
      `Normal bake source selection has ${input.sourcePartIds.length} parts; the limit is ${NORMAL_BAKE_MAX_SOURCE_PARTS}`,
    )
  }
  if (new Set(input.sourcePartIds).size !== input.sourcePartIds.length) {
    return reject('invalid-input', 'Normal bake source selection contains duplicate parts')
  }
  const receiverPartIds = input.receiverPartIds ?? []
  const receiverFaceIds = input.receiverFaceIds ?? []
  if (receiverPartIds.length > NORMAL_BAKE_MAX_RECEIVER_PARTS) {
    return reject(
      'invalid-input',
      `Normal bake receiver selection has ${receiverPartIds.length} parts; the limit is ${NORMAL_BAKE_MAX_RECEIVER_PARTS}`,
    )
  }
  if (receiverPartIds.length === 0 && receiverFaceIds.length === 0) {
    return reject('invalid-input', 'Normal bake needs at least one receiver part or face')
  }
  if (new Set(receiverPartIds).size !== receiverPartIds.length) {
    return reject('invalid-input', 'Normal bake receiver selection contains duplicate parts')
  }
  if (new Set(receiverFaceIds).size !== receiverFaceIds.length) {
    return reject('invalid-input', 'Normal bake receiver selection contains duplicate faces')
  }
  if (!Number.isFinite(input.projectionDistance) || input.projectionDistance <= 0) {
    return reject(
      'invalid-input',
      `Normal bake projection distance must be finite and positive, received ${input.projectionDistance}`,
    )
  }
  const strength = input.strength ?? TEXTURE_NORMAL_MAP_DEFAULT_STRENGTH
  if (
    !Number.isFinite(strength) ||
    strength < TEXTURE_NORMAL_MAP_MIN_STRENGTH ||
    strength > TEXTURE_NORMAL_MAP_MAX_STRENGTH
  ) {
    return reject(
      'invalid-input',
      `Normal bake strength must be finite in [${TEXTURE_NORMAL_MAP_MIN_STRENGTH}, ${TEXTURE_NORMAL_MAP_MAX_STRENGTH}], received ${strength}`,
    )
  }

  const sourceParts: PartRecord[] = []
  for (const partId of input.sourcePartIds) {
    const part = partsById.get(partId)
    if (part === undefined) {
      return reject('invalid-input', `Normal bake source part "${partId}" does not exist`)
    }
    sourceParts.push(part)
  }

  const receiverFaces: Array<{ part: PartRecord; face: Face }> = []
  const receiverFaceIdSet = new Set<string>()
  for (const partId of receiverPartIds) {
    const part = partsById.get(partId)
    if (part === undefined) {
      return reject('invalid-input', `Normal bake receiver part "${partId}" does not exist`)
    }
    for (const face of part.mesh.faces) {
      if (receiverFaceIdSet.has(face.id)) continue
      receiverFaceIdSet.add(face.id)
      receiverFaces.push({ part, face })
    }
  }
  for (const faceId of receiverFaceIds) {
    if (receiverFaceIdSet.has(faceId)) continue
    let found: { part: PartRecord; face: Face } | null = null
    for (const part of document.parts) {
      const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
      if (face !== undefined) {
        found = { part, face }
        break
      }
    }
    if (found === null) {
      return reject('invalid-input', `Normal bake receiver face "${faceId}" does not exist`)
    }
    receiverFaceIdSet.add(faceId)
    receiverFaces.push(found)
  }
  if (receiverFaces.length === 0) {
    return reject('invalid-input', 'Normal bake receiver selection contains no faces')
  }
  if (receiverFaces.length > NORMAL_BAKE_MAX_RECEIVER_FACES) {
    return reject(
      'invalid-input',
      `Normal bake receiver selection has ${receiverFaces.length} faces; the limit is ${NORMAL_BAKE_MAX_RECEIVER_FACES}`,
    )
  }

  const viewState = input.viewState
  if (viewState !== undefined) {
    for (const part of [...sourceParts, ...new Map(receiverFaces.map((r) => [r.part.id, r.part])).values()]) {
      const reason = editableBlockReason(part.id, viewState)
      if (reason !== null) {
        return reject(
          viewState.hiddenPartIds.has(part.id) ? 'hidden' : 'locked',
          `Normal bake rejected: "${part.name}" cannot be used (${reason.toLowerCase()})`,
        )
      }
    }
  }

  const keyed = directlyKeyedPartIds(document)
  const isKeyedLineage = (part: PartRecord): boolean =>
    keyed.has(part.id) || ancestorGroupIds(document, part).some((id) => keyed.has(id))
  for (const part of sourceParts) {
    if (isKeyedLineage(part)) {
      return reject('keyed', `Normal bake source part "${part.name}" is animated (keyed); bake from the committed rest pose with the animation removed first`)
    }
  }
  for (const { part } of receiverFaces) {
    if (isKeyedLineage(part)) {
      return reject('keyed', `Normal bake receiver part "${part.name}" is animated (keyed); bake onto a static receiver first`)
    }
  }

  const linked = linkedNodeIds(document)
  const isLinkedLineage = (part: PartRecord): boolean =>
    linked.has(part.id) || ancestorGroupIds(document, part).some((id) => linked.has(id))
  for (const part of sourceParts) {
    if (isLinkedLineage(part)) {
      return reject('linked', `Normal bake source part "${part.name}" is a linked instance; bake from materialized geometry instead`)
    }
  }
  for (const { part } of receiverFaces) {
    if (isLinkedLineage(part)) {
      return reject('linked', `Normal bake receiver part "${part.name}" is a linked instance; bake onto a materialized receiver instead`)
    }
  }

  const pages = new Map<string, TextureRecord>()
  for (const { part, face } of receiverFaces) {
    if (face.textureId === null || face.uvs === null) {
      return reject(
        'unmapped',
        `Normal bake receiver face on "${part.name}" is not UV-mapped; mapped receivers only in this slice`,
      )
    }
    const texture = texturesById.get(face.textureId)
    if (texture === undefined) {
      return reject('invalid-input', `Normal bake receiver page "${face.textureId}" does not exist`)
    }
    if (resolveUnlit(document, face)) {
      return reject(
        'unlit',
        `Normal bake receiver face on "${part.name}" is unlit; unlit pages never bind a normal layer`,
      )
    }
    pages.set(texture.id, texture)
  }

  // Isolation: every face referencing an affected page must be selected.
  for (const pageId of pages.keys()) {
    for (const part of document.parts) {
      for (const face of part.mesh.faces) {
        if (face.textureId === pageId && !receiverFaceIdSet.has(face.id)) {
          return reject(
            'shared-page',
            `Normal bake page "${pageId}" is shared with "${part.name}", which is not a selected receiver. Select every face on the page or use a dedicated page`,
          )
        }
      }
    }
  }

  let outputTexels = 0
  for (const texture of pages.values()) {
    outputTexels += texture.width * texture.height
  }
  if (outputTexels > limits.maxOutputTexels) {
    return reject(
      'budget-exceeded',
      `Normal bake output is ${outputTexels} texels; the limit is ${limits.maxOutputTexels}. Split the bake into smaller runs`,
    )
  }

  if (input.replaceExistingNormalLayer !== true) {
    for (const texture of pages.values()) {
      if (texture.normalMap !== undefined) {
        return reject(
          'existing-normal-layer',
          `Normal bake page "${texture.id}" already has a ${texture.normalMap.kind} normal layer. Pass replaceExistingNormalLayer to replace it explicitly`,
        )
      }
    }
  }

  return { sourceParts, receiverFaces, pages, keyed }
}

function worldTrianglesForPart(
  document: ProjectDocument,
  part: PartRecord,
): { positions: Float32Array; normals: Float32Array } | null {
  const derived = derivePartGeometry(part, document.materials)
  if (derived.triangles.length === 0) return null
  const world = createPartWorldMatrix(part, document)
  const normalMatrix = restTransformNormalMatrix(world)
  const positions = new Float32Array(derived.triangles.length * 9)
  const normals = new Float32Array(derived.triangles.length * 9)
  const v = new THREE.Vector3()
  derived.triangles.forEach((triangle, index) => {
    triangle.positions.forEach((position, corner) => {
      v.set(position.x, position.y, position.z).applyMatrix4(world)
      positions.set([v.x, v.y, v.z], index * 9 + corner * 3)
      const n = triangle.cornerNormals[corner]
      v.set(n.x, n.y, n.z).applyMatrix3(normalMatrix)
      const len = v.length()
      if (len > 1e-12) v.divideScalar(len)
      normals.set([v.x, v.y, v.z], index * 9 + corner * 3)
    })
  })
  return { positions, normals }
}

function receiverTrianglesForPage(
  document: ProjectDocument,
  page: TextureRecord,
  faces: Array<{ part: PartRecord; face: Face }>,
  worldByPart: Map<string, THREE.Matrix4>,
  normalByPart: Map<string, THREE.Matrix3>,
): Float32Array {
  const packed: number[] = []
  const v = new THREE.Vector3()
  for (const { part, face } of faces) {
    const derived = derivePartGeometry(part, document.materials)
    const world = worldByPart.get(part.id)!
    const normalMatrix = normalByPart.get(part.id)!
    const faceOrdinal = faces.findIndex((entry) => entry.face.id === face.id)
    for (const triangle of derived.triangles) {
      if (triangle.faceId !== face.id) continue
      for (const position of triangle.positions) {
        v.set(position.x, position.y, position.z).applyMatrix4(world)
        packed.push(v.x, v.y, v.z)
      }
      for (const normal of triangle.cornerNormals) {
        v.set(normal.x, normal.y, normal.z).applyMatrix3(normalMatrix)
        const len = v.length()
        if (len > 1e-12) v.divideScalar(len)
        packed.push(v.x, v.y, v.z)
      }
      for (const uv of triangle.imageUvs ?? []) {
        packed.push(uv.u, uv.v)
      }
      packed.push(faceOrdinal)
    }
  }
  void page
  return new Float32Array(packed)
}

function encodeNormalPng(pixels: Uint8ClampedArray, width: number, height: number): Uint8Array {
  const data = new Uint8Array(width * height * 3)
  for (let s = 0, t = 0; t < data.length; ) {
    data[t++] = pixels[s++]!
    data[t++] = pixels[s++]!
    data[t++] = pixels[s++]!
    s += 1
  }
  return encodePng({ width, height, data, channels: 3, depth: 8 })
}

/**
 * Prepare a normal-bake candidate against the immutable snapshot:
 * validate selection atomically, pack world geometry, run the bounded
 * worker, and fold the result into a candidate document with only the
 * affected pages' normal layers changed. The input document is never
 * mutated; nothing is committed here.
 */
export async function prepareNormalBakeCandidate(
  input: NormalBakeCandidateInput,
): Promise<NormalBakeCandidateResult> {
  let limits: NormalBakeLimits
  try {
    limits = resolveNormalBakeLimits(input.limits)
  } catch (error) {
    return reject('invalid-input', error instanceof Error ? error.message : String(error))
  }
  if (input.signal?.aborted) {
    return reject('cancelled', 'Normal bake was cancelled')
  }

  const selection = resolveSelection(input, limits)
  if (!('sourceParts' in selection)) return selection
  const { document } = input

  const supersample = input.supersample ?? 2
  const gutter = input.gutter ?? 2
  if (!Number.isSafeInteger(supersample) || supersample < 1 || supersample > 4) {
    return reject('invalid-input', `Normal bake supersample must be an integer in [1, 4], received ${supersample}`)
  }
  if (!Number.isSafeInteger(gutter) || gutter < 0 || gutter > 16) {
    return reject('invalid-input', `Normal bake gutter must be an integer in [0, 16], received ${gutter}`)
  }

  // Source world triangles (bounded by face counts before packing).
  const sourceChunks: Array<{ positions: Float32Array; normals: Float32Array }> = []
  let sourceTriangleUpper = 0
  for (const part of selection.sourceParts) {
    for (const face of part.mesh.faces) {
      sourceTriangleUpper += Math.max(0, face.vertexIds.length - 2)
    }
  }
  if (sourceTriangleUpper > limits.maxSourceTriangles) {
    return reject(
      'budget-exceeded',
      `Normal bake source upper bound is ${sourceTriangleUpper} triangles; the limit is ${limits.maxSourceTriangles}. Split the bake into smaller runs`,
    )
  }
  for (const part of selection.sourceParts) {
    const world = worldTrianglesForPart(document, part)
    if (world !== null) sourceChunks.push(world)
  }
  const sourceTriangles = sourceChunks.reduce((sum, chunk) => sum + chunk.positions.length / 9, 0)
  if (sourceTriangles === 0) {
    return reject('invalid-input', 'Normal bake source parts contain no triangles')
  }
  const sourcePositions = new Float32Array(sourceTriangles * 9)
  const sourceNormals = new Float32Array(sourceTriangles * 9)
  let offset = 0
  for (const chunk of sourceChunks) {
    sourcePositions.set(chunk.positions, offset)
    sourceNormals.set(chunk.normals, offset)
    offset += chunk.positions.length
  }

  // Receiver world triangles per page.
  const worldByPart = new Map<string, THREE.Matrix4>()
  const normalByPart = new Map<string, THREE.Matrix3>()
  for (const { part } of selection.receiverFaces) {
    if (!worldByPart.has(part.id)) {
      const world = createPartWorldMatrix(part, document)
      worldByPart.set(part.id, world)
      normalByPart.set(part.id, restTransformNormalMatrix(world))
    }
  }
  const pages: NormalBakeKernelRequest['pages'] = []
  for (const texture of selection.pages.values()) {
    const faces = selection.receiverFaces.filter((entry) => entry.face.textureId === texture.id)
    const triangles = receiverTrianglesForPage(document, texture, faces, worldByPart, normalByPart)
    if (triangles.length === 0) {
      return reject(
        'unsupported',
        `Normal bake receiver page "${texture.id}" produced no triangles (degenerate geometry)`,
      )
    }
    pages.push({ textureId: texture.id, width: texture.width, height: texture.height, triangles })
  }

  const request: NormalBakeKernelRequest = {
    type: 'geometry-normal-bake',
    requestId: nextCandidateId,
    projectionDistance: input.projectionDistance,
    supersample,
    gutter,
    sourcePositions,
    sourceNormals,
    pages,
  }
  const estimateError = estimateNormalBakeWork(request, limits)
  if (estimateError !== null) {
    const code: NormalBakeErrorCode =
      estimateError.includes('limit is') || estimateError.includes('limit')
        ? 'budget-exceeded'
        : 'invalid-input'
    return reject(code, estimateError)
  }

  if (input.signal?.aborted) {
    return reject('cancelled', 'Normal bake was cancelled')
  }

  const runBake = input.runBake ?? runNormalBake
  const handle = runBake(request, {
    signal: input.signal,
    timeoutMs: input.timeoutMs,
    limits,
    workerFactory: input.workerFactory,
  })
  const result = await handle.promise
  if (input.signal?.aborted) {
    return reject('cancelled', 'Normal bake was cancelled')
  }
  if (!result.ok) {
    return reject(result.code, result.message)
  }

  const strength = input.strength ?? TEXTURE_NORMAL_MAP_DEFAULT_STRENGTH
  let candidateDocument = document
  const pageSummaries: NormalBakePageSummary[] = []
  for (const page of result.pages) {
    const png = encodeNormalPng(page.pixels, page.width, page.height)
    try {
      candidateDocument = assignNormalMap(candidateDocument, page.textureId, png, { strength })
    } catch (error) {
      return reject('invalid-input', error instanceof Error ? error.message : String(error))
    }
    const texture = selection.pages.get(page.textureId)!
    pageSummaries.push({
      textureId: page.textureId,
      width: page.width,
      height: page.height,
      receiverTriangles: page.stats.receiverTriangles,
      mappedTexels: page.stats.mappedTexels,
      hitTexels: page.stats.hitTexels,
      missTexels: page.stats.missTexels,
      gutterTexels: page.stats.gutterTexels,
      conflictTexels: page.stats.conflictTexels,
      ambiguousSamples: page.stats.ambiguousSamples,
      textureBytes: png.length,
      gpuBytes: page.width * page.height * 4,
      replacesExistingNormalLayer: texture.normalMap !== undefined,
    })
  }

  const candidate: NormalBakeCandidate = {
    id: nextCandidateId++,
    baseDocument: document,
    revision: input.revision ?? null,
    generation: input.generation ?? null,
    document: candidateDocument,
    summary: {
      pages: pageSummaries,
      sourcePartIds: [...input.sourcePartIds],
      receiverFaceIds: selection.receiverFaces.map((entry) => entry.face.id),
      sourceTriangles: result.sourceTriangles,
      sourceTrianglesUsed: result.sourceTrianglesUsed,
      degenerateSourceTriangles: result.degenerateSourceTriangles,
      receiverTriangles: pageSummaries.reduce((sum, page) => sum + page.receiverTriangles, 0),
      projectionDistance: input.projectionDistance,
      strength,
      totalTextureBytes: pageSummaries.reduce((sum, page) => sum + page.textureBytes, 0),
      totalGpuBytes: pageSummaries.reduce((sum, page) => sum + page.gpuBytes, 0),
    },
  }
  return { ok: true, candidate }
}

export type NormalBakeCommitResult =
  | { applied: true; candidateId: number }
  | { applied: false; kind: 'stale' | 'already-committed' | 'blocked'; message: string }

/**
 * Commit a prepared candidate exactly once, synchronously re-verifying
 * that the session still holds the snapshot (and pins) the bake was
 * prepared against. Any drift leaves document and history untouched.
 */
export function commitNormalBakeCandidate(
  session: EditorSession,
  candidate: NormalBakeCandidate,
  options?: {
    getGeneration?: () => number
    isCurrent?: () => boolean
  },
): NormalBakeCommitResult {
  if (committedCandidateIds.has(candidate.id)) {
    return { applied: false, kind: 'already-committed', message: 'Normal bake candidate was already committed' }
  }
  if (session.isEditing) {
    return { applied: false, kind: 'blocked', message: 'Finish the current edit before baking normals' }
  }
  if (session.document !== candidate.baseDocument) {
    return { applied: false, kind: 'stale', message: 'Normal bake discarded · the project changed while baking · nothing applied' }
  }
  if (candidate.revision !== null && session.revision !== candidate.revision) {
    return { applied: false, kind: 'stale', message: 'Normal bake discarded · the project changed while baking · nothing applied' }
  }
  if (candidate.generation !== null && options?.getGeneration !== undefined && options.getGeneration() !== candidate.generation) {
    return { applied: false, kind: 'stale', message: 'Normal bake discarded · the project changed while baking · nothing applied' }
  }
  if (options?.isCurrent !== undefined && !options.isCurrent()) {
    return { applied: false, kind: 'stale', message: 'Normal bake discarded · the project changed while baking · nothing applied' }
  }
  let applied = false
  try {
    applied = session.apply(() => candidate.document)
  } catch (error) {
    return {
      applied: false,
      kind: 'blocked',
      message: error instanceof Error ? error.message : 'unknown normal bake commit error',
    }
  }
  if (!applied) {
    return { applied: false, kind: 'blocked', message: 'Normal bake made no document change' }
  }
  committedCandidateIds.add(candidate.id)
  return { applied: true, candidateId: candidate.id }
}

export interface NormalBakeActionInput extends Omit<NormalBakeCandidateInput, 'document' | 'revision' | 'generation'> {
  session: EditorSession
  getViewState?: () => PartViewState | undefined
  getProjectGeneration?: () => number
  isCurrent?: () => boolean
}

export interface NormalBakeActionResult {
  applied: boolean
  kind: 'applied' | 'blocked' | 'cancelled' | 'stale' | 'failed'
  candidateId: number | null
  summary: NormalBakeSummary | null
  status: string
}

export interface NormalBakeActionHandle {
  promise: Promise<NormalBakeActionResult>
  cancel: () => void
}

/**
 * Start a bake against the session's committed snapshot and commit it
 * when preparation succeeds and the session is still current. The
 * promise never rejects; `cancel()` terminates the worker job and a late
 * completion is discarded.
 */
export function startNormalBakeAction(input: NormalBakeActionInput): NormalBakeActionHandle {
  const { session } = input
  const snapshot = session.document
  const capturedRevision = session.revision
  const capturedGeneration = input.getProjectGeneration?.() ?? session.generation
  const controller = new AbortController()
  let settled = false
  let cancelRequested = false

  const onExternalAbort = (): void => {
    cancelRequested = true
    controller.abort()
  }
  if (input.signal !== undefined) {
    if (input.signal.aborted) cancelRequested = true
    else input.signal.addEventListener('abort', onExternalAbort, { once: true })
  }

  const promise = (async (): Promise<NormalBakeActionResult> => {
    const finish = (result: NormalBakeActionResult): NormalBakeActionResult => {
      settled = true
      if (input.signal !== undefined) {
        input.signal.removeEventListener('abort', onExternalAbort)
      }
      return result
    }
    try {
      if (cancelRequested) {
        return finish({ applied: false, kind: 'cancelled', candidateId: null, summary: null, status: 'Normal bake cancelled · nothing changed' })
      }
      if (session.isEditing) {
        return finish({ applied: false, kind: 'blocked', candidateId: null, summary: null, status: 'Finish the current edit before baking normals' })
      }
      const prepared = await prepareNormalBakeCandidate({
        document: snapshot,
        sourcePartIds: input.sourcePartIds,
        receiverPartIds: input.receiverPartIds,
        receiverFaceIds: input.receiverFaceIds,
        projectionDistance: input.projectionDistance,
        strength: input.strength,
        supersample: input.supersample,
        gutter: input.gutter,
        replaceExistingNormalLayer: input.replaceExistingNormalLayer,
        viewState: input.getViewState?.() ?? input.viewState,
        limits: input.limits,
        signal: controller.signal,
        timeoutMs: input.timeoutMs,
        runBake: input.runBake,
        workerFactory: input.workerFactory,
        revision: capturedRevision,
        generation: capturedGeneration,
      })
      if (cancelRequested) {
        return finish({ applied: false, kind: 'cancelled', candidateId: null, summary: null, status: 'Normal bake cancelled · nothing changed' })
      }
      if (!prepared.ok) {
        if (prepared.code === 'cancelled') {
          return finish({ applied: false, kind: 'cancelled', candidateId: null, summary: null, status: 'Normal bake cancelled · nothing changed' })
        }
        return finish({
          applied: false,
          kind: 'failed',
          candidateId: null,
          summary: null,
          status: `Normal bake failed · ${prepared.message} · nothing changed`,
        })
      }
      const commit = commitNormalBakeCandidate(session, prepared.candidate, {
        getGeneration: input.getProjectGeneration,
        isCurrent: input.isCurrent,
      })
      if (!commit.applied) {
        const kind = commit.kind === 'stale' ? 'stale' : commit.kind === 'blocked' ? 'blocked' : 'failed'
        return finish({
          applied: false,
          kind,
          candidateId: prepared.candidate.id,
          summary: prepared.candidate.summary,
          status: commit.message,
        })
      }
      const pages = prepared.candidate.summary.pages
      return finish({
        ...{
          applied: true as const,
          kind: 'applied' as const,
        },
        candidateId: prepared.candidate.id,
        summary: prepared.candidate.summary,
        status: `Baked geometry detail into ${pages.length} normal page${pages.length === 1 ? '' : 's'} · ${pages.reduce((sum, page) => sum + page.hitTexels, 0)} hit texels · Cmd/Ctrl+Z to undo`,
      })
    } catch (error) {
      return finish({
        applied: false,
        kind: 'failed',
        candidateId: null,
        summary: null,
        status: `Normal bake failed · ${error instanceof Error ? error.message : 'unknown error'} · nothing changed`,
      })
    } finally {
      settled = true
      if (input.signal !== undefined) {
        input.signal.removeEventListener('abort', onExternalAbort)
      }
    }
  })()

  return {
    promise,
    cancel: () => {
      if (settled || cancelRequested) return
      cancelRequested = true
      controller.abort()
    },
  }
}

