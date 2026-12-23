import { createGroup, createIdentityTransform, createPart, createProject } from '../../src/editor/document'
import { createBoxMesh, createSphereMesh } from '../../src/editor/primitives'

const identity = createIdentityTransform()
const key = (frame: number, position: { x: number; y: number; z: number }) => ({
  frame,
  position,
  rotation: { ...identity.rotation },
})

function gridPanel(id: string, subdivisions = 8) {
  const vertices = Array.from({ length: (subdivisions + 1) ** 2 }, (_, index) => {
    const x = index % (subdivisions + 1)
    const y = Math.floor(index / (subdivisions + 1))
    return { id: `${id}-v${x}-${y}`, position: { x: x / subdivisions - 0.5, y: y / subdivisions - 0.5, z: 0 } }
  })
  const faces = []
  for (let y = 0; y < subdivisions; y += 1) for (let x = 0; x < subdivisions; x += 1) {
    const a = `${id}-v${x}-${y}`
    const b = `${id}-v${x + 1}-${y}`
    const c = `${id}-v${x + 1}-${y + 1}`
    const d = `${id}-v${x}-${y + 1}`
    faces.push({ id: `${id}-f${x}-${y}`, vertexIds: [a, b, c, d], baseColor: [170, 180, 190, 255] as [number, number, number, number], textureId: null, slot: null, uvs: null })
  }
  return { vertices, faces }
}

function makeControl() {
  const parts = [
    createPart({ id: 'control-a', name: 'Control A', mesh: createBoxMesh({ idPrefix: 'control-a' }) }),
    createPart({ id: 'control-b', name: 'Control B', mesh: createBoxMesh({ idPrefix: 'control-b' }), transform: { ...identity, position: { x: 0.45, y: 0, z: 0 } } }),
  ]
  const clip = { id: 'control-clip', name: 'Control', endFrame: 24, loop: false, tracks: [] }
  return { document: createProject({ parts, clips: [clip] }), spec: { clipId: clip.id, partIds: parts.map((part) => part.id), start: 0, end: 24, step: 24, triangleBudget: 100_000 } }
}

function makeArticulatedShells() {
  const root = createGroup({ id: 'shell-root', name: 'Shell Assembly' })
  const joints = Array.from({ length: 10 }, (_, index) => createGroup({ id: `joint-${index}`, name: `Joint ${index}`, parentGroupId: root.id, transform: { ...identity, position: { x: index * 0.72, y: 0, z: 0 } } }))
  const parts = joints.map((joint, index) => createPart({
    id: `shell-${index}`,
    name: `Shell ${index}`,
    parentGroupId: joint.id,
    mesh: createSphereMesh({ idPrefix: `shell-${index}`, segments: 16 }),
  }))
  const clip = { id: 'shell-clip', name: 'Articulated shells', endFrame: 96, loop: true, tracks: [
    { nodeId: root.id, keys: [key(0, { x: 0, y: 0, z: 0 }), key(48, { x: 0.08, y: 0, z: 0 }), key(96, { x: 0, y: 0, z: 0 })] },
    { nodeId: joints[4].id, keys: [key(0, { x: 2.88, y: 0, z: 0 }), key(48, { x: 2.62, y: 0.08, z: 0 }), key(96, { x: 2.88, y: 0, z: 0 })] },
  ] }
  return { document: createProject({ groups: [root, ...joints], parts, clips: [clip] }), spec: { clipId: clip.id, partIds: parts.map((part) => part.id), start: 0, end: 96, step: 4, triangleBudget: 2_000_000 } }
}

function makeNearCoplanarPanels() {
  const parts = [
    createPart({ id: 'panel-a', name: 'Panel A', mesh: gridPanel('panel-a') }),
    createPart({ id: 'panel-b', name: 'Panel B', mesh: gridPanel('panel-b'), transform: { ...identity, position: { x: 0, y: 0, z: 0.002 } } }),
  ]
  const clip = { id: 'panel-clip', name: 'Near coplanar panels', endFrame: 96, loop: true, tracks: [
    { nodeId: 'panel-b', keys: [key(0, { x: 0, y: 0, z: 0.002 }), key(48, { x: 0.001, y: 0, z: 0.004 }), key(96, { x: 0, y: 0, z: 0.002 })] },
  ] }
  return { document: createProject({ parts, clips: [clip] }), spec: { clipId: clip.id, partIds: parts.map((part) => part.id), start: 0, end: 96, step: 12, tolerance: 0.005, triangleBudget: 2_000_000 } }
}

export const contactReviewFixtures = [
  { name: 'small-control', ...makeControl() },
  { name: 'articulated-shells', ...makeArticulatedShells() },
  { name: 'near-coplanar-panels', ...makeNearCoplanarPanels() },
]
