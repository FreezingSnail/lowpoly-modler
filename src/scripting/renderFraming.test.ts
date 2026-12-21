import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  createBoxMesh,
} from '../editor/primitives'
import {
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import type { AnimationClip } from '../editor/animationTypes'
import {
  MAX_SCENE_RENDER_PADDING,
  MAX_SCENE_RENDER_ZOOM,
  SCENE_RENDER_VIEW_PRESETS,
  SceneRenderError,
  computeCameraFraming,
  parseSceneRenderRequest,
  renderScenePng,
  type CameraFramingBounds,
} from './sceneRender'
import { createLiveEditorApi, type LiveEditorSelection } from './liveEditorApi'
import {
  ViewportCamera,
  type ViewportCameraPoseInput,
  type ViewportCameraState,
} from '../viewport/cameraControls'
import { namedCameras } from '../editor/document'
import {
  cameraPoseFromRecord,
  planCameraCapture,
  planCameraRemove,
  planSetStartupCamera,
  startupCameraPose,
} from '../ui/namedCameraPicker'

const WIDE_FLAT: CameraFramingBounds = {
  min: { x: -5, y: 0, z: -1 },
  max: { x: 5, y: 1, z: 1 },
}
const HALF_FOV_TAN = Math.tan(THREE.MathUtils.degToRad(45 / 2))

class FrameRenderer {
  outputColorSpace = ''
  signature = 0
  setPixelRatio(): void {}
  setSize(): void {}
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}
  render(scene: THREE.Scene): void {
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

function twoPartDocument(): ProjectDocument {
  return createProject({
    parts: [
      boxPart('part-near', { x: 0, y: 0, z: 0 }),
      boxPart('part-far', { x: 20, y: 0, z: 0 }),
    ],
  })
}

function orbitingDocument(): ProjectDocument {
  const base = twoPartDocument()
  const part = base.parts[0]
  const clip: AnimationClip = {
    id: 'clip-orbit', name: 'Orbit', endFrame: 10, loop: false,
    tracks: [{
      nodeId: part.id,
      keys: [
        { frame: 0, position: { ...part.position }, rotation: { ...part.rotation }, scale: { x: 1, y: 1, z: 1 } },
        { frame: 10, position: { x: 10, y: 0, z: 0 }, rotation: { ...part.rotation }, scale: { x: 1, y: 1, z: 1 } },
      ],
    }],
  }
  return { ...base, clips: [clip] }
}

describe('computeCameraFraming', () => {
  it('fits bounding sphere in both axes: tall aspect needs larger distance', () => {
    const wide = computeCameraFraming({ bounds: WIDE_FLAT, aspect: 2 })
    const tall = computeCameraFraming({ bounds: WIDE_FLAT, aspect: 0.5 })
    const square = computeCameraFraming({ bounds: WIDE_FLAT, aspect: 1 })
    expect(tall.distance).toBeGreaterThan(wide.distance)
    expect(square.distance).toBeCloseTo(wide.distance)
    for (const [f, aspect] of [[wide, 2], [tall, 0.5], [square, 1]] as const) {
      expect(f.radius).toBeLessThanOrEqual(f.distance * HALF_FOV_TAN + 1e-9)
      expect(f.radius).toBeLessThanOrEqual(f.distance * HALF_FOV_TAN * aspect + 1e-9)
      expect(f.center).toEqual([0, 0.5, 0])
    }
  })

  it('padding scales distance by exactly (1+padding); zoom divides exactly', () => {
    const base = computeCameraFraming({ bounds: WIDE_FLAT, aspect: 1 })
    const padded = computeCameraFraming({ bounds: WIDE_FLAT, aspect: 1, padding: 0.5 })
    expect(padded.distance / base.distance).toBeCloseTo(1.5)
    expect(padded.radius / base.radius).toBeCloseTo(1.5)
    const zoomed = computeCameraFraming({ bounds: WIDE_FLAT, aspect: 1, zoom: 2 })
    expect(zoomed.distance).toBeCloseTo(base.distance / 2)
    const zoomedOut = computeCameraFraming({ bounds: WIDE_FLAT, aspect: 1, zoom: 0.5 })
    expect(zoomedOut.distance).toBeCloseTo(base.distance * 2)
    expect(zoomed.distance).toBeLessThan(base.distance)
  })

  it('near/far sane at extremes: 0<near<distance<far, far>distance+effectiveRadius', () => {
    for (const input of [
      { zoom: MAX_SCENE_RENDER_ZOOM, padding: MAX_SCENE_RENDER_PADDING },
      { zoom: 0.001, padding: 0 },
      { zoom: 1, padding: 0 },
    ]) {
      const f = computeCameraFraming({ bounds: WIDE_FLAT, aspect: 1, ...input })
      expect(f.near).toBeGreaterThan(0)
      expect(f.near).toBeLessThan(f.distance)
      expect(f.far).toBeGreaterThan(f.distance)
      expect(f.far).toBeGreaterThan(f.distance + f.radius)
    }
  })

  it('position lies distance from center along yaw/tilt; top looks straight down', () => {
    const front = computeCameraFraming({ bounds: WIDE_FLAT, aspect: 1, yawDegrees: 0, tiltDegrees: 0 })
    expect(front.position[0]).toBeCloseTo(0)
    expect(front.position[1]).toBeCloseTo(0.5)
    expect(front.position[2]).toBeCloseTo(front.distance)
    const top = computeCameraFraming({ bounds: WIDE_FLAT, aspect: 1, yawDegrees: 0, tiltDegrees: -90 })
    expect(top.position[1]).toBeCloseTo(0.5 + top.distance)
    expect(Math.abs(top.position[0])).toBeLessThan(1e-9)
    expect(Math.abs(top.position[2])).toBeLessThan(1e-6)
  })

  it('degenerate point bounds fall back to finite radius; invalid input throws', () => {
    const point: CameraFramingBounds = { min: { x: 1, y: 2, z: 3 }, max: { x: 1, y: 2, z: 3 } }
    const f = computeCameraFraming({ bounds: point, aspect: 1 })
    expect(f.center).toEqual([1, 2, 3])
    expect(f.radius).toBeGreaterThan(0)
    expect(Number.isFinite(f.distance)).toBe(true)
    expect(() => computeCameraFraming({ bounds: WIDE_FLAT, aspect: 0 })).toThrow(RangeError)
    expect(() => computeCameraFraming({ bounds: WIDE_FLAT, aspect: Number.NaN })).toThrow(RangeError)
    expect(() => computeCameraFraming({ bounds: WIDE_FLAT, aspect: 1, padding: -1 })).toThrow(RangeError)
    expect(() => computeCameraFraming({ bounds: WIDE_FLAT, aspect: 1, zoom: 0 })).toThrow(RangeError)
    expect(() => computeCameraFraming({ bounds: WIDE_FLAT, aspect: 1, fovDegrees: 180 })).toThrow(RangeError)
  })
})

describe('view presets', () => {
  it('pins camera-convention yaw/tilt per named view', () => {
    expect(SCENE_RENDER_VIEW_PRESETS).toEqual({
      front: { yawDegrees: 0, tiltDegrees: 0 },
      back: { yawDegrees: 180, tiltDegrees: 0 },
      left: { yawDegrees: 90, tiltDegrees: 0 },
      right: { yawDegrees: -90, tiltDegrees: 0 },
      'three-quarter': { yawDegrees: 45, tiltDegrees: -20 },
      top: { yawDegrees: 0, tiltDegrees: -90 },
    })
  })
})

describe('parseSceneRenderRequest framing fields', () => {
  it('defaults preserve legacy angles and add padding 0 / zoom 1', () => {
    expect(parseSceneRenderRequest({ baseRevision: 9 })).toEqual({
      baseRevision: 9, width: 512, height: 512, yawDegrees: 0, tiltDegrees: -20, padding: 0, zoom: 1,
    })
  })

  it('view preset supplies both angles (render yaw = -camera yaw); explicit fields override per-axis', () => {
    const tq = parseSceneRenderRequest({ baseRevision: 1, view: 'three-quarter' })
    expect(tq).toMatchObject({ yawDegrees: -45, tiltDegrees: -20, view: 'three-quarter' })
    const left = parseSceneRenderRequest({ baseRevision: 1, view: 'left' })
    expect(left).toMatchObject({ yawDegrees: -90, tiltDegrees: 0 })
    const overridden = parseSceneRenderRequest({ baseRevision: 1, view: 'front', yawDegrees: 30 })
    expect(overridden).toMatchObject({ yawDegrees: 30, tiltDegrees: 0 })
    const overriddenTilt = parseSceneRenderRequest({ baseRevision: 1, view: 'top', tiltDegrees: -45 })
    expect(overriddenTilt).toMatchObject({ yawDegrees: 0, tiltDegrees: -45 })
  })

  it('accepts frame alone and deduped targets; rejects clipId alone', () => {
    expect(parseSceneRenderRequest({ baseRevision: 1, frame: 4 })).toMatchObject({ frame: 4 })
    expect(() => parseSceneRenderRequest({ baseRevision: 1, clipId: 'c' })).toThrow(SceneRenderError)
    const t = parseSceneRenderRequest({ baseRevision: 1, targetPartIds: ['a', 'a', 'b'] })
    expect(t.targetPartIds).toEqual(['a', 'b'])
  })

  it('rejects invalid padding/zoom/view/targets/frame', () => {
    const cases: unknown[] = [
      { baseRevision: 1, padding: -0.1 },
      { baseRevision: 1, padding: MAX_SCENE_RENDER_PADDING + 0.1 },
      { baseRevision: 1, padding: Number.NaN },
      { baseRevision: 1, zoom: 0 },
      { baseRevision: 1, zoom: -2 },
      { baseRevision: 1, zoom: MAX_SCENE_RENDER_ZOOM + 1 },
      { baseRevision: 1, zoom: Number.POSITIVE_INFINITY },
      { baseRevision: 1, view: 'diagonal' },
      { baseRevision: 1, view: 3 },
      { baseRevision: 1, targetPartIds: 'part-a' },
      { baseRevision: 1, targetPartIds: [123] },
      { baseRevision: 1, targetPartIds: [''] },
      { baseRevision: 1, targetPartIds: [] },
      { baseRevision: 1, targetPartIds: [], targetGroupIds: [] },
      { baseRevision: 1, targetGroupIds: [] },
      { baseRevision: 1, frame: -1 },
      { baseRevision: 1, frame: 1.5 },
    ]
    for (const c of cases) {
      expect(() => parseSceneRenderRequest(c), JSON.stringify(c)).toThrow(SceneRenderError)
    }
    expect(parseSceneRenderRequest({ baseRevision: 1, padding: MAX_SCENE_RENDER_PADDING, zoom: MAX_SCENE_RENDER_ZOOM }))
      .toMatchObject({ padding: MAX_SCENE_RENDER_PADDING, zoom: MAX_SCENE_RENDER_ZOOM })
  })
})

describe('renderScenePng framing', () => {
  const baseReq = { baseRevision: 1, width: 32, height: 32, yawDegrees: 0, tiltDegrees: -20, padding: 0, zoom: 1 }

  it('unknown target part/group give distinct codes; empty-geometry targets give empty-scene', async () => {
    stubCanvas()
    const doc = createProject({
      parts: [boxPart('part-a'), createPart({ id: 'part-empty', name: 'Empty', mesh: { vertices: [], faces: [] } })],
      groups: [{ id: 'group-empty', name: 'Empty group', parentGroupId: null, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } }],
    })
    await expect(renderScenePng(doc, 1, { ...baseReq, targetPartIds: ['part-missing'] }, renderOptions))
      .rejects.toMatchObject({ code: 'unknown-part' })
    await expect(renderScenePng(doc, 1, { ...baseReq, targetGroupIds: ['group-missing'] }, renderOptions))
      .rejects.toMatchObject({ code: 'unknown-group' })
    await expect(renderScenePng(doc, 1, { ...baseReq, targetPartIds: ['part-empty'] }, renderOptions))
      .rejects.toMatchObject({ code: 'empty-scene' })
    await expect(renderScenePng(doc, 1, { ...baseReq, targetGroupIds: ['group-empty'] }, renderOptions))
      .rejects.toMatchObject({ code: 'empty-scene' })
  })

  it('targets union: group descendants included; framing follows target not whole scene', async () => {
    stubCanvas()
    const part = boxPart('part-in', { x: 2, y: 0, z: 0 })
    const doc = createProject({
      parts: [part, boxPart('part-out', { x: 50, y: 0, z: 0 })],
      groups: [{ id: 'group-a', name: 'A', parentGroupId: null, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } }],
    })
    doc.parts[0] = { ...doc.parts[0], parentGroupId: 'group-a' }
    const targeted = await renderScenePng(doc, 1, { ...baseReq, targetGroupIds: ['group-a'] }, renderOptions)
    expect(targeted.framing.center[0]).toBeCloseTo(2)
    const whole = await renderScenePng(doc, 1, baseReq, renderOptions)
    expect(whole.framing.center[0]).toBeCloseTo(26)
    expect(targeted.framing.distance).toBeLessThan(whole.framing.distance)
  })

  it('animated bounds: frame-only samples all clips, clamps past end; omitted frame is rest', async () => {
    stubCanvas()
    const doc = orbitingDocument()
    const rest = await renderScenePng(doc, 1, { ...baseReq, targetPartIds: ['part-near'] }, renderOptions)
    expect(rest.framing.center[0]).toBeCloseTo(0)
    const mid = await renderScenePng(doc, 1, { ...baseReq, targetPartIds: ['part-near'], frame: 5 }, renderOptions)
    expect(mid.framing.center[0]).toBeCloseTo(5)
    const clamped = await renderScenePng(doc, 1, { ...baseReq, targetPartIds: ['part-near'], frame: 999 }, renderOptions)
    expect(clamped.framing.center[0]).toBeCloseTo(10)
  })

  it('padding/zoom move structured distance exactly; top view renders ok', async () => {
    stubCanvas()
    const doc = twoPartDocument()
    const plain = await renderScenePng(doc, 1, { ...baseReq, targetPartIds: ['part-near'] }, renderOptions)
    const padded = await renderScenePng(doc, 1, { ...baseReq, targetPartIds: ['part-near'], padding: 0.5 }, renderOptions)
    expect(padded.framing.distance / plain.framing.distance).toBeCloseTo(1.5)
    const zoomed = await renderScenePng(doc, 1, { ...baseReq, targetPartIds: ['part-near'], zoom: 2 }, renderOptions)
    expect(zoomed.framing.distance).toBeCloseTo(plain.framing.distance / 2)
    const top = await renderScenePng(doc, 1, { ...baseReq, targetPartIds: ['part-near'], yawDegrees: 0, tiltDegrees: -90 }, renderOptions)
    expect(top.ok).toBe(true)
    expect(top.png.length).toBeGreaterThan(0)
    expect(top.framing.tiltDegrees).toBe(-90)
  })

  it('demo: same close-up before/after paint-only edit keeps framing, pixels differ', async () => {
    stubCanvas()
    const recolored = (): ProjectDocument => {
      const doc = twoPartDocument()
      const part = doc.parts[0]
      return {
        ...doc,
        parts: doc.parts.map((p, i) => i === 0
          ? { ...p, mesh: { ...p.mesh, faces: p.mesh.faces.map((f) => ({ ...f, baseColor: [255, 0, 0, 255] as const })) } }
          : p),
      }
      void part
    }
    const req = { ...baseReq, targetPartIds: ['part-near'], padding: 0.25, zoom: 1.5 }
    const before = await renderScenePng(twoPartDocument(), 1, req, renderOptions)
    const after = await renderScenePng(recolored(), 1, req, renderOptions)
    expect(after.framing).toEqual(before.framing)
    expect(after.png).not.toEqual(before.png)
  })
})

describe('frameNodes / restoreView (fake host)', () => {
  function setup(withHooks = true) {
    const session = new EditorSession(twoPartDocument())
    const selection: LiveEditorSelection = { partIds: ['part-far'], groupIds: [], faceIds: [] }
    let state: ViewportCameraState = {
      position: { x: 9, y: 9, z: 9 }, target: { x: 0, y: 0, z: 0 }, aspect: 1,
    }
    const api = createLiveEditorApi({
      session,
      getSelection: () => selection,
      ...(withHooks ? {
        getCameraState: () => ({ ...state }),
        setCameraState: (s: ViewportCameraPoseInput) => {
          state = { ...s, aspect: s.aspect ?? state.aspect }
        },
      } : {}),
    })
    return { session, api, selection, getState: () => state }
  }

  it('frames target, restoreView round-trips camera exactly, model untouched', () => {
    const { session, api, selection, getState } = setup()
    const before = session.document
    const framed = api.frameNodes({ targetPartIds: ['part-near'] })
    expect(framed.ok).toBe(true)
    if (framed.ok) {
      expect(framed.target.x).toBeCloseTo(0)
      const d = Math.hypot(
        getState().position.x - getState().target.x,
        getState().position.y - getState().target.y,
        getState().position.z - getState().target.z,
      )
      expect(d).toBeCloseTo(framed.framing.distance)
    }
    expect(session.revision).toBe(0)
    expect(session.document).toBe(before)
    expect(selection.partIds).toEqual(['part-far'])

    const restored = api.restoreView()
    expect(restored).toMatchObject({ ok: true })
    expect(getState().position).toEqual({ x: 9, y: 9, z: 9 })
    expect(getState().target).toEqual({ x: 0, y: 0, z: 0 })
    expect(session.revision).toBe(0)
    expect(session.document).toBe(before)
  })

  it('restore without save is no-saved-view; unsupported host still returns framing', () => {
    const { api } = setup()
    expect(api.restoreView()).toMatchObject({ ok: false, code: 'no-saved-view' })
    const bare = setup(false).api
    const result = bare.frameNodes({ targetPartIds: ['part-near'] })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('unsupported-host')
      expect(result.framing).toBeDefined()
      expect(result.framing?.center[0]).toBeCloseTo(0)
    }
  })

  it('cameraView rejects stale, unknown, busy and unsupported requests without changing the camera', () => {
    const { session, api, getState } = setup()
    const before = getState()
    expect(api.cameraView({ baseRevision: 1, cameraId: 'missing' })).toMatchObject({ ok: false, code: 'stale-revision' })
    expect(api.cameraView({ baseRevision: 0, cameraId: 'missing' })).toMatchObject({ ok: false, code: 'unknown-camera' })
    expect(getState()).toEqual(before)
    const bare = setup(false).api
    expect(bare.cameraView({ baseRevision: 0, cameraId: 'missing' })).toMatchObject({ ok: false, code: 'unknown-camera' })
    session.begin()
    expect(api.cameraView({ baseRevision: 0, cameraId: null })).toMatchObject({ ok: false, code: 'busy' })
    expect(getState()).toEqual(before)
  })

  it('restoreView round-trips orthographic lens fields (R05)', () => {
    const session = new EditorSession(twoPartDocument())
    const selection: LiveEditorSelection = { partIds: ['part-near'], groupIds: [], faceIds: [] }
    let state: ViewportCameraState = {
      position: { x: 9, y: 9, z: 9 },
      target: { x: 0, y: 0, z: 0 },
      aspect: 1,
      fovDegrees: 50,
      projection: 'orthographic',
      orthoHeight: 7,
    }
    const api = createLiveEditorApi({
      session,
      getSelection: () => selection,
      getCameraState: () => ({ ...state }),
      setCameraState: (s: ViewportCameraPoseInput) => {
        state = { ...s, aspect: s.aspect ?? state.aspect }
      },
    })
    expect(api.frameNodes({ targetPartIds: ['part-near'] }).ok).toBe(true)
    expect(api.restoreView()).toMatchObject({
      ok: true,
      cameraState: { projection: 'orthographic', orthoHeight: 7, fovDegrees: 50 },
    })
    expect(state.projection).toBe('orthographic')
    expect(state.orthoHeight).toBe(7)
    expect(state.position).toEqual({ x: 9, y: 9, z: 9 })
  })

  it('distinct unknown codes and top preset applies above-target position', () => {
    const { api, getState } = setup()
    expect(api.frameNodes({ targetPartIds: ['missing'] })).toMatchObject({ ok: false, code: 'unknown-part' })
    expect(api.frameNodes({ targetGroupIds: ['missing'] })).toMatchObject({ ok: false, code: 'unknown-group' })
    expect(api.frameNodes({ targetPartIds: [] })).toMatchObject({ ok: false, code: 'invalid-arguments' })
    const top = api.frameNodes({ targetPartIds: ['part-near'], view: 'top' })
    expect(top.ok).toBe(true)
    expect(getState().position.y).toBeGreaterThan(getState().target.y + 1)
    expect(Math.abs(getState().position.x - getState().target.x)).toBeLessThan(1e-6)
  })
})

describe('frameNodes / restoreView (real rig host, large scene)', () => {
  function wideDocument(): ProjectDocument {
    const ground = createPart({
      id: 'part-wide',
      name: 'Wide',
      transform: {
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 10000, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-wide' }),
    })
    const near = createPart({
      id: 'part-near',
      name: 'Near',
      transform: {
        position: { x: 4000, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'part-near' }),
    })
    return createProject({ id: 'project-4yi3', name: '4yi.3 wide', parts: [ground, near] })
  }

  function realRigSetup() {
    const session = new EditorSession(wideDocument())
    const rig = new ViewportCamera()
    rig.setViewportSize(1280, 800)
    // Original large pose (distance ~32k, beyond the legacy 200 cap).
    rig.setCameraState({
      position: { x: 20000, y: 15000, z: 20000 },
      target: { x: 0, y: 0, z: 0 },
    })
    const api = createLiveEditorApi({
      session,
      getCameraState: () => rig.getCameraState(),
      setCameraState: (s) => rig.setCameraState(s),
    })
    return { session, api, rig }
  }

  it('frameNodes applies the reported large pose exactly; wheel works after; restore returns', () => {
    const { session, api, rig } = realRigSetup()
    const original = rig.getCameraState()
    const before = session.document

    const framed = api.frameNodes({ targetPartIds: ['part-wide'] })
    expect(framed.ok).toBe(true)
    if (!framed.ok) return
    expect(framed.framing.distance).toBeGreaterThan(200)
    const applied = rig.getCameraState()
    const dist = (s: ViewportCameraState) => Math.hypot(
      s.position.x - s.target.x,
      s.position.y - s.target.y,
      s.position.z - s.target.z,
    )
    expect(dist(applied)).toBeGreaterThan(200)
    expect(dist(applied)).toBeCloseTo(framed.framing.distance, 3)
    for (const axis of ['x', 'y', 'z'] as const) {
      expect(applied.position[axis]).toBeCloseTo(framed.position[axis], 3)
      expect(applied.target[axis]).toBeCloseTo(framed.target[axis], 3)
    }
    expect(session.revision).toBe(0)
    expect(session.document).toBe(before)
    expect(session.canUndo).toBe(false)

    // Normal wheel input still works afterward (outward grows scale).
    const beforeZoom = dist(applied)
    rig.zoom(120)
    expect(dist(rig.getCameraState())).toBeGreaterThan(beforeZoom)

    const restored = api.restoreView()
    expect(restored).toMatchObject({ ok: true })
    const after = rig.getCameraState()
    expect(dist(after)).toBeCloseTo(dist(original), 6)
    for (const axis of ['x', 'y', 'z'] as const) {
      expect(after.position[axis]).toBeCloseTo(original.position[axis], 6)
      expect(after.target[axis]).toBeCloseTo(original.target[axis], 6)
    }
    expect(session.revision).toBe(0)
    expect(session.document).toBe(before)
  })

  it('invalid poses (non-finite, zero-length) leave the rig untouched', () => {
    const { rig } = realRigSetup()
    const beforeState = rig.getCameraState()
    rig.setCameraState({
      position: { x: Number.NaN, y: 0, z: 0 },
      target: { x: 0, y: 0, z: 0 },
    })
    rig.setCameraState({
      position: { x: 5, y: 5, z: 5 },
      target: { x: 5, y: 5, z: 5 },
    })
    const after = rig.getCameraState()
    expect(after.position).toEqual(beforeState.position)
    expect(after.target).toEqual(beforeState.target)
  })
})

describe('named camera capture/recall (R16)', () => {
  it('capture two poses, switch repeatedly transiently, only saves add undo', () => {
    const session = new EditorSession(twoPartDocument())
    const selection: LiveEditorSelection = {
      partIds: ['part-near'], groupIds: [], faceIds: [],
    }
    let selectionReads = 0
    const api = createLiveEditorApi({
      session,
      getSelection: () => {
        selectionReads += 1
        return selection
      },
    })
    const rig = new ViewportCamera()
    rig.setViewportSize(800, 400)

    // Capture pose A (perspective, custom fov) and pose B (orthographic).
    rig.setCameraState({
      position: { x: 6, y: 4, z: 8 },
      target: { x: 0, y: 0.5, z: 0 },
      fovDegrees: 60,
    })
    const poseA = rig.getCameraState()
    const saveA = api.execute({
      dslVersion: 1, baseRevision: session.revision,
      commands: [planCameraCapture(namedCameras(session.document), poseA, { name: 'Alpha' })],
    })
    expect(saveA.ok).toBe(true)
    const idA = namedCameras(session.document)[0]?.id
    expect(idA).toBeTruthy()

    rig.setNamedView('front')
    const poseB = rig.getCameraState()
    const saveB = api.execute({
      dslVersion: 1, baseRevision: session.revision,
      commands: [planCameraCapture(namedCameras(session.document), poseB, { name: 'Front ortho' })],
    })
    expect(saveB.ok).toBe(true)
    expect(namedCameras(session.document)).toHaveLength(2)
    const recordA = namedCameras(session.document).find((c) => c.id === idA)!
    const recordB = namedCameras(session.document).find((c) => c.name === 'Front ortho')!
    expect(recordA.fovDegrees).toBe(60)
    expect(recordB.projection).toBe('orthographic')

    // Recall repeatedly: rig pose matches the captured record exactly,
    // document/selection/revision untouched (transient, no undo entry).
    const docBefore = session.document
    const revBefore = session.revision
    const selectionReadsBefore = selectionReads
    for (let round = 0; round < 3; round += 1) {
      rig.setCameraState(cameraPoseFromRecord(recordA))
      const backA = rig.getCameraState()
      expect(backA.projection).toBe('perspective')
      expect(backA.fovDegrees).toBe(60)
      expect(backA.position.x).toBeCloseTo(poseA.position.x, 6)
      expect(backA.position.y).toBeCloseTo(poseA.position.y, 6)
      expect(backA.position.z).toBeCloseTo(poseA.position.z, 6)
      expect(backA.target).toEqual(poseA.target)

      rig.setCameraState(cameraPoseFromRecord(recordB))
      const backB = rig.getCameraState()
      expect(backB.projection).toBe('orthographic')
      expect(backB.orthoHeight).toBeCloseTo(poseB.orthoHeight!, 6)
      expect(rig.orthographic.top).toBeCloseTo(poseB.orthoHeight! / 2, 6)
    }
    expect(session.document).toBe(docBefore)
    expect(session.revision).toBe(revBefore)
    expect(selectionReads).toBe(selectionReadsBefore)
    expect(selection).toEqual({
      partIds: ['part-near'], groupIds: [], faceIds: [],
    })

    // Replace is persistent (one undo step); recall after it is not.
    rig.setCameraState({ position: { x: -6, y: 3, z: 9 }, target: { x: 1, y: 0, z: 0 } })
    const replaced = api.execute({
      dslVersion: 1, baseRevision: session.revision,
      commands: [planCameraCapture(
        namedCameras(session.document), rig.getCameraState(),
        { cameraId: idA },
      )],
    })
    expect(replaced.ok).toBe(true)
    expect(namedCameras(session.document).find((c) => c.id === idA)?.position.x).toBeCloseTo(-6, 9)

    // Undo removes the replace only; saves remain. Undo twice more removes them.
    expect(session.undo()).toBe(true)
    expect(namedCameras(session.document).find((c) => c.id === idA)?.position.x).toBeCloseTo(6, 9)
    expect(session.undo()).toBe(true)
    expect(namedCameras(session.document)).toHaveLength(1)
    expect(session.undo()).toBe(true)
    expect(namedCameras(session.document)).toHaveLength(0)
    expect(session.canUndo).toBe(false)

    // Remove planning executes through the same persistent path.
    rig.setCameraState(cameraPoseFromRecord(recordA))
    const saveAgain = api.execute({
      dslVersion: 1, baseRevision: session.revision,
      commands: [planCameraCapture([], rig.getCameraState(), { cameraId: 'camera-x', name: 'X' })],
    })
    expect(saveAgain.ok).toBe(true)
    const removed = api.execute({
      dslVersion: 1, baseRevision: session.revision,
      commands: [planCameraRemove('camera-x')],
    })
    expect(removed.ok).toBe(true)
    expect(namedCameras(session.document)).toHaveLength(0)
  })
})

describe('startup camera (R08)', () => {
  it('opens at the saved hero pose then orbits freely; legacy/deleted fall back', () => {
    const session = new EditorSession(twoPartDocument())
    const api = createLiveEditorApi({ session })
    const rig = new ViewportCamera()
    rig.setViewportSize(800, 400)

    // Legacy startup: no default -> null pose, rig untouched (default framing).
    const legacyRig = new ViewportCamera()
    legacyRig.setViewportSize(800, 400)
    const legacyBefore = legacyRig.getCameraState()
    expect(startupCameraPose(session.document)).toBeNull()
    expect(legacyRig.getCameraState().position).toEqual(legacyBefore.position)

    // Capture hero pose, save, mark startup camera (persistent commands).
    rig.setCameraState({
      position: { x: 6, y: 4, z: 8 },
      target: { x: 0, y: 0.5, z: 0 },
      fovDegrees: 55,
    })
    const heroPose = rig.getCameraState()
    const saved = api.execute({
      dslVersion: 1, baseRevision: session.revision,
      commands: [planCameraCapture(
        namedCameras(session.document), heroPose,
        { cameraId: 'camera-hero', name: 'Hero' },
      )],
    })
    expect(saved.ok).toBe(true)
    const started = api.execute({
      dslVersion: 1, baseRevision: session.revision,
      commands: [planSetStartupCamera('camera-hero')],
    })
    expect(started.ok).toBe(true)
    expect(session.document.presentation?.defaultCameraId).toBe('camera-hero')

    // Simulated open: fresh rig applies startup pose once, then orbits freely.
    const opened = new ViewportCamera()
    opened.setViewportSize(800, 400)
    const pose = startupCameraPose(session.document)
    expect(pose).not.toBeNull()
    opened.setCameraState(pose!)
    const atHero = opened.getCameraState()
    expect(atHero.fovDegrees).toBe(55)
    expect(atHero.position.x).toBeCloseTo(heroPose.position.x, 6)
    expect(atHero.position.y).toBeCloseTo(heroPose.position.y, 6)
    expect(atHero.position.z).toBeCloseTo(heroPose.position.z, 6)
    opened.orbit(40, 10)
    expect(opened.getCameraState().position).not.toEqual(atHero.position)

    // Unknown startup id rejects naming the field; document untouched.
    const before = session.document
    const unknown = api.execute({
      dslVersion: 1, baseRevision: session.revision,
      commands: [planSetStartupCamera('camera-missing')],
    })
    expect(unknown).toMatchObject({ ok: false })
    if (!unknown.ok) {
      expect(unknown.issues[0]?.code).toBe('unknown-camera')
      expect(unknown.issues[0]?.path).toBe('commands[0].defaultCameraId')
    }
    expect(session.document).toBe(before)

    // Deleting the startup record clears the default in the same step;
    // startup resolution falls back to legacy (null).
    const removed = api.execute({
      dslVersion: 1, baseRevision: session.revision,
      commands: [planCameraRemove('camera-hero')],
    })
    expect(removed.ok).toBe(true)
    expect(session.document.presentation?.defaultCameraId).toBeUndefined()
    expect(startupCameraPose(session.document)).toBeNull()

    // Explicit clear also works when a record exists.
    rig.setCameraState(heroPose)
    expect(api.execute({
      dslVersion: 1, baseRevision: session.revision,
      commands: [planCameraCapture([], rig.getCameraState(), { cameraId: 'camera-hero', name: 'Hero' })],
    }).ok).toBe(true)
    expect(api.execute({
      dslVersion: 1, baseRevision: session.revision,
      commands: [planSetStartupCamera('camera-hero')],
    }).ok).toBe(true)
    expect(api.execute({
      dslVersion: 1, baseRevision: session.revision,
      commands: [planSetStartupCamera(null)],
    }).ok).toBe(true)
    expect(session.document.presentation?.defaultCameraId).toBeUndefined()
    expect(startupCameraPose(session.document)).toBeNull()
  })
})

it('recalls both saved projections and restores a generation-scoped view without editing', () => {
  const doc = twoPartDocument()
  doc.cameras = [
    { id: 'front', name: 'Front', position: { x: 0, y: 0, z: 5 }, target: { x: 0, y: 0, z: 0 }, fovDegrees: 43 },
    { id: 'side', name: 'Side', position: { x: 5, y: 0, z: 0 }, target: { x: 0, y: 0, z: 0 }, projection: 'orthographic', orthoHeight: 3 },
  ]
  const session = new EditorSession(doc)
  let generation = 1
  const initial = { position: { x: 5, y: 2, z: 8 }, target: { x: 0, y: 1, z: 0 }, aspect: 1 }
  let view: ViewportCameraState = initial
  const picker: Array<string | null> = []
  const api = createLiveEditorApi({
    session, getProjectGeneration: () => generation, getCameraState: () => view,
    setCameraState: (pose) => { view = { ...pose, aspect: 1 } },
    onCameraView: (id) => picker.push(id),
  })
  const recall = (cameraId: string | null) => api.cameraView({ baseRevision: 0, cameraId })
  expect(recall('front').ok).toBe(true)
  expect(view.fovDegrees).toBe(43)
  expect(recall('side').ok).toBe(true)
  expect(view.orthoHeight).toBe(3)
  expect(recall(null).ok).toBe(true)
  expect(view).toEqual(initial)
  expect(picker).toEqual(['front', 'side', null])
  expect(session.revision).toBe(0)
  expect(recall('front').ok).toBe(true)
  generation = 2
  expect(recall(null).code).toBe('no-saved-view')
  expect(createLiveEditorApi({ session }).cameraView({ baseRevision: 0, cameraId: 'front' }).code).toBe('unsupported-host')
})
