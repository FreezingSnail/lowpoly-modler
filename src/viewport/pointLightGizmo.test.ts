import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  createPart,
  createProject,
  patchProjectPresentation,
  type PointLightRecord,
  type ProjectPresentation,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { LightGestureController } from '../ui/lightGesture'
import {
  resolveLightingControlValues,
} from '../ui/lightingControls'
import LightingPanel from '../ui/LightingPanel'
import { DocumentScene } from './sceneObjects'
import {
  PointLightGizmoDragController,
  PointLightGizmoOverlay,
  attachPointLightGizmoCancelListeners,
  isPointLightGizmoEnabled,
  pointLightGizmoOwner,
  proxyWorldPosition,
  resolveSelectedPointLightId,
  setProxyWorldPosition,
  type PointLightGizmoCancelEvent,
} from './pointLightGizmo'

function pointLight(
  id: string,
  position: Vec3,
  overrides: Partial<PointLightRecord> = {},
): PointLightRecord {
  return {
    id,
    color: [170, 220, 255],
    position: { ...position },
    intensity: 2,
    range: 6,
    ...overrides,
  }
}

class ManualFrames {
  private readonly queue = new Map<object, () => void>()
  readonly request = (callback: () => void): unknown => {
    const handle = {}
    this.queue.set(handle, callback)
    return handle
  }
  readonly cancel = (handle: unknown): void => {
    this.queue.delete(handle as object)
  }
  get pending(): number { return this.queue.size }
  runFrame(): number {
    const callbacks = [...this.queue.values()]
    this.queue.clear()
    for (const c of callbacks) c()
    return callbacks.length
  }
}

function clonePresentation(
  p: ProjectPresentation | undefined,
): ProjectPresentation | undefined {
  return p === undefined ? undefined : (JSON.parse(JSON.stringify(p)) as ProjectPresentation)
}

function makeRig(pointLights: readonly PointLightRecord[]) {
  const presentation: ProjectPresentation = { pointLights: [...pointLights] }
  const part = createPart({
    id: 'part-engine',
    name: 'Engine',
    mesh: createBoxMesh({ idPrefix: 'part-engine' }),
  })
  const session = new EditorSession(
    createProject({ parts: [part], presentation }),
  )
  const frames = new ManualFrames()
  const previews: Array<ProjectPresentation | undefined> = []
  let commitCalls = 0
  const controller = new LightGestureController({
    getState: () => ({
      revision: session.revision,
      generation: session.generation,
      isEditing: session.isEditing,
    }),
    getCommittedPresentation: () => session.committedDocument.presentation,
    onPreview: (next) => previews.push(clonePresentation(next)),
    onCommit: (patch) => {
      commitCalls += 1
      try {
        return session.apply((c) => patchProjectPresentation(c, patch))
          ? 'applied' : 'no-op'
      } catch { return 'rejected' }
    },
    requestFrame: frames.request,
    cancelFrame: frames.cancel,
  })
  const drag = new PointLightGizmoDragController({
    getLights: () =>
      session.committedDocument.presentation?.pointLights ?? [],
    lightGesture: controller,
  })
  return {
    session, frames, controller, drag, previews,
    get commitCalls() { return commitCalls },
  }
}

class FakeCancelTarget {
  private readonly listeners = new Map<string, Set<(e: PointLightGizmoCancelEvent) => void>>()
  addEventListener(type: string, listener: (e: PointLightGizmoCancelEvent) => void): void {
    let set = this.listeners.get(type)
    if (!set) { set = new Set(); this.listeners.set(type, set) }
    set.add(listener)
  }
  removeEventListener(type: string, listener: (e: PointLightGizmoCancelEvent) => void): void {
    this.listeners.get(type)?.delete(listener)
  }
  dispatch(type: string, event: Partial<PointLightGizmoCancelEvent> = {}): void {
    const full = { type, preventDefault: vi.fn(), ...event } as PointLightGizmoCancelEvent
    for (const l of [...(this.listeners.get(type) ?? [])]) l(full)
  }
  get count(): number {
    let n = 0
    for (const s of this.listeners.values()) n += s.size
    return n
  }
}

describe('point light gizmo drag (L04)', () => {
  it('failing case: selected point X-drag moves only the light, one undo, object untouched', () => {
    const rig = makeRig([
      pointLight('point-1', { x: 1, y: 2, z: 3 }),
      pointLight('point-2', { x: 4, y: 5, z: 6 }, { color: [10, 20, 30] }),
    ])
    const partBefore = JSON.stringify(rig.session.document.parts)
    expect(rig.drag.begin('point-1')).toBe(true)
    expect(rig.controller.activeOwner).toBe(pointLightGizmoOwner('point-1'))
    // Competing panel gesture owner is rejected while gizmo owns input.
    expect(rig.controller.begin('point-point-1-position-x')).toBeNull()
    for (const x of [1.5, 2, 2.75]) {
      expect(rig.drag.sample('point-1', { x, y: 2, z: 3 })).toBe(true)
      expect(rig.session.revision).toBe(0)
    }
    rig.frames.runFrame()
    expect(rig.previews.at(-1)?.pointLights?.[0].position.x).toBeCloseTo(2.75)
    expect(rig.drag.commit().applied).toBe(true)
    expect(rig.commitCalls).toBe(1)
    const lights = rig.session.document.presentation?.pointLights!
    expect(lights[0].position).toEqual({ x: 2.75, y: 2, z: 3 })
    expect(lights[1]).toEqual(pointLight('point-2', { x: 4, y: 5, z: 6 }, { color: [10, 20, 30] }))
    expect(JSON.stringify(rig.session.document.parts)).toBe(partBefore)
    expect(rig.session.canUndo).toBe(true)
    expect(rig.session.undo()).toBe(true)
    expect(rig.session.document.presentation?.pointLights?.[0].position).toEqual({ x: 1, y: 2, z: 3 })
    expect(rig.session.canUndo).toBe(false)
  })

  it('demo: cool lamp at engine moved on two axes; second gesture cancelled clean', () => {
    const rig = makeRig([pointLight('point-1', { x: 0, y: 1, z: -4 })])
    // Axis X then Y in one drag (proxy world positions).
    expect(rig.drag.begin('point-1')).toBe(true)
    rig.drag.sample('point-1', { x: 2, y: 1, z: -4 })
    rig.drag.sample('point-1', { x: 2, y: 3, z: -4 })
    rig.frames.runFrame()
    expect(rig.drag.commit().applied).toBe(true)
    expect(resolveLightingControlValues(rig.session.document.presentation).pointLights[0].position)
      .toEqual({ x: 2, y: 3, z: -4 })
    // Cancelled follow-up gesture restores, records nothing.
    const revision = rig.session.revision
    expect(rig.drag.begin('point-1')).toBe(true)
    rig.drag.sample('point-1', { x: 9, y: 9, z: -4 })
    rig.frames.runFrame()
    rig.drag.cancel()
    expect(rig.previews.at(-1)?.pointLights?.[0].position).toEqual({ x: 2, y: 3, z: -4 })
    expect(rig.session.revision).toBe(revision)
    expect(rig.drag.isDragging).toBe(false)
  })

  it('Escape/pointercancel/blur cancel via listeners; detach leaves zero listeners', () => {
    for (const type of ['keydown', 'pointercancel', 'blur'] as const) {
      const target = new FakeCancelTarget()
      const onCancel = vi.fn()
      const detach = attachPointLightGizmoCancelListeners(target, onCancel)
      expect(target.count).toBe(3)
      target.dispatch(type, type === 'keydown' ? { key: 'Escape' } : {})
      expect(onCancel).toHaveBeenCalledTimes(1)
      detach()
      detach()
      expect(target.count).toBe(0)
      target.dispatch(type, { key: 'Escape' })
      expect(onCancel).toHaveBeenCalledTimes(1)
    }
    // Non-Escape keys do not cancel.
    const target = new FakeCancelTarget()
    const onCancel = vi.fn()
    const detach = attachPointLightGizmoCancelListeners(target, onCancel)
    target.dispatch('keydown', { key: 'Enter' })
    expect(onCancel).not.toHaveBeenCalled()
    detach()
    expect(target.count).toBe(0)
  })

  it('return-to-start commits no history; unknown/deleted/bad ids and nonfinite samples rejected', () => {
    const rig = makeRig([pointLight('point-1', { x: 1, y: 1, z: 1 })])
    expect(rig.drag.begin('missing')).toBe(false)
    expect(rig.drag.sample('point-1', { x: 2, y: 1, z: 1 })).toBe(false)
    expect(rig.drag.begin('point-1')).toBe(true)
    expect(rig.drag.sample('point-1', { x: Number.NaN, y: 1, z: 1 })).toBe(false)
    // Rejected sample does not kill gesture for the good check below? (NaN suppressed locally)
    expect(rig.drag.sample('point-1', { x: 5, y: 1, z: 1 })).toBe(true)
    expect(rig.drag.sample('point-1', { x: 1, y: 1, z: 1 })).toBe(true)
    expect(rig.drag.commit().applied).toBe(false)
    expect(rig.commitCalls).toBe(0)
    expect(rig.session.canUndo).toBe(false)
  })
})

describe('point light gizmo world placement (L04)', () => {
  it('world XYZ == numeric position under transformed parent in both projections', () => {
    const parent = new THREE.Group()
    parent.position.set(10, -3, 2)
    parent.rotation.set(0.4, 0.7, 0.2)
    parent.scale.set(2, 0.5, 3)
    const proxy = new THREE.Object3D()
    parent.add(proxy)
    const scene = new THREE.Scene()
    scene.add(parent)
    const numeric: Vec3 = { x: 5, y: 1, z: -0.5 }
    expect(setProxyWorldPosition(proxy, numeric)).toBe(true)
    expect(proxyWorldPosition(proxy)).toEqual(numeric)
    // Local position differs (parent transform removed), world agrees.
    expect(proxy.position.x).not.toBeCloseTo(numeric.x)
    const world = new THREE.Vector3(numeric.x, numeric.y, numeric.z)
    const persp = new THREE.PerspectiveCamera(50, 1.5, 0.1, 100)
    persp.position.set(20, 10, 25)
    persp.lookAt(0, 0, 0)
    persp.updateMatrixWorld(true)
    const ortho = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 100)
    ortho.position.copy(persp.position)
    ortho.lookAt(0, 0, 0)
    ortho.updateMatrixWorld(true)
    const ndcP = world.clone().project(persp)
    const ndcO = world.clone().project(ortho)
    for (const ndc of [ndcP, ndcO]) {
      expect(Number.isFinite(ndc.x) && Number.isFinite(ndc.y) && Number.isFinite(ndc.z)).toBe(true)
    }
    // Projection choice never changes stored world XYZ.
    expect(proxyWorldPosition(proxy)).toEqual(numeric)
    expect(setProxyWorldPosition(proxy, { x: Number.POSITIVE_INFINITY, y: 0, z: 0 })).toBe(false)
  })

  it('range sphere radius equals range, selected-only, non-pickable; markers pick by id', () => {
    const overlay = new PointLightGizmoOverlay()
    const lights = [
      pointLight('point-1', { x: 1, y: 2, z: 3 }, { range: 6 }),
      pointLight('point-2', { x: -2, y: 0, z: 0 }, { range: 2.5 }),
    ]
    const synced = overlay.sync({ lights, selectedId: 'point-1', helpersVisible: true })
    expect(synced.selectedId).toBe('point-1')
    expect(overlay.group.visible).toBe(true)
    expect(overlay.rangeSphere.visible).toBe(true)
    expect(overlay.rangeSphere.scale.x).toBeCloseTo(6)
    expect(overlay.rangeSphere.scale.y).toBeCloseTo(6)
    expect(overlay.rangeSphere.scale.z).toBeCloseTo(6)
    expect(overlay.rangeSphere.position.toArray()).toEqual([1, 2, 3])
    expect(overlay.markers.size).toBe(2)
    // Ray through point-2 marker hits marker id, never the range sphere.
    const camera = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 100)
    camera.position.set(-2, 0, 10)
    camera.lookAt(-2, 0, 0)
    camera.updateMatrixWorld(true)
    const raycaster = new THREE.Raycaster()
    raycaster.setFromCamera(new THREE.Vector2(0, 0), camera)
    expect(overlay.pickMarker(raycaster)).toBe('point-2')
    // Range sphere itself reports nothing even when aimed at directly.
    const sphereHits = raycaster.intersectObject(overlay.rangeSphere)
    expect(sphereHits).toHaveLength(0)
    overlay.dispose()
  })

  it('enabled gate: helpers off / wrong mode / editing / deleted selection hide gizmo', () => {
    const lights = [pointLight('point-1', { x: 0, y: 0, z: 0 })]
    const base = { lights, selectedId: 'point-1', helpersVisible: true, mode: 'object' as const, disabled: false }
    expect(isPointLightGizmoEnabled(base)).toBe(true)
    expect(isPointLightGizmoEnabled({ ...base, helpersVisible: false })).toBe(false)
    expect(isPointLightGizmoEnabled({ ...base, mode: 'paint' })).toBe(false)
    expect(isPointLightGizmoEnabled({ ...base, mode: 'shape' })).toBe(false)
    expect(isPointLightGizmoEnabled({ ...base, disabled: true })).toBe(false)
    expect(isPointLightGizmoEnabled({ ...base, selectedId: 'gone' })).toBe(false)
    expect(resolveSelectedPointLightId(lights, 'gone')).toBeNull()
    expect(resolveSelectedPointLightId(lights, null)).toBeNull()
    const overlay = new PointLightGizmoOverlay()
    overlay.sync({ lights, selectedId: 'gone', helpersVisible: true })
    expect(overlay.rangeSphere.visible).toBe(false)
    overlay.sync({ lights, selectedId: 'point-1', helpersVisible: false })
    expect(overlay.group.visible).toBe(false)
    overlay.dispose()
  })

  it('repeated toggle/add/remove: stable child counts, dispose releases GPU resources once', () => {
    const overlay = new PointLightGizmoOverlay()
    const disposed = new Set<string>()
    let disposeEvents = 0
    const track = (obj: THREE.Object3D): void => {
      const resources: Array<THREE.BufferGeometry | THREE.Material> = []
      obj.traverse((child) => {
        const mesh = child as THREE.Mesh
        if (mesh.geometry) resources.push(mesh.geometry)
        const material = mesh.material as THREE.Material | undefined
        if (material) resources.push(material)
      })
      for (const res of resources) {
        if (!disposed.has(res.uuid)) {
          disposed.add(res.uuid)
          res.addEventListener('dispose', () => { disposeEvents += 1 })
        }
      }
    }
    for (let i = 0; i < 25; i += 1) {
      const lights = [
        pointLight('point-1', { x: i, y: 0, z: 0 }),
        ...(i % 2 === 0 ? [pointLight('point-2', { x: 0, y: i, z: 0 })] : []),
      ]
      overlay.sync({ lights, selectedId: 'point-1', helpersVisible: i % 3 !== 0 })
      track(overlay.group)
      // proxy + rangeSphere + one marker per light; no accumulation.
      expect(overlay.group.children.length).toBe(2 + lights.length)
      expect(overlay.markers.size).toBe(lights.length)
    }
    const uniqueBefore = disposed.size
    overlay.dispose()
    expect(disposeEvents).toBe(uniqueBefore)
    expect(overlay.group.children.length).toBe(0)
    overlay.dispose()
    expect(disposeEvents).toBe(uniqueBefore)
  })

  it('helpers stay out of DocumentScene bounds (framing/ID/export source)', () => {
    const doc = createProject({
      parts: [createPart({
        id: 'part-box', name: 'Box',
        mesh: createBoxMesh({ idPrefix: 'part-box' }),
      })],
    })
    const documentScene = new DocumentScene({})
    documentScene.sync(doc, new Map())
    const before = documentScene.visibleBounds()?.clone() ?? null
    expect(before).not.toBeNull()
    const overlay = new PointLightGizmoOverlay()
    overlay.sync({
      lights: [pointLight('point-1', { x: 100, y: 100, z: 100 }, { range: 50 })],
      selectedId: 'point-1',
      helpersVisible: true,
    })
    const after = documentScene.visibleBounds()
    expect(after?.min.toArray()).toEqual(before!.min.toArray())
    expect(after?.max.toArray()).toEqual(before!.max.toArray())
    documentScene.dispose()
    overlay.dispose()
  })
})

describe('lighting panel point selection (L04)', () => {
  it('SSR: select button reflects separate selected point id', () => {
    const values = resolveLightingControlValues({
      pointLights: [
        pointLight('point-1', { x: 1, y: 2, z: 3 }),
        pointLight('point-2', { x: 4, y: 5, z: 6 }),
      ],
    })
    const markup = renderToStaticMarkup(createElement(LightingPanel, {
      values,
      ditheredLighting: true,
      disabled: false,
      onPatch: vi.fn(),
      initiallyOpen: true,
      selectedPointLightId: 'point-2',
      onSelectedPointLightChange: vi.fn(),
    }))
    expect(markup).toContain('data-point-select="point-2"')
    expect(markup).toContain('aria-label="Select point light point-2"')
    const tag2 = markup.match(/<[^>]*data-point-select="point-2"[^>]*>/)?.[0] ?? ''
    expect(tag2).toContain('aria-pressed="true"')
    const tag1 = markup.match(/<[^>]*data-point-select="point-1"[^>]*>/)?.[0] ?? ''
    expect(tag1).toContain('aria-pressed="false"')
  })
})

describe('typed spot cone gizmo (R04 repair)', () => {
  function coneMeshes(overlay: PointLightGizmoOverlay): THREE.Mesh[] {
    const meshes: THREE.Mesh[] = []
    overlay.group.traverse((child) => {
      if (child instanceof THREE.Mesh && typeof child.userData.typedLampId === 'string') {
        meshes.push(child)
      }
    })
    return meshes
  }

  it('draws outer+inner cones from evaluated params, editor-only group', () => {
    const overlay = new PointLightGizmoOverlay()
    const result = overlay.sync({
      lights: [],
      selectedId: null,
      helpersVisible: true,
      typedSpots: [
        {
          id: 'lamp-search',
          apex: { x: 1, y: 2, z: 3 },
          direction: { x: 0, y: 0, z: -2 },
          outerAngleDegrees: 30,
          innerAngleDegrees: 10,
          range: 6,
        },
      ],
    })
    expect(result.gizmoVisible).toBe(false) // no legacy point selected
    expect(overlay.group.visible).toBe(true) // cones alone show the group
    expect(overlay.typedSpotConeIds()).toEqual(['lamp-search'])
    const cones = coneMeshes(overlay)
    expect(cones.map((mesh) => mesh.name)).toEqual([
      'TypedSpotCone-lamp-search',
      'TypedSpotCone-lamp-search-inner',
    ])
    const outer = cones[0]!
    expect(outer.parent).toBe(overlay.group)
    expect(outer.position.toArray()).toEqual([1, 2, 3])
    const radius = Math.tan((30 * Math.PI) / 180) * 6
    expect(outer.scale.x).toBeCloseTo(radius, 12)
    expect(outer.scale.y).toBeCloseTo(6, 12)
    expect(outer.scale.z).toBeCloseTo(radius, 12)
    // Local -Y (cone axis) rotated onto the normalized direction (0,0,-1).
    const axis = new THREE.Vector3(0, -1, 0).applyQuaternion(outer.quaternion)
    expect(axis.x).toBeCloseTo(0, 12)
    expect(axis.y).toBeCloseTo(0, 12)
    expect(axis.z).toBeCloseTo(-1, 12)
    const inner = cones[1]!
    expect(inner.scale.x).toBeCloseTo(Math.tan((10 * Math.PI) / 180) * 6, 12)
    // Cones never pick as point markers (raycast disabled, not in markerMeshes).
    expect(overlay.markerLightId(outer)).toBeNull()
    expect(outer.userData.typedLampId).toBe('lamp-search')
    overlay.dispose()
    expect(overlay.typedSpotConeIds()).toEqual([])
  })

  it('skips invalid spots and removes cones when spots go away', () => {
    const overlay = new PointLightGizmoOverlay()
    overlay.sync({
      lights: [],
      selectedId: null,
      helpersVisible: true,
      typedSpots: [
        {
          id: 'lamp-bad',
          apex: { x: 0, y: 0, z: 0 },
          direction: { x: 0, y: 0, z: -1 },
          outerAngleDegrees: 30,
          range: 0,
        },
        {
          id: 'lamp-good',
          apex: { x: 0, y: 1, z: 0 },
          direction: { x: 1, y: 0, z: 0 },
          outerAngleDegrees: 20,
          range: 3,
        },
      ],
    })
    expect(overlay.typedSpotConeIds()).toEqual(['lamp-good'])
    overlay.sync({ lights: [], selectedId: null, helpersVisible: true })
    expect(overlay.typedSpotConeIds()).toEqual([])
    expect(coneMeshes(overlay)).toEqual([])
    overlay.dispose()
  })
})
