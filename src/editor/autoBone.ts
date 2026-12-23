import { createGroup, validateProjectDocument, type ProjectDocument, type Vec3 } from './document'
import { findNode } from './groupNodes'
import { computeWorldVertexBounds as computeNodesBounds } from '../viewport/dropToGround'
import { reparentNode } from './rigEdits'
import { planCatalogRig, type CatalogJointDefinition } from './propCatalogRigs'

export const axes = ['x','y','z'] as const
export type BoneAxis = typeof axes[number]
export function bodyFit(doc: ProjectDocument, ids: readonly string[]) {
  if (!ids.length) throw Error('Select the body parts in Scene first.')
  if (new Set(ids).size !== ids.length) throw Error('Select each part once.')
  const units = ids.map(id => {
    const node = findNode(doc,id)
    if (!node) throw Error('Select existing parts.')
    if (node.parentGroupId !== null) {
      const parent = doc.groups.find(g=>g.id===node.parentGroupId)
      if (!parent || parent.parentGroupId || parent.extras || doc.groups.some(g=>g.parentGroupId===parent.id)
        || doc.sharedRig?.controls.some(c=>c.groupId===parent.id)
        || doc.clips.some(c=>c.tracks.some(t=>t.nodeId===parent.id && t.keys.length))) {
        throw Error('Select an unrigged assembly without nested controls or keys.')
      }
    }
    if (doc.clips.some(c => c.tracks.some(t => t.nodeId === id && t.keys.length))) {
      throw Error('Choose parts without animation keys.')
    }
    const bounds = computeNodesBounds(doc,[id])
    if (!bounds) throw Error('Each part needs geometry.')
    return { id, name: node.name, ...bounds }
  })
  const bounds = computeNodesBounds(doc,ids)!
  const axis = axes.reduce((a,b) => bounds.size[b] > bounds.size[a] ? b : a)
  if (bounds.size[axis] < 1e-6) throw Error('Choose a longer body.')
  return { units, bounds, axis }
}

export function straightChain(fit: ReturnType<typeof bodyFit>, count: number, reverse: boolean, axis: BoneAxis) {
  const { bounds } = fit
  const points = Array.from({length:count+1},(_,i) => ({
    ...bounds.center, [axis]: bounds.min[axis]+bounds.size[axis]*i/count,
  }))
  return reverse ? points.reverse() : points
}

export function bonePlan(fit: ReturnType<typeof bodyFit>, points: Vec3[]) {
  const chain: CatalogJointDefinition[] = points.slice(0,-1).map((pivot,i) => ({
    id: String(i+1), name: 'Bone '+(i+1), pivot, members: [],
    ...(i ? { parent: String(i) } : {}),
  }))
  const distance = (p: Vec3, i: number) => axes.reduce((d,a) =>
    d + (p[a] - (points[i][a]+points[i+1][a])/2)**2,0)
  for (const unit of fit.units) {
    const i = chain.reduce((best,_,j) => distance(unit.center,j)<distance(unit.center,best) ? j : best,0)
    chain[i].members = [...chain[i].members, unit.id]
  }
  return chain
}

export function rigBody(doc: ProjectDocument, rootId: string, chain: CatalogJointDefinition[]) {
  const root = createGroup({id: rootId, name: 'Auto Bone'})
  const assigned = chain.flatMap(b=>b.members)
  if (assigned.length) bodyFit(doc,assigned)
  const parents = new Set(assigned.map(id=>findNode(doc,id)?.parentGroupId))
  if (parents.size>1) throw Error('Select body parts from one assembly.')
  const parent = [...parents][0]
  let result = planCatalogRig({...doc,groups:[...doc.groups,root]},chain,rootId)
  if (parent) result = reparentNode(result,rootId,parent)
  if (validateProjectDocument(result).length) throw Error('Invalid rig. Adjust the chain before applying.')
  return result
}

/** Give each part one vote per slice so dense meshes cannot bias the center. */
export function curvedChain(fit: ReturnType<typeof bodyFit>, count:number, axis:BoneAxis) {
  const sorted = [...fit.units].sort((a,b)=>a.center[axis]-b.center[axis])
  const slices: Vec3[] = []
  const tolerance = fit.bounds.size[axis]/(count*4)
  let uncertain = axes.some(a=>a!==axis && fit.bounds.size[a]>=fit.bounds.size[axis]*.85)
  for (let i=0;i<sorted.length;) {
    const start=i++
    while (i<sorted.length && sorted[i].center[axis]-sorted[start].center[axis]<tolerance) i++
    const slice=sorted.slice(start,i)
    const p={...slice[0].center}
    for (const a of axes) {
      const values=slice.map(u=>u.center[a]).sort((x,y)=>x-y)
      p[a]=(values[Math.floor((values.length-1)/2)]+values[Math.floor(values.length/2)])/2
      if (values.at(-1)!-values[0]>tolerance*2) uncertain=true
    }
    if (start && slice[0].min[axis]-sorted[start-1].max[axis]>2*tolerance) uncertain=true
    slices.push(p)
  }
  const path = [{...slices[0],[axis]:fit.bounds.min[axis]}, ...slices.map((p,i)=>{
    const q={...p}
    for (const a of axes) if (i && i<slices.length-1 && a!==axis)
      q[a]=(slices[i-1][a]+2*p[a]+slices[i+1][a])/4
    return q
  }),{...slices.at(-1)!,[axis]:fit.bounds.max[axis]}]
  const lengths=[0]
  for (let i=1;i<path.length;i++) lengths.push(lengths[i-1]+Math.hypot(...axes.map(a=>path[i][a]-path[i-1][a])))
  const points = Array.from({length:count+1},(_,i)=>{
    if (!i) return path[0]
    if (i===count) return path.at(-1)!
    const d=lengths.at(-1)!*i/count
    const j=lengths.findIndex(length=>length>=d)
    const t=(d-lengths[j-1])/(lengths[j]-lengths[j-1])
    const p={...path[j-1]}
    for (const a of axes) p[a]+=t*(path[j][a]-p[a])
    const seam=sorted.slice(1).map((u,k)=>(u.min[axis]+sorted[k].max[axis])/2)
      .find(v=>Math.abs(v-p[axis])<tolerance*.5)
    if (seam!==undefined) p[axis]=seam
    return p
  })
  return {points, uncertain}
}

export function testBend(doc:ProjectDocument, chain:CatalogJointDefinition[], index:number, axis:BoneAxis) {
  const root = 'auto-bone-preview'
  const result = rigBody(doc,root,chain)
  const joint = result.groups.find(g=>g.id===root+'-joint-'+chain[index].id)!
  const half = Math.PI/12
  joint.rotation = {x:0,y:0,z:0,w:Math.cos(half),[axis==='x'?'z':'x']:Math.sin(half)}
  return result
}

/** Keep endpoints fixed and make room for every interior pin in order. */
export function resizePins(pins: ReadonlyMap<number,Vec3>, previous:number, count:number) {
  const next = new Map<number,Vec3>()
  const inside = [...pins.keys()].filter(i=>i>0 && i<previous).sort((a,b)=>a-b)
  if (inside.length >= count) return null
  if (pins.has(0)) next.set(0,pins.get(0)!)
  let prior=0
  inside.forEach((i,k)=>{
    prior=Math.min(count-inside.length+k, Math.max(prior+1, Math.round(i*count/previous)))
    next.set(prior,pins.get(i)!)
  })
  if (pins.has(previous)) next.set(count,pins.get(previous)!)
  return next
}
