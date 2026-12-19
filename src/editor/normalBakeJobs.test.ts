import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import {
  createPart,
  createProject,
  type Face,
  type Mesh,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
  type Vec3,
} from './document'
import { EditorSession } from './session'
import { decodeNormalMapPixels } from '../viewport/sceneObjects'
import {
  NormalBakeJobRegistry,
  parseNormalBakeStart,
} from './normalBakeJobs'
import {
  bakeNormalsKernel,
  type NormalBakeKernelRequest,
  type NormalBakeKernelResult,
  type NormalBakeQueryCounters,
  type NormalBakeWorkerDiagnostics,
} from '../paint/normalBakeKernel'
import { packNormalBakeJobResponse } from '../paint/normalBakePacked'
import {
  NativeNormalBakeClient,
  type NativeBakeInvoke,
} from '../desktop/normalBakeNative'
import { NormalBakeHostRunner } from './normalBakeHostRunner'

/**
 * 8ya.2 registry tests: synthetic fixtures only (same ridge-over-panel
 * shape as the 8ya.1 action tests). Desktop and MCP share this registry
 * through `liveEditorApi.bakeSurfaceNormals`, so registry-level equality
 * here plus the live-API test pins the shared output.
 */

const PAGE = 32

function greyPage(id: string, ownerPartId: string): TextureRecord {
  const pixels = new Uint8Array(PAGE * PAGE * 4)
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 170; pixels[i + 1] = 160; pixels[i + 2] = 150; pixels[i + 3] = 255
  }
  return { id, ownerPartId, width: PAGE, height: PAGE, pixels }
}

function quadPart(id: string, textureId = 'page'): PartRecord {
  const vertices = [
    { id: `${id}-v0`, position: { x: -1, y: -1, z: 0 } },
    { id: `${id}-v1`, position: { x: 1, y: -1, z: 0 } },
    { id: `${id}-v2`, position: { x: 1, y: 1, z: 0 } },
    { id: `${id}-v3`, position: { x: -1, y: 1, z: 0 } },
  ]
  const face: Face = {
    id: `${id}-face`,
    vertexIds: vertices.map((v) => v.id),
    baseColor: [200, 30, 30, 255],
    textureId,
    slot: 0,
    uvs: [{ u: 0, v: 0 }, { u: 1, v: 0 }, { u: 1, v: 1 }, { u: 0, v: 1 }],
  }
  return createPart({
    id, name: id,
    transform: { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } },
    mesh: { vertices, faces: [face] },
  })
}

function ridgePart(id: string): PartRecord {
  const p = (name: string, x: number, y: number, z: number) => ({ id: `${id}-${name}`, position: { x, y, z } satisfies Vec3 })
  const a = p('a', -1, -1, 0.04); const b = p('b', 0, -1, 0.54); const c = p('c', 0, 1, 0.54)
  const d = p('d', -1, 1, 0.04); const e = p('e', 1, -1, 0.04); const f = p('f', 1, 1, 0.04)
  const mesh: Mesh = {
    vertices: [a, b, c, d, e, f],
    faces: [
      { id: `${id}-left`, vertexIds: [a.id, b.id, c.id, d.id], baseColor: [90, 90, 200, 255], textureId: null, slot: null, uvs: null },
      { id: `${id}-right`, vertexIds: [b.id, e.id, f.id, c.id], baseColor: [90, 200, 90, 255], textureId: null, slot: null, uvs: null },
    ],
  }
  return createPart({
    id, name: id,
    transform: { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } },
    mesh,
  })
}

function buildDocument(): ProjectDocument {
  return createProject({
    id: 'bake-jobs-fixture',
    name: 'Bake jobs fixture',
    parts: [quadPart('receiver'), ridgePart('source')],
    textures: [greyPage('page', 'receiver')],
  })
}

function buildMultiPageDocument(): ProjectDocument {
  return createProject({
    id: 'bake-jobs-multipage-fixture',
    name: 'Bake jobs multipage fixture',
    parts: [quadPart('receiver-a', 'page-a'), quadPart('receiver-b', 'page-b'), ridgePart('source')],
    textures: [greyPage('page-a', 'receiver-a'), greyPage('page-b', 'receiver-b')],
  })
}

function multiPageStartArgs(revision: number): Record<string, unknown> {
  return {
    action: 'start',
    baseRevision: revision,
    sourcePartIds: ['source'],
    receiverPartIds: ['receiver-a', 'receiver-b'],
    projectionDistance: 0.6,
  }
}

function digestKernelResult(result: NormalBakeKernelResult): string {
  const hash = createHash('sha256')
  if (!result.ok) {
    hash.update(JSON.stringify({ ok: false, code: result.code, message: result.message, pages: result.pages }))
    return hash.digest('hex')
  }
  hash.update(JSON.stringify({
    ok: true,
    sourceTriangles: result.sourceTriangles,
    sourceTrianglesUsed: result.sourceTrianglesUsed,
    degenerateSourceTriangles: result.degenerateSourceTriangles,
    ambiguousSamples: result.ambiguousSamples,
    usedSourceTriangleIndices: result.usedSourceTriangleIndices,
    ambiguousSourceTriangleIndices: result.ambiguousSourceTriangleIndices,
    sourceTriangleFirstHitCounts: result.sourceTriangleFirstHitCounts,
    sourceTriangleThroughCounts: result.sourceTriangleThroughCounts,
    pages: result.pages.map((page) => ({
      textureId: page.textureId,
      width: page.width,
      height: page.height,
      stats: page.stats,
    })),
  }))
  for (const page of result.pages) hash.update(page.pixels)
  return hash.digest('hex')
}

function normalMapDigests(document: ProjectDocument): Record<string, string> {
  const out: Record<string, string> = {}
  for (const texture of document.textures) {
    const bytes = normalBytes(document, texture.id)
    if (bytes.length > 0) out[texture.id] = createHash('sha256').update(bytes).digest('hex')
  }
  return out
}

function syncRunner() {
  return (request: NormalBakeKernelRequest) => ({
    promise: Promise.resolve(bakeNormalsKernel(request)),
    cancel: () => {},
  })
}

async function flush(): Promise<void> {
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
}

function startArgs(revision: number): Record<string, unknown> {
  return {
    action: 'start',
    baseRevision: revision,
    sourcePartIds: ['source'],
    receiverPartIds: ['receiver'],
    projectionDistance: 0.6,
  }
}

function normalBytes(document: ProjectDocument, textureId = 'page'): Uint8Array {
  const layer = document.textures.find((t) => t.id === textureId)?.normalMap
  return layer?.kind === 'png' ? layer.sourceBytes : new Uint8Array()
}

async function waitForJobStatus(
  registry: NormalBakeJobRegistry,
  jobId: string,
  expected: readonly string[],
): Promise<Record<string, unknown>> {
  for (let i = 0; i < 200; i += 1) {
    await flush()
    const status = registry.handle({ action: 'status', jobId })
    if (expected.includes(status.status as string)) return status
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`normal bake job did not reach ${expected.join('/')}`)
}

describe('parseNormalBakeStart', () => {
  it('rejects oversized selections before any allocation', () => {
    const parsed = parseNormalBakeStart({
      baseRevision: 0,
      sourcePartIds: Array.from({ length: 1025 }, (_, i) => `p${i}`),
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
    })
    expect(typeof parsed).toBe('string')
    expect(parsed).toContain('limit is 1024')
  })

  it('requires receivers and a positive projection distance', () => {
    expect(typeof parseNormalBakeStart({ baseRevision: 0, sourcePartIds: ['s'], projectionDistance: 0.6 })).toBe('string')
    expect(typeof parseNormalBakeStart({ baseRevision: 0, sourcePartIds: ['s'], receiverPartIds: ['r'], projectionDistance: -1 })).toBe('string')
  })
})

describe('NormalBakeJobRegistry', () => {
  it('starts, reports a ready candidate, commits maps once, and undo restores', async () => {
    const session = new EditorSession(buildDocument())
    const registry = new NormalBakeJobRegistry({ session, runBake: syncRunner() })
    const revision = session.revision
    const started = registry.handle(startArgs(revision))
    expect(started.ok).toBe(true)
    const jobId = started.jobId as string
    await flush()
    const status = registry.handle({ action: 'status', jobId })
    expect(status.status).toBe('ready')
    expect(typeof status.candidateId).toBe('string')
    const summary = status.summary as {
      totals: Record<string, unknown>
      eligibility: {
        removalSupported: boolean
        retainedPartIds: string[]
        eligibleRemovalPartIds: string[]
        parts: Array<{ partId: string; eligible: boolean; reasons: string[] }>
      }
    }
    expect(Number(summary.totals.hitTexels)).toBeGreaterThan(0)
    expect(summary.totals.textureBytes).toBeGreaterThan(0)
    expect(summary.eligibility.removalSupported).toBe(true)
    // The tall ridge exceeds the substantial-height limit, so it is
    // measured ineligible and retained (8ya.3).
    expect(summary.eligibility.retainedPartIds).toEqual(['source'])
    expect(summary.eligibility.parts[0]!.reasons).toContain('substantial-height')

    const before = session.document
    const committed = registry.handle({
      action: 'commit', candidateId: status.candidateId, baseRevision: revision,
    })
    expect(committed.ok).toBe(true)
    expect(committed.outcome).toBe('committed')
    expect(session.revision).toBe(revision + 1)
    expect(session.document).not.toBe(before)
    expect(normalBytes(session.document).length).toBeGreaterThan(0)
    // Colour pixels untouched.
    const texBefore = before.textures[0]!.pixels
    const texAfter = session.document.textures[0]!.pixels
    expect([...texAfter]).toEqual([...texBefore])

    expect(session.undo()).toBe(true)
    expect(session.document.textures[0]!.normalMap).toBeUndefined()
    registry.dispose()
  })

  it('produces identical committed bytes on independent registries (desktop == MCP path)', async () => {
    const run = async (): Promise<Uint8Array> => {
      const session = new EditorSession(buildDocument())
      const registry = new NormalBakeJobRegistry({ session, runBake: syncRunner() })
      const revision = session.revision
      const started = registry.handle(startArgs(revision))
      await flush()
      const status = registry.handle({ action: 'status', jobId: started.jobId })
      const committed = registry.handle({ action: 'commit', candidateId: status.candidateId, baseRevision: revision })
      expect(committed.ok).toBe(true)
      const bytes = normalBytes(session.document)
      registry.dispose()
      return bytes
    }
    const [a, b] = [await run(), await run()]
    expect([...a]).toEqual([...b])
    expect(decodeNormalMapPixels(a, PAGE, PAGE)).not.toBeNull()
  })

  it('rejects a stale start revision and stays usable', async () => {
    const session = new EditorSession(buildDocument())
    const registry = new NormalBakeJobRegistry({ session, runBake: syncRunner() })
    const stale = registry.handle(startArgs(session.revision + 9))
    expect(stale.ok).toBe(false)
    expect(stale.code).toBe('stale-revision')
    const started = registry.handle(startArgs(session.revision))
    expect(started.ok).toBe(true)
    await flush()
    expect(registry.handle({ action: 'status', jobId: started.jobId }).status).toBe('ready')
    registry.dispose()
  })

  it('reports validation failure as a typed job error with the project untouched', async () => {
    const session = new EditorSession(buildDocument())
    const before = session.document
    const registry = new NormalBakeJobRegistry({ session, runBake: syncRunner() })
    const started = registry.handle({
      ...startArgs(session.revision),
      receiverPartIds: ['missing-part'],
    })
    await flush()
    const status = registry.handle({ action: 'status', jobId: started.jobId })
    expect(status.status).toBe('failed')
    expect((status.error as { code: string }).code).toBe('invalid-input')
    expect(session.document).toBe(before)
    expect(session.canUndo).toBe(false)
    registry.dispose()
  })

  it('cancel releases a running job and leaves the project untouched', async () => {
    const session = new EditorSession(buildDocument())
    const before = session.document
    let release: (() => void) | null = null
    let aborted = false
    const runBake = (request: NormalBakeKernelRequest, options: { signal?: AbortSignal }) => ({
      promise: new Promise<NormalBakeKernelResult>((resolve) => {
        release = () => resolve(bakeNormalsKernel(request))
        options.signal?.addEventListener('abort', () => {
          aborted = true
          resolve({ ok: false, code: 'cancelled', message: 'Normal bake was cancelled' })
        }, { once: true })
      }),
      cancel: () => {},
    })
    void release; void aborted
    const registry = new NormalBakeJobRegistry({ session, runBake })
    const started = registry.handle(startArgs(session.revision))
    const running = registry.handle({ action: 'status', jobId: started.jobId })
    expect(running.status).toBe('running')
    const cancelled = registry.handle({ action: 'cancel', jobId: started.jobId })
    expect(cancelled.ok).toBe(true)
    expect(cancelled.status).toBe('cancelled')
    await flush()
    expect(session.document).toBe(before)
    expect(session.canUndo).toBe(false)
    expect(registry.handle({ action: 'status', jobId: started.jobId }).status).toBe('cancelled')
    // Commit after cancel is a typed failure, never an apply.
    const commit = registry.handle({ action: 'commit', candidateId: 'bake-candidate-1', baseRevision: 0 })
    expect(commit.ok).toBe(false)
    registry.dispose()
  })

  it('cancel of a ready candidate releases it for commit', async () => {
    const session = new EditorSession(buildDocument())
    const registry = new NormalBakeJobRegistry({ session, runBake: syncRunner() })
    const started = registry.handle(startArgs(session.revision))
    await flush()
    const status = registry.handle({ action: 'status', jobId: started.jobId })
    const cancelled = registry.handle({ action: 'cancel', candidateId: status.candidateId })
    expect(cancelled.ok).toBe(true)
    const commit = registry.handle({ action: 'commit', candidateId: status.candidateId, baseRevision: session.revision })
    expect(commit.ok).toBe(false)
    expect(commit.code).toBe('cancelled')
    expect(session.canUndo).toBe(false)
    registry.dispose()
  })

  it('replaying a completed commit returns the recorded outcome without re-applying', async () => {
    const session = new EditorSession(buildDocument())
    const registry = new NormalBakeJobRegistry({ session, runBake: syncRunner() })
    const revision = session.revision
    const started = registry.handle(startArgs(revision))
    await flush()
    const status = registry.handle({ action: 'status', jobId: started.jobId })
    const args = { action: 'commit', candidateId: status.candidateId, baseRevision: revision }
    const first = registry.handle(args)
    expect(first.ok).toBe(true)
    const afterFirst = session.revision
    const second = registry.handle(args)
    expect(second.ok).toBe(true)
    expect(second.replayed).toBe(true)
    expect(second.revision).toBe(first.revision)
    expect(second.candidateId).toBe(first.candidateId)
    expect(session.revision).toBe(afterFirst)
    registry.dispose()
  })

  it('invalidates a ready candidate when the scene is edited', async () => {
    const session = new EditorSession(buildDocument())
    const registry = new NormalBakeJobRegistry({ session, runBake: syncRunner() })
    const revision = session.revision
    const started = registry.handle(startArgs(revision))
    await flush()
    const status = registry.handle({ action: 'status', jobId: started.jobId })
    expect(status.status).toBe('ready')
    // Any committed edit invalidates the pin.
    session.apply((doc) => ({ ...doc, name: 'Edited elsewhere' }))
    const after = registry.handle({ action: 'status', jobId: started.jobId })
    expect(after.status).toBe('invalidated')
    const commit = registry.handle({ action: 'commit', candidateId: status.candidateId, baseRevision: revision })
    expect(commit.ok).toBe(false)
    expect(['stale', 'stale-revision']).toContain(commit.code)
    expect(session.document.name).toBe('Edited elsewhere')
    expect(session.document.textures[0]!.normalMap).toBeUndefined()
    registry.dispose()
  })

  it('invalidates on project replacement', async () => {
    const session = new EditorSession(buildDocument())
    const registry = new NormalBakeJobRegistry({ session, runBake: syncRunner() })
    const revision = session.revision
    const started = registry.handle(startArgs(revision))
    await flush()
    const status = registry.handle({ action: 'status', jobId: started.jobId })
    const replacement = buildDocument()
    session.replaceDocument({ ...replacement, name: 'Replacement' })
    const after = registry.handle({ action: 'status', jobId: started.jobId })
    expect(after.status).toBe('invalidated')
    const commit = registry.handle({ action: 'commit', candidateId: status.candidateId, baseRevision: revision })
    expect(commit.ok).toBe(false)
    expect(session.document.textures[0]!.normalMap).toBeUndefined()
    registry.dispose()
  })

  it('rejects ineligible removal commits typed while retaining the ready candidate', async () => {
    const session = new EditorSession(buildDocument())
    const registry = new NormalBakeJobRegistry({ session, runBake: syncRunner() })
    const revision = session.revision
    const started = registry.handle(startArgs(revision))
    await flush()
    const status = registry.handle({ action: 'status', jobId: started.jobId })
    const removal = registry.handle({
      action: 'commit', candidateId: status.candidateId, baseRevision: revision, removePartIds: ['source'],
    })
    expect(removal.ok).toBe(false)
    expect(removal.code).toBe('ineligible-removal')
    expect(registry.handle({ action: 'status', jobId: started.jobId }).status).toBe('ready')
    const mapsOnly = registry.handle({ action: 'commit', candidateId: status.candidateId, baseRevision: revision })
    expect(mapsOnly.ok).toBe(true)
    registry.dispose()
  })

  it('rejects removePartIds that are not bake sources', async () => {
    const session = new EditorSession(buildDocument())
    const registry = new NormalBakeJobRegistry({ session, runBake: syncRunner() })
    const revision = session.revision
    const started = registry.handle(startArgs(revision))
    await flush()
    const status = registry.handle({ action: 'status', jobId: started.jobId })
    const bad = registry.handle({
      action: 'commit', candidateId: status.candidateId, baseRevision: revision, removePartIds: ['nope'],
    })
    expect(bad.ok).toBe(false)
    expect(bad.code).toBe('invalid-arguments')
    registry.dispose()
  })

  it('expires jobs past their lifetime and releases the candidate', async () => {
    const session = new EditorSession(buildDocument())
    let now = 1000
    const registry = new NormalBakeJobRegistry({
      session, runBake: syncRunner(), now: () => now, jobTtlMs: 5000,
    })
    const revision = session.revision
    const started = registry.handle(startArgs(revision))
    await flush()
    expect(registry.handle({ action: 'status', jobId: started.jobId }).status).toBe('ready')
    now = 1000 + 5001
    const expired = registry.handle({ action: 'status', jobId: started.jobId })
    expect(expired.status).toBe('expired')
    const commit = registry.handle({ action: 'commit', candidateId: (expired.candidateId as string) ?? 'x', baseRevision: revision })
    expect(commit.ok).toBe(false)
    expect(session.canUndo).toBe(false)
    registry.dispose()
  })

  it('bounds active jobs and reports busy', async () => {
    const session = new EditorSession(buildDocument())
    const registry = new NormalBakeJobRegistry({ session, runBake: syncRunner(), maxActiveJobs: 1 })
    const first = registry.handle(startArgs(session.revision))
    expect(first.ok).toBe(true)
    const second = registry.handle(startArgs(session.revision))
    expect(second.ok).toBe(false)
    expect(second.code).toBe('busy')
    registry.dispose()
  })

  it('exposes the candidate document for comparison renders without mutating the live document', async () => {
    const session = new EditorSession(buildDocument())
    const before = session.document
    const registry = new NormalBakeJobRegistry({ session, runBake: syncRunner() })
    const started = registry.handle(startArgs(session.revision))
    await flush()
    const status = registry.handle({ action: 'status', jobId: started.jobId })
    const candidateDoc = registry.getCandidateDocument(status.candidateId as string) as ProjectDocument
    expect(candidateDoc).not.toBeNull()
    expect(candidateDoc.textures[0]!.normalMap).toBeDefined()
    expect(session.document).toBe(before)
    expect(session.document.textures[0]!.normalMap).toBeUndefined()
    registry.dispose()
    expect(registry.getCandidateDocument(status.candidateId as string)).toBeNull()
  })

  it('reuses spatial buckets through the worker job path with identical digests', async () => {
    const session = new EditorSession(buildMultiPageDocument())
    const requests: NormalBakeKernelRequest[] = []
    const results: NormalBakeKernelResult[] = []
    const cachedCounters: NormalBakeQueryCounters[] = []
    const workerFactory = () => {
      let onMessage: ((event: { data?: unknown }) => void) | null = null
      const worker = {
        postMessage(message: unknown) {
          const request = message as NormalBakeKernelRequest
          requests.push(request)
          const result = bakeNormalsKernel(request, {
            onQueryCounters: (counters) => { cachedCounters.push(counters) },
          })
          results.push(result)
          queueMicrotask(() => onMessage?.({
            data: {
              type: 'geometry-normal-bake-result',
              requestId: request.requestId,
              result,
            },
          }))
        },
        terminate() {},
        addEventListener(type: string, listener: (event: { data?: unknown }) => void) {
          if (type === 'message') onMessage = listener
        },
        removeEventListener() {},
      }
      return worker as never
    }
    const registry = new NormalBakeJobRegistry({ session, workerFactory })
    const started = registry.handle(multiPageStartArgs(session.revision))
    expect(started.ok).toBe(true)
    const status = await waitForJobStatus(registry, started.jobId as string, ['ready'])
    expect(status.status).toBe('ready')
    expect(requests).toHaveLength(1)
    expect(cachedCounters).toHaveLength(1)
    const cachedResult = results[0]!
    expect(cachedResult.ok).toBe(true)
    if (!cachedResult.ok) return
    expect(cachedResult.pages).toHaveLength(2)
    const request = requests[0]!
    const holder: { counters: NormalBakeQueryCounters | null } = { counters: null }
    const uncachedResult = bakeNormalsKernel(request, {
      cacheSpatialBuckets: false,
      onQueryCounters: (counters) => { holder.counters = counters },
    })
    if (holder.counters === null) throw new Error('expected uncached counters')
    const uncached = holder.counters
    expect(digestKernelResult(cachedResult)).toBe(digestKernelResult(uncachedResult))
    const cached = cachedCounters[0]!
    expect(cached.queries).toBe(uncached.queries)
    expect(cached.narrowRayTests).toBe(uncached.narrowRayTests)
    expect(cached.bucketCacheHits).toBeGreaterThan(0)
    expect(cached.gridBucketLookups).toBeLessThan(uncached.gridBucketLookups)
    const candidateDoc = registry.getCandidateDocument(status.candidateId as string) as ProjectDocument
    expect(Object.keys(normalMapDigests(candidateDoc)).sort()).toEqual(['page-a', 'page-b'])
    registry.dispose()
  })

  it('reports a worker timeout typed and terminates the worker', async () => {
    const session = new EditorSession(buildDocument())
    let terminated = 0
    const workerFactory = () => ({
      postMessage() {},
      terminate() { terminated += 1 },
      addEventListener() {},
      removeEventListener() {},
    }) as never
    const registry = new NormalBakeJobRegistry({ session, workerFactory, timeoutMs: 15 })
    const started = registry.handle(startArgs(session.revision))
    expect(started.ok).toBe(true)
    const status = await waitForJobStatus(registry, started.jobId as string, ['failed'])
    expect(status.status).toBe('failed')
    expect((status.error as { code: string }).code).toBe('timeout')
    expect(terminated).toBe(1)
    expect(session.canUndo).toBe(false)
    registry.dispose()
  })

  it('cancels a worker-path job and terminates the worker', async () => {
    const session = new EditorSession(buildDocument())
    const before = session.document
    let terminated = 0
    const workerFactory = () => ({
      postMessage() {},
      terminate() { terminated += 1 },
      addEventListener() {},
      removeEventListener() {},
    }) as never
    const registry = new NormalBakeJobRegistry({ session, workerFactory })
    const started = registry.handle(startArgs(session.revision))
    expect(started.ok).toBe(true)
    const cancelled = registry.handle({ action: 'cancel', jobId: started.jobId })
    expect(cancelled.ok).toBe(true)
    expect(cancelled.status).toBe('cancelled')
    await flush()
    expect(terminated).toBe(1)
    expect(session.document).toBe(before)
    expect(session.canUndo).toBe(false)
    registry.dispose()
  })

  it('unknown jobs and candidates fail typed', () => {
    const session = new EditorSession(buildDocument())
    const registry = new NormalBakeJobRegistry({ session, runBake: syncRunner() })
    expect(registry.handle({ action: 'status', jobId: 'bake-job-99' }).code).toBe('unknown-job')
    expect(registry.handle({ action: 'commit', candidateId: 'bake-candidate-99', baseRevision: 0 }).code).toBe('unknown-candidate')
    expect(registry.handle({ action: 'bogus' }).code).toBe('invalid-arguments')
    expect(registry.handle('nope').code).toBe('invalid-arguments')
    registry.dispose()
  })


  describe('native Rust executor through the shared job registry (a8h.12)', () => {
    interface NativeCall {
      command: string
      body: Uint8Array
      resolve: (value: unknown) => void
      reject: (cause: unknown) => void
    }

    function deferredNative() {
      const calls: NativeCall[] = []
      const invoke: NativeBakeInvoke = (command, body) =>
        new Promise((resolve, reject) => {
          calls.push({ command, body: body.slice(), resolve, reject })
        })
      const client = new NativeNormalBakeClient({ invoke })
      return { calls, client }
    }

    function jobIdOf(frame: Uint8Array): number {
      return Number(new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getBigUint64(16, true))
    }

    function responseFor(jobId: number, request: NormalBakeKernelRequest): ArrayBuffer {
      const frame = packNormalBakeJobResponse(jobId, {
        status: 'completed',
        result: bakeNormalsKernel(request),
        kernelNanos: 2_000_000,
      })
      return frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer
    }

    function nativeRegistry(
      session: EditorSession,
      client: NativeNormalBakeClient,
      options: { timeoutMs?: number; getProjectGeneration?: () => number } = {},
    ) {
      let latestRequest: NormalBakeKernelRequest | null = null
      const registry = new NormalBakeJobRegistry({
        session,
        timeoutMs: options.timeoutMs,
        ...(options.getProjectGeneration === undefined
          ? {}
          : { getProjectGeneration: options.getProjectGeneration }),
        runBake: (request, runOptions) => {
          latestRequest = request
          return client.run(request, {
            signal: runOptions.signal,
            timeoutMs: runOptions.timeoutMs,
            limits: runOptions.limits,
          })
        },
      })
      return { registry, latest: () => latestRequest }
    }

    it('times out typed, cancels the native job and ignores late replies', async () => {
      const session = new EditorSession(buildDocument())
      const { calls, client } = deferredNative()
      const { registry, latest } = nativeRegistry(session, client, { timeoutMs: 15 })
      const started = registry.handle(startArgs(session.revision))
      expect(started.ok).toBe(true)
      const status = await waitForJobStatus(registry, started.jobId as string, ['failed'])
      expect((status.error as { code: string }).code).toBe('timeout')
      expect(client.pendingCount()).toBe(0)
      const jobCall = calls.find((call) => call.command === 'normal_bake_job')
      expect(jobCall).toBeDefined()
      const jobId = jobIdOf(jobCall!.body)
      expect(calls.some((call) => call.command === 'normal_bake_cancel')).toBe(true)
      jobCall!.resolve(responseFor(jobId, latest()!))
      await flush()
      expect(registry.handle({ action: 'status', jobId: started.jobId }).status).toBe('failed')
      expect(session.canUndo).toBe(false)
      registry.dispose()
    })

    it('cancels mid-job, releases buffers and rejects a late result', async () => {
      const session = new EditorSession(buildDocument())
      const { calls, client } = deferredNative()
      const { registry, latest } = nativeRegistry(session, client)
      const started = registry.handle(startArgs(session.revision))
      await flush()
      const jobCall = calls.find((call) => call.command === 'normal_bake_job')!
      const jobId = jobIdOf(jobCall.body)
      const cancelled = registry.handle({ action: 'cancel', jobId: started.jobId })
      expect(cancelled.status).toBe('cancelled')
      expect(client.pendingCount()).toBe(0)
      await flush()
      expect(calls.some((call) => call.command === 'normal_bake_cancel')).toBe(true)
      jobCall.resolve(responseFor(jobId, latest()!))
      await flush()
      expect(registry.handle({ action: 'status', jobId: started.jobId }).status).toBe('cancelled')
      expect(session.canUndo).toBe(false)
      expect(session.document.textures[0]!.normalMap).toBeUndefined()
      registry.dispose()
    })

    it('tears down pending native jobs without publishing results', async () => {
      const session = new EditorSession(buildDocument())
      const { calls, client } = deferredNative()
      const { registry, latest } = nativeRegistry(session, client)
      const started = registry.handle(startArgs(session.revision))
      expect(started.ok).toBe(true)
      await flush()
      const jobCall = calls.find((call) => call.command === 'normal_bake_job')!
      const jobId = jobIdOf(jobCall.body)
      registry.dispose()
      expect(client.pendingCount()).toBe(0)
      await flush()
      expect(calls.some((call) => call.command === 'normal_bake_cancel')).toBe(true)
      jobCall.resolve(responseFor(jobId, latest()!))
      await flush()
      expect(session.canUndo).toBe(false)
      expect(session.document.textures[0]!.normalMap).toBeUndefined()
    })

    it('invalidates on scene and host generation changes and rejects late success', async () => {
      for (const mode of ['scene', 'host'] as const) {
        let hostGeneration = 1
        const session = new EditorSession(buildDocument())
        const { calls, client } = deferredNative()
        let latestRequest: NormalBakeKernelRequest | null = null
        const registry = new NormalBakeJobRegistry({
          session,
          ...(mode === 'host' ? { getProjectGeneration: () => hostGeneration } : {}),
          runBake: (request, runOptions) => {
            latestRequest = request
            const captured = hostGeneration
            return client.run(request, {
              signal: runOptions.signal,
              timeoutMs: runOptions.timeoutMs,
              generation: captured,
              currentGeneration: () => hostGeneration,
            })
          },
        })
        const started = registry.handle(startArgs(session.revision))
        await flush()
        const jobCall = calls.find((call) => call.command === 'normal_bake_job')!
        const jobId = jobIdOf(jobCall.body)
        if (mode === 'scene') session.apply((doc) => ({ ...doc, name: 'Changed while baking' }))
        else hostGeneration = 2
        const status = registry.handle({ action: 'status', jobId: started.jobId })
        expect(status.status).toBe('invalidated')
        expect(client.pendingCount()).toBe(0)
        await flush()
        expect(calls.some((call) => call.command === 'normal_bake_cancel')).toBe(true)
        jobCall.resolve(responseFor(jobId, latestRequest!))
        await flush()
        expect(registry.handle({ action: 'status', jobId: started.jobId }).status).toBe('invalidated')
        expect(session.document.textures[0]!.normalMap).toBeUndefined()
        registry.dispose()
      }
    })

    it('commits a successful native result with the same pixels as TypeScript', async () => {
      const session = new EditorSession(buildDocument())
      const { calls, client } = deferredNative()
      const { registry, latest } = nativeRegistry(session, client)
      const revision = session.revision
      const started = registry.handle(startArgs(revision))
      await flush()
      const jobCall = calls.find((call) => call.command === 'normal_bake_job')!
      const jobId = jobIdOf(jobCall.body)
      jobCall.resolve(responseFor(jobId, latest()!))
      const status = await waitForJobStatus(registry, started.jobId as string, ['ready'])
      expect(status.status).toBe('ready')
      const committed = registry.handle({
        action: 'commit',
        candidateId: status.candidateId,
        baseRevision: revision,
      })
      expect(committed.ok).toBe(true)
      const nativeBytes = normalBytes(session.document)
      const reference = bakeNormalsKernel(latest()!)
      expect(reference.ok).toBe(true)
      if (!reference.ok) return
      const nativePixels = decodeNormalMapPixels(nativeBytes, PAGE, PAGE)
      expect(nativePixels).not.toBeNull()
      expect(Array.from(nativePixels!)).toEqual(Array.from(reference.pages[0]!.pixels))
      expect(client.pendingCount()).toBe(0)
      registry.dispose()
    })
  })
})

describe('host-selected executor through the shared job registry (a8h.13)', () => {
  function recordingWorker() {
    const calls: Array<{ executor?: string; fallback?: string }> = []
    const requests: NormalBakeKernelRequest[] = []
    const runWorker = (
      request: NormalBakeKernelRequest,
      options: Parameters<NormalBakeHostRunner['run']>[1],
    ) => {
      requests.push(request)
      calls.push({ executor: options?.executor })
      const result = bakeNormalsKernel(request)
      options?.onDiagnostics?.({
        executor: options.executor === 'wasm' ? 'wasm' : 'typescript',
        totalMs: 0,
      })
      return { promise: Promise.resolve(result), cancel: () => {} }
    }
    return { calls, requests, runWorker }
  }

  it('defaults the web host to Wasm through the registry and commits exact pixels', async () => {
    const session = new EditorSession(buildDocument())
    const worker = recordingWorker()
    const diagnostics: NormalBakeWorkerDiagnostics[] = []
    const runner = new NormalBakeHostRunner({
      host: () => 'web',
      runWorker: worker.runWorker,
    })
    const registry = new NormalBakeJobRegistry({
      session,
      runBakeHost: (request, options) => runner.run(request, options),
      onBakeDiagnostics: (value) => diagnostics.push(value),
    })
    const revision = session.revision
    const started = registry.handle(startArgs(revision))
    expect(started.ok).toBe(true)
    const ready = await waitForJobStatus(registry, started.jobId as string, ['ready'])
    expect(ready.status).toBe('ready')
    expect(worker.calls[0]?.executor).toBe('wasm')
    expect(diagnostics.at(-1)?.executor).toBe('wasm')
    const committed = registry.handle({
      action: 'commit',
      candidateId: ready.candidateId,
      baseRevision: revision,
    })
    expect(committed.ok).toBe(true)
    const reference = bakeNormalsKernel(worker.requests[0]!)
    expect(reference.ok).toBe(true)
    if (!reference.ok) return
    const pixels = decodeNormalMapPixels(normalBytes(session.document), PAGE, PAGE)
    expect(pixels).not.toBeNull()
    expect(Array.from(pixels!)).toEqual(Array.from(reference.pages[0]!.pixels))
    registry.dispose()
  })

  it('falls back from an unavailable desktop native command to TypeScript and commits parity', async () => {
    const session = new EditorSession(buildDocument())
    const worker = recordingWorker()
    const diagnostics: NormalBakeWorkerDiagnostics[] = []
    const calls: string[] = []
    const invoke: NativeBakeInvoke = async (command, body) => {
      calls.push(command)
      if (command === 'normal_bake_cancel') return new ArrayBuffer(0)
      void body
      throw new Error('Command normal_bake_job not found')
    }
    const runner = new NormalBakeHostRunner({
      host: () => 'desktop',
      runWorker: worker.runWorker,
      nativeInvoke: invoke,
    })
    const registry = new NormalBakeJobRegistry({
      session,
      runBakeHost: (request, options) => runner.run(request, options),
      onBakeDiagnostics: (value) => diagnostics.push(value),
    })
    const revision = session.revision
    const started = registry.handle(startArgs(revision))
    expect(started.ok).toBe(true)
    const ready = await waitForJobStatus(registry, started.jobId as string, ['ready'])
    expect(ready.status).toBe('ready')
    expect(calls).toEqual(['normal_bake_job'])
    expect(worker.calls[0]?.executor).toBe('typescript')
    expect(runner.nativeUnavailableReason()).toBe('Command normal_bake_job not found')
    expect(diagnostics.at(-1)?.executor).toBe('typescript')
    expect(diagnostics.at(-1)?.fallback).toMatch(/Native backend unavailable/)
    const committed = registry.handle({
      action: 'commit',
      candidateId: ready.candidateId,
      baseRevision: revision,
    })
    expect(committed.ok).toBe(true)
    const reference = bakeNormalsKernel(worker.requests[0]!)
    expect(reference.ok).toBe(true)
    if (!reference.ok) return
    const pixels = decodeNormalMapPixels(normalBytes(session.document), PAGE, PAGE)
    expect(pixels).not.toBeNull()
    expect(Array.from(pixels!)).toEqual(Array.from(reference.pages[0]!.pixels))
    registry.dispose()
  })
})
