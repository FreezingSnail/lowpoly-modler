import { describe, expect, it } from 'vitest'
import { createConfiguredWheel, createConfiguredWheelSource, wheelLimits } from './configurableWheel'
import { createNodeWorldMatrix } from '../scene/sceneMath'

function originalMatrices(document: ReturnType<typeof createConfiguredWheel>) {
  return [...document.groups, ...document.parts].map(node =>
    [node.id, createNodeWorldMatrix(node, document).elements.map(value => Number(value.toFixed(8)))])
}

describe('configured wheel native rig', () => {
  it.each([
    { diameter: wheelLimits.diameter.min, width: wheelLimits.width.min, spokes: wheelLimits.spokes.min },
    { diameter: wheelLimits.diameter.max, width: wheelLimits.width.max, spokes: wheelLimits.spokes.max },
  ])('keeps every spoke centered and retains its authored rest matrix at bounds %#', options => {
    const rigged = createConfiguredWheel(options)
    const source = createConfiguredWheelSource(options)
    const sourceIds = new Set([...source.groups, ...source.parts].map(node => node.id))
    for (const [id, matrix] of originalMatrices(rigged).filter(([nodeId]) => sourceIds.has(nodeId as string))) {
      const expected = originalMatrices(source).find(([nodeId]) => nodeId === id)?.[1]
      expect(matrix).toEqual(expected)
    }
    expect(rigged.groups.some(group => group.name === 'Wheel')).toBe(true)
    expect(rigged.parts.filter(part => part.id.startsWith('wheel-spoke-'))).toHaveLength(options.spokes)
  })
})
