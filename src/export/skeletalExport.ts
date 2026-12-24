/**
 * S5: pure planning for the bundled skeletal GLB export.
 *
 * Resolves the canonical (parent-first, binding-name tie-break) joint
 * order for a `skin-v1` Shared Rig, validates every persisted native skin
 * through the S2 evaluator (`skinBindFromRecord`), and derives per-mesh
 * inverse binds from the *immutable family rest layout* (the recorded
 * control rests in the declaration) and each record's `meshToRigAtBind`
 * snapshot:
 *
 *   inverseBind[j] = inverse(J0_family[j]) · meshToRigAtBind
 *
 * Geometry stays in part-local coordinates, so an engine evaluating
 * `Σ w · J[j] · inverseBind[j] · vertexLocal` reproduces the Modler
 * deformation with no double transform: the exported skinned mesh node
 * carries the identity transform and is never placed under a joint.
 *
 * This module owns no Three.js scene objects; `exportGlb.ts` builds the
 * scene from a plan. All failures throw `SharedRigExportError` with code
 * `skinned-export-unsupported` and name the affected part/vertex/joint.
 */
import type { ProjectDocument } from '../editor/document'
import {
  nativeSkinRecords,
  skinBindFromRecord,
  type PartSkinRecord,
} from '../editor/partSkin'
import { isSkeletalSharedRig, type SharedRigDefinition } from '../editor/sharedRig'
import { skinPaletteFor, type SkinInfluence } from '../editor/skinDeformation'
import { jointLocalMatrix, worldJointMatrix } from '../editor/skeletalRig'
import { buildGroupLookup } from '../scene/sceneMath'
import { SharedRigExportError } from './sharedRigExport'
import * as THREE from 'three'
import { derivePartGeometry } from '../viewport/meshGeometry'

export interface SkeletalJointPlan {
  bindingName: string
  groupId: string
  parentBinding: string | null
  parentGroupId: string | null
  /** Recorded family-rest TRS + pivot of the control. */
  rest: SharedRigDefinition['controls'][number]['rest']
  /** Joint-local translation: rest position minus the parent joint pivot. */
  localPosition: { x: number; y: number; z: number }
  /** Parent joint rest pivot (zero for the root joint). */
  parentPivot: { x: number; y: number; z: number }
}

export interface SkeletalPartPlan {
  partId: string
  record: PartSkinRecord
  /** Per-mesh inverse binds (column-major MAT4) in canonical joint order. */
  inverseBindMatrices: readonly (readonly number[])[]
  /** Rows keyed by source vertex id, jointIndex into canonical order. */
  rowsByVertexId: ReadonlyMap<string, readonly SkinInfluence[]>
}

export interface SkeletalExportCounts {
  joints: number
  skins: number
  skinnedParts: number
  skinnedRows: number
  /** Emitted corner vertices over every skinned part (derived geometry). */
  skinnedCorners: number
  skinnedTriangles: number
}

export interface SkeletalExportPlan {
  definition: SharedRigDefinition
  /** Canonical joint order: parent-first, binding-name tie breaks. */
  joints: readonly SkeletalJointPlan[]
  parts: readonly SkeletalPartPlan[]
  counts: SkeletalExportCounts
}

function unsupported(message: string): SharedRigExportError {
  return new SharedRigExportError('skinned-export-unsupported', message)
}

/**
 * Canonical joint order for the skeletal palette: topological
 * (parent before child),ties broken by binding name.
 */
export function canonicalSkeletalJointOrder(
  palette: readonly { bindingName: string; parentBinding: string | null; groupId: string }[],
): { bindingName: string; parentBinding: string | null; groupId: string }[] {
  const byBinding = new Map(palette.map((j) => [j.bindingName, j] as const))
  for (const joint of palette) {
    if (joint.parentBinding !== null && !byBinding.has(joint.parentBinding)) {
      throw unsupported(
        `Skeletal joint "${joint.bindingName}" references unknown parent binding "${joint.parentBinding}"`,
      )
    }
  }
  const ordered: typeof palette[number][] = []
  const placed = new Set<string>()
  const remaining = new Map(palette.map((j) => [j.bindingName, j] as const))
  while (remaining.size > 0) {
    const ready = [...remaining.values()]
      .filter((j) => j.parentBinding === null || placed.has(j.parentBinding))
      .sort((a, b) => (a.bindingName < b.bindingName ? -1 : a.bindingName > b.bindingName ? 1 : 0))
    if (ready.length === 0) {
      throw unsupported(
        `Skeletal joint hierarchy has a parent cycle involving: ${[...remaining.keys()].join(', ')}`,
      )
    }
    for (const joint of ready) {
      ordered.push(joint)
      placed.add(joint.bindingName)
      remaining.delete(joint.bindingName)
    }
  }
  return ordered
}

/** Family-rest world joint matrices J0_family in canonical order. */
export function familyJointRestMatrices(
  joints: readonly SkeletalJointPlan[],
): THREE.Matrix4[] {
  const byBinding = new Map(joints.map((j) => [j.bindingName, j] as const))
  const worlds = new Map<string, THREE.Matrix4>()
  const worldFor = (bindingName: string): THREE.Matrix4 => {
    const hit = worlds.get(bindingName)
    if (hit !== undefined) return hit
    const joint = byBinding.get(bindingName)
    if (joint === undefined) throw unsupported(`Skeletal joint "${bindingName}" is missing from the plan`)
    const local = jointLocalMatrix(joint.rest, joint.parentBinding === null ? null : joint.parentPivot)
    const world = joint.parentBinding === null ? local : worldFor(joint.parentBinding).clone().multiply(local)
    worlds.set(bindingName, world)
    return world
  }
  return joints.map((j) => worldFor(j.bindingName))
}

const MAX_MATRIX_DELTA = 1e-6

/**
 * Validate `document` for the bundled/model-only skeletal export and
 * resolve the full plan. Throws `skinned-export-unsupported` naming the
 * offending part/vertex/joint/clip when anything cannot be represented.
 */
export function planSkeletalExport(document: ProjectDocument): SkeletalExportPlan {
  const definition = document.sharedRig
  if (!isSkeletalSharedRig(definition)) {
    throw unsupported(
      definition !== undefined
        ? `Mixed export profiles refused: this document declares a rigid (rigid-v1) Shared Rig "${definition.exportNamespace}", but the skeletal profile requires a skin-v1 rig; export the rigid profile or convert the rig to skin-v1`
        : 'Skeletal GLB export requires a skin-v1 Shared Rig declaration; this document declares none',
    )
  }

  const native = nativeSkinRecords(document)
  const allRecords = document.skins ?? []
  if (allRecords.length !== native.length) {
    const dropped = allRecords.filter((r) => !native.includes(r))
    throw unsupported(
      `Skeletal GLB export refuses document: skin record(s) for ${dropped.map((r) => `"${r.partId}"`).join(', ')} are not well-formed native skin data and would be dropped silently`,
    )
  }
  if (native.length === 0) {
    throw unsupported(
      'Skeletal GLB export requires at least one persisted native skin; this document carries none (use the rigid profile)',
    )
  }
  for (const record of native) {
    if (record.family.profile !== 'skin-v1') {
      throw unsupported(
        `Part "${record.partId}" skin family profile is "${record.family.profile}", not "skin-v1"; rebind against the skeletal rig before skeletal export`,
      )
    }
  }

  const palette = skinPaletteFor(document)
  if (palette === null || palette.length === 0) {
    throw unsupported('Skeletal GLB export requires a nonempty skeletal joint palette')
  }
  const ordered = canonicalSkeletalJointOrder(palette)
  const orderedIndex = new Map(ordered.map((j, i) => [j.bindingName, i] as const))

  const controlsByBinding = new Map(definition!.controls.map((c) => [c.bindingName, c] as const))
  // Every registered control must be a skeletal joint in v1: a rigid
  // control mixed into the joint hierarchy has no tested representation.
  for (const control of definition!.controls) {
    if (!orderedIndex.has(control.bindingName)) {
      throw unsupported(
        `Skeletal GLB export (v1) does not support mixed profiles: control "${control.bindingName}" is registered but is not a skin-v1 joint`,
      )
    }
  }

  const joints: SkeletalJointPlan[] = ordered.map((joint) => {
    const control = controlsByBinding.get(joint.bindingName)!
    const parent = joint.parentBinding === null ? null : controlsByBinding.get(joint.parentBinding)
    if (joint.parentBinding !== null && parent === undefined) {
      throw unsupported(`Skeletal joint "${joint.bindingName}" parent "${joint.parentBinding}" has no recorded control`)
    }
    const parentPivot = parent?.rest.pivot ?? { x: 0, y: 0, z: 0 }
    return {
      bindingName: joint.bindingName,
      groupId: joint.groupId,
      parentBinding: joint.parentBinding,
      parentGroupId: parent?.groupId ?? null,
      rest: {
        position: { ...control.rest.position },
        rotation: { ...control.rest.rotation },
        scale: { ...control.rest.scale },
        pivot: { ...control.rest.pivot },
      },
      localPosition: {
        x: control.rest.position.x - parentPivot.x,
        y: control.rest.position.y - parentPivot.y,
        z: control.rest.position.z - parentPivot.z,
      },
      parentPivot: { ...parentPivot },
    }
  })

  // Family rest must reproduce the live joint worlds (recorded rests are
  // compatible by the time the exporter runs; non-control ancestors above
  // the root joint would break this and are refused explicitly).
  const groupsById = buildGroupLookup(document)
  const familyWorlds = familyJointRestMatrices(joints)
  joints.forEach((joint, i) => {
    const live = worldJointMatrix(document, joint.groupId, undefined, groupsById)
    if (live === null) {
      throw unsupported(`Skeletal joint "${joint.bindingName}" group "${joint.groupId}" is missing from the document`)
    }
    const a = live.elements
    const b = familyWorlds[i]!.elements
    let delta = 0
    for (let k = 0; k < 16; k += 1) delta = Math.max(delta, Math.abs(a[k]! - b[k]!))
    if (delta > MAX_MATRIX_DELTA) {
      throw unsupported(
        `Skeletal joint "${joint.bindingName}" live rest world differs from the immutable family rest layout (max delta ${delta}); ` +
          'non-control ancestors above the joint hierarchy are not supported by the skeletal export',
      )
    }
  })

  // A joint's document parent must be its skeletal parent joint (or null
  // for the root): intervening non-control groups have no joint-local
  // representation in v1.
  const groupById = new Map(document.groups.map((g) => [g.id, g] as const))
  for (const joint of joints) {
    const group = groupById.get(joint.groupId)!
    if (group.parentGroupId !== joint.parentGroupId) {
      throw unsupported(
        `Skeletal joint "${joint.bindingName}" (${joint.groupId}) sits under non-joint group "${group.parentGroupId}" instead of its parent joint; intervening groups between joints are not supported by the skeletal export`,
      )
    }
  }

  // Clip tracks: joint tracks must keep unit scale; skinned parts must
  // not be independently animated; animated non-joint ancestors of a
  // joint would not be represented.
  const jointGroupIds = new Set(joints.map((j) => j.groupId))
  const skinnedPartIds = new Set(native.map((r) => r.partId))
  const ancestorNonJoint = new Set<string>()
  for (const joint of joints) {
    let cursor = groupById.get(joint.groupId)?.parentGroupId ?? null
    while (cursor !== null) {
      if (!jointGroupIds.has(cursor)) ancestorNonJoint.add(cursor)
      cursor = groupById.get(cursor)?.parentGroupId ?? null
    }
  }
  for (const clip of document.clips) {
    for (const track of clip.tracks) {
      if (skinnedPartIds.has(track.nodeId)) {
        throw unsupported(
          `Clip "${clip.name}" targets skinned part "${track.nodeId}" directly; a bound part has no independent animated transform in the skeletal export`,
        )
      }
      if (ancestorNonJoint.has(track.nodeId)) {
        throw unsupported(
          `Clip "${clip.name}" animates non-joint ancestor "${track.nodeId}" of a skeletal joint; the skeletal export cannot represent motion above the joint hierarchy`,
        )
      }
      if (jointGroupIds.has(track.nodeId)) {
        for (const key of track.keys) {
          if (key.scale !== undefined) {
            const s = key.scale
            const unit = [s.x, s.y, s.z].every((v) => Number.isFinite(v) && Math.abs(v - 1) <= 1e-6)
            if (!unit) {
              throw unsupported(
                `Clip "${clip.name}" track on joint group "${track.nodeId}" frame ${key.frame} carries non-unit scale (${s.x}, ${s.y}, ${s.z}); skeletal joints require unit scale`,
              )
            }
          }
        }
      }
    }
  }

  // Per-part binds: validate through S2 (weights, rows, snapshot), then
  // remap palette indices into canonical order and bake inverse binds
  // from the family rest + recorded meshToRigAtBind snapshot.
  const parts: SkeletalPartPlan[] = []
  let skinnedRows = 0
  for (const record of native) {
    const result = skinBindFromRecord(document, record)
    if (!result.ok) {
      throw unsupported(
        `Part "${record.partId}" skin is invalid for skeletal export: ${result.errors.map((e) => e.message).join('; ')}`,
      )
    }
    const bind = result.bind
    const meshToRig = new THREE.Matrix4().fromArray([...record.meshToRigAtBind])
    const inverseBindMatrices = familyWorlds.map((j0) =>
      Array.from(j0.clone().invert().multiply(meshToRig).elements),
    )
    const rowsByVertexId = new Map<string, readonly SkinInfluence[]>()
    for (const [vertexId, row] of bind.rowsByVertexId) {
      rowsByVertexId.set(
        vertexId,
        row.map((inf) => ({
          ...inf,
          jointIndex: orderedIndex.get(inf.bindingName)!,
        })),
      )
    }
    skinnedRows += rowsByVertexId.size
    parts.push({ partId: record.partId, record, inverseBindMatrices, rowsByVertexId })
  }

  return {
    definition: definition!,
    joints,
    parts,
    counts: {
      joints: joints.length,
      skins: parts.length,
      skinnedParts: parts.length,
      skinnedRows,
      skinnedCorners: 0,
      skinnedTriangles: 0,
    },
  }
}

export interface SkeletalSkinAttributes {
  skinIndex: Uint16Array
  skinWeight: Float32Array
}

/**
 * Expand per-corner JOINTS_0/WEIGHTS_0 for one skinned part in derived
 * corner order. Zero-pads with valid joint 0. Re-validates every row and
 * names part/vertex/corner/joint on failure.
 */
export function buildSkeletalSkinAttributes(
  part: SkeletalPartPlan,
  cornerSourceVertexIds: readonly string[],
  jointCount: number,
): SkeletalSkinAttributes {
  const skinIndex = new Uint16Array(cornerSourceVertexIds.length * 4)
  const skinWeight = new Float32Array(cornerSourceVertexIds.length * 4)
  cornerSourceVertexIds.forEach((vertexId, corner) => {
    const row = part.rowsByVertexId.get(vertexId)
    if (row === undefined) {
      throw unsupported(`Part "${part.partId}" corner ${corner} source vertex "${vertexId}" has no weight row`)
    }
    if (row.length === 0 || row.length > 4) {
      throw unsupported(`Part "${part.partId}" vertex "${vertexId}" has ${row.length} influences; skeletal export requires 1..4`)
    }
    let sum = 0
    row.forEach((inf, slot) => {
      if (!Number.isSafeInteger(inf.jointIndex) || inf.jointIndex < 0 || inf.jointIndex >= jointCount) {
        throw unsupported(
          `Part "${part.partId}" vertex "${vertexId}" corner ${corner} references joint index ${inf.jointIndex} outside 0-${jointCount - 1} ("${inf.bindingName}")`,
        )
      }
      if (!Number.isFinite(inf.weight) || !(inf.weight > 0)) {
        throw unsupported(
          `Part "${part.partId}" vertex "${vertexId}" corner ${corner} joint "${inf.bindingName}" (#${inf.jointIndex}) has invalid weight ${inf.weight}`,
        )
      }
      sum += inf.weight
      skinIndex[corner * 4 + slot] = inf.jointIndex
      skinWeight[corner * 4 + slot] = inf.weight
    })
    if (Math.abs(sum - 1) > 1e-5) {
      throw unsupported(`Part "${part.partId}" vertex "${vertexId}" corner ${corner} weights sum to ${sum}, not 1 within 1e-5`)
    }
  })
  return { skinIndex, skinWeight }
}

/** Plan + emitted corner/triangle counts (derived geometry, read-only). */
export function summarizeSkeletalExport(document: ProjectDocument): SkeletalExportCounts {
  const plan = planSkeletalExport(document)
  let corners = 0
  let triangles = 0
  for (const partPlan of plan.parts) {
    const part = document.parts.find((p) => p.id === partPlan.partId)!
    const derived = derivePartGeometry(part, document.materials)
    triangles += derived.triangles.length
    corners += derived.triangles.length * 3
    derived.geometry.dispose()
  }
  return { ...plan.counts, skinnedCorners: corners, skinnedTriangles: triangles }
}

/**
 * S6: skeletal animation-library support. The library is the S0-proven
 * mesh-free skin-declared representation: canonical joint nodes (same
 * names/rests/hierarchy as the bundled model), one declared skin with
 * canonical inverse binds `inverse(J0_family)`, and clip channels — but
 * no mesh, material, texture or geometry accessor. Godot's
 * `animation_library` importer (4.7.2, fps 120, trimming off,
 * remove-immutable on, rest-as-RESET off, player optimizer off) turns
 * that declaration into `Skeleton3D:<joint>` tracks; without the skin
 * declaration the same nodes import as a plain Node3D tree and nothing
 * resolves (S0).
 */

export const SKELETAL_LIBRARY_SKIN_NAME_SUFFIX = '_Skin'

/** Canonical skin name shared by every variant of one rig export. */
export function skeletalLibrarySkinName(exportNamespace: string): string {
  return `${exportNamespace}${SKELETAL_LIBRARY_SKIN_NAME_SUFFIX}`
}

/** Canonical family inverse binds `inverse(J0_family)` (meshToRig = identity). */
export function familyInverseBindMatrices(
  joints: readonly SkeletalJointPlan[],
): THREE.Matrix4[] {
  return familyJointRestMatrices(joints).map((j0) => j0.clone().invert())
}

export interface SkeletalLibraryExpectation {
  exportNamespace: string
  joints: readonly {
    bindingName: string
    parentBinding: string | null
    localPosition: { x: number; y: number; z: number }
    rest: SkeletalJointPlan['rest']
  }[]
  /** Canonical inverse binds, column-major, in joint order. */
  inverseBindMatrices: readonly (readonly number[])[]
  clipNames: readonly string[]
  /**
   * Expected joint channels with sampler times (seconds). When present,
   * validation requires exactly these (clip, binding, path) channels with
   * matching times — a wrong/extra path or wrong timing fails by name.
   */
  tracks?: readonly {
    clipName: string
    bindingName: string
    path: string
    times: readonly number[]
  }[]
}

/** Structural clip shape consumed by {@link skeletalLibraryTracks}. */
export interface SkeletalLibraryTrackSourceClip {
  name: string
  tracks: readonly {
    nodeId: string
    keys: readonly { time: number; scale?: unknown }[]
  }[]
}

/** Derive expected library channels (translation/rotation, plus scale
 * when a track authors it) with key times from resolved export clips. */
export function skeletalLibraryTracks(
  plan: SkeletalExportPlan,
  clips: readonly SkeletalLibraryTrackSourceClip[],
): SkeletalLibraryExpectation['tracks'] {
  const bindingByGroup = new Map(plan.joints.map((j) => [j.groupId, j.bindingName] as const))
  const tracks: NonNullable<SkeletalLibraryExpectation['tracks']>[number][] = []
  for (const clip of clips) {
    for (const track of clip.tracks) {
      const bindingName = bindingByGroup.get(track.nodeId)
      if (bindingName === undefined) continue
      const times = track.keys.map((k) => k.time)
      tracks.push({ clipName: clip.name, bindingName, path: 'translation', times })
      tracks.push({ clipName: clip.name, bindingName, path: 'rotation', times })
      if (track.keys.some((k) => k.scale !== undefined)) {
        tracks.push({ clipName: clip.name, bindingName, path: 'scale', times })
      }
    }
  }
  return tracks
}

export function skeletalLibraryExpectation(
  plan: SkeletalExportPlan,
  clipNames: readonly string[] = [],
  clips?: readonly SkeletalLibraryTrackSourceClip[],
): SkeletalLibraryExpectation {
  return {
    exportNamespace: plan.definition.exportNamespace,
    joints: plan.joints,
    inverseBindMatrices: familyInverseBindMatrices(plan.joints).map((m) =>
      Array.from(m.elements),
    ),
    clipNames,
    ...(clips !== undefined ? { tracks: skeletalLibraryTracks(plan, clips) } : {}),
  }
}

/** Importer evidence for the S0-approved Godot profile (all fields optional). */
export interface SkeletalImporterEvidence {
  engineVersion?: string | null
  importer?: string | null
  fps?: number | string | null
  animationImport?: boolean | string | null
  trimming?: boolean | string | null
  removeImmutableTracks?: boolean | string | null
  importRestAsReset?: boolean | string | null
  optimizerEnabled?: boolean | null
}

export const SKELETAL_LIBRARY_APPROVED_ENGINE = '4.7.2'

function evidenceBool(v: boolean | string | null | undefined): boolean | null {
  if (v === undefined || v === null) return null
  if (typeof v === 'boolean') return v
  const s = String(v).replace(/^"|"$/gu, '').trim().toLowerCase()
  if (s === 'true') return true
  if (s === 'false') return false
  return null
}

/**
 * Gate importer evidence on the S0-approved profile. When evidence is
 * supplied every field must be present and correct — a missing field is
 * itself a failure (trimming / remove-immutable / rest-as-RESET /
 * optimizer cannot pass unobserved). Omitting evidence entirely keeps
 * the bytes-only check (callers that claim the Godot profile must pass
 * real observed evidence; see the S6 pipeline).
 */
export function evaluateSkeletalImporterEvidence(
  evidence: SkeletalImporterEvidence | undefined,
): string[] {
  if (evidence === undefined) return []
  const issues: string[] = []
  const required: (keyof SkeletalImporterEvidence)[] = [
    'engineVersion', 'importer', 'fps', 'animationImport', 'trimming',
    'removeImmutableTracks', 'importRestAsReset', 'optimizerEnabled',
  ]
  for (const key of required) {
    if (evidence[key] === undefined || evidence[key] === null || evidence[key] === '') {
      issues.push(`unsupported importer evidence missing "${key}": skeletal library profile requires observed ${key}`)
    }
  }
  const engine = evidence.engineVersion ?? null
  if (engine !== null && engine !== '') {
    const m = String(engine).match(/(\d+\.\d+\.\d+)/)
    if (m === null || m[1] !== SKELETAL_LIBRARY_APPROVED_ENGINE) {
      issues.push(
        `unsupported importer engine "${engine}": skeletal library profile is verified only on Godot ${SKELETAL_LIBRARY_APPROVED_ENGINE}`,
      )
    }
  }
  const importer = evidence.importer == null ? null : String(evidence.importer).replace(/^"|"$/gu, '')
  if (importer !== null && importer !== '' && importer !== 'animation_library') {
    issues.push(
      `unsupported importer "${importer}": skeletal library requires the "animation_library" importer (Scene import loses the skin declaration)`,
    )
  }
  if (evidence.fps !== undefined && evidence.fps !== null && evidence.fps !== '' && Number(evidence.fps) !== 120) {
    issues.push(`unsupported importer animation/fps=${evidence.fps}: profile requires 120`)
  }
  const checks: [keyof SkeletalImporterEvidence, boolean, string][] = [
    ['animationImport', true, 'animation/import'],
    ['trimming', false, 'animation/trimming'],
    ['removeImmutableTracks', true, 'animation/remove_immutable_tracks'],
    ['importRestAsReset', false, 'animation/import_rest_as_RESET'],
  ]
  for (const [key, want, label] of checks) {
    const got = evidenceBool(evidence[key] as never)
    if (got !== null && got !== want) {
      issues.push(`unsupported importer ${label}=${got}: profile requires ${want}`)
    }
  }
  if (evidence.optimizerEnabled === true) {
    issues.push('unsupported importer: AnimationPlayer optimizer/enabled=true: profile requires optimizer off')
  }
  return issues
}

// --- Final-byte GLB inspection (pure; no Three objects kept) -------------

export interface ParsedGlb {
  json: Record<string, any>
  bin: Uint8Array
}

export function parseGlbBytes(bytes: ArrayBuffer | Uint8Array): ParsedGlb {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const view = new DataView(u.buffer, u.byteOffset, u.byteLength)
  if (u.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2) {
    throw unsupported('not a binary glTF 2.0 (GLB) buffer')
  }
  let offset = 12
  let json: ParsedGlb['json'] | null = null
  let bin: Uint8Array = new Uint8Array(0)
  while (offset + 8 <= u.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const start = offset + 8
    if (type === 0x4e4f534a) {
      json = JSON.parse(new TextDecoder().decode(u.subarray(start, start + length)).replace(/\0+$/u, ''))
    } else if (type === 0x004e4942) {
      bin = u.subarray(start, start + length)
    }
    offset = start + length
  }
  if (json === null) throw unsupported('GLB has no JSON chunk')
  return { json, bin }
}

const ACCESSOR_COMPONENTS: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }
const ACCESSOR_WIDTH: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 }

export function readGlbAccessorFloats(parsed: ParsedGlb, index: number): number[] {
  const { json, bin } = parsed
  const accessor = json.accessors?.[index]
  if (accessor === undefined) throw new Error(`accessor ${index} missing`)
  const bufferView = json.bufferViews?.[accessor.bufferView]
  if (bufferView === undefined) throw new Error(`bufferView for accessor ${index} missing`)
  const size = ACCESSOR_COMPONENTS[accessor.componentType]
  const width = ACCESSOR_WIDTH[accessor.type]
  if (size === undefined || width === undefined) throw new Error(`accessor ${index} type unsupported`)
  const stride = bufferView.byteStride ?? size * width
  const start = (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  const out: number[] = []
  for (let e = 0; e < accessor.count; e += 1) {
    for (let c = 0; c < width; c += 1) {
      const at = start + e * stride + c * size
      out.push(accessor.componentType === 5126 ? view.getFloat32(at, true) : view.getFloat32(at, true))
    }
  }
  return out
}

export type GlbArtifactProfile =
  | 'skeletal-library'
  | 'skeletal-model'
  | 'rigid-library'
  | 'rigid-model'
  | 'unknown'

export interface GlbArtifactDescription {
  profile: GlbArtifactProfile
  hasSkin: boolean
  skinJointNames: string[]
  meshes: number
  materials: number
  textures: number
  images: number
  animations: string[]
  nodeNames: string[]
}

export function describeGlbProfile(bytes: ArrayBuffer | Uint8Array): GlbArtifactDescription {
  const { json } = parseGlbBytes(bytes)
  const nodes: any[] = json.nodes ?? []
  const skin = json.skins?.[0] ?? null
  const hasSkin = skin !== null && Array.isArray(skin.joints)
  const meshes = (json.meshes ?? []).length
  const profile: GlbArtifactProfile = hasSkin
    ? meshes > 0 ? 'skeletal-model' : 'skeletal-library'
    : meshes > 0 ? 'rigid-model' : 'rigid-library'
  return {
    profile,
    hasSkin,
    skinJointNames: hasSkin ? skin.joints.map((i: number) => nodes[i]?.name ?? `#${i}`) : [],
    meshes,
    materials: (json.materials ?? []).length,
    textures: (json.textures ?? []).length,
    images: (json.images ?? []).length,
    animations: (json.animations ?? []).map((a: any) => a.name ?? ''),
    nodeNames: nodes.map((n) => n.name ?? ''),
  }
}

export interface SkeletalLibraryValidation {
  ok: boolean
  issues: string[]
  /** First affected joint binding, when an issue names one. */
  bindingName: string | null
  description: GlbArtifactDescription | null
}

function vecClose(a: readonly number[], b: readonly number[], tol = 1e-5): boolean {
  return a.length === b.length && a.every((v, i) => Number.isFinite(v) && Math.abs(v - b[i]!) <= tol)
}

/**
 * Validate final library bytes against the expected canonical rig:
 * mesh-free, skin declared with exact joint order/names, rest locals,
 * skeleton = first joint, inverse binds match the canonical family
 * binds, and every channel targets a joint (a channel on any other
 * node is a direct part key). Renamed/wrong-rest/stripped failures name
 * the binding instead of passing silently.
 */
export function validateSkeletalLibraryBytes(
  bytes: ArrayBuffer | Uint8Array,
  expected?: SkeletalLibraryExpectation,
  importerEvidence?: SkeletalImporterEvidence,
): SkeletalLibraryValidation {
  const issues: string[] = []
  let bindingName: string | null = null
  const name = (b: string | null) => { if (bindingName === null) bindingName = b }
  let parsed: ParsedGlb
  let description: GlbArtifactDescription | null = null
  try {
    parsed = parseGlbBytes(bytes)
    description = describeGlbProfile(bytes)
  } catch (error) {
    return { ok: false, issues: [error instanceof Error ? error.message : String(error)], bindingName: null, description: null }
  }
  const { json } = parsed
  const nodes: any[] = json.nodes ?? []
  if (description!.meshes > 0) issues.push(`skeletal library carries ${description!.meshes} mesh(es): mesh-free path must contain no geometry`)
  if (description!.materials > 0) issues.push(`skeletal library carries ${description!.materials} material(s): mesh-free path must contain no materials`)
  if (description!.textures > 0 || description!.images > 0) issues.push('skeletal library carries textures/images: mesh-free path must contain none')
  const skin = json.skins?.[0] ?? null
  if (skin === null) {
    issues.push('skeletal library has no skin declaration (stripped): Godot animation_library import cannot resolve Skeleton3D tracks without joints+inverseBindMatrices')
  }
  const parentOf = new Map<number, number>()
  nodes.forEach((n, i) => (n.children ?? []).forEach((c: number) => parentOf.set(c, i)))

  if (skin !== null) {
    const jointNames: string[] = (skin.joints ?? []).map((i: number) => nodes[i]?.name ?? `#${i}`)
    if (expected !== undefined) {
      const want = expected.joints.map((j) => j.bindingName)
      if (jointNames.length !== want.length || jointNames.some((n, i) => n !== want[i])) {
        const renamed = want.find((w, i) => jointNames[i] !== w)
        name(renamed ?? null)
        issues.push(`skin joint order/name mismatch: got [${jointNames.join(', ')}] want canonical [${want.join(', ')}]${renamed ? ` (binding "${renamed}" renamed or out of order)` : ''}`)
      }
      for (const joint of expected.joints) {
        const idx = nodes.findIndex((n) => n.name === joint.bindingName)
        if (idx < 0) { name(joint.bindingName); issues.push(`joint "${joint.bindingName}" missing from library nodes (renamed?)`); continue }
        const parentName = parentOf.has(idx) ? nodes[parentOf.get(idx)!]?.name ?? null : null
        // The root joint sits under the `<namespace>_Rig` container node,
        // which is not a joint; normalize any non-joint parent to null.
        const jointNamesSet = new Set(expected.joints.map((j) => j.bindingName))
        const normalizedParent =
          parentName !== null && !jointNamesSet.has(parentName) && joint.parentBinding === null
            ? null
            : parentName
        if (normalizedParent !== joint.parentBinding) {
          name(joint.bindingName)
          issues.push(`joint "${joint.bindingName}" parent mismatch: got "${parentName}" want "${joint.parentBinding}" (wrong rest hierarchy)`)
        }
        const t = nodes[idx].translation ?? [0, 0, 0]
        const wantT = [joint.localPosition.x, joint.localPosition.y, joint.localPosition.z]
        if (!vecClose(t, wantT, 1e-5)) {
          name(joint.bindingName)
          issues.push(`joint "${joint.bindingName}" rest translation mismatch: got [${t.join(', ')}] want [${wantT.join(', ')}] (wrong rest)`)
        }
        const q = nodes[idx].rotation ?? [0, 0, 0, 1]
        const wantQ = [joint.rest.rotation.x, joint.rest.rotation.y, joint.rest.rotation.z, joint.rest.rotation.w]
        const dot = Math.abs(q.reduce((s: number, v: number, i: number) => s + v * wantQ[i]!, 0))
        if (!(dot > 1 - 1e-6)) {
          name(joint.bindingName)
          issues.push(`joint "${joint.bindingName}" rest rotation mismatch: got [${q.join(', ')}] want [${wantQ.join(', ')}] (wrong rest)`)
        }
        const sc = nodes[idx].scale ?? [1, 1, 1]
        const wantS = [joint.rest.scale.x, joint.rest.scale.y, joint.rest.scale.z]
        if (!vecClose(sc, wantS, 1e-5)) {
          name(joint.bindingName)
          issues.push(`joint "${joint.bindingName}" rest scale mismatch: got [${sc.join(', ')}] want [${wantS.join(', ')}] (wrong rest scale)`)
        }
      }
    }
    const skeletonName = skin.skeleton !== undefined ? nodes[skin.skeleton]?.name ?? `#${skin.skeleton}` : null
    if (skin.skeleton === undefined || skeletonName !== jointNames[0]) {
      name(jointNames[0] ?? null)
      issues.push(`skin skeleton must be the first joint "${jointNames[0]}": got "${skeletonName}"`)
    }
    // Inverse binds: accessor shape + canonical values when expected known.
    try {
      const accIdx = skin.inverseBindMatrices
      const acc = json.accessors?.[accIdx]
      if (acc === undefined) {
        issues.push(`inverseBindMatrices accessor ${accIdx} missing`)
      } else {
        if (acc.componentType !== 5126 || acc.type !== 'MAT4') issues.push(`inverseBindMatrices accessor must be float MAT4: got componentType=${acc.componentType} type=${acc.type}`)
        if (acc.count !== (skin.joints ?? []).length) issues.push(`inverseBindMatrices count ${acc.count} != joint count ${(skin.joints ?? []).length}`)
        if (expected !== undefined && acc.count === expected.inverseBindMatrices.length) {
          const floats = readGlbAccessorFloats(parsed, accIdx)
          expected.inverseBindMatrices.forEach((wantMat, i) => {
            const got = floats.slice(i * 16, i * 16 + 16)
            if (!vecClose(got, [...wantMat], 1e-5)) {
              name(expected.joints[i]?.bindingName ?? null)
              issues.push(`inverse bind for joint "${expected.joints[i]?.bindingName}" mismatch (wrong rest/bind): got [${got.map((v) => +v.toFixed(6)).join(', ')}]`)
            }
          })
        }
      }
    } catch (error) {
      issues.push(`inverseBindMatrices unreadable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const jointNameSet = new Set(description!.skinJointNames)
  const expectedTrackByKey = new Map<string, { times: readonly number[] }>()
  if (expected?.tracks !== undefined) {
    for (const t of expected.tracks) {
      expectedTrackByKey.set(`${t.clipName}\0${t.bindingName}\0${t.path}`, t)
    }
  }
  const seenExpectedTracks = new Set<string>()
  for (const clip of json.animations ?? []) {
    const samplers: any[] = clip.samplers ?? []
    // Sampler input times: present, float SCALAR, finite, >=0, strictly
    // increasing; output count must match input count. Checked even
    // without an expectation so wrong timing/duration cannot pass.
    samplers.forEach((sampler, si) => {
      const inputAcc = json.accessors?.[sampler.input]
      const outputAcc = json.accessors?.[sampler.output]
      if (inputAcc === undefined) {
        issues.push(`clip "${clip.name ?? ''}" sampler ${si} input accessor ${sampler.input} missing`)
        return
      }
      if (outputAcc === undefined) {
        issues.push(`clip "${clip.name ?? ''}" sampler ${si} output accessor ${sampler.output} missing`)
        return
      }
      if (inputAcc.type !== 'SCALAR' || inputAcc.componentType !== 5126) {
        issues.push(`clip "${clip.name ?? ''}" sampler ${si} input must be float SCALAR times: got type=${inputAcc.type} componentType=${inputAcc.componentType}`)
      }
      if (outputAcc.count !== inputAcc.count) {
        issues.push(`clip "${clip.name ?? ''}" sampler ${si} output count ${outputAcc.count} != input (time) count ${inputAcc.count}`)
      }
      try {
        const times = readGlbAccessorFloats(parsed, sampler.input)
        times.forEach((t, ti) => {
          if (!Number.isFinite(t) || t < 0) {
            issues.push(`clip "${clip.name ?? ''}" sampler ${si} time[${ti}]=${t} is not a finite non-negative time (wrong timing)`)
          } else if (ti > 0 && !(t > times[ti - 1]!)) {
            issues.push(`clip "${clip.name ?? ''}" sampler ${si} times not strictly increasing at [${ti}]: ${times[ti - 1]} -> ${t} (wrong timing)`)
          }
        })
      } catch (error) {
        issues.push(`clip "${clip.name ?? ''}" sampler ${si} times unreadable: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
    for (const channel of clip.channels ?? []) {
      const target = channel.target?.node
      const targetName = nodes[target]?.name ?? `#${target}`
      const path = channel.target?.path
      if (!jointNameSet.has(targetName)) {
        name(jointNameSet.has(targetName) ? targetName : expected?.joints.find((j) => j.bindingName === targetName)?.bindingName ?? null)
        issues.push(`clip "${clip.name ?? ''}" channel targets non-joint node "${targetName}" (direct part key): skeletal library channels must target joints [${[...jointNameSet].join(', ')}]`)
      }
      if (!['translation', 'rotation', 'scale'].includes(path)) {
        issues.push(`clip "${clip.name ?? ''}" channel on "${targetName}" has invalid path "${path}" (wrong track path; joint channels are translation/rotation/scale)`)
        if (jointNameSet.has(targetName)) name(targetName)
      }
      const sampler = samplers[channel.sampler]
      if (sampler === undefined) {
        issues.push(`clip "${clip.name ?? ''}" channel on "${targetName}" references missing sampler ${channel.sampler}`)
        continue
      }
      if (expected?.tracks !== undefined && jointNameSet.has(targetName)) {
        const key = `${clip.name ?? ''}\0${targetName}\0${path}`
        const want = expectedTrackByKey.get(key)
        if (want === undefined) {
          name(targetName)
          issues.push(`clip "${clip.name ?? ''}" joint "${targetName}" carries unexpected channel path "${path}" (wrong track path)`)
        } else {
          seenExpectedTracks.add(key)
          try {
            const times = readGlbAccessorFloats(parsed, sampler.input)
            const timingOk = times.length === want.times.length &&
              times.every((t, i) => Math.abs(t - want.times[i]!) <= 1e-4)
            if (!timingOk) {
              name(targetName)
              issues.push(`clip "${clip.name ?? ''}" joint "${targetName}" path "${path}" times mismatch: got [${times.join(', ')}] want [${want.times.join(', ')}] (wrong timing/duration)`)
            }
          } catch { /* already reported above */ }
        }
      }
    }
  }
  if (expected?.tracks !== undefined) {
    for (const t of expected.tracks) {
      const key = `${t.clipName}\0${t.bindingName}\0${t.path}`
      if (!seenExpectedTracks.has(key)) {
        name(t.bindingName)
        issues.push(`clip "${t.clipName}" joint "${t.bindingName}" missing expected channel path "${t.path}" (wrong track path)`)
      }
    }
  }
  if (expected !== undefined && expected.clipNames.length > 0) {
    const got = description!.animations
    for (const clipName of expected.clipNames) {
      if (!got.includes(clipName)) issues.push(`expected clip "${clipName}" missing from library (have [${got.join(', ')}])`)
    }
  }
  issues.push(...evaluateSkeletalImporterEvidence(importerEvidence))
  return { ok: issues.length === 0, issues, bindingName, description }
}

/**
 * Cross-check a model GLB and a library GLB against each other by joint
 * binding: names, order, parents and rest locals must agree, and the
 * profiles must not be mixed (skeletal model + rigid library or the
 * reverse). Issues name the binding/artifact instead of staying silent.
 */
export function compareSkeletalModelAndLibrary(
  modelBytes: ArrayBuffer | Uint8Array,
  libraryBytes: ArrayBuffer | Uint8Array,
  labels: { model?: string; library?: string } = {},
): { ok: boolean; issues: string[] } {
  const issues: string[] = []
  const modelLabel = labels.model ?? 'model'
  const libraryLabel = labels.library ?? 'library'
  let model: GlbArtifactDescription
  let library: GlbArtifactDescription
  let modelParsed: ParsedGlb
  let libraryParsed: ParsedGlb
  try {
    modelParsed = parseGlbBytes(modelBytes)
    model = describeGlbProfile(modelBytes)
  } catch (error) {
    return { ok: false, issues: [`${modelLabel}: ${error instanceof Error ? error.message : String(error)}`] }
  }
  try {
    libraryParsed = parseGlbBytes(libraryBytes)
    library = describeGlbProfile(libraryBytes)
  } catch (error) {
    return { ok: false, issues: [`${libraryLabel}: ${error instanceof Error ? error.message : String(error)}`] }
  }
  const modelSkeletal = model.profile.startsWith('skeletal')
  const librarySkeletal = library.profile.startsWith('skeletal')
  if (modelSkeletal !== librarySkeletal) {
    issues.push(
      `mixed export profiles refused: ${modelLabel} is "${model.profile}" but ${libraryLabel} is "${library.profile}"; a skeletal model requires a mesh-free skin-declared skeletal library and a rigid model requires the legacy rigid library`,
    )
    return { ok: false, issues }
  }
  if (!modelSkeletal) {
    return { ok: true, issues }
  }
  const libValidation = validateSkeletalLibraryBytes(libraryBytes)
  issues.push(...libValidation.issues.map((i) => `${libraryLabel}: ${i}`))
  if (JSON.stringify(model.skinJointNames) !== JSON.stringify(library.skinJointNames)) {
    issues.push(`joint binding order mismatch: ${modelLabel} [${model.skinJointNames.join(', ')}] != ${libraryLabel} [${library.skinJointNames.join(', ')}]`)
  }
  const byName = (parsed: ParsedGlb, n: string) => {
    const nodes = parsed.json.nodes ?? []
    const idx = nodes.findIndex((x: any) => x.name === n)
    return idx < 0 ? null : { node: nodes[idx], index: idx }
  }
  const parentNameOf = (parsed: ParsedGlb, idx: number): string | null => {
    const nodes = parsed.json.nodes ?? []
    for (let i = 0; i < nodes.length; i += 1) {
      if ((nodes[i].children ?? []).includes(idx)) return nodes[i].name ?? null
    }
    return null
  }
  for (const joint of model.skinJointNames) {
    const a = byName(modelParsed, joint)
    const b = byName(libraryParsed, joint)
    if (a === null || b === null) {
      issues.push(`joint "${joint}" missing in ${a === null ? modelLabel : libraryLabel} (renamed bone)`)
      continue
    }
    const jointSet = new Set(model.skinJointNames)
    const normParent = (parsed: ParsedGlb, idx: number): string | null => {
      const p = parentNameOf(parsed, idx)
      return p !== null && !jointSet.has(p) ? null : p
    }
    if (normParent(modelParsed, a.index) !== normParent(libraryParsed, b.index)) {
      issues.push(`joint "${joint}" parent mismatch: ${modelLabel} parent "${parentNameOf(modelParsed, a.index)}" != ${libraryLabel} parent "${parentNameOf(libraryParsed, b.index)}" (wrong rest)`)
    }
    const at = a.node.translation ?? [0, 0, 0]
    const bt = b.node.translation ?? [0, 0, 0]
    if (!vecClose(at, bt, 1e-5)) {
      issues.push(`joint "${joint}" rest translation mismatch: ${modelLabel} [${at.join(', ')}] != ${libraryLabel} [${bt.join(', ')}] (wrong rest)`)
    }
    const aq = a.node.rotation ?? [0, 0, 0, 1]
    const bq = b.node.rotation ?? [0, 0, 0, 1]
    const dot = Math.abs(aq.reduce((s: number, v: number, i: number) => s + v * bq[i]!, 0))
    if (!(dot > 1 - 1e-6)) issues.push(`joint "${joint}" rest rotation mismatch: ${modelLabel} [${aq.join(', ')}] != ${libraryLabel} [${bq.join(', ')}] (wrong rest)`)
    const asc = a.node.scale ?? [1, 1, 1]
    const bsc = b.node.scale ?? [1, 1, 1]
    if (!vecClose(asc, bsc, 1e-5)) issues.push(`joint "${joint}" rest scale mismatch: ${modelLabel} [${asc.join(', ')}] != ${libraryLabel} [${bsc.join(', ')}] (wrong rest scale)`)
  }
  // Inverse binds: library binds are canonical inv(J0); each model skin
  // bind is inv(J0)·meshToRigAtBind, so inv(libraryBind)·modelBind must
  // be one identical matrix (that part's meshToRigAtBind) across every
  // joint of the skin. A wrong bind on either side breaks that equality
  // for the named joint instead of passing silently.
  const readBinds = (parsed: ParsedGlb, skin: any): Map<string, number[]> | null => {
    if (skin?.inverseBindMatrices === undefined) return null
    try {
      const floats = readGlbAccessorFloats(parsed, skin.inverseBindMatrices)
      const nodes: any[] = parsed.json.nodes ?? []
      const out = new Map<string, number[]>()
      ;(skin.joints ?? []).forEach((nodeIdx: number, i: number) => {
        out.set(nodes[nodeIdx]?.name ?? `#${nodeIdx}`, floats.slice(i * 16, i * 16 + 16))
      })
      return out
    } catch {
      return null
    }
  }
  const libraryBinds = readBinds(libraryParsed, libraryParsed.json.skins?.[0])
  if (libraryBinds === null) {
    issues.push(`${libraryLabel}: inverseBindMatrices unreadable/missing (wrong binds cannot be verified)`)
  } else {
    const modelSkins: any[] = modelParsed.json.skins ?? []
    if (modelSkins.length === 0) issues.push(`${modelLabel}: no skin declaration to compare inverse binds against`)
    modelSkins.forEach((modelSkin, skinIndex) => {
      const modelBinds = readBinds(modelParsed, modelSkin)
      if (modelBinds === null) {
        issues.push(`${modelLabel} skin[${skinIndex}]: inverseBindMatrices unreadable/missing (wrong binds cannot be verified)`)
        return
      }
      let reference: THREE.Matrix4 | null = null
      let referenceJoint: string | null = null
      for (const joint of model.skinJointNames) {
        const libBind = libraryBinds.get(joint)
        const modelBind = modelBinds.get(joint)
        if (libBind === undefined || modelBind === undefined) continue
        const implied = new THREE.Matrix4().fromArray(libBind).invert()
          .multiply(new THREE.Matrix4().fromArray(modelBind))
        if (reference === null) {
          reference = implied
          referenceJoint = joint
        } else {
          const delta = implied.elements.reduce(
            (m, v, i) => Math.max(m, Math.abs(v - reference!.elements[i]!)), 0,
          )
          if (delta > 1e-5) {
            issues.push(
              `joint "${joint}" inverse-bind mismatch: inv(${libraryLabel} bind)·${modelLabel} bind differs from joint "${referenceJoint}" implied meshToRigAtBind (max delta ${delta}; wrong bind on one side)`,
            )
          }
        }
      }
    })
  }
  return { ok: issues.length === 0, issues }
}

/** Throwing form of {@link compareSkeletalModelAndLibrary} for exporters. */
export function assertSkeletalPairCompatible(
  modelBytes: ArrayBuffer | Uint8Array,
  libraryBytes: ArrayBuffer | Uint8Array,
  labels: { model?: string; library?: string } = {},
): void {
  const result = compareSkeletalModelAndLibrary(modelBytes, libraryBytes, labels)
  if (!result.ok) {
    throw unsupported(`Skeletal model/library pair rejected: ${result.issues.join('; ')}`)
  }
}
