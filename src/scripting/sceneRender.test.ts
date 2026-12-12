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
