/**
 * Solid-union kernel adapter for Weld.
 *
 * Main-thread client plus the synchronous, Manifold-backed core shared by the
 * worker (`weldKernel.worker.ts`) and tests. Kernel details stay behind this
 * adapter: callers pass validated `WeldOperand`-shaped data (see
 * `weldOperands.ts`) and receive one closed connected exterior as indexed
 * double-precision triangles, each fragment retaining the global index of its
 * source triangle in the concatenated provenance table.
 *
 * Provenance: each input triangle gets a unique Manifold `faceID`
 * (global source index + 1; 0 is reserved for "no source") and each operand
 * a reserved run ID, so output fragments attribute back through `faceID`.
 * Inputs are built as `Mesh64`, giving the finest relative precision
 * (1e-12, see `MIN_RELATIVE_PRECISION`) instead of float32 rounding.
 *
 * The union runs in a locally bundled worker, single-use per job: the worker
 * is terminated on success, failure, error, timeout, and cancellation, and
 * every Manifold handle is deleted in the worker core.
 *
 * Kernel: `manifold-3d` pinned exactly in package.json (Apache-2.0; see the
 * LICENSE shipped in that package). No runtime downloads: JS and WASM are
 * bundled local assets.
 */

import type { ManifoldToplevel } from 'manifold-3d/manifold'

export type WeldUnionFailureKind =
  | 'invalid-input'
  | 'disjoint-operands'
  | 'contact-only'
  | 'disconnected-result'
  | 'invalid-result'
  | 'kernel-error'
  | 'worker-error'
  | 'cancelled'

export interface WeldUnionFailure {
  ok: false
  kind: WeldUnionFailureKind
  message: string
  partId?: string
}

export interface WeldUnionSuccess {
  ok: true
  /** Flat XYZ of the compacted output vertices (double precision). */
  positions: Float64Array
  /** Flat vertex indices, three per triangle. */
  triangleIndices: Uint32Array
  /**
   * Global source-triangle index per output triangle: index into the
   * concatenation of every operand's `sourceTriangles`, in operand order.
   * Split fragments of one source triangle repeat its index.
   */
  sourceTriangleIndices: Uint32Array
  /** Positive signed volume computed from the output triangles. */
  signedVolume: number
  bounds: { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } }
  /** Relative precision reported by the kernel for the union inputs. */
  relativePrecision: number
  tolerance: number
}

export type WeldUnionResult = WeldUnionSuccess | WeldUnionFailure

/** Minimal operand shape the kernel needs; `WeldOperand` satisfies it. */
export interface WeldKernelOperand {
  partId: string
  positions: ArrayLike<number>
  triangleIndices: ArrayLike<number>
}

export interface WeldUnionRequest {
  type: 'weld-union'
  operands: readonly {
    partId: string
    positions: Float64Array
    triangleIndices: Uint32Array
  }[]
  tolerance: number
}

export interface WeldUnionResponse {
  type: 'weld-union-result'
  result: WeldUnionResult
}

/** Convert validated operands into a transferable worker payload (copies). */
export function serializeWeldOperands(
  operands: readonly WeldKernelOperand[],
): WeldUnionRequest['operands'] {
  return operands.map((operand) => ({
    partId: operand.partId,
    positions: Float64Array.from(operand.positions),
    triangleIndices: Uint32Array.from(operand.triangleIndices),
  }))
}

function failure(
  kind: WeldUnionFailureKind,
  message: string,
  partId?: string,
): WeldUnionFailure {
  return {
    ok: false,
    kind,
    message,
    ...(partId === undefined ? {} : { partId }),
  }
}

function validateOperands(
  operands: readonly WeldKernelOperand[],
): WeldUnionFailure | null {
  if (operands.length < 2) {
    return failure('invalid-input', 'Weld union needs at least two operands')
  }
  for (const operand of operands) {
    const triCount = operand.triangleIndices.length / 3
    if (
      !Number.isInteger(triCount) ||
      triCount <= 0 ||
      operand.positions.length % 3 !== 0
    ) {
      return failure(
        'invalid-input',
        `Operand "${operand.partId}" has malformed triangle data`,
        operand.partId,
      )
    }
    for (let i = 0; i < operand.positions.length; i += 1) {
      if (!Number.isFinite(operand.positions[i])) {
        return failure(
          'invalid-input',
          `Operand "${operand.partId}" has a non-finite position`,
          operand.partId,
        )
      }
    }
    const vertCount = operand.positions.length / 3
    for (let i = 0; i < operand.triangleIndices.length; i += 1) {
      const index = operand.triangleIndices[i]
      if (!Number.isInteger(index) || index < 0 || index >= vertCount) {
        return failure(
          'invalid-input',
          `Operand "${operand.partId}" references vertex ${index} out of range`,
          operand.partId,
        )
      }
    }
  }
  return null
}

interface OperandBounds {
  min: { x: number; y: number; z: number }
  max: { x: number; y: number; z: number }
}

function operandBounds(positions: ArrayLike<number>): OperandBounds {
  const min = { x: Infinity, y: Infinity, z: Infinity }
  const max = { x: -Infinity, y: -Infinity, z: -Infinity }
  for (let i = 0; i < positions.length; i += 3) {
    min.x = Math.min(min.x, positions[i])
    min.y = Math.min(min.y, positions[i + 1])
    min.z = Math.min(min.z, positions[i + 2])
    max.x = Math.max(max.x, positions[i])
    max.y = Math.max(max.y, positions[i + 1])
    max.z = Math.max(max.z, positions[i + 2])
  }
  return { min, max }
}

function boundsTouchOrOverlap(a: OperandBounds, b: OperandBounds, tolerance: number): boolean {
  return (
    a.min.x - tolerance <= b.max.x &&
    b.min.x - tolerance <= a.max.x &&
    a.min.y - tolerance <= b.max.y &&
    b.min.y - tolerance <= a.max.y &&
    a.min.z - tolerance <= b.max.z &&
    b.min.z - tolerance <= a.max.z
  )
}

/** True when the operand bounds graph (expanded by tolerance) is connected. */
function boundsGraphConnected(
  bounds: readonly OperandBounds[],
  tolerance: number,
): boolean {
  const seen = new Set<number>([0])
  const queue = [0]
  while (queue.length > 0) {
    const current = queue.pop()!
    for (let i = 0; i < bounds.length; i += 1) {
      if (!seen.has(i) && boundsTouchOrOverlap(bounds[current], bounds[i], tolerance)) {
        seen.add(i)
        queue.push(i)
      }
    }
  }
  return seen.size === bounds.length
}

interface CompactMesh {
  positions: Float64Array
  triangleIndices: Uint32Array
  vertexCount: number
}

/** Merge output property vertices that share an exact position. */
function compactByPosition(
  vertProperties: ArrayLike<number>,
  triVerts: ArrayLike<number>,
  numProp: number,
): CompactMesh {
  const indexByPosition = new Map<string, number>()
  const positions: number[] = []
  const remap = (propVert: number): number => {
    const base = propVert * numProp
    const x = vertProperties[base]
    const y = vertProperties[base + 1]
    const z = vertProperties[base + 2]
    const key = `${x},${y},${z}`
    let compact = indexByPosition.get(key)
    if (compact === undefined) {
      compact = positions.length / 3
      indexByPosition.set(key, compact)
      positions.push(x, y, z)
    }
    return compact
  }
  const triangleIndices = new Uint32Array(triVerts.length)
  for (let i = 0; i < triVerts.length; i += 1) {
    triangleIndices[i] = remap(triVerts[i])
  }
  return {
    positions: Float64Array.from(positions),
    triangleIndices,
    vertexCount: positions.length / 3,
  }
}

function signedVolumeOf(mesh: CompactMesh): number {
  const { positions, triangleIndices } = mesh
  let volume = 0
  for (let t = 0; t < triangleIndices.length; t += 3) {
    const ax = positions[triangleIndices[t] * 3]
    const ay = positions[triangleIndices[t] * 3 + 1]
    const az = positions[triangleIndices[t] * 3 + 2]
    const bx = positions[triangleIndices[t + 1] * 3]
    const by = positions[triangleIndices[t + 1] * 3 + 1]
    const bz = positions[triangleIndices[t + 1] * 3 + 2]
    const cx = positions[triangleIndices[t + 2] * 3]
    const cy = positions[triangleIndices[t + 2] * 3 + 1]
    const cz = positions[triangleIndices[t + 2] * 3 + 2]
    volume +=
      (ax * (by * cz - bz * cy) -
        ay * (bx * cz - bz * cx) +
        az * (bx * cy - by * cx)) /
      6
  }
  return volume
}

type OutputTopologyProblem =
  | { kind: 'degenerate' }
  | { kind: 'edge' }
  | { kind: 'fan' }
  | null

/**
 * Closed oriented manifold check on the compacted output: every edge has
 * exactly two opposed uses, and the triangles around each vertex form one
 * fan. The fan check rejects point/edge-only contact, whose edges can look
 * perfectly paired while the vertex link is split.
 */
function topologyProblem(mesh: CompactMesh): OutputTopologyProblem {
  const { triangleIndices } = mesh
  const triCount = triangleIndices.length / 3
  for (let t = 0; t < triCount; t += 1) {
    const a = triangleIndices[t * 3]
    const b = triangleIndices[t * 3 + 1]
    const c = triangleIndices[t * 3 + 2]
    if (a === b || b === c || a === c) return { kind: 'degenerate' }
  }
  const edgeKey = (a: number, b: number): string =>
    a < b ? `${a}|${b}` : `${b}|${a}`
  const edgeUses = new Map<string, { from: number; triangle: number }[]>()
  for (let t = 0; t < triCount; t += 1) {
    for (let corner = 0; corner < 3; corner += 1) {
      const from = triangleIndices[t * 3 + corner]
      const to = triangleIndices[t * 3 + ((corner + 1) % 3)]
      const key = edgeKey(from, to)
      const uses = edgeUses.get(key) ?? []
      uses.push({ from, triangle: t })
      edgeUses.set(key, uses)
    }
  }
  for (const uses of edgeUses.values()) {
    if (uses.length !== 2 || uses[0].from === uses[1].from) {
      return { kind: 'edge' }
    }
  }
  const incidentByVertex = new Map<number, number[]>()
  for (let t = 0; t < triCount; t += 1) {
    for (let corner = 0; corner < 3; corner += 1) {
      const vertex = triangleIndices[t * 3 + corner]
      const incident = incidentByVertex.get(vertex) ?? []
      incident.push(t)
      incidentByVertex.set(vertex, incident)
    }
  }
  for (const [vertex, incident] of incidentByVertex) {
    if (incident.length <= 1) continue
    const incidentSet = new Set(incident)
    const fanAdjacency = new Map<number, number[]>(
      incident.map((t) => [t, [] as number[]]),
    )
    for (const t of incident) {
      for (let corner = 0; corner < 3; corner += 1) {
        const from = triangleIndices[t * 3 + corner]
        const to = triangleIndices[t * 3 + ((corner + 1) % 3)]
        if (from !== vertex && to !== vertex) continue
        for (const use of edgeUses.get(edgeKey(from, to)) ?? []) {
          if (incidentSet.has(use.triangle) && use.triangle !== t) {
            fanAdjacency.get(t)!.push(use.triangle)
          }
        }
      }
    }
    const visited = new Set<number>([incident[0]])
    const queue = [incident[0]]
    while (queue.length > 0) {
      const current = queue.pop()!
      for (const neighbor of fanAdjacency.get(current) ?? []) {
        if (!visited.has(neighbor)) {
          visited.add(neighbor)
          queue.push(neighbor)
        }
      }
    }
    if (visited.size !== incident.length) return { kind: 'fan' }
  }
  return null
}

interface Disposable {
  delete(): void
}

/**
 * Synchronous union core over an already-loaded Manifold module. Used by the
 * worker and by tests; production callers should use `runWeldUnion`, which
 * exercises the same core inside the bundled worker. Every Manifold/Mesh
 * handle created here is deleted before returning, on every path.
 */
export function unionWeldOperands(
  api: ManifoldToplevel,
  operands: readonly WeldKernelOperand[],
  tolerance: number,
): WeldUnionResult {
  const invalid = validateOperands(operands)
  if (invalid !== null) return invalid
  const effectiveTolerance =
    Number.isFinite(tolerance) && tolerance > 0 ? tolerance : 1e-9

  const disposables: Disposable[] = []
  const track = <T extends Disposable>(value: T): T => {
    disposables.push(value)
    return value
  }

  try {
    // Registers the JS wrappers over the WASM statics (e.g. reserveIDs);
    // the module guards against double setup.
    api.setup()
    const bounds = operands.map((operand) => operandBounds(operand.positions))
    if (!boundsGraphConnected(bounds, effectiveTolerance)) {
      return failure(
        'disjoint-operands',
        'Weld operands are disjoint: their bounds do not form one connected group',
      )
    }

    const { Manifold, Mesh64 } = api
    const manifolds: InstanceType<ManifoldToplevel['Manifold']>[] = []
    const runOperand = new Map<number, number>()
    let sourceOffset = 0
    const sourceRanges: { start: number; count: number }[] = []

    operands.forEach((operand, operandIndex) => {
      const triCount = operand.triangleIndices.length / 3
      sourceRanges.push({ start: sourceOffset, count: triCount })
      const faceID = new Uint32Array(triCount)
      for (let t = 0; t < triCount; t += 1) faceID[t] = sourceOffset + t + 1
      const runId = Manifold.reserveIDs(1)
      runOperand.set(runId, operandIndex)
      const mesh = new Mesh64({
        numProp: 3,
        vertProperties: Float64Array.from(operand.positions),
        triVerts: Uint32Array.from(operand.triangleIndices),
        faceID,
        runIndex: Uint32Array.from([0, triCount * 3]),
        runOriginalID: Uint32Array.from([runId]),
      })
      track(mesh as unknown as Disposable)
      const manifold = track(new Manifold(mesh))
      const status = manifold.status()
      if (status !== 'NoError') {
        throw new Error(
          `Operand "${operand.partId}" is not a valid solid for the union kernel (${status})`,
        )
      }
      manifolds.push(manifold)
      sourceOffset += triCount
    })
    const totalSourceTriangles = sourceOffset

    let relativePrecision = Infinity
    for (const manifold of manifolds) {
      relativePrecision = Math.min(relativePrecision, manifold.getPrecision())
    }
    if (!(relativePrecision <= 1e-9)) {
      return failure(
        'kernel-error',
        `Union inputs lost double precision (relative precision ${relativePrecision})`,
      )
    }

    // Pairwise gaps classify a multi-body result: separated volumes are
    // disjoint, volumes meeting only within tolerance are contact-only.
    const combined = bounds.reduce(
      (acc, b) => ({
        min: {
          x: Math.min(acc.min.x, b.min.x),
          y: Math.min(acc.min.y, b.min.y),
          z: Math.min(acc.min.z, b.min.z),
        },
        max: {
          x: Math.max(acc.max.x, b.max.x),
          y: Math.max(acc.max.y, b.max.y),
          z: Math.max(acc.max.z, b.max.z),
        },
      }),
      {
        min: { x: Infinity, y: Infinity, z: Infinity },
        max: { x: -Infinity, y: -Infinity, z: -Infinity },
      },
    )
    const diagonal = Math.hypot(
      combined.max.x - combined.min.x,
      combined.max.y - combined.min.y,
      combined.max.z - combined.min.z,
    )
    const gapConnected = (threshold: number): boolean => {
      const seen = new Set<number>([0])
      const queue = [0]
      while (queue.length > 0) {
        const current = queue.pop()!
        for (let i = 0; i < manifolds.length; i += 1) {
          if (seen.has(i) || i === current) continue
          if (manifolds[current].minGap(manifolds[i], diagonal) <= threshold) {
            seen.add(i)
            queue.push(i)
          }
        }
      }
      return seen.size === manifolds.length
    }

    const union = track(Manifold.union(manifolds))
    const unionStatus = union.status()
    if (unionStatus !== 'NoError') {
      return failure(
        'kernel-error',
        `Solid union failed in the kernel (${unionStatus})`,
      )
    }
    if (union.isEmpty()) {
      return failure('invalid-result', 'Solid union produced an empty result')
    }

    const parts = union.decompose().map((part) => track(part))
    if (parts.length !== 1) {
      if (!gapConnected(effectiveTolerance)) {
        return failure(
          'disjoint-operands',
          'Weld operands are disjoint solids with no overlapping volume',
        )
      }
      if (!gapConnected(diagonal)) {
        return failure(
          'disconnected-result',
          `Solid union produced ${parts.length} disconnected bodies`,
        )
      }
      return failure(
        'contact-only',
        'Weld operands meet only at a point or edge, with no shared volume',
      )
    }

    const mesh = union.getMesh64()
    track(mesh as unknown as Disposable)
    const meshAny = mesh as unknown as {
      vertProperties: Float64Array
      triVerts: Uint32Array
      numProp: number
      faceID?: Uint32Array
      runIndex?: Uint32Array
      runOriginalID?: Uint32Array
    }
    const triCount = meshAny.triVerts.length / 3
    if (triCount <= 0) {
      return failure('invalid-result', 'Solid union produced no triangles')
    }

    // Attribution: output faceID (source index + 1) must resolve, and the
    // run's original ID must name the same operand as the faceID does.
    const faceID = meshAny.faceID
    if (faceID === undefined || faceID.length !== triCount) {
      return failure(
        'kernel-error',
        'Union output lost per-triangle source attribution',
      )
    }
    const sourceTriangleIndices = new Uint32Array(triCount)
    const runOfTriangle = (triangle: number): number => {
      const runIndex = meshAny.runIndex
      const runOriginalID = meshAny.runOriginalID
      if (
        runIndex === undefined ||
        runOriginalID === undefined ||
        runIndex.length < 2
      ) {
        return -1
      }
      const point = triangle * 3
      for (let run = 0; run + 1 < runIndex.length; run += 1) {
        if (point >= runIndex[run] && point < runIndex[run + 1]) {
          return runOriginalID[run] ?? -1
        }
      }
      return -1
    }
    for (let t = 0; t < triCount; t += 1) {
      const sourceId = faceID[t]
      if (sourceId < 1 || sourceId > totalSourceTriangles) {
        return failure(
          'kernel-error',
          `Union output triangle ${t} has unattributable source id ${sourceId}`,
        )
      }
      const sourceIndex = sourceId - 1
      sourceTriangleIndices[t] = sourceIndex
      const runId = runOfTriangle(t)
      if (runId >= 0) {
        const runOperandIndex = runOperand.get(runId)
        if (runOperandIndex === undefined) {
          return failure(
            'kernel-error',
            `Union output triangle ${t} carries an unknown run id ${runId}`,
          )
        }
        let faceOperand = 0
        while (
          faceOperand + 1 < sourceRanges.length &&
          sourceIndex >=
            sourceRanges[faceOperand].start + sourceRanges[faceOperand].count
        ) {
          faceOperand += 1
        }
        if (runOperandIndex !== faceOperand) {
          return failure(
            'kernel-error',
            `Union output triangle ${t} disagrees on its source operand`,
          )
        }
      }
    }

    const compact = compactByPosition(
      meshAny.vertProperties,
      meshAny.triVerts,
      meshAny.numProp,
    )
    const signedVolume = signedVolumeOf(compact)
    const volumeEpsilon = diagonal * diagonal * diagonal * 1e-12
    if (!(signedVolume > volumeEpsilon)) {
      return failure(
        'invalid-result',
        `Solid union result has no positive outward volume (${signedVolume})`,
      )
    }

    const problem = topologyProblem(compact)
    if (problem !== null) {
      if (problem.kind === 'fan') {
        return failure(
          'contact-only',
          'Solid union result meets only at a point or edge, not one solid exterior',
        )
      }
      return failure(
        'invalid-result',
        `Solid union result is not one closed oriented shell (${problem.kind})`,
      )
    }

    const outBounds = operandBounds(compact.positions)
    return {
      ok: true,
      positions: compact.positions,
      triangleIndices: compact.triangleIndices,
      sourceTriangleIndices,
      signedVolume,
      bounds: outBounds,
      relativePrecision,
      tolerance: effectiveTolerance,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return failure('kernel-error', `Solid union failed: ${message}`)
  } finally {
    for (let i = disposables.length - 1; i >= 0; i -= 1) {
      try {
        disposables[i].delete()
      } catch {
        // Already released by the kernel; cleanup must not mask the result.
      }
    }
  }
}

export interface WeldWorkerLike {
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

export interface RunWeldUnionOptions {
  /** Worker factory; defaults to the bundled local worker. Injectable for tests. */
  workerFactory?: () => WeldWorkerLike
  signal?: AbortSignal
  timeoutMs?: number
  /** Geometric tolerance for disjoint/contact classification; derived from bounds when omitted. */
  tolerance?: number
}

export interface WeldUnionHandle {
  promise: Promise<WeldUnionResult>
  cancel: () => void
}

function defaultWorkerFactory(): WeldWorkerLike {
  return new Worker(new URL('./weldKernel.worker.ts', import.meta.url), {
    type: 'module',
  }) as unknown as WeldWorkerLike
}

function isWeldUnionResult(value: unknown): value is WeldUnionResult {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { ok?: unknown }
  return candidate.ok === true || candidate.ok === false
}

/**
 * Run the union in a fresh local worker. The worker is terminated exactly
 * once when the job settles — success, failure, worker error, timeout, or
 * cancellation — releasing worker and WASM resources on every path.
 * Operational failures resolve as typed failures; they do not reject.
 */
export function runWeldUnion(
  operands: readonly WeldKernelOperand[],
  options: RunWeldUnionOptions = {},
): WeldUnionHandle {
  let resolvePromise: (result: WeldUnionResult) => void = () => {}
  const promise = new Promise<WeldUnionResult>((resolve) => {
    resolvePromise = resolve
  })

  const invalid = validateOperands(operands)
  if (invalid !== null) {
    resolvePromise(invalid)
    return { promise, cancel: () => {} }
  }
  if (options.signal?.aborted) {
    resolvePromise(failure('cancelled', 'Weld union was cancelled before it started'))
    return { promise, cancel: () => {} }
  }

  const payload = serializeWeldOperands(operands)
  // Same scaled-tolerance convention as operand preparation
  // (combined-bounds diagonal * 1e-6), derived here from the payloads so
  // callers passing bare operands get the same classification behaviour.
  const combined = payload.map((operand) => operandBounds(operand.positions))
  const diagonal = Math.hypot(
    Math.max(...combined.map((b) => b.max.x)) -
      Math.min(...combined.map((b) => b.min.x)),
    Math.max(...combined.map((b) => b.max.y)) -
      Math.min(...combined.map((b) => b.min.y)),
    Math.max(...combined.map((b) => b.max.z)) -
      Math.min(...combined.map((b) => b.min.z)),
  )
  const tolerance =
    options.tolerance !== undefined &&
    Number.isFinite(options.tolerance) &&
    options.tolerance > 0
      ? options.tolerance
      : Number.isFinite(diagonal) && diagonal > 0
        ? diagonal * 1e-6
        : 1e-9

  let worker: WeldWorkerLike | null = null
  let settled = false
  let timer: ReturnType<typeof setTimeout> | null = null

  const settle = (result: WeldUnionResult): void => {
    if (settled) return
    settled = true
    if (timer !== null) clearTimeout(timer)
    if (options.signal) {
      options.signal.removeEventListener('abort', onAbort)
    }
    if (worker !== null) {
      worker.removeEventListener('message', onMessage)
      worker.removeEventListener('error', onError)
      worker.terminate()
      worker = null
    }
    resolvePromise(result)
  }
  const onAbort = (): void => {
    settle(failure('cancelled', 'Weld union was cancelled'))
  }
  const onMessage = (event: { data?: unknown }): void => {
    const data = event.data as WeldUnionResponse | null
    if (
      data === null ||
      typeof data !== 'object' ||
      data.type !== 'weld-union-result' ||
      !isWeldUnionResult(data.result)
    ) {
      settle(
        failure('worker-error', 'Weld worker returned a malformed response'),
      )
      return
    }
    settle(data.result)
  }
  const onError = (event: { message?: string }): void => {
    settle(
      failure(
        'worker-error',
        `Weld worker failed: ${event.message ?? 'unknown worker error'}`,
      ),
    )
  }

  try {
    worker = (options.workerFactory ?? defaultWorkerFactory)()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    settle(failure('worker-error', `Could not start the Weld worker: ${message}`))
    return { promise, cancel: () => {} }
  }

  worker.addEventListener('message', onMessage)
  worker.addEventListener('error', onError)
  if (options.signal) {
    options.signal.addEventListener('abort', onAbort, { once: true })
  }
  if (
    options.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
  ) {
    timer = setTimeout(() => {
      settle(failure('worker-error', 'Weld union timed out in the worker'))
    }, options.timeoutMs)
  }

  const request: WeldUnionRequest = { type: 'weld-union', operands: payload, tolerance }
  const transfer: Transferable[] = []
  for (const operand of payload) {
    transfer.push(operand.positions.buffer, operand.triangleIndices.buffer)
  }
  try {
    worker.postMessage(request, transfer)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    settle(failure('worker-error', `Could not dispatch the Weld union: ${message}`))
  }

  return {
    promise,
    cancel: onAbort,
  }
}
