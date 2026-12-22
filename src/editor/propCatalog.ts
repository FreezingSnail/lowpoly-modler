/** Editable, deterministic built-in props for the beginner Add library. */
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
  type Rgba,
  type Transform,
} from './document'
import { createBoxMesh, createCylinderMesh, createTubeMesh } from './primitives'
import { createPropStarterDocument } from './projectTemplates'

export type PropEntry = {
  id: string
  name: string
  category: string
  tags: string[]
  thumbnail?: string
}

const svgThumbnail = (body: string) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 72"><path fill="#eee8d8" d="M0 0h96v72H0z"/><path fill="#b88655" stroke="#493c31" stroke-width="2" stroke-linejoin="round" d="${body}"/></svg>`)}`

export const builtInProps: PropEntry[] = [
  { id: 'stool', name: 'Stool', category: 'Furniture', tags: ['seat', 'wood', 'chair'], thumbnail: svgThumbnail('M20 24h56v10H20zM25 34l-3 28h8l3-28m30 0 3 28h8l-3-28M31 34l-3 28m37-28 3 28') },
  { id: 'crate', name: 'Crate', category: 'Storage', tags: ['box', 'wood', 'container'], thumbnail: svgThumbnail('M23 20h50v40H23zM23 30h50M23 50h50M32 20v40M64 20v40') },
  { id: 'wheel', name: 'Wheel', category: 'Transport', tags: ['tire', 'cart', 'vehicle'], thumbnail: svgThumbnail('M48 12a25 25 0 1 0 0 50a25 25 0 1 0 0-50M48 25a12 12 0 1 0 0 24a12 12 0 1 0 0-24') },
]

const wood = [158, 108, 64, 255] as const
const darkWood = [122, 79, 46, 255] as const
const rubber = [53, 55, 58, 255] as const
const hub = [174, 169, 153, 255] as const
const groupId = (id: string) => `group-prop-${id}`
const transform = (position: Transform['position'], scale: Transform['scale']): Transform => ({
  ...createIdentityTransform(), position, scale,
})

function stool(): ProjectDocument {
  // Reuse the existing editable starter, retaining its grouped five-part form.
  return { ...createPropStarterDocument(), id: 'prop-stool', name: 'Stool' }
}

function crate(): ProjectDocument {
  const group = groupId('crate')
  const specs: [string, string, Transform['position'], Transform['scale'], Rgba][] = [
    ['base', 'Crate base', {x:0,y:.06,z:0}, {x:1,y:.12,z:1}, wood],
    ['front', 'Front slat', {x:0,y:.44,z:.46}, {x:1,y:.64,z:.08}, wood],
    ['back', 'Back slat', {x:0,y:.44,z:-.46}, {x:1,y:.64,z:.08}, wood],
    ['left', 'Left slat', {x:-.46,y:.44,z:0}, {x:.08,y:.64,z:.84}, darkWood],
    ['right', 'Right slat', {x:.46,y:.44,z:0}, {x:.08,y:.64,z:.84}, darkWood],
  ]
  return createProject({ id:'prop-crate', name:'Crate', groups:[createGroup({id:group,name:'Crate'})], parts:specs.map(([id,name,position,scale,color]) => createPart({id:`crate-${id}`,name,parentGroupId:group,transform:transform(position,scale),mesh:createBoxMesh({idPrefix:`crate-${id}`,baseColor:color})})) })
}

function wheel(): ProjectDocument {
  const group = groupId('wheel')
  const tire = createPart({id:'wheel-tire',name:'Tire',parentGroupId:group,transform:transform({x:0,y:.5,z:0},{x:1,z:1,y:.24}),mesh:createTubeMesh({idPrefix:'wheel-tire',baseColor:rubber,segments:8})})
  // The hub shares the wheel axis and sits inside the tire opening.
  const center = createPart({id:'wheel-hub',name:'Hub',parentGroupId:group,transform:transform({x:0,y:.5,z:0},{x:.42,y:.12,z:.42}),mesh:createCylinderMesh({idPrefix:'wheel-hub',baseColor:hub,segments:8})})
  return createProject({ id:'prop-wheel', name:'Wheel', groups:[createGroup({id:group,name:'Wheel'})], parts:[tire,center] })
}

/** Build a fresh editable project document for one built-in catalog id. */
export function buildProp(id: string): ProjectDocument {
  switch (id) {
    case 'stool': return stool()
    case 'crate': return crate()
    case 'wheel': return wheel()
    default: throw new Error(`Unknown built-in prop: ${id}`)
  }
}
