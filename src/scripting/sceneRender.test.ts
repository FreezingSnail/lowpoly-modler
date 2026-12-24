import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { decode } from 'fast-png'
import * as THREE from 'three'
import modelingExamples from '../../src-tauri/crates/modler-mcp/fixtures/modeling-examples.json'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi } from './liveEditorApi'
import {
  createPart,
  createProject,
  type Mesh,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import type { AnimationClip } from '../editor/animationTypes'
import { createBoxMesh } from '../editor/primitives'
import {
  DEFAULT_SCENE_RENDER_HEIGHT,
  DEFAULT_SCENE_RENDER_TILT_DEGREES,
  DEFAULT_SCENE_RENDER_WIDTH,
  DEFAULT_SCENE_RENDER_YAW_DEGREES,
  MAX_SCENE_RENDER_DIMENSION,
  MIN_SCENE_RENDER_DIMENSION,
  SceneRenderError,
  bytesToBase64,
  collectAppearanceLighting,
  collectCinematicToneSummary,
  collectLocalFogSummary,
  collectSeededParticlesSummary,
  collectContactAOSummary,
  collectOrderedFogSummary,
  computeShotPlan,
  parseSceneRenderRequest,
  renderScenePng,
} from './sceneRender'
import {
  LIGHT_PROPERTY_REGISTRY,
  evaluateClipLightRig,
} from '../editor/lightEvaluation'
import {
  resolvePropertyTracks,
  samplePropertyTracks,
} from '../editor/propertyLanes'
import {
  createCinematicPropertyRegistry,
  mergeCinematicToneOverlay,
  resolveCinematicTone,
} from '../viewport/cinematicTone'
import {
  MERGED_FOG_CINEMATIC_PROPERTY_REGISTRY,
  mergeOrderedFogOverlay,
  resolveOrderedFog,
} from '../viewport/orderedFog'
import {
  MERGED_LOCAL_FOG_PROPERTY_REGISTRY,
  mergeLocalFogOverlay,
  resolveLocalFogPlan,
} from '../viewport/localFogVolumes'
import {
  MERGED_SEEDED_PARTICLE_PROPERTY_REGISTRY,
  mergeSeededParticleOverlay,
  resolveSeededParticlePlan,
} from '../viewport/seededParticles'
import {
  MERGED_CONTACT_AO_PROPERTY_REGISTRY,
  mergeContactAOOverlay,
  resolveContactAO,
} from '../viewport/contactAO'
import { validateAnimationClips } from '../editor/animationClipValidation'
import type { PropertyLane } from '../editor/animationTypes'

class FrameRenderer {
  readonly pixelRatios: number[] = []
  readonly sizes: Array<[number, number, boolean | undefined]> = []
  readonly worldScales: Array<[number, number, number]> = []
  readonly grainFrames: Array<{
    valid: number
    logicalHeight: number
    projectionScale: number
    orthographic: number
    directionSpaceCamera: number
    grainProfileActive: number
    ditherEnabled: number
  } | null> = []
  readonly cinematicFrames: Array<{
    active: number
    exposure: number
    bands: number
    anchor: number
    screenHeight: number
    blackPoint: number
  } | null> = []
  readonly fogFrames: Array<{
    active: number
    density: number
    screenHeight: number
    pixelRatio: number
    time: number
  } | null> = []
  readonly localFogFrames: Array<{
    active: number
    count: number
    density: number
    screenHeight: number
    pixelRatio: number
    time: number
    maxSamples: number
    levels: number
  } | null> = []
  readonly objectNames = new Set<string>()
  readonly partIds = new Set<string>()
  angleDegrees = 0
  signature = 0
  disposed = false
  contextLost = false
  outputColorSpace = ''

  setPixelRatio(ratio: number): void {
    this.pixelRatios.push(ratio)
  }

  setSize(width: number, height: number, updateStyle?: boolean): void {
    this.sizes.push([width, height, updateStyle])
  }

  setClearColor(): void {}

  setRenderTarget(): void {}

  clear(): void {}

  render(scene: THREE.Scene): void {
    scene.updateMatrixWorld(true)
    // D04: record the shared grain-frame uniforms live at render time, and
    // every object name, so helper/guide leakage is observable.
    let grainFrame: (typeof this.grainFrames)[number] = null
    let cinematicFrame: (typeof this.cinematicFrames)[number] = null
    let fogFrame: (typeof this.fogFrames)[number] = null
    let localFogFrame: (typeof this.localFogFrames)[number] = null
    scene.traverse((object) => {
      this.objectNames.add(object.name)
      if (object instanceof THREE.Mesh && object.userData.partId !== undefined) {
        this.partIds.add(object.userData.partId as string)
      }
      if (grainFrame !== null || !(object instanceof THREE.Mesh)) return
      const materials = Array.isArray(object.material)
        ? object.material
        : [object.material]
      for (const candidate of materials) {
        const uniforms = (candidate as THREE.ShaderMaterial).uniforms
        if (uniforms?.uGrainFrameValid !== undefined) {
          grainFrame = {
            valid: uniforms.uGrainFrameValid.value as number,
            logicalHeight: uniforms.uGrainLogicalHeight.value as number,
            projectionScale: uniforms.uGrainProjectionScale.value as number,
            orthographic: uniforms.uGrainOrthographic.value as number,
            directionSpaceCamera: uniforms.uDirectionSpaceCamera.value as number,
            grainProfileActive: uniforms.uGrainProfileActive.value as number,
            ditherEnabled: uniforms.uDitherEnabled.value as number,
          }
          if (uniforms.uCinematicActive !== undefined) {
            cinematicFrame = {
              active: uniforms.uCinematicActive.value as number,
              exposure: uniforms.uCinematicExposure.value as number,
              bands: uniforms.uCinematicBands.value as number,
              anchor: uniforms.uCinematicAnchor.value as number,
              screenHeight: uniforms.uCinematicScreenHeight.value as number,
              blackPoint: uniforms.uCinematicBlackPoint.value as number,
            }
          }
          if (uniforms.uOrderedFogActive !== undefined) {
            fogFrame = {
              active: uniforms.uOrderedFogActive.value as number,
              density: uniforms.uOrderedFogParamsA.value.x as number,
              screenHeight: uniforms.uOrderedFogScreenHeight.value as number,
              pixelRatio: uniforms.uOrderedFogPixelRatio.value as number,
              time: uniforms.uOrderedFogTime.value as number,
            }
          }
          if (uniforms.uLocalFogActive !== undefined) {
            localFogFrame = {
              active: uniforms.uLocalFogActive.value as number,
              count: uniforms.uLocalFogCount.value as number,
              density: uniforms.uLocalFogCenterDensity.value[0].w as number,
              screenHeight: uniforms.uLocalFogScreenHeight.value as number,
              pixelRatio: uniforms.uLocalFogPixelRatio.value as number,
              time: uniforms.uLocalFogTime.value as number,
              maxSamples: uniforms.uLocalFogParamsA.value.x as number,
              levels: uniforms.uLocalFogParamsA.value.z as number,
            }
          }
          break
        }
      }
    })
    this.grainFrames.push(grainFrame)
    this.cinematicFrames.push(cinematicFrame)
    this.fogFrames.push(fogFrame)
    this.localFogFrames.push(localFogFrame)
    const pivot = scene.getObjectByName('TurntablePivot')
    this.angleDegrees = THREE.MathUtils.radToDeg(pivot?.rotation.y ?? 0)
    let signature = 0
    scene.traverse((object) => {
      if (object instanceof THREE.Mesh) {
        if (object.userData.partId !== undefined) {
          const scale = new THREE.Vector3()
          object.matrixWorld.decompose(
            new THREE.Vector3(),
            new THREE.Quaternion(),
            scale,
          )
          this.worldScales.push([scale.x, scale.y, scale.z])
          signature =
            (signature * 31 + Math.round(scale.x * 100) + Math.round(scale.y * 100)) %
            251
        }
        const materials = Array.isArray(object.material)
          ? object.material
          : [object.material]
        for (const candidate of materials) {
          const material = candidate as THREE.ShaderMaterial
          const color = material.uniforms?.uColor?.value as
            | THREE.Color
            | undefined
          signature =
            (signature * 31 + Math.round((color?.r ?? 0) * 255)) % 251
          const texture = material.uniforms?.uMap?.value as
            | THREE.DataTexture
            | undefined
          const data = (texture?.image as { data?: Uint8Array } | undefined)
            ?.data
          if (data !== undefined) {
            for (let index = 0; index < data.length; index += 1) {
              signature = (signature * 31 + data[index]) % 251
            }
          }
        }
      }
    })
    this.signature = signature
  }

  readRenderTargetPixels(
    _target: unknown,
    _x: number,
    _y: number,
    width: number,
    height: number,
    out: Uint8Array,
  ): void {
    const angle = Math.round(this.angleDegrees) % 256
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const offset = pixel * 4
      out[offset] = angle
      out[offset + 1] = this.signature
      out[offset + 2] = (pixel * 7) % 256
      out[offset + 3] = 255
    }
  }

  dispose(): void {
    this.disposed = true
  }

  forceContextLoss(): void {
    this.contextLost = true
  }
}

function stubCanvas(): void {
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') {
        throw new Error(`unexpected element "${tag}"`)
      }
      return {}
    },
  })
}

function mappedDocument(paintByte: number): ProjectDocument {
  const box = createBoxMesh({ idPrefix: 'box' })
  const first = box.faces[0]
  const mesh: Mesh = {
    vertices: box.vertices,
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
      ...box.faces.slice(1),
    ],
  }
  const texture: TextureRecord = {
    id: 'texture-paint',
    ownerPartId: 'part-box',
    width: 2,
    height: 2,
    pixels: new Uint8Array([
      paintByte, 10, 20, 255,
      30, 40, 50, 255,
      60, 70, 80, 255,
      90, 100, 110, 255,
    ]),
  }
  return createProject({
    parts: [createPart({ id: 'part-box', name: 'Box', mesh })],
    textures: [texture],
  })
}

const options = {
  rendererFactory: () => new FrameRenderer() as unknown as THREE.WebGLRenderer,
}

function animatedDocument(): ProjectDocument {
  const base = mappedDocument(12)
  const part = base.parts[0]
  const clip: AnimationClip = {
    id: 'clip-flame',
    name: 'Flame flicker',
    endFrame: 10,
    loop: true,
    tracks: [
      {
        nodeId: part.id,
        keys: [
          {
            frame: 0,
            position: { ...part.position },
            rotation: { ...part.rotation },
            scale: { x: 1, y: 1, z: 1 },
          },
          {
            frame: 10,
            position: { ...part.position },
            rotation: { ...part.rotation },
            scale: { x: 2, y: 2, z: 2 },
          },
        ],
      },
    ],
  }
  return { ...base, clips: [clip] }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('parseSceneRenderRequest', () => {
  it('fills documented defaults and normalizes a pinned request', () => {
    expect(parseSceneRenderRequest({ baseRevision: 9 })).toEqual({
      baseRevision: 9,
      width: DEFAULT_SCENE_RENDER_WIDTH,
      height: DEFAULT_SCENE_RENDER_HEIGHT,
      yawDegrees: DEFAULT_SCENE_RENDER_YAW_DEGREES,
      tiltDegrees: DEFAULT_SCENE_RENDER_TILT_DEGREES,
      padding: 0,
      zoom: 1,
    })
    expect(
      parseSceneRenderRequest({
        baseRevision: 3,
        width: MIN_SCENE_RENDER_DIMENSION,
        height: MAX_SCENE_RENDER_DIMENSION,
        yawDegrees: -90,
        tiltDegrees: 12.5,
        clipId: 'clip-flame',
        frame: 7,
      }),
    ).toEqual({
      baseRevision: 3,
      width: MIN_SCENE_RENDER_DIMENSION,
      height: MAX_SCENE_RENDER_DIMENSION,
      yawDegrees: -90,
      tiltDegrees: 12.5,
      padding: 0,
      zoom: 1,
      clipId: 'clip-flame',
      frame: 7,
    })
  })

  it('rejects unknown fields, unsafe revisions, bounds and non-finite angles', () => {
    const cases: unknown[] = [
      {},
      { baseRevision: -1 },
      { baseRevision: 1.5 },
      { baseRevision: Number.MAX_SAFE_INTEGER + 1 },
      { baseRevision: 1, width: 15 },
      { baseRevision: 1, height: 1025 },
      { baseRevision: 1, width: 32.5 },
      { baseRevision: 1, yawDegrees: Number.POSITIVE_INFINITY },
      { baseRevision: 1, tiltDegrees: Number.NaN },
      { baseRevision: 1, extra: true },
      { baseRevision: 1, width: '32' },
      { baseRevision: 1, clipId: 'clip-flame' },
      { baseRevision: 1, clipId: '', frame: 4 },
      { baseRevision: 1, clipId: '   ', frame: 4 },
      { baseRevision: 1, clipId: 'clip-flame', frame: -1 },
      { baseRevision: 1, clipId: 'clip-flame', frame: 4.5 },
      { baseRevision: 1, clipId: 'clip-flame', frame: '4' },
      { baseRevision: 1, cells: [{ view: 'front', frame: 4 }] },
    ]
    for (const value of cases) {
      expect(() => parseSceneRenderRequest(value), JSON.stringify(value)).toThrow(
        SceneRenderError,
      )
    }
  })

  it('caps opt-in thumbnails at 320px while preserving aspect ratio', () => {
    expect(parseSceneRenderRequest({ baseRevision: 1, width: 800, height: 400, thumbnail: true }))
      .toMatchObject({ width: 320, height: 160, thumbnail: true, padding: 0.08 })
    expect(parseSceneRenderRequest({ baseRevision: 1, width: 200, height: 100, thumbnail: true }))
      .toMatchObject({ width: 200, height: 100, thumbnail: true })
    expect(() => parseSceneRenderRequest({ baseRevision: 1, thumbnail: true, views: [{ view: 'front' }] }))
      .toThrow(/thumbnail is incompatible with views and frames sheets/)
    expect(parseSceneRenderRequest({ baseRevision: 1, thumbnail: true, padding: 0.2 }))
      .toMatchObject({ padding: 0.2 })
    expect(parseSceneRenderRequest({
      baseRevision: 1,
      thumbnail: true,
      targetPartIds: ['part-a'],
      targetGroupIds: ['group-a'],
    })).toMatchObject({
      width: 320,
      height: 320,
      padding: 0.08,
      targetPartIds: ['part-a'],
      targetGroupIds: ['group-a'],
    })
    expect(parseSceneRenderRequest({
      baseRevision: 1,
      thumbnail: true,
      width: 1024,
      height: 512,
      cameraId: 'saved-camera',
    })).toMatchObject({ width: 320, height: 160, padding: 0, cameraId: 'saved-camera' })
    expect(() => parseSceneRenderRequest({
      baseRevision: 1,
      thumbnail: true,
      width: 1024,
      height: 16,
    })).toThrow(/thumbnail would produce 320x5, below the 16px minimum dimension/)
  })
})

describe('renderScenePng', () => {
  it('encodes a decodable PNG at the requested size', async () => {
    stubCanvas()
    const renderer = new FrameRenderer()
    const result = await renderScenePng(
      mappedDocument(12),
      4,
      {
        baseRevision: 4,
        width: 32,
        height: 24,
        yawDegrees: 0,
        tiltDegrees: -20,
      },
      { rendererFactory: () => renderer as unknown as THREE.WebGLRenderer },
    )

    expect(result.ok).toBe(true)
    expect(result.revision).toBe(4)
    expect(result.width).toBe(32)
    expect(result.height).toBe(24)
    const png = decode(Uint8Array.from(Buffer.from(result.png, 'base64')))
    expect([png.width, png.height]).toEqual([32, 24])
    expect(renderer.disposed).toBe(true)
    expect(renderer.contextLost).toBe(true)
  })

  it('changes pixels for a different view angle', async () => {
    stubCanvas()
    const document = mappedDocument(12)
    const request = {
      baseRevision: 1,
      width: 16,
      height: 16,
      yawDegrees: 0,
      tiltDegrees: -20,
    }
    const front = await renderScenePng(document, 1, request, options)
    const threeQuarter = await renderScenePng(
      document,
      1,
      { ...request, yawDegrees: 45 },
      options,
    )
    expect(threeQuarter.png).not.toEqual(front.png)
  })

  it('changes pixels when committed paint changes', async () => {
    stubCanvas()
    const request = {
      baseRevision: 1,
      width: 16,
      height: 16,
      yawDegrees: 0,
      tiltDegrees: -20,
    }
    const before = await renderScenePng(mappedDocument(12), 1, request, options)
    const after = await renderScenePng(mappedDocument(200), 1, request, options)
    expect(after.png).not.toEqual(before.png)
  })

  it('renders the keyed texture variant at the requested clip frame', async () => {
    stubCanvas()
    const base = mappedDocument(12)
    const variant = { ...base.textures[0], id: 'texture-variant', pixels: new Uint8Array([
      220, 210, 20, 255, 30, 40, 50, 255, 60, 70, 80, 255, 90, 100, 110, 255,
    ]) }
    const clip = { id: 'clip-keyed', name: 'Keyed', endFrame: 2, loop: false, tracks: [], textureKeys: [
      { textureId: 'texture-paint', variantId: 'texture-variant', frame: 1 },
    ] }
    const document = { ...base, textures: [...base.textures, variant], clips: [clip] }
    const request = { baseRevision: 1, width: 16, height: 16, yawDegrees: 0, tiltDegrees: -20, clipId: clip.id }
    const before = await renderScenePng(document, 1, { ...request, frame: 0 }, options)
    const keyed = await renderScenePng(document, 1, { ...request, frame: 1 }, options)
    expect(keyed.png).not.toEqual(before.png)
    expect(document.textures[0].pixels[0]).toBe(12)
  })

  it('keeps the rest pose when clipId and frame are omitted', async () => {
    stubCanvas()
    const renderer = new FrameRenderer()
    const result = await renderScenePng(
      animatedDocument(),
      1,
      {
        baseRevision: 1,
        width: 16,
        height: 16,
        yawDegrees: 0,
        tiltDegrees: -20,
      },
      { rendererFactory: () => renderer as unknown as THREE.WebGLRenderer },
    )

    expect(result.ok).toBe(true)
    const scale = renderer.worldScales.at(-1)
    expect(scale?.[0]).toBeCloseTo(1)
    expect(scale?.[1]).toBeCloseTo(1)
    expect(scale?.[2]).toBeCloseTo(1)
  })

  it('samples a committed clip frame including keyed scale', async () => {
    stubCanvas()
    const document = animatedDocument()
    const request = {
      baseRevision: 1,
      width: 16,
      height: 16,
      yawDegrees: 0,
      tiltDegrees: -20,
    }
    const rest = await renderScenePng(document, 1, request, options)

    const renderer = new FrameRenderer()
    const scaled = await renderScenePng(
      document,
      1,
      { ...request, clipId: 'clip-flame', frame: 10 },
      { rendererFactory: () => renderer as unknown as THREE.WebGLRenderer },
    )

    expect(scaled.png).not.toEqual(rest.png)
    const scale = renderer.worldScales.at(-1)
    expect(scale?.[0]).toBeCloseTo(2)
    expect(scale?.[1]).toBeCloseTo(2)
    expect(scale?.[2]).toBeCloseTo(2)
  })

  it('rejects unknown clips and out-of-range frames as invalid arguments', async () => {
    stubCanvas()
    const request = {
      baseRevision: 1,
      width: 16,
      height: 16,
      yawDegrees: 0,
      tiltDegrees: -20,
    }
    await expect(
      renderScenePng(
        animatedDocument(),
        1,
        { ...request, clipId: 'clip-missing', frame: 0 },
        options,
      ),
    ).rejects.toMatchObject({ code: 'invalid-arguments' })
    await expect(
      renderScenePng(
        animatedDocument(),
        1,
        { ...request, clipId: 'clip-flame', frame: 11 },
        options,
      ),
    ).rejects.toMatchObject({ code: 'invalid-arguments' })
  })

  it('reports an empty committed scene before allocating WebGL', async () => {
    stubCanvas()
    await expect(
      renderScenePng(
        createProject(),
        1,
        {
          baseRevision: 1,
          width: 16,
          height: 16,
          yawDegrees: 0,
          tiltDegrees: -20,
        },
        options,
      ),
    ).rejects.toMatchObject({ code: 'empty-scene' })
  })

  it('maps renderer failures to a stable render-failed error', async () => {
    stubCanvas()
    const renderer = new FrameRenderer()
    renderer.render = () => {
      throw new Error('WebGL unavailable /secret/path')
    }
    await expect(
      renderScenePng(
        mappedDocument(12),
        1,
        {
          baseRevision: 1,
          width: 16,
          height: 16,
          yawDegrees: 0,
          tiltDegrees: -20,
        },
        { rendererFactory: () => renderer as unknown as THREE.WebGLRenderer },
      ),
    ).rejects.toMatchObject({ code: 'render-failed' })
  })
})

describe('saved shading frame parity (D04)', () => {
  function grainLockedDocument(): ProjectDocument {
    return {
      ...mappedDocument(12),
      presentation: {
        ditheredLighting: true,
        grain: { cellPx: 2, strength: 0.65, bands: 4 },
        directional: {
          color: [255, 244, 230],
          intensity: 0.9,
          direction: { x: 0.3, y: 0.6, z: 0.8 },
        },
        directionSpace: 'camera',
      },
    }
  }

  function capturingFactory() {
    const renderers: FrameRenderer[] = []
    return {
      renderers,
      factory: () => {
        const renderer = new FrameRenderer()
        renderers.push(renderer)
        return renderer as unknown as THREE.WebGLRenderer
      },
    }
  }

  it('legacy orthographic path pushes raster camera + cell height', async () => {
    stubCanvas()
    const capture = capturingFactory()
    const result = await renderScenePng(
      grainLockedDocument(),
      1,
      {
        baseRevision: 1,
        width: 32,
        height: 24,
        yawDegrees: 0,
        tiltDegrees: -20,
      },
      { rendererFactory: capture.factory },
    )

    expect(result.rasterProjection).toBe('orthographic')
    const frame = capture.renderers[0].grainFrames[0]!
    expect(frame.valid).toBe(1)
    expect(frame.logicalHeight).toBe(24)
    expect(frame.orthographic).toBe(1)
    expect(frame.projectionScale).toBeCloseTo(
      Math.abs(result.projectionMatrix[5]),
      12,
    )
    expect(frame.directionSpaceCamera).toBe(1)
    expect(frame.grainProfileActive).toBe(1)
    // Editor guides/helpers never enter the capture scene.
    expect(capture.renderers[0].objectNames.has('GridHelper')).toBe(false)
    expect(capture.renderers[0].objectNames.has('SocketGuides')).toBe(false)
    expect(capture.renderers[0].objectNames.has('DocumentOutlines')).toBe(false)
    expect(capture.renderers[0].objectNames.has('DocumentScene')).toBe(true)
  })

  it('physical perspective path pushes the fitted perspective camera frame', async () => {
    stubCanvas()
    const capture = capturingFactory()
    const result = await renderScenePng(
      grainLockedDocument(),
      1,
      parseSceneRenderRequest({
        baseRevision: 1,
        width: 32,
        height: 24,
        cameraMode: 'physical',
        yawDegrees: 45,
        tiltDegrees: -20,
      }),
      { rendererFactory: capture.factory },
    )

    expect(result.rasterProjection).toBe('perspective')
    expect(result.camera?.mode).toBe('physical')
    const frame = capture.renderers[0].grainFrames[0]!
    expect(frame.valid).toBe(1)
    expect(frame.logicalHeight).toBe(24)
    expect(frame.orthographic).toBe(0)
    expect(frame.projectionScale).toBeCloseTo(
      Math.abs(result.projectionMatrix[5]),
      12,
    )
    expect(frame.directionSpaceCamera).toBe(1)
  })

  it('explicit fixed perspective and orthographic cameras push their own frames', async () => {
    stubCanvas()
    const perspective = capturingFactory()
    const perspResult = await renderScenePng(
      grainLockedDocument(),
      1,
      parseSceneRenderRequest({
        baseRevision: 1,
        width: 32,
        height: 24,
        camera: {
          position: { x: 0, y: 0, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 40,
        },
      }),
      { rendererFactory: perspective.factory },
    )
    expect(perspResult.rasterProjection).toBe('perspective')
    const perspFrame = perspective.renderers[0].grainFrames[0]!
    expect(perspFrame.valid).toBe(1)
    expect(perspFrame.logicalHeight).toBe(24)
    expect(perspFrame.orthographic).toBe(0)
    expect(perspFrame.projectionScale).toBeCloseTo(
      1 / Math.tan(THREE.MathUtils.degToRad(20)),
      12,
    )

    const ortho = capturingFactory()
    const orthoResult = await renderScenePng(
      grainLockedDocument(),
      1,
      parseSceneRenderRequest({
        baseRevision: 1,
        width: 32,
        height: 24,
        camera: {
          position: { x: 0, y: 0, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'orthographic',
          orthoHeight: 4,
        },
      }),
      { rendererFactory: ortho.factory },
    )
    expect(orthoResult.rasterProjection).toBe('orthographic')
    const orthoFrame = ortho.renderers[0].grainFrames[0]!
    expect(orthoFrame.valid).toBe(1)
    expect(orthoFrame.logicalHeight).toBe(24)
    expect(orthoFrame.orthographic).toBe(1)
    expect(orthoFrame.projectionScale).toBeCloseTo(0.5, 12)
  })

  it('explicit render toggles win over saved presentation', async () => {
    stubCanvas()
    const savedOffRequests = {
      baseRevision: 1,
      width: 16,
      height: 16,
      yawDegrees: 0,
      tiltDegrees: -20,
    }
    // Saved on (+grain+lock): explicit false turns shading off.
    const offCapture = capturingFactory()
    const off = await renderScenePng(
      grainLockedDocument(),
      1,
      { ...savedOffRequests, ditheredLighting: false },
      { rendererFactory: offCapture.factory },
    )
    expect(off.ditheredLighting).toBe(false)
    expect(offCapture.renderers[0].grainFrames[0]!.ditherEnabled).toBe(0)
    // Frame state itself is independent of the toggle.
    expect(offCapture.renderers[0].grainFrames[0]!.valid).toBe(1)

    // Saved off: omitted request keeps saved off; explicit true turns on.
    const savedOff: ProjectDocument = {
      ...mappedDocument(12),
      presentation: { ditheredLighting: false },
    }
    const kept = await renderScenePng(savedOff, 1, savedOffRequests, options)
    expect(kept.ditheredLighting).toBe(false)
    const onCapture = capturingFactory()
    const on = await renderScenePng(
      savedOff,
      1,
      { ...savedOffRequests, ditheredLighting: true },
      { rendererFactory: onCapture.factory },
    )
    expect(on.ditheredLighting).toBe(true)
    expect(onCapture.renderers[0].grainFrames[0]!.ditherEnabled).toBe(1)

    // Outline follows the same explicit > saved > default precedence.
    const outlined: ProjectDocument = {
      ...mappedDocument(12),
      presentation: { outlines: true },
    }
    expect((await renderScenePng(outlined, 1, savedOffRequests, options)).outline).toBe(true)
    expect(
      (await renderScenePng(outlined, 1, { ...savedOffRequests, outline: false }, options)).outline,
    ).toBe(false)
    expect(
      (await renderScenePng(mappedDocument(12), 1, { ...savedOffRequests, outline: true }, options)).outline,
    ).toBe(true)
  })

  it('contact-sheet layout does not change a cell frame or pixels', async () => {
    stubCanvas()
    const document = grainLockedDocument()
    const cell = { width: 32, height: 24 }
    const singleCapture = capturingFactory()
    const single = await renderScenePng(
      document,
      1,
      parseSceneRenderRequest({
        baseRevision: 1,
        ...cell,
        view: 'front',
      }),
      { rendererFactory: singleCapture.factory },
    )

    const sheetCapture = capturingFactory()
    const sheet = await renderScenePng(
      document,
      1,
      parseSceneRenderRequest({
        baseRevision: 1,
        ...cell,
        views: [{ view: 'front' }, { view: 'right' }],
        columns: 2,
      }),
      { rendererFactory: sheetCapture.factory },
    )
    expect(sheet.cells).toHaveLength(2)
    expect([sheet.width, sheet.height]).toEqual([64, 24])
    // Every cell pushed the CELL height (24), never the composite height.
    for (const renderer of sheetCapture.renderers) {
      expect(renderer.grainFrames[0]!.valid).toBe(1)
      expect(renderer.grainFrames[0]!.logicalHeight).toBe(24)
    }
    // Front cell pixels are byte-identical to the single front render and
    // to the same cell under a 1-column layout.
    const singlePixels = decode(Uint8Array.from(Buffer.from(single.png, 'base64')))
    const sheetPixels = decode(Uint8Array.from(Buffer.from(sheet.png, 'base64')))
    const cellBytes = (image: ReturnType<typeof decode>, x: number, y: number) => {
      const out = new Uint8Array(cell.width * cell.height * 4)
      for (let row = 0; row < cell.height; row += 1) {
        const start = ((y + row) * image.width + x) * 4
        out.set(image.data.subarray(start, start + cell.width * 4), row * cell.width * 4)
      }
      return out
    }
    expect(cellBytes(sheetPixels, 0, 0)).toEqual(
      Uint8Array.from(singlePixels.data),
    )

    const columnCapture = capturingFactory()
    const columnSheet = await renderScenePng(
      document,
      1,
      parseSceneRenderRequest({
        baseRevision: 1,
        ...cell,
        views: [{ view: 'front' }, { view: 'right' }],
        columns: 1,
      }),
      { rendererFactory: columnCapture.factory },
    )
    const columnPixels = decode(
      Uint8Array.from(Buffer.from(columnSheet.png, 'base64')),
    )
    expect(cellBytes(columnPixels, 0, 0)).toEqual(
      Uint8Array.from(singlePixels.data),
    )
    for (const renderer of columnCapture.renderers) {
      expect(renderer.grainFrames[0]!.logicalHeight).toBe(24)
    }
  })

  it('clip frame-sheet cells push the cell height under the locked camera', async () => {
    stubCanvas()
    const document: ProjectDocument = {
      ...animatedDocument(),
      presentation: grainLockedDocument().presentation,
    }
    const capture = capturingFactory()
    const result = await renderScenePng(
      document,
      1,
      parseSceneRenderRequest({
        baseRevision: 1,
        width: 32,
        height: 24,
        clipId: 'clip-flame',
        frames: [0, 10],
        columns: 2,
      }),
      { rendererFactory: capture.factory },
    )

    expect(result.cells).toHaveLength(2)
    expect(result.cells!.map((cell) => cell.frame)).toEqual([0, 10])
    expect(capture.renderers).toHaveLength(2)
    for (const renderer of capture.renderers) {
      expect(renderer.grainFrames[0]!.valid).toBe(1)
      expect(renderer.grainFrames[0]!.logicalHeight).toBe(24)
    }
    // Locked camera: identical matrices in every cell.
    expect(result.cells![1].viewMatrix).toEqual(result.cells![0].viewMatrix)
    expect(result.cells![1].projectionMatrix).toEqual(
      result.cells![0].projectionMatrix,
    )
  })

  it('ID-mask visible-pixel counts are independent of grain/lock shading', async () => {
    stubCanvas()
    const request = {
      baseRevision: 1,
      width: 64,
      height: 64,
      yawDegrees: 0,
      tiltDegrees: -20,
      visiblePixelTargets: ['part-box'],
    }
    const plain = await renderScenePng(mappedDocument(12), 1, request, options)
    const shadedCapture = capturingFactory()
    const shaded = await renderScenePng(
      grainLockedDocument(),
      1,
      request,
      { rendererFactory: shadedCapture.factory },
    )

    expect(plain.visiblePixels).toBeDefined()
    expect(shaded.visiblePixels).toBeDefined()
    expect(shaded.visiblePixels!.counts).toEqual(plain.visiblePixels!.counts)
    expect(shaded.visiblePixels!.silhouettes).toEqual(
      plain.visiblePixels!.silhouettes,
    )
    expect(shaded.visiblePixels!.counts['part-box']).toBeGreaterThan(0)
    // ...while the shaded render itself carried a valid grain frame.
    expect(shadedCapture.renderers[0].grainFrames[0]!.valid).toBe(1)
    expect(shadedCapture.renderers[0].grainFrames[0]!.logicalHeight).toBe(64)
  })
})

describe('previewBatch add-mesh (G05)', () => {
  const SHELL_BATCH = {
    dslVersion: 1,
    baseRevision: 0,
    commands: [{
      type: 'add-mesh',
      name: 'Example shell panel',
      position: { x: 0, y: 0, z: 0 },
      vertices: [[0, 0, 0], [2, 0, 0], [2, 1, 0], [0, 1, 0]],
      faces: [
        { indices: [0, 1, 2], baseColor: [112, 128, 144, 255] },
        { indices: [0, 2, 3], baseColor: [200, 90, 60, 255] },
      ],
    }],
  }

  function setup(document: ProjectDocument = createProject()) {
    stubCanvas()
    const session = new EditorSession(document)
    const selection = { partIds: [] as string[], groupIds: [] as string[], faceIds: [] as string[] }
    const renderer = new FrameRenderer()
    const api = createLiveEditorApi({
      session,
      getSelection: () => selection,
      renderOptions: {
        rendererFactory: () => renderer as unknown as THREE.WebGLRenderer,
      },
    })
    return { session, selection, renderer, api }
  }

  const changesOf = (api: ReturnType<typeof createLiveEditorApi>) =>
    api.inspectDetails({ kind: 'changes', sinceRevision: 0 }) as unknown as {
      totals?: unknown
      createdPartIds?: unknown
      nextCursor?: unknown
    }

  it('draws a raw indexed panel in preview without touching session, journal or selection', async () => {
    const doc = createProject()
    const { session, selection, renderer, api } = setup(doc)
    const journalBefore = JSON.stringify(changesOf(api))

    // Committed scene is empty; only the preview candidate has geometry.
    const preview = await api.renderScene({
      baseRevision: 0, width: 64, height: 64, previewBatch: SHELL_BATCH,
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    // Current preview digest for this batch (generation 0, revision 0).
    expect(preview.previewDigest).toBe(
      '685972511afd32c1c841eaf9e7600ca754939b2433a73344ebdd953a7c83c838',
    )
    expect(renderer.partIds.has('part-mesh-r0-0')).toBe(true)
    const pngHash = createHash('sha256')
      .update(Buffer.from(preview.png, 'base64')).digest('hex')
    console.log(`demo G05 preview: digest=${preview.previewDigest} pngSha256=${pngHash}`)

    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
    expect(session.generation).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(selection).toEqual({ partIds: [], groupIds: [], faceIds: [] })
    expect(JSON.stringify(changesOf(api))).toBe(journalBefore)
    expect(doc.parts).toHaveLength(0)
  })

  it('commits with the matching digest, rejects mismatch, and undoes once', async () => {
    const doc = createProject()
    const { session, api } = setup(doc)
    const preview = await api.renderScene({
      baseRevision: 0, width: 64, height: 64, previewBatch: SHELL_BATCH,
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    const digest = preview.previewDigest!

    const tampered = {
      ...SHELL_BATCH,
      commands: [{
        ...SHELL_BATCH.commands[0],
        faces: [
          { indices: [0, 1, 2], baseColor: [1, 2, 3, 255] },
          { indices: [0, 2, 3], baseColor: [200, 90, 60, 255] },
        ],
      }],
    }
    const mismatch = api.execute({ ...tampered, previewDigest: digest })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
    )
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)

    const committed = api.execute({ ...SHELL_BATCH, previewDigest: digest })
    expect(committed).toMatchObject({ ok: true, revision: 1 })
    if (committed.ok) expect(committed.affected.partIds).toContain('part-mesh-r0-0')

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(doc)
    expect(session.canUndo).toBe(false)
  })

  it('rejects stale and busy previews before planning, leaving state untouched', async () => {
    const doc = createProject()
    const { session, renderer, api } = setup(doc)

    const stale = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: { ...SHELL_BATCH, baseRevision: 99 },
    })
    expect(stale).toMatchObject({ ok: false, code: 'stale-revision' })

    session.begin()
    const busy = await api.renderScene({
      baseRevision: 0, width: 64, height: 64, previewBatch: SHELL_BATCH,
    })
    expect(busy).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!busy.ok) expect(busy.message).toContain('busy')
    session.cancel()

    expect(renderer.partIds.size).toBe(0)
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rejects mixed batches by index, runs supported weld-parts candidates and discards failures', async () => {
    const doc = createProject()
    const { session, renderer, api } = setup(doc)
    const journalBefore = JSON.stringify(changesOf(api))

    const mixed = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: {
        dslVersion: 1, baseRevision: 0,
        commands: [
          SHELL_BATCH.commands[0],
          { type: 'delete-clip', clipId: 'clip-none' },
        ],
      },
    })
    expect(mixed).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!mixed.ok) expect(mixed.message).toContain('commands[1].type')

    const weld = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: {
        dslVersion: 1, baseRevision: 0,
        commands: [
          SHELL_BATCH.commands[0],
          {
            type: 'weld-parts',
            partIds: ['part-mesh-r0-0', 'part-other'],
            destinationId: 'part-mesh-r0-0',
          },
        ],
      },
    })
    expect(weld).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!weld.ok) {
      // 4m0.9 connects weld-parts to the async preview planner: the invalid
      // part is reported by the shared planner at its indexed path.
      expect(weld.message).toContain('commands[1].partIds[1]')
      expect(weld.message).toContain('unknown part')
    }

    // Planner failure after a valid add-mesh: candidate discarded wholesale.
    const failing = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: {
        dslVersion: 1, baseRevision: 0,
        commands: [
          SHELL_BATCH.commands[0],
          {
            type: 'transform-part', partId: 'part-missing',
            position: { x: 1, y: 0, z: 0 },
          },
        ],
      },
    })
    expect(failing.ok).toBe(false)
    if (!failing.ok) expect(failing.message).toContain('commands[1].partId')

    expect(renderer.partIds.size).toBe(0)
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(JSON.stringify(changesOf(api))).toBe(journalBefore)
  })

  it('demo: offline example previews, applies, pages part-topology face loops, undoes once', async () => {
    const registry = modelingExamples as unknown as {
      examples: Array<{ name: string; commands: unknown[] }>
    }
    const example = registry.examples.find((entry) => entry.name === 'indexed-shell-panel')
    expect(example).toBeDefined()
    const batch = {
      dslVersion: 1, baseRevision: 0, commands: example!.commands,
    }
    const doc = createProject()
    const { session, renderer, api } = setup(doc)

    const preview = await api.renderScene({
      baseRevision: 0, width: 64, height: 64, previewBatch: batch,
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(renderer.partIds.has('part-mesh-r0-0')).toBe(true)
    expect(session.document).toBe(doc)

    const committed = api.execute({ ...batch, previewDigest: preview.previewDigest })
    expect(committed).toMatchObject({ ok: true, revision: 1 })

    const page = (
      element: 'vertices' | 'edges' | 'faces',
      cursor?: { revision: number; offset: number },
    ) => api.inspectDetails({
      kind: 'part-topology', partId: 'part-mesh-r0-0', element, ...(cursor ? { cursor } : {}),
    }) as unknown as {
      items: Array<Record<string, unknown>>
      nextCursor: { revision: number; offset: number } | null
    }
    const collect = (element: 'vertices' | 'edges' | 'faces') => {
      const items: Array<Record<string, unknown>> = []
      let cursor: { revision: number; offset: number } | undefined
      for (;;) {
        const result = page(element, cursor)
        items.push(...result.items)
        if (result.nextCursor === null) return items
        cursor = result.nextCursor
      }
    }
    const faces = collect('faces')
    expect(faces.map((face) => face.vertexIds)).toEqual([
      ['part-mesh-r0-0-v0', 'part-mesh-r0-0-v1', 'part-mesh-r0-0-v2'],
      ['part-mesh-r0-0-v0', 'part-mesh-r0-0-v2', 'part-mesh-r0-0-v3'],
    ])
    expect(faces.map((face) => face.faceId)).toEqual([
      'part-mesh-r0-0-f0', 'part-mesh-r0-0-f1',
    ])
    const edges = collect('edges')
    const shared = edges.filter((edge) =>
      JSON.stringify(edge.vertexIds) === JSON.stringify(['part-mesh-r0-0-v0', 'part-mesh-r0-0-v2'])
      || JSON.stringify(edge.vertexIds) === JSON.stringify(['part-mesh-r0-0-v2', 'part-mesh-r0-0-v0']))
    expect(shared).toHaveLength(1)
    expect(shared[0].faceIds).toEqual(expect.arrayContaining([
      'part-mesh-r0-0-f0', 'part-mesh-r0-0-f1',
    ]))
    expect(collect('vertices')).toHaveLength(4)
    console.log(
      `demo G05 topology: faces=${JSON.stringify(faces.map((f) => f.vertexIds))}`
      + ` sharedEdge=${JSON.stringify(shared[0].vertexIds)}`,
    )

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(doc)
    expect(session.canUndo).toBe(false)
  })
})

describe('bytesToBase64', () => {
  it('matches the platform encoder and handles chunk boundaries', () => {
    const bytes = new Uint8Array(0x8001)
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = index % 256
    }
    const expected = Buffer.from(bytes).toString('base64')
    expect(bytesToBase64(bytes)).toBe(expected)
  })
})

describe('shot-plan render metadata and cancellation (FL8.16)', () => {
  it('keeps legacy static view entries unchanged while accepting framed cells', () => {
    const legacy = parseSceneRenderRequest({
      baseRevision: 1,
      views: [{ view: 'front' }, { cameraId: 'camera-main' }],
    })
    expect(legacy.views).toEqual([
      { view: 'front' },
      { cameraId: 'camera-main' },
    ])
    expect(legacy).not.toHaveProperty('repeat')
    expect(legacy).not.toHaveProperty('fps')
    const framed = parseSceneRenderRequest({
      baseRevision: 1,
      clipId: 'clip-a',
      views: [
        { view: 'front', frame: 0 },
        { cameraId: 'camera-main', frame: 4, clipId: 'clip-b', animated: true },
      ],
      repeat: true,
      fps: 12,
      paletteBudget: 'low',
      dither: true,
    })
    expect(framed.views).toEqual([
      { view: 'front', frame: 0 },
      {
        cameraId: 'camera-main',
        clipId: 'clip-b',
        frame: 4,
        animated: true,
      },
    ])
    expect(framed).toMatchObject({
      clipId: 'clip-a',
      repeat: true,
      fps: 12,
      paletteBudget: 'low',
      dither: true,
    })
  })

  it('validates scheduled output settings before allocation and reports the shared clock', async () => {
    stubCanvas()
    const doc = animatedDocument()
    const before = JSON.stringify(doc)
    const result = await renderScenePng(
      doc,
      1,
      parseSceneRenderRequest({
        baseRevision: 1,
        width: 32,
        height: 32,
        clipId: 'clip-flame',
        views: [{ view: 'front', frame: 0 }, { view: 'left', frame: 5 }],
        repeat: true,
        fps: 12,
        speed: 0.5,
        paletteBudget: 'low',
        dither: true,
      }),
      options,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.sourceFrames).toEqual([0, 5])
    expect(result.gate).toEqual({ width: 32, height: 32 })
    expect(result.sheet).toEqual({ width: 64, height: 32, columns: 2, rows: 1 })
    expect(result.settings).toMatchObject({
      clipId: 'clip-flame',
      width: 32,
      height: 32,
      speed: 0.5,
      fps: 12,
      frameStep: 2,
      paletteBudget: 'low',
      dither: true,
      frameCount: 5,
    })
    expect(result.timing?.durationSeconds).toBe(0.83)
    expect(result.timing?.sampleFrames).toEqual([0, 2, 4, 6, 8])
    expect(result.coverage).toMatchObject({
      plannedSampleCount: 5,
      sampledCellCount: 2,
      matchedCellCount: 1,
      unmatchedCellIndices: [1],
      coveredUniqueFrames: [0],
      unsampledSampleCount: 4,
      complete: false,
    })
    expect(JSON.stringify(doc)).toBe(before)
  })

  it('rejects invalid output clock settings before rendering', async () => {
    stubCanvas()
    const doc = animatedDocument()
    const before = JSON.stringify(doc)
    for (const bad of [
      { fps: 5 },
      { frameStep: 2, fps: 24 },
      { speed: 9 },
      { startFrame: 8, endFrame: 4 },
      { background: [0, 0, 0] as [number, number, number], alphaPolicy: 'binary' },
    ]) {
      await expect(renderScenePng(
        doc,
        1,
        parseSceneRenderRequest({
          baseRevision: 1,
          width: 16,
          height: 16,
          clipId: 'clip-flame',
          frame: 0,
          ...bad,
        }),
        options,
      )).rejects.toMatchObject({ code: 'invalid-arguments' })
    }
    expect(JSON.stringify(doc)).toBe(before)
  })

  it('reports cancellation before/during rendering without mutating the document', async () => {
    stubCanvas()
    const doc = animatedDocument()
    const before = JSON.stringify(doc)
    const controller = new AbortController()
    controller.abort()
    await expect(renderScenePng(
      doc,
      1,
      parseSceneRenderRequest({
        baseRevision: 1,
        width: 16,
        height: 16,
        views: [{ view: 'front' }, { view: 'back' }],
      }),
      { ...options, signal: controller.signal },
    )).rejects.toMatchObject({ code: 'cancelled' })
    expect(JSON.stringify(doc)).toBe(before)
  })

  it('does not count another clip as covering the top-level plan clip', async () => {
    stubCanvas()
    const doc = animatedDocument()
    const clip = doc.clips[0]
    const otherClip: AnimationClip = {
      ...clip,
      id: 'clip-other',
      name: 'Other flicker',
    }
    const twoClipDoc: ProjectDocument = { ...doc, clips: [clip, otherClip] }
    const before = JSON.stringify(twoClipDoc)
    const request = parseSceneRenderRequest({
      baseRevision: 1,
      width: 32,
      height: 32,
      clipId: 'clip-flame',
      views: [
        { view: 'front', frame: 0, clipId: 'clip-other' },
        { view: 'left', frame: 5 },
      ],
    })
    const expectedCoverage = {
      matchedCellCount: 1,
      unmatchedCellIndices: [0],
      mismatchedClipCellIndices: [0],
      restCellIndices: [],
      coveredUniqueFrames: [5],
      coveredSampleCount: 1,
      complete: false,
    }
    const planned = computeShotPlan(twoClipDoc, request)
    expect(planned.cells.map((cell) => cell.clipId)).toEqual([
      'clip-other',
      'clip-flame',
    ])
    expect(planned.coverage).toMatchObject(expectedCoverage)
    expect(planned.coverage.unsampledUniqueFrames).toContain(0)
    expect(planned.coverage.caveat).toContain('mismatched-clip')

    const rendered = await renderScenePng(twoClipDoc, 1, request, options)
    expect(rendered.ok).toBe(true)
    if (!rendered.ok) return
    expect(rendered.coverage).toMatchObject(expectedCoverage)
    expect(rendered.coverage?.caveat).toBe(planned.coverage.caveat)
    expect(JSON.stringify(twoClipDoc)).toBe(before)
  })
})

describe('cinematic tone inspection and rig wiring (R05 wiring)', () => {
  const effective = {
    background: undefined,
    ditheredLighting: true,
    antialias: true,
    outline: false,
    glow: false,
  } as const

  function tonedDocument(): ProjectDocument {
    return {
      ...mappedDocument(12),
      presentation: {
        cinematicTone: {
          blackPoint: 0.05,
          shadowFloor: 0.02,
          exposure: 2.5,
          shoulder: 0.6,
          bands: 5,
          strength: 0.75,
          cellPx: 3,
          restCellSize: 0.25,
          anchor: 'screen',
          localCoupling: 'legacy',
        },
      },
    }
  }

  it('appearance lighting reports null tone for legacy and resolved tone when authored', () => {
    expect(
      collectAppearanceLighting(mappedDocument(12), effective).cinematicTone,
    ).toBeNull()
    expect(collectCinematicToneSummary(undefined)).toBeNull()

    const summary = collectAppearanceLighting(
      tonedDocument(),
      effective,
    ).cinematicTone
    expect(summary).toEqual({
      active: true,
      blackPoint: 0.05,
      shadowFloor: 0.02,
      exposure: 2.5,
      shoulder: 0.6,
      bands: 5,
      strength: 0.75,
      cellPx: 3,
      restCellSize: 0.25,
      anchor: 'screen',
      localCoupling: 'legacy',
    })
    // Bounded: exactly the active flag plus the ten resolved fields.
    expect(Object.keys(summary!)).toHaveLength(11)
  })

  it('disabled records report authored bounds with active=false; wild values clamp', () => {
    expect(
      collectCinematicToneSummary({ enabled: false, exposure: 3, bands: 4 }),
    ).toMatchObject({ active: false, exposure: 3, bands: 4 })
    expect(
      collectCinematicToneSummary({
        exposure: 999,
        bands: 100,
        blackPoint: 5,
      } as never),
    ).toMatchObject({ active: true, exposure: 32, bands: 32, blackPoint: 0.999 })
    // An empty authored record resolves to library defaults, active.
    expect(collectCinematicToneSummary({})).toMatchObject({
      active: true,
      exposure: 1,
      bands: 8,
      anchor: 'rest',
      localCoupling: 'independent',
    })
  })

  it('headless render carries the persisted tone and logical screen height into the rig', async () => {
    stubCanvas()
    const renderers: FrameRenderer[] = []
    const factory = () => {
      const renderer = new FrameRenderer()
      renderers.push(renderer)
      return renderer as unknown as THREE.WebGLRenderer
    }
    await renderScenePng(
      tonedDocument(),
      1,
      { baseRevision: 1, width: 32, height: 24, yawDegrees: 0, tiltDegrees: -20 },
      { rendererFactory: factory },
    )
    const frame = renderers[0].cinematicFrames[0]!
    expect(frame).not.toBeNull()
    expect(frame.active).toBe(1)
    expect(frame.exposure).toBe(2.5)
    expect(frame.bands).toBe(5)
    expect(frame.anchor).toBe(1)
    expect(frame.blackPoint).toBe(0.05)
    // Logical output-cell height (24), pushed alongside the grain frame.
    expect(frame.screenHeight).toBe(24)

    // Legacy document: branch inactive, uniforms at library defaults.
    const legacyRenderers: FrameRenderer[] = []
    await renderScenePng(
      mappedDocument(12),
      1,
      { baseRevision: 1, width: 32, height: 24, yawDegrees: 0, tiltDegrees: -20 },
      {
        rendererFactory: () => {
          const renderer = new FrameRenderer()
          legacyRenderers.push(renderer)
          return renderer as unknown as THREE.WebGLRenderer
        },
      },
    )
    const legacyFrame = legacyRenderers[0].cinematicFrames[0]!
    expect(legacyFrame.active).toBe(0)
    expect(legacyFrame.exposure).toBe(1)
    expect(legacyFrame.screenHeight).toBe(24)
  })

  it('R02 exposure and R05 cinematicExposure stay distinct under the composed registry', () => {
    const merged = createCinematicPropertyRegistry(LIGHT_PROPERTY_REGISTRY)
    const lane = (
      property: string,
      keys: PropertyLane['keys'],
    ): PropertyLane =>
      ({ targetKind: 'project', targetId: 'project', property, keys }) as PropertyLane
    const document = createProject({
      presentation: { cinematicTone: { exposure: 0.5, bands: 4 } },
    })
    const clip = {
      id: 'clip-cine',
      name: 'Cine',
      endFrame: 48,
      tracks: [],
      propertyTracks: [
        lane('exposure', [{ frame: 0, value: 3 }]),
        lane('cinematicExposure', [{ frame: 0, value: 2 }]),
        lane('cinematicEnabled', [{ frame: 0, value: true }]),
      ],
    } as never

    // R02 evaluation is untouched: its sampled `exposure` lives only in
    // the snapshot globals and never folds into the persisted tone.
    const rig = evaluateClipLightRig(document, clip, 0, { registry: merged })
    expect(rig.globals.exposure).toBe(3)
    expect(rig.globals.presentation?.cinematicTone).toEqual({
      exposure: 0.5,
      bands: 4,
    })

    // The R05 lane merges onto the authored record instead.
    const overlay = samplePropertyTracks(
      resolvePropertyTracks(document, clip, { registry: merged }),
      0,
    )
    const mergedTone = mergeCinematicToneOverlay(
      document.presentation?.cinematicTone,
      overlay,
    )!
    expect(mergedTone).toMatchObject({ enabled: true, exposure: 2, bands: 4 })
    expect(resolveCinematicTone(mergedTone)?.exposure).toBe(2)
    // Authored record itself is never mutated by sampling.
    expect(document.presentation?.cinematicTone).toEqual({
      exposure: 0.5,
      bands: 4,
    })
  })
})

describe('renderScenePng property lanes (M03)', () => {
  it('applies sampled material/visibility lanes to the capture and reports them without mutating the base', async () => {
    stubCanvas()
    const base = mappedDocument(12)
    const boxB = createBoxMesh({ idPrefix: 'box-b' })
    const partB = createPart({
      id: 'part-b',
      name: 'Second',
      mesh: boxB,
      transform: {
        position: { x: 3, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
    })
    const firstFace = base.parts[0].mesh.faces[0]
    const parts = [
      {
        ...base.parts[0],
        mesh: {
          ...base.parts[0].mesh,
          faces: [{ ...firstFace, materialId: 'mat-eye' }, ...base.parts[0].mesh.faces.slice(1)],
        },
      },
      partB,
    ]
    const clip: AnimationClip = {
      id: 'clip-wake',
      name: 'Wake',
      endFrame: 24,
      loop: false,
      tracks: [],
      propertyTracks: [
        {
          targetKind: 'material',
          targetId: 'mat-eye',
          property: 'emissiveStrength',
          keys: [{ frame: 0, value: 0 }, { frame: 24, value: 2 }],
        },
        {
          targetKind: 'node',
          targetId: 'part-box',
          property: 'visible',
          keys: [{ frame: 0, value: true }, { frame: 12, value: false }],
        },
      ],
    }
    const document: ProjectDocument = {
      ...base,
      parts,
      materials: [{ id: 'mat-eye', name: 'Eye', color: [40, 30, 20, 255], emissiveStrength: 0 }],
      clips: [clip],
    }
    const request = {
      baseRevision: 1,
      width: 16,
      height: 16,
      yawDegrees: 0,
      tiltDegrees: -20,
      clipId: 'clip-wake',
    }
    const rest = await renderScenePng(document, 1, { ...request, frame: 0 }, options)
    expect(rest.ok).toBe(true)
    const restReport = (rest as unknown as { propertyOverlay?: { appliedCount: number; hiddenNodeIds: string[] } }).propertyOverlay
    expect(restReport).toMatchObject({ appliedCount: 2, hiddenNodeIds: [] })

    const hidden = await renderScenePng(document, 1, { ...request, frame: 12 }, options)
    expect(hidden.ok).toBe(true)
    const report = (hidden as unknown as {
      propertyOverlay?: { frame: number; appliedCount: number; hiddenNodeIds: string[]; unsupported: unknown[]; unconsumedLaneCount: number }
    }).propertyOverlay
    expect(report).toEqual({
      frame: 12,
      appliedCount: 2,
      hiddenNodeIds: ['part-box'],
      unsupported: [],
      unconsumedLaneCount: 0,
    })
    // Base document untouched by the render.
    expect(document.materials![0].emissiveStrength).toBe(0)
    expect(document.materials![0]).not.toHaveProperty('emissive')
  })

  it('composes ordered layers in captures: stepped layer hides the part (M06 repair)', async () => {
    stubCanvas()
    const base = mappedDocument(12)
    const layeredClip: AnimationClip = {
      id: 'clip-layered',
      name: 'Layered',
      endFrame: 24,
      loop: false,
      tracks: [
        {
          nodeId: 'part-box',
          keys: [
            { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
            { frame: 24, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
          ],
        },
      ],
      propertyTracks: [
        {
          targetKind: 'node',
          targetId: 'part-box',
          property: 'visible',
          keys: [{ frame: 0, value: true }, { frame: 24, value: true }],
        },
      ],
      layers: [
        {
          id: 'layer-hide',
          name: 'Hide',
          mode: 'override',
          weight: 1,
          propertyTracks: [
            {
              targetKind: 'node',
              targetId: 'part-box',
              property: 'visible',
              keys: [{ frame: 0, value: false }, { frame: 24, value: false }],
            },
          ],
        },
      ],
    }
    const partB = createPart({
      id: 'part-b',
      name: 'Second',
      mesh: createBoxMesh({ idPrefix: 'box-b2' }),
      transform: {
        position: { x: 3, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
    })
    const document: ProjectDocument = {
      ...base,
      parts: [base.parts[0], partB],
      clips: [layeredClip],
    }
    const request = {
      baseRevision: 1,
      width: 16,
      height: 16,
      yawDegrees: 0,
      tiltDegrees: -20,
      clipId: 'clip-layered',
      frame: 12,
    }
    const hidden = await renderScenePng(document, 1, request, options)
    expect(hidden.ok).toBe(true)
    const hiddenReport = (hidden as unknown as {
      propertyOverlay?: { hiddenNodeIds: string[] }
    }).propertyOverlay
    expect(hiddenReport?.hiddenNodeIds).toContain('part-box')

    // Muted layer: base stepped lane and pose show through unchanged.
    const mutedDocument: ProjectDocument = {
      ...base,
      parts: [base.parts[0], partB],
      clips: [
        {
          ...layeredClip,
          layers: layeredClip.layers!.map((layer) => ({ ...layer, muted: true })),
        },
      ],
    }
    const shown = await renderScenePng(mutedDocument, 1, request, options)
    const shownReport = (shown as unknown as {
      propertyOverlay?: { hiddenNodeIds: string[] }
    }).propertyOverlay
    expect(shownReport?.hiddenNodeIds).toEqual([])
    expect(shown.png).not.toEqual(hidden.png)
  })
})

describe('ordered fog inspection, rig wiring and lanes (R06 wiring)', () => {
  const effective = {
    background: undefined,
    ditheredLighting: true,
    antialias: true,
    outline: false,
    glow: false,
  } as const

  function foggedDocument(): ProjectDocument {
    return {
      ...mappedDocument(12),
      presentation: {
        orderedFog: {
          density: 0.06,
          heightDensity: 0.02,
          clearDistance: 2,
          farDistance: 40,
          levels: 4,
          orderedStrength: 0.9,
          cellPx: 2,
          tint: [128, 140, 160],
          scattering: 1.1,
        },
      },
    }
  }

  it('appearance lighting reports null fog for legacy and resolved fog when authored', () => {
    expect(
      collectAppearanceLighting(mappedDocument(12), effective).orderedFog,
    ).toBeNull()
    expect(collectOrderedFogSummary(undefined)).toBeNull()

    const summary = collectAppearanceLighting(
      foggedDocument(),
      effective,
    ).orderedFog
    expect(summary).toMatchObject({
      active: true,
      density: 0.06,
      heightDensity: 0.02,
      clearDistance: 2,
      farDistance: 40,
      levels: 4,
      orderedStrength: 0.9,
      cellPx: 2,
      scattering: 1.1,
      anchor: 'screen',
      alphaPolicy: 'preserve',
      backgroundPolicy: 'clear',
    })
    // Bounded: exactly the active flag plus the resolved fields.
    expect(Object.keys(summary!)).toHaveLength(19)
  })

  it('disabled records report authored bounds with active=false; wild values clamp', () => {
    expect(
      collectOrderedFogSummary({ enabled: false, density: 0.2, levels: 8 }),
    ).toMatchObject({ active: false, density: 0.2, levels: 8 })
    expect(
      collectOrderedFogSummary({
        density: 99,
        levels: 100,
        farDistance: 5,
        clearDistance: 10,
      } as never),
    ).toMatchObject({ density: 4, levels: 32 })
    expect(collectOrderedFogSummary({})).toMatchObject({
      active: true,
      density: 0.04,
      levels: 4,
      anchor: 'screen',
    })
  })

  it('headless render carries persisted fog and frame height into the rig (incl. orthographic capture)', async () => {
    stubCanvas()
    const renderers: FrameRenderer[] = []
    const factory = () => {
      const renderer = new FrameRenderer()
      renderers.push(renderer)
      return renderer as unknown as THREE.WebGLRenderer
    }
    await renderScenePng(
      foggedDocument(),
      1,
      { baseRevision: 1, width: 32, height: 24, yawDegrees: 0, tiltDegrees: -20 },
      { rendererFactory: factory },
    )
    const frame = renderers[0].fogFrames[0]!
    expect(frame).not.toBeNull()
    expect(frame.active).toBe(1)
    expect(frame.density).toBe(0.06)
    // Logical frame height (24), pushed via setLightingFrame — the
    // capture path, not a host clientHeight.
    expect(frame.screenHeight).toBe(24)
    // Captures force pixel ratio 1 (lighting-state default, no push needed).
    expect(frame.pixelRatio).toBe(1)
    // Default turntable capture is orthographic: fog stays active with
    // Euclidean camera-distance depth (documented limitation, evidence
    // 3.17); the grain frame records the ortho path explicitly.
    expect(renderers[0].grainFrames[0]?.orthographic).toBe(1)

    const legacyRenderers: FrameRenderer[] = []
    await renderScenePng(
      mappedDocument(12),
      1,
      { baseRevision: 1, width: 32, height: 24, yawDegrees: 0, tiltDegrees: -20 },
      {
        rendererFactory: () => {
          const renderer = new FrameRenderer()
          legacyRenderers.push(renderer)
          return renderer as unknown as THREE.WebGLRenderer
        },
      },
    )
    const legacyFrame = legacyRenderers[0].fogFrames[0]!
    expect(legacyFrame.active).toBe(0)
    expect(legacyFrame.screenHeight).toBe(24)
  })

  it('fog lanes merge through the overlay into the capture rig; base untouched', async () => {
    stubCanvas()
    const base = foggedDocument()
    const clip: AnimationClip = {
      id: 'clip-fog',
      name: 'Fog',
      endFrame: 24,
      loop: false,
      tracks: [],
      propertyTracks: [
        {
          targetKind: 'project',
          targetId: 'project',
          property: 'fogDensity',
          keys: [
            { frame: 0, value: 0.06 },
            { frame: 24, value: 0.5 },
          ],
        },
      ],
    }
    const document: ProjectDocument = { ...base, clips: [clip] }
    const renderers: FrameRenderer[] = []
    const result = await renderScenePng(
      document,
      1,
      {
        baseRevision: 1,
        width: 16,
        height: 16,
        yawDegrees: 0,
        tiltDegrees: -20,
        clipId: 'clip-fog',
        frame: 24,
      },
      {
        rendererFactory: () => {
          const renderer = new FrameRenderer()
          renderers.push(renderer)
          return renderer as unknown as THREE.WebGLRenderer
        },
      },
    )
    expect(result.ok).toBe(true)
    const frame = renderers[0].fogFrames[0]!
    expect(frame.active).toBe(1)
    expect(frame.density).toBeCloseTo(0.5, 12)
    const report = (
      result as unknown as {
        propertyOverlay?: {
          appliedCount: number
          unsupported: Array<{ property: string }>
          unconsumedLaneCount: number
        }
      }
    ).propertyOverlay
    expect(report?.appliedCount).toBe(1)
    expect(report?.unsupported).toEqual([])
    expect(report?.unconsumedLaneCount).toBe(0)
    // Authored record itself is never mutated by sampling.
    expect(document.presentation?.orderedFog?.density).toBe(0.06)
  })

  it('validation accepts fog lanes only under the merged registry (default stays built-in)', () => {
    const clips = [
      {
        id: 'clip-fog',
        name: 'Fog',
        endFrame: 24,
        loop: false,
        tracks: [],
        propertyTracks: [
          {
            targetKind: 'project',
            targetId: 'project',
            property: 'fogDensity',
            keys: [{ frame: 0, value: 0.2 }],
          },
        ],
      },
    ]
    const nodeIds = new Set<string>()
    const byDefault = validateAnimationClips(clips, nodeIds)
    expect(
      byDefault.some((issue) => issue.message.includes('unregistered property')),
    ).toBe(true)
    const merged = validateAnimationClips(clips, nodeIds, 'clips', [], [], undefined, MERGED_FOG_CINEMATIC_PROPERTY_REGISTRY)
    expect(merged).toEqual([])
  })

  it('merged fog overlay resolves through the rig like committed fog', () => {
    const overlay = {
      frame: 12,
      values: [
        {
          targetKind: 'project' as const,
          targetId: 'project',
          property: 'fogDensity',
          value: 0.3,
          overlayDestination: 'orderedFogDensity',
        },
        {
          targetKind: 'project' as const,
          targetId: 'project',
          property: 'fogEnabled',
          value: false,
          overlayDestination: 'orderedFogEnabled',
        },
      ],
    }
    const merged = mergeOrderedFogOverlay({ density: 0.06 }, overlay)!
    expect(resolveOrderedFog(merged)).toBeNull()
    const enabled = mergeOrderedFogOverlay({ density: 0.06 }, {
      frame: 12,
      values: overlay.values.slice(0, 1),
    })!
    expect(resolveOrderedFog(enabled)?.density).toBe(0.3)
  })
})

describe('local fog inspection, rig wiring and lanes (R07 wiring)', () => {
  const effective = {
    background: undefined,
    ditheredLighting: true,
    antialias: true,
    outline: false,
    glow: false,
  } as const

  function bankDocument(): ProjectDocument {
    return {
      ...mappedDocument(12),
      presentation: {
        localFogVolumes: {
          volumes: [
            {
              id: 'bank-1',
              kind: 'sphere',
              center: { x: 0, y: 0, z: 0 },
              radius: 3,
              density: 0.15,
              softness: 0.25,
              noiseAmount: 0,
            },
          ],
          maxSamplesPerRay: 6,
          levels: 5,
        },
      },
    }
  }

  it('appearance lighting reports null local fog for legacy and resolved fog when authored', () => {
    expect(
      collectAppearanceLighting(mappedDocument(12), effective).localFog,
    ).toBeNull()
    expect(collectLocalFogSummary(undefined)).toBeNull()

    const summary = collectAppearanceLighting(
      bankDocument(),
      effective,
    ).localFog
    expect(summary).toMatchObject({
      active: true,
      volumeCount: 1,
      maxVolumes: 4,
      maxSamplesPerRay: 6,
      tier: 'marched',
      levels: 5,
    })
    expect(summary!.volumes).toEqual([
      expect.objectContaining({
        id: 'bank-1',
        kind: 'sphere',
        density: 0.15,
        radius: 3,
      }),
    ])
  })

  it('disabled configs report authored bounds with active=false; wild values clamp', () => {
    expect(
      collectLocalFogSummary({
        enabled: false,
        volumes: [
          {
            id: 'bank-1',
            kind: 'sphere',
            center: { x: 0, y: 0, z: 0 },
            radius: 2,
            density: 0.3,
          },
        ],
      }),
    ).toMatchObject({ active: false, volumeCount: 1 })
    // Shaft-only configs without lamps drop at resolve → inactive.
    expect(
      collectLocalFogSummary({
        volumes: [{ id: 'shaft-1', kind: 'cone', lightId: 'beam' }],
      }),
    ).toMatchObject({ active: false, volumeCount: 0 })
  })

  it('headless render carries persisted local fog and frame height into the rig', async () => {
    stubCanvas()
    const renderers: FrameRenderer[] = []
    const factory = () => {
      const renderer = new FrameRenderer()
      renderers.push(renderer)
      return renderer as unknown as THREE.WebGLRenderer
    }
    await renderScenePng(
      bankDocument(),
      1,
      { baseRevision: 1, width: 32, height: 24, yawDegrees: 0, tiltDegrees: -20 },
      { rendererFactory: factory },
    )
    const frame = renderers[0].localFogFrames[0]!
    expect(frame).not.toBeNull()
    expect(frame.active).toBe(1)
    expect(frame.count).toBe(1)
    expect(frame.density).toBeCloseTo(0.15, 12)
    // Logical frame height (24) via setLightingFrame — capture path.
    expect(frame.screenHeight).toBe(24)
    expect(frame.pixelRatio).toBe(1)
    expect(frame.maxSamples).toBe(6)
    expect(frame.levels).toBe(5)

    const legacyRenderers: FrameRenderer[] = []
    await renderScenePng(
      mappedDocument(12),
      1,
      { baseRevision: 1, width: 32, height: 24, yawDegrees: 0, tiltDegrees: -20 },
      {
        rendererFactory: () => {
          const renderer = new FrameRenderer()
          legacyRenderers.push(renderer)
          return renderer as unknown as THREE.WebGLRenderer
        },
      },
    )
    const legacyFrame = legacyRenderers[0].localFogFrames[0]!
    expect(legacyFrame.active).toBe(0)
    expect(legacyFrame.count).toBe(0)
    expect(legacyFrame.screenHeight).toBe(24)
  })

  it('local-fog lanes merge through the overlay into the capture rig; unknown volumes report unsupported; base untouched', async () => {
    stubCanvas()
    const base = bankDocument()
    const clip: AnimationClip = {
      id: 'clip-bank',
      name: 'Bank',
      endFrame: 24,
      loop: false,
      tracks: [],
      propertyTracks: [
        {
          targetKind: 'vfx',
          targetId: 'bank-1',
          property: 'localFogDensity',
          keys: [
            { frame: 0, value: 0.15 },
            { frame: 24, value: 0.5 },
          ],
        },
        {
          targetKind: 'vfx',
          targetId: 'ghost',
          property: 'localFogEnabled',
          keys: [{ frame: 0, value: false }],
        },
        {
          targetKind: 'project',
          targetId: 'project',
          property: 'localFogMaxSamples',
          keys: [{ frame: 24, value: 3 }],
        },
      ],
    }
    const document: ProjectDocument = { ...base, clips: [clip] }
    const renderers: FrameRenderer[] = []
    const result = await renderScenePng(
      document,
      1,
      {
        baseRevision: 1,
        width: 16,
        height: 16,
        yawDegrees: 0,
        tiltDegrees: -20,
        clipId: 'clip-bank',
        frame: 24,
      },
      {
        rendererFactory: () => {
          const renderer = new FrameRenderer()
          renderers.push(renderer)
          return renderer as unknown as THREE.WebGLRenderer
        },
      },
    )
    expect(result.ok).toBe(true)
    const frame = renderers[0].localFogFrames[0]!
    expect(frame.active).toBe(1)
    expect(frame.density).toBeCloseTo(0.5, 12)
    expect(frame.maxSamples).toBe(3)
    const report = (
      result as unknown as {
        propertyOverlay?: {
          appliedCount: number
          unsupported: Array<{ property: string; reason: string }>
          unconsumedLaneCount: number
        }
      }
    ).propertyOverlay
    // Density + max-samples lanes applied; ghost volume lane reported.
    expect(report?.appliedCount).toBe(2)
    expect(report?.unsupported).toEqual([
      expect.objectContaining({
        property: 'localFogEnabled',
        reason: expect.stringContaining('unknown local fog volume "ghost"'),
      }),
    ])
    expect(report?.unconsumedLaneCount).toBe(0)
    expect(document.presentation?.localFogVolumes?.volumes![0]?.density).toBe(
      0.15,
    )
  })

  it('validation accepts local-fog lanes only under the merged registry (default and light stay built-in/light)', () => {
    const clips = [
      {
        id: 'clip-bank',
        name: 'Bank',
        endFrame: 24,
        loop: false,
        tracks: [],
        propertyTracks: [
          {
            targetKind: 'vfx',
            targetId: 'bank-1',
            property: 'localFogDensity',
            keys: [{ frame: 0, value: 0.2 }],
          },
          {
            targetKind: 'project',
            targetId: 'project',
            property: 'localFogTier',
            keys: [{ frame: 0, value: 'analytic' }],
          },
        ],
      },
    ]
    const nodeIds = new Set<string>()
    const byDefault = validateAnimationClips(clips, nodeIds)
    expect(
      byDefault.some((issue) => issue.message.includes('unregistered property')),
    ).toBe(true)
    const byLight = validateAnimationClips(
      clips,
      nodeIds,
      'clips',
      [],
      [],
      undefined,
      LIGHT_PROPERTY_REGISTRY,
    )
    expect(
      byLight.some((issue) => issue.message.includes('unregistered property')),
    ).toBe(true)
    const merged = validateAnimationClips(
      clips,
      nodeIds,
      'clips',
      [],
      [],
      undefined,
      MERGED_LOCAL_FOG_PROPERTY_REGISTRY,
    )
    expect(merged).toEqual([])
  })

  it('merged local-fog overlay resolves through the rig like committed fog', () => {
    const overlay = {
      frame: 12,
      values: [
        {
          targetKind: 'vfx' as const,
          targetId: 'bank-1',
          property: 'localFogDensity',
          value: 0.4,
          overlayDestination: 'localFogVolumeDensity',
        },
      ],
    }
    const merged = mergeLocalFogOverlay(
      {
        volumes: [
          {
            id: 'bank-1',
            kind: 'sphere',
            center: { x: 0, y: 0, z: 0 },
            radius: 2,
            density: 0.1,
          },
        ],
      },
      overlay,
    )!
    expect(resolveLocalFogPlan(merged).plan?.volumes[0]?.density).toBe(0.4)
  })
})

describe('seeded particles inspection and lanes (R10 wiring)', () => {
  const effective = {
    background: undefined,
    ditheredLighting: true,
    antialias: true,
    outline: false,
    glow: false,
  } as const

  function seededDocument(): ProjectDocument {
    return {
      ...mappedDocument(12),
      presentation: {
        seededParticles: {
          emitters: [
            { id: 'dust-1', preset: 'dust', spawnRate: 10, lifetimeSeconds: 2 },
          ],
          maxLiveParticles: 128,
        },
      },
    }
  }

  it('appearance lighting reports null/ resolved seeded particles; disabled stays diffable', () => {
    expect(collectAppearanceLighting(mappedDocument(12), effective).seededParticles).toBeNull()
    expect(collectSeededParticlesSummary(undefined)).toBeNull()
    const summary = collectAppearanceLighting(seededDocument(), effective).seededParticles
    expect(summary).toMatchObject({ active: true, emitterCount: 1, maxLiveParticles: 128, hardCap: 1024 })
    expect(
      collectSeededParticlesSummary({
        enabled: false,
        emitters: [{ id: 'dust-1', preset: 'dust' }],
      }),
    ).toMatchObject({ active: false, emitterCount: 1 })
  })

  it('seeded lanes merge through the overlay; unknown emitters report unsupported; base untouched', async () => {
    stubCanvas()
    const base = seededDocument()
    const clip: AnimationClip = {
      id: 'clip-dust',
      name: 'Dust',
      endFrame: 24,
      loop: false,
      tracks: [],
      propertyTracks: [
        {
          targetKind: 'vfx',
          targetId: 'dust-1',
          property: 'seededParticleSpawnRate',
          keys: [
            { frame: 0, value: 10 },
            { frame: 24, value: 42 },
          ],
        },
        {
          targetKind: 'vfx',
          targetId: 'ghost',
          property: 'seededParticleEnabled',
          keys: [{ frame: 0, value: false }],
        },
        {
          targetKind: 'project',
          targetId: 'project',
          property: 'seededParticlesMaxLive',
          keys: [{ frame: 24, value: 64 }],
        },
      ],
    }
    const document: ProjectDocument = { ...base, clips: [clip] }
    const renderers: FrameRenderer[] = []
    const result = await renderScenePng(
      document,
      1,
      {
        baseRevision: 1,
        width: 16,
        height: 16,
        yawDegrees: 0,
        tiltDegrees: -20,
        clipId: 'clip-dust',
        frame: 24,
      },
      {
        rendererFactory: () => {
          const renderer = new FrameRenderer()
          renderers.push(renderer)
          return renderer as unknown as THREE.WebGLRenderer
        },
      },
    )
    expect(result.ok).toBe(true)
    const report = (
      result as unknown as {
        propertyOverlay?: {
          appliedCount: number
          unsupported: Array<{ property: string; reason: string }>
          unconsumedLaneCount: number
        }
      }
    ).propertyOverlay
    expect(report?.appliedCount).toBe(2)
    expect(report?.unsupported).toEqual([
      expect.objectContaining({
        property: 'seededParticleEnabled',
        reason: expect.stringContaining('unknown seeded particle emitter "ghost"'),
      }),
    ])
    expect(report?.unconsumedLaneCount).toBe(0)
    expect(document.presentation?.seededParticles?.emitters?.[0]?.spawnRate).toBe(10)
    expect(document.presentation?.seededParticles?.maxLiveParticles).toBe(128)
  })

  it('validation accepts seeded lanes only under the merged seeded registry', () => {
    const clips = [
      {
        id: 'clip-dust',
        name: 'Dust',
        endFrame: 24,
        loop: false,
        tracks: [],
        propertyTracks: [
          {
            targetKind: 'vfx',
            targetId: 'dust-1',
            property: 'seededParticleSpawnRate',
            keys: [{ frame: 0, value: 20 }],
          },
          {
            targetKind: 'project',
            targetId: 'project',
            property: 'seededParticlesMaxLive',
            keys: [{ frame: 0, value: 64 }],
          },
        ],
      },
    ]
    const nodeIds = new Set<string>()
    expect(
      validateAnimationClips(clips, nodeIds).some((i) => i.message.includes('unregistered property')),
    ).toBe(true)
    expect(
      validateAnimationClips(clips, nodeIds, 'clips', [], [], undefined, MERGED_LOCAL_FOG_PROPERTY_REGISTRY).some((i) =>
        i.message.includes('unregistered property'),
      ),
    ).toBe(true)
    expect(
      validateAnimationClips(clips, nodeIds, 'clips', [], [], undefined, MERGED_SEEDED_PARTICLE_PROPERTY_REGISTRY),
    ).toEqual([])
  })

  it('merged seeded overlay resolves like committed particles', () => {
    const merged = mergeSeededParticleOverlay(
      { emitters: [{ id: 'dust-1', spawnRate: 10 }] },
      {
        frame: 12,
        values: [
          {
            targetKind: 'vfx' as const,
            targetId: 'dust-1',
            property: 'seededParticleSpawnRate',
            value: 33,
            overlayDestination: 'seededParticleEmitterSpawnRate',
          },
        ],
      },
    )!
    expect(resolveSeededParticlePlan(merged).plan?.emitters[0]?.spawnRate).toBe(33)
  })
})

describe('contact AO inspection and lanes (R09 wiring)', () => {
  const effective = {
    background: undefined,
    ditheredLighting: true,
    antialias: true,
    outline: false,
    glow: false,
  } as const

  function contactDocument(): ProjectDocument {
    return {
      ...mappedDocument(12),
      presentation: { contactAO: { radiusMeters: 0.25, ambientStrength: 0.8 } },
    }
  }

  it('appearance lighting reports null/resolved contact AO; disabled stays diffable', () => {
    expect(collectAppearanceLighting(mappedDocument(12), effective).contactAO).toBeNull()
    expect(collectContactAOSummary(undefined)).toBeNull()
    const summary = collectAppearanceLighting(contactDocument(), effective).contactAO
    expect(summary).toMatchObject({
      active: true,
      tier: 'contact-ao-half-res',
      radiusMeters: 0.25,
      ambientStrength: 0.8,
    })
    expect(collectContactAOSummary({ enabled: false, radiusMeters: 0.25 })).toMatchObject({
      active: false,
      radiusMeters: 0.25,
    })
  })

  it('contact lanes merge through the overlay; material lanes report unsupported; base untouched', async () => {
    stubCanvas()
    const base = contactDocument()
    const clip: AnimationClip = {
      id: 'clip-ao',
      name: 'AO',
      endFrame: 24,
      loop: false,
      tracks: [],
      propertyTracks: [
        {
          targetKind: 'project',
          targetId: 'project',
          property: 'contactAORadiusMeters',
          keys: [
            { frame: 0, value: 0.25 },
            { frame: 24, value: 0.9 },
          ],
        },
        {
          targetKind: 'material',
          targetId: 'mat-1',
          property: 'contactAOMaterialAmbientWeight',
          keys: [{ frame: 24, value: 0.5 }],
        },
      ],
    }
    const document: ProjectDocument = {
      ...base,
      materials: [{ id: 'mat-1', name: 'Mat', color: [40, 30, 20, 255], emissiveStrength: 0 }],
      clips: [clip],
    }
    const result = await renderScenePng(
      document,
      1,
      {
        baseRevision: 1,
        width: 16,
        height: 16,
        yawDegrees: 0,
        tiltDegrees: -20,
        clipId: 'clip-ao',
        frame: 24,
      },
      {
        rendererFactory: () =>
          new FrameRenderer() as unknown as THREE.WebGLRenderer,
      },
    )
    expect(result.ok).toBe(true)
    const report = (
      result as unknown as {
        propertyOverlay?: {
          appliedCount: number
          unsupported: Array<{ property: string; reason: string }>
          unconsumedLaneCount: number
        }
      }
    ).propertyOverlay
    expect(report?.appliedCount).toBe(1)
    expect(report?.unsupported).toEqual([
      expect.objectContaining({
        property: 'contactAOMaterialAmbientWeight',
        reason: expect.stringContaining('not consumed by captures yet'),
      }),
    ])
    expect(report?.unconsumedLaneCount).toBe(0)
    expect(document.presentation?.contactAO?.radiusMeters).toBe(0.25)
  })

  it('validation accepts contact lanes only under the merged contact registry', () => {
    const clips = [
      {
        id: 'clip-ao',
        name: 'AO',
        endFrame: 24,
        loop: false,
        tracks: [],
        propertyTracks: [
          {
            targetKind: 'project',
            targetId: 'project',
            property: 'contactAORadiusMeters',
            keys: [{ frame: 0, value: 0.5 }],
          },
        ],
      },
    ]
    const nodeIds = new Set<string>()
    expect(
      validateAnimationClips(clips, nodeIds).some((i) => i.message.includes('unregistered property')),
    ).toBe(true)
    expect(
      validateAnimationClips(clips, nodeIds, 'clips', [], [], undefined, MERGED_SEEDED_PARTICLE_PROPERTY_REGISTRY).some((i) =>
        i.message.includes('unregistered property'),
      ),
    ).toBe(true)
    expect(
      validateAnimationClips(clips, nodeIds, 'clips', [], [], undefined, MERGED_CONTACT_AO_PROPERTY_REGISTRY),
    ).toEqual([])
  })

  it('merged contact overlay resolves like committed contact AO', () => {
    const merged = mergeContactAOOverlay(
      { radiusMeters: 0.25 },
      {
        frame: 12,
        values: [
          {
            targetKind: 'project' as const,
            targetId: 'project',
            property: 'contactAORadiusMeters',
            value: 0.9,
            overlayDestination: 'contactAORadiusMeters',
          },
        ],
      },
    )!
    expect(resolveContactAO(merged).plan?.resolved.radiusMeters).toBeCloseTo(0.9, 12)
  })
})
