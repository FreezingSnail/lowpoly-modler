/**
 * G6 (lowpoly-modler-5pss.5.6): editable industrial recipes — ribbing,
 * grilles, bolt arrays, panel grids, radial fittings and bundled service
 * runs with clamps and junctions — on changing (conform-bound) surfaces.
 *
 * Pure planner beside `curvedArmorBinding.ts` (G4, consumed read-only):
 * surface-bound children are generated as G4 bindings (saved face
 * anchors / cylinder wrap parameters, signed clearance, pinned
 * per-child offset/twist) and reflowed through `planCurvedArmorReflow`,
 * so a support resize/taper moves them with stable child ids exactly
 * like curved armor. Bundled pipes/cables are sampled with
 * `splineSweep.ts` parallel-transport frames and checked against
 * declared bend limits (turn angle + minimum bend radius).
 *
 * Regeneration contract (geometry.md):
 * - Same seed + supports reproduce stable ids and transforms: slot ids
 *   derive from lattice indices (never content hashes), jitter draws
 *   are consumed in lattice order, and exclusion masks are evaluated in
 *   recipe parameter space (theta/axial, u/v, path station), so masks
 *   survive support resizes.
 * - Resize regenerates ONLY owned children: the diff reports
 *   added/removed/retained/moved ids drawn exclusively from the
 *   record's owned set; bindings for retained slots at unchanged
 *   parameter coordinates are reused (G4 resamples the actual current
 *   facets), and only slots whose coordinates moved are recaptured.
 * - Hatch clearance: exclusion windows widen by a declared clearance
 *   and remove slots atomically before any binding is captured
 *   (budget + exclusion checks precede geometry).
 * - Override retention: per-child pinned offsets/twists live in the
 *   record (`overrides`) and are re-applied through G4
 *   `withCurvedArmorManualOffset` on every regeneration (pin
 *   semantics: baseline reset + `manualPinAwaitingReflow`), so an
 *   intentional edit transports with the moving surface. Excluding a
 *   pinned child is never silent: it is reported in `diff.conflicts`
 *   (exclusion wins by default; `keepOverriddenInExclusion` retains it
 *   and still reports the conflict).
 * - Part budgets: lattice size is checked against `maxChildren`
 *   before a single binding is captured; over-budget plans reject
 *   atomically with `budget-exceeded`.
 *
 * Host wiring (document recipe records, DSL commands, UI/MCP) is
 * intentionally NOT done here: `document.ts` does not yet carry an
 * `industrial-recipe` record kind and `liveEditorApi.ts`/`editDsl.ts`
 * are owned by the concurrent A1 phase-2 work. The record shape below
 * is plain JSON following the G4 `CurvedArmorRecipeRecord` pattern so
 * the host integration (tracked with the G4 follow-up bead
 * lowpoly-modler-5pss.5.10, which owns curved-armor command wiring) can
 * persist it beside the document and publish placements as one undo.
 * See `evidence/5.4.md` precedent and this bead's `evidence/5.6.md`.
 */

import { fnv1a64Hex } from './annularRecipe'
import {
  createCylinderArmorBinding,
  createFaceArmorBinding,
  detachCurvedArmorBinding,
  planCurvedArmorReflow,
  validateCurvedArmorBinding,
  withCurvedArmorManualOffset,
  CurvedArmorError,
  type ArmorAffine,
  type ArmorChildPlacement,
  type ArmorQuaternion,
  type ArmorSupportFacet,
  type ArmorSupportSnapshot,
  type ArmorVec3,
  type CurvedArmorBinding,
  type CurvedArmorManualEditPolicy,
} from './curvedArmorBinding'
import { createSeededDetailUint32Stream } from './seededDetail'
import {
  BundledSplineOffsetError,
  SplineBendLimitError,
  SplineSweepError,
  bundledFrameQuaternion,
  measureSplineBends,
  sampleBundledSplinePaths,
  type BundledPathFrame,
  type SplineBendReport,
  type SplineBendViolation,
} from './splineSweep'
import {
  planRadialFittingRing,
  thetaInRadialWindow,
  type RadialFittingThetaWindow,
} from './radialAssemblyRecipe'

/** Version of the serializable industrial recipe record. */
export const INDUSTRIAL_RECIPE_VERSION = 1
/** Kind discriminator stored on industrial recipe records. */
export const INDUSTRIAL_RECIPE_KIND = 'industrial-recipe'

/** Most generated children one industrial recipe may own. */
export const MAX_INDUSTRIAL_CHILDREN_PER_RECIPE = 1024
/** Most exclusion masks one industrial recipe may declare. */
export const MAX_INDUSTRIAL_EXCLUSIONS_PER_RECIPE = 32
/** Most lattice rows/columns one recipe axis may declare. */
export const MAX_INDUSTRIAL_LATTICE_AXIS = 256

export const INDUSTRIAL_PRESET_VALUES = [
  'ribbing',
  'grille',
  'bolt-array',
  'panel-grid',
  'radial-fittings',
  'service-bundle',
] as const

export type IndustrialPresetKind = (typeof INDUSTRIAL_PRESET_VALUES)[number]

export type IndustrialChildRole =
  | 'rib'
  | 'grille-bar-h'
  | 'grille-bar-v'
  | 'bolt'
  | 'panel'
  | 'fitting'
  | 'pipe'
  | 'cable'
  | 'clamp'
  | 'junction'

/* ------------------------------------------------------------------ */
/* Errors.                                                             */
/* ------------------------------------------------------------------ */

export interface IndustrialRecipeIssue {
  code: string
  path: string
  message: string
}

/** Typed failure carrying a stable code/path, like `CurvedArmorError`. */
export class IndustrialRecipeError extends Error {
  readonly code: string
  readonly path: string
  readonly childId?: string

  constructor(found: IndustrialRecipeIssue, childId?: string) {
    super(found.message)
    this.name = 'IndustrialRecipeError'
    this.code = found.code
    this.path = found.path
    if (childId !== undefined) this.childId = childId
  }
}

function fail(code: string, path: string, message: string, childId?: string): never {
  throw new IndustrialRecipeError({ code, path, message }, childId)
}

function issue(code: string, path: string, message: string): IndustrialRecipeIssue {
  return { code, path, message }
}

/* ------------------------------------------------------------------ */
/* Small vector helpers (ArmorVec3 is the planner's Vec3 shape).       */
/* ------------------------------------------------------------------ */

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isFiniteVec3(value: ArmorVec3 | undefined | null): value is ArmorVec3 {
  return !!value && isFiniteNumber(value.x) && isFiniteNumber(value.y) && isFiniteNumber(value.z)
}

function cloneVec3(value: ArmorVec3): ArmorVec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function subVec3(a: ArmorVec3, b: ArmorVec3): ArmorVec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}

function lengthVec3(a: ArmorVec3): number {
  return Math.hypot(a.x, a.y, a.z)
}

function round9(value: number): number {
  const rounded = Number(value.toFixed(9))
  return rounded === 0 ? 0 : rounded
}

function cloneJson<T>(value: T): T {
  // structuredClone preserves -0 exactly (JSON round-trip would not),
  // keeping cloned bindings deep-equal to their sources; records are
  // plain data so the JSON fallback is equivalent where unavailable.
  if (typeof structuredClone === 'function') return structuredClone(value)
  return JSON.parse(JSON.stringify(value)) as T
}

/* ------------------------------------------------------------------ */
/* Recipe parameter types (plain JSON).                                */
/* ------------------------------------------------------------------ */

/**
 * Exclusion masks evaluated in recipe parameter space, so they follow
 * the support across resizes. `theta-window` unwrapped radians with
 * optional axial band; `uv-window` face parameters; `station-window`
 * normalized path station for bundle clamps/junctions; `slot-keys`
 * explicit lattice slot keys.
 */
export type IndustrialExclusionMask =
  | {
      kind: 'theta-window'
      startTheta: number
      endTheta: number
      clearanceTheta?: number
      axialMin?: number
      axialMax?: number
      clearanceAxial?: number
    }
  | {
      kind: 'uv-window'
      uMin: number
      uMax: number
      vMin: number
      vMax: number
      clearanceU?: number
      clearanceV?: number
    }
  | { kind: 'station-window'; startT: number; endT: number; clearanceT?: number }
  | { kind: 'slot-keys'; slotKeys: readonly string[] }

/** Editable surface a recipe rides. Path surfaces are bundle-only. */
export type IndustrialSurfaceSpec =
  | {
      kind: 'cylinder'
      /** Axis line centre in support-local x/z (Modler Y axis, G4 convention). */
      centre: { x: number; z: number }
      /** Unwrapped theta range (radians, end >= start). */
      startTheta: number
      endTheta: number
      /** Normalized axial range in [0, 1] over the support's current Y extent. */
      axialStart: number
      axialEnd: number
    }
  | {
      kind: 'face'
      faceId: string
      /** Bilinear parameter ranges; defaults are the full [0, 1] facet. */
      uMin?: number
      uMax?: number
      vMin?: number
      vMax?: number
    }
  | {
      kind: 'path'
      /** Catmull-Rom control points of the service-run centre path. */
      path: readonly ArmorVec3[]
    }

/** One pipe/cable run of a service bundle. */
export interface IndustrialBundleRunParams {
  id: string
  kind: 'pipe' | 'cable'
  /** Lateral offset in the transported frame (normal / bitangent axes). */
  normalOffset: number
  bitangentOffset: number
  /** Run radius in path units (> 0); drives junction/clamp sizes. */
  radius: number
}

export interface IndustrialBundleParams {
  /** Arc-spaced sample intervals (1..63, splineSweep cap). */
  steps: number
  runs: readonly IndustrialBundleRunParams[]
  /** Clamp stations as normalized path positions in [0, 1]. */
  clampStationsT: readonly number[]
  /** Junction fittings at run ends; default true. */
  junctionAtEnds?: boolean
  /** Clamp thickness along the path (default 0.08). */
  clampThickness?: number
  /** Transported-frame seed direction; least-aligned axis when omitted. */
  upHint?: ArmorVec3
  /** Bend limits applied to every sampled run. */
  maxTurnDegrees?: number
  minBendRadius?: number
  /** 'reject' (default) refuses plans violating bend limits; 'report' returns violations. */
  bendPolicy?: 'reject' | 'report'
}

export interface IndustrialRecipeParams {
  /** Stable child id base: children are `${idPrefix}-${slotKey}`. */
  idPrefix: string
  surface: IndustrialSurfaceSpec
  /** Lattice rows (axial / v / h-bars / rings). 1..256. */
  rows: number
  /** Lattice columns (theta / u / v-bars / ring steps). 1..256. */
  cols: number
  /** Deterministic jitter seed (normalized to uint32). Default 0. */
  seed?: number
  /** Signed normal clearance in support-local units (G4 binding clearance). */
  clearance?: number
  /** Twist about the surface normal applied to every generated child. */
  twistDegrees?: number
  /** Fixed child dimensions (basis-column scales). Overrides preset defaults. */
  dims?: ArmorVec3
  /**
   * Derive panel/grille dimensions from the current cell size at
   * generation/regeneration time. Default true for `panel-grid` and
   * `grille`, false otherwise.
   */
  autoDims?: boolean
  /** Fraction of each cell left empty by panel/grille auto dims (0..0.9). */
  gapFraction?: number
  /**
   * Parameter-space jitter amplitudes (half-widths). Must stay below
   * half the slot pitch on any axis with count > 1. Default 0.
   */
  jitter?: { theta?: number; axial?: number; u?: number; v?: number }
  /** Seam-spacing ring parameters; required for `radial-fittings`. */
  ring?: {
    panelAngularWidthRadians: number
    gapArc: number
    radius: number
    phaseDegrees?: number
    /** Every Nth ring step (1-based step % N === 0… step 0 included) becomes a bolt; 0/absent = none. */
    boltEvery?: number
  }
  /** Bundle parameters; required exactly for `service-bundle`. */
  bundle?: IndustrialBundleParams
}

/**
 * Intentional per-child override, pinned like a G4 manual offset: for
 * surface children `offset`/`twistDegrees` are transported-basis
 * coordinates re-applied on every regeneration; for bundle children
 * `positionOffset` shifts the clamp/junction along the path frame.
 * Overrides persist in the record across regenerations until cleared.
 */
export interface IndustrialChildOverride {
  offset?: ArmorVec3
  twistDegrees?: number
  positionOffset?: ArmorVec3
}

/** Parameter coordinates of one owned slot (regeneration witness). */
export interface IndustrialOwnedSlotRecord {
  childId: string
  bindingId?: string
  role: IndustrialChildRole
  slotKey: string
  theta?: number
  axialNormalized?: number
  u?: number
  v?: number
  stationT?: number
}

/**
 * One persisted industrial recipe (plain JSON). Mirrors the G4
 * `CurvedArmorRecipeRecord` pattern: host persistence into
 * `document.recipes` is pending host wiring (see header).
 */
export interface IndustrialRecipeRecord {
  kind: typeof INDUSTRIAL_RECIPE_KIND
  version: typeof INDUSTRIAL_RECIPE_VERSION
  id: string
  preset: IndustrialPresetKind
  seed: number
  supportId: string
  params: IndustrialRecipeParams
  exclusions: IndustrialExclusionMask[]
  overrides: Record<string, IndustrialChildOverride>
  ownedChildIds: string[]
  ownedSlots: IndustrialOwnedSlotRecord[]
  /** G4 bindings of owned surface children (absent for service bundles). */
  bindings?: CurvedArmorBinding[]
  /** Owned run specimen ids (service bundles only). */
  bundleRunIds?: string[]
  /** Last generated clamp/junction positions (bundle drift baseline). */
  bundleChildPositions?: Record<string, ArmorVec3>
  /** FNV-1a 64-bit hexadecimal digest of params + owned slots/poses. */
  signature: string
}

/* ------------------------------------------------------------------ */
/* Validation / normalization.                                         */
/* ------------------------------------------------------------------ */

const ID_PREFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function validateSurface(preset: IndustrialPresetKind, surface: IndustrialSurfaceSpec): void {
  if (!surface || typeof surface !== 'object') {
    fail('invalid-surface', 'params.surface', 'surface spec is required')
  }
  const bundle = preset === 'service-bundle'
  if (bundle && surface.kind !== 'path') {
    fail('invalid-surface', 'params.surface.kind', 'service-bundle requires a path surface')
  }
  if (!bundle && surface.kind === 'path') {
    fail('invalid-surface', 'params.surface.kind', `${preset} requires a cylinder or face surface, not a path`)
  }
  if (preset === 'radial-fittings' && surface.kind !== 'cylinder') {
    fail('invalid-surface', 'params.surface.kind', 'radial-fittings requires a cylinder surface')
  }
  if (surface.kind === 'cylinder') {
    if (!isFiniteNumber(surface.centre?.x) || !isFiniteNumber(surface.centre?.z)) {
      fail('invalid-surface', 'params.surface.centre', 'cylinder centre x/z must be finite')
    }
    if (!isFiniteNumber(surface.startTheta) || !isFiniteNumber(surface.endTheta) || surface.endTheta < surface.startTheta) {
      fail('invalid-surface', 'params.surface.theta', 'cylinder theta range must be finite with endTheta >= startTheta')
    }
    for (const [field, value] of [
      ['axialStart', surface.axialStart],
      ['axialEnd', surface.axialEnd],
    ] as const) {
      if (!isFiniteNumber(value) || value < 0 || value > 1) {
        fail('invalid-surface', `params.surface.${field}`, `${field} must be in [0, 1]`)
      }
    }
    if (surface.axialEnd < surface.axialStart) {
      fail('invalid-surface', 'params.surface.axialEnd', 'axialEnd must be >= axialStart')
    }
  } else if (surface.kind === 'face') {
    if (typeof surface.faceId !== 'string' || surface.faceId.length === 0) {
      fail('invalid-surface', 'params.surface.faceId', 'face surface requires a non-empty faceId')
    }
    const ranges: Array<[string, number | undefined]> = [
      ['uMin', surface.uMin],
      ['uMax', surface.uMax],
      ['vMin', surface.vMin],
      ['vMax', surface.vMax],
    ]
    for (const [field, value] of ranges) {
      if (value !== undefined && (!isFiniteNumber(value) || value < 0 || value > 1)) {
        fail('invalid-surface', `params.surface.${field}`, `${field} must be in [0, 1] when set`)
      }
    }
    if ((surface.uMin ?? 0) > (surface.uMax ?? 1) || (surface.vMin ?? 0) > (surface.vMax ?? 1)) {
      fail('invalid-surface', 'params.surface', 'face u/v ranges must not be inverted')
    }
  } else {
    if (!Array.isArray(surface.path) || surface.path.length < 2 || surface.path.length > 64) {
      fail('invalid-surface', 'params.surface.path', 'path surface requires 2..64 control points')
    }
    for (let i = 0; i < surface.path.length; i += 1) {
      if (!isFiniteVec3(surface.path[i])) {
        fail('invalid-surface', `params.surface.path[${i}]`, 'path points must be finite vec3 values')
      }
    }
  }
}

function validateMask(mask: IndustrialExclusionMask, index: number): void {
  const path = `exclusions[${index}]`
  if (!mask || typeof mask !== 'object') {
    fail('invalid-exclusion', path, 'exclusion mask must be an object record')
  }
  const finite = (value: unknown): value is number => isFiniteNumber(value)
  if (mask.kind === 'theta-window') {
    if (!finite(mask.startTheta) || !finite(mask.endTheta) || mask.endTheta < mask.startTheta) {
      fail('invalid-exclusion', `${path}.theta`, 'theta-window requires finite bounds with endTheta >= startTheta')
    }
    for (const [field, value] of [
      ['clearanceTheta', mask.clearanceTheta],
      ['clearanceAxial', mask.clearanceAxial],
    ] as const) {
      if (value !== undefined && (!finite(value) || value < 0)) {
        fail('invalid-exclusion', `${path}.${field}`, `${field} must be finite and >= 0`)
      }
    }
    if (
      (mask.axialMin !== undefined && !finite(mask.axialMin)) ||
      (mask.axialMax !== undefined && !finite(mask.axialMax)) ||
      (mask.axialMin !== undefined && mask.axialMax !== undefined && mask.axialMax < mask.axialMin)
    ) {
      fail('invalid-exclusion', `${path}.axial`, 'axialMin/axialMax must be finite and ordered when set')
    }
  } else if (mask.kind === 'uv-window') {
    if (
      !finite(mask.uMin) || !finite(mask.uMax) || !finite(mask.vMin) || !finite(mask.vMax) ||
      mask.uMax < mask.uMin || mask.vMax < mask.vMin
    ) {
      fail('invalid-exclusion', path, 'uv-window requires finite ordered bounds')
    }
    for (const [field, value] of [
      ['clearanceU', mask.clearanceU],
      ['clearanceV', mask.clearanceV],
    ] as const) {
      if (value !== undefined && (!finite(value) || value < 0)) {
        fail('invalid-exclusion', `${path}.${field}`, `${field} must be finite and >= 0`)
      }
    }
  } else if (mask.kind === 'station-window') {
    if (!finite(mask.startT) || !finite(mask.endT) || mask.endT < mask.startT) {
      fail('invalid-exclusion', path, 'station-window requires finite bounds with endT >= startT')
    }
    if (mask.clearanceT !== undefined && (!finite(mask.clearanceT) || mask.clearanceT < 0)) {
      fail('invalid-exclusion', `${path}.clearanceT`, 'clearanceT must be finite and >= 0')
    }
  } else if (mask.kind === 'slot-keys') {
    if (!Array.isArray(mask.slotKeys) || mask.slotKeys.some((key) => typeof key !== 'string' || key.length === 0)) {
      fail('invalid-exclusion', path, 'slot-keys mask requires non-empty string slot keys')
    }
  } else {
    fail('invalid-exclusion', path, `unknown exclusion mask kind "${String((mask as { kind?: unknown }).kind)}"`)
  }
}

function validateExclusions(masks: readonly IndustrialExclusionMask[]): void {
  if (masks.length > MAX_INDUSTRIAL_EXCLUSIONS_PER_RECIPE) {
    fail(
      'invalid-exclusion',
      'exclusions',
      `at most ${MAX_INDUSTRIAL_EXCLUSIONS_PER_RECIPE} exclusion masks per recipe; got ${masks.length}`,
    )
  }
  masks.forEach(validateMask)
}

function validateBundleParams(bundle: IndustrialBundleParams): void {
  if (!bundle || typeof bundle !== 'object') {
    fail('invalid-bundle', 'params.bundle', 'service-bundle requires bundle parameters')
  }
  if (!Number.isSafeInteger(bundle.steps) || bundle.steps < 1 || bundle.steps > 63) {
    fail('invalid-bundle', 'params.bundle.steps', 'bundle steps must be a safe integer in 1..63')
  }
  if (!Array.isArray(bundle.runs) || bundle.runs.length < 1 || bundle.runs.length > 64) {
    fail('invalid-bundle', 'params.bundle.runs', 'bundle requires 1..64 runs')
  }
  const ids = new Set<string>()
  for (let i = 0; i < bundle.runs.length; i += 1) {
    const run = bundle.runs[i]
    if (typeof run?.id !== 'string' || run.id.length === 0 || !ID_PREFIX_PATTERN.test(run.id)) {
      fail('invalid-bundle', `params.bundle.runs[${i}].id`, 'run id must be a non-empty stable id')
    }
    if (ids.has(run.id)) {
      fail('invalid-bundle', `params.bundle.runs[${i}].id`, `duplicate bundle run id "${run.id}"`)
    }
    ids.add(run.id)
    if (run.kind !== 'pipe' && run.kind !== 'cable') {
      fail('invalid-bundle', `params.bundle.runs[${i}].kind`, 'run kind must be "pipe" or "cable"')
    }
    if (!isFiniteNumber(run.normalOffset) || !isFiniteNumber(run.bitangentOffset)) {
      fail('invalid-bundle', `params.bundle.runs[${i}]`, 'run lateral offsets must be finite')
    }
    if (!isFiniteNumber(run.radius) || !(run.radius > 0)) {
      fail('invalid-bundle', `params.bundle.runs[${i}].radius`, 'run radius must be finite and > 0')
    }
  }
  if (!Array.isArray(bundle.clampStationsT)) {
    fail('invalid-bundle', 'params.bundle.clampStationsT', 'clampStationsT must be an array of normalized stations')
  }
  const stations = new Set<number>()
  for (const t of bundle.clampStationsT) {
    if (!isFiniteNumber(t) || t < 0 || t > 1) {
      fail('invalid-bundle', 'params.bundle.clampStationsT', 'clamp stations must be finite numbers in [0, 1]')
    }
    if (stations.has(t)) {
      fail('invalid-bundle', 'params.bundle.clampStationsT', `duplicate clamp station ${t}`)
    }
    stations.add(t)
  }
  if (bundle.clampThickness !== undefined && (!isFiniteNumber(bundle.clampThickness) || !(bundle.clampThickness > 0))) {
    fail('invalid-bundle', 'params.bundle.clampThickness', 'clampThickness must be finite and > 0')
  }
  if (bundle.bendPolicy !== undefined && bundle.bendPolicy !== 'reject' && bundle.bendPolicy !== 'report') {
    fail('invalid-bundle', 'params.bundle.bendPolicy', 'bendPolicy must be "reject" or "report"')
  }
  if (
    bundle.maxTurnDegrees !== undefined &&
    (!isFiniteNumber(bundle.maxTurnDegrees) || bundle.maxTurnDegrees <= 0 || bundle.maxTurnDegrees >= 180)
  ) {
    fail('invalid-bundle', 'params.bundle.maxTurnDegrees', 'maxTurnDegrees must be finite and in (0, 180)')
  }
  if (bundle.minBendRadius !== undefined && (!isFiniteNumber(bundle.minBendRadius) || !(bundle.minBendRadius > 0))) {
    fail('invalid-bundle', 'params.bundle.minBendRadius', 'minBendRadius must be finite and > 0')
  }
}

/** Validate and normalize recipe parameters into a fresh JSON-safe record. */
export function normalizeIndustrialParams(
  preset: IndustrialPresetKind,
  raw: IndustrialRecipeParams,
): IndustrialRecipeParams {
  if (!(INDUSTRIAL_PRESET_VALUES as readonly string[]).includes(preset)) {
    fail('invalid-params', 'preset', `unknown industrial preset "${String(preset)}"`)
  }
  if (!raw || typeof raw !== 'object') {
    fail('invalid-params', 'params', 'recipe params must be an object record')
  }
  if (typeof raw.idPrefix !== 'string' || !ID_PREFIX_PATTERN.test(raw.idPrefix)) {
    fail('invalid-params', 'params.idPrefix', 'idPrefix must be a stable id pattern string')
  }
  validateSurface(preset, raw.surface)
  const isBundle = preset === 'service-bundle'
  for (const [field, value] of [
    ['rows', raw.rows],
    ['cols', raw.cols],
  ] as const) {
    // Bundle recipes ride a path; rows/cols are ignored there but must
    // still be sane when present (records always carry them).
    if (!Number.isSafeInteger(value) || value < 1 || value > MAX_INDUSTRIAL_LATTICE_AXIS) {
      fail('invalid-params', `params.${field}`, `${field} must be a safe integer in 1..${MAX_INDUSTRIAL_LATTICE_AXIS}`)
    }
  }
  if (raw.seed !== undefined && !Number.isSafeInteger(raw.seed)) {
    fail('invalid-params', 'params.seed', 'seed must be a safe integer when set')
  }
  if (raw.clearance !== undefined && !isFiniteNumber(raw.clearance)) {
    fail('invalid-params', 'params.clearance', 'clearance must be finite when set')
  }
  if (raw.twistDegrees !== undefined && !isFiniteNumber(raw.twistDegrees)) {
    fail('invalid-params', 'params.twistDegrees', 'twistDegrees must be finite when set')
  }
  if (raw.dims !== undefined && (!isFiniteVec3(raw.dims) || raw.dims.x <= 0 || raw.dims.y <= 0 || raw.dims.z <= 0)) {
    fail('invalid-params', 'params.dims', 'dims components must be finite and strictly positive')
  }
  if (
    raw.gapFraction !== undefined &&
    (!isFiniteNumber(raw.gapFraction) || raw.gapFraction < 0 || raw.gapFraction > 0.9)
  ) {
    fail('invalid-params', 'params.gapFraction', 'gapFraction must be finite and in [0, 0.9]')
  }
  if (raw.jitter !== undefined) {
    for (const [field, value] of Object.entries(raw.jitter)) {
      if (value !== undefined && (!isFiniteNumber(value) || value < 0)) {
        fail('invalid-jitter', `params.jitter.${field}`, 'jitter amplitudes must be finite and >= 0')
      }
    }
  }
  if (preset === 'radial-fittings') {
    const ring = raw.ring
    if (!ring) {
      fail('invalid-ring', 'params.ring', 'radial-fittings requires ring seam-spacing parameters')
    }
    if (!isFiniteNumber(ring.panelAngularWidthRadians) || !(ring.panelAngularWidthRadians > 0)) {
      fail('invalid-ring', 'params.ring.panelAngularWidthRadians', 'panelAngularWidthRadians must be finite and > 0')
    }
    if (!isFiniteNumber(ring.gapArc) || ring.gapArc < 0) {
      fail('invalid-ring', 'params.ring.gapArc', 'gapArc must be finite and >= 0')
    }
    if (!isFiniteNumber(ring.radius) || !(ring.radius > 0)) {
      fail('invalid-ring', 'params.ring.radius', 'radius must be finite and > 0')
    }
    if (ring.phaseDegrees !== undefined && !isFiniteNumber(ring.phaseDegrees)) {
      fail('invalid-ring', 'params.ring.phaseDegrees', 'phaseDegrees must be finite when set')
    }
    if (
      ring.boltEvery !== undefined &&
      (!Number.isSafeInteger(ring.boltEvery) || ring.boltEvery < 0 || ring.boltEvery > MAX_INDUSTRIAL_LATTICE_AXIS)
    ) {
      fail('invalid-ring', 'params.ring.boltEvery', 'boltEvery must be a safe integer >= 0')
    }
  } else if (raw.ring !== undefined) {
    fail('invalid-ring', 'params.ring', 'ring parameters are only valid for radial-fittings')
  }
  if (isBundle) {
    validateBundleParams(raw.bundle as IndustrialBundleParams)
  } else if (raw.bundle !== undefined) {
    fail('invalid-bundle', 'params.bundle', 'bundle parameters are only valid for service-bundle')
  }
  // Fresh JSON-safe clone with the seed normalized to uint32.
  const cloned = cloneJson(raw) as IndustrialRecipeParams
  cloned.seed = (raw.seed ?? 0) >>> 0
  return cloned
}

function validateOverrides(
  overrides: Record<string, IndustrialChildOverride>,
): void {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    fail('invalid-params', 'overrides', 'overrides must be a record keyed by child id')
  }
  for (const [childId, override] of Object.entries(overrides)) {
    if (childId.length === 0 || !override || typeof override !== 'object') {
      fail('invalid-params', 'overrides', `override for "${childId}" must be an object record`)
    }
    if (override.offset !== undefined && !isFiniteVec3(override.offset)) {
      fail('invalid-params', `overrides.${childId}.offset`, 'override offset must be a finite vec3')
    }
    if (override.positionOffset !== undefined && !isFiniteVec3(override.positionOffset)) {
      fail('invalid-params', `overrides.${childId}.positionOffset`, 'override positionOffset must be a finite vec3')
    }
    if (override.twistDegrees !== undefined && !isFiniteNumber(override.twistDegrees)) {
      fail('invalid-params', `overrides.${childId}.twistDegrees`, 'override twistDegrees must be finite')
    }
    if (
      override.offset === undefined &&
      override.positionOffset === undefined &&
      override.twistDegrees === undefined
    ) {
      fail('invalid-params', `overrides.${childId}`, 'override must set offset, positionOffset, or twistDegrees')
    }
  }
}

/** Validate one persisted record without throwing; null means usable. */
export function validateIndustrialRecipeRecord(
  record: IndustrialRecipeRecord,
): IndustrialRecipeIssue | null {
  try {
    if (!record || typeof record !== 'object') return issue('invalid-record', 'record', 'record must be an object')
    if (record.kind !== INDUSTRIAL_RECIPE_KIND) {
      return issue('invalid-record', 'kind', `kind must be "${INDUSTRIAL_RECIPE_KIND}"`)
    }
    if (record.version !== INDUSTRIAL_RECIPE_VERSION) {
      return issue('invalid-record', 'version', `version must be ${INDUSTRIAL_RECIPE_VERSION}`)
    }
    if (typeof record.id !== 'string' || record.id.length === 0) {
      return issue('invalid-record', 'id', 'id must be a non-empty string')
    }
    if (typeof record.supportId !== 'string' || record.supportId.length === 0) {
      return issue('invalid-record', 'supportId', 'supportId must be a non-empty string')
    }
    normalizeIndustrialParams(record.preset, record.params)
    validateExclusions(record.exclusions ?? [])
    validateOverrides(record.overrides ?? {})
    const owned = record.ownedChildIds ?? []
    if (new Set(owned).size !== owned.length || owned.some((id) => typeof id !== 'string' || id.length === 0)) {
      return issue('invalid-record', 'ownedChildIds', 'ownedChildIds must be distinct non-empty strings')
    }
    const slotChildIds = (record.ownedSlots ?? []).map((slot) => slot.childId)
    if (
      slotChildIds.length !== owned.length ||
      slotChildIds.some((id, i) => id !== owned[i])
    ) {
      return issue('invalid-record', 'ownedSlots', 'ownedSlots must correspond 1:1, in order, to ownedChildIds')
    }
    if (record.bindings !== undefined) {
      if (record.preset === 'service-bundle') {
        return issue('invalid-record', 'bindings', 'service-bundle records must not carry bindings')
      }
      const seen = new Set<string>()
      for (const binding of record.bindings) {
        const found = validateCurvedArmorBinding(binding)
        if (found !== null) return issue(found.code, `bindings.${found.path}`, found.message)
        if (!owned.includes(binding.childId)) {
          return issue('invalid-record', 'bindings', `binding child "${binding.childId}" is not owned by the record`)
        }
        if (seen.has(binding.childId)) {
          return issue('invalid-record', 'bindings', `duplicate binding for child "${binding.childId}"`)
        }
        seen.add(binding.childId)
      }
    }
    return null
  } catch (error) {
    if (error instanceof IndustrialRecipeError) {
      return { code: error.code, path: error.path, message: error.message }
    }
    return issue('invalid-record', 'record', error instanceof Error ? error.message : 'invalid record')
  }
}

function requireValidRecord(record: IndustrialRecipeRecord): void {
  const found = validateIndustrialRecipeRecord(record)
  if (found !== null) throw new IndustrialRecipeError(found)
}

/* ------------------------------------------------------------------ */
/* Exclusion evaluation (parameter space).                             */
/* ------------------------------------------------------------------ */

/** Parameter-space coordinates of a candidate slot, for mask matching. */
export interface IndustrialSlotPoint {
  slotKey?: string
  theta?: number
  axialNormalized?: number
  u?: number
  v?: number
  stationT?: number
}

/**
 * Index of the first exclusion mask matching a slot point, or -1.
 * Theta windows are unwrapped (modulo 2π) per `thetaInRadialWindow`;
 * all windows widen by their declared clearance on every side.
 */
export function industrialExclusionIndex(
  point: IndustrialSlotPoint,
  masks: readonly IndustrialExclusionMask[],
): number {
  for (let i = 0; i < masks.length; i += 1) {
    const mask = masks[i]
    if (mask.kind === 'theta-window') {
      if (point.theta === undefined) continue
      const window: RadialFittingThetaWindow = {
        startTheta: mask.startTheta,
        endTheta: mask.endTheta,
        clearanceTheta: mask.clearanceTheta,
      }
      if (!thetaInRadialWindow(point.theta, window)) continue
      if (point.axialNormalized !== undefined || mask.axialMin !== undefined || mask.axialMax !== undefined) {
        const axialClearance = mask.clearanceAxial ?? 0
        const lo = (mask.axialMin ?? -Infinity) - axialClearance
        const hi = (mask.axialMax ?? Infinity) + axialClearance
        if (point.axialNormalized === undefined || point.axialNormalized < lo || point.axialNormalized > hi) {
          continue
        }
      }
      return i
    }
    if (mask.kind === 'uv-window') {
      if (point.u === undefined || point.v === undefined) continue
      const uClear = mask.clearanceU ?? 0
      const vClear = mask.clearanceV ?? 0
      if (
        point.u >= mask.uMin - uClear && point.u <= mask.uMax + uClear &&
        point.v >= mask.vMin - vClear && point.v <= mask.vMax + vClear
      ) {
        return i
      }
    } else if (mask.kind === 'station-window') {
      if (point.stationT === undefined) continue
      const clear = mask.clearanceT ?? 0
      if (point.stationT >= mask.startT - clear && point.stationT <= mask.endT + clear) return i
    } else if (mask.kind === 'slot-keys') {
      if (point.slotKey !== undefined && mask.slotKeys.includes(point.slotKey)) return i
    }
  }
  return -1
}

/* ------------------------------------------------------------------ */
/* Lattice generation (parameter space, no geometry).                  */
/* ------------------------------------------------------------------ */

interface IndustrialSlotDescriptor {
  slotKey: string
  childId: string
  bindingId: string
  role: IndustrialChildRole
  row: number
  col: number
  index: number
  theta?: number
  axialNormalized?: number
  u?: number
  v?: number
}

function fraction(count: number, index: number): number {
  return count === 1 ? 0.5 : index / (count - 1)
}

function lerp(start: number, end: number, t: number): number {
  return start + (end - start) * t
}

function checkJitter(pitch: number, jitter: number, field: string, count: number): void {
  if (jitter > 0 && count > 1 && !(jitter < pitch / 2)) {
    fail(
      'invalid-jitter',
      `params.jitter.${field}`,
      `jitter ${jitter} must stay below half the slot pitch (${pitch / 2}) on this axis`,
    )
  }
}

/**
 * Generate the full surface lattice in parameter space (before
 * exclusions and geometry). Slot keys and child ids derive from
 * lattice indices only; jitter draws are consumed row-major over the
 * full lattice so surviving slots keep their jitter when masks change.
 */
function generateLattice(
  preset: IndustrialPresetKind,
  params: IndustrialRecipeParams,
  masks: readonly IndustrialExclusionMask[],
): { slots: IndustrialSlotDescriptor[]; ringExcludedSteps?: ReadonlySet<number> } {
  const surface = params.surface
  const nextUint32 = createSeededDetailUint32Stream(params.seed ?? 0)
  const unit = (): number => nextUint32() / 4294967295
  const childId = (slotKey: string): string => `${params.idPrefix}-${slotKey}`
  const slots: IndustrialSlotDescriptor[] = []
  let index = 0

  const push = (slot: Omit<IndustrialSlotDescriptor, 'index' | 'childId' | 'bindingId'>): void => {
    const id = childId(slot.slotKey)
    slots.push({ ...slot, index: index++, childId: id, bindingId: `${id}-binding` })
  }

  if (preset === 'grille') {
    // Horizontal bars sweep u at each v row; vertical bars sweep v at
    // each u column. Draws are consumed h-bars first, then v-bars.
    if (surface.kind === 'cylinder') {
      const thetaPitch = params.cols > 1 ? (surface.endTheta - surface.startTheta) / (params.cols - 1) : 0
      const axialPitch = params.rows > 1 ? (surface.axialEnd - surface.axialStart) / (params.rows - 1) : 0
      checkJitter(thetaPitch, params.jitter?.theta ?? 0, 'theta', params.cols)
      checkJitter(axialPitch, params.jitter?.axial ?? 0, 'axial', params.rows)
      const midTheta = (surface.startTheta + surface.endTheta) / 2
      const midAxial = (surface.axialStart + surface.axialEnd) / 2
      for (let row = 0; row < params.rows; row += 1) {
        const jitterTheta = ((unit() - 0.5) * 2) * (params.jitter?.theta ?? 0)
        const axial = lerp(surface.axialStart, surface.axialEnd, fraction(params.rows, row)) +
          ((unit() - 0.5) * 2) * (params.jitter?.axial ?? 0)
        push({ slotKey: `h${row}`, role: 'grille-bar-h', row, col: -1, theta: midTheta + jitterTheta, axialNormalized: axial })
      }
      for (let col = 0; col < params.cols; col += 1) {
        const theta = lerp(surface.startTheta, surface.endTheta, fraction(params.cols, col)) +
          ((unit() - 0.5) * 2) * (params.jitter?.theta ?? 0)
        unit() // axial draw consumed to keep the stream lattice-aligned
        push({ slotKey: `v${col}`, role: 'grille-bar-v', row: -1, col, theta, axialNormalized: midAxial })
      }
    } else if (surface.kind === 'face') {
      const uMin = surface.uMin ?? 0, uMax = surface.uMax ?? 1
      const vMin = surface.vMin ?? 0, vMax = surface.vMax ?? 1
      checkJitter(params.cols > 1 ? (uMax - uMin) / (params.cols - 1) : 0, params.jitter?.u ?? 0, 'u', params.cols)
      checkJitter(params.rows > 1 ? (vMax - vMin) / (params.rows - 1) : 0, params.jitter?.v ?? 0, 'v', params.rows)
      const midU = (uMin + uMax) / 2
      const midV = (vMin + vMax) / 2
      for (let row = 0; row < params.rows; row += 1) {
        unit()
        const v = lerp(vMin, vMax, fraction(params.rows, row)) + ((unit() - 0.5) * 2) * (params.jitter?.v ?? 0)
        push({ slotKey: `h${row}`, role: 'grille-bar-h', row, col: -1, u: midU, v })
      }
      for (let col = 0; col < params.cols; col += 1) {
        const u = lerp(uMin, uMax, fraction(params.cols, col)) + ((unit() - 0.5) * 2) * (params.jitter?.u ?? 0)
        unit()
        push({ slotKey: `v${col}`, role: 'grille-bar-v', row: -1, col, u, v: midV })
      }
    }
    return { slots }
  }

  if (preset === 'radial-fittings') {
    // Cylinder-only (validated). Ring thetas come from the G6 radial
    // fitting planner (G4 seam pitch); theta-window masks without an
    // axial band pre-exclude ring steps there, axial bands filter here.
    const cyl = surface as Extract<IndustrialSurfaceSpec, { kind: 'cylinder' }>
    const ring = params.ring!
    const pitch = ring.panelAngularWidthRadians + ring.gapArc / ring.radius
    checkJitter(pitch, params.jitter?.theta ?? 0, 'theta', params.cols)
    const axialPitch = params.rows > 1 ? (cyl.axialEnd - cyl.axialStart) / (params.rows - 1) : 0
    checkJitter(axialPitch, params.jitter?.axial ?? 0, 'axial', params.rows)
    const thetaWindows: RadialFittingThetaWindow[] = masks
      .filter((m): m is Extract<IndustrialExclusionMask, { kind: 'theta-window' }> => m.kind === 'theta-window')
      .filter((m) => m.axialMin === undefined && m.axialMax === undefined)
      .map((m) => ({ startTheta: m.startTheta, endTheta: m.endTheta, clearanceTheta: m.clearanceTheta }))
    const ringPlan = planRadialFittingRing({
      idPrefix: params.idPrefix,
      count: params.cols,
      startTheta: cyl.startTheta,
      panelAngularWidthRadians: ring.panelAngularWidthRadians,
      gapArc: ring.gapArc,
      radius: ring.radius,
      phaseDegrees: ring.phaseDegrees,
      excludedThetaWindows: thetaWindows,
    })
    const excludedSteps = new Set(ringPlan.slots.filter((s) => s.excluded).map((s) => s.step))
    const boltEvery = ring.boltEvery ?? 0
    for (let row = 0; row < params.rows; row += 1) {
      const axialBase = lerp(cyl.axialStart, cyl.axialEnd, fraction(params.rows, row))
      for (let step = 0; step < params.cols; step += 1) {
        const ringSlot = ringPlan.slots[step]
        const theta = ringSlot.theta + ((unit() - 0.5) * 2) * (params.jitter?.theta ?? 0)
        const axial = axialBase + ((unit() - 0.5) * 2) * (params.jitter?.axial ?? 0)
        push({
          slotKey: `r${row}s${step}`,
          role: boltEvery > 0 && step % boltEvery === 0 ? 'bolt' : 'fitting',
          row,
          col: step,
          theta,
          axialNormalized: axial,
        })
      }
    }
    return { slots, ringExcludedSteps: excludedSteps }
  }

  // ribbing / bolt-array / panel-grid: rows × cols parameter grid.
  const role: IndustrialChildRole =
    preset === 'ribbing' ? 'rib' : preset === 'panel-grid' ? 'panel' : 'bolt'
  const keyOf = (row: number, col: number): string => `r${row}c${col}`
  if (surface.kind === 'cylinder') {
    const thetaPitch = params.cols > 1 ? (surface.endTheta - surface.startTheta) / (params.cols - 1) : 0
    const axialPitch = params.rows > 1 ? (surface.axialEnd - surface.axialStart) / (params.rows - 1) : 0
    checkJitter(thetaPitch, params.jitter?.theta ?? 0, 'theta', params.cols)
    checkJitter(axialPitch, params.jitter?.axial ?? 0, 'axial', params.rows)
    for (let row = 0; row < params.rows; row += 1) {
      for (let col = 0; col < params.cols; col += 1) {
        const theta = lerp(surface.startTheta, surface.endTheta, fraction(params.cols, col)) +
          ((unit() - 0.5) * 2) * (params.jitter?.theta ?? 0)
        const axial = lerp(surface.axialStart, surface.axialEnd, fraction(params.rows, row)) +
          ((unit() - 0.5) * 2) * (params.jitter?.axial ?? 0)
        push({ slotKey: keyOf(row, col), role, row, col, theta, axialNormalized: axial })
      }
    }
  } else if (surface.kind === 'face') {
    const uMin = surface.uMin ?? 0, uMax = surface.uMax ?? 1
    const vMin = surface.vMin ?? 0, vMax = surface.vMax ?? 1
    checkJitter(params.cols > 1 ? (uMax - uMin) / (params.cols - 1) : 0, params.jitter?.u ?? 0, 'u', params.cols)
    checkJitter(params.rows > 1 ? (vMax - vMin) / (params.rows - 1) : 0, params.jitter?.v ?? 0, 'v', params.rows)
    for (let row = 0; row < params.rows; row += 1) {
      for (let col = 0; col < params.cols; col += 1) {
        const u = lerp(uMin, uMax, fraction(params.cols, col)) + ((unit() - 0.5) * 2) * (params.jitter?.u ?? 0)
        const v = lerp(vMin, vMax, fraction(params.rows, row)) + ((unit() - 0.5) * 2) * (params.jitter?.v ?? 0)
        push({ slotKey: keyOf(row, col), role, row, col, u, v })
      }
    }
  }
  return { slots }
}

function latticeChildCount(preset: IndustrialPresetKind, params: IndustrialRecipeParams): number {
  if (preset === 'service-bundle') {
    const bundle = params.bundle!
    const junctions = bundle.junctionAtEnds === false ? 0 : bundle.runs.length * 2
    return bundle.runs.length + bundle.clampStationsT.length + junctions
  }
  if (preset === 'grille') return params.rows + params.cols
  return params.rows * params.cols
}

function checkBudget(count: number, maxChildren: number, path = 'params'): void {
  if (count > maxChildren) {
    fail(
      'budget-exceeded',
      path,
      `recipe would generate ${count} children, exceeding the part budget of ${maxChildren}`,
    )
  }
}

/* ------------------------------------------------------------------ */
/* Geometry capture from support snapshots.                            */
/* ------------------------------------------------------------------ */

function supportSnapshot(
  supports: readonly ArmorSupportSnapshot[],
  supportId: string,
): ArmorSupportSnapshot {
  const snapshot = supports.find((s) => s.supportId === supportId)
  if (snapshot === undefined) {
    fail('missing-support', 'supportId', `no current snapshot for support "${supportId}"`)
  }
  return snapshot!
}

function cylinderMetrics(
  facets: readonly ArmorSupportFacet[],
  centre: { x: number; z: number },
): { meanRadius: number; yMin: number; yMax: number } {
  let radiusSum = 0
  let radiusCount = 0
  let yMin = Number.POSITIVE_INFINITY
  let yMax = Number.NEGATIVE_INFINITY
  for (const facet of facets) {
    for (const p of facet.positions) {
      const r = Math.hypot(p.x - centre.x, p.z - centre.z)
      if (r > 1e-12) {
        radiusSum += r
        radiusCount += 1
      }
      yMin = Math.min(yMin, p.y)
      yMax = Math.max(yMax, p.y)
    }
  }
  return {
    meanRadius: radiusCount > 0 ? radiusSum / radiusCount : 0,
    yMin,
    yMax,
  }
}

const PRESET_DEFAULT_DIMS: Record<
  Exclude<IndustrialPresetKind, 'service-bundle'>,
  Partial<Record<IndustrialChildRole, ArmorVec3>>
> = {
  ribbing: { rib: { x: 0.08, y: 0.05, z: 0.8 } },
  grille: {
    'grille-bar-h': { x: 0.9, y: 0.03, z: 0.06 },
    'grille-bar-v': { x: 0.06, y: 0.03, z: 0.9 },
  },
  'bolt-array': { bolt: { x: 0.09, y: 0.12, z: 0.09 } },
  'panel-grid': { panel: { x: 0.7, y: 0.04, z: 0.7 } },
  'radial-fittings': {
    fitting: { x: 0.22, y: 0.08, z: 0.3 },
    bolt: { x: 0.09, y: 0.12, z: 0.09 },
  },
}

/** Approximate current cell size (tangent/bitangent world lengths). */
function estimateCellSize(
  preset: IndustrialPresetKind,
  params: IndustrialRecipeParams,
  snapshot: ArmorSupportSnapshot,
): { tangentCell: number; bitangentCell: number; tangentSpan: number; bitangentSpan: number } {
  const surface = params.surface
  if (surface.kind === 'cylinder') {
    const { meanRadius, yMin, yMax } = cylinderMetrics(snapshot.facets, surface.centre)
    const axialSpan = Math.max(0, (yMax - yMin) * (surface.axialEnd - surface.axialStart))
    const thetaSpan = Math.abs(surface.endTheta - surface.startTheta)
    const tangentSpan = meanRadius * thetaSpan
    const tangentCell = params.cols > 1 && thetaSpan > 0 ? tangentSpan / (params.cols - 1) : tangentSpan
    const bitangentCell = params.rows > 1 && axialSpan > 0 ? axialSpan / (params.rows - 1) : axialSpan
    return { tangentCell, bitangentCell, tangentSpan, bitangentSpan: axialSpan }
  }
  if (surface.kind === 'face') {
    const facet = snapshot.facets.find((f) => f.faceId === (surface as Extract<IndustrialSurfaceSpec, { kind: 'face' }>).faceId)
    if (facet === undefined || facet.positions.length < 4) {
      return { tangentCell: 0, bitangentCell: 0, tangentSpan: 0, bitangentSpan: 0 }
    }
    const [p0, p1, p2, p3] = facet.positions as [ArmorVec3, ArmorVec3, ArmorVec3, ArmorVec3]
    const uMin = surface.uMin ?? 0, uMax = surface.uMax ?? 1
    const vMin = surface.vMin ?? 0, vMax = surface.vMax ?? 1
    const uWorldPerUnit = (lengthVec3(subVec3(p1, p0)) + lengthVec3(subVec3(p2, p3))) / 2
    const vWorldPerUnit = (lengthVec3(subVec3(p3, p0)) + lengthVec3(subVec3(p1, p2))) / 2
    const tangentSpan = uWorldPerUnit * (uMax - uMin)
    const bitangentSpan = vWorldPerUnit * (vMax - vMin)
    return {
      tangentCell: params.cols > 1 ? tangentSpan / (params.cols - 1) : tangentSpan,
      bitangentCell: params.rows > 1 ? bitangentSpan / (params.rows - 1) : bitangentSpan,
      tangentSpan,
      bitangentSpan,
    }
  }
  void preset
  return { tangentCell: 0, bitangentCell: 0, tangentSpan: 0, bitangentSpan: 0 }
}

/** Dims for one slot: explicit override, else auto-fit, else preset default. */
function resolveSlotDims(
  preset: IndustrialPresetKind,
  slot: IndustrialSlotDescriptor,
  params: IndustrialRecipeParams,
  snapshot: ArmorSupportSnapshot,
): ArmorVec3 {
  if (params.dims !== undefined) return cloneVec3(params.dims)
  const auto =
    params.autoDims ?? (preset === 'panel-grid' || preset === 'grille')
  if (auto && (preset === 'panel-grid' || preset === 'grille')) {
    const cell = estimateCellSize(preset, params, snapshot)
    const gap = params.gapFraction ?? 0.15
    const thickness = 0.04
    if (preset === 'panel-grid') {
      const x = cell.tangentCell > 0 ? cell.tangentCell * (1 - gap) : 0.7
      const z = cell.bitangentCell > 0 ? cell.bitangentCell * (1 - gap) : 0.7
      return { x: Math.max(x, 1e-6), y: thickness, z: Math.max(z, 1e-6) }
    }
    // Grille: bars span the full surface range in their long axis and
    // take a fraction of the cross pitch as thickness.
    if (slot.role === 'grille-bar-h') {
      const x = cell.tangentSpan > 0 ? cell.tangentSpan * (1 - gap * 0.5) : 0.9
      const z = cell.bitangentCell > 0 ? Math.max(cell.bitangentCell * 0.4, 1e-6) : 0.06
      return { x: Math.max(x, 1e-6), y: 0.03, z }
    }
    const z = cell.bitangentSpan > 0 ? cell.bitangentSpan * (1 - gap * 0.5) : 0.9
    const x = cell.tangentCell > 0 ? Math.max(cell.tangentCell * 0.4, 1e-6) : 0.06
    return { x, y: 0.03, z: Math.max(z, 1e-6) }
  }
  const fallback = PRESET_DEFAULT_DIMS[preset as Exclude<IndustrialPresetKind, 'service-bundle'>]?.[slot.role]
  return cloneVec3(fallback ?? { x: 0.1, y: 0.1, z: 0.1 })
}

/** Bilinear point + u-derivative tangent on a quad facet (corners 0..3). */
function faceBilinearPoint(
  facet: ArmorSupportFacet,
  u: number,
  v: number,
): { point: ArmorVec3; tangent: ArmorVec3 } {
  if (facet.positions.length < 4) {
    fail('invalid-facet', 'params.surface.faceId', `facet "${facet.faceId}" needs at least 4 corners for bilinear industrial slots`)
  }
  const [p0, p1, p2, p3] = facet.positions as readonly [ArmorVec3, ArmorVec3, ArmorVec3, ArmorVec3]
  const point: ArmorVec3 = {
    x:
      (1 - u) * (1 - v) * p0.x + u * (1 - v) * p1.x + u * v * p2.x + (1 - u) * v * p3.x,
    y:
      (1 - u) * (1 - v) * p0.y + u * (1 - v) * p1.y + u * v * p2.y + (1 - u) * v * p3.y,
    z:
      (1 - u) * (1 - v) * p0.z + u * (1 - v) * p1.z + u * v * p2.z + (1 - u) * v * p3.z,
  }
  const tangent: ArmorVec3 = {
    x: (1 - v) * (p1.x - p0.x) + v * (p2.x - p3.x),
    y: (1 - v) * (p1.y - p0.y) + v * (p2.y - p3.y),
    z: (1 - v) * (p1.z - p0.z) + v * (p2.z - p3.z),
  }
  return { point, tangent }
}

/** Capture a fresh G4 binding for one active slot against current facets. */
function captureSlotBinding(
  preset: IndustrialPresetKind,
  slot: IndustrialSlotDescriptor,
  params: IndustrialRecipeParams,
  supportId: string,
  snapshot: ArmorSupportSnapshot,
  dims: ArmorVec3,
): CurvedArmorBinding {
  const common = {
    id: slot.bindingId,
    childId: slot.childId,
    supportId,
    clearance: params.clearance ?? 0,
    twistDegrees: params.twistDegrees ?? 0,
    childScale: dims,
    order: slot.index,
  }
  const surface = params.surface
  if (surface.kind === 'cylinder') {
    return createCylinderArmorBinding({
      ...common,
      facets: snapshot.facets,
      centre: surface.centre,
      theta: slot.theta ?? 0,
      axialNormalized: slot.axialNormalized ?? 0.5,
      seamIndex: slot.col >= 0 ? slot.col : undefined,
    })
  }
  if (surface.kind === 'face') {
    const facet = snapshot.facets.find((f) => f.faceId === surface.faceId)
    if (facet === undefined) {
      fail('missing-facet', 'params.surface.faceId', `support "${supportId}" no longer has face "${surface.faceId}"`, slot.childId)
    }
    const { point, tangent } = faceBilinearPoint(facet!, slot.u ?? 0.5, slot.v ?? 0.5)
    return createFaceArmorBinding({
      ...common,
      facet: facet!,
      point,
      tangentHint: tangent,
    })
  }
  void preset
  return fail('invalid-surface', 'params.surface.kind', 'surface-bound capture requires a cylinder or face surface', slot.childId)
}

function slotPointOf(slot: IndustrialSlotDescriptor): IndustrialSlotPoint {
  return {
    slotKey: slot.slotKey,
    theta: slot.theta,
    axialNormalized: slot.axialNormalized,
    u: slot.u,
    v: slot.v,
  }
}

function ownedSlotRecordOf(slot: IndustrialSlotDescriptor): IndustrialOwnedSlotRecord {
  return {
    childId: slot.childId,
    bindingId: slot.bindingId,
    role: slot.role,
    slotKey: slot.slotKey,
    ...(slot.theta === undefined ? {} : { theta: slot.theta }),
    ...(slot.axialNormalized === undefined ? {} : { axialNormalized: slot.axialNormalized }),
    ...(slot.u === undefined ? {} : { u: slot.u }),
    ...(slot.v === undefined ? {} : { v: slot.v }),
  }
}

function coordsEqual(
  a: IndustrialOwnedSlotRecord,
  slot: IndustrialSlotDescriptor,
): boolean {
  const near = (x: number | undefined, y: number | undefined): boolean => {
    if (x === undefined || y === undefined) return x === y
    return Math.abs(x - y) <= 1e-9
  }
  return (
    near(a.theta, slot.theta) &&
    near(a.axialNormalized, slot.axialNormalized) &&
    near(a.u, slot.u) &&
    near(a.v, slot.v)
  )
}

/**
 * Surface-identity equality for binding reuse (repair round): identical
 * parameter coordinates on a DIFFERENT surface (moved cylinder centre,
 * different face) must never reuse the old binding — reuse would
 * silently keep resolving against the previous surface while the
 * record claims the new one. Cylinders compare axis centres; faces
 * compare face ids; any kind change is unequal.
 */
function surfaceIdentityEqual(
  prior: IndustrialSurfaceSpec,
  next: IndustrialSurfaceSpec,
): boolean {
  if (prior.kind !== next.kind) return false
  if (prior.kind === 'cylinder' && next.kind === 'cylinder') {
    return (
      Math.abs(prior.centre.x - next.centre.x) <= 1e-9 &&
      Math.abs(prior.centre.z - next.centre.z) <= 1e-9
    )
  }
  if (prior.kind === 'face' && next.kind === 'face') {
    return prior.faceId === next.faceId
  }
  // Path surfaces never reach binding reuse (bundle branch).
  return true
}

/**
 * Belt-and-braces binding/surface agreement: a cylinder binding's
 * stored centre and a face binding's anchor face must match the
 * (merged) recipe surface, even if the record's prior params were
 * hand-edited. Mismatch forces recapture against the current facets.
 */
function bindingMatchesSurface(
  binding: CurvedArmorBinding,
  surface: IndustrialSurfaceSpec,
): boolean {
  if (surface.kind === 'cylinder') {
    const centre = binding.cylinder?.centre
    return (
      centre !== undefined &&
      Math.abs(centre.x - surface.centre.x) <= 1e-9 &&
      Math.abs(centre.z - surface.centre.z) <= 1e-9
    )
  }
  if (surface.kind === 'face') {
    return binding.anchor.faceId === surface.faceId
  }
  return false
}

/* ------------------------------------------------------------------ */
/* Signatures / digests.                                               */
/* ------------------------------------------------------------------ */

function placementDigest(
  placements: readonly ArmorChildPlacement[],
  extra: readonly (string | number)[] = [],
): string {
  return fnv1a64Hex(
    JSON.stringify([
      placements.map((p) => [
        p.bindingId,
        p.childId,
        round9(p.position.x), round9(p.position.y), round9(p.position.z),
        round9(p.rotation.x), round9(p.rotation.y), round9(p.rotation.z), round9(p.rotation.w),
        round9(p.scale.x), round9(p.scale.y), round9(p.scale.z),
        p.preservedManualEdit === true ? 1 : 0,
      ]),
      extra,
    ]),
  )
}

/** FNV digest of a record's params, exclusions, owned slots and binding poses. */
export function industrialRecipeSignature(record: IndustrialRecipeRecord): string {
  return fnv1a64Hex(
    JSON.stringify({
      id: record.id,
      preset: record.preset,
      seed: record.seed,
      supportId: record.supportId,
      params: record.params,
      exclusions: record.exclusions,
      overrides: record.overrides,
      ownedSlots: record.ownedSlots.map((slot) => [
        slot.childId,
        slot.role,
        slot.slotKey,
        slot.theta === undefined ? null : round9(slot.theta),
        slot.axialNormalized === undefined ? null : round9(slot.axialNormalized),
        slot.u === undefined ? null : round9(slot.u),
        slot.v === undefined ? null : round9(slot.v),
        slot.stationT === undefined ? null : round9(slot.stationT),
      ]),
      bindings: (record.bindings ?? []).map((binding) => [
        binding.id,
        binding.childId,
        binding.lastGeneratedPlacement === undefined
          ? null
          : [
              round9(binding.lastGeneratedPlacement.position.x),
              round9(binding.lastGeneratedPlacement.position.y),
              round9(binding.lastGeneratedPlacement.position.z),
            ],
      ]),
      bundleRuns: record.bundleRunIds ?? [],
    }),
  )
}

function finalizeRecord(
  record: Omit<IndustrialRecipeRecord, 'signature'>,
): IndustrialRecipeRecord {
  const draft = { ...record, signature: '' } as IndustrialRecipeRecord
  draft.signature = industrialRecipeSignature(draft)
  return draft
}

/** Deep-clone a record (JSON round-trip; records are JSON by construction). */
export function cloneIndustrialRecipeRecord(record: IndustrialRecipeRecord): IndustrialRecipeRecord {
  requireValidRecord(record)
  return cloneJson(record)
}

/* ------------------------------------------------------------------ */
/* Service bundle planning.                                            */
/* ------------------------------------------------------------------ */

export interface IndustrialBundleRunPlan {
  runId: string
  childId: string
  kind: 'pipe' | 'cable'
  radius: number
  points: ArmorVec3[]
  length: number
  bend: SplineBendReport
}

export interface IndustrialBundleChildPlan {
  childId: string
  role: 'clamp' | 'junction'
  runId?: string
  stationT?: number
  end?: 'start' | 'end'
  position: ArmorVec3
  rotation: ArmorQuaternion
  scale: ArmorVec3
}

export interface IndustrialBundlePlan {
  centre: ArmorVec3[]
  frames: BundledPathFrame[]
  runs: IndustrialBundleRunPlan[]
  children: IndustrialBundleChildPlan[]
  ownedChildIds: string[]
  ownedSlots: IndustrialOwnedSlotRecord[]
  excludedChildren: { childId: string; stationT: number; maskIndex: number }[]
  violations: Array<SplineBendViolation & { runId: string }>
  bendOk: boolean
}

export interface IndustrialBundleConflict {
  childId: string
  code: string
  message: string
}

export interface PlanIndustrialBundleInput {
  idPrefix: string
  path: readonly ArmorVec3[]
  bundle: IndustrialBundleParams
  exclusions?: readonly IndustrialExclusionMask[]
  overrides?: Record<string, IndustrialChildOverride>
  /** When true, clamp/junction excluded by a mask but pinned by an override is retained (and reported via the regeneration conflicts). */
  keepOverriddenInExclusion?: boolean
  limits?: { maxChildren?: number }
}

/**
 * Stable station key for clamp ids (repair round): clamp identity
 * derives from the station VALUE (`0.5` → `"0.5"`), never from sorted
 * rank, so inserting/removing another station cannot migrate a pin to
 * a different station. Station values are record params (JSON), so
 * the 9-decimal rounding here is exact for any persisted value.
 */
function stationKey(stationT: number): string {
  return String(round9(stationT))
}

/** Stable clamp child id for one station (`${idPrefix}-clamp-${station}`). */
export function industrialClampChildId(idPrefix: string, stationT: number): string {
  return `${idPrefix}-clamp-${stationKey(stationT)}`
}

function findStation(stations: readonly number[], stationT: number): number | undefined {
  return stations.find((candidate) => Math.abs(candidate - stationT) <= 1e-9)
}

/**
 * Plan one bundled service run: Catmull-Rom centre path resampled via
 * `splineSweep`, parallel runs offset in transported frames, bend
 * limits measured per run, clamps at declared stations and junctions
 * at run ends. Deterministic for identical inputs. Under the default
 * `bendPolicy: 'reject'`, any bend-limit violation throws
 * `bend-limit-exceeded` before children are returned.
 */
export function planIndustrialBundle(input: PlanIndustrialBundleInput): {
  plan: IndustrialBundlePlan
  conflicts: IndustrialBundleConflict[]
} {
  if (typeof input.idPrefix !== 'string' || !ID_PREFIX_PATTERN.test(input.idPrefix)) {
    fail('invalid-params', 'idPrefix', 'bundle idPrefix must be a stable id pattern string')
  }
  validateBundleParams(input.bundle)
  const masks = input.exclusions ?? []
  validateExclusions(masks)
  const overrides = input.overrides ?? {}
  validateOverrides(overrides)
  const maxChildren = input.limits?.maxChildren ?? MAX_INDUSTRIAL_CHILDREN_PER_RECIPE
  const totalChildren =
    input.bundle.runs.length +
    input.bundle.clampStationsT.length +
    (input.bundle.junctionAtEnds === false ? 0 : input.bundle.runs.length * 2)
  checkBudget(totalChildren, maxChildren, 'params.bundle')

  const sampled = sampleBundledSplinePaths(input.path, {
    steps: input.bundle.steps,
    offsets: input.bundle.runs.map((run) => ({
      normal: run.normalOffset,
      bitangent: run.bitangentOffset,
    })),
    ...(input.bundle.upHint === undefined ? {} : { upHint: cloneVec3(input.bundle.upHint) }),
  })
  const limits = {
    ...(input.bundle.maxTurnDegrees === undefined ? {} : { maxTurnDegrees: input.bundle.maxTurnDegrees }),
    ...(input.bundle.minBendRadius === undefined ? {} : { minBendRadius: input.bundle.minBendRadius }),
  }
  const violations: Array<SplineBendViolation & { runId: string }> = []
  const runs: IndustrialBundleRunPlan[] = input.bundle.runs.map((runParams, runIndex) => {
    const points = sampled.runs[runIndex].map(cloneVec3)
    let length = 0
    for (let i = 1; i < points.length; i += 1) {
      length += lengthVec3(subVec3(points[i], points[i - 1]))
    }
    const bend = measureSplineBends(points, limits)
    for (const violation of bend.violations) violations.push({ ...violation, runId: runParams.id })
    return {
      runId: runParams.id,
      childId: `${input.idPrefix}-run-${runParams.id}`,
      kind: runParams.kind,
      radius: runParams.radius,
      points,
      length,
      bend,
    }
  })
  const bendOk = violations.length === 0
  if (!bendOk && (input.bundle.bendPolicy ?? 'reject') === 'reject') {
    const worst = violations[0]
    fail(
      'bend-limit-exceeded',
      'params.bundle',
      `run "${worst.runId}" violates bend limits at station ${worst.index} (${worst.reason}: turn ${worst.turnDegrees.toFixed(3)} degrees, radius ${worst.bendRadius === null ? 'null' : worst.bendRadius.toFixed(6)})`,
      worst.runId,
    )
  }

  const conflicts: IndustrialBundleConflict[] = []
  const children: IndustrialBundleChildPlan[] = []
  const excludedChildren: IndustrialBundlePlan['excludedChildren'] = []
  const withOffset = (childId: string, base: ArmorVec3): ArmorVec3 => {
    const offset = overrides[childId]?.positionOffset
    return offset === undefined
      ? cloneVec3(base)
      : { x: base.x + offset.x, y: base.y + offset.y, z: base.z + offset.z }
  }

  // Clamp span across the bundle in frame axes.
  let normalMin = Number.POSITIVE_INFINITY
  let normalMax = Number.NEGATIVE_INFINITY
  let bitanMin = Number.POSITIVE_INFINITY
  let bitanMax = Number.NEGATIVE_INFINITY
  for (const run of input.bundle.runs) {
    normalMin = Math.min(normalMin, run.normalOffset - run.radius)
    normalMax = Math.max(normalMax, run.normalOffset + run.radius)
    bitanMin = Math.min(bitanMin, run.bitangentOffset - run.radius)
    bitanMax = Math.max(bitanMax, run.bitangentOffset + run.radius)
  }
  const clampScaleNormal = Math.max(normalMax - normalMin, 1e-6)
  const clampScaleBitangent = Math.max(bitanMax - bitanMin, 1e-6)
  const clampThickness = input.bundle.clampThickness ?? 0.08

  const sortedStations = [...input.bundle.clampStationsT].sort((a, b) => a - b)
  sortedStations.forEach((stationT) => {
    const childId = industrialClampChildId(input.idPrefix, stationT)
    const maskIndex = industrialExclusionIndex({ stationT }, masks)
    if (maskIndex >= 0) {
      const pinned = overrides[childId] !== undefined
      if (pinned && input.keepOverriddenInExclusion === true) {
        conflicts.push({
          childId,
          code: 'override-retained-in-exclusion',
          message: `clamp "${childId}" has a pinned override inside exclusion mask ${maskIndex}; retained by keepOverriddenInExclusion`,
        })
      } else {
        if (pinned) {
          conflicts.push({
            childId,
            code: 'override-excluded',
            message: `clamp "${childId}" has a pinned override inside exclusion mask ${maskIndex}; exclusion wins and the clamp is removed`,
          })
        }
        excludedChildren.push({ childId, stationT, maskIndex })
        return
      }
    }
    const sampleIndex = Math.round(stationT * input.bundle.steps)
    const frame = sampled.frames[sampleIndex]
    children.push({
      childId,
      role: 'clamp',
      stationT,
      position: withOffset(childId, frame.point),
      rotation: bundledFrameQuaternion(frame),
      scale: { x: clampThickness, y: clampScaleNormal, z: clampScaleBitangent },
    })
  })

  if (input.bundle.junctionAtEnds !== false) {
    for (const run of runs) {
      for (const end of ['start', 'end'] as const) {
        const childId = `${input.idPrefix}-junction-${run.runId}-${end}`
        const stationT = end === 'start' ? 0 : 1
        const maskIndex = industrialExclusionIndex({ stationT }, masks)
        if (maskIndex >= 0 && overrides[childId] === undefined) {
          excludedChildren.push({ childId, stationT, maskIndex })
          continue
        }
        if (maskIndex >= 0 && overrides[childId] !== undefined && input.keepOverriddenInExclusion !== true) {
          conflicts.push({
            childId,
            code: 'override-excluded',
            message: `junction "${childId}" has a pinned override inside exclusion mask ${maskIndex}; exclusion wins and the junction is removed`,
          })
          excludedChildren.push({ childId, stationT, maskIndex })
          continue
        }
        if (maskIndex >= 0 && overrides[childId] !== undefined) {
          conflicts.push({
            childId,
            code: 'override-retained-in-exclusion',
            message: `junction "${childId}" has a pinned override inside exclusion mask ${maskIndex}; retained by keepOverriddenInExclusion`,
          })
        }
        const frame = end === 'start' ? sampled.frames[0] : sampled.frames[sampled.frames.length - 1]
        const point = end === 'start' ? run.points[0] : run.points[run.points.length - 1]
        const diameter = run.radius * 2.6
        children.push({
          childId,
          role: 'junction',
          runId: run.runId,
          end,
          position: withOffset(childId, point),
          rotation: bundledFrameQuaternion(frame),
          scale: { x: diameter, y: diameter, z: diameter },
        })
      }
    }
  }

  const ownedChildIds = [...runs.map((run) => run.childId), ...children.map((child) => child.childId)]
  const ownedSlots: IndustrialOwnedSlotRecord[] = [
    ...runs.map((run) => ({
      childId: run.childId,
      role: run.kind,
      slotKey: `run-${run.runId}`,
    })),
    ...children.map((child) => ({
      childId: child.childId,
      role: child.role,
      slotKey: child.role === 'clamp' ? `clamp-${stationKey(child.stationT ?? 0)}` : `junction-${child.runId}-${child.end}`,
      ...(child.stationT === undefined ? {} : { stationT: child.stationT }),
    })),
  ]
  return {
    plan: {
      centre: sampled.centre.map(cloneVec3),
      frames: sampled.frames,
      runs,
      children,
      ownedChildIds,
      ownedSlots,
      excludedChildren,
      violations,
      bendOk,
    },
    conflicts,
  }
}

/* ------------------------------------------------------------------ */
/* Initial planning.                                                   */
/* ------------------------------------------------------------------ */

export interface PlanIndustrialRecipeInput {
  id: string
  preset: IndustrialPresetKind
  supportId: string
  params: IndustrialRecipeParams
  exclusions?: readonly IndustrialExclusionMask[]
  overrides?: Record<string, IndustrialChildOverride>
  supports: readonly ArmorSupportSnapshot[]
  supportWorldById?: ReadonlyMap<string, ArmorAffine>
  childParentWorldByChildId?: ReadonlyMap<string, ArmorAffine>
  limits?: { maxChildren?: number }
}

export interface IndustrialExcludedSlot {
  slotKey: string
  childId: string
  maskIndex: number
}

export interface IndustrialPlan {
  record: IndustrialRecipeRecord
  /** G4 placements for surface-bound presets (empty for bundles). */
  placements: ArmorChildPlacement[]
  /** Bundle specimens/children for `service-bundle` (undefined otherwise). */
  bundle?: IndustrialBundlePlan
  /** Non-fatal conflicts (pinned overrides inside exclusion masks). */
  conflicts: IndustrialBundleConflict[]
  excludedSlots: IndustrialExcludedSlot[]
  totals: { children: number; bindings: number; excluded: number }
  digest: string
  transaction: {
    kind: 'industrial-recipe'
    undoLabel: string
    affectedChildIds: string[]
  }
}

function bundleDigestExtras(plan: IndustrialBundlePlan): (string | number)[] {
  const extras: (string | number)[] = []
  for (const run of plan.runs) {
    extras.push(run.childId)
    for (const point of run.points) {
      extras.push(round9(point.x), round9(point.y), round9(point.z))
    }
  }
  for (const child of plan.children) {
    extras.push(
      child.childId,
      round9(child.position.x), round9(child.position.y), round9(child.position.z),
      round9(child.rotation.x), round9(child.rotation.y), round9(child.rotation.z), round9(child.rotation.w),
    )
  }
  return extras
}

/**
 * Plan a fresh industrial recipe: lattice → budget → exclusions →
 * binding capture → one G4 reflow (surface kinds) or bundle sampling
 * (service-bundle). Returns the persisted record plus placements; the
 * caller publishes them as a single undoable edit.
 */
export function planIndustrialRecipe(input: PlanIndustrialRecipeInput): IndustrialPlan {
  if (typeof input.id !== 'string' || input.id.length === 0) {
    fail('invalid-params', 'id', 'recipe id must be a non-empty string')
  }
  if (typeof input.supportId !== 'string' || input.supportId.length === 0) {
    fail('invalid-params', 'supportId', 'supportId must be a non-empty string')
  }
  const params = normalizeIndustrialParams(input.preset, input.params)
  const masks = cloneJson(input.exclusions ?? []) as IndustrialExclusionMask[]
  validateExclusions(masks)
  const overrides = cloneJson(input.overrides ?? {}) as Record<string, IndustrialChildOverride>
  validateOverrides(overrides)
  const maxChildren = input.limits?.maxChildren ?? MAX_INDUSTRIAL_CHILDREN_PER_RECIPE
  checkBudget(latticeChildCount(input.preset, params), maxChildren)

  if (input.preset === 'service-bundle') {
    const surface = params.surface as Extract<IndustrialSurfaceSpec, { kind: 'path' }>
    const { plan: bundlePlan, conflicts } = planIndustrialBundle({
      idPrefix: params.idPrefix,
      path: surface.path,
      bundle: params.bundle!,
      exclusions: masks,
      overrides,
      limits: { maxChildren },
    })
    const bundleChildPositions: Record<string, ArmorVec3> = {}
    for (const child of bundlePlan.children) bundleChildPositions[child.childId] = cloneVec3(child.position)
    const record = finalizeRecord({
      kind: INDUSTRIAL_RECIPE_KIND,
      version: INDUSTRIAL_RECIPE_VERSION,
      id: input.id,
      preset: input.preset,
      seed: params.seed ?? 0,
      supportId: input.supportId,
      params,
      exclusions: masks,
      overrides,
      ownedChildIds: bundlePlan.ownedChildIds,
      ownedSlots: bundlePlan.ownedSlots,
      bundleRunIds: bundlePlan.runs.map((run) => run.childId),
      bundleChildPositions,
    })
    return {
      record,
      placements: [],
      bundle: bundlePlan,
      conflicts,
      excludedSlots: bundlePlan.excludedChildren.map((excluded) => ({
        slotKey: excluded.childId,
        childId: excluded.childId,
        maskIndex: excluded.maskIndex,
      })),
      totals: {
        children: bundlePlan.ownedChildIds.length,
        bindings: 0,
        excluded: bundlePlan.excludedChildren.length,
      },
      digest: placementDigest([], bundleDigestExtras(bundlePlan)),
      transaction: {
        kind: 'industrial-recipe',
        undoLabel: `Generate ${input.preset} recipe`,
        affectedChildIds: [...bundlePlan.ownedChildIds],
      },
    }
  }

  const snapshot = supportSnapshot(input.supports, input.supportId)
  const { slots, ringExcludedSteps } = generateLattice(input.preset, params, masks)
  const excludedSlots: IndustrialExcludedSlot[] = []
  const initialConflicts: IndustrialBundleConflict[] = []
  const activeSlots: IndustrialSlotDescriptor[] = []
  for (const slot of slots) {
    let maskIndex = industrialExclusionIndex(slotPointOf(slot), masks)
    if (
      maskIndex < 0 &&
      ringExcludedSteps !== undefined &&
      slot.col >= 0 &&
      ringExcludedSteps.has(slot.col)
    ) {
      // Ring pre-exclusion already applied inside generateLattice;
      // attribute it to the first theta-window mask for reporting.
      maskIndex = masks.findIndex((m) => m.kind === 'theta-window')
    }
    if (maskIndex >= 0) {
      excludedSlots.push({ slotKey: slot.slotKey, childId: slot.childId, maskIndex })
      if (overrides[slot.childId] !== undefined) {
        initialConflicts.push({
          childId: slot.childId,
          code: 'override-excluded',
          message: `child "${slot.childId}" has a pinned override inside exclusion mask ${maskIndex}; exclusion wins and the child is not generated`,
        })
      }
    } else {
      activeSlots.push(slot)
    }
  }

  const bindings = activeSlots.map((slot) => {
    const captured = captureSlotBinding(
      input.preset,
      slot,
      params,
      input.supportId,
      snapshot,
      resolveSlotDims(input.preset, slot, params, snapshot),
    )
    const override = overrides[slot.childId]
    return override === undefined ? captured : applyPin(captured, override)
  })
  const reflow = planCurvedArmorReflow({
    bindings,
    supports: input.supports,
    ...(input.supportWorldById === undefined ? {} : { supportWorldById: input.supportWorldById }),
    ...(input.childParentWorldByChildId === undefined
      ? {}
      : { childParentWorldByChildId: input.childParentWorldByChildId }),
  })
  const record = finalizeRecord({
    kind: INDUSTRIAL_RECIPE_KIND,
    version: INDUSTRIAL_RECIPE_VERSION,
    id: input.id,
    preset: input.preset,
    seed: params.seed ?? 0,
    supportId: input.supportId,
    params,
    exclusions: masks,
    overrides,
    ownedChildIds: activeSlots.map((slot) => slot.childId),
    ownedSlots: activeSlots.map(ownedSlotRecordOf),
    bindings: reflow.nextBindings,
  })
  return {
    record,
    placements: reflow.placements,
    conflicts: initialConflicts,
    excludedSlots,
    totals: {
      children: activeSlots.length,
      bindings: reflow.nextBindings.length,
      excluded: excludedSlots.length,
    },
    digest: reflow.digest,
    transaction: {
      kind: 'industrial-recipe',
      undoLabel: `Generate ${input.preset} recipe`,
      affectedChildIds: [...reflow.affectedChildIds],
    },
  }
}

/* ------------------------------------------------------------------ */
/* Regeneration (resize / re-mask / re-pin over owned children only).  */
/* ------------------------------------------------------------------ */

export interface IndustrialRegenerationDiff {
  addedChildIds: string[]
  removedChildIds: string[]
  retainedChildIds: string[]
  movedChildIds: string[]
  /** Previously owned children dropped because a mask now covers them. */
  excludedChildIds: string[]
  /** Children regenerated with a pinned override applied. */
  pinnedChildIds: string[]
  conflicts: IndustrialBundleConflict[]
}

export interface PlanIndustrialRegenerationInput {
  record: IndustrialRecipeRecord
  supports: readonly ArmorSupportSnapshot[]
  /** Parameter changes merged over the record (normalized/validated). */
  updatedParams?: Partial<IndustrialRecipeParams>
  /** Replacement exclusion masks; omitted keeps the record's masks. */
  updatedExclusions?: readonly IndustrialExclusionMask[]
  /**
   * Override changes keyed by child id; `null` clears the pin for that
   * child. Omitted children keep their recorded pins.
   */
  overrideChanges?: Record<string, IndustrialChildOverride | null>
  /** Retain pinned children falling inside a mask (still reported as conflicts). */
  keepOverriddenInExclusion?: boolean
  supportWorldById?: PlanIndustrialRecipeInput['supportWorldById']
  childParentWorldByChildId?: PlanIndustrialRecipeInput['childParentWorldByChildId']
  currentChildPlacements?: ReadonlyMap<string, ArmorChildPlacement>
  manualEditPolicy?: CurvedArmorManualEditPolicy
  limits?: { maxChildren?: number; maxBindings?: number }
}

export interface IndustrialRegenerationPlan {
  record: IndustrialRecipeRecord
  placements: ArmorChildPlacement[]
  bundle?: IndustrialBundlePlan
  diff: IndustrialRegenerationDiff
  digest: string
  transaction: {
    kind: 'industrial-reflow'
    undoLabel: string
    affectedChildIds: string[]
  }
}

function applyPin(
  binding: CurvedArmorBinding,
  override: IndustrialChildOverride,
): CurvedArmorBinding {
  return withCurvedArmorManualOffset(
    binding,
    override.offset ?? binding.offset,
    override.twistDegrees ?? binding.twistDegrees,
  )
}

function placementsMoved(
  baseline: ArmorChildPlacement | undefined,
  published: ArmorChildPlacement,
): boolean {
  if (baseline === undefined || published.preservedManualEdit === true) return false
  const posMoved =
    Math.abs(baseline.position.x - published.position.x) > 1e-7 ||
    Math.abs(baseline.position.y - published.position.y) > 1e-7 ||
    Math.abs(baseline.position.z - published.position.z) > 1e-7
  const rotMoved =
    Math.abs(baseline.rotation.x - published.rotation.x) > 1e-7 ||
    Math.abs(baseline.rotation.y - published.rotation.y) > 1e-7 ||
    Math.abs(baseline.rotation.z - published.rotation.z) > 1e-7 ||
    Math.abs(baseline.rotation.w - published.rotation.w) > 1e-7
  return posMoved || rotMoved
}

/**
 * Regenerate a recorded recipe against current supports. Only owned
 * children are ever added, removed or moved; inputs are never mutated
 * and any rejection (budget, bend limits, changed anchor, manual-edit
 * conflict under `reject`) publishes nothing.
 */
export function planIndustrialRegeneration(
  input: PlanIndustrialRegenerationInput,
): IndustrialRegenerationPlan {
  requireValidRecord(input.record)
  const prior = cloneJson(input.record)
  const preset = prior.preset

  // Merge params/exclusions/overrides without touching the input record.
  const mergedParamsRaw: IndustrialRecipeParams = {
    ...cloneJson(prior.params),
    ...(input.updatedParams === undefined ? {} : cloneJson(input.updatedParams)),
  }
  // Partial surface/bundle updates merge one level deep so callers can
  // move a theta range or the path without restating the whole spec.
  if (input.updatedParams?.surface !== undefined && prior.params.surface.kind === input.updatedParams.surface.kind) {
    mergedParamsRaw.surface = {
      ...(prior.params.surface as object),
      ...(input.updatedParams.surface as object),
    } as IndustrialRecipeParams['surface']
  }
  if (
    input.updatedParams?.bundle !== undefined &&
    prior.params.bundle !== undefined &&
    input.updatedParams.bundle !== null
  ) {
    mergedParamsRaw.bundle = {
      ...cloneJson(prior.params.bundle),
      ...cloneJson(input.updatedParams.bundle),
    }
  }
  const params = normalizeIndustrialParams(preset, mergedParamsRaw)
  const masks = cloneJson(input.updatedExclusions ?? prior.exclusions) as IndustrialExclusionMask[]
  validateExclusions(masks)
  const overrides: Record<string, IndustrialChildOverride> = cloneJson(prior.overrides)
  if (input.overrideChanges !== undefined) {
    for (const [childId, change] of Object.entries(input.overrideChanges)) {
      if (change === null) delete overrides[childId]
      else overrides[childId] = cloneJson(change)
    }
  }
  validateOverrides(overrides)
  const maxChildren = input.limits?.maxChildren ?? MAX_INDUSTRIAL_CHILDREN_PER_RECIPE
  checkBudget(latticeChildCount(preset, params), maxChildren)

  const priorOwned = new Set(prior.ownedChildIds)
  const conflicts: IndustrialBundleConflict[] = []

  /* ---------------- service bundle ---------------- */
  if (preset === 'service-bundle') {
    const surface = params.surface as Extract<IndustrialSurfaceSpec, { kind: 'path' }>
    // Repair round: clamp pins migrate by STATION, never by sorted
    // rank. Legacy records keyed clamps by rank (`${prefix}-clamp-${n}`);
    // current ids are station-derived. A pin whose station still exists
    // moves to the stable id (reported); a pin whose station was
    // removed is dropped and reported — never silently re-homed onto a
    // neighbouring station.
    const priorClampStationByChildId = new Map<string, number>()
    for (const slot of prior.ownedSlots) {
      if (slot.role === 'clamp' && slot.stationT !== undefined) {
        priorClampStationByChildId.set(slot.childId, slot.stationT)
      }
    }
    const stableClampIdFor = (childId: string): string => {
      const stationT = priorClampStationByChildId.get(childId)
      return stationT === undefined ? childId : industrialClampChildId(params.idPrefix, stationT)
    }
    for (const childId of Object.keys(overrides)) {
      const stationT = priorClampStationByChildId.get(childId)
      if (stationT === undefined) continue
      const stableId = industrialClampChildId(params.idPrefix, stationT)
      const override = overrides[childId]
      if (findStation(params.bundle!.clampStationsT, stationT) === undefined) {
        // Station gone (either id format): drop + report, never re-home.
        delete overrides[childId]
        conflicts.push({
          childId,
          code: 'override-station-removed',
          message: `clamp override for "${childId}" (station ${stationT}) dropped: the station is no longer in clampStationsT`,
        })
        continue
      }
      if (stableId === childId) continue
      delete overrides[childId]
      if (overrides[stableId] === undefined) overrides[stableId] = override
      conflicts.push({
        childId: stableId,
        code: 'override-migrated-by-station',
        message: `clamp override migrated from legacy id "${childId}" to station-stable id "${stableId}" (station ${stationT}); the pin stays at its station`,
      })
    }
    // Station-aware owned identity for the diff (legacy rank ids map to
    // their stable station ids; everything else 1:1).
    const priorEffectiveIds: string[] = []
    for (const ownedId of prior.ownedChildIds) {
      const effective = stableClampIdFor(ownedId)
      if (!priorEffectiveIds.includes(effective)) priorEffectiveIds.push(effective)
    }
    const priorOwnedEffective = new Set(priorEffectiveIds)
    const { plan: bundlePlan, conflicts: bundleConflicts } = planIndustrialBundle({
      idPrefix: params.idPrefix,
      path: surface.path,
      bundle: params.bundle!,
      exclusions: masks,
      overrides,
      keepOverriddenInExclusion: input.keepOverriddenInExclusion,
      limits: { maxChildren },
    })
    conflicts.push(...bundleConflicts)
    const nextOwned = new Set(bundlePlan.ownedChildIds)
    const addedChildIds = bundlePlan.ownedChildIds.filter((id) => !priorOwnedEffective.has(id))
    const removedChildIds = priorEffectiveIds.filter((id) => !nextOwned.has(id))
    const retainedChildIds = bundlePlan.ownedChildIds.filter((id) => priorOwnedEffective.has(id))
    const excludedChildIds = bundlePlan.excludedChildren
      .map((excluded) => excluded.childId)
      .filter((id) => priorOwnedEffective.has(id))
    // Baseline positions remapped onto stable clamp ids for moved-detection.
    const priorPositions: Record<string, ArmorVec3> = { ...(prior.bundleChildPositions ?? {}) }
    for (const [oldId, position] of Object.entries(prior.bundleChildPositions ?? {})) {
      const stableId = stableClampIdFor(oldId)
      if (stableId !== oldId && priorPositions[stableId] === undefined) {
        priorPositions[stableId] = position
      }
    }
    const movedChildIds: string[] = []
    for (const child of bundlePlan.children) {
      const before = priorPositions[child.childId]
      if (
        before !== undefined &&
        (Math.abs(before.x - child.position.x) > 1e-9 ||
          Math.abs(before.y - child.position.y) > 1e-9 ||
          Math.abs(before.z - child.position.z) > 1e-9)
      ) {
        movedChildIds.push(child.childId)
      }
    }
    const bundleChildPositions: Record<string, ArmorVec3> = {}
    for (const child of bundlePlan.children) bundleChildPositions[child.childId] = cloneVec3(child.position)
    const record = finalizeRecord({
      kind: INDUSTRIAL_RECIPE_KIND,
      version: INDUSTRIAL_RECIPE_VERSION,
      id: prior.id,
      preset,
      seed: params.seed ?? 0,
      supportId: prior.supportId,
      params,
      exclusions: masks,
      overrides,
      ownedChildIds: bundlePlan.ownedChildIds,
      ownedSlots: bundlePlan.ownedSlots,
      bundleRunIds: bundlePlan.runs.map((run) => run.childId),
      bundleChildPositions,
    })
    return {
      record,
      placements: [],
      bundle: bundlePlan,
      diff: {
        addedChildIds,
        removedChildIds,
        retainedChildIds,
        movedChildIds,
        excludedChildIds,
        pinnedChildIds: bundlePlan.children
          .map((child) => child.childId)
          .filter((id) => overrides[id] !== undefined),
        conflicts,
      },
      digest: placementDigest([], bundleDigestExtras(bundlePlan)),
      transaction: {
        kind: 'industrial-reflow',
        undoLabel: 'Regenerate industrial recipe',
        affectedChildIds: [...addedChildIds, ...removedChildIds, ...movedChildIds],
      },
    }
  }

  /* ---------------- surface-bound presets ---------------- */
  const snapshot = supportSnapshot(input.supports, prior.supportId)
  const { slots, ringExcludedSteps } = generateLattice(preset, params, masks)
  const priorSlotsByChildId = new Map(prior.ownedSlots.map((slot) => [slot.childId, slot] as const))
  const priorBindingsByChildId = new Map(
    (prior.bindings ?? []).map((binding) => [binding.childId, binding] as const),
  )
  const expectedKind = params.surface.kind === 'cylinder' ? 'cylinder' : 'face'

  const activeSlots: IndustrialSlotDescriptor[] = []
  const excludedChildIds: string[] = []
  const removedChildIds: string[] = []
  for (const slot of slots) {
    let maskIndex = industrialExclusionIndex(slotPointOf(slot), masks)
    if (maskIndex < 0 && ringExcludedSteps !== undefined && slot.col >= 0 && ringExcludedSteps.has(slot.col)) {
      maskIndex = masks.findIndex((m) => m.kind === 'theta-window')
    }
    const pinned = overrides[slot.childId] !== undefined
    if (maskIndex >= 0) {
      if (pinned && input.keepOverriddenInExclusion === true) {
        conflicts.push({
          childId: slot.childId,
          code: 'override-retained-in-exclusion',
          message: `child "${slot.childId}" has a pinned override inside exclusion mask ${maskIndex}; retained by keepOverriddenInExclusion`,
        })
        activeSlots.push(slot)
      } else {
        if (pinned) {
          conflicts.push({
            childId: slot.childId,
            code: 'override-excluded',
            message: `child "${slot.childId}" has a pinned override inside exclusion mask ${maskIndex}; exclusion wins and the child is removed`,
          })
        }
        if (priorOwned.has(slot.childId)) {
          excludedChildIds.push(slot.childId)
          removedChildIds.push(slot.childId)
        }
      }
      continue
    }
    activeSlots.push(slot)
  }
  // Slots that vanished from the lattice entirely (rows/cols shrank).
  const activeIds = new Set(activeSlots.map((slot) => slot.childId))
  for (const ownedId of prior.ownedChildIds) {
    if (!activeIds.has(ownedId) && !removedChildIds.includes(ownedId)) {
      removedChildIds.push(ownedId)
    }
  }
  const addedChildIds = activeSlots.map((slot) => slot.childId).filter((id) => !priorOwned.has(id))
  const retainedChildIds = activeSlots.map((slot) => slot.childId).filter((id) => priorOwned.has(id))

  const bindings: CurvedArmorBinding[] = []
  const pinnedChildIds: string[] = []
  for (const slot of activeSlots) {
    const dims = resolveSlotDims(preset, slot, params, snapshot)
    const priorSlot = priorSlotsByChildId.get(slot.childId)
    const priorBinding = priorBindingsByChildId.get(slot.childId)
    let binding: CurvedArmorBinding
    const reusable =
      priorBinding !== undefined &&
      priorSlot !== undefined &&
      priorBinding.kind === expectedKind &&
      // Surface identity is part of reuse: retargeting the recipe to a
      // moved cylinder centre or another face recaptures bindings
      // instead of silently resolving on the previous surface.
      surfaceIdentityEqual(prior.params.surface, params.surface) &&
      bindingMatchesSurface(priorBinding, params.surface) &&
      coordsEqual(priorSlot, slot)
    if (reusable) {
      // Unchanged parameter coordinates: reuse the recorded binding so
      // the saved anchor witness validates against the current facets
      // and G4 resamples the actual (possibly resized) surface.
      binding = cloneJson(priorBinding!)
      binding.childScale = dims
      // Clearance/twist follow the merged recipe params, not drift. A
      // cleared pin also reverts the transported offset to zero (the
      // recorded binding may carry a previously applied pin).
      binding.clearance = params.clearance ?? 0
      if (overrides[slot.childId] === undefined) {
        binding.twistDegrees = params.twistDegrees ?? 0
        binding.offset = { x: 0, y: 0, z: 0 }
        delete binding.manualPinAwaitingReflow
      }
    } else {
      binding = captureSlotBinding(preset, slot, params, prior.supportId, snapshot, dims)
      if (priorBinding?.lastGeneratedPlacement !== undefined) {
        // Preserve the drift baseline across a coordinate recapture.
        binding.lastGeneratedPlacement = cloneJson(priorBinding.lastGeneratedPlacement)
      }
    }
    const override = overrides[slot.childId]
    if (override !== undefined) {
      binding = applyPin(binding, override)
      pinnedChildIds.push(slot.childId)
    }
    bindings.push(binding)
  }

  const reflow = planCurvedArmorReflow({
    bindings,
    supports: input.supports,
    ...(input.supportWorldById === undefined ? {} : { supportWorldById: input.supportWorldById }),
    ...(input.childParentWorldByChildId === undefined
      ? {}
      : { childParentWorldByChildId: input.childParentWorldByChildId }),
    ...(input.currentChildPlacements === undefined
      ? {}
      : { currentChildPlacements: input.currentChildPlacements }),
    ...(input.manualEditPolicy === undefined ? {} : { manualEditPolicy: input.manualEditPolicy }),
    ...(input.limits?.maxBindings === undefined
      ? {}
      : { limits: { maxBindings: input.limits.maxBindings } }),
  })

  const baselineByChildId = new Map(
    (prior.bindings ?? [])
      .filter((binding) => binding.lastGeneratedPlacement !== undefined)
      .map((binding) => [binding.childId, binding.lastGeneratedPlacement!] as const),
  )
  const movedChildIds = reflow.placements
    .filter((placement) => placementsMoved(baselineByChildId.get(placement.childId), placement))
    .map((placement) => placement.childId)

  const record = finalizeRecord({
    kind: INDUSTRIAL_RECIPE_KIND,
    version: INDUSTRIAL_RECIPE_VERSION,
    id: prior.id,
    preset,
    seed: params.seed ?? 0,
    supportId: prior.supportId,
    params,
    exclusions: masks,
    overrides,
    ownedChildIds: activeSlots.map((slot) => slot.childId),
    ownedSlots: activeSlots.map(ownedSlotRecordOf),
    bindings: reflow.nextBindings,
  })
  return {
    record,
    placements: reflow.placements,
    diff: {
      addedChildIds,
      removedChildIds,
      retainedChildIds,
      movedChildIds,
      excludedChildIds,
      pinnedChildIds,
      conflicts,
    },
    digest: reflow.digest,
    transaction: {
      kind: 'industrial-reflow',
      undoLabel: 'Regenerate industrial recipe',
      affectedChildIds: [
        ...new Set([...addedChildIds, ...removedChildIds, ...movedChildIds]),
      ],
    },
  }
}

export type IndustrialRegenerationPreflightResult =
  | { ok: true; digest: string; diff: IndustrialRegenerationDiff; affectedChildIds: string[] }
  | { ok: false; code: string; path: string; message: string; childId?: string; bindingId?: string }

/**
 * Preflight a regeneration through the identical core as
 * {@link planIndustrialRegeneration}: same digest/diff on success,
 * same stable code/path on failure. Never throws for plan rejections.
 */
export function preflightIndustrialRegeneration(
  input: PlanIndustrialRegenerationInput,
): IndustrialRegenerationPreflightResult {
  try {
    const plan = planIndustrialRegeneration(input)
    return {
      ok: true,
      digest: plan.digest,
      diff: plan.diff,
      affectedChildIds: plan.transaction.affectedChildIds,
    }
  } catch (error) {
    if (error instanceof IndustrialRecipeError) {
      return {
        ok: false,
        code: error.code,
        path: error.path,
        message: error.message,
        ...(error.childId === undefined ? {} : { childId: error.childId }),
      }
    }
    if (error instanceof CurvedArmorError) {
      return {
        ok: false,
        code: error.code,
        path: error.path,
        message: error.message,
        ...(error.bindingId === undefined ? {} : { bindingId: error.bindingId }),
      }
    }
    // Spline-layer rejections keep their stable codes/fields instead
    // of collapsing into 'unexpected-error' (repair round).
    if (
      error instanceof SplineSweepError ||
      error instanceof SplineBendLimitError ||
      error instanceof BundledSplineOffsetError
    ) {
      return {
        ok: false,
        code: error.code,
        path: error.field,
        message: error.message,
      }
    }
    return {
      ok: false,
      code: 'unexpected-error',
      path: 'record',
      message: error instanceof Error ? error.message : 'unexpected preflight failure',
    }
  }
}

/* ------------------------------------------------------------------ */
/* Bake / detach.                                                      */
/* ------------------------------------------------------------------ */

/**
 * Bake one recipe: drop the record while keeping every owned binding
 * (with its last generated baseline) in place for the caller to keep
 * as ordinary editable data. Returns deep copies; the input record is
 * untouched.
 */
export function bakeIndustrialRecipe(record: IndustrialRecipeRecord): {
  ownedChildIds: string[]
  bindings: CurvedArmorBinding[]
  bundleRunIds: string[]
} {
  requireValidRecord(record)
  return {
    ownedChildIds: [...record.ownedChildIds],
    bindings: cloneJson(record.bindings ?? []),
    bundleRunIds: [...(record.bundleRunIds ?? [])],
  }
}

/**
 * Detach one surface-bound child, preserving its evaluated placement
 * verbatim (delegates to the G4 detach contract). Bundle children and
 * unknown ids reject with `detach-mismatch`.
 */
export function detachIndustrialChild(
  record: IndustrialRecipeRecord,
  childId: string,
  placement: ArmorChildPlacement,
): { childId: string; bindingId: string; placement: ArmorChildPlacement } {
  requireValidRecord(record)
  const binding = (record.bindings ?? []).find((candidate) => candidate.childId === childId)
  if (binding === undefined) {
    fail('detach-mismatch', 'childId', `child "${childId}" has no surface binding in recipe "${record.id}"`, childId)
  }
  return detachCurvedArmorBinding(binding!, placement)
}
