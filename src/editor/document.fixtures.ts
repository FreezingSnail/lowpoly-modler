import {
  createGroup,
  createPart,
  createProject,
  type ProjectDocument,
  type TextureRecord,
} from './document'

/**
 * A small but structurally complete document used by tests and later editor
 * work: one group, two parts, and a single face mapped into a 2x2 texture.
 */
export function createSampleTexture(): TextureRecord {
  return {
    id: 'texture-sign',
    ownerPartId: 'part-wall',
    width: 2,
    height: 2,
    // Row-major RGBA: white, red / green, blue.
    pixels: Uint8Array.of(
      255, 255, 255, 255,
      255, 0, 0, 255,
      0, 255, 0, 255,
      0, 0, 255, 255,
    ),
  }
}

export function createSampleDocument(): ProjectDocument {
  const group = createGroup({
    id: 'group-building',
    name: 'Building',
  })

  const wall = createPart({
    id: 'part-wall',
    name: 'Wall',
    parentGroupId: group.id,
    mesh: {
      vertices: [
        { id: 'vertex-wall-0', position: { x: -1, y: 0, z: 0 } },
        { id: 'vertex-wall-1', position: { x: 1, y: 0, z: 0 } },
        { id: 'vertex-wall-2', position: { x: 1, y: 2, z: 0 } },
        { id: 'vertex-wall-3', position: { x: -1, y: 2, z: 0 } },
      ],
      faces: [
        {
          id: 'face-wall-front',
          vertexIds: [
            'vertex-wall-0',
            'vertex-wall-1',
            'vertex-wall-2',
            'vertex-wall-3',
          ],
          baseColor: [180, 170, 150, 255],
          textureId: 'texture-sign',
          slot: 0,
          uvs: [
            { u: 0, v: 0 },
            { u: 1, v: 0 },
            { u: 1, v: 1 },
            { u: 0, v: 1 },
          ],
        },
      ],
    },
  })

  const sign = createPart({
    id: 'part-sign',
    name: 'Sign',
    parentGroupId: group.id,
    mesh: {
      vertices: [
        { id: 'vertex-sign-0', position: { x: -0.5, y: 1, z: 0.1 } },
        { id: 'vertex-sign-1', position: { x: 0.5, y: 1, z: 0.1 } },
        { id: 'vertex-sign-2', position: { x: 0.5, y: 1.4, z: 0.1 } },
        { id: 'vertex-sign-3', position: { x: -0.5, y: 1.4, z: 0.1 } },
      ],
      faces: [
        {
          id: 'face-sign-front',
          vertexIds: [
            'vertex-sign-0',
            'vertex-sign-1',
            'vertex-sign-2',
            'vertex-sign-3',
          ],
          baseColor: [240, 210, 80, 255],
          textureId: null,
          slot: null,
          uvs: null,
        },
      ],
    },
  })

  return createProject({
    id: 'project-storefront',
    name: 'Storefront study',
    groups: [group],
    parts: [wall, sign],
    textures: [createSampleTexture()],
  })
}
