import { createGroup, createPart, createProject, type ProjectDocument } from './document'
import type { AnimationClip, PoseKey } from './animationTypes'
import { createBoxMesh } from './primitives'

const identity = { x: 0, y: 0, z: 0, w: 1 } as const
const pose = (frame: number, x: number, y: number, z: number): PoseKey => ({
  frame, position: { x, y, z }, rotation: { ...identity },
})

/** Stable synthetic 24 fps animation scenes for solver, target and camera tests. */
export function createAnimationFixture(): { project: ProjectDocument; clips: AnimationClip[]; reference: { plantedFrames: [number, number]; targetFrame: number; target: { x: number; y: number; z: number }; shots: string[] } } {
  const project = createProject({
    id: 'fixture-animation', name: 'Synthetic animation fixture',
    groups: [
      createGroup({ id: 'jump-root', name: 'Jump root', transform: { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 }, scale: { x: 1.5, y: 1.5, z: 1.5 }, pivot: { x: 0, y: 0, z: 0 } } }),
      createGroup({ id: 'jump-armature', name: 'Jump armature', parentGroupId: 'jump-root', transform: { position: { x: 0, y: 1, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } } }),
      createGroup({ id: 'arm-base', name: 'Mechanical arm base' }),
      createGroup({ id: 'arm-elbow', name: 'Mechanical elbow', parentGroupId: 'arm-base', transform: { position: { x: 1, y: 0, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } } }),
    ],
    parts: [
      createPart({ id: 'left-foot', name: 'Left foot', parentGroupId: 'jump-armature', transform: { position: { x: -0.5, y: 0, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } } }),
      createPart({ id: 'right-foot', name: 'Mirrored right foot', parentGroupId: 'jump-armature', transform: { position: { x: 0.5, y: 0, z: 0 }, rotation: identity, scale: { x: -1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } } }),
      createPart({ id: 'arm-tip', name: 'Mechanical tool tip', parentGroupId: 'arm-elbow', mesh: createBoxMesh({ idPrefix: 'arm-tip' }) }),
      createPart({ id: 'overlap-marker', name: 'Off-key overlap marker', mesh: createBoxMesh({ idPrefix: 'overlap-marker' }), transform: { position: { x: 1, y: 1.25, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } } }),
    ],
    cameras: [
      { id: 'shot-wide', name: 'Wide', projection: 'perspective', fovDegrees: 50, position: { x: 4, y: 3, z: 6 }, target: { x: 0, y: 1, z: 0 } },
      { id: 'shot-side', name: 'Side', projection: 'orthographic', orthoHeight: 5, position: { x: 6, y: 2, z: 0 }, target: { x: 0, y: 1, z: 0 } },
    ],
  })
  const clips: AnimationClip[] = [
    { id: 'jump-thrust', name: 'Jump thrust', endFrame: 24, loop: false, tracks: [
      { nodeId: 'left-foot', keys: [pose(0, -0.5, 0, 0), pose(6, -0.5, 0, 0), pose(14, -0.5, 1, 0), pose(24, -0.5, 0, 0)] },
      { nodeId: 'right-foot', keys: [pose(0, 0.5, 0, 0), pose(6, 0.5, 0, 0), pose(14, 0.5, 1, 0), pose(24, 0.5, 0, 0)] },
      { nodeId: 'arm-tip', keys: [pose(0, 0, 0, 0), pose(14, 0, 1, 0), pose(24, 0, 0, 0)] },
    ] },
    { id: 'mechanical-reach', name: 'Mechanical reach', endFrame: 24, loop: false, tracks: [{ nodeId: 'arm-tip', keys: [pose(0, 0, 0, 0), pose(14, 0, 1, 0), pose(24, 0, 0, 0)] }] },
  ]
  return { project: { ...project, clips }, clips, reference: { plantedFrames: [0, 6], targetFrame: 14, target: { x: 1, y: 1, z: 0 }, shots: ['shot-wide', 'shot-side'] } }
}
