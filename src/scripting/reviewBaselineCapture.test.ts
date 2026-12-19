/**
 * Native baseline-capture measurements for compact `review_model`
 * (lowpoly-modler-2uz.3). Runs the real native ID mask + baseline metrics
 * pass over a disposable editor project: repeated calls use fixed framing and
 * identical masks, resolved membership and mapped/normal-mapped world surface
 * fractions, while selection, revision, generation and Undo history stay
 * untouched. An empty/vertex-less target reports an unmeasured fraction
 * instead of a zero.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'

import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type MaterialRecord,
  type Mesh,
  type PartRecord,
  type ProjectDocument,
  type TextureNormalMap,
  type TextureRecord,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi } from './liveEditorApi'
import { parseSceneRenderRequest, renderScenePng } from './sceneRender'

class FrameRenderer {
  outputColorSpace = ''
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
      out[offset] = 40
      out[offset + 1] = 80
      out[offset + 2] = 120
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

function boxPart(
  id: string,
  position: Vec3,
  scale: Vec3,
  parentGroupId?: string,
): PartRecord {
  const mesh = createBoxMesh({ idPrefix: id })
  return createPart({
    id,
    name: id,
    mesh,
    ...(parentGroupId === undefined ? {} : { parentGroupId }),
    transform: {
      ...createIdentityTransform(),
      position,
      scale,
    },
  })
}

function baselineDocument(): ProjectDocument {
  const normalMap: TextureNormalMap = {
    kind: 'png',
    enabled: true,
    strength: 1,
    sourceBytes: Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    width: 2,
    height: 2,
  }
  const mapped = createBoxMesh({ idPrefix: 'panel' })
  const first = mapped.faces[0]
  const mappedMesh: Mesh = {
    vertices: mapped.vertices,
    faces: [
      {
        id: first.id,
        vertexIds: first.vertexIds,
        baseColor: first.baseColor,
        textureId: 'texture-paint',
        slot: 0,
        uvs: [
          { u: 0, v: 0 },
          { u: 1, v: 0 },
          { u: 1, v: 1 },
          { u: 0, v: 1 },
        ],
      },
      ...mapped.faces.slice(1),
    ],
  }
  const panel = createPart({
    id: 'panel',
    name: 'Panel',
    parentGroupId: 'assembly',
    mesh: mappedMesh,
    transform: {
      ...createIdentityTransform(),
      position: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 0.25 },
    },
  })
  const texture: TextureRecord = {
    id: 'texture-paint',
    ownerPartId: 'panel',
    width: 2,
    height: 2,
    pixels: new Uint8Array([
      12, 10, 20, 255,
      30, 40, 50, 255,
      60, 70, 80, 255,
      90, 100, 110, 255,
    ]),
    normalMap,
  }
  const material: MaterialRecord = {
    id: 'mat-glass',
    name: 'Glass',
    color: [30, 80, 120, 255],
    alphaMode: 'BLEND',
  }
  return createProject({
    id: 'project-baseline',
    name: 'Baseline capture fixture',
    groups: [createGroup({ id: 'assembly', name: 'Assembly' })],
    cameras: [{
      id: 'front-camera',
      name: 'Front',
      position: { x: 0, y: 0, z: 10 },
      target: { x: 0, y: 0, z: 0 },
      up: { x: 0, y: 1, z: 0 },
      projection: 'orthographic',
      orthoHeight: 4,
    }],
    materials: [material],
    textures: [texture],
    parts: [
      panel,
      boxPart('cover', { x: 2, y: 0, z: 0 }, { x: 1, y: 1, z: 0.1 }),
      boxPart('glass', { x: -2, y: 0, z: 0 }, { x: 0.4, y: 0.4, z: 0.1 }),
      // Empty part: no faces/vertices, so surface area is unmeasured.
      createPart({ id: 'empty', name: 'Empty' }),
    ],
  })
}

function renderOptions() {
  return {
    rendererFactory: () => new FrameRenderer() as unknown as THREE.WebGLRenderer,
  }
}

describe('native baseline masks and measurements', () => {
  it('returns deterministic masks, membership, counts and mapped/normal-mapped fractions without mutation', async () => {
    stubCanvas()
    const document = baselineDocument()
    const session = new EditorSession(document)
    const selection = { partIds: ['cover'], groupIds: [], faceIds: [] }
    const selectionSnapshot = JSON.stringify(selection)
    const api = createLiveEditorApi({
      session,
      getSelection: () => selection,
      renderOptions: renderOptions(),
    })
    const request = {
      baseRevision: 0,
      width: 64,
      height: 64,
      cameraId: 'front-camera',
      visiblePixelTargets: ['panel', 'assembly', 'empty'],
      visiblePixelMasks: true,
    }
    const first = await api.renderScene(request)
    const second = await api.renderScene(request)
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    if (!first.ok || !second.ok) throw new Error('render failed')

    // Fixed framing and read-only behavior proven on repeated calls.
    expect(second.viewMatrix).toEqual(first.viewMatrix)
    expect(second.projectionMatrix).toEqual(first.projectionMatrix)
    expect(second.fixedCamera).toEqual(first.fixedCamera)
    expect(second.visiblePixels!.masks).toEqual(first.visiblePixels!.masks)
    expect(second.baselineMetrics).toEqual(first.baselineMetrics)
    expect(session.revision).toBe(0)
    expect(session.generation).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document).toBe(document)
    expect(JSON.stringify(selection)).toBe(selectionSnapshot)

    const masks = first.visiblePixels!.masks!
    expect(masks.encoding).toBe('bits-base64')
    expect(masks.scene.length).toBeGreaterThan(0)
    // 64x64 bits = 512 bytes = 684 base64 characters.
    expect(masks.scene.length).toBe(684)
    for (const id of ['panel', 'assembly', 'empty']) {
      expect(masks.visible[id]).toHaveLength(684)
      expect(masks.silhouette[id]).toHaveLength(684)
    }

    const metrics = first.baselineMetrics!
    expect(metrics.scope.targetIds).toEqual(['panel', 'assembly', 'empty'])
    expect(metrics.targets.panel.kind).toBe('part')
    expect(metrics.targets.panel.memberPartIds).toEqual(['panel'])
    expect(metrics.targets.assembly.kind).toBe('group')
    expect(metrics.targets.assembly.memberPartIds).toEqual(['panel'])
    expect(metrics.targets.assembly.counts).toEqual(metrics.targets.panel.counts)
    expect(metrics.scene.counts.partCount).toBe(4)
    expect(metrics.scene.counts.faceCount).toBe(18)
    expect(metrics.scene.counts.mappedFaceCount).toBe(1)
    expect(metrics.scene.counts.normalMappedFaceCount).toBe(1)
    expect(metrics.scene.counts.paintableFaceCount).toBe(1)
    // Panel box: 6 faces, scaled 1 x 1 x 0.25 -> total area 2*(1*1 + 1*.25 + 1*.25)=3.
    expect(metrics.targets.panel.surface.measuredArea).toBeCloseTo(3, 6)
    expect(metrics.targets.panel.surface.mappedArea).toBeGreaterThan(0)
    expect(metrics.targets.panel.surface.mappedAreaFraction).toBeGreaterThan(0)
    expect(metrics.targets.panel.surface.mappedAreaFraction).toBeLessThan(1)
    expect(metrics.targets.panel.surface.normalMappedArea).toBe(
      metrics.targets.panel.surface.mappedArea,
    )
    expect(metrics.targets.panel.surface.normalMappedAreaFraction).toBe(
      metrics.targets.panel.surface.mappedAreaFraction,
    )
    expect(metrics.targets.panel.surface.unmeasuredReason).toBeNull()

    // Empty target: explicit unmeasured fraction, never a zero claim.
    expect(metrics.targets.empty.memberPartIds).toEqual(['empty'])
    expect(metrics.targets.empty.surface.measuredArea).toBe(0)
    expect(metrics.targets.empty.surface.mappedAreaFraction).toBeNull()
    expect(metrics.targets.empty.surface.normalMappedAreaFraction).toBeNull()
    expect(metrics.targets.empty.surface.unmeasuredReason).toBe('no-faces')
  })

  it('rejects visiblePixelMasks with contact sheets and parses the flag', () => {
    expect(parseSceneRenderRequest({
      baseRevision: 0,
      width: 64,
      height: 64,
      visiblePixelMasks: true,
    }).visiblePixelMasks).toBe(true)
    expect(() => parseSceneRenderRequest({
      baseRevision: 0,
      visiblePixelMasks: true,
      views: [{ view: 'front' }],
    })).toThrow(/visiblePixelMasks/)
    expect(() => parseSceneRenderRequest({
      baseRevision: 0,
      visiblePixelMasks: true,
      frames: [0],
    })).toThrow(/visiblePixelMasks/)
  })

  it('renders scene-only masks when no targets are requested', async () => {
    stubCanvas()
    const result = await renderScenePng(
      baselineDocument(),
      0,
      parseSceneRenderRequest({
        baseRevision: 0,
        width: 32,
        height: 32,
        cameraId: 'front-camera',
        visiblePixelMasks: true,
      }),
      renderOptions(),
    )
    expect(result.visiblePixels!.masks!.scene.length).toBeGreaterThan(0)
    expect(result.visiblePixels!.masks!.visible).toEqual({})
    expect(result.baselineMetrics!.scope.targetIds).toEqual([])
    expect(result.baselineMetrics!.scope.surface.unmeasuredReason).toBe('no-targets')
  })

  it('keeps surviving target masks fixed when a removed id is reported missing', async () => {
    stubCanvas()
    const document = baselineDocument()
    const session = new EditorSession(document)
    const api = createLiveEditorApi({
      session,
      renderOptions: renderOptions(),
    })
    const baseline = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      cameraId: 'front-camera',
      visiblePixelTargets: ['panel', 'cover', 'empty'],
      visiblePixelMasks: true,
    })
    expect(baseline.ok).toBe(true)
    if (!baseline.ok) throw new Error(baseline.message)
    const storedCamera = {
      viewMatrix: [...baseline.viewMatrix],
      projectionMatrix: [...baseline.projectionMatrix],
      pivot: { ...baseline.rasterPivot! },
      angleDegrees: baseline.rasterAngleDegrees!,
      renderHeadingDegrees: baseline.renderHeadingDegrees,
      rasterProjection: baseline.rasterProjection,
      framing: baseline.framing as unknown as Record<string, unknown>,
      cameraId: 'front-camera',
      expectedFixedCamera: baseline.fixedCamera as unknown as Record<string, unknown>,
      tolerateMissingTargets: true,
    }
    const withoutCover = {
      ...document,
      parts: document.parts.filter((part) => part.id !== 'cover'),
    }
    const removed = await renderScenePng(
      withoutCover,
      0,
      parseSceneRenderRequest({
        baseRevision: 0,
        width: 64,
        height: 64,
        visiblePixelTargets: ['panel', 'cover', 'empty'],
        visiblePixelMasks: true,
        storedCamera,
      }),
      renderOptions(),
    )
    expect(removed.ok).toBe(true)
    if (!removed.ok) throw new Error('removed target comparison failed')
    expect(removed.missingVisiblePixelTargets).toEqual(['cover'])
    expect(removed.baselineMetrics!.scope.targetIds).toEqual(['panel', 'empty'])
    expect(Object.keys(removed.baselineMetrics!.targets)).toEqual(['panel', 'empty'])
    expect(removed.visiblePixels!.masks!.visible.cover).toBeUndefined()
    expect(removed.visiblePixels!.masks!.visible.panel).toBe(
      baseline.visiblePixels!.masks!.visible.panel,
    )
    expect(removed.visiblePixels!.masks!.silhouette.panel).toBe(
      baseline.visiblePixels!.masks!.silhouette.panel,
    )
    // Incomplete empty target stays explicit unmeasured rather than a zero fraction.
    expect(removed.baselineMetrics!.targets.empty.surface.unmeasuredReason).toBe('no-faces')
    expect(removed.baselineMetrics!.targets.empty.surface.mappedAreaFraction).toBeNull()
    expect(removed.viewMatrix).toEqual(baseline.viewMatrix)
    expect(removed.projectionMatrix).toEqual(baseline.projectionMatrix)
    expect(session.revision).toBe(0)
    expect(session.document).toBe(document)
  })
})
