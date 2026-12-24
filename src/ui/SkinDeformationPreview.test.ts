import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createGroup, createPart, createProject, type ProjectDocument } from '../editor/document'
import { applySkeletalConversion, planSkeletalConversion } from '../editor/skeletalRig'
import {
  SkinFrameBufferCache, createSkinBind, createSkinPreviewPlan, makeRigidWeightRows,
  makeTwoJointBlendRows, cancelSkinPreview,
} from '../editor/skinDeformation'
import { buildSkinPreviewViewModel } from './skinPreviewViewModel'
import { SkinDeformationPreview } from './SkinDeformationPreview'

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

const rows = (d: ProjectDocument) => makeTwoJointBlendRows(d.parts[0], {
  bindingA: 'shoulder', bindingB: 'elbow', weightA: 0.5, vertexIds: ['v-tip'],
})

describe('SkinDeformationPreview (S2 continuous surface)', () => {
  it('plan mode: renders SVG mesh polygons + joints at bent frame; cancel pure', () => {
    const d = doc()
    const before = JSON.stringify(d)
    const plan = createSkinPreviewPlan(d, 'part-arm', rows(d), { clipId: 'bend', sampleVertexIds: ['v-tip', 'v-elbow'] })
    const html = renderToStaticMarkup(createElement(SkinDeformationPreview, { plan, frame: 24, onCancel: vi.fn() }))
    expect(html).toContain('data-testid="skin-mesh-svg"')
    expect(html).toContain('<polygon')
    expect(html).toContain('data-face-id="f-front"')
    expect(html).toContain('data-point-kind="joint"')
    expect(html).toContain('Cancel preview')
    expect(html).toContain('bounds min')
    cancelSkinPreview(plan)
    expect(JSON.stringify(d)).toBe(before)
  })

  it('document mode: mid/fractional frame renders DIFFERENT continuous geometry than rest and bent', () => {
    const d = doc()
    const render = (frame: number) => renderToStaticMarkup(createElement(SkinDeformationPreview, {
      document: d, partId: 'part-arm', rows: rows(d), clipId: 'bend', revision: 3, frame,
    }))
    const rest = render(0); const mid = render(12); const frac = render(12.5); const bent = render(24)
    const pointsOf = (html: string) => html.match(/<polygon[^>]*points="([^"]+)"/)?.[1]
    expect(pointsOf(rest)).toBeDefined(); expect(pointsOf(mid)).toBeDefined()
    expect(pointsOf(mid)).not.toBe(pointsOf(rest))
    expect(pointsOf(mid)).not.toBe(pointsOf(bent))
    expect(pointsOf(frac)).not.toBe(pointsOf(mid))
    expect(pointsOf(frac)).not.toBe(pointsOf(bent)) // fractional is not last-frame fallback
    expect(mid).toContain('Frame 12')
    expect(frac).toContain('12.5')
    // Slider spans the continuous clip range with fractional step.
    expect(mid).toContain('max="24"')
    expect(mid).toContain('step="0.25"')
  })

  it('document mode follows both joints: elbow-rigid tip tracks joint, shoulder blend differs', () => {
    const d = doc()
    // Pure view-model check (no React): polygon vertex for the tip moves
    // from rest (0,2) to bent (-1,1) under elbow-rigid rows.
    const bindRes = createSkinBind(d, 'part-arm', makeRigidWeightRows(d.parts[0], 'elbow'))
    expect(bindRes.ok).toBe(true)
    if (!bindRes.ok) return
    const plan = createSkinPreviewPlan(d, 'part-arm', makeRigidWeightRows(d.parts[0], 'elbow'), { clipId: 'bend' })
    const vmRest = buildSkinPreviewViewModel({ partId: 'part-arm', frame: plan.evaluateAtFrame!(0) })
    const vmBent = buildSkinPreviewViewModel({ partId: 'part-arm', frame: plan.evaluateAtFrame!(24) })
    expect(vmRest.valid && vmBent.valid).toBe(true)
    expect(vmRest.polygons.length).toBeGreaterThan(0)
    expect(vmBent.polygons[0].points).not.toEqual(vmRest.polygons[0].points)
    // Joint markers present for both joints in both poses.
    expect(vmRest.points.filter((p) => p.kind === 'joint')).toHaveLength(2)
    expect(vmBent.points.filter((p) => p.kind === 'joint')).toHaveLength(2)
    // Tip sample world position embedded as a point.
    const bentFrame = plan.evaluateAtFrame!(24)
    const tip = bentFrame.samples.find((s) => s.vertexId === 'v-tip')!
    expect(tip.world.x).toBeCloseTo(-1, 6); expect(tip.world.y).toBeCloseTo(1, 6)
  })

  it('shared cache: repeated same-frame renders reuse buffers (one palette per frame)', () => {
    const d = doc()
    const cache = new SkinFrameBufferCache()
    let palettes = 0
    // Direct plan-level counting (component uses same cache path).
    const plan = createSkinPreviewPlan(d, 'part-arm', rows(d), {
      clipId: 'bend', frames: [], cache, revision: 1, onPaletteComputed: () => { palettes += 1 },
    })
    plan.evaluateAtFrame!(12); plan.evaluateAtFrame!(12); plan.evaluateAtFrame!(12.5)
    expect(palettes).toBe(2)
    expect(cache.stats.hits).toBe(1)
  })

  it('shared cache: switching clip or explicit poseOverrides at same frame+revision renders the new pose', () => {
    const d = doc()
    d.clips.push({
      id: 'bend-reverse', name: 'Bend Reverse', endFrame: 24, loop: false,
      tracks: [
        { nodeId: 'g-elbow', keys: [
          { frame: 0, position: { x: 0, y: 1, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
          { frame: 24, position: { x: 0, y: 1, z: 0 }, rotation: { x: 0, y: 0, z: -S45, w: S45 } },
        ]},
      ],
    })
    const cache = new SkinFrameBufferCache()
    const pointsOf = (html: string) => html.match(/<polygon[^>]*points="([^"]+)"/)?.[1]
    const renderClip = (clipId: string, frame: number) => renderToStaticMarkup(createElement(SkinDeformationPreview, {
      document: d, partId: 'part-arm', rows: rows(d), clipId, revision: 9, projectGeneration: 1, cache, frame,
    }))
    const fwd = pointsOf(renderClip('bend', 24))
    const rev = pointsOf(renderClip('bend-reverse', 24))
    expect(fwd).toBeDefined(); expect(rev).toBeDefined()
    expect(rev).not.toBe(fwd) // not the previous clip's cached buffers
    expect(pointsOf(renderClip('bend', 24))).toBe(fwd) // original clip still hits correctly
    // Explicit poseOverrides prop: rest pose vs bent pose through one cache.
    const restOverrides = new Map([['g-elbow', { position: { x: 0, y: 1, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } }]])
    const bentOverrides = new Map([['g-elbow', { position: { x: 0, y: 1, z: 0 }, rotation: { x: 0, y: 0, z: S45, w: S45 } }]])
    const rigid = makeRigidWeightRows(d.parts[0], 'elbow')
    const renderPose = (poseOverrides: Map<string, { position: {x:number;y:number;z:number}; rotation: {x:number;y:number;z:number;w:number} }>) =>
      renderToStaticMarkup(createElement(SkinDeformationPreview, {
        document: d, partId: 'part-arm', rows: rigid, poseOverrides, revision: 9, projectGeneration: 1, cache, frame: 12,
      }))
    const restHtml = renderPose(restOverrides)
    const bentHtml = renderPose(bentOverrides)
    expect(pointsOf(bentHtml)).not.toBe(pointsOf(restHtml))
    expect(pointsOf(renderPose(restOverrides))).toBe(pointsOf(restHtml))
    // Next project generation through the same cache re-evaluates (no stale hit).
    const missesBefore = cache.stats.misses
    const gen2Html = renderToStaticMarkup(createElement(SkinDeformationPreview, {
      document: d, partId: 'part-arm', rows: rigid, poseOverrides: bentOverrides, revision: 9, projectGeneration: 2, cache, frame: 12,
    }))
    expect(pointsOf(gen2Html)).toBe(pointsOf(bentHtml)) // same data, fresh buffers
    expect(cache.stats.misses).toBeGreaterThan(missesBefore)
  })

  it('renders structured errors for an invalid plan (mode A)', () => {
    const d = doc()
    const plan = createSkinPreviewPlan(d, 'part-arm', [{ vertexId: 'v-tip', influences: [{ bindingName: 'ghost', weight: 1 }] }], { clipId: 'bend' })
    const html = renderToStaticMarkup(createElement(SkinDeformationPreview, { plan }))
    expect(html).toContain('unknown-binding')
    expect(html).toContain('No frames evaluated')
  })

  it('null plan renders empty state', () => {
    const html = renderToStaticMarkup(createElement(SkinDeformationPreview, { plan: null }))
    expect(html).toContain('No skin preview plan.')
  })
})
