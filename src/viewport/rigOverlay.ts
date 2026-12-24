/**
 * Disposable editor-only rig overlay (vxdf.16).
 *
 * Consumes the stable joint and segment ids derived by `rigDisplayModel`
 * (vxdf.6) and owns every GPU resource it draws: bone geometry in `stick`,
 * `octahedral` or `wire` style, joint markers, optional local-axis triads,
 * readable name labels and explicit hit-target metadata/proxies. Nothing here
 * enters the project document, export graph, scene bounds or generic pick
 * lists.
 *
 * Depth and bone X-Ray are independent layers: the depth root draws with
 * depth testing against scene geometry, while the X-Ray root draws the same
 * geometry with depth testing disabled. Each visible bone and joint has a
 * matching pair of objects sharing one geometry buffer. During playback a
 * sync with unchanged membership updates positions/transforms in place, so
 * buffers and objects are reused; membership or style changes dispose the
 * replaced buffers. `dispose` is idempotent and releases only overlay-owned
 * resources.
 *
 * Lines, markers, axes, labels and the invisible hit proxies all have their
 * `raycast` disabled: generic scene raycasts can never pick rig visuals or
 * steal mesh clicks. Downstream rig picking reads the explicit
 * `hitTargets` descriptors (see `rigPicking`).
 */

import * as THREE from 'three'
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js'
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js'
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js'
import type { Vec3 } from '../editor/document'
import {
  RIG_COINCIDENT_EPSILON,
  RIG_END_GUIDE_ID_PREFIX,
  type RigDisplayModel,
  type RigJoint,
  type RigSegment,
} from './rigDisplayModel'

export type RigBoneStyle = 'stick' | 'octahedral' | 'wire'

/** Visual role used to colour a joint or bone in the overlay. */
export type RigVisualState =
  | 'default'
  | 'selected'
  | 'hover'
  | 'parent'
  | 'child'
  | 'ik'
  | 'locked'

export type RigHitTargetKind = 'joint' | 'segment' | 'end-guide'

/** Caller-owned id collection; sets are used as-is, arrays are copied. */
export type RigIdCollection = ReadonlySet<string> | readonly string[]

/** Stable hit target consumed by `pickRigTarget` in `rigPicking`. */
export interface RigHitTarget {
  /** Joint id or stable segment id (`segment:<childJointId>`). */
  readonly id: string
  readonly kind: RigHitTargetKind
  /** Joint id for joints, owning (child) joint id for segments. */
  readonly jointId: string
  /** Parent joint id for joints, segment parent joint id for segments. */
  readonly parentJointId: string | null
  /** Readable joint name, or `Parent → Child` for a segment. */
  readonly name: string
  /** Locked/isolated targets are skipped by picking. */
  readonly locked: boolean
  /** Joint world position, or segment parent endpoint. */
  readonly from: Readonly<Vec3>
  /** Joint world position, or segment child endpoint. */
  readonly to: Readonly<Vec3>
}

export const RIG_OVERLAY_NAME = 'RigOverlay'
export const RIG_OVERLAY_DEPTH_ROOT_NAME = 'RigOverlayDepthTested'
export const RIG_OVERLAY_THROUGH_ROOT_NAME = 'RigOverlayBoneXray'
export const RIG_OVERLAY_LABEL_ROOT_NAME = 'RigOverlayLabels'
export const RIG_OVERLAY_HIT_ROOT_NAME = 'RigOverlayHitTargets'

export const RIG_DEFAULT_BONE_STYLE: RigBoneStyle = 'octahedral'

/**
 * Session display palette. State precedence is locked > hover > selected >
 * ik > parent > child > default.
 */
export const RIG_OVERLAY_COLORS = {
  default: '#f5a524',
  selected: '#ffd166',
  hover: '#22d3ee',
  parent: '#a78bfa',
  child: '#60a5fa',
  ik: '#34d399',
  locked: '#8a94a6',
  axisX: '#ef4444',
  axisY: '#22c55e',
  axisZ: '#3b82f6',
  labelText: '#f8fafc',
  labelBackground: 'rgba(12, 16, 24, 0.82)',
} as const

export interface RigOverlayOptions {
  /** Bone draw style; defaults to `octahedral`. */
  readonly style?: RigBoneStyle
  /** Draw the through-wall X-Ray bone layer; defaults to false. */
  readonly xray?: boolean
  /** Draw joint markers; defaults to true. */
  readonly showJoints?: boolean
  /** Draw readable joint name labels; defaults to false. */
  readonly showLabels?: boolean
  /** Draw local XYZ axis triads at each joint; defaults to false. */
  readonly showAxes?: boolean
  /** Initial viewport CSS width in pixels. */
  readonly width?: number
  /** Initial viewport CSS height in pixels. */
  readonly height?: number
  /** Initial device pixel ratio applied to line resolution and width. */
  readonly pixelRatio?: number
}

export interface RigOverlaySyncOptions {
  /** Bone style; omitted keeps the current style. */
  readonly style?: RigBoneStyle
  /** Bone X-Ray layer; omitted keeps the current value. */
  readonly xray?: boolean
  /** Joint markers; omitted keeps the current value. */
  readonly showJoints?: boolean
  /** Name labels; omitted keeps the current value. */
  readonly showLabels?: boolean
  /** Joints whose labels are suppressed because they belong to a marked prop. */
  readonly hiddenLabelJointIds?: RigIdCollection
  /** Local axes; omitted keeps the current value. */
  readonly showAxes?: boolean
  /** Explicitly hidden joints; hidden wins over isolation. */
  readonly hiddenJointIds?: RigIdCollection
  /** Explicitly hidden segments. */
  readonly hiddenSegmentIds?: RigIdCollection
  /**
   * Effective isolation allowlist: when provided, only listed joints are
   * shown/pickable and only segments whose two endpoints are listed remain.
   * An empty collection therefore isolates nothing; hidden ids still win.
   */
  readonly visibleJointIds?: RigIdCollection
  readonly lockedJointIds?: RigIdCollection
  readonly lockedSegmentIds?: RigIdCollection
  /** Selected joint or segment stable ids. */
  readonly selectedIds?: RigIdCollection
  /** Hovered joint or segment stable id, or null for none. */
  readonly hoveredId?: string | null
  /** Joints driven by an IK chain. */
  readonly ikJointIds?: RigIdCollection
}

interface MutableHitTarget {
  id: string
  kind: RigHitTargetKind
  jointId: string
  parentJointId: string | null
  name: string
  locked: boolean
  from: Vec3
  to: Vec3
}

interface LabelEntry {
  readonly object: THREE.Object3D
  readonly canvas: HTMLCanvasElement | null
  readonly context: CanvasRenderingContext2D | null
  readonly texture: THREE.CanvasTexture | null
  readonly material: THREE.SpriteMaterial | null
  text: string
  x: number
  y: number
  z: number
}

interface AxesEntry {
  readonly geometry: THREE.BufferGeometry
  readonly depthLine: THREE.LineSegments
  readonly throughLine: THREE.LineSegments
  readonly position: Float32Array
  readonly matrix: number[]
}

interface JointEntry {
  readonly id: string
  readonly depthMarker: THREE.Mesh
  readonly throughMarker: THREE.Mesh
  axes: AxesEntry | null
  label: LabelEntry | null
  state: RigVisualState | null
  x: number
  y: number
  z: number
  seen: number
}

type BoneVisualObject = THREE.Mesh | LineSegments2

interface SegmentEntry {
  readonly id: string
  readonly style: RigBoneStyle
  readonly geometry: THREE.BufferGeometry
  readonly depthObject: BoneVisualObject
  readonly throughObject: BoneVisualObject
  readonly positionArray: Float32Array | null
  state: RigVisualState | null
  fx: number
  fy: number
  fz: number
  tx: number
  ty: number
  tz: number
  seen: number
}

interface TargetEntry {
  readonly target: MutableHitTarget
  readonly proxy: THREE.Mesh
  parentLabel: string
  childLabel: string
  seen: number
}

interface OverlayMaterials {
  readonly markerDepth: Record<RigVisualState, THREE.MeshBasicMaterial>
  readonly markerXray: Record<RigVisualState, THREE.MeshBasicMaterial>
  readonly boneDepth: Record<RigVisualState, THREE.MeshBasicMaterial>
  readonly boneXray: Record<RigVisualState, THREE.MeshBasicMaterial>
  readonly lineDepth: Record<RigVisualState, LineMaterial>
  readonly lineXray: Record<RigVisualState, LineMaterial>
  readonly axisDepth: THREE.LineBasicMaterial
  readonly axisXray: THREE.LineBasicMaterial
  readonly proxy: THREE.MeshBasicMaterial
}

const VISUAL_STATES: readonly RigVisualState[] = [
  'default',
  'selected',
  'hover',
  'parent',
  'child',
  'ik',
  'locked',
]

const EMPTY_IDS: ReadonlySet<string> = new Set<string>()

const JOINT_MARKER_RADIUS = 0.045
const BONE_RING_FRACTION = 0.15
const BONE_RADIUS_FRACTION = 0.09
const BONE_MAX_RADIUS = 0.14
const AXIS_LENGTH = 0.24
const LABEL_OFFSET_Y = 0.16
const LABEL_CANVAS_WIDTH = 384
const LABEL_CANVAS_HEIGHT = 96
const LABEL_SPRITE_WIDTH = 0.96
const LABEL_SPRITE_HEIGHT = 0.24
const BASE_LINE_WIDTH = 2
const DEPTH_LINE_OPACITY = 1
const XRAY_LINE_OPACITY = 0.5
const DEPTH_BONE_OPACITY = 0.88
const XRAY_BONE_OPACITY = 0.32
const XRAY_MARKER_OPACITY = 0.55
const HIT_SPHERE_RADIUS = 0.075
const HIT_CYLINDER_RADIUS = 0.035

const DEPTH_RENDER_ORDER = 2
const XRAY_RENDER_ORDER = 1
const LABEL_RENDER_ORDER = 999

const OCTAHEDRAL_INDICES: readonly number[] = [
  0, 1, 2, 0, 2, 3, 0, 3, 4, 0, 4, 1, 5, 2, 1, 5, 3, 2, 5, 4, 3, 5, 1, 4,
]

const RING_SIGNS: readonly (readonly [number, number])[] = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
]

const UP_Y = new THREE.Vector3(0, 1, 0)

function toIdSet(ids: RigIdCollection | undefined): ReadonlySet<string> {
  if (ids === undefined) {
    return EMPTY_IDS
  }
  if (Array.isArray(ids)) {
    return ids.length === 0 ? EMPTY_IDS : new Set(ids as readonly string[])
  }
  const set = ids as ReadonlySet<string>
  return set.size === 0 ? EMPTY_IDS : set
}

function isBoneStyle(value: unknown): value is RigBoneStyle {
  return value === 'stick' || value === 'octahedral' || value === 'wire'
}

function finitePositiveOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : fallback
}

function disableRaycast(object: THREE.Object3D): void {
  const target = object as unknown as {
    raycast: (...args: unknown[]) => void
  }
  target.raycast = (): void => undefined
}

function tagOverlayObject(
  object: THREE.Object3D,
  name: string,
  renderOrder: number,
): void {
  object.name = name
  object.userData.editorOverlay = true
  object.userData.pickable = false
  object.renderOrder = renderOrder
  object.frustumCulled = false
  disableRaycast(object)
}

function readableJointName(joint: RigJoint): string {
  const trimmed = joint.name.trim()
  const base = trimmed === '' ? joint.id : trimmed
  // Skeletal joints: display label first, stable binding in parens so a
  // rename is visible without masking the binding identity.
  if (joint.isSkeletalJoint && joint.bindingName && joint.bindingName !== base) {
    return `${base} (${joint.bindingName})`
  }
  return base
}

function makeStateRecord<T>(factory: (state: RigVisualState) => T): Record<RigVisualState, T> {
  return {
    default: factory('default'),
    selected: factory('selected'),
    hover: factory('hover'),
    parent: factory('parent'),
    child: factory('child'),
    ik: factory('ik'),
    locked: factory('locked'),
  }
}

function createMaterials(): {
  materials: OverlayMaterials
  lineMaterials: LineMaterial[]
} {
  const markerDepth = makeStateRecord(
    (state) =>
      new THREE.MeshBasicMaterial({
        color: RIG_OVERLAY_COLORS[state],
        depthTest: true,
        depthWrite: true,
        transparent: false,
      }),
  )
  const markerXray = makeStateRecord(
    (state) =>
      new THREE.MeshBasicMaterial({
        color: RIG_OVERLAY_COLORS[state],
        depthTest: false,
        depthWrite: false,
        transparent: true,
        opacity: XRAY_MARKER_OPACITY,
      }),
  )
  const boneDepth = makeStateRecord(
    (state) =>
      new THREE.MeshBasicMaterial({
        color: RIG_OVERLAY_COLORS[state],
        depthTest: true,
        depthWrite: false,
        transparent: true,
        opacity: DEPTH_BONE_OPACITY,
        side: THREE.DoubleSide,
      }),
  )
  const boneXray = makeStateRecord(
    (state) =>
      new THREE.MeshBasicMaterial({
        color: RIG_OVERLAY_COLORS[state],
        depthTest: false,
        depthWrite: false,
        transparent: true,
        opacity: XRAY_BONE_OPACITY,
        side: THREE.DoubleSide,
      }),
  )
  const lineDepth = makeStateRecord((state) => {
    const material = new LineMaterial({
      color: RIG_OVERLAY_COLORS[state],
      transparent: true,
      opacity: DEPTH_LINE_OPACITY,
      depthTest: true,
      depthWrite: false,
    })
    material.worldUnits = false
    return material
  })
  const lineXray = makeStateRecord((state) => {
    const material = new LineMaterial({
      color: RIG_OVERLAY_COLORS[state],
      transparent: true,
      opacity: XRAY_LINE_OPACITY,
      depthTest: false,
      depthWrite: false,
    })
    material.worldUnits = false
    return material
  })
  const axisDepth = new THREE.LineBasicMaterial({
    vertexColors: true,
    depthTest: true,
    depthWrite: false,
    transparent: true,
    opacity: 1,
  })
  const axisXray = new THREE.LineBasicMaterial({
    vertexColors: true,
    depthTest: false,
    depthWrite: false,
    transparent: true,
    opacity: 0.55,
  })
  const proxy = new THREE.MeshBasicMaterial({
    transparent: true,
    opacity: 0,
    depthTest: false,
    depthWrite: false,
    colorWrite: false,
  })
  const lineMaterials: LineMaterial[] = []
  for (const state of VISUAL_STATES) {
    lineMaterials.push(lineDepth[state], lineXray[state])
  }
  return {
    materials: {
      markerDepth,
      markerXray,
      boneDepth,
      boneXray,
      lineDepth,
      lineXray,
      axisDepth,
      axisXray,
      proxy,
    },
    lineMaterials,
  }
}

function drawLabel(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  text: string,
): void {
  context.fillStyle = RIG_OVERLAY_COLORS.labelBackground
  context.fillRect(0, 0, width, height)
  context.font = '600 36px sans-serif'
  context.textBaseline = 'middle'
  context.fillStyle = RIG_OVERLAY_COLORS.labelText
  context.fillText(text, 14, height / 2)
}

function createLabelEntry(
  jointId: string,
  text: string,
  x: number,
  y: number,
  z: number,
): LabelEntry {
  let object: THREE.Object3D | null = null
  let canvas: HTMLCanvasElement | null = null
  let context: CanvasRenderingContext2D | null = null
  let texture: THREE.CanvasTexture | null = null
  let material: THREE.SpriteMaterial | null = null
  try {
    const maybeDocument = (globalThis as { document?: Document }).document
    if (maybeDocument !== undefined && typeof maybeDocument.createElement === 'function') {
      const created = maybeDocument.createElement('canvas')
      created.width = LABEL_CANVAS_WIDTH
      created.height = LABEL_CANVAS_HEIGHT
      const ctx = created.getContext('2d') as CanvasRenderingContext2D | null
      if (ctx !== null) {
        drawLabel(ctx, created.width, created.height, text)
        const createdTexture = new THREE.CanvasTexture(created)
        const createdMaterial = new THREE.SpriteMaterial({
          map: createdTexture,
          transparent: true,
          depthTest: false,
          depthWrite: false,
        })
        const sprite = new THREE.Sprite(createdMaterial)
        sprite.scale.set(LABEL_SPRITE_WIDTH, LABEL_SPRITE_HEIGHT, 1)
        canvas = created
        context = ctx
        texture = createdTexture
        material = createdMaterial
        object = sprite
      }
    }
  } catch {
    if (texture !== null) {
      texture.dispose()
    }
    if (material !== null) {
      material.dispose()
    }
    canvas = null
    context = null
    texture = null
    material = null
    object = null
  }
  if (object === null) {
    object = new THREE.Object3D()
  }
  tagOverlayObject(object, `rig-label:${jointId}`, LABEL_RENDER_ORDER)
  object.userData.jointId = jointId
  object.userData.rigJointId = jointId
  object.userData.rigLayer = 'label'
  object.userData.labelText = text
  object.position.set(x, y + LABEL_OFFSET_Y, z)
  return {
    object,
    canvas,
    context,
    texture,
    material,
    text,
    x,
    y,
    z,
  }
}

function updateLabelPosition(entry: LabelEntry, x: number, y: number, z: number): boolean {
  if (entry.x === x && entry.y === y && entry.z === z) {
    return false
  }
  entry.x = x
  entry.y = y
  entry.z = z
  entry.object.position.set(x, y + LABEL_OFFSET_Y, z)
  return true
}

function updateLabelText(entry: LabelEntry, text: string): boolean {
  if (entry.text === text) {
    return false
  }
  entry.text = text
  entry.object.userData.labelText = text
  if (entry.context !== null && entry.canvas !== null) {
    drawLabel(entry.context, entry.canvas.width, entry.canvas.height, text)
    if (entry.texture !== null) {
      entry.texture.needsUpdate = true
    }
  }
  return true
}

function writeLineSegment(
  array: Float32Array,
  index: number,
  x1: number,
  y1: number,
  z1: number,
  x2: number,
  y2: number,
  z2: number,
): number {
  array[index] = x1
  array[index + 1] = y1
  array[index + 2] = z1
  array[index + 3] = x2
  array[index + 4] = y2
  array[index + 5] = z2
  return index + 6
}

function writeBonePositions(
  array: Float32Array,
  wire: boolean,
  fx: number,
  fy: number,
  fz: number,
  tx: number,
  ty: number,
  tz: number,
): void {
  const dx = tx - fx
  const dy = ty - fy
  const dz = tz - fz
  const length = Math.hypot(dx, dy, dz)
  let ax = 0
  let ay = 1
  let az = 0
  let ux = 1
  let uy = 0
  let uz = 0
  let vx = 0
  let vy = 0
  let vz = 1
  let radius = 0
  let cx = fx
  let cy = fy
  let cz = fz
  if (length > RIG_COINCIDENT_EPSILON) {
    ax = dx / length
    ay = dy / length
    az = dz / length
    let hx = 0
    let hy = 1
    let hz = 0
    if (Math.abs(ay) >= 0.9) {
      hx = 1
      hy = 0
    }
    ux = ay * hz - az * hy
    uy = az * hx - ax * hz
    uz = ax * hy - ay * hx
    const ulen = Math.hypot(ux, uy, uz)
    if (ulen > 1e-12) {
      ux /= ulen
      uy /= ulen
      uz /= ulen
    } else {
      ux = 1
      uy = 0
      uz = 0
    }
    vx = ay * uz - az * uy
    vy = az * ux - ax * uz
    vz = ax * uy - ay * ux
    const ringDistance = length * BONE_RING_FRACTION
    cx = fx + ax * ringDistance
    cy = fy + ay * ringDistance
    cz = fz + az * ringDistance
    radius = Math.min(length * BONE_RADIUS_FRACTION, BONE_MAX_RADIUS)
  }
  if (!wire) {
    // 0: head (parent endpoint), 1..4: ring +u/+v/-u/-v, 5: tail.
    array[0] = fx
    array[1] = fy
    array[2] = fz
    array[3] = cx + ux * radius
    array[4] = cy + uy * radius
    array[5] = cz + uz * radius
    array[6] = cx + vx * radius
    array[7] = cy + vy * radius
    array[8] = cz + vz * radius
    array[9] = cx - ux * radius
    array[10] = cy - uy * radius
    array[11] = cz - uz * radius
    array[12] = cx - vx * radius
    array[13] = cy - vy * radius
    array[14] = cz - vz * radius
    array[15] = tx
    array[16] = ty
    array[17] = tz
    return
  }
  // Segment 0 is the bone axis, then head->ring[0..3] and ring[0..3]->tail.
  writeLineSegment(array, 0, fx, fy, fz, tx, ty, tz)
  for (let ringIndex = 0; ringIndex < 4; ringIndex += 1) {
    const signs = RING_SIGNS[ringIndex]!
    const su = signs[0] * radius
    const sv = signs[1] * radius
    const rx = cx + ux * su + vx * sv
    const ry = cy + uy * su + vy * sv
    const rz = cz + uz * su + vz * sv
    writeLineSegment(array, 6 + ringIndex * 6, fx, fy, fz, rx, ry, rz)
    writeLineSegment(array, 30 + ringIndex * 6, rx, ry, rz, tx, ty, tz)
  }
}

function writeStickPositions(
  array: Float32Array,
  fx: number,
  fy: number,
  fz: number,
  tx: number,
  ty: number,
  tz: number,
): void {
  writeLineSegment(array, 0, fx, fy, fz, tx, ty, tz)
}

function writeAxesPositions(
  array: Float32Array,
  x: number,
  y: number,
  z: number,
  originMatrix: readonly number[],
): void {
  for (let axis = 0; axis < 3; axis += 1) {
    const column = axis * 4
    let dx = originMatrix[column] ?? 0
    let dy = originMatrix[column + 1] ?? 0
    let dz = originMatrix[column + 2] ?? 0
    const length = Math.hypot(dx, dy, dz)
    if (length > 1e-12 && Number.isFinite(length)) {
      dx /= length
      dy /= length
      dz /= length
    } else {
      dx = axis === 0 ? 1 : 0
      dy = axis === 1 ? 1 : 0
      dz = axis === 2 ? 1 : 0
    }
    const offset = axis * 6
    array[offset] = x
    array[offset + 1] = y
    array[offset + 2] = z
    array[offset + 3] = x + dx * AXIS_LENGTH
    array[offset + 4] = y + dy * AXIS_LENGTH
    array[offset + 5] = z + dz * AXIS_LENGTH
  }
}

function setObjectMaterial(object: THREE.Object3D, material: THREE.Material): void {
  ;(object as THREE.Mesh).material = material
}

/**
 * Editor-only rig overlay. Attach `root` to the viewport scene (never to the
 * document/export scene or generic pick lists).
 */
export class RigOverlay {
  readonly root = new THREE.Group()
  private readonly depthRoot = new THREE.Group()
  private readonly throughRoot = new THREE.Group()
  private readonly labelRoot = new THREE.Group()
  private readonly hitRoot = new THREE.Group()
  private readonly materials: OverlayMaterials
  private readonly lineMaterials: LineMaterial[]
  private readonly markerGeometry = new THREE.SphereGeometry(1, 10, 8)
  private readonly hitSphereGeometry = new THREE.SphereGeometry(1, 8, 6)
  private readonly hitCylinderGeometry = new THREE.CylinderGeometry(1, 1, 1, 8, 1, true)
  private readonly jointEntries = new Map<string, JointEntry>()
  private readonly segmentEntries = new Map<string, SegmentEntry>()
  private readonly jointTargetEntries = new Map<string, TargetEntry>()
  private readonly segmentTargetEntries = new Map<string, TargetEntry>()
  private readonly targetList: MutableHitTarget[] = []
  private readonly desiredTargets: TargetEntry[] = []
  private readonly targetOrderEntries: TargetEntry[] = []
  private readonly selectedJointIds = new Set<string>()
  private readonly parentOfSelectedIds = new Set<string>()
  private readonly childOfSelectedIds = new Set<string>()
  private readonly visibleJointScratch = new Set<string>()
  private readonly lockedJointScratch = new Map<string, boolean>()
  private readonly jointByIdScratch = new Map<string, RigJoint>()
  private readonly scratchAxis = new THREE.Vector3()
  private readonly scratchQuaternion = new THREE.Quaternion()
  private styleState: RigBoneStyle
  private xrayState: boolean
  private showJointsState: boolean
  private showLabelsState: boolean
  private showAxesState: boolean
  private viewportWidth: number
  private viewportHeight: number
  private pixelRatio: number
  private syncEpoch = 0
  private disposed = false

  constructor(options: RigOverlayOptions = {}) {
    this.styleState = isBoneStyle(options.style)
      ? options.style
      : RIG_DEFAULT_BONE_STYLE
    this.xrayState = options.xray === true
    this.showJointsState = options.showJoints !== false
    this.showLabelsState = options.showLabels === true
    this.showAxesState = options.showAxes === true
    this.viewportWidth = finitePositiveOr(options.width, 1)
    this.viewportHeight = finitePositiveOr(options.height, 1)
    this.pixelRatio = finitePositiveOr(options.pixelRatio, 1)

    const created = createMaterials()
    this.materials = created.materials
    this.lineMaterials = created.lineMaterials

    this.root.name = RIG_OVERLAY_NAME
    this.root.userData.editorOverlay = true
    this.root.userData.pickable = false
    this.depthRoot.name = RIG_OVERLAY_DEPTH_ROOT_NAME
    this.depthRoot.userData.editorOverlay = true
    this.depthRoot.userData.rigLayer = 'depth'
    this.throughRoot.name = RIG_OVERLAY_THROUGH_ROOT_NAME
    this.throughRoot.userData.editorOverlay = true
    this.throughRoot.userData.rigLayer = 'xray'
    this.throughRoot.visible = this.xrayState
    this.labelRoot.name = RIG_OVERLAY_LABEL_ROOT_NAME
    this.labelRoot.userData.editorOverlay = true
    this.labelRoot.userData.rigLayer = 'labels'
    this.hitRoot.name = RIG_OVERLAY_HIT_ROOT_NAME
    this.hitRoot.userData.editorOverlay = true
    this.hitRoot.userData.rigLayer = 'hit-targets'
    // Hit proxies are explicit data for `rigPicking`, never rendered and
    // never part of generic raycasts.
    this.hitRoot.visible = false

    this.root.add(this.depthRoot, this.throughRoot, this.labelRoot, this.hitRoot)
    this.applyViewportResolution()
    this.applyLineWidth()
  }

  /** Current bone draw style. */
  get style(): RigBoneStyle {
    return this.styleState
  }

  /** Whether the X-Ray bone layer is enabled. */
  get xray(): boolean {
    return this.xrayState
  }

  /** Number of visible joint marker entries. */
  get jointCount(): number {
    return this.jointEntries.size
  }

  /** Number of visible bone entries. */
  get boneCount(): number {
    return this.segmentEntries.size
  }

  /** Number of explicit hit targets (visible joints + visible segments). */
  get hitTargetCount(): number {
    return this.targetList.length
  }

  /** Stable hit-target descriptors for `pickRigTarget`. */
  get hitTargets(): readonly RigHitTarget[] {
    return this.targetList
  }

  /**
   * Reconcile the overlay with a rig display model and session state.
   * Returns true when geometry, transforms, membership, styling or
   * visibility changed. Positions update in place while membership is
   * unchanged, reusing objects and GPU buffers across playback frames.
   */
  sync(model: RigDisplayModel, options: RigOverlaySyncOptions = {}): boolean {
    if (this.disposed) {
      return false
    }
    let changed = false
    if (isBoneStyle(options.style) && options.style !== this.styleState) {
      this.styleState = options.style
      for (const segmentId of [...this.segmentEntries.keys()]) {
        this.removeSegmentEntry(segmentId)
      }
      changed = true
    }
    if (typeof options.xray === 'boolean' && options.xray !== this.xrayState) {
      this.xrayState = options.xray
      this.throughRoot.visible = this.xrayState
      changed = true
    }
    if (
      typeof options.showJoints === 'boolean' &&
      options.showJoints !== this.showJointsState
    ) {
      this.showJointsState = options.showJoints
      for (const entry of this.jointEntries.values()) {
        this.setJointMarkersVisible(entry, this.showJointsState)
      }
      changed = true
    }
    if (
      typeof options.showLabels === 'boolean' &&
      options.showLabels !== this.showLabelsState
    ) {
      this.showLabelsState = options.showLabels
      changed = true
    }
    if (
      typeof options.showAxes === 'boolean' &&
      options.showAxes !== this.showAxesState
    ) {
      this.showAxesState = options.showAxes
      changed = true
    }

    const hiddenJoints = toIdSet(options.hiddenJointIds)
    const hiddenSegments = toIdSet(options.hiddenSegmentIds)
    const visibleJoints =
      options.visibleJointIds === undefined
        ? null
        : toIdSet(options.visibleJointIds)
    const lockedJoints = toIdSet(options.lockedJointIds)
    const lockedSegments = toIdSet(options.lockedSegmentIds)
    const selectedIds = toIdSet(options.selectedIds)
    const ikJointIds = toIdSet(options.ikJointIds)
    const hoveredId =
      typeof options.hoveredId === 'string' && options.hoveredId !== ''
        ? options.hoveredId
        : null
    const hiddenLabelJointIds = toIdSet(options.hiddenLabelJointIds)

    this.syncEpoch += 1
    const epoch = this.syncEpoch

    this.selectedJointIds.clear()
    this.parentOfSelectedIds.clear()
    this.childOfSelectedIds.clear()
    if (selectedIds.size > 0) {
      for (const joint of model.joints) {
        if (selectedIds.has(joint.id)) {
          this.selectedJointIds.add(joint.id)
          if (joint.parentJointId !== null) {
            this.parentOfSelectedIds.add(joint.parentJointId)
          }
          for (const childId of joint.childJointIds) {
            this.childOfSelectedIds.add(childId)
          }
        }
      }
    }

    const visibleJointIds = this.visibleJointScratch
    const lockedJointFlags = this.lockedJointScratch
    const jointById = this.jointByIdScratch
    visibleJointIds.clear()
    lockedJointFlags.clear()
    jointById.clear()
    for (const joint of model.joints) {
      jointById.set(joint.id, joint)
    }

    this.desiredTargets.length = 0
    let targetChanged = false

    for (const joint of model.joints) {
      const visible =
        !hiddenJoints.has(joint.id) &&
        (visibleJoints === null || visibleJoints.has(joint.id))
      if (!visible) {
        continue
      }
      visibleJointIds.add(joint.id)
      const locked = lockedJoints.has(joint.id)
      lockedJointFlags.set(joint.id, locked)
      const state = this.jointVisualState(
        joint.id,
        locked,
        hoveredId,
        selectedIds,
        ikJointIds,
      )

      let entry = this.jointEntries.get(joint.id)
      if (entry === undefined) {
        entry = this.createJointEntry(joint)
        this.jointEntries.set(joint.id, entry)
        changed = true
      }
      entry.seen = epoch
      const position = joint.worldPosition
      if (
        entry.x !== position.x ||
        entry.y !== position.y ||
        entry.z !== position.z
      ) {
        entry.x = position.x
        entry.y = position.y
        entry.z = position.z
        entry.depthMarker.position.set(position.x, position.y, position.z)
        entry.throughMarker.position.set(position.x, position.y, position.z)
        changed = true
      }
      if (entry.state !== state) {
        entry.state = state
        setObjectMaterial(entry.depthMarker, this.materials.markerDepth[state])
        setObjectMaterial(entry.throughMarker, this.materials.markerXray[state])
        changed = true
      }
      if (this.setJointMarkersVisible(entry, this.showJointsState)) {
        changed = true
      }
      if (this.showAxesState) {
        if (entry.axes === null) {
          entry.axes = this.createAxesEntry(joint.id)
          changed = true
        }
      } else if (entry.axes !== null) {
        this.removeAxesEntry(entry)
        changed = true
      }
      if (entry.axes !== null) {
        if (
          this.updateAxesEntry(
            entry.axes,
            position,
            joint.worldMatrix,
          )
        ) {
          changed = true
        }
      }
      if (this.showLabelsState && !hiddenLabelJointIds.has(joint.id)) {
        const labelText = readableJointName(joint)
        if (entry.label === null) {
          entry.label = createLabelEntry(
            joint.id,
            labelText,
            position.x,
            position.y,
            position.z,
          )
          this.labelRoot.add(entry.label.object)
          changed = true
        } else {
          if (updateLabelText(entry.label, labelText)) {
            changed = true
          }
          if (
            updateLabelPosition(
              entry.label,
              position.x,
              position.y,
              position.z,
            )
          ) {
            changed = true
          }
        }
      } else if (entry.label !== null) {
        this.removeLabelEntry(entry)
        changed = true
      }

      const jointTarget = this.ensureJointTarget(joint, locked)
      if (jointTarget.changed) {
        changed = true
      }
      this.desiredTargets.push(jointTarget.entry)
    }

    for (const [jointId, entry] of this.jointEntries) {
      if (entry.seen !== epoch) {
        this.removeJointEntry(jointId)
        changed = true
      }
    }

    const drawableSegments: RigSegment[] = [
      ...model.segments,
      // Skeletal leaf end guides draw as bone segments (stable end:<joint> ids).
      ...(model.endGuides ?? [])
        .filter((g) => !g.zeroLength)
        .map((g) => ({
          id: g.id, ownerJointId: g.jointId, parentJointId: g.jointId,
          childJointId: g.jointId, from: g.from, to: g.to, length: g.length,
        })),
    ]
    for (const segment of drawableSegments) {
      const parentVisible = visibleJointIds.has(segment.parentJointId)
      const childVisible = visibleJointIds.has(segment.ownerJointId)
      if (!parentVisible || !childVisible) {
        continue
      }
      if (hiddenSegments.has(segment.id)) {
        continue
      }
      const dx = segment.to.x - segment.from.x
      const dy = segment.to.y - segment.from.y
      const dz = segment.to.z - segment.from.z
      const length = Math.hypot(dx, dy, dz)
      if (!(length > RIG_COINCIDENT_EPSILON) || !Number.isFinite(length)) {
        continue
      }
      const ownerLocked = lockedJointFlags.get(segment.ownerJointId) ?? false
      // Segments are owned by their child joint; a locked parent joint keeps
      // its own lock while the child-owned link stays independently eligible.
      const locked = lockedSegments.has(segment.id) || ownerLocked
      const state = this.segmentVisualState(
        segment,
        locked,
        hoveredId,
        selectedIds,
        ikJointIds,
      )

      let entry = this.segmentEntries.get(segment.id)
      if (entry === undefined || entry.style !== this.styleState) {
        if (entry !== undefined) {
          this.removeSegmentEntry(segment.id)
        }
        entry = this.createSegmentEntry(segment.id, this.styleState)
        this.segmentEntries.set(segment.id, entry)
        changed = true
      }
      entry.seen = epoch
      if (
        entry.fx !== segment.from.x ||
        entry.fy !== segment.from.y ||
        entry.fz !== segment.from.z ||
        entry.tx !== segment.to.x ||
        entry.ty !== segment.to.y ||
        entry.tz !== segment.to.z
      ) {
        entry.fx = segment.from.x
        entry.fy = segment.from.y
        entry.fz = segment.from.z
        entry.tx = segment.to.x
        entry.ty = segment.to.y
        entry.tz = segment.to.z
        this.writeSegmentPositions(entry)
        changed = true
      }
      if (entry.state !== state) {
        entry.state = state
        this.applySegmentState(entry, state)
        changed = true
      }

      const segmentTarget = this.ensureSegmentTarget(
        segment,
        jointById,
        locked,
      )
      if (segmentTarget.changed) {
        changed = true
      }
      this.desiredTargets.push(segmentTarget.entry)
    }

    for (const [segmentId, entry] of this.segmentEntries) {
      if (entry.seen !== epoch) {
        this.removeSegmentEntry(segmentId)
        changed = true
      }
    }

    for (const [jointId, entry] of this.jointTargetEntries) {
      if (entry.seen !== epoch) {
        this.removeJointTargetEntry(jointId)
        targetChanged = true
      }
    }
    for (const [segmentId, entry] of this.segmentTargetEntries) {
      if (entry.seen !== epoch) {
        this.removeSegmentTargetEntry(segmentId)
        targetChanged = true
      }
    }

    if (
      targetChanged ||
      this.targetOrderEntries.length !== this.desiredTargets.length ||
      this.desiredTargets.some(
        (entry, index) => this.targetOrderEntries[index] !== entry,
      )
    ) {
      this.targetOrderEntries.length = 0
      this.targetList.length = 0
      for (const entry of this.desiredTargets) {
        this.targetOrderEntries.push(entry)
        this.targetList.push(entry.target)
      }
      targetChanged = true
    }
    if (targetChanged) {
      changed = true
    }

    if (changed) {
      this.root.updateMatrixWorld(true)
    }
    return changed
  }

  /**
   * Update viewport CSS size and device pixel ratio. Omitted/invalid values
   * keep their previous state; line resolution follows the drawing buffer
   * and widths scale by the pixel ratio.
   */
  resize(
    width: number,
    height: number,
    pixelRatio = this.pixelRatio,
  ): boolean {
    if (this.disposed) {
      return false
    }
    const nextWidth = finitePositiveOr(width, this.viewportWidth)
    const nextHeight = finitePositiveOr(height, this.viewportHeight)
    const nextPixelRatio = finitePositiveOr(pixelRatio, this.pixelRatio)
    if (
      nextWidth === this.viewportWidth &&
      nextHeight === this.viewportHeight &&
      nextPixelRatio === this.pixelRatio
    ) {
      return false
    }
    this.viewportWidth = nextWidth
    this.viewportHeight = nextHeight
    this.pixelRatio = nextPixelRatio
    this.applyViewportResolution()
    this.applyLineWidth()
    return true
  }

  /**
   * Release all overlay-owned resources and detach the root. Shared
   * geometries/materials are disposed once; repeated calls are no-ops.
   */
  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    for (const jointId of [...this.jointEntries.keys()]) {
      this.removeJointEntry(jointId)
    }
    this.jointEntries.clear()
    for (const segmentId of [...this.segmentEntries.keys()]) {
      this.removeSegmentEntry(segmentId)
    }
    this.segmentEntries.clear()
    for (const jointId of [...this.jointTargetEntries.keys()]) {
      this.removeJointTargetEntry(jointId)
    }
    this.jointTargetEntries.clear()
    for (const segmentId of [...this.segmentTargetEntries.keys()]) {
      this.removeSegmentTargetEntry(segmentId)
    }
    this.segmentTargetEntries.clear()
    this.targetList.length = 0
    this.desiredTargets.length = 0
    this.targetOrderEntries.length = 0
    this.selectedJointIds.clear()
    this.parentOfSelectedIds.clear()
    this.childOfSelectedIds.clear()
    this.visibleJointScratch.clear()
    this.lockedJointScratch.clear()
    this.jointByIdScratch.clear()

    this.depthRoot.clear()
    this.throughRoot.clear()
    this.labelRoot.clear()
    this.hitRoot.clear()
    this.root.clear()
    this.root.removeFromParent()
    this.root.visible = false

    for (const state of VISUAL_STATES) {
      this.materials.markerDepth[state].dispose()
      this.materials.markerXray[state].dispose()
      this.materials.boneDepth[state].dispose()
      this.materials.boneXray[state].dispose()
      this.materials.lineDepth[state].dispose()
      this.materials.lineXray[state].dispose()
    }
    this.materials.axisDepth.dispose()
    this.materials.axisXray.dispose()
    this.materials.proxy.dispose()
    this.markerGeometry.dispose()
    this.hitSphereGeometry.dispose()
    this.hitCylinderGeometry.dispose()
  }

  private applyViewportResolution(): void {
    const bufferWidth = this.viewportWidth * this.pixelRatio
    const bufferHeight = this.viewportHeight * this.pixelRatio
    for (const material of this.lineMaterials) {
      material.resolution.set(bufferWidth, bufferHeight)
    }
  }

  private applyLineWidth(): void {
    const linewidth = BASE_LINE_WIDTH * this.pixelRatio
    for (const material of this.lineMaterials) {
      material.linewidth = linewidth
    }
  }

  private jointVisualState(
    jointId: string,
    locked: boolean,
    hoveredId: string | null,
    selectedIds: ReadonlySet<string>,
    ikJointIds: ReadonlySet<string>,
  ): RigVisualState {
    if (locked) {
      return 'locked'
    }
    if (hoveredId === jointId) {
      return 'hover'
    }
    if (selectedIds.has(jointId)) {
      return 'selected'
    }
    if (ikJointIds.has(jointId)) {
      return 'ik'
    }
    if (this.parentOfSelectedIds.has(jointId)) {
      return 'parent'
    }
    if (this.childOfSelectedIds.has(jointId)) {
      return 'child'
    }
    return 'default'
  }

  private segmentVisualState(
    segment: RigSegment,
    locked: boolean,
    hoveredId: string | null,
    selectedIds: ReadonlySet<string>,
    ikJointIds: ReadonlySet<string>,
  ): RigVisualState {
    if (locked) {
      return 'locked'
    }
    if (hoveredId === segment.id) {
      return 'hover'
    }
    if (
      selectedIds.has(segment.id) ||
      selectedIds.has(segment.ownerJointId)
    ) {
      return 'selected'
    }
    if (ikJointIds.has(segment.ownerJointId)) {
      return 'ik'
    }
    if (this.parentOfSelectedIds.has(segment.ownerJointId)) {
      return 'parent'
    }
    if (this.selectedJointIds.has(segment.parentJointId)) {
      return 'child'
    }
    return 'default'
  }

  private setJointMarkersVisible(entry: JointEntry, visible: boolean): boolean {
    let changed = false
    if (entry.depthMarker.visible !== visible) {
      entry.depthMarker.visible = visible
      changed = true
    }
    if (entry.throughMarker.visible !== visible) {
      entry.throughMarker.visible = visible
      changed = true
    }
    return changed
  }

  private createJointEntry(joint: RigJoint): JointEntry {
    const position = joint.worldPosition
    const depthMarker = new THREE.Mesh(
      this.markerGeometry,
      this.materials.markerDepth.default,
    )
    tagOverlayObject(
      depthMarker,
      `rig-joint:${joint.id}:depth`,
      DEPTH_RENDER_ORDER,
    )
    depthMarker.userData.jointId = joint.id
    depthMarker.userData.rigJointId = joint.id
    depthMarker.userData.rigLayer = 'depth'
    depthMarker.position.set(position.x, position.y, position.z)
    depthMarker.scale.setScalar(JOINT_MARKER_RADIUS)
    depthMarker.visible = this.showJointsState

    const throughMarker = new THREE.Mesh(
      this.markerGeometry,
      this.materials.markerXray.default,
    )
    tagOverlayObject(
      throughMarker,
      `rig-joint:${joint.id}:through`,
      XRAY_RENDER_ORDER,
    )
    throughMarker.userData.jointId = joint.id
    throughMarker.userData.rigJointId = joint.id
    throughMarker.userData.rigLayer = 'xray'
    throughMarker.position.set(position.x, position.y, position.z)
    throughMarker.scale.setScalar(JOINT_MARKER_RADIUS)
    throughMarker.visible = this.showJointsState

    this.depthRoot.add(depthMarker)
    this.throughRoot.add(throughMarker)
    return {
      id: joint.id,
      depthMarker,
      throughMarker,
      axes: null,
      label: null,
      state: null,
      x: position.x,
      y: position.y,
      z: position.z,
      seen: this.syncEpoch,
    }
  }

  private removeJointEntry(jointId: string): void {
    const entry = this.jointEntries.get(jointId)
    if (entry === undefined) {
      return
    }
    this.jointEntries.delete(jointId)
    entry.depthMarker.removeFromParent()
    entry.throughMarker.removeFromParent()
    this.removeAxesEntry(entry)
    this.removeLabelEntry(entry)
  }

  private removeAxesEntry(entry: JointEntry): void {
    if (entry.axes === null) {
      return
    }
    const axes = entry.axes
    entry.axes = null
    axes.depthLine.removeFromParent()
    axes.throughLine.removeFromParent()
    axes.geometry.dispose()
  }

  private removeLabelEntry(entry: JointEntry): void {
    if (entry.label === null) {
      return
    }
    const label = entry.label
    entry.label = null
    label.object.removeFromParent()
    if (label.texture !== null) {
      label.texture.dispose()
    }
    if (label.material !== null) {
      label.material.dispose()
    }
  }

  private createAxesEntry(jointId: string): AxesEntry {
    const positions = new Float32Array(18)
    const colors = new Float32Array(18)
    const colorX = new THREE.Color(RIG_OVERLAY_COLORS.axisX)
    const colorY = new THREE.Color(RIG_OVERLAY_COLORS.axisY)
    const colorZ = new THREE.Color(RIG_OVERLAY_COLORS.axisZ)
    const axisColors = [colorX, colorY, colorZ]
    for (let axis = 0; axis < 3; axis += 1) {
      const color = axisColors[axis]!
      for (let vertex = 0; vertex < 2; vertex += 1) {
        const offset = axis * 6 + vertex * 3
        colors[offset] = color.r
        colors[offset + 1] = color.g
        colors[offset + 2] = color.b
      }
    }
    const geometry = new THREE.BufferGeometry()
    const positionAttribute = new THREE.BufferAttribute(positions, 3)
    positionAttribute.setUsage(THREE.DynamicDrawUsage)
    geometry.setAttribute('position', positionAttribute)
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3))
    const depthLine = new THREE.LineSegments(geometry, this.materials.axisDepth)
    tagOverlayObject(depthLine, `rig-axes:${jointId}:depth`, DEPTH_RENDER_ORDER)
    depthLine.userData.jointId = jointId
    depthLine.userData.rigJointId = jointId
    depthLine.userData.rigLayer = 'depth'
    const throughLine = new THREE.LineSegments(geometry, this.materials.axisXray)
    tagOverlayObject(
      throughLine,
      `rig-axes:${jointId}:through`,
      XRAY_RENDER_ORDER,
    )
    throughLine.userData.jointId = jointId
    throughLine.userData.rigJointId = jointId
    throughLine.userData.rigLayer = 'xray'
    this.depthRoot.add(depthLine)
    this.throughRoot.add(throughLine)
    return {
      geometry,
      depthLine,
      throughLine,
      position: positions,
      matrix: [],
    }
  }

  private updateAxesEntry(
    axes: AxesEntry,
    position: Vec3,
    worldMatrix: readonly number[],
  ): boolean {
    let matrixChanged = axes.matrix.length !== worldMatrix.length
    if (!matrixChanged) {
      for (let index = 0; index < worldMatrix.length; index += 1) {
        if (axes.matrix[index] !== worldMatrix[index]) {
          matrixChanged = true
          break
        }
      }
    }
    if (!matrixChanged) {
      return false
    }
    axes.matrix.length = 0
    for (const value of worldMatrix) {
      axes.matrix.push(value)
    }
    writeAxesPositions(
      axes.position,
      position.x,
      position.y,
      position.z,
      worldMatrix,
    )
    const attribute = axes.geometry.getAttribute('position') as THREE.BufferAttribute
    attribute.needsUpdate = true
    return true
  }

  private createSegmentEntry(segmentId: string, style: RigBoneStyle): SegmentEntry {
    const depthObjectName = `rig-bone:${segmentId}:depth`
    const throughObjectName = `rig-bone:${segmentId}:through`
    if (style === 'octahedral') {
      const positions = new Float32Array(18)
      const geometry = new THREE.BufferGeometry()
      const attribute = new THREE.BufferAttribute(positions, 3)
      attribute.setUsage(THREE.DynamicDrawUsage)
      geometry.setAttribute('position', attribute)
      geometry.setIndex([...OCTAHEDRAL_INDICES])
      const depthMesh = new THREE.Mesh(geometry, this.materials.boneDepth.default)
      tagOverlayObject(depthMesh, depthObjectName, DEPTH_RENDER_ORDER)
      depthMesh.userData.rigSegmentId = segmentId
      depthMesh.userData.rigLayer = 'depth'
      const throughMesh = new THREE.Mesh(geometry, this.materials.boneXray.default)
      tagOverlayObject(throughMesh, throughObjectName, XRAY_RENDER_ORDER)
      throughMesh.userData.rigSegmentId = segmentId
      throughMesh.userData.rigLayer = 'xray'
      this.depthRoot.add(depthMesh)
      this.throughRoot.add(throughMesh)
      return {
        id: segmentId,
        style,
        geometry,
        depthObject: depthMesh,
        throughObject: throughMesh,
        positionArray: positions,
        state: null,
        fx: NaN,
        fy: NaN,
        fz: NaN,
        tx: NaN,
        ty: NaN,
        tz: NaN,
        seen: this.syncEpoch,
      }
    }
    const segmentCount = style === 'stick' ? 1 : 9
    const buffer = new Float32Array(segmentCount * 6)
    const geometry = new LineSegmentsGeometry()
    geometry.setPositions(buffer)
    const instanceAttribute = geometry.getAttribute(
      'instanceStart',
    ) as THREE.InterleavedBufferAttribute
    instanceAttribute.data.setUsage(THREE.DynamicDrawUsage)
    const depthLine = new LineSegments2(geometry, this.materials.lineDepth.default)
    tagOverlayObject(depthLine, depthObjectName, DEPTH_RENDER_ORDER)
    depthLine.userData.rigSegmentId = segmentId
    depthLine.userData.rigLayer = 'depth'
    const throughLine = new LineSegments2(
      geometry,
      this.materials.lineXray.default,
    )
    tagOverlayObject(throughLine, throughObjectName, XRAY_RENDER_ORDER)
    throughLine.userData.rigSegmentId = segmentId
    throughLine.userData.rigLayer = 'xray'
    this.depthRoot.add(depthLine)
    this.throughRoot.add(throughLine)
    return {
      id: segmentId,
      style,
      geometry,
      depthObject: depthLine,
      throughObject: throughLine,
      positionArray: buffer,
      state: null,
      fx: NaN,
      fy: NaN,
      fz: NaN,
      tx: NaN,
      ty: NaN,
      tz: NaN,
      seen: this.syncEpoch,
    }
  }

  private writeSegmentPositions(entry: SegmentEntry): void {
    const array = entry.positionArray
    if (array === null) {
      return
    }
    if (entry.style === 'octahedral') {
      writeBonePositions(
        array,
        false,
        entry.fx,
        entry.fy,
        entry.fz,
        entry.tx,
        entry.ty,
        entry.tz,
      )
      const attribute = entry.geometry.getAttribute(
        'position',
      ) as THREE.BufferAttribute
      attribute.needsUpdate = true
      return
    }
    if (entry.style === 'wire') {
      writeBonePositions(
        array,
        true,
        entry.fx,
        entry.fy,
        entry.fz,
        entry.tx,
        entry.ty,
        entry.tz,
      )
    } else {
      writeStickPositions(
        array,
        entry.fx,
        entry.fy,
        entry.fz,
        entry.tx,
        entry.ty,
        entry.tz,
      )
    }
    const attribute = entry.geometry.getAttribute(
      'instanceStart',
    ) as THREE.InterleavedBufferAttribute
    attribute.data.needsUpdate = true
  }

  private applySegmentState(entry: SegmentEntry, state: RigVisualState): void {
    if (entry.style === 'octahedral') {
      setObjectMaterial(entry.depthObject, this.materials.boneDepth[state])
      setObjectMaterial(entry.throughObject, this.materials.boneXray[state])
    } else {
      setObjectMaterial(entry.depthObject, this.materials.lineDepth[state])
      setObjectMaterial(entry.throughObject, this.materials.lineXray[state])
    }
  }

  private removeSegmentEntry(segmentId: string): void {
    const entry = this.segmentEntries.get(segmentId)
    if (entry === undefined) {
      return
    }
    this.segmentEntries.delete(segmentId)
    entry.depthObject.removeFromParent()
    entry.throughObject.removeFromParent()
    entry.geometry.dispose()
  }

  private createJointTarget(joint: RigJoint): TargetEntry {
    const name = readableJointName(joint)
    const position = joint.worldPosition
    const target: MutableHitTarget = {
      id: joint.id,
      kind: 'joint',
      jointId: joint.id,
      parentJointId: joint.parentJointId,
      name,
      locked: false,
      from: { x: position.x, y: position.y, z: position.z },
      to: { x: position.x, y: position.y, z: position.z },
    }
    const proxy = new THREE.Mesh(this.hitSphereGeometry, this.materials.proxy)
    tagOverlayObject(proxy, `rig-hit:joint:${joint.id}`, 0)
    proxy.userData.rigHitTarget = true
    proxy.userData.rigTargetKind = 'joint'
    proxy.userData.rigTargetId = joint.id
    proxy.userData.jointId = joint.id
    proxy.position.set(position.x, position.y, position.z)
    proxy.scale.setScalar(HIT_SPHERE_RADIUS)
    this.hitRoot.add(proxy)
    return { target, proxy, parentLabel: '', childLabel: '', seen: this.syncEpoch }
  }

  private ensureJointTarget(
    joint: RigJoint,
    locked: boolean,
  ): { entry: TargetEntry; changed: boolean } {
    const name = readableJointName(joint)
    const position = joint.worldPosition
    let entry = this.jointTargetEntries.get(joint.id)
    let changed = false
    if (entry === undefined) {
      entry = this.createJointTarget(joint)
      this.jointTargetEntries.set(joint.id, entry)
      changed = true
    }
    entry.seen = this.syncEpoch
    const target = entry.target
    if (target.name !== name) {
      target.name = name
      changed = true
    }
    if (target.parentJointId !== joint.parentJointId) {
      target.parentJointId = joint.parentJointId
      changed = true
    }
    if (target.locked !== locked) {
      target.locked = locked
      changed = true
    }
    if (
      target.from.x !== position.x ||
      target.from.y !== position.y ||
      target.from.z !== position.z
    ) {
      target.from.x = position.x
      target.from.y = position.y
      target.from.z = position.z
      target.to.x = position.x
      target.to.y = position.y
      target.to.z = position.z
      entry.proxy.position.set(position.x, position.y, position.z)
      changed = true
    }
    return { entry, changed }
  }

  private createSegmentTarget(
    segment: RigSegment,
    jointById: ReadonlyMap<string, RigJoint>,
  ): TargetEntry {
    const parent = jointById.get(segment.parentJointId)
    const child = jointById.get(segment.ownerJointId)
    const parentName = parent === undefined ? segment.parentJointId : readableJointName(parent)
    const childName = child === undefined ? segment.ownerJointId : readableJointName(child)
    const target: MutableHitTarget = {
      id: segment.id,
      kind: segment.id.startsWith(RIG_END_GUIDE_ID_PREFIX) ? 'end-guide' : 'segment',
      jointId: segment.ownerJointId,
      parentJointId: segment.parentJointId,
      name: `${parentName} → ${childName}`,
      locked: false,
      from: { x: segment.from.x, y: segment.from.y, z: segment.from.z },
      to: { x: segment.to.x, y: segment.to.y, z: segment.to.z },
    }
    const proxy = new THREE.Mesh(this.hitCylinderGeometry, this.materials.proxy)
    tagOverlayObject(proxy, `rig-hit:segment:${segment.id}`, 0)
    proxy.userData.rigHitTarget = true
    proxy.userData.rigTargetKind = 'segment'
    proxy.userData.rigTargetId = segment.id
    proxy.userData.jointId = segment.ownerJointId
    proxy.userData.segmentId = segment.id
    this.hitRoot.add(proxy)
    this.updateSegmentProxy(
      proxy,
      segment.from.x,
      segment.from.y,
      segment.from.z,
      segment.to.x,
      segment.to.y,
      segment.to.z,
    )
    return {
      target,
      proxy,
      parentLabel: parentName,
      childLabel: childName,
      seen: this.syncEpoch,
    }
  }

  private ensureSegmentTarget(
    segment: RigSegment,
    jointById: ReadonlyMap<string, RigJoint>,
    locked: boolean,
  ): { entry: TargetEntry; changed: boolean } {
    let entry = this.segmentTargetEntries.get(segment.id)
    let changed = false
    if (entry === undefined) {
      entry = this.createSegmentTarget(segment, jointById)
      this.segmentTargetEntries.set(segment.id, entry)
      changed = true
    }
    entry.seen = this.syncEpoch
    const target = entry.target
    const parent = jointById.get(segment.parentJointId)
    const child = jointById.get(segment.ownerJointId)
    const parentName = parent === undefined ? segment.parentJointId : readableJointName(parent)
    const childName = child === undefined ? segment.ownerJointId : readableJointName(child)
    if (entry.parentLabel !== parentName || entry.childLabel !== childName) {
      entry.parentLabel = parentName
      entry.childLabel = childName
      target.name = `${parentName} → ${childName}`
      changed = true
    }
    if (target.parentJointId !== segment.parentJointId) {
      target.parentJointId = segment.parentJointId
      changed = true
    }
    if (target.jointId !== segment.ownerJointId) {
      target.jointId = segment.ownerJointId
      changed = true
    }
    if (target.locked !== locked) {
      target.locked = locked
      changed = true
    }
    if (
      target.from.x !== segment.from.x ||
      target.from.y !== segment.from.y ||
      target.from.z !== segment.from.z ||
      target.to.x !== segment.to.x ||
      target.to.y !== segment.to.y ||
      target.to.z !== segment.to.z
    ) {
      target.from.x = segment.from.x
      target.from.y = segment.from.y
      target.from.z = segment.from.z
      target.to.x = segment.to.x
      target.to.y = segment.to.y
      target.to.z = segment.to.z
      this.updateSegmentProxy(
        entry.proxy,
        segment.from.x,
        segment.from.y,
        segment.from.z,
        segment.to.x,
        segment.to.y,
        segment.to.z,
      )
      changed = true
    }
    return { entry, changed }
  }

  private updateSegmentProxy(
    proxy: THREE.Mesh,
    fx: number,
    fy: number,
    fz: number,
    tx: number,
    ty: number,
    tz: number,
  ): void {
    const dx = tx - fx
    const dy = ty - fy
    const dz = tz - fz
    const length = Math.hypot(dx, dy, dz)
    proxy.position.set((fx + tx) / 2, (fy + ty) / 2, (fz + tz) / 2)
    if (length > RIG_COINCIDENT_EPSILON) {
      this.scratchAxis.set(dx / length, dy / length, dz / length)
      this.scratchQuaternion.setFromUnitVectors(UP_Y, this.scratchAxis)
      proxy.quaternion.copy(this.scratchQuaternion)
    } else {
      proxy.quaternion.identity()
    }
    proxy.scale.set(
      HIT_CYLINDER_RADIUS,
      Math.max(length, 1e-6),
      HIT_CYLINDER_RADIUS,
    )
  }

  private removeJointTargetEntry(jointId: string): void {
    const entry = this.jointTargetEntries.get(jointId)
    if (entry === undefined) {
      return
    }
    this.jointTargetEntries.delete(jointId)
    entry.proxy.removeFromParent()
  }

  private removeSegmentTargetEntry(segmentId: string): void {
    const entry = this.segmentTargetEntries.get(segmentId)
    if (entry === undefined) {
      return
    }
    this.segmentTargetEntries.delete(segmentId)
    entry.proxy.removeFromParent()
  }
}
