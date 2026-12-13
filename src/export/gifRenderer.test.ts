import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
  type Transform,
} from '../editor/document'
import type { AnimationClip } from '../editor/animationTypes'
import { createBoxMesh } from '../editor/primitives'
import {
  resolveClipTracks,
  sampleClipPose,
} from '../editor/animationPose'
import { createPartWorldMatrix } from '../viewport/meshGeometry'
import { planGifExport } from './gifPlan'
import {
  captureAnimationGifFrames,
  exportAnimationGif,
  type GifCaptureSnapshot,
} from './gifRenderer'
import {
  planTurntableFraming,
  visiblePosedBounds,
} from './turntableFraming'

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
  readonly cameraPositions: number[][] = []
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
  readonly names = new Set<string>()
  disposed = false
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
    const partIds: string[] = []
    const matrices = new Map<string, number[]>()
    scene.traverse((object) => {
      this.names.add(object.name)
      const partId = object.userData.partId
      if (typeof partId === 'string' && object instanceof THREE.Mesh) {
        partIds.push(partId)
        matrices.set(partId, [...object.matrix.elements])
      }
    })
    this.partIdsByFrame.push(partIds.sort())
    this.localMatricesByFrame.push(matrices)
    // D04: record the shared grain-frame uniforms live at render time.
    let grainFrame: (typeof this.grainFrames)[number] = null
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
          break
        }
      }
    })
    this.grainFrames.push(grainFrame)
    this.projections.push([...camera.projectionMatrix.elements])
    this.cameraPositions.push(camera.position.toArray())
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
