/**
 * Cross-document Shared Rig family comparison (R3).
 *
 * Projects two independently authored documents onto a stable compatibility
 * contract — binding names, parent bindings, rest fields, units and export
 * profile — independent of local group/document IDs, control or mesh order,
 * display labels and material names. The latter never enter the projection,
 * so reordering mesh records or renaming a group label cannot change a
 * binding, while a moved hinge, renamed binding, reparenting or a profile
 * change is reported field-by-field before any GLB is generated.
 *
 * Canonicalization: controls are ordered parent-first (depth, then binding
 * name); quaternions are unit-normalized with a canonical sign (q ≡ −q) and
 * signed zero folded to 0; numbers are serialized once via a 15-significant
 * digit form. Digests are lowercase-hex SHA-256 of the canonical UTF-8 JSON
 * bytes — the same convention as `scripts/stage-model` — computed by the
 * dependency-free implementation below so the module stays usable in the
 * browser editor as well as in Node (R4/R5/R6 reuse these pure APIs).
 * A digest is an exact identity shortcut; field comparison uses the existing
 * Shared Rig rest tolerances (`SHARED_RIG_REST_TOLERANCE`) for diagnostics,
 * so two layouts within tolerance can share a verdict while differing digests.
 *
 * Slots: required slot definitions are compared as part of the contract.
 * Optional slots are reported at `info` severity only, so adding an unused
 * optional slot never invalidates an animation library. Differing layouts
 * are never silently approved: any error-severity diagnostic yields
 * `status: 'incompatible'`.
 */

import { QUATERNION_UNIT_TOLERANCE } from './animationClipValidation'
import {
  SHARED_RIG_REST_TOLERANCE,
  validateSharedRigDefinition,
  type SharedRigDefinition,
  type SharedRigRestField,
} from './sharedRig'
import type { ProjectDocument, Quaternion, Vec3 } from './document'

export type RigExportProfile = 'rigid-v1' | 'skin-v1' | (string & {})
export type RigSlotKind = 'rigid' | 'skin' | (string & {})

/** Rest mount of a slot, in joint axes (slot offsets are in joint axes). */
export interface RigSlotMount {
  position: Vec3
  rotation: Quaternion
  scale: Vec3
  /** Optional pivot offset; compared with rest tolerance when present. */
  pivot?: Vec3
}

/** Slot kinds a slot contract may declare (design `SlotKind`). */
export const RIG_SLOT_KINDS = ['rigid', 'skin'] as const

/** One slot contract declaration (R4 authors these; R3 only compares). */
export interface RigSlotDefinition {
  id: string
  /** Stable binding name of the anchor control. */
  anchorBinding: string
  kinds: RigSlotKind[]
  mount?: RigSlotMount
  required: boolean
  allowedBindings?: string[]
}

/** Export profile / spatial contract projected into the comparison. */
export interface RigFamilyProfile {
  exportProfile: RigExportProfile
  units: string
  up?: string
  forward?: string
  right?: string
}

export interface RigFamilySource {
  rig: SharedRigDefinition
  profile?: Partial<RigFamilyProfile>
  slots?: RigSlotDefinition[]
}

export interface CanonicalRigControl {
  bindingName: string
  parentBinding: string | null
  parentPath: string[]
  depth: number
  rest: {
    position: Vec3
    rotation: Quaternion
    scale: Vec3
    pivot: Vec3
  }
}

export interface CanonicalRigSlot {
  id: string
  anchorBinding: string
  kinds: string[]
  mount: RigSlotMount | null
  required: boolean
  allowedBindings: string[] | null
}

export interface CanonicalRigFamily {
  namespace: string
  profile: Required<RigFamilyProfile>
  controls: CanonicalRigControl[]
  requiredSlots: CanonicalRigSlot[]
  optionalSlots: CanonicalRigSlot[]
}

export type RigCompareDiagnosticKind =
  | 'invalid-input'
  | 'changed-namespace'
  | 'changed-profile'
  | 'missing-control'
  | 'extra-control'
  | 'changed-parent'
  | 'changed-rest'
  | 'missing-required-slot'
  | 'extra-required-slot'
  | 'changed-required-slot'
  | 'optional-slot-difference'

export interface RigCompareDiagnostic {
  kind: RigCompareDiagnosticKind
  severity: 'error' | 'info'
  /** Dotted canonical path, e.g. `controls.driver_door.rest.pivot`. */
  path: string
  bindingName?: string
  field?: SharedRigRestField | 'anchorBinding' | 'kinds' | 'mount' | string
  expected?: unknown
  actual?: unknown
  message: string
}

export type RigCompareStatus = 'compatible' | 'incompatible' | 'invalid'

export interface RigFamilyComparison {
  status: RigCompareStatus
  compatible: boolean
  namespace: { expected: string; actual: string; match: boolean }
  layoutDigest: { expected: string | null; actual: string | null; match: boolean }
  requiredSlotsDigest: {
    expected: string | null
    actual: string | null
    match: boolean
  }
  counts: {
    controlsExpected: number
    controlsActual: number
    requiredSlotsExpected: number
    requiredSlotsActual: number
    optionalSlotsExpected: number
    optionalSlotsActual: number
    diagnostics: number
    errorDiagnostics: number
    infoDiagnostics: number
  }
  /** Path of the first error diagnostic in canonical order, or null. */
  firstDivergentPath: string | null
  diagnostics: RigCompareDiagnostic[]
  diagnosticsTruncated: boolean
}

export interface RigCompareOptions {
  /** Per-component rest tolerance; defaults to `SHARED_RIG_REST_TOLERANCE`. */
  vectorTolerance?: number
  maxDiagnostics?: number
}

export const RIG_COMPARE_DEFAULT_MAX_DIAGNOSTICS = 64

const DEFAULT_PROFILE: Required<RigFamilyProfile> = {
  exportProfile: 'rigid-v1',
  units: 'meters',
  up: '+Y',
  forward: '',
  right: '',
}

/** Fold −0 to 0; serialize once (15 significant digits, host-independent). */
export function canonicalRigNumber(value: number): number {
  if (!Number.isFinite(value)) return value
  if (value === 0) return 0
  return Number(value.toPrecision(15))
}

function canonVec3(v: Vec3): Vec3 {
  return {
    x: canonicalRigNumber(v.x),
    y: canonicalRigNumber(v.y),
    z: canonicalRigNumber(v.z),
  }
}

/** Unit-normalize and pick the canonical hemisphere representative. */
export function canonicalQuaternion(q: Quaternion): Quaternion {
  const len = Math.hypot(q.x, q.y, q.z, q.w)
  if (!Number.isFinite(len) || len === 0) {
    return { x: NaN, y: NaN, z: NaN, w: NaN }
  }
  let { x, y, z, w } = {
    x: q.x / len,
    y: q.y / len,
    z: q.z / len,
    w: q.w / len,
  }
  const flip =
    w < 0 || (w === 0 && (x < 0 || (x === 0 && (y < 0 || (y === 0 && z < 0)))))
  if (flip) {
    x = -x
    y = -y
    z = -z
    w = -w
  }
  return {
    x: canonicalRigNumber(x),
    y: canonicalRigNumber(y),
    z: canonicalRigNumber(z),
    w: canonicalRigNumber(w),
  }
}

function canonSlot(slot: RigSlotDefinition): CanonicalRigSlot {
  return {
    id: slot.id,
    anchorBinding: slot.anchorBinding,
    kinds: [...new Set(slot.kinds)].sort(),
    mount:
      slot.mount === undefined
        ? null
        : {
            position: canonVec3(slot.mount.position),
            rotation: canonicalQuaternion(slot.mount.rotation),
            scale: canonVec3(slot.mount.scale),
            ...(slot.mount.pivot === undefined
              ? {}
              : { pivot: canonVec3(slot.mount.pivot) }),
          },
    required: slot.required === true,
    allowedBindings:
      slot.allowedBindings === undefined
        ? null
        : [...new Set(slot.allowedBindings)].sort(),
  }
}

function collectSourceIssues(
  source: RigFamilySource,
  side: string,
  issues: RigCompareDiagnostic[],
): void {
  const push = (path: string, message: string) =>
    issues.push({
      kind: 'invalid-input',
      severity: 'error',
      path,
      message: `${side}: ${message}`,
    })
  if (typeof source !== 'object' || source === null || !('rig' in source)) {
    push('rig', 'expected a rig family source with a sharedRig definition')
    return
  }
  for (const issue of validateSharedRigDefinition(source.rig, 'rig')) {
    push(issue.path, issue.message)
  }
  const rig = source.rig
  if (Array.isArray(rig?.controls)) {
    const bindings = new Map<string, string>()
    for (const c of rig.controls) {
      if (typeof c !== 'object' || c === null) continue
      if (bindings.has(c.bindingName)) {
        push(
          `rig.controls.${c.bindingName}`,
          `duplicate binding name "${c.bindingName}"`,
        )
      }
      bindings.set(c.groupId, c.bindingName)
    }
    for (const c of rig.controls) {
      if (typeof c !== 'object' || c === null) continue
      if (c.parentGroupId !== null && !bindings.has(c.parentGroupId)) {
        push(
          `rig.controls.${c.bindingName}.parent`,
          `parent "${c.parentGroupId}" is not a recorded control`,
        )
      }
      // Parent cycle check on the projected binding graph.
      const seen = new Set<string>()
      let cur: string | null = c.bindingName
      const byGroup = new Map(
        rig.controls
          .filter((k) => typeof k === 'object' && k !== null)
          .map((k) => [k.groupId, k]),
      )
      let node = c
      while (node.parentGroupId !== null) {
        if (seen.has(node.bindingName)) {
          push(
            `rig.controls.${c.bindingName}.parent`,
            `control "${c.bindingName}" is part of a parent cycle`,
          )
          break
        }
        seen.add(node.bindingName)
        const parent = byGroup.get(node.parentGroupId)
        if (parent === undefined) break
        node = parent
        cur = node.bindingName
        void cur
      }
    }
  }
  const bindingNames = new Set(
    (Array.isArray(rig?.controls) ? rig.controls : [])
      .filter((c) => typeof c === 'object' && c !== null)
      .map((c) => c.bindingName),
  )
  const isFiniteVec3 = (v: unknown): boolean =>
    typeof v === 'object' &&
    v !== null &&
    ['x', 'y', 'z'].every(
      (a) => Number.isFinite((v as Record<string, unknown>)[a]),
    )
  const isUnitQuaternion = (v: unknown): boolean => {
    if (typeof v !== 'object' || v === null) return false
    const q = v as Record<string, unknown>
    if (!['x', 'y', 'z', 'w'].every((a) => Number.isFinite(q[a]))) return false
    const len = Math.hypot(q.x as number, q.y as number, q.z as number, q.w as number)
    return Number.isFinite(len) && len !== 0 && Math.abs(len - 1) <= QUATERNION_UNIT_TOLERANCE
  }
  if (source.slots !== undefined && !Array.isArray(source.slots)) {
    push('slots', 'expected an array of slot definitions')
  }
  const slots = Array.isArray(source.slots) ? source.slots : []
  const slotIds = new Set<string>()
  for (const slot of slots) {
    if (typeof slot !== 'object' || slot === null) {
      push('slots', 'slot definition must be an object')
      continue
    }
    if (typeof slot.id !== 'string' || slot.id.trim() === '') {
      push('slots', 'slot id must be a non-empty string')
      continue
    }
    const slotPath = `slots.${slot.id}`
    if (slotIds.has(slot.id)) {
      push(slotPath, `duplicate slot id "${slot.id}"`)
    }
    slotIds.add(slot.id)
    if (typeof slot.anchorBinding !== 'string' || !bindingNames.has(slot.anchorBinding)) {
      push(
        `${slotPath}.anchorBinding`,
        `anchor binding "${String(slot.anchorBinding)}" is not a rig control`,
      )
    }
    if (!Array.isArray(slot.kinds) || slot.kinds.length === 0) {
      push(`${slotPath}.kinds`, 'slot kinds must be a non-empty array')
    } else {
      const seenKinds = new Set<string>()
      for (const kind of slot.kinds) {
        if (!(RIG_SLOT_KINDS as readonly string[]).includes(kind as string)) {
          push(`${slotPath}.kinds`, `invalid slot kind "${String(kind)}" · expected one of ${RIG_SLOT_KINDS.join(', ')}`)
        } else if (seenKinds.has(kind as string)) {
          push(`${slotPath}.kinds`, `duplicate slot kind "${String(kind)}"`)
        }
        seenKinds.add(kind as string)
      }
    }
    if (slot.mount !== undefined) {
      const mount = slot.mount as unknown as Record<string, unknown> | null
      if (typeof mount !== 'object' || mount === null) {
        push(`${slotPath}.mount`, 'slot mount must be an object')
      } else {
        for (const f of ['position', 'scale'] as const) {
          if (!isFiniteVec3(mount[f])) {
            push(`${slotPath}.mount.${f}`, `slot mount ${f} must have finite x/y/z`)
          }
        }
        if (mount.pivot !== undefined && !isFiniteVec3(mount.pivot)) {
          push(`${slotPath}.mount.pivot`, 'slot mount pivot must have finite x/y/z')
        }
        if (!isUnitQuaternion(mount.rotation)) {
          push(
            `${slotPath}.mount.rotation`,
            'slot mount rotation must be a finite unit quaternion',
          )
        }
      }
    }
    if (slot.allowedBindings !== undefined) {
      if (!Array.isArray(slot.allowedBindings)) {
        push(`${slotPath}.allowedBindings`, 'allowedBindings must be an array of binding names')
      } else {
        const seenAllowed = new Set<string>()
        for (const binding of slot.allowedBindings) {
          if (typeof binding !== 'string' || binding.trim() === '') {
            push(`${slotPath}.allowedBindings`, 'allowedBindings entries must be non-empty binding names')
          } else if (seenAllowed.has(binding)) {
            push(`${slotPath}.allowedBindings`, `duplicate allowed binding "${binding}"`)
          } else if (!bindingNames.has(binding)) {
            push(`${slotPath}.allowedBindings`, `allowed binding "${binding}" is not a rig control`)
          }
          seenAllowed.add(binding as string)
        }
      }
    }
  }
  const rest = (v: unknown): boolean =>
    typeof v === 'object' &&
    v !== null &&
    ['x', 'y', 'z'].every(
      (a) => Number.isFinite((v as Record<string, unknown>)[a]),
    )
  if (Array.isArray(rig?.controls)) {
    for (const c of rig.controls) {
      if (typeof c !== 'object' || c === null) continue
      for (const f of ['position', 'scale', 'pivot'] as const) {
        if (!rest(c.rest?.[f])) {
          push(
            `rig.controls.${c.bindingName}.rest.${f}`,
            `rest ${f} must have finite x/y/z`,
          )
        }
      }
      const q = c.rest?.rotation
      const len =
        q !== undefined
          ? Math.hypot(q.x ?? NaN, q.y ?? NaN, q.z ?? NaN, q.w ?? NaN)
          : NaN
      if (!Number.isFinite(len) || len === 0) {
        push(
          `rig.controls.${c.bindingName}.rest.rotation`,
          'rest rotation must be a nonzero finite quaternion',
        )
      }
    }
  }
}

/**
 * Canonicalize one source. Throws on invalid input (validation issues are
 * available via {@link compareRigFamilies}, which never throws for them).
 */
export function canonicalizeRigFamily(source: RigFamilySource): CanonicalRigFamily {
  const issues: RigCompareDiagnostic[] = []
  collectSourceIssues(source, 'input', issues)
  if (issues.length > 0) {
    throw new Error(
      `invalid rig family: ${issues.map((i) => i.message).join('; ')}`,
    )
  }
  const rig = source.rig
  const byGroupId = new Map(rig.controls.map((c) => [c.groupId, c]))
  const depthOf = (binding: string): number => {
    let depth = 0
    let node = rig.controls.find((c) => c.bindingName === binding)
    const seen = new Set<string>()
    while (node !== undefined && node.parentGroupId !== null && !seen.has(node.bindingName)) {
      seen.add(node.bindingName)
      depth += 1
      node = byGroupId.get(node.parentGroupId)
    }
    return depth
  }
  const pathOf = (c: (typeof rig.controls)[number]): string[] => {
    const path: string[] = []
    let node: (typeof rig.controls)[number] | undefined = c
    const seen = new Set<string>()
    while (node !== undefined && !seen.has(node.bindingName)) {
      seen.add(node.bindingName)
      path.unshift(node.bindingName)
      node =
        node.parentGroupId === null
          ? undefined
          : byGroupId.get(node.parentGroupId)
    }
    return path
  }
  const controls: CanonicalRigControl[] = rig.controls
    .map((c) => {
      const fullPath = pathOf(c)
      return {
        bindingName: c.bindingName,
        parentBinding:
          c.parentGroupId === null
            ? null
            : (byGroupId.get(c.parentGroupId)?.bindingName ?? null),
        parentPath: fullPath.slice(0, -1),
        depth: fullPath.length - 1,
        rest: {
          position: canonVec3(c.rest.position),
          rotation: canonicalQuaternion(c.rest.rotation),
          scale: canonVec3(c.rest.scale),
          pivot: canonVec3(c.rest.pivot),
        },
      }
    })
    .sort(
      (a, b) =>
        a.depth - b.depth ||
        (a.bindingName < b.bindingName ? -1 : a.bindingName > b.bindingName ? 1 : 0),
    )
  void depthOf
  const slots = (source.slots ?? []).map(canonSlot)
  const byId = (a: CanonicalRigSlot, b: CanonicalRigSlot) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  return {
    namespace: rig.exportNamespace,
    profile: {
      exportProfile: source.profile?.exportProfile ?? DEFAULT_PROFILE.exportProfile,
      units: source.profile?.units ?? DEFAULT_PROFILE.units,
      up: source.profile?.up ?? DEFAULT_PROFILE.up,
      forward: source.profile?.forward ?? DEFAULT_PROFILE.forward,
      right: source.profile?.right ?? DEFAULT_PROFILE.right,
    },
    controls,
    requiredSlots: slots.filter((s) => s.required).sort(byId),
    optionalSlots: slots.filter((s) => !s.required).sort(byId),
  }
}

/** Deterministic compact JSON: keys sorted recursively, numbers pre-canonicalized. */
export function serializeCanonicalRigFamily(family: CanonicalRigFamily): string {
  const sort = (value: unknown): unknown => {
    if (typeof value === 'number') return canonicalRigNumber(value)
    if (Array.isArray(value)) return value.map(sort)
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(
        Object.keys(value as Record<string, unknown>)
          .sort()
          .map((k) => [k, sort((value as Record<string, unknown>)[k])]),
      )
    }
    return value
  }
  return JSON.stringify(sort(family))
}

export function layoutDigestOf(family: CanonicalRigFamily): string {
  return sha256Hex(
    new TextEncoder().encode(
      serializeCanonicalRigFamily({
        ...family,
        requiredSlots: [],
        optionalSlots: [],
      }),
    ),
  )
}

export function requiredSlotsDigestOf(family: CanonicalRigFamily): string {
  return sha256Hex(
    new TextEncoder().encode(
      JSON.stringify(family.requiredSlots.map((s) => sortRecord(s))),
    ),
  )
}

function sortRecord(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortRecord)
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((k) => [k, sortRecord((value as Record<string, unknown>)[k])]),
    )
  }
  return value
}

// --- Dependency-free SHA-256 (staging convention: lowercase hex) -----------

/** First 64 primes; K/H constants are their cube/square-root fractions. */
function firstPrimes(count: number): number[] {
  const primes: number[] = []
  for (let n = 2; primes.length < count; n += 1) {
    if (primes.every((p) => n % p !== 0)) primes.push(n)
  }
  return primes
}

const SHA256_PRIMES = firstPrimes(64)
// Fractional parts of cube roots (K) / square roots (H), scaled by 2^32.
const SHA256_K = SHA256_PRIMES.map(
  (p) => Math.floor((Math.cbrt(p) % 1) * 0x1_0000_0000) | 0,
)
const SHA256_H0 = SHA256_PRIMES.slice(0, 8).map(
  (p) => Math.floor((Math.sqrt(p) % 1) * 0x1_0000_0000) | 0,
)

export function sha256Hex(bytes: Uint8Array): string {
  const rotr = (x: number, n: number) => ((x >>> n) | (x << (32 - n))) >>> 0
  const add = (...words: number[]): number =>
    words.reduce((acc, w) => (acc + w) >>> 0, 0)
  let [h0, h1, h2, h3, h4, h5, h6, h7] = SHA256_H0.map((n) => n >>> 0)
  const bitLen = bytes.length * 8
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64
  const msg = new Uint8Array(paddedLen)
  msg.set(bytes)
  msg[bytes.length] = 0x80
  const dv = new DataView(msg.buffer)
  dv.setUint32(paddedLen - 8, Math.floor(bitLen / 0x1_0000_0000))
  dv.setUint32(paddedLen - 4, bitLen >>> 0)
  const w = new Array<number>(64).fill(0)
  for (let block = 0; block < paddedLen; block += 64) {
    for (let t = 0; t < 16; t += 1) w[t] = dv.getUint32(block + t * 4)
    for (let t = 16; t < 64; t += 1) {
      const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3)
      const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10)
      w[t] = add(w[t - 16], s0, w[t - 7], s1)
    }
    let [a, b, c, d, e, f, g, h] = [h0, h1, h2, h3, h4, h5, h6, h7]
    for (let t = 0; t < 64; t += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = ((e & f) ^ (~e & g)) >>> 0
      const temp1 = add(h, s1, ch, SHA256_K[t] >>> 0, w[t])
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0
      const temp2 = add(s0, maj)
      h = g; g = f; f = e; e = add(d, temp1); d = c; c = b; b = a
      a = add(temp1, temp2)
    }
    h0 = add(h0, a); h1 = add(h1, b); h2 = add(h2, c); h3 = add(h3, d)
    h4 = add(h4, e); h5 = add(h5, f); h6 = add(h6, g); h7 = add(h7, h)
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, '0'))
    .join('')
}

// --- Comparison -------------------------------------------------------------

function vecWithin(a: Vec3, b: Vec3, tol: number): boolean {
  return (
    Math.abs(a.x - b.x) <= tol &&
    Math.abs(a.y - b.y) <= tol &&
    Math.abs(a.z - b.z) <= tol
  )
}

function rotationsWithin(a: Quaternion, b: Quaternion, tol: number): boolean {
  const dot = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w
  return Math.abs(dot) > 1 - tol
}

function mountsWithin(
  a: RigSlotMount | null,
  b: RigSlotMount | null,
  tol: number,
): boolean {
  if (a === null || b === null) return a === b
  if (!vecWithin(a.position, b.position, tol)) return false
  if (!vecWithin(a.scale, b.scale, tol)) return false
  if (!rotationsWithin(a.rotation, b.rotation, tol)) return false
  if (a.pivot === undefined || b.pivot === undefined) {
    return a.pivot === undefined && b.pivot === undefined
  }
  return vecWithin(a.pivot, b.pivot, tol)
}

/** Field-by-field slot equality: mount numerics use the rest tolerance. */
function slotsWithin(a: CanonicalRigSlot, b: CanonicalRigSlot, tol: number): boolean {
  return (
    a.anchorBinding === b.anchorBinding &&
    JSON.stringify(a.kinds) === JSON.stringify(b.kinds) &&
    JSON.stringify(a.allowedBindings) === JSON.stringify(b.allowedBindings) &&
    mountsWithin(a.mount, b.mount, tol)
  )
}

/**
 * Compare two rig family sources. `expected` is the reference/library side,
 * `actual` the candidate. Never throws for mismatched or invalid layouts.
 */
export function compareRigFamilies(
  expected: RigFamilySource,
  actual: RigFamilySource,
  options: RigCompareOptions = {},
): RigFamilyComparison {
  const opts = options ?? {}
  const tol = opts.vectorTolerance ?? SHARED_RIG_REST_TOLERANCE
  const maxDiag = opts.maxDiagnostics ?? RIG_COMPARE_DEFAULT_MAX_DIAGNOSTICS
  const diagnostics: RigCompareDiagnostic[] = []
  const invalid: RigCompareDiagnostic[] = []
  collectSourceIssues(expected, 'expected', invalid)
  collectSourceIssues(actual, 'actual', invalid)
  if (invalid.length > 0) {
    return finish('invalid', expected, actual, null, null, invalid, maxDiag)
  }
  const exp = canonicalizeRigFamily(expected)
  const act = canonicalizeRigFamily(actual)

  if (exp.namespace !== act.namespace) {
    diagnostics.push({
      kind: 'changed-namespace',
      severity: 'error',
      path: 'namespace',
      expected: exp.namespace,
      actual: act.namespace,
      message: `export namespace changed: "${exp.namespace}" -> "${act.namespace}"`,
    })
  }
  for (const field of ['exportProfile', 'units', 'up', 'forward', 'right'] as const) {
    if (exp.profile[field] !== act.profile[field]) {
      diagnostics.push({
        kind: 'changed-profile',
        severity: 'error',
        path: `profile.${field}`,
        field,
        expected: exp.profile[field] || null,
        actual: act.profile[field] || null,
        message: `profile ${field} changed: "${exp.profile[field]}" -> "${act.profile[field]}"`,
      })
    }
  }

  const expByBinding = new Map(exp.controls.map((c) => [c.bindingName, c]))
  const actByBinding = new Map(act.controls.map((c) => [c.bindingName, c]))
  for (const control of exp.controls) {
    const path = `controls.${control.bindingName}`
    const other = actByBinding.get(control.bindingName)
    if (other === undefined) {
      diagnostics.push({
        kind: 'missing-control',
        severity: 'error',
        path,
        bindingName: control.bindingName,
        expected: control.bindingName,
        actual: null,
        message: `control "${control.bindingName}" is missing in actual`,
      })
      continue
    }
    if (control.parentBinding !== other.parentBinding) {
      diagnostics.push({
        kind: 'changed-parent',
        severity: 'error',
        path: `${path}.parent`,
        bindingName: control.bindingName,
        field: 'parent',
        expected: control.parentPath.join('/'),
        actual: other.parentPath.join('/'),
        message: `control "${control.bindingName}" parent path changed: ${control.parentPath.join('/') || '(root)'} -> ${other.parentPath.join('/') || '(root)'}`,
      })
    }
    const fields: SharedRigRestField[] = ['position', 'rotation', 'scale', 'pivot']
    for (const field of fields) {
      const e = control.rest[field]
      const a = other.rest[field]
      const match =
        field === 'rotation'
          ? rotationsWithin(e as Quaternion, a as Quaternion, tol)
          : vecWithin(e as Vec3, a as Vec3, tol)
      if (!match) {
        diagnostics.push({
          kind: 'changed-rest',
          severity: 'error',
          path: `${path}.rest.${field}`,
          bindingName: control.bindingName,
          field,
          expected: e,
          actual: a,
          message:
            field === 'pivot'
              ? `control "${control.bindingName}" rest pivot changed (moved hinge)`
              : `control "${control.bindingName}" rest ${field} changed`,
        })
      }
    }
  }
  for (const control of act.controls) {
    if (!expByBinding.has(control.bindingName)) {
      diagnostics.push({
        kind: 'extra-control',
        severity: 'error',
        path: `controls.${control.bindingName}`,
        bindingName: control.bindingName,
        expected: null,
        actual: control.bindingName,
        message: `control "${control.bindingName}" exists only in actual`,
      })
    }
  }

  compareSlots(exp, act, diagnostics, tol)
  const errors = diagnostics.some((d) => d.severity === 'error')
  return finish(
    errors ? 'incompatible' : 'compatible',
    expected,
    actual,
    exp,
    act,
    diagnostics,
    maxDiag,
  )
}

interface SlotFieldDiff {
  field: string
  path: string
  expected: unknown
  actual: unknown
}

/** Per-field differences between two slot definitions (mount tolerant). */
function slotFieldDiffs(
  id: string,
  slot: CanonicalRigSlot,
  other: CanonicalRigSlot,
  tol: number,
): SlotFieldDiff[] {
  const diffs: SlotFieldDiff[] = []
  const base = `slots.${id}`
  if (slot.anchorBinding !== other.anchorBinding) {
    diffs.push({ field: 'anchorBinding', path: `${base}.anchorBinding`, expected: slot.anchorBinding, actual: other.anchorBinding })
  }
  if (JSON.stringify(slot.kinds) !== JSON.stringify(other.kinds)) {
    diffs.push({ field: 'kinds', path: `${base}.kinds`, expected: slot.kinds, actual: other.kinds })
  }
  if (JSON.stringify(slot.allowedBindings) !== JSON.stringify(other.allowedBindings)) {
    diffs.push({ field: 'allowedBindings', path: `${base}.allowedBindings`, expected: slot.allowedBindings, actual: other.allowedBindings })
  }
  if (!mountsWithin(slot.mount, other.mount, tol)) {
    const fields: { name: string; get: (m: RigSlotMount | null) => unknown; within: (a: RigSlotMount, b: RigSlotMount) => boolean }[] = [
      { name: 'position', get: (m) => m?.position ?? null, within: (a, b) => vecWithin(a.position, b.position, tol) },
      { name: 'rotation', get: (m) => m?.rotation ?? null, within: (a, b) => rotationsWithin(a.rotation, b.rotation, tol) },
      { name: 'scale', get: (m) => m?.scale ?? null, within: (a, b) => vecWithin(a.scale, b.scale, tol) },
    ]
    let reported = false
    for (const f of fields) {
      if (slot.mount === null || other.mount === null || !f.within(slot.mount, other.mount)) {
        diffs.push({ field: `mount.${f.name}`, path: `${base}.mount.${f.name}`, expected: f.get(slot.mount), actual: f.get(other.mount) })
        reported = true
      }
    }
    if ((slot.mount?.pivot === undefined) !== (other.mount?.pivot === undefined) ||
        (slot.mount?.pivot !== undefined && other.mount?.pivot !== undefined && !vecWithin(slot.mount.pivot, other.mount.pivot, tol))) {
      diffs.push({ field: 'mount.pivot', path: `${base}.mount.pivot`, expected: slot.mount?.pivot ?? null, actual: other.mount?.pivot ?? null })
      reported = true
    }
    if (!reported) {
      diffs.push({ field: 'mount', path: `${base}.mount`, expected: slot.mount, actual: other.mount })
    }
  }
  return diffs
}

function compareSlots(
  exp: CanonicalRigFamily,
  act: CanonicalRigFamily,
  diagnostics: RigCompareDiagnostic[],
  tol: number,
): void {
  const expReq = new Map(exp.requiredSlots.map((s) => [s.id, s]))
  const actReq = new Map(act.requiredSlots.map((s) => [s.id, s]))
  const expOpt = new Map(exp.optionalSlots.map((s) => [s.id, s]))
  const actOpt = new Map(act.optionalSlots.map((s) => [s.id, s]))
  for (const [id, slot] of expReq) {
    const other = actReq.get(id)
    if (other === undefined) {
      diagnostics.push({
        kind: 'missing-required-slot',
        severity: 'error',
        path: `slots.${id}`,
        expected: id,
        actual: null,
        message: `required slot "${id}" is missing in actual`,
      })
    } else {
      for (const diff of slotFieldDiffs(id, slot, other, tol)) {
        diagnostics.push({
          kind: 'changed-required-slot',
          severity: 'error',
          path: diff.path,
          field: diff.field,
          expected: diff.expected,
          actual: diff.actual,
          message: `required slot "${id}" ${diff.field} changed`,
        })
      }
    }
  }
  for (const id of actReq.keys()) {
    if (!expReq.has(id)) {
      diagnostics.push({
        kind: 'extra-required-slot',
        severity: 'error',
        path: `slots.${id}`,
        expected: null,
        actual: id,
        message: `required slot "${id}" exists only in actual`,
      })
    }
  }
  // Optional slots: informational only — an added/removed/changed optional
  // slot must not invalidate an animation library.
  const optIds = new Set([...expOpt.keys(), ...actOpt.keys()])
  for (const id of [...optIds].sort()) {
    const e = expOpt.get(id)
    const a = actOpt.get(id)
    if (e !== undefined && a !== undefined && slotsWithin(e, a, tol)) continue
    if (e !== undefined && a !== undefined) {
      for (const diff of slotFieldDiffs(id, e, a, tol)) {
        diagnostics.push({
          kind: 'optional-slot-difference',
          severity: 'info',
          path: diff.path,
          field: diff.field,
          expected: diff.expected,
          actual: diff.actual,
          message: `optional slot "${id}" ${diff.field} differs (library unaffected)`,
        })
      }
      continue
    }
    diagnostics.push({
      kind: 'optional-slot-difference',
      severity: 'info',
      path: `slots.${id}`,
      expected: e?.id ?? null,
      actual: a?.id ?? null,
      message:
        e === undefined
          ? `optional slot "${id}" added in actual (library unaffected)`
          : `optional slot "${id}" absent in actual (library unaffected)`,
    })
  }
}

function finish(
  status: RigCompareStatus,
  expected: RigFamilySource,
  actual: RigFamilySource,
  exp: CanonicalRigFamily | null,
  act: CanonicalRigFamily | null,
  diagnostics: RigCompareDiagnostic[],
  maxDiag: number,
): RigFamilyComparison {
  const truncated = diagnostics.length > maxDiag
  const shown = truncated ? diagnostics.slice(0, maxDiag) : diagnostics
  const expDigest = exp === null ? null : layoutDigestOf(exp)
  const actDigest = act === null ? null : layoutDigestOf(act)
  const expSlotDigest = exp === null ? null : requiredSlotsDigestOf(exp)
  const actSlotDigest = act === null ? null : requiredSlotsDigestOf(act)
  const firstError = diagnostics.find((d) => d.severity === 'error')
  const expNs = (expected as RigFamilySource | null)?.rig?.exportNamespace ?? ''
  const actNs = (actual as RigFamilySource | null)?.rig?.exportNamespace ?? ''
  return {
    status,
    compatible: status === 'compatible',
    namespace: {
      expected: expNs,
      actual: actNs,
      match: expNs === actNs && exp?.namespace !== undefined,
    },
    layoutDigest: {
      expected: expDigest,
      actual: actDigest,
      match: expDigest !== null && expDigest === actDigest,
    },
    requiredSlotsDigest: {
      expected: expSlotDigest,
      actual: actSlotDigest,
      match: expSlotDigest !== null && expSlotDigest === actSlotDigest,
    },
    counts: {
      controlsExpected: exp?.controls.length ?? (expected as RigFamilySource | null)?.rig?.controls?.length ?? 0,
      controlsActual: act?.controls.length ?? (actual as RigFamilySource | null)?.rig?.controls?.length ?? 0,
      requiredSlotsExpected: exp?.requiredSlots.length ?? 0,
      requiredSlotsActual: act?.requiredSlots.length ?? 0,
      optionalSlotsExpected: exp?.optionalSlots.length ?? 0,
      optionalSlotsActual: act?.optionalSlots.length ?? 0,
      diagnostics: diagnostics.length,
      errorDiagnostics: diagnostics.filter((d) => d.severity === 'error').length,
      infoDiagnostics: diagnostics.filter((d) => d.severity === 'info').length,
    },
    firstDivergentPath: firstError?.path ?? null,
    diagnostics: shown,
    diagnosticsTruncated: truncated,
  }
}

/**
 * Project a native document onto a {@link RigFamilySource}: only the Shared
 * Rig declaration, the root asset profile's spatial contract (units/up/axes
 * from `extras.assetProfile` on the rig root group), an optional
 * `extras.rigProfile`/`extras.exportProfile` string, and optional
 * `extras.rigSlots` declarations on the rig root group. Document IDs, mesh
 * records, display labels and material names never enter. Returns null when
 * the document declares no Shared Rig.
 */
export function rigFamilySourceFromDocument(
  document: ProjectDocument,
): RigFamilySource | null {
  const rig = document.sharedRig
  if (rig === undefined) return null
  const root = document.groups.find((g) => g.id === rig.rootGroupId)
  const extras =
    typeof root?.extras === 'object' && root.extras !== null
      ? (root.extras as Record<string, unknown>)
      : {}
  const assetProfile =
    typeof extras.assetProfile === 'object' && extras.assetProfile !== null
      ? (extras.assetProfile as Record<string, unknown>)
      : {}
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
  const slots: RigSlotDefinition[] = []
  if (Array.isArray(extras.rigSlots)) {
    for (const raw of extras.rigSlots) {
      if (typeof raw !== 'object' || raw === null) continue
      const r = raw as Record<string, unknown>
      const vec = (v: unknown): Vec3 | null =>
        typeof v === 'object' && v !== null
          ? {
              x: Number((v as Record<string, unknown>).x),
              y: Number((v as Record<string, unknown>).y),
              z: Number((v as Record<string, unknown>).z),
            }
          : null
      const quat = (v: unknown): Quaternion | null =>
        typeof v === 'object' && v !== null
          ? {
              x: Number((v as Record<string, unknown>).x),
              y: Number((v as Record<string, unknown>).y),
              z: Number((v as Record<string, unknown>).z),
              w: Number((v as Record<string, unknown>).w),
            }
          : null
      const mountRaw =
        typeof r.mount === 'object' && r.mount !== null
          ? (r.mount as Record<string, unknown>)
          : null
      const mPos = mountRaw ? vec(mountRaw.position) : null
      const mRot = mountRaw ? quat(mountRaw.rotation) : null
      const mScale = mountRaw ? vec(mountRaw.scale) : null
      slots.push({
        id: typeof r.id === 'string' ? r.id : '',
        anchorBinding:
          typeof r.anchorBinding === 'string' ? r.anchorBinding : '',
        kinds: Array.isArray(r.kinds)
          ? r.kinds.filter((k): k is string => typeof k === 'string')
          : [],
        ...(mPos !== null && mRot !== null && mScale !== null
          ? { mount: { position: mPos, rotation: mRot, scale: mScale } }
          : {}),
        required: r.required === true,
        ...(Array.isArray(r.allowedBindings)
          ? {
              allowedBindings: r.allowedBindings.filter(
                (b): b is string => typeof b === 'string',
              ),
            }
          : {}),
      })
    }
  }
  if (rig.slots !== undefined && rig.slots.length > 0) {
    slots.length = 0
    for (const s of rig.slots) {
      slots.push({
        id: s.id,
        anchorBinding: s.anchorBinding,
        kinds: [...s.kinds],
        ...(s.mountInJoint === undefined ? {} : { mount: { position: { ...s.mountInJoint.position }, rotation: { ...s.mountInJoint.rotation }, scale: { ...s.mountInJoint.scale }, ...(s.mountInJoint.pivot === undefined ? {} : { pivot: { ...s.mountInJoint.pivot } }) } }),
        required: s.required,
        ...(s.allowedBindings === undefined ? {} : { allowedBindings: [...s.allowedBindings] }),
      })
    }
  }
  return {
    rig,
    profile: {
      exportProfile:
        rig.family?.profile ?? str(extras.rigProfile) ?? str(extras.exportProfile) ?? 'rigid-v1',
      units: str(assetProfile.units) ?? 'meters',
      up: str(assetProfile.up) ?? '+Y',
      forward: str(assetProfile.forward) ?? '',
      right: str(assetProfile.right) ?? '',
    },
    slots,
  }
}
