/**
 * Native Weld fixtures shared by operand preparation, kernel, and exterior
 * reconstruction tests.
 *
 * The camper pair uses the reference dimensions from the multi-part modeling
 * research: Saddle and Seat back are unit boxes whose world bounds overlap
 * along Y and Z. Saddle is the default destination. The seat back's front
 * face carries a mapped texture so provenance tests can check UV capture;
 * every other face is solid with a part-distinct base colour.
 */

import {
  createIdentityTransform,
  createPart,
  createProject,
  type MappedFace,
  type ProjectDocument,
  type Rgba,
  type TextureRecord,
  type Transform,
} from './document'
import { createBoxMesh } from './primitives'

export const CAMPER_SADDLE_ID = 'part-camper-saddle'
export const CAMPER_SEAT_BACK_ID = 'part-camper-seat-back'
export const CAMPER_TEXTURE_ID = 'texture-camper-seat'
export const CAMPER_SADDLE_COLOR = [196, 164, 120, 255] as const
export const CAMPER_SEAT_COLOR = [118, 86, 58, 255] as const

function transformWith(overrides: Partial<Transform>): Transform {
  return { ...createIdentityTransform(), ...overrides }
}

function camperTexture(): TextureRecord {
  return {
    id: CAMPER_TEXTURE_ID,
    ownerPartId: CAMPER_SEAT_BACK_ID,
    width: 2,
    height: 2,
    pixels: Uint8Array.of(
      255, 255, 255, 255,
      255, 0, 0, 255,
      0, 255, 0, 255,
      0, 0, 255, 255,
    ),
  }
}

/**
 * The camper seat pair at root level. Saddle world bounds X [-0.36, 0.36],
 * Y [0.93, 1.07], Z [0.39, 0.91]; Seat back world bounds X [-0.36, 0.36],
 * Y [0.975, 1.525], Z [0.37, 0.47].
 */
export function createCamperWeldDocument(): ProjectDocument {
  const saddleColor: Rgba = [
    CAMPER_SADDLE_COLOR[0],
    CAMPER_SADDLE_COLOR[1],
    CAMPER_SADDLE_COLOR[2],
    CAMPER_SADDLE_COLOR[3],
  ]
  const saddleMesh = createBoxMesh({
    idPrefix: CAMPER_SADDLE_ID,
    baseColor: saddleColor,
  })

  const seatColor: Rgba = [
    CAMPER_SEAT_COLOR[0],
    CAMPER_SEAT_COLOR[1],
    CAMPER_SEAT_COLOR[2],
    CAMPER_SEAT_COLOR[3],
  ]
  const seatMesh = createBoxMesh({
    idPrefix: CAMPER_SEAT_BACK_ID,
    baseColor: seatColor,
  })
  const front = seatMesh.faces[2]
  const mappedFront: MappedFace = {
    ...front,
    textureId: CAMPER_TEXTURE_ID,
    slot: 0,
    uvs: [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 1, v: 1 },
      { u: 0, v: 1 },
    ],
  }
  seatMesh.faces[2] = mappedFront

  const saddle = createPart({
    id: CAMPER_SADDLE_ID,
    name: 'Saddle',
    transform: transformWith({
      position: { x: 0, y: 1, z: 0.65 },
      scale: { x: 0.72, y: 0.14, z: 0.52 },
    }),
    mesh: saddleMesh,
  })

  const seatBack = createPart({
    id: CAMPER_SEAT_BACK_ID,
    name: 'Seat back',
    transform: transformWith({
      position: { x: 0, y: 1.25, z: 0.42 },
      scale: { x: 0.72, y: 0.55, z: 0.1 },
    }),
    mesh: seatMesh,
  })

  return createProject({
    id: 'project-camper-weld',
    name: 'Camper weld fixture',
    parts: [saddle, seatBack],
    textures: [camperTexture()],
  })
}
