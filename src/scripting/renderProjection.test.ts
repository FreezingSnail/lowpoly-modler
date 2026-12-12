/**
 * render_scene projection extensions (lowpoly-modler-aa8.8): explicit
 * perspective FOV and orthographic framing. Legacy requests (no new
 * fields) must keep the exact pre-change framing numbers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { decode as decodePng } from 'fast-png'
import * as THREE from 'three'
import { createBoxMesh } from '../editor/primitives'
import { createPart, createProject, type ProjectDocument } from '../editor/document'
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
  computeOrthographicFraming,
  parseSceneRenderRequest,
  renderScenePng,
  type CameraFramingBounds,
  type SceneRenderSuccess,
} from './sceneRender'
import { createLiveEditorApi } from './liveEditorApi'
import { EditorSession } from '../editor/session'

const WIDE_FLAT: CameraFramingBounds = {
  min: { x: -5, y: 0, z: -1 },
  max: { x: 5, y: 1, z: 1 },
}

class FrameRenderer {
  outputColorSpace = ''
  signature = 0
  camera: THREE.Camera | null = null
  setPixelRatio(): void {}
  setSize(): void {}
  setClearColor(_color?: unknown, _alpha?: number): void {}
  setRenderTarget(): void {}
  clear(): void {}
  render(scene: THREE.Scene, camera?: THREE.Camera): void {
    this.camera = camera ?? null
    let signature = 0
    scene.traverse((object) => {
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
