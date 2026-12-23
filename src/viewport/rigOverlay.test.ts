import { describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import type { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js'
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js'
import * as rigOverlayModule from './rigOverlay'
import {
  RIG_DEFAULT_BONE_STYLE,
  RIG_OVERLAY_COLORS,
  RIG_OVERLAY_DEPTH_ROOT_NAME,
  RIG_OVERLAY_HIT_ROOT_NAME,
  RIG_OVERLAY_LABEL_ROOT_NAME,
  RIG_OVERLAY_NAME,
  RIG_OVERLAY_THROUGH_ROOT_NAME,
  RigOverlay,
  type RigBoneStyle,
  type RigHitTarget,
  type RigOverlaySyncOptions,
} from './rigOverlay'
import {
  buildRigDisplay,
  buildRigDisplayForClip,
  findRigJoint,
  rigSegmentIdForJoint,
  type RigDisplayModel,
  type RigSegment,
} from './rigDisplayModel'
import {
  createRigDisplayBranchingCharacterDocument,
  createRigDisplayMechanicalArmDocument,
  RIG_DISPLAY_FIXTURE_IDS,
} from './rigDisplayFixtures'

const RING_FRACTION = 0.15
const RADIUS_FRACTION = 0.09
const MAX_RADIUS = 0.14
const AXIS_LENGTH = 0.24
const LABEL_OFFSET_Y = 0.16
const MARKER_RADIUS = 0.045

function characterModel(): RigDisplayModel {
  return buildRigDisplay(createRigDisplayBranchingCharacterDocument())
}

function armModel(): RigDisplayModel {
  return buildRigDisplay(createRigDisplayMechanicalArmDocument())
}

function findObject(root: THREE.Object3D, name: string): THREE.Object3D {
  let found: THREE.Object3D | undefined
  root.traverse((object) => {
    if (object.name === name && found === undefined) {
      found = object
    }
  })
  if (found === undefined) {
    throw new Error(`missing overlay object ${name}`)
  }
  return found
}

function findOptionalObject(
  root: THREE.Object3D,
  name: string,
): THREE.Object3D | undefined {
  let found: THREE.Object3D | undefined
  root.traverse((object) => {
    if (object.name === name && found === undefined) {
      found = object
    }
  })
  return found
}

function objectNames(root: THREE.Object3D): string[] {
  const names: string[] = []
  root.traverse((object) => {
    if (object !== root) {
      names.push(object.name)
    }
  })
  return names
}

function expectClose(
  actual: number,
  expected: number,
  digits = 6,
): void {
  expect(actual).toBeCloseTo(expected, digits)
}

function linePositionArray(object: THREE.Object3D): Float32Array {
  const geometry = (object as LineSegments2).geometry
  const attribute = geometry.getAttribute(
    'instanceStart',
  ) as THREE.InterleavedBufferAttribute
  return attribute.data.array as Float32Array
}

function meshPositionArray(object: THREE.Object3D): Float32Array {
  const geometry = (object as THREE.Mesh).geometry
  const attribute = geometry.getAttribute('position') as THREE.BufferAttribute
  return attribute.array as Float32Array
}

function axesPositionArray(object: THREE.Object3D): Float32Array {
  const geometry = (object as THREE.LineSegments).geometry
  const attribute = geometry.getAttribute('position') as THREE.BufferAttribute
  return attribute.array as Float32Array
}

function expectRaycastBlocked(object: THREE.Object3D): void {
  const raycaster = new THREE.Raycaster(
    new THREE.Vector3(0, 1.7, 6),
    new THREE.Vector3(0, 0, -1),
  )
  const hits: THREE.Intersection[] = []
  ;(object as unknown as {
    raycast: (raycaster: THREE.Raycaster, intersects: THREE.Intersection[]) => void
  }).raycast(raycaster, hits)
  expect(hits).toHaveLength(0)
}

function expectAllFinite(array: ArrayLike<number>): void {
  for (let index = 0; index < array.length; index += 1) {
    expect(Number.isFinite(array[index]!)).toBe(true)
  }
}

function boneFrame(
  from: { x: number; y: number; z: number },
  to: { x: number; y: number; z: number },
): {
  axis: THREE.Vector3
  center: THREE.Vector3
  radius: number
  length: number
} {
  const axis = new THREE.Vector3(to.x - from.x, to.y - from.y, to.z - from.z)
  const length = axis.length()
  axis.normalize()
  const center = new THREE.Vector3(from.x, from.y, from.z).addScaledVector(
    axis,
    length * RING_FRACTION,
  )
  return {
    axis,
    center,
    radius: Math.min(length * RADIUS_FRACTION, MAX_RADIUS),
    length,
  }
}

function ringCorners(
  from: { x: number; y: number; z: number },
  to: { x: number; y: number; z: number },
): THREE.Vector3[] {
  const frame = boneFrame(from, to)
  const hint =
    Math.abs(frame.axis.y) >= 0.9
      ? new THREE.Vector3(1, 0, 0)
      : new THREE.Vector3(0, 1, 0)
  const u = new THREE.Vector3().crossVectors(frame.axis, hint).normalize()
  const v = new THREE.Vector3().crossVectors(frame.axis, u).normalize()
  const signs: ReadonlyArray<readonly [number, number]> = [
    [1, 0],
    [0, 1],
    [-1, 0],
    [0, -1],
  ]
  return signs.map(([su, sv]) =>
    frame.center
      .clone()
      .addScaledVector(u, su * frame.radius)
      .addScaledVector(v, sv * frame.radius),
  )
}

function findTarget(
  targets: readonly RigHitTarget[],
  id: string,
  kind: 'joint' | 'segment',
): RigHitTarget {
  const target = targets.find(
    (candidate) => candidate.id === id && candidate.kind === kind,
  )
  if (target === undefined) {
    throw new Error(`missing hit target ${kind}:${id}`)
  }
  return target
}

function expectTargetVec(
  actual: { x: number; y: number; z: number },
  expected: { x: number; y: number; z: number },
): void {
  expectClose(actual.x, expected.x)
  expectClose(actual.y, expected.y)
  expectClose(actual.z, expected.z)
}

function stateColorHex(state: keyof typeof RIG_OVERLAY_COLORS): string {
  return RIG_OVERLAY_COLORS[state].slice(1)
}

function materialHex(object: THREE.Object3D): string {
  const material = (object as THREE.Mesh).material as THREE.MeshBasicMaterial
  return material.color.getHexString()
}

interface FakeCanvasHandle {
  readonly fillText: ReturnType<typeof vi.fn>
  readonly fillRect: ReturnType<typeof vi.fn>
  readonly canvases: Array<{ width: number; height: number }>
  restore(): void
}

function fakeDocument(): FakeCanvasHandle {
  const fillText = vi.fn()
  const fillRect = vi.fn()
  const canvases: Array<{ width: number; height: number }> = []
  const context = {
    fillStyle: '',
    font: '',
    textBaseline: '',
    fillRect,
    fillText,
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: {
      createElement: (tag: string): unknown => {
        expect(tag).toBe('canvas')
        const canvas = {
          width: 0,
          height: 0,
          getContext: (kind: string): unknown => (kind === '2d' ? context : null),
        }
        canvases.push(canvas)
        return canvas
      },
    },
  })
  return {
    fillText,
    fillRect,
    canvases,
    restore(): void {
      if (previous === undefined) {
        delete (globalThis as { document?: unknown }).document
      } else {
        Object.defineProperty(globalThis, 'document', previous)
      }
    },
  }
}

function collectResources(root: THREE.Object3D): {
  geometries: Set<THREE.BufferGeometry>
  materials: Set<THREE.Material>
  textures: Set<THREE.Texture>
} {
  const geometries = new Set<THREE.BufferGeometry>()
  const materials = new Set<THREE.Material>()
  const textures = new Set<THREE.Texture>()
  root.traverse((object) => {
    const mesh = object as THREE.Mesh & { material?: THREE.Material | THREE.Material[] }
    // THREE.Sprite carries a module-shared geometry the overlay does not own.
    if (!(object instanceof THREE.Sprite) && mesh.geometry !== undefined) {
      geometries.add(mesh.geometry)
    }
    const material = mesh.material
    if (Array.isArray(material)) {
      for (const entry of material) {
        materials.add(entry)
      }
    } else if (material !== undefined) {
      materials.add(material)
      const map = (material as THREE.MeshBasicMaterial).map
      if (map !== null && map !== undefined) {
        textures.add(map)
      }
    }
  })
  return { geometries, materials, textures }
}

describe('RigOverlay module surface', () => {
  it('exports only the documented overlay API', () => {
    expect(Object.keys(rigOverlayModule).sort()).toEqual([
      'RIG_DEFAULT_BONE_STYLE',
      'RIG_OVERLAY_COLORS',
      'RIG_OVERLAY_DEPTH_ROOT_NAME',
      'RIG_OVERLAY_HIT_ROOT_NAME',
      'RIG_OVERLAY_LABEL_ROOT_NAME',
      'RIG_OVERLAY_NAME',
      'RIG_OVERLAY_THROUGH_ROOT_NAME',
      'RigOverlay',
    ])
  })

  it('defaults to the octahedral style with depth-only visibility', () => {
    expect(RIG_DEFAULT_BONE_STYLE).toBe('octahedral')
    const overlay = new RigOverlay()
    expect(overlay.style).toBe('octahedral')
    expect(overlay.xray).toBe(false)
    expect(overlay.root.name).toBe(RIG_OVERLAY_NAME)
    expect(overlay.root.userData.editorOverlay).toBe(true)
    expect(overlay.root.userData.pickable).toBe(false)
    expect(overlay.root.parent).toBeNull()
    expect(overlay.boneCount).toBe(0)
    expect(overlay.jointCount).toBe(0)
    expect(overlay.hitTargetCount).toBe(0)
    expect(overlay.hitTargets).toEqual([])
    overlay.dispose()
  })
})

describe('RigOverlay geometry styles and isolation', () => {
  const model = characterModel()

  it('creates the dual-layer, label and hit-target roots in a fixed order', () => {
    const overlay = new RigOverlay({ width: 800, height: 600, pixelRatio: 2 })
    expect(overlay.sync(model)).toBe(true)
    expect(overlay.sync(model)).toBe(false)
    expect(overlay.root.children.map((child) => child.name)).toEqual([
      RIG_OVERLAY_DEPTH_ROOT_NAME,
      RIG_OVERLAY_THROUGH_ROOT_NAME,
      RIG_OVERLAY_LABEL_ROOT_NAME,
      RIG_OVERLAY_HIT_ROOT_NAME,
    ])
    const depthRoot = findObject(overlay.root, RIG_OVERLAY_DEPTH_ROOT_NAME)
    const throughRoot = findObject(overlay.root, RIG_OVERLAY_THROUGH_ROOT_NAME)
    const labelRoot = findObject(overlay.root, RIG_OVERLAY_LABEL_ROOT_NAME)
    const hitRoot = findObject(overlay.root, RIG_OVERLAY_HIT_ROOT_NAME)
    expect(depthRoot.visible).toBe(true)
    expect(throughRoot.visible).toBe(false)
    expect(labelRoot.userData.rigLayer).toBe('labels')
    expect(hitRoot.visible).toBe(false)
    expect(labelRoot.children).toHaveLength(0)
    overlay.dispose()
  })

  const styles: readonly RigBoneStyle[] = ['stick', 'octahedral', 'wire']
  for (const style of styles) {
    it(`builds ${style} geometry with shared depth/X-Ray buffers and stable metadata`, () => {
      const overlay = new RigOverlay({ style, width: 800, height: 600, pixelRatio: 2 })
      expect(overlay.style).toBe(style)
      expect(overlay.sync(model)).toBe(true)
      expect(overlay.jointCount).toBe(model.joints.length)
      expect(overlay.boneCount).toBe(model.segments.length)
      expect(overlay.hitTargetCount).toBe(model.joints.length + model.segments.length)

      const depthRoot = findObject(overlay.root, RIG_OVERLAY_DEPTH_ROOT_NAME)
      const throughRoot = findObject(overlay.root, RIG_OVERLAY_THROUGH_ROOT_NAME)

      for (const segment of model.segments) {
        const depth = findObject(overlay.root, `rig-bone:${segment.id}:depth`)
        const through = findObject(overlay.root, `rig-bone:${segment.id}:through`)
        expect(depth.parent).toBe(depthRoot)
        expect(through.parent).toBe(throughRoot)
        expect(depth.userData.editorOverlay).toBe(true)
        expect(depth.userData.pickable).toBe(false)
        expect(depth.userData.rigSegmentId).toBe(segment.id)
        expect(depth.userData.rigLayer).toBe('depth')
        expect(through.userData.rigLayer).toBe('xray')
        expect(depth.renderOrder).toBe(2)
        expect(through.renderOrder).toBe(1)
        expectRaycastBlocked(depth)
        expectRaycastBlocked(through)
        const depthGeometry = (depth as THREE.Mesh).geometry
        const throughGeometry = (through as THREE.Mesh).geometry
        expect(throughGeometry).toBe(depthGeometry)

        if (style === 'octahedral') {
          expect(depth).toBeInstanceOf(THREE.Mesh)
          const positions = meshPositionArray(depth)
          expect(positions).toHaveLength(18)
          expect((depth as THREE.Mesh).geometry.index?.count).toBe(24)
          expectClose(positions[0]!, segment.from.x)
          expectClose(positions[1]!, segment.from.y)
          expectClose(positions[2]!, segment.from.z)
          expectClose(positions[15]!, segment.to.x)
          expectClose(positions[16]!, segment.to.y)
          expectClose(positions[17]!, segment.to.z)
          const frame = boneFrame(segment.from, segment.to)
          const corners = ringCorners(segment.from, segment.to)
          for (let ringIndex = 0; ringIndex < 4; ringIndex += 1) {
            const offset = 3 + ringIndex * 3
            const actual = new THREE.Vector3(
              positions[offset]!,
              positions[offset + 1]!,
              positions[offset + 2]!,
            )
            expect(actual.distanceTo(corners[ringIndex]!)).toBeCloseTo(0, 6)
            expect(actual.distanceTo(frame.center)).toBeCloseTo(frame.radius, 6)
          }
        } else {
          expect(depth).toBeInstanceOf(LineSegments2)
          const positions = linePositionArray(depth)
          const expectedSegments = style === 'stick' ? 1 : 9
          expect(positions).toHaveLength(expectedSegments * 6)
          expect(
            (depth as LineSegments2).geometry.instanceCount,
          ).toBe(expectedSegments)
          // First segment is the bone axis in both line styles.
          expectClose(positions[0]!, segment.from.x)
          expectClose(positions[1]!, segment.from.y)
          expectClose(positions[2]!, segment.from.z)
          expectClose(positions[3]!, segment.to.x)
          expectClose(positions[4]!, segment.to.y)
          expectClose(positions[5]!, segment.to.z)
          if (style === 'wire') {
            const corners = ringCorners(segment.from, segment.to)
            for (let ringIndex = 0; ringIndex < 4; ringIndex += 1) {
              const headOffset = 6 + ringIndex * 6
              expectClose(positions[headOffset]!, segment.from.x)
              expectClose(positions[headOffset + 1]!, segment.from.y)
              expectClose(positions[headOffset + 2]!, segment.from.z)
              const ringPoint = new THREE.Vector3(
                positions[headOffset + 3]!,
                positions[headOffset + 4]!,
                positions[headOffset + 5]!,
              )
              expect(ringPoint.distanceTo(corners[ringIndex]!)).toBeCloseTo(0, 6)
              const tailOffset = 30 + ringIndex * 6
              expectClose(positions[tailOffset]!, ringPoint.x)
              expectClose(positions[tailOffset + 1]!, ringPoint.y)
              expectClose(positions[tailOffset + 2]!, ringPoint.z)
              expectClose(positions[tailOffset + 3]!, segment.to.x)
              expectClose(positions[tailOffset + 4]!, segment.to.y)
              expectClose(positions[tailOffset + 5]!, segment.to.z)
            }
          }
        }
      }

      for (const joint of model.joints) {
        const depthMarker = findObject(overlay.root, `rig-joint:${joint.id}:depth`)
        const throughMarker = findObject(overlay.root, `rig-joint:${joint.id}:through`)
        expect(depthMarker).toBeInstanceOf(THREE.Mesh)
        expect(depthMarker.parent).toBe(depthRoot)
        expect(throughMarker.parent).toBe(throughRoot)
        expect((depthMarker as THREE.Mesh).geometry).toBe(
          (throughMarker as THREE.Mesh).geometry,
        )
        expect(depthMarker.position.x).toBeCloseTo(joint.worldPosition.x, 6)
        expect(depthMarker.position.y).toBeCloseTo(joint.worldPosition.y, 6)
        expect(depthMarker.position.z).toBeCloseTo(joint.worldPosition.z, 6)
        expect(depthMarker.scale.x).toBeCloseTo(MARKER_RADIUS, 6)
        expect(depthMarker.userData.jointId).toBe(joint.id)
        expect(depthMarker.userData.rigLayer).toBe('depth')
        expect(throughMarker.userData.rigLayer).toBe('xray')
        expect(depthMarker.visible).toBe(true)
        expectRaycastBlocked(depthMarker)
        expectRaycastBlocked(throughMarker)
      }

      // Generic raycasts never see lines, markers, labels or hit proxies.
      const raycaster = new THREE.Raycaster(
        new THREE.Vector3(0, 1.7, 6),
        new THREE.Vector3(0, 0, -1),
      )
      expect(raycaster.intersectObject(overlay.root, true)).toHaveLength(0)

      const hitRoot = findObject(overlay.root, RIG_OVERLAY_HIT_ROOT_NAME)
      expect(hitRoot.children).toHaveLength(
        model.joints.length + model.segments.length,
      )
      expect(hitRoot.visible).toBe(false)
      for (const child of hitRoot.children) {
        expect(child.userData.rigHitTarget).toBe(true)
        expect((child as THREE.Mesh).material).toBe(
          (hitRoot.children[0] as THREE.Mesh).material,
        )
        expectRaycastBlocked(child)
      }
      for (const joint of model.joints) {
        const proxy = findObject(overlay.root, `rig-hit:joint:${joint.id}`)
        expect(proxy.parent).toBe(hitRoot)
        expect(proxy.userData.rigTargetKind).toBe('joint')
        expect(proxy.userData.rigTargetId).toBe(joint.id)
        expect(proxy.userData.jointId).toBe(joint.id)
        expect(proxy.position.x).toBeCloseTo(joint.worldPosition.x, 6)
        expect(proxy.position.y).toBeCloseTo(joint.worldPosition.y, 6)
        expect(proxy.position.z).toBeCloseTo(joint.worldPosition.z, 6)
      }
      for (const segment of model.segments) {
        const proxy = findObject(overlay.root, `rig-hit:segment:${segment.id}`)
        expect(proxy.parent).toBe(hitRoot)
        expect(proxy.userData.rigTargetKind).toBe('segment')
        expect(proxy.userData.rigTargetId).toBe(segment.id)
        expect(proxy.userData.jointId).toBe(segment.ownerJointId)
        expect(proxy.userData.segmentId).toBe(segment.id)
      }

      // Explicit hit targets mirror the .6 model with deterministic ids.
      const targets = overlay.hitTargets
      expect(targets.map((target) => target.kind)).toEqual([
        ...model.joints.map(() => 'joint'),
        ...model.segments.map(() => 'segment'),
      ])
      expect(targets.map((target) => target.id)).toEqual([
        ...model.jointIds,
        ...model.segmentIds,
      ])
      for (const joint of model.joints) {
        const target = findTarget(targets, joint.id, 'joint')
        expect(target.jointId).toBe(joint.id)
        expect(target.parentJointId).toBe(joint.parentJointId)
        expect(target.name).toBe(joint.name.trim())
        expect(target.locked).toBe(false)
        expectTargetVec(target.from, joint.worldPosition)
        expectTargetVec(target.to, joint.worldPosition)
      }
      for (const segment of model.segments) {
        const target = findTarget(targets, segment.id, 'segment')
        expect(target.jointId).toBe(segment.ownerJointId)
        expect(target.parentJointId).toBe(segment.parentJointId)
        const parent = findRigJoint(model, segment.parentJointId)!
        const child = findRigJoint(model, segment.ownerJointId)!
        expect(target.name).toBe(`${parent.name} → ${child.name}`)
        expect(target.locked).toBe(false)
        expectTargetVec(target.from, segment.from)
        expectTargetVec(target.to, segment.to)
      }

      // A fresh overlay produces identical target descriptors and metadata.
      const second = new RigOverlay({ style })
      expect(second.sync(model)).toBe(true)
      expect(second.hitTargets).toEqual(overlay.hitTargets)
      expect(second.hitTargets).not.toBe(overlay.hitTargets)

      // Hiding joint markers leaves explicit hit targets intact and toggles
      // without rebuilding bones.
      const beforeBoneGeometry = (
        findObject(overlay.root, `rig-bone:${model.segments[0]!.id}:depth`) as THREE.Mesh
      ).geometry
      expect(overlay.sync(model, { showJoints: false })).toBe(true)
      for (const joint of model.joints) {
        expect(
          findObject(overlay.root, `rig-joint:${joint.id}:depth`).visible,
        ).toBe(false)
        expect(
          findObject(overlay.root, `rig-joint:${joint.id}:through`).visible,
        ).toBe(false)
      }
      expect(
        (findObject(overlay.root, `rig-bone:${model.segments[0]!.id}:depth`) as THREE.Mesh)
          .geometry,
      ).toBe(beforeBoneGeometry)
      expect(overlay.hitTargetCount).toBe(
        model.joints.length + model.segments.length,
      )
      expect(overlay.sync(model)).toBe(false)
      expect(
        findObject(overlay.root, `rig-joint:${model.joints[0]!.id}:depth`).visible,
      ).toBe(false)

      overlay.dispose()
      second.dispose()
    })
  }

  it('styles every bone with its readable joint names and local axes', () => {
    const overlay = new RigOverlay({ showAxes: true, showLabels: true })
    const rotated = buildRigDisplay(
      createRigDisplayBranchingCharacterDocument(),
      {
        poseOverrides: new Map([
          [
            'character-shoulder-left',
            {
              position: { x: -0.5, y: 0.4, z: 0 },
              rotation: {
                x: 0,
                y: 0,
                z: Math.sin(Math.PI / 4),
                w: Math.cos(Math.PI / 4),
              },
              scale: { x: 1, y: 1, z: 1 },
            },
          ],
        ]),
      },
    )
    expect(overlay.sync(rotated, { showAxes: true, showLabels: true })).toBe(true)

    const labelRoot = findObject(overlay.root, RIG_OVERLAY_LABEL_ROOT_NAME)
    expect(labelRoot.children).toHaveLength(rotated.joints.length)
    for (const joint of rotated.joints) {
      const label = findObject(overlay.root, `rig-label:${joint.id}`)
      expect(label.parent).toBe(labelRoot)
      expect(label.userData.labelText).toBe(joint.name)
      expect(label.userData.jointId).toBe(joint.id)
      expect(label.userData.pickable).toBe(false)
      expect(label.renderOrder).toBe(999)
      expect(label.position.x).toBeCloseTo(joint.worldPosition.x, 6)
      expect(label.position.y).toBeCloseTo(joint.worldPosition.y + LABEL_OFFSET_Y, 6)
      expect(label.position.z).toBeCloseTo(joint.worldPosition.z, 6)
      expectRaycastBlocked(label)

      const axesDepth = findObject(overlay.root, `rig-axes:${joint.id}:depth`)
      const axesThrough = findObject(overlay.root, `rig-axes:${joint.id}:through`)
      expect(axesDepth).toBeInstanceOf(THREE.LineSegments)
      expect(axesThrough.parent).toBe(
        findObject(overlay.root, RIG_OVERLAY_THROUGH_ROOT_NAME),
      )
      expect((axesThrough as THREE.LineSegments).geometry).toBe(
        (axesDepth as THREE.LineSegments).geometry,
      )
      const positions = axesPositionArray(axesDepth)
      expect(positions).toHaveLength(18)
      const geometry = (axesDepth as THREE.LineSegments).geometry
      expect(geometry.getAttribute('color').array).toHaveLength(18)
      const depthMaterial = (axesDepth as THREE.LineSegments)
        .material as THREE.LineBasicMaterial
      const throughMaterial = (axesThrough as THREE.LineSegments)
        .material as THREE.LineBasicMaterial
      expect(depthMaterial.vertexColors).toBe(true)
      expect(depthMaterial.depthTest).toBe(true)
      expect(throughMaterial.depthTest).toBe(false)
      expect(axesDepth.userData.jointId).toBe(joint.id)
      expectRaycastBlocked(axesDepth)
      expectRaycastBlocked(axesThrough)

      for (let axis = 0; axis < 3; axis += 1) {
        const offset = axis * 6
        expectClose(positions[offset]!, joint.worldPosition.x)
        expectClose(positions[offset + 1]!, joint.worldPosition.y)
        expectClose(positions[offset + 2]!, joint.worldPosition.z)
        const expectedDirection = new THREE.Vector3(
          joint.worldMatrix[axis * 4]!,
          joint.worldMatrix[axis * 4 + 1]!,
          joint.worldMatrix[axis * 4 + 2]!,
        ).normalize()
        const actualEnd = new THREE.Vector3(
          positions[offset + 3]!,
          positions[offset + 4]!,
          positions[offset + 5]!,
        )
        const expectedEnd = new THREE.Vector3(
          joint.worldPosition.x,
          joint.worldPosition.y,
          joint.worldPosition.z,
        ).addScaledVector(expectedDirection, AXIS_LENGTH)
        expect(actualEnd.distanceTo(expectedEnd)).toBeCloseTo(0, 6)
      }
    }
    const shoulder = findRigJoint(rotated, 'character-shoulder-left')!
    const rotatedAxes = axesPositionArray(
      findObject(overlay.root, 'rig-axes:character-shoulder-left:depth'),
    )
    // +90 degrees around Z maps local X to world +Y and local Y to world -X.
    expect(rotatedAxes[3]).toBeCloseTo(shoulder.worldPosition.x, 6)
    expect(rotatedAxes[4]).toBeCloseTo(shoulder.worldPosition.y + AXIS_LENGTH, 6)
    expect(rotatedAxes[5]).toBeCloseTo(shoulder.worldPosition.z, 6)
    expect(rotatedAxes[9]).toBeCloseTo(shoulder.worldPosition.x - AXIS_LENGTH, 6)
    expect(rotatedAxes[10]).toBeCloseTo(shoulder.worldPosition.y, 6)
    expect(rotatedAxes[11]).toBeCloseTo(shoulder.worldPosition.z, 6)

    // Turning labels off removes them; turning axes off removes their lines.
    expect(overlay.sync(rotated, { showLabels: false })).toBe(true)
    expect(labelRoot.children).toHaveLength(0)
    expect(
      findOptionalObject(overlay.root, 'rig-label:character-spine'),
    ).toBeUndefined()
    expect(overlay.sync(rotated, { showAxes: false })).toBe(true)
    expect(
      findOptionalObject(overlay.root, 'rig-axes:character-spine:depth'),
    ).toBeUndefined()
    overlay.dispose()
  })

  it('draws readable canvas labels when a DOM canvas is available and disposes them', () => {
    const fake = fakeDocument()
    try {
      const overlay = new RigOverlay({ showLabels: true })
      expect(overlay.sync(model, { showLabels: true })).toBe(true)
      expect(fake.canvases.length).toBeGreaterThan(0)
      const spineLabel = findObject(overlay.root, 'rig-label:character-spine') as THREE.Sprite
      expect(spineLabel).toBeInstanceOf(THREE.Sprite)
      const material = spineLabel.material as THREE.SpriteMaterial
      expect(material.depthTest).toBe(false)
      expect(material.map).toBeInstanceOf(THREE.CanvasTexture)
      expect(spineLabel.scale.x).toBeGreaterThan(0)
      expect(spineLabel.scale.y).toBeGreaterThan(0)
      expect(spineLabel.userData.labelText).toBe('Spine')
      expect(fake.fillText).toHaveBeenCalledWith('Spine', 14, 48)
      expectRaycastBlocked(spineLabel)

      const textureDispose = vi.spyOn(material.map!, 'dispose')
      const materialDispose = vi.spyOn(material, 'dispose')
      expect(overlay.sync(model, { showLabels: false })).toBe(true)
      expect(textureDispose).toHaveBeenCalledTimes(1)
      expect(materialDispose).toHaveBeenCalledTimes(1)
      expect(findOptionalObject(overlay.root, 'rig-label:character-spine')).toBeUndefined()
      overlay.dispose()
    } finally {
      fake.restore()
    }
  })

  it('suppresses marked prop descendant names while retaining rig geometry and hit targets', () => {
    const overlay = new RigOverlay({ showLabels: true })
    const hidden = model.joints[0].id
    overlay.sync(model, { showLabels: true, hiddenLabelJointIds: [hidden] })
    expect(findOptionalObject(overlay.root, `rig-label:${hidden}`)).toBeUndefined()
    expect(overlay.hitTargets.some((target) => target.id === hidden)).toBe(true)
    expect(overlay.jointCount).toBe(model.jointIds.length)
    overlay.dispose()
  })
})

describe('RigOverlay masks, states and zero-length chains', () => {
  const model = characterModel()

  it('hides joints/segments and respects isolation without touching buffers', () => {
    const overlay = new RigOverlay()
    expect(overlay.sync(model, { hiddenJointIds: ['character-spine'] })).toBe(true)
    expect(overlay.jointCount).toBe(model.joints.length - 1)
    expect(findOptionalObject(overlay.root, 'rig-joint:character-spine:depth')).toBeUndefined()
    for (const hiddenSegment of [
      'segment:character-spine',
      'segment:character-shoulder-left',
      'segment:character-shoulder-right',
    ]) {
      expect(findOptionalObject(overlay.root, `rig-bone:${hiddenSegment}:depth`)).toBeUndefined()
      expect(overlay.hitTargets.some((target) => target.id === hiddenSegment)).toBe(false)
    }
    expect(overlay.hitTargets.some((target) => target.id === 'character-spine')).toBe(false)
    expect(overlay.hitTargets.some((target) => target.id === 'character-hips')).toBe(true)
    expect(overlay.boneCount).toBe(model.segments.length - 3)

    // Isolation allowlist keeps only listed joints and links with both ends.
    expect(
      overlay.sync(model, {
        visibleJointIds: new Set(['character-spine', 'character-shoulder-left']),
      }),
    ).toBe(true)
    expect(overlay.jointCount).toBe(2)
    expect(overlay.boneCount).toBe(1)
    expect(overlay.hitTargets.map((target) => `${target.kind}:${target.id}`)).toEqual([
      'joint:character-spine',
      'joint:character-shoulder-left',
      'segment:segment:character-shoulder-left',
    ])

    // Hidden ids still win over the isolation allowlist.
    expect(
      overlay.sync(model, {
        visibleJointIds: new Set(['character-spine', 'character-shoulder-left']),
        hiddenJointIds: new Set(['character-shoulder-left']),
      }),
    ).toBe(true)
    expect(overlay.jointCount).toBe(1)
    expect(overlay.boneCount).toBe(0)
    expect(overlay.hitTargets.map((target) => target.id)).toEqual(['character-spine'])

    // An empty isolation allowlist isolates nothing.
    expect(overlay.sync(model, { visibleJointIds: [] })).toBe(true)
    expect(overlay.jointCount).toBe(0)
    expect(overlay.boneCount).toBe(0)
    expect(overlay.hitTargets).toEqual([])

    // Restoring matches a fresh overlay and hidden segments are independent.
    expect(overlay.sync(model)).toBe(true)
    expect(overlay.jointCount).toBe(model.joints.length)
    expect(overlay.boneCount).toBe(model.segments.length)
    expect(
      overlay.sync(model, {
        hiddenSegmentIds: new Set(['segment:character-shoulder-right']),
      }),
    ).toBe(true)
    expect(overlay.boneCount).toBe(model.segments.length - 1)
    expect(
      findOptionalObject(
        overlay.root,
        'rig-bone:segment:character-shoulder-right:depth',
      ),
    ).toBeUndefined()
    overlay.dispose()
  })

  it('applies distinguishable state colours and lock flags to joints and bones', () => {
    const overlay = new RigOverlay()
    const options: RigOverlaySyncOptions = {
      selectedIds: new Set(['character-spine']),
      lockedJointIds: new Set(['character-shoulder-left']),
      ikJointIds: new Set(['character-elbow-left']),
      hoveredId: 'character-shoulder-right',
    }
    expect(overlay.sync(model, options)).toBe(true)

    const jointState = (jointId: string, expected: keyof typeof RIG_OVERLAY_COLORS): void => {
      const depth = findObject(overlay.root, `rig-joint:${jointId}:depth`)
      const through = findObject(overlay.root, `rig-joint:${jointId}:through`)
      expect(materialHex(depth)).toBe(stateColorHex(expected))
      expect(materialHex(through)).toBe(stateColorHex(expected))
    }
    jointState('character-spine', 'selected')
    jointState('character-hips', 'parent')
    jointState('character-shoulder-left', 'locked')
    jointState('character-shoulder-right', 'hover')
    jointState('character-elbow-left', 'ik')
    jointState('rig-character', 'default')

    const segmentState = (segmentId: string, expected: keyof typeof RIG_OVERLAY_COLORS): void => {
      const depth = findObject(overlay.root, `rig-bone:${segmentId}:depth`)
      const through = findObject(overlay.root, `rig-bone:${segmentId}:through`)
      expect(materialHex(depth)).toBe(stateColorHex(expected))
      expect(materialHex(through)).toBe(stateColorHex(expected))
    }
    segmentState('segment:character-spine', 'selected')
    segmentState('segment:character-hips', 'parent')
    segmentState('segment:character-shoulder-left', 'locked')
    segmentState('segment:character-shoulder-right', 'child')
    segmentState('segment:character-elbow-left', 'ik')

    const lockedJoint = findTarget(overlay.hitTargets, 'character-shoulder-left', 'joint')
    expect(lockedJoint.locked).toBe(true)
    const lockedSegment = findTarget(
      overlay.hitTargets,
      'segment:character-shoulder-left',
      'segment',
    )
    expect(lockedSegment.locked).toBe(true)
    const childSegment = findTarget(
      overlay.hitTargets,
      'segment:character-shoulder-right',
      'segment',
    )
    expect(childSegment.locked).toBe(false)
    // Locked markers stay visible with the lock colour.
    expect(findObject(overlay.root, 'rig-joint:character-shoulder-left:depth').visible).toBe(true)

    // Hovering a segment colours the segment, not the joint.
    expect(overlay.sync(model, { hoveredId: 'segment:character-elbow-right' })).toBe(true)
    segmentState('segment:character-elbow-right', 'hover')
    jointState('character-elbow-right', 'default')
    expect(overlay.sync(model, { hoveredId: null })).toBe(true)
    segmentState('segment:character-elbow-right', 'default')

    overlay.dispose()
  })

  it('keeps coincident joints, skips zero-length segments and stays finite', () => {
    const overlay = new RigOverlay({ showLabels: true, showAxes: true })
    const coincidentId = RIG_DISPLAY_FIXTURE_IDS.branchingCharacter.coincidentJointId
    const parentId = RIG_DISPLAY_FIXTURE_IDS.branchingCharacter.coincidentParentJointId
    const elbow = findRigJoint(model, parentId)!
    const hand = findRigJoint(model, coincidentId)!
    expect(hand.worldPosition).toEqual(elbow.worldPosition)

    // Inject a degenerate zero-length link into an otherwise valid model.
    const degenerate: RigSegment = {
      id: rigSegmentIdForJoint('zero-length-joint'),
      ownerJointId: 'character-shoulder-left',
      parentJointId: 'character-shoulder-left',
      childJointId: 'character-shoulder-left',
      from: { ...elbow.worldPosition },
      to: { ...elbow.worldPosition },
      length: 0,
    }
    const withDegenerate: RigDisplayModel = {
      ...model,
      segments: [...model.segments, degenerate],
      segmentIds: [...model.segmentIds, degenerate.id],
    }

    expect(overlay.sync(withDegenerate, { showLabels: true, showAxes: true })).toBe(true)
    expect(overlay.jointCount).toBe(model.joints.length)
    expect(overlay.boneCount).toBe(model.segments.length)
    expect(findOptionalObject(overlay.root, `rig-bone:${degenerate.id}:depth`)).toBeUndefined()
    expect(findOptionalObject(overlay.root, `rig-bone:${degenerate.id}:through`)).toBeUndefined()
    expect(findOptionalObject(overlay.root, `rig-hit:segment:${degenerate.id}`)).toBeUndefined()
    expect(overlay.hitTargets.some((target) => target.id === degenerate.id)).toBe(false)
    expectTargetVec(findTarget(overlay.hitTargets, coincidentId, 'joint').from, hand.worldPosition)
    expectTargetVec(findTarget(overlay.hitTargets, parentId, 'joint').from, elbow.worldPosition)
    expect(
      findOptionalObject(
        overlay.root,
        `rig-bone:${rigSegmentIdForJoint(coincidentId)}:depth`,
      ),
    ).toBeUndefined()

    overlay.root.traverse((object) => {
      const mesh = object as THREE.Mesh
      const geometry = mesh.geometry
      if (geometry !== undefined) {
        const position = geometry.getAttribute('position')
        if (position !== undefined) {
          expectAllFinite(position.array)
        }
        const instanceStart = geometry.getAttribute('instanceStart') as
          | THREE.InterleavedBufferAttribute
          | undefined
        if (instanceStart !== undefined) {
          expectAllFinite(instanceStart.data.array)
        }
      }
    })
    overlay.dispose()
  })
})

describe('RigOverlay buffer reuse, X-Ray, resize and disposal', () => {
  const model = characterModel()

  it('reuses bone, marker, axes, label and target buffers during playback', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const rest = buildRigDisplay(document)
    const wave = document.clips.find(
      (clip) => clip.id === RIG_DISPLAY_FIXTURE_IDS.branchingCharacter.animationClipId,
    )!
    const posed = buildRigDisplayForClip(document, wave, 12)
    const style: RigBoneStyle = 'octahedral'
    const overlay = new RigOverlay({ style, showLabels: true, showAxes: true })
    expect(overlay.sync(rest, { showLabels: true, showAxes: true })).toBe(true)

    const boneName = `rig-bone:${rigSegmentIdForJoint('character-shoulder-left')}:depth`
    const boneBefore = findObject(overlay.root, boneName) as THREE.Mesh
    const boneGeometryBefore = boneBefore.geometry
    const boneArrayBefore = meshPositionArray(boneBefore)
    const markerName = 'rig-joint:character-shoulder-left:depth'
    const markerBefore = findObject(overlay.root, markerName)
    const axesBefore = findObject(overlay.root, 'rig-axes:character-shoulder-left:depth')
    const axesGeometryBefore = (axesBefore as THREE.LineSegments).geometry
    const axesArrayBefore = axesPositionArray(axesBefore)
    const labelBefore = findObject(overlay.root, 'rig-label:character-shoulder-left')
    const targetBefore = findTarget(overlay.hitTargets, 'character-shoulder-left', 'joint')
    const targetFromBefore = { ...targetBefore.from }
    const descendantCountBefore = objectNames(overlay.root).length

    const boneDispose = vi.spyOn(boneGeometryBefore, 'dispose')
    const axesDispose = vi.spyOn(axesGeometryBefore, 'dispose')

    // Playback frame: same membership, different evaluated positions.
    expect(overlay.sync(posed, { showLabels: true, showAxes: true })).toBe(true)
    const boneAfter = findObject(overlay.root, boneName) as THREE.Mesh
    expect(boneAfter).toBe(boneBefore)
    expect(boneAfter.geometry).toBe(boneGeometryBefore)
    expect(meshPositionArray(boneAfter)).toBe(boneArrayBefore)
    const posedShoulder = findRigJoint(posed, 'character-shoulder-left')!
    const posedSpine = findRigJoint(posed, 'character-spine')!
    // Head (index 0..2) is the spine; tail (index 15..17) is the posed shoulder.
    expect(boneArrayBefore[15]).toBeCloseTo(posedShoulder.worldPosition.x, 6)
    expect(boneArrayBefore[16]).toBeCloseTo(posedShoulder.worldPosition.y, 6)
    expect(boneArrayBefore[17]).toBeCloseTo(posedShoulder.worldPosition.z, 6)
    expect(boneArrayBefore[0]).toBeCloseTo(posedSpine.worldPosition.x, 6)
    expect(boneArrayBefore[1]).toBeCloseTo(posedSpine.worldPosition.y, 6)
    expect(boneArrayBefore[16]).not.toBeCloseTo(restShoulder(rest).worldPosition.y, 6)

    const markerAfter = findObject(overlay.root, markerName)
    expect(markerAfter).toBe(markerBefore)
    expect(markerAfter.position.y).toBeCloseTo(posedShoulder.worldPosition.y, 6)
    expect(markerAfter.position.y).not.toBeCloseTo(restShoulder(rest).worldPosition.y, 6)
    const axesAfter = findObject(overlay.root, 'rig-axes:character-shoulder-left:depth')
    expect(axesAfter).toBe(axesBefore)
    expect((axesAfter as THREE.LineSegments).geometry).toBe(axesGeometryBefore)
    expect(axesPositionArray(axesAfter)).toBe(axesArrayBefore)
    const labelAfter = findObject(overlay.root, 'rig-label:character-shoulder-left')
    expect(labelAfter).toBe(labelBefore)
    expect(labelAfter.position.y).toBeCloseTo(posedShoulder.worldPosition.y + LABEL_OFFSET_Y, 6)
    const targetAfter = findTarget(overlay.hitTargets, 'character-shoulder-left', 'joint')
    expect(targetAfter).toBe(targetBefore)
    expect(targetAfter.from.x).toBeCloseTo(posedShoulder.worldPosition.x, 6)
    expect(targetAfter.from.y).toBeCloseTo(posedShoulder.worldPosition.y, 6)
    expect(targetFromBefore.y).toBeCloseTo(restShoulder(rest).worldPosition.y, 6)
    expect(targetFromBefore.y).not.toBeCloseTo(targetAfter.from.y, 6)
    expect(objectNames(overlay.root)).toHaveLength(descendantCountBefore)
    expect(boneDispose).not.toHaveBeenCalled()
    expect(axesDispose).not.toHaveBeenCalled()
    // Repeated identical frame is a no-op and still reuses everything.
    expect(overlay.sync(posed, { showLabels: true, showAxes: true })).toBe(false)
    expect(findObject(overlay.root, boneName)).toBe(boneBefore)
    overlay.dispose()
  })

  function restShoulder(model: RigDisplayModel) {
    return findRigJoint(model, 'character-shoulder-left')!
  }

  it('reuses line buffers for stick and wire styles across poses and X-Ray toggles', () => {
    const document = createRigDisplayMechanicalArmDocument()
    const rest = buildRigDisplay(document)
    const reach = document.clips.find(
      (clip) => clip.id === RIG_DISPLAY_FIXTURE_IDS.mechanicalArm.animationClipId,
    )!
    const posed = buildRigDisplayForClip(document, reach, 12)
    const segmentId = rigSegmentIdForJoint('arm-elbow')
    for (const style of ['stick', 'wire'] as const) {
      const overlay = new RigOverlay({ style })
      expect(overlay.sync(rest)).toBe(true)
      const depthName = `rig-bone:${segmentId}:depth`
      const throughName = `rig-bone:${segmentId}:through`
      const depthBefore = findObject(overlay.root, depthName) as LineSegments2
      const throughBefore = findObject(overlay.root, throughName) as LineSegments2
      const geometryBefore = depthBefore.geometry
      const arrayBefore = linePositionArray(depthBefore)
      const depthMaterial = depthBefore.material as LineMaterial
      const throughMaterial = throughBefore.material as LineMaterial
      expect(depthMaterial.depthTest).toBe(true)
      expect(throughMaterial.depthTest).toBe(false)
      const disposeSpy = vi.spyOn(geometryBefore, 'dispose')

      expect(overlay.sync(posed)).toBe(true)
      const depthAfter = findObject(overlay.root, depthName) as LineSegments2
      expect(depthAfter).toBe(depthBefore)
      expect(depthAfter.geometry).toBe(geometryBefore)
      expect(linePositionArray(depthAfter)).toBe(arrayBefore)
      expect(disposeSpy).not.toHaveBeenCalled()
      const childJoint = findRigJoint(posed, 'arm-elbow')!
      expect(arrayBefore[3]).toBeCloseTo(childJoint.worldPosition.x, 6)
      expect(arrayBefore[4]).toBeCloseTo(childJoint.worldPosition.y, 6)
      expect(arrayBefore[5]).toBeCloseTo(childJoint.worldPosition.z, 6)

      // Bone X-Ray toggles layers and material depth testing independently of
      // the style, reusing every buffer.
      const throughRoot = findObject(overlay.root, RIG_OVERLAY_THROUGH_ROOT_NAME)
      const depthRoot = findObject(overlay.root, RIG_OVERLAY_DEPTH_ROOT_NAME)
      expect(throughRoot.visible).toBe(false)
      expect(overlay.sync(posed, { xray: true })).toBe(true)
      expect(overlay.xray).toBe(true)
      expect(overlay.style).toBe(style)
      expect(throughRoot.visible).toBe(true)
      expect(depthRoot.visible).toBe(true)
      expect((findObject(overlay.root, depthName) as THREE.Mesh).geometry).toBe(geometryBefore)
      expect(disposeSpy).not.toHaveBeenCalled()
      expect(overlay.sync(posed, { xray: false })).toBe(true)
      expect(throughRoot.visible).toBe(false)
      expect(depthRoot.visible).toBe(true)
      expect(overlay.sync(posed, { style: style === 'stick' ? 'wire' : 'stick' })).toBe(true)
      expect(findObject(overlay.root, depthName)).not.toBe(depthBefore)
      expect(disposeSpy).toHaveBeenCalledTimes(1)
      overlay.dispose()
    }
  })

  it('resizes line resolution/width and keeps invalid sizes unchanged', () => {
    const overlay = new RigOverlay({
      style: 'stick',
      width: 800,
      height: 600,
      pixelRatio: 2,
    })
    expect(overlay.sync(armModel())).toBe(true)
    const depth = findObject(
      overlay.root,
      `rig-bone:${rigSegmentIdForJoint('arm-elbow')}:depth`,
    ) as LineSegments2
    const through = findObject(
      overlay.root,
      `rig-bone:${rigSegmentIdForJoint('arm-elbow')}:through`,
    ) as LineSegments2
    const depthMaterial = depth.material as LineMaterial
    const throughMaterial = through.material as LineMaterial
    expect(depthMaterial.resolution.x).toBeCloseTo(1600, 6)
    expect(depthMaterial.resolution.y).toBeCloseTo(1200, 6)
    expect(depthMaterial.linewidth).toBeCloseTo(4, 6)
    expect(throughMaterial.resolution.x).toBeCloseTo(1600, 6)
    expect(throughMaterial.linewidth).toBeCloseTo(4, 6)
    expect(overlay.resize(1024, 768, 1)).toBe(true)
    expect(depthMaterial.resolution.x).toBeCloseTo(1024, 6)
    expect(depthMaterial.resolution.y).toBeCloseTo(768, 6)
    expect(depthMaterial.linewidth).toBeCloseTo(2, 6)
    expect(throughMaterial.resolution.x).toBeCloseTo(1024, 6)
    expect(overlay.resize(1024, 768, 1)).toBe(false)
    expect(overlay.resize(Number.NaN, -10, 0)).toBe(false)
    expect(depthMaterial.resolution.x).toBeCloseTo(1024, 6)
    expect(overlay.resize(1024, 768, 3)).toBe(true)
    expect(depthMaterial.linewidth).toBeCloseTo(6, 6)
    expect(depthMaterial.resolution.x).toBeCloseTo(3072, 6)
    expect(depthMaterial.resolution.y).toBeCloseTo(2304, 6)
    overlay.dispose()
  })

  it('disposes every owned resource once and detaches the root', () => {
    const fake = fakeDocument()
    try {
      const overlay = new RigOverlay({
        showLabels: true,
        showAxes: true,
        width: 640,
        height: 480,
      })
      expect(overlay.sync(model, { showLabels: true, showAxes: true })).toBe(true)
      const scene = new THREE.Scene()
      scene.add(overlay.root)
      const resources = collectResources(overlay.root)
      expect(resources.geometries.size).toBeGreaterThan(0)
      expect(resources.materials.size).toBeGreaterThan(0)
      expect(resources.textures.size).toBe(model.joints.length)
      const spies = [
        ...[...resources.geometries].map((resource) => vi.spyOn(resource, 'dispose')),
        ...[...resources.materials].map((resource) => vi.spyOn(resource, 'dispose')),
        ...[...resources.textures].map((resource) => vi.spyOn(resource, 'dispose')),
      ]

      overlay.dispose()
      for (const spy of spies) {
        expect(spy).toHaveBeenCalledTimes(1)
      }
      expect(overlay.root.parent).toBeNull()
      expect(overlay.root.visible).toBe(false)
      expect(overlay.root.children).toHaveLength(0)
      expect(overlay.hitTargets).toEqual([])
      expect(overlay.hitTargetCount).toBe(0)
      expect(overlay.boneCount).toBe(0)
      expect(overlay.jointCount).toBe(0)
      expect(overlay.sync(model)).toBe(false)
      expect(overlay.resize(800, 600, 1)).toBe(false)
      overlay.dispose()
      for (const spy of spies) {
        expect(spy).toHaveBeenCalledTimes(1)
      }
    } finally {
      fake.restore()
    }
  })

  it('disposes removed targets, labels and style-replaced buffers only', () => {
    const fake = fakeDocument()
    try {
      const overlay = new RigOverlay({ style: 'stick', showLabels: true })
      expect(overlay.sync(model, { showLabels: true })).toBe(true)
      const removedBone = findObject(
        overlay.root,
        'rig-bone:segment:character-shoulder-left:depth',
      ) as LineSegments2
      const keptBone = findObject(
        overlay.root,
        'rig-bone:segment:character-elbow-right:depth',
      ) as LineSegments2
      const removedBoneDispose = vi.spyOn(removedBone.geometry, 'dispose')
      const keptBoneDispose = vi.spyOn(keptBone.geometry, 'dispose')
      const removedLabel = findObject(overlay.root, 'rig-label:character-shoulder-left')
      const removedLabelMaterial = (removedLabel as THREE.Sprite).material as THREE.SpriteMaterial
      const removedLabelDispose = vi.spyOn(removedLabelMaterial, 'dispose')
      const removedTextureDispose = vi.spyOn(removedLabelMaterial.map!, 'dispose')

      expect(
        overlay.sync(model, {
          showLabels: true,
          hiddenJointIds: ['character-shoulder-left'],
        }),
      ).toBe(true)
      expect(removedBoneDispose).toHaveBeenCalledTimes(1)
      expect(removedLabelDispose).toHaveBeenCalledTimes(1)
      expect(removedTextureDispose).toHaveBeenCalledTimes(1)
      expect(keptBoneDispose).not.toHaveBeenCalled()
      expect(findObject(overlay.root, 'rig-bone:segment:character-elbow-right:depth')).toBe(
        keptBone,
      )
      expect(
        findOptionalObject(
          overlay.root,
          'rig-bone:segment:character-elbow-left:depth',
        ),
      ).toBeUndefined()
      expect(
        findOptionalObject(
          overlay.root,
          'rig-bone:segment:character-shoulder-right:depth',
        ),
      ).toBeDefined()

      // Style replacement disposes old bone buffers, keeps joint markers.
      const markerBefore = findObject(overlay.root, 'rig-joint:character-spine:depth')
      const replaced = findObject(
        overlay.root,
        'rig-bone:segment:character-elbow-right:depth',
      ) as LineSegments2
      const replacedDispose = vi.spyOn(replaced.geometry, 'dispose')
      expect(
        overlay.sync(model, {
          showLabels: true,
          hiddenJointIds: ['character-shoulder-left'],
          style: 'octahedral',
        }),
      ).toBe(true)
      expect(replacedDispose).toHaveBeenCalledTimes(1)
      expect(
        findObject(overlay.root, 'rig-bone:segment:character-elbow-right:depth'),
      ).not.toBe(replaced)
      expect(findObject(overlay.root, 'rig-joint:character-spine:depth')).toBe(markerBefore)
      overlay.dispose()
    } finally {
      fake.restore()
    }
  })
})
