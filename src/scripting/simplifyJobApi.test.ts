import { describe, expect, it, vi } from 'vitest'
import { EditorSession } from '../editor/session'
import { createAgentStressFixture } from '../editor/agentStressFixture'
import { classifySimplifyPart } from './simplifyClassification'
import { createLiveEditorApi } from './liveEditorApi'
import { runSimplifyWorker } from './runSimplifyWorker'

const settle = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('simplify job API', () => {
  it('runs preview jobs without blocking summaries and enforces owner, cancellation, failure and revision pins', async () => {
    const session = new EditorSession(createAgentStressFixture())
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const worker = vi.fn<typeof runSimplifyWorker>(async (document, viewState, _commit, signal, progress) => {
      await gate
      if (signal.aborted) throw new DOMException('aborted', 'AbortError')
      const rows = document.parts.map((part) => classifySimplifyPart(document, part, viewState).row)
      progress(rows.length, rows.length)
      return { rows }
    })
    const api = createLiveEditorApi({ session, simplifyWorker: worker })
    const started = api.inspectDetails(
      { kind: 'simplify-job', action: 'start', partId: 'fold-0' },
      { jobOwner: 'a' },
    ) as { jobId: string; revision: number }
    expect(started.jobId).toBeTruthy()
    expect(api.inspectDetails({ kind: 'summary' })).toMatchObject({ kind: 'summary' })
    expect(() => api.inspectDetails(
      { kind: 'simplify-job', action: 'status', jobId: started.jobId },
      { jobOwner: 'b' },
    )).toThrow()
    release()
    await settle()
    expect(api.inspectDetails(
      { kind: 'simplify-job', action: 'status', jobId: started.jobId },
      { jobOwner: 'a' },
    )).toMatchObject({ state: 'ready' })
    expect(api.inspectDetails(
      { kind: 'simplify-job', action: 'result', jobId: started.jobId },
      { jobOwner: 'a' },
    )).toMatchObject({ items: [expect.objectContaining({ partId: 'fold-0' })] })

    const canceled = api.inspectDetails(
      { kind: 'simplify-job', action: 'start', partId: 'fold-0' },
      { jobOwner: 'a' },
    ) as { jobId: string }
    api.inspectDetails(
      { kind: 'simplify-job', action: 'cancel', jobId: canceled.jobId },
      { jobOwner: 'a' },
    )
    await settle()

    worker.mockImplementationOnce(async () => { throw new Error('simulated worker crash') })
    const failed = api.inspectDetails(
      { kind: 'simplify-job', action: 'start', partId: 'fold-0' },
      { jobOwner: 'a' },
    ) as { jobId: string }
    await settle()
    expect(api.inspectDetails(
      { kind: 'simplify-job', action: 'status', jobId: failed.jobId },
      { jobOwner: 'a' },
    )).toMatchObject({ state: 'failed' })

    worker.mockImplementationOnce(async () => ({ rows: [] }))
    const stale = api.inspectDetails(
      { kind: 'simplify-job', action: 'start', partId: 'fold-0' },
      { jobOwner: 'a' },
    ) as { jobId: string }
    session.apply((document) => ({ ...document, name: 'Changed' }))
    await settle()
    expect(() => api.inspectDetails(
      { kind: 'simplify-job', action: 'status', jobId: stale.jobId },
      { jobOwner: 'a' },
    )).toThrow()
  })
})
