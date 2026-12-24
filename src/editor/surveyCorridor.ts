/**
 * G8 (lowpoly-modler-5pss.5.8): camera-driven modeling qualification on a
 * disposable survey corridor.
 *
 * Deterministic synthetic generator + headless qualification helpers. It
 * builds a curved (annular, plan-bent) corridor around a core, then
 * consumes the landed native seams read-only:
 *
 * - G4/G6: rib armor on the curved outer wall via
 *   `planIndustrialRecipe` (`ribbing` on a cylinder surface whose facets
 *   are the outer wall segments). The G4 cylinder contract requires
 *   outward radial facet normals, so the planner snapshot winds the wall
 *   facets outward while the document lining winds inward (visible from
 *   inside the corridor); the signed clearance is therefore negative
 *   (into the corridor) and ribs sit a declared gap off the lining.
 *   Regeneration after a diameter change reflows through G6 and,
 *   directly, through G4 `planCurvedArmorReflow`.
 * - G5: a recessed instrument cabinet (`recess`) and an open passage
 *   bulkhead (`passage` front-to-back on a closed box).
 * - G7: a seeded fracture span with one retained bridge, two cavity
 *   mouths, service internals, debris and a wear layer. The fracture
 *   is staged on its standalone panel before corridor assembly because
 *   G7 validates debris clearance against the world AABBs of every
 *   part present, and the corridor shells' AABBs envelop the bay; the
 *   assembled corridor is then re-measured route-wide with G1/G3
 *   exact-triangle tests, so staged placement never masks a contact.
 * - M10: a rail rig (path position + world aim at the lamp) sampled with
 *   `sampleCameraRig` over a Bezier route along the corridor.
 * - G1/G2/G3: posed pairs (before/after suspect repair), clipped
 *   projected lamp widths per route station at two output sizes, and
 *   route-wide diagnostic exposure rows. Bounds alone never become
 *   defects here: pair classes come from G1 exact tests, widths from
 *   G2 clipped face measurements.
 *
 * Nothing reads or mutates an artist scene: fixtures are synthetic
 * documents built in-module, measurements run with per-run caches
 * (`cache: null` where a variant shares the project id/revision, so a
 * stale snapshot can never leak across variants), and the repair path
 * operates on a structured clone. Host wiring (document recipe
 * persistence, DSL/MCP advertisement) is the 5.10/5.11 follow-up and
 * is not claimed here, per the G4–G7 precedent.
 *
 * Coordinates are metres, +Y up. The corridor bends in plan around the
 * origin (core centre): angle theta in the XZ plane, `x = r*cos`,
 * `z = r*sin`, camera radius `R-2.2` for outer radius `R = diameter/2`.
 */
import {
  assertValidProjectDocument,
  createGroup,
  createPart,
  createProject,
  type Face,
  type MaterialRecord,
  type Mesh,
  type NamedCameraRecord,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type Rgba,
  type Transform,
  type Vec3,
} from './document'
import { createPrimitivePart } from './primitives'
import type { AnimationClip } from './animationTypes'
import { createBezierPathRecord, type BezierPathRecord } from './bezierRoutes'
import {
  normalizeCameraRigRecord,
  sampleCameraRig,
  type CameraRigRecord,
  type SampledCameraRigPose,
} from './cameraRigs'
import {
  shotCameraPoseFromSample,
  type ShotCameraPose,
} from '../export/shotResolution'
import { applySupportedAperture, type SupportedAperturePlan } from './procedural/supportedApertures'
import {
  applySeededFracture,
  type SeededFracturePlan,
  type SeededFractureRecord,
} from './procedural/seededFractures'
import {
  planIndustrialRecipe,
  planIndustrialRegeneration,
  type IndustrialPlan,
} from './procedural/industrialRecipes'
import {
  planCurvedArmorReflow,
  type ArmorSupportFacet,
  type ArmorSupportSnapshot,
  type ArmorVec3,
} from './procedural/curvedArmorBinding'
import { countCinematicStaticCosts } from './cinematicFixture'
import {
  DEFAULT_THIN_STRIP_THRESHOLD_PX,
  measureFragileSurfaceDiagnostics,
  type FragileSurfaceDiagnostics,
} from '../scripting/fragileSurfaceDiagnostics'
import {
  createPosedSurfaceEvidenceCache,
  measurePosedSurfaceEvidence,
  type PosedPairRow,
  type PosedSurfaceEvidence,
} from '../scripting/posedSurfaceEvidence'
import {
  runDiagnosticsExposure,
  type DiagnosticEventRow,
  type DiagnosticsExposureResult,
} from '../scripting/diagnosticsExposure'

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

export const SURVEY_CORRIDOR_PROJECT_ID = 'project-survey-corridor-g8'
/** Revision pin carried by every diagnostics request for this fixture. */
export const SURVEY_CORRIDOR_REVISION = 1
export const SURVEY_CORRIDOR_CLIP_ID = 'survey-route-clip'
export const SURVEY_CORRIDOR_CAMERA_ID = 'survey-cam'
export const SURVEY_CORRIDOR_ROUTE_ID = 'survey-route'
export const SURVEY_CORRIDOR_RIG_ID = 'survey-rail-rig'
export const SURVEY_CORRIDOR_GROUP_ID = 'grp-survey'
export const SURVEY_CORRIDOR_ARMOR_GROUP_ID = 'grp-survey-armor'

export const SURVEY_CORRIDOR_PART_IDS = {
  outerWall: 'survey-outer-wall',
  innerWall: 'survey-inner-wall',
  floor: 'survey-floor',
  startCap: 'survey-start-cap',
  endCap: 'survey-end-cap',
  instrument: 'survey-instrument',
  instrumentDetail: 'survey-instrument-detail',
  suspectCover: 'survey-suspect-cover',
  passage: 'survey-passage-panel',
  fracture: 'survey-fracture-panel',
  lampCasing: 'survey-lamp-casing',
  lampStrip: 'survey-lamp-strip',
} as const

export type SurveyCorridorPartKey = keyof typeof SURVEY_CORRIDOR_PART_IDS

/** Lamp strip box face facing the approaching route (`+Z` local). */
export const surveyLampFrontFaceId = (): string =>
  `${SURVEY_CORRIDOR_PART_IDS.lampStrip}-face-front`
/** Instrument recess floor face (keeps the source front face id, G5). */
export const surveyInstrumentFloorFaceId = (): string =>
  `${SURVEY_CORRIDOR_PART_IDS.instrument}-face-front`

/** Two logical output sizes the qualification measures at (16:9). */
export const SURVEY_CORRIDOR_OUTPUT_SIZES = [
  { label: '512x288', width: 512, height: 288 },
  { label: '1280x720', width: 1280, height: 720 },
] as const
export type SurveyCorridorOutputSize =
  (typeof SURVEY_CORRIDOR_OUTPUT_SIZES)[number]

/** Route station frames on the 192-frame (8 s at 24 fps) route clip. */
export const SURVEY_CORRIDOR_STATION_FRAMES = [0, 48, 96, 144, 192] as const

/** Thin-strip warning threshold in pixels (geometry.md Evidence #5). */
export const SURVEY_CORRIDOR_THIN_STRIP_THRESHOLD_PX =
  DEFAULT_THIN_STRIP_THRESHOLD_PX

/** How far the suspect cover penetrates its housing (metres, suspect variant). */
export const SURVEY_COVER_PENETRATION_M = 0.1
/** How far the suspect lamp strip sinks into its casing (metres, suspect variant). */
export const SURVEY_LAMP_SUSPECT_OFFSET_M = 0.06

const WALL_HEIGHT_M = 4.2
const WALL_THETA_START_DEG = 200
const WALL_THETA_END_DEG = 340
const WALL_SEGMENTS = 14
const ROUTE_THETAS_DEG = [215, 242.5, 270, 297.5, 325] as const
const ROUTE_HEIGHT_M = 1.7
const INSTRUMENT_THETA_DEG = 270
const PASSAGE_THETA_DEG = 272
const FRACTURE_THETA_DEG = 308
const LAMP_Y_M = 2.9
const DEFAULT_DIAMETER_M = 12
const MIN_DIAMETER_M = 9
const ARMOR_CLEARANCE_M = -0.06 // signed: into the corridor (see header)
const ARMOR_SEED = 7
const FRACTURE_SEED = 20261224

/* ------------------------------------------------------------------ */
/* Small vector helpers                                                */
/* ------------------------------------------------------------------ */

const IDENTITY_QUAT: Quaternion = { x: 0, y: 0, z: 0, w: 1 }
const deg = (degrees: number): number => (degrees * Math.PI) / 180
const polar = (radius: number, thetaDeg: number, y: number): Vec3 => ({
  x: radius * Math.cos(deg(thetaDeg)),
  y,
  z: radius * Math.sin(deg(thetaDeg)),
})
const radialDir = (thetaDeg: number): Vec3 => ({
  x: Math.cos(deg(thetaDeg)),
  y: 0,
  z: Math.sin(deg(thetaDeg)),
})
const tangentDir = (thetaDeg: number): Vec3 => ({
  x: -Math.sin(deg(thetaDeg)),
  y: 0,
  z: Math.cos(deg(thetaDeg)),
})
const add = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z })
const scaleVec = (a: Vec3, s: number): Vec3 => ({ x: a.x * s, y: a.y * s, z: a.z * s })
const distance = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)

/** Yaw (about +Y) whose local +Z maps to `dir` in XZ: `atan2(dir.x, dir.z)`. */
function yawDegreesForFront(dir: Vec3): number {
  return (Math.atan2(dir.x, dir.z) * 180) / Math.PI
}

function yawQuat(yawDegrees: number): Quaternion {
  const half = deg(yawDegrees) / 2
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}

/** Rotate a vector by a Y yaw in degrees (three.js rotation-Y convention). */
function rotateY(vec: Vec3, yawDegrees: number): Vec3 {
  const c = Math.cos(deg(yawDegrees))
  const s = Math.sin(deg(yawDegrees))
  return { x: vec.x * c + vec.z * s, y: vec.y, z: -vec.x * s + vec.z * c }
}

function round9(value: number): number {
  const rounded = Math.round(value * 1e9) / 1e9
  return Object.is(rounded, -0) ? 0 : rounded
}

/* ------------------------------------------------------------------ */
/* Materials / mesh builders                                           */
/* ------------------------------------------------------------------ */

const COLOR = {
  hull: [96, 102, 110, 255] as Rgba,
  dark: [42, 46, 54, 255] as Rgba,
  floor: [70, 74, 82, 255] as Rgba,
  steel: [170, 176, 184, 255] as Rgba,
  amber: [255, 170, 40, 255] as Rgba,
  cover: [230, 140, 30, 255] as Rgba,
  instrument: [60, 170, 160, 255] as Rgba,
}

function surveyMaterials(): MaterialRecord[] {
  return [
    { id: 'mat-survey-hull', name: 'Survey hull', color: COLOR.hull, metallic: 0.3, roughness: 0.65 },
    { id: 'mat-survey-dark', name: 'Survey dark metal', color: COLOR.dark, metallic: 0.4, roughness: 0.6 },
    { id: 'mat-survey-floor', name: 'Survey floor', color: COLOR.floor, metallic: 0.2, roughness: 0.85 },
    { id: 'mat-survey-steel', name: 'Survey rib steel', color: COLOR.steel, metallic: 0.8, roughness: 0.35 },
    {
      id: 'mat-survey-amber', name: 'Survey amber lamp', color: COLOR.amber,
      emissive: [1, 0.55, 0.08], emissiveStrength: 1.4,
    },
    { id: 'mat-survey-cover', name: 'Survey suspect cover', color: COLOR.cover, metallic: 0.1, roughness: 0.6 },
    { id: 'mat-survey-instrument', name: 'Survey instrument face', color: COLOR.instrument, metallic: 0.3, roughness: 0.5 },
  ]
}

function solidFace(id: string, vertexIds: string[], color: Rgba, materialId: string): Face {
  return {
    id,
    vertexIds: [...vertexIds],
    baseColor: [...color] as Rgba,
    materialId,
    textureId: null,
    slot: null,
    uvs: null,
  }
}

function assignMaterial(part: PartRecord, materialId: string): PartRecord {
  for (const face of part.mesh.faces) face.materialId = materialId
  return part
}

function boxPart(options: {
  id: string
  name: string
  parentGroupId: string
  position: Vec3
  scale: Vec3
  rotation?: Quaternion
  color: Rgba
  materialId: string
}): PartRecord {
  const transform: Transform = {
    position: { ...options.position },
    rotation: options.rotation === undefined ? { ...IDENTITY_QUAT } : { ...options.rotation },
    scale: { ...options.scale },
    pivot: { x: 0, y: 0, z: 0 },
  }
  const part = createPrimitivePart({
    id: options.id,
    name: options.name,
    kind: 'box',
    parentGroupId: options.parentGroupId,
    baseColor: options.color,
    transform,
  })
  return assignMaterial(part, options.materialId)
}

interface WallGeometry {
  readonly mesh: Mesh
  /** Outward-wound facets (G4 cylinder contract) sharing the mesh vertices. */
  readonly outwardFacets: ArmorSupportFacet[]
}

/**
 * Curved lining shell: a vertical grid following the plan arc. The
 * document faces wind inward (visible from the corridor for the outer
 * wall) or outward (inner core), per `facing`; the returned planner
 * facets always wind with the outward radial normal.
 */
function wallGeometry(options: {
  idPrefix: string
  radius: number
  inward: boolean
  color: Rgba
  materialId: string
}): WallGeometry {
  const vertices: Mesh['vertices'] = []
  const faces: Face[] = []
  const outwardFacets: ArmorSupportFacet[] = []
  const bottomId = (i: number): string => `${options.idPrefix}-vertex-b${i}`
  const topId = (i: number): string => `${options.idPrefix}-vertex-t${i}`
  for (let i = 0; i <= WALL_SEGMENTS; i += 1) {
    const theta = WALL_THETA_START_DEG
      + ((WALL_THETA_END_DEG - WALL_THETA_START_DEG) * i) / WALL_SEGMENTS
    vertices.push({ id: bottomId(i), position: polar(options.radius, theta, 0) })
    vertices.push({ id: topId(i), position: polar(options.radius, theta, WALL_HEIGHT_M) })
  }
  const positionOf = new Map(vertices.map((v) => [v.id, v.position]))
  for (let i = 0; i < WALL_SEGMENTS; i += 1) {
    const faceId = `${options.idPrefix}-face-seg-${i}`
    const outwardLoop = [bottomId(i), topId(i), topId(i + 1), bottomId(i + 1)]
    const loop = options.inward
      ? [bottomId(i), bottomId(i + 1), topId(i + 1), topId(i)]
      : outwardLoop
    faces.push(solidFace(faceId, loop, options.color, options.materialId))
    outwardFacets.push({
      faceId,
      vertexIds: [...outwardLoop],
      positions: outwardLoop.map((id) => ({ ...positionOf.get(id)! })),
    })
  }
  return { mesh: { vertices, faces }, outwardFacets }
}

/** Annulus-sector floor at y=0 spanning core to outer radius, facing up. */
function floorMesh(idPrefix: string, rIn: number, rOut: number): Mesh {
  const rings = [rIn, (rIn + rOut) / 2, rOut]
  const vertices: Mesh['vertices'] = []
  const faces: Face[] = []
  const vertexId = (seg: number, ring: number): string =>
    `${idPrefix}-vertex-s${seg}-r${ring}`
  for (let i = 0; i <= WALL_SEGMENTS; i += 1) {
    const theta = WALL_THETA_START_DEG
      + ((WALL_THETA_END_DEG - WALL_THETA_START_DEG) * i) / WALL_SEGMENTS
    rings.forEach((radius, ring) => {
      vertices.push({ id: vertexId(i, ring), position: polar(radius, theta, 0) })
    })
  }
  for (let i = 0; i < WALL_SEGMENTS; i += 1) {
    for (let ring = 0; ring < rings.length - 1; ring += 1) {
      faces.push(solidFace(
        `${idPrefix}-face-s${i}-r${ring}`,
        [vertexId(i, ring), vertexId(i + 1, ring), vertexId(i + 1, ring + 1), vertexId(i, ring + 1)],
        COLOR.floor,
        'mat-survey-floor',
      ))
    }
  }
  return { vertices, faces }
}

/** Radial end bulkhead shell at one arc angle, facing `faceTangentSign * tangent`. */
function capMesh(
  idPrefix: string,
  thetaDeg: number,
  rIn: number,
  rOut: number,
  faceTangentSign: 1 | -1,
): Mesh {
  const radialSteps = 4
  const vertices: Mesh['vertices'] = []
  const faces: Face[] = []
  const vertexId = (step: number, top: boolean): string =>
    `${idPrefix}-vertex-${top ? 't' : 'b'}${step}`
  for (let step = 0; step <= radialSteps; step += 1) {
    const radius = rIn + ((rOut - rIn) * step) / radialSteps
    vertices.push({ id: vertexId(step, false), position: polar(radius, thetaDeg, 0) })
    vertices.push({ id: vertexId(step, true), position: polar(radius, thetaDeg, WALL_HEIGHT_M) })
  }
  for (let step = 0; step < radialSteps; step += 1) {
    // Outward-loop order faces -tangent (see geometry derivation); the
    // start cap reverses it to face +tangent into the corridor.
    const outwardLoop = [vertexId(step, false), vertexId(step, true), vertexId(step + 1, true), vertexId(step + 1, false)]
    const loop = faceTangentSign < 0
      ? outwardLoop
      : [outwardLoop[0], outwardLoop[3], outwardLoop[2], outwardLoop[1]]
    faces.push(solidFace(`${idPrefix}-face-seg-${step}`, loop, COLOR.dark, 'mat-survey-dark'))
  }
  return { vertices, faces }
}

/* ------------------------------------------------------------------ */
/* Armor support (G4/G6)                                               */
/* ------------------------------------------------------------------ */

export interface SurveyCorridorDimensions {
  readonly diameter: number
  readonly outerRadius: number
  readonly innerRadius: number
  readonly routeRadius: number
  readonly wallHeight: number
}

function dimensionsFor(diameter: number): SurveyCorridorDimensions {
  if (!Number.isFinite(diameter) || diameter < MIN_DIAMETER_M) {
    throw new Error(
      `survey corridor diameter must be finite and >= ${MIN_DIAMETER_M} m (got ${diameter})`,
    )
  }
  const outerRadius = diameter / 2
  return {
    diameter,
    outerRadius,
    innerRadius: outerRadius - 3.8,
    routeRadius: outerRadius - 2.2,
    wallHeight: WALL_HEIGHT_M,
  }
}

/** Outer-wall cylinder snapshot (outward facets) at a corridor diameter. */
export function buildSurveyCorridorArmorSupport(
  diameter: number = DEFAULT_DIAMETER_M,
): ArmorSupportSnapshot {
  const dims = dimensionsFor(diameter)
  const geometry = wallGeometry({
    idPrefix: SURVEY_CORRIDOR_PART_IDS.outerWall,
    radius: dims.outerRadius,
    inward: true,
    color: COLOR.hull,
    materialId: 'mat-survey-hull',
  })
  return { supportId: SURVEY_CORRIDOR_PART_IDS.outerWall, facets: geometry.outwardFacets }
}

/** Fresh G6 ribbing plan on the curved outer wall at `diameter`. */
export function planSurveyCorridorArmor(options: {
  diameter?: number
  seed?: number
} = {}): IndustrialPlan {
  const diameter = options.diameter ?? DEFAULT_DIAMETER_M
  return planIndustrialRecipe({
    id: 'survey-armor-recipe',
    preset: 'ribbing',
    supportId: SURVEY_CORRIDOR_PART_IDS.outerWall,
    params: {
      idPrefix: 'survey-ribs',
      surface: {
        kind: 'cylinder',
        centre: { x: 0, z: 0 },
        startTheta: deg(208),
        endTheta: deg(332),
        axialStart: 0.16,
        axialEnd: 0.84,
      },
      rows: 3,
      cols: 9,
      seed: options.seed ?? ARMOR_SEED,
      clearance: ARMOR_CLEARANCE_M,
    },
    // One hatch exclusion on the outer wall behind the instrument
    // cabinet: the middle rib row at theta 270 deg is dropped without
    // renumbering the survivors (G6 parameter-space mask).
    exclusions: [{
      kind: 'theta-window',
      startTheta: deg(266),
      endTheta: deg(274),
      axialMin: 0.4,
      axialMax: 0.6,
    }],
    supports: [buildSurveyCorridorArmorSupport(diameter)],
  })
}

/* ------------------------------------------------------------------ */
/* Fixture generator                                                   */
/* ------------------------------------------------------------------ */

export type SurveyCorridorVariant = 'repaired' | 'suspect'

export interface SurveyCorridorOptions {
  readonly diameter?: number
  readonly variant?: SurveyCorridorVariant
  /** Amber strip height in metres (its intrinsically thin dimension). */
  readonly lampHeightM?: number
  readonly seed?: number
}

export interface SurveyCorridorIntentionalException {
  readonly id: string
  readonly kind: string
  readonly partIds: readonly [string, string]
  readonly reason: string
}

export interface SurveyCorridorRegistry {
  readonly partIds: typeof SURVEY_CORRIDOR_PART_IDS
  readonly lampFrontFaceId: string
  readonly instrumentFloorFaceId: string
  readonly passageTunnelFaceIds: readonly string[]
  readonly fractureBridgeFaceId: string
  readonly fractureMouthFloorFaceIds: readonly string[]
  readonly armorChildIds: readonly string[]
  readonly armorExcludedChildIds: readonly string[]
  readonly fractureDebrisPartIds: readonly string[]
  readonly fractureInternalPartIds: readonly string[]
  readonly fractureWearPartIds: readonly string[]
  readonly intentionalExceptions: readonly SurveyCorridorIntentionalException[]
  readonly intentionalContacts: ReadonlyArray<{
    partIds: readonly [string, string]
    reason: string
  }>
}

export interface SurveyCorridorFixture {
  readonly document: ProjectDocument
  readonly registry: SurveyCorridorRegistry
  readonly route: BezierPathRecord
  readonly rig: CameraRigRecord
  readonly clip: AnimationClip
  readonly camera: NamedCameraRecord
  readonly armorPlan: IndustrialPlan
  readonly recessPlan: SupportedAperturePlan
  readonly passagePlan: SupportedAperturePlan
  readonly fracturePlan: SeededFracturePlan
  readonly fractureRecord: SeededFractureRecord
  readonly dimensions: SurveyCorridorDimensions
  readonly variant: SurveyCorridorVariant
  /** World centre of the amber strip front face (rig aim point). */
  readonly lampCentre: Vec3
  /** World direction of the lamp strip's front normal. */
  readonly lampFrontDir: Vec3
  /** Suspect lamp offset removed by the repaired variant (0 when repaired). */
  readonly lampSuspectOffsetM: number
}

function transformOf(position: Vec3, scale: Vec3, rotation: Quaternion = IDENTITY_QUAT): Transform {
  return { position: { ...position }, rotation: { ...rotation }, scale: { ...scale }, pivot: { x: 0, y: 0, z: 0 } }
}

/**
 * Build the disposable corridor fixture. Deterministic: the same
 * options reproduce byte-identical documents, routes, rigs and ids.
 * `suspect` moves the cover 0.1 m into its housing and sinks the lamp
 * strip 0.06 m into its casing; `repaired` (default) seats both flush.
 */
export function createSurveyCorridorFixture(
  options: SurveyCorridorOptions = {},
): SurveyCorridorFixture {
  const diameter = options.diameter ?? DEFAULT_DIAMETER_M
  const variant = options.variant ?? 'repaired'
  const lampHeightM = options.lampHeightM ?? 0.04
  if (!Number.isFinite(lampHeightM) || lampHeightM <= 0) {
    throw new Error(`lampHeightM must be finite and > 0 (got ${lampHeightM})`)
  }
  const seed = options.seed ?? FRACTURE_SEED
  const dims = dimensionsFor(diameter)
  const { outerRadius: R, innerRadius: rIn, routeRadius } = dims
  const ids = SURVEY_CORRIDOR_PART_IDS

  const groups = [
    createGroup({
      id: SURVEY_CORRIDOR_GROUP_ID,
      name: 'Survey corridor',
      transform: transformOf({ x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }),
    }),
    createGroup({
      id: SURVEY_CORRIDOR_ARMOR_GROUP_ID,
      name: 'Survey corridor armor ribs',
      parentGroupId: SURVEY_CORRIDOR_GROUP_ID,
      transform: transformOf({ x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }),
    }),
  ]

  const outerWall = wallGeometry({
    idPrefix: ids.outerWall, radius: R, inward: true,
    color: COLOR.hull, materialId: 'mat-survey-hull',
  })
  const innerWall = wallGeometry({
    idPrefix: ids.innerWall, radius: rIn, inward: false,
    color: COLOR.dark, materialId: 'mat-survey-dark',
  })

  const armorPlan = planSurveyCorridorArmor({ diameter, seed: options.seed ?? ARMOR_SEED })
  const ribParts: PartRecord[] = armorPlan.placements.map((placement) =>
    boxPart({
      id: placement.childId,
      name: `Armor rib ${placement.childId}`,
      parentGroupId: SURVEY_CORRIDOR_ARMOR_GROUP_ID,
      position: placement.position,
      scale: placement.scale,
      rotation: placement.rotation,
      color: COLOR.steel,
      materialId: 'mat-survey-steel',
    }))

  // Smoke-shell parts (identity parents, world-space meshes).
  const shellPart = (
    id: string, name: string, mesh: Mesh,
  ): PartRecord => createPart({
    id, name, parentGroupId: SURVEY_CORRIDOR_GROUP_ID,
    transform: transformOf({ x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }),
    mesh,
  })

  // Instrument cabinet on the floor at the south point (theta 270 deg):
  // front faces the core/route (+Z world there), fully axis-aligned.
  const instrumentCentre = polar(R - 0.85, INSTRUMENT_THETA_DEG, 1.1)
  const instrumentFrontDir = scaleVec(radialDir(INSTRUMENT_THETA_DEG), -1)
  const instrumentYaw = yawQuat(yawDegreesForFront(instrumentFrontDir))
  const instrumentPart = boxPart({
    id: ids.instrument, name: 'Instrument cabinet',
    parentGroupId: SURVEY_CORRIDOR_GROUP_ID,
    position: instrumentCentre, scale: { x: 2.2, y: 2.2, z: 0.9 },
    rotation: instrumentYaw, color: COLOR.hull, materialId: 'mat-survey-hull',
  })

  // Suspect cover on the cabinet's west side face (local -X, plain quad
  // untouched by the front recess): flush when repaired, sunk 0.1 m
  // into the housing when suspect.
  const coverWestDir = rotateY({ x: -1, y: 0, z: 0 }, yawDegreesForFront(instrumentFrontDir))
  const coverCentre = add(
    instrumentCentre,
    add(
      scaleVec(coverWestDir, 1.1 + 0.08),
      scaleVec(coverWestDir, variant === 'suspect' ? -SURVEY_COVER_PENETRATION_M : 0),
    ),
  )
  coverCentre.y = 1.1
  const coverPart = boxPart({
    id: ids.suspectCover, name: 'Suspect cover plate',
    parentGroupId: SURVEY_CORRIDOR_GROUP_ID,
    position: coverCentre, scale: { x: 0.16, y: 0.9, z: 0.7 },
    rotation: instrumentYaw, color: COLOR.cover, materialId: 'mat-survey-cover',
  })

  // Open-passage bulkhead panel near the inner core, front facing
  // radially outward toward the route; tunnel runs front-to-back.
  const passageCentre = polar(rIn + 0.8, PASSAGE_THETA_DEG, 1.5)
  const passageYaw = yawQuat(yawDegreesForFront(radialDir(PASSAGE_THETA_DEG)))
  const passagePart = boxPart({
    id: ids.passage, name: 'Passage bulkhead panel',
    parentGroupId: SURVEY_CORRIDOR_GROUP_ID,
    position: passageCentre, scale: { x: 2.2, y: 3.0, z: 0.8 },
    rotation: passageYaw, color: COLOR.hull, materialId: 'mat-survey-hull',
  })

  // Damaged hull span panel near the outer wall, front facing the core.
  // Fractured on a staged standalone document (see header), then
  // installed into the corridor parts list below.
  const fractureCentre = polar(R - 0.85, FRACTURE_THETA_DEG, 0.95)
  const fractureFrontDir = scaleVec(radialDir(FRACTURE_THETA_DEG), -1)
  const fractureYaw = yawQuat(yawDegreesForFront(fractureFrontDir))
  const fracturePanelPart = boxPart({
    id: ids.fracture, name: 'Damaged hull span',
    parentGroupId: SURVEY_CORRIDOR_GROUP_ID,
    position: fractureCentre, scale: { x: 2.2, y: 1.9, z: 0.9 },
    rotation: fractureYaw, color: COLOR.hull, materialId: 'mat-survey-hull',
  })
  const stagedDocument = createProject({
    id: SURVEY_CORRIDOR_PROJECT_ID,
    name: 'Survey fracture staging panel (synthetic)',
    groups: [createGroup({
      id: SURVEY_CORRIDOR_GROUP_ID, name: 'Survey corridor',
      transform: transformOf({ x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }),
    })],
    parts: [fracturePanelPart],
    materials: surveyMaterials(),
  })
  const fractureResult = applySeededFracture(stagedDocument, {
    partId: ids.fracture,
    faceId: `${ids.fracture}-face-front`,
    idPrefix: 'survey-fracture',
    seed,
    depth: 0.3,
    span: { u0: 0.15, u1: 0.85 },
    jaggedSegments: { left: 6, right: 6 },
    debrisCount: 3,
    debrisClearance: 0.08,
    internalsPerMouth: 1,
    wearCount: 4,
    wearOffset: 0.02,
  })
  const fracturePart = fractureResult.document.parts.find(
    (part) => part.id === ids.fracture,
  )!
  const fractureNewParts = fractureResult.document.parts.filter(
    (part) => part.id !== ids.fracture,
  )

  // End-cap lamp stack: casing seated on the end bulkhead shell, amber
  // strip seated on the casing (sunk 0.06 m when suspect).
  const lampFrontDir = scaleVec(tangentDir(WALL_THETA_END_DEG), -1)
  const lampYawDegrees = yawDegreesForFront(lampFrontDir)
  const lampYaw = yawQuat(lampYawDegrees)
  const bulkCentreR = (rIn + R) / 2
  const capPlanePoint = polar(bulkCentreR, WALL_THETA_END_DEG, LAMP_Y_M)
  const casingThickness = 0.08
  const stripThickness = 0.1
  const casingCentre = add(capPlanePoint, scaleVec(lampFrontDir, casingThickness / 2))
  const lampSuspectOffsetM = variant === 'suspect' ? SURVEY_LAMP_SUSPECT_OFFSET_M : 0
  const stripCentre = add(
    casingCentre,
    scaleVec(lampFrontDir, casingThickness / 2 + stripThickness / 2 - lampSuspectOffsetM),
  )
  const lampCentre = add(stripCentre, scaleVec(lampFrontDir, stripThickness / 2))
  const casingPart = boxPart({
    id: ids.lampCasing, name: 'Lamp casing',
    parentGroupId: SURVEY_CORRIDOR_GROUP_ID,
    position: casingCentre, scale: { x: 3.2, y: 0.18, z: casingThickness },
    rotation: lampYaw, color: COLOR.dark, materialId: 'mat-survey-dark',
  })
  const stripPart = boxPart({
    id: ids.lampStrip, name: 'Amber lamp strip',
    parentGroupId: SURVEY_CORRIDOR_GROUP_ID,
    position: stripCentre, scale: { x: 3.0, y: lampHeightM, z: stripThickness },
    rotation: lampYaw, color: COLOR.amber, materialId: 'mat-survey-amber',
  })

  const parts: PartRecord[] = [
    shellPart(ids.outerWall, 'Curved outer wall lining', outerWall.mesh),
    shellPart(ids.innerWall, 'Curved inner core wall', innerWall.mesh),
    shellPart(ids.floor, 'Corridor floor', floorMesh(ids.floor, rIn, R)),
    shellPart(ids.startCap, 'Start bulkhead cap', capMesh(ids.startCap, WALL_THETA_START_DEG, rIn, R, 1)),
    shellPart(ids.endCap, 'End bulkhead cap', capMesh(ids.endCap, WALL_THETA_END_DEG, rIn, R, -1)),
    instrumentPart,
    coverPart,
    passagePart,
    fracturePart,
    ...fractureNewParts,
    casingPart,
    stripPart,
    ...ribParts,
  ]

  const routePoints = ROUTE_THETAS_DEG.map((theta) => polar(routeRadius, theta, ROUTE_HEIGHT_M))
  const camera: NamedCameraRecord = {
    id: SURVEY_CORRIDOR_CAMERA_ID,
    name: 'Survey corridor rail camera',
    position: { ...routePoints[0] },
    target: { ...lampCentre },
    projection: 'perspective',
    fovDegrees: 55,
  }
  const clip: AnimationClip = {
    id: SURVEY_CORRIDOR_CLIP_ID,
    name: 'Survey corridor route (24 fps)',
    endFrame: 192,
    loop: false,
    tracks: [{
      nodeId: SURVEY_CORRIDOR_GROUP_ID,
      keys: [
        { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { ...IDENTITY_QUAT } },
        { frame: 192, position: { x: 0, y: 0, z: 0 }, rotation: { ...IDENTITY_QUAT } },
      ],
    }],
  }

  let document = createProject({
    id: SURVEY_CORRIDOR_PROJECT_ID,
    name: 'Survey corridor G8 disposable fixture (synthetic)',
    groups,
    parts,
    materials: surveyMaterials(),
    cameras: [camera],
    clips: [clip],
  })

  // G5 recess, then seat the instrument detail on its derived floor.
  const recessResult = applySupportedAperture(document, {
    partId: ids.instrument,
    faceId: `${ids.instrument}-face-front`,
    mode: 'recess',
    margin: 0.18,
    depth: 0.3,
    bevelWidth: 0.05,
    bevelSegments: 2,
  })
  document = recessResult.document
  const detailCentre = add(
    instrumentCentre,
    scaleVec(instrumentFrontDir, 0.45 - 0.27 + 0.06),
  )
  detailCentre.y = 1.1
  const detailPart = boxPart({
    id: ids.instrumentDetail, name: 'Recessed instrument detail',
    parentGroupId: SURVEY_CORRIDOR_GROUP_ID,
    position: detailCentre, scale: { x: 1.2, y: 1.0, z: 0.12 },
    rotation: instrumentYaw, color: COLOR.instrument, materialId: 'mat-survey-instrument',
  })
  document = { ...document, parts: [...document.parts, detailPart] }

  // G5 open passage through the bulkhead panel (front-to-back loop).
  const passageResult = applySupportedAperture(document, {
    partId: ids.passage,
    faceId: `${ids.passage}-face-front`,
    mode: 'passage',
    oppositeFaceId: `${ids.passage}-face-back`,
    margin: 0.2,
    bevelWidth: 0.04,
    bevelSegments: 1,
  })
  document = passageResult.document

  assertValidProjectDocument(document)

  const route = createBezierPathRecord({
    id: SURVEY_CORRIDOR_ROUTE_ID,
    name: 'Survey corridor route',
    points: routePoints,
  })
  const rig = normalizeCameraRigRecord({
    version: 1,
    id: SURVEY_CORRIDOR_RIG_ID,
    name: 'Survey corridor rail',
    cameraId: SURVEY_CORRIDOR_CAMERA_ID,
    clipId: SURVEY_CORRIDOR_CLIP_ID,
    profile: 'rail',
    startFrame: 0,
    endFrame: 192,
    position: { kind: 'path', routeId: SURVEY_CORRIDOR_ROUTE_ID },
    aim: { kind: 'world', point: { ...lampCentre } },
    lens: { kind: 'saved' },
    shift: { kind: 'saved' },
  })

  const exceptions: SurveyCorridorIntentionalException[] = [
    { id: 'shell-seam-outer-floor', kind: 'shell-seam', partIds: [ids.outerWall, ids.floor], reason: 'zero-thickness lining edge seated on the floor perimeter (touching edges, no volume overlap)' },
    { id: 'shell-seam-inner-floor', kind: 'shell-seam', partIds: [ids.innerWall, ids.floor], reason: 'zero-thickness core wall edge seated on the floor perimeter' },
    { id: 'shell-seam-start-cap', kind: 'shell-seam', partIds: [ids.startCap, ids.floor], reason: 'start bulkhead shell edge seated on the floor end edge' },
    { id: 'shell-seam-end-cap', kind: 'shell-seam', partIds: [ids.endCap, ids.floor], reason: 'end bulkhead shell edge seated on the floor end edge' },
    { id: 'shell-seam-outer-end-cap', kind: 'shell-seam', partIds: [ids.outerWall, ids.endCap], reason: 'lining and end-cap shells meet at the shared arc-end edge line' },
    { id: 'shell-seam-outer-start-cap', kind: 'shell-seam', partIds: [ids.outerWall, ids.startCap], reason: 'lining and start-cap shells meet at the shared arc-end edge line' },
    { id: 'shell-seam-inner-end-cap', kind: 'shell-seam', partIds: [ids.innerWall, ids.endCap], reason: 'core wall and end-cap shells meet at the shared arc-end edge line' },
    { id: 'shell-seam-inner-start-cap', kind: 'shell-seam', partIds: [ids.innerWall, ids.startCap], reason: 'core wall and start-cap shells meet at the shared arc-end edge line' },
    { id: 'floor-seat-instrument', kind: 'floor-seat', partIds: [ids.instrument, ids.floor], reason: 'instrument cabinet bottom face seated coplanar on the corridor floor' },
    { id: 'floor-seat-passage', kind: 'floor-seat', partIds: [ids.passage, ids.floor], reason: 'passage bulkhead bottom face seated coplanar on the corridor floor' },
    { id: 'floor-seat-fracture', kind: 'floor-seat', partIds: [ids.fracture, ids.floor], reason: 'fracture panel bottom face seated coplanar on the corridor floor' },
    { id: 'suspect-cover-seat', kind: 'intentional-contact', partIds: [ids.suspectCover, ids.instrument], reason: 'post-repair cover plate seated flush on the instrument housing side face' },
    { id: 'lamp-strip-seat', kind: 'intentional-contact', partIds: [ids.lampStrip, ids.lampCasing], reason: 'amber strip seated flush on the lamp casing front face' },
    { id: 'lamp-casing-seat', kind: 'intentional-contact', partIds: [ids.lampCasing, ids.endCap], reason: 'lamp casing back face seated on the end bulkhead shell plane' },
    { id: 'instrument-detail-seat', kind: 'intentional-contact', partIds: [ids.instrumentDetail, ids.instrument], reason: 'instrument detail seated on the derived recess floor, front still behind the cabinet face plane' },
    ...fractureResult.plan.internals.map((internal, index) => ({
      id: `fracture-internal-seat-${index}`,
      kind: 'fracture-internal',
      partIds: [internal.partId, ids.fracture] as [string, string],
      reason: 'seeded service internal mounted inside the fracture mouth cavity (G7 placement)',
    })),
  ]

  const registry: SurveyCorridorRegistry = {
    partIds: ids,
    lampFrontFaceId: surveyLampFrontFaceId(),
    instrumentFloorFaceId: surveyInstrumentFloorFaceId(),
    passageTunnelFaceIds: [...passageResult.plan.tunnelFaceIds],
    fractureBridgeFaceId: fractureResult.plan.bridge.faceId,
    fractureMouthFloorFaceIds: fractureResult.plan.mouths.map((mouth) => mouth.floorFaceId),
    armorChildIds: armorPlan.record.ownedChildIds,
    armorExcludedChildIds: armorPlan.excludedSlots.map((slot) => slot.childId),
    fractureDebrisPartIds: fractureResult.record.owned.debrisPartIds,
    fractureInternalPartIds: fractureResult.record.owned.internalPartIds,
    fractureWearPartIds: fractureResult.record.owned.wearPartIds,
    intentionalExceptions: exceptions,
    intentionalContacts: exceptions.map((entry) => ({
      partIds: entry.partIds,
      reason: entry.reason,
    })),
  }

  return {
    document,
    registry,
    route,
    rig,
    clip,
    camera,
    armorPlan,
    recessPlan: recessResult.plan,
    passagePlan: passageResult.plan,
    fracturePlan: fractureResult.plan,
    fractureRecord: fractureResult.record,
    dimensions: dims,
    variant,
    lampCentre: { ...lampCentre },
    lampFrontDir: { ...lampFrontDir },
    lampSuspectOffsetM,
  }
}

/* ------------------------------------------------------------------ */
/* Camera route stations (M10)                                         */
/* ------------------------------------------------------------------ */

export interface SurveyCorridorStation {
  readonly stationId: string
  readonly frame: number
  readonly eye: Vec3
  readonly target: Vec3
  readonly up: Vec3
  readonly fovDegrees: number | null
  readonly projection: string
  readonly pathDistanceMeters: number | null
  readonly distanceToLampM: number
  /** Shot pose consumed by the G2/G3 camera inputs. */
  readonly pose: ShotCameraPose
  readonly sampled: SampledCameraRigPose
}

/** Sample the rail rig at the scheduled route stations. */
export function sampleSurveyCorridorStations(
  fixture: SurveyCorridorFixture,
  frames: readonly number[] = SURVEY_CORRIDOR_STATION_FRAMES,
): SurveyCorridorStation[] {
  return frames.map((frame, index) => {
    const sampled = sampleCameraRig(fixture.document, fixture.rig, fixture.clip, frame, {
      routes: [fixture.route],
    })
    if (sampled === null) {
      throw new Error(`survey rig produced no pose at station frame ${frame}`)
    }
    const pose = shotCameraPoseFromSample(fixture.camera, sampled)
    return {
      stationId: `station-${String(index + 1).padStart(2, '0')}`,
      frame,
      eye: { ...sampled.eye },
      target: { ...sampled.target },
      up: { ...sampled.up },
      fovDegrees: sampled.fovDegrees,
      projection: sampled.projection,
      pathDistanceMeters: sampled.pathDistanceMeters ?? null,
      distanceToLampM: round9(distance(sampled.eye, fixture.lampCentre)),
      pose,
      sampled,
    }
  })
}

/* ------------------------------------------------------------------ */
/* Triangle costs                                                      */
/* ------------------------------------------------------------------ */

export interface SurveyCorridorTriangleCosts {
  readonly total: number
  readonly partCount: number
  readonly faceCount: number
  readonly vertexCount: number
  readonly perPart: Readonly<Record<string, number>>
}

/** Fan-triangulated triangle cost, route-wide and per part. */
export function countSurveyCorridorTriangles(
  document: ProjectDocument,
): SurveyCorridorTriangleCosts {
  const staticCosts = countCinematicStaticCosts(document)
  const perPart: Record<string, number> = {}
  for (const part of document.parts) {
    perPart[part.id] = part.mesh.faces.reduce(
      (sum, face) => sum + Math.max(0, face.vertexIds.length - 2),
      0,
    )
  }
  return {
    total: staticCosts.triangleCount,
    partCount: staticCosts.partCount,
    faceCount: staticCosts.faceCount,
    vertexCount: staticCosts.vertexCount,
    perPart,
  }
}

/* ------------------------------------------------------------------ */
/* Suspect-pair before/after measurement (G1)                          */
/* ------------------------------------------------------------------ */

export interface SurveyCorridorSuspectPairReport {
  readonly pair: readonly [string, string]
  readonly beforeClassification: string | null
  readonly beforeGapM: number | null
  readonly beforeDefect: boolean
  readonly afterClassification: string | null
  readonly afterGapM: number | null
  readonly afterDefect: boolean
}

export interface SurveyCorridorSuspectReport {
  readonly pairs: SurveyCorridorSuspectPairReport[]
  /** Detail-pair placement for cover -> instrument (axis-aligned pair). */
  readonly beforeCoverPlacement: string | null
  readonly afterCoverPlacement: string | null
  /** True when the suspect source document is unchanged by the repair. */
  readonly sourceUnchanged: boolean
  readonly before: PosedSurfaceEvidence
  readonly after: PosedSurfaceEvidence
}

function pairRowOf(
  evidence: PosedSurfaceEvidence,
  a: string,
  b: string,
): PosedPairRow | null {
  return evidence.pairs.find(
    (row) => row.partIds.includes(a) && row.partIds.includes(b),
  ) ?? null
}

/**
 * Measure the two suspect pairs before repair (penetration, defect
 * claims, no intentional declaration) and after an in-place-placement
 * repair on a clone (flush seats declared intentional). The suspect
 * fixture document is never mutated.
 */
export function measureSurveyCorridorSuspectPairs(
  fixture: SurveyCorridorFixture,
): SurveyCorridorSuspectReport {
  const ids = SURVEY_CORRIDOR_PART_IDS
  const scopedPartIds = [ids.suspectCover, ids.instrument, ids.lampStrip, ids.lampCasing]
  const detailPairs = [{ detailId: ids.suspectCover, supportId: ids.instrument }]
  const baseRequest = {
    revision: SURVEY_CORRIDOR_REVISION,
    partIds: scopedPartIds,
    detailPairs,
    toleranceM: 0.001,
    clearanceM: 0.001,
  }
  const beforeJson = JSON.stringify(fixture.document)
  // cache: null — the repaired clone shares id/revision with the
  // suspect source, so a content-blind cache must never serve across.
  const before = measurePosedSurfaceEvidence(fixture.document, baseRequest, { cache: null })

  const repairedDocument = structuredClone(fixture.document) as ProjectDocument
  const coverRow = pairRowOf(before, ids.suspectCover, ids.instrument)
  const coverPart = repairedDocument.parts.find((part) => part.id === ids.suspectCover)!
  // Axis-aligned pair: the AABB penetration depth is the true sink depth.
  const coverSink = coverRow?.boundsPenetrationM ?? SURVEY_COVER_PENETRATION_M
  coverPart.position.x -= coverSink
  const stripPart = repairedDocument.parts.find((part) => part.id === ids.lampStrip)!
  const lampSink = fixture.lampSuspectOffsetM > 0
    ? fixture.lampSuspectOffsetM
    : SURVEY_LAMP_SUSPECT_OFFSET_M
  stripPart.position = add(
    stripPart.position,
    scaleVec(fixture.lampFrontDir, lampSink),
  )

  const after = measurePosedSurfaceEvidence(repairedDocument, {
    ...baseRequest,
    intentionalContacts: [
      { partIds: [ids.suspectCover, ids.instrument] as [string, string], reason: 'post-repair cover seated flush on housing side face' },
      { partIds: [ids.lampStrip, ids.lampCasing] as [string, string], reason: 'post-repair amber strip seated flush on casing face' },
    ],
  }, { cache: null })

  const defectFor = (evidence: PosedSurfaceEvidence, a: string, b: string): boolean =>
    evidence.findings.some(
      (finding) => finding.defectClaim && finding.partIds.includes(a) && finding.partIds.includes(b),
    )
  const pairs: SurveyCorridorSuspectPairReport[] = [
    [ids.suspectCover, ids.instrument],
    [ids.lampStrip, ids.lampCasing],
  ].map(([a, b]) => {
    const beforeRow = pairRowOf(before, a, b)
    const afterRow = pairRowOf(after, a, b)
    return {
      pair: [a, b] as [string, string],
      beforeClassification: beforeRow?.classification ?? null,
      beforeGapM: beforeRow?.gapM ?? null,
      beforeDefect: defectFor(before, a, b),
      afterClassification: afterRow?.classification ?? null,
      afterGapM: afterRow?.gapM ?? null,
      afterDefect: defectFor(after, a, b),
    }
  })

  return {
    pairs,
    beforeCoverPlacement: before.detailPairs[0]?.placement ?? null,
    afterCoverPlacement: after.detailPairs[0]?.placement ?? null,
    sourceUnchanged: JSON.stringify(fixture.document) === beforeJson,
    before,
    after,
  }
}

/* ------------------------------------------------------------------ */
/* Armor regeneration after a diameter change (G6 + G4)                */
/* ------------------------------------------------------------------ */

export interface SurveyCorridorRegenerationReport {
  readonly fromDiameter: number
  readonly toDiameter: number
  readonly initialChildIds: readonly string[]
  readonly regeneratedChildIds: readonly string[]
  readonly addedChildIds: readonly string[]
  readonly removedChildIds: readonly string[]
  readonly retainedChildIds: readonly string[]
  readonly movedChildIds: readonly string[]
  /** Signed clearance (support-local; negative = into the corridor). */
  readonly clearance: number | null
  /** Mean support-point radius before/after (placement evidence). */
  readonly meanRadiusBefore: number
  readonly meanRadiusAfter: number
  readonly g6Digest: string
  readonly g6DigestStableOnRepeat: boolean
  readonly g4Digest: string
  readonly g4DigestStableOnRepeat: boolean
}

function meanRadius(placements: readonly { supportPoint: ArmorVec3 }[]): number {
  if (placements.length === 0) return 0
  const sum = placements.reduce(
    (total, p) => total + Math.hypot(p.supportPoint.x, p.supportPoint.z),
    0,
  )
  return round9(sum / placements.length)
}

/**
 * Reflow the corridor armor onto a resized (diameter-changed) outer
 * wall: G6 regeneration diff/digest plus a direct G4 reflow of the
 * regenerated bindings. Planning never mutates the fixture record or
 * document.
 */
export function planSurveyCorridorArmorRegeneration(
  fixture: SurveyCorridorFixture,
  toDiameter: number,
): SurveyCorridorRegenerationReport {
  const recordJsonBefore = JSON.stringify(fixture.armorPlan.record)
  const supports = [buildSurveyCorridorArmorSupport(toDiameter)]
  const regen = planIndustrialRegeneration({
    record: fixture.armorPlan.record,
    supports,
  })
  const regenAgain = planIndustrialRegeneration({
    record: regen.record,
    supports,
  })
  const bindings = regen.record.bindings ?? []
  const g4First = planCurvedArmorReflow({ bindings, supports })
  const g4Second = planCurvedArmorReflow({
    bindings: g4First.nextBindings,
    supports,
  })
  if (JSON.stringify(fixture.armorPlan.record) !== recordJsonBefore) {
    throw new Error('armor regeneration planning mutated the source record')
  }
  return {
    fromDiameter: fixture.dimensions.diameter,
    toDiameter,
    initialChildIds: [...fixture.armorPlan.record.ownedChildIds],
    regeneratedChildIds: [...regen.record.ownedChildIds],
    addedChildIds: [...regen.diff.addedChildIds],
    removedChildIds: [...regen.diff.removedChildIds],
    retainedChildIds: [...regen.diff.retainedChildIds],
    movedChildIds: [...regen.diff.movedChildIds],
    clearance: regen.placements[0]?.clearance ?? null,
    meanRadiusBefore: meanRadius(fixture.armorPlan.placements),
    meanRadiusAfter: meanRadius(regen.placements),
    g6Digest: regen.digest,
    g6DigestStableOnRepeat: regenAgain.digest === regen.digest,
    g4Digest: g4First.digest,
    g4DigestStableOnRepeat: g4Second.digest === g4First.digest,
  }
}

/* ------------------------------------------------------------------ */
/* Route-wide measurement (G2 widths/costs + G3 exposure)              */
/* ------------------------------------------------------------------ */

export type SurveyCorridorLampStationStatus =
  | 'inspected'
  | 'omitted'
  | 'unknown'

export interface SurveyCorridorLampStation {
  readonly stationId: string
  readonly frame: number
  readonly distanceToLampM: number
  readonly status: SurveyCorridorLampStationStatus
  readonly faceStatus: string | null
  readonly widthPx: number | null
  readonly overallWidthPx: number | null
  readonly belowThreshold: boolean | null
}

export interface SurveyCorridorStationCost {
  readonly stationId: string
  readonly frame: number
  readonly visibleTriangles: number
  readonly unseenTriangles: number
  readonly unknownTriangles: number
}

export interface SurveyCorridorSizeReport {
  readonly size: SurveyCorridorOutputSize
  readonly lampStations: SurveyCorridorLampStation[]
  readonly minVisibleLampWidthPx: number | null
  readonly stationCosts: SurveyCorridorStationCost[]
  readonly fragile: FragileSurfaceDiagnostics
  readonly exposure: DiagnosticsExposureResult
}

export interface SurveyCorridorRouteReport {
  readonly stations: readonly SurveyCorridorStation[]
  readonly sizes: SurveyCorridorSizeReport[]
  readonly coverage: {
    readonly scheduledSamples: number
    readonly inspectedSamples: number
    readonly omittedSamples: number
    readonly unknownSamples: number
    readonly perSize: ReadonlyArray<{
      readonly label: string
      readonly scheduledStations: number
      readonly inspectedStations: number
      readonly omittedStations: number
      readonly unknownStations: number
      readonly fragileStatus: string
      readonly fragileIncompleteReasons: readonly string[]
      readonly exposureStatus: string
      readonly exposureIncompleteReasons: readonly string[]
    }>
  }
  /** Stations below threshold at 512 but at/above at 1280 (and vice versa). */
  readonly thresholdCrossings: ReadonlyArray<{
    readonly stationId: string
    readonly width512Px: number | null
    readonly width1280Px: number | null
  }>
}

function lampStationStatus(faceStatus: string | null | undefined): SurveyCorridorLampStationStatus {
  if (faceStatus === 'measured') return 'inspected'
  if (
    faceStatus === 'outside-frustum'
    || faceStatus === 'behind-camera'
    || faceStatus === 'unseen-backface'
  ) {
    return 'omitted'
  }
  return 'unknown'
}

/**
 * Measure the full route at each output size: G2 clipped widths and
 * per-station triangle costs (one route-wide run per size), then G3
 * exposure rows over the same station cameras (fragile + posed stages,
 * declared intentional contacts). Read-only on the fixture document.
 */
export function measureSurveyCorridorRoute(
  fixture: SurveyCorridorFixture,
  options: { readonly sizes?: readonly SurveyCorridorOutputSize[] } = {},
): SurveyCorridorRouteReport {
  const sizes = options.sizes ?? SURVEY_CORRIDOR_OUTPUT_SIZES
  const stations = sampleSurveyCorridorStations(fixture)
  const stationInputs = stations.map((station) => ({
    kind: 'pose' as const,
    shotId: station.stationId,
    pose: station.pose,
  }))
  const scopedPartIds = fixture.document.parts.map((part) => part.id)
  const faceTriangles = new Map<string, number>()
  for (const part of fixture.document.parts) {
    for (const face of part.mesh.faces) {
      faceTriangles.set(`${part.id}\u0000${face.id}`, Math.max(0, face.vertexIds.length - 2))
    }
  }
  // One posed-snapshot cache per route run (single document/revision):
  // the G3 posed stage reuses the snapshots the fragile stage built.
  const posedCache = createPosedSurfaceEvidenceCache()
  const lampPartId = SURVEY_CORRIDOR_PART_IDS.lampStrip
  const lampFaceId = fixture.registry.lampFrontFaceId

  const sizeReports: SurveyCorridorSizeReport[] = sizes.map((size) => {
    const fragile = measureFragileSurfaceDiagnostics(fixture.document, {
      revision: SURVEY_CORRIDOR_REVISION,
      width: size.width,
      height: size.height,
      cameras: stationInputs,
      partIds: scopedPartIds,
      thinStripThresholdPx: SURVEY_CORRIDOR_THIN_STRIP_THRESHOLD_PX,
    }, { cache: posedCache })

    const lampStations: SurveyCorridorLampStation[] = stations.map((station) => {
      const measurement = fragile.faceMeasurements.find(
        (row) => row.partId === lampPartId
          && row.faceId === lampFaceId
          && row.sample.shotKey === station.stationId,
      )
      const status = lampStationStatus(measurement?.status)
      const widthPx = measurement?.minCrossSectionWidthPx ?? null
      return {
        stationId: station.stationId,
        frame: station.frame,
        distanceToLampM: station.distanceToLampM,
        status,
        faceStatus: measurement?.status ?? null,
        widthPx,
        overallWidthPx: measurement?.overallWidthPx ?? null,
        belowThreshold: widthPx === null ? null : widthPx < SURVEY_CORRIDOR_THIN_STRIP_THRESHOLD_PX,
      }
    })
    const visibleWidths = lampStations
      .filter((row) => row.status === 'inspected' && row.widthPx !== null)
      .map((row) => row.widthPx!)
    const minVisibleLampWidthPx = visibleWidths.length > 0
      ? round9(Math.min(...visibleWidths))
      : null

    const stationCosts: SurveyCorridorStationCost[] = stations.map((station) => {
      let visibleTriangles = 0
      let unseenTriangles = 0
      let unknownTriangles = 0
      for (const row of fragile.faceMeasurements) {
        if (row.sample.shotKey !== station.stationId) continue
        const triangles = faceTriangles.get(`${row.partId}\u0000${row.faceId}`) ?? 0
        if (row.status === 'measured') visibleTriangles += triangles
        else if (row.status === 'unknown') unknownTriangles += triangles
        else unseenTriangles += triangles
      }
      return {
        stationId: station.stationId,
        frame: station.frame,
        visibleTriangles,
        unseenTriangles,
        unknownTriangles,
      }
    })

    const exposure = runDiagnosticsExposure(fixture.document, {
      revision: SURVEY_CORRIDOR_REVISION,
      width: size.width,
      height: size.height,
      cameras: stationInputs,
      partIds: scopedPartIds,
      thinStripThresholdPx: SURVEY_CORRIDOR_THIN_STRIP_THRESHOLD_PX,
      detailPairs: [{ detailId: SURVEY_CORRIDOR_PART_IDS.suspectCover, supportId: SURVEY_CORRIDOR_PART_IDS.instrument }],
      intentionalContacts: fixture.registry.intentionalContacts,
      toleranceM: 0.001,
      clearanceM: 0.001,
    }, { posedCache })

    return {
      size,
      lampStations,
      minVisibleLampWidthPx,
      stationCosts,
      fragile,
      exposure,
    }
  })

  const perSize = sizeReports.map((report) => ({
    label: report.size.label,
    scheduledStations: report.lampStations.length,
    inspectedStations: report.lampStations.filter((r) => r.status === 'inspected').length,
    omittedStations: report.lampStations.filter((r) => r.status === 'omitted').length,
    unknownStations: report.lampStations.filter((r) => r.status === 'unknown').length,
    fragileStatus: report.fragile.coverage.status,
    fragileIncompleteReasons: [...report.fragile.coverage.incompleteReasons],
    exposureStatus: report.exposure.coverage.status,
    exposureIncompleteReasons: [...report.exposure.coverage.incompleteReasons],
  }))
  const byStation = new Map<string, Map<string, number | null>>()
  for (const report of sizeReports) {
    for (const row of report.lampStations) {
      if (!byStation.has(row.stationId)) byStation.set(row.stationId, new Map())
      byStation.get(row.stationId)!.set(report.size.label, row.widthPx)
    }
  }
  const smallLabel = SURVEY_CORRIDOR_OUTPUT_SIZES[0].label
  const largeLabel = SURVEY_CORRIDOR_OUTPUT_SIZES[1].label
  const thresholdCrossings = stations
    .map((station) => station.stationId)
    .filter((stationId) => {
      const widths = byStation.get(stationId)!
      const small = widths.get(smallLabel) ?? null
      const large = widths.get(largeLabel) ?? null
      if (small === null || large === null) return false
      const smallBelow = small < SURVEY_CORRIDOR_THIN_STRIP_THRESHOLD_PX
      const largeBelow = large < SURVEY_CORRIDOR_THIN_STRIP_THRESHOLD_PX
      return smallBelow !== largeBelow
    })
    .map((stationId) => ({
      stationId,
      width512Px: byStation.get(stationId)!.get(smallLabel) ?? null,
      width1280Px: byStation.get(stationId)!.get(largeLabel) ?? null,
    }))

  return {
    stations,
    sizes: sizeReports,
    coverage: {
      scheduledSamples: perSize.reduce((sum, row) => sum + row.scheduledStations, 0),
      inspectedSamples: perSize.reduce((sum, row) => sum + row.inspectedStations, 0),
      omittedSamples: perSize.reduce((sum, row) => sum + row.omittedStations, 0),
      unknownSamples: perSize.reduce((sum, row) => sum + row.unknownStations, 0),
      perSize,
    },
    thresholdCrossings,
  }
}

/* ------------------------------------------------------------------ */
/* Aggregate qualification                                             */
/* ------------------------------------------------------------------ */

export interface SurveyCorridorQualification {
  readonly fixture: SurveyCorridorFixture
  readonly suspectFixture: SurveyCorridorFixture
  readonly suspect: SurveyCorridorSuspectReport
  readonly route: SurveyCorridorRouteReport
  readonly regeneration: SurveyCorridorRegenerationReport
  readonly triangles: SurveyCorridorTriangleCosts
  readonly exceptions: readonly SurveyCorridorIntentionalException[]
  readonly sourceUnchanged: boolean
}

/**
 * Full G8 qualification: repaired fixture route measurement, suspect
 * before/after pairs, diameter-change regeneration, triangle costs,
 * and a clone-isolation check that no helper mutated its source.
 */
export function qualifySurveyCorridor(
  options: SurveyCorridorOptions = {},
): SurveyCorridorQualification {
  const fixture = createSurveyCorridorFixture({ ...options, variant: 'repaired' })
  const sourceJson = JSON.stringify(fixture.document)
  const route = measureSurveyCorridorRoute(fixture)
  const regeneration = planSurveyCorridorArmorRegeneration(
    fixture,
    (options.diameter ?? DEFAULT_DIAMETER_M) * 1.25,
  )
  const suspectFixture = createSurveyCorridorFixture({ ...options, variant: 'suspect' })
  const suspect = measureSurveyCorridorSuspectPairs(suspectFixture)
  return {
    fixture,
    suspectFixture,
    suspect,
    route,
    regeneration,
    triangles: countSurveyCorridorTriangles(fixture.document),
    exceptions: fixture.registry.intentionalExceptions,
    sourceUnchanged: JSON.stringify(fixture.document) === sourceJson,
  }
}

/** G3 rows for one size report, severity-sorted (exposure order). */
export function surveyCorridorExposureRows(
  report: SurveyCorridorSizeReport,
): readonly DiagnosticEventRow[] {
  return report.exposure.events
}
