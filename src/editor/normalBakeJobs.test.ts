import { describe, expect, it } from 'vitest'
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
} from '../paint/normalBakeKernel'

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

function quadPart(id: string): PartRecord {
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
    textureId: 'page',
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

function normalBytes(document: ProjectDocument): Uint8Array {
  const layer = document.textures.find((t) => t.id === 'page')!.normalMap!
  return layer.kind === 'png' ? layer.sourceBytes : new Uint8Array()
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

  it('unknown jobs and candidates fail typed', () => {
    const session = new EditorSession(buildDocument())
    const registry = new NormalBakeJobRegistry({ session, runBake: syncRunner() })
    expect(registry.handle({ action: 'status', jobId: 'bake-job-99' }).code).toBe('unknown-job')
    expect(registry.handle({ action: 'commit', candidateId: 'bake-candidate-99', baseRevision: 0 }).code).toBe('unknown-candidate')
    expect(registry.handle({ action: 'bogus' }).code).toBe('invalid-arguments')
    expect(registry.handle('nope').code).toBe('invalid-arguments')
    registry.dispose()
  })
})
