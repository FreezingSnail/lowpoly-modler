import {
  createGroup, createIdentityTransform, createPart, createProject,
  type ProjectDocument, type Rgba,
} from './document'
import { createBoxMesh, createChamferedBoxMesh, createCylinderMesh, createSphereMesh, createTubeMesh } from './primitives'
import type { PropEntry } from './propCatalogTypes'
import { annotatePalettePart } from './propPalette'

const shapes = {
  box: createBoxMesh, bevel: createChamferedBoxMesh,
  cylinder: createCylinderMesh, tube: createTubeMesh, sphere: createSphereMesh,
}
type Triple = [number, number, number]
export interface Piece {
  id: string
  name: string
  shape: keyof typeof shapes
  position: Triple
  scale: Triple
  color: Rgba
  rotation?: [number, number, number, number]
}

export const palette = {
  wood: [151,99,56,255], darkWood: [91,57,38,255], lightWood: [194,143,88,255],
  red: [176,55,43,255], blue: [53,105,144,255], navy: [38,59,78,255],
  cream: [221,205,163,255], black: [43,45,46,255], rubber: [42,44,46,255],
  metal: [143,151,153,255], gold: [196,155,67,255], green: [76,117,70,255],
  glass: [112,163,174,255], orange: [204,111,53,255], white: [230,228,211,255],
} as const
export const qX90: Piece['rotation'] = [Math.SQRT1_2,0,0,Math.SQRT1_2]
export const qZ90: Piece['rotation'] = [0,0,Math.SQRT1_2,Math.SQRT1_2]
const vector = ([x,y,z]: Triple) => ({x,y,z})

interface Socket {
  name: string
  role: 'mount' | 'hitch'
  spanM: number
  fit: 'grip' | 'axle' | 'wrist'
  position: Triple
  rotation?: [number, number, number, number]
}

export function makeProp(id: string, name: string, pieces: Piece[], socket?: Socket | Socket[]): ProjectDocument {
  const parentGroupId = 'group-prop-' + id
  const groups = [createGroup({id: parentGroupId, name})]
  const parts = pieces.map(piece => {
    const partId = id + '-' + piece.id
    const [x,y,z,w] = piece.rotation ?? [0,0,0,1]
    return annotatePalettePart(createPart({
      id: partId, name: piece.name, parentGroupId,
      transform: {
        ...createIdentityTransform(), position: vector(piece.position),
        scale: vector(piece.scale), rotation: {x,y,z,w},
      },
      mesh: shapes[piece.shape]({idPrefix: partId, baseColor: piece.color, segments: 8}),
    }))
  })
  for (const [index, marker] of (socket === undefined ? [] : Array.isArray(socket) ? socket : [socket]).entries()) {
    const {name, role, spanM, fit, position, rotation} = marker
    const [x,y,z,w] = rotation ?? [0,0,0,1]
    groups.push(createGroup({
      id: id + '-socket-' + index, name, parentGroupId,
      transform: {...createIdentityTransform(), position: vector(position), rotation: {x,y,z,w}},
      extras: {socket: {version: 1, name, role, spanM}, modlerFit: fit},
    }))
  }
  return createProject({id: 'prop-' + id, name, groups, parts})
}

export function makeEntry(id: string, name: string, category: string, tags: string[], silhouette: string): PropEntry {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 72">
    <path fill="#e9e4d5" d="M0 0h96v72H0z"/>
    <path fill="#b7804e" stroke="#302e2a" stroke-width="2" stroke-linejoin="round" d="${silhouette}"/>
  </svg>`
  return {id, name, category, tags, thumbnail:'data:image/svg+xml,' + encodeURIComponent(svg),
    source:'original', permission:'original'}
}
