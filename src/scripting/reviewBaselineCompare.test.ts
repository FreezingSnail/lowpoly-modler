/**
 * Native fixed-matrix comparison renders for compact `review_model`
 * `compareTo` (lowpoly-modler-2uz.4). Reuses stored view/projection matrices
 * without auto-fitting, reports missing targets instead of failing, validates
 * saved-camera correspondence and captures fixed-view appearance lighting.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'

import {
  createIdentityTransform,
  createPart,
  createProject,
  type PartRecord,
  type ProjectDocument,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import type { AnimationClip } from '../editor/animationTypes'
import { cameraPoseKeyFromRecord } from '../export/shotResolution'
import { createLiveEditorApi } from './liveEditorApi'
import { parseSceneRenderRequest, renderScenePng } from './sceneRender'

class ColoredFrameRenderer {
  outputColorSpace = ''
  color: readonly [number, number, number]
  constructor(color: readonly [number, number, number] = [40, 80, 120]) {
    this.color = color
  }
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
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const offset = pixel * 4
      out[offset] = this.color[0]
      out[offset + 1] = this.color[1]
      out[offset + 2] = this.color[2]
      out[offset + 3] = 255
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

function boxPart(id: string, position: Vec3): PartRecord {
  return createPart({
    id,
    name: id,
    mesh: createBoxMesh({ idPrefix: id }),
    transform: {
      ...createIdentityTransform(),
      position,
    },
  })
}

function compareDocument(options: {
  includeCamera?: boolean
  cameraX?: number
  boxX?: number
} = {}): ProjectDocument {
  const includeCamera = options.includeCamera ?? true
  return createProject({
    id: 'project-compare',
    name: 'Compare fixture',
    cameras: includeCamera
      ? [{
          id: 'front-camera',
          name: 'Front',
          position: { x: options.cameraX ?? 0, y: 0, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          up: { x: 0, y: 1, z: 0 },
          projection: 'orthographic',
          orthoHeight: 4,
        }]
      : [],
    parts: [boxPart('box', { x: options.boxX ?? 0, y: 0, z: 0 })],
  })
}

function renderOptions(color: readonly [number, number, number] = [40, 80, 120]) {
  return {
    rendererFactory: () =>
      new ColoredFrameRenderer(color) as unknown as THREE.WebGLRenderer,
  }
}

const baseRequest = {
  baseRevision: 0,
  width: 64,
  height: 64,
  cameraId: 'front-camera',
  visiblePixelTargets: ['box'],
  visiblePixelMasks: true,
}

function storedCameraFrom(
  result: Awaited<ReturnType<typeof renderScenePng>>,
) {
  if (!result.ok) throw new Error('baseline render failed')
  return {
    viewMatrix: [...result.viewMatrix],
    projectionMatrix: [...result.projectionMatrix],
    pivot: { ...result.rasterPivot! },
    angleDegrees: result.rasterAngleDegrees!,
    renderHeadingDegrees: result.renderHeadingDegrees,
    rasterProjection: result.rasterProjection,
    framing: result.framing as unknown as Record<string, unknown>,
    cameraId: 'front-camera',
    expectedFixedCamera: result.fixedCamera as unknown as Record<string, unknown>,
    tolerateMissingTargets: true,
  }
}

describe('native stored-matrix comparison renders', () => {
  it('reuses stored camera matrices without auto-fit, reports missing targets and keeps appearance/read-only behavior', async () => {
    stubCanvas()
    const document = compareDocument()
    const session = new EditorSession(document)
    const selection = { partIds: ['box'], groupIds: [], faceIds: [] }
    const selectionSnapshot = JSON.stringify(selection)
    const api = createLiveEditorApi({
      session,
      getSelection: () => selection,
      renderOptions: renderOptions(),
    })
    const baselineResult = await api.renderScene(baseRequest)
    expect(baselineResult.ok).toBe(true)
    if (!baselineResult.ok) throw new Error('baseline render failed')
    expect(baselineResult.rasterPivot).toEqual({ x: 0, y: -0.5, z: 0 })
    expect(baselineResult.rasterAngleDegrees).toBe(0)
    expect(baselineResult.appearance?.lighting.ditheredLighting).toBe(true)
    expect(baselineResult.appearance?.targets.box.meanRgb).toEqual([40, 80, 120])
    expect(baselineResult.appearance?.targets.box.visiblePixels).toBeGreaterThan(0)

    const storedCamera = storedCameraFrom(baselineResult)
    const comparison = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      visiblePixelTargets: ['box', 'missing-part'],
      visiblePixelMasks: true,
      storedCamera,
    })
    expect(comparison.ok).toBe(true)
    if (!comparison.ok) throw new Error('comparison render failed')
    expect(comparison.viewMatrix).toEqual(baselineResult.viewMatrix)
    expect(comparison.projectionMatrix).toEqual(baselineResult.projectionMatrix)
    expect(comparison.visiblePixels!.masks).toEqual(baselineResult.visiblePixels!.masks)
    expect(comparison.appearance!.lighting).toEqual(baselineResult.appearance!.lighting)
    expect(comparison.appearance!.targets.box.meanRgb).toEqual([40, 80, 120])
    expect(comparison.missingVisiblePixelTargets).toEqual(['missing-part'])
    expect(Object.keys(comparison.baselineMetrics!.targets)).toEqual(['box'])
    expect(comparison.baselineMetrics!.scope.targetIds).toEqual(['box'])
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document).toBe(document)
    expect(JSON.stringify(selection)).toBe(selectionSnapshot)
  })

  it('does not auto-fit changed geometry and reports deleted targets as missing', async () => {
    stubCanvas()
    const baseline = await renderScenePng(
      compareDocument(),
      0,
      parseSceneRenderRequest(baseRequest),
      renderOptions(),
    )
    if (!baseline.ok) throw new Error('baseline render failed')
    const storedCamera = storedCameraFrom(baseline)

    // Geometry moved out of the old framing: matrices must stay identical.
    const moved = await renderScenePng(
      compareDocument({ boxX: 0.9 }),
      0,
      parseSceneRenderRequest({
        baseRevision: 0,
        width: 64,
        height: 64,
        visiblePixelTargets: ['box'],
        visiblePixelMasks: true,
        storedCamera,
      }),
      renderOptions(),
    )
    if (!moved.ok) throw new Error('moved comparison failed')
    expect(moved.viewMatrix).toEqual(baseline.viewMatrix)
    expect(moved.projectionMatrix).toEqual(baseline.projectionMatrix)
    expect(moved.visiblePixels!.masks!.scene).not.toBe(
      baseline.visiblePixels!.masks!.scene,
    )

    // Deleted target: skipped and listed, remaining scope measured.
    const withoutBox = createProject({
      id: 'project-compare',
      name: 'Compare fixture',
      cameras: [{
        id: 'front-camera',
        name: 'Front',
        position: { x: 0, y: 0, z: 10 },
        target: { x: 0, y: 0, z: 0 },
        projection: 'orthographic',
        orthoHeight: 4,
      }],
      parts: [boxPart('other', { x: 2, y: 0, z: 0 })],
    })
    const deleted = await renderScenePng(
      withoutBox,
      0,
      parseSceneRenderRequest({
        baseRevision: 0,
        width: 64,
        height: 64,
        visiblePixelTargets: ['box'],
        visiblePixelMasks: true,
        storedCamera,
      }),
      renderOptions(),
    )
    if (!deleted.ok) throw new Error('deleted comparison failed')
    expect(deleted.missingVisiblePixelTargets).toEqual(['box'])
    expect(deleted.baselineMetrics!.targets).toEqual({})
    expect(deleted.viewMatrix).toEqual(baseline.viewMatrix)
  })

  it('flags missing and changed saved cameras before rendering', async () => {
    stubCanvas()
    const baseline = await renderScenePng(
      compareDocument(),
      0,
      parseSceneRenderRequest(baseRequest),
      renderOptions(),
    )
    if (!baseline.ok) throw new Error('baseline render failed')
    const storedCamera = storedCameraFrom(baseline)
    const compareRequest = (document: ProjectDocument) =>
      renderScenePng(
        document,
        0,
        parseSceneRenderRequest({
          baseRevision: 0,
          width: 64,
          height: 64,
          visiblePixelTargets: ['box'],
          visiblePixelMasks: true,
          storedCamera,
        }),
        renderOptions(),
      )

    await expect(compareRequest(compareDocument({ includeCamera: false })))
      .rejects.toMatchObject({ code: 'camera-missing' })
    await expect(compareRequest(compareDocument({ cameraX: 2 })))
      .rejects.toMatchObject({ code: 'camera-changed' })
  })

  it('holds fixed matrices and framing when auto-fit bounds would change', async () => {
    stubCanvas()
    const baseline = await renderScenePng(
      compareDocument(),
      0,
      parseSceneRenderRequest(baseRequest),
      renderOptions(),
    )
    if (!baseline.ok) throw new Error('baseline render failed')
    const storedCamera = storedCameraFrom(baseline)
    const moved = await renderScenePng(
      compareDocument({ boxX: 3.5 }),
      0,
      parseSceneRenderRequest({
        baseRevision: 0,
        width: 64,
        height: 64,
        visiblePixelTargets: ['box'],
        visiblePixelMasks: true,
        storedCamera,
      }),
      renderOptions(),
    )
    if (!moved.ok) throw new Error('moved comparison failed')
    expect(moved.viewMatrix).toEqual(baseline.viewMatrix)
    expect(moved.projectionMatrix).toEqual(baseline.projectionMatrix)
    expect(moved.framing).toEqual(baseline.framing)
    expect(moved.rasterPivot).toEqual(baseline.rasterPivot)
    expect(moved.rasterAngleDegrees).toBe(baseline.rasterAngleDegrees)
    expect(moved.visiblePixels!.masks!.scene).not.toBe(baseline.visiblePixels!.masks!.scene)

    // Stored-matrix reuse is deliberately incompatible with a provisional batch;
    // candidate previews therefore share fit target ids and verify framing instead.
    expect(() => parseSceneRenderRequest({
      baseRevision: 0,
      storedCamera,
      previewBatch: {
        dslVersion: 1,
        baseRevision: 0,
        commands: [],
      },
    })).toThrow(/storedCamera is incompatible with render_scene\.previewBatch/)
  })

  it('flags mismatched lighting inputs as fixed-view color confounders', async () => {
    stubCanvas()
    const baselineDocument = compareDocument()
    const baseline = await renderScenePng(
      baselineDocument,
      0,
      parseSceneRenderRequest(baseRequest),
      renderOptions([40, 80, 120]),
    )
    if (!baseline.ok) throw new Error('baseline render failed')
    const storedCamera = storedCameraFrom(baseline)
    const litDocument: ProjectDocument = {
      ...baselineDocument,
      presentation: {
        background: [12, 24, 36],
        directional: {
          color: [255, 255, 255],
          intensity: 1.2,
          direction: { x: 0, y: 1, z: 0 },
        },
      },
    }
    const lit = await renderScenePng(
      litDocument,
      0,
      parseSceneRenderRequest({
        baseRevision: 0,
        width: 64,
        height: 64,
        visiblePixelTargets: ['box'],
        visiblePixelMasks: true,
        storedCamera,
      }),
      renderOptions([40, 80, 120]),
    )
    if (!lit.ok) throw new Error('lit comparison failed')
    expect(lit.viewMatrix).toEqual(baseline.viewMatrix)
    expect(lit.projectionMatrix).toEqual(baseline.projectionMatrix)
    expect(lit.visiblePixels!.masks!.scene).toBe(baseline.visiblePixels!.masks!.scene)
    expect(baseline.appearance!.lighting.background).toBe('transparent')
    expect(lit.appearance!.lighting.background).toEqual([12, 24, 36])
    expect(lit.appearance!.lighting.directional).toEqual({
      color: [255, 255, 255],
      intensity: 1.2,
      direction: { x: 0, y: 1, z: 0 },
    })
    expect(baseline.appearance!.lighting.directional).toBeNull()
    expect(lit.appearance!.lighting).not.toEqual(baseline.appearance!.lighting)
  })

  it('keeps surviving targets fixed when a compared id is removed', async () => {
    stubCanvas()
    const document = createProject({
      id: 'project-compare-removed',
      name: 'Compare removed target fixture',
      cameras: [{
        id: 'front-camera',
        name: 'Front',
        position: { x: 0, y: 0, z: 10 },
        target: { x: 0, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        projection: 'orthographic',
        orthoHeight: 4,
      }],
      parts: [
        boxPart('box', { x: 0, y: 0, z: 0 }),
        boxPart('other', { x: 1.5, y: 0, z: 0 }),
      ],
    })
    const baseline = await renderScenePng(
      document,
      0,
      parseSceneRenderRequest({
        ...baseRequest,
        visiblePixelTargets: ['box', 'other'],
      }),
      renderOptions(),
    )
    if (!baseline.ok) throw new Error('baseline render failed')
    const storedCamera = storedCameraFrom(baseline)
    const withoutOther = {
      ...document,
      parts: document.parts.filter((part) => part.id !== 'other'),
    }
    const compared = await renderScenePng(
      withoutOther,
      0,
      parseSceneRenderRequest({
        baseRevision: 0,
        width: 64,
        height: 64,
        visiblePixelTargets: ['box', 'other'],
        visiblePixelMasks: true,
        storedCamera,
      }),
      renderOptions(),
    )
    if (!compared.ok) throw new Error('removed target comparison failed')
    expect(compared.missingVisiblePixelTargets).toEqual(['other'])
    expect(Object.keys(compared.baselineMetrics!.targets)).toEqual(['box'])
    expect(compared.baselineMetrics!.scope.targetIds).toEqual(['box'])
    expect(compared.visiblePixels!.masks!.visible.other).toBeUndefined()
    expect(compared.visiblePixels!.masks!.visible.box).toBe(
      baseline.visiblePixels!.masks!.visible.box,
    )
    expect(compared.viewMatrix).toEqual(baseline.viewMatrix)
  })

  it('renders additive previewBatch candidates at shared fit framing without committing', async () => {
    stubCanvas()
    const document = compareDocument()
    const session = new EditorSession(document)
    const api = createLiveEditorApi({
      session,
      renderOptions: renderOptions(),
    })
    const candidateBatch = (partId: string, x: number) => ({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'add-part',
        partId,
        primitive: 'box',
        position: { x, y: 1.5, z: 0 },
        scale: { x: 1, y: 0.4, z: 1 },
      }],
    })
    const shared = {
      baseRevision: 0,
      width: 64,
      height: 64,
      view: 'front',
      targetPartIds: ['box'],
      visiblePixelTargets: ['box'],
      visiblePixelMasks: true,
    }
    const first = await api.renderScene({
      ...shared,
      previewBatch: candidateBatch('bow-a', 0.5),
    })
    const second = await api.renderScene({
      ...shared,
      previewBatch: candidateBatch('bow-b', -0.5),
    })
    expect(first.ok, JSON.stringify(first)).toBe(true)
    expect(second.ok, JSON.stringify(second)).toBe(true)
    if (!first.ok || !second.ok) return
    expect(first.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(second.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(first.previewDigest).not.toBe(second.previewDigest)
    expect(second.framing).toEqual(first.framing)
    expect(second.viewMatrix).toEqual(first.viewMatrix)
    expect(second.projectionMatrix).toEqual(first.projectionMatrix)
    expect(second.baselineMetrics!.targets.box.memberPartIds).toEqual(['box'])
    expect(session.document).toBe(document)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('captures fixed-view color changes at constant coverage and rejects fit conflicts', async () => {
    stubCanvas()
    const document = compareDocument()
    const first = await renderScenePng(
      document,
      0,
      parseSceneRenderRequest(baseRequest),
      renderOptions([40, 80, 120]),
    )
    if (!first.ok) throw new Error('first render failed')
    const storedCamera = storedCameraFrom(first)
    const repainted = await renderScenePng(
      document,
      0,
      parseSceneRenderRequest({
        baseRevision: 0,
        width: 64,
        height: 64,
        visiblePixelTargets: ['box'],
        visiblePixelMasks: true,
        storedCamera,
      }),
      renderOptions([200, 80, 120]),
    )
    if (!repainted.ok) throw new Error('repaint render failed')
    expect(repainted.visiblePixels!.masks).toEqual(first.visiblePixels!.masks)
    expect(repainted.appearance!.targets.box.meanRgb).toEqual([200, 80, 120])
    expect(first.appearance!.targets.box.meanRgb).toEqual([40, 80, 120])
    expect(repainted.appearance!.targets.box.visiblePixels).toBe(
      first.appearance!.targets.box.visiblePixels,
    )

    expect(() => parseSceneRenderRequest({
      baseRevision: 0,
      storedCamera,
      cameraId: 'front-camera',
    })).toThrow(/storedCamera is incompatible with render_scene.cameraId/)
    expect(() => parseSceneRenderRequest({
      baseRevision: 0,
      storedCamera: { ...storedCamera, viewMatrix: [1, 2] },
    })).toThrow(/viewMatrix must be a 16-number finite matrix/)
    expect(() => parseSceneRenderRequest({
      baseRevision: 0,
      visiblePixelMasks: true,
      views: [{ view: 'front' }],
    })).toThrow(/visiblePixelMasks/)
  })

  it('reuses stored animated-camera matrices for a moving-camera comparison pose', async () => {
    stubCanvas()
    const start = {
      id: 'escort-cam',
      name: 'Escort',
      position: { x: -3, y: 0, z: 6 },
      target: { x: 0, y: 0, z: 0 },
      up: { x: 0, y: 1, z: 0 },
      projection: 'perspective' as const,
      fovDegrees: 50,
    }
    const later = { ...start, position: { x: 3, y: 0, z: 6 } }
    const clip: AnimationClip = {
      id: 'escort',
      name: 'Escort',
      endFrame: 24,
      loop: true,
      tracks: [],
      cameraTracks: [{
        cameraId: 'escort-cam',
        keys: [
          cameraPoseKeyFromRecord(start, 0),
          cameraPoseKeyFromRecord(later, 24),
        ],
      }],
    }
    const document = createProject({
      id: 'project-compare-moving',
      name: 'Compare moving fixture',
      cameras: [start],
      clips: [clip],
      parts: [boxPart('box', { x: 0, y: 0, z: 0 })],
    })
    const baseline = await renderScenePng(
      document,
      0,
      parseSceneRenderRequest({
        baseRevision: 0,
        width: 64,
        height: 64,
        cameraId: 'escort-cam',
        clipId: 'escort',
        frame: 12,
        animated: true,
        visiblePixelTargets: ['box'],
        visiblePixelMasks: true,
      }),
      renderOptions(),
    )
    if (!baseline.ok) throw new Error('moving baseline render failed')
    expect(baseline.animatedCamera?.frame).toBe(12)
    expect(baseline.coverage?.complete).toBe(false)
    expect(baseline.seam?.boundaryOmitted).toBe(true)
    const storedCamera = {
      viewMatrix: [...baseline.viewMatrix],
      projectionMatrix: [...baseline.projectionMatrix],
      pivot: { ...baseline.rasterPivot! },
      angleDegrees: baseline.rasterAngleDegrees!,
      renderHeadingDegrees: baseline.renderHeadingDegrees,
      rasterProjection: baseline.rasterProjection,
      framing: baseline.framing as unknown as Record<string, unknown>,
      tolerateMissingTargets: true,
    }
    const comparedDocument: ProjectDocument = {
      ...document,
      parts: [boxPart('box', { x: 0.5, y: 0, z: 0 })],
    }
    const compared = await renderScenePng(
      comparedDocument,
      0,
      parseSceneRenderRequest({
        baseRevision: 0,
        width: 64,
        height: 64,
        clipId: 'escort',
        frame: 12,
        visiblePixelTargets: ['box'],
        visiblePixelMasks: true,
        storedCamera,
      }),
      renderOptions(),
    )
    if (!compared.ok) throw new Error('moving comparison render failed')
    expect(compared.viewMatrix).toEqual(baseline.viewMatrix)
    expect(compared.projectionMatrix).toEqual(baseline.projectionMatrix)
    expect(compared.animatedCamera).toBeUndefined()
    expect(baseline.fixedCamera?.position).toEqual({ x: 0, y: 0, z: 6 })
    expect(compared.visiblePixels!.masks!.scene).not.toBe(
      baseline.visiblePixels!.masks!.scene,
    )
    expect(compared.coverage?.complete).toBe(false)
    expect(compared.coverage?.unsampledUniqueFrames.length).toBeGreaterThan(0)
    expect(compared.coverage?.caveat).toContain('never infer')
    // Stored moving-camera matrices reject an incompatible animation flag.
    expect(() => parseSceneRenderRequest({
      baseRevision: 0,
      storedCamera,
      cameraId: 'escort-cam',
      clipId: 'escort',
      frame: 12,
      animated: true,
    })).toThrow(/animated is incompatible with render_scene\.storedCamera/)
  })
})
