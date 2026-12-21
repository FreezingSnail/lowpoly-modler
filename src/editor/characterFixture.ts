import { createGroup, createPart, createProject } from './document'
import { createBoxMesh } from './primitives'
import { captureSharedRig } from './sharedRig'
import { capturePose } from './poseLibrary'

/** Synthetic character and independent set for shot and animation integration tests.
 * The prop crosses the right edge of the square front shot only at frame 11. */
export function createCharacterFixture() {
  const at = (x: number, y = 0, z = 0) => ({ x, y, z })
  const rotation = { x: 0, y: 0, z: 0, w: 1 }
  const group = (id: string, parentGroupId?: string, position = at(0)) =>
    createGroup({ id, name: id, parentGroupId, transform: { position, rotation, scale: at(1,1,1), pivot: at(0) } })
  const part = (id: string, scale: ReturnType<typeof at>, parentGroupId?: string, position = at(0)) =>
    createPart({ id, name: id, parentGroupId, mesh: createBoxMesh({ idPrefix: id }),
      transform: { position, rotation, scale, pivot: at(0) } })
  const stand = group('stand', 'figure')
  stand.rotation = { ...rotation, z: Math.sin(0.1), w: Math.cos(0.1) }
  const index = group('index', 'hand', at(-0.12))
  const middle = group('middle', 'hand', at(0.12))
  const key = (frame: number, position: ReturnType<typeof at>) => ({ frame, position, rotation })
  const project = createProject({
    id: 'character-review', name: 'Character review',
    groups: [group('figure'), stand, group('hip', 'stand', at(0,1)), group('knee','hip',at(0.3,-1)),
      group('hand','figure', at(1,1)), index, middle],
    parts: [
      part('torso', at(1,1.5,0.6), 'figure', at(0,0.6)),
      part('foot', at(0.5,0.2,0.6), 'knee', at(-0.3,-1)),
      part('index-tip', at(0.1,0.55,0.1), 'index', at(0,0.25)),
      part('middle-tip', at(0.1,0.6,0.1), 'middle', at(0,0.25)),
      part('prop', at(0.2,2,0.2), 'figure', at(1.6)),
      part('backdrop', at(30,30,0.2), undefined, at(0,0,-3)),
    ],
    cameras: [
      { id: 'front', name: 'Front', projection: 'orthographic', orthoHeight: 6, position: at(0,0,10), target: at(0) },
      { id: 'side', name: 'Side', projection: 'perspective', fovDegrees: 45, position: at(9,0,0), target: at(0) },
    ],
    clips: [{ id: 'hop', name: 'Hop', endFrame: 24, loop: true, tracks: [
      { nodeId: 'stand', keys: [key(0,at(0)),key(6,at(0,-0.15)),key(12,at(0,0.4)),key(24,at(0))].map(k => ({ ...k, rotation: stand.rotation })) },
      { nodeId: 'prop', keys: [key(0,at(1.6)),key(10,at(1.6)),key(11,at(3.2)),key(12,at(1.6)),key(24,at(1.6))] },
    ] }],
  })
  return capturePose(captureSharedRig(project,'figure','figure'), 'Peace', new Map(
    [index, middle].map((g,i) => [g.id, { position: g.position, scale: g.scale,
      rotation: { ...rotation, z: (i ? -1 : 1)*Math.sin(0.2), w: Math.cos(0.2) } }])
  ), 'peace')
}
