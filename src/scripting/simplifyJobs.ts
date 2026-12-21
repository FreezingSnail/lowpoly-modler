/**
 * Bounded, owner-scoped jobs for expensive simplification work.
 *
 * The registry deliberately knows nothing about project geometry. Callers
 * supply an async runner and publish its immutable result through this class.
 * Each job is pinned to its creating owner and revision, supports cooperative
 * cancellation, expires its retained result, and exposes bounded result pages.
 */

export type SimplifyJobState = 'running' | 'ready' | 'failed' | 'cancelled' | 'expired'
export type SimplifyJobAction = 'start' | 'status' | 'result' | 'cancel'

export interface SimplifyJobStart<T> {
  owner: string
  revision: number
  run: (signal: AbortSignal, progress: (completed: number, total: number) => void) => Promise<readonly T[]>
}

export interface SimplifyJobPage<T> {
  jobId: string
  revision: number
  offset: number
  nextOffset: number | null
  items: T[]
}

interface Job<T> {
  id: string
  owner: string
  revision: number
  state: SimplifyJobState
  controller: AbortController
  result: readonly T[] | null
  completed: number
  total: number
  expiresAt: number
  error?: string
  retainedBytes: number
  expiryTimer: ReturnType<typeof setTimeout> | null
}

export interface SimplifyJobOptions {
  now?: () => number
  ttlMs?: number
  maxActive?: number
  maxRetainedBytes?: number
  estimateBytes?: (item: unknown) => number
  pageItems?: number
}

export class SimplifyJobRegistry<T> {
  readonly #jobs = new Map<string, Job<T>>()
  readonly #now: () => number
  readonly #ttlMs: number
  readonly #maxActive: number
  readonly #maxRetainedBytes: number
  readonly #estimateBytes: (item: unknown) => number
  readonly #pageItems: number


  constructor(options: SimplifyJobOptions = {}) {
    this.#now = options.now ?? Date.now
    this.#ttlMs = options.ttlMs ?? 5 * 60_000
    this.#maxActive = options.maxActive ?? 2
    this.#maxRetainedBytes = options.maxRetainedBytes ?? 8 * 1024 * 1024
    this.#estimateBytes = options.estimateBytes ?? (() => 256)
    this.#pageItems = options.pageItems ?? 64
  }

  start(input: SimplifyJobStart<T>): { jobId: string; state: 'running'; revision: number } {
    this.#expire()
    if (this.#jobs.size >= 128 || this.#activeCount() >= this.#maxActive) throw new Error('busy')
    if (!input.owner || !Number.isSafeInteger(input.revision) || input.revision < 0) {
      throw new Error('invalid-input')
    }
    const id = `simplify-${crypto.randomUUID()}`
    const controller = new AbortController()
    const job: Job<T> = {
      id, owner: input.owner, revision: input.revision, state: 'running', controller,
      result: null, completed: 0, total: 0, expiresAt: this.#now() + this.#ttlMs,
      retainedBytes: 0, expiryTimer: null,
    }
    this.#jobs.set(id, job)
    job.expiryTimer = setTimeout(() => this.#expireJob(job), this.#ttlMs)
    void Promise.resolve().then(() => {
      if (controller.signal.aborted || job.state !== 'running') return [] as readonly T[]
      return input.run(controller.signal, (completed, total) => {
        if (job.state !== 'running') return
        job.completed = Math.max(0, Math.floor(completed))
        job.total = Math.max(job.completed, Math.floor(total))
      })
    }).then((result) => {
      if (job.state !== 'running' || controller.signal.aborted) return
      const items = [...result]
      const bytes = items.reduce((sum, item) => sum + Math.max(0, this.#estimateBytes(item)), 0)
      if (this.#retainedBytes() + bytes > this.#maxRetainedBytes) {
        job.state = 'failed'
        job.error = 'result-too-large'
        return
      }
      job.result = Object.freeze([...items])
      job.retainedBytes = bytes
      job.completed = job.total = items.length
      job.state = 'ready'
    }).catch((error: unknown) => {
      if (job.state !== 'running') return
      job.state = controller.signal.aborted ? 'cancelled' : 'failed'
      job.error = controller.signal.aborted ? 'cancelled' : 'worker-failed'
      void error
    })
    return { jobId: id, state: 'running', revision: input.revision }
  }

  status(jobId: string, owner: string): Record<string, unknown> {
    const job = this.#get(jobId, owner)
    return {
      jobId: job.id, state: job.state, revision: job.revision,
      completed: job.completed, total: job.total,
      ...(job.error ? { error: job.error } : {}),
    }
  }

  result(jobId: string, owner: string, revision: number, offset = 0, limit = this.#pageItems): SimplifyJobPage<T> {
    const job = this.#get(jobId, owner)
    if (job.revision !== revision) throw new Error('stale-revision')
    if (job.state !== 'ready' || job.result === null) throw new Error(job.state)
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > this.#pageItems) {
      throw new Error('invalid-arguments')
    }
    if (offset > job.result.length) throw new Error('invalid-arguments')
    const items: T[] = []
    let bytes = 2
    for (const item of job.result.slice(offset, offset + limit)) {
      bytes += this.#estimateBytes(item) + (items.length ? 1 : 0)
      if (bytes > 4000) {
        if (!items.length) throw new Error('row-too-large')
        break
      }
      items.push(item)
    }
    const next = offset + items.length
    return { jobId, revision, offset, nextOffset: next < job.result.length ? next : null, items }
  }

  cancel(jobId: string, owner: string): { jobId: string; state: SimplifyJobState } {
    const job = this.#get(jobId, owner)
    if (job.state === 'running') {
      job.controller.abort()
      this.#release(job)
      job.state = 'cancelled'
    }
    return { jobId, state: job.state }
  }

  invalidateRevision(revision: number): void {
    for (const job of this.#jobs.values()) {
      if (job.revision !== revision) {
        job.controller.abort()
        this.#release(job)
        job.state = 'cancelled'
        job.error = 'stale-revision'
      }
    }
  }

  disconnect(owner: string): void {
    for (const job of this.#jobs.values()) {
      if (job.owner === owner) this.#expireJob(job)
    }
  }

  #get(id: string, owner: string): Job<T> {
    this.#expire()
    const job = this.#jobs.get(id)
    if (!job || job.owner !== owner) throw new Error('unknown-job')
    return job
  }

  #activeCount(): number {
    return [...this.#jobs.values()].filter((job) => job.state === 'running').length
  }

  #retainedBytes(): number {
    return [...this.#jobs.values()].reduce((sum, job) => sum + job.retainedBytes, 0)
  }

  #release(job: Job<T>): void {
    job.result = null
    job.retainedBytes = 0
  }

  #expireJob(job: Job<T>): void {
    if (this.#jobs.get(job.id) !== job) return
    if (job.expiryTimer !== null) clearTimeout(job.expiryTimer)
    if (job.state === 'running') job.controller.abort()
    this.#release(job)
    job.state = 'expired'
    this.#jobs.delete(job.id)
  }

  #expire(): void {
    const now = this.#now()
    for (const job of this.#jobs.values()) {
      if (job.expiresAt > now) continue
      this.#expireJob(job)
    }
  }
}
