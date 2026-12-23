import { detailedHand, detailedHands } from './detailedHands'
/** Editable, deterministic built-in props for the beginner Add library. */
import { createGroup, type ProjectDocument } from './document'
import { makeEntry, makeProp, palette as c, qX90 } from './propCatalogAssets'
import { createPropStarterDocument } from './projectTemplates'
import { b3BuiltInProps, buildB3Prop } from './propCatalogB3'
import { c4BuiltInProps, buildC4Prop } from './propCatalogC4'
import { d3BuiltInProps, buildD3Prop } from './propCatalogD3'
import type { PropEntry } from './propCatalogTypes'
import { annotatePalettePart } from './propPalette'
import { rigBuiltInProp } from './propCatalogRigs'

export type { PropEntry } from './propCatalogTypes'

export const builtInProps: PropEntry[] = [
  {
    ...makeEntry('stool','Stool','Furniture',['seat','wood','chair'],
      'M20 24h56v10H20zM25 34l-3 28h8l3-28m30 0 3 28h8l-3-28M31 34l-3 28m37-28 3 28'),
    source: 'project-template', permission: 'project-template',
  },
  makeEntry('crate','Crate','Storage',['box','wood','container'],
    'M23 20h50v40H23zM23 30h50M23 50h50M32 20v40M64 20v40'),
  makeEntry('wheel','Wheel','Transport',['tire','cart','vehicle'],
    'M48 12a25 25 0 1 0 0 50a25 25 0 1 0 0-50M48 25a12 12 0 1 0 0 24a12 12 0 1 0 0-24'),
  ...b3BuiltInProps,
  ...c4BuiltInProps,
  ...d3BuiltInProps,
  ...detailedHands,
]

function stool(): ProjectDocument {
  const source = createPropStarterDocument()
  const wrapper = createGroup({ id: 'group-prop-stool', name: 'Stool', parentGroupId: null })
  return {
    ...source,
    id: 'prop-stool',
    name: 'Stool',
    groups: [wrapper, ...source.groups.map(group => ({ ...group, parentGroupId: wrapper.id }))],
    parts: source.parts.map(annotatePalettePart),
  }
}

function crate(): ProjectDocument {
  return makeProp('crate','Crate',[
    {id:'base',name:'Crate base',shape:'box',position:[0,.06,0],scale:[1,.12,1],color:c.darkWood},
    {id:'front',name:'Front slat',shape:'box',position:[0,.44,.46],scale:[1,.64,.08],color:c.wood},
    {id:'back',name:'Back slat',shape:'box',position:[0,.44,-.46],scale:[1,.64,.08],color:c.wood},
    {id:'left',name:'Left slat',shape:'box',position:[-.46,.44,0],scale:[.08,.64,.84],color:c.darkWood},
    {id:'right',name:'Right slat',shape:'box',position:[.46,.44,0],scale:[.08,.64,.84],color:c.darkWood},
    {id:'handle',name:'Crate handle',shape:'box',position:[0,.82,0],scale:[.28,.06,.12],color:c.darkWood},
  ])
}

function wheel(): ProjectDocument {
  // Local origin at the bore. Rotating the inserted group turns the wheel in place.
  return makeProp('wheel','Wheel',[
    {id:'tire',name:'Tire',shape:'tube',position:[0,0,0],scale:[.5,.2,.5],rotation:qX90,color:c.rubber},
    {id:'rim',name:'Rim',shape:'cylinder',position:[0,0,0],scale:[.38,.16,.38],rotation:qX90,color:c.metal},
    {id:'hub',name:'Hub',shape:'cylinder',position:[0,0,0],scale:[.16,.22,.16],rotation:qX90,color:c.gold},
  ], {name:'Axle socket',role:'mount',fit:'axle',spanM:.1,position:[0,0,0],rotation:qX90})
}

/** Build a fresh editable project document for one built-in catalog id. */
export function buildPropSource(id: string): ProjectDocument {
  let document: ProjectDocument
  if (detailedHands.some(hand=>hand.id===id)) return detailedHand(id)
  switch (id) {
    case 'stool': document = stool(); break
    case 'crate': document = crate(); break
    case 'wheel': document = wheel(); break
    default:
      if (b3BuiltInProps.some(entry => entry.id === id)) document = buildB3Prop(id)
      else if (c4BuiltInProps.some(entry => entry.id === id)) document = buildC4Prop(id)
      else if (d3BuiltInProps.some(entry => entry.id === id)) document = buildD3Prop(id)
      else throw new Error(`Unknown built-in prop: ${id}`)
  }
  return document
}

export function buildProp(id: string): ProjectDocument {
  return rigBuiltInProp(id, buildPropSource(id))
}
