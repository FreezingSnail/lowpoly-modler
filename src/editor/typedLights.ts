/**
 * Typed cinematic light records (R01, lowpoly-modler-5pss.3.1).
 *
 * Opt-in point / spot / directional / rectangular emitters stored at the
 * document top level (`ProjectDocument.lights`), deliberately separate
 * from the legacy presentation point lights (`presentation.pointLights`,
 * M09) so existing projects round-trip unchanged: loading never migrates
 * legacy records, and the legacy eight-slot budget keeps counting them.
 *
 * A record carries a stable id, its kind, an optional parent node binding
 * (part or group id, or null for world space), a local transform
 * (position in meters + unit quaternion, local forward -Z), an enabled
 * flag, a linear intensity multiplier, authored sRGB bytes, an optional
 * aim target (absent/null means free rotation), and optional shadow
 * controls. Evaluation (R02/R03) consumes these records; this module owns
 * persistence shape, validation, cloning/remapping and pure document
 * transitions. Every transition validates the full candidate list before
 * returning a new document and never mutates its input, so a rejection
 * leaves the caller's document untouched and a successful transition is
 * exactly one history step upstream.
 *
 * This module imports only types from `./document` so the document
 * validator can import its runtime validators without a cycle.
 */

import type {
  PointLightRecord,
  ProjectDocument,
  ProjectPresentation,
  Quaternion,
  ValidationIssue,
  Vec3,
} from './document'

/** Supported typed emitter kinds. */
export const TYPED_LIGHT_KINDS = [
  'point',
  'spot',
  'directional',
  'rectangular',
] as const
export type TypedLightKind = (typeof TYPED_LIGHT_KINDS)[number]

/** Maximum typed light records stored in one document. */
export const MAX_TYPED_LIGHTS = 64

/**
 * Local-light slot budget shared with the legacy point lights (M09): the
 * eight existing slots are reused, counting each legacy point once and
 * each *enabled* local typed light (point/spot/rectangular) once.
 * Directional emitters are global and do not consume a local slot;
 * disabled locals are stored (bounded by {@link MAX_TYPED_LIGHTS}) but
 * occupy no slot.
 */
export const MAX_LOCAL_LIGHT_SLOTS = 8

/** Unit-quaternion acceptance tolerance: |length - 1| must not exceed this. */
export const TYPED_LIGHT_QUATERNION_TOLERANCE = 0.001

/** Fields shared by every typed light record. */
export interface TypedLightBase {
  /** Stable light id, unique across the typed list (never a node id). */
  id: string
  kind: TypedLightKind
  /** Optional display name; absent means unnamed. */
  name?: string
  /**
   * Parent node binding: an existing part or group id, or null for world
   * space. `position`/`rotation` are local to this parent (or world when
   * null). A light is a leaf: parents never include other lights.
   */
  parentNodeId: string | null
  /** Local position in meters (parent space, or world when unparented). */
  position: Vec3
  /** Local unit quaternion (XYZW); local forward is -Z. */
  rotation: Quaternion
  /** Authored enabled state; disabled lights occupy no local slot. */
  enabled: boolean
  /** Linear intensity multiplier; finite and nonnegative. */
  intensity: number
  /** Authored sRGB colour bytes [r,g,b] integers 0-255. */
  color: readonly [number, number, number]
  /**
   * Aim target node id (part or group). Absent/null means free rotation
   * from `rotation`. `aimOffset` (parent-of-target space offset in
   * meters, absent = origin) is only meaningful with a target.
   */
  aimTargetNodeId?: string | null
  /** Finite aim offset in meters; requires `aimTargetNodeId`. */
  aimOffset?: Vec3
  /** Optional shadow casting flag; absent means false. Stored for R08. */
  shadowEnabled?: boolean
  /** Optional shadow weight in [0,1]; absent means unspecified (full). */
  shadowWeight?: number
}

/** Point emitter: finite positive cutoff range, linear falloff to zero. */
export interface PointTypedLight extends TypedLightBase {
  kind: 'point'
  /** Finite positive cutoff distance in meters. */
  range: number
}

/** Spot emitter: range plus inner/outer half-angles in degrees. */
export interface SpotTypedLight extends TypedLightBase {
  kind: 'spot'
  /** Finite positive cutoff distance in meters. */
  range: number
  /** Inner cone half-angle in degrees: 0 <= inner <= outer < 90. */
  innerAngleDegrees: number
  /** Outer cone half-angle in degrees: 0 <= inner <= outer < 90. */
  outerAngleDegrees: number
}

/** Directional emitter: direction from local -Z; no range or cone. */
export interface DirectionalTypedLight extends TypedLightBase {
  kind: 'directional'
}

/** Rectangular (area) emitter face with a finite positive influence range. */
export interface RectangularTypedLight extends TypedLightBase {
  kind: 'rectangular'
  /** Emitter width in meters; finite and > 0. */
  width: number
  /** Emitter height in meters; finite and > 0. */
  height: number
  /** Finite positive cutoff distance in meters. */
  range: number
}

/** Any typed light record (discriminated by `kind`). */
export type TypedLightRecord =
  | PointTypedLight
  | SpotTypedLight
  | DirectionalTypedLight
  | RectangularTypedLight

/** Thrown when a typed-light transition would produce an invalid candidate. */
export class TypedLightValidationError extends Error {
  readonly issues: ValidationIssue[]

  constructor(issues: ValidationIssue[]) {
    const details = issues.map((issue) => `- ${issue.path}: ${issue.message}`)
    super(`Invalid typed light records:\n${details.join('\n')}`)
    this.name = 'TypedLightValidationError'
    this.issues = issues
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

function pushIssue(
  issues: ValidationIssue[],
  path: string,
  message: string,
): void {
  issues.push({ path, message })
}

function validateFiniteVec3(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected an { x, y, z } object')
    return
  }
  for (const axis of ['x', 'y', 'z'] as const) {
    if (!isFiniteNumber(value[axis])) {
      pushIssue(issues, `${path}.${axis}`, 'expected a finite number')
    }
  }
}

const BASE_LIGHT_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'kind',
  'name',
  'parentNodeId',
  'position',
  'rotation',
  'enabled',
  'intensity',
  'color',
  'aimTargetNodeId',
  'aimOffset',
  'shadowEnabled',
  'shadowWeight',
])

const KIND_LIGHT_FIELDS: Record<TypedLightKind, readonly string[]> = {
  point: ['range'],
  spot: ['range', 'innerAngleDegrees', 'outerAngleDegrees'],
  directional: [],
  rectangular: ['width', 'height', 'range'],
}

/** Resolution context for cross-record and referential checks. */
export interface TypedLightValidationContext {
  /** Existing part/group ids; parent and aim references must resolve. */
  nodeIds?: ReadonlySet<string>
  /** Legacy presentation point lights already occupying local slots. */
  legacyPointLightCount?: number
  /** Legacy point-light ids; typed ids must not collide with them. */
  legacyPointLightIds?: ReadonlySet<string>
}

interface LightSummary {
  id: string | undefined
  kind: string | undefined
  enabled: boolean
}

/**
 * Validate one typed light record's shape and per-kind fields, pushing
 * every problem found. Referential checks run only when `context.nodeIds`
 * is supplied. Returns the id/kind/enabled summary used for duplicate and
 * budget accounting.
 */
function validateTypedLightRecord(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  context: TypedLightValidationContext,
): LightSummary {
  const summary: LightSummary = { id: undefined, kind: undefined, enabled: false }
  if (!isRecord(value)) {
    pushIssue(issues, path, 'expected a typed light object')
    return summary
  }

  if (!isNonEmptyString(value.id)) {
    pushIssue(issues, `${path}.id`, 'expected a non-empty typed light id')
  } else {
    summary.id = value.id
  }

  const kindKnown = (TYPED_LIGHT_KINDS as readonly string[]).includes(
    value.kind as string,
  )
  if (!kindKnown) {
    pushIssue(
      issues,
      `${path}.kind`,
      `expected a typed light kind (${TYPED_LIGHT_KINDS.join(', ')})`,
    )
  } else {
    summary.kind = value.kind as string
    const allowed = new Set([
      ...BASE_LIGHT_FIELDS,
      ...KIND_LIGHT_FIELDS[value.kind as TypedLightKind],
    ])
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) {
        pushIssue(issues, `${path}.${key}`, `unknown typed light field "${key}"`)
      }
    }
  }

  if (value.name !== undefined) {
    if (
      !isNonEmptyString(value.name) ||
      [...(value.name as string)].length > 120
    ) {
      pushIssue(
        issues,
        `${path}.name`,
        'expected a nonblank name of at most 120 characters',
      )
    }
  }

  // Parent binding (null = world). Dangling references reject.
  if (value.parentNodeId === null) {
    // World space: valid.
  } else if (!isNonEmptyString(value.parentNodeId)) {
    pushIssue(
      issues,
      `${path}.parentNodeId`,
      'expected a parent node id or null',
    )
  } else if (
    context.nodeIds !== undefined &&
    !context.nodeIds.has(value.parentNodeId)
  ) {
    pushIssue(
      issues,
      `${path}.parentNodeId`,
      `references unknown node "${value.parentNodeId}"`,
    )
  }

  validateFiniteVec3(value.position, `${path}.position`, issues)

  const rotation = value.rotation
  if (!isRecord(rotation)) {
    pushIssue(issues, `${path}.rotation`, 'expected an { x, y, z, w } object')
  } else if (
    !(['x', 'y', 'z', 'w'] as const).every((axis) =>
      isFiniteNumber(rotation[axis]),
    )
  ) {
    for (const axis of ['x', 'y', 'z', 'w'] as const) {
      if (!isFiniteNumber(rotation[axis])) {
        pushIssue(issues, `${path}.rotation.${axis}`, 'expected a finite number')
      }
    }
  } else {
    const length = Math.hypot(
      rotation.x as number,
      rotation.y as number,
      rotation.z as number,
      rotation.w as number,
    )
    if (!Number.isFinite(length) || Math.abs(length - 1) > TYPED_LIGHT_QUATERNION_TOLERANCE) {
      pushIssue(
        issues,
        `${path}.rotation`,
        'expected a finite unit quaternion',
      )
    }
  }

  if (typeof value.enabled !== 'boolean') {
    pushIssue(issues, `${path}.enabled`, 'expected a boolean enabled flag')
  } else {
    summary.enabled = value.enabled
  }

  if (!isFiniteNumber(value.intensity) || (value.intensity as number) < 0) {
    pushIssue(
      issues,
      `${path}.intensity`,
      'expected a finite nonnegative intensity',
    )
  }

  const color = value.color
  if (
    !Array.isArray(color) ||
    color.length !== 3 ||
    color.some(
      (channel: unknown) =>
        typeof channel !== 'number' ||
        !Number.isSafeInteger(channel) ||
        channel < 0 ||
        channel > 255,
    )
  ) {
    pushIssue(
      issues,
      `${path}.color`,
      'expected an [r, g, b] array of integers 0-255',
    )
  }

  // Aim: absent/null is free rotation; a target must resolve and must not
  // be the light's own parent (a cyclic/degenerate aim).
  const aimTarget = value.aimTargetNodeId
  const hasAimTarget = isNonEmptyString(aimTarget)
  if (aimTarget !== undefined && aimTarget !== null && !hasAimTarget) {
    pushIssue(
      issues,
      `${path}.aimTargetNodeId`,
      'expected an aim target node id or null',
    )
  } else if (hasAimTarget) {
    if (
      context.nodeIds !== undefined &&
      !context.nodeIds.has(aimTarget as string)
    ) {
      pushIssue(
        issues,
        `${path}.aimTargetNodeId`,
        `references unknown node "${aimTarget as string}"`,
      )
    }
    if (value.parentNodeId === aimTarget) {
      pushIssue(
        issues,
        `${path}.aimTargetNodeId`,
        'aim target must not be the parent node (cyclic target)',
      )
    }
  }
  if (value.aimOffset !== undefined) {
    if (!hasAimTarget) {
      pushIssue(
        issues,
        `${path}.aimOffset`,
        'aimOffset requires an aim target node',
      )
    }
    validateFiniteVec3(value.aimOffset, `${path}.aimOffset`, issues)
  }

  if (value.shadowEnabled !== undefined && typeof value.shadowEnabled !== 'boolean') {
    pushIssue(
      issues,
      `${path}.shadowEnabled`,
      'expected a boolean shadowEnabled flag',
    )
  }
  if (value.shadowWeight !== undefined) {
    if (
      !isFiniteNumber(value.shadowWeight) ||
      (value.shadowWeight as number) < 0 ||
      (value.shadowWeight as number) > 1
    ) {
      pushIssue(
        issues,
        `${path}.shadowWeight`,
        'expected a finite shadow weight in [0, 1]',
      )
    }
  }

  // Per-kind numeric fields.
  const positiveRange = (field: string): void => {
    const fieldValue = value[field]
    if (!isFiniteNumber(fieldValue) || (fieldValue as number) <= 0) {
      pushIssue(
        issues,
        `${path}.${field}`,
        'expected a finite positive value',
      )
    }
  }
  if (summary.kind === 'point') {
    positiveRange('range')
  } else if (summary.kind === 'spot') {
    positiveRange('range')
    const inner = value.innerAngleDegrees
    const outer = value.outerAngleDegrees
    const innerFinite = isFiniteNumber(inner)
    const outerFinite = isFiniteNumber(outer)
    if (!innerFinite) {
      pushIssue(
        issues,
        `${path}.innerAngleDegrees`,
        'expected a finite number',
      )
    } else if ((inner as number) < 0) {
      pushIssue(
        issues,
        `${path}.innerAngleDegrees`,
        'expected an inner angle >= 0 degrees',
      )
    }
    if (!outerFinite) {
      pushIssue(
        issues,
        `${path}.outerAngleDegrees`,
        'expected a finite number',
      )
    } else if ((outer as number) >= 90) {
      pushIssue(
        issues,
        `${path}.outerAngleDegrees`,
        'expected an outer angle < 90 degrees',
      )
    }
    if (
      innerFinite &&
      outerFinite &&
      (inner as number) >= 0 &&
      (outer as number) < 90 &&
      (inner as number) > (outer as number)
    ) {
      pushIssue(
        issues,
        `${path}.innerAngleDegrees`,
        'expected inner angle <= outer angle',
      )
    }
  } else if (summary.kind === 'rectangular') {
    positiveRange('width')
    positiveRange('height')
    positiveRange('range')
  }

  return summary
}

/**
 * Validate a typed light list (absent means no lights): per-record shape,
 * duplicate ids (including collisions with remaining legacy point ids),
 * dangling parent/aim references when node ids are supplied, the stored
 * record cap, and the active local-light budget
 * (legacy points + enabled local typed lights <= 8). Issues are pushed
 * onto `issues`; callers decide whether to throw.
 */
export function validateTypedLightRecords(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  context: TypedLightValidationContext = {},
): void {
  if (value === undefined) {
    return
  }
  if (!Array.isArray(value)) {
    pushIssue(issues, path, 'expected a typed lights array')
    return
  }
  if (value.length > MAX_TYPED_LIGHTS) {
    pushIssue(
      issues,
      path,
      `expected at most ${MAX_TYPED_LIGHTS} typed lights, received ${value.length}`,
    )
  }

  const seenIds = new Set<string>()
  let enabledLocalTyped = 0
  value.forEach((light, index) => {
    const lightPath = `${path}[${index}]`
    const summary = validateTypedLightRecord(light, lightPath, issues, context)
    if (summary.id !== undefined) {
      if (seenIds.has(summary.id)) {
        pushIssue(
          issues,
          `${lightPath}.id`,
          `duplicate typed light id "${summary.id}"`,
        )
      } else {
        seenIds.add(summary.id)
      }
      if (context.legacyPointLightIds?.has(summary.id)) {
        pushIssue(
          issues,
          `${lightPath}.id`,
          `typed light id "${summary.id}" collides with a legacy point light id`,
        )
      }
    }
    if (
      summary.enabled &&
      summary.kind !== undefined &&
      summary.kind !== 'directional'
    ) {
      enabledLocalTyped += 1
    }
  })

  const legacyCount = context.legacyPointLightCount ?? 0
  const activeLocal = legacyCount + enabledLocalTyped
  if (activeLocal > MAX_LOCAL_LIGHT_SLOTS) {
    pushIssue(
      issues,
      path,
      `expected at most ${MAX_LOCAL_LIGHT_SLOTS} active local lights, received ${activeLocal} (legacy ${legacyCount} + enabled typed local ${enabledLocalTyped})`,
    )
  }
}

/** Deep-copy the fields shared by every typed light kind. */
function cloneTypedLightBase(light: TypedLightBase): TypedLightBase {
  return {
    id: light.id,
    kind: light.kind,
    ...(light.name === undefined ? {} : { name: light.name }),
    parentNodeId: light.parentNodeId,
    position: { ...light.position },
    rotation: { ...light.rotation },
    enabled: light.enabled,
    intensity: light.intensity,
    color: (Array.isArray(light.color)
      ? [...light.color]
      : light.color) as [number, number, number],
    ...(light.aimTargetNodeId === undefined
      ? {}
      : { aimTargetNodeId: light.aimTargetNodeId }),
    ...(light.aimOffset === undefined ? {} : { aimOffset: { ...light.aimOffset } }),
    ...(light.shadowEnabled === undefined
      ? {}
      : { shadowEnabled: light.shadowEnabled }),
    ...(light.shadowWeight === undefined
      ? {}
      : { shadowWeight: light.shadowWeight }),
  }
}

/**
 * Deep-copy one typed light record (vectors and colour cloned). The copy
 * is field-preserving (including any unknown-kind or extra fields on
 * hostile input) so callers that clone before validating — notably
 * `createProject` — still surface every problem to the validator instead
 * of silently dropping fields.
 */
export function cloneTypedLight(light: TypedLightRecord): TypedLightRecord {
  const clone = cloneTypedLightBase(light)
  const preserved = light as unknown as Record<string, unknown>
  for (const key of Object.keys(preserved)) {
    if (!(key in clone)) {
      ;(clone as unknown as Record<string, unknown>)[key] = preserved[key]
    }
  }
  switch (light.kind) {
    case 'point':
      return { ...clone, kind: 'point', range: light.range }
    case 'spot':
      return {
        ...clone,
        kind: 'spot',
        range: light.range,
        innerAngleDegrees: light.innerAngleDegrees,
        outerAngleDegrees: light.outerAngleDegrees,
      }
    case 'directional':
      return { ...clone, kind: 'directional' }
    case 'rectangular':
      return {
        ...clone,
        kind: 'rectangular',
        width: light.width,
        height: light.height,
        range: light.range,
      }
    default:
      return clone as TypedLightRecord
  }
}

/** Deep-copy a typed light list. */
export function cloneTypedLights(
  lights: readonly TypedLightRecord[],
): TypedLightRecord[] {
  return lights.map(cloneTypedLight)
}

function vec3Equal(a: Vec3, b: Vec3): boolean {
  return a.x === b.x && a.y === b.y && a.z === b.z
}

/** Field-for-field equality of two typed light records. */
export function typedLightEqual(
  a: TypedLightRecord,
  b: TypedLightRecord,
): boolean {
  if (
    a.id !== b.id ||
    a.kind !== b.kind ||
    a.name !== b.name ||
    a.parentNodeId !== b.parentNodeId ||
    !vec3Equal(a.position, b.position) ||
    a.rotation.x !== b.rotation.x ||
    a.rotation.y !== b.rotation.y ||
    a.rotation.z !== b.rotation.z ||
    a.rotation.w !== b.rotation.w ||
    a.enabled !== b.enabled ||
    a.intensity !== b.intensity ||
    a.color[0] !== b.color[0] ||
    a.color[1] !== b.color[1] ||
    a.color[2] !== b.color[2] ||
    (a.aimTargetNodeId ?? null) !== (b.aimTargetNodeId ?? null) ||
    (a.aimOffset === undefined) !== (b.aimOffset === undefined) ||
    (a.aimOffset !== undefined &&
      b.aimOffset !== undefined &&
      !vec3Equal(a.aimOffset, b.aimOffset)) ||
    a.shadowEnabled !== b.shadowEnabled ||
    a.shadowWeight !== b.shadowWeight
  ) {
    return false
  }
  if (a.kind === 'point' && b.kind === 'point') return a.range === b.range
  if (a.kind === 'spot' && b.kind === 'spot') {
    return (
      a.range === b.range &&
      a.innerAngleDegrees === b.innerAngleDegrees &&
      a.outerAngleDegrees === b.outerAngleDegrees
    )
  }
  if (a.kind === 'directional' && b.kind === 'directional') return true
  if (a.kind === 'rectangular' && b.kind === 'rectangular') {
    return a.width === b.width && a.height === b.height && a.range === b.range
  }
  return false
}

/** Ordered equality of two typed light lists (absent means empty). */
export function typedLightsEqual(
  a: readonly TypedLightRecord[] | undefined,
  b: readonly TypedLightRecord[] | undefined,
): boolean {
  const left = a ?? []
  const right = b ?? []
  if (left.length !== right.length) return false
  return left.every((light, index) => typedLightEqual(light, right[index]))
}

/** The typed lights of a document; absence means an empty list. */
export function documentTypedLights(
  document: Pick<ProjectDocument, 'lights'>,
): readonly TypedLightRecord[] {
  return document.lights ?? []
}

/** Count of enabled local (non-directional) typed lights. */
export function activeLocalTypedLightCount(
  lights: readonly TypedLightRecord[],
): number {
  return lights.filter(
    (light) => light.enabled && light.kind !== 'directional',
  ).length
}

/**
 * Active local lights sharing the eight legacy slots: every legacy
 * presentation point light plus every enabled local typed light.
 */
export function totalActiveLocalLightCount(
  document: Pick<ProjectDocument, 'lights' | 'presentation'>,
): number {
  const legacy =
    Array.isArray(document.presentation?.pointLights)
      ? document.presentation.pointLights.length
      : 0
  return legacy + activeLocalTypedLightCount(documentTypedLights(document))
}

/** First unused `${kind}-N` typed light id (deterministic). */
export function nextTypedLightId(
  lights: readonly { id: string }[],
  kind: TypedLightKind = 'point',
): string {
  const used = new Set(lights.map((light) => light.id))
  let suffix = 1
  while (used.has(`${kind}-${suffix}`)) suffix += 1
  return `${kind}-${suffix}`
}

function nodeIdSetOf(
  document: Pick<ProjectDocument, 'groups' | 'parts'>,
): Set<string> {
  const ids = new Set<string>()
  for (const node of [...document.groups, ...document.parts]) {
    if (typeof node.id === 'string' && node.id.length > 0) ids.add(node.id)
  }
  return ids
}

function legacyPointContextOf(
  document: Pick<ProjectDocument, 'presentation'>,
): { count: number; ids: Set<string> } {
  const points = document.presentation?.pointLights
  const ids = new Set<string>()
  if (Array.isArray(points)) {
    for (const point of points) {
      if (typeof point.id === 'string' && point.id.length > 0) ids.add(point.id)
    }
    return { count: points.length, ids }
  }
  return { count: 0, ids }
}

/**
 * Validate a candidate light list against a document's nodes and
 * remaining legacy points, throwing {@link TypedLightValidationError}
 * when invalid. Callers build the candidate first and only adopt it when
 * this returns, so rejection happens before any mutation is observable.
 */
export function assertValidTypedLights(
  lights: readonly TypedLightRecord[],
  document: Pick<ProjectDocument, 'groups' | 'parts' | 'presentation'>,
  path = 'lights',
): void {
  const legacy = legacyPointContextOf(document)
  const issues: ValidationIssue[] = []
  validateTypedLightRecords(lights, path, issues, {
    nodeIds: nodeIdSetOf(document),
    legacyPointLightCount: legacy.count,
    legacyPointLightIds: legacy.ids,
  })
  if (issues.length > 0) {
    throw new TypedLightValidationError(issues)
  }
}

/** Return `document` with `lights` appended (validated, cloned). */
export function withTypedLightAdded(
  document: ProjectDocument,
  light: TypedLightRecord,
): ProjectDocument {
  const candidate = [...cloneTypedLights(documentTypedLights(document)), cloneTypedLight(light)]
  assertValidTypedLights(candidate, document)
  return { ...document, lights: candidate }
}

/**
 * Return `document` with the typed light `id` replaced by a patched copy
 * (validated as a whole, cloned). Unknown ids and id changes reject
 * before anything changes.
 */
export function withTypedLightUpdated(
  document: ProjectDocument,
  id: string,
  patch: Partial<TypedLightRecord>,
): ProjectDocument {
  if (patch.id !== undefined && patch.id !== id) {
    throw new Error(
      `typed light patch must not change id "${id}" to "${patch.id}"`,
    )
  }
  const existing = documentTypedLights(document)
  const index = existing.findIndex((light) => light.id === id)
  if (index < 0) {
    throw new Error(`unknown typed light "${id}"`)
  }
  const merged = {
    ...cloneTypedLight(existing[index]),
    ...patch,
  } as TypedLightRecord
  const candidate = cloneTypedLights(existing)
  candidate[index] = cloneTypedLight(merged)
  assertValidTypedLights(candidate, document)
  return { ...document, lights: candidate }
}

/** Return `document` with the whole typed light list replaced (validated). */
export function setTypedLights(
  document: ProjectDocument,
  lights: readonly TypedLightRecord[],
): ProjectDocument {
  const candidate = cloneTypedLights(lights)
  assertValidTypedLights(candidate, document)
  const result: ProjectDocument = { ...document }
  if (candidate.length === 0) {
    delete result.lights
  } else {
    result.lights = candidate
  }
  return result
}

/** Return `document` without typed light `id` (validated, cloned). */
export function withTypedLightRemoved(
  document: ProjectDocument,
  id: string,
): ProjectDocument {
  const existing = documentTypedLights(document)
  if (!existing.some((light) => light.id === id)) {
    throw new Error(`unknown typed light "${id}"`)
  }
  const candidate = cloneTypedLights(
    existing.filter((light) => light.id !== id),
  )
  assertValidTypedLights(candidate, document)
  const result: ProjectDocument = { ...document }
  if (candidate.length === 0) {
    delete result.lights
  } else {
    result.lights = candidate
  }
  return result
}

/** Options for remapping a cloned light record onto copied nodes. */
export interface TypedLightRemapOptions {
  /** Replacement stable id for the clone. */
  newId?: string
  /**
   * Source node id -> copied node id, applied to parent and aim
   * references present in the map (unmapped references copy verbatim).
   */
  nodeIdMap?: ReadonlyMap<string, string> | Readonly<Record<string, string>>
}

function remappedNodeId(
  nodeId: string | null | undefined,
  map: TypedLightRemapOptions['nodeIdMap'],
): string | null | undefined {
  if (nodeId === undefined || nodeId === null || map === undefined) {
    return nodeId
  }
  if (map instanceof Map) {
    return map.get(nodeId) ?? nodeId
  }
  const record = map as Readonly<Record<string, string>>
  return Object.prototype.hasOwnProperty.call(record, nodeId)
    ? record[nodeId]
    : nodeId
}

/**
 * Pure record-level clone with optional id and parent/aim node remapping.
 * No validation runs here; document-level helpers validate the candidate
 * document before adopting the clone.
 */
export function remapTypedLight(
  light: TypedLightRecord,
  options: TypedLightRemapOptions = {},
): TypedLightRecord {
  const clone = cloneTypedLight(light)
  if (options.newId !== undefined) clone.id = options.newId
  const parent = remappedNodeId(clone.parentNodeId, options.nodeIdMap)
  clone.parentNodeId = parent ?? null
  if (clone.aimTargetNodeId !== undefined && clone.aimTargetNodeId !== null) {
    clone.aimTargetNodeId =
      remappedNodeId(clone.aimTargetNodeId, options.nodeIdMap) ?? null
  }
  return clone
}

/** Overrides honoured by {@link cloneTypedLightInDocument}. */
export interface CloneTypedLightOptions extends TypedLightRemapOptions {
  /** Explicit parent override (wins over `nodeIdMap`). */
  parentNodeId?: string | null
  /** Explicit aim-target override (wins over `nodeIdMap`). */
  aimTargetNodeId?: string | null
}

/**
 * Append a clone of typed light `sourceId` under `newId` to `document`
 * (validated as a whole). Parent/aim references remap through
 * `nodeIdMap` unless overridden explicitly. Duplicate ids, dangling
 * remaps and a blown active budget reject before mutation.
 */
export function cloneTypedLightInDocument(
  document: ProjectDocument,
  sourceId: string,
  newId: string,
  options: CloneTypedLightOptions = {},
): ProjectDocument {
  const existing = documentTypedLights(document)
  const source = existing.find((light) => light.id === sourceId)
  if (source === undefined) {
    throw new Error(`unknown typed light "${sourceId}"`)
  }
  const clone = remapTypedLight(source, {
    newId,
    nodeIdMap: options.nodeIdMap,
  })
  if ('parentNodeId' in options) {
    clone.parentNodeId = options.parentNodeId ?? null
  }
  if ('aimTargetNodeId' in options) {
    clone.aimTargetNodeId = options.aimTargetNodeId ?? null
    if (clone.aimTargetNodeId === null) delete clone.aimOffset
  }
  const candidate = [...cloneTypedLights(existing), clone]
  assertValidTypedLights(candidate, document)
  return { ...document, lights: candidate }
}

/**
 * Drop typed lights parented to deleted nodes and clear aim targets that
 * pointed at deleted nodes (returning those lights to free rotation).
 * Intended for node-deletion paths: run it on the candidate document so
 * no dangling light reference survives. Returns the input unchanged
 * (same reference) when nothing referenced a deleted node.
 */
export function pruneTypedLightsForDeletedNodes(
  document: ProjectDocument,
  deletedNodeIds: ReadonlySet<string> | readonly string[],
): ProjectDocument {
  const deleted =
    deletedNodeIds instanceof Set
      ? deletedNodeIds
      : new Set(deletedNodeIds)
  if (deleted.size === 0) return document
  const existing = documentTypedLights(document)
  let changed = false
  const candidate: TypedLightRecord[] = []
  for (const light of existing) {
    if (
      light.parentNodeId !== null &&
      deleted.has(light.parentNodeId)
    ) {
      changed = true
      continue
    }
    const clone = cloneTypedLight(light)
    if (
      clone.aimTargetNodeId !== undefined &&
      clone.aimTargetNodeId !== null &&
      deleted.has(clone.aimTargetNodeId)
    ) {
      delete clone.aimTargetNodeId
      delete clone.aimOffset
      changed = true
    }
    candidate.push(clone)
  }
  if (!changed) return document
  const result: ProjectDocument = { ...document }
  if (candidate.length === 0) {
    delete result.lights
  } else {
    result.lights = candidate
  }
  return result
}

/** Overrides for {@link convertLegacyPointLightToTyped}. */
export interface ConvertLegacyPointLightOptions {
  /** Parent node for the converted light (default null = world). */
  parentNodeId?: string | null
  /** Local position; defaults to the legacy world position. */
  position?: Vec3
  /** Local rotation; defaults to identity. */
  rotation?: Quaternion
  /** Display name for the converted light. */
  name?: string
  /** Enabled state; defaults to true. */
  enabled?: boolean
  /** Aim target node id, or null/absent for free rotation. */
  aimTargetNodeId?: string | null
  /** Aim offset in meters; requires `aimTargetNodeId`. */
  aimOffset?: Vec3
  /** Shadow casting flag for the converted light. */
  shadowEnabled?: boolean
  /** Shadow weight in [0,1] for the converted light. */
  shadowWeight?: number
}

/**
 * Explicitly convert one legacy presentation point light into a typed
 * point light in a single transaction: the legacy slot is freed in the
 * same returned document that gains the typed record, so the active
 * local budget is unchanged and one history step undoes the whole
 * conversion. Colour, intensity, range and (by default) position are
 * preserved exactly; the typed id must not collide with any remaining
 * legacy point id or typed id. Unknown legacy ids, collisions, dangling
 * parent/aim overrides and invalid settings reject before mutation.
 */
export function convertLegacyPointLightToTyped(
  document: ProjectDocument,
  legacyId: string,
  typedId: string,
  options: ConvertLegacyPointLightOptions = {},
): ProjectDocument {
  const legacyPoints = document.presentation?.pointLights ?? []
  const legacy = legacyPoints.find((point) => point.id === legacyId)
  if (legacy === undefined) {
    throw new Error(`unknown legacy point light "${legacyId}"`)
  }
  const remaining: PointLightRecord[] = legacyPoints
    .filter((point) => point.id !== legacyId)
    .map((point) => ({
      id: point.id,
      color: [...point.color] as [number, number, number],
      position: { ...point.position },
      intensity: point.intensity,
      range: point.range,
    }))

  const converted: PointTypedLight = {
    id: typedId,
    kind: 'point',
    ...(options.name === undefined ? {} : { name: options.name }),
    parentNodeId: options.parentNodeId ?? null,
    position: options.position
      ? { ...options.position }
      : { ...legacy.position },
    rotation: options.rotation
      ? { ...options.rotation }
      : { x: 0, y: 0, z: 0, w: 1 },
    enabled: options.enabled ?? true,
    intensity: legacy.intensity,
    color: [...legacy.color] as [number, number, number],
    ...(options.aimTargetNodeId === undefined || options.aimTargetNodeId === null
      ? {}
      : { aimTargetNodeId: options.aimTargetNodeId }),
    ...(options.aimOffset === undefined
      ? {}
      : { aimOffset: { ...options.aimOffset } }),
    ...(options.shadowEnabled === undefined
      ? {}
      : { shadowEnabled: options.shadowEnabled }),
    ...(options.shadowWeight === undefined
      ? {}
      : { shadowWeight: options.shadowWeight }),
    range: legacy.range,
  }

  const candidateLights = [
    ...cloneTypedLights(documentTypedLights(document)),
    converted,
  ]

  // The candidate presentation frees the legacy slot in the same
  // transaction; drop empty containers exactly like the presentation
  // patch does so a converted-away last field leaves no empty husk.
  let candidatePresentation: ProjectPresentation | undefined
  if (document.presentation !== undefined) {
    const next: ProjectPresentation = { ...document.presentation }
    if (remaining.length === 0) {
      delete next.pointLights
    } else {
      next.pointLights = remaining
    }
    const hasAnyField = Object.values(next).some(
      (field) => field !== undefined,
    )
    candidatePresentation = hasAnyField ? next : undefined
  }

  const candidateDocument: ProjectDocument = {
    ...document,
    lights: candidateLights,
  }
  if (candidatePresentation === undefined) {
    delete candidateDocument.presentation
  } else {
    candidateDocument.presentation = candidatePresentation
  }

  // Validate against the candidate's remaining legacy points: the freed
  // slot means the converted light raids no extra budget.
  assertValidTypedLights(candidateLights, candidateDocument)

  // Hand back cloned records so the result shares no mutable vectors
  // with the source document or the caller's override objects.
  return { ...candidateDocument, lights: cloneTypedLights(candidateLights) }
}
