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
})
