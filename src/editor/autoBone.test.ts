import { expect, it } from 'vitest'
import { createGroup, createPart, createProject } from './document'
import { createBoxMesh } from './primitives'
import { resizePins, testBend, bodyFit, curvedChain, bonePlan, rigBody, straightChain } from './autoBone'
import { EditorSession } from './session'
import { computeNodesBounds } from './groupNodes'

const ids = ['a','b','c','d']
const doc = createProject({parts:ids.map((id,i)=>{
  const part = createPart({id,name:id,mesh:createBoxMesh({idPrefix:id})})
  part.position.x = 10+i
  return part
})})
it('fits a reversible chain and preserves every rest position in one undo step',()=>{
  const fit = bodyFit(doc,ids)
  const plan = bonePlan(fit,straightChain(fit,4,false,fit.axis))
  expect(plan.flatMap(b=>b.members)).toEqual(ids)
  expect(bonePlan(fit,straightChain(fit,4,true,fit.axis)).flatMap(b=>b.members)).toEqual([...ids].reverse())
  const session = new EditorSession(doc)
  session.apply(current=>rigBody(current,'auto-bone-test',plan))
  const rig = session.committedDocument
  expect(rig.groups).toHaveLength(5)
  expect(computeNodesBounds(rig,['auto-bone-test'])).toEqual(computeNodesBounds(doc,ids))
  expect(()=>bodyFit(rig,ids)).toThrow()
  session.undo()
  expect(session.committedDocument.groups).toHaveLength(0)
  session.redo()
  expect(session.committedDocument.groups).toHaveLength(5)
})
it('keeps a continuous mesh independent when creating bones only',()=>{
  const fit = bodyFit(doc,['a'])
  const plan = bonePlan(fit,straightChain(fit,3,false,'x')).map(b=>({...b,members:[]}))
  const result = rigBody(doc,'auto-bone-empty',plan)
  expect(result.parts).toEqual(doc.parts)
  expect(result.groups).toHaveLength(4)
})
it('fits an offset middle section at the seam',()=>{
  const bent=structuredClone(doc)
  bent.parts[1].position.y=1
  bent.parts[2].position.y=1
  const result=curvedChain(bodyFit(bent,ids),4,'x')
  expect(result.points[2].y).toBeGreaterThan(.5)
  expect(result.points[2].x).toBeCloseTo(11.5)
})
it('bends only the temporary candidate and commits at rest',()=>{
  const fit=bodyFit(doc,ids)
  const plan=bonePlan(fit,straightChain(fit,4,false,'x'))
  const preview=testBend(doc,plan,1,'x')
  expect(preview.groups[2].rotation.z).toBeGreaterThan(0)
  expect(doc.groups).toEqual([])
  expect(rigBody(doc,'auto-bone-test',plan).groups[2].rotation.z).toBe(0)
})
it('retains pinned locations in order or rejects undersized chains',()=>{
  const p=straightChain(bodyFit(doc,ids),4,false,'x')
  const pins=new Map([[0,p[0]],[2,p[2]],[3,p[3]],[4,p[4]]])
  expect(resizePins(pins,4,2)).toBeNull()
  expect([...resizePins(pins,4,3)!.values()]).toEqual([...pins.values()])
  expect(resizePins(pins,4,8)?.get(8)).toEqual(p[4])
})

import { encodeProjectArchive, decodeProjectArchive } from '../storage/projectArchive'
import { createNodeWorldMatrix } from '../scene/sceneMath'

it('bends the chosen fin with its segment and reopens the unbent assembly',()=>{
  const tail=structuredClone(doc)
  const group=createGroup({id:'tail',name:'Tail'})
  group.position.y=3
  group.rotation={x:0,y:0,z:Math.SQRT1_2,w:Math.SQRT1_2}
  tail.groups.push(group)
  const fin=createPart({id:'fin',name:'Fin',mesh:createBoxMesh({idPrefix:'fin'})})
  fin.position={x:12,y:.75,z:0}
  tail.parts.push(fin)
  for(const part of tail.parts) part.parentGroupId=group.id
  const fit=bodyFit(tail,ids)
  const plan=bonePlan(fit,straightChain(fit,4,false,fit.axis))
  plan[2].members=[...plan[2].members,'fin']
  const preview=testBend(tail,plan,2,fit.axis)
  const restored=decodeProjectArchive(encodeProjectArchive(rigBody(tail,'test-root',plan)))
  for (const part of tail.parts) {
    const before=createNodeWorldMatrix(part,tail)
    const after=createNodeWorldMatrix(restored.parts.find(p=>p.id===part.id)!,restored)
    const posed=createNodeWorldMatrix(preview.parts.find(p=>p.id===part.id)!,preview)
    before.elements.forEach((v,i)=>expect(after.elements[i]).toBeCloseTo(v,8))
    const moved=before.elements.some((v,i)=>Math.abs(v-posed.elements[i])>1e-6)
    expect(moved).toBe(['c','d','fin'].includes(part.id))
  }
})
