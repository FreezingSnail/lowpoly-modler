import { afterEach, describe, expect, it, vi } from 'vitest'
import { decode } from 'fast-png'
import * as THREE from 'three'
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
  parseSceneRenderRequest,
  renderScenePng,
} from './sceneRender'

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
  readonly objectNames = new Set<string>()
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
    scene.traverse((object) => {
      this.objectNames.add(object.name)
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
          break
        }
      }
    })
    this.grainFrames.push(grainFrame)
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
    ]
    for (const value of cases) {
      expect(() => parseSceneRenderRequest(value), JSON.stringify(value)).toThrow(
        SceneRenderError,
      )
    }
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
