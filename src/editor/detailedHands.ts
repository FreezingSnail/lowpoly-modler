/**
 * User-approved extraction from railgun test.lowpoly, Manta / mock-hands.
 * Both ancestors and hand-R / hand-L were identity transforms. Only their
 * hand descendants are included. Native units, face colors and poses remain.
 */
import source from './detailedHands.json'
import { createGroup, createIdentityTransform, assertValidProjectDocument } from './document'
import { makeProp, makeEntry } from './propCatalogAssets'
import { annotatePalettePart } from './propPalette'
import { reparentNode, setNodePivot } from './rigEdits'

export const detailedHands = [
  makeEntry('detailed-right-grip','Detailed right grip','Hands',['right','hand','manta','medusa','glove'],'M20 29L34 15H60L77 29V48L59 67H34Z'),
  makeEntry('detailed-left-support','Detailed left support','Hands',['left','hand','manta','medusa','glove'],'M12 34L50 19L85 27L72 48L45 64L25 58Z'),
].map(entry=>({...entry,source:'user-approved' as const,permission:'user-approved' as const}))

export function detailedHand(id:string) {
  const right = id === detailedHands[0].id
  const side = right ? 'R' : 'L'
  const data = structuredClone(source[side])
  const root = 'group-prop-'+id
  const parent = (old:string) => old === 'hand-'+side ? root : old
  let doc = makeProp(id,detailedHands[right?0:1].name,[],{
    name:'Grip contact',role:'mount',fit:'grip',spanM:.04,
    position:right?[0,-.103,-.351]:[.01,-.104,.124],
    rotation:right?[0,0,Math.SQRT1_2,Math.SQRT1_2]:[0,Math.SQRT1_2,0,Math.SQRT1_2],
  })
  doc.groups.push(...data.groups.map(g=>({...g,parentGroupId:parent(g.parentGroupId)})))
  const extracted: unknown = {...doc,parts:data.parts.map(p=>({...p,parentGroupId:parent(p.parentGroupId)}))}
  assertValidProjectDocument(extracted)
  doc.parts = extracted.parts.map(annotatePalettePart)
  // The first eight vertices are the proximal ring of each unjointed digit.
  for (const part of doc.parts) {
    if (part.parentGroupId!==root || !['Index','Middle','Ring','Little','Thumb'].includes(part.name)) continue
    const position = {...part.position}
    for (const v of part.mesh.vertices.slice(0,8)) {
      for (const axis of ['x','y','z'] as const) position[axis]+=v.position[axis]/8
    }
    const joint = createGroup({id:part.id+'-base',name:part.name+' base',parentGroupId:root,
      transform:{...createIdentityTransform(),position}})
    doc.groups.push(joint)
    doc = reparentNode(doc,part.id,joint.id)
  }
  return setNodePivot(doc,root,right?{x:-.031,y:-.125,z:-.44}:{x:.07,y:-.16,z:.074})
}
