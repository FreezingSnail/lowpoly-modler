import { describe, it, expect } from 'vitest'
import { createProject } from '../editor/document'
import { planPropInsert } from '../editor/propInsert'
import { createPropStarterDocument } from '../editor/projectTemplates'
import { computeWorldVertexBounds } from './dropToGround'
import { positionProp } from './propPlacement'

describe('prop contact', () => {
  const plan = planPropInsert(createProject(), createPropStarterDocument(), 'test')
  it('rests the lowest rotated vertex on the chosen surface', () => {
    const hit = {point:{x:3,y:2,z:-1}, normal:{x:0,y:1,z:0}}
    const placed = positionProp(plan, hit, 45, false)
    const bounds = computeWorldVertexBounds(placed.document, [plan.rootId])!
    expect(bounds.min.y).toBeCloseTo(2)
    expect(bounds.center.x).toBeCloseTo(3)
    expect(bounds.center.z).toBeCloseTo(-1)
    expect(plan.base.parts).toHaveLength(0)
    expect(plan.document.groups[0].position.x).toBe(0)
  })
  it('aligns the assembly to a vertical wall', () => {
    const placed = positionProp(plan, {point:{x:3,y:2,z:-1}, normal:{x:1,y:0,z:0}}, 90, true)
    const b = computeWorldVertexBounds(placed.document,[placed.rootId])!
    expect(b.min.x).toBeCloseTo(3)
    expect(b.size.x).toBeCloseTo(.68)
  })
})
