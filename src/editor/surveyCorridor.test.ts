import { beforeAll, describe, expect, it } from 'vitest'
import { assertValidProjectDocument, type PartRecord, type ProjectDocument, type Vec3 } from './document'
import { buildMeshAdjacency } from './meshAdjacency'
import { validateSeededFractureRecord } from './procedural/seededFractures'
import {
  SURVEY_CORRIDOR_PART_IDS as IDS,
  SURVEY_CORRIDOR_REVISION,
  SURVEY_CORRIDOR_STATION_FRAMES,
  SURVEY_COVER_PENETRATION_M,
  SURVEY_LAMP_SUSPECT_OFFSET_M,
  countSurveyCorridorTriangles,
  createSurveyCorridorFixture,
  measureSurveyCorridorRoute,
  measureSurveyCorridorSuspectPairs,
  planSurveyCorridorArmorRegeneration,
  qualifySurveyCorridor,
  sampleSurveyCorridorStations,
  surveyLampFrontFaceId,
  type SurveyCorridorFixture,
  type SurveyCorridorQualification,
} from './surveyCorridor'

function partOf(document: ProjectDocument, partId: string): PartRecord {
  return document.parts.find((part) => part.id === partId)!
}

function localCorners(document: ProjectDocument, partId: string, faceId: string): Vec3[] {
  const part = partOf(document, partId)
  const positions = new Map(part.mesh.vertices.map((v) => [v.id, v.position]))
  const face = part.mesh.faces.find((candidate) => candidate.id === faceId)!
  return face.vertexIds.map((id) => positions.get(id)!)
}

function expectClosedManifold(document: ProjectDocument, partId: string): void {
  const adjacency = buildMeshAdjacency(partOf(document, partId).mesh)
  for (const edge of adjacency.edges) {
    expect(edge.occurrences, `edge ${edge.vertexIds.join('-')}`).toHaveLength(2)
    const [a, b] = edge.occurrences
    expect(a!.faceId).not.toBe(b!.faceId)
    expect(a!.fromVertexId).toBe(b!.toVertexId)
    expect(a!.toVertexId).toBe(b!.fromVertexId)
  }
}

let qualification: SurveyCorridorQualification
let suspectFixture: SurveyCorridorFixture

beforeAll(() => {
  qualification = qualifySurveyCorridor()
  suspectFixture = createSurveyCorridorFixture({ variant: 'suspect' })
}, 60_000)

describe('survey corridor generator: deterministic disposable fixture', () => {
  it('reproduces byte-identical documents, routes and rigs', () => {
    const first = createSurveyCorridorFixture()
    const second = createSurveyCorridorFixture()
    expect(JSON.stringify(second.document)).toBe(JSON.stringify(first.document))
    expect(JSON.stringify(second.route)).toBe(JSON.stringify(first.route))
    expect(JSON.stringify(second.rig)).toBe(JSON.stringify(first.rig))
    assertValidProjectDocument(first.document)
    expect(first.document.id).toBe('project-survey-corridor-g8')
    expect(suspectFixture.document.id).toBe(first.document.id)
  })

  it('rejects diameters below the corridor width floor', () => {
    expect(() => createSurveyCorridorFixture({ diameter: 5 })).toThrow(/diameter/)
    expect(() => createSurveyCorridorFixture({ lampHeightM: 0 })).toThrow(/lampHeightM/)
  })

  it('scales with diameter while keeping stable armor ids', () => {
    const wide = createSurveyCorridorFixture({ diameter: 15 })
    assertValidProjectDocument(wide.document)
    expect(wide.dimensions.outerRadius).toBeCloseTo(7.5, 9)
    const wallVertex = partOf(wide.document, IDS.outerWall).mesh.vertices[0].position
    expect(Math.hypot(wallVertex.x, wallVertex.z)).toBeCloseTo(7.5, 6)
    expect(wide.registry.armorChildIds).toEqual(qualification.fixture.registry.armorChildIds)
    const wideStations = sampleSurveyCorridorStations(wide)
    const defaultStations = sampleSurveyCorridorStations(qualification.fixture)
    expect(wideStations[0].distanceToLampM).toBeGreaterThan(defaultStations[0].distanceToLampM)
  })

  it('seats suspect parts flush when repaired and sunk when suspect', () => {
    const repairedCover = partOf(qualification.fixture.document, IDS.suspectCover)
    const suspectCover = partOf(suspectFixture.document, IDS.suspectCover)
    expect(suspectCover.position.x - repairedCover.position.x)
      .toBeCloseTo(SURVEY_COVER_PENETRATION_M, 9)
    const repairedStrip = partOf(qualification.fixture.document, IDS.lampStrip)
    const suspectStrip = partOf(suspectFixture.document, IDS.lampStrip)
    const delta = Math.hypot(
      suspectStrip.position.x - repairedStrip.position.x,
      suspectStrip.position.y - repairedStrip.position.y,
      suspectStrip.position.z - repairedStrip.position.z,
    )
    expect(delta).toBeCloseTo(SURVEY_LAMP_SUSPECT_OFFSET_M, 9)
  })
})

describe('survey corridor G5 recessed instrument and open passage', () => {
  it('cuts the recess with a clear sightline and seats the detail behind the face plane', () => {
    const fixture = qualification.fixture
    const plan = fixture.recessPlan
    expect(plan.mode).toBe('recess')
    expect(plan.floorFaceId).toBe(fixture.registry.instrumentFloorFaceId)
    expect(plan.sightline.clear).toBe(true)
    expect(plan.remainingClearance).toBeCloseTo(0.7, 9)
    expect(plan.frameFaceIds).toHaveLength(4)
    expect(plan.wallFaceIds).toHaveLength(4)

    // Part-local floor: front plane z=0.5, floor at depth 0.3 -> z=0.2.
    const floorCorners = localCorners(fixture.document, IDS.instrument, plan.floorFaceId!)
    for (const corner of floorCorners) {
      expect(corner.z).toBeCloseTo(0.2, 9)
      expect(Math.abs(corner.x)).toBeCloseTo(0.32, 9)
      expect(Math.abs(corner.y)).toBeCloseTo(0.32, 9)
    }
    expectClosedManifold(fixture.document, IDS.instrument)

    // Detail back sits on the floor plane; its front is still recessed
    // behind the cabinet front plane (world z: floor -4.97, front -4.7
    // at the axis-aligned south cabinet).
    const detail = partOf(fixture.document, IDS.instrumentDetail)
    expect(detail.position.z).toBeCloseTo(-4.91, 6)
    expect(detail.position.z + 0.06).toBeLessThan(-4.7)
  })

  it('cuts an open front-to-back passage with no cap', () => {
    const fixture = qualification.fixture
    const plan = fixture.passagePlan
    expect(plan.mode).toBe('passage')
    expect(plan.sightline.clear).toBe(true)
    expect(plan.passageLength).toBeCloseTo(1, 9)
    expect(plan.tunnelFaceIds).toHaveLength(4)
    expect(fixture.registry.passageTunnelFaceIds).toEqual(plan.tunnelFaceIds)
    const faceIds = new Set(partOf(fixture.document, IDS.passage).mesh.faces.map((f) => f.id))
    for (const faceId of plan.tunnelFaceIds) expect(faceIds.has(faceId)).toBe(true)
    expectClosedManifold(fixture.document, IDS.passage)
  })
})

describe('survey corridor G7 seeded fracture span', () => {
  it('keeps one bridge at the surface, two floored mouths, clean debris and internals', () => {
    const fixture = qualification.fixture
    const plan = fixture.fracturePlan
    expect(validateSeededFractureRecord(fixture.fractureRecord)).toBeNull()

    const bridgeCorners = localCorners(fixture.document, IDS.fracture, fixture.registry.fractureBridgeFaceId)
    for (const corner of bridgeCorners) expect(corner.z).toBeCloseTo(0.5, 9)
    expect(Math.max(...bridgeCorners.map((c) => c.x)) - Math.min(...bridgeCorners.map((c) => c.x)))
      .toBeCloseTo(0.1, 9) // bridge fu 0.45..0.55 of the unit-box local width
    expect(plan.bridgeSightline.hitFaceId).toBe(plan.bridge.faceId)

    expect(plan.mouths).toHaveLength(2)
    expect(fixture.registry.fractureMouthFloorFaceIds).toEqual(plan.mouths.map((m) => m.floorFaceId))
    for (const mouth of plan.mouths) {
      expect(mouth.sightline.clear).toBe(true)
      expect(mouth.sightline.measuredDepth).toBeCloseTo(0.3, 6) // declared depth, part-local units
      const floorCorners = localCorners(fixture.document, IDS.fracture, mouth.floorFaceId)
      for (const corner of floorCorners) expect(corner.z).toBeCloseTo(0.2, 9)
    }
    expectClosedManifold(fixture.document, IDS.fracture)

    expect(plan.debris).toHaveLength(3)
    for (const debris of plan.debris) {
      expect(debris.minGap).toBeGreaterThanOrEqual(0.08)
    }
    expect(plan.internals).toHaveLength(2)
    for (const internal of plan.internals) {
      expect(internal.visibleThroughMouth).toBe(true)
    }
    expect(fixture.registry.fractureWearPartIds).toHaveLength(4)
  })
})

describe('survey corridor G4/G6 supported armor and regeneration', () => {
  it('generates the rib lattice with one hatch exclusion and signed clearance', () => {
    const fixture = qualification.fixture
    expect(fixture.armorPlan.placements).toHaveLength(26)
    expect(fixture.registry.armorChildIds).toHaveLength(26)
    expect(fixture.registry.armorExcludedChildIds).toEqual(['survey-ribs-r1c4'])
    for (const placement of fixture.armorPlan.placements) {
      // Signed clearance into the corridor from the outward-wound facets.
      expect(placement.clearance).toBeCloseTo(-0.06, 9)
      const radius = Math.hypot(placement.supportPoint.x, placement.supportPoint.z)
      expect(radius).toBeLessThanOrEqual(6.000001)
      expect(radius).toBeGreaterThan(5.9)
    }
    // Ribs are materialized document parts at the placements.
    for (const childId of fixture.registry.armorChildIds) {
      expect(fixture.document.parts.some((part) => part.id === childId)).toBe(true)
    }
  })

  it('reflows after a diameter change with stable ids and digest-stable repeats', () => {
    const regen = qualification.regeneration
    expect(regen.fromDiameter).toBe(12)
    expect(regen.toDiameter).toBe(15)
    expect(regen.addedChildIds).toEqual([])
    expect(regen.removedChildIds).toEqual([])
    expect(regen.retainedChildIds).toEqual([...regen.initialChildIds])
    expect(regen.regeneratedChildIds).toEqual(regen.initialChildIds)
    expect(regen.movedChildIds).toHaveLength(26)
    expect(regen.clearance).toBeCloseTo(-0.06, 9)
    expect(regen.meanRadiusAfter).toBeGreaterThan(regen.meanRadiusBefore + 1)
    expect(regen.g6DigestStableOnRepeat).toBe(true)
    expect(regen.g4DigestStableOnRepeat).toBe(true)
    expect(regen.g4Digest).toBe(regen.g6Digest)
  })

  it('never mutates the source record while planning regeneration', () => {
    const fixture = qualification.fixture
    const before = JSON.stringify(fixture.armorPlan.record)
    const documentBefore = JSON.stringify(fixture.document)
    planSurveyCorridorArmorRegeneration(fixture, 15)
    expect(JSON.stringify(fixture.armorPlan.record)).toBe(before)
    expect(JSON.stringify(fixture.document)).toBe(documentBefore)
  })
})

describe('survey corridor M10 route stations', () => {
  it('samples the rail rig along the corridor aimed at the lamp', () => {
    const stations = sampleSurveyCorridorStations(qualification.fixture)
    expect(stations.map((s) => s.frame)).toEqual([...SURVEY_CORRIDOR_STATION_FRAMES])
    for (let i = 1; i < stations.length; i += 1) {
      expect(stations[i].distanceToLampM).toBeLessThan(stations[i - 1].distanceToLampM)
      expect(stations[i].pathDistanceMeters!).toBeGreaterThan(stations[i - 1].pathDistanceMeters!)
      expect(distance(stations[i].eye, stations[i - 1].eye)).toBeGreaterThan(0)
    }
    for (const station of stations) {
      expect(station.target.x).toBeCloseTo(qualification.fixture.lampCentre.x, 9)
      expect(station.target.y).toBeCloseTo(qualification.fixture.lampCentre.y, 9)
      expect(station.target.z).toBeCloseTo(qualification.fixture.lampCentre.z, 9)
      expect(station.sampled.profile).toBe('rail')
    }
    expect(stations[2].eye.x).toBeCloseTo(0, 6)
    expect(stations[2].eye.z).toBeCloseTo(-3.8, 6)
  })
})

function distance(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

describe('survey corridor lamp widths at two output sizes (G2)', () => {
  it('crosses the 2 px threshold between 512 and 1280 at the far stations', () => {
    const [small, large] = qualification.route.sizes
    expect(small.size.label).toBe('512x288')
    expect(large.size.label).toBe('1280x720')

    // Measured clipped min-cross-section widths (px), stations 01..05.
    const expectedSmall = [1.366, 1.654, 2.144, 3.107, 3.708]
    const expectedLarge = [3.415, 4.135, 5.359, 7.766, 9.270]
    small.lampStations.forEach((row, index) => {
      expect(row.status).toBe('inspected')
      expect(row.widthPx).toBeCloseTo(expectedSmall[index], 2)
      if (index > 0) expect(row.widthPx!).toBeGreaterThan(small.lampStations[index - 1].widthPx!)
    })
    large.lampStations.forEach((row, index) => {
      expect(row.status).toBe('inspected')
      expect(row.widthPx).toBeCloseTo(expectedLarge[index], 2)
      expect(row.belowThreshold).toBe(false)
    })
    expect(small.minVisibleLampWidthPx).toBeLessThan(2)
    expect(large.minVisibleLampWidthPx).toBeGreaterThan(2)
    expect(qualification.route.thresholdCrossings.map((c) => c.stationId))
      .toEqual(['station-01', 'station-02'])
    for (const crossing of qualification.route.thresholdCrossings) {
      expect(crossing.width512Px).toBeLessThan(2)
      expect(crossing.width1280Px).toBeGreaterThan(2)
    }
  })

  it('accounts every scheduled lamp sample as inspected, omitted or unknown', () => {
    const coverage = qualification.route.coverage
    expect(coverage.scheduledSamples).toBe(10)
    expect(coverage.inspectedSamples).toBe(10)
    expect(coverage.omittedSamples).toBe(0)
    expect(coverage.unknownSamples).toBe(0)
    expect(
      coverage.inspectedSamples + coverage.omittedSamples + coverage.unknownSamples,
    ).toBe(coverage.scheduledSamples)
    for (const size of qualification.route.sizes) {
      // G2 route-wide coverage is complete; the G3 posed coplanar scan
      // is the single named unknown (50k face-pair budget).
      expect(size.fragile.coverage.status).toBe('complete')
      expect(size.exposure.coverage.status).toBe('incomplete')
      expect(size.exposure.coverage.incompleteReasons).toHaveLength(1)
      expect(size.exposure.coverage.incompleteReasons[0]).toContain('face-pair budget exhausted')
    }
  })
})

describe('survey corridor triangle costs', () => {
  it('sums route-wide and per-part fan counts and per-station visibility', () => {
    const costs = countSurveyCorridorTriangles(qualification.fixture.document)
    expect(costs).toEqual(qualification.triangles)
    const perPartSum = Object.values(costs.perPart).reduce((sum, n) => sum + n, 0)
    expect(perPartSum).toBe(costs.total)
    expect(costs.total).toBe(844)
    expect(costs.perPart[IDS.fracture]).toBeGreaterThan(100)
    expect(costs.perPart['survey-ribs-r0c0']).toBe(12)
    for (const size of qualification.route.sizes) {
      for (const stationCost of size.stationCosts) {
        expect(
          stationCost.visibleTriangles + stationCost.unseenTriangles + stationCost.unknownTriangles,
        ).toBe(costs.total)
        expect(stationCost.unknownTriangles).toBe(0)
      }
      // Visible cost falls as the camera advances: corridor behind the
      // route leaves the frustum (unseen), never unknown.
      const costsByStation = size.stationCosts
      expect(costsByStation[0].visibleTriangles)
        .toBeGreaterThan(costsByStation[costsByStation.length - 1].visibleTriangles)
    }
  })
})

describe('survey corridor suspect pairs before/after repair (G1)', () => {
  it('classifies both suspects as penetrating defects before and intentional contacts after', () => {
    const documentBefore = JSON.stringify(suspectFixture.document)
    const report = measureSurveyCorridorSuspectPairs(suspectFixture)
    expect(JSON.stringify(suspectFixture.document)).toBe(documentBefore)
    expect(report.sourceUnchanged).toBe(true)

    expect(report.pairs).toHaveLength(2)
    for (const pair of report.pairs) {
      expect(pair.beforeClassification).toBe('penetration')
      expect(pair.beforeDefect).toBe(true)
      expect(pair.afterClassification).toBe('intentional-contact')
      expect(pair.afterDefect).toBe(false)
      expect(pair.afterGapM).toBeCloseTo(0, 9)
    }
    expect(report.beforeCoverPlacement).toBe('penetrating')
    expect(report.afterCoverPlacement).toBe('contact')
    // The qualification-level suspect run agrees.
    expect(qualification.suspect.pairs.map((p) => p.beforeClassification))
      .toEqual(['penetration', 'penetration'])
  })
})

describe('survey corridor route-wide diagnostics (G3)', () => {
  it('reports zero defect rows on the repaired corridor at both sizes', () => {
    for (const size of qualification.route.sizes) {
      const events = size.exposure.events
      expect(size.exposure.counts.defectCount).toBe(0)
      expect(events.filter((e) => e.class === 'penetration')).toHaveLength(0)
      expect(events.filter((e) => e.class === 'flipped-normal')).toHaveLength(0)
      expect(events.filter((e) => e.class === 'uv-overlap')).toHaveLength(0)
      // Candidate risks are reported, not suppressed: depth ties at
      // grazing shell angles dominate, all with defectClaim false.
      expect(size.exposure.counts.byClass['depth-tie']).toBeGreaterThan(0)
      expect(events.filter((e) => e.class === 'depth-tie' && e.defectClaim)).toHaveLength(0)
      // Every declared intentional exception surfaces as an intentional row.
      expect(size.exposure.counts.intentionalCount)
        .toBe(qualification.exceptions.length)
      expect(size.exposure.suppressedEvents).toBe(0)
    }
  })

  it('flags the far-station lamp as subpixel-light only at 512', () => {
    const [small, large] = qualification.route.sizes
    const frontFace = surveyLampFrontFaceId()
    const lampLightRows = (events: typeof small.exposure.events) => events.filter(
      (e) => e.class === 'subpixel-light' && e.faceIds.includes(frontFace),
    )
    const smallRows = lampLightRows(small.exposure.events)
    expect(smallRows.map((e) => e.shotKey).sort()).toEqual(['station-01', 'station-02'])
    expect(lampLightRows(large.exposure.events)).toHaveLength(0)
  })

  it('publishes bounded rows with no defect-from-bounds claims', () => {
    for (const size of qualification.route.sizes) {
      for (const event of size.exposure.events) {
        expect(event.key.length).toBeGreaterThan(0)
        expect(event.detail.length).toBeLessThanOrEqual(241)
        if (event.class === 'penetration') {
          // Exact-triangle proof only: G1 penetration rows carry gap 0
          // with a witness; bounds-only pairs never become findings.
          expect(event.measurements.atWorst['gapM']).toBe(0)
          expect(event.witnessPoint).not.toBeNull()
        }
      }
    }
  })
})

describe('survey corridor isolation', () => {
  it('leaves the source fixture byte-identical through qualification', () => {
    expect(qualification.sourceUnchanged).toBe(true)
    const fixture = qualification.fixture
    const before = JSON.stringify(fixture.document)
    measureSurveyCorridorRoute(fixture)
    planSurveyCorridorArmorRegeneration(fixture, 18)
    expect(JSON.stringify(fixture.document)).toBe(before)
  })

  it('keeps revision pins explicit and distinct per surface', () => {
    expect(SURVEY_CORRIDOR_REVISION).toBe(1)
    // Route measurement re-runs deterministically at the same pin.
    const again = measureSurveyCorridorRoute(qualification.fixture, {
      sizes: [qualification.route.sizes[0].size],
    })
    expect(again.sizes[0].minVisibleLampWidthPx)
      .toBe(qualification.route.sizes[0].minVisibleLampWidthPx)
    expect(again.sizes[0].exposure.cacheKey)
      .toBe(qualification.route.sizes[0].exposure.cacheKey)
  })
})
