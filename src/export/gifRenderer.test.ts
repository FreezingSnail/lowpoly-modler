import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
  type TextureRecord,
  type Transform,
} from '../editor/document'
import type { AnimationClip } from '../editor/animationTypes'
import type { ClipFps } from '../editor/clipClock'
import { createBoxMesh } from '../editor/primitives'
import {
  clipPoseOverrides,
  resolveClipTracks,
  sampleClipPose,
} from '../editor/animationPose'
import { createPartWorldMatrix } from '../viewport/meshGeometry'
import { planGifExport } from './gifPlan'
import {
  MAX_GIF_ESTIMATE_SAMPLE_FRAMES,
  captureAnimationGifFrames,
  captureGifPreviewFrame,
  estimateAnimationGifBytes,
  exportAnimationGif,
  flipRgbaRowsInPlace,
  openGifCaptureSession,
  type GifCaptureSnapshot,
  type GifExportPhaseMetrics,
} from './gifRenderer'
import { InProcessGifEncoderWorker } from './gifEncoderWorker.testSupport'
import { flipRgbaRowsTopLeft } from './turntableRenderer'
import {
  planTurntableFraming,
  visiblePosedBounds,
} from './turntableFraming'
import { ViewportCamera } from '../viewport/cameraControls'
import {
  resolveShotSourceCamera,
  type ShotCameraPose,
  type ShotSource,
} from './shotResolution'

function transform(
  position: { x: number; y: number; z: number },
  scale: { x: number; y: number; z: number } = { x: 1, y: 1, z: 1 },
): Transform {
  return {
    ...createIdentityTransform(),
    position: { ...position },
    scale: { ...scale },
  }
}

function rotationY(degrees: number) {
  const half = (degrees * Math.PI) / 360
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }

function animatedFixture(): { document: ProjectDocument; clip: AnimationClip } {
  const carriage = createGroup({ id: 'group-carriage', name: 'Carriage' })
  const door = createPart({
    id: 'part-door',
    name: 'Door',
    parentGroupId: carriage.id,
    transform: transform({ x: 1, y: 0.5, z: 0 }),
    mesh: createBoxMesh({ idPrefix: 'door' }),
  })
  const fixed = createPart({
    id: 'part-fixed',
    name: 'Fixed',
    transform: transform({ x: -2, y: 0.5, z: 0 }),
    mesh: createBoxMesh({ idPrefix: 'fixed' }),
  })
  const hiddenPart = createPart({
    id: 'part-hidden',
    name: 'Hidden',
    transform: transform({ x: 0, y: 3, z: 0 }),
    mesh: createBoxMesh({ idPrefix: 'hidden' }),
  })

  const clip: AnimationClip = {
    id: 'clip-move',
    name: 'Move',
    endFrame: 8,
    loop: true,
    tracks: [
      {
        nodeId: carriage.id,
        keys: [
          {
            frame: 0,
            position: { x: 0, y: 0, z: 0 },
            rotation: IDENTITY,
            scale: { x: 1, y: 1, z: 1 },
          },
          {
            frame: 8,
            position: { x: 2, y: 0, z: 0 },
            rotation: IDENTITY,
            scale: { x: 1.5, y: 1, z: 1 },
          },
        ],
      },
      {
        nodeId: door.id,
        keys: [
          {
            frame: 0,
            position: { x: 1, y: 0.5, z: 0 },
            rotation: IDENTITY,
            scale: { x: 1, y: 1, z: 1 },
          },
          {
            frame: 8,
            position: { x: 1, y: 0.5, z: 0 },
            rotation: rotationY(90),
            scale: { x: 2, y: 1, z: 1 },
          },
        ],
      },
    ],
  }

  return {
    document: createProject({
      name: 'Animated',
      groups: [carriage],
      parts: [door, fixed, hiddenPart],
      clips: [clip],
    }),
    clip,
  }
}

class FakeRenderer {
  readonly sizes: Array<[number, number, boolean | undefined]> = []
  readonly projections: number[][] = []
  readonly viewMatrices: number[][] = []
  readonly cameraPositions: number[][] = []
  readonly cameraQuaternions: number[][] = []
  readonly partIdsByFrame: string[][] = []
  readonly localMatricesByFrame: Array<Map<string, number[]>> = []
  readonly grainFrames: Array<{
    valid: number
    logicalHeight: number
    projectionScale: number
    orthographic: number
    directionSpaceCamera: number
    grainProfileActive: number
  } | null> = []
  readonly fogFrames: Array<{
    active: number
    density: number
    screenHeight: number
    pixelRatio: number
    time: number
  } | null> = []
  readonly keyedPaintBytesByFrame: Array<number | null> = []
  readonly names = new Set<string>()
  disposed = false
  disposeCalls = 0
  contextLost = false
  onRender: (() => void) | null = null

  setPixelRatio(): void {}
  setSize(width: number, height: number, updateStyle?: boolean): void {
    this.sizes.push([width, height, updateStyle])
  }
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}

  render(scene: THREE.Scene, camera: THREE.Camera): void {
    camera.updateMatrixWorld(true)
    const partIds: string[] = []
    const matrices = new Map<string, number[]>()
    let keyedPaintByte: number | null = null
    scene.traverse((object) => {
      this.names.add(object.name)
      const partId = object.userData.partId
      if (typeof partId === 'string' && object instanceof THREE.Mesh) {
        partIds.push(partId)
        matrices.set(partId, [...object.matrix.elements])
        if (partId === 'part-door') {
          const materials = Array.isArray(object.material) ? object.material : [object.material]
          for (const material of materials) {
            const texture = (material as THREE.ShaderMaterial).uniforms?.uMap?.value
            if (texture instanceof THREE.Texture) {
              const pixels = (texture.image as { data?: Uint8Array }).data
              if (pixels !== undefined) keyedPaintByte = pixels[0]
            }
          }
        }
      }
    })
    this.partIdsByFrame.push(partIds.sort())
    this.localMatricesByFrame.push(matrices)
    this.keyedPaintBytesByFrame.push(keyedPaintByte)
    // D04: record the shared grain-frame uniforms live at render time.
    let grainFrame: (typeof this.grainFrames)[number] = null
    let fogFrame: (typeof this.fogFrames)[number] = null
    scene.traverse((object) => {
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
          break
        }
      }
    })
    this.grainFrames.push(grainFrame)
    this.fogFrames.push(fogFrame)
    this.projections.push([...camera.projectionMatrix.elements])
    this.viewMatrices.push([...camera.matrixWorldInverse.elements])
    this.cameraPositions.push(camera.position.toArray())
    this.cameraQuaternions.push(camera.quaternion.toArray())
    this.onRender?.()
  }

  readRenderTargetPixels(
    _target: unknown,
    _x: number,
    _y: number,
    width: number,
    height: number,
    buffer: Uint8Array,
  ): void {
    const rowBytes = width * 4
    for (let row = 0; row < height; row += 1) {
      for (let column = 0; column < width; column += 1) {
        const offset = row * rowBytes + column * 4
        buffer[offset] = 200
        buffer[offset + 1] = 100
        buffer[offset + 2] = 50
        buffer[offset + 3] = 255
      }
    }
  }

  dispose(): void {
    this.disposed = true
    this.disposeCalls += 1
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

function snapshotFor(
  document: ProjectDocument,
  clip: AnimationClip,
  hiddenPartIds: ReadonlySet<string> = new Set(['part-hidden']),
): GifCaptureSnapshot {
  return {
    document,
    clip,
    hiddenPartIds,
    headingDegrees: 30,
    tiltDegrees: -20,
    ditheredLighting: true,
    plan: planGifExport(document, clip.id, { size: 256 }, hiddenPartIds),
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('captureAnimationGifFrames', () => {
  it('updates keyed texture pixels for each sampled source frame', async () => {
    stubCanvas()
    const { document: base, clip: sourceClip } = animatedFixture()
    const paint: TextureRecord = {
      id: 'paint', ownerPartId: 'part-door', width: 2, height: 2,
      pixels: new Uint8Array([12, 1, 2, 255, 12, 1, 2, 255, 12, 1, 2, 255, 12, 1, 2, 255]),
    }
    const variant: TextureRecord = {
      ...paint, id: 'paint-variant',
      pixels: new Uint8Array([220, 1, 2, 255, 220, 1, 2, 255, 220, 1, 2, 255, 220, 1, 2, 255]),
    }
    const door = base.parts.find((part) => part.id === 'part-door')!
    const firstFace = door.mesh.faces[0]
    const mappedDoor = {
      ...door,
      mesh: { ...door.mesh, faces: door.mesh.faces.map((face) => face.id === firstFace.id
        ? { ...face, textureId: paint.id, slot: 0, uvs: [{ u: 0, v: 0 }, { u: 1, v: 0 }, { u: 1, v: 1 }, { u: 0, v: 1 }] }
        : face) },
    }
    const clip: AnimationClip = { ...sourceClip, textureKeys: [
      { textureId: paint.id, variantId: variant.id, frame: 2 },
      { textureId: paint.id, variantId: null, frame: 5 },
    ] }
    const document: ProjectDocument = {
      ...base,
      parts: base.parts.map((part) => part.id === door.id ? mappedDoor : part),
      textures: [paint, variant],
      clips: [clip],
    }
    const fake = new FakeRenderer()
    await captureAnimationGifFrames(snapshotFor(document, clip), {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })
    expect(fake.keyedPaintBytesByFrame).toEqual([12, 12, 220, 220, 220, 12, 12, 12])
    expect(document.textures[0].pixels[0]).toBe(12)
  })

  it('samples committed poses per frame with one fixed framing from the union of bounds', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const snapshot = snapshotFor(document, clip)
    const fake = new FakeRenderer()

    const result = await captureAnimationGifFrames(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })

    expect(fake.sizes).toEqual([[256, 256, false]])
    expect(result.frames).toHaveLength(8)
    expect(result.frames.map((frame) => frame.frame)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7,
    ])
    // Rows flipped into top-left order with exact dimensions.
    expect(result.frames[0].rgba.length).toBe(256 * 256 * 4)
    expect(result.frames[0].rgba[0]).toBe(200)

    // Fixed camera: one projection and position reused for every frame.
    for (const projection of fake.projections) {
      expect(projection).toEqual(fake.projections[0])
    }
    for (const position of fake.cameraPositions) {
      expect(position).toEqual(fake.cameraPositions[0])
    }

    // Hidden part absent; editor overlays are not in the export scene.
    for (const partIds of fake.partIdsByFrame) {
      expect(partIds).toEqual(['part-door', 'part-fixed'])
    }
    expect(fake.names.has('GridHelper')).toBe(false)
    expect(fake.names.has('ShapeOverlay')).toBe(false)
    expect(fake.names.has('TransformProxy')).toBe(false)

    // Each frame's door matrix matches sampleClipPose for that authored
    // frame (animated parent group translation+scale and part rotation).
    const tracks = resolveClipTracks(document, clip)
    const door = document.parts.find((part) => part.id === 'part-door')!
    result.frames.forEach((frame, index) => {
      const expected = createPartWorldMatrix(
        door,
        document,
        sampleClipPose(tracks, frame.frame),
      )
      expect(fake.localMatricesByFrame[index].get('part-door')).toEqual([
        ...expected.elements,
      ])
    })

    // Framing equals the union-of-sampled-bounds fit at the fixed heading.
    const union = new THREE.Box3()
    for (const frameNumber of snapshot.plan.sampleFrames) {
      const bounds = visiblePosedBounds(
        document,
        snapshot.hiddenPartIds,
        sampleClipPose(tracks, frameNumber),
      )
      expect(bounds).not.toBeNull()
      union.union(bounds!)
    }
    const expectedFraming = planTurntableFraming({
      bounds: union,
      tiltDegrees: snapshot.tiltDegrees,
      anglesDegrees: [snapshot.headingDegrees],
      cellWidth: 256,
      cellHeight: 256,
    })
    expect(result.framing.halfWidth).toBeCloseTo(expectedFraming.halfWidth)
    expect(result.framing.halfHeight).toBeCloseTo(expectedFraming.halfHeight)
    expect(result.framing.pixelsPerUnit).toBeCloseTo(
      expectedFraming.pixelsPerUnit,
    )

    expect(fake.disposed).toBe(true)
    expect(fake.contextLost).toBe(true)
  })

  it('samples layered poses per frame (M06 repair parity with clipPoseOverrides)', async () => {
    stubCanvas()
    const { document: base, clip: sourceClip } = animatedFixture()
    const clip: AnimationClip = {
      ...sourceClip,
      layers: [
        {
          id: 'layer-shift',
          name: 'Shift',
          mode: 'additive',
          weight: 1,
          tracks: [
            {
              nodeId: 'part-door',
              keys: [
                { frame: 0, position: { x: 0, y: 2, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
                { frame: 8, position: { x: 0, y: 2, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
              ],
              referencePose: {
                position: { x: 0, y: 0, z: 0 },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
              },
            },
          ],
        },
      ],
    }
    const document: ProjectDocument = { ...base, clips: [clip] }
    const snapshot = snapshotFor(document, clip)
    const fake = new FakeRenderer()
    const result = await captureAnimationGifFrames(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })
    const door = document.parts.find((part) => part.id === 'part-door')!
    result.frames.forEach((frame, index) => {
      const expected = createPartWorldMatrix(
        door,
        document,
        clipPoseOverrides(document, clip, frame.frame),
      )
      expect(fake.localMatricesByFrame[index].get('part-door')).toEqual([
        ...expected.elements,
      ])
    })
  })

  it('releases resources on cancellation between frames and permits a rerun', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const snapshot = snapshotFor(document, clip)
    const controller = new AbortController()
    const cancelled = new FakeRenderer()
    let renders = 0
    cancelled.onRender = () => {
      renders += 1
      if (renders === 3) {
        controller.abort()
      }
    }

    await expect(
      captureAnimationGifFrames(snapshot, {
        signal: controller.signal,
        rendererFactory: () => cancelled as unknown as THREE.WebGLRenderer,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(cancelled.disposed).toBe(true)
    expect(cancelled.contextLost).toBe(true)

    const rerun = new FakeRenderer()
    await expect(
      captureAnimationGifFrames(snapshot, {
        rendererFactory: () => rerun as unknown as THREE.WebGLRenderer,
      }),
    ).resolves.toBeDefined()
  })

  it('rejects an invalid clip before creating a renderer', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const badClip: AnimationClip = {
      ...clip,
      tracks: [
        {
          nodeId: 'part-missing',
          keys: [
            { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: IDENTITY },
          ],
        },
      ],
    }
    let factoryCalls = 0
    await expect(
      captureAnimationGifFrames(
        { ...snapshotFor(document, clip), clip: badClip },
        {
          rendererFactory: () => {
            factoryCalls += 1
            return new FakeRenderer() as unknown as THREE.WebGLRenderer
          },
        },
      ),
    ).rejects.toThrow(/unknown node/)
    expect(factoryCalls).toBe(0)
  })

  it('rejects an all-hidden scene before creating a renderer', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const snapshot = snapshotFor(document, clip, new Set())
    let factoryCalls = 0
    await expect(
      captureAnimationGifFrames(
        {
          ...snapshot,
          hiddenPartIds: new Set(document.parts.map((part) => part.id)),
        },
        {
          rendererFactory: () => {
            factoryCalls += 1
            return new FakeRenderer() as unknown as THREE.WebGLRenderer
          },
        },
      ),
    ).rejects.toThrow(/without visible parts/)
    expect(factoryCalls).toBe(0)
  })

  it('pushes the fixed ortho raster camera + plan height as the grain frame (D04)', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const snapshot = snapshotFor(document, clip)
    const fake = new FakeRenderer()

    await captureAnimationGifFrames(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })

    expect(fake.grainFrames).toHaveLength(snapshot.plan.sampleFrames.length)
    for (const frame of fake.grainFrames) {
      expect(frame).not.toBeNull()
      expect(frame!.valid).toBe(1)
      // Individual GIF cell height, not a device or sheet height.
      expect(frame!.logicalHeight).toBe(snapshot.plan.height)
      expect(frame!.orthographic).toBe(1)
      expect(frame!.projectionScale).toBeCloseTo(
        Math.abs(fake.projections[0][5]),
        12,
      )
    }
  })

  it('keeps a camera-locked saved sun locked with the grain profile active (D04)', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const locked: ProjectDocument = {
      ...document,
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
    const fake = new FakeRenderer()
    await captureAnimationGifFrames(snapshotFor(locked, clip), {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })
    for (const frame of fake.grainFrames) {
      expect(frame!.directionSpaceCamera).toBe(1)
      expect(frame!.grainProfileActive).toBe(1)
      expect(frame!.valid).toBe(1)
    }
  })

  it('returns pre-palette pixels: captured frames are not palette-quantized (D04)', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const hidden = new Set(['part-hidden'])
    const snapshot: GifCaptureSnapshot = {
      document,
      clip,
      hiddenPartIds: hidden,
      headingDegrees: 30,
      tiltDegrees: -20,
      ditheredLighting: true,
      plan: planGifExport(document, clip.id, { size: 256 }, hidden),
    }
    const fake = new FakeRenderer()
    // Gradient with far more than 256 distinct RGB triples: any palette
    // pass would collapse colours, so exact bytes prove pre-palette input.
    fake.readRenderTargetPixels = (
      _target: unknown,
      _x: number,
      _y: number,
      width: number,
      height: number,
      buffer: Uint8Array,
    ): void => {
      const rowBytes = width * 4
      for (let row = 0; row < height; row += 1) {
        for (let column = 0; column < width; column += 1) {
          const offset = row * rowBytes + column * 4
          buffer[offset] = column
          buffer[offset + 1] = row
          buffer[offset + 2] = column ^ row
          buffer[offset + 3] = 255
        }
      }
    }

    const result = await captureAnimationGifFrames(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })

    const frame = result.frames[0]
    expect(frame.width).toBe(256)
    expect(frame.height).toBe(256)
    // Top-left output row is source bottom row (255): pixel (0,0)=(0,255,255).
    expect([...frame.rgba.subarray(0, 4)]).toEqual([0, 255, 255, 255])
    expect([...frame.rgba.subarray(4, 8)]).toEqual([1, 255, 254, 255])
    const distinct = new Set<number>()
    for (let pixel = 0; pixel < frame.width * frame.height; pixel += 1) {
      const offset = pixel * 4
      distinct.add(
        (frame.rgba[offset] << 16) |
          (frame.rgba[offset + 1] << 8) |
          frame.rgba[offset + 2],
      )
    }
    expect(distinct.size).toBeGreaterThan(256)
  })

  it('encodes captured frames end-to-end into GIF89a bytes', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const fake = new FakeRenderer()
    const bytes = await exportAnimationGif(snapshotFor(document, clip), {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })
    expect(String.fromCharCode(...bytes.subarray(0, 6))).toBe('GIF89a')
    expect(bytes[6] | (bytes[7] << 8)).toBe(256)
    expect(bytes[8] | (bytes[9] << 8)).toBe(256)
    expect(bytes[bytes.length - 1]).toBe(0x3b)
    expect(fake.disposed).toBe(true)
  })

  it(
    'streams a clip longer than the former 360-frame limit end-to-end',
    async () => {
      stubCanvas()
      const { document, clip } = animatedFixture()
      const longClip: AnimationClip = {
        ...clip,
        id: 'clip-long',
        name: 'Long',
        endFrame: 361,
        loop: true,
      }
      const longDocument = createProject({
        name: document.name,
        groups: document.groups,
        parts: document.parts,
        clips: [longClip],
      })
      const snapshot = snapshotFor(longDocument, longClip)
      expect(snapshot.plan.frameCount).toBe(361)

      const fake = new FakeRenderer()
      let factoryCalls = 0
      const bytes = await exportAnimationGif(snapshot, {
        rendererFactory: () => {
          factoryCalls += 1
          return fake as unknown as THREE.WebGLRenderer
        },
      })

      expect(factoryCalls).toBe(1)
      expect(String.fromCharCode(...bytes.subarray(0, 6))).toBe('GIF89a')
      expect(bytes[bytes.length - 1]).toBe(0x3b)
      // Every authored frame was captured exactly once plus the palette pass.
      expect(fake.partIdsByFrame.length).toBeGreaterThanOrEqual(361)
      expect(fake.disposed).toBe(true)
      expect(fake.contextLost).toBe(true)
    },
    30_000,
  )
})


function projectToPixels(
  viewMatrix: readonly number[],
  projectionMatrix: readonly number[],
  point: { x: number; y: number; z: number },
  width: number,
  height: number,
): { x: number; y: number } {
  const view = new THREE.Matrix4().fromArray([...viewMatrix])
  const projection = new THREE.Matrix4().fromArray([...projectionMatrix])
  const clip = new THREE.Vector4(point.x, point.y, point.z, 1)
    .applyMatrix4(view)
    .applyMatrix4(projection)
  const ndcX = clip.x / clip.w
  const ndcY = clip.y / clip.w
  return {
    x: (ndcX * 0.5 + 0.5) * width,
    y: (0.5 - ndcY * 0.5) * height,
  }
}

function expectLandmarksWithinHalfPixel(
  expected: { viewMatrix: readonly number[]; projectionMatrix: readonly number[] },
  actual: { viewMatrix: readonly number[]; projectionMatrix: readonly number[] },
  width: number,
  height: number,
): void {
  for (const landmark of [
    { x: 0.5, y: 0.5, z: 0.5 },
    { x: -1.5, y: 0.25, z: 0.75 },
    { x: 2.25, y: 1.5, z: -0.5 },
  ]) {
    const expectedPx = projectToPixels(
      expected.viewMatrix,
      expected.projectionMatrix,
      landmark,
      width,
      height,
    )
    const actualPx = projectToPixels(
      actual.viewMatrix,
      actual.projectionMatrix,
      landmark,
      width,
      height,
    )
    expect(Math.abs(actualPx.x - expectedPx.x)).toBeLessThan(0.5)
    expect(Math.abs(actualPx.y - expectedPx.y)).toBeLessThan(0.5)
  }
}

function referenceRigMatrices(rig: ViewportCamera) {
  const camera = rig.camera as
    | THREE.PerspectiveCamera
    | THREE.OrthographicCamera
  camera.updateMatrixWorld(true)
  camera.updateProjectionMatrix()
  return {
    viewMatrix: [...camera.matrixWorldInverse.elements],
    projectionMatrix: [...camera.projectionMatrix.elements],
  }
}

function rolledUp(
  position: { x: number; y: number; z: number },
  target: { x: number; y: number; z: number },
  rollDegrees: number,
): { x: number; y: number; z: number } {
  const forward = new THREE.Vector3(target.x, target.y, target.z)
    .sub(new THREE.Vector3(position.x, position.y, position.z))
    .normalize()
  const right = new THREE.Vector3().crossVectors(forward, new THREE.Vector3(0, 1, 0)).normalize()
  const up = new THREE.Vector3().crossVectors(right, forward).normalize()
  up.applyAxisAngle(forward, THREE.MathUtils.degToRad(rollDegrees))
  return { x: up.x, y: up.y, z: up.z }
}

function referenceFixedCameraMatrices(
  pose: ShotCameraPose,
  width: number,
  height: number,
): { viewMatrix: number[]; projectionMatrix: number[] } {
  const aspect = width / height
  const near = pose.near ?? 0.05
  const far = pose.far ?? 500
  const camera = pose.projection === 'perspective'
    ? new THREE.PerspectiveCamera(pose.fovDegrees ?? 45, aspect, near, far)
    : new THREE.OrthographicCamera(
        (-(pose.orthoHeight ?? 1) * aspect) / 2,
        ((pose.orthoHeight ?? 1) * aspect) / 2,
        (pose.orthoHeight ?? 1) / 2,
        -(pose.orthoHeight ?? 1) / 2,
        near,
        far,
      )
  camera.position.set(pose.position.x, pose.position.y, pose.position.z)
  if (pose.quaternion !== undefined) {
    camera.quaternion.set(
      pose.quaternion.x,
      pose.quaternion.y,
      pose.quaternion.z,
      pose.quaternion.w,
    )
  } else {
    camera.up.set(pose.up?.x ?? 0, pose.up?.y ?? 1, pose.up?.z ?? 0)
    camera.lookAt(pose.target.x, pose.target.y, pose.target.z)
  }
  camera.updateMatrixWorld(true)
  camera.updateProjectionMatrix()
  return {
    viewMatrix: [...camera.matrixWorldInverse.elements],
    projectionMatrix: [...camera.projectionMatrix.elements],
  }
}

function gifFrameDelays(bytes: Uint8Array): number[] {
  let offset = 6
  const packed = bytes[offset + 4]
  offset += 7
  if ((packed & 0x80) !== 0) {
    offset += 3 * (2 << (packed & 0x07))
  }
  const skipSubBlocks = (): void => {
    for (;;) {
      const size = bytes[offset]
      offset += 1
      if (size === 0) {
        return
      }
      offset += size
    }
  }
  const delays: number[] = []
  let pendingDelay = 0
  for (;;) {
    const marker = bytes[offset]
    offset += 1
    if (marker === 0x3b) {
      return delays
    }
    if (marker === 0x21) {
      const label = bytes[offset]
      offset += 1
      if (label === 0xf9) {
        const size = bytes[offset]
        offset += 1
        if (size !== 4) {
          throw new Error('unexpected graphic control extension size')
        }
        pendingDelay = bytes[offset + 1] | (bytes[offset + 2] << 8)
        offset += size
        offset += 1
      } else {
        skipSubBlocks()
      }
      continue
    }
    if (marker === 0x2c) {
      const imagePacked = bytes[offset + 8]
      offset += 9
      if ((imagePacked & 0x80) !== 0) {
        offset += 3 * (2 << (imagePacked & 0x07))
      }
      offset += 1
      skipSubBlocks()
      delays.push(pendingDelay)
      pendingDelay = 0
      continue
    }
    throw new Error(`unexpected GIF marker ${marker}`)
  }
}

function snapshotWithSource(
  document: ProjectDocument,
  clip: AnimationClip,
  source: ShotSource,
  hiddenPartIds: ReadonlySet<string> = new Set(['part-hidden']),
): GifCaptureSnapshot {
  return {
    ...snapshotFor(document, clip, hiddenPartIds),
    source,
  }
}

describe('explicit GIF shot sources', () => {
  it('freezes a panned perspective current view and matches landmarks at equal aspect', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const rig = new ViewportCamera()
    rig.setViewportSize(512, 512)
    rig.setCameraState({
      position: { x: 5, y: 3, z: 6 },
      target: { x: 1.25, y: 0.4, z: -0.35 },
    })
    rig.pan(180, -120)
    rig.orbit(-90, 40)
    const pose = rig.getShotCameraState()
    const beforeRig = rig.getShotCameraState()
    const reference = referenceRigMatrices(rig)
    const docBefore = JSON.stringify(document)
    const fake = new FakeRenderer()

    const result = await captureAnimationGifFrames(
      snapshotWithSource(document, clip, { kind: 'viewport', pose }),
      { rendererFactory: () => fake as unknown as THREE.WebGLRenderer },
    )

    const width = snapshotWithSource(document, clip, { kind: 'viewport', pose }).plan.width
    for (const viewMatrix of fake.viewMatrices) {
      expect(viewMatrix).toEqual(fake.viewMatrices[0])
    }
    expect(fake.sizes).toEqual([[width, width, false]])
    expectLandmarksWithinHalfPixel(
      reference,
      { viewMatrix: fake.viewMatrices[0], projectionMatrix: fake.projections[0] },
      width,
      width,
    )
    expect(fake.cameraPositions[0]).toEqual([pose.position.x, pose.position.y, pose.position.z])
    expect(fake.names.has('GifCapturePivot')).toBe(false)
    expect(result.shot?.kind).toBe('viewport')
    expect(result.shot?.projection).toBe('perspective')
    // Active document and frozen rig stay unchanged.
    expect(JSON.stringify(document)).toBe(docBefore)
    expect(rig.getShotCameraState()).toEqual(beforeRig)
  })

  it('freezes a zoomed and panned orthographic named view without recentering', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const rig = new ViewportCamera()
    rig.setViewportSize(256, 256)
    rig.setNamedView('front')
    rig.zoom(-420)
    rig.pan(-60, 35)
    const pose = rig.getShotCameraState()
    const reference = referenceRigMatrices(rig)
    const fake = new FakeRenderer()
    const snapshot = snapshotWithSource(document, clip, { kind: 'viewport', pose })

    const result = await captureAnimationGifFrames(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })

    expect(pose.projection).toBe('orthographic')
    expect(result.shot?.projection).toBe('orthographic')
    expect(result.shot?.orthoHeight).toBeCloseTo(pose.orthoHeight!, 12)
    expect(fake.projections[0][11]).toBe(0)
    expectLandmarksWithinHalfPixel(
      reference,
      { viewMatrix: fake.viewMatrices[0], projectionMatrix: fake.projections[0] },
      snapshot.plan.width,
      snapshot.plan.height,
    )
    // Frozen clipping is used verbatim, not refit to the union bounds.
    expect(result.shot?.near).toBe(pose.near)
    expect(result.shot?.far).toBe(pose.far)
    expect(fake.names.has('GifCapturePivot')).toBe(false)
  })

  it('freezes an exact top view with effective up', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const rig = new ViewportCamera()
    rig.setViewportSize(256, 256)
    rig.setNamedView('top')
    const pose = rig.getShotCameraState()
    const reference = referenceRigMatrices(rig)
    const fake = new FakeRenderer()
    const snapshot = snapshotWithSource(document, clip, { kind: 'viewport', pose })

    await captureAnimationGifFrames(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })

    expect(pose.projection).toBe('orthographic')
    expect(pose.up).toBeDefined()
    expect(Math.hypot(pose.up!.x, pose.up!.y, pose.up!.z)).toBeCloseTo(1, 9)
    expectLandmarksWithinHalfPixel(
      reference,
      { viewMatrix: fake.viewMatrices[0], projectionMatrix: fake.projections[0] },
      snapshot.plan.width,
      snapshot.plan.height,
    )
  })

  it('resolves a rolled saved pose in world space from its record up vector', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const position = { x: 4.5, y: 2.5, z: 5.5 }
    const target = { x: 0.25, y: 0.4, z: 0 }
    const up = rolledUp(position, target, 37)
    const withCamera: ProjectDocument = {
      ...document,
      cameras: [
        {
          id: 'rolled-view',
          name: 'Rolled View',
          position,
          target,
          up,
          projection: 'perspective',
          fovDegrees: 52,
        },
      ],
    }
    const docBefore = JSON.stringify(withCamera)
    const fake = new FakeRenderer()
    const pose: ShotCameraPose = {
      position,
      target,
      up,
      projection: 'perspective',
      fovDegrees: 52,
      near: 0.05,
      far: 500,
    }
    const reference = referenceFixedCameraMatrices(pose, 256, 256)
    const result = await captureAnimationGifFrames(
      snapshotWithSource(withCamera, clip, { kind: 'camera', cameraId: 'rolled-view' }),
      { rendererFactory: () => fake as unknown as THREE.WebGLRenderer },
    )

    expect(result.shot?.kind).toBe('camera')
    expect(result.shot?.cameraId).toBe('rolled-view')
    expectLandmarksWithinHalfPixel(
      reference,
      { viewMatrix: fake.viewMatrices[0], projectionMatrix: fake.projections[0] },
      256,
      256,
    )
    // Up is retained: an unrolled +Y basis projects the landmark elsewhere.
    const unrolled = referenceFixedCameraMatrices(
      { ...pose, up: { x: 0, y: 1, z: 0 } },
      256,
      256,
    )
    const rolledPx = projectToPixels(
      fake.viewMatrices[0],
      fake.projections[0],
      { x: 2.25, y: 1.5, z: -0.5 },
      256,
      256,
    )
    const unrolledPx = projectToPixels(
      unrolled.viewMatrix,
      unrolled.projectionMatrix,
      { x: 2.25, y: 1.5, z: -0.5 },
      256,
      256,
    )
    expect(Math.hypot(rolledPx.x - unrolledPx.x, rolledPx.y - unrolledPx.y)).toBeGreaterThan(10)
    // Active document and saved camera record are unchanged.
    expect(JSON.stringify(withCamera)).toBe(docBefore)
    expect(withCamera.cameras?.[0].up).toEqual(up)
  })

  it('does not scan every frame to open an explicit camera', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const rig = new ViewportCamera()
    rig.setViewportSize(256, 256)
    let reads = 0
    const tracked = {
      ...document,
      get parts() {
        reads++
        return document.parts
      },
    }
    const snapshot = snapshotWithSource(tracked, clip, {
      kind: 'viewport',
      pose: rig.getShotCameraState(),
    })
    async function open(endFrame: number) {
      const plan = planGifExport(tracked, clip.id, { size: 256, endFrame })
      reads = 0
      const session = await openGifCaptureSession({ ...snapshot, plan }, {
        rendererFactory: () => new FakeRenderer() as unknown as THREE.WebGLRenderer,
      })
      session.dispose()
      return reads
    }
    expect(await open(clip.endFrame)).toBe(await open(1))
  })

  it('keeps hidden parts out of explicit captures and rejects missing camera ids before allocation', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const rig = new ViewportCamera()
    rig.setViewportSize(256, 256)
    const viewportSnapshot = snapshotWithSource(document, clip, {
      kind: 'viewport',
      pose: rig.getShotCameraState(),
    })
    const fake = new FakeRenderer()
    await captureAnimationGifFrames(viewportSnapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })
    for (const partIds of fake.partIdsByFrame) {
      expect(partIds).toEqual(['part-door', 'part-fixed'])
    }

    let factoryCalls = 0
    await expect(
      captureAnimationGifFrames(
        snapshotWithSource(document, clip, { kind: 'camera', cameraId: 'missing-camera' }),
        {
          rendererFactory: () => {
            factoryCalls += 1
            return new FakeRenderer() as unknown as THREE.WebGLRenderer
          },
        },
      ),
    ).rejects.toThrow(/unknown camera "missing-camera".*no longer exists/i)
    expect(factoryCalls).toBe(0)
  })

  it('refreshes camera-relative lighting and grain from the actual explicit camera', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const locked: ProjectDocument = {
      ...document,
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
    const rig = new ViewportCamera()
    rig.setViewportSize(256, 256)
    rig.setCameraState({
      position: { x: 5, y: 3, z: 6 },
      target: { x: 1.25, y: 0.4, z: -0.35 },
    })
    const pose = rig.getShotCameraState()
    const snapshot = snapshotWithSource(locked, clip, { kind: 'viewport', pose })
    const fake = new FakeRenderer()
    await captureAnimationGifFrames(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })

    expect(fake.grainFrames).toHaveLength(snapshot.plan.sampleFrames.length)
    for (const frame of fake.grainFrames) {
      expect(frame).not.toBeNull()
      expect(frame!.valid).toBe(1)
      expect(frame!.logicalHeight).toBe(snapshot.plan.height)
      expect(frame!.orthographic).toBe(0)
      expect(frame!.directionSpaceCamera).toBe(1)
      expect(frame!.grainProfileActive).toBe(1)
      expect(frame!.projectionScale).toBeCloseTo(
        Math.abs(fake.projections[0][5]),
        12,
      )
    }
  })

  it('captures landscape and portrait gates with matching pixel scales and vertical FOV', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const hidden = new Set(['part-hidden'])
    const rig = new ViewportCamera()
    rig.setViewportSize(960, 540)
    rig.setNamedView('front')
    const pose = rig.getShotCameraState()
    const results: Array<{
      width: number
      height: number
      fake: FakeRenderer
      frameWidth: number
      frameHeight: number
    }> = []

    for (const dimensions of [
      { width: 960, height: 540 },
      { width: 540, height: 960 },
      { width: 512, height: 512 },
    ]) {
      const snapshot: GifCaptureSnapshot = {
        ...snapshotFor(document, clip, hidden),
        source: { kind: 'viewport', pose },
        plan: planGifExport(document, clip.id, dimensions, hidden),
      }
      const fake = new FakeRenderer()
      const result = await captureAnimationGifFrames(snapshot, {
        rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
      })
      expect(fake.sizes).toEqual([
        [dimensions.width, dimensions.height, false],
      ])
      expect(result.frames.every((frame) => frame.width === dimensions.width)).toBe(true)
      expect(result.frames.every((frame) => frame.height === dimensions.height)).toBe(true)
      expect(result.frames[0].rgba.length).toBe(
        dimensions.width * dimensions.height * 4,
      )
      for (const grainFrame of fake.grainFrames) {
        expect(grainFrame).not.toBeNull()
        expect(grainFrame!.logicalHeight).toBe(dimensions.height)
        expect(grainFrame!.orthographic).toBe(1)
      }
      const projection = fake.projections[0]
      // Equal pixels-per-world-unit on both axes: circles stay round.
      expect(projection[0] * dimensions.width).toBeCloseTo(
        projection[5] * dimensions.height,
        9,
      )
      results.push({
        ...dimensions,
        fake,
        frameWidth: result.frames[0].width,
        frameHeight: result.frames[0].height,
      })
    }

    // Vertical ortho height is held on aspect change; only horizontal extent changes.
    const square = results[2]
    for (const result of results) {
      const projection = result.fake.projections[0]
      const base = square.fake.projections[0]
      expect(projection[5]).toBeCloseTo(base[5], 12)
      if (result !== square) {
        expect(Math.abs(projection[0] - base[0])).toBeGreaterThan(1e-6)
      }
      const center = projectToPixels(
        result.fake.viewMatrices[0],
        projection,
        { x: 0, y: 0, z: 0 },
        result.width,
        result.height,
      )
      const right = projectToPixels(
        result.fake.viewMatrices[0],
        projection,
        { x: pose.orthoHeight! / 2, y: 0, z: 0 },
        result.width,
        result.height,
      )
      const up = projectToPixels(
        result.fake.viewMatrices[0],
        projection,
        { x: 0, y: pose.orthoHeight! / 2, z: 0 },
        result.width,
        result.height,
      )
      const horizontalRadius = Math.abs(right.x - center.x)
      const verticalRadius = Math.abs(up.y - center.y)
      expect(horizontalRadius).toBeGreaterThan(0)
      expect(horizontalRadius).toBeCloseTo(verticalRadius, 9)
    }
  })

  it('flips rows correctly for an odd-width rectangular gate', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const hidden = new Set(['part-hidden'])
    const rig = new ViewportCamera()
    rig.setViewportSize(7, 3)
    const snapshot: GifCaptureSnapshot = {
      ...snapshotFor(document, clip, hidden),
      source: { kind: 'viewport', pose: rig.getShotCameraState() },
      plan: planGifExport(document, clip.id, { width: 7, height: 3 }, hidden),
    }
    const fake = new FakeRenderer()
    fake.readRenderTargetPixels = (
      _target: unknown,
      _x: number,
      _y: number,
      width: number,
      height: number,
      buffer: Uint8Array,
    ): void => {
      for (let row = 0; row < height; row += 1) {
        for (let column = 0; column < width; column += 1) {
          const offset = (row * width + column) * 4
          buffer[offset] = column
          buffer[offset + 1] = row
          buffer[offset + 2] = 7
          buffer[offset + 3] = 255
        }
      }
    }

    const result = await captureAnimationGifFrames(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })

    expect(fake.sizes).toEqual([[7, 3, false]])
    expect(fake.grainFrames[0]!.logicalHeight).toBe(3)
    const frame = result.frames[0]
    expect(frame.width).toBe(7)
    expect(frame.height).toBe(3)
    expect(frame.rgba.length).toBe(7 * 3 * 4)
    for (let y = 0; y < 3; y += 1) {
      for (let x = 0; x < 7; x += 1) {
        const offset = (y * 7 + x) * 4
        expect(frame.rgba[offset]).toBe(x)
        expect(frame.rgba[offset + 1]).toBe(3 - 1 - y)
        expect(frame.rgba[offset + 2]).toBe(7)
        expect(frame.rgba[offset + 3]).toBe(255)
      }
    }
  })

  it('encodes rectangular gate metadata through the streaming GIF pipeline', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const hidden = new Set(['part-hidden'])
    const rig = new ViewportCamera()
    rig.setViewportSize(32, 18)
    const snapshot: GifCaptureSnapshot = {
      ...snapshotFor(document, clip, hidden),
      source: { kind: 'viewport', pose: rig.getShotCameraState() },
      plan: planGifExport(
        document,
        clip.id,
        { width: 32, height: 18 },
        hidden,
      ),
    }
    const fake = new FakeRenderer()
    const bytes = await exportAnimationGif(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })
    expect(String.fromCharCode(...bytes.subarray(0, 6))).toBe('GIF89a')
    expect(bytes[6] | (bytes[7] << 8)).toBe(32)
    expect(bytes[8] | (bytes[9] << 8)).toBe(18)
    expect(fake.sizes).toEqual([[32, 18, false]])
  })

  it('keeps the legacy Fit path independent with rectangular cell dimensions', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const hidden = new Set(['part-hidden'])
    const width = 96
    const height = 54
    const snapshot: GifCaptureSnapshot = {
      ...snapshotFor(document, clip, hidden),
      plan: planGifExport(document, clip.id, { width, height }, hidden),
    }
    const fake = new FakeRenderer()
    const result = await captureAnimationGifFrames(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })

    expect(fake.sizes).toEqual([[width, height, false]])
    expect(result.shot).toBeNull()
    expect(fake.names.has('GifCapturePivot')).toBe(true)
    expect(result.framing.cellWidth).toBe(width)
    expect(result.framing.cellHeight).toBe(height)
    const tracks = resolveClipTracks(document, clip)
    const union = new THREE.Box3()
    for (const frameNumber of snapshot.plan.sampleFrames) {
      const bounds = visiblePosedBounds(
        document,
        hidden,
        sampleClipPose(tracks, frameNumber),
      )
      expect(bounds).not.toBeNull()
      union.union(bounds!)
    }
    const expected = planTurntableFraming({
      bounds: union,
      tiltDegrees: snapshot.tiltDegrees,
      anglesDegrees: [snapshot.headingDegrees],
      cellWidth: width,
      cellHeight: height,
    })
    expect(result.framing.halfWidth).toBeCloseTo(expected.halfWidth, 12)
    expect(result.framing.halfHeight).toBeCloseTo(expected.halfHeight, 12)
    expect(result.framing.pixelsPerUnit).toBeCloseTo(expected.pixelsPerUnit, 12)
  })

  it('keeps legacy Fit identical for omitted and explicit fit sources', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const legacySnapshot = snapshotFor(document, clip)
    const legacyFake = new FakeRenderer()
    const legacy = await captureAnimationGifFrames(legacySnapshot, {
      rendererFactory: () => legacyFake as unknown as THREE.WebGLRenderer,
    })
    const explicitFitFake = new FakeRenderer()
    const explicitFit = await captureAnimationGifFrames(
      { ...legacySnapshot, source: { kind: 'fit' } },
      { rendererFactory: () => explicitFitFake as unknown as THREE.WebGLRenderer },
    )

    expect(legacy.shot).toBeNull()
    expect(explicitFit.shot).toBeNull()
    expect(explicitFitFake.cameraPositions).toEqual(legacyFake.cameraPositions)
    expect(explicitFitFake.projections).toEqual(legacyFake.projections)
    expect(explicitFitFake.viewMatrices).toEqual(legacyFake.viewMatrices)
    expect(explicitFitFake.names.has('GifCapturePivot')).toBe(true)
    expect(explicitFit.framing.halfWidth).toBeCloseTo(legacy.framing.halfWidth, 12)
    expect(explicitFit.framing.halfHeight).toBeCloseTo(legacy.framing.halfHeight, 12)
    expect(explicitFit.framing.pixelsPerUnit).toBeCloseTo(legacy.framing.pixelsPerUnit, 12)
  })
})

describe('reusable GIF capture sessions and draft preview', () => {
  it('serves portrait draft samples 0, 96 and 191 from one frozen shot/gate and matches pre-encode pixels', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const longClip: AnimationClip = { ...clip, endFrame: 192, loop: true }
    const longDocument = createProject({
      name: document.name,
      groups: document.groups,
      parts: document.parts,
      clips: [longClip],
    })
    const hidden = new Set(['part-hidden'])
    const rig = new ViewportCamera()
    rig.setViewportSize(540, 960)
    rig.setCameraState({
      position: { x: 5.2, y: 3.1, z: 6.4 },
      target: { x: 0.8, y: 0.45, z: -0.2 },
    })
    rig.pan(120, -70)
    const pose = rig.getShotCameraState()
    const basePlan = planGifExport(
      longDocument,
      longClip.id,
      { width: 54, height: 96 },
      hidden,
    )
    const selectedFrames = [0, 96, 191] as const
    const plan = {
      ...basePlan,
      sampleFrames: selectedFrames,
      holdsTicks: [1, 1, 1] as readonly number[],
      delaysCs: [1, 1, 1] as readonly number[],
      frameCount: 3,
      totalDelayCs: 3,
      durationSeconds: 0.03,
      pixelFrames: 3 * 54 * 96,
      estimatedRgbaBytes: 3 * 54 * 96 * 4,
      schedule: {
        ...basePlan.schedule,
        samples: selectedFrames.map((sourceFrame, index) => ({
          sourceFrame,
          startTicks: index,
          holdTicks: 1,
          startSeconds: index / 24,
          durationSeconds: 1 / 24,
        })),
        sourceFrames: selectedFrames,
        holdsTicks: [1, 1, 1],
        clock: {
          ...basePlan.schedule.clock,
          totalTicks: 3,
          durationSeconds: 3 / 24,
        },
      },
    }
    const snapshot: GifCaptureSnapshot = {
      ...snapshotFor(longDocument, longClip, hidden),
      source: { kind: 'viewport', pose },
      plan,
    }
    const docBefore = JSON.stringify(longDocument)
    const rigBefore = rig.getShotCameraState()
    const fake = new FakeRenderer()
    let factoryCalls = 0

    const session = await openGifCaptureSession(snapshot, {
      rendererFactory: () => {
        factoryCalls += 1
        return fake as unknown as THREE.WebGLRenderer
      },
    })
    expect(factoryCalls).toBe(1)
    expect(fake.sizes).toEqual([[54, 96, false]])
    expect(session.width).toBe(54)
    expect(session.height).toBe(96)
    expect(session.shot?.kind).toBe('viewport')
    expect(session.framing.cellWidth).toBe(54)
    expect(session.framing.cellHeight).toBe(96)

    const captured = [0, 1, 2].map((index) => session.captureSample(index))
    expect(captured.map((rgba) => rgba.length)).toEqual([
      54 * 96 * 4,
      54 * 96 * 4,
      54 * 96 * 4,
    ])
    // One frozen camera/view for all three portrait samples.
    for (const projection of fake.projections) {
      expect(projection).toEqual(fake.projections[0])
    }
    for (const viewMatrix of fake.viewMatrices) {
      expect(viewMatrix).toEqual(fake.viewMatrices[0])
    }
    expect(() => session.captureSample(3)).toThrow(/out of range/)
    expect(fake.disposeCalls).toBe(0)
    session.dispose()
    expect(fake.disposed).toBe(true)
    expect(fake.contextLost).toBe(true)
    expect(fake.disposeCalls).toBe(1)
    session.dispose()
    expect(fake.disposeCalls).toBe(1)
    expect(() => session.captureFrame(0)).toThrow(/disposed/)

    // The same frozen snapshot/plan through the encode capture path produces
    // identical clean pre-encode pixels and camera matrices for every sample.
    const encodeFake = new FakeRenderer()
    const encodedFrames = await captureAnimationGifFrames(snapshot, {
      rendererFactory: () => encodeFake as unknown as THREE.WebGLRenderer,
    })
    captured.forEach((rgba, index) => {
      expect(encodedFrames.frames[index].rgba).toEqual(rgba)
    })
    expect(encodeFake.viewMatrices).toEqual(fake.viewMatrices)
    expect(encodeFake.projections).toEqual(fake.projections)
    expect(encodeFake.disposeCalls).toBe(1)

    // Single-frame preview helper opens and releases its own session.
    const previewFake = new FakeRenderer()
    const preview = await captureGifPreviewFrame(snapshot, 96, {
      rendererFactory: () => previewFake as unknown as THREE.WebGLRenderer,
    })
    expect(preview.frame).toBe(96)
    expect(preview.width).toBe(54)
    expect(preview.height).toBe(96)
    expect(preview.rgba).toEqual(captured[1])
    expect(previewFake.disposeCalls).toBe(1)
    expect(previewFake.disposed).toBe(true)

    // Live document/editor camera are untouched by draft and encode captures.
    expect(JSON.stringify(longDocument)).toBe(docBefore)
    expect(rig.getShotCameraState()).toEqual(rigBefore)
  })

  it('captures bounce schedules and encodes reverse/speed via both schedule passes', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const hidden = new Set(['part-hidden'])
    const tracks = resolveClipTracks(document, clip)
    const door = document.parts.find((part) => part.id === 'part-door')!

    // Bounce 0–4: captureAnimationGifFrames follows the schedule in order.
    const bouncePlan = planGifExport(
      document,
      clip.id,
      {
        width: 16,
        height: 16,
        startFrame: 0,
        endFrame: 4,
        frameStep: 1,
        direction: 'bounce',
        repeat: true,
      },
      hidden,
    )
    expect(bouncePlan.sampleFrames).toEqual([0, 1, 2, 3, 4, 3, 2, 1])
    const bounceFake = new FakeRenderer()
    const bounceResult = await captureAnimationGifFrames(
      { ...snapshotFor(document, clip, hidden), plan: bouncePlan },
      { rendererFactory: () => bounceFake as unknown as THREE.WebGLRenderer },
    )
    expect(bounceResult.frames.map((frame) => frame.frame)).toEqual([
      0, 1, 2, 3, 4, 3, 2, 1,
    ])
    bounceResult.frames.forEach((frame, index) => {
      const expected = createPartWorldMatrix(
        door,
        document,
        sampleClipPose(tracks, frame.frame),
      )
      expect(bounceFake.localMatricesByFrame[index].get('part-door')).toEqual([
        ...expected.elements,
      ])
    })

    // Reverse + trim + 2× speed: palette sampling and encode passes both walk
    // the sample schedule (source frames 5, 3, 1) with quantized delays.
    const reversePlan = planGifExport(
      document,
      clip.id,
      {
        width: 16,
        height: 16,
        startFrame: 1,
        endFrame: 7,
        frameStep: 2,
        speed: 2,
        direction: 'reverse',
        repeat: true,
      },
      hidden,
    )
    expect(reversePlan.sampleFrames).toEqual([5, 3, 1])
    expect(reversePlan.delaysCs).toEqual([4, 4, 5])
    expect(reversePlan.totalDelayCs).toBe(13)
    const reverseFake = new FakeRenderer()
    const bytes = await exportAnimationGif(
      { ...snapshotFor(document, clip, hidden), plan: reversePlan },
      { rendererFactory: () => reverseFake as unknown as THREE.WebGLRenderer },
    )
    expect(String.fromCharCode(...bytes.subarray(0, 6))).toBe('GIF89a')
    expect(gifFrameDelays(bytes)).toEqual([4, 4, 5])
    // 3 palette samples + 3 encoded frames, each pass in schedule order.
    expect(reverseFake.localMatricesByFrame).toHaveLength(6)
    const schedule = [5, 3, 1, 5, 3, 1]
    schedule.forEach((sourceFrame, index) => {
      const expected = createPartWorldMatrix(
        door,
        document,
        sampleClipPose(tracks, sourceFrame),
      )
      expect(reverseFake.localMatricesByFrame[index].get('part-door')).toEqual([
        ...expected.elements,
      ])
    })
    expect(reverseFake.disposeCalls).toBe(1)
  })

  it('caches the legacy Fit union per plan across preview and encode sessions', async () => {    stubCanvas()
    const { document, clip } = animatedFixture()
    const hidden = new Set(['part-hidden'])
    let partsReads = 0
    const tracked = {
      ...document,
      get parts() {
        partsReads += 1
        return document.parts
      },
    } as ProjectDocument
    const plan = planGifExport(tracked, clip.id, { size: 256 }, hidden)
    const snapshot: GifCaptureSnapshot = {
      ...snapshotFor(tracked, clip, hidden),
      plan,
    }

    partsReads = 0
    const firstFake = new FakeRenderer()
    const first = await openGifCaptureSession(snapshot, {
      rendererFactory: () => firstFake as unknown as THREE.WebGLRenderer,
    })
    const firstReads = partsReads
    first.dispose()

    partsReads = 0
    const secondFake = new FakeRenderer()
    const second = await openGifCaptureSession(snapshot, {
      rendererFactory: () => secondFake as unknown as THREE.WebGLRenderer,
    })
    const secondReads = partsReads
    second.dispose()

    // A cold fit walks the part list once to build the geometry sampler.
    // Reusing the plan skips even that traversal.
    expect(firstReads).toBe(secondReads + 1)
    expect(secondReads).toBeGreaterThan(0)
    expect(second.framing.halfWidth).toBeCloseTo(first.framing.halfWidth, 12)
    expect(second.framing.halfHeight).toBeCloseTo(first.framing.halfHeight, 12)
    expect(secondFake.cameraPositions).toEqual(
      firstFake.cameraPositions.slice(0, secondFake.cameraPositions.length),
    )

    // A different plan object recomputes the union; an equal hidden set hits.
    const equalHiddenPlan = { ...plan }
    partsReads = 0
    const thirdFake = new FakeRenderer()
    const third = await openGifCaptureSession(
      { ...snapshot, plan: equalHiddenPlan },
      { rendererFactory: () => thirdFake as unknown as THREE.WebGLRenderer },
    )
    const thirdReads = partsReads
    third.dispose()
    expect(thirdReads).toBe(firstReads)
    expect(third.framing.halfWidth).toBeCloseTo(first.framing.halfWidth, 12)

    // Changed visibility cannot reuse stale union bounds from the same plan.
    partsReads = 0
    const visibleFake = new FakeRenderer()
    const visible = await openGifCaptureSession(
      { ...snapshot, hiddenPartIds: new Set<string>() },
      { rendererFactory: () => visibleFake as unknown as THREE.WebGLRenderer },
    )
    const visibleReads = partsReads
    visible.dispose()
    expect(visibleReads).toBe(firstReads)
    expect(visible.framing.focus.y).not.toBeCloseTo(first.framing.focus.y, 6)
  })
})

function useGlowGradientPixels(fake: FakeRenderer): void {
  fake.readRenderTargetPixels = (
    _target: unknown,
    _x: number,
    _y: number,
    width: number,
    height: number,
    buffer: Uint8Array,
  ): void => {
    for (let row = 0; row < height; row += 1) {
      for (let column = 0; column < width; column += 1) {
        const fx = column / Math.max(1, width - 1)
        const fy = row / Math.max(1, height - 1)
        const glow = Math.max(0, 1 - Math.hypot(fx - 0.5, fy - 0.5) * 1.4)
        const offset = (row * width + column) * 4
        buffer[offset] = Math.round(18 + 225 * glow)
        buffer[offset + 1] = Math.round(12 + 140 * glow * (0.4 + 0.6 * fy))
        buffer[offset + 2] = Math.round(28 + 210 * glow * fx)
        buffer[offset + 3] = 255
      }
    }
  }
}

function gifGlobalTableSize(bytes: Uint8Array): number {
  const packed = bytes[10]
  expect(packed & 0x80).not.toBe(0)
  return 2 << (packed & 0x07)
}

describe('GIF palette budget, dithering and bounded size estimate', () => {
  it('reflects low/high palette settings on a glow gradient and keeps deterministic dither', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const hidden = new Set(['part-hidden'])
    const render = async (
      overrides: {
        paletteBudget?: 'low' | 'high'
        dither?: boolean
        alphaPolicy?: 'binary' | 'composite'
        background?: { kind: 'transparent' } | { kind: 'solid'; color: readonly [number, number, number] }
      },
    ): Promise<Uint8Array> => {
      const plan = planGifExport(
        document,
        clip.id,
        { width: 48, height: 32, ...overrides },
        hidden,
      )
      const fake = new FakeRenderer()
      useGlowGradientPixels(fake)
      return exportAnimationGif(
        { ...snapshotFor(document, clip, hidden), plan },
        { rendererFactory: () => fake as unknown as THREE.WebGLRenderer },
      )
    }

    const defaults = await render({})
    expect(gifGlobalTableSize(defaults)).toBe(256)

    const low = await render({ paletteBudget: 'low', dither: false })
    const high = await render({ paletteBudget: 'high', dither: false })
    expect(gifGlobalTableSize(low)).toBe(32)
    expect(gifGlobalTableSize(high)).toBe(256)
    expect(low).not.toEqual(high)

    const lowDitheredFirst = await render({
      paletteBudget: 'low',
      dither: true,
    })
    const lowDitheredSecond = await render({
      paletteBudget: 'low',
      dither: true,
    })
    expect(lowDitheredFirst).toEqual(lowDitheredSecond)
    expect(lowDitheredFirst).not.toEqual(low)
    expect(gifGlobalTableSize(lowDitheredFirst)).toBe(32)

    const explicitDefaults = await render({
      paletteBudget: 'high',
      dither: false,
      alphaPolicy: 'binary',
    })
    expect(explicitDefaults).toEqual(defaults)
  })

  it('estimates size from bounded compressed frames plus GIF overhead and replaces with exact bytes', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const hidden = new Set(['part-hidden'])
    const longClip: AnimationClip = {
      ...clip,
      id: 'clip-long',
      name: 'Long',
      endFrame: 200,
      loop: true,
    }
    const longDocument = createProject({
      name: document.name,
      groups: document.groups,
      parts: document.parts,
      clips: [longClip],
    })
    const plan = planGifExport(
      longDocument,
      longClip.id,
      { width: 16, height: 16 },
      hidden,
    )
    const snapshot: GifCaptureSnapshot = {
      ...snapshotFor(longDocument, longClip, hidden),
      plan,
    }
    const estimateFake = new FakeRenderer()
    const estimate = await estimateAnimationGifBytes(snapshot, {
      rendererFactory: () => estimateFake as unknown as THREE.WebGLRenderer,
    })
    expect(estimate.approximate).toBe(true)
    expect(estimate.sampledFrames).toBe(MAX_GIF_ESTIMATE_SAMPLE_FRAMES)
    expect(estimate.totalFrames).toBe(200)
    expect(estimate.headerBytes).toBeGreaterThan(0)
    expect(estimate.trailerBytes).toBe(1)
    expect(estimate.sampledFrameBytes).toBeGreaterThan(0)
    expect(estimate.bytes).toBeGreaterThan(
      estimate.headerBytes + estimate.trailerBytes,
    )
    // Estimate palette sampling (8) plus bounded compressed estimate frames (8).
    expect(estimateFake.partIdsByFrame).toHaveLength(2 * MAX_GIF_ESTIMATE_SAMPLE_FRAMES)
    expect(estimateFake.disposed).toBe(true)
    expect(estimateFake.contextLost).toBe(true)

    // The actual encode of the same static frames matches the extrapolation
    // closely, while the estimate remains explicitly labeled approximate.
    const encodeFake = new FakeRenderer()
    const actual = await exportAnimationGif(snapshot, {
      rendererFactory: () => encodeFake as unknown as THREE.WebGLRenderer,
    })
    expect(estimate.bytes).toBe(actual.length)

    // A fresh exact encode byte count is distinguishable from the estimate
    // and from raw working RGBA bytes.
    expect(plan.estimatedRgbaBytes).toBe(200 * 16 * 16 * 4)
    expect(actual.length).toBeLessThan(plan.estimatedRgbaBytes)
  })

  it('cancels the bounded estimate, releases resources and bounds long clips', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const hidden = new Set(['part-hidden'])
    const longClip: AnimationClip = {
      ...clip,
      id: 'clip-very-long',
      name: 'Very Long',
      endFrame: 1000,
      loop: true,
    }
    const longDocument = createProject({
      name: document.name,
      groups: document.groups,
      parts: document.parts,
      clips: [longClip],
    })
    const snapshot: GifCaptureSnapshot = {
      ...snapshotFor(longDocument, longClip, hidden),
      plan: planGifExport(
        longDocument,
        longClip.id,
        { width: 16, height: 16 },
        hidden,
      ),
    }
    const boundedFake = new FakeRenderer()
    const bounded = await estimateAnimationGifBytes(snapshot, {
      rendererFactory: () => boundedFake as unknown as THREE.WebGLRenderer,
    })
    expect(bounded.sampledFrames).toBe(MAX_GIF_ESTIMATE_SAMPLE_FRAMES)
    expect(bounded.totalFrames).toBe(1000)
    expect(boundedFake.partIdsByFrame.length).toBe(2 * MAX_GIF_ESTIMATE_SAMPLE_FRAMES)

    const controller = new AbortController()
    const cancelled = new FakeRenderer()
    let renders = 0
    cancelled.onRender = () => {
      renders += 1
      // Cancel after palette sampling, during the bounded estimate pass.
      if (renders === MAX_GIF_ESTIMATE_SAMPLE_FRAMES + 1) {
        controller.abort()
      }
    }
    await expect(
      estimateAnimationGifBytes(snapshot, {
        signal: controller.signal,
        rendererFactory: () => cancelled as unknown as THREE.WebGLRenderer,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(cancelled.partIdsByFrame.length).toBeLessThan(2 * MAX_GIF_ESTIMATE_SAMPLE_FRAMES)
    expect(cancelled.disposed).toBe(true)
    expect(cancelled.contextLost).toBe(true)
  })
})


describe('GIF phase instrumentation and bounded worker handoff', () => {
  function smallPlanSnapshot(
    document: ProjectDocument,
    clip: AnimationClip,
    overrides: {
      width?: number
      height?: number
      endFrame?: number
      hidden?: ReadonlySet<string>
    } = {},
  ): { snapshot: GifCaptureSnapshot; clip: AnimationClip; document: ProjectDocument } {
    const hidden = overrides.hidden ?? new Set(['part-hidden'])
    const activeClip =
      overrides.endFrame === undefined
        ? clip
        : { ...clip, id: `${clip.id}-long`, name: 'Long', endFrame: overrides.endFrame }
    const activeDocument =
      overrides.endFrame === undefined
        ? document
        : createProject({
            name: document.name,
            groups: document.groups,
            parts: document.parts,
            clips: [activeClip],
          })
    const plan = planGifExport(
      activeDocument,
      activeClip.id,
      {
        width: overrides.width ?? 32,
        height: overrides.height ?? 32,
      },
      hidden,
    )
    return {
      snapshot: {
        ...snapshotFor(activeDocument, activeClip, hidden),
        plan,
      },
      clip: activeClip,
      document: activeDocument,
    }
  }

  it('flips bottom-up RGBA rows in place with byte parity for odd and rectangular gates', () => {
    for (const [width, height] of [
      [1, 1],
      [3, 2],
      [7, 3],
      [16, 9],
      [5, 8],
    ] as const) {
      const source = new Uint8Array(width * height * 4)
      for (let index = 0; index < source.length; index += 1) {
        source[index] = (index * 37 + width * 11 + height) & 0xff
      }
      const expected = flipRgbaRowsTopLeft(source, width, height)
      const inPlace = source.slice()
      flipRgbaRowsInPlace(inPlace, width, height)
      expect([...inPlace]).toEqual([...expected])
    }
    expect(() => flipRgbaRowsInPlace(new Uint8Array(5), 2, 1)).toThrow(
      /does not match/,
    )
  })

  it('reports palette, capture, readback, encode and finish phases with main fallback', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const { snapshot } = smallPlanSnapshot(document, clip)
    const fake = new FakeRenderer()
    useGlowGradientPixels(fake)
    const metrics: GifExportPhaseMetrics[] = []

    const bytes = await exportAnimationGif(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
      onPhaseMetrics: (value) => metrics.push(value),
    })

    expect(metrics).toHaveLength(1)
    const phase = metrics[0]
    expect(phase.executor).toBe('main')
    expect(phase.frameCount).toBe(8)
    expect(phase.paletteSamples).toBe(8)
    expect(phase.encodedFrames).toBe(8)
    expect(phase.capturedFrames).toBe(16)
    expect(phase.maxOutstandingFrames).toBe(1)
    expect(phase.maxQueueDepth).toBe(1)
    expect(phase.maxQueueBytes).toBe(32 * 32 * 4)
    expect(phase.frameBytes).toBe(32 * 32 * 4)
    expect(phase.transferredFrameBytes).toBe(0)
    for (const value of [
      phase.paletteSamplingMs,
      phase.paletteBuildMs,
      phase.captureMs,
      phase.readbackMs,
      phase.frameEncodeMs,
      phase.encodeMs,
      phase.finishMs,
      phase.totalMs,
    ]) {
      expect(Number.isFinite(value)).toBe(true)
      expect(value).toBeGreaterThanOrEqual(0)
    }
    expect(phase.encodeMs).toBeCloseTo(
      phase.paletteBuildMs + phase.frameEncodeMs,
      9,
    )
    expect([
      'palette',
      'capture',
      'readback',
      'encode',
      'finish',
    ]).toContain(phase.dominantPhase)
    expect(bytes[bytes.length - 1]).toBe(0x3b)

    // Explicit main executor is byte-identical to the default fallback.
    const explicitFake = new FakeRenderer()
    useGlowGradientPixels(explicitFake)
    const explicit = await exportAnimationGif(snapshot, {
      rendererFactory: () => explicitFake as unknown as THREE.WebGLRenderer,
      encoder: 'main',
    })
    expect(explicit).toEqual(bytes)
  })

  it('keeps exact bytes and bounded queue depth through the worker with ordered acks', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const { snapshot } = smallPlanSnapshot(document, clip)
    const mainFake = new FakeRenderer()
    useGlowGradientPixels(mainFake)
    const expected = await exportAnimationGif(snapshot, {
      rendererFactory: () => mainFake as unknown as THREE.WebGLRenderer,
      encoder: 'main',
    })

    const worker = new InProcessGifEncoderWorker({ delayMs: 8 })
    const fake = new FakeRenderer()
    useGlowGradientPixels(fake)
    const encodeProgress: number[] = []
    const metrics: GifExportPhaseMetrics[] = []
    const bytes = await exportAnimationGif(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
      encoder: 'worker',
      workerFactory: () => worker,
      maxOutstandingFrames: 2,
      onProgress: (progress) => {
        if (progress.stage === 'encode') {
          encodeProgress.push(progress.completed)
        }
      },
      onPhaseMetrics: (value) => metrics.push(value),
    })

    expect(bytes).toEqual(expected)
    expect(encodeProgress).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(metrics).toHaveLength(1)
    const phase = metrics[0]
    expect(phase.executor).toBe('worker')
    expect(phase.frameCount).toBe(8)
    expect(phase.encodedFrames).toBe(8)
    expect(phase.capturedFrames).toBe(16)
    expect(phase.maxOutstandingFrames).toBe(2)
    expect(phase.maxQueueDepth).toBeLessThanOrEqual(2)
    expect(phase.maxQueueDepth).toBe(2)
    expect(phase.maxQueueBytes).toBeLessThanOrEqual(2 * phase.frameBytes)
    expect(phase.maxQueueBytes).toBe(phase.maxQueueDepth * phase.frameBytes)
    expect(phase.transferredFrameBytes).toBe(8 * phase.frameBytes)
    expect(worker.maxPendingFrames).toBeLessThanOrEqual(2)
    const framePosts = worker.posted.filter(
      (entry) => entry.type === 'gif-encoder-frame',
    )
    expect(framePosts.map((entry) => entry.seq)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    expect(framePosts.every((entry) => entry.transfer.length === 1)).toBe(true)
    const initPost = worker.posted.find((entry) => entry.type === 'gif-encoder-init')
    expect(initPost?.transfer.length).toBe(8)
    expect(worker.terminateCalls).toBe(1)
    expect(fake.disposed).toBe(true)
    expect(fake.contextLost).toBe(true)
  })

  it('bounds queue depth and queue bytes independently of long clip frame count', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const { snapshot } = smallPlanSnapshot(document, clip, {
      width: 16,
      height: 16,
      endFrame: 40,
    })
    const worker = new InProcessGifEncoderWorker({ delayMs: 5 })
    const fake = new FakeRenderer()
    const metrics: GifExportPhaseMetrics[] = []
    const bytes = await exportAnimationGif(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
      encoder: 'worker',
      workerFactory: () => worker,
      maxOutstandingFrames: 3,
      onPhaseMetrics: (value) => metrics.push(value),
    })

    expect(snapshot.plan.frameCount).toBe(40)
    expect(String.fromCharCode(...bytes.subarray(0, 6))).toBe('GIF89a')
    expect(bytes[bytes.length - 1]).toBe(0x3b)
    const phase = metrics[0]
    expect(phase.frameCount).toBe(40)
    expect(phase.encodedFrames).toBe(40)
    expect(phase.maxOutstandingFrames).toBe(3)
    expect(phase.maxQueueDepth).toBeLessThanOrEqual(3)
    expect(phase.maxQueueBytes).toBeLessThanOrEqual(3 * 16 * 16 * 4)
    expect(phase.maxQueueBytes).toBe(phase.maxQueueDepth * 16 * 16 * 4)
    expect(worker.maxPendingFrames).toBeLessThanOrEqual(3)
    expect(worker.posted.filter((entry) => entry.type === 'gif-encoder-frame')).toHaveLength(40)
    expect(worker.terminateCalls).toBe(1)
  })

  it('cancels during palette sampling and during worker encoding, then retries cleanly', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const { snapshot } = smallPlanSnapshot(document, clip)

    // Cancel during palette sampling: no encoder worker is created.
    const paletteController = new AbortController()
    const paletteFake = new FakeRenderer()
    let paletteRenders = 0
    paletteFake.onRender = () => {
      paletteRenders += 1
      if (paletteRenders === 3) {
        paletteController.abort()
      }
    }
    let paletteWorkerCalls = 0
    const paletteMetrics: GifExportPhaseMetrics[] = []
    await expect(
      exportAnimationGif(snapshot, {
        signal: paletteController.signal,
        rendererFactory: () => paletteFake as unknown as THREE.WebGLRenderer,
        encoder: 'worker',
        workerFactory: () => {
          paletteWorkerCalls += 1
          return new InProcessGifEncoderWorker()
        },
        onPhaseMetrics: (value) => paletteMetrics.push(value),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(paletteWorkerCalls).toBe(0)
    expect(paletteMetrics).toEqual([])
    expect(paletteFake.partIdsByFrame.length).toBeLessThan(8)
    expect(paletteFake.disposed).toBe(true)
    expect(paletteFake.contextLost).toBe(true)

    // Cancel after two ordered encode acknowledgments.
    const encodeController = new AbortController()
    const cancelledWorker = new InProcessGifEncoderWorker({ delayMs: 8 })
    const cancelledFake = new FakeRenderer()
    useGlowGradientPixels(cancelledFake)
    const encodeMetrics: GifExportPhaseMetrics[] = []
    await expect(
      exportAnimationGif(snapshot, {
        signal: encodeController.signal,
        rendererFactory: () => cancelledFake as unknown as THREE.WebGLRenderer,
        encoder: 'worker',
        workerFactory: () => cancelledWorker,
        maxOutstandingFrames: 2,
        onProgress: (progress) => {
          if (progress.stage === 'encode' && progress.completed >= 2) {
            encodeController.abort()
          }
        },
        onPhaseMetrics: (value) => encodeMetrics.push(value),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(encodeMetrics).toEqual([])
    expect(cancelledWorker.terminated).toBe(true)
    expect(cancelledWorker.terminateCalls).toBe(1)
    expect(cancelledFake.disposed).toBe(true)
    expect(cancelledFake.contextLost).toBe(true)

    // Retry with fresh resources produces the full canonical bytes.
    const retryWorker = new InProcessGifEncoderWorker({ delayMs: 2 })
    const retryFake = new FakeRenderer()
    useGlowGradientPixels(retryFake)
    const retry = await exportAnimationGif(snapshot, {
      rendererFactory: () => retryFake as unknown as THREE.WebGLRenderer,
      encoder: 'worker',
      workerFactory: () => retryWorker,
      maxOutstandingFrames: 2,
    })
    const referenceFake = new FakeRenderer()
    useGlowGradientPixels(referenceFake)
    const reference = await exportAnimationGif(snapshot, {
      rendererFactory: () => referenceFake as unknown as THREE.WebGLRenderer,
      encoder: 'main',
    })
    expect(retry).toEqual(reference)
    expect(retryWorker.terminateCalls).toBe(1)
  })

  it('rejects and terminates immediately when cancellation lands while waiting for queue capacity', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const { snapshot } = smallPlanSnapshot(document, clip)
    const controller = new AbortController()
    const worker = new InProcessGifEncoderWorker({ delayMs: 80 })
    const fake = new FakeRenderer()
    const started = Date.now()
    const run = exportAnimationGif(snapshot, {
      signal: controller.signal,
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
      encoder: 'worker',
      workerFactory: () => worker,
      maxOutstandingFrames: 1,
      onProgress: (progress) => {
        if (progress.stage === 'capture' && progress.completed === 1) {
          // Frame 0 is queued; frame 1 will be waiting for capacity.
          setTimeout(() => controller.abort(), 15)
        }
      },
    })
    await expect(run).rejects.toMatchObject({ name: 'AbortError' })
    expect(Date.now() - started).toBeLessThan(2000)
    expect(worker.terminated).toBe(true)
    expect(worker.terminateCalls).toBe(1)
    expect(fake.disposed).toBe(true)
    expect(fake.contextLost).toBe(true)
  })

  it('falls back to the main encoder when a worker factory cannot start in auto mode', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const { snapshot } = smallPlanSnapshot(document, clip)
    const fake = new FakeRenderer()
    useGlowGradientPixels(fake)
    const metrics: GifExportPhaseMetrics[] = []
    const bytes = await exportAnimationGif(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
      workerFactory: () => {
        throw new Error('worker unavailable')
      },
      onPhaseMetrics: (value) => metrics.push(value),
    })
    expect(String.fromCharCode(...bytes.subarray(0, 6))).toBe('GIF89a')
    expect(metrics[0].executor).toBe('main')
    expect(fake.disposed).toBe(true)
  })

  it('emits phase metrics for the bounded estimate and uses the worker without finishing', async () => {
    stubCanvas()
    const { document, clip } = animatedFixture()
    const { snapshot } = smallPlanSnapshot(document, clip, { width: 16, height: 16, endFrame: 20 })
    const worker = new InProcessGifEncoderWorker({ delayMs: 2 })
    const fake = new FakeRenderer()
    const metrics: GifExportPhaseMetrics[] = []
    const estimate = await estimateAnimationGifBytes(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
      encoder: 'worker',
      workerFactory: () => worker,
      maxOutstandingFrames: 2,
      onPhaseMetrics: (value) => metrics.push(value),
    })
    expect(estimate.sampledFrames).toBe(MAX_GIF_ESTIMATE_SAMPLE_FRAMES)
    expect(metrics).toHaveLength(1)
    expect(metrics[0].executor).toBe('worker')
    expect(metrics[0].frameCount).toBe(20)
    expect(metrics[0].encodedFrames).toBe(MAX_GIF_ESTIMATE_SAMPLE_FRAMES)
    expect(metrics[0].finishMs).toBe(0)
    expect(metrics[0].maxQueueDepth).toBeLessThanOrEqual(2)
    expect(worker.maxPendingFrames).toBeLessThanOrEqual(2)
    // Estimate closes the session without a finish request.
    expect(worker.posted.some((entry) => entry.type === 'gif-encoder-finish')).toBe(false)
    expect(worker.terminateCalls).toBe(1)
    expect(fake.disposed).toBe(true)
  })
})

describe('animated camera shot source (FL8.10)', () => {
  function cameraAnimatedFixture(): {
    document: ProjectDocument
    clip: AnimationClip
    width: number
    height: number
  } {
    const base = animatedFixture()
    const cameraTrack = {
      cameraId: 'camera-hero',
      keys: [
        {
          frame: 0,
          eye: { x: -3, y: 2.5, z: 8 },
          rotation: { x: 0.13052619, y: 0, z: 0, w: 0.99144486 },
          focus: 9,
          fovDegrees: 42,
          shift: { x: -0.05, y: 0.02 },
        },
        {
          frame: 4,
          eye: { x: 1, y: 3.5, z: 6 },
          rotation: { x: 0.25881905, y: 0.08682409, z: 0.0669873, w: 0.95852254 },
          focus: 8,
          fovDegrees: 55,
          shift: { x: 0.1, y: -0.04 },
          easing: 'eased' as const,
        },
        {
          frame: 8,
          eye: { x: 5, y: 1.5, z: 7 },
          rotation: { x: 0.13052619, y: 0.25881905, z: -0.1120719, w: 0.9495785 },
          focus: 10,
          fovDegrees: 68,
          shift: { x: 0.2, y: 0.05 },
        },
      ],
    }
    const clip: AnimationClip = {
      ...base.clip,
      endFrame: 8,
      cameraTracks: [cameraTrack],
    }
    const document: ProjectDocument = {
      ...base.document,
      cameras: [
        {
          id: 'camera-hero',
          name: 'Hero',
          position: { x: -3, y: 2.5, z: 8 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 42,
          near: 0.1,
          far: 200,
        },
      ],
      clips: [clip],
      presentation: {
        ditheredLighting: true,
        grain: { cellPx: 2, strength: 0.5, bands: 4 },
        directionSpace: 'camera',
        directional: {
          color: [255, 244, 230],
          intensity: 0.9,
          direction: { x: 0.3, y: 0.6, z: 0.8 },
        },
      },
    }
    return { document, clip, width: 256, height: 256 }
  }

  function planSnapshot(
    document: ProjectDocument,
    clip: AnimationClip,
    source: ShotSource,
    dimensions: { width: number; height: number },
  ): GifCaptureSnapshot {
    const hidden = new Set<string>(['part-hidden'])
    return {
      document,
      clip,
      hiddenPartIds: hidden,
      headingDegrees: 30,
      tiltDegrees: -20,
      ditheredLighting: true,
      source,
      plan: planGifExport(document, clip.id, dimensions, hidden),
    }
  }

  it('resolves roll, location and lens per frame with identical midpoint and endpoint optics', async () => {
    stubCanvas()
    const { document, clip, width, height } = cameraAnimatedFixture()
    const source: ShotSource = {
      kind: 'camera',
      cameraId: 'camera-hero',
      animated: true,
    }
    const snapshot = planSnapshot(document, clip, source, { width, height })
    const restBounds = visiblePosedBounds(document, new Set<string>(), undefined)
    const referenceFor = (frame: number) => {
      const resolved = resolveShotSourceCamera(source, {
        document,
        width,
        height,
        ...(restBounds === null ? {} : { clipBounds: restBounds }),
        clip,
        frame,
      })
      if (resolved === null) throw new Error('expected resolved animated camera')
      return resolved
    }

    const fake = new FakeRenderer()
    const session = await openGifCaptureSession(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })
    try {
      // Out-of-order scrub: palette-style and preview-style sampling in one session.
      const order = [8, 0, 4, 2, 0, 8]
      for (const frame of order) {
        session.captureFrame(frame)
      }
      expect(fake.viewMatrices).toHaveLength(order.length)
      order.forEach((frame, index) => {
        const reference = referenceFor(frame)
        expect(fake.cameraPositions[index]).toEqual([
          reference.position.x,
          reference.position.y,
          reference.position.z,
        ])
        fake.viewMatrices[index].forEach((value, component) => {
          expect(value).toBeCloseTo(reference.viewMatrix[component], 10)
        })
        fake.projections[index].forEach((value, component) => {
          expect(value).toBeCloseTo(reference.projectionMatrix[component], 10)
        })
        const grain = fake.grainFrames[index]
        expect(grain).not.toBeNull()
        expect(grain!.logicalHeight).toBe(height)
        expect(grain!.projectionScale).toBeCloseTo(
          Math.abs(fake.projections[index][5]),
          12,
        )
        expect(grain!.directionSpaceCamera).toBe(1)
      })

      // Endpoint and midpoint frames differ in pose and lens.
      expect(fake.cameraPositions[0]).not.toEqual(fake.cameraPositions[2])
      expect(fake.projections[0][5]).not.toBeCloseTo(fake.projections[2][5], 5)

      // Reopening a fresh session reproduces the same matrices per frame.
      const secondFake = new FakeRenderer()
      const second = await openGifCaptureSession(snapshot, {
        rendererFactory: () => secondFake as unknown as THREE.WebGLRenderer,
      })
      try {
        second.captureFrame(8)
        second.captureFrame(0)
        second.captureFrame(4)
      } finally {
        second.dispose()
      }
      expect(secondFake.viewMatrices[0]).toEqual(fake.viewMatrices[0])
      expect(secondFake.viewMatrices[1]).toEqual(fake.viewMatrices[1])
      expect(secondFake.viewMatrices[2]).toEqual(fake.viewMatrices[2])
      // Static source keeps the frozen record pose despite cameraTracks.
      const staticFake = new FakeRenderer()
      const staticSnapshot = planSnapshot(
        document,
        clip,
        { kind: 'camera', cameraId: 'camera-hero' },
        { width, height },
      )
      await captureAnimationGifFrames(staticSnapshot, {
        rendererFactory: () => staticFake as unknown as THREE.WebGLRenderer,
      })
      for (const viewMatrix of staticFake.viewMatrices) {
        expect(viewMatrix).toEqual(staticFake.viewMatrices[0])
      }
    } finally {
      session.dispose()
    }
  })

  it('uses the same animated frame matrices in palette sampling and encoding', async () => {
    stubCanvas()
    const { document, clip, width, height } = cameraAnimatedFixture()
    const source: ShotSource = {
      kind: 'camera',
      cameraId: 'camera-hero',
      animated: true,
    }
    const snapshot = planSnapshot(document, clip, source, { width, height })
    const restBounds = visiblePosedBounds(document, new Set<string>(), undefined)
    const referenceFor = (frame: number) => {
      const resolved = resolveShotSourceCamera(source, {
        document,
        width,
        height,
        ...(restBounds === null ? {} : { clipBounds: restBounds }),
        clip,
        frame,
      })
      if (resolved === null) throw new Error('expected resolved animated camera')
      return resolved
    }

    const fake = new FakeRenderer()
    const bytes = await exportAnimationGif(snapshot, {
      encoder: 'main',
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })
    expect(String.fromCharCode(...bytes.subarray(0, 6))).toBe('GIF89a')
    expect(fake.viewMatrices.length).toBeGreaterThan(
      snapshot.plan.schedule.samples.length,
    )
    for (let index = 0; index < fake.viewMatrices.length; index += 1) {
      const position = fake.cameraPositions[index]
      const match = snapshot.plan.schedule.sourceFrames.find((frame) => {
        const reference = referenceFor(frame)
        return (
          Math.abs(reference.position.x - position[0]) < 1e-9 &&
          Math.abs(reference.position.y - position[1]) < 1e-9 &&
          Math.abs(reference.position.z - position[2]) < 1e-9 &&
          Math.abs(reference.projectionMatrix[5] - fake.projections[index][5]) < 1e-9
        )
      })
      expect(match).toBeDefined()
    }
    // Palette pass frames and encoded frames share the exact per-frame optics.
    const firstCapture = snapshot.plan.schedule.samples[0].sourceFrame
    const referenceZero = referenceFor(firstCapture)
    expect(fake.projections[0]).toEqual(fake.projections[fake.projections.length - snapshot.plan.schedule.samples.length])
    expect(referenceZero.camera.projectionMatrix.elements[5]).toBeCloseTo(
      fake.projections[0][5],
      10,
    )
  })

  it('uses trimmed play-once frames with per-frame animated camera optics', async () => {
    stubCanvas()
    const { document, clip, width, height } = cameraAnimatedFixture()
    const hidden = new Set<string>(['part-hidden'])
    const source: ShotSource = {
      kind: 'camera',
      cameraId: 'camera-hero',
      animated: true,
    }
    const snapshot: GifCaptureSnapshot = {
      ...planSnapshot(document, clip, source, { width, height }),
      plan: planGifExport(
        document,
        clip.id,
        {
          width,
          height,
          startFrame: 2,
          endFrame: 6,
          frameStep: 1,
          repeat: false,
        },
        hidden,
      ),
    }
    expect(snapshot.plan.schedule.sourceFrames).toEqual([2, 3, 4, 5, 6])

    const restBounds = visiblePosedBounds(document, new Set<string>(), undefined)
    const referenceFor = (frame: number) => {
      const resolved = resolveShotSourceCamera(source, {
        document,
        width,
        height,
        ...(restBounds === null ? {} : { clipBounds: restBounds }),
        clip,
        frame,
      })
      if (resolved === null) throw new Error('expected resolved animated camera')
      return resolved
    }
    const fake = new FakeRenderer()
    const result = await captureAnimationGifFrames(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })
    expect(result.frames.map((frame) => frame.frame)).toEqual([2, 3, 4, 5, 6])
    result.frames.forEach((frame, index) => {
      const reference = referenceFor(frame.frame)
      expect(fake.viewMatrices[index]).toEqual(reference.viewMatrix)
      expect(fake.projections[index]).toEqual(reference.projectionMatrix)
    })
    // Trimmed captured frames remain distinct where the camera moves and
    // changes focal length between keys 0, 4 and 8.
    expect(fake.viewMatrices[0]).not.toEqual(fake.viewMatrices[4])
    expect(fake.projections[0][5]).not.toBeCloseTo(fake.projections[4][5], 5)
  })

  it('rejects missing tracks and projection-mismatched lenses before GPU allocation', async () => {
    stubCanvas()
    const base = cameraAnimatedFixture()
    const noTrackDocument: ProjectDocument = {
      ...base.document,
      clips: [{ ...base.clip, cameraTracks: undefined }],
    }
    let factoryCalls = 0
    const makeFactory = () => {
      factoryCalls += 1
      return new FakeRenderer() as unknown as THREE.WebGLRenderer
    }
    await expect(
      captureAnimationGifFrames(
        planSnapshot(
          noTrackDocument,
          noTrackDocument.clips[0],
          { kind: 'camera', cameraId: 'camera-hero', animated: true },
          { width: 256, height: 256 },
        ),
        { rendererFactory: makeFactory },
      ),
    ).rejects.toThrow(/no camera animation track/i)
    expect(factoryCalls).toBe(0)

    const mismatchClip: AnimationClip = {
      ...base.clip,
      cameraTracks: [
        {
          cameraId: 'camera-hero',
          keys: [
            {
              frame: 0,
              eye: { x: 0, y: 2, z: 10 },
              rotation: IDENTITY,
              focus: 10,
              orthoHeight: 6,
            },
          ],
        },
      ],
    }
    const mismatchDocument: ProjectDocument = {
      ...base.document,
      clips: [mismatchClip],
    }
    await expect(
      captureAnimationGifFrames(
        planSnapshot(
          mismatchDocument,
          mismatchClip,
          { kind: 'camera', cameraId: 'camera-hero', animated: true },
          { width: 256, height: 256 },
        ),
        { rendererFactory: makeFactory },
      ),
    ).rejects.toThrow(/perspective and cannot use orthoHeight/i)
    expect(factoryCalls).toBe(0)
  })
})

describe('hard-cut sequence shot source (FL8.19)', () => {
  function sequenceFixture(): {
    document: ProjectDocument
    clip: AnimationClip
  } {
    const base = animatedFixture()
    const document: ProjectDocument = {
      ...base.document,
      cameras: [
        {
          id: 'camera-a',
          name: 'Wide A',
          position: { x: -2, y: 1.5, z: 6 },
          target: { x: 0, y: 0.5, z: 0 },
          projection: 'perspective',
          fovDegrees: 45,
        },
        {
          id: 'camera-b',
          name: 'Escort B',
          position: { x: 2, y: 1.5, z: 6 },
          target: { x: 0, y: 0.5, z: 0 },
          projection: 'perspective',
          fovDegrees: 50,
          locked: true,
        },
      ],
    }
    const clip: AnimationClip = {
      ...base.clip,
      cameraCuts: [
        { frame: 0, cameraId: 'camera-a' },
        { frame: 4, cameraId: 'camera-b' },
      ],
    }
    return {
      document: { ...document, clips: [clip] },
      clip,
    }
  }

  it('resolves the selected camera per source frame for preview, palette and encode', async () => {
    stubCanvas()
    const { document, clip } = sequenceFixture()
    const source: ShotSource = { kind: 'sequence' }
    const snapshot = snapshotWithSource(document, clip, source)
    const fake = new FakeRenderer()
    const result = await captureAnimationGifFrames(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })
    expect(result.frames.map((frame) => frame.frame)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    expect(fake.cameraPositions.slice(0, 4)).toEqual(
      Array.from({ length: 4 }, () => [-2, 1.5, 6]),
    )
    expect(fake.cameraPositions.slice(4)).toEqual(
      Array.from({ length: 4 }, () => [2, 1.5, 6]),
    )
    // Camera-relative lighting receives the same per-frame selected camera.
    expect(fake.grainFrames).toHaveLength(8)
    expect(fake.grainFrames.every((grain) => grain !== null && grain.valid === 1)).toBe(true)
    expect(document.cameras?.[1].locked).toBe(true)
    expect(document.cameras?.[1].position).toEqual({ x: 2, y: 1.5, z: 6 })

    // Palette pass plus encode pass both switch at the same cut frame.
    const encodedFake = new FakeRenderer()
    const bytes = await exportAnimationGif(snapshot, {
      encoder: 'main',
      rendererFactory: () => encodedFake as unknown as THREE.WebGLRenderer,
    })
    expect(String.fromCharCode(...bytes.subarray(0, 6))).toBe('GIF89a')
    expect(encodedFake.cameraPositions).toContainEqual([-2, 1.5, 6])
    expect(encodedFake.cameraPositions).toContainEqual([2, 1.5, 6])
  })

  it('keeps an explicit camera override static and ignores the cut lane', async () => {
    stubCanvas()
    const { document, clip } = sequenceFixture()
    const snapshot = snapshotWithSource(document, clip, {
      kind: 'camera',
      cameraId: 'camera-a',
    })
    const fake = new FakeRenderer()
    const result = await captureAnimationGifFrames(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })
    expect(result.shot?.cameraId).toBe('camera-a')
    expect(
      fake.cameraPositions.every(
        (position) =>
          position[0] === -2 && position[1] === 1.5 && position[2] === 6,
      ),
    ).toBe(true)
  })

  it('rejects missing or unresolved cuts before creating a renderer', async () => {
    stubCanvas()
    const { document, clip } = sequenceFixture()
    let factoryCalls = 0
    const factory = () => {
      factoryCalls += 1
      return new FakeRenderer() as unknown as THREE.WebGLRenderer
    }
    await expect(
      captureAnimationGifFrames(
        snapshotWithSource(document, clip, { kind: 'sequence' }),
        { rendererFactory: factory },
      ),
    ).resolves.toBeDefined()
    factoryCalls = 0

    const validSnapshot = snapshotWithSource(document, clip, {
      kind: 'sequence',
    })
    const noCutsClip: AnimationClip = { ...clip, cameraCuts: undefined }
    await expect(
      captureAnimationGifFrames(
        { ...validSnapshot, clip: noCutsClip },
        { rendererFactory: factory },
      ),
    ).rejects.toThrow(/requires camera cuts/)
    expect(factoryCalls).toBe(0)

    const unknownCameraClip: AnimationClip = {
      ...clip,
      cameraCuts: [{ frame: 0, cameraId: 'camera-missing' }],
    }
    await expect(
      captureAnimationGifFrames(
        { ...validSnapshot, clip: unknownCameraClip },
        { rendererFactory: factory },
      ),
    ).rejects.toThrow(/unknown camera/)
    expect(factoryCalls).toBe(0)
    // Plan validation rejects the same cut problems at plan time too.
    expect(() =>
      planGifExport(
        { ...document, clips: [unknownCameraClip] },
        clip.id,
        { size: 256, source: { kind: 'sequence' } },
      ),
    ).toThrow(/unknown camera/)
  })
})

describe('capture-time ordered fog (3.18 C1)', () => {
  function foggedFixture(fps?: ClipFps) {
    const { document: base, clip: sourceClip } = animatedFixture()
    const clip: AnimationClip = {
      ...sourceClip,
      id: 'clip-fog-time',
      endFrame: 48,
      ...(fps === undefined ? {} : { fps }),
    }
    const document: ProjectDocument = {
      ...base,
      presentation: {
        orderedFog: {
          density: 0.06,
          levels: 4,
          driftX: 2,
          driftY: -1,
        },
      },
      clips: [clip],
    }
    return { document, clip }
  }

  it('pushes absolute fog time per sampled frame with repeat-seek parity (frame 24 @ 24fps = 1s)', async () => {
    stubCanvas()
    const { document, clip } = foggedFixture(24)
    const snapshot = snapshotFor(document, clip)
    const fake = new FakeRenderer()
    const session = await openGifCaptureSession(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })
    try {
      // Palette samples and final capture frames share captureFrame.
      for (const frame of [0, 24, 24, 0, 12, 48]) {
        session.captureFrame(frame)
      }
      expect(fake.fogFrames).toHaveLength(6)
      for (const frame of fake.fogFrames) {
        expect(frame).not.toBeNull()
        expect(frame!.active).toBe(1)
        expect(frame!.density).toBeCloseTo(0.06, 12)
        // Logical output-cell height and captures' pixel ratio stay intact.
        expect(frame!.screenHeight).toBe(session.height)
        expect(frame!.pixelRatio).toBe(1)
      }
      expect(fake.fogFrames.map((frame) => frame!.time)).toEqual([
        0, 1, 1, 0, 0.5, 2,
      ])
    } finally {
      session.dispose()
    }
  })

  it('advances fog time across planned capture samples and leaves legacy unfogged captures byte-identical', async () => {
    stubCanvas()
    const { document, clip } = foggedFixture(24)
    const plan = planGifExport(document, clip.id, {
      size: 256,
      frameStep: 8,
      endFrame: 25,
    })
    const fake = new FakeRenderer()
    const result = await captureAnimationGifFrames(
      { ...snapshotFor(document, clip), plan },
      { rendererFactory: () => fake as unknown as THREE.WebGLRenderer },
    )
    expect(result.frames.map((entry) => entry.frame)).toEqual([0, 8, 16, 24])
    expect(fake.fogFrames.map((frame) => frame!.time)).toEqual([
      0, 8 / 24, 16 / 24, 1,
    ])
    expect(fake.fogFrames.map((frame) => frame!.time)).toEqual(
      result.frames.map((entry) => entry.frame / 24),
    )

    // A legacy document with no orderedFog record stays inactive; the
    // uniform push cannot alter its captured RGBA bytes.
    const legacyDocument: ProjectDocument = {
      ...document,
      presentation: undefined,
    }
    const legacyFake = new FakeRenderer()
    const legacyResult = await captureAnimationGifFrames(
      { ...snapshotFor(legacyDocument, clip), plan },
      { rendererFactory: () => legacyFake as unknown as THREE.WebGLRenderer },
    )
    for (const frame of legacyFake.fogFrames) {
      expect(frame!.active).toBe(0)
    }
    expect(legacyResult.frames.map((entry) => entry.rgba)).toEqual(
      result.frames.map((entry) => entry.rgba),
    )
  })

  it('uses the authored clip rate when fps is omitted (legacy 24 fps)', async () => {
    stubCanvas()
    const { document, clip } = foggedFixture()
    const fake = new FakeRenderer()
    const session = await openGifCaptureSession(snapshotFor(document, clip), {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })
    try {
      session.captureFrame(24)
      expect(fake.fogFrames[0]!.time).toBe(1)
    } finally {
      session.dispose()
    }
  })
})
