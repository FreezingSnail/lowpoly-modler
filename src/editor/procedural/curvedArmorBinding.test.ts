import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  validateProjectDocument,
  type CurvedArmorRecipeRecord,
  type Face,
  type PartRecord,
  type ProjectDocument,
} from '../document'
import { EditorSession } from '../session'
import { createPartViewState } from '../editability'
import { decodeProjectArchive, encodeProjectArchive } from '../../storage/projectArchive'
import {
  applyCurvedArmorReflow,
  buildCurvedArmorSupportSnapshot,
  createLiveEditorApi,
  planCurvedArmorReflowForDocument,
  preflightCurvedArmorReflowForDocument,
} from '../../scripting/liveEditorApi'
import {
  CurvedArmorError,
  affineCompose,
  affineFromPositionQuaternionScale,
  affineInvert,
  captureFaceAnchor,
  createCylinderArmorBinding,
  createFaceArmorBinding,
  cylinderSeamTheta,
  cylinderWrapSegmentCentreTheta,
  cylinderWrapSegmentChildId,
  detachCurvedArmorBinding,
  matVec3,
  orderCurvedArmorBindings,
  planCurvedArmorReflow,
  preflightCurvedArmorReflow,
  requiredCylinderWrapSegments,
  rotateVectorByQuaternion,
  transformNormal,
  transformPoint,
  unwrapAngleNear,
  validateCurvedArmorBinding,
  withCurvedArmorManualOffset,
  MAX_CURVED_ARMOR_BINDINGS_PER_REFLOW,
  type ArmorAffine,
  type ArmorSupportFacet,
  type ArmorVec3,
  type CurvedArmorBinding,
} from './curvedArmorBinding'

const v = (x: number, y: number, z: number): ArmorVec3 => ({ x, y, z })
const deg = (degrees: number): number => (degrees * Math.PI) / 180
const IDENTITY_Q = { x: 0, y: 0, z: 0, w: 1 }

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(CurvedArmorError)
    return (error as CurvedArmorError).code
  }
  throw new Error('expected CurvedArmorError')
}

function expectVecClose(actual: ArmorVec3, expected: ArmorVec3, digits = 6): void {
  expect(actual.x, 'x').toBeCloseTo(expected.x, digits)
  expect(actual.y, 'y').toBeCloseTo(expected.y, digits)
  expect(actual.z, 'z').toBeCloseTo(expected.z, digits)
}

/**
 * Faceted Y-axis cylinder (Modler convention): 8 quad side facets,
 * corners ordered [bottom_i, top_i, top_{i+1}, bottom_{i+1}] so fan
 * normals point outward.
 */
function cylinderFacets(options: {
  radiusBottom?: number
  radiusTop?: number
  yBottom?: number
  yTop?: number
  segments?: number
} = {}): ArmorSupportFacet[] {
  const rb = options.radiusBottom ?? 1
  const rt = options.radiusTop ?? 1
  const yb = options.yBottom ?? -1
  const yt = options.yTop ?? 1
  const segments = options.segments ?? 8
  const facets: ArmorSupportFacet[] = []
  for (let i = 0; i < segments; i += 1) {
    const a0 = deg((i * 360) / segments)
    const a1 = deg(((i + 1) * 360) / segments)
    const next = (i + 1) % segments
    facets.push({
      faceId: `side-${i}`,
      vertexIds: [`vb-${i}`, `vt-${i}`, `vt-${next}`, `vb-${next}`],
      positions: [
        v(rb * Math.cos(a0), yb, rb * Math.sin(a0)),
        v(rt * Math.cos(a0), yt, rt * Math.sin(a0)),
        v(rt * Math.cos(a1), yt, rt * Math.sin(a1)),
        v(rb * Math.cos(a1), yb, rb * Math.sin(a1)),
      ],
    })
  }
  return facets
}

function cylinderBinding(overrides: {
  id?: string
  childId?: string
  theta?: number
  axialNormalized?: number
  clearance?: number
  facets?: ArmorSupportFacet[]
} = {}): CurvedArmorBinding {
  return createCylinderArmorBinding({
    id: overrides.id ?? 'bind-1',
    childId: overrides.childId ?? 'armor-1',
    supportId: 'hull',
    facets: overrides.facets ?? cylinderFacets(),
    centre: { x: 0, z: 0 },
    theta: overrides.theta ?? deg(60),
    axialNormalized: overrides.axialNormalized ?? 0.5,
    clearance: overrides.clearance ?? 0.25,
  })
}

/** Planar XY triangle facet (normal +Z) used for face-anchor tests. */
function plateFacet(positions?: readonly ArmorVec3[]): ArmorSupportFacet {
  return {
    faceId: 'plate-face',
    vertexIds: ['a', 'b', 'c'],
    positions: positions ?? [v(0, 0, 0), v(2, 0, 0), v(0, 2, 0)],
  }
}

describe('G4 affine helpers', () => {
  it('composes and inverts round-trip, and transports normals by inverse transpose', () => {
    const a = affineFromPositionQuaternionScale(v(10, 0, 0), IDENTITY_Q, v(2, 1, 0.5))
    const point = v(1, 2, 3)
    expectVecClose(transformPoint(a, point), v(12, 2, 1.5))
    expectVecClose(transformPoint(affineInvert(a), transformPoint(a, point)), point, 9)
    // Cross-check compose against direct application.
    const b = affineFromPositionQuaternionScale(v(0, 5, 0), IDENTITY_Q, v(1, 1, 1))
    expectVecClose(transformPoint(affineCompose(a, b), point), transformPoint(a, transformPoint(b, point)), 9)
    // Normal (1,0,1)/sqrt2 under diag(2,1,0.5): invT = diag(0.5,1,2).
    const invSqrt2 = 1 / Math.SQRT2
    const normal = transformNormal(a, v(invSqrt2, 0, invSqrt2))
    const expectedLength = Math.hypot(0.5 * invSqrt2, 2 * invSqrt2)
    expectVecClose(
      normal,
      v((0.5 * invSqrt2) / expectedLength, 0, (2 * invSqrt2) / expectedLength),
    )
    const quarterTurnY = { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 }
    expectVecClose(rotateVectorByQuaternion(quarterTurnY, v(1, 0, 0)), v(0, 0, -1))
  })

  it('rejects singular transforms', () => {
    const singular: ArmorAffine = {
      linear: [0, 0, 0, 0, 0, 0, 0, 0, 0],
      translation: v(0, 0, 0),
    }
    expect(codeOf(() => affineInvert(singular))).toBe('singular-transform')
    expect(codeOf(() => transformNormal(singular, v(1, 0, 0)))).toBe('singular-transform')
  })
})

describe('G4 cylinder wrap binding', () => {
  it('resamples the actual facet: point, outward normal, transported tangent, signed clearance', () => {
    const binding = cylinderBinding()
    const plan = planCurvedArmorReflow({
      bindings: [binding],
      supports: [{ supportId: 'hull', facets: cylinderFacets() }],
    })
    const placement = plan.placements[0]
    expect(placement.childId).toBe('armor-1')
    expect(placement.facetId).toBe('side-1')
    // Barycentric on fan triangle [b45, t45, t90] at (theta=60deg, y=0):
    // weights (1/2, 1/6, 1/3) over the corner positions.
    const c45 = Math.SQRT1_2
    expectVecClose(
      placement.supportPoint,
      v((2 / 3) * c45, 0, (2 / 3) * c45 + 1 / 3),
    )
    // Facet normal points at the facet mid-angle 67.5 degrees.
    expectVecClose(placement.normal, v(Math.cos(deg(67.5)), 0, Math.sin(deg(67.5))))
    // Tangent runs along the 45->90 degree chord.
    const chordLength = Math.hypot(c45, 1 - c45)
    expectVecClose(placement.tangent, v(-c45 / chordLength, 0, (1 - c45) / chordLength))
    // Signed clearance: origin sits exactly clearance along the normal.
    const alongNormal =
      (placement.position.x - placement.supportPoint.x) * placement.normal.x +
      (placement.position.z - placement.supportPoint.z) * placement.normal.z
    expect(alongNormal).toBeCloseTo(0.25, 9)
    // Child basis: local +Y is the normal, local +X the tangent.
    expectVecClose(rotateVectorByQuaternion(placement.rotation, v(0, 1, 0)), placement.normal)
    expectVecClose(rotateVectorByQuaternion(placement.rotation, v(1, 0, 0)), placement.tangent)
    expect(placement.scale).toEqual({ x: 1, y: 1, z: 1 })
    expect(placement.thetaUnwrapped).toBeCloseTo(deg(60), 9)
  })

  it('unwraps angles continuously across the seam (190deg == -170deg, no tangent flip)', () => {
    const at190 = cylinderBinding({ id: 'b190', childId: 'armor-190', theta: deg(190), clearance: 0.1 })
    const atMinus170 = cylinderBinding({ id: 'bm170', childId: 'armor-m170', theta: deg(-170), clearance: 0.1 })
    const at170 = cylinderBinding({ id: 'b170', childId: 'armor-170', theta: deg(170), clearance: 0.1 })
    const plan = planCurvedArmorReflow({
      bindings: [at190, atMinus170, at170],
      supports: [{ supportId: 'hull', facets: cylinderFacets() }],
    })
    const [p190, pm170, p170] = plan.placements
    expect(p190.facetId).toBe('side-4')
    expectVecClose(pm170.supportPoint, p190.supportPoint, 9)
    expect(pm170.thetaUnwrapped).toBeCloseTo(deg(190), 9)
    // Seam-crossing facet (180 -> 225 degrees) normal at 202.5 degrees.
    expectVecClose(p190.normal, v(Math.cos(deg(202.5)), 0, Math.sin(deg(202.5))))
    // Tangents on both sides of the seam keep increasing-theta direction:
    // both lean toward -Z with positive mutual dot (no seam flip).
    expect(p190.tangent.z).toBeLessThan(-0.9)
    expect(p170.tangent.z).toBeLessThan(-0.9)
    const dot =
      p190.tangent.x * p170.tangent.x +
      p190.tangent.y * p170.tangent.y +
      p190.tangent.z * p170.tangent.z
    expect(dot).toBeGreaterThan(0.7)
    expect(unwrapAngleNear(deg(-170), deg(202.5))).toBeCloseTo(deg(190), 9)
  })

  it('follows resize and taper: normalized axial + actual facet resampling, stable child id', () => {
    const binding = cylinderBinding({ theta: deg(67.5), axialNormalized: 0.75, clearance: 0.2 })
    const resized = cylinderFacets({ radiusBottom: 2, radiusTop: 4, yBottom: -2, yTop: 2 })
    const plan = planCurvedArmorReflow({
      bindings: [binding],
      supports: [{ supportId: 'hull', facets: resized }],
    })
    const placement = plan.placements[0]
    expect(placement.childId).toBe('armor-1')
    // Fan triangle [b45, t45, t90] at normalized axial 0.75 (y=1) and
    // theta 67.5deg: barycentric (1/4, 1/4, 1/2).
    const c45 = Math.SQRT1_2
    expectVecClose(
      placement.supportPoint,
      v(0.25 * 2 * c45 + 0.25 * 4 * c45, 1, 0.25 * 2 * c45 + 0.25 * 4 * c45 + 0.5 * 4),
    )
    const alongNormal =
      (placement.position.x - placement.supportPoint.x) * placement.normal.x +
      (placement.position.y - placement.supportPoint.y) * placement.normal.y +
      (placement.position.z - placement.supportPoint.z) * placement.normal.z
    expect(alongNormal).toBeCloseTo(0.2, 9)
  })

  it('keeps support-local clearance under nonuniform support scale (inverse-transpose normal)', () => {
    const binding = cylinderBinding()
    const supportWorld = affineFromPositionQuaternionScale(v(0, 0, 0), IDENTITY_Q, v(2, 1, 0.5))
    const plan = planCurvedArmorReflow({
      bindings: [binding],
      supports: [{ supportId: 'hull', facets: cylinderFacets() }],
      supportWorldById: new Map([['hull', supportWorld]]),
    })
    const placement = plan.placements[0]
    // Local origin from the identity case, scaled componentwise.
    const c45 = Math.SQRT1_2
    const localPoint = v((2 / 3) * c45, 0, (2 / 3) * c45 + 1 / 3)
    const localNormal = v(Math.cos(deg(67.5)), 0, Math.sin(deg(67.5)))
    const localOrigin = v(
      localPoint.x + localNormal.x * 0.25,
      0,
      localPoint.z + localNormal.z * 0.25,
    )
    expectVecClose(placement.position, v(localOrigin.x * 2, 0, localOrigin.z * 0.5))
    expectVecClose(placement.worldPoint, v(localPoint.x * 2, 0, localPoint.z * 0.5))
    expect(placement.clearance).toBe(0.25)
    // World basis normal: diag(0.5, 1, 2) applied to the local normal.
    const raw = v(localNormal.x * 0.5, 0, localNormal.z * 2)
    const rawLength = Math.hypot(raw.x, raw.z)
    expectVecClose(
      rotateVectorByQuaternion(placement.rotation, v(0, 1, 0)),
      v(raw.x / rawLength, 0, raw.z / rawLength),
    )
  })

  it('expresses placements in a transformed child-parent space', () => {
    const binding = cylinderBinding()
    const supportWorld = affineFromPositionQuaternionScale(
      v(10, 0, 0),
      { x: 0, y: Math.sin(deg(15)), z: 0, w: Math.cos(deg(15)) },
      v(1, 1, 1),
    )
    const parentWorld = affineFromPositionQuaternionScale(
      v(0, 5, 2),
      { x: 0, y: Math.sin(deg(-10)), z: 0, w: Math.cos(deg(-10)) },
      v(2, 2, 2),
    )
    const plan = planCurvedArmorReflow({
      bindings: [binding],
      supports: [{ supportId: 'hull', facets: cylinderFacets() }],
      supportWorldById: new Map([['hull', supportWorld]]),
      childParentWorldByChildId: new Map([['armor-1', parentWorld]]),
    })
    const placement = plan.placements[0]
    const expectedWorld = transformPoint(supportWorld, placement.supportPoint)
    expectVecClose(placement.worldPoint, expectedWorld, 9)
    // Parent-local position is the child origin (surface point +
    // clearance along the normal, offset is zero here) expressed
    // through the inverse parent transform.
    const originLocal = v(
      placement.supportPoint.x + placement.normal.x * 0.25,
      placement.supportPoint.y + placement.normal.y * 0.25,
      placement.supportPoint.z + placement.normal.z * 0.25,
    )
    const expectedLocal = transformPoint(
      affineInvert(parentWorld),
      transformPoint(supportWorld, originLocal),
    )
    expectVecClose(placement.position, expectedLocal, 9)
    expect(Math.hypot(placement.rotation.x, placement.rotation.y, placement.rotation.z, placement.rotation.w))
      .toBeCloseTo(1, 9)
    // Uniform parent scale 2 absorbs into the child local scale.
    expectVecClose(placement.scale, v(0.5, 0.5, 0.5), 9)
    // Local +Y maps to the parent-space normal direction.
    const inverseLinear = affineInvert(parentWorld).linear
    const worldNormal = transformNormal(supportWorld, placement.normal)
    const localNormalRaw = matVec3(inverseLinear, worldNormal)
    const localLength = Math.hypot(localNormalRaw.x, localNormalRaw.y, localNormalRaw.z)
    expectVecClose(
      rotateVectorByQuaternion(placement.rotation, v(0, 1, 0)),
      v(localNormalRaw.x / localLength, localNormalRaw.y / localLength, localNormalRaw.z / localLength),
    )
  })

  it('preserves a pinned twist about the normal in the transported basis', () => {
    const binding = createFaceArmorBinding({
      id: 'bind-twist',
      childId: 'twist-armor',
      supportId: 'plate',
      facet: plateFacet(),
      point: v(0.5, 0.5, 0),
      tangentHint: v(1, 0, 0),
      clearance: 0.3,
      offset: v(0.1, 0, 0.2),
      twistDegrees: 90,
    })
    const plan = planCurvedArmorReflow({
      bindings: [binding],
      supports: [{ supportId: 'plate', facets: [plateFacet()] }],
    })
    const placement = plan.placements[0]
    // Twisted basis: X' = -Z = (0,1,0), Z' = X = (1,0,0); the offset
    // (0.1, 0, 0.2) is expressed in that twisted basis.
    expectVecClose(placement.tangent, v(0, 1, 0))
    expectVecClose(placement.bitangent, v(1, 0, 0))
    expectVecClose(placement.position, v(0.7, 0.6, 0.3))
    expectVecClose(rotateVectorByQuaternion(placement.rotation, v(0, 1, 0)), v(0, 0, 1))
  })

  it('rejects parent spaces that would need shear to represent the placement', () => {
    const binding = cylinderBinding()
    const parentWorld = affineFromPositionQuaternionScale(
      v(0, 0, 0),
      { x: 0, y: Math.sin(deg(22.5)), z: 0, w: Math.cos(deg(22.5)) },
      v(2, 1, 1),
    )
    expect(
      codeOf(() =>
        planCurvedArmorReflow({
          bindings: [binding],
          supports: [{ supportId: 'hull', facets: cylinderFacets() }],
          childParentWorldByChildId: new Map([['armor-1', parentWorld]]),
        }),
      ),
    ).toBe('nonrepresentable-shear')
  })

  it('rejects mirrored support transforms atomically', () => {
    const binding = cylinderBinding()
    const mirrored = affineFromPositionQuaternionScale(v(0, 0, 0), IDENTITY_Q, v(-1, 1, 1))
    expect(
      codeOf(() =>
        planCurvedArmorReflow({
          bindings: [binding],
          supports: [{ supportId: 'hull', facets: cylinderFacets() }],
          supportWorldById: new Map([['hull', mirrored]]),
        }),
      ),
    ).toBe('mirrored-transform')
  })
})

describe('G4 face-anchor binding', () => {
  function plateBinding(extra: { strictAnchorPositions?: boolean } = {}): CurvedArmorBinding {
    return createFaceArmorBinding({
      id: 'bind-plate',
      childId: 'plate-armor',
      supportId: 'plate',
      facet: plateFacet(),
      point: v(0.5, 0.5, 0),
      tangentHint: v(1, 0, 0),
      clearance: 0.3,
      offset: v(0.1, 0, 0.2),
      ...(extra.strictAnchorPositions === undefined
        ? {}
        : { strictAnchorPositions: extra.strictAnchorPositions }),
    })
  }

  it('captures a saved anchor and transports it onto the moved triangle', () => {
    const anchor = captureFaceAnchor('plate', plateFacet(), v(0.5, 0.5, 0))
    expect(anchor.faceId).toBe('plate-face')
    expect(anchor.vertexIds).toEqual(['a', 'b', 'c'])
    expect(anchor.barycentric[0]).toBeCloseTo(0.5, 9)
    expect(anchor.barycentric[1]).toBeCloseTo(0.25, 9)
    expect(anchor.barycentric[2]).toBeCloseTo(0.25, 9)
    expect(anchor.topologyDigest).toHaveLength(16)

    const binding = plateBinding()
    const moved = plateFacet([v(0, 0, 0), v(3, 0, 0), v(0, 1, 0)])
    const plan = planCurvedArmorReflow({
      bindings: [binding],
      supports: [{ supportId: 'plate', facets: [moved] }],
    })
    const placement = plan.placements[0]
    // Barycentric point (0.75, 0.25, 0); tangent (1,0,0), bitangent
    // tangent x normal = (0,-1,0); offset (0.1, 0, 0.2) + clearance 0.3.
    expectVecClose(placement.supportPoint, v(0.75, 0.25, 0))
    expectVecClose(placement.position, v(0.85, 0.05, 0.3))
    expectVecClose(placement.bitangent, v(0, -1, 0))
  })

  it('preserves a pinned manual offset across support movement', () => {
    const pinned = withCurvedArmorManualOffset(plateBinding(), v(0.4, 0, 0))
    const moved = plateFacet([v(0, 0, 0), v(3, 0, 0), v(0, 1, 0)])
    const plan = planCurvedArmorReflow({
      bindings: [pinned],
      supports: [{ supportId: 'plate', facets: [moved] }],
    })
    expectVecClose(plan.placements[0].position, v(1.15, 0.25, 0.3))
  })

  it('rejects flipped anchors, changed vertex ids, missing faces and strict position drift', () => {
    const binding = plateBinding()
    const flipped = plateFacet([v(0, 0, 0), v(0, 2, 0), v(2, 0, 0)])
    expect(
      codeOf(() =>
        planCurvedArmorReflow({
          bindings: [binding],
          supports: [{ supportId: 'plate', facets: [flipped] }],
        }),
      ),
    ).toBe('back-facing-hit')

    const reordered: ArmorSupportFacet = {
      faceId: 'plate-face',
      vertexIds: ['b', 'a', 'c'],
      positions: [v(2, 0, 0), v(0, 0, 0), v(0, 2, 0)],
    }
    expect(
      codeOf(() =>
        planCurvedArmorReflow({
          bindings: [binding],
          supports: [{ supportId: 'plate', facets: [reordered] }],
        }),
      ),
    ).toBe('anchor-changed')

    const otherFacet = { ...plateFacet(), faceId: 'someone-else' }
    expect(
      codeOf(() =>
        planCurvedArmorReflow({
          bindings: [binding],
          supports: [{ supportId: 'plate', facets: [otherFacet] }],
        }),
      ),
    ).toBe('missing-anchor')

    const strict = plateBinding({ strictAnchorPositions: true })
    const moved = plateFacet([v(0, 0, 0), v(3, 0, 0), v(0, 1, 0)])
    expect(
      codeOf(() =>
        planCurvedArmorReflow({
          bindings: [strict],
          supports: [{ supportId: 'plate', facets: [moved] }],
        }),
      ),
    ).toBe('anchor-changed')
  })

  it('rejects unsafe painted topology at capture and at reflow', () => {
    const unsafe: ArmorSupportFacet = { ...plateFacet(), painted: true, manifoldSafe: false }
    expect(
      codeOf(() =>
        createFaceArmorBinding({
          id: 'cap-unsafe',
          childId: 'armor-x',
          supportId: 'plate',
          facet: unsafe,
          point: v(0.5, 0.5, 0),
        }),
      ),
    ).toBe('unsafe-painted-topology')

    const binding = plateBinding()
    expect(
      codeOf(() =>
        planCurvedArmorReflow({
          bindings: [binding],
          supports: [{ supportId: 'plate', facets: [unsafe] }],
        }),
      ),
    ).toBe('unsafe-painted-topology')
  })
})

describe('G4 atomic reflow: caps, cycles, missing hits, ordering, preflight', () => {
  it('rejects a missing cylinder hit atomically and leaves inputs untouched', () => {
    const good = cylinderBinding({ id: 'good', childId: 'armor-good' })
    const lost = cylinderBinding({ id: 'lost', childId: 'armor-lost' })
    // Relocate the anchor facet's corners to the opposite side (ids
    // unchanged, so the witness passes but the query no longer lands).
    const facets = cylinderFacets().map((facet) =>
      facet.faceId !== 'side-1'
        ? facet
        : {
            ...facet,
            positions: facet.positions.map((p) => v(-p.x, p.y, -p.z)),
          },
    )
    const input = {
      bindings: [good, lost],
      supports: [{ supportId: 'hull', facets }],
    }
    const before = JSON.stringify(input)
    expect(codeOf(() => planCurvedArmorReflow(input))).toBe('missing-hit')
    expect(JSON.stringify(input)).toBe(before)
  })

  it('enforces the output cap before geometry and agrees in preflight', () => {
    const base = cylinderBinding()
    const many: CurvedArmorBinding[] = Array.from(
      { length: MAX_CURVED_ARMOR_BINDINGS_PER_REFLOW + 1 },
      (_, i) => ({
        ...(JSON.parse(JSON.stringify(base)) as CurvedArmorBinding),
        id: `bind-${i}`,
        childId: `armor-${i}`,
      }),
    )
    const input = {
      bindings: many,
      supports: [{ supportId: 'hull', facets: cylinderFacets() }],
    }
    expect(codeOf(() => planCurvedArmorReflow(input))).toBe('output-cap-exceeded')
    const preflight = preflightCurvedArmorReflow(input)
    expect(preflight.ok).toBe(false)
    if (!preflight.ok) expect(preflight.code).toBe('output-cap-exceeded')
  })

  it('orders dependencies deterministically and rejects cycles and duplicates', () => {
    const base = cylinderBinding()
    const clone = (id: string, childId: string, patch: Partial<CurvedArmorBinding>): CurvedArmorBinding => ({
      ...(JSON.parse(JSON.stringify(base)) as CurvedArmorBinding),
      id,
      childId,
      supportId: 'hull',
      ...patch,
    })
    const inner = clone('inner', 'panel-1', {})
    const outer = clone('outer', 'armor-2', { supportId: 'panel-1' })
    // Support-by-child edge alone orders inner first.
    expect(orderCurvedArmorBindings([outer, inner]).map((b) => b.id)).toEqual(['inner', 'outer'])
    const explicit = clone('explicit', 'armor-3', { dependsOnBindingIds: ['inner'] })
    expect(orderCurvedArmorBindings([explicit, inner]).map((b) => b.id)).toEqual(['inner', 'explicit'])

    const cycleA = clone('cycle-a', 'ca', { dependsOnBindingIds: ['cycle-b'] })
    const cycleB = clone('cycle-b', 'cb', { dependsOnBindingIds: ['cycle-a'] })
    expect(codeOf(() => orderCurvedArmorBindings([cycleA, cycleB]))).toBe('binding-cycle')
    const selfSupport = clone('self', 'self-child', { supportId: 'self-child' })
    expect(codeOf(() => orderCurvedArmorBindings([selfSupport]))).toBe('binding-cycle')
    const dupe = clone('inner-2', 'panel-1', {})
    expect(codeOf(() => orderCurvedArmorBindings([inner, dupe]))).toBe('duplicate-binding')
    const orphan = clone('orphan', 'oc', { dependsOnBindingIds: ['nope'] })
    expect(codeOf(() => orderCurvedArmorBindings([orphan]))).toBe('missing-dependency')
  })

  it('preflight and apply agree on digest, placements and failure code; one transaction covers all children', () => {
    const a = cylinderBinding({ id: 'pa', childId: 'armor-a', theta: deg(60) })
    const b = cylinderBinding({ id: 'pb', childId: 'armor-b', theta: deg(200) })
    const input = {
      bindings: [b, a],
      supports: [{ supportId: 'hull', facets: cylinderFacets() }],
    }
    const plan = planCurvedArmorReflow(input)
    const preflight = preflightCurvedArmorReflow(input)
    expect(preflight.ok).toBe(true)
    if (preflight.ok) {
      expect(preflight.digest).toBe(plan.digest)
      expect(preflight.placements).toEqual(plan.placements)
    }
    expect(plan.transaction.kind).toBe('curved-armor-reflow')
    expect(plan.transaction.affectedChildIds).toEqual(plan.affectedChildIds)
    expect(plan.transaction.placements).toHaveLength(2)
    expect(new Set(plan.affectedChildIds)).toEqual(new Set(['armor-a', 'armor-b']))

    const broken = preflightCurvedArmorReflow({
      bindings: [a],
      supports: [{ supportId: 'hull', facets: cylinderFacets().filter((f) => f.faceId !== 'side-1') }],
    })
    expect(broken.ok).toBe(false)
    if (!broken.ok) expect(broken.code).toBe('missing-anchor')
  })

  it('round-trips bindings through JSON (save/load) with the same digest', () => {
    const binding = cylinderBinding()
    const revived = JSON.parse(JSON.stringify(binding)) as CurvedArmorBinding
    const supports = [{ supportId: 'hull', facets: cylinderFacets() }]
    const original = planCurvedArmorReflow({ bindings: [binding], supports })
    const afterLoad = planCurvedArmorReflow({ bindings: [revived], supports })
    expect(afterLoad.digest).toBe(original.digest)
    expect(afterLoad.placements).toEqual(original.placements)
  })

  it('rejects a tampered anchor topology digest at reflow', () => {
    const binding = cylinderBinding()
    const tampered = JSON.parse(JSON.stringify(binding)) as CurvedArmorBinding
    tampered.anchor.topologyDigest = '0'.repeat(16)
    expect(
      codeOf(() =>
        planCurvedArmorReflow({
          bindings: [tampered],
          supports: [{ supportId: 'hull', facets: cylinderFacets() }],
        }),
      ),
    ).toBe('anchor-changed')
  })

  it('deep-clones cylinder params and dependencies into nextBindings', () => {
    const dep = cylinderBinding({ id: 'dep', childId: 'armor-dep', theta: deg(10) })
    const main = {
      ...cylinderBinding({ id: 'main', childId: 'armor-main', theta: deg(60) }),
      dependsOnBindingIds: ['dep'],
    }
    const plan = planCurvedArmorReflow({
      bindings: [main, dep],
      supports: [{ supportId: 'hull', facets: cylinderFacets() }],
    })
    const next = plan.nextBindings.find((binding) => binding.id === 'main')!
    expect(next.cylinder).toBeDefined()
    expect(next.cylinder).not.toBe(main.cylinder)
    expect(next.cylinder!.centre).not.toBe(main.cylinder!.centre)
    expect(next.dependsOnBindingIds).toEqual(['dep'])
    expect(next.dependsOnBindingIds).not.toBe(main.dependsOnBindingIds)
    next.cylinder!.centre.x = 99
    ;(next.dependsOnBindingIds as string[]).push('mutated')
    expect(main.cylinder!.centre.x).toBe(0)
    expect(main.dependsOnBindingIds).toEqual(['dep'])
  })

  it('validates tampered anchors and lost ownership', () => {
    const binding = cylinderBinding()
    const tampered = JSON.parse(JSON.stringify(binding)) as CurvedArmorBinding
    tampered.anchor.barycentric = [0.5, 0.5, 0.5]
    expect(validateCurvedArmorBinding(tampered)?.code).toBe('invalid-anchor')
    const orphaned = JSON.parse(JSON.stringify(binding)) as CurvedArmorBinding
    orphaned.anchor.supportId = 'someone-else'
    expect(validateCurvedArmorBinding(orphaned)?.code).toBe('anchor-changed')
  })
})

describe('G4 manual edits, detach and seam helpers', () => {
  function plateBinding(): CurvedArmorBinding {
    return createFaceArmorBinding({
      id: 'bind-plate',
      childId: 'plate-armor',
      supportId: 'plate',
      facet: plateFacet(),
      point: v(0.5, 0.5, 0),
      tangentHint: v(1, 0, 0),
      clearance: 0.3,
      offset: v(0.1, 0, 0.2),
    })
  }

  it('preserves drifted manual edits by default, rejects on request, overwrites on request', () => {
    const binding = plateBinding()
    const supports = [{ supportId: 'plate', facets: [plateFacet()] }]
    const first = planCurvedArmorReflow({ bindings: [binding], supports })
    const generated = first.placements[0]
    const drifted = {
      ...generated,
      position: v(generated.position.x + 1, generated.position.y, generated.position.z),
    }
    const current = new Map([['plate-armor', drifted]])
    const withGenerated = first.nextBindings[0]

    const preserved = planCurvedArmorReflow({
      bindings: [withGenerated],
      supports,
      currentChildPlacements: current,
    })
    expect(preserved.placements[0].position).toEqual(drifted.position)
    expect(preserved.placements[0].preservedManualEdit).toBe(true)

    expect(
      codeOf(() =>
        planCurvedArmorReflow({
          bindings: [withGenerated],
          supports,
          currentChildPlacements: current,
          manualEditPolicy: 'reject',
        }),
      ),
    ).toBe('manual-edit-conflict')

    const overwritten = planCurvedArmorReflow({
      bindings: [withGenerated],
      supports,
      currentChildPlacements: current,
      manualEditPolicy: 'overwrite',
    })
    expect(overwritten.placements[0].position).toEqual(generated.position)

    // Untouched current placements regenerate normally.
    const untouched = planCurvedArmorReflow({
      bindings: [withGenerated],
      supports,
      currentChildPlacements: new Map([['plate-armor', generated]]),
    })
    expect(untouched.placements[0].preservedManualEdit).toBeUndefined()
  })

  it('pin-then-support-move transports the pinned offset under preserve and never conflicts under reject', () => {
    const binding = plateBinding()
    const still = [{ supportId: 'plate', facets: [plateFacet()] }]
    const first = planCurvedArmorReflow({ bindings: [binding], supports: still })
    const generatedBeforePin = first.placements[0]
    const pinned = withCurvedArmorManualOffset(first.nextBindings[0], v(0.4, 0, 0))
    // Pinning drops the drift baseline and marks the awaiting reflow.
    expect(pinned.lastGeneratedPlacement).toBeUndefined()
    expect(pinned.manualPinAwaitingReflow).toBe(true)

    const moved = [{ supportId: 'plate', facets: [plateFacet([v(0, 0, 0), v(3, 0, 0), v(0, 1, 0)])] }]
    const current = new Map([['plate-armor', generatedBeforePin]])
    const preserved = planCurvedArmorReflow({
      bindings: [pinned],
      supports: moved,
      currentChildPlacements: current,
    })
    // The pin is transported onto the moved surface, not kept verbatim.
    expect(preserved.placements[0].preservedManualEdit).toBeUndefined()
    expectVecClose(preserved.placements[0].position, v(1.15, 0.25, 0.3))
    expect(preserved.nextBindings[0].manualPinAwaitingReflow).toBeUndefined()
    expect(preserved.nextBindings[0].lastGeneratedPlacement).toBeDefined()

    const rejected = planCurvedArmorReflow({
      bindings: [pinned],
      supports: moved,
      currentChildPlacements: current,
      manualEditPolicy: 'reject',
    })
    expectVecClose(rejected.placements[0].position, v(1.15, 0.25, 0.3))
  })

  it('first reflow with no baseline: current placement is unverifiable (preserve keeps, reject refuses, overwrite adopts)', () => {
    const binding = plateBinding()
    const supports = [{ supportId: 'plate', facets: [plateFacet()] }]
    const generated = planCurvedArmorReflow({ bindings: [binding], supports }).placements[0]
    const currentPlacement = {
      ...generated,
      position: v(generated.position.x + 5, generated.position.y, generated.position.z),
    }
    const current = new Map([['plate-armor', currentPlacement]])

    const preserved = planCurvedArmorReflow({
      bindings: [binding],
      supports,
      currentChildPlacements: current,
    })
    expect(preserved.placements[0].position).toEqual(currentPlacement.position)
    expect(preserved.placements[0].preservedManualEdit).toBe(true)
    // No baseline is adopted from a preserved unverifiable placement.
    expect(preserved.nextBindings[0].lastGeneratedPlacement).toBeUndefined()

    expect(
      codeOf(() =>
        planCurvedArmorReflow({
          bindings: [binding],
          supports,
          currentChildPlacements: current,
          manualEditPolicy: 'reject',
        }),
      ),
    ).toBe('manual-edit-conflict')

    const overwritten = planCurvedArmorReflow({
      bindings: [binding],
      supports,
      currentChildPlacements: current,
      manualEditPolicy: 'overwrite',
    })
    expect(overwritten.placements[0].position).toEqual(generated.position)
    expect(overwritten.nextBindings[0].lastGeneratedPlacement).toBeDefined()
  })

  it('reports the actual signed clearance including offset.y', () => {
    const binding = createFaceArmorBinding({
      id: 'bind-clear',
      childId: 'clear-armor',
      supportId: 'plate',
      facet: plateFacet(),
      point: v(0.5, 0.5, 0),
      tangentHint: v(1, 0, 0),
      clearance: 0.3,
      offset: v(0, 0.15, 0),
    })
    const plan = planCurvedArmorReflow({
      bindings: [binding],
      supports: [{ supportId: 'plate', facets: [plateFacet()] }],
    })
    expect(plan.placements[0].clearance).toBeCloseTo(0.45, 9)
    expect(plan.placements[0].position.z).toBeCloseTo(0.45, 9)
  })

  it('detaches with the evaluated placement preserved verbatim', () => {
    const binding = plateBinding()
    const plan = planCurvedArmorReflow({
      bindings: [binding],
      supports: [{ supportId: 'plate', facets: [plateFacet()] }],
    })
    const placement = plan.placements[0]
    const detached = detachCurvedArmorBinding(binding, placement)
    expect(detached.childId).toBe('plate-armor')
    expect(detached.placement).toEqual(placement)
    expect(detached.placement.position).not.toBe(placement.position)
    expect(
      codeOf(() => detachCurvedArmorBinding(binding, { ...placement, childId: 'other' })),
    ).toBe('detach-mismatch')
    expect(
      codeOf(() => detachCurvedArmorBinding(binding, { ...placement, bindingId: 'other-binding' })),
    ).toBe('detach-mismatch')
  })

  it('computes seam spacing, wrap subdivision and stable segment ids deterministically', () => {
    // Pitch = 0.5 + 0.2/2 = 0.6 rad; slot 7 centre at 7*0.6 + 0.25,
    // already past PI and kept unwrapped instead of jumping at the seam.
    const theta = cylinderSeamTheta({
      seamIndex: 7,
      seamCount: 8,
      startTheta: 0,
      panelAngularWidthRadians: 0.5,
      gapArc: 0.2,
      radius: 2,
    })
    expect(theta).toBeCloseTo(4.45, 9)
    expect(theta).toBeGreaterThan(Math.PI)

    // chordError = R(1 - cos(0.25)) at R=2 caps the segment angle at 0.5 rad.
    const chordError = 2 * (1 - Math.cos(0.25))
    const wrap = requiredCylinderWrapSegments({
      angularWidthRadians: 1.0,
      radius: 2,
      chordError,
    })
    expect(wrap.segments).toBe(2)
    expect(wrap.segmentAngleRadians).toBeCloseTo(0.5, 9)
    expect(cylinderWrapSegmentCentreTheta({ startTheta: 0, angularWidthRadians: 1.0, segments: 2, index: 0 }))
      .toBeCloseTo(0.25, 9)
    expect(cylinderWrapSegmentCentreTheta({ startTheta: 0, angularWidthRadians: 1.0, segments: 2, index: 1 }))
      .toBeCloseTo(0.75, 9)
    expect(cylinderWrapSegmentChildId('armor', 1)).toBe('armor-seg-1')
    // Segment bindings reflow with those stable ids after a resize.
    const segmentBindings = [0, 1].map((index) =>
      cylinderBinding({
        id: `seg-bind-${index}`,
        childId: cylinderWrapSegmentChildId('armor', index),
        theta: cylinderWrapSegmentCentreTheta({
          startTheta: 0,
          angularWidthRadians: 1.0,
          segments: wrap.segments,
          index,
        }),
        clearance: 0.1,
      }),
    )
    const segmentPlan = planCurvedArmorReflow({
      bindings: segmentBindings,
      supports: [{ supportId: 'hull', facets: cylinderFacets({ radiusBottom: 2, radiusTop: 2 }) }],
    })
    expect(segmentPlan.affectedChildIds).toEqual(['armor-seg-0', 'armor-seg-1'])
    expect(
      codeOf(() => requiredCylinderWrapSegments({ angularWidthRadians: 1, radius: 2, chordError: 0 })),
    ).toBe('invalid-wrap-input')
  })
})

describe('G4 app-level document integration (recipe persistence, one-batch reflow, undo/redo, save/load)', () => {
  const face = (id: string, vertexIds: string[]): Face => ({
    id,
    vertexIds,
    baseColor: [180, 180, 180, 255],
    materialId: null,
    textureId: null,
    slot: null,
    uvs: null,
  })

  /** Real document mesh matching `cylinderFacets()` ids/positions. */
  function hullMesh(): PartRecord['mesh'] {
    const vertices: Array<{ id: string; position: ArmorVec3 }> = []
    for (let i = 0; i < 8; i += 1) {
      const a = deg(i * 45)
      vertices.push({ id: `vb-${i}`, position: v(Math.cos(a), -1, Math.sin(a)) })
      vertices.push({ id: `vt-${i}`, position: v(Math.cos(a), 1, Math.sin(a)) })
    }
    const faces = Array.from({ length: 8 }, (_, i) =>
      face(`side-${i}`, [`vb-${i}`, `vt-${i}`, `vt-${(i + 1) % 8}`, `vb-${(i + 1) % 8}`]),
    )
    return { vertices, faces }
  }

  function armorDocument(): ProjectDocument {
    const binding = cylinderBinding()
    const recipe: CurvedArmorRecipeRecord = {
      kind: 'curved-armor',
      version: 1,
      params: { bindings: [binding] },
      ownership: { supportIds: ['hull'], childIds: ['armor-1'] },
      signature: '0000000000000000',
    }
    const hull = createPart({ id: 'hull', name: 'Hull', mesh: hullMesh() })
    const armor = createPart({
      id: 'armor-1',
      name: 'Armor',
      mesh: {
        vertices: [
          { id: 'av-0', position: v(0, 0, 0) },
          { id: 'av-1', position: v(1, 0, 0) },
          { id: 'av-2', position: v(1, 0, 1) },
          { id: 'av-3', position: v(0, 0, 1) },
        ],
        faces: [face('armor-face', ['av-0', 'av-1', 'av-2', 'av-3'])],
      },
    })
    return createProject({
      id: 'g4-app',
      name: 'G4 app',
      parts: [hull, armor],
      recipes: [recipe],
    })
  }

  function setup(document: ProjectDocument) {
    const session = new EditorSession(document)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })
    return { session, api }
  }

  const partOf = (document: ProjectDocument, id: string): PartRecord =>
    document.parts.find((part) => part.id === id)!

  it('document validation rejects curved-armor recipes with unknown support/child references', () => {
    const document = armorDocument()
    const tampered = JSON.parse(JSON.stringify(document)) as ProjectDocument
    const recipe = tampered.recipes?.[0]
    if (recipe?.kind !== 'curved-armor') throw new Error('missing curved-armor recipe')
    recipe.ownership.childIds = ['missing-part']
    recipe.params.bindings[0].supportId = 'missing-support'
    const issues = validateProjectDocument(tampered)
    expect(issues).toContainEqual(
      expect.objectContaining({ path: 'recipes[0].ownership.childIds[0]' }),
    )
    expect(issues).toContainEqual(
      expect.objectContaining({ path: 'recipes[0].params.bindings[0].supportId' }),
    )
  })

  it('snapshot building matches the planner facet model', () => {
    const document = armorDocument()
    const snapshot = buildCurvedArmorSupportSnapshot(document, 'hull')
    expect(snapshot.facets).toHaveLength(8)
    expect(snapshot.facets[1].vertexIds).toEqual(['vb-1', 'vt-1', 'vt-2', 'vb-2'])
    expect(snapshot.facets[1].painted).toBeUndefined()
  })

  it('bind -> taper real document -> reflow -> undo -> redo -> save/load, digests agree', () => {
    const document = armorDocument()
    expect(validateProjectDocument(document)).toEqual([])
    const { session, api } = setup(document)

    // Bind: first reflow adopts the generated placement (overwrite is
    // the explicit first-bind policy for an unverifiable current pose).
    const bindPlan = applyCurvedArmorReflow(session, { manualEditPolicy: 'overwrite' })
    const boundArmor = partOf(session.document, 'armor-1')
    const c45 = Math.SQRT1_2
    expectVecClose(boundArmor.position, v((2 / 3) * c45 + Math.cos(deg(67.5)) * 0.25, 0, (2 / 3) * c45 + 1 / 3 + Math.sin(deg(67.5)) * 0.25))
    const boundRecipe = session.document.recipes?.[0]
    expect(boundRecipe?.kind).toBe('curved-armor')
    if (boundRecipe?.kind !== 'curved-armor') throw new Error('missing curved-armor recipe')
    expect(boundRecipe.signature).toBe(bindPlan.digest)
    expect(boundRecipe.params.bindings[0].lastGeneratedPlacement).toBeDefined()

    // Preflight and (re)plan agree exactly on the bound document.
    const preflight = preflightCurvedArmorReflowForDocument(session.document)
    expect(preflight.ok).toBe(true)
    if (preflight.ok) expect(preflight.digest).toBe(bindPlan.digest)
    expect(planCurvedArmorReflowForDocument(session.document).plan.digest).toBe(bindPlan.digest)

    // Resize/taper the real support through the DSL (bottom x1.6, top x2.2).
    const tapered = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [
        { type: 'taper-part', partId: 'hull', axis: 'y', startFactor: 1.6, endFactor: 2.2 },
      ],
    })
    expect(tapered.ok).toBe(true)

    // Reflow: armor follows with the same signed clearance, stable id.
    const reflowPlan = applyCurvedArmorReflow(session)
    const reflowed = partOf(session.document, 'armor-1')
    const placement = reflowPlan.placements[0]
    expect(placement.childId).toBe('armor-1')
    const alongNormal =
      (placement.position.x - placement.supportPoint.x) * placement.normal.x +
      (placement.position.y - placement.supportPoint.y) * placement.normal.y +
      (placement.position.z - placement.supportPoint.z) * placement.normal.z
    expect(alongNormal).toBeCloseTo(0.25, 6)
    expectVecClose(reflowed.position, placement.position, 9)
    const radiusBefore = Math.hypot(boundArmor.position.x, boundArmor.position.z)
    const radiusAfter = Math.hypot(reflowed.position.x, reflowed.position.z)
    expect(radiusAfter).toBeGreaterThan(radiusBefore * 1.5)

    // One undo returns armor AND recipe baseline to the bound state;
    // redo reapplies the whole reflow batch.
    expect(session.undo()).toBe(true)
    expectVecClose(partOf(session.document, 'armor-1').position, boundArmor.position, 9)
    expect(session.redo()).toBe(true)
    expectVecClose(partOf(session.document, 'armor-1').position, reflowed.position, 9)

    // Save/load: archive round-trip keeps recipe + placements, and a
    // reflow on the reopened document reproduces the same digest.
    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    expect(validateProjectDocument(reopened)).toEqual([])
    const reopenedRecipe = reopened.recipes?.[0]
    expect(reopenedRecipe?.kind).toBe('curved-armor')
    const reopenedPlan = planCurvedArmorReflowForDocument(reopened)
    expect(reopenedPlan.plan.digest).toBe(reflowPlan.digest)
    expectVecClose(partOf(reopened, 'armor-1').position, reflowed.position, 9)
    const reopenedPreflight = preflightCurvedArmorReflowForDocument(reopened)
    expect(reopenedPreflight.ok).toBe(true)
    if (reopenedPreflight.ok) expect(reopenedPreflight.digest).toBe(reflowPlan.digest)
  })

  it('conform-part DSL carries G4 fields with mapped (non-collapsed) errors', () => {
    const plate = (reversed: boolean, id: string) =>
      createPart({
        id,
        name: id,
        mesh: {
          vertices: [
            { id: 'a', position: v(-1, -1, 0) },
            { id: 'b', position: v(1, -1, 0) },
            { id: 'c', position: v(1, 1, 0) },
            { id: 'd', position: v(-1, 1, 0) },
          ],
          faces: [
            face(
              `${id}-face`,
              reversed ? ['a', 'd', 'c', 'b'] : ['a', 'b', 'c', 'd'],
            ),
          ],
        },
      })
    const panelPart = () =>
      createPart({
        id: 'panel',
        name: 'Panel',
        mesh: {
          vertices: [{ id: 'pv-0', position: v(0, 0, 2) }],
          faces: [],
        },
      })
    const doc = (reversed: boolean) =>
      createProject({
        id: 'g4-conform',
        name: 'G4 conform',
        parts: [panelPart(), plate(reversed, 'target')],
      })
    const conform = (over: Record<string, unknown> = {}) => ({
      type: 'conform-part',
      partId: 'panel',
      targetPartId: 'target',
      axis: 'z',
      direction: -1,
      maxDistance: 5,
      ...over,
    })

    // normalOffset + frontFacing pass through validation and the pass.
    const okSetup = setup(doc(false))
    const ok = okSetup.api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [conform({ normalOffset: 0.25, frontFacingOnly: true, anchorTriangleIndex: 0 })],
    })
    expect(ok.ok).toBe(true)
    expect(partOf(okSetup.session.document, 'panel').mesh.vertices[0].position.z).toBeCloseTo(0.25, 9)

    // Back-facing target under the gate: mapped code/field, document untouched.
    const backSetup = setup(doc(true))
    const backStart = backSetup.session.document
    const back = backSetup.api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [conform({ frontFacingOnly: true })],
    })
    expect(back.ok).toBe(false)
    if (!back.ok) {
      expect(back.issues).toContainEqual(
        expect.objectContaining({ code: 'back-facing-hit', field: 'targetPartId' }),
      )
      expect(back.issues).not.toContainEqual(expect.objectContaining({ code: 'collapsed-geometry' }))
    }
    expect(backSetup.session.document).toBe(backStart)

    // Wrong anchor triangle: mapped anchor-changed on its own field.
    const anchorSetup = setup(doc(false))
    const anchored = anchorSetup.api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [conform({ anchorTriangleIndex: 1 })],
    })
    expect(anchored.ok).toBe(false)
    if (!anchored.ok) {
      expect(anchored.issues).toContainEqual(
        expect.objectContaining({ code: 'anchor-changed', field: 'anchorTriangleIndex' }),
      )
    }

    // Invalid G4 field values reject in DSL validation.
    const invalid = setup(doc(false)).api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [conform({ normalOffset: Number.NaN })],
    })
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) {
      expect(invalid.issues).toContainEqual(
        expect.objectContaining({ code: 'invalid-normal-offset', field: 'normalOffset' }),
      )
    }
  })
})

describe('G4 module hygiene', () => {
  it('imports only the shared digest and conform normal helper (no document/DOM coupling)', () => {
    const source = readFileSync(new URL('./curvedArmorBinding.ts', import.meta.url), 'utf8')
    const imports = [...source.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])
    expect(imports).toEqual(['./annularRecipe', './conformPart'])
  })
})
