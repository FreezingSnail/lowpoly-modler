/**
 * W2: bind a procedural (longitudinal-loft) chain from its cross sections.
 *
 * Pure planner + transactional binder built on the existing pieces:
 * - cross sections come from the parametric loft recipe/generator
 *   (`procedural/parametricLoft.ts`): authored stations at strictly
 *   increasing axial `at`, sampled ring-major (`ring * segments + j`).
 * - weights are interpolated by *longitudinal* coordinate between
 *   adjacent controls only — never by spatial proximity — so a chain
 *   folded back near itself cannot leak far-station weight.
 * - persistence goes through the S3 skin transaction (`planSkinBind` /
 *   `applySkinBindPlan` in `partSkin.ts`); a failed/stale plan throws
 *   there and this module returns the input document untouched.
 * - regeneration safety uses the persisted longitudinal-loft recipe
 *   (`signature` + ownership ids) and a topology provenance record
 *   (segments/rings/caps/station `at`s). A ring-count/topology change
 *   refuses by default; the caller must opt into an explicit reviewed
 *   remap, in which case a dropped/added vertex report is produced.
 *   Ambiguous mapping (vertex-order drift vs recipe ownership) refuses.
 * - live regeneration that cannot guarantee provenance is offered as a
 *   *bake*: detach the recipe, keep the resolved geometry (and any
 *   vertex-id-keyed skin rows) frozen (`planLongitudinalLoftRecipeBake`).
 */
import type { ProjectDocument, Vec3 } from './document'
import {
  createLongitudinalLoftRecipeRecord,
  createParametricLoftPart,
  normalizeParametricLoftSpec,
  planLongitudinalLoftRecipeBake,
  sampleParametricLoft,
  type NormalizedParametricLoftSpec,
  type ParametricLoftError,
  type ParametricLoftInput,
} from './procedural/parametricLoft'
import { fnv1a64Hex } from './procedural/annularRecipe'
import { applySkinBindPlan, planSkinBind, skinRecordFor, type PartSkinRecord } from './partSkin'
import { makeRigidWeightRows, type SkinVertexWeightRowInput } from './skinDeformation'
import { applySkeletalConversion, planSkeletalConversion } from './skeletalRig'
import { createGroup, createPart, createProject } from './document'
import type { GroupRecord, PartRecord } from './document'

export { makeRigidWeightRows }

/** One authored cross section on the chain centerline. */
export interface ChainCrossSection {
  /** Centerline position in part-local meters. */
  center: Vec3
  /** Longitudinal coordinate; defaults to cumulative centerline distance. */
  longitudinal?: number
  /** Source station index (parametric adapter); informational. */
  stationIndex?: number
}

/** Ordered joint frame produced by the planner (part-local space). */
export interface ProceduralChainFrame {
  index: number
  bindingName: string
  longitudinal: number
  position: Vec3
  tangent: Vec3
  normal: Vec3
  binormal: Vec3
  /** Angle (degrees) from previous frame tangent; 0 for the first. */
  curvatureDegrees: number
  stationIndex: number
}

/** Adjacent-control interpolation for one sampled ring. */
export interface ProceduralRingWeights {
  ringIndex: number
  longitudinal: number
  influences: Array<{ bindingName: string; weight: number }>
}

/** Topology provenance: the verifiable part of a loft generation. */
export interface ProceduralTopologyProvenance {
  segments: number
  rings: number
  caps: boolean
  stationLongitudinals: readonly number[]
  /** Expanded per-gap subdivision schedule (optional on legacy records). */
  subdivisions?: readonly number[]
  /** Cumulative arc-length longitudinal of every sampled ring. */
  sampledRingLongitudinals?: readonly number[]
  /** FNV-1a over segments/rings/caps/subdivisions/station+ring arc longitudinals. */
  signature: string
}

export type ProceduralChainIssueCode =
  | 'too-few-sections'
  | 'repeated-station'
  | 'non-increasing-station'
  | 'non-finite-section'
  | 'invalid-control-count'
  | 'invalid-loft-spec'
  | 'topology-mismatch'
  | 'topology-changed'
  | 'ambiguous-mapping'
  | 'unknown-part'

export interface ProceduralChainIssue {
  code: ProceduralChainIssueCode
  message: string
}

export interface ProceduralChainCorePlan {
  ok: boolean
  issues: ProceduralChainIssue[]
  frames: ProceduralChainFrame[]
  ringWeights: ProceduralRingWeights[]
  controlLongitudinals: number[]
  totalLongitudinal: number
}

export interface ChainPlannerOptions {
  /** Binding-name prefix; frames are `${prefix}_${index}`. Default `joint`. */
  bindingPrefix?: string
  /** Explicit binding names (length must equal control count). */
  bindingNames?: readonly string[]
  /**
   * Control count. Default: one control per section. When set, controls
   * are spaced evenly in longitudinal distance (ends inclusive) and
   * their centers interpolated along the section polyline.
   */
  controlCount?: number
}

const EPS = 1e-9

type V = { x: number; y: number; z: number }
const sub = (a: V, b: V): V => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z })
const add = (a: V, b: V): V => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z })
const scale = (a: V, s: number): V => ({ x: a.x * s, y: a.y * s, z: a.z * s })
const dot = (a: V, b: V): number => a.x * b.x + a.y * b.y + a.z * b.z
const cross = (a: V, b: V): V => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
})
const len = (a: V): number => Math.hypot(a.x, a.y, a.z)
function normalize(a: V, fallback: V): V {
  const l = len(a)
  if (!(l > EPS) || !Number.isFinite(l)) return { ...fallback }
  return scale(a, 1 / l)
}
function angleDegrees(a: V, b: V): number {
  const d = Math.min(1, Math.max(-1, dot(normalize(a, { x: 1, y: 0, z: 0 }), normalize(b, { x: 1, y: 0, z: 0 }))))
  return (Math.acos(d) * 180) / Math.PI
}

/** Segment index + fraction for a longitudinal coordinate (adjacent only). */
function locate(s: number, knots: readonly number[]): { segment: number; fraction: number } {
  if (s <= knots[0]) return { segment: 0, fraction: 0 }
  const last = knots.length - 1
  if (s >= knots[last]) return { segment: Math.max(0, last - 1), fraction: 1 }
  for (let i = 0; i < last; i += 1) {
    if (s >= knots[i] && s <= knots[i + 1]) {
      const span = knots[i + 1] - knots[i]
      return { segment: i, fraction: span > 0 ? (s - knots[i]) / span : 0 }
    }
  }
  return { segment: last - 1, fraction: 1 }
}

function interpolateCenter(sections: readonly ChainCrossSection[], longs: readonly number[], s: number): V {
  const { segment, fraction } = locate(s, longs)
  const a = sections[segment].center
  const b = sections[Math.min(segment + 1, sections.length - 1)].center
  return add(a, scale(sub(b, a), fraction))
}

/**
 * Core chain planner from cross sections. Weights depend only on the
 * longitudinal coordinate, so spatially-close but longitudinally-far
 * rings (a fold near itself) never exchange influence.
 */
export function planChainFromCrossSections(
  sectionsInput: readonly ChainCrossSection[],
  ringLongitudinals: readonly number[],
  options: ChainPlannerOptions = {},
): ProceduralChainCorePlan {
  const issues: ProceduralChainIssue[] = []
  const fail = (code: ProceduralChainIssueCode, message: string): ProceduralChainCorePlan => {
    issues.push({ code, message })
    return { ok: false, issues, frames: [], ringWeights: [], controlLongitudinals: [], totalLongitudinal: 0 }
  }
  if (sectionsInput.length < 2) {
    return fail('too-few-sections', `procedural chain needs at least 2 cross sections, got ${sectionsInput.length}`)
  }
  for (let i = 0; i < sectionsInput.length; i += 1) {
    const c = sectionsInput[i].center
    if (![c.x, c.y, c.z].every(Number.isFinite)) {
      return fail('non-finite-section', `cross section ${i} has a non-finite center`)
    }
    if (sectionsInput[i].longitudinal !== undefined && !Number.isFinite(sectionsInput[i].longitudinal)) {
      return fail('non-finite-section', `cross section ${i} has a non-finite longitudinal coordinate`)
    }
  }
  const longs: number[] = []
  let acc = 0
  for (let i = 0; i < sectionsInput.length; i += 1) {
    if (sectionsInput[i].longitudinal !== undefined) acc = sectionsInput[i].longitudinal!
    else if (i > 0) acc += len(sub(sectionsInput[i].center, sectionsInput[i - 1].center))
    longs.push(acc)
  }
  const hasExplicit = sectionsInput.some((s) => s.longitudinal !== undefined)
  for (let i = 1; i < longs.length; i += 1) {
    const d = longs[i] - longs[i - 1]
    if (d === 0) {
      return fail(hasExplicit ? 'repeated-station' : 'repeated-station',
        `repeated station at longitudinal ${longs[i]} (sections ${i - 1} and ${i}); remove the duplicate or offset it — weights would be ambiguous`)
    }
    if (!(d > 0)) {
      return fail('non-increasing-station', `station longitudinals must strictly increase (sections ${i - 1}→${i}: ${longs[i - 1]} → ${longs[i]})`)
    }
  }
  const total = longs[longs.length - 1] - longs[0]
  if (!(total > EPS)) return fail('repeated-station', 'cross sections span zero longitudinal distance')

  const controlCount = options.controlCount ?? sectionsInput.length
  if (!Number.isInteger(controlCount) || controlCount < 2 || controlCount > 64) {
    return fail('invalid-control-count', `controlCount must be an integer in 2..64, got ${options.controlCount}`)
  }
  if (options.bindingNames !== undefined && options.bindingNames.length !== controlCount) {
    return fail('invalid-control-count', `bindingNames has ${options.bindingNames.length} entries for ${controlCount} controls`)
  }
  const prefix = options.bindingPrefix ?? 'joint'
  const bindingOf = (i: number): string => options.bindingNames?.[i] ?? `${prefix}_${i}`

  const authoredMode = options.controlCount === undefined
  const controlLongitudinals: number[] = authoredMode
    ? [...longs]
    : Array.from({ length: controlCount }, (_, i) => longs[0] + (total * i) / (controlCount - 1))
  const centers: V[] = controlLongitudinals.map((s) => (authoredMode
    ? { ...sectionsInput[controlLongitudinals.indexOf(s)].center }
    : interpolateCenter(sectionsInput, longs, s)))
  const stationIndexOf = authoredMode
    ? controlLongitudinals.map((_, i) => i)
    : controlLongitudinals.map((s) => locate(s, longs).segment)

  // Tangents (central differences in section order — fold-safe) and
  // parallel-transported normals: project the previous normal onto the
  // plane perpendicular to the new tangent, so orientation is stable
  // across bends instead of twisting with spatial proximity.
  const tangents: V[] = centers.map((_, i) => {
    const a = centers[Math.max(0, i - 1)]
    const b = centers[Math.min(centers.length - 1, i + 1)]
    return normalize(sub(b, a), sub(centers[Math.min(1, i)], centers[0]))
  })
  const frames: ProceduralChainFrame[] = []
  let normal: V | null = null
  for (let i = 0; i < centers.length; i += 1) {
    const t = tangents[i]
    if (normal === null) {
      const seed: V = Math.abs(t.y) < 0.9 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 }
      normal = normalize(sub(seed, scale(t, dot(seed, t))), { x: 1, y: 0, z: 0 })
    } else {
      const projected = sub(normal, scale(t, dot(normal, t)))
      normal = len(projected) > EPS
        ? normalize(projected, normal)
        : normalize(cross(t, { x: 0, y: 1, z: 0 }), { x: 1, y: 0, z: 0 })
    }
    const binormal = normalize(cross(t, normal), { x: 0, y: 0, z: 1 })
    frames.push({
      index: i,
      bindingName: bindingOf(i),
      longitudinal: controlLongitudinals[i],
      position: { ...centers[i] },
      tangent: t,
      normal: { ...normal },
      binormal,
      curvatureDegrees: i === 0 ? 0 : angleDegrees(tangents[i - 1], t),
      stationIndex: stationIndexOf[i],
    })
  }

  const ringWeights: ProceduralRingWeights[] = ringLongitudinals.map((s, ringIndex) => {
    const { segment, fraction } = locate(s, controlLongitudinals)
    const a = frames[segment]
    const b = frames[Math.min(segment + 1, frames.length - 1)]
    const influences: ProceduralRingWeights['influences'] = []
    if (fraction <= 0 || segment === frames.length - 1) influences.push({ bindingName: a.bindingName, weight: 1 })
    else if (fraction >= 1) influences.push({ bindingName: b.bindingName, weight: 1 })
    else {
      influences.push({ bindingName: a.bindingName, weight: 1 - fraction })
      influences.push({ bindingName: b.bindingName, weight: fraction })
    }
    return { ringIndex, longitudinal: s, influences }
  })

  return { ok: true, issues, frames, ringWeights, controlLongitudinals, totalLongitudinal: total }
}

// ── Parametric-loft adapter ────────────────────────────────────────────────

function stationCenter(spec: NormalizedParametricLoftSpec, i: number): Vec3 {
  const st = spec.stations[i]
  if (spec.axis === 'x') return { x: st.at, y: st.offsetX, z: st.offsetY }
  if (spec.axis === 'y') return { x: st.offsetY, y: st.at, z: st.offsetX }
  return { x: st.offsetX, y: st.offsetY, z: st.at }
}

const round12 = (xs: readonly number[]): number[] => xs.map((x) => Number(x.toFixed(12)))

/** Ring centroids (per-ring vertex average) from sampled loft positions. */
function ringCentroidsFromVertices(vertices: readonly Vec3[] | readonly { x: number; y: number; z: number }[], rings: number, segments: number): Vec3[] {
  const out: Vec3[] = []
  for (let r = 0; r < rings; r += 1) {
    let x = 0, y = 0, z = 0
    for (let j = 0; j < segments; j += 1) {
      const v = vertices[r * segments + j] as { x: number; y: number; z: number }
      x += v.x; y += v.y; z += v.z
    }
    out.push({ x: x / segments, y: y / segments, z: z / segments })
  }
  return out
}

/**
 * Cumulative 3D centerline (arc-length) station distance along the
 * sampled loft ring centroids — includes section offsets, so bent /
 * folded / offset lofts weight by actual path length, not axial `at`.
 */
export function arcLengthLongitudinals(spec: NormalizedParametricLoftSpec): {
  stationLongitudinals: number[]
  ringLongitudinals: number[]
  ringCenters: Vec3[]
} {
  let ringCenters: Vec3[]
  try {
    const sampled = sampleParametricLoft(spec)
    ringCenters = ringCentroidsFromVertices(sampled.vertices.map((v) => ({ x: v[0], y: v[1], z: v[2] })), spec.rings, spec.segments)
  } catch {
    // Fallback: linear axial interpolation between authored centers.
    ringCenters = []
    let ring = 0
    for (let i = 0; i < spec.stations.length; i += 1) {
      const steps = i < spec.subdivisions.length ? spec.subdivisions[i] : 1
      const a = stationCenter(spec, i)
      const b = stationCenter(spec, Math.min(i + 1, spec.stations.length - 1))
      for (let k = 0; k < steps; k += 1) {
        if (i > 0 && k === 0) continue
        const f = steps === 0 ? 0 : k / steps
        ringCenters.push({ x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f })
      }
      ring += steps
      void ring
    }
    while (ringCenters.length < spec.rings) ringCenters.push({ ...stationCenter(spec, spec.stations.length - 1) })
    ringCenters = ringCenters.slice(0, spec.rings)
  }
  const ringLongitudinals: number[] = [0]
  for (let i = 1; i < ringCenters.length; i += 1) ringLongitudinals.push(ringLongitudinals[i - 1] + len(sub(ringCenters[i], ringCenters[i - 1])))
  const stationLongitudinals: number[] = []
  let idx = 0
  for (let i = 0; i < spec.stations.length; i += 1) {
    stationLongitudinals.push(ringLongitudinals[Math.min(idx, ringLongitudinals.length - 1)] ?? 0)
    idx += spec.subdivisions[i] ?? (i < spec.stations.length - 1 ? 1 : 0)
  }
  return { stationLongitudinals, ringLongitudinals, ringCenters }
}

export function proceduralTopologyProvenance(
  spec: NormalizedParametricLoftSpec,
  stationLongitudinals?: readonly number[],
  sampledRingLongitudinals?: readonly number[],
): ProceduralTopologyProvenance {
  const arc = sampledRingLongitudinals === undefined || stationLongitudinals === undefined
    ? arcLengthLongitudinals(spec)
    : null
  const stations = round12(stationLongitudinals ?? arc!.stationLongitudinals)
  const ringsLongs = round12(sampledRingLongitudinals ?? arc!.ringLongitudinals)
  // Hash the EXPANDED per-gap subdivision schedule + sampled ring
  // longitudinals, not just totals: [2,1,3,1] vs [3,1,2,1] (same total,
  // same stations) produce different ring distributions/weights.
  const signature = fnv1a64Hex(JSON.stringify({
    segments: spec.segments,
    rings: spec.rings,
    caps: spec.caps,
    subdivisions: [...spec.subdivisions],
    stations,
    sampledRingLongitudinals: ringsLongs,
  }))
  return {
    segments: spec.segments, rings: spec.rings, caps: spec.caps,
    stationLongitudinals: [...stations], subdivisions: [...spec.subdivisions],
    sampledRingLongitudinals: [...ringsLongs], signature,
  }
}

export interface ProceduralChainPlan {
  ok: boolean
  issues: ProceduralChainIssue[]
  core: ProceduralChainCorePlan | null
  spec: NormalizedParametricLoftSpec | null
  sampledAts: number[]
  provenance: ProceduralTopologyProvenance | null
  /** part-local ring-major vertex count the plan was made for. */
  expectedVertexCount: number
}

/** Plan a chain directly from existing longitudinal-loft recipe input. */
export function planProceduralChain(
  input: ParametricLoftInput,
  options: ChainPlannerOptions = {},
): ProceduralChainPlan {
  // Repeated/non-increasing stations are reported by the chain planner
  // (not the loft normalizer's throw) so callers get a clean refusal.
  const pre: ProceduralChainIssue[] = []
  const ats = (input.stations ?? []).map((s) => s?.at)
  for (let i = 1; i < ats.length; i += 1) {
    if (ats[i] === ats[i - 1]) pre.push({ code: 'repeated-station', message: `stations ${i - 1} and ${i} repeat at=${ats[i]}; remove the duplicate — ring weights would be ambiguous` })
  }
  if (pre.length) return { ok: false, issues: pre, core: null, spec: null, sampledAts: [], provenance: null, expectedVertexCount: 0 }

  let spec: NormalizedParametricLoftSpec
  try {
    spec = normalizeParametricLoftSpec(input)
  } catch (error) {
    const e = error as ParametricLoftError
    return {
      ok: false,
      issues: [{ code: 'invalid-loft-spec', message: e?.message ?? String(error) }],
      core: null, spec: null, sampledAts: [], provenance: null, expectedVertexCount: 0,
    }
  }
  let sampledAts: number[]
  let arc: ReturnType<typeof arcLengthLongitudinals>
  try {
    sampledAts = sampleParametricLoft(spec).ats
    arc = arcLengthLongitudinals(spec)
  } catch (error) {
    const e = error as ParametricLoftError
    return {
      ok: false,
      issues: [{ code: 'invalid-loft-spec', message: e?.message ?? String(error) }],
      core: null, spec, sampledAts: [], provenance: null, expectedVertexCount: 0,
    }
  }
  // Weights use cumulative 3D centerline arc length (incl. offsets),
  // NOT axial `at - at0`: bent/offset centerlines have longer paths.
  const sections: ChainCrossSection[] = spec.stations.map((_, i) => ({
    center: stationCenter(spec, i),
    longitudinal: arc.stationLongitudinals[i],
    stationIndex: i,
  }))
  const core = planChainFromCrossSections(sections, arc.ringLongitudinals, options)
  if (!core.ok) {
    return { ok: false, issues: core.issues, core, spec, sampledAts, provenance: null, expectedVertexCount: 0 }
  }
  return {
    ok: true,
    issues: [],
    core,
    spec,
    sampledAts,
    provenance: proceduralTopologyProvenance(spec, arc.stationLongitudinals, arc.ringLongitudinals),
    expectedVertexCount: spec.rings * spec.segments,
  }
}

/** Topology identity of a persisted recipe, for change detection. */
export function provenanceOfRecipeParams(params: {
  segments: number
  caps: boolean
  subdivisions: readonly number[] | number
  stations: readonly { at: number; offsetX?: number; offsetY?: number; width?: number }[]
  axis?: string
  interpolation?: string
}): ProceduralTopologyProvenance {
  const gapCount = Math.max(0, params.stations.length - 1)
  const subdivisions: number[] = Array.isArray(params.subdivisions)
    ? [...(params.subdivisions as readonly number[])]
    : Array.from({ length: gapCount }, () => params.subdivisions as number)
  while (subdivisions.length < gapCount) subdivisions.push(1)
  // Preferred path: normalize+sample the real recipe spec so the hash
  // matches `proceduralTopologyProvenance(spec)` bit-for-bit (expanded
  // schedule + arc-length ring/station longitudinals incl. offsets).
  try {
    const spec = normalizeParametricLoftSpec({
      stations: params.stations.map((s): ParametricLoftInput['stations'][number] => {
        const r = s as unknown as Record<string, unknown>
        const station: Record<string, unknown> = {
          at: s.at, width: (r.width as number | undefined) ?? 1,
          offsetX: s.offsetX ?? 0, offsetY: s.offsetY ?? 0,
        }
        if (r.upperHeight !== undefined) { station.upperHeight = r.upperHeight; station.lowerHeight = r.lowerHeight }
        else station.height = (r.height as number | undefined) ?? 1
        if (r.exponent !== undefined) station.exponent = r.exponent
        if (r.shape !== undefined) station.shape = r.shape
        if (r.rotationDegrees !== undefined) station.rotationDegrees = r.rotationDegrees
        if (r.out !== undefined) station.out = r.out
        if (r.in !== undefined) station.in = r.in
        return station as unknown as ParametricLoftInput['stations'][number]
      }),
      segments: params.segments,
      axis: (params.axis as 'x' | 'y' | 'z' | undefined) ?? 'z',
      interpolation: (params.interpolation as 'linear' | 'smooth' | 'catmull-rom' | 'bezier' | undefined) ?? 'linear',
      subdivisions,
      caps: params.caps,
    })
    return proceduralTopologyProvenance(spec)
  } catch {
    const total = subdivisions.reduce((a, b) => a + b, 0)
    const at0 = params.stations[0]?.at ?? 0
    const stationLongitudinals = params.stations.map((s) => s.at - at0)
    const rings = total + 1
    // Axial sampled schedule (expanded) for the fallback path.
    const sampledRingLongitudinals: number[] = [0]
    for (let i = 0; i < gapCount; i += 1) {
      const a = stationLongitudinals[i], b = stationLongitudinals[i + 1]
      for (let k = 1; k <= (subdivisions[i] ?? 1); k += 1) sampledRingLongitudinals.push(a + ((b - a) * k) / (subdivisions[i] ?? 1))
    }
    const stationsR = round12(stationLongitudinals), ringsR = round12(sampledRingLongitudinals)
    return {
      segments: params.segments, rings, caps: params.caps, stationLongitudinals: stationsR,
      subdivisions, sampledRingLongitudinals: ringsR,
      signature: fnv1a64Hex(JSON.stringify({ segments: params.segments, rings, caps: params.caps, subdivisions, stations: stationsR, sampledRingLongitudinals: ringsR })),
    }
  }
}

// ── Part binding ───────────────────────────────────────────────────────────

export type ProceduralBindMode = 'verified' | 'reviewed-remap' | 'transient' | 'rigid-attachment'

/** One new vertex expressed as interpolation over old (previous) vertices. */
export interface ProceduralRemapMappingEntry {
  newVertexId: string
  sources: Array<{ vertexId: string; weight: number }>
}

/** Verified old→new mapping required for any reviewed remap. */
export interface ProceduralReviewedRemap {
  mapping: readonly ProceduralRemapMappingEntry[]
}

export interface ProceduralRemapReport {
  previousVertexCount: number | null
  currentVertexCount: number
  droppedVertexIds: string[]
  addedVertexIds: string[]
  /** Old ids not referenced by any mapping source (mass lost in remap). */
  droppedSourceVertexIds: string[]
  mapping: ProceduralRemapMappingEntry[]
  /** Fraction of previous vertices unused as sources (0..1); 0 when no previous set. */
  lossFraction: number
  sourceVertexCount: number
}

export interface ProceduralChainPartPlan {
  ok: boolean
  mode: ProceduralBindMode | null
  issues: ProceduralChainIssue[]
  chain: ProceduralChainPlan | null
  partId: string
  /** Complete weight rows keyed by the part's current source vertex ids. */
  rows: SkinVertexWeightRowInput[]
  remapReport: ProceduralRemapReport | null
  /** True when a persisted recipe owns this part (bake is meaningful). */
  hasRecipe: boolean
  /** Internally captured request so the binder can recompute/verify. */
  bindRequest?: ProceduralBindRequest
  /** Rigid attachment target joint (mode 'rigid-attachment' only). */
  rigidBindingName?: string
}

export interface ProceduralBindRequest {
  input: ParametricLoftInput
  chainOptions: ChainPlannerOptions
  expectedProvenance?: ProceduralTopologyProvenance
  expectedVertexIds?: readonly string[]
  expectedVertexPositions?: readonly { id: string; position: Vec3 }[]
  reviewedRemap?: ProceduralReviewedRemap
}

export interface BindProceduralChainOptions extends ChainPlannerOptions {
  /** Previous topology provenance the caller reviewed the bind against. */
  expectedProvenance?: ProceduralTopologyProvenance
  /** Previous vertex ids, for the dropped/added remap report. */
  expectedVertexIds?: readonly string[]
  /**
   * Verified old→new remap (mapping + interpolation coefficients).
   * A bare boolean is refused: topology/ownership changes need an
   * explicit per-vertex mapping, otherwise no rows are produced.
   */
  reviewedRemap?: ProceduralReviewedRemap | boolean
  /** Previous vertex positions, for geometric mapping verification. */
  expectedVertexPositions?: readonly { id: string; position: Vec3 }[]
  /** @deprecated Transient plans are preview-only and never persist. */
  allowTransient?: boolean
}

function longitudinalRecipeOf(document: ProjectDocument, partId: string) {
  return (document.recipes ?? []).find(
    (r): r is Extract<typeof r, { kind: 'longitudinal-loft' }> =>
      r.kind === 'longitudinal-loft' && r.partId === partId,
  )
}

/**
 * Plan weight rows for one existing loft part. Provenance is verified
 * against the persisted recipe (topology + ownership order) and/or the
 * caller's expected provenance; a ring-count change refuses unless
 * `reviewedRemap` is set. Pure — never mutates the document.
 */
export function planProceduralChainForPart(
  document: ProjectDocument,
  partId: string,
  input: ParametricLoftInput,
  options: BindProceduralChainOptions = {},
): ProceduralChainPartPlan {
  const base = { partId, rows: [] as SkinVertexWeightRowInput[], remapReport: null, hasRecipe: false }
  const part = document.parts.find((p) => p.id === partId)
  const recipe = part ? longitudinalRecipeOf(document, partId) : undefined
  if (!part) {
    return { ...base, ok: false, mode: null, chain: null, hasRecipe: false,
      issues: [{ code: 'unknown-part', message: `unknown part "${partId}"` }] }
  }
  const chain = planProceduralChain(input, options)
  if (!chain.ok || !chain.core || !chain.provenance || !chain.spec) {
    return { ...base, ok: false, mode: null, chain, hasRecipe: recipe !== undefined, issues: chain.issues }
  }
  const vertCount = part.mesh.vertices.length
  if (vertCount !== chain.expectedVertexCount) {
    return { ...base, ok: false, mode: null, chain, hasRecipe: recipe !== undefined,
      issues: [{ code: 'topology-mismatch',
        message: `part "${partId}" has ${vertCount} vertices but the planned loft has ${chain.expectedVertexCount} (${chain.spec.rings} rings × ${chain.spec.segments} segments); regenerate/bake the part for the planned spec first — weights are not guessed across a count change` }] }
  }

  // Topology-change gate (recipe provenance and/or caller expectation).
  const expected: ProceduralTopologyProvenance[] = []
  if (options.expectedProvenance) expected.push(options.expectedProvenance)
  if (recipe) expected.push(provenanceOfRecipeParams(recipe.params))
  const topologyChanged = expected.some((e) => e.signature !== chain.provenance!.signature)

  // Ownership order gate: vertex ids must match recipe ownership in
  // ring-major order, else the ring→vertex map is ambiguous.
  let ownershipDrift = false
  if (recipe) {
    const owned = recipe.ownership.vertexIds
    ownershipDrift = owned.length !== vertCount
      || owned.some((id, i) => id !== part.mesh.vertices[i].id)
  }
  // Verified remap required for ANY topology/ownership change. A bare
  // `reviewedRemap: true` (or absent mapping) blindly bypassing drift is refused.
  let verifiedMapping: ProceduralRemapMappingEntry[] | null = null
  if (topologyChanged || ownershipDrift) {
    const remap = options.reviewedRemap
    const why = ownershipDrift
      ? `part "${partId}" vertex ids no longer match its loft recipe ownership order; the ring→vertex map is ambiguous`
      : `loft topology changed (ring count/segments/caps/stations) since the reviewed provenance; binding by guessed correspondence would be unsafe`
    const refuse = (msg: string) => ({ ...base, ok: false, mode: null, chain, hasRecipe: recipe !== undefined,
      issues: [{ code: (ownershipDrift ? 'ambiguous-mapping' : 'topology-changed') as ProceduralChainIssueCode, message: `${why}; ${msg}` }] })
    if (!remap || typeof remap !== 'object' || !Array.isArray(remap.mapping)) {
      return refuse(`supply reviewedRemap:{mapping} with verified old→new interpolation coefficients for every new vertex, or bake the part to freeze its current geometry`)
    }
    const prevIdsForMap = options.expectedVertexIds ?? recipe?.ownership.vertexIds ?? []
    const prevSetForMap = new Set(prevIdsForMap)
    const curIdsForMap = part.mesh.vertices.map((v) => v.id)
    const curSetForMap = new Set(curIdsForMap)
    const seenNew = new Set<string>()
    const posById = new Map((options.expectedVertexPositions ?? []).map((v) => [v.id, v.position]))
    for (const entry of remap.mapping) {
      if (!curSetForMap.has(entry.newVertexId)) return refuse(`remap mapping names unknown new vertex "${entry.newVertexId}"`)
      if (seenNew.has(entry.newVertexId)) return refuse(`remap mapping repeats new vertex "${entry.newVertexId}"`)
      seenNew.add(entry.newVertexId)
      if (!entry.sources?.length) return refuse(`remap mapping for "${entry.newVertexId}" has no sources`)
      const srcIds = new Set<string>()
      let sum = 0
      for (const s of entry.sources) {
        if (!(s.weight > 0) || !Number.isFinite(s.weight)) return refuse(`remap coefficient for "${s.vertexId}"→"${entry.newVertexId}" must be finite and > 0`)
        if (prevIdsForMap.length && !prevSetForMap.has(s.vertexId)) return refuse(`remap source "${s.vertexId}" is not a previous vertex`)
        if (srcIds.has(s.vertexId)) return refuse(`remap mapping for "${entry.newVertexId}" repeats source "${s.vertexId}"`)
        srcIds.add(s.vertexId); sum += s.weight
      }
      if (Math.abs(sum - 1) > 1e-9) return refuse(`remap coefficients for "${entry.newVertexId}" sum to ${sum}, not 1`)
      // Geometric verification when previous positions are supplied:
      // weighted source positions must reproduce the new vertex position.
      if (posById.size) {
        const nv = part.mesh.vertices.find((v) => v.id === entry.newVertexId)!
        let px = 0, py = 0, pz = 0, okPos = true
        for (const s of entry.sources) {
          const p = posById.get(s.vertexId)
          if (!p) { okPos = false; break }
          px += p.x * s.weight; py += p.y * s.weight; pz += p.z * s.weight
        }
        if (!okPos) return refuse(`remap source position missing for "${entry.newVertexId}"`)
        const d = Math.hypot(px - nv.position.x, py - nv.position.y, pz - nv.position.z)
        if (d > 1e-4) return refuse(`remap mapping for "${entry.newVertexId}" does not verify geometrically (interpolated previous positions are ${d.toFixed(6)}m from the new vertex)`)
        // Ring-order verification: weighted previous index must sit near the
        // proportional previous index for this new vertex — an identity map
        // under reordered rings passes position-per-id but fails order here.
        const prevIndex = new Map(prevIdsForMap.map((id, i) => [id, i]))
        if (prevIndex.size) {
          let wIdx = 0
          for (const s of entry.sources) wIdx += (prevIndex.get(s.vertexId) ?? -1) * s.weight
          const newIdx = part.mesh.vertices.findIndex((v) => v.id === entry.newVertexId)
          const expectedIdx = curIdsForMap.length > 1 && prevIdsForMap.length > 1
            ? (newIdx / (curIdsForMap.length - 1)) * (prevIdsForMap.length - 1) : wIdx
          if (Math.abs(wIdx - expectedIdx) > chain.spec.segments * 1.5) {
            return refuse(`remap mapping for "${entry.newVertexId}" fails ring-order verification (source index ${wIdx.toFixed(1)} vs expected ~${expectedIdx.toFixed(1)}; possible reordered rings)`)
          }
        }
      } else if (prevSetForMap.has(entry.newVertexId)) {
        // Without positions, a surviving id must map to itself.
        if (!(entry.sources.length === 1 && entry.sources[0].vertexId === entry.newVertexId && Math.abs(entry.sources[0].weight - 1) <= 1e-12)) {
          return refuse(`remap mapping for surviving vertex "${entry.newVertexId}" must be the identity coefficient`)
        }
      }
    }
    for (const id of curIdsForMap) if (!seenNew.has(id)) return refuse(`remap mapping omits new vertex "${id}"`)
    verifiedMapping = remap.mapping.map((e) => ({ newVertexId: e.newVertexId, sources: e.sources.map((s: { vertexId: string; weight: number }) => ({ vertexId: s.vertexId, weight: s.weight })) }))
  }

  const rows: SkinVertexWeightRowInput[] = []
  for (const ring of chain.core.ringWeights) {
    for (let j = 0; j < chain.spec.segments; j += 1) {
      const vertex = part.mesh.vertices[ring.ringIndex * chain.spec.segments + j]
      rows.push({
        vertexId: vertex.id,
        influences: ring.influences.map((inf) => ({ bindingName: inf.bindingName, weight: inf.weight })),
      })
    }
  }
  // Determinism/validity self-check (sums are exact by construction).
  for (const row of rows) {
    const sum = row.influences.reduce((a, i) => a + i.weight, 0)
    if (Math.abs(sum - 1) > 1e-9 || row.influences.some((i) => !(i.weight > 0))) {
      return { ...base, ok: false, mode: null, chain, hasRecipe: recipe !== undefined,
        issues: [{ code: 'ambiguous-mapping', message: `planned row for vertex "${row.vertexId}" does not sum to 1 (got ${sum}); refusing to bind` }] }
    }
  }

  let mode: ProceduralBindMode = 'transient'
  let remapReport: ProceduralRemapReport | null = null
  if (topologyChanged || ownershipDrift) {
    mode = 'reviewed-remap'
    const prevIds = options.expectedVertexIds ?? recipe?.ownership.vertexIds ?? []
    const prevSet = new Set(prevIds)
    const curIds = part.mesh.vertices.map((v) => v.id)
    const curSet = new Set(curIds)
    const usedSources = new Set((verifiedMapping ?? []).flatMap((e) => e.sources.map((s) => s.vertexId)))
    const droppedSourceVertexIds = prevIds.filter((id) => !usedSources.has(id))
    remapReport = {
      previousVertexCount: prevIds.length ? prevIds.length : null,
      currentVertexCount: curIds.length,
      droppedVertexIds: prevIds.filter((id) => !curSet.has(id)),
      addedVertexIds: curIds.filter((id) => !prevSet.has(id)),
      droppedSourceVertexIds,
      mapping: verifiedMapping ?? [],
      lossFraction: prevIds.length ? droppedSourceVertexIds.length / prevIds.length : 0,
      sourceVertexCount: usedSources.size,
    }
  } else if (recipe) {
    // 'verified' requires in-document recipe provenance. Caller-supplied
    // expectedProvenance alone is NOT internal verification → transient.
    mode = 'verified'
  }
  const bindRequest: ProceduralBindRequest = {
    input, chainOptions: options,
    ...(options.expectedProvenance ? { expectedProvenance: options.expectedProvenance } : {}),
    ...(options.expectedVertexIds ? { expectedVertexIds: options.expectedVertexIds } : {}),
    ...(options.expectedVertexPositions ? { expectedVertexPositions: options.expectedVertexPositions } : {}),
    ...(verifiedMapping ? { reviewedRemap: { mapping: verifiedMapping } } : {}),
  }
  return { ok: true, mode, issues: [], chain, partId, rows, remapReport, hasRecipe: recipe !== undefined, bindRequest }
}

export interface ProceduralBindResult {
  ok: boolean
  document: ProjectDocument
  mode: ProceduralBindMode | null
  record: PartSkinRecord | null
  errors: string[]
}

/**
 * Persist a part plan through the S3 transaction. Rollback is total:
 * on any refusal (unverified provenance, stale plan, invalid rows)
 * the returned document is the input document itself.
 */
const rowsEqual = (a: readonly SkinVertexWeightRowInput[], b: readonly SkinVertexWeightRowInput[]): boolean =>
  a.length === b.length && a.every((r, i) => {
    const o = b[i]
    return r.vertexId === o.vertexId && r.influences.length === o.influences.length
      && r.influences.every((inf, k) => inf.bindingName === o.influences[k].bindingName && Math.abs(inf.weight - o.influences[k].weight) <= 1e-12)
  })

/**
 * Persist a part plan through the S3 transaction. Rollback is total.
 * The binder NEVER trusts a caller-built plan: for verified /
 * reviewed-remap modes it recomputes the plan from the captured
 * request against the CURRENT document (recipe provenance, ownership,
 * mapping) and requires identical mode/provenance/rows. Transient
 * plans are preview-only and never persist (allowTransient ignored).
 */
export function bindProceduralChain(
  document: ProjectDocument,
  partPlan: ProceduralChainPartPlan,
  _options: { allowTransient?: boolean } = {},
): ProceduralBindResult {
  const refuse = (errors: string[]): ProceduralBindResult =>
    ({ ok: false, document, mode: partPlan.mode, record: null, errors })
  if (!partPlan.ok) return refuse(partPlan.issues.map((i) => i.message))
  if (partPlan.mode === 'transient') {
    return refuse([`part "${partPlan.partId}" has no internally verified loft provenance (no matching document recipe); transient rows are preview-only and never persist — regenerate with a recipe first, or bake`])
  }
  if (partPlan.mode === 'rigid-attachment') {
    const rigid = partPlan.rigidBindingName
      ? attachRigidPartToJoint(document, partPlan.partId, partPlan.rigidBindingName)
      : null
    if (!rigid?.ok) return refuse(rigid?.errors ?? ['rigid attachment plan missing bindingName'])
    return { ok: true, document: rigid.document, mode: 'rigid-attachment', record: null, errors: [] }
  }
  if (partPlan.mode !== 'verified' && partPlan.mode !== 'reviewed-remap') {
    return refuse([`unrecognized bind mode "${String(partPlan.mode)}"`])
  }
  const req = partPlan.bindRequest
  if (!req) {
    return refuse([`refusing caller-built "${partPlan.mode}" plan for part "${partPlan.partId}": no internally captured bind request; re-plan via planProceduralChainForPart`])
  }
  const recomputed = planProceduralChainForPart(document, partPlan.partId, req.input, {
    ...req.chainOptions,
    ...(req.expectedProvenance ? { expectedProvenance: req.expectedProvenance } : {}),
    ...(req.expectedVertexIds ? { expectedVertexIds: req.expectedVertexIds } : {}),
    ...(req.expectedVertexPositions ? { expectedVertexPositions: req.expectedVertexPositions } : {}),
    ...(req.reviewedRemap ? { reviewedRemap: req.reviewedRemap } : {}),
  })
  if (!recomputed.ok) return refuse([`bind recomputation refused: ${recomputed.issues.map((i) => i.message).join('; ')}`])
  if (recomputed.mode !== partPlan.mode) {
    return refuse([`bind recomputation mismatch: plan claims mode "${partPlan.mode}" but current document verifies as "${recomputed.mode}" (forged or stale plan)`])
  }
  if (recomputed.chain?.provenance?.signature !== partPlan.chain?.provenance?.signature) {
    return refuse(['bind recomputation mismatch: provenance signature differs from plan (forged or stale plan)'])
  }
  if (!rowsEqual(recomputed.rows, partPlan.rows)) {
    return refuse(['bind recomputation mismatch: weight rows differ from plan (forged or tampered plan)'])
  }
  try {
    const plan = planSkinBind(document, partPlan.partId, partPlan.rows)
    if (!plan.ok) return refuse([...plan.errors])
    const next = applySkinBindPlan(document, plan)
    return { ok: true, document: next, mode: partPlan.mode, record: skinRecordFor(next, partPlan.partId) ?? null, errors: [] }
  } catch (error) {
    return refuse([error instanceof Error ? error.message : String(error)])
  }
}

/**
 * Supported rigid attachment: a separate part parented (directly or
 * via descendants) under the joint group bound to `bindingName`.
 * No skin record is created — the part moves rigidly with the bone
 * hierarchy (and in skeletal export). Returns the document unchanged
 * when already attached; refuses otherwise (nothing is reparented
 * implicitly, which would jump world placement).
 */
export function attachRigidPartToJoint(
  document: ProjectDocument,
  partId: string,
  bindingName: string,
): { ok: boolean; document: ProjectDocument; errors: string[] } {
  const part = document.parts.find((p) => p.id === partId)
  if (!part) return { ok: false, document, errors: [`unknown part "${partId}"`] }
  const control = (document.sharedRig?.controls ?? []).find((c) => c.bindingName === bindingName)
  if (!control) return { ok: false, document, errors: [`no skeletal control binding "${bindingName}" in document shared rig`] }
  const groupById = new Map(document.groups.map((g) => [g.id, g]))
  let cursor: string | null | undefined = part.parentGroupId
  const seen = new Set<string>()
  while (cursor && !seen.has(cursor)) {
    if (cursor === control.groupId) return { ok: true, document, errors: [] }
    seen.add(cursor)
    cursor = groupById.get(cursor)?.parentGroupId
  }
  return { ok: false, document, errors: [`part "${partId}" is not parented under joint "${bindingName}" (${control.groupId}); rigid attachment requires parenting under that joint first`] }
}

/** Plan a rigid attachment (preview of attachRigidPartToJoint). */
export function planRigidAttachmentForPart(
  document: ProjectDocument,
  partId: string,
  bindingName: string,
): ProceduralChainPartPlan {
  const check = attachRigidPartToJoint(document, partId, bindingName)
  const part = document.parts.find((p) => p.id === partId)
  return {
    ok: check.ok, mode: check.ok ? 'rigid-attachment' : null,
    issues: check.errors.map((message) => ({ code: 'ambiguous-mapping' as ProceduralChainIssueCode, message })),
    chain: null, partId,
    rows: part ? makeRigidWeightRows(part, bindingName) : [],
    remapReport: null, hasRecipe: false, rigidBindingName: bindingName,
  }
}

/** Bake: detach the loft recipe, freezing resolved geometry + skin rows. */
export function bakeProceduralPart(
  document: ProjectDocument,
  partId: string,
): { ok: boolean; document: ProjectDocument; baked: boolean; errors: string[] } {
  const recipe = longitudinalRecipeOf(document, partId)
  if (!recipe) return { ok: true, document, baked: false, errors: [] }
  const result = planLongitudinalLoftRecipeBake(document, partId)
  if (!result.ok) return { ok: false, document, baked: false, errors: [result.message] }
  return { ok: true, document: result.document, baked: true, errors: [] }
}

// ── Demo fixture (fish/hose) ───────────────────────────────────────────────

export interface ProceduralChainFixtureOptions {
  partId?: string
  finPartId?: string
  /** Rigid end piece bound rigidly to the last joint (separate part). */
  withRigidFin?: boolean
  clipBendDegrees?: number
}

/**
 * Build an 8-control fish (or, with other input, a hose): nested joint
 * groups at the station centers, a generated tapered loft part with a
 * persisted recipe, skeletal conversion, and an optional rigid fin
 * under the last joint. Returns the document plus the chain plan so
 * tests/UI can bind without re-deriving anything.
 */
export function buildProceduralChainFixture(
  input: ParametricLoftInput,
  options: ProceduralChainFixtureOptions = {},
  chainOptions: ChainPlannerOptions = {},
): { document: ProjectDocument; chain: ProceduralChainPlan; partId: string; finPartId: string | null; jointGroupIds: string[] } {
  const chain = planProceduralChain(input, chainOptions)
  if (!chain.ok || !chain.core || !chain.spec) {
    throw new Error(`cannot build procedural chain fixture: ${chain.issues.map((i) => i.message).join('; ')}`)
  }
  const partId = options.partId ?? 'part-body'
  const finId = options.withRigidFin === false ? null : (options.finPartId ?? 'part-fin')
  const built = createParametricLoftPart({
    id: partId,
    name: 'Body',
    position: { x: 0, y: 0, z: 0 },
    stations: chain.spec.stations,
    segments: chain.spec.segments,
    axis: chain.spec.axis,
    interpolation: chain.spec.interpolation,
    subdivisions: chain.spec.subdivisions,
    caps: chain.spec.caps,
    smoothShading: chain.spec.smoothShading,
  })
  if (!built.ok) throw new Error(`cannot build loft part: ${built.issues.map((i) => i.message).join('; ')}`)
  const part = built.part

  const groups: GroupRecord[] = chain.core.frames.map((f, i) => {
    const prev = i === 0 ? { x: 0, y: 0, z: 0 } : chain.core!.frames[i - 1].position
    const g = createGroup({
      id: `g-${f.bindingName}`,
      name: `Joint ${i}`,
      parentGroupId: i === 0 ? null : `g-${chain.core!.frames[i - 1].bindingName}`,
      transform: {
        position: sub(f.position, prev),
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
    })
    return g
  })
  const jointGroupIds = groups.map((g) => g.id)

  const parts: PartRecord[] = [part]
  if (finId) {
    const last = chain.core.frames[chain.core.frames.length - 1]
    const fin = createPart({
      id: finId,
      name: 'Fin',
      parentGroupId: `g-${last.bindingName}`,
      transform: {
        position: { x: 0.3, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: {
        vertices: [
          { id: 'fin-a', position: { x: 0, y: 0, z: 0 } },
          { id: 'fin-b', position: { x: 0.4, y: 0, z: 0 } },
          { id: 'fin-c', position: { x: 0.4, y: 0.3, z: 0 } },
          { id: 'fin-d', position: { x: 0, y: 0.3, z: 0 } },
        ],
        faces: [{
          id: 'fin-face', vertexIds: ['fin-a', 'fin-b', 'fin-c', 'fin-d'],
          baseColor: [200, 120, 60, 255], textureId: null, slot: null, uvs: null,
        }],
      },
    })
    parts.push(fin)
  }

  let doc = createProject({
    id: 'project-procedural-chain',
    name: 'Procedural Chain',
    groups,
    parts,
  })
  doc.recipes = [createLongitudinalLoftRecipeRecord(part, chain.spec)]
  const conversion = planSkeletalConversion(doc, { rootGroupId: jointGroupIds[0] })
  if (!conversion.ok) {
    throw new Error(`skeletal conversion failed: ${conversion.diagnostics.filter((d) => d.severity === 'error').map((d) => d.message).join('; ')}`)
  }
  doc = applySkeletalConversion(doc, conversion)

  // Wave clip on the middle joint (identity rest keys elsewhere stay implicit).
  const bend = ((options.clipBendDegrees ?? 35) * Math.PI) / 180
  const half = bend / 2
  const mid = jointGroupIds[Math.floor(jointGroupIds.length / 2)]
  doc.clips = [{
    id: 'swim', name: 'Swim', endFrame: 24, loop: false,
    tracks: [{
      nodeId: mid,
      keys: [
        { frame: 0, position: doc.groups.find((g) => g.id === mid)!.position, rotation: { x: 0, y: 0, z: 0, w: 1 } },
        { frame: 24, position: doc.groups.find((g) => g.id === mid)!.position, rotation: { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) } },
      ],
    }],
  }]
  doc = { ...doc }
  return { document: doc, chain, partId, finPartId: finId, jointGroupIds }
}

/** 8-station tapered fish along +Z with a gentle S-curve centerline. */
export const PROCEDURAL_FISH_INPUT: ParametricLoftInput = {
  axis: 'z',
  segments: 8,
  subdivisions: 2,
  caps: true,
  interpolation: 'linear',
  stations: [
    { at: 0, width: 0.16, height: 0.2, offsetX: 0, offsetY: 0 },
    { at: 0.35, width: 0.52, height: 0.6, offsetX: 0.04, offsetY: 0.02 },
    { at: 0.85, width: 0.86, height: 0.95, offsetX: 0.16, offsetY: 0.03 },
    { at: 1.55, width: 1.0, height: 1.05, offsetX: 0.36, offsetY: 0.02 },
    { at: 2.25, width: 0.84, height: 0.88, offsetX: 0.54, offsetY: 0 },
    { at: 3.1, width: 0.52, height: 0.58, offsetX: 0.62, offsetY: -0.02 },
    { at: 3.85, width: 0.3, height: 0.36, offsetX: 0.56, offsetY: -0.03 },
    { at: 4.6, width: 0.14, height: 0.2, offsetX: 0.44, offsetY: -0.02 },
  ],
}

/** Second shape (hose): different axis/sections, abrupt bend, uneven gaps. */
export const PROCEDURAL_HOSE_INPUT: ParametricLoftInput = {
  axis: 'x',
  segments: 6,
  subdivisions: [2, 1, 3, 1],
  caps: true,
  interpolation: 'linear',
  stations: [
    { at: 0, width: 0.5, height: 0.5, offsetX: 0, offsetY: 0 },
    { at: 0.9, width: 0.46, height: 0.46, offsetX: 0.1, offsetY: 0 },
    { at: 2.4, width: 0.4, height: 0.4, offsetX: 0.85, offsetY: 0.05 },
    { at: 3.0, width: 0.34, height: 0.34, offsetX: 1.05, offsetY: -0.3 },
    { at: 4.4, width: 0.26, height: 0.26, offsetX: 0.9, offsetY: -0.55 },
  ],
}
