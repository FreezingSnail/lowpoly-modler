import { createGroup, createPart, createProject } from './document'
import { createBoxMesh, createSphereMesh } from './primitives'
import { createAnimationFixture } from './animationFixtures'

/** Fold 0 intersects the stationary marker only at frame 11. The two pads touch throughout. */
export function createAgentStressFixture(seed = 1) {
  const at = (x: number, y = 0, z = 0) => ({ x, y, z })
  const rotation = { ...at(0), w: 1 }
  const parts = Array.from({ length: 49 }, (_, i) => {
    const id = i < 8 ? 'fold-' + i : i === 8 ? 'marker' : 'detail-' + i
    const position = i < 8 ? at(i * 1.5, 1) : i === 8 ? at(0, 3) :
      i < 12 ? at(i, -2) : at((i % 8) * 1.6, -4, Math.floor(i / 8) * 2)
    const mesh = i >= 8 && i < 12 ? createBoxMesh({ idPrefix: id }) :
      createSphereMesh({ idPrefix: id, segments: i >= 26 ? 32 : 16 })
    if (i === 11) {
      const face = mesh.faces[0]
      const uvs = [{ u: 0, v: 0 }, { u: 1, v: 0 }, { u: 1, v: 1 }, { u: 0, v: 1 }]
      mesh.faces.splice(0, 1, ...[[0, 1, 2], [0, 2, 3]].map((indices, slot) => ({
        ...face, id: face.id + '-' + slot, textureId: 'seam', slot,
        vertexIds: indices.map(index => face.vertexIds[index]),
        uvs: indices.map(index => uvs[index]),
      })))
    }
    if (i === 10) {
      const island = createBoxMesh({ idPrefix: id + '-island' })
      for (const vertex of island.vertices) vertex.position.z += 2
      mesh.vertices.push(...island.vertices)
      mesh.faces.push(...island.faces)
    }
    return createPart({ id, name: id, mesh, parentGroupId: i < 8 ? 'rig' : 'environment',
      transform: { position, rotation, scale: at(1, 1, 1), pivot: at(0) } })
  })
  return createProject({
    id: 'agent-stress', name: 'Agent stress fixture', parts,
    groups: ['rig', 'environment'].map(id => createGroup({ id, name: id })),
    textures: [{ id: 'seam', ownerPartId: 'detail-11', width: 16, height: 8,
      pixels: new Uint8Array(16 * 8 * 4).fill(200), layout: { regions: [], locked: false } }],
    cameras: createAnimationFixture().project.cameras,
    clips: Array.from({ length: 9 }, (_, c) => ({
      id: 'clip-' + c, name: 'Motion ' + c, endFrame: 24, loop: true,
      tracks: parts.slice(0, 8).map(({ id }, i) => ({
        nodeId: id, keys: [0, 10, 11, 12, 24].map(frame => ({
          frame, rotation, position: at(i * 1.5, i === 0 ? (frame === 11 ? 2.8 : 1) :
            1 + 0.2 * Math.sin(i + c + seed + (frame % 24) * Math.PI / 12)),
        })),
      })),
    })),
  })
}
