/**
 * D4 (`lowpoly-modler-5pss.6.4`): reusable prefab families with LOD and
 * per-shot draw budgets, packaged as portable JSON manifests.
 *
 * Pure planner over a pinned {@link ProjectDocument} (same contract as the
 * D1 cinematic manifest in `cinematicDeliveryManifest.ts`, whose schema
 * version, source fingerprint and canonical-JSON helpers are reused — that
 * module is consumed, never edited, here). The planner invents no bytes
 * and guesses no engine binary: planned artifacts are manifest JSON only
 * (`prefabs/prefab-families.json`, `prefabs/<familyId>.json`). Existing
 * GLB emission (`exportGlb.ts` / `familyDelivery.ts`) stays the byte path;
 * a Unity prefab, Godot `.tscn` or Unreal asset is never synthesised, and
 * runtime playback is never claimed (`playbackVerified: false`).
 *
 * Concepts:
 * - A **family** is a reusable shot asset rooted at one source group/part.
 *   Its stable asset id is `prefab:<familyId>` (D1-style `<owner>:<id>`).
 * - **Instances** are placements of that asset: the source root itself,
 *   every `instanceLinks` copy of it, and any caller-declared roots.
 *   Instance node correspondence resolves explicit `instanceNodeIds`,
 *   then the instance-link `nodeIds` map, then unique relative-name-path
 *   matching inside the subtree. All instances share one asset entry
 *   (shared materials/textures counted once) while clip and socket
 *   identity stay per-instance: a clip id targeting the source root and
 *   the same clip id targeting a copy both resolve, with stable clip ids,
 *   to the same family asset.
 * - **LOD variants** are caller-produced projections (typically a
 *   `planLodVariant` document from `lodVariant.ts`, supplied here as data
 *   so this planner stays synchronous and editor/MCP-parity pure). A
 *   variant document is verified to keep every target binding across all
 *   source nodes including instance copies: node ids, parent chain, sockets,
 *   clip track targets, semantically-equal camera bindings, instance links
 *   and per-part material keys. Swapping an instance's
 *   LOD therefore changes only its effective counts, never its node map,
 *   sockets or clip bindings.
 * - **Costs are reported separately by basis.** `estimated*` values are
 *   derived from pinned-document faces (triangles = sum of
 *   `max(0, vertexIds.length - 2)`, the D1 formula; primitives = distinct
 *   per-face appearance buckets; texture memory = RGBA8
 *   `width * height * 4` for unique texture ids). `measured*` values are
 *   only ever caller-supplied measurements (decoded-GLB summaries from
 *   `rigidConsolidation.ts`, explicit counts, a host draw-call map, or a
 *   measured texture-memory map) and are `null` when unmeasured — never
 *   silently filled from estimates. Exported primitive counts (assets,
 *   deduplicated) are kept distinct from per-shot draw-call estimates
 *   (per instance) and from measured runtime draw calls (host-only).
 * - **Protected exclusions** mirror the O1/O2 protection rules
 *   (`rigidConsolidation.ts`, `lodVariant.ts`): caller-protected
 *   parts/groups, socket and rig-slot boundaries, skinned, keyed,
 *   recipe-owned, instance-linked and externally-addressed parts are
 *   preserved in the shared asset and reported, never consolidated or
 *   reduced away by this planner.
 *
 * The planner takes no writer. A budget failure or a cancellation
 * (`signal.aborted` / `shouldCancel()` probe) returns a non-ready plan
 * (`ok: false`, `readyToWrite: false`); {@link assertPrefabFamilyDeliveryReady}
 * is the gate before any write, so sources and previous outputs stay
 * intact by construction (`integrity.writesAttempted` is always false).
 * `propFragment.ts` captures are deliberately not embedded: that archive
 * strips clips/cameras by design, which would lose the clip identity D4
 * must keep — the manifest instead references the pinned source subtree.
 */

import { socketOf, type GroupRecord, type PartRecord, type ProjectDocument } from '../editor/document'
import { collectGroupPartIds } from '../editor/groupNodes'
import { validateClipCameraCuts } from './shotResolution'
import { isSafeFamilyId, isSafeDestination } from './familyDelivery'
import {
  canonicalCinematicJson,
  cinematicSourceFingerprint,
  CINEMATIC_DELIVERY_SCHEMA_VERSION,
  CINEMATIC_EXPORT_CONVENTIONS,
  CINEMATIC_SOURCE_CONVENTIONS,
} from './cinematicDeliveryManifest'
import { sha256HexSync } from './familyDelivery'
import type { LodDiagnostic, LodPlan } from '../editor/lodVariant'
import type { DecodedGlbSummary } from './rigidConsolidation'

export const PREFAB_FAMILY_SCHEMA_VERSION = 1
export const PREFAB_FAMILY_PLANNER_VERSION = 'prefab-family-delivery@1'

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/** Stable family asset id: `prefab:<familyId>` (D1 `<owner>:<id>` style). */
export function prefabFamilyAssetId(familyId: string): string {
  return `prefab:${familyId}`
}

/** Stable LOD variant id: `<familyId>:<lodId>` (D1 `${clipId}:${markerId}` style). */
export function prefabFamilyVariantId(familyId: string, lodId: string): string {
  return `${familyId}:${lodId}`
}

/** D4 source fingerprint is exactly the D1 pinned-source fingerprint. */
export function prefabFamilySourceFingerprint(document: ProjectDocument): string {
  return cinematicSourceFingerprint(document)
}

export interface PrefabFamilySpec {
  familyId: string
  /** Source root group or part id in the pinned document. */
  sourceRootId: string
  /** Extra instance roots (instance-link copies are discovered automatically). */
  instanceRootIds?: readonly string[]
  /** Explicit source node id -> instance node id maps, keyed by instance root id. */
  instanceNodeIds?: Readonly<Record<string, Readonly<Record<string, string>>>>
}

export interface PrefabLodVariantSpec {
  familyId: string
  lodId: string
  /** Ordering level; 0 is the source/highest detail, higher is cheaper. */
  level: number
  /** Projected variant document (e.g. a `planLodVariant` result document). */
  document?: ProjectDocument
  /** A full `LodPlan` whose document/diagnostics this variant carries. */
  lodPlan?: LodPlan
  /** Caller-measured decoded-GLB summary (authoritative measured counts). */
  decodedGlbSummary?: DecodedGlbSummary
  measuredTriangles?: number
  measuredPrimitives?: number
  estimatedTriangles?: number
  estimatedPrimitives?: number
}

export interface PrefabLodSelection {
  /** Per-instance selection wins over the family default. */
  instanceRootId?: string
  familyId?: string
  lodId: string
}

export interface PrefabShotSpec {
  shotId: string
  clipId?: string
  cameraId?: string
  startFrame?: number
  /** Exclusive end frame (half-open span, D1 convention). */
  endFrameExclusive?: number
  /** Instance roots visible/used in this shot; defaults to every instance. */
  instanceRootIds?: readonly string[]
  /** Families whose instances are all in this shot (union with instanceRootIds). */
  familyIds?: readonly string[]
}

export interface PrefabShotBudgets {
  maxEstimatedTrianglesPerShot?: number
  maxMeasuredTrianglesPerShot?: number
  maxEstimatedExportedPrimitivesPerShot?: number
  maxMeasuredExportedPrimitivesPerShot?: number
  maxEstimatedDrawCallsPerShot?: number
  maxMeasuredDrawCallsPerShot?: number
  maxTextureMemoryBytesPerShot?: number
  maxMeasuredTextureMemoryBytesPerShot?: number
}

export interface PrefabFamilyRequest {
  document: ProjectDocument
  families: readonly PrefabFamilySpec[]
  lodVariants?: readonly PrefabLodVariantSpec[]
  lodSelections?: readonly PrefabLodSelection[]
  shots?: readonly PrefabShotSpec[]
  /** Derive shots from a clip's camera cuts (`${clipId}:cut:<frame>` ids). */
  deriveShotsFromClipId?: string
  budgets?: PrefabShotBudgets
  protectedPartIds?: readonly string[]
  protectedGroupIds?: readonly string[]
  /** Host-measured runtime draw calls per shot id (never inferred here). */
  measuredDrawCallsPerShot?: Readonly<Record<string, number>>
  /** Host-measured texture memory bytes per texture id. */
  measuredTextureMemoryBytes?: Readonly<Record<string, number>>
  /** Caller-supplied rigid-consolidation exclusions (O1), merged into the report. */
  consolidationExclusions?: readonly { partId: string; reason: string; detail: string }[]
  /** Pin: mismatch against the computed source fingerprint blocks the plan. */
  sourceFingerprint?: string
  exporterVersion?: string
  adapterVersion?: string
  /** Previous output ids; echoed untouched in `integrity` on every outcome. */
  previousOutputIds?: readonly string[]
  /** Cancellation probe: AbortSignal-shaped, polled between planner steps. */
  signal?: { readonly aborted: boolean }
  /** Cancellation probe invoked at start, before each family and before shots. */
  shouldCancel?: () => boolean
}

export type PrefabProtectionReason =
  | 'caller-protected-part'
  | 'caller-protected-group'
  | 'socket-boundary'
  | 'rig-slot-boundary'
  | 'skinned'
  | 'keyed-part'
  | 'keyed-ancestor'
  | 'externally-addressed'
  | 'recipe-owned'
  | 'instance-linked'

export interface PrefabExclusion {
  partId: string
  familyId: string
  instanceRootId: string
  source: 'prefab-protection' | 'rigid-consolidation' | 'lod-variant'
  reason: string
  message: string
  disposition: 'preserved'
}

export interface PrefabIssue {
  code: string
  severity: 'error' | 'warning'
  message: string
  familyId?: string
  instanceRootId?: string
  partId?: string
  shotId?: string
  clipId?: string
  cameraId?: string
  lodId?: string
}

export interface PrefabLoss {
  kind: 'lod-unqualified' | 'texture-record-missing' | 'shots-derived-empty'
  familyId?: string
  message: string
}

export interface PrefabSocketBinding {
  sourceGroupId: string
  instanceGroupId: string
  name: string
  role: string
  spanM: number | null
  preserved: boolean
}

export interface PrefabClipBinding {
  clipId: string
  instanceNodeId: string
  /** Corresponding source-subtree node id, or null when the track has no source counterpart. */
  sourceNodeId: string | null
}

export interface PrefabNodeMapEntry {
  sourceNodeId: string
  instanceNodeId: string
  sourceKind: 'part' | 'group'
  name: string
  relativePath: string
}

export interface PrefabCounts {
  estimatedTriangles: number | null
  measuredTriangles: number | null
  estimatedPrimitives: number | null
  measuredPrimitives: number | null
}

export interface PrefabInstancePlan {
  instanceId: string
  familyId: string
  assetId: string
  rootId: string
  rootKind: 'group' | 'part'
  isSource: boolean
  nodeMap: PrefabNodeMapEntry[]
  lodId: string
  lodVariantId: string
  effectiveCounts: PrefabCounts
  socketBindings: PrefabSocketBinding[]
  clipBindings: PrefabClipBinding[]
  materialIds: string[]
  textureIds: string[]
}

export interface PrefabLodVariantPlan {
  lodId: string
  level: number
  variantId: string
  isSource: boolean
  qualified: boolean
  counts: PrefabCounts
  verification: {
    ok: boolean
    nodeIdentityOk: boolean
    socketIdentityOk: boolean
    clipIdentityOk: boolean
    materialIdentityOk: boolean
    instanceLinkOk: boolean
    targetBindingOk: boolean
    checks: string[]
  } | null
}

export interface PrefabFamilyPlan {
  familyId: string
  assetId: string
  sourceRootId: string
  rootKind: 'group' | 'part'
  name: string
  sharedAsset: {
    partIds: string[]
    groupIds: string[]
    estimatedTriangles: number
    measuredTriangles: number | null
    estimatedPrimitives: number
    measuredPrimitives: number | null
    materialIds: string[]
    textureIds: string[]
    textureMemoryEstimatedBytes: number
    texturesMeasuredBytes: number | null
    sockets: { groupId: string; name: string; role: string; spanM: number | null }[]
    clips: { clipId: string; trackNodeIds: string[] }[]
  }
  lodVariants: PrefabLodVariantPlan[]
  savings: {
    /** Triangles avoided by storing the shared asset once instead of per instance. */
    sharingSavingsEstimatedTriangles: number
    /** Estimated triangles saved by the selected LODs across instances. */
    lodSavingsEstimatedTriangles: number
    /** Texture bytes avoided by deduplicating textures across instances. */
    textureSharingSavingsEstimatedBytes: number
  }
}

export interface PrefabShotCounts {
  estimated: {
    trianglesByInstance: number | null
    trianglesUniqueAssets: number | null
    primitivesExportedUniqueAssets: number | null
    drawCalls: number | null
    textureMemoryBytes: number
  }
  measured: {
    trianglesByInstance: number | null
    trianglesUniqueAssets: number | null
    primitivesExportedUniqueAssets: number | null
    drawCalls: number | null
    textureMemoryBytes: number | null
  }
}

export interface PrefabBudgetResult {
  metric: string
  basis: 'estimated' | 'measured'
  limit: number
  value: number | null
  status: 'pass' | 'fail' | 'unmeasured'
  shotId: string
}

export interface PrefabShotPlan {
  shotId: string
  clipId: string | null
  cameraId: string | null
  startFrame: number | null
  endFrameExclusive: number | null
  instanceIds: string[]
  counts: PrefabShotCounts
  budgetResults: PrefabBudgetResult[]
}

export interface PrefabPlannedArtifact {
  artifactId: string
  kind: 'prefab-index' | 'prefab-manifest'
  destination: string
  familyId: string | null
}

export interface PrefabFamilyDeliveryPlan {
  schemaVersion: typeof PREFAB_FAMILY_SCHEMA_VERSION
  deliverySchemaVersion: typeof CINEMATIC_DELIVERY_SCHEMA_VERSION
  kind: 'prefab-family-delivery-plan'
  plannerVersion: string
  status: 'ready' | 'ready-with-losses' | 'blocked' | 'cancelled'
  ok: boolean
  readyToWrite: boolean
  header: {
    adapterVersion: string
    exporterVersion: string
    source: {
      documentId: string
      documentName: string
      documentVersion: number
      fingerprint: string
      pinnedFingerprint: string | null
      fingerprintMatches: boolean | null
    }
    conventions: {
      source: typeof CINEMATIC_SOURCE_CONVENTIONS
      export: typeof CINEMATIC_EXPORT_CONVENTIONS
    }
    engineBinaryGuessed: false
  }
  families: PrefabFamilyPlan[]
  instances: PrefabInstancePlan[]
  sharedMaterials: { materialId: string; name: string | null; familyIds: string[]; instanceIds: string[]; partIds: string[] }[]
  sharedTextures: { textureId: string; ownerPartId: string | null; width: number | null; height: number | null; estimatedMemoryBytes: number; measuredMemoryBytes: number | null; familyIds: string[] }[]
  shots: PrefabShotPlan[]
  worstCase: {
    estimatedTrianglesByInstance: { value: number; shotId: string } | null
    measuredTrianglesByInstance: { value: number; shotId: string } | null
    estimatedDrawCalls: { value: number; shotId: string } | null
    estimatedTextureMemoryBytes: { value: number; shotId: string } | null
    measuredTextureMemoryBytes: { value: number; shotId: string } | null
  }
  artifacts: PrefabPlannedArtifact[]
  exclusions: PrefabExclusion[]
  losses: PrefabLoss[]
  issues: PrefabIssue[]
  evidence: {
    planner: string
    sourceFingerprint: string
    planFingerprint: string
    playbackVerified: false
    notes: string[]
  }
  integrity: {
    writesAttempted: false
    sourcesMutated: false
    previousOutputsIntact: true
    previousOutputIds: string[]
    note: string
  }
}

export class PrefabFamilyDeliveryBlockedError extends Error {
  readonly issues: readonly PrefabIssue[]
  readonly codes: readonly string[]
  constructor(plan: PrefabFamilyDeliveryPlan) {
    const codes = [...new Set(plan.issues.filter((i) => i.severity === 'error').map((i) => i.code))]
    const first = plan.issues.find((i) => i.severity === 'error')?.message
    super(
      plan.status === 'cancelled'
        ? `Prefab family delivery cancelled before writes: ${first ?? 'cancelled'}`
        : `Prefab family delivery blocked before writes (${codes.length > 0 ? codes.join(', ') : plan.status})${first !== undefined ? ` — ${first}` : ''}`,
    )
    this.name = 'PrefabFamilyDeliveryBlockedError'
    this.issues = plan.issues
    this.codes = codes
  }
}

/** Gate to run before any write: blocked/cancelled plans throw, nothing is written. */
export function assertPrefabFamilyDeliveryReady(plan: PrefabFamilyDeliveryPlan): void {
  if (!plan.ok) throw new PrefabFamilyDeliveryBlockedError(plan)
}

/** Recompute a plan fingerprint (canonical plan minus `evidence.planFingerprint`). */
export function prefabFamilyPlanFingerprint(plan: PrefabFamilyDeliveryPlan): string {
  const clone = structuredClone(plan) as PrefabFamilyDeliveryPlan
  clone.evidence.planFingerprint = ''
  return sha256HexSync(new TextEncoder().encode(canonicalCinematicJson(clone)))
}

// ---------------------------------------------------------------------------
// Deterministic helpers
// ---------------------------------------------------------------------------

function estimatedTrianglesOf(parts: readonly PartRecord[]): number {
  return parts.reduce(
    (sum, part) => sum + part.mesh.faces.reduce((n, f) => n + Math.max(0, f.vertexIds.length - 2), 0),
    0,
  )
}

function appearanceKey(face: PartRecord['mesh']['faces'][number]): string {
  return [
    face.materialId ?? '',
    face.baseColor.join(','),
    face.textureId ?? '',
    face.slot ?? '',
    face.smoothShading === true ? '1' : '0',
    face.twoSided === true ? '1' : '0',
    face.unlit === true ? '1' : '0',
    face.alphaMode ?? '',
  ].join('|')
}

function estimatedPrimitivesOf(parts: readonly PartRecord[]): number {
  const keys = new Set<string>()
  for (const part of parts) for (const face of part.mesh.faces) keys.add(appearanceKey(face))
  return keys.size
}

function materialKeySet(part: PartRecord): Set<string> {
  const out = new Set<string>()
  for (const f of part.mesh.faces) {
    out.add(`${f.materialId ?? ''}:${f.baseColor.join(',')}:${f.textureId ?? ''}:${f.slot ?? ''}`)
  }
  return out
}

interface Subtree {
  groupIds: string[]
  partIds: string[]
  nodeIds: string[]
}

function ancestorGroups(document: ProjectDocument, node: PartRecord | GroupRecord): GroupRecord[] {
  const byId = new Map(document.groups.map((g) => [g.id, g] as const))
  const chain: GroupRecord[] = []
  const seen = new Set<string>()
  let parentId = node.parentGroupId
  while (parentId !== null && !seen.has(parentId)) {
    seen.add(parentId)
    const group = byId.get(parentId)
    if (group === undefined) break
    chain.push(group)
    parentId = group.parentGroupId
  }
  return chain
}

function subtreeOf(document: ProjectDocument, rootId: string): Subtree | null {
  const groupIds = new Set(document.groups.map((g) => g.id))
  const part = document.parts.find((p) => p.id === rootId)
  if (part !== undefined) return { groupIds: [], partIds: [part.id], nodeIds: [part.id] }
  if (!groupIds.has(rootId)) return null
  const groups = new Set<string>([rootId])
  let expanded = true
  while (expanded) {
    expanded = false
    for (const group of document.groups) {
      if (group.parentGroupId !== null && groups.has(group.parentGroupId) && !groups.has(group.id)) {
        groups.add(group.id)
        expanded = true
      }
    }
  }
  const partIds = collectGroupPartIds(document, rootId)
  return {
    groupIds: [...groups].sort(byString),
    partIds: [...partIds].sort(byString),
    nodeIds: [...groups, ...partIds].sort(byString),
  }
}

/** Root-inclusive name path of a node relative to `rootId` (root itself = its name). */
function relativePath(document: ProjectDocument, rootId: string, nodeId: string): string {
  const groupsById = new Map(document.groups.map((g) => [g.id, g] as const))
  const partsById = new Map(document.parts.map((p) => [p.id, p] as const))
  const find = (id: string) => partsById.get(id) ?? groupsById.get(id)
  const chain: string[] = []
  let current: string | null = nodeId
  const seen = new Set<string>()
  while (current !== null && !seen.has(current)) {
    seen.add(current)
    const node = find(current)
    if (node === undefined) break
    chain.unshift(node.name)
    if (current === rootId) break
    current = node.parentGroupId
  }
  return chain.join('/')
}

function occupancyMarker(extras: unknown): string | null {
  if (typeof extras !== 'object' || extras === null || Array.isArray(extras)) return null
  const raw = (extras as Record<string, unknown>).rigSlotOccupancy
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const slotId = (raw as Record<string, unknown>).slotId
  return typeof slotId === 'string' && slotId !== '' ? slotId : 'rigSlotOccupancy'
}

const RECIPE_REF_KEYS = new Set(['partId', 'hullPartId', 'sourceGroupId', 'mountGroupId', 'surfacePartId', 'copyRootId', 'nodeId', 'sourceId'])

interface ProtectionContext {
  protectedPartIds: ReadonlySet<string>
  protectedGroupIds: ReadonlySet<string>
  keyedNodeIds: ReadonlySet<string>
  skinnedPartIds: ReadonlySet<string>
  externalPart: ReadonlyMap<string, { reason: PrefabProtectionReason; message: string }>
  externalGroup: ReadonlyMap<string, { reason: PrefabProtectionReason; message: string }>
}

function buildProtectionContext(document: ProjectDocument, request: PrefabFamilyRequest): ProtectionContext {
  const partIds = new Set(document.parts.map((p) => p.id))
  const groupIds = new Set(document.groups.map((g) => g.id))
  const externalPart = new Map<string, { reason: PrefabProtectionReason; message: string }>()
  const externalGroup = new Map<string, { reason: PrefabProtectionReason; message: string }>()
  const protect = (nodeId: string, reason: PrefabProtectionReason, message: string) => {
    if (partIds.has(nodeId)) {
      if (!externalPart.has(nodeId)) externalPart.set(nodeId, { reason, message })
    } else if (groupIds.has(nodeId)) {
      if (!externalGroup.has(nodeId)) externalGroup.set(nodeId, { reason, message })
    }
  }
  for (const camera of document.cameras ?? []) {
    const b = camera.binding
    if (b === undefined) continue
    for (const ref of [b.attachment, b.aim]) {
      if (ref !== undefined) protect(ref.nodeId, 'externally-addressed', `node "${ref.nodeId}" is referenced by camera "${camera.id}" binding; externally addressed, preserved`)
    }
  }
  for (const link of document.instanceLinks ?? []) {
    protect(link.sourceGroupId, 'instance-linked', `group "${link.sourceGroupId}" is an instance-link source root; preserved`)
    protect(link.copyRootId, 'instance-linked', `group "${link.copyRootId}" is an instance-link copy root; preserved`)
    for (const [sourceId, copyId] of Object.entries(link.nodeIds)) {
      protect(sourceId, 'instance-linked', `node "${sourceId}" is an instance-link source id; preserved`)
      protect(copyId, 'instance-linked', `node "${copyId}" is an instance-link copy target; preserved`)
    }
    for (const partId of Object.keys(link.paintOverrides ?? {})) {
      protect(partId, 'instance-linked', `part "${partId}" carries instance-link paint overrides; preserved`)
    }
  }
  const collect = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) collect(entry)
      return
    }
    if (typeof value !== 'object' || value === null) return
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (RECIPE_REF_KEYS.has(key) && typeof entry === 'string' && entry !== '') {
        protect(entry, 'recipe-owned', `node "${entry}" is referenced by a recipe (${key}); recipe-owned, preserved`)
      } else {
        collect(entry)
      }
    }
  }
  for (const recipe of document.recipes ?? []) collect(recipe)
  for (const control of document.sharedRig?.controls ?? []) {
    protect(control.groupId, 'externally-addressed', `group "${control.groupId}" is a registered shared-rig control; preserved`)
  }
  const keyedNodeIds = new Set<string>()
  for (const clip of document.clips ?? []) {
    for (const track of clip.tracks) if (track.keys.length > 0) keyedNodeIds.add(track.nodeId)
  }
  return {
    protectedPartIds: new Set(request.protectedPartIds ?? []),
    protectedGroupIds: new Set(request.protectedGroupIds ?? []),
    keyedNodeIds,
    skinnedPartIds: new Set((document.skins ?? []).map((s) => s.partId)),
    externalPart,
    externalGroup,
  }
}

function assessPart(
  document: ProjectDocument,
  part: PartRecord,
  ctx: ProtectionContext,
): { reason: PrefabProtectionReason; message: string } | null {
  if (ctx.protectedPartIds.has(part.id)) {
    return { reason: 'caller-protected-part', message: `part "${part.id}" is caller-protected; preserved unchanged in the shared asset` }
  }
  const ancestors = ancestorGroups(document, part)
  const protectedGroup = ancestors.find((g) => ctx.protectedGroupIds.has(g.id))
  if (protectedGroup !== undefined) {
    return { reason: 'caller-protected-group', message: `part "${part.id}" sits under protected group "${protectedGroup.id}"; preserved unchanged` }
  }
  const socketGroup = ancestors.find((g) => socketOf(g) !== null)
  if (socketGroup !== undefined) {
    return { reason: 'socket-boundary', message: `part "${part.id}" sits under socket group "${socketGroup.id}"; socket boundary preserved unchanged` }
  }
  const selfOccupancy = occupancyMarker(part.extras)
  if (selfOccupancy !== null) {
    return { reason: 'rig-slot-boundary', message: `part "${part.id}" carries rigSlotOccupancy "${selfOccupancy}"; module boundary preserved unchanged` }
  }
  const boundaryAncestor = ancestors.find((g) => occupancyMarker(g.extras) !== null)
  if (boundaryAncestor !== undefined) {
    return { reason: 'rig-slot-boundary', message: `part "${part.id}" sits under rig slot boundary group "${boundaryAncestor.id}"; preserved unchanged` }
  }
  const external = ctx.externalPart.get(part.id)
  if (external !== undefined) return external
  const externalAncestor = ancestors.find((g) => ctx.externalGroup.has(g.id))
  if (externalAncestor !== undefined) {
    const hit = ctx.externalGroup.get(externalAncestor.id)!
    return { reason: hit.reason, message: `${hit.message} (ancestor "${externalAncestor.id}")` }
  }
  if (ctx.keyedNodeIds.has(part.id)) {
    return { reason: 'keyed-part', message: `part "${part.id}" has animation keys; preserved unchanged` }
  }
  const keyedAncestor = ancestors.find((g) => ctx.keyedNodeIds.has(g.id))
  if (keyedAncestor !== undefined) {
    return { reason: 'keyed-ancestor', message: `part "${part.id}" sits under keyed group "${keyedAncestor.id}"; preserved unchanged` }
  }
  if (ctx.skinnedPartIds.has(part.id)) {
    return { reason: 'skinned', message: `part "${part.id}" is referenced by a skin record; preserved unchanged` }
  }
  if (part.extras !== undefined) {
    return { reason: 'externally-addressed', message: `part "${part.id}" carries node extras (externally addressed state); preserved unchanged` }
  }
  return null
}

function verifyLodDocument(
  source: ProjectDocument,
  variant: ProjectDocument,
): PrefabLodVariantPlan['verification'] {
  const checks: string[] = []
  const vGroups = new Map(variant.groups.map((g) => [g.id, g] as const))
  const vParts = new Map(variant.parts.map((p) => [p.id, p] as const))
  let nodeIdentityOk = true
  // A variant document is a whole-document projection (lodVariant output):
  // every source node — family nodes and instance copies alike — must
  // survive with the same parent, or instance/clip targets would dangle.
  for (const s of source.groups) {
    const v = vGroups.get(s.id)
    if (v === undefined || v.parentGroupId !== s.parentGroupId) nodeIdentityOk = false
  }
  for (const s of source.parts) {
    const v = vParts.get(s.id)
    if (v === undefined || v.parentGroupId !== s.parentGroupId) nodeIdentityOk = false
  }
  if (!nodeIdentityOk) checks.push('node identity/parents changed')

  let socketIdentityOk = true
  // All source groups, instance copies included: a swapped socket role on a
  // copy must break the variant even though the source subtree is intact.
  for (const s of source.groups) {
    const v = vGroups.get(s.id)
    if (v === undefined) { socketIdentityOk = false; continue }
    if (JSON.stringify(socketOf(s)) !== JSON.stringify(socketOf(v))) socketIdentityOk = false
  }
  if (!socketIdentityOk) checks.push('socket contract changed')

  const clipShape = (doc: ProjectDocument) =>
    doc.clips.map((c) => ({ id: c.id, endFrame: c.endFrame, tracks: [...c.tracks.map((t) => t.nodeId)].sort(byString) }))
  const clipIdentityOk = JSON.stringify(clipShape(source)) === JSON.stringify(clipShape(variant))
  if (!clipIdentityOk) checks.push('clip track targets changed')

  let materialIdentityOk = true
  // All source parts, instance copies included (see socket check above).
  for (const s of source.parts) {
    const v = vParts.get(s.id)
    if (v === undefined) { materialIdentityOk = false; continue }
    const a = [...materialKeySet(s)].sort(byString)
    const b = [...materialKeySet(v)].sort(byString)
    if (JSON.stringify(a) !== JSON.stringify(b)) materialIdentityOk = false
  }
  if (!materialIdentityOk) checks.push('per-part material keys changed')

  const instanceLinkOk = JSON.stringify(source.instanceLinks ?? []) === JSON.stringify(variant.instanceLinks ?? [])
  if (!instanceLinkOk) checks.push('instance links changed')

  const vNodeIds = new Set([...variant.groups.map((g) => g.id), ...variant.parts.map((p) => p.id)])
  const normRef = (ref: { nodeId: string; offset: { x: number; y: number; z: number }; space: string } | undefined) =>
    ref === undefined ? null : { nodeId: ref.nodeId, offset: { x: ref.offset.x, y: ref.offset.y, z: ref.offset.z }, space: ref.space }
  const normBinding = (camera: NonNullable<ProjectDocument['cameras']>[number]) =>
    camera.binding === undefined
      ? null
      : {
          attachment: normRef(camera.binding.attachment),
          aim: normRef(camera.binding.aim),
          rotationOffset: camera.binding.rotationOffset === undefined ? null : { x: camera.binding.rotationOffset.x, y: camera.binding.rotationOffset.y, z: camera.binding.rotationOffset.z, w: camera.binding.rotationOffset.w },
          rollDegrees: camera.binding.rollDegrees ?? null,
        }
  // Semantic source-vs-variant comparison: merely pointing at an existing
  // node is not enough — a rebind to a different existing node still breaks
  // the target contract the shot was authored against.
  let targetBindingOk = true
  const variantCameras = new Map((variant.cameras ?? []).map((c) => [c.id, c] as const))
  if ((variant.cameras ?? []).length !== (source.cameras ?? []).length) targetBindingOk = false
  for (const camera of source.cameras ?? []) {
    const v = variantCameras.get(camera.id)
    if (v === undefined) { targetBindingOk = false; continue }
    if (JSON.stringify(normBinding(camera)) !== JSON.stringify(normBinding(v))) targetBindingOk = false
    const b = v.binding
    if (b !== undefined) {
      for (const ref of [b.attachment, b.aim]) {
        if (ref !== undefined && !vNodeIds.has(ref.nodeId)) targetBindingOk = false
      }
    }
  }
  if (!targetBindingOk) checks.push('camera binding changed or target missing in variant')

  const ok = nodeIdentityOk && socketIdentityOk && clipIdentityOk && materialIdentityOk && instanceLinkOk && targetBindingOk
  return { ok, nodeIdentityOk, socketIdentityOk, clipIdentityOk, materialIdentityOk, instanceLinkOk, targetBindingOk, checks }
}

// ---------------------------------------------------------------------------
// Planner
// ---------------------------------------------------------------------------

export function planPrefabFamilyDelivery(request: PrefabFamilyRequest): PrefabFamilyDeliveryPlan {
  if (request === null || typeof request !== 'object' || request.document === undefined || request.families === undefined) {
    throw new TypeError('planPrefabFamilyDelivery requires { document, families }')
  }
  const { document } = request
  const issues: PrefabIssue[] = []
  const losses: PrefabLoss[] = []
  const exclusions: PrefabExclusion[] = []
  const issue = (code: string, severity: 'error' | 'warning', message: string, extra: Partial<PrefabIssue> = {}) => {
    issues.push({ code, severity, message, ...extra })
  }
  let cancelled = false
  const checkCancelled = (): boolean => {
    if (cancelled) return true
    if (request.signal?.aborted === true || request.shouldCancel?.() === true) {
      cancelled = true
      return true
    }
    return false
  }

  // Pinned source (D1 fingerprint convention).
  const fingerprint = cinematicSourceFingerprint(document)
  const pinned = request.sourceFingerprint ?? null
  const fingerprintMatches = pinned === null ? null : pinned === fingerprint
  if (fingerprintMatches === false) {
    issue('source-fingerprint-mismatch', 'error', `pinned source fingerprint ${pinned} does not match current source ${fingerprint}; re-plan against the pinned source`)
  }

  const nodeIdSet = new Set<string>()
  for (const node of [...document.groups, ...document.parts]) {
    if (nodeIdSet.has(node.id)) issue('duplicate-node-id', 'error', `duplicate node id "${node.id}" in source; stable instance mapping is ambiguous`, { partId: node.id })
    nodeIdSet.add(node.id)
  }
  const clipIdSet = new Set<string>()
  for (const clip of document.clips) {
    if (clipIdSet.has(clip.id)) issue('duplicate-clip-id', 'error', `duplicate clip id "${clip.id}" in source`, { clipId: clip.id })
    clipIdSet.add(clip.id)
  }

  if (request.families.length === 0) {
    issue('no-families', 'error', 'at least one prefab family is required')
  }
  checkCancelled()

  const groupsById = new Map(document.groups.map((g) => [g.id, g] as const))
  const partsById = new Map(document.parts.map((p) => [p.id, p] as const))
  const materialsById = new Map((document.materials ?? []).map((m) => [m.id, m] as const))
  const texturesById = new Map((document.textures ?? []).map((t) => [t.id, t] as const))
  const protectionCtx = buildProtectionContext(document, request)
  const consolidationByPart = new Map<string, { reason: string; detail: string }[]>()
  for (const entry of request.consolidationExclusions ?? []) {
    consolidationByPart.set(entry.partId, [...(consolidationByPart.get(entry.partId) ?? []), entry])
  }
  const reportedDanglingMaterials = new Set<string>()
  const reportedMissingTextures = new Set<string>()

  const textureMemoryEstimated = (textureId: string): number => {
    const texture = texturesById.get(textureId)
    if (texture === undefined) {
      if (!reportedMissingTextures.has(textureId)) {
        reportedMissingTextures.add(textureId)
        losses.push({ kind: 'texture-record-missing', message: `texture "${textureId}" is referenced by faces but has no texture record; estimated memory counts 0 bytes for it` })
        issue('missing-texture-record', 'warning', `texture "${textureId}" has no record in the pinned document`)
      }
      return 0
    }
    return texture.width * texture.height * 4
  }

  const families: PrefabFamilyPlan[] = []
  const instances: PrefabInstancePlan[] = []
  const instanceByRoot = new Map<string, PrefabInstancePlan>()
  const familyById = new Map<string, PrefabFamilyPlan>()
  const seenFamilyIds = new Set<string>()
  const lodVariantPlansByFamily = new Map<string, PrefabLodVariantPlan[]>()

  for (const spec of [...request.families].sort((a, b) => byString(a.familyId, b.familyId))) {
    if (checkCancelled()) break
    const destination = `prefabs/${spec.familyId}.json`
    if (!isSafeFamilyId(spec.familyId)) {
      issue('unsafe-family-id', 'error', `unsafe familyId "${spec.familyId}"`, { familyId: spec.familyId })
    }
    if (!isSafeDestination(destination)) {
      issue('unsafe-destination', 'error', `unsafe manifest destination "${destination}"`, { familyId: spec.familyId })
    }
    if (spec.familyId === 'prefab-families') {
      issue('duplicate-destination', 'error', `familyId "prefab-families" is reserved: its manifest destination ${destination} collides with the prefab index destination`, { familyId: spec.familyId })
    }
    if (seenFamilyIds.has(spec.familyId)) {
      issue('duplicate-family-id', 'error', `duplicate familyId "${spec.familyId}"`, { familyId: spec.familyId })
      continue
    }
    seenFamilyIds.add(spec.familyId)

    const sourceSubtree = subtreeOf(document, spec.sourceRootId)
    if (sourceSubtree === null) {
      issue('unknown-source-root', 'error', `family "${spec.familyId}" source root "${spec.sourceRootId}" is not a group or part in the pinned document`, { familyId: spec.familyId, instanceRootId: spec.sourceRootId })
      continue
    }
    const rootNode = partsById.get(spec.sourceRootId) ?? groupsById.get(spec.sourceRootId)!
    const rootKind: 'group' | 'part' = partsById.has(spec.sourceRootId) ? 'part' : 'group'
    const sourceParts = sourceSubtree.partIds.map((id) => partsById.get(id)!).filter((p) => p !== undefined)
    const sourceGroups = sourceSubtree.groupIds.map((id) => groupsById.get(id)!).filter((g) => g !== undefined)
    if (sourceParts.length === 0) {
      issue('empty-family', 'error', `family "${spec.familyId}" source root "${spec.sourceRootId}" contains no parts to package`, { familyId: spec.familyId, instanceRootId: spec.sourceRootId })
      continue
    }

    const sourceEstimatedTriangles = estimatedTrianglesOf(sourceParts)
    const sourceEstimatedPrimitives = estimatedPrimitivesOf(sourceParts)
    const sourceMaterialIds = [...new Set(sourceParts.flatMap((p) => p.mesh.faces.map((f) => f.materialId ?? null).filter((id): id is string => id !== null)))].sort(byString)
    for (const materialId of sourceMaterialIds) {
      if (!materialsById.has(materialId) && !reportedDanglingMaterials.has(materialId)) {
        reportedDanglingMaterials.add(materialId)
        issue('dangling-material', 'warning', `material "${materialId}" is assigned by face but has no material record; it behaves as unassigned (document parity)`, { familyId: spec.familyId })
      }
    }
    const sourceTextureIds = [...new Set(sourceParts.flatMap((p) => p.mesh.faces.map((f) => f.textureId ?? null).filter((id): id is string => id !== null)))].sort(byString)
    const sourceTextureMemory = sourceTextureIds.reduce((sum, id) => sum + textureMemoryEstimated(id), 0)
    const sourceSockets = sourceGroups
      .map((g) => ({ group: g, socket: socketOf(g) }))
      .filter((entry): entry is { group: GroupRecord; socket: NonNullable<ReturnType<typeof socketOf>> } => entry.socket !== null)
      .map((entry) => ({ groupId: entry.group.id, name: entry.socket.name, role: entry.socket.role, spanM: entry.socket.spanM ?? null }))
      .sort((a, b) => byString(a.groupId, b.groupId))
    const sourceSubtreeSet = new Set(sourceSubtree.nodeIds)
    const sourceClips = document.clips
      .map((clip) => ({
        clipId: clip.id,
        trackNodeIds: clip.tracks.map((t) => t.nodeId).filter((id) => sourceSubtreeSet.has(id)).sort(byString),
      }))
      .filter((entry) => entry.trackNodeIds.length > 0)
      .sort((a, b) => byString(a.clipId, b.clipId))

    // ---- Instance roots: source, discovered links, explicit roots ----
    const discoveredRoots: string[] = []
    for (const link of [...(document.instanceLinks ?? [])].sort((a, b) => byString(a.copyRootId, b.copyRootId))) {
      if (link.sourceGroupId === spec.sourceRootId) discoveredRoots.push(link.copyRootId)
    }
    const instanceRootIds: string[] = []
    const seenRoots = new Set<string>()
    for (const rootId of [spec.sourceRootId, ...discoveredRoots, ...[...(spec.instanceRootIds ?? [])].sort(byString)]) {
      if (!seenRoots.has(rootId)) {
        seenRoots.add(rootId)
        instanceRootIds.push(rootId)
      }
    }

    interface PendingInstance {
      rootId: string
      isSource: boolean
      nodeMap: PrefabNodeMapEntry[]
      reverseMap: Map<string, string>
    }
    const pending: PendingInstance[] = []
    for (const rootId of instanceRootIds) {
      const instanceSubtree = subtreeOf(document, rootId)
      if (instanceSubtree === null) {
        issue('unknown-instance-root', 'error', `family "${spec.familyId}" instance root "${rootId}" is not a group or part in the pinned document`, { familyId: spec.familyId, instanceRootId: rootId })
        continue
      }
      if (instanceByRoot.has(rootId)) {
        issue('duplicate-instance-root', 'error', `instance root "${rootId}" is claimed by more than one family`, { familyId: spec.familyId, instanceRootId: rootId })
        continue
      }
      const isSource = rootId === spec.sourceRootId
      const mapping = new Map<string, string>()
      if (isSource) {
        for (const id of sourceSubtree.nodeIds) mapping.set(id, id)
      } else {
        // Relative-name-path matches (unique paths only).
        const sourcePaths = new Map<string, string>()
        let ambiguous = false
        for (const id of sourceSubtree.nodeIds) {
          const path = relativePath(document, spec.sourceRootId, id)
          if (sourcePaths.has(path)) ambiguous = true
          sourcePaths.set(path, id)
        }
        if (!ambiguous) {
          for (const id of instanceSubtree.nodeIds) {
            const path = relativePath(document, rootId, id)
            const sourceId = sourcePaths.get(path)
            if (sourceId !== undefined) mapping.set(sourceId, id)
          }
        } else {
          issue('ambiguous-name-path', 'warning', `family "${spec.familyId}" source subtree reuses relative name paths; name-path instance matching is unavailable for "${rootId}"`, { familyId: spec.familyId, instanceRootId: rootId })
        }
        // Instance-link correspondence overlays name-path matches.
        const link = (document.instanceLinks ?? []).find((l) => l.sourceGroupId === spec.sourceRootId && l.copyRootId === rootId)
        if (link !== undefined) {
          mapping.set(spec.sourceRootId, rootId)
          for (const [sourceId, copyId] of Object.entries(link.nodeIds)) mapping.set(sourceId, copyId)
        }
        // Explicit caller correspondence wins.
        const explicit = spec.instanceNodeIds?.[rootId]
        if (explicit !== undefined) {
          mapping.set(spec.sourceRootId, rootId)
          for (const [sourceId, instanceId] of Object.entries(explicit)) mapping.set(sourceId, instanceId)
        }
        const missing = sourceSubtree.nodeIds.filter((id) => !mapping.has(id))
        if (missing.length > 0) {
          issue('instance-node-unmapped', 'error', `instance "${rootId}" of family "${spec.familyId}" has no counterpart for source node(s) ${missing.join(', ')}`, { familyId: spec.familyId, instanceRootId: rootId })
        }
        const targets = [...mapping.values()]
        if (new Set(targets).size !== targets.length) {
          issue('instance-node-collision', 'error', `instance "${rootId}" maps two source nodes to the same instance node`, { familyId: spec.familyId, instanceRootId: rootId })
        }
        for (const target of targets) {
          if (!nodeIdSet.has(target)) {
            issue('instance-node-unknown', 'error', `instance "${rootId}" maps to unknown node "${target}"`, { familyId: spec.familyId, instanceRootId: rootId })
          }
        }
        // Reverse correspondence: every node inside the instance subtree must
        // be a mapping target. An extra copy node would otherwise be silently
        // omitted from the shared-asset counts while the plan stayed ready.
        const targetSet = new Set(targets)
        const extraNodes = instanceSubtree.nodeIds.filter((id) => !targetSet.has(id))
        if (extraNodes.length > 0) {
          issue('instance-node-unmapped', 'error', `instance "${rootId}" of family "${spec.familyId}" contains node(s) ${extraNodes.join(', ')} with no source counterpart; shared-asset counts would silently omit them`, { familyId: spec.familyId, instanceRootId: rootId })
        }
      }
      const nodeMap: PrefabNodeMapEntry[] = [...mapping.entries()]
        .filter(([sourceId]) => sourceSubtreeSet.has(sourceId))
        .sort(([a], [b]) => byString(a, b))
        .map(([sourceId, instanceNodeId]) => ({
          sourceNodeId: sourceId,
          instanceNodeId,
          sourceKind: partsById.has(sourceId) ? ('part' as const) : ('group' as const),
          name: (partsById.get(sourceId) ?? groupsById.get(sourceId))?.name ?? sourceId,
          relativePath: relativePath(document, spec.sourceRootId, sourceId),
        }))
      const reverseMap = new Map(nodeMap.map((e) => [e.instanceNodeId, e.sourceNodeId] as const))
      pending.push({ rootId, isSource, nodeMap, reverseMap })

      // Protected exclusions for this instance's parts (preserved, reported).
      const instancePartIds = instanceSubtree.partIds
      for (const partId of [...instancePartIds].sort(byString)) {
        const part = partsById.get(partId)
        if (part === undefined) continue
        const hit = assessPart(document, part, protectionCtx)
        if (hit !== null) {
          exclusions.push({
            partId,
            familyId: spec.familyId,
            instanceRootId: rootId,
            source: 'prefab-protection',
            reason: hit.reason,
            message: hit.message,
            disposition: 'preserved',
          })
        }
        for (const entry of consolidationByPart.get(partId) ?? []) {
          exclusions.push({
            partId,
            familyId: spec.familyId,
            instanceRootId: rootId,
            source: 'rigid-consolidation',
            reason: entry.reason,
            message: entry.detail,
            disposition: 'preserved',
          })
        }
      }
    }

    // ---- LOD variants ----
    const variantSpecs = (request.lodVariants ?? []).filter((v) => v.familyId === spec.familyId)
    const variantPlans: PrefabLodVariantPlan[] = []
    const seenLodIds = new Set<string>()
    const addVariantPlan = (plan: PrefabLodVariantPlan) => {
      if (seenLodIds.has(plan.lodId)) {
        issue('duplicate-lod-id', 'error', `family "${spec.familyId}" repeats LOD id "${plan.lodId}"`, { familyId: spec.familyId, lodId: plan.lodId })
        return
      }
      seenLodIds.add(plan.lodId)
      variantPlans.push(plan)
    }
    const buildVariant = (variantSpec: PrefabLodVariantSpec | null): PrefabLodVariantPlan => {
      const lodId = variantSpec?.lodId ?? 'lod0'
      const level = variantSpec?.level ?? 0
      const lodDocument = variantSpec?.document ?? variantSpec?.lodPlan?.document
      const isSource = level === 0
      let estimatedTriangles: number | null
      let estimatedPrimitives: number | null
      let verification: PrefabLodVariantPlan['verification'] = null
      if (lodDocument !== undefined) {
        verification = verifyLodDocument(document, lodDocument)
        const lodParts = sourceSubtree.partIds.map((id) => lodDocument.parts.find((p) => p.id === id)).filter((p): p is PartRecord => p !== undefined)
        estimatedTriangles = estimatedTrianglesOf(lodParts)
        estimatedPrimitives = estimatedPrimitivesOf(lodParts)
        if (verification !== null && !verification.ok) {
          issue('lod-breaks-targets', 'error', `LOD variant "${prefabFamilyVariantId(spec.familyId, lodId)}" breaks target bindings: ${verification.checks.join('; ')}`, { familyId: spec.familyId, lodId })
        }
        if (variantSpec?.lodPlan !== undefined && !variantSpec.lodPlan.ok) {
          const diag = variantSpec.lodPlan.diagnostics[0]?.message
          issue('lod-plan-not-ok', 'warning', `LOD plan for variant "${prefabFamilyVariantId(spec.familyId, lodId)}" reports ok:false${diag !== undefined ? ` (${diag})` : ''}; variant document was still verified against targets`, { familyId: spec.familyId, lodId })
        }
      } else if (isSource) {
        estimatedTriangles = variantSpec?.estimatedTriangles ?? sourceEstimatedTriangles
        estimatedPrimitives = variantSpec?.estimatedPrimitives ?? sourceEstimatedPrimitives
      } else {
        estimatedTriangles = variantSpec?.estimatedTriangles ?? null
        estimatedPrimitives = variantSpec?.estimatedPrimitives ?? null
      }
      const measuredTriangles = variantSpec?.decodedGlbSummary?.triangles ?? variantSpec?.measuredTriangles ?? null
      const measuredPrimitives = variantSpec?.decodedGlbSummary?.primitives ?? variantSpec?.measuredPrimitives ?? null
      // A supplied document must verify clean: estimated/measured counts
      // derived from a target-breaking document never qualify the variant.
      const qualified = lodDocument !== undefined
        ? verification !== null && verification.ok
        : estimatedTriangles !== null || measuredTriangles !== null
      if (!qualified) {
        losses.push({ kind: 'lod-unqualified', familyId: spec.familyId, message: `LOD variant "${prefabFamilyVariantId(spec.familyId, lodId)}" has no verified document and no measured/estimated counts; excluded from selection` })
      }
      // Merge lodVariant diagnostics for family parts as exclusions.
      const diagnostics: readonly LodDiagnostic[] = variantSpec?.lodPlan?.diagnostics ?? []
      for (const diagnostic of diagnostics) {
        if (diagnostic.partId !== undefined && sourceSubtree.partIds.includes(diagnostic.partId)) {
          exclusions.push({
            partId: diagnostic.partId,
            familyId: spec.familyId,
            instanceRootId: spec.sourceRootId,
            source: 'lod-variant',
            reason: diagnostic.code,
            message: diagnostic.message,
            disposition: 'preserved',
          })
        }
      }
      return {
        lodId,
        level,
        variantId: prefabFamilyVariantId(spec.familyId, lodId),
        isSource,
        qualified,
        counts: { estimatedTriangles, measuredTriangles, estimatedPrimitives, measuredPrimitives },
        verification,
      }
    }
    const hasCallerLod0 = variantSpecs.some((v) => v.lodId === 'lod0')
    for (const variantSpec of [...variantSpecs].sort((a, b) => a.level - b.level || byString(a.lodId, b.lodId))) {
      if (!isSafeFamilyId(variantSpec.lodId)) {
        issue('unsafe-lod-id', 'error', `unsafe LOD id "${variantSpec.lodId}" in family "${spec.familyId}"`, { familyId: spec.familyId, lodId: variantSpec.lodId })
      }
      if (!Number.isSafeInteger(variantSpec.level) || variantSpec.level < 0) {
        issue('invalid-lod-level', 'error', `LOD variant "${variantSpec.lodId}" in family "${spec.familyId}" has invalid level ${variantSpec.level}`, { familyId: spec.familyId, lodId: variantSpec.lodId })
      }
      addVariantPlan(buildVariant(variantSpec))
    }
    if (!hasCallerLod0) addVariantPlan(buildVariant(null))
    variantPlans.sort((a, b) => a.level - b.level || byString(a.lodId, b.lodId))
    lodVariantPlansByFamily.set(spec.familyId, variantPlans)

    const resolveLodId = (instanceRootId: string): string => {
      const selections = request.lodSelections ?? []
      const perInstance = selections.find((s) => s.instanceRootId === instanceRootId && (s.familyId === undefined || s.familyId === spec.familyId))
      const perFamily = selections.find((s) => s.instanceRootId === undefined && s.familyId === spec.familyId)
      const chosen = perInstance?.lodId ?? perFamily?.lodId
      if (chosen !== undefined) {
        const found = variantPlans.find((v) => v.lodId === chosen)
        if (found === undefined) {
          issue('unknown-lod-selection', 'error', `selection names unknown LOD "${chosen}" for family "${spec.familyId}" instance "${instanceRootId}"`, { familyId: spec.familyId, instanceRootId, lodId: chosen })
          return 'lod0'
        }
        if (!found.qualified) {
          issue('lod-unqualified-selected', 'error', `selection picks unqualified LOD "${chosen}" for family "${spec.familyId}" instance "${instanceRootId}"; it is excluded and cannot be swapped in`, { familyId: spec.familyId, instanceRootId, lodId: chosen })
        }
        return chosen
      }
      const lod0 = variantPlans.find((v) => v.lodId === 'lod0')
      if (lod0 !== undefined) return 'lod0'
      const first = variantPlans.find((v) => v.qualified)
      return first?.lodId ?? 'lod0'
    }

    // ---- Instances ----
    let lodSavings = 0
    for (const entry of pending) {
      const lodId = resolveLodId(entry.rootId)
      const variant = variantPlans.find((v) => v.lodId === lodId) ?? variantPlans[0]
      const instancePartIds = subtreeOf(document, entry.rootId)?.partIds ?? []
      const instanceParts = instancePartIds.map((id) => partsById.get(id)!).filter((p) => p !== undefined)
      const materialIds = [...new Set(instanceParts.flatMap((p) => p.mesh.faces.map((f) => f.materialId ?? null).filter((id): id is string => id !== null)))].sort(byString)
      const textureIds = [...new Set(instanceParts.flatMap((p) => p.mesh.faces.map((f) => f.textureId ?? null).filter((id): id is string => id !== null)))].sort(byString)

      const socketBindings: PrefabSocketBinding[] = sourceSockets.map((socket) => {
        const instanceGroupId = entry.nodeMap.find((m) => m.sourceNodeId === socket.groupId)?.instanceNodeId ?? socket.groupId
        const instanceGroup = groupsById.get(instanceGroupId)
        const instanceSocket = instanceGroup !== undefined ? socketOf(instanceGroup) : null
        const preserved =
          instanceSocket !== null &&
          instanceSocket.name === socket.name &&
          instanceSocket.role === socket.role &&
          (instanceSocket.spanM ?? null) === socket.spanM
        if (!preserved) {
          issue('socket-identity-mismatch', 'error', `instance "${entry.rootId}" socket "${socket.name}" (source group "${socket.groupId}") does not preserve name/role/span at "${instanceGroupId}"`, { familyId: spec.familyId, instanceRootId: entry.rootId })
        }
        return {
          sourceGroupId: socket.groupId,
          instanceGroupId,
          name: socket.name,
          role: socket.role,
          spanM: socket.spanM,
          preserved,
        }
      })

      const instanceNodeSet = new Set(subtreeOf(document, entry.rootId)?.nodeIds ?? [entry.rootId])
      const clipBindings: PrefabClipBinding[] = []
      for (const clip of [...document.clips].sort((a, b) => byString(a.id, b.id))) {
        for (const track of clip.tracks) {
          if (!instanceNodeSet.has(track.nodeId)) continue
          clipBindings.push({
            clipId: clip.id,
            instanceNodeId: track.nodeId,
            sourceNodeId: entry.nodeMap.find((m) => m.instanceNodeId === track.nodeId)?.sourceNodeId ?? null,
          })
        }
      }
      clipBindings.sort((a, b) => byString(a.clipId, b.clipId) || byString(a.instanceNodeId, b.instanceNodeId))

      const effectiveCounts: PrefabCounts = variant !== undefined
        ? { ...variant.counts }
        : { estimatedTriangles: sourceEstimatedTriangles, measuredTriangles: null, estimatedPrimitives: sourceEstimatedPrimitives, measuredPrimitives: null }
      if (effectiveCounts.estimatedTriangles !== null) {
        lodSavings += sourceEstimatedTriangles - effectiveCounts.estimatedTriangles
      }

      const instancePlan: PrefabInstancePlan = {
        instanceId: entry.rootId,
        familyId: spec.familyId,
        assetId: prefabFamilyAssetId(spec.familyId),
        rootId: entry.rootId,
        rootKind: entry.rootId === spec.sourceRootId ? rootKind : (partsById.has(entry.rootId) ? 'part' : 'group'),
        isSource: entry.isSource,
        nodeMap: entry.nodeMap,
        lodId: variant?.lodId ?? lodId,
        lodVariantId: variant?.variantId ?? prefabFamilyVariantId(spec.familyId, lodId),
        effectiveCounts,
        socketBindings,
        clipBindings,
        materialIds,
        textureIds,
      }
      instances.push(instancePlan)
      instanceByRoot.set(entry.rootId, instancePlan)
    }

    const sourceMeasuredTriangles = variantPlans.find((v) => v.lodId === 'lod0')?.counts.measuredTriangles ?? null
    const sourceMeasuredPrimitives = variantPlans.find((v) => v.lodId === 'lod0')?.counts.measuredPrimitives ?? null
    const instanceCount = pending.length
    const familyPlan: PrefabFamilyPlan = {
      familyId: spec.familyId,
      assetId: prefabFamilyAssetId(spec.familyId),
      sourceRootId: spec.sourceRootId,
      rootKind,
      name: rootNode.name,
      sharedAsset: {
        partIds: [...sourceSubtree.partIds].sort(byString),
        groupIds: [...sourceSubtree.groupIds].sort(byString),
        estimatedTriangles: sourceEstimatedTriangles,
        measuredTriangles: sourceMeasuredTriangles,
        estimatedPrimitives: sourceEstimatedPrimitives,
        measuredPrimitives: sourceMeasuredPrimitives,
        materialIds: sourceMaterialIds,
        textureIds: sourceTextureIds,
        textureMemoryEstimatedBytes: sourceTextureMemory,
        texturesMeasuredBytes:
          sourceTextureIds.length > 0 && sourceTextureIds.every((id) => request.measuredTextureMemoryBytes?.[id] !== undefined)
            ? sourceTextureIds.reduce((sum, id) => sum + (request.measuredTextureMemoryBytes?.[id] ?? 0), 0)
            : null,
        sockets: sourceSockets,
        clips: sourceClips,
      },
      lodVariants: variantPlans,
      savings: {
        sharingSavingsEstimatedTriangles: Math.max(0, instanceCount - 1) * sourceEstimatedTriangles,
        lodSavingsEstimatedTriangles: lodSavings,
        textureSharingSavingsEstimatedBytes: Math.max(0, instanceCount - 1) * sourceTextureMemory,
      },
    }
    families.push(familyPlan)
    familyById.set(spec.familyId, familyPlan)
  }

  // ---- Shared materials / textures (deduplicated across instances) ----
  const materialUse = new Map<string, { familyIds: Set<string>; instanceIds: Set<string>; partIds: Set<string> }>()
  const textureUse = new Map<string, { familyIds: Set<string> }>()
  for (const instance of instances) {
    for (const materialId of instance.materialIds) {
      const entry = materialUse.get(materialId) ?? { familyIds: new Set<string>(), instanceIds: new Set<string>(), partIds: new Set<string>() }
      entry.familyIds.add(instance.familyId)
      entry.instanceIds.add(instance.instanceId)
      materialUse.set(materialId, entry)
    }
    for (const textureId of instance.textureIds) {
      const entry = textureUse.get(textureId) ?? { familyIds: new Set<string>() }
      entry.familyIds.add(instance.familyId)
      textureUse.set(textureId, entry)
    }
  }
  for (const instance of instances) {
    // Part-level attribution goes through the instance node map.
    for (const entry of instance.nodeMap) {
      if (entry.sourceKind !== 'part') continue
      const part = partsById.get(entry.instanceNodeId)
      if (part === undefined) continue
      for (const face of part.mesh.faces) {
        if (face.materialId !== undefined && face.materialId !== null) {
          materialUse.get(face.materialId)?.partIds.add(part.id)
        }
      }
    }
  }
  const sharedMaterials = [...materialUse.entries()]
    .sort(([a], [b]) => byString(a, b))
    .map(([materialId, use]) => ({
      materialId,
      name: materialsById.get(materialId)?.name ?? null,
      familyIds: [...use.familyIds].sort(byString),
      instanceIds: [...use.instanceIds].sort(byString),
      partIds: [...use.partIds].sort(byString),
    }))
  const sharedTextures = [...textureUse.entries()]
    .sort(([a], [b]) => byString(a, b))
    .map(([textureId, use]) => {
      const texture = texturesById.get(textureId)
      return {
        textureId,
        ownerPartId: texture?.ownerPartId ?? null,
        width: texture?.width ?? null,
        height: texture?.height ?? null,
        estimatedMemoryBytes: texture !== undefined ? texture.width * texture.height * 4 : 0,
        measuredMemoryBytes: request.measuredTextureMemoryBytes?.[textureId] ?? null,
        familyIds: [...use.familyIds].sort(byString),
      }
    })

  // ---- Shots & budgets ----
  if (!cancelled) checkCancelled()
  const allInstanceIds = instances.map((i) => i.instanceId).sort(byString)
  interface ResolvedShot {
    shotId: string
    clipId: string | null
    cameraId: string | null
    startFrame: number | null
    endFrameExclusive: number | null
    instanceIds: string[]
  }
  const resolvedShots: ResolvedShot[] = []
  const resolveShotInstances = (shot: PrefabShotSpec): string[] => {
    const ids = new Set<string>()
    for (const id of shot.instanceRootIds ?? []) {
      if (!instanceByRoot.has(id)) {
        issue('unknown-shot-instance', 'error', `shot "${shot.shotId}" names unknown instance root "${id}"`, { shotId: shot.shotId, instanceRootId: id })
      } else ids.add(id)
    }
    for (const familyId of shot.familyIds ?? []) {
      if (!familyById.has(familyId)) {
        issue('unknown-shot-family', 'error', `shot "${shot.shotId}" names unknown family "${familyId}"`, { shotId: shot.shotId, familyId })
      } else {
        for (const instance of instances) if (instance.familyId === familyId) ids.add(instance.instanceId)
      }
    }
    if ((shot.instanceRootIds === undefined || shot.instanceRootIds.length === 0) && (shot.familyIds === undefined || shot.familyIds.length === 0)) {
      for (const id of allInstanceIds) ids.add(id)
    }
    return [...ids].sort(byString)
  }
  if (!cancelled) {
    if (request.shots !== undefined && request.shots.length > 0) {
      const seenShots = new Set<string>()
      for (const shot of [...request.shots].sort((a, b) => byString(a.shotId, b.shotId))) {
        if (!isSafeFamilyId(shot.shotId)) {
          issue('unsafe-shot-id', 'error', `unsafe shotId "${shot.shotId}"`, { shotId: shot.shotId })
        }
        if (seenShots.has(shot.shotId)) {
          issue('duplicate-shot-id', 'error', `duplicate shotId "${shot.shotId}"`, { shotId: shot.shotId })
          continue
        }
        seenShots.add(shot.shotId)
        if (
          shot.startFrame !== undefined && shot.endFrameExclusive !== undefined &&
          (!Number.isSafeInteger(shot.startFrame) || !Number.isSafeInteger(shot.endFrameExclusive) || shot.startFrame < 0 || shot.endFrameExclusive <= shot.startFrame)
        ) {
          issue('invalid-shot-frames', 'error', `shot "${shot.shotId}" has invalid half-open frame span [${shot.startFrame}, ${shot.endFrameExclusive})`, { shotId: shot.shotId })
        }
        // Explicit clip/camera references must resolve in the pinned document;
        // echoing unknown ids into a ready plan would budget a phantom shot.
        const shotClip = shot.clipId !== undefined ? document.clips.find((c) => c.id === shot.clipId) : undefined
        if (shot.clipId !== undefined && shotClip === undefined) {
          issue('unknown-shot-clip', 'error', `shot "${shot.shotId}" references unknown clip "${shot.clipId}"`, { shotId: shot.shotId, clipId: shot.clipId })
        }
        if (shot.cameraId !== undefined && !(document.cameras ?? []).some((c) => c.id === shot.cameraId)) {
          issue('unknown-shot-camera', 'error', `shot "${shot.shotId}" references unknown camera "${shot.cameraId}"`, { shotId: shot.shotId, cameraId: shot.cameraId })
        }
        if (shotClip !== undefined && shot.endFrameExclusive !== undefined && shot.endFrameExclusive > shotClip.endFrame) {
          issue('invalid-shot-frames', 'error', `shot "${shot.shotId}" ends at frame ${shot.endFrameExclusive}, beyond clip "${shotClip.id}" endFrame ${shotClip.endFrame}`, { shotId: shot.shotId, clipId: shotClip.id })
        }
        resolvedShots.push({
          shotId: shot.shotId,
          clipId: shot.clipId ?? null,
          cameraId: shot.cameraId ?? null,
          startFrame: shot.startFrame ?? null,
          endFrameExclusive: shot.endFrameExclusive ?? null,
          instanceIds: resolveShotInstances(shot),
        })
      }
    } else if (request.deriveShotsFromClipId !== undefined) {
      const clip = document.clips.find((c) => c.id === request.deriveShotsFromClipId)
      if (clip === undefined) {
        issue('unknown-derive-clip', 'error', `deriveShotsFromClipId "${request.deriveShotsFromClipId}" is not a known clip`, { clipId: request.deriveShotsFromClipId })
      } else {
        let cuts: ReturnType<typeof validateClipCameraCuts> = []
        try {
          cuts = validateClipCameraCuts(document, clip)
        } catch (e) {
          issue('invalid-camera-cuts', 'error', e instanceof Error ? e.message : `invalid camera cuts in clip "${clip.id}"`, { clipId: clip.id })
        }
        if (cuts.length === 0) {
          losses.push({ kind: 'shots-derived-empty', message: `clip "${clip.id}" has no camera cuts; no shots derived` })
          issue('shots-derived-empty', 'error', `clip "${clip.id}" has no camera cuts to derive shots from`, { clipId: clip.id })
        }
        cuts.forEach((cut, index) => {
          resolvedShots.push({
            shotId: `${clip.id}:cut:${cut.frame}`,
            clipId: clip.id,
            cameraId: cut.cameraId,
            startFrame: cut.frame,
            endFrameExclusive: index + 1 < cuts.length ? cuts[index + 1]!.frame : clip.endFrame,
            instanceIds: [...allInstanceIds],
          })
        })
      }
    } else {
      resolvedShots.push({ shotId: 'shot-all', clipId: null, cameraId: null, startFrame: null, endFrameExclusive: null, instanceIds: [...allInstanceIds] })
    }
  }

  // Budget definitions: [metric, basis, limitValue, pick(counts)]
  const budgetDefs = (budgets: PrefabShotBudgets): { metric: string; basis: 'estimated' | 'measured'; limit: number; pick: (c: PrefabShotCounts) => number | null }[] => {
    const defs: { metric: string; basis: 'estimated' | 'measured'; limit: number; pick: (c: PrefabShotCounts) => number | null }[] = []
    const add = (metric: string, basis: 'estimated' | 'measured', limit: number | undefined, pick: (c: PrefabShotCounts) => number | null) => {
      if (limit !== undefined) defs.push({ metric, basis, limit, pick })
    }
    add('triangles-by-instance', 'estimated', budgets.maxEstimatedTrianglesPerShot, (c) => c.estimated.trianglesByInstance)
    add('triangles-by-instance', 'measured', budgets.maxMeasuredTrianglesPerShot, (c) => c.measured.trianglesByInstance)
    add('exported-primitives-unique-assets', 'estimated', budgets.maxEstimatedExportedPrimitivesPerShot, (c) => c.estimated.primitivesExportedUniqueAssets)
    add('exported-primitives-unique-assets', 'measured', budgets.maxMeasuredExportedPrimitivesPerShot, (c) => c.measured.primitivesExportedUniqueAssets)
    add('draw-calls', 'estimated', budgets.maxEstimatedDrawCallsPerShot, (c) => c.estimated.drawCalls)
    add('draw-calls', 'measured', budgets.maxMeasuredDrawCallsPerShot, (c) => c.measured.drawCalls)
    add('texture-memory-bytes', 'estimated', budgets.maxTextureMemoryBytesPerShot, (c) => c.estimated.textureMemoryBytes)
    add('texture-memory-bytes', 'measured', budgets.maxMeasuredTextureMemoryBytesPerShot, (c) => c.measured.textureMemoryBytes)
    return defs
  }
  const defs = budgetDefs(request.budgets ?? {})
  for (const def of defs) {
    if (!Number.isFinite(def.limit) || def.limit < 0) {
      issue('invalid-budget', 'error', `budget ${def.metric} (${def.basis}) must be a finite number >= 0, got ${def.limit}`)
    }
  }

  const shots: PrefabShotPlan[] = []
  if (!cancelled) {
    for (const shot of resolvedShots) {
      const shotInstances = shot.instanceIds.map((id) => instanceByRoot.get(id)!).filter((i) => i !== undefined)
      const uniqueVariantKeys = new Map<string, PrefabInstancePlan>()
      for (const instance of shotInstances) {
        const key = `${instance.familyId}:${instance.lodId}`
        if (!uniqueVariantKeys.has(key)) uniqueVariantKeys.set(key, instance)
      }
      const sumInstances = (pick: (c: PrefabCounts) => number | null): number | null => {
        if (shotInstances.length === 0) return 0
        let total = 0
        for (const instance of shotInstances) {
          const value = pick(instance.effectiveCounts)
          if (value === null) return null
          total += value
        }
        return total
      }
      const sumUnique = (pick: (c: PrefabCounts) => number | null): number | null => {
        if (uniqueVariantKeys.size === 0) return 0
        let total = 0
        for (const instance of uniqueVariantKeys.values()) {
          const value = pick(instance.effectiveCounts)
          if (value === null) return null
          total += value
        }
        return total
      }
      const shotTextureIds = [...new Set(shotInstances.flatMap((i) => i.textureIds))].sort(byString)
      const estimatedTextureBytes = shotTextureIds.reduce((sum, id) => sum + textureMemoryEstimated(id), 0)
      const measuredTextureBytes =
        shotTextureIds.length > 0 && shotTextureIds.every((id) => request.measuredTextureMemoryBytes?.[id] !== undefined)
          ? shotTextureIds.reduce((sum, id) => sum + (request.measuredTextureMemoryBytes?.[id] ?? 0), 0)
          : shotTextureIds.length === 0 ? 0 : null
      const counts: PrefabShotCounts = {
        estimated: {
          trianglesByInstance: sumInstances((c) => c.estimatedTriangles),
          trianglesUniqueAssets: sumUnique((c) => c.estimatedTriangles),
          primitivesExportedUniqueAssets: sumUnique((c) => c.estimatedPrimitives),
          drawCalls: sumInstances((c) => c.estimatedPrimitives),
          textureMemoryBytes: estimatedTextureBytes,
        },
        measured: {
          trianglesByInstance: sumInstances((c) => c.measuredTriangles),
          trianglesUniqueAssets: sumUnique((c) => c.measuredTriangles),
          primitivesExportedUniqueAssets: sumUnique((c) => c.measuredPrimitives),
          drawCalls: request.measuredDrawCallsPerShot?.[shot.shotId] ?? null,
          textureMemoryBytes: measuredTextureBytes,
        },
      }
      const budgetResults: PrefabBudgetResult[] = defs.map((def) => {
        const value = def.pick(counts)
        const status: PrefabBudgetResult['status'] = value === null ? 'unmeasured' : value > def.limit ? 'fail' : 'pass'
        if (status === 'fail') {
          issue('budget-exceeded', 'error', `shot "${shot.shotId}" ${def.basis} ${def.metric} ${value} exceeds budget ${def.limit}`, { shotId: shot.shotId })
        } else if (status === 'unmeasured') {
          issue('budget-unmeasured', 'error', `shot "${shot.shotId}" has no ${def.basis} ${def.metric} measurement to check against budget ${def.limit}; measured values are never inferred from estimates`, { shotId: shot.shotId })
        }
        return { metric: def.metric, basis: def.basis, limit: def.limit, value, status, shotId: shot.shotId }
      })
      shots.push({
        shotId: shot.shotId,
        clipId: shot.clipId,
        cameraId: shot.cameraId,
        startFrame: shot.startFrame,
        endFrameExclusive: shot.endFrameExclusive,
        instanceIds: [...shot.instanceIds].sort(byString),
        counts,
        budgetResults,
      })
    }
  }

  const worstOf = (pick: (s: PrefabShotPlan) => number | null): { value: number; shotId: string } | null => {
    let best: { value: number; shotId: string } | null = null
    for (const shot of shots) {
      const value = pick(shot)
      if (value !== null && (best === null || value > best.value)) best = { value, shotId: shot.shotId }
    }
    return best
  }

  families.sort((a, b) => byString(a.familyId, b.familyId))
  instances.sort((a, b) => byString(a.instanceId, b.instanceId))
  shots.sort((a, b) => byString(a.shotId, b.shotId))
  exclusions.sort(
    (a, b) =>
      byString(a.familyId, b.familyId) ||
      byString(a.instanceRootId, b.instanceRootId) ||
      byString(a.partId, b.partId) ||
      byString(a.source, b.source) ||
      byString(a.reason, b.reason),
  )
  const artifacts: PrefabPlannedArtifact[] = cancelled
    ? []
    : [
        { artifactId: 'prefab-index', kind: 'prefab-index' as const, destination: 'prefabs/prefab-families.json', familyId: null },
        ...families
          .map((f) => ({
            artifactId: `prefab-${f.familyId}`,
            kind: 'prefab-manifest' as const,
            destination: `prefabs/${f.familyId}.json`,
            familyId: f.familyId,
          }))
          // A reserved/colliding family manifest never duplicates the index destination.
          .filter((a) => a.destination !== 'prefabs/prefab-families.json'),
      ].sort((a, b) => byString(a.destination, b.destination))
  // Destination uniqueness across every planned artifact (index included):
  // a collision must never reach a ready plan, whatever produced it.
  {
    const seenDestinations = new Set<string>()
    for (const artifact of artifacts) {
      if (seenDestinations.has(artifact.destination)) {
        issue('duplicate-destination', 'error', `duplicate planned destination "${artifact.destination}"`, { ...(artifact.familyId !== null ? { familyId: artifact.familyId } : {}) })
      }
      seenDestinations.add(artifact.destination)
    }
  }

  const severityRank = (i: PrefabIssue): number => (i.severity === 'error' ? 0 : 1)
  issues.sort((a, b) => severityRank(a) - severityRank(b) || byString(a.code, b.code) || byString(a.message, b.message))
  losses.sort((a, b) => byString(a.kind, b.kind) || byString(a.familyId ?? '', b.familyId ?? '') || byString(a.message, b.message))

  const blocked = issues.some((i) => i.severity === 'error')
  const status: PrefabFamilyDeliveryPlan['status'] = cancelled
    ? 'cancelled'
    : blocked
      ? 'blocked'
      : losses.length > 0 || exclusions.length > 0 || issues.length > 0
        ? 'ready-with-losses'
        : 'ready'
  const ok = !cancelled && !blocked

  const plan: PrefabFamilyDeliveryPlan = {
    schemaVersion: PREFAB_FAMILY_SCHEMA_VERSION,
    deliverySchemaVersion: CINEMATIC_DELIVERY_SCHEMA_VERSION,
    kind: 'prefab-family-delivery-plan',
    plannerVersion: PREFAB_FAMILY_PLANNER_VERSION,
    status,
    ok,
    readyToWrite: ok,
    header: {
      adapterVersion: request.adapterVersion ?? 'unspecified (portable prefab manifest; no engine adapter)',
      exporterVersion: request.exporterVersion ?? 'prefab-family-delivery planner (no bytes emitted)',
      source: {
        documentId: document.id,
        documentName: document.name,
        documentVersion: document.version,
        fingerprint,
        pinnedFingerprint: pinned,
        fingerprintMatches,
      },
      conventions: { source: CINEMATIC_SOURCE_CONVENTIONS, export: CINEMATIC_EXPORT_CONVENTIONS },
      engineBinaryGuessed: false,
    },
    families,
    instances,
    sharedMaterials,
    sharedTextures,
    shots,
    worstCase: {
      estimatedTrianglesByInstance: worstOf((s) => s.counts.estimated.trianglesByInstance),
      measuredTrianglesByInstance: worstOf((s) => s.counts.measured.trianglesByInstance),
      estimatedDrawCalls: worstOf((s) => s.counts.estimated.drawCalls),
      estimatedTextureMemoryBytes: worstOf((s) => s.counts.estimated.textureMemoryBytes),
      measuredTextureMemoryBytes: worstOf((s) => s.counts.measured.textureMemoryBytes),
    },
    artifacts,
    exclusions,
    losses,
    issues,
    evidence: {
      planner: PREFAB_FAMILY_PLANNER_VERSION,
      sourceFingerprint: fingerprint,
      planFingerprint: '',
      playbackVerified: false,
      notes: [
        'Planning is read-only: no writes, no bytes produced, source document never mutated.',
        'Artifacts are portable JSON manifests only; no engine prefab/binary format is guessed or emitted.',
        'Estimated costs derive from pinned-document faces; measured costs are caller-supplied only and stay null when unmeasured. Exported primitive counts are not runtime draw calls.',
        'A sidecar/plan is data until a tested engine adapter (D5-D7) consumes it; host playback is never claimed here.',
        ...(cancelled ? ['Planning was cancelled via the cancellation probe; partial results are not ready to write.'] : []),
      ],
    },
    integrity: {
      writesAttempted: false,
      sourcesMutated: false,
      previousOutputsIntact: true,
      previousOutputIds: [...(request.previousOutputIds ?? [])].sort(byString),
      note: 'Pure planner with no writer: budget failure or cancellation leaves sources and previous outputs intact.',
    },
  }
  plan.evidence.planFingerprint = prefabFamilyPlanFingerprint(plan)
  return plan
}
