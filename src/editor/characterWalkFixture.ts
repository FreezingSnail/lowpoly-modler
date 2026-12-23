import { createGroup, createPart, createProject } from './document'
import { createBoxMesh } from './primitives'
import type { AnimationClip, PoseKey } from './animationTypes'

export type CharacterWalkDefect = 'none' | 'right-knee-reversal'

/** Disposable two-cycle walk rig for scoped contact and bend-direction reviews. */
export function createCharacterWalkFixture(
  defect: CharacterWalkDefect = 'none',
) {
  const at = (x = 0, y = 0, z = 0) => ({ x, y, z })
  const rotation = { x: 0, y: 0, z: 0, w: 1 }
  const scale = at(1, 1, 1)
  const transform = (position = at(), partScale = scale) => ({ position, rotation, scale: partScale, pivot: at() })
  const group = (id: string, parentGroupId?: string, position = at()) =>
    createGroup({ id, name: id, parentGroupId, transform: transform(position) })
  const part = (id: string, parentGroupId: string, position: ReturnType<typeof at>, size: ReturnType<typeof at>) =>
    createPart({ id, name: id, parentGroupId, mesh: createBoxMesh({ idPrefix: id }), transform: transform(position, size) })
  const key = (frame: number, x: number, y: number, z = 0): PoseKey => ({
    frame,
    position: at(x, y, z),
    rotation,
    scale,
  })
  const footKey = (frame: number, x: number, y: number, z = 0): PoseKey => ({
    ...key(frame, x, y, z),
    scale: at(0.2, 0.12, 0.38),
  })

  const groups = [
    group('walk-root'),
    group('left-hip', 'walk-root', at(-0.2, 0.55, 0)),
    group('left-knee', 'left-hip', at(-0.03, -0.48, 0)),
    group('right-hip', 'walk-root', at(0.2, 0.55, 0)),
    group('right-knee', 'right-hip', at(0.03, -0.48, 0)),
  ]
  const parts = [
    part('pelvis', 'walk-root', at(0, 0.85), at(0.42, 0.3, 0.28)),
    part('left-thigh', 'left-hip', at(0, -0.22), at(0.18, 0.5, 0.2)),
    part('right-thigh', 'right-hip', at(0, -0.22), at(0.18, 0.5, 0.2)),
    part('left-foot', 'left-knee', at(0, -0.32, 0.12), at(0.2, 0.12, 0.38)),
    part('right-foot', 'right-knee', at(0, -0.32, 0.12), at(0.2, 0.12, 0.38)),
    part('left-ankle-guard', 'left-knee', at(0, -0.2, 0), at(0.22, 0.16, 0.24)),
    part('right-ankle-guard', 'right-knee', at(0, -0.2, 0), at(0.22, 0.16, 0.24)),
    part('ground', 'walk-root', at(0, -0.1, -0.35), at(3, 0.1, 2)),
  ]

  const tracks: AnimationClip['tracks'] = [
    // At frame 12 and 36 the advancing foot passes slightly across the centre.
    { nodeId: 'left-knee', keys: [
      key(0, -0.03, -0.48), key(6, -0.03, -0.48), key(12, 0.23, -0.31),
      key(18, -0.02, -0.34), key(24, -0.03, -0.48), key(30, -0.03, -0.48),
      key(36, 0.23, -0.31), key(42, -0.02, -0.34), key(48, -0.03, -0.48),
    ] },
    { nodeId: 'right-knee', keys: [
      key(0, 0.03, -0.48), key(6, 0.03, -0.48), key(12, -0.23, -0.31),
      key(18, 0.02, -0.34), key(24, 0.03, -0.48),
      key(30, defect === 'right-knee-reversal' ? -0.12 : 0.03, -0.34),
      key(36, -0.23, -0.31), key(42, 0.02, -0.34), key(48, 0.03, -0.48),
    ] },
    { nodeId: 'left-foot', keys: [
      footKey(0, -0.01, -0.05, 0.12), footKey(6, -0.01, -0.05, 0.12), footKey(12, 0.02, -0.04, 0.3),
      footKey(18, -0.01, -0.12, -0.02), footKey(24, -0.01, -0.05, 0.12), footKey(30, -0.01, -0.05, 0.12),
      footKey(36, 0.02, -0.04, 0.3), footKey(42, -0.01, -0.12, -0.02), footKey(48, -0.01, -0.05, 0.12),
    ] },
    { nodeId: 'right-foot', keys: [
      footKey(0, 0.01, -0.05, 0.12), footKey(6, 0.01, -0.05, 0.12), footKey(12, -0.02, -0.04, 0.3),
      footKey(18, 0.01, -0.12, -0.02), footKey(24, 0.01, -0.05, 0.12), footKey(30, 0.01, -0.05, 0.12),
      footKey(36, -0.02, -0.04, 0.3), footKey(42, 0.01, -0.12, -0.02), footKey(48, 0.01, -0.05, 0.12),
    ] },
  ]

  return createProject({
    id: `two-step-walk-${defect}`,
    name: 'Two-step walk review fixture',
    groups,
    parts,
    cameras: [{
      id: 'front', name: 'Front', projection: 'orthographic', orthoHeight: 2.2,
      position: at(0, 0, 6), target: at(0, 0, 0),
    }],
    clips: [{ id: 'two-step-walk', name: 'Two-step walk', endFrame: 48, loop: true, tracks }],
  })
}
