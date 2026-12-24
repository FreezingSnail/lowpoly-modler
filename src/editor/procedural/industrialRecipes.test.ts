import { describe, expect, it } from 'vitest'
import type {
  ArmorChildPlacement,
  ArmorSupportFacet,
  ArmorSupportSnapshot,
  ArmorVec3,
} from './curvedArmorBinding'
import {
  IndustrialRecipeError,
  bakeIndustrialRecipe,
  cloneIndustrialRecipeRecord,
  detachIndustrialChild,
  industrialRecipeSignature,
  planIndustrialBundle,
  planIndustrialRecipe,
  planIndustrialRegeneration,
  preflightIndustrialRegeneration,
  validateIndustrialRecipeRecord,
  type IndustrialRecipeParams,
  type IndustrialRecipeRecord,
  type PlanIndustrialRecipeInput,
} from './industrialRecipes'

/* ---------------- fixtures ---------------- */

/** Faceted Y-axis cylinder (G4 convention), outward winding. */
function cylinderSupport(
  radius = 2,
  halfHeight = 1,
  supportId = 'hull',
  centre: { x: number; z: number } = { x: 0, z: 0 },
): ArmorSupportSnapshot {
  const segments = 12
  const facets: ArmorSupportFacet[] = []
  for (let s = 0; s < segments; s += 1) {
    const a0 = (2 * Math.PI * s) / segments
    const a1 = (2 * Math.PI * (s + 1)) / segments
    const at = (a: number, y: number): ArmorVec3 => ({
      x: centre.x + Math.cos(a) * radius,
      y,
      z: centre.z + Math.sin(a) * radius,
    })
    facets.push({
      faceId: `cyl-face-${s}`,
      vertexIds: [
        `cyl-s${s}-v0`,
        `cyl-s${s}-v1`,
        `cyl-s${s}-v2`,
        `cyl-s${s}-v3`,
      ],
      positions: [
        at(a0, -halfHeight),
        at(a0, halfHeight),
        at(a1, halfHeight),
        at(a1, -halfHeight),
      ],
    })
  }
  return { supportId, facets }
}

/** Planar +Y quad facet; u runs p0->p1 (+z), v runs p0->p3 (+x). */
function faceFacet(
  xScale = 1,
  idPrefix = 'face',
  faceId = 'face-main',
  xOffset = 0,
): ArmorSupportFacet {
  const raw: Array<[number, number]> = [
    [-2, -2],
    [-2, 2],
    [2, 2],
    [2, -2],
  ]
  return {
    faceId,
    vertexIds: raw.map((_, i) => `${idPrefix}-v${i}`),
    positions: raw.map(([x, z]) => ({ x: x * xScale + xOffset, y: 0, z })),
  }
}

function faceSupport(xScale = 1): ArmorSupportSnapshot {
  return { supportId: 'plate', facets: [faceFacet(xScale)] }
}

function ribParams(over: Partial<IndustrialRecipeParams> = {}): IndustrialRecipeParams {
  return {
    idPrefix: 'ribs',
    surface: {
      kind: 'cylinder',
      centre: { x: 0, z: 0 },
      startTheta: 0,
      endTheta: 1.5,
      axialStart: 0.25,
      axialEnd: 0.75,
    },
    rows: 2,
    cols: 4,
    seed: 7,
    clearance: 0.2,
    ...over,
  }
}

function planRibs(over: Partial<PlanIndustrialRecipeInput> = {}) {
  return planIndustrialRecipe({
    id: 'rib-recipe',
    preset: 'ribbing',
    supportId: 'hull',
    params: ribParams(),
    supports: [cylinderSupport()],
    ...over,
  })
}

function placementByChildId(
  placements: readonly ArmorChildPlacement[],
  childId: string,
): ArmorChildPlacement {
  const found = placements.find((p) => p.childId === childId)
  if (found === undefined) throw new Error(`missing placement ${childId}`)
  return found
}

function dot(a: ArmorVec3, b: ArmorVec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

function sub(a: ArmorVec3, b: ArmorVec3): ArmorVec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}

/* ---------------- surface presets ---------------- */

describe('industrialRecipes: ribbing on a cylinder', () => {
  it('generates stable lattice ids with the declared signed clearance', () => {
    const plan = planRibs()
    expect(plan.placements).toHaveLength(8)
    expect(plan.record.ownedChildIds).toEqual([
      'ribs-r0c0', 'ribs-r0c1', 'ribs-r0c2', 'ribs-r0c3',
      'ribs-r1c0', 'ribs-r1c1', 'ribs-r1c2', 'ribs-r1c3',
    ])
    expect(plan.totals).toEqual({ children: 8, bindings: 8, excluded: 0 })
    for (const placement of plan.placements) {
      expect(placement.clearance).toBeCloseTo(0.2, 9)
      // Surface point sits on the faceted wall (chord, not ideal circle).
      const r = Math.hypot(placement.supportPoint.x, placement.supportPoint.z)
      expect(r).toBeGreaterThan(1.9)
      expect(r).toBeLessThanOrEqual(2.000001)
      // Identity affines: world == support-local, clearance along normal.
      expect(dot(sub(placement.position, placement.worldPoint), placement.normal)).toBeCloseTo(0.2, 6)
    }
    expect(validateIndustrialRecipeRecord(plan.record)).toBeNull()
  })

  it('reproduces identical ids, transforms and signature for the same seed', () => {
    const first = planRibs()
    const again = planRibs()
    expect(again.placements).toEqual(first.placements)
    expect(again.record.signature).toBe(first.record.signature)
    expect(industrialRecipeSignature(first.record)).toBe(first.record.signature)
  })

  it('seeded jitter moves slots deterministically but never renumbers them', () => {
    const base = planRibs()
    const jittered = planRibs({
      params: ribParams({ seed: 11, jitter: { theta: 0.05, axial: 0.02 } }),
    })
    const jitteredAgain = planRibs({
      params: ribParams({ seed: 11, jitter: { theta: 0.05, axial: 0.02 } }),
    })
    expect(jittered.record.ownedChildIds).toEqual(base.record.ownedChildIds)
    expect(jittered.placements).toEqual(jitteredAgain.placements)
    expect(jittered.record.ownedSlots.map((s) => s.theta)).not.toEqual(
      base.record.ownedSlots.map((s) => s.theta),
    )
    expect(jittered.record.signature).not.toBe(base.record.signature)
  })

  it('theta-window exclusion (hatch) drops slots without renumbering survivors', () => {
    const plan = planRibs({
      exclusions: [{ kind: 'theta-window', startTheta: 0.4, endTheta: 0.6 }],
    })
    expect(plan.record.ownedChildIds).toEqual([
      'ribs-r0c0', 'ribs-r0c2', 'ribs-r0c3',
      'ribs-r1c0', 'ribs-r1c2', 'ribs-r1c3',
    ])
    expect(plan.excludedSlots).toEqual([
      { slotKey: 'r0c1', childId: 'ribs-r0c1', maskIndex: 0 },
      { slotKey: 'r1c1', childId: 'ribs-r1c1', maskIndex: 0 },
    ])
  })

  it('rejects jitter at or beyond half the slot pitch', () => {
    expect(() =>
      planRibs({ params: ribParams({ jitter: { theta: 0.25 } }) }),
    ).toThrow(expect.objectContaining({ code: 'invalid-jitter' }))
  })
})

describe('industrialRecipes: regeneration on resizing supports', () => {
  it('resize regenerates only owned children and follows the new facets', () => {
    const initial = planRibs()
    const before = JSON.stringify(initial.record)
    const regen = planIndustrialRegeneration({
      record: initial.record,
      supports: [cylinderSupport(3, 2)],
    })
    // Input record untouched by planning.
    expect(JSON.stringify(initial.record)).toBe(before)
    // Owned-only diff: nothing added/removed, everything retained+moved.
    expect(regen.diff.addedChildIds).toEqual([])
    expect(regen.diff.removedChildIds).toEqual([])
    expect(regen.diff.retainedChildIds).toEqual(initial.record.ownedChildIds)
    expect(regen.diff.movedChildIds).toHaveLength(8)
    expect(regen.record.ownedChildIds).toEqual(initial.record.ownedChildIds)
    for (const placement of regen.placements) {
      const r = Math.hypot(placement.supportPoint.x, placement.supportPoint.z)
      expect(r).toBeGreaterThan(2.85)
      expect(placement.clearance).toBeCloseTo(0.2, 9)
    }
    // Identical regeneration is a digest-stable no-op move-wise.
    const again = planIndustrialRegeneration({
      record: regen.record,
      supports: [cylinderSupport(3, 2)],
    })
    expect(again.digest).toBe(regen.digest)
    expect(again.diff.movedChildIds).toEqual([])
    expect(again.diff.addedChildIds).toEqual([])
    expect(again.diff.removedChildIds).toEqual([])
  })

  it('preflight digest agrees with the applied regeneration digest', () => {
    const initial = planRibs()
    const input = {
      record: initial.record,
      supports: [cylinderSupport(2.5, 1.5)],
      updatedParams: { cols: 5 } as Partial<IndustrialRecipeParams>,
    }
    const preflight = preflightIndustrialRegeneration(input)
    const applied = planIndustrialRegeneration(input)
    expect(preflight.ok).toBe(true)
    if (!preflight.ok) return
    expect(preflight.digest).toBe(applied.digest)
    expect(preflight.diff).toEqual(applied.diff)
  })

  it('lattice growth adds only new owned ids; shrinkage removes only owned extras', () => {
    const initial = planRibs()
    const grown = planIndustrialRegeneration({
      record: initial.record,
      supports: [cylinderSupport()],
      updatedParams: { cols: 6 },
    })
    expect(grown.diff.addedChildIds).toEqual(['ribs-r0c4', 'ribs-r0c5', 'ribs-r1c4', 'ribs-r1c5'])
    expect(grown.diff.removedChildIds).toEqual([])
    expect(grown.record.ownedChildIds).toHaveLength(12)

    const shrunk = planIndustrialRegeneration({
      record: grown.record,
      supports: [cylinderSupport()],
      updatedParams: { cols: 2 },
    })
    expect(shrunk.diff.retainedChildIds).toEqual(['ribs-r0c0', 'ribs-r0c1', 'ribs-r1c0', 'ribs-r1c1'])
    expect(shrunk.diff.removedChildIds).toHaveLength(8)
    for (const id of shrunk.diff.removedChildIds) {
      expect(grown.record.ownedChildIds).toContain(id)
    }
    expect(shrunk.record.ownedChildIds).toEqual(shrunk.diff.retainedChildIds)
  })

  it('a newly covering hatch mask excludes previously owned slots and reports them', () => {
    const initial = planRibs()
    const regen = planIndustrialRegeneration({
      record: initial.record,
      supports: [cylinderSupport()],
      updatedExclusions: [{ kind: 'theta-window', startTheta: 0.9, endTheta: 1.1 }],
    })
    expect(regen.diff.excludedChildIds).toEqual(['ribs-r0c2', 'ribs-r1c2'])
    expect(regen.diff.removedChildIds).toEqual(['ribs-r0c2', 'ribs-r1c2'])
    expect(regen.record.ownedChildIds).not.toContain('ribs-r0c2')
    expect(regen.placements.map((p) => p.childId)).not.toContain('ribs-r0c2')
  })

  it('rejects atomically when the support snapshot is missing', () => {
    const initial = planRibs()
    expect(() =>
      planIndustrialRegeneration({ record: initial.record, supports: [] }),
    ).toThrow(expect.objectContaining({ code: 'missing-support' }))
    const preflight = preflightIndustrialRegeneration({
      record: initial.record,
      supports: [],
    })
    expect(preflight).toMatchObject({ ok: false, code: 'missing-support' })
  })

  it('retargeting the cylinder centre recaptures bindings instead of reusing them silently', () => {
    const initial = planRibs()
    // Same theta/axial coordinates, different surface identity: the
    // centre moves 0 -> 0.5 and the support facets sit on the new axis.
    const moved = planIndustrialRegeneration({
      record: initial.record,
      supports: [cylinderSupport(2, 1, 'hull', { x: 0.5, z: 0 })],
      updatedParams: {
        surface: {
          kind: 'cylinder',
          centre: { x: 0.5, z: 0 },
          startTheta: 0,
          endTheta: 1.5,
          axialStart: 0.25,
          axialEnd: 0.75,
        },
      },
    })
    expect(moved.diff.addedChildIds).toEqual([])
    expect(moved.diff.removedChildIds).toEqual([])
    expect(moved.diff.retainedChildIds).toEqual(initial.record.ownedChildIds)
    // Bindings were recaptured against the new centre…
    for (const binding of moved.record.bindings ?? []) {
      expect(binding.cylinder?.centre).toEqual({ x: 0.5, z: 0 })
    }
    // …and placements resolve on the moved facets, not byte-identical
    // copies of the origin-centred plan.
    expect(moved.placements).not.toEqual(initial.placements)
    const before = placementByChildId(initial.placements, 'ribs-r0c0')
    const after = placementByChildId(moved.placements, 'ribs-r0c0')
    expect(Math.abs(after.supportPoint.x - before.supportPoint.x)).toBeGreaterThan(0.2)
    // Regenerating again at the new centre is stable (reuse resumes).
    const again = planIndustrialRegeneration({
      record: moved.record,
      supports: [cylinderSupport(2, 1, 'hull', { x: 0.5, z: 0 })],
    })
    expect(again.digest).toBe(moved.digest)
    expect(again.diff.movedChildIds).toEqual([])
  })

  it('retargeting to another face recaptures bindings onto that face', () => {
    const bothFaces: ArmorSupportSnapshot = {
      supportId: 'plate',
      facets: [faceFacet(1, 'face-a', 'face-main', 0), faceFacet(1, 'face-b', 'face-other', 10)],
    }
    const initial = planIndustrialRecipe({
      id: 'panel-recipe',
      preset: 'panel-grid',
      supportId: 'plate',
      params: {
        idPrefix: 'panels',
        surface: { kind: 'face', faceId: 'face-main' },
        rows: 2,
        cols: 3,
        seed: 3,
        clearance: 0.1,
      },
      supports: [bothFaces],
    })
    const moved = planIndustrialRegeneration({
      record: initial.record,
      supports: [bothFaces],
      updatedParams: { surface: { kind: 'face', faceId: 'face-other' } },
    })
    expect(moved.diff.retainedChildIds).toEqual(initial.record.ownedChildIds)
    expect(moved.diff.addedChildIds).toEqual([])
    expect(moved.diff.removedChildIds).toEqual([])
    for (const binding of moved.record.bindings ?? []) {
      expect(binding.anchor.faceId).toBe('face-other')
    }
    // Placements now sit on the +10-offset face, not the original one.
    expect(moved.placements).not.toEqual(initial.placements)
    for (const placement of moved.placements) {
      expect(placement.supportPoint.x).toBeGreaterThan(7)
    }
  })
})

describe('industrialRecipes: pinned override retention', () => {
  it('transports a pinned offset/twist across a support resize and clears cleanly', () => {
    const overrides = { 'ribs-r0c0': { offset: { x: 0.1, y: 0.3, z: 0 } } }
    const initial = planRibs({ overrides })
    const pinned = placementByChildId(initial.placements, 'ribs-r0c0')
    // Clearance 0.2 + pinned normal offset 0.3.
    expect(pinned.clearance).toBeCloseTo(0.5, 9)
    expect(dot(sub(pinned.position, pinned.worldPoint), pinned.tangent)).toBeCloseTo(0.1, 6)

    const resized = planIndustrialRegeneration({
      record: initial.record,
      supports: [cylinderSupport(3, 2)],
    })
    expect(resized.diff.pinnedChildIds).toContain('ribs-r0c0')
    const repinned = placementByChildId(resized.placements, 'ribs-r0c0')
    expect(repinned.clearance).toBeCloseTo(0.5, 9)
    expect(dot(sub(repinned.position, repinned.worldPoint), repinned.tangent)).toBeCloseTo(0.1, 6)
    // Unpinned siblings keep nominal clearance on the resized wall.
    expect(placementByChildId(resized.placements, 'ribs-r0c1').clearance).toBeCloseTo(0.2, 9)

    const cleared = planIndustrialRegeneration({
      record: resized.record,
      supports: [cylinderSupport(3, 2)],
      overrideChanges: { 'ribs-r0c0': null },
    })
    expect(cleared.diff.pinnedChildIds).toEqual([])
    expect(placementByChildId(cleared.placements, 'ribs-r0c0').clearance).toBeCloseTo(0.2, 9)
    expect(cleared.record.overrides).toEqual({})
  })

  it('excluding a pinned child reports a conflict instead of silently dropping it', () => {
    const initial = planRibs({
      overrides: { 'ribs-r0c1': { offset: { x: 0, y: 0.4, z: 0 } } },
    })
    const masks = [{ kind: 'theta-window', startTheta: 0.4, endTheta: 0.6 }] as const
    const dropped = planIndustrialRegeneration({
      record: initial.record,
      supports: [cylinderSupport()],
      updatedExclusions: [...masks],
    })
    expect(dropped.diff.excludedChildIds).toContain('ribs-r0c1')
    expect(
      dropped.diff.conflicts.some(
        (c) => c.childId === 'ribs-r0c1' && c.code === 'override-excluded',
      ),
    ).toBe(true)

    const kept = planIndustrialRegeneration({
      record: initial.record,
      supports: [cylinderSupport()],
      updatedExclusions: [...masks],
      keepOverriddenInExclusion: true,
    })
    expect(kept.record.ownedChildIds).toContain('ribs-r0c1')
    expect(
      kept.diff.conflicts.some(
        (c) => c.childId === 'ribs-r0c1' && c.code === 'override-retained-in-exclusion',
      ),
    ).toBe(true)
    // The retained pinned child keeps its transported clearance.
    expect(placementByChildId(kept.placements, 'ribs-r0c1').clearance).toBeCloseTo(0.6, 9)
  })

  it('honours the G4 manual-edit policy for drifted current placements', () => {
    const initial = planRibs()
    const drifted = placementByChildId(initial.placements, 'ribs-r0c0')
    const current = new Map(initial.placements.map((p) => [p.childId, p] as const))
    current.set('ribs-r0c0', {
      ...drifted,
      position: { x: drifted.position.x + 1, y: drifted.position.y, z: drifted.position.z },
    })
    expect(() =>
      planIndustrialRegeneration({
        record: initial.record,
        supports: [cylinderSupport()],
        currentChildPlacements: current,
        manualEditPolicy: 'reject',
      }),
    ).toThrow(expect.objectContaining({ code: 'manual-edit-conflict' }))

    const preserved = planIndustrialRegeneration({
      record: initial.record,
      supports: [cylinderSupport()],
      currentChildPlacements: current,
      manualEditPolicy: 'preserve',
    })
    const kept = placementByChildId(preserved.placements, 'ribs-r0c0')
    expect(kept.preservedManualEdit).toBe(true)
    expect(kept.position.x).toBeCloseTo(drifted.position.x + 1, 9)
  })
})

describe('industrialRecipes: panels, grille, bolts on a face', () => {
  function faceParams(preset: string, over: Partial<IndustrialRecipeParams> = {}): IndustrialRecipeParams {
    void preset
    return {
      idPrefix: 'panels',
      surface: { kind: 'face', faceId: 'face-main' },
      rows: 2,
      cols: 3,
      seed: 3,
      clearance: 0.1,
      ...over,
    }
  }

  it('panel-grid auto-fits dims to the cell and honours gapFraction', () => {
    const plan = planIndustrialRecipe({
      id: 'panel-recipe',
      preset: 'panel-grid',
      supportId: 'plate',
      params: faceParams('panel-grid', { gapFraction: 0.2 }),
      supports: [faceSupport()],
    })
    expect(plan.placements).toHaveLength(6)
    expect(plan.record.ownedChildIds[0]).toBe('panels-r0c0')
    // u span is the 4 m z edge: pitch 2 m, gap 0.2 -> 1.6; v pitch 4 m -> 3.2.
    const binding = plan.record.bindings?.find((b) => b.childId === 'panels-r0c0')
    expect(binding?.childScale.x).toBeCloseTo(1.6, 6)
    expect(binding?.childScale.z).toBeCloseTo(3.2, 6)
    expect(binding?.childScale.y).toBeCloseTo(0.04, 9)

    const wider = planIndustrialRecipe({
      id: 'panel-recipe',
      preset: 'panel-grid',
      supportId: 'plate',
      params: faceParams('panel-grid', { gapFraction: 0.5 }),
      supports: [faceSupport()],
    })
    const wideBinding = wider.record.bindings?.find((b) => b.childId === 'panels-r0c0')
    expect(wideBinding?.childScale.x).toBeLessThan(binding!.childScale.x)
  })

  it('panels follow a face resize with stable ids', () => {
    const initial = planIndustrialRecipe({
      id: 'panel-recipe',
      preset: 'panel-grid',
      supportId: 'plate',
      params: faceParams('panel-grid'),
      supports: [faceSupport()],
    })
    const regen = planIndustrialRegeneration({
      record: initial.record,
      supports: [faceSupport(2)],
    })
    expect(regen.diff.addedChildIds).toEqual([])
    expect(regen.diff.removedChildIds).toEqual([])
    expect(regen.diff.movedChildIds).toHaveLength(6)
    const xs = regen.placements.map((p) => p.supportPoint.x)
    expect(Math.min(...xs)).toBeLessThan(-3.9)
    for (const placement of regen.placements) {
      expect(placement.supportPoint.y).toBeCloseTo(0, 9)
    }
  })

  it('grille generates h/v bars with distinct roles and uv exclusion', () => {
    const plan = planIndustrialRecipe({
      id: 'grille-recipe',
      preset: 'grille',
      supportId: 'plate',
      params: faceParams('grille', { idPrefix: 'grille' }),
      supports: [faceSupport()],
      exclusions: [{ kind: 'uv-window', uMin: 0.45, uMax: 0.55, vMin: 0.45, vMax: 0.55 }],
    })
    const roles = new Map(plan.record.ownedSlots.map((s) => [s.slotKey, s.role]))
    expect(roles.get('h0')).toBe('grille-bar-h')
    expect(roles.get('h1')).toBe('grille-bar-h')
    expect(roles.get('v0')).toBe('grille-bar-v')
    expect(roles.get('v2')).toBe('grille-bar-v')
    expect(plan.placements).toHaveLength(4)
    // The centre uv window covers only the v1 bar centre (0.5, 0.5):
    // h-bars sit at v=0/1 and v0/v2 at u=0/1, all outside it.
    expect(roles.get('v1')).toBeUndefined()
    expect(plan.record.ownedChildIds).not.toContain('grille-v1')
    expect(plan.excludedSlots).toEqual([
      { slotKey: 'v1', childId: 'grille-v1', maskIndex: 0 },
    ])
  })

  it('changed anchor topology rejects atomically (face preset)', () => {
    const initial = planIndustrialRecipe({
      id: 'panel-recipe',
      preset: 'panel-grid',
      supportId: 'plate',
      params: faceParams('panel-grid'),
      supports: [faceSupport()],
    })
    const tampered = faceSupport()
    const facet = tampered.facets[0]
    const reordered: ArmorSupportSnapshot = {
      supportId: 'plate',
      facets: [
        {
          ...facet,
          vertexIds: [facet.vertexIds[1], facet.vertexIds[0], facet.vertexIds[2], facet.vertexIds[3]],
        },
      ],
    }
    const before = JSON.stringify(initial.record)
    expect(() =>
      planIndustrialRegeneration({ record: initial.record, supports: [reordered] }),
    ).toThrow(expect.objectContaining({ code: 'anchor-changed' }))
    expect(JSON.stringify(initial.record)).toBe(before)
    const preflight = preflightIndustrialRegeneration({
      record: initial.record,
      supports: [reordered],
    })
    expect(preflight).toMatchObject({ ok: false, code: 'anchor-changed' })
  })
})

describe('industrialRecipes: bolt arrays and radial fittings', () => {
  it('bolt-array grids on a cylinder produce bolt roles at every lattice slot', () => {
    const plan = planIndustrialRecipe({
      id: 'bolt-recipe',
      preset: 'bolt-array',
      supportId: 'hull',
      params: ribParams({ idPrefix: 'bolts', rows: 1, cols: 6, clearance: 0.05 }),
      supports: [cylinderSupport()],
    })
    expect(plan.placements).toHaveLength(6)
    expect(plan.record.ownedSlots.every((s) => s.role === 'bolt')).toBe(true)
    expect(plan.record.ownedChildIds[0]).toBe('bolts-r0c0')
  })

  it('radial-fittings use G4 seam pitch and alternate bolt roles', () => {
    const plan = planIndustrialRecipe({
      id: 'fitting-recipe',
      preset: 'radial-fittings',
      supportId: 'hull',
      params: {
        idPrefix: 'fit',
        surface: {
          kind: 'cylinder',
          centre: { x: 0, z: 0 },
          startTheta: 0,
          endTheta: 2,
          axialStart: 0.5,
          axialEnd: 0.5,
        },
        rows: 1,
        cols: 4,
        seed: 1,
        clearance: 0.1,
        ring: {
          panelAngularWidthRadians: 0.2,
          gapArc: 0.3,
          radius: 2,
          boltEvery: 3,
        },
      },
      supports: [cylinderSupport()],
    })
    // Pitch = 0.2 + 0.3/2 = 0.35; centres = start + step*pitch + 0.1.
    const thetas = plan.record.ownedSlots.map((s) => s.theta ?? Number.NaN)
    expect(thetas[0]).toBeCloseTo(0.1, 9)
    expect(thetas[1]).toBeCloseTo(0.45, 9)
    expect(thetas[2]).toBeCloseTo(0.8, 9)
    expect(thetas[3]).toBeCloseTo(1.15, 9)
    expect(plan.record.ownedSlots.map((s) => s.role)).toEqual([
      'bolt', 'fitting', 'fitting', 'bolt',
    ])
    expect(plan.record.ownedChildIds).toEqual(['fit-r0s0', 'fit-r0s1', 'fit-r0s2', 'fit-r0s3'])
  })

  it('radial-fittings hatch window excludes ring steps without renumbering', () => {
    const plan = planIndustrialRecipe({
      id: 'fitting-recipe',
      preset: 'radial-fittings',
      supportId: 'hull',
      params: {
        idPrefix: 'fit',
        surface: {
          kind: 'cylinder',
          centre: { x: 0, z: 0 },
          startTheta: 0,
          endTheta: 2,
          axialStart: 0.5,
          axialEnd: 0.5,
        },
        rows: 1,
        cols: 4,
        ring: { panelAngularWidthRadians: 0.2, gapArc: 0.3, radius: 2 },
      },
      supports: [cylinderSupport()],
      exclusions: [{ kind: 'theta-window', startTheta: 0.4, endTheta: 0.5 }],
    })
    expect(plan.record.ownedChildIds).toEqual(['fit-r0s0', 'fit-r0s2', 'fit-r0s3'])
    expect(plan.excludedSlots).toEqual([
      { slotKey: 'r0s1', childId: 'fit-r0s1', maskIndex: 0 },
    ])
  })
})

describe('industrialRecipes: budgets and validation', () => {
  it('part budget rejects before geometry (even with no supports)', () => {
    expect(() =>
      planIndustrialRecipe({
        id: 'big',
        preset: 'ribbing',
        supportId: 'hull',
        params: ribParams(),
        supports: [],
        limits: { maxChildren: 4 },
      }),
    ).toThrow(expect.objectContaining({ code: 'budget-exceeded' }))

    const initial = planRibs()
    const preflight = preflightIndustrialRegeneration({
      record: initial.record,
      supports: [cylinderSupport()],
      updatedParams: { rows: 250, cols: 250 },
    })
    expect(preflight).toMatchObject({ ok: false, code: 'budget-exceeded' })
  })

  it('validates params, surfaces, rings and records', () => {
    expect(() => planRibs({ params: ribParams({ rows: 0 }) })).toThrow(
      expect.objectContaining({ code: 'invalid-params' }),
    )
    expect(() =>
      planRibs({
        params: ribParams({
          surface: { kind: 'path', path: [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }] },
        }),
      }),
    ).toThrow(expect.objectContaining({ code: 'invalid-surface' }))
    expect(() =>
      planIndustrialRecipe({
        id: 'x',
        preset: 'radial-fittings',
        supportId: 'hull',
        params: ribParams(),
        supports: [cylinderSupport()],
      }),
    ).toThrow(expect.objectContaining({ code: 'invalid-ring' }))

    const record = planRibs().record
    expect(validateIndustrialRecipeRecord(record)).toBeNull()
    expect(validateIndustrialRecipeRecord({ ...record, version: 99 as never })).not.toBeNull()
    expect(
      validateIndustrialRecipeRecord({ ...record, ownedChildIds: [...record.ownedChildIds, 'foreign'] }),
    ).not.toBeNull()
  })

  it('JSON round-trip of the record regenerates to the identical digest', () => {
    const initial = planRibs()
    const roundTripped = JSON.parse(JSON.stringify(initial.record)) as IndustrialRecipeRecord
    expect(roundTripped.signature).toBe(initial.record.signature)
    const fromOriginal = planIndustrialRegeneration({
      record: initial.record,
      supports: [cylinderSupport(3, 2)],
    })
    const fromRoundTripped = planIndustrialRegeneration({
      record: roundTripped,
      supports: [cylinderSupport(3, 2)],
    })
    expect(fromRoundTripped.digest).toBe(fromOriginal.digest)
    expect(cloneIndustrialRecipeRecord(initial.record)).toEqual(initial.record)
  })
})

describe('industrialRecipes: bake and detach', () => {
  it('bake returns deep copies of bindings; detach preserves evaluated placement', () => {
    const plan = planRibs()
    const baked = bakeIndustrialRecipe(plan.record)
    expect(baked.bindings).toEqual(plan.record.bindings)
    baked.bindings[0].childScale.x = 999
    expect(plan.record.bindings?.[0].childScale.x).not.toBe(999)

    const placement = placementByChildId(plan.placements, 'ribs-r0c0')
    const detached = detachIndustrialChild(plan.record, 'ribs-r0c0', placement)
    expect(detached.placement).toEqual(placement)
    expect(() => detachIndustrialChild(plan.record, 'ribs-r0c0', { ...placement, bindingId: 'nope' })).toThrow(
      expect.objectContaining({ code: 'detach-mismatch' }),
    )
    expect(() => detachIndustrialChild(plan.record, 'nope', placement)).toThrow(
      expect.objectContaining({ code: 'detach-mismatch' }),
    )
  })
})

/* ---------------- service bundle ---------------- */

const BUNDLE_PATH: ArmorVec3[] = [
  { x: 0, y: 0, z: -6 },
  { x: 0.4, y: 0.6, z: -2 },
  { x: 0.8, y: 0.8, z: 2 },
  { x: 1, y: 0.4, z: 6 },
]

function bundleParams(over: Partial<Parameters<typeof planIndustrialBundle>[0]['bundle']> = {}) {
  return {
    steps: 12,
    runs: [
      { id: 'main', kind: 'pipe' as const, normalOffset: 0, bitangentOffset: 0, radius: 0.12 },
      { id: 'aux', kind: 'cable' as const, normalOffset: 0.3, bitangentOffset: 0.15, radius: 0.06 },
    ],
    clampStationsT: [0, 0.5, 1],
    ...over,
  }
}

function planBundleRecipe() {
  return planIndustrialRecipe({
    id: 'bundle-recipe',
    preset: 'service-bundle',
    supportId: 'hull',
    params: {
      idPrefix: 'svc',
      surface: { kind: 'path', path: BUNDLE_PATH },
      rows: 1,
      cols: 1,
      bundle: bundleParams(),
    },
    supports: [],
    overrides: { 'svc-clamp-0.5': { positionOffset: { x: 0, y: 0.5, z: 0 } } },
  })
}

describe('industrialRecipes: service bundle', () => {
  it('samples parallel runs, clamps and junctions deterministically', () => {
    const first = planIndustrialBundle({
      idPrefix: 'svc',
      path: BUNDLE_PATH,
      bundle: bundleParams({ maxTurnDegrees: 25, minBendRadius: 0.5 }),
    })
    const again = planIndustrialBundle({
      idPrefix: 'svc',
      path: BUNDLE_PATH,
      bundle: bundleParams({ maxTurnDegrees: 25, minBendRadius: 0.5 }),
    })
    expect(again.plan.runs.map((r) => r.points)).toEqual(first.plan.runs.map((r) => r.points))
    expect(first.plan.bendOk).toBe(true)
    expect(first.plan.runs).toHaveLength(2)
    for (const run of first.plan.runs) {
      expect(run.points).toHaveLength(13)
      expect(run.length).toBeGreaterThan(12)
    }
    // Aux run keeps its lateral offset from the centre path at every station.
    const expected = Math.hypot(0.3, 0.15)
    const centre = first.plan.centre
    first.plan.runs[1].points.forEach((point, i) => {
      expect(lengthOf(sub(point, centre[i]))).toBeCloseTo(expected, 6)
    })
    const clampIds = first.plan.children.filter((c) => c.role === 'clamp').map((c) => c.childId)
    const junctionIds = first.plan.children.filter((c) => c.role === 'junction').map((c) => c.childId)
    expect(clampIds).toEqual(['svc-clamp-0', 'svc-clamp-0.5', 'svc-clamp-1'])
    expect(junctionIds).toEqual([
      'svc-junction-main-start', 'svc-junction-main-end',
      'svc-junction-aux-start', 'svc-junction-aux-end',
    ])
    const startClamp = first.plan.children.find((c) => c.childId === 'svc-clamp-0')!
    expect(startClamp.position).toEqual(centre[0])
    const mainJunction = first.plan.children.find((c) => c.childId === 'svc-junction-main-start')!
    expect(mainJunction.position).toEqual(first.plan.runs[0].points[0])
    // Clamp spans both runs laterally.
    expect(startClamp.scale.y).toBeCloseTo(0.3 + 0.06 - (-0.12), 9)
  })

  it('bend limits reject by default and report under the report policy', () => {
    expect(() =>
      planIndustrialBundle({
        idPrefix: 'svc',
        path: BUNDLE_PATH,
        bundle: bundleParams({ minBendRadius: 50 }),
      }),
    ).toThrow(expect.objectContaining({ code: 'bend-limit-exceeded' }))

    const reported = planIndustrialBundle({
      idPrefix: 'svc',
      path: BUNDLE_PATH,
      bundle: bundleParams({ minBendRadius: 50, bendPolicy: 'report' }),
    })
    expect(reported.plan.bendOk).toBe(false)
    expect(reported.plan.violations.length).toBeGreaterThan(0)
    expect(reported.plan.violations.every((v) => v.reason === 'radius')).toBe(true)
  })

  it('station-window exclusion removes only the covered clamp station', () => {
    const { plan } = planIndustrialBundle({
      idPrefix: 'svc',
      path: BUNDLE_PATH,
      bundle: bundleParams(),
      exclusions: [{ kind: 'station-window', startT: 0.45, endT: 0.55 }],
    })
    expect(plan.children.map((c) => c.childId)).not.toContain('svc-clamp-0.5')
    expect(plan.children.map((c) => c.childId)).toContain('svc-clamp-0')
    expect(plan.children.map((c) => c.childId)).toContain('svc-clamp-1')
    expect(plan.excludedChildren).toEqual([
      { childId: 'svc-clamp-0.5', stationT: 0.5, maskIndex: 0 },
    ])
  })

  it('validates bundle params (duplicate run ids, bad stations)', () => {
    expect(() =>
      planIndustrialBundle({
        idPrefix: 'svc',
        path: BUNDLE_PATH,
        bundle: bundleParams({
          runs: [
            { id: 'dup', kind: 'pipe', normalOffset: 0, bitangentOffset: 0, radius: 0.1 },
            { id: 'dup', kind: 'cable', normalOffset: 0.2, bitangentOffset: 0, radius: 0.05 },
          ],
        }),
      }),
    ).toThrow(expect.objectContaining({ code: 'invalid-bundle' }))
    expect(() =>
      planIndustrialBundle({
        idPrefix: 'svc',
        path: BUNDLE_PATH,
        bundle: bundleParams({ clampStationsT: [0.5, 0.5] }),
      }),
    ).toThrow(expect.objectContaining({ code: 'invalid-bundle' }))
  })

  it('recipe regeneration follows a moved path with stable ids and retained pins', () => {
    const initial = planIndustrialRecipe({
      id: 'bundle-recipe',
      preset: 'service-bundle',
      supportId: 'hull',
      params: {
        idPrefix: 'svc',
        surface: { kind: 'path', path: BUNDLE_PATH },
        rows: 1,
        cols: 1,
        bundle: bundleParams(),
      },
      supports: [],
      overrides: { 'svc-clamp-0.5': { positionOffset: { x: 0, y: 0.5, z: 0 } } },
    })
    expect(initial.placements).toEqual([])
    expect(initial.bundle?.runs).toHaveLength(2)
    expect(initial.record.ownedChildIds).toContain('svc-run-main')
    const clampBefore = initial.bundle!.children.find((c) => c.childId === 'svc-clamp-0.5')!
    const frameMid = initial.bundle!.frames[6]
    expect(clampBefore.position.y - frameMid.point.y).toBeCloseTo(0.5, 9)

    const shifted = BUNDLE_PATH.map((p) => ({ ...p, x: p.x + 2 }))
    const regen = planIndustrialRegeneration({
      record: initial.record,
      supports: [],
      updatedParams: { surface: { kind: 'path', path: shifted } },
    })
    expect(regen.diff.addedChildIds).toEqual([])
    expect(regen.diff.removedChildIds).toEqual([])
    expect(regen.diff.retainedChildIds).toEqual(initial.record.ownedChildIds)
    expect(regen.diff.movedChildIds).toContain('svc-clamp-0.5')
    expect(regen.diff.pinnedChildIds).toContain('svc-clamp-0.5')
    const clampAfter = regen.bundle!.children.find((c) => c.childId === 'svc-clamp-0.5')!
    const frameAfter = regen.bundle!.frames[6]
    expect(clampAfter.position.y - frameAfter.point.y).toBeCloseTo(0.5, 9)
    expect(frameAfter.point.x).toBeCloseTo(frameMid.point.x + 2, 6)
    expect(regen.bundle!.runs[0].points[0].x).toBeCloseTo(2, 9)
  })

  it('clamp pins stay at their station when a station is inserted before them', () => {
    const initial = planBundleRecipe()
    const regen = planIndustrialRegeneration({
      record: initial.record,
      supports: [],
      updatedParams: { bundle: bundleParams({ clampStationsT: [0, 0.25, 0.5, 1] }) },
    })
    // Pin remains on the 0.5 clamp (station-stable id), 0.25 is new+unpinned.
    expect(regen.diff.addedChildIds).toContain('svc-clamp-0.25')
    expect(regen.diff.retainedChildIds).toContain('svc-clamp-0.5')
    expect(regen.diff.pinnedChildIds).toEqual(['svc-clamp-0.5'])
    const pinned = regen.bundle!.children.find((c) => c.childId === 'svc-clamp-0.5')!
    expect(pinned.stationT).toBe(0.5)
    expect(pinned.position.y - regen.bundle!.frames[6].point.y).toBeCloseTo(0.5, 9)
    const inserted = regen.bundle!.children.find((c) => c.childId === 'svc-clamp-0.25')!
    expect(inserted.position).toEqual(regen.bundle!.frames[3].point)
  })

  it('removing a pinned clamp station reports a conflict and drops the pin', () => {
    const initial = planBundleRecipe()
    const regen = planIndustrialRegeneration({
      record: initial.record,
      supports: [],
      updatedParams: { bundle: bundleParams({ clampStationsT: [0, 1] }) },
    })
    expect(regen.diff.removedChildIds).toContain('svc-clamp-0.5')
    expect(
      regen.diff.conflicts.some(
        (c) => c.childId === 'svc-clamp-0.5' && c.code === 'override-station-removed',
      ),
    ).toBe(true)
    expect(regen.record.overrides).not.toHaveProperty('svc-clamp-0.5')
    expect(regen.bundle!.children.map((c) => c.childId)).not.toContain('svc-clamp-0.5')
  })

  it('legacy rank-based clamp pins migrate by station, not by rank', () => {
    const initial = planBundleRecipe()
    // Simulate a pre-repair record: every clamp is keyed by sorted
    // rank (station 0 -> clamp-0, 0.5 -> clamp-1, 1 -> clamp-2).
    const legacyIdOf = (id: string): string =>
      ({ 'svc-clamp-0': 'svc-clamp-0', 'svc-clamp-0.5': 'svc-clamp-1', 'svc-clamp-1': 'svc-clamp-2' })[id] ?? id
    const legacy: IndustrialRecipeRecord = {
      ...initial.record,
      ownedChildIds: initial.record.ownedChildIds.map(legacyIdOf),
      ownedSlots: initial.record.ownedSlots.map((slot) => ({ ...slot, childId: legacyIdOf(slot.childId) })),
      overrides: { 'svc-clamp-1': { positionOffset: { x: 0, y: 0.5, z: 0 } } },
      bundleChildPositions: Object.fromEntries(
        Object.entries(initial.record.bundleChildPositions ?? {}).map(([id, position]) => [
          legacyIdOf(id),
          position,
        ]),
      ),
    }
    expect(validateIndustrialRecipeRecord(legacy)).toBeNull()
    const regen = planIndustrialRegeneration({
      record: legacy,
      supports: [],
      updatedParams: { bundle: bundleParams({ clampStationsT: [0, 0.25, 0.5, 1] }) },
    })
    expect(
      regen.diff.conflicts.some(
        (c) => c.childId === 'svc-clamp-0.5' && c.code === 'override-migrated-by-station',
      ),
    ).toBe(true)
    expect(regen.record.overrides).toHaveProperty('svc-clamp-0.5')
    expect(regen.record.overrides).not.toHaveProperty('svc-clamp-1')
    // The pin stayed at station 0.5; station 0.25 (now rank 1) is unpinned.
    const pinned = regen.bundle!.children.find((c) => c.childId === 'svc-clamp-0.5')!
    expect(pinned.position.y - regen.bundle!.frames[6].point.y).toBeCloseTo(0.5, 9)
    const inserted = regen.bundle!.children.find((c) => c.childId === 'svc-clamp-0.25')!
    expect(inserted.position).toEqual(regen.bundle!.frames[3].point)
  })

  it('preflight maps spline-layer rejections to stable codes, not unexpected-error', () => {
    const initial = planBundleRecipe()
    const duplicatePath: ArmorVec3[] = [
      { x: 0, y: 0, z: -6 },
      { x: 0, y: 0, z: -6 },
      { x: 1, y: 0.4, z: 6 },
    ]
    const preflight = preflightIndustrialRegeneration({
      record: initial.record,
      supports: [],
      updatedParams: { surface: { kind: 'path', path: duplicatePath } },
    })
    expect(preflight).toMatchObject({
      ok: false,
      code: 'degenerate-sweep-path',
      path: 'path',
    })
  })
})

function lengthOf(v: ArmorVec3): number {
  return Math.hypot(v.x, v.y, v.z)
}

describe('industrialRecipes: error type', () => {
  it('IndustrialRecipeError carries stable code/path/childId', () => {
    try {
      planRibs({ params: ribParams({ rows: 0 }) })
      throw new Error('unreachable')
    } catch (error) {
      expect(error).toBeInstanceOf(IndustrialRecipeError)
      const typed = error as IndustrialRecipeError
      expect(typed.code).toBe('invalid-params')
      expect(typed.path).toBe('params.rows')
    }
  })
})
