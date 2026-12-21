import { expect, it } from 'vitest'
import { createAgentStressFixture } from '../editor/agentStressFixture'
import { createPartViewState } from '../editor/editability'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi } from './liveEditorApi'
import { classifySimplifyPart } from './simplifyClassification'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { resolveClipTracks, sampleClipPose } from '../editor/animationPose'

const batch = (...commands: unknown[]) => ({ dslVersion: 1, baseRevision: 0, commands })
const replacement = { type: 'add-mesh', partId: 'fold-0', replaceExisting: true,
  position: { x: 0, y: 1, z: 0 }, vertices: [[0,0,0], [1,0,0], [0,1,0]], faces: [{ indices: [0,1,2] }] }

it('replaces a keyed mesh atomically and preserves animation, hierarchy and cameras on reopen', () => {
  const session = new EditorSession(createAgentStressFixture())
  const before = session.document
  let view = createPartViewState({ lockedPartIds: ['fold-0'] })
  const api = createLiveEditorApi({ session, getPartViewState: () => view })
  expect(api.execute(batch(replacement)).ok).toBe(false)
  view = createPartViewState()
  expect(api.execute(batch(replacement, { ...replacement, faces: [{ indices: [0,1,12] }] })).ok).toBe(false)
  expect(api.execute(batch({ ...replacement, partId: 'detail-11', position: before.parts[11].position })).ok).toBe(false)
  expect(session.canUndo).toBe(false)
  expect(api.execute(batch(replacement))).toMatchObject({ ok: true, revision: 1 })
  expect(api.execute(batch(replacement))).toMatchObject({ ok: false, code: 'stale-revision' })
  const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
  expect(reopened.parts[0].mesh.faces.length).toBe(1)
  expect({ ...reopened.parts[0], mesh: null }).toEqual({ ...before.parts[0], mesh: null })
  expect(reopened.cameras).toEqual(before.cameras)
  expect(reopened.clips).toEqual(before.clips)
  for (const clip of reopened.clips) {
    const a = resolveClipTracks(before, clip)
    const b = resolveClipTracks(reopened, clip)
    for (let frame = 0; frame <= clip.endFrame; frame++)
      expect(sampleClipPose(a, frame)).toEqual(sampleClipPose(b, frame))
  }
  expect(session.undo()).toBe(true)
  expect(session.document).toEqual(before)
})

it('bakes an ordered local wave with one undo, lock protection, uneven steps and compact requests', () => {
  const project = createAgentStressFixture()
  project.clips[0].tracks = []
  const session = new EditorSession(project)
  let view = createPartViewState({ lockedPartIds: ['fold-2'] })
  const api = createLiveEditorApi({ session, getPartViewState: () => view })
  const wave = { type: 'animate-oscillate', rotationWave: true, clipId: 'clip-0', startFrame: 0, endFrame: 24,
    direction: { x: 0, y: 0, z: 1 }, nodeIds: project.parts.slice(0,8).map(p => p.id), amplitude: 15, cycles: 1 }
  expect(api.execute(batch(wave)).ok).toBe(false)
  view = createPartViewState()
  expect(api.execute(batch(wave))).toMatchObject({ ok: true, revision: 1 })
  const clip = session.document.clips[0]
  for (const [index, track] of clip.tracks.entries()) {
    for (const key of track.keys) {
      const expected = 15 * Math.sin(2 * Math.PI * (key.frame / 24 + index / 8))
      expect(360 / Math.PI * Math.atan2(key.rotation.z, key.rotation.w)).toBeCloseTo(expected)
    }
  }
  const explicit = clip.tracks.flatMap(t => t.keys.map(k => ({ type: 'set-key', clipId: clip.id, nodeId: t.nodeId, ...k })))
  expect(JSON.stringify(wave).length).toBeLessThan(JSON.stringify(explicit).length / 10)
  expect(session.undo()).toBe(true)
  expect(session.document.clips[0].tracks).toHaveLength(0)
  expect(api.execute({ ...batch({ ...wave, frameStep: 7 }), baseRevision: session.revision }).ok).toBe(true)
  expect(session.document.clips[0].tracks[0].keys.map(k => k.frame)).toEqual([0,7,14,21,24])
})

it('ranks repeated geometry and keeps keyed and painted boundaries visible across pages', async () => {
  const session = new EditorSession(createAgentStressFixture())
  const api = createLiveEditorApi({ session, simplifyWorker: async (doc, view) => ({
    rows: doc.parts.map(part => classifySimplifyPart(doc, part, view).row),
  }) })
  const job = api.inspectDetails({ kind: 'simplify-job', action: 'start', rankSavings: true }) as { jobId: string }
  await new Promise(resolve => setTimeout(resolve, 0))
  let offset: number | null = 0
  const rows = []
  do {
    const page = api.inspectDetails({ kind: 'simplify-job', action: 'result', jobId: job.jobId, offset }) as {
      items: { partId: string; savings: { keyed: boolean; copies: number; mappedPaint: boolean } }[]
      nextOffset: number | null
    }
    rows.push(...page.items)
    offset = page.nextOffset
  } while (offset !== null)
  expect(rows).toHaveLength(49)
  expect(rows.find(row => row.partId === 'fold-2')?.savings.keyed).toBe(true)
  expect(rows.find(row => row.partId === 'detail-11')?.savings.mappedPaint).toBe(true)
  expect(rows.find(row => row.partId === 'detail-28')?.savings.copies).toBe(23)
  expect(session.canUndo).toBe(false)
})

it('builds repeated banded profiles and resamples the same keyed part without changing bindings', () => {
  const session = new EditorSession(createAgentStressFixture())
  const api = createLiveEditorApi({ session })
  const lathe = { type: 'lathe-profile', partId: 'fold-0', replaceExisting: true,
    position: { x: 0, y: 1, z: 0 }, segments: 8, closed: true,
    profile: [{ radius: 0.6, height: 0 }, { radius: 0.3, height: 1 }, { radius: 0, height: 1.3 }],
    bandColors: [[30,60,90,255],[90,100,120,255]] }
  const crystals = { ...lathe, replaceExisting: false, partId: 'colony', copies: 7,
    heightVariation: 0.25, spacing: { x: 2, y: 0, z: 0 } }
  const before = session.document
  for (const bad of [{ copies: 100 }, { segments: 2 }, { heightVariation: Infinity }, { copies: 64, segments: 256 }])
    expect(api.execute(batch({ ...crystals, ...bad })).ok).toBe(false)
  expect(api.execute(batch(lathe, crystals))).toMatchObject({ ok: true, revision: 1 })
  const mesh = session.document.parts.at(-1)!.mesh
  expect(mesh.faces).toHaveLength(7 * 24)
  expect(mesh.faces[8].baseColor).toEqual(lathe.bandColors[1])
  expect(JSON.stringify(crystals).length).toBeLessThan(JSON.stringify(mesh).length / 10)
  expect(session.document.clips).toEqual(before.clips)
  expect(session.undo()).toBe(true)
  expect(session.document).toEqual(before)
})

it('pins a solid reduction to its preview and preserves tracks and cameras through undo and archive', async () => {
  const { classifyReduction } = await import('./reductionCandidate')
  const source = createAgentStressFixture()
  const session = new EditorSession(source)
  const view = createPartViewState()
  const part = source.parts[28]
  const preview = await classifyReduction(source, part, view, 0.6)
  expect(preview.row.savedTriangles).toBeGreaterThanOrEqual(192)
  expect((await classifyReduction(source, source.parts[11], view, 0.6)).simplifiedPart).toBeNull()
  const api = createLiveEditorApi({ session, simplifyWorker: async (doc, state, _commit, _signal, _progress, ratio) => {
    const c = await classifyReduction(doc, doc.parts[0], state, ratio!)
    return { rows: [c.row], document: { ...doc, parts: [c.simplifiedPart!] } }
  } })
  const apply = (candidateDigest: string) => api.executeAsync(batch({ type: 'simplify-parts', previewRevision: 0,
    partId: part.id, targetRatio: 0.6, candidateDigest }))
  expect((await apply('0'.repeat(64))).ok).toBe(false)
  expect(session.canUndo).toBe(false)
  expect(await apply(preview.row.candidateDigest!)).toMatchObject({ ok: true })
  expect(session.document.parts[28].mesh).toEqual(preview.simplifiedPart!.mesh)
  const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
  expect(reopened.clips).toEqual(source.clips)
  expect(reopened.cameras).toEqual(source.cameras)
  expect(session.undo()).toBe(true)
  expect(session.document.parts[28].mesh).toEqual(part.mesh)
})
