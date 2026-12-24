import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createGroup, createPart, createProject, type ProjectDocument } from '../editor/document'
import { clonePartSkinRecord, planSkinBind, applySkinBindPlan } from '../editor/partSkin'
import { applySkeletalConversion, planSkeletalConversion } from '../editor/skeletalRig'
import { createSkinBind, makeRigidWeightRows, skinFrameCacheKey } from '../editor/skinDeformation'
import { SkinDeformationPreview } from './SkinDeformationPreview'
import { resolveSkinPreviewTarget, skinPreviewCacheContext } from './appSkinPreview'

const S45 = 0.7071067811865476

function doc(): ProjectDocument {
  const shoulder = createGroup({ id: 'g-shoulder', name: 'Shoulder' })
  const elbow = createGroup({ id: 'g-elbow', name: 'Elbow', parentGroupId: 'g-shoulder' })
  elbow.position = { x: 0, y: 1, z: 0 }
  elbow.pivot = { x: 0, y: 0.5, z: 0 }
  const part = createPart({
    id: 'part-arm', name: 'Arm', parentGroupId: null,
    mesh: {
      vertices: [
        { id: 'v-base', position: { x: 1, y: 0, z: 0 } },
        { id: 'v-elbow', position: { x: 0, y: 1, z: 0 } },
        { id: 'v-tip', position: { x: 0, y: 2, z: 0 } },
      ],
      faces: [
        { id: 'f-front', vertexIds: ['v-base', 'v-elbow', 'v-tip'], baseColor: [200, 180, 160, 255], textureId: null, slot: null, uvs: null },
      ],
    },
  })
  const d = createProject({ id: 'p', name: 'p', groups: [shoulder, elbow], parts: [part] })
  d.clips = [{
    id: 'bend', name: 'Bend', endFrame: 24, loop: false,
    tracks: [
      { nodeId: 'g-elbow', keys: [
        { frame: 0, position: { x: 0, y: 1, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
        { frame: 24, position: { x: 0, y: 1, z: 0 }, rotation: { x: 0, y: 0, z: S45, w: S45 } },
      ]},
      { nodeId: 'g-shoulder', keys: [
        { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
        { frame: 24, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
      ]},
    ],
  }]
  d.sharedRig = applySkeletalConversion(d, planSkeletalConversion(d, { rootGroupId: 'g-shoulder' })).sharedRig
  return d
}

describe('resolveSkinPreviewTarget (App S2 wiring)', () => {
  it('transient two-joint rows for selected part; renders SVG mesh; document unchanged', () => {
    const d = doc()
    const before = JSON.stringify(d)
    const t = resolveSkinPreviewTarget(d, 'part-arm')
    expect(t).toMatchObject({ partId: 'part-arm', source: 'transient', reason: null })
    expect(t.rows).toHaveLength(3)
    const html = renderToStaticMarkup(createElement(SkinDeformationPreview, {
      document: d, partId: t.partId!, rows: t.rows!, clipId: 'bend', revision: 1, frame: 12, onCancel: vi.fn(),
    }))
    expect(html).toContain('data-testid="skin-mesh-svg"')
    expect(html).toContain('<polygon')
    expect(JSON.stringify(d)).toBe(before)
    expect(d.skins).toBeUndefined()
  })

  it('persistent document.skins rows win over transient derivation', () => {
    const d0 = doc()
    // rigid to elbow only — distinct from transient 0.5/0.5 blend
    const plan = planSkinBind(d0, 'part-arm',
      d0.parts[0].mesh.vertices.map((v) => ({ vertexId: v.id, influences: [{ bindingName: 'elbow', weight: 1 }] })))
    if (!plan.ok) throw new Error(plan.errors.join('; '))
    const d = applySkinBindPlan(d0, plan)
    const t = resolveSkinPreviewTarget(d, 'part-arm')
    expect(t.source).toBe('persistent')
    expect(t.rows![0].influences).toEqual([{ bindingName: 'elbow', weight: 1 }])
    expect(clonePartSkinRecord(d.skins![0]).partId).toBe('part-arm')
  })

  it('skinPreviewCacheContext pins document id + clip/overrides/generation into the frame key', () => {
    const d = doc()
    const overrides = new Map([['g-elbow', { position: { x: 0, y: 1, z: 0 }, rotation: { x: 0, y: 0, z: S45, w: S45 } }]])
    const ctx = skinPreviewCacheContext(d, { clipId: 'bend', poseOverrides: overrides, projectGeneration: 3 })
    expect(ctx).toMatchObject({ clipId: 'bend', documentId: d.id, projectGeneration: 3 })
    expect(ctx.poseOverrides).toBe(overrides)
    const bindRes = createSkinBind(d, 'part-arm', makeRigidWeightRows(d.parts[0], 'elbow'))
    if (!bindRes.ok) throw new Error('bind failed')
    const key = (c: ReturnType<typeof skinPreviewCacheContext>) => skinFrameCacheKey(bindRes.bind, d, 1, 24, c)
    const base = key(ctx)
    expect(key(skinPreviewCacheContext(d, { clipId: 'bend', poseOverrides: overrides, projectGeneration: 3 }))).toBe(base)
    expect(key(skinPreviewCacheContext(d, { clipId: 'other', poseOverrides: overrides, projectGeneration: 3 }))).not.toBe(base)
    expect(key(skinPreviewCacheContext(d, { clipId: 'bend', projectGeneration: 3 }))).not.toBe(base)
    expect(key(skinPreviewCacheContext(d, { clipId: 'bend', poseOverrides: overrides, projectGeneration: 4 }))).not.toBe(base)
  })

  it('no rig → unavailable reason, no rows; group selection falls back to descendant/first mesh part', () => {
    const bare = doc()
    delete bare.sharedRig
    const t = resolveSkinPreviewTarget(bare, 'part-arm')
    expect(t).toMatchObject({ partId: null, rows: null, source: 'none' })
    expect(t.reason).toContain('Skin preview unavailable')
    const rigged = doc()
    expect(resolveSkinPreviewTarget(rigged, 'g-shoulder').partId).toBe('part-arm')
    expect(resolveSkinPreviewTarget(rigged, null).partId).toBe('part-arm')
  })
})
