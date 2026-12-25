import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type Transform,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { frameToSeconds, resolveClipFps } from '../editor/clipClock'
import type { AnimationClip } from '../editor/animationTypes'
import {
  ANIMATION_FIXTURE_CLIP_NAMES,
  ANIMATION_FIXTURE_NODE_IDS,
  createAnimationFixture,
  sampleFixtureMotion,
} from './animationFixture'
import { createPartWorldMatrix } from '../viewport/meshGeometry'
import {
  flipRgbaRowsTopLeft,
  renderTurntableFrames,
  type TurntableCaptureSnapshot,
} from './turntableRenderer'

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

function createOffsetFixture() {
  const root = createGroup({
    id: 'group-root',
    name: 'Root',
    transform: transform({ x: 2, y: 0, z: 0 }),
  })
  const branch = createGroup({
    id: 'group-branch',
    name: 'Branch',
    parentGroupId: root.id,
    transform: transform({ x: 0, y: 1, z: 0 }),
  })
  const tall = createPart({
    id: 'part-tall',
    name: 'Tall',
    parentGroupId: branch.id,
    transform: transform(
      { x: 0, y: 3, z: 0 },
      { x: 0.5, y: 6, z: 0.5 },
    ),
    mesh: createBoxMesh({ idPrefix: 'tall' }),
  })
  const wide = createPart({
    id: 'part-wide',
    name: 'Wide',
    parentGroupId: root.id,
    transform: transform(
      { x: 4, y: 0.5, z: 0 },
      { x: 6, y: 1, z: 1 },
    ),
    mesh: createBoxMesh({ idPrefix: 'wide' }),
  })

  return {
    document: createProject({
      groups: [root, branch],
      parts: [tall, wide],
    }),
    tall,
    wide,
  }
}

class FakeRenderer {
  readonly pixelRatios: number[] = []
  readonly sizes: Array<[number, number, boolean | undefined]> = []
  readonly clearColors: Array<[unknown, number | undefined]> = []
  readonly pivotRotations: number[] = []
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
    ditherEnabled: number
  } | null> = []
  readonly fogFrames: Array<{
    active: number
    density: number
    screenHeight: number
    pixelRatio: number
    time: number
  } | null> = []
  readonly names = new Set<string>()
  clearCalls = 0
  renderCount = 0
  disposed = false
  contextLost = false
  outputColorSpace = ''
  onRender: (() => void) | null = null
  failOnRender: number | null = null

  setPixelRatio(ratio: number): void {
    this.pixelRatios.push(ratio)
  }

  setSize(width: number, height: number, updateStyle?: boolean): void {
    this.sizes.push([width, height, updateStyle])
  }

  setClearColor(color: unknown, alpha?: number): void {
    this.clearColors.push([color, alpha])
  }

  setRenderTarget(): void {}

  clear(): void {
    this.clearCalls += 1
  }

  render(scene: THREE.Scene, camera: THREE.Camera): void {
    this.renderCount += 1
    if (this.failOnRender === this.renderCount) {
      throw new Error('simulated WebGL render failure')
    }

    const partIds: string[] = []
    const matrices = new Map<string, number[]>()
    scene.traverse((object) => {
      this.names.add(object.name)
      if (object instanceof THREE.Mesh) {
        this.names.add(object.name)
      }
      const partId = object.userData.partId
      if (typeof partId === 'string' && object instanceof THREE.Mesh) {
        partIds.push(partId)
        matrices.set(partId, [...object.matrix.elements])
      }
    })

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
            ditherEnabled: uniforms.uDitherEnabled.value as number,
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

    const pivot = scene.getObjectByName('TurntablePivot')
    this.pivotRotations.push(pivot?.rotation.y ?? Number.NaN)
    this.partIdsByFrame.push(partIds.sort())
    this.localMatricesByFrame.push(matrices)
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
      const marker = row + 10
      for (let column = 0; column < width; column += 1) {
        const offset = row * rowBytes + column * 4
        buffer[offset] = marker
        buffer[offset + 1] = marker
        buffer[offset + 2] = marker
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

function snapshot(
  overrides: Partial<TurntableCaptureSnapshot> = {},
): TurntableCaptureSnapshot {
  const { document, tall } = createOffsetFixture()
  return {
    document,
    poseOverrides: new Map([
      [tall.id, {
        position: { x: 0, y: 2, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
      }],
    ]),
    hiddenPartIds: new Set(),
    headingDegrees: 30,
    tiltDegrees: -20,
    ditheredLighting: true,
    settings: {
      shotCount: 4,
      cellWidth: 32,
      cellHeight: 48,
      columns: 2,
      gap: 0,
      startAngleDegrees: 0,
    },
    ...overrides,
  }
}

function fakeFactory(fake: FakeRenderer) {
  return () => fake as unknown as THREE.WebGLRenderer
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('renderTurntableFrames', () => {
  it('renders exact-size frames with one fixed camera and no device scaling', async () => {
    stubCanvas()
    const fake = new FakeRenderer()
    const result = await renderTurntableFrames(snapshot(), {
      rendererFactory: fakeFactory(fake),
    })

    expect(fake.pixelRatios).toEqual([1])
    expect(fake.sizes).toEqual([[32, 48, false]])
    expect(fake.clearColors).toEqual([[0x000000, 0]])
    expect(fake.clearCalls).toBe(4)
    expect(fake.disposed).toBe(true)
    expect(fake.contextLost).toBe(true)

    expect(result.rasterProjection).toBe('orthographic')
    expect(result.frames).toHaveLength(4)
    expect(result.frames.map((frame) => frame.frameIndex)).toEqual([
      0, 1, 2, 3,
    ])
    expect(result.frames.map((frame) => frame.width)).toEqual([
      32, 32, 32, 32,
    ])
    expect(result.frames.map((frame) => frame.height)).toEqual([
      48, 48, 48, 48,
    ])

    // Frame zero is the captured heading; subsequent frames advance evenly.
    expect(result.anglesDegrees).toEqual([30, 120, 210, 300])
    expect(result.frames.map((frame) => frame.angleDegrees)).toEqual([
      30, 120, 210, 300,
    ])
    expect(result.frames.map((frame) => frame.relativeAngleDegrees)).toEqual([
      0, 90, 180, 270,
    ])
    expect(fake.pivotRotations[0]).toBeCloseTo(THREE.MathUtils.degToRad(30))
    expect(
      new Set(fake.pivotRotations.map((angle) => angle.toFixed(6))).size,
    ).toBe(4)

    // Every frame uses the same projection and camera position.
    for (const projection of fake.projections) {
      expect(projection).toEqual(fake.projections[0])
    }
    for (const position of fake.cameraPositions) {
      expect(position).toEqual(fake.cameraPositions[0])
    }

    // The same scrubbed pose is reused in every frame.
    for (const matrices of fake.localMatricesByFrame) {
      expect(matrices.get('part-tall')).toEqual(
        fake.localMatricesByFrame[0].get('part-tall'),
      )
    }
  })

  it('renders one pinned frame through a supplied perspective camera', async () => {
    stubCanvas()
    const fake = new FakeRenderer()
    const result = await renderTurntableFrames(snapshot(), {
      rendererFactory: fakeFactory(fake),
      anglesDegrees: [30],
      camera: {
        fovDegrees: 60,
        position: { x: 0, y: 0, z: 10 },
        target: { x: 0, y: 0, z: 0 },
      },
    })

    expect(result.rasterProjection).toBe('perspective')
    expect(result.frames).toHaveLength(1)
    expect(result.frames[0].angleDegrees).toBe(30)
    expect(fake.cameraPositions).toEqual([[0, 0, 10]])
    const elements = fake.projections[0]
    expect(elements[5]).toBeCloseTo(1 / Math.tan(Math.PI / 6), 12)
    // Default aspect is the 32x48 cell aspect: e[0] = e[5] / aspect.
    expect(elements[0]).toBeCloseTo(elements[5] * (48 / 32), 12)
    expect(elements[11]).toBe(-1)
  })

  it('rejects a perspective camera on multi-shot captures and invalid poses', async () => {
    stubCanvas()
    const fake = new FakeRenderer()
    const camera = {
      fovDegrees: 60,
      position: { x: 0, y: 0, z: 10 },
      target: { x: 0, y: 0, z: 0 },
    }
    await expect(renderTurntableFrames(snapshot(), {
      rendererFactory: fakeFactory(fake),
      camera,
    })).rejects.toThrowError(/single.*frame|anglesDegrees/i)
    await expect(renderTurntableFrames(snapshot(), {
      rendererFactory: fakeFactory(fake),
      anglesDegrees: [0, 90],
      camera,
    })).rejects.toThrowError(/single.*frame|anglesDegrees/i)
    await expect(renderTurntableFrames(snapshot(), {
      rendererFactory: fakeFactory(fake),
      anglesDegrees: [0],
      camera: { ...camera, fovDegrees: 190 },
    })).rejects.toThrowError(RangeError)
    expect(fake.renderCount).toBe(0)
  })

  it('flips WebGL bottom-left rows into top-left RGBA output', async () => {
    stubCanvas()
    const fake = new FakeRenderer()
    const result = await renderTurntableFrames(snapshot(), {
      rendererFactory: fakeFactory(fake),
    })
    const frame = result.frames[0]

    expect(frame.rgba[0]).toBe(10 + frame.height - 1)
    expect(frame.rgba[(frame.height - 1) * frame.width * 4]).toBe(10)
    expect(frame.rgba[3]).toBe(255)
  })

  it('uses the pose and hidden parts frozen at capture start', async () => {
    stubCanvas()
    const fixture = createAnimationFixture()
    const sampled = sampleFixtureMotion(
      ANIMATION_FIXTURE_CLIP_NAMES.loop,
      0.5,
    )
    const identity = { x: 0, y: 0, z: 0, w: 1 }
    const pose = new Map([
      [
        ANIMATION_FIXTURE_NODE_IDS.carriage,
        {
          position: { x: sampled.carriageX, y: 0, z: 0 },
          rotation: identity,
        },
      ],
      [
        ANIMATION_FIXTURE_NODE_IDS.hinge,
        {
          position: sampled.hingeOrigin,
          rotation: sampled.doorRotation,
        },
      ],
    ])

    const fake = new FakeRenderer()
    const result = await renderTurntableFrames(
      {
        document: fixture.document,
        poseOverrides: pose,
        hiddenPartIds: new Set(['part-base']),
        headingDegrees: 0,
        tiltDegrees: -10,
        ditheredLighting: false,
        settings: { shotCount: 4, cellWidth: 24, cellHeight: 24 },
      },
      { rendererFactory: fakeFactory(fake) },
    )

    expect(result.frames).toHaveLength(4)
    expect(fake.partIdsByFrame).toEqual([
      ['part-door'],
      ['part-door'],
      ['part-door'],
      ['part-door'],
    ])
    expect(fake.names.has('GridHelper')).toBe(false)
    expect(fake.names.has('ShapeOverlay')).toBe(false)
    expect(fake.names.has('TransformProxy')).toBe(false)
    expect(fake.names.has('RigPivotMarker')).toBe(false)

    const expected = createPartWorldMatrix(
      fixture.document.parts.find((part) => part.id === 'part-door')!,
      fixture.document,
      pose,
    )
    for (const matrices of fake.localMatricesByFrame) {
      expect(matrices.get('part-door')).toEqual([...expected.elements])
    }
  })

  it('releases resources after cancellation and permits a rerun', async () => {
    stubCanvas()
    const controller = new AbortController()
    const cancelled = new FakeRenderer()
    cancelled.onRender = () => controller.abort()

    await expect(
      renderTurntableFrames(snapshot(), {
        signal: controller.signal,
        rendererFactory: fakeFactory(cancelled),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(cancelled.disposed).toBe(true)
    expect(cancelled.contextLost).toBe(true)

    const rerun = new FakeRenderer()
    await expect(
      renderTurntableFrames(snapshot(), {
        rendererFactory: fakeFactory(rerun),
      }),
    ).resolves.toBeDefined()
    expect(rerun.disposed).toBe(true)
  })

  it('releases resources after a render failure and permits a rerun', async () => {
    stubCanvas()
    const failed = new FakeRenderer()
    failed.failOnRender = 2

    await expect(
      renderTurntableFrames(snapshot(), {
        rendererFactory: fakeFactory(failed),
      }),
    ).rejects.toThrow('simulated WebGL render failure')
    expect(failed.disposed).toBe(true)
    expect(failed.contextLost).toBe(true)

    const rerun = new FakeRenderer()
    await expect(
      renderTurntableFrames(snapshot(), {
        rendererFactory: fakeFactory(rerun),
      }),
    ).resolves.toBeDefined()
  })

  it('rejects invalid settings before touching a canvas', async () => {
    const fake = new FakeRenderer()
    await expect(
      renderTurntableFrames(
        snapshot({ settings: { shotCount: 1 } }),
        { rendererFactory: fakeFactory(fake) },
      ),
    ).rejects.toThrow(RangeError)
    expect(fake.renderCount).toBe(0)
  })

  it('rejects empty or all-hidden models with a usable reason', async () => {
    const { document, tall, wide } = createOffsetFixture()
    await expect(
      renderTurntableFrames(
        snapshot({
          document: createProject(),
          poseOverrides: new Map(),
        }),
        { rendererFactory: fakeFactory(new FakeRenderer()) },
      ),
    ).rejects.toThrow(/without visible parts/)

    await expect(
      renderTurntableFrames(
        snapshot({
          document,
          poseOverrides: new Map(),
          hiddenPartIds: new Set([tall.id, wide.id]),
        }),
        { rendererFactory: fakeFactory(new FakeRenderer()) },
      ),
    ).rejects.toThrow(/without visible parts/)
  })

  it('validates the row-flip buffer dimensions', () => {
    expect(() => flipRgbaRowsTopLeft(new Uint8Array(3), 1, 1)).toThrow(
      RangeError,
    )
    expect(flipRgbaRowsTopLeft(new Uint8Array(8), 1, 2)).toEqual(
      new Uint8Array(8),
    )
  })
})

describe('saved shading frame parity (D04)', () => {
  it('pushes the legacy orthographic raster camera + cell height into every frame', async () => {
    stubCanvas()
    const fake = new FakeRenderer()
    const result = await renderTurntableFrames(snapshot(), {
      rendererFactory: fakeFactory(fake),
    })

    expect(fake.grainFrames).toHaveLength(4)
    for (const frame of fake.grainFrames) {
      expect(frame).not.toBeNull()
      expect(frame!.valid).toBe(1)
      // Individual cell height (48), never a sheet/device-pixel height.
      expect(frame!.logicalHeight).toBe(48)
      expect(frame!.orthographic).toBe(1)
      expect(frame!.projectionScale).toBeCloseTo(
        Math.abs(result.projectionMatrix[5]),
        12,
      )
    }
  })

  it('pushes the physical perspective camera frame (fov-derived scale)', async () => {
    stubCanvas()
    const fake = new FakeRenderer()
    await renderTurntableFrames(snapshot(), {
      rendererFactory: fakeFactory(fake),
      anglesDegrees: [30],
      camera: {
        fovDegrees: 60,
        position: { x: 0, y: 0, z: 10 },
        target: { x: 0, y: 0, z: 0 },
      },
    })

    expect(fake.grainFrames).toHaveLength(1)
    const frame = fake.grainFrames[0]!
    expect(frame.valid).toBe(1)
    expect(frame.logicalHeight).toBe(48)
    expect(frame.orthographic).toBe(0)
    expect(frame.projectionScale).toBeCloseTo(1 / Math.tan(Math.PI / 6), 12)
  })

  it('pushes the fixed orthographic camera frame (orthoHeight-derived scale)', async () => {
    stubCanvas()
    const fake = new FakeRenderer()
    await renderTurntableFrames(snapshot(), {
      rendererFactory: fakeFactory(fake),
      anglesDegrees: [30],
      fixedOrthographicCamera: {
        height: 6,
        position: { x: 0, y: 0, z: 10 },
        target: { x: 0, y: 0, z: 0 },
      },
    })

    const frame = fake.grainFrames[0]!
    expect(frame.valid).toBe(1)
    expect(frame.logicalHeight).toBe(48)
    expect(frame.orthographic).toBe(1)
    expect(frame.projectionScale).toBeCloseTo(2 / 6, 12)
  })

  it('uses the requested cell height, so a taller cell pushes a taller frame', async () => {
    stubCanvas()
    const fake = new FakeRenderer()
    await renderTurntableFrames(
      snapshot({
        settings: {
          shotCount: 2,
          cellWidth: 32,
          cellHeight: 96,
          columns: 1,
          gap: 0,
          startAngleDegrees: 0,
        },
      }),
      { rendererFactory: fakeFactory(fake) },
    )
    for (const frame of fake.grainFrames) {
      expect(frame!.valid).toBe(1)
      expect(frame!.logicalHeight).toBe(96)
    }
  })

  it('keeps a camera-locked saved sun locked (directionSpaceCamera=1) with grain active', async () => {
    stubCanvas()
    const { document } = createOffsetFixture()
    const locked = {
      ...document,
      presentation: {
        ditheredLighting: true,
        grain: { cellPx: 2, strength: 0.65, bands: 4 },
        directional: {
          color: [255, 244, 230] as [number, number, number],
          intensity: 0.9,
          direction: { x: 0.3, y: 0.6, z: 0.8 },
        },
        directionSpace: 'camera' as const,
      },
    }
    const fake = new FakeRenderer()
    await renderTurntableFrames(snapshot({ document: locked }), {
      rendererFactory: fakeFactory(fake),
    })
    for (const frame of fake.grainFrames) {
      expect(frame!.directionSpaceCamera).toBe(1)
      expect(frame!.grainProfileActive).toBe(1)
      expect(frame!.ditherEnabled).toBe(1)
      expect(frame!.valid).toBe(1)
    }

    // World-space saved sun and no grain profile read back as 0.
    const worldPresentation = { ...locked.presentation }
    delete (worldPresentation as { directionSpace?: string }).directionSpace
    const world = new FakeRenderer()
    await renderTurntableFrames(
      snapshot({
        document: { ...document, presentation: worldPresentation },
        ditheredLighting: true,
      }),
      { rendererFactory: fakeFactory(world) },
    )
    for (const frame of world.grainFrames) {
      expect(frame!.directionSpaceCamera).toBe(0)
      expect(frame!.grainProfileActive).toBe(1)
    }
    const plain = new FakeRenderer()
    await renderTurntableFrames(snapshot(), {
      rendererFactory: fakeFactory(plain),
    })
    for (const frame of plain.grainFrames) {
      expect(frame!.directionSpaceCamera).toBe(0)
      expect(frame!.grainProfileActive).toBe(0)
    }
  })

  it('explicit snapshot shading toggle wins over saved presentation', async () => {
    stubCanvas()
    const { document } = createOffsetFixture()
    const savedOn = {
      ...document,
      presentation: { ditheredLighting: true },
    }
    const fake = new FakeRenderer()
    await renderTurntableFrames(
      snapshot({ document: savedOn, ditheredLighting: false }),
      { rendererFactory: fakeFactory(fake) },
    )
    for (const frame of fake.grainFrames) {
      expect(frame!.ditherEnabled).toBe(0)
    }
  })
})

describe('glow reporting (M10)', () => {
  it('reports requested/applied and keeps dark fake frames identical when glow on', async () => {
    stubCanvas()
    const fake = new FakeRenderer()
    const off = await renderTurntableFrames(snapshot(), {
      rendererFactory: fakeFactory(fake),
    })
    expect(off.glow).toEqual({ requested: false, applied: false })

    const fake2 = new FakeRenderer()
    const on = await renderTurntableFrames(snapshot({ glow: true }), {
      rendererFactory: fakeFactory(fake2),
    })
    expect(on.glow).toEqual({ requested: true, applied: true })
    expect(on.frames[0].rgba).toEqual(off.frames[0].rgba)
  })

  it('reports unavailable tiny targets and still renders', async () => {
    stubCanvas()
    const fake = new FakeRenderer()
    const result = await renderTurntableFrames(
      snapshot({
        glow: true,
        settings: { shotCount: 2, cellWidth: 2, cellHeight: 2, columns: 1, gap: 0, startAngleDegrees: 0 },
      }),
      { rendererFactory: fakeFactory(fake) },
    )
    expect(result.glow.requested).toBe(true)
    expect(result.glow.applied).toBe(false)
    expect(result.glow.reason).toBe('target-too-small')
    expect(result.frames).toHaveLength(2)
  })
})

describe('capture-time ordered fog (3.18 C1)', () => {
  const clip: AnimationClip = {
    id: 'clip-fog-time',
    name: 'Fog time',
    fps: 24,
    endFrame: 48,
    loop: true,
    tracks: [],
  }

  function foggedDocument() {
    const { document } = createOffsetFixture()
    return {
      ...document,
      presentation: {
        orderedFog: {
          density: 0.06,
          levels: 4,
          driftX: 2,
          driftY: -1,
        },
      },
    }
  }

  it('pushes absolute fog time from the sampled clip frame across angle frames with repeat-seek parity', async () => {
    stubCanvas()
    const document = foggedDocument()
    const fps = resolveClipFps(clip)
    for (const [frame, expectedTime] of [
      [0, 0],
      [24, 1],
      [24, 1],
      [0, 0],
    ] as const) {
      const fake = new FakeRenderer()
      const result = await renderTurntableFrames(
        snapshot({
          document,
          lightSample: { clip, frame },
        }),
        { rendererFactory: fakeFactory(fake) },
      )
      expect(result.frames).toHaveLength(4)
      expect(fake.fogFrames).toHaveLength(4)
      for (const fogFrame of fake.fogFrames) {
        expect(fogFrame).not.toBeNull()
        expect(fogFrame!.active).toBe(1)
        expect(fogFrame!.density).toBeCloseTo(0.06, 12)
        expect(fogFrame!.screenHeight).toBe(48)
        expect(fogFrame!.pixelRatio).toBe(1)
        expect(fogFrame!.time).toBe(frameToSeconds(frame, fps))
        expect(fogFrame!.time).toBe(expectedTime)
      }
    }
  })

  it('keeps legacy rest/static captures inactive and byte-identical', async () => {
    stubCanvas()
    const foggedFake = new FakeRenderer()
    const document = foggedDocument()
    const atFrame24 = await renderTurntableFrames(
      snapshot({
        document,
        lightSample: { clip, frame: 24 },
      }),
      { rendererFactory: fakeFactory(foggedFake) },
    )
    expect(foggedFake.fogFrames[0]!.time).toBe(1)

    const legacyFake = new FakeRenderer()
    const legacy = await renderTurntableFrames(
      snapshot({ document: createOffsetFixture().document }),
      { rendererFactory: fakeFactory(legacyFake) },
    )
    for (const fogFrame of legacyFake.fogFrames) {
      expect(fogFrame!.active).toBe(0)
      expect(fogFrame!.time).toBe(0)
    }
    expect(legacy.frames.map((entry) => entry.rgba)).toEqual(
      atFrame24.frames.map((entry) => entry.rgba),
    )
  })
})
