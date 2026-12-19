/**
 * render_scene projection extensions (lowpoly-modler-aa8.8): explicit
 * perspective FOV and orthographic framing. Legacy requests (no new
 * fields) must keep the exact pre-change framing numbers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { decode as decodePng } from 'fast-png'
import * as THREE from 'three'
import { createBoxMesh, createPrimitiveMesh } from '../editor/primitives'
import { createGroup, createPart, createProject, type ProjectDocument } from '../editor/document'
import { createSampleDocument } from '../editor/document.fixtures'
import type { AnimationClip } from '../editor/animationTypes'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'
import {
  DEFAULT_SCENE_RENDER_FOV_DEGREES,
  SceneRenderError,
  computeCameraFraming,
  computeShotPlan,
  computeOrthographicFraming,
  parseSceneRenderRequest,
  renderScenePng,
  type CameraFramingBounds,
  type SceneRenderSuccess,
} from './sceneRender'
import { createLiveEditorApi } from './liveEditorApi'
import { planGifExport } from '../export/gifPlan'
import {
  gifDurationText,
  gifDialogReuseFromShotPlan,
  gifDialogSettingsInputFromShotPlan,
} from '../ui/gifDialogModel'
import { ViewportCamera } from '../viewport/cameraControls'
import { EditorSession } from '../editor/session'
import {
  cameraPoseKeyFromRecord,
  resolveShotSourceCamera,
  type ShotCameraPose,
} from '../export/shotResolution'
import { visiblePosedBounds } from '../export/turntableFraming'

const WIDE_FLAT: CameraFramingBounds = {
  min: { x: -5, y: 0, z: -1 },
  max: { x: 5, y: 1, z: 1 },
}

class FrameRenderer {
  outputColorSpace = ''
  signature = 0
  camera: THREE.Camera | null = null
  lineSegments: Array<Array<{ x: number; y: number; z: number }>> = []
  setPixelRatio(): void {}
  setSize(): void {}
  setClearColor(_color?: unknown, _alpha?: number): void {}
  setRenderTarget(): void {}
  clear(): void {}
  partMatrices: Map<string, number[]> = new Map()
  partMatrixHistory: Array<Map<string, number[]>> = []
  cameras: THREE.Camera[] = []
  render(scene: THREE.Scene, camera?: THREE.Camera): void {
    this.camera = camera ?? null
    if (camera !== undefined) this.cameras.push(camera)
    scene.updateMatrixWorld(true)
    this.partMatrices = new Map(
      scene.children.flatMap((child) => {
        const found: Array<[string, number[]]> = []
        child.traverse((object) => {
          const partId = object.userData.partId
          if (typeof partId === 'string' && object instanceof THREE.Mesh) {
            found.push([partId, [...object.matrixWorld.elements]])
          }
        })
        return found
      }),
    )
    this.partMatrixHistory.push(new Map(this.partMatrices))
    let signature = 0
    scene.traverse((object) => {
      if (object instanceof THREE.LineSegments) {
        const positions = (object.geometry.getAttribute('position')) as THREE.BufferAttribute
        const points: Array<{ x: number; y: number; z: number }> = []
        for (let i = 0; i < positions.count; i += 1) {
          points.push({ x: positions.getX(i), y: positions.getY(i), z: positions.getZ(i) })
        }
        this.lineSegments.push(points)
      }
      if (object instanceof THREE.Mesh) {
        const materials = Array.isArray(object.material) ? object.material : [object.material]
        for (const candidate of materials) {
          const color = (candidate as THREE.ShaderMaterial).uniforms?.uColor?.value as THREE.Color | undefined
          signature = (signature * 31 + Math.round((color?.r ?? 0) * 255)) % 251
        }
      }
    })
    this.signature = signature
  }
  readRenderTargetPixels(
    _t: unknown, _x: number, _y: number, width: number, height: number, out: Uint8Array,
  ): void {
    for (let i = 0; i < width * height; i += 1) {
      const o = i * 4
      out[o] = this.signature; out[o + 1] = 40; out[o + 2] = 80; out[o + 3] = 255
    }
  }
  dispose(): void {}
  forceContextLoss(): void {}
}

const renderOptions = {
  rendererFactory: () => new FrameRenderer() as unknown as THREE.WebGLRenderer,
}

function stubCanvas(): void {
  vi.stubGlobal('document', { createElement: () => ({}) })
}

afterEach(() => { vi.unstubAllGlobals() })

function boxPart(id: string, position = { x: 0, y: 0, z: 0 }) {
  const mesh = createBoxMesh({ idPrefix: id })
  return { ...createPart({ id, name: id, mesh }), position }
}

function shellDocument(): ProjectDocument {
  return createProject({
    id: 'project-shell',
    name: 'Shell',
    parts: [boxPart('part-shell', { x: 0, y: 0.5, z: 0 })],
  })
}

describe('parseSceneRenderRequest projection/fov', () => {
  it('legacy request keeps exact defaults (no projection/fov keys added)', () => {
    expect(parseSceneRenderRequest({ baseRevision: 9 })).toEqual({
      baseRevision: 9, width: 512, height: 512, yawDegrees: 0, tiltDegrees: -20, padding: 0, zoom: 1,
    })
  })

  it('accepts explicit perspective + fov and orthographic alone', () => {
    expect(parseSceneRenderRequest({
      baseRevision: 1, projection: 'perspective', fovDegrees: 30,
    })).toMatchObject({ projection: 'perspective', fovDegrees: 30 })
    expect(parseSceneRenderRequest({
      baseRevision: 1, projection: 'orthographic',
    })).toMatchObject({ projection: 'orthographic' })
    expect(parseSceneRenderRequest({
      baseRevision: 1, fovDegrees: 60,
    })).toMatchObject({ fovDegrees: 60 })
  })

  it('rejects bad projection, out-of-range fov, and fov+orthographic', () => {
    const cases: unknown[] = [
      { baseRevision: 1, projection: 'isometric' },
      { baseRevision: 1, projection: 3 },
      { baseRevision: 1, fovDegrees: 0 },
      { baseRevision: 1, fovDegrees: -10 },
      { baseRevision: 1, fovDegrees: 180 },
      { baseRevision: 1, fovDegrees: 181 },
      { baseRevision: 1, fovDegrees: Number.NaN },
      { baseRevision: 1, fovDegrees: Number.POSITIVE_INFINITY },
      { baseRevision: 1, projection: 'orthographic', fovDegrees: 45 },
    ]
    for (const value of cases) {
      try {
        parseSceneRenderRequest(value)
        expect.unreachable(`expected rejection for ${JSON.stringify(value)}`)
      } catch (error) {
        expect(error).toBeInstanceOf(SceneRenderError)
        expect((error as SceneRenderError).code).toBe('invalid-arguments')
      }
    }
  })
})

describe('perspective framing with explicit fov', () => {
  it('legacy golden: default fov 45 distance matches the pre-change formula', () => {
    const f = computeCameraFraming({ bounds: WIDE_FLAT, aspect: 1 })
    const radius = Math.hypot(10, 1, 2) / 2
    expect(f.projection).toBe('perspective')
    expect(f.fovDegrees).toBe(DEFAULT_SCENE_RENDER_FOV_DEGREES)
    expect(f.radius).toBeCloseTo(radius, 12)
    expect(f.distance).toBeCloseTo(radius / Math.tan((45 * Math.PI) / 180 / 2), 12)
    expect(f.center).toEqual([0, 0.5, 0])
  })

  it('explicit fov drives distance exactly and differs from the default', () => {
    const base = computeCameraFraming({ bounds: WIDE_FLAT, aspect: 1 })
    const narrow = computeCameraFraming({ bounds: WIDE_FLAT, aspect: 1, fovDegrees: 30 })
    const wide = computeCameraFraming({ bounds: WIDE_FLAT, aspect: 1, fovDegrees: 90 })
    expect(narrow.fovDegrees).toBe(30)
    expect(narrow.distance).toBeCloseTo(base.radius / Math.tan((30 * Math.PI) / 180 / 2), 12)
    expect(wide.distance).toBeCloseTo(base.radius / Math.tan((90 * Math.PI) / 180 / 2), 12)
    expect(narrow.distance).toBeGreaterThan(base.distance)
    expect(wide.distance).toBeLessThan(base.distance)
  })

  it('fit property holds at extreme aspects 64:1 and 1:64', () => {
    for (const aspect of [64, 1 / 64, 16 / 9, 9 / 16, 1]) {
      const f = computeCameraFraming({ bounds: WIDE_FLAT, aspect, fovDegrees: 50 })
      const tanHalf = Math.tan(THREE.MathUtils.degToRad(50 / 2))
      expect(f.radius).toBeLessThanOrEqual(f.distance * tanHalf + 1e-9)
      expect(f.radius).toBeLessThanOrEqual(f.distance * tanHalf * aspect + 1e-9)
    }
  })
})

describe('computeOrthographicFraming', () => {
  const at = (bounds: CameraFramingBounds, aspect: number, extra = {}) =>
    computeOrthographicFraming({
      bounds,
      aspect,
      yawDegrees: 0,
      tiltDegrees: 0,
      width: 512,
      height: 512,
      ...extra,
    })

  it('frustum contains projected bounds at wide/tall/square/extreme aspects', () => {
    for (const aspect of [16 / 9, 9 / 16, 1, 64]) {
      const width = aspect >= 1 ? 1024 : 64
      const height = aspect >= 1 ? Math.round(1024 / aspect) : 64
      const f = computeOrthographicFraming({
        bounds: WIDE_FLAT,
        aspect,
        yawDegrees: 0,
        tiltDegrees: 0,
        width: Math.max(16, height === 16 ? 1024 : width),
        height: Math.max(16, height),
      })
      expect(f.projection).toBe('orthographic')
      expect(f.frustumWidth).toBeGreaterThanOrEqual(f.projectedWidth - 1e-9)
      expect(f.frustumHeight).toBeGreaterThanOrEqual(f.projectedHeight - 1e-9)
      expect(f.pixelsPerUnit).toBeGreaterThan(0)
      expect(Number.isFinite(f.pixelsPerUnit)).toBe(true)
      expect(f.orthoScale).toBe(f.pixelsPerUnit)
    }
  })

  it('scale is depth-independent: translating along view keeps pixelsPerUnit', () => {
    const base = at(WIDE_FLAT, 1)
    const shiftedBounds: CameraFramingBounds = {
      min: { x: WIDE_FLAT.min.x, y: WIDE_FLAT.min.y, z: WIDE_FLAT.min.z + 10 },
      max: { x: WIDE_FLAT.max.x, y: WIDE_FLAT.max.y, z: WIDE_FLAT.max.z + 10 },
    }
    const shifted = at(shiftedBounds, 1)
    expect(shifted.pixelsPerUnit).toBe(base.pixelsPerUnit)
    expect(shifted.frustumWidth).toBe(base.frustumWidth)
    expect(shifted.frustumHeight).toBe(base.frustumHeight)
    expect(shifted.center[2]).toBeCloseTo(base.center[2] + 10, 12)

    // Perspective contrast: distance is unchanged but the camera position
    // shifts by the same translation.
    const pBase = computeCameraFraming({ bounds: WIDE_FLAT, aspect: 1, yawDegrees: 0, tiltDegrees: 0 })
    const pShifted = computeCameraFraming({ bounds: shiftedBounds, aspect: 1, yawDegrees: 0, tiltDegrees: 0 })
    expect(pShifted.distance).toBeCloseTo(pBase.distance, 12)
    expect(pShifted.position[2]).toBeCloseTo(pBase.position[2] + 10, 9)
  })

  it('padding inflates frustum and zoom shrinks it inversely', () => {
    const base = at(WIDE_FLAT, 1)
    const padded = at(WIDE_FLAT, 1, { padding: 1 })
    expect(padded.frustumWidth).toBeCloseTo(base.frustumWidth * 2, 6)
    expect(padded.pixelsPerUnit).toBeCloseTo(base.pixelsPerUnit / 2, 9)
    const zoomed = at(WIDE_FLAT, 1, { zoom: 2 })
    expect(zoomed.pixelsPerUnit).toBeCloseTo(base.pixelsPerUnit * 2, 9)
    expect(zoomed.frustumWidth).toBeCloseTo(base.frustumWidth / 2, 6)
  })

  it('rejects fovDegrees in the ortho helper input', () => {
    expect(() => computeOrthographicFraming({
      bounds: WIDE_FLAT,
      aspect: 1,
      width: 512,
      height: 512,
      // @ts-expect-error runtime guard: fov has no ortho meaning
      fovDegrees: 45,
    })).toThrow(RangeError)
  })
})

describe('renderScenePng projections', () => {
  it('legacy request still reports perspective framing with default fov', async () => {
    stubCanvas()
    const doc = shellDocument()
    const result = await renderScenePng(
      doc, 0, parseSceneRenderRequest({ baseRevision: 0 }), renderOptions,
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.framing.projection).toBe('perspective')
      if (result.framing.projection === 'perspective') {
        expect(result.framing.fovDegrees).toBe(45)
      }
    }
  })

  it('orthographic + sampled clip frame composes (bounds at the frame)', async () => {
    stubCanvas()
    const base = shellDocument()
    const part = base.parts[0]
    const clip: AnimationClip = {
      id: 'clip-move', name: 'Move', endFrame: 10, loop: false,
      tracks: [{
        nodeId: part.id,
        keys: [
          { frame: 0, position: { x: 0, y: 0.5, z: 0 }, rotation: { ...part.rotation }, scale: { x: 1, y: 1, z: 1 } },
          { frame: 10, position: { x: 10, y: 0.5, z: 0 }, rotation: { ...part.rotation }, scale: { x: 1, y: 1, z: 1 } },
        ],
      }],
    }
    const doc = { ...base, clips: [clip] }
    const rest = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({ baseRevision: 0, projection: 'orthographic' }),
      renderOptions,
    )
    const sampled = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({ baseRevision: 0, projection: 'orthographic', clipId: 'clip-move', frame: 10 }),
      renderOptions,
    )
    expect(rest.ok && sampled.ok).toBe(true)
    if (rest.ok && sampled.ok) {
      expect(rest.framing.projection).toBe('orthographic')
      expect(sampled.framing.center[0]).toBeCloseTo(rest.framing.center[0] + 10, 9)
    }
  })

  it('demo: matched front/side/top ortho views share center; archive round-trip repeats framing', async () => {
    stubCanvas()
    const doc = shellDocument()
    const renderView = async (view: string, source: ProjectDocument) => {
      const request = parseSceneRenderRequest({
        baseRevision: 0, view, projection: 'orthographic', width: 512, height: 512,
      })
      return renderScenePng(source, 0, request, renderOptions)
    }
    const front = await renderView('front', doc)
    const side = await renderView('left', doc) // editor yaw +90: camera on +X, sees +X face
    const top = await renderView('top', doc)
    expect(front.ok && side.ok && top.ok).toBe(true)
    if (!front.ok || !side.ok || !top.ok) return
    const ff = front.framing
    const sf = side.framing
    const tf = top.framing
    if (ff.projection !== 'orthographic' || sf.projection !== 'orthographic' || tf.projection !== 'orthographic') {
      throw new Error('expected orthographic framing')
    }
    // Same target center for every matched view.
    expect(sf.center).toEqual(ff.center)
    expect(tf.center).toEqual(ff.center)
    // Unit box shell: front frustum spans x/y extents, side spans z/y,
    // top spans x/z — all contain the unit extents (plus turntable margin).
    expect(ff.frustumWidth).toBeGreaterThanOrEqual(1)
    expect(ff.frustumHeight).toBeGreaterThanOrEqual(1)
    expect(sf.frustumWidth).toBeGreaterThanOrEqual(1)
    expect(tf.frustumWidth).toBeGreaterThanOrEqual(1)
    expect(tf.frustumHeight).toBeGreaterThanOrEqual(1)
    // Square shell at square aspect: front/side/top frustums are equal.
    expect(sf.frustumWidth).toBeCloseTo(ff.frustumWidth, 9)
    expect(sf.frustumHeight).toBeCloseTo(ff.frustumHeight, 9)
    expect(tf.frustumWidth).toBeCloseTo(ff.frustumWidth, 9)

    // Reopen repeatability: encode -> decode -> render again.
    const reopened = decodeProjectArchive(encodeProjectArchive(doc))
    const again = await renderView('front', reopened)
    expect(again.ok).toBe(true)
    if (again.ok && front.ok) {
      expect(again.framing).toEqual(front.framing)
      // PNG bytes are deterministic for the stub renderer on the same doc.
      expect(again.png).toBe(front.png)
    }
  })
})

describe('live api render projections', () => {
  it('ortho combo and bad fov are invalid-arguments; stale pin stays stale', async () => {
    stubCanvas()
    const session = new EditorSession(shellDocument())
    const api = createLiveEditorApi({
      session,
      renderOptions,
    })
    expect(await api.renderScene({
      baseRevision: 0, projection: 'orthographic', fovDegrees: 45,
    })).toMatchObject({ ok: false, code: 'invalid-arguments' })
    expect(await api.renderScene({
      baseRevision: 0, fovDegrees: 200,
    })).toMatchObject({ ok: false, code: 'invalid-arguments' })
    expect(await api.renderScene({
      baseRevision: 99, projection: 'orthographic',
    })).toMatchObject({ ok: false, code: 'stale-revision' })
    const ok = await api.renderScene({ baseRevision: 0, projection: 'orthographic' })
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.framing.projection).toBe('orthographic')
    }
    // Read-only: revision/history untouched by every call above.
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})

describe('internal perspective camera (R14)', () => {
  function capturingFactory() {
    const renderer = new FrameRenderer()
    return {
      renderer,
      factory: () => renderer as unknown as THREE.WebGLRenderer,
    }
  }

  function depthDocument(): ProjectDocument {
    return createProject({
      id: 'project-depth',
      name: 'Depth',
      parts: [
        boxPart('part-near', { x: -1.5, y: 0, z: -4 }),
        boxPart('part-far', { x: 1.5, y: 0, z: -8 }),
      ],
    })
  }

  it('near cube projects twice as wide as far cube at a fixed lens; legacy stays orthographic', async () => {
    stubCanvas()
    const doc = depthDocument()
    const request = parseSceneRenderRequest({
      baseRevision: 0, width: 64, height: 64, yawDegrees: 0, tiltDegrees: 0,
    })

    const perspectiveCapture = capturingFactory()
    const perspective = await renderScenePng(doc, 0, request, {
      rendererFactory: perspectiveCapture.factory,
      camera: {
        fovDegrees: 60,
        position: { x: 0, y: 0, z: 0 },
        target: { x: 0, y: 0, z: -1 },
      },
    })
    expect(perspective.ok).toBe(true)
    if (!perspective.ok) return
    expect(perspective.rasterProjection).toBe('perspective')

    const camera = perspectiveCapture.renderer.camera
    expect(camera).toBeInstanceOf(THREE.PerspectiveCamera)
    const perspectiveCamera = camera as THREE.PerspectiveCamera
    expect(perspectiveCamera.fov).toBe(60)
    expect(perspectiveCamera.aspect).toBeCloseTo(1, 12)
    // Safe derived clip range contains every bounds corner depth (3.5..8.5).
    expect(perspectiveCamera.near).toBeGreaterThan(0)
    expect(perspectiveCamera.near).toBeLessThan(3.5)
    expect(perspectiveCamera.far).toBeGreaterThan(8.5)
    perspectiveCamera.updateMatrixWorld(true)

    const projectedWidthAt = (centerX: number, depth: number): number => {
      const left = new THREE.Vector3(centerX - 0.5, 0, -depth).project(perspectiveCamera)
      const right = new THREE.Vector3(centerX + 0.5, 0, -depth).project(perspectiveCamera)
      return right.x - left.x
    }
    const nearWidth = projectedWidthAt(-1.5, 4)
    const farWidth = projectedWidthAt(1.5, 8)
    expect(nearWidth).toBeCloseTo(1 / (4 * Math.tan(Math.PI / 6)), 6)
    expect(farWidth).toBeCloseTo(1 / (8 * Math.tan(Math.PI / 6)), 6)
    expect(nearWidth / farWidth).toBeCloseTo(2, 6)

    // Omitted camera: legacy orthographic raster, unchanged tag.
    const legacyCapture = capturingFactory()
    const legacy = await renderScenePng(doc, 0, request, {
      rendererFactory: legacyCapture.factory,
    })
    expect(legacy.ok).toBe(true)
    if (!legacy.ok) return
    expect(legacy.rasterProjection).toBe('orthographic')
    expect(legacyCapture.renderer.camera).toBeInstanceOf(THREE.OrthographicCamera)
  })

  it('rejects invalid internal camera poses', async () => {
    stubCanvas()
    const doc = depthDocument()
    const request = parseSceneRenderRequest({ baseRevision: 0, width: 64, height: 64 })
    const badCameras = [
      { fovDegrees: 180, position: { x: 0, y: 0, z: 0 }, target: { x: 0, y: 0, z: -1 } },
      { fovDegrees: 0, position: { x: 0, y: 0, z: 0 }, target: { x: 0, y: 0, z: -1 } },
      { fovDegrees: 60, position: { x: 0, y: 0, z: 0 }, target: { x: 0, y: 0, z: 0 } },
      { fovDegrees: 60, position: { x: Number.NaN, y: 0, z: 0 }, target: { x: 0, y: 0, z: -1 } },
      {
        fovDegrees: 60, position: { x: 0, y: 0, z: 0 }, target: { x: 0, y: 0, z: -1 },
        near: 10, far: 5,
      },
      {
        fovDegrees: 60, position: { x: 0, y: 0, z: 0 }, target: { x: 0, y: 1, z: 0 },
        up: { x: 0, y: 1, z: 0 },
      },
    ]
    for (const camera of badCameras) {
      await expect(renderScenePng(doc, 0, request, {
        rendererFactory: capturingFactory().factory,
        camera,
      })).rejects.toMatchObject({ code: 'render-failed' })
    }
  })
})

describe('explicit fixed camera (R04)', () => {
  function capturingFactory() {
    const renderer = new FrameRenderer()
    return {
      renderer,
      factory: () => renderer as unknown as THREE.WebGLRenderer,
    }
  }

  function spinnerDocument(): ProjectDocument {
    return createProject({
      id: 'project-fixed-spin',
      name: 'Fixed spin',
      parts: [
        boxPart('part-base', { x: -3, y: 0.5, z: 0 }),
        {
          ...boxPart('part-spinner', { x: 2, y: 1, z: 0 }),
          scale: { x: 2, y: 1, z: 1 },
        },
      ],
      clips: [{
        id: 'clip-spin',
        name: 'Spin',
        endFrame: 720,
        loop: false,
        tracks: [{
          nodeId: 'part-spinner',
          keys: [
            {
              frame: 0, position: { x: 2, y: 1, z: 0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
            },
            {
              frame: 720, position: { x: 2, y: 1, z: 0 },
              rotation: {
                x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2,
              },
            },
          ],
        }],
      }],
    })
  }

  function projectedPivot(
    result: { viewMatrix: number[]; projectionMatrix: number[] },
    pivot: { x: number; y: number; z: number },
  ): { x: number; y: number } {
    const view = new THREE.Matrix4().fromArray(result.viewMatrix)
    const projection = new THREE.Matrix4().fromArray(result.projectionMatrix)
    const clip = new THREE.Vector4(pivot.x, pivot.y, pivot.z, 1)
      .applyMatrix4(view)
      .applyMatrix4(projection)
    return { x: clip.x / clip.w, y: clip.y / clip.w }
  }

  it('perspective fixed camera: spinner pivot stays at the same screen point across frames', async () => {
    stubCanvas()
    const doc = spinnerDocument()
    const frames = [0, 720].map((frame) => frame)
    const results = []
    for (const frame of frames) {
      const capture = capturingFactory()
      const result = await renderScenePng(
        doc, 0,
        parseSceneRenderRequest({
          baseRevision: 0, width: 64, height: 64,
          clipId: 'clip-spin', frame,
          camera: {
            position: { x: 2, y: 1, z: 10 },
            target: { x: 2, y: 1, z: 0 },
            projection: 'perspective',
            fovDegrees: 40,
          },
        }),
        { rendererFactory: capture.factory },
      )
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error('expected fixed-camera render')
      expect(capture.renderer.camera).toBeInstanceOf(THREE.PerspectiveCamera)
      results.push(result)
    }
    const [first, last] = results
    expect(first.rasterProjection).toBe('perspective')
    expect(first.fixedCamera).toBeDefined()
    expect(first.fixedCamera).toMatchObject({
      projection: 'perspective',
      fovDegrees: 40,
      position: { x: 2, y: 1, z: 10 },
      target: { x: 2, y: 1, z: 0 },
    })
    expect(first.fixedCamera!.near).toBeGreaterThan(0)
    expect(first.fixedCamera!.far).toBeGreaterThan(first.fixedCamera!.near)
    // Same fixed pose every frame: metadata and matrices identical.
    expect(last.fixedCamera).toEqual(first.fixedCamera)
    expect(last.viewMatrix).toEqual(first.viewMatrix)
    expect(last.projectionMatrix).toEqual(first.projectionMatrix)
    // Spinner pivot (its world position) lands on the same screen point...
    const pivotScreen0 = projectedPivot(first, { x: 2, y: 1, z: 0 })
    const pivotScreen720 = projectedPivot(last, { x: 2, y: 1, z: 0 })
    expect(pivotScreen0.x).toBeCloseTo(0, 9)
    expect(pivotScreen0.y).toBeCloseTo(0, 9)
    expect(pivotScreen720.x).toBeCloseTo(pivotScreen0.x, 9)
    expect(pivotScreen720.y).toBeCloseTo(pivotScreen0.y, 9)
  })

  it('orthographic fixed camera uses the supplied height and stays fixed across frames', async () => {
    stubCanvas()
    const doc = spinnerDocument()
    const results = []
    for (const frame of [0, 720]) {
      const capture = capturingFactory()
      const result = await renderScenePng(
        doc, 0,
        parseSceneRenderRequest({
          baseRevision: 0, width: 64, height: 64,
          clipId: 'clip-spin', frame,
          camera: {
            position: { x: 2, y: 1, z: 10 },
            target: { x: 2, y: 1, z: 0 },
            projection: 'orthographic',
            orthoHeight: 4,
          },
        }),
        { rendererFactory: capture.factory },
      )
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error('expected fixed ortho render')
      expect(capture.renderer.camera).toBeInstanceOf(THREE.OrthographicCamera)
      results.push(result)
    }
    const [first, last] = results
    expect(first.rasterProjection).toBe('orthographic')
    expect(first.fixedCamera).toMatchObject({
      projection: 'orthographic',
      orthoHeight: 4,
      fovDegrees: null,
    })
    expect(first.projectionMatrix[5]).toBeCloseTo(0.5, 12)
    expect(first.projectionMatrix[0]).toBeCloseTo(0.5, 12)
    expect(first.projectionMatrix[11]).toBe(0)
    expect(last.fixedCamera).toEqual(first.fixedCamera)
    expect(last.viewMatrix).toEqual(first.viewMatrix)
  })

  it('rejects mixed fit controls naming the offending field', () => {
    const camera = {
      position: { x: 0, y: 0, z: 10 },
      target: { x: 0, y: 0, z: 0 },
    }
    const cases: Array<{ raw: Record<string, unknown>; message: string }> = [
      {
        raw: { baseRevision: 0, cameraMode: 'physical', camera },
        message: 'cameraMode',
      },
      {
        raw: { baseRevision: 0, camera: { ...camera, projection: 'perspective', fovDegrees: 40, orthoHeight: 4 } },
        message: 'orthoHeight',
      },
      {
        raw: { baseRevision: 0, camera: { ...camera, projection: 'orthographic', fovDegrees: 40 } },
        message: 'fovDegrees',
      },
      {
        raw: { baseRevision: 0, camera: { ...camera, projection: 'perspective', orthoHeight: 4 } },
        message: 'orthoHeight',
      },
      { raw: { baseRevision: 0, view: 'front', camera }, message: 'view' },
      { raw: { baseRevision: 0, yawDegrees: 10, camera }, message: 'yawDegrees' },
      { raw: { baseRevision: 0, tiltDegrees: 10, camera }, message: 'tiltDegrees' },
      { raw: { baseRevision: 0, padding: 1, camera }, message: 'padding' },
      { raw: { baseRevision: 0, zoom: 2, camera }, message: 'zoom' },
      { raw: { baseRevision: 0, projection: 'perspective', camera }, message: 'projection' },
      { raw: { baseRevision: 0, fovDegrees: 40, camera }, message: 'fovDegrees' },
      {
        raw: { baseRevision: 0, targetPartIds: ['part-spinner'], camera },
        message: 'targetPartIds',
      },
    ]
    for (const { raw, message } of cases) {
      try {
        parseSceneRenderRequest(raw)
        expect.unreachable(`expected rejection containing ${message}`)
      } catch (error) {
        expect(error).toBeInstanceOf(SceneRenderError)
        expect((error as SceneRenderError).code).toBe('invalid-arguments')
        expect((error as SceneRenderError).message).toContain(message)
      }
    }
  })

  it('rejects singular and parallel camera inputs naming the field', () => {
    const cases: Array<{ raw: Record<string, unknown>; message: string }> = [
      {
        raw: { baseRevision: 0, camera: { position: { x: 0, y: 0, z: 0 }, target: { x: 0, y: 0, z: 0 } } },
        message: 'camera.target',
      },
      {
        raw: {
          baseRevision: 0,
          camera: {
            position: { x: 0, y: 0, z: 0 }, target: { x: 0, y: 1, z: 0 },
            up: { x: 0, y: 1, z: 0 },
          },
        },
        message: 'camera.up',
      },
      {
        raw: {
          baseRevision: 0,
          camera: {
            position: { x: 0, y: 0, z: 0 }, target: { x: 0, y: 0, z: -1 },
            up: { x: 0, y: 0, z: 0 },
          },
        },
        message: 'camera.up',
      },
      {
        raw: { baseRevision: 0, camera: { position: { x: Number.NaN, y: 0, z: 0 }, target: { x: 0, y: 0, z: -1 } } },
        message: 'camera.position',
      },
      {
        raw: {
          baseRevision: 0,
          camera: {
            position: { x: 0, y: 0, z: 10 }, target: { x: 0, y: 0, z: 0 },
            projection: 'orthographic', orthoHeight: 0,
          },
        },
        message: 'camera.orthoHeight',
      },
      {
        raw: {
          baseRevision: 0,
          camera: {
            position: { x: 0, y: 0, z: 10 }, target: { x: 0, y: 0, z: 0 },
            projection: 'perspective', fovDegrees: 180,
          },
        },
        message: 'camera.fovDegrees',
      },
      {
        raw: {
          baseRevision: 0,
          camera: {
            position: { x: 0, y: 0, z: 10 }, target: { x: 0, y: 0, z: 0 },
            bogus: 1,
          },
        },
        message: 'camera.bogus',
      },
    ]
    for (const { raw, message } of cases) {
      try {
        parseSceneRenderRequest(raw)
        expect.unreachable(`expected rejection containing ${message}`)
      } catch (error) {
        expect(error).toBeInstanceOf(SceneRenderError)
        expect((error as SceneRenderError).message).toContain(message)
      }
    }
  })
})

describe('unified camera angles (R03)', () => {
  function capturingFactory() {
    const renderer = new FrameRenderer()
    return {
      renderer,
      factory: () => renderer as unknown as THREE.WebGLRenderer,
    }
  }

  function markerDocument(): ProjectDocument {
    return createProject({
      id: 'project-marker',
      name: 'Marker',
      parts: [
        boxPart('part-marker-near', { x: -1.5, y: 0, z: -4 }),
        boxPart('part-marker-far', { x: 1.5, y: 0.25, z: -8 }),
      ],
    })
  }

  async function renderRaw(
    raw: Record<string, unknown>,
  ): Promise<SceneRenderSuccess> {
    stubCanvas()
    const result = await renderScenePng(
      markerDocument(), 0,
      parseSceneRenderRequest({ width: 64, height: 64, ...raw }),
      { rendererFactory: capturingFactory().factory },
    )
    expect(result.ok).toBe(true)
    return result as SceneRenderSuccess
  }

  it('physical preset three-quarter and explicit editor yaw +45/-20 produce identical matrices and PNG', async () => {
    const preset = await renderRaw({
      baseRevision: 0, view: 'three-quarter', cameraMode: 'physical',
    })
    const explicit = await renderRaw({
      baseRevision: 0, yawDegrees: 45, tiltDegrees: -20, cameraMode: 'physical',
    })
    expect(preset.camera).toBeDefined()
    expect(explicit.camera).toEqual(preset.camera)
    expect(explicit.viewMatrix).toEqual(preset.viewMatrix)
    expect(explicit.projectionMatrix).toEqual(preset.projectionMatrix)
    expect(explicit.projectionMatrix[11]).toBe(-1)
    expect(explicit.png).toBe(preset.png)
    expect(explicit.framing).toEqual(preset.framing)
    // Explicit physical yaw is editor yaw: heading metadata is its negation.
    expect(explicit.renderHeadingDegrees).toBe(-45)
    expect(explicit.framing.yawDegrees).toBe(45)
    expect(explicit.camera!.position.x).toBeGreaterThan(explicit.camera!.target.x)
  })

  it('physical overhead and both side presets match explicit editor angles', async () => {
    const topPreset = await renderRaw({
      baseRevision: 0, view: 'top', cameraMode: 'physical',
    })
    const topExplicit = await renderRaw({
      baseRevision: 0, yawDegrees: 0, tiltDegrees: -90, cameraMode: 'physical',
    })
    expect(topExplicit.viewMatrix).toEqual(topPreset.viewMatrix)
    expect(topExplicit.projectionMatrix).toEqual(topPreset.projectionMatrix)
    expect(topExplicit.png).toBe(topPreset.png)
    expect(topExplicit.camera!.position.y).toBeGreaterThan(topExplicit.camera!.target.y)

    const leftPreset = await renderRaw({
      baseRevision: 0, view: 'left', cameraMode: 'physical',
    })
    const leftExplicit = await renderRaw({
      baseRevision: 0, yawDegrees: 90, tiltDegrees: 0, cameraMode: 'physical',
    })
    expect(leftExplicit.viewMatrix).toEqual(leftPreset.viewMatrix)
    expect(leftExplicit.camera!.position.x).toBeGreaterThan(leftExplicit.camera!.target.x)

    const rightPreset = await renderRaw({
      baseRevision: 0, view: 'right', cameraMode: 'physical',
    })
    const rightExplicit = await renderRaw({
      baseRevision: 0, yawDegrees: -90, tiltDegrees: 0, cameraMode: 'physical',
    })
    expect(rightExplicit.viewMatrix).toEqual(rightPreset.viewMatrix)
    expect(rightExplicit.camera!.position.x).toBeLessThan(rightExplicit.camera!.target.x)
    expect(rightPreset.viewMatrix).not.toEqual(leftPreset.viewMatrix)
  })

  it('legacy preset and explicit heading still agree, with orthographic matrices reported', async () => {
    const preset = await renderRaw({
      baseRevision: 0, view: 'three-quarter',
    })
    const explicit = await renderRaw({
      baseRevision: 0, yawDegrees: -45, tiltDegrees: -20,
    })
    expect(preset.rasterProjection).toBe('orthographic')
    expect(preset.camera).toBeUndefined()
    expect(preset.viewMatrix).toHaveLength(16)
    expect(preset.projectionMatrix).toHaveLength(16)
    expect(preset.projectionMatrix[11]).toBe(0)
    expect(explicit.viewMatrix).toEqual(preset.viewMatrix)
    expect(explicit.projectionMatrix).toEqual(preset.projectionMatrix)
    expect(explicit.png).toBe(preset.png)
    expect(explicit.renderHeadingDegrees).toBe(-45)
    expect(explicit.framing.yawDegrees).toBe(45)
  })
})

describe('physical cameraMode (R02)', () => {
  function capturingFactory() {
    const renderer = new FrameRenderer()
    return {
      renderer,
      factory: () => renderer as unknown as THREE.WebGLRenderer,
    }
  }

  function depthDocument(): ProjectDocument {
    return createProject({
      id: 'project-physical-depth',
      name: 'Physical depth',
      parts: [
        boxPart('part-near', { x: -1.5, y: 0, z: -4 }),
        boxPart('part-far', { x: 1.5, y: 0, z: -8 }),
      ],
    })
  }

  it('parses cameraMode=physical and rejects bad modes and ortho conflicts', () => {
    expect(parseSceneRenderRequest({ baseRevision: 0 })).not.toHaveProperty('cameraMode')
    expect(parseSceneRenderRequest({
      baseRevision: 0, cameraMode: 'physical', fovDegrees: 60,
    })).toMatchObject({ cameraMode: 'physical', fovDegrees: 60 })
    for (const value of [
      { baseRevision: 0, cameraMode: 'isometric' },
      { baseRevision: 0, cameraMode: 3 },
      { baseRevision: 0, cameraMode: 'physical', projection: 'orthographic' },
    ]) {
      try {
        parseSceneRenderRequest(value)
        expect.unreachable(`expected rejection for ${JSON.stringify(value)}`)
      } catch (error) {
        expect(error).toBeInstanceOf(SceneRenderError)
        expect((error as SceneRenderError).code).toBe('invalid-arguments')
      }
    }
  })

  it('physical mode: depth-dependent pixel widths and bounds agree with camera metadata', async () => {
    stubCanvas()
    const doc = depthDocument()
    const capture = capturingFactory()
    const result = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 64, height: 64,
        yawDegrees: 0, tiltDegrees: 0, cameraMode: 'physical', fovDegrees: 60,
      }),
      { rendererFactory: capture.factory },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.rasterProjection).toBe('perspective')
    expect(result.camera).toBeDefined()
    const metadata = result.camera!
    expect(metadata).toMatchObject({ mode: 'physical', fovDegrees: 60, aspect: 1 })

    const camera = capture.renderer.camera as THREE.PerspectiveCamera
    expect(camera).toBeInstanceOf(THREE.PerspectiveCamera)
    expect(camera.fov).toBe(metadata.fovDegrees)
    expect(camera.aspect).toBeCloseTo(metadata.aspect, 12)
    expect(camera.near).toBe(metadata.near)
    expect(camera.far).toBe(metadata.far)
    expect(camera.position.x).toBeCloseTo(metadata.position.x, 9)
    expect(camera.position.y).toBeCloseTo(metadata.position.y, 9)
    expect(camera.position.z).toBeCloseTo(metadata.position.z, 9)
    expect(result.framing.projection).toBe('perspective')
    expect(result.framing.distance).toBeCloseTo(metadata.distance, 9)
    expect(result.framing.near).toBe(metadata.near)
    expect(result.framing.far).toBe(metadata.far)
    if (result.framing.projection === 'perspective') {
      expect(result.framing.fovDegrees).toBe(60)
    }
    camera.updateMatrixWorld(true)

    // Every cube corner projects inside the frustum (aspect-safe fit) and
    // between the clip planes, per the returned metadata.
    const centers = [
      { x: -1.5, y: 0, z: -4 },
      { x: 1.5, y: 0, z: -8 },
    ]
    for (const center of centers) {
      for (const dx of [-0.5, 0.5]) {
        for (const dy of [-0.5, 0.5]) {
          for (const dz of [-0.5, 0.5]) {
            const projected = new THREE.Vector3(
              center.x + dx, center.y + dy, center.z + dz,
            ).project(camera)
            expect(Math.abs(projected.x)).toBeLessThanOrEqual(1 + 1e-9)
            expect(Math.abs(projected.y)).toBeLessThanOrEqual(1 + 1e-9)
            expect(projected.z).toBeGreaterThanOrEqual(-1)
            expect(projected.z).toBeLessThanOrEqual(1)
          }
        }
      }
    }

    // Equal cubes at different depths project to different widths; the
    // ratio measured through the captured camera equals the ratio of the
    // metadata camera depths to the cube centres.
    const widthAt = (center: typeof centers[number]): number => {
      const left = new THREE.Vector3(center.x - 0.5, center.y, center.z).project(camera)
      const right = new THREE.Vector3(center.x + 0.5, center.y, center.z).project(camera)
      return right.x - left.x
    }
    const depthOf = (center: typeof centers[number]): number => {
      const toCenter = new THREE.Vector3(center.x, center.y, center.z).sub(camera.position)
      const forward = new THREE.Vector3()
      camera.getWorldDirection(forward)
      return toCenter.dot(forward)
    }
    const nearWidth = widthAt(centers[0])
    const farWidth = widthAt(centers[1])
    expect(nearWidth).toBeGreaterThan(farWidth * 1.5)
    expect(nearWidth / farWidth).toBeCloseTo(depthOf(centers[1]) / depthOf(centers[0]), 6)
  })

  it('physical yaw orbits the camera from +Z toward +X (left preset puts camera on +X)', async () => {
    stubCanvas()
    const doc = depthDocument()
    const capture = capturingFactory()
    const result = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 64, height: 64, view: 'left', cameraMode: 'physical',
      }),
      { rendererFactory: capture.factory },
    )
    expect(result.ok).toBe(true)
    if (!result.ok || result.camera === undefined) return
    expect(result.camera.position.x).toBeGreaterThan(result.camera.target.x)
    expect(result.camera.position.z).toBeCloseTo(result.camera.target.z, 6)
    const camera = capture.renderer.camera as THREE.PerspectiveCamera
    expect(camera.position.x).toBeCloseTo(result.camera.position.x, 9)
  })

  it('omitted cameraMode preserves the legacy orthographic frame byte-identically', async () => {
    stubCanvas()
    const doc = depthDocument()
    const legacyCapture = capturingFactory()
    const legacy = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 64, height: 64, yawDegrees: 0, tiltDegrees: 0,
      }),
      { rendererFactory: legacyCapture.factory },
    )
    const orthoCapture = capturingFactory()
    const ortho = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 64, height: 64, yawDegrees: 0, tiltDegrees: 0,
        projection: 'orthographic',
      }),
      { rendererFactory: orthoCapture.factory },
    )
    expect(legacy.ok && ortho.ok).toBe(true)
    if (!legacy.ok || !ortho.ok) return
    expect(legacy.rasterProjection).toBe('orthographic')
    expect(legacy.camera).toBeUndefined()
    expect(legacyCapture.renderer.camera).toBeInstanceOf(THREE.OrthographicCamera)
    expect(legacy.png).toBe(ortho.png)
  })
})

describe('named camera render (R07)', () => {
  function capturingFactory() {
    const renderer = new FrameRenderer()
    return {
      renderer,
      factory: () => renderer as unknown as THREE.WebGLRenderer,
    }
  }

  function spinnerDocument(): ProjectDocument {
    return createProject({
      id: 'project-named-camera',
      name: 'Named camera',
      parts: [boxPart('part-spinner', { x: 2, y: 1, z: 0 })],
      clips: [{
        id: 'clip-spin',
        name: 'Spin',
        endFrame: 720,
        loop: false,
        tracks: [{
          nodeId: 'part-spinner',
          keys: [
            {
              frame: 0, position: { x: 2, y: 1, z: 0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
            },
            {
              frame: 720, position: { x: 2, y: 1, z: 0 },
              rotation: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 },
            },
          ],
        }],
      }],
    })
  }

  const SAVE_MAIN = {
    type: 'save-camera',
    cameraId: 'camera-main',
    name: 'Main',
    position: { x: 2, y: 1, z: 10 },
    target: { x: 2, y: 1, z: 0 },
    projection: 'perspective',
    fovDegrees: 40,
  }

  it('renders by saved cameraId before and after archive reopen, identical', async () => {
    stubCanvas()
    const doc = spinnerDocument()
    const session = new EditorSession(doc)
    const capture = capturingFactory()
    const api = createLiveEditorApi({
      session,
      renderOptions: { rendererFactory: capture.factory },
    })

    const saved = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [SAVE_MAIN],
    })
    expect(saved).toMatchObject({ ok: true, revision: 1 })

    const before = await api.renderScene({
      baseRevision: 1, width: 64, height: 64,
      clipId: 'clip-spin', frame: 0, cameraId: 'camera-main',
    })
    expect(before.ok).toBe(true)
    if (!before.ok) return
    expect(before.rasterProjection).toBe('perspective')
    expect(before.cameraId).toBe('camera-main')
    expect(before.fixedCamera).toMatchObject({
      mode: 'explicit',
      projection: 'perspective',
      fovDegrees: 40,
      position: { x: 2, y: 1, z: 10 },
    })

    // Reopen through the native archive and render again by id.
    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    const reopenedSession = new EditorSession(reopened)
    const reopenedApi = createLiveEditorApi({
      session: reopenedSession,
      renderOptions: { rendererFactory: capturingFactory().factory },
    })
    const afterReopen = await reopenedApi.renderScene({
      baseRevision: 0, width: 64, height: 64,
      clipId: 'clip-spin', frame: 0, cameraId: 'camera-main',
    })
    expect(afterReopen.ok).toBe(true)
    if (!afterReopen.ok) return
    expect(afterReopen.fixedCamera).toEqual(before.fixedCamera)
    expect(afterReopen.viewMatrix).toEqual(before.viewMatrix)
    expect(afterReopen.projectionMatrix).toEqual(before.projectionMatrix)
    expect(afterReopen.png).toBe(before.png)
  })

  it('replace updates subsequent renders; remove makes the id unknown-camera', async () => {
    stubCanvas()
    const session = new EditorSession(spinnerDocument())
    const api = createLiveEditorApi({
      session,
      renderOptions: { rendererFactory: capturingFactory().factory },
    })
    expect(api.execute({
      dslVersion: 1, baseRevision: 0, commands: [SAVE_MAIN],
    })).toMatchObject({ ok: true, revision: 1 })

    const replaced = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [{
        ...SAVE_MAIN,
        replace: true,
        position: { x: 12, y: 1, z: 0 },
        target: { x: 2, y: 1, z: 0 },
      }],
    })
    expect(replaced).toMatchObject({ ok: true, revision: 2 })
    const afterReplace = await api.renderScene({
      baseRevision: 2, width: 64, height: 64,
      clipId: 'clip-spin', frame: 0, cameraId: 'camera-main',
    })
    expect(afterReplace.ok).toBe(true)
    if (!afterReplace.ok) return
    expect(afterReplace.fixedCamera!.position).toEqual({ x: 12, y: 1, z: 0 })

    const removed = api.execute({
      dslVersion: 1,
      baseRevision: 2,
      commands: [{
        type: 'save-camera',
        cameraId: 'camera-main',
        remove: true,
      }],
    })
    expect(removed).toMatchObject({ ok: true, revision: 3 })

    const gone = await api.renderScene({
      baseRevision: 3, width: 64, height: 64, cameraId: 'camera-main',
    })
    expect(gone).toMatchObject({ ok: false, code: 'unknown-camera' })
    if (!gone.ok) expect(gone.message).toContain('camera-main')

    const removeUnknown = api.execute({
      dslVersion: 1,
      baseRevision: 3,
      commands: [{
        type: 'save-camera',
        cameraId: 'camera-main',
        remove: true,
      }],
    })
    expect(removeUnknown.ok ? [] : removeUnknown.issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-camera',
        path: 'commands[0].cameraId',
        commandIndex: 0,
        field: 'cameraId',
      }),
    )

    // Replace requires an existing record: replacing the removed id
    // rejects unknown-camera and rolls back the whole batch.
    const docBeforeReplaceUnknown = session.document
    const replaceUnknown = api.execute({
      dslVersion: 1,
      baseRevision: 3,
      commands: [
        {
          type: 'save-camera',
          cameraId: 'camera-other',
          name: 'Other',
          position: { x: 0, y: 0, z: 10 },
          target: { x: 0, y: 0, z: 0 },
        },
        { ...SAVE_MAIN, replace: true },
      ],
    })
    expect(replaceUnknown.ok ? [] : replaceUnknown.issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-camera',
        path: 'commands[1].cameraId',
        commandIndex: 1,
        field: 'cameraId',
      }),
    )
    expect(session.document).toBe(docBeforeReplaceUnknown)
    expect(session.revision).toBe(3)
  })

  it('rejects cameraId mixed with fit controls at parse', () => {
    for (const raw of [
      { baseRevision: 0, cameraId: 'camera-main', cameraMode: 'physical' },
      { baseRevision: 0, cameraId: 'camera-main', view: 'front' },
      { baseRevision: 0, cameraId: 'camera-main', yawDegrees: 10 },
      {
        baseRevision: 0,
        cameraId: 'camera-main',
        camera: {
          position: { x: 0, y: 0, z: 10 },
          target: { x: 0, y: 0, z: 0 },
        },
      },
    ]) {
      try {
        parseSceneRenderRequest(raw)
        expect.unreachable('expected cameraId conflict rejection')
      } catch (error) {
        expect(error).toBeInstanceOf(SceneRenderError)
        expect((error as SceneRenderError).code).toBe('invalid-arguments')
      }
    }
    expect(parseSceneRenderRequest({
      baseRevision: 0, cameraId: 'camera-main',
    })).toMatchObject({ cameraId: 'camera-main' })
  })
})

describe('edge outlines (R11)', () => {
  function capturingFactory() {
    const renderer = new FrameRenderer()
    return {
      renderer,
      factory: () => renderer as unknown as THREE.WebGLRenderer,
    }
  }

  function outlineDocument(): ProjectDocument {
    return createProject({
      id: 'project-outline',
      name: 'Outline',
      parts: [
        boxPart('part-box', { x: 0, y: 0.5, z: 0 }),
        {
          ...createPart({
            id: 'part-drum',
            name: 'Drum',
            mesh: createPrimitiveMesh('cylinder', { idPrefix: 'part-drum' }),
            transform: {
              position: { x: 4, y: 0.5, z: 0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
              scale: { x: 1, y: 1, z: 1 },
              pivot: { x: 0, y: 0, z: 0 },
            },
          }),
        },
      ],
    })
  }

  it('outline on: crease/boundary segments present, no quad diagonals; omitted/false legacy identical', async () => {
    stubCanvas()
    const doc = outlineDocument()
    const base = { baseRevision: 0, width: 64, height: 64 }

    const outlinedCapture = capturingFactory()
    const outlined = await renderScenePng(
      doc, 0, parseSceneRenderRequest({ ...base, outline: true }),
      { rendererFactory: outlinedCapture.factory },
    )
    expect(outlined.ok).toBe(true)
    if (!outlined.ok) return
    expect(outlined.outline).toBe(true)

    const segments = outlinedCapture.renderer.lineSegments
    expect(segments.length).toBeGreaterThan(0)
    const endpoints = segments.flat()
    expect(endpoints.length).toBeGreaterThan(0)
    expect(endpoints.length % 2).toBe(0)
    // Octagonal rim present: some segment lies purely along X or Z at drum top height.
    const hasHorizontalSegment = segments.some((segment) =>
      segment.some((point, i) =>
        i + 1 < segment.length
        && Math.abs(point.y - segment[i + 1].y) < 1e-9
        && Math.hypot(point.x - segment[i + 1].x, point.z - segment[i + 1].z) > 0.1
        && point.y > 0.9))
    expect(hasHorizontalSegment).toBe(true)
    // No diagonal across the box top quad: the (±.5,.5,±.5) corner pair
    // must never appear as one segment's two endpoints.
    const hasDiagonal = segments.some((segment) => {
      for (let i = 0; i + 1 < segment.length; i += 2) {
        const a = segment[i]
        const b = segment[i + 1]
        const isTopPair =
          Math.abs(Math.abs(a.x) - 0.5) < 1e-9
          && Math.abs(Math.abs(a.z) - 0.5) < 1e-9
          && Math.abs(a.y - 1) < 1e-9
          && Math.abs(Math.abs(b.x) - 0.5) < 1e-9
          && Math.abs(Math.abs(b.z) - 0.5) < 1e-9
          && Math.abs(b.y - 1) < 1e-9
        if (isTopPair && Math.abs(a.x - b.x) > 0.9 && Math.abs(a.z - b.z) > 0.9) {
          return true
        }
      }
      return false
    })
    expect(hasDiagonal).toBe(false)

    // Omitted and explicit false: no line objects, legacy PNG identical.
    for (const extra of [{}, { outline: false }]) {
      const capture = capturingFactory()
      const plain = await renderScenePng(
        doc, 0, parseSceneRenderRequest({ ...base, ...extra }),
        { rendererFactory: capture.factory },
      )
      expect(plain.ok).toBe(true)
      if (!plain.ok) return
      expect(plain.outline).toBe(false)
      expect(capture.renderer.lineSegments).toEqual([])
      expect(plain.png).toBe(outlined.png)
    }
  })

  it('rejects non-boolean outline at parse', () => {
    try {
      parseSceneRenderRequest({ baseRevision: 0, outline: 'yes' })
      expect.unreachable('expected outline boolean rejection')
    } catch (error) {
      expect(error).toBeInstanceOf(SceneRenderError)
      expect((error as SceneRenderError).code).toBe('invalid-arguments')
      expect((error as SceneRenderError).message).toContain('outline')
    }
  })
})

describe('previewBatch render (V06)', () => {
  function capturingFactory() {
    const renderer = new FrameRenderer()
    return {
      renderer,
      factory: () => renderer as unknown as THREE.WebGLRenderer,
    }
  }

  function hingeDocument(): ProjectDocument {
    const door = createPart({
      id: 'part-door',
      name: 'Door',
      transform: {
        position: { x: 0, y: 1, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-door' }),
    })
    return createProject({
      id: 'project-hinge',
      name: 'Hinge',
      parts: [door, boxPart('part-frame', { x: 3, y: 0.5, z: 0 })],
    })
  }

  function hingePreview(degrees: number, extra: object[] = []) {
    const half = (degrees * Math.PI) / 360
    return {
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-part',
          partId: 'part-door',
          rotation: { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) },
        },
        ...extra,
      ],
    }
  }

  it('renders two hinge angles at identical revision without touching the session', async () => {
    stubCanvas()
    const doc = hingeDocument()
    const session = new EditorSession(doc)
    const selection = { partIds: ['part-frame'], groupIds: [], faceIds: [] }
    const api = createLiveEditorApi({
      session,
      getSelection: () => selection,
      renderOptions: { rendererFactory: capturingFactory().factory },
    })
    const committedCapture = capturingFactory()
    const committedApi = createLiveEditorApi({
      session,
      renderOptions: { rendererFactory: committedCapture.factory },
    })
    void api

    const committed = await committedApi.renderScene({
      baseRevision: 0, width: 64, height: 64,
    })
    expect(committed.ok).toBe(true)
    const committedMatrix = committedCapture.renderer.partMatrices.get('part-door')!
    expect(committedMatrix).toBeDefined()

    const capture45 = capturingFactory()
    const api45 = createLiveEditorApi({
      session,
      getSelection: () => selection,
      renderOptions: { rendererFactory: capture45.factory },
    })
    const preview45 = await api45.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: hingePreview(45),
    })
    expect(preview45.ok).toBe(true)
    if (preview45.ok) expect(preview45.revision).toBe(0)
    const matrix45 = capture45.renderer.partMatrices.get('part-door')!
    expect(matrix45).toBeDefined()
    expect(matrix45).not.toEqual(committedMatrix)

    const capture90 = capturingFactory()
    const api90 = createLiveEditorApi({
      session,
      getSelection: () => selection,
      renderOptions: { rendererFactory: capture90.factory },
    })
    const preview90 = await api90.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: hingePreview(90),
    })
    expect(preview90.ok).toBe(true)
    const matrix90 = capture90.renderer.partMatrices.get('part-door')!
    expect(matrix90).not.toEqual(matrix45)
    expect(matrix90).not.toEqual(committedMatrix)

    // Discarded working copy: committed document, revision, history and
    // selection are untouched after both previews.
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(selection).toEqual({ partIds: ['part-frame'], groupIds: [], faceIds: [] })
    const inspected = api45.inspect()
    expect(inspected.parts.find((part) => part.id === 'part-door')?.rotation)
      .toEqual({ x: 0, y: 0, z: 0, w: 1 })
  })

  it('rejects unsupported preview commands by index and stale preview envelopes', async () => {
    stubCanvas()
    const doc = hingeDocument()
    const session = new EditorSession(doc)
    const api = createLiveEditorApi({
      session,
      renderOptions: { rendererFactory: capturingFactory().factory },
    })

    const unsupported = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      // V07 widened the allowlist (add-part is now previewable), and
      // 4m0.7 added deletes/reparent; a clip deletion remains the
      // unsupported-by-index example.
      previewBatch: hingePreview(45, [{
        type: 'delete-clip',
        clipId: 'clip-none',
      }]),
    })
    expect(unsupported).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!unsupported.ok) expect(unsupported.message).toContain('commands[1].type')

    const stale = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: { ...hingePreview(45), baseRevision: 99 },
    })
    expect(stale).toMatchObject({ ok: false, code: 'stale-revision' })

    const unknownPart = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: {
        dslVersion: 1,
        baseRevision: 0,
        commands: [{
          type: 'transform-part',
          partId: 'part-missing',
          position: { x: 1, y: 0, z: 0 },
        }],
      },
    })
    expect(unknownPart.ok).toBe(false)
    if (!unknownPart.ok) expect(unknownPart.message).toContain('commands[0].partId')

    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})

describe('preview additive paint and keys (V07)', () => {
  function capturingFactory() {
    const renderer = new FrameRenderer()
    return {
      renderer,
      factory: () => renderer as unknown as THREE.WebGLRenderer,
    }
  }

  function paintedDocument(): ProjectDocument {
    return {
      ...createSampleDocument(),
      clips: [{
        id: 'clip-preview',
        name: 'Preview',
        endFrame: 2880,
        loop: false,
        tracks: [],
      }],
    }
  }

  const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }

  function additiveBatch() {
    return {
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'add-part',
          partId: 'part-preview-added',
          primitive: 'box',
          position: { x: 0, y: 1, z: 2 },
        },
        {
          type: 'fill-face',
          faceId: 'face-wall-front',
          color: [9, 9, 9, 255],
        },
        {
          type: 'set-key',
          clipId: 'clip-preview',
          nodeId: 'part-wall',
          frame: 720,
          position: { x: 5, y: 0, z: 0 },
          rotation: IDENTITY,
        },
      ],
    }
  }

  it('add-part, fill-face and set-key appear in the preview render only', async () => {
    stubCanvas()
    const doc = paintedDocument()
    const session = new EditorSession(doc)
    const texture = doc.textures[0]
    const pixelsBefore = Uint8Array.from(texture.pixels)
    const capture = capturingFactory()
    const api = createLiveEditorApi({
      session,
      renderOptions: { rendererFactory: capture.factory },
    })

    // Committed sampled pose at frame 720 (no keys yet): wall at rest.
    const committedCapture = capturingFactory()
    const committedApi = createLiveEditorApi({
      session,
      renderOptions: { rendererFactory: committedCapture.factory },
    })
    const committed = await committedApi.renderScene({
      baseRevision: 0, width: 64, height: 64,
      clipId: 'clip-preview', frame: 720,
    })
    expect(committed.ok).toBe(true)
    const restMatrix = committedCapture.renderer.partMatrices.get('part-wall')!
    expect(restMatrix).toBeDefined()

    const preview = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      clipId: 'clip-preview', frame: 720,
      previewBatch: additiveBatch(),
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    const digest = preview.previewDigest!
    expect(digest).toMatch(/^[0-9a-f]{64}$/)
    // Additive geometry drawn; sampled preview key moves the wall.
    expect(capture.renderer.partMatrices.has('part-preview-added')).toBe(true)
    const previewMatrix = capture.renderer.partMatrices.get('part-wall')!
    expect(previewMatrix).not.toEqual(restMatrix)
    expect(Math.abs(previewMatrix[12] - 5)).toBeLessThan(0.01)

    // Committed state untouched: same document object, pixels, clip, revision.
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(doc.textures[0].pixels).toBe(texture.pixels)
    expect(Array.from(doc.textures[0].pixels)).toEqual(Array.from(pixelsBefore))
    expect(doc.clips[0].tracks).toHaveLength(0)
    expect(doc.parts.some((part) => part.id === 'part-preview-added')).toBe(false)

    // The reviewed batch commits through the ordinary digest path: the
    // same planner paint now lands on the committed texture.
    const committedBatch = api.execute({
      ...additiveBatch(),
      previewDigest: digest,
    })
    expect(committedBatch.ok).toBe(true)
    const painted = session.document.textures[0].pixels
    const hasFill = [...painted].some((_, i) => i % 4 === 0
      && painted[i] === 9 && painted[i + 1] === 9 && painted[i + 2] === 9)
    expect(hasFill).toBe(true)
  })

  it('a failing last edit leaks no prior pixels or ids', async () => {
    stubCanvas()
    const doc = paintedDocument()
    const session = new EditorSession(doc)
    const texture = doc.textures[0]
    const pixelsBefore = Uint8Array.from(texture.pixels)
    const api = createLiveEditorApi({
      session,
      renderOptions: { rendererFactory: capturingFactory().factory },
    })

    const rejected = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: {
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'add-part',
            partId: 'part-leaked',
            primitive: 'box',
            position: { x: 0, y: 1, z: 2 },
          },
          {
            type: 'fill-face',
            faceId: 'face-wall-front',
            color: [250, 0, 250, 255],
          },
          {
            type: 'transform-part',
            partId: 'part-missing',
            position: { x: 1, y: 0, z: 0 },
          },
        ],
      },
    })
    expect(rejected).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!rejected.ok) expect(rejected.message).toContain('commands[2].partId')

    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(doc.textures[0].pixels).toBe(texture.pixels)
    expect(Array.from(doc.textures[0].pixels)).toEqual(Array.from(pixelsBefore))
    expect(doc.parts.some((part) => part.id === 'part-leaked')).toBe(false)
  })

  it('animate-rotation keys sample in preview; non-allowlisted commands reject by index', async () => {
    stubCanvas()
    const doc = paintedDocument()
    const session = new EditorSession(doc)
    const capture = capturingFactory()
    const api = createLiveEditorApi({
      session,
      renderOptions: { rendererFactory: capture.factory },
    })

    const preview = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      clipId: 'clip-preview', frame: 144,
      previewBatch: {
        dslVersion: 1,
        baseRevision: 0,
        commands: [{
          type: 'animate-rotation',
          clipId: 'clip-preview',
          nodeId: 'part-wall',
          axis: 'y',
          turns: 1,
          startFrame: 0,
          endFrame: 288,
        }],
      },
    })
    expect(preview.ok).toBe(true)
    const matrix = capture.renderer.partMatrices.get('part-wall')!
    // Half a turn at frame 144: the wall's local +X axis now points -X.
    expect(matrix[0]).toBeLessThan(-0.9)
    expect(doc.clips[0].tracks).toHaveLength(0)
    expect(session.document).toBe(doc)

    const excluded = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: {
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'transform-part',
            partId: 'part-wall',
            position: { x: 1, y: 0, z: 0 },
          },
          {
            // delete-part is previewable since 4m0.7; delete-clip remains
            // outside the preview allowlist.
            type: 'delete-clip',
            clipId: 'clip-preview',
          },
        ],
      },
    })
    expect(excluded).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!excluded.ok) expect(excluded.message).toContain('commands[1].type')
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
  })

  it('draw-face-shapes previews paint only and commits via its digest (P01)', async () => {
    stubCanvas()
    const doc = paintedDocument()
    const session = new EditorSession(doc)
    const pixelsBefore = Uint8Array.from(doc.textures[0].pixels)
    const api = createLiveEditorApi({
      session,
      renderOptions: { rendererFactory: capturingFactory().factory },
    })
    const batch = {
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'draw-face-shapes',
        faceId: 'face-wall-front',
        shapes: [
          {
            kind: 'filled-rectangle',
            start: { x: 0, y: 0 },
            end: { x: 1, y: 1 },
            color: [8, 8, 8, 255],
          },
          {
            kind: 'line',
            start: { x: 0, y: 0 },
            end: { x: 1, y: 1 },
            color: [7, 7, 7, 255],
          },
        ],
      }],
    }
    const preview = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: batch,
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(session.document).toBe(doc)
    expect(Array.from(doc.textures[0].pixels)).toEqual(Array.from(pixelsBefore))

    const committed = api.execute({ ...batch, previewDigest: preview.previewDigest })
    expect(committed.ok).toBe(true)
    const painted = session.document.textures[0].pixels
    const hasTexel = (r: number) => [...painted]
      .some((_, i) => i % 4 === 0 && painted[i] === r && painted[i + 1] === r)
    expect(hasTexel(8)).toBe(true)
    expect(hasTexel(7)).toBe(true)
  })

  it('paint-pattern previews window-grid paint only and commits via digest (P02)', async () => {
    stubCanvas()
    const doc = paintedDocument()
    const session = new EditorSession(doc)
    const pixelsBefore = Uint8Array.from(doc.textures[0].pixels)
    const api = createLiveEditorApi({
      session,
      renderOptions: { rendererFactory: capturingFactory().factory },
    })
    const batch = {
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'paint-pattern',
        faceId: 'face-wall-front',
        pattern: 'window-grid',
        color: [6, 6, 6, 255],
        columns: 1,
        rows: 1,
      }],
    }
    const preview = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: batch,
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(session.document).toBe(doc)
    expect(Array.from(doc.textures[0].pixels)).toEqual(Array.from(pixelsBefore))

    const committed = api.execute({ ...batch, previewDigest: preview.previewDigest })
    expect(committed.ok).toBe(true)
    const painted = session.document.textures[0].pixels
    const hasTexel = [...painted]
      .some((_, i) => i % 4 === 0 && painted[i] === 6 && painted[i + 1] === 6)
    expect(hasTexel).toBe(true)
  })

  it('industrial-panels previews seeded patches only and commits via digest (P03)', async () => {
    stubCanvas()
    const doc = paintedDocument()
    const session = new EditorSession(doc)
    const pixelsBefore = Uint8Array.from(doc.textures[0].pixels)
    const api = createLiveEditorApi({
      session,
      renderOptions: { rendererFactory: capturingFactory().factory },
    })
    const batch = {
      dslVersion: 1,
      baseRevision: 0,
      commands: [{
        type: 'industrial-panels',
        faceId: 'face-wall-front',
        seed: 7,
        density: 1,
        palette: [[5, 5, 5, 255], [6, 6, 6, 255]],
        pitch: 1,
      }],
    }
    const preview = await api.renderScene({
      baseRevision: 0, width: 64, height: 64,
      previewBatch: batch,
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(session.document).toBe(doc)
    expect(Array.from(doc.textures[0].pixels)).toEqual(Array.from(pixelsBefore))

    const committed = api.execute({ ...batch, previewDigest: preview.previewDigest })
    expect(committed.ok).toBe(true)
    const painted = session.document.textures[0].pixels
    const hasPal = (value: number) => [...painted]
      .some((_, i) => i % 4 === 0 && painted[i] === value && painted[i + 1] === value)
    expect(hasPal(5)).toBe(true)
    expect(hasPal(6)).toBe(true)
  })
})

describe('isolate subjects (V05)', () => {
  function capturingFactory() {
    const renderer = new FrameRenderer()
    return {
      renderer,
      factory: () => renderer as unknown as THREE.WebGLRenderer,
    }
  }

  function frigateDocument(): ProjectDocument {
    const hull = createPart({
      id: 'part-hull',
      name: 'Hull',
      parentGroupId: 'g-frigate',
      transform: {
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 4, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-hull' }),
    })
    const wing = createPart({
      id: 'part-wing',
      name: 'Wing',
      parentGroupId: 'g-frigate',
      transform: {
        position: { x: 0, y: 0.5, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 2 },
        pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-wing' }),
    })
    return createProject({
      id: 'project-isolate',
      name: 'Isolate',
      groups: [createGroup({ id: 'g-frigate', name: 'Frigate' })],
      parts: [
        hull,
        wing,
        boxPart('part-rock', { x: 0, y: 0, z: 5 }),
        boxPart('part-distant', { x: 30, y: 0, z: -30 }),
      ],
    })
  }

  const FRAMED = {
    baseRevision: 0,
    width: 64,
    height: 64,
    cameraMode: 'physical',
    targetGroupIds: ['g-frigate'],
  }

  it('isolates the frigate at the same framing with surroundings drawn otherwise', async () => {
    stubCanvas()
    const session = new EditorSession(frigateDocument())

    const surroundings = capturingFactory()
    const surroundingsApi = createLiveEditorApi({
      session,
      renderOptions: { rendererFactory: surroundings.factory },
    })
    const framed = await surroundingsApi.renderScene({ ...FRAMED })
    expect(framed.ok).toBe(true)
    if (!framed.ok) return
    expect([...surroundings.renderer.partMatrices.keys()].sort()).toEqual([
      'part-distant',
      'part-hull',
      'part-rock',
      'part-wing',
    ])
    expect(framed.isolatedNodeIds).toBeUndefined()

    const isolatedCapture = capturingFactory()
    const isolatedApi = createLiveEditorApi({
      session,
      renderOptions: { rendererFactory: isolatedCapture.factory },
    })
    const isolated = await isolatedApi.renderScene({
      ...FRAMED,
      isolateNodeIds: ['g-frigate'],
    })
    expect(isolated.ok).toBe(true)
    if (!isolated.ok) return
    expect([...isolatedCapture.renderer.partMatrices.keys()].sort()).toEqual([
      'part-hull',
      'part-wing',
    ])
    // Framing/camera are identical: isolation filters drawing only.
    expect(isolated.framing).toEqual(framed.framing)
    expect(isolated.camera).toEqual(framed.camera)
    expect(isolated.viewMatrix).toEqual(framed.viewMatrix)
    expect(isolated.isolatedNodeIds).toEqual(['g-frigate'])

    // Session state untouched by either render.
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rejects unknown isolate ids and non-physical isolation by name', async () => {
    stubCanvas()
    const session = new EditorSession(frigateDocument())
    const api = createLiveEditorApi({
      session,
      renderOptions: { rendererFactory: capturingFactory().factory },
    })
    const unknown = await api.renderScene({
      ...FRAMED,
      isolateNodeIds: ['part-missing'],
    })
    expect(unknown).toMatchObject({ ok: false, code: 'unknown-node' })
    if (!unknown.ok) expect(unknown.message).toContain('part-missing')
    expect(session.revision).toBe(0)

    try {
      parseSceneRenderRequest({
        baseRevision: 0, isolateNodeIds: ['g-frigate'],
      })
      expect.unreachable('expected physical-mode requirement')
    } catch (error) {
      expect(error).toBeInstanceOf(SceneRenderError)
      expect((error as SceneRenderError).message).toContain('isolateNodeIds')
    }
    try {
      parseSceneRenderRequest({
        baseRevision: 0, cameraMode: 'physical', isolateNodeIds: [],
      })
      expect.unreachable('expected non-empty isolateNodeIds')
    } catch (error) {
      expect(error).toBeInstanceOf(SceneRenderError)
      expect((error as SceneRenderError).message).toContain('isolateNodeIds')
    }
  })
})

describe('contact sheet views (V03)', () => {
  function capturingFactory() {
    const renderer = new FrameRenderer()
    return {
      renderer,
      factory: () => renderer as unknown as THREE.WebGLRenderer,
    }
  }

  function sheetDocument(): ProjectDocument {
    return createProject({
      id: 'project-sheet',
      name: 'Sheet',
      cameras: [{
        id: 'camera-main',
        name: 'Main',
        position: { x: 0, y: 0, z: 10 },
        target: { x: 0, y: 0, z: 0 },
        projection: 'perspective',
        fovDegrees: 60,
      }],
      parts: [boxPart('part-box', { x: 0, y: 0.5, z: 0 })],
    })
  }

  it('returns one PNG for front/three-quarter/right/top in row-major order', async () => {
    stubCanvas()
    const capture = capturingFactory()
    const result = await renderScenePng(
      sheetDocument(), 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 64, height: 64,
        views: [
          { view: 'front' },
          { view: 'three-quarter' },
          { view: 'right' },
          { view: 'top' },
        ],
      }),
      { rendererFactory: capture.factory },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.width).toBe(128)
    expect(result.height).toBe(128)
    expect(result.columns).toBe(2)
    expect(result.cells).toHaveLength(4)
    expect(result.cells!.map((cell) => cell.view)).toEqual([
      'front',
      'three-quarter',
      'right',
      'top',
    ])
    expect(result.cells!.map((cell) => [cell.x, cell.y])).toEqual([
      [0, 0],
      [64, 0],
      [0, 64],
      [64, 64],
    ])
    // Composite decodes to the sheet dimensions.
    const decoded = decodePng(Uint8Array.from(Buffer.from(result.png, 'base64')))
    expect([decoded.width, decoded.height]).toEqual([128, 128])
    // Four cell renders were captured in order. Legacy preset cells share
    // the fixed tilt camera and differ by pivot heading, so front/right
    // (both tilt 0) share a camera position while headings differ.
    expect(capture.renderer.cameras).toHaveLength(4)
    const positions = capture.renderer.cameras.map((camera) => [...camera.position.toArray()])
    expect(new Set(positions.map((p) => p.join(','))).size).toBe(3)
    expect(result.cells!.map((cell) => cell.renderHeadingDegrees)).toEqual([0, -45, 90, 0])
    expect(result.cells!.map((cell) => cell.framing.tiltDegrees)).toEqual([0, -20, 0, -90])
    expect(result.cells!.map((cell) => cell.framing.yawDegrees)).toEqual([0, 45, -90, 0])
    // Per-cell pivot headings are visible in the captured part matrices:
    // three-quarter and right rotate the subject, front/top (heading 0)
    // coincide in world matrices and differ only by camera tilt above.
    const matrices = capture.renderer.partMatrixHistory
      .map((entry) => entry.get('part-box')!.join(','))
    expect(new Set(matrices).size).toBe(3)
    expect(matrices[0]).toBe(matrices[3])
    expect(matrices[1]).not.toBe(matrices[0])
    expect(matrices[2]).not.toBe(matrices[0])
    // Per-cell metadata mirrors its own render.
    expect(result.cells![0].viewMatrix).toEqual(result.viewMatrix)
  })

  it('saved cameraId view entry renders through the fixed camera', async () => {
    stubCanvas()
    const capture = capturingFactory()
    const result = await renderScenePng(
      sheetDocument(), 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 64, height: 64,
        views: [{ cameraId: 'camera-main' }],
        columns: 1,
      }),
      { rendererFactory: capture.factory },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.width).toBe(64)
    expect(result.cells).toHaveLength(1)
    expect(result.cells![0].cameraId).toBe('camera-main')
    expect(result.cells![0].fixedCamera).toMatchObject({
      mode: 'explicit',
      projection: 'perspective',
      fovDegrees: 60,
    })
    expect(result.fixedCamera).toEqual(result.cells![0].fixedCamera)
  })

  it('rejects too many views and oversized composites before rendering', () => {
    const tenViews = Array.from({ length: 10 }, () => ({ view: 'front' }))
    const cases: Array<{ raw: Record<string, unknown>; message: string }> = [
      {
        raw: { baseRevision: 0, views: tenViews },
        message: 'views',
      },
      {
        raw: {
          baseRevision: 0, width: 600, height: 64,
          views: [{ view: 'front' }, { view: 'right' }], columns: 2,
        },
        message: 'views',
      },
      {
        raw: {
          baseRevision: 0,
          views: [{ view: 'front', cameraId: 'camera-main' }],
        },
        message: 'views',
      },
      {
        raw: {
          baseRevision: 0, view: 'front',
          views: [{ view: 'front' }],
        },
        message: 'view',
      },
      {
        raw: {
          baseRevision: 0, columns: 0,
          views: [{ view: 'front' }],
        },
        message: 'columns',
      },
    ]
    for (const { raw, message } of cases) {
      try {
        parseSceneRenderRequest(raw)
        expect.unreachable(`expected rejection containing ${message}`)
      } catch (error) {
        expect(error).toBeInstanceOf(SceneRenderError)
        expect((error as SceneRenderError).code).toBe('invalid-arguments')
        expect((error as SceneRenderError).message).toContain(message)
      }
    }
  })

  it('omitted views keeps the legacy single render (no cells metadata)', async () => {
    stubCanvas()
    const result = await renderScenePng(
      sheetDocument(), 0,
      parseSceneRenderRequest({ baseRevision: 0, width: 64, height: 64 }),
      { rendererFactory: capturingFactory().factory },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.cells).toBeUndefined()
    expect(result.width).toBe(64)
  })
})

describe('compact render_preview contact sheet behavior', () => {
  function capturingFactory() {
    const renderer = new FrameRenderer()
    return {
      renderer,
      factory: () => renderer as unknown as THREE.WebGLRenderer,
    }
  }

  function tallTowerDocument(): ProjectDocument {
    const tower = createPart({
      id: 'part-tower',
      name: 'Tower',
      parentGroupId: 'g-tower',
      transform: {
        position: { x: 0, y: 2, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 0.2, y: 4, z: 0.4 },
        pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-tower' }),
    })
    const fin = createPart({
      id: 'part-fin',
      name: 'Fin',
      parentGroupId: 'g-tower',
      transform: {
        position: { x: 1.5, y: 3.5, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 0.3, y: 0.3, z: 0.8 },
        pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-fin' }),
    })
    return createProject({
      id: 'project-preview',
      name: 'Preview',
      groups: [createGroup({ id: 'g-tower', name: 'Tower' })],
      parts: [tower, fin, boxPart('part-rock', { x: 0, y: 0, z: 5 })],
    })
  }

  it('maps front/side/three-quarter orientations and shares one tall framing fit', async () => {
    stubCanvas()
    const capture = capturingFactory()
    const result = await renderScenePng(
      tallTowerDocument(), 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 64, height: 96,
        views: [
          { view: 'front' },
          { view: 'left' },
          { view: 'three-quarter' },
        ],
        columns: 3,
        targetPartIds: ['part-tower'],
        padding: 0.15,
        zoom: 1.25,
      }),
      { rendererFactory: capture.factory },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect([result.width, result.height]).toEqual([192, 96])
    expect(result.columns).toBe(3)
    const cells = result.cells!
    expect(cells.map((cell) => cell.view)).toEqual([
      'front',
      'left',
      'three-quarter',
    ])
    // side maps to the +X left preset: headings 0, -90, -45; camera yaws
    // are the negated editor yaws 0, 90, 45.
    expect(cells.map((cell) => cell.renderHeadingDegrees)).toEqual([0, -90, -45])
    expect(cells.map((cell) => cell.framing.yawDegrees)).toEqual([0, 90, 45])
    expect(cells.map((cell) => cell.framing.tiltDegrees)).toEqual([0, 0, -20])
    // One shared fit for the tall narrow target: center/distance/radius and
    // fit controls match across every view; only the orbit angle changes.
    const first = cells[0].framing
    for (const cell of cells) {
      expect(cell.framing.center).toEqual(first.center)
      expect(cell.framing.distance).toBeCloseTo(first.distance, 12)
      expect(cell.framing.radius).toBeCloseTo(first.radius, 12)
      expect(cell.framing.padding).toBe(0.15)
      expect(cell.framing.zoom).toBe(1.25)
    }
    // Asymmetric fin + tall tower produce distinct headed matrices per view.
    const matrices = capture.renderer.partMatrixHistory.map((entry) =>
      entry.get('part-tower')!.join(','),
    )
    expect(new Set(matrices).size).toBe(3)
  })

  it('isolates the focused group across all physical preview cells read-only', async () => {
    stubCanvas()
    const document = tallTowerDocument()
    const session = new EditorSession(document)
    const capture = capturingFactory()
    const api = createLiveEditorApi({
      session,
      renderOptions: { rendererFactory: capture.factory },
    })
    const result = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      cameraMode: 'physical',
      views: [
        { view: 'front' },
        { view: 'left' },
        { view: 'three-quarter' },
      ],
      columns: 3,
      targetGroupIds: ['g-tower'],
      isolateNodeIds: ['g-tower'],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.cells).toHaveLength(3)
    for (const cell of result.cells!) {
      expect(cell.isolatedNodeIds).toEqual(['g-tower'])
    }
    expect(capture.renderer.partMatrixHistory).toHaveLength(3)
    for (const entry of capture.renderer.partMatrixHistory) {
      expect([...entry.keys()].sort()).toEqual(['part-fin', 'part-tower'])
    }
    const first = result.cells![0].framing
    for (const cell of result.cells!) {
      expect(cell.framing.center).toEqual(first.center)
      expect(cell.framing.distance).toBeCloseTo(first.distance, 12)
      expect(cell.framing.radius).toBeCloseTo(first.radius, 12)
    }
    // Camera/orbit state, selection, revision, document and undo untouched.
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document).toBe(document)
  })
})

describe('clip frame comparison sheet (V04)', () => {
  function capturingFactory() {
    const renderer = new FrameRenderer()
    return {
      renderer,
      factory: () => renderer as unknown as THREE.WebGLRenderer,
    }
  }

  function moverDocument(): ProjectDocument {
    return createProject({
      id: 'project-frames',
      name: 'Frames',
      parts: [
        boxPart('part-marker', { x: -3, y: 0.5, z: 0 }),
        {
          ...boxPart('part-mover', { x: -2, y: 1, z: 0 }),
          scale: { x: 2, y: 1, z: 1 },
        },
      ],
      clips: [{
        id: 'clip-mover',
        name: 'Mover',
        endFrame: 2880,
        loop: false,
        tracks: [{
          nodeId: 'part-mover',
          keys: [
            {
              frame: 0, position: { x: -2, y: 1, z: 0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
            },
            {
              frame: 2880, position: { x: 2, y: 1, z: 0 },
              rotation: {
                x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2,
              },
            },
          ],
        }],
      }],
    })
  }

  it('frames 0/720/1440/2880 align under one locked physical camera', async () => {
    stubCanvas()
    const capture = capturingFactory()
    const result = await renderScenePng(
      moverDocument(), 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 64, height: 64,
        cameraMode: 'physical',
        clipId: 'clip-mover',
        frames: [0, 720, 1440, 2880],
      }),
      { rendererFactory: capture.factory },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect([result.width, result.height, result.columns]).toEqual([128, 128, 2])
    expect(result.cells).toHaveLength(4)
    expect(result.cells!.map((cell) => cell.frame)).toEqual([0, 720, 1440, 2880])
    expect(result.cells!.map((cell) => [cell.x, cell.y])).toEqual([
      [0, 0], [64, 0], [0, 64], [64, 64],
    ])
    // One locked camera: every cell reports identical camera/framing/matrices.
    const [first, ...rest] = result.cells!
    for (const cell of rest) {
      expect(cell.camera).toEqual(first.camera)
      expect(cell.framing).toEqual(first.framing)
      expect(cell.viewMatrix).toEqual(first.viewMatrix)
      expect(cell.projectionMatrix).toEqual(first.projectionMatrix)
    }
    expect(result.camera).toEqual(first.camera)
    // Static marker stays registered; the mover pose differs at every frame.
    expect(capture.renderer.partMatrixHistory).toHaveLength(4)
    const markerMatrices = capture.renderer.partMatrixHistory
      .map((entry) => entry.get('part-marker')!.join(','))
    expect(new Set(markerMatrices).size).toBe(1)
    const moverMatrices = capture.renderer.partMatrixHistory
      .map((entry) => entry.get('part-mover')!.join(','))
    expect(new Set(moverMatrices).size).toBe(4)
  })

  it('explicit camera locks across frames; invalid clip frame fails before rendering', async () => {
    stubCanvas()
    const capture = capturingFactory()
    const result = await renderScenePng(
      moverDocument(), 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 64, height: 64,
        clipId: 'clip-mover',
        frames: [0, 2880],
        camera: {
          position: { x: 0, y: 1, z: 10 },
          target: { x: 0, y: 1, z: 0 },
          projection: 'perspective',
          fovDegrees: 40,
        },
      }),
      { rendererFactory: capture.factory },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.cells).toHaveLength(2)
    expect(result.cells![0].fixedCamera).toEqual(result.cells![1].fixedCamera)
    expect(result.cells![0].viewMatrix).toEqual(result.cells![1].viewMatrix)
    expect(result.cells![0].projectionMatrix).toEqual(result.cells![1].projectionMatrix)
    const moverMatrices = capture.renderer.partMatrixHistory
      .map((entry) => entry.get('part-mover')!.join(','))
    expect(new Set(moverMatrices).size).toBe(2)

    const rendersBefore = capture.renderer.partMatrixHistory.length
    await expect(renderScenePng(
      moverDocument(), 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 64, height: 64,
        clipId: 'clip-mover',
        frames: [0, 2881],
      }),
      { rendererFactory: capture.factory },
    )).rejects.toThrow(/frame/)
    expect(capture.renderer.partMatrixHistory).toHaveLength(rendersBefore)
  })

  it('rejects frames combined with views, top-level frame, and oversized lists', () => {
    const cases: Array<{ raw: Record<string, unknown>; message: string }> = [
      {
        raw: {
          baseRevision: 0, clipId: 'clip-mover',
          frames: [0, 720], views: [{ view: 'front' }],
        },
        message: 'views',
      },
      {
        raw: {
          baseRevision: 0, clipId: 'clip-mover', frame: 0,
          frames: [0, 720],
        },
        message: 'frame',
      },
      {
        raw: {
          baseRevision: 0, clipId: 'clip-mover',
          frames: Array.from({ length: 10 }, (_, i) => i * 100),
        },
        message: 'frames',
      },
      {
        raw: {
          baseRevision: 0, clipId: 'clip-mover',
          frames: [0, -1],
        },
        message: 'frames',
      },
      {
        raw: {
          baseRevision: 0, clipId: 'clip-mover',
          frames: [0, 720], columns: 3,
        },
        message: 'columns',
      },
    ]
    for (const { raw, message } of cases) {
      try {
        parseSceneRenderRequest(raw)
        expect.unreachable(`expected rejection containing ${message}`)
      } catch (error) {
        expect(error).toBeInstanceOf(SceneRenderError)
        expect((error as SceneRenderError).code).toBe('invalid-arguments')
        expect((error as SceneRenderError).message).toContain(message)
      }
    }
  })
})

describe('legacy raster metadata (R01)', () => {
  it('legacy omitted settings pinned; PNG byte-identical across fit modes', async () => {
    stubCanvas()
    const doc = shellDocument()
    const size = { width: 64, height: 64 }
    const legacy = await renderScenePng(
      doc, 0, parseSceneRenderRequest({ baseRevision: 0, ...size }), renderOptions,
    )
    const perspective = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({ baseRevision: 0, ...size, projection: 'perspective', fovDegrees: 45 }),
      renderOptions,
    )
    const orthographic = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({ baseRevision: 0, ...size, projection: 'orthographic' }),
      renderOptions,
    )
    expect(legacy.ok && perspective.ok && orthographic.ok).toBe(true)
    if (!legacy.ok || !perspective.ok || !orthographic.ok) return

    // Actual raster tag is explicit and always orthographic, even when the
    // requested fit is the legacy perspective one.
    expect(legacy.rasterProjection).toBe('orthographic')
    expect(perspective.rasterProjection).toBe('orthographic')
    expect(orthographic.rasterProjection).toBe('orthographic')
    expect(legacy.framing.projection).toBe('perspective')
    expect(orthographic.framing.projection).toBe('orthographic')

    // Fit != pixels: structured framing differs by mode, PNG bytes do not.
    expect(orthographic.framing).not.toEqual(legacy.framing)
    expect(perspective.png).toBe(legacy.png)
    expect(orthographic.png).toBe(legacy.png)
  })

  it('renderHeadingDegrees is the negated editor yaw of framing and presets', async () => {
    stubCanvas()
    const doc = shellDocument()
    const explicit = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({ baseRevision: 0, yawDegrees: 45, tiltDegrees: -20 }),
      renderOptions,
    )
    const preset = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({ baseRevision: 0, view: 'three-quarter' }),
      renderOptions,
    )
    const left = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({ baseRevision: 0, view: 'left' }),
      renderOptions,
    )
    expect(explicit.ok && preset.ok && left.ok).toBe(true)
    if (!explicit.ok || !preset.ok || !left.ok) return

    // Explicit yaw is already a render heading (0 = front); the framing
    // reports editor-camera yaw, its negation.
    expect(explicit.renderHeadingDegrees).toBe(45)
    expect(explicit.framing.yawDegrees).toBe(-45)
    // Presets are authored in editor yaw (+45 three-quarter, +90 left) and
    // converted by negation into the render heading.
    expect(preset.renderHeadingDegrees).toBe(-45)
    expect(preset.framing.yawDegrees).toBe(45)
    expect(left.renderHeadingDegrees).toBe(-90)
    expect(left.framing.yawDegrees).toBe(90)
    for (const result of [explicit, preset, left]) {
      expect(result.renderHeadingDegrees).toBe(
        result.framing.yawDegrees === 0 ? 0 : -result.framing.yawDegrees,
      )
      expect(result.rasterProjection).toBe('orthographic')
    }
  })

  it('metadata passes through the live api additive surface', async () => {
    stubCanvas()
    const session = new EditorSession(shellDocument())
    const api = createLiveEditorApi({ session, renderOptions })
    const result = await api.renderScene({ baseRevision: 0, view: 'front' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.rasterProjection).toBe('orthographic')
    expect(result.renderHeadingDegrees).toBe(0)
    expect(result.framing.projection).toBe('perspective')
  })
})

describe('live api render projections', () => {
  it('sample document renders ortho through the api (smoke)', async () => {
    stubCanvas()
    void createSampleDocument
    const session = new EditorSession(shellDocument())
    const api = createLiveEditorApi({ session, renderOptions })
    const result = await api.renderScene({
      baseRevision: 0, projection: 'perspective', fovDegrees: 30, view: 'front',
    })
    expect(result.ok).toBe(true)
    if (result.ok && result.framing.projection === 'perspective') {
      expect(result.framing.fovDegrees).toBe(30)
    }
  })
})

describe('solid background (R09)', () => {
  /** Renderer stub that fills pixels from its recorded clear color. */
  class ClearAwareRenderer extends FrameRenderer {
    clearHex = 0x000000
    clearAlpha = 0
    override setClearColor(color: number | THREE.Color, alpha?: number): void {
      this.clearHex = typeof color === 'number' ? color : color.getHex()
      this.clearAlpha = alpha ?? 1
    }
    getClearColor(target?: THREE.Color): THREE.Color {
      const color = target ?? new THREE.Color()
      return color.setHex(this.clearHex)
    }
    getClearAlpha(): number {
      return this.clearAlpha
    }
    override readRenderTargetPixels(
      _t: unknown, _x: number, _y: number, width: number, height: number, out: Uint8Array,
    ): void {
      const r = (this.clearHex >> 16) & 255
      const g = (this.clearHex >> 8) & 255
      const b = this.clearHex & 255
      const a = Math.round(this.clearAlpha * 255)
      for (let i = 0; i < width * height; i += 1) {
        const o = i * 4
        out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = a
      }
    }
  }

  function cornerRgba(pngBase64: string): [number, number, number, number] {
    const binary = atob(pngBase64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    const image = decodePng(bytes)
    return [image.data[0], image.data[1], image.data[2], image.data[3]]
  }

  it('parses background transparent/rgb and rejects malformed values', () => {
    expect(parseSceneRenderRequest({ baseRevision: 1 })).not.toHaveProperty('background')
    expect(
      parseSceneRenderRequest({ baseRevision: 1, background: 'transparent' }),
    ).toMatchObject({ background: 'transparent' })
    expect(
      parseSceneRenderRequest({ baseRevision: 1, background: [0, 0, 0] }),
    ).toMatchObject({ background: [0, 0, 0] })
    expect(
      parseSceneRenderRequest({ baseRevision: 1, background: [12, 34, 255] }),
    ).toMatchObject({ background: [12, 34, 255] })
    for (const bad of [[256, 0, 0], [0, 0], [0.5, 0, 0], 'red', null, 7]) {
      expect(
        () => parseSceneRenderRequest({ baseRevision: 1, background: bad }),
        String(bad),
      ).toThrowError(SceneRenderError)
    }
  })

  it('black background renders opaque corners, then legacy transparent renders restore cleanly on a reused renderer', async () => {
    stubCanvas()
    const doc = shellDocument()
    const stub = new ClearAwareRenderer()
    stub.setClearColor(0x112233, 0.5)
    const factory = () => stub as unknown as THREE.WebGLRenderer

    const black = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({ baseRevision: 0, width: 32, height: 32, background: [0, 0, 0] }),
      { rendererFactory: factory },
    )
    expect(cornerRgba(black.png)).toEqual([0, 0, 0, 255])
    // Reused renderer state restored after the opaque capture.
    expect(stub.clearHex).toBe(0x112233)
    expect(stub.clearAlpha).toBe(0.5)

    const legacy = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({ baseRevision: 0, width: 32, height: 32 }),
      { rendererFactory: factory },
    )
    expect(cornerRgba(legacy.png)).toEqual([0, 0, 0, 0])
    expect(stub.clearHex).toBe(0x112233)

    const transparent = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({ baseRevision: 0, width: 32, height: 32, background: 'transparent' }),
      { rendererFactory: factory },
    )
    expect(cornerRgba(transparent.png)).toEqual([0, 0, 0, 0])
    expect(transparent.png).toBe(legacy.png)

    const colored = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({ baseRevision: 0, width: 32, height: 32, background: [12, 34, 255] }),
      { rendererFactory: factory },
    )
    expect(cornerRgba(colored.png)).toEqual([12, 34, 255, 255])
    expect(stub.clearHex).toBe(0x112233)
    expect(stub.clearAlpha).toBe(0.5)
  })
})

describe('flat rendering controls (R10)', () => {
  /** Stub renderer recording the dither toggle uniforms of rendered materials. */
  class DitherProbeRenderer extends FrameRenderer {
    contextAntialias: boolean
    ditherValues: number[] = []
    constructor(contextAntialias = false) {
      super()
      this.contextAntialias = contextAntialias
    }
    override render(scene: THREE.Scene, camera?: THREE.Camera): void {
      this.ditherValues = []
      scene.traverse((object) => {
        if (!(object instanceof THREE.Mesh)) return
        const materials = Array.isArray(object.material) ? object.material : [object.material]
        for (const candidate of materials) {
          const value = (candidate as THREE.ShaderMaterial).uniforms?.uDitherEnabled?.value as
            | number
            | undefined
          if (value !== undefined) this.ditherValues.push(value)
        }
      })
      super.render(scene, camera)
    }
    getContext(): { getContextAttributes: () => { antialias: boolean } } {
      return { getContextAttributes: () => ({ antialias: this.contextAntialias }) }
    }
  }

  function probeFactory(stub: DitherProbeRenderer) {
    return () => stub as unknown as THREE.WebGLRenderer
  }

  it('parses ditheredLighting/antialias overrides and rejects non-booleans by field name', () => {
    expect(parseSceneRenderRequest({ baseRevision: 1 })).not.toHaveProperty('ditheredLighting')
    expect(parseSceneRenderRequest({ baseRevision: 1 })).not.toHaveProperty('antialias')
    expect(
      parseSceneRenderRequest({ baseRevision: 1, ditheredLighting: false, antialias: false }),
    ).toMatchObject({ ditheredLighting: false, antialias: false })
    expect(() =>
      parseSceneRenderRequest({ baseRevision: 1, ditheredLighting: 'off' }),
    ).toThrowError(/ditheredLighting/)
    expect(() =>
      parseSceneRenderRequest({ baseRevision: 1, antialias: 1 }),
    ).toThrowError(/antialias/)
  })

  it('defaults to dithered lighting and reports effective antialias from the renderer', async () => {
    stubCanvas()
    const doc = shellDocument()
    const stub = new DitherProbeRenderer(false)
    const result = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({ baseRevision: 0, width: 32, height: 32 }),
      { rendererFactory: probeFactory(stub) },
    )
    expect(stub.ditherValues.length).toBeGreaterThan(0)
    expect(new Set(stub.ditherValues)).toEqual(new Set([1]))
    expect(result.ditheredLighting).toBe(true)
    // Stub context cannot antialias: effective setting reported honestly.
    expect(result.antialias).toBe(false)
  })

  it('disabling dither makes the matte material uniform and reports antialias capability', async () => {
    stubCanvas()
    const doc = shellDocument()
    const capable = new DitherProbeRenderer(true)
    const flat = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 32, height: 32, ditheredLighting: false, antialias: true,
      }),
      { rendererFactory: probeFactory(capable) },
    )
    expect(new Set(capable.ditherValues)).toEqual(new Set([0]))
    expect(flat.ditheredLighting).toBe(false)
    expect(flat.antialias).toBe(true)

    const incapable = new DitherProbeRenderer(false)
    const reported = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 32, height: 32, ditheredLighting: false, antialias: true,
      }),
      { rendererFactory: probeFactory(incapable) },
    )
    expect(reported.antialias).toBe(false)
  })

  it('omitted controls render byte-identical to explicit legacy defaults', async () => {
    stubCanvas()
    const doc = shellDocument()
    const omitted = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({ baseRevision: 0, width: 32, height: 32 }),
      { rendererFactory: probeFactory(new DitherProbeRenderer(true)) },
    )
    const explicit = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 32, height: 32, ditheredLighting: true, antialias: true,
      }),
      { rendererFactory: probeFactory(new DitherProbeRenderer(true)) },
    )
    expect(explicit.png).toBe(omitted.png)
    expect(explicit.ditheredLighting).toBe(omitted.ditheredLighting)
    expect(explicit.antialias).toBe(omitted.antialias)
  })
})

describe('project presentation resolution (R12)', () => {
  class PresentationRenderer extends FrameRenderer {
    clearHex = 0x000000
    clearAlpha = 0
    override setClearColor(color: unknown, alpha?: number): void {
      this.clearHex =
        typeof color === 'number'
          ? color
          : (color as THREE.Color | undefined)?.getHex?.() ?? 0
      this.clearAlpha = alpha ?? 1
    }
    getClearColor(target?: THREE.Color): THREE.Color {
      const color = target ?? new THREE.Color()
      return color.setHex(this.clearHex)
    }
    getClearAlpha(): number {
      return this.clearAlpha
    }
    override readRenderTargetPixels(
      _t: unknown, _x: number, _y: number, width: number, height: number, out: Uint8Array,
    ): void {
      const r = (this.clearHex >> 16) & 255
      const g = (this.clearHex >> 8) & 255
      const b = this.clearHex & 255
      const a = Math.round(this.clearAlpha * 255)
      for (let i = 0; i < width * height; i += 1) {
        const o = i * 4
        out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = a
      }
    }
  }

  function cornerOf(pngBase64: string): [number, number, number, number] {
    const binary = atob(pngBase64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    const image = decodePng(bytes)
    return [image.data[0], image.data[1], image.data[2], image.data[3]]
  }

  it('saved black presentation renders opaque by default and a transparent override does not persist', async () => {
    stubCanvas()
    const doc = shellDocument()
    doc.presentation = { background: [0, 0, 0], ditheredLighting: false }
    const factory = () => new PresentationRenderer() as unknown as THREE.WebGLRenderer

    const savedDefault = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({ baseRevision: 0, width: 32, height: 32 }),
      { rendererFactory: factory },
    )
    expect(cornerOf(savedDefault.png)).toEqual([0, 0, 0, 255])
    expect(savedDefault.ditheredLighting).toBe(false)

    const override = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 32, height: 32, background: 'transparent',
      }),
      { rendererFactory: factory },
    )
    expect(cornerOf(override.png)).toEqual([0, 0, 0, 0])
    expect(doc.presentation).toEqual({ background: [0, 0, 0], ditheredLighting: false })

    const again = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({ baseRevision: 0, width: 32, height: 32 }),
      { rendererFactory: factory },
    )
    expect(cornerOf(again.png)).toEqual([0, 0, 0, 255])
  })

  it('saved outlines presentation renders outlines by default; explicit false wins; legacy stays off', async () => {
    stubCanvas()
    const doc = shellDocument()
    doc.presentation = { outlines: true }
    const renderer = new FrameRenderer()
    const factory = () => renderer as unknown as THREE.WebGLRenderer

    const saved = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({ baseRevision: 0, width: 32, height: 32 }),
      { rendererFactory: factory },
    )
    expect(saved.outline).toBe(true)
    expect(renderer.lineSegments.length).toBeGreaterThan(0)

    const override = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({ baseRevision: 0, width: 32, height: 32, outline: false }),
      { rendererFactory: factory },
    )
    expect(override.outline).toBe(false)
    expect(doc.presentation).toEqual({ outlines: true })

    const legacy = shellDocument()
    const plain = await renderScenePng(
      legacy, 0,
      parseSceneRenderRequest({ baseRevision: 0, width: 32, height: 32 }),
      { rendererFactory: factory },
    )
    expect(plain.outline).toBe(false)
  })
})

describe('visible pixel counting (V09)', () => {
  function overlapDocument(): ProjectDocument {
    return createProject({
      id: 'project-v09',
      name: 'V09 overlap',
      parts: [
        boxPart('part-front', { x: 0, y: 0, z: 2 }),
        boxPart('part-rear', { x: 0.5, y: 0, z: -2 }),
      ],
    })
  }

  const orthoCamera = {
    position: { x: 0, y: 0, z: 10 },
    target: { x: 0, y: 0, z: 0 },
    projection: 'orthographic' as const,
    orthoHeight: 4,
  }

  /** Independent pixel-center coverage loop for axis-aligned front faces. */
  function expectedCounts(sampleWidth: number, sampleHeight: number) {
    const covers = (
      cx: number, cy: number,
      rect: { x0: number; x1: number; y0: number; y1: number },
    ) => cx >= rect.x0 && cx < rect.x1 && cy >= rect.y0 && cy < rect.y1
    let front = 0
    let rearVisible = 0
    for (let py = 0; py < sampleHeight; py += 1) {
      for (let px = 0; px < sampleWidth; px += 1) {
        // Ortho frustum half-extents are 2 (height) by 2*aspect (width).
        const halfW = 2 * (sampleWidth / sampleHeight)
        const wx = -halfW + ((px + 0.5) * 2 * halfW) / sampleWidth
        const wy = 2 - ((py + 0.5) * 4) / sampleHeight
        const inFront = covers(wx, wy, { x0: -0.5, x1: 0.5, y0: -0.5, y1: 0.5 })
        const inRear = covers(wx, wy, { x0: 0, x1: 1, y0: -0.5, y1: 0.5 })
        if (inFront) front += 1
        else if (inRear) rearVisible += 1
      }
    }
    return { front, rearVisible }
  }

  it('counts overlapping opaque boxes exactly against the whole depth buffer', async () => {
    stubCanvas()
    const doc = overlapDocument()
    const request = parseSceneRenderRequest({
      baseRevision: 0, width: 64, height: 64,
      camera: orthoCamera,
      visiblePixelTargets: ['part-front', 'part-rear'],
    })
    const result = await renderScenePng(doc, 0, request, { rendererFactory: renderOptions.rendererFactory })
    const expected = expectedCounts(64, 64)
    expect(expected).toEqual({ front: 256, rearVisible: 128 })
    expect(result.visiblePixels).toEqual({
      sampleWidth: 64,
      sampleHeight: 64,
      counts: { 'part-front': expected.front, 'part-rear': expected.rearVisible },
      silhouettes: { 'part-front': 256, 'part-rear': 256 },
      visibility: {
        'part-front': {
          visiblePixels: 256, silhouettePixels: 256, visibilityRatio: 1, approximate: false,
        },
        'part-rear': {
          visiblePixels: 128, silhouettePixels: 256, visibilityRatio: 0.5, approximate: false,
        },
      },
      caveats: [],
    })
    // Read-only: document identity and revision inputs unchanged.
    expect(doc.parts.map((part) => part.id)).toEqual(['part-front', 'part-rear'])
  })

  it('an unselected blocker still occludes; sample dims scale to 256 on the longest side', async () => {
    stubCanvas()
    const doc = overlapDocument()
    const rearOnly = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 64, height: 64,
        camera: orthoCamera,
        visiblePixelTargets: ['part-rear'],
      }),
      { rendererFactory: renderOptions.rendererFactory },
    )
    expect(rearOnly.visiblePixels).toEqual({
      sampleWidth: 64,
      sampleHeight: 64,
      counts: { 'part-rear': 128 },
      silhouettes: { 'part-rear': 256 },
      visibility: {
        'part-rear': {
          visiblePixels: 128, silhouettePixels: 256, visibilityRatio: 0.5, approximate: false,
        },
      },
      caveats: [],
    })

    const scaled = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 512, height: 256,
        camera: orthoCamera,
        visiblePixelTargets: ['part-front'],
      }),
      { rendererFactory: renderOptions.rendererFactory },
    )
    expect(scaled.visiblePixels?.sampleWidth).toBe(256)
    expect(scaled.visiblePixels?.sampleHeight).toBe(128)
    expect(scaled.visiblePixels?.counts['part-front']).toBeGreaterThan(0)
  })

  it('rejects oversized/unknown target lists by name', async () => {
    stubCanvas()
    expect(() =>
      parseSceneRenderRequest({
        baseRevision: 0,
        visiblePixelTargets: Array.from({ length: 17 }, (_, i) => `part-${i}`),
      }),
    ).toThrowError(/visiblePixelTargets/)
    const doc = overlapDocument()
    await expect(
      renderScenePng(
        doc, 0,
        parseSceneRenderRequest({
          baseRevision: 0, width: 64, height: 64,
          camera: orthoCamera,
          visiblePixelTargets: ['part-missing'],
        }),
        { rendererFactory: renderOptions.rendererFactory },
      ),
    ).rejects.toMatchObject({ code: 'unknown-part' })
  })
})

describe('visibility ratios (V02)', () => {
  const orthoCameraV02 = {
    position: { x: 0, y: 0, z: 10 },
    target: { x: 0, y: 0, z: 0 },
    projection: 'orthographic' as const,
    orthoHeight: 4,
  }

  it('foreground covering half the rear box yields ratio 0.5; front ratio 1', async () => {
    stubCanvas()
    const doc = createProject({
      id: 'project-v02',
      name: 'V02',
      parts: [
        boxPart('part-front', { x: 0, y: 0, z: 2 }),
        boxPart('part-rear', { x: 0.5, y: 0, z: -2 }),
      ],
    })
    const result = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 64, height: 64,
        camera: orthoCameraV02,
        visiblePixelTargets: ['part-front', 'part-rear'],
      }),
      { rendererFactory: renderOptions.rendererFactory },
    )
    expect(result.visiblePixels?.visibility).toEqual({
      'part-front': {
        visiblePixels: 256, silhouettePixels: 256, visibilityRatio: 1, approximate: false,
      },
      'part-rear': {
        visiblePixels: 128, silhouettePixels: 256, visibilityRatio: 0.5, approximate: false,
      },
    })
  })

  it('a fully hidden fighter scores zero; an empty silhouette has no ratio', async () => {
    stubCanvas()
    const doc = createProject({
      id: 'project-v02-hidden',
      name: 'V02 hidden',
      parts: [
        boxPart('part-wall', { x: 0, y: 0, z: 2 }),
        boxPart('part-fighter', { x: 0, y: 0, z: -2 }),
        {
          ...boxPart('part-empty'),
          mesh: { vertices: [], faces: [] },
        },
      ],
    })
    const result = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 64, height: 64,
        camera: orthoCameraV02,
        visiblePixelTargets: ['part-fighter', 'part-empty'],
      }),
      { rendererFactory: renderOptions.rendererFactory },
    )
    expect(result.visiblePixels?.visibility).toEqual({
      'part-fighter': {
        visiblePixels: 0, silhouettePixels: 256, visibilityRatio: 0, approximate: false,
      },
      'part-empty': {
        visiblePixels: 0, silhouettePixels: 0, visibilityRatio: null, approximate: false,
      },
    })
    expect(result.visiblePixels?.silhouettes).toEqual({
      'part-fighter': 256,
      'part-empty': 0,
    })
  })

  it('flags alpha/masked targets as approximated in entry and caveats', async () => {
    stubCanvas()
    const doc = createProject({
      id: 'project-v02-alpha',
      name: 'V02 alpha',
      materials: [
        { id: 'mat-glass', name: 'Glass', color: [10, 20, 30, 255], alphaMode: 'BLEND' },
      ],
      parts: [boxPart('part-glass', { x: 0, y: 0, z: 0 })],
    })
    const face = doc.parts[0].mesh.faces[0]
    doc.parts[0].mesh.faces = doc.parts[0].mesh.faces.map((candidate) => ({
      ...candidate,
      materialId: 'mat-glass',
    }))
    expect(face.materialId).toBeUndefined()
    const result = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 64, height: 64,
        camera: orthoCameraV02,
        visiblePixelTargets: ['part-glass'],
      }),
      { rendererFactory: renderOptions.rendererFactory },
    )
    expect(result.visiblePixels?.visibility?.['part-glass'].approximate).toBe(true)
    expect(result.visiblePixels?.caveats).toContain('alpha-approximated')
  })
})

describe('editor/offscreen camera parity (R05)', () => {
  function projectNdc(
    viewMatrix: readonly number[],
    projectionMatrix: readonly number[],
    point: { x: number; y: number; z: number },
  ): { x: number; y: number } {
    const view = new THREE.Matrix4().fromArray([...viewMatrix])
    const projection = new THREE.Matrix4().fromArray([...projectionMatrix])
    const clip = new THREE.Vector4(point.x, point.y, point.z, 1)
      .applyMatrix4(view)
      .applyMatrix4(projection)
    return { x: clip.x / clip.w, y: clip.y / clip.w }
  }

  function rigLandmarks(rig: ViewportCamera) {
    rig.camera.updateMatrixWorld(true)
    ;(rig.camera as THREE.PerspectiveCamera).updateProjectionMatrix()
    return {
      viewMatrix: rig.camera.matrixWorldInverse.elements,
      projectionMatrix: rig.camera.projectionMatrix.elements,
    }
  }

  it('perspective: captured editor pose renders identical landmark NDC offscreen', async () => {
    stubCanvas()
    const rig = new ViewportCamera()
    rig.setViewportSize(800, 400)
    rig.setCameraState({
      position: { x: 6, y: 4, z: 8 },
      target: { x: 0, y: 0.5, z: 0 },
    })
    const state = rig.getCameraState()
    const result = await renderScenePng(
      shellDocument(), 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 800, height: 400,
        camera: {
          position: state.position,
          target: state.target,
          fovDegrees: state.fovDegrees ?? 45,
        },
      }),
      renderOptions,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const rigMatrices = rigLandmarks(rig)
    const landmark = { x: 0.5, y: 0.5, z: 0.5 }
    const editorNdc = projectNdc(rigMatrices.viewMatrix, rigMatrices.projectionMatrix, landmark)
    const renderNdc = projectNdc(result.viewMatrix, result.projectionMatrix, landmark)
    expect(renderNdc.x).toBeCloseTo(editorNdc.x, 6)
    expect(renderNdc.y).toBeCloseTo(editorNdc.y, 6)
  })

  it('orthographic: captured named-view pose matches offscreen landmark NDC', async () => {
    stubCanvas()
    const rig = new ViewportCamera()
    rig.setViewportSize(800, 400)
    rig.setNamedView('front')
    const state = rig.getCameraState()
    expect(state.projection).toBe('orthographic')
    const result = await renderScenePng(
      shellDocument(), 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 800, height: 400,
        camera: {
          position: state.position,
          target: state.target,
          projection: 'orthographic',
          orthoHeight: state.orthoHeight!,
        },
      }),
      renderOptions,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const rigMatrices = rigLandmarks(rig)
    const landmark = { x: 0.5, y: 0.5, z: 0.5 }
    const editorNdc = projectNdc(rigMatrices.viewMatrix, rigMatrices.projectionMatrix, landmark)
    const renderNdc = projectNdc(result.viewMatrix, result.projectionMatrix, landmark)
    expect(renderNdc.x).toBeCloseTo(editorNdc.x, 6)
    expect(renderNdc.y).toBeCloseTo(editorNdc.y, 6)
  })

  it('10,000-unit scene: framed editor pose matches offscreen landmarks', async () => {
    stubCanvas()
    const huge = createPart({
      id: 'part-huge',
      name: 'Huge',
      transform: {
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 10000, y: 10000, z: 10000 },
        pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-huge' }),
    })
    const doc = createProject({ id: 'project-huge', name: 'Huge', parts: [huge] })
    const rig = new ViewportCamera()
    rig.setViewportSize(800, 400)
    rig.frame(new THREE.Box3(
      new THREE.Vector3(-5000, -5000, -5000),
      new THREE.Vector3(5000, 5000, 5000),
    ))
    const state = rig.getCameraState()
    const result = await renderScenePng(
      doc, 0,
      parseSceneRenderRequest({
        baseRevision: 0, width: 800, height: 400,
        camera: {
          position: state.position,
          target: state.target,
          fovDegrees: state.fovDegrees ?? 45,
        },
      }),
      renderOptions,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const rigMatrices = rigLandmarks(rig)
    const landmark = { x: 5000, y: 5000, z: 5000 }
    const editorNdc = projectNdc(rigMatrices.viewMatrix, rigMatrices.projectionMatrix, landmark)
    const renderNdc = projectNdc(result.viewMatrix, result.projectionMatrix, landmark)
    expect(renderNdc.x).toBeCloseTo(editorNdc.x, 4)
    expect(renderNdc.y).toBeCloseTo(editorNdc.y, 4)
  })
})


describe('shared shot camera resolution', () => {
  function rolledUp(
    position: { x: number; y: number; z: number },
    target: { x: number; y: number; z: number },
    rollDegrees: number,
  ): { x: number; y: number; z: number } {
    const forward = new THREE.Vector3(target.x, target.y, target.z)
      .sub(new THREE.Vector3(position.x, position.y, position.z))
      .normalize()
    const right = new THREE.Vector3()
      .crossVectors(forward, new THREE.Vector3(0, 1, 0))
      .normalize()
    const up = new THREE.Vector3().crossVectors(right, forward).normalize()
    up.applyAxisAngle(forward, THREE.MathUtils.degToRad(rollDegrees))
    return { x: up.x, y: up.y, z: up.z }
  }

  function projectNdc(
    viewMatrix: readonly number[],
    projectionMatrix: readonly number[],
    point: { x: number; y: number; z: number },
  ): { x: number; y: number } {
    const view = new THREE.Matrix4().fromArray([...viewMatrix])
    const projection = new THREE.Matrix4().fromArray([...projectionMatrix])
    const clip = new THREE.Vector4(point.x, point.y, point.z, 1)
      .applyMatrix4(view)
      .applyMatrix4(projection)
    return { x: clip.x / clip.w, y: clip.y / clip.w }
  }

  function expectMatricesClose(
    expected: readonly number[],
    actual: readonly number[],
    tolerance = 1e-9,
  ): void {
    expect(actual).toHaveLength(16)
    for (let index = 0; index < 16; index += 1) {
      expect(actual[index]).toBeCloseTo(expected[index], 9)
      expect(Math.abs(actual[index] - expected[index])).toBeLessThanOrEqual(tolerance)
    }
  }

  it('rolled named camera matches native fixed-render matrices and landmarks at equal aspect', async () => {
    stubCanvas()
    const position = { x: 4.5, y: 2.5, z: 5.5 }
    const target = { x: 0.25, y: 0.4, z: 0 }
    const up = rolledUp(position, target, 37)
    const doc = createProject({
      id: 'project-rolled-shot',
      name: 'Rolled shot',
      parts: [boxPart('part-box', { x: 0.5, y: 0.5, z: 0.5 })],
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
    })
    const width = 64
    const height = 64
    const native = await renderScenePng(
      doc,
      0,
      parseSceneRenderRequest({
        baseRevision: 0,
        width,
        height,
        cameraId: 'rolled-view',
      }),
      renderOptions,
    )
    expect(native.ok).toBe(true)
    if (!native.ok) return
    const resolved = resolveShotSourceCamera(
      { kind: 'camera', cameraId: 'rolled-view' },
      {
        document: doc,
        width,
        height,
        clipBounds: visiblePosedBounds(doc, new Set<string>(), undefined),
      },
    )
    expect(resolved).not.toBeNull()
    expectMatricesClose(native.viewMatrix, resolved!.viewMatrix)
    expectMatricesClose(native.projectionMatrix, resolved!.projectionMatrix)

    const landmark = { x: 2.25, y: 1.5, z: -0.5 }
    const nativeNdc = projectNdc(native.viewMatrix, native.projectionMatrix, landmark)
    const resolvedNdc = projectNdc(
      resolved!.viewMatrix,
      resolved!.projectionMatrix,
      landmark,
    )
    expect(Math.abs(nativeNdc.x - resolvedNdc.x) * (width / 2)).toBeLessThan(0.5)
    expect(Math.abs(nativeNdc.y - resolvedNdc.y) * (height / 2)).toBeLessThan(0.5)

    // The recorded up vector actually rolls the basis: unrolled +Y differs.
    const unrolled = resolveShotSourceCamera(
      { kind: 'camera', cameraId: 'rolled-view' },
      { document: { ...doc, cameras: [{ ...doc.cameras![0], up: { x: 0, y: 1, z: 0 } }] }, width, height },
    )
    const rolledNdc = resolvedNdc
    const unrolledNdc = projectNdc(
      unrolled!.viewMatrix,
      unrolled!.projectionMatrix,
      landmark,
    )
    expect(
      Math.hypot(
        (rolledNdc.x - unrolledNdc.x) * (width / 2),
        (rolledNdc.y - unrolledNdc.y) * (height / 2),
      ),
    ).toBeGreaterThan(2)
  })

  it('exact top viewport pose matches native fixed-render landmarks at equal aspect', async () => {
    stubCanvas()
    const doc = createProject({
      id: 'project-top-shot',
      name: 'Top shot',
      parts: [boxPart('part-box', { x: 0.5, y: 0.5, z: 0.5 })],
    })
    const rig = new ViewportCamera()
    rig.setViewportSize(64, 64)
    rig.setNamedView('top')
    rig.zoom(-180)
    rig.pan(40, -25)
    const pose = rig.getShotCameraState()
    const native = await renderScenePng(
      doc,
      0,
      parseSceneRenderRequest({
        baseRevision: 0,
        width: 64,
        height: 64,
        camera: {
          position: pose.position,
          target: pose.target,
          up: pose.up,
          projection: 'orthographic',
          orthoHeight: pose.orthoHeight!,
        },
      }),
      renderOptions,
    )
    expect(native.ok).toBe(true)
    if (!native.ok) return
    const resolved = resolveShotSourceCamera(
      { kind: 'viewport', pose },
      { document: doc, width: 64, height: 64 },
    )!
    // View matrix orientation matches across the axial top case.
    expectMatricesClose(native.viewMatrix, resolved.viewMatrix, 1e-7)
    const landmark = { x: 1.25, y: 0.25, z: -0.75 }
    const nativeNdc = projectNdc(native.viewMatrix, native.projectionMatrix, landmark)
    const resolvedNdc = projectNdc(
      resolved.viewMatrix,
      resolved.projectionMatrix,
      landmark,
    )
    expect(Math.abs(nativeNdc.x - resolvedNdc.x) * 32).toBeLessThan(0.5)
    expect(Math.abs(nativeNdc.y - resolvedNdc.y) * 32).toBeLessThan(0.5)
  })

  it('named camera lens defaults match native fixed renders and inactive lenses are discarded', () => {
    const doc = createProject({
      id: 'project-defaults-shot',
      name: 'Defaults',
      parts: [boxPart('part-box', { x: 0, y: 0.5, z: 0 })],
      cameras: [
        {
          id: 'default-perspective',
          name: 'Default Perspective',
          position: { x: 0, y: 0, z: 5 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          // Inactive orthographic lens field must be discarded.
          orthoHeight: 99,
        },
        {
          id: 'lensless',
          name: 'Lensless',
          position: { x: 0, y: 0, z: 5 },
          target: { x: 0, y: 0, z: 0 },
        },
        {
          id: 'ortho',
          name: 'Ortho',
          position: { x: 0, y: 0, z: 5 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'orthographic',
          orthoHeight: 3,
          fovDegrees: 12,
        },
      ],
    })
    const perspective = resolveShotSourceCamera(
      { kind: 'camera', cameraId: 'default-perspective' },
      { document: doc, width: 64, height: 64 },
    )!
    expect(perspective.projection).toBe('perspective')
    expect(perspective.fovDegrees).toBe(45)
    expect(perspective.orthoHeight).toBeNull()
    expect(perspective.projectionMatrix[11]).toBe(-1)

    const lensless = resolveShotSourceCamera(
      { kind: 'camera', cameraId: 'lensless' },
      { document: doc, width: 64, height: 64 },
    )!
    expect(lensless.projection).toBe('perspective')
    expect(lensless.fovDegrees).toBe(45)

    const ortho = resolveShotSourceCamera(
      { kind: 'camera', cameraId: 'ortho' },
      { document: doc, width: 64, height: 64 },
    )!
    expect(ortho.projection).toBe('orthographic')
    expect(ortho.orthoHeight).toBe(3)
    expect(ortho.fovDegrees).toBeNull()
    expect(ortho.projectionMatrix[11]).toBe(0)
    expect(ortho.projectionMatrix[5]).toBeCloseTo(2 / 3, 12)
  })

  it('holds vertical FOV or ortho height on landscape/portrait GIF gates', () => {
    const doc = createProject({
      id: 'project-rect-shot',
      name: 'Rect shot',
      parts: [boxPart('part-box', { x: 0, y: 0.5, z: 0 })],
    })
    const perspectivePose: ShotCameraPose = {
      position: { x: 4, y: 3, z: 6 },
      target: { x: 0, y: 0.5, z: 0 },
      projection: 'perspective',
      fovDegrees: 50,
    }
    const orthoPose: ShotCameraPose = {
      ...perspectivePose,
      projection: 'orthographic',
      orthoHeight: 2.4,
    }
    const wide = resolveShotSourceCamera(
      { kind: 'viewport', pose: perspectivePose },
      { document: doc, width: 960, height: 540 },
    )!
    const tall = resolveShotSourceCamera(
      { kind: 'viewport', pose: perspectivePose },
      { document: doc, width: 540, height: 960 },
    )!
    expect(wide.fovDegrees).toBe(50)
    expect(tall.fovDegrees).toBe(50)
    expect(wide.projectionMatrix[5]).toBeCloseTo(tall.projectionMatrix[5], 12)
    expect(wide.projectionMatrix[0] / wide.projectionMatrix[5]).toBeCloseTo(
      540 / 960,
      12,
    )
    expect(tall.projectionMatrix[0] / tall.projectionMatrix[5]).toBeCloseTo(
      960 / 540,
      12,
    )
    // Circles stay round inside each rectangular gate.
    expect(wide.projectionMatrix[0] * 960).toBeCloseTo(
      wide.projectionMatrix[5] * 540,
      9,
    )
    expect(tall.projectionMatrix[0] * 540).toBeCloseTo(
      tall.projectionMatrix[5] * 960,
      9,
    )

    const wideOrtho = resolveShotSourceCamera(
      { kind: 'viewport', pose: orthoPose },
      { document: doc, width: 960, height: 540 },
    )!
    const tallOrtho = resolveShotSourceCamera(
      { kind: 'viewport', pose: orthoPose },
      { document: doc, width: 540, height: 960 },
    )!
    expect(wideOrtho.orthoHeight).toBe(2.4)
    expect(tallOrtho.orthoHeight).toBe(2.4)
    expect(wideOrtho.projectionMatrix[5]).toBeCloseTo(
      tallOrtho.projectionMatrix[5],
      12,
    )
    expect(wideOrtho.projectionMatrix[0]).not.toBeCloseTo(
      tallOrtho.projectionMatrix[0],
      6,
    )
  })

  it('rejects a missing named camera id by name', () => {
    const doc = createProject({
      id: 'project-missing-shot',
      name: 'Missing',
      parts: [boxPart('part-box', { x: 0, y: 0.5, z: 0 })],
    })
    expect(() =>
      resolveShotSourceCamera(
        { kind: 'camera', cameraId: 'gone-view' },
        { document: doc, width: 64, height: 64 },
      ),
    ).toThrowError(/unknown camera "gone-view".*no longer exists/i)
  })
})

describe('saved camera shift and manual depth optics (FL8.4)', () => {
  function projectNdc(
    viewMatrix: readonly number[],
    projectionMatrix: readonly number[],
    point: { x: number; y: number; z: number },
  ): { x: number; y: number } {
    const view = new THREE.Matrix4().fromArray([...viewMatrix])
    const projection = new THREE.Matrix4().fromArray([...projectionMatrix])
    const clip = new THREE.Vector4(point.x, point.y, point.z, 1)
      .applyMatrix4(view)
      .applyMatrix4(projection)
    return { x: clip.x / clip.w, y: clip.y / clip.w }
  }

  function expectMatricesClose(expected: readonly number[], actual: readonly number[]): void {
    expect(actual).toHaveLength(16)
    for (let index = 0; index < 16; index += 1) {
      expect(actual[index]).toBeCloseTo(expected[index], 9)
    }
  }

  it('perspective shifted saved camera matches native fixed render and moves the subject right/up', async () => {
    stubCanvas()
    const baseCamera = {
      id: 'shifted-view',
      name: 'Shifted View',
      position: { x: 4.5, y: 2.5, z: 5.5 },
      target: { x: 0.25, y: 0.4, z: 0 },
      up: { x: 0.1, y: 0.99, z: 0 },
      projection: 'perspective' as const,
      fovDegrees: 52,
      shift: { x: 0.2, y: 0.15 },
    }
    const doc = createProject({
      id: 'project-shifted-shot',
      name: 'Shifted shot',
      parts: [boxPart('part-box', { x: 0.5, y: 0.5, z: 0.5 })],
      cameras: [baseCamera],
    })
    const width = 64
    const height = 64
    const native = await renderScenePng(
      doc,
      0,
      parseSceneRenderRequest({
        baseRevision: 0,
        width,
        height,
        cameraId: 'shifted-view',
      }),
      renderOptions,
    )
    expect(native.ok).toBe(true)
    if (!native.ok) return
    expect(native.fixedCamera).toMatchObject({
      shift: { x: 0.2, y: 0.15 },
    })
    const clipBounds = visiblePosedBounds(doc, new Set<string>(), undefined)
    const resolved = resolveShotSourceCamera(
      { kind: 'camera', cameraId: 'shifted-view' },
      { document: doc, width, height, clipBounds },
    )!
    expectMatricesClose(native.viewMatrix, resolved.viewMatrix)
    expectMatricesClose(native.projectionMatrix, resolved.projectionMatrix)

    const landmark = { x: 1.25, y: 1.0, z: 0.25 }
    const nativeNdc = projectNdc(native.viewMatrix, native.projectionMatrix, landmark)
    const resolvedNdc = projectNdc(resolved.viewMatrix, resolved.projectionMatrix, landmark)
    expect(Math.abs(nativeNdc.x - resolvedNdc.x) * (width / 2)).toBeLessThan(0.5)
    expect(Math.abs(nativeNdc.y - resolvedNdc.y) * (height / 2)).toBeLessThan(0.5)

    const unshiftedDoc = createProject({
      ...doc,
      cameras: [{ ...baseCamera, shift: undefined }],
    })
    const unshifted = resolveShotSourceCamera(
      { kind: 'camera', cameraId: 'shifted-view' },
      { document: unshiftedDoc, width, height, clipBounds },
    )!
    const unshiftedNdc = projectNdc(unshifted.viewMatrix, unshifted.projectionMatrix, landmark)
    // Positive x moves subject right (+NDC x); positive y moves subject up (+NDC y).
    expect(resolvedNdc.x).toBeGreaterThan(unshiftedNdc.x + 0.2)
    expect(resolvedNdc.y).toBeGreaterThan(unshiftedNdc.y + 0.15)
  })

  it('orthographic shifted saved camera matches native fixed render', async () => {
    stubCanvas()
    const doc = createProject({
      id: 'project-ortho-shift',
      name: 'Ortho shift',
      parts: [boxPart('part-box', { x: 0.5, y: 0.5, z: 0.5 })],
      cameras: [{
        id: 'ortho-shift',
        name: 'Ortho shifted',
        position: { x: 2, y: 3, z: 8 },
        target: { x: 0, y: 0.5, z: 0 },
        projection: 'orthographic',
        orthoHeight: 4,
        shift: { x: -0.1, y: 0.08 },
      }],
    })
    const native = await renderScenePng(
      doc,
      0,
      parseSceneRenderRequest({ baseRevision: 0, width: 64, height: 64, cameraId: 'ortho-shift' }),
      renderOptions,
    )
    expect(native.ok).toBe(true)
    if (!native.ok) return
    expect(native.fixedCamera).toMatchObject({ shift: { x: -0.1, y: 0.08 } })
    const resolved = resolveShotSourceCamera(
      { kind: 'camera', cameraId: 'ortho-shift' },
      {
        document: doc,
        width: 64,
        height: 64,
        clipBounds: visiblePosedBounds(doc, new Set<string>(), undefined),
      },
    )!
    expectMatricesClose(native.viewMatrix, resolved.viewMatrix)
    expectMatricesClose(native.projectionMatrix, resolved.projectionMatrix)
  })

  it('manual near/far drives resolver and native fixed render identically', async () => {
    stubCanvas()
    const doc = createProject({
      id: 'project-manual-depth',
      name: 'Manual depth',
      parts: [boxPart('part-box', { x: 0.5, y: 0.5, z: 0.5 })],
      cameras: [{
        id: 'manual-depth',
        name: 'Manual depth',
        position: { x: 4, y: 3, z: 8 },
        target: { x: 0, y: 0.5, z: 0 },
        projection: 'perspective',
        fovDegrees: 50,
        near: 1.25,
        far: 18,
      }],
    })
    const native = await renderScenePng(
      doc,
      0,
      parseSceneRenderRequest({ baseRevision: 0, width: 64, height: 64, cameraId: 'manual-depth' }),
      renderOptions,
    )
    expect(native.ok).toBe(true)
    if (!native.ok) return
    expect(native.fixedCamera).toMatchObject({ near: 1.25, far: 18 })
    const resolved = resolveShotSourceCamera(
      { kind: 'camera', cameraId: 'manual-depth' },
      {
        document: doc,
        width: 64,
        height: 64,
        clipBounds: visiblePosedBounds(doc, new Set<string>(), undefined),
      },
    )!
    expect(resolved.near).toBeCloseTo(1.25, 12)
    expect(resolved.far).toBeCloseTo(18, 12)
    expectMatricesClose(native.viewMatrix, resolved.viewMatrix)
    expectMatricesClose(native.projectionMatrix, resolved.projectionMatrix)
  })

  it('rejects invalid manual depth planes in resolver and explicit camera parse', () => {
    const doc = createProject({
      id: 'project-invalid-depth',
      name: 'Invalid depth',
      parts: [boxPart('part-box', { x: 0.5, y: 0.5, z: 0.5 })],
      cameras: [{
        id: 'bad-depth',
        name: 'Bad depth',
        position: { x: 0, y: 0, z: 5 },
        target: { x: 0, y: 0, z: 0 },
        near: 3,
        far: 3,
      }],
    })
    expect(() =>
      resolveShotSourceCamera(
        { kind: 'camera', cameraId: 'bad-depth' },
        { document: doc, width: 64, height: 64 },
      ),
    ).toThrowError(/near > 0 and far > near/)
    const base = {
      position: { x: 0, y: 0, z: 5 },
      target: { x: 0, y: 0, z: 0 },
    }
    expect(() =>
      parseSceneRenderRequest({
        baseRevision: 0,
        camera: { ...base, near: 2 },
      }),
    ).toThrowError(/near and render_scene\.camera\.far/)
    expect(() =>
      parseSceneRenderRequest({
        baseRevision: 0,
        camera: { ...base, near: 4, far: 2 },
      }),
    ).toThrowError(/far must be greater than/)
    expect(() =>
      parseSceneRenderRequest({
        baseRevision: 0,
        camera: { ...base, near: -1, far: 2 },
      }),
    ).toThrowError(/near must be finite and > 0/)
  })
})

describe('animated named camera shot resolution (FL8.10)', () => {
  it('captures a rolled record pose as a key and resolves the same optics at the keyed frame', () => {
    const position = { x: 4, y: 2, z: -7 }
    const target = { x: 0.5, y: 0.25, z: 0.75 }
    const up = { x: 0.3, y: 0.9, z: 0.15 }
    const record = {
      id: 'part-box',
      name: 'Same-string camera',
      position,
      target,
      up,
      projection: 'perspective' as const,
      fovDegrees: 57,
      shift: { x: 0.12, y: -0.04 },
      near: 0.05,
      far: 100,
    }
    const document: ProjectDocument = {
      ...createProject({
        id: 'project-animated-camera',
        name: 'Animated camera',
        parts: [boxPart('part-box', { x: 0.5, y: 0.5, z: 0.5 })],
        cameras: [record],
      }),
    }
    const key = cameraPoseKeyFromRecord(record, 0)
    expect(key.eye).toEqual(position)
    expect(key.focus).toBeCloseTo(
      Math.hypot(
        target.x - position.x,
        target.y - position.y,
        target.z - position.z,
      ),
      12,
    )
    expect(key.fovDegrees).toBe(57)
    expect(key.shift).toEqual({ x: 0.12, y: -0.04 })

    const clip: AnimationClip = {
      id: 'clip-camera',
      name: 'Camera move',
      endFrame: 24,
      loop: false,
      tracks: [],
      cameraTracks: [{ cameraId: 'part-box', keys: [key] }],
    }
    const context = {
      document,
      width: 96,
      height: 64,
      clipBounds: visiblePosedBounds(document, new Set<string>(), undefined),
    }
    const staticShot = resolveShotSourceCamera(
      { kind: 'camera', cameraId: 'part-box' },
      context,
    )!
    const animatedShot = resolveShotSourceCamera(
      { kind: 'camera', cameraId: 'part-box', animated: true },
      { ...context, clip, frame: 0 },
    )!
    expect(animatedShot.cameraId).toBe('part-box')
    expect(animatedShot.position).toEqual(staticShot.position)
    expect(animatedShot.target.x).toBeCloseTo(staticShot.target.x, 10)
    expect(animatedShot.target.y).toBeCloseTo(staticShot.target.y, 10)
    expect(animatedShot.target.z).toBeCloseTo(staticShot.target.z, 10)
    expect(animatedShot.up.x).toBeCloseTo(staticShot.up.x, 10)
    expect(animatedShot.up.y).toBeCloseTo(staticShot.up.y, 10)
    expect(animatedShot.up.z).toBeCloseTo(staticShot.up.z, 10)
    expect(animatedShot.fovDegrees).toBe(staticShot.fovDegrees)
    for (let index = 0; index < 16; index += 1) {
      expect(animatedShot.viewMatrix[index]).toBeCloseTo(
        staticShot.viewMatrix[index],
        10,
      )
      expect(animatedShot.projectionMatrix[index]).toBeCloseTo(
        staticShot.projectionMatrix[index],
        10,
      )
    }
  })

  it('requires a clip/frame for animated sources and rejects unkeyed cameras', () => {
    const record = {
      id: 'camera-hero',
      name: 'Hero',
      position: { x: 0, y: 1, z: 5 },
      target: { x: 0, y: 0, z: 0 },
      projection: 'perspective' as const,
      fovDegrees: 50,
    }
    const document = createProject({
      id: 'project-animated-camera-errors',
      name: 'Errors',
      parts: [boxPart('part-box', { x: 0.5, y: 0.5, z: 0.5 })],
      cameras: [record],
    })
    expect(() =>
      resolveShotSourceCamera(
        { kind: 'camera', cameraId: 'camera-hero', animated: true },
        { document, width: 64, height: 64 },
      ),
    ).toThrow(/requires a clip and finite frame/)
    const clip: AnimationClip = {
      id: 'clip-empty',
      name: 'Empty',
      endFrame: 12,
      loop: false,
      tracks: [],
    }
    expect(() =>
      resolveShotSourceCamera(
        { kind: 'camera', cameraId: 'camera-hero', animated: true },
        { document, width: 64, height: 64, clip, frame: 0 },
      ),
    ).toThrow(/no camera animation track/)
  })
})

describe('bounded shot plans and camera comparison sheets (FL8.16)', () => {
  function escortDocument(): ProjectDocument {
    const garden = {
      id: 'garden-view',
      name: 'Garden View',
      position: { x: 2.5, y: 3, z: 8 },
      target: { x: 0, y: 0.5, z: 0 },
      projection: 'perspective' as const,
      fovDegrees: 42,
    }
    const escort = {
      id: 'escort-cam',
      name: 'Escort',
      position: { x: -3, y: 1.8, z: 6 },
      target: { x: -1, y: 0.6, z: 0 },
      projection: 'perspective' as const,
      fovDegrees: 50,
    }
    const escortLater = {
      ...escort,
      position: { x: 3, y: 1.4, z: 6 },
      target: { x: 1, y: 0.6, z: 0 },
    }
    const clip: AnimationClip = {
      id: 'clip-escort',
      name: 'Escort pass',
      endFrame: 24,
      loop: true,
      tracks: [{
        nodeId: 'part-vessel',
        keys: [
          {
            frame: 0,
            position: { x: -1, y: 0.5, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
          {
            frame: 24,
            position: { x: 1, y: 0.5, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
        ],
      }],
      cameraTracks: [{
        cameraId: 'escort-cam',
        keys: [
          cameraPoseKeyFromRecord(escort, 0),
          cameraPoseKeyFromRecord(escortLater, 24),
        ],
      }],
    }
    return createProject({
      id: 'project-shot-plan',
      name: 'Shot plan',
      parts: [
        boxPart('part-vessel', { x: -1, y: 0.5, z: 0 }),
        boxPart('part-mark', { x: 2, y: 0.5, z: -2 }),
      ],
      cameras: [garden, escort],
      clips: [clip],
    })
  }

  const comparisonRequest = {
    baseRevision: 0,
    clipId: 'clip-escort',
    width: 96,
    height: 96,
    columns: 2,
    views: [
      { cameraId: 'garden-view', frame: 0 },
      { cameraId: 'escort-cam', frame: 0, animated: true },
      { cameraId: 'garden-view', frame: 12 },
      { cameraId: 'escort-cam', frame: 12, animated: true },
    ],
    repeat: true,
    fps: 12,
    speed: 1,
    direction: 'forward',
    paletteBudget: 'low',
    dither: true,
  }

  it('compares a static view and moving escort at matching frames in one bounded sheet and matching plan', async () => {
    stubCanvas()
    const document = escortDocument()
    const result = await renderScenePng(
      document,
      0,
      parseSceneRenderRequest(comparisonRequest),
      renderOptions,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect([result.width, result.height, result.columns]).toEqual([192, 192, 2])
    expect(result.cells).toHaveLength(4)
    expect(result.cells!.map((cell) => cell.cameraId)).toEqual([
      'garden-view',
      'escort-cam',
      'garden-view',
      'escort-cam',
    ])
    expect(result.cells!.map((cell) => cell.frame)).toEqual([0, 0, 12, 12])
    expect(result.cells!.map((cell) => cell.animated)).toEqual([
      undefined,
      true,
      undefined,
      true,
    ])
    expect(result.sourceFrames).toEqual([0, 0, 12, 12])
    expect(result.gate).toEqual({ width: 96, height: 96 })
    expect(result.sheet).toEqual({
      width: 192,
      height: 192,
      columns: 2,
      rows: 2,
    })
    // Static view holds the same camera matrices; moving escort changes them.
    expect(result.cells![0].viewMatrix).toEqual(result.cells![2].viewMatrix)
    expect(result.cells![0].projectionMatrix).toEqual(result.cells![2].projectionMatrix)
    expect(result.cells![0].fixedCamera).toEqual(result.cells![2].fixedCamera)
    expect(result.cells![1].viewMatrix).not.toEqual(result.cells![3].viewMatrix)
    expect(result.cells![1].projectionMatrix).not.toEqual(result.cells![3].projectionMatrix)
    expect(result.cells![1].fixedCamera?.fovDegrees).toBe(50)
    expect(result.cells![3].fixedCamera?.fovDegrees).toBe(50)

    // Escort matrices match the shared animated-camera resolver at each frame.
    const clip = document.clips[0]
    for (const [cellIndex, frame] of [[1, 0], [3, 12]] as const) {
      const resolved = resolveShotSourceCamera(
        { kind: 'camera', cameraId: 'escort-cam', animated: true },
        {
          document,
          width: 96,
          height: 96,
          clip,
          frame,
          clipBounds: visiblePosedBounds(document, new Set<string>(), undefined),
        },
      )!
      for (let index = 0; index < 16; index += 1) {
        expect(result.cells![cellIndex].viewMatrix[index]).toBeCloseTo(
          resolved.viewMatrix[index],
          9,
        )
        expect(result.cells![cellIndex].projectionMatrix[index]).toBeCloseTo(
          resolved.projectionMatrix[index],
          9,
        )
      }
    }

    // Normalized settings/timing/coverage reuse the shared output clock.
    expect(result.clipId).toBe('clip-escort')
    expect(result.timing?.sampleCount).toBe(12)
    expect(result.timing?.sampleFrames).toEqual([
      0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22,
    ])
    expect(result.timing?.durationSeconds).toBe(1)
    expect(result.timing?.totalDelayCs).toBe(100)
    expect(result.coverage).toMatchObject({
      plannedSampleCount: 12,
      sampledCellCount: 4,
      matchedCellCount: 4,
      unmatchedCellIndices: [],
      restCellIndices: [],
      coveredUniqueFrames: [0, 12],
      coveredSampleCount: 2,
      unsampledSampleCount: 10,
      complete: false,
    })
    expect(result.coverage?.unsampledUniqueFrames).toEqual([
      2, 4, 6, 8, 10, 14, 16, 18, 20, 22,
    ])
    expect(result.settings).toMatchObject({
      clipId: 'clip-escort',
      width: 96,
      height: 96,
      repeat: true,
      fps: 12,
      frameStep: 2,
      paletteBudget: 'low',
      paletteColors: 32,
      dither: true,
      alphaPolicy: 'binary',
      frameCount: 12,
      durationSeconds: 1,
      totalDelayCs: 100,
    })

    // Reuse the returned plan in the dialog: replanning equivalent settings
    // reproduces the composition, frame count and duration exactly.
    const reuse = gifDialogReuseFromShotPlan(result.settings!)
    expect(reuse.compositionText).toBe(
      '96 × 96 px · 1.00 s (12 frames at 24 fps)',
    )
    const replanned = planGifExport(
      document,
      'clip-escort',
      gifDialogSettingsInputFromShotPlan(result.settings!),
    )
    expect(replanned.width).toBe(result.settings!.width)
    expect(replanned.height).toBe(result.settings!.height)
    expect(replanned.frameCount).toBe(result.settings!.frameCount)
    expect(replanned.totalDelayCs).toBe(result.settings!.totalDelayCs)
    expect(gifDurationText(replanned)).toBe(reuse.durationText)

    // The read-only shot-plan query returns the same cells/matrices/plan.
    const api = createLiveEditorApi({ session: new EditorSession(document) })
    const query = api.inspectDetails({
      kind: 'shot-plan',
      clipId: 'clip-escort',
      views: comparisonRequest.views,
      width: 96,
      height: 96,
      columns: 2,
      repeat: true,
      fps: 12,
      speed: 1,
      direction: 'forward',
      paletteBudget: 'low',
      dither: true,
    }) as unknown as {
      kind: string
      revision: number
      cells: Array<{
        viewMatrix: number[]
        projectionMatrix: number[]
        frame: number | null
        cameraId?: string
        animated: boolean
      }>
      sourceFrames: Array<number | null>
      gate: { width: number; height: number }
      sheet: { width: number; height: number; columns: number; rows: number }
      timing: unknown
      coverage: unknown
      settings: unknown
    }
    expect(query.kind).toBe('shot-plan')
    expect(query.revision).toBe(0)
    expect(query.sourceFrames).toEqual(result.sourceFrames)
    expect(query.gate).toEqual(result.gate)
    expect(query.sheet).toEqual(result.sheet)
    expect(query.timing).toEqual(result.timing)
    expect(query.coverage).toEqual(result.coverage)
    expect(query.settings).toEqual(result.settings)
    expect(query.cells.map((cell) => cell.viewMatrix)).toEqual(
      result.cells!.map((cell) => cell.viewMatrix),
    )
    expect(query.cells.map((cell) => cell.projectionMatrix)).toEqual(
      result.cells!.map((cell) => cell.projectionMatrix),
    )
    expect(query.cells.map((cell) => cell.frame)).toEqual([0, 0, 12, 12])
    expect(query.cells.map((cell) => cell.animated)).toEqual([
      false,
      true,
      false,
      true,
    ])

    // Preview cell pixels match the equivalent clean single-frame render
    // (pre-encode path) for the static view at the same source frame.
    const single = await renderScenePng(
      document,
      0,
      parseSceneRenderRequest({
        baseRevision: 0,
        clipId: 'clip-escort',
        frame: 0,
        width: 96,
        height: 96,
        cameraId: 'garden-view',
      }),
      renderOptions,
    )
    expect(single.ok).toBe(true)
    if (!single.ok) return
    const sheetPixels = decodePng(
      Uint8Array.from(Buffer.from(result.png, 'base64')),
    )
    const singlePixels = decodePng(
      Uint8Array.from(Buffer.from(single.png, 'base64')),
    )
    const cellBytes = (x: number, y: number) => {
      const out = new Uint8Array(96 * 96 * 4)
      for (let row = 0; row < 96; row += 1) {
        const start = ((y + row) * sheetPixels.width + x) * 4
        out.set(sheetPixels.data.subarray(start, start + 96 * 4), row * 96 * 4)
      }
      return out
    }
    expect(cellBytes(0, 0)).toEqual(Uint8Array.from(singlePixels.data))

    // Pure plan helper yields identical cells without allocating pixels.
    const pure = computeShotPlan(
      document,
      parseSceneRenderRequest(comparisonRequest),
    )
    expect(pure.cells.map((cell) => cell.viewMatrix)).toEqual(
      result.cells!.map((cell) => cell.viewMatrix),
    )
    expect(pure.timing).toEqual(result.timing)
    console.log(
      `demo FL8.16: cells=${result.cells!.map((cell) => `${cell.cameraId}@${cell.frame}`).join(',')}`
      + ` gate=${result.gate!.width}x${result.gate!.height}`
      + ` sheet=${result.width}x${result.height}`
      + ` composition=${reuse.compositionText}`
      + ` duration=${result.timing!.durationSeconds}s delays=${result.timing!.delaysCs.join(',')}`,
    )
  })

  it('pure shot-plan view-cell matrices match rendered preset cells', async () => {
    stubCanvas()
    const doc = escortDocument()
    const request = parseSceneRenderRequest({
      baseRevision: 0,
      clipId: 'clip-escort',
      width: 64,
      height: 64,
      views: [
        { view: 'front', frame: 0 },
        { view: 'three-quarter', frame: 12 },
      ],
      columns: 2,
    })
    const rendered = await renderScenePng(doc, 0, request, renderOptions)
    expect(rendered.ok).toBe(true)
    if (!rendered.ok) return
    const planned = computeShotPlan(doc, request)
    expect(planned.cells).toHaveLength(2)
    for (let index = 0; index < 2; index += 1) {
      expect(planned.cells[index].viewMatrix).toEqual(
        rendered.cells![index].viewMatrix,
      )
      expect(planned.cells[index].projectionMatrix).toEqual(
        rendered.cells![index].projectionMatrix,
      )
      expect(planned.cells[index].framing).toEqual(rendered.cells![index].framing)
      expect(planned.cells[index].renderHeadingDegrees).toBe(
        rendered.cells![index].renderHeadingDegrees,
      )
    }
    expect(planned.cells.map((cell) => cell.source)).toEqual([
      { kind: 'view', view: 'front' },
      { kind: 'view', view: 'three-quarter' },
    ])
  })

  it('rejects invalid cell combinations, oversized sheets and missing cameras before rendering', () => {
    const doc = escortDocument()
    const base = { baseRevision: 0, clipId: 'clip-escort', width: 96, height: 96 }
    expect(() => parseSceneRenderRequest({
      ...base,
      views: [
        { view: 'front', frame: 0, animated: true },
        { cameraId: 'garden-view', animated: true, frame: 0 },
      ],
    })).toThrow(/animated requires cameraId/)
    expect(() => parseSceneRenderRequest({
      ...base,
      views: [{ cameraId: 'escort-cam', animated: true }],
    })).toThrow(/frame/)
    expect(parseSceneRenderRequest({
      ...base,
      views: [{ cameraId: 'escort-cam', frame: 0, clipId: 'clip-escort' }],
    }).views?.[0].clipId).toBe('clip-escort')
    expect(() => parseSceneRenderRequest({
      ...base,
      views: [{ cameraId: 'escort-cam', clipId: 'clip-escort' }],
    })).toThrow(/clipId requires.*frame/)
    expect(() => parseSceneRenderRequest({
      baseRevision: 0,
      clipId: 'clip-escort',
      views: [{ view: 'front' }],
    })).toThrow(/frame is required/)
    expect(() => parseSceneRenderRequest({
      ...base,
      views: Array.from({ length: 10 }, () => ({ view: 'front', frame: 0 })),
    })).toThrow(/1 and 9/)
    expect(() => parseSceneRenderRequest({
      ...base,
      width: 768,
      height: 512,
      columns: 2,
      views: [
        { view: 'front', frame: 0 },
        { view: 'back', frame: 0 },
        { view: 'left', frame: 0 },
        { view: 'right', frame: 0 },
      ],
    })).toThrow(/1024px/)
    expect(() => parseSceneRenderRequest({
      baseRevision: 0,
      fps: 12,
    })).toThrow(/fps requires render_scene\.clipId/)
    expect(() =>
      computeShotPlan(doc, parseSceneRenderRequest({
        ...base,
        views: [{ cameraId: 'missing-camera', frame: 0 }],
      })),
    ).toThrowError(/unknown camera "missing-camera"/)
    expect(() =>
      computeShotPlan(doc, parseSceneRenderRequest({
        ...base,
        views: [{ cameraId: 'escort-cam', frame: 25, animated: true }],
      })),
    ).toThrowError(/frame must be an integer from 0 to 24/)
    expect(() =>
      computeShotPlan(doc, parseSceneRenderRequest({
        ...base,
        views: [{ cameraId: 'garden-view', frame: 0 }],
        fps: 5,
      })),
    ).toThrowError(/divisors of 24/)
  })

  it('rejects stale revision, cancellation and leaves revision, history and selection untouched', async () => {
    stubCanvas()
    const doc = escortDocument()
    const session = new EditorSession(doc)
    const api = createLiveEditorApi({ session, renderOptions })

    // Stale query pin fails stale-revision.
    let staleError: unknown
    try {
      api.inspectDetails({
        kind: 'shot-plan',
        baseRevision: 9,
        clipId: 'clip-escort',
        views: [{ view: 'front', frame: 0 }],
      })
    } catch (error) {
      staleError = error
    }
    expect(staleError).toMatchObject({ code: 'stale-revision' })

    // Stale render_scene pin fails without allocation.
    await expect(api.renderScene({
      baseRevision: 7,
      clipId: 'clip-escort',
      views: [{ view: 'front', frame: 0 }],
    })).resolves.toMatchObject({ ok: false, code: 'stale-revision' })

    // Cancellation before or during render returns cancelled with no mutation.
    const abort = new AbortController()
    abort.abort()
    await expect(api.renderScene({
      baseRevision: 0,
      clipId: 'clip-escort',
      width: 32,
      height: 32,
      views: [{ view: 'front', frame: 0 }],
    }, { signal: abort.signal })).resolves.toMatchObject({
      ok: false,
      code: 'cancelled',
    })
    const liveAbort = new AbortController()
    const cancelled = api.renderScene({
      baseRevision: 0,
      clipId: 'clip-escort',
      width: 32,
      height: 32,
      views: [
        { view: 'front', frame: 0 },
        { view: 'back', frame: 0 },
      ],
    }, { signal: liveAbort.signal })
    liveAbort.abort()
    await expect(cancelled).resolves.toMatchObject({
      ok: false,
      code: 'cancelled',
    })

    // No file, revision, history, selection or playhead side effects.
    expect(session.revision).toBe(0)
    expect(session.document).toBe(doc)
    expect(session.canUndo).toBe(false)
    expect(session.canRedo).toBe(false)
    expect(session.document.clips).toBe(doc.clips)
  })
})
