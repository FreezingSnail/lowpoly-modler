/** Versioned editable starter-scene assets for the optional start surface. */
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
  type Rgba,
} from './document'
import { createBoxMesh, createCylinderMesh, createSphereMesh } from './primitives'
import { balancedNewProjectPresentation } from './session'

export const STARTER_ASSET_VERSION = 1
export const STARTER_IDS = ['cart', 'robot', 'storefront'] as const
export type StarterId = (typeof STARTER_IDS)[number]

interface StarterPiece {
  id: string
  name: string
  kind: 'box' | 'cylinder' | 'sphere'
  position: [number, number, number]
  scale: [number, number, number]
  color: Rgba
  rotation?: [number, number, number, number]
}

const colors = {
  navy: [37, 53, 73, 255] as const,
  blue: [67, 112, 150, 255] as const,
  cream: [226, 210, 173, 255] as const,
  wood: [150, 98, 57, 255] as const,
  darkWood: [86, 56, 39, 255] as const,
  red: [177, 59, 47, 255] as const,
  gold: [202, 158, 65, 255] as const,
  green: [74, 117, 68, 255] as const,
  rubber: [44, 46, 49, 255] as const,
  metal: [147, 154, 154, 255] as const,
  glass: [110, 163, 177, 255] as const,
}

function piece(
  id: string,
  name: string,
  kind: StarterPiece['kind'],
  position: StarterPiece['position'],
  scale: StarterPiece['scale'],
  color: Rgba,
  rotation?: StarterPiece['rotation'],
): StarterPiece {
  return { id, name, kind, position, scale, color, ...(rotation ? { rotation } : {}) }
}

function build(id: StarterId, name: string, pieces: StarterPiece[]): ProjectDocument {
  const rootId = `group-starter-${id}`
  const parts = pieces.map((item) => {
    const meshOptions = { idPrefix: `starter-${id}-${item.id}`, baseColor: item.color }
    const mesh = item.kind === 'box'
      ? createBoxMesh(meshOptions)
      : item.kind === 'cylinder'
        ? createCylinderMesh({ ...meshOptions, segments: 8 })
        : createSphereMesh({ ...meshOptions, segments: 8 })
    const transform = createIdentityTransform()
    transform.position = { x: item.position[0], y: item.position[1], z: item.position[2] }
    transform.scale = { x: item.scale[0], y: item.scale[1], z: item.scale[2] }
    if (item.rotation) {
      const [x, y, z, w] = item.rotation
      transform.rotation = { x, y, z, w }
    }
    return createPart({
      id: `starter-${id}-${item.id}`,
      name: item.name,
      parentGroupId: rootId,
      transform,
      mesh,
    })
  })
  return createProject({
    id: `project-starter-${id}`,
    name,
    groups: [createGroup({ id: rootId, name })],
    parts,
    presentation: balancedNewProjectPresentation(),
    assetExtras: { starter: { version: STARTER_ASSET_VERSION, id } },
  })
}

export function createCartStarter(): ProjectDocument {
  return build('cart', 'Utility Cart', [
    piece('deck', 'Cart deck', 'box', [0, .72, 0], [1.65, .16, .8], colors.blue),
    piece('front-rail', 'Front rail', 'box', [.78, .95, 0], [.12, .3, .8], colors.navy),
    piece('back-rail', 'Rear rail', 'box', [-.78, .95, 0], [.12, .3, .8], colors.navy),
    piece('left-rail', 'Left rail', 'box', [0, .95, .34], [1.45, .3, .12], colors.navy),
    piece('right-rail', 'Right rail', 'box', [0, .95, -.34], [1.45, .3, .12], colors.navy),
    piece('front-wheel-left', 'Front left wheel', 'cylinder', [.52, .5, .48], [.5, .22, .5], colors.rubber, [Math.SQRT1_2, 0, 0, Math.SQRT1_2]),
    piece('front-wheel-right', 'Front right wheel', 'cylinder', [.52, .5, -.48], [.5, .22, .5], colors.rubber, [Math.SQRT1_2, 0, 0, Math.SQRT1_2]),
    piece('rear-wheel-left', 'Rear left wheel', 'cylinder', [-.52, .5, .48], [.5, .22, .5], colors.rubber, [Math.SQRT1_2, 0, 0, Math.SQRT1_2]),
    piece('rear-wheel-right', 'Rear right wheel', 'cylinder', [-.52, .5, -.48], [.5, .22, .5], colors.rubber, [Math.SQRT1_2, 0, 0, Math.SQRT1_2]),
    piece('handle', 'Cart handle', 'box', [-1.1, 1.35, 0], [.1, .8, .1], colors.wood),
  ])
}

export function createRobotStarter(): ProjectDocument {
  return build('robot', 'Scout Robot', [
    piece('torso', 'Torso', 'box', [0, 1.1, 0], [.72, .9, .44], colors.blue),
    piece('chest-panel', 'Chest panel', 'box', [0, 1.15, .24], [.38, .42, .06], colors.cream),
    piece('head', 'Head', 'box', [0, 1.88, 0], [.68, .48, .56], colors.navy),
    piece('visor', 'Amber visor', 'box', [0, 1.9, .3], [.48, .18, .06], colors.gold),
    piece('left-arm', 'Left arm', 'cylinder', [-.55, 1.12, 0], [.16, .62, .16], colors.metal),
    piece('right-arm', 'Right arm', 'cylinder', [.55, 1.12, 0], [.16, .62, .16], colors.metal),
    piece('left-gripper', 'Left gripper', 'sphere', [-.55, .72, 0], [.2, .2, .2], colors.red),
    piece('right-gripper', 'Right gripper', 'sphere', [.55, .72, 0], [.2, .2, .2], colors.red),
    piece('left-leg', 'Left leg', 'box', [-.22, .37, 0], [.24, .68, .3], colors.navy),
    piece('right-leg', 'Right leg', 'box', [.22, .37, 0], [.24, .68, .3], colors.navy),
    piece('left-foot', 'Left foot', 'box', [-.22, .08, .12], [.38, .16, .48], colors.darkWood),
    piece('right-foot', 'Right foot', 'box', [.22, .08, .12], [.38, .16, .48], colors.darkWood),
    piece('backpack', 'Power pack', 'box', [0, 1.18, -.32], [.45, .62, .28], colors.red),
  ])
}

export function createStorefrontStarter(): ProjectDocument {
  return build('storefront', 'Corner Store', [
    piece('wall', 'Store wall', 'box', [0, 1, 0], [2.1, 2, .14], colors.cream),
    piece('left-pier', 'Left pier', 'box', [-.92, 1, .12], [.2, 2, .14], colors.wood),
    piece('right-pier', 'Right pier', 'box', [.92, 1, .12], [.2, 2, .14], colors.wood),
    piece('door', 'Shop door', 'box', [.52, .95, .12], [.62, 1.82, .12], colors.navy),
    piece('door-glass', 'Door glass', 'box', [.52, 1.32, .2], [.42, .68, .04], colors.glass),
    piece('window', 'Shop window', 'box', [-.4, 1.18, .12], [.72, .84, .12], colors.glass),
    piece('window-crossbar', 'Window crossbar', 'box', [-.4, 1.18, .2], [.72, .06, .06], colors.wood),
    piece('awning', 'Striped awning', 'box', [-.36, 1.82, .38], [1.2, .18, .72], colors.red),
    piece('sign', 'Store sign', 'box', [0, 2.25, .12], [1.1, .26, .1], colors.blue),
    piece('planter', 'Window planter', 'box', [-.4, .3, .32], [.8, .32, .45], colors.green),
  ])
}

export function isStarterId(value: unknown): value is StarterId {
  return STARTER_IDS.some((id) => id === value)
}

export function createStarterDocument(id: StarterId): ProjectDocument {
  switch (id) {
    case 'cart': return createCartStarter()
    case 'robot': return createRobotStarter()
    case 'storefront': return createStorefrontStarter()
  }
}
