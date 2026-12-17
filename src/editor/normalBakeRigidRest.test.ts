import * as THREE from 'three'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createGroup,
  createPart,
  createProject,
  type Face,
  type GroupRecord,
  type Mesh,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
  type Vec3,
} from './document'
import type { AnimationClip } from './animationTypes'
import { EditorSession } from './session'
import { createPartViewState } from './editability'
import { decodeNormalMapPixels } from '../viewport/sceneObjects'
import { bakeNormalsKernel, type NormalBakeKernelRequest } from '../paint/normalBakeKernel'
import {
  commitNormalBakeCandidate,
  prepareNormalBakeCandidate,
} from './normalBakeAction'
import { NormalBakeJobRegistry, parseNormalBakeStart } from './normalBakeJobs'
import { createLiveEditorApi } from '../scripting/liveEditorApi'

/**
 * lowpoly-modler-2uz.7 regression tests: explicit opt-in rest-pose bakes
 * (`posePolicy: "rigid-rest"`) for rigid shared-ancestor animation.
 * Synthetic fixtures only; animation data must stay byte-identical.
 */

const PAGE = 32
const IDENTITY = { x: 0, y: 0, z: 0, w: 1 } as const
const ROT_Z_90 = { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 } as const

function greyPage(id: string, ownerPartId: string): TextureRecord {
  const pixels = new Uint8Array(PAGE * PAGE * 4)
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 170; pixels[i + 1] = 160; pixels[i + 2] = 150; pixels[i + 3] = 255
  }
  return { id, ownerPartId, width: PAGE, height: PAGE, pixels }
}

function quadPart(
  id: string,
  options?: { parentGroupId?: string | null; scale?: Vec3 },
): PartRecord {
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
    id,
    name: id,
    parentGroupId: options?.parentGroupId ?? null,
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { ...IDENTITY },
      scale: options?.scale ?? { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh: { vertices, faces: [face] },
  })
}

function ridgePart(id: string, options?: { parentGroupId?: string | null }): PartRecord {
  const p = (name: string, x: number, y: number, z: number) => ({
    id: `${id}-${name}`,
    position: { x, y, z } satisfies Vec3,
  })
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
    id,
    name: id,
    parentGroupId: options?.parentGroupId ?? null,
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { ...IDENTITY },
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh,
  })
}

function group(
  id: string,
  parentGroupId: string | null,
  options?: { name?: string },
): GroupRecord {
  return createGroup({
    id,
    name: options?.name ?? id,
    parentGroupId,
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { ...IDENTITY },
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
  })
}

function commonAncestorClip(options?: {
  extraTracks?: AnimationClip['tracks']
  rigScaleKey?: boolean
}): AnimationClip[] {
  return [
    {
      id: 'swing',
      name: 'Swing',
      endFrame: 24,
      loop: true,
      tracks: [
        {
          nodeId: 'root-rig',
          keys: [
            { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { ...IDENTITY } },
            { frame: 12, position: { x: 1, y: 0.5, z: 0 }, rotation: { ...ROT_Z_90 } },
            { frame: 24, position: { x: 0, y: 0, z: 0 }, rotation: { ...IDENTITY } },
          ],
        },
        {
          nodeId: 'rig',
          keys: [
            { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { ...IDENTITY } },
            {
              frame: 12,
              position: { x: 0, y: 0.25, z: 0.5 },
              rotation: { ...IDENTITY },
              ...(options?.rigScaleKey === true ? { scale: { x: 2, y: 2, z: 2 } } : {}),
            },
            { frame: 24, position: { x: 0, y: 0, z: 0 }, rotation: { ...IDENTITY } },
          ],
        },
        ...(options?.extraTracks ?? []),
      ],
    },
  ]
}

function translationTrack(nodeId: string): AnimationClip['tracks'][number] {
  return {
    nodeId,
    keys: [
      { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { ...IDENTITY } },
      { frame: 12, position: { x: 0.5, y: 0, z: 0 }, rotation: { ...IDENTITY } },
      { frame: 24, position: { x: 0, y: 0, z: 0 }, rotation: { ...IDENTITY } },
    ],
  }
}

function buildAnimatedDocument(options?: {
  clips?: AnimationClip[]
  sourceParentGroupId?: string | null
  receiverParentGroupId?: string | null
  receiverScale?: Vec3
  groups?: GroupRecord[]
  sourceParentOverride?: string | null
  instanceLinks?: ProjectDocument['instanceLinks']
}): ProjectDocument {
  const sourceParentGroupId = options?.sourceParentOverride !== undefined
    ? options.sourceParentOverride
    : options?.sourceParentGroupId ?? 'source-branch'
  const receiverParentGroupId = options?.receiverParentGroupId ?? 'rig'
  return createProject({
    id: 'rigid-rest-fixture',
    name: 'Rigid rest fixture',
    groups: options?.groups ?? [
      group('root-rig', null),
      group('rig', 'root-rig'),
      group('source-branch', 'rig'),
    ],
    parts: [
      quadPart('receiver', {
        parentGroupId: receiverParentGroupId,
        ...(options?.receiverScale === undefined ? {} : { scale: options.receiverScale }),
      }),
      ridgePart('source', { parentGroupId: sourceParentGroupId }),
    ],
    textures: [greyPage('page', 'receiver')],
    clips: options?.clips ?? commonAncestorClip(),
    ...(options?.instanceLinks === undefined ? {} : { instanceLinks: options.instanceLinks }),
  })
}

function structureAndAnimation(document: ProjectDocument): string {
  return JSON.stringify({
    groups: document.groups,
    parts: document.parts.map((part) => ({
      id: part.id,
      parentGroupId: part.parentGroupId,
      position: part.position,
      rotation: part.rotation,
      scale: part.scale,
      pivot: part.pivot,
    })),
    clips: document.clips,
  })
}

function syncRunner() {
  return (request: NormalBakeKernelRequest) => ({
    promise: Promise.resolve(bakeNormalsKernel(request)),
    cancel: () => {},
  })
}

const SYNC_RUN = { runBake: syncRunner() }

async function flush(): Promise<void> {
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
}

const START_BASE = {
  sourcePartIds: ['source'],
  receiverPartIds: ['receiver'],
  projectionDistance: 0.6,
}

/** Minimal renderer stub matching the normal-bake API preview tests. */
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

describe('posePolicy parsing and default strict behavior', () => {
  it('accepts strict or rigid-rest and rejects unknown policies', () => {
    const base = {
      baseRevision: 0,
      sourcePartIds: ['source'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
    }
    expect(parseNormalBakeStart(base)).not.toHaveProperty('posePolicy')
    expect(parseNormalBakeStart({ ...base, posePolicy: 'strict' })).toMatchObject({ posePolicy: 'strict' })
    expect(parseNormalBakeStart({ ...base, posePolicy: 'rigid-rest' })).toMatchObject({ posePolicy: 'rigid-rest' })
    expect(parseNormalBakeStart({ ...base, posePolicy: 'loose' })).toContain('posePolicy')
  })

  it('keeps the default strict rejection of shared-ancestor keyed selections', async () => {
    const doc = buildAnimatedDocument()
    const defaultResult = await prepareNormalBakeCandidate({
      document: doc,
      ...START_BASE,
      ...SYNC_RUN,
    })
    expect(defaultResult.ok).toBe(false)
    if (!defaultResult.ok) expect(defaultResult.code).toBe('keyed')

    const explicitStrict = await prepareNormalBakeCandidate({
      document: doc,
      ...START_BASE,
      posePolicy: 'strict',
      ...SYNC_RUN,
    })
    expect(explicitStrict.ok).toBe(false)
    if (!explicitStrict.ok) expect(explicitStrict.code).toBe('keyed')

    const rigid = await prepareNormalBakeCandidate({
      document: doc,
      ...START_BASE,
      posePolicy: 'rigid-rest',
      ...SYNC_RUN,
    })
    expect(rigid.ok).toBe(true)
    if (!rigid.ok) return
    expect(rigid.candidate.posePolicy).toBe('rigid-rest')
    expect(rigid.candidate.summary.posePolicy).toBe('rigid-rest')
    expect(rigid.candidate.summary.rigidRest).toEqual({
      commonAncestorIds: ['rig', 'root-rig'],
      animatedNodeIds: ['root-rig', 'rig'],
    })
    expect(rigid.candidate.summary.eligibility.eligibleRemovalPartIds).toEqual([])
    expect(rigid.candidate.summary.eligibility.retainedPartIds).toEqual(['source'])
    const row = rigid.candidate.summary.eligibility.parts[0]!
    expect(row.eligible).toBe(false)
    expect(row.reasons).toContain('keyed')
    expect(row.reasons).toContain('pose-policy')
    if (!rigid.ok) return
    expect(structureAndAnimation(rigid.candidate.document)).toBe(structureAndAnimation(doc))
  })

  it('allows static rigid-rest baking when no animation exists', async () => {
    const doc = createProject({
      id: 'static',
      name: 'Static',
      parts: [quadPart('receiver'), ridgePart('source')],
      textures: [greyPage('page', 'receiver')],
    })
    const result = await prepareNormalBakeCandidate({
      document: doc,
      ...START_BASE,
      posePolicy: 'rigid-rest',
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.candidate.summary.rigidRest).toEqual({
      commonAncestorIds: [],
      animatedNodeIds: [],
    })
  })
})

describe('rigid-rest common-parent lifecycle', () => {
  it('preserves hierarchy, clips, tracks and keys byte-for-byte through start, status, preview, commit, Undo and Redo', async () => {
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
        return {}
      },
    })
    const document = buildAnimatedDocument()
    const beforeStructure = structureAndAnimation(document)
    const beforeClips = JSON.stringify(document.clips)
    const session = new EditorSession(document)
    const renderer = new StubRenderer()
    const api = createLiveEditorApi({
      session,
      bake: { runBake: syncRunner() },
      renderOptions: { rendererFactory: () => renderer as unknown as THREE.WebGLRenderer },
    })
    const revision = session.revision
    const started = api.bakeSurfaceNormals({
      action: 'start',
      baseRevision: revision,
      ...START_BASE,
      posePolicy: 'rigid-rest',
    })
    expect(started.ok).toBe(true)
    expect(started.posePolicy).toBe('rigid-rest')
    expect(session.document).toBe(document)
    expect(session.revision).toBe(revision)
    expect(structureAndAnimation(session.document)).toBe(beforeStructure)
    expect(JSON.stringify(session.document.clips)).toBe(beforeClips)

    await flush()
    const status = api.bakeSurfaceNormals({ action: 'status', jobId: started.jobId })
    expect(status.status).toBe('ready')
    expect(status.posePolicy).toBe('rigid-rest')
    const summary = status.summary as {
      posePolicy: string
      rigidRest: { commonAncestorIds: string[]; animatedNodeIds: string[] }
      eligibility: {
        removalSupported: boolean
        eligibleRemovalPartIds: string[]
        retainedPartIds: string[]
      }
    }
    expect(summary.posePolicy).toBe('rigid-rest')
    expect(summary.rigidRest).toEqual({
      commonAncestorIds: ['rig', 'root-rig'],
      animatedNodeIds: ['root-rig', 'rig'],
    })
    expect(summary.eligibility.removalSupported).toBe(false)
    expect(summary.eligibility.eligibleRemovalPartIds).toEqual([])
    expect(summary.eligibility.retainedPartIds).toEqual(['source'])
    expect(structureAndAnimation(session.document)).toBe(beforeStructure)
    expect(JSON.stringify(session.document.clips)).toBe(beforeClips)

    const candidateId = status.candidateId as string
    const beforeRender = await api.renderScene({
      baseRevision: revision,
      width: 16,
      height: 16,
    })
    expect(beforeRender.ok).toBe(true)
    expect(renderer.partIds.has('receiver')).toBe(true)
    const preview = await api.renderScene({
      baseRevision: revision,
      width: 16,
      height: 16,
      bakeCandidateId: candidateId,
      hidePartIds: ['source'],
    })
    expect(preview.ok).toBe(true)
    if (preview.ok) expect(preview.bakeCandidateId).toBe(candidateId)
    const rejectedPreviewRemoval = await api.renderScene({
      baseRevision: revision,
      width: 16,
      height: 16,
      bakeCandidateId: candidateId,
      removePartIds: ['source'],
    })
    expect(rejectedPreviewRemoval).toMatchObject({ ok: false, code: 'invalid-arguments' })
    expect(session.document).toBe(document)
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(false)
    expect(structureAndAnimation(session.document)).toBe(beforeStructure)
    expect(JSON.stringify(session.document.clips)).toBe(beforeClips)

    const committed = api.bakeSurfaceNormals({
      action: 'commit',
      candidateId,
      baseRevision: revision,
    })
    expect(committed.ok).toBe(true)
    expect(committed.outcome).toBe('committed')
    expect(session.revision).toBe(revision + 1)
    expect(session.document.textures.find((t) => t.id === 'page')!.normalMap).toBeDefined()
    expect(structureAndAnimation(session.document)).toBe(beforeStructure)
    expect(JSON.stringify(session.document.clips)).toBe(beforeClips)

    expect(session.undo()).toBe(true)
    expect(session.document.textures.find((t) => t.id === 'page')!.normalMap).toBeUndefined()
    expect(structureAndAnimation(session.document)).toBe(beforeStructure)
    expect(JSON.stringify(session.document.clips)).toBe(beforeClips)
    expect(session.revision).toBe(revision + 2)

    expect(session.redo()).toBe(true)
    expect(session.document.textures.find((t) => t.id === 'page')!.normalMap).toBeDefined()
    expect(decodeNormalMapPixels(
      session.document.textures.find((t) => t.id === 'page')!.normalMap!.sourceBytes as Uint8Array,
      PAGE,
      PAGE,
    )).not.toBeNull()
    expect(structureAndAnimation(session.document)).toBe(beforeStructure)
    expect(JSON.stringify(session.document.clips)).toBe(beforeClips)
    expect(session.revision).toBe(revision + 3)
  })
})

describe('rigid-rest rejections', () => {
  it('rejects independent keys below the shared ancestor chain (relative motion)', async () => {
    const doc = buildAnimatedDocument({
      clips: commonAncestorClip({ extraTracks: [translationTrack('source-branch')] }),
    })
    const result = await prepareNormalBakeCandidate({
      document: doc,
      ...START_BASE,
      posePolicy: 'rigid-rest',
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('relative-motion')
    expect(result.message).toContain('source-branch')
    expect(result.message).toContain('Bake before keying')
    expect(result.blockers).toEqual(['source-branch (source-branch)'])
  })

  it('rejects a keyed receiver or source even with common-parent motion', async () => {
    for (const nodeId of ['source', 'receiver']) {
      const doc = buildAnimatedDocument({
        clips: commonAncestorClip({ extraTracks: [translationTrack(nodeId)] }),
      })
      const result = await prepareNormalBakeCandidate({
        document: doc,
        ...START_BASE,
        posePolicy: 'rigid-rest',
        ...SYNC_RUN,
      })
      expect(result.ok).toBe(false)
      if (result.ok) continue
      expect(result.code).toBe('relative-motion')
      expect(result.blockers).toEqual([`${nodeId} (${nodeId})`])
    }
  })

  it('rejects ambiguous ancestry (missing parent and cyclic groups)', async () => {
    const missing = buildAnimatedDocument({
      sourceParentOverride: 'ghost-parent',
      clips: [],
    })
    const missingResult = await prepareNormalBakeCandidate({
      document: missing,
      ...START_BASE,
      posePolicy: 'rigid-rest',
      ...SYNC_RUN,
    })
    expect(missingResult.ok).toBe(false)
    if (!missingResult.ok) {
      expect(missingResult.code).toBe('ambiguous-ancestry')
      expect(missingResult.message).toContain('ghost-parent')
      expect(missingResult.blockers?.some((entry) => entry.includes('ghost-parent'))).toBe(true)
    }

    const cyclic = createProject({
      id: 'cyclic',
      name: 'Cyclic',
      groups: [group('a', 'b'), group('b', 'a')],
      parts: [
        quadPart('receiver', { parentGroupId: 'a' }),
        ridgePart('source', { parentGroupId: 'a' }),
      ],
      textures: [greyPage('page', 'receiver')],
      clips: [],
    })
    const cyclicResult = await prepareNormalBakeCandidate({
      document: cyclic,
      ...START_BASE,
      posePolicy: 'rigid-rest',
      ...SYNC_RUN,
    })
    expect(cyclicResult.ok).toBe(false)
    if (!cyclicResult.ok) {
      expect(cyclicResult.code).toBe('ambiguous-ancestry')
      expect(cyclicResult.message).toContain('cyclic ancestry')
    }
  })

  it('rejects animated scale on the shared ancestor chain', async () => {
    const doc = buildAnimatedDocument({
      clips: commonAncestorClip({ rigScaleKey: true }),
    })
    const result = await prepareNormalBakeCandidate({
      document: doc,
      ...START_BASE,
      posePolicy: 'rigid-rest',
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('scale-animation')
    expect(result.message).toContain('rig')
    expect(result.blockers).toEqual(['rig (rig)'])
  })

  it('rejects uncertain rig dependencies (unknown track node)', async () => {
    const doc = buildAnimatedDocument({
      clips: [
        {
          id: 'broken',
          name: 'Broken',
          endFrame: 24,
          loop: false,
          tracks: [translationTrack('ghost-node')],
        },
      ],
    })
    const result = await prepareNormalBakeCandidate({
      document: doc,
      ...START_BASE,
      posePolicy: 'rigid-rest',
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('rig-dependency')
    expect(result.message).toContain('ghost-node')
    expect(result.blockers?.length ?? 0).toBeGreaterThan(0)
  })

  it('rejects locked and hidden selections under rigid-rest', async () => {
    const doc = buildAnimatedDocument()
    const locked = await prepareNormalBakeCandidate({
      document: doc,
      ...START_BASE,
      posePolicy: 'rigid-rest',
      viewState: createPartViewState({ lockedPartIds: ['receiver'] }),
      ...SYNC_RUN,
    })
    expect(locked.ok).toBe(false)
    if (!locked.ok) expect(locked.code).toBe('locked')
    const hidden = await prepareNormalBakeCandidate({
      document: doc,
      ...START_BASE,
      posePolicy: 'rigid-rest',
      viewState: createPartViewState({ hiddenPartIds: ['source'] }),
      ...SYNC_RUN,
    })
    expect(hidden.ok).toBe(false)
    if (!hidden.ok) expect(hidden.code).toBe('hidden')
  })

  it('returns typed bounded blockers through start/status and rejects unknown policies', async () => {
    const doc = buildAnimatedDocument({
      clips: commonAncestorClip({ extraTracks: [translationTrack('source-branch')] }),
    })
    const session = new EditorSession(doc)
    const registry = new NormalBakeJobRegistry({ session, runBake: syncRunner() })
    const invalidPolicy = registry.handle({
      action: 'start',
      baseRevision: session.revision,
      ...START_BASE,
      posePolicy: 'loose',
    })
    expect(invalidPolicy).toMatchObject({ ok: false, code: 'invalid-arguments' })
    const started = registry.handle({
      action: 'start',
      baseRevision: session.revision,
      ...START_BASE,
      posePolicy: 'rigid-rest',
    })
    expect(started.ok).toBe(true)
    await flush()
    const status = registry.handle({ action: 'status', jobId: started.jobId })
    expect(status.status).toBe('failed')
    expect(status.error).toMatchObject({
      code: 'relative-motion',
      blockers: ['source-branch (source-branch)'],
    })
    expect((status.error as { message: string }).message).toContain('Bake before keying')
    expect(session.document).toBe(doc)
    expect(session.canUndo).toBe(false)
    expect(structureAndAnimation(session.document)).toBe(structureAndAnimation(doc))
    registry.dispose()
  })

  it('rejects linked selections under rigid-rest', async () => {
    const doc = buildAnimatedDocument({
      instanceLinks: [
        {
          sourceGroupId: 'rig',
          copyRootId: 'copy-rig',
          signature: 'sig',
          nodeIds: { receiver: 'receiver-copy' },
          faceIds: {},
        },
      ],
    })
    const result = await prepareNormalBakeCandidate({
      document: doc,
      ...START_BASE,
      posePolicy: 'rigid-rest',
      ...SYNC_RUN,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('linked')
  })
})

describe('rigid-rest stale commit and removals', () => {
  it('rejects stale commits and preserves hierarchy, clips and history', async () => {
    const document = buildAnimatedDocument()
    const beforeStructure = structureAndAnimation(document)
    const session = new EditorSession(document)
    const registry = new NormalBakeJobRegistry({ session, runBake: syncRunner() })
    const revision = session.revision
    const started = registry.handle({
      action: 'start',
      baseRevision: revision,
      ...START_BASE,
      posePolicy: 'rigid-rest',
    })
    expect(started.ok).toBe(true)
    await flush()
    const status = registry.handle({ action: 'status', jobId: started.jobId })
    expect(status.status).toBe('ready')
    const candidateId = status.candidateId as string

    session.apply((doc) => ({ ...doc, name: 'edited elsewhere' }))
    expect(session.revision).toBe(revision + 1)
    const afterEditStructure = structureAndAnimation(session.document)
    expect(JSON.stringify(session.document.clips)).toBe(JSON.stringify(document.clips))
    const stale = registry.handle({
      action: 'commit',
      candidateId,
      baseRevision: revision,
    })
    expect(stale.ok).toBe(false)
    expect(['stale', 'stale-revision']).toContain(stale.code)
    expect(structureAndAnimation(session.document)).toBe(afterEditStructure)
    expect(session.document.textures.find((t) => t.id === 'page')!.normalMap).toBeUndefined()
    // The only history step is the unrelated edit.
    expect(session.undo()).toBe(true)
    expect(structureAndAnimation(session.document)).toBe(beforeStructure)
    expect(session.canRedo).toBe(true)
    expect(session.redo()).toBe(true)
    expect(JSON.stringify(session.document.clips)).toBe(JSON.stringify(document.clips))
    registry.dispose()
  })

  it('forbids every removal request, retains keyed sources, and allows a maps-only retry', async () => {
    const document = buildAnimatedDocument()
    const beforeStructure = structureAndAnimation(document)
    const session = new EditorSession(document)
    const registry = new NormalBakeJobRegistry({ session, runBake: syncRunner() })
    const revision = session.revision
    const started = registry.handle({
      action: 'start',
      baseRevision: revision,
      ...START_BASE,
      posePolicy: 'rigid-rest',
    })
    await flush()
    const status = registry.handle({ action: 'status', jobId: started.jobId })
    expect(status.status).toBe('ready')
    const summary = status.summary as {
      eligibility: {
        removalSupported: boolean
        eligibleRemovalPartIds: string[]
        retainedPartIds: string[]
        parts: Array<{ partId: string; eligible: boolean; reasons: string[] }>
      }
    }
    expect(summary.eligibility.removalSupported).toBe(false)
    expect(summary.eligibility.eligibleRemovalPartIds).toEqual([])
    expect(summary.eligibility.retainedPartIds).toEqual(['source'])
    expect(summary.eligibility.parts[0]!.reasons).toContain('keyed')
    expect(summary.eligibility.parts[0]!.reasons).toContain('pose-policy')

    const candidateId = status.candidateId as string
    const removed = registry.handle({
      action: 'commit',
      candidateId,
      baseRevision: revision,
      removePartIds: ['source'],
    })
    expect(removed.ok).toBe(false)
    expect(removed.code).toBe('ineligible-removal')
    expect(removed.message).toContain('rigid-rest')
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(false)
    expect(session.document.parts.map((part) => part.id)).toEqual(['receiver', 'source'])
    expect(session.document.textures.find((t) => t.id === 'page')!.normalMap).toBeUndefined()
    expect(structureAndAnimation(session.document)).toBe(beforeStructure)

    const mapsOnly = registry.handle({
      action: 'commit',
      candidateId,
      baseRevision: revision,
    })
    expect(mapsOnly.ok).toBe(true)
    expect(mapsOnly.outcome).toBe('committed')
    expect(mapsOnly.removedPartIds).toEqual([])
    expect(session.document.parts.map((part) => part.id)).toEqual(['receiver', 'source'])
    expect(session.document.textures.find((t) => t.id === 'page')!.normalMap).toBeDefined()
    expect(structureAndAnimation(session.document)).toBe(beforeStructure)
    registry.dispose()
  })

  it('rechecks hierarchy and clip snapshots directly at commit', async () => {
    const doc = buildAnimatedDocument()
    const session = new EditorSession(doc)
    const prepared = await prepareNormalBakeCandidate({
      document: doc,
      ...START_BASE,
      posePolicy: 'rigid-rest',
      ...SYNC_RUN,
    })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    const { candidate } = prepared
    const tampered = {
      ...candidate,
      document: {
        ...candidate.document,
        clips: [
          {
            ...candidate.document.clips[0]!,
            tracks: candidate.document.clips[0]!.tracks.map((track) =>
              track.nodeId === 'rig'
                ? {
                    ...track,
                    keys: track.keys.map((key, index) =>
                      index === 1 ? { ...key, position: { x: 9, y: 0, z: 0 } } : key,
                    ),
                  }
                : track,
            ),
          },
        ],
      },
    }
    const rejected = commitNormalBakeCandidate(session, tampered)
    expect(rejected.applied).toBe(false)
    if (!rejected.applied) expect(rejected.message).toContain('hierarchy or animation')
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document).toBe(doc)

    const directRemoval = commitNormalBakeCandidate(session, candidate, {
      removePartIds: ['source'],
    })
    expect(directRemoval.applied).toBe(false)
    if (!directRemoval.applied) expect(directRemoval.message).toContain('cannot remove')

    const committed = commitNormalBakeCandidate(session, candidate)
    expect(committed.applied).toBe(true)
    expect(session.revision).toBe(1)
    expect(structureAndAnimation(session.document)).toBe(structureAndAnimation(doc))
    expect(session.undo()).toBe(true)
    expect(structureAndAnimation(session.document)).toBe(structureAndAnimation(doc))
    expect(session.redo()).toBe(true)
    expect(structureAndAnimation(session.document)).toBe(structureAndAnimation(doc))
  })
})
