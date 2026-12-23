import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MotionReviewWorkerPool, disposeSharedMotionReviewPool, runMotionReview, type MotionReviewWorkerLike } from './runMotionReview'
import { reviewMotion } from '../editor/automaticMotionReview'
import { createAgentStressFixture } from '../editor/agentStressFixture'
import { createLiveEditorApi } from './liveEditorApi'
import { EditorSession } from '../editor/session'
import { createProject } from '../editor/document'

const SPEC = { clipId: 'clip-0', partIds: ['fold-0'], start: 0, end: 24, step: 1 }

class WorkerDouble implements MotionReviewWorkerLike {
  static instances: WorkerDouble[] = []
  static autoReply = false
  static failPost = false
  listeners = new Map<string, Set<(e: unknown) => void>>()
  onmessage: MotionReviewWorkerLike['onmessage'] = null
  onerror: MotionReviewWorkerLike['onerror'] = null
  onmessageerror: MotionReviewWorkerLike['onmessageerror'] = null
  posted: { document: never; spec: never; requestId: number }[] = []
  terminate = vi.fn(() => { this.terminated = true })
  terminated = false
  constructor() { WorkerDouble.instances.push(this) }
  addEventListener(type: string, fn: (e: unknown) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type)!.add(fn)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) { this.listeners.get(type)?.delete(fn) }
  listenerCount() { return [...this.listeners.values()].reduce((n, s) => n + s.size, 0) }
  emit(type: string, event: unknown) { for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event) }
  reply(data: unknown) { this.emit('message', { data }) }
  replyWithResult() {
    const msg = this.posted[this.posted.length - 1]
    this.reply({ requestId: msg.requestId, result: reviewMotion(msg.document, msg.spec) })
  }
  postMessage(message: never) {
    if (WorkerDouble.failPost) throw new Error('post failed')
    this.posted.push(message)
    if (WorkerDouble.autoReply) queueMicrotask(() => this.replyWithResult())
  }
}

function countingFactory() {
  return () => new WorkerDouble()
}

beforeEach(() => {
  WorkerDouble.instances = []
  WorkerDouble.autoReply = false
  WorkerDouble.failPost = false
})
afterEach(() => {
  vi.useRealTimers()
  disposeSharedMotionReviewPool()
})

describe('MotionReviewWorkerPool (W1)', () => {
  it('two sequential jobs construct ONE worker; teardown retains none', async () => {
    WorkerDouble.autoReply = true
    const pool = new MotionReviewWorkerPool({ createWorker: countingFactory(), idleTimeoutMs: 60_000 })
    const doc = createAgentStressFixture()
    const expected = reviewMotion(doc, SPEC)
    expect(await pool.run(doc, SPEC)).toEqual(expected)
    expect(await pool.run(doc, SPEC)).toEqual(expected)
    expect(WorkerDouble.instances).toHaveLength(1)
    expect(pool.stats()).toMatchObject({ constructions: 1, idle: 1, leased: 0, reusedLeases: 1, freshLeases: 1 })
    pool.dispose()
    expect(pool.stats().idle).toBe(0)
    expect(WorkerDouble.instances[0].terminate).toHaveBeenCalledTimes(1)
  })

  it('overlap: cancelling one leaves the other intact', async () => {
    const pool = new MotionReviewWorkerPool({ createWorker: countingFactory() })
    const doc = createAgentStressFixture()
    const abort = new AbortController()
    const p1 = pool.run(doc, SPEC, abort.signal)
    const p2 = pool.run(doc, SPEC)
    expect(WorkerDouble.instances).toHaveLength(2)
    const [w1, w2] = WorkerDouble.instances
    abort.abort()
    await expect(p1).rejects.toThrow('Review interrupted')
    expect(w1.terminated).toBe(true)
    expect(w2.terminated).toBe(false)
    w2.replyWithResult()
    expect(await p2).toEqual(reviewMotion(doc, SPEC))
    // F3: overflow workers are one-shot — the survivor terminates, never parks.
    expect(w2.terminated).toBe(true)
    expect(pool.stats()).toMatchObject({ idle: 0, leased: 0 })
    // A later solo job is slot-bound and parks for reuse.
    WorkerDouble.autoReply = true
    await pool.run(doc, SPEC)
    expect(pool.stats()).toMatchObject({ idle: 1, leased: 0 })
    pool.dispose()
  })

  it('pre-abort constructs nothing; mid-job cancel terminates and retry is fresh', async () => {
    const pool = new MotionReviewWorkerPool({ createWorker: countingFactory() })
    const doc = createAgentStressFixture()
    const pre = new AbortController(); pre.abort()
    await expect(pool.run(doc, SPEC, pre.signal)).rejects.toThrow('Review cancelled')
    expect(WorkerDouble.instances).toHaveLength(0)

    const abort = new AbortController()
    const p = pool.run(doc, SPEC, abort.signal)
    const w = WorkerDouble.instances[0]
    abort.abort()
    await expect(p).rejects.toThrow('Review interrupted')
    expect(w.terminated).toBe(true)
    expect(w.listenerCount()).toBe(0)
    expect(pool.stats().idle).toBe(0)

    WorkerDouble.autoReply = true
    await expect(pool.run(doc, SPEC)).resolves.toEqual(reviewMotion(doc, SPEC))
    expect(WorkerDouble.instances).toHaveLength(2)
    pool.dispose()
  })

  it('mismatched, malformed and error responses terminate and never park', async () => {
    const pool = new MotionReviewWorkerPool({ createWorker: countingFactory() })
    const doc = createAgentStressFixture()
    const cases: ((w: WorkerDouble) => void)[] = [
      w => w.reply({ requestId: 999999, result: {} }),
      w => w.reply({ requestId: w.posted[0].requestId }),
      w => w.reply({ requestId: w.posted[0].requestId, error: 'boom' }),
      w => w.emit('error', new Error('crash')),
      w => w.emit('messageerror', new Error('unserializable')),
      w => w.reply(null),
    ]
    for (const act of cases) {
      const before = WorkerDouble.instances.length
      const p = pool.run(doc, SPEC)
      const w = WorkerDouble.instances[before]
      act(w)
      await expect(p).rejects.toThrow()
      expect(w.terminated).toBe(true)
      expect(w.listenerCount()).toBe(0)
      expect(pool.stats().idle).toBe(0)
    }
    pool.dispose()
  })

  it('failed start and failed post reject, retain nothing, and retry works', async () => {
    const doc = createAgentStressFixture()
    let attempts = 0
    const pool = new MotionReviewWorkerPool({
      createWorker: () => { attempts++; if (attempts === 1) throw new Error('no worker'); return new WorkerDouble() },
    })
    await expect(pool.run(doc, SPEC)).rejects.toThrow('no worker')
    WorkerDouble.autoReply = true
    await expect(pool.run(doc, SPEC)).resolves.toEqual(reviewMotion(doc, SPEC))
    pool.dispose()

    WorkerDouble.failPost = true
    const pool2 = new MotionReviewWorkerPool({ createWorker: countingFactory() })
    await expect(pool2.run(doc, SPEC)).rejects.toThrow('post failed')
    expect(WorkerDouble.instances.at(-1)!.terminated).toBe(true)
    expect(pool2.stats().idle).toBe(0)
    WorkerDouble.failPost = false
    await expect(pool2.run(doc, SPEC)).resolves.toEqual(reviewMotion(doc, SPEC))
    pool2.dispose()
  })

  it('idle expiry terminates only the parked worker; stale timer cannot kill a later lease', async () => {
    vi.useFakeTimers()
    const pool = new MotionReviewWorkerPool({ createWorker: countingFactory(), idleTimeoutMs: 1000 })
    const doc = createAgentStressFixture()
    const p1 = pool.run(doc, SPEC)
    const w = WorkerDouble.instances[0]
    w.replyWithResult()
    await p1
    expect(pool.stats().idle).toBe(1)
    vi.advanceTimersByTime(500)
    // lease again before expiry, succeed, re-park with a fresh ticket
    const p2 = pool.run(doc, SPEC)
    w.replyWithResult()
    await p2
    // t=1100: first parking's deadline passes; the re-parked worker must survive
    vi.advanceTimersByTime(600)
    expect(w.terminated).toBe(false)
    expect(pool.stats().idle).toBe(1)
    vi.advanceTimersByTime(400) // second parking expires at t=1500
    expect(w.terminated).toBe(true)
    expect(pool.stats().idle).toBe(0)
    pool.dispose()
  })

  it('late callback from a cancelled lease never terminates a later lease', async () => {
    const pool = new MotionReviewWorkerPool({ createWorker: countingFactory() })
    const doc = createAgentStressFixture()
    const abort = new AbortController()
    const p1 = pool.run(doc, SPEC, abort.signal)
    const w1 = WorkerDouble.instances[0]
    const staleRequestId = w1.posted[0].requestId
    abort.abort()
    await expect(p1).rejects.toThrow('Review interrupted')
    const p2 = pool.run(doc, SPEC)
    const w2 = WorkerDouble.instances[1]
    // late message on the dead worker: listeners were detached, nothing happens
    w1.reply({ requestId: staleRequestId, result: reviewMotion(doc, SPEC) })
    expect(w2.terminated).toBe(false)
    w2.replyWithResult()
    await expect(p2).resolves.toEqual(reviewMotion(doc, SPEC))
    pool.dispose()
  })

  it('invalidate rejects in-flight leases and terminates the idle slot', async () => {
    const pool = new MotionReviewWorkerPool({ createWorker: countingFactory() })
    const doc = createAgentStressFixture()
    const p = pool.run(doc, SPEC)
    const w = WorkerDouble.instances[0]
    pool.invalidate()
    await expect(p).rejects.toThrow('Review interrupted')
    expect(w.terminated).toBe(true)
    expect(w.listenerCount()).toBe(0)
    WorkerDouble.autoReply = true
    await expect(pool.run(doc, SPEC)).resolves.toEqual(reviewMotion(doc, SPEC))
    pool.dispose()
    expect(pool.stats().idle).toBe(0)
  })

  it('abort listener is detached after every job on a shared signal (F6)', async () => {
    WorkerDouble.autoReply = true
    const pool = new MotionReviewWorkerPool({ createWorker: countingFactory() })
    const doc = createAgentStressFixture()
    const controller = new AbortController()
    const add = vi.spyOn(controller.signal, 'addEventListener')
    const remove = vi.spyOn(controller.signal, 'removeEventListener')
    await pool.run(doc, SPEC, controller.signal)
    await pool.run(doc, SPEC, controller.signal)
    expect(add).toHaveBeenCalledTimes(2)
    expect(remove).toHaveBeenCalledTimes(2)
    pool.dispose()
  })

  it('stale expiry timer cannot kill a later lease even if clearTimeout fails (F6)', async () => {
    vi.useFakeTimers()
    const pool = new MotionReviewWorkerPool({
      createWorker: countingFactory(), idleTimeoutMs: 1000,
      clearTimeoutFn: () => { throw new Error('clear failed') },
    })
    const doc = createAgentStressFixture()
    const p1 = pool.run(doc, SPEC)
    const w = WorkerDouble.instances[0]
    w.replyWithResult()
    await p1 // parked, timer A due at t=1000
    vi.advanceTimersByTime(500)
    const p2 = pool.run(doc, SPEC) // lease: clear fails (guarded), ticket A still pending
    w.replyWithResult()
    await p2 // re-parked, timer B due at t=1500
    vi.advanceTimersByTime(600) // timer A fires here — must be a no-op for timer B's slot
    expect(w.terminated).toBe(false)
    expect(pool.stats().idle).toBe(1)
    vi.advanceTimersByTime(400) // timer B expires the slot
    expect(w.terminated).toBe(true)
    pool.dispose()
  })

  it('standalone runMotionReview reuses one shared worker sequentially', async () => {
    WorkerDouble.autoReply = true
    vi.stubGlobal('Worker', WorkerDouble)
    try {
      const doc = createAgentStressFixture()
      await runMotionReview(doc, SPEC)
      await runMotionReview(doc, SPEC)
      expect(WorkerDouble.instances).toHaveLength(1)
    } finally {
      vi.unstubAllGlobals()
      disposeSharedMotionReviewPool()
    }
  })
})

describe('editor API integration (W1)', () => {
  const query = { kind: 'motion-analysis', clipId: 'clip-0', autoPairs: true,
    targetIds: ['fold-0', 'marker'], frameRange: { start: 0, end: 24, step: 1 } } as const

  it('sequential automatic jobs construct one worker; dispose retains none', async () => {
    vi.stubGlobal('Worker', WorkerDouble) // inspectDetailsAsync gates on a global Worker constructor
    WorkerDouble.autoReply = true
    const session = new EditorSession(createAgentStressFixture())
    const api = createLiveEditorApi({ session, motionReview: { createWorker: countingFactory(), idleTimeoutMs: 60_000 } })
    const r1 = await api.inspectDetailsAsync!(query)
    const r2 = await api.inspectDetailsAsync!(query)
    expect(r1.kind).toBe('motion-analysis')
    expect(r2.kind).toBe('motion-analysis')
    expect(WorkerDouble.instances).toHaveLength(1)
    expect(api.motionReviewStats!()).toMatchObject({ constructions: 1, idle: 1 })
    api.disposeMotionReviewWorker!()
    expect(api.motionReviewStats!().idle).toBe(0)
    expect(WorkerDouble.instances[0].terminated).toBe(true)
  })

  it('project replacement invalidates the in-flight lease as stale-revision', async () => {
    vi.stubGlobal('Worker', WorkerDouble)
    const session = new EditorSession(createAgentStressFixture())
    const api = createLiveEditorApi({ session, motionReview: { createWorker: countingFactory() } })
    const pending = api.inspectDetailsAsync!(query)
    const w = WorkerDouble.instances[0]
    session.replaceDocument(createProject({ id: 'replacement', name: 'Replacement' }))
    await expect(pending).rejects.toMatchObject({ code: 'stale-revision' })
    expect(w.terminated).toBe(true)
    expect(api.motionReviewStats!().idle).toBe(0)
    api.disposeMotionReviewWorker!()
  })

  it('host-token-only change invalidates the in-flight lease as stale-revision, no stale reuse (F6)', async () => {
    vi.stubGlobal('Worker', WorkerDouble)
    let hostGeneration = 0
    const session = new EditorSession(createAgentStressFixture())
    const api = createLiveEditorApi({ session, getProjectGeneration: () => hostGeneration,
      motionReview: { createWorker: countingFactory() } })
    const pendingA = api.inspectDetailsAsync!(query)
    const aExpect = expect(pendingA).rejects.toMatchObject({ code: 'stale-revision' })
    const wA = WorkerDouble.instances[0]
    hostGeneration = 1 // project token changes; session revision/generation do not
    const pendingB = api.inspectDetailsAsync!(query) // job-start sync invalidates old lease
    await aExpect
    expect(wA.terminated).toBe(true)
    expect(WorkerDouble.instances).toHaveLength(2) // B constructed fresh, never reused A's worker
    WorkerDouble.instances[1].replyWithResult()
    expect((await pendingB).kind).toBe('motion-analysis')
    expect(api.motionReviewStats!()).toMatchObject({ constructions: 2, freshLeases: 2, reusedLeases: 0 })
    api.disposeMotionReviewWorker!()
  })

  it('async automatic result base equals the sync autoPairs:false result (qe2v parity)', async () => {
    vi.stubGlobal('Worker', WorkerDouble)
    WorkerDouble.autoReply = true
    const session = new EditorSession(createAgentStressFixture())
    const api = createLiveEditorApi({ session, motionReview: { createWorker: countingFactory(), idleTimeoutMs: 60_000 } })
    const asyncResult = await api.inspectDetailsAsync!(query) as { automatic?: unknown; [k: string]: unknown }
    const syncBase = api.inspectDetails({ ...query, autoPairs: false }) as typeof asyncResult
    expect(asyncResult.automatic).toBeDefined()
    const { automatic, ...rest } = asyncResult
    expect({ ...rest, automatic: undefined }).toEqual({ ...syncBase, automatic: undefined })
    expect(api.motionReviewStats!().constructions).toBe(1)
    api.disposeMotionReviewWorker!()
  })

  it('pre-aborted signal rejects before any worker is constructed (qe2v)', async () => {
    vi.stubGlobal('Worker', WorkerDouble)
    WorkerDouble.autoReply = true
    const session = new EditorSession(createAgentStressFixture())
    const api = createLiveEditorApi({ session, motionReview: { createWorker: countingFactory() } })
    await expect(api.inspectDetailsAsync!(query, { signal: AbortSignal.abort() }))
      .rejects.toMatchObject({ code: 'invalid-arguments' })
    expect(api.motionReviewStats!().constructions).toBe(0)
    expect(WorkerDouble.instances).toHaveLength(0)
    api.disposeMotionReviewWorker!()
  })

  it('idle worker expires through the API pool with fake timers', async () => {
    vi.stubGlobal('Worker', WorkerDouble)
    vi.useFakeTimers()
    WorkerDouble.autoReply = true
    const session = new EditorSession(createAgentStressFixture())
    const api = createLiveEditorApi({ session, motionReview: { createWorker: countingFactory(), idleTimeoutMs: 1000 } })
    await api.inspectDetailsAsync!(query)
    expect(api.motionReviewStats!().idle).toBe(1)
    vi.advanceTimersByTime(1000)
    expect(WorkerDouble.instances[0].terminated).toBe(true)
    expect(api.motionReviewStats!().idle).toBe(0)
    api.disposeMotionReviewWorker!()
  })
})
