import { createGroup, validateProjectDocument, type ProjectDocument, type Vec3 } from './document'
import { computeNodesBounds, findNode } from './groupNodes'
import { planCatalogRig, type CatalogJointDefinition } from './propCatalogRigs'

export const axes = ['x','y','z'] as const
export type BoneAxis = typeof axes[number]
export function bodyFit(doc: ProjectDocument, ids: readonly string[]) {
  if (!ids.length) throw Error('Select the body parts in Scene first.')
  if (new Set(ids).size !== ids.length) throw Error('Select each part once.')
  const units = ids.map(id => {
    const node = findNode(doc,id)
    if (!node || node.parentGroupId !== null) throw Error('Choose independent parts outside existing groups.')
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
  const result = planCatalogRig({...doc,groups:[...doc.groups,root]},chain,rootId)
  if (validateProjectDocument(result).length) throw Error('Invalid rig. Adjust the chain before applying.')
  return result
}
