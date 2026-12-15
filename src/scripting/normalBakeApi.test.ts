import * as THREE from 'three'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createPart,
  createProject,
  type Face,
  type Mesh,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
  type Vec3,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { bakeNormalsKernel, type NormalBakeKernelRequest } from '../paint/normalBakeKernel'
import { createLiveEditorApi } from './liveEditorApi'
import { parseSceneRenderRequest, SceneRenderError } from './sceneRender'

/**
 * 8ya.2 MCP-shaped API tests: `bakeSurfaceNormals` start/status/commit,
 * candidate comparison renders through `renderScene`, stale/cancel/
 * replay semantics, and render-request parsing for the new fields.
 * Synthetic fixtures only.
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
    id: 'bake-api-fixture',
    name: 'Bake API fixture',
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

/** Minimal renderer stub: records which part ids were drawn. */
class StubRenderer {
  readonly partIds = new Set<string>()
  setPixelRatio(): void {}
  setSize(): void {}
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}
  render(scene: THREE.Scene): void {
    scene.updateMatrixWorld(true)
    scene.traverse((object) => {
      if (object instanceof THREE.Mesh && object.userData.partId !== undefined) {
        this.partIds.add(object.userData.partId as string)
      }
    })
  }
  readRenderTargetPixels(_t: unknown, _x: number, _y: number, width: number, height: number, out: Uint8Array): void {
    for (let i = 0; i < width * height; i += 1) {
      out[i * 4] = 90; out[i * 4 + 1] = 80; out[i * 4 + 2] = 70; out[i * 4 + 3] = 255
    }
  }
  dispose(): void {}
  forceContextLoss(): void {}
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('bakeSurfaceNormals through the live API', () => {
  it('runs start → status → commit and lands exactly one undoable revision', async () => {
    const session = new EditorSession(buildDocument())
    const api = createLiveEditorApi({ session, bake: { runBake: syncRunner() } })
    const revision = session.revision
    const started = api.bakeSurfaceNormals(startArgs(revision))
    expect(started.ok).toBe(true)
    await flush()
    const status = api.bakeSurfaceNormals({ action: 'status', jobId: started.jobId })
    expect(status.status).toBe('ready')
    const candidateId = status.candidateId as string
    const committed = api.bakeSurfaceNormals({ action: 'commit', candidateId, baseRevision: revision })
    expect(committed.ok).toBe(true)
    expect(session.revision).toBe(revision + 1)
    expect(session.document.textures[0]!.normalMap).toBeDefined()
    // relief-pages view of the same commit: layer present, strength kept.
    const pages = api.inspectDetails({ kind: 'relief-pages' }) as unknown as {
      pages: Array<{ textureId: string; sourceKind: string; authoredBytes: number }>
    }
    expect(pages.pages.some((page) => page.sourceKind === 'png' && page.authoredBytes > 0)).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document.textures[0]!.normalMap).toBeUndefined()
  })

  it('replaying commit after a lost response returns the outcome without re-applying', async () => {
    const session = new EditorSession(buildDocument())
    const api = createLiveEditorApi({ session, bake: { runBake: syncRunner() } })
    const revision = session.revision
    const started = api.bakeSurfaceNormals(startArgs(revision))
    await flush()
    const status = api.bakeSurfaceNormals({ action: 'status', jobId: started.jobId })
    const args = { action: 'commit', candidateId: status.candidateId, baseRevision: revision }
    const first = api.bakeSurfaceNormals(args)
    const second = api.bakeSurfaceNormals(args)
    expect(first.ok).toBe(true)
    expect(second).toMatchObject({ ok: true, replayed: true, candidateId: args.candidateId, revision: first.revision })
    expect(session.revision).toBe(revision + 1)
  })

  it('stale commit and cancel leave project and history untouched', async () => {
    const session = new EditorSession(buildDocument())
    const api = createLiveEditorApi({ session, bake: { runBake: syncRunner() } })
    const revision = session.revision
    const started = api.bakeSurfaceNormals(startArgs(revision))
    await flush()
    const status = api.bakeSurfaceNormals({ action: 'status', jobId: started.jobId })
    const stale = api.bakeSurfaceNormals({
      action: 'commit', candidateId: status.candidateId, baseRevision: revision + 5,
    })
    expect(stale.ok).toBe(false)
    expect(stale.code).toBe('stale-revision')
    expect(session.canUndo).toBe(false)
    const cancelled = api.bakeSurfaceNormals({ action: 'cancel', jobId: started.jobId })
    expect(cancelled).toMatchObject({ ok: true, status: 'cancelled' })
    expect(session.canUndo).toBe(false)
    // Session still usable after the failures.
    const again = api.bakeSurfaceNormals(startArgs(session.revision))
    expect(again.ok).toBe(true)
    await flush()
    expect(api.bakeSurfaceNormals({ action: 'status', jobId: again.jobId }).status).toBe('ready')
  })

  it('rejects oversized start input typed and keeps the session usable', async () => {
    const session = new EditorSession(buildDocument())
    const api = createLiveEditorApi({ session, bake: { runBake: syncRunner() } })
    const oversized = api.bakeSurfaceNormals({
      ...startArgs(session.revision),
      sourcePartIds: Array.from({ length: 2000 }, (_, i) => `p${i}`),
    })
    expect(oversized.ok).toBe(false)
    expect(oversized.code).toBe('invalid-arguments')
    const started = api.bakeSurfaceNormals(startArgs(session.revision))
    expect(started.ok).toBe(true)
    await flush()
    expect(api.bakeSurfaceNormals({ action: 'status', jobId: started.jobId }).status).toBe('ready')
  })
})

describe('candidate comparison renders', () => {
  it('renders a ready candidate with hidden parts and echoes the bake inputs', async () => {
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
        return {}
      },
    })
    const session = new EditorSession(buildDocument())
    const renderer = new StubRenderer()
    const api = createLiveEditorApi({
      session,
      bake: { runBake: syncRunner() },
      renderOptions: { rendererFactory: () => renderer as unknown as THREE.WebGLRenderer },
    })
    const revision = session.revision
    const started = api.bakeSurfaceNormals(startArgs(revision))
    await flush()
    const status = api.bakeSurfaceNormals({ action: 'status', jobId: started.jobId })
    const candidateId = status.candidateId as string
    const before = session.document

    const rendered = await api.renderScene({
      baseRevision: revision,
      width: 16,
      height: 16,
      bakeCandidateId: candidateId,
      hidePartIds: ['source'],
      lightDirection: { x: -0.75, y: 0, z: 0.66 },
    })
    expect(rendered.ok).toBe(true)
    if (!rendered.ok) return
    expect(rendered.bakeCandidateId).toBe(candidateId)
    expect(rendered.hiddenPartIds).toEqual(['source'])
    expect(rendered.lightDirection).toEqual({ x: -0.75, y: 0, z: 0.66 })
    expect(renderer.partIds.has('source')).toBe(false)
    expect(renderer.partIds.has('receiver')).toBe(true)
    // Committed document untouched by the candidate render.
    expect(session.document).toBe(before)
    expect(session.revision).toBe(revision)
    expect(session.document.textures[0]!.normalMap).toBeUndefined()

    // Opposite light renders the same candidate again (echo only here;
    // pixel swap is covered by the DOM/WebGL harness).
    const opposite = await api.renderScene({
      baseRevision: revision,
      width: 16,
      height: 16,
      bakeCandidateId: candidateId,
      lightDirection: { x: 0.75, y: 0, z: 0.66 },
    })
    expect(opposite.ok).toBe(true)
  })

  it('fails typed for unknown or invalidated candidates', async () => {
    const session = new EditorSession(buildDocument())
    const api = createLiveEditorApi({ session, bake: { runBake: syncRunner() } })
    const unknown = await api.renderScene({
      baseRevision: session.revision,
      bakeCandidateId: 'bake-candidate-404',
    })
    expect(unknown).toMatchObject({ ok: false, code: 'invalid-arguments' })

    const revision = session.revision
    const started = api.bakeSurfaceNormals(startArgs(revision))
    await flush()
    const status = api.bakeSurfaceNormals({ action: 'status', jobId: started.jobId })
    session.apply((doc) => ({ ...doc, name: 'Changed' }))
    const invalidated = await api.renderScene({
      baseRevision: session.revision,
      bakeCandidateId: status.candidateId,
    })
    expect(invalidated.ok).toBe(false)
  })
})

describe('render request parsing for bake candidate fields', () => {
  it('accepts candidate id, hidden parts, and a light direction', () => {
    const parsed = parseSceneRenderRequest({
      baseRevision: 3,
      bakeCandidateId: 'bake-candidate-7',
      hidePartIds: ['source'],
      lightDirection: { x: 1, y: 0, z: 0 },
    })
    expect(parsed.bakeCandidateId).toBe('bake-candidate-7')
    expect(parsed.hidePartIds).toEqual(['source'])
    expect(parsed.lightDirection).toEqual({ x: 1, y: 0, z: 0 })
  })

  it('rejects hidden parts without a candidate and zero light directions', () => {
    expect(() => parseSceneRenderRequest({ baseRevision: 3, hidePartIds: ['source'] }))
      .toThrow(SceneRenderError)
    expect(() => parseSceneRenderRequest({
      baseRevision: 3,
      bakeCandidateId: 'bake-candidate-7',
      lightDirection: { x: 0, y: 0, z: 0 },
    })).toThrow(SceneRenderError)
    expect(() => parseSceneRenderRequest({
      baseRevision: 3,
      bakeCandidateId: 'bake-candidate-7',
      previewBatch: { commands: [] },
    })).toThrow(SceneRenderError)
  })
})
