/**
 * Native visibility checks for compact `review_model` (lowpoly-modler-2uz.1).
 * Runs the real native ID visibility pass over a disposable editor project at
 * a fixed saved camera and clip frame: an occluding cover hides the windshield
 * until a revision-pinned edit moves it, then the same pose measures it
 * restored. Also covers zero silhouette, zero visible, alpha and subpixel
 * caveats and target validation through the live editor API.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'

import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type MaterialRecord,
  type PartRecord,
  type ProjectDocument,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import type { AnimationClip } from '../editor/animationTypes'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi } from './liveEditorApi'
import {
  compareSceneCompositionEvidence,
  parseSceneRenderRequest,
  renderScenePng,
} from './sceneRender'
import { cameraPoseKeyFromRecord } from '../export/shotResolution'

type PixelColor = [number, number, number, number]

class FrameRenderer {
  outputColorSpace = ''
  constructor(
    private readonly pixel?: (
      x: number,
      y: number,
      width: number,
      height: number,
    ) => PixelColor,
  ) {}
  setPixelRatio(): void {}
  setSize(): void {}
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}
  render(): void {}
  readRenderTargetPixels(
    _target: unknown,
    _x: number,
    _y: number,
    width: number,
    height: number,
    out: Uint8Array,
  ): void {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const offset = (y * width + x) * 4
        const color = this.pixel?.(x, y, width, height) ?? [40, 80, 120, 255]
        out[offset] = color[0]
        out[offset + 1] = color[1]
        out[offset + 2] = color[2]
        out[offset + 3] = color[3]
      }
    }
  }
  dispose(): void {}
  forceContextLoss(): void {}
}

function stubCanvas(): void {
  vi.stubGlobal('document', { createElement: () => ({}) })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

function boxPart(
  id: string,
  position: Vec3,
  scale: Vec3,
  materialId?: string,
): PartRecord {
  const mesh = createBoxMesh({ idPrefix: id })
  const faces = materialId === undefined
    ? mesh.faces
    : mesh.faces.map((face) => ({ ...face, materialId }))
  return createPart({
    id,
    name: id,
    mesh: { ...mesh, faces },
    transform: {
      ...createIdentityTransform(),
      position,
      scale,
    },
  })
}

function kioskDocument(): ProjectDocument {
  const clip: AnimationClip = {
    id: 'idle',
    name: 'Idle',
    endFrame: 5,
    loop: false,
    tracks: [{
      nodeId: 'indicator',
      keys: [
        {
          frame: 0,
          position: { x: 1.5, y: -1.2, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
        {
          frame: 5,
          position: { x: 1.4, y: -1.2, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
    }],
  }
  const glassMaterial: MaterialRecord = {
    id: 'mat-glass',
    name: 'Glass',
    color: [30, 80, 120, 255],
    alphaMode: 'BLEND',
  }
  return createProject({
    id: 'project-review-visibility',
    name: 'Review visibility kiosk',
    cameras: [{
      id: 'front-camera',
      name: 'Front',
      position: { x: 0, y: 0, z: 10 },
      target: { x: 0, y: 0, z: 0 },
      up: { x: 0, y: 1, z: 0 },
      projection: 'orthographic',
      orthoHeight: 4,
    }],
    materials: [glassMaterial],
    clips: [clip],
    parts: [
      boxPart('windshield', { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 0.1 }),
      boxPart('cover', { x: 0, y: 0, z: 2 }, { x: 1.5, y: 1.5, z: 0.1 }),
      boxPart('indicator', { x: 1.5, y: -1.2, z: 0 }, { x: 0.2, y: 0.2, z: 0.1 }),
      boxPart('offscreen', { x: 6, y: 0, z: 0 }, { x: 0.5, y: 0.5, z: 0.1 }),
      boxPart(
        'glass',
        { x: -1.5, y: 0, z: 0 },
        { x: 0.4, y: 0.4, z: 0.1 },
        'mat-glass',
      ),
      boxPart(
        'tiny',
        { x: 1.46875, y: 0.03125, z: 0 },
        { x: 0.05, y: 0.05, z: 0.05 },
      ),
    ],
  })
}

function renderOptions(
  pixel?: (
    x: number,
    y: number,
    width: number,
    height: number,
  ) => PixelColor,
) {
  return {
    rendererFactory: () => new FrameRenderer(pixel) as unknown as THREE.WebGLRenderer,
  }
}

function singleTargetDocument(
  position: Vec3,
  scale: Vec3,
  options: {
    pointLightX?: number
    material?: MaterialRecord
  } = {},
): ProjectDocument {
  return createProject({
    id: 'project-composition-evidence',
    name: 'Composition evidence fixture',
    cameras: [{
      id: 'front-camera',
      name: 'Front',
      position: { x: 0, y: 0, z: 10 },
      target: { x: 0, y: 0, z: 0 },
      up: { x: 0, y: 1, z: 0 },
      projection: 'orthographic',
      orthoHeight: 4,
    }],
    ...(options.material === undefined ? {} : { materials: [options.material] }),
    ...(options.pointLightX === undefined
      ? {}
      : {
          presentation: {
            pointLights: [{
              id: 'lamp',
              color: [255, 255, 255],
              position: { x: options.pointLightX, y: 2, z: 4 },
              intensity: 1,
              range: 12,
            }],
          },
        }),
    parts: [
      boxPart(
        'subject',
        position,
        scale,
        options.material?.id,
      ),
    ],
  })
}

describe('native visibility pass for review checks', () => {
  it('shows a windshield hidden then restored by moving the occluder at a fixed camera and frame', async () => {
    stubCanvas()
    const session = new EditorSession(kioskDocument())
    const api = createLiveEditorApi({
      session,
      renderOptions: renderOptions(),
    })
    const request = {
      baseRevision: 0,
      width: 64,
      height: 64,
      cameraId: 'front-camera',
      clipId: 'idle',
      frame: 0,
      visiblePixelTargets: ['windshield'],
    }

    const hidden = await api.renderScene(request)
    expect(hidden.ok).toBe(true)
    if (!hidden.ok) throw new Error(hidden.message)
    expect(hidden.cameraId).toBe('front-camera')
    expect(hidden.visiblePixels).toBeDefined()
    expect(hidden.visiblePixels!.sampleWidth).toBe(64)
    expect(hidden.visiblePixels!.sampleHeight).toBe(64)
    expect(hidden.visiblePixels!.visibility.windshield).toEqual({
      visiblePixels: 0,
      silhouettePixels: 256,
      visibilityRatio: 0,
      approximate: false,
    })
    expect(session.revision).toBe(0)

    const moved = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      label: 'Move the cover clear of the windshield',
      commands: [{
        type: 'transform-part',
        partId: 'cover',
        position: { x: 3, y: 0, z: 0 },
      }],
    })
    expect(moved.ok, JSON.stringify(moved)).toBe(true)
    if (!moved.ok) throw new Error('unexpected rejection')
    expect(moved.revision).toBe(1)
    expect(session.revision).toBe(1)

    const restored = await api.renderScene({
      ...request,
      baseRevision: 1,
    })
    expect(restored.ok).toBe(true)
    if (!restored.ok) throw new Error(restored.message)
    expect(restored.cameraId).toBe('front-camera')
    expect(restored.visiblePixels!.visibility.windshield).toEqual({
      visiblePixels: 256,
      silhouettePixels: 256,
      visibilityRatio: 1,
      approximate: false,
    })
    expect(restored.fixedCamera).toBeDefined()
    expect(restored.fixedCamera!.position).toEqual(hidden.fixedCamera!.position)
    expect(restored.fixedCamera!.target).toEqual(hidden.fixedCamera!.target)
    expect(restored.fixedCamera!.up).toEqual(hidden.fixedCamera!.up)
    expect(restored.fixedCamera!.orthoHeight).toBe(hidden.fixedCamera!.orthoHeight)
    expect(session.revision).toBe(1)
    expect(session.canUndo).toBe(true)
  })

  it('distinguishes zero silhouette, zero visible, alpha approximation and subpixel samples', async () => {
    stubCanvas()
    const session = new EditorSession(kioskDocument())
    const api = createLiveEditorApi({
      session,
      renderOptions: renderOptions(),
    })
    const result = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      cameraId: 'front-camera',
      clipId: 'idle',
      frame: 0,
      visiblePixelTargets: ['windshield', 'offscreen', 'glass', 'tiny'],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.message)
    const visibility = result.visiblePixels!.visibility
    expect(visibility.windshield.visiblePixels).toBe(0)
    expect(visibility.windshield.silhouettePixels).toBeGreaterThan(0)
    expect(visibility.windshield.visibilityRatio).toBe(0)
    expect(visibility.windshield.approximate).toBe(false)

    expect(visibility.offscreen).toEqual({
      visiblePixels: 0,
      silhouettePixels: 0,
      visibilityRatio: null,
      approximate: false,
    })

    expect(visibility.glass.silhouettePixels).toBeGreaterThan(0)
    expect(visibility.glass.visiblePixels).toBeGreaterThan(0)
    expect(visibility.glass.approximate).toBe(true)
    expect(result.visiblePixels!.caveats).toContain('alpha-approximated')

    expect(visibility.tiny.silhouettePixels).toBeGreaterThan(0)
    expect(visibility.tiny.silhouettePixels).toBeLessThan(4)
    expect(visibility.tiny.visiblePixels).toBeGreaterThan(0)
    expect(visibility.tiny.approximate).toBe(true)
    expect(result.visiblePixels!.caveats).toContain('subpixel-target')

    // The visibility pass is read-only: no revision or history movement.
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('validates ambiguous and unknown targets, saved cameras and clip poses natively', async () => {
    stubCanvas()
    const duplicate = createProject({
      id: 'project-ambiguous-target',
      name: 'Ambiguous target',
      groups: [createGroup({ id: 'dup', name: 'Dup group' })],
      parts: [
        boxPart('dup', { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }),
        boxPart('ok', { x: 2, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }),
      ],
      cameras: [{
        id: 'front-camera',
        name: 'Front',
        position: { x: 0, y: 0, z: 10 },
        target: { x: 0, y: 0, z: 0 },
      }],
    })
    const base = { baseRevision: 0, width: 64, height: 64 }
    const render = (extra: Record<string, unknown>) => renderScenePng(
      duplicate,
      0,
      parseSceneRenderRequest({ ...base, ...extra }),
      renderOptions(),
    )
    await expect(
      render({ cameraId: 'front-camera', visiblePixelTargets: ['dup'] }),
    ).rejects.toMatchObject({ code: 'unknown-node' })
    await expect(
      render({ cameraId: 'front-camera', visiblePixelTargets: ['missing'] }),
    ).rejects.toMatchObject({ code: 'unknown-part' })
    await expect(
      render({ cameraId: 'missing-camera', visiblePixelTargets: ['ok'] }),
    ).rejects.toMatchObject({ code: 'unknown-camera' })
  })

  it('rejects unknown clips and out-of-range clip frames before visibility sampling', async () => {
    stubCanvas()
    const session = new EditorSession(kioskDocument())
    const api = createLiveEditorApi({
      session,
      renderOptions: renderOptions(),
    })
    const base = {
      baseRevision: 0,
      width: 64,
      height: 64,
      cameraId: 'front-camera',
      visiblePixelTargets: ['windshield'],
    }
    await expect(
      api.renderScene({ ...base, clipId: 'missing', frame: 0 }),
    ).resolves.toMatchObject({ ok: false, code: 'invalid-arguments' })
    await expect(
      api.renderScene({ ...base, clipId: 'idle', frame: 6 }),
    ).resolves.toMatchObject({ ok: false, code: 'invalid-arguments' })
    expect(session.revision).toBe(0)
  })

  it('reports ID-mask composition evidence and separate occlusion, transparency and subpixel flags', async () => {
    stubCanvas()
    const session = new EditorSession(kioskDocument())
    const api = createLiveEditorApi({
      session,
      renderOptions: renderOptions(),
    })
    const result = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      cameraId: 'front-camera',
      clipId: 'idle',
      frame: 0,
      background: [10, 20, 30],
      visiblePixelTargets: ['windshield', 'cover', 'glass', 'tiny', 'offscreen'],
      visiblePixelMasks: true,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.message)
    const composition = result.visiblePixels!.composition!
    expect(composition.unit).toBe('normalized-frame')
    expect(composition.sampleWidth).toBe(64)
    expect(composition.sampleHeight).toBe(64)
    expect(composition.contrastNote).toContain('not a universal artistic score')
    expect(composition.contrastNote).toContain('sampled frames and poses')

    const windshield = composition.targets.windshield
    expect(windshield.status).toBe('occluded')
    expect(windshield.flags).toContain('occluded')
    expect(windshield.visibleFraction).toBe(0)
    expect(windshield.occupiedBounds).not.toBeNull()
    expect(windshield.edgeMargins).not.toBeNull()
    expect(windshield.contrast.status).toBe('unmeasured')
    expect(windshield.contrast.reason).toBe('no-visible-silhouette-edge')

    const cover = composition.targets.cover
    expect(cover.status).toBe('measured')
    expect(cover.flags).not.toContain('occluded')
    expect(cover.visibleFraction).toBe(1)
    expect(cover.occupiedFrameFraction).toBeGreaterThan(0)
    expect(cover.edgeMargins!.min).toBeGreaterThan(0)
    expect(cover.clipping.clipped).toBe(false)
    expect(cover.silhouetteMaskDigest).toMatch(/^[0-9a-f]{16}$/)
    expect(cover.visibleMaskDigest).toMatch(/^[0-9a-f]{16}$/)
    expect(cover.contrast.status).toBe('measured')
    expect(cover.contrast.edgeSamples).toBeGreaterThan(0)

    const glass = composition.targets.glass
    expect(glass.flags).toContain('transparent')
    expect(glass.status).toBe('measured')

    const tiny = composition.targets.tiny
    expect(tiny.flags).toContain('subpixel-mask')
    expect(tiny.silhouettePixels).toBeLessThan(4)

    const offscreen = composition.targets.offscreen
    expect(offscreen.status).toBe('unmeasurable')
    expect(offscreen.flags).toContain('unmeasurable')
    expect(offscreen.occupiedBounds).toBeNull()
    expect(offscreen.edgeMargins).toBeNull()
    expect(offscreen.contrast.reason).toBe('zero-silhouette')
    expect(offscreen.silhouetteMaskDigest).toBeNull()
    expect(composition.caveats).toEqual(
      expect.arrayContaining(['occluded', 'transparent', 'subpixel-mask', 'unmeasurable']),
    )
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('measures a cropped bow, a dark stern and an unknown background contrast separately', async () => {
    stubCanvas()
    const render = async (
      document: ProjectDocument,
      background: [number, number, number],
      pixel: (x: number, y: number, width: number, height: number) => PixelColor,
    ) => {
      const result = await renderScenePng(
        document,
        0,
        parseSceneRenderRequest({
          baseRevision: 0,
          width: 64,
          height: 64,
          cameraId: 'front-camera',
          background,
          visiblePixelTargets: ['subject'],
          visiblePixelMasks: true,
        }),
        renderOptions(pixel),
      )
      return result.visiblePixels!.composition!.targets.subject
    }

    // Cropped bow: the silhouette touches the left frame edge.
    const cropped = await render(
      singleTargetDocument(
        { x: -1.75, y: 0, z: 0 },
        { x: 1.2, y: 0.6, z: 0.2 },
      ),
      [200, 200, 200],
      (x, y) => (x <= 13 && y >= 16 && y <= 48
        ? [20, 20, 20, 255]
        : [200, 200, 200, 255]),
    )
    expect(cropped.status).toBe('clipped')
    expect(cropped.clipping.clipped).toBe(true)
    expect(cropped.clipping.edges).toContain('left')
    expect(cropped.flags).toContain('clipped')
    expect(cropped.occupiedBounds!.minX).toBe(0)
    expect(cropped.edgeMargins!.left).toBe(0)
    expect(cropped.edgeMargins!.min).toBe(0)
    expect(cropped.contrast.status).toBe('measured')
    expect(cropped.contrast.meanAbsoluteDelta).toBeGreaterThan(0.1)
    expect(cropped.flags).not.toContain('unknown-background')

    // Dark stern: low local luminance separation from a dark cave background.
    const darkStern = await render(
      singleTargetDocument(
        { x: 1.2, y: 0, z: 0 },
        { x: 0.8, y: 0.8, z: 0.2 },
      ),
      [10, 10, 10],
      (x, y) => (x >= 40 && x <= 60 && y >= 16 && y <= 48
        ? [15, 15, 15, 255]
        : [10, 10, 10, 255]),
    )
    expect(darkStern.status).toBe('measured')
    expect(darkStern.edgeMargins!.min).toBeGreaterThan(0)
    expect(darkStern.flags).not.toContain('unknown-background')
    expect(darkStern.contrast.status).toBe('measured')
    expect(darkStern.contrast.edgeSamples).toBeGreaterThan(0)
    expect(darkStern.contrast.meanAbsoluteDelta).not.toBeNull()
    expect(darkStern.contrast.meanAbsoluteDelta!).toBeLessThan(0.05)
    expect(darkStern.contrast.meanAbsoluteDelta!).toBeGreaterThanOrEqual(0)

    // Unknown background: transparent rendered pixels outside the silhouette.
    const unknown = await render(
      singleTargetDocument(
        { x: 0, y: 0, z: 0 },
        { x: 1, y: 1, z: 0.2 },
      ),
      [0, 0, 0],
      (x, y) => (x >= 24 && x <= 39 && y >= 24 && y <= 39
        ? [200, 200, 200, 255]
        : [0, 0, 0, 0]),
    )
    expect(unknown.occupiedBounds).not.toBeNull()
    expect(unknown.flags).toContain('unknown-background')
    expect(unknown.contrast.status).toBe('unmeasured')
    expect(unknown.contrast.reason).toBe('unknown-background')
    expect(unknown.contrast.unknownBackgroundEdges).toBeGreaterThan(0)
    expect(unknown.contrast.meanAbsoluteDelta).toBeNull()
    expect(unknown.contrast.minAbsoluteDelta).toBeNull()
  })

  it('compares matched frames only and flags lighting, camera, pose and resolution changes separately', async () => {
    stubCanvas()
    const render = async (
      document: ProjectDocument,
      background: [number, number, number],
    ) => {
      const result = await renderScenePng(
        document,
        0,
        parseSceneRenderRequest({
          baseRevision: 0,
          width: 64,
          height: 64,
          cameraId: 'front-camera',
          background,
          visiblePixelTargets: ['subject'],
          visiblePixelMasks: true,
        }),
        renderOptions(),
      )
      return result
    }
    const darkPlace = singleTargetDocument(
      { x: 0, y: 0, z: 0 },
      { x: 1, y: 1, z: 0.2 },
      { pointLightX: -2, material: undefined },
    )
    const movedLight = singleTargetDocument(
      { x: 0, y: 0, z: 0 },
      { x: 1, y: 1, z: 0.2 },
      { pointLightX: 2, material: undefined },
    )
    const first = await render(darkPlace, [20, 30, 40])
    const second = await render(movedLight, [20, 30, 40])
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) throw new Error('renders failed')
    expect(first.appearance!.lighting.pointLights[0].position.x).toBe(-2)
    expect(second.appearance!.lighting.pointLights[0].position.x).toBe(2)
    const baseEvidence = first.visiblePixels!.composition!
    const currentEvidence = second.visiblePixels!.composition!

    const movedContext = {
      cameraMatched: true,
      resolutionMatched: true,
      poseMatched: true,
      lightingChanged: true,
      lightingUnmeasured: false,
    }
    const moved = compareSceneCompositionEvidence(
      baseEvidence,
      currentEvidence,
      movedContext,
    )
    expect(moved.status).toBe('compared')
    expect(moved.flags).toContain('lighting-changed')
    const movedSubject = moved.targets.subject
    expect(movedSubject.contrast.status).toBe('confounded-lighting')
    expect(movedSubject.contrast.delta).toBeNull()
    expect(movedSubject.contrast.caveat).toContain('confounded')
    expect(movedSubject.delta.minEdgeMargin).toBe(0)
    expect(moved.worstByMargin[0].targetId).toBe('subject')
    expect(moved.caveats.join(' ')).toContain('unsampled poses are never inferred')

    const matched = compareSceneCompositionEvidence(
      baseEvidence,
      currentEvidence,
      { ...movedContext, lightingChanged: false },
    )
    expect(matched.status).toBe('compared')
    expect(matched.targets.subject.status).toBe('compared')
    expect(matched.targets.subject.contrast.status).toBe('measured')
    expect(matched.targets.subject.contrast.delta).toBe(0)
    expect(matched.targets.subject.flags).not.toContain('lighting-changed')
    expect(matched.worstByContrast[0].meanAbsoluteDelta).toBe(0)
    expect(matched.caveats.join(' ')).toContain('never prove visual improvement')

    const unmeasuredLighting = compareSceneCompositionEvidence(
      baseEvidence,
      currentEvidence,
      {
        ...movedContext,
        lightingChanged: false,
        lightingUnmeasured: true,
      },
    )
    expect(unmeasuredLighting.targets.subject.contrast.status).toBe('lighting-unmeasured')
    expect(unmeasuredLighting.targets.subject.contrast.delta).toBeNull()

    for (const [context, reason] of [
      [{ ...movedContext, lightingChanged: false, cameraMatched: false }, 'camera-changed'],
      [{ ...movedContext, lightingChanged: false, resolutionMatched: false }, 'resolution-changed'],
      [{ ...movedContext, lightingChanged: false, poseMatched: false }, 'pose-unmatched'],
    ] as const) {
      const skipped = compareSceneCompositionEvidence(
        baseEvidence,
        currentEvidence,
        context,
      )
      expect(skipped.status).toBe('skipped')
      expect(skipped.reason).toBe(reason)
      expect(skipped.targets.subject.status).toBe('skipped')
      expect(skipped.targets.subject.delta.minEdgeMargin).toBeNull()
      expect(skipped.targets.subject.contrast.delta).toBeNull()
      expect(skipped.worstByMargin).toEqual([])
      expect(skipped.worstByContrast).toEqual([])
      expect(skipped.caveats.join(' ')).toContain(reason)
      expect(skipped.caveats.join(' ')).toContain('never infers unsampled poses')
    }
  })

  it('samples moving animated cameras with resolved matrices, incomplete coverage and advisory seam evidence', async () => {
    stubCanvas()
    const start = {
      id: 'passing',
      name: 'Passing',
      position: { x: -4, y: 0, z: 6 },
      target: { x: 0, y: 0, z: 0 },
      up: { x: 0, y: 1, z: 0 },
      projection: 'perspective' as const,
      fovDegrees: 50,
    }
    const end = {
      ...start,
      position: { x: 4, y: 0, z: 6 },
    }
    const clip: AnimationClip = {
      id: 'shot',
      name: 'Passing shot',
      endFrame: 4,
      loop: false,
      tracks: [],
      cameraTracks: [{
        cameraId: 'passing',
        keys: [
          cameraPoseKeyFromRecord(start, 0),
          cameraPoseKeyFromRecord(end, 4),
        ],
      }],
    }
    const document = createProject({
      id: 'project-moving-shot',
      name: 'Moving shot',
      cameras: [start],
      clips: [clip],
      parts: [boxPart('subject', { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 0.2 })],
    })
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session, renderOptions: renderOptions() })
    const first = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      cameraId: 'passing',
      clipId: 'shot',
      frame: 0,
      animated: true,
      repeat: true,
      visiblePixelTargets: ['subject'],
      visiblePixelMasks: true,
    })
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error(first.message)
    expect(first.animatedCamera).toEqual({
      mode: 'animated',
      cameraId: 'passing',
      clipId: 'shot',
      frame: 0,
      source: 'keys',
    })
    expect(first.fixedCamera?.position.x).toBeCloseTo(-4, 6)
    expect(first.coverage?.complete).toBe(false)
    expect(first.coverage?.unsampledUniqueFrames).toEqual([1, 2, 3])
    expect(first.coverage?.caveat).toContain('never infer')
    expect(first.seam).toBeDefined()
    expect(first.seam!.available).toBe(true)
    expect(first.seam!.sourceId).toBe('camera:passing:animated')
    expect(first.seam!.seamKind).toBe('loop')
    expect(first.seam!.boundaryDisplayed).toBe(false)
    expect(first.seam!.boundaryOmitted).toBe(true)
    expect(first.seam!.samples.boundary?.sampleId).toBe(
      'camera:passing:animated@frame:4',
    )
    expect(first.seam!.samples.lastDisplayed?.sampleId).toBe(
      'camera:passing:animated@frame:3',
    )
    expect(first.seam!.samples.firstDisplayed?.sampleId).toBe(
      'camera:passing:animated@frame:0',
    )
    expect(first.seam!.issues.map((issue) => issue.code)).toContain(
      'camera-position-jump',
    )
    expect(first.seam!.caveat).toContain('unsampled frames are never inferred')
    const second = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      cameraId: 'passing',
      clipId: 'shot',
      frame: 4,
      animated: true,
      visiblePixelTargets: ['subject'],
      visiblePixelMasks: true,
    })
    expect(second.ok).toBe(true)
    if (!second.ok) throw new Error(second.message)
    expect(second.viewMatrix).not.toEqual(first.viewMatrix)
    expect(second.fixedCamera?.position.x).toBeCloseTo(4, 6)
    // Spliced poses cannot silently compare as matched moving-camera frames.
    const skipped = compareSceneCompositionEvidence(
      first.visiblePixels!.composition,
      second.visiblePixels!.composition,
      {
        cameraMatched: false,
        resolutionMatched: true,
        poseMatched: false,
        lightingChanged: false,
        lightingUnmeasured: false,
      },
    )
    expect(skipped.status).toBe('skipped')
    expect(skipped.reason).toBe('camera-changed')
    expect(skipped.targets.subject.delta.minEdgeMargin).toBeNull()
    expect(skipped.caveats.join(' ')).toContain('never infers unsampled poses')
    expect(() => parseSceneRenderRequest({
      baseRevision: 0,
      cameraId: 'passing',
      frame: 0,
      animated: true,
    })).toThrow(/animated requires render_scene\.clipId and render_scene\.frame/)
    expect(() => parseSceneRenderRequest({
      baseRevision: 0,
      cameraId: 'passing',
      visiblePixelTargets: ['subject'],
      deliberateCropTargets: ['missing'],
    })).toThrow(/not in render_scene\.visiblePixelTargets/)
  })

  it('flags deliberate crops and transparent foreground occluders separately from occlusion', async () => {
    stubCanvas()
    const render = async (
      document: ProjectDocument,
      extra: Record<string, unknown> = {},
      pixel?: (x: number, y: number, width: number, height: number) => PixelColor,
    ) => {
      const result = await renderScenePng(
        document,
        0,
        parseSceneRenderRequest({
          baseRevision: 0,
          width: 64,
          height: 64,
          cameraId: 'front-camera',
          background: [200, 200, 200],
          visiblePixelTargets: ['subject'],
          visiblePixelMasks: true,
          ...extra,
        }),
        renderOptions(pixel),
      )
      if (!result.ok) throw new Error('render failed')
      return result.visiblePixels!.composition!.targets.subject
    }
    const croppedDocument = singleTargetDocument(
      { x: -1.75, y: 0, z: 0 },
      { x: 1.2, y: 0.6, z: 0.2 },
    )
    const undeclared = await render(croppedDocument)
    expect(undeclared.status).toBe('clipped')
    expect(undeclared.flags).toContain('clipped')
    expect(undeclared.flags).not.toContain('deliberate-crop')
    expect(undeclared.clipping.deliberateCrop).toBe(false)
    const declared = await render(croppedDocument, {
      deliberateCropTargets: ['subject'],
    })
    expect(declared.status).toBe('clipped')
    expect(declared.flags).toEqual(
      expect.arrayContaining(['clipped', 'deliberate-crop']),
    )
    expect(declared.clipping.deliberateCrop).toBe(true)
    expect(declared.clipping.edges).toContain('left')
    expect(declared.edgeMargins!.min).toBe(0)
    expect(declared.contrast.status).toBe('measured')

    const glassMaterial: MaterialRecord = {
      id: 'mat-flora-glass',
      name: 'Flora glass',
      color: [30, 120, 90, 255],
      alphaMode: 'BLEND',
    }
    const foreground = createProject({
      id: 'project-transparent-foreground',
      name: 'Transparent foreground',
      cameras: [{
        id: 'front-camera',
        name: 'Front',
        position: { x: 0, y: 0, z: 10 },
        target: { x: 0, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        projection: 'orthographic',
        orthoHeight: 4,
      }],
      materials: [glassMaterial],
      parts: [
        boxPart('subject', { x: 0, y: 0, z: 0 }, { x: 1.4, y: 1.4, z: 0.2 }),
        boxPart(
          'flora',
          { x: 0.2, y: 0.2, z: 2 },
          { x: 0.7, y: 0.7, z: 0.1 },
          'mat-flora-glass',
        ),
      ],
    })
    const hiddenByAlpha = await render(foreground, {}, (x, y) => (
      x >= 24 && x <= 39 && y >= 24 && y <= 39
        ? [20, 20, 20, 255]
        : [200, 200, 200, 255]
    ))
    expect(hiddenByAlpha.flags).toContain('transparent-foreground')
    expect(hiddenByAlpha.flags).not.toContain('transparent')
    expect(hiddenByAlpha.flags).not.toContain('occluded')
    expect(hiddenByAlpha.transparentForegroundPixels).toBeGreaterThan(0)
    expect(hiddenByAlpha.visibleFraction).toBeLessThan(1)
    expect(hiddenByAlpha.status).toBe('measured')
  })
})
