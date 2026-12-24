import { describe, expect, it } from 'vitest'
import {
  MAX_RADIAL_FITTING_SLOTS,
  planRadialFittingRing,
  thetaInRadialWindow,
} from './radialAssemblyRecipe'

const BASE = {
  idPrefix: 'fit',
  count: 4,
  startTheta: 0,
  panelAngularWidthRadians: 0.2,
  gapArc: 0.3,
  radius: 2,
}

describe('planRadialFittingRing (G6)', () => {
  it('spaces slots by the G4 seam pitch (panel width + gapArc/radius)', () => {
    const plan = planRadialFittingRing(BASE)
    // Pitch = 0.2 + 0.3/2 = 0.35; centres = start + step*pitch + width/2.
    expect(plan.slots.map((s) => s.theta)).toEqual([
      expect.closeTo(0.1, 9),
      expect.closeTo(0.45, 9),
      expect.closeTo(0.8, 9),
      expect.closeTo(1.15, 9),
    ])
    expect(plan.slots.map((s) => s.childId)).toEqual([
      'fit-step-0', 'fit-step-1', 'fit-step-2', 'fit-step-3',
    ])
    expect(plan.activeSteps).toEqual([0, 1, 2, 3])
    expect(MAX_RADIAL_FITTING_SLOTS).toBe(256)
  })

  it('adds phaseDegrees to every slot without renumbering', () => {
    const plan = planRadialFittingRing({ ...BASE, phaseDegrees: 90 })
    expect(plan.slots[0].theta).toBeCloseTo(0.1 + Math.PI / 2, 9)
    expect(plan.slots.map((s) => s.step)).toEqual([0, 1, 2, 3])
  })

  it('marks hatch-window steps excluded while survivors keep their ids', () => {
    const plan = planRadialFittingRing({
      ...BASE,
      excludedThetaWindows: [{ startTheta: 0.4, endTheta: 0.5 }],
    })
    expect(plan.slots[1]).toMatchObject({ step: 1, childId: 'fit-step-1', excluded: true })
    expect(plan.activeSteps).toEqual([0, 2, 3])
    expect(plan.slots[2].childId).toBe('fit-step-2')
  })

  it('theta windows resolve continuously across the ±π seam and widen with clearance', () => {
    // Window straddling +π also matches the equivalent negative theta.
    expect(thetaInRadialWindow(-3.0, { startTheta: 3.0, endTheta: 3.4 })).toBe(true)
    expect(thetaInRadialWindow(3.2, { startTheta: 3.0, endTheta: 3.4 })).toBe(true)
    expect(thetaInRadialWindow(2.9, { startTheta: 3.0, endTheta: 3.4 })).toBe(false)
    // Clearance widens both edges.
    expect(thetaInRadialWindow(0.55, { startTheta: 0.4, endTheta: 0.5, clearanceTheta: 0.1 })).toBe(true)
    expect(thetaInRadialWindow(0.65, { startTheta: 0.4, endTheta: 0.5, clearanceTheta: 0.1 })).toBe(false)
    expect(thetaInRadialWindow(0.35, { startTheta: 0.4, endTheta: 0.5, clearanceTheta: 0.1 })).toBe(true)
  })

  it('is deterministic for identical inputs', () => {
    expect(planRadialFittingRing(BASE)).toEqual(planRadialFittingRing(BASE))
  })

  it('rejects malformed ring inputs', () => {
    expect(() => planRadialFittingRing({ ...BASE, count: 0 })).toThrow(/count/)
    expect(() => planRadialFittingRing({ ...BASE, count: 257 })).toThrow(/count/)
    expect(() => planRadialFittingRing({ ...BASE, radius: 0 })).toThrow(/radius/)
    expect(() => planRadialFittingRing({ ...BASE, panelAngularWidthRadians: 0 })).toThrow(/panelAngularWidthRadians/)
    expect(() => planRadialFittingRing({ ...BASE, gapArc: -1 })).toThrow(/gapArc/)
    expect(() => planRadialFittingRing({ ...BASE, idPrefix: '' })).toThrow(/idPrefix/)
    expect(() =>
      planRadialFittingRing({
        ...BASE,
        excludedThetaWindows: [{ startTheta: 0, endTheta: 1, clearanceTheta: -0.5 }],
      }),
    ).toThrow(/clearanceTheta/)
    expect(() =>
      planRadialFittingRing({
        ...BASE,
        excludedThetaWindows: [{ startTheta: 1, endTheta: 0.5 }],
      }),
    ).toThrow(/window/)
  })
})
