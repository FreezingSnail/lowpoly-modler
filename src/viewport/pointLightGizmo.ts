/**
 * Viewport point-light gizmo (L04): proxy + range sphere + drag controller.
 *
 * A selected point light (selected separately from model/part selection)
 * gets world translation handles on a viewport-only proxy plus a
 * non-pickable range wireframe, only while helpers are visible. The
 * proxy lives in its own overlay group outside `DocumentScene.root`, so
 * helpers never enter scene bounds/framing, the part ID pick pass, or
 * exports (which build fresh scenes). Drag samples stage through the
 * shared P03 `LightGestureController` (uniform-only preview, one undo
 * on release, cancel restores); without a controller they patch per
 * sample (legacy fallback, cancel then only resets the proxy).
 *
 * Point positions are world XYZ (presentation records), so the proxy
 * world position IS the numeric position regardless of model groups or
 * camera projection: `setProxyWorldPosition` removes any parent
 * transform, `proxyWorldPosition` reads the world matrix back.
 *
 * R04 repair: evaluated typed spot cones (outer + inner wireframe
 * boundaries from the light rig evaluation) draw in this same
 * editor-only overlay group — parented lamps cone from their posed
 * apex/direction, and captures (fresh scenes) never see the overlay.
 */

import * as THREE from 'three'
import type {
  PointLightRecord,
  ProjectPresentationPatch,
  Vec3,
} from '../editor/document'
import type {
  LightGestureController,
  LightGestureResult,
  LightGestureToken,
} from '../ui/lightGesture'
import { updatePointLightPatch } from '../ui/lightingControls'

export const POINT_LIGHT_GIZMO_OVERLAY_NAME = 'PointLightGizmoOverlay'
export const POINT_LIGHT_GIZMO_PROXY_NAME = 'PointLightGizmoProxy'

/** Marker radius (world units) for an unselected point; selected is larger. */
const MARKER_RADIUS = 0.16
const MARKER_RADIUS_SELECTED = 0.24

/** P03 owner for one point's gizmo drag (competes with panel fields). */
export function pointLightGizmoOwner(id: string): string {
  return `point-${id}-gizmo`
}

/** Selected id when it still exists in the list, else null (deletion cleanup). */
export function resolveSelectedPointLightId(
  lights: readonly PointLightRecord[],
  selectedId: string | null | undefined,
): string | null {
  if (selectedId === null || selectedId === undefined) return null
  return lights.some((light) => light.id === selectedId) ? selectedId : null
}

export interface PointLightGizmoGateInput {
  lights: readonly PointLightRecord[]
  selectedId: string | null | undefined
  helpersVisible?: boolean
  mode?: string
  disabled?: boolean
}

/**
 * Gizmo gate: a surviving selected point, helpers on (omitted = on),
 * object mode only (lights yield to paint/shape/animate editing), and
 * no session editing lock.
 */
export function isPointLightGizmoEnabled(input: PointLightGizmoGateInput): boolean {
  if (input.disabled === true) return false
  if (input.helpersVisible === false) return false
  if (input.mode !== undefined && input.mode !== 'object') return false
  return resolveSelectedPointLightId(input.lights, input.selectedId) !== null
}

function isFiniteVec3(v: Vec3): boolean {
  return Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z)
}

/** World XYZ of a proxy (translation of its world matrix). */
export function proxyWorldPosition(proxy: THREE.Object3D): Vec3 {
  proxy.updateWorldMatrix(true, false)
  const p = new THREE.Vector3().setFromMatrixPosition(proxy.matrixWorld)
  return { x: p.x, y: p.y, z: p.z }
}

/** Place a proxy so its WORLD position equals `position` (parent removed). */
export function setProxyWorldPosition(proxy: THREE.Object3D, position: Vec3): boolean {
  if (!isFiniteVec3(position)) return false
  const world = new THREE.Vector3(position.x, position.y, position.z)
  if (proxy.parent !== null) {
    proxy.parent.updateWorldMatrix(true, false)
    world.copy(proxy.parent.worldToLocal(world))
  }
  proxy.position.copy(world)
  proxy.updateWorldMatrix(true, false)
  return true
}

/* ------------------------------------------------------------------ */
/* Drag controller (P03-backed)                                        */
/* ------------------------------------------------------------------ */

export interface PointLightGizmoDragDeps {
  getLights(): readonly PointLightRecord[]
  lightGesture?: LightGestureController | null
  getLightGesture?: () => LightGestureController | null | undefined
  onPatch?: (patch: ProjectPresentationPatch) => void
  isDisabled?: () => boolean
}

type GizmoCommitResult = LightGestureResult | { outcome: 'legacy'; applied: boolean }

/**
 * One point-drag session. `begin` claims the P03 controller under the
 * per-point gizmo owner; `sample` stages the newest proxy world
 * position (nonfinite samples are suppressed without killing the
 * gesture); `commit` flushes + patches once; `cancel` restores the
 * committed preview and records nothing.
 */
export class PointLightGizmoDragController {
  private readonly deps: PointLightGizmoDragDeps
  private token: LightGestureToken | null = null
  private activePointId: string | null = null
  private legacyActive = false
  private legacySampled = false

  constructor(deps: PointLightGizmoDragDeps) {
    this.deps = deps
  }

  get activeId(): string | null {
    return this.activePointId
  }

  get isDragging(): boolean {
    return this.activePointId !== null
  }

  private gesture(): LightGestureController | null {
    return this.deps.getLightGesture?.() ?? this.deps.lightGesture ?? null
  }

  begin(id: string): boolean {
    if (this.activePointId !== null) return this.activePointId === id
    if (this.deps.isDisabled?.() === true) return false
    const light = this.deps.getLights().find((entry) => entry.id === id)
    if (light === undefined || !isFiniteVec3(light.position)) return false
    const gesture = this.gesture()
    if (gesture !== null) {
      const token = gesture.begin(pointLightGizmoOwner(id))
      if (token === null) return false
      this.token = token
    } else if (this.deps.onPatch === undefined) {
      return false
    } else {
      this.legacyActive = true
      this.legacySampled = false
    }
    this.activePointId = id
    return true
  }

  sample(id: string, position: Vec3): boolean {
    if (this.activePointId !== id || !isFiniteVec3(position)) return false
    const patch = updatePointLightPatch(this.deps.getLights(), id, {
      position: { x: position.x, y: position.y, z: position.z },
    })
    if (this.token !== null) {
      const gesture = this.gesture()
      if (gesture === null || !gesture.stage(this.token, patch)) {
        this.clear()
        return false
      }
      return true
    }
    if (!this.legacyActive || this.deps.onPatch === undefined) return false
    this.deps.onPatch(patch)
    this.legacySampled = true
    return true
  }

  commit(): GizmoCommitResult {
    const token = this.token
    const legacy = this.legacyActive
    const sampled = this.legacySampled
    this.clear()
    if (token !== null) {
      return this.gesture()?.commit(token) ?? { outcome: 'inactive', applied: false }
    }
    return { outcome: 'legacy', applied: legacy && sampled }
  }

  cancel(): void {
    const token = this.token
    this.clear()
    if (token !== null) this.gesture()?.cancel(token)
  }

  dispose(): void {
    this.cancel()
  }

  private clear(): void {
    this.token = null
    this.activePointId = null
    this.legacyActive = false
    this.legacySampled = false
  }
}

/* ------------------------------------------------------------------ */
/* Cancel listeners (Escape / pointercancel / blur), leak-free         */
/* ------------------------------------------------------------------ */

export interface PointLightGizmoCancelEvent {
  type: string
  key?: string
  preventDefault(): void
}

export interface PointLightGizmoCancelTarget {
  addEventListener(
    type: string,
    listener: (event: PointLightGizmoCancelEvent) => void,
  ): void
  removeEventListener(
    type: string,
    listener: (event: PointLightGizmoCancelEvent) => void,
  ): void
}

/**
 * Attach the three drag-abort listeners; returns an idempotent detach.
 * Repeated attach/detach cycles leave zero listeners behind.
 */
export function attachPointLightGizmoCancelListeners(
  target: PointLightGizmoCancelTarget,
  onCancel: () => void,
): () => void {
  const onKeyDown = (event: PointLightGizmoCancelEvent): void => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    onCancel()
  }
  const onAbort = (): void => onCancel()
  target.addEventListener('keydown', onKeyDown)
  target.addEventListener('pointercancel', onAbort)
  target.addEventListener('blur', onAbort)
  let detached = false
  return () => {
    if (detached) return
    detached = true
    target.removeEventListener('keydown', onKeyDown)
    target.removeEventListener('pointercancel', onAbort)
    target.removeEventListener('blur', onAbort)
  }
}

/* ------------------------------------------------------------------ */
/* Three overlay: markers + range wireframe + proxy                    */
/* ------------------------------------------------------------------ */

export interface PointLightGizmoSyncInput {
  lights: readonly PointLightRecord[]
  selectedId: string | null | undefined
  helpersVisible?: boolean
  /**
   * R04: evaluated typed spot cones (apex/direction/angles/range from
   * the light rig evaluation). Omitted/empty hides all cone meshes;
   * cones live in this editor-only overlay group, never in
   * `DocumentScene.root`, so captures (fresh scenes) never see them.
   */
  typedSpots?: readonly TypedSpotConeInput[]
  /** Preview position for the selected point (drag sample); null = committed. */
  previewPosition?: Vec3 | null
  /** Move the proxy to the committed/preview position (false while dragging). */
  moveProxy?: boolean
}

export interface PointLightGizmoSyncResult {
  selectedId: string | null
  gizmoVisible: boolean
}

/** One evaluated spot cone to draw (world apex + unit direction). */
export interface TypedSpotConeInput {
  id: string
  apex: Vec3
  direction: Vec3
  outerAngleDegrees: number
  innerAngleDegrees?: number
  range: number
}

/**
 * Viewport-only overlay group (scene root child, never under
 * `DocumentScene.root`). Shared unit geometries/materials: sync only
 * adds/removes marker meshes, so repeated toggle/add/remove allocates
 * nothing per cycle and `dispose` releases each GPU resource once.
 * The range sphere is wireframe, scaled to `range`, and its raycast is
 * disabled — `pickMarker` only ever intersects marker meshes.
 */
export class PointLightGizmoOverlay {
  readonly group = new THREE.Group()
  readonly proxy = new THREE.Object3D()
  readonly rangeSphere: THREE.Mesh
  private readonly markerGeometry = new THREE.SphereGeometry(1, 16, 12)
  private readonly rangeGeometry = new THREE.SphereGeometry(1, 24, 16)
  private readonly markerMaterial = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    depthTest: false,
    transparent: true,
    opacity: 0.95,
  })
  private readonly markerSelectedMaterial = new THREE.MeshBasicMaterial({
    color: 0xffc857,
    depthTest: false,
    transparent: true,
    opacity: 0.98,
  })
  private readonly rangeMaterial = new THREE.MeshBasicMaterial({
    color: 0xffc857,
    wireframe: true,
    depthTest: false,
    transparent: true,
    opacity: 0.35,
  })
  private readonly markerMeshes = new Map<string, THREE.Mesh>()
  // R04 cone geometry: unit open cone, apex at the origin opening
  // toward local -Y (base circle radius 1 at y = -1). Per-spot object
  // scale (radiusAtRange, range, radiusAtRange) + orientation -Y ->
  // evaluated direction reproduces the exact cone; shared arrays.
  private readonly coneGeometry = (() => {
    const geometry = new THREE.CylinderGeometry(0, 1, 1, 24, 1, true)
    geometry.translate(0, -0.5, 0)
    return geometry
  })()
  private readonly coneMaterial = new THREE.MeshBasicMaterial({
    color: 0xffc857,
    wireframe: true,
    depthTest: false,
    transparent: true,
    opacity: 0.35,
    side: THREE.DoubleSide,
  })
  private readonly coneInnerMaterial = new THREE.MeshBasicMaterial({
    color: 0xffc857,
    wireframe: true,
    depthTest: false,
    transparent: true,
    opacity: 0.18,
    side: THREE.DoubleSide,
  })
  private readonly coneMeshes = new Map<
    string,
    { outer: THREE.Mesh; inner: THREE.Mesh | null }
  >()
  private disposed = false

  constructor() {
    this.group.name = POINT_LIGHT_GIZMO_OVERLAY_NAME
    this.proxy.name = POINT_LIGHT_GIZMO_PROXY_NAME
    this.group.add(this.proxy)

    this.rangeSphere = new THREE.Mesh(this.rangeGeometry, this.rangeMaterial)
    this.rangeSphere.name = 'PointLightRangeSphere'
    this.rangeSphere.renderOrder = 11
    this.rangeSphere.visible = false
    this.rangeSphere.userData.pointLightRangeSphere = true
    // Non-pickable by construction, independent of caller raycast lists.
    this.rangeSphere.raycast = (): void => undefined
    this.group.add(this.rangeSphere)
  }

  get markers(): ReadonlyMap<string, THREE.Mesh> {
    return this.markerMeshes
  }

  sync(input: PointLightGizmoSyncInput): PointLightGizmoSyncResult {
    const hidden: PointLightGizmoSyncResult = { selectedId: null, gizmoVisible: false }
    if (this.disposed) return hidden
    const selectedId = resolveSelectedPointLightId(input.lights, input.selectedId)
    const visible =
      input.helpersVisible !== false &&
      (input.lights.length > 0 || (input.typedSpots?.length ?? 0) > 0)
    this.group.visible = visible
    // Markers reconcile even while hidden (group invisible), so counts
    // stay stable across helper toggles; picking checks visibility.

    const liveIds = new Set(input.lights.map((light) => light.id))
    for (const [id, mesh] of [...this.markerMeshes]) {
      if (!liveIds.has(id)) {
        this.group.remove(mesh)
        this.markerMeshes.delete(id)
      }
    }

    let selectedLight: PointLightRecord | undefined
    for (const light of input.lights) {
      let mesh = this.markerMeshes.get(light.id)
      if (mesh === undefined) {
        mesh = new THREE.Mesh(this.markerGeometry, this.markerMaterial)
        mesh.name = `PointLightMarker-${light.id}`
        mesh.renderOrder = 12
        mesh.userData.pointLightId = light.id
        this.markerMeshes.set(light.id, mesh)
        this.group.add(mesh)
      }
      const isSelected = light.id === selectedId
      if (isSelected) selectedLight = light
      mesh.position.set(light.position.x, light.position.y, light.position.z)
      mesh.material = isSelected ? this.markerSelectedMaterial : this.markerMaterial
      const radius = isSelected ? MARKER_RADIUS_SELECTED : MARKER_RADIUS
      mesh.scale.set(radius, radius, radius)
      mesh.visible = true
    }

    this.syncTypedSpotCones(input.typedSpots ?? [], visible)

    const preview = input.previewPosition ?? null
    const showRange =
      visible &&
      selectedLight !== undefined &&
      Number.isFinite(selectedLight.range) &&
      selectedLight.range > 0
    this.rangeSphere.visible = showRange
    if (showRange && selectedLight !== undefined) {
      const pos = preview ?? selectedLight.position
      this.rangeSphere.position.set(pos.x, pos.y, pos.z)
      const r = selectedLight.range
      this.rangeSphere.scale.set(r, r, r)
    }

    if (selectedLight !== undefined && input.moveProxy !== false) {
      setProxyWorldPosition(this.proxy, preview ?? selectedLight.position)
    }
    return { selectedId, gizmoVisible: visible && selectedId !== null }
  }

  /**
   * R04: reconcile evaluated spot cone meshes (outer always, inner
   * when a valid smaller cone exists). Invalid rows (non-finite apex/
   * direction, non-positive range, outer outside (0, 90)) draw nothing.
   * Cones are non-pickable wireframes in this editor-only group.
   */
  private syncTypedSpotCones(
    spots: readonly TypedSpotConeInput[],
    groupVisible: boolean,
  ): void {
    const liveIds = new Set<string>()
    for (const spot of spots) {
      if (
        !isFiniteVec3(spot.apex) ||
        !isFiniteVec3(spot.direction) ||
        !Number.isFinite(spot.range) ||
        spot.range <= 0 ||
        !Number.isFinite(spot.outerAngleDegrees) ||
        spot.outerAngleDegrees <= 0 ||
        spot.outerAngleDegrees >= 90
      ) {
        continue
      }
      const direction = new THREE.Vector3(
        spot.direction.x,
        spot.direction.y,
        spot.direction.z,
      )
      if (direction.lengthSq() <= 1e-12) continue
      direction.normalize()
      liveIds.add(spot.id)
      let entry = this.coneMeshes.get(spot.id)
      if (entry === undefined) {
        const outer = new THREE.Mesh(this.coneGeometry, this.coneMaterial)
        outer.name = `TypedSpotCone-${spot.id}`
        outer.renderOrder = 11
        outer.userData.typedLampId = spot.id
        outer.raycast = (): void => undefined
        this.group.add(outer)
        entry = { outer, inner: null }
        this.coneMeshes.set(spot.id, entry)
      }
      const place = (
        mesh: THREE.Mesh,
        angleDegrees: number,
      ): void => {
        const radius =
          Math.tan((angleDegrees * Math.PI) / 180) * spot.range
        mesh.position.set(spot.apex.x, spot.apex.y, spot.apex.z)
        mesh.quaternion.setFromUnitVectors(
          new THREE.Vector3(0, -1, 0),
          direction,
        )
        mesh.scale.set(radius, spot.range, radius)
        mesh.visible = groupVisible
      }
      place(entry.outer, spot.outerAngleDegrees)
      const innerAngle = spot.innerAngleDegrees
      if (
        innerAngle !== undefined &&
        Number.isFinite(innerAngle) &&
        innerAngle > 0 &&
        innerAngle < spot.outerAngleDegrees
      ) {
        if (entry.inner === null) {
          const inner = new THREE.Mesh(
            this.coneGeometry,
            this.coneInnerMaterial,
          )
          inner.name = `TypedSpotCone-${spot.id}-inner`
          inner.renderOrder = 11
          inner.userData.typedLampId = spot.id
          inner.raycast = (): void => undefined
          this.group.add(inner)
          entry.inner = inner
        }
        place(entry.inner, innerAngle)
      } else if (entry.inner !== null) {
        this.group.remove(entry.inner)
        entry.inner = null
      }
    }
    for (const [id, entry] of [...this.coneMeshes]) {
      if (!liveIds.has(id)) {
        this.group.remove(entry.outer)
        if (entry.inner !== null) this.group.remove(entry.inner)
        this.coneMeshes.delete(id)
      }
    }
  }

  /** Cone mesh ids currently drawn (outer boundaries), insertion order. */
  typedSpotConeIds(): string[] {
    return [...this.coneMeshes.keys()]
  }

  /** Point id for a marker hit (walks parents), else null. */
  markerLightId(object: THREE.Object3D | null | undefined): string | null {
    let node: THREE.Object3D | null | undefined = object
    while (node !== null && node !== undefined) {
      const id = node.userData.pointLightId
      if (typeof id === 'string') return id
      node = node.parent
    }
    return null
  }

  /** Pick a marker with a pre-configured raycaster; range sphere excluded. */
  pickMarker(raycaster: THREE.Raycaster): string | null {
    if (!this.group.visible || this.disposed) return null
    const meshes = [...this.markerMeshes.values()].filter((m) => m.visible)
    if (meshes.length === 0) return null
    this.group.updateMatrixWorld(true)
    const hits = raycaster.intersectObjects(meshes, false)
    return hits.length > 0 ? this.markerLightId(hits[0].object) : null
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const geometries = new Set<THREE.BufferGeometry>()
    const materials = new Set<THREE.Material>()
    this.group.traverse((child) => {
      const mesh = child as THREE.Mesh
      if (mesh.geometry !== undefined) geometries.add(mesh.geometry)
      const material = mesh.material as THREE.Material | THREE.Material[] | undefined
      if (Array.isArray(material)) material.forEach((m) => materials.add(m))
      else if (material !== undefined) materials.add(material)
    })
    // Shared resources also owned directly (range sphere may be detached).
    geometries.add(this.markerGeometry)
    geometries.add(this.rangeGeometry)
    geometries.add(this.coneGeometry)
    materials.add(this.markerMaterial)
    materials.add(this.markerSelectedMaterial)
    materials.add(this.rangeMaterial)
    materials.add(this.coneMaterial)
    materials.add(this.coneInnerMaterial)
    for (const g of geometries) g.dispose()
    for (const m of materials) m.dispose()
    this.markerMeshes.clear()
    this.coneMeshes.clear()
    this.group.clear()
    this.group.visible = false
  }
}
