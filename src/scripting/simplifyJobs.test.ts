import { describe, expect, it } from 'vitest'
import { SimplifyJobRegistry } from './simplifyJobs'

const flush = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('SimplifyJobRegistry', () => {
  it('retains results in bounded owner and revision pinned pages', async () => {
    const jobs = new SimplifyJobRegistry<number>({ pageItems: 2 })
    const started = jobs.start({ owner: 'client-a', revision: 7, run: async () => [1, 2, 3] })
    expect(started.state).toBe('running')
    await flush()
    expect(jobs.status(started.jobId, 'client-a')).toMatchObject({ state: 'ready', revision: 7 })
    expect(jobs.result(started.jobId, 'client-a', 7)).toMatchObject({
      items: [1, 2], nextOffset: 2,
    })
    expect(jobs.result(started.jobId, 'client-a', 7, 2)).toMatchObject({
      items: [3], nextOffset: null,
    })
    expect(() => jobs.status(started.jobId, 'client-b')).toThrow('unknown-job')
    expect(() => jobs.result(started.jobId, 'client-a', 8)).toThrow('stale-revision')
  })

  it('cancels active work and ignores a late worker result', async () => {
    const jobs = new SimplifyJobRegistry<number>()
    let finish!: (items: number[]) => void
    const started = jobs.start({
      owner: 'a', revision: 1,
      run: () => new Promise<number[]>((resolve) => { finish = resolve }),
    })
    await flush()
    expect(jobs.cancel(started.jobId, 'a')).toMatchObject({ state: 'cancelled' })
    finish([4])
    await flush()
    expect(jobs.status(started.jobId, 'a')).toMatchObject({ state: 'cancelled' })
    expect(() => jobs.result(started.jobId, 'a', 1)).toThrow('cancelled')
  })

  it('expires retained jobs and releases their results', async () => {
    let now = 100
    const jobs = new SimplifyJobRegistry<number>({ now: () => now, ttlMs: 10 })
    const started = jobs.start({ owner: 'a', revision: 1, run: async () => [1] })
    await flush()
    now = 111
    expect(() => jobs.status(started.jobId, 'a')).toThrow('unknown-job')
  })

  it('bounds concurrent workers', () => {
    const jobs = new SimplifyJobRegistry<number>({ maxActive: 1 })
    jobs.start({ owner: 'a', revision: 1, run: () => new Promise<number[]>(() => {}) })
    expect(() => jobs.start({ owner: 'a', revision: 1, run: async () => [] })).toThrow('busy')
  })
})
