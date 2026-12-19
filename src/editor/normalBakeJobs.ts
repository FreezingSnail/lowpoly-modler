/**
 * Shared normal-bake job registry (8ya.2): one job/candidate/commit path
 * behind both the desktop Bake panel and the MCP `bake_surface_normals`
 * tool.
 *
 * A `start` pins the committed document identity, session revision and
 * project generation, then runs `prepareNormalBakeCandidate` (8ya.1)
 * cancellably in the background. `status` reports progress or the ready
 * candidate summary; `cancel` aborts the worker and releases every
 * buffer; `commit` re-verifies the pins synchronously and publishes the
 * candidate through `commitNormalBakeCandidate` as one undoable edit.
 * Committing a candidate that already committed returns the recorded
 * outcome verbatim (lost-response retry) without re-applying.
 *
 * Any committed scene edit or project replacement invalidates running
 * and ready jobs (session subscription + pin rechecks): buffers are
 * released and the project/history stay exactly as they were. A commit
 * may name explicit eligible `removePartIds` (8ya.3): the maps, any
 * UV/texture isolation, and those part removals publish in one undoable
 * transaction. Naming an ineligible part rejects the whole commit
 * typed with the candidate retained for a maps-only retry.
 */

import type { ProjectDocument } from './document'
import type { PartViewState } from './editability'
import type { EditorSession } from './session'
import {
  commitNormalBakeCandidate,
  prepareNormalBakeCandidate,
  NORMAL_BAKE_MAX_RECEIVER_FACES,
  NORMAL_BAKE_MAX_RECEIVER_PARTS,
  NORMAL_BAKE_MAX_SOURCE_PARTS,
  type NormalBakeCandidate,
  type NormalBakeCandidateInput,
  type NormalBakePosePolicy,
  type NormalBakeSummary,
} from './normalBakeAction'
import {
  type NormalBakeHandle,
  type NormalBakeKernelRequest,
  type NormalBakeLimits,
  type NormalBakeWorkerDiagnostics,
  type RunNormalBakeOptions,
} from '../paint/normalBakeKernel'
import { defaultNormalBakeHostRunner } from './normalBakeHostRunner'

export const NORMAL_BAKE_JOB_ACTIONS = ['start', 'status', 'cancel', 'commit'] as const
export type NormalBakeJobAction = (typeof NORMAL_BAKE_JOB_ACTIONS)[number]

/** Active (running/ready) jobs per registry before starts report `busy`. */
export const NORMAL_BAKE_MAX_ACTIVE_JOBS = 4
/** Default ready/running job lifetime; expiry releases the candidate. */
export const NORMAL_BAKE_JOB_TTL_MS = 10 * 60_000
/** Bounded tombstones (small records, no buffers) kept for status/replay. */
export const NORMAL_BAKE_MAX_TOMBSTONES = 32

export type NormalBakeJobErrorCode =
  | 'invalid-input'
  | 'invalid-arguments'
  | 'stale-revision'
  | 'stale'
  | 'busy'
  | 'blocked'
  | 'unknown-job'
  | 'unknown-candidate'
  | 'already-committed'
  | 'ineligible-removal'
  | 'expired'
  | 'cancelled'
  | string

export interface NormalBakeJobSummaryTotals {
  sourceTriangles: number
  sourceTrianglesUsed: number
  degenerateSourceTriangles: number
  receiverTriangles: number
  mappedTexels: number
  hitTexels: number
  missTexels: number
  conflictTexels: number
  equivalentOverlapTexels: number
  gutterTexels: number
  ambiguousSamples: number
  textureBytes: number
  gpuBytes: number
  replacesExistingNormalLayer: boolean
}

export interface NormalBakePartEligibilitySummary {
  partId: string
  eligible: boolean
  reasons: string[]
  /** Visible-surface coverage (covered visible / visible, 8ya.4). */
  coverageRatio: number
  triangles: number
  /** Visible outward-facing triangles (coverage denominator). */
  visibleTriangles: number
  /** Meaningful triangles excluded as hidden/back-facing/edge-on. */
  hiddenTriangles: number
  coveredTriangles: number
  visibleProjectedArea: number
  coveredProjectedArea: number
  componentCount: number
  ineligibleComponentCount: number
  /** Exact ineligible-component counts by reason (bounded keys). */
  ineligibleReasonCounts: Record<string, number>
  /** First components only (bounded), with per-component reasons. */
  components: Array<{
    componentIndex: number
    triangles: number
    visibleTriangles: number
    hiddenTriangles: number
    coveredTriangles: number
    coverageRatio: number
    ambiguousTriangles: number
    subTexelTriangles: number
    eligible: boolean
    reasons: string[]
  }>
  componentsTruncated: boolean
}

export interface NormalBakeEligibilitySummary {
  /** Source parts eligible for explicit removal in the commit (8ya.3). */
  eligibleRemovalPartIds: string[]
  /** Source parts retained: ineligible, or simply not named for removal. */
  retainedPartIds: string[]
  removalSupported: boolean
  parts: NormalBakePartEligibilitySummary[]
}

export interface NormalBakeReadySummary {
  pages: NormalBakeSummary['pages']
  posePolicy: NormalBakePosePolicy
  rigidRest?: NormalBakeSummary['rigidRest']
  totals: NormalBakeJobSummaryTotals
  eligibility: NormalBakeEligibilitySummary
  receiverCoverage: NormalBakeSummary['receiverCoverage']
  sourceCoverage: NormalBakeSummary['sourceCoverage']
  sourcePartIds: string[]
  receiverFaceIds: string[]
  projectionDistance: number
  normalStrength: number
}

export type NormalBakeJobStatus =
  | 'running'
  | 'ready'
  | 'failed'
  | 'cancelled'
  | 'invalidated'
  | 'expired'
  | 'committed'

interface BakeJob {
  jobId: string
  status: NormalBakeJobStatus
  stage: 'validating' | 'baking' | 'ready' | 'settled'
  candidate: NormalBakeCandidate | null
  candidateId: string | null
  controller: AbortController
  baseDocument: ProjectDocument
  revision: number
  generation: number
  hostGeneration: number | undefined
  expiresAt: number
  posePolicy: NormalBakePosePolicy
  error: { code: string; message: string; blockers?: string[] } | null
  summary: NormalBakeReadySummary | null
  /** Recorded commit outcome for lost-response replay (no buffers). */
  committedOutcome: Record<string, unknown> | null
}

export interface NormalBakeJobDeps {
  session: EditorSession
  getProjectGeneration?: () => number
  getViewState?: () => PartViewState | undefined
  runBake?: NormalBakeCandidateInput['runBake']
  /** Test seam for the host-selected default bake runner (a8h.13). */
  runBakeHost?: (
    request: NormalBakeKernelRequest,
    options: RunNormalBakeOptions,
  ) => NormalBakeHandle
  /** Optional observer for host/fallback executor diagnostics (a8h.13). */
  onBakeDiagnostics?: (diagnostics: NormalBakeWorkerDiagnostics) => void
  workerFactory?: RunNormalBakeOptions['workerFactory']
  timeoutMs?: number
  limits?: Partial<NormalBakeLimits>
  now?: () => number
  maxActiveJobs?: number
  jobTtlMs?: number
}

export interface NormalBakeStartInput {
  baseRevision: number
  sourcePartIds: string[]
  receiverPartIds?: string[]
  receiverFaceIds?: string[]
  projectionDistance: number
  normalStrength?: number
  replaceExistingNormalLayer?: boolean
  supersample?: number
  gutter?: number
  posePolicy?: NormalBakePosePolicy
}

function summarize(candidate: NormalBakeCandidate): NormalBakeReadySummary {
  const { summary } = candidate
  const sum = (pick: (page: NormalBakeSummary['pages'][number]) => number): number =>
    summary.pages.reduce((total, page) => total + pick(page), 0)
  return {
    pages: summary.pages,
    posePolicy: summary.posePolicy,
    ...(summary.rigidRest === undefined
      ? {}
      : {
          rigidRest: {
            commonAncestorIds: [...summary.rigidRest.commonAncestorIds],
            animatedNodeIds: [...summary.rigidRest.animatedNodeIds],
          },
        }),
    totals: {
      sourceTriangles: summary.sourceTriangles,
      sourceTrianglesUsed: summary.sourceTrianglesUsed,
      degenerateSourceTriangles: summary.degenerateSourceTriangles,
      receiverTriangles: summary.receiverTriangles,
      mappedTexels: sum((p) => p.mappedTexels),
      hitTexels: sum((p) => p.hitTexels),
      missTexels: sum((p) => p.missTexels),
      conflictTexels: sum((p) => p.conflictTexels),
      equivalentOverlapTexels: sum((p) => p.equivalentOverlapTexels),
      gutterTexels: sum((p) => p.gutterTexels),
      ambiguousSamples: sum((p) => p.ambiguousSamples),
      textureBytes: summary.totalTextureBytes,
      gpuBytes: summary.totalGpuBytes,
      replacesExistingNormalLayer: summary.pages.some((p) => p.replacesExistingNormalLayer),
    },
    eligibility: {
      eligibleRemovalPartIds: [...summary.eligibility.eligibleRemovalPartIds],
      retainedPartIds: [...summary.eligibility.retainedPartIds],
      removalSupported: summary.posePolicy !== 'rigid-rest',
      parts: summary.eligibility.parts.map((row) => ({
        partId: row.partId,
        eligible: row.eligible,
        reasons: [...row.reasons],
        coverageRatio: row.coverageRatio,
        triangles: row.triangles,
        visibleTriangles: row.visibleTriangles,
        hiddenTriangles: row.hiddenTriangles,
        coveredTriangles: row.coveredTriangles,
        visibleProjectedArea: row.visibleProjectedArea,
        coveredProjectedArea: row.coveredProjectedArea,
        componentCount: row.componentCount,
        ineligibleComponentCount: row.ineligibleComponentCount,
        ineligibleReasonCounts: { ...row.ineligibleReasonCounts },
        components: row.components.map((c) => ({
          componentIndex: c.componentIndex,
          triangles: c.triangles,
          visibleTriangles: c.visibleTriangles,
          hiddenTriangles: c.hiddenTriangles,
          coveredTriangles: c.coveredTriangles,
          coverageRatio: c.coverageRatio,
          ambiguousTriangles: c.ambiguousTriangles,
          subTexelTriangles: c.subTexelTriangles,
          eligible: c.eligible,
          reasons: [...c.reasons],
        })),
        componentsTruncated: row.componentsTruncated,
      })),
    },
    receiverCoverage: { ...summary.receiverCoverage },
    sourceCoverage: { ...summary.sourceCoverage },
    sourcePartIds: [...summary.sourcePartIds],
    receiverFaceIds: [...summary.receiverFaceIds],
    projectionDistance: summary.projectionDistance,
    normalStrength: summary.strength,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringList(value: unknown, field: string): string[] | string {
  if (!Array.isArray(value)) return `${field} must be an array of part/face ids`
  if (value.some((entry) => typeof entry !== 'string' || entry.trim().length === 0)) {
    return `${field} must contain only nonblank string ids`
  }
  return [...(value as string[])]
}

export function parseNormalBakeStart(value: Record<string, unknown>): NormalBakeStartInput | string {
  if (!Number.isSafeInteger(value.baseRevision) || (value.baseRevision as number) < 0) {
    return 'bake_surface_normals start requires a nonnegative safe-integer baseRevision'
  }
  const sourcePartIds = stringList(value.sourcePartIds, 'sourcePartIds')
  if (typeof sourcePartIds === 'string') return sourcePartIds
  if (sourcePartIds.length === 0) return 'bake_surface_normals start requires at least one source part'
  if (sourcePartIds.length > NORMAL_BAKE_MAX_SOURCE_PARTS) {
    return `bake_surface_normals source selection has ${sourcePartIds.length} parts; the limit is ${NORMAL_BAKE_MAX_SOURCE_PARTS}`
  }
  let receiverPartIds: string[] | undefined
  let receiverFaceIds: string[] | undefined
  if (value.receiverPartIds !== undefined) {
    const parsed = stringList(value.receiverPartIds, 'receiverPartIds')
    if (typeof parsed === 'string') return parsed
    if (parsed.length > NORMAL_BAKE_MAX_RECEIVER_PARTS) {
      return `bake_surface_normals receiver selection has ${parsed.length} parts; the limit is ${NORMAL_BAKE_MAX_RECEIVER_PARTS}`
    }
    receiverPartIds = parsed
  }
  if (value.receiverFaceIds !== undefined) {
    const parsed = stringList(value.receiverFaceIds, 'receiverFaceIds')
    if (typeof parsed === 'string') return parsed
    if (parsed.length > NORMAL_BAKE_MAX_RECEIVER_FACES) {
      return `bake_surface_normals receiver selection has ${parsed.length} faces; the limit is ${NORMAL_BAKE_MAX_RECEIVER_FACES}`
    }
    receiverFaceIds = parsed
  }
  if (
    (receiverPartIds === undefined || receiverPartIds.length === 0) &&
    (receiverFaceIds === undefined || receiverFaceIds.length === 0)
  ) {
    return 'bake_surface_normals start requires receiverPartIds and/or receiverFaceIds'
  }
  if (typeof value.projectionDistance !== 'number' || !Number.isFinite(value.projectionDistance) || value.projectionDistance <= 0) {
    return 'bake_surface_normals start requires a finite positive projectionDistance'
  }
  let normalStrength: number | undefined
  if (value.normalStrength !== undefined) {
    if (typeof value.normalStrength !== 'number' || !Number.isFinite(value.normalStrength)) {
      return 'bake_surface_normals normalStrength must be a finite number in [0, 4]'
    }
    normalStrength = value.normalStrength
  }
  let posePolicy: NormalBakePosePolicy | undefined
  if (value.posePolicy !== undefined) {
    if (value.posePolicy !== 'strict' && value.posePolicy !== 'rigid-rest') {
      return 'bake_surface_normals posePolicy must be "strict" (default) or "rigid-rest"'
    }
    posePolicy = value.posePolicy
  }
  return {
    baseRevision: value.baseRevision as number,
    sourcePartIds,
    receiverPartIds,
    receiverFaceIds,
    projectionDistance: value.projectionDistance,
    normalStrength,
    replaceExistingNormalLayer: value.replaceExistingNormalLayer === true,
    supersample: typeof value.supersample === 'number' ? value.supersample : undefined,
    gutter: typeof value.gutter === 'number' ? value.gutter : undefined,
    ...(posePolicy === undefined ? {} : { posePolicy }),
  }
}

/**
 * One editor-owned registry of bake jobs. All entry points are
 * synchronous envelopes; the worker run itself continues in the
 * background after `start` returns.
 */
export class NormalBakeJobRegistry {
  readonly #deps: NormalBakeJobDeps
  readonly #jobs = new Map<string, BakeJob>()
  #counter = 0
  #unsubscribe: (() => void) | null = null
  #disposed = false
  #committing = 0

  constructor(deps: NormalBakeJobDeps) {
    this.#deps = deps
    this.#unsubscribe = deps.session.subscribe(() => {
      this.#invalidateStaleJobs()
    })
  }

  dispose(): void {
    this.#disposed = true
    this.#unsubscribe?.()
    this.#unsubscribe = null
    for (const job of this.#jobs.values()) {
      if (job.status === 'running' || job.status === 'ready') {
        job.controller.abort()
        job.candidate = null
        job.status = 'cancelled'
      }
    }
    this.#jobs.clear()
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now()
  }

  #hostGeneration(): number | undefined {
    try {
      return this.#deps.getProjectGeneration?.()
    } catch {
      return undefined
    }
  }

  #activeCount(): number {
    let count = 0
    for (const job of this.#jobs.values()) {
      if (job.status === 'running' || job.status === 'ready') count += 1
    }
    return count
  }

  #sweepExpired(): void {
    const now = this.#now()
    for (const job of this.#jobs.values()) {
      if (
        (job.status === 'running' || job.status === 'ready') &&
        now > job.expiresAt
      ) {
        job.controller.abort()
        job.candidate = null
        job.status = 'expired'
        job.stage = 'settled'
        job.error = { code: 'expired', message: 'Normal bake job expired before commit · nothing applied' }
      }
    }
    this.#trimTombstones()
  }

  #trimTombstones(): void {
    const settled = [...this.#jobs.values()].filter(
      (job) => job.status !== 'running' && job.status !== 'ready',
    )
    const excess = settled.length - NORMAL_BAKE_MAX_TOMBSTONES
    if (excess <= 0) return
    for (const job of settled.slice(0, excess)) {
      this.#jobs.delete(job.jobId)
    }
  }

  /** Invalidate every live job whose pin no longer matches the session. */
  #invalidateStaleJobs(): void {
    if (this.#disposed || this.#committing > 0) return
    const { session } = this.#deps
    const committed = session.committedDocument
    for (const job of this.#jobs.values()) {
      if (job.status !== 'running' && job.status !== 'ready') continue
      if (
        committed !== job.baseDocument ||
        session.revision !== job.revision ||
        session.generation !== job.generation ||
        this.#hostGeneration() !== job.hostGeneration
      ) {
        job.controller.abort()
        job.candidate = null
        job.status = 'invalidated'
        job.stage = 'settled'
        job.error = {
          code: 'stale',
          message: 'Normal bake discarded · the project changed while baking · nothing applied',
        }
      }
    }
    this.#trimTombstones()
  }

  #jobFor(value: Record<string, unknown>): { job: BakeJob } | { error: Record<string, unknown> } {
    this.#sweepExpired()
    this.#invalidateStaleJobs()
    const jobId = typeof value.jobId === 'string' ? value.jobId : null
    const candidateId = typeof value.candidateId === 'string' ? value.candidateId : null
    if (jobId === null && candidateId === null) {
      return {
        error: failure('invalid-arguments', 'bake_surface_normals requires a jobId (status/cancel) or candidateId (commit)'),
      }
    }
    if (jobId !== null) {
      const job = this.#jobs.get(jobId)
      if (job === undefined) {
        return { error: failure('unknown-job', `Unknown normal bake job "${jobId}"`) }
      }
      return { job }
    }
    for (const job of this.#jobs.values()) {
      if (job.candidateId === candidateId) return { job }
    }
    return { error: failure('unknown-candidate', `Unknown normal bake candidate "${candidateId}"`) }
  }

  /** Dispatch one bake_surface_normals action. Never throws. */
  handle(value: unknown): Record<string, unknown> {
    try {
      return this.#handle(value)
    } catch (error) {
      return failure(
        'invalid-arguments',
        error instanceof Error ? error.message : 'bake_surface_normals arguments are invalid.',
      )
    }
  }

  #handle(value: unknown): Record<string, unknown> {
    if (!isRecord(value)) {
      return failure('invalid-arguments', 'bake_surface_normals requires an object argument.')
    }
    const action = value.action
    if (action === 'start') return this.#start(value)
    if (action === 'status') return this.#status(value)
    if (action === 'cancel') return this.#cancel(value)
    if (action === 'commit') return this.#commit(value)
    return failure(
      'invalid-arguments',
      'bake_surface_normals action must be one of start, status, cancel, commit.',
    )
  }

  #start(value: Record<string, unknown>): Record<string, unknown> {
    this.#sweepExpired()
    this.#invalidateStaleJobs()
    const parsed = parseNormalBakeStart(value)
    if (typeof parsed === 'string') {
      return failure('invalid-arguments', parsed)
    }
    const { session } = this.#deps
    if (parsed.baseRevision !== session.revision) {
      return failure(
        'stale-revision',
        'bake_surface_normals start is pinned to a stale revision; inspect and retry.',
      )
    }
    if (session.isEditing) {
      return failure('busy', 'Finish the current edit before baking normals.')
    }
    const maxActive = this.#deps.maxActiveJobs ?? NORMAL_BAKE_MAX_ACTIVE_JOBS
    if (this.#activeCount() >= maxActive) {
      return failure('busy', `Too many active normal bake jobs (limit ${maxActive}); cancel or commit one first.`)
    }
    const baseDocument = session.committedDocument
    const revision = session.revision
    const generation = session.generation
    const hostGeneration = this.#hostGeneration()
    const jobId = `bake-job-${(this.#counter += 1)}`
    const controller = new AbortController()
    const job: BakeJob = {
      jobId,
      status: 'running',
      stage: 'validating',
      candidate: null,
      candidateId: null,
      controller,
      baseDocument,
      revision,
      generation,
      hostGeneration,
      expiresAt: this.#now() + (this.#deps.jobTtlMs ?? NORMAL_BAKE_JOB_TTL_MS),
      posePolicy: parsed.posePolicy ?? 'strict',
      error: null,
      summary: null,
      committedOutcome: null,
    }
    this.#jobs.set(jobId, job)

    const runBake: NormalBakeCandidateInput['runBake'] = (request, options) => {
      job.stage = 'baking'
      const delegate = this.#deps.runBake
      if (delegate !== undefined) return delegate(request, options)
      const workerFactory = options.workerFactory ?? this.#deps.workerFactory
      const hostOptions: RunNormalBakeOptions = {
        ...options,
        ...(workerFactory === undefined ? {} : { workerFactory }),
        ...(this.#deps.onBakeDiagnostics === undefined
          ? {}
          : { onDiagnostics: this.#deps.onBakeDiagnostics }),
      }
      const host = this.#deps.runBakeHost
      if (host !== undefined) return host(request, hostOptions)
      return defaultNormalBakeHostRunner().run(request, hostOptions)
    }

    void prepareNormalBakeCandidate({
      document: baseDocument,
      sourcePartIds: parsed.sourcePartIds,
      receiverPartIds: parsed.receiverPartIds,
      receiverFaceIds: parsed.receiverFaceIds,
      projectionDistance: parsed.projectionDistance,
      strength: parsed.normalStrength,
      supersample: parsed.supersample,
      gutter: parsed.gutter,
      replaceExistingNormalLayer: parsed.replaceExistingNormalLayer,
      posePolicy: parsed.posePolicy,
      viewState: this.#deps.getViewState?.(),
      limits: this.#deps.limits,
      signal: controller.signal,
      timeoutMs: this.#deps.timeoutMs,
      runBake,
      revision,
      generation,
    }).then(
      (prepared) => {
        if (this.#disposed || job.status !== 'running') return
        this.#invalidateStaleJobs()
        if (job.status !== 'running') return
        if (controller.signal.aborted) {
          job.status = 'cancelled'
          job.stage = 'settled'
          job.error = { code: 'cancelled', message: 'Normal bake cancelled · nothing changed' }
          return
        }
        if (!prepared.ok) {
          job.status = prepared.code === 'cancelled' ? 'cancelled' : 'failed'
          job.stage = 'settled'
          job.error = {
            code: prepared.code,
            message: prepared.message,
            ...(prepared.blockers === undefined ? {} : { blockers: [...prepared.blockers] }),
          }
          this.#trimTombstones()
          return
        }
        job.candidate = prepared.candidate
        job.candidateId = `bake-candidate-${prepared.candidate.id}`
        job.summary = summarize(prepared.candidate)
        job.status = 'ready'
        job.stage = 'ready'
      },
      (error: unknown) => {
        if (this.#disposed || job.status !== 'running') return
        job.status = 'failed'
        job.stage = 'settled'
        job.error = {
          code: 'worker-error',
          message: error instanceof Error ? error.message : 'Normal bake failed',
        }
        this.#trimTombstones()
      },
    )

    return {
      ok: true,
      action: 'start',
      jobId,
      status: 'running' as const,
      stage: 'validating' as const,
      revision,
      generation,
      posePolicy: job.posePolicy,
    }
  }

  #status(value: Record<string, unknown>): Record<string, unknown> {
    const found = this.#jobFor(value)
    if ('error' in found) return found.error
    const job = found.job
    return {
      ok: true,
      action: 'status',
      jobId: job.jobId,
      status: job.status,
      stage: job.stage,
      progress: { stage: job.stage, indeterminate: job.status === 'running' },
      candidateId: job.candidateId,
      revision: job.revision,
      generation: job.generation,
      posePolicy: job.posePolicy,
      ...(job.summary === null ? {} : { summary: job.summary }),
      ...(job.error === null ? {} : { error: job.error }),
      ...(job.committedOutcome === null ? {} : { commit: job.committedOutcome }),
    }
  }

  #cancel(value: Record<string, unknown>): Record<string, unknown> {
    const found = this.#jobFor(value)
    if ('error' in found) return found.error
    const job = found.job
    if (job.status === 'committed') {
      return failure('already-committed', 'Normal bake candidate was already committed.')
    }
    if (job.status === 'running' || job.status === 'ready') {
      job.controller.abort()
      job.candidate = null
      job.summary = null
      job.status = 'cancelled'
      job.stage = 'settled'
      job.error = { code: 'cancelled', message: 'Normal bake cancelled · nothing changed' }
    }
    this.#trimTombstones()
    return {
      ok: true,
      action: 'cancel',
      jobId: job.jobId,
      status: job.status,
      candidateId: job.candidateId,
    }
  }

  #commit(value: Record<string, unknown>): Record<string, unknown> {
    const candidateId = typeof value.candidateId === 'string' ? value.candidateId : null
    if (candidateId === null) {
      return failure('invalid-arguments', 'bake_surface_normals commit requires a candidateId.')
    }
    if (!Number.isSafeInteger(value.baseRevision) || (value.baseRevision as number) < 0) {
      return failure('invalid-arguments', 'bake_surface_normals commit requires a nonnegative safe-integer baseRevision.')
    }
    // Lost-response replay first: a completed commit returns its recorded
    // outcome even though the session revision has since advanced.
    for (const job of this.#jobs.values()) {
      if (job.candidateId === candidateId && job.committedOutcome !== null) {
        return { ...job.committedOutcome, replayed: true }
      }
    }
    const found = this.#jobFor({ candidateId })
    if ('error' in found) return found.error
    const job = found.job
    const { session } = this.#deps

    let removePartIds: string[] = []
    if (value.removePartIds !== undefined) {
      const parsed = stringList(value.removePartIds, 'removePartIds')
      if (typeof parsed === 'string') return failure('invalid-arguments', parsed)
      removePartIds = parsed
    }
    if (new Set(removePartIds).size !== removePartIds.length) {
      return failure('invalid-arguments', 'bake_surface_normals commit removePartIds contains duplicates.')
    }
    if (job.posePolicy === 'rigid-rest' && removePartIds.length > 0) {
      return {
        ...failure(
          'ineligible-removal',
          'bake_surface_normals commit cannot remove any parts under posePolicy "rigid-rest": all removals are disabled; the parts are retained and nothing was applied.',
        ),
        candidateId,
        jobId: job.jobId,
      }
    }
    const sourceIds = new Set(job.summary?.sourcePartIds ?? [])
    for (const partId of removePartIds) {
      if (job.summary !== null && !sourceIds.has(partId)) {
        return failure(
          'invalid-arguments',
          `bake_surface_normals commit removePartIds names "${partId}", which is not a bake source part.`,
        )
      }
    }
    // Eligibility (8ya.3): every named part must be an eligible bake
    // source in the candidate report. Ineligible ids reject the whole
    // transaction typed, with the candidate retained for a maps-only
    // (or eligible-subset) retry. Fresh lock state is rechecked in
    // `commitNormalBakeCandidate` against the current view state.
    if (removePartIds.length > 0 && job.summary !== null) {
      const eligibilityByPart = new Map(
        job.summary.eligibility.parts.map((row) => [row.partId, row] as const),
      )
      for (const partId of removePartIds) {
        const row = eligibilityByPart.get(partId)
        if (row === undefined || !row.eligible) {
          const reasons = row !== undefined && row.reasons.length > 0
            ? row.reasons.join(', ')
            : 'missing-projection'
          return {
            ...failure(
              'ineligible-removal',
              `bake_surface_normals commit cannot remove "${partId}": not eligible for scatter replacement (${reasons}); the part is retained and nothing was applied.`,
            ),
            candidateId,
            jobId: job.jobId,
          }
        }
      }
    }

    if (value.baseRevision !== job.revision) {
      return {
        ...failure('stale-revision', 'bake_surface_normals commit is pinned to a stale revision; nothing applied.'),
        candidateId,
        jobId: job.jobId,
      }
    }
    if (job.status === 'expired') {
      return { ...failure('expired', 'Normal bake candidate expired before commit · nothing applied'), candidateId, jobId: job.jobId }
    }
    if (job.status !== 'ready' || job.candidate === null) {
      return {
        ...failure(
          job.status === 'invalidated' ? 'stale' : job.status,
          job.error?.message ?? `Normal bake candidate is not ready (status ${job.status}).`,
        ),
        candidateId,
        jobId: job.jobId,
        status: job.status,
      }
    }
    if (session.isEditing) {
      return { ...failure('busy', 'Finish the current edit before baking normals.'), candidateId, jobId: job.jobId }
    }
    this.#committing += 1
    let commit: ReturnType<typeof commitNormalBakeCandidate>
    try {
      commit = commitNormalBakeCandidate(session, job.candidate, {
        getGeneration: () => session.generation,
        isCurrent: () =>
          session.committedDocument === job.baseDocument &&
          session.revision === job.revision &&
          session.generation === job.generation &&
          this.#hostGeneration() === job.hostGeneration,
        removePartIds,
        getViewState: () => this.#deps.getViewState?.(),
      })
    } finally {
      this.#committing -= 1
    }
    if (!commit.applied) {
      const code = commit.kind === 'stale'
        ? 'stale-revision'
        : commit.kind === 'already-committed'
          ? 'already-committed'
          : /cannot remove/.test(commit.message)
            ? 'ineligible-removal'
            : 'blocked'
      return { ...failure(code, commit.message), candidateId, jobId: job.jobId }
    }
    const outcome: Record<string, unknown> = {
      ok: true,
      action: 'commit',
      outcome: 'committed',
      candidateId,
      jobId: job.jobId,
      revision: session.revision,
      generation: session.generation,
      posePolicy: job.posePolicy,
      removedPartIds: [...removePartIds],
      summary: job.summary,
    }
    job.committedOutcome = outcome
    job.candidate = null
    job.status = 'committed'
    job.stage = 'settled'
    return outcome
  }

  /**
   * Candidate render document for a ready job (candidate renders never
   * mutate the live document). Returns null when unknown/invalidated.
   */
  getCandidateDocument(candidateId: string): unknown | null {
    this.#sweepExpired()
    this.#invalidateStaleJobs()
    for (const job of this.#jobs.values()) {
      if (job.candidateId === candidateId && job.status === 'ready' && job.candidate !== null) {
        return job.candidate.document
      }
    }
    return null
  }

  hasCandidate(candidateId: string): boolean {
    return this.getCandidateDocument(candidateId) !== null
  }

  /** Candidate summary for render echo metadata, when ready. */
  getCandidateSummary(candidateId: string): NormalBakeReadySummary | null {
    this.#sweepExpired()
    this.#invalidateStaleJobs()
    for (const job of this.#jobs.values()) {
      if (job.candidateId === candidateId && job.status === 'ready') return job.summary
    }
    return null
  }
}

function failure(code: string, message: string): Record<string, unknown> {
  return { ok: false, code, message }
}
