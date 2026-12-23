import { expect, it } from 'vitest'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import { assertValidProjectDocument, createGroup, createProject } from './document'
import { detailedHand } from './detailedHands'
import source from './detailedHands.json'

it.each(['R','L'] as const)('retains the approved %s glove geometry, colors and rest pose', side => {
  const raw = source[side]
  const reference: unknown = {
    ...createProject(),
    groups: [createGroup({id:'hand-'+side,name:'Hand'}), ...raw.groups],
    parts: raw.parts,
  }
  assertValidProjectDocument(reference)
  const prop = detailedHand(side === 'R' ? 'detailed-right-grip' : 'detailed-left-support')
  expect(prop.parts).toHaveLength(side === 'R' ? 8 : 11)
  expect(prop.parts.reduce((n,p)=>n+p.mesh.vertices.length,0)).toBe(side === 'R' ? 392 : 584)
  for (const part of reference.parts) {
    const built = prop.parts.find(candidate=>candidate.id===part.id)!
    expect(built.mesh).toEqual(part.mesh)
    const matrix = createNodeWorldMatrix(built,prop)
    createNodeWorldMatrix(part,reference).elements.forEach((value,i)=>{
      expect(matrix.elements[i]).toBeCloseTo(value,9)
    })
  }
})
